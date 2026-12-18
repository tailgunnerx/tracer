const $ = (id) => document.getElementById(id);
let staffToken = localStorage.getItem('tracer_drop_staff_token');
let staffUser = null;
try { staffUser = JSON.parse(localStorage.getItem('tracer_drop_staff_user') || 'null'); } catch { staffUser = null; }

// The whole site is locked until a Tracer Desk account signs in; the badge shows who is signed in.
function syncSession() {
  const signedIn = Boolean(staffToken);
  document.body.classList.toggle('signed-out', !signedIn);
  $('drop-auth-gate').classList.toggle('hidden', signedIn);
  $('drop-user-bar').classList.toggle('hidden', !signedIn);
  // A login saved before the badge existed has no user record, so read the name from the token itself.
  if (signedIn && !staffUser) {
    try {
      const c = JSON.parse(atob(staffToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      staffUser = { display_name: c.display_name, email: c.email, role: c.role };
    } catch { /* the badge falls back to "Signed in" */ }
  }
  $('drop-user-name').textContent = staffUser?.display_name || staffUser?.email || 'Signed in';
  $('drop-user-role').textContent = staffUser?.role || '';
}
function clearSession() {
  staffToken = null;
  staffUser = null;
  selectedMatterCode = '';
  localStorage.removeItem('tracer_drop_staff_token');
  localStorage.removeItem('tracer_drop_staff_user');
  syncSession();
}
async function signIn(email, password) {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  staffToken = data.token;
  staffUser = data.user || null;
  localStorage.setItem('tracer_drop_staff_token', staffToken);
  localStorage.setItem('tracer_drop_staff_user', JSON.stringify(staffUser));
  syncSession();
}
let lastReceipt = null;
let allDrops = [];
let selectedMatterCode = '';
let selectedFilter = { type: 'incoming', firm: '', dropId: '', subfolder: '' };


// Escape any value placed into innerHTML. Drop fields come from unauthenticated uploaders.
function esc(v) {
  return String(v ?? "").replace(/[&<>"'`]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;", "`": "&#96;" }[c]));
}
function formatBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function slugify(s, fallback) {
  const clean = (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return clean || fallback;
}

function firmSegmentOf(drop) {
  const email = (drop.sender_email || '').trim();
  const domain = email.includes('@') ? email.split('@')[1].toLowerCase() : '';
  return domain || slugify(drop.sender_name, 'unassigned-firm');
}

function ico(name) {
  return `<img src="/assets/icons/${name}.png" class="ui-ico" alt="" />`;
}

function updateLiveFtpPreview() {
  if ($('drop-origin')) {
    $('drop-origin').textContent = window.location.origin;
    $('drop-origin').href = window.location.origin;
  }
  const firmSlug = slugify($('d-firm')?.value || $('d-sender-email')?.value.split('@')[1], 'client-firm');
  const matter = ($('d-matter')?.value || '').trim() || 'ID';
  if ($('live-ftp-path')) {
    $('live-ftp-path').textContent = `/tracer-ftp/clients/${firmSlug}/Matter_${matter}/incoming/`;
  }
  if ($('tree-firm-node')) $('tree-firm-node').innerHTML = `${ico('firm')} /${esc(firmSlug)}/`;
  if ($('tree-matter-node')) $('tree-matter-node').innerHTML = `${ico('folder')} Matter_${esc(matter)}/`;
}

function deskTicketUrl(ticketId) {
  const { protocol, hostname, port } = window.location;
  if (hostname.startsWith('drop.')) {
    return `${protocol}//${hostname.replace(/^drop\./, 'desk.')}${port ? `:${port}` : ''}/?ticket=${encodeURIComponent(ticketId)}`;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) && hostname !== '127.0.0.1') {
    return `https://desk.${hostname}.nip.io/?ticket=${encodeURIComponent(ticketId)}`;
  }
  return `${protocol}//${hostname}:4001/?ticket=${encodeURIComponent(ticketId)}`;
}

function renderMatterPicker() {
  const tbody = $('staff-matter-tbody');
  if (!tbody) return;
  const q = ($('matter-picker-search')?.value || '').trim().toLowerCase();
  const byMatter = {};
  allDrops.forEach((d) => {
    if (!byMatter[d.matter_code]) {
      byMatter[d.matter_code] = { matter_code: d.matter_code, drops: 0, files: 0, bytes: 0, firms: new Set() };
    }
    byMatter[d.matter_code].drops += 1;
    byMatter[d.matter_code].files += Number(d.file_count || 0);
    byMatter[d.matter_code].bytes += Number(d.total_bytes || 0);
    byMatter[d.matter_code].firms.add(firmSegmentOf(d));
  });
  const matters = Object.values(byMatter).filter((m) => {
    if (!q) return true;
    const firmList = Array.from(m.firms).join(' ');
    return `${m.matter_code} ${firmList}`.toLowerCase().includes(q);
  });
  if (!matters.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted" style="padding:18px;text-align:center;">No matters match "${esc(q || 'current filter')}".</td></tr>`;
    return;
  }
  tbody.innerHTML = matters
    .map(
      (m) => `
      <tr data-open-matter="${esc(m.matter_code)}">
        <td><strong style="color:var(--indigo);">${ico('folder')} #${esc(m.matter_code)}</strong></td>
        <td>${Array.from(m.firms).map((f) => `<code>/${esc(f)}/</code>`).join(' ')}</td>
        <td>${m.drops}</td>
        <td>${m.files}</td>
        <td>${formatBytes(m.bytes)}</td>
        <td style="text-align:right;"><button type="button" class="btn-primary btn-open-matter" data-matter="${esc(m.matter_code)}" style="padding:5px 11px;font-size:12px;">Open FTP →</button></td>
      </tr>`
    )
    .join('');

  const openMatter = (code) => {
    selectedMatterCode = code;
    selectedFilter = { type: 'incoming', firm: '', dropId: '', subfolder: '' };
    $('staff-matter-picker').classList.add('hidden');
    $('staff-explorer-workspace').classList.remove('hidden');
    $('active-matter-banner').textContent = `Matter #${selectedMatterCode}`;
    $('tree-matter-title').textContent = `Matter #${selectedMatterCode} FTP Tree`;
    renderStaffTree();
    renderExplorerPane();
  };

  tbody.querySelectorAll('tr[data-open-matter]').forEach((row) => {
    row.addEventListener('click', () => openMatter(row.dataset.openMatter));
  });
  tbody.querySelectorAll('.btn-open-matter').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMatter(btn.dataset.matter);
    });
  });
}

