const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ROOT_DIR, resolveBinary } = require('./utils');

let ort = null;
let ortLoadError = null;
try {
  if (process.env.DISABLE_AI !== '1') {
    ort = require('onnxruntime-node');
  } else {
    ortLoadError = 'AI disabled via DISABLE_AI=1';
  }
} catch (err) {
  ortLoadError = err.message;
}

const DEFAULT_MODELS_DIR = process.env.NVR_AI_MODELS_DIR
  ? path.resolve(process.env.NVR_AI_MODELS_DIR)
  : path.join(ROOT_DIR, 'models', 'ai');

const YOLO_MODEL_FILE = 'yolov8n.onnx';
const YUNET_MODEL_FILE = 'yunet.onnx';
const SFACE_MODEL_FILE = 'sface.onnx';

const COCO_CLASSES = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard', 'tennis racket', 'bottle',
  'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple', 'sandwich', 'orange',
  'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch', 'potted plant', 'bed',
  'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave', 'oven',
  'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush',
];

const ANIMAL_CLASSES = new Set(['bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'bear']);
const VEHICLE_CLASSES = new Set(['bicycle', 'car', 'motorcycle', 'bus', 'truck']);

const PT_LABELS = {
  person: 'Pessoa',
  bicycle: 'Bicicleta',
  car: 'Carro',
  motorcycle: 'Moto',
  bus: 'Ônibus',
  truck: 'Caminhão',
  bird: 'Pássaro',
  cat: 'Gato',
  dog: 'Cachorro',
  horse: 'Cavalo',
  sheep: 'Ovelha',
  cow: 'Vaca',
  bear: 'Urso',
};

function translateLabel(label) {
  return PT_LABELS[label] || label;
}

const REF_PTS = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

const DEFAULT_FACE_SIM_THRESHOLD = 0.42;
const DEFAULT_YOLO_CONF_THRESHOLD = 0.23;
const DEFAULT_YUNET_SCORE_THRESHOLD = 0.58;

// Reusable input tensors (safe because all ONNX inferences run through a single serialized queue)
const yoloInputBuf = new Float32Array(3 * 480 * 640);
const yunetInputBuf = new Float32Array(3 * 640 * 640);
const sfaceInputBuf = new Float32Array(3 * 112 * 112);

const state = {
  yoloSession: null,
  yunetSession: null,
  sfaceSession: null,
  loadPromise: null,
  queue: Promise.resolve(),
  modelsDir: DEFAULT_MODELS_DIR,
  loadedAt: null,
  lastInferenceAt: null,
  lastInferenceMs: 0,
  totalInferences: 0,
  lastError: ortLoadError || '',
};

function getModelsDir() {
  return process.env.NVR_AI_MODELS_DIR
    ? path.resolve(process.env.NVR_AI_MODELS_DIR)
    : DEFAULT_MODELS_DIR;
}

function getModelPaths() {
  const dir = getModelsDir();
  return {
    dir,
    yolo: path.join(dir, YOLO_MODEL_FILE),
    yunet: path.join(dir, YUNET_MODEL_FILE),
    sface: path.join(dir, SFACE_MODEL_FILE),
  };
}

function checkModelsExist() {
  const p = getModelPaths();
  return {
    dir: p.dir,
    yolo: fs.existsSync(p.yolo),
    yunet: fs.existsSync(p.yunet),
    sface: fs.existsSync(p.sface),
  };
}

function runFfmpegBuffer(input, outputArgs, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const ffmpeg = resolveBinary('ffmpeg');
    const isBuffer = Buffer.isBuffer(input);
    const inputArgs = isBuffer
      ? ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-f', 'image2pipe', '-i', 'pipe:0']
      : ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-i', String(input)];

    const child = spawn(ffmpeg, [...inputArgs, ...outputArgs, 'pipe:1'], {
      windowsHide: true,
      stdio: [isBuffer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('Timeout ao decodificar imagem para análise IA.'));
    }, timeoutMs);

    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const buf = Buffer.concat(outChunks);
      if (code !== 0 || buf.length === 0) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        return reject(new Error(msg || `FFmpeg encerrou com código ${code}`));
      }
      resolve(buf);
    });

    if (isBuffer) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function iou(a, b) {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return union > 0 ? inter / union : 0;
}

