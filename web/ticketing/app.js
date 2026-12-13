const state = {
  token: localStorage.getItem('tracer_desk_token'),
  user: null,
  matters: [],
  tickets: [],
  receipts: [],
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
  queueViewMode: 'table',
  selectedTicketId: null,
  activeIssueTab: 'overview',
  canvasStages: [
    { id: 'intake', label: 'CPU Intake', owner: '@cpu', sla_hrs: 2 },
    { id: 'cpuboss', label: 'CPU Supervisor Verification', owner: '@supervisor', sla_hrs: 2 },
    { id: 'ingest', label: '9-Stage ESI Ingestion', owner: '@disco1', sla_hrs: 8 },
    { id: 'qa', label: 'Specialist QA Check', owner: '@disco2', sla_hrs: 4 },
    { id: 'coord', label: 'Coordinator Final Sign-Off', owner: '@coord1', sla_hrs: 2 },
  ],
};

const STAGE_PALETTE = [
  { id: 'intake', label: 'CPU Intake & Instructions', owner: '@cpu', sla_hrs: 2 },
  { id: 'scan', label: 'Physical Media Scan / OCR', owner: '@cpu', sla_hrs: 12 },
  { id: 'cpuboss', label: 'CPU Supervisor QC Check', owner: '@cpuboss', sla_hrs: 2 },
  { id: 'ingest', label: '9-Stage ESI Vault Ingestion', owner: '@disco1', sla_hrs: 8 },
  { id: 'image', label: 'TIFF Imaging & Slipsheeting', owner: '@disco1', sla_hrs: 8 },
  { id: 'tag', label: 'Production Set Tagging', owner: '@john', sla_hrs: 4 },
  { id: 'counsel_qc', label: 'Counsel Pre-Production QC', owner: '@lawyer', sla_hrs: 12 },
  { id: 'prod_run', label: 'Production Burn & Load Files', owner: '@john', sla_hrs: 6 },
  { id: 'qa', label: 'Specialist QA Verification', owner: '@disco2', sla_hrs: 4 },
  { id: 'coord', label: 'Coordinator Final Sign-Off', owner: '@coord1', sla_hrs: 2 },
];

const $ = (id) => document.getElementById(id);
const formatTaskId = (id) => String(id || '').replace(/^TKT-/i, '');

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

function formatUtc(iso) {
  if (!iso) return '—';
  return iso.replace('T', ' ').replace(/\.\d+(\+00:00|Z)$/, ' UTC').replace(/Z$/, ' UTC');
}

function statusClass(s) {
  if (s === 'Closed') return 'badge-closed';
  if (s === 'In Progress') return 'badge-progress';
  return 'badge-open';
}

function priorityBadge(p) {
  if (p === 'Court/SEC Deadline' || p === 'Critical Outage') return `<span class="badge badge-deadline">${escapeHtml(p)}</span>`;
  if (p === 'Rush / Same-Day') return `<span class="badge badge-rush">${escapeHtml(p)}</span>`;
  return `<span class="badge" style="background:#f3f4f6;color:#4b5563;">${escapeHtml(p || 'Standard')}</span>`;
}

function displayStatus(s) {
  return s === 'Closed' ? 'Completed' : (s || 'Open');
}

function ticketStageInfo(t) {
  let done = 0;
  if (t.phase_intake_by) done++;
  if (t.phase_cpuboss_by) done++;
  if (t.phase_execution_by) done++;
  if (t.phase_qa_by) done++;
  if (t.phase_coord_by) done++;
  let stageKey = 'intake';
  let stageLabel = 'CPU Intake / Supervisor QC';
  if (t.status === 'Closed') {
    stageKey = 'closed';
    stageLabel = 'Completed';
  } else if (t.phase_qa_by) {
    stageKey = 'coord';
    stageLabel = 'Coordinator Sign-Off';
  } else if (t.phase_execution_by) {
    stageKey = 'qa';
    stageLabel = 'Specialist QA (@disco2)';
  } else if (t.phase_cpuboss_by) {
    stageKey = 'exec';
    stageLabel = 'Execution (@disco1/@john)';
  }
  return { done, total: 5, pct: Math.round((done / 5) * 100), stageKey, stageLabel };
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
  requests: 'workspace', templates: 'workspace', clients: 'workspace',
  sows: 'accounting', billing: 'accounting', receipts: 'accounting',
};

let queueScrollTop = 0;
function switchTab(tabName, rail = tabRail[tabName] || tabName, ticketId = null) {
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
  $('issue-shell').classList.toggle('hidden', !ticketId);
  if (tabName === 'requests') requests.scrollTop = ticketId ? 0 : queueScrollTop;
}

