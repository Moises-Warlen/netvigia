const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const rateLimit = require('express-rate-limit');

const {
  getDb,
  getSetting,
  getAllSettings,
  setSettings,
  listCameras,
  getCameraById,
  createCamera,
  updateCamera,
  deleteCamera,
  listEvents,
  listAuthorizedFaces,
  getAuthorizedFaceById,
  createAuthorizedFace,
  addFaceSample,
  updateAuthorizedFace,
  deleteAuthorizedFace,
  logEvent,
  closeDb,
  getUserById,
} = require('./src/db');
const {
  createSessionMiddleware,
  requireAuthApi,
  requireAuthPage,
  requirePermission,
  registerAuthRoutes,
} = require('./src/auth');
const {
  BRAND_PRESETS,
  applyBrandPreset,
  scanOnvifNetwork,
  inspectOnvifDevice,
  probeRtspStream,
} = require('./src/cameraDiscovery');
const mediamtxManager = require('./src/mediamtxManager');
const ffmpegManager = require('./src/ffmpegManager');
const retentionWorker = require('./src/retentionWorker');
const tunnelManager = require('./src/tunnelManager');
const tailscaleManager = require('./src/tailscaleManager');
const snapshotManager = require('./src/snapshotManager');
const ptzManager = require('./src/ptzManager');
const notifier = require('./src/notifier');
const healthMonitor = require('./src/healthMonitor');
const aiAnalyzer = require('./src/aiAnalyzer');
const backupManager = require('./src/backupManager');
const { exportClip } = require('./src/clipExporter');
const {
  ROOT_DIR,
  DATA_DIR,
  resolveBinary,
  maskRtspUrl,
  buildAuthenticatedRtspUrl,
  ensureDir,
  getDiskSpace,
} = require('./src/utils');

function sanitizeCameraForClient(cam) {
  if (!cam) return null;
  return {
    id: cam.id,
    channel_number: cam.channel_number,
    name: cam.name,
    brand: cam.brand,
    ip: cam.ip,
    port: cam.port,
    username: cam.username,
    hasPassword: Boolean(cam.password),
    rtsp_main: maskRtspUrl(cam.rtsp_main),
    rtsp_sub: maskRtspUrl(cam.rtsp_sub),
    enabled: Boolean(cam.enabled),
    record_enabled: Boolean(cam.record_enabled),
    record_mode: cam.record_mode || (cam.record_enabled ? 'continuous' : 'off'),
    motion_sensitivity: Number(cam.motion_sensitivity || 50),
    motion_pre_seconds: Number(cam.motion_pre_seconds || 4),
    motion_post_seconds: Number(cam.motion_post_seconds || 30),
    motion_roi: cam.motion_roi || '',
    ai_rules: cam.ai_rules || '',
    motion_schedule: cam.motion_schedule || '',
    record_schedule: cam.record_schedule || '',
    snapshot_interval_sec: Number(cam.snapshot_interval_sec || 0),
    ptz_supported: cam.ptz_supported === 1 ? true : (cam.ptz_supported === 0 ? false : null),
    hls_transcode: Boolean(cam.hls_transcode),
    ai_mode: cam.ai_mode || 'off',
    ai_face_alert_mode: cam.ai_face_alert_mode || 'unknown_face',
    device_urn: cam.device_urn || '',
    mac_address: cam.mac_address || '',
    audio_enabled: Boolean(cam.audio_enabled),
    transport: cam.transport,
    status: cam.status,
    last_error: String(cam.last_error || '').replace(/(rtsps?:\/\/[^:@\s]+):([^@\s]+)@/gi, '$1:***@'),
    last_seen_at: cam.last_seen_at,
    created_at: cam.created_at,
    updated_at: cam.updated_at,
  };
}

function checkFfmpegVersion() {
  return new Promise((resolve) => {
    const ffmpegBin = resolveBinary('ffmpeg');
    execFile(ffmpegBin, ['-version'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) {
        return resolve({ available: false, path: ffmpegBin, version: '', error: err.message });
      }
      const firstLine = String(stdout || '').split(/\r?\n/)[0] || '';
      resolve({ available: true, path: ffmpegBin, version: firstLine });
    });
  });
}

