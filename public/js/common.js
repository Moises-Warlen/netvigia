window.NVR = (() => {
  let currentUser = null;
  let lastAlertCheckMs = Date.now();
  let audioCtx = null;

  async function api(url, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: { ...(options.headers || {}) },
      ...options,
    };
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }

    const res = await fetch(url, opts);
    if (res.status === 401) {
      window.location.href = '/login.html';
      throw new Error('Sessão expirada.');
    }

    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      throw new Error((data && data.error) || `Erro HTTP ${res.status}`);
    }
    return data;
  }

  function hasPerm(perm) {
    if (!currentUser) return false;
    if (currentUser.role === 'admin') return true;
    return Array.isArray(currentUser.permissions) && currentUser.permissions.includes(perm);
  }

  function toast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 4500);
  }

  function playAlertBeep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.06;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.14);
    } catch {
      // Ignore autoplay audio restrictions
    }
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, idx)).toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
  }

  function formatTime(ms) {
    const d = new Date(ms);
    return d.toLocaleTimeString('pt-BR', { hour12: false });
  }

  function formatDuration(sec) {
    const total = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  async function pollAlerts() {
    try {
      const res = await api(`/api/notifications/recent?sinceMs=${lastAlertCheckMs}`);
      const alerts = res.alerts || [];
      if (alerts.length > 0) {
        lastAlertCheckMs = Math.max(...alerts.map((a) => a.createdAt));
        const newest = alerts[0];
        const t = newest.eventType === 'camera_offline' || newest.eventType === 'disk_critical' || newest.eventType === 'face_unauthorized'
          ? 'error'
          : (newest.eventType === 'motion' || newest.eventType === 'person_detected' || newest.eventType === 'line_crossed' || newest.eventType === 'area_entered')
            ? 'warn'
            : 'info';
        toast(newest.message, t);
        if (
          res.notifySound &&
          (newest.eventType === 'motion' ||
            newest.eventType === 'line_crossed' ||
            newest.eventType === 'area_entered' ||
            newest.eventType === 'person_detected' ||
            newest.eventType === 'face_unauthorized' ||
            newest.eventType === 'camera_offline' ||
            newest.eventType === 'disk_critical')
        ) {
          playAlertBeep();
        }
      }
    } catch {
      // ignore
    }
  }

  function spawnSidebarRipple(target, ev) {
    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const x = (ev.clientX ? ev.clientX - rect.left : rect.width / 2) - size / 2;
    const y = (ev.clientY ? ev.clientY - rect.top : rect.height / 2) - size / 2;
    const ripple = document.createElement('span');
    ripple.className = 'side-ripple';
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size}px`;
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    target.appendChild(ripple);
    setTimeout(() => ripple.remove(), 580);
  }

  function resolveInitialSideKey(activeTab) {
    const hash = (window.location.hash || '').replace(/^#/, '');
    if (activeTab === 'playback') {
      return hash === 'snapshots' ? 'snapshots' : 'playback';
    }
    if (activeTab === 'settings') {
      const valid = new Set(['cameras', 'faces', 'health', 'storage', 'notifications', 'security']);
      return valid.has(hash) ? hash : 'cameras';
    }
    return activeTab || 'live';
  }

  function setActiveSidebarItem(key) {
    document.querySelectorAll('#appSidebar .side-link').forEach((el) => {
      el.classList.toggle('active', el.dataset.sideKey === key);
    });
  }

  function mountSidebar(activeTab) {
    if (!document.body.classList.contains('app-with-sidebar') || document.getElementById('appSidebar')) {
      return;
    }

    if (localStorage.getItem('nvr_sidebar_collapsed') === '1') {
      document.body.classList.add('sidebar-collapsed');
    }

    const backdrop = document.createElement('div');
    backdrop.id = 'sidebarBackdrop';
    backdrop.className = 'sidebar-backdrop';

    const sidebar = document.createElement('aside');
    sidebar.id = 'appSidebar';
    sidebar.className = 'app-sidebar';
    sidebar.setAttribute('aria-label', 'Menu principal');

    const items = [
      { section: 'Monitoramento' },
      { key: 'live', href: '/', icon: '<i class="ico ico-video"></i>', label: 'Ao Vivo', page: 'live' },
      { key: 'playback', href: '/playback.html', icon: '<i class="ico ico-film"></i>', label: 'Gravações', page: 'playback', pbTab: 'video' },
      { key: 'snapshots', href: '/playback.html#snapshots', icon: '<i class="ico ico-camera"></i>', label: 'Fotografias', page: 'playback', pbTab: 'snapshots' },
      { section: 'Inteligência & Sistema' },
      { key: 'cameras', href: '/settings.html#cameras', icon: '<i class="ico ico-cctv"></i>', label: 'Câmeras', page: 'settings', setTab: 'cameras' },
      { key: 'faces', href: '/settings.html#faces', icon: '<i class="ico ico-scan-face"></i>', label: 'Rostos (IA)', page: 'settings', setTab: 'faces' },
      { key: 'health', href: '/settings.html#health', icon: '<i class="ico ico-activity"></i>', label: 'Saúde do Sistema', page: 'settings', setTab: 'health' },
      { key: 'storage', href: '/settings.html#storage', icon: '<i class="ico ico-hard-drive"></i>', label: 'Armazenamento & Túnel', page: 'settings', setTab: 'storage', perm: 'manage_settings' },
      { key: 'notifications', href: '/settings.html#notifications', icon: '<i class="ico ico-bell"></i>', label: 'Notificações', page: 'settings', setTab: 'notifications', perm: 'manage_settings' },
      { key: 'security', href: '/settings.html#security', icon: '<i class="ico ico-shield-check"></i>', label: 'Segurança & Usuários', page: 'settings', setTab: 'security' },
    ];

    let itemIdx = 0;
    const navHtml = items.map((it) => {
      if (it.section) {
        return `<div class="side-section-label">${it.section}</div>`;
      }
      const permAttr = it.perm ? ` data-requires-perm="${it.perm}"` : '';
      const tabAttr = it.setTab ? ` data-target-settab="${it.setTab}"` : (it.pbTab ? ` data-target-pbtab="${it.pbTab}"` : '');
      const styleIdx = `--i:${itemIdx++}`;
      return `
        <a href="${it.href}" class="side-link" data-side-key="${it.key}" data-side-page="${it.page}"${permAttr}${tabAttr} data-tooltip="${it.label}" style="${styleIdx}">
          <span class="side-icon">${it.icon}</span>
          <span class="side-text">${it.label}</span>
        </a>
      `;
    }).join('');

    sidebar.innerHTML = `
      <div class="sidebar-header">
        <a href="/" class="sidebar-brand">
          <img src="/img/icon-256.png" alt="NetVigia" />
          <div class="sidebar-brand-text">
            <span id="sideBrandTitle" class="sidebar-brand-title">NetVigia NVR</span>
            <span class="sidebar-brand-sub"><span class="dot online" style="width:6px;height:6px;"></span> Sistema Ativo</span>
          </div>
        </a>
        <button type="button" id="sidebarCollapseBtn" class="sidebar-collapse-btn" title="Recolher / Expandir menu">◀</button>
      </div>
      <nav class="sidebar-scroll">${navHtml}</nav>
      <div class="sidebar-footer">
        <div class="side-user-card">
          <div id="sideUserAvatar" class="side-user-avatar">AD</div>
          <div class="side-user-meta">
            <span id="sideUserName" style="font-size:12.5px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">admin</span>
            <span id="sideUserRole" style="font-size:10.5px;color:var(--text-secondary);text-transform:uppercase;">admin</span>
          </div>
        </div>
        <button type="button" class="btn btn-danger btn-sm side-logout-btn" data-action="logout" title="Sair do sistema">
          <i class="ico ico-log-out"></i>
          <span class="side-text">Sair do Sistema</span>
        </button>
      </div>
    `;

    document.body.prepend(sidebar);
    document.body.prepend(backdrop);

    const closeMobileSidebar = () => {
      sidebar.classList.remove('mobile-open');
      backdrop.classList.remove('open');
    };

    backdrop.addEventListener('click', closeMobileSidebar);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sidebar.classList.contains('mobile-open')) {
        closeMobileSidebar();
      }
    });

    document.getElementById('sidebarCollapseBtn')?.addEventListener('click', () => {
      const collapsed = document.body.classList.toggle('sidebar-collapsed');
      localStorage.setItem('nvr_sidebar_collapsed', collapsed ? '1' : '0');
    });

    sidebar.querySelectorAll('.side-link').forEach((link) => {
      link.addEventListener('click', (ev) => {
        spawnSidebarRipple(link, ev);

        if (activeTab === 'settings' && link.dataset.targetSettab) {
          ev.preventDefault();
          const targetTab = link.dataset.targetSettab;
          const btn = document.querySelector(`[data-set-tab="${targetTab}"]`);
          if (btn) btn.click();
          history.replaceState(null, '', `#${targetTab}`);
          setActiveSidebarItem(link.dataset.sideKey);
          closeMobileSidebar();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else if (activeTab === 'playback' && link.dataset.targetPbtab) {
          ev.preventDefault();
          const pbTab = link.dataset.targetPbtab;
          const btn = document.querySelector(`[data-pb-tab="${pbTab}"]`);
          if (btn) btn.click();
          history.replaceState(null, '', pbTab === 'snapshots' ? '#snapshots' : window.location.pathname);
          setActiveSidebarItem(link.dataset.sideKey);
          closeMobileSidebar();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          closeMobileSidebar();
        }
      });
    });

    // Keep sidebar highlight synced when top tab buttons are clicked directly
    document.querySelectorAll('[data-set-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setActiveSidebarItem(btn.dataset.setTab));
    });
    document.querySelectorAll('[data-pb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setActiveSidebarItem(btn.dataset.pbTab === 'snapshots' ? 'snapshots' : 'playback');
      });
    });

    setActiveSidebarItem(resolveInitialSideKey(activeTab));
  }

  async function initShell(activeTab) {
    mountSidebar(activeTab);

    const hamburgerBtn = document.getElementById('hamburgerBtn');
    const mobileDrawer = document.getElementById('mobileDrawer');
    const appSidebar = document.getElementById('appSidebar');
    const sidebarBackdrop = document.getElementById('sidebarBackdrop');
    if (hamburgerBtn) {
      hamburgerBtn.addEventListener('click', () => {
        if (appSidebar && sidebarBackdrop) {
          const open = appSidebar.classList.toggle('mobile-open');
          sidebarBackdrop.classList.toggle('open', open);
        } else if (mobileDrawer) {
          mobileDrawer.classList.toggle('open');
        }
      });
    }

    document.querySelectorAll('[data-action="logout"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api('/api/auth/logout', { method: 'POST' });
        } finally {
          window.location.href = '/login.html';
        }
      });
    });

    document.querySelectorAll(`[data-nav="${activeTab}"]`).forEach((el) => {
      el.classList.add('active');
    });

    try {
      const [me, sys] = await Promise.all([
        api('/api/auth/me'),
        api('/api/system/status'),
      ]);
      currentUser = me;

      const brandTitle = document.getElementById('nvrBrandTitle');
      if (brandTitle && sys.nvrName) brandTitle.textContent = sys.nvrName;
      const sideBrandTitle = document.getElementById('sideBrandTitle');
      if (sideBrandTitle && sys.nvrName) sideBrandTitle.textContent = sys.nvrName;

      const userBadge = document.getElementById('currentUserLabel');
      if (userBadge) userBadge.textContent = `${me.username} (${me.role})`;
      const sideUserName = document.getElementById('sideUserName');
      if (sideUserName) sideUserName.textContent = me.username;
      const sideUserRole = document.getElementById('sideUserRole');
      if (sideUserRole) sideUserRole.textContent = me.role;
      const sideAvatar = document.getElementById('sideUserAvatar');
      if (sideAvatar) sideAvatar.textContent = String(me.username || 'AD').slice(0, 2).toUpperCase();

      document.querySelectorAll('#appSidebar [data-requires-perm]').forEach((el) => {
        el.classList.toggle('hidden', !hasPerm(el.dataset.requiresPerm));
      });

      const diskChip = document.getElementById('topDiskChip');
      if (diskChip && sys.disk) {
        diskChip.innerHTML = `<span class="dot ${(sys.disk.diskFullLocked || sys.disk.unavailable) ? 'warn' : 'online'}"></span> ${sys.disk.unavailable ? 'HD de gravação inacessível' : `Disco livre: ${sys.disk.freeGb} GB`}`;
      }

      // Role-based UI nav visibility
      if (!hasPerm('manage_cameras') && !hasPerm('manage_settings') && !hasPerm('manage_users')) {
        // Viewers still can inspect Saúde do Sistema on settings or hide admin buttons inside settings
      }

      if (me.mustChangePassword) {
        const banner = document.getElementById('defaultPasswordBanner');
        if (banner) banner.classList.remove('hidden');
      }

      if (sys.disk && sys.disk.diskFullLocked) {
        const diskBanner = document.getElementById('diskFullBanner');
        if (diskBanner) diskBanner.classList.remove('hidden');
      }

      if (sys.ffmpeg && !sys.ffmpeg.available) {
        const ffBanner = document.getElementById('ffmpegMissingBanner');
        if (ffBanner) ffBanner.classList.remove('hidden');
      }

      setInterval(pollAlerts, 4500);
      return { me, sys };
    } catch (err) {
      console.error('Shell init error:', err);
      return null;
    }
  }

  return {
    api,
    hasPerm,
    getUser: () => currentUser,
    toast,
    formatBytes,
    formatTime,
    formatDuration,
    initShell,
  };
})();
