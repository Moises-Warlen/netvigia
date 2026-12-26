const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { ROOT_DIR, DATA_DIR, ensureDir, buildAuthenticatedRtspUrl } = require('./utils');
const { getSetting, listCameras, getCameraById } = require('./db');

class MediaMtxManager {
  constructor() {
    this.proc = null;
    this.running = false;
    this.ready = false;
    this.shuttingDown = false;
    this.reloading = false;
    this.spawning = false;
    this.startedAt = 0;
    this.restartTimer = null;
    this.pollTimer = null;
    this.retries = 0;
    this.lastError = '';
    this.version = '';
    this.pathStats = new Map(); // pathName -> telemetry
    this.prevBytes = new Map(); // pathName -> { bytes, ts }
    this.sessions = new Map(); // sessionId -> targetPath
    this.configuredPaths = new Set();
    this.aiOnMainCameras = new Set(); // câmeras cuja IA lê o HD: o SD só abre quando alguém assiste

    this.rtspPort = Number(process.env.MEDIAMTX_RTSP_PORT || 8554);
    this.rtpPort = Number(process.env.MEDIAMTX_RTP_PORT || 8000);
    this.rtcpPort = Number(process.env.MEDIAMTX_RTCP_PORT || 8001);
    this.webrtcPort = Number(process.env.MEDIAMTX_WEBRTC_PORT || 8889);
    this.apiPort = Number(process.env.MEDIAMTX_API_PORT || 9997);
    this.icePort = Number(process.env.MEDIAMTX_ICE_PORT || 8189);
  }

  resolveBinary() {
    if (process.env.MEDIAMTX_PATH && fs.existsSync(process.env.MEDIAMTX_PATH)) {
      return process.env.MEDIAMTX_PATH;
    }
    const exeName = process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx';
    const localBin = path.join(ROOT_DIR, 'bin', exeName);
    if (fs.existsSync(localBin)) return localBin;
    return exeName;
  }

  isAvailable() {
    const bin = this.resolveBinary();
    return path.isAbsolute(bin) ? fs.existsSync(bin) : false;
  }

  _buildYamlConfig() {
    const stunRaw = String(getSetting('ice_stun_servers', 'stun:stun.l.google.com:19302') || '').trim();
    const turnUrl = String(getSetting('ice_turn_url', '') || '').trim();
    const turnUser = String(getSetting('ice_turn_user', '') || '').trim();
    const turnPass = String(getSetting('ice_turn_pass', '') || '').trim();

    const iceServers = [];
    for (const s of stunRaw.split(/[\s,]+/).filter(Boolean)) {
      iceServers.push(`  - url: ${JSON.stringify(s)}`);
    }
    if (turnUrl) {
      iceServers.push(`  - url: ${JSON.stringify(turnUrl)}`);
      if (turnUser) iceServers.push(`    username: ${JSON.stringify(turnUser)}`);
      if (turnPass) iceServers.push(`    password: ${JSON.stringify(turnPass)}`);
    }

    const iceBlock = iceServers.length > 0
      ? `webrtcICEServers2:\n${iceServers.join('\n')}`
      : 'webrtcICEServers2: []';

    return [
      'logLevel: warn',
      'api: yes',
      `apiAddress: 127.0.0.1:${this.apiPort}`,
      'rtsp: yes',
      `rtspAddress: 127.0.0.1:${this.rtspPort}`,
      `rtpAddress: :${this.rtpPort}`,
      `rtcpAddress: :${this.rtcpPort}`,
      'rtspTransports: [tcp, udp]',
      // Fila maior por leitor: absorve picos de Wi-Fi/quadros-chave sem descartar pacotes (padrão: 512)
      'writeQueueSize: 2048',
      'rtmp: no',
      'hls: no',
      'srt: no',
      'moq: no',
      'webrtc: yes',
      `webrtcAddress: 127.0.0.1:${this.webrtcPort}`,
      `webrtcLocalUDPAddress: :${this.icePort}`,
      `webrtcLocalTCPAddress: :${this.icePort}`,
      iceBlock,
      'paths: {}',
      '',
    ].join('\n');
  }

