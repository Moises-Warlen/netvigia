const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');

// Isolate ALL paths & ports so production (8095 / %LOCALAPPDATA%\NetVigia) is untouched
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'netvigia-v2-test-'));
process.env.NVR_DATA_DIR = tmpRoot;
process.env.NVR_DB_PATH = path.join(tmpRoot, 'test-nvr2.db');
process.env.NVR_MOTION_TMP_TAG = `netvigia-motion-test-${process.pid}`;
process.env.MEDIAMTX_RTSP_PORT = '18554';
process.env.MEDIAMTX_RTP_PORT = '18000';
process.env.MEDIAMTX_RTCP_PORT = '18001';
process.env.MEDIAMTX_WEBRTC_PORT = '18889';
process.env.MEDIAMTX_API_PORT = '19997';
process.env.MEDIAMTX_ICE_PORT = '18189';
process.env.DISABLE_MEDIAMTX = '0';

const cryptoUtils = require('../src/cryptoUtils');
const {
  getDb,
  setSettings,
  getSetting,
  createCamera,
  getCameraById,
  listCameras,
  deleteCamera,
  closeDb,
} = require('../src/db');
const { createApp } = require('../server');
const mediamtxManager = require('../src/mediamtxManager');
const ffmpegManager = require('../src/ffmpegManager');
const retentionWorker = require('../src/retentionWorker');
const snapshotManager = require('../src/snapshotManager');
const healthMonitor = require('../src/healthMonitor');
const tunnelManager = require('../src/tunnelManager');
const notifier = require('../src/notifier');
const { resolveBinary, ensureDir } = require('../src/utils');

function httpRequest(baseUrl, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      url,
      {
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            // non-JSON
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: buf,
            json,
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(
        Buffer.isBuffer(options.body) || typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
      );
    }
    req.end();
  });
}

async function loginAs(baseUrl, username, password) {
  const res = await httpRequest(baseUrl, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: { username, password },
  });
  assert.equal(res.status, 200, `Expected 200 login for ${username}, got ${res.status}`);
  return { cookie: res.headers['set-cookie'][0].split(';')[0], user: res.json.user };
}

