const state = {
  token: localStorage.getItem('tracer_desk_token'),
  user: null,
  matters: [],
  tickets: [],
  receipts: [],
  directory: [],
  selectedTicketId: null,
};

const $ = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function statusClass(s) {
  if (s === 'Closed') return 'badge-closed';
  if (s === 'In Progress') return 'badge-progress';
  return 'badge-open';
}

function renderMatters() {
  const rail = $('matters-rail');
  const select = $('nt-matter');
  rail.innerHTML = state.matters
    .map((m) => `<div class="matter-chip"><span class="matter-dot"></span><span>${m.name}</span></div>`)
    .join('');
  select.innerHTML = state.matters
    .map((m) => `<option value="${m.matter_code}">${m.matter_code} — ${m.name}</option>`)
    .join('');
}

function renderTickets() {
  $('badge-requests').textContent = state.tickets.length;
  const list = $('ticket-list');
  list.innerHTML = state.tickets
    .map(
      (t) => `
      <div class="ticket-card ${t.ticket_id === state.selectedTicketId ? 'selected' : ''}" data-id="${t.ticket_id}">
        <div class="ticket-top">
          <div class="ticket-meta">${t.ticket_id} · ${t.matter_code}</div>
          <span class="badge ${statusClass(t.status)}">${t.status}</span>
        </div>
        <div class="ticket-title">${t.title}</div>
        <div class="ticket-foot">
          <span>${t.category}</span>
          <span>Assignee: ${t.assignee_email}</span>
          <span>${t.receipt_count} receipt${t.receipt_count === 1 ? '' : 's'}</span>
        </div>
      </div>`
    )
    .join('');

  list.querySelectorAll('.ticket-card').forEach((el) => {
    el.addEventListener('click', () => {
      state.selectedTicketId = el.dataset.id;
      renderTickets();
      renderTicketDetail();
    });
  });

  if (!state.selectedTicketId && state.tickets.length > 0) {
    state.selectedTicketId = state.tickets[0].ticket_id;
    renderTickets();
    renderTicketDetail();
  }
}

