const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netvigia-rules-'));
process.env.NVR_DATA_DIR = tmp;
process.env.NVR_DB_PATH = path.join(tmp, 'rules.db');
process.env.DISABLE_MEDIAMTX = '1';

const { AiTracker, parseRules } = require('../src/aiTracker');
const { getDb, createCamera, updateCamera, getCameraById, closeDb } = require('../src/db');
const aiAnalyzer = require('../src/aiAnalyzer');
const notifier = require('../src/notifier');
const ffmpegManager = require('../src/ffmpegManager');
const { createApp } = require('../server');

const person = (x, footY = 0.8) => ({ kind: 'person', label: 'Pessoa', score: 0.8, box: { x: x - 0.03, y: footY - 0.25, w: 0.06, h: 0.25 } });
const line = parseRules({ lines: [{ a: { x: 0.5, y: 0.5 }, b: { x: 0.5, y: 1 } }] });

function walk(xs, rules, footY) {
  const tr = new AiTracker();
  let t = 1000;
  const events = [];
  for (const x of xs) {
    events.push(...tr.evaluateRules(tr.update([person(x, footY)], (t += 700)), rules));
  }
  return { events, tr };
}

test('Rastreador, linha virtual e áreas', async (t) => {
  await t.test('Cruzar a linha gera um único alerta, nos dois sentidos', () => {
    assert.equal(walk([0.3, 0.38, 0.46, 0.54, 0.62], line).events.length, 1);
    assert.equal(walk([0.7, 0.62, 0.54, 0.46, 0.38], line).events.length, 1);
  });
  await t.test('Não alerta quem passa longe, fora do comprimento da linha ou fica parado em cima', () => {
    assert.equal(walk([0.1, 0.15, 0.2, 0.25], line).events.length, 0);
    assert.equal(walk([0.3, 0.4, 0.55, 0.65], line, 0.4).events.length, 0);
    assert.equal(walk([0.495, 0.503, 0.498, 0.504, 0.497], line).events.length, 0);
  });
  await t.test('Área: alerta ao entrar (confirmado em 2 imagens), não enquanto fica dentro', () => {
    const area = parseRules({ areas: [{ points: [{ x: 0.5, y: 0.6 }, { x: 0.9, y: 0.6 }, { x: 0.9, y: 1 }, { x: 0.5, y: 1 }] }] });
    const { events } = walk([0.35, 0.45, 0.55, 0.6, 0.65, 0.65, 0.65], area);
    assert.deepEqual(events.map((e) => e.type), ['area']);
    assert.equal(walk([0.6], area).events.length, 0);
  });
  await t.test('Duas pessoas mantêm trilhas separadas e imagem antiga é descartada', () => {
    const tr = new AiTracker();
    const first = tr.update([person(0.2), person(0.8)], 1000).map((x) => x.id);
    const second = tr.update([person(0.78), person(0.23)], 1700);
    assert.deepEqual(second.map((x) => x.id).sort(), first.sort());
    assert.equal(tr.update([person(0.5)], 1500), null);
  });
  await t.test('Regras inválidas são recusadas', () => {
    for (const bad of ['', '{', '[]', { lines: [{ a: { x: 0.1, y: 0.1 }, b: { x: 0.1, y: 0.1 } }] }, { areas: [{ points: [{ x: 0, y: 0 }] }] }, { lines: [{ a: { x: 'x' } }, null] }]) {
      assert.equal(parseRules(bad), null);
    }
  });
});

