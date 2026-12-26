const os = require('os');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const { execFile } = require('child_process');
const onvif = require('node-onvif');
const { resolveBinary, buildAuthenticatedRtspUrl, maskRtspUrl, normalizeMac } = require('./utils');

const BRAND_PRESETS = [
  {
    id: 'onvif',
    name: 'ONVIF Universal (Recomendado)',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/onvif1',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/onvif2',
    notes: 'Use o Scanner ONVIF para detectar automaticamente a URL exata da sua câmera.',
  },
  {
    id: 'yoosee',
    name: 'Yoosee / CooCam / ONVIF1 (UDP)',
    defaultPort: 554,
    defaultTransport: 'udp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/onvif1',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/onvif2',
    notes: 'Câmeras Yoosee exigem protocolo UDP e senha configurada na tela "Conexão NVR" do app.',
  },
  {
    id: 'intelbras',
    name: 'Intelbras (iM3, iM4, iM5, Mibo, VIP)',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/cam/realmonitor?channel=1&subtype=0',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/cam/realmonitor?channel=1&subtype=1',
    notes: 'Para câmeras Mibo Wi-Fi, habilite o acesso RTSP nas configurações do app Mibo Cam usando a chave de acesso como senha.',
  },
  {
    id: 'hikvision',
    name: 'Hikvision / HiLook',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/Streaming/Channels/101',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/Streaming/Channels/102',
    notes: 'Canal 101 = Main Stream (HD), Canal 102 = Sub Stream (SD).',
  },
  {
    id: 'dahua',
    name: 'Dahua / Imou',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/cam/realmonitor?channel=1&subtype=0',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/cam/realmonitor?channel=1&subtype=1',
    notes: 'subtype=0 é o stream principal HD e subtype=1 é o sub-stream SD.',
  },
  {
    id: 'tp-link',
    name: 'TP-Link Tapo (C200, C210, C310, C500)',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/stream1',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/stream2',
    notes: 'Crie uma Conta da Câmera em Configurações Avançadas no app Tapo.',
  },
  {
    id: 'ezviz',
    name: 'EZVIZ',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/h264_stream',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/h264_stream',
    notes: 'Usuário padrão geralmente é admin e a senha é o código de verificação da etiqueta.',
  },
  {
    id: 'reolink',
    name: 'Reolink',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/h264Preview_01_main',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/h264Preview_01_sub',
    notes: 'Ative o protocolo RTSP nas configurações de rede da câmera Reolink.',
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi / ICSee / Genérica China',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/live/ch00_1',
    subTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/live/ch00_0',
    notes: 'Modelos ICSee/China costumam usar /live/ch00_1 ou /onvif1.',
  },
  {
    id: 'custom',
    name: 'URL RTSP Manual / Personalizada',
    defaultPort: 554,
    defaultTransport: 'tcp',
    mainTemplate: 'rtsp://{user}:{pass}@{ip}:{port}/stream1',
    subTemplate: '',
    notes: 'Informe manualmente as URLs RTSP principal e secundária.',
  },
];

function applyBrandPreset({ brand, ip, port = 554, username = '', password = '' }) {
  const preset = BRAND_PRESETS.find((b) => b.id === brand) || BRAND_PRESETS[0];
  const fill = (tpl) => {
    if (!tpl) return '';
    let url = tpl
      .replace('{ip}', ip || '')
      .replace('{port}', String(port || preset.defaultPort || 554));

    if (username || password) {
      url = url
        .replace('{user}', encodeURIComponent(username || ''))
        .replace('{pass}', encodeURIComponent(password || ''));
    } else {
      url = url.replace('{user}:{pass}@', '');
    }
    return url;
  };

  return {
    brand: preset.id,
    transport: preset.defaultTransport || 'tcp',
    rtsp_main: fill(preset.mainTemplate),
    rtsp_sub: fill(preset.subTemplate),
  };
}

function getLocalLanInterfaces() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    // Skip virtual Hyper-V/WSL/Docker switches when prioritizing physical LAN
    if (/vEthernet|WSL|Docker|VirtualBox|VMware|Loopback/i.test(name)) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && a.address) {
        list.push({ name, address: a.address, netmask: a.netmask });
      }
    }
  }
  return list;
}