function nms(boxes, iouThresh = 0.45) {
  boxes.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of boxes) {
    if (kept.every((k) => k.cls !== box.cls || iou(k, box) < iouThresh)) {
      kept.push(box);
    }
  }
  return kept;
}

function decodeYolo(outData, confThresh = DEFAULT_YOLO_CONF_THRESHOLD) {
  const anchors = 6300;
  const boxes = [];
  for (let i = 0; i < anchors; i++) {
    let bestScore = 0;
    let bestCls = -1;
    for (let c = 0; c < 80; c++) {
      const s = outData[(4 + c) * anchors + i];
      if (s > bestScore) {
        bestScore = s;
        bestCls = c;
      }
    }
    if (bestScore >= confThresh) {
      const cx = outData[i];
      const cy = outData[anchors + i];
      const bw = outData[2 * anchors + i];
      const bh = outData[3 * anchors + i];
      boxes.push({
        cls: bestCls,
        label: COCO_CLASSES[bestCls] || String(bestCls),
        score: Number(bestScore.toFixed(3)),
        x1: Math.round(cx - bw / 2),
        y1: Math.round(cy - bh / 2),
        x2: Math.round(cx + bw / 2),
        y2: Math.round(cy + bh / 2),
      });
    }
  }
  return nms(boxes, 0.45);
}

function decodeYuNet(results, inputW = 640, inputH = 640, scoreThresh = DEFAULT_YUNET_SCORE_THRESHOLD) {
  const dets = [];
  for (const stride of [8, 16, 32]) {
    const cls = results[`cls_${stride}`].data;
    const obj = results[`obj_${stride}`].data;
    const bbox = results[`bbox_${stride}`].data;
    const kps = results[`kps_${stride}`].data;
    const cols = Math.floor(inputW / stride);
    const rows = Math.floor(inputH / stride);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const score = Math.sqrt(Math.max(0, Math.min(1, cls[idx])) * Math.max(0, Math.min(1, obj[idx])));
        if (score < scoreThresh) continue;
        const cx = (c + bbox[idx * 4]) * stride;
        const cy = (r + bbox[idx * 4 + 1]) * stride;
        const bw = Math.exp(bbox[idx * 4 + 2]) * stride;
        const bh = Math.exp(bbox[idx * 4 + 3]) * stride;
        const landmarks = [];
        for (let k = 0; k < 5; k++) {
          landmarks.push([(c + kps[idx * 10 + k * 2]) * stride, (r + kps[idx * 10 + k * 2 + 1]) * stride]);
        }
        dets.push({
          cls: 0,
          score: Number(score.toFixed(3)),
          x1: cx - bw / 2,
          y1: cy - bh / 2,
          x2: cx + bw / 2,
          y2: cy + bh / 2,
          landmarks,
        });
      }
    }
  }
  return nms(dets, 0.35);
}