  async start() {
    if (process.env.DISABLE_MEDIAMTX === '1') {
      this.lastError = 'MediaMTX desativado via variável DISABLE_MEDIAMTX.';
      return false;
    }

    const bin = this.resolveBinary();
    if (!fs.existsSync(bin)) {
      this.lastError = 'mediamtx.exe não encontrado em ./bin.';
      console.warn(`[MediaMTX] ${this.lastError} Operando em modo fallback RTSP/HLS.`);
      return false;
    }

    this.shuttingDown = false;
    await this._spawnProcess(bin);

    this.pollTimer = setInterval(() => this.pollPaths(), 2000);
    if (this.pollTimer.unref) this.pollTimer.unref();

    return this.ready;
  }

  async _spawnProcess(bin) {
    if (this.spawning || this.shuttingDown) return false;
    this.spawning = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    try {
      const workDir = ensureDir(path.join(DATA_DIR, 'hls'));
      const cfgPath = path.join(workDir, 'mediamtx.yml');
      const pidPath = path.join(workDir, 'mediamtx.pid');

      // Clean up any stale MediaMTX PID owned by this DATA_DIR from an unclean shutdown
      try {
        if (fs.existsSync(pidPath)) {
          const oldPid = Number(fs.readFileSync(pidPath, 'utf8').trim());
          if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid) {
            try { process.kill(oldPid, 'SIGKILL'); } catch {}
            await new Promise((r) => setTimeout(r, 250));
          }
          try { fs.unlinkSync(pidPath); } catch {}
        }
      } catch {}

      fs.writeFileSync(cfgPath, this._buildYamlConfig(), { encoding: 'utf8', mode: 0o600 });

      const proc = spawn(bin, [cfgPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.proc = proc;
      this.startedAt = Date.now();
      try {
        if (proc.pid) fs.writeFileSync(pidPath, String(proc.pid), 'utf8');
      } catch {}
      this.running = true;
      this.ready = false;
      this.configuredPaths.clear();
      this.pathStats.clear();

      let errTail = '';
      const onLog = (chunk) => {
        const txt = chunk.toString();
        errTail = (errTail + txt).slice(-1200);
      };
      proc.stdout.on('data', onLog);
      proc.stderr.on('data', onLog);

      proc.on('error', (err) => {
        this.lastError = err.message;
        this.ready = false;
        this.running = false;
        console.error(`[MediaMTX] Erro ao iniciar processo: ${err.message}`);
      });

      proc.on('exit', (code, signal) => {
        const wasCurrent = this.proc === proc;
        if (wasCurrent) {
          this.proc = null;
          this.running = false;
          this.ready = false;
        }
        if (this.shuttingDown || this.reloading || !wasCurrent) return;

        this.lastError = errTail.trim().split(/\r?\n/).slice(-2).join(' | ') || `MediaMTX encerrou (code=${code}, signal=${signal || 'none'})`;
        console.error(`[MediaMTX] Processo encerrou inesperadamente: ${this.lastError}`);
        this.retries += 1;
        const delayMs = Math.min(20000, 2000 * this.retries);
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.shuttingDown && !this.proc) {
            this._spawnProcess(bin);
          }
        }, delayMs);
        if (this.restartTimer.unref) this.restartTimer.unref();
      });

