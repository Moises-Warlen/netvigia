const os = require('os');
const { execFile } = require('child_process');
const { getDb, listCameras, recordDiagnosticsSnapshot, listDiagnosticsHistory } = require('./db');

class HealthMonitor {
  constructor() {
    this.prevCpuInfo = this._sampleCpuTimes();
    this.cpuPercent = 0;
    this.temperatureC = null;
    this.sampleTimer = null;
    this.historyTimer = null;
    this.deps = {};
  }

  start({ ffmpegManager, mediamtxManager, retentionWorker, tunnelManager }) {
    this.deps = { ffmpegManager, mediamtxManager, retentionWorker, tunnelManager };

    this.sampleTimer = setInterval(() => {
      this._updateCpuUsage();
    }, 3000);
    if (this.sampleTimer.unref) this.sampleTimer.unref();

    // Record history snapshot every 5 minutes and prune > 7 days
    this.historyTimer = setInterval(() => {
      this._saveHistoryPoint();
    }, 5 * 60 * 1000);
    if (this.historyTimer.unref) this.historyTimer.unref();

    this._probeTemperature();
  }

  stop() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.historyTimer) clearInterval(this.historyTimer);
  }

  _sampleCpuTimes() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      for (const t of Object.values(c.times)) total += t;
      idle += c.times.idle;
    }
    return { idle, total };
  }

  _updateCpuUsage() {
    const next = this._sampleCpuTimes();
    const idleDiff = next.idle - this.prevCpuInfo.idle;
    const totalDiff = next.total - this.prevCpuInfo.total;
    this.prevCpuInfo = next;
    if (totalDiff > 0) {
      this.cpuPercent = +Math.max(0, Math.min(100, (1 - idleDiff / totalDiff) * 100)).toFixed(1);
    }
  }

  _probeTemperature() {
    if (process.platform !== 'win32') return;
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance MSAcpi_ThermalZoneTemperature -Namespace root/wmi -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty CurrentTemperature',
      ],
      { timeout: 3000, windowsHide: true },
      (err, stdout) => {
        const raw = parseFloat(String(stdout || '').trim());
        if (!err && Number.isFinite(raw) && raw > 2000) {
          this.temperatureC = +((raw / 10) - 273.15).toFixed(1);
        } else {
          this.temperatureC = null;
        }
      }
    );
  }

  _saveHistoryPoint() {
    try {
      const totalMb = Math.round(os.totalmem() / (1024 ** 2));
      const freeMb = Math.round(os.freemem() / (1024 ** 2));
      const cams = listCameras();
      const online = cams.filter((c) => c.status === 'online').length;
      const disk = this.deps.retentionWorker ? this.deps.retentionWorker.getDiskStatus() : { freeGb: 0 };

      recordDiagnosticsSnapshot({
        cpuPercent: this.cpuPercent,
        ramUsedMb: totalMb - freeMb,
        ramTotalMb: totalMb,
        camerasOnline: online,
        camerasTotal: cams.length,
        diskFreeGb: disk.freeGb || 0,
      });

      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      getDb().prepare('DELETE FROM diagnostics_history WHERE created_at < ?').run(cutoff);
      this._probeTemperature();
    } catch {
      // ignore
    }
  }

  async getSnapshot() {
    const totalMb = Math.round(os.totalmem() / (1024 ** 2));
    const freeMb = Math.round(os.freemem() / (1024 ** 2));
    const usedMb = totalMb - freeMb;

    const cameras = listCameras();
    const runtime = this.deps.ffmpegManager ? this.deps.ffmpegManager.getRuntimeStatuses() : {};
    const mtxStatus = this.deps.mediamtxManager ? this.deps.mediamtxManager.getStatus() : null;
    const disk = this.deps.retentionWorker ? this.deps.retentionWorker.getDiskStatus() : null;
    const tunnel = this.deps.tunnelManager ? await this.deps.tunnelManager.getStatus() : null;

    const lastRecsByCam = {};
    const rows = getDb()
      .prepare('SELECT camera_id, MAX(COALESCE(end_time, start_time)) AS last_ts FROM recordings GROUP BY camera_id')
      .all();
    for (const r of rows) {
      lastRecsByCam[r.camera_id] = r.last_ts;
    }

    const now = Date.now();
    const cameraDiagnostics = cameras.map((c) => {
      const rt = runtime[c.id] || {};
      const lastRecTs = lastRecsByCam[c.id] || rt.lastSegmentAt || null;
      return {
        id: c.id,
        channelNumber: c.channel_number,
        name: c.name,
        enabled: Boolean(c.enabled),
        status: c.status,
        recordMode: rt.recordMode || c.record_mode || 'continuous',
        recordingActive: Boolean(rt.recordingActive),
        transport: c.transport,
        resolution: rt.resolution || 'N/D',
        fps: rt.fps || 0,
        bitrateKbps: rt.bitrateKbps || 0,
        latencyMs: rt.latencyMs || 0,
        reconnectCount: rt.reconnectCount || 0,
        lastFrameAt: rt.lastFrameAt || null,
        lastSegmentAt: rt.lastSegmentAt || null,
        lastRecordingAt: lastRecTs,
        secondsWithoutRecording: lastRecTs ? Math.max(0, Math.round((now - lastRecTs) / 1000)) : null,
        ffmpegRunning: Boolean(rt.ffmpegRunning),
        subRunning: Boolean(rt.subRunning),
        hasWebRtc: Boolean(rt.hasWebRtc),
        hasMainHls: Boolean(rt.hasMainHls),
        failureHistory: rt.failureHistory || [],
        lastError: rt.lastError || c.last_error || '',
      };
    });

    return {
      host: {
        cpuPercent: this.cpuPercent,
        cpuModel: os.cpus()[0]?.model || '',
        cpuCores: os.cpus().length,
        ramUsedMb: usedMb,
        ramTotalMb: totalMb,
        ramPercent: totalMb > 0 ? +((usedMb / totalMb) * 100).toFixed(1) : 0,
        temperatureC: this.temperatureC,
        uptimeSec: Math.round(os.uptime()),
        processMemoryMb: Math.round(process.memoryUsage().rss / (1024 ** 2)),
      },
      summary: {
        camerasTotal: cameras.length,
        camerasOnline: cameras.filter((c) => c.status === 'online').length,
        camerasOffline: cameras.filter((c) => c.enabled && c.status !== 'online').length,
      },
      disk,
      mediamtx: mtxStatus,
      tunnel,
      cameras: cameraDiagnostics,
      history: listDiagnosticsHistory(48),
    };
  }
}

module.exports = new HealthMonitor();
