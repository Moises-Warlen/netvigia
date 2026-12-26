const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const {
  resolveBinary,
  ensureDir,
  buildAuthenticatedRtspUrl,
  parseFileTimestamp,
  formatFileTimestamp,
  normalizeMac,
  rewriteRtspUrlHost,
} = require('./utils');
const {
  getDb,
  getSetting,
  listCameras,
  getCameraById,
  updateCamera,
  updateCameraStatus,
  logEvent,
  listAuthorizedFaces,
} = require('./db');
const {
  scanOnvifNetwork,
  probeRtspStream,
  extractMacFromUrn,
  lookupArpTable,
  isTcpPortOpen,
  matchCameraToDiscoveredDevice,
} = require('./cameraDiscovery');
const mediamtxManager = require('./mediamtxManager');
const notifier = require('./notifier');
const aiAnalyzer = require('./aiAnalyzer');
const { AiTracker, parseRules } = require('./aiTracker');

const MOTION_W = 160;
const MOTION_H = 90;
const MOTION_FRAME_BYTES = MOTION_W * MOTION_H; // 14,400 bytes
const MOTION_GRID_COLS = 10;
const MOTION_GRID_ROWS = 9;
const AI_RGB_W = 640;
const AI_RGB_H = 480;
const AI_RGB_FRAME_BYTES = AI_RGB_W * AI_RGB_H * 3;

let prevCpuSnap = null;
let cachedCpuPct = 0;
let cachedCpuAt = 0;

function sampleHostCpuPercent() {
  const now = Date.now();
  if (now - cachedCpuAt < 2000) return cachedCpuPct;
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  if (prevCpuSnap && total > prevCpuSnap.total) {
    const idleDiff = idle - prevCpuSnap.idle;
    const totalDiff = total - prevCpuSnap.total;
    cachedCpuPct = Math.round((1 - idleDiff / totalDiff) * 1000) / 10;
  }
  prevCpuSnap = { idle, total };
  cachedCpuAt = now;
  return cachedCpuPct;
}

function sanitizeCredentials(str) {
  return String(str || '').replace(/(rtsps?:\/\/[^:@\s]+):([^@\s]+)@/gi, '$1:***@');
}

function buildRoiMask(rawRoi) {
  if (!rawRoi) return null;
  let roi;
  try {
    roi = typeof rawRoi === 'string' ? JSON.parse(rawRoi) : rawRoi;
  } catch {
    return null;
  }
  if (!roi || !Array.isArray(roi.zones) || roi.zones.length === 0) return null;

  const mode = roi.mode === 'exclude' ? 'exclude' : 'include';
  const mask = new Uint8Array(MOTION_FRAME_BYTES);
  mask.fill(mode === 'exclude' ? 1 : 0);

  for (const z of roi.zones) {
    const x0 = Math.max(0, Math.min(MOTION_W - 1, Math.floor((Number(z.x) || 0) * MOTION_W)));
    const y0 = Math.max(0, Math.min(MOTION_H - 1, Math.floor((Number(z.y) || 0) * MOTION_H)));
    const x1 = Math.max(x0 + 1, Math.min(MOTION_W, Math.ceil(((Number(z.x) || 0) + (Number(z.w) || 0)) * MOTION_W)));
    const y1 = Math.max(y0 + 1, Math.min(MOTION_H, Math.ceil(((Number(z.y) || 0) + (Number(z.h) || 0)) * MOTION_H)));
    const fillVal = mode === 'exclude' ? 0 : 1;
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * MOTION_W;
      for (let x = x0; x < x1; x++) {
        mask[rowOffset + x] = fillVal;
      }
    }
  }

  let activePixels = 0;
  for (let i = 0; i < MOTION_FRAME_BYTES; i++) {
    if (mask[i]) activePixels++;
  }
  return activePixels > 0 ? { mask, activePixels } : null;
}

function parseHhmmMinutes(hhmm, fallback) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}

function isInsideTimeRange(startMin, endMin, curMin, inclusiveEnd = true) {
  if (startMin <= endMin) {
    return curMin >= startMin && (inclusiveEnd ? curMin <= endMin : curMin < endMin);
  }
  return curMin >= startMin || (inclusiveEnd ? curMin <= endMin : curMin < endMin);
}

function isInsideMotionSchedule(rawSchedule, nowDate = new Date()) {
  if (!rawSchedule) return true;
  let sched;
  try {
    sched = typeof rawSchedule === 'string' ? JSON.parse(rawSchedule) : rawSchedule;
  } catch {
    return true;
  }
  if (!sched || !sched.enabled) return true;

  const day = nowDate.getDay();
  if (Array.isArray(sched.days) && sched.days.length > 0 && !sched.days.includes(day)) {
    return false;
  }

  const startMin = parseHhmmMinutes(sched.start, 0);
  const endMin = parseHhmmMinutes(sched.end, 23 * 60 + 59);
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  return isInsideTimeRange(startMin, endMin, curMin, true);
}

/**
 * Resolve effective recording mode ('continuous' or 'motion') for automatic day/night schedule.
 */
function resolveScheduledRecordMode(rawSchedule, nowDate = new Date()) {
  let sched = null;
  try {
    sched = typeof rawSchedule === 'string' ? (rawSchedule ? JSON.parse(rawSchedule) : null) : rawSchedule;
  } catch {
    sched = null;
  }
  const startMin = parseHhmmMinutes(sched && sched.continuousStart, 18 * 60);
  const endMin = parseHhmmMinutes(sched && sched.continuousEnd, 6 * 60);
  if (startMin === endMin) return 'continuous';
  const curMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  return isInsideTimeRange(startMin, endMin, curMin, false) ? 'continuous' : 'motion';
}

const AI_PIPE_LAG_MS = 550; // demora fixa entre a câmera captar e o quadro chegar à IA (decodificação + filtro de 4 fps)
const MIN_FACE_PX_UNKNOWN = 40; // largura mínima do rosto (na imagem HD) para dizer "Não autorizado"
const MIN_FACE_PX_MATCH = 28;
const MIN_PERSON_HEIGHT_FOR_FACE_PX = 230;
const VEHICLE_MIN_SCORE = { bicycle: 0.5, motorcycle: 0.45 };
const isConfidentVehicle = (v) => v.score >= (VEHICLE_MIN_SCORE[v.label] || 0.4);

class FfmpegManager {
  constructor() {
    this.workers = new Map();
    this._cameraLocks = new Map();
    this._cameraBusy = new Set();
    this.diskFullLock = false;
    this.watchdogTimer = null;
    this.segmentScanTimer = null;
    this.motionPumpTimer = null;
    this.shuttingDown = false;
    this._lastDhcpScanAt = 0;
    this._dhcpScanPromise = null;
    this._dhcpScanCache = [];
    this._lastIdentityCheckAt = new Map();
    this._rediscoveringCameras = new Set();
    this.recordingsUnavailable = false;
    this._recordingsCheckedAt = 0;
    this._indexedFiles = new Set();
    this._aiSubBlockedUntil = new Map();
    this._indexedFilesResetAt = Date.now();
  }