function fitSimilarityTransform(srcPts, dstPts) {
  let sx = 0;
  let sy = 0;
  let dx = 0;
  let dy = 0;
  const n = srcPts.length;
  for (let i = 0; i < n; i++) {
    sx += srcPts[i][0];
    sy += srcPts[i][1];
    dx += dstPts[i][0];
    dy += dstPts[i][1];
  }
  sx /= n;
  sy /= n;
  dx /= n;
  dy /= n;

  let a = 0;
  let b = 0;
  let denom = 0;
  for (let i = 0; i < n; i++) {
    const ux = srcPts[i][0] - sx;
    const uy = srcPts[i][1] - sy;
    const vx = dstPts[i][0] - dx;
    const vy = dstPts[i][1] - dy;
    a += ux * vx + uy * vy;
    b += ux * vy - uy * vx;
    denom += ux * ux + uy * uy;
  }
  a /= denom || 1e-6;
  b /= denom || 1e-6;
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

function alignFace112Bgr(buf, imgW, imgH, landmarks, outBuf = sfaceInputBuf) {
  const { a, b, tx, ty } = fitSimilarityTransform(landmarks, REF_PTS);
  const det = a * a + b * b || 1e-6;
  const plane = 112 * 112;
  for (let y = 0; y < 112; y++) {
    for (let x = 0; x < 112; x++) {
      const u = x - tx;
      const v = y - ty;
      const sx = (a * u + b * v) / det;
      const sy = (-b * u + a * v) / det;
      const x0 = Math.max(0, Math.min(imgW - 1, Math.floor(sx)));
      const y0 = Math.max(0, Math.min(imgH - 1, Math.floor(sy)));
      const x1 = Math.min(imgW - 1, x0 + 1);
      const y1 = Math.min(imgH - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const fy = Math.max(0, Math.min(1, sy - y0));
      const outIdx = y * 112 + x;
      for (let c = 0; c < 3; c++) {
        const p00 = buf[(y0 * imgW + x0) * 3 + c];
        const p10 = buf[(y0 * imgW + x1) * 3 + c];
        const p01 = buf[(y1 * imgW + x0) * 3 + c];
        const p11 = buf[(y1 * imgW + x1) * 3 + c];
        outBuf[c * plane + outIdx] =
          (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
      }
    }
  }
  return outBuf;
}

function l2Normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum) || 1;
  return Array.from(vec, (v) => Number((v / norm).toFixed(6)));
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function readHeaderBytes(input, maxBytes = 65536) {
  if (Buffer.isBuffer(input)) return input.subarray(0, maxBytes);
  try {
    const fd = fs.openSync(String(input), 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const n = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function getImageDimensions(input) {
  const buf = readHeaderBytes(input);
  if (!buf || buf.length < 24) return { width: 1280, height: 720 };

  // PNG: signature + IHDR chunk
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16) || 1280,
      height: buf.readUInt32BE(20) || 720,
    };
  }

  // JPEG: walk markers until SOF0..SOF3
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i += 1;
      if (i >= buf.length) break;
      const marker = buf[i];
      i += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        continue;
      }
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)) {
        if (i + 7 <= buf.length) {
          const h = buf.readUInt16BE(i + 3);
          const w = buf.readUInt16BE(i + 5);
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        break;
      }
      i += segLen;
    }
  }

  return { width: 1280, height: 720 };
}

function unletterboxBox(box, srcW, srcH, targetW, targetH) {
  const safeW = srcW || 1280;
  const safeH = srcH || 720;
  const scale = Math.min(targetW / safeW, targetH / safeH);
  const contentW = safeW * scale;
  const contentH = safeH * scale;
  const padX = (targetW - contentW) / 2;
  const padY = (targetH - contentH) / 2;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const nx1 = clamp((box.x1 - padX) / contentW);
  const ny1 = clamp((box.y1 - padY) / contentH);
  const nx2 = clamp((box.x2 - padX) / contentW);
  const ny2 = clamp((box.y2 - padY) / contentH);
  return {
    x: Number(nx1.toFixed(4)),
    y: Number(ny1.toFixed(4)),
    w: Number(Math.max(0, nx2 - nx1).toFixed(4)),
    h: Number(Math.max(0, ny2 - ny1).toFixed(4)),
  };
}

