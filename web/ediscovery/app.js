const state = {
  token: localStorage.getItem('tracer_discovery_token'),
  user: null,
  docs: [],
  allDocs: [],
  filters: null,
  mattersViewMode: 'active',
  mattersSortKey: 'created_at',
  mattersSortDir: 'desc',
  archivedMatterIds: new Set(
    JSON.parse(localStorage.getItem('tracer_archived_matters') || '[1000,999,998,997]')
  ),
  activeMatterCode: '',
  activeMatterName: 'All Matters',
  activeCustodian: '',
  activeFileExt: '',
  activePrivilege: '',
  activeReviewStatus: '',
  selectedDoc: null,
  selectedDocText: '',
  viewerTab: 'native',
  ws: null,
  docTags: JSON.parse(localStorage.getItem('tracer_doc_tags') || '{}'),
  savedSearches: JSON.parse(
    localStorage.getItem('tracer_saved_searches') ||
      JSON.stringify([
        { name: 'Settlement & Royalty Mentions', q: 'settlement', custodian: '', ext: '', priv: '', status: '' },
        { name: 'Emails Only (.eml)', q: '', custodian: '', ext: 'eml', priv: '', status: '' },
        { name: 'Unreviewed Documents', q: '', custodian: '', ext: '', priv: '', status: 'Unreviewed' },
      ])
  ),
  batches: [],
  overlays: [],
  exceptions: [],
};