  /**
   * Verifica (com cache de 5s) se a pasta de gravações está acessível.
   * Se o HD for desconectado, o ao vivo continua e só a gravação é pausada.
   */
  isRecordingsDirUsable() {
    const now = Date.now();
    const dir = getSetting('recordings_dir');
    if (dir === this._recordingsCheckedDir && now - this._recordingsCheckedAt < 5000) {
      return !this.recordingsUnavailable;
    }
    this._recordingsCheckedDir = dir;
    this._recordingsCheckedAt = now;
    let errMsg = '';
    try {
      ensureDir(dir);
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (err) {
      errMsg = err.message;
    }
    const unavailable = Boolean(errMsg);
    if (unavailable !== this.recordingsUnavailable) {
      this.recordingsUnavailable = unavailable;
      const msg = unavailable
        ? `Pasta de gravações inacessível (${getSetting('recordings_dir')}). O ao vivo continua, mas NADA está sendo gravado.`
        : 'Pasta de gravações voltou a responder. Gravações retomadas.';
      console.error(`[NVR] ${msg} ${errMsg}`);
      try { logEvent(null, unavailable ? 'recordings_dir_lost' : 'recordings_dir_ok', msg); } catch {}
      notifier.notify({ eventType: unavailable ? 'disk_critical' : 'service_recovery', message: msg }).catch(() => {});
    }
    return !unavailable;
  }

  /**
   * A IA analisa o SD (bem mais leve de decodificar). Usa o HD se a câmera não tiver SD,
   * se o SD for pequeno demais ou se ela não aguentar as duas conexões.
   */
  _shouldAiUseSub(camera) {
    if ((camera.ai_mode || 'off') === 'off' || !this._hasDistinctSubStream(camera)) return false;
    if (getSetting('ai_use_substream', '1') !== '1') return false;
    if (Date.now() < (this._aiSubBlockedUntil.get(camera.id) || 0)) return false;
    const tele = mediamtxManager.getPathTelemetry(camera.id, 'sub');
    return !(tele && tele.width > 0 && tele.width < 600);
  }

  _setAiSource(camera, state) {
    state.aiOnSub = this._shouldAiUseSub(camera);
    state.aiSubMissTicks = 0;
    if ((camera.ai_mode || 'off') !== 'off' && !state.aiOnSub) mediamtxManager.aiOnMainCameras.add(camera.id);
    else mediamtxManager.aiOnMainCameras.delete(camera.id);
  }

  _usesSubWorker(camera, state) {
    return this._hasDistinctSubStream(camera) && ((camera.ai_mode || 'off') === 'off' || Boolean(state && state.aiOnSub));
  }

  resetAiSubstreamFallback() {
    this._aiSubBlockedUntil.clear();
    for (const cam of listCameras()) {
      if (cam.enabled && (cam.ai_mode || 'off') !== 'off') this.restartCamera(cam.id);
    }
  }

  _checkAiSubHealth(cam, state, now) {
    if (!state.aiOnSub) return false;
    const tele = mediamtxManager.getPathTelemetry(cam.id, 'sub');
    const tooSmall = Boolean(tele && tele.width > 0 && tele.width < 600);
    const mainOk = Boolean(state.mainProc && this._isHlsFresh(cam.id, 'main') && now - state.lastProgressAt < 15000);
    const subOk = now - (state.subAnalyzedAt || 0) < 15000;
    state.aiSubMissTicks = mainOk && !subOk ? (state.aiSubMissTicks || 0) + 1 : 0;
    if (!tooSmall && state.aiSubMissTicks < 6) return false;
    // SD parado por ~1 min com o HD normal: volta a IA para o HD e tenta de novo em 6 h
    this._aiSubBlockedUntil.set(cam.id, now + 6 * 3600 * 1000);
    const msg = `Câmera CH${String(cam.channel_number).padStart(2, '0')} (${cam.name}): SD ${tooSmall ? 'pequeno demais' : 'não respondeu'}; a IA voltou a usar o HD.`;
    console.warn(`[IA] ${msg}`);
    logEvent(cam.id, 'ai_source_fallback', msg);
    this.restartCamera(cam.id);
    return true;
  }

  _isHlsFresh(cameraId, quality) {
    try {
      const st = fs.statSync(path.join(this.getHlsBaseDir(), `cam_${cameraId}`, quality, 'index.m3u8'));
      return Date.now() - st.mtimeMs < 30000;
    } catch {
      return false;
    }
  }

  _withCameraLock(cameraId, fn) {
    const id = Number(cameraId);
    const prev = this._cameraLocks.get(id) || Promise.resolve();
    this._cameraBusy.add(id);
    const next = prev.catch(() => {}).then(() => fn(id)).catch((err) => {
      console.error(`[NVR] Falha ao operar câmera ${id}: ${sanitizeCredentials(err.message)}`);
      try { updateCameraStatus(id, 'error', sanitizeCredentials(err.message)); } catch {}
    });
    this._cameraLocks.set(id, next);
    next.finally(() => {
      if (this._cameraLocks.get(id) === next) {
        this._cameraLocks.delete(id);
        this._cameraBusy.delete(id);
      }
    });
    return next;
  }

  _forceKillProcess(proc) {
    if (!proc) return;
    try { proc.kill('SIGKILL'); } catch {}
    if (process.platform === 'win32' && proc.pid) {
      try {
        execFile('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {});
      } catch {}
    }
  }

  start() {
    this.shuttingDown = false;
    this.reconcileDanglingRecordings();
    this.reconcileOrphanedMotionCaptures();

    const cameras = listCameras();
    for (const cam of cameras) {
      if (cam.enabled) {
        this.startCamera(cam.id);
      } else {
        updateCameraStatus(cam.id, 'disabled', '');
      }
    }

    this.watchdogTimer = setInterval(() => this.runWatchdog(), 10000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();

    this.segmentScanTimer = setInterval(() => this.scanActiveSegments(), 4000);
    if (this.segmentScanTimer.unref) this.segmentScanTimer.unref();

    this.motionPumpTimer = setInterval(() => this.pumpMotionCaptures(), 1500);
    if (this.motionPumpTimer.unref) this.motionPumpTimer.unref();
  }

  async stop() {
    this.shuttingDown = true;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.segmentScanTimer) clearInterval(this.segmentScanTimer);
    if (this.motionPumpTimer) clearInterval(this.motionPumpTimer);

    const stopPromises = [];
    for (const camId of this.workers.keys()) {
      stopPromises.push(this.stopCamera(camId, true));
    }
    await Promise.all(stopPromises);
    this.reconcileDanglingRecordings();
  }

  setDiskFullLock(locked) {
    const changed = this.diskFullLock !== Boolean(locked);
    this.diskFullLock = Boolean(locked);
    if (changed) {
      const msg = this.diskFullLock
        ? 'Trava de disco ativada: gravações pausadas por falta de espaço.'
        : 'Trava de disco liberada: gravações retomadas.';
      console.warn(`[NVR] ${msg}`);
      logEvent(null, this.diskFullLock ? 'disk_lock_on' : 'disk_lock_off', msg);
      notifier.notify({
        eventType: this.diskFullLock ? 'disk_critical' : 'service_recovery',
        message: msg,
      }).catch(() => {});

      for (const cam of listCameras()) {
        if (cam.enabled && cam.record_mode !== 'off' && cam.record_enabled) {
          this.restartCamera(cam.id);
        }
      }
    }
  }

  getHlsBaseDir() {
    return ensureDir(getSetting('hls_dir'));
  }

  getRecordingsBaseDir() {
    return ensureDir(getSetting('recordings_dir'));
  }

  getCameraHlsDir(cameraId, streamType = 'main') {
    return ensureDir(path.join(this.getHlsBaseDir(), `cam_${cameraId}`, streamType));
  }

  getCameraRecordDir(camera) {
    const base = this.getRecordingsBaseDir();
    const chFolder = `CH${String(camera.channel_number).padStart(2, '0')}`;
    return ensureDir(path.join(base, chFolder));
  }

  startCamera(cameraId) {
    return this._withCameraLock(cameraId, (id) => this._startCameraUnlocked(id));
  }

  async _startCameraUnlocked(cameraId, options = {}) {
    if (this.shuttingDown) return;
    const camera = getCameraById(cameraId);
    if (!camera) return;
    if (!camera.enabled) {
      updateCameraStatus(camera.id, 'disabled', '');
      await mediamtxManager.removeCamera(camera.id);
      return;
    }

    let state = this.workers.get(camera.id);
    if (state && (state.mainProc || state.starting)) {
      return;
    }

    if (!state) {
      state = {
        cameraId: camera.id,
        mainProc: null,
        subProc: null,
        restartTimer: null,
        subRestartTimer: null,
        retries: 0,
        subRetries: 0,
        mtxWaitRetries: 0,
        subMtxWaitRetries: 0,
        subStopping: false,
        forceNoAudio: Boolean(options.forceNoAudio),
        reconnectCount: Number(options.reconnectCount || 0),
        failureHistory: Array.isArray(options.failureHistory) ? options.failureHistory : [],
        starting: false,
        lastProgressAt: Date.now(),
        subLastProgressAt: Date.now(),
        lastFrameAt: null,
        lastSegmentAt: null,
        fps: 0,
        resolution: '',
        bitrateKbps: 0,
        latencyMs: 0,
        lastError: '',
        activeDir: null,
        prevStatus: camera.status,
        motionDetected: false,
        motionScore: 0,
        lastMotionAt: 0,
        motionCapture: null,
        aiBusy: false,
        aiLastEvalAt: 0,
        aiLastResultAt: 0,
        aiPersonDetected: false,
        aiVehicleDetected: false,
        aiAnimalDetected: false,
        aiVehicleLabels: [],
        aiFaceLabel: '',
        aiFaceAuthorized: null,
        aiLastFaceAt: 0,
        aiLastSummary: '',
        aiLastElapsedMs: 0,
        aiDetections: [],
        latestAiRgb640: null,
        latestAiRgbAt: 0,
        latestAiRgbRole: '',
        lastMotionRect: null,
        lastMotionRectAt: 0,
        lastPersonLogAt: 0,
        lastVehicleLogAt: 0,
        lastAnimalLogAt: 0,
        lastAuthFaceLogAt: 0,
        lastUnauthAlertAt: 0,
        lastAnimalSkipLogAt: 0,
      };
      this.workers.set(camera.id, state);
    }

    state.starting = true;
    this._setAiSource(camera, state);
    try {
      if (state.restartTimer) {
        clearTimeout(state.restartTimer);
        state.restartTimer = null;
      }

      if (mediamtxManager.ready) {
        await mediamtxManager.syncCamera(camera);
        // Actively poll MediaMTX paths so FFmpeg attaches via loopback instead of opening duplicate camera connections
        for (let i = 0; i < 10; i++) {
          if (this.shuttingDown) break;
          await mediamtxManager.pollPaths();
          const mainOk = mediamtxManager.isPathReady(camera.id, 'main');
          const subOk = !this._hasDistinctSubStream(camera) || mediamtxManager.isPathReady(camera.id, 'sub');
          if (mainOk && subOk) break;
          await new Promise((r) => setTimeout(r, 250));
        }
      }

      if (this.shuttingDown) return;
      this._spawnMainWorker(camera, state);
      this._spawnSubWorkerIfNeeded(camera, state);
    } finally {
      state.starting = false;
    }
  }

  stopCamera(cameraId, keepStatus = false) {
    return this._withCameraLock(cameraId, (id) => this._stopCameraUnlocked(id, keepStatus));
  }

  async _stopCameraUnlocked(cameraId, keepStatus = false) {
    const state = this.workers.get(Number(cameraId));
    if (!state) {
      if (!keepStatus) await mediamtxManager.removeCamera(cameraId);
      return;
    }
    state.intentionalStop = true;

    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    if (state.subRestartTimer) {
      clearTimeout(state.subRestartTimer);
      state.subRestartTimer = null;
    }

    await Promise.all([
      this._terminateProcess(state.mainProc),
      this._terminateProcess(state.subProc),
    ]);

    state.mainProc = null;
    state.subProc = null;

    if (state.motionCapture) {
      await this._finalizeMotionCapture(state, true);
    }

    this.workers.delete(Number(cameraId));
    this._finalizeCameraOpenSegments(Number(cameraId));

    if (!keepStatus) {
      await mediamtxManager.removeCamera(cameraId);
      const cam = getCameraById(cameraId);
      if (cam) {
        updateCameraStatus(cam.id, cam.enabled ? 'offline' : 'disabled', '');
      }
    }
  }

  restartCamera(cameraId, options = {}) {
    return this._withCameraLock(cameraId, async (id) => {
      const existing = this.workers.get(id);
      const prevCount = existing ? existing.reconnectCount : 0;
      const prevFailures = existing ? existing.failureHistory : [];
      const prevForceNoAudio = options.resetAudioProbe ? false : Boolean(existing && existing.forceNoAudio);
      await this._stopCameraUnlocked(id, true);
      const cam = getCameraById(id);
      if (cam && cam.enabled) {
        await this._startCameraUnlocked(cam.id, {
          forceNoAudio: prevForceNoAudio,
          reconnectCount: prevCount + 1,
          failureHistory: prevFailures,
        });
      }
    });
  }

  _recordFailure(state, reason) {
    state.failureHistory.unshift({
      at: Date.now(),
      reason: sanitizeCredentials(reason || 'Desconexão inesperada').slice(0, 180),
    });
    if (state.failureHistory.length > 15) {
      state.failureHistory.length = 15;
    }
  }

  _terminateProcess(proc) {
    return new Promise((resolve) => {
      if (!proc || proc.exitCode !== null) {
        return resolve();
      }
      if (proc.killed) {
        this._forceKillProcess(proc);
        return setTimeout(resolve, 250);
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      proc.once('exit', done);

      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('q\n');
        }
      } catch {
        // Ignore stdin write errors
      }

      const killTimer = setTimeout(() => {
        this._forceKillProcess(proc);
        setTimeout(done, 400);
      }, 2000);
      if (killTimer.unref) killTimer.unref();
    });
  }

  _buildInputArgs(sourceUrl, transport, isLoopback = false, threadsLimit = 0) {
    const isRtsp = /^rtsps?:\/\//i.test(sourceUrl);
    const args = ['-hide_banner', '-loglevel', 'info'];

    if (threadsLimit > 0) {
      args.push('-threads', String(threadsLimit));
    }

    if (isRtsp) {
      args.push(
        '-rtsp_transport', isLoopback ? 'tcp' : (transport === 'udp' ? 'udp' : 'tcp'),
        '-timeout', '10000000',
        '-fflags', '+genpts+discardcorrupt'
      );
    } else if (/^https?:\/\//i.test(sourceUrl)) {
      args.push('-rw_timeout', '10000000');
    } else {
      args.push('-re');
    }

    args.push('-i', sourceUrl);
    return args;
  }

  _cleanHlsDir(dir) {
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        if (f.endsWith('.ts') || f.endsWith('.m3u8') || f.endsWith('.tmp')) {
          fs.unlinkSync(path.join(dir, f));
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  _getEffectiveRecordMode(camera, nowDate = new Date()) {
    if (this.diskFullLock || !this.isRecordingsDirUsable()) return 'off';
    const mode = camera.record_mode || (camera.record_enabled ? 'continuous' : 'off');
    if (mode === 'schedule') {
      return camera.record_enabled === 0 ? 'off' : resolveScheduledRecordMode(camera.record_schedule, nowDate);
    }
    if (mode === 'motion') return 'motion';
    if (mode === 'continuous' && camera.record_enabled) return 'continuous';
    return 'off';
  }

  _hasDistinctSubStream(camera) {
    const main = buildAuthenticatedRtspUrl(camera.rtsp_main, camera.username, camera.password);
    const sub = buildAuthenticatedRtspUrl(camera.rtsp_sub, camera.username, camera.password);
    return Boolean(sub && sub !== main);
  }

  _resolveInputUrl(camera, quality = 'main') {
    if (mediamtxManager.isPathReady(camera.id, quality)) {
      return {
        url: mediamtxManager.getLocalRtspUrl(camera.id, quality),
        isLoopback: true,
      };
    }
    const raw = quality === 'sub' ? camera.rtsp_sub : camera.rtsp_main;
    return {
      url: buildAuthenticatedRtspUrl(raw, camera.username, camera.password),
      isLoopback: false,
    };
  }

  _scheduleMainRespawn(cameraId, delayMs = 3000) {
    const state = this.workers.get(Number(cameraId));
    if (!state || this.shuttingDown) return;
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    state.restartTimer = setTimeout(() => {
      state.restartTimer = null;
      this._withCameraLock(cameraId, async () => {
        if (this.shuttingDown) return;
        const st = this.workers.get(Number(cameraId));
        if (!st || st.mainProc || st.starting) return;
        const latestCam = getCameraById(cameraId);
        if (!latestCam || !latestCam.enabled) return;
        if (mediamtxManager.ready) {
          await mediamtxManager.pollPaths().catch(() => {});
          if (!mediamtxManager.hasConfiguredPath(latestCam.id, 'main') && mediamtxManager.ready && !this.shuttingDown) {
            await mediamtxManager.syncCamera(latestCam).catch(() => {});
          }
        }
        if (!this.shuttingDown && !st.mainProc) {
          this._spawnMainWorker(latestCam, st);
        }
      });
    }, Math.max(50, Number(delayMs) || 3000));
    if (state.restartTimer.unref) state.restartTimer.unref();
  }

  _scheduleSubRespawn(cameraId, delayMs = 4000) {
    const state = this.workers.get(Number(cameraId));
    if (!state || this.shuttingDown) return;
    if (state.subRestartTimer) {
      clearTimeout(state.subRestartTimer);
      state.subRestartTimer = null;
    }
    state.subRestartTimer = setTimeout(() => {
      state.subRestartTimer = null;
      this._withCameraLock(cameraId, async () => {
        if (this.shuttingDown) return;
        const st = this.workers.get(Number(cameraId));
        if (!st || st.subProc || st.subStopping || st.starting) return;
        const latestCam = getCameraById(cameraId);
        if (!latestCam || !latestCam.enabled) return;
        if (mediamtxManager.ready) {
          await mediamtxManager.pollPaths().catch(() => {});
        }
        if (!this.shuttingDown && !st.subProc) {
          this._spawnSubWorkerIfNeeded(latestCam, st);
        }
      });
    }, Math.max(50, Number(delayMs) || 4000));
    if (state.subRestartTimer.unref) state.subRestartTimer.unref();
  }

  _spawnMainWorker(camera, state) {
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    if (state.mainProc && state.mainProc.exitCode === null) {
      const oldMain = state.mainProc;
      state.mainProc = null;
      this._forceKillProcess(oldMain);
    }

    const ffmpegBin = resolveBinary('ffmpeg');
    const resolved = this._resolveInputUrl(camera, 'main');
    if (!resolved.url) {
      updateCameraStatus(camera.id, 'error', 'URL RTSP principal não configurada.');
      return;
    }

    // Wait gently for MediaMTX when handling RTSP so FFmpeg does not open competing camera sessions
    if (
      !resolved.isLoopback &&
      mediamtxManager.ready &&
      /^rtsps?:\/\//i.test(resolved.url) &&
      (state.mtxWaitRetries || 0) < 3
    ) {
      state.mtxWaitRetries = (state.mtxWaitRetries || 0) + 1;
      updateCameraStatus(camera.id, 'connecting', '');
      this._scheduleMainRespawn(camera.id, 1500);
      return;
    }
    state.mtxWaitRetries = 0;

    const mainHlsDir = this.getCameraHlsDir(camera.id, 'main');
    this._cleanHlsDir(mainHlsDir);

    const audioEnabled = Boolean(camera.audio_enabled) && !state.forceNoAudio;
    const recordMode = this._getEffectiveRecordMode(camera);
    state.activeRecordMode = recordMode;
    const useMotion = recordMode === 'motion';
    const useContinuous = recordMode === 'continuous';
    const aiEnabled = (camera.ai_mode || 'off') !== 'off';
    const needsAnalyzerPipe = useMotion || aiEnabled;
    const transcodeHls = Boolean(camera.hls_transcode);
    const motionOnSub = needsAnalyzerPipe && (aiEnabled ? Boolean(state.aiOnSub) : this._hasDistinctSubStream(camera));
    const motionPipeOnMain = needsAnalyzerPipe && !motionOnSub;
    const args = this._buildInputArgs(resolved.url, camera.transport, resolved.isLoopback, (motionPipeOnMain || transcodeHls) ? 2 : 0);

    // Output 1: HLS Contingency Live Stream (also used as pre-motion .ts ring buffer)
    args.push('-map', '0:v:0');
    if (audioEnabled) args.push('-map', '0:a:0?');
    if (transcodeHls) {
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '30');
    } else {
      args.push('-c:v', 'copy');
    }
    if (audioEnabled) {
      args.push('-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '64k');
    } else {
      args.push('-an');
    }
    args.push(
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', useMotion ? '12' : '8',
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist',
      '-hls_segment_filename', path.join(mainHlsDir, 'seg_%05d.ts'),
      path.join(mainHlsDir, 'index.m3u8')
    );

    // Output 2: Continuous Fragmented MP4 Recording (preserves H.265/H.264 natively with -c:v copy)
    if (useContinuous) {
      const camRecDir = this.getCameraRecordDir(camera);
      state.activeDir = camRecDir;
      const segSeconds = Math.max(30, Number(getSetting('segment_seconds', '300')) || 300);

      this._ensureDateSubdir(camRecDir, new Date());
      this._ensureDateSubdir(camRecDir, new Date(Date.now() + 24 * 3600 * 1000));

      const segPattern = path.join(
        camRecDir,
        '%Y-%m-%d',
        `CH${String(camera.channel_number).padStart(2, '0')}_%Y-%m-%d_%H-%M-%S.mp4`
      );

      args.push('-map', '0:v:0');
      if (audioEnabled) args.push('-map', '0:a:0?');
      args.push('-c:v', 'copy');
      if (audioEnabled) {
        args.push('-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '64k');
      } else {
        args.push('-an');
      }
      args.push(
        '-f', 'segment',
        '-segment_time', String(segSeconds),
        '-segment_atclocktime', '1',
        '-reset_timestamps', '1',
        '-strftime', '1',
        '-segment_format', 'mp4',
        '-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof',
        segPattern
      );
    }

    // Output 3 (only if no sub-stream): Motion analysis pipe (+ optional AI RGB pipe) on main stream
    const aiPipeOnMain = motionPipeOnMain && aiEnabled;
    if (motionPipeOnMain) {
      args.push(
        '-map', '0:v:0',
        '-an',
        '-vf', `fps=4,scale=${MOTION_W}:${MOTION_H},format=gray`,
        '-f', 'rawvideo',
        'pipe:1'
      );
      if (aiPipeOnMain) {
        args.push(
          '-map', '0:v:0',
          '-an',
          '-vf', `fps=4,scale=${AI_RGB_W}:${AI_RGB_H}:force_original_aspect_ratio=decrease,pad=${AI_RGB_W}:${AI_RGB_H}:(ow-iw)/2:(oh-ih)/2,format=rgb24`,
          '-f', 'rawvideo',
          'pipe:3'
        );
      }
    }

    updateCameraStatus(camera.id, 'connecting', '');
    state.lastProgressAt = Date.now();

    const proc = spawn(ffmpegBin, args, {
      windowsHide: true,
      stdio: ['pipe', motionPipeOnMain ? 'pipe' : 'ignore', 'pipe', aiPipeOnMain ? 'pipe' : 'ignore'],
    });
    if (proc.stdin) proc.stdin.on('error', () => {});
    state.mainProc = proc;
    state.mainUsingLoopback = resolved.isLoopback;

    const mainStartedAt = Date.now();
    let sawVideoStream = false;
    let hevcSwitchTriggered = false;
    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      this._parseTelemetryLine(state, text);
      if (/Stream #\d+:\d+.*Video:/i.test(text)) {
        sawVideoStream = true;
      }

      if (!transcodeHls && !hevcSwitchTriggered && /Stream #\d+:\d+.*Video:\s*(hevc|h265|mjpeg)/i.test(text)) {
        hevcSwitchTriggered = true;
        console.log(`[NVR] Câmera CH${camera.channel_number} usando codec não-H264. Ativando transcode HLS mantendo gravação original.`);
        getDb().prepare('UPDATE cameras SET hls_transcode = 1 WHERE id = ?').run(camera.id);
        setTimeout(() => this.restartCamera(camera.id), 300);
      }
    });

    if (motionPipeOnMain && proc.stdout) {
      this._attachMotionAnalyzer(camera, state, proc, 'main');
    }
    if (aiPipeOnMain && proc.stdio[3]) {
      this._attachAiRgbPipe(state, proc, 'main');
    }

    const checkOnline = setInterval(() => {
      if (state.mainProc !== proc) {
        clearInterval(checkOnline);
        return;
      }
      const m3u8 = path.join(mainHlsDir, 'index.m3u8');
      if (fs.existsSync(m3u8)) {
        state.retries = 0;
        state.lastProgressAt = Date.now();
        if (state.prevStatus !== 'online') {
          const msg = `Câmera CH${String(camera.channel_number).padStart(2, '0')} (${camera.name}) conectada.`;
          logEvent(camera.id, 'camera_online', msg);
          notifier.notify({
            cameraId: camera.id,
            cameraName: camera.name,
            channelNumber: camera.channel_number,
            eventType: 'camera_online',
            message: msg,
          }).catch(() => {});
          state.prevStatus = 'online';
        }
        updateCameraStatus(camera.id, 'online', '');
        this._ensureCameraNetworkIdentity(camera).catch(() => {});
        clearInterval(checkOnline);
        return;
      }

      if (audioEnabled && sawVideoStream && Date.now() - mainStartedAt >= 7000) {
        state.forceNoAudio = true;
        console.warn(`[NVR] Câmera CH${camera.channel_number}: faixa de áudio RTSP vazia/travada detectada. Alternando FFmpeg para vídeo sem áudio (-an).`);
        clearInterval(checkOnline);
        this.restartCamera(camera.id);
      }
    }, 1000);
    if (checkOnline.unref) checkOnline.unref();

    proc.on('error', (err) => {
      clearInterval(checkOnline);
      const safeErr = sanitizeCredentials(err.message);
      state.lastError = safeErr;
      this._recordFailure(state, safeErr);
      updateCameraStatus(camera.id, 'error', `Erro FFmpeg: ${safeErr}`);
    });

    proc.on('exit', (code) => {
      clearInterval(checkOnline);
      if (state.mainProc === proc) {
        state.mainProc = null;
      } else {
        return;
      }
      state.motionDetected = false;
      state.motionScore = 0;
      this._finalizeCameraOpenSegments(camera.id);

      if (this.shuttingDown) return;

      const freshCam = getCameraById(camera.id);
      if (!freshCam || !freshCam.enabled) return;

      if (audioEnabled && !fs.existsSync(path.join(mainHlsDir, 'index.m3u8')) && /Qavg:\s*nan/i.test(stderrTail)) {
        state.forceNoAudio = true;
      }

      const lastErrLine = stderrTail
        .trim()
        .split(/\r?\n/)
        .filter((l) => /error|fail|invalid|refused|timed out|nonmatching|401|404/i.test(l))
        .slice(-2)
        .join(' | ') || stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');

      const errMsg = sanitizeCredentials(lastErrLine || `Processo encerrado (código ${code})`);
      state.lastError = errMsg;
      this._recordFailure(state, errMsg);
      if (state.prevStatus === 'online' && !state.intentionalStop) {
        const msg = `Câmera CH${String(camera.channel_number).padStart(2, '0')} ficou offline: ${errMsg.slice(0, 140)}`;
        logEvent(camera.id, 'camera_offline', msg);
        notifier.notify({
          cameraId: camera.id,
          cameraName: camera.name,
          channelNumber: camera.channel_number,
          eventType: 'camera_offline',
          message: msg,
        }).catch(() => {});
        state.prevStatus = 'offline';
      }
      updateCameraStatus(camera.id, 'offline', errMsg);

      state.retries += 1;
      state.reconnectCount += 1;
      if (state.retries >= 2 && /Error number -138|timed out|timeout|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|No route to host|10060|10061/i.test(errMsg)) {
        this._attemptDhcpRediscovery(freshCam, errMsg).catch(() => {});
      }
      const delayMs = Math.min(30000, 3000 * Math.pow(1.6, Math.min(state.retries - 1, 5)));
      this._scheduleMainRespawn(camera.id, delayMs);
    });
  }

  async _ensureCameraNetworkIdentity(camera) {
    if (!camera || !camera.ip || /^(127\.|localhost$)/i.test(camera.ip)) return;
    const now = Date.now();
    const lastCheck = this._lastIdentityCheckAt.get(camera.id) || 0;
    if (camera.mac_address && now - lastCheck < 30 * 60 * 1000) return;
    if (now - lastCheck < 5 * 60 * 1000) return;
    this._lastIdentityCheckAt.set(camera.id, now);

    const arpMap = await lookupArpTable().catch(() => new Map());
    const arpMac = arpMap.get(camera.ip) || '';
    const cachedDev = (this._dhcpScanCache || []).find((d) => d.ip === camera.ip);
    const devUrn = cachedDev?.urn || '';
    const nextMac = normalizeMac(camera.mac_address || arpMac || extractMacFromUrn(devUrn));
    const nextUrn = camera.device_urn || devUrn || '';

    if ((nextMac && nextMac !== camera.mac_address) || (nextUrn && nextUrn !== camera.device_urn)) {
      updateCamera(camera.id, {
        mac_address: nextMac,
        device_urn: nextUrn,
      });
    }
  }

  async _getSharedNetworkScan() {
    if (this._dhcpScanPromise) return this._dhcpScanPromise;
    const now = Date.now();
    if (this._dhcpScanCache.length > 0 && now - this._lastDhcpScanAt < 45000) {
      return this._dhcpScanCache;
    }
    this._dhcpScanPromise = scanOnvifNetwork()
      .then((devs) => {
        this._lastDhcpScanAt = Date.now();
        this._dhcpScanCache = Array.isArray(devs) ? devs : [];
        return this._dhcpScanCache;
      })
      .finally(() => {
        this._dhcpScanPromise = null;
      });
    return this._dhcpScanPromise;
  }

  async _attemptDhcpRediscovery(camera, _errMsg = '') {
    if (this.shuttingDown || !camera || !camera.enabled) return false;
    if (!camera.ip || /^(127\.|localhost$)/i.test(camera.ip) || !/^rtsps?:\/\//i.test(camera.rtsp_main || '')) {
      return false;
    }
    if (this._rediscoveringCameras.has(camera.id)) return false;
    this._rediscoveringCameras.add(camera.id);

    try {
      const stillOpen = await isTcpPortOpen(camera.ip, camera.port || 554, 1200);
      if (stillOpen) return false;

      const devices = await this._getSharedNetworkScan();
      const allCams = listCameras();
      const freshCam = allCams.find((c) => c.id === camera.id) || camera;
      const matched = matchCameraToDiscoveredDevice(freshCam, allCams, devices);
      if (!matched || !matched.ip || matched.ip === freshCam.ip) return false;

      const candidateMain = rewriteRtspUrlHost(freshCam.rtsp_main, matched.ip);
      const authUrl = buildAuthenticatedRtspUrl(candidateMain, freshCam.username, freshCam.password);
      try {
        await probeRtspStream(authUrl, freshCam.transport || 'tcp');
      } catch {
        return false;
      }

      const candidateSub = freshCam.rtsp_sub ? rewriteRtspUrlHost(freshCam.rtsp_sub, matched.ip) : '';
      const nextMac = normalizeMac(matched.mac || extractMacFromUrn(matched.urn) || freshCam.mac_address);
      const nextUrn = matched.urn || freshCam.device_urn || '';

      const updated = updateCamera(freshCam.id, {
        ip: matched.ip,
        rtsp_main: candidateMain,
        rtsp_sub: candidateSub,
        mac_address: nextMac,
        device_urn: nextUrn,
      });

      const chLabel = `CH${String(freshCam.channel_number).padStart(2, '0')} (${freshCam.name})`;
      const msg = `IP da câmera ${chLabel} atualizado automaticamente (DHCP): ${freshCam.ip} → ${matched.ip}.`;
      console.log(`[DHCP] ${msg}`);
      logEvent(freshCam.id, 'camera_ip_updated', msg);
      notifier.notify({
        cameraId: freshCam.id,
        cameraName: freshCam.name,
        channelNumber: freshCam.channel_number,
        eventType: 'camera_ip_updated',
        message: msg,
      }).catch(() => {});

      const state = this.workers.get(freshCam.id);
      if (state) state.retries = 0;
      if (mediamtxManager.ready) {
        await mediamtxManager.syncCamera(updated).catch(() => {});
      }
      await this.restartCamera(freshCam.id);
      return true;
    } catch {
      return false;
    } finally {
      this._rediscoveringCameras.delete(camera.id);
    }
  }

  _parseTelemetryLine(state, text) {
    const resMatch = text.match(/Video:\s*[^,]+,\s*[^,]+,\s*(\d{3,4}x\d{3,4})/i);
    if (resMatch) state.resolution = resMatch[1];

    const streamFpsMatch = text.match(/(\d+(?:\.\d+)?)\s*fps,\s*\d+(?:\.\d+)?\s*tbr/i);
    if (streamFpsMatch) {
      state.fps = Number(streamFpsMatch[1]);
    }

    const liveFpsMatch = text.match(/fps=\s*(\d+(?:\.\d+)?)/i);
    if (liveFpsMatch && Number(liveFpsMatch[1]) > 0) {
      state.fps = Number(liveFpsMatch[1]);
    }

    const frameMatch = text.match(/frame=\s*(\d+)/i);
    if (frameMatch) {
      const frameNum = Number(frameMatch[1]);
      if (frameNum > (state.lastFrameNum || 0)) {
        state.lastFrameNum = frameNum;
        const nowMs = Date.now();
        state.lastFrameAt = nowMs;
        state.lastProgressAt = nowMs;
      }
    }

    const bitrateMatch = text.match(/bitrate=\s*(\d+(?:\.\d+)?)kbits\/s/i);
    if (bitrateMatch) {
      state.bitrateKbps = Math.round(Number(bitrateMatch[1]));
    }
  }

  _spawnSubWorkerIfNeeded(camera, state) {
    if (!this._usesSubWorker(camera, state)) {
      return;
    }

    if (state.subRestartTimer) {
      clearTimeout(state.subRestartTimer);
      state.subRestartTimer = null;
    }
    if (state.subProc && state.subProc.exitCode === null) {
      const oldSub = state.subProc;
      state.subProc = null;
      this._forceKillProcess(oldSub);
    }

    const ffmpegBin = resolveBinary('ffmpeg');
    const resolved = this._resolveInputUrl(camera, 'sub');
    if (!resolved.url) return;

    if (
      !resolved.isLoopback &&
      mediamtxManager.ready &&
      /^rtsps?:\/\//i.test(resolved.url) &&
      (state.subMtxWaitRetries || 0) < 3
    ) {
      state.subMtxWaitRetries = (state.subMtxWaitRetries || 0) + 1;
      this._scheduleSubRespawn(camera.id, 1500);
      return;
    }
    state.subMtxWaitRetries = 0;

    const subHlsDir = this.getCameraHlsDir(camera.id, 'sub');
    this._cleanHlsDir(subHlsDir);

    const recordMode = this._getEffectiveRecordMode(camera);
    const aiEnabled = (camera.ai_mode || 'off') !== 'off';
    const motionOnSub = recordMode === 'motion' || aiEnabled;
    const aiPipeOnSub = motionOnSub && aiEnabled;

    const args = this._buildInputArgs(resolved.url, camera.transport, resolved.isLoopback, (motionOnSub || camera.hls_transcode) ? 1 : 0);
    args.push(
      '-map', '0:v:0',
      '-an',
      '-c:v', camera.hls_transcode ? 'libx264' : 'copy',
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_list_size', '10',
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist',
      '-hls_segment_filename', path.join(subHlsDir, 'seg_%05d.ts'),
      path.join(subHlsDir, 'index.m3u8')
    );

    if (motionOnSub) {
      args.push(
        '-map', '0:v:0',
        '-an',
        '-vf', `fps=4,scale=${MOTION_W}:${MOTION_H},format=gray`,
        '-f', 'rawvideo',
        'pipe:1'
      );
      if (aiPipeOnSub) {
        args.push(
          '-map', '0:v:0',
          '-an',
          '-vf', `fps=4,scale=${AI_RGB_W}:${AI_RGB_H}:force_original_aspect_ratio=decrease,pad=${AI_RGB_W}:${AI_RGB_H}:(ow-iw)/2:(oh-ih)/2,format=rgb24`,
          '-f', 'rawvideo',
          'pipe:3'
        );
      }
    }

    state.subLastProgressAt = Date.now();
    const proc = spawn(ffmpegBin, args, {
      windowsHide: true,
      stdio: ['pipe', motionOnSub ? 'pipe' : 'ignore', 'pipe', aiPipeOnSub ? 'pipe' : 'ignore'],
    });
    if (proc.stdin) proc.stdin.on('error', () => {});
    proc.on('error', (err) => this._recordFailure(state, `[Sub] ${err.message}`));
    state.subProc = proc;
    state.subUsingLoopback = resolved.isLoopback;

    let subErrTail = '';
    if (proc.stderr) {
      proc.stderr.on('data', (c) => {
        subErrTail = (subErrTail + c.toString()).slice(-800);
        if (/frame=/i.test(c.toString())) {
          state.subLastProgressAt = Date.now();
        }
      });
    }

    if (motionOnSub && proc.stdout) {
      this._attachMotionAnalyzer(camera, state, proc, 'sub');
    }
    if (aiPipeOnSub && proc.stdio[3]) {
      this._attachAiRgbPipe(state, proc, 'sub');
    }

    proc.on('exit', (code) => {
      if (state.subProc === proc) {
        state.subProc = null;
      } else {
        // Stale sub-process replaced by newer worker; do not schedule duplicate restart
        return;
      }
      if (this.shuttingDown || state.subStopping) return;
      const freshCam = getCameraById(camera.id);
      if (!freshCam || !freshCam.enabled) return;

      const subErr = sanitizeCredentials(
        subErrTail.trim().split(/\r?\n/).slice(-1)[0] || `Sub-stream encerrou (${code})`
      );
      this._recordFailure(state, `[Sub] ${subErr}`);

      state.subRetries += 1;
      const delayMs = Math.min(30000, 4000 * Math.pow(1.5, Math.min(state.subRetries - 1, 5)));
      this._scheduleSubRespawn(camera.id, delayMs);
    });
  }

  _getAiCapabilities(aiMode = 'off') {
    const mode = String(aiMode || 'off');
    return {
      mode,
      enabled: mode !== 'off',
      detectFaces: mode === 'person_face' || mode === 'all_face',
      detectVehicles: mode === 'all' || mode === 'all_face',
      detectAnimals: mode === 'all' || mode === 'all_face',
    };
  }

  _getAiFrameSize(camera, state, role = 'sub') {
    const mtx = mediamtxManager.getPathTelemetry(camera.id, role);
    if (mtx && mtx.width > 0 && mtx.height > 0) {
      return { width: mtx.width, height: mtx.height };
    }
    if (role === 'sub') {
      const mtxMain = mediamtxManager.getPathTelemetry(camera.id, 'main');
      if (mtxMain && mtxMain.width > 0 && mtxMain.height > 0) {
        return { width: mtxMain.width, height: mtxMain.height };
      }
    }
    if (state && state.resolution && /^\d+x\d+$/.test(state.resolution)) {
      const [w, h] = state.resolution.split('x').map(Number);
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    return { width: 1280, height: 720 };
  }

  _recordMotionOrExtend(camera, state, ts, preSeconds, postSeconds, opts = {}) {
    state.motionDetected = true;
    state.lastMotionAt = ts;
    if (this.diskFullLock || !state.mainProc) return;
    if (!state.motionCapture) {
      this._startMotionCapture(camera, state, ts, preSeconds, postSeconds, opts);
    } else {
      state.motionCapture.activeUntil = ts + postSeconds * 1000;
    }
  }

  _attachAiRgbPipe(state, proc, sourceRole = 'sub') {
    const stream = proc.stdio && proc.stdio[3];
    if (!stream) return;
    let buf = Buffer.alloc(0);

    stream.on('data', (chunk) => {
      const activeProc = sourceRole === 'sub' ? state.subProc : state.mainProc;
      if (activeProc !== proc || this.shuttingDown) return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length >= AI_RGB_FRAME_BYTES) {
        const frame = buf.subarray(0, AI_RGB_FRAME_BYTES);
        buf = buf.subarray(AI_RGB_FRAME_BYTES);
        state.latestAiRgb640 = Buffer.from(frame);
        state.latestAiRgbAt = Date.now();
        state.latestAiRgbRole = sourceRole;
      }
      if (buf.length > AI_RGB_FRAME_BYTES * 2) {
        buf = buf.subarray(buf.length - AI_RGB_FRAME_BYTES);
      }
    });
  }

  _attachMotionAnalyzer(camera, state, proc, sourceRole = 'main') {
    let buffer = Buffer.alloc(0);
    let prevFrame = null;
    const sensitivity = Math.min(100, Math.max(5, Number(camera.motion_sensitivity || 50)));
    const preSeconds = Math.min(10, Math.max(2, Number(camera.motion_pre_seconds || 4)));
    const postSeconds = Math.min(300, Math.max(5, Number(camera.motion_post_seconds || 30)));
    const thresholdPct = Math.max(0.25, (101 - sensitivity) * 0.08);
    const pixelDeltaThreshold = 22;
    const cellW = MOTION_W / MOTION_GRID_COLS;
    const cellH = MOTION_H / MOTION_GRID_ROWS;
    const gridCounts = new Uint16Array(MOTION_GRID_COLS * MOTION_GRID_ROWS);

    const roiInfo = buildRoiMask(camera.motion_roi);
    const roiMask = roiInfo ? roiInfo.mask : null;
    const denom = roiInfo ? roiInfo.activePixels : MOTION_FRAME_BYTES;

    proc.stdout.on('data', (chunk) => {
      const activeProc = sourceRole === 'sub' ? state.subProc : state.mainProc;
      if (activeProc !== proc || this.shuttingDown) return;
      state.lastFrameAt = Date.now();
      if (sourceRole === 'sub') {
        state.subAnalyzedAt = state.lastFrameAt;
        state.subLastProgressAt = state.lastFrameAt;
        state.subRetries = 0;
      }
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= MOTION_FRAME_BYTES) {
        const frame = buffer.subarray(0, MOTION_FRAME_BYTES);
        buffer = buffer.subarray(MOTION_FRAME_BYTES);

        if (prevFrame) {
          if (!isInsideMotionSchedule(camera.motion_schedule)) {
            state.motionDetected = false;
            state.motionScore = 0;
            prevFrame = Buffer.from(frame);
            continue;
          }

          let changed = 0;
          gridCounts.fill(0);
          for (let y = 0; y < MOTION_H; y++) {
            const rowOff = y * MOTION_W;
            const gyOffset = Math.floor(y / cellH) * MOTION_GRID_COLS;
            for (let x = 0; x < MOTION_W; x++) {
              const idx = rowOff + x;
              if ((!roiMask || roiMask[idx]) && Math.abs(frame[idx] - prevFrame[idx]) > pixelDeltaThreshold) {
                changed++;
                gridCounts[gyOffset + Math.floor(x / cellW)]++;
              }
            }
          }

          let maxCellChanged = 0;
          let minGx = MOTION_GRID_COLS;
          let minGy = MOTION_GRID_ROWS;
          let maxGx = -1;
          let maxGy = -1;
          for (let gy = 0; gy < MOTION_GRID_ROWS; gy++) {
            for (let gx = 0; gx < MOTION_GRID_COLS; gx++) {
              const c = gridCounts[gy * MOTION_GRID_COLS + gx];
              if (c > maxCellChanged) maxCellChanged = c;
              if (c >= 6) {
                if (gx < minGx) minGx = gx;
                if (gy < minGy) minGy = gy;
                if (gx > maxGx) maxGx = gx;
                if (gy > maxGy) maxGy = gy;
              }
            }
          }

          const motionRect = maxGx >= minGx && maxGy >= minGy
            ? {
                x: minGx / MOTION_GRID_COLS,
                y: minGy / MOTION_GRID_ROWS,
                w: (maxGx - minGx + 1) / MOTION_GRID_COLS,
                h: (maxGy - minGy + 1) / MOTION_GRID_ROWS,
              }
            : null;

          const changedPct = (changed / denom) * 100;
          state.motionScore = +changedPct.toFixed(2);

          const now = Date.now();
          const aiMode = camera.ai_mode || 'off';
          const aiEnabled = aiMode !== 'off';
          const aiFloorPct = Math.min(thresholdPct, 0.35);
          const motionHit = aiEnabled
            ? (changedPct >= aiFloorPct || maxCellChanged >= 8)
            : (changedPct >= thresholdPct);
          const periodicSweep = aiEnabled &&
            !motionHit &&
            now - (state.aiLastEvalAt || 0) >= 5000 &&
            state.latestAiRgb640 &&
            now - (state.latestAiRgbAt || 0) < 2500 &&
            sampleHostCpuPercent() < 75;

          if ((motionHit || periodicSweep) && !this.diskFullLock) {
            if (motionHit && motionRect) {
              state.lastMotionRect = motionRect;
              state.lastMotionRectAt = now;
            }
            if (aiEnabled) {
              this._scheduleAiMotionEvaluation(camera, state, now, preSeconds, postSeconds);
            } else if (this._getEffectiveRecordMode(camera) === 'motion') {
              this._recordMotionOrExtend(camera, state, now, preSeconds, postSeconds);
            }
          } else {
            if (state.motionDetected && now - state.lastMotionAt > 3000) {
              state.motionDetected = false;
            }
            if ((state.aiPersonDetected || state.aiVehicleDetected || state.aiAnimalDetected) && now - state.aiLastResultAt > 2500) {
              state.aiPersonDetected = false;
              state.aiVehicleDetected = false;
              state.aiAnimalDetected = false;
              state.aiVehicleLabels = [];
            }
            if (Array.isArray(state.aiDetections) && state.aiDetections.length > 0 && now - state.aiLastResultAt > 2000) {
              state.aiDetections = [];
            }
            if (state.aiFaceLabel && now - state.aiLastFaceAt > 3000) {
              state.aiFaceLabel = '';
              state.aiFaceAuthorized = null;
            }
          }
        }

        prevFrame = Buffer.from(frame);
      }
    });
  }

  _scheduleAiMotionEvaluation(camera, state, now, preSeconds, postSeconds) {
    if (this.shuttingDown || state.aiBusy) return;
    if (state.aiCooldownUntil && now < state.aiCooldownUntil) return;
    const cpu = sampleHostCpuPercent();
    const minInterval = cpu >= 88 ? 2600 : cpu >= 78 ? 1300 : 650;
    if (now - (state.aiLastEvalAt || 0) < minInterval) return;
    state.aiBusy = true;
    state.aiLastEvalAt = now;

    this._evaluateMotionWithAi(camera, state, preSeconds, postSeconds)
      .catch(() => {})
      .finally(() => {
        state.aiBusy = false;
      });
  }

  /** Instante aproximado da imagem que captureSnapshot() devolve (começo do último segmento HLS). */
  _latestHlsFrameAt(cameraId) {
    const now = Date.now();
    try {
      const dir = path.join(this.getHlsBaseDir(), `cam_${cameraId}`, 'main');
      const last = fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).sort().pop();
      const st = fs.statSync(path.join(dir, last));
      if (now - st.mtimeMs >= 20000) return now;
      const born = st.birthtimeMs;
      return born > 0 && born <= now && now - born < 20000 ? born : Math.min(now, st.mtimeMs - 2000);
    } catch {
      return now;
    }
  }