function wsDiscoveryOnInterface(localIp) {
  return new Promise((resolve) => {
    const found = [];
    const probeXml = `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"
  xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"
  xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
  xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID>
    <w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04/discovery</w:To>
    <w:Action a:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>
  </e:Header>
  <e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>
</e:Envelope>`;

    let closed = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => {
      if (!closed) { closed = true; resolve(found); }
    });
    sock.on('message', (buf, rinfo) => {
      const xml = buf.toString('utf8');
      const xaddrMatch = xml.match(/<[^:>]*:?XAddrs[^>]*>([^<]+)<\/[^:>]*:?XAddrs>/i);
      const nameMatch = xml.match(/onvif:\/\/www\.onvif\.org\/name\/([^\s<]+)/i);
      const hwMatch = xml.match(/onvif:\/\/www\.onvif\.org\/hardware\/([^\s<]+)/i);
      const xaddr = xaddrMatch ? xaddrMatch[1].trim().split(/\s+/)[0] : `http://${rinfo.address}/onvif/device_service`;
      found.push({
        ip: rinfo.address,
        xaddr,
        name: nameMatch ? decodeURIComponent(nameMatch[1]).replace(/_/g, ' ') : `Câmera ONVIF (${rinfo.address})`,
        hardware: hwMatch ? decodeURIComponent(hwMatch[1]) : '',
      });
    });

    try {
      sock.bind(0, localIp, () => {
        try {
          sock.setMulticastInterface(localIp);
          sock.send(probeXml, 3702, '239.255.255.250');
        } catch {
          // ignore send errors
        }
        setTimeout(() => {
          if (!closed) {
            closed = true;
            try { sock.close(); } catch {}
            resolve(found);
          }
        }, 2500);
      });
    } catch {
      resolve(found);
    }
  });
}

function checkTcpPort(ip, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    s.setTimeout(timeoutMs);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('timeout', () => { s.destroy(); resolve(false); });
    s.on('error', () => { s.destroy(); resolve(false); });
    s.connect(port, ip);
  });
}

async function scanLanCameraPorts(localIp) {
  const parts = localIp.split('.');
  if (parts.length !== 4) return [];
  const prefix = `${parts[0]}.${parts[1]}.${parts[2]}.`;
  const selfLastOctet = Number(parts[3]);
  const probePorts = [554, 8554, 5000, 8899];

  const ipResults = new Map();
  const tasks = [];
  for (let i = 1; i <= 254; i++) {
    if (i === selfLastOctet) continue;
    const ip = prefix + i;
    for (const port of probePorts) {
      tasks.push(
        checkTcpPort(ip, port, 400).then((open) => {
          if (open) {
            if (!ipResults.has(ip)) ipResults.set(ip, new Set());
            ipResults.get(ip).add(port);
          }
        })
      );
    }
  }
  await Promise.all(tasks);

  const devices = [];
  for (const [ip, portSet] of ipResults.entries()) {
    const ports = Array.from(portSet).sort((a, b) => a - b);
    const onvifPort = ports.includes(5000) ? 5000 : ports.includes(8899) ? 8899 : 80;
    const rtspPort = ports.includes(554) ? 554 : ports.includes(8554) ? 8554 : 554;
    devices.push({
      ip,
      ports,
      onvifPort,
      rtspPort,
      xaddr: `http://${ip}:${onvifPort}/onvif/device_service`,
      name: ports.includes(5000) ? `Câmera IP / Yoosee (${ip})` : `Câmera RTSP (${ip})`,
      hardware: `Portas: ${ports.join(', ')}`,
      source: 'lan-scan',
    });
  }
  return devices;
}

/**
 * Scan local network via ONVIF WS-Discovery (all physical NICs) + fast LAN RTSP/ONVIF port scan.
 */
