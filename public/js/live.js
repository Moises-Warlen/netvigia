(() => {
  const { api, hasPerm, toast, initShell } = window.NVR;

  let cameras = [];
  let layout = localStorage.getItem('nvr_layout') || '2x2';
  let currentPage = 0;
  let qualityMode = localStorage.getItem('nvr_quality_mode') || 'auto'; // 'auto' | 'sd' | 'hd'
  let fullscreenCamId = null;
  let webrtcCfg = { preferWebRtc: true, ultraLowLatency: false, mediamtxReady: false, iceServers: [] };

  const tilesMap = new Map();   // cameraId -> tile DOM element
  const players = new Map();    // cameraId -> player que está na tela
  const pending = new Map();    // cameraId -> conexão WebRTC sendo preparada em segundo plano
  const rtcRetry = new Map();   // "cameraId:quality" -> { fails, nextAt } (evita ficar trocando de player em loop)

  // Fluidez x atraso: quanto o navegador segura de vídeo antes de exibir (absorve oscilação do Wi-Fi)
  const SMOOTH_MS = { realtime: 0, balanced: 300, stable: 1000 };
  let smoothMode = localStorage.getItem('nvr_smooth_mode') || '';
  const lastRtcAttempt = new Map();
  // hls.latency não conta o tempo de fechar o segmento no servidor (medido com vídeo sincronizado)
  const HLS_EXTRA_DELAY_MS = 1000;
  const STALL_WARN_MS = 4000;
  const STALL_RECONNECT_MS = 7000;
  const RTC_TIMEOUT_MS = 15000;
  const HLS_COVER_MS = 5000;
  const ptzChecked = new Set(); // cameraIds already probed for PTZ

  const mosaicGrid = document.getElementById('mosaicGrid');
  const pageControls = document.getElementById('pageControls');
  const liveSummaryChip = document.getElementById('liveSummaryChip');
  const recSummaryChip = document.getElementById('recSummaryChip');
  const engineModeChip = document.getElementById('engineModeChip');
  const autoQualityBtn = document.getElementById('toggleAutoQualityBtn');

  function getPageSize() {
    if (layout === '1x1') return 1;
    if (layout === '2x2') return 4;
    return 9;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function setIconText(el, ico, text) {
    const key = `${ico}|${text}`;
    if (el.dataset.iconText === key && el.firstElementChild) return;
    el.dataset.iconText = key;
    el.textContent = text;
    const i = document.createElement('i');
    i.className = `ico ico-${ico}`;
    el.prepend(i);
  }

  function desiredQualityForCamera(cam) {
    if (fullscreenCamId === cam.id || qualityMode === 'hd') {
      return 'main';
    }
    const rt = cam.runtime || {};
    // Câmera não entregou o SD (algumas só aceitam 1 conexão): usa o HD até a próxima tentativa
    if (rtcBlocked(cam.id, 'sub') && !rt.hasSubHls && !rtcBlocked(cam.id, 'main')) {
      return 'main';
    }
    if (!rt.subRunning && !rt.hasSubHls && !rt.hasWebRtcSub) {
      return 'main';
    }
    if (qualityMode === 'sd') {
      return 'sub';
    }
    return layout === '1x1' ? 'main' : 'sub';
  }

  function updateQualityButtonUi() {
    if (!autoQualityBtn) return;
    if (qualityMode === 'sd') {
      autoQualityBtn.textContent = 'Modo Leve: SD (HD só Tela Cheia)';
      autoQualityBtn.classList.add('active');
    } else if (qualityMode === 'hd') {
      autoQualityBtn.textContent = 'Qualidade: Forçar HD';
      autoQualityBtn.classList.add('active');
    } else {
      autoQualityBtn.textContent = 'Dual Stream: Auto (SD/HD)';
      autoQualityBtn.classList.remove('active');
    }
  }

  function currentBufferMs() {
    if (smoothMode in SMOOTH_MS) return SMOOTH_MS[smoothMode];
    return webrtcCfg.ultraLowLatency ? SMOOTH_MS.realtime : SMOOTH_MS.balanced;
  }

  function applyJitterBuffer(receiver) {
    const ms = currentBufferMs();
    try {
      // jitterBufferTarget é em MILISSEGUNDOS; playoutDelayHint (antigo) é em SEGUNDOS
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = ms;
      else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = ms / 1000;
    } catch {}
  }

  function rtcBlocked(camId, quality) {
    const r = rtcRetry.get(`${camId}:${quality}`);
    return Boolean(r && Date.now() < r.nextAt);
  }

  function markRtcFailure(camId, quality) {
    const key = `${camId}:${quality}`;
    const fails = (rtcRetry.get(key)?.fails || 0) + 1;
    const waitMs = Math.min(300000, 20000 * Math.pow(2, fails - 1));
    rtcRetry.set(key, { fails, nextAt: Date.now() + waitMs });
  }

  function clearRtcRetry(camId) {
    rtcRetry.delete(`${camId}:main`);
    rtcRetry.delete(`${camId}:sub`);
  }

  function releaseEntry(p) {
    (p.timers || []).forEach(clearTimeout);
    if (p.hls) {
      try { p.hls.destroy(); } catch {}
    }
    if (p.pc) {
      p.pc.onconnectionstatechange = null;
      p.pc.ontrack = null;
      try { p.pc.close(); } catch {}
    }
    if (p.probeVideo) p.probeVideo.srcObject = null;
    if (p.sessionUrl) {
      fetch(p.sessionUrl, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
    }
  }

  function cancelPending(camId) {
    const p = pending.get(camId);
    if (!p) return;
    pending.delete(camId);
    p.cancelled = true;
    releaseEntry(p);
  }

  // keepFrame: solta a conexão antiga sem apagar o último quadro (a nova já vai assumir o <video>)
  function destroyPlayer(camId, { keepFrame = false } = {}) {
    if (!keepFrame) cancelPending(camId);
    const p = players.get(camId);
    if (!p) return;
    players.delete(camId);
    releaseEntry(p);
    if (p.videoEl && !keepFrame) {
      p.videoEl.srcObject = null;
      p.videoEl.removeAttribute('src');
    }
  }

  function promotePending(cam, entry) {
    if (pending.get(cam.id) !== entry || entry.cancelled) return;
    pending.delete(cam.id);
    entry.timers.forEach(clearTimeout);
    entry.timers = [];
    destroyPlayer(cam.id, { keepFrame: true });
    entry.videoEl.removeAttribute('src');
    entry.videoEl.srcObject = entry.stream;
    entry.probeVideo.srcObject = null;
    entry.connecting = false;
    entry.promotedAt = Date.now();
    entry.lastFrameAt = Date.now();
    players.set(cam.id, entry);
    entry.videoEl.play().catch(() => {});
    rtcRetry.delete(`${cam.id}:${entry.quality}`);

    const tile = tilesMap.get(cam.id);
    if (tile) {
      updateTileProtocolBadge(tile, 'webrtc', entry.quality);
      updateTileOverlay(cam, tile.querySelector('[data-role="overlay"]'));
    }
  }

  /**
   * Prepara o WebRTC em segundo plano e só troca o player quando a imagem nova já chegou.
   * Assim mudar SD/HD, reconectar ou voltar do HLS não deixa a tela preta.
   */
  async function startWebRtcPlayer(cam, videoEl, quality) {
    cancelPending(cam.id);
    const entry = {
      mode: 'webrtc',
      quality,
      pc: null,
      hls: null,
      sessionUrl: '',
      videoEl,
      stream: new MediaStream(),
      probeVideo: document.createElement('video'),
      connecting: true,
      cancelled: false,
      timers: [],
      stats: {},
    };
    entry.probeVideo.muted = true;
    entry.probeVideo.playsInline = true;
    pending.set(cam.id, entry);

    const fail = () => {
      if (pending.get(cam.id) !== entry) return;
      cancelPending(cam.id);
      markRtcFailure(cam.id, quality);
      const active = players.get(cam.id);
      if (!active || active.dead) startHlsPlayer(cam, videoEl, quality);
    };

    entry.timers.push(setTimeout(fail, RTC_TIMEOUT_MS));
    // Se demorar e não houver nada na tela, mostra o HLS enquanto o WebRTC continua tentando
    entry.timers.push(setTimeout(() => {
      const active = players.get(cam.id);
      if (pending.get(cam.id) === entry && (!active || active.dead)) startHlsPlayer(cam, videoEl, quality);
    }, HLS_COVER_MS));

    try {
      const pc = new RTCPeerConnection({ iceServers: webrtcCfg.iceServers || [] });
      entry.pc = pc;

      pc.addTransceiver('video', { direction: 'recvonly' });
      if (cam.audio_enabled) {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }

      entry.probeVideo.addEventListener('loadeddata', () => promotePending(cam, entry), { once: true });

      pc.ontrack = (ev) => {
        if (ev.receiver) applyJitterBuffer(ev.receiver);
        entry.stream.addTrack(ev.track);
        entry.probeVideo.srcObject = entry.stream;
        entry.probeVideo.play().catch(() => {});
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === 'connected') {
          // Navegadores que não decodificam vídeo fora da página: assume mesmo assim
          entry.timers.push(setTimeout(() => promotePending(cam, entry), 6000));
        } else if (st === 'failed' || st === 'closed') {
          if (pending.get(cam.id) === entry) {
            fail();
          } else if (players.get(cam.id) === entry) {
            entry.dead = true; // mantém o último quadro; o próximo ciclo reconecta
            if (Date.now() - entry.promotedAt < 15000) markRtcFailure(cam.id, quality);
          }
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const isLocalHost = /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(window.location.hostname);
      const iceWaitMs = isLocalHost ? 250 : 800;

      // Wait briefly for ICE gathering for fast LAN/STUN handshake
      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const t = setTimeout(resolve, iceWaitMs);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(t);
            resolve();
          }
        };
      });

      if (entry.cancelled) return;

      const resp = await fetch(`/api/webrtc/${cam.id}/${quality}/whep`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });

      if (!resp.ok) {
        throw new Error(`WHEP HTTP ${resp.status}`);
      }

      const loc = resp.headers.get('location');
      if (loc) entry.sessionUrl = loc;
      const answerSdp = await resp.text();
      if (entry.cancelled) {
        // Cancelado enquanto negociava: encerra a sessão para não ficar puxando vídeo à toa
        if (loc) fetch(loc, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        return;
      }

      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch {
      fail();
    }
  }

  /** Mede o que o navegador está exibindo de verdade e detecta imagem parada. */
  async function updateRtcStats(entry) {
    if (!entry.pc || entry.dead) return;
    let report;
    try { report = await entry.pc.getStats(); } catch { return; }
    const now = Date.now();
    report.forEach((r) => {
      if (r.type === 'candidate-pair' && r.nominated && Number.isFinite(r.currentRoundTripTime)) {
        entry.stats.rttMs = Math.round(r.currentRoundTripTime * 1000);
      }
      if (r.type !== 'inbound-rtp' || r.kind !== 'video') return;
      const prev = entry.prevRtp;
      if (!prev || r.framesDecoded > prev.framesDecoded) entry.lastFrameAt = now;
      if (prev && now > prev.at) {
        const emitted = r.jitterBufferEmittedCount - prev.emitted;
        if (emitted > 0) entry.stats.bufferMs = Math.round(((r.jitterBufferDelay - prev.delay) / emitted) * 1000);
        const lost = Math.max(0, r.packetsLost - prev.lost);
        const recv = Math.max(0, r.packetsReceived - prev.recv);
        entry.stats.lossPct = lost + recv > 0 ? (lost / (lost + recv)) * 100 : 0;
        entry.stats.fps = Math.round(((r.framesDecoded - prev.framesDecoded) * 1000) / (now - prev.at));
      }
      entry.prevRtp = {
        at: now,
        framesDecoded: r.framesDecoded || 0,
        emitted: r.jitterBufferEmittedCount || 0,
        delay: r.jitterBufferDelay || 0,
        lost: r.packetsLost || 0,
        recv: r.packetsReceived || 0,
      };
    });
  }

  function stalledMs(entry) {
    if (!entry || entry.mode !== 'webrtc' || !entry.lastFrameAt) return 0;
    return Date.now() - entry.lastFrameAt;
  }

  function startHlsPlayer(cam, videoEl, quality) {
    const runtime = cam.runtime || {};
    const streamReady = quality === 'sub' ? (runtime.hasSubHls || runtime.hasMainHls) : runtime.hasMainHls;
    if (!streamReady) return;
    destroyPlayer(cam.id, { keepFrame: true });
    videoEl.srcObject = null;

    const url = `/hls/${cam.id}/${quality}/index.m3u8`;
    const entry = {
      mode: 'hls',
      quality,
      pc: null,
      hls: null,
      sessionUrl: '',
      videoEl,
      connecting: false,
      fallbackTimer: null,
    };

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        lowLatencyMode: false,
        liveSyncDurationCount: currentBufferMs() >= 1000 ? 4 : 3,
        liveMaxLatencyDurationCount: 7,
        maxBufferLength: 20,
        backBufferLength: 2,
        maxBufferHole: 0.6,
        highBufferWatchdogPeriod: 2,
        nudgeMaxRetry: 5,
        enableWorker: true,
      });
      hls.loadSource(url);
      hls.attachMedia(videoEl);
      entry.hls = hls;
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        videoEl.play().catch(() => {});
      });
      hls.on(window.Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) {
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
            setTimeout(() => {
              if (players.get(cam.id)?.hls === hls) hls.startLoad();
            }, 2000);
          } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            destroyPlayer(cam.id);
          }
        }
      });
      players.set(cam.id, entry);
    } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = url;
      videoEl.play().catch(() => {});
      players.set(cam.id, entry);
    }

    const tile = tilesMap.get(cam.id);
    if (tile) updateTileProtocolBadge(tile, 'hls', quality);
  }

  function ensureStreamAttached(cam, videoEl, quality) {
    if (!cam.enabled) return;
    const runtime = cam.runtime || {};

    const canWebRtc = Boolean(
      webrtcCfg.preferWebRtc &&
      webrtcCfg.mediamtxReady &&
      window.RTCPeerConnection &&
      (quality === 'sub' ? (runtime.hasWebRtcSub || runtime.hasWebRtc) : runtime.hasWebRtc)
    );
    const canHls = Boolean(quality === 'sub' ? (runtime.hasSubHls || runtime.hasMainHls) : runtime.hasMainHls);

    const active = players.get(cam.id);
    const activeOk = Boolean(active && !active.dead && active.quality === quality && active.videoEl === videoEl);
    const frozen = activeOk && cam.status === 'online' && !document.hidden && stalledMs(active) > STALL_RECONNECT_MS;

    const candidate = pending.get(cam.id);
    if (candidate) {
      if (candidate.quality === quality && candidate.videoEl === videoEl) return;
      cancelPending(cam.id);
    }
    if (activeOk && active.mode === 'webrtc' && !frozen) return;

    // Sem HLS para cobrir, tenta de novo rápido; com HLS rodando, respeita a espera crescente
    if (canWebRtc && (!rtcBlocked(cam.id, quality) || !canHls)) {
      const last = lastRtcAttempt.get(cam.id) || 0;
      if (Date.now() - last < 3000 && last > 0 && active) return;
      lastRtcAttempt.set(cam.id, Date.now());
      startWebRtcPlayer(cam, videoEl, quality);
      return;
    }
    if (canHls && (!activeOk || frozen)) {
      startHlsPlayer(cam, videoEl, quality);
    }
  }

  function updateTileProtocolBadge(tile, protoMode, quality) {
    const qEl = tile.querySelector('[data-role="qual-badge"]');
    if (qEl) {
      qEl.className = `badge ${quality === 'main' ? 'badge-hd' : 'badge-sd'}`;
      qEl.textContent = quality === 'main' ? 'HD' : 'SD';
    }
    const pEl = tile.querySelector('[data-role="proto-badge"]');
    if (pEl) {
      if (protoMode === 'webrtc') {
        pEl.className = 'badge badge-webrtc';
        pEl.textContent = 'WebRTC';
      } else {
        pEl.className = 'badge badge-sd';
        pEl.textContent = 'HLS';
      }
    }
  }

  function updateTileTelemetry(tile, cam, rt) {
    const tel = tile.querySelector('[data-role="telemetry"]');
    if (!tel) return;
    if (!cam.enabled || cam.status !== 'online') {
      tel.textContent = cam.status === 'connecting' ? 'Conectando...' : 'Desconectada';
      return;
    }
    const player = players.get(cam.id);
    const video = tile.querySelector('video');
    const parts = [];
    if (video && video.videoWidth) parts.push(`${video.videoWidth}x${video.videoHeight}`);
    else if (rt.resolution) parts.push(rt.resolution);
    if (player && player.mode === 'webrtc') {
      const s = player.stats || {};
      if (Number.isFinite(s.fps)) parts.push(`${s.fps} fps`);
      if (Number.isFinite(s.bufferMs)) parts.push(`buffer ${s.bufferMs} ms`);
      if (s.lossPct >= 0.5) parts.push(`perda ${s.lossPct.toFixed(1)}%`);
    } else if (player && player.hls && Number.isFinite(player.hls.latency) && player.hls.latency > 0) {
      parts.push(`atraso ${player.hls.latency.toFixed(1)} s`);
    }
    if (player) tel.classList.toggle('warn', (player.stats?.lossPct || 0) >= 2 || stalledMs(player) > STALL_WARN_MS);
    tel.textContent = parts.join(' • ') || '--';
  }

  function updateTileAiBadge(tile, cam, rt) {
    const el = tile.querySelector('[data-role="ai-badge"]');
    if (!el) return;
    const aiMode = rt?.aiMode || cam.ai_mode || 'off';
    if (aiMode === 'off' || !cam.enabled) {
      el.className = 'badge hidden';
      el.textContent = '';
      return;
    }
    if (rt?.aiFaceLabel) {
      el.className = `badge ${rt.aiFaceAuthorized ? 'badge-hd' : 'badge-rec'}`;
      setIconText(el, rt.aiFaceAuthorized ? 'user' : 'triangle-alert', rt.aiFaceLabel);
      return;
    }
    if (rt?.aiPersonDetected) {
      el.className = 'badge badge-motion';
      setIconText(el, 'person-standing', 'PESSOA');
      return;
    }
    if (rt?.aiVehicleDetected) {
      const vLbl = Array.isArray(rt.aiVehicleLabels) && rt.aiVehicleLabels.length > 0
        ? rt.aiVehicleLabels.join(', ').toUpperCase()
        : 'VEÍCULO';
      const vIcon = /MOTO/i.test(vLbl) ? 'bike' : 'car';
      el.className = 'badge badge-hd';
      setIconText(el, vIcon, vLbl);
      return;
    }
    if (rt?.aiAnimalDetected) {
      el.className = 'badge badge-sd';
      setIconText(el, 'paw-print', 'ANIMAL');
      return;
    }
    el.className = 'badge badge-watch';
    setIconText(el, 'scan-face', (aiMode === 'person_face' || aiMode === 'all_face') ? 'IA+ROSTO' : (aiMode === 'all' ? 'IA TOTAL' : 'IA'));
  }

  // ---------------- Quadrados da IA sincronizados com o vídeo ----------------
  // O servidor informa a idade da imagem analisada; aqui desenhamos a posição do instante que está NA TELA,
  // que é mais antigo que o "agora" por causa do buffer do vídeo.
  const aiTracks = new Map(); // cameraId -> Map(trackId -> { samples: [{ t, box }], det, endedAt })
  const AI_HISTORY_MS = 20000;

  function videoDelayMs(cam) {
    const p = players.get(cam.id);
    if (p && p.mode === 'hls') {
      const lat = p.hls && Number.isFinite(p.hls.latency) && p.hls.latency > 0 ? p.hls.latency : 5;
      return lat * 1000 + HLS_EXTRA_DELAY_MS;
    }
    const buf = p && p.stats && Number.isFinite(p.stats.bufferMs) ? p.stats.bufferMs : currentBufferMs();
    return buf;
  }

  function ingestAiOverlay(cams, receivedAt) {
    for (const cam of cameras) {
      const data = cams[cam.id];
      let tracks = aiTracks.get(cam.id);
      if (!data) continue;
      if (!tracks) aiTracks.set(cam.id, (tracks = new Map()));
      const t = receivedAt - data.ageMs;
      const present = new Set();
      for (const det of data.items) {
        present.add(det.id);
        let tr = tracks.get(det.id);
        if (!tr) tracks.set(det.id, (tr = { samples: [], det, endedAt: 0 }));
        tr.det = det;
        tr.endedAt = 0;
        const last = tr.samples[tr.samples.length - 1];
        // A mesma análise chega em várias consultas; só guarda imagem nova
        if (!last || t - last.t > 150) tr.samples.push({ t, box: det.box });
      }
      for (const [id, tr] of tracks) {
        const last = tr.samples[tr.samples.length - 1];
        if (!present.has(id) && !tr.endedAt && t - last.t > 150) tr.endedAt = t;
        if (receivedAt - last.t > AI_HISTORY_MS) tracks.delete(id);
        else while (tr.samples.length > 60) tr.samples.shift();
      }
    }
  }

  function boxAt(tr, t) {
    const S = tr.samples;
    const first = S[0];
    const last = S[S.length - 1];
    if (t < first.t - 250) return null;
    if (t <= first.t) return first.box;
    const mix = (a, b, k) => ({
      x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k,
    });
    if (t >= last.t) {
      const over = t - last.t;
      const prev = S.length > 1 ? S[S.length - 2] : null;
      const gap = prev ? last.t - prev.t : 700;
      const hold = tr.endedAt ? 250 : Math.min(3000, Math.max(2200, gap * 1.6 + 600));
      if (over > hold) return null;
      if (!prev || gap > 3000 || over < 1) return last.box;
      // Ainda sem análise mais nova: continua no mesmo rumo por um instante
      const k = (700 * (1 - Math.exp(-over / 700))) / gap; // vai freando: melhor ficar um pouco atrás do que passar do ponto
      return { ...last.box, x: last.box.x + (last.box.x - prev.box.x) * k, y: last.box.y + (last.box.y - prev.box.y) * k };
    }
    let i = S.length - 1;
    while (i > 0 && S[i - 1].t > t) i--;
    const a = S[i - 1];
    const b = S[i];
    return mix(a.box, b.box, (t - a.t) / (b.t - a.t));
  }

  function videoRect(tile, rt) {
    const video = tile.querySelector('video');
    const tw = tile.clientWidth || 1;
    const th = tile.clientHeight || 1;
    let vw = (video && video.videoWidth) || 0;
    let vh = (video && video.videoHeight) || 0;
    if ((!vw || !vh) && rt?.resolution && /^\d+x\d+$/.test(rt.resolution)) {
      [vw, vh] = rt.resolution.split('x').map(Number);
    }
    if (!vw || !vh) { vw = 16; vh = 9; }
    const scale = Math.min(tw / vw, th / vh);
    const w = vw * scale;
    const h = vh * scale;
    return { x: (tw - w) / 2, y: (th - h) / 2, w, h };
  }

  function drawRules(layer, cam, r) {
    let svg = layer.querySelector('svg');
    if (!cam.aiRulesParsed) {
      try { cam.aiRulesParsed = cam.ai_rules ? JSON.parse(cam.ai_rules) : {}; } catch { cam.aiRulesParsed = {}; }
    }
    const { lines = [], areas = [] } = cam.aiRulesParsed;
    if ((cam.ai_mode || 'off') === 'off' || lines.length + areas.length === 0) {
      if (svg) svg.remove();
      return;
    }
    if (!svg) {
      const NS = 'http://www.w3.org/2000/svg';
      svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('class', 'ai-rules');
      svg.setAttribute('viewBox', '0 0 1 1');
      svg.setAttribute('preserveAspectRatio', 'none');
      const add = (tag, attrs) => {
        const el = document.createElementNS(NS, tag);
        Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
        svg.appendChild(el);
      };
      areas.forEach((a) => add('polygon', { points: a.points.map((p) => `${p.x},${p.y}`).join(' ') }));
      lines.forEach((l) => add('line', { x1: l.a.x, y1: l.a.y, x2: l.b.x, y2: l.b.y }));
      layer.prepend(svg);
    }
    svg.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px`;
  }

  const VEHICLE_ICONS = { bicycle: 'bike', motorcycle: 'bike', bus: 'bus', truck: 'truck' };

  function renderAiOverlay(cam, tile) {
    const layer = tile.querySelector('[data-role="ai-overlay"]');
    if (!layer) return;
    const r = videoRect(tile, cam.runtime);
    drawRules(layer, cam, r);
    const shown = new Set();
    const tracks = aiTracks.get(cam.id);
    if (tracks && cam.enabled && (cam.ai_mode || 'off') !== 'off') {
      const t = performance.now() - videoDelayMs(cam);
      for (const [id, tr] of tracks) {
        const box = boxAt(tr, t);
        if (!box) continue;
        shown.add(String(id));
        const { det } = tr;
        let el = layer.querySelector(`[data-track="${id}"]`);
        if (!el) {
          el = document.createElement('div');
          el.dataset.track = id;
          const lbl = document.createElement('span');
          el.appendChild(lbl);
          layer.appendChild(el);
        }
        const known = det.kind === 'person' && typeof det.authorized === 'boolean';
        el.className = `ai-box ${known ? `face ${det.authorized ? 'auth' : 'unauth'}` : det.kind}`;
        const top = r.y + box.y * r.h;
        el.style.transform = `translate(${(r.x + box.x * r.w).toFixed(1)}px, ${top.toFixed(1)}px)`;
        el.style.width = `${(box.w * r.w).toFixed(1)}px`;
        el.style.height = `${(box.h * r.h).toFixed(1)}px`;
        const lbl = el.firstElementChild;
        lbl.className = `ai-box-label${top < 24 ? ' inside-top' : ''}`;
        const icon = known
          ? (det.authorized ? 'user' : 'triangle-alert')
          : det.kind === 'person' ? 'person-standing'
            : det.kind === 'vehicle' ? (VEHICLE_ICONS[det.rawLabel] || 'car') : 'paw-print';
        setIconText(lbl, icon, det.label);
      }
    }
    layer.querySelectorAll('[data-track]').forEach((el) => {
      if (!shown.has(el.dataset.track)) el.remove();
    });
  }

  function startAiOverlayLoops() {
    const visibleAiCams = () => cameras.filter((c) => {
      const tile = tilesMap.get(c.id);
      return tile && tile.parentElement === mosaicGrid && (c.ai_mode || 'off') !== 'off' && c.enabled;
    });
    const poll = async () => {
      let wait = 1500;
      if (!document.hidden && visibleAiCams().length > 0) {
        try {
          const t0 = performance.now();
          const { cams = {} } = await api('/api/ai/overlay');
          const t1 = performance.now();
          ingestAiOverlay(cams, t1 - (t1 - t0) / 2);
          wait = 350;
        } catch {}
      }
      setTimeout(poll, wait);
    };
    poll();
    setInterval(() => {
      if (document.hidden) return;
      visibleAiCams().forEach((c) => renderAiOverlay(c, tilesMap.get(c.id)));
    }, 80);
  }

  function updateTileRecBadge(tile, cam, rt) {
    const el = tile.querySelector('[data-role="rec-state-badge"]');
    if (!el) return;
    const mode = rt?.recordMode || (cam.record_mode === 'schedule' ? 'motion' : cam.record_mode) || 'continuous';
    const isAuto = Boolean(rt?.isScheduledAuto || cam.record_mode === 'schedule');
    const isMotionRec = Boolean(rt?.recordingActive && mode === 'motion');
    tile.classList.toggle('recording-motion', isMotionRec);

    if (!cam.enabled) {
      el.className = 'badge badge-offline';
      el.textContent = 'DESATIVADA';
      return;
    }
    if (rt?.recordingsUnavailable) {
      el.className = 'badge badge-rec';
      setIconText(el, 'triangle-alert', 'HD DE GRAVAÇÃO SUMIU');
      return;
    }
    if (rt?.diskFullLock) {
      el.className = 'badge badge-motion';
      setIconText(el, 'triangle-alert', 'DISCO CHEIO');
      return;
    }
    if (rt?.recordingActive) {
      el.className = 'badge badge-rec';
      el.innerHTML = mode === 'motion'
        ? '<span class="dot" style="background:#fff;width:6px;height:6px;"></span> GRAVANDO (MOV)'
        : `<span class="dot" style="background:#fff;width:6px;height:6px;"></span> ${isAuto ? 'GRAVANDO (AUTO)' : 'GRAVANDO'}`;
      return;
    }
    if (mode === 'motion') {
      const pct = typeof rt?.motionScore === 'number' ? ` (${rt.motionScore.toFixed(1)}%)` : '';
      el.className = 'badge badge-watch';
      setIconText(el, 'eye', `${isAuto ? 'VIGIANDO (AUTO)' : 'VIGIANDO'}${pct}`);
      return;
    }
    el.className = 'badge badge-offline';
    el.textContent = mode === 'off' ? 'AO VIVO' : 'AGUARDANDO';
  }

  function updateTileOverlay(cam, overlayEl) {
    if (!overlayEl) return;
    const runtime = cam.runtime || {};
    const q = desiredQualityForCamera(cam);
    const player = players.get(cam.id);
    const webrtcConnected = player && player.mode === 'webrtc' && !player.connecting;
    const hlsReady = q === 'sub' ? (runtime.hasSubHls || runtime.hasMainHls) : runtime.hasMainHls;
    const ready = webrtcConnected || hlsReady;

    if (!cam.enabled) {
      overlayEl.classList.remove('hidden');
      overlayEl.innerHTML = '<span>Câmera desativada</span>';
    } else if (player && !document.hidden && (player.dead || stalledMs(player) > STALL_WARN_MS)) {
      // Nunca deixar uma imagem congelada parecer ao vivo
      const sec = Math.round(stalledMs(player) / 1000);
      overlayEl.classList.remove('hidden');
      overlayEl.innerHTML = `
        <strong style="color:#fbbf24;">Imagem parada há ${sec} s</strong>
        <span style="font-size:11px;">Reconectando automaticamente...</span>
      `;
    } else if (ready && (cam.status === 'online' || cam.status === 'connecting' || webrtcConnected)) {
      overlayEl.classList.add('hidden');
    } else if (cam.status === 'connecting' || !ready) {
      overlayEl.classList.remove('hidden');
      overlayEl.innerHTML = '<span>Conectando ao stream RTSP...</span>';
    } else {
      overlayEl.classList.remove('hidden');
      overlayEl.innerHTML = `
        <strong style="color:#fca5a5;">Sem sinal</strong>
        <span style="font-size:11px;max-width:260px;">${escapeHtml(cam.last_error || 'Reconectando automaticamente...')}</span>
      `;
    }
  }

  /** PTZ: segura o botão para mover, solta para parar. */
  function createPtzPad(cam) {
    const pad = document.createElement('div');
    pad.className = 'ptz-pad hidden';
    pad.dataset.role = 'ptz-pad';
    pad.innerHTML = `
      <button class="btn btn-sm" data-ptz="z+" title="Zoom + (segure)">+</button>
      <button class="btn btn-sm" data-ptz="up" title="Cima (segure)">▲</button>
      <button class="btn btn-sm" data-ptz="z-" title="Zoom - (segure)">-</button>
      <button class="btn btn-sm" data-ptz="left" title="Esquerda (segure)">◀</button>
      <button class="btn btn-sm" data-ptz="stop" title="Parar">■</button>
      <button class="btn btn-sm" data-ptz="right" title="Direita (segure)">▶</button>
      <span></span>
      <button class="btn btn-sm" data-ptz="down" title="Baixo (segure)">▼</button>
      <span></span>
      <label class="ptz-wide">Vel. <input type="range" min="1" max="10" value="5" data-role="ptz-speed" /></label>
      <select class="select ptz-wide hidden" data-role="ptz-presets" title="Posições salvas na câmera"></select>
    `;
    const DIRS = {
      up: [0, 1, 0], down: [0, -1, 0], left: [-1, 0, 0], right: [1, 0, 0], 'z+': [0, 0, 1], 'z-': [0, 0, -1],
    };
    const speedEl = pad.querySelector('[data-role="ptz-speed"]');
    const send = (action, body) => api(`/api/cameras/${cam.id}/ptz/${action}`, { method: 'POST', body });

    pad.querySelectorAll('[data-ptz]').forEach((b) => {
      const dir = b.dataset.ptz;
      if (dir === 'stop') {
        b.addEventListener('click', () => send('stop').catch((err) => toast(err.message, 'error')));
        return;
      }
      let holding = false;
      let repeat = null;
      let queue = Promise.resolve();
      const move = () => {
        const k = Number(speedEl.value) / 10;
        const [x, y, z] = DIRS[dir];
        queue = queue.then(() => (holding ? send('move', { x: x * k, y: y * k, z: z * k, timeout: 3 }) : null))
          .catch((err) => { stop(); toast(err.message, 'error'); });
      };
      const stop = () => {
        if (!holding) return;
        holding = false;
        clearInterval(repeat);
        // Só depois do "move" terminar, senão a câmera poderia continuar andando
        queue = queue.then(() => send('stop')).catch(() => {});
      };
      const begin = () => {
        if (holding) return;
        holding = true;
        move();
        repeat = setInterval(move, 2000);
      };
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        try { b.setPointerCapture(e.pointerId); } catch {}
        begin();
      });
      ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'].forEach((ev) => b.addEventListener(ev, stop));
      b.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); begin(); }
      });
      b.addEventListener('keyup', stop);
      window.addEventListener('blur', stop);
    });

    const presetSel = pad.querySelector('[data-role="ptz-presets"]');
    pad.loadPresets = async () => {
      if (pad.dataset.presetsLoaded) return;
      pad.dataset.presetsLoaded = '1';
      try {
        const { presets = [] } = await api(`/api/cameras/${cam.id}/ptz/presets`);
        if (presets.length === 0) return;
        presetSel.innerHTML = '<option value="">Ir para...</option>';
        presets.forEach((p) => {
          const opt = document.createElement('option');
          opt.value = p.token;
          opt.textContent = p.name;
          presetSel.appendChild(opt);
        });
        presetSel.classList.remove('hidden');
      } catch {}
    };
    presetSel.addEventListener('change', async () => {
      if (!presetSel.value) return;
      try { await send('goto', { presetToken: presetSel.value }); } catch (err) { toast(err.message, 'error'); }
      presetSel.value = '';
    });
    return pad;
  }

  /** Zoom digital: roda do mouse e arrastar (em tela cheia ou no mosaico 1x1). */
  function setupDigitalZoom(tile, video, aiLayer) {
    let z = 1;
    let px = 0;
    let py = 0;
    let drag = null;
    const apply = () => {
      const maxX = (tile.clientWidth * (z - 1)) / 2;
      const maxY = (tile.clientHeight * (z - 1)) / 2;
      px = Math.max(-maxX, Math.min(maxX, px));
      py = Math.max(-maxY, Math.min(maxY, py));
      const tf = z > 1 ? `translate(${px}px, ${py}px) scale(${z})` : '';
      video.style.transform = tf;
      aiLayer.style.transform = tf;
      tile.classList.toggle('zoomed', z > 1);
    };
    tile.resetZoom = () => { z = 1; px = 0; py = 0; apply(); };
    tile.addEventListener('wheel', (e) => {
      if (layout !== '1x1' && !tile.classList.contains('fullscreen-tile')) return;
      if (e.target.closest('.ptz-pad')) return;
      e.preventDefault();
      const rect = tile.getBoundingClientRect();
      const cx = e.clientX - rect.left - rect.width / 2;
      const cy = e.clientY - rect.top - rect.height / 2;
      const nz = Math.max(1, Math.min(8, z * (e.deltaY < 0 ? 1.25 : 0.8)));
      px = cx - ((cx - px) * nz) / z;
      py = cy - ((cy - py) * nz) / z;
      z = nz < 1.05 ? 1 : nz;
      apply();
    }, { passive: false });
    video.addEventListener('pointerdown', (e) => {
      if (z <= 1) return;
      drag = { x: e.clientX - px, y: e.clientY - py };
      video.setPointerCapture(e.pointerId);
    });
    video.addEventListener('pointermove', (e) => {
      if (!drag) return;
      px = e.clientX - drag.x;
      py = e.clientY - drag.y;
      apply();
    });
    ['pointerup', 'pointercancel'].forEach((ev) => video.addEventListener(ev, () => { drag = null; }));
  }

  function createCameraTile(cam) {
    const tile = document.createElement('div');
    tile.className = 'cam-tile';
    tile.dataset.camId = String(cam.id);

    const video = document.createElement('video');
    video.className = 'cam-video';
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.addEventListener('dblclick', () => toggleFullscreenTile(cam.id));
    tile.appendChild(video);

    const aiLayer = document.createElement('div');
    aiLayer.className = 'ai-overlay-layer';
    aiLayer.dataset.role = 'ai-overlay';
    tile.appendChild(aiLayer);

    const osdTop = document.createElement('div');
    osdTop.className = 'cam-osd-top';
    osdTop.innerHTML = `
      <div class="cam-title-pill">
        <span class="dot" data-role="status-dot"></span>
        <span>CH${String(cam.channel_number).padStart(2, '0')} • ${escapeHtml(cam.name)}</span>
      </div>
      <div class="cam-badges">
        <span class="badge badge-sd" data-role="proto-badge">--</span>
        <span class="badge badge-sd" data-role="qual-badge">SD</span>
        <span class="badge hidden" data-role="ai-badge"></span>
        <span class="badge badge-offline" data-role="rec-state-badge">--</span>
      </div>
    `;
    tile.appendChild(osdTop);

    const telemetry = document.createElement('div');
    telemetry.className = 'cam-telemetry-bar';
    telemetry.dataset.role = 'telemetry';
    telemetry.textContent = '--';
    tile.appendChild(telemetry);

    const overlay = document.createElement('div');
    overlay.className = 'cam-overlay-msg';
    overlay.dataset.role = 'overlay';
    tile.appendChild(overlay);

    const ptzPad = createPtzPad(cam);
    tile.appendChild(ptzPad);
    setupDigitalZoom(tile, video, aiLayer);

    const osdBottom = document.createElement('div');
    osdBottom.className = 'cam-osd-bottom';
    const canRestart = hasPerm('manage_cameras');
    const canSaveSnap = hasPerm('manage_snapshots');
    const canPtz = hasPerm('control_ptz');

    osdBottom.innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-sm" data-act="mute" title="Ativar/Silenciar Áudio"><i class="ico ico-volume-x"></i></button>
        <button class="btn btn-sm" data-act="snapshot" title="${canSaveSnap ? 'Salvar Foto no Histórico' : 'Capturar Foto'}"><i class="ico ico-camera"></i></button>
        ${canRestart ? '<button class="btn btn-sm" data-act="enroll-face" title="Capturar e cadastrar rosto deste quadro na IA"><i class="ico ico-user"></i>+</button>' : ''}
        ${canRestart ? '<button class="btn btn-sm" data-act="restart" title="Reconectar"><i class="ico ico-rotate-cw"></i></button>' : ''}
        ${canPtz ? '<button class="btn btn-sm hidden" data-act="ptz-toggle" title="Controle PTZ"><i class="ico ico-move"></i>PTZ</button>' : ''}
        <a class="btn btn-sm" href="/playback.html?cameraId=${cam.id}" title="Ver Gravações"><i class="ico ico-film"></i>Gravações</a>
      </div>
      <button class="btn btn-sm" data-act="fullscreen">Tela cheia</button>
    `;

    osdBottom.querySelector('[data-act="mute"]').addEventListener('click', (e) => {
      video.muted = !video.muted;
      e.currentTarget.innerHTML = `<i class="ico ico-${video.muted ? 'volume-x' : 'volume-2'}"></i>`;
    });
    osdBottom.querySelector('[data-act="snapshot"]').addEventListener('click', async () => {
      if (canSaveSnap) {
        try {
          await api(`/api/cameras/${cam.id}/snapshot/save`, { method: 'POST' });
          toast(`Foto salva no histórico (${cam.name})!`);
        } catch (err) {
          toast(err.message, 'error');
        }
      } else {
        window.open(`/api/cameras/${cam.id}/snapshot?t=${Date.now()}`, '_blank');
      }
    });

    const enrollFaceBtn = osdBottom.querySelector('[data-act="enroll-face"]');
    if (enrollFaceBtn) {
      enrollFaceBtn.addEventListener('click', () => {
        openQuickFaceModal(cam, video).catch((err) => toast(err.message, 'error'));
      });
    }

    const restartBtn = osdBottom.querySelector('[data-act="restart"]');
    if (restartBtn) {
      restartBtn.addEventListener('click', async () => {
        try {
          await api(`/api/cameras/${cam.id}/restart`, { method: 'POST' });
          toast(`Reiniciando ${cam.name}...`);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }

    const ptzBtn = osdBottom.querySelector('[data-act="ptz-toggle"]');
    if (ptzBtn) {
      ptzBtn.addEventListener('click', () => {
        ptzPad.classList.toggle('hidden');
        if (!ptzPad.classList.contains('hidden')) ptzPad.loadPresets();
      });
    }

    osdBottom.querySelector('[data-act="fullscreen"]').addEventListener('click', () => {
      toggleFullscreenTile(cam.id);
    });

    tile.appendChild(osdBottom);
    return tile;
  }

  async function probePtzOnce(cam, tile) {
    if (ptzChecked.has(cam.id) || !hasPerm('control_ptz') || !cam.enabled) return;
    ptzChecked.add(cam.id);

    let supported = cam.ptz_supported;
    if (supported === null || supported === undefined) {
      try {
        const res = await api(`/api/cameras/${cam.id}/ptz/capabilities`);
        supported = Boolean(res.supported);
      } catch {
        supported = false;
      }
    }
    const btn = tile.querySelector('[data-act="ptz-toggle"]');
    if (btn) btn.classList.toggle('hidden', !supported);
  }

  function renderLayoutButtons() {
    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.layout === layout);
    });
  }

  function renderPagination() {
    pageControls.innerHTML = '';
    const pageSize = getPageSize();
    const totalSlots = Math.max(1, cameras.length);
    const totalPages = Math.ceil(totalSlots / pageSize);
    if (currentPage >= totalPages) currentPage = Math.max(0, totalPages - 1);

    if (layout === '1x1' && cameras.length > 0) {
      const select = document.createElement('select');
      select.className = 'select';
      select.style.width = 'auto';
      cameras.forEach((cam, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = `CH${String(cam.channel_number).padStart(2, '0')} • ${cam.name}`;
        if (idx === currentPage) opt.selected = true;
        select.appendChild(opt);
      });
      select.addEventListener('change', () => {
        currentPage = Number(select.value);
        renderGrid();
      });
      pageControls.appendChild(select);
      return;
    }

    if (totalPages > 1) {
      for (let p = 0; p < totalPages; p++) {
        const btn = document.createElement('button');
        btn.className = `btn btn-sm ${p === currentPage ? 'active' : ''}`;
        const startCh = p * pageSize + 1;
        const endCh = Math.min(cameras.length, (p + 1) * pageSize);
        btn.textContent = `Câmeras ${startCh}-${endCh}`;
        btn.addEventListener('click', () => {
          currentPage = p;
          renderGrid();
        });
        pageControls.appendChild(btn);
      }
    }
  }

  function toggleFullscreenTile(camId) {
    fullscreenCamId = fullscreenCamId === camId ? null : camId;
    tilesMap.get(camId)?.resetZoom();
    renderGrid();
  }

  /**
   * Smart DOM reconciliation: keeps existing live players running when layout changes!
   */
  function renderGrid() {
    renderLayoutButtons();
    renderPagination();

    if (cameras.length === 0) {
      for (const camId of Array.from(players.keys())) destroyPlayer(camId);
      tilesMap.clear();
      mosaicGrid.className = 'mosaic-grid layout-1x1';
      mosaicGrid.innerHTML = `
        <div class="card empty-slot" style="padding:48px 20px;text-align:center;">
          <h2 style="margin:0 0 8px;color:var(--text-primary);">Nenhuma câmera configurada</h2>
          <p style="margin:0 0 18px;color:var(--text-secondary);">
            Adicione até 8 câmeras Wi-Fi ou cabeadas via Scanner ONVIF, presets por marca ou URL RTSP manual.
          </p>
          ${hasPerm('manage_cameras') ? '<a href="/settings.html" class="btn btn-primary">Configurar Câmeras Agora</a>' : ''}
        </div>
      `;
      return;
    }

    mosaicGrid.className = `mosaic-grid layout-${layout}`;

    const pageSize = getPageSize();
    const startIdx = currentPage * pageSize;
    const visibleCameras = cameras.slice(startIdx, startIdx + pageSize);
    const visibleIds = new Set(visibleCameras.map((c) => c.id));

    // Clean up players no longer visible on the current page
    for (const camId of Array.from(players.keys())) {
      if (!visibleIds.has(camId)) {
        destroyPlayer(camId);
      }
    }

    // Remove empty placeholders without destroying active camera tiles
    mosaicGrid.querySelectorAll('.empty-slot').forEach((el) => el.remove());

    // Detach non-visible camera tiles cleanly without losing state of visible ones
    for (const [camId, tile] of tilesMap.entries()) {
      if (!visibleIds.has(camId) && tile.parentElement === mosaicGrid) {
        mosaicGrid.removeChild(tile);
      }
    }

    // Só câmeras que existem: canal vazio não ocupa metade da tela
    const slotCount = visibleCameras.length;
    mosaicGrid.classList.toggle('single', slotCount === 1);

    for (let i = 0; i < slotCount; i++) {
      const cam = visibleCameras[i];
      let tile = tilesMap.get(cam.id);
      if (!tile) {
        tile = createCameraTile(cam);
        tilesMap.set(cam.id, tile);
      }

      const isFs = fullscreenCamId === cam.id;
      tile.classList.toggle('fullscreen-tile', isFs);
      const fsBtn = tile.querySelector('[data-act="fullscreen"]');
      if (fsBtn) setIconText(fsBtn, 'maximize', isFs ? 'Sair da tela cheia' : 'Tela cheia');

      // Append preserves existing media playback if already in mosaicGrid when moved/reordered
      if (mosaicGrid.children[i] !== tile) {
        mosaicGrid.appendChild(tile);
        // Mover o elemento na página pausa o vídeo
        const moved = tile.querySelector('video');
        if (players.has(cam.id)) moved.play().catch(() => {});
      }

      const rt = cam.runtime || {};
      const dot = tile.querySelector('[data-role="status-dot"]');
      if (dot) {
        dot.className = `dot ${cam.status === 'online' ? 'online' : cam.status === 'connecting' ? 'warn' : ''}`;
      }
      updateTileRecBadge(tile, cam, rt);
      updateTileAiBadge(tile, cam, rt);
      updateTileTelemetry(tile, cam, rt);
      updateTileOverlay(cam, tile.querySelector('[data-role="overlay"]'));

      const video = tile.querySelector('video');
      const desiredQ = desiredQualityForCamera(cam);
      ensureStreamAttached(cam, video, desiredQ);

      if (cam.status === 'online') {
        probePtzOnce(cam, tile);
      }
    }
  }

  function updateSummaryChip() {
    const online = cameras.filter((c) => c.status === 'online').length;
    const recording = cameras.filter((c) => c.runtime && c.runtime.recordingActive).length;
    liveSummaryChip.textContent = `${online}/${cameras.length} Online`;
    if (recSummaryChip) {
      recSummaryChip.innerHTML = `<span class="dot ${recording > 0 ? 'rec' : ''}"></span> ${recording} Gravando`;
    }
    if (engineModeChip) {
      const webrtcActive = Array.from(players.values()).some((p) => p.mode === 'webrtc' && !p.connecting);
      engineModeChip.textContent = webrtcActive
        ? 'Motor: WebRTC (Tempo Real)'
        : (webrtcCfg.mediamtxReady ? 'Motor: MediaMTX + HLS' : 'Motor: HLS');
    }
  }

  async function refreshRuntime() {
    try {
      if (!webrtcCfg.mediamtxReady) {
        try {
          webrtcCfg = await api('/api/webrtc/config');
        } catch {}
      }
      const data = await api('/api/cameras/runtime');
      const runtimeMap = data.runtime || {};

      for (const cam of cameras) {
        const rt = runtimeMap[cam.id];
        if (!rt) continue;
        if (rt.status === 'online' && cam.status !== 'online') clearRtcRetry(cam.id);
        cam.status = rt.status;
        cam.last_error = rt.lastError;
        cam.runtime = rt;

        const tile = tilesMap.get(cam.id);
        if (tile && tile.parentElement === mosaicGrid) {
          const dot = tile.querySelector('[data-role="status-dot"]');
          if (dot) {
            dot.className = `dot ${cam.status === 'online' ? 'online' : cam.status === 'connecting' ? 'warn' : ''}`;
          }
          updateTileRecBadge(tile, cam, rt);
          updateTileAiBadge(tile, cam, rt);
          updateTileTelemetry(tile, cam, rt);
          updateTileOverlay(cam, tile.querySelector('[data-role="overlay"]'));

          const video = tile.querySelector('video');
          if (video) {
            const current = players.get(cam.id);
            if (current && current.mode === 'webrtc') await updateRtcStats(current);
            ensureStreamAttached(cam, video, desiredQualityForCamera(cam));
            const activePlayer = players.get(cam.id);
            if (activePlayer && video.paused && !document.hidden) video.play().catch(() => {});
            if (activePlayer && activePlayer.mode === 'hls' && activePlayer.hls && cam.status === 'online' && !video.paused) {
              const ct = Number(video.currentTime || 0);
              if (activePlayer.lastCt !== undefined && Math.abs(ct - activePlayer.lastCt) < 0.05) {
                activePlayer.stallCount = (activePlayer.stallCount || 0) + 1;
                if (activePlayer.stallCount >= 3) {
                  activePlayer.stallCount = 0;
                  const livePos = activePlayer.hls.liveSyncPosition;
                  if (Number.isFinite(livePos) && livePos > 0) {
                    try { video.currentTime = livePos; } catch {}
                  }
                  try { activePlayer.hls.startLoad(); } catch {}
                  video.play().catch(() => {});
                }
              } else {
                activePlayer.stallCount = 0;
              }
              activePlayer.lastCt = ct;
            }
          }
          if (cam.status === 'online') {
            probePtzOnce(cam, tile);
          }
        }
      }
      updateSummaryChip();
    } catch {
      // Ignore transient polling errors
    }
  }

  let pendingQuickFaceBase64 = '';

  function captureVideoFrameDataUrl(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return '';
    let w = videoEl.videoWidth;
    let h = videoEl.videoHeight;
    if (w > 1280 || h > 1280) {
      const s = 1280 / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(videoEl, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.94);
  }

  async function openQuickFaceModal(cam, videoEl) {
    const modal = document.getElementById('quickFaceModal');
    const previewImg = document.getElementById('qfPreviewImg');
    const targetSel = document.getElementById('qfTargetSelect');
    const nameInput = document.getElementById('qfName');
    const newFields = document.getElementById('qfNewFields');
    if (!modal || !previewImg || !targetSel) return;

    let dataUrl = captureVideoFrameDataUrl(videoEl);
    if (!dataUrl) {
      const resp = await fetch(`/api/cameras/${cam.id}/snapshot?t=${Date.now()}`, { credentials: 'same-origin' });
      if (!resp.ok) throw new Error('Câmera sem imagem disponível no momento.');
      const blob = await resp.blob();
      dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Falha ao ler imagem da câmera.'));
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
    }

    pendingQuickFaceBase64 = dataUrl;
    previewImg.src = dataUrl;
    if (nameInput) nameInput.value = '';

    targetSel.innerHTML = '<option value="new">Cadastrar como Nova Pessoa Autorizada</option>';
    try {
      const res = await api('/api/faces');
      (res.faces || []).forEach((f) => {
        const opt = document.createElement('option');
        opt.value = String(f.id);
        opt.textContent = `Adicionar ângulo em: ${f.name} (${f.sample_count || 1} foto(s))`;
        targetSel.appendChild(opt);
      });
    } catch {}

    targetSel.value = 'new';
    if (newFields) newFields.classList.remove('hidden');
    if (nameInput) nameInput.required = true;
    modal.classList.remove('hidden');
  }

  function setupQuickFaceModalEvents() {
    const modal = document.getElementById('quickFaceModal');
    const form = document.getElementById('quickFaceForm');
    const targetSel = document.getElementById('qfTargetSelect');
    const newFields = document.getElementById('qfNewFields');
    const nameInput = document.getElementById('qfName');
    if (!modal || !form || !targetSel) return;

    const closeQuickModal = () => {
      modal.classList.add('hidden');
      pendingQuickFaceBase64 = '';
    };
    document.getElementById('qfCloseBtn')?.addEventListener('click', closeQuickModal);
    document.getElementById('qfCancelBtn')?.addEventListener('click', closeQuickModal);

    targetSel.addEventListener('change', () => {
      const isNew = targetSel.value === 'new';
      if (newFields) newFields.classList.toggle('hidden', !isNew);
      if (nameInput) nameInput.required = isNew;
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!pendingQuickFaceBase64) return toast('Quadro não capturado.', 'warn');
      const btn = document.getElementById('qfSubmitBtn');
      btn.disabled = true;
      btn.textContent = 'Processando IA...';
      try {
        const target = targetSel.value;
        if (target === 'new') {
          const res = await api('/api/faces', {
            method: 'POST',
            body: {
              name: (nameInput?.value || '').trim(),
              role_label: document.getElementById('qfRole')?.value || 'Morador',
              imageBase64: pendingQuickFaceBase64,
            },
          });
          toast(`Rosto de ${res.face.name} cadastrado na IA!`);
        } else {
          const res = await api(`/api/faces/${target}/samples`, {
            method: 'POST',
            body: { imageBase64: pendingQuickFaceBase64 },
          });
          toast(`Novo ângulo salvo para ${res.face.name}!`);
        }
        closeQuickModal();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-check"></i>Salvar Rosto na IA';
      }
    });
  }

  async function init() {
    await initShell('live');
    setupQuickFaceModalEvents();

    if (!hasPerm('manage_cameras')) {
      document.getElementById('addCamShortcutBtn')?.classList.add('hidden');
    }

    try {
      webrtcCfg = await api('/api/webrtc/config');
    } catch {
      webrtcCfg = { preferWebRtc: false, ultraLowLatency: false, mediamtxReady: false, iceServers: [] };
    }

    const setLayout = (next) => {
      layout = next;
      localStorage.setItem('nvr_layout', layout);
      currentPage = 0;
      fullscreenCamId = null;
      for (const t of tilesMap.values()) t.resetZoom();
      renderGrid();
    };
    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => setLayout(btn.dataset.layout));
    });

    const stepPage = (delta) => {
      if (cameras.length === 0) return;
      if (fullscreenCamId !== null) {
        const i = cameras.findIndex((c) => c.id === fullscreenCamId);
        tilesMap.get(fullscreenCamId)?.resetZoom();
        const next = (i + delta + cameras.length) % cameras.length;
        fullscreenCamId = cameras[next].id;
        currentPage = Math.floor(next / getPageSize());
      } else {
        const pages = Math.ceil(cameras.length / getPageSize());
        if (pages < 2) return;
        currentPage = (currentPage + delta + pages) % pages;
      }
      renderGrid();
    };

    // Ajustes recolhidos num botão só
    const prefsBtn = document.getElementById('prefsBtn');
    const prefsPanel = document.getElementById('prefsPanel');
    const togglePrefs = (show) => {
      prefsPanel?.classList.toggle('hidden', !show);
      prefsBtn?.setAttribute('aria-expanded', String(show));
    };
    prefsBtn?.addEventListener('click', () => togglePrefs(prefsPanel.classList.contains('hidden')));
    document.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('.prefs-wrap')) togglePrefs(false);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') togglePrefs(false); });

    // Fluidez x atraso
    const smoothSel = document.getElementById('smoothSelect');
    if (smoothSel) {
      smoothSel.value = smoothMode in SMOOTH_MS ? smoothMode : (webrtcCfg.ultraLowLatency ? 'realtime' : 'balanced');
      smoothSel.addEventListener('change', () => {
        smoothMode = smoothSel.value;
        localStorage.setItem('nvr_smooth_mode', smoothMode);
        for (const p of [...players.values(), ...pending.values()]) {
          if (p.pc) p.pc.getReceivers().forEach(applyJitterBuffer);
        }
      });
    }

    // Ronda automática entre páginas/câmeras
    const patrolSel = document.getElementById('patrolSelect');
    let patrolTimer = null;
    const startPatrol = () => {
      clearInterval(patrolTimer);
      const sec = Number(patrolSel.value);
      localStorage.setItem('nvr_patrol_sec', String(sec));
      if (sec > 0) {
        patrolTimer = setInterval(() => {
          if (!document.hidden && fullscreenCamId === null) stepPage(1);
        }, sec * 1000);
      }
    };
    if (patrolSel) {
      patrolSel.value = localStorage.getItem('nvr_patrol_sec') || '0';
      if (!patrolSel.value) patrolSel.value = '0';
      patrolSel.addEventListener('change', () => {
        startPatrol();
        if (Number(patrolSel.value) > 0 && cameras.length <= getPageSize()) {
          toast('Todas as câmeras já cabem na tela. Use o mosaico 1x1 para a ronda alternar entre elas.', 'warn');
        }
      });
      startPatrol();
    }

    // Modo monitor: tela cheia real, sem menus
    const toggleWall = () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen?.().catch(() => toast('O navegador bloqueou a tela cheia.', 'warn'));
    };
    document.addEventListener('fullscreenchange', () => {
      document.body.classList.toggle('wall-mode', Boolean(document.fullscreenElement));
    });
    document.getElementById('wallBtn')?.addEventListener('click', toggleWall);

    const helpModal = document.getElementById('shortcutsModal');
    const toggleHelp = (show) => helpModal?.classList.toggle('hidden', !show);
    document.getElementById('shortcutsBtn')?.addEventListener('click', () => toggleHelp(true));
    document.getElementById('shortcutsClose')?.addEventListener('click', () => toggleHelp(false));

    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
      if (e.target.closest?.('input, select, textarea, [contenteditable]')) return;
      const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
      if (openModal) {
        if (e.key === 'Escape') toggleHelp(false);
        return;
      }
      const focusId = fullscreenCamId ?? (layout === '1x1' ? cameras[currentPage]?.id : null);
      const clickAct = (act) => {
        if (focusId === null || focusId === undefined) {
          toast('Abra uma câmera em tela cheia (duplo clique) para usar este atalho.', 'warn');
          return;
        }
        tilesMap.get(focusId)?.querySelector(`[data-act="${act}"]`)?.click();
      };
      switch (e.key.toLowerCase()) {
        case '1': setLayout('1x1'); break;
        case '2': setLayout('2x2'); break;
        case '3': setLayout('3x3'); break;
        case 'arrowright': stepPage(1); break;
        case 'arrowleft': stepPage(-1); break;
        case 'f': toggleWall(); break;
        case 'm': clickAct('mute'); break;
        case 's': clickAct('snapshot'); break;
        case '0': tilesMap.get(focusId)?.resetZoom(); break;
        case '?': toggleHelp(true); break;
        default: return;
      }
      e.preventDefault();
    });

    updateQualityButtonUi();
    autoQualityBtn.addEventListener('click', () => {
      qualityMode = qualityMode === 'auto' ? 'sd' : (qualityMode === 'sd' ? 'hd' : 'auto');
      localStorage.setItem('nvr_quality_mode', qualityMode);
      updateQualityButtonUi();
      renderGrid();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && fullscreenCamId !== null) {
        tilesMap.get(fullscreenCamId)?.resetZoom();
        fullscreenCamId = null;
        renderGrid();
      }
    });

    const data = await api('/api/cameras');
    cameras = data.cameras || [];
    renderGrid();
    updateSummaryChip();

    startAiOverlayLoops();
    // Encadeado (não setInterval): em rede lenta as consultas não se acumulam
    let loopTimer = null;
    const loop = async () => {
      clearTimeout(loopTimer);
      await refreshRuntime();
      clearTimeout(loopTimer);
      loopTimer = setTimeout(loop, document.hidden ? 5000 : 1000);
    };
    loopTimer = setTimeout(loop, 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      // Ao voltar para a aba, não confundir a pausa do navegador com câmera travada
      for (const p of players.values()) {
        if (p.lastFrameAt) p.lastFrameAt = Date.now();
        if (p.hls && Number.isFinite(p.hls.liveSyncPosition)) {
          try { p.videoEl.currentTime = p.hls.liveSyncPosition; } catch {}
        }
        p.videoEl.play().catch(() => {});
      }
      clearTimeout(loopTimer);
      loopTimer = setTimeout(loop, 50);
    });
  }

  init().catch((err) => toast(err.message, 'error'));
})();
