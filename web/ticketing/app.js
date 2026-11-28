const state = {
  token: localStorage.getItem('tracer_desk_token'),
  user: null,
  matters: [],
  tickets: [],
  receipts: [],
  billing: [],
  sows: [],
  opsReport: null,
  directory: [],
  activeMatterFilter: '',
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

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(3)} GB`;
}

function formatUtc(iso) {
  if (!iso) return '—';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

function statusClass(s) {
  if (s === 'Closed') return 'badge-closed';
  if (s === 'In Progress') return 'badge-progress';
  return 'badge-open';
}

function priorityBadge(p) {
  if (p === 'Court/SEC Deadline') return `<span class="badge badge-deadline">${p}</span>`;
  if (p === 'Rush / Same-Day') return `<span class="badge badge-rush">${p}</span>`;
  return '';
}

function renderMatters() {
  const rail = $('matters-rail');
  const select = $('nt-matter');
  rail.innerHTML =
    `<button type="button" class="matter-chip ${state.activeMatterFilter === '' ? 'active' : ''}" data-mfilter="">
      <span class="matter-dot"></span><span>All Matters (${state.matters.length})</span>
    </button>` +
    state.matters
      .map(
        (m) => `<button type="button" class="matter-chip ${state.activeMatterFilter === m.matter_code ? 'active' : ''}" data-mfilter="${m.matter_code}">
          <span class="matter-dot"></span><span>#${m.matter_code} · ${m.name}</span>
        </button>`
      )
      .join('');

  rail.querySelectorAll('.matter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeMatterFilter = btn.dataset.mfilter;
      renderMatters();
      renderTickets();
      renderReceiptsTable();
    });
  });

  select.innerHTML = state.matters
    .map((m) => `<option value="${m.matter_code}">#${m.matter_code} — ${m.name}</option>`)
    .join('');
  const sowSelect = $('sow-matter');
  if (sowSelect) {
    sowSelect.innerHTML = state.matters
      .map((m) => `<option value="${m.matter_code}">#${m.matter_code} — ${m.name} (${m.client})</option>`)
      .join('');
  }
}

function populateAssigneeDropdowns() {
  const eligible = state.directory.filter((u) => u.desk_access || u.discovery_access);
  const ntAssignee = $('nt-assignee');
  if (ntAssignee) {
    ntAssignee.innerHTML = eligible
      .map(
        (u) => `<option value="${u.email}" ${u.email === 'disco1@tracerlegal.com' ? 'selected' : ''}>${u.display_name} (${u.role})</option>`
      )
      .join('');
  }
  const fAssignee = $('filter-assignee');
  if (fAssignee) {
    const prev = fAssignee.value;
    fAssignee.innerHTML =
      `<option value="">All Assignees</option>` +
      eligible.map((u) => `<option value="${u.email}">${u.display_name}</option>`).join('');
    fAssignee.value = prev;
  }
}