function matchEmbedding(embedding, authorizedFaces = [], threshold = DEFAULT_FACE_SIM_THRESHOLD) {
  let bestSim = -1;
  let bestPerson = null;

  for (const person of authorizedFaces) {
    if (!person || person.active === false) continue;
    const vectors = Array.isArray(person.embeddings) ? person.embeddings : [];
    for (const vec of vectors) {
      const sim = cosineSimilarity(embedding, vec);
      if (sim > bestSim) {
        bestSim = sim;
        bestPerson = person;
      }
    }
  }

  const authorized = Boolean(bestPerson && bestSim >= threshold);
  return {
    authorized,
    similarity: bestSim > -1 ? Number(bestSim.toFixed(4)) : 0,
    matchId: authorized ? bestPerson.id : null,
    matchName: authorized ? bestPerson.name : null,
    matchRole: authorized ? (bestPerson.role_label || 'Autorizado') : null,
  };
}

async function ensureLoaded({ needFace = false } = {}) {
  if (!ort) {
    throw new Error(ortLoadError || 'onnxruntime-node não disponível.');
  }

  if (state.loadPromise) {
    await state.loadPromise;
  }

  const missingYolo = !state.yoloSession;
  const missingFace = needFace && (!state.yunetSession || !state.sfaceSession);
  if (!missingYolo && !missingFace) return;

  const paths = getModelPaths();
  state.modelsDir = paths.dir;
  const opts = { intraOpNumThreads: 2, interOpNumThreads: 1, logSeverityLevel: 3 };

  state.loadPromise = (async () => {
    try {
      if (!state.yoloSession) {
        if (!fs.existsSync(paths.yolo)) {
          throw new Error(`Modelo YOLOv8n não encontrado em ${paths.yolo}`);
        }
        state.yoloSession = await ort.InferenceSession.create(paths.yolo, opts);
      }
      if (needFace && !state.yunetSession) {
        if (!fs.existsSync(paths.yunet)) {
          throw new Error(`Modelo YuNet não encontrado em ${paths.yunet}`);
        }
        state.yunetSession = await ort.InferenceSession.create(paths.yunet, opts);
      }
      if (needFace && !state.sfaceSession) {
        if (!fs.existsSync(paths.sface)) {
          throw new Error(`Modelo SFace não encontrado em ${paths.sface}`);
        }
        state.sfaceSession = await ort.InferenceSession.create(paths.sface, opts);
      }
      state.loadedAt = Date.now();
      state.lastError = '';
    } catch (err) {
      state.lastError = err.message;
      throw err;
    } finally {
      state.loadPromise = null;
    }
  })();

  await state.loadPromise;
}

function enqueue(task) {
  const next = state.queue.then(task, task);
  state.queue = next.catch(() => {});
  return next;
}

async function runYoloOnRgb640(rgb, confThresh = DEFAULT_YOLO_CONF_THRESHOLD) {
  const plane = 480 * 640;
  if (!rgb || rgb.length < plane * 3) {
    throw new Error('Frame decodificado inválido para YOLOv8n.');
  }
  for (let i = 0; i < plane; i++) {
    yoloInputBuf[i] = rgb[i * 3] / 255;
    yoloInputBuf[plane + i] = rgb[i * 3 + 1] / 255;
    yoloInputBuf[2 * plane + i] = rgb[i * 3 + 2] / 255;
  }
  const out = await state.yoloSession.run({
    images: new ort.Tensor('float32', yoloInputBuf, [1, 3, 480, 640]),
  });
  return decodeYolo(out.output0.data, confThresh);
}

async function runYoloOnInput(input, confThresh = DEFAULT_YOLO_CONF_THRESHOLD, cropRect = null) {
  const vfFilter = cropRect
    ? `crop=${cropRect.w}:${cropRect.h}:${cropRect.x}:${cropRect.y},scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2`
    : 'scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2';
  const rgb = await runFfmpegBuffer(input, [
    '-vf', vfFilter,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
  ]);
  return runYoloOnRgb640(rgb, confThresh);
}