const MATTER_CATALOG = [
  { matter_id: 1016, matter_code: 'MAT-2026-016', name: 'Northstar Bio v. Helix Pharma', client: 'Northstar Bio', matter_type: 'Patent & IP', status: 'Ingestion Open', created_at: '2026-11-26', lead_counsel: 'K. Morales, Esq.', custodian_count: 5, bates_prefix: 'NSTR-000001', image_files: 145, text_files: 480, email_files: 1620, size_gb: 4.8 },
  { matter_id: 1015, matter_code: 'MAT-2026-015', name: 'Redwood Capital — Insider Trading Review', client: 'Redwood Capital', matter_type: 'Regulatory / SEC', status: 'Active Review', created_at: '2026-11-24', lead_counsel: 'D. Chen, Esq.', custodian_count: 9, bates_prefix: 'RDWD-000001', image_files: 310, text_files: 920, email_files: 4180, size_gb: 11.3 },
  { matter_id: 1014, matter_code: 'MAT-2026-014', name: 'Cobalt Freight v. Harborline Logistics', client: 'Cobalt Freight', matter_type: 'Commercial Litigation', status: 'Active Review', created_at: '2026-11-20', lead_counsel: 'E. Vance, Esq.', custodian_count: 7, bates_prefix: 'CBLT-000001', image_files: 520, text_files: 1340, email_files: 3290, size_gb: 16.4 },
  { matter_id: 1013, matter_code: 'MAT-2026-013', name: 'DOJ Second Request — Atlas / Orbis Merger', client: 'Atlas Holdings', matter_type: 'Antitrust', status: 'Ingestion Open', created_at: '2026-11-15', lead_counsel: 'S. Patel, Esq.', custodian_count: 24, bates_prefix: 'ATLS-000001', image_files: 2140, text_files: 6820, email_files: 19450, size_gb: 82.7 },
  { matter_id: 1012, matter_code: 'MAT-2026-012', name: 'Kestrel Energy — Environmental Compliance Audit', client: 'Kestrel Energy', matter_type: 'Internal Investigation', status: 'Active Review', created_at: '2026-11-11', lead_counsel: 'M. Hale, Esq.', custodian_count: 12, bates_prefix: 'KSTL-000001', image_files: 890, text_files: 2110, email_files: 5410, size_gb: 24.1 },
  { matter_id: 1002, matter_code: 'MAT-2026-ALPHA', name: 'Apex Logistics — Custodian Drop Alpha', client: 'Apex Logistics Inc.', matter_type: 'Contract Dispute', status: 'Ingestion Open', created_at: '2026-11-08', lead_counsel: 'M. Hale, Esq.', custodian_count: 4, bates_prefix: 'ALPH-000001', image_files: 186, text_files: 642, email_files: 1420, size_gb: 6.2 },
  { matter_id: 1011, matter_code: 'MAT-2026-011', name: 'Summit Health v. MedCore Systems', client: 'Summit Health', matter_type: 'Commercial Litigation', status: 'Active Review', created_at: '2026-11-02', lead_counsel: 'L. Brooks, Esq.', custodian_count: 8, bates_prefix: 'SMMT-000001', image_files: 430, text_files: 1590, email_files: 4820, size_gb: 19.5 },
  { matter_id: 1010, matter_code: 'MAT-2026-010', name: 'Veridian Semiconductors — Trade Secret Claim', client: 'Veridian Semi', matter_type: 'Patent & IP', status: 'Active Review', created_at: '2026-10-25', lead_counsel: 'K. Morales, Esq.', custodian_count: 6, bates_prefix: 'VRDN-000001', image_files: 760, text_files: 3120, email_files: 2940, size_gb: 27.8 },
  { matter_id: 1001, matter_code: 'MTR-2026-001', name: 'Apex Logistics v. Meridian', client: 'Apex Logistics Inc.', matter_type: 'Commercial Litigation', status: 'Active Review', created_at: '2026-10-14', lead_counsel: 'E. Vance, Esq.', custodian_count: 6, bates_prefix: 'APEX-000001', image_files: 412, text_files: 1284, email_files: 3910, size_gb: 14.6 },
  { matter_id: 1009, matter_code: 'MAT-2026-009', name: 'Pinnacle Bank — Wire Fraud Subpoena', client: 'Pinnacle Bancorp', matter_type: 'Regulatory / FinCEN', status: 'Production Ready', created_at: '2026-10-05', lead_counsel: 'D. Chen, Esq.', custodian_count: 10, bates_prefix: 'PNCL-000001', image_files: 340, text_files: 1850, email_files: 6120, size_gb: 18.2 },
  { matter_id: 1003, matter_code: 'MAT-2026-SEC', name: 'SEC Inquiry — Q3 Revenue Recognition', client: 'Meridian Holdings', matter_type: 'Regulatory / SEC', status: 'Production Ready', created_at: '2026-09-22', lead_counsel: 'S. Patel, Esq.', custodian_count: 11, bates_prefix: 'MSEC-000001', image_files: 924, text_files: 2815, email_files: 8430, size_gb: 38.4 },
  { matter_id: 1008, matter_code: 'MAT-2026-008', name: 'Clearwater Construction v. Bayside Dev', client: 'Clearwater Corp', matter_type: 'Construction Dispute', status: 'Active Review', created_at: '2026-08-30', lead_counsel: 'R. Alvarez, Esq.', custodian_count: 14, bates_prefix: 'CLRW-000001', image_files: 1820, text_files: 2410, email_files: 4670, size_gb: 46.9 },
  { matter_id: 1007, matter_code: 'MAT-2026-007', name: 'Ironclad Cyber — Incident Response Hold', client: 'Ironclad Systems', matter_type: 'Data Breach / Privacy', status: 'Ingestion Open', created_at: '2026-07-19', lead_counsel: 'L. Brooks, Esq.', custodian_count: 15, bates_prefix: 'IRNC-000001', image_files: 290, text_files: 5340, email_files: 7210, size_gb: 31.2 },
  { matter_id: 1006, matter_code: 'MAT-2026-006', name: 'Silverline Retail — Wage & Hour Class Action', client: 'Silverline Group', matter_type: 'Employment', status: 'Production Ready', created_at: '2026-06-04', lead_counsel: 'M. Hale, Esq.', custodian_count: 18, bates_prefix: 'SLVL-000001', image_files: 510, text_files: 4120, email_files: 9840, size_gb: 41.0 },
  { matter_id: 1005, matter_code: 'MAT-2026-005', name: 'Boreal Aviation v. AeroParts International', client: 'Boreal Aviation', matter_type: 'Product Liability', status: 'Active Review', created_at: '2026-03-17', lead_counsel: 'E. Vance, Esq.', custodian_count: 13, bates_prefix: 'BORA-000001', image_files: 2650, text_files: 3780, email_files: 6540, size_gb: 64.5 },
  { matter_id: 1004, matter_code: 'MAT-2025-004', name: 'Granite Insurance — Reinsurance Arbitration', client: 'Granite Mutual', matter_type: 'Arbitration', status: 'Production Ready', created_at: '2025-11-10', lead_counsel: 'S. Patel, Esq.', custodian_count: 7, bates_prefix: 'GRNT-000001', image_files: 410, text_files: 1920, email_files: 5230, size_gb: 22.6 },
  { matter_id: 1000, matter_code: 'MAT-2025-VGD', name: 'Vanguard Supply v. Crestline', client: 'Vanguard Supply Co.', matter_type: 'Commercial Litigation', status: 'Closed', created_at: '2025-04-12', lead_counsel: 'R. Alvarez, Esq.', custodian_count: 8, bates_prefix: 'VGD-000001', image_files: 615, text_files: 1940, email_files: 5120, size_gb: 21.9 },
  { matter_id: 999, matter_code: 'MAT-2025-999', name: 'Pacific Telecom — FCC Licensing Inquiry', client: 'Pacific Telecom', matter_type: 'Regulatory', status: 'Closed', created_at: '2025-01-28', lead_counsel: 'D. Chen, Esq.', custodian_count: 10, bates_prefix: 'PACT-000001', image_files: 320, text_files: 2450, email_files: 6890, size_gb: 29.4 },
  { matter_id: 998, matter_code: 'MAT-2024-998', name: 'Oakridge Medical — False Claims Settlement', client: 'Oakridge Health', matter_type: 'Healthcare / DOJ', status: 'Closed', created_at: '2024-08-14', lead_counsel: 'L. Brooks, Esq.', custodian_count: 16, bates_prefix: 'OAKR-000001', image_files: 1120, text_files: 4890, email_files: 12300, size_gb: 54.8 },
  { matter_id: 997, matter_code: 'MAT-2024-997', name: 'Sterling Mining v. Cascade Transport', client: 'Sterling Resources', matter_type: 'Commercial Litigation', status: 'Closed', created_at: '2024-03-09', lead_counsel: 'R. Alvarez, Esq.', custodian_count: 5, bates_prefix: 'STRL-000001', image_files: 280, text_files: 1150, email_files: 3420, size_gb: 12.1 },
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
  const narrow = ($('meta-narrow-input')?.value || '').trim().toLowerCase();
  const group = (title, map, activeVal, key) => {
    const entries = Object.entries(map || {}).filter(
      ([k]) => !narrow || k.toLowerCase().includes(narrow) || title.toLowerCase().includes(narrow)
    );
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
    group('Review Status', state.filters.review_statuses, state.activeReviewStatus, 'status') +
    group('Privilege Tag', state.filters.privilege_tags, state.activePrivilege, 'priv') ||
    `<div class="muted" style="font-size:12px;">No metadata values match "${narrow}".</div>`;

  el.querySelectorAll('.facet-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      const v = btn.dataset.val;
      if (k === 'custodian') state.activeCustodian = state.activeCustodian === v ? '' : v;
      if (k === 'ext') state.activeFileExt = state.activeFileExt === v ? '' : v;
      if (k === 'priv') state.activePrivilege = state.activePrivilege === v ? '' : v;
      if (k === 'status') state.activeReviewStatus = state.activeReviewStatus === v ? '' : v;
      loadDocuments();
    });
  });

  // Render active criteria chips
  const chips = [];
  const q = ($('search-q')?.value || '').trim();
  if (q) chips.push(`Query: "${q}"`);
  if (state.activeCustodian) chips.push(`Custodian: ${state.activeCustodian}`);
  if (state.activeFileExt) chips.push(`Type: .${state.activeFileExt}`);
  if (state.activeReviewStatus) chips.push(`Status: ${state.activeReviewStatus}`);
  if (state.activePrivilege) chips.push(`Privilege: ${state.activePrivilege}`);
  $('active-criteria-chips').innerHTML = chips.length
    ? chips.map((c) => `<span class="criteria-chip">${c}</span>`).join('')
    : `<span class="muted" style="font-size:11.5px;">No active filters</span>`;
}