function renderStaffTree() {
  const treeEl = $('staff-folder-tree');
  if (!treeEl || !selectedMatterCode) return;
  const q = ($('ftp-tree-filter')?.value || '').trim().toLowerCase();
  const matterDrops = allDrops.filter((d) => {
    if (d.matter_code !== selectedMatterCode) return false;
    if (!q) return true;
    return `${firmSegmentOf(d)} ${d.drop_id} ${d.sender_name} ${d.custodian_label}`.toLowerCase().includes(q);
  });

  const firms = {};
  matterDrops.forEach((d) => {
    const firm = firmSegmentOf(d);
    if (!firms[firm]) firms[firm] = [];
    firms[firm].push(d);
  });

  let html = `<button type="button" class="ftree-btn ${selectedFilter.type === 'incoming' ? 'active' : ''}" data-sel-type="incoming">
    <span>${ico('folder')} /01_INCOMING/ (Client Drops)</span><span class="tab-pill">${matterDrops.length}</span>
  </button>`;

  Object.entries(firms).forEach(([firm, drops]) => {
    const isFirmActive = selectedFilter.type === 'firm' && selectedFilter.firm === firm;
    html += `<button type="button" class="ftree-btn ftree-matter ${isFirmActive ? 'active' : ''}" data-sel-type="firm" data-firm="${esc(firm)}">
      <span>${ico('firm')} /${esc(firm)}/</span><span class="tab-pill">${esc(drops.length)}</span>
    </button>`;

    drops.forEach((d) => {
      const isDropActive = selectedFilter.type === 'drop' && selectedFilter.dropId === d.drop_id;
      html += `<button type="button" class="ftree-btn ftree-drop ${isDropActive ? 'active' : ''}" data-sel-type="drop" data-firm="${esc(firm)}" data-drop="${esc(d.drop_id)}">
        <span>${ico('folder')} ${esc(d.drop_id)}/</span><span class="muted" style="font-size:10.5px;">${d.file_count}f</span>
      </button>`;
      const isRaw = selectedFilter.type === 'sub' && selectedFilter.dropId === d.drop_id && selectedFilter.subfolder === '00_RAW_IMMUTABLE';
      const isPrep = selectedFilter.type === 'sub' && selectedFilter.dropId === d.drop_id && selectedFilter.subfolder === '01_PREP_WORKSPACE';
      html += `<button type="button" class="ftree-btn ftree-sub ${isRaw ? 'active' : ''}" data-sel-type="sub" data-firm="${esc(firm)}" data-drop="${esc(d.drop_id)}" data-sub="00_RAW_IMMUTABLE">
        <span>${ico('lock')} 00_RAW_IMMUTABLE/</span>
      </button>`;
      html += `<button type="button" class="ftree-btn ftree-sub ${isPrep ? 'active' : ''}" data-sel-type="sub" data-firm="${esc(firm)}" data-drop="${esc(d.drop_id)}" data-sub="01_PREP_WORKSPACE">
        <span>${ico('edit')} 01_PREP_WORKSPACE/</span>
      </button>`;
    });
  });

  html += `<button type="button" class="ftree-btn ftree-firm ${selectedFilter.type === 'outgoing' ? 'active' : ''}" data-sel-type="outgoing" style="margin-top:10px;border-top:1px solid var(--border);padding-top:10px;">
    <span>${ico('upload')} /02_OUTGOING_PRODUCTIONS/</span><span class="tab-pill">0</span>
  </button>`;

  treeEl.innerHTML = html;
  treeEl.querySelectorAll('.ftree-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedFilter = {
        type: btn.dataset.selType,
        firm: btn.dataset.firm || '',
        dropId: btn.dataset.drop || '',
        subfolder: btn.dataset.sub || '',
      };
      renderStaffTree();
      renderExplorerPane();
    });
  });
}