async function runYuNetAndSfaceOnInput(
  input,
  {
    scoreThresh = DEFAULT_YUNET_SCORE_THRESHOLD,
    maxFaces = 4,
    highResAlign = false,
    cropRect = null,
    frameSize = { width: 1280, height: 720 },
  } = {}
) {
  const vfFilter = cropRect
    ? `crop=${cropRect.w}:${cropRect.h}:${cropRect.x}:${cropRect.y},scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2`
    : 'scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2';

  const bgr640 = await runFfmpegBuffer(input, [
    '-vf', vfFilter,
    '-f', 'rawvideo',
    '-pix_fmt', 'bgr24',
  ]);
  const plane640 = 640 * 640;
  if (bgr640.length < plane640 * 3) {
    throw new Error('Frame decodificado inválido para YuNet.');
  }
  for (let i = 0; i < plane640; i++) {
    yunetInputBuf[i] = bgr640[i * 3];
    yunetInputBuf[plane640 + i] = bgr640[i * 3 + 1];
    yunetInputBuf[2 * plane640 + i] = bgr640[i * 3 + 2];
  }

  const ynOut = await state.yunetSession.run({
    input: new ort.Tensor('float32', yunetInputBuf, [1, 3, 640, 640]),
  });
  const detected = decodeYuNet(ynOut, 640, 640, scoreThresh)
    .sort((a, b) => ((b.x2 - b.x1) * (b.y2 - b.y1)) - ((a.x2 - a.x1) * (a.y2 - a.y1)))
    .slice(0, maxFaces);

  if (detected.length === 0) return [];

  let alignBuf = bgr640;
  let alignDim = 640;
  let coordScale = 1;
  if (highResAlign && !cropRect) {
    alignBuf = await runFfmpegBuffer(input, [
      '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease,pad=1280:1280:(ow-iw)/2:(oh-ih)/2',
      '-f', 'rawvideo',
      '-pix_fmt', 'bgr24',
    ]);
    alignDim = 1280;
    coordScale = 2;
  }

  const srcW = cropRect ? cropRect.w : frameSize.width;
  const srcH = cropRect ? cropRect.h : frameSize.height;

  const extracted = [];
  for (const face of detected) {
    const lms = coordScale === 1
      ? face.landmarks
      : face.landmarks.map(([x, y]) => [x * coordScale, y * coordScale]);
    alignFace112Bgr(alignBuf, alignDim, alignDim, lms, sfaceInputBuf);
    const out = await state.sfaceSession.run({
      data: new ort.Tensor('float32', sfaceInputBuf, [1, 3, 112, 112]),
    });
    const embedding = l2Normalize(out.fc1.data);

    const cropNorm = unletterboxBox(face, srcW, srcH, 640, 640);
    const normBox = mapCropNormBox(cropNorm, cropRect, frameSize);

    extracted.push({
      score: face.score,
      widthPx: Math.round((face.x2 - face.x1) * coordScale),
      heightPx: Math.round((face.y2 - face.y1) * coordScale),
      box: {
        x1: Math.round(face.x1 * coordScale),
        y1: Math.round(face.y1 * coordScale),
        x2: Math.round(face.x2 * coordScale),
        y2: Math.round(face.y2 * coordScale),
      },
      normBox,
      embedding,
    });
  }
  return extracted;
}

function mapCropNormBox(cropNorm, cropRect, frameSize) {
  if (!cropRect) return cropNorm;
  const fw = frameSize.width || 1280;
  const fh = frameSize.height || 720;
  return {
    x: Number(Math.max(0, Math.min(1, (cropRect.x + cropNorm.x * cropRect.w) / fw)).toFixed(4)),
    y: Number(Math.max(0, Math.min(1, (cropRect.y + cropNorm.y * cropRect.h) / fh)).toFixed(4)),
    w: Number(Math.max(0, Math.min(1, (cropNorm.w * cropRect.w) / fw)).toFixed(4)),
    h: Number(Math.max(0, Math.min(1, (cropNorm.h * cropRect.h) / fh)).toFixed(4)),
  };
}

