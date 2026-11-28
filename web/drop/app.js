const $ = (id) => document.getElementById(id);
let staffToken = localStorage.getItem('tracer_drop_staff_token');
let lastReceipt = null;

function formatBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB (${n.toLocaleString()} bytes)`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB (${n.toLocaleString()} bytes)`;
}

function deskTicketUrl(ticketId) {
  const { protocol, hostname, port } = window.location;
  const host = hostname.startsWith('drop.') ? hostname.replace(/^drop\./, 'desk.') : hostname;
  const p = hostname.startsWith('drop.') ? (port ? `:${port}` : '') : ':4001';
  return `${protocol}//${host}${p}/?ticket=${encodeURIComponent(ticketId)}`;
}

async function loadDrops() {
  if (!staffToken) {
    $('staff-login-gate').classList.remove('hidden');
    $('staff-queue-content').classList.add('hidden');
    $('drop-count-badge').textContent = '🔒';
    return;
  }
  const res = await fetch('/api/drops', {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  if (res.status === 401) {
    staffToken = null;
    localStorage.removeItem('tracer_drop_staff_token');
    $('staff-login-gate').classList.remove('hidden');
    $('staff-queue-content').classList.add('hidden');
    return;
  }
  const drops = await res.json();
  $('staff-login-gate').classList.add('hidden');
  $('staff-queue-content').classList.remove('hidden');
  $('drop-count-badge').textContent = drops.length;

  const el = $('drops-list');
  if (!drops.length) {
    el.innerHTML = `<div class="card"><p class="muted">No incoming data drops yet.</p></div>`;
    return;
  }
  el.innerHTML = drops
    .map(
      (d) => `
      <div class="drop-card">
        <div class="drop-top">
          <div>
            <strong style="font-size:15.5px;">${d.drop_id}</strong> · Matter <strong>#${d.matter_code}</strong> · ${d.drop_intent || d.collection_source}
            <div class="muted" style="font-size:12px;">Submitted by ${d.sender_name} (${d.sender_email}) · ${d.created_at}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            ${
              d.linked_ticket_id
                ? `<a href="${deskTicketUrl(d.linked_ticket_id)}" target="tracer_desk" class="badge badge-done" style="text-decoration:none;">Ticket ${d.linked_ticket_id} ↗</a>`
                : `<span class="badge badge-wait">Awaiting Intake Review</span>
                   <button type="button" class="btn-primary btn-convert-drop" data-drop="${d.drop_id}" style="padding:6px 12px;font-size:12.5px;">Convert to Desk Media Ticket →</button>`
            }
          </div>
        </div>
        <div class="meta-grid">
          <div><strong>Custodian / Source:</strong> ${d.custodian_label}</div>
          <div><strong>Volume:</strong> ${d.file_count} file(s) · ${formatBytes(d.total_bytes)}</div>
          <div><strong>Subpoena Ref:</strong> ${d.subpoena_ref || '—'}</div>
          <div><strong>HSM Key Ref:</strong> <code>${d.hsm_key_ref || 'None'}</code></div>
          <div><strong>TZ Normalization:</strong> ${d.source_timezone || 'UTC'} → ${d.target_timezone || 'UTC'}</div>
          <div><strong>Processing:</strong> De-NIST ${d.denist_enabled ? 'ON' : 'OFF'} · OCR ${d.ocr_enabled ? 'ON' : 'OFF'} · ${d.dedupe_preference}</div>
          <div><strong>Date Range:</strong> ${d.date_range_filter} (${d.date_filter_scope || 'Family-Inclusive'})</div>
          <div><strong>Confidentiality:</strong> ${d.confidentiality_tier}</div>
          <div><strong>Urgency / Deadline:</strong> ${d.urgency}${d.deadline_date ? ` (Due ${d.deadline_date})` : ''}</div>
        </div>
        ${d.handling_notes ? `<div style="font-size:12.5px;margin-bottom:8px;"><strong>Counsel Instructions:</strong> ${d.handling_notes}</div>` : ''}
        <div class="file-chip-list">
          ${(d.files || [])
            .map(
              (f) => `<div class="file-chip" style="word-break:break-all;">
                <strong>${f.filename}</strong> (${f.byte_size.toLocaleString()} bytes) · MD5: <code>${f.md5}</code> · SHA-256: <code>${f.sha256}</code>
              </div>`
            )
            .join('')}
        </div>
        <div class="path-box">
          <div><strong>Immutable Raw Vault:</strong> <code>${d.raw_path}</code></div>
          <div><strong>Editable Windows Prep Workspace:</strong> <code>${d.prep_path}</code></div>
          <div><strong>Manifest SHA-256:</strong> <code>${d.manifest_sha256}</code></div>
        </div>
      </div>`
    )
    .join('');

  el.querySelectorAll('.btn-convert-drop').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`Convert ${btn.dataset.drop} into an actionable Media Intake Ticket in tracer Desk?`)) return;
      btn.disabled = true;
      btn.textContent = 'Creating Desk Ticket...';
      try {
        const resp = await fetch(`/api/drops/${btn.dataset.drop}/convert-ticket`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${staffToken}`,
          },
          body: JSON.stringify({ billing_code: 'L310-INGEST' }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        await loadDrops();
      } catch (err) {
        alert(`Error converting drop: ${err.message}`);
        btn.disabled = false;
        btn.textContent = 'Convert to Desk Media Ticket →';
      }
    });
  });
}

document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${btn.dataset.tab}`).classList.remove('hidden');
    if (btn.dataset.tab === 'queue') loadDrops();
  });
});

