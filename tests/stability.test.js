const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netvigia-stab-'));
process.env.NVR_DATA_DIR = tmp;
process.env.NVR_DB_PATH = path.join(tmp, 'stab.db');
process.env.DISABLE_MEDIAMTX = '1';
process.env.DISABLE_AI = '1';

const { getDb, setSettings, createCamera, closeDb } = require('../src/db');
const ffmpegManager = require('../src/ffmpegManager');
const retentionWorker = require('../src/retentionWorker');
const { createApp } = require('../server');

test('Estabilidade: HD ausente, playlist parada e limite de login', async (t) => {
  getDb();
  // Um arquivo no lugar da pasta-pai simula o HD de gravação desconectado
  const lost = path.join(tmp, 'hd-desconectado');
  fs.writeFileSync(lost, 'x');
  setSettings({ recordings_dir: path.join(lost, 'rec'), min_free_disk_gb: '1' });
  const cam = createCamera({ channel_number: 1, name: 'T', rtsp_main: 'rtsp://127.0.0.1:1/x', rtsp_sub: 'rtsp://127.0.0.1:1/y', record_mode: 'continuous', record_enabled: true, enabled: false });
  t.after(() => { closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

  await t.test('HD ausente pausa a gravação e preserva o índice', async () => {
    const file = path.join(lost, 'rec', 'CH01', '2026-01-01', 'a.mp4');
    getDb().prepare("INSERT INTO recordings (camera_id, file_path, file_name, start_time, duration_sec, size_bytes, status, created_at) VALUES (?, ?, 'a.mp4', ?, 300, 999999, 'complete', ?)")
      .run(cam.id, file, Date.now() - 1000, Date.now());
    assert.equal(ffmpegManager._getEffectiveRecordMode(cam), 'off');
    assert.doesNotThrow(() => ffmpegManager.scanActiveSegments());
    await retentionWorker.runOnce();
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM recordings').get().n, 1);
    assert.equal(retentionWorker.getDiskStatus().unavailable, true);
  });

  await t.test('Playlist SD parada não é oferecida ao navegador', () => {
    const m3u8 = path.join(ffmpegManager.getCameraHlsDir(cam.id, 'sub'), 'index.m3u8');
    fs.writeFileSync(m3u8, '#EXTM3U');
    assert.equal(ffmpegManager.getRuntimeStatuses()[cam.id].hasSubHls, true);
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(m3u8, old, old);
    assert.equal(ffmpegManager.getRuntimeStatuses()[cam.id].hasSubHls, false);
    assert.match(ffmpegManager.resolveHlsStreamPath(cam.id, 'sub'), /main$/);
  });

  await t.test('IA usa o SD, e volta ao HD quando desligado ou bloqueado', () => {
    const ai = { ...cam, ai_mode: 'all_face' };
    assert.equal(ffmpegManager._shouldAiUseSub(ai), true);
    ffmpegManager._aiSubBlockedUntil.set(cam.id, Date.now() + 60000);
    assert.equal(ffmpegManager._shouldAiUseSub(ai), false);
    ffmpegManager._aiSubBlockedUntil.clear();
    setSettings({ ai_use_substream: '0' });
    assert.equal(ffmpegManager._shouldAiUseSub(ai), false);
    setSettings({ ai_use_substream: '1' });
  });

  await t.test('X-Forwarded-For só é aceito vindo do próprio PC', () => {
    const trust = createApp().get('trust proxy fn');
    assert.equal(trust('127.0.0.1', 0), true);
    assert.equal(trust('192.168.0.50', 0), false);
  });
});