function buildMotionZoomCropRect(focusRect, frameSize) {
  if (!focusRect || focusRect.w <= 0 || focusRect.h <= 0) return null;
  const fw = frameSize.width || 1280;
  const fh = frameSize.height || 720;
  const centerX = focusRect.x + focusRect.w / 2;
  const centerY = focusRect.y + focusRect.h / 2;
  const cw = Math.min(1, Math.max(focusRect.w * 2.4, 0.38));
  const ch = Math.min(1, Math.max(focusRect.h * 2.4, 0.42));
  const cx = Math.max(0, Math.min(1 - cw, centerX - cw / 2));
  const cy = Math.max(0, Math.min(1 - ch, centerY - ch / 2));
  const px = Math.max(0, Math.floor(cx * fw));
  const py = Math.max(0, Math.floor(cy * fh));
  const pw = Math.max(128, Math.min(fw - px, Math.ceil(cw * fw)));
  const ph = Math.max(96, Math.min(fh - py, Math.ceil(ch * fh)));
  if (pw >= fw * 0.92 && ph >= fh * 0.92) return null;
  return { x: px, y: py, w: pw, h: ph };
}

function buildPersonUpperCropRect(personNormBox, frameSize) {
  const fw = frameSize.width || 1280;
  const fh = frameSize.height || 720;
  const x = personNormBox.x;
  const y = personNormBox.y;
  const w = personNormBox.w;
  const h = personNormBox.h;

  // Auto-zoom onto upper body (head + shoulders) with gentle margin for deep-distance face detection
  const cx = Math.max(0, x - w * 0.12);
  const cy = Math.max(0, y - h * 0.08);
  const cw = Math.min(1 - cx, Math.max(w * 1.24, 0.14));
  const ch = Math.min(1 - cy, Math.max(h * 0.68, 0.22));

  const px = Math.max(0, Math.floor(cx * fw));
  const py = Math.max(0, Math.floor(cy * fh));
  const pw = Math.max(64, Math.min(fw - px, Math.ceil(cw * fw)));
  const ph = Math.max(64, Math.min(fh - py, Math.ceil(ch * fh)));
  return { x: px, y: py, w: pw, h: ph };
}

function deduplicateFaces(faces) {
  if (faces.length <= 1) return faces;
  const sorted = [...faces].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const f of sorted) {
    const fBox = {
      cls: 0,
      x1: f.normBox.x,
      y1: f.normBox.y,
      x2: f.normBox.x + f.normBox.w,
      y2: f.normBox.y + f.normBox.h,
    };
    const overlaps = kept.some((k) => {
      const kBox = {
        cls: 0,
        x1: k.normBox.x,
        y1: k.normBox.y,
        x2: k.normBox.x + k.normBox.w,
        y2: k.normBox.y + k.normBox.h,
      };
      return iou(fBox, kBox) >= 0.35;
    });
    if (!overlaps) kept.push(f);
  }
  return kept;
}