test('NetVigia NVR 2.0 full integration suite', async (t) => {
  cryptoUtils.resetCachedKey();
  const testRecDir = ensureDir(path.join(tmpRoot, 'recordings'));
  const testHlsDir = ensureDir(path.join(tmpRoot, 'hls'));
  const testSnapDir = ensureDir(path.join(tmpRoot, 'snapshots'));

  getDb();
  setSettings({
    recordings_dir: testRecDir,
    hls_dir: testHlsDir,
    snapshots_dir: testSnapDir,
    retention_days: '10',
    snapshot_retention_days: '7',
    min_free_disk_gb: '1',
    segment_seconds: '20',
  });

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let mtxPublisherProc = null;

  t.after(async () => {
    if (mtxPublisherProc && !mtxPublisherProc.killed) {
      try { mtxPublisherProc.kill('SIGKILL'); } catch {}
    }
    healthMonitor.stop();
    snapshotManager.stop();
    await ffmpegManager.stop();
    retentionWorker.stop();
    await mediamtxManager.stop();
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    fs.rmSync(path.join(os.tmpdir(), process.env.NVR_MOTION_TMP_TAG), { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  await t.test('1. AES-256-GCM encryption at rest for cameras and sensitive settings', () => {
    const enc = cryptoUtils.encryptSecret('exemplo123@@');
    assert.equal(cryptoUtils.isEncrypted(enc), true);
    assert.equal(cryptoUtils.decryptSecret(enc), 'exemplo123@@');

    setSettings({
      telegram_bot_token: '123456:ABC-DEF-TOKEN',
      smtp_pass: 'MailSecret!99',
    });

    const rawToken = getDb().prepare("SELECT value FROM settings WHERE key = 'telegram_bot_token'").get().value;
    const rawSmtp = getDb().prepare("SELECT value FROM settings WHERE key = 'smtp_pass'").get().value;
    assert.equal(cryptoUtils.isEncrypted(rawToken), true);
    assert.equal(cryptoUtils.isEncrypted(rawSmtp), true);
    assert.equal(getSetting('telegram_bot_token'), '123456:ABC-DEF-TOKEN');
    assert.equal(getSetting('smtp_pass'), 'MailSecret!99');

    const cam = createCamera({
      channel_number: 1,
      name: 'Cam Cripto',
      ip: '192.168.0.50',
      username: 'camuser',
      password: 'CamPassword!1',
      rtsp_main: 'rtsp://camuser:CamPassword!1@192.168.0.50:554/stream1',
      enabled: false,
    });

    const rawRow = getDb().prepare('SELECT password, rtsp_main FROM cameras WHERE id = ?').get(cam.id);
    assert.equal(cryptoUtils.isEncrypted(rawRow.password), true);
    assert.equal(cryptoUtils.isEncrypted(rawRow.rtsp_main), true);
    assert.equal(getCameraById(cam.id).password, 'CamPassword!1');
    deleteCamera(cam.id);
  });

  let adminCookie = '';
  let operatorCookie = '';
  let viewerCookie = '';

  await t.test('2. RBAC multi-user roles (admin, operator, viewer) and permissions enforcement', async () => {
    const adminLogin = await loginAs(baseUrl, 'admin', 'admin');
    adminCookie = adminLogin.cookie;
    assert.equal(adminLogin.user.role, 'admin');

    const chg = await httpRequest(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { currentPassword: 'admin', newPassword: 'AdminStrong#2026', newUsername: 'admin' },
    });
    assert.equal(chg.status, 200);

    const createOp = await httpRequest(baseUrl, '/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { username: 'operador1', password: 'OpPassword#1', role: 'operator' },
    });
    assert.equal(createOp.status, 201);

    const createView = await httpRequest(baseUrl, '/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { username: 'visual1', password: 'ViewPassword#1', role: 'viewer' },
    });
    assert.equal(createView.status, 201);

    const opLogin = await loginAs(baseUrl, 'operador1', 'OpPassword#1');
    operatorCookie = opLogin.cookie;
    assert.equal(opLogin.user.role, 'operator');

    const viewLogin = await loginAs(baseUrl, 'visual1', 'ViewPassword#1');
    viewerCookie = viewLogin.cookie;
    assert.equal(viewLogin.user.role, 'viewer');

    // Viewer can read live/health/playback/webrtc config
    assert.equal((await httpRequest(baseUrl, '/api/cameras', { headers: { Cookie: viewerCookie } })).status, 200);
    assert.equal((await httpRequest(baseUrl, '/api/health', { headers: { Cookie: viewerCookie } })).status, 200);
    assert.equal((await httpRequest(baseUrl, '/api/webrtc/config', { headers: { Cookie: viewerCookie } })).status, 200);

    // Viewer blocked from write/admin/export/PTZ/snapshot-save actions
    assert.equal((await httpRequest(baseUrl, '/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: { name: 'NoPerm', rtsp_main: 'rtsp://127.0.0.1:554/a' },
    })).status, 403);
    assert.equal((await httpRequest(baseUrl, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: { retention_days: '5' },
    })).status, 403);
    assert.equal((await httpRequest(baseUrl, '/api/users', { headers: { Cookie: viewerCookie } })).status, 403);
    assert.equal((await httpRequest(baseUrl, '/api/cameras/1/ptz/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: { x: 0.5 },
    })).status, 403);
    assert.equal((await httpRequest(baseUrl, '/api/recordings/export?cameraId=1&startMs=1&endMs=2', {
      headers: { Cookie: viewerCookie },
    })).status, 403);

    // Operator can reach export handler (400 missing recs, NOT 403) but denied settings & users (403)
    const opExport = await httpRequest(baseUrl, '/api/recordings/export?cameraId=999&startMs=1000&endMs=5000', {
      headers: { Cookie: operatorCookie },
    });
    assert.equal(opExport.status, 400);
    assert.equal((await httpRequest(baseUrl, '/api/settings', { headers: { Cookie: operatorCookie } })).status, 403);
    assert.equal((await httpRequest(baseUrl, '/api/users', { headers: { Cookie: operatorCookie } })).status, 403);

    // Admin can toggle WebRTC ultraLowLatency setting
    assert.equal((await httpRequest(baseUrl, '/api/webrtc/config', { headers: { Cookie: viewerCookie } })).json.ultraLowLatency, false);
    assert.equal((await httpRequest(baseUrl, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { webrtc_ultra_low_latency: true },
    })).status, 200);
    assert.equal((await httpRequest(baseUrl, '/api/webrtc/config', { headers: { Cookie: viewerCookie } })).json.ultraLowLatency, true);
    assert.equal((await httpRequest(baseUrl, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { webrtc_ultra_low_latency: false },
    })).status, 200);
    assert.equal((await httpRequest(baseUrl, '/api/webrtc/config', { headers: { Cookie: viewerCookie } })).json.ultraLowLatency, false);
  });

  await t.test('3. MediaMTX startup, live RTSP relay, WebRTC WHEP SDP signaling & HLS contingency', async () => {
    const mtxOk = await mediamtxManager.start();
    assert.equal(mtxOk, true, 'MediaMTX binary must start in isolated ports');
    healthMonitor.start({ ffmpegManager, mediamtxManager, retentionWorker, tunnelManager });
    snapshotManager.start(ffmpegManager);

    // Register publisher path in MediaMTX Control API for synthetic RTSP source
    const addPub = await mediamtxManager._apiRequest('POST', '/v3/config/paths/add/test_src_ch1', {
      source: 'publisher',
    });
    assert.ok(addPub.status >= 200 && addPub.status < 300, `Add publisher path failed: ${addPub.status} ${addPub.body}`);

    // Publish a real live synthetic H.264 stream into MediaMTX path `test_src_ch1` over RTSP
    const ffmpegBin = resolveBinary('ffmpeg');
    mtxPublisherProc = spawn(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error',
        '-re',
        '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=15:duration=35',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-pix_fmt', 'yuv420p', '-g', '15',
        '-f', 'rtsp', '-rtsp_transport', 'tcp',
        'rtsp://127.0.0.1:18554/test_src_ch1',
      ],
      { windowsHide: true }
    );

    const cam = createCamera({
      channel_number: 1,
      name: 'Cam WebRTC Real',
      brand: 'custom',
      rtsp_main: 'rtsp://127.0.0.1:18554/test_src_ch1',
      enabled: true,
      record_mode: 'continuous',
      audio_enabled: false,
    });

    await mediamtxManager.syncCamera(cam);
    ffmpegManager.startCamera(cam.id);

    // Wait up to 14s for MediaMTX cam_1_main path ready AND HLS index.m3u8 generated
    let ready = false;
    const hlsPath = path.join(testHlsDir, `cam_${cam.id}`, 'main', 'index.m3u8');
    for (let i = 0; i < 35; i++) {
      await mediamtxManager.pollPaths();
      if (mediamtxManager.isPathReady(cam.id, 'main') && fs.existsSync(hlsPath)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    assert.equal(ready, true, 'MediaMTX cam_1_main and HLS fallback should both become ready');

    // Perform real WebRTC WHEP offer/answer signaling through Express proxy
    const fakeOfferSdp = [
      'v=0',
      'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'a=group:BUNDLE 0',
      'a=msid-semantic: WMS',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'c=IN IP4 0.0.0.0',
      'a=rtcp:9 IN IP4 0.0.0.0',
      'a=ice-ufrag:netvigi4',
      'a=ice-pwd:netvigiatesticepassword12',
      'a=ice-options:trickle',
      'a=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00',
      'a=setup:actpass',
      'a=mid:0',
      'a=recvonly',
      'a=rtcp-mux',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      '',
    ].join('\r\n');

    const whepRes = await httpRequest(baseUrl, `/api/webrtc/${cam.id}/main/whep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp', Cookie: adminCookie },
      body: fakeOfferSdp,
    });
    assert.equal(whepRes.status, 201, `WHEP expected 201 Created, got ${whepRes.status}: ${whepRes.body.toString()}`);
    const sdpAnswer = whepRes.body.toString('utf8');
    assert.match(sdpAnswer, /m=video/);
    assert.match(sdpAnswer, /a=ice-ufrag:/);
    assert.ok(whepRes.headers.location && whepRes.headers.location.startsWith('/api/webrtc/session/'));

    // Cleanup WHEP session via DELETE proxy
    const delWhep = await httpRequest(baseUrl, whepRes.headers.location, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.ok(delWhep.status >= 200 && delWhep.status < 300);

    // Save manual snapshot -> list -> fetch image -> delete
    const saveSnap = await httpRequest(baseUrl, `/api/cameras/${cam.id}/snapshot/save`, {
      method: 'POST',
      headers: { Cookie: operatorCookie },
    });
    assert.equal(saveSnap.status, 201);
    const snapId = saveSnap.json.snapshot.id;

    const listSnaps = await httpRequest(baseUrl, `/api/snapshots?cameraId=${cam.id}`, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(listSnaps.status, 200);
    assert.ok(listSnaps.json.snapshots.some((s) => s.id === snapId));

    const imgSnap = await httpRequest(baseUrl, `/api/snapshots/${snapId}/image`, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(imgSnap.status, 200);
    assert.equal(imgSnap.body[0], 0xff);
    assert.equal(imgSnap.body[1], 0xd8);

    // System Health endpoint telemetry verification
    const healthRes = await httpRequest(baseUrl, '/api/health', {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.mediamtx.ready, true);
    assert.ok(healthRes.json.host.ramTotalMb > 0);
    assert.ok(Array.isArray(healthRes.json.cameras));
    const camHealth = healthRes.json.cameras.find((c) => c.id === cam.id);
    assert.ok(camHealth);
    assert.equal(camHealth.hasWebRtc, true);
    assert.equal(camHealth.hasMainHls, true);

    await ffmpegManager.stopCamera(cam.id);
    await mediamtxManager.removeCamera(cam.id);
    if (mtxPublisherProc && !mtxPublisherProc.killed) {
      mtxPublisherProc.kill('SIGKILL');
      mtxPublisherProc = null;
    }

    ffmpegManager.scanActiveSegments();
    await new Promise((r) => setTimeout(r, 700));

    // Calendar details verification (continuous count)
    const daysRes = await httpRequest(baseUrl, `/api/recordings/days?cameraId=${cam.id}`, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(daysRes.status, 200);
    assert.ok(daysRes.json.days.length >= 1);
    const firstDay = daysRes.json.days[0];
    assert.ok(daysRes.json.details[firstDay].continuous >= 1);

    // Cleanup snapshot via expired retention
    getDb().prepare('UPDATE snapshots SET created_at = ? WHERE id = ?').run(Date.now() - 30 * 86400 * 1000, snapId);
    const cleaned = snapshotManager.cleanupExpired(7);
    assert.equal(cleaned, 1);

    deleteCamera(cam.id);
  });

  await t.test('4. Motion ROI masks, schedule windows & orphan .ts crash recovery', async () => {
    const incMask = ffmpegManager.buildRoiMask({ mode: 'include', zones: [{ x: 0, y: 0, w: 0.5, h: 0.5 }] });
    assert.ok(incMask && incMask.activePixels === 80 * 45);
    assert.equal(incMask.mask[0], 1);
    assert.equal(incMask.mask[160 * 60 + 100], 0);

    const excMask = ffmpegManager.buildRoiMask({ mode: 'exclude', zones: [{ x: 0, y: 0, w: 0.5, h: 1 }] });
    assert.ok(excMask && excMask.activePixels === 80 * 90);
    assert.equal(excMask.mask[0], 0);
    assert.equal(excMask.mask[120], 1);

    const mon23 = new Date(2026, 11, 7, 23, 30, 0); // Monday 23:30
    const tue12 = new Date(2026, 11, 8, 12, 0, 0);  // Tuesday 12:00
    const nightSched = { enabled: true, days: [1, 2], start: '22:00', end: '06:00' };
    assert.equal(ffmpegManager.isInsideMotionSchedule(nightSched, mon23), true);
    assert.equal(ffmpegManager.isInsideMotionSchedule(nightSched, tue12), false);

    // Simulate orphaned temp .ts motion folder left behind after abrupt power loss
    const cam = createCamera({
      channel_number: 2,
      name: 'Cam Crash Recovery',
      rtsp_main: 'rtsp://127.0.0.1:18554/dummy',
      enabled: false,
      record_mode: 'motion',
    });

    const ffmpegBin = resolveBinary('ffmpeg');
    const startedAt = Date.now() - 10000;
    const orphanDir = ensureDir(path.join(os.tmpdir(), process.env.NVR_MOTION_TMP_TAG, `cam_${cam.id}_${startedAt}`));
    const segTs = path.join(orphanDir, 'seg_00001.ts');
    execFileSync(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=10',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-f', 'mpegts', segTs,
      ],
      { timeout: 15000, windowsHide: true }
    );

    const recoveredCount = await ffmpegManager.reconcileOrphanedMotionCaptures();
    assert.equal(recoveredCount, 1);
    await new Promise((r) => setTimeout(r, 800));

    const recRow = getDb()
      .prepare("SELECT * FROM recordings WHERE camera_id = ? AND trigger_type = 'motion'")
      .get(cam.id);
    assert.ok(recRow, 'Recovered motion MP4 row should exist in DB');
    assert.equal(fs.existsSync(recRow.file_path), true);
    assert.equal(fs.existsSync(orphanDir), false, 'Temp folder should be cleaned after recovery');

    deleteCamera(cam.id);
  });

  await t.test('5. Failure scenarios: unreachable camera, PTZ unavailable, notifications & disk full lock', async () => {
    const badCam = createCamera({
      channel_number: 3,
      name: 'Cam Offline Teste',
      ip: '127.0.0.1',
      rtsp_main: 'rtsp://127.0.0.1:59999/nonexistent',
      enabled: true,
      record_mode: 'continuous',
    });

    ffmpegManager.startCamera(badCam.id);
    await new Promise((r) => setTimeout(r, 2500));

    const rt = ffmpegManager.getRuntimeStatuses()[badCam.id];
    assert.ok(rt);
    assert.ok(rt.status === 'error' || rt.status === 'offline' || rt.status === 'connecting');

    // PTZ capabilities safely returns supported=false on offline camera
    const ptzRes = await httpRequest(baseUrl, `/api/cameras/${badCam.id}/ptz/capabilities`, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(ptzRes.status, 200);
    assert.equal(ptzRes.json.supported, false);

    // Notification ring buffer & test validation
    await notifier.notify({
      cameraId: badCam.id,
      cameraName: badCam.name,
      channelNumber: badCam.channel_number,
      eventType: 'offline',
      message: 'Teste de alerta offline',
    });
    const recentRes = await httpRequest(baseUrl, '/api/notifications/recent', {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(recentRes.status, 200);
    assert.ok(recentRes.json.alerts.some((a) => a.eventType === 'offline' && a.cameraId === badCam.id));

    const tgFail = await httpRequest(baseUrl, '/api/notifications/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { channel: 'telegram', token: '', chatId: '' },
    });
    assert.equal(tgFail.status, 400);

    // Disk full lock: temporarily demand 999999 GB free and verify retention triggers diskFullLock
    setSettings({ min_free_disk_gb: '999999' });
    const retLock = await retentionWorker.runOnce();
    assert.equal(retLock.diskFullLocked, true);
    assert.equal(ffmpegManager.diskFullLock, true);

    setSettings({ min_free_disk_gb: '1' });
    const retUnlock = await retentionWorker.runOnce();
    assert.equal(retUnlock.diskFullLocked, false);
    assert.equal(ffmpegManager.diskFullLock, false);

    await ffmpegManager.stopCamera(badCam.id);
    deleteCamera(badCam.id);
  });

  await t.test('6. TURN clear, tunnel stale-error recovery & Tailscale status endpoint', async () => {
    // Save TURN credentials then clear them atomically via clear_ice_turn
    await httpRequest(baseUrl, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { ice_turn_url: 'turn:example:3478', ice_turn_user: '192.168.0.27', ice_turn_pass: 'secret123' },
    });
    const beforeClear = (await httpRequest(baseUrl, '/api/settings', { headers: { Cookie: adminCookie } })).json.settings;
    assert.equal(beforeClear.ice_turn_user, '192.168.0.27');
    assert.equal(beforeClear.has_ice_turn_pass, true);

    const clrRes = await httpRequest(baseUrl, '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: { clear_ice_turn: true },
    });
    assert.equal(clrRes.status, 200);
    assert.equal(clrRes.json.settings.ice_turn_url, '');
    assert.equal(clrRes.json.settings.ice_turn_user, '');
    assert.equal(clrRes.json.settings.has_ice_turn_pass, false);

    // Simulate stale cloudflared missing error and verify status clears it if installed
    tunnelManager.lastError = 'cloudflared.exe não encontrado. Instale via winget (Cloudflare.cloudflared) ou coloque em ./bin/cloudflared.exe.';
    const tunSt = await httpRequest(baseUrl, '/api/tunnel/status', { headers: { Cookie: adminCookie } });
    assert.equal(tunSt.status, 200);
    if (tunSt.json.installed) {
      assert.equal(tunSt.json.lastError, '');
    }

    // Tailscale status API returns structured status cleanly
    const tsSt = await httpRequest(baseUrl, '/api/tailscale/status', { headers: { Cookie: adminCookie } });
    assert.equal(tsSt.status, 200);
    assert.equal(typeof tsSt.json.installed, 'boolean');
    assert.equal(typeof tsSt.json.loggedIn, 'boolean');
  });

  await t.test('7. Watchdog resurrects orphaned null mainProc & motion rejects stale .ts files', async () => {
    const cam = createCamera({
      channel_number: 4,
      name: 'Watchdog Test',
      rtsp_main: 'rtsp://127.0.0.1:59998/offline_stream',
      enabled: true,
      record_mode: 'motion',
    });

    // Simulate a worker where subProc kept running but mainProc died leaving no restartTimer
    const fakeState = {
      cameraId: cam.id,
      mainProc: null,
      subProc: null,
      restartTimer: null,
      subRestartTimer: null,
      starting: false,
      subStopping: false,
      retries: 0,
      subRetries: 0,
      mtxWaitRetries: 0,
      subMtxWaitRetries: 0,
      reconnectCount: 0,
      failureHistory: [],
      lastProgressAt: Date.now() - 60000,
      subLastProgressAt: Date.now(),
      motionCapture: null,
    };
    ffmpegManager.workers.set(cam.id, fakeState);

    // Put a 2-minute-old stale .ts segment in main HLS dir and verify _startMotionCapture skips it
    const mainDir = ffmpegManager.getCameraHlsDir(cam.id, 'main');
    const staleTs = path.join(mainDir, 'seg_00000.ts');
    const staleTs2 = path.join(mainDir, 'seg_00001.ts');
    fs.writeFileSync(staleTs, Buffer.alloc(4096, 0x47));
    fs.writeFileSync(staleTs2, Buffer.alloc(4096, 0x47));
    const oldTime = new Date(Date.now() - 120000);
    fs.utimesSync(staleTs, oldTime, oldTime);
    fs.utimesSync(staleTs2, oldTime, oldTime);

    ffmpegManager._startMotionCapture(cam, fakeState, Date.now(), 4, 30);
    assert.equal(fakeState.motionCapture.copiedFiles.length, 0, 'Stale >2min .ts segments must not be copied');
    if (fakeState.motionCapture.tempDir) {
      fs.rmSync(fakeState.motionCapture.tempDir, { recursive: true, force: true });
    }
    fakeState.motionCapture = null;

    // runWatchdog must schedule mainProc respawn when state.mainProc is null and no restartTimer exists
    ffmpegManager.runWatchdog();
    assert.ok(fakeState.restartTimer !== null, 'Watchdog must schedule respawn for orphaned null mainProc');

    await ffmpegManager.stopCamera(cam.id);
    deleteCamera(cam.id);
  });

  await t.test('8. AI Person vs Animal filtering, Face Enrollment/Recognition API & ai_mode persistence', async () => {
    const aiAnalyzer = require('../src/aiAnalyzer');
    const { listAuthorizedFaces } = require('../src/db');

    // 1. ai_mode and ai_face_alert_mode persistence via Cameras API
    const camRes = await httpRequest(baseUrl, '/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel_number: 5,
        name: 'Cam IA Test',
        rtsp_main: 'rtsp://127.0.0.1:59997/ai_dummy',
        enabled: false,
        record_mode: 'motion',
        ai_mode: 'person_face',
        ai_face_alert_mode: 'any_unrecognized',
      }),
    });
    assert.equal(camRes.status, 201);
    assert.equal(camRes.json.camera.ai_mode, 'person_face');
    assert.equal(camRes.json.camera.ai_face_alert_mode, 'any_unrecognized');
    const aiCamId = camRes.json.camera.id;

    // 2. AI status endpoint
    const stRes = await httpRequest(baseUrl, '/api/ai/status', {
      headers: { Cookie: adminCookie },
    });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.available, true);
    assert.equal(stRes.json.faceAvailable, true);
    assert.equal(stRes.json.models.yolo, true);
    assert.equal(stRes.json.models.yunet, true);
    assert.equal(stRes.json.models.sface, true);

    // 3. Synthetic blank frame must NOT detect person or face and must reject face enrollment
    const ffmpegBin = resolveBinary('ffmpeg');
    const blankJpg = execFileSync(
      ffmpegBin,
      ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=640x360:d=1', '-frames:v', '1', '-f', 'image2', '-vcodec', 'mjpeg', 'pipe:1'],
      { timeout: 8000, windowsHide: true }
    );
    const blankAnalysis = await aiAnalyzer.analyzeImage(blankJpg, { detectFaces: true, forceFace: true });
    assert.equal(blankAnalysis.hasPerson, false);
    assert.equal(blankAnalysis.hasAnimal, false);
    assert.equal(blankAnalysis.hasVehicle, false);
    assert.equal(blankAnalysis.faces.length, 0);

    const blankRgb640 = Buffer.alloc(640 * 480 * 3, 128);
    const rgbAnalysis = await aiAnalyzer.analyzeRgb640(blankRgb640, { detectFaces: false });
    assert.equal(rgbAnalysis.ok, true);
    assert.equal(rgbAnalysis.hasPerson, false);
    assert.equal(rgbAnalysis.hasVehicle, false);

    const rejectEnroll = await httpRequest(baseUrl, '/api/faces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Sem Rosto',
        imageBase64: `data:image/jpeg;base64,${blankJpg.toString('base64')}`,
      }),
    });
    assert.equal(rejectEnroll.status, 400);

    // 4. Cosine similarity matching logic check
    const vecA = new Array(128).fill(0);
    vecA[0] = 1;
    const vecB = new Array(128).fill(0);
    vecB[1] = 1;
    const matched = aiAnalyzer.matchEmbedding(vecA, [{ id: 99, name: 'Teste', role_label: 'Morador', active: true, embeddings: [vecA] }]);
    assert.equal(matched.authorized, true);
    assert.equal(matched.matchName, 'Teste');
    const unmatched = aiAnalyzer.matchEmbedding(vecB, [{ id: 99, name: 'Teste', role_label: 'Morador', active: true, embeddings: [vecA] }]);
    assert.equal(unmatched.authorized, false);

    // 5. Real-frame verification when lab frames are present on disk
    const labFramesDir = process.env.TEST_FRAMES_DIR || path.join(__dirname, 'frames');
    const personFrame = path.join(labFramesDir, 'rec1_30s.jpg');
    const catFrame = path.join(labFramesDir, 'cat_72s.jpg');
    const diffPersonFrame = path.join(labFramesDir, 'rec2_12s.jpg');

    if (fs.existsSync(personFrame) && fs.existsSync(catFrame)) {
      const personBuf = fs.readFileSync(personFrame);
      const catBuf = fs.readFileSync(catFrame);

      // Cat frame must NOT trigger person detection
      const catRes = await aiAnalyzer.analyzeImage(catBuf, { detectFaces: false });
      assert.equal(catRes.hasPerson, false, 'Cat frame must not be classified as person');
      assert.equal(catRes.hasAnimal, true, 'Cat frame should be detected as animal');

      // Enroll real person via HTTP API
      const enrollRes = await httpRequest(baseUrl, '/api/faces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'Pessoa Autorizada Lab',
          role_label: 'Morador',
          imageBase64: `data:image/jpeg;base64,${personBuf.toString('base64')}`,
        }),
      });
      assert.equal(enrollRes.status, 201);
      const faceId = enrollRes.json.face.id;
      assert.ok(enrollRes.json.face.hasPhoto);

      // Verify face photo endpoint serves valid JPEG
      const photoRes = await httpRequest(baseUrl, `/api/faces/${faceId}/photo`, {
        headers: { Cookie: adminCookie },
      });
      assert.equal(photoRes.status, 200);
      assert.equal(photoRes.body[0], 0xff);
      assert.equal(photoRes.body[1], 0xd8);

      // Person frame matches enrolled face and returns normalized overlay boxes
      const pMatchRes = await aiAnalyzer.analyzeImage(personBuf, {
        detectFaces: true,
        authorizedFaces: listAuthorizedFaces({ activeOnly: true }),
      });
      assert.equal(pMatchRes.hasPerson, true);
      assert.ok(pMatchRes.authorizedMatches.some((m) => m.matchName === 'Pessoa Autorizada Lab'));
      assert.ok(pMatchRes.faces[0].normBox && pMatchRes.faces[0].normBox.w > 0 && pMatchRes.faces[0].normBox.x >= 0 && pMatchRes.faces[0].normBox.x <= 1);
      assert.ok(pMatchRes.persons[0].normBox && pMatchRes.persons[0].normBox.h > 0 && pMatchRes.persons[0].normBox.y <= 1);

      // Different person frame must be flagged unauthorized if present
      if (fs.existsSync(diffPersonFrame)) {
        const diffRes = await aiAnalyzer.analyzeImage(fs.readFileSync(diffPersonFrame), {
          detectFaces: true,
          authorizedFaces: listAuthorizedFaces({ activeOnly: true }),
        });
        assert.equal(diffRes.hasPerson, true);
        assert.ok(diffRes.unauthorizedFaces.length >= 1, 'Different person should not match enrolled face');
      }

      // Add extra sample, pause, and delete face
      const sampleRes = await httpRequest(baseUrl, `/api/faces/${faceId}/samples`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ imageBase64: personBuf.toString('base64') }),
      });
      assert.equal(sampleRes.status, 200);
      assert.equal(sampleRes.json.face.sample_count, 2);

      const toggleRes = await httpRequest(baseUrl, `/api/faces/${faceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ active: false }),
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(toggleRes.json.face.active, false);

      // Verify ffmpegManager._evaluateMotionWithAi skips cat and triggers only for person
      const camLive = getCameraById(aiCamId);
      const origCap = ffmpegManager.captureSnapshot.bind(ffmpegManager);
      const mockState = {
        cameraId: camLive.id,
        mainProc: { pid: 999999 },
        motionCapture: null,
        motionDetected: false,
        lastMotionAt: 0,
        aiLastSummary: '',
      };
      try {
        ffmpegManager.captureSnapshot = async () => catBuf;
        await ffmpegManager._evaluateMotionWithAi(camLive, mockState, 4, 30);
        assert.equal(mockState.motionCapture, null, 'Cat must NOT trigger motion recording when AI is enabled');
        assert.equal(mockState.aiAnimalDetected, true);

        ffmpegManager.captureSnapshot = async () => personBuf;
        await ffmpegManager._evaluateMotionWithAi(camLive, mockState, 4, 30);
        assert.equal(mockState.aiPersonDetected, true);
        assert.ok(mockState.motionCapture !== null, 'Person MUST trigger motion recording when AI is enabled');
        assert.ok(Array.isArray(mockState.aiDetections) && mockState.aiDetections.length > 0, 'aiDetections overlay boxes must be populated');

        // Once person leaves (cat/empty frame), aiFaceLabel and person flag must clear immediately
        mockState.aiFaceLabel = 'Pessoa Teste';
        ffmpegManager.captureSnapshot = async () => catBuf;
        await ffmpegManager._evaluateMotionWithAi(camLive, mockState, 4, 30);
        assert.equal(mockState.aiPersonDetected, false);
        assert.equal(mockState.aiFaceLabel, '', 'aiFaceLabel must clear immediately when no person is detected');
        assert.equal(mockState.aiDetections.some((d) => d.kind === 'face' || d.kind === 'person'), false);
      } finally {
        ffmpegManager.captureSnapshot = origCap;
        if (mockState.motionCapture && mockState.motionCapture.tempDir) {
          fs.rmSync(mockState.motionCapture.tempDir, { recursive: true, force: true });
        }
      }

      const delFace = await httpRequest(baseUrl, `/api/faces/${faceId}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      assert.equal(delFace.status, 200);
    }

    // 6. Verify ai_mode 'all' / 'all_face' persistence and animal/vehicle recording mode
    const allModeRes = await httpRequest(baseUrl, `/api/cameras/${aiCamId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ ai_mode: 'all_face' }),
    });
    assert.equal(allModeRes.status, 200);
    assert.equal(allModeRes.json.camera.ai_mode, 'all_face');

    const catLab = path.join(__dirname, '..', 'test_cat.jpg');
    if (fs.existsSync(catLab)) {
      const catBuf2 = fs.readFileSync(catLab);
      const camAll = getCameraById(aiCamId);
      const origCap2 = ffmpegManager.captureSnapshot.bind(ffmpegManager);
      const allState = {
        cameraId: camAll.id,
        mainProc: { pid: 999998 },
        motionCapture: null,
        motionDetected: false,
        lastMotionAt: 0,
        aiLastSummary: '',
      };
      try {
        ffmpegManager.captureSnapshot = async () => catBuf2;
        await ffmpegManager._evaluateMotionWithAi(camAll, allState, 4, 30);
        assert.equal(allState.aiAnimalDetected, true);
        assert.ok(allState.motionCapture !== null, 'Animal MUST trigger motion recording in all_face mode');
      } finally {
        ffmpegManager.captureSnapshot = origCap2;
        if (allState.motionCapture && allState.motionCapture.tempDir) {
          fs.rmSync(allState.motionCapture.tempDir, { recursive: true, force: true });
        }
      }
    }

    deleteCamera(aiCamId);
  });

  await t.test('9. Full ZIP backup export and restore preserves encrypted secrets and rejects non-admin / corrupt ZIP', async () => {
    // Non-admin must be rejected (403)
    const unauthExp = await httpRequest(baseUrl, '/api/backup/export', {
      headers: { Cookie: operatorCookie },
    });
    assert.equal(unauthExp.status, 403);

    // Create a camera with secret RTSP password + custom setting to verify round-trip restore
    const backupCam = createCamera({
      channel_number: 6,
      name: 'Cam Backup Roundtrip',
      ip: '192.168.0.66',
      username: 'admin',
      password: 'backupPassword@99',
      rtsp_main: 'rtsp://admin:backupPassword@99@192.168.0.66:554/stream1',
      enabled: false,
      ai_mode: 'person',
    });
    setSettings({ nvr_name: 'NetVigia Backup Test NVR' });

    // Export backup ZIP
    const expRes = await httpRequest(baseUrl, '/api/backup/export?includeSnapshots=false', {
      headers: { Cookie: adminCookie },
    });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.body[0], 0x50); // 'P'
    assert.equal(expRes.body[1], 0x4b); // 'K'
    assert.ok(expRes.body.length > 500, 'Exported backup ZIP must be non-trivial');

    // Corrupt / invalid ZIP must return 400 and leave current DB intact
    const badImp = await httpRequest(baseUrl, '/api/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: adminCookie },
      body: Buffer.from('not-a-valid-zip-file-at-all-1234567890'),
    });
    assert.equal(badImp.status, 400);

    // Mutate current state (delete camera & overwrite setting), then restore from ZIP
    deleteCamera(backupCam.id);
    setSettings({ nvr_name: 'Temporary Overwritten Name' });
    assert.equal(getCameraById(backupCam.id), null);

    const impRes = await httpRequest(baseUrl, '/api/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Cookie: adminCookie },
      body: expRes.body,
    });
    assert.equal(impRes.status, 200);
    assert.equal(impRes.json.ok, true);
    assert.equal(impRes.json.restored.hasKey, true);

    const restoredCam = getCameraById(backupCam.id);
    assert.ok(restoredCam, 'Restored camera must exist again');
    assert.equal(restoredCam.name, 'Cam Backup Roundtrip');
    assert.equal(restoredCam.password, 'backupPassword@99');
    assert.equal(restoredCam.ai_mode, 'person');
    assert.equal(getSetting('nvr_name'), 'NetVigia Backup Test NVR');

    deleteCamera(backupCam.id);
  });

  await t.test('10. DHCP IP auto-rediscovery matches by URN/MAC without swapping cameras and preserves credentials', () => {
    const {
      extractMacFromUrn,
      matchCameraToDiscoveredDevice,
    } = require('../src/cameraDiscovery');
    const { rewriteRtspUrlHost } = require('../src/utils');

    assert.equal(extractMacFromUrn('urn:uuid:2419d68a-2dd2-21b2-a205-AABBCC000002'), 'aabbcc000002');
    assert.equal(
      rewriteRtspUrlHost('rtsp://admin:exemplo123@@@192.168.0.13:554/onvif1', '192.168.0.3'),
      'rtsp://admin:exemplo123%40%40@192.168.0.3:554/onvif1'
    );
    assert.equal(
      rewriteRtspUrlHost('rtsp://admin:exemplo123%40%40@192.168.0.13:554/onvif1', '192.168.0.3'),
      'rtsp://admin:exemplo123%40%40@192.168.0.3:554/onvif1'
    );

    const cam1 = createCamera({
      channel_number: 7,
      name: 'Cam DHCP 1',
      ip: '192.168.0.13',
      rtsp_main: 'rtsp://admin:exemplo123%40%40@192.168.0.13:554/onvif1',
      device_urn: 'urn:uuid:2419d68a-2dd2-21b2-a205-AABBCC000002',
      mac_address: 'AA:BB:CC:00:00:02',
      enabled: false,
    });
    const cam2 = createCamera({
      channel_number: 8,
      name: 'Cam DHCP 2',
      ip: '192.168.0.12',
      rtsp_main: 'rtsp://admin:exemplo123%40%40@192.168.0.12:554/onvif1',
      device_urn: 'urn:uuid:2419d68a-2dd2-21b2-a205-AABBCC000001',
      mac_address: 'aa-bb-cc-00-00-01',
      enabled: false,
    });

    assert.equal(cam1.mac_address, 'aabbcc000002');
    assert.equal(cam2.mac_address, 'aabbcc000001');

    const discovered = [
      { ip: '192.168.0.3', urn: 'urn:uuid:2419d68a-2dd2-21b2-a205-AABBCC000002', mac: 'aabbcc000002' },
      { ip: '192.168.0.2', urn: 'urn:uuid:2419d68a-2dd2-21b2-a205-AABBCC000001', mac: 'aabbcc000001' },
    ];
    const match1 = matchCameraToDiscoveredDevice(cam1, [cam1, cam2], discovered);
    const match2 = matchCameraToDiscoveredDevice(cam2, [cam1, cam2], discovered);
    assert.equal(match1 && match1.ip, '192.168.0.3');
    assert.equal(match2 && match2.ip, '192.168.0.2');

    deleteCamera(cam1.id);
    deleteCamera(cam2.id);
  });

  await t.test('11. Scheduled automatic recording switches between daytime motion and overnight continuous', async () => {
    const ffmpegMgr = require('../src/ffmpegManager');
    const at = (hh, mm) => new Date(2026, 11, 18, hh, mm, 0, 0);

    // Default overnight window 18:00 -> 06:00
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(null, at(17, 59)), 'motion');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(null, at(18, 0)), 'continuous');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(null, at(23, 45)), 'continuous');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(null, at(5, 59)), 'continuous');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(null, at(6, 0)), 'motion');

    // Custom same-day continuous window 08:00 -> 17:00
    const daySched = { continuousStart: '08:00', continuousEnd: '17:00' };
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(daySched, at(7, 59)), 'motion');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(daySched, at(12, 0)), 'continuous');
    assert.equal(ffmpegMgr.resolveScheduledRecordMode(daySched, at(17, 0)), 'motion');

    // Create camera via API with record_mode = 'schedule'
    const createRes = await httpRequest(baseUrl, '/api/cameras', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        channel_number: 7,
        name: 'Cam Schedule Test',
        rtsp_main: 'rtsp://127.0.0.1:19999/sched',
        enabled: false,
        record_mode: 'schedule',
        record_schedule: { continuousStart: '19:30', continuousEnd: '05:45' },
        ai_mode: 'all',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = createRes.json.camera;
    assert.equal(created.record_mode, 'schedule');
    assert.equal(created.record_enabled, true);
    assert.deepEqual(JSON.parse(created.record_schedule), {
      continuousStart: '19:30',
      continuousEnd: '05:45',
    });

    const dbCam = getCameraById(created.id);
    assert.equal(ffmpegMgr._getEffectiveRecordMode(dbCam, at(19, 29)), 'motion');
    assert.equal(ffmpegMgr._getEffectiveRecordMode(dbCam, at(19, 30)), 'continuous');
    assert.equal(ffmpegMgr._getEffectiveRecordMode(dbCam, at(5, 44)), 'continuous');
    assert.equal(ffmpegMgr._getEffectiveRecordMode(dbCam, at(5, 45)), 'motion');

    deleteCamera(created.id);
  });
});