      // Wait up to 9s for Control API to respond
      for (let i = 0; i < 36; i++) {
        if (this.shuttingDown || this.proc !== proc) break;
        try {
          const res = await this._apiRequest('GET', '/v3/paths/list');
          if (res.status === 200) {
            this.ready = true;
            this.lastError = '';
            await this.syncAllCameras();
            return true;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    } finally {
      this.spawning = false;
    }
  }

  async stop() {
    this.shuttingDown = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.ready = false;
    this.running = false;
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.exitCode !== null || proc.killed) return;

    await new Promise((resolve) => {
      proc.once('exit', () => resolve());
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch {}
        resolve();
      }, 2500).unref();
    });
  }

  async reloadConfig() {
    if (this.shuttingDown || this.reloading) return;
    const bin = this.resolveBinary();
    if (!fs.existsSync(bin)) return;
    this.reloading = true;
    try {
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      const proc = this.proc;
      this.proc = null;
      if (proc && proc.exitCode === null) {
        await new Promise((resolve) => {
          proc.once('exit', () => resolve());
          try { proc.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 1800).unref();
        });
      }
      await this._spawnProcess(bin);
    } finally {
      this.reloading = false;
    }
  }

  _apiRequest(method, apiPath, body = null) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.apiPort,
          path: apiPath,
          method,
          timeout: 8000,
          headers: payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('MediaMTX API timeout')); });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async syncAllCameras() {
    if (!this.ready) return;
    const cameras = listCameras();
    const expected = new Set();

    for (const cam of cameras) {
      if (!cam.enabled) continue;
      const mainName = `cam_${cam.id}_main`;
      expected.add(mainName);
      await this.syncCamera(cam);
      if (cam.rtsp_sub && cam.rtsp_sub !== cam.rtsp_main) {
        expected.add(`cam_${cam.id}_sub`);
      }
    }

    // Remove paths of deleted/disabled cameras
    try {
      const res = await this._apiRequest('GET', '/v3/config/paths/list');
      if (res.status === 200) {
        const parsed = JSON.parse(res.body);
        for (const item of parsed.items || []) {
          if (item.name && item.name.startsWith('cam_') && !expected.has(item.name)) {
            await this._apiRequest('DELETE', `/v3/config/paths/delete/${encodeURIComponent(item.name)}`).catch(() => {});
            this.pathStats.delete(item.name);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  async syncCamera(camOrId) {
    if (!this.ready) return;
    const cam = typeof camOrId === 'object' ? camOrId : getCameraById(camOrId);
    if (!cam) return;

    const mainName = `cam_${cam.id}_main`;
    const subName = `cam_${cam.id}_sub`;

    if (!cam.enabled) {
      await this.removeCamera(cam.id);
      return;
    }

    const rtspMain = buildAuthenticatedRtspUrl(cam.rtsp_main, cam.username, cam.password);
    const rtspSub = buildAuthenticatedRtspUrl(cam.rtsp_sub, cam.username, cam.password);

    if (rtspMain && /^rtsps?:\/\//i.test(rtspMain)) {
      await this._upsertPath(mainName, {
        source: rtspMain,
        rtspTransport: cam.transport === 'udp' ? 'udp' : 'tcp',
        sourceOnDemand: false,
      });
    } else {
      await this._deletePath(mainName);
    }

    if (rtspSub && rtspSub !== rtspMain && /^rtsps?:\/\//i.test(rtspSub)) {
      const subOnDemand = Boolean(cam.ai_mode && cam.ai_mode !== 'off' && this.aiOnMainCameras.has(cam.id));
      await this._upsertPath(subName, {
        source: rtspSub,
        rtspTransport: cam.transport === 'udp' ? 'udp' : 'tcp',
        sourceOnDemand: subOnDemand,
        sourceOnDemandStartTimeout: '12s',
        sourceOnDemandCloseAfter: '30s',
      });
    } else {
      await this._deletePath(subName);
    }
  }

  async removeCamera(cameraId) {
    if (!this.ready) return;
    await this._deletePath(`cam_${cameraId}_main`);
    await this._deletePath(`cam_${cameraId}_sub`);
    this.pathStats.delete(`cam_${cameraId}_main`);
    this.pathStats.delete(`cam_${cameraId}_sub`);
  }

  async _upsertPath(name, conf) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const patchRes = await this._apiRequest('PATCH', `/v3/config/paths/patch/${encodeURIComponent(name)}`, conf);
        if (patchRes.status === 200) {
          this.configuredPaths.add(name);
          return true;
        }
        const addRes = await this._apiRequest('POST', `/v3/config/paths/add/${encodeURIComponent(name)}`, conf);
        if (addRes.status === 200) {
          this.configuredPaths.add(name);
          return true;
        }
        if (attempt === 2) {
          console.warn(`[MediaMTX] Path ${name} rejeitado (HTTP ${addRes.status}): ${addRes.body}`);
        }
      } catch (err) {
        if (attempt === 2) {
          console.warn(`[MediaMTX] Erro ao configurar path ${name}: ${err.message}`);
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  async _deletePath(name) {
    this.configuredPaths.delete(name);
    try {
      await this._apiRequest('DELETE', `/v3/config/paths/delete/${encodeURIComponent(name)}`);
    } catch {
      // ignore
    }
  }

  hasConfiguredPath(cameraId, quality = 'main') {
    return this.configuredPaths.has(`cam_${cameraId}_${quality}`);
  }

  async pollPaths() {
    if (this.shuttingDown || this.reloading || process.env.DISABLE_MEDIAMTX === '1') return;
    try {
      const res = await this._apiRequest('GET', '/v3/paths/list');
      if (res.status !== 200) return;
      if (this.startedAt && Date.now() - this.startedAt > 15000) {
        this.retries = 0;
      }
      if (!this.ready) {
        this.ready = true;
        this.running = true;
        this.lastError = '';
        await this.syncAllCameras();
      }
      const data = JSON.parse(res.body || '{}');
      const now = Date.now();
      const seen = new Set();

      for (const item of data.items || []) {
        seen.add(item.name);
        const tracks = Array.isArray(item.tracks2) ? item.tracks2 : [];
        const videoTrack = tracks.find((t) => ['H264', 'H265', 'VP8', 'VP9', 'AV1', 'MJPG'].includes(t.codec));
        const audioTrack = tracks.find((t) => ['G711', 'MPEG4Audio', 'Opus', 'PCM'].includes(t.codec));

        const bytesRx = Number(item.bytesReceived || 0);
        const prev = this.prevBytes.get(item.name);
        let bitrateKbps = 0;
        if (prev && bytesRx >= prev.bytes && now > prev.ts) {
          const dtSec = (now - prev.ts) / 1000;
          bitrateKbps = Math.round(((bytesRx - prev.bytes) * 8) / (dtSec * 1000));
        }
        this.prevBytes.set(item.name, { bytes: bytesRx, ts: now });

        this.pathStats.set(item.name, {
          name: item.name,
          ready: Boolean(item.ready),
          online: Boolean(item.online),
          available: Boolean(item.available),
          videoCodec: videoTrack ? videoTrack.codec : '',
          width: videoTrack?.codecProps?.width || 0,
          height: videoTrack?.codecProps?.height || 0,
          audioCodec: audioTrack ? audioTrack.codec : '',
          bytesReceived: bytesRx,
          bitrateKbps,
          inboundFramesInError: Number(item.inboundFramesInError || 0),
          readerCount: Number(item.readerCount || 0),
          updatedAt: now,
        });
      }

      for (const k of Array.from(this.pathStats.keys())) {
        if (!seen.has(k)) this.pathStats.delete(k);
      }
    } catch {
      // ignore transient poll error
    }
  }

  isPathReady(cameraId, quality = 'main') {
    const st = this.pathStats.get(`cam_${cameraId}_${quality}`);
    return Boolean(this.ready && st && st.ready);
  }

  getPathTelemetry(cameraId, quality = 'main') {
    return this.pathStats.get(`cam_${cameraId}_${quality}`) || null;
  }

  getLocalRtspUrl(cameraId, quality = 'main') {
    return `rtsp://127.0.0.1:${this.rtspPort}/cam_${cameraId}_${quality}`;
  }

  resolveTargetPathName(cameraId, quality = 'sub') {
    const subName = `cam_${cameraId}_sub`;
    const mainName = `cam_${cameraId}_main`;
    if (quality === 'sub' && this.pathStats.has(subName)) {
      return subName;
    }
    return mainName;
  }

  proxyWhepOffer(cameraId, quality, sdpOffer) {
    return new Promise((resolve, reject) => {
      if (!this.ready) {
        return reject(new Error('MediaMTX WebRTC indisponível.'));
      }
      const pathName = this.resolveTargetPathName(cameraId, quality);
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.webrtcPort,
          path: `/${encodeURIComponent(pathName)}/whep`,
          method: 'POST',
          timeout: 16000,
          headers: {
            'Content-Type': 'application/sdp',
            'Content-Length': Buffer.byteLength(sdpOffer, 'utf8'),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const answer = Buffer.concat(chunks).toString('utf8');
            const location = res.headers.location || '';
            resolve({
              status: res.statusCode,
              answer,
              location,
              pathName,
            });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout na sinalização WebRTC (WHEP).')); });
      req.write(sdpOffer, 'utf8');
      req.end();
    });
  }

  proxyWhepSession(method, sessionPath, contentType, bodyBuf) {
    return new Promise((resolve, reject) => {
      if (!this.ready) return reject(new Error('MediaMTX indisponível.'));
      const headers = {};
      if (contentType) headers['Content-Type'] = contentType;
      if (bodyBuf && bodyBuf.length > 0) headers['Content-Length'] = bodyBuf.length;

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.webrtcPort,
          path: sessionPath,
          method,
          timeout: 5000,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        }
      );
      req.on('error', reject);
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      running: this.running,
      ready: this.ready,
      rtspPort: this.rtspPort,
      webrtcPort: this.webrtcPort,
      apiPort: this.apiPort,
      icePort: this.icePort,
      lastError: this.lastError,
      pathsCount: this.pathStats.size,
      paths: Array.from(this.pathStats.values()),
    };
  }
}

module.exports = new MediaMtxManager();