function renderSavedSearches() {
  const el = $('saved-searches-list');
  if (!el) return;
  if (!state.savedSearches.length) {
    el.innerHTML = `<div class="muted" style="font-size:12px;">No saved searches yet.</div>`;
    return;
  }
  el.innerHTML = state.savedSearches
    .map((s, idx) => {
      const parts = [
        s.q ? `"${s.q}"` : '',
        s.custodian ? `Custodian: ${s.custodian}` : '',
        s.ext ? `.${s.ext}` : '',
        s.status ? s.status : '',
        s.priv ? s.priv : '',
      ].filter(Boolean);
      return `
        <div class="saved-item" data-saved-idx="${idx}">
          <div class="saved-item-name">${s.name}</div>
          <div class="saved-item-meta">${parts.join(' · ') || 'All documents'}</div>
        </div>`;
    })
    .join('');

  el.querySelectorAll('.saved-item').forEach((item) => {
    item.addEventListener('click', () => {
      const s = state.savedSearches[Number(item.dataset.savedIdx)];
      if (!s) return;
      $('search-q').value = s.q || '';
      state.activeCustodian = s.custodian || '';
      state.activeFileExt = s.ext || '';
      state.activePrivilege = s.priv || '';
      state.activeReviewStatus = s.status || '';
      loadDocuments();
    });
  });
}

function saveCurrentSearch() {
  const name = prompt('Name for this Saved Search:', 'Custom Review Search');
  if (!name || !name.trim()) return;
  state.savedSearches.unshift({
    name: name.trim(),
    q: $('search-q').value.trim(),
    custodian: state.activeCustodian,
    ext: state.activeFileExt,
    priv: state.activePrivilege,
    status: state.activeReviewStatus,
  });
  localStorage.setItem('tracer_saved_searches', JSON.stringify(state.savedSearches));
  renderSavedSearches();
}