async function scanOnvifNetwork() {
  const lanIfaces = getLocalLanInterfaces();

  const [nodeOnvifList, ifaceProbeLists, lanPortLists] = await Promise.all([
    onvif.startProbe().catch(() => []),
    Promise.all(lanIfaces.map((i) => wsDiscoveryOnInterface(i.address))),
    Promise.all(lanIfaces.slice(0, 2).map((i) => scanLanCameraPorts(i.address))),
  ]);

  const byIp = new Map();

  for (const dev of nodeOnvifList || []) {
    const xaddr = Array.isArray(dev.xaddrs) && dev.xaddrs[0] ? dev.xaddrs[0] : '';
    let ip = '';
    let onvifPort = 80;
    try {
      const u = new URL(xaddr);
      ip = u.hostname;
      onvifPort = u.port ? Number(u.port) : 80;
    } catch {
      ip = '';
    }
    if (!ip) continue;
    byIp.set(ip, {
      urn: dev.urn || '',
      name: dev.name || dev.hardware || `Câmera ONVIF (${ip})`,
      hardware: dev.hardware || '',
      location: dev.location || '',
      ip,
      onvifPort,
      rtspPort: 554,
      xaddr,
    });
  }

  for (const dev of ifaceProbeLists.flat()) {
    if (!dev.ip || byIp.has(dev.ip)) continue;
    let onvifPort = 80;
    try { onvifPort = Number(new URL(dev.xaddr).port) || 80; } catch {}
    byIp.set(dev.ip, {
      urn: '',
      name: dev.name,
      hardware: dev.hardware,
      location: '',
      ip: dev.ip,
      onvifPort,
      rtspPort: 554,
      xaddr: dev.xaddr,
    });
  }

  for (const dev of lanPortLists.flat()) {
    if (!dev.ip) continue;
    if (byIp.has(dev.ip)) {
      const existing = byIp.get(dev.ip);
      existing.rtspPort = dev.rtspPort;
      existing.ports = dev.ports;
    } else {
      byIp.set(dev.ip, {
        urn: '',
        name: dev.name,
        hardware: dev.hardware,
        location: '',
        ip: dev.ip,
        onvifPort: dev.onvifPort,
        rtspPort: dev.rtspPort,
        xaddr: dev.xaddr,
        ports: dev.ports,
      });
    }
  }

  const devices = Array.from(byIp.values());
  const arpMap = await lookupArpTable().catch(() => new Map());
  return devices.map((dev) => ({
    ...dev,
    mac: extractMacFromUrn(dev.urn) || arpMap.get(dev.ip) || '',
  }));
}

/**
 * Connect to an ONVIF camera, authenticate, and fetch Main + Sub RTSP stream URLs.
 * Falls back to probing common RTSP endpoints (including Yoosee UDP /onvif1) if SOAP fails.
 */
async function inspectOnvifDevice({ xaddr, ip, rtspPort = 554, username = '', password = '' }) {
  if (!xaddr && !ip) {
    throw new Error('Informe o IP ou XAddr da câmera ONVIF.');
  }

  const targetIp = ip || (() => {
    try { return new URL(xaddr).hostname; } catch { return ''; }
  })();

  try {
    const params = xaddr
      ? { xaddr, user: username, pass: password }
      : { address: ip, user: username, pass: password };

    const device = new onvif.OnvifDevice(params);
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('ONVIF SOAP timeout')), 5000);
    });

    await Promise.race([device.init(), timeoutPromise]);

    const info = device.getInformation() || {};
    const profiles = device.getProfileList() || [];

    const parsedProfiles = profiles
      .map((p) => {
        const rtspRaw = p?.stream?.rtsp || '';
        const res = p?.video?.encoder?.resolution || p?.video?.source?.bounds || {};
        const width = Number(res.width || 0);
        const height = Number(res.height || 0);
        return {
          token: p.token,
          name: p.name,
          width,
          height,
          pixels: width * height,
          codec: p?.video?.encoder?.encoding || '',
          rtsp: buildAuthenticatedRtspUrl(rtspRaw, username, password),
          rtspMasked: maskRtspUrl(buildAuthenticatedRtspUrl(rtspRaw, username, password)),
        };
      })
      .filter((p) => Boolean(p.rtsp))
      .sort((a, b) => b.pixels - a.pixels);

    if (parsedProfiles.length > 0) {
      const mainProfile = parsedProfiles[0];
      const subProfile = parsedProfiles.length > 1
        ? parsedProfiles[parsedProfiles.length - 1]
        : parsedProfiles[0];

      return {
        manufacturer: info.Manufacturer || '',
        model: info.Model || '',
        firmware: info.FirmwareVersion || '',
        serialNumber: info.SerialNumber || '',
        transport: 'tcp',
        profiles: parsedProfiles,
        rtsp_main: mainProfile.rtsp,
        rtsp_sub: subProfile.rtsp !== mainProfile.rtsp ? subProfile.rtsp : '',
      };
    }
  } catch {
    // Fall through to smart RTSP probing when SOAP ONVIF is disabled/non-standard (e.g. Yoosee port 5000)
  }

  // Fallback: probe common RTSP paths directly
  let xaddrPort = 80;
  try {
    xaddrPort = Number(new URL(xaddr).port) || 80;
  } catch {}

  if (targetIp) {
    const candidatePaths = [
      { main: '/onvif1', sub: '/onvif2', brand: 'yoosee' },
      { main: '/cam/realmonitor?channel=1&subtype=0', sub: '/cam/realmonitor?channel=1&subtype=1', brand: 'intelbras' },
      { main: '/Streaming/Channels/101', sub: '/Streaming/Channels/102', brand: 'hikvision' },
      { main: '/stream1', sub: '/stream2', brand: 'tp-link' },
      { main: '/live/ch00_1', sub: '/live/ch00_0', brand: 'xiaomi' },
    ];

    for (const cand of candidatePaths) {
      const mainUrl = buildAuthenticatedRtspUrl(`rtsp://${targetIp}:${rtspPort}${cand.main}`, username, password);
      const initialTransport = cand.brand === 'yoosee' && xaddrPort === 5000 ? 'udp' : 'tcp';
      try {
        const probe = await probeRtspStream(mainUrl, initialTransport);
        const subUrl = buildAuthenticatedRtspUrl(`rtsp://${targetIp}:${rtspPort}${cand.sub}`, username, password);
        let hasSub = false;
        try {
          await new Promise((r) => setTimeout(r, 500));
          await probeRtspStream(subUrl, probe.transportUsed || initialTransport);
          hasSub = true;
        } catch {}

        return {
          manufacturer: cand.brand.toUpperCase(),
          model: `${probe.video.width}x${probe.video.height}`,
          brand: probe.transportUsed === 'udp' && cand.main === '/onvif1' ? 'yoosee' : cand.brand,
          transport: probe.transportUsed || initialTransport,
          profiles: [],
          rtsp_main: mainUrl,
          rtsp_sub: hasSub ? subUrl : '',
        };
      } catch {
        // try next path
      }
    }
  }

  throw new Error('Não foi possível obter o stream RTSP automaticamente. Verifique usuário/senha da câmera.');
}

