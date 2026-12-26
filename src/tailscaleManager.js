const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

/**
 * Manages integration with the local Tailscale client for fixed private remote access.
 */
class TailscaleManager {
  resolveBinary() {
    if (process.env.TAILSCALE_PATH && fs.existsSync(process.env.TAILSCALE_PATH)) {
      return process.env.TAILSCALE_PATH;
    }

    if (process.platform === 'win32') {
      const candidates = [
        'C:\\Program Files\\Tailscale\\tailscale.exe',
        'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
      return 'tailscale.exe';
    }

    return 'tailscale';
  }

  _exec(bin, args, timeoutMs = 5000) {
    return new Promise((resolve) => {
      execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      });
    });
  }

  async getStatus(port = 8095) {
    const bin = this.resolveBinary();
    const exists = path.isAbsolute(bin) ? fs.existsSync(bin) : true;
    if (!exists) {
      return {
        installed: false,
        binaryPath: bin,
        loggedIn: false,
        backendState: 'NotInstalled',
        hostName: '',
        dnsName: '',
        ipv4: '',
        tailnetName: '',
        authUrl: '',
        httpUrl: '',
        dnsHttpUrl: '',
        httpsServeUrl: '',
        serveActive: false,
        error: '',
      };
    }

    const statusRes = await this._exec(bin, ['status', '--json'], 5000);
    if (!statusRes.stdout.trim()) {
      const notFound = statusRes.err && statusRes.err.code === 'ENOENT';
      return {
        installed: !notFound,
        binaryPath: bin,
        loggedIn: false,
        backendState: notFound ? 'NotInstalled' : 'Stopped',
        hostName: '',
        dnsName: '',
        ipv4: '',
        tailnetName: '',
        authUrl: '',
        httpUrl: '',
        dnsHttpUrl: '',
        httpsServeUrl: '',
        serveActive: false,
        error: notFound ? '' : (statusRes.stderr.trim() || statusRes.err?.message || ''),
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(statusRes.stdout);
    } catch (e) {
      return {
        installed: true,
        binaryPath: bin,
        loggedIn: false,
        backendState: 'Error',
        hostName: '',
        dnsName: '',
        ipv4: '',
        tailnetName: '',
        authUrl: '',
        httpUrl: '',
        dnsHttpUrl: '',
        httpsServeUrl: '',
        serveActive: false,
        error: 'Resposta inválida do Tailscale: ' + e.message,
      };
    }

    const backendState = String(parsed.BackendState || 'Unknown');
    const loggedIn = backendState === 'Running';
    const self = parsed.Self || {};
    const hostName = String(self.HostName || '');
    const dnsName = String(self.DNSName || '').replace(/\.$/, '');
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
    const ipv4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || '';
    const tailnetName = String(parsed.CurrentTailnet?.Name || parsed.MagicDNSSuffix || '');
    const authUrl = String(parsed.AuthURL || '');

    let serveActive = false;
    if (loggedIn) {
      const serveRes = await this._exec(bin, ['serve', 'status', '--json'], 4000);
      if (serveRes.ok && serveRes.stdout.trim()) {
        try {
          const serveJson = JSON.parse(serveRes.stdout);
          const raw = JSON.stringify(serveJson);
          if (raw.includes(`:${port}`) || raw.includes(`127.0.0.1:${port}`)) {
            serveActive = true;
          }
        } catch {
          if (serveRes.stdout.includes(`:${port}`)) serveActive = true;
        }
      }
    }

    return {
      installed: true,
      binaryPath: bin,
      loggedIn,
      backendState,
      hostName,
      dnsName,
      ipv4,
      tailnetName,
      authUrl,
      httpUrl: ipv4 ? `http://${ipv4}:${port}` : '',
      dnsHttpUrl: dnsName ? `http://${dnsName}:${port}` : '',
      httpsServeUrl: serveActive && dnsName ? `https://${dnsName}` : '',
      serveActive,
      error: '',
    };
  }

  /**
   * Triggers `tailscale up` briefly to generate a fresh login URL if NeedsLogin.
   */
  async startLogin(port = 8095) {
    const bin = this.resolveBinary();
    const current = await this.getStatus(port);
    if (!current.installed) {
      throw new Error('Tailscale não está instalado neste computador.');
    }
    if (current.loggedIn) return current;
    if (current.authUrl) return current;

    const authUrl = await new Promise((resolve) => {
      let foundUrl = '';
      let done = false;
      const proc = spawn(bin, ['up'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const finish = () => {
        if (done) return;
        done = true;
        try { proc.kill(); } catch {}
        resolve(foundUrl);
      };
      const onData = (chunk) => {
        const m = chunk.toString().match(/https:\/\/login\.tailscale\.com\/[a-z0-9/_-]+/i);
        if (m) {
          foundUrl = m[0];
          finish();
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', finish);
      proc.on('exit', finish);
      setTimeout(finish, 4500).unref();
    });

    const refreshed = await this.getStatus(port);
    if (authUrl && !refreshed.authUrl) refreshed.authUrl = authUrl;
    return refreshed;
  }

  async setServe(enabled, port = 8095) {
    const bin = this.resolveBinary();
    const current = await this.getStatus(port);
    if (!current.installed || !current.loggedIn) {
      throw new Error('Conecte o Tailscale neste PC antes de ativar o HTTPS.');
    }

    if (enabled) {
      const res = await this._exec(bin, ['serve', '--bg', String(port)], 10000);
      if (!res.ok) {
        const msg = (res.stderr || res.stdout || '').trim();
        if (/HTTPS|enable|admin/i.test(msg)) {
          throw new Error('Ative a opção "HTTPS Certificates" na aba DNS do painel Tailscale e tente novamente.');
        }
        throw new Error(msg || 'Falha ao ativar Tailscale Serve.');
      }
    } else {
      await this._exec(bin, ['serve', 'reset'], 8000);
    }

    return this.getStatus(port);
  }
}

module.exports = new TailscaleManager();