  async _evaluateMotionWithAi(camera, state, preSeconds, postSeconds) {
    const freshCam = getCameraById(camera.id) || camera;
    const caps = this._getAiCapabilities(freshCam.ai_mode);
    if (!caps.enabled || this.shuttingDown) return;

    const isMotionRec = this._getEffectiveRecordMode(freshCam) === 'motion';
    const recentMotionRect = (state.lastMotionRect && Date.now() - (state.lastMotionRectAt || 0) <= 2500)
      ? state.lastMotionRect
      : null;
    const tracker = state.aiTracker || (state.aiTracker = new AiTracker());
    const rules = parseRules(freshCam.ai_rules);

    // Posição só vale junto com o instante da imagem: frameAt acompanha cada fonte
    const rgbFrame = state.latestAiRgb640;
    let frameAt = (state.latestAiRgbAt || 0) - AI_PIPE_LAG_MS;
    const hasFreshRgbPipe = Boolean(rgbFrame && Date.now() - (state.latestAiRgbAt || 0) < 2500);
    let snapBuf = null;
    const takeSnap = async () => {
      const at = this._latestHlsFrameAt(freshCam.id);
      const buf = await this.captureSnapshot(freshCam.id, { quality: 'main' });
      return { buf, at };
    };

    if (!hasFreshRgbPipe) {
      try {
        const snap = await takeSnap();
        snapBuf = snap.buf;
        frameAt = snap.at;
      } catch {
        snapBuf = null;
      }
      if (!snapBuf) {
        if (isMotionRec) {
          this._recordMotionOrExtend(freshCam, state, Date.now(), preSeconds, postSeconds);
        }
        return;
      }
    }

    const faceOpts = () => ({
      detectFaces: true,
      authorizedFaces: listAuthorizedFaces({ activeOnly: true }),
      minFaceSim: Math.min(0.65, Math.max(0.30, Number(getSetting('face_similarity_threshold', '0.42')) || 0.42)),
      focusRect: recentMotionRect,
    });

    let result;
    try {
      if (hasFreshRgbPipe) {
        result = await aiAnalyzer.analyzeRgb640(rgbFrame, {
          detectFaces: false,
          frameSize: this._getAiFrameSize(freshCam, state, state.latestAiRgbRole || 'main'),
          focusRect: recentMotionRect,
          getHighResInput: async () => {
            const snap = await takeSnap();
            snapBuf = snap.buf;
            frameAt = snap.at;
            return snap.buf;
          },
        });
      } else {
        result = await aiAnalyzer.analyzeImage(snapBuf, caps.detectFaces
          ? faceOpts()
          : { detectFaces: false, focusRect: recentMotionRect });
      }
    } catch (err) {
      state.aiLastSummary = `IA indisponível (${err.message})`;
      if (isMotionRec) {
        this._recordMotionOrExtend(freshCam, state, Date.now(), preSeconds, postSeconds);
      }
      return;
    }

    const evalAt = Date.now();
    // Gravação: qualquer indício conta. Tela e alertas: só o que a IA viu com segurança.
    const wantsRecord = Boolean(
      result.hasPerson ||
      (caps.detectVehicles && result.hasVehicle) ||
      (caps.detectAnimals && result.hasAnimal)
    );
    if (wantsRecord && isMotionRec) {
      this._recordMotionOrExtend(freshCam, state, evalAt, preSeconds, postSeconds, {
        skipDefaultMotionNotify: true,
      });
    }

    const vehicles = caps.detectVehicles ? (result.vehicles || []).filter(isConfidentVehicle) : [];
    const animals = result.animals || [];
    const showAnimals = caps.detectAnimals || (!result.hasPerson && vehicles.length === 0);
    const toDet = (kind) => (d) => ({
      kind,
      rawLabel: d.label,
      label: kind === 'person' ? 'Pessoa' : (d.ptLabel || aiAnalyzer.translateLabel(d.label)),
      score: d.score,
      box: d.normBox,
    });
    const dets = [
      ...(result.persons || []).slice(0, 5).map(toDet('person')),
      ...vehicles.slice(0, 5).map(toDet('vehicle')),
      ...(showAnimals ? animals.slice(0, 4).map(toDet('animal')) : []),
    ].filter((d) => d.box && d.box.w > 0 && d.box.h > 0);

    const seen = tracker.update(dets, frameAt);
    if (seen) {
      state.aiFrameAt = frameAt;
      state.aiSeenIds = seen.map((t) => t.id);
    }

    state.aiLastResultAt = evalAt;
    state.aiPersonDetected = Boolean(result.hasPerson);
    state.aiVehicleDetected = vehicles.length > 0;
    state.aiVehicleLabels = Array.from(new Set(vehicles.map((v) => v.ptLabel || aiAnalyzer.translateLabel(v.label))));
    state.aiAnimalDetected = Boolean(result.hasAnimal && showAnimals);
    state.aiLastElapsedMs = result.elapsedMs || 0;
    state.aiLastSummary = result.summary || '';
    this._refreshAiDetections(state);

    if (wantsRecord) {
      state.aiCooldownUntil = 0;
    } else if (result.hasAnimal) {
      state.aiCooldownUntil = evalAt + 1800;
    } else if (result.hasVehicle) {
      state.aiCooldownUntil = evalAt + 1400;
    } else {
      state.aiCooldownUntil = evalAt + 700;
    }
    if (!result.hasPerson || evalAt - (state.aiLastFaceAt || 0) > 3000) {
      state.aiFaceLabel = '';
      state.aiFaceAuthorized = null;
    }

    const chLabel = `CH${String(freshCam.channel_number).padStart(2, '0')} (${freshCam.name})`;
    const notify = (eventType, message, buf) => {
      const send = (snapshotBuffer) => notifier.notify({
        cameraId: freshCam.id,
        cameraName: freshCam.name,
        channelNumber: freshCam.channel_number,
        eventType,
        message,
        snapshotBuffer,
      }).catch(() => {});
      if (buf) send(buf);
      else this.captureSnapshot(freshCam.id, { quality: 'main' }).then(send, () => send(null));
    };

    // Linha virtual / áreas: com alguma desenhada, só elas geram alerta (o histórico continua registrando tudo)
    if (rules && seen) {
      const hits = tracker.evaluateRules(seen, rules);
      for (const { track, type, index } of hits) {
        const who = track.identity && track.identity.authorized ? track.identity.label : track.label;
        const msg = type === 'line'
          ? `${who} cruzou a linha ${index + 1} na câmera ${chLabel}.`
          : `${who} entrou na área ${index + 1} na câmera ${chLabel}.`;
        logEvent(freshCam.id, type === 'line' ? 'line_crossed' : 'area_entered', msg);
        notify(type === 'line' ? 'line_crossed' : 'area_entered', msg, null);
      }
    }

    if (result.hasPerson && evalAt - (state.lastPersonLogAt || 0) >= 30000) {
      state.lastPersonLogAt = evalAt;
      const pMsg = `Pessoa detectada na câmera ${chLabel} (IA: ${result.summary}).`;
      logEvent(freshCam.id, 'person_detected', pMsg);
      if (!caps.detectFaces && !rules) notify('person_detected', pMsg, snapBuf);
    }

    if (vehicles.length > 0 && evalAt - (state.lastVehicleLogAt || 0) >= 20000) {
      state.lastVehicleLogAt = evalAt;
      const vMsg = `Veículo detectado (${state.aiVehicleLabels.join(', ') || 'Veículo'}) na câmera ${chLabel}.`;
      logEvent(freshCam.id, 'vehicle_detected', vMsg);
      if (!rules) notify('vehicle_detected', vMsg, snapBuf);
    }

    if (result.hasAnimal) {
      const animalList = animals.map((a) => a.ptLabel || aiAnalyzer.translateLabel(a.label)).join(', ');
      if (caps.detectAnimals) {
        if (evalAt - (state.lastAnimalLogAt || 0) >= 25000) {
          state.lastAnimalLogAt = evalAt;
          const aMsg = `Animal detectado (${animalList}) na câmera ${chLabel}.`;
          logEvent(freshCam.id, 'animal_detected', aMsg);
          if (!rules) notify('animal_detected', aMsg, snapBuf);
        }
      } else if (!result.hasPerson && isMotionRec && evalAt - (state.lastAnimalSkipLogAt || 0) >= 30000) {
        state.lastAnimalSkipLogAt = evalAt;
        state.aiLastSummary = `Ignorado pela IA (animal: ${animalList})`;
        logEvent(freshCam.id, 'ai_ignored_animal', `Movimento de animal (${animalList}) ignorado pela IA em ${chLabel}.`);
      }
    }

    if (caps.detectFaces && result.hasPerson) {
      const ctx = { freshCam, state, tracker, rules, chLabel, notify };
      if (!hasFreshRgbPipe) {
        this._applyFaces(ctx, result, frameAt, snapBuf);
      } else {
        // Em segundo plano: ler o rosto em HD é lento e não pode atrasar a posição dos quadrados
        this._scheduleFaceStage(ctx, result, takeSnap, faceOpts);
      }
    }
  }