test('Alertas da câmera e troca obrigatória da senha', async (t) => {
  getDb();
  const sent = [];
  const orig = { notify: notifier.notify, rgb: aiAnalyzer.analyzeRgb640, img: aiAnalyzer.analyzeImage, snap: ffmpegManager.captureSnapshot };
  notifier.notify = async (a) => { sent.push(a.eventType); return a; };
  ffmpegManager.captureSnapshot = async () => Buffer.from([0xff, 0xd8]);
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.close();
    Object.assign(notifier, { notify: orig.notify });
    Object.assign(aiAnalyzer, { analyzeRgb640: orig.rgb, analyzeImage: orig.img });
    ffmpegManager.captureSnapshot = orig.snap;
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const base = { ok: true, elapsedMs: 1, frameSize: { width: 2304, height: 1296 }, hasAnimal: false, animals: [], faces: [], summary: '' };
  const cam = createCamera({ channel_number: 1, name: 'T', rtsp_main: 'rtsp://127.0.0.1:1/x', enabled: false, record_mode: 'motion', ai_mode: 'all' });
  let clock = Date.now();
  const run = async (state, persons, vehicles = []) => {
    aiAnalyzer.analyzeRgb640 = async () => ({
      ...base, persons, vehicles, hasPerson: persons.length > 0, hasVehicle: vehicles.length > 0,
    });
    state.latestAiRgb640 = Buffer.alloc(1);
    state.latestAiRgbAt = clock += 1;
    if (state.aiTracker) state.aiTracker.lastAt -= 700; // simula 0,7 s entre as imagens
    if (state.aiTracker) state.aiTracker.tracks.forEach((x) => { x.at -= 700; });
    await ffmpegManager._evaluateMotionWithAi(getCameraById(cam.id), state, 4, 30);
    await new Promise((r) => setTimeout(r, 10));
  };
  const newState = () => ({ cameraId: cam.id, mainProc: null, lastMotionAt: 0 });
  const p = (x) => ({ label: 'person', score: 0.8, normBox: person(x).box });

  await t.test('Sem linha desenhada, alerta como antes', async () => {
    sent.length = 0;
    await run(newState(), [p(0.2)]);
    assert.deepEqual(sent, ['person_detected']);
  });

  await t.test('Com linha: silêncio para quem só passa, alerta para quem cruza, gravação igual', async () => {
    updateCamera(cam.id, { ai_rules: { lines: [{ a: { x: 0.5, y: 0.5 }, b: { x: 0.5, y: 1 } }] } });
    sent.length = 0;
    const st = newState();
    for (const x of [0.2, 0.27, 0.34, 0.41]) await run(st, [p(x)]);
    assert.deepEqual(sent, []);
    assert.equal(st.motionDetected, true, 'a gravação por movimento continua sendo acionada');
    for (const x of [0.48, 0.55, 0.62]) await run(st, [p(x)]);
    assert.deepEqual(sent, ['line_crossed']);
    updateCamera(cam.id, { name: 'T2' });
    assert.ok(getCameraById(cam.id).ai_rules, 'editar outro campo não apaga a linha');
    updateCamera(cam.id, { ai_rules: '' });
    assert.equal(getCameraById(cam.id).ai_rules, '');
  });

  await t.test('Bicicleta duvidosa grava, mas não aparece nem alerta', async () => {
    sent.length = 0;
    const st = newState();
    await run(st, [], [{ label: 'bicycle', score: 0.27, normBox: person(0.5).box }]);
    assert.deepEqual(st.aiDetections, []);
    assert.deepEqual(sent, []);
    assert.equal(st.motionDetected, true);
    await run(newState(), [], [{ label: 'bicycle', score: 0.7, normBox: person(0.5).box }]);
    assert.deepEqual(sent, ['vehicle_detected']);
  });

  await t.test('Rosto pequeno não vira "Não autorizado"; rosto nítido vira', () => {
    const eval1 = (faceW) => {
      sent.length = 0;
      const state = { ...newState(), aiTracker: new AiTracker() };
      const now = Date.now();
      state.aiSeenIds = state.aiTracker.update([person(0.5)], now).map((x) => x.id);
      const box = person(0.5).box;
      ffmpegManager._applyFaces({
        freshCam: getCameraById(cam.id), state, tracker: state.aiTracker, rules: null, chLabel: 'CH01',
        notify: (type) => sent.push(type),
      }, {
        ...base,
        persons: [{ normBox: box }],
        faces: [{ authorized: false, similarity: 0.1, normBox: { x: 0.5 - faceW / 2, y: box.y + 0.01, w: faceW, h: 0.03 } }],
      }, now, null);
      return state.aiDetections[0].label;
    };
    assert.equal(eval1(25 / 2304), 'Pessoa');
    assert.deepEqual(sent, []);
    assert.equal(eval1(80 / 2304), 'Não autorizado');
    assert.deepEqual(sent, ['face_unauthorized']);
  });

  await t.test('Senha de fábrica só permite trocar a senha', async () => {
    const url = `http://127.0.0.1:${server.address().port}`;
    const post = (p2, body, cookie) => fetch(url + p2, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    });
    const login = await post('/api/auth/login', { username: 'admin', password: 'admin' });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const get = (p2) => fetch(url + p2, { headers: { cookie }, redirect: 'manual' });
    assert.equal((await get('/api/cameras')).status, 403);
    assert.equal((await get('/')).headers.get('location'), '/login.html');
    assert.equal((await get('/login.html')).status, 200, 'não pode entrar em redirecionamento infinito');
    assert.equal((await post('/api/auth/change-password', { currentPassword: 'admin', newPassword: 'adminx' }, cookie)).status, 200);
    assert.equal((await get('/api/cameras')).status, 200);
    assert.equal((await get('/')).status, 200);
  });
});