function buildSummary({ persons, animals, vehicles, faces }) {
  const parts = [];
  if (persons.length > 0) {
    parts.push(`${persons.length} ${persons.length === 1 ? 'pessoa' : 'pessoas'}`);
  }
  if (animals.length > 0) {
    parts.push(`${animals.length} ${animals.length === 1 ? 'animal' : 'animais'} (${animals.map((a) => translateLabel(a.label)).join(', ')})`);
  }
  if (vehicles.length > 0) {
    parts.push(`${vehicles.length} veículo(s) (${vehicles.map((v) => translateLabel(v.label)).join(', ')})`);
  }
  if (faces.length > 0) {
    const authNames = faces.filter((f) => f.authorized).map((f) => f.matchName);
    const unauthCount = faces.filter((f) => !f.authorized).length;
    if (authNames.length > 0) parts.push(`Autorizado: ${authNames.join(', ')}`);
    if (unauthCount > 0) parts.push(`${unauthCount} rosto(s) não autorizado(s)`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'Nenhum objeto relevante';
}

function analyzeImage(input, options = {}) {
  const {
    detectFaces = false,
    forceFace = false,
    authorizedFaces = [],
    minYoloConf = DEFAULT_YOLO_CONF_THRESHOLD,
    minFaceSim = DEFAULT_FACE_SIM_THRESHOLD,
    rgb640Buffer = null,
    frameSize: frameSizeOverride = null,
    focusRect = null,
    getHighResInput = null,
  } = options;

  return enqueue(async () => {
    const started = Date.now();
    await ensureLoaded({ needFace: Boolean(detectFaces) });

    let activeInput = input;
    let frameSize = frameSizeOverride || (activeInput ? getImageDimensions(activeInput) : { width: 1280, height: 720 });
    let activeCrop = null;

    let dets = rgb640Buffer
      ? await runYoloOnRgb640(rgb640Buffer, minYoloConf)
      : await runYoloOnInput(activeInput, minYoloConf);

    let withYoloNorm = (d) => ({
      ...d,
      ptLabel: translateLabel(d.label),
      normBox: activeCrop
        ? mapCropNormBox(unletterboxBox(d, activeCrop.w, activeCrop.h, 640, 480), activeCrop, frameSize)
        : unletterboxBox(d, frameSize.width, frameSize.height, 640, 480),
    });

    let persons = dets.filter((d) => d.label === 'person').map(withYoloNorm);
    let animals = dets.filter((d) => ANIMAL_CLASSES.has(d.label)).map(withYoloNorm);
    let vehicles = dets.filter((d) => VEHICLE_CLASSES.has(d.label)).map(withYoloNorm);

    // Distant-object zoom pass: if full-frame YOLO saw nothing and motion gave a localized hotspot, zoom into it
    if (
      persons.length === 0 &&
      animals.length === 0 &&
      vehicles.length === 0 &&
      focusRect &&
      focusRect.w < 0.58 &&
      focusRect.h < 0.58
    ) {
      if (!activeInput && typeof getHighResInput === 'function') {
        try {
          activeInput = await getHighResInput();
          if (activeInput) frameSize = getImageDimensions(activeInput);
        } catch {
          activeInput = null;
        }
      }
      if (activeInput) {
        const zoomCrop = buildMotionZoomCropRect(focusRect, frameSize);
        if (zoomCrop) {
          activeCrop = zoomCrop;
          dets = await runYoloOnInput(activeInput, Math.max(0.22, minYoloConf - 0.02), zoomCrop);
          persons = dets.filter((d) => d.label === 'person').map(withYoloNorm);
          animals = dets.filter((d) => ANIMAL_CLASSES.has(d.label)).map(withYoloNorm);
          vehicles = dets.filter((d) => VEHICLE_CLASSES.has(d.label)).map(withYoloNorm);
        }
      }
    }

    const hasPerson = persons.length > 0;
    const hasAnimal = animals.length > 0;
    const hasVehicle = vehicles.length > 0;

    let faces = [];
    if (detectFaces && (hasPerson || forceFace)) {
      if (!activeInput && typeof getHighResInput === 'function') {
        try {
          activeInput = await getHighResInput();
          if (activeInput) frameSize = getImageDimensions(activeInput);
        } catch {
          activeInput = null;
        }
      }
      if (activeInput) {
        let rawFaces = [];
        if (persons.length > 0 && frameSize.width >= 640) {
          const sortedPersons = [...persons]
            .sort((a, b) => (b.normBox.w * b.normBox.h) - (a.normBox.w * a.normBox.h))
            .slice(0, 3);
          for (const p of sortedPersons) {
            const useWhole = p.normBox.w > 0.78 && p.normBox.h > 0.78;
            const cropRect = useWhole ? null : buildPersonUpperCropRect(p.normBox, frameSize);
            const cropFaces = await runYuNetAndSfaceOnInput(activeInput, {
              scoreThresh: 0.54,
              maxFaces: 2,
              highResAlign: false,
              cropRect,
              frameSize,
            });
            rawFaces.push(...cropFaces);
          }
          rawFaces = deduplicateFaces(rawFaces);
        }

        if (rawFaces.length === 0 && forceFace) {
          rawFaces = await runYuNetAndSfaceOnInput(activeInput, {
            scoreThresh: DEFAULT_YUNET_SCORE_THRESHOLD,
            maxFaces: 4,
            highResAlign: false,
            frameSize,
          });
        }

        faces = rawFaces.map((f) => {
          const match = matchEmbedding(f.embedding, authorizedFaces, minFaceSim);
          return {
            score: f.score,
            widthPx: f.widthPx,
            heightPx: f.heightPx,
            box: f.box,
            normBox: f.normBox,
            ...match,
          };
        });
      }
    }

    const elapsedMs = Date.now() - started;
    state.lastInferenceAt = Date.now();
    state.lastInferenceMs = elapsedMs;
    state.totalInferences += 1;

    return {
      ok: true,
      elapsedMs,
      frameSize,
      hasPerson,
      hasAnimal,
      hasVehicle,
      persons,
      animals,
      vehicles,
      faces,
      authorizedMatches: faces.filter((f) => f.authorized),
      unauthorizedFaces: faces.filter((f) => !f.authorized),
      summary: buildSummary({ persons, animals, vehicles, faces }),
    };
  });
}

function analyzeRgb640(rgb640Buffer, options = {}) {
  return analyzeImage(null, { ...options, rgb640Buffer });
}

function extractFaceFromBuffer(input) {
  return enqueue(async () => {
    const started = Date.now();
    await ensureLoaded({ needFace: true });

    const frameSize = getImageDimensions(input);
    const rawFaces = await runYuNetAndSfaceOnInput(input, {
      scoreThresh: 0.55,
      maxFaces: 5,
      highResAlign: true,
      frameSize,
    });
    if (rawFaces.length === 0) {
      return {
        ok: false,
        error: 'Nenhum rosto nítido detectado na imagem. Use uma foto de frente e bem iluminada.',
      };
    }

    const primary = rawFaces[0];
    let thumbnailBuffer = null;
    try {
      thumbnailBuffer = await runFfmpegBuffer(input, [
        '-vf', 'scale=320:320:force_original_aspect_ratio=decrease',
        '-f', 'image2',
        '-vcodec', 'mjpeg',
        '-q:v', '4',
      ]);
    } catch {
      thumbnailBuffer = Buffer.isBuffer(input) ? input : null;
    }

    state.lastInferenceAt = Date.now();
    state.lastInferenceMs = Date.now() - started;
    state.totalInferences += 1;

    return {
      ok: true,
      elapsedMs: state.lastInferenceMs,
      faceScore: primary.score,
      faceCount: rawFaces.length,
      widthPx: primary.widthPx,
      heightPx: primary.heightPx,
      embedding: primary.embedding,
      thumbnailBuffer,
    };
  });
}

function getStatus() {
  const models = checkModelsExist();
  return {
    available: Boolean(ort) && models.yolo,
    faceAvailable: Boolean(ort) && models.yunet && models.sface,
    ortLoaded: Boolean(ort),
    models,
    loaded: Boolean(state.yoloSession),
    faceModelsLoaded: Boolean(state.yunetSession && state.sfaceSession),
    loadedAt: state.loadedAt,
    lastInferenceAt: state.lastInferenceAt,
    lastInferenceMs: state.lastInferenceMs,
    totalInferences: state.totalInferences,
    lastError: state.lastError || '',
  };
}

module.exports = {
  COCO_CLASSES,
  ANIMAL_CLASSES,
  VEHICLE_CLASSES,
  translateLabel,
  DEFAULT_FACE_SIM_THRESHOLD,
  analyzeImage,
  analyzeRgb640,
  extractFaceFromBuffer,
  matchEmbedding,
  cosineSimilarity,
  getStatus,
};
