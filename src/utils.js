const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.NVR_DATA_DIR ? path.resolve(process.env.NVR_DATA_DIR) : ROOT_DIR;
const BIN_DIR = path.join(ROOT_DIR, 'bin');

/**
 * Resolve path to ffmpeg or ffprobe executable.
 * Priority:
 *  1. Environment variable (FFMPEG_PATH / FFPROBE_PATH)
 *  2. Local ./bin/ffmpeg.exe or ./bin/ffprobe.exe (Windows) or ./bin/ffmpeg
 *  3. System PATH fallback ('ffmpeg' / 'ffprobe')
 */
function resolveBinary(name) {
  const isProbe = name === 'ffprobe';
  const envVar = isProbe ? process.env.FFPROBE_PATH : process.env.FFMPEG_PATH;
  if (envVar && fs.existsSync(envVar)) {
    return envVar;
  }

  // If FFMPEG_PATH is set and we are looking for ffprobe, try sibling ffprobe in same folder
  if (isProbe && process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    const sibling = path.join(
      path.dirname(process.env.FFMPEG_PATH),
      process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    );
    if (fs.existsSync(sibling)) return sibling;
  }

  const exeName = process.platform === 'win32' ? `${name}.exe` : name;
  const localPath = path.join(BIN_DIR, exeName);
  if (fs.existsSync(localPath)) {
    return localPath;
  }

  return exeName;
}

/**
 * Inject username/password into an RTSP URL if not already present.
 */
function buildAuthenticatedRtspUrl(rawUrl, username, password) {
  if (!rawUrl) return '';
  let trimmed = rawUrl.trim();

  // Fix unencoded '@' inside user:pass (e.g. rtsp://admin:exemplo123@@192.168.0.27:554/onvif1)
  const schemeMatch = trimmed.match(/^(rtsps?:\/\/)(.+)$/i);
  if (schemeMatch) {
    const rest = schemeMatch[2];
    const lastAt = rest.lastIndexOf('@');
    if (lastAt > 0) {
      const credsPart = rest.slice(0, lastAt);
      const hostPart = rest.slice(lastAt + 1);
      const colonIdx = credsPart.indexOf(':');
      if (colonIdx !== -1 && credsPart.includes('@')) {
        const u = decodeURIComponentSafe(credsPart.slice(0, colonIdx));
        const p = decodeURIComponentSafe(credsPart.slice(colonIdx + 1));
        trimmed = `${schemeMatch[1]}${encodeURIComponent(u)}:${encodeURIComponent(p)}@${hostPart}`;
      }
    }
  }

  if (!username && !password) return trimmed;

  try {
    const parsed = new URL(trimmed);
    if (!parsed.username && username) {
      parsed.username = username;
    }
    if (!parsed.password && password) {
      parsed.password = password;
    }
    return parsed.toString();
  } catch {
    const match = trimmed.match(/^(rtsp:\/\/)(.+)$/i);
    if (!match) return trimmed;
    if (match[2].includes('@')) return trimmed;
    const creds = `${encodeURIComponent(username || '')}:${encodeURIComponent(password || '')}@`;
    return `${match[1]}${creds}${match[2]}`;
  }
}

function decodeURIComponentSafe(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Mask password in RTSP URL for safe logging and UI responses.
 */
function maskRtspUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '****';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/(rtsp:\/\/[^:\/\s]+:)([^@\/\s]+)(@)/i, '$1****$3');
  }
}

/**
 * Ensure directory exists recursively.
 */
function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

/**
 * Format timestamp in YYYY-MM-DD_HH-mm-ss (local time) for recording filenames.
 */
function formatFileTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('-');
}

/**
 * Parse recording filename timestamp back to epoch ms if possible.
 */
function parseFileTimestamp(filename) {
  const m = String(filename).match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/**
 * Get disk free and total space (bytes) for a given path using Node's fs.statfsSync (Node 18.15+ / 20+).
 */
function getDiskSpace(targetPath) {
  let checkPath = path.resolve(targetPath);
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  const stats = fs.statfsSync(checkPath);
  const totalBytes = stats.blocks * stats.bsize;
  const freeBytes = stats.bavail * stats.bsize;
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    path: checkPath,
    totalBytes,
    freeBytes,
    usedBytes,
    freeGb: +(freeBytes / (1024 ** 3)).toFixed(2),
    totalGb: +(totalBytes / (1024 ** 3)).toFixed(2),
    usedPercent: totalBytes > 0 ? +((usedBytes / totalBytes) * 100).toFixed(1) : 0,
  };
}

function normalizeMac(raw) {
  const hex = String(raw || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  return hex.length === 12 ? hex : '';
}

function rewriteRtspUrlHost(rawUrl, newIp) {
  if (!rawUrl || !newIp) return rawUrl || '';
  const sanitized = buildAuthenticatedRtspUrl(rawUrl, '', '');
  try {
    const parsed = new URL(sanitized);
    parsed.hostname = newIp;
    return parsed.toString();
  } catch {
    return sanitized.replace(/^(rtsps?:\/\/(?:[^@/\s]+@)?)([^:/\s]+)/i, `$1${newIp}`);
  }
}

module.exports = {
  ROOT_DIR,
  DATA_DIR,
  BIN_DIR,
  resolveBinary,
  buildAuthenticatedRtspUrl,
  maskRtspUrl,
  normalizeMac,
  rewriteRtspUrlHost,
  ensureDir,
  formatFileTimestamp,
  parseFileTimestamp,
  getDiskSpace,
};
