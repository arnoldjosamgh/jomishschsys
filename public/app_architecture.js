/* ============================================================================
   JOMISH SCHOOL MANAGEMENT SYSTEM — ROLE-BASED ARCHITECTURE CONTROLLER
   Supports: DOS Oversight, Finance Full DB & SchoolPay API, Teacher Scoped
   Timetable & Roll Call, QR/Fingerprint Attendance + Class Graph, Parent
   Phone+OTP & Visitor Card Generator, Security Barcode Anti-Buddy-Punching.
   ============================================================================ */

const BASE_URL = window.location.protocol === 'file:' ? 'http://localhost:3005' : '';
const TOKEN = localStorage.getItem('jomish_token');
const USER_ROLE = localStorage.getItem('jomish_role') || 'Guest';
const USER_NAME = localStorage.getItem('jomish_name') || USER_ROLE;
const USER_ID = localStorage.getItem('jomish_user_id') || '';

if (!TOKEN) {
  window.location.replace('login.html');
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function fmtMoney(n) {
  return Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 0 });
}

async function apiFetch(path, opts = {}) {
  const headers = {
    'Authorization': `Bearer ${TOKEN}`,
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers || {})
  };
  const res = await fetch(`${BASE_URL}${path}`, { ...opts, headers });
  if (res.status === 401 || res.status === 403) {
    // Only redirect if token itself expired/invalid
    const clone = res.clone();
    try {
      const d = await clone.json();
      if (d.error && (d.error.includes('Token expired') || d.error.includes('Unauthorized'))) {
        handleLogout(true);
      }
    } catch (e) {}
  }
  return res;
}

function handleLogout(silent) {
  if (!silent && !confirm('Logout of School Management System?')) return;
  localStorage.removeItem('jomish_token');
  localStorage.removeItem('jomish_role');
  localStorage.removeItem('jomish_name');
  localStorage.removeItem('jomish_user_id');
  localStorage.removeItem('jomish_phone');
  window.location.replace('login.html');
}

// ============================================================================
// INITIALIZATION & ROLE ROUTING
// ============================================================================
let allClasses = [];
let allSubjects = [];
let currentClassObj = null;
let currentClassStudents = [];
let studentFormReturnPage = 'page-dos';
let currentFinanceQuery = 'all';
let currentAttendanceMethod = 'QR';
let activeTeacherSession = null;
let gateQrInstance = null;
let secQrInstance = null;
let schoolTenantPrefix = localStorage.getItem('jomish_prefix') || 'TSCH';
const IS_TECH_USER = ['Tech', 'System Technician'].includes(USER_ROLE);
let schoolPosters = [];
let currentPosterIdx = 0;
let cachedDirectoryStudents = [];

/* ============================================================================
   UI MOTION & INTERACTION ENGINE
   - Dark Mode Circular Wipe from Button
   - Number Odometer (Rolling Digit Tumblers)
   - Toast Stack for Notes, SMS & Notices
   - Avatar Fan-Out Student Finder
   - Touch & Pointer Swipe Actions
   - 3D Depth Carousel & Delete Collapse
   - PC Bento Drag-and-Drop Grid
   ============================================================================ */
function syncThemeKnobIcon() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const knob = document.getElementById('theme-knob-icon');
  if (!knob) return;
  knob.innerHTML = isDark
    ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
    : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2"/></svg>';
}

function toggleThemeWithWipe(btnEl) {
  const rect = btnEl ? btnEl.getBoundingClientRect() : { left: window.innerWidth - 40, top: 30, width: 32, height: 32 };
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  document.documentElement.style.setProperty('--wipe-x', x + 'px');
  document.documentElement.style.setProperty('--wipe-y', y + 'px');

  const nextDark = document.documentElement.getAttribute('data-theme') !== 'dark';
  const apply = () => {
    if (nextDark) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('jomish_theme', nextDark ? 'dark' : 'light');
    syncThemeKnobIcon();
  };

  if (document.startViewTransition) {
    document.startViewTransition(apply);
  } else {
    const layer = document.createElement('div');
    layer.className = 'theme-wipe-fallback';
    layer.style.background = nextDark ? '#111115' : '#efeff2';
    document.body.appendChild(layer);
    setTimeout(apply, 220);
    setTimeout(() => layer.remove(), 620);
  }
}

function animateOdometer(targetOrId, formattedText) {
  const el = typeof targetOrId === 'string' ? document.getElementById(targetOrId) : targetOrId;
  if (!el) return;
  const text = String(formattedText ?? '0');
  const prev = el.getAttribute('data-odo-val');
  el.setAttribute('data-odo-val', text);

  if (!/\d/.test(text) || text === prev) {
    el.textContent = text;
    return;
  }

  let html = '<span class="odo-wrap" aria-label="' + escapeHtml(text) + '">';
  let digitIndex = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= '0' && ch <= '9') {
      const targetDigit = parseInt(ch, 10);
      const startDigit = (targetDigit + 6) % 10;
      html += `<span class="odo-digit-col"><span class="odo-digit-strip" data-target="${targetDigit}" data-delay="${digitIndex * 45}" style="transform:translateY(-${startDigit * 10}%);"><span>0</span><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span><span>6</span><span>7</span><span>8</span><span>9</span></span></span>`;
      digitIndex++;
    } else {
      html += `<span class="odo-sep">${escapeHtml(ch === ' ' ? '\u00A0' : ch)}</span>`;
    }
  }
  html += '</span>';
  el.innerHTML = html;

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      el.querySelectorAll('.odo-digit-strip').forEach(strip => {
        const d = parseInt(strip.getAttribute('data-target') || '0', 10);
        const delay = parseInt(strip.getAttribute('data-delay') || '0', 10);
        strip.style.transitionDelay = delay + 'ms';
        strip.style.transform = `translateY(-${d * 10}%)`;
      });
    });
  });
}

function pushToastStack(title, body, opts = {}) {
  const host = document.getElementById('toast-stack-host');
  if (!host) return;
  const item = document.createElement('div');
  item.className = 'toast-pill-item';
  item.innerHTML = `
    <div class="toast-icon-dot">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
    </div>
    <div class="toast-body">
      <strong>${escapeHtml(title)}</strong>
      <div class="toast-msg">${escapeHtml(body)}</div>
    </div>
    <button type="button" class="toast-dismiss-btn" aria-label="Dismiss">&times;</button>
  `;
  const closeToast = () => {
    if (!item.parentNode) return;
    item.style.opacity = '0';
    item.style.transform = 'translateY(-14px) scale(0.94)';
    setTimeout(() => item.remove(), 220);
  };
  item.querySelector('.toast-dismiss-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    closeToast();
  });
  attachSwipe(item, {
    onSwipeLeft: closeToast,
    onSwipeRight: closeToast
  });
  host.prepend(item);
  while (host.children.length > 4) host.lastElementChild.remove();
  const ttl = opts.duration || 6500;
  setTimeout(closeToast, ttl);
}

function openSwipeMoreOptions({ title = 'More Options', subtitle = '', actions = [] } = {}) {
  let overlay = document.getElementById('swipe-options-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'swipe-options-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.52);display:flex;align-items:flex-end;justify-content:center;padding:14px;';
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.style.display = 'none';
    });
    document.body.appendChild(overlay);
  }

  overlay.innerHTML = `
    <div style="width:100%;max-width:440px;background:var(--surface-card,#ffffff);color:var(--text-main,#18181b);border-radius:20px;padding:18px;box-shadow:0 18px 44px rgba(0,0,0,0.32);display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
        <div>
          <div style="font-size:16px;font-weight:900;">${escapeHtml(title)}</div>
          ${subtitle ? `<div style="font-size:12px;color:var(--text-muted,#71717a);margin-top:2px;">${escapeHtml(subtitle)}</div>` : ''}
        </div>
        <button type="button" class="btn-dark btn-sm" id="swipe-opt-close">Close</button>
      </div>
      <div id="swipe-opt-actions" style="display:flex;flex-direction:column;gap:8px;margin-top:4px;"></div>
    </div>
  `;

  overlay.querySelector('#swipe-opt-close').onclick = () => { overlay.style.display = 'none'; };
  const listEl = overlay.querySelector('#swipe-opt-actions');
  actions.forEach(act => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `${act.cls || 'btn-dark'}`;
    btn.style.cssText = 'width:100%;justify-content:center;padding:11px 14px;font-weight:800;';
    btn.textContent = act.label;
    btn.onclick = () => {
      overlay.style.display = 'none';
      if (typeof act.onClick === 'function') act.onClick();
    };
    listEl.appendChild(btn);
  });

  overlay.style.display = 'flex';
}

function attachSwipe(el, handlers = {}) {
  if (!el || el.dataset.swipeBound === '1') return;
  el.dataset.swipeBound = '1';
  let startX = 0, startY = 0, dragging = false;

  const onStart = (x, y) => { startX = x; startY = y; dragging = true; };
  const onMove = (x, y) => {
    if (!dragging) return;
    const dx = x - startX;
    const dy = y - startY;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 12) {
      const clamped = Math.max(-72, Math.min(72, dx * 0.45));
      el.style.transform = `translateX(${clamped}px)`;
    }
  };
  const onEnd = (x, y) => {
    if (!dragging) return;
    dragging = false;
    const dx = x - startX;
    const dy = y - startY;
    el.style.transform = '';
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) >= 54) {
      if (dx > 0 && handlers.onSwipeRight) handlers.onSwipeRight(el);
      if (dx < 0 && handlers.onSwipeLeft) handlers.onSwipeLeft(el);
    }
  };

  el.addEventListener('touchstart', e => { if (e.touches[0]) onStart(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
  el.addEventListener('touchmove', e => { if (e.touches[0]) onMove(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
  el.addEventListener('touchend', e => { if (e.changedTouches[0]) onEnd(e.changedTouches[0].clientX, e.changedTouches[0].clientY); }, { passive: true });
  el.addEventListener('mousedown', e => {
    if (e.button !== 0 || ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'A'].includes(e.target.tagName)) return;
    onStart(e.clientX, e.clientY);
  });
  el.addEventListener('mousemove', e => onMove(e.clientX, e.clientY));
  el.addEventListener('mouseup', e => onEnd(e.clientX, e.clientY));
  el.addEventListener('mouseleave', () => { dragging = false; el.style.transform = ''; });
}

async function collapseAndDelete(el, asyncDeleteFn) {
  if (!el) return asyncDeleteFn();
  el.style.maxHeight = el.offsetHeight + 'px';
  requestAnimationFrame(() => {
    el.classList.add('collapsing-delete');
  });
  await new Promise(r => setTimeout(r, 260));
  return asyncDeleteFn();
}

function renderAvatarFan(containerId, list, query, onPickStudent) {
  const cluster = document.getElementById(containerId);
  if (!cluster) return;
  const q = String(query || '').trim().toLowerCase();
  const pool = Array.isArray(list) ? list : [];
  const matches = q
    ? pool.filter(s => {
        const name = (s.full_name || `${s.first_name || ''} ${s.last_name || ''}`).toLowerCase();
        return name.includes(q) || String(s.student_id || '').toLowerCase().includes(q) || String(s.class_name || s.grade || '').toLowerCase().includes(q);
      })
    : pool;
  const shown = matches.slice(0, 10);
  cluster.classList.toggle('is-fanned', q.length > 0);
  if (!cluster.dataset.hoverBound) {
    cluster.dataset.hoverBound = '1';
    cluster.addEventListener('mouseenter', () => cluster.classList.add('is-fanned'));
    cluster.addEventListener('mouseleave', () => {
      if (!cluster.dataset.forceFan) cluster.classList.remove('is-fanned');
    });
  }
  cluster.dataset.forceFan = q.length > 0 ? '1' : '';

  if (shown.length === 0) {
    cluster.innerHTML = `<span style="font-size:12px; font-weight:700; color:var(--text-muted);">${q ? 'No matching students' : 'No students loaded yet'}</span>`;
    return;
  }

  cluster.innerHTML = shown.map((s, idx) => {
    const name = s.full_name || `${s.first_name || ''} ${s.last_name || ''}`.trim() || 'Student';
    const initials = name.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
    const img = s.photo_url || s.photo_base64 || '';
    const angle = ((idx - (shown.length - 1) / 2) * 3.2).toFixed(1);
    return `
      <div class="fan-avatar-item" style="--fan-rot:${angle}deg;" data-pick-idx="${idx}" title="${escapeHtml(name)} (${escapeHtml(s.student_id || '')})">
        <div class="fan-avatar-circle">
          ${img ? `<img src="${escapeHtml(img)}" alt="">` : escapeHtml(initials)}
        </div>
        <div class="fan-avatar-label">${escapeHtml(name.split(' ')[0])} · ${escapeHtml(s.class_name || s.grade || s.student_id || '')}</div>
      </div>
    `;
  }).join('');

  cluster.querySelectorAll('.fan-avatar-item').forEach(node => {
    node.addEventListener('click', () => {
      const idx = parseInt(node.getAttribute('data-pick-idx'), 10);
      const st = shown[idx];
      if (st && onPickStudent) onPickStudent(st);
    });
  });
}

async function loadDirectoryForFan(query = '') {
  if (cachedDirectoryStudents.length === 0) {
    try {
      const res = await apiFetch('/api/school/students');
      if (res.ok) cachedDirectoryStudents = await res.json();
    } catch (e) {}
  }
  renderAvatarFan('os-avatar-fan', cachedDirectoryStudents, query, (st) => {
    if (['Finance', 'Accounts', 'Bursar', 'DOS', 'Admin', 'Tech', 'System Technician', 'CEO'].includes(USER_ROLE)) {
      navigateModule('page-finance');
      const finInp = document.getElementById('fin-search');
      if (finInp) finInp.value = st.student_id || st.first_name || '';
      lookupStudentPaymentReport(st.student_id || `${st.first_name} ${st.last_name}`);
    } else {
      editStudentById(st.id);
    }
  });
}

function filterOsStudentFan(q) {
  loadDirectoryForFan(q);
}

const DEFAULT_BENTO_ORDER = ['classes-fan', 'kpis', 'tap-bar', 'alerts'];
function applySavedBentoLayout() {
  const board = document.getElementById('dos-bento-board');
  if (!board) return;
  try {
    const saved = JSON.parse(localStorage.getItem('jomish_pc_bento_order') || 'null');
    if (Array.isArray(saved) && saved.length > 0) {
      saved.forEach(id => {
        const w = board.querySelector(`[data-bento-id="${id}"]`);
        if (w) board.appendChild(w);
      });
    }
  } catch (e) {}
}

function saveBentoLayout(notify) {
  const board = document.getElementById('dos-bento-board');
  if (!board) return;
  const order = Array.from(board.querySelectorAll('.bento-widget')).map(w => w.getAttribute('data-bento-id'));
  try {
    localStorage.setItem('jomish_pc_bento_order', JSON.stringify(order));
  } catch (e) {}
  if (notify) {
    if (document.getElementById('page-dos') && !document.getElementById('page-dos').classList.contains('active')) {
      navigateModule('page-dos', 'overview');
    }
    pushToastStack('Layout Saved', 'Bento widget arrangement saved for desktop.');
  }
}

function resetBentoLayout() {
  const board = document.getElementById('dos-bento-board');
  if (!board) return;
  try {
    localStorage.removeItem('jomish_pc_bento_order');
  } catch (e) {}
  DEFAULT_BENTO_ORDER.forEach(id => {
    const w = board.querySelector(`[data-bento-id="${id}"]`);
    if (w) board.appendChild(w);
  });
  if (document.getElementById('page-dos') && !document.getElementById('page-dos').classList.contains('active')) {
    navigateModule('page-dos', 'overview');
  }
  pushToastStack('Layout Reset', 'Desktop Bento cards restored to default.');
}

function initBentoDragDrop() {
  const board = document.getElementById('dos-bento-board');
  if (!board || board.dataset.bentoInit === '1') return;
  board.dataset.bentoInit = '1';
  applySavedBentoLayout();

  let draggedEl = null;

  const clearTargets = () => {
    board.querySelectorAll('.bento-widget.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
  };

  const placeWidget = (targetWidget, clientX, clientY) => {
    if (!draggedEl || draggedEl === targetWidget) return;
    const rect = targetWidget.getBoundingClientRect();
    const isSameRow = Math.abs((draggedEl.getBoundingClientRect().top) - rect.top) < 40;
    const after = isSameRow
      ? (clientX - rect.left) > rect.width / 2
      : (clientY - rect.top) > rect.height / 2;
    if (after) targetWidget.after(draggedEl);
    else targetWidget.before(draggedEl);
  };

  board.querySelectorAll('.bento-widget').forEach(widget => {
    const grip = widget.querySelector('.bento-grip');
    if (grip) {
      grip.setAttribute('draggable', 'true');
      grip.style.cursor = 'grab';
      grip.addEventListener('dragstart', (e) => {
        draggedEl = widget;
        widget.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', widget.getAttribute('data-bento-id') || 'bento'); } catch (err) {}
          try {
            const wRect = widget.getBoundingClientRect();
            e.dataTransfer.setDragImage(widget, Math.min(wRect.width / 2, 120), 24);
          } catch (err) {}
        }
      });
      grip.addEventListener('dragend', () => {
        clearTargets();
        widget.classList.remove('is-dragging');
        draggedEl = null;
        saveBentoLayout(false);
      });
    }

    widget.addEventListener('dragover', (e) => {
      if (!draggedEl || draggedEl === widget) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      clearTargets();
      widget.classList.add('is-drop-target');
    });

    widget.addEventListener('dragleave', () => {
      widget.classList.remove('is-drop-target');
    });

    widget.addEventListener('drop', (e) => {
      if (!draggedEl || draggedEl === widget) return;
      e.preventDefault();
      placeWidget(widget, e.clientX, e.clientY);
      clearTargets();
      draggedEl.classList.remove('is-dragging');
      draggedEl = null;
      saveBentoLayout(false);
      pushToastStack('Card Moved', 'Bento layout updated and saved.');
    });
  });

  board.addEventListener('dragover', (e) => {
    if (draggedEl) e.preventDefault();
  });
}

function hasHeadSecurityAccess() {
  try {
    const perms = JSON.parse(localStorage.getItem('jomish_permissions') || '{}');
    return ['Security', 'DOS', 'Admin', 'Headteacher', 'Tech', 'System Technician', 'CEO'].includes(USER_ROLE) ||
      localStorage.getItem('jomish_head_security') === '1' ||
      perms.can_see_security === 1;
  } catch (e) {
    return false;
  }
}

function getAppOrigin() {
  const host = window.location.hostname || '';
  const isLocal = window.location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host);
  if (isLocal && window.ACTIVE_PUBLIC_ORIGIN) return window.ACTIVE_PUBLIC_ORIGIN;
  return window.location.protocol === 'file:' ? 'http://localhost:3005' : window.location.origin;
}

window.ACTIVE_PUBLIC_ORIGIN = '';
async function loadRemoteAccessStatus() {
  try {
    const res = await apiFetch('/api/system/remote-access');
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.public_url) {
      window.ACTIVE_PUBLIC_ORIGIN = data.public_url;
    }
    const btn = document.getElementById('btn-remote-access');
    if (btn) {
      if (data && data.public_url) {
        btn.textContent = 'Anywhere Link: LIVE';
        btn.style.background = 'rgba(16,185,129,0.22)';
        btn.style.borderColor = 'rgba(52,211,153,0.65)';
        btn.style.color = '#6ee7b7';
      } else {
        btn.textContent = 'Anywhere Link';
      }
    }
    return data;
  } catch (e) {
    return null;
  }
}

async function openRemoteAccessModal() {
  const overlay = document.getElementById('remote-access-modal');
  const body = document.getElementById('remote-access-modal-body');
  if (!overlay || !body) return;
  overlay.classList.add('open');
  body.innerHTML = '<div style="padding:16px; font-weight:700;">Checking live public URL &amp; tunnel status...</div>';
  const status = await loadRemoteAccessStatus();
  renderRemoteAccessModal(status || {});
}

function closeRemoteAccessModal() {
  const overlay = document.getElementById('remote-access-modal');
  if (overlay) overlay.classList.remove('open');
}

function renderRemoteAccessModal(st) {
  const body = document.getElementById('remote-access-modal-body');
  if (!body) return;
  const pub = st.public_url || '';
  const lan = st.lan_url || '';
  const canConfig = ['Tech', 'System Technician', 'DOS', 'Admin', 'Headteacher', 'CEO'].includes(USER_ROLE);
  body.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; border-bottom:1px solid #e2e8f0; padding-bottom:12px; margin-bottom:14px;">
      <div>
        <h3 style="font-size:18px; font-weight:900; color:#0f172a;">Open Anywhere (Any Network / Mobile Data)</h3>
        <p style="font-size:12px; color:#64748b;">Works on mobile data, remote schools, and outside your home Wi-Fi.</p>
      </div>
      <button type="button" class="btn-dark btn-sm" onclick="closeRemoteAccessModal()">Close</button>
    </div>

    <div style="background:${pub ? '#ecfdf5' : '#fef3c7'}; border:1px solid ${pub ? '#10b981' : '#f59e0b'}; border-radius:12px; padding:14px; margin-bottom:14px;">
      <div style="font-size:11px; font-weight:900; text-transform:uppercase; color:${pub ? '#065f46' : '#92400e'};">
        Public Internet Link (${escapeHtml(st.provider || 'auto')}${st.active ? ' · CONNECTED' : ''})
      </div>
      <div style="font-size:15px; font-weight:900; color:#0f172a; margin:6px 0; word-break:break-all;">
        ${pub ? escapeHtml(pub) : 'Starting online tunnel... wait a few seconds and click Refresh.'}
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">
        ${pub ? `<button type="button" class="btn-primary btn-sm" onclick="copyShareLink(${JSON.stringify(pub)}, this)">Copy Anywhere Link</button>` : ''}
        ${pub ? `<a class="btn-emerald btn-sm" style="text-decoration:none;" href="${escapeHtml(pub)}" target="_blank" rel="noopener">Open in New Tab</a>` : ''}
        ${pub ? `<button type="button" class="btn-amber btn-sm" onclick="promptSmsShare(${JSON.stringify(pub)}, 'School System Anywhere Link')">Send Link via Bot</button>` : ''}
        <button type="button" class="btn-dark btn-sm" onclick="openRemoteAccessModal()">Refresh Status</button>
      </div>
    </div>

    ${pub ? `
      <div style="display:flex; align-items:center; gap:16px; flex-wrap:wrap; background:#f8fafc; border:1px solid #cbd5e1; border-radius:12px; padding:12px; margin-bottom:14px;">
        <canvas id="remote-qr-canvas" width="120" height="120" style="border-radius:8px; background:#fff; padding:4px;"></canvas>
        <div style="flex:1; min-width:180px;">
          <div style="font-weight:900; font-size:13px; color:#0f172a;">Scan with Phone Camera</div>
          <div style="font-size:12px; color:#475569; margin-top:4px;">Scan on any mobile network (4G/5G/other Wi-Fi) to open the school portal immediately.</div>
        </div>
      </div>
    ` : ''}

    <div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:10px; padding:10px 12px; margin-bottom:14px; font-size:12px;">
      <strong>Same Home Wi-Fi Only:</strong> <span style="font-family:monospace;">${escapeHtml(lan)}</span>
    </div>

    ${canConfig ? `
      <div style="border-top:1px solid #e2e8f0; padding-top:12px;">
        <div style="font-weight:900; font-size:13px; color:#0f172a; margin-bottom:8px;">Permanent Domain / Tunnel Settings</div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <select id="ra-provider" class="field-input">
            <option value="auto" ${st.desired_provider === 'auto' ? 'selected' : ''}>Auto (Cloudflare HTTPS Tunnel — Recommended)</option>
            <option value="pinggy" ${st.desired_provider === 'pinggy' ? 'selected' : ''}>Pinggy SSH Tunnel Fallback</option>
            <option value="off" ${st.desired_provider === 'off' ? 'selected' : ''}>Disabled (Local Network / Cloud Only)</option>
          </select>
          <input type="url" id="ra-custom-url" class="field-input" value="${escapeHtml(st.custom_public_url || '')}" placeholder="Optional Fixed Public URL (e.g. https://school.yourdomain.com or Render URL)">
          <input type="password" id="ra-cf-token" class="field-input" placeholder="${st.cf_tunnel_token_set ? 'Cloudflare Tunnel Token saved (leave blank to keep)' : 'Optional Permanent Cloudflare Tunnel Token (CF_TUNNEL_TOKEN)'}">
          <button type="button" class="btn-primary" onclick="saveRemoteAccessConfig()">Save &amp; Restart Tunnel</button>
        </div>
      </div>
    ` : ''}
  `;

  if (pub && typeof QRious !== 'undefined') {
    const canvas = document.getElementById('remote-qr-canvas');
    if (canvas) new QRious({ element: canvas, value: pub, size: 120 });
  }
}

async function saveRemoteAccessConfig() {
  const provider = document.getElementById('ra-provider')?.value || 'auto';
  const custom_public_url = document.getElementById('ra-custom-url')?.value.trim() || '';
  const tokenVal = document.getElementById('ra-cf-token')?.value.trim();
  const payload = { provider, custom_public_url };
  if (tokenVal) payload.cf_tunnel_token = tokenVal;

  const res = await apiFetch('/api/system/remote-access', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to update remote access settings.');
  setTimeout(openRemoteAccessModal, 1800);
}

function b64UrlToUint8(b64u) {
  const pad = '='.repeat((4 - b64u.length % 4) % 4);
  const b64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function uint8ToB64Url(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function enrollBiometricPasskey() {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    return alert('Passkey biometrics require HTTPS or localhost in a supported phone/desktop browser.');
  }
  const btn = document.getElementById('btn-enroll-passkey');
  if (btn) btn.disabled = true;
  try {
    const optRes = await apiFetch('/api/passkey/register-options');
    const opt = await optRes.json();
    if (!optRes.ok) throw new Error(opt.error || 'Could not start passkey setup');

    const userBytes = new TextEncoder().encode(`${schoolTenantPrefix}:${USER_ROLE}:${USER_ID || USER_NAME}`);
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: b64UrlToUint8(opt.challenge),
        rp: { name: document.getElementById('top-school-name')?.textContent || 'School Management System', id: opt.rpId },
        user: {
          id: userBytes,
          name: `${USER_NAME} (${USER_ROLE})`,
          displayName: `${USER_NAME} - ${USER_ROLE}`
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 }
        ],
        authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' },
        timeout: 60000
      }
    });
    if (!cred) throw new Error('Passkey creation cancelled.');

    const regRes = await apiFetch('/api/passkey/register', {
      method: 'POST',
      body: JSON.stringify({
        id: cred.id,
        rawId: uint8ToB64Url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: uint8ToB64Url(cred.response.clientDataJSON),
          attestationObject: uint8ToB64Url(cred.response.attestationObject)
        }
      })
    });
    const regData = await regRes.json();
    if (!regRes.ok) throw new Error(regData.error || 'Passkey save failed');

    localStorage.setItem('jomish_passkey_cred_id', cred.id);
    localStorage.setItem('jomish_passkey_prefix', regData.prefix || schoolTenantPrefix);
    if (btn) btn.textContent = 'Face ID / Fingerprint Enabled';
    alert('Fingerprint / Face ID Passkey registered! Next time you visit Login, tap "Sign In with Fingerprint / Face ID".');
  } catch (e) {
    alert(e.message || 'Failed to enable biometric passkey.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderPosterBanner() {
  const wrap = document.getElementById('school-poster-banner');
  if (!wrap) return;
  if (!Array.isArray(schoolPosters) || schoolPosters.length === 0) {
    wrap.style.display = 'none';
    return;
  }
  const len = schoolPosters.length;
  const idx = ((currentPosterIdx % len) + len) % len;
  const prevIdx = (idx - 1 + len) % len;
  const nextIdx = (idx + 1) % len;
  const p = schoolPosters[idx];
  const src = p.image_url || p.image_data;
  if (!src) {
    wrap.style.display = 'none';
    return;
  }
  document.getElementById('poster-banner-img').src = src;
  document.getElementById('poster-banner-title').textContent = p.title || '';
  document.getElementById('poster-banner-sub').textContent = p.subtitle || '';

  const prevEl = document.getElementById('poster-slide-prev');
  const nextEl = document.getElementById('poster-slide-next');
  const prevImg = document.getElementById('poster-prev-img');
  const nextImg = document.getElementById('poster-next-img');
  if (len > 1) {
    if (prevEl) prevEl.style.display = 'block';
    if (nextEl) nextEl.style.display = 'block';
    if (prevImg) prevImg.src = schoolPosters[prevIdx].image_url || schoolPosters[prevIdx].image_data || src;
    if (nextImg) nextImg.src = schoolPosters[nextIdx].image_url || schoolPosters[nextIdx].image_data || src;
  } else {
    if (prevEl) prevEl.style.display = 'none';
    if (nextEl) nextEl.style.display = 'none';
  }

  const track = document.getElementById('poster-depth-track');
  if (track) {
    attachSwipe(track, {
      onSwipeLeft: () => cycleSchoolPoster(1),
      onSwipeRight: () => cycleSchoolPoster(-1)
    });
  }
  wrap.style.display = 'block';
}

function cycleSchoolPoster(delta) {
  if (schoolPosters.length === 0) return;
  currentPosterIdx = (currentPosterIdx + delta + schoolPosters.length) % schoolPosters.length;
  renderPosterBanner();
}

function buildBookShareUrl(bookId) {
  return `${getAppOrigin()}/share.html?book=${encodeURIComponent(bookId)}&tenant=${encodeURIComponent(schoolTenantPrefix)}`;
}

function buildNotesShareUrl(classId, noteId) {
  const qs = noteId
    ? `note_id=${encodeURIComponent(noteId)}&tenant=${encodeURIComponent(schoolTenantPrefix)}`
    : `class_id=${encodeURIComponent(classId || '')}&tenant=${encodeURIComponent(schoolTenantPrefix)}`;
  return `${getAppOrigin()}/share.html?${qs}`;
}

function buildCardShareUrl(code) {
  return `${getAppOrigin()}/share.html?card=${encodeURIComponent(code)}&tenant=${encodeURIComponent(schoolTenantPrefix)}`;
}

async function promptSmsShare(url, label = 'School Resource') {
  const to = window.prompt(`Enter phone number or Chat ID to send this ${label} link via Bot:`, '');
  if (!to || !to.trim()) return;
  const res = await apiFetch('/api/school/bot/send', {
    method: 'POST',
    body: JSON.stringify({
      to: to.trim(),
      message: `${label}: Open on your phone: ${url}`,
      category: 'SHARE_LINK'
    })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Bot send failed.');
  alert(`Link dispatched via Bot to ${data.to || to} (${data.status || 'LOGGED'}).`);
}

async function sendVisitorCardSms(cardId, defaultPhone) {
  const to = window.prompt('Enter phone number to send Visitation Card link via Bot:', defaultPhone || '');
  if (to === null) return;
  const res = await apiFetch(`/api/security/visitor-cards/${cardId}/send-sms`, {
    method: 'POST',
    body: JSON.stringify({ phone: to.trim() })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to dispatch card link via Bot.');
  alert(`Visitation card link sent via Bot (${data.bot?.status || 'LOGGED'})!\n${data.share_url}`);
}

function copyShareLink(url, btnEl) {
  if (!url) return;
  const finish = () => {
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = 'Copied Link';
      setTimeout(() => { btnEl.textContent = orig; }, 1600);
    } else {
      alert('Share link copied:\n' + url);
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(finish).catch(() => {
      window.prompt('Copy this shareable phone link:', url);
    });
  } else {
    window.prompt('Copy this shareable phone link:', url);
  }
}

function applySchoolFavicon(badgeUrl, schoolName) {
  const href = badgeUrl || `/favicon.ico?tenant=${encodeURIComponent(schoolTenantPrefix || 'SCHA')}&v=${Date.now()}`;
  const fav = document.getElementById('app-favicon');
  const apple = document.getElementById('app-apple-icon');
  if (fav) fav.href = href;
  if (apple) apple.href = href;
  if (schoolName && schoolName !== 'School OS') {
    document.title = `${schoolName} - School OS`;
  }
}

async function loadSchoolProfile() {
  try {
    const res = await apiFetch('/api/school/profile');
    if (!res.ok) return null;
    const p = await res.json();
    if (p.tenant_prefix) schoolTenantPrefix = p.tenant_prefix;
    const useDefaultSystemBranding = (typeof IS_TECH_USER !== 'undefined' && IS_TECH_USER);
    const name = useDefaultSystemBranding ? 'School OS' : (p.school_name || 'School OS');
    const badge = useDefaultSystemBranding ? '' : (p.school_badge || '');
    applySchoolFavicon(badge, name);
    const topName = document.getElementById('top-school-name');
    if (topName) topName.textContent = name;
    const topBadge = document.getElementById('top-school-badge');
    if (topBadge) {
      if (badge) {
        topBadge.onerror = () => { topBadge.style.display = 'none'; };
        topBadge.src = badge;
        topBadge.style.display = 'inline-block';
      } else {
        topBadge.style.display = 'none';
      }
    }
    const osName = document.getElementById('os-brand-name');
    if (osName) osName.textContent = name;
    const sideName = document.getElementById('sidebar-school-name');
    if (sideName) sideName.textContent = name;
    const osDot = document.getElementById('os-brand-dot');
    const sideDot = document.getElementById('sidebar-brand-dot');
    const fallbackLetter = (name.trim().charAt(0) || 'S').toUpperCase();
    const dotHtml = badge
      ? `<img src="${escapeHtml(badge)}" alt="" onerror="this.parentElement.textContent='${escapeHtml(fallbackLetter)}'" style="width:100%; height:100%; object-fit:cover; border-radius:8px;">`
      : fallbackLetter;
    if (osDot) osDot.innerHTML = dotHtml;
    if (sideDot) sideDot.innerHTML = dotHtml;
    schoolPosters = Array.isArray(p.posters) ? p.posters : [];
    renderPosterBanner();
    return p;
  } catch (e) {
    return null;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  syncThemeKnobIcon();
  initBentoDragDrop();
  const displayRole = hasHeadSecurityAccess() && USER_ROLE === 'Teacher' ? 'TEACHER · HEAD OF SECURITY' : USER_ROLE;
  document.getElementById('user-display').textContent = USER_NAME;
  document.getElementById('role-display').textContent = displayRole;
  if (document.getElementById('sidebar-user-name')) document.getElementById('sidebar-user-name').textContent = USER_NAME;
  if (document.getElementById('sidebar-role-name')) document.getElementById('sidebar-role-name').textContent = displayRole;

  const obTabBtn = document.getElementById('btn-dos-onboarding-tab');
  if (obTabBtn) obTabBtn.style.display = IS_TECH_USER ? 'inline-block' : 'none';

  const today = new Date().toISOString().split('T')[0];
  const dosDateEl = document.getElementById('dos-graph-date');
  if (dosDateEl) dosDateEl.value = today;
  const visDateEl = document.getElementById('vis-date');
  if (visDateEl) visDateEl.value = today;
  const secVisDateEl = document.getElementById('sec-vis-date');
  if (secVisDateEl) secVisDateEl.value = today;
  const tripDateEl = document.getElementById('trip-date');
  if (tripDateEl) tripDateEl.value = today;

  buildTopModuleNav();
  await Promise.all([loadSchoolProfile(), loadClassesAndSubjects(), loadRemoteAccessStatus()]);
  showLoginNewsBanner();

  // Route based on Role Architecture
  const r = USER_ROLE;
  if (r === 'Parent') {
    navigateModule('page-parent');
  } else if (r === 'Student') {
    navigateModule('page-student');
  } else if (r === 'Teacher') {
    navigateModule('page-teacher');
  } else if (r === 'Finance' || r === 'Accounts' || r === 'Bursar') {
    navigateModule('page-finance');
  } else if (r === 'Security') {
    navigateModule('page-security');
  } else {
    navigateModule('page-dos');
  }
});

function buildTopModuleNav() {
  const nav = document.getElementById('top-module-nav');
  const sideNav = document.getElementById('pc-sidebar-nav');
  const mobileDock = document.getElementById('mobile-liquid-dock');
  const r = USER_ROLE;
  const isDOSOrAdmin = ['DOS', 'Admin', 'Headteacher', 'CEO', 'System Technician', 'Tech'].includes(r);

  const icons = {
    'page-dos': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    'page-finance': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>',
    'page-library': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    'page-attendance': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM17 17h4v4h-4z"/></svg>',
    'page-security': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    'page-teacher': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    'page-parent': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    'page-student': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>'
  };

  let buttons = [];
  if (isDOSOrAdmin) {
    buttons = [
      { id: 'page-dos', label: 'Overview', short: 'Dashboard' },
      { id: 'page-finance', label: 'Finance DB', short: 'Finance' },
      { id: 'page-library', label: 'Library', short: 'Library' },
      { id: 'page-attendance', label: 'QR / Fingerprint', short: 'Scanner' },
      { id: 'page-security', label: 'Security Gate', short: 'Gate' }
    ];
  } else if (r === 'Finance' || r === 'Accounts' || r === 'Bursar') {
    buttons = [
      { id: 'page-finance', label: 'Finance Database', short: 'Finance' },
      { id: 'page-library', label: 'Library', short: 'Library' }
    ];
  } else if (r === 'Teacher') {
    buttons = [
      { id: 'page-teacher', label: 'Timetable & Roll Call', short: 'Classes' },
      { id: 'page-library', label: 'Library', short: 'Library' }
    ];
    if (hasHeadSecurityAccess()) {
      buttons.push({ id: 'page-security', label: 'Security · Cards', short: 'Security' });
      buttons.push({ id: 'page-attendance', label: 'Gate Scanner', short: 'Scanner' });
    }
  } else if (r === 'Parent') {
    buttons = [
      { id: 'page-parent', label: 'Parent & Cards', short: 'Home' },
      { id: 'page-library', label: 'Student Library', short: 'Library' }
    ];
  } else if (r === 'Student') {
    buttons = [
      { id: 'page-student', label: 'Student Hub', short: 'Hub' },
      { id: 'page-library', label: 'Digital Library', short: 'Library' }
    ];
  } else if (r === 'Security') {
    buttons = [
      { id: 'page-security', label: 'Security Gate', short: 'Security' },
      { id: 'page-attendance', label: 'Attendance Scanner', short: 'Scanner' }
    ];
  }

  if (nav) {
    nav.innerHTML = buttons.map(b =>
      `<button class="top-nav-pill" data-nav="${b.id}" onclick="navigateModule('${b.id}')">${b.label}</button>`
    ).join('');
  }
  if (sideNav) {
    sideNav.innerHTML = buttons.map(b =>
      `<button type="button" class="sidebar-nav-item" data-nav="${b.id}" onclick="navigateModule('${b.id}')">${icons[b.id] || ''}<span>${b.label}</span></button>`
    ).join('');
  }
  if (mobileDock) {
    mobileDock.innerHTML = buttons.map(b =>
      `<button type="button" class="dock-item" data-nav="${b.id}" onclick="navigateModule('${b.id}')">${icons[b.id] || ''}<span class="dock-lbl">${b.short || b.label}</span></button>`
    ).join('');
  }
}

function navigateModule(pageId, subTab) {
  if (pageId === 'page-classes') pageId = 'page-dos';
  document.querySelectorAll('.page-view').forEach(p => p.classList.remove('active'));
  const target = document.getElementById(pageId);
  if (target) target.classList.add('active');

  document.querySelectorAll('[data-nav]').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-nav') === pageId);
  });

  if (pageId === 'page-finance') {
    loadFinanceLedger();
  } else if (pageId === 'page-dos') {
    loadDosOverview();
    if (subTab) switchDosTab(subTab);
  } else if (pageId === 'page-teacher') {
    loadTeacherTimetable();
  } else if (pageId === 'page-attendance') {
    loadAttendanceGraph('att-class-graph');
    loadRecentGateScans();
  } else if (pageId === 'page-parent') {
    loadParentDashboard();
  } else if (pageId === 'page-student') {
    loadStudentDashboard();
  } else if (pageId === 'page-security') {
    loadSecurityDashboard();
  } else if (pageId === 'page-library') {
    initLibraryView();
  }
}

async function loadClassesAndSubjects() {
  try {
    const [cRes, sRes] = await Promise.all([
      apiFetch('/api/school/classes'),
      apiFetch('/api/school/subjects')
    ]);
    if (cRes.ok) allClasses = await cRes.json();
    if (sRes.ok) allSubjects = await sRes.json();
  } catch (e) {}

  if (!Array.isArray(allClasses) || allClasses.length === 0) {
    allClasses = [
      { id: 1, name: 'S1 (O-Level)' }, { id: 2, name: 'S2 (O-Level)' },
      { id: 3, name: 'S3 (O-Level)' }, { id: 4, name: 'S4 (O-Level)' }
    ];
  }

  // Populate Class dropdowns
  const formClassSel = document.getElementById('form-class-id');
  if (formClassSel) {
    formClassSel.innerHTML = allClasses.map(c => `<option value="${c.id}" data-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  }
  const dosClassSel = document.getElementById('dos-tt-class');
  if (dosClassSel) {
    dosClassSel.innerHTML = `<option value="">-- Select Class --</option>` + allClasses.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  }
  const libFilterSel = document.getElementById('lib-filter-class');
  if (libFilterSel) {
    libFilterSel.innerHTML = `<option value="ALL">All Classes</option>` + allClasses.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  }
  const libUpSel = document.getElementById('lib-up-class');
  if (libUpSel) {
    libUpSel.innerHTML = `<option value="ALL">All Classes</option>` + allClasses.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  }
  const obBookCls = document.getElementById('ob-book-class');
  if (obBookCls) {
    obBookCls.innerHTML = `<option value="ALL">All Classes</option>` + allClasses.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  }
  const tripCls = document.getElementById('trip-class');
  if (tripCls) {
    tripCls.innerHTML = `<option value="ALL">All Classes</option>` + allClasses.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  }
  const dosSubSel = document.getElementById('dos-tt-subject');
  if (dosSubSel && Array.isArray(allSubjects)) {
    const seen = new Set();
    dosSubSel.innerHTML = `<option value="">-- Select Subject --</option>` + allSubjects.filter(s => {
      if (seen.has(s.name)) return false;
      seen.add(s.name);
      return true;
    }).map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('');
  }
}

// ============================================================================
// CLASS STUDENTS TABLE (Accessed via System Overview class pins)
// ============================================================================
async function openClassTable(cls) {
  currentClassObj = cls;
  studentFormReturnPage = 'page-class-table';
  document.getElementById('p3-class-title').textContent = cls.name;
  navigateModule('page-class-table');

  const tbody = document.getElementById('student-tbody');
  tbody.innerHTML = '<tr><td colspan="9">Loading class records...</td></tr>';

  try {
    const res = await apiFetch(`/api/school/finance/students-ledger?class_id=${encodeURIComponent(cls.id)}`);
    if (res.ok) {
      const data = await res.json();
      currentClassStudents = data.students || [];
      renderClassTable(currentClassStudents);
      return;
    }
  } catch (e) {}
  tbody.innerHTML = '<tr><td colspan="9">Failed to load students.</td></tr>';
}

function renderClassTable(list) {
  const tbody = document.getElementById('student-tbody');
  tbody.innerHTML = '';
  if (!list || list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" style="padding:20px; color:#64748b;">No students enrolled in this class yet. Click "+ STUDENT" to add one.</td></tr>';
    return;
  }
  list.forEach(s => {
    const tr = document.createElement('tr');
    tr.setAttribute('data-swipeable', '1');
    const feeBadge = s.percentage >= 100 ? 'badge-good' : (s.percentage >= 50 ? 'badge-warn' : 'badge-bad');
    const uniBadge = s.uniform_status === 'PAID' ? 'badge-good' : (s.uniform_status === 'PARTIAL' ? 'badge-warn' : 'badge-bad');
    const avatar = s.photo_url || s.photo_base64 || '';
    const avatarHtml = avatar
      ? `<img src="${escapeHtml(avatar)}" alt="" style="width:32px; height:32px; border-radius:9px; object-fit:cover; border:1px solid #cbd5e1; flex-shrink:0;">`
      : `<div style="width:32px; height:32px; border-radius:9px; background:#2563eb; color:#fff; font-weight:900; font-size:12px; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0;">${escapeHtml((s.first_name || s.full_name || 'S')[0])}</div>`;
    tr.innerHTML = `
      <td><strong>${escapeHtml(s.student_id)}</strong></td>
      <td><code>${escapeHtml(s.lin || '-')}</code></td>
      <td style="text-align:left;"><div style="display:flex; align-items:center; gap:9px;">${avatarHtml}<span>${escapeHtml(s.full_name)}</span></div></td>
      <td>${escapeHtml(s.gender)}</td>
      <td><code>${escapeHtml(s.barcode || '-')}</code></td>
      <td>
        <div style="font-size:12px;"><strong>${escapeHtml(s.parent_name || '-')}</strong></div>
        <div style="font-size:11px; color:#64748b;">${escapeHtml(s.parent_email || s.parent_phone || 'Not appointed')}</div>
      </td>
      <td><span class="badge-pill badge-info">Active</span></td>
      <td><span class="badge-pill ${feeBadge}">${s.percentage}%</span></td>
      <td><span class="badge-pill ${uniBadge}">${s.uniform_status}</span></td>
      <td>
        <button class="btn-primary btn-sm" onclick="appointParentPrompt(${s.id}, '${escapeHtml(s.full_name)}', '${escapeHtml(s.parent_name || '')}', '${escapeHtml(s.parent_email || '')}', '${escapeHtml(s.parent_phone || '')}')">Parent</button>
        <button class="btn-dark btn-sm" onclick="editStudentById(${s.id})">Edit</button>
        <button class="btn-danger btn-sm" onclick="deleteStudentById(${s.id}, '${escapeHtml(s.full_name)}', this.closest('tr'))">Delete</button>
      </td>
    `;
    attachSwipe(tr, {
      onSwipeLeft: () => openSwipeMoreOptions({
        title: s.full_name,
        subtitle: `ID: ${s.student_id || '-'}${s.lin ? ' · LIN: ' + s.lin : ''}`,
        actions: [
          { label: 'Edit Student Profile', cls: 'btn-primary', onClick: () => editStudentById(s.id) },
          { label: 'Report Card PDF', cls: 'btn-amber', onClick: () => openStudentReportCardModal(s.id) },
          { label: 'Parent Contact', cls: 'btn-emerald', onClick: () => appointParentPrompt(s.id, s.full_name, s.parent_name || '', s.parent_email || '', s.parent_phone || '') },
          { label: 'Payment Report', cls: 'btn-dark', onClick: () => { navigateModule('page-finance'); lookupStudentPaymentReport(s.student_id); } },
          { label: 'Delete Student', cls: 'btn-danger', onClick: () => deleteStudentById(s.id, s.full_name, tr) }
        ]
      }),
      onSwipeRight: () => editStudentById(s.id)
    });
    tbody.appendChild(tr);
  });
  const classSearchQ = document.getElementById('student-search')?.value || '';
  renderAvatarFan('class-avatar-fan', currentClassStudents, classSearchQ, (st) => editStudentById(st.id));
}

async function appointParentPrompt(studentId, studentName, curName, curEmail, curPhone) {
  const parent_name = prompt(`Appoint Parent Name for ${studentName}:`, curName === '-' ? '' : curName);
  if (parent_name === null) return;
  const parent_email = prompt(`Enter Parent Email (used for Email + Password Login & Resend Reset) for ${studentName}:`, curEmail === '-' ? '' : (curEmail || ''));
  if (parent_email === null) return;
  const parent_phone = prompt(`Enter Parent Phone Number for ${studentName}:`, curPhone === '-' ? '' : (curPhone || ''));
  if (parent_phone === null) return;
  const res = await apiFetch(`/api/school/students/${studentId}`, {
    method: 'PUT',
    body: JSON.stringify({ parent_name: parent_name.trim(), parent_email: parent_email.trim(), parent_phone: parent_phone.trim() })
  });
  if (!res.ok) return alert('Failed to appoint parent.');
  alert(`Parent appointed for ${studentName}! They can now log in via Email + Password or Passkey.`);
  if (currentClassObj) openClassTable(currentClassObj);
}

function filterClassTableStudents() {
  const q = document.getElementById('student-search').value.trim().toLowerCase();
  const filtered = currentClassStudents.filter(s =>
    s.full_name.toLowerCase().includes(q) ||
    (s.student_id || '').toLowerCase().includes(q) ||
    (s.barcode || '').toLowerCase().includes(q)
  );
  renderClassTable(filtered);
}

// ============================================================================
// PAGE 4: STUDENT ADD / EDIT / DELETE FORM
// ============================================================================
async function uploadStudentPhoto(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) return alert('Passport photo must be under 10MB.');
  const dataUrl = await readFileAsDataUrl(file);
  const prev = document.getElementById('form-photo-preview');
  const statusEl = document.getElementById('form-photo-status');
  if (prev) {
    prev.src = dataUrl;
    prev.style.display = 'block';
  }
  if (statusEl) statusEl.textContent = 'Uploading passport to System Storage...';
  try {
    const res = await apiFetch('/api/school/media/upload', {
      method: 'POST',
      body: JSON.stringify({ data_url: dataUrl, folder: 'passports', file_name: file.name, mime_type: file.type })
    });
    const d = await res.json();
    if (res.ok && d.url) {
      document.getElementById('form-photo-url').value = d.url;
      if (statusEl) statusEl.textContent = `Stored (${d.provider === 'aws-s3' ? 'Amazon S3' : 'System Storage'})`;
    } else {
      document.getElementById('form-photo-url').value = dataUrl;
      if (statusEl) statusEl.textContent = 'Inline fallback ready';
    }
  } catch (e) {
    document.getElementById('form-photo-url').value = dataUrl;
    if (statusEl) statusEl.textContent = 'Inline fallback ready';
  }
}

