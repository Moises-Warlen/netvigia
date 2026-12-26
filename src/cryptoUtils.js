const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, ensureDir } = require('./utils');

const ENC_PREFIX = 'enc:v1:';
let cachedKey = null;

function getKeyFilePath() {
  if (process.env.NVR_KEY_PATH) return process.env.NVR_KEY_PATH;
  if (process.env.NVR_DB_PATH) {
    return path.join(path.dirname(process.env.NVR_DB_PATH), '.netvigia-key');
  }
  return path.join(DATA_DIR, '.netvigia-key');
}

function getMasterKey() {
  if (process.env.NVR_MASTER_KEY) {
    return crypto.createHash('sha256').update(process.env.NVR_MASTER_KEY).digest();
  }
  if (cachedKey) return cachedKey;

  const keyPath = getKeyFilePath();
  ensureDir(path.dirname(keyPath));
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      cachedKey = Buffer.from(raw, 'hex');
      return cachedKey;
    }
  }

  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex'), { mode: 0o600 });
  cachedKey = key;
  return cachedKey;
}

function encryptSecret(plaintext) {
  if (!plaintext) return '';
  const str = String(plaintext);
  if (str.startsWith(ENC_PREFIX)) return str;

  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(value) {
  if (!value) return '';
  const str = String(value);
  if (!str.startsWith(ENC_PREFIX)) return str;

  try {
    const parts = str.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const data = Buffer.from(parts[2], 'hex');
    const key = getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

function resetCachedKey() {
  cachedKey = null;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  isEncrypted,
  resetCachedKey,
};
