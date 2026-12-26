/**
 * Acompanha cada pessoa/veículo/animal entre as análises da IA e avalia a linha virtual e as áreas.
 * Coordenadas normalizadas (0..1). O ponto usado nas regras é o pé: centro da base do quadrado.
 */
const ASPECT = 16 / 9;
const TRACK_TTL_MS = 4000;
const LINE_MARGIN = 0.012; // folga para quem fica parado em cima da linha não disparar várias vezes
const REARM_MS = 30000;
const MAX_RULES = 8;

const foot = (box) => ({ x: box.x + box.w / 2, y: Math.min(1, box.y + box.h) });
const dist = (a, b) => Math.hypot((a.x - b.x) * ASPECT, a.y - b.y);

function cross(a, b, p) {
  return (b.x - a.x) * ASPECT * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) * ASPECT;
}

function segmentsIntersect(p1, p2, q1, q2) {
  return cross(q1, q2, p1) * cross(q1, q2, p2) < 0 && cross(p1, p2, q1) * cross(p1, p2, q2) < 0;
}

function pointInPolygon(p, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Valida o que veio do navegador/banco. Retorna null se não houver nenhuma regra utilizável. */
function parseRules(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!data || typeof data !== 'object') return null;
  const pt = (p) => {
    if (!p || typeof p !== 'object') return null;
    const x = Number(p.x);
    const y = Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const c = (v) => Number(Math.max(0, Math.min(1, v)).toFixed(4));
    return { x: c(x), y: c(y) };
  };
  const lines = (Array.isArray(data.lines) ? data.lines : [])
    .map((l) => ({ a: pt(l && l.a), b: pt(l && l.b) }))
    .filter((l) => l.a && l.b && dist(l.a, l.b) >= 0.03)
    .slice(0, MAX_RULES);
  const areas = (Array.isArray(data.areas) ? data.areas : [])
    .map((a) => ({ points: (Array.isArray(a && a.points) ? a.points : []).map(pt).filter(Boolean).slice(0, 20) }))
    .filter((a) => a.points.length >= 3)
    .slice(0, MAX_RULES);
  return lines.length + areas.length > 0 ? { lines, areas } : null;
}

class AiTracker {
  constructor() {
    this.tracks = [];
    this.nextId = 1;
    this.lastAt = 0;
  }

  /**
   * @param dets [{ kind, label, rawLabel, score, box }]
   * @param at instante em que a imagem foi capturada (não quando a análise terminou)
   * @returns trilhas vistas nesta imagem, ou null se ela for mais antiga que a última analisada
   */
  update(dets, at) {
    if (at <= this.lastAt) return null;
    this.lastAt = at;
    this.tracks = this.tracks.filter((t) => at - t.at <= TRACK_TTL_MS);

    const pairs = [];
    dets.forEach((d, di) => {
      const f = foot(d.box);
      for (const t of this.tracks) {
        if (t.kind !== d.kind) continue;
        const dt = (at - t.at) / 1000;
        const limit = Math.min(0.45, 0.05 + 0.25 * dt + 0.5 * Math.max(d.box.h, t.box.h));
        const k = Math.min(dt, 1);
        const predicted = { x: t.foot.x + t.vx * k, y: t.foot.y + t.vy * k };
        const cost = Math.min(dist(f, t.foot), dist(f, predicted));
        if (cost <= limit) pairs.push({ di, t, cost });
      }
    });
    pairs.sort((a, b) => a.cost - b.cost);

    const usedDet = new Set();
    const usedTrack = new Set();
    const seen = [];
    for (const { di, t } of pairs) {
      if (usedDet.has(di) || usedTrack.has(t)) continue;
      usedDet.add(di);
      usedTrack.add(t);
      const d = dets[di];
      const f = foot(d.box);
      const dt = Math.max(0.1, (at - t.at) / 1000);
      t.vx = (f.x - t.foot.x) / dt;
      t.vy = (f.y - t.foot.y) / dt;
      Object.assign(t, { label: d.label, rawLabel: d.rawLabel, score: d.score, box: d.box, foot: f, at });
      t.hits += 1;
      t.history.push({ at, foot: f });
      if (t.history.length > 12) t.history.shift();
      seen.push(t);
    }
    dets.forEach((d, di) => {
      if (usedDet.has(di)) return;
      const f = foot(d.box);
      const t = {
        id: this.nextId++, kind: d.kind, label: d.label, rawLabel: d.rawLabel, score: d.score, box: d.box,
        foot: f, at, firstAt: at, vx: 0, vy: 0, hits: 1, history: [{ at, foot: f }],
        identity: null, lineAnchors: [], insideAreas: [], ruleHits: {}, ruleHitAt: 0,
      };
      this.tracks.push(t);
      seen.push(t);
    });
    return seen;
  }

  /** Quem acabou de cruzar uma linha ou entrar numa área: [{ track, type, index }] */
  evaluateRules(seen, rules) {
    const events = [];
    if (!rules) return events;
    const fire = (t, type, index) => {
      const key = `${type}${index}`;
      if (t.ruleHits[key] && t.at - t.ruleHits[key] < REARM_MS) return;
      t.ruleHits[key] = t.at;
      t.ruleHitAt = t.at;
      events.push({ track: t, type, index });
    };
    for (const t of seen) {
      rules.lines.forEach((l, i) => {
        const off = Math.abs(cross(l.a, l.b, t.foot)) / dist(l.a, l.b);
        if (off < LINE_MARGIN) return; // em cima da linha: espera definir o lado
        const anchor = t.lineAnchors[i];
        t.lineAnchors[i] = t.foot;
        if (anchor && segmentsIntersect(anchor, t.foot, l.a, l.b)) fire(t, 'line', i);
      });
      if (t.hits < 2) continue; // área: confirma em duas imagens para não disparar com detecção solta
      rules.areas.forEach((a, i) => {
        const inside = pointInPolygon(t.foot, a.points);
        if (inside && !t.insideAreas[i]) fire(t, 'area', i);
        t.insideAreas[i] = inside;
      });
    }
    return events;
  }

  /** Liga um rosto (de uma foto HD, um pouco mais antiga) à pessoa que estava naquele ponto naquele instante. */
  findPersonAt(box, at) {
    const people = this.tracks.filter((t) => t.kind === 'person');
    const f = foot(box);
    let best = null;
    let bestCost = 0.18 + 0.3 * box.h;
    for (const t of people) {
      const near = t.history.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a));
      if (Math.abs(near.at - at) > 3000) continue;
      const cost = dist(near.foot, f);
      if (cost < bestCost) {
        best = t;
        bestCost = cost;
      }
    }
    return best;
  }
}

module.exports = { AiTracker, parseRules, pointInPolygon, segmentsIntersect };
