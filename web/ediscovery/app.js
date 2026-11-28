const state = {
  token: localStorage.getItem('tracer_discovery_token'),
  user: null,
  docs: [],
  filters: null,
  activeCustodian: '',
  activeFileExt: '',
  activePrivilege: '',
  batches: [],
  overlays: [],
  exceptions: [],
};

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
  if (state.activeCustodian) params.set('custodian', state.activeCustodian);
  if (state.activeFileExt) params.set('file_ext', state.activeFileExt);
  if (state.activePrivilege) params.set('privilege_tag', state.activePrivilege);
  state.docs = await api(`/api/documents?${params.toString()}`);
  renderDocs();
  renderSmartFilters();
}

async function refreshAll() {
  const [filters, batches, overlays, exceptions] = await Promise.all([
    api('/api/filters'),
    api('/api/batches'),
    api('/api/overlays'),
    api('/api/exceptions'),
  ]);
  state.filters = filters;
  state.batches = batches;
  state.overlays = overlays;
  state.exceptions = exceptions;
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
  $('app-view').classList.add('hidden');
  $('home-view').classList.remove('hidden');
  $('home-greeting').textContent = `Welcome back, ${state.user.display_name}`;
  $('home-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  $('hub-discovery-stats').innerHTML = `<strong>${state.docs.length}</strong> indexed documents · <strong>${state.batches.length}</strong> batches · <strong>${state.overlays.length}</strong> metadata overlays`;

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

function showWorkspace() {
  $('login-view').classList.add('hidden');
  $('home-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
}

async function bootAuthenticated(goDirectlyToWorkspace = false) {
  try {
    state.user = await api('/api/auth/me');
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshAll();
    if (goDirectlyToWorkspace) {
      showWorkspace();
    } else {
      showHome();
    }
  } catch {
    localStorage.removeItem('tracer_discovery_token');
    state.token = null;
    $('login-view').classList.remove('hidden');
    $('home-view').classList.add('hidden');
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
$('enter-discovery-btn').addEventListener('click', showWorkspace);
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
