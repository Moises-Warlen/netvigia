const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { ROOT_DIR } = require('./utils');
const { getSetting, setSettings } = require('./db');

class TunnelManager {
  constructor() {
    this.proc = null;
    this.publicUrl = '';
    this.lastError = '';
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.logs = [];
    this.port = 8095;
    this.shouldStayRunning = false;
    this.reconnectTimer = null;
    this.autoStartTimer = null;
    this.retries = 0;
  }

  resolveBinary() {
    if (process.env.CLOUDFLARED_PATH && fs.existsSync(process.env.CLOUDFLARED_PATH)) {
      return process.env.CLOUDFLARED_PATH;
    }

    const candidates = [
      path.join(ROOT_DIR, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
    ];

    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }

    return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  }

  checkInstalled() {
    return new Promise((resolve) => {
      const bin = this.resolveBinary();
      const existsOnDisk = path.isAbsolute(bin) && fs.existsSync(bin);
      execFile(bin, ['--version'], { timeout: 12000, windowsHide: true }, (err, stdout) => {
        if (err) {
          if (existsOnDisk) {
            return resolve({
              installed: true,
              binaryPath: bin,
              version: 'cloudflared (verificando)',
            });
          }
          return resolve({ installed: false, binaryPath: bin, version: '' });
        }
        if (this.lastError && this.lastError.includes('cloudflared.exe não encontrado')) {
          this.lastError = '';
        }
        resolve({
          installed: true,
          binaryPath: bin,
          version: String(stdout || '').trim().split(/\r?\n/)[0] || '',
        });
      });
    });
  }

  initAutoStart(port, attempt = 1) {
    this.port = port || 8095;
    if (this.autoStartTimer) {
      clearTimeout(this.autoStartTimer);
      this.autoStartTimer = null;
    }
    if (getSetting('tunnel_enabled', '0') === '1') {
      this.start({ port: this.port }).catch((err) => {
        console.error(`[Tunnel] Falha ao iniciar automaticamente (tentativa ${attempt}):`, err.message);
        if (attempt < 3 && getSetting('tunnel_enabled', '0') === '1') {
          const delayMs = 8000 * attempt;
          this.autoStartTimer = setTimeout(() => {
            this.autoStartTimer = null;
            if (!this.proc && getSetting('tunnel_enabled', '0') === '1') {
              this.initAutoStart(this.port, attempt + 1);
            }
          }, delayMs);
          if (this.autoStartTimer.unref) this.autoStartTimer.unref();
        }
      });
    }
  }

  async start({ port, mode, token, customUrl, autoStart } = {}) {
    if (port) this.port = port;

    const chosenMode = mode || getSetting('tunnel_mode', 'quick');
    const chosenToken = token !== undefined ? String(token).trim() : getSetting('tunnel_token', '');
    const chosenCustomUrl = customUrl !== undefined ? String(customUrl).trim() : getSetting('tunnel_custom_url', '');

    if (chosenMode === 'token' && !chosenToken) {
      throw new Error('Informe o Token do Cloudflare Tunnel para usar o modo Túnel Fixo.');
    }

    const updates = {
      tunnel_mode: chosenMode,
      tunnel_custom_url: chosenCustomUrl,
    };
    if (token !== undefined) updates.tunnel_token = chosenToken;
    if (autoStart !== undefined) updates.tunnel_enabled = autoStart ? '1' : '0';
    setSettings(updates);

    await this._killProcOnly();
    this.shouldStayRunning = true;

    const check = await this.checkInstalled();
    if (!check.installed) {
      this.status = 'error';
      this.lastError = 'cloudflared.exe não encontrado. Instale via winget (Cloudflare.cloudflared) ou coloque em ./bin/cloudflared.exe.';
      throw new Error(this.lastError);
    }

    this.logs = [];
    this.lastError = '';
    this.publicUrl = chosenMode === 'token' ? chosenCustomUrl : '';
    this.status = 'starting';

    const args =
      chosenMode === 'token'
        ? ['tunnel', '--no-autoupdate', 'run', '--token', chosenToken]
        : ['tunnel', '--url', `http://127.0.0.1:${this.port}`, '--no-autoupdate'];

    const proc = spawn(check.binaryPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;

    const handleOutput = (chunk) => {
      const text = chunk.toString();
      const lines = text.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        this.logs.push(line);
        if (this.logs.length > 40) this.logs.shift();

        // Extract quick tunnel URL
        const urlMatch = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (urlMatch) {
          const isNewUrl = this.publicUrl !== urlMatch[0];
          this.publicUrl = urlMatch[0];
          this.status = 'running';
          this.retries = 0;
          if (isNewUrl) {
            console.log(`[Cloudflare Tunnel] URL Pública ativa: ${this.publicUrl}`);
          }
        }

        if (chosenMode === 'token' && /Registered tunnel connection/i.test(line)) {
          const wasRunning = this.status === 'running';
          this.status = 'running';
          this.retries = 0;
          if (!wasRunning) {
            console.log('[Cloudflare Tunnel] Túnel fixo conectado com sucesso!');
          }
        }
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('error', (err) => {
      if (this.proc === proc) {
        this.status = 'error';
        this.lastError = err.message;
        this.proc = null;
      }
    });

    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        if (this.status !== 'stopped') {
          this.status = code === 0 ? 'stopped' : 'error';
          if (code !== 0) {
            this.lastError = this.logs.slice(-2).join(' | ') || `Encerrado com código ${code}`;
          }
          if (this.shouldStayRunning) {
            this.retries += 1;
            const delayMs = Math.min(30000, 5000 * this.retries);
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              if (this.shouldStayRunning) {
                console.log('[Cloudflare Tunnel] Tentando reconectar automaticamente...');
                this.start({ port: this.port }).catch(() => {});
              }
            }, delayMs);
            if (this.reconnectTimer.unref) this.reconnectTimer.unref();
          }
        }
      }
    });

    // Wait briefly (up to 12s) for quick tunnel URL or connection confirmation
    await new Promise((resolve) => {
      const startedAt = Date.now();
      const poll = setInterval(() => {
        if (!this.proc || this.status === 'running' || this.status === 'error' || Date.now() - startedAt > 12000) {
          clearInterval(poll);
          resolve();
        }
      }, 300);
      if (poll.unref) poll.unref();
    });

    return this.getStatus();
  }

  stop() {
    this.shouldStayRunning = false;
    if (this.autoStartTimer) {
      clearTimeout(this.autoStartTimer);
      this.autoStartTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this._killProcOnly();
  }

  _killProcOnly() {
    return new Promise((resolve) => {
      this.status = 'stopped';
      if (!this.proc || this.proc.exitCode !== null || this.proc.killed) {
        this.proc = null;
        this.publicUrl = '';
        return resolve();
      }
      const proc = this.proc;
      this.proc = null;
      this.publicUrl = '';
      proc.once('exit', () => resolve());
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 2000).unref();
    });
  }

  async getStatus() {
    const info = await this.checkInstalled();
    return {
      installed: info.installed,
      version: info.version,
      binaryPath: info.binaryPath,
      running: Boolean(this.proc && this.proc.exitCode === null),
      status: this.status,
      mode: getSetting('tunnel_mode', 'quick'),
      hasToken: Boolean(getSetting('tunnel_token', '')),
      customUrl: getSetting('tunnel_custom_url', ''),
      autoStart: getSetting('tunnel_enabled', '0') === '1',
      publicUrl: this.publicUrl,
      lastError: this.lastError,
      logs: this.logs.slice(-10),
    };
  }
}

module.exports = new TunnelManager();