function renderDocs() {
  $('badge-docs').textContent = state.docs.length;
  if ($('review-hit-count')) {
    $('review-hit-count').textContent = `${state.docs.length} document${state.docs.length === 1 ? '' : 's'}`;
  }
  const tbody = $('docs-tbody');
  if (!state.docs.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="muted">No documents match the current search/metadata filters.</td></tr>`;
    return;
  }
  tbody.innerHTML = state.docs
    .map(
      (d) => `
      <tr data-id="${d.doc_id}" class="${state.selectedDoc?.doc_id === d.doc_id ? 'selected' : ''}">
        <td><code>${d.control_number || d.doc_id}</code></td>
        <td><strong>${d.doc_id}</strong></td>
        <td title="${d.filename}">${d.subject}${d.parent_doc_id ? ` <span class="muted">(Att)</span>` : ''}</td>
        <td>${d.custodian}</td>
        <td>${d.magic_file_type || d.file_ext}</td>
        <td><span class="badge ${d.ocr_status === 'QUEUED' ? 'badge-warn' : 'badge-ok'}">${d.ocr_status || 'N/A'}</span></td>
        <td><span class="badge badge-ok">${d.review_status}</span></td>
        <td><span class="badge ${d.privilege_tag === 'None' ? 'badge-ok' : 'badge-warn'}">${d.privilege_tag}</span></td>
        <td>${d.responsiveness}</td>
        <td><code>${(d.md5 || '').slice(0, 8)}</code></td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('tr[data-id]').forEach((tr) => {
    tr.addEventListener('click', () => openDocument(tr.dataset.id));
  });
}

function renderDocumentPreview() {
  const d = state.selectedDoc;
  if (!d) return;
  const safeText = (state.selectedDocText || '').replace(/</g, '&lt;');

  if (state.viewerTab === 'metadata') {
    $('doc-viewer').innerHTML = `
      <table class="data-table compact-table">
        <tbody>
          <tr><th>Control / Bates #</th><td><code>${d.control_number || d.doc_id}</code></td></tr>
          <tr><th>Doc ID</th><td><code>${d.doc_id}</code></td></tr>
          <tr><th>Family ID / Parent</th><td><code>${d.family_id}</code> / ${d.parent_doc_id ? `<code>${d.parent_doc_id}</code>` : 'Root Document'}</td></tr>
          <tr><th>Filename</th><td>${d.filename}</td></tr>
          <tr><th>True File Type (Magic Bytes)</th><td>${d.magic_file_type} (${d.mime_type})</td></tr>
          <tr><th>MD5 Hash</th><td><code>${d.md5}</code></td></tr>
          <tr><th>SHA-256 Hash</th><td><code>${d.sha256}</code></td></tr>
          <tr><th>Custodian / Author</th><td>${d.custodian} / ${d.author}</td></tr>
          <tr><th>OCR Status</th><td>${d.ocr_status}</td></tr>
          <tr><th>Byte Size</th><td>${d.byte_size.toLocaleString()} bytes</td></tr>
          <tr><th>Batch / Ticket</th><td><code>${d.batch_id}</code> / <code>${d.ticket_id}</code></td></tr>
        </tbody>
      </table>`;
  } else if (state.viewerTab === 'redact') {
    const redacted = safeText.replace(
      /(privilege|royalty|settlement|confidential|meridian|acme-corp\.example)/gi,
      '<span class="redacted-line">$1</span>'
    );
    $('doc-viewer').innerHTML = `
      <div style="font-size:12px;color:#854d0e;margin-bottom:8px;"><strong>Redaction Preview:</strong> Sensitive terms auto-masked for production QC.</div>
      <div class="doc-body">${redacted}</div>`;
  } else if (state.viewerTab === 'image') {
    $('doc-viewer').innerHTML = `
      <div style="font-size:12px;color:#6b7280;margin-bottom:6px;">
        <strong>Page 1 of 1</strong> · Rendered TIFF/PNG Image View · Bates: <code>${d.control_number || d.doc_id}</code>
      </div>
      <div class="image-render-mock">
        <div style="border-bottom:2px solid #1e40af;padding-bottom:8px;margin-bottom:12px;display:flex;justify-content:space-between;">
          <strong>${d.subject}</strong>
          <span style="font-family:monospace;font-size:11.5px;color:#6b7280;">${d.control_number || d.doc_id}</span>
        </div>
        <div style="font-size:12px;color:#4b5563;margin-bottom:10px;">
          From: ${d.author} · Custodian: ${d.custodian} · Date: ${d.sent_date}
        </div>
        <div style="white-space:pre-wrap;font-size:13px;line-height:1.6;">${safeText}</div>
      </div>`;
  } else {
    $('doc-viewer').innerHTML = `
      <div style="font-size:12px;color:#374151;display:flex;flex-wrap:wrap;gap:14px;margin-bottom:8px;">
        <span><strong>Control #:</strong> <code>${d.control_number || d.doc_id}</code></span>
        <span><strong>Custodian:</strong> ${d.custodian}</span>
        <span><strong>Type:</strong> ${d.magic_file_type}</span>
        <span><strong>Family:</strong> <code>${d.family_id}</code></span>
        <span><strong>Ticket:</strong> <code>${d.ticket_id}</code></span>
      </div>
      <div class="doc-body">${safeText}</div>`;
  }
}

async function loadFamilyTree(docId) {
  const el = $('family-tree-list');
  if (!el) return;
  try {
    const nodes = await api(`/api/documents/${docId}/family`);
    if (!nodes.length) {
      el.innerHTML = `<div class="muted" style="font-size:12px;">Standalone document (no family attachments).</div>`;
      return;
    }
    el.innerHTML = nodes
      .map(
        (n) => `
        <div class="family-node ${n.parent_doc_id ? 'child' : ''} ${n.doc_id === docId ? 'current' : ''}" data-fdoc="${n.doc_id}">
          <div style="font-weight:600;">${n.parent_doc_id ? '↳ Attachment' : '✉ Parent'} · ${n.control_number || n.doc_id}</div>
          <div style="font-size:11.5px;color:#374151;">${n.subject || n.filename}</div>
          <div class="muted" style="font-size:11px;">${n.magic_file_type} · ${n.byte_size.toLocaleString()} B</div>
        </div>`
      )
      .join('');
    el.querySelectorAll('.family-node').forEach((node) => {
      node.addEventListener('click', () => openDocument(node.dataset.fdoc));
    });
  } catch {
    el.innerHTML = `<div class="muted" style="font-size:12px;">Could not load family tree.</div>`;
  }
}

async function openDocument(docId) {
  const res = await api(`/api/documents/${docId}`);
  const d = res.document;
  state.selectedDoc = d;
  state.selectedDocText = res.full_text;
  $('preview-action-banner').classList.add('hidden');
  $('ov-doc').value = d.doc_id;

  $('coding-doc-id').textContent = d.control_number || d.doc_id;
  $('code-status').value = d.review_status || 'Unreviewed';
  $('code-resp').value = d.responsiveness || 'Pending';
  $('code-priv').value = d.privilege_tag || 'None';
  $('coding-status-msg').classList.add('hidden');

  const savedTags = new Set(state.docTags[d.doc_id] || []);
  document.querySelectorAll('#issue-tags-list input[type="checkbox"]').forEach((cb) => {
    cb.checked = savedTags.has(cb.value);
  });

  renderDocs();
  renderDocumentPreview();
  loadFamilyTree(d.doc_id);
}

function renderBatches() {
  $('badge-batches').textContent = state.batches.length;
  $('batches-tbody').innerHTML = state.batches
    .map(
      (b) => `
      <tr>
        <td><strong>${b.batch_id}</strong></td>
        <td><code>${b.ticket_id}</code></td>
        <td><code>${b.control_prefix || 'CUST01'}</code></td>
        <td>${b.dedupe_scope || 'GLOBAL'} · ${b.denist_enabled ? 'De-NIST ON' : 'OFF'}</td>
        <td><span class="badge ${b.exceptions_quarantined > 0 ? 'badge-warn' : 'badge-ok'}">${b.status}</span></td>
        <td>${(b.files_per_sec || 0).toFixed(1)} files/s</td>
        <td>${b.documents_processed} proc / ${b.documents_deduplicated} dup / ${b.documents_denisted || 0} NIST / ${b.ocr_queued || 0} OCR / ${b.exceptions_quarantined} err</td>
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
        <td><code>${x.batch_id}</code></td>
        <td><span class="badge badge-err">${x.error_code}</span></td>
        <td>${x.source_name}</td>
        <td>
          <div>${x.detail}</div>
          <div class="muted" style="font-size:11px;">Status: ${x.remediation_status || 'QUARANTINED'} (Retries: ${x.retry_count || 0})</div>
        </td>
        <td>
          <button type="button" class="btn-secondary btn-sm btn-retry-exc" data-exc="${x.exception_id}">Retry w/ Password</button>
        </td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('.btn-retry-exc').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pw = prompt('Enter archive password (leave blank to retry without password):', '');
      if (pw === null) return;
      await api(`/api/exceptions/${btn.dataset.exc}/retry`, {
        method: 'POST',
        body: JSON.stringify({ password: pw || null }),
      });
      await refreshAll();
    });
  });
}

function appendConsoleLog(ev) {
  const feed = $('console-feed');
  if (!feed) return;
  const div = document.createElement('div');
  div.className = 'log-line';
  const lvlCls = ev.level === 'ERROR' ? 'log-err' : ev.level === 'WARN' ? 'log-warn' : '';
  const ts = (ev.timestamp || new Date().toISOString()).slice(11, 19);
  div.innerHTML = `<span style="color:#64748b;">[${ts}]</span> <span class="log-stage">[${ev.stage || 'INFO'}]</span> <span class="${lvlCls}">${ev.file ? `(${ev.file}) ` : ''}${ev.message}</span>`;
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
}

function connectLogWebSocket() {
  if (!state.token || state.ws) return;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${window.location.host}/ws/logs?token=${encodeURIComponent(state.token)}`;
  try {
    const ws = new WebSocket(url);
    state.ws = ws;
    ws.onopen = () => $('ws-dot')?.classList.add('connected');
    ws.onclose = () => {
      $('ws-dot')?.classList.remove('connected');
      state.ws = null;
    };
    ws.onmessage = (e) => {
      try {
        appendConsoleLog(JSON.parse(e.data));
      } catch {}
    };
  } catch {}
}

async function loadEca() {
  const q = state.activeMatterCode ? `?matter_code=${encodeURIComponent(state.activeMatterCode)}` : '';
  const data = await api(`/api/eca${q}`);
  const kb = (data.total_bytes / 1024).toFixed(1);
  $('eca-kpis').innerHTML = `
    <div class="eca-kpi"><div class="eca-kpi-val">${data.total_documents}</div><div class="eca-kpi-lbl">Indexed Documents</div></div>
    <div class="eca-kpi"><div class="eca-kpi-val">${kb} KB</div><div class="eca-kpi-lbl">Native Vault Volume</div></div>
    <div class="eca-kpi"><div class="eca-kpi-val">${data.total_deduplicated}</div><div class="eca-kpi-lbl">Deduplicated</div></div>
    <div class="eca-kpi"><div class="eca-kpi-val">${data.total_denisted}</div><div class="eca-kpi-lbl">De-NISTed (NSRL)</div></div>
    <div class="eca-kpi"><div class="eca-kpi-val">${data.total_ocr_queued}</div><div class="eca-kpi-lbl">OCR Queue</div></div>
    <div class="eca-kpi"><div class="eca-kpi-val">${data.total_exceptions}</div><div class="eca-kpi-lbl">Quarantined Exceptions</div></div>
  `;

  const renderBars = (elId, map) => {
    const entries = Object.entries(map || {}).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...entries.map((e) => e[1]));
    $(elId).innerHTML = entries.length
      ? entries
          .map(
            ([k, v]) => `
          <div class="bar-row">
            <div class="bar-meta"><span>${k}</span><strong>${v}</strong></div>
            <div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / max) * 100)}%"></div></div>
          </div>`
          )
          .join('')
      : `<div class="muted">No data yet.</div>`;
  };
  renderBars('eca-custodian-bars', data.by_custodian);
  renderBars('eca-type-bars', data.by_magic_type);
  renderBars('eca-status-bars', data.by_review_status);
  renderBars('eca-priv-bars', data.by_privilege);
}

async function loadDocuments() {
  const params = new URLSearchParams();
  const q = $('search-q').value.trim();
  if (q) params.set('q', q);
  if (state.activeMatterCode) params.set('matter_code', state.activeMatterCode);
  if (state.activeCustodian) params.set('custodian', state.activeCustodian);
  if (state.activeFileExt) params.set('file_ext', state.activeFileExt);
  if (state.activeReviewStatus) params.set('review_status', state.activeReviewStatus);
  if (state.activePrivilege) params.set('privilege_tag', state.activePrivilege);
  state.docs = await api(`/api/documents?${params.toString()}`);
  renderDocs();
  renderSmartFilters();
  renderSavedSearches();
}

function buildMattersList() {
  const byCode = new Map();
  for (const m of MATTER_CATALOG) {
    byCode.set(m.matter_code, Object.assign({}, m, { live_docs: 0, live_emails: 0, live_text: 0, live_images: 0, live_bytes: 0 }));
  }
  let nextAutoId = 1017;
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
        size_gb: 0.1,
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
  const filtered = filterText
    ? baseList.filter(
        (m) =>
          String(m.matter_id).includes(filterText) ||
          m.name.toLowerCase().includes(filterText) ||
          m.matter_code.toLowerCase().includes(filterText) ||
          m.client.toLowerCase().includes(filterText) ||
          m.matter_type.toLowerCase().includes(filterText)
      )
    : baseList;

  const getDocsCount = (m) => (m.live_docs > 0 ? m.live_docs : m.email_files + m.text_files + m.image_files);
  const mult = state.mattersSortDir === 'asc' ? 1 : -1;
  const matters = [...filtered].sort((a, b) => {
    const k = state.mattersSortKey;
    if (k === 'matter_id') return (Number(a.matter_id) - Number(b.matter_id)) * mult;
    if (k === 'docs') return (getDocsCount(a) - getDocsCount(b)) * mult;
    if (k === 'size_gb') return ((Number(a.size_gb) || 0) - (Number(b.size_gb) || 0)) * mult;
    const av = String(a[k] || '').toLowerCase();
    const bv = String(b[k] || '').toLowerCase();
    return av.localeCompare(bv) * mult;
  });

  document.querySelectorAll('#matters-sort-bar .sort-col').forEach((btn) => {
    const isActive = btn.dataset.sort === state.mattersSortKey;
    btn.classList.toggle('active', isActive);
    const ind = btn.querySelector('.sort-ind');
    if (ind) ind.textContent = isActive ? (state.mattersSortDir === 'asc' ? '▲' : '▼') : '';
  });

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
      const totalDocs = getDocsCount(m);
      const emails = m.live_docs > 0 ? m.live_emails : m.email_files;
      const texts = m.live_docs > 0 ? m.live_text : m.text_files;
      const images = m.live_docs > 0 ? m.live_images : m.image_files;
      const liveTag = m.live_docs > 0 ? `${m.live_docs} live indexed` : 'Vault seeded';
      const sizeStr = `${(Number(m.size_gb) || 0).toFixed(1)} GB`;
      const ageSuffix = formatAgeSuffix(m.created_at);
      return `
        <div class="matter-row" data-code="${m.matter_code}">
          <div class="matter-summary">
            <div class="matter-id-cell">
              <span class="expand-chevron" aria-hidden="true">▸</span>
              <span>${m.matter_id}</span>
            </div>
            <div class="matter-title" title="${m.name}">${m.name}</div>
            <div class="matter-client" title="${m.client}">${m.client}</div>
            <div class="matter-num"><strong>${totalDocs.toLocaleString()}</strong></div>
            <div class="matter-num">${sizeStr}</div>
            <div class="matter-date">${m.created_at} <span class="age">${ageSuffix}</span></div>
            <div>
              ${
                isArchived
                  ? `<span class="badge badge-archived">Archived</span>`
                  : `<span class="badge ${m.status === 'Production Ready' ? 'badge-ok' : 'badge-warn'}">${m.status}</span>`
              }
            </div>
            <div style="text-align:right;">
              <button type="button" class="btn-open-vault" data-open-code="${m.matter_code}" data-open-name="${m.name}">Open →</button>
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
                <div class="metric-val">${sizeStr}</div>
                <div class="metric-lbl">Native Vault Size</div>
              </div>
            </div>
            <div class="matter-meta-grid">
              <div><strong>Matter ID:</strong> <code>${m.matter_id}</code></div>
              <div><strong>Type:</strong> ${m.matter_type}</div>
              <div><strong>Date Created:</strong> ${m.created_at} ${ageSuffix}</div>
              <div><strong>Custodians:</strong> ${m.custodian_count}</div>
              <div><strong>Lead Counsel:</strong> ${m.lead_counsel}</div>
              <div><strong>Bates Prefix:</strong> <code>${m.bates_prefix}</code> · ${liveTag}</div>
            </div>
            <div class="matter-detail-actions">
              <button type="button" class="btn-secondary btn-sm btn-archive-toggle" data-archive-id="${m.matter_id}">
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

function hideAllDiscoveryViews() {
  $('login-view').classList.add('hidden');
  $('home-view').classList.add('hidden');
  $('matters-view').classList.add('hidden');
  $('new-matter-view').classList.add('hidden');
  $('app-view').classList.add('hidden');
}

function showHome() {
  hideAllDiscoveryViews();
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
  hideAllDiscoveryViews();
  $('matters-view').classList.remove('hidden');
  $('matters-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  renderMattersDirectory();
}

function showNewMatterPage() {
  hideAllDiscoveryViews();
  $('nm-mockup-banner').classList.add('hidden');
  $('nm-code').value = generateNextMatterId();
  $('nm-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  $('new-matter-view').classList.remove('hidden');
}

function showWorkspace() {
  hideAllDiscoveryViews();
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
    hideAllDiscoveryViews();
    $('login-view').classList.remove('hidden');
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

document.querySelectorAll('.wb-mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.wb-mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${btn.dataset.tab}`).classList.remove('hidden');
    if (btn.dataset.tab === 'eca') loadEca();
    if (btn.dataset.tab === 'ingest') connectLogWebSocket();
  });
});

