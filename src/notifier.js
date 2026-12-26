const https = require('https');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { getSetting } = require('./db');

class Notifier {
  constructor() {
    this.recentAlerts = []; // Ring buffer for in-app visual/audio alerts
    this.cooldowns = new Map(); // key -> timestamp
  }

  getRecentAlerts(sinceMs = 0) {
    return this.recentAlerts.filter((a) => a.createdAt > Number(sinceMs || 0));
  }

  async notify({ cameraId = null, cameraName = '', channelNumber = null, eventType, message, snapshotBuffer = null }) {
    const now = Date.now();
    const alert = {
      id: `${now}-${crypto.randomBytes(3).toString('hex')}`,
      cameraId,
      cameraName,
      channelNumber,
      eventType,
      message,
      createdAt: now,
    };

    this.recentAlerts.unshift(alert);
    if (this.recentAlerts.length > 50) {
      this.recentAlerts.length = 50;
    }

    // Cooldown external notifications (30s per camera+eventType) to prevent spam
    const cdKey = `${cameraId || 'sys'}:${eventType}`;
    const lastSent = this.cooldowns.get(cdKey) || 0;
    if (now - lastSent < 30000) {
      return alert;
    }
    this.cooldowns.set(cdKey, now);

    const tasks = [];
    if (getSetting('notify_telegram_enabled', '0') === '1') {
      tasks.push(
        this.sendTelegram({ text: `[NetVigia NVR] ${message}`, photoBuffer: snapshotBuffer }).catch((err) => {
          console.warn('[Notifier] Falha Telegram:', err.message);
        })
      );
    }

    if (getSetting('notify_email_enabled', '0') === '1') {
      tasks.push(
        this.sendEmail({
          subject: `[NetVigia NVR] Alerta: ${eventType}`,
          text: `${message}\nData/Hora: ${new Date(now).toLocaleString('pt-BR', { hour12: false })}`,
        }).catch((err) => {
          console.warn('[Notifier] Falha E-mail:', err.message);
        })
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
    return alert;
  }

  sendTelegram({ text, tokenOverride, chatIdOverride, photoBuffer = null }) {
    const token = tokenOverride || getSetting('telegram_bot_token', '');
    const chatId = chatIdOverride || getSetting('telegram_chat_id', '');
    if (!token || !chatId) {
      return Promise.reject(new Error('Token do Bot ou Chat ID do Telegram não configurado.'));
    }

    if (photoBuffer && Buffer.isBuffer(photoBuffer) && photoBuffer.length > 0) {
      const boundary = '----NetVigiaBoundary' + crypto.randomBytes(6).toString('hex');
      const parts = [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${text}\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="snapshot.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
        photoBuffer,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ];
      const body = Buffer.concat(parts);
      return this._httpsPost(`/bot${encodeURIComponent(token)}/sendPhoto`, {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      }, body);
    }

    const payload = JSON.stringify({ chat_id: chatId, text });
    return this._httpsPost(`/bot${encodeURIComponent(token)}/sendMessage`, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    }, payload);
  }

  _httpsPost(pathUrl, headers, body) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: 'api.telegram.org',
          port: 443,
          path: pathUrl,
          method: 'POST',
          timeout: 8000,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode >= 200 && res.statusCode < 300) {
              return resolve(raw);
            }
            reject(new Error(`Telegram HTTP ${res.statusCode}: ${raw.slice(0, 160)}`));
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Telegram timeout')); });
      req.write(body);
      req.end();
    });
  }

  sendEmail({ subject, text, configOverride = null }) {
    const cfg = configOverride || {
      host: getSetting('smtp_host', ''),
      port: Number(getSetting('smtp_port', '587') || 587),
      user: getSetting('smtp_user', ''),
      pass: getSetting('smtp_pass', ''),
      to: getSetting('smtp_to', ''),
    };

    if (!cfg.host || !cfg.user || !cfg.pass || !cfg.to) {
      return Promise.reject(new Error('Configurações SMTP incompletas.'));
    }

    return new Promise((resolve, reject) => {
      const useImplicitTls = cfg.port === 465;
      let sock = useImplicitTls
        ? tls.connect({ host: cfg.host, port: cfg.port, rejectUnauthorized: true })
        : net.connect({ host: cfg.host, port: cfg.port });

      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        try { sock.destroy(); } catch {}
        if (err) reject(err);
        else resolve(true);
      };

      sock.setTimeout(10000);
      sock.on('timeout', () => done(new Error('Timeout SMTP')));
      sock.on('error', (err) => done(err));

      const waitResponse = () =>
        new Promise((res, rej) => {
          let buf = '';
          const onData = (chunk) => {
            buf += chunk.toString('utf8');
            const lines = buf.split(/\r?\n/);
            const lastComplete = lines.length >= 2 ? lines[lines.length - 2] : '';
            if (/^\d{3}\s/.test(lastComplete)) {
              sock.off('data', onData);
              const code = Number(lastComplete.slice(0, 3));
              if (code >= 400) return rej(new Error(`SMTP ${lastComplete}`));
              res(lastComplete);
            }
          };
          sock.on('data', onData);
        });

      const sendCmd = async (cmd) => {
        const p = waitResponse();
        sock.write(cmd + '\r\n');
        return p;
      };

      (async () => {
        await waitResponse();
        await sendCmd('EHLO netvigia.local');
        if (!useImplicitTls && cfg.port === 587) {
          await sendCmd('STARTTLS');
          sock = tls.connect({ socket: sock, servername: cfg.host, rejectUnauthorized: true });
          sock.on('error', (err) => done(err));
          await sendCmd('EHLO netvigia.local');
        }
        await sendCmd('AUTH LOGIN');
        await sendCmd(Buffer.from(cfg.user).toString('base64'));
        await sendCmd(Buffer.from(cfg.pass).toString('base64'));
        await sendCmd(`MAIL FROM:<${cfg.user}>`);
        await sendCmd(`RCPT TO:<${cfg.to}>`);
        await sendCmd('DATA');
        const msg = [
          `From: "NetVigia NVR" <${cfg.user}>`,
          `To: <${cfg.to}>`,
          `Subject: ${subject}`,
          'Content-Type: text/plain; charset=UTF-8',
          '',
          text,
          '.',
        ].join('\r\n');
        await sendCmd(msg);
        await sendCmd('QUIT').catch(() => {});
        done(null);
      })().catch(done);
    });
  }
}

module.exports = new Notifier();