function shouldRetryAlternativeRtspTransport(errorMessage) {
  const msg = String(errorMessage || '');
  if (!msg) return false;
  if (/\b(401|403|404)\b|Unauthorized|Forbidden|Not Found/i.test(msg)) {
    return false;
  }
  return /Nonmatching transport|unsupported transport|\b461\b|Invalid data found|timed out|timeout|Error number -138|\b400\b|Bad Request|\b405\b|Connection reset|ECONNRESET/i.test(msg);
}

function runFfprobeOnce(rtspUrl, transport = 'tcp') {
  return new Promise((resolve, reject) => {
    const ffprobeBin = resolveBinary('ffprobe');
    const isRtsp = /^rtsps?:\/\//i.test(rtspUrl);
    const args = [
      '-v', 'warning',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
    ];

    if (isRtsp) {
      args.push('-analyzeduration', '1500000', '-probesize', '1000000');
      args.push('-rtsp_transport', transport === 'udp' ? 'udp' : 'tcp');
      args.push('-timeout', '5000000');
    }

    args.push(rtspUrl);

    execFile(ffprobeBin, args, { timeout: 12000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (err.killed && !String(stderr || '').trim()) {
          return reject(new Error('Tempo esgotado (timeout) ao conectar no stream RTSP.'));
        }
        const lines = String(stderr || err.message || 'Falha ao conectar no stream')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        return reject(new Error(lines.slice(-4).join(' ') || 'Falha ao conectar no stream'));
      }

      try {
        const parsed = JSON.parse(stdout || '{}');
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        const audioStream = streams.find((s) => s.codec_type === 'audio');

        if (!videoStream) {
          return reject(new Error('Stream conectado, mas nenhuma faixa de vídeo foi encontrada.'));
        }

        let fps = null;
        const rateStr = videoStream.avg_frame_rate || videoStream.r_frame_rate || '';
        if (rateStr.includes('/')) {
          const [num, den] = rateStr.split('/').map(Number);
          if (den > 0) fps = +(num / den).toFixed(1);
        }

        resolve({
          ok: true,
          transportUsed: transport,
          video: {
            codec: videoStream.codec_name || 'unknown',
            width: videoStream.width || 0,
            height: videoStream.height || 0,
            fps,
            pixFmt: videoStream.pix_fmt || '',
          },
          audio: audioStream
            ? {
                codec: audioStream.codec_name || 'unknown',
                sampleRate: Number(audioStream.sample_rate || 0),
                channels: audioStream.channels || 0,
              }
            : null,
          format: parsed.format ? parsed.format.format_name : '',
        });
      } catch (parseErr) {
        reject(new Error('Resposta inválida do ffprobe: ' + parseErr.message));
      }
    });
  });
}