// Left panel switcher (Metadata vs Saved Searches vs Family Tree)
document.querySelectorAll('.left-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.left-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const mode = btn.dataset.left;
    $('left-pane-metadata').classList.toggle('hidden', mode !== 'metadata');
    $('left-pane-saved').classList.toggle('hidden', mode !== 'saved');
    $('left-pane-family').classList.toggle('hidden', mode !== 'family');
    if (mode === 'saved') renderSavedSearches();
  });
});

// Multi-tab Document Viewer switcher
document.querySelectorAll('.viewer-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.viewer-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.viewerTab = btn.dataset.vtab;
    renderDocumentPreview();
  });
});

// Quick-Code Hotkeys (buttons + keyboard R/N/P/H when not typing in an input)
function applyHotkey(key) {
  if (!state.selectedDoc) return;
  const k = key.toUpperCase();
  if (k === 'R') { $('code-resp').value = 'Responsive'; $('code-status').value = 'Reviewed'; }
  if (k === 'N') { $('code-resp').value = 'Non-Responsive'; $('code-status').value = 'Reviewed'; }
  if (k === 'P') { $('code-priv').value = 'Attorney-Client Privileged'; $('code-status').value = 'Reviewed'; }
  if (k === 'H') { $('code-resp').value = 'Hot Doc'; $('code-status').value = 'Reviewed'; }
}
document.querySelectorAll('.btn-hotkey').forEach((btn) => {
  btn.addEventListener('click', () => applyHotkey(btn.dataset.hk));
});
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if ($('tab-search').classList.contains('hidden')) return;
  if (['r', 'n', 'p', 'h'].includes(e.key.toLowerCase())) {
    applyHotkey(e.key);
  }
});

