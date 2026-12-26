const fs = require('fs');
const path = require('path');
const { getDb, getSetting, listCameras, getCameraById } = require('./db');
const { ensureDir, formatFileTimestamp } = require('./utils');

class SnapshotManager {
  constructor() {
    this.timer = null;
    this.lastCaptureAt = new Map();
    this.ffmpegManagerRef = null;
  }

  start(ffmpegManager) {
    this.ffmpegManagerRef = ffmpegManager;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.runScheduled(), 15000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getSnapshotsBaseDir() {
    return ensureDir(getSetting('snapshots_dir'));
  }

  async captureAndSave(cameraId, triggerType = 'manual', jpgBufferOverride = null) {
    const cam = getCameraById(cameraId);
    if (!cam) throw new Error('Câmera não encontrada.');
    if (!this.ffmpegManagerRef && !jpgBufferOverride) {
      throw new Error('Gerenciador de vídeo indisponível.');
    }

    const jpgBuffer = jpgBufferOverride || (await this.ffmpegManagerRef.captureSnapshot(cam.id));
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateFolder = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const chFolder = `CH${pad(cam.channel_number)}`;
    const dir = ensureDir(path.join(this.getSnapshotsBaseDir(), chFolder, dateFolder));
    const fileName = `${chFolder}_${formatFileTimestamp(now)}_${triggerType}.jpg`;
    const fullPath = path.join(dir, fileName);

    fs.writeFileSync(fullPath, jpgBuffer);

    const info = getDb()
      .prepare(`
        INSERT INTO snapshots (camera_id, file_path, file_name, trigger_type, size_bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(cam.id, fullPath, fileName, triggerType, jpgBuffer.length, now.getTime());

    return this.getById(info.lastInsertRowid);
  }

  async runScheduled() {
    if (!this.ffmpegManagerRef) return;
    const now = Date.now();
    for (const cam of listCameras()) {
      const intervalSec = Number(cam.snapshot_interval_sec || 0);
      if (!cam.enabled || intervalSec <= 0 || cam.status !== 'online') continue;
      const lastAt = this.lastCaptureAt.get(cam.id) || 0;
      if (now - lastAt >= intervalSec * 1000) {
        this.lastCaptureAt.set(cam.id, now);
        this.captureAndSave(cam.id, 'auto').catch(() => {});
      }
    }
  }

  list({ cameraId, date, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (cameraId) {
      clauses.push('s.camera_id = ?');
      params.push(Number(cameraId));
    }
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [y, m, d] = date.split('-').map(Number);
      const startMs = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
      const endMs = new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
      clauses.push('s.created_at >= ? AND s.created_at <= ?');
      params.push(startMs, endMs);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(300, Math.max(1, Number(limit) || 100)));

    return getDb()
      .prepare(
        `SELECT s.id, s.camera_id, s.file_name, s.trigger_type, s.size_bytes, s.created_at,
                c.name AS camera_name, c.channel_number
         FROM snapshots s
         LEFT JOIN cameras c ON c.id = s.camera_id
         ${where}
         ORDER BY s.created_at DESC
         LIMIT ?`
      )
      .all(...params);
  }

  getById(id) {
    return getDb()
      .prepare(
        `SELECT s.*, c.name AS camera_name, c.channel_number
         FROM snapshots s
         LEFT JOIN cameras c ON c.id = s.camera_id
         WHERE s.id = ?`
      )
      .get(Number(id));
  }

  deleteById(id) {
    const snap = this.getById(id);
    if (!snap) return false;
    try {
      if (fs.existsSync(snap.file_path)) fs.unlinkSync(snap.file_path);
    } catch {
      // ignore
    }
    const info = getDb().prepare('DELETE FROM snapshots WHERE id = ?').run(snap.id);
    return info.changes > 0;
  }

  cleanupExpired(retentionDays) {
    const cutoff = Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
    const rows = getDb().prepare('SELECT id, file_path FROM snapshots WHERE created_at < ?').all(cutoff);
    let removed = 0;
    const del = getDb().prepare('DELETE FROM snapshots WHERE id = ?');
    for (const r of rows) {
      try {
        if (fs.existsSync(r.file_path)) fs.unlinkSync(r.file_path);
      } catch {}
      del.run(r.id);
      removed += 1;
    }
    // Remove orphan DB records
    const all = getDb().prepare('SELECT id, file_path FROM snapshots').all();
    for (const r of all) {
      if (!fs.existsSync(r.file_path)) {
        del.run(r.id);
      }
    }
    return removed;
  }
}

module.exports = new SnapshotManager();
