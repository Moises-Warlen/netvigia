const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

// Use isolated temp DB and folders so tests don't touch production nvr.db
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meu-nvr-test-'));
process.env.NVR_DB_PATH = path.join(tmpRoot, 'test-nvr.db');

const { getDb, setSettings, createCamera, listCameras, deleteCamera, closeDb } = require('../src/db');
const { createApp } = require('../server');
const { probeRtspStream, shouldRetryAlternativeRtspTransport } = require('../src/cameraDiscovery');
const ffmpegManager = require('../src/ffmpegManager');
const retentionWorker = require('../src/retentionWorker');
const { exportClip } = require('../src/clipExporter');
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
    if (options.body) {
      req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

test('NVR end-to-end backend, auth, rate limit, FFmpeg, clip export & retention', async (t) => {
  const testRecDir = ensureDir(path.join(tmpRoot, 'recordings'));
  const testHlsDir = ensureDir(path.join(tmpRoot, 'hls'));

  getDb();
  setSettings({
    recordings_dir: testRecDir,
    hls_dir: testHlsDir,
    retention_days: '10',
    min_free_disk_gb: '1',
    segment_seconds: '30',
  });

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await ffmpegManager.stop();
    retentionWorker.stop();
    await new Promise((resolve) => server.close(resolve));
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Auth protection check
  await t.test('Unauthenticated requests are blocked', async () => {
    const pageRes = await httpRequest(baseUrl, '/');
    assert.equal(pageRes.status, 302);
    assert.equal(pageRes.headers.location, '/login.html');

    const apiRes = await httpRequest(baseUrl, '/api/cameras');
    assert.equal(apiRes.status, 401);

    const hlsRes = await httpRequest(baseUrl, '/hls/1/main/index.m3u8');
    assert.equal(hlsRes.status, 401);
  });

  // 2. Login + cookie security attributes + password change + rate limit
  let sessionCookie = '';
  await t.test('Login sets HttpOnly SameSite=Lax cookie and enforces rate limit', async () => {
    // Valid login first
    const loginRes = await httpRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { username: 'admin', password: 'admin' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.ok, true);
    assert.equal(loginRes.json.user.mustChangePassword, true);

    const setCookie = loginRes.headers['set-cookie'][0];
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    sessionCookie = setCookie.split(';')[0];

    // Change password
    const chgRes = await httpRequest(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
      },
      body: {
        currentPassword: 'admin',
        newPassword: 'SenhaForte123',
        newUsername: 'admin',
      },
    });
    assert.equal(chgRes.status, 200);

    // Trigger rate limit (5 failed attempts -> 6th returns 429)
    for (let i = 0; i < 5; i++) {
      const bad = await httpRequest(baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { username: 'admin', password: 'wrong' },
      });
      assert.equal(bad.status, 401);
    }
    const blocked = await httpRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { username: 'admin', password: 'wrong' },
    });
    assert.equal(blocked.status, 429);
  });

  // 3. Enforce max 8 cameras
  await t.test('Supports up to 8 cameras and rejects the 9th', async () => {
    for (let i = 1; i <= 8; i++) {
      const res = await httpRequest(baseUrl, '/api/cameras', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: {
          channel_number: i,
          name: `Cam ${i}`,
          rtsp_main: `rtsp://127.0.0.1:554/stream${i}`,
          enabled: false,
        },
      });
      assert.equal(res.status, 201);
    }
    assert.equal(listCameras().length, 8);

    const ninth = await httpRequest(baseUrl, '/api/cameras', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
      },
      body: {
        name: 'Cam 9',
        rtsp_main: 'rtsp://127.0.0.1:554/stream9',
        enabled: false,
      },
    });
    assert.equal(ninth.status, 400);

    // Clean up dummy cameras
    for (const c of listCameras()) {
      deleteCamera(c.id);
    }
  });

  // 4. Real FFmpeg probe, live HLS + recording, snapshot, clip export, and retention
  await t.test('FFmpeg worker generates HLS + MP4, exports clipped MP4, and retention cleans expired files', async () => {
    const ffmpegBin = resolveBinary('ffmpeg');
    const sampleInput = path.join(tmpRoot, 'sample_input.mp4');

    // Generate a 5-second synthetic H.264 + AAC test video
    execFileSync(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=5:size=640x360:rate=15',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15',
        '-c:a', 'aac',
        sampleInput,
      ],
      { timeout: 15000, windowsHide: true }
    );

    const probe = await probeRtspStream(sampleInput);
    assert.equal(probe.ok, true);
    assert.equal(probe.video.codec, 'h264');
    assert.equal(probe.video.width, 640);
    assert.equal(probe.video.height, 360);

    const cam = createCamera({
      channel_number: 1,
      name: 'Teste Local',
      brand: 'custom',
      rtsp_main: sampleInput,
      enabled: true,
      record_enabled: true,
      audio_enabled: true,
    });

    ffmpegManager.startCamera(cam.id);

    // Wait up to 8s for HLS playlist & MP4 recording to appear
    const m3u8Path = path.join(testHlsDir, `cam_${cam.id}`, 'main', 'index.m3u8');
    let hlsReady = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 400));
      if (fs.existsSync(m3u8Path)) {
        hlsReady = true;
        break;
      }
    }
    assert.equal(hlsReady, true, 'HLS index.m3u8 should be generated by FFmpeg worker');

    // Verify protected HLS endpoint returns 200 with session cookie
    const hlsRes = await httpRequest(baseUrl, `/hls/${cam.id}/main/index.m3u8`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(hlsRes.status, 200);
    assert.match(hlsRes.body.toString('utf8'), /#EXTM3U/);

    // Verify snapshot JPEG capture
    const snapRes = await httpRequest(baseUrl, `/api/cameras/${cam.id}/snapshot`, {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers['content-type'], 'image/jpeg');
    assert.equal(snapRes.body[0], 0xff);
    assert.equal(snapRes.body[1], 0xd8);

    // Stop camera gracefully so MP4 segment finalizes cleanly
    await ffmpegManager.stopCamera(cam.id);
    // Give async ffprobe finalization a moment
    await new Promise((r) => setTimeout(r, 800));
    ffmpegManager.scanActiveSegments();
    await new Promise((r) => setTimeout(r, 800));

    const recs = getDb()
      .prepare("SELECT * FROM recordings WHERE camera_id = ? AND status = 'complete'")
      .all(cam.id);
    assert.ok(recs.length >= 1, 'At least one finalized MP4 recording should exist');

    // Export a 2-second clip from that recording
    const rec = recs[0];
    const exported = await exportClip({
      cameraId: cam.id,
      startMs: rec.start_time,
      endMs: rec.start_time + 2000,
    });
    assert.equal(fs.existsSync(exported.outputPath), true);
    assert.ok(fs.statSync(exported.outputPath).size > 1000);
    exported.cleanup();

    // Test retention cleanup by backdating recording by 15 days
    const oldTime = Date.now() - 15 * 24 * 60 * 60 * 1000;
    getDb()
      .prepare('UPDATE recordings SET start_time = ?, end_time = ? WHERE id = ?')
      .run(oldTime, oldTime + 5000, rec.id);

    const retStats = await retentionWorker.runOnce();
    assert.ok(retStats.deletedByAge >= 1, 'Expired recording should be deleted by retention worker');
    assert.equal(fs.existsSync(rec.file_path), false);

    deleteCamera(cam.id);
  });

  // 5. Real Pixel-Diff Motion Detection Test (Static vs Moving Video)
  await t.test('Motion mode ignores static video and records real MP4 when motion occurs', async () => {
    const ffmpegBin = resolveBinary('ffmpeg');

    // 5a. Static black video (no motion -> 0 recordings)
    const staticInput = path.join(tmpRoot, 'static_input.mp4');
    execFileSync(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=15:d=4',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15',
        staticInput,
      ],
      { timeout: 15000, windowsHide: true }
    );

    const camStatic = createCamera({
      channel_number: 2,
      name: 'Teste Estatico',
      brand: 'custom',
      rtsp_main: staticInput,
      enabled: true,
      record_mode: 'motion',
      motion_sensitivity: 60,
      motion_post_seconds: 5,
      audio_enabled: false,
    });
    ffmpegManager.startCamera(camStatic.id);
    await new Promise((r) => setTimeout(r, 4500));
    await ffmpegManager.stopCamera(camStatic.id);

    const staticRecs = getDb().prepare('SELECT * FROM recordings WHERE camera_id = ?').all(camStatic.id);
    assert.equal(staticRecs.length, 0, 'Static video must produce 0 motion recordings');
    deleteCamera(camStatic.id);

    // 5b. Static 2s + Moving testsrc 4s (triggers real motion -> real MP4 clip saved)
    const movingInput = path.join(tmpRoot, 'moving_input.mp4');
    execFileSync(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=15:d=2',
        '-f', 'lavfi', '-i', 'testsrc=duration=5:size=640x360:rate=15',
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
        '-map', '[v]',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15',
        movingInput,
      ],
      { timeout: 20000, windowsHide: true }
    );

    const camMotion = createCamera({
      channel_number: 3,
      name: 'Teste Movimento',
      brand: 'custom',
      rtsp_main: movingInput,
      enabled: true,
      record_mode: 'motion',
      motion_sensitivity: 70,
      motion_post_seconds: 5,
      audio_enabled: false,
    });

    ffmpegManager.startCamera(camMotion.id);
    // Wait up to 9s for motion capture to start and flush
    let motionTriggered = false;
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const rt = ffmpegManager.getRuntimeStatuses()[camMotion.id];
      if (rt && rt.motionDetected) {
        motionTriggered = true;
      }
      if (motionTriggered && i >= 10) break;
    }
    assert.equal(motionTriggered, true, 'Real motion should be detected on moving frames');

    await ffmpegManager.stopCamera(camMotion.id);
    await new Promise((r) => setTimeout(r, 800));

    const motionRecs = getDb()
      .prepare("SELECT * FROM recordings WHERE camera_id = ? AND trigger_type = 'motion' AND status = 'complete'")
      .all(camMotion.id);
    assert.ok(motionRecs.length >= 1, 'Motion capture should create at least 1 finalized MP4 recording');
    assert.equal(fs.existsSync(motionRecs[0].file_path), true);
    assert.ok(motionRecs[0].size_bytes > 2000);

    const evRes = await httpRequest(baseUrl, '/api/events', {
      headers: { Cookie: sessionCookie },
    });
    assert.equal(evRes.status, 200);
    assert.ok(evRes.json.events.some((e) => e.event_type === 'motion' && e.camera_id === camMotion.id));
  });

  await t.test('RTSP transport fallback retries on transport/invalid-data errors but not on 401/404', () => {
    assert.equal(shouldRetryAlternativeRtspTransport('[rtsp @ 0x1] Nonmatching transport in server reply'), true);
    assert.equal(shouldRetryAlternativeRtspTransport('rtsp://admin:pass@192.168.0.13:554/onvif1: Invalid data found when processing input'), true);
    assert.equal(shouldRetryAlternativeRtspTransport('Error number -138 occurred'), true);
    assert.equal(shouldRetryAlternativeRtspTransport('Server returned 401 Unauthorized (authorization failed)'), false);
    assert.equal(shouldRetryAlternativeRtspTransport('Server returned 404 Not Found'), false);
  });
});
