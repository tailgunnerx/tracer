const state = {
  token: localStorage.getItem('tracer_desk_token'),
  user: null,
  matters: [],
  tickets: [],
  billing: [],
  sows: [],
  clients: [],
  itTickets: [],
  itTemplates: [],
  templates: [],
  opsReport: null,
  directory: [],
  itLoadError: '',
  activeQuickView: 'all',
  selectedTicketId: null,
  canvasStages: [
    { id: 'intake', label: 'CPU Intake', owner: 'Intake' },
    { id: 'cpuboss', label: 'CPU Supervisor Verification', owner: 'Supervisor' },
    { id: 'ingest', label: '9-Stage ESI Ingestion', owner: 'eDiscovery Specialist' },
    { id: 'qa', label: 'Specialist QA Check', owner: 'QA Specialist' },
    { id: 'coord', label: 'Coordinator Release', owner: 'Project Coordinator' },
  ],
};

const STAGE_PALETTE = [
  { id: 'intake', label: 'CPU Intake & Instructions', owner: 'Intake' },
  { id: 'scan', label: 'Physical Media Scan / OCR', owner: 'Intake' },
  { id: 'cpuboss', label: 'CPU Supervisor QC Check', owner: 'Supervisor' },
  { id: 'ingest', label: '9-Stage ESI Vault Ingestion', owner: 'eDiscovery Specialist' },
  { id: 'image', label: 'TIFF Imaging & Slipsheeting', owner: 'eDiscovery Specialist' },
  { id: 'tag', label: 'Production Set Tagging', owner: 'Production Lead' },
  { id: 'counsel_qc', label: 'Counsel Pre-Production QC', owner: 'Counsel' },
  { id: 'prod_run', label: 'Production Burn & Load Files', owner: 'Production Lead' },
  { id: 'qa', label: 'Specialist QA Verification', owner: 'QA Specialist' },
  { id: 'coord', label: 'Coordinator Release', owner: 'Project Coordinator' },
];

const $ = (id) => document.getElementById(id);
const formatJobId = (id) => String(id || '');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

async function api(path, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(3)} GB`;
}

// Admin page tabs. A tab only shows when its section is allowed for this person, and the
// open tab is remembered for the rest of the visit.
const adminTabs = (() => {
  const bar = document.getElementById('admin-tabs');
  const tabs = bar ? [...bar.querySelectorAll('[data-admin-tab]')] : [];
  // A tab can own several sections (Job settings has Priority and Tags), so work with all of them.
  const panes = (tab) => [...document.querySelectorAll('[data-admin-pane="' + tab.dataset.adminTab + '"]')];
  function refresh() {
    if (!tabs.length) return;
    tabs.forEach((t) => { const p = panes(t); t.hidden = !p.length || p.every((x) => x.classList.contains('hidden')); });
    const want = sessionStorage.getItem('desk.adminTab') || 'people';
    const active = tabs.find((t) => t.dataset.adminTab === want && !t.hidden) || tabs.find((t) => !t.hidden);
    tabs.forEach((t) => {
      const on = t === active;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      panes(t).forEach((p) => p.classList.toggle('admin-pane-off', !on));
    });
  }
  tabs.forEach((t) => {
    t.onclick = () => openAdminPane(t.dataset.adminTab);
    t.onkeydown = (e) => {
      const shown = tabs.filter((x) => !x.hidden), at = shown.indexOf(t);
      const next = e.key === 'ArrowRight' ? shown[(at + 1) % shown.length] : e.key === 'ArrowLeft' ? shown[(at - 1 + shown.length) % shown.length] : null;
      if (next) { e.preventDefault(); next.focus(); }
    };
  });
  // The page code shows and hides sections by permission, so follow those changes.
  const watcher = new MutationObserver(refresh);
  tabs.forEach((t) => panes(t).forEach((p) => watcher.observe(p, { attributes: true, attributeFilter: ['class'] })));
  // These sections are always open, so their headings must not fold them away.
  document.querySelectorAll('.admin-pane > summary').forEach((s) => { s.tabIndex = -1; s.addEventListener('click', (e) => e.preventDefault()); });
  refresh();
  return { refresh };
})();

function formatUtc(iso) {
  if (!iso) return '—';
  return iso.replace('T', ' ').replace(/\.\d+(\+00:00|Z)$/, ' UTC').replace(/Z$/, ' UTC');
}

// Inactive jobs are kept out of state.tickets so every count, workload figure and queue ignores them;
// the Inactive view reads them from state.inactiveTickets.
function splitInactive(list) {
  state.inactiveTickets = (list || []).filter((t) => t.status === 'Inactive');
  return (list || []).filter((t) => t.status !== 'Inactive');
}
const findTicket = (id) => state.tickets.find((x) => x.ticket_id === id) || (state.inactiveTickets || []).find((x) => x.ticket_id === id);

function statusClass(s) {
  if (s === 'Closed') return 'badge-closed';
  if (s === 'In Progress') return 'badge-progress';
  if (s === 'On Hold') return 'badge-hold';
  if (s === 'Inactive') return 'badge-inactive';
  return 'badge-open';
}

// Job tags (the Priority field) are managed by admins in Settings; each carries a colour.
const FALLBACK_TAGS = [{ name: 'Standard', color: '#64748b' }, { name: 'Rush / Same-Day', color: '#c2410c' }];
const jobTags = () => (state.jobTags?.length ? state.jobTags : FALLBACK_TAGS);
const defaultTag = () => jobTags()[0].name;
const findTag = name => jobTags().find(tag => tag.name.toLowerCase() === String(name || '').toLowerCase());
// A tag's text is its colour darkened just enough to read on the light tint behind it, so any colour picked works.
function tagInk(hex) {
  const parts = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!parts) return hex;
  const [r, g, b] = parts.slice(1).map(v => parseInt(v, 16));
  const lum = (R, G, B) => [R, G, B].map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
  for (let k = 1; k > 0; k -= .04) {
    if (lum(r * k, g * k, b * k) <= .16) return '#' + [r, g, b].map(v => Math.round(v * k).toString(16).padStart(2, '0')).join('');
  }
  return '#000000';
}
const paintTagColor = (el, color) => { el.style.setProperty('--tag', color); el.style.setProperty('--tag-ink', tagInk(color)); };
function tagBadge(tag) {
  return `<span class="badge tag-badge" style="--tag:${tag.color};--tag-ink:${tagInk(tag.color)}">${escapeHtml(tag.name)}</span>`;
}
// The last circle in a colour list: a gradient that opens our own picker (with OK and Cancel) for any colour.
function customColorSwatch(tag, palette) {
  const custom = !palette.includes(tag.color);
  return `<button type="button" class="tag-swatch tag-custom${custom ? ' is-on' : ''}" style="--tag:${tag.color}" title="Pick any colour" aria-label="Pick a custom colour" aria-expanded="${!!tag.customOpen}"></button>`;
}
function colorPickerPanel(tag) {
  return `<div class="tag-picker" role="group" aria-label="Pick a custom colour">
    <div class="cp-area" tabindex="0" role="application" aria-label="Shade. Use the arrow keys to adjust."><span class="cp-handle"></span></div>
    <input type="range" class="cp-hue" min="0" max="360" aria-label="Hue" />
    <div class="cp-row">
      <span class="cp-chip" style="background:${tag.color}"></span>
      <input type="text" class="cp-hex" maxlength="7" spellcheck="false" aria-label="Colour as #rrggbb" value="${tag.color}" />
      <button type="button" class="btn-secondary btn-sm cp-cancel">Cancel</button>
      <button type="button" class="btn-primary btn-sm cp-ok">OK</button>
    </div>
  </div>`;
}
const hexToHsv = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  let h = 0;
  if (d) { h = (max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60; if (h < 0) h += 360; }
  return { h, s: max ? d / max : 0, v: max };
};
const hsvToHex = ({ h, s, v }) => {
  const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return '#' + [f(5), f(3), f(1)].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
};
// Opens the picker under a tag's colour list. The colour only sticks when OK is pressed; Cancel puts back the old one.
function wireCustomColor(row, tag, rerender) {
  const opener = row.querySelector('.tag-custom');
  if (!opener) return;
  opener.onclick = () => { if (!tag.customOpen) { tag.before = tag.color; tag.customOpen = true; rerender(); } };
  const panel = row.querySelector('.tag-picker');
  if (!panel) return;
  const area = panel.querySelector('.cp-area'), handle = panel.querySelector('.cp-handle'), hue = panel.querySelector('.cp-hue');
  const hexIn = panel.querySelector('.cp-hex'), chip = panel.querySelector('.cp-chip'), ok = panel.querySelector('.cp-ok');
  let hsv = hexToHsv(tag.color);
  const show = (hex, fromHex) => {
    tag.color = hex;
    area.style.setProperty('--h', Math.round(hsv.h));
    handle.style.left = hsv.s * 100 + '%';
    handle.style.top = (1 - hsv.v) * 100 + '%';
    hue.value = Math.round(hsv.h);
    chip.style.background = hex;
    if (!fromHex) hexIn.value = hex;
    paintTagColor(row.querySelector('.tag-swatch'), hex);
    const badge = row.querySelector('.tag-badge');
    if (badge) paintTagColor(badge, hex);
    paintTagColor(opener, hex);
  };
  const fromHsv = () => show(hsvToHex(hsv), false);
  const clamp = n => Math.min(1, Math.max(0, n));
  const aim = e => {
    const box = area.getBoundingClientRect();
    hsv.s = clamp((e.clientX - box.left) / box.width);
    hsv.v = 1 - clamp((e.clientY - box.top) / box.height);
    fromHsv();
  };
  area.onpointerdown = e => { area.setPointerCapture(e.pointerId); aim(e); };
  area.onpointermove = e => { if (e.buttons) aim(e); };
  area.onkeydown = e => {
    const step = e.shiftKey ? .1 : .02;
    const move = { ArrowLeft: ['s', -step], ArrowRight: ['s', step], ArrowUp: ['v', step], ArrowDown: ['v', -step] }[e.key];
    if (!move) return;
    e.preventDefault();
    hsv[move[0]] = clamp(hsv[move[0]] + move[1]);
    fromHsv();
  };
  hue.oninput = () => { hsv.h = +hue.value; fromHsv(); };
  hexIn.oninput = () => {
    const typed = hexIn.value.trim().toLowerCase();
    const hex = typed.startsWith('#') ? typed : '#' + typed;
    const good = /^#[0-9a-f]{6}$/.test(hex);
    hexIn.setAttribute('aria-invalid', String(!good));
    ok.disabled = !good;
    if (good) { hsv = hexToHsv(hex); show(hex, true); }
  };
  const close = keep => {
    if (!keep) tag.color = tag.before;
    tag.customOpen = false;
    tag.picking = keep ? false : true;
    rerender();
  };
  ok.onclick = () => close(true);
  panel.querySelector('.cp-cancel').onclick = () => close(false);
  panel.onkeydown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(false); }
    else if (e.key === 'Enter' && e.target === hexIn && !ok.disabled) { e.preventDefault(); close(true); }
  };
  show(tag.color, false);
}
// Options for a tag menu. A value no longer in the list (renamed or legacy) stays selectable on that job.
function tagOptions(selected = '') {
  const known = jobTags().map(tag => `<option value="${escapeHtml(tag.name)}" ${tag.name === selected ? 'selected' : ''}>${escapeHtml(tag.name)}</option>`);
  if (selected && !findTag(selected)) known.unshift(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}</option>`);
  return known.join('');
}
// Tags: free labels a team adds on top of Priority. A job can carry several, stored one per line.
const jobLabels = () => state.jobLabels || [];
const ticketTags = t => String(t?.tag || '').split('\n').map(s => s.trim()).filter(Boolean);
const TAGS_SHOWN = 2;
// Fixed-size cell: the first few tags, then a "+N" button that opens a window with every tag, so many tags never stretch the row.
function tagCell(t) {
  const tags = ticketTags(t);
  if (!tags.length) return '<span class="muted">-</span>';
  const more = tags.length - TAGS_SHOWN;
  return `<span class="tag-cell">${tags.slice(0, TAGS_SHOWN).map(labelBadge).join('')}${more > 0
    ? `<button type="button" class="tag-more" data-tag-more="${escapeHtml(t.ticket_id)}" aria-haspopup="dialog" title="Show all ${tags.length} tags" aria-label="Show all ${tags.length} tags">+${more}</button>` : ''}</span>`;
}
const findLabel = name => jobLabels().find(l => l.name.toLowerCase() === String(name || '').toLowerCase());
function labelBadge(name) {
  if (!name) return '<span class="muted">-</span>';
  const l = findLabel(name);
  return tagBadge({ name, color: l?.color || '#64748b' });
}
function paintLabelMenus() {
  const opts = jobLabels().map(l => `<option value="${escapeHtml(l.name)}">${escapeHtml(l.name)}</option>`).join('');
  const keep = (id, lead) => { const s = $(id); if (!s) return; const v = s.value; s.innerHTML = lead + opts; if ([...s.options].some(o => o.value === v)) s.value = v; };
  keep('nt-tag', '<option value="">No tag</option>');
  keep('filter-tag', '<option value="">All Tags</option><option value="__none">No tag</option>');
}
function paintTagMenus() {
  const fill = (id, lead = '') => {
    const select = $(id);
    if (!select) return;
    const value = select.value;
    select.innerHTML = lead + tagOptions();
    if ([...select.options].some(o => o.value === value)) select.value = value;
  };
  fill('nt-priority');
  fill('tpl-priority');
  fill('filter-priority', '<option value="">All Priorities</option>');
}

function priorityBadge(p) {
  const tag = findTag(p);
  if (tag) return tagBadge(tag);
  if (p === 'Court/SEC Deadline' || p === 'Critical Outage') return `<span class="badge badge-deadline">${escapeHtml(p)}</span>`;
  if (p === 'Rush / Same-Day') return `<span class="badge badge-rush">${escapeHtml(p)}</span>`;
  return `<span class="badge" style="background:#f3f4f6;color:#4b5563;">${escapeHtml(p || 'Standard')}</span>`;
}

function displayStatus(s) {
  return s === 'Closed' ? 'Completed' : (s || 'Open');
}

const ticketStages = [
  { key: 'cpuboss', label: 'Intake', owner: 'CPU Ticket Maker or CPU Supervisor' },
  { key: 'execution', label: 'Ingest', owner: 'eDiscovery Specialist or Discovery Production Lead', guidance: 'ingest_checks' },
  { key: 'qa', label: 'QC', owner: 'QA Specialist', guidance: 'qc_checks' },
];
// Due dates are stored as "YYYY-MM-DD", or "YYYY-MM-DDTHH:MM" when a time is set (local time).
function dueParts(v) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(v || '');
  return { date: m?.[1] || '', time: m?.[2] || '' };
}
function joinDue(date, time) { return date ? (time ? `${date}T${time}` : date) : ''; }
function dueMoment(v) {
  const { date, time } = dueParts(v);
  if (!date) return null;
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time ? time.split(':').map(Number) : [23, 59];
  return { at: new Date(y, mo - 1, d, h, mi), timed: !!time };
}
function formatDue(v) {
  const d = dueMoment(v);
  if (!d) return v || '';
  const day = d.at.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  return d.timed ? `${day}, ${d.at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : day;
}
// "Today", "In about 3 hours", "In 4 days", "Overdue by 2 days" and a tone for colour.
function dueCountdown(v, now = new Date()) {
  const d = dueMoment(v);
  if (!d) return null;
  const H = 3600e3, D = 24 * H, ms = d.at - now, abs = Math.abs(ms);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const startOf = x => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const days = Math.round((startOf(d.at) - startOf(now)) / D);
  if (ms < 0) {
    const text = d.timed && abs < H ? `Overdue by ${plural(Math.max(1, Math.round(abs / 60000)), 'minute')}`
      : d.timed && abs < 48 * H ? `Overdue by about ${plural(Math.round(abs / H), 'hour')}`
      : `Overdue by ${plural(Math.max(1, -days), 'day')}`;
    return { text, tone: 'overdue' };
  }
  if (!d.timed) return { text: days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `In ${plural(days, 'day')}`, tone: days <= 1 ? 'soon' : 'later' };
  const text = ms < H ? `In about ${plural(Math.max(1, Math.round(ms / 60000)), 'minute')}`
    : ms < 48 * H ? `In about ${plural(Math.round(ms / H), 'hour')}`
    : `In ${plural(days, 'day')}`;
  return { text, tone: ms < D ? 'soon' : 'later' };
}
const DUE_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';
function dueLine(v) {
  const c = dueCountdown(v);
  if (!c) return `<div class="issue-due is-none">${DUE_ICON}<span>No due date</span></div>`;
  return `<div class="issue-due is-${c.tone}" data-due="${escapeHtml(v)}">${DUE_ICON}<span>Due ${escapeHtml(formatDue(v))}</span><strong>${escapeHtml(c.text)}</strong></div>`;
}
// Keep countdowns current while a job stays open.
setInterval(() => document.querySelectorAll('.issue-due[data-due]').forEach(el => {
  const c = dueCountdown(el.dataset.due);
  if (!c) return;
  el.className = `issue-due is-${c.tone}`;
  el.querySelector('strong').textContent = c.text;
}), 60000);

// Task IDs are the job number followed by the stage number, with no separator: job 1001's Intake is 100101.
const taskId=(job,phase)=>formatJobId(job)+({cpuboss:'01',execution:'02',qa:'03'})[phase];
const ticketGroups = [
  ...ticketStages,
  { key: 'closure', label: 'Awaiting closure' },
  { key: 'closed', label: 'Completed' },
];
const phaseStatuses = ['Not started', 'In progress', 'On hold', 'Completed'];
const phaseClass = s => s === 'Completed' ? 'badge-closed' : s === 'In progress' ? 'badge-progress' : s === 'On hold' ? 'badge-hold' : 'badge-idle';

function ticketStageInfo(t) {
  const pending = ticketStages.filter(stage => !t['phase_' + stage.key + '_by']);
  const total = ticketStages.length;
  const done = total - pending.length;
  const current = pending[0];
  const phaseStatus = current ? (t.phase_status || 'Not started') : 'Completed';
  const awaitingApproval = t.approval_status === 'Pending Approval' && current?.key === 'execution';
  const stageLabel = t.status === 'Closed' ? 'Completed' : current
    ? current.label + ' · ' + phaseStatus + (awaitingApproval ? ' · Pending approval' : '')
    : 'Awaiting closure';
  return {
    done, total, pct: Math.round(done / total * 100), stageLabel, phaseStatus, current,
    stageKey: t.status === 'Closed' ? 'closed' : current?.key || 'closure',
  };
}

function pendingQcOrClosure(ticket) {
  return ['qa', 'closure'].includes(ticketStageInfo(ticket).stageKey);
}

// A person's own name, without any bracketed tag after it ("Morgan Vance (@pm)" is just "Morgan Vance").
function plainName(name) { return String(name || '').replace(/\s*\([^)]*\)\s*$/, '').trim(); }
// People are shown by name, never by email.
function personName(email) {
  if (!email) return '';
  const person = (state.directory || []).find((u) => u.email === email);
  return plainName(person?.display_name) || email;
}
function initialsOfName(name) {
  const parts = plainName(name || '?').replace(/@.*$/, '').trim().split(/[\s._-]+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : (parts[0] || '?')[1] || '')).toUpperCase();
}
function initials(email) {
  const name = (email || '?').split('@')[0];
  return name.slice(0, 2).toUpperCase();
}

function closeFlyouts() {
  document.querySelectorAll('.rail-btn[aria-expanded="true"]').forEach((btn) => {
    $(btn.getAttribute('aria-controls')).classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
  });
}

const tabRail = {
  files: 'workspace', time: 'workspace', requests: 'workspace', templates: 'workspace', clients: 'workspace',
  sows: 'accounting', billing: 'accounting', 'client-new': 'workspace',
};

// Every screen that is not one of the main tabs opens as its own tab in the strip beside the open jobs.
var panelTabs = [];      // ids: 'sows', 'billing', 'audit', 'admin:<pane>'
var tabOrder = [];       // strip order: 'j:<job>', 'c:<new client tab>', 'p:<panel>'
var activePanel = null;  // the panel tab being shown, if any
var stripReady = false;
const PANEL_INFO = {
  sows: { label: 'SOWs', tab: 'sows', rail: 'accounting' },
  billing: { label: 'Billing', tab: 'billing', rail: 'accounting' },
  audit: { label: 'Audit', tab: 'reports', rail: 'audit' },
};
const adminPane = () => sessionStorage.getItem('desk.adminTab') || 'people';
function panelInfo(id) {
  if (PANEL_INFO[id]) return PANEL_INFO[id];
  if (typeof id === 'string' && id.startsWith('admin:')) {
    const pane = id.slice(6), button = document.querySelector('[data-admin-tab="' + pane + '"]');
    if (!button) return null;
    return { label: 'Admin · ' + button.textContent.trim().replace(/\s+/g, ' '), tab: 'directory', rail: 'directory', pane };
  }
  return null;
}
// The strip tab a destination belongs to, or null for the main tabs along the top.
function panelIdFor(tabName, rail) {
  if (tabName === 'sows' || tabName === 'billing') return tabName;
  if (tabName === 'reports' && rail === 'audit') return 'audit';
  if (tabName === 'directory') return 'admin:' + adminPane();
  return null;
}
function addPanelTab(id) {
  if (!panelInfo(id) || panelTabs.includes(id)) return;
  panelTabs.push(id);
  if (stripReady) persistOpenTicketTabs();
}
// Admin panels open as their own tabs too. Moving between them keeps whatever is typed in each one.
function openAdminPane(pane) {
  sessionStorage.setItem('desk.adminTab', pane);
  if ($('tab-directory').classList.contains('hidden')) return switchTab('directory', 'directory');
  activePanel = 'admin:' + pane;
  addPanelTab(activePanel);
  adminTabs.refresh();
  renderOpenTicketTabs(state.selectedTicketId);
}
function showPanel(id) {
  const info = panelInfo(id);
  if (!info) return;
  if (info.pane) return openAdminPane(info.pane);
  switchTab(info.tab, info.rail);
}

let queueScrollTop = 0;
// A small count on the Jobs tab for jobs that appeared while you were somewhere else, so a new
// job is noticed even when it was not assigned to you. It clears when you open Jobs.
const jobsBadge = (() => {
  let seen = null;
  const button = () => document.querySelector('[data-wtab="requests"]');
  const onJobs = () => !$('tab-requests')?.classList.contains('hidden');
  function paint(count) {
    const b = button();
    if (!b) return;
    let pill = b.querySelector('.wtab-new');
    if (!count) { pill?.remove(); b.removeAttribute('data-new'); return; }
    if (!pill) { pill = document.createElement('span'); pill.className = 'wtab-new'; b.append(pill); }
    pill.textContent = count > 99 ? '99+' : String(count);
    b.dataset.new = count;
    b.setAttribute('aria-label', `Jobs, ${count} new`);
  }
  // `list` is every job currently known (the loaded list, or a fresher one from the server).
  function update(list) {
    if (!state.user) return;
    if (!seen) { seen = new Set(list.map(t => t.ticket_id)); return; }
    if (onJobs()) { list.forEach(t => seen.add(t.ticket_id)); paint(0); return; }
    paint(list.filter(t => !seen.has(t.ticket_id)).length);
  }
  function viewed() { if (seen) state.tickets.forEach(t => seen.add(t.ticket_id)); paint(0); }
  function reset() { seen = null; paint(0); }
  return { update, viewed, reset };
})();

function switchTab(tabName, rail = tabRail[tabName] || tabName, ticketId = null) {
  if (tabName !== 'dashboard') dashboardLayout.leave();
  closeFlyouts();
  const requests = $('tab-requests');
  if (!requests.classList.contains('hidden') && !state.selectedTicketId) {
    queueScrollTop = requests.scrollTop;
  }
  state.selectedTicketId = ticketId;
  document.querySelectorAll('.rail-btn').forEach((b) => {
    const current = b.dataset.rail === rail;
    b.classList.toggle('active', current);
    if (current) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.wtab[data-wtab]').forEach((b) => {
    b.classList.toggle('active', rail !== 'audit' && b.dataset.wtab === tabName);
  });
  document.querySelector('.wtab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  document.querySelectorAll('.chrome-ticket-tab.active').forEach((tab) => {
    tab.classList.remove('active');
    tab.querySelector('.chrome-tab-label').removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel:not(#tab-it)').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + tabName));
  if (tabName === 'directory') {
    $('st-settings').classList.toggle('hidden', !isDeskAdmin());
    if (isDeskAdmin()) renderStorage();
    $('jt-settings').classList.toggle('hidden', !isDeskAdmin());
    $('jl-settings').classList.toggle('hidden', !isDeskAdmin());
    $('rl-settings').classList.toggle('hidden', !isDeskAdmin());
    if (isDeskAdmin()) { loadCharts(); loadRoles(); }
    if (isDeskAdmin()) { labelDraft = jobLabels().map(l => ({ ...l, from: l.name })); renderLabelEditor(); }
    if (isDeskAdmin()) { tagDraft = jobTags().map(tag => ({ ...tag, from: tag.name })); renderTagEditor(); }
    timePreview.settings();
    deskFiles.settings();
    adminTabs.refresh();
  }
  if (tabName === 'files') deskFiles.open();
  else deskFiles.clear();
  if (tabName === 'time') timePreview.draw();
  if (tabName === 'requests') jobsBadge.viewed();
  if (tabName === 'reports') {
    renderOpsWeeklyChanges();
    // Audit is a shortcut into the same scrolling panel as Reports.
    const reports = $('tab-reports');
    reports.scrollLeft = 0;
    reports.scrollTop = rail === 'audit'
      ? reports.scrollTop + $('audit-trail').getBoundingClientRect().top - reports.getBoundingClientRect().top
      : 0;
  }
  requests.classList.toggle('ticket-open', Boolean(ticketId));
  $('queue-shell').classList.toggle('hidden', Boolean(ticketId));
  $('issue-shell').classList.toggle('hidden', !ticketId);
  if (tabName === 'requests') requests.scrollTop = ticketId ? 0 : queueScrollTop;
  activePanel = panelIdFor(tabName, rail);
  if (activePanel) addPanelTab(activePanel);
  if (stripReady) renderOpenTicketTabs(ticketId);
}

// Client IDs are numbers only. Older records saved as "CLI-001" show just their number.
const clientNumber = (id) => String(id ?? '').replace(/\D/g, '') || String(id ?? '');
const matterLabel = (m) => `${m.name} (#${m.matter_code})`;
const matterNameOf = (code) => state.matters.find((m) => String(m.matter_code) === String(code))?.name || '';
// The box next to the matter list: type a name or a number and the list follows.
function syncMatterFind() {
  const code = $('filter-matter').value, m = state.matters.find((x) => String(x.matter_code) === String(code));
  $('filter-matter-find').value = m ? matterLabel(m) : '';
}
function findMatterFromText() {
  const text = $('filter-matter-find').value.trim().toLowerCase().replace(/^#/, '');
  const select = $('filter-matter');
  let code = '';
  if (text) {
    const exact = state.matters.find((m) => matterLabel(m).toLowerCase() === text || String(m.matter_code).toLowerCase() === text || (m.name || '').toLowerCase() === text);
    const partial = state.matters.filter((m) => (m.name || '').toLowerCase().includes(text) || String(m.matter_code).toLowerCase().includes(text));
    const hit = exact || (partial.length === 1 ? partial[0] : null);
    if (!hit) return;
    code = String(hit.matter_code);
  }
  if (select.value !== code) { select.value = code; select.dispatchEvent(new Event('change', { bubbles: true })); }
}
function renderMatters() {
  const filter = $('filter-matter');
  const previous = filter.value;
  // Matters are listed by name, with the number after it, because people remember names.
  const byName = state.matters.slice().sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base', numeric: true }));
  const options = byName
    .map((m) => `<option value="${escapeHtml(m.matter_code)}">${escapeHtml(matterLabel(m))}</option>`)
    .join('');
  filter.innerHTML = `<option value="">All Matters (${state.matters.length})</option>` + options;
  if (state.matters.some((m) => m.matter_code === previous)) filter.value = previous;
  $('matter-find-list').innerHTML = byName.map((m) => `<option value="${escapeHtml(matterLabel(m))}"></option>`).join('');
  syncMatterFind();
  const draftMatter = $('nt-matter').value;
  $('nt-matter').innerHTML = options;
  if (ticketDraft && draftMatter) $('nt-matter').value = draftMatter;
  const sowSelect = $('sow-matter');
  if (sowSelect) {
    sowSelect.innerHTML = state.matters
      .map((m) => `<option value="${escapeHtml(m.matter_code)}">#${escapeHtml(m.matter_code)} — ${escapeHtml(m.name)} (${escapeHtml(m.client)})</option>`)
      .join('');
  }
}

function resolveAssignee(input) {
  const query=input.value.trim().toLowerCase();
  if (!query || query==='unassigned') return input.value='';
  const matches=state.directory.filter(u=>u.desk_access && [u.email,u.display_name].some(v=>v?.toLowerCase()===query));
  if (matches.length===1) return input.value=matches[0].email;
  input.setCustomValidity('Select a Desk user by name or email, or clear to leave unassigned.');
  input.reportValidity();
  return null;
}
$('nt-assignee').oninput=e=>e.target.setCustomValidity('');
function populateAssigneeDropdowns() {
  const eligible = state.directory.filter((u) => u.desk_access || u.discovery_access);
  $('desk-assignees').replaceChildren(...eligible.filter(u=>u.desk_access).map(u=>new Option(u.display_name+' · '+u.role,u.email)));
  const ntTpl = $('nt-template');
  if (ntTpl) {
    const previous = ntTpl.value;
    ntTpl.innerHTML =
      `<option value="">Custom / Ad-Hoc Request</option>` +
      state.templates.map((t) => `<option value="${escapeHtml(t.template_id)}">${escapeHtml(t.name)} (${escapeHtml(t.category)})</option>`).join('');
    if (ticketDraft && previous) ntTpl.value = previous;
    if(selectedDrop) syncSource();
  }
}

function renderBarChart(containerId, items, formatter) {
  const el = $(containerId);
  if (!el) return;
  if (!items.length) {
    el.innerHTML = `<div class="muted" style="font-size:12.5px;">No data yet.</div>`;
    return;
  }
  const max = Math.max(...items.map((x) => x.val), 1);
  el.innerHTML = items
    .map(
      (x) => `
      <div class="ops-bar-row">
        <div class="ops-bar-head"><span>${x.label}</span><strong>${formatter(x.val)}</strong></div>
        <div class="ops-bar-track"><div class="ops-bar-fill" style="width:${Math.max(4, Math.round((x.val / max) * 100))}%"></div></div>
      </div>`
    )
    .join('');
}

function renderSvgDonut(containerId, items) {
  const el = $(containerId);
  if (!el) return;
  const total = items.reduce((s, x) => s + x.val, 0);
  if (!total) {
    el.innerHTML = `<div class="muted" style="font-size:12.5px;">No data yet.</div>`;
    return;
  }
  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = items
    .filter((x) => x.val > 0)
    .map((x) => {
      const len = (x.val / total) * c;
      const svg = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${x.color}" stroke-width="15" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 70 70)" />`;
      offset += len;
      return svg;
    })
    .join('');
  el.innerHTML = `
    <svg width="140" height="140" viewBox="0 0 140 140" aria-hidden="true">
      <circle cx="70" cy="70" r="${r}" fill="none" stroke="#eef2f6" stroke-width="15" />
      ${arcs}
      <text x="70" y="68" text-anchor="middle" font-size="18" font-weight="800" fill="#111827">${total}</text>
      <text x="70" y="84" text-anchor="middle" font-size="10.5" fill="#6b7280">Total</text>
    </svg>
    <div class="donut-legend">
      ${items
        .map(
          (x) => `<div class="donut-legend-row">
            <span><span class="donut-swatch" style="background:${x.color};"></span>${x.label}</span>
            <strong>${x.val}</strong>
          </div>`
        )
        .join('')}
    </div>
  `;
}

// Panels stay mounted on a hidden shelf so data refreshes work even while editing.
const dashboardLayout = (() => {
  const board = $('dash-board');
  const shelf = $('dash-shelf');
  const panels = new Map([...document.querySelectorAll('#tab-dashboard [data-panel]')]
    .map(panel => [panel.dataset.panel, panel]));
  const defaults = [...board.children].map(panel => panel.dataset.panel);
  let key, saved = defaults, draft = null, dragging = null;
  const title = id => panels.get(id).getAttribute('aria-label');

  function controls(id, index) {
    const tools = document.createElement('div');
    tools.className = 'dash-move';
    tools.innerHTML = `
      <span draggable="true" data-drag title="Drag ${title(id)}">
        <svg width="16" height="18" viewBox="0 0 16 18" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M5 4h0M11 4h0M5 9h0M11 9h0M5 14h0M11 14h0"/></svg>
        ${title(id)}
      </span>
      <button type="button" data-move="up" aria-label="Move ${title(id)} earlier" ${index === 0 ? 'disabled' : ''}>↑</button>
      <button type="button" data-move="down" aria-label="Move ${title(id)} later" ${index === draft.length - 1 ? 'disabled' : ''}>↓</button>
      <button type="button" data-hide aria-label="Hide ${title(id)}" ${draft.length === 1 ? 'disabled' : ''}>Hide</button>`;
    return tools;
  }
  function display() {
    const layout = draft || saved;
    $('dash-edit').hidden = !!draft;
    $('dash-actions').hidden = $('dash-tools').hidden = !draft;
    $('dash-error').textContent = '';
    $('dash-add').replaceChildren();
    board.classList.toggle('editing', !!draft);
    for (const [id, panel] of panels) {
      panel.querySelector('.dash-move')?.remove();
      if (layout.includes(id)) continue;
      shelf.append(panel);
      if (draft) {
        const add = document.createElement('button');
        add.type = 'button';
        add.dataset.add = id;
        add.className = 'btn-secondary btn-sm';
        add.textContent = '+ ' + title(id);
        $('dash-add').append(add);
      }
    }
    layout.forEach((id, index) => {
      const panel = panels.get(id);
      if (draft) panel.prepend(controls(id, index));
      board.append(panel);
    });
  }
  function sync() {
    const userKey = 'desk.dashboard.v1.' + state.user?.email;
    if (key === userKey) return;
    key = userKey;
    draft = null;
    saved = defaults;
    try {
      const ids = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(ids)) {
        const valid = [...new Set(ids.filter(id => panels.has(id)))];
        if (valid.length) saved = valid;
      }
    } catch { /* Use the default layout when local preferences are unavailable. */ }
    display();
  }
  function stopDrag() {
    dragging = null;
    board.querySelectorAll('.dash-target').forEach(el => el.classList.remove('dash-target'));
  }
  function leave() {
    if (!draft) return;
    stopDrag();
    draft = null;
    display();
  }
  $('dash-edit').onclick = () => {
    sync();
    draft = saved.slice();
    display();
    $('dash-save').focus();
  };
  $('dash-cancel').onclick = () => { leave(); $('dash-edit').focus(); };
  $('dash-reset').onclick = () => {
    if (!draft) return;
    draft = defaults.slice();
    display();
  };
  $('dash-save').onclick = () => {
    if (!draft) return;
    try { localStorage.setItem(key, JSON.stringify(draft)); }
    catch {
      $('dash-error').textContent = 'Could not save this layout. Enable site storage or cancel your edits.';
      return;
    }
    saved = draft;
    leave();
    $('dash-edit').focus();
  };
  $('dash-add').onclick = event => {
    const id = event.target.dataset.add;
    if (!draft || !panels.has(id) || draft.includes(id)) return;
    draft.push(id);
    display();
    panels.get(id).querySelector('[data-move="up"]').focus();
  };
  function move(id, index) {
    if (!draft || !draft.includes(id) || index < 0 || index >= draft.length) return;
    draft.splice(draft.indexOf(id), 1);
    draft.splice(index, 0, id);
    display();
  }
  board.addEventListener('click', event => {
    const button = event.target.closest('.dash-move button');
    if (!draft || !button) return;
    const panel = button.closest('[data-panel]');
    const id = panel.dataset.panel;
    const index = draft.indexOf(id);
    if (button.hasAttribute('data-hide')) {
      if (draft.length === 1) return;
      draft.splice(index, 1);
      display();
      $('dash-add').querySelector(`[data-add="${id}"]`).focus({preventScroll:true});
    } else {
      const direction = button.dataset.move;
      move(id, index + (direction === 'up' ? -1 : 1));
      const next = panel.querySelector(`[data-move="${direction}"]`);
      (next.disabled ? panel.querySelector('[data-move]:enabled') : next)?.focus();
    }
  });
  board.addEventListener('dragstart', event => {
    if (!draft || !event.target.closest('[data-drag]')) return;
    dragging = event.target.closest('[data-panel]').dataset.panel;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', dragging);
  });
  board.addEventListener('dragover', event => {
    if (!draft || !dragging) return;
    event.preventDefault();
    const target = event.target.closest('[data-panel]');
    board.querySelectorAll('.dash-target').forEach(el => el.classList.remove('dash-target'));
    if (target && target.dataset.panel !== dragging) target.classList.add('dash-target');
  });
  board.addEventListener('drop', event => {
    if (!draft || !dragging) return;
    event.preventDefault();
    const target = event.target.closest('[data-panel]');
    if (target) move(dragging, draft.indexOf(target.dataset.panel));
    stopDrag();
  });
  board.addEventListener('dragend', stopDrag);
  return {sync, leave};
})();

function dashboardBars(id, entries) {
  const max = Math.max(1, ...entries.map(row => row.val));
  $(id).innerHTML = entries.map(row => `<div>
    <span title="${escapeHtml(row.label)}">${escapeHtml(row.label)}</span>
    <span class="dash-track"><span style="width:${100 * row.val / max}%;background:${row.color}"></span></span>
    <strong>${row.val}</strong>
  </div>`).join('') || '<p class="muted">No active jobs.</p>';
}

function renderDashboard() {
  const tickets = state.tickets;
  const openOnly = tickets.filter((t) => t.status === 'Open').length;
  const inProg = tickets.filter((t) => t.status === 'In Progress').length;
  const closedCount = tickets.filter((t) => t.status === 'Closed').length;
  const openCount = openOnly + inProg;
  const qaPending = tickets.filter(pendingQcOrClosure).length;
  dashboardLayout.sync();
  const kpis = state.opsReport?.company_kpis;
  const revenue = kpis?.total_estimated_revenue;
  const stats = [
    ['Active jobs', openCount, `${closedCount} closed`, 'M4 7h16v13H4zM9 7V4h6v3M4 12h16M12 11v3'],
    ['QC or closure', qaPending, 'Awaiting review', 'M5 4h14v16H5zM8 12l3 3 5-6'],
    ['Matters', state.matters.length, 'Synced with Discovery', 'M3 5h7l2 3h9v12H3zM3 11h18'],
    ['Active SOWs', kpis?.active_sows ?? state.sows.filter(s => s.status === 'Active').length, 'Client agreements', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6M14 3v5h5'],
    ['Est. revenue', revenue == null ? '—' : Number(revenue).toLocaleString('en-US', {style:'currency', currency:'USD'}), 'Based on SOW rates', 'M12 2v20M17 6H9a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6H6'],
  ];
  $('dash-kpis').innerHTML = stats.map(([label, value, note, path]) => `
    <div class="dash-kpi">
      <div class="dash-stat-label">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>
        ${label}
      </div>
      <strong>${escapeHtml(value)}</strong>
      <small>${note}</small>
    </div>`).join('');

  renderSvgDonut('dash-status-donut', [
    { label: 'Open', val: openOnly, color: '#285cdb' },
    { label: 'In progress', val: inProg, color: '#eea135' },
    { label: 'Completed', val: closedCount, color: '#11988c' },
  ]);
  const active = tickets.filter(t => t.status !== 'Closed');
  const byAssignee = new Map(), stages = new Map(), priorities = new Map();
  const count = (group, key) => group.set(key, (group.get(key) || 0) + 1);
  for (const t of active) {
    count(byAssignee, t.assignee_email || '');
    count(priorities, t.priority || 'Standard');
  }
  tickets.forEach(t => count(stages, ticketStageInfo(t).stageKey));
  dashboardBars('dash-workload', [...byAssignee].sort((a,b) => b[1] - a[1]).map(([email,val]) => ({
    label: email ? personName(email) : 'Unassigned', val, color: email ? '#285cdb' : '#e19a2c',
  })));
  dashboardBars('dash-stages', ticketGroups.map(group => ({
    label: group.label, val: stages.get(group.key) || 0, color: '#0d9689',
  })));
  dashboardBars('dash-priority', Array.from(priorities, ([label,val]) => ({
    label, val, color: label === 'Standard' ? '#285cdb' : '#dd8522',
  })));

  const due = active.filter(t => /^\d{4}-\d{2}-\d{2}$/.test(t.due_date) && Number.isFinite(Date.parse(t.due_date)))
    .sort((a,b) => a.due_date.localeCompare(b.due_date));
  const today = new Date().setHours(0,0,0,0);
  $('dash-deadlines').innerHTML = due.map(t => {
    const day = new Date(t.due_date + 'T00:00:00');
    const label = day.toLocaleDateString('en-US', {month:'short',day:'numeric',year:day.getFullYear() === new Date(today).getFullYear() ? undefined : 'numeric'});
    return `<button type="button" data-due-job="${escapeHtml(t.ticket_id)}">
      <span>#${escapeHtml(formatJobId(t.ticket_id))}</span><strong>${escapeHtml(t.title)}</strong>
      <time datetime="${t.due_date}" class="${day < today ? 'late' : ''}">${day < today ? 'Overdue · ' : ''}${+day === today ? 'Today' : label}</time>
    </button>`;
  }).join('') || '<p class="muted">No active jobs with due dates.</p>';
  $('dash-deadlines').onclick = event => {
    const button = event.target.closest('[data-due-job]');
    if (button) openTicketIssue(button.dataset.dueJob);
  };

  const tbody = $('dash-recent-tbody');
  tbody.innerHTML = tickets.slice(0, 8).length
    ? tickets
        .slice(0, 8)
        .map((t) => {
          const st = ticketStageInfo(t);
          return `<tr data-open-tkt="${t.ticket_id}" style="cursor:pointer;">
            <td><span class="job-id-row"><strong>${formatJobId(t.ticket_id)}</strong>${jobMenuButton(t.ticket_id)}</span></td>
            <td>${escapeHtml(t.title)}</td>
            <td>${matterNameOf(t.matter_code) ? `<strong>${escapeHtml(matterNameOf(t.matter_code))}</strong><div class="queue-matter">#${escapeHtml(t.matter_code)}</div>` : `#${escapeHtml(t.matter_code)}`}</td>
            <td>${priorityBadge(t.priority)}</td>
            <td>${assignment(t)}</td>
            <td>${escapeHtml(st.stageLabel)} (${st.done}/${st.total})</td>
            <td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="7" class="muted">No jobs yet.</td></tr>`;

  tbody.querySelectorAll('tr[data-open-tkt]').forEach((row) => {
    row.addEventListener('click', () => openTicketIssue(row.dataset.openTkt));
  });
}

function assignment(t) {
  if(t.assignee_email) { const who=personName(t.assignee_email); return `<span class="avatar-chip" title="${escapeHtml(t.assignee_email)}"><span class="avatar-dot">${initialsOfName(who)}</span>${escapeHtml(who)}</span>`; }
  // Assigning is done from the job's right-click menu, so nothing here can be clicked by accident.
  return '<span class="muted">Unassigned</span>';
}

function getFilteredTickets() {
  $('q-pill-inactive')?.classList.toggle('hidden', !canMakeInactive());
  const q = ($('filter-search')?.value || '').trim().toLowerCase();
  const matter = $('filter-matter').value;
  const st = $('filter-status')?.value || '';
  const cat = $('filter-category')?.value || '';
  const pri = $('filter-priority')?.value || '';
  const tagF = $('filter-tag')?.value || '';
  const asg = $('filter-assignee')?.value || '';
  const rows = (state.activeQuickView === 'inactive' ? (state.inactiveTickets || []) : state.tickets).filter((t) => {
    if (matter && t.matter_code !== matter) return false;
    if (state.activeQuickView === 'active' && t.status === 'Closed') return false;
    if (state.activeQuickView === 'closed' && t.status !== 'Closed') return false;
    if (state.activeQuickView === 'ready' && !(t.can_update_phase || t.can_approve || t.can_close)) return false;
    if (state.activeQuickView === 'unassigned' && (t.assignee_email || t.status==='Closed')) return false;
    if (state.activeQuickView === 'mine' && t.assignee_email !== state.user?.email) return false;
    if (state.activeQuickView === 'qa' && !pendingQcOrClosure(t)) return false;
    if (state.wlFilter && state.wlFilter.view === state.activeQuickView && !state.wlFilter.test(t)) return false;
    if (st && t.status !== st) return false;
    if (cat && t.category !== cat) return false;
    if (pri && t.priority !== pri) return false;
    if (tagF === '__none' ? !!t.tag : (tagF && !ticketTags(t).includes(tagF))) return false;
    if (asg) {
      const person = state.directory.find(u => u.email === t.assignee_email);
      const who = `${t.assignee_email || ''} ${person?.display_name || ''}`.toLowerCase();
      if (!who.includes(asg.toLowerCase())) return false;
    }
    if (q) {
      const hay = `${matterNameOf(t.matter_code)} ${ticketStages.map(stage=>'#'+taskId(t.ticket_id,stage.key)).join(' ')} ${t.ticket_id} ${t.title} ${t.matter_code} ${t.carrier_tracking} ${t.evidence_seal_no} ${t.billing_code} ${t.box_id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  // Clicking the "Summary & Matter" heading sorts by matter name (and again for the reverse).
  const dir = state.queueSort;
  if (dir) {
    const sign = dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => sign * matterNameOf(a.matter_code).localeCompare(matterNameOf(b.matter_code), undefined, { sensitivity: 'base', numeric: true }) || String(a.ticket_id).localeCompare(String(b.ticket_id), undefined, { numeric: true }));
  }
  return rows;
}

function renderQueue() {
  workloadRefresh?.();
  const filtered = getFilteredTickets();
  const sortHead = $('queue-sort-matter');
  if (sortHead) sortHead.setAttribute('aria-sort', state.queueSort === 'asc' ? 'ascending' : state.queueSort === 'desc' ? 'descending' : 'none');
  $('badge-requests').textContent = state.tickets.length;

  // Table View
  const tbody = $('queue-tbody');
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted">No jobs match the current filters.</td></tr>`;
  } else {
    tbody.innerHTML = filtered
      .map((t) => {
        const st = ticketStageInfo(t);
        return `<tr data-open-tkt="${t.ticket_id}">
          <td><span class="job-id-row"><strong>${formatJobId(t.ticket_id)}</strong>${jobMenuButton(t.ticket_id)}</span></td>
          <td>
            <div style="font-weight:600;color:var(--text);">${escapeHtml(t.title)}</div>
            <div class="queue-matter">${matterNameOf(t.matter_code) ? `<strong>${escapeHtml(matterNameOf(t.matter_code))}</strong> · ` : ''}#${escapeHtml(t.matter_code)}${t.box_id ? ` · Box ${escapeHtml(t.box_id)}` : ''}</div>
          </td>
          <td>${t.category}</td>
          <td>${tagCell(t)}</td>
          <td>${priorityBadge(t.priority)}</td>
          <td>${assignment(t)}</td>
          <td>
            <div class="queue-phase">${escapeHtml(st.stageLabel)}</div>
            <div class="prog-wrap">
              <div class="prog-bar"><div class="prog-fill ${st.done === st.total ? 'done' : ''}" style="width:${st.pct}%"></div></div>
              <span style="font-size:11.5px;font-weight:600;">${st.done}/${st.total}</span>
            </div>
          </td>
          <td>${t.due_date ? escapeHtml(formatDue(t.due_date)) : '—'}</td>
          <td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td>
        </tr>`;
      })
      .join('');
    tbody.querySelectorAll('tr[data-open-tkt]').forEach((row) => {
      row.addEventListener('click', () => {
        if (window.getSelection && window.getSelection().toString().trim().length > 0) return;
        openTicketIssue(row.dataset.openTkt);
      });
    });
  }
}

$('back-to-queue-btn').addEventListener('click', () => switchTab('requests'));

$('open-ticket-tabs').addEventListener('wheel', event => {
  const host = event.currentTarget;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.deltaX || !event.deltaY || host.scrollWidth <= host.clientWidth) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 :
    event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? host.clientWidth : 1;
  host.scrollLeft += event.deltaY * unit;
  event.preventDefault();
}, { passive: false });

$('open-ticket-tabs').addEventListener('keydown', event => {
  const tab = event.target.closest('.chrome-ticket-tab');
  if (!tab || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'Delete') tab.querySelector('.chrome-tab-x').click();
  else if (event.key === 'ArrowLeft') tab.previousElementSibling?.querySelector('.chrome-tab-label').focus();
  else if (event.key === 'ArrowRight') tab.nextElementSibling?.querySelector('.chrome-tab-label').focus();
  else return;
  event.preventDefault();
});

let openTicketTabs = (() => {
  try {
    const saved = JSON.parse(sessionStorage.getItem('tracer_desk_open_tabs') || '[]');
    return Array.isArray(saved) ? [...new Set(saved)] : [];
  } catch {
    return [];
  }
})();
let dragTicketTabId = null;

function persistOpenTicketTabs() {
  try {
    sessionStorage.setItem('tracer_desk_open_tabs', JSON.stringify(openTicketTabs));
    sessionStorage.setItem('tracer_desk_panel_tabs', JSON.stringify({ panels: panelTabs, order: tabOrder.filter(k => !k.startsWith('c:')) }));
  } catch {}
}
try {
  const savedPanels = JSON.parse(sessionStorage.getItem('tracer_desk_panel_tabs') || '{}');
  panelTabs = (Array.isArray(savedPanels.panels) ? savedPanels.panels : []).filter(id => typeof id === 'string');
  tabOrder = (Array.isArray(savedPanels.order) ? savedPanels.order : []).filter(k => typeof k === 'string');
} catch {}

// New-client forms open as tabs beside the job tabs, so several can be filled in at once.
const clientTabs = [];
let activeClientTab = null;
function clientTabLabel(tab) {
  const name = (tab.values['cli-name'] || '').trim();
  return name ? `New client · ${name}` : 'New client';
}
function clientTabHtml(tab) {
  const onPage = !$('tab-client-new').classList.contains('hidden');
  const label = escapeHtml(clientTabLabel(tab)), isAct = onPage && tab.id === activeClientTab;
  return `
        <div class="chrome-ticket-tab chrome-client-tab ${isAct ? 'active' : ''}" draggable="true" data-key="c:${tab.id}" data-tab-client="${tab.id}" title="${label}">
          <button type="button" class="chrome-tab-label" aria-controls="tab-client-new" ${isAct ? 'aria-current="page"' : ''}>${label}</button>
          <button type="button" class="chrome-tab-x" data-close-client="${tab.id}" aria-label="Close ${label}">&times;</button>
        </div>`;
}
function jobTabHtml(tid, activeTicketId) {
  const t = (state.tickets || []).find((x) => x.ticket_id === tid);
  // The tab itself is just the job number so many open jobs stay compact; hovering shows the details.
  const short = escapeHtml('#' + formatJobId(tid));
  const details = escapeHtml(['#' + formatJobId(tid), t?.title, t && matterNameOf(t.matter_code), t && displayStatus(t.status)].filter(Boolean).join(' · '));
  const isAct = activeTicketId === tid;
  return `
        <div class="chrome-ticket-tab ${isAct ? 'active' : ''}" draggable="true" data-key="j:${escapeHtml(tid)}" data-tab-tid="${escapeHtml(tid)}" title="${details}">
          <button type="button" class="chrome-tab-label" aria-label="${details}" aria-controls="issue-shell" ${isAct ? 'aria-current="page"' : ''}>${short}</button>
          <button type="button" class="chrome-tab-x" data-close-tid="${escapeHtml(tid)}" aria-label="Close job #${escapeHtml(formatJobId(tid))}">&times;</button>
        </div>`;
}
function panelTabHtml(id) {
  const info = panelInfo(id), label = escapeHtml(info.label), isAct = activePanel === id;
  return `
        <div class="chrome-ticket-tab chrome-panel-tab ${isAct ? 'active' : ''}" draggable="true" data-key="p:${escapeHtml(id)}" data-tab-panel="${escapeHtml(id)}" title="${label}">
          <button type="button" class="chrome-tab-label" aria-controls="tab-${info.tab}" ${isAct ? 'aria-current="page"' : ''}>${label}</button>
          <button type="button" class="chrome-tab-x" data-close-panel="${escapeHtml(id)}" aria-label="Close ${label}">&times;</button>
        </div>`;
}
// One order for every kind of tab, so any of them can be dragged anywhere in the strip.
function stripKeys() {
  panelTabs = panelTabs.filter(id => panelInfo(id));
  const have = [...openTicketTabs.map(id => 'j:' + id), ...clientTabs.map(t => 'c:' + t.id), ...panelTabs.map(id => 'p:' + id)];
  tabOrder = [...tabOrder.filter(k => have.includes(k)), ...have.filter(k => !tabOrder.includes(k))];
  return tabOrder;
}
function wireClientTabs(host) {
  host.querySelectorAll('[data-tab-client]').forEach((tab) => {
    const id = tab.dataset.tabClient;
    tab.addEventListener('click', (e) => { if (!e.target.closest('.chrome-tab-x')) onboarding.activate(id); });
    tab.querySelector('.chrome-tab-x').addEventListener('click', (e) => { e.stopPropagation(); onboarding.closeTab(id); });
  });
}
function activateTabKey(key) {
  const id = key.slice(2);
  if (key.startsWith('j:')) return openTicketIssue(id);
  if (key.startsWith('c:')) return onboarding.activate(id);
  return showPanel(id);
}
function closePanelTab(id) {
  const keys = stripKeys().slice(), at = keys.indexOf('p:' + id);
  panelTabs = panelTabs.filter(p => p !== id);
  tabOrder = tabOrder.filter(k => k !== 'p:' + id);
  persistOpenTicketTabs();
  if (activePanel !== id) return renderOpenTicketTabs(state.selectedTicketId);
  activePanel = null;
  const next = tabOrder[Math.min(at, tabOrder.length - 1)];
  if (next) return activateTabKey(next);
  switchTab('dashboard');
}
function renderOpenTicketTabs(activeTicketId = null) {
  const host = $('open-ticket-tabs');
  const hadFocus = host.contains(document.activeElement);
  host.innerHTML = stripKeys().map((key) => {
    const id = key.slice(2);
    return key.startsWith('j:') ? jobTabHtml(id, activeTicketId)
      : key.startsWith('c:') ? clientTabHtml(clientTabs.find(t => t.id === id))
      : panelTabHtml(id);
  }).join('');

  const active = host.querySelector('.chrome-ticket-tab.active');
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (hadFocus) (active?.querySelector('.chrome-tab-label') || host.querySelector('.chrome-tab-label') ||
    document.querySelector('.wtab.active, .rail-btn.active'))?.focus({ preventScroll: true });
  wireClientTabs(host);
  host.querySelectorAll('.chrome-ticket-tab[data-key]').forEach((tab) => {
    const key = tab.dataset.key;
    if (tab.dataset.tabTid) {
      tab.addEventListener('click', (e) => {
        if (e.target.closest('.chrome-tab-x')) return;
        openTicketIssue(tab.dataset.tabTid);
      });
    }
    if (tab.dataset.tabPanel) {
      tab.addEventListener('click', (e) => { if (!e.target.closest('.chrome-tab-x')) showPanel(tab.dataset.tabPanel); });
      tab.querySelector('.chrome-tab-x').addEventListener('click', (e) => { e.stopPropagation(); closePanelTab(tab.dataset.tabPanel); });
    }
    tab.addEventListener('dragstart', (e) => {
      dragTicketTabId = key;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', key);
      tab.style.opacity = '0.5';
    });
    tab.addEventListener('dragend', () => {
      dragTicketTabId = null;
      tab.style.opacity = '';
      host.querySelectorAll('.tab-drag-over').forEach((el) => el.classList.remove('tab-drag-over'));
    });
    tab.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      tab.classList.add('tab-drag-over');
    });
    tab.addEventListener('dragleave', () => tab.classList.remove('tab-drag-over'));
    tab.addEventListener('drop', (e) => {
      e.preventDefault();
      tab.classList.remove('tab-drag-over');
      const src = dragTicketTabId || e.dataTransfer.getData('text/plain');
      dragTicketTabId = null;
      if (!src || src === key) return;
      const from = tabOrder.indexOf(src), to = tabOrder.indexOf(key);
      if (from === -1 || to === -1) return;
      const [moved] = tabOrder.splice(from, 1);
      tabOrder.splice(to, 0, moved);
      // Keep each kind's own list in the same order as the strip.
      openTicketTabs = tabOrder.filter(k => k.startsWith('j:')).map(k => k.slice(2));
      panelTabs = tabOrder.filter(k => k.startsWith('p:')).map(k => k.slice(2));
      clientTabs.sort((x, y) => tabOrder.indexOf('c:' + x.id) - tabOrder.indexOf('c:' + y.id));
      persistOpenTicketTabs();
      renderOpenTicketTabs(state.selectedTicketId);
    });
  });

  host.querySelectorAll('.chrome-tab-x[data-close-tid]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeJobTabs([btn.dataset.closeTid]);
    });
  });
}
stripReady = true;

function closeJobTabs(ids) {
  const drafts=ids.flatMap(id=>Array.from(phaseViews.get(id)?.drafts.values()||[]));
  if(drafts.some(d=>d.pending)) return alert('Wait for the note to finish saving before closing.');
  if(drafts.some(d=>d.text.trim()) && !confirm('Discard unsent notes in the tabs you are closing?')) return;
  const current=state.selectedTicketId, index=openTicketTabs.indexOf(current);
  openTicketTabs=openTicketTabs.filter(id=>!ids.includes(id));
  ids.forEach(id=>phaseViews.delete(id));
  persistOpenTicketTabs();
  if(ids.includes(current)){
    const next=openTicketTabs[Math.min(index,openTicketTabs.length-1)];
    if(next) return openTicketIssue(next);
    switchTab('requests');
  }
  renderOpenTicketTabs(state.selectedTicketId);
}

async function openTicketIssue(ticketId) {
  if (ticketId === state.selectedTicketId) return;
  if (!openTicketTabs.includes(ticketId)) {
    openTicketTabs.push(ticketId);
    persistOpenTicketTabs();
  }
  switchTab('requests', 'workspace', ticketId);
  $('ticket-detail').textContent = 'Loading ticket...';
  $('issue-shell').scrollTop = 0;
  renderOpenTicketTabs(ticketId);
  await renderTicketDetail();
}

// Preserve independent disclosure choices through saves and tab changes.
const phaseViews = new Map();

function phaseView(ticketId, currentKey) {
  let view = phaseViews.get(ticketId);
  if (!view) {
    view = { current: currentKey, expanded: new Set(currentKey ? [currentKey] : []), drafts: new Map() };
    phaseViews.set(ticketId, view);
  } else if (view.current !== currentKey) {
    if (currentKey) view.expanded.add(currentKey);
    view.current = currentKey;
  }
  return view;
}

const phaseIcons = {
  cpuboss: 'M8 6H6l-3 7v6h18v-6l-3-7h-2 M3 13h5l1.5 3h5l1.5-3h5 M12 3v8m-3-3 3 3 3-3',
  execution: 'M3 6c0-4 14-4 14 0S3 10 3 6v12c0 2 5 3.5 9 2.5 M17 6v4 M3 12c0 2 5 3.5 9 2.5 M14 16l3.5-3.5L21 16 M17.5 13v8',
  qa: 'M8 5H5v16h14V5h-3 M8 3h8v4H8z M8 14l2.5 2.5L16 11',
};

// Email addresses written into a note (such as "Assignee changed from a@x to b@y") are shown as names.
function noteText(text) {
  return String(text || '').replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (email) => personName(email));
}
function renderNotes(notes, writable=false) {
  const authors = new Map(), roots = new Map(), threads = new Map();
  for(const n of notes) {
    const root=roots.get(n.reply_to)||n;
    roots.set(n.comment_id,root);
    if(!threads.has(root)) threads.set(root,[]);
    threads.get(root).push(n);
    if(!authors.has(n.author_email)) authors.set(n.author_email,authors.size);
  }
  const byId=new Map(notes.map(n=>[n.comment_id,n]));
  return [...threads.values()].flat().map(note => {
    const parent=byId.get(note.reply_to);
    const hue=[213,158,269,34,342,186][authors.get(note.author_email)%6];
    const author = note.author_name || note.author_email || 'Unknown author';
    const names = author.replace(/[(][^)]*[)]/g,'').split('@')[0].trim().split(/[\s._-]+/);
    const monogram = [names[0], ...(names.length > 1 ? [names.at(-1)] : [])]
      .map(name => name.charAt(0)).join('').toUpperCase();
    return `<article class="comment-item ${parent?'is-reply':''}" style="--tone:${hue}" data-comment-id="${Number(note.comment_id)}">
      <span class="comment-avatar" aria-hidden="true">${escapeHtml(monogram)}</span>
      <div>
        <div class="comment-head">
          <span title="${escapeHtml(note.author_email || '')}"><strong>${escapeHtml(note.author_email ? personName(note.author_email) : author)}</strong></span>
          <time class="comment-ts">${escapeHtml(formatUtc(note.created_at))}</time>
        </div>
        ${parent?`<blockquote>${escapeHtml(parent.author_name||parent.author_email)} · ${escapeHtml(parent.body.slice(0,96))}</blockquote>`:''}
        <div class="comment-body">${escapeHtml(noteText(note.body))}</div>
        ${writable && note.comment_id?'<button type="button" class="reply-link">Reply</button>':''}
      </div>
    </article>`;
  }).join('');
}

function phaseNotes(stage, comments, view) {
  const phase = stage.key;
  const notes = comments.filter(note => note.phase === phase);
  const writable = state.user?.scopes?.some(scope => scope === 'tickets:write' || scope === 'admin:all');
  if (!view.drafts.has(phase)) view.drafts.set(phase, { text: '', pending: false, error: '' });
  const draft = view.drafts.get(phase);
  return `<details class="phase-notes" data-phase="${phase}" ${draft.collapsed?'':'open'}>
    <summary>${stage.label} notes <span>${notes.length}</span></summary>
    <div class="phase-thread">${renderNotes(notes,writable)}</div>
    ${writable ? `<form class="phase-note-form" data-phase="${phase}">
      <div class="reply-preview" hidden><span></span><button type="button" aria-label="Cancel reply">×</button></div>
      <textarea name="body" rows="2" aria-label="New ${stage.label} note" placeholder="Write a shared note…" required ${draft.pending ? 'disabled' : ''}></textarea>
      <button type="submit" class="btn-secondary btn-sm" ${draft.pending || !draft.text.trim() ? 'disabled' : ''}>${draft.pending ? 'Adding…' : 'Add note'}</button>
      <div class="phase-note-error text-danger" role="alert">${escapeHtml(draft.error)}</div>
    </form>` : !notes.length ? '<p class="muted">No notes yet.</p>' : ''}
  </details>`;
}

const CLIP_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/></svg>';
const ATTACH_LIMIT = 25 * 1024 * 1024;
const isDeskAdmin = () => (state.user?.scopes || []).includes('admin:all');

// Files attached to one workflow stage: list, Add file, and a small inline viewer.
function phaseFiles(stage, files, writable) {
  const items = files.filter(f => f.phase === stage.key);
  const me = (state.user?.email || '').toLowerCase();
  const rows = items.map(f => {
    const removable = writable && (f.author_email.toLowerCase() === me || isDeskAdmin());
    return `<li>
      <button type="button" class="pf-name" data-file-view="${f.id}" title="Preview ${escapeHtml(f.name)}">${CLIP_ICON}<span>${escapeHtml(f.name)}</span></button>
      <small>${formatBytes(f.bytes)} · ${escapeHtml(f.author_name)} · ${escapeHtml(formatUtc(f.created_at))}</small>
      <span class="pf-actions">
        <button type="button" class="btn-secondary btn-sm" data-file-download="${f.id}">Download</button>
        ${removable ? `<button type="button" class="btn-secondary btn-sm" data-file-remove="${f.id}">Remove</button>` : ''}
      </span>
    </li>`;
  }).join('');
  return `<div class="phase-files" data-phase="${stage.key}">
    <div class="phase-files-head">
      <h4>Attachments <span class="pf-count">${items.length}</span></h4>
      ${writable ? `<label class="btn-secondary btn-sm pf-add">+ Add file<input type="file" multiple hidden data-attach="${stage.key}" /></label>` : ''}
    </div>
    ${items.length ? `<ul class="pf-list">${rows}</ul>` : '<p class="muted pf-empty">No files attached.</p>'}
    <div class="pf-error text-danger" role="alert"></div>
    <div class="pf-viewer" hidden>
      <div class="pf-viewer-head"><strong></strong><button type="button" class="x-close" aria-label="Close preview">&times;</button></div>
      <div class="pf-viewer-body"></div>
    </div>
  </div>`;
}

function phaseGuidance(lines) {
  if (!Array.isArray(lines) || !lines.length) return '';
  return `<ul class="phase-guidance">${lines.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`;
}

// The attachments window that is open ({ticket, key}), so it survives the job re-rendering.
let stageFilesReopen = null;
// Upload, preview, download and removal for stage attachments.
function wireStageFiles(panel, t, attachments) {
  const base = `/api/tickets/${encodeURIComponent(t.ticket_id)}/attachments`;
  const byId = id => attachments.find(f => String(f.id) === String(id));
  async function fileBytes(file) {
    const res = await fetch(`${base}/${file.id}`, { headers: { Authorization: 'Bearer ' + state.token }, cache: 'no-store' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'File unavailable.');
    return res.arrayBuffer();
  }
  const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
  const textTypes = /^(txt|csv|json|md|log|xml|tsv|dat|opt|lst)$/;
  panel.querySelectorAll('.phase-files').forEach(section => {
    const error = section.querySelector('.pf-error');
    const viewer = section.querySelector('.pf-viewer');
    const viewerBody = viewer.querySelector('.pf-viewer-body');
    let url = null;
    const closeViewer = () => { viewer.hidden = true; viewerBody.replaceChildren(); if (url) URL.revokeObjectURL(url); url = null; };
    viewer.querySelector('.x-close').onclick = closeViewer;
    section.querySelector('[data-attach]')?.addEventListener('change', async ({ target }) => {
      const files = [...target.files];
      target.value = '';
      error.textContent = '';
      const label = target.closest('.pf-add');
      for (const file of files) {
        if (file.size > ATTACH_LIMIT) { error.textContent = `${file.name} is over the 25 MB limit.`; continue; }
        if (!file.size) { error.textContent = `${file.name} is empty.`; continue; }
        label.classList.add('is-busy');
        label.firstChild.textContent = 'Uploading…';
        try {
          const res = await fetch(`${base}?phase=${encodeURIComponent(section.dataset.phase)}&name=${encodeURIComponent(file.name)}`, {
            method: 'POST', headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': 'application/octet-stream' }, body: file,
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Could not attach ${file.name}.`);
        } catch (err) { error.textContent = err.message; break; }
      }
      const message = error.textContent;
      await renderTicketDetail();
      if (message) { const again = $('ticket-detail').querySelector(`.phase-files[data-phase="${section.dataset.phase}"] .pf-error`); if (again) again.textContent = message; }
    });
    section.querySelectorAll('[data-file-view]').forEach(button => button.onclick = async () => {
      const file = byId(button.dataset.fileView);
      error.textContent = '';
      closeViewer();
      viewer.hidden = false;
      viewer.querySelector('strong').textContent = file.name;
      viewerBody.textContent = 'Opening…';
      const ext = file.name.split('.').pop().toLowerCase();
      if (!imageTypes[ext] && ext !== 'pdf' && !textTypes.test(ext)) {
        viewerBody.textContent = 'Preview isn\'t available for this file type. Use Download to open it.';
        return;
      }
      try {
        const data = await fileBytes(file);
        if (viewer.hidden || viewer.querySelector('strong').textContent !== file.name) return;
        viewerBody.replaceChildren();
        if (textTypes.test(ext)) {
          const pre = document.createElement('pre');
          const text = new TextDecoder().decode(data.slice(0, 512 * 1024));
          pre.textContent = data.byteLength > 512 * 1024 ? text + '\n\n… Preview shows the first 512 KB. Download for the full file.' : text;
          viewerBody.append(pre);
        } else {
          url = URL.createObjectURL(new Blob([data], { type: ext === 'pdf' ? 'application/pdf' : imageTypes[ext] }));
          const media = document.createElement(ext === 'pdf' ? 'iframe' : 'img');
          media.src = url;
          media.title = media.alt = file.name;
          viewerBody.append(media);
        }
      } catch (err) { viewerBody.textContent = err.message; }
    });
    section.querySelectorAll('[data-file-download]').forEach(button => button.onclick = async () => {
      const file = byId(button.dataset.fileDownload);
      try {
        const data = await fileBytes(file);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
        link.download = file.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      } catch (err) { error.textContent = err.message; }
    });
    section.querySelectorAll('[data-file-remove]').forEach(button => button.onclick = async () => {
      const file = byId(button.dataset.fileRemove);
      if (!confirm(`Remove ${file.name} from this stage?`)) return;
      try {
        await api(`${base}/${file.id}`, { method: 'DELETE' });
        await renderTicketDetail();
      } catch (err) { error.textContent = err.message; }
    });
  });
}

let ticketRenderId = 0;
async function renderTicketDetail() {
  const renderId = ++ticketRenderId;
  const t = state.tickets.find((x) => x.ticket_id === state.selectedTicketId);
  const panel = $('ticket-detail');
  if (!t) {
    panel.textContent = 'Ticket unavailable. Return to Jobs & Tickets to select another ticket.';
    return;
  }

  const notesUrl = `/api/tickets/${encodeURIComponent(t.ticket_id)}/comments`;
  let comments = [];
  let notesError = '';
  try {
    comments = await api(notesUrl);
  } catch (err) {
    notesError = err.message;
  }
  if (renderId !== ticketRenderId || state.selectedTicketId !== t.ticket_id) return;
  const attachments = await api(`/api/tickets/${encodeURIComponent(t.ticket_id)}/attachments`).then(list => Array.isArray(list) ? list : [], () => []);
  const canAttach = state.user?.scopes?.some(scope => scope === 'tickets:write' || scope === 'admin:all');
  if (renderId !== ticketRenderId || state.selectedTicketId !== t.ticket_id) return;
  const earlier = comments.filter(note => !note.phase);

  const assigneeOpts = escapeHtml(t.assignee_email||'');

  const approvalHtml =
    t.approval_status === 'Pending Approval'
      ? `<div class="approval-banner approval-pending">
          <div><strong>QC approval required.</strong> Ingest is blocked until a QA Specialist or Lead Counsel other than the requester approves.</div>
          ${t.can_approve ? '<button type="button" id="approve-ticket-btn" class="btn-primary btn-sm">Approve &amp; Authorize</button>' : ''}
        </div>`
      : t.approval_status === 'Approved'
      ? `<div class="approval-banner approval-approved">
          <div><strong>Authorized for Discovery Execution:</strong> Approved by <strong>${escapeHtml(t.approved_by)}</strong> at <code>${escapeHtml(formatUtc(t.approved_at))}</code></div>
        </div>`
      : '';

  const resolvedMatter = state.matters.find(m => String(m.matter_code) === String(t.matter_code));
  const resolvedClientName = t.client_name || resolvedMatter?.client || '—';
  const resolvedFilePath = t.source_file_path || t.carrier_tracking || '';

  const isPhysicalMedia = t.media_type && t.media_type !== 'Electronic Drop';
  const { current: nextPendingStage, phaseStatus } = ticketStageInfo(t);
  const view = phaseView(t.ticket_id, nextPendingStage?.key);
  const canUpdate = nextPendingStage && t.can_update_phase && t.status !== 'Closed';
  const intakeDetails = `
    <h4>Request details</h4>
    <p class="issue-description">${escapeHtml(t.description || 'No description provided.')}</p>
    <div class="ticket-specs">
      <dl>
        <dt>Client / matter</dt><dd>${escapeHtml(resolvedClientName)} · #${escapeHtml(t.matter_code || '—')}</dd>
        <dt>Service</dt><dd>${escapeHtml(t.category || '—')}</dd>
        <dt>Requested by</dt><dd>${escapeHtml(t.requester_email || t.phase_intake_by || '—')}</dd>
        <dt>Submitted</dt><dd>${escapeHtml(formatUtc(t.phase_intake_at || t.created_at))}</dd>
      </dl>
      <dl>
        <dt>Due date</dt><dd>${escapeHtml(t.due_date ? formatDue(t.due_date) : '—')}</dd>
        <dt>Priority</dt><dd>${escapeHtml(t.priority || '—')}</dd>
        ${t.billing_code ? `<dt>Billing reference</dt><dd>${escapeHtml(t.billing_code)}</dd>` : ''}
      </dl>
    </div>
    <div class="ticket-path">
      <div>
        <span>Source / FTP location or tracking reference</span>
        <code id="ticket-source-path">${escapeHtml(resolvedFilePath || 'Not provided')}</code>
      </div>
      <button type="button" id="copy-source-path-btn" class="btn-secondary btn-sm" ${resolvedFilePath ? '' : 'disabled'}>Copy Path</button>
    </div>
    <h4>Chain of custody</h4>
    <div class="ticket-specs">
      <dl>
        <dt>Source media</dt><dd>${escapeHtml(t.media_type || '—')}</dd>
        <dt>Media serial</dt><dd>${escapeHtml(t.media_serial_no || '—')}</dd>
        <dt>Seal / box</dt><dd>${escapeHtml(t.evidence_seal_no || '—')} / ${escapeHtml(t.box_id || '—')}</dd>
      </dl>
      <dl>
        <dt>HSM key reference</dt><dd>${escapeHtml(t.hsm_key_ref || '—')}</dd>
        <dt>Source SHA-256</dt><dd>${escapeHtml(t.source_sha256 || '—')}</dd>
        <dt>Conversion required</dt><dd>${t.conversion_required ? 'Yes' : 'No'}</dd>
      </dl>
    </div>`;
  const loadSpecs = `
    <h4>Default load specifications</h4>
    <div class="ticket-specs">
      <dl>
        <dt>Time zone</dt><dd>UTC (normalized)</dd>
        <dt>Dedupe / De-NIST</dt><dd>Global · NIST NSRL on</dd>
      </dl>
      <dl>
        <dt>OCR / hidden content</dt><dd>Auto-OCR · Preserve hidden</dd>
        <dt>Exceptions / release</dt><dd>Quarantine · Hold for QA</dd>
      </dl>
    </div>`;
  const assigneeUser = state.directory.find((u) => u.email === t.assignee_email);
  const assigneeDisplay = t.assignee_email ? personName(t.assignee_email) : 'Unassigned';

  panel.innerHTML = `
    <div class="issue-topbar">
      <div class="issue-jobid" aria-label="Job number">Job #${escapeHtml(formatJobId(t.ticket_id))}</div>
      <h2 class="issue-heading">${escapeHtml(t.title)}</h2>
      ${dueLine(t.due_date)}
      <div class="issue-context">
        <span>${escapeHtml(resolvedClientName)}</span>
        <span>Matter #${escapeHtml(t.matter_code)}</span>
        <span>${escapeHtml(t.category)}</span>
      </div>
      <div class="issue-summary">
        <span class="badge ${statusClass(t.status)}">${escapeHtml(displayStatus(t.status))}</span>
        ${priorityBadge(t.priority)}${t.tag ? ' ' + tagCell(t) : ''}
        <span class="issue-assignee">${t.assignee_email ? 'Assigned to '+escapeHtml(assigneeDisplay) : assignment(t)}</span>
      </div>
      <button type="button" id="ticket-props-toggle-btn" class="btn-secondary btn-sm" aria-label="Job menu" title="Job menu">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
          <path d="M3 5h18M3 12h18M3 19h18"/>
        </svg>
      </button>

      <div id="ticket-props-menu" class="hidden" style="position:absolute;top:44px;right:0;width:320px;background:#ffffff;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 12px 32px rgba(15,23,42,0.16);padding:16px;z-index:80;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;">
          <strong style="font-size:12.5px;text-transform:uppercase;letter-spacing:0.04em;color:#0f172a;">Job properties</strong>
          <button type="button" id="ticket-props-close-btn" class="x-close" title="Close" aria-label="Close job menu">&times;</button>
        </div>
        <div class="inspector-row">
          <button type="button" class="btn-secondary btn-sm" id="job-history">History</button>
          <button type="button" class="btn-secondary btn-sm" data-follow-job="${escapeHtml(t.ticket_id)}">${followLabel(t.ticket_id)}</button>
        </div>
        <div class="inspector-row">
          <label><span>Status</span>
            <select id="status-select">
              <option value="Open" ${t.status === 'Open' ? 'selected' : ''}>Open</option>
              <option value="In Progress" ${t.status === 'In Progress' ? 'selected' : ''}>In Progress</option>
              <option value="On Hold" ${t.status === 'On Hold' ? 'selected' : ''}>On Hold</option>
              <option value="Closed" ${t.status === 'Closed' ? 'selected' : ''} ${t.can_close ? '' : 'disabled'}>Completed</option>
            </select>
          </label>
        </div>
        <div class="inspector-row">
          <label><span>Priority</span>
            <select id="priority-select">${tagOptions(t.priority || defaultTag())}</select>
          </label>
        </div>
        <div class="inspector-row">
          <label><span>Assignee</span>
            <input id="assignee-select" data-person-picker="desk" autocomplete="off" placeholder="Type a name or leave unassigned" value="${assigneeOpts}">
          </label>
        </div>
        <div class="inspector-row">
          <label><span>Due date</span>
            <input id="due-select" type="date" value="${dueParts(t.due_date).date}" />
          </label>
          <label><span>Due time <small class="muted">(optional)</small></span>
            <input id="due-time" type="time" value="${dueParts(t.due_date).time}" />
          </label>
        </div>
        <div style="margin-top:14px;padding-top:10px;border-top:1px solid #e2e8f0;">
          <div class="inspector-kv"><span class="muted">Reporter</span><strong>${escapeHtml(t.requester_email)}</strong></div>
          ${t.billing_code ? `<div class="inspector-kv"><span class="muted">Billing reference</span><span>${escapeHtml(t.billing_code)}</span></div>` : ''}
          <div class="inspector-kv"><span class="muted">Created</span><span>${formatUtc(t.created_at)}</span></div>
        </div>
      </div>
    </div>

    <div id="ticket-detail-error" role="alert" class="alert-error hidden"></div>
    ${notesError ? `<div class="alert-error" role="alert">Could not load notes. ${escapeHtml(notesError)}
      <button type="button" class="btn-secondary btn-sm" id="retry-notes">Retry</button></div>` : ''}
    ${approvalHtml}
    ${!nextPendingStage && t.status !== 'Closed' ? `<div class="closure-note">
      <strong>Awaiting closure</strong>
      ${t.can_close ? 'Choose Closed in the job menu to close the ticket.' : 'A Project Coordinator, Operations Manager or administrator can close this ticket.'}
    </div>` : ''}
    <div class="ticket-phases">
      ${ticketStages.map(stage => {
        const current = stage === nextPendingStage;
        const editable = current && canUpdate;
        const doneBy = t['phase_' + stage.key + '_by'];
        const status = doneBy ? 'Completed' : current ? phaseStatus : 'Not started';
        // A stray Completed can be taken back, but only the most recent one, by whoever may do that task or coordinate.
        const lastDone = [...ticketStages].reverse().find(s => t['phase_' + s.key + '_by']);
        const canReopen = doneBy && stage === lastDone && t.status !== 'Closed' && (hasAbility('coord') || hasAbility(stage.key));
        const expanded = view.expanded.has(stage.key);
        return `<section class="phase-panel" data-phase="${stage.key}" ${current ? 'aria-current="step"' : ''}>
          <div class="phase-header">
            <h3>
              <button type="button" class="phase-toggle" data-phase="${stage.key}"
                aria-expanded="${expanded}" aria-controls="phase-${stage.key}">
                <svg class="phase-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="${phaseIcons[stage.key]}"/>
                </svg>
                <span>${stage.label} <small class="task-id">Task ID ${escapeHtml(taskId(t.ticket_id,stage.key))}</small></span>
              </button>
              ${(() => { const n = attachments.filter(f => f.phase === stage.key).length;
                if (!n && !canAttach) return '';
                const label = n ? `${stage.label} attachments (${n})` : `Attach files to ${stage.label}`;
                return `<button type="button" class="phase-clip${n ? ' has-files' : ''}" data-stage-files="${stage.key}" title="${label}" aria-label="${label}">${CLIP_ICON}${n ? `<span>${n}</span>` : ''}</button>`; })()}
              ${doneBy ? '<span aria-hidden="true" class="phase-check">✓</span>' : ''}
            </h3>
            <span class="phase-owner">${doneBy ? 'Completed by ' + escapeHtml(doneBy) : stage.owner}${canReopen ? ` <button type="button" class="phase-reopen" data-reopen-phase="${stage.key}" title="Completed by mistake? Take ${stage.label} back to In progress.">Reopen</button>` : ''}</span>
            <select class="phase-status" aria-label="${stage.label} status" data-phase="${stage.key}" ${editable ? '' : 'disabled'}>
              ${phaseStatuses.map(value => `<option value="${value}" ${value === status ? 'selected' : ''}>${value}</option>`).join('')}
            </select>
          </div>
          <div class="phase-body" id="phase-${stage.key}" ${expanded ? '' : 'hidden'}>
            ${stage.key === 'cpuboss' ? intakeDetails : ''}
            ${stage.key === 'execution' ? loadSpecs : ''}
            ${stage.guidance ? phaseGuidance(t[stage.guidance]) : ''}
            ${phaseNotes(stage, comments, view)}
          </div>
        </section>`;
      }).join('')}
    </div>

    ${isPhysicalMedia ? `<section class="conv-box">
      <div class="conversion-heading">
        <strong>Physical Media Conversion</strong>
        <span class="badge ${t.conversion_stage === 'QC Verified' ? 'badge-closed' : 'badge-open'}">${escapeHtml(t.conversion_stage || 'Received')}</span>
      </div>
      <div class="conversion-info">
        <div>Media type <strong>${escapeHtml(t.media_type)}</strong></div>
        <div>Box / media ID <strong>${escapeHtml(t.box_id || '—')}</strong></div>
        <div>Pages scanned <strong>${escapeHtml(t.pages_scanned || 0)}</strong></div>
        <div>Images created <strong>${escapeHtml(t.images_created || 0)}</strong></div>
      </div>
    </section>` : ''}
    <dialog id="stage-files" aria-labelledby="stage-files-title">
      <header><strong id="stage-files-title"></strong>
      <form method="dialog"><button class="x-close" aria-label="Close attachments">&times;</button></form></header>
      <div class="stage-files-body"></div>
    </dialog>
    <dialog id="earlier-activity" aria-labelledby="history-title">
      <header><strong id="history-title">History · Job #${escapeHtml(formatJobId(t.ticket_id))}</strong>
      <form method="dialog"><button class="x-close" aria-label="Close history">&times;</button></form></header>
      <div class="history-list">${renderNotes(earlier.reverse())}</div>
      <p class="muted">Created by ${escapeHtml(personName(t.requester_email))} · ${escapeHtml(formatUtc(t.created_at))}</p>
    </dialog>

  `;

  $('retry-notes')?.addEventListener('click', renderTicketDetail);
  $('copy-source-path-btn')?.addEventListener('click', async () => {
    const btn = $('copy-source-path-btn');
    try {
      await navigator.clipboard.writeText(resolvedFilePath);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy Path'; }, 1500);
    } catch {}
  });
  $('job-history').onclick=async()=>{
    $('ticket-props-menu').classList.add('hidden');
    const dialog=$('earlier-activity');
    dialog.showModal();
    try {
      const history=await api(notesUrl);
      dialog.querySelector('.history-list').innerHTML=renderNotes(history.filter(n=>!n.phase).reverse());
    }catch(err){dialog.querySelector('.history-list').textContent=err.message;}
  };
  const placePropsMenu = () => {
    // Sit just under the button, wherever the header lays it out, instead of under the whole header.
    const btn = $('ticket-props-toggle-btn'), menu = $('ticket-props-menu');
    if (btn && menu) menu.style.top = `${btn.offsetTop + btn.offsetHeight + 8}px`;
  };
  $('ticket-props-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('ticket-props-menu')?.classList.toggle('hidden');
    placePropsMenu();
  });
  $('ticket-props-close-btn')?.addEventListener('click', () => {
    $('ticket-props-menu')?.classList.add('hidden');
  });
  $('ticket-props-menu')?.addEventListener('click', (e) => e.stopPropagation());
  if (!window._deskPropsOutsideBound) {
    window._deskPropsOutsideBound = true;
    document.addEventListener('click', () => {
      $('ticket-props-menu')?.classList.add('hidden');
    });
  }
  $('status-select').addEventListener('change', event => {
    const select = event.target;
    if (select.value === 'Closed' && !t.can_close) {
      select.value = t.status;
      return;
    }
    saveStageUpdate(select, { status: select.value }, () => {
      select.value = t.status;
      $('ticket-props-menu').classList.add('hidden');
    });
  });
  $('priority-select').addEventListener('change', async (e) => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ priority: e.target.value }) });
    await refreshData();
  });
  const saveDue = async () => {
    const due_date = joinDue($('due-select').value, $('due-time').value);
    if (due_date === (t.due_date || '')) return;
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ due_date }) });
    await refreshData();
  };
  $('due-select').addEventListener('change', saveDue);
  $('due-time').addEventListener('change', saveDue);
  $('assignee-select').onchange = async ({target}) => {
    const email = resolveAssignee(target);
    if (email === null || email === t.assignee_email) return;
    try {
      await api('/api/tickets/'+encodeURIComponent(t.ticket_id), {method:'PATCH',body:JSON.stringify({assignee_email:email})});
      await refreshData();
    } catch(error) { target.setCustomValidity(error.message); target.reportValidity(); }
  };
  $('assignee-select').oninput = e=>e.target.setCustomValidity('');
  panel.querySelectorAll('.phase-toggle').forEach(button => {
    button.addEventListener('click', () => {
      const key = button.dataset.phase;
      const expanded = !view.expanded.has(key);
      if (expanded) view.expanded.add(key);
      else view.expanded.delete(key);
      button.setAttribute('aria-expanded', String(expanded));
      $(button.getAttribute('aria-controls')).hidden = !expanded;
    });
  });

  async function saveStageUpdate(control, update, rollback) {
    if (control.disabled) return;
    const error = $('ticket-detail-error');
    error.classList.add('hidden');
    const controls = panel.querySelectorAll('.phase-status:enabled, #approve-ticket-btn:enabled, #status-select:enabled, [data-reopen-phase]:enabled');
    controls.forEach(input => { input.disabled = true; });
    let saved = false;
    try {
      await api(`/api/tickets/${encodeURIComponent(t.ticket_id)}`, {
        method: 'PATCH', body: JSON.stringify(update),
      });
      saved = true;
      await refreshData();
    } catch (err) {
      if (!saved) rollback?.();
      error.textContent = saved ? 'Update saved. Refresh to see the current stage.' : err.message;
      error.classList.remove('hidden');
      error.scrollIntoView({ block: 'nearest' });
    } finally {
      if (!saved) controls.forEach(input => { input.disabled = false; });
    }
  }
  panel.querySelectorAll('.phase-status').forEach(select => {
    select.addEventListener('change', () => {
      if (!canUpdate || select.dataset.phase !== nextPendingStage.key) return;
      saveStageUpdate(select, { complete_phase: nextPendingStage.key, phase_status: select.value },
        () => { select.value = phaseStatus; });
    });
  });
  panel.querySelectorAll('[data-reopen-phase]').forEach(button => {
    button.addEventListener('click', () => saveStageUpdate(button, { reopen_phase: button.dataset.reopenPhase }));
  });
  $('approve-ticket-btn')?.addEventListener('click', event => saveStageUpdate(event.target, { approve: true }));
  const filesDialog = $('stage-files');
  const openStageFiles = key => {
    const stage = ticketStages.find(s => s.key === key);
    if (!stage) return;
    $('stage-files-title').textContent = `${stage.label} attachments · Task ID ${taskId(t.ticket_id, key)}`;
    const body = filesDialog.querySelector('.stage-files-body');
    body.innerHTML = phaseFiles(stage, attachments, canAttach);
    wireStageFiles(body, t, attachments);
    stageFilesReopen = { ticket: t.ticket_id, key };
    if (!filesDialog.open) filesDialog.showModal();
  };
  panel.querySelectorAll('[data-stage-files]').forEach(button => button.onclick = () => openStageFiles(button.dataset.stageFiles));
  filesDialog.addEventListener('close', () => { stageFilesReopen = null; filesDialog.querySelector('.stage-files-body').replaceChildren(); });
  // Keep the window open when the job re-renders (an upload, a removal or a live update).
  if (stageFilesReopen?.ticket === t.ticket_id) openStageFiles(stageFilesReopen.key);
  else stageFilesReopen = null;
  panel.querySelectorAll('.phase-notes').forEach(section=>{
    section.ontoggle=()=>{ if(section.isConnected) view.drafts.get(section.dataset.phase).collapsed=!section.open; };
  });
  panel.querySelectorAll('.phase-note-form').forEach(form => {
    const phase = form.dataset.phase;
    const draft = view.drafts.get(phase);
    const input = form.elements.body;
    const submit = form.querySelector('[type=submit]');
    const preview=form.querySelector('.reply-preview');
    function replyTo(reply) {
      draft.reply=reply;
      preview.hidden=!reply;
      preview.querySelector('span').textContent=reply?'Replying to '+reply.label:'';
      submit.textContent=draft.pending?'Adding…':reply?'Send reply':'Add note';
    }
    replyTo(draft.reply);
    form.closest('.phase-notes').onclick=e=>{
      if(draft.pending) return;
      if(e.target.closest('.reply-link')){
        const row=e.target.closest('article');
        replyTo({id:Number(row.dataset.commentId),label:row.querySelector('strong').textContent+' · '+row.querySelector('.comment-body').textContent.slice(0,96)});
      } else if(e.target.closest('.reply-preview button')) replyTo(null);
      else return;
      input.focus();
    };
    input.value = draft.text;
    input.addEventListener('input', () => {
      draft.text = input.value;
      submit.disabled = draft.pending || !draft.text.trim();
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const body = input.value.trim();
      if (!body || draft.pending) return;
      draft.text = input.value;
      draft.error = '';
      draft.pending = true;
      form.querySelector('.phase-note-error').textContent = '';
      input.disabled = submit.disabled = true;
      submit.textContent = 'Adding…';
      try {
        await api(notesUrl, { method: 'POST', body: JSON.stringify({ phase, body, reply_to:draft.reply?.id }) });
        draft.reply=null;
        draft.text = '';
      } catch (err) {
        draft.error = err.message || 'Unable to add note. Try again.';
      } finally {
        draft.pending = false;
      }
      if (state.selectedTicketId !== t.ticket_id || phaseViews.get(t.ticket_id) !== view) return;
      // The ticket may have been rendered again while the note was saving.
      const current = panel.querySelector(`.phase-note-form[data-phase="${phase}"]`);
      if (current) {
        current.elements.body.value = draft.text;
        current.elements.body.disabled = false;
        current.querySelector('[type=submit]').disabled = !draft.text.trim();
        current.querySelector('[type=submit]').textContent = draft.reply?'Send reply':'Add note';
        current.querySelector('.phase-note-error').textContent = draft.error;
      }
      if (!draft.error) await renderTicketDetail();
    });
  });
}

// ===== DRAG-AND-DROP WORKFLOW TEMPLATE BUILDER =====
function workflowSteps(tpl) {
  try {
    return JSON.parse(tpl.stages_json).map(({id,label,owner,instructions})=>({
      id,label,owner:owner||'',instructions:instructions||''
    }));
  } catch {return [];}
}
function renderWorkflowBuilder() {
  if ($('badge-templates')) $('badge-templates').textContent = state.templates.length;
  const pal = $('stage-palette');
  if (pal) {
    pal.innerHTML = STAGE_PALETTE.map(
      (s, idx) => `
      <div class="palette-item" draggable="true" data-pal-idx="${idx}">
        <div><strong>${s.label}</strong><small>${s.owner}</small></div>
        <button type="button" class="btn-ghost-sm" data-add-pal="${idx}">+</button>
      </div>`
    ).join('');
    pal.querySelectorAll('.palette-item').forEach((el) => {
      el.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'palette', idx: Number(el.dataset.palIdx) }));
      });
    });
    pal.querySelectorAll('button[data-add-pal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = STAGE_PALETTE[Number(btn.dataset.addPal)];
        state.canvasStages.push({ ...s });
        renderWorkflowBuilder();
      });
    });
  }

  const dz = $('workflow-dropzone');
  if (dz) {
    $('tpl-stage-count').textContent = `${state.canvasStages.length} stage${state.canvasStages.length === 1 ? '' : 's'}`;
    if (!state.canvasStages.length) {
      dz.innerHTML = `<div class="empty-box">Drag stage blocks from the left palette and drop them here to build a custom workflow.</div>`;
    } else {
      dz.innerHTML = state.canvasStages
        .map(
          (s, idx) => `
          <div class="canvas-stage" draggable="true" data-c-idx="${idx}">
            <span class="canvas-stage-num">${idx + 1}</span>
            <input type="text" aria-label="Step name" value="${escapeHtml(s.label)}" data-edit-lbl="${idx}" />
            <input type="text" aria-label="Responsible role" value="${escapeHtml(s.owner)}" data-edit-own="${idx}" />
            <button type="button" class="btn-ghost-sm" data-rm-c="${idx}">✕</button>
            <label class="step-instructions">Instructions<textarea rows="2" data-step-text="${idx}">${escapeHtml(s.instructions||'')}</textarea></label>
          </div>`
        )
        .join('');

      dz.querySelectorAll('.canvas-stage').forEach((row) => {
        row.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ from: 'canvas', idx: Number(row.dataset.cIdx) }));
        });
        row.addEventListener('dragover', (e) => e.preventDefault());
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const data = JSON.parse(e.dataTransfer.getData('text/plain') || '{}');
          const targetIdx = Number(row.dataset.cIdx);
          if (data.from === 'palette') {
            state.canvasStages.splice(targetIdx, 0, { ...STAGE_PALETTE[data.idx] });
          } else if (data.from === 'canvas' && data.idx !== targetIdx) {
            const [moved] = state.canvasStages.splice(data.idx, 1);
            state.canvasStages.splice(targetIdx, 0, moved);
          }
          renderWorkflowBuilder();
        });
      });
      dz.querySelectorAll('input[data-edit-lbl]').forEach((inp) => {
        inp.addEventListener('change', () => { state.canvasStages[Number(inp.dataset.editLbl)].label = inp.value; });
      });
      dz.querySelectorAll('input[data-edit-own]').forEach((inp) => {
        inp.addEventListener('change', () => { state.canvasStages[Number(inp.dataset.editOwn)].owner = inp.value; });
      });
      dz.querySelectorAll('[data-step-text]').forEach(input=>{
        input.oninput=()=>{state.canvasStages[Number(input.dataset.stepText)].instructions=input.value;};
      });
      dz.querySelectorAll('button[data-rm-c]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.canvasStages.splice(Number(btn.dataset.rmC), 1);
          renderWorkflowBuilder();
        });
      });
    }
  }

  const lib = $('saved-templates-list');
  if (lib) {
    lib.innerHTML = state.templates
      .map((tpl) => {
        const stages=workflowSteps(tpl);
        return `<div class="tpl-card">
          <div class="tpl-card-head">
            <strong style="font-size:13px;">${escapeHtml(tpl.name)}</strong>
            <button type="button" class="btn-ghost-sm" data-load-tpl="${tpl.template_id}">Load</button>
          </div>
          <div class="muted" style="font-size:11.5px;">${escapeHtml(tpl.category)} · ${stages.length} steps</div>
          <div class="tpl-stage-chips">${stages.map((s) => `<span class="tpl-chip">${escapeHtml(s.label)} (${escapeHtml(s.owner)})</span>`).join('')}</div>
        </div>`;
      })
      .join('');
    lib.querySelectorAll('button[data-load-tpl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tpl = state.templates.find((x) => x.template_id === btn.dataset.loadTpl);
        if (!tpl) return;
        $('tpl-name').value = `${tpl.name} (Copy)`;
        $('tpl-category').value = tpl.category;
        $('tpl-desc').value = tpl.description;
        state.canvasStages=workflowSteps(tpl);
        $('tpl-title').value=tpl.ticket_title||'';
        $('tpl-priority').value=tpl.priority||defaultTag();
        renderWorkflowBuilder();
      });
    });
  }
}

function renderBilling() {
  const totalRaw = state.billing.reduce((s, b) => s + (b.total_raw_bytes || 0), 0);
  const totalExp = state.billing.reduce((s, b) => s + (b.total_expanded_bytes || 0), 0);
  const totalDocs = state.billing.reduce((s, b) => s + (b.total_documents_processed || 0), 0);
  const totalSaved = state.billing.reduce(
    (s, b) => s + (b.total_documents_deduplicated || 0) + (b.total_documents_denisted || 0),
    0
  );
  $('billing-kpis').innerHTML = `
    <div class="billing-kpi"><div class="billing-kpi-val">${formatBytes(totalRaw)}</div><div class="billing-kpi-lbl">Total Raw Ingested Volume</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${formatBytes(totalExp)}</div><div class="billing-kpi-lbl">Total Expanded Hosted Volume</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${totalDocs.toLocaleString()}</div><div class="billing-kpi-lbl">Billable Indexed Docs</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${totalSaved.toLocaleString()}</div><div class="billing-kpi-lbl">Eliminated via Dedup &amp; De-NIST</div></div>
  `;
  const tbody = $('billing-tbody');
  if (!state.billing.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No matters synced yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.billing
    .map(
      (b) => `
      <tr>
        <td><strong>#${escapeHtml(b.matter_code)} · ${escapeHtml(b.matter_name)}</strong></td>
        <td>${escapeHtml(b.client)}</td>
        <td>${b.open_tickets} active / ${b.total_tickets} total</td>
        <td>${b.receipt_count}</td>
        <td>${b.total_documents_processed.toLocaleString()}</td>
        <td>${b.total_documents_deduplicated} dup / ${b.total_documents_denisted} NIST</td>
        <td>${formatBytes(b.total_raw_bytes)}</td>
        <td>${formatBytes(b.total_expanded_bytes)}</td>
      </tr>`
    )
    .join('');
}

function renderSows() {
  if ($('badge-sows')) $('badge-sows').textContent = state.sows.length;
  const tbody = $('sows-tbody');
  if (!tbody) return;
  if (!state.sows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No Client SOW agreements created yet. Accounts Receivable can create one above.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.sows
    .map(
      (s) => `
      <tr>
        <td><strong>${s.sow_id}</strong></td>
        <td>${s.client_name}</td>
        <td>#${escapeHtml(s.matter_code)}</td>
        <td>${s.billing_contact}</td>
        <td>$${s.ingestion_rate_per_gb.toFixed(2)}/GB ing · $${s.hosting_rate_per_gb_mo.toFixed(2)}/GB host · $${s.scan_rate_per_page.toFixed(2)}/pg · $${s.production_flat_fee.toFixed(0)} prod</td>
        <td><span class="badge badge-closed">${s.status}</span></td>
      </tr>`
    )
    .join('');
}

const OPS_PRESETS = {
  executive: { kpis: true, pulse: true, charts: true, employees: false, profit: true, audit: false },
  throughput: { kpis: true, pulse: true, charts: true, employees: true, profit: false, audit: true },
  revenue: { kpis: true, pulse: false, charts: true, employees: false, profit: true, audit: false },
  audit: { kpis: true, pulse: true, charts: true, employees: true, profit: true, audit: true },
};
const OPS_VIEWS_KEY = 'tracer_desk_ops_views_v1';
const opsBuilderState = {
  preset: 'executive',
  windowDays: '7',
  dateFrom: '',
  dateTo: '',
  matters: [],
  firm: '',
  category: '',
  employees: [],
  role: '',
  pdfOrient: 'portrait',
  title: '',
  audience: '',
  sections: { ...OPS_PRESETS.executive },
};

function getOpsDateBounds() {
  const w = opsBuilderState.windowDays;
  const now = new Date();
  let startMs = 0;
  let endMs = Infinity;
  let label = 'All Time';
  if (w === '1') { startMs = Date.now() - 86400000; label = 'Today (24h)'; }
  else if (w === '7' || w === '14' || w === '30' || w === '90') { startMs = Date.now() - Number(w) * 86400000; label = `${w}-Day Window`; }
  else if (w === 'qtd') { const qMonth = Math.floor(now.getUTCMonth() / 3) * 3; startMs = Date.UTC(now.getUTCFullYear(), qMonth, 1); label = 'QTD'; }
  else if (w === 'ytd') { startMs = Date.UTC(now.getUTCFullYear(), 0, 1); label = 'YTD'; }
  else if (w === 'custom') {
    startMs = opsBuilderState.dateFrom ? Date.parse(opsBuilderState.dateFrom + 'T00:00:00Z') : 0;
    endMs = opsBuilderState.dateTo ? Date.parse(opsBuilderState.dateTo + 'T23:59:59Z') : Infinity;
    label = (opsBuilderState.dateFrom || 'Start') + ' → ' + (opsBuilderState.dateTo || 'Now');
  }
  return { startMs, endMs, label };
}

function getOpsMatterComboMatches(query = '') {
  const all = state.opsReport?.matter_profitability || [];
  const q = String(query || '').trim().toLowerCase();
  const firm = (opsBuilderState.firm || '').toLowerCase();
  return all.filter((m) => {
    if (firm && String(m.client || '').toLowerCase() !== firm) return false;
    if (!q) return true;
    return `${m.matter_code} ${m.matter_name} ${m.client} ${m.sow_id || ''}`.toLowerCase().includes(q);
  });
}

function renderOpsMatterComboList(query = '') {
  const listEl = $('ops-matter-list');
  const footEl = $('ops-matter-foot');
  if (!listEl) return;
  const all = state.opsReport?.matter_profitability || [];
  const matches = getOpsMatterComboMatches(query);
  const selected = new Set((opsBuilderState.matters || []).map(String));
  const capped = matches.slice(0, 50);
  listEl.innerHTML = capped.length
    ? capped.map((m) => {
        const code = String(m.matter_code);
        const checked = selected.has(code);
        return `<label class="ops-combo-opt${checked ? ' is-checked' : ''}">
          <input type="checkbox" data-combo-matter="${escapeHtml(code)}"${checked ? ' checked' : ''} />
          <span class="ops-combo-opt-body">
            <span class="ops-combo-opt-title">#${escapeHtml(code)} · ${escapeHtml(m.matter_name)}</span>
            <small>${escapeHtml(m.client || 'No client')}${m.sow_id ? ' · ' + escapeHtml(m.sow_id) : ''}</small>
          </span>
        </label>`;
      }).join('')
    : '<div class="muted" style="padding:10px 8px;font-size:12px;">No matching matters.</div>';

  listEl.querySelectorAll('input[data-combo-matter]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const code = cb.dataset.comboMatter;
      const set = new Set((opsBuilderState.matters || []).map(String));
      if (cb.checked) set.add(code);
      else set.delete(code);
      opsBuilderState.matters = Array.from(set);
      cb.closest('.ops-combo-opt')?.classList.toggle('is-checked', cb.checked);
      renderOperationsReport();
    });
  });
  if (footEl) {
    footEl.textContent = matches.length > 50
      ? `Showing 50 of ${matches.length} matches (${all.length} total)`
      : `${matches.length} of ${all.length} matter${all.length === 1 ? '' : 's'}`;
  }
}

function getOpsEmpComboMatches(query = '') {
  const all = state.opsReport?.employee_daily_stats || [];
  const q = String(query || '').trim().toLowerCase();
  const role = (opsBuilderState.role || '').toLowerCase();
  return all.filter((e) => {
    if (role && String(e.actor_role || '').toLowerCase() !== role) return false;
    if (!q) return true;
    return `${e.actor_name} ${e.actor_email} ${e.actor_role}`.toLowerCase().includes(q);
  });
}

function renderOpsEmpComboList(query = '') {
  const listEl = $('ops-emp-list');
  const footEl = $('ops-emp-foot');
  if (!listEl) return;
  const all = state.opsReport?.employee_daily_stats || [];
  const matches = getOpsEmpComboMatches(query);
  const selected = new Set((opsBuilderState.employees || []).map((x) => x.toLowerCase()));
  const capped = matches.slice(0, 50);
  listEl.innerHTML = capped.length
    ? capped.map((e) => {
        const email = String(e.actor_email || '');
        const checked = selected.has(email.toLowerCase());
        return `<label class="ops-combo-opt${checked ? ' is-checked' : ''}">
          <input type="checkbox" data-combo-emp="${escapeHtml(email)}"${checked ? ' checked' : ''} />
          <span class="ops-combo-opt-body">
            <span class="ops-combo-opt-title">${escapeHtml(e.actor_name)}</span>
            <small>${escapeHtml(e.actor_role)} · ${escapeHtml(email)}</small>
          </span>
        </label>`;
      }).join('')
    : '<div class="muted" style="padding:10px 8px;font-size:12px;">No matching team members.</div>';

  listEl.querySelectorAll('input[data-combo-emp]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const em = cb.dataset.comboEmp;
      const set = new Set((opsBuilderState.employees || []).map((x) => x.toLowerCase()));
      if (cb.checked) set.add(em.toLowerCase());
      else set.delete(em.toLowerCase());
      opsBuilderState.employees = Array.from(set);
      cb.closest('.ops-combo-opt')?.classList.toggle('is-checked', cb.checked);
      renderOperationsReport();
    });
  });
  if (footEl) {
    footEl.textContent = matches.length > 50
      ? `Showing 50 of ${matches.length} (${all.length} total)`
      : `${matches.length} of ${all.length} staff`;
  }
}

function loadSavedOpsViews() {
  try {
    const raw = JSON.parse(localStorage.getItem(OPS_VIEWS_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveOpsViewsList(list) {
  try { localStorage.setItem(OPS_VIEWS_KEY, JSON.stringify(list.slice(0, 20))); } catch {}
}

function populateOpsSavedViewsSelect(selectedId = '') {
  const sel = $('ops-saved-views');
  if (!sel) return;
  const views = loadSavedOpsViews();
  sel.innerHTML = `<option value="">Select a saved view…</option>${views
    .map((v) => `<option value="${escapeHtml(v.id)}"${v.id === selectedId ? ' selected' : ''}>${escapeHtml(v.name)}</option>`)
    .join('')}`;
  $('ops-delete-view-btn')?.classList.toggle('hidden', !sel.value);
}

function syncOpsBuilderControls() {
  document.querySelectorAll('.ops-preset-btn').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.opsPreset === opsBuilderState.preset));
  });
  if ($('ops-filter-window')) $('ops-filter-window').value = opsBuilderState.windowDays;
  if ($('ops-filter-matter')) $('ops-filter-matter').value = opsBuilderState.matter;
  if ($('ops-filter-category')) $('ops-filter-category').value = opsBuilderState.category;
  if ($('ops-filter-employee')) $('ops-filter-employee').value = opsBuilderState.employee;
  if ($('ops-custom-title')) $('ops-custom-title').value = opsBuilderState.title;
  if ($('ops-custom-audience')) $('ops-custom-audience').value = opsBuilderState.audience;
  document.querySelectorAll('#ops-section-chips input[data-ops-sec]').forEach((cb) => {
    const key = cb.dataset.opsSec;
    cb.checked = !!opsBuilderState.sections[key];
    const secEl = $(`ops-sec-${key}`);
    if (secEl) secEl.classList.toggle('hidden', !opsBuilderState.sections[key]);
  });
  const titleEl = $('ops-live-title');
  const subEl = $('ops-live-subtitle');
  if (titleEl) titleEl.textContent = opsBuilderState.title.trim() || 'Operations & Executive Report';
  if (subEl) {
    subEl.textContent = opsBuilderState.audience.trim()
      ? `Prepared for ${opsBuilderState.audience.trim()} · Live team throughput, QA sign-offs, and SOW revenue.`
      : 'Review recorded team activity, QA throughput, and SOW-backed revenue.';
  }
}

function getOpsFilteredContext() {
  const rep = state.opsReport || {};
  const { startMs, endMs, label: windowLabel } = getOpsDateBounds();
  const selectedMatters = new Set((opsBuilderState.matters || []).map(String));
  const firmFilter = (opsBuilderState.firm || '').toLowerCase();
  const category = opsBuilderState.category;
  const selectedEmps = new Set((opsBuilderState.employees || []).map((x) => x.toLowerCase()));
  const roleFilter = (opsBuilderState.role || '').toLowerCase();
  const hasMatterScope = selectedMatters.size > 0 || !!firmFilter;
  const hasEmpScope = selectedEmps.size > 0 || !!roleFilter;

  const firmMatterCodes = firmFilter
    ? new Set((rep.matter_profitability || []).filter((m) => String(m.client || '').toLowerCase() === firmFilter).map((m) => String(m.matter_code)))
    : null;
  const roleEmpEmails = roleFilter
    ? new Set((rep.employee_daily_stats || []).filter((e) => String(e.actor_role || '').toLowerCase() === roleFilter).map((e) => String(e.actor_email || '').toLowerCase()))
    : null;

  const matchesMatterScope = (code) => {
    const c = String(code || '');
    if (selectedMatters.size > 0 && !selectedMatters.has(c)) return false;
    if (firmMatterCodes && !firmMatterCodes.has(c)) return false;
    return true;
  };
  const matchesEmpScope = (email) => {
    const em = String(email || '').toLowerCase();
    if (selectedEmps.size > 0 && !selectedEmps.has(em)) return false;
    if (roleEmpEmails && !roleEmpEmails.has(em)) return false;
    return true;
  };

  const inWindow = (ts) => {
    if (!startMs && endMs === Infinity) return true;
    // With a time window chosen, a record with no usable date cannot be placed in it.
    if (!ts) return false;
    const ms = Date.parse(ts);
    return Number.isNaN(ms) ? false : (ms >= startMs && ms <= endMs);
  };

  const tickets = (state.tickets || []).filter((t) => {
    if (hasMatterScope && !matchesMatterScope(t.matter_code)) return false;
    if (category && String(t.category || '') !== category) return false;
    if (hasEmpScope && !matchesEmpScope(t.assignee_email)) return false;
    if (!inWindow(t.created_at || t.updated_at)) return false;
    return true;
  });

  const matters = (rep.matter_profitability || []).filter((m) => {
    if (hasMatterScope && !matchesMatterScope(m.matter_code)) return false;
    return true;
  });

  const employees = (rep.employee_daily_stats || []).filter((e) => {
    if (hasEmpScope && !matchesEmpScope(e.actor_email)) return false;
    return true;
  });

  const activity = (rep.recent_activity || []).filter((a) => {
    if (a.action_type?.startsWith('IT_')) return false;
    if (hasMatterScope && !matchesMatterScope(a.matter_code)) return false;
    if (hasEmpScope && !matchesEmpScope(a.actor_email)) return false;
    if (!inWindow(a.created_at)) return false;
    return true;
  });

  const isFiltered = !!(hasMatterScope || category || hasEmpScope || opsBuilderState.windowDays !== 'all');
  const k = rep.company_kpis || {};
  const estIngest = hasMatterScope ? matters.reduce((s, m) => s + Number(m.ingestion_revenue || 0), 0) : Number(k.estimated_ingestion_revenue || 0);
  const estHost = hasMatterScope ? matters.reduce((s, m) => s + Number(m.hosting_revenue || 0), 0) : Number(k.estimated_hosting_revenue || 0);
  const estConv = hasMatterScope ? matters.reduce((s, m) => s + Number(m.conversion_revenue || 0), 0) : Number(k.estimated_conversion_revenue || 0);
  const estProd = hasMatterScope ? matters.reduce((s, m) => s + Number(m.production_revenue || 0), 0) : Number(k.estimated_production_revenue || 0);
  const totalRev = hasMatterScope ? matters.reduce((s, m) => s + Number(m.total_revenue || 0), 0) : Number(k.total_estimated_revenue || 0);
  const totalPages = hasMatterScope ? matters.reduce((s, m) => s + Number(m.pages_scanned || 0), 0) : Number(k.total_pages_scanned || 0);
  const totalTickets = isFiltered ? tickets.length : Number(k.total_tickets ?? tickets.length);
  const closedTickets = isFiltered ? tickets.filter((t) => t.status === 'Closed').length : Number(k.closed_tickets ?? 0);

  return {
    rep,
    windowLabel,
    tickets,
    matters,
    employees,
    activity,
    kpis: {
      totalRev,
      estIngest,
      estHost,
      estConv,
      estProd,
      totalPages,
      totalTickets,
      closedTickets,
      qaSigned: Number(k.qa_signed_tickets || 0),
      coordSigned: Number(k.coord_signed_tickets || 0),
      activeSows: hasMatterScope ? matters.filter((m) => m.sow_id).length : Number(k.active_sows || 0),
    },
  };
}

let opsBuilderWired = false;
function wireOpsBuilder() {
  if (opsBuilderWired || !$('ops-builder')) return;
  opsBuilderWired = true;
  populateOpsSavedViewsSelect();

  document.querySelectorAll('.ops-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.opsPreset;
      if (!OPS_PRESETS[p]) return;
      opsBuilderState.preset = p;
      opsBuilderState.sections = { ...OPS_PRESETS[p] };
      syncOpsBuilderControls();
      renderOperationsReport();
    });
  });

  $('ops-customize-toggle')?.addEventListener('click', () => {
    const drawer = $('ops-builder-drawer');
    if (!drawer) return;
    const willOpen = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !willOpen);
    $('ops-customize-toggle').setAttribute('aria-expanded', String(willOpen));
  });

  $('ops-filter-window')?.addEventListener('change', (e) => {
    opsBuilderState.windowDays = e.target.value;
    $('ops-custom-dates')?.classList.toggle('hidden', e.target.value !== 'custom');
    renderOperationsReport();
  });
  $('ops-date-from')?.addEventListener('change', (e) => { opsBuilderState.dateFrom = e.target.value; renderOperationsReport(); });
  $('ops-date-to')?.addEventListener('change', (e) => { opsBuilderState.dateTo = e.target.value; renderOperationsReport(); });
  $('ops-filter-category')?.addEventListener('change', (e) => { opsBuilderState.category = e.target.value; renderOperationsReport(); });
  $('ops-filter-employee')?.addEventListener('change', (e) => { opsBuilderState.employee = e.target.value; renderOperationsReport(); });

  // Searchable Multi-Select Matter & Law Firm Combobox Dropdown (scales to 1,000+ matters)
  const closeMatterCombo = () => {
    $('ops-matter-menu')?.classList.add('hidden');
    $('ops-matter-trigger')?.setAttribute('aria-expanded', 'false');
  };
  $('ops-matter-trigger')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const menu = $('ops-matter-menu');
    if (!menu) return;
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('ops-matter-trigger').setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      if ($('ops-matter-search')) $('ops-matter-search').value = '';
      renderOpsMatterComboList('');
      $('ops-matter-search')?.focus();
    }
  });
  $('ops-matter-search')?.addEventListener('input', (e) => renderOpsMatterComboList(e.target.value));
  $('ops-matter-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMatterCombo();
  });
  $('ops-matter-firm-filter')?.addEventListener('change', (e) => {
    opsBuilderState.firm = e.target.value;
    renderOpsMatterComboList($('ops-matter-search')?.value || '');
    renderOperationsReport();
  });
  $('ops-matter-select-all')?.addEventListener('click', () => {
    const matches = getOpsMatterComboMatches($('ops-matter-search')?.value || '');
    const set = new Set(opsBuilderState.matters.map(String));
    matches.forEach((m) => set.add(String(m.matter_code)));
    opsBuilderState.matters = Array.from(set);
    renderOpsMatterComboList($('ops-matter-search')?.value || '');
    renderOperationsReport();
  });
  $('ops-matter-clear')?.addEventListener('click', () => {
    opsBuilderState.matters = [];
    opsBuilderState.firm = '';
    if ($('ops-matter-firm-filter')) $('ops-matter-firm-filter').value = '';
    if ($('ops-matter-search')) $('ops-matter-search').value = '';
    renderOpsMatterComboList('');
    renderOperationsReport();
  });
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest?.('#ops-matter-combo')) closeMatterCombo();
    if (!ev.target.closest?.('#ops-emp-combo')) closeEmpCombo();
  });

  // Searchable Multi-Select Team Member & Role Combobox Dropdown
  const closeEmpCombo = () => {
    $('ops-emp-menu')?.classList.add('hidden');
    $('ops-emp-trigger')?.setAttribute('aria-expanded', 'false');
  };
  $('ops-emp-trigger')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const menu = $('ops-emp-menu');
    if (!menu) return;
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('ops-emp-trigger').setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      if ($('ops-emp-search')) $('ops-emp-search').value = '';
      renderOpsEmpComboList('');
      $('ops-emp-search')?.focus();
    }
  });
  $('ops-emp-search')?.addEventListener('input', (e) => renderOpsEmpComboList(e.target.value));
  $('ops-emp-search')?.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeEmpCombo(); });
  $('ops-emp-role-filter')?.addEventListener('change', (e) => {
    opsBuilderState.role = e.target.value;
    renderOpsEmpComboList($('ops-emp-search')?.value || '');
    renderOperationsReport();
  });
  $('ops-emp-select-all')?.addEventListener('click', () => {
    const matches = getOpsEmpComboMatches($('ops-emp-search')?.value || '');
    const set = new Set((opsBuilderState.employees || []).map((x) => x.toLowerCase()));
    matches.forEach((e) => set.add(String(e.actor_email || '').toLowerCase()));
    opsBuilderState.employees = Array.from(set);
    renderOpsEmpComboList($('ops-emp-search')?.value || '');
    renderOperationsReport();
  });
  $('ops-emp-clear')?.addEventListener('click', () => {
    opsBuilderState.employees = [];
    opsBuilderState.role = '';
    if ($('ops-emp-role-filter')) $('ops-emp-role-filter').value = '';
    if ($('ops-emp-search')) $('ops-emp-search').value = '';
    renderOpsEmpComboList('');
    renderOperationsReport();
  });
  $('ops-custom-title')?.addEventListener('input', (e) => { opsBuilderState.title = e.target.value; syncOpsBuilderControls(); });
  $('ops-custom-audience')?.addEventListener('input', (e) => { opsBuilderState.audience = e.target.value; syncOpsBuilderControls(); });

  document.querySelectorAll('#ops-section-chips input[data-ops-sec]').forEach((cb) => {
    cb.addEventListener('change', () => {
      opsBuilderState.sections[cb.dataset.opsSec] = cb.checked;
      opsBuilderState.preset = 'custom';
      syncOpsBuilderControls();
    });
  });

  $('ops-save-view-btn')?.addEventListener('click', () => {
    const views = loadSavedOpsViews();
    const label = opsBuilderState.title.trim() || `${opsBuilderState.matter ? '#' + opsBuilderState.matter : 'All Matters'} (${opsBuilderState.windowDays === 'all' ? 'All Time' : opsBuilderState.windowDays + 'd'})`;
    const id = 'v_' + Date.now();
    views.unshift({
      id,
      name: label,
      state: {
        preset: opsBuilderState.preset,
        windowDays: opsBuilderState.windowDays,
        matter: opsBuilderState.matter,
        category: opsBuilderState.category,
        employee: opsBuilderState.employee,
        title: opsBuilderState.title,
        audience: opsBuilderState.audience,
        sections: { ...opsBuilderState.sections },
      },
    });
    saveOpsViewsList(views);
    populateOpsSavedViewsSelect(id);
  });

  $('ops-saved-views')?.addEventListener('change', (e) => {
    const id = e.target.value;
    $('ops-delete-view-btn')?.classList.toggle('hidden', !id);
    if (!id) return;
    const found = loadSavedOpsViews().find((v) => v.id === id);
    if (!found) return;
    Object.assign(opsBuilderState, found.state, { sections: { ...found.state.sections } });
    syncOpsBuilderControls();
    renderOperationsReport();
  });

  $('ops-delete-view-btn')?.addEventListener('click', () => {
    const sel = $('ops-saved-views');
    if (!sel?.value) return;
    const next = loadSavedOpsViews().filter((v) => v.id !== sel.value);
    saveOpsViewsList(next);
    populateOpsSavedViewsSelect('');
  });

  $('export-pm-csv')?.addEventListener('click', () => {
    const ctx = getOpsFilteredContext();
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [
      ['Job ID', 'Matter', 'Category', 'Priority', 'Status', 'Assignee', 'Title', 'Created (UTC)'],
      ...ctx.tickets.map((t) => [
        formatJobId(t.ticket_id),
        t.matter_code ? '#' + t.matter_code : '',
        t.category || '',
        t.priority || 'Standard',
        t.status || '',
        t.assignee_email || 'Unassigned',
        t.title || '',
        t.created_at || '',
      ]),
    ];
    const csv = rows.map((r) => r.map(esc).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tracer-ops-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

function renderOperationsReport() {
  wireOpsBuilder();
  const rep = state.opsReport;
  if (!rep || !$('ops-kpis')) return;

  // Populate dynamic Matter (searchable multi-select combobox + law firm filter) & Employee dropdowns
  const allMatters = rep.matter_profitability || [];
  const firmSel = $('ops-matter-firm-filter');
  if (firmSel) {
    const firms = Array.from(new Set(allMatters.map((m) => m.client).filter(Boolean))).sort();
    const curF = opsBuilderState.firm;
    firmSel.innerHTML = `<option value="">All law firms / clients (${firms.length})</option>${firms
      .map((f) => `<option value="${escapeHtml(f)}"${f === curF ? ' selected' : ''}>${escapeHtml(f)}</option>`)
      .join('')}`;
  }
  const selCount = (opsBuilderState.matters || []).length;
  if ($('ops-matter-label')) {
    if (selCount === 1) {
      const m = allMatters.find((x) => String(x.matter_code) === String(opsBuilderState.matters[0]));
      $('ops-matter-label').textContent = m ? `#${m.matter_code} · ${m.matter_name}` : `Matter #${opsBuilderState.matters[0]}`;
    } else if (selCount > 1) {
      $('ops-matter-label').textContent = `${selCount} matters selected`;
    } else if (opsBuilderState.firm) {
      $('ops-matter-label').textContent = `${opsBuilderState.firm}`;
    } else {
      $('ops-matter-label').textContent = `All active matters (${allMatters.length})`;
    }
  }
  const allEmps = rep.employee_daily_stats || [];
  const roleSel = $('ops-emp-role-filter');
  if (roleSel) {
    const roles = Array.from(new Set(allEmps.map((e) => e.actor_role).filter(Boolean))).sort();
    const curR = opsBuilderState.role;
    roleSel.innerHTML = `<option value="">All roles (${roles.length})</option>${roles
      .map((r) => `<option value="${escapeHtml(r)}"${r === curR ? ' selected' : ''}>${escapeHtml(r)}</option>`)
      .join('')}`;
  }
  const empCount = (opsBuilderState.employees || []).length;
  if ($('ops-emp-label')) {
    if (empCount === 1) {
      const found = allEmps.find((e) => String(e.actor_email).toLowerCase() === opsBuilderState.employees[0].toLowerCase());
      $('ops-emp-label').textContent = found ? `${found.actor_name} (${found.actor_role})` : opsBuilderState.employees[0];
    } else if (empCount > 1) {
      $('ops-emp-label').textContent = `${empCount} team members selected`;
    } else if (opsBuilderState.role) {
      $('ops-emp-label').textContent = `Role: ${opsBuilderState.role}`;
    } else {
      $('ops-emp-label').textContent = `All team members (${allEmps.length})`;
    }
  }

  syncOpsBuilderControls();
  const ctx = getOpsFilteredContext();
  const k = ctx.kpis;
  const compPct = k.totalTickets ? Math.round((k.closedTickets / k.totalTickets) * 100) : 0;

  if ($('ops-filter-summary')) {
    const matterPart = selCount === 1
      ? `Matter #${opsBuilderState.matters[0]}`
      : selCount > 1
      ? `${selCount} Matters Selected`
      : opsBuilderState.firm
      ? opsBuilderState.firm
      : 'All Matters';
    const parts = [matterPart, ctx.windowLabel];
    if (opsBuilderState.category) parts.push(opsBuilderState.category);
    if (empCount === 1) parts.push(opsBuilderState.employees[0]);
    else if (empCount > 1) parts.push(`${empCount} Staff`);
    else if (opsBuilderState.role) parts.push(`Role: ${opsBuilderState.role}`);
    $('ops-filter-summary').textContent = parts.join(' · ');
  }

  renderOpsWeeklyChanges(ctx);

  $('ops-kpis').innerHTML = `
    <div class="ops-kpi-card">
      <div class="ops-kpi-label">Est. Billable Revenue</div>
      <div class="ops-kpi-val">$${Number(k.totalRev || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
      <div class="ops-kpi-sub">${k.activeSows} active SOW${k.activeSows === 1 ? '' : 's'} backed</div>
    </div>
    <div class="ops-kpi-card kpi-emerald">
      <div class="ops-kpi-label">Completion Rate</div>
      <div class="ops-kpi-val">${k.closedTickets} / ${k.totalTickets}</div>
      <div class="ops-kpi-sub">${compPct}% jobs closed in scope</div>
    </div>
    <div class="ops-kpi-card kpi-amber">
      <div class="ops-kpi-label">QA &amp; Closure Sign-Offs</div>
      <div class="ops-kpi-val">${k.qaSigned} QC · ${k.coordSigned} Closed</div>
      <div class="ops-kpi-sub">Verified workflow checkpoints</div>
    </div>
    <div class="ops-kpi-card kpi-slate">
      <div class="ops-kpi-label">Physical Scan Volume</div>
      <div class="ops-kpi-val">${k.totalPages.toLocaleString()} pgs</div>
      <div class="ops-kpi-sub">${ctx.matters.length} tracked matter${ctx.matters.length === 1 ? '' : 's'}</div>
    </div>
  `;

  if ($('ops-rev-total-pill')) {
    $('ops-rev-total-pill').textContent = `$${Number(k.totalRev || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  const totalActions = ctx.employees.reduce((s, e) => s + Number(e.total_actions || 0), 0);
  if ($('ops-act-total-pill')) {
    $('ops-act-total-pill').textContent = `${totalActions.toLocaleString()} action${totalActions === 1 ? '' : 's'}`;
  }

  renderBarChart(
    'ops-revenue-chart',
    [
      { label: 'Ingestion Processing', val: k.estIngest },
      { label: 'Monthly Vault Hosting', val: k.estHost },
      { label: 'Physical Scan / OCR Conversion', val: k.estConv },
      { label: 'Production Deliverables', val: k.estProd },
    ],
    (v) => `$${Number(v).toFixed(2)}`
  );

  renderBarChart(
    'ops-employee-chart',
    ctx.employees.map((e) => ({ label: `${e.actor_name} (${e.actor_role})`, val: e.total_actions })),
    (v) => `${v} actions`
  );

  if ($('ops-emp-count')) $('ops-emp-count').textContent = `${ctx.employees.length} staff`;
  $('ops-employees-tbody').innerHTML = ctx.employees.length
    ? ctx.employees
        .map(
          (e) => `
          <tr class="ops-clickable" data-ops-drill="emp" data-ops-key="${escapeHtml(e.actor_email)}">
            <td><strong>${escapeHtml(e.actor_name)}</strong><div class="muted" style="font-size:11.5px;">${escapeHtml(e.actor_email)}</div></td>
            <td>${escapeHtml(e.actor_role)}</td>
            <td class="num">${e.tickets_created}</td>
            <td class="num">${e.phases_signed}</td>
            <td class="num">${e.conversion_updates}</td>
            <td class="num">${e.receipts_processed}</td>
            <td class="num">${e.tickets_closed}</td>
            <td><code>${formatUtc(e.last_active_utc)}</code></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="8" class="muted">No employee activity matches the active filters.</td></tr>`;

  if ($('ops-profit-count')) $('ops-profit-count').textContent = `${ctx.matters.length} matter${ctx.matters.length === 1 ? '' : 's'}`;
  $('ops-profit-tbody').innerHTML = ctx.matters.length
    ? ctx.matters
        .map(
          (m) => `
          <tr class="ops-clickable" data-ops-drill="matter" data-ops-key="${escapeHtml(m.matter_code)}">
            <td><strong>#${escapeHtml(m.matter_code)} · ${escapeHtml(m.matter_name)}</strong></td>
            <td>${escapeHtml(m.client)}</td>
            <td><code>${escapeHtml(m.sow_id)}</code></td>
            <td class="num">${m.ticket_count}</td>
            <td class="num">${m.pages_scanned.toLocaleString()}</td>
            <td class="num">$${(m.ingestion_revenue + m.hosting_revenue).toFixed(2)}</td>
            <td class="num">$${(m.conversion_revenue + m.production_revenue).toFixed(2)}</td>
            <td class="num"><strong>$${m.total_revenue.toFixed(2)}</strong></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="8" class="muted">No matters match the active filters.</td></tr>`;

  if ($('ops-audit-count')) $('ops-audit-count').textContent = `${ctx.activity.length} event${ctx.activity.length === 1 ? '' : 's'}`;
  $('ops-activity-tbody').innerHTML = ctx.activity.length
    ? ctx.activity
        .map(
          (a, idx) => `
          <tr class="ops-clickable" data-ops-drill="audit" data-ops-key="${idx}">
            <td><code>${formatUtc(a.created_at)}</code></td>
            <td><strong>${escapeHtml(a.actor_name)}</strong></td>
            <td><span class="badge badge-open">${escapeHtml(a.action_type)}</span></td>
            <td>${escapeHtml(a.ticket_id || (a.matter_code ? '#' + a.matter_code : '-'))}</td>
            <td>${escapeHtml(a.summary)}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted">No activity events match the active filters.</td></tr>`;

  wireOpsDrillHandlers(ctx);
}

function showOpsInspector({ title, subtitle, stats = [], rowsHtml = '', headers = [], filterBtn = null }) {
  const box = $('ops-inspector');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="ops-insp-head">
      <div>
        <h3>${escapeHtml(title)}</h3>
        <div class="ops-insp-meta">${escapeHtml(subtitle)}</div>
      </div>
      <div class="ops-insp-actions">
        ${filterBtn ? `<button type="button" id="ops-insp-apply-filter" class="btn-secondary btn-sm">${escapeHtml(filterBtn.label)}</button>` : ''}
        <button type="button" id="ops-insp-close" class="ops-icon-btn" title="Close inspector" aria-label="Close inspector"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>
    </div>
    ${stats.length ? `<div class="ops-insp-stats">${stats.map(([v, l]) => `<div class="ops-insp-stat"><b>${escapeHtml(v)}</b><span>${escapeHtml(l)}</span></div>`).join('')}</div>` : ''}
    ${headers.length ? `<div class="ops-table-wrap"><table class="data-table"><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead><tbody>${rowsHtml || `<tr><td colspan="${headers.length}" class="muted">No matching records in current scope.</td></tr>`}</tbody></table></div>` : ''}
  `;
  $('ops-insp-close')?.addEventListener('click', () => box.classList.add('hidden'));
  if (filterBtn) {
    $('ops-insp-apply-filter')?.addEventListener('click', () => {
      filterBtn.onClick();
      box.classList.add('hidden');
      renderOperationsReport();
    });
  }
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function wireOpsDrillHandlers(ctx) {
  const root = $('tab-reports');
  if (!root) return;
  root.querySelectorAll('[data-ops-drill]').forEach((el) => {
    el.addEventListener('click', () => {
      const kind = el.dataset.opsDrill;
      const key = el.dataset.opsKey || '';
      if (kind === 'matter') {
        const m = ctx.matters.find((x) => String(x.matter_code) === key);
        if (!m) return;
        const mTickets = ctx.tickets.filter((t) => String(t.matter_code || '') === key);
        showOpsInspector({
          title: `Matter #${m.matter_code} · ${m.matter_name}`,
          subtitle: `${m.client} · SOW ${m.sow_id || 'Unassigned'} · ${mTickets.length} job${mTickets.length === 1 ? '' : 's'} in active window`,
          stats: [
            [`$${Number(m.total_revenue || 0).toFixed(2)}`, 'Total Est. Revenue'],
            [`$${Number(m.ingestion_revenue || 0).toFixed(2)}`, 'Ingestion Revenue'],
            [`$${Number(m.hosting_revenue || 0).toFixed(2)}`, 'Vault Hosting'],
            [`$${Number((m.conversion_revenue || 0) + (m.production_revenue || 0)).toFixed(2)}`, 'Scan + Production'],
            [Number(m.pages_scanned || 0).toLocaleString(), 'Pages Scanned'],
          ],
          headers: ['Job ID', 'Category', 'Priority', 'Status', 'Assignee', 'Title'],
          rowsHtml: mTickets.map((t) => `<tr><td><strong>${formatJobId(t.ticket_id)}</strong></td><td>${escapeHtml(t.category || '-')}</td><td>${escapeHtml(t.priority || 'Standard')}</td><td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td><td>${escapeHtml(t.assignee_email || 'Unassigned')}</td><td>${escapeHtml(t.title)}</td></tr>`).join(''),
          filterBtn: { label: `Filter report to #${m.matter_code}`, onClick: () => { opsBuilderState.matter = String(m.matter_code); } },
        });
      } else if (kind === 'emp') {
        const e = ctx.employees.find((x) => String(x.actor_email).toLowerCase() === key.toLowerCase());
        if (!e) return;
        const eTickets = ctx.tickets.filter((t) => String(t.assignee_email || '').toLowerCase() === key.toLowerCase());
        showOpsInspector({
          title: `${e.actor_name} (${e.actor_role})`,
          subtitle: `${e.actor_email} · Last active ${formatUtc(e.last_active_utc)}`,
          stats: [
            [String(e.total_actions || 0), 'Total Actions'],
            [String(e.tickets_created || 0), 'Jobs Created'],
            [String(e.phases_signed || 0), 'Stages Completed'],
            [String(e.receipts_processed || 0), 'Receipts Processed'],
            [String(e.tickets_closed || 0), 'Jobs Closed'],
          ],
          headers: ['Job ID', 'Matter', 'Category', 'Priority', 'Status', 'Title'],
          rowsHtml: eTickets.map((t) => `<tr><td><strong>${formatJobId(t.ticket_id)}</strong></td><td>#${escapeHtml(t.matter_code || '-')}</td><td>${escapeHtml(t.category || '-')}</td><td>${escapeHtml(t.priority || 'Standard')}</td><td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td><td>${escapeHtml(t.title)}</td></tr>`).join(''),
          filterBtn: { label: `Filter report to ${e.actor_name}`, onClick: () => { opsBuilderState.employee = e.actor_email; } },
        });
      } else if (kind === 'pulse') {
        let subset = ctx.tickets;
        let label = 'All Jobs in Scope';
        if (key === 'ingest') { subset = ctx.tickets.filter((t) => /ingest/i.test(t.category || '')); label = 'Ingestion Jobs'; }
        else if (key === 'prod') { subset = ctx.tickets.filter((t) => /prod/i.test(t.category || '')); label = 'Production Export Jobs'; }
        else if (key === 'open') { subset = ctx.tickets.filter((t) => t.status !== 'Closed'); label = 'Active / Open Jobs'; }
        else if (key === 'rush') { subset = ctx.tickets.filter((t) => /high|deadline|urgent|rush|sec/i.test(t.priority || '')); label = 'Rush / SEC Priority Jobs'; }
        showOpsInspector({
          title: `${label} (${subset.length})`,
          subtitle: `Drill-down from Operational Activity Pulse · ${$('ops-filter-summary')?.textContent || ''}`,
          headers: ['Job ID', 'Matter', 'Category', 'Priority', 'Status', 'Assignee', 'Title'],
          rowsHtml: subset.map((t) => `<tr><td><strong>${formatJobId(t.ticket_id)}</strong></td><td>#${escapeHtml(t.matter_code || '-')}</td><td>${escapeHtml(t.category || '-')}</td><td>${escapeHtml(t.priority || 'Standard')}</td><td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td><td>${escapeHtml(t.assignee_email || 'Unassigned')}</td><td>${escapeHtml(t.title)}</td></tr>`).join(''),
        });
      } else if (kind === 'audit') {
        const a = ctx.activity[Number(key)];
        if (!a) return;
        showOpsInspector({
          title: `${a.action_type} · ${a.ticket_id || (a.matter_code ? '#' + a.matter_code : 'System Event')}`,
          subtitle: `Recorded ${formatUtc(a.created_at)} by ${a.actor_name}`,
          stats: [
            [a.actor_name || '-', 'Actor'],
            [a.action_type || '-', 'Event Type'],
            [a.ticket_id || '-', 'Ticket Ref'],
            [a.matter_code ? '#' + a.matter_code : '-', 'Matter Ref'],
          ],
          headers: ['Event Summary'],
          rowsHtml: `<tr><td>${escapeHtml(a.summary || 'No additional detail recorded.')}</td></tr>`,
        });
      }
    });
  });
}

function getClientExtras(key) {
  try { return JSON.parse(localStorage.getItem(`tracer_client_extra_${(key || '').toLowerCase()}`) || '{}'); } catch { return {}; }
}


function openClientDetailModal(c) {
  const ex = { ...getClientExtras(c.firm_domain || c.name), ...c.onboarding };
  const linkedMatters = (state.matters || []).filter((m) => (m.client || '').toLowerCase() === (c.name || '').toLowerCase());
  $('client-detail-title').textContent = `${c.name} (${clientNumber(c.client_id)})`;
  $('client-detail-sub').textContent = `${ex.org_type || 'Law Firm / Client Organization'} · SFTP Domain: /${c.firm_domain}/`;
  $('client-detail-body').innerHTML = `
    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#1d4ed8;margin:0 0 8px;">1. Organization &amp; Legal Entity</div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px;margin-bottom:16px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Client ID</div><strong>${escapeHtml(clientNumber(c.client_id))}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Organization Type</div><strong>${escapeHtml(ex.org_type || 'Law Firm (AmLaw / Litigation)')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">FTP / Email Domain</div><code>/${escapeHtml(c.firm_domain)}/</code></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Tax ID / EIN</div><strong>${escapeHtml(ex.ein || '—')}</strong></div>
      <div style="grid-column:1/-1;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Primary Office &amp; Billing Address</div><strong>${escapeHtml(c.billing_address || '—')}</strong></div>
    </div>

    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#1d4ed8;margin:0 0 8px;">2. Key Contacts &amp; Escalation</div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px;margin-bottom:16px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Primary Counsel</div><strong>${escapeHtml(c.primary_contact || '—')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Primary Email</div><strong>${escapeHtml(c.contact_email || '—')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Primary Phone</div><strong>${escapeHtml(c.contact_phone || '—')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Litigation Support Contact</div><strong>${escapeHtml(ex.litsupp || '—')}</strong></div>
      <div style="grid-column:1/-1;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Accounts Payable / Billing Email</div><strong>${escapeHtml(ex.ap_email || c.contact_email || '—')}</strong></div>
    </div>

    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#1d4ed8;margin:0 0 8px;">3. Billing, SOW &amp; Commercial Terms</div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px;margin-bottom:16px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Billing Model</div><strong>${escapeHtml(ex.billing_model || 'Per-GB Hosting + Processing + PM Hourly')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Payment Terms</div><strong>${escapeHtml(ex.pay_terms || 'Net 30')}</strong></div>
      <div style="grid-column:1/-1;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Default Hosting Rate</div><strong>$${escapeHtml(ex.host_rate || '18.00')} / GB / Mo</strong></div>
    </div>

    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#1d4ed8;margin:0 0 8px;">4. Security, Compliance &amp; Active Matters (${linkedMatters.length})</div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Compliance Framework</div><strong>${escapeHtml(ex.compliance || 'SOC 2 Type II (Standard)')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Data Residency Region</div><strong>${escapeHtml(ex.region || 'US-East (Ashburn)')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Default Production Format</div><strong>${escapeHtml(ex.prod_fmt || '300 DPI TIFF + Concordance (.DAT / .OPT)')}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Active Matters</div><strong>${linkedMatters.length ? linkedMatters.map((m) => `#${escapeHtml(m.matter_code)} ${escapeHtml(m.name)}`).join(', ') : 'None yet'}</strong></div>
      <div><div class="muted">Default Time Zone</div><strong>${escapeHtml(ex.tz || '—')}</strong></div>
      <div><div class="muted">Standing Legal Instructions</div><strong>${escapeHtml(ex.notes || '—')}</strong></div>
    </div>
  `;
  $('client-detail-modal')?.classList.remove('hidden');
}

function renderClients() {
  if ($('badge-clients')) $('badge-clients').textContent = state.clients.length;
  const tbody = $('clients-tbody');
  if (!tbody) return;
  if (!state.clients.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No client organizations onboarded yet. Click "+ Onboard New Client" above.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.clients
    .map(
      (c, idx) => `
      <tr data-client-idx="${idx}" style="cursor:pointer;" title="Click to inspect full client profile">
        <td><strong>${escapeHtml(clientNumber(c.client_id))}</strong></td>
        <td><strong>${escapeHtml(c.name)}</strong><div class="muted" style="font-size:11.5px;">${escapeHtml(c.billing_address || '')}</div></td>
        <td class="nowrap"><code>/${escapeHtml(c.firm_domain)}/</code></td>
        <td>${escapeHtml(c.primary_contact)}</td>
        <td class="nowrap">${escapeHtml(c.contact_email)}</td>
        <td class="nowrap">${escapeHtml(c.contact_phone || '—')}</td>
      </tr>`
    )
    .join('');
  tbody.querySelectorAll('tr[data-client-idx]').forEach((row) => {
    row.addEventListener('click', () => {
      if (window.getSelection && window.getSelection().toString().trim().length > 0) return;
      openClientDetailModal(state.clients[Number(row.dataset.clientIdx)]);
    });
  });
}

const itStatuses = ['Open', 'In Progress', 'Resolved', 'Closed'];
let itFilter = 'All';

function canManageIt() {
  const scopes = state.user?.scopes || [];
  return scopes.includes('it:manage') || scopes.includes('admin:all');
}

function itMessage(text, error = false) {
  $('it-message').textContent = text;
  $('it-message').classList.toggle('it-error', error);
}

function applyItFilter() {
  const tickets = state.itTickets;
  const counts = { All: tickets.length, Critical: 0 };
  const byId = new Map();
  for (const ticket of tickets) {
    const critical = ticket.priority === 'Critical Outage' && ['Open', 'In Progress'].includes(ticket.status);
    if (critical) counts.Critical++;
    counts[ticket.status] = (counts[ticket.status] || 0) + 1;
    byId.set(ticket.it_ticket_id, itFilter === 'All' || itFilter === ticket.status || (itFilter === 'Critical' && critical));
  }
  document.querySelectorAll('[data-it-filter]').forEach((button) => {
    const name = button.dataset.itFilter;
    button.setAttribute('aria-pressed', String(itFilter === name));
    button.querySelector('strong').textContent = state.itLoadError ? '—' : counts[name] || 0;
  });
  $('it-tbody').querySelectorAll('[data-it-row]').forEach(row => {
    row.classList.toggle('hidden', !byId.get(row.dataset.itRow));
  });
  $('it-empty').classList.toggle('hidden', Boolean(counts[itFilter]));
  $('it-empty').firstElementChild.textContent = state.itLoadError || (tickets.length
    ? 'No tickets match this filter.' : 'No support tickets yet. Use New IT Ticket to submit a request.');
}

function renderItTickets() {
  const tbody = $('it-tbody');
  const manage = canManageIt();
  $('manage-it-templates')?.classList.toggle('hidden', !manage);
  $('it-assignment').classList.toggle('hidden', !manage);
  const drafts = new Map();
  for (const input of tbody.querySelectorAll('[data-it-notes]')) {
    if (input.value !== input.defaultValue) drafts.set(input.dataset.itNotes, input.value);
  }
  tbody.innerHTML = state.itTickets.map((it) => {
    const id = escapeHtml(it.it_ticket_id);
    return `
      <tr data-it-row="${id}">
        <td><button type="button" class="it-link" data-it-open="${id}">${id}</button></td>
        <td><strong>${escapeHtml(it.title)}</strong><div class="muted">${escapeHtml(it.category)}</div></td>
        <td>${priorityBadge(it.priority)}</td>
        <td>${escapeHtml(it.requester_email)}</td>
        <td>${manage ? `<select data-it-status="${id}" aria-label="Status for ${id}">
          ${itStatuses.map(s => `<option ${s === it.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>` : `<span class="badge ${statusClass(it.status)}">${escapeHtml(it.status)}</span>`}</td>
        <td>${manage ? `<div class="it-notes">
          <input data-it-notes="${id}" aria-label="Resolution notes for ${id}" value="${escapeHtml(it.resolution_notes)}" placeholder="Resolution notes" />
          <button type="button" class="btn-secondary btn-sm" data-it-save="${id}">Save</button>
        </div>` : escapeHtml(it.resolution_notes || 'No resolution notes yet.')}</td>
      </tr>`;
  }).join('') + '<tr id="it-empty"><td colspan="6"></td></tr>';
  for (const input of tbody.querySelectorAll('[data-it-notes]')) {
    if (drafts.has(input.dataset.itNotes)) input.value = drafts.get(input.dataset.itNotes);
  }
  applyItFilter();
}

$('it-filters').addEventListener('click', (event) => {
  const filter = event.target.closest('[data-it-filter]');
  if (!filter) return;
  itFilter = filter.dataset.itFilter;
  applyItFilter();
});

$('refresh-it').addEventListener('click', async () => {
  $('refresh-it').disabled = true;
  $('it-tbody').inert = true;
  itMessage('Refreshing…');
  try {
    const previous = state.itTickets;
    const [tickets, templates] = await Promise.all([
      api('/api/it-tickets'), api('/api/it-templates').catch(() => null),
    ]);
    if (state.itTickets !== previous) return;
    state.itTickets = tickets;
    if (templates) {
      state.itTemplates = templates;
      renderItTemplateOptions();
    }
    state.itLoadError = '';
    renderItTickets();
    itMessage(templates ? 'Queue updated.' : 'Queue updated. Could not refresh request types.', !templates);
  } catch (error) {
    itMessage('Refresh failed. ' + error.message, true);
  } finally {
    $('it-tbody').inert = false;
    $('refresh-it').disabled = false;
  }
});

async function saveItTicket(row, changes) {
  if (!canManageIt()) return;
  const id = row.dataset.itRow;
  const ticket = state.itTickets.find(t => t.it_ticket_id === id);
  const controls = row.querySelectorAll('select, input, button');
  controls.forEach(control => { control.disabled = true; });
  $('refresh-it').disabled = true;
  itMessage('Saving ' + id + '…');
  try {
    const saved = await api('/api/it-tickets/' + encodeURIComponent(id), {
      method: 'PATCH', body: JSON.stringify(changes),
    });
    Object.assign(ticket, changes, { updated_at: saved.updated_at });
    if ('resolution_notes' in changes) {
      const input = row.querySelector('input');
      input.defaultValue = input.value = changes.resolution_notes;
    }
    applyItFilter();
    itMessage(id + ' saved.');
  } catch (error) {
    row.querySelector('select').value = ticket.status;
    itMessage('Could not save ' + id + '. ' + error.message, true);
  } finally {
    controls.forEach(control => { control.disabled = false; });
    $('refresh-it').disabled = Boolean($('it-tbody').querySelector('select:disabled'));
  }
}

$('it-tbody').addEventListener('change', (event) => {
  if (event.target.matches('[data-it-status]')) {
    saveItTicket(event.target.closest('tr'), { status: event.target.value });
  }
});

function canProvisionStaff() {
  return (state.user?.scopes || []).includes('admin:all');
}
// What this person's role lets them do in Desk (administrators can do everything). Loaded when Desk opens.
function hasAbility(key) {
  return canProvisionStaff() || (state.abilities || []).includes(key);
}
async function loadAbilities() {
  try {
    const data = await api('/api/roles');
    state.abilities = data.mine || [];
    state.roleCatalog = data.catalog || [];
  } catch (err) { state.abilities = []; }
}

function openStaffDetailModal(u) {
  const canEditIT = canProvisionStaff() && u.desk_access && !u.is_admin && u.can_edit_it_access;
  const canChangeRole = canProvisionStaff() && !isDemoAccount(u.email);
  const assignedCount = (state.tickets || []).filter((t) => t.assignee_email === u.email && t.status !== 'Closed').length;
  $('staff-detail-title').textContent = u.display_name || u.email;
  $('staff-detail-sub').textContent = `${u.role || 'Staff Member'} · ${u.email}`;
  $('staff-detail-body').innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(2,minmax(160px,1fr));gap:10px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Display Name</div><strong>${u.display_name}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Work Email</div><strong>${escapeHtml(u.email)}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Role Title</div><strong>${u.role || '—'}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Active Assigned Jobs</div><strong>${assignedCount}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">tracer Desk Access</div><span class="badge ${u.desk_access ? 'badge-closed' : 'badge-blocked'}">${u.desk_access ? 'Allowed' : '403 Blocked'}</span></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">tracer Discovery Access</div><span class="badge ${u.discovery_access ? 'badge-closed' : 'badge-blocked'}">${u.discovery_access ? 'Allowed' : '403 Blocked'}</span></div>
    </div>
    ${canChangeRole ? `
    <form id="staff-role-form" class="staff-role-form">
      <label for="staff-role-select"><strong>Role</strong><small>Their access follows the role they hold. Roles are set up under Roles.</small></label>
      <div class="staff-role-row">
        <select id="staff-role-select" disabled><option>Loading roles...</option></select>
        <button type="submit" class="btn-secondary btn-sm" disabled>Save role</button>
      </div>
      <p id="staff-role-msg" class="muted" role="status"></p>
    </form>` : ''}
    ${canEditIT ? `
    <form id="staff-it-form" style="margin-top:16px;border-top:1px solid var(--border);padding-top:14px;">
      <label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <input id="staff-it-manage" type="checkbox" style="width:auto;" ${u.it_manage ? 'checked' : ''} />
        Manage Internal IT tickets
      </label>
      <button type="submit" class="btn-secondary" disabled>Save IT access</button>
      <p id="staff-it-msg" class="muted" role="status"></p>
    </form>` : ''}
    ${canResetPassword(u) ? `
    <form id="staff-reset-form" class="login-form" style="margin-top:16px;border-top:1px solid #e2e8f0;padding-top:14px;">
      <strong style="font-size:13px;">Reset password</strong>
      <label><span>New password for ${escapeHtml(u.email)}</span><input id="staff-reset-pass" type="password" autocomplete="new-password" minlength="12" placeholder="At least 12 characters" required /></label>
      <div id="staff-reset-msg" class="hidden" role="status" style="font-size:12.5px;"></div>
      <button type="submit" class="btn-secondary">Set new password</button>
    </form>` : ''}
  `;
  if (canChangeRole) {
    const select = $('staff-role-select'), save = $('staff-role-form').querySelector('button'), status = $('staff-role-msg');
    api('/api/roles').then((data) => {
      const names = data.roles.map(r => r.name);
      const held = names.find(n => n.toLowerCase() === String(u.role || '').toLowerCase());
      const extra = held || !u.role ? '' : `<option value="" selected disabled>${escapeHtml(u.role)} (not on the chart)</option>`;
      select.innerHTML = extra + names.map(n => `<option value="${escapeHtml(n)}" ${n === held ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('');
      select.disabled = false;
      const changed = () => { save.disabled = !select.value || select.value === held; status.textContent = ''; };
      select.addEventListener('change', changed);
      $('staff-role-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (save.disabled) return;
        save.disabled = select.disabled = true;
        status.className = 'muted'; status.textContent = 'Saving...';
        try {
          const done = await api('/api/staff/role', { method: 'PATCH', body: JSON.stringify({ email: u.email, role: select.value }) });
          u.role = done.role;
          renderDirectory();
          if (isDeskAdmin()) { loadRoles(); loadCharts(); }
          openStaffDetailModal(u);
          const msg = $('staff-role-msg');
          if (msg) msg.textContent = done.from === done.role ? 'Already in that role.' : `Role changed to ${done.role}. Their access follows it right away.`;
        } catch (error) {
          status.className = 'alert-error'; status.textContent = error.message;
          select.disabled = false; changed();
        }
      });
    }).catch(() => { select.innerHTML = '<option>Roles unavailable</option>'; });
  }
  if (canEditIT) {
    const checkbox = $('staff-it-manage');
    const save = $('staff-it-form').querySelector('button');
    const status = $('staff-it-msg');
    checkbox.addEventListener('change', () => {
      save.disabled = checkbox.checked === u.it_manage;
      status.textContent = '';
    });
    $('staff-it-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (save.disabled) return;
      const grant = checkbox.checked;
      save.disabled = checkbox.disabled = true;
      status.className = 'muted';
      status.textContent = 'Saving...';
      try {
        await api('/api/staff/it-access', {
          method: 'PATCH',
          body: JSON.stringify({ email: u.email, it_manage: grant }),
        });
        u.it_manage = grant;
        status.textContent = grant
          ? 'Access granted. Ask this staff member to sign out and sign in again.'
          : 'IT management access removed.';
      } catch (error) {
        status.className = 'alert-error';
        status.textContent = error.message;
        save.disabled = false;
      } finally {
        checkbox.disabled = false;
      }
    });
  }
  $('staff-reset-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('staff-reset-msg');
    try {
      await api('/api/staff/reset-password', {
        method: 'POST',
        body: JSON.stringify({ email: u.email, new_password: $('staff-reset-pass').value }),
      });
      msg.className = 'badge badge-closed';
      msg.textContent = 'Password changed. Share it with them securely.';
      $('staff-reset-pass').value = '';
    } catch (ex) {
      msg.className = 'alert-error';
      msg.textContent = ex.message;
    }
  });
  $('staff-detail-modal')?.classList.remove('hidden');
}

function canResetPassword(u) {
  return canProvisionStaff() && !isDemoAccount(u.email) && u.email.toLowerCase() !== String(state.user?.email || '').toLowerCase();
}

function renderDirectory() {
  $('open-new-staff-btn').classList.toggle('hidden', !canProvisionStaff());
  const tbody = $('directory-tbody');
  if (!tbody) return;
  tbody.innerHTML = state.directory
    .map(
      (u, idx) => `
      <tr data-staff-idx="${idx}" style="cursor:pointer;" title="Click to view staff access profile">
        <td><strong>${u.display_name}</strong></td>
        <td>${escapeHtml(u.email)}</td>
        <td>${u.role}</td>
        <td><span class="badge ${u.desk_access ? 'badge-closed' : 'badge-blocked'}">${u.desk_access ? 'Allowed' : '403 Blocked'}</span></td>
        <td><span class="badge ${u.discovery_access ? 'badge-closed' : 'badge-blocked'}">${u.discovery_access ? 'Allowed' : '403 Blocked'}</span></td>
      </tr>`
    )
    .join('');
  tbody.querySelectorAll('tr[data-staff-idx]').forEach((row) => {
    row.addEventListener('click', () => {
      if (window.getSelection && window.getSelection().toString().trim().length > 0) return;
      openStaffDetailModal(state.directory[Number(row.dataset.staffIdx)]);
    });
  });
}

async function refreshData() {
  const [matters, tickets, billing, sows, clients, itResult, itTemplates, templates, opsReport, directory, jobTagReply, jobLabelReply] = await Promise.all([
    api('/api/matters'),
    api('/api/tickets'),
    api('/api/billing/summary'),
    api('/api/sows').catch(() => []),
    api('/api/clients').catch(() => []),
    api('/api/it-tickets').then(
      (tickets) => ({ tickets, error: '' }),
      (err) => ({ tickets: [], error: err.message || 'Unable to load IT tickets.' })
    ),
    api('/api/it-templates').catch(() => []),
    api('/api/templates').catch(() => []),
    api('/api/reports/operations').catch(() => null),
    api('/api/directory'),
    api('/api/job-tags').catch(() => null),
    api('/api/job-labels').catch(() => null),
  ]);
  if (jobTagReply?.tags) { state.jobTags = jobTagReply.tags; state.tagPalette = jobTagReply.palette; paintTagMenus(); }
  if (jobLabelReply?.tags) { state.jobLabels = jobLabelReply.tags; paintLabelMenus(); }
  state.matters = matters;
  state.tickets = splitInactive(tickets);
  jobsBadge.update(state.tickets);
  openTicketTabs = openTicketTabs.filter(id => tickets.some(t => t.ticket_id === id));
  renderOpenTicketTabs(state.selectedTicketId);
  state.billing = billing;
  state.sows = sows;
  state.clients = clients;
  state.itTickets = itResult.tickets;
  state.itTemplates = itTemplates;
  renderItTemplateOptions();
  state.itLoadError = itResult.error;
  state.templates = templates;
  state.opsReport = opsReport;
  state.directory = directory;
  populateAssigneeDropdowns();
  renderMatters();
  renderDashboard();
  renderQueue();
  renderWorkflowBuilder();
  renderBilling();
  renderSows();
  renderClients();
  renderItTickets();
  renderOperationsReport();
  renderDirectory();
  if ($('desk-workspace').value === 'client' && state.selectedTicketId && !$('issue-shell').classList.contains('hidden')) {
    await renderTicketDetail();
  }
}

function siblingUrl(targetApp) {
  const { protocol, hostname, port } = window.location;
  if (hostname.startsWith('desk.')) {
    return `${protocol}//${hostname.replace(/^desk\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  if (hostname.startsWith('discovery.')) {
    return `${protocol}//${hostname.replace(/^discovery\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  if (hostname.startsWith('drop.')) {
    return `${protocol}//${hostname.replace(/^drop\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    const ports = { desk: '4001', discovery: '4002', drop: '4003' };
    return `${protocol}//${hostname}:${ports[targetApp] || '4001'}`;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    return `https://${targetApp}.${hostname}.nip.io`;
  }
  return `${protocol}//${targetApp}.${hostname}${port ? ':' + port : ''}`;
}

function userHasDiscoveryScope(user) {
  if (!user || !user.scopes) return false;
  return user.scopes.some((s) => s.startsWith('data:') || s === 'admin:all');
}

function showHome() {
  dashboardLayout.leave();
  $('login-view').classList.add('hidden');
  $('app-view').classList.add('hidden');
  $('home-view').classList.remove('hidden');
  $('home-greeting').textContent = `Welcome back, ${state.user.display_name}`;
  $('home-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  const openCount = state.tickets.filter((t) => t.status !== 'Closed').length;
  $('hub-desk-stats').innerHTML = `<strong>${openCount}</strong> open requests · <strong>${state.templates.length}</strong> workflow templates · <strong>${state.sows.length}</strong> active SOWs`;

  const hasDisc = userHasDiscoveryScope(state.user);
  const discCard = $('hub-discovery-card');
  const discBadge = $('hub-discovery-badge');
  const discBtn = $('open-discovery-btn');
  if (hasDisc) {
    discCard.classList.remove('hub-card-locked');
    discBadge.className = 'badge badge-closed';
    discBadge.textContent = 'Authorized';
    discBtn.disabled = false;
    discBtn.textContent = 'Open tracer Discovery in New Tab ↗';
  } else {
    discCard.classList.add('hub-card-locked');
    discBadge.className = 'badge badge-blocked';
    discBadge.textContent = '403 Restricted';
    discBtn.disabled = true;
    discBtn.textContent = 'Restricted (Desk-Only Account)';
  }
}

function showWorkspace() {
  $('login-view').classList.add('hidden');
  $('home-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
}

async function bootAuthenticated(goDirectlyToWorkspace = false) {
  const recovery = $('workspace-recovery');
  recovery.classList.add('hidden');
  try {
    state.user = await api('/api/auth/me');
    layoutPrefs.apply();
    await loadAbilities();
    await timePreview.loadSettings();
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshData();
    deskAlerts.start();
    const urlParams = new URLSearchParams(window.location.search);
    const deepTicket = urlParams.get('ticket');
    if (deepTicket && state.tickets.some((t) => t.ticket_id === deepTicket)) {
      showWorkspace();
      await openTicketIssue(deepTicket);
    } else if (goDirectlyToWorkspace || layoutPrefs.skipHub()) {
      showWorkspace();
    } else {
      showHome();
    }
  } catch (err) {
    if (err.status !== 401) {
      for (const id of ['login-view', 'home-view', 'app-view']) $(id).classList.add('hidden');
      recovery.classList.remove('hidden');
      $('workspace-retry').onclick = () => bootAuthenticated(goDirectlyToWorkspace);
      return;
    }
    localStorage.removeItem('tracer_desk_token');
    state.token = null;
    await showSignedOut();
  }
}

async function performLogin() {
  $('login-error').classList.add('hidden');
  try {
    const email = $('email').value.trim();
    const password = $('password').value;
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    $('password').value = '';
    state.token = res.token;
    localStorage.setItem('tracer_desk_token', res.token);
    await bootAuthenticated(_deskDirectLaunch);
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').classList.remove('hidden');
  }
}

// Event Wiring
$('login-submit').addEventListener('click', performLogin);
$('login-form').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    performLogin();
  }
});
// ---------------------------------------------------------------------------
// First-run setup, demo accounts and the signed-out screen
// ---------------------------------------------------------------------------
let setupStatus = { state: 'production', demo_accounts: [] };

async function loadSetupStatus() {
  try {
    setupStatus = await api('/api/setup/status');
  } catch {
    setupStatus = { state: 'production', demo_accounts: [] };
  }
  $('demo-banner')?.classList.toggle('hidden', setupStatus.state !== 'demo');
  return setupStatus;
}

function isDemoAccount(email) {
  return (setupStatus.demo_accounts || []).some((a) => a.email.toLowerCase() === String(email || '').toLowerCase());
}

function renderDemoCards() {
  const section = $('demo-section');
  const grid = $('demo-grid');
  if (!section || !grid) return;
  const accounts = setupStatus.state === 'demo' ? setupStatus.demo_accounts || [] : [];
  section.classList.toggle('hidden', accounts.length === 0);
  grid.replaceChildren();
  if (!accounts.length) return;
  $('demo-label').textContent = `Demo accounts (password: ${setupStatus.demo_password}). Click one to fill the form.`;
  for (const a of accounts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sample-card' + (a.desk_access ? '' : ' sample-blocked');
    const name = document.createElement('strong');
    name.textContent = a.display_name;
    const role = document.createElement('span');
    role.textContent = a.desk_access ? a.role : `${a.role} · no Desk access`;
    if (!a.desk_access) role.className = 'text-danger';
    btn.append(name, role);
    btn.addEventListener('click', () => {
      $('email').value = a.email;
      $('password').value = setupStatus.demo_password;
    });
    grid.append(btn);
  }
}

async function showSignedOut() {
  for (const id of ['home-view', 'app-view', 'workspace-recovery']) $(id).classList.add('hidden');
  await loadSetupStatus();
  if (setupStatus.state === 'pending') {
    $('login-view').classList.add('hidden');
    $('setup-view').classList.remove('hidden');
    $('setup-code')?.focus();
    return;
  }
  $('setup-view').classList.add('hidden');
  renderDemoCards();
  $('login-view').classList.remove('hidden');
}

function selectedSetupMode() {
  return document.querySelector('input[name="setup-mode"]:checked')?.value || 'production';
}

function syncSetupMode() {
  const real = selectedSetupMode() === 'production';
  $('setup-admin-fields').classList.toggle('hidden', !real);
  $('setup-submit').textContent = real ? 'Create administrator and sign in' : 'Turn on demo accounts';
}
document.querySelectorAll('input[name="setup-mode"]').forEach((r) => r.addEventListener('change', syncSetupMode));

// Live "passwords don't match" feedback under a confirm-password field.
// Returns a check() that also runs on submit; true when the two fields agree.
function wirePasswordConfirm(passwordId, confirmId) {
  const pw = $(passwordId);
  const confirmInput = $(confirmId);
  if (!pw || !confirmInput) return () => true;
  const hint = document.createElement('div');
  hint.id = `${confirmId}-mismatch`;
  hint.className = 'field-error hidden';
  hint.setAttribute('aria-live', 'polite');
  hint.textContent = "Passwords don't match.";
  confirmInput.closest('label').insertAdjacentElement('afterend', hint);
  confirmInput.setAttribute('aria-describedby', hint.id);
  const check = (force = false) => {
    const typed = confirmInput.value.length > 0 || force;
    const bad = typed && confirmInput.value !== pw.value;
    hint.classList.toggle('hidden', !bad);
    confirmInput.classList.toggle('input-invalid', bad);
    confirmInput.setAttribute('aria-invalid', bad ? 'true' : 'false');
    return !bad;
  };
  pw.addEventListener('input', () => check());
  confirmInput.addEventListener('input', () => check());
  confirmInput.form?.addEventListener('reset', () => setTimeout(() => check(), 0));
  return check;
}
const setupPasswordsMatch = wirePasswordConfirm('setup-password', 'setup-password2');
const newPasswordsMatch = wirePasswordConfirm('cp-new', 'cp-new2');

$('setup-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('setup-error');
  err.classList.add('hidden');
  const mode = selectedSetupMode();
  const body = { code: $('setup-code').value.trim(), mode };
  if (!body.code) {
    err.textContent = 'Enter the setup code from the server log.';
    err.classList.remove('hidden');
    return;
  }
  if (mode === 'production') {
    body.display_name = $('setup-name').value.trim();
    body.email = $('setup-email').value.trim();
    body.password = $('setup-password').value;
    if (!setupPasswordsMatch(true)) {
      $('setup-password2').focus();
      return;
    }
  }
  const submit = $('setup-submit');
  submit.disabled = true;
  try {
    const res = await api('/api/setup/complete', { method: 'POST', body: JSON.stringify(body) });
    $('setup-password').value = '';
    $('setup-password2').value = '';
    if (mode === 'production') {
      state.token = res.token;
      localStorage.setItem('tracer_desk_token', res.token);
      $('setup-view').classList.add('hidden');
      await loadSetupStatus();
      await bootAuthenticated();
    } else {
      await showSignedOut();
    }
  } catch (ex) {
    err.textContent = ex.status === 409 ? 'Tracer is already set up. Reload the page to sign in.' : ex.message;
    err.classList.remove('hidden');
  } finally {
    submit.disabled = false;
  }
});

// Settings stays open while options are changed; only the X button or Escape closes it.
// Server storage on the Admin page: which server this is and how full its disk is.
function formatSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}
async function renderStorage() {
  const box = $('storage-panel');
  try {
    const r = await api('/api/admin/storage');
    const d = r.disk;
    const pct = d.total_bytes ? Math.round(d.used_bytes / d.total_bytes * 100) : 0;
    const tracerPct = d.total_bytes ? Math.max(d.tracer_bytes / d.total_bytes * 100, d.tracer_bytes ? 0.6 : 0) : 0;
    const level = pct >= 90 ? 'is-full' : pct >= 75 ? 'is-high' : '';
    const advice = pct >= 90 ? 'Almost full. Increase the disk or move data soon.'
      : pct >= 75 ? 'Getting full. Plan to increase the disk.' : 'Plenty of room.';
    const server = r.cloud?.name
      ? `<strong>${escapeHtml(r.cloud.name)}</strong> <span>${escapeHtml([r.cloud.provider, r.cloud.shape, r.cloud.region].filter(Boolean).join(' · '))}</span>`
      : `<strong>${escapeHtml(r.host)}</strong>`;
    box.innerHTML = `
      <div class="st-server">${STORAGE_ICON}<div>${server}</div></div>
      <div class="st-numbers"><strong>${formatSize(d.used_bytes)}</strong> used of ${formatSize(d.total_bytes)} · <strong>${formatSize(d.available_bytes)}</strong> free</div>
      <div class="st-bar ${level}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="Disk used: ${pct}%">
        <span class="st-used" style="width:${pct}%"></span><span class="st-tracer" style="width:${Math.min(tracerPct, pct)}%"></span>
      </div>
      <div class="st-legend"><span><i class="st-dot st-dot-tracer"></i>Tracer data ${formatSize(d.tracer_bytes)}</span><span><i class="st-dot st-dot-used"></i>System and other files</span><span class="st-pct ${level}">${pct}% full. ${advice}</span></div>
      <table class="st-parts"><tbody>${d.parts.map(p => `<tr><td>${escapeHtml(p.name)}</td><td>${formatSize(p.bytes)}</td></tr>`).join('')}</tbody></table>
      <p class="st-foot">Data folder ${escapeHtml(d.path)} · checked ${escapeHtml(new Date(r.checked_at).toLocaleString())} <button type="button" class="btn-secondary btn-sm" id="storage-refresh">Refresh</button></p>`;
    $('storage-refresh').onclick = () => { box.querySelector('.st-foot').style.opacity = .5; renderStorage(); };
  } catch (err) {
    box.innerHTML = `<p class="text-danger">${escapeHtml(err.message || 'Unable to read server storage.')}</p>`;
  }
}
const STORAGE_ICON = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/></svg>';

// Job tags editor on the Admin page (admins only); the tags apply to every job.
var tagDraft = [];
function renderTagEditor(status = '') {
  const box = $('tag-editor');
  if (!isDeskAdmin()) {
    box.innerHTML = `<div class="tag-chips">${jobTags().map(tagBadge).join('')}</div>
      <p class="settings-hint">Only administrators can change job tags.</p>`;
    return;
  }
  const palette = state.tagPalette || ['#64748b', '#1e40af', '#0e7490', '#047857', '#4d7c0f', '#a16207', '#c2410c', '#b91c1c', '#be185d', '#6d28d9'];
  box.innerHTML = `<ul class="tag-rows">${tagDraft.map((tag, i) => `
    <li data-i="${i}">
      <button type="button" class="tag-swatch" style="--tag:${tag.color}" aria-label="Colour for ${escapeHtml(tag.name || 'new tag')}" aria-expanded="${!!tag.picking}"></button>
      <input type="text" class="tag-name" maxlength="40" value="${escapeHtml(tag.name)}" aria-label="Tag name" placeholder="Tag name" />
      ${tagBadge({ name: tag.name || 'Preview', color: tag.color })}
      <button type="button" class="tag-move x-close" aria-label="Move up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
      <button type="button" class="tag-remove x-close" aria-label="Remove ${escapeHtml(tag.name)}"
        title="${tag.open_jobs ? `On ${tag.open_jobs} open job${tag.open_jobs === 1 ? '' : 's'}. Change those jobs first.` : 'Remove tag'}" ${tag.open_jobs || tagDraft.length === 1 ? 'disabled' : ''}>&times;</button>
      ${tag.picking ? `<div class="tag-palette">${palette.map(c => `<button type="button" class="tag-swatch${c === tag.color ? ' is-on' : ''}" style="--tag:${c}" data-color="${c}" aria-label="Use colour ${c}"></button>`).join('')}${customColorSwatch(tag, palette)}</div>${tag.customOpen ? colorPickerPanel(tag) : ''}` : ''}
    </li>`).join('')}</ul>
    <div class="tag-actions">
      <button type="button" class="btn-secondary btn-sm" id="tag-add" ${tagDraft.length >= 20 ? 'disabled' : ''}>+ Add tag</button>
      <button type="button" class="btn-primary btn-sm" id="tag-save">Save tags</button>
      <span class="tag-status" role="status">${escapeHtml(status)}</span>
    </div>`;
  box.querySelectorAll('.tag-rows li').forEach(row => {
    const tag = tagDraft[+row.dataset.i];
    row.querySelector('.tag-name').oninput = e => { tag.name = e.target.value; row.querySelector('.tag-badge').textContent = tag.name || 'Preview'; };
    row.querySelector('.tag-swatch').onclick = () => { tagDraft.forEach(t => { if (t !== tag) t.picking = false; }); tag.picking = !tag.picking; tag.customOpen = false; renderTagEditor(); };
    row.querySelectorAll('.tag-palette [data-color]').forEach(b => b.onclick = () => { tag.color = b.dataset.color; tag.picking = false; renderTagEditor(); });
    wireCustomColor(row, tag, renderTagEditor);
    row.querySelector('.tag-move').onclick = () => { const i = +row.dataset.i; [tagDraft[i - 1], tagDraft[i]] = [tagDraft[i], tagDraft[i - 1]]; renderTagEditor(); };
    row.querySelector('.tag-remove').onclick = () => { tagDraft.splice(+row.dataset.i, 1); renderTagEditor(); };
  });
  $('tag-add').onclick = () => {
    const used = new Set(tagDraft.map(t => t.color));
    tagDraft.push({ name: '', color: palette.find(c => !used.has(c)) || palette[0], open_jobs: 0 });
    renderTagEditor();
    box.querySelector('.tag-rows li:last-child .tag-name').focus();
  };
  $('tag-save').onclick = async () => {
    const button = $('tag-save');
    button.disabled = true;
    try {
      const saved = await api('/api/job-tags', { method: 'PUT', body: JSON.stringify({ tags: tagDraft.map(({ name, color, from }) => ({ name, color, from })) }) });
      state.jobTags = saved.tags;
      tagDraft = saved.tags.map(tag => ({ ...tag, from: tag.name }));
      paintTagMenus();
      renderTagEditor('Saved.');
      refreshData().catch(() => {});
    } catch (err) {
      renderTagEditor(err.message);
      box.querySelector('.tag-status').classList.add('text-danger');
    }
  };
}

// Tags editor on the Admin page. Unlike Priority the list may be empty.
var labelDraft = [];
function renderLabelEditor(status = '') {
  const box = $('label-editor');
  if (!box) return;
  const palette = state.tagPalette || ['#64748b', '#1e40af', '#0e7490', '#047857', '#4d7c0f', '#a16207', '#c2410c', '#b91c1c', '#be185d', '#6d28d9'];
  box.innerHTML = (labelDraft.length ? '' : '<p class="settings-hint">No tags yet. Add the first one below.</p>') + `<ul class="tag-rows">${labelDraft.map((tag, i) => `
    <li data-i="${i}">
      <button type="button" class="tag-swatch" style="--tag:${tag.color}" aria-label="Colour for ${escapeHtml(tag.name || 'new tag')}" aria-expanded="${!!tag.picking}"></button>
      <input type="text" class="tag-name" maxlength="40" value="${escapeHtml(tag.name)}" aria-label="Tag name" placeholder="Tag name" />
      ${tagBadge({ name: tag.name || 'Preview', color: tag.color })}
      <button type="button" class="tag-move x-close" aria-label="Move up" title="Move up" ${i === 0 ? 'disabled' : ''}>&uarr;</button>
      <button type="button" class="tag-remove x-close" aria-label="Remove ${escapeHtml(tag.name)}"
        title="${tag.open_jobs ? `On ${tag.open_jobs} open job${tag.open_jobs === 1 ? '' : 's'}. Change those jobs first.` : 'Remove tag'}" ${tag.open_jobs ? 'disabled' : ''}>&times;</button>
      ${tag.picking ? `<div class="tag-palette">${palette.map(c => `<button type="button" class="tag-swatch${c === tag.color ? ' is-on' : ''}" style="--tag:${c}" data-color="${c}" aria-label="Use colour ${c}"></button>`).join('')}${customColorSwatch(tag, palette)}</div>${tag.customOpen ? colorPickerPanel(tag) : ''}` : ''}
    </li>`).join('')}</ul>
    <div class="tag-actions">
      <button type="button" class="btn-secondary btn-sm" id="label-add" ${labelDraft.length >= 40 ? 'disabled' : ''}>+ Add tag</button>
      <button type="button" class="btn-primary btn-sm" id="label-save">Save tags</button>
      <span class="tag-status" role="status">${escapeHtml(status)}</span>
    </div>`;
  box.querySelectorAll('.tag-rows li').forEach(row => {
    const tag = labelDraft[+row.dataset.i];
    row.querySelector('.tag-name').oninput = e => { tag.name = e.target.value; row.querySelector('.tag-badge').textContent = tag.name || 'Preview'; };
    row.querySelector('.tag-swatch').onclick = () => { labelDraft.forEach(t => { if (t !== tag) t.picking = false; }); tag.picking = !tag.picking; tag.customOpen = false; renderLabelEditor(); };
    row.querySelectorAll('.tag-palette [data-color]').forEach(b => b.onclick = () => { tag.color = b.dataset.color; tag.picking = false; renderLabelEditor(); });
    wireCustomColor(row, tag, renderLabelEditor);
    row.querySelector('.tag-move').onclick = () => { const i = +row.dataset.i; [labelDraft[i - 1], labelDraft[i]] = [labelDraft[i], labelDraft[i - 1]]; renderLabelEditor(); };
    row.querySelector('.tag-remove').onclick = () => { labelDraft.splice(+row.dataset.i, 1); renderLabelEditor(); };
  });
  $('label-add').onclick = () => {
    const used = new Set(labelDraft.map(t => t.color));
    labelDraft.push({ name: '', color: palette.find(c => !used.has(c)) || palette[0], open_jobs: 0 });
    renderLabelEditor();
    box.querySelector('.tag-rows li:last-child .tag-name').focus();
  };
  $('label-save').onclick = async () => {
    const button = $('label-save');
    button.disabled = true;
    try {
      const saved = await api('/api/job-labels', { method: 'PUT', body: JSON.stringify({ tags: labelDraft.map(({ name, color, from }) => ({ name, color, from })) }) });
      state.jobLabels = saved.tags;
      labelDraft = saved.tags.map(tag => ({ ...tag, from: tag.name }));
      paintLabelMenus();
      renderLabelEditor('Saved.');
      refreshData().catch(() => {});
    } catch (err) {
      renderLabelEditor(err.message);
      box.querySelector('.tag-status').classList.add('text-danger');
    }
  };
}

// Roles and the org chart (Admin, Roles). Roles are job titles with a place in the company and a list of abilities.
let roleDraft = [], roleView = 'list';
const roleCanOpen = new Set();
function abilityBoxes(r, attr) {
  return (state.roleCatalog || []).map(x => `<label class="role-ability" title="${escapeHtml(x.hint)}"><input type="checkbox" ${attr}="${escapeHtml(x.key)}" ${(r.abilities || []).includes(x.key) ? 'checked' : ''} /><span><b>${escapeHtml(x.label)}</b><small>${escapeHtml(x.hint)}</small></span></label>`).join('');
}
function abilitySummary(r) {
  const n = (r.abilities || []).length;
  return n ? `${n} ${n === 1 ? 'ability' : 'abilities'}` : 'No abilities';
}
// Abilities that no role has yet: only administrators can do these, which is worth saying out loud.
function abilityGapNote() {
  const gaps = (state.roleCatalog || []).filter(x => !roleDraft.some(r => (r.abilities || []).includes(x.key)));
  return gaps.length ? `Only administrators can do this for now, because no role has it: ${gaps.map(x => x.label).join(', ')}.` : '';
}
function roleKey(name) { return String(name || '').trim().toLowerCase(); }
function roleBelow(list, name) {
  const out = new Set();
  const walk = (n) => list.filter(r => r.reports_to && roleKey(r.reports_to) === roleKey(n)).forEach(c => { if (!out.has(c.name)) { out.add(c.name); walk(c.name); } });
  walk(name);
  return out;
}
function fillRoleChoices(roles) {
  const list = $('staff-roles');
  if (list && roles.length) list.innerHTML = roles.map(r => `<option value="${escapeHtml(r.name)}"></option>`).join('');
}
// ---- Several org charts: the one in use, drafts built beside it, and archived ones.
let roleChart = { id: 'live', status: 'live', name: '' }, roleChartSaved = '';
let chartList = { live: { name: '', since: '', roles: 0 }, charts: [] };
const chartUi = { creating: false, activating: null, note: '', bad: false };
const roleReadOnly = () => roleChart.status === 'archived';
const roleLocked = (r) => roleChart.status === 'live' && r.people.length > 0;
const chartDate = (iso) => iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
async function loadCharts() {
  try { const got = await api('/api/org-charts'); if (!got?.live) return; chartList = got; } catch (err) { return; }
  if (roleChart.id !== 'live' && !chartList.charts.some(c => String(c.id) === String(roleChart.id))) { await selectChart('live'); return; }
  renderChartBar();
}
async function selectChart(id) {
  chartUi.creating = false; chartUi.activating = null; chartUi.note = ''; chartUi.bad = false;
  const c = id === 'live' ? null : chartList.charts.find(x => String(x.id) === String(id));
  roleChart = c ? { id: c.id, status: c.status, name: c.name } : { id: 'live', status: 'live', name: chartList.live.name };
  await loadRoles();
}
async function loadRoles() {
  const live = roleChart.id === 'live';
  try {
    const data = await api(live ? '/api/roles' : `/api/org-charts/${roleChart.id}`);
    if (!live) { roleChart = { id: data.chart.id, status: data.chart.status, name: data.chart.name }; roleChartSaved = data.chart.name; }
    state.roles = data.roles;
    state.roleCatalog = data.catalog || state.roleCatalog || [];
    if (live) { state.abilities = data.mine || state.abilities || []; fillRoleChoices(data.roles); }
    roleDraft = data.roles.map(r => ({ ...r, saved: true }));
  } catch (err) {
    if (!live) { await selectChart('live'); return; }
    state.roles = []; roleDraft = [];
  }
  renderRoles();
  renderChartBar();
}
function chartOptions(selected) {
  const opt = (v, t) => `<option value="${escapeHtml(String(v))}" ${String(selected) === String(v) ? 'selected' : ''}>${escapeHtml(t)}</option>`;
  return opt('live', `In use: ${chartList.live.name}`) + chartList.charts.map(c => opt(c.id, `${c.status === 'draft' ? 'Draft' : 'Archived'}: ${c.name}`)).join('');
}
function activationPanel() {
  const act = chartUi.activating;
  if (!act) return '';
  const rep = act.report;
  if (!rep) return '<div class="rl-activate" role="status"><p>Checking what would change...</p></div>';
  const label = (k) => (state.roleCatalog || []).find(x => x.key === k)?.label || k;
  const roleOpts = (chosen) => roleDraft.filter(r => r.name.trim()).map(r => `<option value="${escapeHtml(r.name)}" ${chosen === r.name ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('');
  const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;
  const moves = [...act.titles].map(([title, n]) => `<li><span><b>${escapeHtml(title)}</b><small>${people(n)} hold this title today</small></span>
      <label>Move them to <select data-chart-move="${escapeHtml(title)}"><option value="">Choose a role...</option>${roleOpts(act.moves[title])}</select></label></li>`).join('');
  const changes = rep.changes.map(c => `<li><b>${escapeHtml(plainName(c.name))}</b><span>${escapeHtml(c.from)}${c.from === c.to ? '' : ' &rarr; ' + escapeHtml(c.to)}</span>
      ${c.lost.length ? `<em class="rl-lose">Loses: ${c.lost.map(k => escapeHtml(label(k))).join(', ')}</em>` : ''}${c.gained.length ? `<em class="rl-gain">Gains: ${c.gained.map(k => escapeHtml(label(k))).join(', ')}</em>` : ''}</li>`).join('');
  return `<div class="rl-activate">
    <h4>Make "${escapeHtml(roleChart.name)}" the chart in use?</h4>
    <p>It has ${rep.roles} ${rep.roles === 1 ? 'role' : 'roles'}. The chart in use now (${escapeHtml(chartList.live.name)}) is kept as an archived chart, so you can copy it back later.</p>
    ${moves ? `<p class="rl-step"><b>Where do these people go?</b> Their titles are not on the new chart.</p><ul class="rl-moves">${moves}</ul>` : ''}
    ${rep.ready ? (changes ? `<p class="rl-step"><b>${people(rep.changes.length)} change role or access:</b></p><ul class="rl-changes">${changes}</ul>` : '<p class="rl-step">Nobody changes role or loses access.</p>') : ''}
    <div class="tag-actions"><button type="button" class="btn-primary btn-sm" data-chart-confirm ${rep.ready ? '' : 'disabled'}>Make it the chart in use</button>
      <button type="button" class="btn-secondary btn-sm" data-chart-stop>Cancel</button></div>
  </div>`;
}
function renderChartBar() {
  const box = $('rl-charts');
  if (!box) return;
  const cur = roleChart, drafts = chartList.charts.some(c => c.status === 'draft');
  const copies = chartList.charts.map(c => `<option value="${c.id}">Copy of: ${escapeHtml(c.name)}</option>`).join('');
  const create = chartUi.creating ? `<form class="rl-new" data-chart-create>
      <label>Name <input type="text" id="rl-new-name" maxlength="60" placeholder="e.g. 2027 structure" required /></label>
      <label>Start from <select id="rl-new-from"><option value="live">A copy of the chart in use</option><option value="blank">Scratch (empty)</option>${copies}</select></label>
      <button type="submit" class="btn-primary btn-sm">Create draft</button><button type="button" class="btn-secondary btn-sm" data-chart-cancel>Cancel</button></form>` : '';
  let banner = '';
  if (cur.status === 'live') banner = `<p class="rl-banner">This chart is in use, so changes here apply to everyone right away. To work on a new structure without touching it, ${drafts ? 'open a draft or ' : ''}start a new chart.</p>`;
  else if (cur.status === 'draft') banner = `<div class="rl-banner rl-draft"><span class="rl-pill">Draft</span>
      <label class="rl-name">Name <input type="text" id="rl-chart-name" maxlength="60" value="${escapeHtml(cur.name)}" /></label>
      <span class="rl-hint">Not in use yet: nothing here changes anyone's access until you make it the chart in use.</span>
      <button type="button" class="btn-primary btn-sm" data-chart-activate ${chartUi.activating ? 'disabled' : ''}>Make it the chart in use</button>
      <button type="button" class="btn-secondary btn-sm" data-chart-delete>Delete draft</button></div>`;
  else banner = `<div class="rl-banner rl-archived"><span class="rl-pill">Archived</span><span class="rl-hint">Kept from ${escapeHtml(chartDate(chartList.charts.find(c => String(c.id) === String(cur.id))?.archived_at))}. It cannot be changed.</span>
      <button type="button" class="btn-secondary btn-sm" data-chart-copy>Copy to a new draft</button><button type="button" class="btn-secondary btn-sm" data-chart-delete>Delete</button></div>`;
  box.innerHTML = `<div class="rl-chartrow"><label class="rl-pick">Org chart <select id="rl-chart-pick">${chartOptions(cur.id)}</select></label>
      <button type="button" class="btn-secondary btn-sm" data-chart-new ${chartUi.creating ? 'disabled' : ''}>+ New chart</button></div>
    ${create}${banner}${activationPanel()}
    ${chartUi.note ? `<p class="tag-status${chartUi.bad ? ' text-danger' : ''}" role="status">${escapeHtml(chartUi.note)}</p>` : ''}`;
}
async function previewActivation() {
  const act = chartUi.activating;
  try {
    const rep = await api(`/api/org-charts/${roleChart.id}/activate`, { method: 'POST', body: JSON.stringify({ moves: act.moves, dry_run: true }) });
    rep.missing.forEach(m => act.titles.set(m.title, m.people));
    act.report = rep;
  } catch (err) { chartUi.activating = null; chartUi.note = err.message; chartUi.bad = true; }
  renderChartBar();
}
(function wireChartBar() {
  const box = $('rl-charts');
  if (!box) return;
  const flash = (msg, bad = false) => { chartUi.note = msg; chartUi.bad = bad; renderChartBar(); };
  box.addEventListener('change', (e) => {
    if (e.target.id === 'rl-chart-pick') selectChart(e.target.value);
    else if (e.target.matches('[data-chart-move]') && chartUi.activating) {
      const act = chartUi.activating, title = e.target.dataset.chartMove;
      if (e.target.value) act.moves[title] = e.target.value; else delete act.moves[title];
      act.report = null; previewActivation();
    }
  });
  box.addEventListener('input', (e) => {
    if (e.target.id !== 'rl-chart-name') return;
    roleChart.name = e.target.value;
    orgSyncDirty();
  });
  box.addEventListener('submit', async (e) => {
    if (!e.target.matches('[data-chart-create]')) return;
    e.preventDefault();
    try {
      const made = await api('/api/org-charts', { method: 'POST', body: JSON.stringify({ name: $('rl-new-name').value, from: $('rl-new-from').value }) });
      chartList = made;
      await selectChart(made.id);
      flash('Draft created. Nothing in it affects anyone until you make it the chart in use.');
    } catch (err) { flash(err.message, true); }
  });
  box.addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.matches('[data-chart-new]')) { chartUi.creating = true; chartUi.note = ''; renderChartBar(); $('rl-new-name')?.focus(); }
    else if (t.matches('[data-chart-cancel]')) { chartUi.creating = false; renderChartBar(); }
    else if (t.matches('[data-chart-stop]')) { chartUi.activating = null; renderChartBar(); }
    else if (t.matches('[data-chart-activate]')) {
      if (roleDirty()) { flash('Save your changes to this draft first, then make it the chart in use.', true); return; }
      chartUi.note = ''; chartUi.activating = { moves: {}, titles: new Map(), report: null };
      renderChartBar(); previewActivation();
    } else if (t.matches('[data-chart-confirm]')) {
      const name = roleChart.name;
      try {
        chartList = await api(`/api/org-charts/${roleChart.id}/activate`, { method: 'POST', body: JSON.stringify({ moves: chartUi.activating.moves }) });
        chartUi.activating = null;
        await selectChart('live');
        flash(`"${name}" is now the chart in use. The previous chart is kept under Archived.`);
        loadAbilities();
      } catch (err) { flash(err.message, true); }
    } else if (t.matches('[data-chart-delete]')) {
      if (!confirm(`Delete "${roleChart.name}"? This cannot be undone.`)) return;
      try { chartList = await api(`/api/org-charts/${roleChart.id}`, { method: 'DELETE' }); await selectChart('live'); flash('Deleted.'); }
      catch (err) { flash(err.message, true); }
    } else if (t.matches('[data-chart-copy]')) {
      try {
        const made = await api('/api/org-charts', { method: 'POST', body: JSON.stringify({ name: `Copy of ${roleChart.name}`.slice(0, 60), from: String(roleChart.id) }) });
        chartList = made; await selectChart(made.id); flash('Copied to a new draft you can change.');
      } catch (err) { flash(err.message, true); }
    }
  });
})();
// ---- The org chart: draw it, drag roles onto their manager, click a role for details, and fit it to the screen.
let orgZoom = 'fit', orgScale = 1, orgPicked = '', orgDrag = '', orgNote = '';
const orgCollapsed = new Set();
const orgByKey = (key) => roleDraft.find(r => roleKey(r.name) === key);
function roleDirty() {
  const flat = (list) => JSON.stringify(list.filter(r => r.name.trim()).map(r => [r.name, r.reports_to || '', r.description || '', [...(r.abilities || [])].sort()]));
  return flat(state.roles || []) !== flat(roleDraft) || (roleChart.id !== 'live' && roleChart.name !== roleChartSaved);
}
function orgKids(list, name) { return list.filter(r => r.reports_to && roleKey(r.reports_to) === roleKey(name)); }
function orgCard(r, below = [], folded = false, count = 0) {
  const shown = r.people.slice(0, 3), key = roleKey(r.name), n = r.people.length;
  return `<div class="org-node${n ? '' : ' is-vacant'}${orgPicked === key ? ' is-picked' : ''}${r.saved ? '' : ' is-new'}" draggable="true" tabindex="0" role="button" data-role="${escapeHtml(r.name)}"
      aria-label="${escapeHtml(r.name)}, ${n} ${n === 1 ? 'person' : 'people'}. Press Enter for details.">
    <strong>${escapeHtml(r.name)}</strong>${r.description ? `<small>${escapeHtml(r.description)}</small>` : ''}
    <div class="org-people">${shown.map(p => `<span class="org-person" title="${escapeHtml(p.email)}"><i>${escapeHtml(initialsOfName(p.name))}</i>${escapeHtml(plainName(p.name))}</span>`).join('') || '<span class="org-vacant">No one yet</span>'}${n > 3 ? `<span class="org-more">+${n - 3} more</span>` : ''}</div>
    ${below.length ? `<button type="button" class="org-fold" data-fold="${escapeHtml(r.name)}" aria-expanded="${!folded}" title="${folded ? 'Show' : 'Hide'} ${count} role${count === 1 ? '' : 's'} under ${escapeHtml(r.name)}" aria-label="${folded ? 'Show' : 'Hide'} ${count} role${count === 1 ? '' : 's'} under ${escapeHtml(r.name)}">${folded ? '+' + count : '&minus;'}</button>` : ''}
  </div>`;
}
// A role that is not on the chart yet, as a small chip that can be dragged onto its manager.
function orgChip(r) {
  const n = r.people.length;
  return `<div class="org-node org-chip${orgPicked === roleKey(r.name) ? ' is-picked' : ''}${r.saved ? '' : ' is-new'}" draggable="true" tabindex="0" role="button" data-role="${escapeHtml(r.name)}"
    aria-label="${escapeHtml(r.name)}, ${n} ${n === 1 ? 'person' : 'people'}, not placed yet. Press Enter for details."><strong>${escapeHtml(r.name)}</strong><span>${n ? n + (n === 1 ? ' person' : ' people') : 'No one yet'}</span></div>`;
}
function orgPanel(list) {
  const r = list.find(o => roleKey(o.name) === orgPicked);
  if (!r) return '';
  const n = r.people.length;
  const why = roleLocked(r) ? `${n} ${n === 1 ? 'person is' : 'people are'} in this role. Move them first.` : 'Remove this role';
  return `<aside class="org-panel" aria-label="${escapeHtml(r.name)} details">
    <div class="org-panel-head"><strong>${escapeHtml(r.name)}</strong><button type="button" class="x-close" data-org-close aria-label="Close details">&times;</button></div>
    <label class="org-field"><span>Reports to</span><select data-org-parent>${roleParentOptions(r)}</select></label>
    <label class="org-field"><span>What this role does</span><input type="text" maxlength="120" data-org-about value="${escapeHtml(r.description)}" placeholder="Optional" /></label>
    <div class="org-field"><span>What it can do</span><div class="role-ability-grid">${abilityBoxes(r, 'data-org-ability')}</div></div>
    <div class="org-field"><span>People (${n})</span>${n ? `<ul class="org-roster">${r.people.map(p => `<li><i>${escapeHtml(initialsOfName(p.name))}</i><div><b>${escapeHtml(plainName(p.name))}</b><small>${escapeHtml(p.email)}</small></div></li>`).join('')}</ul>` : '<p class="settings-hint">Nobody holds this role yet.</p>'}</div>
    <form class="org-add" data-org-add><input type="text" maxlength="40" placeholder="New role under ${escapeHtml(r.name)}" aria-label="New role title" /><button type="submit" class="btn-secondary btn-sm">Add</button></form>
    <button type="button" class="btn-secondary btn-sm org-remove" data-org-remove ${roleLocked(r) ? 'disabled' : ''} title="${escapeHtml(why)}">Remove role</button>
  </aside>`;
}
// Scale the chart so all of it shows at once, or to the size the person chose. A phone gets an indented list instead.
function orgFit() {
  const box = $('org-chart'), vp = box?.querySelector('.org-viewport'), sizer = vp?.querySelector('.org-sizer'), tree = sizer?.querySelector('.org-tree');
  if (!vp || !tree) return;
  const pct = $('org-pct');
  if (matchMedia('(max-width:760px)').matches) { tree.style.transform = ''; sizer.style.width = sizer.style.height = ''; vp.style.maxHeight = ''; if (pct) pct.textContent = ''; return; }
  if (!vp.clientWidth) return;
  tree.style.transform = 'none';
  const cw = tree.offsetWidth, ch = tree.offsetHeight, full = document.fullscreenElement === box;
  // Room left below where the chart starts (as if the page were scrolled to the top), minus its padding.
  const top = vp.getBoundingClientRect().top + (full ? 0 : scrollY);
  const availW = Math.max(200, vp.clientWidth - 24), availH = Math.max(300, innerHeight - top - 40);
  // Never bigger than 125%: a small chart on a big monitor grows a little, but not past what reads well.
  const fit = Math.min(1.25, availW / cw, availH / ch);
  orgScale = orgZoom === 'fit' ? fit : orgZoom;
  tree.style.transform = `scale(${orgScale})`;
  sizer.style.width = Math.ceil(cw * orgScale) + 'px';
  sizer.style.height = Math.ceil(ch * orgScale) + 'px';
  vp.style.maxHeight = (availH + 24) + 'px';
  vp.style.overflow = orgZoom === 'fit' ? 'hidden' : 'auto';
  if (pct) pct.textContent = Math.round(orgScale * 100) + '%';
  box.querySelector('[data-z="fit"]')?.setAttribute('aria-pressed', String(orgZoom === 'fit'));
  vp.classList.toggle('can-pan', orgZoom !== 'fit');
}
// Zoom to a size (or back to Fit) without redrawing, keeping the point under the pointer where it was.
function orgSetZoom(next, at) {
  const vp = document.querySelector('#org-chart .org-viewport');
  if (!vp) return;
  const rect = vp.getBoundingClientRect(), before = orgScale;
  const ax = at ? at.x - rect.left + vp.scrollLeft : 0, ay = at ? at.y - rect.top + vp.scrollTop : 0;
  orgZoom = next === 'fit' ? 'fit' : Math.min(1.6, Math.max(0.3, +next.toFixed(2)));
  orgFit();
  if (at && orgZoom !== 'fit' && before) {
    const k = orgScale / before;
    vp.scrollLeft = ax * k - (at.x - rect.left);
    vp.scrollTop = ay * k - (at.y - rect.top);
  }
}
function orgSyncDirty() { const bar = $('org-chart')?.querySelector('.org-dirty'); if (bar) bar.hidden = !roleDirty(); }
function renderOrgChart() {
  const box = $('org-chart');
  if (!box) return;
  const list = roleDraft.filter(r => r.name.trim());
  if (!list.length) { box.innerHTML = '<p class="settings-hint">No roles yet. Add the first one in the Roles view.</p>'; return; }
  if (!orgByKey(orgPicked)) orgPicked = '';
  const node = (r) => {
    const below = orgKids(list, r.name), folded = orgCollapsed.has(roleKey(r.name));
    return `<li>${orgCard(r, below, folded, roleBelow(list, r.name).size)}${below.length && !folded ? `<ul>${below.map(node).join('')}</ul>` : ''}</li>`;
  };
  const tops = list.filter(r => !r.reports_to || !list.some(o => roleKey(o.name) === roleKey(r.reports_to)));
  // A role with no manager and nobody under it is not on the chart yet, so it waits below instead of widening the chart.
  const trees = tops.filter(r => orgKids(list, r.name).length), loose = trees.length ? tops.filter(r => !orgKids(list, r.name).length) : [];
  const focused = document.activeElement?.dataset?.role;
  const isFull = document.fullscreenElement === box;
  box.innerHTML = `
    <div class="org-tools">
      <p class="org-hint">Drag a role onto its manager to move it. Click a role for details. Ctrl + scroll to zoom; drag the background to move around when zoomed in.</p>
      <form class="org-quick" data-org-new><input type="text" maxlength="40" placeholder="New role title" aria-label="New role title" /><button type="submit" class="btn-secondary btn-sm">+ Add role</button></form>
      <div class="org-zoom" role="group" aria-label="Chart size">
        <button type="button" data-z="out" aria-label="Zoom out">&minus;</button>
        <button type="button" data-z="fit" aria-pressed="${orgZoom === 'fit'}">Fit</button>
        <span class="org-pct" id="org-pct"></span>
        <button type="button" data-z="in" aria-label="Zoom in">+</button>
        <button type="button" data-z="expand">Expand all</button>
        <button type="button" data-z="full">${isFull ? 'Exit full screen' : 'Full screen'}</button>
      </div>
    </div>
    <div class="org-dirty" role="status" ${roleDirty() ? '' : 'hidden'}><span>You have unsaved changes to the chart.</span>
      <button type="button" class="btn-primary btn-sm" data-org-save>Save roles</button><button type="button" class="btn-secondary btn-sm" data-org-discard>Discard</button></div>
    <p class="tag-status org-note" role="status">${escapeHtml(orgNote)}</p>
    ${loose.length ? `<div class="org-loose"><span class="org-loose-label">Not placed yet. Drag one onto its manager:</span>${loose.map(orgChip).join('')}</div>` : ''}
    <div class="org-stage">
      <div class="org-viewport"><div class="org-top-drop" data-top>Drop here to make a role report to no one</div>
        <div class="org-sizer"><ul class="org-tree">${(trees.length ? trees : tops).map(node).join('')}</ul></div></div>
      ${orgPanel(list)}
    </div>
  `;
  orgFit();
  if (focused) [...box.querySelectorAll('.org-node')].find(n => n.dataset.role === focused)?.focus();
}
async function saveRoles() {
  try {
    const live = roleChart.id === 'live';
    const body = { roles: roleDraft.filter(r => r.name.trim()).map(({ name, reports_to, description, abilities }) => ({ name, reports_to, description, abilities: abilities || [] })) };
    if (!live) body.name = roleChart.name;
    const saved = await api(live ? '/api/roles' : `/api/org-charts/${roleChart.id}`, { method: 'PUT', body: JSON.stringify(body) });
    state.roles = saved.roles;
    if (live) { state.abilities = saved.mine || state.abilities; fillRoleChoices(saved.roles); }
    else { roleChart.name = roleChartSaved = saved.chart.name; }
    roleDraft = saved.roles.map(r => ({ ...r, saved: true }));
    orgNote = 'Saved.';
    renderRoles('Saved.');
    loadCharts();
  } catch (err) {
    orgNote = err.message;
    renderRoles(err.message);
    document.querySelectorAll('#roles-editor .tag-status, #org-chart .tag-status').forEach(el => el.classList.add('text-danger'));
  }
}
function addRoleToDraft(parent, input) {
  const title = input.value.split(/\s+/).filter(Boolean).join(' ');
  if (!title) { input.focus(); return; }
  if (roleDraft.some(r => roleKey(r.name) === roleKey(title))) { orgNote = `"${title}" is already on the chart.`; renderRoles(); return; }
  roleDraft.push({ name: title, reports_to: parent, description: '', abilities: [], people: [], saved: false });
  orgPicked = roleKey(title); orgNote = '';
  if (parent) orgCollapsed.delete(roleKey(parent));
  renderRoles();
}
(() => {
  const box = $('org-chart');
  if (!box) return;
  const reset = () => { orgDrag = ''; box.querySelectorAll('.is-dragged,.is-drop-ok,.is-drop-bad').forEach(x => x.classList.remove('is-dragged', 'is-drop-ok', 'is-drop-bad')); box.querySelector('.org-stage')?.classList.remove('is-dragging'); };
  const canDrop = (targetKey) => {
    const d = orgByKey(orgDrag);
    if (!d) return false;
    if (targetKey === '') return !!d.reports_to;
    const t = orgByKey(targetKey);
    return !!t && t !== d && !roleBelow(roleDraft, d.name).has(t.name) && roleKey(d.reports_to) !== targetKey;
  };
  const targetOf = (e) => e.target.closest?.('.org-node, [data-top]');
  const pick = (name) => { orgPicked = roleKey(name); orgNote = ''; renderRoles(); [...box.querySelectorAll('.org-node')].find(n => n.dataset.role === name)?.focus(); };
  box.addEventListener('click', (e) => {
    const t = e.target;
    const z = t.closest('[data-z]');
    if (z) {
      const how = z.dataset.z;
      if (how === 'full') { document.fullscreenElement === box ? document.exitFullscreen() : box.requestFullscreen?.(); return; }
      if (how === 'fit') orgSetZoom('fit');
      else if (how === 'in') orgSetZoom(orgScale * 1.2);
      else if (how === 'out') orgSetZoom(orgScale / 1.2);
      else if (how === 'expand') { orgCollapsed.clear(); renderRoles(); }
      return;
    }
    const fold = t.closest('[data-fold]');
    if (fold) { const k = roleKey(fold.dataset.fold); orgCollapsed.has(k) ? orgCollapsed.delete(k) : orgCollapsed.add(k); renderRoles(); return; }
    if (t.closest('[data-org-save]')) { saveRoles(); return; }
    if (t.closest('[data-org-discard]')) { roleDraft = (state.roles || []).map(r => ({ ...r, saved: true })); orgNote = ''; renderRoles(); return; }
    if (t.closest('[data-org-close]')) { orgPicked = ''; renderRoles(); return; }
    if (t.closest('[data-org-remove]')) {
      const r = orgByKey(orgPicked);
      if (r && !roleLocked(r)) {
        roleDraft.forEach(o => { if (o.reports_to && roleKey(o.reports_to) === orgPicked) o.reports_to = r.reports_to; });
        roleDraft.splice(roleDraft.indexOf(r), 1); orgPicked = ''; renderRoles();
      }
      return;
    }
    const card = t.closest('.org-node');
    if (card && !t.closest('button,input,select')) pick(card.dataset.role);
  });
  box.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.org-node')) { e.preventDefault(); pick(e.target.dataset.role); }
    else if (e.key === 'Escape' && orgPicked && !document.fullscreenElement) { orgPicked = ''; renderRoles(); }
  });
  box.addEventListener('change', (e) => {
    if (e.target.matches('[data-org-parent]')) { const r = orgByKey(orgPicked); if (r) { r.reports_to = e.target.value; if (e.target.value) orgCollapsed.delete(roleKey(e.target.value)); orgNote = ''; renderRoles(); } }
  });
  // The description is saved into the draft as you type; only the "unsaved" bar needs refreshing, so nothing is redrawn under the pointer.
  box.addEventListener('change', (e) => {
    if (!e.target.matches('[data-org-ability]')) return;
    const r = orgByKey(orgPicked);
    if (r) { r.abilities = [...box.querySelectorAll('[data-org-ability]:checked')].map(x => x.dataset.orgAbility); orgSyncDirty(); }
  });
  box.addEventListener('input', (e) => { if (e.target.matches('[data-org-about]')) { const r = orgByKey(orgPicked); if (r) { r.description = e.target.value; orgSyncDirty(); } } });
  box.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    if (e.target.matches('[data-org-new]')) addRoleToDraft('', input);
    else if (e.target.matches('[data-org-add]')) { const r = orgByKey(orgPicked); if (r) addRoleToDraft(r.name, input); }
  });
  // Ctrl + scroll (a trackpad pinch sends the same) zooms at the pointer. A plain scroll still scrolls the page.
  box.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !e.target.closest?.('.org-viewport')) return;
    e.preventDefault();
    orgSetZoom(orgScale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  // When zoomed in, drag the empty background to move around the chart.
  let pan = null;
  box.addEventListener('pointerdown', (e) => {
    const vp = e.target.closest?.('.org-viewport');
    if (!vp || orgZoom === 'fit' || e.button !== 0 || e.target.closest('.org-node, button, .org-top-drop')) return;
    pan = { vp, x: e.clientX, y: e.clientY, left: vp.scrollLeft, top: vp.scrollTop };
    vp.setPointerCapture?.(e.pointerId);
    vp.classList.add('is-panning');
  });
  box.addEventListener('pointermove', (e) => { if (pan) { pan.vp.scrollLeft = pan.left - (e.clientX - pan.x); pan.vp.scrollTop = pan.top - (e.clientY - pan.y); } });
  const endPan = () => { if (pan) { pan.vp.classList.remove('is-panning'); pan = null; } };
  box.addEventListener('pointerup', endPan);
  box.addEventListener('pointercancel', endPan);
  box.addEventListener('dragstart', (e) => {
    const n = e.target.closest?.('.org-node');
    if (!n) return;
    orgDrag = roleKey(n.dataset.role);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', n.dataset.role);
    setTimeout(() => { n.classList.add('is-dragged'); box.querySelector('.org-stage')?.classList.add('is-dragging'); }, 0);
  });
  box.addEventListener('dragover', (e) => {
    box.querySelectorAll('.is-drop-ok,.is-drop-bad').forEach(x => x.classList.remove('is-drop-ok', 'is-drop-bad'));
    const t = targetOf(e);
    if (!t || !orgDrag) return;
    const ok = canDrop(t.matches('[data-top]') ? '' : roleKey(t.dataset.role));
    t.classList.add(ok ? 'is-drop-ok' : 'is-drop-bad');
    if (ok) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
  });
  box.addEventListener('drop', (e) => {
    const t = targetOf(e);
    if (!t || !orgDrag) return;
    e.preventDefault();
    const key = t.matches('[data-top]') ? '' : roleKey(t.dataset.role), d = orgByKey(orgDrag);
    if (d && canDrop(key)) { d.reports_to = key ? orgByKey(key).name : ''; if (key) orgCollapsed.delete(key); orgNote = ''; reset(); renderRoles(); }
    else reset();
  });
  box.addEventListener('dragend', reset);
  document.addEventListener('fullscreenchange', () => { if (!box.classList.contains('hidden')) renderRoles(); });
  // Refit when the chart's width changes (window resized, or its tab opened).
  let lastWidth = 0;
  new ResizeObserver(() => { const w = box.clientWidth; if (w !== lastWidth) { lastWidth = w; orgFit(); } }).observe(box);
})();
// The choices for one role's "Reports to": everyone except itself and the roles below it.
function roleParentOptions(role) {
  const below = roleBelow(roleDraft, role.name);
  return ['<option value="">Top of the company</option>'].concat(roleDraft
    .filter(o => o !== role && o.name.trim() && !below.has(o.name))
    .map(o => `<option value="${escapeHtml(o.name)}"${roleKey(o.name) === roleKey(role.reports_to) ? ' selected' : ''}>${escapeHtml(o.name)}</option>`)).join('');
}
// Who is in a role, shown as a small pop-out with a fixed title bar and an X. Esc, the X or a click outside closes it.
function showRolePeople(role, opener) {
  let dlg = $('role-people-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'role-people-dialog';
    dlg.className = 'role-people-dialog';
    dlg.setAttribute('aria-labelledby', 'role-people-title');
    dlg.innerHTML = '<div class="rpd-bar"><h3 id="role-people-title"></h3><button type="button" class="x-close rpd-close" aria-label="Close">&times;</button></div><ul class="rpd-list"></ul>';
    document.body.appendChild(dlg);
    dlg.querySelector('.rpd-close').onclick = () => dlg.close();
    dlg.addEventListener('click', ev => { if (ev.target === dlg) dlg.close(); });
  }
  const n = role.people.length;
  dlg.querySelector('#role-people-title').textContent = `${role.name || 'This role'} (${n} ${n === 1 ? 'person' : 'people'})`;
  dlg.querySelector('.rpd-list').innerHTML = role.people.map(p => `<li><i>${escapeHtml(initialsOfName(p.name))}</i><span><b>${escapeHtml(plainName(p.name))}</b><small>${escapeHtml(p.email)}</small></span></li>`).join('');
  dlg.onclose = () => opener?.focus();
  dlg.showModal();
}
function renderRoles(status = '') {
  const box = $('roles-editor');
  if (!box) return;
  $('rl-view-list').setAttribute('aria-pressed', String(roleView === 'list'));
  $('rl-view-chart').setAttribute('aria-pressed', String(roleView === 'chart'));
  box.classList.toggle('hidden', roleView !== 'list');
  $('rl-settings')?.classList.toggle('rl-wide', roleView === 'chart');
  $('org-chart').classList.toggle('hidden', roleView !== 'chart');
  renderOrgChart();
  $('org-chart').classList.toggle('org-readonly', roleReadOnly());
  box.innerHTML = `<fieldset class="role-fs" ${roleReadOnly() ? 'disabled' : ''}><div class="role-colhead" aria-hidden="true"><span>Role</span><span></span><span>Reports to</span><span>What this role does</span><span></span></div><ul class="role-rows">${roleDraft.map((r, i) => {
    const people = r.people.length, options = roleParentOptions(r);
    const locked = roleLocked(r);
    const why = locked ? `${people} ${people === 1 ? 'person is' : 'people are'} in this role. Move them first.` : 'Remove role';
    return `<li data-i="${i}">
      <div class="role-head">
        <div class="role-name">${r.saved && locked
          ? `<strong>${escapeHtml(r.name)}</strong>`
          : `<input type="text" class="role-title" maxlength="40" value="${escapeHtml(r.name)}" placeholder="Role title" aria-label="Role title" />`}</div>
        <button type="button" class="role-count" ${people ? '' : 'disabled'} aria-haspopup="dialog" title="${people ? 'Show who is in this role' : 'Nobody holds this role yet'}">${people} ${people === 1 ? 'person' : 'people'}</button>
        <button type="button" class="role-remove x-close" aria-label="Remove ${escapeHtml(r.name || 'role')}" title="${why}" ${locked ? 'disabled' : ''}>&times;</button>
      </div>
      <label class="role-field"><span>Reports to</span><select class="role-parent" aria-label="${escapeHtml(r.name || 'New role')} reports to">${options}</select></label>
      <label class="role-field"><span>What this role does</span><input type="text" class="role-about" maxlength="120" value="${escapeHtml(r.description)}" placeholder="Optional" aria-label="What ${escapeHtml(r.name || 'this role')} does" /></label>
      <details class="role-can" data-k="${escapeHtml(roleKey(r.name))}" ${roleCanOpen.has(roleKey(r.name)) ? 'open' : ''}>
        <summary>What this role can do <b>${abilitySummary(r)}</b></summary>
        <div class="role-ability-grid">${abilityBoxes(r, 'data-ability')}</div>
      </details>
    </li>`;
  }).join('')}</ul></fieldset>
    <div class="tag-actions" ${roleReadOnly() ? 'hidden' : ''}>
      <button type="button" class="btn-secondary btn-sm" id="role-add" ${roleDraft.length >= 60 ? 'disabled' : ''}>+ Add role</button>
      <button type="button" class="btn-primary btn-sm" id="role-save">Save roles</button>
      <span class="tag-status" role="status">${escapeHtml(status)}</span>
    </div>
    <p class="settings-hint" data-role-gaps ${abilityGapNote() ? '' : 'hidden'}>${escapeHtml(abilityGapNote())}</p>
    <p class="settings-hint">${roleReadOnly() ? 'This chart is archived, so it cannot be changed. Copy it to a new draft to work from it.' : (roleChart.status === 'draft' ? 'This is a draft, so you can rename or remove any role. People are moved to a role on this chart when you make it the chart in use.' : 'Roles are job titles. Tick what each one is allowed to do in Desk; administrators can always do everything. A role with people in it cannot be renamed or removed: move them to another role first.')}</p>`;
  box.querySelectorAll('.role-rows > li').forEach(row => {
    const index = +row.dataset.i, role = roleDraft[index], title = row.querySelector('.role-title');
    if (title) {
      title.oninput = e => { const old = role.name; role.name = e.target.value; roleDraft.forEach(o => { if (o.reports_to && o.reports_to === old) o.reports_to = role.name; }); };
      // Update the other rows' choices in place: redrawing here would replace the Save button under the pointer.
      title.onchange = () => box.querySelectorAll('.role-rows > li').forEach(li => { li.querySelector('.role-parent').innerHTML = roleParentOptions(roleDraft[+li.dataset.i]); });
    }
    row.querySelector('.role-parent').onchange = e => {
      role.reports_to = e.target.value;
      renderRoles();
      box.querySelector(`.role-rows > li[data-i="${index}"] .role-parent`)?.focus();
    };
    row.querySelector('.role-about').oninput = e => { role.description = e.target.value; };
    row.querySelector('.role-count').onclick = e => showRolePeople(role, e.currentTarget);
    const can = row.querySelector('.role-can');
    can.ontoggle = () => { can.open ? roleCanOpen.add(can.dataset.k) : roleCanOpen.delete(can.dataset.k); };
    can.querySelectorAll('[data-ability]').forEach(box_ => {
      box_.onchange = () => {
        role.abilities = [...can.querySelectorAll('[data-ability]:checked')].map(x => x.dataset.ability);
        can.querySelector('summary b').textContent = abilitySummary(role);
        const gap = box.querySelector('[data-role-gaps]');
        if (gap) { gap.textContent = abilityGapNote(); gap.hidden = !gap.textContent; }
      };
    });
    row.querySelector('.role-remove').onclick = () => {
      roleDraft.forEach(o => { if (o.reports_to && roleKey(o.reports_to) === roleKey(role.name)) o.reports_to = role.reports_to; });
      roleDraft.splice(index, 1);
      renderRoles();
    };
  });
  $('role-add').onclick = () => {
    roleDraft.push({ name: '', reports_to: '', description: '', abilities: [], people: [], saved: false });
    renderRoles();
    box.querySelector('.role-rows > li:last-child .role-title').focus();
  };
  $('role-save').onclick = () => { $('role-save').disabled = true; saveRoles(); };
}
$('rl-view-list')?.addEventListener('click', () => { roleView = 'list'; renderRoles(); });
$('rl-view-chart')?.addEventListener('click', () => { roleView = 'chart'; renderRoles(); });

// Settings. Changes are kept as a draft until Save is pressed, so it is always clear what is saved.
const SOUND_KINDS = [
  ['assignment', 'Assigned to you'], ['reassigned', 'Reassigned to you'], ['unassigned', 'Unassigned from you'],
  ['update', 'Job updated'], ['comment', 'New comment'], ['reply', 'New reply'],
];
const PLAY_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>';
const layoutPrefs = {
  key: (name) => `desk.${name}.${state.user?.email}`,
  compact: () => localStorage.getItem(layoutPrefs.key('compact')) === '1',
  skipHub: () => localStorage.getItem(layoutPrefs.key('skiphub')) === '1',
  toasts: () => localStorage.getItem(layoutPrefs.key('toasts')) !== '0',
  apply() { document.body.classList.toggle('compact-rows', layoutPrefs.compact()); },
};
const settingsUi = (() => {
  let draft = null, saved = null, group = null;
  const copy = (o) => JSON.parse(JSON.stringify(o));
  const dirty = () => JSON.stringify(draft) !== JSON.stringify(saved);
  const volumeNow = () => draft.volume;

  function status() {
    const el = $('settings-status'), isDirty = dirty();
    $('settings-save').disabled = !isDirty;
    el.className = 'set-status' + (isDirty ? ' dirty' : '');
    if (isDirty) el.textContent = 'You have unsaved changes.';
    else if (el.dataset.justSaved) el.className = 'set-status saved';
    else el.textContent = '';
  }
  function changed() { delete $('settings-status').dataset.justSaved; if (dirty()) $('settings-status').textContent = ''; status(); }
  function setSwitch(btn, on) { btn.setAttribute('aria-checked', String(on)); }

  function renderGroups() {
    const tabs = $('set-sound-groups');
    tabs.innerHTML = DeskSounds.groups.map((g) =>
      `<button type="button" role="tab" data-group="${escapeHtml(g.name)}" aria-selected="${g.name === group}">${escapeHtml(g.name)}</button>`).join('');
    tabs.querySelectorAll('button').forEach((btn) => {
      btn.onclick = () => { group = btn.dataset.group; renderGroups(); renderList(); };
    });
  }
  function renderList() {
    const box = $('set-sound-list');
    const g = DeskSounds.groups.find((x) => x.name === group) || DeskSounds.groups[0];
    box.innerHTML = g.sounds.map((snd) => `
      <div class="sound-item${snd.id === draft.sound ? ' picked' : ''}" data-sound="${snd.id}">
        <button type="button" class="sound-play" aria-label="Preview ${escapeHtml(snd.name)}">${PLAY_ICON}</button>
        <button type="button" class="sound-pick" role="radio" aria-checked="${snd.id === draft.sound}">${escapeHtml(snd.name)}</button>
      </div>`).join('');
    box.querySelectorAll('.sound-item').forEach((row) => {
      row.querySelector('.sound-play').onclick = () => deskAlerts.preview(row.dataset.sound, volumeNow());
      row.querySelector('.sound-pick').onclick = () => {
        draft.sound = row.dataset.sound;
        deskAlerts.preview(draft.sound, volumeNow());
        renderList(); renderKinds(); changed();
      };
    });
  }
  function kindValue(kind) { const v = draft.kinds[kind]; return v === 'off' || DeskSounds.find(v) ? v : 'default'; }
  function renderKinds() {
    const box = $('set-kind-sounds'), locked = !draft.unlocked;
    box.classList.toggle('locked', locked);
    const defName = DeskSounds.find(draft.sound).name;
    const options = (current) => `
      <option value="default"${current === 'default' ? ' selected' : ''}>Default (${escapeHtml(defName)})</option>
      <option value="off"${current === 'off' ? ' selected' : ''}>No sound</option>
      ${DeskSounds.groups.map((g) => `<optgroup label="${escapeHtml(g.name)}">${g.sounds.map((snd) =>
        `<option value="${snd.id}"${current === snd.id ? ' selected' : ''}>${escapeHtml(snd.name)}</option>`).join('')}</optgroup>`).join('')}`;
    box.innerHTML = SOUND_KINDS.map(([kind, label]) => `
      <div class="kind-row" data-kind="${kind}">
        <i class="kind-ico note-${kind}">${NOTE_KINDS[kind].icon}</i>
        <label class="kind-name" for="kind-${kind}">${escapeHtml(label)}</label>
        <select id="kind-${kind}" class="kind-select"${locked ? ' disabled' : ''}>${options(locked ? 'default' : kindValue(kind))}</select>
        <button type="button" class="sound-play" aria-label="Preview the sound for ${escapeHtml(label)}">${PLAY_ICON}</button>
      </div>`).join('');
    const idFor = (kind) => { const v = locked ? 'default' : kindValue(kind); return v === 'off' ? null : v === 'default' ? draft.sound : v; };
    box.querySelectorAll('.kind-row').forEach((row) => {
      const kind = row.dataset.kind, select = row.querySelector('select'), play = row.querySelector('.sound-play');
      play.disabled = idFor(kind) === null;
      select.onchange = () => {
        if (select.value === 'default') delete draft.kinds[kind]; else draft.kinds[kind] = select.value;
        play.disabled = idFor(kind) === null;
        if (idFor(kind)) deskAlerts.preview(idFor(kind), volumeNow());
        changed();
      };
      play.onclick = () => { if (idFor(kind)) deskAlerts.preview(idFor(kind), volumeNow()); };
    });
  }
  function renderAll() {
    setSwitch($('set-sound'), draft.on);
    setSwitch($('set-perkind'), !draft.unlocked);
    setSwitch($('set-compact'), draft.compact);
    setSwitch($('set-skiphub'), draft.skipHub);
    setSwitch($('set-toasts'), draft.toasts);
    $('set-volume').value = draft.volume;
    $('set-volume-value').textContent = draft.volume + '%';
    renderGroups(); renderList(); renderKinds(); status();
  }
  function showPage(name) {
    document.querySelectorAll('.set-nav-item').forEach((b) => {
      const on = b.dataset.spage === name;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    $('settings-general').classList.toggle('hidden', name !== 'general');
    $('settings-sounds').classList.toggle('hidden', name !== 'sounds');
    document.querySelector('.set-scroll').scrollTop = 0;
  }
  function open() {
    saved = { ...deskAlerts.snapshot(), compact: layoutPrefs.compact(), skipHub: layoutPrefs.skipHub(), toasts: layoutPrefs.toasts() };
    draft = copy(saved);
    group = (DeskSounds.groups.find((g) => g.sounds.some((snd) => snd.id === draft.sound)) || DeskSounds.groups[0]).name;
    const u = state.user || {};
    const parts = (u.display_name || u.email || 'U').replace(/\([^)]*\)/g, '').trim().split(/\s+/);
    $('set-avatar').textContent = ((parts[0] || 'U')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
    $('set-acc-name').textContent = (u.display_name || u.email || '').replace(/\s*\(@[^)]*\)\s*$/, '');
    $('set-acc-meta').textContent = [u.role, u.email].filter(Boolean).join(' · ');
    delete $('settings-status').dataset.justSaved;
    renderAll();
    showPage('general');
    $('settings-modal').classList.remove('hidden');
    $('settings-close').focus();
  }
  function close(force) {
    if (!force && dirty() && !confirm('You have unsaved changes. Close without saving?')) return;
    $('settings-modal').classList.add('hidden');
  }
  function save() {
    if (!dirty()) return;
    deskAlerts.apply(draft);
    localStorage.setItem(layoutPrefs.key('compact'), draft.compact ? '1' : '0');
    localStorage.setItem(layoutPrefs.key('skiphub'), draft.skipHub ? '1' : '0');
    localStorage.setItem(layoutPrefs.key('toasts'), draft.toasts ? '1' : '0');
    layoutPrefs.apply();
    saved = copy(draft);
    const el = $('settings-status');
    el.dataset.justSaved = '1';
    el.textContent = 'Saved. Your changes are in effect.';
    status();
  }
  function wire() {
    $('settings-close').addEventListener('click', () => close());
    $('settings-cancel').addEventListener('click', () => close());
    $('settings-save').addEventListener('click', save);
    document.querySelectorAll('.set-nav-item').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.spage)));
    const toggle = (id, field, after) => $(id).addEventListener('click', () => {
      draft[field] = !draft[field];
      setSwitch($(id), id === 'set-perkind' ? !draft[field] : draft[field]);
      if (after) after();
      changed();
    });
    toggle('set-sound', 'on');
    toggle('set-compact', 'compact');
    toggle('set-skiphub', 'skipHub');
    toggle('set-toasts', 'toasts');
    toggle('set-perkind', 'unlocked', renderKinds);
    const vol = $('set-volume');
    vol.addEventListener('input', () => { draft.volume = Number(vol.value); $('set-volume-value').textContent = vol.value + '%'; changed(); });
    // Let go of the slider and the chosen sound plays once at the new level.
    vol.addEventListener('change', () => deskAlerts.preview(draft.sound, draft.volume));
    $('set-change-password').addEventListener('click', () => { close(true); openChangePassword(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('settings-modal').classList.contains('hidden')) close();
    });
  }
  return { open, close, wire };
})();
settingsUi.wire();
function openSettings() { settingsUi.open(); }
function closeSettings() { settingsUi.close(); }

function openChangePassword() {
  $('change-password-form').reset();
  $('cp-error').classList.add('hidden');
  $('change-password-modal').classList.remove('hidden');
  $('cp-current').focus();
}
$('cp-cancel')?.addEventListener('click', () => $('change-password-modal').classList.add('hidden'));
$('change-password-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('cp-error');
  err.classList.add('hidden');
  if (!newPasswordsMatch(true)) {
    $('cp-new2').focus();
    return;
  }
  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password: $('cp-current').value, new_password: $('cp-new').value }),
    });
    $('change-password-modal').classList.add('hidden');
    alert('Your password has been changed.');
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  }
});
// Slim Icon Rail + Flyout Mega-Menus + Workspace Tab Strip
document.querySelectorAll('.rail-btn').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    const rail = btn.dataset.rail;
    const flyout = $(btn.getAttribute('aria-controls'));
    if (flyout) {
      const wasOpen = !flyout.classList.contains('hidden');
      closeFlyouts();
      if (!wasOpen) {
        btn.setAttribute('aria-expanded', 'true');
        flyout.classList.remove('hidden');
        if (e.detail === 0) flyout.querySelector('.flyout-link')?.focus();
      }
      return;
    }
    switchTab(rail === 'audit' ? 'reports' : rail, rail);
  });
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const trigger = document.querySelector('.rail-btn[aria-expanded="true"]');
  if (trigger) {
    closeFlyouts();
    trigger.focus();
  }
});
document.querySelectorAll('.flyout-link[data-go-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.goTab;
    if ($('filter-category')) $('filter-category').value = btn.dataset.cat || '';
    switchTab(tab, btn.closest('.flyout-menu').dataset.owner);
    if (btn.dataset.qview) {
      const filter = $('queue-quick-pills').querySelector('[data-qview="' + btn.dataset.qview + '"]');
      if (filter) return filter.click();
    }
    renderQueue();
  });
});
$('flyout-open-drop')?.addEventListener('click', () => {
  closeFlyouts();
  window.open(siblingUrl('drop'), 'tracer_drop');
});
$('flyout-open-discovery')?.addEventListener('click', () => {
  closeFlyouts();
  if (userHasDiscoveryScope(state.user)) window.open(`${siblingUrl('discovery')}/?view=matters`, 'tracer_discovery');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.flyout-menu') && !e.target.closest('.icon-rail')) closeFlyouts();
});
document.querySelectorAll('.wtab[data-wtab]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.wtab));
});
// Keep the client panel mounted so returning preserves its filters, tabs and drafts.
$('desk-workspace').addEventListener('change', (e) => {
  closeFlyouts();
  const isIT = e.target.value === 'it';
  if (isIT) dashboardLayout.leave();
  $('app-view').classList.toggle('it-workspace', isIT);
  $('tab-it').classList.toggle('hidden', !isIT);
});
let ticketDraft = false;
$('new-ticket-form').addEventListener('input', () => { ticketDraft = true; });
$('new-ticket-form').addEventListener('reset', () => { ticketDraft = false; });

function openNewTicket() {
  if (!ticketDraft) {
    const inQueue = !$('tab-requests').classList.contains('hidden') && !$('queue-shell').classList.contains('hidden');
    const matter = $('nt-matter');
    if (inQueue && $('filter-matter').value) matter.value = $('filter-matter').value;
    else matter.selectedIndex = 0;
  }
  syncSource();
  $('ticket-modal').classList.remove('hidden');
}

$('it-new-ticket').addEventListener('click', () => openNewItTicket());
$('open-new-ticket').addEventListener('click', openNewTicket);

// Dashboard shortcuts
$('dash-goto-queue')?.addEventListener('click', () => switchTab('requests'));
$('dash-goto-reports')?.addEventListener('click', () => switchTab('reports'));
$('dash-goto-kanban')?.addEventListener('click', () => switchTab('requests'));

// Queue quick pills
$('queue-quick-pills')?.querySelectorAll('.q-pill').forEach((btn) => {
  btn.addEventListener('click', async () => {
    $('queue-quick-pills').querySelectorAll('.q-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeQuickView = btn.dataset.qview;
    if(state.activeQuickView==='unassigned') $('filter-assignee').value='';
    const notice = $('queue-refresh-message');
    notice.textContent = '';
    renderQueue();
    const selectedView=state.activeQuickView;
    if (!['ready','unassigned'].includes(selectedView)) return;
    // Pick up handoffs made in other sessions without resetting local filters.
    const previous = state.tickets;
    btn.disabled = true;
    notice.textContent = 'Checking for handoffs...';
    try {
      const tickets = await api('/api/tickets');
      if (state.activeQuickView !== selectedView) return;
      if (state.tickets === previous) {
        state.tickets = splitInactive(tickets);
        renderQueue();
      }
      notice.textContent = '';
    } catch {
      if (state.activeQuickView===selectedView) notice.textContent='Showing saved results. Select the filter to retry.';
    } finally {
      btn.disabled = false;
    }
  });
});
$('filter-matter-find').addEventListener('input', findMatterFromText);
$('filter-matter-find').addEventListener('change', findMatterFromText);
$('filter-matter').addEventListener('change', syncMatterFind);
{
  const head = $('queue-sort-matter');
  const toggle = () => { state.queueSort = state.queueSort === 'asc' ? 'desc' : state.queueSort === 'desc' ? null : 'asc'; renderQueue(); };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
}
['filter-search', 'filter-matter', 'filter-status', 'filter-category', 'filter-priority', 'filter-tag', 'filter-assignee'].forEach((id) => {
  $(id)?.addEventListener(id === 'filter-search' || id === 'filter-assignee' ? 'input' : 'change', renderQueue);
});

// Live job list. Changes to jobs already on screen update in place (never while someone is
// pointing at the list, has a menu open or is typing a filter). New jobs never jump in: a
// "3 new jobs" button appears above the list and they're added when someone clicks it.
const jobsLive = (() => {
  const bar = $('queue-new-jobs');
  let busy = false, retry = null;
  const interacting = () => !jobMenu.hidden || !personList.hidden
    || document.querySelector('#queue-table-wrap:hover')
    || document.activeElement?.closest?.('#tab-requests input, #tab-requests select');
  function paint(count) {
    bar.hidden = !count;
    bar.innerHTML = count ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
      ${count} new job${count === 1 ? '' : 's'} <span>· Click to show</span>` : '';
  }
  async function check() {
    if (!state.user || busy) return;
    busy = true;
    try {
      const fresh = await api('/api/tickets');
      const known = new Set(state.tickets.map(t => t.ticket_id));
      paint(fresh.filter(t => !known.has(t.ticket_id)).length);
      jobsBadge.update(fresh);
      const byId = new Map(fresh.map(t => [t.ticket_id, t]));
      const changed = state.tickets.some(t => byId.has(t.ticket_id) && JSON.stringify(byId.get(t.ticket_id)) !== JSON.stringify(t));
      if (changed) {
        if (interacting()) { clearTimeout(retry); retry = setTimeout(check, 1500); }
        else { state.tickets = state.tickets.map(t => byId.get(t.ticket_id) || t); renderQueue(); }
      }
    } catch {} finally { busy = false; }
  }
  async function showAll() {
    await refreshData();
    paint(0);
  }
  bar.onclick = showAll;
  return { check, showAll };
})();

// Manual refresh for the job list, without reloading the page.
$('queue-refresh').onclick = async () => {
  const button = $('queue-refresh');
  if (button.classList.contains('is-busy')) return;
  button.classList.add('is-busy');
  try { await jobsLive.showAll(); }
  catch (err) { button.title = err.message || 'Refresh failed'; }
  finally { setTimeout(() => button.classList.remove('is-busy'), 400); }
};

// A short notice at the bottom of the screen that fades by itself.
function wlFlash(message) {
  const el = document.createElement('div');
  el.className = 'wl-flash';
  el.setAttribute('role', 'status');
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 6000);
}
// Choosing any queue view by hand drops a filter that came from a workload box.
document.addEventListener('click', e => { if (e.target.closest('[data-qview]')) state.wlFilter = null; }, true);

// "+N" on a job's tags opens a small window with every tag, so a job with many tags keeps its row size.
const tagPop = document.createElement('div');
tagPop.id = 'tag-pop';
tagPop.setAttribute('role', 'dialog');
tagPop.setAttribute('aria-label', 'All tags on this job');
tagPop.hidden = true;
document.body.append(tagPop);
document.addEventListener('click', e => {
  const more = e.target.closest('[data-tag-more]');
  if (more) {
    e.preventDefault(); e.stopPropagation();
    const t = state.tickets.find(x => x.ticket_id === more.dataset.tagMore);
    if (!t) return;
    tagPop.innerHTML = `<strong>Tags on job #${escapeHtml(formatJobId(t.ticket_id))}</strong><div class="tag-pop-list">${ticketTags(t).map(labelBadge).join('')}</div>`;
    tagPop.hidden = false;
    const r = more.getBoundingClientRect();
    tagPop.style.left = Math.max(6, Math.min(r.left, innerWidth - tagPop.offsetWidth - 6)) + 'px';
    tagPop.style.top = Math.min(r.bottom + 6, innerHeight - tagPop.offsetHeight - 6) + 'px';
    return;
  }
  if (!tagPop.hidden && !tagPop.contains(e.target)) tagPop.hidden = true;
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') tagPop.hidden = true; });

// Team workload: who has how many open jobs, so a manager can see who is overloaded and who is
// free, then right-click a job in the list to reassign it. It stays open beside the list and
// follows live changes.
var workloadRefresh = null;
const workloadPanel = (() => {
  const panel = document.createElement('aside');
  panel.id = 'workload-panel';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Team workload');
  document.body.append(panel);
  const button = $('queue-workload');
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  function stats() {
    const now = new Date();
    const open = state.tickets.filter(t => t.status !== 'Closed');
    const overdue = t => dueCountdown(t.due_date)?.tone === 'overdue';
    const people = pickerPeople('desk').map(u => {
      const mine = open.filter(t => t.assignee_email === u.email);
      return { u, open: mine.length, overdue: mine.filter(overdue).length, hold: mine.filter(t => t.status === 'On Hold').length };
    }).sort((a, b) => b.open - a.open || (a.u.display_name || a.u.email).localeCompare(b.u.display_name || b.u.email));
    return {
      people, open: open.length, overdue: open.filter(overdue).length,
      unassigned: open.filter(t => !t.assignee_email).length,
      dueToday: open.filter(t => { const d = dueMoment(t.due_date)?.at; return d && sameDay(d, now); }).length,
      newToday: state.tickets.filter(t => t.created_at && sameDay(new Date(t.created_at), now)).length,
      doneToday: state.tickets.filter(t => t.status === 'Closed' && t.updated_at && sameDay(new Date(t.updated_at), now)).length,
    };
  }
  function render() {
    const s = stats();
    const assigned = s.people.reduce((n, p) => n + p.open, 0);
    const avg = s.people.length ? assigned / s.people.length : 0;
    const heavyAt = Math.max(4, Math.ceil(avg * 1.5));
    const max = Math.max(1, s.unassigned, ...s.people.map(p => p.open));
    const active = ($('filter-assignee')?.value || '').trim().toLowerCase();
    const tileOn = key => state.wlFilter ? state.wlFilter.key === key : (key === 'open' && state.activeQuickView === 'active') || (key === 'unassigned' && state.activeQuickView === 'unassigned');
    const tile = (n, label, tone, key) => `<button type="button" class="wl-tile ${tone}" data-wl-tile="${key}" aria-pressed="${tileOn(key)}" title="Show these in the queue"><strong>${n}</strong><span>${label}</span></button>`;
    const rows = s.people.map(p => {
      const name = p.u.display_name || p.u.email;
      const level = p.open === 0 ? 'free' : p.open >= heavyAt ? 'heavy' : 'ok';
      const note = level === 'heavy' ? 'Heavy' : level === 'free' ? 'Free' : '';
      return `<button type="button" class="wl-row is-${level}" data-wl-person="${escapeHtml(name)}" aria-pressed="${active && name.toLowerCase() === active ? 'true' : 'false'}">
        <span class="avatar-dot">${initialsOfName(name)}</span>
        <span class="wl-who"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(p.u.role || '')}${p.overdue ? `${p.u.role ? ' · ' : ''}${p.overdue} overdue` : ''}${p.hold ? `${p.u.role || p.overdue ? ' · ' : ''}${p.hold} on hold` : ''}</small></span>
        <span class="wl-bar" aria-hidden="true"><i style="width:${Math.round(p.open / max * 100)}%"></i></span>
        <span class="wl-count">${p.open}${note ? `<em>${note}</em>` : ''}</span>
      </button>`;
    }).join('');
    panel.innerHTML = `<div class="wl-top"><header><h2>Team workload</h2><button type="button" class="x-close" id="wl-close" aria-label="Close workload" title="Close">&times;</button></header>
      <div class="wl-tiles">
        ${tile(s.open, 'Open jobs', '', 'open')}${tile(s.unassigned, 'Unassigned', s.unassigned ? 'is-warn' : '', 'unassigned')}${tile(s.overdue, 'Overdue', s.overdue ? 'is-bad' : '', 'overdue')}
        ${tile(s.dueToday, 'Due today', '', 'dueToday')}${tile(s.newToday, 'New today', '', 'newToday')}${tile(s.doneToday, 'Completed today', '', 'doneToday')}
      </div>
      </div>
      <p class="wl-hint">Click a box to filter the queue. Choose a name to show their jobs, or right-click a name to assign a job or unassign all of theirs. "Heavy" means ${heavyAt} or more, well above the team average of ${avg.toFixed(1)}.</p>
      <button type="button" class="wl-row wl-unassigned ${s.unassigned ? 'is-heavy' : 'is-free'}" data-wl-unassigned>
        <span class="avatar-dot">?</span><span class="wl-who"><strong>Unassigned</strong><small>Waiting for someone to take them</small></span>
        <span class="wl-bar" aria-hidden="true"><i style="width:${Math.round(s.unassigned / max * 100)}%"></i></span><span class="wl-count">${s.unassigned}</span>
      </button>
      <div class="wl-list">${rows || '<p class="wl-hint">No staff with Desk access yet.</p>'}</div>
      ${active ? '<button type="button" class="btn-secondary btn-sm wl-clear" data-wl-clear>Show everyone\'s jobs</button>' : ''}`;
  }
  function open() { panel.hidden = false; button.setAttribute('aria-expanded', 'true'); render(); panel.querySelector('#wl-close')?.focus(); }
  function close() { panel.hidden = true; button.setAttribute('aria-expanded', 'false'); button.focus(); }
  function show(filterFn) {
    document.querySelector('[data-qview="active"]')?.click();
    filterFn();
    renderQueue();
  }
  panel.addEventListener('click', e => {
    if (e.target.closest('#wl-close')) return close();
    const tileEl = e.target.closest('[data-wl-tile]');
    if (tileEl) { tileFilter(tileEl.dataset.wlTile); render(); return; }
    const person = e.target.closest('[data-wl-person]');
    const set = value => { const f = $('filter-assignee'); f.value = value; f.dispatchEvent(new Event('input', { bubbles: true })); };
    if (person) { const same = $('filter-assignee').value.trim().toLowerCase() === person.dataset.wlPerson.toLowerCase(); show(() => set(same ? '' : person.dataset.wlPerson)); render(); }
    else if (e.target.closest('[data-wl-unassigned]')) { set(''); document.querySelector('[data-qview="unassigned"]')?.click(); render(); }
    else if (e.target.closest('[data-wl-clear]')) { set(''); document.querySelector('[data-qview="all"]')?.click(); render(); }
  });
  // The boxes along the top filter the queue to exactly what they say. Pressing the active one again clears it.
  function tileFilter(key) {
    const now = new Date();
    const overdue = t => dueCountdown(t.due_date)?.tone === 'overdue';
    const defs = {
      open: { view: 'active', test: () => true },
      unassigned: { view: 'unassigned', test: () => true },
      overdue: { view: 'active', test: overdue },
      dueToday: { view: 'active', test: t => { const d = dueMoment(t.due_date)?.at; return !!d && sameDay(d, now); } },
      newToday: { view: 'all', test: t => !!t.created_at && sameDay(new Date(t.created_at), now) },
      doneToday: { view: 'closed', test: t => t.status === 'Closed' && !!t.updated_at && sameDay(new Date(t.updated_at), now) },
    };
    const d = defs[key];
    if (!d) return;
    const toggleOff = state.wlFilter?.key === key;
    document.querySelector(`[data-qview="${toggleOff ? 'all' : d.view}"]`)?.click();
    state.wlFilter = toggleOff || key === 'open' || key === 'unassigned' ? null : { key, view: d.view, test: d.test };
    const f = $('filter-assignee'); if (f && f.value) { f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true })); }
    renderQueue();
  }
  // Right-click a person: assign them a job, or hand all their open jobs back to the queue (for example when someone goes home sick).
  const menu = document.createElement('div');
  menu.id = 'wl-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  document.body.append(menu);
  const hideMenu = () => { menu.hidden = true; };
  document.addEventListener('click', e => { if (!menu.contains(e.target)) hideMenu(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hideMenu(); });
  panel.addEventListener('contextmenu', e => {
    const row = e.target.closest('[data-wl-person]');
    if (!row) return;
    e.preventDefault();
    const fullName = row.dataset.wlPerson;
    const name = plainName(fullName);
    const person = pickerPeople('desk').find(u => (u.display_name || u.email) === fullName);
    const mine = person ? state.tickets.filter(t => t.status !== 'Closed' && t.assignee_email === person.email) : [];
    const free = state.tickets.filter(t => t.status !== 'Closed' && !t.assignee_email).length;
    menu.innerHTML = `<strong class="wl-menu-title">${escapeHtml(name)}</strong>
      <button type="button" role="menuitem" data-wlm="assign" ${free ? '' : 'disabled'}>Assign a job <small>${free} unassigned</small></button>
      <button type="button" role="menuitem" data-wlm="show" ${mine.length ? '' : 'disabled'}>Show their jobs <small>${mine.length}</small></button>
      <button type="button" role="menuitem" data-wlm="unassign" class="is-danger" ${mine.length ? '' : 'disabled'}>Unassign all tasks <small>${mine.length}</small></button>`;
    menu.hidden = false;
    menu.style.left = Math.max(6, Math.min(e.clientX, innerWidth - menu.offsetWidth - 6)) + 'px';
    menu.style.top = Math.max(6, Math.min(e.clientY, innerHeight - menu.offsetHeight - 6)) + 'px';
    menu.onclick = async ev => {
      const b = ev.target.closest('[data-wlm]');
      if (!b || b.disabled) return;
      hideMenu();
      if (b.dataset.wlm === 'assign') {
        state.wlFilter = null;
        document.querySelector('[data-qview="unassigned"]')?.click();
        const f = $('filter-assignee'); if (f && f.value) { f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true })); }
        renderQueue();
        wlFlash(`Showing ${free} unassigned job${free === 1 ? '' : 's'}. Right-click one and choose Assign to give it to ${name}.`);
      } else if (b.dataset.wlm === 'show') {
        show(() => { const f = $('filter-assignee'); f.value = fullName; f.dispatchEvent(new Event('input', { bubbles: true })); });
      } else if (b.dataset.wlm === 'unassign') {
        if (!confirm(`Unassign all ${mine.length} open job${mine.length === 1 ? '' : 's'} from ${name}? They go back to the Unassigned queue.`)) return;
        try {
          for (const t of mine) await api('/api/tickets/' + encodeURIComponent(t.ticket_id), { method: 'PATCH', body: JSON.stringify({ assignee_email: '' }) });
          wlFlash(`Unassigned ${mine.length} job${mine.length === 1 ? '' : 's'} from ${name}.`);
        } catch (err) { wlFlash(err.message || 'Could not unassign every job.'); }
        await refreshData().catch(() => {});
        render();
      }
    };
  });
  panel.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  button.onclick = () => (panel.hidden ? open() : close());
  $('filter-assignee')?.addEventListener('input', () => { if (!panel.hidden) render(); });
  workloadRefresh = () => { if (!panel.hidden) render(); };
  return { open, close, panel };
})();

// Searchable people picker for every assignee box ([data-person-picker]): type part of a
// name, email or role and pick from the list. Works with long staff lists and the keyboard.
const personList = document.createElement('div');
personList.id = 'person-picker';
personList.setAttribute('role', 'listbox');
personList.hidden = true;
document.body.append(personList);
let pickerInput = null, pickerIndex = 0, pickerItems = [];
function pickerPeople(kind) {
  const people = (state.directory || []).filter(u => kind === 'all' ? (u.desk_access || u.discovery_access) : u.desk_access);
  return people.slice().sort((a, b) => (a.display_name || a.email).localeCompare(b.display_name || b.email));
}
function paintPicker() {
  const input = pickerInput;
  const query = input.value.trim().toLowerCase();
  const kind = input.dataset.personPicker;
  const exact = pickerPeople(kind).some(u => u.email.toLowerCase() === query);
  const people = pickerPeople(kind).filter(u => exact || !query || [u.display_name, u.email, u.role].some(v => v?.toLowerCase().includes(query)));
  const blank = kind === 'all' ? { email: '', display_name: 'All assignees' } : { email: '', display_name: 'Unassigned' };
  pickerItems = [blank, ...people.slice(0, 100)];
  pickerIndex = Math.min(pickerIndex, pickerItems.length - 1);
  personList.innerHTML = pickerItems.map((u, i) => `<div role="option" class="pp-item${i === pickerIndex ? ' is-active' : ''}${u.email && u.email === input.value ? ' is-current' : ''}" data-i="${i}" aria-selected="${i === pickerIndex}">
      <strong>${escapeHtml(u.display_name || u.email)}</strong>${u.email ? `<span>${escapeHtml(u.role || '')} · ${escapeHtml(u.email)}</span>` : ''}</div>`).join('')
    + (people.length ? '' : '<p class="pp-none">No one matches. Try part of a name or email.</p>')
    + (people.length > 100 ? `<p class="pp-none">Showing 100 of ${people.length}. Keep typing to narrow it down.</p>` : '');
  const r = input.getBoundingClientRect();
  personList.style.left = Math.max(8, Math.min(r.left, innerWidth - 328)) + 'px';
  personList.style.width = Math.max(r.width, 320) + 'px';
  const below = innerHeight - r.bottom;
  personList.style.maxHeight = Math.max(160, Math.min(320, below > 200 ? below - 12 : r.top - 12)) + 'px';
  personList.hidden = false;
  if (below > 200) { personList.style.top = r.bottom + 4 + 'px'; personList.style.bottom = ''; }
  else { personList.style.top = ''; personList.style.bottom = innerHeight - r.top + 4 + 'px'; }
  personList.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
}
function choosePerson(i) {
  const input = pickerInput, person = pickerItems[i];
  if (!input || !person) return;
  input.value = person.email;
  personList.hidden = true;
  pickerInput = null;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
document.addEventListener('focusin', e => {
  const input = e.target.closest?.('[data-person-picker]');
  if (!input) return;
  pickerInput = input; pickerIndex = 0;
  input.select?.();
  paintPicker();
});
document.addEventListener('input', e => {
  if (e.target === pickerInput && !personList.hidden) { pickerIndex = 0; paintPicker(); }
  else if (e.target.matches?.('[data-person-picker]') && document.activeElement === e.target) { pickerInput = e.target; pickerIndex = 0; paintPicker(); }
});
document.addEventListener('keydown', e => {
  if (!pickerInput || e.target !== pickerInput || personList.hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    pickerIndex = (pickerIndex + (e.key === 'ArrowDown' ? 1 : -1) + pickerItems.length) % pickerItems.length;
    paintPicker();
  } else if (e.key === 'Enter') { e.preventDefault(); choosePerson(pickerIndex); }
  else if (e.key === 'Escape') { personList.hidden = true; }
});
personList.addEventListener('mousedown', e => {
  const item = e.target.closest('.pp-item');
  e.preventDefault();
  if (item) choosePerson(+item.dataset.i);
});
document.addEventListener('focusout', e => {
  if (e.target === pickerInput) setTimeout(() => { if (document.activeElement !== pickerInput) { personList.hidden = true; pickerInput = null; } }, 0);
});
addEventListener('resize', () => { personList.hidden = true; });
// Picking someone must not count as a click outside the job menu that holds the box.
personList.addEventListener('click', e => e.stopPropagation());

// Workflow Template Builder Drag-and-Drop Dropzone
const dzEl = $('workflow-dropzone');
if (dzEl) {
  dzEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    dzEl.classList.add('drag-over');
  });
  dzEl.addEventListener('dragleave', () => dzEl.classList.remove('drag-over'));
  dzEl.addEventListener('drop', (e) => {
    e.preventDefault();
    dzEl.classList.remove('drag-over');
    const data = JSON.parse(e.dataTransfer.getData('text/plain') || '{}');
    if (data.from === 'palette') {
      state.canvasStages.push({ ...STAGE_PALETTE[data.idx] });
      renderWorkflowBuilder();
    }
  });
}
$('tpl-clear-canvas')?.addEventListener('click', () => {
  state.canvasStages = [];
  $('tpl-name').value = $('tpl-title').value = '';
  $('tpl-priority').value=defaultTag();
  $('tpl-desc').value = '';
  renderWorkflowBuilder();
});
$('tpl-save-btn')?.addEventListener('click', async () => {
  const name = $('tpl-name').value.trim();
  const msg = $('tpl-save-msg');
  if (!name || !state.canvasStages.length) {
    msg.textContent = 'Enter a template name and add at least one stage.';
    return;
  }
  await api('/api/templates', {
    method: 'POST',
    body: JSON.stringify({
      name,
      category: $('tpl-category').value,
      ticket_title:$('tpl-title').value.trim(),
      priority:$('tpl-priority').value,
      description: $('tpl-desc').value.trim(),
      stages_json: JSON.stringify(state.canvasStages),
    }),
  });
  msg.textContent = `Saved template "${name}"!`;
  $('tpl-name').value = $('tpl-title').value = '';
  $('tpl-priority').value=defaultTag();
  $('tpl-desc').value = '';
  await refreshData();
});

let selectedDrop=null, dropRows=[], previousMatter='';
function syncSource() {
  const linked=!!selectedDrop;
  $('nt-manual-source').hidden=linked;
  $('coc-section').classList.toggle('hidden',linked || ntSourceMode==='filepath');
  $('nt-category').disabled=$('nt-matter').disabled=linked;
  $('drop-choice').hidden=!linked;
  for(const option of $('nt-template').options) {
    option.disabled=linked && !!option.value && state.templates.find(t=>t.template_id===option.value)?.category!=='Ingestion';
  }
  if(linked) {
    const d=selectedDrop;
    if(!Array.from($('nt-matter').options).some(o=>o.value===d.matter_code)){
      const opt=new Option(d.matter_code,d.matter_code);
      opt.dataset.drop='1';
      $('nt-matter').add(opt);
    }
    $('nt-matter').value=d.matter_code;
    $('drop-choice').querySelector('span').textContent=[d.drop_id,d.custodian_label,formatBytes(d.total_bytes),d.prep_path,d.handling_notes].filter(Boolean).join(' · ');
  }
}
function drawDrops(){
  const query=$('drop-search').value.trim().toLowerCase();
  const rows=dropRows.filter(d=>[d.matter_code,d.drop_id,d.custodian_label,d.sender_name].join(' ').toLowerCase().includes(query));
  $('drop-results').replaceChildren(...rows.map(d=>{
    const b=document.createElement('button');
    b.type='button';
    b.textContent=[d.matter_code,d.custodian_label,d.sender_name,d.drop_id,formatBytes(d.total_bytes),d.linked_ticket_id?'Open '+d.linked_ticket_id:'Use Drop'].join(' · ');
    b.onclick=async()=>{
      if(d.linked_ticket_id){
        try {
          state.tickets=splitInactive(await api('/api/tickets'));
          if(!state.tickets.some(t=>t.ticket_id===d.linked_ticket_id)) throw Error('Linked ticket unavailable.');
          $('ticket-modal').classList.add('hidden');
          await openTicketIssue(d.linked_ticket_id);
        }catch(err){$('nt-error').textContent=err.message;}
        return;
      }
      if(!selectedDrop) previousMatter=$('nt-matter').value;
      selectedDrop=d;
      ticketDraft=true;
      $('drop-picker').open=false;
      syncSource();
      if($('nt-template').selectedOptions[0]?.disabled) $('nt-template').value='';
      applyDefaults();
    };
    return b;
  }));
  if(!rows.length) $('drop-results').textContent='No matching submissions.';
}
async function loadDrops(){
  dropRows=[];
  $('drop-results').textContent='Loading…';
  try { dropRows=await api('/api/incoming-drops'); drawDrops(); }
  catch(e){ $('drop-results').textContent=e.message; }
}
$('drop-picker').ontoggle=e=>{if(e.target.open) loadDrops();};
$('drop-refresh').onclick=loadDrops;
$('drop-search').oninput=drawDrops;
$('drop-search').onkeydown=e=>{if(e.key==='Enter')e.preventDefault();};
function clearDrop(){
  selectedDrop=null;
  $('nt-matter').querySelectorAll('[data-drop]').forEach(o=>o.remove());
  $('nt-matter').value=previousMatter;
  syncSource();
}
$('drop-choice').querySelector('button').onclick=()=>{clearDrop();applyDefaults();};
$('new-ticket-form').addEventListener('reset',()=>{
  defaults={};
  $('nt-error').textContent='';
  $('nt-assignee').setCustomValidity('');
  $('drop-picker').open=false;
  setNtSourceMode('filepath');
  clearDrop();
});
let defaults={};
function applyDefaults() {
  const tpl=state.templates.find(t=>t.template_id===$('nt-template').value);
  const steps=tpl?workflowSteps(tpl).map((s,i)=>`${i+1}. ${s.label}${s.owner?' ('+s.owner+')':''}${s.instructions?' — '+s.instructions:''}`).join('\n'):'';
  const next={
    title:tpl?.ticket_title||tpl?.name||(selectedDrop?selectedDrop.custodian_label+' · '+selectedDrop.drop_intent:''),
    desc:[tpl?.description,steps].filter(Boolean).join('\n\n')||(selectedDrop?'Process the selected Drop using its intake specifications.':''),
    priority:tpl?.priority||(findTag(selectedDrop?.urgency)?.name)||defaultTag(),
    due:selectedDrop?.deadline_date||''
  };
  for(const [key,value] of Object.entries(next)){
    const field=$('nt-'+key);
    if(!field.value || field.value===(defaults[key]??(key==='priority'?defaultTag():''))) {
      field.value=value;
      if(key==='priority'&&!field.value) field.value=defaultTag();
      defaults[key]=field.value;
    }
  }
  $('nt-category').value=selectedDrop?'Ingestion':tpl?.category||'Ingestion';
  syncSource();
}
$('nt-template').onchange=applyDefaults;
$('nt-category').onchange=syncSource;

$('logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_desk_token');
  state.token = null;
  location.reload();
});
$('home-logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_desk_token');
  state.token = null;
  location.reload();
});
$('sidebar-home-btn').addEventListener('click', showHome);
$('home-brand-btn').addEventListener('click', showHome);
$('enter-desk-btn').addEventListener('click', showWorkspace);
$('open-discovery-btn').addEventListener('click', () => {
  if (!userHasDiscoveryScope(state.user)) return;
  window.open(`${siblingUrl('discovery')}/?view=matters`, 'tracer_discovery');
});
$('open-drop-btn')?.addEventListener('click', () => {
  window.open(siblingUrl('drop'), 'tracer_drop');
});
$('open-hold-btn')?.addEventListener('click', () => {
  window.open(`${siblingUrl('discovery')}/hold.html`, 'tracer_hold');
});
$('open-timeline-btn')?.addEventListener('click', () => {
  window.open(`${siblingUrl('discovery')}/timeline.html`, 'tracer_timeline');
});
$('close-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('cancel-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('refresh-billing').addEventListener('click', refreshData);
$('refresh-sows')?.addEventListener('click', refreshData);
$('refresh-reports')?.addEventListener('click', refreshData);

function buildOpsPdfMarkup() {
  const ctx = getOpsFilteredContext();
  const tickets = ctx.tickets;
  const openCnt = tickets.filter((t) => t.status !== 'Closed').length;
  const closedCnt = tickets.filter((t) => t.status === 'Closed').length;
  const rev = Number(ctx.kpis.totalRev || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const reportTitle = opsBuilderState.title.trim() || 'Tracer Legal Operations - Project Manager Brief';
  const audienceLine = opsBuilderState.audience.trim() ? ` · Prepared for ${escapeHtml(opsBuilderState.audience.trim())}` : '';
  const scopeText = $('ops-filter-summary')?.textContent || 'All Matters';
  const incProfit = $('ops-pdf-inc-profit') ? $('ops-pdf-inc-profit').checked : !!opsBuilderState.sections.profit;
  const incEmp = $('ops-pdf-inc-emp') ? $('ops-pdf-inc-emp').checked : !!opsBuilderState.sections.employees;
  const incJobs = $('ops-pdf-inc-jobs') ? $('ops-pdf-inc-jobs').checked : true;

  const bodyHtml = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:12px;margin-bottom:18px;">
      <div>
        <div style="font-size:10.5px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#1e40af;margin-bottom:4px;">Tracer Desk · Legal Operations</div>
        <h1 style="margin:0 0 4px;font-size:20px;color:#0f172a;">${escapeHtml(reportTitle)}</h1>
        <div style="color:#64748b;font-size:12px;">Prepared by ${escapeHtml(state.user?.display_name || 'Project Manager')}${audienceLine} · ${today}</div>
      </div>
      <div style="text-align:right;font-size:11.5px;color:#475569;">
        <div style="font-weight:600;color:#0f172a;">Report Scope</div>
        <div>${escapeHtml(scopeText)}</div>
      </div>
    </div>
    ${opsBuilderState.sections.kpis ? `<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:18px;">
      <div style="border:1px solid #cbd5e1;border-top:3px solid #1e40af;border-radius:6px;padding:10px 12px;background:#f8fafc;"><div style="font-size:18px;font-weight:700;color:#0f172a;">$${rev}</div><div style="font-size:11px;color:#64748b;margin-top:2px;">SOW-Backed Revenue</div></div>
      <div style="border:1px solid #cbd5e1;border-top:3px solid #059669;border-radius:6px;padding:10px 12px;background:#f8fafc;"><div style="font-size:18px;font-weight:700;color:#0f172a;">${closedCnt} / ${tickets.length}</div><div style="font-size:11px;color:#64748b;margin-top:2px;">Completed / In Scope</div></div>
      <div style="border:1px solid #cbd5e1;border-top:3px solid #d97706;border-radius:6px;padding:10px 12px;background:#f8fafc;"><div style="font-size:18px;font-weight:700;color:#0f172a;">${openCnt}</div><div style="font-size:11px;color:#64748b;margin-top:2px;">Active / Open Jobs</div></div>
      <div style="border:1px solid #cbd5e1;border-top:3px solid #475569;border-radius:6px;padding:10px 12px;background:#f8fafc;"><div style="font-size:18px;font-weight:700;color:#0f172a;">${ctx.kpis.totalPages.toLocaleString()}</div><div style="font-size:11px;color:#64748b;margin-top:2px;">Pages Scanned</div></div>
    </div>` : ''}
    ${incProfit && ctx.matters.length ? `<h2 style="font-size:13.5px;margin:16px 0 6px;color:#0f172a;">Matter Profitability &amp; SOW Revenue (${ctx.matters.length})</h2>
    <table style="width:100%;border-collapse:collapse;font-size:11.5px;margin-bottom:14px;"><thead><tr><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Matter</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Client</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">SOW</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:right;">Jobs</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:right;">Total Est.</th></tr></thead><tbody>
      ${ctx.matters.map((m) => `<tr><td style="border:1px solid #cbd5e1;padding:6px 8px;"><strong>#${escapeHtml(m.matter_code)} · ${escapeHtml(m.matter_name)}</strong></td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(m.client)}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(m.sow_id)}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;">${m.ticket_count}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;"><strong>$${Number(m.total_revenue || 0).toFixed(2)}</strong></td></tr>`).join('')}
    </tbody></table>` : ''}
    ${incEmp && ctx.employees.length ? `<h2 style="font-size:13.5px;margin:16px 0 6px;color:#0f172a;">Employee Scorecard (${ctx.employees.length})</h2>
    <table style="width:100%;border-collapse:collapse;font-size:11.5px;margin-bottom:14px;"><thead><tr><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Employee</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Role</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:right;">Created</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:right;">Stages</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:right;">Closed</th></tr></thead><tbody>
      ${ctx.employees.map((e) => `<tr><td style="border:1px solid #cbd5e1;padding:6px 8px;"><strong>${escapeHtml(e.actor_name)}</strong></td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(e.actor_role)}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;">${e.tickets_created}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;">${e.phases_signed}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:right;"><strong>${e.tickets_closed}</strong></td></tr>`).join('')}
    </tbody></table>` : ''}
    ${incJobs ? `<h2 style="font-size:13.5px;margin:16px 0 6px;color:#0f172a;">Filtered Job Queue (${tickets.length})</h2>
    <table style="width:100%;border-collapse:collapse;font-size:11.5px;"><thead><tr><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Job ID</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Matter</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Priority</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Status</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Category</th><th style="border:1px solid #cbd5e1;padding:6px 8px;background:#f1f5f9;text-align:left;">Title</th></tr></thead><tbody>
      ${tickets.map((t) => `<tr><td style="border:1px solid #cbd5e1;padding:6px 8px;"><strong>${formatJobId(t.ticket_id)}</strong></td><td style="border:1px solid #cbd5e1;padding:6px 8px;">#${escapeHtml(t.matter_code || '-')}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(t.priority || 'Standard')}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(t.status)}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(t.category || '-')}</td><td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(t.title)}</td></tr>`).join('')}
    </tbody></table>` : ''}
  `;
  return { reportTitle, today, bodyHtml };
}

function renderOpsPdfPreview() {
  const sheet = $('ops-pdf-sheet');
  if (!sheet) return;
  const isLand = opsBuilderState.pdfOrient === 'landscape';
  sheet.classList.toggle('is-landscape', isLand);
  sheet.classList.toggle('is-portrait', !isLand);
  if ($('ops-pdf-page-meta')) {
    $('ops-pdf-page-meta').textContent = isLand ? 'US Letter (11" × 8.5") · Landscape' : 'US Letter (8.5" × 11") · Portrait';
  }
  document.querySelectorAll('.ops-orient-btn').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.opsOrient === opsBuilderState.pdfOrient));
  });
  sheet.innerHTML = buildOpsPdfMarkup().bodyHtml;
}

document.querySelectorAll('.ops-orient-btn').forEach((b) => {
  b.addEventListener('click', () => {
    opsBuilderState.pdfOrient = b.dataset.opsOrient === 'landscape' ? 'landscape' : 'portrait';
    renderOpsPdfPreview();
  });
});

$('export-pm-pdf')?.addEventListener('click', () => {
  const modal = $('ops-pdf-modal');
  if (!modal) return;
  if ($('ops-pdf-inc-profit')) $('ops-pdf-inc-profit').checked = !!opsBuilderState.sections.profit;
  if ($('ops-pdf-inc-emp')) $('ops-pdf-inc-emp').checked = !!opsBuilderState.sections.employees;
  if ($('ops-pdf-inc-jobs')) $('ops-pdf-inc-jobs').checked = true;
  renderOpsPdfPreview();
  modal.classList.remove('hidden');
});
['ops-pdf-inc-profit', 'ops-pdf-inc-emp', 'ops-pdf-inc-jobs'].forEach((id) => {
  $(id)?.addEventListener('change', renderOpsPdfPreview);
});
$('ops-pdf-close-btn')?.addEventListener('click', () => $('ops-pdf-modal')?.classList.add('hidden'));
$('ops-pdf-modal')?.addEventListener('click', (e) => {
  if (e.target === $('ops-pdf-modal')) $('ops-pdf-modal').classList.add('hidden');
});
$('ops-pdf-print-btn')?.addEventListener('click', () => {
  const { reportTitle, today, bodyHtml } = buildOpsPdfMarkup();
  const orient = opsBuilderState.pdfOrient === 'landscape' ? 'landscape' : 'portrait';
  const win = window.open('', 'tracer_pm_pdf_report', orient === 'landscape' ? 'width=1120,height=780' : 'width=900,height=920');
  if (!win) return;
  win.document.write(`<!doctype html><html><head><title>${escapeHtml(reportTitle)} - ${today}</title><style>@page{size:letter ${orient};margin:0.5in;}body{font-family:'Segoe UI',system-ui,sans-serif;color:#0f172a;margin:24px;background:#fff;}@media print{body{margin:0;}}</style></head><body>${bodyHtml}<script>setTimeout(()=>window.print(),250);</script></body></html>`);
  win.document.close();
});

$('export-pm-png')?.addEventListener('click', async () => {
  const report = state.opsReport || {};
  const tickets = state.tickets || [];
  const { newMatters, closedMatters, openCnt, closedCnt, prodCnt, ingestCnt, urgentCnt } = weeklyRecordCounts();
  const rev = Number(report.company_kpis?.total_estimated_revenue ?? report.estimated_revenue ?? report.total_sow_revenue ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2 });
  const today = new Date().toISOString().slice(0, 10);

  const performers = (report.employee_daily_stats || [])
    .map((e) => ({ name: e.actor_name, actions: Number(e.total_actions) }))
    .filter((e) => e.actions > 0)
    .sort((a, b) => b.actions - a.actions)
    .slice(0, 6);

  const palette = ['#2563eb', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4'];

  // Load real Tracer Desk logo for header branding
  const logoImg = await new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = '/assets/logo-tracer-desk.png';
  });

  // Exact US Letter 8.5" x 11" at 150 DPI (1275 x 1650) with 0.5" (75px) print margins
  const c = document.createElement('canvas');
  c.width = 1275;
  c.height = 1650;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);

  const M = 75; // 0.5" print margin
  const CW = c.width - M * 2; // 1125px content width

  // Clean Executive Header with Tracer Logo inside 0.5" print margin
  if (logoImg) {
    const lh = 44;
    const lw = (logoImg.width / Math.max(1, logoImg.height)) * lh;
    ctx.drawImage(logoImg, M, M, lw, lh);
  }
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 26px Segoe UI, sans-serif';
  ctx.fillText('Team Productivity & Operations Report', M, M + 76);
  ctx.fillStyle = '#64748b';
  ctx.font = '14px Segoe UI, sans-serif';
  ctx.fillText(`Prepared by ${state.user?.display_name || 'Project Manager'}  ·  ${today} UTC`, M, M + 98);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(M, M + 110, CW, 2.5);

  // 4 KPI Cards (aligned to 0.5" margins)
  const kpis = [
    ['New Matters (7 days)', String(newMatters), '#0f172a'],
    ['New Matters Now Closed', String(closedMatters), '#64748b'],
    ['New Jobs (Open / Closed)', `${openCnt} / ${closedCnt}`, '#d97706'],
    ['Est. SOW Revenue (Total)', `$${rev}`, '#1d4ed8'],
  ];
  const kpiGap = 15;
  const kpiW = (CW - kpiGap * 3) / 4;
  kpis.forEach(([lbl, val, col], idx) => {
    const x = M + idx * (kpiW + kpiGap);
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(x, M + 128, kpiW, 88);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, M + 128, kpiW, 88);
    ctx.fillStyle = col;
    ctx.font = 'bold 28px Segoe UI, sans-serif';
    ctx.fillText(val, x + 16, M + 174);
    ctx.fillStyle = '#64748b';
    ctx.font = '600 13px Segoe UI, sans-serif';
    ctx.fillText(lbl, x + 16, M + 200);
  });

  // Weekly Highlights Strip
  ctx.fillStyle = '#eff6ff';
  ctx.fillRect(M, M + 230, CW, 36);
  ctx.strokeStyle = '#bfdbfe';
  ctx.strokeRect(M, M + 230, CW, 36);
  ctx.fillStyle = '#1e3a8a';
  ctx.font = '600 13px Segoe UI, sans-serif';
  ctx.fillText(`Created in the last 7 days:  ${openCnt + closedCnt} Jobs  ·  ${ingestCnt} Ingestion Jobs  ·  ${prodCnt} Productions  ·  ${urgentCnt} High / Deadline Jobs`, M + 16, M + 253);

  // Despite the field name, employee_daily_stats aggregates all recorded events.
  const rx = M, ry = M + 282, rw = CW, rh = 440;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(rx, ry, rw, rh);
  ctx.strokeStyle = '#e2e8f0';
  ctx.strokeRect(rx, ry, rw, rh);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 18px Segoe UI, sans-serif';
  ctx.fillText('Employee activity (all recorded actions, top 6)', rx + 24, ry + 34);
  if (!performers.length) {
    ctx.fillStyle = '#64748b';
    ctx.font = '14px Segoe UI, sans-serif';
    ctx.fillText(report.employee_daily_stats ? 'No employee activity recorded.' : 'Activity unavailable.', rx + 24, ry + 76);
  }

  const topMax = performers[0]?.actions || 1;
  performers.forEach((p, idx) => {
    const y = ry + 79 + idx * 62;
    const col = palette[idx % palette.length];
    ctx.fillStyle = '#0f172a';
    ctx.font = idx === 0 ? 'bold 14px Segoe UI, sans-serif' : '600 13.5px Segoe UI, sans-serif';
    ctx.fillText(`${idx + 1}. ${p.name}`, rx + 24, y);
    ctx.fillStyle = '#475569';
    ctx.font = 'bold 13.5px Segoe UI, sans-serif';
    ctx.fillText(`${p.actions} actions`, rx + rw - 108, y);
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(rx + 24, y + 8, rw - 48, 14);
    ctx.fillStyle = col;
    ctx.fillRect(rx + 24, y + 8, ((rw - 48) * p.actions) / topMax, 14);
  });

  // Active Job Queue Summary (full margin width)
  const bx = M, by = ry + rh + 22, bw = CW, bh = 756;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = '#e2e8f0';
  ctx.strokeRect(bx, by, bw, bh);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 18px Segoe UI, sans-serif';
  ctx.fillText('Active Operational Jobs', bx + 24, by + 34);
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(bx + 24, by + 50, bw - 48, 32);
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 12.5px Segoe UI, sans-serif';
  ctx.fillText('JOB ID', bx + 36, by + 71);
  ctx.fillText('MATTER', bx + 126, by + 71);
  ctx.fillText('PRIORITY', bx + 224, by + 71);
  ctx.fillText('STATUS', bx + 374, by + 71);
  ctx.fillText('TITLE', bx + 494, by + 71);

  const activeTickets = tickets.filter((t) => t.status !== 'Closed');
  if (!activeTickets.length) ctx.fillText('No active jobs.', bx + 36, by + 108);
  activeTickets.slice(0, 20).forEach((t, i) => {
    const y = by + 108 + i * 32;
    if (i % 2 === 1) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(bx + 24, y - 21, bw - 48, 32);
    }
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 12.5px Segoe UI, sans-serif';
    ctx.fillText(formatJobId(t.ticket_id), bx + 36, y);
    ctx.font = '12.5px Segoe UI, sans-serif';
    ctx.fillText(`#${t.matter_code || '—'}`, bx + 126, y);
    ctx.fillText(String(t.priority || 'Standard').slice(0, 18), bx + 224, y);
    ctx.fillText(String(t.status || 'Open'), bx + 374, y);
    ctx.fillText(String(t.title || '').slice(0, 62), bx + 494, y);
  });

  const a = document.createElement('a');
  a.href = c.toDataURL('image/png');
  a.download = `tracer_pm_productivity_report_${today}.png`;
  a.click();
});
$('new-client-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const submit = form.querySelector('button[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  const message = $('client-save-error');
  message.textContent = '';
  try {
    await api('/api/clients', {
      method: 'POST',
      body: JSON.stringify({
        name: $('cli-name').value.trim(),
        firm_domain: $('cli-domain').value.trim(),
        primary_contact: $('cli-contact').value.trim(),
        contact_email: $('cli-email').value.trim(),
        contact_phone: $('cli-phone').value.trim(),
        onboarding: {
          org_type: $('cli-org-type').value.trim(),
          ein: $('cli-ein').value.trim(),
          litsupp: $('cli-litsupp').value.trim(),
          ap_email: $('cli-ap-email').value.trim(),
          billing_model: $('cli-billing-model').value.trim(),
          pay_terms: $('cli-pay-terms').value.trim(),
          host_rate: $('cli-host-rate').value.trim(),
          compliance: $('cli-compliance').value.trim(),
          region: $('cli-region').value.trim(),
          prod_fmt: $('cli-prod-fmt').value.trim(),
          tz: $('cli-tz').value.trim(),
          notes: $('cli-notes').value.trim(),
        },
        billing_address: $('cli-addr').value.trim(),
      }),
    });
  } catch (err) {
    message.textContent = err.message;
    return;
  } finally {
    submit.disabled = false;
  }
  form.reset();
  closeClientOnboarding(true);
  await refreshData();
});

// Onboarding is its own page. The steps on the left track where you are and what is filled in.
const onboarding = (() => {
  const page = $('tab-client-new'), form = $('new-client-form');
  if (!page || !form) return { open() {}, activate() {}, closeTab() {}, update() {} };
  const steps = [...page.querySelectorAll('.onb-step')];
  const need = {
    'onb-org': ['cli-name', 'cli-domain'],
    'onb-contacts': ['cli-contact', 'cli-email'],
    'onb-billing': [], 'onb-security': [],
  };
  let current = 'onb-org', seq = 0;
  const tabById = (id) => clientTabs.find((t) => t.id === id);
  function update() {
    steps.forEach((step) => {
      const id = step.dataset.target, ready = need[id].every((f) => $(f).checkValidity() && $(f).value.trim());
      step.classList.toggle('current', id === current);
      step.classList.toggle('done', need[id].length > 0 && ready);
      if (id === current) step.setAttribute('aria-current', 'step'); else step.removeAttribute('aria-current');
    });
  }
  // The page may scroll itself or sit inside a scrolling area, so find whichever one scrolls.
  function scroller() {
    for (let el = page; el && el !== document.body; el = el.parentElement) {
      const y = getComputedStyle(el).overflowY;
      if ((y === 'auto' || y === 'scroll') && el.scrollHeight > el.clientHeight) return el;
    }
    return document.scrollingElement;
  }
  function spy() {
    if (page.classList.contains('hidden')) return;
    const area = scroller();
    let pick = 'onb-org';
    Object.keys(need).forEach((id) => { if ($(id).getBoundingClientRect().top <= 170) pick = id; });
    if (area.scrollTop + area.clientHeight >= area.scrollHeight - 4) pick = 'onb-security';
    if (pick !== current) { current = pick; update(); }
  }
  // Each tab keeps its own typed values; showing a tab puts them back into the form.
  function fill(tab) {
    form.reset();
    for (const [id, value] of Object.entries(tab.values)) { const el = $(id); if (el) el.value = value; }
    $('client-save-error').textContent = tab.error || '';
  }
  function show(id) {
    const tab = tabById(id);
    if (!tab) return;
    activeClientTab = id;
    fill(tab);
    current = 'onb-org';
    switchTab('client-new');
    document.querySelector('.wtab[data-wtab="clients"]')?.classList.add('active');
    renderOpenTicketTabs(null);
    scroller().scrollTop = 0;
    update();
  }
  steps.forEach((step) => { step.onclick = () => { $(step.dataset.target).scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
  document.addEventListener('scroll', spy, true);
  form.addEventListener('input', (e) => {
    const tab = tabById(activeClientTab);
    if (!tab || !e.target.id) return;
    tab.values[e.target.id] = e.target.value;
    tab.dirty = true;
    update();
    if (e.target.id === 'cli-name') {
      const label = document.querySelector(`[data-tab-client="${tab.id}"] .chrome-tab-label`);
      if (label) { label.textContent = clientTabLabel(tab); label.parentElement.title = label.textContent; }
    }
  });
  return {
    // Every click opens a fresh tab, so more than one client can be added at a time.
    open() {
      const tab = { id: 'client-' + (++seq), values: {}, dirty: false };
      clientTabs.push(tab);
      show(tab.id);
      $('cli-name').focus();
    },
    activate: show,
    // Closing a tab with something typed asks first, unless the client was just saved.
    closeTab(id = activeClientTab, force = false) {
      const tab = tabById(id);
      if (!tab) return;
      if (!force && tab.dirty && !confirm('Discard this new client? What you typed will be lost.')) return;
      const index = clientTabs.indexOf(tab), wasActive = id === activeClientTab;
      clientTabs.splice(index, 1);
      if (!wasActive) return renderOpenTicketTabs(state.selectedTicketId);
      activeClientTab = null;
      const next = clientTabs[Math.min(index, clientTabs.length - 1)];
      if (next) return show(next.id);
      form.reset();
      switchTab('clients');
      renderOpenTicketTabs(null);
    },
    setError(message) { const tab = tabById(activeClientTab); if (tab) tab.error = message; },
    update,
  };
})();
function closeClientOnboarding(force) { onboarding.closeTab(undefined, force); }
$('toggle-new-client-btn')?.addEventListener('click', () => onboarding.open());
$('onb-back')?.addEventListener('click', () => { switchTab('clients'); renderOpenTicketTabs(null); });
$('onb-cancel')?.addEventListener('click', () => onboarding.closeTab());
function showItDialog(dialog) {
  dialog.classList.remove('hidden');
  dialog.showModal();
}

// The revision must describe the questions displayed, even if templates refresh mid-draft.
let currentItTemplate;

function renderItQuestions() {
  const template = state.itTemplates.find(t => t.id === $('it-cat').value);
  const answers = $('it-answers');
  const drafts = new Map();
  if (template && template.id === currentItTemplate?.id) {
    answers.querySelectorAll('[data-it-answer]').forEach((input, i) => {
      drafts.set(currentItTemplate.fields[i].label, input.value);
    });
  }
  currentItTemplate = template;
  answers.innerHTML = (template?.fields || []).map((field, i) => `
    <label><span>${escapeHtml(field.label)}${field.required ? ' *' : ''}</span>
      <input type="text" data-it-answer="${i}" maxlength="500" ${field.required ? 'required' : ''}
        value="${escapeHtml(drafts.get(field.label) || '')}" />
    </label>`).join('');
  $('new-it-form').querySelector('[type="submit"]').disabled = !template;
  $('it-form-error').textContent = template ? '' : 'Request types unavailable. Close this form and refresh the queue.';
}

function renderItTemplateOptions() {
  if ($('new-it-modal').open) return;
  const select = $('it-cat');
  const previous = select.value;
  select.replaceChildren(...state.itTemplates.map(t => new Option(t.name, t.id)));
  if (state.itTemplates.some(t => t.id === previous)) select.value = previous;
  renderItQuestions();
}

$('it-cat').addEventListener('change', renderItQuestions);

function populateItTechnicians() {
  const staff = canManageIt() ? state.directory.filter(user => user.it_manage || user.is_admin) : [];
  $('it-technicians').replaceChildren(...staff.map(user => new Option(user.display_name || user.email, user.email)));
}

function openNewItTicket() {
  populateItTechnicians();
  $('it-assignment').classList.toggle('hidden', !canManageIt());
  $('it-asg').disabled = !canManageIt();
  renderItTemplateOptions();
  showItDialog($('new-it-modal'));
}

document.querySelectorAll('#tab-it dialog').forEach(dialog => {
  dialog.addEventListener('close', () => {
    if (!dialog.open) dialog.classList.add('hidden');
  });
  dialog.addEventListener('cancel', event => {
    if (dialog.getAttribute('aria-busy') === 'true') event.preventDefault();
  });
  dialog.querySelectorAll('[data-it-dismiss]').forEach(button => {
    button.addEventListener('click', () => dialog.close());
  });
});

$('new-it-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const dialog = $('new-it-modal');
  if (dialog.getAttribute('aria-busy') === 'true' || !currentItTemplate) return;
  const ticket = {
    title: $('it-title').value.trim(),
    category: currentItTemplate.name,
    template_id: currentItTemplate.id,
    template_revision: currentItTemplate.revision,
    location: $('it-location').value.trim(),
    asset: $('it-asset').value.trim(),
    answers: Array.from($('it-answers').querySelectorAll('[data-it-answer]'), input => input.value.trim()),
    priority: $('it-pri').value,
    description: $('it-desc').value.trim(),
  };
  if (canManageIt()) ticket.assignee_email = $('it-asg').value.trim();
  if (!ticket.title || !ticket.description || !ticket.location ||
      currentItTemplate.fields.some((field, i) => field.required && !ticket.answers[i])) {
    $('it-form-error').textContent = 'Complete all required fields.';
    return;
  }
  const controls = dialog.querySelectorAll('button, input, select, textarea');
  const submit = dialog.querySelector('[type="submit"]');
  controls.forEach(control => { control.disabled = true; });
  dialog.setAttribute('aria-busy', 'true');
  submit.textContent = 'Submitting…';
  $('it-form-error').textContent = '';
  try {
    const created = await api('/api/it-tickets', { method: 'POST', body: JSON.stringify(ticket) });
    $('new-it-form').reset();
    currentItTemplate = null;
    dialog.close();
    itFilter = 'All';
    state.itTickets = [created, ...state.itTickets];
    renderItTickets();
    itMessage(created.it_ticket_id + ' created.' + (state.itLoadError ? ' Refresh to load other tickets.' : ''));
  } catch (error) {
    $('it-form-error').textContent = error.status === 409
      ? 'This request type changed. Close the form, refresh the queue and review the updated questions before submitting.'
      : 'Could not submit ticket. ' + error.message;
  } finally {
    controls.forEach(control => { control.disabled = false; });
    $('it-asg').disabled = !canManageIt();
    dialog.removeAttribute('aria-busy');
    submit.textContent = 'Submit IT Ticket';
  }
});

// The editor owns its draft and revision independently of the employee request form.
const templateEditor = $('it-template-form');
const templatePicker = $('it-template-picker');
const templateFields = $('it-template-fields');
const templateSteps = $('it-template-steps');
const templateDrafts = new Map();
let editingTemplate = null;

function syncTemplateRows(list) {
  const field = list === templateFields;
  const kind = field ? 'Question' : 'Step';
  $(field ? 'add-it-field' : 'add-it-step').disabled = list.children.length >= 10;
  Array.from(list.children).forEach((row, index) => {
    const label = kind + ' ' + (index + 1);
    row.querySelector('input').setAttribute('aria-label', label);
    const remove = row.querySelector('button');
    remove.disabled = list.children.length === 1;
    remove.setAttribute('aria-label', 'Remove ' + label.toLowerCase());
  });
}

function addTemplateRow(list, value = '', required = true) {
  if (list.children.length >= 10) return;
  const field = list === templateFields;
  const row = document.createElement('li');
  row.innerHTML = '<input type="text" required />' +
    (field ? '<label><input type="checkbox" /> Required</label>' : '') +
    '<button type="button" class="btn-ghost-sm">&times;</button>';
  const input = row.querySelector('input');
  input.value = value;
  input.maxLength = field ? 80 : 100;
  input.placeholder = field ? 'e.g. Which tools do you need?' : 'e.g. Confirm access with requester';
  if (field) row.querySelector('[type="checkbox"]').checked = required;
  row.querySelector('button').addEventListener('click', () => {
    const next = row.nextElementSibling || row.previousElementSibling;
    row.remove();
    syncTemplateRows(list);
    next.querySelector('input').focus();
  });
  list.append(row);
  syncTemplateRows(list);
  return input;
}

function loadTemplateEditor() {
  editingTemplate = templateDrafts.get(templatePicker.value) || state.itTemplates.find(t => t.id === templatePicker.value);
  $('it-template-name').value = editingTemplate?.name || '';
  $('it-template-error').textContent = '';
  templateFields.replaceChildren();
  templateSteps.replaceChildren();
  for (const field of editingTemplate?.fields || [{}]) addTemplateRow(templateFields, field.label, field.required);
  for (const step of editingTemplate?.steps || ['']) addTemplateRow(templateSteps, step);
}

$('manage-it-templates').addEventListener('click', () => {
  if (!canManageIt()) return;
  templateDrafts.clear();
  templatePicker.replaceChildren(new Option('Create a new template', ''));
  for (const t of state.itTemplates) templatePicker.add(new Option(t.name, t.id));
  loadTemplateEditor();
  showItDialog($('it-template-modal'));
});
templatePicker.addEventListener('change', () => {
  templateDrafts.set(editingTemplate?.id || '', readTemplateDraft());
  loadTemplateEditor();
});
$('add-it-field').addEventListener('click', () => addTemplateRow(templateFields)?.focus());
$('add-it-step').addEventListener('click', () => addTemplateRow(templateSteps)?.focus());

function readTemplateDraft() {
  const template = {
    name: $('it-template-name').value.trim(),
    fields: Array.from(templateFields.children, row => ({
      label: row.querySelector('input').value.trim(),
      required: row.querySelector('[type="checkbox"]').checked,
    })),
    steps: Array.from(templateSteps.querySelectorAll('input'), input => input.value.trim()),
  };
  if (editingTemplate?.id) {
    template.id = editingTemplate.id;
    template.revision = editingTemplate.revision;
  }
  return template;
}

templateEditor.addEventListener('submit', async event => {
  event.preventDefault();
  const dialog = $('it-template-modal');
  if (!canManageIt() || dialog.getAttribute('aria-busy') === 'true') return;
  const message = $('it-template-error');
  const template = readTemplateDraft();
  const blank = Array.from(templateEditor.querySelectorAll('input[required]')).find(input => !input.value.trim());
  if (blank) {
    message.textContent = 'Enter a name, question or step in each empty field.';
    blank.focus();
    return;
  }
  const controls = dialog.querySelectorAll('button:enabled, input, select');
  controls.forEach(control => { control.disabled = true; });
  dialog.setAttribute('aria-busy', 'true');
  $('save-it-template').textContent = 'Saving…';
  message.textContent = '';
  try {
    const saved = await api('/api/it-templates', { method: 'POST', body: JSON.stringify(template) });
    const index = state.itTemplates.findIndex(t => t.id === saved.id);
    if (index === -1) state.itTemplates.push(saved);
    else state.itTemplates[index] = saved;
    renderItTemplateOptions();
    dialog.close();
    itMessage(saved.name + ' saved.');
  } catch (error) {
    message.textContent = 'Could not save template. ' + error.message;
  } finally {
    controls.forEach(control => { control.disabled = false; });
    dialog.removeAttribute('aria-busy');
    $('save-it-template').textContent = 'Save template';
  }
});

function syncStaffPermissions() {
  const admin = $('st-admin').checked;
  const desk = $('st-desk');
  const manage = $('st-it');
  if (admin) desk.checked = true;
  desk.disabled = admin;
  manage.disabled = admin || !desk.checked;
  if (manage.disabled) manage.checked = admin;
}
$('st-desk').addEventListener('change', syncStaffPermissions);
$('st-admin').addEventListener('change', () => {
  $('st-it').checked = false;
  syncStaffPermissions();
});

$('new-staff-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!canProvisionStaff()) return;
  const err = $('st-error');
  err.classList.add('hidden');
  try {
    await api('/api/staff', {
      method: 'POST',
      body: JSON.stringify({
        email: $('st-email').value.trim(),
        display_name: $('st-name').value.trim(),
        role: $('st-role').value.trim(),
        password: $('st-pass').value,
        desk_access: $('st-desk').checked,
        it_manage: $('st-desk').checked && !$('st-admin').checked && $('st-it').checked,
        discovery_access: $('st-disc').checked,
        is_admin: $('st-admin').checked,
      }),
    });
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
    return;
  }
  $('new-staff-form').reset();
  syncStaffPermissions();
  $('new-staff-modal')?.classList.add('hidden');
  await refreshData();
});
$('new-sow-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/sows', {
    method: 'POST',
    body: JSON.stringify({
      client_name: $('sow-client').value.trim(),
      matter_code: $('sow-matter').value,
      billing_contact: $('sow-contact').value.trim(),
      status: $('sow-status').value,
      ingestion_rate_per_gb: Number($('sow-ing').value),
      hosting_rate_per_gb_mo: Number($('sow-host').value),
      scan_rate_per_page: Number($('sow-scan').value),
      production_flat_fee: Number($('sow-prod').value),
      notes: $('sow-notes').value.trim(),
    }),
  });
  $('new-sow-form').reset();
  await refreshData();
});
let ntSourceMode = 'filepath';
function setNtSourceMode(mode) {
  ntSourceMode = mode;
  const isPath = mode === 'filepath';
  $('nt-src-mode-path')?.classList.toggle('btn-primary', isPath);
  $('nt-src-mode-path')?.classList.toggle('btn-secondary', !isPath);
  $('nt-src-mode-media')?.classList.toggle('btn-primary', !isPath);
  $('nt-src-mode-media')?.classList.toggle('btn-secondary', isPath);
  $('nt-src-path-wrap')?.classList.toggle('hidden', !isPath);
  $('nt-src-media-wrap')?.classList.toggle('hidden', isPath);
  $('coc-section')?.classList.toggle('hidden', isPath);
}
$('nt-src-mode-path')?.addEventListener('click', () => setNtSourceMode('filepath'));
$('nt-src-mode-media')?.addEventListener('click', () => setNtSourceMode('media'));

$('new-ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const directPath = $('nt-file-path')?.value.trim() || '';
  const mediaRef = $('nt-media-ticket-ref')?.value.trim() || '';
  const carrierVal = ntSourceMode === 'filepath'
    ? (directPath || $('nt-carrier').value.trim())
    : (mediaRef || $('nt-carrier').value.trim());
  if(resolveAssignee($('nt-assignee'))===null) return;
  const submit=e.target.querySelector('[type=submit]');
  if(submit.disabled) return;
  submit.disabled=true;
  $('nt-error').textContent='';
  try {
    const fields={
      matter_code: $('nt-matter').value,
      category: $('nt-category').value,
      priority: $('nt-priority').value,
      tag: $('nt-tag')?.value || '',
      due_date: joinDue($('nt-due').value, $('nt-due-time').value),
      assignee_email: $('nt-assignee').value,
      title: $('nt-title').value.trim(),
      description: $('nt-desc').value.trim(),
      carrier_tracking: carrierVal,
      evidence_seal_no: $('nt-seal').value.trim(),
      media_serial_no: $('nt-serial').value.trim(),
      hsm_key_ref: $('nt-hsm').value.trim(),
      source_sha256: $('nt-sha256').value.trim(),
      conversion_required: $('nt-conv-req')?.value === 'true',
      media_type: $('nt-media-type')?.value || '',
      box_id: $('nt-box-id')?.value.trim() || '',
      pages_scanned: Number($('nt-pages')?.value) || 0,
    };
    const path=selectedDrop?'/api/incoming-drops/'+encodeURIComponent(selectedDrop.drop_id)+'/convert':'/api/tickets';
    const {title,description,priority,due_date,assignee_email}=fields;
    const created=await api(path,{method:'POST',body:JSON.stringify(selectedDrop?{title,instructions:description,priority,due_date,assignee_email}:fields)});
    $('ticket-modal').classList.add('hidden');
    $('new-ticket-form').reset();
    await refreshData();
    await openTicketIssue(created.ticket_id);
  }catch(err){ $('nt-error').textContent=err.message; }
  finally{ submit.disabled=false; }
});

const _deskDirectLaunch = new URLSearchParams(window.location.search).get('view') === 'desk';
syncSetupMode();
if (state.token) {
  loadSetupStatus();
  bootAuthenticated(_deskDirectLaunch);
} else {
  showSignedOut();
}

// Enterprise Top-Right User Avatar Dropdown (Click-triggered, Esc & click-outside close)
function mountEnterpriseUserMenus() {
  if (!state.user) return;
  const parts = (state.user.display_name || state.user.email || 'U').replace(/\([^)]*\)/g, '').trim().split(/\s+/);
  const av = ((parts[0]?.[0] || '') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase() || 'U';
  document.querySelectorAll('.home-user-bar').forEach((bar) => {
    Array.from(bar.children).forEach((el) => {
      if (el.classList.contains('user-menu-wrap')) el.remove();
      else if (!el.matches('#matters-back-btn, #nm-back-btn')) el.classList.add('hidden');
    });
    const wrap = document.createElement('div');
    wrap.className = 'user-menu-wrap';
    wrap.style.position = 'relative';
    wrap.innerHTML = `
      <button type="button" class="user-trigger-btn" aria-haspopup="true" aria-expanded="false">
        <span class="user-avatar-circle">${av}<span class="user-status-dot"></span></span>
        <span class="user-trigger-name">${state.user.display_name}</span>
        <span class="user-caret">&#9662;</span>
      </button>
      <div class="user-popover hidden" role="menu">
        <div class="user-pop-head">
          <div class="user-pop-name">${state.user.display_name}</div>
          <div class="user-pop-email">${state.user.email}</div>
          <span class="user-pop-role">${state.user.role}</span>
        </div>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="settings">Settings</button>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="hub">Workspace Hub</button>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="drop">Open tracer Drop</button>
        ${isDemoAccount(state.user.email) ? '' : '<button type="button" class="user-pop-item" role="menuitem" data-upop="password">Change password</button>'}
        <div class="user-pop-sep"></div>
        <button type="button" class="user-pop-item user-pop-danger" role="menuitem" data-upop="logout">Sign out</button>
      </div>
    `;
    const trig = wrap.querySelector('.user-trigger-btn');
    const pop = wrap.querySelector('.user-popover');
    trig.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = pop.classList.toggle('hidden');
      trig.setAttribute('aria-expanded', String(!open));
      // Only one of the bell panel and the user menu is open at a time.
      if (!open) deskAlerts.close();
    });
    wrap.querySelector('[data-upop="settings"]').addEventListener('click', () => {
      pop.classList.add('hidden');
      trig.setAttribute('aria-expanded', 'false');
      openSettings();
    });
    wrap.querySelector('[data-upop="hub"]').addEventListener('click', () => {
      pop.classList.add('hidden');
      showHome();
    });
    wrap.querySelector('[data-upop="drop"]').addEventListener('click', () => {
      pop.classList.add('hidden');
      window.open(siblingUrl('drop'), 'tracer_drop');
    });
    wrap.querySelector('[data-upop="password"]')?.addEventListener('click', () => {
      pop.classList.add('hidden');
      openChangePassword();
    });
    wrap.querySelector('[data-upop="logout"]').addEventListener('click', () => {
      localStorage.removeItem('tracer_desk_token');
      state.token = null;
      location.reload();
    });
    bar.appendChild(wrap);
  });
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.home-user-bar')) {
    document.querySelectorAll('.user-popover').forEach((p) => p.classList.add('hidden'));
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.user-popover').forEach((p) => p.classList.add('hidden'));
  }
});
const _origDeskShowHome = showHome;
showHome = function () {
  _origDeskShowHome();
  mountEnterpriseUserMenus();
};
const _origDeskShowWs = showWorkspace;
showWorkspace = function () {
  _origDeskShowWs();
  mountEnterpriseUserMenus();
};

function weeklyRecordCounts() {
  const now = Date.now();
  const start = now - 7 * 24 * 60 * 60 * 1000;
  const createdThisWeek = (record) => {
    const created = Date.parse(record.created_at);
    return created >= start && created <= now;
  };
  const tickets = state.tickets.filter(createdThisWeek);
  const matters = state.matters.filter(createdThisWeek);
  const closedMatters = matters.filter((m) => m.status === 'Closed').length;
  const openCnt = tickets.filter((t) => t.status !== 'Closed').length;
  const closedCnt = tickets.filter((t) => t.status === 'Closed').length;
  const ingestCnt = tickets.filter((t) => /ingest/i.test(t.category || '')).length;
  const prodCnt = tickets.filter((t) => /prod/i.test(t.category || '')).length;
  const urgentCnt = tickets.filter((t) => /high|deadline|urgent/i.test(t.priority || '')).length;
  return { newMatters: matters.length, closedMatters, openCnt, closedCnt, ingestCnt, prodCnt, urgentCnt };
}

function renderOpsWeeklyChanges(ctx) {
  const el = $('ops-weekly-changes');
  if (!el) return;
  // Opened from the sidebar without a report context, so use the chosen time window the same way the report does.
  const tickets = ctx?.tickets || getOpsFilteredContext().tickets || [];
  // Matters are counted by when they were created, inside the chosen time window.
  const { startMs, endMs } = getOpsDateBounds();
  const inWin = (r) => {
    if (!startMs && endMs === Infinity) return true;
    const ms = Date.parse(r.created_at);
    return !Number.isNaN(ms) && ms >= startMs && ms <= endMs;
  };
  const matters = ctx?.matters || (state.matters || []).filter(inWin);
  const closedMatters = (state.matters || []).filter((m) => inWin(m) && (String(m.status || '').toLowerCase() === 'closed' || m.archived)).length;
  const openCnt = tickets.filter((t) => t.status !== 'Closed').length;
  const closedCnt = tickets.filter((t) => t.status === 'Closed').length;
  const ingestCnt = tickets.filter((t) => /ingest/i.test(t.category || '')).length;
  const prodCnt = tickets.filter((t) => /prod/i.test(t.category || '')).length;
  const urgentCnt = tickets.filter((t) => /high|deadline|urgent|rush|sec/i.test(t.priority || '')).length;
  const winLabel = opsBuilderState.windowDays === 'all' ? 'All Recorded Time' : `${opsBuilderState.windowDays}-Day Rolling Window`;
  el.innerHTML = `
    <div class="ops-pulse-head">
      <h3>Operational Activity Pulse</h3>
      <span class="badge badge-ok">${winLabel}</span>
    </div>
    <div class="ops-pulse-grid">
      <div class="ops-pulse-tile ops-clickable" data-ops-drill="pulse" data-ops-key="all" title="Inspect jobs in scope"><div class="ops-pulse-num" style="color:#0f172a;">${matters.length}</div><div class="ops-pulse-lbl">Matters in Scope</div></div>
      <div class="ops-pulse-tile"><div class="ops-pulse-num" style="color:#64748b;">${closedMatters}</div><div class="ops-pulse-lbl">Closed Matters</div></div>
      <div class="ops-pulse-tile ops-clickable" data-ops-drill="pulse" data-ops-key="ingest" title="Inspect ingestion jobs"><div class="ops-pulse-num" style="color:#1e40af;">${ingestCnt}</div><div class="ops-pulse-lbl">Ingestion Jobs</div></div>
      <div class="ops-pulse-tile ops-clickable" data-ops-drill="pulse" data-ops-key="prod" title="Inspect production jobs"><div class="ops-pulse-num" style="color:#059669;">${prodCnt}</div><div class="ops-pulse-lbl">Productions</div></div>
      <div class="ops-pulse-tile ops-clickable" data-ops-drill="pulse" data-ops-key="open" title="Inspect active open jobs"><div class="ops-pulse-num" style="color:#d97706;">${openCnt} / ${closedCnt}</div><div class="ops-pulse-lbl">Open / Closed</div></div>
      <div class="ops-pulse-tile alert ops-clickable" data-ops-drill="pulse" data-ops-key="rush" title="Inspect Rush and SEC jobs"><div class="ops-pulse-num" style="color:#dc2626;">${urgentCnt}</div><div class="ops-pulse-lbl">Rush / SEC Jobs</div></div>
    </div>`;
}

$('it-tbody').addEventListener('click', (event) => {
  const row = event.target.closest('[data-it-row]');
  if (!row) return;
  if (event.target.closest('[data-it-save]')) {
    saveItTicket(row, { resolution_notes: row.querySelector('input').value.trim() });
    return;
  }
  if (event.target.closest('select,input') || window.getSelection()?.toString().trim()) return;
  const it = state.itTickets.find(t => t.it_ticket_id === row.dataset.itRow);
  if (!it) return;
  const dialog = $('it-detail-modal');
  dialog.dataset.ticketId = it.it_ticket_id;
  $('it-detail-message').textContent = '';
  populateItTechnicians();
  $('it-reassign-form').classList.toggle('hidden', !canManageIt());
  $('it-reassign').value = it.assignee_email || '';
  renderItDetail(it);
  showItDialog(dialog);
});

function renderItDetail(it) {
  $('it-detail-title').textContent = `${it.it_ticket_id} — ${it.title}`;
  $('it-detail-sub').textContent = `${it.category} · ${it.priority} · ${it.status}`;
  const intake = it.intake;
  const fields = [
    ['Requester', it.requester_email], ['Assigned to', it.assignee_email ? personName(it.assignee_email) : 'Unassigned'],
    ['Created', formatUtc(it.created_at)], ['Updated', formatUtc(it.updated_at)],
    ...(intake ? [['Location', intake.location], ['Device or asset tag', intake.asset || '—']] : []),
    ...(intake?.answers || []).map(answer => [answer.label, answer.value || '—']),
    ['Details', it.description], ['Resolution notes', it.resolution_notes || 'No notes recorded yet.'],
  ];
  $('it-detail-body').innerHTML = fields.map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`
  ).join('');
  const steps = intake?.steps || [];
  $('it-workflow').innerHTML = steps.length ? `
    <h3>IT workflow <span class="muted">${steps.filter(step => step.done).length} of ${steps.length} complete</span></h3>
    ${steps.map((step, i) => `<label>
      <input type="checkbox" data-it-step="${i}" ${step.done ? 'checked' : ''} ${canManageIt() ? '' : 'disabled'} />
      <span>${escapeHtml(step.label)}</span>
    </label>`).join('')}` : '';
}

async function updateItDetail(changes) {
  const dialog = $('it-detail-modal');
  if (!dialog.open || !canManageIt() || dialog.getAttribute('aria-busy') === 'true') return;
  const ticket = state.itTickets.find(it => it.it_ticket_id === dialog.dataset.ticketId);
  const message = $('it-detail-message');
  if (!ticket) {
    message.textContent = 'Ticket unavailable. Refresh the queue.';
    return;
  }
  const controls = dialog.querySelectorAll('input, button');
  controls.forEach(control => { control.disabled = true; });
  dialog.setAttribute('aria-busy', 'true');
  message.classList.remove('it-error');
  message.textContent = 'Saving…';
  try {
    const saved = await api('/api/it-tickets/' + encodeURIComponent(ticket.it_ticket_id), {
      method: 'PATCH', body: JSON.stringify(changes),
    });
    if (saved.intake) ticket.intake = saved.intake;
    if ('assignee_email' in changes) ticket.assignee_email = changes.assignee_email;
    ticket.updated_at = saved.updated_at;
    message.textContent = 'Saved.';
  } catch (error) {
    message.classList.add('it-error');
    message.textContent = 'Could not save changes. ' + error.message;
  } finally {
    controls.forEach(control => { control.disabled = false; });
    dialog.removeAttribute('aria-busy');
    renderItDetail(ticket);
    if ('step_index' in changes) {
      $('it-workflow').querySelectorAll('[data-it-step]')[changes.step_index]?.focus({ preventScroll: true });
    }
  }
}

$('it-workflow').addEventListener('change', event => {
  if (event.target.matches('[data-it-step]')) {
    updateItDetail({ step_index: Number(event.target.dataset.itStep), step_done: event.target.checked });
  }
});

$('it-reassign-form').addEventListener('submit', event => {
  event.preventDefault();
  updateItDetail({ assignee_email: $('it-reassign').value.trim() });
});

// Universal click-to-sort on Clients, SOWs, IT Help Desk, and Staff Directory tables
document.querySelectorAll('#tab-clients th, #tab-sows th, #tab-it th, #tab-directory th').forEach((th) => {
  th.style.cursor = 'pointer';
  th.title = 'Click to sort';
  th.addEventListener('click', () => {
    const table = th.closest('table');
    const tbody = table?.querySelector('tbody');
    if (!tbody) return;
    const idx = Array.from(th.parentElement.children).indexOf(th);
    const asc = th.dataset.sortDir !== 'asc';
    th.dataset.sortDir = asc ? 'asc' : 'desc';
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const sortValue = row => {
      const cell = row.children[idx];
      const editor = cell?.querySelector('[data-it-status], [data-it-notes]');
      return (editor?.value ?? cell?.textContent ?? '').trim().toLowerCase();
    };
    rows.sort((a, b) => {
      const av = sortValue(a);
      const bv = sortValue(b);
      return asc ? av.localeCompare(bv, undefined, { numeric: true }) : bv.localeCompare(av, undefined, { numeric: true });
    });
    rows.forEach((r) => tbody.appendChild(r));
  });
});

// Demo accounts use in-memory days. Staff records are versioned in Desk.
const timePreview = (() => {
  const root = $('tab-time');
  const days = new Map();
  const switches = [
    ['enabled','Time Entries','Show the employee timesheet and daily review.'],
    ['partial','Partial billing','Allow billing a portion of the worked time in 15-minute increments.'],
    ['units','Additional billing details','Allow a service, quantity and custom unit alongside hours.'],
    ['projectManager','Project Manager approval','A Project Manager can approve submitted hours or request corrections.'],
    ['accounting','Accounting handoff','Make approved days available to Accounting in Desk.']
  ];
  const config = Object.fromEntries(switches.map(([key])=>[key,true]));
  const approvalLabel = 'Project Manager approval';
  const bt = key => $('bt-'+key);
  const enabled = key => bt(key).checked;
  const value = key => bt(key).value.trim();
  const splitList = str => str.split(',').map(x=>x.trim()).filter(Boolean);
  // ---- Work description templates -------------------------------------------------------------
  // Management writes a sentence with {Field} blanks. Staff fill in the blanks, so every description
  // the client reads is worded the same way. These helpers match the server's, which writes the
  // final text on save.
  const tidy = text => {
    const join = s => s.split(/\s+/).filter(Boolean).join(' ');
    let s = join(text);
    for (;;) {
      const before = s;
      for (const empty of ['( )','()','[ ]','[]']) s = s.split(empty).join('');
      for (const p of [',','.',';',':',')']) s = s.split(' '+p).join(p);
      s = join(s);
      if (s === before) break;
    }
    return s.split(',.').join('.').replace(/[,;:\s]+$/,'').trimStart();
  };
  // Returns {text, error}. With lenient set, blank required answers are skipped so a preview can show progress.
  function renderTpl(t, answers, lenient=false) {
    let out = '', cur = null;
    for (const ch of t.pattern) {
      if (ch === '{') { cur = ''; continue; }
      if (ch !== '}') { if (cur === null) out += ch; else cur += ch; continue; }
      const name = (cur ?? '').trim().toLowerCase();
      cur = null;
      const f = t.fields.find(x => x.title.trim().toLowerCase() === name);
      if (!f) return {text:'',error:'This description template is invalid.'};
      const v = String(answers[f.title] ?? '').split(/\s+/).filter(Boolean).join(' ');
      if (!v) {
        if (f.mandatory && !lenient) return {text:'',error:'Complete all required description fields.'};
      } else if (v.length > 200 || /[{}]/.test(v)) {
        return {text:'',error:'Check the description answers.'};
      } else if (f.type === 'Choice' && !splitList(f.choices).includes(v)) {
        return {text:'',error:'Choose an available description option.'};
      } else if (f.type === 'Number' && !Number.isFinite(Number(v))) {
        return {text:'',error:'Enter a number where a number is asked for.'};
      }
      out += v;
    }
    const text = tidy(out);
    return text.length > 500 ? {text,error:'The work description is too long.'} : {text,error:''};
  }
  const blankBilling = () => ({enabled:false,services:[],units:[],quantityRequired:false,quantityMin:'',quantityMax:'',
    whole:false,minBillable:0,increment:15});
  const F = (title, type='Text', mandatory=false, choices='') => ({title,type,choices,mandatory});
  const starterTemplates = () => [
    ['Document review','Reviewed {Number of documents} {Document type} for {Purpose}. {Notes}',
      [F('Number of documents','Number',true),F('Document type','Choice',true,'Emails, Contracts, Financial records, Memoranda, Spreadsheets, Other documents'),
       F('Purpose','Choice',true,'responsiveness, privilege, issue coding, quality control'),F('Notes')]],
    ['Processing and loading','Processed and loaded {Data source} ({Volume}) into the review platform. {Notes}',
      [F('Data source','Text',true),F('Volume'),F('Notes')]],
    ['Quality control','Performed quality control on {Scope}, resolving {Issues resolved} issues. {Notes}',
      [F('Scope','Choice',true,'coding, privilege log, production set, redactions'),F('Issues resolved','Number',true),F('Notes')]],
    ['Production','Prepared production {Production name} ({Number of documents} documents) for {Recipient}. {Notes}',
      [F('Production name','Text',true),F('Number of documents','Number',true),F('Recipient','Text',true),F('Notes')]],
    ['Client communication','{Method} with {Contact} regarding {Topic}. {Notes}',
      [F('Method','Choice',true,'Call, Email, Meeting'),F('Contact','Text',true),F('Topic','Text',true),F('Notes')]]
  ].map(([name,pattern,fields]) => ({name,pattern,active:true,fields,billing:blankBilling()}));
  let tpls = starterTemplates(), requireTpl = false;
  const tplClean = t => {
    const list = a => a.map(x=>x.trim()).filter(Boolean);
    const b = t.billing;
    return {name:t.name.trim(),pattern:t.pattern.trim(),active:!!t.active,
      fields:t.fields.map(f=>({title:f.title.trim(),type:f.type,choices:f.type==='Choice'?f.choices.trim():'',mandatory:!!f.mandatory})),
      billing:{enabled:!!b.enabled,services:list(b.services),units:list(b.units),quantityRequired:!!b.quantityRequired,
        quantityMin:String(b.quantityMin??'').trim(),quantityMax:String(b.quantityMax??'').trim(),whole:!!b.whole,
        minBillable:Number(b.minBillable)||0,increment:Number(b.increment)||15}};
  };
  const tplTokens = p => {
    const out = []; let cur = null;
    for (const ch of p) {
      if (ch === '{') { if (cur !== null) return null; cur = ''; }
      else if (ch === '}') { if (cur === null) return null; out.push(cur); cur = null; }
      else if (cur !== null) cur += ch;
    }
    return cur === null ? out : null;
  };
  // The first problem with a template, in plain words, or an empty string.
  function tplError(t) {
    const name = t.name.trim(), lc = x => x.trim().toLowerCase(), q = '“'+name+'”: ';
    if (!name) return 'Give every template a name.';
    if (tpls.filter(x=>lc(x.name)===lc(name)).length > 1) return 'Give each template a different name.';
    if (!t.pattern.trim()) return q+'write the wording the client will read.';
    const used = tplTokens(t.pattern);
    if (!used) return q+'check the { } braces in the wording.';
    const titles = t.fields.map(f=>lc(f.title));
    if (titles.some(x=>!x)) return q+'name every field.';
    if (new Set(titles).size !== titles.length) return q+'give each field a different name.';
    if (t.fields.some(f=>/[{}]/.test(f.title))) return q+'field names cannot contain { }.';
    if (t.fields.some(f=>f.type==='Choice' && !splitList(f.choices).length)) return q+'enter choices for each choice field.';
    const unknown = used.find(u=>!titles.includes(lc(u)));
    if (unknown !== undefined) return q+'{'+unknown+'} is not one of its fields.';
    const unused = t.fields.find(f=>!used.some(u=>lc(u)===lc(f.title)));
    if (unused) return q+'put {'+unused.title.trim()+'} in the wording or remove the field.';
    const b = t.billing, dup = a => new Set(a.map(lc)).size !== a.length;
    if (b.enabled) {
      if (dup(b.services.filter(x=>x.trim())) || dup(b.units.filter(x=>x.trim()))) return q+'services and units must be different from each other.';
      const mn = Number(b.quantityMin), mx = Number(b.quantityMax);
      if (b.quantityMin !== '' && b.quantityMax !== '' && mn > mx) return q+'the minimum quantity is above the maximum.';
    }
    return '';
  }
  const templateIssue = () => tpls.map(tplError).find(Boolean) ||
    (requireTpl && !tpls.some(t=>t.active) ? 'Add an active template, or turn off required templates.' : '');
  for (const key of ['services','units']) {
    bt(key).value = Array.from($('mt-'+key).options,o=>o.value).join(', ');
  }
  function addRule(kind, saved) {
    const row = document.createElement('div');
    row.className = 'bt-grid bt-rule';
    row.innerHTML = (kind==='rates' ?
      '<label>Activity<input name="title" maxlength="60" required></label>'+
      '<label>Employee email<input name="email" type="email" placeholder="All employees"></label>'+
      '<label>Billing / hour<input name="billing" type="number" value="0" min="0" step="any" required></label>'+
      '<label>Cost / hour<input name="cost" type="number" value="0" min="0" step="any" required></label>' :
      '<label>Label<input name="title" maxlength="60" required></label>'+
      '<label>Type<select name="type"><option>Text</option><option>Number</option><option>Date</option><option>Choice</option></select></label>'+
      '<label>Choices<input name="choices" disabled></label>'+
      '<label><input type="checkbox" name="mandatory"> Required</label>')+
      '<label><input type="checkbox" name="active" checked> Enabled</label>'+
      '<button type="button" class="btn-secondary">Remove</button>';
    bt(kind).append(row);
    row.querySelector('button').onclick = () => { row.remove(); validateSetup(); };
    if (!saved) return row.querySelector('input').focus();
    for (const el of row.querySelectorAll('[name]')) {
      if (el.type==='checkbox') el.checked = saved[el.name];
      else el.value = saved[el.name];
    }
  }
  const rules = (kind,all=false) => Array.from(bt(kind).children,row=>Object.fromEntries(
    Array.from(row.querySelectorAll('input,select'),el=>[el.name,el.type==='checkbox'?el.checked:el.value.trim()])))
    .filter(r=>all || r.active);
  let native=false, revision=null, loading=0;
  function mode(live) {
    native=live;
    root.querySelector('.mt-preview').hidden=live;
    root.querySelector('.mt-shell > .mt-notice').textContent=live
      ? 'Save each entry, then submit the day for review. Submitted days are locked until returned.'
      : 'Demo only. Reloading clears these entries.';
    $('time-confirm').textContent=live?'Submit day':'Simulate submission';
    $('time-invoices').hidden=!(live && hasAbility('invoices'));
  }
  const controls = [...bt('admin').querySelectorAll('input[id]')].filter(el=>el.id!=='bt-tplrequired');
  const message = text => bt('message').textContent = text;
  function snapshot() {
    return {switches:{...config},defaults:Object.fromEntries(controls.map(el=>[
      el.id.slice(3),el.type==='checkbox'?el.checked:el.value.trim()])),
      rates:rules('rates',true),fields:rules('fields',true),templates:tpls.map(tplClean),requireTemplate:requireTpl};
  }
  const initial = snapshot();
  function applySettings(data) {
    Object.assign(config,data.switches);
    for (const el of controls) {
      const saved=data.defaults[el.id.slice(3)];
      if (el.type==='checkbox') el.checked=saved;
      else el.value=saved;
    }
    for (const kind of ['rates','fields']) {
      bt(kind).replaceChildren();
      data[kind].forEach(row=>addRule(kind,row));
    }
    tpls = (data.templates||[]).map(t=>({...t,fields:t.fields.map(f=>({...f})),billing:{...blankBilling(),...t.billing}}));
    requireTpl = !!data.requireTemplate;
    bt('tplrequired').checked = requireTpl;
    drawTemplates();
    validateSetup();
    document.querySelector('[data-wtab="time"]').classList.toggle('hidden', !config.enabled);
    settings();
  }
  async function loadSettings() {
    revision=null;
    bt('save').disabled=true;
    days.clear();
    try {
      const result=await api('/api/billing/settings',{cache:'no-store'});
      if (!Number.isInteger(result.revision)) throw new Error('Invalid settings response');
      mode(!result.demo);
      // Templates are only offered once an admin has saved them; demo accounts get the starter set.
      applySettings(result.settings || (result.demo ? initial : {...initial,templates:[]}));
      revision=result.revision;
      bt('import').disabled=!!result.demo;
      bt('save').disabled=!canProvisionStaff() || !!result.demo;
      if (result.demo) return message('Demo settings are session only.');
      message(revision?'Team settings loaded.':'Using Desk defaults.');
    } catch {
      mode(false);
      applySettings({...initial,switches:{...initial.switches,enabled:false}});
      message('Time Entries unavailable. Reload to retry.');
    }
  }
  bt('save').onclick=async ()=>{
    if (!canProvisionStaff() || revision===null) return;
    const error=validateSetup();
    if (error) return message(error);
    bt('save').disabled=true;
    const draft=snapshot();
    try {
      const result=await api('/api/billing/settings',{method:'PUT',body:JSON.stringify({revision,settings:draft})});
      revision=result.revision;
      message(JSON.stringify(snapshot())===JSON.stringify(draft)?'Team settings saved.':'Saved. New edits are still unsaved.');
    } catch(err) { message(err.message); }
    finally { bt('save').disabled=false; }
  };
  bt('import').onclick=async ()=>{
    if (!canProvisionStaff()) return;
    bt('import').disabled=true;
    message('Reading ERPNext project settings…');
    try {
      const flags=await api('/api/billing/erpnext',{cache:'no-store'});
      for (const key of ['user','employee','invoice']) bt(key).checked=flags[key];
      bt('admin').querySelector('details').open=true;
      message('Imported three project settings. Review and save to share.');
    } catch(err) { message(err.message); }
    finally { bt('import').disabled=false; }
  };
  $('billing-settings').addEventListener('input',()=>message('Unsaved changes'));
  bt('admin').addEventListener('click',event=>{
    if (event.target.closest('button')) message('Unsaved changes');
  });
  function validateSetup() {
    for (const row of bt('admin').querySelectorAll('.bt-rule')) {
      const active = row.querySelector('[name=active]').checked;
      for (const el of row.querySelectorAll('input:not([name=active]),select')) {
        el.disabled = !active || (el.name==='choices' && row.querySelector('select').value!=='Choice');
      }
    }
    const rates = rules('rates'), fields = rules('fields');
    const duplicates = keys=>new Set(keys.map(k=>k.toLowerCase())).size!==keys.length;
    const error = bt('admin').querySelector(':invalid') || [...rates,...fields].some(r=>!r.title) ?
      'Complete the highlighted settings or disable incomplete rows.' :
      duplicates(rates.map(r=>JSON.stringify([r.title,r.email]))) || duplicates(fields.map(r=>r.title)) ?
      'Use unique activity and email pairs, and unique custom field labels.' :
      fields.some(r=>r.type==='Choice' && !splitList(r.choices).length) ? 'Enter choices for each choice field.' :
      enabled('activity') && !availableRates().size ? 'Add an activity available to this employee.' : '';
    const issue = error || templateIssue();
    bt('error').textContent = issue;
    return issue;
  }
  bt('add-rate').onclick = ()=>addRule('rates');
  // ---- Template builder (Admin > Time & billing) ------------------------------------------------
  const tplHost = bt('templates');
  const eh = escapeHtml;
  const blankTemplate = () => ({name:'',pattern:'Reviewed {Item}.',active:true,fields:[F('Item','Text',true)],billing:blankBilling()});
  const minOptions = increment => [0,15,30,45,60,90,120].filter(m=>m===0 || m%increment===0);
  const listBlock = (kind,title,hint,items) => '<div class="bt-list"><h5>'+title+'</h5><small>'+hint+'</small>'+
    items.map((v,i)=>'<div class="bt-listrow"><input data-l="'+kind+'" data-i="'+i+'" maxlength="60" value="'+eh(v)+'" aria-label="'+title+' '+(i+1)+'">'+
      '<button type="button" class="x-close" data-act="list-up" data-kind="'+kind+'" data-i="'+i+'" aria-label="Move up"'+(i?'':' disabled')+'>↑</button>'+
      '<button type="button" class="x-close" data-act="list-down" data-kind="'+kind+'" data-i="'+i+'" aria-label="Move down"'+(i<items.length-1?'':' disabled')+'>↓</button>'+
      '<button type="button" class="x-close" data-act="list-del" data-kind="'+kind+'" data-i="'+i+'" aria-label="Remove">&times;</button></div>').join('')+
    '<button type="button" class="btn-secondary btn-sm" data-act="list-add" data-kind="'+kind+'">+ Add</button></div>';
  const fieldRow = (f,fi,last) => '<div class="bt-tplfield" data-fi="'+fi+'">'+
    '<label>Question<input data-f="title" maxlength="40" value="'+eh(f.title)+'"></label>'+
    '<label>Answer type<select data-f="type">'+['Text','Number','Choice'].map(x=>'<option'+(f.type===x?' selected':'')+'>'+x+'</option>').join('')+'</select></label>'+
    '<label>Choices<input data-f="choices" maxlength="400" placeholder="Separate with commas" value="'+eh(f.choices)+'"'+(f.type==='Choice'?'':' disabled')+'></label>'+
    '<label class="bt-check"><input type="checkbox" data-f="mandatory"'+(f.mandatory?' checked':'')+'> Required</label>'+
    '<span class="bt-rowbtns"><button type="button" class="x-close" data-act="field-up" aria-label="Move up"'+(fi?'':' disabled')+'>↑</button>'+
    '<button type="button" class="x-close" data-act="field-down" aria-label="Move down"'+(last?' disabled':'')+'>↓</button>'+
    '<button type="button" class="x-close" data-act="field-del" aria-label="Remove field">&times;</button></span></div>';
  function templateHtml(t,ti) {
    const b = t.billing;
    return '<details class="bt-tpl" data-ti="'+ti+'" open><summary></summary><div class="bt-tpl-body">'+
      '<div class="bt-grid"><label>Template name<input data-t="name" maxlength="60" value="'+eh(t.name)+'"></label>'+
      '<label class="bt-check"><input type="checkbox" data-t="active"'+(t.active?' checked':'')+'> Available to staff</label>'+
      '<button type="button" class="btn-secondary" data-act="remove-template">Remove template</button></div>'+
      '<label class="bt-wide">Wording the client reads<textarea data-t="pattern" rows="2" maxlength="400">'+eh(t.pattern)+'</textarea></label>'+
      '<div class="bt-chips" data-chips></div>'+
      '<h4>Questions staff answer</h4>'+t.fields.map((f,fi)=>fieldRow(f,fi,fi===t.fields.length-1)).join('')+
      '<button type="button" class="btn-secondary btn-sm" data-act="add-field"'+(t.fields.length>=10?' disabled':'')+'>+ Add question</button>'+
      '<details class="bt-billing"'+(b.enabled?' open':'')+'><summary>Additional billing details</summary>'+
      '<label class="bt-check"><input type="checkbox" data-b="enabled"'+(b.enabled?' checked':'')+'> Use these billing rules when staff pick this template</label>'+
      '<div class="bt-billing-body"'+(b.enabled?'':' hidden')+'>'+
      '<div class="bt-two">'+listBlock('services','Services','The choices for the Service box. Leave empty to allow any.',b.services)+
      listBlock('units','Units','The choices for the Unit box, such as GB or documents.',b.units)+'</div>'+
      '<div class="bt-grid"><label class="bt-check"><input type="checkbox" data-b="quantityRequired"'+(b.quantityRequired?' checked':'')+'> Require a service, quantity and unit</label>'+
      '<label>Minimum quantity<input type="number" min="0" step="any" data-b="quantityMin" value="'+eh(b.quantityMin)+'"></label>'+
      '<label>Maximum quantity<input type="number" min="0" step="any" data-b="quantityMax" value="'+eh(b.quantityMax)+'"></label>'+
      '<label class="bt-check"><input type="checkbox" data-b="whole"'+(b.whole?' checked':'')+'> Whole numbers only</label>'+
      '<label>Billing increment<select data-b="increment">'+[[15,'15 minutes'],[30,'30 minutes'],[60,'1 hour']].map(([v,l])=>'<option value="'+v+'"'+(b.increment===v?' selected':'')+'>'+l+'</option>').join('')+'</select></label>'+
      '<label>Smallest billable time<select data-b="minBillable">'+minOptions(b.increment).map(m=>'<option value="'+m+'"'+(b.minBillable===m?' selected':'')+'>'+(m?m+' minutes':'No minimum')+'</option>').join('')+'</select></label></div>'+
      '<small>Time is billed in whole increments, and anything under the smallest billable time is not billed.</small></div></details>'+
      '<div class="bt-preview"><strong>What the client reads</strong><p data-preview></p><p class="bt-warn" data-warn role="alert"></p></div></div></details>';
  }
  // Refreshes the parts of a card that depend on what was typed, without rebuilding its inputs.
  function refreshCard(card,t) {
    const issue = tplError(t);
    card.querySelector('summary').innerHTML = '<span class="bt-tplname">'+eh(t.name.trim()||'Untitled template')+'</span><small>'+t.fields.length+
      ' question'+(t.fields.length===1?'':'s')+'</small>'+(t.active?'':'<em>Not available</em>')+(issue?'<em class="bt-bad">Needs attention</em>':'');
    const sample = Object.fromEntries(t.fields.map(f=>[f.title,f.type==='Number'?'25':f.type==='Choice'?(splitList(f.choices)[0]||''):'['+f.title.trim()+']']));
    const used = tplTokens(t.pattern) ? renderTpl(tplClean(t),sample,true) : {text:'',error:''};
    card.querySelector('[data-preview]').textContent = used.text || 'Write the wording above to see it here.';
    card.querySelector('[data-warn]').textContent = issue;
    card.querySelector('[data-chips]').innerHTML = t.fields.some(f=>f.title.trim()) ? '<span>Add a question’s answer to the wording:</span>'+
      t.fields.filter(f=>f.title.trim()).map(f=>'<button type="button" class="bt-chip" data-act="insert" data-title="'+eh(f.title.trim())+'">'+eh(f.title.trim())+'</button>').join('') : '';
  }
  function drawTemplates(focus) {
    const open = [...tplHost.querySelectorAll('details')].map(d=>d.open);
    tplHost.innerHTML = tpls.map(templateHtml).join('');
    [...tplHost.querySelectorAll('details')].forEach((d,i)=>{ if (open[i]!==undefined) d.open=open[i]; });
    tplHost.querySelectorAll('.bt-tpl').forEach(card=>refreshCard(card,tpls[Number(card.dataset.ti)]));
    bt('starters').hidden = tpls.length>0;
    tplHost.querySelector('[data-ti="'+focus+'"] [data-t=name]')?.focus();
  }
  const cardOf = el => el.closest('[data-ti]');
  const tplOf = el => tpls[Number(cardOf(el)?.dataset.ti)];
  tplHost.addEventListener('input',event=>{
    const el=event.target, t=tplOf(el), card=cardOf(el);
    if (!t) return;
    const val = el.type==='checkbox' ? el.checked : el.value;
    if (el.dataset.t) t[el.dataset.t] = val;
    else if (el.dataset.f) {
      const f = t.fields[Number(el.closest('[data-fi]').dataset.fi)];
      if (el.dataset.f==='title') {
        // Renaming a question keeps its blank in the wording.
        const was = f._tok ?? f.title;
        f.title = val;
        if (val.trim() && was.trim() && was!==val) {
          t.pattern = t.pattern.split('{'+was+'}').join('{'+val+'}');
          card.querySelector('[data-t=pattern]').value = t.pattern;
        }
        if (val.trim()) f._tok = val;
      } else f[el.dataset.f] = val;
    }
    else if (el.dataset.b) {
      t.billing[el.dataset.b] = el.dataset.b==='increment'||el.dataset.b==='minBillable' ? Number(val) : val;
    }
    else if (el.dataset.l) t.billing[el.dataset.l][Number(el.dataset.i)] = val;
    refreshCard(card,t);
  });
  tplHost.addEventListener('change',event=>{
    const el=event.target, t=tplOf(el);
    if (!t) return;
    if (el.dataset.f==='type') { t.fields[Number(el.closest('[data-fi]').dataset.fi)].type=el.value; drawTemplates(); }
    if (el.dataset.b==='increment') { if (t.billing.minBillable % t.billing.increment) t.billing.minBillable=0; drawTemplates(); }
    if (el.dataset.b==='enabled') { cardOf(el).querySelector('.bt-billing-body').hidden=!el.checked; }
    validateSetup();
  });
  tplHost.addEventListener('click',event=>{
    const btn=event.target.closest('button[data-act]');
    if (!btn) return;
    const t=tplOf(btn), ti=Number(cardOf(btn)?.dataset.ti), act=btn.dataset.act;
    const move=(arr,i,by)=>{ const j=i+by; if (j>=0 && j<arr.length) [arr[i],arr[j]]=[arr[j],arr[i]]; };
    const fi=Number(btn.closest('[data-fi]')?.dataset.fi), i=Number(btn.dataset.i), list=t?.billing[btn.dataset.kind];
    if (act==='remove-template') tpls.splice(ti,1);
    else if (act==='add-field') t.fields.push(F('','Text',false));
    else if (act==='field-up') move(t.fields,fi,-1);
    else if (act==='field-down') move(t.fields,fi,1);
    else if (act==='field-del') t.fields.splice(fi,1);
    else if (act==='list-add') list.push('');
    else if (act==='list-up') move(list,i,-1);
    else if (act==='list-down') move(list,i,1);
    else if (act==='list-del') list.splice(i,1);
    else if (act==='insert') {
      const box=cardOf(btn).querySelector('[data-t=pattern]'), at=box.selectionEnd ?? box.value.length;
      box.value = box.value.slice(0,at)+'{'+btn.dataset.title+'}'+box.value.slice(at);
      t.pattern = box.value;
      refreshCard(cardOf(btn),t);
      box.focus(); box.selectionStart = box.selectionEnd = at+btn.dataset.title.length+2;
      validateSetup();
      return;
    }
    drawTemplates();
    validateSetup();
  });
  bt('add-template').onclick = () => { tpls.push(blankTemplate()); drawTemplates(tpls.length-1); validateSetup(); };
  bt('starters').onclick = () => { tpls.push(...starterTemplates()); drawTemplates(); validateSetup(); };
  bt('tplrequired').onchange = event => { requireTpl = event.target.checked; validateSetup(); };

  bt('add-field').onclick = ()=>addRule('fields');
  bt('admin').oninput = validateSetup;
  function availableRates() {
    const rates = rules('rates').filter(r=>!r.email || r.email.toLowerCase()===state.user.email.toLowerCase());
    return new Map(rates.sort((a,b)=>Number(!!a.email)-Number(!!b.email)).map(r=>[r.title,r]));
  }
  function entryFields(entry) {
    const box = $('time-fields');
    box.replaceChildren();
    const rates = availableRates();
    const fields = rules('fields').map(f=>({...f,key:'custom:'+f.title,options:splitList(f.choices)}));
    if (rates.size) fields.unshift({key:'activity',title:'Activity type',type:'Choice',options:[...rates.keys()],mandatory:enabled('activity')});
    if (enabled('expected')) fields.push({key:'expected',title:'Expected hours',type:'Number'});
    if (enabled('completed')) fields.push({key:'completed',title:'Task completed',type:'Choice',options:['Yes','No']});
    if (enabled('note')) fields.push({key:'note',title:'Timesheet note',type:'Text'});
    box.hidden = !fields.length;
    for (const f of fields) {
      const label = document.createElement('label');
      label.textContent = f.title+(f.mandatory?' *':'');
      const el = document.createElement(f.type==='Choice'?'select':'input');
      if (f.type==='Choice') {
        el.add(new Option('Select…',''));
        for (const option of f.options) el.add(new Option(option,option));
      } else {
        el.type = f.type.toLowerCase();
        el.step = 'any';
        if (f.key==='expected') el.min = '0';
        el.maxLength = 300;
      }
      el.required = !!f.mandatory;
      el.dataset.key = f.key;
      el.dataset.title = f.title;
      el.value = entry?.fields?.[f.key]?.value || '';
      label.append(el);
      box.append(label);
    }
    for (const key of ['services','units']) $('mt-'+key).replaceChildren(...splitList(value(key)).map(x=>new Option(x,x)));
    $('time-description').required = enabled('description');
    $('time-description-label').textContent = 'Work description'+(enabled('description')?' *':'');
  }
  function billingSnapshot(previous) {
    const fields = {...previous?.fields};
    for (const el of $('time-fields').querySelectorAll('[data-key]')) {
      fields[el.dataset.key] = {title:el.dataset.title,value:el.value.trim()};
    }
    const rate = availableRates().get(fields.activity?.value) ||
      (fields.activity?.value === previous?.fields.activity?.value ? previous?.rate : undefined);
    return {fields,rate,company:value('company'),department:value('department'),
      currency:value('currency').toUpperCase(),base:value('base').toUpperCase(),exchange:Number(value('rate'))};
  }
  function detailsLine(e,team=false) {
    const parts = [e.company,e.department,...Object.values(e.fields).filter(f=>f.value).map(f=>f.title+' · '+f.value)];
    if (team && canProvisionStaff() && e.rate) {
      const amount = e.billable*Number(e.rate.billing)/60;
      parts.push('Bill '+e.currency+' '+amount.toFixed(2)+(e.base!==e.currency?' ('+e.base+' '+(amount*e.exchange).toFixed(2)+')':''),
        'Cost '+e.base+' '+(e.minutes*Number(e.rate.cost)/60).toFixed(2));
    }
    return parts.some(Boolean) ? '<small>'+h(parts.filter(Boolean).join(' · '))+'</small>' : '';
  }
  function settings() {
    const admin = canProvisionStaff();
    $('billing-settings').classList.toggle('hidden', !admin);
    if (!admin) return;
    $('billing-switches').innerHTML = switches.map(([key,title,help]) =>
      '<label><span><strong>'+title+'</strong><small>'+help+'</small></span>'+
      '<input type="checkbox" role="switch" data-setting="'+key+'" '+(config[key]?'checked ':'')+
      (key!=='enabled' && !config.enabled?'disabled':'')+'></label>').join('');
    $('billing-route').textContent = config.enabled ? ['Employee submits',...(config.projectManager ? [approvalLabel] : []),
      config.accounting?'Ready for Accounting':'Review complete'].join(' → ') : 'Time Entries hidden';
  }
  $('billing-switches').onchange = event => {
    const key = event.target.dataset.setting;
    if (!canProvisionStaff() || !Object.hasOwn(config,key)) return;
    config[key] = event.target.checked;
    document.querySelector('[data-wtab="time"]').classList.toggle('hidden', !config.enabled);
    settings();
    $('billing-switches').querySelector('[data-setting="'+key+'"]').focus({preventScroll:true});
  };
  const status = d => !d.submitted ? (d.returned ? 'Changes requested' : 'Draft') :
    d.pending ? 'Pending · '+approvalLabel :
    d.accounting ? 'Ready for Accounting' : 'Review complete';
  const canReview = () => hasAbility('time_review');
  function mayAct(d) {
    // Only an admin can simulate both sides of their own submission.
    return d.submitted && d.pending && canReview() && ((!native && canProvisionStaff()) || d.email.toLowerCase() !== state.user.email.toLowerCase());
  }
  const pad = n => String(n).padStart(2, '0');
  const dateKey = d => [d.getFullYear(), pad(d.getMonth()+1), pad(d.getDate())].join('-');
  const clock = m => (Math.floor(m/60)%12 || 12) + ':' + pad(m%60) +
    (m%1440 < 720 ? ' AM' : ' PM') + (m === 1440 ? ' (next day)' : '');
  const startSelect = $('time-start');
  const endSelect = $('time-end');
  for (let m = 0; m < 1440; m += 15) startSelect.add(new Option(clock(m), m));
  // Until the person picks an end time themselves, the end follows the start by 15 minutes.
  let endTouched = false;
  const nudgeButtons = [...document.querySelectorAll('[data-nudge]')];
  function setEndOptions(previous) {
    endSelect.options.length = 1;
    endSelect.disabled = startSelect.value === '';
    nudgeButtons.forEach(b => b.disabled = endSelect.disabled);
    if (endSelect.disabled) return;
    const start = Number(startSelect.value);
    for (let m = start + 15; m <= 1440; m += 15) endSelect.add(new Option(clock(m), m));
    if (previous > start) endSelect.value = previous;
  }
  const duration = m => m >= 60 ? Math.floor(m/60)+'h'+(m%60 ? ' '+m%60+'m' : '') : m+'m';
  const sum = entries => entries.reduce((n,e) => n + e.minutes, 0);
  const billed = entries => entries.reduce((n,e) => n + e.billable, 0);
  const serviceLine = e => e.service
    ? '<small class="mt-service">'+escapeHtml(e.service)+' · '+escapeHtml(e.quantity)+' '+escapeHtml(e.unit)+'</small>' : '';
  const billSelect = $('time-billable');
  function updateBalance() {
    const worked = Number(billSelect.dataset.worked);
    $('time-balance').textContent = worked ? duration(worked - Number(billSelect.value)) : '—';
  }
  billSelect.onchange = () => {
    editing.partial = billSelect.value === billSelect.dataset.worked ? null : Number(billSelect.value);
    updateBalance();
  };
  const label = t => '#' + formatJobId(t.ticket_id) + ' · ' + t.title;
  const context = t => [t.client_name || state.matters.find(m=>m.matter_code===t.matter_code)?.client,
    t.matter_code && 'Matter #'+t.matter_code, t.billing_code].filter(Boolean).join(' · ');
  const h = escapeHtml;
  let date = dateKey(new Date()), day, editing;
  const range = e => clock(e.start) + ' – ' + clock(e.end);
  const sorted = entries => entries.slice().sort((a,b) => a.start-b.start);
  // ---- Work description templates in the time entry window ----------------------------------------
  let activeTpl = null, tplAnswers = {}, billRules = null;
  const activeTemplates = () => tpls.filter(t=>t.active);
  function setupTemplate(entry) {
    const list = activeTemplates(), sel = $('time-template');
    $('time-tpl').hidden = !list.length;
    sel.replaceChildren(new Option(requireTpl ? 'Choose a template…' : 'Write my own',''));
    list.forEach(t=>sel.add(new Option(t.name,t.name)));
    sel.required = requireTpl && list.length>0;
    const pick = entry?.template && list.some(t=>t.name===entry.template) ? entry.template : '';
    sel.value = pick;
    tplAnswers = pick ? {...entry.answers} : {};
    applyTemplate();
  }
  function applyTemplate() {
    activeTpl = activeTemplates().find(t=>t.name===$('time-template').value) || null;
    const box = $('time-tpl-fields'), area = $('time-description');
    box.replaceChildren();
    box.hidden = !activeTpl;
    area.readOnly = !!activeTpl;
    area.classList.toggle('from-template',!!activeTpl);
    area.placeholder = activeTpl ? 'Answer the questions above and the description appears here.' : '';
    for (const f of activeTpl?.fields || []) {
      const label = document.createElement('label'), choice = f.type==='Choice';
      label.textContent = f.title+(f.mandatory?' *':'');
      const el = document.createElement(choice?'select':'input');
      if (choice) {
        el.add(new Option('Select…',''));
        splitList(f.choices).forEach(x=>el.add(new Option(x,x)));
      } else {
        el.type = f.type==='Number' ? 'number' : 'text';
        el.step = 'any';
        el.maxLength = 200;
      }
      el.dataset.ans = f.title;
      el.required = !!f.mandatory;
      el.value = tplAnswers[f.title] ?? '';
      label.append(el);
      box.append(label);
    }
    if (activeTpl) refreshTemplateText();
    applyBillingRules();
  }
  const refreshTemplateText = () => { $('time-description').value = renderTpl(activeTpl,tplAnswers,true).text; };
  $('time-template').onchange = applyTemplate;
  $('time-tpl-fields').oninput = event => {
    const key = event.target.dataset.ans;
    if (key === undefined) return;
    tplAnswers[key] = event.target.value;
    refreshTemplateText();
  };
  // A template can carry its own billing rules: allowed services and units, quantity limits and the billable block size.
  function applyBillingRules() {
    billRules = activeTpl?.billing?.enabled ? activeTpl.billing : null;
    const services = billRules?.services.length ? billRules.services : splitList(value('services'));
    const units = billRules?.units.length ? billRules.units : splitList(value('units'));
    $('mt-services').replaceChildren(...services.map(x=>new Option(x,x)));
    $('mt-units').replaceChildren(...units.map(x=>new Option(x,x)));
    const qty = $('time-quantity');
    qty.min = billRules?.quantityMin || '0';
    qty.max = billRules?.quantityMax || '';
    qty.step = billRules?.whole ? '1' : 'any';
    $('time-custom').querySelectorAll('input').forEach(input=>input.disabled=!(config.units || billRules));
    $('time-custom').hidden = !(config.units || billRules || $('time-service').value);
    if (billRules?.quantityRequired) $('time-custom').open = true;
    const hint = $('time-rule-hint');
    hint.hidden = !billRules;
    hint.textContent = billRules ? 'Billed in '+billRules.increment+'-minute blocks'+
      (billRules.minBillable ? ', and under '+billRules.minBillable+' minutes is not billed' : '')+'.' : '';
    delete billSelect.dataset.worked;
    readRange();
  }
  function billingRuleError(service,quantity,unit) {
    const b = billRules, listed = (v,list) => !v || !list.length || list.includes(v);
    if (!listed(service,b.services) || !listed(unit,b.units)) return 'Choose a service and unit from the lists.';
    if (b.quantityRequired && (!service || !unit || !quantity)) return 'This template needs a service, quantity and unit.';
    if (quantity) {
      const q = Number(quantity);
      if ((b.quantityMin!=='' && q<Number(b.quantityMin)) || (b.quantityMax!=='' && q>Number(b.quantityMax)) || (b.whole && !Number.isInteger(q)))
        return 'Check the quantity against this template’s limits.';
    }
    return '';
  }
  function readRange() {
    const start = Number.parseInt(startSelect.value, 10);
    const end = Number.parseInt(endSelect.value, 10);
    const minutes = end-start;
    const complete = Number.isFinite(minutes);
    const error = !complete ? 'Enter both times.' : minutes <= 0 ? 'End time must be later than start time.' :
      !(enabled('user') && enabled('employee')) && day.entries.some((e,i) => i !== editing.index && start < e.end && end > e.start)
        ? 'This overlaps another entry. Adjust the start or end time.' : '';
    const worked = minutes > 0 ? minutes : 0;
    $('time-duration').textContent = worked ? duration(worked) : '—';
    // A plain running total next to the buttons, in decimal hours: 90 minutes reads "1.5 hr".
    $('time-entry-total').textContent = worked ? 'Total: ' + +(worked/60).toFixed(2) + ' hr' : '';
    if (billSelect.dataset.worked !== String(worked)) {
      billSelect.dataset.worked = worked;
      billSelect.disabled = !worked;
      billSelect.replaceChildren();
      // With template billing rules, only whole increments at or above the minimum can be billed.
      const billable = m => !billRules || m===0 || (m%billRules.increment===0 && m>=billRules.minBillable);
      for (let m=worked; m>=0; m-=15) {
        if ((config.partial || m===0 || m===worked || m===editing.partial) && billable(m)) billSelect.add(new Option(duration(m),m));
      }
      if (worked && editing.partial != null) billSelect.value = Math.min(worked, editing.partial);
      if (billSelect.selectedIndex < 0) billSelect.selectedIndex = 0;
    }
    updateBalance();
    $('time-error').textContent = complete ? error : '';
    return {start,end,minutes,error};
  }
  startSelect.onchange = () => {
    const start = Number(startSelect.value);
    setEndOptions(endTouched ? endSelect.value : '');
    if (startSelect.value !== '' && endSelect.value === '') endSelect.value = start + 15;
    readRange();
  };
  endSelect.onchange = () => { endTouched = true; readRange(); };
  // +15 / +30 / +1 hr / -15 move the end time without opening the list. The end never goes before start + 15 or past midnight.
  nudgeButtons.forEach(button => button.onclick = () => {
    if (startSelect.value === '') return;
    const start = Number(startSelect.value);
    const current = Number(endSelect.value) || start + 15;
    endSelect.value = Math.min(1440, Math.max(start + 15, current + Number(button.dataset.nudge)));
    endTouched = true;
    readRange();
  });
  function options() {
    const query = $('time-search').value.trim().toLowerCase();
    const email = day.email;
    const onDate = stamp => stamp && dateKey(new Date(stamp)) === date;
    const active = new Set((state.opsReport?.recent_activity || [])
      .filter(a => a.actor_email === email && onDate(a.created_at)).map(a => a.ticket_id));
    const groups = [[],[]];
    for (const t of state.tickets) {
      const worked = active.has(t.ticket_id) || (t.requester_email === email && onDate(t.created_at)) ||
        ['phase_intake','phase_cpuboss','phase_execution','phase_qa','phase_coord','approved']
          .some(k => t[k+'_by'] === email && onDate(t[k+'_at']));
      if (query ? !(label(t)+' '+context(t)+' '+t.ticket_id).toLowerCase().includes(query)
          : !worked && (t.assignee_email !== email || t.status === 'Closed')) continue;
      groups[worked || query ? 0 : 1].push(t);
    }
    $('time-options').innerHTML = groups.map((tickets,i) => tickets.length ?
      '<h3>'+ (query ? 'Results' : i ? 'Assigned and open' : 'Activity on this day') +' · '+tickets.length+'</h3>'+
      tickets.map(t => '<button class="mt-ticket" data-time-ticket="'+h(t.ticket_id)+'" '+(day.submitted?'disabled':'')+'>'+
        '<span><strong>'+h(label(t))+'</strong><small>'+h(context(t))+'</small></span><b aria-hidden="true">+</b></button>').join('') : '').join('') ||
      '<p>No matches. Search by ticket number, client or title.</p>';
  }
  function draw() {
    if (!config.enabled) return switchTab('requests');
    const email = state.user.email;
    const key = JSON.stringify([email,date]);
    if (!days.has(key)) days.set(key,{email,name:state.user.display_name,date,entries:[],submitted:false,history:[],pending:false});
    day = days.get(key);
    const entries = day.entries;
    $('time-date').value = date;
    $('time-team').hidden = !canReview();
    $('time-review').disabled = !entries.length;
    $('time-review').textContent = day.submitted ? 'View day' : 'Review day';
    $('time-message').textContent = day.submitted ? (native?'Submitted · ':'Submitted in preview only · ')+status(day) :
      day.returned ? 'Changes requested · '+day.returned : native && day.revision ? 'Draft saved' : '';
    $('time-total').textContent = duration(sum(entries));
    $('time-billed').textContent = duration(billed(entries));
    $('time-other').textContent = duration(sum(entries)-billed(entries));
    $('time-count').textContent = entries.length + (entries.length===1?' entry':' entries');
    options();
    $('time-list').innerHTML = dayStrip(entries)+(sorted(entries).map(e => {
      const full = e.billable === e.minutes, none = e.billable === 0;
      const tone = none ? 'none' : full ? 'full' : 'part';
      return '<button class="mt-entry is-'+tone+'" data-time-edit="'+entries.indexOf(e)+'" '+(day.submitted?'disabled':'')+'>'+
      '<span class="mt-time"><span class="mt-when">'+range(e)+'</span><small>'+duration(e.minutes)+' · '+(e.minutes/60).toFixed(2).replace(/\.?0+$/,'')+' hr</small></span>'+
      '<span class="mt-work"><strong>'+h(label(e.ticket))+'</strong><small>'+h(context(e.ticket))+'</small>'+
      (e.description ? '<span class="mt-desc">'+h(e.description)+'</span>' : '')+serviceLine(e)+detailsLine(e)+'</span>'+
      '<span class="mt-length"><span class="mt-pill">'+(none ? 'Non-billable' : full ? 'Billable' : 'Part billable')+'</span><b>'+duration(e.billable)+'</b><small>billable</small></span></button>';
    }).join('') || '<p class="mt-empty"><b>No entries yet</b>Select a ticket on the left to add your first time range.</p>');
  }
  // A thin strip of the working day with each entry laid out where it happened.
  function dayStrip(entries) {
    if (!entries.length) return '';
    const from = Math.min(480, Math.floor(Math.min(...entries.map(e=>e.start))/60)*60);
    const to = Math.max(1080, Math.ceil(Math.max(...entries.map(e=>e.end))/60)*60);
    const span = to - from, pct = m => ((m-from)/span*100).toFixed(2);
    const hours = []; for (let m=from; m<=to; m+=Math.max(60,Math.ceil(span/60/6)*60)) hours.push(m);
    return '<div class="mt-strip" aria-hidden="true"><div class="mt-track">'+
      sorted(entries).map(e=>'<i class="'+(e.billable===0?'none':e.billable===e.minutes?'full':'part')+'" style="left:'+pct(e.start)+'%;width:'+Math.max(.8,(e.end-e.start)/span*100).toFixed(2)+'%"></i>').join('')+
      '</div><div class="mt-hours">'+hours.map(m=>'<span style="left:'+pct(m)+'%">'+clock(m).replace(':00','').replace(' ','').toLowerCase()+'</span>').join('')+'</div></div>';
  }
  function edit(ticket,index=-1) {
    if (day.submitted || !ticket) return;
    const entry = day.entries[index];
    entryFields(entry);
    editing = {ticket,index,partial:entry ? (entry.billable !== entry.minutes ? entry.billable : null) : (enabled('bill') ? null : 0)};
    delete billSelect.dataset.worked;
    $('time-heading').textContent = label(ticket);
    $('time-context').textContent = context(ticket);
    // A new entry picks up where the day's last one ended, so the day stays continuous.
    const resume = entry ? 0 : day.entries.reduce((n, e) => Math.max(n, e.end), 0);
    startSelect.value = entry ? entry.start : (resume && resume < 1440 ? resume : '');
    endTouched = Boolean(entry);
    setEndOptions(entry?.end);
    if (!entry && startSelect.value !== '') endSelect.value = Number(startSelect.value) + 15;
    readRange();
    $('time-description').value = entry?.description || '';
    setupTemplate(entry);
    $('time-service').value = entry?.service || '';
    $('time-quantity').value = entry?.quantity || '';
    $('time-unit').value = entry?.unit || '';
    $('time-custom').hidden = !config.units && !entry?.service;
    $('time-custom').open = Boolean(entry?.service);
    $('time-custom').querySelectorAll('input').forEach(input=>input.disabled=!config.units);
    $('time-remove').hidden = !entry;
    $('time-error').textContent = '';
    $('time-editor').showModal();
    startSelect.focus();
  }
  $('time-form').onsubmit = async event => {
    event.preventDefault();
    const {ticket,index} = editing;
    const {start,end,minutes,error} = readRange();
    if (error) { $('time-error').textContent = error; return; }
    const service = $('time-service').value.trim();
    const quantity = $('time-quantity').value;
    const unit = $('time-unit').value.trim();
    if ((service || quantity || unit) && (!service || !(Number(quantity)>0) || !unit)) {
      $('time-custom').open = true;
      $('time-error').textContent = 'Enter a service, positive quantity and unit, or clear all three.';
      return;
    }
    if (validateSetup()) {
      $('time-error').textContent = 'Check Admin → Time & billing settings. '+bt('error').textContent;
      return;
    }
    let description = $('time-description').value.trim();
    if (activeTpl) {
      const made = renderTpl(activeTpl,tplAnswers);
      if (made.error) { $('time-error').textContent = made.error; return; }
      description = made.text;
    } else if (requireTpl && activeTemplates().length) {
      $('time-error').textContent = 'Choose a work description template.';
      return;
    }
    const ruleError = billRules ? billingRuleError(service,quantity,unit) : '';
    if (ruleError) { $('time-custom').open = true; $('time-error').textContent = ruleError; return; }
    if (enabled('description') && !description) {
      $('time-error').textContent = 'Enter a work description.';
      return;
    }
    const answers = activeTpl ? Object.fromEntries(activeTpl.fields.map(f=>[f.title,String(tplAnswers[f.title]??'').trim()]).filter(([,v])=>v)) : {};
    const entry = {...billingSnapshot(day.entries[index]),ticket,start,end,minutes,billable:Number(billSelect.value),service,quantity,unit,
      description,template:activeTpl?.name||'',answers};
    const entries=day.entries.slice();
    if (index < 0) entries.push(entry); else entries[index]=entry;
    if (native && !await persist('save',day,{entries},$('time-error'))) return;
    if (!native) day.entries=entries;
    $('time-editor').close();
    draw();
  };
  $('time-remove').onclick = async () => {
    if (native) {
      const entries=day.entries.filter((_,i)=>i!==editing.index);
      if (!await persist('save',day,{entries},$('time-error'))) return;
    } else day.entries.splice(editing.index,1);
    $('time-editor').close();
    draw();
  };
  root.addEventListener('click',event => {
    const btn = event.target.closest('button');
    if (!btn) return;
    const data = btn.dataset;
    if ('dismiss' in data) btn.closest('dialog').close();
    if ('timeTicket' in data) edit(state.tickets.find(t => t.ticket_id === data.timeTicket));
    if ('timeEdit' in data) edit(day.entries[data.timeEdit].ticket,Number(data.timeEdit));
    if ('day' in data) {
      const d = new Date(date+'T12:00:00');
      d.setDate(d.getDate()+Number(data.day));
      date = dateKey(data.day==='0' ? new Date() : d);
      refreshDay();
    }
  });
  $('time-date').onchange = e => { if (e.target.value) date=e.target.value; refreshDay(); };
  $('time-search').oninput = options;
  function review(team,shared) {
    if (team && !canReview()) return;
    const rows = shared || (team ? [...days.values()].filter(d=>d.submitted)
      .sort((a,b)=>b.date.localeCompare(a.date)) : [day]);
    $('time-recap-title').textContent = team ? 'Team review' : 'Review day';
    $('time-confirm').hidden = team || day.submitted;
    $('time-recap').querySelector('.mt-notice').textContent = native ?
      (team?'Submitted days for '+date.slice(0,7)+' · Change the work date to review another month.':'Review hours and billing details before submission.') : team
      ? 'Session preview only. Admins can simulate Project Manager approval.'
      : 'Preview only · Nothing will be sent to Accounting.';
    $('time-rows').innerHTML = rows.map(d =>
      '<section class="mt-day"><div class="mt-row"><h3>'+h(d.name || d.email)+' · '+h(d.date)+'</h3>'+
      '<span class="mt-state">'+h(status(d))+'</span></div>'+
      (team ? '<small>'+h(d.reference)+(d.invoice && !d.pending && d.accounting && billed(d.entries)>0?' · Included in invoice workflow':'')+'</small>' : '')+
      sorted(d.entries).map(e =>
        '<div class="mt-review-row"><div><strong>'+h(label(e.ticket))+'</strong><small>'+h(context(e.ticket))+'</small>'+
        (e.description?'<p>'+h(e.description)+'</p>':'')+serviceLine(e)+detailsLine(e,team)+'</div><div>'+range(e)+
        '<small>'+duration(e.minutes)+' worked · '+duration(e.billable)+' billable</small></div></div>').join('')+
      '<p><b>'+duration(sum(d.entries))+' worked · '+duration(billed(d.entries))+' billable · '+duration(sum(d.entries)-billed(d.entries))+' non-billable</b></p>'+
      (d.history.length ? '<div class="mt-history">'+d.history.map(h).join('<br>')+'</div>' : '')+
      (team && mayAct(d) ? '<form class="mt-decision" data-review-index="'+rows.indexOf(d)+'">'+
        '<label>Reviewer note<input name="reason" placeholder="Required when returning a day" maxlength="300"></label>'+
        '<div class="mt-row"><button class="btn-secondary" value="return">Request changes</button>'+
        '<button class="btn-primary" value="approve">Approve as Project Manager</button></div></form>' : '')+
      '</section>').join('') ||
      '<p>No submitted days in this period.</p>';
    $('time-rows').onsubmit = async event => {
      event.preventDefault();
      const d = rows[event.target.dataset.reviewIndex];
      if (!team || !d || !mayAct(d)) return;
      const input = event.target.elements.reason;
      const reason = input.value.trim();
      const returned = event.submitter?.value === 'return';
      if (!returned && event.submitter?.value !== 'approve') return;
      if (returned && !reason) {
        input.setCustomValidity('Explain the correction needed.');
        input.oninput = () => input.setCustomValidity('');
        input.reportValidity();
        return;
      }
      if (native) {
        if (await persist(returned?'return':'approve',d,{reason},$('time-recap').querySelector('.mt-notice'))) await teamReview();
        return;
      }
      const stage = approvalLabel;
      d.history.push(stage+' · '+(returned?'Returned':'Approved')+' · '+state.user.display_name+
        (reason?' · '+reason:''));
      if (returned) {
        d.returned = reason;
        d.submitted = false;
      }
      d.pending = false;
      draw();
      if (returned && d === day) $('time-recap').close();
      else review(true);
    };
    if (!$('time-recap').open) $('time-recap').showModal();
  }
  $('time-review').onclick = () => review(false);
  $('time-team').onclick = teamReview;
  $('time-confirm').onclick = async () => {
    if (native) {
      if (await persist('submit',day,{},$('time-recap').querySelector('.mt-notice'))) {
        $('time-recap').close();
        draw();
      }
      return;
    }
    if (day.submitted || !day.entries.length) return;
    day.reference = day.reference || String([...days.values()].indexOf(day)+1).padStart(5,'0');
    day.invoice = enabled('invoice');
    day.pending = config.projectManager;
    day.accounting = config.accounting;
    day.history.push('Submitted · '+(day.name || day.email)+' · '+duration(billed(day.entries))+' billable');
    day.returned = '';
    day.submitted = true;
    $('time-recap').close();
    draw();
  };
  const period = month => {
    const [year,m]=month.split('-').map(Number);
    return {from:month+'-01',to:month+'-'+new Date(year,m,0).getDate()};
  };
  const queryDays=(view,range)=>api('/api/time?'+new URLSearchParams({view,...range}),{cache:'no-store'});
  const sendTime=data=>api('/api/time',{method:'POST',body:JSON.stringify(data)});
  async function refreshDay() {
    if (!native || !config.enabled) return draw();
    const token=++loading;
    const grid=root.querySelector('.mt-grid');
    grid.inert=true;
    $('time-review').disabled=true;
    $('time-date').value=date;
    $('time-message').textContent='Loading entries…';
    $('time-list').replaceChildren();
    for (const id of ['total','other','billed','count']) $('time-'+id).textContent='—';
    try {
      const data=await queryDays('mine',{from:date,to:date});
      if (loading!==token) return;
      const key=JSON.stringify([state.user.email,date]);
      if (data.days.length) days.set(key,data.days[0]); else days.delete(key);
      draw();
      grid.inert=false;
    } catch(err) {
      if (loading===token) $('time-message').textContent=err.message+' · Select the date again to retry.';
    }
  }
  let writing=false;
  async function persist(action,d,extra,notice) {
    if (writing) return false;
    if (extra.entries) {
      extra.entries=extra.entries.map(({start,end,billable,ticket,description,service,quantity,unit,fields})=>({
        start,end,billable,ticket:{ticket_id:ticket.ticket_id},description,service,quantity,unit,fields
      }));
    }
    writing=true;
    notice.textContent='Saving…';
    try {
      const saved=await sendTime({action,email:d.email,date:d.date,revision:d.revision||0,settings:revision,...extra});
      days.set(JSON.stringify([saved.email,saved.date]),saved);
      return true;
    } catch(err) {
      notice.textContent=err.message;
      return false;
    } finally {writing=false;}
  }
  async function teamReview() {
    if (!native) return review(true);
    try {
      const result=await queryDays('team',period(date.slice(0,7)));
      review(true,result.days);
    } catch(err) {
      const target=$('time-recap').open?$('time-recap').querySelector('.mt-notice'):$('time-message');
      target.textContent=err.message;
    }
  }
  function invoiceBody(doc) {
    const money=cents=>h(doc.currency)+' '+(cents/100).toFixed(2);
    return '<h2>'+h(doc.number||'Unbilled time')+' · '+h(doc.client)+'</h2>'+
      '<p>'+h(doc.company||'')+' · Matter '+h(doc.matter)+(doc.issued?' · Issued '+h(doc.issued.slice(0,10)):'')+'</p>'+
      doc.lines.map(l=>'<div class="mt-review-row"><div><b>'+h(l.date)+' · '+h(label(l.ticket))+'</b>'+
        '<small>'+h(l.employee)+' · '+h(l.activity)+' · '+h(l.ticket.billing_code)+'</small>'+
        '<p>'+h(l.description)+'</p></div><div>'+money(l.amount)+'<small>'+duration(l.minutes)+' × '+money(l.rate)+'/hr</small></div></div>').join('')+
      '<p><strong>Total · '+money(doc.total)+'</strong></p>';
  }
  function printInvoice(doc) {
    const page=window.open('','_blank');
    if (!page) { $('finance-message').textContent='Allow pop-ups to print this invoice.'; return; }
    page.opener=null;
    page.document.write('<!doctype html><title>'+h(doc.number)+'</title><style>body{font:14px/1.5 system-ui;margin:6%}small{display:block} .mt-review-row{display:flex;justify-content:space-between;border-bottom:1px solid #ddd;padding:12px 0;break-inside:avoid} .mt-review-row div:last-child{text-align:right;white-space:nowrap}p{overflow-wrap:anywhere}</style>'+invoiceBody(doc));
    page.document.close();
    page.print();
  }
  async function finance(issued) {
    const month=$('finance-month').value;
    if (!month) return;
    const range=period(month);
    const list=$('finance-list'), message=$('finance-message');
    list.replaceChildren();
    message.textContent='Loading…';
    try {
      const data=await queryDays('invoices',range);
      if (month!==$('finance-month').value) return;
      const groups=new Map();
      for (const line of data.lines) {
        const {company,client,currency,matter}=line;
        const key=JSON.stringify([company,client,currency,matter]);
        if (!groups.has(key)) groups.set(key,{company,client,currency,matter,lines:[],total:0});
        const group=groups.get(key);
        group.lines.push(line);

      }
      message.textContent=issued?'Issued '+issued.number+' · '+issued.issued.slice(0,10):'';
      const docs=[];
      for (const group of groups.values()) {
        for (let i=0;i<group.lines.length;i+=1000) {
          const lines=group.lines.slice(i,i+1000);
          docs.push({...group,lines,total:lines.reduce((sum,line)=>sum+line.amount,0)});
        }
      }
      docs.push(...data.invoices);
      if (issued && !docs.some(d=>d.number===issued.number)) docs.unshift(issued);
      if (!docs.length) list.textContent='No eligible hours or issued invoices for this month.';
      for (const doc of docs) {
        const card=document.createElement('section');
        card.className='mt-day';
        card.innerHTML=invoiceBody(doc);
        const button=document.createElement('button');
        button.className='btn-primary';
        button.textContent=doc.number?'Print / Save PDF':'Issue invoice';
        button.onclick=async ()=>{
          if (doc.number) return printInvoice(doc);
          if (!confirm('Issue a permanent invoice for '+doc.client+' · '+doc.currency+' '+(doc.total/100).toFixed(2)+'?')) return;
          button.disabled=true;
          try {
            const saved=await sendTime({action:'issue',...range,keys:doc.lines.map(l=>l.key)});
            await finance(saved);
          } catch(err) {message.textContent=err.message;button.disabled=false;}
        };
        card.append(button);
        list.append(card);
      }
    } catch(err) {message.textContent=err.message;}
  }
  $('time-invoices').onclick=()=>{
    $('finance-month').value=date.slice(0,7);
    $('time-finance').showModal();
    finance();
  };
  $('finance-month').onchange=()=>finance();

  return {draw:refreshDay,settings,loadSettings};
})();

const deskFiles = (() => {
  const el = key => $('df-'+key);
  const tree=el('tree'), view=el('view');
  const expanded=new Set(), cache=new Map();
  let canCreateShared=false, roots=[], location=null, current=null, dragging=null, url='', generation=0;
  const message=text=>el('status').textContent=text;
  const report=error=>message(error.message);
  // A matter's folder starts with its number, then its name.
  const title=r=>r.key.startsWith('m:') ? r.key.slice(2)+' · '+r.name : r.name;
  const byNumber=(a,b)=>a.key.slice(2).localeCompare(b.key.slice(2),undefined,{numeric:true});
  let search='', box=tree;
  const matches=r=>{
    const q=search.trim().toLowerCase().replace(/^#/,'');
    return !q || title(r).toLowerCase().includes(q) || (r.client||'').toLowerCase().includes(q);
  };
  el('search').addEventListener('input',()=>{search=el('search').value;render();});
  const key=(r,id)=>JSON.stringify([r.key,id]);
  const children=(r,id)=>(cache.get(r.key)||[]).filter(n=>n.parent===id);
  const countFiles=(r,id)=>children(r,id).reduce((n,c)=>n+(c.folder?countFiles(r,c.id):1),0);
  function clear() {
    closeMenu();
    generation++;
    if (url) URL.revokeObjectURL(url);
    url='';
    view.replaceChildren();
    message('');
  }
  function path(r,id) {
    const parts=[];
    const items=cache.get(r.key)||[];
    while(id) {
      const item=items.find(i=>i.id===id);
      if(!item) break;
      parts.unshift(item.name);
      id=item.parent;
    }
    return [title(r),...parts].join(' / ');
  }
  function render() {
    closeMenu();
    tree.replaceChildren();
    const searching=!!search.trim();
    let shown=0;
    for (const shared of [true,false]) {
      const all=roots.filter(r=>r.key.startsWith('s:')===shared);
      // The search box narrows both boxes by number, name or client; matters are listed by number.
      const list=searching?all.filter(matches):all;
      if(!shared) list.sort(byNumber);
      // While searching, a box with nothing that matches goes away instead of listing everything.
      if(searching&&!list.length) continue;
      shown++;
      // Shared folders and matters each sit in their own softly shaded box.
      const group=document.createElement('section');
      group.className='df-group';
      tree.append(group);
      box=group;
      const section=document.createElement('h3');
      section.textContent=shared?'Shared folders':'Matters';
      group.append(section);
      if(!list.length) {
        const hint=document.createElement('p');
        hint.textContent=shared?'No shared folders yet.':'No matters available.';
        group.append(hint);
      }
      for(const r of list) branch(r,{id:0,folder:true,name:title(r)},0);
    }
    if(searching&&!shown) {
      const none=document.createElement('p');
      none.className='df-none';
      none.textContent='Nothing matches that search.';
      tree.append(none);
    }
  }
  function itemIcon(folder,open=false) {
    const icon=document.createElement('span');
    icon.className='df-icon';
    icon.setAttribute('aria-hidden','true');
    const folderPath='<path fill="#ffce69" stroke="#ba791b" d="M2 19V5a1 1 0 0 1 1-1h6l2 2h9a1 1 0 0 1 1 1v12z"/>'+
      (open?'<path fill="#ffe299" stroke="#ba791b" d="M2 19 5 10h18l-3 9z"/>':
        '<path fill="#ffdb84" stroke="#ba791b" d="M2 8h19v11H2z"/>');
    const filePath='<path fill="#f4f8ff" stroke="#6180a7" d="M5 2h9l5 5v15H5z"/><path stroke="#6180a7" fill="none" d="M14 2v5h5M8 12h8m-8 4h6"/>';
    icon.innerHTML='<svg viewBox="0 0 24 24" width="19" height="19" stroke-width="1.4" stroke-linejoin="round">'+
      (folder?folderPath:filePath)+'</svg>';
    return icon;
  }
  const menu=document.createElement('div');
  menu.id='df-menu';
  menu.hidden=true;
  menu.setAttribute('role','menu');
  document.body.append(menu);
  let anchor=null;
  function closeMenu(restore=false) {
    if(!anchor) return;
    anchor.setAttribute('aria-expanded','false');
    if(restore) anchor.focus({preventScroll:true});
    anchor=null;
    menu.hidden=true;
    menu.replaceChildren();
  }
  function actions(row,r,item) {
    const wrap=document.createElement('div');
    wrap.className='df-actions';
    const more=document.createElement('button');
    more.className='df-more';
    more.textContent='•••';
    more.title='Actions for '+item.name;
    more.setAttribute('aria-label',more.title);
    more.setAttribute('aria-haspopup','menu');
    more.setAttribute('aria-expanded','false');
    wrap.append(row,more);
    function show(event) {
      event.preventDefault();
      const toggle=anchor===more && event.type==='click';
      closeMenu();
      if(toggle) return;
      anchor=more;
      more.setAttribute('aria-expanded','true');
      menu.setAttribute('aria-label',more.title);
      const heading=document.createElement('strong');
      heading.textContent=item.name;
      menu.append(heading);
      function add(label,run,danger=false) {
        const b=document.createElement('button');
        b.textContent=label;
        b.setAttribute('role','menuitem');
        b.tabIndex=-1;
        if(danger) b.className='df-danger';
        b.onclick=async ()=>{
          closeMenu(true);
          try {await run();} catch(err){report(err);}
        };
        menu.append(b);
      }
      add('Open',()=>{
        if(item.parent!=null) expanded.add(key(r,item.parent));
        return select(r,item);
      });
      if(!item.folder) {
        if(previewable(item)) add('Pop out',()=>popOut(item));
        add('Download',()=>download(item));
      } else if(r.rights.upload) {
        add('New folder',async ()=>{
          if(!cache.has(r.key)) await load(r);
          dialog('new',r,item);
        });
        add('Upload files',()=>chooseFiles(r,item));
      }
      add('Copy path',async ()=>{
        await navigator.clipboard.writeText(path(r,item.id));
        message('Path copied.');
      });
      if(item.id && r.rights.reorganize) add('Move…',()=>dialog('move',r,item));
      if(r.rights.delete && (item.id || r.key.startsWith('s:'))) add('Delete…',()=>removeItem(r,item),true);
      menu.hidden=false;
      const rect=more.getBoundingClientRect();
      const pointer=event.type==='contextmenu' && (event.clientX || event.clientY);
      const x=pointer?event.clientX:rect.right-menu.offsetWidth;
      const y=pointer?event.clientY:rect.bottom;
      menu.style.left=Math.max(6,Math.min(x,innerWidth-menu.offsetWidth-6))+'px';
      menu.style.top=Math.max(6,Math.min(y,innerHeight-menu.offsetHeight-6))+'px';
      menu.querySelector('button').focus({preventScroll:true});
    }
    more.onclick=wrap.oncontextmenu=show;
    wrap.onkeydown=e=>{
      if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')) show(e);
    };
    return wrap;
  }
  menu.onkeydown=e=>{
    if(e.key==='Escape'||e.key==='Tab') { closeMenu(true);return; }
    const buttons=[...menu.querySelectorAll('button')];
    const i=buttons.indexOf(document.activeElement);
    const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:buttons.length-1}[e.key];
    if(typeof next==='number') {
      e.preventDefault();
      buttons[(next+buttons.length)%buttons.length].focus();
    }
  };
  document.addEventListener('pointerdown',e=>{
    if(anchor && !menu.contains(e.target) && e.target!==anchor) closeMenu();
  },true);
  window.addEventListener('resize',()=>closeMenu());
  window.addEventListener('blur',()=>closeMenu());
  document.addEventListener('scroll',e=>{if(anchor && e.target!==menu) closeMenu();},true);
  function popOut(item) {
    const win=window.open('','_blank','popup,width=960,height=780');
    if(!win) throw new Error('Allow pop-ups for Desk to open this preview.');
    win.opener=null;
    const doc=win.document;
    doc.title=item.name;
    const style=doc.createElement('style');
    style.textContent='body{margin:0;display:flex;flex-direction:column;height:100vh;background:#f4f6fa;font:14px system-ui;color:#243452}header{padding:14px;background:white;overflow-wrap:anywhere}main{flex:1;overflow:auto}img{display:block;max-width:100%;margin:auto}iframe{border:0;width:100%;height:100%}pre,article{white-space:pre-wrap;overflow-wrap:anywhere;max-width:820px;padding:24px;margin:20px auto;background:white;line-height:1.6}';
    doc.head.append(style);
    const heading=doc.createElement('header'), target=doc.createElement('main');
    heading.textContent=item.name;
    doc.body.append(heading,target);
    return preview(item,null,target,win);
  }
  function branch(r,item,level) {
    const row=document.createElement('button');
    row.className='df-node';
    row.style.paddingLeft=(10+level*16)+'px';
    const k=key(r,item.id), open=expanded.has(k);
    row.classList.toggle('selected',location===r && current?.id===item.id);
    if(item.folder) row.setAttribute('aria-expanded',String(open));
    const icon=document.createElement('span');
    icon.className='df-arrow';
    icon.textContent=item.folder?(open?'▾':'▸'):'';
    icon.setAttribute('aria-hidden','true');
    row.append(icon,itemIcon(item.folder,open),item.name);
    // Folders show how many files they hold, in brackets after the name.
    if(item.folder) {
      const total=item.id===0 && !cache.has(r.key) ? r.files : countFiles(r,item.id);
      if(Number.isFinite(total)) {
        const count=document.createElement('span');
        count.className='df-count'+(total?'':' empty');
        count.textContent=' ('+total+')';
        count.title=total===1?'1 file':total+' files';
        row.append(count);
      }
    }
    row.title=item.name;
    row.onclick=()=>select(r,item,true).catch(report);
    row.draggable=!!item.id && r.rights.reorganize;
    row.ondragstart=e=>{
      dragging={r,item};
      e.dataTransfer.setData('text/plain',item.name);
      e.dataTransfer.effectAllowed='move';
    };
    row.ondragend=()=>{dragging=null;tree.querySelectorAll('.drop').forEach(b=>b.classList.remove('drop'));};
    if(item.folder) {
      row.ondragover=e=>{
        if(dragging?.r!==r || dragging.item.id===item.id) return;
        e.preventDefault();row.classList.add('drop');
      };
      row.ondragleave=()=>row.classList.remove('drop');
      row.ondrop=e=>{
        e.preventDefault();row.classList.remove('drop');
        if(dragging?.r===r) move(r,dragging.item,item.id).catch(report);
      };
    }
    box.append(actions(row,r,item));
    if(open) for(const n of children(r,item.id)) branch(r,n,level+1);
  }
  async function load(r) {
    const rows=await api('/api/files?'+new URLSearchParams({space:r.key}),{cache:'no-store'});
    cache.set(r.key,rows);
  }
  async function open() {
    clear();
    const request=generation;
    location=current=null;cache.clear();expanded.clear();
    tree.replaceChildren();
    for(const id of ['root','new','upload','move','delete','download']) el(id).hidden=true;
    el('name').textContent='Document viewer';
    el('path').textContent='';
    try {
      const data=await api('/api/files',{cache:'no-store'});
      if(request!==generation) return;
      roots=data.roots;
      canCreateShared=data.shared.upload;
      el('root').hidden=!canCreateShared && !roots.some(r=>r.rights.upload);
      render();
      view.textContent='Select a shared folder or matter to browse files.';
    } catch(err){report(err);}
  }
  async function select(r,item,toggle=false) {
    clear();
    const request=generation;
    location=r;current=item;
    const folder=item.folder, rights=r.rights;
    el('name').textContent=item.name;
    el('path').textContent=item.id?path(r,item.parent):r.client;
    el('new').hidden=el('upload').hidden=!folder||!rights.upload;
    el('move').hidden=!item.id||!rights.reorganize;
    el('download').hidden=folder;
    el('delete').hidden=!rights.delete||(!item.id&&!r.key.startsWith('s:'));
    if(!folder) {
      render();
      el('path').textContent+=' · '+formatBytes(item.bytes)+' · '+item.author;
      return preview(item,request);
    }
    if(!cache.has(r.key)) await load(r);
    if(request!==generation) return;
    const k=key(r,item.id);
    if(toggle && expanded.has(k)) expanded.delete(k);
    else expanded.add(k);
    render();
    const items=children(r,item.id);
    if(!items.length) view.textContent='This folder is empty.';
    for(const n of items) {
      const b=document.createElement('button');
      b.className='df-entry';
      const info=document.createElement('small');
      info.textContent=n.folder?'Folder':formatBytes(n.bytes);
      b.append(itemIcon(n.folder),n.name,info);
      b.onclick=()=>{expanded.add(k);select(r,n).catch(report);};
      view.append(actions(b,r,n));
    }
    message(rights.upload?'Drop files here or use Upload · 25 MB per file':'');
  }
  async function bytes(item,word=false) {
    const res=await fetch('/api/files/'+item.id+(word?'?word=true':''),{
      headers:{Authorization:'Bearer '+state.token},cache:'no-store'
    });
    if(!res.ok) throw new Error((await res.json().catch(()=>({}))).error||'File unavailable.');
    return res.arrayBuffer();
  }
  const types=new Map(Object.entries({pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp'}));
  const previewable=item=>/\.(pdf|png|jpe?g|gif|webp|bmp|docx|xml|txt|csv|json|md|log)$/i.test(item.name);
  async function preview(item,request,target=view,win=window) {
    const active=()=>request===null?!win.closed && target.isConnected:request===generation;
    const notify=text=>request===null?target.previousSibling.textContent=item.name+' · '+text:message(text);
    const ext=item.name.split('.').pop().toLowerCase();
    const word=ext==='docx';
    if(!previewable(item)) {
      target.textContent='Download this file to open it in its original application.';return;
    }
    target.textContent='Opening…';
    let data;
    try {data=await bytes(item,word);}
    catch(err){if(active()) target.textContent=err.message;return;}
    if(!active()) return;
    target.replaceChildren();
    if(types.has(ext)) {
      const media=target.ownerDocument.createElement(ext==='pdf'?'iframe':'img');
      media.title=media.alt=item.name;
      const src=win.URL.createObjectURL(new Blob([data],{type:types.get(ext)}));
      if(request!==null) url=src;
      media.src=src;
      media.onerror=()=>notify('Preview unavailable. Download the original.');
      target.append(media);
      return;
    }
    const raw=new TextDecoder().decode(data);
    const page=target.ownerDocument.createElement(word?'article':'pre');
    if(word) {
      const doc=new DOMParser().parseFromString(raw,'application/xml');
      if(doc.querySelector('parsererror')) throw new Error('Unable to read the Word document.');
      const ns=doc.documentElement.namespaceURI;
      page.textContent=Array.from(doc.getElementsByTagNameNS(ns,'p'),p=>
        Array.from(p.getElementsByTagNameNS(ns,'t'),t=>t.textContent).join('')).join('\n\n');
      notify('Word text preview · Download for original formatting and images.');
    } else page.textContent=raw;
    target.append(page);
  }
  el('download').onclick=()=>download(current);
  async function download(item) {
    try {
      const data=await bytes(item);
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'}));
      link.download=item.name;link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    } catch(err){report(err);}
  };
  const edit=body=>api('/api/files',{method:'POST',body:JSON.stringify(body)});
  async function refresh(r,id) {
    await load(r);
    const n=cache.get(r.key).find(i=>i.id===id)||{id:0,name:title(r),folder:true};
    let p=n.parent;
    expanded.add(key(r,0));
    while(p){expanded.add(key(r,p));p=cache.get(r.key).find(i=>i.id===p)?.parent;}
    await select(r,n);
  }
  async function move(r,item,parent) {
    await edit({action:'move',space:r.key,id:item.id,parent});
    await refresh(r,parent);
    message('Moved '+item.name+'.');
  }
  function dialog(operation,r=location,n=current) {
    const moving=operation==='move';
    el('heading').textContent=moving?'Move '+n.name:'Add new folder';
    el('ok').textContent=moving?'Move':'Create';
    el('label').hidden=moving;
    el('label').required=!moving;
    el('label').value='';
    const choices=[];
    const target=el('target');
    if(!moving) {
      target.replaceChildren();
      if(canCreateShared) {
        target.add(new Option('Shared folders (top level)','0'));
        choices.push({r:null,parent:0});
      }
      const selectedParent=n?.folder?n.id:n?.parent;
      for(const root of roots.filter(i=>i.rights.upload)) {
        const folders=[0,...(cache.get(root.key)||[]).filter(i=>i.folder).map(i=>i.id)];
        for(const parent of folders) {
          const active=root===r && parent===selectedParent;
          target.add(new Option(path(root,parent),String(choices.length),false,active));
          choices.push({r:root,parent});
        }
      }
    }
    if(moving) {
      el('target').replaceChildren(new Option(title(r),'0'));
      for(const target of cache.get(r.key).filter(i=>i.folder && i.id!==n.id))
        el('target').add(new Option(path(r,target.id),target.id));
    }
    el('form').onsubmit=async e=>{
      e.preventDefault();el('dialog').close();
      try {
        if(moving) return await move(r,n,Number(el('target').value));
        const {r:destination,parent}=choices[Number(target.value)];
        const result=await edit({space:destination?.key||'shared',parent,action:'folder',name:el('label').value});
        if(!destination) {
          await open();
          const added=roots.find(i=>i.key==='s:'+result.id);
          if(added) await refresh(added,0);
        } else await refresh(destination,result.id);
      } catch(err){report(err);}
    };
    el('dialog').showModal();
  }
  for(const action of ['root','new','move']) el(action).onclick=()=>dialog(action);
  el('cancel').onclick=()=>el('dialog').close();
  el('delete').onclick=()=>removeItem(location,current);
  async function removeItem(r,n) {
    if(!confirm('Delete '+n.name+'? Only empty folders can be deleted.')) return;
    try{
      await edit({action:'delete',space:r.key,id:n.id});
      if(n.id) await refresh(r,n.parent);else await open();
    } catch(err){report(err);}
  };
  async function upload(files,r=location,n=current) {
    if(!n?.folder||!r.rights.upload) return;
    const errors=[];
    for(const file of files) {
      message('Uploading '+file.name+'…');
      try {
        if(file.size>25*1024*1024) throw new Error('Exceeds 25 MB');
        await api('/api/files/upload?'+new URLSearchParams({space:r.key,parent:n.id,name:file.name}),{
          method:'POST',body:file,headers:{'Content-Type':'application/octet-stream'}
        });
      } catch(err){errors.push(file.name+' · '+err.message);}
    }
    if(location===r && current===n){
      await refresh(r,n.id);
    } else {
      await load(r);
      expanded.add(key(r,n.id));
      render();
      message('Uploaded to '+n.name+'.');
    }
    if(errors.length) message(errors.join(' / '));
  }
  let uploadTarget=null;
  el('input').onchange=e=>{
    const [r,n]=uploadTarget||[location,current];
    uploadTarget=null;
    upload([...e.target.files],r,n).catch(report);
    e.target.value='';
  };
  el('input').oncancel=()=>{uploadTarget=null;};
  function chooseFiles(r,n) {
    uploadTarget=[r,n];
    el('input').click();
  }
  el('upload').onclick=()=>chooseFiles(location,current);
  view.ondragover=e=>e.preventDefault();
  view.ondrop=e=>{e.preventDefault();if(e.dataTransfer.files.length) upload([...e.dataTransfer.files]).catch(report);};

  // ---- Access module (Admin > Files): who can do what, by person, group or for everyone ----------------
  const esc=escapeHtml;
  const PRESETS=[
    ['none','No access',{view:false,upload:false,reorganize:false,delete:false}],
    ['view','View only',{view:true,upload:false,reorganize:false,delete:false}],
    ['contribute','View and upload',{view:true,upload:true,reorganize:false,delete:false}],
    ['edit','View, upload and move',{view:true,upload:true,reorganize:true,delete:false}],
    ['full','Full control',{view:true,upload:true,reorganize:true,delete:true}],
  ];
  const KEYS=[['view','View'],['upload','Upload'],['reorganize','Move'],['delete','Delete']];
  const presetOf=r=>(PRESETS.find(p=>KEYS.every(([k])=>!!p[2][k]===!!r[k]))||['custom'])[0];
  const personName=u=>(u.display_name||u.email).replace(/\s*\(.*?\)\s*$/,'').trim();
  const ini=name=>name.split(/\s+/).filter(Boolean).slice(0,2).map(w=>w[0]).join('').toUpperCase()||'?';
  let ac={roots:[],grants:[],groups:[],log:[]}, people=[], acSpace='*', acGroup=0, acTab='locations', acCheck='';
  const feedback=el('feedback');
  const say=text=>{feedback.textContent=text;};
  const spaceLabel=key=>key==='*'?'All locations':key==='shared'?'Shared folders':(()=>{const r=ac.roots.find(x=>x.key===key);return r?title(r):key;})();
  const person=email=>people.find(p=>p.email===email);
  const group=id=>ac.groups.find(g=>String(g.id)===String(id));
  const ruleCount=key=>ac.grants.filter(g=>g.space===key).length;
  const subjectOf=g=>g.kind==='everyone'?{name:'Everyone',sub:'All Desk staff without a more specific rule',pill:'Everyone',ini:'∗'}
    :g.kind==='group'?{name:(group(g.subject)||{name:g.label}).name,sub:((group(g.subject)||{members:[]}).members.length)+' people',pill:'Group',ini:'G'}
    :{name:person(g.subject)?personName(person(g.subject)):g.subject,sub:g.subject,pill:'Person',ini:ini(person(g.subject)?personName(person(g.subject)):g.subject)};
  function tab(name) {
    acTab=name;
    document.querySelectorAll('#df-settings [data-ac-tab]').forEach(b=>{const on=b.dataset.acTab===name;b.classList.toggle('active',on);b.setAttribute('aria-selected',on);});
    document.querySelectorAll('#df-settings .ac-pane').forEach(p=>p.hidden=p.dataset.acPane!==name);
    draw();
  }
  document.querySelectorAll('#df-settings [data-ac-tab]').forEach(b=>b.onclick=()=>tab(b.dataset.acTab));
  async function loadAccess() {
    const [data,directory]=await Promise.all([api('/api/files/access',{cache:'no-store'}),api('/api/directory')]);
    ac=data;
    people=directory.filter(u=>u.desk_access&&!u.is_admin);
    if(acSpace!=='*'&&acSpace!=='shared'&&!ac.roots.some(r=>r.key===acSpace)) acSpace='*';
    if(!group(acGroup)) acGroup=ac.groups[0]?.id||0;
  }
  async function reload(text) {
    try { await loadAccess(); draw(); if(text) say(text); } catch(err){ say(err.message); }
  }
  function draw() {
    if(acTab==='locations') drawLocations();
    else if(acTab==='groups') drawGroups();
    else if(acTab==='check') drawCheck();
    else drawLog();
  }
  // Locations: pick a place on the left, see and edit who has rules there on the right.
  function drawLocations() {
    const q=el('loc-search').value.trim().toLowerCase();
    const all=[{key:'*',name:'All locations',client:''},{key:'shared',name:'Shared folders',client:''},...ac.roots];
    const hits=all.filter(r=>!q||r.key==='*'&&!q||[title(r),r.client,r.key.slice(2)].some(v=>String(v).toLowerCase().includes(q)));
    el('loc-list').innerHTML=hits.slice(0,200).map(r=>{
      const n=ruleCount(r.key), label=r.key==='*'||r.key==='shared'?r.name:title(r);
      return '<button type="button" class="ac-loc'+(r.key===acSpace?' on':'')+'" data-space="'+esc(r.key)+'"><span>'+esc(label)+(r.client?'<small>'+esc(r.client)+'</small>':'')+'</span>'+
        (n?'<em>'+n+(n===1?' rule':' rules')+'</em>':'')+'</button>';
    }).join('')+(hits.length>200?'<p class="muted">'+(hits.length-200)+' more. Search to narrow the list.</p>':'')+(hits.length?'':'<p class="muted">No location matches.</p>');
    const here=ac.grants.filter(g=>g.space===acSpace);
    const up=acSpace==='*'?[]:[...(acSpace.startsWith('s:')?['shared']:[]),'*'];
    const inherited=up.flatMap(s=>ac.grants.filter(g=>g.space===s).map(g=>({...g,from:s})));
    const row=g=>{
      const s=subjectOf(g), p=presetOf(g.rights), off=!g.rights.view;
      return '<div class="ac-rule" data-kind="'+g.kind+'" data-subject="'+esc(g.subject)+'"><span class="ac-avatar '+g.kind+'">'+esc(s.ini)+'</span>'+
        '<span class="ac-who"><b>'+esc(s.name)+'</b><small><i class="ac-pill">'+s.pill+'</i> '+esc(s.sub)+'</small></span>'+
        '<select class="ac-preset" aria-label="Access level for '+esc(s.name)+'">'+PRESETS.map(x=>'<option value="'+x[0]+'"'+(p===x[0]?' selected':'')+'>'+x[1]+'</option>').join('')+(p==='custom'?'<option value="custom" selected>Custom</option>':'')+'</select>'+
        '<span class="ac-flags">'+KEYS.map(([k,l])=>'<label><input type="checkbox" data-k="'+k+'"'+(g.rights[k]?' checked':'')+((off&&k!=='view')?' disabled':'')+'> '+l+'</label>').join('')+'</span>'+
        '<button type="button" class="x-close" data-act="remove" aria-label="Remove the rule for '+esc(s.name)+'">&times;</button></div>';
    };
    const level=r=>(PRESETS.find(p=>p[0]===presetOf(r))||[0,'Custom'])[1];
    el('loc-main').innerHTML='<h4>'+esc(spaceLabel(acSpace))+'</h4>'+
      '<p class="muted">'+(acSpace==='*'?'These rules apply everywhere that has no rule of its own.':acSpace==='shared'?'These rules apply to the shared folders that have no rule of their own.':'Rules here replace the broader rules for this location only.')+'</p>'+
      '<div class="ac-add"><input type="search" id="df-add" autocomplete="off" placeholder="Add a person, group or Everyone" aria-label="Add a rule for a person or group"><div id="df-add-results" class="ac-results" hidden></div></div>'+
      (here.length?'<div class="ac-rules">'+here.map(row).join('')+'</div>':'<div class="ac-none"><b>No rules here yet</b>Staff get the default: view, upload and move, but not delete.</div>')+
      (inherited.length?'<h5>Also applies from broader rules</h5><div class="ac-inherit">'+inherited.map(g=>{const s=subjectOf(g);return '<div><span class="ac-avatar '+g.kind+'">'+esc(s.ini)+'</span><span><b>'+esc(s.name)+'</b> <small>'+esc(level(g.rights))+' · '+esc(spaceLabel(g.from))+'</small></span></div>';}).join('')+'</div>':'');
  }
  el('loc-search').oninput=drawLocations;
  el('loc-list').onclick=e=>{const b=e.target.closest('[data-space]'); if(b){acSpace=b.dataset.space; say(''); drawLocations();}};
  async function put(space,kind,subject,rights,text) {
    try { await api('/api/files/access',{method:'PUT',body:JSON.stringify({space,kind,subject,rights})}); await reload(text); }
    catch(err){ say(err.message); }
  }
  el('loc-main').onchange=e=>{
    const row=e.target.closest('.ac-rule'); if(!row) return;
    const g=ac.grants.find(x=>x.space===acSpace&&x.kind===row.dataset.kind&&x.subject===row.dataset.subject); if(!g) return;
    let rights;
    if(e.target.classList.contains('ac-preset')) rights={...(PRESETS.find(p=>p[0]===e.target.value)||[0,0,g.rights])[2]};
    else {
      rights=Object.fromEntries(KEYS.map(([k])=>[k,row.querySelector('[data-k='+k+']').checked]));
      if(!rights.view) rights={view:false,upload:false,reorganize:false,delete:false};
      if(rights.delete||rights.reorganize||rights.upload) rights.view=true;
    }
    put(acSpace,g.kind,g.subject,rights,'Saved.');
  };
  el('loc-main').onclick=e=>{
    const rm=e.target.closest('[data-act=remove]');
    if(rm){const row=rm.closest('.ac-rule'); put(acSpace,row.dataset.kind,row.dataset.subject,null,'Rule removed.'); return;}
    const add=e.target.closest('[data-add-kind]');
    if(add) put(acSpace,add.dataset.addKind,add.dataset.addSubject,{...PRESETS[1][2]},'Rule added. Choose what they can do.');
  };
  function candidates(query) {
    const q=query.trim().toLowerCase(), has=(k,s)=>ac.grants.some(g=>g.space===acSpace&&g.kind===k&&g.subject===s);
    const out=[];
    if(!has('everyone','')&&(!q||'everyone all staff'.includes(q))) out.push({kind:'everyone',subject:'',name:'Everyone',sub:'All Desk staff',pill:'Everyone'});
    for(const g of ac.groups) if(!has('group',String(g.id))&&(!q||g.name.toLowerCase().includes(q))) out.push({kind:'group',subject:String(g.id),name:g.name,sub:g.members.length+' people',pill:'Group'});
    for(const u of people) if(!has('user',u.email)&&(!q||[u.email,personName(u)].some(v=>v.toLowerCase().includes(q)))) out.push({kind:'user',subject:u.email,name:personName(u),sub:u.email,pill:'Person'});
    return out.slice(0,8);
  }
  el('loc-main').oninput=e=>{
    if(e.target.id!=='df-add') return;
    const box=el('add-results'), list=candidates(e.target.value);
    box.hidden=!list.length;
    box.innerHTML=list.map(c=>'<button type="button" data-add-kind="'+c.kind+'" data-add-subject="'+esc(c.subject)+'"><b>'+esc(c.name)+'</b><small><i class="ac-pill">'+c.pill+'</i> '+esc(c.sub)+'</small></button>').join('');
  };
  el('loc-main').addEventListener('focusin',e=>{ if(e.target.id==='df-add') e.target.dispatchEvent(new Event('input',{bubbles:true})); });
  // Groups: named sets of people, so a rule can cover a whole team at once.
  function drawGroups() {
    const q=el('group-search').value.trim().toLowerCase();
    const shown=ac.groups.filter(g=>!q||g.name.toLowerCase().includes(q));
    el('group-list').innerHTML=shown.map(g=>'<button type="button" class="ac-loc'+(String(g.id)===String(acGroup)?' on':'')+'" data-group="'+g.id+'"><span>'+esc(g.name)+'<small>'+g.members.length+(g.members.length===1?' person':' people')+'</small></span></button>').join('')||'<p class="muted">'+(ac.groups.length?'No group matches.':'No groups yet.')+'</p>';
    const g=group(acGroup);
    if(!g){ el('group-main').innerHTML='<div class="ac-none"><b>Make your first group</b>Groups let you give a whole team access in one rule, like Review team or Outside contractors.</div>'; return; }
    el('group-main').innerHTML='<div class="ac-grid"><label>Group name<input id="df-group-name" maxlength="60" value="'+esc(g.name)+'"></label>'+
      '<label>Description<input id="df-group-desc" maxlength="200" value="'+esc(g.description)+'" placeholder="Optional"></label></div>'+
      '<div class="bt-actions"><button type="button" class="btn-primary btn-sm" data-act="group-save">Save details</button><button type="button" class="btn-secondary btn-sm" data-act="group-delete">Delete group</button></div>'+
      '<h5>People in this group</h5><div class="ac-chips">'+(g.members.map(m=>'<span class="ac-chip"><span class="ac-avatar user">'+esc(ini(person(m)?personName(person(m)):m))+'</span>'+esc(person(m)?personName(person(m)):m)+'<button type="button" class="x-close" data-act="member-remove" data-email="'+esc(m)+'" aria-label="Remove '+esc(m)+'">&times;</button></span>').join('')||'<span class="muted">No one yet.</span>')+'</div>'+
      '<div class="ac-add"><input type="search" id="df-member-add" autocomplete="off" placeholder="Add people by name or email" aria-label="Add people to this group"><div id="df-member-results" class="ac-results" hidden></div></div>'+
      '<p class="muted">Used in '+ac.grants.filter(x=>x.kind==='group'&&x.subject===String(g.id)).length+' location rule(s).</p>';
  }
  el('group-search').oninput=drawGroups;
  el('group-list').onclick=e=>{const b=e.target.closest('[data-group]'); if(b){acGroup=b.dataset.group; say(''); drawGroups();}};
  el('group-new').onclick=async()=>{
    const input=el('group-new-name'), name=input.value.trim();
    if(!name){ say('Type a name for the new group.'); input.focus(); return; }
    try { const r=await api('/api/files/groups',{method:'POST',body:JSON.stringify({name})}); input.value=''; acGroup=r.id; await reload('Group created. Add people below.'); }
    catch(err){ say(err.message); }
  };
  async function members(list,text) {
    try { await api('/api/files/groups/'+acGroup,{method:'PUT',body:JSON.stringify({members:list})}); await reload(text); }
    catch(err){ say(err.message); }
  }
  el('group-main').onclick=async e=>{
    const g=group(acGroup); if(!g) return;
    const act=e.target.closest('[data-act]')?.dataset.act;
    if(act==='group-save') {
      try { await api('/api/files/groups/'+g.id,{method:'PUT',body:JSON.stringify({name:el('group-name').value,description:el('group-desc').value})}); await reload('Group saved.'); }
      catch(err){ say(err.message); }
    } else if(act==='group-delete') {
      if(!confirm('Delete the group "'+g.name+'"? Its location rules go with it.')) return;
      try { await api('/api/files/groups/'+g.id,{method:'DELETE'}); acGroup=0; await reload('Group deleted.'); }
      catch(err){ say(err.message); }
    } else if(act==='member-remove') members(g.members.filter(m=>m!==e.target.closest('[data-email]').dataset.email),'Person removed.');
    const add=e.target.closest('[data-member]');
    if(add) members([...g.members,add.dataset.member],'Person added.');
  };
  el('group-main').oninput=e=>{
    if(e.target.id!=='df-member-add') return;
    const g=group(acGroup), q=e.target.value.trim().toLowerCase(), box=el('member-results');
    const list=q?people.filter(u=>!g.members.includes(u.email)&&[u.email,personName(u)].some(v=>v.toLowerCase().includes(q))).slice(0,8):[];
    box.hidden=!list.length;
    box.innerHTML=list.map(u=>'<button type="button" data-member="'+esc(u.email)+'"><b>'+esc(personName(u))+'</b><small>'+esc(u.email)+'</small></button>').join('');
  };
  // Check a person: every location, what they can do there, and which rule decided it.
  async function drawCheck() {
    const box=el('check-main');
    if(!acCheck){ box.innerHTML='<div class="ac-none"><b>Pick someone to check</b>See exactly what a person can do in each matter and shared folder, and which rule says so.</div>'; return; }
    box.innerHTML='<p class="muted">Checking…</p>';
    try {
      const d=await api('/api/files/access/check?email='+encodeURIComponent(acCheck),{cache:'no-store'});
      const q=el('check-filter').value.trim().toLowerCase();
      const rows=d.rows.filter(r=>!q||[title(r),r.client].some(v=>String(v).toLowerCase().includes(q)));
      const why=w=>w.kind==='user'?'Their own rule on '+spaceLabel(w.space):w.kind==='group'?'Group '+w.label+' on '+spaceLabel(w.space):w.kind==='everyone'?'The Everyone rule on '+spaceLabel(w.space):w.kind==='default'?'Default: nobody has set a rule':w.label;
      const mark=v=>v?'<span class="ac-yes" aria-label="Yes">✓</span>':'<span class="ac-no" aria-label="No">–</span>';
      box.innerHTML='<p><b>'+esc(person(d.email)?personName(person(d.email)):d.email)+'</b> '+(d.admin?'is an administrator, so has full access everywhere.':d.readOnly?'has read-only Desk access, so can view but not change files.':'')+'</p>'+
        '<div class="ac-table"><table class="data-table"><thead><tr><th>Location</th>'+KEYS.map(([,l])=>'<th>'+l+'</th>').join('')+'<th>Because</th></tr></thead><tbody>'+
        (rows.map(r=>'<tr><td>'+esc(title(r))+'</td>'+KEYS.map(([k])=>'<td>'+mark(r.rights[k])+'</td>').join('')+'<td><small>'+esc(why(r.why))+'</small></td></tr>').join('')||'<tr><td colspan="6" class="muted">No location matches.</td></tr>')+'</tbody></table></div>';
    } catch(err){ box.innerHTML=''; say(err.message); }
  }
  el('check-filter').oninput=()=>{ if(acCheck) drawCheck(); };
  el('check-person').oninput=e=>{
    const q=e.target.value.trim().toLowerCase(), box=el('check-results');
    const list=q?people.filter(u=>[u.email,personName(u)].some(v=>v.toLowerCase().includes(q))).slice(0,8):[];
    box.hidden=!list.length;
    box.innerHTML=list.map(u=>'<button type="button" data-check="'+esc(u.email)+'"><b>'+esc(personName(u))+'</b><small>'+esc(u.email)+'</small></button>').join('');
  };
  el('check-results').onclick=e=>{
    const b=e.target.closest('[data-check]'); if(!b) return;
    acCheck=b.dataset.check; el('check-person').value=personName(person(acCheck)||{display_name:acCheck}); el('check-results').hidden=true; drawCheck();
  };
  function drawLog() {
    el('log-main').innerHTML=ac.log.length?'<ul class="ac-log">'+ac.log.map(l=>'<li><span>'+esc(l.summary)+'</span><small>'+esc((person(l.actor)?personName(person(l.actor)):l.actor))+' · '+esc(new Date(l.at).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))+'</small></li>').join('')+'</ul>':'<div class="ac-none"><b>No changes yet</b>Every change to rules and groups shows up here.</div>';
  }
  // Click away from a search box closes its list.
  document.addEventListener('click',e=>{ if(!e.target.closest('.ac-add,#df-check-person,#df-check-results')) document.querySelectorAll('#df-settings .ac-results').forEach(b=>b.hidden=true); });
  async function settings() {
    el('settings').classList.toggle('hidden',!canProvisionStaff());
    if(!canProvisionStaff()||!el('settings').open) return;
    say('');
    try { await loadAccess(); tab(acTab); } catch(err){ say(err.message); }
  }
  el('settings').ontoggle=settings;
  return {open,clear,settings};
})();


// Each kind of notification gets its own icon and colour in the bell's list.
const noteSvg=d=>`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const NOTE_KINDS={
  assignment:{verb:'assigned you',label:'Assigned to you',icon:noteSvg('<circle cx="10" cy="8" r="4"/><path d="M3 20c.8-3.5 3.6-5.5 7-5.5 1.3 0 2.5.3 3.5.8"/><path d="M19 15v6M16 18h6"/>')},
  reassigned:{verb:'reassigned you',label:'Reassigned to you',icon:noteSvg('<path d="M4 8h13l-3-3M20 16H7l3 3"/>')},
  unassigned:{verb:'unassigned you',label:'Unassigned from you',icon:noteSvg('<circle cx="10" cy="8" r="4"/><path d="M3 20c.8-3.5 3.6-5.5 7-5.5 1.3 0 2.5.3 3.5.8"/><path d="M16 18h6"/>')},
  update:{verb:'updated',label:'Job updated',icon:noteSvg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>')},
  comment:{verb:'commented',label:'commented',icon:noteSvg('<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/>')},
  reply:{verb:'replied',label:'replied',icon:noteSvg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v5"/>')},
};

const noteInitials=name=>name.split(/\s+/).filter(Boolean).slice(0,2).map(w=>w[0]).join('').toUpperCase()||'?';
// "now", "2m", "3h", "4d", then a short date, like a chat app.
function noteAgo(iso){
  const t=Date.parse(iso); if(Number.isNaN(t)) return '';
  const m=Math.max(0,Math.round((Date.now()-t)/60000));
  if(m<1) return 'now';
  if(m<60) return m+'m';
  if(m<1440) return Math.floor(m/60)+'h';
  if(m<10080) return Math.floor(m/1440)+'d';
  return new Date(t).toLocaleDateString(undefined,{month:'short',day:'numeric'});
}
// Long polling keeps the notification list and open discussion in sync without rebuilding forms.
// What a notification says, shared by the list and the pop-up: who did it, the wording, the avatar and a preview.
function noteParts(row) {
  const kind = NOTE_KINDS[row.kind] ? row.kind : 'update', look = NOTE_KINDS[kind];
  const who = plainName(row.author || row.actor || '');
  // With a name: "Alex Rivera assigned you". Older notifications have no name, so keep the plain wording.
  const line = who ? `<strong>${escapeHtml(who)}</strong> ${escapeHtml(look.verb)}` : `<strong>${escapeHtml(look.label)}</strong>`;
  const hue = [...who].reduce((n, ch) => n + ch.charCodeAt(0), 0) % 6;
  const face = who ? `<span class="note-avatar av${hue}">${escapeHtml(noteInitials(who))}<i class="note-badge">${look.icon}</i></span>`
                   : `<span class="note-avatar avx">${look.icon}</span>`;
  const preview = row.body || [row.matter, row.category].filter(Boolean).join(' · ');
  return { kind, look, who, line, face, preview };
}
const deskAlerts=(()=>{
  const bell=$('desk-bell'), inbox=$('desk-inbox'), badge=bell.querySelector('span');
  let audio, polling, latest, through=0;
  const key=()=> 'desk.muted.'+state.user?.email;
  const muted=()=>localStorage.getItem(key())==='1';
  // Browsers only allow sound after someone clicks or types on the page, so the audio
  // is switched on by the first click or key press, including the one that signs in.
  function unlock(){
    if(!window.AudioContext) return;
    try {
      audio ||= new AudioContext();
      if(audio.state==='suspended') audio.resume().catch(()=>{});
    } catch {}
  }
  document.addEventListener('pointerdown',unlock);
  document.addEventListener('keydown',unlock);
  // Which sound this person picked in Settings (saved in this browser).
  const soundKey=()=> 'desk.sound.'+state.user?.email;
  const chosen=()=>DeskSounds.find(localStorage.getItem(soundKey()))||DeskSounds.find(DeskSounds.DEFAULT);
  // Volume is a 0 to 100 slider in Settings, saved in this browser. 50 is how each sound was designed.
  const volKey=()=> 'desk.volume.'+state.user?.email;
  const volume=()=>{const v=parseFloat(localStorage.getItem(volKey()));return Number.isFinite(v)?Math.min(100,Math.max(0,v)):50;};
  const setVolume=v=>localStorage.setItem(volKey(),String(Math.round(Math.min(100,Math.max(0,v)))));
  // Each kind of notification can use the default sound, its own sound, or none ('off').
  const mapKey=()=> 'desk.soundmap.'+state.user?.email;
  const kindMap=()=>{try{return JSON.parse(localStorage.getItem(mapKey())||'{}')||{};}catch{return {};}};
  const kindSetting=kind=>{const v=kindMap()[kind];return v==='off'||DeskSounds.find(v)?v:'default';};
  const setKind=(kind,v)=>{const m=kindMap();if(v==='default')delete m[kind];else m[kind]=v;localStorage.setItem(mapKey(),JSON.stringify(m));};
  // The sound id for a kind, or null when its sound is off.
  // Each kind keeps its own sound only after the person unlocks that in Settings; until then everything uses the default.
  const lockKey=()=> 'desk.perkind.'+state.user?.email;
  const unlocked=()=>localStorage.getItem(lockKey())==='1';
  const soundIdFor=kind=>{if(!unlocked())return chosen().id;const v=kindSetting(kind);return v==='off'?null:v==='default'?chosen().id:v;};
  // Plays one sound for a batch of new notifications: the first kind that isn't switched off.
  function chime(kinds){
    if(muted() || audio?.state!=='running') return;
    for(const kind of (kinds&&kinds.length?kinds:[undefined])){
      const id=soundIdFor(kind);
      if(id){DeskSounds.play(DeskSounds.find(id),audio,volume()/50);return;}
    }
  }
  // Plays one sound from the picker, even when notification sounds are switched off.
  function preview(id,vol){
    unlock();
    const sound=DeskSounds.find(id);
    if(!audio||!sound) return;
    const level=Number.isFinite(vol)?vol:volume();
    const go=()=>DeskSounds.play(sound,audio,level/50);
    if(audio.state==='running') go(); else audio.resume().then(go).catch(()=>{});
  }
  function choose(id){
    if(DeskSounds.find(id)) localStorage.setItem(soundKey(),id);
  }
  // Binds an on/off switch (role="switch") to this user's per-browser sound preference.
  function bind(btn){
    btn.setAttribute('aria-checked',String(!muted()));
    btn.onclick=()=>{
      localStorage.setItem(key(),muted()?'0':'1');
      document.querySelectorAll('[data-sound-switch]').forEach(bind);
      unlock();
    };
  }
  // Anchor the panel under the bell, so banners above the header can't push the bell beneath it.
  function place(){
    if(inbox.hidden) return;
    inbox.style.maxWidth=(innerWidth-16)+'px';
    const r=bell.getBoundingClientRect(), top=Math.round(r.bottom+8);
    inbox.style.top=top+'px';
    // Line the panel's right edge up with the user badge, and let the arrow point at the bell.
    // On narrow screens the badge is hidden or tiny, so fall back to the page edge.
    const badgeBox=document.querySelector('.desk-topbar .user-trigger-btn')?.getBoundingClientRect();
    // A few pixels further in, so the list's scroll bar doesn't stack on the page's scroll bar.
    const edge=badgeBox&&badgeBox.width?innerWidth-badgeBox.right+6:12;
    inbox.style.right=Math.max(4,Math.min(edge,innerWidth-inbox.offsetWidth-4))+'px';
    inbox.style.maxHeight=Math.max(160,innerHeight-top-12)+'px';
    // Point the little arrow at the middle of the bell.
    const rightPx=parseFloat(inbox.style.right)||0;
    inbox.style.setProperty('--arrow',Math.min(inbox.offsetWidth-30,Math.max(14,Math.round(innerWidth-(r.left+r.width/2)-rightPx-6)))+'px');
  }
  function toggle(open){
    inbox.hidden=!open;
    bell.setAttribute('aria-expanded',String(open));
    place();
  }
  addEventListener('resize',place);
  addEventListener('scroll',place,true);
  // Opening the bell panel closes the user menu, so the two never sit open together.
  function closeUserMenus(){
    document.querySelectorAll('.user-popover').forEach(p=>p.classList.add('hidden'));
    document.querySelectorAll('.user-trigger-btn').forEach(b=>b.setAttribute('aria-expanded','false'));
  }
  bell.onclick=()=>{ if(inbox.hidden) closeUserMenus(); toggle(inbox.hidden); };
  document.addEventListener('click',e=>{if(!bell.contains(e.target)&&!inbox.contains(e.target))toggle(false);});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!inbox.hidden){toggle(false);bell.focus();}});
  const mark=body=>api('/api/notifications',{method:'PATCH',body:JSON.stringify(body)});
  inbox.querySelector('button').onclick=()=>mark({through}).catch(e=>alert(e.message));
  async function visit(row){
    try {
      state.tickets=splitInactive(await api('/api/tickets'));
      const ticket=state.tickets.find(t=>t.ticket_id===row.ticket);
      if(!ticket) throw Error('Ticket unavailable.');
      $('desk-workspace').value='client';
      $('desk-workspace').dispatchEvent(new Event('change'));
      if(row.phase) phaseView(row.ticket,ticketStageInfo(ticket).current?.key).expanded.add(row.phase);
      if(state.selectedTicketId===row.ticket) await renderTicketDetail();
      else await openTicketIssue(row.ticket);
      toggle(false);
      const notes=document.querySelector('.phase-notes[data-phase="'+row.phase+'"]');
      if(notes) notes.open=true;
      document.querySelector('[data-comment-id="'+Number(row.comment)+'"]')?.scrollIntoView({block:'center'});
      if(!row.seen) await mark({id:row.id});
    }catch(e){alert(e.message);}
  }
  function paint(data){
    paintFollowing(data.following||[]);
    through=data.through;
    badge.hidden=!data.count;
    badge.textContent=data.count>99?'99+':data.count;
    bell.setAttribute('aria-label','Notifications, '+data.count+' unread');
    inbox.querySelector('button').disabled=!data.count;
    const list=inbox.querySelector('div');
    list.replaceChildren(...data.items.map(row=>{
      const b=document.createElement('button');
      b.type='button';
      b.classList.toggle('unread',!row.seen);
      const part=noteParts(row), kind=part.kind;
      b.className='note-item note-'+kind+(row.seen?'':' unread');
      b.innerHTML=`${part.face}<span class="note-text"><span class="note-line"><span>${part.line}</span><span class="note-time">${row.seen?'':'<i class="note-dot"></i>'}${escapeHtml(noteAgo(row.created))}</span></span><span class="note-job">#${escapeHtml(formatJobId(row.ticket))} · ${escapeHtml(row.title)}</span>${part.preview?`<span class="note-preview">${escapeHtml(part.preview)}</span>`:''}</span>`;
      b.onclick=()=>visit(row);
      return b;
    }));
    if(!data.items.length) list.textContent='No notifications yet.';
  }
  // A small pop-up for each new notification, so you can see what it is without opening the bell.
  const toastKey=()=> 'desk.toasts.'+state.user?.email;
  const toastsOn=()=>localStorage.getItem(toastKey())!=='0';
  let toastHost;
  function toast(row){
    toastHost ||= Object.assign(document.createElement('div'),{id:'desk-toasts',className:'desk-toasts'});
    if(!toastHost.isConnected){toastHost.setAttribute('role','status');toastHost.setAttribute('aria-live','polite');document.body.append(toastHost);}
    // Sit just under the bell, so the pop-ups never cover it or the banner above the header.
    toastHost.style.top=Math.round(bell.getBoundingClientRect().bottom+10)+'px';
    const part=noteParts(row), el=document.createElement('div');
    el.className='note-toast note-'+part.kind;
    el.innerHTML=`<button type="button" class="note-toast-open">${part.face}<span class="note-text"><span class="note-line"><span>${part.line}</span></span><span class="note-job">${row.__more?'':'#'+escapeHtml(formatJobId(row.ticket))+' · '}${escapeHtml(row.title)}</span>${part.preview?`<span class="note-preview">${escapeHtml(part.preview)}</span>`:''}</span></button><button type="button" class="x-close note-toast-x" aria-label="Dismiss">&times;</button>`;
    let timer;
    const close=()=>{clearTimeout(timer);el.classList.add('leaving');setTimeout(()=>el.remove(),180);};
    const arm=()=>{clearTimeout(timer);timer=setTimeout(close,7000);};
    el.addEventListener('mouseenter',()=>clearTimeout(timer));
    el.addEventListener('mouseleave',arm);
    el.addEventListener('focusin',()=>clearTimeout(timer));
    el.addEventListener('focusout',arm);
    el.querySelector('.note-toast-x').onclick=close;
    el.querySelector('.note-toast-open').onclick=()=>{close();row.id?visit(row):toggle(true);};
    toastHost.prepend(el);
    while(toastHost.children.length>3) toastHost.lastElementChild.remove();
    arm();
  }
  function toasts(fresh){
    if(!toastsOn() || !inbox.hidden) return;
    fresh.slice(0,3).reverse().forEach(toast);
    const more=fresh.length-3;
    if(more>0) toast({kind:'update',title:more+' more new notifications',ticket:'',body:'Open the bell to see them all.',__more:true});
  }
  async function syncNotes(){
    const ticket=state.selectedTicketId, render=ticketRenderId;
    if(!ticket || !$('ticket-detail').querySelector('.phase-thread')) return;
    const notes=await api('/api/tickets/'+encodeURIComponent(ticket)+'/comments');
    if(ticket!==state.selectedTicketId || render!==ticketRenderId) return;
    $('ticket-detail').querySelectorAll('.phase-notes').forEach(section=>{
      const items=notes.filter(n=>n.phase===section.dataset.phase);
      section.querySelector('.phase-thread').innerHTML=renderNotes(items,!!section.querySelector('form'));
      section.querySelector('summary span').textContent=items.length;
      if(items.length) section.querySelector('p.muted')?.remove();
    });
  }
  async function start(){
    const token=state.token;
    if(!token || polling===token) return;
    polling=token;
    let version;
    latest=undefined;
    while(token===state.token && polling===token){
      try{
        const data=await api('/api/notifications'+(version===undefined?'':'?since='+version));
        if(token!==state.token || !Array.isArray(data.items)) break;
        const fresh=latest===undefined?[]:data.items.filter(r=>!r.seen&&r.id>latest);
        if(fresh.length){ chime(fresh.map(r=>r.kind)); toasts(fresh); }
        latest=Math.max(latest||0,...data.items.map(r=>r.id));
        paint(data);
        bell.title='Notifications';
        if(version!==undefined && version!==data.version) jobsLive.check();
        if(version!==data.version || state.selectedTicketId) await syncNotes();
        version=data.version;
      }catch(e){
        bell.title='Notifications disconnected. Retrying…';
        if([401,403].includes(e.status)) break;
        await new Promise(resolve=>setTimeout(resolve,3000));
      }
    }
    if(polling===token) polling=null;
  }
  // Everything Settings shows for sounds, read in one go and written back in one go when Save is pressed.
  const snapshot=()=>({on:!muted(),volume:volume(),sound:chosen().id,unlocked:unlocked(),kinds:Object.fromEntries(Object.keys(kindMap()).map(k=>[k,kindSetting(k)]).filter(([,v])=>v!=='default'))});
  function apply(d){
    localStorage.setItem(key(),d.on?'0':'1');
    setVolume(d.volume);
    choose(d.sound);
    localStorage.setItem(lockKey(),d.unlocked?'1':'0');
    localStorage.setItem(mapKey(),JSON.stringify(d.kinds||{}));
    document.querySelectorAll('[data-sound-switch]').forEach(bind);
  }
  return {start,close:()=>toggle(false),toastsOn,bind,preview,snapshot,apply,choose,volume,setVolume,kindSetting,setKind,soundIdFor,chosenId:()=>chosen().id,chosenName:()=>chosen().name,test(){unlock();setTimeout(()=>{const was=localStorage.getItem(key());localStorage.removeItem(key());chime();if(was!==null)localStorage.setItem(key(),was);},60);}};
})();


let followedJobs=new Set();
function followLabel(id){return followedJobs.has(id)?'Stop following':'Get notifications';}
// Followed jobs show the Desk bell in the job menu button; others show the usual three dots.
const FOLLOW_BELL='<svg class="follow-bell" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 4V2.5h3V4"/><path d="M9 4.5h6l2.5 2.8v6.2l2.5 2.7v1.3H4v-1.3l2.5-2.7V7.3L9 4.5Z"/><path d="M9.5 17.5l1 2.5h3l1-2.5"/></svg>';
const jobMarker=id=>followedJobs.has(id)?FOLLOW_BELL:'⋯';
function jobMenuButton(id){
  return `<button type="button" class="job-actions" aria-label="Job ${escapeHtml(formatJobId(id))} actions${followedJobs.has(id)?' (following)':''}" aria-haspopup="true" data-job-actions="${escapeHtml(id)}">${jobMarker(id)}</button>`;
}
function paintFollowing(ids){
  followedJobs=new Set(ids);
  document.querySelectorAll('[data-follow-job]').forEach(b=>b.textContent=followLabel(b.dataset.followJob));
  document.querySelectorAll('[data-job-actions]').forEach(b=>{
    const id=b.dataset.jobActions;
    b.innerHTML=jobMarker(id);
    b.setAttribute('aria-label','Job '+formatJobId(id)+' actions'+(followedJobs.has(id)?' (following)':''));
  });
}
// Job history in a pop-out, opened from a job's menu without leaving the list.
const historyPop=document.createElement('dialog');
historyPop.id='job-history-pop';
historyPop.setAttribute('aria-labelledby','job-history-pop-title');
document.body.append(historyPop);
// One entry per change: an icon for the kind of change, and the old and new values as badges.
const HIST_PATHS={
  status:'<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.4l2.6 2.6 5-5.4"/>',
  person:'<circle cx="12" cy="8.2" r="3.4"/><path d="M5.2 19.5c.9-3.4 3.4-5.2 6.8-5.2s5.9 1.8 6.8 5.2"/>',
  flag:'<path d="M6.5 20.5V4"/><path d="M6.5 5h11l-2.6 4 2.6 4h-11"/>',
  calendar:'<rect x="4" y="5.5" width="16" height="14.5" rx="2.2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
  tag:'<path d="M3.8 12.4V5a1 1 0 0 1 1-1h7.4l8 8a1.6 1.6 0 0 1 0 2.2l-5.6 5.6a1.6 1.6 0 0 1-2.2 0z"/><circle cx="8.3" cy="8.3" r="1.2"/>',
  reopen:'<path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5"/><path d="M4.5 4.5v4h4"/>',
  edit:'<path d="M4 20h4L19.2 8.8a2.1 2.1 0 0 0-3-3L5 17z"/>',
  note:'<path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h12a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 18 16h-7l-4.5 4v-4H6a1.5 1.5 0 0 1-1.5-1.5z"/>',
  created:'<circle cx="12" cy="12" r="8.5"/><path d="M12 8v8M8 12h8"/>',
};
const HIST_KIND={Status:'status',Assignee:'person',Priority:'flag','Due date':'calendar',Tag:'tag'};
const histIcon=kind=>`<span class="hist-icon hist-${kind}" aria-hidden="true"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${HIST_PATHS[kind]}</svg></span>`;
function histChip(field,raw){
  const v=String(raw||'').trim();
  if(field==='Status') return `<span class="badge ${statusClass(v)}">${escapeHtml(displayStatus(v))}</span>`;
  if(ticketStages.some(s=>s.label===field)) return `<span class="badge ${phaseClass(v)}">${escapeHtml(v)}</span>`;
  if(v==='Unset'||v==='Unassigned') return `<span class="hist-chip hist-none">${escapeHtml(v)}</span>`;
  if(field==='Priority') return priorityBadge(v);
  if(field==='Tag'){
    const chip=name=>{const l=jobLabels().find(x=>x.name.toLowerCase()===name.toLowerCase());return l?tagBadge(l):`<span class="hist-chip">${escapeHtml(name)}</span>`;};
    const whole=jobLabels().some(x=>x.name.toLowerCase()===v.toLowerCase());
    return whole||v==='Unset'?chip(v):v.split(', ').map(chip).join(' ');
  }
  if(field==='Assignee') return `<span class="hist-chip">${escapeHtml(personName(v))}</span>`;
  return `<span class="hist-chip">${escapeHtml(v)}</span>`;
}
function historyEntry(n){
  const rows=String(n.body||'').split('\n').map(s=>s.trim()).filter(Boolean).map(line=>{
    const m=/^(.+?) changed from (.*) to (.*)$/.exec(line);
    return m?{field:m[1],from:m[2],to:m[3]}:{text:line};
  });
  const changes=rows.filter(r=>r.field);
  let kind='note';
  if(changes.length){
    const kinds=new Set(changes.map(c=>HIST_KIND[c.field]||(ticketStages.some(s=>s.label===c.field)?(c.from==='Completed'&&c.to!=='Completed'?'reopen':'status'):'edit')));
    kind=rows.length===changes.length&&kinds.size===1?[...kinds][0]:'edit';
  }
  const who=n.author_email?personName(n.author_email):(n.author_name||'System');
  const lines=rows.map(r=>r.field
    ?`<div class="hist-line"><span class="hist-field">${escapeHtml(r.field)}</span>${histChip(r.field,r.from)}<span class="hist-arrow" aria-hidden="true">&rarr;</span>${histChip(r.field,r.to)}</div>`
    :`<p class="hist-text">${escapeHtml(noteText(r.text))}</p>`).join('');
  return `<li class="hist-item">${histIcon(kind)}<div class="hist-main"><div class="hist-head"><strong>${escapeHtml(who)}</strong><time>${escapeHtml(formatUtc(n.created_at))}</time></div>${lines}</div></li>`;
}
const historyCreated=t=>`<li class="hist-item">${histIcon('created')}<div class="hist-main"><div class="hist-head"><strong>${escapeHtml(personName(t.requester_email))}</strong><time>${escapeHtml(formatUtc(t.created_at))}</time></div><p class="hist-text">Created this job</p></div></li>`;
async function showJobHistory(id){
  const t=findTicket(id);
  // The header (label and X) and the footer stay put; only the list between them scrolls.
  historyPop.innerHTML=`<header><div><strong id="job-history-pop-title">History · Job #${escapeHtml(formatJobId(id))}</strong>${t?`<p class="history-job">${escapeHtml(t.title||'')}</p>`:''}</div>
    <form method="dialog"><button class="x-close" aria-label="Close history">&times;</button></form></header>
    <div class="history-list"><p class="muted">Loading...</p></div>
    <footer><button type="button" class="btn-secondary btn-sm" data-history-open>Open job</button></footer>`;
  historyPop.querySelector('[data-history-open]').onclick=()=>{historyPop.close();openTicketIssue(id);};
  if(!historyPop.open) historyPop.showModal();
  const list=historyPop.querySelector('.history-list');
  try{
    const notes=await api(`/api/tickets/${encodeURIComponent(id)}/comments`);
    const items=notes.filter(n=>!n.phase).reverse().map(historyEntry);
    if(t) items.push(historyCreated(t));
    list.innerHTML=items.length?`<ol class="hist-list" aria-label="Job history">${items.join('')}</ol>`:'<p class="muted">No history yet.</p>';
  }catch(err){list.textContent=err.message||'Unable to load history.';}
}

// Job status from the right-click menu. Closing follows the same rules as the job page.
const JOB_STATUSES=[['Open','Open'],['In Progress','In Progress'],['On Hold','On Hold'],['Closed','Completed']];
function jobStatusItems(id){
  const t=findTicket(id);
  if(!t) return '';
  if(t.status==='Inactive') return canMakeInactive()?`<hr><button type="button" role="menuitem" data-reactivate-job="${escapeHtml(id)}">Reactivate job</button>`:'';
  const canWrite=state.user?.scopes?.some(s=>s==='tickets:write'||s==='admin:all');
  if(!canWrite) return '';
  const items=JOB_STATUSES.map(([value,label])=>{
    const current=t.status===value;
    const blocked=value==='Closed'&&!t.can_close;
    return `<button type="button" role="menuitem" data-set-status="${value}" ${current||blocked?'disabled':''}
      title="${blocked?'Finish Intake, Ingest and QC first. Coordinators, managers and admins can close.':''}"><i class="status-dot ${statusClass(value)}"></i>${label}${current?' <small>(current)</small>':''}</button>`;
  }).join('');
  const del=canMakeInactive()?`<hr><button type="button" role="menuitem" data-inactive-job="${escapeHtml(id)}">Make job inactive</button>`:'';
  return jobSubmenu('Status',displayStatus(t.status),items)+del;
}
// A row in the job menu that only opens a list. Nothing changes until an item inside it is chosen,
// so a stray click on "Status" cannot change a job.
function jobSubmenu(label,current,items){
  return `<hr><div class="job-sub"><button type="button" class="job-sub-trigger" aria-haspopup="menu" aria-expanded="false"><span>${label}</span><small>${escapeHtml(current)}</small><i aria-hidden="true">&#9656;</i></button><div class="job-sub-menu" role="menu" hidden>${items}</div></div>`;
}
function wireJobSubmenus(){
  const subs=[...jobMenu.querySelectorAll('.job-sub')];
  const close=sub=>{sub.querySelector('.job-sub-menu').hidden=true;sub.querySelector('.job-sub-trigger').setAttribute('aria-expanded','false');};
  const open=(sub,focus)=>{
    subs.forEach(s=>{if(s!==sub) close(s);});
    const trigger=sub.querySelector('.job-sub-trigger'), menu=sub.querySelector('.job-sub-menu');
    menu.hidden=false; trigger.setAttribute('aria-expanded','true');
    const t=trigger.getBoundingClientRect(), m=menu.getBoundingClientRect();
    // Beside the row; flipped to its left when there is no room, and kept on screen.
    menu.style.left=Math.max(6,t.right+m.width+8>innerWidth?t.left-m.width-2:t.right+2)+'px';
    menu.style.top=Math.max(6,Math.min(t.top-5,innerHeight-m.height-6))+'px';
    if(focus) (menu.querySelector('.job-sub-filter')||menu.querySelector('button:not(:disabled)'))?.focus();
  };
  subs.forEach(sub=>{
    const trigger=sub.querySelector('.job-sub-trigger'), menu=sub.querySelector('.job-sub-menu');
    let timer;
    trigger.onclick=e=>{e.stopPropagation(); menu.hidden?open(sub):close(sub);};
    trigger.onkeydown=e=>{if(e.key==='ArrowRight'){e.preventDefault();open(sub,true);}};
    const find=menu.querySelector('.job-sub-filter');
    if(find) find.oninput=()=>{const q=find.value.trim().toLowerCase();menu.querySelectorAll('[data-find]').forEach(b=>{b.hidden=!!q&&!b.dataset.find.includes(q);});};
    menu.onkeydown=e=>{if(e.target.tagName==='INPUT'&&e.key!=='Escape') return; if(e.key==='ArrowLeft'||e.key==='Escape'){e.preventDefault();e.stopPropagation();close(sub);trigger.focus();}};
    sub.onmouseenter=()=>{clearTimeout(timer); if(matchMedia('(hover:hover)').matches) timer=setTimeout(()=>open(sub),120);};
    sub.onmouseleave=()=>{clearTimeout(timer); timer=setTimeout(()=>close(sub),200);};
  });
}
// Assign: everyone can take an unassigned job for themselves; administrators and coordinators can give a job to anyone.
function jobAssignItems(id){
  if(findTicket(id)?.status==='Inactive') return '';
  const t=findTicket(id);
  if(!t||t.status==='Closed') return '';
  const scopes=state.user?.scopes||[];
  if(!scopes.some(s=>s==='tickets:write'||s==='admin:all')) return '';
  const manage=scopes.includes('admin:all')||hasAbility('coord'), me=state.user.email;
  const mine=t.assignee_email===me;
  let rows='';
  if(!mine&&(manage||!t.assignee_email)) rows+=`<button type="button" role="menuitem" data-assign="${escapeHtml(me)}"><strong>Assign to me</strong></button>`;
  if(manage){
    const people=pickerPeople('desk').filter(u=>u.email!==me);
    if(people.length>7) rows+=`<input type="search" class="job-sub-filter" placeholder="Find a person" aria-label="Find a person" autocomplete="off">`;
    rows+=people.map(u=>`<button type="button" role="menuitem" data-assign="${escapeHtml(u.email)}" data-find="${escapeHtml(((u.display_name||'')+' '+u.email+' '+(u.role||'')).toLowerCase())}" ${u.email===t.assignee_email?'disabled':''}><span class="avatar-dot">${initialsOfName(u.display_name||u.email)}</span>${escapeHtml(u.display_name||u.email)}${u.email===t.assignee_email?' <small>(current)</small>':''}${u.role?`<small class="job-sub-role">${escapeHtml(u.role)}</small>`:''}</button>`).join('');
    if(t.assignee_email) rows+=`<button type="button" role="menuitem" data-assign="" class="job-sub-clear">Unassign</button>`;
  }
  if(!rows) return '';
  return jobSubmenu('Assign',t.assignee_email?personName(t.assignee_email):'Nobody',rows);
}
async function setJobAssignee(id,email){
  const t=findTicket(id);
  try{
    // Taking a free job uses the claim call, which stops two people taking the same one.
    const body=(!t?.assignee_email&&email===state.user.email)?{claim:true}:{assignee_email:email};
    await api('/api/tickets/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify(body)});
    await refreshData();
    if(state.selectedTicketId===id) renderTicketDetail?.();
  }catch(err){alert(err.message||'Unable to assign the job.');await refreshData().catch(()=>{});}
}
function jobTagItems(id){
  if(findTicket(id)?.status==='Inactive') return '';
  const t=findTicket(id);
  if(!t) return '';
  const canWrite=state.user?.scopes?.some(s=>s==='tickets:write'||s==='admin:all');
  if(!canWrite) return '';
  const on=ticketTags(t);
  const rows=jobLabels().map(l=>`<button type="button" role="menuitemcheckbox" aria-checked="${on.includes(l.name)}" data-set-tag="${escapeHtml(l.name)}"><i class="status-dot" style="background:${l.color}"></i>${escapeHtml(l.name)}${on.includes(l.name)?' <small>(on, click to remove)</small>':''}</button>`).join('');
  const clear=on.length?`<button type="button" data-set-tag="">Remove all tags</button>`:'';
  return jobSubmenu('Tags',on.length?on.join(', '):'None',(rows||'<small class="job-menu-empty">No tags yet. An admin can add them in Admin, Job settings.</small>')+clear);
}
async function setJobTag(id,tag){
  try{
    await api('/api/tickets/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify({tag})});
    await refreshData();
    if(state.selectedTicketId===id) renderTicketDetail?.();
  }catch(err){alert(err.message||'Unable to change the tag.');}
}
// Everyone who can edit jobs can set one inactive and bring it back.
function canMakeInactive(){ const sc=state.user?.scopes||[]; return sc.includes('tickets:write')||sc.includes('admin:all'); }
async function setJobInactive(id,reactivate){
  if(!reactivate&&!confirm('Make job #'+formatJobId(id)+' inactive? It leaves the queue and can be reactivated from the Inactive view.')) return;
  try{
    await api('/api/tickets/'+encodeURIComponent(id)+(reactivate?'/reactivate':'/inactive'),{method:'POST',body:'{}'});
    await refreshData();
    if(state.selectedTicketId===id) { state.selectedTicketId=null; render?.(); }
  }catch(err){alert(err.message||'Could not change the job.');}
}
async function setJobStatus(id,status){
  try{
    await api('/api/tickets/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify({status})});
    await refreshData();
    if(state.selectedTicketId===id) renderTicketDetail?.();
  }catch(err){alert(err.message||'Unable to change the status.');}
}

const jobMenu=document.createElement('div');
jobMenu.id='job-menu';
jobMenu.hidden=true;
document.body.append(jobMenu);
let jobTrigger;
function showJobMenu(id,x,y,trigger){
  jobTrigger=trigger;
  jobMenu.innerHTML=`<strong>Job #${escapeHtml(formatJobId(id))}</strong>
    <button type="button">Open job</button>
    <button type="button" data-follow-job="${escapeHtml(id)}">${followLabel(id)}</button>
    <button type="button">History</button>
    ${jobAssignItems(id)}${jobStatusItems(id)}${jobTagItems(id)}`;
  jobMenu.querySelector('button').onclick=()=>{jobMenu.hidden=true;openTicketIssue(id);};
  [...jobMenu.querySelectorAll('button')].find(b=>b.textContent==='History').onclick=()=>{jobMenu.hidden=true;showJobHistory(id);};
  wireJobSubmenus();
  jobMenu.querySelectorAll('[data-assign]').forEach(b=>b.onclick=()=>{jobMenu.hidden=true;setJobAssignee(id,b.dataset.assign);});
  jobMenu.querySelectorAll('[data-set-tag]').forEach(b=>b.onclick=()=>{
    jobMenu.hidden=true;
    const cur=ticketTags(state.tickets.find(x=>x.ticket_id===id)),name=b.dataset.setTag;
    const next=name===''?[]:cur.includes(name)?cur.filter(x=>x!==name):[...cur,name];
    setJobTag(id,next.join('\n'));
  });
  jobMenu.querySelectorAll('[data-inactive-job]').forEach(b=>b.onclick=()=>{jobMenu.hidden=true;setJobInactive(id,false);});
  jobMenu.querySelectorAll('[data-reactivate-job]').forEach(b=>b.onclick=()=>{jobMenu.hidden=true;setJobInactive(id,true);});
  jobMenu.querySelectorAll('[data-set-status]').forEach(b=>b.onclick=()=>{jobMenu.hidden=true;setJobStatus(id,b.dataset.setStatus);});
  if(trigger?.closest('[data-tab-tid]')){
    const index=openTicketTabs.indexOf(id);
    const actions=[
      ['Close tab',[id]],
      ['Close other tabs',openTicketTabs.filter(t=>t!==id)],
      ['Close tabs to the right',openTicketTabs.slice(index+1)],
      ['Close all tabs',openTicketTabs.slice()]
    ];
    jobMenu.append(document.createElement('hr'));
    for(const [label,ids] of actions){
      const button=document.createElement('button');
      button.type='button';
      button.textContent=label;
      button.disabled=!ids.length;
      button.onclick=()=>{jobMenu.hidden=true;closeJobTabs(ids);};
      jobMenu.append(button);
    }
  }
  jobMenu.hidden=false;
  jobMenu.style.left=Math.max(6,Math.min(x,innerWidth-jobMenu.offsetWidth-6))+'px';
  jobMenu.style.top=Math.max(6,Math.min(y,innerHeight-jobMenu.offsetHeight-6))+'px';
  jobMenu.querySelector('button').focus({preventScroll:true});
}
document.addEventListener('contextmenu',e=>{
  if(e.target.closest('input,textarea,select,a') || (!e.target.closest('[data-tab-tid]') && window.getSelection().toString())) return;
  const row=e.target.closest('[data-open-tkt],[data-tab-tid],.issue-topbar');
  if(!row) return;
  e.preventDefault();
  showJobMenu(row.dataset.openTkt||row.dataset.tabTid||state.selectedTicketId,e.clientX,e.clientY,row.querySelector('button'));
});
document.addEventListener('click',async e=>{
  const action=e.target.closest('[data-job-actions]');
  if(action){
    e.stopPropagation();
    const rect=action.getBoundingClientRect();
    showJobMenu(action.dataset.jobActions,rect.left,rect.bottom,action);
    return;
  }
  if(!jobMenu.contains(e.target)) jobMenu.hidden=true;
  const b=e.target.closest('[data-follow-job]');
  if(!b) return;
  const id=b.dataset.followJob, following=!followedJobs.has(id);
  b.disabled=true;
  try{
    await api('/api/tickets/'+encodeURIComponent(id)+'/follow',{method:'PATCH',body:JSON.stringify({following})});
    if(following) followedJobs.add(id); else followedJobs.delete(id);
    paintFollowing(followedJobs);
    jobMenu.hidden=true;
  }catch(err){alert(err.message);}
  finally{b.disabled=false;}
},true);
document.addEventListener('keydown',e=>{
  if(!jobMenu.hidden && ['ArrowDown','ArrowUp'].includes(e.key)){
    e.preventDefault();
    const items=[...jobMenu.querySelectorAll('button:enabled')];
    items[(items.indexOf(document.activeElement)+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus();
  }
  if(!jobMenu.hidden && e.key==='Escape'){jobMenu.hidden=true;jobTrigger?.focus();}
});
jobMenu.onfocusout=e=>{if(e.relatedTarget&&!jobMenu.contains(e.relatedTarget))jobMenu.hidden=true;};
window.addEventListener('resize',()=>jobMenu.hidden=true);
