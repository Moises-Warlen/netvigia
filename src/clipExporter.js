const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { getDb, getCameraById } = require('./db');
const { resolveBinary, ensureDir, formatFileTimestamp } = require('./utils');

const MAX_CLIP_DURATION_MS = 2 * 60 * 60 * 1000; // Máximo 2 horas por recorte

function escapeConcatPath(filePath) {
  // FFmpeg concat demuxer prefers forward slashes and escaped single quotes
  return filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function getOverlappingSegments(cameraId, startMs, endMs) {
  return getDb()
    .prepare(
      `SELECT id, file_path, file_name, start_time, end_time, duration_sec, size_bytes
       FROM recordings
       WHERE camera_id = ?
         AND status != 'corrupt'
         AND start_time < ?
         AND COALESCE(end_time, start_time + CAST(duration_sec * 1000 AS INTEGER)) > ?
       ORDER BY start_time ASC`
    )
    .all(Number(cameraId), Number(endMs), Number(startMs))
    .filter((seg) => fs.existsSync(seg.file_path) && seg.size_bytes > 1024);
}

/**
 * Export a trimmed or concatenated MP4 clip for [startMs, endMs].
 * Returns { outputPath, fileName, cleanup }.
 */
async function exportClip({ cameraId, startMs, endMs }) {
  const start = Number(startMs);
  const end = Number(endMs);

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error('Intervalo de recorte inválido (início deve ser menor que o fim).');
  }
  if (end - start > MAX_CLIP_DURATION_MS) {
    throw new Error('O recorte máximo permitido é de 2 horas por arquivo.');
  }

  const camera = getCameraById(cameraId);
  if (!camera) {
    throw new Error('Câmera não encontrada.');
  }

  const segments = getOverlappingSegments(camera.id, start, end);
  if (segments.length === 0) {
    throw new Error('Nenhuma gravação finalizada encontrada neste intervalo.');
  }

  const tempDir = ensureDir(path.join(os.tmpdir(), 'meu-nvr-exports'));
  const jobId = crypto.randomBytes(6).toString('hex');
  const listFile = path.join(tempDir, `concat_${jobId}.txt`);
  const chTag = `CH${String(camera.channel_number).padStart(2, '0')}`;
  const fileName = `${chTag}_${formatFileTimestamp(new Date(start))}_a_${formatFileTimestamp(new Date(end))}.mp4`;
  const outputPath = path.join(tempDir, `${jobId}_${fileName}`);

  const cleanup = () => {
    try {
      if (fs.existsSync(listFile)) fs.unlinkSync(listFile);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    } catch {
      // ignore
    }
  };

  const firstSegStart = segments[0].start_time;
  const ssSec = Math.max(0, (start - firstSegStart) / 1000);
  const clipDurationSec = Math.max(1, (end - start) / 1000);

  const ffmpegBin = resolveBinary('ffmpeg');
  let args;

  if (segments.length === 1) {
    args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-ss', ssSec.toFixed(3),
      '-i', segments[0].file_path,
      '-t', clipDurationSec.toFixed(3),
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      outputPath,
    ];
  } else {
    const listContent = segments
      .map((seg) => `file '${escapeConcatPath(seg.file_path)}'`)
      .join('\n');
    fs.writeFileSync(listFile, listContent, 'utf8');

    args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listFile,
      '-ss', ssSec.toFixed(3),
      '-t', clipDurationSec.toFixed(3),
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      outputPath,
    ];
  }

  await new Promise((resolve, reject) => {
    execFile(ffmpegBin, args, { timeout: 120000, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) {
        cleanup();
        const detail = (stderr || err.message || 'Erro ao gerar MP4').trim();
        return reject(new Error(`Falha ao exportar recorte: ${detail}`));
      }
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        cleanup();
        return reject(new Error('Arquivo MP4 exportado está vazio.'));
      }
      resolve();
    });
  });

  return { outputPath, fileName, cleanup };
}

module.exports = {
  getOverlappingSegments,
  exportClip,
};