function getFilteredTickets() {
  const q = ($('filter-search')?.value || '').trim().toLowerCase();
  const st = $('filter-status')?.value || '';
  const cat = $('filter-category')?.value || '';
  const pri = $('filter-priority')?.value || '';
  const asg = $('filter-assignee')?.value || '';
  return state.tickets.filter((t) => {
    if (state.activeMatterFilter && t.matter_code !== state.activeMatterFilter) return false;
    if (st && t.status !== st) return false;
    if (cat && t.category !== cat) return false;
    if (pri && t.priority !== pri) return false;
    if (asg && t.assignee_email !== asg) return false;
    if (q) {
      const hay = `${t.ticket_id} ${t.title} ${t.matter_code} ${t.carrier_tracking} ${t.evidence_seal_no} ${t.billing_code}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderTickets() {
  const filtered = getFilteredTickets();
  $('badge-requests').textContent = state.tickets.length;
  const list = $('ticket-list');
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-box">No service requests match the current filters.</div>`;
    return;
  }
  list.innerHTML = filtered
    .map(
      (t) => `
      <div class="ticket-card ${t.ticket_id === state.selectedTicketId ? 'selected' : ''}" data-id="${t.ticket_id}">
        <div class="ticket-top">
          <div class="ticket-meta">${t.ticket_id} · #${t.matter_code}</div>
          <div style="display:flex;gap:5px;flex-wrap:wrap;">
            ${priorityBadge(t.priority)}
            ${t.approval_status === 'Pending Approval' ? `<span class="badge badge-open">Pending QC</span>` : ''}
            <span class="badge ${statusClass(t.status)}">${t.status}</span>
          </div>
        </div>
        <div class="ticket-title">${t.title}</div>
        <div class="ticket-foot">
          <span>${t.category}</span>
          <span>Assignee: ${t.assignee_email}</span>
          ${t.due_date ? `<span>Due: <strong>${t.due_date}</strong></span>` : ''}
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

  if (!state.selectedTicketId || !filtered.some((x) => x.ticket_id === state.selectedTicketId)) {
    state.selectedTicketId = filtered[0].ticket_id;
    renderTickets();
    renderTicketDetail();
  }
}

async function renderTicketDetail() {
  const t = state.tickets.find((x) => x.ticket_id === state.selectedTicketId);
  const panel = $('ticket-detail');
  if (!t) {
    panel.innerHTML = `<div class="empty-box">Select a service request to inspect Chain-of-Custody metadata, approval gates, and verified Zero-PII receipts.</div>`;
    return;
  }

  const linkedReceipts = state.receipts.filter(
    (r) => r.ticket_id === t.ticket_id || r.reference_ticket_id === t.ticket_id
  );
  const comments = await api(`/api/tickets/${t.ticket_id}/comments`).catch(() => []);
  const hasCoc = t.carrier_tracking || t.evidence_seal_no || t.media_serial_no || t.hsm_key_ref || t.source_sha256;
  let checklist = [];
  try {
    checklist = JSON.parse(t.sec_checklist_json || '[]');
  } catch {}

  const assigneeOpts = state.directory
    .map(
      (u) => `<option value="${u.email}" ${u.email === t.assignee_email ? 'selected' : ''}>${u.display_name} (${u.email})</option>`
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

  const cocHtml = hasCoc
    ? `<div class="coc-card">
        <strong style="color:var(--indigo);">Physical Media &amp; Chain-of-Custody (Zero-PII)</strong>
        <div class="coc-grid">
          <div><strong>Carrier / Tracking:</strong> ${t.carrier_tracking || '—'}</div>
          <div><strong>Bag / Seal #:</strong> ${t.evidence_seal_no || '—'}</div>
          <div><strong>Media Serial #:</strong> ${t.media_serial_no || '—'}</div>
          <div><strong>HSM Key Ref:</strong> <code>${t.hsm_key_ref || '—'}</code></div>
          ${t.source_sha256 ? `<div style="grid-column:1/-1;word-break:break-all;"><strong>Source SHA-256:</strong> <code>${t.source_sha256}</code></div>` : ''}
        </div>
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

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <div class="ticket-meta">${t.ticket_id} · #${t.matter_code} · ${t.category}${t.billing_code ? ` · Billing: ${t.billing_code}` : ''}</div>
      <button type="button" id="export-audit-btn" class="btn-secondary btn-sm">Export CoC Audit (JSON)</button>
    </div>
    <h2 style="margin:6px 0 6px;font-size:17.5px;">${t.title}</h2>
    <p style="margin:0 0 10px;color:#374151;font-size:13px;">${t.description}</p>
    <div class="muted" style="font-size:11.5px;margin-bottom:10px;">Created ${formatUtc(t.created_at)} by ${t.requester_email}</div>

    ${approvalHtml}

    <div class="detail-controls">
      <label>
        <span>Status</span>
        <select id="status-select">
          <option ${t.status === 'Open' ? 'selected' : ''}>Open</option>
          <option ${t.status === 'In Progress' ? 'selected' : ''}>In Progress</option>
          <option ${t.status === 'Closed' ? 'selected' : ''}>Closed</option>
        </select>
      </label>
      <label>
        <span>Priority</span>
        <select id="priority-select">
          <option ${t.priority === 'Standard' ? 'selected' : ''}>Standard</option>
          <option ${t.priority === 'Rush / Same-Day' ? 'selected' : ''}>Rush / Same-Day</option>
          <option ${t.priority === 'Court/SEC Deadline' ? 'selected' : ''}>Court/SEC Deadline</option>
        </select>
      </label>
      <label>
        <span>SLA Due Date</span>
        <input id="due-select" type="date" value="${t.due_date || ''}" />
      </label>
      <label>
        <span>Assignee</span>
        <select id="assignee-select">${assigneeOpts}</select>
      </label>
    </div>
    <div id="ticket-detail-error" class="alert-error hidden"></div>

    <!-- 4-Phase Ticket Execution & Mandatory QA Sign-Off Bar -->
    <div class="qa-phase-box">
      <div class="qa-phase-title">Ticket Execution &amp; Mandatory QA Sign-Off Workflow</div>
      <div class="qa-phase-grid">
        <div class="qa-step ${t.phase_intake_by ? 'done' : ''}">
          <div class="qa-step-name">1. CPU Intake</div>
          <div class="qa-step-meta">${t.phase_intake_by ? `✓ ${t.phase_intake_by}` : 'Pending (@cpu)'}</div>
        </div>
        <div class="qa-step ${t.phase_execution_by ? 'done' : ''}">
          <div class="qa-step-name">2. Execution (@disco1)</div>
          <div class="qa-step-meta">${t.phase_execution_by ? `✓ ${t.phase_execution_by}` : 'Pending'}</div>
          ${!t.phase_execution_by ? `<button type="button" class="btn-secondary btn-sm" data-phase="execution">Sign Off Execution</button>` : ''}
        </div>
        <div class="qa-step ${t.phase_qa_by ? 'done' : ''}">
          <div class="qa-step-name">3. Specialist QA (@disco2)</div>
          <div class="qa-step-meta">${t.phase_qa_by ? `✓ ${t.phase_qa_by}` : 'Required before close'}</div>
          ${!t.phase_qa_by ? `<button type="button" class="btn-secondary btn-sm" data-phase="qa">Sign Off QA</button>` : ''}
        </div>
        <div class="qa-step ${t.phase_coord_by ? 'done' : ''}">
          <div class="qa-step-name">4. Coordinator (@coord1)</div>
          <div class="qa-step-meta">${t.phase_coord_by ? `✓ ${t.phase_coord_by}` : 'Final QC required'}</div>
          ${!t.phase_coord_by ? `<button type="button" class="btn-primary btn-sm" data-phase="coord">Final Sign-Off</button>` : ''}
        </div>
      </div>
    </div>

    <!-- Physical-to-Scanned Media Conversion Data Markers (@cpu) -->
    <div class="conv-box">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:12px;text-transform:uppercase;color:#0369a1;">Physical-to-Scanned Media Conversion Markers (@cpu)</strong>
        <span class="badge ${t.conversion_stage === 'QC Verified' ? 'badge-closed' : 'badge-open'}">${t.conversion_stage || 'Not Applicable'}</span>
      </div>
      <div class="detail-controls" style="margin-bottom:8px;">
        <label>
          <span>Media Type</span>
          <select id="conv-media-type">
            ${['Electronic Drop', 'Paper Boxes', 'Encrypted HDD', 'USB Flash', 'CD / DVD']
              .map((opt) => `<option ${t.media_type === opt ? 'selected' : ''}>${opt}</option>`)
              .join('')}
          </select>
        </label>
        <label>
          <span>Conversion Stage</span>
          <select id="conv-stage">
            ${['Not Applicable', 'Received', 'Prepped', 'Scanned / Imaged', 'OCR Complete', 'QC Verified']
              .map((opt) => `<option ${t.conversion_stage === opt ? 'selected' : ''}>${opt}</option>`)
              .join('')}
          </select>
        </label>
        <label>
          <span>Box / Media ID</span>
          <input id="conv-box-id" type="text" value="${t.box_id || ''}" placeholder="BOX-2026-014" />
        </label>
        <label>
          <span>Pages Scanned</span>
          <input id="conv-pages" type="number" min="0" value="${t.pages_scanned || 0}" />
        </label>
        <label>
          <span>Images Created</span>
          <input id="conv-images" type="number" min="0" value="${t.images_created || 0}" />
        </label>
        <div style="display:flex;align-items:flex-end;">
          <button type="button" id="save-conv-btn" class="btn-secondary btn-sm full-width">Save Conversion Markers</button>
        </div>
      </div>
    </div>

    ${cocHtml}
    ${checklistHtml}

    <div class="section-label">
      <span>VERIFIED PROCESSING RECEIPTS (${linkedReceipts.length})</span>
      <span style="font-weight:500;">Zero-PII telemetry</span>
    </div>
    ${
      linkedReceipts.length === 0
        ? `<div class="empty-box">No jobs have been executed under <strong>${t.ticket_id}</strong> yet.</div>`
        : linkedReceipts
            .map(
              (r) => `
          <div class="receipt-mini">
            <div style="display:flex;justify-content:space-between;font-weight:600;">
              <span>${r.receipt_id} · ${r.kind}</span>
              <span>${r.status}</span>
            </div>
            <div class="muted" style="font-size:12px;">
              Operator: ${r.operator_email} · ${formatUtc(r.completed_at)}
              ${r.reference_ticket_id ? ` · Reverts ${r.reference_operation_id} (${r.reference_ticket_id})` : ''}
            </div>
            <div style="margin-top:4px;">
              Processed: <strong>${r.documents_processed}</strong> · Deduped: <strong>${r.documents_deduplicated}</strong> · De-NIST: <strong>${r.documents_denisted || 0}</strong> · Quarantined: <strong>${r.exceptions_quarantined}</strong> · Raw: <strong>${formatBytes(r.raw_bytes)}</strong>
            </div>
          </div>`
            )
            .join('')
    }

    <div class="section-label"><span>ACTIVITY &amp; CHAIN-OF-CUSTODY NOTES (${comments.length})</span><span>Immutable UTC Timestamps</span></div>
    <div>
      ${
        comments.length === 0
          ? `<div class="muted" style="font-size:12.5px;">No activity notes yet.</div>`
          : comments
              .map(
                (c) => `<div class="comment-item">
                  <div class="comment-head">
                    <span><strong>${c.author_name}</strong> <span class="muted">(${c.author_email})</span></span>
                    <span class="comment-ts">${formatUtc(c.created_at)}</span>
                  </div>
                  <div>${c.body}</div>
                </div>`
              )
              .join('')
      }
    </div>
    <form id="comment-form" class="comment-form">
      <input id="comment-input" type="text" placeholder="Add timestamped chain-of-custody or operational note..." required />
      <button type="submit" class="btn-secondary">Post</button>
    </form>
  `;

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
  panel.querySelectorAll('button[data-phase]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/tickets/${t.ticket_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ complete_phase: btn.dataset.phase }),
      });
      await refreshData();
    });
  });
  $('save-conv-btn')?.addEventListener('click', async () => {
    await api(`/api/tickets/${t.ticket_id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        conversion_required: $('conv-stage').value !== 'Not Applicable',
        media_type: $('conv-media-type').value,
        conversion_stage: $('conv-stage').value,
        box_id: $('conv-box-id').value.trim(),
        pages_scanned: Number($('conv-pages').value) || 0,
        images_created: Number($('conv-images').value) || 0,
        conversion_tech: state.user?.email || '',
      }),
    });
    await refreshData();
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
  $('approve-ticket-btn')?.addEventListener('click', async () => {
    await api(`/api/tickets/${t.ticket_id}`, { method: 'PATCH', body: JSON.stringify({ approve: true }) });
    await refreshData();
  });
  $('export-audit-btn').addEventListener('click', async () => {
    const res = await fetch(`/api/tickets/${t.ticket_id}/audit`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${t.ticket_id}_coc_audit.json`;
    a.click();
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
  const list = state.activeMatterFilter
    ? state.receipts.filter((r) => r.matter_code === state.activeMatterFilter)
    : state.receipts;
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
        <td>#${r.matter_code}</td>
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
        <td><strong>#${b.matter_code} · ${b.matter_name}</strong></td>
        <td>${b.client}</td>
        <td>${b.open_tickets} open / ${b.total_tickets} total</td>
        <td>${b.receipt_count}</td>
        <td>${b.total_documents_processed.toLocaleString()}</td>
        <td>${b.total_documents_deduplicated} dup / ${b.total_documents_denisted} NIST</td>
        <td>${formatBytes(b.total_raw_bytes)}</td>
        <td>${formatBytes(b.total_expanded_bytes)}</td>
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
        <td>#${s.matter_code}</td>
        <td>${s.billing_contact}</td>
        <td>$${s.ingestion_rate_per_gb.toFixed(2)}/GB ing · $${s.hosting_rate_per_gb_mo.toFixed(2)}/GB host · $${s.scan_rate_per_page.toFixed(2)}/pg · $${s.production_flat_fee.toFixed(0)} prod</td>
        <td><span class="badge badge-closed">${s.status}</span></td>
      </tr>`
    )
    .join('');
}

function renderBarChart(containerId, items, formatter) {
  const el = $(containerId);
  if (!el) return;
  if (!items.length) {
    el.innerHTML = `<div class="muted" style="font-size:12.5px;">No activity data yet.</div>`;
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

function renderOperationsReport() {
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

  const empBody = $('ops-employees-tbody');
  empBody.innerHTML = (rep.employee_daily_stats || []).length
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
    : `<tr><td colspan="8" class="muted">No employee activity logged yet today.</td></tr>`;

  const profBody = $('ops-profit-tbody');
  profBody.innerHTML = (rep.matter_profitability || []).length
    ? rep.matter_profitability
        .map(
          (m) => `
          <tr>
            <td><strong>#${m.matter_code} · ${m.matter_name}</strong></td>
            <td>${m.client}</td>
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

  const actBody = $('ops-activity-tbody');
  actBody.innerHTML = (rep.recent_activity || []).length
    ? rep.recent_activity
        .map(
          (a) => `
          <tr>
            <td><code>${formatUtc(a.created_at)}</code></td>
            <td><strong>${a.actor_name}</strong></td>
            <td><span class="badge badge-open">${a.action_type}</span></td>
            <td>${a.ticket_id || (a.matter_code ? '#' + a.matter_code : '—')}</td>
            <td>${a.summary}</td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="5" class="muted">No daily activity events recorded yet.</td></tr>`;
}

async function refreshData() {
  const [matters, tickets, receipts, billing, sows, opsReport, directory] = await Promise.all([
    api('/api/matters'),
    api('/api/tickets'),
    api('/api/receipts'),
    api('/api/billing/summary'),
    api('/api/sows').catch(() => []),
    api('/api/reports/operations').catch(() => null),
    api('/api/directory'),
  ]);
  state.matters = matters;
  state.tickets = tickets;
  state.receipts = receipts;
  state.billing = billing;
  state.sows = sows;
  state.opsReport = opsReport;
  state.directory = directory;
  populateAssigneeDropdowns();
  renderMatters();
  renderTickets();
  renderReceiptsTable();
  renderBilling();
  renderSows();
  renderOperationsReport();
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
  if (hostname.startsWith('drop.')) {
    return `${protocol}//${hostname.replace(/^drop\./, `${targetApp}.`)}${port ? ':' + port : ''}`;
  }
  const ports = { desk: '4001', discovery: '4002', drop: '4003' };
  const targetPort = ports[targetApp] || '4001';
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

['filter-search', 'filter-status', 'filter-category', 'filter-priority', 'filter-assignee'].forEach((id) => {
  $(id)?.addEventListener(id === 'filter-search' ? 'input' : 'change', renderTickets);
});

$('nt-category').addEventListener('change', () => {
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
$('desk-back-btn').addEventListener('click', showHome);
$('enter-desk-btn').addEventListener('click', showWorkspace);
$('open-discovery-btn').addEventListener('click', () => {
  if (!userHasDiscoveryScope(state.user)) return;
  window.open(siblingUrl('discovery'), 'tracer_discovery');
});
$('open-drop-btn')?.addEventListener('click', () => {
  window.open(siblingUrl('drop'), 'tracer_drop');
});

$('open-new-ticket').addEventListener('click', () => {
  $('coc-section').classList.toggle('hidden', $('nt-category').value !== 'Ingestion');
  $('ticket-modal').classList.remove('hidden');
});
$('close-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('cancel-modal').addEventListener('click', () => $('ticket-modal').classList.add('hidden'));
$('refresh-receipts').addEventListener('click', refreshData);
$('refresh-billing').addEventListener('click', refreshData);
$('refresh-sows')?.addEventListener('click', refreshData);
$('refresh-reports')?.addEventListener('click', refreshData);
$('export-ceo-report')?.addEventListener('click', () => {
  if (!state.opsReport) return;
  const blob = new Blob([JSON.stringify(state.opsReport, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tracer_ceo_executive_report_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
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

$('new-ticket-form').addEventListener('submit', async (e) => {
  e.preventDefault();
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
      carrier_tracking: $('nt-carrier').value.trim(),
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
  state.selectedTicketId = created.ticket_id;
  await refreshData();
});

if (state.token) {
  bootAuthenticated();
} else {
  $('login-view').classList.remove('hidden');
}
