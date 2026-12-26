(() => {
  const { api, hasPerm, toast, formatBytes, formatTime, formatDuration, initShell } = window.NVR;

  const PAGE_SIZE = 24;
  let cameras = [];
  let recordings = [];
  let dayEvents = [];
  let dayDetails = {};
  let activeIndex = -1;
  let listPage = 0;
  let currentDateStr = '';
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth(); // 0..11
  let dayStartMs = 0;
  let dayEndMs = 0;
  let currentSpeed = 1;
  let clipStartMs = null;
  let clipEndMs = null;
  let multiSyncMode = false;

  // Dual video elements for gapless segment transition
  const videoA = document.getElementById('pbVideoA');
  const videoB = document.getElementById('pbVideoB');
  let activeVideo = videoA;
  let standbyVideo = videoB;
  let preloadedNextIdx = -1;

  const camSelect = document.getElementById('pbCameraSelect');
  const dateInput = document.getElementById('pbDateInput');
  const loadBtn = document.getElementById('pbLoadBtn');
  const daysChips = document.getElementById('pbDaysChips');
  const emptyOverlay = document.getElementById('pbEmptyOverlay');
  const clockLabel = document.getElementById('pbClockLabel');
  const timelineTrack = document.getElementById('timelineTrack');
  const timelinePlayhead = document.getElementById('timelinePlayhead');
  const timelineClipRange = document.getElementById('timelineClipRange');
  const segmentsList = document.getElementById('segmentsList');
  const segPagination = document.getElementById('segPagination');
  const countBadge = document.getElementById('pbCountBadge');
  const singleStage = document.getElementById('singleStage');
  const syncGridStage = document.getElementById('syncGridStage');

  const clipStartInput = document.getElementById('clipStartInput');
  const clipEndInput = document.getElementById('clipEndInput');

  function toLocalDateStr(d = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function toTimeInputStr(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function parseTimeInputOnDay(timeStr) {
    if (!timeStr || !currentDateStr) return null;
    const parts = timeStr.split(':').map(Number);
    const [y, m, d] = currentDateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d, parts[0] || 0, parts[1] || 0, parts[2] || 0, 0);
    return dt.getTime();
  }

  function getSegmentEnd(seg) {
    return seg.end_time || (seg.start_time + Math.round((seg.duration_sec || 0) * 1000));
  }

  function getCurrentAbsoluteMs() {
    if (activeIndex < 0 || !recordings[activeIndex]) return null;
    const seg = recordings[activeIndex];
    return seg.start_time + Math.round((activeVideo.currentTime || 0) * 1000);
  }

  function updateTimelinePlayhead() {
    const absMs = getCurrentAbsoluteMs();
    if (!absMs || !dayEndMs) {
      timelinePlayhead.classList.add('hidden');
      clockLabel.textContent = '--:--:--';
      return;
    }
    const pct = Math.max(0, Math.min(100, ((absMs - dayStartMs) / (dayEndMs - dayStartMs)) * 100));
    timelinePlayhead.style.left = `${pct}%`;
    timelinePlayhead.classList.remove('hidden');
    clockLabel.textContent = formatTime(absMs);

    // Preload next segment on standby player ~2s before ending for seamless transition
    if (
      activeIndex + 1 < recordings.length &&
      preloadedNextIdx !== activeIndex + 1 &&
      Number.isFinite(activeVideo.duration) &&
      activeVideo.duration - activeVideo.currentTime <= 2.2
    ) {
      preloadedNextIdx = activeIndex + 1;
      const nextSeg = recordings[preloadedNextIdx];
      standbyVideo.src = `/api/recordings/${nextSeg.id}/stream`;
      standbyVideo.preload = 'auto';
      standbyVideo.load();
    }
  }

  function updateClipRangeOverlay() {
    if (clipStartMs && clipEndMs && clipEndMs > clipStartMs && dayEndMs > dayStartMs) {
      const leftPct = Math.max(0, Math.min(100, ((clipStartMs - dayStartMs) / (dayEndMs - dayStartMs)) * 100));
      const rightPct = Math.max(0, Math.min(100, ((clipEndMs - dayStartMs) / (dayEndMs - dayStartMs)) * 100));
      timelineClipRange.style.left = `${leftPct}%`;
      timelineClipRange.style.width = `${Math.max(0.4, rightPct - leftPct)}%`;
      timelineClipRange.classList.remove('hidden');
    } else {
      timelineClipRange.classList.add('hidden');
    }
  }

  function renderTimeline() {
    timelineTrack.querySelectorAll('.timeline-segment, .timeline-event-dot').forEach((el) => el.remove());

    const totalSpan = dayEndMs - dayStartMs;
    if (totalSpan <= 0) return;

    recordings.forEach((seg, idx) => {
      const segEnd = Math.max(seg.start_time + 5000, getSegmentEnd(seg));
      const clampedStart = Math.max(dayStartMs, seg.start_time);
      const clampedEnd = Math.min(dayEndMs, segEnd);
      if (clampedEnd <= clampedStart) return;

      const leftPct = ((clampedStart - dayStartMs) / totalSpan) * 100;
      const widthPct = Math.max(0.25, ((clampedEnd - clampedStart) / totalSpan) * 100);

      const bar = document.createElement('div');
      const isMotion = seg.trigger_type === 'motion';
      bar.className = `timeline-segment ${isMotion ? 'motion-seg' : ''} ${idx === activeIndex ? 'active-seg' : ''}`;
      bar.style.left = `${leftPct}%`;
      bar.style.width = `${widthPct}%`;
      bar.title = `${isMotion ? '[Movimento] ' : ''}${formatTime(seg.start_time)} - ${formatTime(segEnd)} (${formatDuration(seg.duration_sec)})`;
      timelineTrack.appendChild(bar);
    });

    // Event markers on timeline
    dayEvents.forEach((ev) => {
      if (ev.created_at < dayStartMs || ev.created_at > dayEndMs) return;
      const pct = ((ev.created_at - dayStartMs) / totalSpan) * 100;
      const dot = document.createElement('div');
      dot.className = `timeline-event-dot ${ev.event_type === 'motion' ? 'ev-motion' : ev.event_type.includes('offline') ? 'ev-offline' : ''}`;
      dot.style.left = `${pct}%`;
      dot.title = `${formatTime(ev.created_at)} • ${ev.message}`;
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpToAbsoluteTime(ev.created_at);
      });
      timelineTrack.appendChild(dot);
    });

    updateTimelinePlayhead();
    updateClipRangeOverlay();
  }

  function renderMonthlyCalendar() {
    const label = document.getElementById('calMonthLabel');
    const grid = document.getElementById('calDaysGrid');
    const refDate = new Date(calYear, calMonth, 1);
    label.textContent = refDate.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
    grid.innerHTML = '';

    const firstDayOfWeek = refDate.getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const pad = (n) => String(n).padStart(2, '0');

    for (let i = 0; i < firstDayOfWeek; i++) {
      grid.appendChild(document.createElement('div'));
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${calYear}-${pad(calMonth + 1)}-${pad(day)}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cal-day';
      btn.textContent = String(day);

      const info = dayDetails[dateStr];
      if (info) {
        if (info.continuous > 0) btn.classList.add('has-cont');
        if (info.motion > 0) btn.classList.add('has-mov');
        btn.title = `${dateStr}: ${info.continuous} contínuos, ${info.motion} movimento`;
      }
      if (dateStr === currentDateStr) {
        btn.classList.add('selected');
      }
      btn.addEventListener('click', () => {
        currentDateStr = dateStr;
        dateInput.value = dateStr;
        loadRecordings().catch((e) => toast(e.message, 'error'));
      });
      grid.appendChild(btn);
    }
  }

  function renderSegmentsList() {
    segmentsList.innerHTML = '';
    segPagination.innerHTML = '';
    countBadge.textContent = `${recordings.length} ${recordings.length === 1 ? 'bloco' : 'blocos'}`;

    if (recordings.length === 0) {
      segmentsList.innerHTML = '<div style="color:var(--text-muted);font-size:13px;padding:12px;">Nenhuma gravação encontrada nesta data.</div>';
      return;
    }

    const totalPages = Math.ceil(recordings.length / PAGE_SIZE);
    if (listPage >= totalPages) listPage = totalPages - 1;

    const startIdx = listPage * PAGE_SIZE;
    const slice = recordings.slice(startIdx, startIdx + PAGE_SIZE);

    slice.forEach((seg, offset) => {
      const realIdx = startIdx + offset;
      const item = document.createElement('div');
      item.className = `seg-item ${realIdx === activeIndex ? 'active' : ''}`;
      const endMs = getSegmentEnd(seg);
      const isMotion = seg.trigger_type === 'motion';
      item.innerHTML = `
        <div>
          <div style="font-weight:600;font-size:13px;">
            ${formatTime(seg.start_time)} → ${formatTime(endMs)}
            ${isMotion ? '<span class="badge badge-motion" style="margin-left:6px;font-size:10px;">MOV</span>' : ''}
          </div>
          <div style="font-size:11px;color:var(--text-secondary);">
            Duração: ${formatDuration(seg.duration_sec)} • ${formatBytes(seg.size_bytes)}
            ${seg.status === 'recording' ? ' • <span style="color:#fca5a5;">Gravando...</span>' : ''}
          </div>
        </div>
        <span class="btn btn-sm">▶</span>
      `;
      item.addEventListener('click', () => playSegment(realIdx, 0));
      segmentsList.appendChild(item);
    });

    if (totalPages > 1) {
      const prev = document.createElement('button');
      prev.className = 'btn btn-sm';
      prev.textContent = '← Anterior';
      prev.disabled = listPage === 0;
      prev.onclick = () => { listPage--; renderSegmentsList(); };

      const info = document.createElement('span');
      info.style.fontSize = '12px';
      info.style.color = 'var(--text-secondary)';
      info.textContent = `Página ${listPage + 1} de ${totalPages}`;

      const next = document.createElement('button');
      next.className = 'btn btn-sm';
      next.textContent = 'Próxima →';
      next.disabled = listPage >= totalPages - 1;
      next.onclick = () => { listPage++; renderSegmentsList(); };

      segPagination.append(prev, info, next);
    }
  }

  function renderDayEvents() {
    const box = document.getElementById('pbEventsList');
    const badge = document.getElementById('pbEventsCount');
    badge.textContent = String(dayEvents.length);
    box.innerHTML = '';

    if (dayEvents.length === 0) {
      box.innerHTML = '<div style="color:var(--text-muted);font-size:12px;padding:10px;">Sem eventos registrados nesta data.</div>';
      return;
    }

    dayEvents.slice(0, 50).forEach((ev) => {
      const row = document.createElement('div');
      row.className = 'seg-item';
      row.innerHTML = `
        <div>
          <div style="font-size:12px;font-weight:600;">${formatTime(ev.created_at)} • ${ev.event_type}</div>
          <div style="font-size:11px;color:var(--text-secondary);">${ev.message}</div>
        </div>
      `;
      row.addEventListener('click', () => jumpToAbsoluteTime(ev.created_at));
      box.appendChild(row);
    });
  }

  function swapToStandbyIfReady(index) {
    const seg = recordings[index];
    if (!seg || preloadedNextIdx !== index) return false;

    activeVideo.pause();
    activeVideo.classList.add('hidden');
    standbyVideo.classList.remove('hidden');

    const prev = activeVideo;
    activeVideo = standbyVideo;
    standbyVideo = prev;
    standbyVideo.removeAttribute('src');
    preloadedNextIdx = -1;

    activeIndex = index;
    listPage = Math.floor(index / PAGE_SIZE);
    renderSegmentsList();
    renderTimeline();

    activeVideo.playbackRate = currentSpeed;
    activeVideo.play().catch(() => {});
    return true;
  }

  function playSegment(index, offsetSec = 0) {
    if (index < 0 || index >= recordings.length) return;
    activeIndex = index;
    const seg = recordings[index];

    listPage = Math.floor(index / PAGE_SIZE);
    renderSegmentsList();
    renderTimeline();

    emptyOverlay.classList.add('hidden');
    preloadedNextIdx = -1;
    activeVideo.src = `/api/recordings/${seg.id}/stream`;
    activeVideo.playbackRate = currentSpeed;

    const onLoaded = () => {
      if (offsetSec > 0 && Number.isFinite(activeVideo.duration)) {
        activeVideo.currentTime = Math.min(Math.max(0, offsetSec), Math.max(0, activeVideo.duration - 0.5));
      }
      activeVideo.playbackRate = currentSpeed;
      activeVideo.play().catch(() => {});
      activeVideo.removeEventListener('loadedmetadata', onLoaded);
    };
    activeVideo.addEventListener('loadedmetadata', onLoaded);

    if (multiSyncMode) {
      syncMultiGridToTimestamp(seg.start_time + offsetSec * 1000);
    }
  }

  function jumpToAbsoluteTime(targetMs) {
    if (recordings.length === 0) return;

    let matchIdx = recordings.findIndex((seg) => {
      const endMs = getSegmentEnd(seg);
      return targetMs >= seg.start_time && targetMs <= endMs;
    });

    if (matchIdx === -1) {
      matchIdx = recordings.findIndex((seg) => seg.start_time >= targetMs);
      if (matchIdx === -1) matchIdx = recordings.length - 1;
      playSegment(matchIdx, 0);
      return;
    }

    const seg = recordings[matchIdx];
    const offsetSec = Math.max(0, (targetMs - seg.start_time) / 1000);
    if (matchIdx === activeIndex && activeVideo.readyState >= 1) {
      activeVideo.currentTime = offsetSec;
      activeVideo.play().catch(() => {});
      if (multiSyncMode) syncMultiGridToTimestamp(targetMs);
    } else {
      playSegment(matchIdx, offsetSec);
    }
  }

  async function syncMultiGridToTimestamp(targetMs) {
    if (!multiSyncMode || !currentDateStr) return;
    const syncCams = cameras.slice(0, 4);
    for (const cam of syncCams) {
      const tile = syncGridStage.querySelector(`[data-sync-cam="${cam.id}"]`);
      if (!tile) continue;
      const vid = tile.querySelector('video');
      const msg = tile.querySelector('[data-role="sync-msg"]');
      try {
        const res = await api(`/api/recordings?cameraId=${cam.id}&date=${encodeURIComponent(currentDateStr)}`);
        const list = res.recordings || [];
        const match = list.find((s) => targetMs >= s.start_time && targetMs <= getSegmentEnd(s));
        if (!match) {
          vid.removeAttribute('src');
          msg.classList.remove('hidden');
          continue;
        }
        msg.classList.add('hidden');
        const offset = Math.max(0, (targetMs - match.start_time) / 1000);
        const targetSrc = `/api/recordings/${match.id}/stream`;
        if (!vid.src.endsWith(targetSrc)) {
          vid.src = targetSrc;
          vid.onloadedmetadata = () => {
            vid.currentTime = offset;
            vid.playbackRate = currentSpeed;
            vid.play().catch(() => {});
          };
        } else {
          vid.currentTime = offset;
          vid.playbackRate = currentSpeed;
          vid.play().catch(() => {});
        }
      } catch {}
    }
  }

  function renderMultiSyncGrid() {
    syncGridStage.innerHTML = '';
    const syncCams = cameras.slice(0, 4);
    syncCams.forEach((cam) => {
      const tile = document.createElement('div');
      tile.className = 'cam-tile';
      tile.dataset.syncCam = String(cam.id);
      tile.innerHTML = `
        <video class="cam-video" muted playsinline controls></video>
        <div class="cam-osd-top">
          <div class="cam-title-pill">CH${String(cam.channel_number).padStart(2, '0')} • ${cam.name}</div>
        </div>
        <div class="cam-overlay-msg" data-role="sync-msg">Sem gravação neste horário</div>
      `;
      syncGridStage.appendChild(tile);
    });
  }

  async function loadAvailableDays(cameraId) {
    daysChips.innerHTML = '';
    try {
      const data = await api(`/api/recordings/days?cameraId=${encodeURIComponent(cameraId)}`);
      dayDetails = data.details || {};
      const days = (data.days || []).slice(0, 7);
      if (days.length > 0 && !currentDateStr) {
        currentDateStr = days[0];
        dateInput.value = currentDateStr;
        const [y, m] = currentDateStr.split('-').map(Number);
        calYear = y;
        calMonth = m - 1;
      }
      renderMonthlyCalendar();
      days.forEach((d) => {
        const chip = document.createElement('button');
        chip.className = `btn btn-sm ${d === currentDateStr ? 'active' : ''}`;
        chip.textContent = d.split('-').reverse().slice(0, 2).join('/');
        chip.title = `Carregar gravações de ${d}`;
        chip.addEventListener('click', () => {
          currentDateStr = d;
          dateInput.value = d;
          loadRecordings();
        });
        daysChips.appendChild(chip);
      });
    } catch {}
  }

  async function loadRecordings() {
    const camId = camSelect.value;
    currentDateStr = dateInput.value || toLocalDateStr();
    if (!camId) return;

    const [y, m] = currentDateStr.split('-').map(Number);
    calYear = y;
    calMonth = m - 1;

    const data = await api(
      `/api/recordings?cameraId=${encodeURIComponent(camId)}&date=${encodeURIComponent(currentDateStr)}`
    );
    recordings = data.recordings || [];
    dayStartMs = data.rangeStart;
    dayEndMs = data.rangeEnd;
    activeIndex = -1;
    listPage = 0;

    try {
      const evData = await api(
        `/api/events?cameraId=${encodeURIComponent(camId)}&startMs=${dayStartMs}&endMs=${dayEndMs}&limit=200`
      );
      dayEvents = evData.events || [];
    } catch {
      dayEvents = [];
    }

    videoA.removeAttribute('src');
    videoB.removeAttribute('src');
    videoA.load();
    videoB.load();
    emptyOverlay.classList.remove('hidden');
    emptyOverlay.innerHTML = recordings.length === 0
      ? '<span>Nenhuma gravação disponível para esta câmera na data selecionada.</span>'
      : '<span>Clique em um bloco ou na linha do tempo para iniciar a reprodução.</span>';

    renderTimeline();
    renderSegmentsList();
    renderDayEvents();
    await loadAvailableDays(camId);

    if (recordings.length > 0) {
      playSegment(0, 0);
    }
  }

  // ---------------- Snapshots History Gallery ----------------
  let currentSnapId = null;

  async function loadSnapshots() {
    const camId = document.getElementById('snapCameraSelect').value;
    const dateVal = document.getElementById('snapDateInput').value;
    const params = new URLSearchParams();
    if (camId) params.set('cameraId', camId);
    if (dateVal) params.set('date', dateVal);

    const res = await api(`/api/snapshots?${params.toString()}`);
    const list = res.snapshots || [];
    document.getElementById('snapCountChip').textContent = `${list.length} fotos`;
    const grid = document.getElementById('snapshotsGrid');
    grid.innerHTML = '';

    if (list.length === 0) {
      grid.innerHTML = '<div class="card" style="grid-column:1/-1;color:var(--text-muted);text-align:center;padding:28px;">Nenhuma fotografia encontrada para o filtro atual.</div>';
      return;
    }

    list.forEach((s) => {
      const card = document.createElement('div');
      card.className = 'snap-card';
      const dt = new Date(s.created_at).toLocaleString('pt-BR', { hour12: false });
      card.innerHTML = `
        <img src="/api/snapshots/${s.id}/image" alt="${s.file_name}" loading="lazy" />
        <div style="padding:8px 10px;display:flex;flex-direction:column;gap:4px;">
          <div style="font-size:12px;font-weight:600;">CH${String(s.channel_number || 0).padStart(2, '0')} • ${s.camera_name || ''}</div>
          <div style="font-size:11px;color:var(--text-secondary);">${dt} • ${s.trigger_type} • ${formatBytes(s.size_bytes)}</div>
        </div>
      `;
      card.querySelector('img').addEventListener('click', () => openSnapLightbox(s));
      grid.appendChild(card);
    });
  }

  function openSnapLightbox(snap) {
    currentSnapId = snap.id;
    document.getElementById('snapModalTitle').textContent = `${snap.file_name} (${new Date(snap.created_at).toLocaleString('pt-BR', { hour12: false })})`;
    document.getElementById('snapModalImg').src = `/api/snapshots/${snap.id}/image`;
    document.getElementById('snapModalDownload').href = `/api/snapshots/${snap.id}/image?download=1`;
    document.getElementById('snapModalDelete').classList.toggle('hidden', !hasPerm('manage_snapshots'));
    document.getElementById('snapModal').classList.remove('hidden');
  }

  function wireVideoEvents(vid) {
    vid.addEventListener('timeupdate', () => {
      if (vid === activeVideo) updateTimelinePlayhead();
    });
    vid.addEventListener('ended', () => {
      if (vid !== activeVideo) return;
      const nextIdx = activeIndex + 1;
      if (nextIdx < recordings.length) {
        if (!swapToStandbyIfReady(nextIdx)) {
          playSegment(nextIdx, 0);
        }
      }
    });
  }

  async function init() {
    await initShell('playback');

    if (!hasPerm('export_clips')) {
      document.getElementById('clipExportCard')?.classList.add('hidden');
    }

    wireVideoEvents(videoA);
    wireVideoEvents(videoB);

    // Tab switching
    document.querySelectorAll('[data-pb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-pb-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const tab = btn.dataset.pbTab;
        document.getElementById('pbVideoTab').classList.toggle('hidden', tab !== 'video');
        document.getElementById('pbSnapshotsTab').classList.toggle('hidden', tab !== 'snapshots');
        if (tab === 'snapshots') loadSnapshots().catch((e) => toast(e.message, 'error'));
      });
    });

    if (window.location.hash === '#snapshots') {
      document.querySelector('[data-pb-tab="snapshots"]')?.click();
    }

    const camRes = await api('/api/cameras');
    cameras = camRes.cameras || [];
    camSelect.innerHTML = '';

    const snapCamSelect = document.getElementById('snapCameraSelect');
    snapCamSelect.innerHTML = '<option value="">Todas as Câmeras</option>';

    if (cameras.length === 0) {
      camSelect.innerHTML = '<option value="">Nenhuma câmera cadastrada</option>';
      emptyOverlay.innerHTML = '<span>Cadastre uma câmera nas Configurações para começar a gravar.</span>';
      renderMonthlyCalendar();
      return;
    }

    cameras.forEach((c) => {
      const label = `CH${String(c.channel_number).padStart(2, '0')} • ${c.name}`;
      const opt = document.createElement('option');
      opt.value = String(c.id);
      opt.textContent = label;
      camSelect.appendChild(opt);

      const sOpt = document.createElement('option');
      sOpt.value = String(c.id);
      sOpt.textContent = label;
      snapCamSelect.appendChild(sOpt);
    });

    const params = new URLSearchParams(window.location.search);
    if (params.get('cameraId')) {
      camSelect.value = params.get('cameraId');
    }

    currentDateStr = toLocalDateStr();
    dateInput.value = currentDateStr;
    await loadAvailableDays(camSelect.value);
    await loadRecordings();

    loadBtn.addEventListener('click', () => loadRecordings().catch((e) => toast(e.message, 'error')));
    camSelect.addEventListener('change', () => {
      currentDateStr = dateInput.value;
      loadRecordings().catch((e) => toast(e.message, 'error'));
    });

    document.getElementById('calPrevBtn').addEventListener('click', () => {
      calMonth--;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      renderMonthlyCalendar();
    });
    document.getElementById('calNextBtn').addEventListener('click', () => {
      calMonth++;
      if (calMonth > 11) { calMonth = 0; calYear++; }
      renderMonthlyCalendar();
    });

    document.getElementById('pbMultiSyncBtn').addEventListener('click', (ev) => {
      multiSyncMode = !multiSyncMode;
      ev.currentTarget.classList.toggle('active', multiSyncMode);
      singleStage.classList.toggle('hidden', multiSyncMode);
      syncGridStage.classList.toggle('hidden', !multiSyncMode);
      if (multiSyncMode) {
        activeVideo.pause();
        renderMultiSyncGrid();
        const cur = getCurrentAbsoluteMs() || dayStartMs;
        syncMultiGridToTimestamp(cur);
      } else {
        syncGridStage.querySelectorAll('video').forEach((v) => v.pause());
      }
    });

    document.getElementById('pbCaptureFrameBtn').addEventListener('click', () => {
      if (!activeVideo.videoWidth) return toast('Reproduza um vídeo primeiro para capturar foto.', 'warn');
      const canvas = document.createElement('canvas');
      canvas.width = activeVideo.videoWidth;
      canvas.height = activeVideo.videoHeight;
      canvas.getContext('2d').drawImage(activeVideo, 0, 0, canvas.width, canvas.height);
      const a = document.createElement('a');
      a.href = canvas.toDataURL('image/jpeg', 0.92);
      a.download = `playback_CH${camSelect.value}_${Date.now()}.jpg`;
      a.click();
      toast('Fotografia capturada do playback!');
    });

    document.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const deltaSec = Number(btn.dataset.seek);
        const curAbs = getCurrentAbsoluteMs();
        if (curAbs === null) return;
        jumpToAbsoluteTime(curAbs + deltaSec * 1000);
      });
    });

    document.getElementById('pbPlayPauseBtn').addEventListener('click', () => {
      if (multiSyncMode) {
        const vids = Array.from(syncGridStage.querySelectorAll('video')).filter((v) => v.src);
        const anyPaused = vids.some((v) => v.paused);
        vids.forEach((v) => (anyPaused ? v.play().catch(() => {}) : v.pause()));
        return;
      }
      if (!activeVideo.src) return;
      if (activeVideo.paused) activeVideo.play().catch(() => {});
      else activeVideo.pause();
    });

    document.querySelectorAll('[data-speed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentSpeed = Number(btn.dataset.speed);
        activeVideo.playbackRate = currentSpeed;
        syncGridStage.querySelectorAll('video').forEach((v) => { v.playbackRate = currentSpeed; });
        document.querySelectorAll('[data-speed]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    timelineTrack.addEventListener('click', (e) => {
      if (!dayEndMs || recordings.length === 0) return;
      const rect = timelineTrack.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetMs = dayStartMs + ratio * (dayEndMs - dayStartMs);
      jumpToAbsoluteTime(targetMs);
    });

    document.getElementById('markStartBtn').addEventListener('click', () => {
      const absMs = getCurrentAbsoluteMs();
      if (!absMs) return toast('Reproduza um vídeo primeiro para marcar a posição.', 'warn');
      clipStartMs = absMs;
      clipStartInput.value = toTimeInputStr(absMs);
      updateClipRangeOverlay();
      toast(`Início marcado em ${clipStartInput.value}`);
    });

    document.getElementById('markEndBtn').addEventListener('click', () => {
      const absMs = getCurrentAbsoluteMs();
      if (!absMs) return toast('Reproduza um vídeo primeiro para marcar a posição.', 'warn');
      clipEndMs = absMs;
      clipEndInput.value = toTimeInputStr(absMs);
      updateClipRangeOverlay();
      toast(`Fim marcado em ${clipEndInput.value}`);
    });

    clipStartInput.addEventListener('change', () => {
      clipStartMs = parseTimeInputOnDay(clipStartInput.value);
      updateClipRangeOverlay();
    });
    clipEndInput.addEventListener('change', () => {
      clipEndMs = parseTimeInputOnDay(clipEndInput.value);
      updateClipRangeOverlay();
    });

    document.getElementById('clearClipBtn').addEventListener('click', () => {
      clipStartMs = null;
      clipEndMs = null;
      clipStartInput.value = '';
      clipEndInput.value = '';
      updateClipRangeOverlay();
    });

    document.getElementById('exportClipBtn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const startMs = parseTimeInputOnDay(clipStartInput.value) || clipStartMs;
      const endMs = parseTimeInputOnDay(clipEndInput.value) || clipEndMs;
      if (!startMs || !endMs || endMs <= startMs) {
        return toast('Defina um horário de Início menor que o Fim para exportar.', 'warn');
      }

      const url = `/api/recordings/export?cameraId=${encodeURIComponent(camSelect.value)}&startMs=${startMs}&endMs=${endMs}`;
      btn.disabled = true;
      btn.textContent = 'Gerando MP4...';
      toast('Gerando recorte MP4... Aguarde.');

      try {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (res.status === 401) {
          window.location.href = '/login.html';
          return;
        }
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Erro HTTP ${res.status}`);
        }
        const blob = await res.blob();
        const disp = res.headers.get('content-disposition') || '';
        const nameMatch = disp.match(/filename="?([^"]+)"?/i);
        const fileName = nameMatch ? nameMatch[1] : `recorte_${camSelect.value}.mp4`;

        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          URL.revokeObjectURL(a.href);
          a.remove();
        }, 1500);
        toast('Download do recorte MP4 iniciado!');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-download"></i>Baixar Recorte MP4';
      }
    });

    // Snapshots tab handlers
    document.getElementById('snapSearchBtn').addEventListener('click', () => loadSnapshots().catch((e) => toast(e.message, 'error')));
    document.getElementById('snapClearDateBtn').addEventListener('click', () => {
      document.getElementById('snapDateInput').value = '';
      loadSnapshots().catch((e) => toast(e.message, 'error'));
    });
    document.getElementById('closeSnapModalBtn').addEventListener('click', () => {
      document.getElementById('snapModal').classList.add('hidden');
    });
    document.getElementById('snapModalDelete').addEventListener('click', async () => {
      if (!currentSnapId || !confirm('Excluir esta fotografia permanentemente?')) return;
      try {
        await api(`/api/snapshots/${currentSnapId}`, { method: 'DELETE' });
        document.getElementById('snapModal').classList.add('hidden');
        toast('Fotografia removida.');
        await loadSnapshots();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  init().catch((err) => toast(err.message, 'error'));
})();