function renderExplorerPane() {
  if (!selectedMatterCode) return;
  if (selectedFilter.type === 'outgoing') {
    $('ftp-breadcrumb').textContent = `/tracer-ftp/Matter_${selectedMatterCode}/02_OUTGOING_PRODUCTIONS/`;
    $('ftp-folder-actions').innerHTML = `<span class="muted" style="font-size:12px;">Outbound deliverables staged by the production team</span>`;
    $('ftp-files-tbody').innerHTML = `<tr><td colspan="7" class="muted" style="padding:18px;text-align:center;">No outgoing production deliverables staged for Matter #${esc(selectedMatterCode)} yet. Production bundles exported by the production team appear here for counsel pickup.</td></tr>`;
    $('ftp-drop-inspector').innerHTML = '';
    return;
  }

  const matching = allDrops.filter((d) => {
    if (d.matter_code !== selectedMatterCode) return false;
    if (selectedFilter.firm && firmSegmentOf(d) !== selectedFilter.firm) return false;
    if (selectedFilter.dropId && d.drop_id !== selectedFilter.dropId) return false;
    return true;
  });

  let path = `/tracer-ftp/Matter_${selectedMatterCode}/01_INCOMING/`;
  if (selectedFilter.firm) path += `${selectedFilter.firm}/`;
  if (selectedFilter.dropId) path += `${selectedFilter.dropId}/`;
  if (selectedFilter.subfolder) path += `${selectedFilter.subfolder}/`;
  $('ftp-breadcrumb').textContent = path;

  const actionsEl = $('ftp-folder-actions');
  const activeDrop = selectedFilter.dropId ? matching.find((x) => x.drop_id === selectedFilter.dropId) : null;
  if (activeDrop) {
    actionsEl.innerHTML = activeDrop.linked_ticket_id
      ? `<a href="${esc(deskTicketUrl(activeDrop.linked_ticket_id))}" target="tracer_desk" class="badge badge-done" style="text-decoration:none;padding:6px 12px;">Desk Ticket ${esc(activeDrop.linked_ticket_id)} ↗</a>`
      : `<button type="button" class="btn-primary btn-convert-drop" data-drop="${esc(activeDrop.drop_id)}" style="padding:6px 12px;font-size:12.5px;">Convert to Desk Media Ticket →</button>`;
  } else {
    actionsEl.innerHTML = `<span class="muted" style="font-size:12px;">${matching.length} incoming drop(s)</span>`;
  }

  const tbody = $('ftp-files-tbody');
  const rows = [];
  matching.forEach((d) => {
    const firm = firmSegmentOf(d);
    const folderLabel = selectedFilter.subfolder || '01_PREP_WORKSPACE';
    const isRaw = folderLabel === '00_RAW_IMMUTABLE';
    (d.files || []).forEach((f) => {
      rows.push(`
        <tr data-pick-drop="${esc(d.drop_id)}" data-pick-firm="${esc(firm)}">
          <td><strong>${ico('file')} ${esc(f.filename)}</strong><div class="muted" style="font-size:11px;">${esc(d.drop_id)}</div></td>
          <td><code>/${esc(firm)}/</code></td>
          <td><span class="badge badge-done">Incoming</span></td>
          <td><span class="badge ${isRaw ? 'badge-wait' : 'badge-done'}">${isRaw ? 'Read-Only Raw' : 'Editable Prep'}</span></td>
          <td>${formatBytes(f.byte_size)}</td>
          <td><code>${esc((f.sha256 || '').slice(0, 14))}…</code></td>
          <td>${d.linked_ticket_id ? `<a href="${esc(deskTicketUrl(d.linked_ticket_id))}" target="tracer_desk" class="badge badge-done" style="text-decoration:none;">${esc(d.linked_ticket_id)} ↗</a>` : `<span class="badge badge-wait">Awaiting Intake</span>`}</td>
        </tr>`);
    });
  });

  tbody.innerHTML = rows.length
    ? rows.join('')
    : `<tr><td colspan="7" class="muted" style="padding:18px;text-align:center;">No files in this directory segment yet.</td></tr>`;

  tbody.querySelectorAll('tr[data-pick-drop]').forEach((tr) => {
    tr.addEventListener('click', () => {
      selectedFilter = {
        type: 'drop',
        firm: tr.dataset.pickFirm,
        dropId: tr.dataset.pickDrop,
        subfolder: selectedFilter.subfolder || '',
      };
      renderStaffTree();
      renderExplorerPane();
    });
  });

  // Render detailed inspector for selected drop (or all matching drops)
  const insp = $('ftp-drop-inspector');
  const inspectList = activeDrop ? [activeDrop] : matching.slice(0, 5);
  insp.innerHTML = inspectList
    .map(
      (d) => `
      <div class="drop-card" style="margin-bottom:12px;">
        <div class="drop-top">
          <div>
            <strong style="font-size:15px;">${ico('folder')} ${esc(d.drop_id)}</strong> · Firm <code>/${esc(firmSegmentOf(d))}/</code> · Matter <strong>#${esc(d.matter_code)}</strong>
            <div class="muted" style="font-size:12px;">Submitted by ${esc(d.sender_name)} (${esc(d.sender_email)}) · ${esc(d.created_at)}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            ${
              d.linked_ticket_id
                ? `<a href="${esc(deskTicketUrl(d.linked_ticket_id))}" target="tracer_desk" class="badge badge-done" style="text-decoration:none;">Ticket ${esc(d.linked_ticket_id)} ↗</a>`
                : `<button type="button" class="btn-primary btn-convert-drop" data-drop="${esc(d.drop_id)}" style="padding:6px 12px;font-size:12.5px;">Convert to Desk Media Ticket →</button>`
            }
          </div>
        </div>
        <div class="meta-grid">
          <div><strong>Custodian / Source:</strong> ${esc(d.custodian_label)}</div>
          <div><strong>Volume:</strong> ${d.file_count} file(s) · ${formatBytes(d.total_bytes)}</div>
          <div><strong>Ref #:</strong> ${esc(d.subpoena_ref || '—')}</div>
          <div><strong>Processing:</strong> De-NIST ${d.denist_enabled ? 'ON' : 'OFF'} · OCR ${d.ocr_enabled ? 'ON' : 'OFF'} · ${esc(d.dedupe_preference)}</div>
          <div><strong>Confidentiality:</strong> ${esc(d.confidentiality_tier)}</div>
          <div><strong>Urgency:</strong> ${esc(d.urgency)}${d.deadline_date ? ` (Due ${esc(d.deadline_date)})` : ''}</div>
        </div>
        ${d.handling_notes ? `<div style="font-size:12.5px;margin-bottom:8px;"><strong>Counsel Instructions:</strong> ${esc(d.handling_notes)}</div>` : ''}
        <div class="path-box" style="margin-bottom:0;">
          <div><strong>${ico('lock')} Immutable Raw Vault:</strong> <code>${esc(d.raw_path)}</code></div>
          <div><strong>${ico('edit')} Editable Windows Prep Workspace:</strong> <code>${esc(d.prep_path)}</code></div>
          <div><strong>Manifest SHA-256:</strong> <code>${esc(d.manifest_sha256)}</code></div>
        </div>
      </div>`
    )
    .join('');

function showDropToast(message, isError = false) {
  let toast = document.getElementById('drop-app-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'drop-app-toast';
    toast.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:9999;max-width:420px;padding:12px 16px;border-radius:10px;font-size:13px;font-weight:500;box-shadow:0 10px 28px rgba(15,23,42,0.2);transition:opacity 0.2s;';
    document.body.appendChild(toast);
  }
  toast.style.background = isError ? '#fef2f2' : '#ecfdf5';
  toast.style.color = isError ? '#991b1b' : '#065f46';
  toast.style.border = isError ? '1px solid #fca5a5' : '1px solid #6ee7b7';
  toast.textContent = message;
  toast.style.opacity = '1';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toast.style.opacity = '0'; }, 4000);
}

  document.querySelectorAll('.btn-convert-drop').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Creating Desk Ticket...';
      try {
        const resp = await fetch(`/api/drops/${encodeURIComponent(btn.dataset.drop)}/convert-ticket`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${staffToken}`,
          },
          body: JSON.stringify({}),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        showDropToast(`Converted ${btn.dataset.drop} into Desk Media Ticket ${data.ticket_id || ''}.`);
        await loadDrops();
      } catch (err) {
        showDropToast(`Error converting drop: ${err.message}`, true);
        btn.disabled = false;
        btn.textContent = 'Convert to Desk Media Ticket →';
      }
    });
  });
}

async function loadDrops() {
  if (!staffToken) {
    $('staff-login-gate').classList.remove('hidden');
    $('staff-queue-content').classList.add('hidden');
    $('drop-count-badge').textContent = 'Locked';
    return;
  }
  const res = await fetch('/api/drops', {
    headers: { Authorization: `Bearer ${staffToken}` },
  });
  if (res.status === 401) {
    clearSession();
    $('staff-login-gate').classList.remove('hidden');
    $('staff-queue-content').classList.add('hidden');
    return;
  }
  allDrops = await res.json();
  $('staff-login-gate').classList.add('hidden');
  $('staff-queue-content').classList.remove('hidden');
  $('drop-count-badge').textContent = allDrops.length;
  renderMatterPicker();
  if (selectedMatterCode) {
    $('staff-matter-picker').classList.add('hidden');
    $('staff-explorer-workspace').classList.remove('hidden');
    renderStaffTree();
    renderExplorerPane();
  } else {
    $('staff-matter-picker').classList.remove('hidden');
    $('staff-explorer-workspace').classList.add('hidden');
  }
  if (typeof simExplorerSync === 'function') simExplorerSync();
}

// Live FTP folder path updates
['d-firm', 'd-matter', 'd-sender-email'].forEach((id) => {
  $(id)?.addEventListener('input', updateLiveFtpPreview);
});
$('ftp-tree-filter')?.addEventListener('input', renderStaffTree);
$('matter-picker-search')?.addEventListener('input', renderMatterPicker);

// Staged file preview inside FTP dropzone
$('d-files')?.addEventListener('change', () => {
  const files = Array.from($('d-files').files || []);
  const el = $('staged-files-preview');
  if (!files.length) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.innerHTML =
    `<div style="font-weight:600;margin-bottom:4px;">Staged for FTP Transfer (${files.length} file${files.length === 1 ? '' : 's'}):</div>` +
    files.map((f) => `<div>${ico('file')} ${esc(f.name)} <span class="muted">(${formatBytes(f.size)})</span></div>`).join('');
});

const ftpDz = $('ftp-dropzone');
if (ftpDz) {
  ftpDz.addEventListener('dragover', (e) => { e.preventDefault(); ftpDz.classList.add('drag-over'); });
  ftpDz.addEventListener('dragleave', () => ftpDz.classList.remove('drag-over'));
  ftpDz.addEventListener('drop', () => ftpDz.classList.remove('drag-over'));
}

document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('drop-landing-screen')?.classList.add('hidden');
    $('drop-path-back-bar')?.classList.remove('hidden');
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    $(`tab-${btn.dataset.tab}`)?.classList.remove('hidden');
    if (btn.dataset.tab === 'queue') loadDrops();
  });
});

$('staff-login-btn').addEventListener('click', async () => {
  $('staff-login-err').textContent = '';
  try {
    await signIn($('staff-email').value.trim(), $('staff-pass').value);
    $('staff-pass').value = '';
    await loadDrops();
  } catch (err) {
    $('staff-login-err').textContent = err.message;
  }
});

$('gate-login-btn').addEventListener('click', async () => {
  $('gate-err').textContent = '';
  try {
    await signIn($('gate-email').value.trim(), $('gate-pass').value);
    $('gate-pass').value = '';
    loadDrops().catch(() => {});
  } catch (err) {
    $('gate-err').textContent = err.message;
  }
});
$('gate-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('gate-login-btn').click(); });

function doStaffLogout() {
  clearSession();
  loadDrops();
}
$('drop-logout-btn').addEventListener('click', doStaffLogout);
$('staff-logout-btn').addEventListener('click', doStaffLogout);
$('staff-logout-btn-picker')?.addEventListener('click', doStaffLogout);
$('refresh-matters-btn')?.addEventListener('click', loadDrops);
$('switch-matter-btn')?.addEventListener('click', () => {
  selectedMatterCode = '';
  $('staff-explorer-workspace').classList.add('hidden');
  $('staff-matter-picker').classList.remove('hidden');
  renderMatterPicker();
});

$('refresh-drops-btn').addEventListener('click', loadDrops);
$('drop-clear-btn').addEventListener('click', () => {
  $('drop-form').reset();
  $('staged-files-preview').classList.add('hidden');
  $('drop-receipt-box').classList.add('hidden');
  updateLiveFtpPreview();
});

$('drop-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = $('drop-receipt-box');
  const submitBtn = $('drop-submit-btn');
  submitBtn.disabled = true;
  box.classList.remove('hidden', 'err');
  box.textContent = 'Uploading to segmented FTP directory, computing full MD5 + SHA-256 hashes, and sealing immutable archive...';

  const firmName = ($('d-firm')?.value || '').trim();
  const senderLabel = firmName ? `${$('d-sender-name').value.trim()} (${firmName})` : $('d-sender-name').value.trim();

  const fd = new FormData();
  fd.append('matter_code', $('d-matter').value.trim());
  fd.append('subpoena_ref', $('d-subpoena').value.trim());
  fd.append('sender_name', senderLabel);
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
    const res = await fetch('/api/drops', { method: 'POST', headers: { Authorization: `Bearer ${staffToken}` }, body: fd });
    const data = await res.json();
    if (res.status === 401 || res.status === 403) clearSession();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    lastReceipt = data;
    const filesHtml = (data.files || [])
      .map(
        (f) => `<div style="font-size:12px;margin-top:4px;word-break:break-all;">• <strong>${esc(f.filename)}</strong> (${esc(f.byte_size.toLocaleString())} bytes) · MD5: <code>${esc(f.md5)}</code> · SHA-256: <code>${esc(f.sha256)}</code></div>`
      )
      .join('');
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <strong>FTP Transfer Sealed: ${esc(data.drop_id)}</strong>
        <button type="button" id="download-coc-receipt" class="btn-secondary" style="padding:5px 10px;font-size:12px;">Download CoC Receipt (.TXT)</button>
      </div>
      <div style="margin-top:6px;">Directory: <code>${esc($('live-ftp-path').textContent)}${esc(data.drop_id)}/</code> · <strong>${data.file_count}</strong> file(s) · ${formatBytes(data.total_bytes)}</div>
      <div style="word-break:break-all;">Manifest SHA-256: <code>${esc(data.manifest_sha256)}</code></div>
      ${filesHtml}
      <div style="margin-top:6px;">Status: <strong>Awaiting Intake Review</strong> (no ticket auto-created).</div>
    `;
    $('download-coc-receipt').addEventListener('click', () => {
      const txtLines = [
        'TRACER DROP -- CHAIN OF CUSTODY TRANSFER RECEIPT',
        `Drop ID: ${lastReceipt.drop_id}`,
        `Matter ID: #${lastReceipt.matter_code}`,
        `Sender: ${lastReceipt.sender_name} <${lastReceipt.sender_email}>`,
        `Custodian / Source: ${lastReceipt.custodian_label}`,
        `Created UTC: ${lastReceipt.created_at}`,
        `File Count: ${lastReceipt.file_count} (${formatBytes(lastReceipt.total_bytes)})`,
        `Manifest SHA-256: ${lastReceipt.manifest_sha256}`,
        '',
        'SEALED FILES:',
        ...(lastReceipt.files || []).map((f) => `- ${f.filename} (${f.byte_size} bytes) | MD5: ${f.md5} | SHA-256: ${f.sha256}`),
      ];
      const blob = new Blob([txtLines.join('\r\n')], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${lastReceipt.drop_id}_coc_receipt.txt`;
      a.click();
    });
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('d-files').value = '';
    $('staged-files-preview').classList.add('hidden');
  } catch (err) {
    box.classList.add('err');
    box.textContent = err.message;
  } finally {
    submitBtn.disabled = false;
  }
});

updateLiveFtpPreview();
syncSession();
// A saved token that has expired is dropped right away so the sign-in screen shows instead of a broken page.
if (staffToken) {
  fetch('/api/drops', { headers: { Authorization: `Bearer ${staffToken}` } })
    .then((r) => { if (r.status === 401 || r.status === 403) clearSession(); })
    .catch(() => {});
}

// Demo accounts: listed only while Desk reports demo mode.
(async function renderDropDemoAccounts() {
  let status;
  try {
    status = await (await fetch('/api/setup/status')).json();
  } catch {
    return;
  }
  const accounts = status.state === 'demo' ? (status.demo_accounts || []).filter((a) => a.desk_access) : [];
  if (!accounts.length) return;
  // The same demo list shows on the staff sign-in card and on the whole-site sign-in screen.
  for (const [labelId, listId, boxId, emailId, passId] of [
    ['drop-demo-label', 'drop-demo-list', 'drop-demo', 'staff-email', 'staff-pass'],
    ['gate-demo-label', 'gate-demo-list', 'gate-demo', 'gate-email', 'gate-pass'],
  ]) {
    $(labelId).textContent = `Demo accounts (password: ${status.demo_password}):`;
    const list = $(listId);
    for (const a of accounts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary';
      btn.style.fontSize = '12px';
      btn.textContent = a.display_name;
      btn.title = a.email;
      btn.addEventListener('click', () => {
        $(emailId).value = a.email;
        $(passId).value = status.demo_password;
      });
      list.append(btn);
    }
    $(boxId).classList.remove('hidden');
  }
})();
