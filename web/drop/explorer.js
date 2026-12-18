// Simulated explorer for administrators and IT. It looks like a Windows file explorer over the drops:
//   matter  >  FROM / TO  >  drop  >  files.
// Moving, new folders and "Extract here" only change this simulated view. The stored files are never changed.
// Loaded after app.js; it uses $, esc, formatBytes, ico, staffToken and clearSession from there.

let sxOn = false;
let sxAllowed = null; // null = not asked yet for this sign-in
let sxAskedFor = null;
const sx = { cwd: '/', entries: [], selected: null, back: [], fwd: [], open: new Set(['/']), kids: new Map(), view: 'table', loadText: null };

async function sxApi(method, url, body, raw) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${staffToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { clearSession(); throw new Error('Your sign-in expired. Sign in again.'); }
  if (raw && res.ok) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function sxMsg(text, bad) {
  const el = $('sx-msg');
  el.textContent = text || '';
  el.style.color = bad ? '#b91c1c' : 'var(--muted)';
}

const sxName = (p) => p.split('/').filter(Boolean).pop() || '';
const sxParent = (p) => { const s = p.split('/').filter(Boolean); s.pop(); return '/' + s.join('/'); };
const sxJoin = (d, n) => (d === '/' ? '/' + n : d + '/' + n);
function sxType(e) {
  if (e.kind === 'dir') return 'File folder';
  const ext = (e.name.match(/\.([^.]+)$/) || [])[1];
  return ext ? `${ext.toUpperCase()} file` : 'File';
}
function sxDate(s) {
  const d = new Date(s);
  return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

// ---- show or hide the explorer ------------------------------------------------------------------

async function simExplorerSync() {
  const bar = $('sx-bar');
  if (!bar) return;
  if (!staffToken) { sxAllowed = null; sxAskedFor = null; sxOn = false; bar.classList.add('hidden'); $('sx').classList.add('hidden'); return; }
  if (sxAskedFor !== staffToken) {
    sxAskedFor = staffToken;
    try {
      const st = await sxApi('GET', '/api/explorer/status');
      sxAllowed = Boolean(st.enabled && st.allowed);
    } catch { sxAllowed = false; }
  }
  bar.classList.toggle('hidden', !sxAllowed);
  if (!sxAllowed) { sxOn = false; $('sx').classList.add('hidden'); return; }
  $('sx').classList.toggle('hidden', !sxOn);
  $('sx-toggle').textContent = sxOn ? 'Back to the matter queue' : 'Open simulated explorer';
  if (sxOn) {
    $('staff-matter-picker').classList.add('hidden');
    $('staff-explorer-workspace').classList.add('hidden');
  }
}

$('sx-toggle')?.addEventListener('click', async () => {
  sxOn = !sxOn;
  await simExplorerSync();
  if (sxOn) { await sxGo('/', { push: false }); } else { loadDrops(); }
});

// ---- navigation and listing -----------------------------------------------------------------------

async function sxGo(path, opts = {}) {
  try {
    const data = await sxApi('GET', `/api/explorer/list?path=${encodeURIComponent(path)}`);
    if (opts.push !== false && sx.cwd !== data.path) { sx.back.push(sx.cwd); sx.fwd = []; }
    sx.cwd = data.path;
    sx.entries = data.entries;
    sx.selected = null;
    sx.kids.set(data.path, data.entries.filter((e) => e.kind === 'dir'));
    // Keep the tree open down to the current folder.
    let acc = '/';
    sx.open.add('/');
    for (const s of data.path.split('/').filter(Boolean)) { acc = sxJoin(acc, s); sx.open.add(acc); }
    sxMsg('');
    await sxEnsureTree();
    sxRender();
    sxPreview(null);
  } catch (e) { sxMsg(e.message, true); }
}

async function sxEnsureTree() {
  const need = [...sx.open].filter((p) => !sx.kids.has(p));
  await Promise.all(need.map(async (p) => {
    try {
      const d = await sxApi('GET', `/api/explorer/list?path=${encodeURIComponent(p)}`);
      sx.kids.set(p, d.entries.filter((e) => e.kind === 'dir'));
    } catch { sx.kids.set(p, []); }
  }));
}

function sxRender() {
  // address bar
  const parts = sx.cwd.split('/').filter(Boolean);
  let acc = '/';
  $('sx-crumbs').innerHTML =
    `<button type="button" class="sx-crumb" data-go="/">All matters</button>` +
    parts.map((s) => { acc = sxJoin(acc, s); return `<span class="sx-sep">›</span><button type="button" class="sx-crumb" data-go="${esc(acc)}">${esc(s)}</button>`; }).join('');
  $('sx-back').disabled = !sx.back.length;
  $('sx-fwd').disabled = !sx.fwd.length;
  $('sx-up').disabled = sx.cwd === '/';
  $('sx-newfolder').disabled = parts.length < 3;
  sxToolbar();

  // list
  const rows = sx.entries.map((e) => `
    <tr class="sx-row${sx.selected === e.path ? ' sel' : ''}" draggable="${parts.length >= 2 || e.kind === 'file' ? 'true' : 'false'}" data-path="${esc(e.path)}" data-kind="${e.kind}">
      <td><img src="/assets/icons/${e.kind === 'dir' ? 'folder' : 'file'}.png" class="ui-ico" alt="" /> ${esc(e.name)}${e.is_zip ? ' <span class="sx-tag">zip</span>' : ''}</td>
      <td>${esc(sxDate(e.modified))}</td><td>${esc(sxType(e))}</td>
      <td style="text-align:right;">${e.kind === 'dir' ? '' : esc(formatBytes(e.size))}</td></tr>`).join('');
  $('sx-list').innerHTML = rows || `<tr><td colspan="4" class="muted" style="padding:18px;">This folder is empty.</td></tr>`;

  // tree
  const node = (path, label, level) => {
    const kids = sx.kids.get(path) || [];
    const isOpen = sx.open.has(path);
    return `<div class="sx-node${path === sx.cwd ? ' cur' : ''}" style="padding-left:${6 + level * 14}px" data-tree="${esc(path)}" data-kind="dir">` +
      `<span class="sx-caret" data-toggle="${esc(path)}">${path === '/' || kids.length || !sx.kids.has(path) ? (isOpen ? '▾' : '▸') : '·'}</span> ` +
      `<img src="/assets/icons/folder.png" class="ui-ico" alt="" /> ${esc(label)}</div>` +
      (isOpen ? kids.map((k) => node(k.path, k.name, level + 1)).join('') : '');
  };
  $('sx-tree').innerHTML = node('/', 'All matters', 0);
}

function sxToolbar() {
  const sel = sx.entries.find((e) => e.path === sx.selected);
  $('sx-extract').disabled = !(sel && sel.is_zip);
  $('sx-moveto').disabled = !sel;
}

// ---- preview --------------------------------------------------------------------------------------

function sxParseLoad(text, name) {
  const lower = name.toLowerCase();
  let delim, quote = '"';
  if (text.includes('\u0014')) { delim = '\u0014'; quote = '\u00fe'; }
  else if (lower.endsWith('.opt')) delim = ',';
  else {
    const head = text.slice(0, 4000);
    const counts = { '\t': (head.match(/\t/g) || []).length, '|': (head.match(/\|/g) || []).length, ',': (head.match(/,/g) || []).length };
    delim = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (!delim || delim[1] === 0) return null;
    delim = delim[0];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const cells = [];
    let cur = '', inq = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === quote && delim !== '\u0014') {
        if (inq && line[i + 1] === quote) { cur += quote; i++; } else inq = !inq;
      } else if (ch === delim && !inq) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    rows.push(delim === '\u0014' ? cells.map((c) => c.replace(/^\u00fe|\u00fe$/g, '')) : cells);
    if (rows.length >= 301) break;
  }
  return { rows, header: !lower.endsWith('.opt') && !lower.endsWith('.lst') };
}

const SX_OPT_COLS = ['Image key', 'Volume', 'Image path', 'Doc break', 'Box break', 'Folder break', 'Pages'];
const sxLooksLikePath = (v) => /[\\/]/.test(v) && /\.[A-Za-z0-9]{2,5}$/.test(v.trim());

function sxTable(parsed, name) {
  const lower = name.toLowerCase();
  let head = parsed.header ? parsed.rows[0] : (lower.endsWith('.opt') ? SX_OPT_COLS.slice(0, parsed.rows[0].length) : parsed.rows[0].map((_, i) => `Column ${i + 1}`));
  const body = parsed.header ? parsed.rows.slice(1) : parsed.rows;
  const cols = Math.min(head.length, 30);
  const cell = (v) => sxLooksLikePath(v)
    ? `<a href="#" class="sx-pathlink" data-path="${esc(v)}" title="Open this file">${esc(v)}</a>` : esc(v);
  return `<div class="sx-tablewrap"><table class="sx-table"><thead><tr>${head.slice(0, cols).map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>` +
    body.slice(0, 200).map((r) => `<tr>${r.slice(0, cols).map((c) => `<td>${cell(c)}</td>`).join('')}</tr>`).join('') +
    `</tbody></table></div>` + (body.length > 200 ? `<div class="muted" style="font-size:11.5px;">Showing the first 200 rows.</div>` : '');
}

async function sxPreview(path) {
  const pane = $('sx-preview');
  if (!path) { pane.innerHTML = `<div class="muted" style="padding:14px;font-size:13px;">Select a file to look inside it. Double-click a folder to open it. Select a zip to check it, then choose <strong>Extract here</strong>.</div>`; return; }
  pane.innerHTML = `<div class="muted" style="padding:14px;">Loading…</div>`;
  const entry = sx.entries.find((e) => e.path === path);
  try {
    if (entry && entry.kind === 'dir') {
      const n = (sx.kids.get(path) || []).length;
      pane.innerHTML = `<div class="sx-ph"><strong>${esc(entry.name)}</strong><div class="muted">File folder</div></div>`; return;
    }
    const p = await sxApi('GET', `/api/explorer/preview?path=${encodeURIComponent(path)}`);
    if (sx.selected !== path && entry) return;
    const head = `<div class="sx-ph"><strong>${esc(p.name)}</strong><div class="muted">${esc(formatBytes(p.size))}</div><div class="muted sx-fullpath">${esc(p.path)}</div></div>`;
    if (p.kind === 'archive') {
      const z = await sxApi('GET', `/api/explorer/zip?path=${encodeURIComponent(path)}`);
      const types = z.by_type.map((t) => `<tr><td>.${esc(t.ext)}</td><td style="text-align:right;">${t.files}</td><td style="text-align:right;">${esc(formatBytes(t.bytes))}</td></tr>`).join('');
      pane.innerHTML = head + `<div class="sx-pad"><div><strong>${z.files}</strong> files in <strong>${z.folders}</strong> folders, ${esc(formatBytes(z.uncompressed_bytes))} unpacked.</div>` +
        (z.warnings.length ? `<ul class="sx-warn">${z.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : `<div class="sx-ok">Nothing unusual found.</div>`) +
        `<table class="sx-table" style="margin-top:8px;"><thead><tr><th>Type</th><th style="text-align:right;">Files</th><th style="text-align:right;">Size</th></tr></thead><tbody>${types}</tbody></table>` +
        `<button type="button" class="btn-primary" id="sx-extract2" style="margin-top:10px;">Extract here</button></div>`;
      $('sx-extract2').addEventListener('click', sxExtract);
    } else if (p.kind === 'image') {
      const res = await sxApi('GET', `/api/explorer/image?path=${encodeURIComponent(path)}`, null, true);
      const size = res.headers.get('x-image-size') || '';
      const url = URL.createObjectURL(await res.blob());
      pane.innerHTML = head + `<div class="sx-pad"><div class="muted" style="margin-bottom:6px;">${esc(size)} · click the page to switch between fit and full size</div><div class="sx-imgwrap"><img class="sx-img fit" src="${url}" alt="" /></div></div>`;
      pane.querySelector('.sx-img').addEventListener('click', (e) => e.target.classList.toggle('fit'));
    } else if (p.kind === 'text') {
      sx.loadText = p;
      const lower = p.name.toLowerCase();
      const loadFile = /\.(dat|opt|lst|csv|tsv)$/.test(lower);
      const parsed = loadFile ? sxParseLoad(p.text, p.name) : null;
      const doubled = /[A-Za-z0-9_]\\\\[A-Za-z0-9_]/.test(p.text);
      const notes = `<div class="muted" style="font-size:11.5px;">${esc(p.encoding)}${p.truncated ? ' · showing the first 256 KB' : ''}</div>` +
        (doubled ? `<div class="sx-warn-inline">This file has doubled backslashes (\\\\) in its paths.</div>` : '');
      const raw = `<pre class="sx-pre">${esc(p.text.replace(/\u0014/g, ' \u2502 ').replace(/\u00fe/g, '|'))}</pre>`;
      pane.innerHTML = head + `<div class="sx-pad">${notes}` +
        (parsed && parsed.rows.length ? `<div class="sx-seg"><button type="button" data-v="table" class="${sx.view === 'table' ? 'on' : ''}">Table</button><button type="button" data-v="raw" class="${sx.view === 'raw' ? 'on' : ''}">Raw text</button></div><div id="sx-view"></div>` : `<div id="sx-view">${raw}</div>`) + `</div>`;
      if (parsed && parsed.rows.length) {
        const paint = () => { $('sx-view').innerHTML = sx.view === 'table' ? sxTable(parsed, p.name) : raw; pane.querySelectorAll('.sx-seg button').forEach((b) => b.classList.toggle('on', b.dataset.v === sx.view)); };
        pane.querySelectorAll('.sx-seg button').forEach((b) => b.addEventListener('click', () => { sx.view = b.dataset.v; paint(); }));
        paint();
      }
    } else {
      pane.innerHTML = head + `<div class="sx-pad muted">This file type can't be shown here.</div>`;
    }
  } catch (e) { pane.innerHTML = `<div class="sx-pad" style="color:#b91c1c;">${esc(e.message)}</div>`; }
}

// A path in a load file is read from the production folder: the folder above DATA, or the load file's own folder.
async function sxOpenLoadPath(raw) {
  const sel = sx.selected;
  if (!sel) return;
  const rel = raw.trim().replace(/\\+/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
  const dir = sxParent(sel);
  const root = /^data$/i.test(sxName(dir)) ? sxParent(dir) : dir;
  const target = sxJoin(root, rel.join('/')).replace(/\/+/g, '/');
  try {
    const parent = sxParent(target);
    const d = await sxApi('GET', `/api/explorer/list?path=${encodeURIComponent(parent)}`);
    sx.cwd = d.path; sx.entries = d.entries; sx.selected = target;
    sx.back.push(dir);
    await sxEnsureTree(); sxRender(); sxPreview(target);
  } catch {
    $('sx-preview').insertAdjacentHTML('afterbegin', `<div class="sx-warn-inline" style="margin:8px;">Nothing at ${esc(target)}. Extract the zip first, or check the path in the load file.</div>`);
  }
}

// ---- actions --------------------------------------------------------------------------------------

async function sxExtract() {
  const sel = sx.entries.find((e) => e.path === sx.selected);
  if (!sel || !sel.is_zip) return;
  try {
    sxMsg('Extracting…');
    const r = await sxApi('POST', '/api/explorer/extract', { path: sel.path });
    sx.kids.delete(sx.cwd);
    await sxGo(sx.cwd, { push: false });
    sxMsg(`Extracted ${r.files} files into ${sxName(r.folder)}${r.skipped ? `, skipped ${r.skipped} unsafe entr${r.skipped === 1 ? 'y' : 'ies'}` : ''}. Nothing was written to the disk.`);
  } catch (e) { sxMsg(e.message, true); }
}

async function sxMove(from, to) {
  try {
    await sxApi('POST', '/api/explorer/move', { from, to });
    for (const k of [...sx.kids.keys()]) sx.kids.delete(k);
    await sxGo(sx.cwd, { push: false });
    sxMsg(`Moved ${sxName(from)} (in this simulation only).`);
  } catch (e) { sxMsg(e.message, true); }
}

$('sx-extract')?.addEventListener('click', sxExtract);
$('sx-newfolder')?.addEventListener('click', async () => {
  const name = prompt('Name for the new folder');
  if (!name || !name.trim()) return;
  try {
    await sxApi('POST', '/api/explorer/mkdir', { path: sxJoin(sx.cwd, name.trim()) });
    sx.kids.delete(sx.cwd);
    await sxGo(sx.cwd, { push: false });
  } catch (e) { sxMsg(e.message, true); }
});
$('sx-moveto')?.addEventListener('click', () => {
  const sel = sx.entries.find((e) => e.path === sx.selected);
  if (!sel) return;
  const to = prompt(`Move ${sel.name} to which folder? Use a full path such as ${sxParent(sx.cwd) === '/' ? sx.cwd : sx.cwd}`, sx.cwd);
  if (to) sxMove(sel.path, to.trim());
});
$('sx-refresh')?.addEventListener('click', () => { sx.kids.clear(); sxGo(sx.cwd, { push: false }); });
$('sx-reset')?.addEventListener('click', async () => {
  if (!confirm('Put every drop back in its original place and remove the folders you made and extracted? The stored files are not affected.')) return;
  try { await sxApi('POST', '/api/explorer/reset'); sx.kids.clear(); sx.back = []; sx.fwd = []; await sxGo('/', { push: false }); sxMsg('Back to the original layout.'); } catch (e) { sxMsg(e.message, true); }
});
$('sx-back')?.addEventListener('click', () => { const p = sx.back.pop(); if (p) { sx.fwd.push(sx.cwd); sxGo(p, { push: false }); } });
$('sx-fwd')?.addEventListener('click', () => { const p = sx.fwd.pop(); if (p) { sx.back.push(sx.cwd); sxGo(p, { push: false }); } });
$('sx-up')?.addEventListener('click', () => sxGo(sxParent(sx.cwd)));

// ---- clicks, double clicks, drag and drop ---------------------------------------------------------

$('sx')?.addEventListener('click', (e) => {
  const crumb = e.target.closest('[data-go]');
  if (crumb) { sxGo(crumb.dataset.go); return; }
  const tog = e.target.closest('[data-toggle]');
  if (tog) {
    const p = tog.dataset.toggle;
    if (sx.open.has(p) && p !== '/') sx.open.delete(p); else sx.open.add(p);
    sxEnsureTree().then(sxRender);
    e.stopPropagation(); return;
  }
  const tnode = e.target.closest('[data-tree]');
  if (tnode) { sxGo(tnode.dataset.tree); return; }
  const link = e.target.closest('.sx-pathlink');
  if (link) { e.preventDefault(); sxOpenLoadPath(link.dataset.path); return; }
  const row = e.target.closest('.sx-row');
  if (row) {
    sx.selected = row.dataset.path;
    $('sx-list').querySelectorAll('.sx-row').forEach((r) => r.classList.toggle('sel', r === row));
    sxToolbar();
    sxPreview(row.dataset.path);
  }
});
$('sx')?.addEventListener('dblclick', (e) => {
  const row = e.target.closest('.sx-row');
  if (row && row.dataset.kind === 'dir') sxGo(row.dataset.path);
});
$('sx')?.addEventListener('keydown', (e) => {
  if (e.target.closest('input,textarea')) return;
  if (e.key === 'Backspace') { e.preventDefault(); if (sx.cwd !== '/') sxGo(sxParent(sx.cwd)); }
  if (e.key === 'Enter' && sx.selected) { const r = sx.entries.find((x) => x.path === sx.selected); if (r && r.kind === 'dir') sxGo(r.path); }
});

let sxDrag = null;
$('sx')?.addEventListener('dragstart', (e) => {
  const row = e.target.closest('.sx-row');
  if (!row) return;
  sxDrag = row.dataset.path;
  e.dataTransfer.setData('text/plain', sxDrag);
  e.dataTransfer.effectAllowed = 'move';
});
$('sx')?.addEventListener('dragover', (e) => {
  const t = e.target.closest('.sx-row[data-kind="dir"], [data-tree]');
  if (sxDrag && t) { e.preventDefault(); document.querySelectorAll('.sx-drop').forEach((x) => x.classList.remove('sx-drop')); t.classList.add('sx-drop'); }
});
$('sx')?.addEventListener('dragleave', (e) => e.target.closest?.('.sx-drop')?.classList.remove('sx-drop'));
$('sx')?.addEventListener('drop', (e) => {
  const t = e.target.closest('.sx-row[data-kind="dir"], [data-tree]');
  document.querySelectorAll('.sx-drop').forEach((x) => x.classList.remove('sx-drop'));
  if (!sxDrag || !t) return;
  e.preventDefault();
  const to = t.dataset.path || t.dataset.tree;
  const from = sxDrag;
  sxDrag = null;
  if (to && to !== from) sxMove(from, to);
});
$('sx')?.addEventListener('dragend', () => { sxDrag = null; document.querySelectorAll('.sx-drop').forEach((x) => x.classList.remove('sx-drop')); });