  _refreshAiDetections(state) {
    const ids = new Set(state.aiSeenIds || []);
    state.aiDetections = ((state.aiTracker && state.aiTracker.tracks) || [])
      .filter((t) => ids.has(t.id))
      .map((t) => ({
        id: t.id,
        kind: t.kind,
        label: t.identity ? t.identity.label : t.label,
        rawLabel: t.rawLabel,
        authorized: t.identity ? t.identity.authorized : null,
        score: t.score,
        box: t.box,
      }));
  }

  _scheduleFaceStage(ctx, stage1, takeSnap, faceOpts) {
    const { freshCam, state, tracker } = ctx;
    const now = Date.now();
    if (state.aiFaceBusy || now - (state.aiFaceStageAt || 0) < 1500) return;

    const people = tracker.tracks.filter((t) => t.kind === 'person' && (state.aiSeenIds || []).includes(t.id));
    if (people.length > 0 && people.every((t) => t.identity && t.identity.authorized && now - t.identity.at < 10000)) {
      state.aiFaceLabel = Array.from(new Set(people.map((t) => t.identity.label))).join(', ');
      state.aiFaceAuthorized = true;
      state.aiLastFaceAt = now;
      return;
    }
    state.aiFaceStageAt = now;

    // Longe demais para ler o rosto: nem tenta (evita "Não autorizado" falso e poupa processador)
    const mainH = this._getAiFrameSize(freshCam, state, 'main').height;
    const tallest = Math.max(0, ...(stage1.persons || []).map((p) => (p.normBox ? p.normBox.h : 0)));
    if (tallest * mainH < MIN_PERSON_HEIGHT_FOR_FACE_PX) {
      this._applyFaces(ctx, { faces: [], persons: stage1.persons }, now, null);
      return;
    }

    state.aiFaceBusy = true;
    (async () => {
      const snap = await takeSnap();
      const res = await aiAnalyzer.analyzeImage(snap.buf, faceOpts());
      if (!this.shuttingDown) this._applyFaces(ctx, res, snap.at, snap.buf);
    })()
      .catch(() => {})
      .finally(() => { state.aiFaceBusy = false; });
  }