function createApp() {
  getDb();

  const app = express();
  // Só confia em X-Forwarded-* vindo do próprio PC (cloudflared/tailscale). Com `1`, qualquer
  // cliente da rede podia forjar o IP e escapar do limite de tentativas de login.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');

  app.use(express.json({ limit: '6mb' }));
  app.use(express.urlencoded({ extended: false }));
  app.use(createSessionMiddleware());

  // Security headers (strict script-src 'self' without unsafe-inline)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self';"
    );
    next();
  });

  const noCacheStaticOpts = {
    etag: true,
    maxAge: 0,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    },
  };

  // Public assets (login page, login.js, CSS, images, vendor HLS.js)
  app.get('/login.html', (req, res) => {
    const current = req.session && req.session.userId ? getUserById(req.session.userId) : null;
    if (current && current.active && !current.must_change_password) {
      return res.redirect('/');
    }
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(ROOT_DIR, 'public', 'login.html'));
  });
  app.get('/js/login.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(ROOT_DIR, 'public', 'js', 'login.js'));
  });
  app.use('/css', express.static(path.join(ROOT_DIR, 'public', 'css'), noCacheStaticOpts));
  app.use('/img', express.static(path.join(ROOT_DIR, 'public', 'img'), noCacheStaticOpts));
  app.get('/favicon.ico', (_req, res) => {
    res.sendFile(path.join(ROOT_DIR, 'public', 'img', 'netvigia.ico'));
  });
  app.get('/vendor/hls.min.js', (_req, res) => {
    res.sendFile(path.join(ROOT_DIR, 'node_modules', 'hls.js', 'dist', 'hls.min.js'));
  });

  // Auth routes & User Management RBAC
  registerAuthRoutes(app);

  // Protected HTML pages
  const protectedPages = ['/', '/index.html', '/playback.html', '/settings.html'];
  for (const pageRoute of protectedPages) {
    app.get(pageRoute, requireAuthPage, (req, res) => {
      const target = pageRoute === '/' ? 'index.html' : pageRoute.slice(1);
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(path.join(ROOT_DIR, 'public', target));
    });
  }

  // Protected frontend JS scripts
  app.use('/js', requireAuthApi, express.static(path.join(ROOT_DIR, 'public', 'js'), noCacheStaticOpts));

  // Heavy-operation rate limiter for authenticated users
  const heavyActionLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: 'Muitas solicitações simultâneas. Aguarde alguns segundos.' }),
  });

  // ---------------- WebRTC (WHEP Proxy via MediaMTX) ----------------
  app.get('/api/webrtc/config', requireAuthApi, requirePermission('view_live'), (_req, res) => {
    const stunRaw = String(getSetting('ice_stun_servers', 'stun:stun.l.google.com:19302') || '').trim();
    const turnUrl = String(getSetting('ice_turn_url', '') || '').trim();
    const turnUser = String(getSetting('ice_turn_user', '') || '').trim();
    const turnPass = String(getSetting('ice_turn_pass', '') || '').trim();

    const iceServers = [];
    for (const u of stunRaw.split(/[\s,]+/).filter(Boolean)) {
      iceServers.push({ urls: u });
    }
    if (turnUrl) {
      const entry = { urls: turnUrl };
      if (turnUser) entry.username = turnUser;
      if (turnPass) entry.credential = turnPass;
      iceServers.push(entry);
    }

    res.json({
      preferWebRtc: getSetting('prefer_webrtc', '1') === '1',
      ultraLowLatency: getSetting('webrtc_ultra_low_latency', '0') === '1',
      mediamtxReady: mediamtxManager.ready,
      iceServers,
    });
  });

  app.post(
    '/api/webrtc/:cameraId/:quality/whep',
    requireAuthApi,
    requirePermission('view_live'),
    express.text({ type: 'application/sdp', limit: '256kb' }),
    async (req, res) => {
      try {
        const { cameraId, quality } = req.params;
        if (!['main', 'sub'].includes(quality)) {
          return res.status(400).json({ error: 'Qualidade inválida.' });
        }
        const cam = getCameraById(cameraId);
        if (!cam || !cam.enabled) {
          return res.status(404).json({ error: 'Câmera indisponível.' });
        }
        if (!req.body || typeof req.body !== 'string') {
          return res.status(400).json({ error: 'SDP Offer ausente.' });
        }

        const result = await mediamtxManager.proxyWhepOffer(cam.id, quality, req.body);
        if (result.location) {
          const rewritten = result.location.startsWith('/')
            ? `/api/webrtc/session${result.location}`
            : result.location;
          res.setHeader('Location', rewritten);
        }
        res.status(result.status).setHeader('Content-Type', 'application/sdp');
        res.send(result.answer);
      } catch (err) {
        res.status(503).json({ error: err.message });
      }
    }
  );

  app.all(
    '/api/webrtc/session/*',
    requireAuthApi,
    requirePermission('view_live'),
    express.raw({ type: '*/*', limit: '256kb' }),
    async (req, res) => {
      try {
        const subPath = '/' + (req.params[0] || '');
        if (subPath.includes('..')) return res.status(400).end();
        const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await mediamtxManager.proxyWhepSession(
          req.method,
          subPath,
          req.headers['content-type'],
          bodyBuf
        );
        if (result.headers['content-type']) {
          res.setHeader('Content-Type', result.headers['content-type']);
        }
        res.status(result.status).send(result.body);
      } catch (err) {
        res.status(503).json({ error: err.message });
      }
    }
  );

  // ---------------- Protected HLS Live Streams (Contingency) ----------------
  app.get('/hls/:cameraId/:quality/:file', requireAuthApi, requirePermission('view_live'), (req, res) => {
    const { cameraId, quality, file } = req.params;
    if (!['main', 'sub'].includes(quality)) {
      return res.status(400).send('Invalid quality');
    }
    if (!/^(index\.m3u8|seg_\d+\.ts)$/.test(file)) {
      return res.status(400).send('Invalid file');
    }

    const hlsDir = ffmpegManager.resolveHlsStreamPath(cameraId, quality);
    if (!hlsDir) {
      return res.status(404).send('Camera not found');
    }

    const fullPath = path.join(hlsDir, file);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).send('Stream segment not ready');
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    if (file.endsWith('.m3u8')) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    } else {
      res.setHeader('Content-Type', 'video/mp2t');
    }
    res.sendFile(fullPath);
  });

  // ---------------- System, Health & Settings API ----------------
  app.get('/api/system/status', requireAuthApi, async (_req, res) => {
    const cameras = listCameras();
    const disk = retentionWorker.getDiskStatus();
    const ffmpegInfo = await checkFfmpegVersion();
    const runtime = ffmpegManager.getRuntimeStatuses();

    const onlineCount = cameras.filter((c) => c.status === 'online').length;
    const recordingCount = Object.values(runtime).filter((r) => r.recordingActive).length;
    const totalRecordings = getDb().prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM recordings').get();

    res.json({
      nvrName: getSetting('nvr_name', 'NetVigia NVR'),
      serverTime: Date.now(),
      ffmpeg: ffmpegInfo,
      mediamtx: {
        available: mediamtxManager.isAvailable(),
        ready: mediamtxManager.ready,
      },
      disk,
      cameras: {
        total: cameras.length,
        max: 8,
        online: onlineCount,
        recording: recordingCount,
      },
      storageUsage: {
        clipsCount: totalRecordings.cnt,
        clipsBytes: totalRecordings.bytes,
      },
    });
  });

  app.get('/api/health', requireAuthApi, requirePermission('view_live'), async (_req, res) => {
    res.json(await healthMonitor.getSnapshot());
  });

  app.get('/api/settings', requireAuthApi, requirePermission('manage_settings'), (_req, res) => {
    res.json({
      settings: getAllSettings(),
      disk: retentionWorker.getDiskStatus(),
    });
  });

  app.post('/api/system/browse-check', requireAuthApi, requirePermission('manage_settings'), (req, res) => {
    const { path: targetPath } = req.body || {};
    if (!targetPath || !String(targetPath).trim()) {
      return res.status(400).json({ error: 'Informe um caminho de pasta válido.' });
    }
    try {
      const resolved = path.resolve(String(targetPath).trim());
      const exists = fs.existsSync(resolved);
      const disk = getDiskSpace(resolved);
      res.json({ ok: true, resolved, exists, disk });
    } catch (err) {
      res.status(400).json({ error: 'Caminho inacessível: ' + err.message });
    }
  });

  app.get('/api/system/drives', requireAuthApi, requirePermission('manage_settings'), (_req, res) => {
    const drives = [];
    if (process.platform === 'win32') {
      for (let code = 67; code <= 90; code++) {
        const root = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(root)) {
            const disk = getDiskSpace(root);
            drives.push({ path: root, ...disk });
          }
        } catch {}
      }
    } else {
      drives.push({ path: '/', ...getDiskSpace('/') });
    }
    res.json({ drives });
  });

  app.post('/api/system/list-dirs', requireAuthApi, requirePermission('manage_settings'), (req, res) => {
    try {
      const requested = (req.body && req.body.path) ? String(req.body.path).trim() : getSetting('recordings_dir');
      let current = path.resolve(requested);
      if (!fs.existsSync(current)) {
        current = path.parse(current).root || process.cwd();
      }
      const entries = fs.readdirSync(current, { withFileTypes: true });
      const dirs = [];
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('$') || ent.name === 'System Volume Information') continue;
        dirs.push({ name: ent.name, path: path.join(current, ent.name) });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name));
      const parsed = path.parse(current);
      const parent = parsed.root === current ? null : path.dirname(current);
      res.json({ ok: true, current, parent, dirs, disk: getDiskSpace(current) });
    } catch (err) {
      res.status(400).json({ error: 'Não foi possível listar a pasta: ' + err.message });
    }
  });

  app.post('/api/system/create-dir', requireAuthApi, requirePermission('manage_settings'), (req, res) => {
    try {
      const { parentPath, folderName } = req.body || {};
      const cleanName = String(folderName || '').trim().replace(/[<>:"/\\|?*]/g, '');
      if (!parentPath || !cleanName || cleanName === '.' || cleanName === '..') {
        return res.status(400).json({ error: 'Nome de pasta inválido.' });
      }
      const target = path.join(path.resolve(String(parentPath)), cleanName);
      ensureDir(target);
      res.json({ ok: true, path: target });
    } catch (err) {
      res.status(400).json({ error: 'Não foi possível criar a pasta: ' + err.message });
    }
  });

  app.post('/api/system/pick-folder', requireAuthApi, requirePermission('manage_settings'), heavyActionLimiter, (req, res) => {
    if (process.platform !== 'win32') {
      return res.status(400).json({ error: 'Seletor nativo disponível apenas no Windows.' });
    }
    const initialDir = (req.body && req.body.initialPath) ? String(req.body.initialPath) : (getSetting('recordings_dir') || ROOT_DIR);
    const psScript = [
      'if (-not [Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0) { Write-Output "__NON_INTERACTIVE__"; exit 0 }',
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$f = New-Object System.Windows.Forms.Form;',
      '$f.TopMost = $true; $f.StartPosition = "Manual"; $f.Location = New-Object System.Drawing.Point(-32000,-32000); $f.ShowInTaskbar = $false; $f.Show();',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$d.Description = "Escolha a pasta para salvar as gravacoes do NetVigia NVR";',
      '$d.ShowNewFolderButton = $true;',
      'if ($env:NVR_INIT_DIR -and (Test-Path -LiteralPath $env:NVR_INIT_DIR)) { $d.SelectedPath = $env:NVR_INIT_DIR; }',
      'if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
      '$f.Close(); $f.Dispose();',
    ].join(' ');

    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeout: 120000, windowsHide: true, env: { ...process.env, NVR_INIT_DIR: initialDir } },
      (err, stdout) => {
        if (err) {
          return res.status(500).json({ error: 'Não foi possível abrir o seletor do Windows: ' + err.message });
        }
        const selected = String(stdout || '').trim();
        if (selected === '__NON_INTERACTIVE__') {
          return res.status(400).json({
            error: 'Use o botão "Navegar" (ao lado) enquanto o serviço está rodando em segundo plano.',
          });
        }
        if (!selected) return res.json({ ok: false, cancelled: true });
        try {
          return res.json({ ok: true, path: selected, disk: getDiskSpace(selected) });
        } catch (diskErr) {
          return res.json({ ok: true, path: selected, disk: null, warning: diskErr.message });
        }
      }
    );
  });

  // ---------------- Cloudflare Tunnel API ----------------
  app.get('/api/tunnel/status', requireAuthApi, requirePermission('manage_settings'), async (_req, res) => {
    res.json(await tunnelManager.getStatus());
  });

  app.post('/api/tunnel/start', requireAuthApi, requirePermission('manage_settings'), async (req, res) => {
    try {
      if (req.currentUser?.must_change_password && process.env.ALLOW_TUNNEL_DEFAULT_PASS !== '1') {
        return res.status(400).json({
          error: 'Por segurança, altere a senha padrão (admin) antes de ativar o acesso externo pela internet.',
        });
      }
      const port = Number(process.env.PORT || 8095);
      const status = await tunnelManager.start({ port, ...(req.body || {}) });
      res.json({ ok: true, ...status });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/tunnel/stop', requireAuthApi, requirePermission('manage_settings'), async (_req, res) => {
    await tunnelManager.stop();
    res.json({ ok: true, ...(await tunnelManager.getStatus()) });
  });

  // ---------------- Tailscale Private Fixed Link API ----------------
  app.get('/api/tailscale/status', requireAuthApi, requirePermission('manage_settings'), async (_req, res) => {
    const port = Number(process.env.PORT || 8095);
    res.json(await tailscaleManager.getStatus(port));
  });

  app.post('/api/tailscale/login', requireAuthApi, requirePermission('manage_settings'), async (_req, res) => {
    try {
      const port = Number(process.env.PORT || 8095);
      res.json({ ok: true, ...(await tailscaleManager.startLogin(port)) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/tailscale/serve', requireAuthApi, requirePermission('manage_settings'), async (req, res) => {
    try {
      const port = Number(process.env.PORT || 8095);
      const enabled = Boolean(req.body?.enabled);
      res.json({ ok: true, ...(await tailscaleManager.setServe(enabled, port)) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/settings', requireAuthApi, requirePermission('manage_settings'), async (req, res) => {
    const body = req.body || {};
    const prevRecDir = getSetting('recordings_dir');
    const prevSegSec = getSetting('segment_seconds');
    const prevTurnPass = getSetting('ice_turn_pass');
    const prevIce = [
      getSetting('ice_stun_servers'),
      getSetting('ice_turn_url'),
      getSetting('ice_turn_user'),
    ].join('|');

    const updates = {};
    if (body.nvr_name !== undefined) {
      updates.nvr_name = String(body.nvr_name).trim().slice(0, 60) || 'NetVigia NVR';
    }
    if (body.retention_days !== undefined) {
      const days = Math.floor(Number(body.retention_days));
      if (!Number.isFinite(days) || days < 1 || days > 3650) {
        return res.status(400).json({ error: 'Retenção deve estar entre 1 e 3650 dias.' });
      }
      updates.retention_days = String(days);
    }
    if (body.snapshot_retention_days !== undefined) {
      const sDays = Math.floor(Number(body.snapshot_retention_days));
      if (!Number.isFinite(sDays) || sDays < 1 || sDays > 3650) {
        return res.status(400).json({ error: 'Retenção de snapshots deve estar entre 1 e 3650 dias.' });
      }
      updates.snapshot_retention_days = String(sDays);
    }
    if (body.min_free_disk_gb !== undefined) {
      const minGb = Number(body.min_free_disk_gb);
      if (!Number.isFinite(minGb) || minGb < 1 || minGb > 10000) {
        return res.status(400).json({ error: 'Trava de espaço livre deve ser no mínimo 1 GB.' });
      }
      updates.min_free_disk_gb = String(minGb);
    }
    if (body.segment_seconds !== undefined) {
      const seg = Math.floor(Number(body.segment_seconds));
      if (!Number.isFinite(seg) || seg < 30 || seg > 1800) {
        return res.status(400).json({ error: 'Duração do bloco deve estar entre 30 e 1800 segundos.' });
      }
      updates.segment_seconds = String(seg);
    }
    if (body.recordings_dir !== undefined) {
      const recDir = path.resolve(String(body.recordings_dir).trim());
      try {
        ensureDir(recDir);
        fs.accessSync(recDir, fs.constants.W_OK);
        updates.recordings_dir = recDir;
      } catch (err) {
        return res.status(400).json({
          error: `Não foi possível acessar ou criar a pasta de gravações (${recDir}): ${err.message}`,
        });
      }
    }
    if (body.snapshots_dir !== undefined) {
      const snapDir = path.resolve(String(body.snapshots_dir).trim());
      try {
        ensureDir(snapDir);
        fs.accessSync(snapDir, fs.constants.W_OK);
        updates.snapshots_dir = snapDir;
      } catch (err) {
        return res.status(400).json({ error: `Pasta de snapshots inacessível: ${err.message}` });
      }
    }
    if (body.face_similarity_threshold !== undefined) {
      const sim = Number(body.face_similarity_threshold);
      if (!Number.isFinite(sim) || sim < 0.30 || sim > 0.65) {
        return res.status(400).json({ error: 'Rigor facial deve ficar entre 0.30 e 0.65.' });
      }
      updates.face_similarity_threshold = sim.toFixed(2);
    }

    const passthroughKeys = [
      'prefer_webrtc',
      'webrtc_ultra_low_latency',
      'ai_use_substream',
      'ice_stun_servers',
      'ice_turn_url',
      'ice_turn_user',
      'ice_turn_pass',
      'notify_sound',
      'notify_telegram_enabled',
      'telegram_bot_token',
      'telegram_chat_id',
      'notify_email_enabled',
      'smtp_host',
      'smtp_port',
      'smtp_user',
      'smtp_pass',
      'smtp_to',
    ];
    for (const k of passthroughKeys) {
      if (body[k] !== undefined) {
        updates[k] = typeof body[k] === 'boolean' ? (body[k] ? '1' : '0') : String(body[k]);
      }
    }

    if (body.clear_ice_turn) {
      updates.ice_turn_url = '';
      updates.ice_turn_user = '';
      updates.ice_turn_pass = '';
    }

    const prevAiSub = getSetting('ai_use_substream', '1');
    setSettings(updates);
    if (updates.ai_use_substream !== undefined && updates.ai_use_substream !== prevAiSub) {
      ffmpegManager.resetAiSubstreamFallback();
    }
    const retentionResult = await retentionWorker.runOnce();

    const nextIce = [
      getSetting('ice_stun_servers'),
      getSetting('ice_turn_url'),
      getSetting('ice_turn_user'),
    ].join('|');
    const turnPassChanged =
      Boolean(body.clear_ice_turn) ||
      (body.ice_turn_pass !== undefined && String(body.ice_turn_pass) !== String(prevTurnPass || ''));
    if (nextIce !== prevIce || turnPassChanged) {
      await mediamtxManager.reloadConfig().catch(() => {});
    }

    if (
      (updates.recordings_dir && updates.recordings_dir !== prevRecDir) ||
      (updates.segment_seconds && updates.segment_seconds !== prevSegSec)
    ) {
      for (const cam of listCameras()) {
        if (cam.enabled && cam.record_enabled) {
          ffmpegManager.restartCamera(cam.id);
        }
      }
    }

    res.json({
      ok: true,
      settings: getAllSettings(),
      disk: retentionWorker.getDiskStatus(),
      retentionResult,
    });
  });

  app.post('/api/system/retention/run', requireAuthApi, requirePermission('manage_settings'), async (_req, res) => {
    const stats = await retentionWorker.runOnce();
    res.json({ ok: true, stats, disk: retentionWorker.getDiskStatus() });
  });

  // ---------------- Notifications API ----------------
  app.get('/api/notifications/recent', requireAuthApi, requirePermission('view_live'), (req, res) => {
    res.json({
      notifySound: getSetting('notify_sound', '1') === '1',
      alerts: notifier.getRecentAlerts(req.query.sinceMs || 0),
    });
  });

  app.post('/api/notifications/test', requireAuthApi, requirePermission('manage_settings'), async (req, res) => {
    try {
      const { channel, telegram_bot_token, telegram_chat_id, smtp_host, smtp_port, smtp_user, smtp_pass, smtp_to } = req.body || {};
      if (channel === 'telegram') {
        await notifier.sendTelegram({
          text: '[NetVigia NVR] Teste de notificação Telegram funcionando!',
          tokenOverride: telegram_bot_token && telegram_bot_token !== '__UNCHANGED__' ? telegram_bot_token : undefined,
          chatIdOverride: telegram_chat_id || undefined,
        });
        return res.json({ ok: true, message: 'Mensagem de teste enviada no Telegram!' });
      }
      if (channel === 'email') {
        await notifier.sendEmail({
          subject: '[NetVigia NVR] Teste de Notificação por E-mail',
          text: 'Esta é uma mensagem de teste do sistema NetVigia NVR.',
          configOverride: {
            host: smtp_host || getSetting('smtp_host'),
            port: Number(smtp_port || getSetting('smtp_port', '587')),
            user: smtp_user || getSetting('smtp_user'),
            pass: (smtp_pass && smtp_pass !== '__UNCHANGED__') ? smtp_pass : getSetting('smtp_pass'),
            to: smtp_to || getSetting('smtp_to'),
          },
        });
        return res.json({ ok: true, message: 'E-mail de teste enviado com sucesso!' });
      }
      return res.status(400).json({ error: 'Canal inválido (use telegram ou email).' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---------------- Discovery & Probe API ----------------
  app.get('/api/discovery/presets', requireAuthApi, (_req, res) => {
    res.json({ presets: BRAND_PRESETS });
  });

  app.post('/api/discovery/preset-preview', requireAuthApi, (req, res) => {
    const { brand, ip, port, username, password } = req.body || {};
    res.json(applyBrandPreset({ brand, ip, port, username, password }));
  });

  app.post('/api/discovery/onvif-scan', requireAuthApi, requirePermission('manage_cameras'), heavyActionLimiter, async (_req, res) => {
    try {
      const devices = await scanOnvifNetwork();
      res.json({ ok: true, devices });
    } catch (err) {
      res.status(500).json({ error: 'Erro ao escanear rede ONVIF: ' + err.message });
    }
  });

  app.post('/api/discovery/onvif-inspect', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const { xaddr, ip, rtspPort, username, password } = req.body || {};
      const info = await inspectOnvifDevice({ xaddr, ip, rtspPort, username, password });
      res.json({ ok: true, ...info });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/discovery/test-rtsp', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const { cameraId, rtspUrl, username, password, transport } = req.body || {};
      let targetUrl = rtspUrl;
      let targetTransport = transport || 'tcp';

      if (cameraId && !targetUrl) {
        const cam = getCameraById(cameraId);
        if (!cam) return res.status(404).json({ error: 'Câmera não encontrada.' });
        targetUrl = buildAuthenticatedRtspUrl(cam.rtsp_main, cam.username, cam.password);
        targetTransport = cam.transport;
      } else if (targetUrl) {
        targetUrl = buildAuthenticatedRtspUrl(targetUrl, username, password);
      }

      const probe = await probeRtspStream(targetUrl, targetTransport);
      res.json(probe);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---------------- Cameras CRUD & PTZ API ----------------
  app.get('/api/cameras', requireAuthApi, requirePermission('view_live'), (_req, res) => {
    const cams = listCameras().map(sanitizeCameraForClient);
    const runtime = ffmpegManager.getRuntimeStatuses();
    res.json({
      cameras: cams.map((c) => ({ ...c, runtime: runtime[c.id] || null })),
      maxCameras: 8,
    });
  });

  app.get('/api/ai/overlay', requireAuthApi, requirePermission('view_live'), (_req, res) => {
    res.json({ cams: ffmpegManager.getAiOverlay() });
  });

  app.get('/api/cameras/runtime', requireAuthApi, requirePermission('view_live'), (_req, res) => {
    res.json({
      runtime: ffmpegManager.getRuntimeStatuses(),
      disk: retentionWorker.getDiskStatus(),
    });
  });

  app.post('/api/cameras', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const data = req.body || {};
      if (!data.rtsp_main || !String(data.rtsp_main).trim()) {
        return res.status(400).json({ error: 'A URL RTSP principal é obrigatória.' });
      }
      const created = createCamera(data);
      if (created.enabled) {
        ffmpegManager.startCamera(created.id);
      }
      res.status(201).json({ ok: true, camera: sanitizeCameraForClient(created) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/cameras/:id', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const existing = getCameraById(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Câmera não encontrada.' });
      }
      const body = { ...(req.body || {}) };
      if (body.rtsp_main && body.rtsp_main === maskRtspUrl(existing.rtsp_main)) {
        body.rtsp_main = existing.rtsp_main;
      }
      if (body.rtsp_sub && body.rtsp_sub === maskRtspUrl(existing.rtsp_sub)) {
        body.rtsp_sub = existing.rtsp_sub;
      }

      const updated = updateCamera(req.params.id, body);
      // Linha virtual, nome e regra facial são lidos a cada análise: não precisa cortar vídeo e gravação
      const live = new Set(['ai_rules', 'name', 'ai_face_alert_mode', 'updated_at', 'status', 'last_error', 'last_seen_at']);
      const needsRestart = Object.keys(updated).some((k) => !live.has(k) && String(updated[k] ?? '') !== String(existing[k] ?? ''));
      if (needsRestart) {
        await ffmpegManager.restartCamera(updated.id, { resetAudioProbe: true });
      }
      res.json({ ok: true, camera: sanitizeCameraForClient(updated) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/cameras/:id', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    const cam = getCameraById(req.params.id);
    if (!cam) {
      return res.status(404).json({ error: 'Câmera não encontrada.' });
    }
    const deleteFiles = req.query.deleteRecordings === 'true';
    const recs = deleteFiles
      ? getDb().prepare('SELECT file_path FROM recordings WHERE camera_id = ?').all(cam.id)
      : [];

    await ffmpegManager.stopCamera(cam.id, false);
    deleteCamera(cam.id);

    if (deleteFiles) {
      for (const r of recs) {
        try {
          if (fs.existsSync(r.file_path)) fs.unlinkSync(r.file_path);
        } catch {}
      }
    }

    res.json({ ok: true });
  });

  app.post('/api/cameras/:id/restart', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    const cam = getCameraById(req.params.id);
    if (!cam) return res.status(404).json({ error: 'Câmera não encontrada.' });
    await ffmpegManager.restartCamera(cam.id);
    res.json({ ok: true });
  });

  app.get('/api/cameras/:id/snapshot', requireAuthApi, requirePermission('view_live'), async (req, res) => {
    try {
      const jpg = await ffmpegManager.captureSnapshot(req.params.id);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(jpg);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // PTZ ONVIF routes
  app.get('/api/cameras/:id/ptz/capabilities', requireAuthApi, requirePermission('view_live'), async (req, res) => {
    try {
      res.json(await ptzManager.getCapabilities(req.params.id));
    } catch (err) {
      res.status(400).json({ supported: false, error: err.message });
    }
  });

  app.post('/api/cameras/:id/ptz/move', requireAuthApi, requirePermission('control_ptz'), async (req, res) => {
    try {
      res.json(await ptzManager.move(req.params.id, req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/cameras/:id/ptz/stop', requireAuthApi, requirePermission('control_ptz'), async (req, res) => {
    try {
      res.json(await ptzManager.stop(req.params.id));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/cameras/:id/ptz/presets', requireAuthApi, requirePermission('view_live'), async (req, res) => {
    try {
      res.json(await ptzManager.getPresets(req.params.id));
    } catch (err) {
      res.status(400).json({ presets: [], error: err.message });
    }
  });

  app.post('/api/cameras/:id/ptz/goto', requireAuthApi, requirePermission('control_ptz'), async (req, res) => {
    try {
      res.json(await ptzManager.gotoPreset(req.params.id, req.body?.presetToken));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---------------- IA & Authorized Faces API ----------------
  const sanitizeFaceForClient = (face) => ({
    id: face.id,
    name: face.name,
    role_label: face.role_label,
    hasPhoto: Boolean(face.photo_path),
    photoUrl: face.photo_path ? `/api/faces/${face.id}/photo?v=${face.updated_at || face.created_at}` : '',
    active: Boolean(face.active),
    notes: face.notes || '',
    sample_count: Number(face.sample_count || 1),
    created_at: face.created_at,
    updated_at: face.updated_at,
  });

  const decodeFaceImageInput = async (body = {}) => {
    if (body.cameraId) {
      return ffmpegManager.captureSnapshot(body.cameraId);
    }
    const raw = String(body.imageBase64 || '').trim();
    if (!raw) {
      throw new Error('Envie uma foto ou capture diretamente de uma câmera.');
    }
    const commaIdx = raw.indexOf(',');
    const b64 = raw.startsWith('data:') && commaIdx !== -1 ? raw.slice(commaIdx + 1) : raw;
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length || buf.length > 5 * 1024 * 1024) {
      throw new Error('Imagem inválida ou maior que 5 MB.');
    }
    return buf;
  };

  app.get('/api/ai/status', requireAuthApi, (_req, res) => {
    const activeFaces = listAuthorizedFaces({ activeOnly: true });
    res.json({
      ...aiAnalyzer.getStatus(),
      authorizedCount: activeFaces.length,
    });
  });

  app.post('/api/cameras/:id/ai/test', requireAuthApi, requirePermission('view_live'), async (req, res) => {
    try {
      const cam = getCameraById(req.params.id);
      if (!cam) return res.status(404).json({ error: 'Câmera não encontrada.' });
      const snap = await ffmpegManager.captureSnapshot(cam.id);
      const authFaces = listAuthorizedFaces({ activeOnly: true });
      const result = await aiAnalyzer.analyzeImage(snap, {
        detectFaces: true,
        forceFace: true,
        authorizedFaces: authFaces,
      });
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/faces', requireAuthApi, (_req, res) => {
    const faces = listAuthorizedFaces().map(sanitizeFaceForClient);
    res.json({ faces });
  });

  app.post('/api/faces', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const { name, role_label, notes } = req.body || {};
      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: 'Informe o nome da pessoa autorizada.' });
      }
      const imgBuf = await decodeFaceImageInput(req.body);
      const extracted = await aiAnalyzer.extractFaceFromBuffer(imgBuf);
      if (!extracted.ok) {
        return res.status(400).json({ error: extracted.error });
      }
      const created = createAuthorizedFace({
        name,
        role_label: role_label || 'Morador / Autorizado',
        notes: notes || '',
        embedding: extracted.embedding,
        photoBuffer: extracted.thumbnailBuffer || imgBuf,
        active: true,
      });
      logEvent(null, 'face_enrolled', `Rosto autorizado cadastrado: ${created.name} (${created.role_label}).`);
      res.status(201).json({
        ok: true,
        face: sanitizeFaceForClient(created),
        faceScore: extracted.faceScore,
        widthPx: extracted.widthPx,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/faces/:id/samples', requireAuthApi, requirePermission('manage_cameras'), async (req, res) => {
    try {
      const existing = getAuthorizedFaceById(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Rosto autorizado não encontrado.' });
      const imgBuf = await decodeFaceImageInput(req.body);
      const extracted = await aiAnalyzer.extractFaceFromBuffer(imgBuf);
      if (!extracted.ok) {
        return res.status(400).json({ error: extracted.error });
      }
      const updated = addFaceSample(existing.id, {
        embedding: extracted.embedding,
        photoBuffer: extracted.thumbnailBuffer || imgBuf,
      });
      res.json({
        ok: true,
        face: sanitizeFaceForClient(updated),
        faceScore: extracted.faceScore,
      });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.put('/api/faces/:id', requireAuthApi, requirePermission('manage_cameras'), (req, res) => {
    try {
      const updated = updateAuthorizedFace(req.params.id, req.body || {});
      if (!updated) return res.status(404).json({ error: 'Rosto autorizado não encontrado.' });
      res.json({ ok: true, face: sanitizeFaceForClient(updated) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/faces/:id', requireAuthApi, requirePermission('manage_cameras'), (req, res) => {
    const ok = deleteAuthorizedFace(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Rosto autorizado não encontrado.' });
    res.json({ ok: true });
  });

  app.get('/api/faces/:id/photo', requireAuthApi, (req, res) => {
    const face = getAuthorizedFaceById(req.params.id);
    if (!face || !face.photo_path || !fs.existsSync(face.photo_path)) {
      return res.status(404).json({ error: 'Foto não encontrada.' });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.resolve(face.photo_path));
  });

  // ---------------- Snapshots History API ----------------
  app.post('/api/cameras/:id/snapshot/save', requireAuthApi, requirePermission('manage_snapshots'), async (req, res) => {
    try {
      const saved = await snapshotManager.captureAndSave(req.params.id, 'manual');
      res.status(201).json({ ok: true, snapshot: saved });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/snapshots', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    const list = snapshotManager.list({
      cameraId: req.query.cameraId,
      date: req.query.date,
      limit: req.query.limit || 120,
    });
    res.json({ snapshots: list });
  });

  app.get('/api/snapshots/:id/image', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    const snap = snapshotManager.getById(req.params.id);
    if (!snap || !fs.existsSync(snap.file_path)) {
      return res.status(404).json({ error: 'Snapshot não encontrado.' });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    if (req.query.download === '1') {
      return res.download(snap.file_path, snap.file_name);
    }
    res.sendFile(snap.file_path);
  });

  app.delete('/api/snapshots/:id', requireAuthApi, requirePermission('manage_snapshots'), (req, res) => {
    const ok = snapshotManager.deleteById(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Snapshot não encontrado.' });
    res.json({ ok: true });
  });

  // ---------------- Events, Recordings, Calendar & Clip Export API ----------------
  app.get('/api/events', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    res.json({
      events: listEvents({
        cameraId: req.query.cameraId,
        eventType: req.query.eventType,
        startMs: req.query.startMs,
        endMs: req.query.endMs,
        limit: req.query.limit || 80,
      }),
    });
  });

  app.get('/api/recordings/days', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    const { cameraId, month } = req.query;
    const db = getDb();
    let rows;
    if (cameraId) {
      rows = db
        .prepare("SELECT start_time, trigger_type FROM recordings WHERE camera_id = ? AND status != 'corrupt' ORDER BY start_time DESC")
        .all(Number(cameraId));
    } else {
      rows = db
        .prepare("SELECT start_time, trigger_type FROM recordings WHERE status != 'corrupt' ORDER BY start_time DESC")
        .all();
    }

    const details = {};
    const pad = (n) => String(n).padStart(2, '0');
    for (const r of rows) {
      const d = new Date(r.start_time);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      if (month && !key.startsWith(String(month))) continue;
      if (!details[key]) details[key] = { continuous: 0, motion: 0 };
      if (r.trigger_type === 'motion') details[key].motion += 1;
      else details[key].continuous += 1;
    }

    res.json({ days: Object.keys(details), details });
  });

  app.get('/api/recordings', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    const { cameraId, date, startMs, endMs } = req.query;
    let rangeStart;
    let rangeEnd;

    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [y, m, d] = date.split('-').map(Number);
      rangeStart = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
      rangeEnd = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
    } else if (startMs && endMs) {
      rangeStart = Number(startMs);
      rangeEnd = Number(endMs);
    } else {
      const now = new Date();
      rangeStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
      rangeEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();
    }

    const db = getDb();
    let rows;
    if (cameraId) {
      rows = db
        .prepare(
          `SELECT id, camera_id, file_name, start_time, end_time, duration_sec, size_bytes, status, trigger_type
           FROM recordings
           WHERE camera_id = ?
             AND status != 'corrupt'
             AND start_time <= ?
             AND COALESCE(end_time, start_time + CAST(duration_sec * 1000 AS INTEGER)) >= ?
           ORDER BY start_time ASC`
        )
        .all(Number(cameraId), rangeEnd, rangeStart);
    } else {
      rows = db
        .prepare(
          `SELECT id, camera_id, file_name, start_time, end_time, duration_sec, size_bytes, status, trigger_type
           FROM recordings
           WHERE status != 'corrupt'
             AND start_time <= ?
             AND COALESCE(end_time, start_time + CAST(duration_sec * 1000 AS INTEGER)) >= ?
           ORDER BY start_time ASC`
        )
        .all(rangeEnd, rangeStart);
    }

    res.json({
      rangeStart,
      rangeEnd,
      recordings: rows,
    });
  });

  app.get('/api/recordings/export', requireAuthApi, requirePermission('export_clips'), heavyActionLimiter, async (req, res) => {
    let exported = null;
    try {
      const { cameraId, startMs, endMs } = req.query;
      exported = await exportClip({ cameraId, startMs, endMs });
      res.download(exported.outputPath, exported.fileName, (err) => {
        exported.cleanup();
        if (err && !res.headersSent) {
          res.status(500).json({ error: 'Erro ao enviar arquivo MP4.' });
        }
      });
    } catch (err) {
      if (exported) exported.cleanup();
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/recordings/:id/stream', requireAuthApi, requirePermission('view_playback'), (req, res) => {
    const rec = getDb()
      .prepare('SELECT id, file_path, file_name, status FROM recordings WHERE id = ?')
      .get(Number(req.params.id));

    if (!rec || !fs.existsSync(rec.file_path)) {
      return res.status(404).json({ error: 'Arquivo de gravação não encontrado.' });
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.sendFile(rec.file_path);
  });

  // ---------------- Backup & Restore API (Admin only) ----------------
  const requireAdminRole = (req, res, next) => {
    if (!req.currentUser || req.currentUser.role !== 'admin') {
      return res.status(403).json({ error: 'Apenas administradores podem exportar ou restaurar backups.' });
    }
    return next();
  };

  app.get('/api/backup/export', requireAuthApi, requireAdminRole, async (req, res) => {
    let exported = null;
    try {
      const includeSnapshots = req.query.includeSnapshots === 'true' || req.query.includeSnapshots === '1';
      exported = await backupManager.exportBackup({ includeSnapshots });
      res.setHeader('X-NetVigia-Backup-Files', String(exported.manifest.counts.faceFiles || 0));
      res.download(exported.zipPath, exported.fileName, (err) => {
        exported.cleanup();
        if (err && !res.headersSent) {
          res.status(500).json({ error: 'Erro ao enviar arquivo de backup.' });
        }
      });
    } catch (err) {
      if (exported) exported.cleanup();
      res.status(500).json({ error: err.message });
    }
  });

  app.post(
    '/api/backup/import',
    requireAuthApi,
    requireAdminRole,
    express.raw({ type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], limit: '250mb' }),
    async (req, res) => {
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length < 32) {
          return res.status(400).json({ error: 'Envie um arquivo .zip válido de backup do NetVigia.' });
        }

        let stateFlags = null;
        const result = await backupManager.restoreBackupFromZip(req.body, {
          beforeSwap: async () => {
            stateFlags = {
              health: Boolean(healthMonitor.timer),
              snap: Boolean(snapshotManager.timer),
              retention: Boolean(retentionWorker.timer),
              ffmpeg: Boolean(ffmpegManager.watchdogTimer),
              mtx: Boolean(mediamtxManager.ready),
            };
            healthMonitor.stop();
            snapshotManager.stop();
            retentionWorker.stop();
            await tunnelManager.stop();
            await ffmpegManager.stop();
            await mediamtxManager.stop();
          },
          afterSwap: async () => {
            if (!stateFlags) return;
            if (stateFlags.mtx) await mediamtxManager.start();
            if (stateFlags.ffmpeg) ffmpegManager.start();
            if (stateFlags.retention) retentionWorker.start();
            if (stateFlags.snap) snapshotManager.start(ffmpegManager);
            if (stateFlags.health) {
              healthMonitor.start({ ffmpegManager, mediamtxManager, retentionWorker, tunnelManager });
            }
            if (stateFlags.ffmpeg || stateFlags.mtx) {
              tunnelManager.initAutoStart(Number(process.env.PORT || 8095));
            }
          },
        });

        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err.message });
      }
    }
  );

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint não encontrado.' });
  });

  return app;
}

if (require.main === module) {
  // Uma falha isolada (disco, câmera, rede) não pode derrubar todas as gravações.
  process.on('unhandledRejection', (reason) => {
    console.error('[NVR] Falha assíncrona não tratada:', reason && reason.stack ? reason.stack : reason);
  });

  const PORT = Number(process.env.PORT || 8095);
  const HOST = process.env.HOST || '0.0.0.0';
  const pidFilePath = path.join(DATA_DIR, '.netvigia-server.pid');
  try {
    ensureDir(DATA_DIR);
    fs.writeFileSync(pidFilePath, String(process.pid), 'utf8');
  } catch {}
  const cleanupPidFile = () => {
    try {
      if (fs.existsSync(pidFilePath) && fs.readFileSync(pidFilePath, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFilePath);
      }
    } catch {}
  };
  const app = createApp();

  const server = app.listen(PORT, HOST, async () => {
    console.log(`==================================================`);
    console.log(`  NETVIGIA NVR 2.0 - Servidor iniciado com sucesso`);
    console.log(`  Acesse: http://localhost:${PORT}`);
    console.log(`  Login inicial: admin / admin`);
    console.log(`==================================================`);
    await mediamtxManager.start();
    ffmpegManager.start();
    retentionWorker.start();
    snapshotManager.start(ffmpegManager);
    healthMonitor.start({ ffmpegManager, mediamtxManager, retentionWorker, tunnelManager });
    tunnelManager.initAutoStart(PORT);
  });

  const shutdown = async (signal) => {
    console.log(`\n[NVR] Recebido ${signal}. Encerrando gravações com segurança...`);
    healthMonitor.stop();
    snapshotManager.stop();
    retentionWorker.stop();
    await tunnelManager.stop();
    await ffmpegManager.stop();
    await mediamtxManager.stop();
    server.close(() => {
      cleanupPidFile();
      closeDb();
      process.exit(0);
    });
    setTimeout(() => {
      cleanupPidFile();
      closeDb();
      process.exit(0);
    }, 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const stopFlagPath = path.join(DATA_DIR, '.netvigia-stop');
  try { if (fs.existsSync(stopFlagPath)) fs.unlinkSync(stopFlagPath); } catch {}
  const stopFlagTimer = setInterval(() => {
    if (fs.existsSync(stopFlagPath)) {
      clearInterval(stopFlagTimer);
      try { fs.unlinkSync(stopFlagPath); } catch {}
      shutdown('TRAY_EXIT');
    }
  }, 1000);
  if (stopFlagTimer.unref) stopFlagTimer.unref();
}

module.exports = { createApp };