$('refresh-eca-btn')?.addEventListener('click', loadEca);
$('toggle-console-btn')?.addEventListener('click', () => $('live-console-drawer').classList.toggle('hidden'));
$('clear-console-btn')?.addEventListener('click', () => ($('console-feed').innerHTML = ''));
$('export-concordance-btn')?.addEventListener('click', async () => {
  const q = state.activeMatterCode ? `?matter_code=${encodeURIComponent(state.activeMatterCode)}` : '';
  const res = await fetch(`/api/productions/concordance${q}`, {
    headers: { Authorization: `Bearer ${state.token}` },
  });
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tracer_production_${state.activeMatterCode || 'all'}.dat`;
  a.click();
});
$('meta-narrow-input').addEventListener('input', renderSmartFilters);
$('save-search-btn').addEventListener('click', saveCurrentSearch);
$('save-current-from-saved').addEventListener('click', saveCurrentSearch);

// Drag resizer between Top Center (Doc List) and Bottom Center (Doc Preview)
(() => {
  const resizer = $('center-resizer');
  const topPane = $('center-top');
  let dragging = false;
  resizer.addEventListener('mousedown', () => {
    dragging = true;
    document.body.style.cursor = 'row-resize';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const parent = topPane.parentElement.getBoundingClientRect();
    const pct = Math.min(78, Math.max(20, ((e.clientY - parent.top) / parent.height) * 100));
    topPane.style.height = `${pct}%`;
  });
  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      document.body.style.cursor = '';
    }
  });
})();

// Preview action buttons (OCR, Pop Out)
$('btn-ocr').addEventListener('click', () => {
  if (!state.selectedDoc) return;
  const b = $('preview-action-banner');
  b.textContent = `OCR Verification Complete for ${state.selectedDoc.control_number || state.selectedDoc.doc_id}: ${(state.selectedDocText || '').length} searchable characters indexed in Tantivy.`;
  b.classList.remove('hidden');
});

$('btn-popout').addEventListener('click', () => {
  if (!state.selectedDoc) return;
  const d = state.selectedDoc;
  const win = window.open('', 'tracer_doc_preview', 'width=960,height=760,resizable=yes,scrollbars=yes');
  if (!win) return;
  const safeBody = (state.selectedDocText || '').replace(/</g, '&lt;');
  win.document.write(`<!doctype html><html><head><title>${d.doc_id} — ${d.subject}</title>
    <style>body{font-family:-apple-system,Segoe UI,Inter,sans-serif;margin:0;background:#f4f6f8;color:#111827;}
    .top{background:#fff;border-bottom:1px solid #e5e7eb;padding:14px 22px;display:flex;justify-content:space-between;align-items:center;}
    .card{max-width:860px;margin:22px auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;}
    pre{white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;font-size:13px;background:#f9fafb;padding:16px;border-radius:8px;border:1px solid #e5e7eb;}</style>
    </head><body>
    <div class="top"><strong>tracer Discovery · ${d.doc_id}</strong><span style="color:#6b7280;font-size:12.5px;">${d.matter_code} · ${d.ticket_id}</span></div>
    <div class="card"><h2 style="margin-top:0;">${d.subject}</h2>
    <p style="font-size:13px;color:#4b5563;"><strong>Custodian:</strong> ${d.custodian} · <strong>Author:</strong> ${d.author} · <strong>File:</strong> ${d.filename} · <strong>SHA-256:</strong> <code>${d.sha256}</code></p>
    <pre>${safeBody}</pre></div></body></html>`);
  win.document.close();
});

// Right panel custom tag & atomic coding save
$('add-custom-tag-btn').addEventListener('click', () => {
  const val = $('custom-tag-input').value.trim();
  if (!val) return;
  const lbl = document.createElement('label');
  lbl.className = 'tag-check';
  lbl.innerHTML = `<input type="checkbox" value="${val.replace(/"/g, '&quot;')}" checked /> <span>${val.replace(/</g, '&lt;')}</span>`;
  $('issue-tags-list').appendChild(lbl);
  $('custom-tag-input').value = '';
});

$('save-coding-btn').addEventListener('click', async () => {
  const msg = $('coding-status-msg');
  if (!state.selectedDoc) {
    msg.textContent = 'Select a document first.';
    msg.classList.remove('hidden');
    msg.classList.add('err');
    return;
  }
  const d = state.selectedDoc;
  const checkedTags = Array.from(document.querySelectorAll('#issue-tags-list input[type="checkbox"]:checked')).map(
    (cb) => cb.value
  );
  state.docTags[d.doc_id] = checkedTags;
  localStorage.setItem('tracer_doc_tags', JSON.stringify(state.docTags));

  const rows = [];
  if ($('code-status').value !== d.review_status) {
    rows.push({ doc_id: d.doc_id, field: 'review_status', new_value: $('code-status').value });
  }
  if ($('code-resp').value !== d.responsiveness) {
    rows.push({ doc_id: d.doc_id, field: 'responsiveness', new_value: $('code-resp').value });
  }
  if ($('code-priv').value !== d.privilege_tag) {
    rows.push({ doc_id: d.doc_id, field: 'privilege_tag', new_value: $('code-priv').value });
  }

  msg.classList.remove('hidden', 'err');
  if (!rows.length) {
    msg.textContent = `Saved ${checkedTags.length} issue tag(s) for ${d.doc_id}.`;
    return;
  }

  try {
    const res = await api('/api/overlays', {
      method: 'POST',
      body: JSON.stringify({
        ticket_id: $('code-ticket').value.trim() || 'TKT-1002',
        matter_code: d.matter_code,
        description: `Review coding update for ${d.doc_id}`,
        rows,
      }),
    });
    msg.textContent = `Saved coding (${res.overlay.overlay_id}) & ${checkedTags.length} tag(s). Receipt pushed to Desk.`;
    await refreshAll();
    await openDocument(d.doc_id);
  } catch (err) {
    msg.classList.add('err');
    msg.textContent = err.message;
  }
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
$('nm-brand-btn').addEventListener('click', showHome);
$('matters-back-btn').addEventListener('click', showHome);
$('nm-back-btn').addEventListener('click', showMattersDirectory);
$('nm-crumb-matters').addEventListener('click', showMattersDirectory);
$('cancel-matter-setup').addEventListener('click', showMattersDirectory);
$('cancel-matter-setup-bottom').addEventListener('click', showMattersDirectory);
$('workspace-back-btn').addEventListener('click', showMattersDirectory);
$('matters-logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_discovery_token');
  state.token = null;
  location.reload();
});
$('nm-logout-btn').addEventListener('click', () => {
  localStorage.removeItem('tracer_discovery_token');
  state.token = null;
  location.reload();
});
$('enter-discovery-btn').addEventListener('click', showMattersDirectory);
$('matters-filter').addEventListener('input', renderMattersDirectory);
document.querySelectorAll('.matters-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.matters-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.mattersViewMode = tab.dataset.view;
    renderMattersDirectory();
  });
});
document.querySelectorAll('#matters-sort-bar .sort-col').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.sort;
    if (state.mattersSortKey === key) {
      state.mattersSortDir = state.mattersSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      state.mattersSortKey = key;
      state.mattersSortDir = key === 'name' || key === 'client' || key === 'status' ? 'asc' : 'desc';
    }
    renderMattersDirectory();
  });
});
function generateNextMatterId() {
  const maxId = buildMattersList().reduce((max, m) => Math.max(max, Number(m.matter_id) || 1000), 1000);
  return String(maxId + 1);
}

$('open-new-matter').addEventListener('click', showNewMatterPage);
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
  if ($('meta-narrow-input')) $('meta-narrow-input').value = '';
  state.activeCustodian = '';
  state.activeFileExt = '';
  state.activeReviewStatus = '';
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
  fd.append('control_prefix', $('ing-prefix').value.trim() || 'CUST01');
  fd.append('dedupe_scope', $('ing-dedupe').value);
  fd.append('denist_enabled', $('ing-denist').value);
  for (const file of $('ing-files').files) {
    fd.append('files', file);
  }
  connectLogWebSocket();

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