  _applyFaces(ctx, res, at, snapBuf) {
    const { freshCam, state, tracker, rules, chLabel, notify } = ctx;
    const now = Date.now();
    const srcW = (res.frameSize && res.frameSize.width) || 0;
    // Rosto pequeno demais não prova nada, nem a favor nem contra
    const faces = (res.faces || []).filter((f) => {
      const px = f.normBox && srcW ? f.normBox.w * srcW : 0;
      return px >= (f.authorized ? MIN_FACE_PX_MATCH : MIN_FACE_PX_UNKNOWN);
    });

    const authorized = [];
    const unknown = [];
    for (const f of faces) {
      const cx = f.normBox.x + f.normBox.w / 2;
      const cy = f.normBox.y + f.normBox.h / 2;
      const owner = (res.persons || []).find((p) => p.normBox &&
        cx >= p.normBox.x && cx <= p.normBox.x + p.normBox.w && cy >= p.normBox.y && cy <= p.normBox.y + p.normBox.h);
      const track = owner ? tracker.findPersonAt(owner.normBox, at) : null;
      if (f.authorized) {
        authorized.push(f);
        if (track) track.identity = { label: f.matchName, authorized: true, at: now };
      } else if (!(track && track.identity && track.identity.authorized)) {
        // Quem já foi reconhecido não vira "não autorizado" só por virar o rosto
        unknown.push({ face: f, track });
        if (track) track.identity = { label: 'Não autorizado', authorized: false, at: now };
      }
    }
    this._refreshAiDetections(state);

    if (authorized.length > 0) {
      state.aiFaceLabel = Array.from(new Set(authorized.map((f) => f.matchName).filter(Boolean))).join(', ');
      state.aiFaceAuthorized = true;
      state.aiLastFaceAt = now;
    } else if (unknown.length > 0) {
      state.aiFaceLabel = 'Não autorizado';
      state.aiFaceAuthorized = false;
      state.aiLastFaceAt = now;
    }

    const recognizedNearby = tracker.tracks.some((t) => t.identity && t.identity.authorized && now - t.at < 4000);
    const anyMode = freshCam.ai_face_alert_mode === 'any_unrecognized';
    if (unknown.length > 0 || (anyMode && authorized.length === 0 && !recognizedNearby)) {
      const msg = unknown.length > 0
        ? `ALERTA: Pessoa NÃO AUTORIZADA detectada em ${chLabel} (similaridade máx: ${Math.round((unknown[0].face.similarity || 0) * 100)}%).`
        : `ALERTA: Pessoa detectada sem rosto autorizado identificado em ${chLabel}.`;
      // Com linha/área desenhada, só alerta sobre quem passou por ela
      const allowed = !rules || tracker.tracks.some((t) => t.ruleHitAt && now - t.at < 6000 &&
        !(t.identity && t.identity.authorized));
      if (allowed && now - (state.lastUnauthAlertAt || 0) >= 20000) {
        state.lastUnauthAlertAt = now;
        state.lastUnauthLogAt = now;
        logEvent(freshCam.id, 'face_unauthorized', msg);
        notify('face_unauthorized', msg, snapBuf);
      } else if (!allowed && now - (state.lastUnauthLogAt || 0) >= 20000) {
        state.lastUnauthLogAt = now;
        logEvent(freshCam.id, 'face_unauthorized', msg);
      }
    } else if (authorized.length > 0 && now - (state.lastAuthFaceLogAt || 0) >= 45000) {
      state.lastAuthFaceLogAt = now;
      logEvent(freshCam.id, 'face_authorized', `Rosto autorizado identificado em ${chLabel}: ${state.aiFaceLabel}.`);
    }
  }