async function renderTicketDetail() {
  const t = state.tickets.find((x) => x.ticket_id === state.selectedTicketId);
  const panel = $('ticket-detail');
  if (!t) {
    panel.innerHTML = `<div class="empty-box">Select a service request to inspect verified Zero-PII receipts.</div>`;
    return;
  }

  const linkedReceipts = state.receipts.filter(
    (r) => r.ticket_id === t.ticket_id || r.reference_ticket_id === t.ticket_id
  );
  const comments = await api(`/api/tickets/${t.ticket_id}/comments`).catch(() => []);

  panel.innerHTML = `
    <div class="ticket-meta">${t.ticket_id} · ${t.matter_code} · ${t.category}</div>
    <h2 style="margin:6px 0 8px;font-size:18px;">${t.title}</h2>
    <p style="margin:0 0 14px;color:#374151;">${t.description}</p>
    <div style="max-width:180px;">
      <select id="status-select">
        <option ${t.status === 'Open' ? 'selected' : ''}>Open</option>
        <option ${t.status === 'In Progress' ? 'selected' : ''}>In Progress</option>
        <option ${t.status === 'Closed' ? 'selected' : ''}>Closed</option>
      </select>
    </div>

    <div class="section-label">
      <span>VERIFIED PROCESSING RECEIPTS (${linkedReceipts.length})</span>
      <span style="font-weight:500;">Zero-PII telemetry</span>
    </div>
    ${
      linkedReceipts.length === 0
        ? `<div class="empty-box">No jobs have been executed under <strong>${t.ticket_id}</strong> yet. Switch to <strong>Tracer Discovery</strong> to run an ingestion, metadata overlay, or rollback.</div>`
        : linkedReceipts
            .map(
              (r) => `
          <div class="receipt-mini">
            <div style="display:flex;justify-content:space-between;font-weight:600;">
              <span>${r.receipt_id} · ${r.kind}</span>
              <span>${r.status}</span>
            </div>
            <div class="muted" style="font-size:12px;">
              Operator: ${r.operator_email}
              ${r.reference_ticket_id ? ` · Reverts ${r.reference_operation_id} (${r.reference_ticket_id})` : ''}
            </div>
            <div style="margin-top:4px;">
              Processed: <strong>${r.documents_processed}</strong> · Deduped: <strong>${r.documents_deduplicated}</strong> · Quarantined: <strong>${r.exceptions_quarantined}</strong> · Fields Mutated: <strong>${r.fields_mutated}</strong>
            </div>
          </div>`
            )
            .join('')
    }

    <div class="section-label"><span>ACTIVITY &amp; NOTES (${comments.length})</span></div>
    <div>
      ${
        comments.length === 0
          ? `<div class="muted" style="font-size:12.5px;">No activity notes yet.</div>`
          : comments
              .map(
                (c) => `<div class="comment-item"><strong>${c.author_name}</strong> <span class="muted">(${c.author_email})</span><div>${c.body}</div></div>`
              )
              .join('')
      }
    </div>
    <form id="comment-form" class="comment-form">
      <input id="comment-input" type="text" placeholder="Add operational note..." required />
      <button type="submit" class="btn-secondary">Post</button>
    </form>
  `;

  $('status-select').addEventListener('change', async (e) => {
    await api(`/api/tickets/${t.ticket_id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: e.target.value }),
    });
    await refreshData();
  });

  $('comment-form').addEventListener('submit', async (e) => {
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

function renderReceiptsTable() {
  $('badge-receipts').textContent = state.receipts.length;
  const tbody = $('receipts-tbody');
  if (state.receipts.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No operational receipts received yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.receipts
    .map(
      (r) => `
      <tr>
        <td><strong>${r.receipt_id}</strong></td>
        <td>${r.kind}</td>
        <td>${r.ticket_id}</td>
        <td>${r.reference_ticket_id || '—'}</td>
        <td>${r.matter_code}</td>
        <td>${r.operator_email}</td>
        <td><span class="badge badge-closed">${r.status}</span></td>
        <td>${r.documents_processed} proc / ${r.documents_deduplicated} dup / ${r.exceptions_quarantined} exc / ${r.fields_mutated} fields</td>
      </tr>`
    )
    .join('');
}

function renderDirectory() {
  $('directory-tbody').innerHTML = state.directory
    .map(
      (u) => `
      <tr>
        <td><strong>${u.display_name}</strong></td>
        <td>${u.email}</td>
        <td>${u.role}</td>
        <td><span class="badge ${u.desk_access ? 'badge-closed' : 'badge-blocked'}">${u.desk_access ? 'Allowed' : '403 Blocked'}</span></td>
        <td><span class="badge ${u.discovery_access ? 'badge-closed' : 'badge-blocked'}">${u.discovery_access ? 'Allowed' : '403 Blocked'}</span></td>
      </tr>`
    )
    .join('');
}

async function refreshData() {
  const [matters, tickets, receipts, directory] = await Promise.all([
    api('/api/matters'),
    api('/api/tickets'),
    api('/api/receipts'),
    api('/api/directory'),
  ]);
  state.matters = matters;
  state.tickets = tickets;
  state.receipts = receipts;
  state.directory = directory;
  renderMatters();
  renderTickets();
  renderReceiptsTable();
  renderDirectory();
  if (state.selectedTicketId) await renderTicketDetail();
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
  $('hub-desk-stats').innerHTML = `<strong>${openCount}</strong> open requests · <strong>${state.matters.length}</strong> active matters · <strong>${state.receipts.length}</strong> verified receipts`;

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
  try {
    state.user = await api('/api/auth/me');
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshData();
    const urlParams = new URLSearchParams(window.location.search);
    const deepTicket = urlParams.get('ticket');
    if (deepTicket && state.tickets.some((t) => t.ticket_id === deepTicket)) {
      state.selectedTicketId = deepTicket;
      renderTickets();
      await renderTicketDetail();
      showWorkspace();
    } else if (goDirectlyToWorkspace) {
      showWorkspace();
    } else {
      showHome();
    }
  } catch {
    localStorage.removeItem('tracer_desk_token');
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
    localStorage.setItem('tracer_desk_token', res.token);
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
$('desk-back-btn').addEventListener('click', showHome);
$('enter-desk-btn').addEventListener('click', showWorkspace);
$('open-discovery-btn').addEventListener('click', () => {
  if (!userHasDiscoveryScope(state.user)) return;
  window.open(siblingUrl('discovery'), 'tracer_discovery');
});

$('open-new-ticket').addEventListener('click', () => $('ticket-modal').classList.remove('hidden'));
$('close-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('cancel-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('refresh-receipts').addEventListener('click', refreshData);

$('new-ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const created = await api('/api/tickets', {
    method: 'POST',
    body: JSON.stringify({
      matter_code: $('nt-matter').value,
      category: $('nt-category').value,
      title: $('nt-title').value,
      description: $('nt-desc').value,
    }),
  });
  $('ticket-modal').classList.add('hidden');
  $('new-ticket-form').reset();
  state.selectedTicketId = created.ticket_id;
  await refreshData();
});

if (state.token) bootAuthenticated();
