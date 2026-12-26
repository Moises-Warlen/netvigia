const fs = require('fs');
const path = require('path');
const { getDb, getSetting } = require('./db');
const { getDiskSpace } = require('./utils');
const ffmpegManager = require('./ffmpegManager');
const snapshotManager = require('./snapshotManager');

class RetentionWorker {
  constructor() {
    this.timer = null;
    this.running = false;
    this.lastRunStats = null;
  }

  start() {
    // Initial check 10s after boot, then every 1 hour
    const startupTimer = setTimeout(() => this.runOnce(), 10000);
    if (startupTimer.unref) startupTimer.unref();

    this.timer = setInterval(() => this.runOnce(), 60 * 60 * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce() {
    if (this.running) return this.lastRunStats;
    this.running = true;

    try {
      const db = getDb();
      const recordingsDir = getSetting('recordings_dir');
      const retentionDays = Math.max(1, Number(getSetting('retention_days', '10')) || 10);
      const minFreeGb = Math.max(1, Number(getSetting('min_free_disk_gb', '15')) || 15);
      const minFreeBytes = minFreeGb * (1024 ** 3);
      const targetFreeBytes = (minFreeGb + 1) * (1024 ** 3);

      ffmpegManager.isRecordingsDirUsable();
      if (ffmpegManager.recordingsUnavailable) {
        this.lastRunStats = { ranAt: Date.now(), skipped: 'recordings_dir_unavailable' };
        return this.lastRunStats;
      }

      let deletedByAge = 0;
      let deletedByDisk = 0;
      let freedBytes = 0;
      let cleanedOrphans = 0;

      // 1. Clean orphaned DB entries or tiny corrupt files (< 1024 bytes)
      const allCompleted = db
        .prepare("SELECT id, file_path, size_bytes, status FROM recordings WHERE status != 'recording'")
        .all();
      const deleteById = db.prepare('DELETE FROM recordings WHERE id = ?');
      for (const row of allCompleted) {
        if (!fs.existsSync(row.file_path)) {
          // HD desconectado != arquivo apagado: mantém o índice enquanto a pasta-base não responder
          // (layout: <base>/CHxx/AAAA-MM-DD/arquivo.mp4)
          const baseDir = path.dirname(path.dirname(path.dirname(row.file_path)));
          if (!fs.existsSync(baseDir)) continue;
          deleteById.run(row.id);
          cleanedOrphans += 1;
        } else if (row.status === 'corrupt' || row.size_bytes < 1024) {
          this._removeRecording(row);
          cleanedOrphans += 1;
        }
      }

      // 2. Age-based cleanup (retention_days)
      const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      const expired = db
        .prepare("SELECT id, file_path, size_bytes FROM recordings WHERE start_time < ? AND status != 'recording'")
        .all(cutoffMs);

      for (const rec of expired) {
        const freed = this._removeRecording(rec);
        freedBytes += freed;
        deletedByAge += 1;
      }

      // 3. Disk safety lock & FIFO oldest eviction if free space < minFreeGb
      let diskInfo = getDiskSpace(recordingsDir);
      if (diskInfo.freeBytes < minFreeBytes) {
        const oldestList = db
          .prepare("SELECT id, file_path, size_bytes FROM recordings WHERE status != 'recording' ORDER BY start_time ASC")
          .all();

        for (const rec of oldestList) {
          if (diskInfo.freeBytes >= targetFreeBytes) break;
          const freed = this._removeRecording(rec);
          freedBytes += freed;
          deletedByDisk += 1;
          diskInfo = getDiskSpace(recordingsDir);
        }
      }

      // Re-evaluate lock after cleanup
      diskInfo = getDiskSpace(recordingsDir);
      const diskFullLocked = diskInfo.freeBytes < minFreeBytes;
      ffmpegManager.setDiskFullLock(diskFullLocked);

      // 4. Prune expired snapshots, event logs, and empty YYYY-MM-DD folders
      const snapRetDays = Math.max(1, Number(getSetting('snapshot_retention_days', '10')) || 10);
      try {
        snapshotManager.cleanupExpired(snapRetDays);
      } catch {
        // ignore
      }
      try {
        db.prepare('DELETE FROM events WHERE created_at < ?').run(cutoffMs);
      } catch {
        // ignore if events table not present
      }
      this._pruneEmptyDateDirs(recordingsDir);

      this.lastRunStats = {
        ranAt: Date.now(),
        retentionDays,
        minFreeGb,
        deletedByAge,
        deletedByDisk,
        cleanedOrphans,
        freedBytes,
        diskFullLocked,
        diskInfo,
      };

      if (deletedByAge > 0 || deletedByDisk > 0 || diskFullLocked) {
        console.log(
          `[Retention] Limpeza concluída: idade=${deletedByAge}, disco=${deletedByDisk}, liberado=${(freedBytes / (1024 ** 2)).toFixed(1)}MB, livre=${diskInfo.freeGb}GB, trava=${diskFullLocked}`
        );
      }

      return this.lastRunStats;
    } catch (err) {
      console.error('[Retention] Erro na rotina de retenção:', err.message);
      return { error: err.message };
    } finally {
      this.running = false;
    }
  }

  _removeRecording(rec) {
    let size = rec.size_bytes || 0;
    try {
      if (fs.existsSync(rec.file_path)) {
        const st = fs.statSync(rec.file_path);
        size = st.size || size;
        fs.unlinkSync(rec.file_path);
      }
    } catch (err) {
      // Arquivo em uso/protegido: mantém no índice para tentar de novo, senão ele ocuparia disco para sempre
      console.warn(`[Retention] Falha ao remover arquivo ${rec.file_path}: ${err.message}`);
      return 0;
    }

    try {
      getDb().prepare('DELETE FROM recordings WHERE id = ?').run(rec.id);
    } catch {
      // Ignore DB delete error
    }
    return size;
  }

  _pruneEmptyDateDirs(recordingsDir) {
    if (!fs.existsSync(recordingsDir)) return;
    try {
      const chDirs = fs.readdirSync(recordingsDir, { withFileTypes: true });
      for (const chEnt of chDirs) {
        if (!chEnt.isDirectory()) continue;
        const chPath = path.join(recordingsDir, chEnt.name);
        const subDirs = fs.readdirSync(chPath, { withFileTypes: true });
        for (const subEnt of subDirs) {
          if (!subEnt.isDirectory()) continue;
          const datePath = path.join(chPath, subEnt.name);
          const entries = fs.readdirSync(datePath);
          if (entries.length === 0) {
            fs.rmdirSync(datePath);
          }
        }
      }
    } catch {
      // Ignore folder pruning errors
    }
  }

  getDiskStatus() {
    const recordingsDir = getSetting('recordings_dir');
    const minFreeGb = Math.max(1, Number(getSetting('min_free_disk_gb', '15')) || 15);
    let diskInfo;
    try {
      if (!ffmpegManager.isRecordingsDirUsable()) throw new Error('unavailable');
      diskInfo = getDiskSpace(recordingsDir);
    } catch {
      return {
        path: recordingsDir,
        totalBytes: 0,
        freeBytes: 0,
        usedBytes: 0,
        freeGb: 0,
        totalGb: 0,
        usedPercent: 0,
        minFreeGb,
        unavailable: true,
        diskFullLocked: false,
        lastRunStats: this.lastRunStats,
      };
    }
    return {
      ...diskInfo,
      minFreeGb,
      diskFullLocked: ffmpegManager.diskFullLock || diskInfo.freeGb < minFreeGb,
      lastRunStats: this.lastRunStats,
    };
  }
}

module.exports = new RetentionWorker();
