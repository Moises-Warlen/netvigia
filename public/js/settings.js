(() => {
  const { api, hasPerm, toast, formatBytes, formatDuration, initShell } = window.NVR;

  let presets = [];
  let cameras = [];
  let roleDefaults = {};
  let editingHasPassword = false;
  let editingDeviceUrn = '';
  let editingMacAddress = '';
  let loadFacesRef = null;
  let stopFaceLiveRef = null;

  // ROI Canvas state
  let roiZones = [];
  let roiBgImg = null;
  let drawingRect = null;

  const camCountLabel = document.getElementById('camCountLabel');
  const camerasTableBody = document.getElementById('camerasTableBody');
  const cameraModal = document.getElementById('cameraModal');
  const onvifModal = document.getElementById('onvifModal');
  const userModal = document.getElementById('userModal');
  const cameraForm = document.getElementById('cameraForm');
  const probeResultBox = document.getElementById('probeResultBox');
  const roiCanvas = document.getElementById('roiCanvas');
  const roiCtx = roiCanvas.getContext('2d');

  function openModal(el) { el.classList.remove('hidden'); }
  function closeModal(el) { el.classList.add('hidden'); }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function switchTab(tabName) {
    document.querySelectorAll('[data-set-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.setTab === tabName);
    });
    ['cameras', 'faces', 'health', 'storage', 'notifications', 'security'].forEach((t) => {
      const el = document.getElementById(`tab-${t}`);
      if (el) el.classList.toggle('hidden', t !== tabName);
    });
    if (tabName === 'faces' && loadFacesRef) {
      loadFacesRef().catch((e) => toast(e.message, 'error'));
    } else if (tabName !== 'faces' && stopFaceLiveRef) {
      stopFaceLiveRef();
    }
    if (tabName === 'health') {
      loadHealth().catch((e) => toast(e.message, 'error'));
      loadEvents().catch(() => {});
    }
    if (tabName === 'security' && hasPerm('manage_users')) {
      loadUsers().catch(() => {});
    }
  }

  // ---------------- ROI Canvas Editor ----------------
  function drawRoiCanvas() {
    const W = roiCanvas.width;
    const H = roiCanvas.height;
    roiCtx.clearRect(0, 0, W, H);
    if (roiBgImg) {
      roiCtx.drawImage(roiBgImg, 0, 0, W, H);
    } else {
      roiCtx.fillStyle = '#0d1117';
      roiCtx.fillRect(0, 0, W, H);
      roiCtx.fillStyle = '#687990';
      roiCtx.font = '13px sans-serif';
      roiCtx.textAlign = 'center';
      roiCtx.fillText('Clique em "Carregar Imagem" ou arraste aqui para definir áreas', W / 2, H / 2);
    }

    const mode = document.getElementById('camRoiMode').value;
    const strokeColor = mode === 'exclude' ? '#ef4444' : '#14c950';
    const fillColor = mode === 'exclude' ? 'rgba(239,68,68,0.22)' : 'rgba(20,201,80,0.22)';

    const drawRect = (z) => {
      roiCtx.fillStyle = fillColor;
      roiCtx.strokeStyle = strokeColor;
      roiCtx.lineWidth = 2;
      roiCtx.fillRect(z.x * W, z.y * H, z.w * W, z.h * H);
      roiCtx.strokeRect(z.x * W, z.y * H, z.w * W, z.h * H);
    };

    roiZones.forEach(drawRect);
    if (drawingRect) drawRect(drawingRect);

    document.getElementById('roiCountInfo').textContent = roiZones.length === 0
      ? '0 áreas definidas (tela inteira ativa).'
      : `${roiZones.length} área(s) definida(s) (${mode === 'exclude' ? 'Máscara de exclusão' : 'Detecção exclusiva na área'}).`;
  }

  function setupRoiCanvasEvents() {
    let startPt = null;
    const toNorm = (e) => {
      const rect = roiCanvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
      };
    };

    roiCanvas.addEventListener('mousedown', (e) => {
      startPt = toNorm(e);
      drawingRect = { x: startPt.x, y: startPt.y, w: 0, h: 0 };
    });
    roiCanvas.addEventListener('mousemove', (e) => {
      if (!startPt) return;
      const cur = toNorm(e);
      drawingRect = {
        x: Math.min(startPt.x, cur.x),
        y: Math.min(startPt.y, cur.y),
        w: Math.abs(cur.x - startPt.x),
        h: Math.abs(cur.y - startPt.y),
      };
      drawRoiCanvas();
    });
    window.addEventListener('mouseup', () => {
      if (!startPt) return;
      if (drawingRect && drawingRect.w > 0.03 && drawingRect.h > 0.03) {
        roiZones.push(drawingRect);
      }
      startPt = null;
      drawingRect = null;
      drawRoiCanvas();
    });
  }

  // ---------------- Linha virtual e áreas de alerta ----------------
  const rulesCanvas = document.getElementById('rulesCanvas');
  let aiRules = { lines: [], areas: [] };
  let rulesBg = null;
  let ruleTool = null;   // 'line' | 'area' | null
  let rulePoints = [];
  let ruleCursor = null;
  let ruleOrder = [];    // para o Desfazer

  function drawRulesCanvas() {
    const ctx = rulesCanvas.getContext('2d');
    const W = rulesCanvas.width;
    const H = rulesCanvas.height;
    ctx.clearRect(0, 0, W, H);
    if (rulesBg) {
      ctx.drawImage(rulesBg, 0, 0, W, H);
    } else {
      ctx.fillStyle = '#8b98a9';
      ctx.font = '22px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Salve a câmera e abra de novo para desenhar sobre a imagem', W / 2, H / 2);
    }
    const tracePath = (pts, close) => {
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H)));
      if (close) ctx.closePath();
    };
    const tag = (p, text) => {
      ctx.font = '600 20px sans-serif';
      ctx.textAlign = 'left';
      const w = ctx.measureText(text).width + 14;
      const x = Math.min(p.x * W, W - w);
      const y = Math.max(0, p.y * H - 32);
      ctx.fillStyle = '#166534';
      ctx.fillRect(x, y, w, 28);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, x + 7, y + 21);
    };
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#22c55e';
    aiRules.areas.forEach((a, i) => {
      tracePath(a.points, true);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.22)';
      ctx.fill();
      ctx.stroke();
      tag(a.points[0], `Área ${i + 1}`);
    });
    aiRules.lines.forEach((l, i) => {
      tracePath([l.a, l.b], false);
      ctx.stroke();
      tag(l.a, `Linha ${i + 1}`);
    });
    if (rulePoints.length > 0) {
      ctx.strokeStyle = '#fbbf24';
      tracePath(ruleCursor ? [...rulePoints, ruleCursor] : rulePoints, false);
      ctx.stroke();
      ctx.fillStyle = '#fbbf24';
      rulePoints.forEach((p) => {
        ctx.beginPath();
        ctx.arc(p.x * W, p.y * H, 7, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    document.getElementById('ruleLineBtn').classList.toggle('active', ruleTool === 'line');
    document.getElementById('ruleAreaBtn').classList.toggle('active', ruleTool === 'area');
    document.getElementById('ruleFinishBtn').classList.toggle('hidden', !(ruleTool === 'area' && rulePoints.length >= 3));
    const total = `${aiRules.lines.length} linha(s) e ${aiRules.areas.length} área(s).`;
    document.getElementById('rulesInfo').textContent = ruleTool === 'line'
      ? (rulePoints.length ? 'Clique onde a linha termina.' : 'Clique onde a linha começa. Desenhe no chão: vale o ponto onde a pessoa pisa.')
      : ruleTool === 'area'
        ? 'Clique em cada canto da área, no chão. Depois clique em Concluir área.'
        : aiRules.lines.length + aiRules.areas.length > 0
          ? `${total} Só isso gera alerta de pessoa, veículo ou animal. Clique em Salvar para valer.`
          : 'Nada desenhado: qualquer detecção gera alerta.';
  }

  function setRuleTool(tool) {
    ruleTool = ruleTool === tool ? null : tool;
    rulePoints = [];
    ruleCursor = null;
    drawRulesCanvas();
  }

  function finishRuleArea() {
    if (rulePoints.length >= 3) {
      aiRules.areas.push({ points: rulePoints });
      ruleOrder.push('areas');
    }
    setRuleTool(null);
  }

  function loadRulesImage(camId) {
    rulesBg = null;
    drawRulesCanvas();
    if (!camId) return;
    const img = new Image();
    img.onload = () => { rulesBg = img; drawRulesCanvas(); };
    img.onerror = () => toast('Não consegui a imagem da câmera. Confira se ela está online.', 'warn');
    img.src = `/api/cameras/${camId}/snapshot?t=${Date.now()}`;
  }

  function resetRulesEditor(cam) {
    aiRules = { lines: [], areas: [] };
    try {
      const saved = cam && cam.ai_rules ? JSON.parse(cam.ai_rules) : null;
      if (saved) aiRules = { lines: saved.lines || [], areas: saved.areas || [] };
    } catch {}
    ruleOrder = [...aiRules.lines.map(() => 'lines'), ...aiRules.areas.map(() => 'areas')];
    ruleTool = null;
    rulePoints = [];
    ruleCursor = null;
    loadRulesImage(cam ? cam.id : null);
  }

  function setupRulesEditor() {
    const toNorm = (e) => {
      const rect = rulesCanvas.getBoundingClientRect();
      const c = (v) => Math.max(0, Math.min(1, v));
      return { x: c((e.clientX - rect.left) / rect.width), y: c((e.clientY - rect.top) / rect.height) };
    };
    rulesCanvas.addEventListener('click', (e) => {
      if (!ruleTool) {
        toast('Escolha "Desenhar linha" ou "Desenhar área" primeiro.', 'warn');
        return;
      }
      if (ruleOrder.length >= 8) {
        toast('Limite de 8 linhas e áreas por câmera.', 'warn');
        return;
      }
      const p = toNorm(e);
      const prev = rulePoints[rulePoints.length - 1];
      if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.02) return; // clique duplo no mesmo lugar
      rulePoints.push(p);
      if (ruleTool === 'line' && rulePoints.length === 2) {
        if (Math.hypot(p.x - prev.x, p.y - prev.y) < 0.05) {
          rulePoints.pop();
          toast('A linha ficou curta demais.', 'warn');
          return;
        }
        aiRules.lines.push({ a: rulePoints[0], b: rulePoints[1] });
        ruleOrder.push('lines');
        setRuleTool(null);
        return;
      }
      if (rulePoints.length >= 20) finishRuleArea();
      drawRulesCanvas();
    });
    rulesCanvas.addEventListener('pointermove', (e) => {
      if (rulePoints.length === 0) return;
      ruleCursor = toNorm(e);
      drawRulesCanvas();
    });
    document.getElementById('ruleLineBtn').addEventListener('click', () => setRuleTool('line'));
    document.getElementById('ruleAreaBtn').addEventListener('click', () => setRuleTool('area'));
    document.getElementById('ruleFinishBtn').addEventListener('click', finishRuleArea);
    document.getElementById('ruleUndoBtn').addEventListener('click', () => {
      if (rulePoints.length > 0) rulePoints.pop();
      else if (ruleOrder.length > 0) aiRules[ruleOrder.pop()].pop();
      ruleCursor = null;
      drawRulesCanvas();
    });
    document.getElementById('ruleClearBtn').addEventListener('click', () => {
      aiRules = { lines: [], areas: [] };
      ruleOrder = [];
      ruleTool = null;
      rulePoints = [];
      ruleCursor = null;
      drawRulesCanvas();
    });
    document.getElementById('loadRulesSnapBtn').addEventListener('click', () => {
      const cid = document.getElementById('camId').value;
      if (!cid) return toast('Salve a câmera primeiro.', 'warn');
      loadRulesImage(cid);
    });
  }

  // ---------------- Cameras CRUD ----------------
  function renderCamerasTable() {
    camCountLabel.textContent = `${cameras.length}/8`;
    const canManage = hasPerm('manage_cameras');
    document.getElementById('addCameraBtn').disabled = !canManage || cameras.length >= 8;
    document.getElementById('openOnvifBtn').disabled = !canManage;

    camerasTableBody.innerHTML = '';
    if (cameras.length === 0) {
      camerasTableBody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px;">
            Nenhuma câmera cadastrada. Clique em <strong>Buscar na Rede (ONVIF)</strong> ou <strong>+ Adicionar Câmera</strong>.
          </td>
        </tr>
      `;
      return;
    }

    cameras.forEach((cam) => {
      const tr = document.createElement('tr');
      const statusColor = cam.status === 'online'
        ? 'badge-hd'
        : cam.status === 'connecting'
          ? 'badge-sd'
          : 'badge-offline';
      const statusLabel = cam.status === 'online'
        ? 'ONLINE'
        : cam.status === 'connecting'
          ? 'CONECTANDO'
          : cam.status === 'disabled'
            ? 'DESATIVADA'
            : 'OFFLINE';

      tr.innerHTML = `
        <td><strong>CH${String(cam.channel_number).padStart(2, '0')}</strong></td>
        <td>
          <div style="font-weight:600;">${escapeHtml(cam.name)}</div>
          <div style="font-size:11px;color:var(--text-secondary);text-transform:uppercase;">${escapeHtml(cam.brand)}</div>
        </td>
        <td>
          <div style="font-size:12px;">${escapeHtml(cam.ip || 'Manual')}</div>
          <div style="font-size:11px;color:var(--text-muted);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(cam.rtsp_main)}">
            ${escapeHtml(cam.rtsp_main)}
          </div>
        </td>
        <td>
          <span class="badge ${statusColor}">${statusLabel}</span>
          ${cam.last_error ? `<div style="font-size:11px;color:#fca5a5;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(cam.last_error)}">${escapeHtml(cam.last_error)}</div>` : ''}
        </td>
        <td>
          ${(() => {
            if (cam.record_mode === 'schedule') {
              let label = '18:00–06:00';
              try {
                const rs = cam.record_schedule ? JSON.parse(cam.record_schedule) : null;
                if (rs?.continuousStart && rs?.continuousEnd) label = `${rs.continuousStart}–${rs.continuousEnd}`;
              } catch {}
              return `<span style="font-size:12px;color:var(--brand-bright);">● Auto (Movimento / Contínua ${escapeHtml(label)})</span>`;
            }
            if (cam.record_mode === 'motion') {
              return '<span style="font-size:12px;color:var(--warning);">● Por Movimento</span>';
            }
            if (cam.record_mode === 'continuous') {
              return '<span style="font-size:12px;color:var(--brand-bright);">● Direta (24h)</span>';
            }
            return '<span style="font-size:12px;color:var(--text-muted);">Desativada</span>';
          })()}
          ${cam.ai_mode && cam.ai_mode !== 'off' ? `<div style="font-size:11px;color:var(--info);">${cam.ai_mode === 'all_face' ? '<i class="ico ico-scan-face"></i>IA: Tudo + Rosto' : cam.ai_mode === 'all' ? '<i class="ico ico-scan-face"></i>IA: Tudo (Pessoas/Carros/Animais)' : cam.ai_mode === 'person_face' ? '<i class="ico ico-scan-face"></i>IA: Pessoas + Rosto' : '<i class="ico ico-scan-face"></i>IA: Somente Pessoas'}</div>` : ''}
        </td>
        <td style="text-align:right;">
          <div style="display:inline-flex;gap:6px;">
            ${canManage ? `
              <button class="btn btn-sm" data-act="test">Testar</button>
              <button class="btn btn-sm" data-act="restart">↻</button>
              <button class="btn btn-sm" data-act="edit">Editar</button>
              <button class="btn btn-sm btn-danger" data-act="delete">Excluir</button>
            ` : '<span style="font-size:11px;color:var(--text-muted);">Somente leitura</span>'}
          </div>
        </td>
      `;

      if (canManage) {
        tr.querySelector('[data-act="test"]').addEventListener('click', async () => {
          toast(`Testando stream de ${cam.name}...`);
          try {
            const probe = await api('/api/discovery/test-rtsp', { method: 'POST', body: { cameraId: cam.id } });
            toast(`${cam.name}: OK (${probe.video.codec} ${probe.video.width}x${probe.video.height} ${probe.video.fps || '?'}fps)`);
          } catch (err) {
            toast(`Falha em ${cam.name}: ${err.message}`, 'error');
          }
        });
        tr.querySelector('[data-act="restart"]').addEventListener('click', async () => {
          await api(`/api/cameras/${cam.id}/restart`, { method: 'POST' });
          toast(`Worker de ${cam.name} reiniciado.`);
          setTimeout(loadCameras, 1200);
        });
        tr.querySelector('[data-act="edit"]').addEventListener('click', () => openCameraModal(cam));
        tr.querySelector('[data-act="delete"]').addEventListener('click', async () => {
          if (!confirm(`Deseja realmente remover a câmera "${cam.name}"?`)) return;
          const delFiles = confirm('Deseja apagar também os arquivos MP4 gravados desta câmera?\n\nOK = Apagar gravações | Cancelar = Manter no disco');
          await api(`/api/cameras/${cam.id}?deleteRecordings=${delFiles ? 'true' : 'false'}`, { method: 'DELETE' });
          toast('Câmera removida.');
          await loadCameras();
        });
      }

      camerasTableBody.appendChild(tr);
    });
  }

  function updateBrandNotes() {
    const brandId = document.getElementById('camBrand').value;
    const preset = presets.find((p) => p.id === brandId);
    document.getElementById('brandNotes').textContent = preset ? preset.notes : '';
  }

  function findNextFreeChannel() {
    const used = new Set(cameras.map((c) => c.channel_number));
    for (let i = 1; i <= 8; i++) {
      if (!used.has(i)) return i;
    }
    return 1;
  }

  function syncMotionConfigVisibility() {
    const mode = document.getElementById('camRecordMode').value;
    document.getElementById('motionConfigRow').classList.toggle('hidden', mode !== 'motion' && mode !== 'schedule');
    document.getElementById('autoScheduleConfigRow')?.classList.toggle('hidden', mode !== 'schedule');
    document.getElementById('schedFields').classList.toggle('hidden', !document.getElementById('camSchedEnabled').checked);
    const aiModeEl = document.getElementById('camAiMode');
    const faceGroup = document.getElementById('camAiFaceAlertGroup');
    if (aiModeEl && faceGroup) {
      faceGroup.classList.toggle('hidden', aiModeEl.value !== 'person_face' && aiModeEl.value !== 'all_face');
      document.getElementById('aiRulesRow').classList.toggle('hidden', aiModeEl.value === 'off');
    }
  }

  function loadRoiImageForCamera(camId) {
    roiBgImg = null;
    if (!camId) { drawRoiCanvas(); return; }
    const img = new Image();
    img.onload = () => { roiBgImg = img; drawRoiCanvas(); };
    img.onerror = () => { roiBgImg = null; drawRoiCanvas(); };
    img.src = `/api/cameras/${camId}/snapshot?t=${Date.now()}`;
  }

  function openCameraModal(cam = null, prefill = null) {
    probeResultBox.classList.add('hidden');
    editingHasPassword = Boolean(cam && cam.hasPassword);
    editingDeviceUrn = cam ? (cam.device_urn || '') : (prefill?.device_urn || '');
    editingMacAddress = cam ? (cam.mac_address || '') : (prefill?.mac_address || '');
    roiZones = [];
    roiBgImg = null;
    resetRulesEditor(cam);

    if (cam) {
      document.getElementById('camModalTitle').textContent = `Editar Câmera • CH${String(cam.channel_number).padStart(2, '0')}`;
      document.getElementById('camId').value = String(cam.id);
      document.getElementById('camChannel').value = String(cam.channel_number);
      document.getElementById('camName').value = cam.name;
      document.getElementById('camBrand').value = cam.brand || 'onvif';
      document.getElementById('camIp').value = cam.ip || '';
      document.getElementById('camPort').value = String(cam.port || 554);
      document.getElementById('camUser').value = cam.username || '';
      document.getElementById('camPass').value = '';
      document.getElementById('camPass').placeholder = cam.hasPassword ? '(Deixe vazio para manter a senha atual)' : 'Senha da câmera';
      document.getElementById('camRtspMain').value = cam.rtsp_main || '';
      document.getElementById('camRtspSub').value = cam.rtsp_sub || '';
      document.getElementById('camTransport').value = cam.transport || 'tcp';
      document.getElementById('camEnabled').checked = Boolean(cam.enabled);
      document.getElementById('camRecordMode').value = cam.record_mode || (cam.record_enabled ? 'continuous' : 'off');
      try {
        const recSched = cam.record_schedule ? JSON.parse(cam.record_schedule) : null;
        document.getElementById('camRecSchedStart').value = recSched?.continuousStart || '18:00';
        document.getElementById('camRecSchedEnd').value = recSched?.continuousEnd || '06:00';
      } catch {
        document.getElementById('camRecSchedStart').value = '18:00';
        document.getElementById('camRecSchedEnd').value = '06:00';
      }
      document.getElementById('camAiMode').value = cam.ai_mode || 'off';
      document.getElementById('camAiFaceAlertMode').value = cam.ai_face_alert_mode || 'unknown_face';
      document.getElementById('camMotionSens').value = String(cam.motion_sensitivity || 50);
      document.getElementById('camMotionPre').value = String(cam.motion_pre_seconds || 4);
      document.getElementById('camMotionPost').value = String(cam.motion_post_seconds || 30);
      document.getElementById('camSnapInterval').value = String(cam.snapshot_interval_sec || 0);
      document.getElementById('camHlsTranscode').checked = Boolean(cam.hls_transcode);
      document.getElementById('camAudio').checked = Boolean(cam.audio_enabled);

      try {
        const roi = cam.motion_roi ? JSON.parse(cam.motion_roi) : null;
        if (roi && Array.isArray(roi.zones)) {
          roiZones = roi.zones;
          document.getElementById('camRoiMode').value = roi.mode || 'include';
        }
      } catch {}

      try {
        const sched = cam.motion_schedule ? JSON.parse(cam.motion_schedule) : null;
        document.getElementById('camSchedEnabled').checked = Boolean(sched && sched.enabled);
        if (sched) {
          document.getElementById('camSchedStart').value = sched.start || '00:00';
          document.getElementById('camSchedEnd').value = sched.end || '23:59';
          document.querySelectorAll('.sched-day').forEach((cb) => {
            cb.checked = !Array.isArray(sched.days) || sched.days.includes(Number(cb.value));
          });
        }
      } catch {}

      loadRoiImageForCamera(cam.id);
    } else {
      const nextCh = findNextFreeChannel();
      document.getElementById('camModalTitle').textContent = 'Adicionar Nova Câmera';
      document.getElementById('camId').value = '';
      document.getElementById('camChannel').value = String(nextCh);
      document.getElementById('camName').value = prefill?.name || `Câmera ${String(nextCh).padStart(2, '0')}`;
      document.getElementById('camBrand').value = prefill?.brand || 'onvif';
      document.getElementById('camIp').value = prefill?.ip || '';
      document.getElementById('camPort').value = String(prefill?.port || 554);
      document.getElementById('camUser').value = prefill?.username || 'admin';
      document.getElementById('camPass').value = prefill?.password || '';
      document.getElementById('camPass').placeholder = 'Senha ou chave de acesso';
      document.getElementById('camRtspMain').value = prefill?.rtsp_main || '';
      document.getElementById('camRtspSub').value = prefill?.rtsp_sub || '';
      document.getElementById('camTransport').value = prefill?.transport || 'tcp';
      document.getElementById('camEnabled').checked = true;
      document.getElementById('camRecordMode').value = 'continuous';
      document.getElementById('camRecSchedStart').value = '18:00';
      document.getElementById('camRecSchedEnd').value = '06:00';
      document.getElementById('camAiMode').value = 'off';
      document.getElementById('camAiFaceAlertMode').value = 'unknown_face';
      document.getElementById('camMotionSens').value = '65';
      document.getElementById('camMotionPre').value = '4';
      document.getElementById('camMotionPost').value = '30';
      document.getElementById('camSnapInterval').value = '0';
      document.getElementById('camSchedEnabled').checked = false;
      document.querySelectorAll('.sched-day').forEach((cb) => { cb.checked = true; });
      document.getElementById('camHlsTranscode').checked = false;
      document.getElementById('camAudio').checked = true;
      drawRoiCanvas();
    }

    syncMotionConfigVisibility();
    updateBrandNotes();
    openModal(cameraModal);
  }

  async function applyPresetPreview() {
    const brand = document.getElementById('camBrand').value;
    const ip = document.getElementById('camIp').value.trim();
    const port = Number(document.getElementById('camPort').value || 554);
    const username = document.getElementById('camUser').value;
    const password = document.getElementById('camPass').value;

    if (!ip) return toast('Informe o IP da câmera para preencher o preset.', 'warn');

    const res = await api('/api/discovery/preset-preview', {
      method: 'POST',
      body: { brand, ip, port, username, password },
    });
    document.getElementById('camRtspMain').value = res.rtsp_main;
    document.getElementById('camRtspSub').value = res.rtsp_sub;
    if (res.transport) document.getElementById('camTransport').value = res.transport;
  }

  async function testModalRtsp() {
    const camId = document.getElementById('camId').value;
    let rtspUrl = document.getElementById('camRtspMain').value.trim();
    const ip = document.getElementById('camIp').value.trim();
    if (!camId && !rtspUrl && ip) {
      await applyPresetPreview();
      rtspUrl = document.getElementById('camRtspMain').value.trim();
    }
    const username = document.getElementById('camUser').value;
    const password = document.getElementById('camPass').value;
    const transport = document.getElementById('camTransport').value;

    probeResultBox.className = 'alert-banner warning';
    probeResultBox.textContent = 'Testando conexão RTSP com ffprobe (aguarde até 10s)...';
    probeResultBox.classList.remove('hidden');

    try {
      const payload = (camId && rtspUrl.includes('****'))
        ? { cameraId: Number(camId) }
        : { rtspUrl, username, password, transport };

      const probe = await api('/api/discovery/test-rtsp', { method: 'POST', body: payload });
      const audioTxt = probe.audio ? `${probe.audio.codec} (${probe.audio.sampleRate} Hz)` : 'Sem áudio';

      if (probe.transportUsed && document.getElementById('camTransport').value !== probe.transportUsed) {
        document.getElementById('camTransport').value = probe.transportUsed;
      }

      probeResultBox.className = 'alert-banner';
      probeResultBox.style.background = 'rgba(0, 163, 53, 0.16)';
      probeResultBox.style.color = '#86efac';
      probeResultBox.innerHTML = `
        <span>
          <strong>Conexão OK (${(probe.transportUsed || transport).toUpperCase()})!</strong> Vídeo: <code>${probe.video.codec}</code> ${probe.video.width}x${probe.video.height}
          (${probe.video.fps || '?'} fps) • Áudio: <code>${audioTxt}</code>
        </span>
      `;
    } catch (err) {
      probeResultBox.className = 'alert-banner danger';
      probeResultBox.textContent = `Falha na conexão: ${err.message}`;
    }
  }

  async function loadCameras() {
    const res = await api('/api/cameras');
    cameras = res.cameras || [];
    renderCamerasTable();

    const logCam = document.getElementById('logCamFilter');
    if (logCam) {
      const cur = logCam.value;
      logCam.innerHTML = '<option value="">Todas as Câmeras</option>';
      cameras.forEach((c) => {
        const opt = document.createElement('option');
        opt.value = String(c.id);
        opt.textContent = `CH${String(c.channel_number).padStart(2, '0')} • ${c.name}`;
        logCam.appendChild(opt);
      });
      if (cur) logCam.value = cur;
    }

    const faceCam = document.getElementById('faceCamSelect');
    if (faceCam) {
      const curFaceCam = faceCam.value;
      faceCam.innerHTML = '<option value="">Ou escolha uma câmera ativa...</option>';
      cameras.forEach((c) => {
        const opt = document.createElement('option');
        opt.value = String(c.id);
        opt.textContent = `CH${String(c.channel_number).padStart(2, '0')} • ${c.name}`;
        faceCam.appendChild(opt);
      });
      if (curFaceCam) faceCam.value = curFaceCam;
    }
  }

  // ---------------- Saúde do Sistema & Logs ----------------
  async function loadHealth() {
    const data = await api('/api/health');
    const h = data.host || {};
    document.getElementById('kpiCpu').textContent = `${h.cpuPercent}%`;
    document.getElementById('kpiCpuModel').textContent = `${h.cpuCores} threads • ${h.cpuModel || ''}`.slice(0, 42);
    document.getElementById('kpiRam').textContent = `${h.ramPercent}%`;
    document.getElementById('kpiRamProc').textContent = `${h.ramUsedMb}/${h.ramTotalMb} MB • Node: ${h.processMemoryMb} MB`;
    document.getElementById('kpiTemp').textContent = h.temperatureC !== null ? `${h.temperatureC} °C` : 'N/D';
    document.getElementById('kpiCams').textContent = `${data.summary.camerasOnline} / ${data.summary.camerasTotal}`;
    document.getElementById('kpiCamsOff').textContent = `${data.summary.camerasOffline} offline`;

    const mtx = data.mediamtx || {};
    document.getElementById('kpiMtx').textContent = mtx.ready ? 'ONLINE' : 'OFFLINE';
    document.getElementById('kpiMtx').style.color = mtx.ready ? 'var(--brand-bright)' : 'var(--warning)';
    document.getElementById('kpiMtxPaths').textContent = `${mtx.pathsCount || 0} fluxos ativos`;

    const tun = data.tunnel || {};
    document.getElementById('kpiTunnel').textContent = tun.running ? 'ATIVO' : 'PARADO';
    document.getElementById('kpiTunnel').style.color = tun.running ? 'var(--brand-bright)' : 'var(--text-muted)';
    if (data.disk) {
      document.getElementById('kpiDiskFree').textContent = `Livre: ${data.disk.freeGb} GB / ${data.disk.totalGb} GB`;
    }

    const tbody = document.getElementById('healthCamerasBody');
    tbody.innerHTML = '';
    (data.cameras || []).forEach((c) => {
      const tr = document.createElement('tr');
      const lastRecTxt = c.lastRecordingAt
        ? new Date(c.lastRecordingAt).toLocaleTimeString('pt-BR', { hour12: false })
        : 'Nunca';
      const withoutTxt = c.secondsWithoutRecording !== null
        ? formatDuration(c.secondsWithoutRecording)
        : 'N/D';

      tr.innerHTML = `
        <td><strong>CH${String(c.channelNumber).padStart(2, '0')}</strong> • ${escapeHtml(c.name)}</td>
        <td>
          <span class="badge ${c.status === 'online' ? 'badge-hd' : 'badge-offline'}">${c.status.toUpperCase()}</span>
          <div style="font-size:11px;color:var(--text-muted);">FFmpeg: ${c.ffmpegRunning ? 'OK' : 'Parado'}</div>
        </td>
        <td style="font-size:12px;">${c.resolution || 'N/D'} • ${c.fps || 0} fps • ${c.bitrateKbps || 0} kbps</td>
        <td style="font-size:12px;">${c.latencyMs ? `${c.latencyMs} ms` : 'N/D'}</td>
        <td style="font-size:12px;">${lastRecTxt}<div style="font-size:11px;color:var(--text-muted);">Sem gravar: ${withoutTxt}</div></td>
        <td style="font-size:12px;">
          Reconexões: <strong>${c.reconnectCount}</strong>
          ${c.lastError ? `<div style="font-size:11px;color:#fca5a5;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(c.lastError)}">${escapeHtml(c.lastError)}</div>` : ''}
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  async function loadEvents() {
    const tbody = document.getElementById('eventsTableBody');
    if (!tbody) return;

    const params = new URLSearchParams();
    params.set('limit', '100');
    const camId = document.getElementById('logCamFilter').value;
    const evType = document.getElementById('logTypeFilter').value;
    const period = document.getElementById('logPeriodFilter').value;
    if (camId) params.set('cameraId', camId);
    if (evType) params.set('eventType', evType);
    if (period === '24h') params.set('startMs', String(Date.now() - 24 * 3600 * 1000));
    else if (period === '7d') params.set('startMs', String(Date.now() - 7 * 24 * 3600 * 1000));

    const res = await api(`/api/events?${params.toString()}`);
    const list = res.events || [];
    tbody.innerHTML = '';
    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);text-align:center;">Nenhum evento encontrado.</td></tr>';
      return;
    }

    list.forEach((ev) => {
      const tr = document.createElement('tr');
      const dt = new Date(ev.created_at).toLocaleString('pt-BR', { hour12: false });
      const ch = ev.channel_number ? `CH${String(ev.channel_number).padStart(2, '0')}` : 'Sistema';
      const badgeClass = ev.event_type === 'motion'
        ? 'badge-motion'
        : ev.event_type.includes('offline') || ev.event_type.includes('lock_on') || ev.event_type.includes('error')
          ? 'badge-rec'
          : 'badge-hd';
      tr.innerHTML = `
        <td style="white-space:nowrap;font-size:12px;color:var(--text-secondary);">${dt}</td>
        <td style="font-size:12px;">${ch}</td>
        <td><span class="badge ${badgeClass}">${escapeHtml(ev.event_type)}</span></td>
        <td style="font-size:12px;">${escapeHtml(ev.message)}</td>
      `;
      tbody.appendChild(tr);
    });
  }

  // ---------------- Storage, Settings, Tunnel, Notifications, RBAC ----------------
  function renderDiskStatus(disk, clipsBytes = null, clipsCount = null) {
    if (!disk) return;
    document.getElementById('diskSummaryText').textContent =
      `Livre: ${disk.freeGb} GB de ${disk.totalGb} GB (${disk.usedPercent}% ocupado em ${disk.path})`;

    const fill = document.getElementById('diskProgressFill');
    fill.style.width = `${Math.min(100, disk.usedPercent)}%`;
    fill.className = `progress-fill ${disk.diskFullLocked ? 'danger' : disk.usedPercent > 85 ? 'warn' : ''}`;

    const badge = document.getElementById('diskLockBadge');
    if (disk.diskFullLocked) {
      badge.className = 'badge badge-rec';
      badge.textContent = `TRAVA ATIVA (< ${disk.minFreeGb} GB)`;
    } else {
      badge.className = 'badge badge-hd';
      badge.textContent = `Trava OK (mín. ${disk.minFreeGb} GB)`;
    }

    if (clipsBytes !== null) {
      document.getElementById('clipsUsageText').textContent =
        `Total usado pelas gravações do NVR: ${formatBytes(clipsBytes)} (${clipsCount} blocos)`;
    }
  }

  async function checkLowDiskSuggestion(disk) {
    const banner = document.getElementById('diskSuggestionBanner');
    if (!disk || !disk.diskFullLocked) {
      banner.classList.add('hidden');
      return;
    }
    try {
      const drivesRes = await api('/api/system/drives');
      const best = (drivesRes.drives || [])
        .filter((d) => d.freeGb > disk.minFreeGb + 5)
        .sort((a, b) => b.freeGb - a.freeGb)[0];
      if (best) {
        banner.innerHTML = `<span>Espaço crítico no disco atual. Sugestão: o disco <strong>${best.path}</strong> tem <strong>${best.freeGb} GB livres</strong>. Use o botão "Navegar" ou "Escolher Pasta" acima para gravar lá!</span>`;
        banner.classList.remove('hidden');
      }
    } catch {}
  }

  async function loadSettingsAndStatus() {
    if (!hasPerm('manage_settings')) return;
    const [setRes, sysRes, meRes] = await Promise.all([
      api('/api/settings'),
      api('/api/system/status'),
      api('/api/auth/me'),
    ]);

    const s = setRes.settings || {};
    document.getElementById('setNvrName').value = s.nvr_name || 'NetVigia NVR';
    document.getElementById('setRecordingsDir').value = s.recordings_dir || '';
    document.getElementById('setSnapshotsDir').value = s.snapshots_dir || '';
    document.getElementById('setRetentionDays').value = s.retention_days || '10';
    document.getElementById('setSnapRetentionDays').value = s.snapshot_retention_days || '10';
    document.getElementById('setMinFreeGb').value = s.min_free_disk_gb || '15';
    document.getElementById('setSegmentSec').value = s.segment_seconds || '300';
    document.getElementById('setPreferWebrtc').checked = s.prefer_webrtc !== '0';
    document.getElementById('setWebrtcUltraLow').checked = s.webrtc_ultra_low_latency === '1';
    document.getElementById('setAiSubstream').checked = s.ai_use_substream !== '0';
    const thresholdEl = document.getElementById('setFaceThreshold');
    if (thresholdEl) {
      thresholdEl.value = s.face_similarity_threshold || '0.42';
    }
    document.getElementById('setIceStun').value = s.ice_stun_servers || 'stun:stun.l.google.com:19302';
    document.getElementById('setIceTurnUrl').value = s.ice_turn_url || '';
    document.getElementById('setIceTurnUser').value = s.ice_turn_user || '';
    document.getElementById('setIceTurnPass').placeholder = s.has_ice_turn_pass ? '(Senha configurada, deixe vazio para manter)' : 'Senha TURN';

    document.getElementById('notifSound').checked = s.notify_sound !== '0';
    document.getElementById('notifTgEnabled').checked = s.notify_telegram_enabled === '1';
    document.getElementById('notifTgToken').placeholder = s.has_telegram_bot_token ? '(Token salvo, deixe vazio para manter)' : 'Bot Token';
    document.getElementById('notifTgChat').value = s.telegram_chat_id || '';
    document.getElementById('notifEmailEnabled').checked = s.notify_email_enabled === '1';
    document.getElementById('notifSmtpHost').value = s.smtp_host || '';
    document.getElementById('notifSmtpPort').value = s.smtp_port || '587';
    document.getElementById('notifSmtpUser').value = s.smtp_user || '';
    document.getElementById('notifSmtpPass').placeholder = s.has_smtp_pass ? '(Senha salva, deixe vazio para manter)' : 'Senha SMTP';
    document.getElementById('notifSmtpTo').value = s.smtp_to || '';

    document.getElementById('secUsername').value = meRes.username || 'admin';

    renderDiskStatus(setRes.disk, sysRes.storageUsage?.clipsBytes, sysRes.storageUsage?.clipsCount);
    await checkLowDiskSuggestion(setRes.disk);
  }

  // ---------------- Users RBAC ----------------
  async function loadUsers() {
    if (!hasPerm('manage_users')) return;
    const res = await api('/api/users');
    roleDefaults = res.roleDefaults || {};
    const tbody = document.getElementById('usersTableBody');
    tbody.innerHTML = '';

    (res.users || []).forEach((u) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${escapeHtml(u.username)}</strong></td>
        <td><span class="badge badge-sd">${escapeHtml(u.role.toUpperCase())}</span></td>
        <td><span class="badge ${u.active ? 'badge-hd' : 'badge-offline'}">${u.active ? 'ATIVO' : 'INATIVO'}</span></td>
        <td style="text-align:right;">
          <button class="btn btn-sm" data-act="edit">Editar</button>
          <button class="btn btn-sm btn-danger" data-act="del">Excluir</button>
        </td>
      `;
      tr.querySelector('[data-act="edit"]').addEventListener('click', () => openUserModal(u));
      tr.querySelector('[data-act="del"]').addEventListener('click', async () => {
        if (!confirm(`Excluir usuário "${u.username}"?`)) return;
        try {
          await api(`/api/users/${u.id}`, { method: 'DELETE' });
          toast('Usuário excluído.');
          await loadUsers();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      tbody.appendChild(tr);
    });
  }

  function openUserModal(u = null) {
    document.getElementById('userModalTitle').textContent = u ? `Editar Usuário • ${u.username}` : 'Novo Usuário';
    document.getElementById('editUserId').value = u ? String(u.id) : '';
    document.getElementById('uUsername').value = u ? u.username : '';
    document.getElementById('uUsername').disabled = Boolean(u);
    document.getElementById('uRole').value = u ? u.role : 'viewer';
    document.getElementById('uPassword').value = '';
    document.getElementById('uPassword').required = !u;
    document.getElementById('uActive').checked = u ? Boolean(u.active) : true;

    const perms = u ? (u.permissions || []) : (roleDefaults.viewer || ['view_live', 'view_playback']);
    document.querySelectorAll('.u-perm').forEach((cb) => {
      cb.checked = perms.includes(cb.value);
    });
    openModal(userModal);
  }

  // ---------------- ONVIF Scanner ----------------
  async function runOnvifScan() {
    const resultsDiv = document.getElementById('onvifResults');
    const scanBtn = document.getElementById('startOnvifScanBtn');
    scanBtn.disabled = true;
    scanBtn.textContent = 'Escaneando rede...';
    resultsDiv.innerHTML = '<div style="color:var(--text-secondary);">Procurando dispositivos ONVIF e RTSP na rede local...</div>';

    try {
      const res = await api('/api/discovery/onvif-scan', { method: 'POST' });
      const devices = res.devices || [];
      resultsDiv.innerHTML = '';

      if (devices.length === 0) {
        resultsDiv.innerHTML = `
          <div class="alert-banner warning" style="border-radius:6px;">
            Nenhuma câmera encontrada automaticamente. Verifique se está na mesma rede Wi-Fi ou cadastre pelo botão + Adicionar Câmera.
          </div>
        `;
        return;
      }

      devices.forEach((dev) => {
        const card = document.createElement('div');
        card.className = 'seg-item';
        card.style.cursor = 'default';
        card.innerHTML = `
          <div>
            <div style="font-weight:600;">${escapeHtml(dev.name)} (${escapeHtml(dev.ip)})</div>
            <div style="font-size:11px;color:var(--text-secondary);">
              Modelo: ${escapeHtml(dev.hardware || 'ONVIF')} • ${escapeHtml(dev.xaddr)}
            </div>
          </div>
          <button class="btn btn-sm btn-primary">Extrair RTSP</button>
        `;
        card.querySelector('button').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = 'Conectando...';
          try {
            const user = document.getElementById('onvifUser').value;
            const pass = document.getElementById('onvifPass').value;
            const info = await api('/api/discovery/onvif-inspect', {
              method: 'POST',
              body: { xaddr: dev.xaddr, ip: dev.ip, rtspPort: dev.rtspPort || 554, username: user, password: pass },
            });

            closeModal(onvifModal);
            openCameraModal(null, {
              name: `${info.manufacturer || ''} ${info.model || dev.name}`.trim(),
              brand: info.brand || 'onvif',
              ip: dev.ip,
              port: dev.rtspPort || 554,
              username: user,
              password: pass,
              transport: info.transport || 'tcp',
              rtsp_main: info.rtsp_main,
              rtsp_sub: info.rtsp_sub,
              device_urn: dev.urn || '',
              mac_address: dev.mac || '',
            });
            toast('Streams RTSP extraídos com sucesso!');
          } catch (err) {
            toast(`Falha ONVIF (${dev.ip}): ${err.message}`, 'error');
          } finally {
            btn.disabled = false;
            btn.textContent = 'Extrair RTSP';
          }
        });
        resultsDiv.appendChild(card);
      });
    } catch (err) {
      resultsDiv.innerHTML = `<div class="alert-banner danger">${escapeHtml(err.message)}</div>`;
    } finally {
      scanBtn.disabled = false;
      scanBtn.textContent = 'Iniciar Varredura';
    }
  }

  async function init() {
    const shell = await initShell('settings');

    // Enforce tab visibility by permissions
    if (!hasPerm('manage_settings')) {
      document.querySelector('[data-set-tab="storage"]')?.classList.add('hidden');
      document.querySelector('[data-set-tab="notifications"]')?.classList.add('hidden');
    }
    if (!hasPerm('manage_users')) {
      document.getElementById('usersCard')?.classList.add('hidden');
    }
    if (shell?.me?.role !== 'admin') {
      document.getElementById('backupCard')?.classList.add('hidden');
    }
    if (shell?.me?.username) {
      document.getElementById('secUsername').value = shell.me.username;
    }

    document.querySelectorAll('[data-set-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.setTab));
    });

    if (window.location.hash === '#security') switchTab('security');
    else if (window.location.hash === '#faces') switchTab('faces');
    else if (window.location.hash === '#storage' && hasPerm('manage_settings')) switchTab('storage');
    else if (window.location.hash === '#notifications' && hasPerm('manage_settings')) switchTab('notifications');
    else if (window.location.hash === '#health') switchTab('health');
    else if (window.location.hash === '#cameras') switchTab('cameras');

    setupRoiCanvasEvents();
    setupRulesEditor();

    const presetRes = await api('/api/discovery/presets');
    presets = presetRes.presets || [];
    const brandSelect = document.getElementById('camBrand');
    brandSelect.innerHTML = '';
    presets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      brandSelect.appendChild(opt);
    });
    brandSelect.addEventListener('change', updateBrandNotes);

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(document.getElementById(btn.dataset.closeModal)));
    });

    document.getElementById('addCameraBtn').addEventListener('click', () => openCameraModal(null));
    document.getElementById('openOnvifBtn').addEventListener('click', () => {
      document.getElementById('onvifResults').innerHTML = '';
      openModal(onvifModal);
    });
    document.getElementById('startOnvifScanBtn').addEventListener('click', runOnvifScan);
    document.getElementById('applyPresetBtn').addEventListener('click', () => {
      applyPresetPreview().catch((e) => toast(e.message, 'error'));
    });
    document.getElementById('camRecordMode').addEventListener('change', syncMotionConfigVisibility);
    document.getElementById('camAiMode')?.addEventListener('change', syncMotionConfigVisibility);
    document.getElementById('camSchedEnabled').addEventListener('change', syncMotionConfigVisibility);
    document.getElementById('camRoiMode').addEventListener('change', drawRoiCanvas);
    document.getElementById('clearRoiBtn').addEventListener('click', () => {
      roiZones = [];
      drawRoiCanvas();
    });
    document.getElementById('loadRoiSnapBtn').addEventListener('click', () => {
      const cid = document.getElementById('camId').value;
      if (!cid) return toast('Salve a câmera primeiro ou edite uma câmera ativa para carregar a foto.', 'warn');
      loadRoiImageForCamera(cid);
    });
    document.getElementById('testRtspBtn').addEventListener('click', testModalRtsp);

    cameraForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const camId = document.getElementById('camId').value;
      const rawPass = document.getElementById('camPass').value;
      const recordMode = document.getElementById('camRecordMode').value;

      const schedDays = Array.from(document.querySelectorAll('.sched-day:checked')).map((c) => Number(c.value));
      const motionSchedule = {
        enabled: document.getElementById('camSchedEnabled').checked,
        start: document.getElementById('camSchedStart').value || '00:00',
        end: document.getElementById('camSchedEnd').value || '23:59',
        days: schedDays,
      };
      const motionRoi = roiZones.length > 0
        ? { mode: document.getElementById('camRoiMode').value, zones: roiZones }
        : '';
      const recordSchedule = recordMode === 'schedule'
        ? {
            continuousStart: document.getElementById('camRecSchedStart').value || '18:00',
            continuousEnd: document.getElementById('camRecSchedEnd').value || '06:00',
          }
        : '';

      if (rulePoints.length > 0) {
        toast('Termine o desenho da linha ou área antes de salvar (ou clique em Desfazer).', 'warn');
        return;
      }

      const payload = {
        channel_number: Number(document.getElementById('camChannel').value),
        name: document.getElementById('camName').value.trim(),
        brand: document.getElementById('camBrand').value,
        ip: document.getElementById('camIp').value.trim(),
        port: Number(document.getElementById('camPort').value || 554),
        username: document.getElementById('camUser').value,
        password: camId && editingHasPassword && rawPass === '' ? '__UNCHANGED__' : rawPass,
        rtsp_main: document.getElementById('camRtspMain').value.trim(),
        rtsp_sub: document.getElementById('camRtspSub').value.trim(),
        transport: document.getElementById('camTransport').value,
        enabled: document.getElementById('camEnabled').checked,
        record_mode: recordMode,
        record_enabled: recordMode !== 'off',
        ai_mode: document.getElementById('camAiMode').value,
        ai_face_alert_mode: document.getElementById('camAiFaceAlertMode').value,
        device_urn: editingDeviceUrn,
        mac_address: editingMacAddress,
        motion_sensitivity: Number(document.getElementById('camMotionSens').value || 50),
        motion_pre_seconds: Number(document.getElementById('camMotionPre').value || 4),
        motion_post_seconds: Number(document.getElementById('camMotionPost').value || 30),
        motion_roi: motionRoi,
        ai_rules: aiRules.lines.length + aiRules.areas.length > 0 ? aiRules : '',
        motion_schedule: motionSchedule,
        record_schedule: recordSchedule,
        snapshot_interval_sec: Number(document.getElementById('camSnapInterval').value || 0),
        hls_transcode: document.getElementById('camHlsTranscode').checked,
        audio_enabled: document.getElementById('camAudio').checked,
      };

      try {
        if (camId) {
          await api(`/api/cameras/${camId}`, { method: 'PUT', body: payload });
          toast('Câmera atualizada!');
        } else {
          await api('/api/cameras', { method: 'POST', body: payload });
          toast('Câmera adicionada e iniciada!');
        }
        closeModal(cameraModal);
        await loadCameras();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Storage & Folder Pickers
    document.getElementById('checkDirBtn').addEventListener('click', async () => {
      const target = document.getElementById('setRecordingsDir').value.trim();
      const out = document.getElementById('dirCheckResult');
      try {
        const res = await api('/api/system/browse-check', { method: 'POST', body: { path: target } });
        out.style.color = 'var(--brand-bright)';
        out.textContent = `${res.exists ? 'Pasta existente' : 'Será criada ao salvar'} (${res.resolved}) • Espaço livre: ${res.disk.freeGb} GB de ${res.disk.totalGb} GB`;
      } catch (err) {
        out.style.color = '#fca5a5';
        out.textContent = err.message;
      }
    });

    document.getElementById('pickNativeDirBtn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Aguardando Windows...';
      try {
        const res = await api('/api/system/pick-folder', {
          method: 'POST',
          body: { initialPath: document.getElementById('setRecordingsDir').value.trim() },
        });
        if (res.ok && res.path) {
          document.getElementById('setRecordingsDir').value = res.path;
          toast('Pasta selecionada! Clique em "Salvar Configurações Gerais" para aplicar.');
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-folder-open"></i>Escolher Pasta';
      }
    });

    const folderModal = document.getElementById('folderModal');
    let currentBrowseParent = null;
    async function loadFolderDir(targetPath) {
      const res = await api('/api/system/list-dirs', { method: 'POST', body: { path: targetPath } });
      document.getElementById('dirCurrentInput').value = res.current;
      currentBrowseParent = res.parent;
      document.getElementById('dirUpBtn').disabled = !res.parent;
      const listBox = document.getElementById('folderListBox');
      listBox.innerHTML = '';
      if (res.dirs.length === 0) {
        listBox.innerHTML = '<div style="color:var(--text-muted);padding:10px;font-size:12px;">Nenhuma subpasta aqui.</div>';
        return;
      }
      res.dirs.forEach((d) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'seg-item';
        row.style.width = '100%';
        row.style.textAlign = 'left';
        row.innerHTML = `<span><i class="ico ico-folder"></i>${escapeHtml(d.name)}</span><span style="font-size:11px;color:var(--text-muted);">Abrir →</span>`;
        row.addEventListener('click', () => loadFolderDir(d.path));
        listBox.appendChild(row);
      });
    }

    document.getElementById('browseDirBtn').addEventListener('click', async () => {
      try {
        const drivesRes = await api('/api/system/drives');
        const drivesBar = document.getElementById('drivesBar');
        drivesBar.innerHTML = '';
        (drivesRes.drives || []).forEach((drv) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn btn-sm';
          b.textContent = `${drv.path} (${drv.freeGb} GB livres)`;
          b.addEventListener('click', () => loadFolderDir(drv.path));
          drivesBar.appendChild(b);
        });
        await loadFolderDir(document.getElementById('setRecordingsDir').value.trim());
        openModal(folderModal);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    document.getElementById('dirUpBtn').addEventListener('click', () => {
      if (currentBrowseParent) loadFolderDir(currentBrowseParent);
    });
    document.getElementById('createFolderBtn').addEventListener('click', async () => {
      const parentPath = document.getElementById('dirCurrentInput').value;
      const folderName = document.getElementById('newFolderNameInput').value.trim();
      if (!folderName) return toast('Digite o nome da nova pasta.', 'warn');
      try {
        const res = await api('/api/system/create-dir', { method: 'POST', body: { parentPath, folderName } });
        document.getElementById('newFolderNameInput').value = '';
        await loadFolderDir(res.path);
        toast(`Pasta criada: ${res.path}`);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    document.getElementById('selectCurrentDirBtn').addEventListener('click', () => {
      document.getElementById('setRecordingsDir').value = document.getElementById('dirCurrentInput').value;
      closeModal(folderModal);
      document.getElementById('checkDirBtn').click();
    });

    document.getElementById('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const body = {
          nvr_name: document.getElementById('setNvrName').value.trim(),
          recordings_dir: document.getElementById('setRecordingsDir').value.trim(),
          snapshots_dir: document.getElementById('setSnapshotsDir').value.trim(),
          retention_days: Number(document.getElementById('setRetentionDays').value),
          snapshot_retention_days: Number(document.getElementById('setSnapRetentionDays').value),
          min_free_disk_gb: Number(document.getElementById('setMinFreeGb').value),
          segment_seconds: Number(document.getElementById('setSegmentSec').value),
          prefer_webrtc: document.getElementById('setPreferWebrtc').checked,
          webrtc_ultra_low_latency: document.getElementById('setWebrtcUltraLow').checked,
          ai_use_substream: document.getElementById('setAiSubstream').checked,
          ice_stun_servers: document.getElementById('setIceStun').value.trim(),
          ice_turn_url: document.getElementById('setIceTurnUrl').value.trim(),
          ice_turn_user: document.getElementById('setIceTurnUser').value.trim(),
        };
        const turnPass = document.getElementById('setIceTurnPass').value;
        if (turnPass) body.ice_turn_pass = turnPass;

        const res = await api('/api/settings', { method: 'PUT', body });
        renderDiskStatus(res.disk);
        await checkLowDiskSuggestion(res.disk);
        toast('Configurações gerais salvas!');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('clearTurnBtn')?.addEventListener('click', async () => {
      try {
        await api('/api/settings', { method: 'PUT', body: { clear_ice_turn: true } });
        document.getElementById('setIceTurnUrl').value = '';
        document.getElementById('setIceTurnUser').value = '';
        document.getElementById('setIceTurnPass').value = '';
        document.getElementById('setIceTurnPass').placeholder = 'Senha TURN';
        toast('Campos TURN limpos! Usando STUN padrão + fallback HLS.');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Prevent browser credential autofill on TURN/SMTP config inputs
    ['setIceTurnUser', 'setIceTurnPass', 'notifSmtpUser', 'notifSmtpPass'].forEach((fid) => {
      const el = document.getElementById(fid);
      if (!el) return;
      el.readOnly = true;
      el.addEventListener('focus', () => {
        el.readOnly = false;
      }, { once: true });
    });

    document.getElementById('runRetentionBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/system/retention/run', { method: 'POST' });
        renderDiskStatus(res.disk);
        const s = res.stats || {};
        toast(`Limpeza concluída: ${s.deletedByAge || 0} por idade, ${s.deletedByDisk || 0} por espaço livre.`);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Notifications Form & Test Buttons
    document.getElementById('notificationsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const body = {
          notify_sound: document.getElementById('notifSound').checked,
          notify_telegram_enabled: document.getElementById('notifTgEnabled').checked,
          telegram_chat_id: document.getElementById('notifTgChat').value.trim(),
          notify_email_enabled: document.getElementById('notifEmailEnabled').checked,
          smtp_host: document.getElementById('notifSmtpHost').value.trim(),
          smtp_port: document.getElementById('notifSmtpPort').value.trim(),
          smtp_user: document.getElementById('notifSmtpUser').value.trim(),
          smtp_to: document.getElementById('notifSmtpTo').value.trim(),
        };
        const tgTok = document.getElementById('notifTgToken').value.trim();
        if (tgTok) body.telegram_bot_token = tgTok;
        const smtpPass = document.getElementById('notifSmtpPass').value;
        if (smtpPass) body.smtp_pass = smtpPass;

        await api('/api/settings', { method: 'PUT', body });
        toast('Configurações de notificação salvas!');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('testTelegramBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/notifications/test', {
          method: 'POST',
          body: {
            channel: 'telegram',
            telegram_bot_token: document.getElementById('notifTgToken').value.trim(),
            telegram_chat_id: document.getElementById('notifTgChat').value.trim(),
          },
        });
        toast(res.message);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('testEmailBtn').addEventListener('click', async () => {
      try {
        const res = await api('/api/notifications/test', {
          method: 'POST',
          body: {
            channel: 'email',
            smtp_host: document.getElementById('notifSmtpHost').value.trim(),
            smtp_port: document.getElementById('notifSmtpPort').value.trim(),
            smtp_user: document.getElementById('notifSmtpUser').value.trim(),
            smtp_pass: document.getElementById('notifSmtpPass').value,
            smtp_to: document.getElementById('notifSmtpTo').value.trim(),
          },
        });
        toast(res.message);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Cloudflare Tunnel
    const tunnelModeEl = document.getElementById('tunnelMode');
    const tunnelTokenFields = document.getElementById('tunnelTokenFields');
    const syncTunnelMode = () => tunnelTokenFields.classList.toggle('hidden', tunnelModeEl.value !== 'token');
    tunnelModeEl.addEventListener('change', syncTunnelMode);

    function renderTunnelStatus(st) {
      document.getElementById('tunnelMissingAlert').classList.toggle('hidden', Boolean(st.installed));
      document.getElementById('tunnelVersionLabel').textContent = st.installed ? `Instalado: ${st.version}` : '';
      tunnelModeEl.value = st.mode || 'quick';
      document.getElementById('tunnelAutoStart').checked = Boolean(st.autoStart);
      if (st.customUrl) document.getElementById('tunnelCustomUrl').value = st.customUrl;
      syncTunnelMode();

      const badge = document.getElementById('tunnelStatusBadge');
      const startBtn = document.getElementById('startTunnelBtn');
      const stopBtn = document.getElementById('stopTunnelBtn');
      if (st.running) {
        badge.className = 'badge badge-hd';
        badge.textContent = st.status === 'running' ? 'ONLINE (HTTPS)' : 'CONECTANDO...';
        startBtn.classList.add('hidden');
        stopBtn.classList.remove('hidden');
      } else {
        badge.className = 'badge badge-offline';
        badge.textContent = 'Desconectado';
        startBtn.classList.remove('hidden');
        stopBtn.classList.add('hidden');
      }

      const publicBox = document.getElementById('tunnelPublicBox');
      const publicLink = document.getElementById('tunnelPublicLink');
      if (st.publicUrl && st.running) {
        publicBox.classList.remove('hidden');
        publicLink.href = st.publicUrl;
        publicLink.textContent = st.publicUrl;
      } else {
        publicBox.classList.add('hidden');
      }

      const errBox = document.getElementById('tunnelErrorBox');
      if (st.lastError) {
        errBox.textContent = st.lastError;
        errBox.classList.remove('hidden');
      } else {
        errBox.classList.add('hidden');
      }
    }

    async function refreshTunnelStatus() {
      if (!hasPerm('manage_settings')) return;
      try {
        renderTunnelStatus(await api('/api/tunnel/status'));
      } catch {}
    }

    document.getElementById('startTunnelBtn').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Conectando Cloudflare...';
      try {
        const payload = {
          mode: tunnelModeEl.value,
          autoStart: document.getElementById('tunnelAutoStart').checked,
          customUrl: document.getElementById('tunnelCustomUrl').value.trim(),
        };
        const tok = document.getElementById('tunnelToken').value.trim();
        if (tok) payload.token = tok;
        const st = await api('/api/tunnel/start', { method: 'POST', body: payload });
        renderTunnelStatus(st);
        toast(st.publicUrl ? 'Cloudflare Tunnel ativo! Link HTTPS gerado.' : 'Cloudflare Tunnel iniciado.');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '▶ Iniciar Túnel HTTPS';
      }
    });

    document.getElementById('stopTunnelBtn').addEventListener('click', async () => {
      renderTunnelStatus(await api('/api/tunnel/stop', { method: 'POST' }));
      toast('Cloudflare Tunnel encerrado.');
    });

    document.getElementById('copyTunnelUrlBtn').addEventListener('click', async () => {
      const url = document.getElementById('tunnelPublicLink').textContent;
      if (url) {
        await navigator.clipboard.writeText(url).catch(() => {});
        toast('Link HTTPS copiado!');
      }
    });

    // Security & Users
    document.getElementById('passwordForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const newPassword = document.getElementById('secNewPass').value;
      const confirmPass = document.getElementById('secConfirmPass').value;
      if (newPassword !== confirmPass) return toast('A nova senha e a confirmação não conferem.', 'error');
      try {
        await api('/api/auth/change-password', {
          method: 'POST',
          body: {
            newUsername: document.getElementById('secUsername').value.trim(),
            currentPassword: document.getElementById('secCurrentPass').value,
            newPassword,
          },
        });
        toast('Credenciais atualizadas!');
        document.getElementById('defaultPasswordBanner')?.classList.add('hidden');
        document.getElementById('secCurrentPass').value = '';
        document.getElementById('secNewPass').value = '';
        document.getElementById('secConfirmPass').value = '';
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('addUserBtn').addEventListener('click', () => openUserModal(null));
    document.getElementById('uRole').addEventListener('change', () => {
      const defs = roleDefaults[document.getElementById('uRole').value] || [];
      document.querySelectorAll('.u-perm').forEach((cb) => {
        cb.checked = defs.includes(cb.value);
      });
    });

    document.getElementById('userForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const uid = document.getElementById('editUserId').value;
      const perms = Array.from(document.querySelectorAll('.u-perm:checked')).map((c) => c.value);
      const body = {
        username: document.getElementById('uUsername').value.trim(),
        role: document.getElementById('uRole').value,
        active: document.getElementById('uActive').checked,
        permissions: perms,
      };
      const pass = document.getElementById('uPassword').value;
      if (pass) body.password = pass;

      try {
        if (uid) {
          await api(`/api/users/${uid}`, { method: 'PUT', body });
          toast('Usuário atualizado!');
        } else {
          await api('/api/users', { method: 'POST', body });
          toast('Usuário criado!');
        }
        closeModal(userModal);
        await loadUsers();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('refreshHealthBtn').addEventListener('click', () => loadHealth().catch((e) => toast(e.message, 'error')));
    document.getElementById('refreshEventsBtn').addEventListener('click', () => loadEvents().catch((e) => toast(e.message, 'error')));

    // Tailscale Private Fixed Link
    function renderTailscaleStatus(ts) {
      const badge = document.getElementById('tsStatusBadge');
      const missingBox = document.getElementById('tsMissingBox');
      const linksBox = document.getElementById('tsLinksBox');
      const authBox = document.getElementById('tsAuthBox');
      const primaryLink = document.getElementById('tsPrimaryLink');
      const secInfo = document.getElementById('tsSecondaryInfo');
      const authLink = document.getElementById('tsAuthLink');
      const loginBtn = document.getElementById('tsLoginBtn');
      const serveOnBtn = document.getElementById('tsServeOnBtn');
      const serveOffBtn = document.getElementById('tsServeOffBtn');

      missingBox.classList.toggle('hidden', Boolean(ts.installed));
      if (!ts.installed) {
        badge.className = 'badge badge-offline';
        badge.textContent = 'Não instalado';
        linksBox.classList.add('hidden');
        authBox.classList.add('hidden');
        loginBtn.classList.add('hidden');
        serveOnBtn.classList.add('hidden');
        serveOffBtn.classList.add('hidden');
        return;
      }

      if (ts.loggedIn) {
        badge.className = 'badge badge-hd';
        badge.textContent = ts.serveActive ? 'ONLINE (HTTPS FIXO)' : 'ONLINE (LINK FIXO)';
        authBox.classList.add('hidden');
        loginBtn.classList.add('hidden');
        linksBox.classList.remove('hidden');

        const bestUrl = ts.httpsServeUrl || ts.httpUrl || ts.dnsHttpUrl;
        primaryLink.href = bestUrl || '#';
        primaryLink.textContent = bestUrl || '(Aguardando IP)';

        const altParts = [];
        if (ts.httpUrl && bestUrl !== ts.httpUrl) altParts.push(`IP direto: ${ts.httpUrl}`);
        if (ts.dnsHttpUrl && bestUrl !== ts.dnsHttpUrl) altParts.push(`Nome: ${ts.dnsHttpUrl}`);
        if (ts.hostName) altParts.push(`PC: ${ts.hostName}`);
        secInfo.textContent = altParts.join(' • ');

        serveOnBtn.classList.toggle('hidden', Boolean(ts.serveActive));
        serveOffBtn.classList.toggle('hidden', !ts.serveActive);
      } else {
        badge.className = 'badge badge-motion';
        badge.textContent = 'Aguardando Login';
        linksBox.classList.add('hidden');
        authBox.classList.remove('hidden');
        loginBtn.classList.remove('hidden');
        serveOnBtn.classList.add('hidden');
        serveOffBtn.classList.add('hidden');
        if (ts.authUrl) {
          authLink.href = ts.authUrl;
          authLink.classList.remove('hidden');
        } else {
          authLink.classList.add('hidden');
        }
      }
    }

    async function refreshTailscaleStatus() {
      if (!hasPerm('manage_settings')) return;
      try {
        renderTailscaleStatus(await api('/api/tailscale/status'));
      } catch {}
    }

    document.getElementById('tsRefreshBtn')?.addEventListener('click', () => {
      refreshTailscaleStatus();
    });

    document.getElementById('tsLoginBtn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Gerando link...';
      try {
        const res = await api('/api/tailscale/login', { method: 'POST' });
        renderTailscaleStatus(res);
        if (res.authUrl) {
          window.open(res.authUrl, '_blank', 'noopener');
          toast('Autorize na aba que abriu e depois clique em Atualizar Status.');
        } else if (res.loggedIn) {
          toast('Tailscale conectado!');
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-link"></i>Conectar PC ao Tailscale';
      }
    });

    document.getElementById('tsServeOnBtn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const res = await api('/api/tailscale/serve', { method: 'POST', body: { enabled: true } });
        renderTailscaleStatus(res);
        toast('HTTPS fixo do Tailscale ativado!');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('tsServeOffBtn')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/tailscale/serve', { method: 'POST', body: { enabled: false } });
        renderTailscaleStatus(res);
        toast('HTTPS Serve desativado.');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('copyTsUrlBtn')?.addEventListener('click', async () => {
      const url = document.getElementById('tsPrimaryLink')?.textContent;
      if (url) {
        await navigator.clipboard.writeText(url).catch(() => {});
        toast('Link fixo Tailscale copiado!');
      }
    });

    // ---------------- Rostos Autorizados & IA Local ----------------
    let pendingFaceBase64 = '';

    function fileToResizedDataUrl(file, maxDim = 1280) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Falha ao ler o arquivo de imagem.'));
        reader.onload = () => {
          const img = new Image();
          img.onerror = () => reject(new Error('Arquivo selecionado não é uma imagem válida.'));
          img.onload = () => {
            let w = img.naturalWidth || img.width;
            let h = img.naturalHeight || img.height;
            if (w > maxDim || h > maxDim) {
              const scale = maxDim / Math.max(w, h);
              w = Math.round(w * scale);
              h = Math.round(h * scale);
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            canvas.getContext('2d').drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.92));
          };
          img.src = reader.result;
        };
        reader.readAsDataURL(file);
      });
    }

    function blobToDataUrl(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Falha ao converter imagem da câmera.'));
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
    }

    function setFacePreview(dataUrl, infoText) {
      pendingFaceBase64 = dataUrl || '';
      const wrap = document.getElementById('facePreviewWrap');
      const img = document.getElementById('facePreviewImg');
      const info = document.getElementById('facePreviewInfo');
      if (!wrap || !img || !info) return;
      if (!pendingFaceBase64) {
        wrap.classList.add('hidden');
        img.src = '';
        return;
      }
      img.src = pendingFaceBase64;
      info.textContent = infoText || 'Foto selecionada.';
      wrap.classList.remove('hidden');
    }

    async function loadFacesAndAiStatus() {
      const [aiSt, facesRes] = await Promise.all([
        api('/api/ai/status'),
        api('/api/faces'),
      ]);

      const badge = document.getElementById('aiEngineBadge');
      const info = document.getElementById('aiModelsInfo');
      if (badge && info) {
        if (aiSt.available && aiSt.faceAvailable) {
          badge.className = 'badge badge-hd';
          badge.textContent = aiSt.loaded ? 'IA ATIVA EM MEMÓRIA' : 'IA PRONTA (SOB DEMANDA)';
        } else if (aiSt.available) {
          badge.className = 'badge badge-motion';
          badge.textContent = 'SOMENTE PESSOAS';
        } else {
          badge.className = 'badge badge-offline';
          badge.textContent = 'IA INDISPONÍVEL';
        }
        const m = aiSt.models || {};
        info.textContent =
          `Modelos ONNX: YOLOv8n (${m.yolo ? 'OK' : 'Faltando'}), YuNet (${m.yunet ? 'OK' : 'Faltando'}), SFace (${m.sface ? 'OK' : 'Faltando'})` +
          (aiSt.totalInferences ? ` • ${aiSt.totalInferences} análises (${aiSt.lastInferenceMs} ms)` : '');
      }

      const list = facesRes.faces || [];
      const countEl = document.getElementById('facesCountLabel');
      const wrap = document.getElementById('facesListWrap');
      if (countEl) countEl.textContent = String(list.length);
      if (!wrap) return;

      wrap.innerHTML = '';
      if (list.length === 0) {
        wrap.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:16px;text-align:center;">Nenhum rosto autorizado cadastrado ainda.</div>';
        return;
      }

      const canManage = hasPerm('manage_cameras');
      list.forEach((f) => {
        const card = document.createElement('div');
        card.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px;background:var(--bg-card);border:1px solid var(--border);border-radius:6px;';
        card.innerHTML = `
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            ${f.photoUrl
              ? `<img src="${escapeHtml(f.photoUrl)}" alt="${escapeHtml(f.name)}" style="width:52px;height:52px;object-fit:cover;border-radius:6px;border:1px solid var(--border);flex-shrink:0;" />`
              : `<div style="width:52px;height:52px;border-radius:6px;background:var(--bg-elevated);display:flex;align-items:center;justify-content:center;font-weight:700;">${escapeHtml(f.name.slice(0, 2).toUpperCase())}</div>`}
            <div style="min-width:0;">
              <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span>${escapeHtml(f.name)}</span>
                <span class="badge ${f.active ? 'badge-hd' : 'badge-offline'}">${f.active ? 'ATIVO' : 'PAUSADO'}</span>
              </div>
              <div style="font-size:11px;color:var(--text-secondary);">
                ${escapeHtml(f.role_label)} • ${f.sample_count || 1} foto(s)
              </div>
              ${f.notes ? `<div style="font-size:11px;color:var(--text-muted);">${escapeHtml(f.notes)}</div>` : ''}
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
            ${canManage ? `
              <button type="button" class="btn btn-sm" data-face-act="cam-sample" title="Capturar ângulo direto da câmera">+ Câmera</button>
              <button type="button" class="btn btn-sm" data-face-act="sample" title="Enviar outra foto de arquivo">+ Arquivo</button>
              <button type="button" class="btn btn-sm" data-face-act="toggle">${f.active ? 'Pausar' : 'Ativar'}</button>
              <button type="button" class="btn btn-sm btn-danger" data-face-act="delete">Excluir</button>
            ` : ''}
          </div>
        `;

        if (canManage) {
          card.querySelector('[data-face-act="cam-sample"]').addEventListener('click', async () => {
            try {
              let imageBase64 = '';
              if (faceLiveActive && faceLiveVideo && faceLiveVideo.readyState >= 2 && faceLiveVideo.videoWidth > 0) {
                imageBase64 = captureFrameFromVideo(faceLiveVideo);
              }
              if (!imageBase64) {
                const selectedCam = document.getElementById('faceCamSelect')?.value
                  || (cameras.find((c) => c.enabled && c.status === 'online')?.id)
                  || (cameras[0]?.id);
                if (!selectedCam) {
                  return toast('Nenhuma câmera ativa disponível para capturar.', 'warn');
                }
                const resp = await fetch(`/api/cameras/${selectedCam}/snapshot?t=${Date.now()}`, { credentials: 'same-origin' });
                if (!resp.ok) throw new Error('Câmera offline ou sem imagem disponível.');
                imageBase64 = await blobToDataUrl(await resp.blob());
              }
              toast(`Analisando rosto da câmera para ${f.name}...`);
              await api(`/api/faces/${f.id}/samples`, { method: 'POST', body: { imageBase64 } });
              toast(`Novo ângulo da câmera adicionado para ${f.name}!`);
              await loadFacesAndAiStatus();
            } catch (err) {
              toast(err.message, 'error');
            }
          });

          card.querySelector('[data-face-act="sample"]').addEventListener('click', () => {
            const picker = document.createElement('input');
            picker.type = 'file';
            picker.accept = 'image/*';
            picker.addEventListener('change', async () => {
              const file = picker.files && picker.files[0];
              if (!file) return;
              try {
                toast('Extraindo ângulo facial...');
                const imageBase64 = await fileToResizedDataUrl(file, 1280);
                await api(`/api/faces/${f.id}/samples`, { method: 'POST', body: { imageBase64 } });
                toast(`Novo ângulo adicionado para ${f.name}!`);
                await loadFacesAndAiStatus();
              } catch (err) {
                toast(err.message, 'error');
              }
            });
            picker.click();
          });

          card.querySelector('[data-face-act="toggle"]').addEventListener('click', async () => {
            try {
              await api(`/api/faces/${f.id}`, { method: 'PUT', body: { active: !f.active } });
              await loadFacesAndAiStatus();
            } catch (err) {
              toast(err.message, 'error');
            }
          });

          card.querySelector('[data-face-act="delete"]').addEventListener('click', async () => {
            if (!confirm(`Remover o rosto autorizado "${f.name}"?`)) return;
            try {
              await api(`/api/faces/${f.id}`, { method: 'DELETE' });
              toast('Rosto removido.');
              await loadFacesAndAiStatus();
            } catch (err) {
              toast(err.message, 'error');
            }
          });
        }

        wrap.appendChild(card);
      });
    }

    loadFacesRef = loadFacesAndAiStatus;

    // Live camera preview helper inside Rostos (IA)
    let faceLiveActive = false;
    let faceLivePc = null;
    let faceLiveHls = null;
    let faceLiveSessionUrl = '';
    const faceLiveBox = document.getElementById('faceLiveBox');
    const faceLiveVideo = document.getElementById('faceLiveVideo');
    const faceLiveStatus = document.getElementById('faceLiveStatus');
    const faceToggleLiveBtn = document.getElementById('faceToggleLiveCamBtn');

    function captureFrameFromVideo(videoEl) {
      if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return '';
      let w = videoEl.videoWidth;
      let h = videoEl.videoHeight;
      if (w > 1280 || h > 1280) {
        const s = 1280 / Math.max(w, h);
        w = Math.round(w * s);
        h = Math.round(h * s);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(videoEl, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.94);
    }

    function stopFaceLivePreview() {
      faceLiveActive = false;
      if (faceLiveHls) {
        try { faceLiveHls.destroy(); } catch {}
        faceLiveHls = null;
      }
      if (faceLivePc) {
        try { faceLivePc.close(); } catch {}
        faceLivePc = null;
      }
      if (faceLiveSessionUrl) {
        fetch(faceLiveSessionUrl, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
        faceLiveSessionUrl = '';
      }
      if (faceLiveVideo) {
        faceLiveVideo.srcObject = null;
        faceLiveVideo.removeAttribute('src');
      }
      if (faceLiveBox) faceLiveBox.classList.add('hidden');
      if (faceToggleLiveBtn) faceToggleLiveBtn.innerHTML = '<i class="ico ico-cctv"></i>Abrir Câmera Ao Vivo';
    }
    stopFaceLiveRef = stopFaceLivePreview;

    async function startFaceLivePreview(camId) {
      stopFaceLivePreview();
      if (!camId || !faceLiveBox || !faceLiveVideo) return;
      faceLiveActive = true;
      faceLiveBox.classList.remove('hidden');
      if (faceToggleLiveBtn) faceToggleLiveBtn.textContent = '■ Fechar Câmera Ao Vivo';
      if (faceLiveStatus) faceLiveStatus.textContent = 'Conectando stream ao vivo...';

      const startHlsFallback = () => {
        if (!faceLiveActive) return;
        const url = `/hls/${camId}/main/index.m3u8`;
        if (window.Hls && window.Hls.isSupported()) {
          const hls = new window.Hls({ lowLatencyMode: false, liveSyncDurationCount: 2 });
          hls.loadSource(url);
          hls.attachMedia(faceLiveVideo);
          hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
            faceLiveVideo.play().catch(() => {});
            if (faceLiveStatus) faceLiveStatus.textContent = 'Ao vivo (HLS). Posicione o rosto e clique em Congelar.';
          });
          faceLiveHls = hls;
        } else {
          faceLiveVideo.src = url;
          faceLiveVideo.play().catch(() => {});
          if (faceLiveStatus) faceLiveStatus.textContent = 'Ao vivo. Posicione o rosto e clique em Congelar.';
        }
      };

      try {
        const cfg = await api('/api/webrtc/config');
        if (!faceLiveActive) return;
        if (!cfg.preferWebRtc || !cfg.mediamtxReady || !window.RTCPeerConnection) {
          return startHlsFallback();
        }
        const pc = new RTCPeerConnection({ iceServers: cfg.iceServers || [] });
        faceLivePc = pc;
        pc.addTransceiver('video', { direction: 'recvonly' });
        const remote = new MediaStream();
        faceLiveVideo.srcObject = remote;
        pc.ontrack = (ev) => {
          faceLiveVideo.srcObject = (ev.streams && ev.streams[0]) ? ev.streams[0] : remote;
          if (!ev.streams || !ev.streams[0]) remote.addTrack(ev.track);
          faceLiveVideo.play().catch(() => {});
        };
        pc.onconnectionstatechange = () => {
          if (!faceLiveActive || faceLivePc !== pc) return;
          if (pc.connectionState === 'connected') {
            if (faceLiveStatus) faceLiveStatus.textContent = 'Ao vivo em tempo real (WebRTC). Posicione o rosto e clique em Congelar.';
          } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            startHlsFallback();
          }
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await new Promise((res) => {
          if (pc.iceGatheringState === 'complete') return res();
          const t = setTimeout(res, 350);
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); }
          };
        });
        if (!faceLiveActive || faceLivePc !== pc) return;
        const resp = await fetch(`/api/webrtc/${camId}/main/whep`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/sdp' },
          body: pc.localDescription.sdp,
        });
        if (!resp.ok) throw new Error('WHEP indisponível');
        const loc = resp.headers.get('location');
        if (loc) faceLiveSessionUrl = loc;
        await pc.setRemoteDescription({ type: 'answer', sdp: await resp.text() });
      } catch {
        startHlsFallback();
      }
    }

    document.getElementById('saveFaceThresholdBtn')?.addEventListener('click', async () => {
      const val = document.getElementById('setFaceThreshold')?.value || '0.42';
      try {
        await api('/api/settings', { method: 'PUT', body: { face_similarity_threshold: val } });
        toast('Rigor de reconhecimento facial salvo!');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    faceToggleLiveBtn?.addEventListener('click', () => {
      if (faceLiveActive) {
        stopFaceLivePreview();
        return;
      }
      const select = document.getElementById('faceCamSelect');
      let cid = select?.value;
      if (!cid && cameras.length > 0) {
        const best = cameras.find((c) => c.enabled && c.status === 'online') || cameras[0];
        if (best && select) {
          select.value = String(best.id);
          cid = String(best.id);
        }
      }
      if (!cid) return toast('Nenhuma câmera cadastrada.', 'warn');
      startFaceLivePreview(cid);
    });

    document.getElementById('faceFreezeLiveBtn')?.addEventListener('click', () => {
      const dataUrl = captureFrameFromVideo(faceLiveVideo);
      if (!dataUrl) {
        return toast('Aguarde a imagem da câmera aparecer antes de congelar.', 'warn');
      }
      setFacePreview(dataUrl, 'Quadro congelado do vídeo ao vivo! Preencha o nome e clique em Cadastrar.');
      toast('Foto congelada com sucesso!');
    });

    document.getElementById('refreshAiStatusBtn')?.addEventListener('click', () => {
      loadFacesAndAiStatus().catch((e) => toast(e.message, 'error'));
    });

    document.getElementById('faceFileInput')?.addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await fileToResizedDataUrl(file, 1280);
        setFacePreview(dataUrl, `Arquivo carregado (${file.name}). Clique em Cadastrar.`);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('faceCaptureCamBtn')?.addEventListener('click', async () => {
      const cid = document.getElementById('faceCamSelect')?.value;
      if (!cid) return toast('Selecione uma câmera ativa primeiro.', 'warn');
      try {
        const resp = await fetch(`/api/cameras/${cid}/snapshot?t=${Date.now()}`, { credentials: 'same-origin' });
        if (!resp.ok) throw new Error('Câmera offline ou sem imagem disponível.');
        const blob = await resp.blob();
        const dataUrl = await blobToDataUrl(blob);
        setFacePreview(dataUrl, 'Foto capturada da câmera. Se o rosto estiver visível, clique em Cadastrar.');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('faceEnrollForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!pendingFaceBase64) {
        return toast('Selecione uma foto ou capture da câmera antes de cadastrar.', 'warn');
      }
      const btn = document.getElementById('faceEnrollSubmitBtn');
      btn.disabled = true;
      btn.textContent = 'Analisando rosto...';
      try {
        const res = await api('/api/faces', {
          method: 'POST',
          body: {
            name: document.getElementById('faceName').value.trim(),
            role_label: document.getElementById('faceRoleLabel').value,
            notes: document.getElementById('faceNotes').value.trim(),
            imageBase64: pendingFaceBase64,
          },
        });
        toast(`Rosto de ${res.face.name} cadastrado com sucesso! (${Math.round((res.faceScore || 0) * 100)}%)`);
        document.getElementById('faceEnrollForm').reset();
        setFacePreview('', '');
        await loadFacesAndAiStatus();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-check"></i>Cadastrar Rosto Autorizado';
      }
    });

    // ---------------- Backup Export & Import (.zip) ----------------
    document.getElementById('exportBackupBtn')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const includeSnaps = Boolean(document.getElementById('backupIncludeSnapshots')?.checked);
      btn.disabled = true;
      btn.textContent = 'Gerando arquivo .zip...';
      try {
        const resp = await fetch(`/api/backup/export?includeSnapshots=${includeSnaps ? 'true' : 'false'}`, {
          credentials: 'same-origin',
        });
        if (resp.status === 401) {
          window.location.href = '/login.html';
          return;
        }
        if (!resp.ok) {
          const errData = await resp.json().catch(() => ({}));
          throw new Error(errData.error || `Erro HTTP ${resp.status}`);
        }
        const blob = await resp.blob();
        const disp = resp.headers.get('content-disposition') || '';
        const nameMatch = disp.match(/filename="?([^"]+)"?/i);
        const fileName = nameMatch ? nameMatch[1] : `netvigia-backup-${Date.now()}.zip`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        toast('Backup exportado com sucesso!');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-package"></i>Baixar Backup Completo (.zip)';
      }
    });

    document.getElementById('importBackupBtn')?.addEventListener('click', async (ev) => {
      const fileInput = document.getElementById('backupImportFile');
      const file = fileInput?.files?.[0];
      if (!file) {
        return toast('Selecione um arquivo .zip de backup primeiro.', 'warn');
      }
      if (!confirm('A restauração substituirá as câmeras, configurações, usuários e rostos atuais pelos do backup.\n\nUma cópia de segurança do estado atual será salva automaticamente antes.\n\nDeseja continuar?')) {
        return;
      }

      const btn = ev.currentTarget;
      const resultBox = document.getElementById('backupImportResult');
      btn.disabled = true;
      btn.textContent = 'Restaurando backup...';
      try {
        const buf = await file.arrayBuffer();
        const resp = await fetch('/api/backup/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        if (resp.status === 401) {
          window.location.href = '/login.html';
          return;
        }
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || `Erro HTTP ${resp.status}`);
        }

        const r = data.restored || {};
        const warns = Array.isArray(data.warnings) && data.warnings.length > 0
          ? `<div style="margin-top:6px;color:#fcd34d;"><i class="ico ico-triangle-alert"></i>${data.warnings.map(escapeHtml).join('<br><i class="ico ico-triangle-alert"></i>')}</div>`
          : '';
        if (resultBox) {
          resultBox.className = 'alert-banner';
          resultBox.style.background = 'rgba(0, 163, 53, 0.16)';
          resultBox.style.color = '#86efac';
          resultBox.innerHTML = `
            <div>
              <strong>Backup restaurado com sucesso!</strong>
              Câmeras: ${r.cameras ?? 0} • Usuários: ${r.users ?? 0} • Rostos IA: ${r.authorizedFaces ?? 0}.
              Reiniciando sessão em instantes...
              ${warns}
            </div>
          `;
          resultBox.classList.remove('hidden');
        }
        toast('Backup restaurado! Redirecionando para o login...');
        setTimeout(() => { window.location.href = '/login.html'; }, 2200);
      } catch (err) {
        if (resultBox) {
          resultBox.className = 'alert-banner danger';
          resultBox.textContent = `Falha na restauração: ${err.message}`;
          resultBox.classList.remove('hidden');
        }
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="ico ico-archive-restore"></i>Restaurar Backup (.zip)';
      }
    });

    await Promise.all([loadCameras(), loadSettingsAndStatus(), refreshTunnelStatus(), refreshTailscaleStatus()]);
    if (window.location.hash === '#faces') {
      await loadFacesAndAiStatus().catch(() => {});
    }
  }

  init().catch((err) => toast(err.message, 'error'));
})();
