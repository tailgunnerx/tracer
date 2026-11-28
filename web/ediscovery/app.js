const state = {
  token: localStorage.getItem('tracer_discovery_token'),
  user: null,
  docs: [],
  allDocs: [],
  filters: null,
  mattersViewMode: 'active',
  archivedMatterIds: new Set(JSON.parse(localStorage.getItem('tracer_archived_matters') || '[1000]')),
  activeMatterCode: '',
  activeMatterName: 'All Matters',
  activeCustodian: '',
  activeFileExt: '',
  activePrivilege: '',
  batches: [],
  overlays: [],
  exceptions: [],
};

const MATTER_CATALOG = [
  {
    matter_id: 1001,
    matter_code: 'MTR-2026-001',
    name: 'Apex Logistics v. Meridian',
    client: 'Apex Logistics Inc.',
    matter_type: 'Commercial Litigation',
    status: 'Active Review',
    created_at: '2026-10-14',
    lead_counsel: 'E. Vance, Esq.',
    custodian_count: 6,
    bates_prefix: 'APEX-000001',
    image_files: 412,
    text_files: 1284,
    email_files: 3910,
    vault_size: '14.6 GB',
  },
  {
    matter_id: 1002,
    matter_code: 'MAT-2026-ALPHA',
    name: 'Apex Logistics — Custodian Drop Alpha',
    client: 'Apex Logistics Inc.',
    matter_type: 'Contract Dispute',
    status: 'Ingestion Open',
    created_at: '2026-11-08',
    lead_counsel: 'M. Hale, Esq.',
    custodian_count: 4,
    bates_prefix: 'ALPH-000001',
    image_files: 186,
    text_files: 642,
    email_files: 1420,
    vault_size: '6.2 GB',
  },
  {
    matter_id: 1003,
    matter_code: 'MAT-2026-SEC',
    name: 'SEC Inquiry — Q3 Revenue Recognition',
    client: 'Meridian Holdings',
    matter_type: 'Regulatory / SEC',
    status: 'Production Ready',
    created_at: '2026-09-22',
    lead_counsel: 'S. Patel, Esq.',
    custodian_count: 11,
    bates_prefix: 'MSEC-000001',
    image_files: 924,
    text_files: 2815,
    email_files: 8430,
    vault_size: '38.4 GB',
  },
  {
    matter_id: 1000,
    matter_code: 'MAT-2025-VGD',
    name: 'Vanguard Supply v. Crestline',
    client: 'Vanguard Supply Co.',
    matter_type: 'Commercial Litigation',
    status: 'Closed',
    created_at: '2025-04-12',
    lead_counsel: 'R. Alvarez, Esq.',
    custodian_count: 8,
    bates_prefix: 'VGD-000001',
    image_files: 615,
    text_files: 1940,
    email_files: 5120,
    vault_size: '21.9 GB',
  },
];

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (!(opts.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderSmartFilters() {
  if (!state.filters) return;
  const el = $('smart-filters');
  const group = (title, map, activeVal, key) => {
    const entries = Object.entries(map || {});
    if (!entries.length) return '';
    return `
      <div>
        <div class="facet-group-title">${title}</div>
        ${entries
          .map(
            ([k, count]) =>
              `<button class="facet-btn ${activeVal === k ? 'active' : ''}" data-key="${key}" data-val="${k}">
                <span>${k}</span><span>${count}</span>
              </button>`
          )
          .join('')}
      </div>`;
  };
  el.innerHTML =
    group('Custodian', state.filters.custodians, state.activeCustodian, 'custodian') +
    group('File Type', state.filters.file_types, state.activeFileExt, 'ext') +
    group('Privilege', state.filters.privilege_tags, state.activePrivilege, 'priv');

  el.querySelectorAll('.facet-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      const v = btn.dataset.val;
      if (k === 'custodian') state.activeCustodian = state.activeCustodian === v ? '' : v;
      if (k === 'ext') state.activeFileExt = state.activeFileExt === v ? '' : v;
      if (k === 'priv') state.activePrivilege = state.activePrivilege === v ? '' : v;
      loadDocuments();
    });
  });
}