function renderMatters() {
  const filter = $('filter-matter');
  const previous = filter.value;
  const options = state.matters
    .map((m) => `<option value="${escapeHtml(m.matter_code)}">#${escapeHtml(m.matter_code)} — ${escapeHtml(m.name)}</option>`)
    .join('');
  filter.innerHTML = `<option value="">All Matters (${state.matters.length})</option>` + options;
  if (state.matters.some((m) => m.matter_code === previous)) filter.value = previous;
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

function populateAssigneeDropdowns() {
  const eligible = state.directory.filter((u) => u.desk_access || u.discovery_access);
  const ntAssignee = $('nt-assignee');
  if (ntAssignee) {
    const previous = ntAssignee.value;
    ntAssignee.innerHTML = eligible
      .map(
        (u) => `<option value="${escapeHtml(u.email)}" ${u.email === 'disco1@tracerlegal.com' ? 'selected' : ''}>${escapeHtml(u.display_name)} (${escapeHtml(u.role)})</option>`
      )
      .join('');
    if (ticketDraft && previous) ntAssignee.value = previous;
  }
  const fAssignee = $('filter-assignee');
  if (fAssignee) {
    const prev = fAssignee.value;
    fAssignee.innerHTML =
      `<option value="">All Assignees</option>` +
      eligible.map((u) => `<option value="${escapeHtml(u.email)}">${escapeHtml(u.display_name)}</option>`).join('');
    fAssignee.value = prev;
  }
  const ntTpl = $('nt-template');
  if (ntTpl) {
    const previous = ntTpl.value;
    ntTpl.innerHTML =
      `<option value="">Custom / Ad-Hoc Request</option>` +
      state.templates.map((t) => `<option value="${escapeHtml(t.template_id)}">${escapeHtml(t.name)} (${escapeHtml(t.category)})</option>`).join('');
    if (ticketDraft && previous) ntTpl.value = previous;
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
      const svg = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${x.color}" stroke-width="20" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 70 70)" />`;
      offset += len;
      return svg;
    })
    .join('');
  el.innerHTML = `
    <svg width="140" height="140" viewBox="0 0 140 140" aria-hidden="true">
      <circle cx="70" cy="70" r="${r}" fill="none" stroke="#eef2f6" stroke-width="20" />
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

function renderPhaseCurve(containerId, points) {
  const el = $(containerId);
  if (!el) return;
  const w = 760;
  const h = 150;
  const padX = 56;
  const padY = 24;
  const maxVal = Math.max(...points.map((p) => p.val), 1);
  const stepX = (w - padX * 2) / Math.max(points.length - 1, 1);
  const coords = points.map((p, i) => ({
    x: padX + i * stepX,
    y: h - padY - (p.val / maxVal) * (h - padY * 2 - 14),
    label: p.label,
    val: p.val,
  }));
  let d = `M ${coords[0].x} ${coords[0].y}`;
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const curr = coords[i];
    const cx = (prev.x + curr.x) / 2;
    d += ` C ${cx} ${prev.y}, ${cx} ${curr.y}, ${curr.x} ${curr.y}`;
  }
  const area = `${d} L ${coords[coords.length - 1].x} ${h - padY} L ${coords[0].x} ${h - padY} Z`;
  el.innerHTML = `
    <svg viewBox="0 0 ${w} ${h + 22}" style="width:100%;height:auto;display:block;">
      <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="#e5e7eb" stroke-width="1" />
      <path d="${area}" fill="rgba(30, 64, 175, 0.08)" />
      <path d="${d}" fill="none" stroke="#1e40af" stroke-width="2.5" />
      ${coords
        .map(
          (pt) => `
          <circle cx="${pt.x}" cy="${pt.y}" r="4.5" fill="#1e40af" />
          <text x="${pt.x}" y="${pt.y - 10}" text-anchor="middle" font-size="11.5" font-weight="700" fill="#111827">${pt.val}</text>
          <text x="${pt.x}" y="${h + 4}" text-anchor="middle" font-size="11" fill="#64748b">${pt.label}</text>`
        )
        .join('')}
    </svg>
  `;
}

function renderDashboard() {
  const tickets = state.tickets;
  const openOnly = tickets.filter((t) => t.status === 'Open').length;
  const inProg = tickets.filter((t) => t.status === 'In Progress').length;
  const closedCount = tickets.filter((t) => t.status === 'Closed').length;
  const openCount = openOnly + inProg;
  const qaPending = tickets.filter((t) => t.status !== 'Closed' && (!t.phase_qa_by || !t.phase_coord_by)).length;
  const estRev = state.opsReport?.company_kpis?.total_estimated_revenue || 0;

  $('dash-kpis').innerHTML = `
    <div class="dash-kpi"><div class="dash-kpi-val">${state.sows.length}</div><div class="dash-kpi-lbl">Active Client SOWs</div><div class="dash-kpi-sub">Rate cards live</div></div>
    <div class="dash-kpi"><div class="dash-kpi-val">${state.matters.length}</div><div class="dash-kpi-lbl">Active Matters</div><div class="dash-kpi-sub">Synced with Discovery</div></div>
    <div class="dash-kpi"><div class="dash-kpi-val">${openCount}</div><div class="dash-kpi-lbl">Active Jobs</div><div class="dash-kpi-sub">${closedCount} completed</div></div>
    <div class="dash-kpi"><div class="dash-kpi-val">${qaPending}</div><div class="dash-kpi-lbl">Pending QA / Sign-Off</div><div class="dash-kpi-sub">5-stage workflow gate</div></div>
    <div class="dash-kpi"><div class="dash-kpi-val">$${Number(estRev).toLocaleString(undefined, { minimumFractionDigits: 2 })}</div><div class="dash-kpi-lbl">SOW-Backed Revenue</div><div class="dash-kpi-sub">PM margin tracking</div></div>
  `;

  renderSvgDonut('dash-status-donut', [
    { label: 'Open', val: openOnly, color: '#2563eb' },
    { label: 'In Progress', val: inProg, color: '#f59e0b' },
    { label: 'Closed / Verified', val: closedCount, color: '#10b981' },
  ]);

  const byAssignee = {};
  tickets.filter((t) => t.status !== 'Closed').forEach((t) => {
    byAssignee[t.assignee_email] = (byAssignee[t.assignee_email] || 0) + 1;
  });
  const palette = ['#1e40af', '#047857', '#0369a1', '#d97706', '#7c3aed', '#db2777'];
  renderSvgDonut(
    'dash-workload-donut',
    Object.entries(byAssignee).map(([email, val], idx) => ({
      label: email.split('@')[0],
      val,
      color: palette[idx % palette.length],
    }))
  );

  const stageCounts = { intake: 0, exec: 0, qa: 0, coord: 0, closed: 0 };
  tickets.forEach((t) => {
    const k = ticketStageInfo(t).stageKey;
    stageCounts[k] = (stageCounts[k] || 0) + 1;
  });
  renderPhaseCurve('dash-phase-curve', [
    { label: '1. CPU Intake / Supervisor', val: stageCounts.intake },
    { label: '2. Execution / Imaging', val: stageCounts.exec },
    { label: '3. Specialist QA', val: stageCounts.qa },
    { label: '4. Coordinator QC', val: stageCounts.coord },
    { label: '5. Closed', val: stageCounts.closed },
  ]);

  const tbody = $('dash-recent-tbody');
  tbody.innerHTML = tickets.slice(0, 8).length
    ? tickets
        .slice(0, 8)
        .map((t) => {
          const st = ticketStageInfo(t);
          return `<tr data-open-tkt="${t.ticket_id}" style="cursor:pointer;">
            <td><strong>${formatTaskId(t.ticket_id)}</strong></td>
            <td>${escapeHtml(t.title)}</td>
            <td>#${escapeHtml(t.matter_code)}</td>
            <td>${priorityBadge(t.priority)}</td>
            <td><span class="avatar-chip"><span class="avatar-dot">${initials(t.assignee_email)}</span>${escapeHtml(t.assignee_email)}</span></td>
            <td>${st.stageLabel} (${st.done}/${st.total})</td>
            <td><span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="7" class="muted">No service requests yet. Click "+ New Service Request" to launch a workflow.</td></tr>`;

  tbody.querySelectorAll('tr[data-open-tkt]').forEach((row) => {
    row.addEventListener('click', () => openTicketIssue(row.dataset.openTkt));
  });
}

function getFilteredTickets() {
  const q = ($('filter-search')?.value || '').trim().toLowerCase();
  const matter = $('filter-matter').value;
  const st = $('filter-status')?.value || '';
  const cat = $('filter-category')?.value || '';
  const pri = $('filter-priority')?.value || '';
  const asg = $('filter-assignee')?.value || '';
  return state.tickets.filter((t) => {
    if (matter && t.matter_code !== matter) return false;
    if (state.activeQuickView === 'active' && t.status === 'Closed') return false;
    if (state.activeQuickView === 'closed' && t.status !== 'Closed') return false;
    if (state.activeQuickView === 'mine' && t.assignee_email !== state.user?.email) return false;
    if (state.activeQuickView === 'qa' && (t.status === 'Closed' || (t.phase_qa_by && t.phase_coord_by))) return false;
    if (state.activeQuickView === 'deadline' && t.priority !== 'Court/SEC Deadline') return false;
    if (st && t.status !== st) return false;
    if (cat && t.category !== cat) return false;
    if (pri && t.priority !== pri) return false;
    if (asg && t.assignee_email !== asg) return false;
    if (q) {
      const hay = `${t.ticket_id} ${t.title} ${t.matter_code} ${t.carrier_tracking} ${t.evidence_seal_no} ${t.billing_code} ${t.box_id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderQueue() {
  const filtered = getFilteredTickets();
  if (state.selectedTicketId) renderCompactQueue(filtered);
  $('badge-requests').textContent = state.tickets.length;

  // Table View
  const tbody = $('queue-tbody');
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No service requests match the current filters.</td></tr>`;
  } else {
    tbody.innerHTML = filtered
      .map((t) => {
        const st = ticketStageInfo(t);
        return `<tr data-open-tkt="${t.ticket_id}">
          <td><strong>${formatTaskId(t.ticket_id)}</strong></td>
          <td>
            <div style="font-weight:600;color:var(--text);">${escapeHtml(t.title)}</div>
            <div class="muted" style="font-size:11.5px;">Matter #${escapeHtml(t.matter_code)} · ${escapeHtml(t.receipt_count)} receipt${t.receipt_count === 1 ? '' : 's'}${t.box_id ? ` · Box ${escapeHtml(t.box_id)}` : ''}</div>
          </td>
          <td>${t.category}</td>
          <td>${priorityBadge(t.priority)}</td>
          <td><span class="avatar-chip"><span class="avatar-dot">${initials(t.assignee_email)}</span>${escapeHtml(t.assignee_email)}</span></td>
          <td>
            <div class="prog-wrap">
              <div class="prog-bar"><div class="prog-fill ${st.done === 5 ? 'done' : ''}" style="width:${st.pct}%"></div></div>
              <span style="font-size:11.5px;font-weight:600;">${st.done}/5</span>
            </div>
          </td>
          <td>${t.due_date || '—'}</td>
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

  // Kanban View
  const cols = [
    { key: 'intake', title: '1. CPU Intake & Supervisor QC' },
    { key: 'exec', title: '2. Execution / Imaging' },
    { key: 'qa', title: '3. Specialist QA (@disco2)' },
    { key: 'coord', title: '4. Coordinator (@coord1)' },
    { key: 'closed', title: '5. Completed' },
  ];
  const kb = $('queue-kanban-wrap');
  kb.innerHTML = cols
    .map((c) => {
      const items = filtered.filter((t) => ticketStageInfo(t).stageKey === c.key);
      return `<div class="kanban-col">
        <div class="kanban-col-head"><span>${c.title}</span><span class="nav-badge">${items.length}</span></div>
        ${items
          .map(
            (t) => `<div class="kanban-card" data-open-tkt="${t.ticket_id}">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <strong style="font-size:12px;color:var(--indigo);">${formatTaskId(t.ticket_id)}</strong>
                ${priorityBadge(t.priority)}
              </div>
              <div style="font-weight:600;font-size:13px;margin-bottom:6px;">${escapeHtml(t.title)}</div>
              <div class="muted" style="font-size:11.5px;">#${escapeHtml(t.matter_code)} · ${escapeHtml(t.category)}</div>
              <div class="muted" style="font-size:11.5px;margin-top:4px;">Assignee: ${escapeHtml(t.assignee_email)}</div>
            </div>`
          )
          .join('')}
      </div>`;
    })
    .join('');
  kb.querySelectorAll('.kanban-card[data-open-tkt]').forEach((card) => {
    card.addEventListener('click', () => {
      if (window.getSelection && window.getSelection().toString().trim().length > 0) return;
      openTicketIssue(card.dataset.openTkt);
    });
  });
}

function renderCompactQueue(tickets) {
  $('compact-ticket-count').textContent = tickets.length.toLocaleString();
  const list = $('compact-ticket-list');
  list.innerHTML = tickets.map(t => `
    <button type="button" data-open-tkt="${escapeHtml(t.ticket_id)}" aria-controls="issue-shell">
      <span class="compact-ticket-meta">
        <strong>#${escapeHtml(formatTaskId(t.ticket_id))}</strong>
        <span class="badge ${statusClass(t.status)}">${escapeHtml(displayStatus(t.status))}</span>
      </span>
      <span class="compact-ticket-title">${escapeHtml(t.title)}</span>
      <span class="compact-ticket-matter">${escapeHtml(t.matter_code)} · ${escapeHtml(t.category)}</span>
    </button>`).join('') || '<p class="muted">No tickets match the current filters.</p>';
  selectCompactTicket();
}

function selectCompactTicket() {
  const list = $('compact-ticket-list');
  list.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const active = list.querySelector(`[data-open-tkt="${CSS.escape(state.selectedTicketId)}"]`);
  active?.setAttribute('aria-current', 'true');
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

$('compact-ticket-list').addEventListener('click', event => {
  const row = event.target.closest('[data-open-tkt]');
  if (row) openTicketIssue(row.dataset.openTkt);
});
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
  try { sessionStorage.setItem('tracer_desk_open_tabs', JSON.stringify(openTicketTabs)); } catch {}
}

function renderOpenTicketTabs(activeTicketId = null) {
  const host = $('open-ticket-tabs');
  const hadFocus = host.contains(document.activeElement);
  host.innerHTML = openTicketTabs
    .map((tid) => {
      const t = (state.tickets || []).find((x) => x.ticket_id === tid);
      const label = escapeHtml('#' + formatTaskId(tid) + (t?.title ? ' · ' + t.title : ''));
      const isAct = activeTicketId === tid;
      return `
        <div class="chrome-ticket-tab ${isAct ? 'active' : ''}" draggable="true" data-tab-tid="${escapeHtml(tid)}" title="${label}">
          <button type="button" class="chrome-tab-label" aria-controls="issue-shell" ${isAct ? 'aria-current="page"' : ''}>${label}</button>
          <button type="button" class="chrome-tab-x" data-close-tid="${escapeHtml(tid)}" aria-label="Close ticket #${escapeHtml(formatTaskId(tid))}">&times;</button>
        </div>`;
    })
    .join('');

  const active = host.querySelector('.chrome-ticket-tab.active');
  active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (hadFocus) (active?.querySelector('.chrome-tab-label') || host.querySelector('.chrome-tab-label') ||
    document.querySelector('.wtab.active, .rail-btn.active'))?.focus({ preventScroll: true });
  host.querySelectorAll('.chrome-ticket-tab').forEach((tab) => {
    const tid = tab.dataset.tabTid;
    tab.addEventListener('click', (e) => {
      if (e.target.closest('.chrome-tab-x')) return;
      openTicketIssue(tid);
    });
    tab.addEventListener('dragstart', (e) => {
      dragTicketTabId = tid;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tid);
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
      if (!src || src === tid) return;
      const from = openTicketTabs.indexOf(src);
      const to = openTicketTabs.indexOf(tid);
      if (from === -1 || to === -1) return;
      const [moved] = openTicketTabs.splice(from, 1);
      openTicketTabs.splice(to, 0, moved);
      persistOpenTicketTabs();
      renderOpenTicketTabs(state.selectedTicketId);
    });
  });

  host.querySelectorAll('.chrome-tab-x').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const closeId = btn.dataset.closeTid;
      const idx = openTicketTabs.indexOf(closeId);
      if (idx !== -1) openTicketTabs.splice(idx, 1);
      persistOpenTicketTabs();
      if (state.selectedTicketId === closeId) {
        const nextId = openTicketTabs[Math.min(idx, openTicketTabs.length - 1)] || null;
        if (nextId) {
          openTicketIssue(nextId);
        } else {
          renderOpenTicketTabs(null);
          switchTab('requests');
        }
      } else {
        renderOpenTicketTabs(state.selectedTicketId);
      }
    });
  });
}

async function openTicketIssue(ticketId) {
  if (ticketId === state.selectedTicketId) return;
  const wasOpen = Boolean(state.selectedTicketId);
  if (!openTicketTabs.includes(ticketId)) {
    openTicketTabs.push(ticketId);
    persistOpenTicketTabs();
  }
  switchTab('requests', 'workspace', ticketId);
  if (wasOpen) selectCompactTicket();
  else renderCompactQueue(getFilteredTickets());
  $('ticket-detail').textContent = 'Loading ticket...';
  $('issue-shell').scrollTop = 0;
  renderOpenTicketTabs(ticketId);
  await renderTicketDetail();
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

  const linkedReceipts = state.receipts.filter(
    (r) => r.ticket_id === t.ticket_id || r.reference_ticket_id === t.ticket_id
  );
  const comments = await api(`/api/tickets/${t.ticket_id}/comments`).catch(() => []);
  if (renderId !== ticketRenderId || state.selectedTicketId !== t.ticket_id) return;
  let checklist = [];
  try {
    checklist = JSON.parse(t.sec_checklist_json || '[]');
  } catch {}

  const assigneeOpts = state.directory
    .map(
      (u) => `<option value="${escapeHtml(u.email)}" ${u.email === t.assignee_email ? 'selected' : ''}>${escapeHtml(u.display_name)}</option>`
    )
    .join('');

  const approvalHtml =
    t.approval_status === 'Pending Approval'
      ? `<div class="approval-banner approval-pending">
          <div><strong>Two-Person QC Gate Required:</strong> Discovery execution is locked until Lead Counsel / QC signs off.</div>
          <button type="button" id="approve-ticket-btn" class="btn-primary btn-sm">Approve &amp; Authorize</button>
        </div>`
      : t.approval_status === 'Approved'
      ? `<div class="approval-banner approval-approved">
          <div><strong>Authorized for Discovery Execution:</strong> Approved by <strong>${t.approved_by}</strong> at <code>${formatUtc(t.approved_at)}</code></div>
        </div>`
      : '';

  const checklistHtml = checklist.length
    ? `<div class="checklist-box">
        <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;color:var(--indigo);margin-bottom:6px;">S.E.C. Data Delivery Standards Pre-Flight Checklist</div>
        ${checklist
          .map(
            (item, idx) => `<label class="checklist-row">
              <input type="checkbox" data-chk-idx="${idx}" ${item.done ? 'checked' : ''} />
              <span>${item.label}</span>
            </label>`
          )
          .join('')}
      </div>`
    : '';

  const resolvedMatter = state.matters.find((m) => String(m.matter_code) === String(t.matter_code));
  const resolvedClientName = t.client_name || resolvedMatter?.client || '—';
  const clientSlug = (resolvedClientName || 'client').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'client';
  const rawTracking = (t.carrier_tracking || '').trim();
  const isDirectPath = /^([/\\]|[A-Za-z]:[\\/])/.test(rawTracking);
  const dropSlug = (rawTracking && rawTracking !== 'Electronic' && !isDirectPath) ? rawTracking : `TASK-${formatTaskId(t.ticket_id)}`;
  const rawPath = t.source_file_path || (isDirectPath ? rawTracking : `/tracer-ftp/clients/${clientSlug}/Matter_${t.matter_code || '0000'}/${dropSlug}/01_PREP_WORKSPACE/`);
  const resolvedFilePath = rawPath.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(rawPath)
    ? rawPath
    : `\\\\tracer-vault.internal${rawPath.replace(/\//g, '\\')}`;
  const isPhysicalMedia = t.media_type && t.media_type !== 'Electronic Drop';
  if (state.activeIssueTab === 'overview' && !isPhysicalMedia) {
    state.activeIssueTab = 'receipts';
  }

  const workflowSegments = [
    { key: 'intake', label: '1. Intake', owner: 'CPU', doneBy: t.phase_intake_by },
    { key: 'cpuboss', label: '2. Spec Check', owner: 'CPU Sup', doneBy: t.phase_cpuboss_by },
    { key: 'execution', label: '3. Ingestion', owner: 'Discovery', doneBy: t.phase_execution_by },
    { key: 'qa', label: '4. QA Check', owner: 'QA', doneBy: t.phase_qa_by },
    { key: 'coord', label: '5. Release', owner: 'PM / Coord', doneBy: t.phase_coord_by },
  ];
  const nextPendingStage = workflowSegments.find((s) => !s.doneBy);
  const allStagesComplete = !nextPendingStage;
  const assigneeUser = state.directory.find((u) => u.email === t.assignee_email);
  const assigneeDisplay = assigneeUser ? assigneeUser.display_name : (t.assignee_email || 'Unassigned');

  panel.innerHTML = `
    <div class="issue-topbar" style="position:relative;">
      <div class="brand-row">
        <span class="badge badge-open" style="font-size:12.5px;">#${formatTaskId(t.ticket_id)}</span>
        <span class="muted">${escapeHtml(resolvedClientName)} · Matter #${escapeHtml(t.matter_code)} · ${escapeHtml(t.category)}</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <span class="badge" style="background:#f1f5f9;color:#334155;border:1px solid #cbd5e1;font-weight:600;">Assigned: ${assigneeDisplay}</span>
        ${priorityBadge(t.priority)}
        <span class="badge ${statusClass(t.status)}">${displayStatus(t.status)}</span>
        <button type="button" id="ticket-props-toggle-btn" class="btn-secondary btn-sm" title="Edit Ticket Properties" style="display:inline-flex;align-items:center;gap:6px;font-weight:600;">
          <span style="font-size:15px;line-height:1;">&#9776;</span>
          <span>Properties</span>
        </button>
      </div>

      <!-- Collapsible Three-Bar Ticket Properties Popover (Closed by Default) -->
      <div id="ticket-props-menu" class="hidden" style="position:absolute;top:calc(100% + 8px);right:0;width:320px;background:#ffffff;border:1px solid #cbd5e1;border-radius:10px;box-shadow:0 12px 32px rgba(15,23,42,0.16);padding:16px;z-index:80;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;">
          <strong style="font-size:12.5px;text-transform:uppercase;letter-spacing:0.04em;color:#0f172a;">Ticket Properties</strong>
          <button type="button" id="ticket-props-close-btn" style="background:none;border:none;font-size:18px;line-height:1;color:#64748b;cursor:pointer;padding:2px 6px;" title="Close">&times;</button>
        </div>
        <div class="inspector-row">
          <label><span>Status</span>
            <select id="status-select">
              <option value="Open" ${t.status === 'Open' ? 'selected' : ''}>Open</option>
              <option value="In Progress" ${t.status === 'In Progress' ? 'selected' : ''}>In Progress</option>
              <option value="Closed" ${t.status === 'Closed' ? 'selected' : ''}>Completed</option>
            </select>
          </label>
        </div>
        <div class="inspector-row">
          <label><span>Priority</span>
            <select id="priority-select">
              <option ${t.priority === 'Standard' ? 'selected' : ''}>Standard</option>
              <option ${t.priority === 'Rush / Same-Day' ? 'selected' : ''}>Rush / Same-Day</option>
              <option ${t.priority === 'Court/SEC Deadline' ? 'selected' : ''}>Court/SEC Deadline</option>
            </select>
          </label>
        </div>
        <div class="inspector-row">
          <label><span>Assignee</span>
            <select id="assignee-select">${assigneeOpts}</select>
          </label>
        </div>
        <div class="inspector-row">
          <label><span>SLA Due Date</span>
            <input id="due-select" type="date" value="${t.due_date || ''}" />
          </label>
        </div>
        <div style="margin-top:14px;padding-top:10px;border-top:1px solid #e2e8f0;">
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;margin-bottom:6px;">Chain-of-Custody &amp; Billing</div>
          <div class="inspector-kv"><span class="muted">Reporter</span><strong>${escapeHtml(t.requester_email)}</strong></div>
          <div class="inspector-kv"><span class="muted">Billing Code</span><code>${escapeHtml(t.billing_code || '—')}</code></div>
          <div class="inspector-kv"><span class="muted">Carrier / Drop</span><span>${escapeHtml(t.carrier_tracking || '—')}</span></div>
          <div class="inspector-kv"><span class="muted">Seal #</span><span>${escapeHtml(t.evidence_seal_no || '—')}</span></div>
          <div class="inspector-kv"><span class="muted">HSM Key Ref</span><code>${t.hsm_key_ref || '—'}</code></div>
          <div class="inspector-kv"><span class="muted">Created</span><span>${formatUtc(t.created_at)}</span></div>
        </div>
      </div>
    </div>

    <h2 class="issue-heading">${escapeHtml(t.title)}</h2>
    <p class="issue-description">${escapeHtml(t.description)}</p>
    <div id="ticket-detail-error" class="alert-error hidden"></div>

    <!-- Segment 1: Standard eDiscovery Processing & Chain-of-Custody Specifications (Always Visible, Read-Only) -->
    <div class="card" style="margin-bottom:14px;background:#f8fafc;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
        <strong style="font-size:12.5px;text-transform:uppercase;letter-spacing:0.04em;color:#0f172a;">Processing &amp; Chain-of-Custody Specifications</strong>
        <span class="badge badge-open">${escapeHtml(t.category || 'Ingestion')} · Matter #${escapeHtml(t.matter_code || '—')}</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,max(124px,22%)),1fr));gap:10px;font-size:12px;">
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Client / Matter</div><strong>${escapeHtml(resolvedClientName)} · #${escapeHtml(t.matter_code || '—')}</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Source Media / Drop</div><strong>${t.media_type || 'Electronic Drop'}</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;min-width:0;overflow-wrap:anywhere;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Tracking / Seal / Box</div><strong>${isDirectPath ? 'Direct File Path' : escapeHtml(t.carrier_tracking || 'Electronic')} / ${escapeHtml(t.evidence_seal_no || 'N/A')}</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">SOW Billing Code</div><strong><code>${escapeHtml(t.billing_code || 'SOW-STD')}</code></strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Target Time Zone</div><strong>UTC (Normalized)</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Dedupe &amp; De-NIST</div><strong>Global · NIST NSRL ON</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">OCR &amp; Hidden Content</div><strong>Auto-OCR · Preserve Hidden</strong></div>
        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;text-transform:uppercase;">Exception &amp; Publish Gate</div><strong>Quarantine · Hold for QA</strong></div>
      </div>
      <div style="margin-top:10px;background:#fff;border:1px solid #cbd5e1;border-radius:6px;padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="min-width:0;flex:1;">
          <div class="muted" style="font-size:10.5px;text-transform:uppercase;margin-bottom:2px;">Source File Path / Staging Location</div>
          <code id="ticket-source-path" style="font-size:12px;color:#0f172a;word-break:break-all;">${escapeHtml(resolvedFilePath)}</code>
        </div>
        <button type="button" id="copy-source-path-btn" class="btn-secondary btn-sm" style="flex-shrink:0;">Copy Path</button>
      </div>
    </div>

    <!-- Segment 2: Always-Visible Workflow Stages + Ticket-Level Sign-Off (Actionable Buttons, Zero Checklists) -->
    <div class="card" style="margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
        <div>
          <strong style="font-size:12.5px;text-transform:uppercase;letter-spacing:0.04em;color:#0f172a;">Ticket Stage Progress &amp; Sign-Off</strong>
          <div class="muted" style="font-size:12px;">All stage details remain visible for audit transparency. Use the action buttons to advance or sign off the ticket.</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          ${
            !allStagesComplete
              ? `<button type="button" id="advance-next-stage-btn" class="btn-secondary btn-sm" data-phase="${nextPendingStage.key}">Advance to ${nextPendingStage.label}</button>
                 <button type="button" id="signoff-whole-ticket-btn" class="btn-primary btn-sm">Approve &amp; Sign Off Ticket</button>`
              : `<span class="badge badge-closed" style="font-size:12px;padding:6px 12px;">Ticket Signed Off &amp; Complete</span>`
          }
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(130px,100%),1fr));gap:8px;">
        ${workflowSegments
          .map((st) => {
            const isDone = Boolean(st.doneBy);
            const isCurrent = nextPendingStage && nextPendingStage.key === st.key;
            return `<div style="border:1px solid ${isDone ? '#86efac' : isCurrent ? '#3b82f6' : '#e2e8f0'};background:${isDone ? '#f0fdf4' : isCurrent ? '#eff6ff' : '#f8fafc'};border-radius:8px;padding:10px 12px;">
              <div style="font-size:12px;font-weight:700;color:#0f172a;margin-bottom:4px;">${st.label}</div>
              <div class="muted" style="font-size:11px;margin-bottom:6px;">Role: ${st.owner}</div>
              ${
                isDone
                  ? `<div style="font-size:11px;color:#15803d;font-weight:600;word-break:break-all;">Signed: ${st.doneBy}</div>`
                  : isCurrent
                  ? `<div style="font-size:11px;color:#1d4ed8;font-weight:600;">Active Stage</div>`
                  : `<div style="font-size:11px;color:#94a3b8;">Pending</div>`
              }
            </div>`;
          })
          .join('')}
      </div>
    </div>

    ${approvalHtml}

    <div class="issue-layout" style="display:block;">
      <!-- FULL-WIDTH MAIN WORKSPACE -->
      <div class="issue-main">
        <div class="card">
          <div class="issue-tabs">
            <button type="button" class="issue-tab ${state.activeIssueTab === 'receipts' ? 'active' : ''}" data-itab="receipts">Processing Receipts (${linkedReceipts.length})</button>
            <button type="button" class="issue-tab ${state.activeIssueTab === 'activity' ? 'active' : ''}" data-itab="activity">Activity &amp; Notes (${comments.length})</button>
            ${
              isPhysicalMedia
                ? `<button type="button" class="issue-tab ${state.activeIssueTab === 'overview' ? 'active' : ''}" data-itab="overview">Physical Media Conversion</button>`
                : ''
            }
          </div>

          ${
            isPhysicalMedia
              ? `<div id="itab-overview" class="${state.activeIssueTab === 'overview' ? '' : 'hidden'}">
                  <div class="conv-box">
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                      <strong style="font-size:12px;text-transform:uppercase;color:#0369a1;">Physical-to-Scanned Media Tracking</strong>
                      <span class="badge ${t.conversion_stage === 'QC Verified' ? 'badge-closed' : 'badge-open'}">${t.conversion_stage || 'Received'}</span>
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(120px,100%),1fr));gap:10px;font-size:12.5px;">
                      <div><span class="muted">Media Type:</span> <strong>${t.media_type}</strong></div>
                      <div><span class="muted">Box / Media ID:</span> <strong>${escapeHtml(t.box_id || '—')}</strong></div>
                      <div><span class="muted">Pages Scanned:</span> <strong>${t.pages_scanned || 0}</strong></div>
                      <div><span class="muted">Images Created:</span> <strong>${t.images_created || 0}</strong></div>
                    </div>
                  </div>
                </div>`
              : ''
          }

          <div id="itab-receipts" class="${state.activeIssueTab === 'receipts' ? '' : 'hidden'}">
            ${
              linkedReceipts.length === 0
                ? `<div class="empty-box">No Discovery jobs have been executed under <strong>${t.ticket_id}</strong> yet.</div>`
                : linkedReceipts
                    .map(
                      (r) => `<div class="receipt-mini">
                        <div style="display:flex;justify-content:space-between;font-weight:600;">
                          <span>${r.receipt_id} · ${r.kind}</span>
                          <span class="badge badge-closed">${r.status}</span>
                        </div>
                        <div class="muted" style="font-size:12px;">Operator: ${r.operator_email} · ${formatUtc(r.completed_at)}</div>
                        <div style="margin-top:4px;">Processed: <strong>${r.documents_processed}</strong> · Deduped: <strong>${r.documents_deduplicated}</strong> · De-NIST: <strong>${r.documents_denisted || 0}</strong> · Raw: <strong>${formatBytes(r.raw_bytes)}</strong></div>
                      </div>`
                    )
                    .join('')
            }
          </div>

          <div id="itab-activity" class="${state.activeIssueTab === 'activity' ? '' : 'hidden'}">
            <div>
              ${
                comments.length === 0
                  ? `<div class="muted" style="font-size:12.5px;margin-bottom:10px;">No activity notes yet.</div>`
                  : comments
                      .map(
                        (c) => `<div class="comment-item">
                          <div class="comment-head">
                            <span><strong>${c.author_name}</strong> <span class="muted">(${c.author_email})</span></span>
                            <span class="comment-ts">${formatUtc(c.created_at)}</span>
                          </div>
                          <div>${escapeHtml(c.body)}</div>
                        </div>`
                      )
                      .join('')
              }
            </div>
            <form id="comment-form" class="comment-form">
              <input id="comment-input" type="text" placeholder="Add timestamped chain-of-custody or operational note..." required />
              <button type="submit" class="btn-secondary">Post</button>
            </form>
          </div>
        </div>
      </div>
    </div>
  `;

  $('copy-source-path-btn')?.addEventListener('click', async () => {
    const btn = $('copy-source-path-btn');
    try {
      await navigator.clipboard.writeText(resolvedFilePath);
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy Path'; }, 1500);
    } catch {}
  });
  $('ticket-props-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('ticket-props-menu')?.classList.toggle('hidden');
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
  panel.querySelectorAll('.issue-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeIssueTab = btn.dataset.itab;
      renderTicketDetail();
    });
  });
  $('status-select').addEventListener('change', async (e) => {
    const errEl = $('ticket-detail-error');
    errEl.classList.add('hidden');
    try {
      await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) });
      await refreshData();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      e.target.value = t.status;
    }
  });
  $('priority-select').addEventListener('change', async (e) => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ priority: e.target.value }) });
    await refreshData();
  });
  $('due-select').addEventListener('change', async (e) => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ due_date: e.target.value }) });
    await refreshData();
  });
  $('assignee-select').addEventListener('change', async (e) => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ assignee_email: e.target.value }) });
    await refreshData();
  });
  panel.querySelectorAll('button[data-phase]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/tickets/${t.ticket_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ complete_phase: btn.dataset.phase }),
      });
      await refreshData();
    });
  });
  $('signoff-whole-ticket-btn')?.addEventListener('click', async () => {
    const remaining = workflowSegments.filter((s) => !s.doneBy);
    for (const st of remaining) {
      await api(`/api/tickets/${t.ticket_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ complete_phase: st.key }),
      });
    }
    if (t.approval_status === 'Pending Approval') {
      await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ approve: true }) });
    }
    await refreshData();
  });
  $('approve-ticket-btn')?.addEventListener('click', async () => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ approve: true }) });
    await refreshData();
  });
  panel.querySelectorAll('input[data-chk-idx]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const idx = Number(cb.dataset.chkIdx);
      checklist[idx].done = cb.checked;
      await api(`/api/tickets/${t.ticket_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ sec_checklist_json: JSON.stringify(checklist) }),
      });
      await refreshData();
    });
  });
  $('comment-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = $('comment-input').value.trim();
    if (!body) return;
    await api(`/api/tickets/${t.ticket_id}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    await renderTicketDetail();
  });
}

// ===== DRAG-AND-DROP WORKFLOW TEMPLATE BUILDER =====
function renderWorkflowBuilder() {
  if ($('badge-templates')) $('badge-templates').textContent = state.templates.length;
  const pal = $('stage-palette');
  if (pal) {
    pal.innerHTML = STAGE_PALETTE.map(
      (s, idx) => `
      <div class="palette-item" draggable="true" data-pal-idx="${idx}">
        <div><strong>${s.label}</strong><small>${s.owner} · ${s.sla_hrs}h SLA</small></div>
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
            <input type="text" value="${s.label}" data-edit-lbl="${idx}" />
            <input type="text" value="${s.owner}" data-edit-own="${idx}" />
            <input type="number" min="1" value="${s.sla_hrs}" data-edit-sla="${idx}" title="SLA Hours" />
            <button type="button" class="btn-ghost-sm" data-rm-c="${idx}">✕</button>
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
      dz.querySelectorAll('input[data-edit-sla]').forEach((inp) => {
        inp.addEventListener('change', () => { state.canvasStages[Number(inp.dataset.editSla)].sla_hrs = Number(inp.value) || 2; });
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
        let stages = [];
        try { stages = JSON.parse(tpl.stages_json || '[]'); } catch {}
        return `<div class="tpl-card">
          <div class="tpl-card-head">
            <strong style="font-size:13px;">${escapeHtml(tpl.name)}</strong>
            <button type="button" class="btn-ghost-sm" data-load-tpl="${tpl.template_id}">Load</button>
          </div>
          <div class="muted" style="font-size:11.5px;">${tpl.category} · ${stages.length} stages</div>
          <div class="tpl-stage-chips">${stages.map((s) => `<span class="tpl-chip">${s.label} (${s.owner})</span>`).join('')}</div>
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
        try { state.canvasStages = JSON.parse(tpl.stages_json || '[]'); } catch {}
        renderWorkflowBuilder();
      });
    });
  }
}

function renderReceiptsTable() {
  const list = state.receipts;
  $('badge-receipts').textContent = state.receipts.length;
  const tbody = $('receipts-tbody');
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No operational receipts received yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map(
      (r) => `
      <tr>
        <td><strong>${r.receipt_id}</strong></td>
        <td>${r.kind}</td>
        <td><code>${r.ticket_id}</code></td>
        <td>${r.reference_ticket_id || '—'}</td>
        <td>#${escapeHtml(r.matter_code)}</td>
        <td>${r.operator_email}</td>
        <td><span class="badge badge-closed">${r.status}</span></td>
        <td>${r.documents_processed} proc / ${r.documents_deduplicated} dup / ${r.exceptions_quarantined} exc · ${formatBytes(r.raw_bytes)}</td>
      </tr>`
    )
    .join('');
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
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No Client SOW agreements created yet. Accounts Receivable (@bruce) can create one above.</td></tr>`;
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

function renderOperationsReport() {
  renderOpsWeeklyChanges();
  const rep = state.opsReport;
  if (!rep || !$('ops-kpis')) return;
  const k = rep.company_kpis;
  $('ops-kpis').innerHTML = `
    <div class="billing-kpi"><div class="billing-kpi-val">$${Number(k.total_estimated_revenue || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}</div><div class="billing-kpi-lbl">Est. Billable Revenue (SOW-Backed)</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${k.closed_tickets} / ${k.total_tickets}</div><div class="billing-kpi-lbl">Tickets Completed / Total</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${k.qa_signed_tickets} QA · ${k.coord_signed_tickets} Coord</div><div class="billing-kpi-lbl">Mandatory QA Sign-Offs</div></div>
    <div class="billing-kpi"><div class="billing-kpi-val">${k.total_pages_scanned.toLocaleString()} pgs · ${k.active_sows} SOWs</div><div class="billing-kpi-lbl">Physical Scans &amp; Active SOWs</div></div>
  `;

  renderBarChart(
    'ops-revenue-chart',
    [
      { label: 'Ingestion Processing', val: k.estimated_ingestion_revenue || 0 },
      { label: 'Monthly Vault Hosting', val: k.estimated_hosting_revenue || 0 },
      { label: 'Physical Scan / OCR Conversion', val: k.estimated_conversion_revenue || 0 },
      { label: 'Production Deliverables', val: k.estimated_production_revenue || 0 },
    ],
    (v) => `$${Number(v).toFixed(2)}`
  );

  renderBarChart(
    'ops-employee-chart',
    (rep.employee_daily_stats || []).map((e) => ({ label: `${e.actor_name} (${e.actor_role})`, val: e.total_actions })),
    (v) => `${v} actions`
  );

  $('ops-employees-tbody').innerHTML = (rep.employee_daily_stats || []).length
    ? rep.employee_daily_stats
        .map(
          (e) => `
          <tr>
            <td><strong>${e.actor_name}</strong><div class="muted" style="font-size:11.5px;">${e.actor_email}</div></td>
            <td>${e.actor_role}</td>
            <td>${e.tickets_created}</td>
            <td>${e.phases_signed}</td>
            <td>${e.conversion_updates}</td>
            <td>${e.receipts_processed}</td>
            <td>${e.tickets_closed}</td>
            <td><code>${formatUtc(e.last_active_utc)}</code></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="8" class="muted">No employee activity recorded.</td></tr>`;

  $('ops-profit-tbody').innerHTML = (rep.matter_profitability || []).length
    ? rep.matter_profitability
        .map(
          (m) => `
          <tr>
            <td><strong>#${escapeHtml(m.matter_code)} · ${escapeHtml(m.matter_name)}</strong></td>
            <td>${escapeHtml(m.client)}</td>
            <td><code>${m.sow_id}</code></td>
            <td>${m.ticket_count}</td>
            <td>${m.pages_scanned.toLocaleString()}</td>
            <td>$${(m.ingestion_revenue + m.hosting_revenue).toFixed(2)}</td>
            <td>$${(m.conversion_revenue + m.production_revenue).toFixed(2)}</td>
            <td><strong>$${m.total_revenue.toFixed(2)}</strong></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="8" class="muted">No matters synced yet.</td></tr>`;

  const clientActivity = (rep.recent_activity || []).filter((a) => !a.action_type?.startsWith('IT_'));
  $('ops-activity-tbody').innerHTML = clientActivity.length
    ? clientActivity
        .map(
          (a) => `
          <tr>
            <td><code>${formatUtc(a.created_at)}</code></td>
            <td><strong>${a.actor_name}</strong></td>
            <td><span class="badge badge-open">${a.action_type}</span></td>
            <td>${a.ticket_id || (a.matter_code ? '#' + a.matter_code : '—')}</td>
            <td>${escapeHtml(a.summary)}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted">No activity events recorded.</td></tr>`;
}

function getClientExtras(key) {
  try { return JSON.parse(localStorage.getItem(`tracer_client_extra_${(key || '').toLowerCase()}`) || '{}'); } catch { return {}; }
}


function openClientDetailModal(c) {
  const ex = { ...getClientExtras(c.firm_domain || c.name), ...c.onboarding };
  const linkedMatters = (state.matters || []).filter((m) => (m.client || '').toLowerCase() === (c.name || '').toLowerCase());
  $('client-detail-title').textContent = `${c.name} (${c.client_id})`;
  $('client-detail-sub').textContent = `${ex.org_type || 'Law Firm / Client Organization'} · SFTP Domain: /${c.firm_domain}/`;
  $('client-detail-body').innerHTML = `
    <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#1d4ed8;margin:0 0 8px;">1. Organization &amp; Legal Entity</div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px;margin-bottom:16px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Client ID</div><strong>${escapeHtml(c.client_id)}</strong></div>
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
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Default Hosting Rate</div><strong>$${escapeHtml(ex.host_rate || '18.00')} / GB / Mo</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;"><div class="muted" style="font-size:10.5px;">Default PO / Matter Prefix</div><strong>${escapeHtml(ex.po_prefix || '—')}</strong></div>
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
        <td><strong>${escapeHtml(c.client_id)}</strong></td>
        <td><strong>${escapeHtml(c.name)}</strong><div class="muted" style="font-size:11.5px;">${escapeHtml(c.billing_address || '')}</div></td>
        <td><code>/${escapeHtml(c.firm_domain)}/</code></td>
        <td>${escapeHtml(c.primary_contact)}</td>
        <td>${escapeHtml(c.contact_email)}</td>
        <td>${escapeHtml(c.contact_phone || '—')}</td>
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

function openStaffDetailModal(u) {
  const canEditIT = canProvisionStaff() && u.desk_access && !u.is_admin && u.can_edit_it_access;
  const assignedCount = (state.tickets || []).filter((t) => t.assignee_email === u.email && t.status !== 'Closed').length;
  $('staff-detail-title').textContent = u.display_name || u.email;
  $('staff-detail-sub').textContent = `${u.role || 'Staff Member'} · ${u.email}`;
  $('staff-detail-body').innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(2,minmax(160px,1fr));gap:10px;font-size:12.5px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Display Name</div><strong>${u.display_name}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Work Email</div><strong>${escapeHtml(u.email)}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Role Title</div><strong>${u.role || '—'}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">Active Assigned Tasks</div><strong>${assignedCount}</strong></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">tracer Desk Access</div><span class="badge ${u.desk_access ? 'badge-closed' : 'badge-blocked'}">${u.desk_access ? 'Allowed' : '403 Blocked'}</span></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;"><div class="muted" style="font-size:10.5px;">tracer Discovery Access</div><span class="badge ${u.discovery_access ? 'badge-closed' : 'badge-blocked'}">${u.discovery_access ? 'Allowed' : '403 Blocked'}</span></div>
    </div>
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
  const [matters, tickets, receipts, billing, sows, clients, itResult, itTemplates, templates, opsReport, directory] = await Promise.all([
    api('/api/matters'),
    api('/api/tickets'),
    api('/api/receipts'),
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
  ]);
  state.matters = matters;
  state.tickets = tickets;
  openTicketTabs = openTicketTabs.filter(id => tickets.some(t => t.ticket_id === id));
  renderOpenTicketTabs(state.selectedTicketId);
  state.receipts = receipts;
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
  renderReceiptsTable();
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
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshData();
    const urlParams = new URLSearchParams(window.location.search);
    const deepTicket = urlParams.get('ticket');
    if (deepTicket && state.tickets.some((t) => t.ticket_id === deepTicket)) {
      showWorkspace();
      await openTicketIssue(deepTicket);
    } else if (goDirectlyToWorkspace) {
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
    if (btn.dataset.qview) {
      state.activeQuickView = btn.dataset.qview;
      $('queue-quick-pills')?.querySelectorAll('.q-pill').forEach((p) => {
        p.classList.toggle('active', p.dataset.qview === btn.dataset.qview);
      });
    }
    if ($('filter-category')) $('filter-category').value = btn.dataset.cat || '';
    switchTab(tab, btn.closest('.flyout-menu').dataset.owner);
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
  $('app-view').classList.toggle('it-workspace', isIT);
  $('tab-it').classList.toggle('hidden', !isIT);
  $('topbar-new-ticket').textContent = isIT ? '+ New IT Ticket' : '+ Create';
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
  $('coc-section').classList.toggle('hidden', $('nt-category').value !== 'Ingestion');
  $('ticket-modal').classList.remove('hidden');
}

$('topbar-new-ticket').addEventListener('click', () => {
  if ($('desk-workspace').value === 'it') return openNewItTicket();
  openNewTicket();
});
$('open-new-ticket').addEventListener('click', openNewTicket);

// Dashboard shortcuts
$('dash-new-ticket')?.addEventListener('click', openNewTicket);
$('dash-open-builder')?.addEventListener('click', () => switchTab('templates'));
$('dash-goto-queue')?.addEventListener('click', () => switchTab('requests'));
$('dash-goto-reports')?.addEventListener('click', () => switchTab('reports'));
$('dash-goto-kanban')?.addEventListener('click', () => {
  switchTab('requests');
  $('view-kanban-btn').click();
});

// Queue Table vs Kanban & Quick Pills
$('view-table-btn')?.addEventListener('click', () => {
  state.queueViewMode = 'table';
  $('view-table-btn').classList.add('active');
  $('view-kanban-btn').classList.remove('active');
  $('queue-table-wrap').classList.remove('hidden');
  $('queue-kanban-wrap').classList.add('hidden');
});
$('view-kanban-btn')?.addEventListener('click', () => {
  state.queueViewMode = 'kanban';
  $('view-kanban-btn').classList.add('active');
  $('view-table-btn').classList.remove('active');
  $('queue-table-wrap').classList.add('hidden');
  $('queue-kanban-wrap').classList.remove('hidden');
});
$('queue-quick-pills')?.querySelectorAll('.q-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('queue-quick-pills').querySelectorAll('.q-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.activeQuickView = btn.dataset.qview;
    renderQueue();
  });
});
['filter-search', 'filter-matter', 'filter-status', 'filter-category', 'filter-priority', 'filter-assignee'].forEach((id) => {
  $(id)?.addEventListener(id === 'filter-search' ? 'input' : 'change', renderQueue);
});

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
  $('tpl-name').value = '';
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
      description: $('tpl-desc').value.trim(),
      stages_json: JSON.stringify(state.canvasStages),
    }),
  });
  msg.textContent = `Saved template "${name}"!`;
  $('tpl-name').value = '';
  $('tpl-desc').value = '';
  await refreshData();
});

$('nt-template')?.addEventListener('change', (e) => {
  const tpl = state.templates.find((x) => x.template_id === e.target.value);
  if (!tpl) return;
  $('nt-category').value = tpl.category;
  if (!$('nt-desc').value.trim()) $('nt-desc').value = tpl.description;
  $('coc-section').classList.toggle('hidden', tpl.category !== 'Ingestion');
});
$('nt-category')?.addEventListener('change', () => {
  $('coc-section').classList.toggle('hidden', $('nt-category').value !== 'Ingestion');
});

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
$('refresh-receipts').addEventListener('click', refreshData);
$('refresh-billing').addEventListener('click', refreshData);
$('refresh-sows')?.addEventListener('click', refreshData);
$('refresh-reports')?.addEventListener('click', refreshData);

$('export-pm-pdf')?.addEventListener('click', () => {
  const report = state.opsReport || {};
  const tickets = state.tickets || [];
  const openCnt = tickets.filter((t) => t.status !== 'Closed').length;
  const closedCnt = tickets.filter((t) => t.status === 'Closed').length;
  const rev = Number(report.total_sow_revenue || report.estimated_revenue || 0).toLocaleString(undefined, { minimumFractionDigits: 2 });
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const win = window.open('', 'tracer_pm_pdf_report', 'width=980,height=780');
  if (!win) return;
  win.document.write(`<!doctype html><html><head><title>Tracer PM Operations Report — ${today}</title>
    <style>
      body{font-family:'Segoe UI',system-ui,sans-serif;color:#0f172a;margin:32px;background:#fff;}
      h1{margin:0 0 4px;font-size:22px;} .sub{color:#64748b;font-size:13px;margin-bottom:20px;}
      .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:22px;}
      .kpi{border:1px solid #cbd5e1;border-radius:8px;padding:12px 14px;background:#f8fafc;}
      .kpi .v{font-size:22px;font-weight:700;color:#0f172a;} .kpi .l{font-size:11.5px;color:#64748b;margin-top:2px;}
      table{width:100%;border-collapse:collapse;font-size:12px;margin-top:10px;}
      th,td{border:1px solid #cbd5e1;padding:7px 9px;text-align:left;}
      th{background:#f1f5f9;font-weight:700;}
      @media print { .no-print{display:none;} body{margin:16px;} }
    </style></head><body>
    <div style="display:flex;justify-content:space-between;align-items:flex-start;">
      <div><h1>Tracer Legal Operations — Project Manager Brief</h1><div class="sub">Prepared by ${state.user?.display_name || 'Project Manager'} · ${today}</div></div>
      <button class="no-print" onclick="window.print()" style="padding:8px 14px;background:#0f172a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:600;">Save as PDF / Print</button>
    </div>
    <div class="kpis">
      <div class="kpi"><div class="v">${tickets.length}</div><div class="l">Total Tasks</div></div>
      <div class="kpi"><div class="v">${openCnt}</div><div class="l">Active / Open</div></div>
      <div class="kpi"><div class="v">${closedCnt}</div><div class="l">Completed</div></div>
      <div class="kpi"><div class="v">$${rev}</div><div class="l">SOW-Backed Revenue</div></div>
    </div>
    <h2 style="font-size:15px;margin:0 0 6px;">Active Task Queue</h2>
    <table><thead><tr><th>Task ID</th><th>Matter</th><th>Priority</th><th>Status</th><th>Category</th><th>Title</th></tr></thead><tbody>
      ${tickets.map((t) => `<tr><td><strong>${formatTaskId(t.ticket_id)}</strong></td><td>#${escapeHtml(t.matter_code || '—')}</td><td>${escapeHtml(t.priority || 'Standard')}</td><td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.category || '—')}</td><td>${escapeHtml(t.title)}</td></tr>`).join('')}
    </tbody></table>
    <script>setTimeout(() => window.print(), 250);</script>
  </body></html>`);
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
    ['New Tasks (Open / Closed)', `${openCnt} / ${closedCnt}`, '#d97706'],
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
  ctx.fillText(`Created in the last 7 days:  ${openCnt + closedCnt} Tasks  ·  ${ingestCnt} Ingestion Jobs  ·  ${prodCnt} Productions  ·  ${urgentCnt} High / Deadline Tasks`, M + 16, M + 253);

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

  // Active Task Queue Summary (full margin width)
  const bx = M, by = ry + rh + 22, bw = CW, bh = 756;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = '#e2e8f0';
  ctx.strokeRect(bx, by, bw, bh);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 18px Segoe UI, sans-serif';
  ctx.fillText('Active Operational Tasks', bx + 24, by + 34);
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(bx + 24, by + 50, bw - 48, 32);
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 12.5px Segoe UI, sans-serif';
  ctx.fillText('TASK ID', bx + 36, by + 71);
  ctx.fillText('MATTER', bx + 126, by + 71);
  ctx.fillText('PRIORITY', bx + 224, by + 71);
  ctx.fillText('STATUS', bx + 374, by + 71);
  ctx.fillText('TITLE', bx + 494, by + 71);

  const activeTickets = tickets.filter((t) => t.status !== 'Closed');
  if (!activeTickets.length) ctx.fillText('No active tasks.', bx + 36, by + 108);
  activeTickets.slice(0, 20).forEach((t, i) => {
    const y = by + 108 + i * 32;
    if (i % 2 === 1) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(bx + 24, y - 21, bw - 48, 32);
    }
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 12.5px Segoe UI, sans-serif';
    ctx.fillText(formatTaskId(t.ticket_id), bx + 36, y);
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
          po_prefix: $('cli-po-prefix').value.trim(),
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
  $('new-client-modal').classList.add('hidden');
  await refreshData();
});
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
  const created = await api('/api/tickets', {
    method: 'POST',
    body: JSON.stringify({
      matter_code: $('nt-matter').value,
      category: $('nt-category').value,
      priority: $('nt-priority').value,
      due_date: $('nt-due').value,
      assignee_email: $('nt-assignee').value,
      billing_code: $('nt-billing').value.trim(),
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
    }),
  });
  $('ticket-modal').classList.add('hidden');
  $('new-ticket-form').reset();
  await refreshData();
  await openTicketIssue(created.ticket_id);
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

function renderOpsWeeklyChanges() {
  const el = $('ops-weekly-changes');
  if (!el) return;
  const { newMatters, closedMatters, openCnt, closedCnt, ingestCnt, prodCnt, urgentCnt } = weeklyRecordCounts();
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
      <h3 style="margin:0;font-size:15px;">Current status of records created in the last 7 days</h3>
      <span class="badge badge-ok">7-Day Rolling Window</span>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;">
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#0f172a;">${newMatters}</div><div class="muted" style="font-size:11.5px;">New Matters</div></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#64748b;">${closedMatters}</div><div class="muted" style="font-size:11.5px;">Closed Matters</div></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#2563eb;">${ingestCnt}</div><div class="muted" style="font-size:11.5px;">Ingestion Jobs</div></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#059669;">${prodCnt}</div><div class="muted" style="font-size:11.5px;">Productions</div></div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#d97706;">${openCnt} / ${closedCnt}</div><div class="muted" style="font-size:11.5px;">Tasks Open / Closed</div></div>
      <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 12px;"><div style="font-size:20px;font-weight:700;color:#dc2626;">${urgentCnt}</div><div class="muted" style="font-size:11.5px;">High / Deadline Tasks</div></div>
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
    ['Requester', it.requester_email], ['Assigned to', it.assignee_email || 'Unassigned'],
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

// Unlock each stage's Sign-Off button only after ALL mandatory verification checkboxes for that stage are checked
document.addEventListener('change', (e) => {
  const chk = e.target.closest('.stage-req-chk');
  if (!chk) return;
  const stageKey = chk.dataset.forStage;
  const group = document.querySelector(`.stage-checks-group[data-stage-group="${stageKey}"]`);
  const btn = document.querySelector(`.stage-signoff-btn[data-phase="${stageKey}"]`);
  if (!group || !btn) return;
  const allChecked = Array.from(group.querySelectorAll('.stage-req-chk')).every((c) => c.checked);
  btn.disabled = !allChecked;
});