/**
 * Probe an RTSP or media URL using ffprobe, automatically trying UDP if TCP gets "Nonmatching transport".
 */
async function probeRtspStream(rtspUrl, transport = 'tcp') {
  if (!rtspUrl) {
    throw new Error('URL RTSP não informada.');
  }
  const preferred = transport === 'udp' ? 'udp' : 'tcp';
  try {
    return await runFfprobeOnce(rtspUrl, preferred);
  } catch (err) {
    if (shouldRetryAlternativeRtspTransport(err.message) && /^rtsps?:\/\//i.test(rtspUrl)) {
      await new Promise((r) => setTimeout(r, 900));
      const alt = preferred === 'tcp' ? 'udp' : 'tcp';
      return await runFfprobeOnce(rtspUrl, alt);
    }
    throw err;
  }
}

function extractMacFromUrn(urn) {
  const m = String(urn || '').match(/([0-9a-f]{2}[:-]?[0-9a-f]{2}[:-]?[0-9a-f]{2}[:-]?[0-9a-f]{2}[:-]?[0-9a-f]{2}[:-]?[0-9a-f]{2})$/i);
  return m ? normalizeMac(m[1]) : '';
}

function lookupArpTable() {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { timeout: 2500, windowsHide: true }, (err, stdout) => {
      const map = new Map();
      if (err || !stdout) return resolve(map);
      const lines = String(stdout).split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5})/i);
        if (m) {
          const mac = normalizeMac(m[2]);
          if (mac && mac !== 'ffffffffffff') {
            map.set(m[1], mac);
          }
        }
      }
      resolve(map);
    });
  });
}

function isTcpPortOpen(ip, port = 554, timeoutMs = 1500) {
  if (!ip) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
    sock.connect(Number(port) || 554, ip);
  });
}

function matchCameraToDiscoveredDevice(camera, allCameras = [], discoveredDevices = []) {
  if (!camera || !Array.isArray(discoveredDevices) || discoveredDevices.length === 0) return null;

  const others = (allCameras || []).filter((c) => c && c.id !== camera.id);
  const otherIps = new Set(others.map((c) => c.ip).filter(Boolean));
  const otherUrns = new Set(others.map((c) => String(c.device_urn || '').trim().toLowerCase()).filter(Boolean));
  const otherMacs = new Set(others.map((c) => normalizeMac(c.mac_address)).filter(Boolean));

  const targetUrn = String(camera.device_urn || '').trim().toLowerCase();
  const targetMac = normalizeMac(camera.mac_address);

  const candidates = discoveredDevices.filter((d) => d && d.ip && d.ip !== camera.ip && !otherIps.has(d.ip));
  if (candidates.length === 0) return null;

  if (targetUrn) {
    const byUrn = candidates.find((d) => String(d.urn || '').trim().toLowerCase() === targetUrn);
    if (byUrn) return byUrn;
  }

  if (targetMac) {
    const byMac = candidates.find((d) => {
      const dMac = normalizeMac(d.mac || extractMacFromUrn(d.urn));
      return dMac && dMac === targetMac;
    });
    if (byMac) return byMac;
  }

  // Only allow unmatched fallback when this camera has no stored identity and only 1 unassigned candidate exists
  if (!targetUrn && !targetMac) {
    const unassigned = candidates.filter((d) => {
      const dUrn = String(d.urn || '').trim().toLowerCase();
      const dMac = normalizeMac(d.mac || extractMacFromUrn(d.urn));
      if (dUrn && otherUrns.has(dUrn)) return false;
      if (dMac && otherMacs.has(dMac)) return false;
      return true;
    });
    const otherUnidentified = others.filter((c) => c.enabled && !c.device_urn && !normalizeMac(c.mac_address));
    if (unassigned.length === 1 && otherUnidentified.length === 0) {
      return unassigned[0];
    }
  }

  return null;
}

module.exports = {
  BRAND_PRESETS,
  applyBrandPreset,
  scanOnvifNetwork,
  inspectOnvifDevice,
  probeRtspStream,
  shouldRetryAlternativeRtspTransport,
  extractMacFromUrn,
  lookupArpTable,
  isTcpPortOpen,
  matchCameraToDiscoveredDevice,
};