function openAddStudent() {
  studentFormReturnPage = document.getElementById('page-finance').classList.contains('active') ? 'page-finance' : 'page-class-table';
  document.getElementById('form-db-id').value = '';
  document.getElementById('form-first-name').value = '';
  document.getElementById('form-last-name').value = '';
  document.getElementById('form-id').value = 'AUTO-GENERATED';
  if (document.getElementById('form-lin')) document.getElementById('form-lin').value = '';
  if (document.getElementById('form-student-pass')) document.getElementById('form-student-pass').value = '';
  document.getElementById('form-gender').value = 'M';
  document.getElementById('form-parent-name').value = '';
  if (document.getElementById('form-parent-email')) document.getElementById('form-parent-email').value = '';
  document.getElementById('form-parent-phone').value = '';
  document.getElementById('form-barcode').value = '';
  document.getElementById('form-fingerprint').value = '';
  document.getElementById('form-uniform-exp').value = '80000';
  if (document.getElementById('form-photo-url')) document.getElementById('form-photo-url').value = '';
  if (document.getElementById('form-photo-preview')) document.getElementById('form-photo-preview').style.display = 'none';
  if (document.getElementById('form-photo-file')) document.getElementById('form-photo-file').value = '';
  if (document.getElementById('form-photo-status')) document.getElementById('form-photo-status').textContent = '';
  document.getElementById('btn-delete-student').style.display = 'none';
  if (document.getElementById('btn-admin-reset-student-pass')) document.getElementById('btn-admin-reset-student-pass').style.display = 'none';
  if (currentClassObj) {
    document.getElementById('form-class-id').value = currentClassObj.id;
  }
  navigateModule('page-student-form');
}

async function editStudentById(dbId) {
  studentFormReturnPage = document.getElementById('page-finance').classList.contains('active') ? 'page-finance' : 'page-class-table';
  const res = await apiFetch('/api/school/students');
  if (!res.ok) return;
  const rows = await res.json();
  const st = rows.find(r => r.id === dbId);
  if (!st) return alert('Student not found');

  document.getElementById('form-db-id').value = st.id;
  document.getElementById('form-first-name').value = st.first_name || '';
  document.getElementById('form-last-name').value = st.last_name || '';
  if (st.class_id) document.getElementById('form-class-id').value = st.class_id;
  document.getElementById('form-id').value = st.student_id || '';
  if (document.getElementById('form-lin')) document.getElementById('form-lin').value = st.lin || '';
  if (document.getElementById('form-student-pass')) document.getElementById('form-student-pass').value = '';
  document.getElementById('form-gender').value = st.gender || 'M';
  document.getElementById('form-parent-name').value = st.parent_name || '';
  if (document.getElementById('form-parent-email')) document.getElementById('form-parent-email').value = st.parent_email || '';
  document.getElementById('form-parent-phone').value = st.parent_phone || '';
  document.getElementById('form-barcode').value = st.barcode || '';
  document.getElementById('form-fingerprint').value = st.fingerprint_id || '';
  document.getElementById('form-uniform-exp').value = st.uniform_expected || 0;
  const pUrl = st.photo_url || st.photo_base64 || '';
  if (document.getElementById('form-photo-url')) document.getElementById('form-photo-url').value = pUrl;
  const pPrev = document.getElementById('form-photo-preview');
  if (pPrev) {
    pPrev.src = pUrl;
    pPrev.style.display = pUrl ? 'block' : 'none';
  }
  if (document.getElementById('form-photo-status')) {
    document.getElementById('form-photo-status').textContent = pUrl ? 'Passport loaded from System Storage' : '';
  }
  document.getElementById('btn-delete-student').style.display = 'inline-block';
  if (document.getElementById('btn-admin-reset-student-pass')) {
    document.getElementById('btn-admin-reset-student-pass').style.display = 'inline-block';
  }
  navigateModule('page-student-form');
}

function backFromStudentForm() {
  if (studentFormReturnPage === 'page-class-table' && currentClassObj) {
    openClassTable(currentClassObj);
  } else {
    navigateModule(studentFormReturnPage || 'page-dos');
  }
}