function renderDocs() {
  $('badge-docs').textContent = state.docs.length;
  const tbody = $('docs-tbody');
  if (!state.docs.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No documents match the current search/Smart Filters.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.docs
    .map(
      (d) => `
      <tr data-id="${d.doc_id}">
        <td><strong>${d.doc_id}</strong></td>
        <td>
          <div style="font-weight:600;">${d.subject}</div>
          <div class="muted" style="font-size:11.5px;">${d.filename}${d.parent_doc_id ? ` · Child of ${d.parent_doc_id}` : ''}</div>
        </td>
        <td>${d.custodian}</td>
        <td><code>.${d.file_ext}</code></td>
        <td><span class="badge badge-ok">${d.review_status}</span></td>
        <td><span class="badge ${d.privilege_tag === 'None' ? 'badge-ok' : 'badge-warn'}">${d.privilege_tag}</span></td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('tr[data-id]').forEach((tr) => {
    tr.addEventListener('click', () => openDocument(tr.dataset.id));
  });
}

async function openDocument(docId) {
  const res = await api(`/api/documents/${docId}`);
  const d = res.document;
  $('ov-doc').value = d.doc_id;
  $('doc-viewer').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <span class="muted" style="font-weight:600;">${d.doc_id} · ${d.matter_code}</span>
      <span class="badge badge-ok">${d.ticket_id}</span>
    </div>
    <h2 style="margin:6px 0 8px;font-size:17px;">${d.subject}</h2>
    <div style="font-size:12.5px;color:#374151;display:grid;grid-template-columns:1fr 1fr;gap:6px;">
      <div><strong>Custodian:</strong> ${d.custodian}</div>
      <div><strong>Author:</strong> ${d.author}</div>
      <div><strong>Batch:</strong> ${d.batch_id}</div>
      <div><strong>Family:</strong> ${d.family_id}</div>
      <div><strong>Review:</strong> ${d.review_status}</div>
      <div><strong>Privilege:</strong> ${d.privilege_tag}</div>
    </div>
    <div style="margin-top:8px;font-size:11.5px;color:#6b7280;word-break:break-all;">
      <strong>SHA-256:</strong> <code>${d.sha256}</code>
    </div>
    <div class="doc-body">${res.full_text.replace(/</g, '&lt;')}</div>
  `;
}

function renderBatches() {
  $('badge-batches').textContent = state.batches.length;
  $('batches-tbody').innerHTML = state.batches
    .map(
      (b) => `
      <tr>
        <td><strong>${b.batch_id}</strong></td>
        <td>${b.ticket_id}</td>
        <td>${b.matter_code}</td>
        <td>${b.operator_email}</td>
        <td><span class="badge ${b.exceptions_quarantined > 0 ? 'badge-warn' : 'badge-ok'}">${b.status}</span></td>
        <td>${b.documents_processed}</td>
        <td>${b.documents_deduplicated}</td>
        <td>${b.exceptions_quarantined}</td>
      </tr>`
    )
    .join('');
}

function renderOverlays() {
  $('badge-overlays').textContent = state.overlays.length;
  const el = $('overlays-list');
  if (!state.overlays.length) {
    el.innerHTML = `<div class="card"><div class="empty-box">No metadata overlays applied yet. Apply one above to inspect exact field-level diffs and test 1-click rollback.</div></div>`;
    return;
  }
  el.innerHTML = state.overlays
    .map(
      (o) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
          <div>
            <strong>${o.overlay_id}</strong> · Ticket <strong>${o.ticket_id}</strong> · ${o.matter_code}
            <div class="muted" style="font-size:12.5px;">${o.description} — by ${o.operator_email}</div>
          </div>
          ${
            o.rolled_back
              ? `<span class="badge badge-warn">Rolled Back (${o.rollback_id} · ${o.rollback_ticket_id})</span>`
              : `<button class="btn-danger" data-rollback="${o.overlay_id}">1-Click Rollback</button>`
          }
        </div>
        ${o.diffs
          .map(
            (df) => `<div class="diff-row">
              <strong>${df.doc_id}</strong>
              <code>${df.field_name}</code>:
              <span>${df.old_value}</span> → <strong>${df.new_value}</strong>
            </div>`
          )
          .join('')}
      </div>`
    )
    .join('');

  el.querySelectorAll('button[data-rollback]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const remTicket = prompt('Enter open Remediation Ticket ID from Tracer Desk:', 'TKT-1003');
      if (!remTicket) return;
      const banner = $('overlay-status');
      banner.classList.remove('hidden', 'err');
      try {
        const res = await api(`/api/overlays/${btn.dataset.rollback}/rollback`, {
          method: 'POST',
          body: JSON.stringify({ remediation_ticket_id: remTicket.trim() }),
        });
        banner.textContent = `Rolled back ${res.overlay_id} via ${res.rollback_id} (cross-referenced ${res.remediation_ticket_id} ↔ ${res.original_ticket_id}). Zero-PII receipt pushed to Desk.`;
        await refreshAll();
      } catch (err) {
        banner.classList.add('err');
        banner.textContent = err.message;
      }
    });
  });
}

function renderExceptions() {
  $('badge-exceptions').textContent = state.exceptions.length;
  const tbody = $('exceptions-tbody');
  if (!state.exceptions.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No quarantined exceptions.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.exceptions
    .map(
      (x) => `
      <tr>
        <td><strong>${x.exception_id}</strong></td>
        <td>${x.batch_id}</td>
        <td>${x.ticket_id}</td>
        <td><span class="badge badge-err">${x.error_code}</span></td>
        <td>${x.source_name}</td>
        <td>${x.detail}</td>
      </tr>`
    )
    .join('');
}

async function loadDocuments() {
  const params = new URLSearchParams();
  const q = $('search-q').value.trim();
  if (q) params.set('q', q);
  if (state.activeMatterCode) params.set('matter_code', state.activeMatterCode);
  if (state.activeCustodian) params.set('custodian', state.activeCustodian);
  if (state.activeFileExt) params.set('file_ext', state.activeFileExt);
  if (state.activePrivilege) params.set('privilege_tag', state.activePrivilege);
  state.docs = await api(`/api/documents?${params.toString()}`);
  renderDocs();
  renderSmartFilters();
}

function buildMattersList() {
  const byCode = new Map();
  for (const m of MATTER_CATALOG) {
    byCode.set(m.matter_code, Object.assign({}, m, { live_docs: 0, live_emails: 0, live_text: 0, live_images: 0, live_bytes: 0 }));
  }
  let nextAutoId = 1004;
  for (const d of state.allDocs) {
    if (!byCode.has(d.matter_code)) {
      byCode.set(d.matter_code, {
        matter_id: nextAutoId++,
        matter_code: d.matter_code,
        name: d.matter_code,
        client: 'Client Vault',
        matter_type: 'eDiscovery Matter',
        status: 'Active Review',
        created_at: (d.ingested_at || '').slice(0, 10) || '2026-11-27',
        lead_counsel: 'Assigned Counsel',
        custodian_count: 1,
        bates_prefix: 'TRCR-000001',
        image_files: 0,
        text_files: 0,
        email_files: 0,
        vault_size: '—',
        live_docs: 0,
        live_emails: 0,
        live_text: 0,
        live_images: 0,
        live_bytes: 0,
      });
    }
    const entry = byCode.get(d.matter_code);
    entry.live_docs += 1;
    entry.live_bytes += d.byte_size || 0;
    const ext = (d.file_ext || '').toLowerCase();
    if (ext === 'eml' || ext === 'msg') entry.live_emails += 1;
    else if (['png', 'jpg', 'jpeg', 'tif', 'tiff', 'gif', 'bmp'].includes(ext)) entry.live_images += 1;
    else entry.live_text += 1;
  }
  return Array.from(byCode.values());
}

function formatAgeSuffix(dateStr) {
  if (!dateStr) return '';
  const created = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(created.getTime())) return '';
  const now = new Date();
  const diffDays = Math.max(0, Math.floor((now - created) / 86400000));
  if (diffDays === 0) return '(today)';
  if (diffDays === 1) return '(1 day)';
  if (diffDays < 30) return `(${diffDays} days)`;
  const months = Math.floor(diffDays / 30);
  if (months === 1) return '(1 month old)';
  if (months < 12) return `(${months} months old)`;
  const years = Math.floor(diffDays / 365);
  return years === 1 ? '(1 year old)' : `(${years} years old)`;
}

function toggleArchiveMatter(matterId) {
  const id = Number(matterId);
  if (state.archivedMatterIds.has(id)) {
    state.archivedMatterIds.delete(id);
  } else {
    state.archivedMatterIds.add(id);
  }
  localStorage.setItem('tracer_archived_matters', JSON.stringify(Array.from(state.archivedMatterIds)));
  renderMattersDirectory();
}

function renderMattersDirectory() {
  const filterText = ($('matters-filter')?.value || '').trim().toLowerCase();
  const allMatters = buildMattersList();
  const activeList = allMatters.filter((m) => !state.archivedMatterIds.has(Number(m.matter_id)));
  const archivedList = allMatters.filter((m) => state.archivedMatterIds.has(Number(m.matter_id)));

  if ($('count-active-matters')) $('count-active-matters').textContent = activeList.length;
  if ($('count-archived-matters')) $('count-archived-matters').textContent = archivedList.length;

  const baseList = state.mattersViewMode === 'archived' ? archivedList : activeList;
  const matters = filterText
    ? baseList.filter(
        (m) =>
          String(m.matter_id).includes(filterText) ||
          m.name.toLowerCase().includes(filterText) ||
          m.matter_code.toLowerCase().includes(filterText) ||
          m.client.toLowerCase().includes(filterText)
      )
    : baseList;

  if ($('matters-count-label')) {
    $('matters-count-label').textContent = `${matters.length} of ${baseList.length} ${state.mattersViewMode}`;
  }

  const list = $('matters-grid');
  if (!matters.length) {
    const emptyMsg = filterText
      ? `No ${state.mattersViewMode} matters match "${filterText}".`
      : `No ${state.mattersViewMode} matters.`;
    list.innerHTML = `<div style="padding:20px;" class="muted">${emptyMsg}</div>`;
    return;
  }

  list.innerHTML = matters
    .map((m) => {
      const isArchived = state.archivedMatterIds.has(Number(m.matter_id));
      const totalDocs = m.live_docs > 0 ? m.live_docs : m.email_files + m.text_files + m.image_files;
      const emails = m.live_docs > 0 ? m.live_emails : m.email_files;
      const texts = m.live_docs > 0 ? m.live_text : m.text_files;
      const images = m.live_docs > 0 ? m.live_images : m.image_files;
      const liveTag = m.live_docs > 0 ? `${m.live_docs} live indexed` : 'Vault seeded';
      const ageSuffix = formatAgeSuffix(m.created_at);
      return `
        <div class="matter-row" data-code="${m.matter_code}">
          <div class="matter-summary">
            <div class="matter-summary-left">
              <span class="expand-chevron" aria-hidden="true">▸</span>
              <div>
                <div class="matter-code">#${m.matter_id} · ${m.matter_type}</div>
                <div class="matter-title">${m.name}</div>
                <div class="matter-client">${m.client}</div>
              </div>
            </div>
            <div class="matter-summary-right">
              <span class="matter-quick-stat"><strong>${totalDocs.toLocaleString()}</strong> docs</span>
              <span class="matter-quick-stat">Created ${m.created_at} <span class="muted">${ageSuffix}</span></span>
              ${
                isArchived
                  ? `<span class="badge badge-archived">Archived</span>`
                  : `<span class="badge ${m.status === 'Production Ready' ? 'badge-ok' : 'badge-warn'}">${m.status}</span>`
              }
              <button type="button" class="btn-open-vault" data-open-code="${m.matter_code}" data-open-name="${m.name}">Open Vault →</button>
            </div>
          </div>
          <div class="matter-details">
            <div class="matter-metrics">
              <div class="metric-box">
                <div class="metric-val">${totalDocs.toLocaleString()}</div>
                <div class="metric-lbl">Total Documents</div>
              </div>
              <div class="metric-box">
                <div class="metric-val">${emails.toLocaleString()}</div>
                <div class="metric-lbl">Emails (.eml/.msg)</div>
              </div>
              <div class="metric-box">
                <div class="metric-val">${texts.toLocaleString()}</div>
                <div class="metric-lbl">Text &amp; Office Docs</div>
              </div>
              <div class="metric-box">
                <div class="metric-val">${images.toLocaleString()}</div>
                <div class="metric-lbl">Image Files</div>
              </div>
              <div class="metric-box">
                <div class="metric-val">${m.vault_size}</div>
                <div class="metric-lbl">Native Vault Size</div>
              </div>
            </div>
            <div class="matter-meta-grid">
              <div><strong>Matter ID:</strong> <code>${m.matter_id}</code></div>
              <div><strong>Date Created:</strong> ${m.created_at} ${ageSuffix}</div>
              <div><strong>Custodians:</strong> ${m.custodian_count}</div>
              <div><strong>Lead Counsel:</strong> ${m.lead_counsel}</div>
              <div><strong>Bates Prefix:</strong> <code>${m.bates_prefix}</code> · ${liveTag}</div>
            </div>
            <div class="matter-detail-actions">
              <button type="button" class="btn-secondary btn-archive-toggle" data-archive-id="${m.matter_id}">
                ${isArchived ? 'Restore to Active Matters' : 'Mark as Archived'}
              </button>
            </div>
          </div>
        </div>`;
    })
    .join('');

  list.querySelectorAll('.matter-summary').forEach((summary) => {
    summary.addEventListener('click', (e) => {
      if (e.target.closest('.btn-open-vault')) return;
      summary.closest('.matter-row').classList.toggle('expanded');
    });
  });

  list.querySelectorAll('.btn-open-vault').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMatterWorkspace(btn.dataset.openCode, btn.dataset.openName);
    });
  });

  list.querySelectorAll('.btn-archive-toggle').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleArchiveMatter(btn.dataset.archiveId);
    });
  });
}

async function openMatterWorkspace(matterCode, matterName) {
  state.activeMatterCode = matterCode || '';
  state.activeMatterName = matterName || 'All Matters';
  $('active-matter-name').textContent = state.activeMatterCode
    ? `${state.activeMatterCode} — ${state.activeMatterName}`
    : 'All Matters';
  if (state.activeMatterCode) {
    $('ing-matter').value = state.activeMatterCode;
  }
  state.filters = await api(
    state.activeMatterCode
      ? `/api/filters?matter_code=${encodeURIComponent(state.activeMatterCode)}`
      : '/api/filters'
  );
  await loadDocuments();
  showWorkspace();
}

async function refreshAll() {
  const [allDocs, filters, batches, overlays, exceptions] = await Promise.all([
    api('/api/documents'),
    api(
      state.activeMatterCode
        ? `/api/filters?matter_code=${encodeURIComponent(state.activeMatterCode)}`
        : '/api/filters'
    ),
    api('/api/batches'),
    api('/api/overlays'),
    api('/api/exceptions'),
  ]);
  state.allDocs = allDocs;
  state.filters = filters;
  state.batches = batches;
  state.overlays = overlays;
  state.exceptions = exceptions;
  renderMattersDirectory();
  await loadDocuments();
  renderBatches();
  renderOverlays();
  renderExceptions();
}

function siblingUrl(targetApp) {
  const { protocol, hostname, port } = window.location;
  if (hostname.startsWith('desk.')) {
    return `${protocol}//${hostname.replace(/^desk\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  if (hostname.startsWith('discovery.')) {
    return `${protocol}//${hostname.replace(/^discovery\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  const targetPort = targetApp === 'desk' ? '4001' : '4002';
  return `${protocol}//${hostname}:${targetPort}`;
}

function userHasDeskScope(user) {
  if (!user || !user.scopes) return false;
  return user.scopes.some((s) => s.startsWith('tickets:') || s === 'admin:all');
}

function showHome() {
  $('login-view').classList.add('hidden');
  $('matters-view').classList.add('hidden');
  $('app-view').classList.add('hidden');
  $('home-view').classList.remove('hidden');
  $('home-greeting').textContent = `Welcome back, ${state.user.display_name}`;
  $('home-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  $('hub-discovery-stats').innerHTML = `<strong>${buildMattersList().length}</strong> matters · <strong>${state.allDocs.length}</strong> live indexed docs · <strong>${state.overlays.length}</strong> overlays`;

  const hasDesk = userHasDeskScope(state.user);
  const deskCard = $('hub-desk-card');
  const deskBadge = $('hub-desk-badge');
  const deskBtn = $('open-desk-btn');
  if (hasDesk) {
    deskCard.classList.remove('hub-card-locked');
    deskBadge.className = 'badge badge-ok';
    deskBadge.textContent = 'Authorized';
    deskBtn.disabled = false;
    deskBtn.textContent = 'Open tracer Desk in New Tab ↗';
  } else {
    deskCard.classList.add('hub-card-locked');
    deskBadge.className = 'badge badge-err';
    deskBadge.textContent = '403 Restricted';
    deskBtn.disabled = true;
    deskBtn.textContent = 'Restricted (Discovery-Only Account)';
  }
}

function showMattersDirectory() {
  $('login-view').classList.add('hidden');
  $('home-view').classList.add('hidden');
  $('app-view').classList.add('hidden');
  $('matters-view').classList.remove('hidden');
  $('matters-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  renderMattersDirectory();
}

function showWorkspace() {
  $('login-view').classList.add('hidden');
  $('home-view').classList.add('hidden');
  $('matters-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
}

async function bootAuthenticated(goDirectlyToMatters = false) {
  try {
    state.user = await api('/api/auth/me');
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshAll();
    if (goDirectlyToMatters) {
      showMattersDirectory();
    } else {
      showHome();
    }
  } catch {
    localStorage.removeItem('tracer_discovery_token');
    state.token = null;
    $('login-view').classList.remove('hidden');
    $('home-view').classList.add('hidden');
    $('matters-view').classList.add('hidden');
    $('app-view').classList.add('hidden');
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
    localStorage.setItem('tracer_discovery_token', res.token);
    await bootAuthenticated();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').classList.remove('hidden');
  }
}

$('login-submit').addEventListener('click', performLogin);
$('login-form').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    performLogin();
  }
});

document.querySelectorAll('.sample-card').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('email').value = btn.dataset.email;
    $('password').value = 'tracer-demo';
  });
});

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${btn.dataset.tab}`).classList.remove('hidden');
  });
});

$('logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_discovery_token');
  state.token = null;
  location.reload();
});
$('home-logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_discovery_token');
  state.token = null;
  location.reload();
});
$('sidebar-home-btn').addEventListener('click', showHome);
$('home-brand-btn').addEventListener('click', showHome);
$('matters-brand-btn').addEventListener('click', showHome);
$('matters-back-hub').addEventListener('click', showHome);
$('matters-logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_discovery_token');
  state.token = null;
  location.reload();
});
$('enter-discovery-btn').addEventListener('click', showMattersDirectory);
$('switch-matter-btn').addEventListener('click', showMattersDirectory);
$('matters-filter').addEventListener('input', renderMattersDirectory);
document.querySelectorAll('.matters-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.matters-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.mattersViewMode = tab.dataset.view;
    renderMattersDirectory();
  });
});
function generateNextMatterId() {
  const maxId = buildMattersList().reduce((max, m) => Math.max(max, Number(m.matter_id) || 1000), 1000);
  return String(maxId + 1);
}

$('open-new-matter').addEventListener('click', () => {
  $('nm-mockup-banner').classList.add('hidden');
  $('nm-code').value = generateNextMatterId();
  $('new-matter-modal').classList.remove('hidden');
});
$('close-matter-modal').addEventListener('click', () => $('new-matter-modal').classList.add('hidden'));
$('cancel-matter-modal').addEventListener('click', () => $('new-matter-modal').classList.add('hidden'));
$('submit-matter-mockup').addEventListener('click', () => {
  const name = $('nm-name').value.trim() || 'Untitled Matter';
  const matterId = $('nm-code').value || generateNextMatterId();
  const banner = $('nm-mockup-banner');
  banner.textContent = `Mockup Preview: "${name}" assigned system Matter ID ${matterId} — backend provisioning & isolated volume setup will be wired up next.`;
  banner.classList.remove('hidden', 'err');
});
$('open-desk-btn').addEventListener('click', () => {
  if (!userHasDeskScope(state.user)) return;
  window.open(siblingUrl('desk'), 'tracer_desk');
});

$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  loadDocuments();
});

$('clear-filters').addEventListener('click', () => {
  $('search-q').value = '';
  state.activeCustodian = '';
  state.activeFileExt = '';
  state.activePrivilege = '';
  loadDocuments();
});

$('ingest-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const banner = $('ingest-status');
  banner.classList.remove('hidden', 'err');
  banner.textContent = 'Validating Ticket ID with Tracer Desk & queueing Rust worker...';

  const fd = new FormData();
  fd.append('ticket_id', $('ing-ticket').value.trim());
  fd.append('matter_code', $('ing-matter').value.trim());
  fd.append('custodian', $('ing-custodian').value.trim());
  for (const file of $('ing-files').files) {
    fd.append('files', file);
  }

  try {
    const job = await api('/api/ingest', { method: 'POST', body: fd });
    const poll = async () => {
      const current = await api(`/api/jobs/${job.job_id}`);
      banner.textContent = `[${current.job_id}] ${current.status} (${current.progress_pct}%) — ${current.message}`;
      if (current.progress_pct < 100) {
        setTimeout(poll, 400);
      } else {
        await refreshAll();
      }
    };
    await poll();
  } catch (err) {
    banner.classList.add('err');
    banner.textContent = err.message;
  }
});

$('overlay-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const banner = $('overlay-status');
  banner.classList.remove('hidden', 'err');
  try {
    const res = await api('/api/overlays', {
      method: 'POST',
      body: JSON.stringify({
        ticket_id: $('ov-ticket').value.trim(),
        matter_code: 'MAT-2026-ALPHA',
        description: $('ov-desc').value.trim(),
        rows: [
          {
            doc_id: $('ov-doc').value.trim(),
            field: $('ov-field').value,
            new_value: $('ov-val').value.trim(),
          },
        ],
      }),
    });
    banner.textContent = `Applied ${res.overlay.overlay_id} (${res.overlay.fields_mutated} field mutated). Zero-PII receipt pushed to Desk.`;
    await refreshAll();
  } catch (err) {
    banner.classList.add('err');
    banner.textContent = err.message;
  }
});

if (state.token) bootAuthenticated();