  /** Só memória (sem banco): consultado várias vezes por segundo pela tela ao vivo. */
  getAiOverlay() {
    const now = Date.now();
    const out = {};
    for (const [id, w] of this.workers) {
      if (!w.aiFrameAt || now - w.aiLastResultAt > 6000) continue;
      out[id] = { ageMs: now - w.aiFrameAt, items: w.aiDetections || [] };
    }
    return out;
  }

  _startMotionCapture(camera, state, now, preSeconds, postSeconds, opts = {}) {
    const mainHlsDir = this.getCameraHlsDir(camera.id, 'main');
    const motionTmpTag = process.env.NVR_MOTION_TMP_TAG || 'meu-nvr-motion';
    const tempDir = ensureDir(path.join(os.tmpdir(), motionTmpTag, `cam_${camera.id}_${now}`));
    const preSegmentsCount = Math.max(1, Math.min(6, Math.round(preSeconds / 2)));

    const capture = {
      id: `${now}`,
      cameraId: camera.id,
      channelNumber: camera.channel_number,
      startedAt: now,
      activeUntil: now + postSeconds * 1000,
      tempDir,
      copiedNames: new Set(),
      copiedFiles: [],
      finalizing: false,
    };

    try {
      const tsFiles = fs
        .readdirSync(mainHlsDir)
        .filter((f) => /^seg_\d+\.ts$/.test(f))
        .sort();
      const completed = tsFiles.slice(0, -1);
      const preBuffer = completed.slice(-preSegmentsCount);
      if (preBuffer.length > 0) {
        capture.startedAt = now - preBuffer.length * 2000;
      }
      for (const name of preBuffer) {
        const src = path.join(mainHlsDir, name);
        const st = fs.statSync(src);
        if (st.size < 1024 || (now - st.mtimeMs) > (preSeconds * 1000 + 25000)) {
          continue;
        }
        const dst = path.join(tempDir, name);
        fs.copyFileSync(src, dst);
        capture.copiedNames.add(name);
        capture.copiedFiles.push(dst);
      }
    } catch {
      // ignore pre-buffer copy issues
    }

    state.motionCapture = capture;
    if (!opts.skipDefaultMotionNotify) {
      const msg = `Movimento detectado na câmera CH${String(camera.channel_number).padStart(2, '0')} (${camera.name}). Gravação iniciada.`;
      logEvent(camera.id, 'motion', msg);

      this.captureSnapshot(camera.id)
        .then((snapBuf) => {
          notifier.notify({
            cameraId: camera.id,
            cameraName: camera.name,
            channelNumber: camera.channel_number,
            eventType: 'motion',
            message: msg,
            snapshotBuffer: snapBuf,
          }).catch(() => {});
        })
        .catch(() => {
          notifier.notify({
            cameraId: camera.id,
            cameraName: camera.name,
            channelNumber: camera.channel_number,
            eventType: 'motion',
            message: msg,
          }).catch(() => {});
        });
    }
  }

