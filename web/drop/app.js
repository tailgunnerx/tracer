const $ = (id) => document.getElementById(id);

function formatBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function loadDrops() {
  const res = await fetch('/api/drops');
  const drops = await res.json();
  $('drop-count-badge').textContent = drops.length;
  const el = $('drops-list');
  if (!drops.length) {
    el.innerHTML = `<div class="card"><p class="muted">No incoming data drops yet. Use the Client / Counsel Upload tab to submit a package.</p></div>`;
    return;
  }
  el.innerHTML = drops
    .map(
      (d) => `
      <div class="drop-card">
        <div class="drop-top">
          <div>
            <strong style="font-size:15.5px;">${d.drop_id}</strong> · Matter <strong>#${d.matter_code}</strong> · ${d.collection_source}
            <div class="muted" style="font-size:12px;">Submitted by ${d.sender_name} (${d.sender_email}) · ${d.created_at}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="badge ${d.linked_ticket_id ? 'badge-done' : 'badge-wait'}">
              ${d.linked_ticket_id ? `Ticket ${d.linked_ticket_id}` : 'Awaiting Intake Review'}
            </span>
            ${
              d.linked_ticket_id
                ? ''
                : `<button type="button" class="btn-primary btn-convert-drop" data-drop="${d.drop_id}" style="padding:6px 12px;font-size:12.5px;">Convert to Desk Media Ticket →</button>`
            }
          </div>
        </div>
        <div class="meta-grid">
          <div><strong>Custodian / Source:</strong> ${d.custodian_label}</div>
          <div><strong>Volume:</strong> ${d.file_count} file(s) · ${formatBytes(d.total_bytes)}</div>
          <div><strong>Dedupe Rule:</strong> ${d.dedupe_preference}</div>
          <div><strong>Date Range:</strong> ${d.date_range_filter}</div>
          <div><strong>Confidentiality:</strong> ${d.confidentiality_tier}</div>
          <div><strong>Urgency / Deadline:</strong> ${d.urgency}${d.deadline_date ? ` (Due ${d.deadline_date})` : ''}</div>
        </div>
        ${d.handling_notes ? `<div style="font-size:12.5px;margin-bottom:8px;"><strong>Counsel Instructions:</strong> ${d.handling_notes}</div>` : ''}
        <div class="file-chip-list">
          ${(d.files || [])
            .map((f) => `<span class="file-chip">${f.filename} (${formatBytes(f.byte_size)} · MD5 ${f.md5.slice(0, 8)})</span>`)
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
      btn.disabled = true;
      btn.textContent = 'Creating Desk Ticket...';
      try {
        const resp = await fetch(`/api/drops/${btn.dataset.drop}/convert-ticket`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operator_email: 'pm@ops.local', billing_code: 'L310-INGEST' }),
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

$('refresh-drops-btn').addEventListener('click', loadDrops);

$('drop-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = $('drop-receipt-box');
  const submitBtn = $('drop-submit-btn');
  submitBtn.disabled = true;
  box.classList.remove('hidden', 'err');
  box.textContent = 'Uploading, computing MD5 + SHA-256 hashes, and sealing immutable staging archive...';

  const fd = new FormData();
  fd.append('matter_code', $('d-matter').value.trim());
  fd.append('sender_name', $('d-sender-name').value.trim());
  fd.append('sender_email', $('d-sender-email').value.trim());
  fd.append('custodian_label', $('d-custodian').value.trim());
  fd.append('collection_source', $('d-source').value);
  fd.append('dedupe_preference', $('d-dedupe').value);
  fd.append('date_range_filter', $('d-daterange').value.trim());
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
    box.innerHTML = `
      <strong>Chain-of-Custody Transfer Sealed: ${data.drop_id}</strong><br/>
      Matter <strong>#${data.matter_code}</strong> · <strong>${data.file_count}</strong> file(s) (${formatBytes(data.total_bytes)})<br/>
      Manifest SHA-256: <code>${data.manifest_sha256}</code><br/>
      Status: <strong>Awaiting Intake PM Review</strong> (no ticket auto-created; Intake PM will review and convert in Tracer Desk).
    `;
    $('d-files').value = '';
    await loadDrops();
  } catch (err) {
    box.classList.add('err');
    box.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
  }
});

loadDrops();