$('staff-login-btn').addEventListener('click', async () => {
  $('staff-login-err').textContent = '';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: $('staff-email').value.trim(), password: $('staff-pass').value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    staffToken = data.token;
    localStorage.setItem('tracer_drop_staff_token', staffToken);
    $('staff-pass').value = '';
    await loadDrops();
  } catch (err) {
    $('staff-login-err').textContent = err.message;
  }
});

$('staff-logout-btn').addEventListener('click', () => {
  staffToken = null;
  localStorage.removeItem('tracer_drop_staff_token');
  loadDrops();
});

$('refresh-drops-btn').addEventListener('click', loadDrops);
$('drop-clear-btn').addEventListener('click', () => {
  $('drop-form').reset();
  $('drop-receipt-box').classList.add('hidden');
});

$('drop-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = $('drop-receipt-box');
  const submitBtn = $('drop-submit-btn');
  submitBtn.disabled = true;
  box.classList.remove('hidden', 'err');
  box.textContent = 'Uploading, computing full MD5 + SHA-256 hashes, and sealing immutable staging archive...';

  const fd = new FormData();
  fd.append('matter_code', $('d-matter').value.trim());
  fd.append('subpoena_ref', $('d-subpoena').value.trim());
  fd.append('sender_name', $('d-sender-name').value.trim());
  fd.append('sender_email', $('d-sender-email').value.trim());
  fd.append('custodian_label', $('d-custodian').value.trim());
  fd.append('drop_intent', $('d-intent').value);
  fd.append('collection_source', $('d-source').value);
  fd.append('hsm_key_ref', $('d-hsm').value.trim());
  fd.append('source_timezone', $('d-src-tz').value);
  fd.append('target_timezone', $('d-tgt-tz').value);
  fd.append('dedupe_preference', $('d-dedupe').value);
  fd.append('denist_enabled', String($('d-denist').checked));
  fd.append('ocr_enabled', String($('d-ocr').checked));
  fd.append('date_range_filter', $('d-daterange').value.trim());
  fd.append('date_filter_scope', $('d-date-scope').value);
  fd.append('confidentiality_tier', $('d-conf').value);
  fd.append('urgency', $('d-urgency').value);
  fd.append('deadline_date', $('d-deadline').value);
  fd.append('handling_notes', $('d-notes').value.trim());
  for (const file of $('d-files').files) {
    fd.append('files', file);
  }

  try {
    const res = await fetch('/api/drops', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    lastReceipt = data;
    const filesHtml = (data.files || [])
      .map(
        (f) => `<div style="font-size:12px;margin-top:4px;word-break:break-all;">• <strong>${f.filename}</strong> (${f.byte_size.toLocaleString()} bytes) · MD5: <code>${f.md5}</code> · SHA-256: <code>${f.sha256}</code></div>`
      )
      .join('');
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <strong>Chain-of-Custody Transfer Sealed: ${data.drop_id}</strong>
        <button type="button" id="download-coc-receipt" class="btn-secondary" style="padding:5px 10px;font-size:12px;">Download CoC Receipt (JSON)</button>
      </div>
      <div style="margin-top:6px;">Matter <strong>#${data.matter_code}</strong> · <strong>${data.file_count}</strong> file(s) · ${formatBytes(data.total_bytes)}</div>
      <div style="word-break:break-all;">Manifest SHA-256: <code>${data.manifest_sha256}</code></div>
      ${filesHtml}
      <div style="margin-top:6px;">Status: <strong>Awaiting Intake PM Review</strong> (no ticket auto-created).</div>
    `;
    $('download-coc-receipt').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(lastReceipt, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${lastReceipt.drop_id}_coc_receipt.json`;
      a.click();
    });
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('d-files').value = '';
  } catch (err) {
    box.classList.add('err');
    box.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
  }
});
