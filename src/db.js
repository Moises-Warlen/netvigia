const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { ROOT_DIR, DATA_DIR, ensureDir } = require('./utils');
const { encryptSecret, decryptSecret, isEncrypted, resetCachedKey } = require('./cryptoUtils');
const { parseRules } = require('./aiTracker');

const DB_PATH = process.env.NVR_DB_PATH || path.join(DATA_DIR, 'nvr.db');

const SECRET_SETTINGS_KEYS = new Set([
  'session_secret',
  'tunnel_token',
  'telegram_bot_token',
  'smtp_pass',
  'ice_turn_pass',
]);

const ROLE_DEFAULT_PERMISSIONS = {
  admin: [
    'view_live',
    'view_playback',
    'export_clips',
    'manage_cameras',
    'manage_settings',
    'manage_users',
    'control_ptz',
    'manage_snapshots',
  ],
  operator: [
    'view_live',
    'view_playback',
    'export_clips',
    'control_ptz',
    'manage_snapshots',
  ],
  viewer: [
    'view_live',
    'view_playback',
  ],
};

let db = null;
let walCheckpointTimer = null;

function getDb() {
  if (db) return db;

  const activeDbPath = process.env.NVR_DB_PATH || path.join(DATA_DIR, 'nvr.db');
  ensureDir(path.dirname(activeDbPath));
  db = new Database(activeDbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  initSchema(db);
  seedDefaults(db);

  if (!walCheckpointTimer) {
    walCheckpointTimer = setInterval(() => {
      try {
        if (db) db.pragma('wal_checkpoint(PASSIVE)');
      } catch {
        // Ignore checkpoint error during shutdown
      }
    }, 10 * 60 * 1000);
    if (walCheckpointTimer.unref) walCheckpointTimer.unref();
  }

  return db;
}

function initSchema(conn) {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      permissions_json TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expired ON sessions(expired);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cameras (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_number INTEGER UNIQUE NOT NULL CHECK(channel_number >= 1 AND channel_number <= 8),
      name TEXT NOT NULL,
      brand TEXT NOT NULL DEFAULT 'onvif',
      ip TEXT DEFAULT '',
      port INTEGER DEFAULT 554,
      username TEXT DEFAULT '',
      password TEXT DEFAULT '',
      rtsp_main TEXT NOT NULL,
      rtsp_sub TEXT DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      record_enabled INTEGER NOT NULL DEFAULT 1,
      record_mode TEXT NOT NULL DEFAULT 'continuous',
      motion_sensitivity INTEGER NOT NULL DEFAULT 50,
      motion_pre_seconds INTEGER NOT NULL DEFAULT 4,
      motion_post_seconds INTEGER NOT NULL DEFAULT 30,
      motion_roi TEXT DEFAULT '',
      ai_rules TEXT DEFAULT '',
      motion_schedule TEXT DEFAULT '',
      record_schedule TEXT DEFAULT '',
      snapshot_interval_sec INTEGER NOT NULL DEFAULT 0,
      ptz_supported INTEGER DEFAULT NULL,
      hls_transcode INTEGER NOT NULL DEFAULT 0,
      audio_enabled INTEGER NOT NULL DEFAULT 1,
      transport TEXT NOT NULL DEFAULT 'tcp',
      status TEXT NOT NULL DEFAULT 'offline',
      last_error TEXT DEFAULT '',
      last_seen_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id INTEGER NOT NULL,
      file_path TEXT UNIQUE NOT NULL,
      file_name TEXT NOT NULL,
      start_time INTEGER NOT NULL,
      end_time INTEGER DEFAULT NULL,
      duration_sec REAL NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'recording',
      trigger_type TEXT NOT NULL DEFAULT 'continuous',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_recordings_cam_time ON recordings(camera_id, start_time, end_time);
    CREATE INDEX IF NOT EXISTS idx_recordings_start ON recordings(start_time);

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id INTEGER NOT NULL,
      file_path TEXT UNIQUE NOT NULL,
      file_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL DEFAULT 'manual',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_cam_time ON snapshots(camera_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id INTEGER DEFAULT NULL,
      event_type TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (camera_id) REFERENCES cameras(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);

    CREATE TABLE IF NOT EXISTS diagnostics_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cpu_percent REAL NOT NULL DEFAULT 0,
      ram_used_mb REAL NOT NULL DEFAULT 0,
      ram_total_mb REAL NOT NULL DEFAULT 0,
      cameras_online INTEGER NOT NULL DEFAULT 0,
      cameras_total INTEGER NOT NULL DEFAULT 0,
      disk_free_gb REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_diag_created ON diagnostics_history(created_at DESC);

    CREATE TABLE IF NOT EXISTS authorized_faces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role_label TEXT NOT NULL DEFAULT 'Morador / Autorizado',
      embedding_json TEXT NOT NULL,
      samples_json TEXT NOT NULL DEFAULT '[]',
      photo_path TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_authorized_faces_active ON authorized_faces(active);
  `);

  ensureMigrations(conn);
}

function ensureColumn(conn, table, column, definition) {
  const cols = conn.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureMigrations(conn) {
  ensureColumn(conn, 'users', 'role', "TEXT NOT NULL DEFAULT 'admin'");
  ensureColumn(conn, 'users', 'permissions_json', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'users', 'active', 'INTEGER NOT NULL DEFAULT 1');

  ensureColumn(conn, 'cameras', 'record_mode', "TEXT NOT NULL DEFAULT 'continuous'");
  ensureColumn(conn, 'cameras', 'motion_sensitivity', 'INTEGER NOT NULL DEFAULT 50');
  ensureColumn(conn, 'cameras', 'motion_pre_seconds', 'INTEGER NOT NULL DEFAULT 4');
  ensureColumn(conn, 'cameras', 'motion_post_seconds', 'INTEGER NOT NULL DEFAULT 30');
  ensureColumn(conn, 'cameras', 'motion_roi', "TEXT DEFAULT ''");
  ensureColumn(conn, 'cameras', 'ai_rules', "TEXT DEFAULT ''");
  ensureColumn(conn, 'cameras', 'motion_schedule', "TEXT DEFAULT ''");
  ensureColumn(conn, 'cameras', 'record_schedule', "TEXT DEFAULT ''");
  ensureColumn(conn, 'cameras', 'snapshot_interval_sec', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(conn, 'cameras', 'ptz_supported', 'INTEGER DEFAULT NULL');
  ensureColumn(conn, 'cameras', 'hls_transcode', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(conn, 'cameras', 'ai_mode', "TEXT NOT NULL DEFAULT 'off'");
  ensureColumn(conn, 'cameras', 'ai_face_alert_mode', "TEXT NOT NULL DEFAULT 'unknown_face'");
  ensureColumn(conn, 'cameras', 'device_urn', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(conn, 'cameras', 'mac_address', "TEXT NOT NULL DEFAULT ''");

  ensureColumn(conn, 'recordings', 'trigger_type', "TEXT NOT NULL DEFAULT 'continuous'");

  conn.exec("UPDATE cameras SET record_mode = 'off' WHERE record_enabled = 0 AND record_mode = 'continuous'");

  // Encrypt existing plaintext camera secrets & settings transparently
  const cams = conn.prepare('SELECT id, password, rtsp_main, rtsp_sub FROM cameras').all();
  const updCam = conn.prepare('UPDATE cameras SET password = ?, rtsp_main = ?, rtsp_sub = ? WHERE id = ?');
  for (const c of cams) {
    const needEnc =
      (c.password && !isEncrypted(c.password)) ||
      (c.rtsp_main && !isEncrypted(c.rtsp_main)) ||
      (c.rtsp_sub && !isEncrypted(c.rtsp_sub));
    if (needEnc) {
      updCam.run(
        c.password ? encryptSecret(c.password) : '',
        c.rtsp_main ? encryptSecret(c.rtsp_main) : '',
        c.rtsp_sub ? encryptSecret(c.rtsp_sub) : '',
        c.id
      );
    }
  }

  for (const key of SECRET_SETTINGS_KEYS) {
    if (key === 'session_secret') continue;
    const row = conn.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (row && row.value && !isEncrypted(row.value)) {
      conn.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encryptSecret(row.value), key);
    }
  }
}

function seedDefaults(conn) {
  const now = Date.now();

  const userCount = conn.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
  if (userCount === 0) {
    const hash = bcrypt.hashSync('admin', 10);
    conn.prepare(`
      INSERT INTO users (username, password_hash, role, permissions_json, active, must_change_password, created_at, updated_at)
      VALUES (?, ?, 'admin', '', 1, 1, ?, ?)
    `).run('admin', hash, now, now);
  }

  const baseDataDir = process.env.NVR_DATA_DIR ? path.resolve(process.env.NVR_DATA_DIR) : ROOT_DIR;
  const defaultRecordingsDir = path.join(baseDataDir, 'recordings');
  const defaultHlsDir = path.join(baseDataDir, 'hls');
  const defaultSnapshotsDir = path.join(baseDataDir, 'snapshots');
  ensureDir(defaultRecordingsDir);
  ensureDir(defaultHlsDir);
  ensureDir(defaultSnapshotsDir);

  const defaults = {
    nvr_name: 'NetVigia NVR',
    recordings_dir: defaultRecordingsDir,
    hls_dir: defaultHlsDir,
    snapshots_dir: defaultSnapshotsDir,
    retention_days: '10',
    snapshot_retention_days: '10',
    min_free_disk_gb: '15',
    segment_seconds: '300',
    prefer_webrtc: '1',
    webrtc_ultra_low_latency: '0',
    ai_use_substream: '1',
    face_similarity_threshold: '0.42',
    ice_stun_servers: 'stun:stun.l.google.com:19302',
    ice_turn_url: '',
    ice_turn_user: '',
    ice_turn_pass: '',
    notify_sound: '1',
    notify_telegram_enabled: '0',
    telegram_bot_token: '',
    telegram_chat_id: '',
    notify_email_enabled: '0',
    smtp_host: '',
    smtp_port: '587',
    smtp_user: '',
    smtp_pass: '',
    smtp_to: '',
    session_secret: crypto.randomBytes(32).toString('hex'),
  };

  const insertSetting = conn.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  const tx = conn.transaction(() => {
    for (const [key, value] of Object.entries(defaults)) {
      insertSetting.run(key, String(value));
    }
  });
  tx();
}

function getSetting(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  if (SECRET_SETTINGS_KEYS.has(key) && key !== 'session_secret') {
    return decryptSecret(row.value);
  }
  return row.value;
}

function getAllSettings() {
  const rows = getDb().prepare('SELECT key, value FROM settings').all();
  const obj = {};
  for (const r of rows) {
    if (SECRET_SETTINGS_KEYS.has(r.key)) {
      if (r.key !== 'session_secret') {
        obj[`has_${r.key}`] = Boolean(decryptSecret(r.value));
      }
      continue;
    }
    obj[r.key] = r.value;
  }
  return obj;
}

function setSettings(updates) {
  const upsert = getDb().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const tx = getDb().transaction(() => {
    for (const [k, v] of Object.entries(updates)) {
      if (k === 'session_secret') continue;
      let val = String(v ?? '');
      if (SECRET_SETTINGS_KEYS.has(k)) {
        if (val === '__UNCHANGED__') continue;
        val = val ? encryptSecret(val) : '';
      }
      upsert.run(k, val);
    }
  });
  tx();
}

function hydrateCamera(row) {
  if (!row) return null;
  return {
    ...row,
    password: decryptSecret(row.password),
    rtsp_main: decryptSecret(row.rtsp_main),
    rtsp_sub: decryptSecret(row.rtsp_sub),
  };
}

function listCameras() {
  return getDb()
    .prepare('SELECT * FROM cameras ORDER BY channel_number ASC')
    .all()
    .map(hydrateCamera);
}

function getCameraById(id) {
  const row = getDb().prepare('SELECT * FROM cameras WHERE id = ?').get(Number(id));
  return hydrateCamera(row);
}

function getNextAvailableChannel() {
  const used = new Set(
    getDb().prepare('SELECT channel_number FROM cameras').all().map((r) => r.channel_number)
  );
  for (let ch = 1; ch <= 8; ch++) {
    if (!used.has(ch)) return ch;
  }
  return null;
}

function normalizeRecordMode(data, fallbackMode = 'continuous') {
  const validModes = ['continuous', 'motion', 'schedule', 'off'];
  if (data.record_mode !== undefined && validModes.includes(data.record_mode)) {
    return data.record_mode;
  }
  if (data.record_enabled !== undefined) {
    return data.record_enabled
      ? (['motion', 'schedule'].includes(fallbackMode) ? fallbackMode : 'continuous')
      : 'off';
  }
  return fallbackMode;
}

function normalizeJsonField(value, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value === 'string') return value;
  return value ? JSON.stringify(value) : '';
}

function normalizeAiRules(value, fallback = '') {
  if (value === undefined) return fallback;
  const rules = parseRules(value);
  return rules ? JSON.stringify(rules) : '';
}

function normalizeRecordSchedule(value, recordMode, fallback = '') {
  const raw = value !== undefined ? value : fallback;
  let parsed = null;
  try {
    parsed = typeof raw === 'string' ? (raw ? JSON.parse(raw) : null) : raw;
  } catch {
    parsed = null;
  }
  const hhmm = (v, def) => {
    const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return def;
    const h = Math.min(23, Math.max(0, Number(m[1])));
    const min = Math.min(59, Math.max(0, Number(m[2])));
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  };
  if (!parsed && recordMode !== 'schedule') {
    return '';
  }
  return JSON.stringify({
    continuousStart: hhmm(parsed && parsed.continuousStart, '18:00'),
    continuousEnd: hhmm(parsed && parsed.continuousEnd, '06:00'),
  });
}

function createCamera(data) {
  const conn = getDb();
  const count = conn.prepare('SELECT COUNT(*) AS cnt FROM cameras').get().cnt;
  if (count >= 8) {
    throw new Error('Limite máximo de 8 câmeras atingido.');
  }

  let channel = data.channel_number ? Number(data.channel_number) : getNextAvailableChannel();
  if (!channel || channel < 1 || channel > 8) {
    throw new Error('Canal inválido (deve ser entre 1 e 8).');
  }

  const existingCh = conn.prepare('SELECT id FROM cameras WHERE channel_number = ?').get(channel);
  if (existingCh) {
    channel = getNextAvailableChannel();
    if (!channel) throw new Error('Nenhum canal livre disponível (máximo 8).');
  }

  const recordMode = normalizeRecordMode(data, 'continuous');
  const recordEnabled = recordMode !== 'off' ? 1 : 0;
  const sensitivity = Math.min(100, Math.max(5, Math.round(Number(data.motion_sensitivity ?? 50) || 50)));
  const preSeconds = Math.min(10, Math.max(2, Math.round(Number(data.motion_pre_seconds ?? 4) || 4)));
  const postSeconds = Math.min(300, Math.max(5, Math.round(Number(data.motion_post_seconds ?? 30) || 30)));
  const snapInterval = Math.max(0, Math.min(86400, Math.round(Number(data.snapshot_interval_sec ?? 0) || 0)));

  const roiStr = normalizeJsonField(data.motion_roi, '');
  const aiRulesStr = normalizeAiRules(data.ai_rules, '');
  const schedStr = normalizeJsonField(data.motion_schedule, '');
  const recSchedStr = normalizeRecordSchedule(data.record_schedule, recordMode, '');
  const aiMode = ['off', 'person', 'person_face', 'all', 'all_face'].includes(data.ai_mode) ? data.ai_mode : 'off';
  const aiFaceAlertMode = data.ai_face_alert_mode === 'any_unrecognized' ? 'any_unrecognized' : 'unknown_face';
  const deviceUrn = String(data.device_urn || '').trim();
  const macAddress = String(data.mac_address || '').replace(/[^0-9a-f]/gi, '').toLowerCase();

  const now = Date.now();
  const info = conn.prepare(`
    INSERT INTO cameras (
      channel_number, name, brand, ip, port, username, password,
      rtsp_main, rtsp_sub, enabled, record_enabled, record_mode,
      motion_sensitivity, motion_pre_seconds, motion_post_seconds,
      motion_roi, ai_rules, motion_schedule, record_schedule, snapshot_interval_sec,
      hls_transcode, ai_mode, ai_face_alert_mode, device_urn, mac_address, audio_enabled,
      transport, status, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offline', '', ?, ?)
  `).run(
    channel,
    (data.name || `Câmera ${String(channel).padStart(2, '0')}`).trim(),
    data.brand || 'onvif',
    (data.ip || '').trim(),
    Number(data.port || 554),
    data.username || '',
    encryptSecret(data.password || ''),
    encryptSecret(data.rtsp_main.trim()),
    encryptSecret((data.rtsp_sub || '').trim()),
    data.enabled === undefined ? 1 : (data.enabled ? 1 : 0),
    recordEnabled,
    recordMode,
    sensitivity,
    preSeconds,
    postSeconds,
    roiStr,
    aiRulesStr,
    schedStr,
    recSchedStr,
    snapInterval,
    data.hls_transcode ? 1 : 0,
    aiMode,
    aiFaceAlertMode,
    deviceUrn,
    macAddress.length === 12 ? macAddress : '',
    data.audio_enabled === undefined ? 1 : (data.audio_enabled ? 1 : 0),
    data.transport === 'udp' ? 'udp' : 'tcp',
    now,
    now
  );

  return getCameraById(info.lastInsertRowid);
}

function updateCamera(id, data) {
  const existing = getCameraById(id);
  if (!existing) return null;

  const now = Date.now();
  const nextChannel = data.channel_number !== undefined ? Number(data.channel_number) : existing.channel_number;
  if (nextChannel < 1 || nextChannel > 8) {
    throw new Error('Canal deve estar entre 1 e 8.');
  }

  if (nextChannel !== existing.channel_number) {
    const conflict = getDb()
      .prepare('SELECT id FROM cameras WHERE channel_number = ? AND id != ?')
      .get(nextChannel, existing.id);
    if (conflict) {
      throw new Error(`O canal ${nextChannel} já está ocupado por outra câmera.`);
    }
  }

  const recordMode = normalizeRecordMode(data, existing.record_mode || 'continuous');
  const recordEnabled = recordMode !== 'off' ? 1 : 0;
  const sensitivity = data.motion_sensitivity !== undefined
    ? Math.min(100, Math.max(5, Math.round(Number(data.motion_sensitivity) || 50)))
    : (existing.motion_sensitivity || 50);
  const preSeconds = data.motion_pre_seconds !== undefined
    ? Math.min(10, Math.max(2, Math.round(Number(data.motion_pre_seconds) || 4)))
    : (existing.motion_pre_seconds || 4);
  const postSeconds = data.motion_post_seconds !== undefined
    ? Math.min(300, Math.max(5, Math.round(Number(data.motion_post_seconds) || 30)))
    : (existing.motion_post_seconds || 30);
  const snapInterval = data.snapshot_interval_sec !== undefined
    ? Math.max(0, Math.min(86400, Math.round(Number(data.snapshot_interval_sec) || 0)))
    : (existing.snapshot_interval_sec || 0);

  const nextPassword = data.password !== undefined
    ? (data.password === '__UNCHANGED__' ? existing.password : data.password)
    : existing.password;
  const nextRtspMain = data.rtsp_main !== undefined ? String(data.rtsp_main).trim() : existing.rtsp_main;
  const nextRtspSub = data.rtsp_sub !== undefined ? String(data.rtsp_sub).trim() : existing.rtsp_sub;

  const roiStr = normalizeJsonField(data.motion_roi, existing.motion_roi || '');
  const aiRulesStr = normalizeAiRules(data.ai_rules, existing.ai_rules || '');
  const schedStr = normalizeJsonField(data.motion_schedule, existing.motion_schedule || '');
  const recSchedStr = normalizeRecordSchedule(data.record_schedule, recordMode, existing.record_schedule || '');
  const aiMode = data.ai_mode !== undefined
    ? (['off', 'person', 'person_face', 'all', 'all_face'].includes(data.ai_mode) ? data.ai_mode : 'off')
    : (existing.ai_mode || 'off');
  const aiFaceAlertMode = data.ai_face_alert_mode !== undefined
    ? (data.ai_face_alert_mode === 'any_unrecognized' ? 'any_unrecognized' : 'unknown_face')
    : (existing.ai_face_alert_mode || 'unknown_face');
  const deviceUrn = data.device_urn !== undefined
    ? String(data.device_urn || '').trim()
    : (existing.device_urn || '');
  const rawMac = data.mac_address !== undefined
    ? String(data.mac_address || '').replace(/[^0-9a-f]/gi, '').toLowerCase()
    : (existing.mac_address || '');
  const macAddress = rawMac.length === 12 ? rawMac : (existing.mac_address || '');

  getDb().prepare(`
    UPDATE cameras SET
      channel_number = ?,
      name = ?,
      brand = ?,
      ip = ?,
      port = ?,
      username = ?,
      password = ?,
      rtsp_main = ?,
      rtsp_sub = ?,
      enabled = ?,
      record_enabled = ?,
      record_mode = ?,
      motion_sensitivity = ?,
      motion_pre_seconds = ?,
      motion_post_seconds = ?,
      motion_roi = ?,
      ai_rules = ?,
      motion_schedule = ?,
      record_schedule = ?,
      snapshot_interval_sec = ?,
      hls_transcode = ?,
      ai_mode = ?,
      ai_face_alert_mode = ?,
      device_urn = ?,
      mac_address = ?,
      audio_enabled = ?,
      transport = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    nextChannel,
    data.name !== undefined ? String(data.name).trim() : existing.name,
    data.brand !== undefined ? data.brand : existing.brand,
    data.ip !== undefined ? String(data.ip).trim() : existing.ip,
    data.port !== undefined ? Number(data.port) : existing.port,
    data.username !== undefined ? data.username : existing.username,
    encryptSecret(nextPassword),
    encryptSecret(nextRtspMain),
    encryptSecret(nextRtspSub),
    data.enabled !== undefined ? (data.enabled ? 1 : 0) : existing.enabled,
    recordEnabled,
    recordMode,
    sensitivity,
    preSeconds,
    postSeconds,
    roiStr,
    aiRulesStr,
    schedStr,
    recSchedStr,
    snapInterval,
    data.hls_transcode !== undefined ? (data.hls_transcode ? 1 : 0) : (existing.hls_transcode ? 1 : 0),
    aiMode,
    aiFaceAlertMode,
    deviceUrn,
    macAddress,
    data.audio_enabled !== undefined ? (data.audio_enabled ? 1 : 0) : existing.audio_enabled,
    data.transport !== undefined ? (data.transport === 'udp' ? 'udp' : 'tcp') : existing.transport,
    now,
    existing.id
  );

  return getCameraById(existing.id);
}

function updateCameraPtzSupport(id, supported) {
  getDb()
    .prepare('UPDATE cameras SET ptz_supported = ?, updated_at = ? WHERE id = ?')
    .run(supported ? 1 : 0, Date.now(), Number(id));
}

function updateCameraStatus(id, status, lastError = '') {
  const now = Date.now();
  const seenAt = status === 'online' ? now : null;
  if (seenAt) {
    getDb().prepare(`
      UPDATE cameras SET status = ?, last_error = ?, last_seen_at = ?, updated_at = ? WHERE id = ?
    `).run(status, lastError || '', seenAt, now, id);
  } else {
    getDb().prepare(`
      UPDATE cameras SET status = ?, last_error = ?, updated_at = ? WHERE id = ?
    `).run(status, lastError || '', now, id);
  }
}

function deleteCamera(id) {
  const info = getDb().prepare('DELETE FROM cameras WHERE id = ?').run(Number(id));
  return info.changes > 0;
}

// ---------------- Users & RBAC ----------------
function resolveUserPermissions(userRow) {
  if (!userRow) return [];
  if (userRow.permissions_json) {
    try {
      const parsed = JSON.parse(userRow.permissions_json);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall back to role defaults
    }
  }
  return ROLE_DEFAULT_PERMISSIONS[userRow.role] || ROLE_DEFAULT_PERMISSIONS.viewer;
}

function getUserById(id) {
  const u = getDb().prepare('SELECT id, username, role, permissions_json, active, must_change_password, created_at, updated_at FROM users WHERE id = ?').get(Number(id));
  if (!u) return null;
  return { ...u, permissions: resolveUserPermissions(u) };
}

function listUsers() {
  return getDb()
    .prepare('SELECT id, username, role, permissions_json, active, must_change_password, created_at, updated_at FROM users ORDER BY id ASC')
    .all()
    .map((u) => ({ ...u, permissions: resolveUserPermissions(u) }));
}

function createUser({ username, password, role = 'viewer', permissions = null }) {
  const cleanUser = String(username || '').trim();
  if (cleanUser.length < 3) throw new Error('Usuário deve ter ao menos 3 caracteres.');
  if (!password || String(password).length < 6) throw new Error('Senha deve ter ao menos 6 caracteres.');
  if (!ROLE_DEFAULT_PERMISSIONS[role]) throw new Error('Perfil inválido (use admin, operator ou viewer).');

  const now = Date.now();
  const hash = bcrypt.hashSync(String(password), 10);
  const permsJson = Array.isArray(permissions) ? JSON.stringify(permissions) : '';

  const info = getDb()
    .prepare(`
      INSERT INTO users (username, password_hash, role, permissions_json, active, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 0, ?, ?)
    `)
    .run(cleanUser, hash, role, permsJson, now, now);

  return getUserById(info.lastInsertRowid);
}

function updateUser(id, data) {
  const existing = getUserById(id);
  if (!existing) return null;

  const nextRole = data.role && ROLE_DEFAULT_PERMISSIONS[data.role] ? data.role : existing.role;
  const nextActive = data.active !== undefined ? (data.active ? 1 : 0) : existing.active;
  const nextPermsJson = Array.isArray(data.permissions)
    ? JSON.stringify(data.permissions)
    : (data.permissions === null ? '' : existing.permissions_json);

  // Prevent disabling/demoting last active admin
  if ((existing.role === 'admin' && existing.active) && (nextRole !== 'admin' || !nextActive)) {
    const adminCount = getDb().prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND active = 1 AND id != ?").get(existing.id).cnt;
    if (adminCount === 0) {
      throw new Error('Não é possível remover ou desativar o único administrador ativo.');
    }
  }

  const now = Date.now();
  if (data.password && String(data.password).length >= 6) {
    const hash = bcrypt.hashSync(String(data.password), 10);
    getDb()
      .prepare('UPDATE users SET role = ?, permissions_json = ?, active = ?, password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?')
      .run(nextRole, nextPermsJson, nextActive, hash, now, existing.id);
  } else {
    getDb()
      .prepare('UPDATE users SET role = ?, permissions_json = ?, active = ?, updated_at = ? WHERE id = ?')
      .run(nextRole, nextPermsJson, nextActive, now, existing.id);
  }
  return getUserById(existing.id);
}

function deleteUser(id) {
  const existing = getUserById(id);
  if (!existing) return false;
  if (existing.role === 'admin' && existing.active) {
    const adminCount = getDb().prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND active = 1 AND id != ?").get(existing.id).cnt;
    if (adminCount === 0) {
      throw new Error('Não é possível excluir o único administrador ativo.');
    }
  }
  const info = getDb().prepare('DELETE FROM users WHERE id = ?').run(existing.id);
  return info.changes > 0;
}

// ---------------- Events & Diagnostics ----------------
function logEvent(cameraId, eventType, message) {
  try {
    getDb()
      .prepare('INSERT INTO events (camera_id, event_type, message, created_at) VALUES (?, ?, ?, ?)')
      .run(cameraId ? Number(cameraId) : null, String(eventType), String(message), Date.now());
  } catch {
    // ignore event log failure
  }
}

function listEvents(opts = 60) {
  const options = typeof opts === 'number' ? { limit: opts } : (opts || {});
  const limit = Math.min(300, Math.max(1, Number(options.limit) || 60));
  const clauses = [];
  const params = [];

  if (options.cameraId) {
    clauses.push('e.camera_id = ?');
    params.push(Number(options.cameraId));
  }
  if (options.eventType) {
    clauses.push('e.event_type = ?');
    params.push(String(options.eventType));
  }
  if (options.startMs) {
    clauses.push('e.created_at >= ?');
    params.push(Number(options.startMs));
  }
  if (options.endMs) {
    clauses.push('e.created_at <= ?');
    params.push(Number(options.endMs));
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);

  return getDb()
    .prepare(
      `SELECT e.*, c.name AS camera_name, c.channel_number
       FROM events e
       LEFT JOIN cameras c ON c.id = e.camera_id
       ${where}
       ORDER BY e.created_at DESC
       LIMIT ?`
    )
    .all(...params);
}

function recordDiagnosticsSnapshot(sample) {
  try {
    getDb()
      .prepare(`
        INSERT INTO diagnostics_history (cpu_percent, ram_used_mb, ram_total_mb, cameras_online, cameras_total, disk_free_gb, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sample.cpuPercent || 0,
        sample.ramUsedMb || 0,
        sample.ramTotalMb || 0,
        sample.camerasOnline || 0,
        sample.camerasTotal || 0,
        sample.diskFreeGb || 0,
        Date.now()
      );
  } catch {
    // ignore
  }
}

function listDiagnosticsHistory(limit = 60) {
  return getDb()
    .prepare('SELECT * FROM diagnostics_history ORDER BY created_at DESC LIMIT ?')
    .all(Math.min(288, Math.max(1, Number(limit) || 60)));
}

function closeDb() {
  if (walCheckpointTimer) {
    clearInterval(walCheckpointTimer);
    walCheckpointTimer = null;
  }
  if (db) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint errors during close
    }
    db.close();
    db = null;
  }
  resetCachedKey();
}

function getFacesDir() {
  const activeDbPath = process.env.NVR_DB_PATH || path.join(DATA_DIR, 'nvr.db');
  const dir = path.join(path.dirname(activeDbPath), 'faces');
  ensureDir(dir);
  return dir;
}

function safeJsonParse(raw, fallback) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function mapAuthorizedFaceRow(row) {
  if (!row) return null;
  const primary = safeJsonParse(row.embedding_json, []);
  const samples = safeJsonParse(row.samples_json, []);
  const embeddings = [];
  if (Array.isArray(primary) && primary.length > 0) embeddings.push(primary);
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (s && Array.isArray(s.embedding) && s.embedding.length > 0) {
        embeddings.push(s.embedding);
      }
    }
  }
  return {
    id: row.id,
    name: row.name,
    role_label: row.role_label || 'Morador / Autorizado',
    photo_path: row.photo_path || '',
    active: Boolean(row.active),
    notes: row.notes || '',
    sample_count: Math.max(Array.isArray(samples) ? samples.length : 0, Array.isArray(primary) && primary.length ? 1 : 0),
    embeddings,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function listAuthorizedFaces({ activeOnly = false } = {}) {
  const rows = activeOnly
    ? getDb().prepare('SELECT * FROM authorized_faces WHERE active = 1 ORDER BY name ASC, id ASC').all()
    : getDb().prepare('SELECT * FROM authorized_faces ORDER BY id DESC').all();
  return rows.map(mapAuthorizedFaceRow);
}

function getAuthorizedFaceById(id) {
  const row = getDb().prepare('SELECT * FROM authorized_faces WHERE id = ?').get(Number(id));
  return mapAuthorizedFaceRow(row);
}

function createAuthorizedFace({ name, role_label = 'Morador / Autorizado', embedding, photoBuffer = null, notes = '', active = true }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Nome do rosto autorizado é obrigatório.');
  if (!Array.isArray(embedding) || embedding.length < 32) {
    throw new Error('Embedding facial inválido.');
  }

  const now = Date.now();
  let photoPath = '';
  if (photoBuffer && Buffer.isBuffer(photoBuffer)) {
    const fileName = `face_${now}_${crypto.randomBytes(4).toString('hex')}.jpg`;
    photoPath = path.join(getFacesDir(), fileName);
    fs.writeFileSync(photoPath, photoBuffer);
  }

  const samples = [{ embedding, photo_path: photoPath, created_at: now }];
  const info = getDb().prepare(`
    INSERT INTO authorized_faces (name, role_label, embedding_json, samples_json, photo_path, active, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cleanName,
    String(role_label || 'Morador / Autorizado').trim(),
    JSON.stringify(embedding),
    JSON.stringify(samples),
    photoPath,
    active ? 1 : 0,
    String(notes || '').trim(),
    now,
    now
  );

  return getAuthorizedFaceById(info.lastInsertRowid);
}

function addFaceSample(id, { embedding, photoBuffer = null }) {
  const row = getDb().prepare('SELECT * FROM authorized_faces WHERE id = ?').get(Number(id));
  if (!row) return null;
  if (!Array.isArray(embedding) || embedding.length < 32) {
    throw new Error('Embedding facial inválido.');
  }

  const now = Date.now();
  let samples = safeJsonParse(row.samples_json, []);
  if (!Array.isArray(samples)) samples = [];

  let samplePhoto = '';
  if (photoBuffer && Buffer.isBuffer(photoBuffer)) {
    const fileName = `face_${row.id}_${now}_${crypto.randomBytes(3).toString('hex')}.jpg`;
    samplePhoto = path.join(getFacesDir(), fileName);
    fs.writeFileSync(samplePhoto, photoBuffer);
  }

  samples.push({ embedding, photo_path: samplePhoto, created_at: now });
  if (samples.length > 6) {
    const removed = samples.shift();
    if (removed && removed.photo_path && removed.photo_path !== row.photo_path) {
      try { fs.unlinkSync(removed.photo_path); } catch {}
    }
  }

  getDb().prepare(`
    UPDATE authorized_faces SET samples_json = ?, updated_at = ? WHERE id = ?
  `).run(JSON.stringify(samples), now, Number(id));

  return getAuthorizedFaceById(id);
}

function updateAuthorizedFace(id, data) {
  const row = getDb().prepare('SELECT * FROM authorized_faces WHERE id = ?').get(Number(id));
  if (!row) return null;

  const cleanName = data.name !== undefined ? String(data.name || '').trim() : row.name;
  if (!cleanName) throw new Error('Nome do rosto autorizado é obrigatório.');

  const roleLabel = data.role_label !== undefined ? String(data.role_label || '').trim() : row.role_label;
  const active = data.active !== undefined ? (data.active ? 1 : 0) : row.active;
  const notes = data.notes !== undefined ? String(data.notes || '').trim() : row.notes;

  getDb().prepare(`
    UPDATE authorized_faces
    SET name = ?, role_label = ?, active = ?, notes = ?, updated_at = ?
    WHERE id = ?
  `).run(cleanName, roleLabel || 'Morador / Autorizado', active, notes, Date.now(), Number(id));

  return getAuthorizedFaceById(id);
}

function deleteAuthorizedFace(id) {
  const row = getDb().prepare('SELECT * FROM authorized_faces WHERE id = ?').get(Number(id));
  if (!row) return false;

  const samples = safeJsonParse(row.samples_json, []);
  const toDelete = new Set();
  if (row.photo_path) toDelete.add(row.photo_path);
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (s && s.photo_path) toDelete.add(s.photo_path);
    }
  }
  const facesRoot = path.resolve(getFacesDir());
  for (const p of toDelete) {
    try {
      const resolved = path.resolve(p);
      if (resolved.startsWith(facesRoot + path.sep) && fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
      }
    } catch {
      // Ignore cleanup failures
    }
  }

  const info = getDb().prepare('DELETE FROM authorized_faces WHERE id = ?').run(Number(id));
  return info.changes > 0;
}

module.exports = {
  DB_PATH,
  ROLE_DEFAULT_PERMISSIONS,
  getDb,
  getSetting,
  getAllSettings,
  setSettings,
  listCameras,
  getCameraById,
  createCamera,
  updateCamera,
  updateCameraPtzSupport,
  updateCameraStatus,
  deleteCamera,
  resolveUserPermissions,
  getUserById,
  listUsers,
  createUser,
  updateUser,
  deleteUser,
  logEvent,
  listEvents,
  recordDiagnosticsSnapshot,
  listDiagnosticsHistory,
  listAuthorizedFaces,
  getAuthorizedFaceById,
  createAuthorizedFace,
  addFaceSample,
  updateAuthorizedFace,
  deleteAuthorizedFace,
  closeDb,
};