  pumpMotionCaptures() {
    if (this.shuttingDown) return;
    const now = Date.now();

    for (const state of this.workers.values()) {
      const cap = state.motionCapture;
      if (!cap || cap.finalizing) continue;

      const mainHlsDir = this.getCameraHlsDir(state.cameraId, 'main');
      const expired = now >= cap.activeUntil;
      const maxBlockReached = now - cap.startedAt >= 300000;

      try {
        if (fs.existsSync(mainHlsDir)) {
          const tsFiles = fs
            .readdirSync(mainHlsDir)
            .filter((f) => /^seg_\d+\.ts$/.test(f))
            .sort();
          const readyList = expired ? tsFiles : tsFiles.slice(0, -1);
          for (const name of readyList) {
            if (cap.copiedNames.has(name)) continue;
            const src = path.join(mainHlsDir, name);
            const st = fs.statSync(src);
            if (st.size < 1024 || st.mtimeMs < cap.startedAt - 20000) continue;
            const dst = path.join(cap.tempDir, name);
            fs.copyFileSync(src, dst);
            cap.copiedNames.add(name);
            cap.copiedFiles.push(dst);
          }
        }
      } catch {
        // ignore transient copy errors
      }

      if (expired || maxBlockReached) {
        this._finalizeMotionCapture(state, false).then(() => {
          if (maxBlockReached && state.motionDetected && !this.diskFullLock) {
            const cam = getCameraById(state.cameraId);
            if (cam) {
              const preSec = Math.min(10, Math.max(2, Number(cam.motion_pre_seconds || 4)));
              const postSec = Math.min(300, Math.max(5, Number(cam.motion_post_seconds || 30)));
              this._startMotionCapture(cam, state, Date.now(), preSec, postSec);
            }
          }
        });
      }
    }
  }

  async _finalizeMotionCapture(state, forceFlush) {
    const cap = state.motionCapture;
    if (!cap || cap.finalizing) return;
    cap.finalizing = true;
    state.motionCapture = null;

    const cleanupTemp = () => {
      try {
        fs.rmSync(cap.tempDir, { recursive: true, force: true });
      } catch {}
    };

    try {
      const mainHlsDir = this.getCameraHlsDir(cap.cameraId, 'main');
      if (forceFlush && fs.existsSync(mainHlsDir)) {
        const tsFiles = fs
          .readdirSync(mainHlsDir)
          .filter((f) => /^seg_\d+\.ts$/.test(f))
          .sort();
        for (const name of tsFiles) {
          if (cap.copiedNames.has(name)) continue;
          const src = path.join(mainHlsDir, name);
          if (fs.statSync(src).size > 1024) {
            const dst = path.join(cap.tempDir, name);
            fs.copyFileSync(src, dst);
            cap.copiedNames.add(name);
            cap.copiedFiles.push(dst);
          }
        }
      }

      if (cap.copiedFiles.length === 0) {
        cleanupTemp();
        return;
      }

      const cam = getCameraById(cap.cameraId);
      if (!cam) {
        cleanupTemp();
        return;
      }

      await this._muxTsFilesToMotionMp4(cam, cap.startedAt, cap.copiedFiles, cap.tempDir);
      state.lastSegmentAt = Date.now();
    } catch (err) {
      const msg = `Falha ao salvar clipe de movimento da câmera ${cap.cameraId}: ${err.message}`;
      console.error(`[Motion] ${msg}`);
      logEvent(cap.cameraId, 'recording_error', msg);
      notifier.notify({ cameraId: cap.cameraId, eventType: 'recording_error', message: msg }).catch(() => {});
    } finally {
      cleanupTemp();
    }
  }

  async _muxTsFilesToMotionMp4(cam, startedAt, tsFilePaths, tempDir) {
    const camRecDir = this.getCameraRecordDir(cam);
    const startDate = new Date(startedAt);
    const dateFolder = this._ensureDateSubdir(camRecDir, startDate);
    const fileName = `CH${String(cam.channel_number).padStart(2, '0')}_${formatFileTimestamp(startDate)}_MOV.mp4`;
    const outPath = path.join(dateFolder, fileName);
    const tempOutPath = path.join(tempDir, fileName);

    const listPath = path.join(tempDir, 'concat.txt');
    const listContent = tsFilePaths
      .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(listPath, listContent, 'utf8');

    const ffmpegBin = resolveBinary('ffmpeg');
    await new Promise((resolve, reject) => {
      execFile(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', listPath,
          '-c', 'copy',
          '-bsf:a', 'aac_adtstoasc',
          '-metadata', `creation_time=${startDate.toISOString()}`,
          '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
          tempOutPath,
        ],
        { timeout: 60000, windowsHide: true },
        (err, _so, stderr) => {
          if (err) return reject(new Error(stderr || err.message));
          resolve();
        }
      );
    });