async function saveStudent() {
  const dbId = document.getElementById('form-db-id').value;
  const first_name = document.getElementById('form-first-name').value.trim();
  const last_name = document.getElementById('form-last-name').value.trim();
  const classSel = document.getElementById('form-class-id');
  const class_id = classSel.value;
  const grade = classSel.options[classSel.selectedIndex]?.getAttribute('data-name') || '';
  const lin = (document.getElementById('form-lin')?.value || '').trim();
  const portal_password = (document.getElementById('form-student-pass')?.value || '').trim();
  const gender = document.getElementById('form-gender').value;
  const parent_name = document.getElementById('form-parent-name').value.trim();
  const parent_email = (document.getElementById('form-parent-email')?.value || '').trim();
  const parent_phone = document.getElementById('form-parent-phone').value.trim();
  const barcode = document.getElementById('form-barcode').value.trim();
  const fingerprint_id = document.getElementById('form-fingerprint').value.trim();
  const uniform_expected = document.getElementById('form-uniform-exp').value;
  const photo_url = document.getElementById('form-photo-url')?.value || '';

  if (!first_name || !last_name) return alert('First name and last name are required.');

  const payload = {
    first_name, last_name, class_id, grade, lin, gender,
    parent_name, parent_email, parent_phone, barcode, fingerprint_id, uniform_expected, photo_url
  };
  if (portal_password) payload.portal_password = portal_password;

  const url = dbId ? `/api/school/students/${dbId}` : '/api/students';
  const method = dbId ? 'PUT' : 'POST';
  const res = await apiFetch(url, { method, body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save student.');
  alert(dbId ? 'Student updated!' : `Student created! ID: ${data.student_id} | LIN: ${data.lin || '-'} | Barcode: ${data.barcode}`);
  backFromStudentForm();
}

async function adminChangeStudentFormPassword() {
  const dbId = document.getElementById('form-db-id').value;
  if (!dbId) return;
  const new_password = prompt('Enter new Student Portal Password (min 4 characters):');
  if (!new_password || new_password.length < 4) return;
  const res = await apiFetch('/api/school/admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ target_type: 'student', target_id: Number(dbId), new_password })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Password update failed.');
  alert(data.message || 'Student password updated directly!');
}

async function deleteCurrentStudent() {
  const dbId = document.getElementById('form-db-id').value;
  const name = `${document.getElementById('form-first-name').value} ${document.getElementById('form-last-name').value}`;
  if (await deleteStudentById(dbId, name)) {
    backFromStudentForm();
  }
}

async function deleteStudentById(dbId, name, rowEl) {
  if (!confirm(`Permanently delete student "${name}" and all their records?`)) return false;
  return collapseAndDelete(rowEl, async () => {
    const res = await apiFetch(`/api/students/${dbId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Failed to delete student.');
      return false;
    }
    cachedDirectoryStudents = cachedDirectoryStudents.filter(s => s.id !== dbId);
    pushToastStack('Student Removed', `${name} removed from directory.`);
    if (document.getElementById('page-finance').classList.contains('active')) loadFinanceLedger();
    if (document.getElementById('page-class-table').classList.contains('active') && currentClassObj) openClassTable(currentClassObj);
    return true;
  });
}

// ============================================================================
// FINANCE FULL DATABASE, SMART QUERIES, REPORTS & SCHOOLPAY API
// ============================================================================
function setFinanceQuery(qType, btnEl) {
  currentFinanceQuery = qType;
  if (btnEl) {
    document.querySelectorAll('#page-finance .pill-btn').forEach(b => b.classList.remove('active-tab'));
    btnEl.classList.add('active-tab');
  }
  const labels = {
    all: 'All Students & Full Fee Status',
    no_uniform: "Query Result: Students Who Didn't Pay Uniform",
    under_50: 'Query Result: Students Who Paid Less Than 50% Fees',
    unpaid: 'Query Result: 0% Unpaid Students',
    paid_full: 'Query Result: 100% Fully Paid Students'
  };
  document.getElementById('fin-table-title').textContent = labels[qType] || 'Students Ledger';
  loadFinanceLedger();
}

async function loadFinanceLedger() {
  const term = document.getElementById('fin-term').value;
  const year = document.getElementById('fin-year').value;
  const search = document.getElementById('fin-search').value.trim();

  const url = `/api/school/finance/students-ledger?term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}&query_type=${encodeURIComponent(currentFinanceQuery)}&search=${encodeURIComponent(search)}`;
  const res = await apiFetch(url);
  if (!res.ok) return;
  const data = await res.json();

  animateOdometer('fin-kpi-students', data.summary.total_students);
  animateOdometer('fin-kpi-collected', fmtMoney(data.summary.total_collected));
  animateOdometer('fin-kpi-balance', fmtMoney(data.summary.total_balance));
  animateOdometer('fin-kpi-nouniform', data.summary.no_uniform_count);
  animateOdometer('fin-kpi-under50', data.summary.under_50_count);

  renderAvatarFan('fin-avatar-fan', data.students || [], search, (st) => lookupStudentPaymentReport(st.student_id));

  const tbody = document.getElementById('fin-ledger-tbody');
  tbody.innerHTML = '';
  if (!data.students || data.students.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="padding:20px; color:#64748b;">No matching students for this query.</td></tr>';
    return;
  }

  data.students.forEach(s => {
    const pctBadge = s.percentage >= 100 ? 'badge-good' : (s.percentage >= 50 ? 'badge-warn' : 'badge-bad');
    const uniBadge = s.uniform_status === 'PAID' ? 'badge-good' : (s.uniform_status === 'PARTIAL' ? 'badge-warn' : 'badge-bad');
    const tr = document.createElement('tr');
    tr.setAttribute('data-swipeable', '1');
    tr.innerHTML = `
      <td><strong>${escapeHtml(s.student_id)}</strong></td>
      <td style="text-align:left;">${escapeHtml(s.full_name)}</td>
      <td>${escapeHtml(s.class_name)}</td>
      <td>${fmtMoney(s.tuition_paid)} / ${fmtMoney(s.tuition_expected)}</td>
      <td><span class="badge-pill ${pctBadge}">${s.percentage}%</span></td>
      <td><span class="badge-pill ${uniBadge}">${s.uniform_status} (${fmtMoney(s.uniform_paid)})</span></td>
      <td><strong>${fmtMoney(s.balance)}</strong></td>
      <td>
        <button class="btn-primary btn-sm" onclick="lookupStudentPaymentReport('${escapeHtml(s.student_id)}')">Report</button>
        <button class="btn-dark btn-sm" onclick="openRecordPaymentModal('${escapeHtml(s.student_id)}', '${escapeHtml(s.full_name)}')">+ Pay</button>
        <button class="btn-danger btn-sm" onclick="deleteStudentById(${s.id}, '${escapeHtml(s.full_name)}', this.closest('tr'))">Del</button>
      </td>
    `;
    attachSwipe(tr, {
      onSwipeLeft: () => openSwipeMoreOptions({
        title: s.full_name,
        subtitle: `Balance: ${fmtMoney(s.balance)} · Fees: ${s.percentage}%`,
        actions: [
          { label: 'View Payment Report', cls: 'btn-primary', onClick: () => lookupStudentPaymentReport(s.student_id) },
          { label: 'Record Payment', cls: 'btn-emerald', onClick: () => openRecordPaymentModal(s.student_id, s.full_name) },
          { label: 'Edit Student Profile', cls: 'btn-dark', onClick: () => editStudentById(s.id) },
          { label: 'Delete Student', cls: 'btn-danger', onClick: () => deleteStudentById(s.id, s.full_name, tr) }
        ]
      }),
      onSwipeRight: () => lookupStudentPaymentReport(s.student_id)
    });
    tbody.appendChild(tr);
  });
}

async function lookupStudentPaymentReport(overrideQuery) {
  const q = overrideQuery || document.getElementById('fin-search').value.trim();
  if (!q) return alert('Enter a student name or student number in the search box first.');
  const term = document.getElementById('fin-term').value;
  const year = document.getElementById('fin-year').value;

  const res = await apiFetch(`/api/school/finance/student-report?q=${encodeURIComponent(q)}&term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
  const box = document.getElementById('fin-student-report-box');
  if (!res.ok) {
    const err = await res.json();
    box.style.display = 'block';
    box.innerHTML = `<div style="color:#b91c1c; font-weight:800;">${escapeHtml(err.error)}</div>`;
    return;
  }

  const r = await res.json();
  box.style.display = 'block';
  box.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
      <div>
        <h3 style="font-weight:900; color:var(--brand-primary);">Payment Report: ${escapeHtml(r.student.first_name)} ${escapeHtml(r.student.last_name)} (${escapeHtml(r.student.student_id)})</h3>
        <div style="font-size:13px; color:#475569;">Class: <strong>${escapeHtml(r.student.class_name)}</strong> | Parent: ${escapeHtml(r.student.parent_name || '-')} (${escapeHtml(r.student.parent_phone || '-')})</div>
      </div>
      <div style="display:flex; gap:8px;">
        <button class="btn-dark btn-sm" onclick="window.print()">Print Report</button>
        <button class="btn-danger btn-sm" onclick="document.getElementById('fin-student-report-box').style.display='none'">Close</button>
      </div>
    </div>
    <div class="kpi-grid" style="margin-bottom:14px;">
      <div class="kpi-card"><div class="kpi-label">Tuition Paid</div><div class="kpi-value">${fmtMoney(r.tuition_paid)} / ${fmtMoney(r.tuition_expected)} (${r.percentage}%)</div></div>
      <div class="kpi-card"><div class="kpi-label">Uniform Paid</div><div class="kpi-value">${fmtMoney(r.uniform_paid)} / ${fmtMoney(r.uniform_expected)}</div></div>
      <div class="kpi-card" style="border-left-color:#ef4444;"><div class="kpi-label">Total Balance</div><div class="kpi-value">${fmtMoney(r.balance)}</div></div>
    </div>
    <div class="table-container">
      <table class="student-table">
        <thead><tr><th>DATE</th><th>TYPE</th><th>AMOUNT</th><th>SOURCE</th><th>REFERENCE</th></tr></thead>
        <tbody>
          ${r.payments.length === 0 ? '<tr><td colspan="5">No payment transactions recorded yet.</td></tr>' : r.payments.map(p => `
            <tr>
              <td>${escapeHtml(String(p.paid_at || '').slice(0, 16).replace('T', ' '))}</td>
              <td><span class="badge-pill badge-info">${escapeHtml(p.fee_type)}</span></td>
              <td><strong>${fmtMoney(p.amount)}</strong></td>
              <td>${escapeHtml(p.source || 'Manual')}</td>
              <td><code>${escapeHtml(p.reference_code || '-')}</code></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function openRecordPaymentModal(studentCode = '', studentName = '') {
  openFinanceSubModal('record-payment', { studentCode, studentName });
}

async function openFinanceSubModal(type, ctx = {}) {
  const modal = document.getElementById('finance-sub-modal');
  const body = document.getElementById('finance-sub-modal-body');
  modal.classList.add('open');

  if (type === 'record-payment') {
    body.innerHTML = `
      <h3 style="font-weight:900; margin-bottom:12px;">Record Student Payment ${ctx.studentName ? '— ' + escapeHtml(ctx.studentName) : ''}</h3>
      <div style="display:flex; flex-direction:column; gap:10px;">
        <input type="text" id="pay-student-id" class="field-input" placeholder="Student Number (e.g. TSCH-...)" value="${escapeHtml(ctx.studentCode || '')}">
        <select id="pay-fee-type" class="field-input">
          <option value="Tuition">Tuition</option>
          <option value="Uniform">Uniform</option>
          <option value="Registration">Registration</option>
          <option value="Boarding">Boarding</option>
          <option value="Lunch">Lunch</option>
        </select>
        <input type="number" id="pay-amount" class="field-input" placeholder="Amount Paid">
        <select id="pay-source" class="field-input">
          <option value="Manual">Cash / Bank Slip</option>
          <option value="SchoolPay API">SchoolPay</option>
          <option value="Mobile Money">Mobile Money</option>
        </select>
        <input type="text" id="pay-ref" class="field-input" placeholder="Receipt / Reference Code (optional)">
        <div style="display:flex; gap:10px;">
          <button class="btn-primary" onclick="submitManualPayment()">Save Payment</button>
          <button class="btn-dark" onclick="closeFinanceSubModal()">Cancel</button>
        </div>
      </div>
    `;
  } else if (type === 'term-setup') {
    const term = document.getElementById('fin-term').value;
    const year = document.getElementById('fin-year').value;
    const r = await apiFetch(`/api/school/term-fees?term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
    const cur = r.ok ? await r.json() : { amount: 500000, uniform_amount: 80000 };
    body.innerHTML = `
      <h3 style="font-weight:900; margin-bottom:12px;">Fee Structure Setup (${escapeHtml(term)} ${escapeHtml(year)})</h3>
      <div style="display:flex; flex-direction:column; gap:10px;">
        <label style="font-size:12px; font-weight:800;">Expected Tuition Amount</label>
        <input type="number" id="setup-tuition" class="field-input" value="${cur.amount || 500000}">
        <label style="font-size:12px; font-weight:800;">Expected Uniform Amount</label>
        <input type="number" id="setup-uniform" class="field-input" value="${cur.uniform_amount || 80000}">
        <div style="display:flex; gap:10px;">
          <button class="btn-primary" onclick="saveTermStructure()">Save Structure</button>
          <button class="btn-dark" onclick="closeFinanceSubModal()">Cancel</button>
        </div>
      </div>
    `;
  } else if (type === 'all-payments') {
    body.innerHTML = '<p>Loading all school payments...</p>';
    const res = await apiFetch('/api/school/finance/all-payments');
    const rows = res.ok ? await res.json() : [];
    body.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
        <h3 style="font-weight:900;">All Payments Ledger (${rows.length} Transactions)</h3>
        <button class="btn-dark btn-sm" onclick="closeFinanceSubModal()">Close</button>
      </div>
      <div class="table-container">
        <table class="student-table">
          <thead><tr><th>DATE</th><th>STUDENT NO.</th><th>NAME</th><th>TYPE</th><th>AMOUNT</th><th>SOURCE</th><th>REF</th></tr></thead>
          <tbody>
            ${rows.length === 0 ? '<tr><td colspan="7">No payments found.</td></tr>' : rows.map(p => `
              <tr>
                <td>${escapeHtml(String(p.paid_at || '').slice(0, 16).replace('T', ' '))}</td>
                <td>${escapeHtml(p.student_number || '-')}</td>
                <td>${escapeHtml((p.first_name || '') + ' ' + (p.last_name || ''))}</td>
                <td>${escapeHtml(p.fee_type)}</td>
                <td><strong>${fmtMoney(p.amount)}</strong></td>
                <td>${escapeHtml(p.source || '-')}</td>
                <td><code>${escapeHtml(p.reference_code || '-')}</code></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  } else if (type === 'schoolpay') {
    body.innerHTML = '<p>Loading SchoolPay configuration...</p>';
    let cfg = {};
    try {
      const cfgRes = await apiFetch('/api/school/finance/schoolpay-config');
      if (cfgRes.ok) cfg = await cfgRes.json();
    } catch (e) {}
    const webhookUrl = `${getAppOrigin()}/api/school/finance/schoolpay-webhook?tenant=${encodeURIComponent(schoolTenantPrefix)}`;
    body.innerHTML = `
      <h3 style="font-weight:900; margin-bottom:8px;">SchoolPay Direct API &amp; Webhook Engine</h3>
      <p style="font-size:12px; color:#64748b; margin-bottom:10px;">Configure your live SchoolPay Merchant credentials, copy your webhook URL for instant fee updates, or paste CSV batches.</p>
      <div style="display:flex; flex-direction:column; gap:10px;">
        <div style="background:#f0fdf4; border:1px solid #86efac; border-radius:10px; padding:9px 12px; font-size:11px;">
          <div style="font-weight:800; color:#166534;">Live SchoolPay Webhook Endpoint:</div>
          <code style="word-break:break-all; color:#0f172a;">${escapeHtml(webhookUrl)}</code>
        </div>
        <input type="text" id="sp-api-url" class="field-input" value="${escapeHtml(cfg.api_url || '')}" placeholder="SchoolPay API Endpoint URL (e.g. https://schoolpay.co.ug/api/...)">
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <input type="text" id="sp-school-code" class="field-input" style="flex:1;" value="${escapeHtml(cfg.school_code || '')}" placeholder="SchoolPay School Code">
          <input type="password" id="sp-api-key" class="field-input" style="flex:1;" placeholder="${cfg.api_key_set ? 'API Key Saved (enter to replace)' : 'SchoolPay API Key'}">
          <input type="text" id="sp-webhook-secret" class="field-input" style="flex:1;" value="${escapeHtml(cfg.webhook_secret || '')}" placeholder="Webhook Secret">
        </div>
        <textarea id="sp-bulk-text" class="field-input" style="height:82px; padding:10px;" placeholder="Or paste rows: TSCH-20261212-001, 250000, Tuition, SP-99210"></textarea>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn-emerald" onclick="saveSchoolPayConfig()">Save SchoolPay Settings</button>
          <button class="btn-primary" onclick="runSchoolPaySync('payload')">Sync API / Pasted Rows</button>
          <button class="btn-amber" onclick="runSchoolPaySync('simulate_sync')">Simulate SchoolPay Sync</button>
          <button class="btn-danger" onclick="closeFinanceSubModal()">Close</button>
        </div>
      </div>
    `;
  }
}

async function saveSchoolPayConfig() {
  const api_url = document.getElementById('sp-api-url').value.trim();
  const school_code = document.getElementById('sp-school-code').value.trim();
  const api_key = document.getElementById('sp-api-key').value.trim();
  const webhook_secret = document.getElementById('sp-webhook-secret').value.trim();
  const res = await apiFetch('/api/school/finance/schoolpay-config', {
    method: 'POST',
    body: JSON.stringify({ api_url, school_code, api_key, webhook_secret })
  });
  if (!res.ok) return alert('Failed to save SchoolPay configuration.');
  alert('SchoolPay integration credentials saved!');
}

function closeFinanceSubModal() {
  document.getElementById('finance-sub-modal').classList.remove('open');
}

async function submitManualPayment() {
  const student_id = document.getElementById('pay-student-id').value.trim();
  const fee_type = document.getElementById('pay-fee-type').value;
  const amount = document.getElementById('pay-amount').value;
  const source = document.getElementById('pay-source').value;
  const reference_code = document.getElementById('pay-ref').value.trim();
  const term = document.getElementById('fin-term').value;
  const year = document.getElementById('fin-year').value;

  const res = await apiFetch('/api/school/finance/payments', {
    method: 'POST',
    body: JSON.stringify({ student_id, fee_type, amount, source, reference_code, term, year })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Payment failed');
  alert(`Payment recorded! Ref: ${data.reference_code}`);
  closeFinanceSubModal();
  loadFinanceLedger();
}

async function saveTermStructure() {
  const term = document.getElementById('fin-term').value;
  const year = document.getElementById('fin-year').value;
  const amount = document.getElementById('setup-tuition').value;
  const uniform_amount = document.getElementById('setup-uniform').value;
  const res = await apiFetch('/api/school/term-fees', {
    method: 'POST',
    body: JSON.stringify({ term, year, amount, uniform_amount })
  });
  if (!res.ok) return alert('Failed to save term fees.');
  closeFinanceSubModal();
  loadFinanceLedger();
}

async function runSchoolPaySync(mode) {
  const term = document.getElementById('fin-term').value;
  const year = document.getElementById('fin-year').value;
  const api_url = document.getElementById('sp-api-url').value.trim();
  const school_code = document.getElementById('sp-school-code').value.trim();
  const api_key = document.getElementById('sp-api-key').value.trim();
  const rawText = document.getElementById('sp-bulk-text').value.trim();

  let actualMode = mode;
  let payments = [];
  if (mode === 'payload') {
    if (api_url) {
      actualMode = 'api';
    } else if (rawText) {
      rawText.split('\n').forEach(line => {
        const parts = line.split(/[,\t;]+/).map(x => x.trim());
        if (parts.length >= 2) {
          payments.push({
            student_id: parts[0],
            amount: parseFloat(parts[1]) || 0,
            fee_type: parts[2] || 'Tuition',
            reference_code: parts[3] || undefined
          });
        }
      });
    } else {
      return alert('Provide a SchoolPay API URL or paste payment rows.');
    }
  }

  const res = await apiFetch('/api/school/finance/schoolpay-sync', {
    method: 'POST',
    body: JSON.stringify({ mode: actualMode, api_url, school_code, api_key, payments, term, year })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'SchoolPay sync error');
  alert(data.message);
  closeFinanceSubModal();
  loadFinanceLedger();
}

// ============================================================================
// DOS OVERSIGHT, TEACHERS, TIMETABLE & ATTENDANCE COMPARISON GRAPH
// ============================================================================
function switchDosTab(tabName, btnEl) {
  if (tabName === 'onboarding' && !IS_TECH_USER) {
    alert('School Onboarding is restricted to System Tech only.');
    tabName = 'overview';
  }
  ['overview', 'onboarding', 'teachers', 'curriculum', 'performance', 'notices'].forEach(t => {
    const el = document.getElementById('dos-tab-' + t);
    if (el) el.style.display = t === tabName ? 'block' : 'none';
  });
  if (btnEl) {
    document.querySelectorAll('#page-dos .pill-btn').forEach(b => b.classList.remove('active-tab'));
    btnEl.classList.add('active-tab');
  }
  if (tabName === 'onboarding') {
    loadSchoolOnboardingTab();
  } else if (tabName === 'teachers') {
    loadDosTeachersAndTimetable();
  } else if (tabName === 'curriculum') {
    loadDosCurriculumTab();
  } else if (tabName === 'performance') {
    dosLoadPerformanceAndNotes();
  } else if (tabName === 'notices') {
    loadBotLogs();
  }
}

async function previewOnboardingBadge(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) return alert('Badge image must be under 4MB.');
  const dataUrl = await readFileAsDataUrl(file);
  const urlEl = document.getElementById('ob-school-badge-url');
  const prev = document.getElementById('ob-badge-preview');
  try {
    const up = await apiFetch('/api/school/media/upload', {
      method: 'POST',
      body: JSON.stringify({ data_url: dataUrl, folder: 'badges', file_name: file.name, mime_type: file.type })
    });
    const ud = await up.json();
    const finalUrl = (up.ok && ud.url) ? ud.url : dataUrl;
    if (urlEl) urlEl.value = finalUrl;
    if (prev) { prev.src = finalUrl; prev.style.display = 'block'; }
    applySchoolFavicon(finalUrl, document.getElementById('ob-school-name')?.value || 'School OS');
  } catch (e) {
    if (urlEl) urlEl.value = dataUrl;
    if (prev) { prev.src = dataUrl; prev.style.display = 'block'; }
  }
}

async function loadSchoolOnboardingTab() {
  const p = await loadSchoolProfile();
  if (p) {
    const nameEl = document.getElementById('ob-school-name');
    if (nameEl) nameEl.value = p.school_name || '';
    const urlEl = document.getElementById('ob-school-badge-url');
    if (urlEl) urlEl.value = p.school_badge || '';
    const prev = document.getElementById('ob-badge-preview');
    if (prev) {
      if (p.school_badge) {
        prev.src = p.school_badge;
        prev.style.display = 'block';
      } else {
        prev.style.display = 'none';
      }
    }
    const active = p.active_levels || [];
    document.querySelectorAll('input[name="ob_dos_level"]').forEach(cb => {
      cb.checked = active.length === 0 ? true : active.includes(cb.value);
    });
  }
  try {
    const s3Res = await apiFetch('/api/school/s3-config');
    if (s3Res.ok) {
      const s3 = await s3Res.json();
      if (document.getElementById('ob-s3-account-id')) document.getElementById('ob-s3-account-id').value = s3.account_id || '';
      if (document.getElementById('ob-s3-bucket')) document.getElementById('ob-s3-bucket').value = s3.bucket || '';
      if (document.getElementById('ob-s3-region')) document.getElementById('ob-s3-region').value = s3.region || 'auto';
      if (document.getElementById('ob-s3-public-url')) document.getElementById('ob-s3-public-url').value = s3.public_url || '';
      if (document.getElementById('ob-s3-access')) document.getElementById('ob-s3-access').value = s3.access_key || '';
      if (document.getElementById('ob-s3-endpoint')) document.getElementById('ob-s3-endpoint').value = s3.endpoint || '';
      if (document.getElementById('ob-s3-test-status')) {
        document.getElementById('ob-s3-test-status').textContent = `Active storage mode: ${s3.active_provider === 'cloudflare-r2' ? 'Cloudflare R2' : (s3.active_provider === 'aws-s3' ? 'Amazon S3' : 'Built-in System Storage (Postgres + Cache)')}`;
      }
    }
  } catch (e) {}
  try {
    const botRes = await apiFetch('/api/school/bot-config');
    if (botRes.ok) {
      const bc = await botRes.json();
      if (document.getElementById('ob-wa-school-number')) document.getElementById('ob-wa-school-number').value = bc.school_whatsapp_number || '';
      if (document.getElementById('ob-bot-provider')) document.getElementById('ob-bot-provider').value = bc.provider || 'whatsapp_web';
      if (document.getElementById('ob-bot-username')) document.getElementById('ob-bot-username').value = bc.bot_username || '';
      if (document.getElementById('ob-bot-chat-id')) document.getElementById('ob-bot-chat-id').value = bc.default_chat_id || '';
      if (document.getElementById('ob-bot-phone-id')) document.getElementById('ob-bot-phone-id').value = bc.phone_number_id || '';
      if (document.getElementById('ob-bot-webhook-url')) document.getElementById('ob-bot-webhook-url').value = bc.webhook_url || '';
      updateWhatsAppPairingUI({
        status: bc.wa_status,
        connected: bc.wa_connected,
        phone_number: bc.school_whatsapp_number,
        pairing_code: bc.wa_pairing_code,
        qr: bc.wa_qr
      });
    }
  } catch (e) {}
  try {
    const resRes = await apiFetch('/api/school/resend-config');
    if (resRes.ok) {
      const rc = await resRes.json();
      if (document.getElementById('ob-resend-from-email')) document.getElementById('ob-resend-from-email').value = rc.from_email || '';
      if (document.getElementById('ob-resend-from-name')) document.getElementById('ob-resend-from-name').value = rc.from_name || '';
      if (document.getElementById('ob-resend-status')) {
        document.getElementById('ob-resend-status').textContent = rc.api_key_set ? 'Resend API Key configured' : 'Using server environment RESEND_API_KEY (or log mode)';
      }
    }
  } catch (e) {}
  loadOnboardingBooks();
  loadOnboardingPosters();
  loadSchoolPortalsList();
  loadSystemStorageOverview();
}

async function loadSystemStorageOverview() {
  const sumEl = document.getElementById('ob-storage-summary');
  const tbody = document.getElementById('ob-storage-tbody');
  if (!tbody) return;
  const folder = document.getElementById('ob-storage-folder')?.value || 'ALL';
  try {
    const res = await apiFetch(`/api/school/storage/files?folder=${encodeURIComponent(folder)}`);
    if (!res.ok) return;
    const d = await res.json();
    const mb = (Number(d.total_bytes || 0) / (1024 * 1024)).toFixed(2);
    const fCounts = Object.entries(d.by_folder || {}).map(([k, v]) => `${k}: ${v.count}`).join(' | ');
    if (sumEl) {
      sumEl.textContent = `Active Files: ${d.total_files || 0} (${mb} MB)${fCounts ? ' · ' + fCounts : ''}`;
    }
    const rows = d.files || [];
    tbody.innerHTML = rows.map(f => {
      const kb = Math.max(1, Math.round(Number(f.size_bytes || 0) / 1024));
      return `
        <tr>
          <td><span class="badge-pill badge-info">${escapeHtml(f.folder || 'general')}</span></td>
          <td style="text-align:left;"><strong>${escapeHtml(f.file_name || f.asset_key)}</strong></td>
          <td><code>${escapeHtml(f.mime_type || '-')}</code></td>
          <td>${kb} KB</td>
          <td><span class="badge-pill badge-good">${escapeHtml(f.storage_provider || 'system-db')}</span></td>
          <td>
            <div style="display:flex; gap:6px; justify-content:center;">
              <a href="${escapeHtml(f.url)}" target="_blank" rel="noopener" class="btn-primary btn-sm" style="text-decoration:none;">Open</a>
              <button class="btn-danger btn-sm" onclick="deleteStorageAsset(${f.id})">Delete</button>
            </div>
          </td>
        </tr>
      `;
    }).join('') || '<tr><td colspan="6" style="padding:16px; color:#64748b;">No files stored in this folder yet.</td></tr>';
  } catch (e) {}
}

async function deleteStorageAsset(id) {
  if (!confirm('Remove this file from System Storage?')) return;
  const res = await apiFetch(`/api/school/storage/files/${id}`, { method: 'DELETE' });
  if (res.ok) loadSystemStorageOverview();
}

async function saveOnboardingResendConfig() {
  const api_key = document.getElementById('ob-resend-api-key')?.value.trim() || '';
  const from_email = document.getElementById('ob-resend-from-email')?.value.trim() || '';
  const from_name = document.getElementById('ob-resend-from-name')?.value.trim() || '';
  const res = await apiFetch('/api/school/resend-config', {
    method: 'POST',
    body: JSON.stringify({ api_key, from_email, from_name })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save Resend configuration.');
  if (document.getElementById('ob-resend-api-key')) document.getElementById('ob-resend-api-key').value = '';
  if (document.getElementById('ob-resend-status')) document.getElementById('ob-resend-status').textContent = data.api_key_set ? 'Resend Active' : 'Saved';
  alert('Resend Email Settings saved!');
}

let waPollTimer = null;

function updateWhatsAppPairingUI(st) {
  const statusEl = document.getElementById('ob-bot-status');
  const box = document.getElementById('ob-wa-pairing-box');
  const codeEl = document.getElementById('ob-wa-pairing-code');
  const qrCanvas = document.getElementById('ob-wa-qr-canvas');
  if (!st) return;

  if (st.connected || st.status === 'CONNECTED') {
    if (box) box.style.display = 'none';
    if (statusEl) statusEl.textContent = `WhatsApp Bot CONNECTED on +${st.phone_number || ''} — Ready to send OTPs & Parent Links!`;
    if (waPollTimer) { clearInterval(waPollTimer); waPollTimer = null; }
    return;
  }

  if (st.pairing_code || st.qr) {
    if (box) box.style.display = 'block';
    if (codeEl) codeEl.textContent = st.pairing_code || 'SCAN QR ->';
    if (qrCanvas && st.qr && typeof QRious !== 'undefined') {
      qrCanvas.style.display = 'block';
      new QRious({ element: qrCanvas, value: st.qr, size: 140 });
    } else if (qrCanvas) {
      qrCanvas.style.display = 'none';
    }
    if (statusEl) statusEl.textContent = st.last_error || `Awaiting pairing for +${st.phone_number || ''}...`;
    return;
  }

  if (box) box.style.display = 'none';
  if (statusEl) {
    statusEl.textContent = st.last_error || (st.phone_number
      ? `School WhatsApp Number (+${st.phone_number}) saved · Status: ${st.status || 'DISCONNECTED'}`
      : 'Enter your School WhatsApp Number above and click Connect WhatsApp Number.');
  }
}

async function pollWhatsAppBotStatus() {
  try {
    const res = await apiFetch('/api/school/whatsapp-bot/status');
    if (res.ok) {
      const st = await res.json();
      updateWhatsAppPairingUI(st);
    }
  } catch (e) {}
}

async function connectSchoolWhatsAppNumber(resetSession = false) {
  const phone_number = (document.getElementById('ob-wa-school-number')?.value || '').trim();
  if (!phone_number) return alert('Enter your School WhatsApp Number first (e.g. 256770123456 or 0770123456).');
  const statusEl = document.getElementById('ob-bot-status');
  if (statusEl) statusEl.textContent = 'Connecting School WhatsApp Number... generating pairing code...';

  const res = await apiFetch('/api/school/whatsapp-bot/connect', {
    method: 'POST',
    body: JSON.stringify({ phone_number, reset_session: Boolean(resetSession) })
  });
  const data = await res.json();
  if (!res.ok) {
    if (statusEl) statusEl.textContent = data.error || 'Could not connect WhatsApp number.';
    return alert(data.error || 'Could not connect WhatsApp number.');
  }
  if (document.getElementById('ob-bot-provider')) document.getElementById('ob-bot-provider').value = 'whatsapp_web';
  updateWhatsAppPairingUI(data);
  if (data.status !== 'CONNECTED') {
    if (waPollTimer) clearInterval(waPollTimer);
    waPollTimer = setInterval(pollWhatsAppBotStatus, 3000);
  }
}

async function disconnectSchoolWhatsApp() {
  if (!confirm('Disconnect the School WhatsApp Number?')) return;
  if (waPollTimer) { clearInterval(waPollTimer); waPollTimer = null; }
  const res = await apiFetch('/api/school/whatsapp-bot/disconnect', { method: 'POST', body: JSON.stringify({}) });
  if (res.ok) {
    updateWhatsAppPairingUI({ status: 'DISCONNECTED', connected: false, phone_number: '' });
  }
}

async function saveOnboardingBotConfig() {
  const provider = document.getElementById('ob-bot-provider')?.value || 'whatsapp_web';
  const school_whatsapp_number = document.getElementById('ob-wa-school-number')?.value.trim() || '';
  const bot_username = document.getElementById('ob-bot-username')?.value.trim() || '';
  const bot_token = document.getElementById('ob-bot-token')?.value.trim() || '';
  const default_chat_id = document.getElementById('ob-bot-chat-id')?.value.trim() || '';
  const phone_number_id = document.getElementById('ob-bot-phone-id')?.value.trim() || '';
  const webhook_url = document.getElementById('ob-bot-webhook-url')?.value.trim() || '';
  const res = await apiFetch('/api/school/bot-config', {
    method: 'POST',
    body: JSON.stringify({ provider, school_whatsapp_number, bot_username, bot_token, default_chat_id, phone_number_id, webhook_url })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save OTP Bot configuration.');
  if (document.getElementById('ob-bot-token')) document.getElementById('ob-bot-token').value = '';
  if (document.getElementById('ob-bot-status')) {
    document.getElementById('ob-bot-status').textContent = `Saved! Active Bot: ${data.provider}`;
  }
  alert(`OTP Bot settings saved (${data.provider})!`);
}

async function testOnboardingBotConfig() {
  const statusEl = document.getElementById('ob-bot-status');
  if (statusEl) statusEl.textContent = 'Testing OTP Bot connection...';
  const res = await apiFetch('/api/school/bot-test', {
    method: 'POST',
    body: JSON.stringify({
      provider: document.getElementById('ob-bot-provider')?.value || 'whatsapp_web',
      school_whatsapp_number: document.getElementById('ob-wa-school-number')?.value.trim() || '',
      bot_username: document.getElementById('ob-bot-username')?.value.trim() || '',
      bot_token: document.getElementById('ob-bot-token')?.value.trim() || '',
      default_chat_id: document.getElementById('ob-bot-chat-id')?.value.trim() || '',
      phone_number_id: document.getElementById('ob-bot-phone-id')?.value.trim() || '',
      webhook_url: document.getElementById('ob-bot-webhook-url')?.value.trim() || ''
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    if (statusEl) statusEl.textContent = `Bot test failed: ${data.error || 'Error'}`;
    return alert(`Bot test failed: ${data.error || 'Unknown error'}`);
  }
  if (data.bot_username && document.getElementById('ob-bot-username')) {
    document.getElementById('ob-bot-username').value = data.bot_username;
  }
  if (statusEl) statusEl.textContent = data.message || 'Bot verified cleanly!';
  alert(data.message || 'Bot connection verified!');
}

async function syncTelegramBotContacts() {
  const statusEl = document.getElementById('ob-bot-status');
  if (statusEl) statusEl.textContent = 'Checking Telegram bot /start messages...';
  const res = await apiFetch('/api/bot/telegram/poll', { method: 'POST', body: JSON.stringify({}) });
  const data = await res.json();
  if (!res.ok) {
    if (statusEl) statusEl.textContent = data.error || 'Sync failed';
    return alert(data.error || 'Sync failed');
  }
  if (statusEl) statusEl.textContent = `Checked ${data.updates_checked} Telegram updates, linked ${data.contacts_linked} user/parent chats.`;
  alert(`Synced Telegram contacts: ${data.contacts_linked} linked!`);
}

function autoFillR2Endpoint() {
  const acc = (document.getElementById('ob-s3-account-id')?.value || '').trim();
  const epEl = document.getElementById('ob-s3-endpoint');
  const regEl = document.getElementById('ob-s3-region');
  if (acc && epEl && (!epEl.value || epEl.value.includes('.r2.cloudflarestorage.com'))) {
    epEl.value = `https://${acc}.r2.cloudflarestorage.com`;
  }
  if (acc && regEl && (!regEl.value || regEl.value === 'us-east-1')) {
    regEl.value = 'auto';
  }
}

async function saveOnboardingS3Config() {
  const account_id = (document.getElementById('ob-s3-account-id')?.value || '').trim();
  const bucket = document.getElementById('ob-s3-bucket').value.trim();
  const region = document.getElementById('ob-s3-region').value.trim() || (account_id ? 'auto' : 'us-east-1');
  const public_url = document.getElementById('ob-s3-public-url').value.trim();
  const access_key = document.getElementById('ob-s3-access').value.trim();
  const secret_key = document.getElementById('ob-s3-secret').value.trim();
  const endpoint = document.getElementById('ob-s3-endpoint').value.trim();
  const res = await apiFetch('/api/school/s3-config', {
    method: 'POST',
    body: JSON.stringify({ account_id, bucket, region, public_url, access_key, secret_key, endpoint })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save R2/S3 settings.');
  document.getElementById('ob-s3-secret').value = '';
  if (document.getElementById('ob-s3-test-status')) {
    document.getElementById('ob-s3-test-status').textContent = `Saved! Active mode: ${data.provider || 'system-db'}`;
  }
  alert('Cloudflare R2 / Object Storage configuration saved!');
}

async function testOnboardingR2Connection() {
  const statusEl = document.getElementById('ob-s3-test-status');
  if (statusEl) statusEl.textContent = 'Testing Cloudflare R2 connection...';
  const payload = {
    account_id: (document.getElementById('ob-s3-account-id')?.value || '').trim(),
    bucket: (document.getElementById('ob-s3-bucket')?.value || '').trim(),
    region: (document.getElementById('ob-s3-region')?.value || 'auto').trim(),
    public_url: (document.getElementById('ob-s3-public-url')?.value || '').trim(),
    access_key: (document.getElementById('ob-s3-access')?.value || '').trim(),
    secret_key: (document.getElementById('ob-s3-secret')?.value || '').trim(),
    endpoint: (document.getElementById('ob-s3-endpoint')?.value || '').trim()
  };
  const res = await apiFetch('/api/school/s3-test', { method: 'POST', body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    if (statusEl) statusEl.textContent = `Connection failed: ${data.error || 'Unknown error'}`;
    return alert(`Connection failed: ${data.error || 'Unknown error'}`);
  }
  if (statusEl) statusEl.textContent = `Connected cleanly to ${data.provider} (${data.bucket} · ${data.public_mode})`;
  alert(`Cloudflare R2 Connected! Bucket: ${data.bucket} | Mode: ${data.public_mode}`);
}

async function publishSchoolPoster() {
  const title = document.getElementById('ob-poster-title').value.trim();
  const subtitle = document.getElementById('ob-poster-sub').value.trim();
  const image_url = document.getElementById('ob-poster-url').value.trim();
  const fileEl = document.getElementById('ob-poster-file');
  const file = fileEl && fileEl.files && fileEl.files[0];
  if (!title) return alert('Enter a poster title.');
  if (!file && !image_url) return alert('Upload a poster image or provide a URL.');
  let image_data = '';
  if (file) {
    if (file.size > 6 * 1024 * 1024) return alert('Max poster image size is 6MB.');
    image_data = await readFileAsDataUrl(file);
  }
  const res = await apiFetch('/api/school/posters', {
    method: 'POST',
    body: JSON.stringify({ title, subtitle, image_url, image_data })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to publish poster.');
  document.getElementById('ob-poster-title').value = '';
  document.getElementById('ob-poster-sub').value = '';
  document.getElementById('ob-poster-url').value = '';
  if (fileEl) fileEl.value = '';
  await loadSchoolProfile();
  loadOnboardingPosters();
}

async function loadOnboardingPosters() {
  const box = document.getElementById('ob-posters-list');
  if (!box) return;
  const res = await apiFetch('/api/school/posters');
  const rows = res.ok ? await res.json() : [];
  box.innerHTML = rows.map(p => `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; background:#f8fafc; border:1px solid #cbd5e1; border-radius:10px; padding:8px 10px;">
      <div style="font-size:12px;"><strong>${escapeHtml(p.title)}</strong> <span style="color:#64748b;">${escapeHtml(p.subtitle || '')}</span></div>
      <button class="btn-danger btn-sm" onclick="deleteSchoolPoster(${p.id}, this.closest('div'))">Remove</button>
    </div>
  `).join('') || '<div style="font-size:12px; color:#64748b;">No posters published yet.</div>';
}

async function deleteSchoolPoster(id, rowEl) {
  await collapseAndDelete(rowEl, async () => {
    await apiFetch(`/api/school/posters/${id}`, { method: 'DELETE' });
    await loadSchoolProfile();
    loadOnboardingPosters();
    pushToastStack('Poster Removed', 'Banner poster collapsed and deleted.');
  });
}

async function saveSchoolOnboarding() {
  const school_name = (document.getElementById('ob-school-name')?.value || '').trim();
  const school_badge = (document.getElementById('ob-school-badge-url')?.value || '').trim();
  const levels = Array.from(document.querySelectorAll('input[name="ob_dos_level"]:checked')).map(cb => cb.value);
  if (!school_name) return alert('Please enter a School Name.');
  if (levels.length === 0) return alert('Select at least one education level.');

  const res = await apiFetch('/api/school/profile', {
    method: 'POST',
    body: JSON.stringify({ school_name, school_badge, levels })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save school onboarding profile.');

  await loadSchoolProfile();
  await loadClassesAndSubjects();
  loadDosOverview();
  alert('School onboarding profile (Name, Badge & Levels) saved!');
}

async function addOnboardingBook() {
  const title = (document.getElementById('ob-book-title')?.value || '').trim();
  const category = document.getElementById('ob-book-cat')?.value || 'TEXTBOOK';
  const subject = (document.getElementById('ob-book-subject')?.value || '').trim() || 'General';
  const class_name = document.getElementById('ob-book-class')?.value || 'ALL';
  const description = (document.getElementById('ob-book-desc')?.value || '').trim();
  const external_url = (document.getElementById('ob-book-url')?.value || '').trim();
  const fileEl = document.getElementById('ob-book-file');
  const file = fileEl && fileEl.files && fileEl.files[0];

  if (!title) return alert('Book title is required.');
  const matchedCls = allClasses.find(c => c.name === class_name);
  const level_category = matchedCls ? (matchedCls.level_category || 'ALL') : 'ALL';

  let file_name = null, file_mime = null, file_data = null;
  if (file) {
    if (file.size > 15 * 1024 * 1024) return alert('Max file size is 15MB.');
    file_name = file.name;
    file_mime = file.type || 'application/octet-stream';
    file_data = await readFileAsDataUrl(file);
  }

  const res = await apiFetch('/api/school/library', {
    method: 'POST',
    body: JSON.stringify({ title, category, subject, class_name, level_category, description, file_name, file_mime, file_data, external_url })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to add book.');

  document.getElementById('ob-book-title').value = '';
  document.getElementById('ob-book-subject').value = '';
  document.getElementById('ob-book-desc').value = '';
  document.getElementById('ob-book-url').value = '';
  if (fileEl) fileEl.value = '';
  loadOnboardingBooks();
}

async function loadOnboardingBooks() {
  const tbody = document.getElementById('ob-books-tbody');
  if (!tbody) return;
  const res = await apiFetch('/api/school/library');
  const rows = res.ok ? await res.json() : [];
  tbody.innerHTML = rows.map(b => {
    const shareUrl = buildBookShareUrl(b.id);
    return `
      <tr>
        <td style="text-align:left;"><strong>${escapeHtml(b.title)}</strong></td>
        <td><span class="badge-pill badge-info">${escapeHtml(b.category)}</span></td>
        <td>${escapeHtml(b.subject || '-')}</td>
        <td>${escapeHtml(b.class_name || 'ALL')}</td>
        <td>
          <div style="display:flex; gap:6px; justify-content:center; flex-wrap:wrap;">
            <button class="btn-amber btn-sm" onclick="copyShareLink(${JSON.stringify(shareUrl)}, this)">Copy Teacher Link</button>
            <button class="btn-emerald btn-sm" onclick="promptSmsShare(${JSON.stringify(shareUrl)}, ${JSON.stringify(b.title)})">Send via Bot</button>
            <a class="btn-primary btn-sm" style="text-decoration:none;" href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener">Open</a>
            <button class="btn-danger btn-sm" onclick="deleteOnboardingBook(${b.id}, this.closest('tr'))">Delete</button>
          </div>
        </td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="5">No books added yet. Add a book above to generate share links for teachers.</td></tr>';
}

async function deleteOnboardingBook(id, rowEl) {
  if (!confirm('Remove this book?')) return;
  await collapseAndDelete(rowEl, async () => {
    const res = await apiFetch(`/api/school/library/${id}`, { method: 'DELETE' });
    if (res.ok) {
      loadOnboardingBooks();
      pushToastStack('Book Removed', 'Book deleted from school onboarding catalog.');
    }
  });
}

function toggleOsLevelsDrawer() {
  const drawer = document.getElementById('os-levels-drawer');
  if (!drawer) return;
  drawer.style.display = drawer.style.display === 'none' || !drawer.style.display ? 'block' : 'none';
}

function osQuickSearch() {
  const inp = document.getElementById('os-global-search');
  const q = (inp ? inp.value : '').trim().toLowerCase();
  if (!q) return;
  const cls = (allClasses || []).find(c => (c.name || '').toLowerCase().includes(q));
  if (cls && typeof openClassTable === 'function') {
    openClassTable(cls);
    return;
  }
  if (typeof navigateModule === 'function') {
    navigateModule('page-finance');
    const fq = document.getElementById('fin-search-q');
    if (fq) {
      fq.value = inp.value.trim();
      if (typeof loadFinanceLedger === 'function') loadFinanceLedger();
    }
  }
}

async function loadOsRecentMessages() {
  const box = document.getElementById('os-recent-messages');
  if (!box) return;
  try {
    const [notesRes, logsRes] = await Promise.all([
      apiFetch('/api/school/notes').catch(() => ({ ok: false })),
      apiFetch('/api/security/logs').catch(() => ({ ok: false }))
    ]);
    const items = [];
    if (notesRes && notesRes.ok) {
      const notes = await notesRes.json();
      (Array.isArray(notes) ? notes : (notes.notes || [])).slice(0, 3).forEach(n => {
        items.push({
          sender: n.student_name || n.teacher_name || n.author || n.title || (n.student_id ? `Student #${n.student_id}` : 'School Notice'),
          text: n.note_text || n.content || n.body || n.title || '',
          tag: 'Notice'
        });
      });
    }
    if (logsRes && logsRes.ok && items.length < 4) {
      const logsData = await logsRes.json();
      const logs = Array.isArray(logsData) ? logsData : (logsData.logs || []);
      logs.slice(0, 4 - items.length).forEach(l => {
        items.push({
          sender: l.entity_name || l.student_name || l.visitor_name || l.barcode || l.code_value || 'Security Gate',
          text: `${l.action || l.status || 'SCAN'} · ${l.scanner_type || l.entity_type || 'Gate'}`,
          tag: 'Gate'
        });
      });
    }
    if (items.length === 0) {
      box.innerHTML = '<div style="color:#94a3b8; font-size:0.78rem; padding:8px;">No recent notices or gate alerts.</div>';
      return;
    }
    box.innerHTML = items.slice(0, 4).map(it => {
      const initials = (it.sender || 'S').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
      return `
        <div class="os-msg-row">
          <div class="os-avatar">${escapeHtml(initials)}</div>
          <div style="flex:1; min-width:0;">
            <div style="font-size:0.8rem; font-weight:700; color:#f1f5f9; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(it.sender)}</div>
            <div style="font-size:0.7rem; color:#94a3b8; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(it.text)}</div>
          </div>
          <span style="color:#64748b; font-size:0.9rem;">›</span>
        </div>
      `;
    }).join('');
  } catch (e) {
    box.innerHTML = '<div style="color:#94a3b8; font-size:0.78rem; padding:8px;">Unable to load recent alerts.</div>';
  }
}

async function loadDosOverview() {
  initBentoDragDrop();
  const res = await apiFetch('/api/school/dos/overview');
  if (res.ok) {
    const d = await res.json();
    const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    const attRate = Math.max(0, Math.min(100, Number(d.attendance_rate || 0)));

    animateOdometer('dos-kpi-students', d.total_students ?? 0);
    animateOdometer('dos-kpi-teachers', d.total_teachers ?? 0);
    animateOdometer('dos-kpi-att', `${attRate}%`);
    animateOdometer('dos-kpi-perf', `${d.average_performance ?? 0}%`);
    animateOdometer('dos-kpi-blocked', d.blocked_buddy_punches ?? 0);
    setText('os-mix-att-pct', `${attRate}%`);
    setText('os-mix-teachers', d.total_teachers ?? 0);
    animateOdometer('dos-kpi-collected', typeof fmtMoney === 'function' ? fmtMoney(d.total_fees_collected || 0) : (d.total_fees_collected || 0));

    const mixArc = document.getElementById('os-mix-arc');
    if (mixArc) mixArc.style.strokeDashoffset = (238 - (238 * attRate / 100)).toFixed(1);
    const attArc = document.getElementById('os-att-gauge-arc');
    if (attArc) attArc.style.strokeDashoffset = (126 - (126 * attRate / 100)).toFixed(1);
  }
  loadSchoolLevels();
  loadOsRecentMessages();
  loadDirectoryForFan(document.getElementById('os-global-search')?.value || '');
  const dateEl = document.getElementById('dos-graph-date');
  const dateVal = dateEl ? dateEl.value : '';
  loadAttendanceGraph('dos-class-graph', dateVal);
}

async function loadSchoolLevels() {
  try {
    const res = await apiFetch('/api/school/levels');
    if (!res.ok) return;
    const data = await res.json();
    const active = data.active_levels || [];
    const shown = active.length > 0 ? active : (data.all_levels || ['Nursery', 'Primary', 'Secondary O-Level', 'Secondary A-Level', 'University']);
    document.querySelectorAll('input[name="dos_school_level"]').forEach(cb => {
      // If no levels set yet, show all checked; otherwise only active levels checked
      cb.checked = active.length === 0 ? true : active.includes(cb.value);
    });
    const pillsBox = document.getElementById('os-active-levels-pills');
    if (pillsBox) {
      pillsBox.innerHTML = shown.map(lvl => `<span style="padding:5px 10px; border-radius:9px; background:rgba(56,189,248,0.18); border:1px solid rgba(56,189,248,0.38); color:#bae6fd; font-size:0.7rem; font-weight:700;">${escapeHtml(lvl)}</span>`).join('');
    }
  } catch (e) {}
}

async function saveSchoolLevels() {
  const levels = Array.from(document.querySelectorAll('input[name="dos_school_level"]:checked')).map(cb => cb.value);
  if (levels.length === 0) return alert('Select at least one education level for this school.');
  const res = await apiFetch('/api/school/levels', {
    method: 'POST',
    body: JSON.stringify({ levels })
  });
  if (!res.ok) {
    const d = await res.json();
    return alert(d.error || 'Failed to update levels');
  }
  await loadClassesAndSubjects();
  await loadSchoolLevels();
  const dateVal = document.getElementById('dos-graph-date').value;
  loadAttendanceGraph('dos-class-graph', dateVal);
  alert(`School levels saved! Only classes for [${levels.join(', ')}] will now be shown.`);
}

async function loadAttendanceGraph(containerId, dateVal) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const dateParam = dateVal ? `?date=${encodeURIComponent(dateVal)}` : '';
  const res = await apiFetch(`/api/school/attendance/class-comparison${dateParam}`);
  if (!res.ok) return;
  const data = await res.json();
  const classes = data.classes || [];
  const isOsBars = container.classList.contains('os-bar-wrap');

  if (containerId === 'dos-class-graph') {
    const pinsBox = document.getElementById('os-campus-pins');
    if (pinsBox) {
      if (classes.length === 0) {
        pinsBox.innerHTML = '<div class="os-pin-chip"><span class="os-pin-dot"></span><span>No classes active</span></div>';
      } else {
        const pinAccents = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#14b8a6', '#ec4899'];
        pinsBox.innerHTML = classes.map((c, idx) => {
          const isAlert = c.attendance_pct < 50;
          const borderAccent = isAlert ? '#f43f5e' : pinAccents[idx % pinAccents.length];
          return `
            <button type="button" class="os-pin-chip" style="border-left:3px solid ${borderAccent};" onclick='openClassTable({ id: ${JSON.stringify(c.class_id)}, name: ${JSON.stringify(c.class_name)} })' title="${escapeHtml(c.class_name)}: ${c.present_count}/${c.total_students} present">
              <span class="os-pin-dot${isAlert ? ' warn' : ''}" style="${!isAlert ? `background:${borderAccent};` : ''}"></span>
              <span>${escapeHtml(c.class_name)}</span>
              <span style="color:#93c5fd;">${c.attendance_pct}%</span>
              <span style="color:#94a3b8; font-weight:600;">(${c.total_students})</span>
            </button>
          `;
        }).join('');
      }
    }
  }

  if (classes.length === 0) {
    container.innerHTML = '<div style="color:#94a3b8; font-weight:700;">No classes configured.</div>';
    return;
  }

  if (isOsBars) {
    const maxPct = Math.max(...classes.map(c => Number(c.attendance_pct || 0)), 1);
    container.innerHTML = classes.map((c, idx) => {
      const pct = Math.max(8, Math.min(100, Number(c.attendance_pct || 0)));
      const isPeak = Number(c.attendance_pct || 0) === maxPct;
      const label = (c.class_name || '').length > 7 ? c.class_name.slice(0, 7) : c.class_name;
      return `
        <div class="os-bar-col ${isPeak ? 'is-tapped' : ''}" data-bar-idx="${idx}" title="${escapeHtml(c.class_name)}: ${c.present_count}/${c.total_students} (${c.attendance_pct}%) | QR: ${c.qr_scans}, FP: ${c.fingerprint_scans}">
          <div style="font-size:10px; color:var(--text-main); font-weight:800;">${c.attendance_pct}%</div>
          <div class="os-bar-track">
            <div class="os-bar-fill" style="height:${pct}%;"></div>
          </div>
          <div style="font-size:10px; color:var(--text-muted); font-weight:800; white-space:nowrap;">${escapeHtml(label)}</div>
        </div>
      `;
    }).join('');
    container.querySelectorAll('.os-bar-col').forEach(col => {
      col.addEventListener('click', () => {
        container.querySelectorAll('.os-bar-col').forEach(b => b.classList.remove('is-tapped'));
        col.classList.add('is-tapped');
        const idx = parseInt(col.getAttribute('data-bar-idx'), 10);
        const c = classes[idx];
        const tip = document.getElementById('dos-bar-tooltip');
        if (tip && c) tip.textContent = `${c.class_name}: ${c.present_count}/${c.total_students} present (${c.attendance_pct}%) · QR ${c.qr_scans} · FP ${c.fingerprint_scans}`;
      });
    });
    return;
  }

  container.innerHTML = classes.map((c, idx) => {
    const h = Math.max(12, Math.round((c.attendance_pct / 100) * 145));
    return `
      <div class="bar-col ${idx === 0 ? 'is-tapped' : ''}" onclick="this.parentElement.querySelectorAll('.bar-col').forEach(x=>x.classList.remove('is-tapped')); this.classList.add('is-tapped');" title="${escapeHtml(c.class_name)}: ${c.present_count}/${c.total_students} (${c.attendance_pct}%) | QR: ${c.qr_scans}, FP: ${c.fingerprint_scans}">
        <div class="bar-pct-label">${c.attendance_pct}%</div>
        <div class="bar-fill" style="height:${h}px;"></div>
        <div class="bar-class-label">${escapeHtml(c.class_name)}</div>
        <div class="bar-sub-label">${c.present_count}/${c.total_students} (QR:${c.qr_scans} FP:${c.fingerprint_scans})</div>
      </div>
    `;
  }).join('');
}

async function loadDosTeachersAndTimetable() {
  const [uRes, tRes, aRes] = await Promise.all([
    apiFetch('/api/school/users'),
    apiFetch('/api/school/timetable'),
    apiFetch('/api/school/teacher-assignments')
  ]);
  const users = uRes.ok ? await uRes.json() : [];
  const tt = tRes.ok ? await tRes.json() : [];
  const assigns = aRes.ok ? await aRes.json() : [];

  const teachers = users.filter(u => u.role === 'Teacher');
  const ttSel = document.getElementById('dos-tt-teacher');
  if (ttSel) {
    ttSel.innerHTML = `<option value="">-- Select Teacher --</option>` + teachers.map(t => `<option value="${t.id}">${escapeHtml(t.first_name)} ${escapeHtml(t.last_name)} (${escapeHtml(t.username)})</option>`).join('');
  }

  const tBody = document.getElementById('dos-teachers-tbody');
  tBody.innerHTML = users.filter(u => ['Teacher', 'Finance', 'Security', 'DOS'].includes(u.role)).map(u => {
    const myA = assigns.filter(a => a.teacher_id === u.id).map(a => `${a.class_name} - ${a.subject_name}`).join(', ');
    const isHSec = u.is_head_of_security === 1 || u.role === 'Security';
    return `
      <tr>
        <td><code>${escapeHtml(u.username)}</code></td>
        <td>${escapeHtml(u.first_name)} ${escapeHtml(u.last_name)} <span class="badge-pill badge-info">${escapeHtml(u.role)}</span></td>
        <td>${escapeHtml(u.phone || '-')}</td>
        <td>${escapeHtml(u.email || '-')}</td>
        <td>${escapeHtml(myA || '-')}</td>
        <td>
          ${u.role === 'Teacher'
            ? `<button class="btn-sm ${isHSec ? 'btn-emerald' : 'btn-amber'}" onclick="toggleTeacherSecurityRole(${u.id}, ${isHSec ? 0 : 1})">${isHSec ? 'Head of Security (Active)' : 'Appoint Security Head'}</button>`
            : `<span class="badge-pill ${isHSec ? 'badge-good' : 'badge-info'}">${isHSec ? 'Security Enabled' : '-'}</span>`
          }
        </td>
        <td>
          <button class="btn-dark btn-sm" onclick="adminPromptStaffPassword(${u.id}, '${escapeHtml(u.username)}')">Set Password</button>
        </td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="7">No teachers/staff added yet.</td></tr>';

  loadDosTrips();

  const ttBody = document.getElementById('dos-timetable-tbody');
  ttBody.innerHTML = tt.map(r => `
    <tr>
      <td><strong>${escapeHtml(r.day_of_week)}</strong></td>
      <td>${escapeHtml(r.start_time)} - ${escapeHtml(r.end_time)}</td>
      <td>${escapeHtml(r.class_name)}</td>
      <td>${escapeHtml(r.subject_name)}</td>
      <td>${escapeHtml((r.teacher_first || '') + ' ' + (r.teacher_last || ''))}</td>
      <td>${escapeHtml(r.room || '-')}</td>
      <td><button class="btn-danger btn-sm" onclick="dosDeleteTimetable(${r.id}, this.closest('tr'))">Delete</button></td>
    </tr>
  `).join('') || '<tr><td colspan="7">No timetable slots configured yet.</td></tr>';
}

async function toggleTeacherSecurityRole(userId, nextVal) {
  const res = await apiFetch(`/api/dos/teachers/${userId}/security-role`, {
    method: 'PATCH',
    body: JSON.stringify({ is_head_of_security: nextVal === 1 })
  });
  if (res.ok) loadDosTeachersAndTimetable();
}

async function dosAddTermTrip() {
  const title = document.getElementById('trip-title').value.trim();
  const destination = document.getElementById('trip-dest').value.trim();
  const trip_date = document.getElementById('trip-date').value;
  const fee_amount = document.getElementById('trip-fee').value || 0;
  const class_name = document.getElementById('trip-class').value || 'ALL';
  if (!title) return alert('Trip title required.');
  const res = await apiFetch('/api/school/trips', {
    method: 'POST',
    body: JSON.stringify({ title, destination, trip_date, fee_amount, class_name })
  });
  if (!res.ok) return alert('Failed to save term trip.');
  document.getElementById('trip-title').value = '';
  document.getElementById('trip-dest').value = '';
  document.getElementById('trip-fee').value = '';
  loadDosTrips();
}

async function loadDosTrips() {
  const box = document.getElementById('dos-trips-list');
  if (!box) return;
  const res = await apiFetch('/api/school/trips');
  const rows = res.ok ? await res.json() : [];
  box.innerHTML = rows.map(t => `
    <div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:10px; padding:8px 12px; font-size:12px; display:flex; align-items:center; gap:10px;">
      <span><strong>${escapeHtml(t.title)}</strong> (${escapeHtml(t.destination || 'Trip')}) · ${escapeHtml(t.trip_date || '')} · Fee: <strong>${fmtMoney(t.fee_amount)}</strong> · ${escapeHtml(t.class_name || 'ALL')}</span>
      <button class="btn-danger btn-sm" onclick="collapseAndDelete(this.closest('div'), () => apiFetch('/api/school/trips/${t.id}', {method:'DELETE'}).then(loadDosTrips))">Del</button>
    </div>
  `).join('') || '<div style="font-size:12px; color:#64748b;">No term trips posted yet.</div>';
}

async function dosAddTeacher() {
  const first_name = document.getElementById('dos-t-first').value.trim();
  const last_name = document.getElementById('dos-t-last').value.trim();
  const email = document.getElementById('dos-t-email').value.trim();
  const phone = document.getElementById('dos-t-phone').value.trim();
  const role = document.getElementById('dos-t-role').value;
  const is_head_of_security = Boolean(document.getElementById('dos-t-head-security')?.checked);
  const password = document.getElementById('dos-t-pass').value;
  if (!first_name || !last_name || !password) return alert('First name, last name, and password required.');

  const res = await apiFetch('/api/dos/teachers', {
    method: 'POST',
    body: JSON.stringify({ first_name, last_name, email, phone, role, is_head_of_security, password })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Error creating user.');
  alert(`Created ${data.role}${data.is_head_of_security ? ' + Head of Security' : ''}: Username = ${data.username}`);
  document.getElementById('dos-t-first').value = '';
  document.getElementById('dos-t-last').value = '';
  document.getElementById('dos-t-pass').value = '';
  if (document.getElementById('dos-t-head-security')) document.getElementById('dos-t-head-security').checked = false;
  loadDosTeachersAndTimetable();
}

async function dosCreateTimetableSlot() {
  const teacher_id = document.getElementById('dos-tt-teacher').value;
  const class_id = document.getElementById('dos-tt-class').value;
  const subject_id = document.getElementById('dos-tt-subject').value;
  const day_of_week = document.getElementById('dos-tt-day').value;
  const start_time = document.getElementById('dos-tt-start').value;
  const end_time = document.getElementById('dos-tt-end').value;
  const room = document.getElementById('dos-tt-room').value.trim();
  if (!teacher_id || !class_id || !subject_id) return alert('Select teacher, class, and subject.');

  const res = await apiFetch('/api/school/timetable', {
    method: 'POST',
    body: JSON.stringify({ teacher_id, class_id, subject_id, day_of_week, start_time, end_time, room })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Error adding timetable slot.');
  loadDosTeachersAndTimetable();
}

async function dosDeleteTimetable(id, rowEl) {
  await collapseAndDelete(rowEl, async () => {
    await apiFetch(`/api/school/timetable/${id}`, { method: 'DELETE' });
    loadDosTeachersAndTimetable();
    pushToastStack('Timetable Updated', 'Slot removed from master schedule.');
  });
}

async function dosLoadPerformanceAndNotes() {
  dosLoadReports();
  loadMarksDeadline();
  const [mRes, missRes, nRes] = await Promise.all([
    apiFetch('/api/school/marks'),
    apiFetch('/api/school/class-attendance/missing'),
    apiFetch('/api/school/notes')
  ]);
  const marks = mRes.ok ? await mRes.json() : [];
  const missing = missRes.ok ? await missRes.json() : [];
  const notes = nRes.ok ? await nRes.json() : [];

  document.getElementById('dos-marks-tbody').innerHTML = marks.slice(0, 50).map(m => `
    <tr>
      <td>${escapeHtml((m.first_name || '') + ' ' + (m.last_name || ''))}</td>
      <td>${escapeHtml(m.student_grade || '-')}</td>
      <td>${escapeHtml(m.subject_name || '-')}</td>
      <td>${escapeHtml(m.term)} ${escapeHtml(m.year)}</td>
      <td><strong>${m.score}</strong></td>
      <td><span class="badge-pill badge-info">${escapeHtml(m.grade)}</span></td>
    </tr>
  `).join('') || '<tr><td colspan="6">No marks recorded yet.</td></tr>';

  const box = document.getElementById('dos-missing-notes-box');
  let html = '<div style="font-weight:800; color:#b91c1c;">Absent From Class Today:</div>';
  html += missing.length === 0 ? '<div style="color:#64748b;">No absent roll calls logged today.</div>' :
    missing.slice(0, 8).map(m => `<div>• <strong>${escapeHtml(m.first_name)} ${escapeHtml(m.last_name)}</strong> (${escapeHtml(m.class_name)} - ${escapeHtml(m.subject_name)})</div>`).join('');
  html += '<div style="font-weight:800; color:#0369a1; margin-top:8px;">Recent Teacher Notes:</div>';
  html += notes.length === 0 ? '<div style="color:#64748b;">No notes.</div>' :
    notes.slice(0, 6).map(n => `<div>• <strong>${escapeHtml(n.first_name)} ${escapeHtml(n.last_name)}:</strong> ${escapeHtml(n.note_text)}</div>`).join('');
  box.innerHTML = html;
}

async function dosGenerateReports() {
  const term = document.getElementById('dos-rep-term').value;
  const year = document.getElementById('dos-rep-year').value;
  const res = await apiFetch('/api/school/reports/generate', { method: 'POST', body: JSON.stringify({ term, year }) });
  const data = await res.json();
  alert(data.message || 'Reports generated');
  dosLoadReports();
}

async function dosLoadReports() {
  const term = document.getElementById('dos-rep-term').value;
  const year = document.getElementById('dos-rep-year').value;
  const res = await apiFetch(`/api/school/reports?term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
  const rows = res.ok ? await res.json() : [];
  document.getElementById('dos-reports-tbody').innerHTML = rows.map(r => `
    <tr>
      <td>#${r.position}</td>
      <td>${escapeHtml((r.first_name || '') + ' ' + (r.last_name || ''))}</td>
      <td>${Math.round(r.total_score || 0)}</td>
      <td>${Math.round((r.average_score || 0) * 10) / 10}%</td>
      <td>${r.signed_by_dos ? '<span class="badge-pill badge-good">Signed</span>' : `<button class="btn-primary btn-sm" onclick="dosSignReport(${r.id})">Sign</button>`}</td>
      <td><button class="btn-emerald btn-sm" onclick="openStudentReportCardModal(${r.student_id}, '${escapeHtml(term)}', '${escapeHtml(year)}')">Report PDF</button></td>
    </tr>
  `).join('') || '<tr><td colspan="6">No reports generated yet for this term.</td></tr>';
}

let activeReportCardData = null;

function closeStudentReportModal() {
  const m = document.getElementById('student-report-modal');
  if (m) m.style.display = 'none';
}

async function openStudentReportCardModal(studentId, termOverride, yearOverride) {
  const term = termOverride || document.getElementById('dos-rep-term')?.value || 'Term 1';
  const year = yearOverride || document.getElementById('dos-rep-year')?.value || String(new Date().getFullYear());
  const res = await apiFetch(`/api/school/reports/card?student_id=${encodeURIComponent(studentId)}&term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return alert(err.error || 'Could not load student report card.');
  }
  const d = await res.json();
  activeReportCardData = d;
  const st = d.student || {};
  const sc = d.school || {};

  const body = document.getElementById('student-report-modal-body');
  if (!body) return;
  body.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap;">
      <div style="display:flex; align-items:center; gap:12px;">
        ${sc.school_badge ? `<img src="${escapeHtml(sc.school_badge)}" alt="Badge" style="width:54px; height:54px; border-radius:12px; object-fit:cover; border:1px solid var(--border-soft);">` : `<div style="width:54px; height:54px; border-radius:12px; background:#141519; color:#fff; font-weight:900; font-size:20px; display:flex; align-items:center; justify-content:center;">${escapeHtml((sc.school_name || 'S')[0])}</div>`}
        <div>
          <div style="font-size:18px; font-weight:900;">${escapeHtml(sc.school_name || 'School OS')}</div>
          <div style="font-size:12px; color:var(--text-muted); font-weight:700;">Student Term Report Card · ${escapeHtml(d.term)} ${escapeHtml(d.year)}</div>
        </div>
      </div>
      <div style="display:flex; align-items:center; gap:10px;">
        ${st.photo_url ? `<img src="${escapeHtml(st.photo_url)}" alt="Student" style="width:54px; height:54px; border-radius:12px; object-fit:cover; border:2px solid var(--accent-orange);">` : ''}
        <button class="btn-dark btn-sm" onclick="closeStudentReportModal()">Close</button>
      </div>
    </div>

    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:8px; background:var(--surface-inset); border-radius:12px; padding:12px; margin-bottom:14px; font-size:12px;">
      <div><strong>Student:</strong> ${escapeHtml(st.full_name || '-')}</div>
      <div><strong>Class:</strong> ${escapeHtml(st.class_name || '-')}</div>
      <div><strong>LIN / ID:</strong> ${escapeHtml(st.lin || st.student_id || '-')}</div>
      <div><strong>Total:</strong> ${d.total_score}</div>
      <div><strong>Average:</strong> ${d.average_score}%</div>
      <div><strong>Position:</strong> ${d.position ? '#' + d.position : '-'}</div>
    </div>

    <div class="table-container" style="margin-bottom:14px;">
      <table class="student-table">
        <thead>
          <tr>
            <th>SUBJECT</th>
            <th>MAX MARK</th>
            <th>GRADE</th>
            <th>SUBJECT TEACHER</th>
            <th>COMMENT</th>
          </tr>
        </thead>
        <tbody>
          ${(d.subjects || []).map(s => `
            <tr>
              <td style="text-align:left;"><strong>${escapeHtml(s.subject_name)}</strong>${s.is_core ? ' <span class="badge-pill badge-warn">CORE</span>' : ''}</td>
              <td><strong>${s.score !== null && s.score !== undefined ? s.score : '-'}</strong></td>
              <td><span class="badge-pill badge-info">${escapeHtml(s.grade || '-')}</span></td>
              <td>${escapeHtml(s.teacher_name || '-')}</td>
              <td style="text-align:left; font-size:12px;">${escapeHtml(s.teacher_comment || '')}</td>
            </tr>
          `).join('') || '<tr><td colspan="5">No subjects assigned or marks submitted yet.</td></tr>'}
        </tbody>
      </table>
    </div>

    <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:14px;">
      <div>
        <label style="font-size:11px; font-weight:800; text-transform:uppercase; color:var(--text-muted);">Class Teacher Comment</label>
        <textarea id="rep-class-teacher-comment" class="field-input" style="height:64px; padding:8px; margin-top:4px;">${escapeHtml(d.class_teacher_comment || '')}</textarea>
      </div>
      <div>
        <label style="font-size:11px; font-weight:800; text-transform:uppercase; color:var(--text-muted);">Headteacher (HM) Comment</label>
        <textarea id="rep-hm-comment" class="field-input" style="height:64px; padding:8px; margin-top:4px;">${escapeHtml(d.hm_comment || '')}</textarea>
      </div>
    </div>

    <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:flex-end;">
      <button class="btn-amber" onclick="copyShareLink(buildReportCardShareUrl(${st.id}, '${escapeHtml(d.term)}', '${escapeHtml(d.year)}'), this)">Copy Shareable Link (View Only)</button>
      <button class="btn-emerald" onclick="downloadStudentReportPdf()">Download PDF Report Card</button>
    </div>
  `;
  document.getElementById('student-report-modal').style.display = 'flex';
}

async function fetchImageAsDataUrl(url) {
  if (!url) return null;
  if (String(url).startsWith('data:image/')) return url;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch (e) {
    return null;
  }
}

async function loadMarksDeadline() {
  const statusEl = document.getElementById('dos-deadline-status');
  const inp = document.getElementById('dos-marks-deadline');
  if (!statusEl) return;
  try {
    const res = await apiFetch('/api/school/marks-deadline');
    if (!res.ok) return;
    const d = await res.json();
    if (inp && d.deadline) inp.value = String(d.deadline).slice(0, 16);
    if (!d.deadline) {
      statusEl.textContent = 'No deadline set — Teachers can submit and edit marks.';
      statusEl.style.color = '#059669';
    } else if (d.locked) {
      statusEl.textContent = `LOCKED (Deadline passed: ${d.deadline.replace('T', ' ')}) — Only DOS / Admin can edit marks.`;
      statusEl.style.color = '#e11d48';
    } else {
      statusEl.textContent = `OPEN until ${d.deadline.replace('T', ' ')}`;
      statusEl.style.color = '#d97706';
    }
  } catch (e) {}
}

async function saveMarksDeadline() {
  const val = (document.getElementById('dos-marks-deadline')?.value || '').trim();
  if (!val) return alert('Pick a deadline date and time first.');
  const res = await apiFetch('/api/school/marks-deadline', {
    method: 'POST',
    body: JSON.stringify({ deadline: val })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not save deadline.');
  pushToastStack('Deadline Saved', `Marks submission deadline set to ${val.replace('T', ' ')}.`);
  loadMarksDeadline();
}

async function clearMarksDeadline() {
  const res = await apiFetch('/api/school/marks-deadline', {
    method: 'POST',
    body: JSON.stringify({ deadline: '' })
  });
  if (res.ok) {
    const inp = document.getElementById('dos-marks-deadline');
    if (inp) inp.value = '';
    pushToastStack('Deadline Cleared', 'Teachers can submit marks again.');
    loadMarksDeadline();
  }
}

function buildReportCardShareUrl(studentId, term, year) {
  return `${getAppOrigin()}/share.html?report_student=${encodeURIComponent(studentId)}&term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}&tenant=${encodeURIComponent(schoolTenantPrefix)}`;
}

async function downloadStudentReportPdf() {
  const d = activeReportCardData;
  if (!d) return alert('Open a student report card first.');
  if (!window.jspdf || !window.jspdf.jsPDF) {
    return alert('PDF library not loaded yet. Please refresh the page.');
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const sc = d.school || {};
  const st = d.student || {};

  // Top-left: School Badge
  const badgeData = await fetchImageAsDataUrl(sc.school_badge);
  if (badgeData) {
    try { doc.addImage(badgeData, 14, 10, 24, 24); } catch (e) {}
  }

  // Top-right: Student Photo
  const photoData = await fetchImageAsDataUrl(st.photo_url);
  if (photoData) {
    try { doc.addImage(photoData, 172, 10, 24, 24); } catch (e) {}
  }

  // Center Header: School Name & Title
  doc.setFontSize(16);
  doc.setFont(undefined, 'bold');
  doc.text(String(sc.school_name || 'SCHOOL MANAGEMENT SYSTEM').toUpperCase(), 105, 18, { align: 'center' });
  doc.setFontSize(11);
  doc.setFont(undefined, 'normal');
  doc.text(`ACADEMIC REPORT CARD · ${d.term} ${d.year}`, 105, 26, { align: 'center' });

  doc.setDrawColor(24, 24, 27);
  doc.setLineWidth(0.5);
  doc.line(14, 38, 196, 38);

  // Student Details Block
  doc.setFontSize(10);
  doc.setFont(undefined, 'bold');
  doc.text(`Student Name: ${st.full_name || '-'}`, 14, 46);
  doc.text(`Class: ${st.class_name || '-'}`, 115, 46);
  doc.setFont(undefined, 'normal');
  doc.text(`Student ID / LIN: ${st.lin || st.student_id || '-'}`, 14, 52);
  doc.text(`Gender: ${st.gender || '-'}`, 115, 52);
  doc.text(`Subjects Taken: ${d.submitted_count}/${d.subjects_count}`, 14, 58);
  doc.text(`Position: ${d.position ? '#' + d.position : '-'}`, 115, 58);

  const tableRows = (d.subjects || []).map(s => [
    s.subject_name + (s.is_core ? ' (Core)' : ''),
    s.score !== null && s.score !== undefined ? String(s.score) : '-',
    s.grade || '-',
    s.teacher_name || '-',
    s.teacher_comment || ''
  ]);

  if (typeof doc.autoTable === 'function') {
    doc.autoTable({
      startY: 64,
      head: [['Subject', 'Max Mark', 'Grade', 'Subject Teacher', 'Comment']],
      body: tableRows,
      styles: { fontSize: 9, cellPadding: 3 },
      headStyles: { fillColor: [20, 21, 25], textColor: [255, 255, 255] },
      columnStyles: {
        0: { cellWidth: 46 },
        1: { halign: 'center', cellWidth: 20 },
        2: { halign: 'center', cellWidth: 16 },
        3: { cellWidth: 36 },
        4: { cellWidth: 64 }
      }
    });
  }

  let y = (doc.lastAutoTable ? doc.lastAutoTable.finalY : 130) + 10;
  doc.setFontSize(11);
  doc.setFont(undefined, 'bold');
  doc.text(`Total Marks: ${d.total_score}`, 14, y);
  doc.text(`Average Mark: ${d.average_score}%`, 90, y);

  y += 12;
  const ctComment = document.getElementById('rep-class-teacher-comment')?.value || d.class_teacher_comment || '';
  const hmComment = document.getElementById('rep-hm-comment')?.value || d.hm_comment || '';

  doc.setFontSize(10);
  doc.setFont(undefined, 'bold');
  doc.text('Class Teacher Comment:', 14, y);
  doc.setFont(undefined, 'normal');
  const ctLines = doc.splitTextToSize(ctComment, 180);
  doc.text(ctLines, 14, y + 6);
  y += 8 + ctLines.length * 5;

  doc.setFont(undefined, 'bold');
  doc.text('Headteacher (HM) Comment:', 14, y + 4);
  doc.setFont(undefined, 'normal');
  const hmLines = doc.splitTextToSize(hmComment, 180);
  doc.text(hmLines, 14, y + 10);

  const safeName = String(st.full_name || 'Student').replace(/[^a-zA-Z0-9_-]+/g, '_');
  doc.save(`${safeName}_${d.term}_${d.year}_Report.pdf`.replace(/\s+/g, '_'));
}

async function dosSignReport(id) {
  await apiFetch('/api/school/reports/sign', { method: 'POST', body: JSON.stringify({ report_id: id, dos_id: USER_ID || 1 }) });
  dosLoadReports();
}

async function dosPostNotice() {
  const title = document.getElementById('dos-notice-title').value.trim();
  const body = document.getElementById('dos-notice-body').value.trim();
  if (!title || !body) return alert('Title and body required.');
  const res = await apiFetch('/api/school/notices', { method: 'POST', body: JSON.stringify({ title, body }) });
  if (res.ok) {
    pushToastStack(title, body);
    document.getElementById('dos-notice-title').value = '';
    document.getElementById('dos-notice-body').value = '';
  }
}

async function dosSendBotMessage() {
  const to = document.getElementById('dos-bot-to')?.value.trim();
  const message = document.getElementById('dos-bot-msg')?.value.trim();
  if (!to || !message) return alert('Recipient and message are required.');
  const res = await apiFetch('/api/school/bot/send', {
    method: 'POST',
    body: JSON.stringify({ to, message, category: 'DOS_DISPATCH' })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Bot dispatch failed.');
  document.getElementById('dos-bot-msg').value = '';
  loadBotLogs();
  alert(`Message dispatched via Bot to ${data.to || to} (${data.status || 'LOGGED'}).`);
}

async function loadBotLogs() {
  const tbody = document.getElementById('dos-bot-logs-tbody');
  if (!tbody) return;
  const res = await apiFetch('/api/school/bot/logs');
  const rows = res.ok ? await res.json() : [];
  tbody.innerHTML = rows.map(r => `
    <tr>
      <td>${escapeHtml(String(r.created_at || '').slice(0, 16).replace('T', ' '))}</td>
      <td><strong>${escapeHtml(r.recipient)}</strong></td>
      <td><span class="badge-pill badge-info">${escapeHtml(r.category)}</span></td>
      <td>${escapeHtml(r.provider)}</td>
      <td><span class="badge-pill ${r.status === 'FAILED' ? 'badge-bad' : 'badge-good'}">${escapeHtml(r.status)}</span></td>
      <td style="text-align:left;">${escapeHtml(r.message)}</td>
    </tr>
  `).join('') || '<tr><td colspan="6">No Bot OTPs or messages logged yet.</td></tr>';
}

// ============================================================================
// TEACHER PORTAL (TIMETABLE, NEXT CLASS, EXACT CLASS ROLL CALL & PHONE NOTES)
// ============================================================================
async function loadTeacherTimetable() {
  const tbody = document.getElementById('teacher-timetable-tbody');
  const nextCard = document.getElementById('teacher-next-class-card');
  if (tbody) tbody.innerHTML = '<tr><td colspan="7">Loading your timetable...</td></tr>';

  const res = await apiFetch('/api/school/teacher/schedule');
  const data = res.ok ? await res.json() : { slots: [], current_slot: null, next_slot: null };
  const slots = data.slots || [];
  const activeOrNext = data.current_slot || data.next_slot;

  if (nextCard) {
    if (data.current_slot) {
      const s = data.current_slot;
      nextCard.innerHTML = `
        <div>
          <span class="badge-pill badge-good" style="margin-bottom:8px;">LIVE CLASS IN PROGRESS NOW</span>
          <h2 style="font-size:clamp(18px, 2.2vw, 24px); font-weight:900;">${escapeHtml(s.class_name)} — ${escapeHtml(s.subject_name)}</h2>
          <p style="font-size:13px; color:#cbd5e1; margin-top:4px;">${escapeHtml(s.day_of_week)} · ${escapeHtml(s.start_time)} – ${escapeHtml(s.end_time)} · Room: ${escapeHtml(s.room || 'Main Block')}</p>
        </div>
        <button class="btn-emerald" style="padding:12px 24px; font-size:14px;" onclick='startTeacherClass(${s.class_id}, ${s.subject_id}, ${JSON.stringify(s.class_name)}, ${JSON.stringify(s.subject_name)})'>
          Start Class &amp; Open Roll Call
        </button>
      `;
    } else if (data.next_slot) {
      const s = data.next_slot;
      nextCard.innerHTML = `
        <div>
          <span class="badge-pill badge-warn" style="margin-bottom:8px;">NEXT CLASS · ${escapeHtml(s.starts_in_label || 'UPCOMING')}</span>
          <h2 style="font-size:clamp(18px, 2.2vw, 24px); font-weight:900;">${escapeHtml(s.class_name)} — ${escapeHtml(s.subject_name)}</h2>
          <p style="font-size:13px; color:#cbd5e1; margin-top:4px;">${escapeHtml(s.day_of_week)} · ${escapeHtml(s.start_time)} – ${escapeHtml(s.end_time)} · Room: ${escapeHtml(s.room || 'Main Block')}</p>
        </div>
        <button class="btn-primary" style="padding:12px 24px; font-size:14px;" onclick='startTeacherClass(${s.class_id}, ${s.subject_id}, ${JSON.stringify(s.class_name)}, ${JSON.stringify(s.subject_name)})'>
          Start Next Class &amp; Roll Call
        </button>
      `;
    } else {
      nextCard.innerHTML = `
        <div>
          <span class="badge-pill badge-info" style="margin-bottom:6px;">NO CLASSES SCHEDULED</span>
          <h2 style="font-size:18px; font-weight:900;">Your personal timetable has no assigned lessons yet</h2>
          <p style="font-size:12px; color:#94a3b8; margin-top:4px;">Ask DOS to assign your classes &amp; periods on the timetable.</p>
        </div>
      `;
    }
  }

  if (slots.length === 0) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="7" style="padding:20px; color:#64748b;">No timetable slots assigned to you yet. Ask DOS to assign your classes on the timetable.</td></tr>';
    return;
  }

  tbody.innerHTML = slots.map(s => {
    const isCurrent = data.current_slot && data.current_slot.id === s.id;
    const isNext = !isCurrent && data.next_slot && data.next_slot.id === s.id;
    const statusBadge = isCurrent
      ? '<span class="badge-pill badge-good">LIVE NOW</span>'
      : isNext
        ? `<span class="badge-pill badge-warn">UP NEXT (${escapeHtml(data.next_slot.starts_in_label || '')})</span>`
        : '<span class="badge-pill badge-info">SCHEDULED</span>';

    return `
      <tr>
        <td><strong>${escapeHtml(s.day_of_week)}</strong></td>
        <td>${escapeHtml(s.start_time)} - ${escapeHtml(s.end_time)}</td>
        <td>${statusBadge}</td>
        <td><strong>${escapeHtml(s.class_name)}</strong></td>
        <td>${escapeHtml(s.subject_name)}</td>
        <td>${escapeHtml(s.room || '-')}</td>
        <td>
          <button class="${isCurrent ? 'btn-emerald' : 'btn-primary'} btn-sm" onclick='startTeacherClass(${s.class_id}, ${s.subject_id}, ${JSON.stringify(s.class_name)}, ${JSON.stringify(s.subject_name)})'>
            Start Class &amp; Roll Call
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function setRowRollStatus(btnEl, status) {
  const tr = btnEl.closest('tr[data-student-id]');
  if (!tr) return;
  tr.setAttribute('data-roll-status', status);
  tr.querySelectorAll('.rc-toggle-btn').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-val') === status);
  });
  updateRollCallSummary();
}

function updateRollCallSummary() {
  const rows = Array.from(document.querySelectorAll('#teacher-rollcall-tbody tr[data-student-id]'));
  const counts = { PRESENT: 0, ABSENT: 0, LATE: 0 };
  rows.forEach(tr => {
    const st = tr.getAttribute('data-roll-status') || 'PRESENT';
    if (counts[st] !== undefined) counts[st]++;
  });
  const el = document.getElementById('rc-summary-counters');
  if (el) {
    el.innerHTML = `<span style="color:#059669;">Present: ${counts.PRESENT}</span> · <span style="color:#e11d48;">Absent: ${counts.ABSENT}</span> · <span style="color:#d97706;">Late: ${counts.LATE}</span> (Total: ${rows.length})`;
  }
}

async function startTeacherClass(classId, subjectId, className, subjectName) {
  activeTeacherSession = { class_id: classId, subject_id: subjectId, class_name: className, subject_name: subjectName };
  const panel = document.getElementById('teacher-active-session');
  panel.style.display = 'block';
  document.getElementById('teacher-session-title').textContent = `Class Session Started: ${className} — ${subjectName}`;

  const phoneUrl = buildNotesShareUrl(classId);
  const urlInp = document.getElementById('tn-phone-link-url');
  if (urlInp) urlInp.value = phoneUrl;
  const openBtn = document.getElementById('tn-open-phone-btn');
  if (openBtn) openBtn.href = phoneUrl;
  const qrCanvas = document.getElementById('teacher-notes-qr');
  if (qrCanvas && typeof QRious !== 'undefined') {
    new QRious({ element: qrCanvas, value: phoneUrl, size: 88 });
  }
  loadActiveClassNotesAndBooks();
  loadPublishedTests(classId);

  const res = await apiFetch(`/api/school/teacher/class-students?class_id=${encodeURIComponent(classId)}${subjectId ? `&subject_id=${encodeURIComponent(subjectId)}` : ''}`);
  const tbody = document.getElementById('teacher-rollcall-tbody');
  if (!res.ok) {
    const err = await res.json();
    tbody.innerHTML = `<tr><td colspan="6" style="color:#b91c1c;">${escapeHtml(err.error)}</td></tr>`;
    return;
  }
  const data = await res.json();
  const students = data.students || [];
  if (students.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="padding:20px; color:#64748b;">No students are enrolled in ${escapeHtml(className)} yet.</td></tr>`;
    updateRollCallSummary();
    return;
  }
  tbody.innerHTML = students.map(s => `
    <tr data-student-id="${s.id}" data-roll-status="PRESENT" data-swipeable="1">
      <td><strong>${escapeHtml(s.student_id)}</strong></td>
      <td style="text-align:left;">${escapeHtml(s.first_name)} ${escapeHtml(s.last_name)}</td>
      <td>${escapeHtml(s.gender || '-')}</td>
      <td>
        <div class="rc-toggle-group">
          <button type="button" class="rc-toggle-btn active" data-val="PRESENT" onclick="setRowRollStatus(this, 'PRESENT')">Present</button>
          <button type="button" class="rc-toggle-btn" data-val="ABSENT" onclick="setRowRollStatus(this, 'ABSENT')">Absent</button>
          <button type="button" class="rc-toggle-btn" data-val="LATE" onclick="setRowRollStatus(this, 'LATE')">Late</button>
        </div>
      </td>
      <td>
        <div style="display:flex; gap:6px; justify-content:center;">
          <input type="number" class="field-input rc-mark" style="max-width:84px; height:36px;" min="0" max="100" placeholder="Score">
          <button class="btn-dark btn-sm" onclick="saveSingleStudentMark(${s.id}, this)">Save</button>
        </div>
      </td>
      <td>
        <div style="display:flex; gap:6px; justify-content:center;">
          <input type="text" class="field-input rc-comment" style="min-width:160px; height:36px;" placeholder="Comment for parent...">
          <button class="btn-primary btn-sm" onclick="saveTeacherComment(${s.id}, this)">Send</button>
        </div>
      </td>
    </tr>
  `).join('');
  tbody.querySelectorAll('tr[data-student-id]').forEach(tr => {
    const anyBtn = tr.querySelector('.rc-toggle-btn');
    attachSwipe(tr, {
      onSwipeRight: () => { if (anyBtn) setRowRollStatus(anyBtn, 'PRESENT'); pushToastStack('Roll Call', 'Swiped Present'); },
      onSwipeLeft: () => { if (anyBtn) setRowRollStatus(anyBtn, 'ABSENT'); pushToastStack('Roll Call', 'Swiped Absent'); }
    });
  });
  updateRollCallSummary();
  panel.scrollIntoView({ behavior: 'smooth' });
}

async function saveTeacherLessonNote() {
  if (!activeTeacherSession) return alert('Start a class first.');
  const title = (document.getElementById('tn-title')?.value || '').trim();
  const content = (document.getElementById('tn-content')?.value || '').trim();
  const external_url = (document.getElementById('tn-url')?.value || '').trim();
  const notify_parents = Boolean(document.getElementById('tn-notify-sms')?.checked);
  const fileEl = document.getElementById('tn-file');
  const file = fileEl && fileEl.files && fileEl.files[0];

  if (!title) return alert('Enter a Lesson Topic / Note Title.');
  let attachment_name = null, attachment_mime = null, attachment_data = null;
  if (file) {
    if (file.size > 15 * 1024 * 1024) return alert('Max file size is 15MB.');
    attachment_name = file.name;
    attachment_mime = file.type || 'application/octet-stream';
    attachment_data = await readFileAsDataUrl(file);
  }

  const res = await apiFetch('/api/school/lesson-notes', {
    method: 'POST',
    body: JSON.stringify({
      class_id: activeTeacherSession.class_id,
      subject_id: activeTeacherSession.subject_id,
      title,
      content,
      attachment_name,
      attachment_mime,
      attachment_data,
      external_url,
      notify_parents
    })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to publish lesson notes.');

  document.getElementById('tn-title').value = '';
  document.getElementById('tn-content').value = '';
  document.getElementById('tn-url').value = '';
  if (fileEl) fileEl.value = '';
  loadActiveClassNotesAndBooks();
  pushToastStack('Lesson Note Published', `${title} — ready for phone access & Bot sharing.`);
}

async function loadActiveClassNotesAndBooks() {
  const box = document.getElementById('tn-notes-books-list');
  if (!box || !activeTeacherSession) return;
  const [nRes, bRes] = await Promise.all([
    apiFetch(`/api/school/lesson-notes?class_id=${encodeURIComponent(activeTeacherSession.class_id)}`),
    apiFetch(`/api/school/library?class_name=${encodeURIComponent(activeTeacherSession.class_name)}`)
  ]);
  const notes = nRes.ok ? await nRes.json() : [];
  const books = bRes.ok ? await bRes.json() : [];

  let html = '';
  if (notes.length > 0) {
    html += `<div style="font-size:11px; font-weight:800; color:#93c5fd; text-transform:uppercase;">Published Lesson Notes</div>`;
    html += notes.map(n => {
      const link = buildNotesShareUrl(n.class_id, n.id);
      return `
        <div style="background:#1c2331; border:1px solid rgba(255,255,255,0.1); border-radius:10px; padding:9px 12px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div>
            <div style="font-weight:800; font-size:13px; color:#fff;">${escapeHtml(n.title)}</div>
            <div style="font-size:11px; color:#94a3b8;">${escapeHtml((n.content || '').slice(0, 60))}</div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn-amber btn-sm" onclick="copyShareLink(${JSON.stringify(link)}, this)">Copy Link</button>
            <a class="btn-primary btn-sm" style="text-decoration:none;" href="${escapeHtml(link)}" target="_blank" rel="noopener">Phone</a>
            <button class="btn-danger btn-sm" onclick="deleteTeacherLessonNote(${n.id}, this.closest('div').parentElement)">Del</button>
          </div>
        </div>
      `;
    }).join('');
  }
  if (books.length > 0) {
    html += `<div style="font-size:11px; font-weight:800; color:#6ee7b7; text-transform:uppercase; margin-top:4px;">Shareable Books (${escapeHtml(activeTeacherSession.class_name)})</div>`;
    html += books.map(b => {
      const link = buildBookShareUrl(b.id);
      return `
        <div style="background:#1c2331; border:1px solid rgba(255,255,255,0.1); border-radius:10px; padding:9px 12px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div>
            <div style="font-weight:800; font-size:13px; color:#fff;">${escapeHtml(b.title)}</div>
            <div style="font-size:11px; color:#94a3b8;">${escapeHtml(b.category)} · ${escapeHtml(b.subject || 'General')}</div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn-amber btn-sm" onclick="copyShareLink(${JSON.stringify(link)}, this)">Share Book Link</button>
            <a class="btn-emerald btn-sm" style="text-decoration:none;" href="${escapeHtml(link)}" target="_blank" rel="noopener">Open</a>
          </div>
        </div>
      `;
    }).join('');
  }
  if (!html) html = '<div style="color:#94a3b8; font-size:12px;">No lesson notes or books published for this class yet.</div>';
  box.innerHTML = html;
}

async function deleteTeacherLessonNote(id, cardEl) {
  if (!confirm('Delete this lesson note?')) return;
  await collapseAndDelete(cardEl, async () => {
    const res = await apiFetch(`/api/school/lesson-notes/${id}`, { method: 'DELETE' });
    if (res.ok) {
      loadActiveClassNotesAndBooks();
      pushToastStack('Note Deleted', 'Lesson note collapsed and removed.');
    }
  });
}

async function saveTeacherComment(studentId, btnEl) {
  const inputEl = btnEl.parentElement.querySelector('.rc-comment');
  const note_text = (inputEl.value || '').trim();
  if (!note_text) return alert('Write a comment first.');
  const prefix = activeTeacherSession ? `[${activeTeacherSession.class_name} - ${activeTeacherSession.subject_name}] ` : '';
  const res = await apiFetch('/api/school/notes', {
    method: 'POST',
    body: JSON.stringify({
      student_id: studentId,
      teacher_id: USER_ID || 1,
      note_text: prefix + note_text
    })
  });
  if (!res.ok) return alert('Failed to save comment.');
  inputEl.value = '';
  btnEl.textContent = 'Sent!';
  btnEl.style.background = '#10b981';
  pushToastStack('Note Sent to Parent', prefix + note_text);
}

function markAllSessionPresent() {
  document.querySelectorAll('#teacher-rollcall-tbody tr[data-student-id]').forEach(tr => {
    tr.setAttribute('data-roll-status', 'PRESENT');
    tr.querySelectorAll('.rc-toggle-btn').forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-val') === 'PRESENT');
    });
  });
  updateRollCallSummary();
}

async function submitTeacherRollCall() {
  if (!activeTeacherSession) return;
  const rows = Array.from(document.querySelectorAll('#teacher-rollcall-tbody tr[data-student-id]'));
  const attendance = rows.map(tr => ({
    student_id: parseInt(tr.getAttribute('data-student-id'), 10),
    status: tr.getAttribute('data-roll-status') || 'PRESENT'
  }));
  const res = await apiFetch('/api/school/class-attendance', {
    method: 'POST',
    body: JSON.stringify({
      class_id: activeTeacherSession.class_id,
      subject_id: activeTeacherSession.subject_id,
      teacher_id: USER_ID || 1,
      attendance
    })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save roll call');
  alert(`Roll call submitted for ${activeTeacherSession.class_name} (${data.inserted} students)!`);
}

async function saveSingleStudentMark(studentId, btnEl) {
  if (!activeTeacherSession) return;
  const scoreVal = btnEl.parentElement.querySelector('.rc-mark').value;
  if (scoreVal === '') return alert('Enter a score first');
  const termRes = await apiFetch('/api/school/active-term');
  const activeTerm = termRes.ok ? await termRes.json() : { term: 'Term 1', year: '2026' };

  const res = await apiFetch('/api/school/marks', {
    method: 'POST',
    body: JSON.stringify({
      student_id: studentId,
      subject_id: activeTeacherSession.subject_id,
      class_id: activeTeacherSession.class_id,
      teacher_id: USER_ID || 1,
      term: activeTerm.term,
      year: activeTerm.year,
      score: parseFloat(scoreVal)
    })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save mark');
  btnEl.textContent = `Saved (${data.grade})`;
  btnEl.style.background = '#16a34a';
}

// ============================================================================
// SCHOOL ATTENDANCE: QR / FINGERPRINT SCANNER + CLASS GRAPH
// ============================================================================
function setAttendanceMethod(method) {
  currentAttendanceMethod = method;
  document.getElementById('scan-mode-qr').classList.toggle('active-tab', method === 'QR');
  document.getElementById('scan-mode-fp').classList.toggle('active-tab', method === 'FINGERPRINT');
  document.getElementById('fp-pad').style.display = method === 'FINGERPRINT' ? 'block' : 'none';
}

async function triggerBiometricFingerprint() {
  const idInput = document.getElementById('att-scan-input');
  if (idInput.value.trim()) {
    return submitAttendanceScan();
  }
  // Use browser WebAuthn platform check if supported, else prompt for student FP ID
  if (window.PublicKeyCredential && window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) {
    try {
      const avail = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      if (avail) {
        // Focus input for USB fingerprint reader / ID
        idInput.placeholder = 'Sensor ready — enter or scan FP-ID / Student ID...';
        idInput.focus();
        return;
      }
    } catch (e) {}
  }
  idInput.focus();
}

function toggleGateQrCamera() {
  const box = document.getElementById('att-qr-reader');
  if (box.style.display === 'block') {
    box.style.display = 'none';
    if (gateQrInstance) { gateQrInstance.stop().catch(() => {}); gateQrInstance = null; }
    return;
  }
  box.style.display = 'block';
  if (typeof Html5Qrcode === 'undefined') return alert('QR scanner library unavailable');
  gateQrInstance = new Html5Qrcode('att-qr-reader');
  gateQrInstance.start(
    { facingMode: 'environment' },
    { fps: 10, qrbox: 220 },
    (decodedText) => {
      document.getElementById('att-scan-input').value = decodedText;
      submitAttendanceScan();
    }
  ).catch(err => alert('Camera error: ' + err));
}

async function submitAttendanceScan() {
  const identifier = document.getElementById('att-scan-input').value.trim();
  if (!identifier) return;
  const resBox = document.getElementById('att-scan-result');
  const res = await apiFetch('/api/school/attendance/scan', {
    method: 'POST',
    body: JSON.stringify({ identifier, scan_method: currentAttendanceMethod })
  });
  const data = await res.json();
  document.getElementById('att-scan-input').value = '';

  if (res.ok) {
    resBox.innerHTML = `<div class="scan-alert-ok">${escapeHtml(data.message)}</div>`;
    loadAttendanceGraph('att-class-graph');
    loadRecentGateScans();
  } else {
    resBox.innerHTML = `<div class="scan-alert-blocked">${escapeHtml(data.error)}</div>`;
  }
}

async function loadRecentGateScans() {
  const res = await apiFetch('/api/school/attendance/recent-scans');
  const rows = res.ok ? await res.json() : [];
  document.getElementById('att-recent-tbody').innerHTML = rows.map(r => `
    <tr>
      <td>${escapeHtml(String(r.scan_time || '').slice(11, 19))}</td>
      <td>${escapeHtml((r.first_name || '') + ' ' + (r.last_name || ''))} (${escapeHtml(r.student_code || '')})</td>
      <td>${escapeHtml(r.class_name || r.grade || '-')}</td>
      <td><span class="badge-pill badge-info">${escapeHtml(r.scan_method)}</span></td>
      <td><span class="badge-pill ${r.scan_type === 'IN' ? 'badge-good' : 'badge-warn'}">${escapeHtml(r.scan_type)}</span></td>
    </tr>
  `).join('') || '<tr><td colspan="5">No gate scans today yet.</td></tr>';
}

// ============================================================================
// PARENT PORTAL (UP TO 20 KIDS · FEES BALANCE · TERM TRIPS · DOWNLOAD VISITOR CARDS)
// ============================================================================
let parentChildrenData = [];
let parentSchoolMeta = { school_name: 'School OS', school_badge: '' };
let selectedParentChildId = 'ALL';

function selectParentChildFilter(id) {
  selectedParentChildId = id;
  renderParentChildrenCards();
}

function renderParentChildrenCards() {
  const switcher = document.getElementById('parent-children-switcher');
  const grid = document.getElementById('parent-children-grid');
  if (!grid) return;
  const children = parentChildrenData || [];

  if (switcher) {
    if (children.length > 1) {
      switcher.innerHTML = `<button type="button" class="pill-btn pill-cobalt ${selectedParentChildId === 'ALL' ? 'active-tab' : ''}" onclick="selectParentChildFilter('ALL')">All Children (${children.length}/20)</button>` +
        children.map(c => `<button type="button" class="pill-btn pill-emerald ${String(selectedParentChildId) === String(c.id) ? 'active-tab' : ''}" onclick="selectParentChildFilter(${c.id})">${escapeHtml(c.first_name)} (${escapeHtml(c.class_name)})</button>`).join('');
    } else {
      switcher.innerHTML = '';
    }
  }

  const shown = selectedParentChildId === 'ALL'
    ? children
    : children.filter(c => String(c.id) === String(selectedParentChildId));

  grid.innerHTML = shown.map(c => {
    const attSum = c.class_attendance_summary || { total: 0, present: 0, absent: 0, late: 0, rate_pct: 0 };
    const classAttRows = c.class_attendance || [];
    const comments = c.teacher_comments || [];
    const fees = c.fees_summary || { tuition_expected: 0, uniform_expected: 0, trips_expected: 0, total_expected: 0, total_paid: c.total_paid || 0, balance_due: 0, paid_pct: 100 };
    const trips = c.trips || [];
    const avatar = c.photo_url || c.photo_base64 || '';

    return `
      <div class="panel-card" style="display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; align-items:center; gap:12px;">
          ${avatar
            ? `<img src="${escapeHtml(avatar)}" alt="" style="width:54px; height:54px; border-radius:14px; object-fit:cover; border:2px solid #cbd5e1; flex-shrink:0;">`
            : `<div style="width:54px; height:54px; border-radius:14px; background:#2563eb; color:#fff; font-weight:900; font-size:18px; display:flex; align-items:center; justify-content:center; flex-shrink:0;">${escapeHtml((c.first_name || 'S')[0])}</div>`
          }
          <div>
            <h3 style="font-weight:900; color:var(--brand-primary); font-size:20px;">${escapeHtml(c.first_name)} ${escapeHtml(c.last_name)}</h3>
            <div style="font-size:13px; color:#475569; margin-top:2px;">
              Student No: <strong>${escapeHtml(c.student_id)}</strong> | Class: <strong>${escapeHtml(c.class_name)}</strong>
            </div>
          </div>
        </div>

        <!-- FEES BALANCE SUMMARY -->
        <div style="background:#141820; color:#f8fafc; border-radius:14px; padding:12px 14px; display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:8px;">
          <div>
            <div style="font-size:10px; color:#94a3b8; font-weight:800; text-transform:uppercase;">Total Fees (${escapeHtml(fees.term || 'Term')})</div>
            <div style="font-size:16px; font-weight:900;">${fmtMoney(fees.total_expected)}</div>
          </div>
          <div>
            <div style="font-size:10px; color:#6ee7b7; font-weight:800; text-transform:uppercase;">Paid (${fees.paid_pct}%)</div>
            <div style="font-size:16px; font-weight:900; color:#34d399;">${fmtMoney(fees.total_paid)}</div>
          </div>
          <div>
            <div style="font-size:10px; color:#fda4af; font-weight:800; text-transform:uppercase;">Fees Balance Due</div>
            <div style="font-size:16px; font-weight:900; color:${fees.balance_due > 0 ? '#fb7185' : '#34d399'};">${fmtMoney(fees.balance_due)}</div>
          </div>
        </div>

        <!-- TERM TRIPS & EXCURSIONS -->
        <div style="background:#fffbeb; border:1px solid #fde68a; border-radius:14px; padding:12px;">
          <div style="font-weight:900; font-size:12px; text-transform:uppercase; color:#b45309; margin-bottom:6px;">
            Trips in Term (${trips.length})
          </div>
          ${trips.length === 0
            ? '<div style="font-size:12px; color:#78716c;">No term trips scheduled for this class yet.</div>'
            : trips.map(t => `<div style="font-size:12px; padding:4px 0; border-bottom:1px solid #fef3c7;"><strong>${escapeHtml(t.title)}</strong> (${escapeHtml(t.destination || 'Excursion')}) · Date: <strong>${escapeHtml(t.trip_date || '-')}</strong> · Trip Fee: <strong>${fmtMoney(t.fee_amount)}</strong></div>`).join('')
          }
        </div>

        <!-- CLASS ATTENDANCE SECTION -->
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:14px; padding:12px;">
          <div style="font-weight:900; font-size:12px; text-transform:uppercase; color:#0f172a; margin-bottom:8px;">
            Class Attendance: ${attSum.rate_pct}% (Present: ${attSum.present} | Absent: ${attSum.absent} | Late: ${attSum.late})
          </div>
          ${classAttRows.length === 0
            ? '<div style="font-size:12px; color:#64748b;">No class roll-call records logged yet.</div>'
            : `<div style="display:flex; flex-direction:column; gap:6px;">
                ${classAttRows.slice(0, 10).map(a => {
                  const bClass = a.status === 'PRESENT' ? 'badge-good' : (a.status === 'LATE' ? 'badge-warn' : 'badge-bad');
                  return `<div style="display:flex; justify-content:space-between; align-items:center; font-size:12px; border-bottom:1px solid #e2e8f0; padding-bottom:4px;">
                    <span><strong>${escapeHtml(a.date)}</strong> · ${escapeHtml(a.subject_name || 'Class')} <span style="color:#64748b;">(${escapeHtml(a.teacher_name)})</span></span>
                    <span class="badge-pill ${bClass}">${escapeHtml(a.status)}</span>
                  </div>`;
                }).join('')}
              </div>`
          }
        </div>

        <!-- COMMENTS FROM TEACHERS -->
        <div style="background:#f0f9ff; border:1px solid #bae6fd; border-radius:14px; padding:12px;">
          <div style="font-weight:900; font-size:12px; text-transform:uppercase; color:#0369a1; margin-bottom:8px;">
            Comments from Teachers (${comments.length})
          </div>
          ${comments.length === 0
            ? '<div style="font-size:12px; color:#64748b;">No teacher comments posted yet.</div>'
            : `<div style="display:flex; flex-direction:column; gap:8px;">
                ${comments.map(cm => `
                  <div style="background:#ffffff; border-radius:10px; padding:8px 10px; border:1px solid #e0f2fe; font-size:12px;">
                    <div style="display:flex; justify-content:space-between; color:#0369a1; font-weight:800; margin-bottom:2px;">
                      <span>${escapeHtml(cm.teacher_name)}</span>
                      <span style="color:#64748b; font-weight:600;">${escapeHtml(String(cm.created_at || '').slice(0, 10))}</span>
                    </div>
                    <div style="color:#0f172a; font-weight:600;">${escapeHtml(cm.note_text)}</div>
                  </div>
                `).join('')}
              </div>`
          }
        </div>

        <!-- EXAM MARKS -->
        <div style="font-size:12px; color:#334155;">
          <div style="font-weight:900; font-size:11px; text-transform:uppercase; color:#64748b; margin-bottom:4px;">Recent Marks</div>
          ${(c.marks || []).slice(0, 5).map(m => `<div>• ${escapeHtml(m.subject_name)}: <strong>${m.score}% (${escapeHtml(m.grade)})</strong></div>`).join('') || '<div style="color:#64748b;">No marks posted yet.</div>'}
        </div>
      </div>
    `;
  }).join('') || '<div class="panel-card">No linked children found for this phone number.</div>';
}

async function loadParentDashboard() {
  const res = await apiFetch('/api/parent/dashboard');
  if (!res.ok) return;
  const data = await res.json();
  parentSchoolMeta = data.school || { school_name: 'School OS', school_badge: '' };
  parentChildrenData = data.children || [];
  renderParentChildrenCards();

  const sel = document.getElementById('vis-student-id');
  sel.innerHTML = parentChildrenData.map(c => `<option value="${c.id}">${escapeHtml(c.first_name)} ${escapeHtml(c.last_name)} (${escapeHtml(c.class_name)})</option>`).join('');

  const vBody = document.getElementById('parent-visitors-tbody');
  vBody.innerHTML = (data.visitor_cards || []).map(v => {
    const safeV = JSON.stringify(v).replace(/"/g, '&quot;');
    return `
      <tr>
        <td><code>${escapeHtml(v.card_code)}</code></td>
        <td>${escapeHtml(v.visitor_name)}</td>
        <td><strong>${escapeHtml(v.student_name || ('#' + v.student_id))}</strong></td>
        <td>${escapeHtml(v.valid_date)}</td>
        <td><span class="badge-pill ${v.status === 'ACTIVE' ? 'badge-good' : (v.status === 'CHECKED_IN' ? 'badge-warn' : 'badge-info')}">${escapeHtml(v.status)}</span></td>
        <td><button class="btn-dark btn-sm" onclick="renderVisitorCardVisual(${safeV})">Preview Pass</button></td>
        <td>
          <div style="display:flex; gap:6px; justify-content:center; flex-wrap:wrap;">
            <button class="btn-emerald btn-sm" onclick="downloadVisitorCardPng(${safeV})">Download Card</button>
            <button class="btn-amber btn-sm" onclick="sendVisitorCardSms(${v.id}, ${JSON.stringify(v.visitor_phone || v.parent_phone || '')})">Send via Bot</button>
          </div>
        </td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="7">No visitation cards generated yet.</td></tr>';
}

function downloadVisitorCardPng(card) {
  renderVisitorCardVisual(card);
  const canvas = document.createElement('canvas');
  canvas.width = 760;
  canvas.height = 440;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#0e1117';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#3b82f6';
  ctx.lineWidth = 6;
  ctx.strokeRect(12, 12, canvas.width - 24, canvas.height - 24);

  ctx.fillStyle = '#93c5fd';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText((parentSchoolMeta.school_name || 'SCHOOL VISITATION PASS').toUpperCase(), 36, 54);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 28px sans-serif';
  ctx.fillText('OFFICIAL STUDENT VISITATION CARD', 36, 92);

  ctx.fillStyle = '#34d399';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText(`STUDENT: ${card.student_name || ('#' + card.student_id)}`, 36, 142);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText(`VISITOR: ${card.visitor_name || '-'}`, 36, 184);
  ctx.font = '18px sans-serif';
  ctx.fillText(`DATE: ${card.valid_date || '-'}   ·   PURPOSE: ${card.purpose || 'Visitation'}`, 36, 220);
  ctx.fillText(`CARD CODE: ${card.card_code || ''}   ·   BARCODE: ${card.barcode || ''}`, 36, 254);

  // Copy QR & Barcode from rendered pass if available
  const qrCanvas = document.getElementById('vis-qr-canvas');
  if (qrCanvas) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(580, 145, 136, 136);
    ctx.drawImage(qrCanvas, 588, 153, 120, 120);
  }
  ctx.fillStyle = '#94a3b8';
  ctx.font = '14px sans-serif';
  ctx.fillText('Present this downloaded card at Security Gate for anti-buddy-punch barcode verification.', 36, 396);

  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = `Visitation-Card-${(card.student_name || 'Student').replace(/\s+/g, '_')}-${card.card_code || 'PASS'}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function generateVisitorCard() {
  const student_id = document.getElementById('vis-student-id').value;
  const visitor_name = document.getElementById('vis-name').value.trim();
  const visitor_phone = document.getElementById('vis-phone').value.trim();
  const purpose = document.getElementById('vis-purpose').value.trim();
  const valid_date = document.getElementById('vis-date').value;

  if (!student_id || !visitor_name) return alert('Select a student and enter visitor name.');

  const res = await apiFetch('/api/parent/visitor-cards', {
    method: 'POST',
    body: JSON.stringify({ student_id, visitor_name, visitor_phone, purpose, valid_date })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to create visitor card');

  renderVisitorCardVisual(data.card);
  pushToastStack('Visitor Card Ready', `Generated pass for ${visitor_name}`);
  loadParentDashboard();
}

function renderVisitorCardVisual(card) {
  const box = document.getElementById('visitor-card-preview');
  const safeCard = JSON.stringify(card).replace(/"/g, '&quot;');
  box.innerHTML = `
    <div class="visitor-pass-card">
      <div style="font-weight:900; font-size:15px; color:#0f172a;">${escapeHtml(parentSchoolMeta.school_name || 'SCHOOL SECURITY VISITOR PASS')}</div>
      <div style="font-size:11px; color:#64748b; margin-bottom:8px;">Official Student Visitation Pass</div>
      <div style="font-size:16px; font-weight:900; color:#059669;">Student: ${escapeHtml(card.student_name || ('#' + card.student_id))}</div>
      <div style="font-size:18px; font-weight:900; color:var(--brand-primary); margin-top:4px;">Visitor: ${escapeHtml(card.visitor_name)}</div>
      <div style="font-size:12px; margin:4px 0;">Card: <strong>${escapeHtml(card.card_code)}</strong> | Date: <strong>${escapeHtml(card.valid_date)}</strong></div>
      <div style="font-size:12px; margin-bottom:10px;">Purpose: ${escapeHtml(card.purpose || 'Visit')}</div>
      <svg id="vis-barcode-svg"></svg>
      <div style="margin-top:8px;"><canvas id="vis-qr-canvas"></canvas></div>
      <div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap; margin-top:10px;">
        <button class="btn-emerald btn-sm" onclick="downloadVisitorCardPng(${safeCard})">Download Pass (PNG)</button>
        <button class="btn-primary btn-sm" onclick="window.print()">Print Pass</button>
      </div>
    </div>
  `;
  if (typeof JsBarcode !== 'undefined') {
    JsBarcode('#vis-barcode-svg', card.barcode, { format: 'CODE128', width: 2, height: 50, displayValue: true });
  }
  if (typeof QRious !== 'undefined') {
    new QRious({ element: document.getElementById('vis-qr-canvas'), value: card.barcode, size: 96 });
  }
}

// ============================================================================
// SECURITY GATE & HEAD OF SECURITY VISITATION CARDS + HARDWARE WEDGE SCANNER
// ============================================================================
let hwWedgeBuffer = '';
let hwWedgeLastTs = 0;

function toggleHardwareWedge(scope) {
  const cb = document.getElementById(scope === 'att' ? 'att-hw-wedge' : 'sec-hw-wedge');
  if (cb && cb.checked) {
    const inp = document.getElementById(scope === 'att' ? 'att-scan-input' : 'sec-barcode-input');
    if (inp) inp.focus();
  }
}

document.addEventListener('keydown', (e) => {
  const attActive = document.getElementById('page-attendance')?.classList.contains('active') && document.getElementById('att-hw-wedge')?.checked;
  const secActive = document.getElementById('page-security')?.classList.contains('active') && document.getElementById('sec-hw-wedge')?.checked;
  if (!attActive && !secActive) return;
  const activeTag = (document.activeElement?.tagName || '').toLowerCase();
  if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') return;

  const now = Date.now();
  if (now - hwWedgeLastTs > 80) hwWedgeBuffer = '';
  hwWedgeLastTs = now;

  if (e.key === 'Enter' && hwWedgeBuffer.length >= 4) {
    const scanned = hwWedgeBuffer.trim();
    hwWedgeBuffer = '';
    if (secActive) {
      document.getElementById('sec-barcode-input').value = scanned;
      submitSecurityBarcodeScan();
    } else if (attActive) {
      document.getElementById('att-scan-input').value = scanned;
      submitAttendanceScan();
    }
  } else if (e.key.length === 1) {
    hwWedgeBuffer += e.key;
  }
});

async function securityIssueVisitorCard() {
  const student_id = document.getElementById('sec-vis-student-id')?.value;
  const visitor_name = document.getElementById('sec-vis-name')?.value.trim();
  const visitor_phone = document.getElementById('sec-vis-phone')?.value.trim();
  const purpose = document.getElementById('sec-vis-purpose')?.value.trim();
  const valid_date = document.getElementById('sec-vis-date')?.value;

  if (!student_id || !visitor_name) return alert('Select a student and enter visitor full name.');
  const res = await apiFetch('/api/security/visitor-cards/issue', {
    method: 'POST',
    body: JSON.stringify({ student_id, visitor_name, visitor_phone, purpose, valid_date })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to issue visitation card.');

  const c = data.card;
  document.getElementById('sec-vis-name').value = '';
  document.getElementById('sec-vis-phone').value = '';
  document.getElementById('sec-issued-card-preview').innerHTML = `
    <div class="scan-alert-ok">
      <div><strong>Issued Card ${escapeHtml(c.card_code)}</strong> for Student: <strong>${escapeHtml(c.student_name)}</strong></div>
      <div style="font-size:12px; margin-top:4px;">Visitor: ${escapeHtml(c.visitor_name)} · Barcode: <code>${escapeHtml(c.barcode)}</code></div>
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:8px;">
        <button class="btn-amber btn-sm" onclick="copyShareLink(${JSON.stringify(data.share_url || buildCardShareUrl(c.barcode))}, this)">Copy Card Link</button>
        <button class="btn-emerald btn-sm" onclick="sendVisitorCardSms(${c.id}, ${JSON.stringify(c.visitor_phone || c.parent_phone || '')})">Send Link via Bot</button>
      </div>
    </div>
  `;
  loadSecurityDashboard();
}

function toggleSecurityCamera() {
  const box = document.getElementById('sec-qr-reader');
  if (box.style.display === 'block') {
    box.style.display = 'none';
    if (secQrInstance) { secQrInstance.stop().catch(() => {}); secQrInstance = null; }
    return;
  }
  box.style.display = 'block';
  if (typeof Html5Qrcode === 'undefined') return alert('Scanner library unavailable');
  secQrInstance = new Html5Qrcode('sec-qr-reader');
  secQrInstance.start(
    { facingMode: 'environment' },
    { fps: 10, qrbox: 220 },
    (decodedText) => {
      document.getElementById('sec-barcode-input').value = decodedText;
      submitSecurityBarcodeScan();
    }
  ).catch(err => alert('Camera error: ' + err));
}

async function submitSecurityBarcodeScan() {
  const barcode = document.getElementById('sec-barcode-input').value.trim();
  const gate_action = document.getElementById('sec-gate-action').value;
  if (!barcode) return;

  const res = await apiFetch('/api/security/scan-barcode', {
    method: 'POST',
    body: JSON.stringify({ barcode, gate_action })
  });
  const data = await res.json();
  document.getElementById('sec-barcode-input').value = '';
  const box = document.getElementById('sec-scan-result');

  if (res.ok && data.success) {
    box.innerHTML = `
      <div class="scan-alert-ok">
        <div style="font-size:16px;">${escapeHtml(data.message)}</div>
        <div style="font-size:13px; margin-top:4px;">${escapeHtml(data.details || '')}</div>
      </div>
    `;
  } else {
    box.innerHTML = `
      <div class="scan-alert-blocked">
        <div style="font-size:16px;">${escapeHtml(data.error || 'SCAN BLOCKED')}</div>
      </div>
    `;
  }
  loadSecurityDashboard();
}

async function loadSecurityDashboard() {
  const [lRes, vRes, stRes] = await Promise.all([
    apiFetch('/api/security/logs'),
    apiFetch('/api/security/visitors'),
    apiFetch('/api/school/students')
  ]);
  const logs = lRes.ok ? await lRes.json() : [];
  const visitors = vRes.ok ? await vRes.json() : [];
  const students = stRes.ok ? await stRes.json() : [];

  const stSel = document.getElementById('sec-vis-student-id');
  if (stSel) {
    stSel.innerHTML = students.map(s => `<option value="${s.id}">${escapeHtml(s.first_name)} ${escapeHtml(s.last_name)} (${escapeHtml(s.class_name || s.grade || '-')}) · ${escapeHtml(s.student_id)}</option>`).join('') || '<option value="">No students found</option>';
  }

  document.getElementById('sec-logs-tbody').innerHTML = logs.map(l => {
    const isBlocked = (l.action || '').startsWith('DENIED');
    return `
      <tr style="${isBlocked ? 'background:#fee2e2;' : ''}">
        <td>${escapeHtml(String(l.scanned_at || '').slice(11, 19))}</td>
        <td><code>${escapeHtml(l.barcode)}</code></td>
        <td>${escapeHtml(l.entity_type)}</td>
        <td><strong>${escapeHtml(l.entity_name)}</strong></td>
        <td><span class="badge-pill ${isBlocked ? 'badge-bad' : 'badge-good'}">${escapeHtml(l.action)}</span></td>
        <td style="text-align:left;">${escapeHtml(l.reason)}</td>
      </tr>
    `;
  }).join('') || '<tr><td colspan="6">No gate scans logged yet.</td></tr>';

  document.getElementById('sec-visitors-tbody').innerHTML = visitors.map(v => `
    <tr>
      <td><code>${escapeHtml(v.barcode)}</code></td>
      <td>${escapeHtml(v.visitor_name)}</td>
      <td>${escapeHtml((v.student_first || '') + ' ' + (v.student_last || ''))}</td>
      <td>${escapeHtml(v.valid_date)}</td>
      <td>
        <span class="badge-pill ${v.status === 'ACTIVE' ? 'badge-good' : (v.status === 'CHECKED_IN' ? 'badge-warn' : 'badge-bad')}">${escapeHtml(v.status)}</span>
        <button class="btn-amber btn-sm" style="margin-left:6px;" onclick="sendVisitorCardSms(${v.id}, ${JSON.stringify(v.visitor_phone || v.parent_phone || '')})">Send via Bot</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="5">No visitor cards issued yet.</td></tr>';
}

// ============================================================================
// DIGITAL SCHOOL LIBRARY (EBOOKS, PAST PAPERS, HOLIDAY WORK)
// ============================================================================
let currentLibraryCategory = 'ALL';

function initLibraryView() {
  const canUpload = ['DOS', 'Admin', 'Teacher', 'Headteacher', 'CEO', 'System Technician', 'Tech'].includes(USER_ROLE);
  const upBtn = document.getElementById('btn-lib-toggle-upload');
  if (upBtn) upBtn.style.display = canUpload ? 'inline-block' : 'none';
  loadLibraryResources();
}

function setLibraryCategory(cat, btnEl) {
  currentLibraryCategory = cat;
  if (btnEl) {
    document.querySelectorAll('#page-library .pill-btn').forEach(b => b.classList.remove('active-tab'));
    btnEl.classList.add('active-tab');
  }
  loadLibraryResources();
}

function toggleLibraryUpload() {
  const panel = document.getElementById('lib-upload-panel');
  panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

async function uploadLibraryResource() {
  const title = document.getElementById('lib-up-title').value.trim();
  const category = document.getElementById('lib-up-cat').value;
  const subject = document.getElementById('lib-up-subject').value.trim() || 'General';
  const class_name = document.getElementById('lib-up-class').value || 'ALL';
  const description = document.getElementById('lib-up-desc').value.trim();
  const external_url = document.getElementById('lib-up-url').value.trim();
  const fileInput = document.getElementById('lib-up-file');
  const file = fileInput.files && fileInput.files[0];

  if (!title) return alert('Enter a resource title.');
  if (!file && !external_url) return alert('Attach a file or enter an external PDF/Ebook URL.');

  const matchedCls = allClasses.find(c => c.name === class_name);
  const level_category = matchedCls ? (matchedCls.level_category || 'ALL') : 'ALL';

  let file_name = null, file_mime = null, file_data = null;
  if (file) {
    if (file.size > 15 * 1024 * 1024) return alert('Max file size is 15MB.');
    file_name = file.name;
    file_mime = file.type || 'application/octet-stream';
    file_data = await readFileAsDataUrl(file);
  }

  const res = await apiFetch('/api/school/library', {
    method: 'POST',
    body: JSON.stringify({ title, category, subject, class_name, level_category, description, file_name, file_mime, file_data, external_url })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Upload failed.');

  document.getElementById('lib-up-title').value = '';
  document.getElementById('lib-up-desc').value = '';
  document.getElementById('lib-up-url').value = '';
  fileInput.value = '';
  document.getElementById('lib-upload-panel').style.display = 'none';
  loadLibraryResources();
}

async function loadLibraryResources() {
  const grid = document.getElementById('lib-resources-grid');
  if (!grid) return;
  const search = (document.getElementById('lib-search')?.value || '').trim();
  const class_name = document.getElementById('lib-filter-class')?.value || 'ALL';

  const url = `/api/school/library?category=${encodeURIComponent(currentLibraryCategory)}&class_name=${encodeURIComponent(class_name)}&search=${encodeURIComponent(search)}`;
  const res = await apiFetch(url);
  const rows = res.ok ? await res.json() : [];
  const canDelete = ['DOS', 'Admin', 'Teacher', 'Headteacher', 'CEO', 'System Technician', 'Tech'].includes(USER_ROLE);

  if (rows.length === 0) {
    grid.innerHTML = '<div class="panel-card" style="color:#64748b; font-weight:700;">No ebooks, past papers, or holiday work uploaded for this filter yet.</div>';
    return;
  }

  const catLabels = { TEXTBOOK: 'Textbook', EBOOK: 'Ebook', PAST_PAPER: 'Past Paper', HOLIDAY_WORK: 'Holiday Work', NOTES: 'Study Notes' };
  const catColors = { TEXTBOOK: 'badge-good', EBOOK: 'badge-info', PAST_PAPER: 'badge-warn', HOLIDAY_WORK: 'badge-good', NOTES: 'badge-info' };

  grid.innerHTML = `<div id="lib-shelves-wrap" style="grid-column:1 / -1;"></div>` + rows.map(r => {
    const shareUrl = buildBookShareUrl(r.id);
    return `
      <div class="panel-card" style="display:flex; flex-direction:column; justify-content:space-between; gap:10px;">
        <div>
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
            <span class="badge-pill ${catColors[r.category] || 'badge-info'}">${escapeHtml(catLabels[r.category] || r.category)}</span>
            <span style="font-size:11px; font-weight:800; color:#64748b;">${escapeHtml(r.class_name || 'ALL')} · ${escapeHtml(r.subject || 'General')}</span>
          </div>
          <h3 style="font-weight:900; font-size:17px; color:#0f172a;">${escapeHtml(r.title)}</h3>
          <p style="font-size:13px; color:#475569; margin-top:4px;">${escapeHtml(r.description || 'Available for all students.')}</p>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding-top:8px; border-top:1px solid #e2e8f0;">
          <span style="font-size:11px; color:#64748b; font-weight:700;">By ${escapeHtml(r.uploaded_by || 'Staff')} · ${r.downloads || 0} downloads</span>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn-amber btn-sm" onclick="copyShareLink(${JSON.stringify(shareUrl)}, this)">Share Link</button>
            <button class="btn-emerald btn-sm" onclick="promptSmsShare(${JSON.stringify(shareUrl)}, ${JSON.stringify(r.title)})">Send via Bot</button>
            <button class="btn-primary btn-sm" onclick="downloadLibraryResource(${r.id})">Open / Download</button>
            ${canDelete ? `<button class="btn-danger btn-sm" onclick="deleteLibraryResource(${r.id}, this.closest('.panel-card'))">Delete</button>` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');
  renderLibraryBookShelves(rows.map(r => ({
    ...r,
    file_url: r.file_url || buildBookShareUrl(r.id),
    share_url: buildBookShareUrl(r.id)
  })), 'lib-shelves-wrap');
}

async function downloadLibraryResource(id) {
  const res = await apiFetch(`/api/school/library/${id}/download`);
  if (!res.ok) return alert('Could not open resource.');
  const r = await res.json();
  if (r.external_url) {
    window.open(r.external_url, '_blank', 'noopener');
  } else if (r.file_data) {
    const a = document.createElement('a');
    a.href = r.file_data;
    a.download = r.file_name || `${r.title}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    alert('No file or link attached to this resource.');
  }
  loadLibraryResources();
}

async function deleteLibraryResource(id, cardEl) {
  if (!confirm('Delete this library resource?')) return;
  await collapseAndDelete(cardEl, async () => {
    const res = await apiFetch(`/api/school/library/${id}`, { method: 'DELETE' });
    if (res.ok) {
      loadLibraryResources();
      pushToastStack('Library Updated', 'Resource collapsed and removed.');
    }
  });
}

// ============================================================================
// NEWS & REMINDERS LOGIN BANNER (Shown automatically on every login)
// ============================================================================
let loginNewsItems = [];
let loginNewsIdx = 0;

async function showLoginNewsBanner() {
  const banner = document.getElementById('login-news-banner');
  const content = document.getElementById('login-news-content');
  if (!banner || !content) return;

  // Show every time there is a fresh login, and keep available until dismissed
  const shouldShow = sessionStorage.getItem('jomish_show_login_news') === '1';
  if (!shouldShow) return;

  try {
    const res = await fetch(`${BASE_URL}/api/school/notices`);
    const rows = res.ok ? await res.json() : [];
    loginNewsItems = Array.isArray(rows) && rows.length > 0 ? rows : [
      { title: 'Welcome Back', body: 'Check timetables, fee balances, visitation cards, and class updates.' }
    ];
  } catch (e) {
    loginNewsItems = [{ title: 'School Updates', body: 'Signed in cleanly.' }];
  }

  loginNewsIdx = 0;
  renderLoginNewsBannerItem();
  banner.style.display = 'block';
  attachSwipe(banner, {
    onSwipeLeft: () => cycleLoginNews(1),
    onSwipeRight: () => dismissLoginNewsBanner()
  });
  loginNewsItems.slice(0, 3).forEach(item => {
    pushToastStack(item.title || 'School Notice', item.body || '', { duration: 8500 });
  });
}

function renderLoginNewsBannerItem() {
  const content = document.getElementById('login-news-content');
  if (!content || loginNewsItems.length === 0) return;
  const item = loginNewsItems[loginNewsIdx % loginNewsItems.length];
  const counter = loginNewsItems.length > 1 ? ` (${loginNewsIdx + 1}/${loginNewsItems.length})` : '';
  content.innerHTML = `<strong>${escapeHtml(item.title)}${counter}:</strong> ${escapeHtml(item.body)}`;
}

function cycleLoginNews(delta) {
  if (loginNewsItems.length === 0) return;
  loginNewsIdx = (loginNewsIdx + delta + loginNewsItems.length) % loginNewsItems.length;
  renderLoginNewsBannerItem();
}

function dismissLoginNewsBanner() {
  const banner = document.getElementById('login-news-banner');
  if (banner) banner.style.display = 'none';
  sessionStorage.removeItem('jomish_show_login_news');
}

// ============================================================================
// ADMIN DIRECT PASSWORD CHANGE & TEACHER TEST / HOLIDAY WORK PUBLISHING
// ============================================================================
async function adminPromptStaffPassword(userId, username) {
  const new_password = prompt(`Enter new password for ${username} (min 4 characters):`);
  if (!new_password) return;
  if (new_password.length < 4) return alert('Password must be at least 4 characters.');
  const res = await apiFetch('/api/school/admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ target_type: 'user', target_id: userId, new_password })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to change password.');
  alert(data.message || `Password updated for ${username}!`);
}

async function adminChangeAnyPassword() {
  const target_type = document.getElementById('admin-pwd-target-type')?.value || 'user';
  const identifier = (document.getElementById('admin-pwd-identifier')?.value || '').trim();
  const new_password = (document.getElementById('admin-pwd-new')?.value || '').trim();
  if (!identifier || new_password.length < 4) return alert('Enter the account Email / Username / LIN and a password of at least 4 characters.');
  const res = await apiFetch('/api/school/admin/change-password', {
    method: 'POST',
    body: JSON.stringify({ target_type, email: identifier, new_password })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to change password.');
  document.getElementById('admin-pwd-new').value = '';
  alert(data.message || 'Password updated directly!');
}

function parseTestQuestionsText(raw) {
  const lines = String(raw || '').split('\n').map(l => l.trim()).filter(Boolean);
  const questions = [];
  const letterMap = { A: 0, B: 1, C: 2, D: 3, '1': 0, '2': 1, '3': 2, '4': 3 };
  for (const line of lines) {
    const parts = line.split('|').map(s => s.trim());
    if (parts.length < 3) continue;
    const promptText = parts[0];
    const lastPart = parts[parts.length - 1].toUpperCase();
    let options = parts.slice(1, parts.length - 1);
    let correct_index = 0;
    if (letterMap[lastPart] !== undefined) {
      correct_index = letterMap[lastPart];
    } else if (/^\d+$/.test(lastPart)) {
      correct_index = Math.max(0, Number(lastPart));
    } else {
      options = parts.slice(1);
    }
    if (options.length >= 2) {
      questions.push({ prompt: promptText, options, correct_index });
    }
  }
  return questions;
}

async function saveSchoolTest() {
  if (!activeTeacherSession) return alert('Start a class session first.');
  const title = (document.getElementById('tt-test-title')?.value || '').trim();
  const category = document.getElementById('tt-test-cat')?.value || 'TEST';
  const due_date = document.getElementById('tt-test-due')?.value || '';
  const duration_minutes = Number(document.getElementById('tt-test-mins')?.value || 30);
  const instructions = (document.getElementById('tt-test-instructions')?.value || '').trim();
  const rawQ = document.getElementById('tt-test-questions-raw')?.value || '';
  const external_url = (document.getElementById('tt-test-url')?.value || '').trim();
  const fileEl = document.getElementById('tt-test-file');
  const file = fileEl && fileEl.files && fileEl.files[0];

  if (!title) return alert('Enter a Title for the test or holiday work.');
  const questions = parseTestQuestionsText(rawQ);

  let file_name = null, file_mime = null, file_data = null;
  if (file) {
    if (file.size > 15 * 1024 * 1024) return alert('Max worksheet file size is 15MB.');
    file_name = file.name;
    file_mime = file.type || 'application/octet-stream';
    file_data = await readFileAsDataUrl(file);
  }

  const res = await apiFetch('/api/school/tests', {
    method: 'POST',
    body: JSON.stringify({
      title,
      subject: activeTeacherSession.subject_name,
      class_id: activeTeacherSession.class_id,
      class_name: activeTeacherSession.class_name,
      category,
      instructions,
      questions,
      file_name,
      file_mime,
      file_data,
      external_url,
      due_date,
      duration_minutes
    })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to publish test.');
  document.getElementById('tt-test-title').value = '';
  document.getElementById('tt-test-questions-raw').value = '';
  if (fileEl) fileEl.value = '';
  alert(`Published "${title}" (${questions.length} auto-graded questions) to ${activeTeacherSession.class_name} Student Portal!`);
  loadPublishedTests(activeTeacherSession.class_id);
}

async function loadPublishedTests(classId) {
  const box = document.getElementById('tt-published-tests-list');
  if (!box) return;
  const res = await apiFetch('/api/school/tests');
  if (!res.ok) return;
  const rows = await res.json();
  const filtered = classId ? rows.filter(r => !r.class_id || Number(r.class_id) === Number(classId)) : rows;
  box.innerHTML = filtered.slice(0, 6).map(t => `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 10px; background:var(--card-bg); border:1px solid var(--border-soft); border-radius:10px; font-size:12px;">
      <div>
        <strong>${escapeHtml(t.title)}</strong>
        <span class="badge-pill badge-info">${escapeHtml(t.category)}</span>
      </div>
      <button class="btn-danger btn-sm" onclick="deleteSchoolTest(${t.id})">Delete</button>
    </div>
  `).join('') || '<div style="font-size:12px; color:var(--text-muted);">No tests or holiday work published for this class yet.</div>';
}

async function deleteSchoolTest(id) {
  if (!confirm('Delete this published test / holiday work?')) return;
  const res = await apiFetch(`/api/school/tests/${id}`, { method: 'DELETE' });
  if (res.ok && activeTeacherSession) loadPublishedTests(activeTeacherSession.class_id);
}

// ============================================================================
// STUDENT LIN PORTAL (LIBRARY, ONLINE TESTS, HOLIDAY WORK, NOTES & MARKS)
// ============================================================================
let studentDashboardCache = null;

async function loadStudentDashboard() {
  const res = await apiFetch('/api/student/dashboard');
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return alert(err.error || 'Could not load student portal.');
  }
  const d = await res.json();
  studentDashboardCache = d;
  const st = d.student || {};

  if (document.getElementById('stu-portal-heading')) {
    document.getElementById('stu-portal-heading').textContent = `${st.first_name || ''} ${st.last_name || ''} · Student Portal`;
  }
  if (document.getElementById('stu-lin-badge')) document.getElementById('stu-lin-badge').textContent = `LIN: ${st.lin || st.student_id || '--'}`;
  if (document.getElementById('stu-class-badge')) document.getElementById('stu-class-badge').textContent = `Class: ${st.class_name || st.grade || '--'}`;

  const tests = d.tests || [];
  const subs = d.submissions || [];
  const holidayTests = tests.filter(t => t.category === 'HOLIDAY_WORK' || t.category === 'ASSIGNMENT');
  const activeTests = tests.filter(t => t.category !== 'HOLIDAY_WORK');
  const libItems = d.library || [];

  animateOdometer(document.getElementById('stu-kpi-tests'), activeTests.length);
  animateOdometer(document.getElementById('stu-kpi-holiday'), holidayTests.length);
  animateOdometer(document.getElementById('stu-kpi-done'), subs.length);
  animateOdometer(document.getElementById('stu-kpi-lib'), libItems.length);

  renderStudentTests(tests, subs);

  const notesEl = document.getElementById('stu-notes-list');
  if (notesEl) {
    notesEl.innerHTML = (d.notes || []).map(n => `
      <div class="panel-card" style="background:var(--surface-inset);">
        <div style="display:flex; justify-content:space-between; gap:8px; margin-bottom:6px;">
          <strong>${escapeHtml(n.title)}</strong>
          <span class="badge-pill badge-info">${escapeHtml(n.subject_name || 'Class Note')}</span>
        </div>
        <div style="font-size:13px; color:var(--text-muted); white-space:pre-wrap; margin-bottom:8px;">${escapeHtml(n.content || '')}</div>
        <div style="display:flex; justify-content:space-between; align-items:center; font-size:11px; color:var(--text-muted);">
          <span>By ${escapeHtml(n.teacher_name || 'Teacher')}</span>
          ${n.external_url ? `<a href="${escapeHtml(n.external_url)}" target="_blank" rel="noopener" class="btn-primary btn-sm" style="text-decoration:none;">Open Link</a>` : ''}
          ${n.attachment_data ? `<a href="${n.attachment_data}" download="${escapeHtml(n.attachment_name || 'note.pdf')}" class="btn-emerald btn-sm" style="text-decoration:none;">Download Note</a>` : ''}
        </div>
      </div>
    `).join('') || '<div style="color:var(--text-muted); font-size:13px;">No lesson notes uploaded for your class yet.</div>';
  }

  const libEl = document.getElementById('stu-library-list');
  if (libEl) {
    libEl.innerHTML = libItems.map(r => `
      <div class="panel-card" style="background:var(--surface-inset);">
        <div style="display:flex; justify-content:space-between; gap:8px; margin-bottom:6px;">
          <strong>${escapeHtml(r.title)}</strong>
          <span class="badge-pill badge-good">${escapeHtml(r.category || 'RESOURCE')}</span>
        </div>
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:8px;">${escapeHtml(r.subject || 'General')} · ${escapeHtml(r.class_name || 'ALL')}</div>
        <div style="display:flex; gap:8px;">
          <button class="btn-primary btn-sm" onclick="downloadLibraryResource(${r.id})">Open / Download</button>
        </div>
      </div>
    `).join('') || '<div style="color:var(--text-muted); font-size:13px;">No ebooks or past papers available yet.</div>';
  }

  const marksEl = document.getElementById('stu-marks-list');
  if (marksEl) {
    marksEl.innerHTML = (d.marks || []).map(m => `
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; background:var(--surface-inset); border-radius:10px; font-size:13px;">
        <div>
          <strong>${escapeHtml(m.subject)}</strong>
          ${m.teacher_comment ? `<div style="font-size:11px; color:var(--text-muted);">${escapeHtml(m.teacher_comment)}</div>` : ''}
        </div>
        <span class="badge-pill badge-good">${escapeHtml(String(m.score ?? '-'))}%</span>
      </div>
    `).join('') || '<div style="color:var(--text-muted); font-size:13px;">No marks recorded yet.</div>';
  }

  const attEl = document.getElementById('stu-att-list');
  if (attEl) {
    attEl.innerHTML = (d.attendance || []).map(a => `
      <div style="display:flex; justify-content:space-between; padding:8px 10px; background:var(--surface-inset); border-radius:10px; font-size:12px;">
        <span><strong>${escapeHtml(a.date)}</strong> · ${escapeHtml(a.source || 'GATE')}</span>
        <span class="badge-pill ${a.status === 'PRESENT' ? 'badge-good' : 'badge-warn'}">${escapeHtml(a.status)}</span>
      </div>
    `).join('') || '<div style="color:var(--text-muted); font-size:13px;">No gate/class attendance logs yet.</div>';
  }
}

function switchStudentSection(section, btnEl) {
  document.querySelectorAll('#page-student .pill-btn').forEach(b => b.classList.remove('active-tab'));
  if (btnEl) btnEl.classList.add('active-tab');
  const tEl = document.getElementById('stu-section-tests');
  const nEl = document.getElementById('stu-section-notes');
  const lEl = document.getElementById('stu-section-library');
  const mEl = document.getElementById('stu-section-marks');
  if (tEl) tEl.style.display = ['all', 'tests', 'holiday'].includes(section) ? 'block' : 'none';
  if (nEl) nEl.style.display = ['all', 'notes'].includes(section) ? 'block' : 'none';
  if (lEl) lEl.style.display = ['all', 'library'].includes(section) ? 'block' : 'none';
  if (mEl) mEl.style.display = ['all', 'marks'].includes(section) ? 'grid' : 'none';

  if (studentDashboardCache && (section === 'tests' || section === 'holiday' || section === 'all')) {
    let list = studentDashboardCache.tests || [];
    if (section === 'tests') list = list.filter(t => t.category === 'TEST' || t.category === 'QUIZ');
    if (section === 'holiday') list = list.filter(t => t.category === 'HOLIDAY_WORK' || t.category === 'ASSIGNMENT');
    renderStudentTests(list, studentDashboardCache.submissions || []);
  }
}

function renderStudentTests(tests, subs) {
  const el = document.getElementById('stu-tests-list');
  if (!el) return;
  const subMap = new Map((subs || []).map(s => [Number(s.test_id), s]));
  el.innerHTML = (tests || []).map(t => {
    const sub = subMap.get(Number(t.id));
    let qCount = 0;
    try { qCount = JSON.parse(t.questions_json || '[]').length; } catch (e) {}
    return `
      <div class="panel-card" style="background:var(--surface-inset);">
        <div style="display:flex; justify-content:space-between; gap:8px; margin-bottom:6px;">
          <strong>${escapeHtml(t.title)}</strong>
          <span class="badge-pill ${t.category === 'HOLIDAY_WORK' ? 'badge-warn' : 'badge-info'}">${escapeHtml(t.category)}</span>
        </div>
        <div style="font-size:12px; color:var(--text-muted); margin-bottom:6px;">
          ${escapeHtml(t.subject || 'Subject')} · ${qCount} questions · ${t.duration_minutes || 30} mins ${t.due_date ? '· Due ' + escapeHtml(t.due_date) : ''}
        </div>
        ${sub ? `<div class="badge-pill badge-good" style="margin-bottom:8px;">Submitted · Score: ${sub.score}/${sub.max_score} (${sub.status})</div>` : ''}
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn-primary btn-sm" onclick="openStudentTestModal(${t.id})">${sub ? 'Review / Retake' : 'Start Now'}</button>
          ${t.file_data ? `<a href="${t.file_data}" download="${escapeHtml(t.file_name || 'worksheet.pdf')}" class="btn-dark btn-sm" style="text-decoration:none;">Download File</a>` : ''}
          ${t.external_url ? `<a href="${escapeHtml(t.external_url)}" target="_blank" rel="noopener" class="btn-emerald btn-sm" style="text-decoration:none;">Open Link</a>` : ''}
        </div>
      </div>
    `;
  }).join('') || '<div style="color:var(--text-muted); font-size:13px;">No tests or holiday work assigned yet.</div>';
}

function openStudentTestModal(testId) {
  if (!studentDashboardCache) return;
  const test = (studentDashboardCache.tests || []).find(t => Number(t.id) === Number(testId));
  if (!test) return;
  let questions = [];
  try { questions = JSON.parse(test.questions_json || '[]'); } catch (e) {}

  const body = document.getElementById('student-test-modal-body');
  body.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:12px;">
      <div>
        <span class="badge-pill badge-info">${escapeHtml(test.category)}</span>
        <h2 style="font-weight:900; margin-top:4px;">${escapeHtml(test.title)}</h2>
      </div>
      <button class="btn-dark btn-sm" onclick="closeStudentTestModal()">Close</button>
    </div>
    ${test.instructions ? `<p style="font-size:13px; color:var(--text-muted); margin-bottom:14px;">${escapeHtml(test.instructions)}</p>` : ''}
    <div style="display:flex; flex-direction:column; gap:14px;">
      ${questions.map((q, qi) => `
        <div class="panel-card" style="background:var(--surface-inset); padding:14px;">
          <div style="font-weight:800; margin-bottom:8px;">Q${qi + 1}. ${escapeHtml(q.prompt)}</div>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${(q.options || []).map((opt, oi) => `
              <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer;">
                <input type="radio" name="stu-q-${qi}" value="${oi}">
                <span>${escapeHtml(opt)}</span>
              </label>
            `).join('')}
          </div>
        </div>
      `).join('')}
      <div>
        <label style="font-size:11px; font-weight:800; text-transform:uppercase; color:var(--text-muted);">Written Answer / Holiday Work Notes</label>
        <textarea id="stu-written-response" class="field-input" style="height:96px; padding:10px; margin-top:6px;" placeholder="Type your written response or notes here..."></textarea>
      </div>
      <button class="btn-emerald" onclick="submitStudentTest(${test.id}, ${questions.length})">Submit Answers</button>
    </div>
  `;
  document.getElementById('student-test-modal').style.display = 'flex';
}

function closeStudentTestModal() {
  const m = document.getElementById('student-test-modal');
  if (m) m.style.display = 'none';
}

async function submitStudentTest(testId, qCount) {
  const answers = [];
  for (let i = 0; i < qCount; i++) {
    const checked = document.querySelector(`input[name="stu-q-${i}"]:checked`);
    answers.push(checked ? Number(checked.value) : -1);
  }
  const written_response = (document.getElementById('stu-written-response')?.value || '').trim();
  const res = await apiFetch(`/api/student/tests/${testId}/submit`, {
    method: 'POST',
    body: JSON.stringify({ answers, written_response })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Submission failed.');
  closeStudentTestModal();
  alert(`Submitted! Score: ${data.score} / ${data.max_score} (${data.status})`);
  loadStudentDashboard();
}

// ============================================================================
// DOS CURRICULUM, CLASS SUBJECTS & STUDENT SUBJECT ENROLLMENT (MAX 10 / 8 CORE)
// ============================================================================
let curAllSubjects = [];
let curClassOffered = [];
let curClassStudents = [];

async function seedCurriculumSubjects() {
  const res = await apiFetch('/api/school/subjects/seed-curriculum', { method: 'POST', body: JSON.stringify({}) });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not seed curriculum subjects.');
  pushToastStack('Curriculum Seeded', `Loaded ${data.total_curriculum} level subjects (${data.added} newly added).`);
  await loadDosCurriculumTab();
}

async function loadDosCurriculumTab() {
  const classSel = document.getElementById('cur-class-select');
  if (!classSel) return;
  const [cRes, sRes] = await Promise.all([
    apiFetch('/api/school/classes'),
    apiFetch('/api/school/subjects')
  ]);
  const classes = cRes.ok ? await cRes.json() : [];
  curAllSubjects = sRes.ok ? await sRes.json() : [];
  const prevVal = classSel.value;
  classSel.innerHTML = classes.map(c => `<option value="${c.id}" data-level="${escapeHtml(c.level_category || '')}">${escapeHtml(c.name)}</option>`).join('');
  if (prevVal && classes.some(c => String(c.id) === String(prevVal))) classSel.value = prevVal;
  if (classes.length > 0) await loadCurriculumForClass();
}

async function loadCurriculumForClass() {
  const classSel = document.getElementById('cur-class-select');
  const box = document.getElementById('cur-class-subjects-list');
  const stuSel = document.getElementById('cur-student-select');
  if (!classSel || !box || !classSel.value) return;
  const classId = classSel.value;
  const levelCat = classSel.options[classSel.selectedIndex]?.getAttribute('data-level') || '';

  const [csRes, stRes] = await Promise.all([
    apiFetch(`/api/school/class-subjects?class_id=${encodeURIComponent(classId)}`),
    apiFetch(`/api/school/students?class_id=${encodeURIComponent(classId)}`)
  ]);
  curClassOffered = csRes.ok ? await csRes.json() : [];
  curClassStudents = stRes.ok ? await stRes.json() : [];

  const offeredMap = new Map(curClassOffered.map(x => [Number(x.subject_id), Number(x.is_core) === 1]));
  const relevant = curAllSubjects.filter(s => !s.level || !levelCat || s.level.toLowerCase() === levelCat.toLowerCase() || offeredMap.has(Number(s.id)));

  box.innerHTML = relevant.map(s => {
    const isOffered = offeredMap.has(Number(s.id));
    const isCore = isOffered ? offeredMap.get(Number(s.id)) : Number(s.is_core) === 1;
    return `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 10px; background:var(--surface-inset); border-radius:10px; font-size:12px;">
        <label style="display:flex; align-items:center; gap:8px; cursor:pointer; flex:1;">
          <input type="checkbox" class="cur-class-cb" value="${s.id}" ${isOffered ? 'checked' : ''} onchange="updateCurClassCount()">
          <span><strong>${escapeHtml(s.name)}</strong> <span style="color:var(--text-muted);">(${escapeHtml(s.code || '-')})</span></span>
        </label>
        <label style="display:flex; align-items:center; gap:5px; font-size:11px; font-weight:800; color:var(--accent-orange); cursor:pointer;">
          <input type="checkbox" class="cur-core-cb" data-sid="${s.id}" ${isCore ? 'checked' : ''}> Core
        </label>
      </div>
    `;
  }).join('') || '<div style="font-size:12px; color:var(--text-muted);">No subjects found for this level. Click "Seed Full Curriculum Subjects" above.</div>';
  updateCurClassCount();

  if (stuSel) {
    stuSel.innerHTML = curClassStudents.map(st => `<option value="${st.id}">${escapeHtml(st.first_name)} ${escapeHtml(st.last_name)} (${escapeHtml(st.student_id || st.lin || '')})</option>`).join('') || '<option value="">No students in class</option>';
    if (curClassStudents.length > 0) await loadCurriculumForStudent();
    else {
      const sBox = document.getElementById('cur-student-subjects-list');
      if (sBox) sBox.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Enroll students in this class first.</div>';
    }
  }
}

function updateCurClassCount() {
  const checked = document.querySelectorAll('.cur-class-cb:checked').length;
  const el = document.getElementById('cur-class-count');
  if (el) el.textContent = `${checked} subjects offered`;
}

async function saveClassCurriculumSubjects() {
  const class_id = Number(document.getElementById('cur-class-select')?.value || 0);
  if (!class_id) return alert('Select a class first.');
  const subjects = [];
  document.querySelectorAll('.cur-class-cb:checked').forEach(cb => {
    const sid = Number(cb.value);
    const coreEl = document.querySelector(`.cur-core-cb[data-sid="${sid}"]`);
    subjects.push({ subject_id: sid, is_core: Boolean(coreEl && coreEl.checked) });
  });
  const res = await apiFetch('/api/school/class-subjects', {
    method: 'POST',
    body: JSON.stringify({ class_id, subjects })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to save class subjects.');
  pushToastStack('Class Subjects Saved', `${data.saved} subjects configured for this class.`);
  await loadCurriculumForClass();
}

async function loadCurriculumForStudent() {
  const student_id = Number(document.getElementById('cur-student-select')?.value || 0);
  const box = document.getElementById('cur-student-subjects-list');
  if (!box) return;
  if (!student_id) {
    box.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Select a student to assign subjects.</div>';
    return;
  }
  const res = await apiFetch(`/api/school/student-subjects?student_id=${encodeURIComponent(student_id)}`);
  const enrolled = res.ok ? await res.json() : [];
  const enrolledSet = new Set(enrolled.map(e => Number(e.subject_id)));
  const hasSaved = enrolled.length > 0;

  if (curClassOffered.length === 0) {
    box.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Save Class Subjects on the left first, then assign student subjects here.</div>';
    updateCurStudentCount();
    return;
  }

  box.innerHTML = curClassOffered.map(s => {
    const isCore = Number(s.is_core) === 1;
    const isChecked = isCore || (hasSaved ? enrolledSet.has(Number(s.subject_id)) : false);
    return `
      <label style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 10px; background:var(--surface-inset); border-radius:10px; font-size:12px; cursor:pointer;">
        <span style="display:flex; align-items:center; gap:8px;">
          <input type="checkbox" class="cur-stu-cb" value="${s.subject_id}" data-core="${isCore ? '1' : '0'}" ${isChecked ? 'checked' : ''} onchange="onCurStudentCbChange(this)">
          <strong>${escapeHtml(s.name)}</strong>
        </span>
        <span class="badge-pill ${isCore ? 'badge-warn' : 'badge-info'}">${isCore ? 'CORE' : 'ELECTIVE'}</span>
      </label>
    `;
  }).join('');
  updateCurStudentCount();
}

function onCurStudentCbChange(cb) {
  const max = 10;
  const checked = document.querySelectorAll('.cur-stu-cb:checked');
  if (checked.length > max) {
    cb.checked = false;
    alert(`Maximum ${max} subjects allowed per student.`);
  }
  updateCurStudentCount();
}

function updateCurStudentCount() {
  const count = document.querySelectorAll('.cur-stu-cb:checked').length;
  const el = document.getElementById('cur-student-count');
  if (el) el.textContent = `${count} / 10 selected`;
}

async function saveStudentCurriculumSubjects() {
  const student_id = Number(document.getElementById('cur-student-select')?.value || 0);
  const class_id = Number(document.getElementById('cur-class-select')?.value || 0);
  if (!student_id) return alert('Select a student first.');
  const subject_ids = Array.from(document.querySelectorAll('.cur-stu-cb:checked')).map(cb => Number(cb.value));
  const res = await apiFetch('/api/school/student-subjects', {
    method: 'POST',
    body: JSON.stringify({ student_id, class_id, subject_ids, max_subjects: 10 })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not save student subjects.');
  pushToastStack('Student Subjects Saved', `Saved ${data.saved} / ${data.max_subjects} subjects for this student.`);
}

// ============================================================================
// MULTI-SCHOOL PORTALS (TECH), PIN RESET (000000) & STUDENT LOGIN RECEIPTS
// ============================================================================
async function loadSchoolPortalsList() {
  const container = document.getElementById('tech-schools-list');
  if (!container) return;
  container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Loading school portals...</div>';
  try {
    const res = await apiFetch('/api/school/portals');
    const data = await res.json();
    if (!res.ok) {
      container.innerHTML = `<div style="font-size:12px; color:#dc2626;">${escapeHtml(data.error || 'Could not load schools list.')}</div>`;
      return;
    }
    const portals = data.portals || [];
    if (!portals.length) {
      container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">No additional school portals created yet. Add one above.</div>';
      return;
    }
    container.innerHTML = portals.map(p => {
      const isPaused = Boolean(p.paused);
      return `
      <div style="border:1px solid var(--border); border-radius:12px; padding:12px 14px; min-width:240px; background:var(--surface, rgba(15,23,42,0.5));">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; cursor:pointer;"
          onclick='viewSchoolPortalAccounts(${JSON.stringify(p.code)}, ${JSON.stringify(p.school_name)})'>
          <div style="font-weight:900; font-size:13px;">${escapeHtml(p.school_name)}</div>
          <span style="font-size:10px; font-weight:800; padding:2px 8px; border-radius:999px; background:${isPaused ? '#f59e0b' : '#10b981'}; color:#fff;">${isPaused ? 'PAUSED' : 'ACTIVE'}</span>
        </div>
        <div style="font-size:11px; opacity:0.8; margin-top:4px;">Code: ${escapeHtml(p.code)} | DOS: ${escapeHtml(p.dos_email || '-')}</div>
        <div style="font-size:11px; opacity:0.75; margin-top:3px;">Teachers: ${p.counts ? p.counts.teachers : 0} | Parents: ${p.counts ? p.counts.parents : 0} | Students: ${p.counts ? p.counts.students : 0}</div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:10px;">
          <button type="button" class="btn-dark btn-sm" onclick='viewSchoolPortalAccounts(${JSON.stringify(p.code)}, ${JSON.stringify(p.school_name)})'>Accounts</button>
          <button type="button" class="btn-amber btn-sm" onclick='togglePauseSchoolPortal(${JSON.stringify(p.code)})'>${isPaused ? 'Resume' : 'Pause'}</button>
          <button type="button" class="btn-danger btn-sm" onclick='deleteSchoolPortal(${JSON.stringify(p.code)}, ${JSON.stringify(p.school_name)})'>Delete</button>
        </div>
      </div>`;
    }).join('');
  } catch (err) {
    container.innerHTML = `<div style="font-size:12px; color:#dc2626;">${escapeHtml(err.message)}</div>`;
  }
}

async function togglePauseSchoolPortal(code) {
  const res = await apiFetch(`/api/school/portals/${encodeURIComponent(code)}/toggle-pause`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not update school status.');
  pushToastStack('School Status Updated', data.message || 'Updated.');
  loadSchoolPortalsList();
}

async function deleteSchoolPortal(code, name) {
  if (!confirm(`Delete school portal "${name}" (${code})?`)) return;
  const res = await apiFetch(`/api/school/portals/${encodeURIComponent(code)}`, { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not delete school portal.');
  pushToastStack('School Deleted', data.message || 'Deleted.');
  loadSchoolPortalsList();
}

let _portalBadgeDataUrl = '';

function previewPortalBadge(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    _portalBadgeDataUrl = e.target.result || '';
    const img = document.getElementById('portal-badge-preview');
    if (img) {
      img.src = _portalBadgeDataUrl;
      img.style.display = 'block';
    }
  };
  reader.readAsDataURL(file);
}

async function resetGlobalSystemBranding() {
  if (!confirm('Reset global system branding back to default School OS?')) return;
  const res = await apiFetch('/api/school/reset-branding', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not reset branding.');
  alert(data.message || 'System branding reset to default School OS.');
}

async function createSchoolPortal() {
  const school_name = (document.getElementById('portal-school-name')?.value || '').trim();
  const school_code = (document.getElementById('portal-school-code')?.value || '').trim();
  const dos_name = (document.getElementById('portal-dos-name')?.value || '').trim();
  const dos_email = (document.getElementById('portal-dos-email')?.value || '').trim();
  const badgeUrlInput = (document.getElementById('portal-school-badge-url')?.value || '').trim();
  const school_badge = _portalBadgeDataUrl || badgeUrlInput || '';
  const levels = Array.from(document.querySelectorAll('input[name="portal_level"]:checked')).map(cb => cb.value);
  if (!school_name) return alert('Enter the new school name.');
  if (!dos_email || !dos_email.includes('@')) return alert('Enter a valid DOS email address.');

  const res = await apiFetch('/api/school/portals', {
    method: 'POST',
    body: JSON.stringify({ school_name, school_code, dos_name, dos_email, school_badge, levels })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Failed to create school portal.');

  const resultBox = document.getElementById('portal-create-result');
  if (resultBox) {
    resultBox.style.display = 'block';
    resultBox.innerHTML = `
      <strong>School Portal Created:</strong> ${escapeHtml(data.portal.school_name)} (Code: <code>${escapeHtml(data.portal.code)}</code>)<br>
      <strong>Levels:</strong> ${escapeHtml((data.portal.levels || []).join(', ') || 'Default')}<br>
      <strong>DOS Login Email:</strong> <code>${escapeHtml(data.dos_account.email)}</code> |
      <strong>Default PIN:</strong> <code>000000</code> (must change on first login)<br>
      <span style="font-size:11px; color:var(--text-muted);">Global system branding was NOT changed.</span>
    `;
  }
  loadSchoolPortalsList();
}

function renderLibraryBookShelves(books, containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const list = Array.isArray(books) ? books : [];
  if (!list.length) {
    el.innerHTML = '<div style="font-size:12px; color:var(--text-muted); padding:12px;">No books added yet.</div>';
    return;
  }
  const makeRow = (title, items) => `
    <div style="margin-bottom:22px;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <h4 style="margin:0; font-size:16px; font-weight:800;">${escapeHtml(title)}</h4>
        <span style="font-size:12px; color:#2563eb; font-weight:700;">See all &rsaquo;</span>
      </div>
      <div style="display:flex; gap:14px; overflow-x:auto; padding-bottom:10px;">
        ${items.map((b, i) => {
          const cover = b.cover_url || b.thumbnail_url || '';
          const href = b.file_url || b.share_url || '#';
          const bg = ['#1e3a8a', '#0f766e', '#7c2d12', '#312e81', '#14532d', '#4c1d95'][i % 6];
          return `
            <div style="flex:0 0 132px; display:flex; flex-direction:column; gap:8px;">
              <div style="width:132px; height:186px; border-radius:6px; overflow:hidden; box-shadow:0 4px 12px rgba(0,0,0,0.18); background:${bg}; display:flex; align-items:center; justify-content:center; text-align:center; padding:8px; color:#fff;">
                ${cover
                  ? `<img src="${escapeHtml(cover)}" alt="${escapeHtml(b.title || 'Book')}" style="width:100%;height:100%;object-fit:cover;margin:-8px;">`
                  : `<span style="font-size:12px;font-weight:800;line-height:1.25;">${escapeHtml(b.title || 'Book')}</span>`}
              </div>
              <a href="${escapeHtml(href)}" target="_blank" rel="noopener"
                style="display:block; text-align:center; padding:7px 10px; border-radius:6px; background:#2563eb; color:#fff; font-size:12px; font-weight:700; text-decoration:none;">
                Read
              </a>
            </div>`;
        }).join('')}
      </div>
    </div>`;
  const mid = Math.ceil(list.length / 2);
  el.innerHTML = makeRow('Trending', list.slice(0, mid)) + (list.slice(mid).length ? makeRow("What's new", list.slice(mid)) : '');
}

async function viewSchoolPortalAccounts(code, schoolName) {
  const panel = document.getElementById('tech-school-accounts-panel');
  const title = document.getElementById('tech-school-accounts-title');
  const body = document.getElementById('tech-school-accounts-body');
  if (!panel || !body) return;
  panel.style.display = 'block';
  if (title) title.textContent = `${schoolName} (${code}) — All Accounts`;
  body.innerHTML = 'Loading accounts...';

  const res = await apiFetch(`/api/school/portals/${encodeURIComponent(code)}/accounts`);
  const data = await res.json();
  if (!res.ok) {
    body.innerHTML = `<div style="color:#dc2626;">${escapeHtml(data.error || 'Failed to load accounts.')}</div>`;
    return;
  }

  const renderRows = (rows, type, cols) => {
    if (!rows || !rows.length) return '<div style="color:var(--text-muted); padding:4px 0;">None</div>';
    return `<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; margin-top:4px;">
      <thead><tr style="border-bottom:1px solid var(--border); text-align:left;">
        ${cols.map(c => `<th style="padding:4px 6px;">${c.label}</th>`).join('')}
        <th style="padding:4px 6px;">Action</th>
      </tr></thead>
      <tbody>
        ${rows.map(r => `<tr style="border-bottom:1px solid var(--border);">
          ${cols.map(c => `<td style="padding:4px 6px;">${escapeHtml(c.get(r) || '-')}</td>`).join('')}
          <td style="padding:4px 6px;">
            <button class="btn-danger btn-sm" onclick='dosResetAccountPin(${JSON.stringify(type)}, ${JSON.stringify(String(r.email || r.phone || r.lin || r.student_number || r.id))})'>Reset to 000000</button>
          </td>
        </tr>`).join('')}
      </tbody>
    </table></div>`;
  };

  body.innerHTML = `
    <div style="margin-bottom:12px;"><strong>DOS Accounts (${(data.dos || []).length})</strong>${renderRows(data.dos, 'STAFF', [
      { label: 'Name', get: r => r.name }, { label: 'Email', get: r => r.email }
    ])}</div>
    <div style="margin-bottom:12px;"><strong>Teachers (${(data.teachers || []).length})</strong>${renderRows(data.teachers, 'STAFF', [
      { label: 'Name', get: r => r.name }, { label: 'Email', get: r => r.email }
    ])}</div>
    <div style="margin-bottom:12px;"><strong>Parents (${(data.parents || []).length})</strong>${renderRows(data.parents, 'PARENT', [
      { label: 'Name', get: r => r.parent_name }, { label: 'Phone', get: r => r.phone }, { label: 'Email', get: r => r.email }
    ])}</div>
    <div><strong>Students (${(data.students || []).length})</strong>${renderRows(data.students, 'STUDENT', [
      { label: 'Name', get: r => `${r.first_name || ''} ${r.last_name || ''}`.trim() }, { label: 'LIN / No.', get: r => r.lin || r.student_number }, { label: 'Class', get: r => r.class_name }
    ])}</div>
  `;
}

async function dosResetAccountPin(overrideType, overrideIdentifier) {
  const account_type = overrideType || (document.getElementById('dos-reset-type')?.value || 'STAFF');
  const identifier = overrideIdentifier || (document.getElementById('dos-reset-identifier')?.value || '').trim();
  if (!identifier) return alert('Enter the email, phone number, or LIN of the account to reset.');
  if (!confirm(`Reset ${account_type} account (${identifier}) to default PIN 000000?`)) return;

  const res = await apiFetch('/api/school/users/reset-pin', {
    method: 'POST',
    body: JSON.stringify({ account_type, identifier })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not reset PIN.');
  alert(data.message || `Account reset to default PIN 000000.`);
}

async function dosGenerateStudentLoginReceipt(overrideStudentId) {
  const studentId = overrideStudentId || (document.getElementById('dos-receipt-student-id')?.value || '').trim();
  if (!studentId) return alert('Enter a Student ID to generate the login receipt.');
  const term = document.getElementById('dos-rep-term')?.value || 'End of Term';
  const year = document.getElementById('dos-rep-year')?.value || String(new Date().getFullYear());

  const res = await apiFetch(`/api/school/students/${encodeURIComponent(studentId)}/login-receipt?term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
  const r = await res.json();
  if (!res.ok) return alert(r.error || 'Could not generate student login receipt.');

  const win = window.open('', '_blank', 'width=520,height=640');
  if (!win) return alert('Please allow popups to view and print the login receipt.');
  win.document.write(`
    <!doctype html><html><head><title>Student Login Receipt - ${escapeHtml(r.student.name)}</title>
    <style>
      body { font-family: Arial, sans-serif; padding: 24px; color: #111827; }
      .box { border: 2px dashed #1e293b; border-radius: 12px; padding: 20px; max-width: 440px; margin: 0 auto; }
      .row { display: flex; justify-content: space-between; margin: 8px 0; font-size: 13px; }
      .label { color: #64748b; font-weight: bold; }
      .pin { font-size: 20px; font-weight: 900; letter-spacing: 3px; background: #f1f5f9; padding: 6px 12px; border-radius: 8px; display: inline-block; }
      @media print { .no-print { display: none; } }
    </style></head><body>
    <div class="box">
      <div style="text-align:center; margin-bottom:14px;">
        ${r.school_badge ? `<img src="${escapeHtml(r.school_badge)}" style="width:56px;height:56px;border-radius:12px;object-fit:cover;"><br>` : ''}
        <h2 style="margin:6px 0 2px;">${escapeHtml(r.school_name)}</h2>
        <div style="font-size:12px; color:#64748b;">End-of-Term Student Portal Login Receipt</div>
        <div style="font-size:11px; color:#64748b;">Receipt: ${escapeHtml(r.receipt_no)} | ${escapeHtml(r.term)} ${escapeHtml(r.year)}</div>
      </div>
      <div class="row"><span class="label">Student Name</span><span>${escapeHtml(r.student.name)}</span></div>
      <div class="row"><span class="label">Class</span><span>${escapeHtml(r.student.class_name || '-')}</span></div>
      <div class="row"><span class="label">LIN / Login ID</span><span><strong>${escapeHtml(r.student.lin || r.student.student_number)}</strong></span></div>
      <div class="row"><span class="label">Access</span><span>${escapeHtml(r.portal_access)}</span></div>
      <div class="row"><span class="label">Portal URL</span><span>${escapeHtml(r.login_url)}</span></div>
      <div style="text-align:center; margin:14px 0;">
        <div style="font-size:11px; color:#64748b; margin-bottom:4px;">DEFAULT PIN (CHANGE ON FIRST LOGIN)</div>
        <div class="pin">${escapeHtml(r.default_pin)}</div>
      </div>
      <div style="text-align:center; margin:12px 0;">
        <img alt="Gatepass Sign-Out QR" width="120" height="120" style="border:1px solid #cbd5e1; border-radius:8px; padding:4px;"
          src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(`${window.location.origin}/api/school/gatepass/scan?student_id=${r.student.id}&receipt=${encodeURIComponent(r.receipt_no)}&term=${encodeURIComponent(r.term)}`)}">
        <div style="font-size:10px; color:#64748b; margin-top:4px;">Scan at gate to log sign-out &amp; notify parent</div>
      </div>
      <p style="font-size:11px; color:#475569; text-align:center;">${escapeHtml(r.instructions)}</p>
      <div class="no-print" style="text-align:center; margin-top:16px;">
        <button onclick="window.print()" style="padding:8px 18px; background:#0f172a; color:#fff; border:none; border-radius:8px; cursor:pointer; font-weight:bold;">Print Receipt</button>
      </div>
    </div>
    </body></html>
  `);
  win.document.close();
}

async function dosAutoGenerate100PercentGatepasses() {
  const term = document.getElementById('dos-rep-term')?.value || 'Term 1';
  const year = document.getElementById('dos-rep-year')?.value || String(new Date().getFullYear());
  const res = await apiFetch(`/api/school/students/login-receipts/auto-100?term=${encodeURIComponent(term)}&year=${encodeURIComponent(year)}`);
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not auto-generate gatepasses.');
  const receipts = data.receipts || [];
  if (!receipts.length) return alert(`No students found with 100% fees paid for ${term} ${year}.`);

  const win = window.open('', '_blank', 'width=820,height=720');
  if (!win) return alert('Please allow popups to view and print the batch gatepasses.');
  win.document.write(`<!doctype html><html><head><title>100% Paid End-of-Term Gatepasses</title>
    <style>
      body { font-family: Arial, sans-serif; padding: 16px; color: #111827; }
      .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; }
      .card { border: 2px dashed #1e293b; border-radius: 10px; padding: 12px; page-break-inside: avoid; font-size: 12px; }
      .badge { display: inline-block; background: #10b981; color: #fff; padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: bold; }
      @media print { .no-print { display: none; } }
    </style></head><body>
    <div class="no-print" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
      <strong>${receipts.length} End-of-Term Gatepasses &amp; Login Receipts (${escapeHtml(term)} ${escapeHtml(year)})</strong>
      <button onclick="window.print()" style="padding:8px 16px; background:#0f172a; color:#fff; border:none; border-radius:8px; cursor:pointer;">Print All</button>
    </div>
    <div class="grid">
      ${receipts.map(r => `
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong>${escapeHtml(r.school_name)}</strong>
            <span class="badge">CLEARED 100%</span>
          </div>
          <div style="font-size:10px; color:#64748b; margin-bottom:6px;">Receipt/Gatepass: ${escapeHtml(r.receipt_no)}</div>
          <div><strong>Student:</strong> ${escapeHtml(r.student.name)}</div>
          <div><strong>Class:</strong> ${escapeHtml(r.student.class_name || '-')}</div>
          <div><strong>LIN / Login ID:</strong> <strong>${escapeHtml(r.student.lin)}</strong></div>
          <div><strong>Default PIN:</strong> <code>${escapeHtml(r.default_pin)}</code> (change on first login)</div>
          <div style="font-size:10px; color:#475569; margin-top:4px;">${escapeHtml(r.portal_access)}</div>
          <div style="text-align:center; margin-top:8px;">
            <img alt="Gatepass QR" width="92" height="92" style="border:1px solid #cbd5e1; border-radius:6px; padding:2px;"
              src="https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${encodeURIComponent(`${window.location.origin}/api/school/gatepass/scan?student_id=${r.student.id}&receipt=${encodeURIComponent(r.receipt_no)}&term=${encodeURIComponent(r.term)}`)}">
            <div style="font-size:9px; color:#64748b;">Scan to sign out &amp; notify parent</div>
          </div>
        </div>`).join('')}
    </div></body></html>`);
  win.document.close();
}

async function dosSubmitGatepassNoteAndReceipt() {
  const studentId = (document.getElementById('dos-receipt-student-id')?.value || '').trim();
  const note = (document.getElementById('dos-gatepass-note')?.value || '').trim();
  if (!studentId) return alert('Enter a Student ID.');
  if (note) {
    const term = document.getElementById('dos-rep-term')?.value || 'Term 1';
    const year = document.getElementById('dos-rep-year')?.value || String(new Date().getFullYear());
    const nRes = await apiFetch(`/api/school/students/${encodeURIComponent(studentId)}/gatepass-note`, {
      method: 'POST',
      body: JSON.stringify({ note, term, year })
    });
    const nData = await nRes.json();
    if (!nRes.ok) return alert(nData.error || 'Could not save Admin clearance note.');
    pushToastStack('Gatepass Note Sent', 'Clearance note sent to Admins.');
  }
  return dosGenerateStudentLoginReceipt(studentId);
}

async function loadAcademicCalendar() {
  try {
    const res = await apiFetch('/api/school/calendar');
    if (!res.ok) return;
    const d = await res.json();
    const c = d.calendar || {};
    const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v || ''; };
    set('cal-exam-start', c.exam_start);
    set('cal-exam-end', c.exam_end);
    set('cal-marking-start', c.marking_start);
    set('cal-marking-end', c.marking_end);
    set('cal-results-deadline', c.results_deadline);
    set('cal-results-mode', c.results_mode || 'END_OF_TERM');
    const cb = document.getElementById('cal-results-open');
    if (cb) cb.checked = c.results_open !== false;
    const st = document.getElementById('cal-status-text');
    if (st) {
      st.textContent = d.no_lessons_today
        ? `Status: ${d.is_exam_period ? 'EXAM PERIOD' : 'MARKING PERIOD'} (No Lessons Today) | Mode: ${d.results_mode}`
        : `Status: Normal Classes | Results Window: ${d.results_open ? 'OPEN' : 'CLOSED'} | Mode: ${d.results_mode}`;
    }
  } catch (e) {}
}

async function saveAcademicCalendar() {
  const payload = {
    exam_start: document.getElementById('cal-exam-start')?.value || '',
    exam_end: document.getElementById('cal-exam-end')?.value || '',
    marking_start: document.getElementById('cal-marking-start')?.value || '',
    marking_end: document.getElementById('cal-marking-end')?.value || '',
    results_deadline: document.getElementById('cal-results-deadline')?.value || '',
    results_mode: document.getElementById('cal-results-mode')?.value || 'END_OF_TERM',
    results_open: Boolean(document.getElementById('cal-results-open')?.checked)
  };
  const res = await apiFetch('/api/school/calendar', { method: 'POST', body: JSON.stringify(payload) });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not save academic calendar.');
  pushToastStack('Calendar Saved', data.message || 'Academic calendar updated.');
  loadAcademicCalendar();
}

async function dosDeleteStaffMember(id, name) {
  if (!confirm(`Delete staff/teacher login "${name}" permanently?`)) return;
  const res = await apiFetch(`/api/school/teachers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Could not delete staff member.');
  pushToastStack('Deleted', data.message || 'Staff login deleted.');
  if (typeof loadDosTeachers === 'function') loadDosTeachers();
}

async function checkDefaultPinStatus() {
  if (!localStorage.getItem('token')) return;
  try {
    const res = await apiFetch('/api/auth/pin-status');
    if (!res.ok) return;
    const data = await res.json();
    if (!data.must_change_pin) return;
    let newPin = '';
    while (!newPin) {
      const inp = prompt('Security Notice: Your account is using the default PIN (000000). Please enter a new PIN/password (at least 4 characters, different from 000000):');
      if (inp === null) return;
      const trimmed = String(inp).trim();
      if (trimmed.length < 4 || trimmed === '000000') {
        alert('PIN must be at least 4 characters and different from 000000.');
      } else {
        newPin = trimmed;
      }
    }
    const upd = await apiFetch('/api/auth/change-default-pin', {
      method: 'POST',
      body: JSON.stringify({ new_pin: newPin })
    });
    const updData = await upd.json();
    if (upd.ok) alert(updData.message || 'Your PIN has been updated.');
    else alert(updData.error || 'Could not update PIN.');
  } catch (e) {}
}

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    setTimeout(checkDefaultPinStatus, 800);
  });
}

