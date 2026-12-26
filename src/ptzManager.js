const onvif = require('node-onvif');
const { getCameraById, updateCameraPtzSupport } = require('./db');

const deviceCache = new Map(); // cameraId -> { device, xaddr, cachedAt }

async function getOnvifDeviceForCamera(cam) {
  const cached = deviceCache.get(cam.id);
  if (cached && Date.now() - cached.cachedAt < 5 * 60 * 1000) {
    return cached.device;
  }

  const hostIp = cam.ip || (() => {
    try { return new URL(cam.rtsp_main).hostname; } catch { return ''; }
  })();
  if (!hostIp) throw new Error('Câmera sem endereço IP para ONVIF PTZ.');

  const candidatePorts = cam.brand === 'yoosee' ? [5000, 80, 8899] : [80, 8080, 8899, 5000];
  let lastErr = null;

  for (const port of candidatePorts) {
    const xaddr = `http://${hostIp}:${port}/onvif/device_service`;
    const dev = new onvif.OnvifDevice({ xaddr, user: cam.username || '', pass: cam.password || '' });
    try {
      await Promise.race([
        dev.init(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout ONVIF PTZ')), 3500)),
      ]);
      deviceCache.set(cam.id, { device: dev, xaddr, cachedAt: Date.now() });
      return dev;
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error('Serviço ONVIF PTZ indisponível nesta câmera.');
}

async function getCapabilities(cameraId) {
  const cam = getCameraById(cameraId);
  if (!cam) throw new Error('Câmera não encontrada.');

  try {
    const dev = await getOnvifDeviceForCamera(cam);
    const hasPtz = Boolean(dev.services && dev.services.ptz && dev.current_profile);
    updateCameraPtzSupport(cam.id, hasPtz);
    return {
      supported: hasPtz,
      profileToken: dev.current_profile?.token || null,
      range: dev.current_profile?.ptz?.range || null,
    };
  } catch (err) {
    updateCameraPtzSupport(cam.id, false);
    return { supported: false, reason: err.message };
  }
}

async function move(cameraId, { x = 0, y = 0, z = 0, timeout = 1 } = {}) {
  const cam = getCameraById(cameraId);
  if (!cam) throw new Error('Câmera não encontrada.');
  const dev = await getOnvifDeviceForCamera(cam);
  if (!dev.services?.ptz) {
    updateCameraPtzSupport(cam.id, false);
    throw new Error('Esta câmera não suporta controle PTZ via ONVIF.');
  }
  await dev.ptzMove({
    speed: {
      x: Math.max(-1, Math.min(1, Number(x) || 0)),
      y: Math.max(-1, Math.min(1, Number(y) || 0)),
      z: Math.max(-1, Math.min(1, Number(z) || 0)),
    },
    timeout: Math.max(1, Math.min(10, Number(timeout) || 1)),
  });
  return { ok: true };
}

async function stop(cameraId) {
  const cam = getCameraById(cameraId);
  if (!cam) throw new Error('Câmera não encontrada.');
  const dev = await getOnvifDeviceForCamera(cam);
  if (!dev.services?.ptz) return { ok: true };
  await dev.ptzStop();
  return { ok: true };
}

async function getPresets(cameraId) {
  const cam = getCameraById(cameraId);
  if (!cam) throw new Error('Câmera não encontrada.');
  const dev = await getOnvifDeviceForCamera(cam);
  if (!dev.services?.ptz || !dev.current_profile) return { presets: [] };

  return new Promise((resolve) => {
    dev.services.ptz.getPresets({ ProfileToken: dev.current_profile.token }, (err, result) => {
      if (err || !result?.data?.GetPresetsResponse?.Preset) {
        return resolve({ presets: [] });
      }
      const raw = [].concat(result.data.GetPresetsResponse.Preset);
      const presets = raw.map((p) => ({
        token: p?.$?.token || '',
        name: p?.Name || `Preset ${p?.$?.token || ''}`,
      })).filter((p) => p.token);
      resolve({ presets });
    });
  });
}

async function gotoPreset(cameraId, presetToken) {
  const cam = getCameraById(cameraId);
  if (!cam) throw new Error('Câmera não encontrada.');
  const dev = await getOnvifDeviceForCamera(cam);
  if (!dev.services?.ptz || !dev.current_profile) {
    throw new Error('PTZ não suportado nesta câmera.');
  }
  return new Promise((resolve, reject) => {
    dev.services.ptz.gotoPreset(
      { ProfileToken: dev.current_profile.token, PresetToken: String(presetToken), Speed: { x: 0.5, y: 0.5, z: 0.5 } },
      (err) => {
        if (err) return reject(err);
        resolve({ ok: true });
      }
    );
  });
}

module.exports = {
  getCapabilities,
  move,
  stop,
  getPresets,
  gotoPreset,
};