    if (fs.existsSync(tempOutPath)) {
      const st = fs.statSync(tempOutPath);
      if (st.size > 1024) {
        try {
          fs.renameSync(tempOutPath, outPath);
        } catch (renameErr) {
          if (renameErr && renameErr.code === 'EXDEV') {
            fs.copyFileSync(tempOutPath, outPath);
            fs.unlinkSync(tempOutPath);
          } else {
            throw renameErr;
          }
        }
        getDb().prepare(`
          INSERT INTO recordings (camera_id, file_path, file_name, start_time, end_time, duration_sec, size_bytes, status, trigger_type, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'recording', 'motion', ?)
          ON CONFLICT(file_path) DO UPDATE SET trigger_type = 'motion'
        `).run(
          cam.id,
          outPath,
          fileName,
          startedAt,
          Date.now(),
          Math.max(1, (Date.now() - startedAt) / 1000),
          st.size,
          Date.now()
        );
        this._probeAndFinalizeFile(outPath, startedAt);
      }
    }
  }

  /**
   * Recover orphaned temporary motion .ts folders after abrupt power loss or crash.
   */
  reconcileOrphanedMotionCaptures() {
    const motionTmpTag = process.env.NVR_MOTION_TMP_TAG || 'meu-nvr-motion';
    const motionTmpRoot = path.join(os.tmpdir(), motionTmpTag);
    if (!fs.existsSync(motionTmpRoot)) return Promise.resolve(0);
    const tasks = [];
    try {
      const entries = fs.readdirSync(motionTmpRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const m = ent.name.match(/^cam_(\d+)_(\d+)$/);
        const folderPath = path.join(motionTmpRoot, ent.name);
        if (!m) {
          fs.rmSync(folderPath, { recursive: true, force: true });
          continue;
        }
        const cam = getCameraById(Number(m[1]));
        const startedAt = Number(m[2]) || Date.now();
        const tsFiles = fs
          .readdirSync(folderPath)
          .filter((f) => /^seg_\d+\.ts$/.test(f))
          .sort()
          .map((f) => path.join(folderPath, f))
          .filter((p) => fs.statSync(p).size > 1024);

        if (cam && tsFiles.length > 0 && !this.diskFullLock) {
          tasks.push(
            this._muxTsFilesToMotionMp4(cam, startedAt, tsFiles, folderPath)
              .then(() => 1)
              .catch(() => 0)
              .finally(() => {
                try { fs.rmSync(folderPath, { recursive: true, force: true }); } catch {}
              })
          );
        } else {
          fs.rmSync(folderPath, { recursive: true, force: true });
        }
      }
    } catch {
      // ignore
    }
    return Promise.all(tasks).then((res) => res.reduce((a, b) => a + b, 0));
  }

  _ensureDateSubdir(camRecDir, dateObj) {
    const pad = (n) => String(n).padStart(2, '0');
    const folderName = `${dateObj.getFullYear()}-${pad(dateObj.getMonth() + 1)}-${pad(dateObj.getDate())}`;
    return ensureDir(path.join(camRecDir, folderName));
  }

  runWatchdog() {
    if (this.shuttingDown) return;

    const cameras = listCameras();
    const now = Date.now();

    for (const cam of cameras) {
      if (!cam.enabled) continue;
      if (this._cameraBusy.has(cam.id)) continue;

      const state = this.workers.get(cam.id);
      if (!state) {
        this.startCamera(cam.id);
        continue;
      }

      if (mediamtxManager.ready && !mediamtxManager.hasConfiguredPath(cam.id, 'main') && /^rtsps?:\/\//i.test(cam.rtsp_main || '')) {
        mediamtxManager.syncCamera(cam).catch(() => {});
      } else if (
        state.mainProc &&
        !state.mainUsingLoopback &&
        mediamtxManager.isPathReady(cam.id, 'main')
      ) {
        console.log(`[Watchdog] Câmera CH${cam.channel_number} pronta no MediaMTX. Migrando FFmpeg para loopback local.`);
        this.restartCamera(cam.id);
        continue;
      }

      const effectiveMode = this._getEffectiveRecordMode(cam);
      if (state.activeRecordMode && state.activeRecordMode !== effectiveMode) {
        if (cam.record_mode === 'schedule' && effectiveMode !== 'off' && state.activeRecordMode !== 'off') {
          const chLabel = `CH${String(cam.channel_number).padStart(2, '0')} (${cam.name})`;
          const msg = `Agendamento automático: câmera ${chLabel} alternou para ${effectiveMode === 'continuous' ? 'Gravação Contínua' : 'Gravação por Movimento/IA'}.`;
          console.log(`[Agendamento] ${msg}`);
          logEvent(cam.id, 'record_mode_switched', msg);
        }
        this.restartCamera(cam.id);
        continue;
      }

      if (this._getEffectiveRecordMode(cam) !== 'off') {
        const camRecDir = this.getCameraRecordDir(cam);
        this._ensureDateSubdir(camRecDir, new Date());
        this._ensureDateSubdir(camRecDir, new Date(now + 12 * 3600 * 1000));
      }

      if (state.mainProc) {
        const m3u8Path = path.join(this.getCameraHlsDir(cam.id, 'main'), 'index.m3u8');
        let m3u8MtimeMs = 0;
        try {
          if (fs.existsSync(m3u8Path)) {
            const st = fs.statSync(m3u8Path);
            m3u8MtimeMs = st.mtimeMs;
            state.lastProgressAt = Math.max(state.lastProgressAt, st.mtimeMs);
            if (cam.status !== 'online' && now - st.mtimeMs < 15000) {
              updateCameraStatus(cam.id, 'online', '');
            }
          }
        } catch {}

        const hlsFrozen = m3u8MtimeMs > 0 && (now - m3u8MtimeMs > 30000);
        if (now - state.lastProgressAt > 30000 || hlsFrozen) {
          console.warn(`[Watchdog] Câmera CH${cam.channel_number} (${cam.name}) sem progresso há 30s. Reiniciando worker individual...`);
          this._recordFailure(state, 'Stream congelado (watchdog 30s)');
          state.lastProgressAt = now;
          this.restartCamera(cam.id);
          continue;
        }
      } else if (!state.restartTimer && !state.starting) {
        console.warn(`[Watchdog] Câmera CH${cam.channel_number} (${cam.name}) sem worker principal ativo. Reativando...`);
        state.lastProgressAt = now;
        this._scheduleMainRespawn(cam.id, 100);
        continue;
      }

      if (this._checkAiSubHealth(cam, state, now)) continue;

      // Individual sub-stream watchdog
      if (state.subProc && !state.subStopping) {
        const subM3u8 = path.join(this.getCameraHlsDir(cam.id, 'sub'), 'index.m3u8');
        try {
          if (fs.existsSync(subM3u8)) {
            state.subLastProgressAt = Math.max(state.subLastProgressAt, fs.statSync(subM3u8).mtimeMs);
          }
        } catch {}
        if (now - state.subLastProgressAt > 40000) {
          this._recordFailure(state, 'Sub-stream congelado (watchdog 40s)');
          state.subLastProgressAt = now;
          state.subStopping = true;
          const procToStop = state.subProc;
          state.subProc = null;
          this._terminateProcess(procToStop).finally(() => {
            state.subStopping = false;
            if (!this.shuttingDown) {
              this._scheduleSubRespawn(cam.id, 200);
            }
          });
        }
      } else if (this._usesSubWorker(cam, state) && !state.subRestartTimer && !state.subStopping && !state.starting) {
        state.subLastProgressAt = now;
        this._scheduleSubRespawn(cam.id, 200);
      }
    }
  }

  scanActiveSegments() {
    if (this.shuttingDown || !this.isRecordingsDirUsable()) return;
    const db = getDb();
    const cameras = listCameras();
    const now = Date.now();
    // Arquivos já finalizados no banco não precisam de stat + SELECT a cada 4s (travava o Node em HD lento)
    if (now - this._indexedFilesResetAt > 10 * 60 * 1000) {
      this._indexedFiles.clear();
      this._indexedFilesResetAt = now;
    }

    for (const cam of cameras) {
      if (!cam.enabled || cam.record_mode === 'off' || !cam.record_enabled) continue;
      const camRecDir = this.getCameraRecordDir(cam);
      if (!fs.existsSync(camRecDir)) continue;

      const candidateDates = [new Date(), new Date(now - 24 * 3600 * 1000)];
      const mp4Files = [];

      for (const d of candidateDates) {
        const pad = (n) => String(n).padStart(2, '0');
        const dateDir = path.join(
          camRecDir,
          `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        );
        if (!fs.existsSync(dateDir)) continue;
        try {
          for (const name of fs.readdirSync(dateDir)) {
            if (!name.toLowerCase().endsWith('.mp4')) continue;
            const fullPath = path.join(dateDir, name);
            const st = this._indexedFiles.has(fullPath) ? null : fs.statSync(fullPath);
            mp4Files.push({ fullPath, name, st });
          }
        } catch {}
      }

      if (mp4Files.length === 0) continue;
      mp4Files.sort((a, b) => a.name.localeCompare(b.name));

      const latestName = mp4Files[mp4Files.length - 1].name;
      const state = this.workers.get(cam.id);
      const isActivelyRecording = Boolean(state && state.mainProc && this._getEffectiveRecordMode(cam) === 'continuous');

      for (const f of mp4Files) {
        if (!f.st) continue;
        const existing = db
          .prepare('SELECT id, status, size_bytes, start_time FROM recordings WHERE file_path = ?')
          .get(f.fullPath);

        const staleWrite = now - f.st.mtimeMs > 20000;
        const isMotionFile = f.name.includes('_MOV.');
        const isLatestActive = f.name === latestName && isActivelyRecording && !staleWrite && !isMotionFile;
        const parsedStart = parseFileTimestamp(f.name) || Math.round(f.st.birthtimeMs || f.st.mtimeMs);
        const triggerType = isMotionFile ? 'motion' : 'continuous';

        if (isLatestActive && state) {
          state.lastSegmentAt = f.st.mtimeMs;
        }

        if (!existing) {
          db.prepare(`
            INSERT INTO recordings (camera_id, file_path, file_name, start_time, end_time, duration_sec, size_bytes, status, trigger_type, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cam.id,
            f.fullPath,
            f.name,
            parsedStart,
            isLatestActive ? null : Math.round(f.st.mtimeMs),
            isLatestActive ? 0 : Math.max(0, (f.st.mtimeMs - parsedStart) / 1000),
            f.st.size,
            isLatestActive ? 'recording' : 'complete',
            triggerType,
            now
          );

          if (!isLatestActive) {
            this._probeAndFinalizeFile(f.fullPath, parsedStart);
          }
        } else if (existing.status === 'recording') {
          if (isLatestActive) {
            const elapsedSec = Math.max(0, (now - existing.start_time) / 1000);
            db.prepare('UPDATE recordings SET size_bytes = ?, duration_sec = ?, end_time = ? WHERE id = ?')
              .run(f.st.size, elapsedSec, now, existing.id);
          } else {
            this._probeAndFinalizeFile(f.fullPath, existing.start_time);
          }
        } else {
          this._indexedFiles.add(f.fullPath);
        }
      }
    }
  }

  _probeAndFinalizeFile(filePath, startTimeMs) {
    const ffprobeBin = resolveBinary('ffprobe');
    execFile(
      ffprobeBin,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { timeout: 6000, windowsHide: true },
      (err, stdout) => {
        try {
          if (!fs.existsSync(filePath)) return;
          const st = fs.statSync(filePath);
          if (st.size < 1024) {
            try { fs.unlinkSync(filePath); } catch {}
            getDb().prepare('DELETE FROM recordings WHERE file_path = ?').run(filePath);
            return;
          }
          let durationSec = parseFloat(String(stdout || '').trim());
          if (err || Number.isNaN(durationSec) || durationSec <= 0) {
            durationSec = Math.max(0, (st.mtimeMs - startTimeMs) / 1000);
          }
          const endTime = Math.round(startTimeMs + durationSec * 1000);
          getDb()
            .prepare("UPDATE recordings SET duration_sec = ?, end_time = ?, size_bytes = ?, status = 'complete' WHERE file_path = ?")
            .run(durationSec, endTime, st.size, filePath);
        } catch {}
      }
    );
  }

  _finalizeCameraOpenSegments(cameraId) {
    const rows = getDb()
      .prepare("SELECT id, file_path, start_time FROM recordings WHERE camera_id = ? AND status = 'recording'")
      .all(cameraId);

    for (const row of rows) {
      if (fs.existsSync(row.file_path)) {
        this._probeAndFinalizeFile(row.file_path, row.start_time);
      } else {
        getDb().prepare('DELETE FROM recordings WHERE id = ?').run(row.id);
      }
    }
  }

  reconcileDanglingRecordings() {
    const rows = getDb()
      .prepare("SELECT id, file_path, start_time FROM recordings WHERE status = 'recording'")
      .all();

    for (const row of rows) {
      if (fs.existsSync(row.file_path)) {
        this._probeAndFinalizeFile(row.file_path, row.start_time);
      } else {
        getDb().prepare('DELETE FROM recordings WHERE id = ?').run(row.id);
      }
    }
  }

  resolveHlsStreamPath(cameraId, quality = 'sub') {
    const cam = getCameraById(cameraId);
    if (!cam) return null;
    const hlsBase = this.getHlsBaseDir();

    if (quality === 'sub') {
      // Playlist parada (ex.: IA ligada depois) congelaria a imagem: só usa se estiver sendo atualizada
      if (this._isHlsFresh(cam.id, 'sub')) {
        return path.join(hlsBase, `cam_${cam.id}`, 'sub');
      }
    }
    return path.join(hlsBase, `cam_${cam.id}`, 'main');
  }

  captureSnapshot(cameraId, { quality = 'main' } = {}) {
    return new Promise((resolve, reject) => {
      const cam = getCameraById(cameraId);
      if (!cam) return reject(new Error('Câmera não encontrada.'));

      const preferredQuality = (quality === 'sub' && this._hasDistinctSubStream(cam)) ? 'sub' : 'main';
      const candidateDirs = preferredQuality === 'sub'
        ? [
            path.join(this.getHlsBaseDir(), `cam_${cam.id}`, 'sub'),
            path.join(this.getHlsBaseDir(), `cam_${cam.id}`, 'main'),
          ]
        : [path.join(this.getHlsBaseDir(), `cam_${cam.id}`, 'main')];

      let latestTs = null;
      for (const dir of candidateDirs) {
        if (!fs.existsSync(dir)) continue;
        const tsFiles = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.ts'))
          .sort();
        if (tsFiles.length > 0) {
          const candidate = path.join(dir, tsFiles[tsFiles.length - 1]);
          try {
            if (Date.now() - fs.statSync(candidate).mtimeMs < 20000) {
              latestTs = candidate;
              break;
            }
          } catch {}
        }
      }

      const resolved = latestTs ? { url: latestTs, isLoopback: false } : this._resolveInputUrl(cam, preferredQuality);
      if (!resolved.url) {
        return reject(new Error('Câmera sem fonte de vídeo ativa.'));
      }

      const ffmpegBin = resolveBinary('ffmpeg');
      const args = ['-hide_banner', '-loglevel', 'error', '-threads', '1'];
      if (!latestTs && /^rtsps?:\/\//i.test(resolved.url)) {
        args.push('-rtsp_transport', resolved.isLoopback ? 'tcp' : (cam.transport === 'udp' ? 'udp' : 'tcp'), '-timeout', '5000000');
      }
      args.push('-i', resolved.url, '-frames:v', '1', '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1');

      execFile(
        ffmpegBin,
        args,
        { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024, timeout: 8000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout || stdout.length === 0) {
            return reject(new Error('Não foi possível capturar snapshot.'));
          }
          resolve(stdout);
        }
      );
    });
  }

  getRuntimeStatuses() {
    const result = {};
    for (const cam of listCameras()) {
      const w = this.workers.get(cam.id);
      const mainHlsFresh = this._isHlsFresh(cam.id, 'main');
      const subHlsFresh = this._isHlsFresh(cam.id, 'sub');
      // Com IA ligada o SD fica "sob demanda" no MediaMTX: só abre quando alguém assiste
      const subOnDemand = (cam.ai_mode || 'off') !== 'off' && !(w && w.aiOnSub) &&
        this._hasDistinctSubStream(cam) &&
        mediamtxManager.ready &&
        mediamtxManager.hasConfiguredPath(cam.id, 'sub');
      const mode = this._getEffectiveRecordMode(cam);
      const isMotionCapturing = Boolean(w && w.motionCapture);
      const recordingActive = Boolean(
        w &&
          w.mainProc &&
          !this.diskFullLock &&
          (mode === 'continuous' || (mode === 'motion' && isMotionCapturing))
      );

      const mtxMain = mediamtxManager.getPathTelemetry(cam.id, 'main');
      const mtxSub = mediamtxManager.getPathTelemetry(cam.id, 'sub');
      const webrtcReady = Boolean(mtxMain && mtxMain.ready && !cam.hls_transcode);
      const resolution = (mtxMain && mtxMain.width)
        ? `${mtxMain.width}x${mtxMain.height}`
        : (w?.resolution || '');
      const bitrateKbps = (mtxMain && mtxMain.bitrateKbps > 0)
        ? mtxMain.bitrateKbps
        : (w?.bitrateKbps || 0);

      const nowMs = Date.now();
      const freshResult = Boolean(w && nowMs - (w.aiLastResultAt || 0) <= 3000);
      const freshBoxes = Boolean(w && Array.isArray(w.aiDetections) && nowMs - (w.aiLastResultAt || 0) <= 2500);
      const freshFace = Boolean(w && w.aiFaceLabel && nowMs - (w.aiLastFaceAt || 0) <= 3500);

      result[cam.id] = {
        status: cam.status,
        lastError: sanitizeCredentials(cam.last_error || ''),
        hasMainHls: mainHlsFresh,
        hasSubHls: subHlsFresh,
        hasWebRtc: webrtcReady,
        hasWebRtcSub: Boolean(((mtxSub && mtxSub.ready) || (subOnDemand && webrtcReady)) && !cam.hls_transcode),
        recordMode: mode,
        configuredRecordMode: cam.record_mode || (cam.record_enabled ? 'continuous' : 'off'),
        isScheduledAuto: cam.record_mode === 'schedule',
        recordingActive,
        motionDetected: Boolean(w && w.motionDetected),
        motionScore: w ? w.motionScore : 0,
        diskFullLock: this.diskFullLock,
        recordingsUnavailable: this.recordingsUnavailable,
        fps: w ? w.fps : 0,
        resolution,
        bitrateKbps,
        latencyMs: webrtcReady ? 350 : (mainHlsFresh ? 4500 : 0),
        reconnectCount: w ? w.reconnectCount : 0,
        lastFrameAt: w ? w.lastFrameAt : null,
        lastSegmentAt: w ? w.lastSegmentAt : null,
        ffmpegRunning: Boolean(w && w.mainProc),
        subRunning: Boolean(w && w.subProc),
        failureHistory: w ? w.failureHistory : [],
        ptzSupported: cam.ptz_supported === 1 ? true : (cam.ptz_supported === 0 ? false : null),
        aiMode: cam.ai_mode || 'off',
        aiSource: (cam.ai_mode || 'off') === 'off' ? '' : (w && w.aiOnSub ? 'sub' : 'main'),
        aiFaceAlertMode: cam.ai_face_alert_mode || 'unknown_face',
        aiPersonDetected: freshResult ? Boolean(w.aiPersonDetected) : false,
        aiVehicleDetected: freshResult ? Boolean(w.aiVehicleDetected) : false,
        aiVehicleLabels: freshResult && Array.isArray(w.aiVehicleLabels) ? w.aiVehicleLabels : [],
        aiAnimalDetected: freshResult ? Boolean(w.aiAnimalDetected) : false,
        aiFaceLabel: freshFace ? (w.aiFaceLabel || '') : '',
        aiFaceAuthorized: freshFace ? w.aiFaceAuthorized : null,
        aiLastSummary: w ? (w.aiLastSummary || '') : '',
        aiLastElapsedMs: w ? (w.aiLastElapsedMs || 0) : 0,
        aiDetections: freshBoxes ? w.aiDetections : [],
      };
    }
    return result;
  }
}

FfmpegManager.prototype.buildRoiMask = buildRoiMask;
FfmpegManager.prototype.isInsideMotionSchedule = isInsideMotionSchedule;
FfmpegManager.prototype.resolveScheduledRecordMode = resolveScheduledRecordMode;

module.exports = new FfmpegManager();
