const SPREADSHEET_EXTS = new Set(['xlsx', 'xls', 'csv', 'tsv', 'ods']);
const MEDIA_VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi']);
const MEDIA_AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac']);

function cleanDisplayFilename(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  const afterContainer = s.includes('::') ? s.split('::').pop() : s;
  const base = afterContainer.replace(/\\/g, '/').split('/').pop();
  return base || afterContainer || s;
}

function cleanDisplaySubject(d) {
  if (!d) return '';
  const subj = String(d.subject || '').trim();
  const fname = String(d.filename || '').trim();
  if (!subj) return cleanDisplayFilename(fname);
  if (subj === fname || subj.includes('::')) return cleanDisplayFilename(subj);
  return subj;
}

function parseRtfToReadableText(rtf) {
  let out = '';
  let i = 0;
  let depth = 0;
  let ignoreDepth = -1;
  const skipDestinations = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
    'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr',
    'fldinst', 'xmlnstbl', 'listtable', 'listoverridetable', 'rsidtbl', 'generator',
  ]);
  const n = rtf.length;
  while (i < n) {
    const ch = rtf[i];
    if (ch === '{') {
      depth++;
      if (ignoreDepth < 0) {
        const ahead = rtf.slice(i + 1, i + 32);
        if (ahead.startsWith('\\*\\')) {
          ignoreDepth = depth;
        } else {
          const m = ahead.match(/^\\([a-zA-Z]+)/);
          if (m && skipDestinations.has(m[1].toLowerCase())) {
            ignoreDepth = depth;
          }
        }
      }
      i++;
    } else if (ch === '}') {
      if (depth === ignoreDepth) ignoreDepth = -1;
      depth = Math.max(0, depth - 1);
      i++;
    } else if (ch === '\\') {
      i++;
      if (i >= n) break;
      const next = rtf[i];
      if (next === '\\' || next === '{' || next === '}') {
        if (ignoreDepth < 0) out += next;
        i++;
      } else if (next === "'" && i + 2 < n) {
        const hex = rtf.slice(i + 1, i + 3);
        const code = parseInt(hex, 16);
        if (ignoreDepth < 0 && !Number.isNaN(code)) out += String.fromCharCode(code);
        i += 3;
      } else if (next === '~') {
        if (ignoreDepth < 0) out += ' ';
        i++;
      } else if (next === '_' || next === '-') {
        if (ignoreDepth < 0 && next === '_') out += '-';
        i++;
      } else if (next === '\n' || next === '\r') {
        if (ignoreDepth < 0) out += '\n';
        i++;
      } else {
        const m = rtf.slice(i).match(/^([a-zA-Z]+)(-?\d+)? ?/);
        if (m) {
          const word = m[1].toLowerCase();
          if (ignoreDepth < 0) {
            if (word === 'par' || word === 'line' || word === 'row' || word === 'page' || word === 'sect') {
              out += '\n';
            } else if (word === 'tab' || word === 'cell') {
              out += '\t';
            } else if (word === 'u' && m[2] != null) {
              let cp = parseInt(m[2], 10);
              if (cp < 0) cp += 65536;
              if (cp >= 32) out += String.fromCodePoint(cp);
              i += m[0].length;
              if (i < n && rtf[i] === '?') i++;
              continue;
            }
          }
          i += m[0].length;
        } else {
          i++;
        }
      }
    } else if (ch === '\r' || ch === '\n') {
      i++;
    } else {
      if (ignoreDepth < 0) out += ch;
      i++;
    }
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function formatNativePreviewText(d, rawText) {
  const raw = String(rawText || '');
  if (!raw.trim()) return '';
  const ext = String(d?.file_ext || '').toLowerCase();
  const magic = String(d?.magic_file_type || '');
  const isEmail = ['eml', 'msg', 'mbox', 'pst'].includes(ext);

  if (ext === 'rtf' || raw.trimStart().startsWith('{\\rtf')) {
    return parseRtfToReadableText(raw);
  }

  const looksBinaryOle =
    ['doc', 'ppt', 'xls'].includes(ext)
    || magic.includes('OLE2')
    || raw.includes('\uFFFD')
    || /\u00e0\u00a1\u00b1/.test(raw.slice(0, 64));

  if (looksBinaryOle) {
    const noiseRe = /^(Root Entry|WordDocument|[01]Table|SummaryInformation|DocumentSummaryInformation|CompObj|ObjInfo|Ole10Native|Microsoft Word.*|MSWordDoc|Word\.Document\.\d+|Normal\.dotm?|Default Paragraph Font|Times New Roman|Arial|Calibri|Courier New|Symbol|Wingdings|Tahoma|Verdana|[A-Z]{1,2}\d{0,2}|bjbj.+)$/i;
    const chunks = raw
      .replace(/\uFFFD+/g, '\n')
      .split(/[^\t\r\n\x20-\x7E]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4 && /[A-Za-z]{2,}/.test(s) && !noiseRe.test(s));
    return chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  let cleaned = raw
    .replace(/\uFFFD+/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  if (isEmail) {
    const lines = cleaned.split(/\r?\n/);
    let idx = 0;
    const hdrRe = /^(Message-ID|Date|From|To|Cc|Bcc|Subject|Mime-Version|Content-Type|Content-Transfer-Encoding|Return-Path|Received|X-[A-Za-z0-9-]+):/i;
    if (lines.length > 1 && hdrRe.test(lines[0])) {
      while (idx < lines.length && lines[idx].trim() !== '') {
        if (hdrRe.test(lines[idx]) || /^\s+/.test(lines[idx])) idx++;
        else break;
      }
      while (idx < lines.length && lines[idx].trim() === '') idx++;
      if (idx > 0 && idx < lines.length) {
        cleaned = lines.slice(idx).join('\n');
      }
    }
  }
  return cleaned.trim();
}

function getTrueEmailAttachments(d) {
  if (!d) return [];
  const docId = String(d.doc_id);
  const byId = new Map();
  const pool = [...(state.allDocs || []), ...(state.docs || []), ...(state.currentFamilyNodes || [])];
  pool.forEach((x) => {
    if (x && String(x.parent_doc_id || '') === docId && String(x.doc_id) !== docId) {
      if (!byId.has(String(x.doc_id))) byId.set(String(x.doc_id), x);
    }
  });
  return Array.from(byId.values());
}

function getParentDocumentRef(d) {
  if (!d || !d.parent_doc_id) return null;
  const pid = String(d.parent_doc_id);
  const pool = [...(state.currentFamilyNodes || []), ...(state.allDocs || []), ...(state.docs || [])];
  return pool.find((x) => x && String(x.doc_id) === pid) || { doc_id: pid, control_number: pid, filename: '' };
}

function isSpreadsheetDoc(d) {
  if (!d) return false;
  const ext = String(d.file_ext || '').toLowerCase();
  const mime = String(d.mime_type || '').toLowerCase();
  return (
    SPREADSHEET_EXTS.has(ext)
    || mime.includes('spreadsheet')
    || mime.includes('ms-excel')
    || mime === 'text/csv'
    || mime === 'text/tab-separated-values'
  );
}

function isMediaDoc(d) {
  if (!d) return false;
  const ext = String(d.file_ext || '').toLowerCase();
  const mime = String(d.mime_type || '').toLowerCase();
  return (
    MEDIA_VIDEO_EXTS.has(ext)
    || MEDIA_AUDIO_EXTS.has(ext)
    || mime.startsWith('video/')
    || mime.startsWith('audio/')
  );
}

function renderMimeAppIcon(d) {
  const ext = (d.file_ext || '').toLowerCase();
  const magic = (d.magic_file_type || '').toLowerCase();
  const mime = (d.mime_type || '').toLowerCase();
  if (ext === 'eml' || ext === 'msg' || magic.includes('email') || mime.includes('rfc822')) {
    return `<span class="mime-app-ico mime-mail" title="Email (${d.mime_type || 'message/rfc822'})"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/></svg></span>`;
  }
  if (ext === 'pdf' || magic.includes('pdf')) {
    return `<span class="mime-app-ico mime-pdf" title="PDF Document">PDF</span>`;
  }
  if (ext === 'doc' || ext === 'docx') {
    return `<span class="mime-app-ico mime-word" title="Word Document">W</span>`;
  }
  if (isSpreadsheetDoc(d)) {
    return `<span class="mime-app-ico mime-excel" title="Spreadsheet (${(ext || 'XLSX').toUpperCase()})">X</span>`;
  }
  if (ext === 'ppt' || ext === 'pptx') {
    return `<span class="mime-app-ico mime-ppt" title="Presentation">P</span>`;
  }
  if (MEDIA_VIDEO_EXTS.has(ext) || mime.startsWith('video/')) {
    return `<span class="mime-app-ico" style="background:#ede9fe;color:#5b21b6;border:1px solid #c4b5fd;font-size:9.5px;font-weight:800;padding:1px 4px;border-radius:4px;" title="Video (${d.mime_type || ext})">VID</span>`;
  }
  if (MEDIA_AUDIO_EXTS.has(ext) || mime.startsWith('audio/')) {
    return `<span class="mime-app-ico" style="background:#e0f2fe;color:#0369a1;border:1px solid #7dd3fc;font-size:9.5px;font-weight:800;padding:1px 4px;border-radius:4px;" title="Audio (${d.mime_type || ext})">AUD</span>`;
  }
  if (['png', 'jpg', 'jpeg', 'tif', 'tiff', 'gif', 'bmp'].includes(ext) || magic.includes('image')) {
    return `<span class="mime-app-ico mime-img" title="Image (${d.magic_file_type || ext})"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg></span>`;
  }
  if (['zip', 'tar', 'gz', '7z'].includes(ext) || magic.includes('archive')) {
    return `<span class="mime-app-ico mime-zip" title="Archive (${ext.toUpperCase()})">ZIP</span>`;
  }
  return `<span class="mime-app-ico mime-txt" title="${d.magic_file_type || d.mime_type || 'Text Document'}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg></span>`;
}

function renderFamilyRoleIcon(d) {
  if (d.parent_doc_id) {
    return `<button type="button" class="fam-ico-btn" data-fam-doc="${d.doc_id}" title="Child / Attachment Document (Click to view Family)" style="background:none;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:2px 2px 2px 6px;color:#3b82f6;"><svg width="12" height="12" viewBox="0 0 24 24" fill="#3b82f6" stroke="#1d4ed8" stroke-width="1.5"><circle cx="12" cy="7" r="4"/><path d="M5.5 21a6.5 6.5 0 0 1 13 0z"/></svg></button>`;
  }
  const pool = (state.allDocs && state.allDocs.length) ? state.allDocs : (state.docs || []);
  const hasChildren = pool.some((x) => x.parent_doc_id === d.doc_id);
  if (hasChildren) {
    return `<button type="button" class="fam-ico-btn" data-fam-doc="${d.doc_id}" title="Parent Document (Click to view Family)" style="background:none;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:2px;color:#2563eb;"><svg width="17" height="17" viewBox="0 0 24 24" fill="#2563eb" stroke="#1e40af" stroke-width="1.4"><circle cx="12" cy="7" r="4.5"/><path d="M4.5 21a7.5 7.5 0 0 1 15 0z"/></svg></button>`;
  }
  return `<span class="muted" title="Standalone Document" style="font-size:11px;">—</span>`;
}

function getMatterUniqueId(d) {
  if (!d) return '—';
  if (d.unique_id != null && d.unique_id !== '') return String(d.unique_id);
  const mKey = `tracer_uid_map_${d.matter_code || 'global'}`;
  const seqKey = `tracer_uid_seq_${d.matter_code || 'global'}`;
  try {
    const map = JSON.parse(localStorage.getItem(mKey) || '{}');
    if (map[d.doc_id]) return String(map[d.doc_id]);
    let seq = Number(localStorage.getItem(seqKey) || '0');
    seq += 1;
    map[d.doc_id] = seq;
    localStorage.setItem(mKey, JSON.stringify(map));
    localStorage.setItem(seqKey, String(seq));
    return String(seq);
  } catch {
    return String(d.doc_num || d.doc_id || '—');
  }
}

// Processing findings are system metadata, independent of reviewer issue coding.
const PROCESSING_TAGS = {
  'Large Document': 'processing-info',
  'Partially Indexed': 'badge-warn',
  'Incomplete Extraction': 'badge-warn',
  'OCR Required': 'badge-warn',
  'Extraction Failed': 'badge-err',
  'Password Protected': 'badge-err',
};

function processingTags(doc) {
  return Array.isArray(doc?.processing_tags)
    ? Object.keys(PROCESSING_TAGS).filter(tag => doc.processing_tags.includes(tag)) : [];
}

function processingBadges(doc) {
  const tags = processingTags(doc);
  if (!tags.length) return '—';
  return '<span class="processing-tags">' + tags.map(tag =>
    `<span class="badge processing-tag ${PROCESSING_TAGS[tag]}">${tag}</span>`
  ).join('') + '</span>';
}

function processingGuidance(tags) {
  if (tags.includes('Password Protected')) return 'Text may be unavailable. Obtain an authorized unlocked copy and review the native file.';
  if (tags.includes('OCR Required')) return 'Searchable text may be incomplete. Run OCR and check the native file.';
  if (tags.some(tag => tag !== 'Large Document')) return 'Searchable text may be incomplete. Review the original native file before coding.';
  return 'Extracted text exceeds 5 MiB. Check the native file if the preview is truncated.';
}

function renderProcessingNotice(doc) {
  const tags = processingTags(doc);
  const notice = $('processing-notice');
  const severity = tags.some(tag => PROCESSING_TAGS[tag] === 'badge-err')
    ? 'badge-err' : tags.some(tag => PROCESSING_TAGS[tag] === 'badge-warn') ? 'badge-warn' : 'processing-info';
  notice.className = 'processing-notice ' + (tags.length ? severity : 'hidden');
  notice.innerHTML = tags.length ? processingBadges(doc) + '<span>' + processingGuidance(tags) + '</span>' : '';
}

const ALL_METADATA_COLS = [
  { key: 'unique_id', label: 'UniqueID', render: (d) => `<code>${getMatterUniqueId(d)}</code>` },
  { key: 'beg_bates', label: 'BegBates', render: (d) => `<code>${d.beg_bates || d.bates_number || '—'}</code>` },
  { key: 'end_bates', label: 'EndBates', render: (d) => `<code>${d.end_bates || d.bates_number || '—'}</code>` },
  { key: 'production_set', label: 'Production Set', render: (d) => d.production_set ? `<span class="badge badge-open">${d.production_set}</span>` : '—' },
  { key: 'confidentiality', label: 'Confidentiality', render: (d) => d.confidentiality || '—' },
  { key: 'redacted', label: 'Redacted', render: (d) => (isDocRedacted(d) ? '<span class="badge badge-warn">Yes</span>' : 'No') },
  { key: 'family_icon', label: 'Family', render: (d) => renderFamilyRoleIcon(d) },
  { key: 'mime_icon', label: 'Type', render: (d) => renderMimeAppIcon(d) },
  { key: 'control_number', label: 'Control #', render: (d) => `<code>${d.control_number || d.doc_id}</code>` },
  { key: 'doc_id', label: 'Doc ID', render: (d) => `<code>${d.doc_id}</code>` },
  { key: 'subject', label: 'Email Subject', render: (d) => (['eml', 'msg', 'mbox', 'pst'].includes((d.file_ext || '').toLowerCase()) ? `<strong>${(cleanDisplaySubject(d) || '—').replace(/</g, '&lt;')}</strong>` : '—') },
  { key: 'filename', label: 'File Name', render: (d) => d.filename ? `<span title="${String(d.filename).replace(/"/g, '&quot;')}">${cleanDisplayFilename(d.filename).replace(/</g, '&lt;')}</span>` : '—' },
  { key: 'custodian', label: 'Custodian', render: (d) => d.custodian || '—' },
  { key: 'author', label: 'Author', render: (d) => d.author || '—' },
  { key: 'sent_date', label: 'Sent Date', render: (d) => d.sent_date || '—' },
  { key: 'magic_file_type', label: 'Magic Type', render: (d) => d.magic_file_type || '—' },
  { key: 'file_ext', label: 'File Ext', render: (d) => `<code>.${d.file_ext || ''}</code>` },
  { key: 'byte_size', label: 'Size (Bytes)', render: (d) => (d.byte_size || 0).toLocaleString() },
  { key: 'ocr_status', label: 'OCR', render: (d) => {
    const severity = d.ocr_status === 'OCR_EMPTY' ? 'badge-err' :
      ['QUEUED', 'QUEUED_FOR_OCR'].includes(d.ocr_status) ? 'badge-warn' : 'badge-ok';
    return d.ocr_status ? `<span class="badge ${severity}">${directoryText(d.ocr_status)}</span>` : '—';
  } },
  { key: 'review_status', label: 'Status', render: (d) => `<span class="badge ${d.review_status === 'Reviewed' ? 'badge-ok' : 'badge-warn'}">${d.review_status}</span>` },
  { key: 'privilege_tag', label: 'Privilege', render: (d) => d.privilege_tag || 'None' },
  { key: 'responsiveness', label: 'Responsive', render: (d) => d.responsiveness || 'Unreviewed' },
  { key: 'family_id', label: 'Family ID', render: (d) => `<code>${d.family_id || '—'}</code>` },
  { key: 'batch_id', label: 'Batch ID', render: (d) => `<code>${d.batch_id || '—'}</code>` },
  { key: 'ticket_id', label: 'Ticket ID', render: (d) => `<code>${d.ticket_id || '—'}</code>` },
  { key: 'summary', label: 'Summary', render: (d) => `<span class="muted" style="font-size:11.5px;display:inline-block;max-width:220px;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom;">${(d.text_preview || '').replace(/</g, '&lt;').slice(0, 90) || '—'}</span>` },
  { key: 'md5', label: 'MD5', render: (d) => `<code>${(d.md5 || '').slice(0, 10)}</code>` },
  { key: 'sha256', label: 'SHA-256', render: (d) => `<code>${(d.sha256 || '').slice(0, 12)}</code>` },
];

const DEFAULT_COLS = [
  'unique_id', 'family_icon', 'mime_icon', 'control_number', 'doc_id', 'subject', 'filename', 'custodian',
  'ocr_status', 'review_status', 'privilege_tag', 'responsiveness', 'md5',
];

const PRODUCTION_COLS = [
  'beg_bates', 'end_bates', 'production_set', 'confidentiality', 'redacted',
  'family_icon', 'mime_icon', 'control_number', 'subject', 'filename', 'custodian', 'privilege_tag',
];

function savedGridColumns(keys) {
  const columns = Array.isArray(keys) ? keys.filter(key => ALL_METADATA_COLS.some(col => col.key === key)) : [];
  return columns.length ? columns : [...DEFAULT_COLS];
}

const state = {
  token: localStorage.getItem('tracer_discovery_token'),
  user: null,
  matters: [],
  docs: [],
  allDocs: [],
  gridViews: [],
  activeColumns: (() => {
    const s = savedGridColumns(JSON.parse(localStorage.getItem('tracer_active_cols') || 'null'));
    let cols = s.includes('mime_icon') ? [...s] : ['mime_icon', ...s];
    if (!cols.includes('unique_id')) cols.unshift('unique_id');
    if (cols.includes('subject') && !cols.includes('filename')) {
      cols.splice(cols.indexOf('subject') + 1, 0, 'filename');
    }
    return cols;
  })(),
  draftColumns: [...DEFAULT_COLS],
  docSortKey: 'control_number',
  docSortDir: 'asc',
  filters: null,
  mattersViewMode: 'active',
  mattersSortKey: 'matter_id',
  mattersSortDir: 'desc',
  activeMatterCode: '',
  ecaFilter: null,
  ecaFilterMatter: null,
  ecaData: null,
  activeMatterName: 'All Matters',
  activeCustodian: '',
  activeFileExt: '',
  activePrivilege: '',
  activeReviewStatus: '',
  activeProdFilter: '',
  activeOcrFilter: '',
  activeProcessingFilter: '',
  activeDateFilter: '',
  openAccordionGroups: new Set(),
  selectedDocIds: new Set(),
  colWidths: JSON.parse(localStorage.getItem('tracer_col_widths') || '{}'),
  advSearchTree: null,
  advIncludeFamily: false,
  advFilters: { author: '', batesSubj: '', resp: '', minBytes: '', maxBytes: '', exclude: '' },
  selectedDoc: null,
  selectedDocText: '',
  selectedDocHasImage: false,
  selectedDocImageUrl: '',
  viewerTab: 'native',
  ws: null,
  docTags: JSON.parse(localStorage.getItem('tracer_doc_tags') || '{}'),
  savedSearches: JSON.parse(
    localStorage.getItem('tracer_saved_searches') ||
      JSON.stringify([
        { name: 'Emails Only (.eml)', q: '', custodian: '', ext: 'eml', priv: '', status: '' },
        { name: 'Unreviewed Documents', q: '', custodian: '', ext: '', priv: '', status: 'Unreviewed' },
      ])
  ),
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
  const narrow = ($('meta-narrow-input')?.value || '').trim().toLowerCase();

  // Derive live analytics & date/production buckets from current matter docs
  const docsPool = state.docs || [];
  const prodTaggedSet = state.prodTaggedIds || new Set();
  const dateBuckets = {};
  const ocrBuckets = {};
  const processingBuckets = state.activeProcessingFilter ? { [state.activeProcessingFilter]: 0 } : {};
  const prodBuckets = { 'Tagged for Production': 0, 'Not Tagged': 0 };
  const analyticsBuckets = { 'Small (< 10 KB)': 0, 'Medium (10 KB–1 MB)': 0, 'Large (> 1 MB)': 0 };
  const dupBuckets = { 'Unique Originals': 0, 'Exact Duplicates (MD5)': 0 };
  const familyBuckets = { 'Email Parents': 0, 'Attachments': 0, 'Standalone Files': 0 };
  const mediaBuckets = { 'Emails': 0, 'Documents / Office': 0, 'Images': 0, 'Video / Audio': 0 };
  const seenMd5 = new Set();
  docsPool.forEach((d) => {
    const dt = (d.sent_date || '').match(/(20\d{2}|19\d{2})/);
    const yr = dt ? dt[1] : 'Undated';
    dateBuckets[yr] = (dateBuckets[yr] || 0) + 1;
    const ocr = d.ocr_status || 'NOT_REQUIRED';
    for (const tag of processingTags(d)) processingBuckets[tag] = (processingBuckets[tag] || 0) + 1;
    ocrBuckets[ocr] = (ocrBuckets[ocr] || 0) + 1;
    if (prodTaggedSet.has(d.doc_id)) prodBuckets['Tagged for Production'] += 1;
    else prodBuckets['Not Tagged'] += 1;
    const sz = Number(d.byte_size) || 0;
    if (sz < 10240) analyticsBuckets['Small (< 10 KB)'] += 1;
    else if (sz <= 1048576) analyticsBuckets['Medium (10 KB–1 MB)'] += 1;
    else analyticsBuckets['Large (> 1 MB)'] += 1;
    if (d.md5 && seenMd5.has(d.md5)) dupBuckets['Exact Duplicates (MD5)'] += 1;
    else { if (d.md5) seenMd5.add(d.md5); dupBuckets['Unique Originals'] += 1; }
    const ext = (d.file_ext || '').toLowerCase();
    if (d.parent_doc_id) familyBuckets['Attachments'] += 1;
    else if (['eml', 'msg', 'pst', 'mbox'].includes(ext)) familyBuckets['Email Parents'] += 1;
    else familyBuckets['Standalone Files'] += 1;
    if (['eml', 'msg', 'pst', 'mbox'].includes(ext)) mediaBuckets['Emails'] += 1;
    else if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff'].includes(ext)) mediaBuckets['Images'] += 1;
    else if (['mp4', 'mov', 'webm', 'avi', 'mkv', 'mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) mediaBuckets['Video / Audio'] += 1;
    else mediaBuckets['Documents / Office'] += 1;
  });

  const sections = [
    {
      title: 'Custodian',
      active: Boolean(state.activeCustodian),
      groups: [{ sub: 'Custodian', map: state.filters.custodians, activeVal: state.activeCustodian, key: 'custodian' }],
    },
    {
      title: 'Analytics',
      active: false,
      groups: [
        { sub: 'Duplicate Analysis', map: dupBuckets, activeVal: '', key: 'noop' },
        { sub: 'Family & Threading', map: familyBuckets, activeVal: '', key: 'noop' },
        { sub: 'Content Category', map: mediaBuckets, activeVal: '', key: 'noop' },
        { sub: 'File Size Distribution', map: analyticsBuckets, activeVal: '', key: 'noop' },
      ],
    },
    {
      title: 'Date',
      active: Boolean(state.activeDateFilter),
      groups: [{ sub: 'Sent Year', map: dateBuckets, activeVal: state.activeDateFilter, key: 'date' }],
    },
    {
      title: 'File Properties',
      active: Boolean(state.activeFileExt),
      groups: [{ sub: 'File Extension', map: state.filters.file_types, activeVal: state.activeFileExt, key: 'ext' }],
    },
    {
      title: 'Processing & OCR',
      active: Boolean(state.activeOcrFilter || state.activeProcessingFilter),
      groups: [
        { sub: 'Processing Tags', map: processingBuckets, activeVal: state.activeProcessingFilter, key: 'processing' },
        { sub: 'OCR Status', map: ocrBuckets, activeVal: state.activeOcrFilter, key: 'ocr' },
      ],
    },
    {
      title: 'Production / Conversion',
      active: Boolean(state.activeProdFilter),
      groups: [{ sub: 'Production Queue', map: prodBuckets, activeVal: state.activeProdFilter, key: 'prod' }],
    },
    {
      title: 'Work Product / Review',
      active: Boolean(state.activeReviewStatus || state.activePrivilege),
      groups: [
        { sub: 'Review Status', map: state.filters.review_statuses, activeVal: state.activeReviewStatus, key: 'status' },
        { sub: 'Privilege Tag', map: state.filters.privilege_tags, activeVal: state.activePrivilege, key: 'priv' },
      ],
    },
  ];

  const html = sections
    .map((sec) => {
      const inner = sec.groups
        .map((g) => {
          const entries = Object.entries(g.map || {}).filter(
            ([k, cnt]) => (cnt > 0 || g.activeVal === k) && (!narrow || k.toLowerCase().includes(narrow) || sec.title.toLowerCase().includes(narrow) || g.sub.toLowerCase().includes(narrow))
          );
          if (!entries.length) return '';
          return `
            <div class="facet-group-title" style="margin-top:4px;">${g.sub}</div>
            ${g.key === 'processing' ? '<p class="muted" style="font-size:11px;margin:4px 0;">System tags can overlap. An untagged document may still have incomplete text.</p>' : ''}
            ${entries
              .map(
                ([k, count]) =>
                  `<button class="facet-btn ${g.activeVal === k ? 'active' : ''}" data-key="${g.key}" data-val="${k}">
                    <span>${k}</span><span>(${Number(count).toLocaleString()})</span>
                  </button>`
              )
              .join('')}`;
        })
        .join('');
      if (!inner && narrow) return '';
      const isOpen = Boolean(narrow) || state.openAccordionGroups.has(sec.title);
      return `
        <div class="acc-group ${isOpen ? 'open' : ''}" data-acc="${sec.title}">
          <button type="button" class="acc-header">
            <span class="acc-header-left">
              <span>${sec.title}</span>
              ${sec.active ? `<span class="acc-active-flag" title="Active filter applied in ${sec.title} (click Reset or toggle value to clear)">!</span>` : ''}
            </span>
            <span class="acc-chev">▸</span>
          </button>
          <div class="acc-body">${inner || `<span class="muted" style="font-size:11.5px;padding:4px 0;">No values in current set</span>`}</div>
        </div>`;
    })
    .join('');

  el.innerHTML = html || `<div class="muted" style="font-size:12px;">No metadata values match "${narrow}".</div>`;

  el.querySelectorAll('.acc-header').forEach((hdr) => {
    hdr.addEventListener('click', () => {
      const grp = hdr.closest('.acc-group');
      const name = grp.dataset.acc;
      if (grp.classList.toggle('open')) state.openAccordionGroups.add(name);
      else state.openAccordionGroups.delete(name);
    });
  });

  el.querySelectorAll('.facet-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      const v = btn.dataset.val;
      if (k === 'noop') return;
      if (k === 'custodian') state.activeCustodian = state.activeCustodian === v ? '' : v;
      if (k === 'ext') state.activeFileExt = state.activeFileExt === v ? '' : v;
      if (k === 'priv') state.activePrivilege = state.activePrivilege === v ? '' : v;
      if (k === 'status') state.activeReviewStatus = state.activeReviewStatus === v ? '' : v;
      if (k === 'prod') state.activeProdFilter = state.activeProdFilter === v ? '' : v;
      if (k === 'processing') state.activeProcessingFilter = state.activeProcessingFilter === v ? '' : v;
      if (k === 'ocr') state.activeOcrFilter = state.activeOcrFilter === v ? '' : v;
      if (k === 'date') state.activeDateFilter = state.activeDateFilter === v ? '' : v;
      loadDocuments();
    });
  });

  // Render active criteria chips
  const chips = [];
  const q = ($('left-search-q')?.value || '').trim();
  if (q) chips.push(`Query: "${q}"`);
  if (state.activeCustodian) chips.push(`Custodian: ${state.activeCustodian}`);
  if (state.activeFileExt) chips.push(`Type: .${state.activeFileExt}`);
  if (state.activeDateFilter) chips.push(`Year: ${state.activeDateFilter}`);
  if (state.activeProcessingFilter) chips.push(`Processing: ${state.activeProcessingFilter}`);
  if (state.activeOcrFilter) chips.push(`OCR: ${state.activeOcrFilter}`);
  if (state.activeProdFilter) chips.push(`Production: ${state.activeProdFilter}`);
  if (state.activeReviewStatus) chips.push(`Status: ${state.activeReviewStatus}`);
  if (state.activePrivilege) chips.push(`Privilege: ${state.activePrivilege}`);
  $('active-criteria-chips').innerHTML = chips.length
    ? chips.map((c) => `<span class="criteria-chip">${c}</span>`).join('')
    : `<span class="muted" style="font-size:11.5px;">No active filters</span>`;
}

function renderVirtualFoldersTree() {
  const el = $('virtual-folders-tree');
  if (!el) return;
  const docs = state.docs || [];
  const custMap = new Map();
  const prefixMap = new Map();
  docs.forEach((d) => {
    const c = (d.custodian || 'Unassigned').trim();
    custMap.set(c, (custMap.get(c) || 0) + 1);
    const ctrl = String(d.control_number || d.doc_id || '');
    const m = ctrl.match(/^([A-Za-z0-9]+[-_])/);
    const pref = m ? m[1].replace(/[-_]$/, '') : 'General';
    prefixMap.set(pref, (prefixMap.get(pref) || 0) + 1);
  });
  const custEntries = Array.from(custMap.entries()).sort((a, b) => b[1] - a[1]);
  const prefEntries = Array.from(prefixMap.entries()).sort((a, b) => b[1] - a[1]);

  el.innerHTML = `
    <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;margin-bottom:4px;display:flex;justify-content:space-between;align-items:center;">
      <span>Virtual Folders</span>
      <button type="button" id="vf-reset-btn" class="btn-link" style="font-size:10.5px;padding:0;">All (${docs.length})</button>
    </div>
    <details open style="margin-bottom:4px;">
      <summary style="cursor:pointer;font-size:11.5px;font-weight:600;color:#334155;padding:2px 4px;border-radius:4px;background:#f1f5f9;">By Custodian (${custEntries.length})</summary>
      <div style="padding-left:8px;margin-top:3px;display:flex;flex-direction:column;gap:2px;">
        ${custEntries.map(([c, cnt]) => `
          <button type="button" class="vf-cust-btn" data-cust="${c.replace(/"/g, '&quot;')}" style="display:flex;justify-content:space-between;align-items:center;text-align:left;background:${state.activeCustodian === c ? '#dbeafe' : 'transparent'};border:none;border-radius:4px;padding:2px 6px;font-size:11.5px;cursor:pointer;color:#0f172a;">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${c.replace(/</g, '&lt;')}</span>
            <span class="muted" style="font-size:10.5px;margin-left:6px;">${cnt}</span>
          </button>
        `).join('')}
      </div>
    </details>
    <details style="margin-bottom:2px;">
      <summary style="cursor:pointer;font-size:11.5px;font-weight:600;color:#334155;padding:2px 4px;border-radius:4px;background:#f1f5f9;">By Bates / Prefix (${prefEntries.length})</summary>
      <div style="padding-left:8px;margin-top:3px;display:flex;flex-direction:column;gap:2px;">
        ${prefEntries.map(([p, cnt]) => `
          <button type="button" class="vf-pref-btn" data-pref="${p.replace(/"/g, '&quot;')}" style="display:flex;justify-content:space-between;align-items:center;text-align:left;background:transparent;border:none;border-radius:4px;padding:2px 6px;font-size:11.5px;cursor:pointer;color:#0f172a;">
            <span><code>${p.replace(/</g, '&lt;')}</code></span>
            <span class="muted" style="font-size:10.5px;margin-left:6px;">${cnt}</span>
          </button>
        `).join('')}
      </div>
    </details>
  `;

  $('vf-reset-btn')?.addEventListener('click', () => {
    state.activeCustodian = '';
    if ($('left-search-q')) $('left-search-q').value = '';
    loadDocuments();
  });
  el.querySelectorAll('.vf-cust-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeCustodian = btn.dataset.cust || '';
      loadDocuments();
      renderVirtualFoldersTree();
    });
  });
  el.querySelectorAll('.vf-pref-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if ($('left-search-q')) $('left-search-q').value = btn.dataset.pref || '';
      loadDocuments();
    });
  });
}

// ===== SAVED SEARCHES PANEL & PROPERTIES (PROPOSED E) =====
const SS_ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7 3H2a1 1 0 00-1 1v8a1 1 0 001 1h12a1 1 0 001-1V5a1 1 0 00-1-1H9L7 3z"/></svg>';
const SS_ICON_FOLDER_OPEN = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 14h11l2-6H4zM2 13V4a1 1 0 011-1h3l2 2h5a1 1 0 011 1v1H4z"/></svg>';
const SS_ICON_DOC = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10 1H4a1 1 0 00-1 1v12a1 1 0 001 1h8a1 1 0 001-1V4l-3-3zm0 1.5L11.5 4H10V2.5zM5 8h6v1H5V8zm0 2h6v1H5v-1zm0 2h4v1H5v-1z"/></svg>';
const SS_ICON_CHEV = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10.7 7.3l-3-3a1 1 0 00-1.4 1.4L8.6 8l-2.3 2.3a1 1 0 101.4 1.4l3-3a1 1 0 000-1.4z"/></svg>';
const SS_ICON_X = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M9.4 8l3.3-3.3a1 1 0 00-1.4-1.4L8 6.6 4.7 3.3a1 1 0 00-1.4 1.4L6.6 8l-3.3 3.3a1 1 0 101.4 1.4L8 9.4l3.3 3.3a1 1 0 001.4-1.4L9.4 8z"/></svg>';
const SS_ICON_PLAY = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2l9 6-9 6z"/></svg>';
const SS_ICON_EYE_ON = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 3C4.5 3 1.7 5.2 0.5 8c1.2 2.8 4 5 7.5 5s6.3-2.2 7.5-5C14.3 5.2 11.5 3 8 3zm0 8.2A3.2 3.2 0 118 4.8a3.2 3.2 0 010 6.4zm0-5a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z"/></svg>';
const SS_ICON_EYE_OFF = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M1 7.2C2.6 9.8 5.2 11.2 8 11.2s5.4-1.4 7-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M3.2 10l-1.4 1.8M8 11.4V13.6M12.8 10l1.4 1.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
const SS_ICON_SHARE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10 1v2h2.6L8 7.6 9.4 9 14 4.4V7h2V1h-6zM2 3a1 1 0 00-1 1v10a1 1 0 001 1h10a1 1 0 001-1V9h-2v4H3V5h4V3H2z"/></svg>';
const SS_ICON_PROPS = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2 3h12v2H2V3zm0 4h12v2H2V7zm0 4h8v2H2v-2z"/></svg>';
const SS_ICON_TRASH = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6 1v1H2v2h12V2h-4V1H6zM3 5l1 10h8l1-10H3z"/></svg>';
const SS_ICON_PLUS = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7 2h2v5h5v2H9v5H7V9H2V7h5V2z"/></svg>';
const SS_ICON_EDIT = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M11.8 1.6a1.5 1.5 0 012.1 2.1l-8.5 8.5L2 13l.8-3.4 8.5-8.5.5.5z"/></svg>';
const SS_ICON_MOVE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7 3H2a1 1 0 00-1 1v8a1 1 0 001 1h12a1 1 0 001-1V5a1 1 0 00-1-1H9L7 3zm2.3 3.3L12 9l-2.7 2.7-1.1-1.1.9-.9H5V8.3h4.1l-.9-.9 1.1-1.1z"/></svg>';
const SS_ICON_LOCK = '<svg width="16" height="16" viewBox="0 0 16 16" fill="#5f6b7c" aria-hidden="true"><path d="M12 7V5a4 4 0 00-8 0v2a1 1 0 00-1 1v6a1 1 0 001 1h8a1 1 0 001-1V8a1 1 0 00-1-1zM6 5a2 2 0 114 0v2H6V5z"/></svg>';
const SS_ICON_PERSON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 8a3 3 0 100-6 3 3 0 000 6zm0 1c-2.7 0-5 1.5-5 3.3V14h10v-1.7C13 10.5 10.7 9 8 9z"/></svg>';
const SS_ICON_GROUP = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="4.5" r="2.5"/><circle cx="11" cy="5" r="2"/><path d="M5.5 8C3.3 8 1 9.2 1 10.8V13h9v-2.2C10 9.2 7.7 8 5.5 8zM11 8.5c-.5 0-1 .1-1.4.2 1 .6 1.6 1.5 1.6 2.5V13H15v-1.7c0-1.5-2-2.8-4-2.8z"/></svg>';
const SS_ICON_SYNC = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" class="syncico"><path d="M13.5 8a5.5 5.5 0 01-9.4 3.9l1.1-.2a.75.75 0 100-1.5l-3-.2a.75.75 0 00-.8.7l-.2 3a.75.75 0 101.5.1l.1-1.1A7 7 0 0015 8a.75.75 0 10-1.5 0zM2.5 8a5.5 5.5 0 019.4-3.9l-1.1.2a.75.75 0 100 1.5l3 .2a.75.75 0 00.8-.7l.2-3a.75.75 0 10-1.5-.1l-.1 1.1A7 7 0 001 8a.75.75 0 101.5 0z"/></svg>';
const SS_ICON_SPARK = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1l1.6 4.4L14 7l-4.4 1.6L8 13l-1.6-4.4L2 7l4.4-1.6zM13 11l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></svg>';
const SS_ICON_UNDO = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.8L1.5 5.8l3 3V6.8H9a2.4 2.4 0 010 4.8H5v1.6h4a4 4 0 000-8H4.5V2.8z"/></svg>';

const SS_BUILDER_FIELDS = [
  'Keywords',
  'Custodian',
  'File type',
  'Review status',
  'Privilege',
  'Responsiveness',
  'Processing',
  'From / Author',
  'Subject / Bates',
  'Date',
  'Tag',
  'Exclude',
  'Other',
];

function showSavedSearchToast(msg) {
  let toast = document.getElementById('bp-saved-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'bp-saved-toast';
    toast.className = 'bp';
    toast.style.cssText = 'position:fixed;bottom:18px;right:18px;background:#1c2127;color:#ffffff;padding:8px 12px;border-radius:4px;font-size:12.5px;z-index:99999;box-shadow:0 8px 20px rgba(0,0,0,0.22);display:none;';
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.style.display = 'block';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.display = 'none'; }, 2400);
}

function savedSearchScope(s) {
  if (s && (s.scope === 'mine' || s.scope === 'shared')) return s.scope;
  const p = normalizeSavedPath(s?.folderPath);
  return /^private\b/i.test(p) ? 'mine' : 'shared';
}

function savedSearchOwner(s) {
  if (s && s.owner) return s.owner;
  return state.user?.display_name || state.user?.name || state.user?.email || 'Matter team';
}

function savedSearchDynBadge(s) {
  return s && s.dynamicFolder
    ? '<span class="bp-dyn" title="Dynamic folder: updates automatically as new documents arrive" aria-label="Dynamic">D</span>'
    : '';
}

function matchDateCriterion(sentDate, crit) {
  if (!crit) return true;
  const raw = String(crit).trim();
  const ds = String(sentDate || '').trim();
  const rangeMatch = /^(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})$/i.exec(raw);
  if (rangeMatch) {
    const iso = ds.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
    return iso >= rangeMatch[1] && iso <= rangeMatch[2];
  }
  if (/^(19|20)\d{2}$/.test(raw)) {
    const yr = (ds.match(/(20\d{2}|19\d{2})/) || [])[1] || 'Undated';
    return yr === raw;
  }
  if (/^undated$/i.test(raw)) {
    return !/(20\d{2}|19\d{2})/.test(ds);
  }
  return ds.toLowerCase().includes(raw.toLowerCase());
}

function matchTagCriterion(doc, tagCrit) {
  if (!tagCrit) return true;
  const raw = String(tagCrit).trim();
  const neg = /^not\s+/i.test(raw);
  const needle = (neg ? raw.replace(/^not\s+/i, '') : raw).trim().toLowerCase();
  if (!needle) return true;
  const docTagList = Array.isArray(state.docTags?.[doc.doc_id]) ? state.docTags[doc.doc_id] : [];
  const hay = [
    ...docTagList,
    doc.responsiveness || '',
    doc.privilege_tag || '',
  ].map((t) => String(t).toLowerCase());
  const hit = hay.some((t) => t.includes(needle));
  return neg ? !hit : hit;
}

function matchesSavedSearchDoc(s, d) {
  if (!s || !d) return false;
  if (s.custodian && (d.custodian || 'Unassigned').trim().toLowerCase() !== s.custodian.trim().toLowerCase()) return false;
  if (s.ext) {
    const cleanExt = s.ext.trim().replace(/^\./, '').toLowerCase();
    if (cleanExt && (d.file_ext || '').toLowerCase() !== cleanExt) return false;
  }
  if (s.status && (d.review_status || 'Unreviewed').toLowerCase() !== s.status.trim().toLowerCase()) return false;
  if (s.priv && (d.privilege_tag || 'None').toLowerCase() !== s.priv.trim().toLowerCase()) return false;
  if (s.resp && (d.responsiveness || '').toLowerCase() !== s.resp.trim().toLowerCase()) return false;
  if (s.processing && !processingTags(d).includes(s.processing)) return false;
  if (s.author && !(d.author || '').toLowerCase().includes(s.author.trim().toLowerCase())) return false;
  if (s.batesSubj) {
    const t = s.batesSubj.trim().toLowerCase();
    const ok =
      (d.control_number || '').toLowerCase().includes(t) ||
      (d.doc_id || '').toLowerCase().includes(t) ||
      (d.subject || '').toLowerCase().includes(t) ||
      (d.filename || '').toLowerCase().includes(t);
    if (!ok) return false;
  }
  if (s.date && !matchDateCriterion(d.sent_date, s.date)) return false;
  if (s.tag && !matchTagCriterion(d, s.tag)) return false;
  if (s.exclude) {
    const exTerms = s.exclude.toLowerCase().replace(/["()]/g, ' ').split(/\s+(?:or\s+)?|\s*,\s*/i).map((x) => x.trim()).filter(Boolean);
    const hay = `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''} ${d.extracted_text || ''}`.toLowerCase();
    if (exTerms.some((term) => hay.includes(term))) return false;
  }
  if (s.advTree && typeof evalAdvGroup === 'function') {
    if (!evalAdvGroup(s.advTree, d)) return false;
  } else if (s.q && s.q.trim()) {
    const hay = `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''} ${d.extracted_text || ''} ${d.custodian || ''} ${d.author || ''} ${d.control_number || ''}`;
    if (typeof evalDtSearchText === 'function') {
      if (!evalDtSearchText(hay, s.q)) return false;
    } else if (!hay.toLowerCase().includes(s.q.trim().toLowerCase())) {
      return false;
    }
  }
  if (Array.isArray(s.extraCriteria) && s.extraCriteria.length) {
    const hay = `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''} ${d.extracted_text || ''} ${d.custodian || ''} ${d.author || ''}`.toLowerCase();
    for (const ex of s.extraCriteria) {
      const val = String(ex || '').replace(/^[^:]{1,24}:\s*/, '').trim().toLowerCase();
      if (val && !hay.includes(val)) return false;
    }
  }
  return true;
}

function estimateSavedSearchHits(s) {
  if (!s) return 0;
  const matterKey = state.activeMatterCode || '';
  if (typeof s.lastHits === 'number' && s.lastHitsMatter === matterKey && (s.q || s.advTree)) {
    return s.lastHits;
  }
  const pool = (Array.isArray(state.allDocs) && state.allDocs.length) ? state.allDocs : (state.docs || []);
  if (!pool.length) return typeof s.lastHits === 'number' ? s.lastHits : 0;
  let cnt = 0;
  for (let i = 0; i < pool.length; i++) {
    if (matchesSavedSearchDoc(s, pool[i])) cnt++;
  }
  return cnt;
}

function savedCriteriaRows(s) {
  if (!s) return [];
  const rows = [];
  if (s.q && !s.advTree) rows.push({ field: 'Keywords', value: s.q });
  if (s.custodian) rows.push({ field: 'Custodian', value: s.custodian });
  if (s.ext) rows.push({ field: 'File type', value: `.${String(s.ext).replace(/^\./, '')}` });
  if (s.status) rows.push({ field: 'Review status', value: s.status });
  if (s.priv) rows.push({ field: 'Privilege', value: s.priv });
  if (s.resp) rows.push({ field: 'Responsiveness', value: s.resp });
  if (s.processing) rows.push({ field: 'Processing', value: s.processing });
  if (s.author) rows.push({ field: 'From / Author', value: s.author });
  if (s.batesSubj) rows.push({ field: 'Subject / Bates', value: s.batesSubj });
  if (s.date) rows.push({ field: 'Date', value: s.date });
  if (s.tag) rows.push({ field: 'Tag', value: s.tag });
  if (s.exclude) rows.push({ field: 'Exclude', value: s.exclude });
  if (Array.isArray(s.extraCriteria)) {
    s.extraCriteria.forEach((line) => {
      if (line && String(line).trim()) rows.push({ field: 'Other', value: String(line).trim() });
    });
  }
  return rows;
}

function formatCriterionRowLine(r) {
  if (!r || !String(r.value || '').trim()) return '';
  const v = String(r.value).trim();
  if (r.field === 'Keywords' || r.field === 'Other') return v;
  if (r.field === 'File type') return `File type: .${v.replace(/^\./, '')}`;
  return `${r.field}: ${v}`;
}

function parseCriterionTextLine(raw) {
  const line = String(raw || '').trim();
  if (!line) return null;
  const m = /^([A-Za-z][A-Za-z\/ ]{0,22}?):\s*(.*)$/.exec(line);
  if (m) {
    const label = m[1].trim().toLowerCase();
    const val = m[2].trim();
    const aliases = {
      'query': 'Keywords',
      'keywords': 'Keywords',
      'keyword group': 'Keywords',
      'custodian': 'Custodian',
      'file type': 'File type',
      'type': 'File type',
      'review status': 'Review status',
      'reviewed': 'Review status',
      'status': 'Review status',
      'privilege': 'Privilege',
      'responsiveness': 'Responsiveness',
      'responsive': 'Responsiveness',
      'processing': 'Processing',
      'from': 'From / Author',
      'author': 'From / Author',
      'from / author': 'From / Author',
      'subject': 'Subject / Bates',
      'bates': 'Subject / Bates',
      'subject / bates': 'Subject / Bates',
      'date': 'Date',
      'tag': 'Tag',
      'exclude': 'Exclude',
    };
    const matched = aliases[label] || SS_BUILDER_FIELDS.find((f) => f.toLowerCase() === label);
    if (matched) {
      if (label === 'reviewed') {
        return { field: 'Review status', value: /^no$/i.test(val) ? 'Unreviewed' : /^yes$/i.test(val) ? 'Reviewed' : val };
      }
      return { field: matched, value: val };
    }
    return { field: 'Other', value: line };
  }
  return { field: 'Keywords', value: line };
}

function applyCriteriaRowsToSavedSearch(s, rows) {
  if (!s) return;
  const kw = [];
  const extras = [];
  if (!s.advTree) s.q = '';
  s.custodian = '';
  s.ext = '';
  s.status = '';
  s.priv = '';
  s.resp = '';
  s.processing = '';
  s.author = '';
  s.batesSubj = '';
  s.date = '';
  s.tag = '';
  s.exclude = '';
  (rows || []).forEach((r) => {
    const f = r.field;
    const v = String(r.value || '').trim();
    if (!v) return;
    if (f === 'Keywords') kw.push(v);
    else if (f === 'Custodian') s.custodian = v;
    else if (f === 'File type') s.ext = v.replace(/^\./, '');
    else if (f === 'Review status') s.status = v;
    else if (f === 'Privilege') s.priv = v;
    else if (f === 'Responsiveness') s.resp = v;
    else if (f === 'Processing') s.processing = v;
    else if (f === 'From / Author') s.author = v;
    else if (f === 'Subject / Bates') s.batesSubj = v;
    else if (f === 'Date') s.date = v;
    else if (f === 'Tag') s.tag = v;
    else if (f === 'Exclude') s.exclude = s.exclude ? `${s.exclude} ${v}` : v;
    else extras.push(v);
  });
  if (!s.advTree) {
    s.q = kw.length > 1 ? kw.map((x) => (/\s(?:OR|AND)\s/i.test(x) ? `(${x})` : x)).join(' AND ') : (kw[0] || '');
  } else if (kw.length) {
    extras.unshift(...kw);
  }
  s.extraCriteria = extras;
}

function savedCriteriaLines(s) {
  if (!s) return [];
  const out = [];
  if (s.advTree && s.q) out.push(`Advanced: ${s.q}`);
  savedCriteriaRows(s).forEach((r) => {
    const line = formatCriterionRowLine(r);
    if (line) out.push(line);
  });
  return out;
}

function runSavedSearch(idx) {
  const s = state.savedSearches[idx];
  if (!s) return;
  state.selectedSavedIdx = idx;
  if (s.advTree) {
    state.advSearchTree = JSON.parse(JSON.stringify(s.advTree));
    advDraftTree = JSON.parse(JSON.stringify(s.advTree));
    if ($('left-search-q')) $('left-search-q').value = '';
  } else {
    state.advSearchTree = null;
    const extraQ = Array.isArray(s.extraCriteria) && s.extraCriteria.length
      ? s.extraCriteria.map((x) => String(x).replace(/^[^:]{1,24}:\s*/, '').trim()).filter(Boolean).join(' ')
      : '';
    const combinedQ = [s.q || '', extraQ].filter(Boolean).join(' ').trim();
    if ($('left-search-q')) $('left-search-q').value = combinedQ;
  }
  state.activeCustodian = s.custodian || '';
  state.activeFileExt = (s.ext || '').replace(/^\./, '');
  state.activePrivilege = s.priv || '';
  state.activeProcessingFilter = Object.hasOwn(PROCESSING_TAGS, s.processing) ? s.processing : '';
  state.activeReviewStatus = s.status || '';
  state.activeDateFilter = s.date || '';
  state.activeSavedTagFilter = s.tag || '';
  state.advFilters = {
    author: s.author || '',
    batesSubj: s.batesSubj || '',
    resp: s.resp || '',
    minBytes: '',
    maxBytes: '',
    exclude: s.exclude || '',
  };
  s.lastRun = 'Today';
  loadDocuments().then(() => {
    s.lastHits = state.docs.length;
    s.lastHitsMatter = state.activeMatterCode || '';
    persistSavedSearches();
    renderSavedSearches();
  });
}

function copySavedSearchShareLink(idx) {
  const s = state.savedSearches[idx];
  if (!s) return;
  const params = new URLSearchParams();
  if (state.activeMatterCode) params.set('matter', state.activeMatterCode);
  if (s.q) params.set('q', s.q);
  if (s.custodian) params.set('custodian', s.custodian);
  if (s.ext) params.set('ext', s.ext);
  if (s.status) params.set('status', s.status);
  if (s.name) params.set('saved', s.name);
  const shareUrl = `${window.location.origin}/?${params.toString()}`;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(shareUrl).catch(() => {});
  }
  showSavedSearchToast(`Internal share link copied: ${s.name}`);
}

function closeSavedSearchPopovers() {
  document.getElementById('saved-search-ctx-menu')?.remove();
  document.getElementById('ssc-popover')?.remove();
}

function renderSavedSearches() {
  renderVirtualFoldersTree();
  const tree = $('saved-searches-list');
  const det = $('saved-detail-strip');
  const totalBadge = $('saved-total-count');
  if (!tree) return;

  const scopeFilter = state.savedScopeFilter || 'all';
  const queryFilter = (state.savedFilterQuery || '').trim().toLowerCase();
  const showCrit = localStorage.getItem('tracer_saved_criteria_visible') !== '0';
  tree.classList.toggle('crit-off', !showCrit);

  const allEntries = state.savedSearches.map((s, idx) => {
    const path = normalizeSavedPath(s.folderPath);
    const scope = savedSearchScope(s);
    const lines = savedCriteriaLines(s);
    const hits = estimateSavedSearchHits(s);
    return { s, idx, path, scope, lines, hits };
  });

  const visibleEntries = allEntries.filter((e) => {
    if (scopeFilter !== 'all' && e.scope !== scopeFilter) return false;
    if (queryFilter) {
      const hay = `${e.s.name || ''} ${e.path} ${e.s.desc || ''} ${savedSearchOwner(e.s)} ${e.lines.join(' ')}`.toLowerCase();
      if (!hay.includes(queryFilter)) return false;
    }
    return true;
  });

  const customFolders = (Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [])
    .map((f) => normalizeSavedPath(f))
    .filter(Boolean)
    .filter((f) => {
      const fScope = /^private(\/|$)/i.test(f) ? 'mine' : 'shared';
      if (scopeFilter !== 'all' && fScope !== scopeFilter) return false;
      if (queryFilter && !f.toLowerCase().includes(queryFilter)) return false;
      return true;
    });

  if (totalBadge) totalBadge.textContent = String(visibleEntries.length);

  if (!visibleEntries.length && !customFolders.length) {
    tree.innerHTML = `<li class="bp-empty">${state.savedSearches.length ? 'No saved searches match.' : 'No saved searches yet.'}</li>`;
    if (det) {
      det.innerHTML = '<div class="bp-empty" style="padding:4px;">Select a saved search to see its details.</div>';
    }
    return;
  }

  if (
    visibleEntries.length &&
    (typeof state.selectedSavedIdx !== 'number' ||
      !visibleEntries.some((e) => e.idx === state.selectedSavedIdx))
  ) {
    state.selectedSavedIdx = visibleEntries[0].idx;
  }

  const root = { children: {}, items: [] };
  const ensureFolderChain = (pathStr) => {
    const segs = String(pathStr || '').split('/').map((x) => x.trim()).filter(Boolean);
    let node = root;
    const accum = [];
    segs.forEach((seg) => {
      accum.push(seg);
      if (!node.children[seg]) {
        node.children[seg] = { name: seg, fullPath: accum.join('/'), children: {}, items: [] };
      }
      node = node.children[seg];
    });
    return node;
  };
  customFolders.forEach((f) => ensureFolderChain(f));
  visibleEntries.forEach((entry) => {
    const targetNode = ensureFolderChain(entry.path);
    targetNode.items.push(entry);
  });

  const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
  const countNode = (n) => n.items.length + Object.values(n.children).reduce((sum, c) => sum + countNode(c), 0);

  function renderNodes(node, depth) {
    const pad = 22 * depth;
    const foldersHtml = Object.values(node.children)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => {
        const isOpen = openSet.has(child.fullPath) || Boolean(queryFilter);
        return `<li role="none">
          <div class="bp-node" role="treeitem" aria-expanded="${String(isOpen)}" tabindex="0" data-folder="${directoryText(child.fullPath)}" style="padding-left:${pad}px">
            <span class="bp-caret ${isOpen ? 'open' : ''}">${SS_ICON_CHEV}</span>
            <span class="bp-ico">${isOpen ? SS_ICON_FOLDER_OPEN : SS_ICON_FOLDER}</span>
            <span class="bp-label" title="${directoryText(child.fullPath)}">${directoryText(child.name)}</span>
            <span class="bp-sec">(${countNode(child)})</span>
          </div>
          <ul class="bp-nodes" role="group" ${isOpen ? '' : 'hidden'}>${renderNodes(child, depth + 1)}</ul>
        </li>`;
      })
      .join('');

    const itemsHtml = node.items
      .map((entry) => {
        const { s, idx, lines, hits } = entry;
        const displayLines = lines.length ? lines : ['All documents'];
        const shown = displayLines.slice(0, 3);
        const extra = displayLines.length - shown.length;
        const critHtml = showCrit
          ? `<span class="bp-clines">${shown.map((l) => `<span class="bp-cl" title="${directoryText(l)}">${directoryText(l)}</span>`).join('')}</span>${extra > 0 ? `<button type="button" class="bp-more" data-more-idx="${idx}">+${extra} more</button>` : ''}`
          : '';
        const isSel = idx === state.selectedSavedIdx;
        return `<li role="none">
          <div class="bp-node two ${isSel ? 'sel' : ''}" role="treeitem" aria-selected="${String(isSel)}" tabindex="0" data-saved-idx="${idx}" style="padding-left:${pad}px" title="Click to run. Right-click for options">
            <span class="bp-caret-none"></span>
            <span class="bp-ico">${SS_ICON_DOC}</span>
            <span class="bp-main">
              <span class="bp-title-row"><span class="bp-label" title="${directoryText(s.name)}">${directoryText(s.name)}</span>${savedSearchDynBadge(s)}</span>
              ${critHtml}
            </span>
            <span class="bp-sec">(${hits.toLocaleString()})</span>
          </div>
        </li>`;
      })
      .join('');

    return foldersHtml + itemsHtml;
  }

  tree.innerHTML = renderNodes(root, 0);

  if (det) {
    const selEntry = visibleEntries.find((e) => e.idx === state.selectedSavedIdx);
    if (!selEntry) {
      det.innerHTML = '<div class="bp-empty" style="padding:4px;">Select a saved search to see its details.</div>';
    } else {
      const { s, idx, path, scope, hits } = selEntry;
      const owner = savedSearchOwner(s);
      const lastRun = s.lastRun || 'Not run yet';
      const folderDisplay = path ? `/${path}` : '/ (Top level)';
      det.innerHTML = `
        <div class="row1">
          <b title="${directoryText(s.name)}">${directoryText(s.name)}${savedSearchDynBadge(s)}</b>
          <span class="bp-tag ${scope === 'shared' ? 'success' : ''}">${scope === 'shared' ? 'Shared' : 'Private'}</span>
        </div>
        <dl class="bp-kv">
          <dt>Folder</dt><dd><code title="${directoryText(folderDisplay)}">${directoryText(folderDisplay)}</code></dd>
          <dt>Hits</dt><dd>${hits.toLocaleString()} document${hits === 1 ? '' : 's'}</dd>
          <dt>Owner</dt><dd title="${directoryText(owner)}">${directoryText(owner)}</dd>
          <dt>Last run</dt><dd>${directoryText(lastRun)}</dd>
        </dl>
        <div class="bp-btns">
          <button class="bp-btn primary small" type="button" data-det-act="run" data-idx="${idx}">Run search</button>
          <button class="bp-btn small" type="button" data-det-act="general" data-idx="${idx}">Edit</button>
          <button class="bp-btn small" type="button" data-det-act="criteria" data-idx="${idx}">Criteria</button>
          <button class="bp-btn small minimal" type="button" data-det-act="share" data-idx="${idx}">Share</button>
        </div>`;
    }
  }
}

(function bindSavedSearchesPanelInteractions() {
  const tree = $('saved-searches-list');
  const det = $('saved-detail-strip');
  const filterIn = $('saved-filter-q');
  const scopeSeg = $('saved-scope-seg');

  if (filterIn) {
    filterIn.addEventListener('input', (e) => {
      state.savedFilterQuery = e.target.value || '';
      renderSavedSearches();
    });
  }

  if (scopeSeg) {
    scopeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-s]');
      if (!btn) return;
      state.savedScopeFilter = btn.dataset.s;
      scopeSeg.querySelectorAll('button[data-s]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      renderSavedSearches();
    });
  }

  if (det) {
    det.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-det-act]');
      if (!btn) return;
      const idx = Number(btn.dataset.idx);
      const act = btn.dataset.detAct;
      if (act === 'run') runSavedSearch(idx);
      else if (act === 'general') openSavedSearchDialog(idx, 'general');
      else if (act === 'criteria') openSavedSearchDialog(idx, 'criteria');
      else if (act === 'share') copySavedSearchShareLink(idx);
    });
  }

  if (tree) {
    tree.addEventListener('click', (e) => {
      const moreBtn = e.target.closest('.bp-more');
      if (moreBtn) {
        e.stopPropagation();
        const idx = Number(moreBtn.dataset.moreIdx);
        state.selectedSavedIdx = idx;
        renderSavedSearches();
        const freshAnchor = tree.querySelector(`.bp-more[data-more-idx="${idx}"]`) || tree.querySelector(`.bp-node[data-saved-idx="${idx}"]`);
        openSavedCriteriaWindow(idx, freshAnchor);
        return;
      }
      const node = e.target.closest('.bp-node');
      if (!node) return;
      if (node.dataset.folder) {
        const f = node.dataset.folder;
        const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
        if (openSet.has(f)) openSet.delete(f);
        else openSet.add(f);
        renderSavedSearches();
        tree.querySelector(`.bp-node[data-folder="${CSS.escape(f)}"]`)?.focus();
      } else if (node.dataset.savedIdx !== undefined) {
        const idx = Number(node.dataset.savedIdx);
        runSavedSearch(idx);
      }
    });

    tree.addEventListener('keydown', (e) => {
      const all = [...tree.querySelectorAll('.bp-node')].filter((x) => x.offsetParent !== null);
      const i = all.indexOf(document.activeElement);
      if (i < 0) return;
      const cur = all[i];
      if (e.key === 'ArrowDown' && i < all.length - 1) {
        all[i + 1].focus();
        e.preventDefault();
      } else if (e.key === 'ArrowUp' && i > 0) {
        all[i - 1].focus();
        e.preventDefault();
      } else if (e.key === 'ArrowRight' && cur.dataset.folder) {
        const f = cur.dataset.folder;
        const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
        if (!openSet.has(f)) {
          openSet.add(f);
          renderSavedSearches();
          tree.querySelector(`.bp-node[data-folder="${CSS.escape(f)}"]`)?.focus();
        }
        e.preventDefault();
      } else if (e.key === 'ArrowLeft' && cur.dataset.folder) {
        const f = cur.dataset.folder;
        const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
        if (openSet.has(f)) {
          openSet.delete(f);
          renderSavedSearches();
          tree.querySelector(`.bp-node[data-folder="${CSS.escape(f)}"]`)?.focus();
        }
        e.preventDefault();
      } else if (e.key === 'Enter' || e.key === ' ') {
        cur.click();
        e.preventDefault();
      }
    });

    tree.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeSavedSearchPopovers();

      const searchNode = e.target.closest('.bp-node[data-saved-idx]');
      const folderNode = !searchNode ? e.target.closest('.bp-node[data-folder]') : null;

      const placeMenu = (menu, estW, estH) => {
        menu.id = 'saved-search-ctx-menu';
        menu.className = 'bp bp-menu';
        menu.setAttribute('role', 'menu');
        menu.style.left = `${Math.max(6, Math.min(e.clientX, window.innerWidth - estW))}px`;
        menu.style.top = `${Math.max(6, Math.min(e.clientY, window.innerHeight - estH))}px`;
        document.body.appendChild(menu);
        const closeMenu = () => menu.remove();
        setTimeout(() => window.addEventListener('click', closeMenu, { once: true }), 0);
        return closeMenu;
      };

      // 1. Right-click on any saved search (top-level or inside a folder)
      if (searchNode) {
        const idx = Number(searchNode.dataset.savedIdx);
        const s = state.savedSearches[idx];
        if (!s) return;
        state.selectedSavedIdx = idx;
        renderSavedSearches();

        const menu = document.createElement('div');
        menu.setAttribute('aria-label', 'Saved search actions');
        menu.innerHTML = `
          <button type="button" class="bp-mi" role="menuitem" data-act="run">${SS_ICON_PLAY}<span>Run Search</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="view">${SS_ICON_EYE_ON}<span>View criteria</span></button>
          <hr class="bp-mdiv" />
          <button type="button" class="bp-mi" role="menuitem" data-act="move">${SS_ICON_MOVE}<span>Move to folder...</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="share">${SS_ICON_SHARE}<span>Copy Internal Share Link</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="props">${SS_ICON_PROPS}<span>Properties...</span></button>
          <hr class="bp-mdiv" />
          <button type="button" class="bp-mi danger" role="menuitem" data-act="delete">${SS_ICON_TRASH}<span>Delete Saved Search</span></button>`;
        const closeMenu = placeMenu(menu, 224, 240);

        menu.querySelectorAll('button[data-act]').forEach((btn) => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const act = btn.dataset.act;
            closeMenu();
            if (act === 'run') {
              runSavedSearch(idx);
            } else if (act === 'view') {
              const anchor = tree.querySelector(`.bp-node[data-saved-idx="${idx}"]`);
              openSavedCriteriaWindow(idx, anchor);
            } else if (act === 'move') {
              openMoveSavedSearchDialog(idx);
            } else if (act === 'props') {
              openSavedSearchDialog(idx, 'general');
            } else if (act === 'share') {
              copySavedSearchShareLink(idx);
            } else if (act === 'delete') {
              openDeleteSavedSearchDialog(s);
            }
          });
        });
        return;
      }

      // 2. Right-click on any folder row (top-level Shared / Private / custom root folders, or nested subfolders)
      if (folderNode) {
        const folderPath = folderNode.dataset.folder;
        if (!folderPath) return;
        const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
        const isOpen = openSet.has(folderPath);
        const allPaths = savedFolderPaths();
        const hasChildFolders = allPaths.some((p) => p.startsWith(`${folderPath}/`));

        const menu = document.createElement('div');
        menu.setAttribute('aria-label', 'Saved search folder actions');
        menu.innerHTML = `
          <button type="button" class="bp-mi" role="menuitem" data-act="toggle">${isOpen ? SS_ICON_FOLDER_OPEN : SS_ICON_FOLDER}<span>${isOpen ? 'Collapse folder' : 'Expand folder'}</span></button>
          ${hasChildFolders ? `<button type="button" class="bp-mi" role="menuitem" data-act="expand-all">${SS_ICON_FOLDER_OPEN}<span>Expand all subfolders</span></button><button type="button" class="bp-mi" role="menuitem" data-act="collapse-all">${SS_ICON_FOLDER}<span>Collapse all subfolders</span></button>` : ''}
          <hr class="bp-mdiv" />
          <button type="button" class="bp-mi" role="menuitem" data-act="new-sub">${SS_ICON_PLUS}<span>New subfolder...</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="new-root">${SS_ICON_PLUS}<span>New top-level folder...</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="save-here">${SS_ICON_DOC}<span>Save current search here...</span></button>
          <hr class="bp-mdiv" />
          <button type="button" class="bp-mi" role="menuitem" data-act="rename">${SS_ICON_EDIT}<span>Rename folder...</span></button>
          <button type="button" class="bp-mi" role="menuitem" data-act="move">${SS_ICON_MOVE}<span>Move folder...</span></button>
          <hr class="bp-mdiv" />
          <button type="button" class="bp-mi danger" role="menuitem" data-act="delete">${SS_ICON_TRASH}<span>Delete folder...</span></button>`;
        const closeMenu = placeMenu(menu, 232, 310);

        menu.querySelectorAll('button[data-act]').forEach((btn) => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const act = btn.dataset.act;
            closeMenu();
            if (act === 'toggle') {
              if (openSet.has(folderPath)) openSet.delete(folderPath);
              else openSet.add(folderPath);
              renderSavedSearches();
            } else if (act === 'expand-all') {
              openSet.add(folderPath);
              allPaths.forEach((p) => {
                if (p.startsWith(`${folderPath}/`)) openSet.add(p);
              });
              renderSavedSearches();
            } else if (act === 'collapse-all') {
              openSet.delete(folderPath);
              [...openSet].forEach((p) => {
                if (p.startsWith(`${folderPath}/`)) openSet.delete(p);
              });
              renderSavedSearches();
            } else if (act === 'new-sub') {
              openCreateSavedFolderDialog(folderPath);
            } else if (act === 'new-root') {
              openCreateSavedFolderDialog('');
            } else if (act === 'save-here') {
              openSaveSearchModal({ defaultFolderPath: folderPath });
            } else if (act === 'rename') {
              openRenameSavedFolderDialog(folderPath);
            } else if (act === 'move') {
              openMoveSavedFolderDialog(folderPath);
            } else if (act === 'delete') {
              openDeleteSavedFolderDialog(folderPath);
            }
          });
        });
        return;
      }

      // 3. Right-click on empty background area of the Saved Searches tree
      const menu = document.createElement('div');
      menu.setAttribute('aria-label', 'Saved searches tree actions');
      menu.innerHTML = `
        <button type="button" class="bp-mi" role="menuitem" data-act="new-root">${SS_ICON_PLUS}<span>New top-level folder...</span></button>
        <button type="button" class="bp-mi" role="menuitem" data-act="save-root">${SS_ICON_DOC}<span>Save current search at top level...</span></button>
        <hr class="bp-mdiv" />
        <button type="button" class="bp-mi" role="menuitem" data-act="expand-tree">${SS_ICON_FOLDER_OPEN}<span>Expand all folders</span></button>
        <button type="button" class="bp-mi" role="menuitem" data-act="collapse-tree">${SS_ICON_FOLDER}<span>Collapse all folders</span></button>`;
      const closeMenu = placeMenu(menu, 240, 170);

      menu.querySelectorAll('button[data-act]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const act = btn.dataset.act;
          closeMenu();
          const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
          if (act === 'new-root') {
            openCreateSavedFolderDialog('');
          } else if (act === 'save-root') {
            openSaveSearchModal({ defaultFolderPath: '/' });
          } else if (act === 'expand-tree') {
            savedFolderPaths().forEach((p) => openSet.add(p));
            renderSavedSearches();
          } else if (act === 'collapse-tree') {
            openSet.clear();
            renderSavedSearches();
          }
        });
      });
    });
  }

  document.addEventListener('mousedown', (e) => {
    const pop = document.getElementById('ssc-popover');
    if (pop && !pop.contains(e.target) && !e.target.closest('.bp-more')) {
      pop.remove();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSavedSearchPopovers();
  });
})();

function defaultSavedSearches() {
  return [
    { name: 'Emails Only (.eml)', folderPath: 'Shared/Team', scope: 'shared', q: '', custodian: '', ext: 'eml', priv: '', status: '' },
    { name: 'Unreviewed Documents', folderPath: 'Shared/Team', scope: 'shared', q: '', custodian: '', ext: '', priv: '', status: 'Unreviewed' },
  ];
}

function unpackSavedSearchesPayload(raw) {
  if (Array.isArray(raw)) return { searches: raw, folders: [] };
  if (raw && typeof raw === 'object' && Array.isArray(raw.searches)) {
    return {
      searches: raw.searches,
      folders: Array.isArray(raw.folders) ? raw.folders.map((f) => normalizeSavedPath(f)).filter(Boolean) : [],
    };
  }
  return null;
}

function syncSavedSearchesForMatter(code) {
  const mCode = String(code || state.activeMatterCode || '').trim();
  const unpackedServer = unpackSavedSearchesPayload(matterSettingGet('saved_searches', null));
  if (unpackedServer) {
    state.savedSearches = unpackedServer.searches;
    state.savedCustomFolders = unpackedServer.folders;
    if (mCode) {
      try {
        localStorage.setItem(
          `tracer_saved_searches_${mCode}`,
          JSON.stringify(unpackedServer.folders.length ? unpackedServer : unpackedServer.searches)
        );
      } catch {}
    }
  } else if (mCode) {
    let localRaw = null;
    try { localRaw = JSON.parse(localStorage.getItem(`tracer_saved_searches_${mCode}`) || 'null'); } catch {}
    const unpackedLocal = unpackSavedSearchesPayload(localRaw);
    if (unpackedLocal && (unpackedLocal.searches.length || unpackedLocal.folders.length)) {
      state.savedSearches = unpackedLocal.searches;
      state.savedCustomFolders = unpackedLocal.folders;
    } else {
      state.savedSearches = defaultSavedSearches();
      state.savedCustomFolders = [];
    }
  }
  state.savedOpenFolders = new Set();
  state.selectedSavedIdx = 0;
}

function persistSavedSearches() {
  const mCode = String(state.activeMatterCode || '').trim();
  const cleanFolders = [...new Set((Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [])
    .map((f) => normalizeSavedPath(f))
    .filter(Boolean))];
  state.savedCustomFolders = cleanFolders;
  const payload = cleanFolders.length
    ? { searches: state.savedSearches, folders: cleanFolders }
    : state.savedSearches;
  try {
    if (mCode) {
      localStorage.setItem(`tracer_saved_searches_${mCode}`, JSON.stringify(payload));
    } else {
      localStorage.setItem('tracer_saved_searches', JSON.stringify(payload));
    }
  } catch {}
  if (mCode && typeof putMatterSetting === 'function') {
    putMatterSetting(mCode, 'saved_searches', payload, { quiet: true });
  }
}

function savedFolderPaths(extra) {
  const set = new Set();
  (extra || []).forEach((p) => {
    const np = normalizeSavedPath(p);
    if (np) set.add(np);
  });
  (Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : []).forEach((p) => {
    const np = normalizeSavedPath(p);
    if (np) set.add(np);
  });
  state.savedSearches.forEach((x) => {
    const np = normalizeSavedPath(x.folderPath);
    if (!np) return;
    const segs = np.split('/');
    for (let i = 1; i <= segs.length; i++) set.add(segs.slice(0, i).join('/'));
  });
  if (!set.size) {
    ['Shared/Team', 'Private'].forEach((p) => set.add(p));
  }
  [...set].forEach((p) => {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) set.add(segs.slice(0, i).join('/'));
  });
  return [...set].sort((a, b) => a.localeCompare(b));
}

function isSameOrSubfolder(candidate, folderPath) {
  const c = normalizeSavedPath(candidate);
  const f = normalizeSavedPath(folderPath);
  if (!f) return false;
  return c === f || c.startsWith(`${f}/`);
}

function rewriteFolderPrefix(oldPrefix, newPrefix) {
  const oldP = normalizeSavedPath(oldPrefix);
  const newP = newPrefix === '' ? '' : normalizeSavedPath(newPrefix);
  if (!oldP || oldP === newP) return 0;

  let movedSearches = 0;
  state.savedSearches.forEach((s) => {
    const cur = normalizeSavedPath(s.folderPath);
    if (cur === oldP || cur.startsWith(`${oldP}/`)) {
      const rest = cur.slice(oldP.length).replace(/^\/+/, '');
      const updated = newP ? (rest ? `${newP}/${rest}` : newP) : rest;
      s.folderPath = updated;
      s.scope = /^private(\/|$)/i.test(updated) ? 'mine' : 'shared';
      s.navPath = `${state.activeMatterCode || 'Matter'} / Review / ${updated || 'Top level'}`;
      movedSearches++;
    }
  });

  state.savedCustomFolders = (Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [])
    .map((f) => {
      const cur = normalizeSavedPath(f);
      if (cur === oldP || cur.startsWith(`${oldP}/`)) {
        const rest = cur.slice(oldP.length).replace(/^\/+/, '');
        return newP ? (rest ? `${newP}/${rest}` : newP) : rest;
      }
      return cur;
    })
    .filter(Boolean);
  if (newP) state.savedCustomFolders.push(newP);

  const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
  const nextOpen = new Set();
  openSet.forEach((f) => {
    if (f === oldP || f.startsWith(`${oldP}/`)) {
      const rest = f.slice(oldP.length).replace(/^\/+/, '');
      const mapped = newP ? (rest ? `${newP}/${rest}` : newP) : rest;
      if (mapped) nextOpen.add(mapped);
    } else {
      nextOpen.add(f);
    }
  });
  if (newP) {
    const segs = newP.split('/');
    for (let i = 1; i <= segs.length; i++) nextOpen.add(segs.slice(0, i).join('/'));
  }
  state.savedOpenFolders = nextOpen;
  return movedSearches;
}

function openSavedFolderModalShell(title, bodyHtml, footerHtml, widthPx = 480) {
  document.getElementById('ssf-modal-backdrop')?.remove();
  const back = document.createElement('div');
  back.id = 'ssf-modal-backdrop';
  back.className = 'cols-modal-backdrop';
  back.style.zIndex = '99998';
  back.innerHTML = `
    <div class="bp bp-dlg" style="width:min(${widthPx}px,94vw)" role="dialog" aria-modal="true" aria-label="${directoryText(title)}">
      <div class="bp-dlg-h">
        <b>${directoryText(title)}</b>
        <button type="button" class="bp-btn minimal small" data-ssf="close" aria-label="Close">${SS_ICON_X}</button>
      </div>
      <div class="bp-dlg-b" style="min-height:0;">${bodyHtml}</div>
      <div class="bp-dlg-f">${footerHtml}</div>
    </div>`;
  document.body.appendChild(back);
  const close = () => {
    back.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) close();
  });
  back.querySelectorAll('[data-ssf="close"]').forEach((b) => b.addEventListener('click', close));
  ssAddResizeGrips(back.querySelector('.bp-dlg'), 'ssf');
  return { back, close, q: (sel) => back.querySelector(sel) };
}

function openCreateSavedFolderDialog(parentPath) {
  const parent = parentPath ? normalizeSavedPath(parentPath) : '';
  const title = parent ? `New subfolder in /${parent}` : 'New top-level folder';
  const { q, close } = openSavedFolderModalShell(
    title,
    `<div class="bp-fld" style="margin-bottom:4px;">
      <label for="ssf-new-name">Folder name</label>
      <input class="bp-input plain" id="ssf-new-name" type="text" placeholder="e.g., Deposition Exhibits" autocomplete="off" />
      <span class="bp-help" style="margin-top:4px;">${parent ? `Will be created at <code>/${directoryText(parent)}/&lt;name&gt;</code>.` : 'Will be created as a top-level folder in Saved searches.'}</span>
    </div>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" id="ssf-create-btn">Create folder</button>`
  );
  const input = q('#ssf-new-name');
  const submit = () => {
    const clean = (input?.value || '').split('/').map((x) => x.trim()).filter(Boolean).join('/');
    if (!clean) {
      input?.focus();
      return;
    }
    const full = parent ? `${parent}/${clean}` : clean;
    state.savedCustomFolders = Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [];
    state.savedCustomFolders.push(full);
    const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
    const segs = full.split('/');
    for (let i = 1; i <= segs.length; i++) openSet.add(segs.slice(0, i).join('/'));
    persistSavedSearches();
    close();
    renderSavedSearches();
    showSavedSearchToast(`Created folder "/${full}"`);
  };
  q('#ssf-create-btn')?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
  setTimeout(() => input?.focus(), 20);
}

function openRenameSavedFolderDialog(folderPath) {
  const full = normalizeSavedPath(folderPath);
  if (!full) return;
  const segs = full.split('/');
  const curLeaf = segs[segs.length - 1];
  const parent = segs.slice(0, -1).join('/');
  const affectedCount = state.savedSearches.filter((s) => isSameOrSubfolder(s.folderPath, full)).length;

  const { q, close } = openSavedFolderModalShell(
    `Rename folder: ${curLeaf}`,
    `<div class="bp-fld" style="margin-bottom:4px;">
      <label for="ssf-rename-in">New folder name</label>
      <input class="bp-input plain" id="ssf-rename-in" type="text" value="${directoryText(curLeaf)}" autocomplete="off" />
      <span class="bp-help" style="margin-top:4px;">Updates <code>/${directoryText(full)}</code> (${affectedCount} saved ${affectedCount === 1 ? 'search' : 'searches'}).</span>
    </div>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" id="ssf-rename-btn">Rename folder</button>`
  );
  const input = q('#ssf-rename-in');
  const submit = () => {
    const newLeaf = (input?.value || '').replace(/\//g, ' ').trim();
    if (!newLeaf) {
      input?.focus();
      return;
    }
    const nextPath = parent ? `${parent}/${newLeaf}` : newLeaf;
    if (nextPath !== full) {
      rewriteFolderPrefix(full, nextPath);
      persistSavedSearches();
      renderSavedSearches();
      showSavedSearchToast(`Renamed folder to "/${nextPath}"`);
    }
    close();
  };
  q('#ssf-rename-btn')?.addEventListener('click', submit);
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
  setTimeout(() => {
    input?.focus();
    input?.select();
  }, 20);
}

function openMoveSavedFolderDialog(folderPath) {
  const full = normalizeSavedPath(folderPath);
  if (!full) return;
  const segs = full.split('/');
  const leaf = segs[segs.length - 1];
  const curParent = segs.slice(0, -1).join('/');
  const added = [];

  let chosenParent = curParent;
  const { q, close } = openSavedFolderModalShell(
    `Move folder: ${leaf}`,
    `<div class="bp-fld" style="margin-bottom:4px;">
      <span class="lab">Destination parent folder</span>
      <span class="bp-help">Pick a folder below (or <b>(Top level)</b> to place it at the root), or create a new folder to move <b>${directoryText(leaf)}</b> into.</span>
      <div class="ssp-picker" style="margin-top:6px;">
        <div class="ssp-tree" id="ssf-move-tree"></div>
        <div class="ssp-newrow">
          <input class="bp-input plain" id="ssf-mv-newf" type="text" placeholder="New subfolder name under selection" />
          <button type="button" class="bp-btn small" id="ssf-mv-addf">Add folder here</button>
        </div>
      </div>
      <span class="bp-help" style="margin-top:6px;" id="ssf-move-preview"></span>
    </div>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" id="ssf-move-btn">Move folder</button>`,
    520
  );

  const treeBox = q('#ssf-move-tree');
  const preview = q('#ssf-move-preview');
  const paint = () => {
    const candidates = savedFolderPaths(added).filter((p) => !isSameOrSubfolder(p, full));
    const destFull = chosenParent ? `${chosenParent}/${leaf}` : leaf;
    preview.innerHTML = `New path: <code>/${directoryText(destFull)}</code>`;
    treeBox.innerHTML =
      `<button type="button" class="ssp-node ${chosenParent === '' ? 'sel' : ''}" data-dest="" style="padding-left:8px">(Top level)</button>` +
      candidates
        .map((p) => {
          const depth = p.split('/').length;
          return `<button type="button" class="ssp-node ${p === chosenParent ? 'sel' : ''}" data-dest="${directoryText(p)}" style="padding-left:${8 + depth * 16}px">${directoryText(p.split('/').pop())} <span style="color:#5f6b7c;font-weight:400;">(/${directoryText(p)})</span></button>`;
        })
        .join('');
    treeBox.querySelectorAll('.ssp-node').forEach((btn) => {
      btn.addEventListener('click', () => {
        chosenParent = btn.dataset.dest || '';
        paint();
      });
    });
  };
  paint();

  const addDestSub = () => {
    const inp = q('#ssf-mv-newf');
    const nm = (inp?.value || '').replace(/\//g, ' ').trim();
    if (!nm) return;
    const path = chosenParent ? `${chosenParent}/${nm}` : nm;
    if (isSameOrSubfolder(path, full)) return;
    added.push(path);
    chosenParent = path;
    inp.value = '';
    paint();
  };
  q('#ssf-mv-addf')?.addEventListener('click', addDestSub);
  q('#ssf-mv-newf')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addDestSub();
    }
  });

  q('#ssf-move-btn')?.addEventListener('click', () => {
    const nextPath = chosenParent ? `${chosenParent}/${leaf}` : leaf;
    if (nextPath !== full) {
      rewriteFolderPrefix(full, nextPath);
      persistSavedSearches();
      renderSavedSearches();
      showSavedSearchToast(`Moved folder to "/${nextPath}"`);
    }
    close();
  });
}

function openMoveSavedSearchDialog(idx) {
  const s = state.savedSearches[idx];
  if (!s) return;
  let chosen = normalizeSavedPath(s.folderPath);
  const added = [];
  const { q, close } = openSavedFolderModalShell(
    `Move search: ${s.name}`,
    `<div class="bp-fld" style="margin-bottom:4px;">
      <span class="lab">Destination folder</span>
      <div class="ssp-picker" style="margin-top:4px;">
        <div class="ssp-tree" id="ssf-ms-tree"></div>
        <div class="ssp-newrow">
          <input class="bp-input plain" id="ssf-ms-newf" type="text" placeholder="New subfolder name" />
          <button type="button" class="bp-btn small" id="ssf-ms-addf">Add folder here</button>
        </div>
      </div>
    </div>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" id="ssf-ms-save">Move search</button>`,
    500
  );
  const treeBox = q('#ssf-ms-tree');
  const paint = () => {
    treeBox.innerHTML =
      `<button type="button" class="ssp-node ${chosen === '' ? 'sel' : ''}" data-dest="" style="padding-left:8px">(Top level)</button>` +
      savedFolderPaths(added)
        .map((p) => {
          const depth = p.split('/').length;
          return `<button type="button" class="ssp-node ${p === chosen ? 'sel' : ''}" data-dest="${directoryText(p)}" style="padding-left:${8 + depth * 16}px">${directoryText(p.split('/').pop())}</button>`;
        })
        .join('');
    treeBox.querySelectorAll('.ssp-node').forEach((btn) => {
      btn.addEventListener('click', () => {
        chosen = btn.dataset.dest || '';
        paint();
      });
    });
  };
  paint();

  const addSub = () => {
    const inp = q('#ssf-ms-newf');
    const nm = (inp?.value || '').replace(/\//g, ' ').trim();
    if (!nm) return;
    const path = chosen ? `${chosen}/${nm}` : nm;
    added.push(path);
    chosen = path;
    inp.value = '';
    paint();
  };
  q('#ssf-ms-addf')?.addEventListener('click', addSub);
  q('#ssf-ms-newf')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSub();
    }
  });

  q('#ssf-ms-save')?.addEventListener('click', () => {
    s.folderPath = chosen;
    s.scope = /^private(\/|$)/i.test(chosen) ? 'mine' : s.scope || 'shared';
    if (chosen) {
      const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
      const segs = chosen.split('/');
      for (let i = 1; i <= segs.length; i++) openSet.add(segs.slice(0, i).join('/'));
    }
    persistSavedSearches();
    close();
    renderSavedSearches();
    showSavedSearchToast(`Moved "${s.name}" to ${chosen ? `"/${chosen}"` : 'Top level'}`);
  });
}

// Asks before a saved search is deleted. Takes the search object itself (not its list position), so the
// right one is removed even if the list changed while the dialog was open.
function openDeleteSavedSearchDialog(search) {
  if (!search) return;
  const where = search.folderPath ? `/${search.folderPath}` : 'Top level';
  const { q, close } = openSavedFolderModalShell(
    'Delete saved search',
    `<p style="margin:0 0 8px;font-size:13px;">Delete the saved search <b>${directoryText(search.name)}</b>?</p>
     <p class="bp-help" style="margin:0;">It lives in <code>${directoryText(where)}</code>. This cannot be undone.</p>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" style="background:#ac2f33;" id="ssf-delsearch-confirm">Delete saved search</button>`,
    440
  );
  q('#ssf-delsearch-confirm')?.focus();
  q('#ssf-delsearch-confirm')?.addEventListener('click', () => {
    const at = state.savedSearches.indexOf(search);
    close();
    if (at < 0) return;
    state.savedSearches.splice(at, 1);
    persistSavedSearches();
    renderSavedSearches();
    showSavedSearchToast(`Deleted saved search "${search.name}"`);
  });
}

function openDeleteSavedFolderDialog(folderPath) {
  const full = normalizeSavedPath(folderPath);
  if (!full) return;
  const segs = full.split('/');
  const leaf = segs[segs.length - 1];
  const parent = segs.slice(0, -1).join('/');
  const contained = state.savedSearches.filter((s) => isSameOrSubfolder(s.folderPath, full));
  const candidates = savedFolderPaths().filter((p) => !isSameOrSubfolder(p, full));
  const defaultDest = parent || (candidates.includes('Shared/Team') ? 'Shared/Team' : '');

  if (!contained.length) {
    const { q, close } = openSavedFolderModalShell(
      `Delete folder: ${leaf}`,
      `<p style="margin:0 0 8px;font-size:13px;">Remove empty folder <code>/${directoryText(full)}</code>?</p>`,
      `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
       <button type="button" class="bp-btn primary" style="background:#ac2f33;" id="ssf-del-confirm">Delete folder</button>`,
      440
    );
    q('#ssf-del-confirm')?.addEventListener('click', () => {
      state.savedCustomFolders = (Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [])
        .filter((f) => !isSameOrSubfolder(f, full));
      state.savedOpenFolders?.delete(full);
      persistSavedSearches();
      close();
      renderSavedSearches();
      showSavedSearchToast(`Deleted folder "/${full}"`);
    });
    return;
  }

  let mode = 'move';
  const { q, close } = openSavedFolderModalShell(
    `Delete folder: ${leaf}`,
    `<div class="bp-fld">
      <span class="lab">Folder <code>/${directoryText(full)}</code> contains <b>${contained.length}</b> saved ${contained.length === 1 ? 'search' : 'searches'}.</span>
      <span class="bp-help">Choose whether to relocate those searches first or delete them with the folder.</span>
      <div class="bp-seg" id="ssf-del-mode" style="margin-top:6px;">
        <button type="button" data-m="move" aria-pressed="true">Keep searches (move)</button>
        <button type="button" data-m="purge" aria-pressed="false">Delete folder &amp; ${contained.length} ${contained.length === 1 ? 'search' : 'searches'}</button>
      </div>
    </div>
    <div class="bp-fld" id="ssf-del-dest-wrap" style="margin-bottom:4px;">
      <label for="ssf-del-dest">Move searches to</label>
      <div class="bp-selw">
        <select id="ssf-del-dest">
          <option value="" ${defaultDest === '' ? 'selected' : ''}>(Top level)</option>
          ${candidates.map((p) => `<option value="${directoryText(p)}" ${p === defaultDest ? 'selected' : ''}>/${directoryText(p)}</option>`).join('')}
        </select>
      </div>
    </div>`,
    `<button type="button" class="bp-btn" data-ssf="close">Cancel</button>
     <button type="button" class="bp-btn primary" style="background:#ac2f33;" id="ssf-del-confirm">Delete folder</button>`,
    520
  );

  q('#ssf-del-mode')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-m]');
    if (!btn) return;
    mode = btn.dataset.m;
    q('#ssf-del-mode').querySelectorAll('button[data-m]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b === btn));
    });
    q('#ssf-del-dest-wrap').hidden = mode !== 'move';
  });

  q('#ssf-del-confirm')?.addEventListener('click', () => {
    if (mode === 'move') {
      const dest = q('#ssf-del-dest')?.value || '';
      state.savedSearches.forEach((s) => {
        if (isSameOrSubfolder(s.folderPath, full)) {
          s.folderPath = dest;
          s.scope = /^private(\/|$)/i.test(dest) ? 'mine' : 'shared';
        }
      });
      if (dest) {
        const openSet = (state.savedOpenFolders = state.savedOpenFolders || new Set());
        const dSegs = dest.split('/');
        for (let i = 1; i <= dSegs.length; i++) openSet.add(dSegs.slice(0, i).join('/'));
      }
      showSavedSearchToast(`Deleted "/${full}" and moved ${contained.length} ${contained.length === 1 ? 'search' : 'searches'} to ${dest ? `"/${dest}"` : 'Top level'}`);
    } else {
      state.savedSearches = state.savedSearches.filter((s) => !isSameOrSubfolder(s.folderPath, full));
      showSavedSearchToast(`Deleted "/${full}" and ${contained.length} saved ${contained.length === 1 ? 'search' : 'searches'}`);
    }
    state.savedCustomFolders = (Array.isArray(state.savedCustomFolders) ? state.savedCustomFolders : [])
      .filter((f) => !isSameOrSubfolder(f, full));
    if (state.savedOpenFolders) {
      [...state.savedOpenFolders].forEach((f) => {
        if (isSameOrSubfolder(f, full)) state.savedOpenFolders.delete(f);
      });
    }
    persistSavedSearches();
    close();
    renderSavedSearches();
  });
}

// Builds a readable name from criteria lines or structured criteria (Proposed E rules).
function suggestSavedName(inputCriteria) {
  const lines = Array.isArray(inputCriteria)
    ? inputCriteria
    : savedCriteriaLines(inputCriteria || {});

  const words = (v, quote) => {
    let t = String(v || '');
    const lead = /^\s*NOT\s+/i.test(t) ? 'NOT ' : '';
    if (lead) t = t.replace(/^\s*NOT\s+/i, '');
    const bits = t.replace(/[()]/g, ' ').replace(/\*@/g, '').split(/\s+(OR|AND|NOT|NEAR\/\d+)\s+/i);
    return lead + bits.map((b, i) => {
      if (i % 2) return /^NEAR/i.test(b) ? 'NEAR' : b.toUpperCase();
      const w = b.replace(/"/g, '').replace(/\s+/g, ' ').trim();
      return !w ? '' : (quote ? `"${w}"` : w);
    }).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  };
  const brief = (x) => {
    const bits = x.split(/ (OR|AND|NOT|NEAR) /);
    if ((bits.length + 1) / 2 <= 2) return x;
    let out = `${bits[0]} ${bits[1]} ${bits[2]}`;
    let hidden = 0;
    for (let i = 3; i < bits.length; i += 2) {
      if (bits[i] === 'NOT') out += ` NOT ${bits[i + 1]}`;
      else hidden++;
    }
    return out + (hidden ? ` +${hidden}` : '');
  };
  const trunc = (x, n) => {
    if (x.length <= n) return x;
    const cut = x.slice(0, n - 3);
    const sp = cut.lastIndexOf(' ');
    let t = (sp > 12 ? cut.slice(0, sp) : cut).trimEnd();
    if ((t.match(/"/g) || []).length % 2) t += '"';
    return `${t}...`;
  };
  const plain = (v) => String(v || '').replace(/"/g, '').replace(/\s+/g, ' ').trim();
  const shortDate = (v) => {
    const m = /^(\d{4}-\d{2})-01\s+to\s+(\d{4}-\d{2})-(?:28|29|30|31)$/.exec(v.trim());
    return m ? `${m[1]} to ${m[2]}` : v.trim();
  };

  const BARE = new Set(['custodian', 'file type', 'tag', 'language', 'source', 'responsiveness', 'processing']);
  const VAGUE = /^(no|not|any|all|every|yes|none|empty|include|exclude|only)\b/i;
  const isBool = (v) => /["()]|\b(OR|AND|NOT|NEAR)\b/.test(v);

  const kw = [], who = [], bare = [], attr = [], dates = [], excl = [];
  lines.forEach((raw) => {
    const m = /^([A-Za-z][A-Za-z\/ \-]{0,24}?):\s*(.*)$/.exec(raw);
    const lab = m ? m[1].trim() : '';
    const f = lab.toLowerCase();
    const v = m ? m[2] : raw;
    if (!v || !v.trim()) return;
    if (f === 'exclude') excl.push(`NOT ${brief(words(v.replace(/^\s*NOT\s+/i, ''), true))}`);
    else if (f === 'query' || f === 'keywords' || f === 'advanced') kw.push(brief(words(v, true)));
    else if ((f === 'from' || f === 'to' || f === 'cc' || f === 'from / author') && VAGUE.test(v.trim())) attr.push(`${lab}: ${plain(v)}`);
    else if (f === 'from' || f === 'to' || f === 'cc' || f === 'from / author') who.push(`from ${brief(words(v, false))}`);
    else if (f === 'date') dates.push(`Date: ${shortDate(v)}`);
    else if (f === 'review status' || f === 'reviewed') {
      attr.push(/^unreviewed$|^no$/i.test(v.trim()) ? 'unreviewed' : /^reviewed$|^yes$/i.test(v.trim()) ? 'reviewed' : `${lab}: ${plain(v)}`);
    } else if (f === 'privilege' && /^privileged$/i.test(v.trim())) bare.push('privileged');
    else if (BARE.has(f) && !VAGUE.test(v.trim())) bare.push(plain(v));
    else if (f) attr.push(`${lab}: ${plain(v)}`);
    else if (isBool(v)) kw.push(brief(words(v, true)));
    else bare.push(`"${plain(v)}"`);
  });

  const head = [].concat(kw, who, bare, attr, dates).filter(Boolean).map((x) => trunc(x, 42));
  const tail = excl.filter(Boolean).map((x) => trunc(x, 46)).join(', ');
  if (!head.length && !tail) return 'All documents';
  const room = Math.max(34, 92 - (tail ? tail.length + 2 : 0));
  let out = '';
  let used = 0;
  for (const part of head) {
    const next = out ? `${out}, ${part}` : part;
    if (used > 0 && next.length > room) break;
    out = next;
    used++;
  }
  const left = head.length - used;
  if (left > 0) out += `${out ? ', ' : ''}+${left} more`;
  return tail ? `${out ? `${out}, ` : ''}${tail}` : out;
}

function wireSuggestName(input, suggestBtn, undoBtn, getCriteria, noteEl) {
  let prev = null;
  suggestBtn.onclick = () => {
    const crit = getCriteria();
    const list = Array.isArray(crit) ? crit : savedCriteriaLines(crit || {});
    const n = suggestSavedName(list);
    if (prev === null && input.value !== n) prev = input.value;
    else if (input.value !== n) prev = input.value;
    input.value = n;
    undoBtn.disabled = prev === null;
    if (noteEl) {
      noteEl.textContent = `Suggested from ${list.length} ${list.length === 1 ? 'criterion' : 'criteria'}. Edit it if you like.`;
      noteEl.hidden = false;
    }
    input.focus();
    input.select();
  };
  undoBtn.onclick = () => {
    if (prev === null) return;
    input.value = prev;
    prev = null;
    undoBtn.disabled = true;
    if (noteEl) noteEl.hidden = true;
    input.focus();
  };
  undoBtn.disabled = true;
  if (noteEl) noteEl.hidden = true;
}

const ssKeptWidths = {};
function ssAddResizeGrips(dlg, key) {
  if (!dlg || dlg.querySelector('.ss-dgrip')) return;
  if (dlg.style.maxWidth && !dlg.style.width) dlg.style.width = `min(${dlg.style.maxWidth}, 94vw)`;
  dlg.style.maxWidth = 'none';
  if (getComputedStyle(dlg).position === 'static') dlg.style.position = 'relative';
  if (ssKeptWidths[key]) dlg.style.width = `${ssKeptWidths[key]}px`;
  const clamp = (w) => Math.max(420, Math.min(window.innerWidth * 0.94, w));
  ['l', 'r'].forEach((side) => {
    const g = document.createElement('div');
    g.className = `ss-dgrip ${side}`;
    g.tabIndex = 0;
    g.setAttribute('role', 'separator');
    g.setAttribute('aria-orientation', 'vertical');
    g.setAttribute('aria-label', 'Resize window (drag, or use the left and right arrow keys)');
    dlg.appendChild(g);
    g.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      g.classList.add('drag');
      const x0 = e.clientX;
      const w0 = dlg.getBoundingClientRect().width;
      const dir = side === 'r' ? 1 : -1;
      const mv = (ev) => {
        const w = clamp(w0 + 2 * dir * (ev.clientX - x0));
        dlg.style.width = `${w}px`;
        ssKeptWidths[key] = w;
      };
      const up = () => {
        g.classList.remove('drag');
        window.removeEventListener('pointermove', mv);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', up);
    });
    g.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const grow = (e.key === 'ArrowRight') === (side === 'r');
      const w = clamp(dlg.getBoundingClientRect().width + (grow ? 64 : -64));
      dlg.style.width = `${w}px`;
      ssKeptWidths[key] = w;
    });
  });
}

function wireFolderPicker(pathInput, browseBtn, pickerEl) {
  if (!pathInput || !browseBtn || !pickerEl) return;
  const added = [];
  const paint = () => {
    const cur = normalizeSavedPath(pathInput.value);
    pickerEl.innerHTML = `
      <div class="ssp-tree">
        <button type="button" class="ssp-node ${cur === '' ? 'sel' : ''}" data-path="/" style="padding-left:8px">(Top level)</button>
        ${savedFolderPaths(added).map((p) => {
          const depth = p.split('/').length;
          return `<button type="button" class="ssp-node ${p === cur ? 'sel' : ''}" data-path="${directoryText(p)}" style="padding-left:${8 + depth * 16}px">${directoryText(p.split('/').pop())}</button>`;
        }).join('')}
      </div>
      <div class="ssp-newrow">
        <input class="bp-input plain" data-newf type="text" placeholder="New folder name" />
        <button type="button" class="bp-btn small" data-addf>Add folder here</button>
      </div>`;
    pickerEl.querySelectorAll('.ssp-node').forEach((n) => {
      n.addEventListener('click', () => {
        pathInput.value = n.dataset.path;
        pathInput.dispatchEvent(new Event('input', { bubbles: true }));
        paint();
      });
    });
    const add = () => {
      const nf = pickerEl.querySelector('[data-newf]');
      const name = (nf?.value || '').replace(/\//g, ' ').trim();
      if (!name) return;
      const base = normalizeSavedPath(pathInput.value);
      const path = base ? normalizeSavedPath(`${base}/${name}`) : name;
      added.push(path);
      pathInput.value = path;
      pathInput.dispatchEvent(new Event('input', { bubbles: true }));
      paint();
    };
    pickerEl.querySelector('[data-addf]')?.addEventListener('click', add);
    pickerEl.querySelector('[data-newf]')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        add();
      }
    });
  };
  browseBtn.onclick = () => {
    pickerEl.classList.toggle('hidden');
    if (!pickerEl.classList.contains('hidden')) paint();
  };
  pathInput.oninput = () => {
    if (!pickerEl.classList.contains('hidden')) paint();
  };
}

// Anchored Blueprint criteria popover (opened by "+N more" and "View criteria").
function openSavedCriteriaWindow(idx, anchorEl) {
  const s = state.savedSearches[idx];
  if (!s) return;
  document.getElementById('ssc-popover')?.remove();
  const lines = savedCriteriaLines(s);
  const pop = document.createElement('div');
  pop.id = 'ssc-popover';
  pop.className = 'bp bp-pop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Search criteria');
  pop.innerHTML = `
    <div class="bp-pop-h">
      <b title="${directoryText(s.name)}">${directoryText(s.name)}</b>
      <span class="bp-tag">${lines.length} ${lines.length === 1 ? 'criterion' : 'criteria'}</span>
      <button class="bp-btn minimal small" type="button" data-ssc="close" aria-label="Close">${SS_ICON_X}</button>
    </div>
    <div class="bp-pop-b">
      ${lines.length
        ? `<ul class="bp-crit">${lines.map((l) => `<li>${directoryText(l)}</li>`).join('')}</ul>`
        : '<div class="bp-help">No active criteria: matches all published documents in this matter.</div>'}
      <div class="bp-help" style="margin-top:10px;">Folder: <code>/${directoryText(normalizeSavedPath(s.folderPath))}</code>${s.dynamicFolder ? ' &middot; Dynamic folder' : ''}</div>
    </div>
    <div class="bp-pop-f">
      <button type="button" class="bp-btn small" data-ssc="close">Close</button>
      <button type="button" class="bp-btn small" data-ssc="edit">Edit criteria</button>
      <button type="button" class="bp-btn primary small" data-ssc="run">Run search</button>
    </div>`;
  document.body.appendChild(pop);

  const r = anchorEl ? anchorEl.getBoundingClientRect() : { left: 80, bottom: 180 };
  const w = pop.offsetWidth || 390;
  const h = pop.offsetHeight || 240;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  pop.querySelectorAll('[data-ssc="close"]').forEach((b) => b.addEventListener('click', () => pop.remove()));
  pop.querySelector('[data-ssc="edit"]')?.addEventListener('click', () => {
    pop.remove();
    openSavedSearchDialog(idx, 'criteria');
  });
  pop.querySelector('[data-ssc="run"]')?.addEventListener('click', () => {
    pop.remove();
    runSavedSearch(idx);
  });
  ssAddResizeGrips(pop, 'ssc-pop');
}

// Blueprint Properties window: General, Criteria Builder (+ Edit as text), and Permissions.
function openSavedSearchDialog(idx, tab) {
  const s = state.savedSearches[idx];
  if (!s) return;
  closeSavedSearchPopovers();
  document.getElementById('ssp-backdrop')?.remove();

  const back = document.createElement('div');
  back.id = 'ssp-backdrop';
  back.className = 'cols-modal-backdrop';
  back.style.zIndex = '99997';

  const initRows = savedCriteriaRows(s);
  const initLines = savedCriteriaLines(s);
  const initScope = savedSearchScope(s);
  const owner = savedSearchOwner(s);
  const stdRoles = ['Matter administrators', 'Reviewers', 'Client reviewers', 'Case managers', 'Paralegals'];
  const memberNames = Array.isArray(state.matterMembers)
    ? state.matterMembers.map((m) => m.display_name || m.email).filter(Boolean)
    : [];
  const peopleAndRoles = [...new Set([...memberNames, ...stdRoles, 'Jordan Lee', 'Priya Nair', 'Marcus Webb'])];
  const levels = ['View', 'Edit', 'Manage'];
  let grants = Array.isArray(s.grants) && s.grants.length
    ? s.grants.map((g) => Object.assign({}, g))
    : [
        { n: 'Matter administrators', k: 'role', l: 'Manage' },
        { n: 'Reviewers', k: 'role', l: 'View' },
      ];
  let textMode = false;

  const renderBuilderRow = (r = { field: 'Keywords', value: '' }) => `
    <div class="bp-crow2">
      <div class="bp-selw">
        <select aria-label="Field">
          ${SS_BUILDER_FIELDS.map((f) => `<option value="${directoryText(f)}" ${f === r.field ? 'selected' : ''}>${directoryText(f)}</option>`).join('')}
        </select>
      </div>
      <textarea class="bp-ta" rows="${r.field === 'Keywords' ? 2 : 1}" spellcheck="false" aria-label="Value" placeholder="Enter value...">${directoryText(r.value || '')}</textarea>
      <button class="bp-btn minimal small" type="button" data-rm-crit aria-label="Remove criterion" title="Remove criterion">${SS_ICON_X}</button>
    </div>`;

  back.innerHTML = `
    <div class="bp bp-dlg ssp-fixed" role="dialog" aria-modal="true" aria-label="Saved search properties">
      <div class="bp-dlg-h">
        <b>Properties: ${directoryText(s.name)}</b>
        <button type="button" class="bp-btn minimal small" data-ssp="close" aria-label="Close">${SS_ICON_X}</button>
      </div>
      <div class="bp-tabs" role="tablist">
        <button type="button" class="bp-tab" role="tab" data-ssp-tab="general">General</button>
        <button type="button" class="bp-tab" role="tab" data-ssp-tab="criteria">Criteria <span class="bp-tag round" id="ssp-crit-cnt">${initLines.length}</span></button>
        <button type="button" class="bp-tab" role="tab" data-ssp-tab="perm">Permissions <span class="bp-tag" id="ssp-perm-tag">${initScope === 'shared' ? 'Shared' : 'Private'}</span></button>
      </div>
      <div class="bp-dlg-b">
        <div data-ssp-pane="general">
          <div class="bp-fld">
            <div class="bp-lrow">
              <label for="ssp-name">Name</label>
              <span class="bp-sugbar">
                <button type="button" class="bp-btn small bp-undo" id="ssp-undo" title="Undo suggested name" aria-label="Undo suggested name" disabled>${SS_ICON_UNDO}</button>
                <button type="button" class="bp-btn small bp-sug" id="ssp-suggest" title="Build a name from the criteria">${SS_ICON_SPARK}<span>Suggest name</span></button>
              </span>
            </div>
            <input class="bp-input plain" id="ssp-name" type="text" value="${directoryText(s.name)}" />
            <span class="bp-note" id="ssp-sug-note" hidden></span>
          </div>
          <div class="bp-fld">
            <label for="ssp-desc">Description</label>
            <input class="bp-input plain" id="ssp-desc" type="text" value="${directoryText(s.desc || '')}" placeholder="Optional scope or review note" />
          </div>
          <div class="bp-fld">
            <label for="ssp-path">Folder path</label>
            <div class="ssp-row">
              <input class="bp-input plain" id="ssp-path" type="text" value="${directoryText(normalizeSavedPath(s.folderPath))}" />
              <button type="button" class="bp-btn small" id="ssp-browse">Browse...</button>
            </div>
            <div id="ssp-picker" class="ssp-picker hidden"></div>
            <span class="bp-help" style="margin-top:4px;">Use / between folders, for example Shared/Team/Privilege QC.</span>
          </div>
          <label class="bp-switch">
            <input id="ssp-dyn" type="checkbox" ${s.dynamicFolder ? 'checked' : ''} />
            <span class="trk"></span>
            <span>Dynamic folder<small>Auto-update as new documents arrive.</small></span>
          </label>
          <div class="bp-syncrow">
            <button class="bp-btn small" type="button" id="ssp-sync-btn" ${s.dynamicFolder ? '' : 'disabled'}>${SS_ICON_SYNC}<span>Sync now</span></button>
            <span class="bp-help" id="ssp-sync-note">${s.dynamicFolder ? `Last synced ${directoryText(s.lastSynced || s.lastRun || 'Today')}. Use this if new documents have not shown up.` : 'Turn on Dynamic folder to sync.'}</span>
          </div>
          <div class="bp-fld" style="margin-bottom:4px;">
            <span class="lab">Criteria</span>
            <span class="bp-help"><span id="ssp-crit-cnt-2">${initLines.length}</span> ${initLines.length === 1 ? 'criterion' : 'criteria'} saved with this search.</span>
            <div><button class="bp-btn small" type="button" id="ssp-go-crit">Edit criteria</button></div>
          </div>
        </div>

        <div data-ssp-pane="criteria" hidden>
          ${s.advTree ? `
            <div class="bp-fld">
              <span class="lab">Advanced Search expression</span>
              <textarea class="bp-ta" rows="2" readonly>${directoryText(s.q || '')}</textarea>
              <span class="bp-help" style="margin-top:4px;">Built in Advanced Search. Additional field criteria below combine with this expression.</span>
            </div>` : ''}
          <div class="bp-crit-bar">
            <span class="bp-help" style="margin:0;">Pick a field and type its value. Long Boolean strings are fine in Keywords.</span>
            <span class="sp"></span>
            <button class="bp-btn small" type="button" id="ssp-mode-btn">Edit as text</button>
          </div>
          <div id="ssp-builder-wrap">
            <div id="ssp-crit-rows" style="display:grid;gap:8px;">
              ${(initRows.length ? initRows : [{ field: 'Keywords', value: '' }]).map((r) => renderBuilderRow(r)).join('')}
            </div>
            <div style="margin-top:10px;">
              <button class="bp-btn small" type="button" id="ssp-add-crit">+ Add criterion</button>
            </div>
          </div>
          <div id="ssp-text-wrap" hidden>
            <textarea class="bp-ta" id="ssp-raw-text" rows="12" spellcheck="false" placeholder="One criterion per line, e.g.&#10;&quot;merger&quot; OR &quot;acquisition&quot;&#10;Custodian: Phillip Allen&#10;File type: .eml"></textarea>
            <span class="bp-help" style="margin-top:4px;display:block;">One criterion per line (for example <code>Custodian: Phillip Allen</code> or Boolean keywords).</span>
          </div>
        </div>

        <div data-ssp-pane="perm" hidden>
          <div class="bp-fld">
            <span class="lab">Who can see it</span>
            <span class="bp-help">Private searches stay under your Mine tab. Shared searches appear in Shared folders for the team roles and members listed below.</span>
            <div class="bp-seg" id="ssp-scope-seg" style="align-self:flex-start;min-width:280px;margin-top:4px;">
              <button type="button" data-s="mine" aria-pressed="${String(initScope !== 'shared')}">Private (only me)</button>
              <button type="button" data-s="shared" aria-pressed="${String(initScope === 'shared')}">Shared</button>
            </div>
          </div>
          <div class="bp-privnote" id="ssp-priv-note" ${initScope === 'shared' ? 'hidden' : ''}>
            ${SS_ICON_LOCK}
            <span>Only <b>${directoryText(owner)}</b> can see this search. Switch to Shared to give others access.</span>
          </div>
          <div id="ssp-shared-wrap" ${initScope === 'shared' ? '' : 'hidden'}>
            <div class="bp-fld">
              <span class="lab">Access <span class="bp-tag round" id="ssp-grant-cnt" style="margin-left:4px;">0</span></span>
              <div class="bp-grants" id="ssp-grants"></div>
            </div>
            <div class="bp-addgrant">
              <input class="bp-input plain" id="ssp-grant-in" list="ssp-grant-datalist" placeholder="Add a person or a role" autocomplete="off" />
              <select id="ssp-grant-lv" aria-label="Access level">
                <option>View</option>
                <option>Edit</option>
                <option>Manage</option>
              </select>
              <button class="bp-btn small" type="button" id="ssp-grant-add">Add</button>
            </div>
            <span class="bp-help"><b>View</b>: see the search and its criteria, and run it. <b>Edit</b>: also change the name, criteria, and folder. <b>Manage</b>: also change access and delete it.</span>
            <datalist id="ssp-grant-datalist">${peopleAndRoles.map((x) => `<option value="${directoryText(x)}"></option>`).join('')}</datalist>
          </div>
        </div>
      </div>
      <div class="bp-dlg-f">
        <button type="button" class="bp-btn" data-ssp="close">Cancel</button>
        <button type="button" class="bp-btn primary" data-ssp="save">Save changes</button>
      </div>
    </div>`;

  document.body.appendChild(back);
  const q = (sel) => back.querySelector(sel);
  const close = () => {
    back.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) close();
  });
  back.querySelectorAll('[data-ssp="close"]').forEach((b) => b.addEventListener('click', close));

  const setTab = (name) => {
    back.querySelectorAll('[data-ssp-tab]').forEach((b) => {
      b.setAttribute('aria-selected', String(b.dataset.sspTab === name));
    });
    back.querySelectorAll('[data-ssp-pane]').forEach((p) => {
      p.hidden = p.dataset.sspPane !== name;
    });
  };
  back.querySelectorAll('[data-ssp-tab]').forEach((b) => {
    b.addEventListener('click', () => setTab(b.dataset.sspTab));
  });
  setTab(tab === 'criteria' ? 'criteria' : tab === 'perm' ? 'perm' : 'general');
  q('#ssp-go-crit')?.addEventListener('click', () => setTab('criteria'));

  wireFolderPicker(q('#ssp-path'), q('#ssp-browse'), q('#ssp-picker'));

  const readCurrentRows = () => {
    if (textMode) {
      return (q('#ssp-raw-text')?.value || '')
        .split('\n')
        .map((line) => parseCriterionTextLine(line))
        .filter(Boolean);
    }
    return [...back.querySelectorAll('#ssp-crit-rows .bp-crow2')]
      .map((rowEl) => ({
        field: rowEl.querySelector('select')?.value || 'Keywords',
        value: (rowEl.querySelector('textarea')?.value || '').trim(),
      }))
      .filter((r) => r.value);
  };

  const readCurrentLines = () => {
    const out = [];
    if (s.advTree && s.q) out.push(`Advanced: ${s.q}`);
    readCurrentRows().forEach((r) => {
      const l = formatCriterionRowLine(r);
      if (l) out.push(l);
    });
    return out;
  };

  const updateCounts = () => {
    const n = readCurrentLines().length;
    if (q('#ssp-crit-cnt')) q('#ssp-crit-cnt').textContent = String(n);
    if (q('#ssp-crit-cnt-2')) q('#ssp-crit-cnt-2').textContent = String(n);
  };

  q('#ssp-add-crit')?.addEventListener('click', () => {
    const wrap = q('#ssp-crit-rows');
    wrap.insertAdjacentHTML('beforeend', renderBuilderRow({ field: 'Keywords', value: '' }));
    wrap.lastElementChild?.querySelector('textarea')?.focus();
    updateCounts();
  });

  q('#ssp-crit-rows')?.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm-crit]');
    if (!rm) return;
    rm.closest('.bp-crow2')?.remove();
    updateCounts();
  });
  q('#ssp-crit-rows')?.addEventListener('input', updateCounts);
  q('#ssp-raw-text')?.addEventListener('input', updateCounts);

  q('#ssp-mode-btn')?.addEventListener('click', () => {
    const rows = readCurrentRows();
    textMode = !textMode;
    q('#ssp-builder-wrap').hidden = textMode;
    q('#ssp-text-wrap').hidden = !textMode;
    q('#ssp-mode-btn').textContent = textMode ? 'Back to builder' : 'Edit as text';
    if (textMode) {
      q('#ssp-raw-text').value = rows.map((r) => formatCriterionRowLine(r)).filter(Boolean).join('\n');
      q('#ssp-raw-text').focus();
    } else {
      q('#ssp-crit-rows').innerHTML = (rows.length ? rows : [{ field: 'Keywords', value: '' }])
        .map((r) => renderBuilderRow(r))
        .join('');
    }
    updateCounts();
  });

  // Dynamic folder & Sync now
  const syncBtn = q('#ssp-sync-btn');
  const syncNote = q('#ssp-sync-note');
  q('#ssp-dyn')?.addEventListener('change', (e) => {
    syncBtn.disabled = !e.target.checked;
    syncNote.textContent = e.target.checked
      ? `Last synced ${s.lastSynced || s.lastRun || 'Today'}. Use this if new documents have not shown up.`
      : 'Turn on Dynamic folder to sync.';
  });
  syncBtn?.addEventListener('click', async () => {
    if (syncBtn.disabled) return;
    syncBtn.disabled = true;
    syncBtn.classList.add('busy');
    syncNote.textContent = 'Syncing against matter vault...';
    try {
      const baseParams = new URLSearchParams({ published_only: 'true', limit: '10000' });
      if (state.activeMatterCode) baseParams.set('matter_code', state.activeMatterCode);
      const fresh = await api(`/api/documents?${baseParams.toString()}`);
      hydratePersistedProductionMetadata(fresh);
      state.allDocs = fresh;
      const draft = Object.assign({}, s);
      applyCriteriaRowsToSavedSearch(draft, readCurrentRows());
      const hits = fresh.filter((d) => matchesSavedSearchDoc(draft, d)).length;
      s.lastHits = hits;
      s.lastHitsMatter = state.activeMatterCode || '';
      s.lastSynced = 'Just now';
      persistSavedSearches();
      renderSavedSearches();
      syncNote.textContent = `Synced just now. ${hits.toLocaleString()} matching document${hits === 1 ? '' : 's'}.`;
    } catch (err) {
      syncNote.textContent = `Sync failed: ${err.message || 'unable to reach gateway'}`;
    } finally {
      syncBtn.classList.remove('busy');
      syncBtn.disabled = !q('#ssp-dyn')?.checked;
    }
  });

  // Permissions tab
  let currentScope = initScope;
  const grantsBox = q('#ssp-grants');
  const paintGrants = () => {
    if (!grantsBox) return;
    grantsBox.innerHTML =
      `<div class="bp-grant"><span class="ic">${SS_ICON_PERSON}</span><span class="nm">${directoryText(owner)}</span><span class="bp-tag">Owner</span><span class="fixed">Full control</span><span></span></div>` +
      grants
        .map(
          (g, i) => `
          <div class="bp-grant" data-gi="${i}">
            <span class="ic">${g.k === 'role' ? SS_ICON_GROUP : SS_ICON_PERSON}</span>
            <span class="nm" title="${directoryText(g.n)}">${directoryText(g.n)}</span>
            <span class="bp-tag">${g.k === 'role' ? 'Role' : 'Person'}</span>
            <select aria-label="Access level for ${directoryText(g.n)}">
              ${levels.map((lv) => `<option ${lv === g.l ? 'selected' : ''}>${lv}</option>`).join('')}
            </select>
            <button class="bp-btn minimal small" type="button" data-rm-grant aria-label="Remove ${directoryText(g.n)}" title="Remove access">${SS_ICON_X}</button>
          </div>`
        )
        .join('');
    if (q('#ssp-grant-cnt')) q('#ssp-grant-cnt').textContent = String(grants.length + 1);
  };
  paintGrants();

  grantsBox?.addEventListener('change', (e) => {
    const row = e.target.closest('.bp-grant[data-gi]');
    if (row && e.target.tagName === 'SELECT') {
      grants[Number(row.dataset.gi)].l = e.target.value;
    }
  });
  grantsBox?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rm-grant]');
    if (!btn) return;
    const row = btn.closest('.bp-grant[data-gi]');
    if (!row) return;
    grants.splice(Number(row.dataset.gi), 1);
    paintGrants();
  });
  const addGrant = () => {
    const inp = q('#ssp-grant-in');
    const name = (inp?.value || '').trim();
    if (!name) return;
    if (grants.some((g) => g.n.toLowerCase() === name.toLowerCase())) {
      inp.value = '';
      return;
    }
    const kind = stdRoles.some((r) => r.toLowerCase() === name.toLowerCase()) ? 'role' : 'person';
    grants.push({ n: name, k: kind, l: q('#ssp-grant-lv')?.value || 'View' });
    inp.value = '';
    paintGrants();
    inp.focus();
  };
  q('#ssp-grant-add')?.addEventListener('click', addGrant);
  q('#ssp-grant-in')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addGrant();
    }
  });
  q('#ssp-scope-seg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-s]');
    if (!btn) return;
    currentScope = btn.dataset.s;
    q('#ssp-scope-seg').querySelectorAll('button[data-s]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b === btn));
    });
    const isShared = currentScope === 'shared';
    q('#ssp-priv-note').hidden = isShared;
    q('#ssp-shared-wrap').hidden = !isShared;
    q('#ssp-perm-tag').textContent = isShared ? 'Shared' : 'Private';
    const curPath = normalizeSavedPath(q('#ssp-path').value);
    if (!isShared && /^shared(\/|$)/i.test(curPath)) {
      q('#ssp-path').value = curPath.replace(/^shared(\/team)?/i, 'Private').replace(/^\/+/, '') || 'Private';
    } else if (isShared && /^private(\/|$)/i.test(curPath)) {
      q('#ssp-path').value = curPath.replace(/^private(\s*\(only me\))?/i, 'Shared/Team').replace(/^\/+/, '') || 'Shared/Team';
    }
  });

  wireSuggestName(q('#ssp-name'), q('#ssp-suggest'), q('#ssp-undo'), readCurrentLines, q('#ssp-sug-note'));
  ssAddResizeGrips(q('.bp-dlg'), 'ssp');

  q('[data-ssp="save"]').addEventListener('click', () => {
    s.name = q('#ssp-name').value.trim() || s.name;
    s.desc = q('#ssp-desc').value.trim();
    s.folderPath = normalizeSavedPath(q('#ssp-path').value);
    s.dynamicFolder = q('#ssp-dyn').checked;
    s.scope = currentScope;
    s.owner = owner;
    s.grants = grants;
    applyCriteriaRowsToSavedSearch(s, readCurrentRows());
    delete s.lastHits;
    persistSavedSearches();
    state.savedOpenFolders = state.savedOpenFolders || new Set();
    const segs = s.folderPath.split('/');
    for (let i = 1; i <= segs.length; i++) {
      state.savedOpenFolders.add(segs.slice(0, i).join('/'));
    }
    state.selectedSavedIdx = idx;
    close();
    renderSavedSearches();
    showSavedSearchToast(`Saved changes to "${s.name}"`);
  });

  setTimeout(() => (tab === 'criteria' ? q('#ssp-add-crit') : q('#ssp-name'))?.focus(), 30);
}

let pendingSaveSearchPayload = null;

function openSaveSearchModal(opts = {}) {
  const modal = $('save-search-modal');
  if (!modal) return;
  const q = opts.advTree ? (opts.expr || '') : ($('left-search-q')?.value || '').trim();
  const af = state.advFilters || {};
  pendingSaveSearchPayload = {
    q,
    custodian: opts.advTree ? '' : state.activeCustodian,
    ext: opts.advTree ? '' : state.activeFileExt,
    priv: opts.advTree ? '' : state.activePrivilege,
    processing: opts.advTree ? '' : state.activeProcessingFilter,
    status: opts.advTree ? '' : state.activeReviewStatus,
    resp: opts.advTree ? '' : (af.resp || ''),
    author: opts.advTree ? '' : (af.author || ''),
    batesSubj: opts.advTree ? '' : (af.batesSubj || ''),
    date: opts.advTree ? '' : (state.activeDateFilter || ''),
    tag: opts.advTree ? '' : (state.activeSavedTagFilter || ''),
    exclude: opts.advTree ? '' : (af.exclude || ''),
    advTree: opts.advTree ? JSON.parse(JSON.stringify(opts.advTree)) : null,
  };
  const lines = savedCriteriaLines(pendingSaveSearchPayload);
  if ($('save-search-crit-count')) {
    $('save-search-crit-count').textContent = String(lines.length);
  }
  if ($('save-search-summary')) {
    $('save-search-summary').innerHTML = lines.length
      ? lines.map((l) => `<code>${directoryText(l)}</code>`).join('')
      : '<code>All published documents</code>';
  }
  const nameInput = $('save-search-name-input');
  const descInput = $('save-search-desc-input');
  const pathInput = $('save-search-path-input');
  const dynInput = $('save-search-dyn-input');
  const pickerEl = $('save-search-picker');
  const scopeSeg = $('save-search-scope-seg');

  if (nameInput) nameInput.value = opts.defaultName || (q ? `Search: ${q.slice(0, 36)}` : 'Custom Review Search');
  if (descInput) descInput.value = '';
  if (dynInput) dynInput.checked = false;
  if (pickerEl) pickerEl.classList.add('hidden');
  if (pathInput) {
    if (opts.defaultFolderPath !== undefined) pathInput.value = opts.defaultFolderPath;
    else if (!pathInput.value) pathInput.value = 'Shared/Team';
  }

  if (scopeSeg) {
    const isPriv = /^private\b/i.test(normalizeSavedPath(pathInput?.value || 'Shared/Team'));
    scopeSeg.querySelectorAll('button[data-s]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.s === (isPriv ? 'mine' : 'shared')));
    });
    scopeSeg.onclick = (e) => {
      const btn = e.target.closest('button[data-s]');
      if (!btn) return;
      scopeSeg.querySelectorAll('button[data-s]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      if (pathInput) {
        const cur = normalizeSavedPath(pathInput.value);
        if (btn.dataset.s === 'mine' && /^shared(\/|$)/i.test(cur)) pathInput.value = 'Private';
        else if (btn.dataset.s === 'shared' && /^private(\/|$)/i.test(cur)) pathInput.value = 'Shared/Team';
      }
    };
  }

  wireFolderPicker(pathInput, $('save-search-browse-btn'), pickerEl);

  if (nameInput && $('save-search-suggest') && $('save-search-undo')) {
    $('save-search-undo').innerHTML = SS_ICON_UNDO;
    $('save-search-suggest').innerHTML = `${SS_ICON_SPARK}<span>Suggest name</span>`;
    wireSuggestName(
      nameInput,
      $('save-search-suggest'),
      $('save-search-undo'),
      () => savedCriteriaLines(pendingSaveSearchPayload || {}),
      $('save-search-suggest-note')
    );
  }
  ssAddResizeGrips(modal.querySelector('.modal-card'), 'save');
  modal.classList.remove('hidden');
  setTimeout(() => {
    nameInput?.focus();
    nameInput?.select();
  }, 30);
}

function closeSaveSearchModal() {
  $('save-search-modal')?.classList.add('hidden');
  pendingSaveSearchPayload = null;
}

function saveCurrentSearch() {
  openSaveSearchModal({});
}

function updateBulkBar() {
  const pill = $('bulk-sel-pill');
  if (!pill) return;
  const n = state.selectedDocIds.size;
  if (n > 0) {
    pill.textContent = `${n} selected ×`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

$('bulk-sel-pill')?.addEventListener('click', () => {
  state.selectedDocIds.clear();
  updateBulkBar();
  renderDocs();
});

function computeRelevancePct(doc, idx, total, query) {
  if (!query) return '100%';
  const terms = query.toLowerCase().replace(/["()]/g, '').split(/\s+/).filter((t) => t && t !== 'and' && t !== 'or' && t !== 'not');
  if (!terms.length) return '100%';
  const hay = `${doc.subject || ''} ${doc.filename || ''} ${doc.text_preview || ''}`.toLowerCase();
  const hits = terms.filter((t) => hay.includes(t)).length;
  const base = Math.round((hits / terms.length) * 100);
  const rankBoost = total > 1 ? Math.round(((total - idx) / total) * 8) : 0;
  return `${Math.min(100, Math.max(60, base + rankBoost))}%`;
}

// The documents in the order the grid shows them (the active sort). Anything that means "the next
// document", "position 3 of 260" or "which page is this on" must use this, never state.docs, because
// state.docs keeps the order the server sent them in.
function sortedGridDocs() {
  return [...state.docs].sort((a, b) => {
    const k = state.docSortKey || 'control_number';
    const mult = state.docSortDir === 'asc' ? 1 : -1;
    if (k === 'byte_size') return ((Number(a[k]) || 0) - (Number(b[k]) || 0)) * mult;
    const av = String(a[k] || '').toLowerCase();
    const bv = String(b[k] || '').toLowerCase();
    return av.localeCompare(bv, undefined, { numeric: true }) * mult;
  });
}

function renderDocs() {
  if ($('badge-docs')) $('badge-docs').textContent = state.docs.length;
  if ($('review-hit-count')) {
    $('review-hit-count').textContent = `${state.docs.length} doc${state.docs.length === 1 ? '' : 's'}`;
  }
  const cols = state.activeColumns
    .map((k) => ALL_METADATA_COLS.find((c) => c.key === k))
    .filter(Boolean);
  const allSelected = state.docs.length > 0 && state.docs.every((d) => state.selectedDocIds.has(d.doc_id));
  const thead = $('docs-thead');
  if (thead) {
    thead.innerHTML = `<tr>
      <th class="grid-chk-col" title="Select all visible documents"><input id="chk-select-all" type="checkbox" ${allSelected ? 'checked' : ''} style="width:auto;cursor:pointer;" /></th>
      <th class="grid-pos-col" title="Position — Row number in the current result set">Pos.</th>
      ${cols
        .map((c) => {
          const isSorted = state.docSortKey === c.key;
          const ind = isSorted ? (state.docSortDir === 'asc' ? '▲' : '▼') : '⇅';
          const customW = state.colWidths?.[c.key];
          const wStyle = customW ? `style="width:${customW}px;min-width:${customW}px;max-width:${customW}px;"` : '';
          return `<th class="grid-th ${isSorted ? 'sorted' : ''}" data-col="${c.key}" ${wStyle} draggable="true" title="Click to sort · Drag header to reorder · Drag right edge to resize">
            <span class="th-inner"><span>${directoryText(c.label)}</span><span class="th-sort-ind">${ind}</span></span>
            <span class="col-resize-handle" data-resize-col="${c.key}" title="Drag to resize column"></span>
          </th>`;
        })
        .join('')}
      <th style="min-width:84px;" title="Coded · Privileged · Production Tagged · Family">Flags</th>
    </tr>`;

    $('chk-select-all')?.addEventListener('change', (e) => {
      if (e.target.checked) state.docs.forEach((d) => state.selectedDocIds.add(d.doc_id));
      else state.selectedDocIds.clear();
      updateBulkBar();
      renderDocs();
    });

    let dragColKey = null;
    thead.querySelectorAll('.col-resize-handle').forEach((handle) => {
      handle.addEventListener('click', (e) => e.stopPropagation());
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const th = handle.closest('th.grid-th');
        const colKey = handle.dataset.resizeCol;
        if (!th || !colKey) return;
        const startX = e.clientX;
        const startW = th.getBoundingClientRect().width;
        th.setAttribute('draggable', 'false');
        handle.classList.add('resizing');
        const onMove = (ev) => {
          const nextW = Math.max(70, Math.min(600, Math.round(startW + (ev.clientX - startX))));
          th.style.width = `${nextW}px`;
          th.style.minWidth = `${nextW}px`;
          th.style.maxWidth = `${nextW}px`;
          state.colWidths[colKey] = nextW;
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          th.setAttribute('draggable', 'true');
          handle.classList.remove('resizing');
          localStorage.setItem('tracer_col_widths', JSON.stringify(state.colWidths));
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    });

    thead.querySelectorAll('th.grid-th').forEach((th) => {
      th.addEventListener('click', (e) => {
        if (e.target.closest('.col-resize-handle')) return;
        const k = th.dataset.col;
        if (state.docSortKey === k) {
          state.docSortDir = state.docSortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.docSortKey = k;
          state.docSortDir = 'asc';
        }
        renderDocs();
      });
      th.addEventListener('dragstart', (e) => {
        dragColKey = th.dataset.col;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', dragColKey);
      });
      th.addEventListener('dragover', (e) => {
        e.preventDefault();
        th.classList.add('drag-over');
      });
      th.addEventListener('dragleave', () => th.classList.remove('drag-over'));
      th.addEventListener('drop', (e) => {
        e.preventDefault();
        th.classList.remove('drag-over');
        const targetKey = th.dataset.col;
        if (!dragColKey || dragColKey === targetKey) return;
        const fromIdx = state.activeColumns.indexOf(dragColKey);
        const toIdx = state.activeColumns.indexOf(targetKey);
        if (fromIdx >= 0 && toIdx >= 0) {
          state.activeColumns.splice(fromIdx, 1);
          state.activeColumns.splice(toIdx, 0, dragColKey);
          localStorage.setItem('tracer_active_cols', JSON.stringify(state.activeColumns));
          renderDocs();
        }
      });
    });
  }

  const sortedDocs = sortedGridDocs();

  const tbody = $('docs-tbody');
  const totalCols = cols.length + 3;
  if (!sortedDocs.length) {
    tbody.innerHTML = `<tr><td colspan="${totalCols}" class="muted">No published documents in Review yet (or none match the active filters). Publish a Job ID from the matter's <strong>Ingest</strong> app to promote documents into Review.</td></tr>`;
    return;
  }
  const prodSet = state.prodTaggedIds || new Set();
  tbody.innerHTML = sortedDocs
    .map((d, idx) => {
      const checked = state.selectedDocIds.has(d.doc_id);
      const isCoded = d.review_status === 'Reviewed';
      const isPriv = d.privilege_tag && d.privilege_tag !== 'None';
      const isProd = prodSet.has(d.doc_id);
      const hasFam = Boolean(d.parent_doc_id);
      return `<tr data-id="${d.doc_id}" class="${state.selectedDoc?.doc_id === d.doc_id ? 'selected' : ''}">
        <td class="grid-chk-col"><input type="checkbox" class="doc-row-chk" data-chk-id="${d.doc_id}" ${checked ? 'checked' : ''} style="width:auto;cursor:pointer;" /></td>
        <td class="grid-pos-col">${idx + 1}</td>
        ${cols.map((c) => `<td>${c.render(d)}</td>`).join('')}
        <td>
          <span class="status-dots-wrap">
            <span class="sdot ${isCoded ? 'on-coded' : ''}" title="${isCoded ? 'Reviewed / Coded' : 'Unreviewed'}"></span>
            <span class="sdot ${isPriv ? 'on-priv' : ''}" title="${isPriv ? d.privilege_tag : 'No Privilege Tag'}"></span>
            <span class="sdot ${isProd ? 'on-prod' : ''}" title="${isProd ? 'Tagged for Production' : 'Not Tagged for Production'}"></span>
            <span class="sdot ${hasFam ? 'on-fam' : ''}" title="${hasFam ? 'Family Attachment' : 'Root / Standalone'}"></span>
          </span>
        </td>
      </tr>`;
    })
    .join('');

  const rowChks = Array.from(tbody.querySelectorAll('.doc-row-chk'));
  rowChks.forEach((chk, idx) => {
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetChecked = chk.checked;
      if (e.shiftKey && state.lastCheckedIdx !== null && state.lastCheckedIdx !== undefined && state.lastCheckedIdx < rowChks.length) {
        window.getSelection()?.removeAllRanges();
        const start = Math.min(state.lastCheckedIdx, idx);
        const end = Math.max(state.lastCheckedIdx, idx);
        for (let i = start; i <= end; i += 1) {
          const box = rowChks[i];
          box.checked = targetChecked;
          const id = box.dataset.chkId;
          if (targetChecked) state.selectedDocIds.add(id);
          else state.selectedDocIds.delete(id);
        }
      } else {
        const id = chk.dataset.chkId;
        if (targetChecked) state.selectedDocIds.add(id);
        else state.selectedDocIds.delete(id);
      }
      state.lastCheckedIdx = idx;
      updateBulkBar();
    });
  });

  tbody.querySelectorAll('tr[data-id]').forEach((tr) => {
    tr.addEventListener('click', () => openDocument(tr.dataset.id));
  });
}

let ctxMenuOpenedAt = 0;
let ctxActiveColKey = null;

function hideDocContextMenu() {
  if (Date.now() - ctxMenuOpenedAt < 180) return;
  $('doc-context-menu')?.classList.add('hidden');
}

function positionContextMenu(menu, x, y) {
  menu.classList.remove('hidden');
  ctxMenuOpenedAt = Date.now();
  const mw = menu.offsetWidth || 255;
  const mh = menu.offsetHeight || 340;
  const left = Math.min(x, window.innerWidth - mw - 10);
  const top = Math.min(y, window.innerHeight - mh - 10);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function showDocContextMenu(x, y, doc, colKey = null) {
  const menu = $('doc-context-menu');
  if (!menu) return;
  ctxActiveColKey = colKey;

  if (colKey) {
    const colDef = ALL_METADATA_COLS.find((c) => c.key === colKey);
    const label = colDef ? colDef.label : colKey;
    menu.innerHTML = `
      <div class="ctx-header">Column: ${directoryText(label)}</div>
      <button type="button" class="ctx-item" data-ctx="col-sort-asc">Sort Ascending (A → Z)</button>
      <button type="button" class="ctx-item" data-ctx="col-sort-desc">Sort Descending (Z → A)</button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item" data-ctx="col-hide">Hide "${directoryText(label)}" Column</button>
      <button type="button" class="ctx-item" data-ctx="col-config">Configure Columns / Saved Views...</button>
    `;
    positionContextMenu(menu, x, y);
    return;
  }

  if (!doc) {
    menu.innerHTML = `
      <div class="ctx-header">Document Review Grid</div>
      <button type="button" class="ctx-item" data-ctx="col-config">Configure Metadata Columns / Views...</button>
      <button type="button" class="ctx-item" data-ctx="go-ingest">Open Ingest Holding (Publish Job IDs)</button>
      <button type="button" class="ctx-item" data-ctx="refresh-grid">Refresh Document Grid</button>
    `;
    positionContextMenu(menu, x, y);
    return;
  }

  menu.innerHTML = `
    <div id="ctx-header" class="ctx-header">${directoryText(doc.control_number || doc.doc_id)} — ${directoryText(cleanDisplayFilename(doc.filename))}</div>
    <button type="button" class="ctx-item" data-ctx="open">Open Document Preview</button>
    ${isMediaDoc(doc) ? '' : '<button type="button" class="ctx-item" data-ctx="render-image">Render Production Image (300 DPI TIFF)</button>'}
    <button type="button" class="ctx-item" data-ctx="popout">Pop Out to Second Window</button>
    <button type="button" class="ctx-item" data-ctx="family">Inspect Family Tree</button>
    <button type="button" class="ctx-item" data-ctx="metadata">View EDRM Metadata</button>
    <div class="ctx-sep"></div>
    <button type="button" class="ctx-item" data-ctx="code-responsive">Code: Responsive <span class="ctx-key">R</span></button>
    <button type="button" class="ctx-item" data-ctx="code-nonresp">Code: Non-Responsive <span class="ctx-key">N</span></button>
    <button type="button" class="ctx-item" data-ctx="code-priv">Code: Attorney-Client Privileged <span class="ctx-key">P</span></button>
    <button type="button" class="ctx-item" data-ctx="code-hot">Code: Hot / Key Document <span class="ctx-key">H</span></button>
    <button type="button" class="ctx-item" data-ctx="tag-prod">Tag for Production Queue</button>
    <div class="ctx-sep"></div>
    <button type="button" class="ctx-item" data-ctx="pdf">Download Bates-Stamped PDF</button>
    <button type="button" class="ctx-item" data-ctx="copy-bates">Copy Control / Bates Number</button>
    <button type="button" class="ctx-item" data-ctx="copy-sha256">Copy SHA-256 Hash</button>
  `;
  positionContextMenu(menu, x, y);
}

// Horizontal wheel-panning on the metadata header bar
$('docs-thead')?.addEventListener(
  'wheel',
  (e) => {
    const scroller = document.querySelector('.doc-grid-scroll');
    if (!scroller) return;
    if (Math.abs(e.deltaY) > 0 || Math.abs(e.deltaX) > 0) {
      e.preventDefault();
      scroller.scrollLeft += e.deltaY || e.deltaX;
    }
  },
  { passive: false }
);

// Delegated right-click context menu across the entire Review workspace
$('tab-search')?.addEventListener('contextmenu', (e) => {
  const th = e.target.closest('th[data-col]');
  if (th) {
    e.preventDefault();
    showDocContextMenu(e.clientX, e.clientY, null, th.dataset.col);
    return;
  }
  const tr = e.target.closest('tr[data-id]');
  if (tr) {
    e.preventDefault();
    const docId = tr.dataset.id;
    const doc = state.docs.find((x) => x.doc_id === docId) || state.selectedDoc;
    if (doc) state.selectedDoc = doc;
    showDocContextMenu(e.clientX, e.clientY, doc);
    openDocument(docId).catch(() => {});
    return;
  }
  if (e.target.closest('#doc-viewer') || e.target.closest('.doc-grid-scroll')) {
    e.preventDefault();
    showDocContextMenu(e.clientX, e.clientY, state.selectedDoc);
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#doc-context-menu')) hideDocContextMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    ctxMenuOpenedAt = 0;
    hideDocContextMenu();
  }
});

$('doc-context-menu')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('.ctx-item');
  if (!btn) return;
  const action = btn.dataset.ctx;
  const d = state.selectedDoc;
  ctxMenuOpenedAt = 0;
  hideDocContextMenu();

  if (action === 'col-sort-asc' && ctxActiveColKey) {
    state.docSortKey = ctxActiveColKey;
    state.docSortDir = 'asc';
    renderDocs();
    return;
  }
  if (action === 'col-sort-desc' && ctxActiveColKey) {
    state.docSortKey = ctxActiveColKey;
    state.docSortDir = 'desc';
    renderDocs();
    return;
  }
  if (action === 'col-hide' && ctxActiveColKey) {
    if (state.activeColumns.length > 1) {
      state.activeColumns = state.activeColumns.filter((k) => k !== ctxActiveColKey);
      localStorage.setItem('tracer_active_cols', JSON.stringify(state.activeColumns));
      renderDocs();
    }
    return;
  }
  if (action === 'col-config') {
    $('open-cols-modal')?.click();
    return;
  }
  if (action === 'go-ingest') {
    switchMatterApp('ingest');
    return;
  }
  if (action === 'refresh-grid') {
    await loadDocuments();
    return;
  }

  if (!d) return;
  if (action === 'open') {
    document.querySelectorAll('.viewer-tab').forEach((t) => t.classList.remove('active'));
    document.querySelector('.viewer-tab[data-vtab="native"]')?.classList.add('active');
    state.viewerTab = 'native';
    await openDocument(d.doc_id);
  } else if (action === 'render-image') {
    await triggerRenderDocumentImage(d.doc_id);
  } else if (action === 'popout') {
    $('btn-popout')?.click();
  } else if (action === 'family') {
    document.querySelector('.left-tab[data-left="family"]')?.click();
  } else if (action === 'metadata') {
    document.querySelector('.viewer-tab[data-vtab="metadata"]')?.click();
  } else if (action === 'code-responsive') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Responsive';
    $('save-coding-btn')?.click();
  } else if (action === 'code-nonresp') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Non-Responsive';
    $('save-coding-btn')?.click();
  } else if (action === 'code-priv') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-priv')) $('code-priv').value = 'Attorney-Client Privileged';
    $('save-coding-btn')?.click();
  } else if (action === 'code-hot') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Hot Doc';
    $('save-coding-btn')?.click();
  } else if (action === 'tag-prod') {
    try { await toggleProductionTag(d.doc_id, true); } catch (err) { tracerInAppAlert(err.message || String(err)); }
  } else if (action === 'pdf') {
    $('btn-export-pdf')?.click();
  } else if (action === 'copy-bates') {
    await navigator.clipboard?.writeText(d.control_number || d.doc_id).catch(() => {});
  } else if (action === 'copy-sha256') {
    await navigator.clipboard?.writeText(d.sha256 || '').catch(() => {});
  }
});

function getActiveHighlightTerms() {
  const terms = [];
  const rawQ = ($('left-search-q')?.value || '').trim();
  if (rawQ) {
    // Support quoted phrases and individual keywords; skip bare Boolean operators
    const matches = rawQ.match(/"([^"]+)"|(\S+)/g) || [];
    for (const m of matches) {
      const cleaned = m.replace(/^"|"$/g, '').trim();
      if (!cleaned || /^(AND|OR|NOT)$/i.test(cleaned) || cleaned.length < 2) continue;
      terms.push(cleaned);
    }
  }
  const collectFromTree = (node) => {
    if (!node) return;
    if (node.kind === 'group' && Array.isArray(node.items)) {
      node.items.forEach(collectFromTree);
    } else if (node.kind === 'cond' && node.val && !node.negate) {
      if (['full_text', 'subject', 'filename', 'author'].includes(node.field) && ['contains', 'phrase', 'equals', 'starts_with'].includes(node.op)) {
        const cleaned = String(node.val).trim();
        if (cleaned.length >= 2) terms.push(cleaned);
      }
    }
  };
  if (state.advSearchTree) collectFromTree(state.advSearchTree);
  // Deduplicate and sort longest first so phrases match before substrings
  return [...new Set(terms.map((t) => t.toLowerCase()))]
    .sort((a, b) => b.length - a.length);
}

function highlightKeywords(escapedHtml) {
  const terms = getActiveHighlightTerms();
  if (!terms.length || !escapedHtml) return { html: escapedHtml, count: 0, terms: [] };
  const pattern = terms
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(`(${pattern})`, 'gi');
  let count = 0;
  const html = escapedHtml.replace(re, (m) => {
    count += 1;
    return `<mark class="hit-hl">${m}</mark>`;
  });
  return { html, count, terms };
}

// Native PDFs are drawn by tracer's own viewer (pdf-viewer.js), never handed to the browser's PDF
// viewer or a plugin such as Adobe Reader: their comment, markup, download and print tools work
// outside tracer, so nothing done with them is recorded. Markup goes through tracer's own tools.
function mountTracerPdf(host, buf, opts) {
  if (!window.TracerPdfViewer) {
    host.innerHTML = `<div class="empty-box" style="padding:24px;">The PDF viewer did not load. Reload the page, or use the Text or Image tab.</div>`;
    return Promise.resolve(null);
  }
  return window.TracerPdfViewer.mount(host, buf, opts);
}

function renderDocumentPreview() {
  const d = state.selectedDoc;
  if (!d) return;
  const cleanedText = (state.selectedDocText || '')
    .replace(/\uFFFD+/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  const safeText = cleanedText.replace(/</g, '&lt;');
  const safeSubject = (d.subject || d.filename || '').replace(/\uFFFD+/g, '').replace(/</g, '&lt;');

  if (typeof syncRedactionToolbarState === 'function') syncRedactionToolbarState();
  if (state.viewerTab === 'metadata') {
    const isEmail = ['eml', 'msg', 'mbox', 'pst'].includes((d.file_ext || '').toLowerCase());
    const cleanName = cleanDisplayFilename(d.filename);
    const hasContainerPath = Boolean(d.filename && d.filename !== cleanName);
    const knownFields = [
      ['DocID', `<code>${d.doc_id || '—'}</code>`],
      ['Control / Bates #', `<code>${d.control_number || '—'}</code>`],
      ['Matter Code', `#${d.matter_code || '—'}`],
      ['File Name', cleanName ? cleanName.replace(/</g, '&lt;') : '—'],
      ...(hasContainerPath ? [['Source Container Path', `<code>${String(d.filename).replace(/</g, '&lt;')}</code>`]] : []),
      ['File Extension', d.file_ext ? `<code>.${d.file_ext}</code>` : '—'],
      ['True File Type (Magic Bytes)', d.magic_file_type || '—'],
      ['MIME Type', d.mime_type || '—'],
      ['File Size', `${(d.byte_size || 0).toLocaleString()} bytes`],
      ['Email Subject', isEmail ? (cleanDisplaySubject(d) || '—').replace(/</g, '&lt;') : '—'],
      ['Custodian', d.custodian || '—'],
      ['Author / From', d.author || '—'],
      ['Sent / Created Date', d.sent_date || '—'],
      ['Family ID', `<code>${d.family_id || '—'}</code>`],
      ['Parent DocID', d.parent_doc_id ? `<code>${d.parent_doc_id}</code>` : 'Root Document'],
      ['MD5 Hash', `<code>${d.md5 || '—'}</code>`],
      ['SHA-256 Hash', `<code>${d.sha256 || '—'}</code>`],
      ['Processing Tags', processingBadges(d)],
      ['OCR Status', d.ocr_status || '—'],
      ['Review Status', d.review_status || '—'],
      ['Responsiveness', d.responsiveness || 'Unreviewed'],
      ['Privilege Tag', d.privilege_tag || 'None'],
      ['Issue Tags', d.issue_tags || '—'],
      ['Reviewer Notes', d.reviewer_notes || '—'],
      ['Ingest Batch ID', `<code>${d.batch_id || '—'}</code>`],
      ['Desk Task ID', `<code>${shownJobId(d.ticket_id) || '—'}</code>`],
      ['Published to Review', d.published_to_review === false ? 'No' : 'Yes'],
      ['Rendered Production Image', state.selectedDocHasImage ? 'Yes (300 DPI TIFF)' : 'No'],
      ['Ingested At', d.ingested_at || d.created_at || '—'],
    ];
    const covered = new Set([
      'doc_id', 'control_number', 'matter_code', 'filename', 'file_ext', 'magic_file_type',
      'mime_type', 'byte_size', 'subject', 'custodian', 'author', 'sent_date', 'family_id',
      'parent_doc_id', 'md5', 'sha256', 'ocr_status', 'processing_tags', 'review_status', 'responsiveness',
      'privilege_tag', 'issue_tags', 'reviewer_notes', 'batch_id', 'ticket_id',
      'published_to_review', 'created_at',
    ]);
    Object.entries(d).forEach(([k, v]) => {
      if (!covered.has(k) && v !== null && v !== undefined && v !== '') {
        const label = k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
        knownFields.push([label, String(v).replace(/</g, '&lt;')]);
      }
    });
    $('doc-viewer').innerHTML = `
      <table class="data-table compact-table">
        <tbody>
          ${knownFields.map(([lbl, val]) => `<tr><th style="width:210px;">${lbl}</th><td>${val}</td></tr>`).join('')}
        </tbody>
      </table>`;
  } else if (state.viewerTab === 'production') {
    renderProductionViewerTab();
    return;
  } else if (state.viewerTab === 'redact') {
    const redacted = safeText.replace(
      /(privilege|royalty|settlement|confidential|meridian|acme-corp\.example)/gi,
      '<span class="redacted-line">$1</span>'
    );
    $('doc-viewer').innerHTML = `
      <div style="font-size:12px;color:#854d0e;margin-bottom:8px;"><strong>Redaction Preview:</strong> Sensitive terms auto-masked for production QC.</div>
      <div class="doc-body">${redacted}</div>`;
  } else if (state.viewerTab === 'image') {
    if (isMediaDoc(d)) {
      $('doc-viewer').innerHTML = `
        <div class="empty-box" style="padding:36px 24px;display:flex;flex-direction:column;align-items:center;gap:10px;max-width:620px;margin:20px auto;text-align:center;">
          <div style="font-size:14px;font-weight:700;color:#0f172a;">Static Page Imaging &amp; Bounding-Box Redactions Unavailable for Audio/Video</div>
          <div class="muted" style="font-size:12.5px;line-height:1.55;">Audio and video streams (<code>${(d.mime_type || d.file_ext || 'media').replace(/</g, '&lt;')}</code>) cannot be converted to 300 DPI TIFF page images or box-redacted. Review playback on the <strong>Native</strong> tab, or apply a <strong>Production Slipsheet</strong> if withholding for privilege or privacy.</div>
        </div>`;
    } else if (!state.selectedDocHasImage || !state.selectedDocImageUrl) {
      $('doc-viewer').innerHTML = `
        <div class="empty-box" style="padding:36px 20px;display:flex;flex-direction:column;align-items:center;gap:12px;">
          <div style="font-size:14px;font-weight:600;color:#334155;">There is no image rendered for this document.</div>
          <div class="muted" style="font-size:12px;">Render a 300 DPI TIFF production image below to inspect page layout or apply bounding-box redactions.</div>
          <button type="button" id="btn-render-img-inline" class="btn-discovery btn-sm">Render Production Image (300 DPI TIFF)</button>
        </div>`;
      $('btn-render-img-inline')?.addEventListener('click', () => triggerRenderDocumentImage(d.doc_id));
    } else {
      $('doc-viewer').innerHTML = `
        <div style="font-size:12px;color:#475569;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span><strong>Page 1 of 1</strong> · Prepared 300 DPI Production TIFF · Control #: <code>${d.control_number || d.doc_id}</code></span>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-rerender-img" class="btn-secondary btn-sm">Re-Render Image</button>
            <button type="button" id="btn-download-rendered-tif" class="btn-discovery btn-sm">Download .TIF</button>
          </div>
        </div>
        <div style="background:#e2e8f0;padding:16px;border-radius:8px;text-align:center;">
          <img src="${state.selectedDocImageUrl}" alt="Rendered 300 DPI Production Image" style="width:100%;max-width:820px;height:auto;background:#fff;border:1px solid #94a3b8;box-shadow:0 6px 20px rgba(15,23,42,0.14);pointer-events:none;user-select:none;" />
        </div>`;
      $('btn-rerender-img')?.addEventListener('click', () => triggerRenderDocumentImage(d.doc_id));
      $('btn-download-rendered-tif')?.addEventListener('click', async () => {
        const res = await fetch(`/api/documents/${encodeURIComponent(d.doc_id)}/image-tiff`, {
          headers: { Authorization: `Bearer ${state.token}` },
        });
        const blob = await res.blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${d.control_number || d.doc_id}.tif`;
        a.click();
      });
      if (typeof renderRedactionOverlay === 'function') renderRedactionOverlay();
    }
  } else if (state.viewerTab === 'text') {
    const cleanExtracted = (state.selectedDocText || '')
      .replace(/^\[(Image|Media) file '[^']*' \([^\n]*\)\]\s*/i, '')
      .replace(/^\[[^\]]+'[^']*' \(\d+ bytes\)(?: — open Native tab to inspect)?\]\s*/i, '')
      .replace(/\uFFFD+/g, '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    if (!cleanExtracted.trim()) {
      $('doc-viewer').innerHTML = `<div class="empty-box" style="padding:28px 20px;color:#64748b;font-size:12.5px;">No extracted or OCR text available for this document.${['pdf', 'tif', 'tiff', 'png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'].includes((d.file_ext || '').toLowerCase()) ? ' Click <strong>OCR File</strong> in the toolbar above to run OCR extraction.' : ''}</div>`;
    } else {
      const hl = highlightKeywords(cleanExtracted.replace(/</g, '&lt;'));
      $('doc-viewer').innerHTML = `
        ${hl.count > 0 ? `<div style="margin-bottom:8px;"><span class="badge badge-ok" style="background:#fef08a;color:#854d0e;border:1px solid #facc15;">${hl.count} hit${hl.count === 1 ? '' : 's'} highlighted</span></div>` : ''}
        <div class="doc-body" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;">${hl.html}</div>`;
    }
  } else {
    const ext = (d.file_ext || '').toLowerCase();
    const isNativeImage = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(ext);
    const isNativePdf = ext === 'pdf';
    const isNativeExcel = isSpreadsheetDoc(d);
    const isNativeVideo = ['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi'].includes(ext);
    const isNativeAudio = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext);
    if (isNativeImage || isNativePdf || isNativeExcel || isNativeVideo || isNativeAudio) {
      $('doc-viewer').innerHTML = `<div class="muted" style="padding:24px;text-align:center;">Loading native ${ext.toUpperCase()}...</div>`;
      const targetDocId = d.doc_id;
      fetch(`/api/documents/${encodeURIComponent(targetDocId)}/native`, {
        headers: { Authorization: `Bearer ${state.token}` },
      })
        .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('Native file unavailable'))))
        .then((buf) => {
          if (state.selectedDoc?.doc_id !== targetDocId || state.viewerTab !== 'native') return;
          if (isNativeExcel && window.XLSX) {
            const wb = window.XLSX.read(new Uint8Array(buf), { type: 'array', cellFormula: true, cellStyles: true });
            let xlZoom = 100;
            let showGrid = true;
            const renderSheet = (sheetName) => {
              const ws = wb.Sheets[sheetName];
              const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
              const maxCols = Math.max(1, ...rows.map((r) => r.length));
              const colLetters = Array.from({ length: maxCols }, (_, i) => {
                let s = '';
                let n = i + 1;
                while (n > 0) { const rem = (n - 1) % 26; s = String.fromCharCode(65 + rem) + s; n = Math.floor((n - 1) / 26); }
                return s;
              });
              const headHtml = `<tr><th class="xlsx-row-num"></th>${colLetters.map((l) => `<th>${l}</th>`).join('')}</tr>`;
              const bodyHtml = rows.length
                ? rows.map((r, rIdx) => `<tr><td class="xlsx-row-num">${rIdx + 1}</td>${colLetters.map((colL, cIdx) => {
                    const addr = `${colL}${rIdx + 1}`;
                    const cellObj = ws[addr];
                    const isNum = typeof r[cIdx] === 'number';
                    const displayVal = cellObj?.w != null ? String(cellObj.w) : (isNum ? r[cIdx].toLocaleString() : String(r[cIdx] ?? ''));
                    const formulaVal = cellObj?.f ? `=${cellObj.f}` : displayVal;
                    const safeDisp = displayVal.replace(/</g, '&lt;');
                    const safeFormula = formulaVal.replace(/"/g, '&quot;');
                    return `<td class="${isNum ? 'xl-num' : ''}" data-xl-addr="${addr}" data-xl-fx="${safeFormula}">${highlightKeywords(safeDisp).html}</td>`;
                  }).join('')}</tr>`).join('')
                : `<tr><td class="xlsx-row-num">1</td><td colspan="${maxCols}" class="muted">(Empty sheet)</td></tr>`;
              const tabsHtml = wb.SheetNames.map(
                (name) => `<button type="button" class="xlsx-sheet-tab ${name === sheetName ? 'active' : ''}" data-sheet="${name.replace(/"/g, '&quot;')}">${name}</button>`
              ).join('');
              const hiddenSheets = (wb.Workbook?.Sheets || []).filter((s) => s.Hidden).length;
              $('doc-viewer').innerHTML = `
                <div id="xl-wrap" class="xlsx-viewer-wrap ${showGrid ? '' : 'no-gridlines'}">
                  <div class="xl-toolbar">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <span class="badge badge-ok" style="background:#dcfce7;color:#166534;">Native Excel Viewer</span>
                      <span class="muted" style="font-size:11.5px;">${wb.SheetNames.length} sheet${wb.SheetNames.length === 1 ? '' : 's'} · ${rows.length} rows × ${maxCols} cols${hiddenSheets ? ` · ${hiddenSheets} hidden` : ''}</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                      <button type="button" id="xl-zoom-out" class="btn-secondary btn-sm">−</button>
                      <span id="xl-zoom-lbl" style="font-size:11.5px;min-width:38px;text-align:center;">${xlZoom}%</span>
                      <button type="button" id="xl-zoom-in" class="btn-secondary btn-sm">+</button>
                      <button type="button" id="xl-dl-native" class="btn-discovery btn-sm">Download Native</button>
                    </div>
                  </div>
                  <div class="xl-formula-bar">
                    <div id="xl-cell-ref" class="xl-cell-ref">A1</div>
                    <div class="xl-fx-label">fx</div>
                    <div id="xl-fx-val" class="xl-fx-val">${(ws['A1']?.f ? `=${ws['A1'].f}` : String(rows[0]?.[0] ?? '')).replace(/</g, '&lt;')}</div>
                  </div>
                  <div class="xlsx-grid-scroll">
                    <table class="xlsx-table" style="font-size:${(12.5 * xlZoom / 100).toFixed(1)}px;"><thead>${headHtml}</thead><tbody>${bodyHtml}</tbody></table>
                  </div>
                  <div class="xlsx-sheet-tabs">${tabsHtml}</div>
                </div>`;
              $('doc-viewer').querySelectorAll('td[data-xl-addr]').forEach((td) => {
                td.addEventListener('click', () => {
                  $('doc-viewer').querySelectorAll('td.xl-selected').forEach((el) => el.classList.remove('xl-selected'));
                  td.classList.add('xl-selected');
                  if ($('xl-cell-ref')) $('xl-cell-ref').textContent = td.dataset.xlAddr;
                  if ($('xl-fx-val')) $('xl-fx-val').textContent = td.dataset.xlFx;
                });
              });
              $('doc-viewer').querySelector('td[data-xl-addr="A1"]')?.classList.add('xl-selected');
              $('xl-grid-btn')?.addEventListener('click', () => { showGrid = !showGrid; renderSheet(sheetName); });
              $('xl-zoom-in')?.addEventListener('click', () => { xlZoom = Math.min(150, xlZoom + 15); renderSheet(sheetName); });
              $('xl-zoom-out')?.addEventListener('click', () => { xlZoom = Math.max(70, xlZoom - 15); renderSheet(sheetName); });
              $('xl-dl-native')?.addEventListener('click', () => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([buf], { type: d.mime_type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
                a.download = d.filename || 'spreadsheet.xlsx';
                a.click();
              });
              $('doc-viewer').querySelectorAll('.xlsx-sheet-tab').forEach((btn) => {
                btn.addEventListener('click', () => renderSheet(btn.dataset.sheet));
              });
            };
            renderSheet(wb.SheetNames[0]);
            return;
          }
          if (isNativePdf) {
            const hdr = String.fromCharCode(...new Uint8Array(buf.slice(0, 5)));
            if (hdr !== '%PDF-') {
              const txt = new TextDecoder('utf-8', { fatal: false }).decode(buf);
              $('doc-viewer').innerHTML = `
                <div style="padding:14px 16px;">
                  <div class="muted" style="font-size:11.5px;margin-bottom:8px;">Note: File has a <code>.pdf</code> extension but contains Plain Text (${buf.byteLength} bytes) — rendered inline.</div>
                  <pre style="white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;font-size:13px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;">${txt.replace(/</g, '&lt;')}</pre>
                </div>`;
              return;
            }
            mountTracerPdf($('doc-viewer'), buf, { height: '70vh' });
            return;
          }
          const mediaMimeMap = {
            mp4: 'video/mp4', webm: 'video/webm', mov: 'video/mp4', m4v: 'video/mp4', ogv: 'video/ogg', mkv: 'video/x-matroska',
            mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
          };
          const blobType = isNativePdf
            ? 'application/pdf'
            : (mediaMimeMap[ext] || (d.mime_type && d.mime_type !== 'application/octet-stream' ? d.mime_type : 'application/octet-stream'));
          const blob = new Blob([buf], { type: blobType });
          const url = URL.createObjectURL(blob);
          if (isNativeVideo) {
            $('doc-viewer').innerHTML = `
              <div style="background:#0f172a;padding:18px;border-radius:10px;text-align:center;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;color:#e2e8f0;font-size:12px;">
                  <span><strong>Native Video Player</strong> · <code>.${ext.toUpperCase()}</code> · ${(buf.byteLength / 1024).toFixed(1)} KB</span>
                  <a href="${url}" download="${directoryText(cleanDisplayFilename(d.filename) || `video.${ext}`)}" class="btn-secondary btn-sm" style="text-decoration:none;">Download Native</a>
                </div>
                <video controls playsinline src="${url}" style="width:100%;max-width:820px;max-height:66vh;border-radius:6px;background:#000;"></video>
              </div>`;
          } else if (isNativeAudio) {
            $('doc-viewer').innerHTML = `
              <div style="background:#f8fafc;border:1px solid #e2e8f0;padding:24px;border-radius:10px;max-width:680px;margin:16px auto;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;font-size:12.5px;color:#0f172a;">
                  <span><strong>Native Audio Player</strong> · <code>.${ext.toUpperCase()}</code> · ${(buf.byteLength / 1024).toFixed(1)} KB</span>
                  <a href="${url}" download="${directoryText(cleanDisplayFilename(d.filename) || `audio.${ext}`)}" class="btn-secondary btn-sm" style="text-decoration:none;">Download Native</a>
                </div>
                <audio controls src="${url}" style="width:100%;"></audio>
              </div>`;
          } else if (isNativeImage) {
            $('doc-viewer').innerHTML = `
              <div style="background:#f1f5f9;padding:16px;border-radius:8px;text-align:center;">
                <img src="${url}" alt="${directoryText(d.filename)}" style="max-width:100%;max-height:72vh;height:auto;background:#fff;border:1px solid #cbd5e1;border-radius:4px;box-shadow:0 4px 14px rgba(15,23,42,0.1);" />
              </div>`;
          } else {
            URL.revokeObjectURL(url);
            $('doc-viewer').innerHTML = `<div class="empty-box" style="padding:24px;">No native preview is available for this ${directoryText(ext.toUpperCase())} file here. Use the Text or Image tab.</div>`;
          }
        })
        .catch(() => {
          if (state.selectedDoc?.doc_id !== targetDocId || state.viewerTab !== 'native') return;
          $('doc-viewer').innerHTML = `<div class="empty-box" style="padding:24px;">Unable to load native ${ext.toUpperCase()} file.</div>`;
        });
      return;
    }
    const cleanFname = cleanDisplayFilename(d.filename) || d.control_number || d.doc_id;
    const parentRef = getParentDocumentRef(d);
    const parentBarHtml = parentRef
      ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:7px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:#1e3a8a;">
          <span><strong>Attachment</strong> of Parent Document <code>${(parentRef.control_number || parentRef.doc_id).replace(/</g, '&lt;')}</code>${parentRef.subject ? ` — ${cleanDisplaySubject(parentRef).replace(/</g, '&lt;')}` : ''}</span>
          <button type="button" class="btn-secondary btn-sm email-att-chip" data-att-doc="${parentRef.doc_id}" style="padding:2px 9px;font-size:11px;border-color:#93c5fd;color:#1d4ed8;background:#fff;">Open Parent ↗</button>
        </div>`
      : '';
    const nativeCleanText = formatNativePreviewText(d, state.selectedDocText || '');
    const safeNativeText = nativeCleanText.replace(/</g, '&lt;');
    const hlBody = highlightKeywords(safeNativeText);
    const isEmail = ['eml', 'msg', 'mbox', 'pst'].includes(ext);
    const isAudio = ['mp3', 'wav', 'm4a', 'ogg', 'flac'].includes(ext);
    const isVideo = ['mp4', 'webm', 'mov'].includes(ext);
    const isDocx = ext === 'docx';
    const isShortMsg = ext === 'rsmf' || /slack|teams|sms|imessage|whatsapp/i.test(cleanFname || d.subject || '');
    if (isDocx && typeof mammoth !== 'undefined') {
      const nativeUrl = `/api/documents/${encodeURIComponent(d.doc_id)}/native`;
      $('doc-viewer').innerHTML = `<div class="empty-box" style="padding:20px;">Rendering rich native Word document (.docx)...</div>`;
      fetch(nativeUrl, { headers: { Authorization: `Bearer ${state.token}` } })
        .then((r) => r.arrayBuffer())
        .then((buf) => mammoth.convertToHtml({ arrayBuffer: buf }))
        .then((res) => {
          $('doc-viewer').innerHTML = `${parentBarHtml}<div style="max-width:820px;margin:12px auto;background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:28px 34px;box-shadow:0 4px 14px rgba(15,23,42,0.05);line-height:1.65;color:#1e293b;">${res.value || '<p class="muted">(Empty Word document)</p>'}</div>`;
        })
        .catch(() => {
          $('doc-viewer').innerHTML = `${parentBarHtml}<pre style="white-space:pre-wrap;padding:16px;">${safeNativeText}</pre>`;
        });
      return;
    }
    if (isShortMsg) {
      const lines = nativeCleanText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const bubbles = lines.map((line, i) => {
        const m = line.match(/^\[?([^\]]{2,28})\]?\s+([^:]{2,32}):\s*(.+)$/);
        const ts = m ? m[1] : `Msg #${i + 1}`;
        const sender = m ? m[2] : (d.custodian || 'Participant');
        const msg = m ? m[3] : line;
        const isRight = i % 2 === 1;
        return `<div style="display:flex;flex-direction:column;align-items:${isRight ? 'flex-end' : 'flex-start'};margin-bottom:10px;">
          <div style="font-size:10.5px;color:#64748b;margin-bottom:2px;"><strong>${sender.replace(/</g, '&lt;')}</strong> · ${ts.replace(/</g, '&lt;')}</div>
          <div style="max-width:74%;padding:8px 12px;border-radius:12px;background:${isRight ? '#eff6ff' : '#f1f5f9'};border:1px solid ${isRight ? '#bfdbfe' : '#e2e8f0'};color:#0f172a;font-size:12.5px;">${msg.replace(/</g, '&lt;')}</div>
        </div>`;
      }).join('');
      $('doc-viewer').innerHTML = `${parentBarHtml}<div style="max-width:760px;margin:12px auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px 20px;"><div style="font-size:12px;font-weight:600;color:#1e40af;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;">Short Message Timeline (RSMF / Chat) — ${cleanFname.replace(/</g, '&lt;')}</div>${bubbles || '<div class="muted">No messages found.</div>'}</div>`;
      return;
    }
    if (isAudio || isVideo) {
      const mediaUrl = `/api/documents/${encodeURIComponent(d.doc_id)}/native?token=${encodeURIComponent(state.token || '')}`;
      $('doc-viewer').innerHTML = `
        ${parentBarHtml}
        <div style="padding:20px;text-align:center;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin:12px;">
          <div style="font-size:13px;font-weight:600;color:#0f172a;margin-bottom:12px;">${cleanFname.replace(/</g, '&lt;')}</div>
          ${isVideo
            ? `<video controls style="max-width:100%;max-height:62vh;border-radius:8px;background:#000;" src="${mediaUrl}"></video>`
            : `<audio controls style="width:100%;max-width:540px;" src="${mediaUrl}"></audio>`}
        </div>`;
      return;
    }
    const emailAttachments = isEmail ? getTrueEmailAttachments(d) : [];
    const dispSubj = isEmail ? (cleanDisplaySubject(d) || '(No Subject)') : '';
    const hlSubj = isEmail ? highlightKeywords(dispSubj.replace(/</g, '&lt;')) : { html: '', count: 0 };
    const emailHeaderHtml = isEmail
      ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;margin-bottom:10px;font-size:12px;">
          <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:6px;">${hlSubj.html}</div>
          <div style="display:grid;grid-template-columns:repeat(2,minmax(160px,1fr));gap:4px 12px;color:#334155;">
            <div><span class="muted">From:</span> <strong>${(d.email_from || d.author || d.custodian || '—').replace(/</g, '&lt;')}</strong></div>
            <div><span class="muted">Date:</span> <strong>${(d.sent_date || d.ingested_at || '—').slice(0, 19)}</strong></div>
            <div><span class="muted">To:</span> <strong>${(d.email_to || '—').replace(/</g, '&lt;')}</strong></div>
            <div><span class="muted">Custodian:</span> <strong>${(d.custodian || '—').replace(/</g, '&lt;')}</strong></div>
          </div>
          ${emailAttachments.length ? `<div style="margin-top:8px;padding-top:7px;border-top:1px solid #e2e8f0;display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="muted" style="font-weight:600;">Attachments (${emailAttachments.length}):</span>${emailAttachments.map((a) => `<button type="button" class="btn-secondary btn-sm email-att-chip" data-att-doc="${a.doc_id}" title="Select ${a.control_number || a.doc_id} in database and open in Pop-Out viewer" style="padding:3px 9px;font-size:11.5px;display:inline-flex;align-items:center;gap:5px;border-color:#cbd5e1;background:#fff;color:#0f172a;"><span>${(cleanDisplayFilename(a.filename) || a.control_number || a.doc_id).replace(/</g, '&lt;')}</span><span style="color:#2563eb;font-weight:700;">↗</span></button>`).join('')}</div>` : ''}
        </div>`
      : '';
    const totalHits = hlBody.count + hlSubj.count;
    $('doc-viewer').innerHTML = `
      ${parentBarHtml}
      ${emailHeaderHtml}
      ${totalHits > 0 ? `<div style="margin-bottom:8px;"><span class="badge badge-ok" style="background:#fef08a;color:#854d0e;border:1px solid #facc15;">${totalHits} hit${totalHits === 1 ? '' : 's'} highlighted</span></div>` : ''}
      <div style="background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;">
        <div style="white-space:pre-wrap;font-size:13.5px;line-height:1.65;color:#1e293b;">${hlBody.html || '(No native text content extracted)'}</div>
      </div>`;
  }
}

async function loadFamilyTree(docId) {
  const el = $('family-tree-list');
  const selected = state.selectedDoc;
  const current = () => selected && selected === state.selectedDoc && String(selected.doc_id) === String(docId);
  try {
    const nodes = await api(`/api/documents/${docId}/family`);
    if (!current()) return;
    state.currentFamilyNodes = Array.isArray(nodes) ? nodes : [];
    if (state.selectedDoc && String(state.selectedDoc.doc_id) === String(docId) && state.viewerTab === 'native') {
      const ext = String(state.selectedDoc.file_ext || '').toLowerCase();
      if (['eml', 'msg', 'mbox', 'pst'].includes(ext) || state.selectedDoc.parent_doc_id) {
        renderDocumentPreview();
        if (popoutWin && !popoutWin.closed) renderPopoutWindow();
      }
    }
    if (!el) return;
    if (!nodes.length) {
      el.innerHTML = `<div class="muted" style="font-size:12px;">Standalone document (no family attachments).</div>`;
      return;
    }
    el.innerHTML = nodes
      .map(
        (n) => `
        <div class="family-node ${n.parent_doc_id ? 'child' : ''} ${n.doc_id === docId ? 'current' : ''}" data-fdoc="${n.doc_id}">
          <div style="font-weight:600;">${n.parent_doc_id ? 'Attachment' : 'Parent'} · ${n.control_number || n.doc_id}</div>
          <div style="font-size:11.5px;color:#374151;">${(cleanDisplaySubject(n) || cleanDisplayFilename(n.filename)).replace(/</g, '&lt;')}</div>
          <div class="muted" style="font-size:11px;">${n.magic_file_type} · ${n.byte_size.toLocaleString()} B</div>
        </div>`
      )
      .join('');
    el.querySelectorAll('.family-node').forEach((node) => {
      node.addEventListener('click', () => openAttachmentInDatabaseAndPopout(node.dataset.fdoc, false));
    });
  } catch {
    if (!current()) return;
    state.currentFamilyNodes = [];
    if (el) el.innerHTML = `<div class="muted" style="font-size:12px;">Could not load family tree.</div>`;
  }
}

async function fetchPreviewBlob(docId) {
  const res = await fetch('/api/documents/' + encodeURIComponent(docId) + '/image-preview', {
    headers: { Authorization: 'Bearer ' + state.token },
  });
  return res.ok ? res.blob() : null;
}

function replacePreviewImage(blob) {
  if (state.selectedDocImageUrl) URL.revokeObjectURL(state.selectedDocImageUrl);
  state.selectedDocImageUrl = blob ? URL.createObjectURL(blob) : '';
}

async function triggerRenderDocumentImage(docId) {
  const selected = state.selectedDoc;
  if (!selected || String(selected.doc_id) !== String(docId)) return;
  const banner = $('preview-action-banner');
  if (banner) {
    banner.classList.remove('hidden', 'err');
    banner.textContent = `Rendering 300 DPI TIFF production image for ${docId}...`;
  }
  try {
    const out = await api(`/api/documents/${encodeURIComponent(docId)}/render-image`, { method: 'POST' });
    const preview = await fetchPreviewBlob(docId);
    if (selected !== state.selectedDoc) return;
    replacePreviewImage(preview);
    state.selectedDocHasImage = true;
    state.viewerTab = 'image';
    document.querySelectorAll('.viewer-tab').forEach((t) => t.classList.toggle('active', t.dataset.vtab === 'image'));
    renderDocumentPreview();
    if (banner) {
      banner.textContent = `Prepared 300 DPI TIFF (${out.filename}, ${(out.tiff_bytes / 1024).toFixed(0)} KB) on backend for production.`;
    }
  } catch (err) {
    if (selected !== state.selectedDoc) return;
    if (banner) {
      banner.classList.remove('hidden');
      banner.classList.add('err');
      banner.textContent = `Image render failed: ${err.message}`;
    }
  }
}

// Clicking quickly through documents overlaps requests; only the last click may fill the viewer.
let _openDocSeq = 0;
let _workspaceSeq = 0;
async function openDocument(docId) {
  const seq = ++_openDocSeq;
  const matter = state.activeMatterCode;
  const save = $('save-coding-btn');
  save.disabled = true;
  let res, preview = null;
  try {
    res = await api('/api/documents/' + encodeURIComponent(docId));
    if (seq !== _openDocSeq) return;
    if (matter && res.document.matter_code !== matter) throw new Error('Document belongs to another matter.');
    if (res.has_rendered_image) preview = await fetchPreviewBlob(docId);
  } catch (err) {
    if (seq === _openDocSeq) tracerInAppAlert('Could not open document ' + docId + ': ' + (err.message || err));
    return;
  } finally {
    if (seq === _openDocSeq) save.disabled = _codingReadOnly;
  }
  if (seq !== _openDocSeq || matter !== state.activeMatterCode) return;
  // No awaits between selecting the record and populating its coding controls.
  const d = res.document;
  replacePreviewImage(preview);
  state.selectedDoc = d;
  renderProcessingNotice(d);
  state.selectedDocText = res.full_text;
  state.selectedDocHasImage = Boolean(res.has_rendered_image);
  $('preview-action-banner').classList.add('hidden');
  $('ov-doc').value = d.doc_id;

  $('coding-doc-id').textContent = d.control_number || d.doc_id;
  $('code-status').value = d.review_status || 'Unreviewed';
  $('code-resp').value = d.responsiveness || 'Pending';
  const privilege = $('code-priv');
  const tag = d.privilege_tag || 'None';
  privilege.querySelector('[data-original]')?.remove();
  if (![...privilege.options].some(option => option.value === tag)) {
    const original = new Option(tag, tag);
    original.dataset.original = 'true';
    privilege.add(original);
  }
  privilege.value = tag;
  $('coding-status-msg').classList.add('hidden');

  if (typeof syncReviewIssueTagsForMatter === 'function') syncReviewIssueTagsForMatter();
  const dbTags = String(d.issue_tags || '')
    .split(/[;,]/)
    .map((t) => t.trim())
    .filter(Boolean);
  const mergedTags = dbTags.length ? dbTags : (state.docTags[d.doc_id] || []);
  const savedTags = new Set(mergedTags);
  const existingBoxes = new Set(
    Array.from(document.querySelectorAll('#issue-tags-list input[type="checkbox"]')).map((cb) => cb.value)
  );
  mergedTags.forEach((tg) => {
    if (!existingBoxes.has(tg) && $('issue-tags-list')) {
      const lbl = document.createElement('label');
      lbl.className = 'tag-check';
      lbl.innerHTML = `<input type="checkbox" value="${tg.replace(/"/g, '&quot;')}" /> <span>${tg.replace(/</g, '&lt;')}</span>`;
      $('issue-tags-list').appendChild(lbl);
    }
  });
  document.querySelectorAll('#issue-tags-list input[type="checkbox"]').forEach((cb) => {
    cb.checked = savedTags.has(cb.value);
  });
  if (typeof updateReviewFolderSelectionBadges === 'function') updateReviewFolderSelectionBadges($('issue-tags-list'));

  if ((!state.activeProcessingFilter || processingTags(d).includes(state.activeProcessingFilter)) &&
      !state.docs.some(x => String(x.doc_id) === String(d.doc_id))) {
    state.docs = [d, ...(state.docs || [])];
  }
  // The grid pages through the rows in the order they are SHOWN (renderDocs sorts them), which is not
  // the order of state.docs. So: a row that is already on the visible page stays where it is, and only a
  // document opened from somewhere else (next/previous, family tree, search) moves the grid, using the
  // row's real position on screen.
  const rowSelector = `tr[data-id="${CSS.escape(String(d.doc_id))}"]`;
  const clickedRow = $('docs-tbody')?.querySelector(rowSelector);
  const alreadyOnScreen = Boolean(clickedRow) && clickedRow.style.display !== 'none';
  state.currentFamilyNodes = [];
  $('family-tree-list')?.replaceChildren();
  renderDocs();
  if (typeof applyGridPagination === 'function' && !_inlineColFiltersEnabled) {
    if (!alreadyOnScreen && typeof _gridPage !== 'undefined') {
      const shownRows = Array.from($('docs-tbody')?.querySelectorAll('tr[data-id]') || []);
      const shownIdx = shownRows.findIndex((tr) => tr.dataset.id === String(d.doc_id));
      if (shownIdx >= 0) _gridPage = Math.floor(shownIdx / (Number($('grid-page-size')?.value) || 50)) + 1;
    }
    applyGridPagination();
  }
  const activeTr = $('docs-tbody')?.querySelector(rowSelector);
  activeTr?.scrollIntoView({ block: 'nearest' });
  renderDocumentPreview();
  loadFamilyTree(d.doc_id);
  updateProdTagButtonState();
  if (popoutWin && !popoutWin.closed) renderPopoutWindow();
}

function renderBatches() {
  if ($('badge-batches')) $('badge-batches').textContent = state.batches.length;
  const listEl = $('ingest-jobs-list');
  const summaryEl = $('ingest-job-summary');
  if (!listEl) return;

  if (!state.batches.length) {
    state.selectedBatchId = null;
    listEl.innerHTML = `<div class="muted" style="padding:16px;font-size:12.5px;">No ingestion jobs in holding yet. Click <strong>+ New Ingestion Job</strong> above to launch one.</div>`;
    if (summaryEl) {
      summaryEl.innerHTML = `<div class="muted" style="font-size:13px;">No ingestion jobs available for this matter yet.</div>`;
    }
    renderExceptions();
    return;
  }

  if (!state.selectedBatchId || !state.batches.some((b) => b.batch_id === state.selectedBatchId)) {
    state.selectedBatchId = state.batches[0].batch_id;
  }

  listEl.innerHTML = state.batches
    .map((b) => {
      const isSelected = b.batch_id === state.selectedBatchId;
      const taskNum = shownJobId(b.ticket_id);
      const runBy = b.submitted_by || b.created_by || b.published_by || state.user?.email || 'staff';
      return `
        <div class="ingest-job-card ${isSelected ? 'active' : ''}" data-select-batch="${b.batch_id}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:13px;"><code>${b.batch_id}</code></strong>
            <span class="badge ${b.published_to_review ? 'badge-ok' : 'badge-warn'}" style="font-size:10.5px;">${b.published_to_review ? 'Published' : 'Holding'}</span>
          </div>
          <div class="muted" style="font-size:11.5px;margin-top:4px;">Task #${taskNum} · Prefix <code>${b.control_prefix || 'CUST01'}</code></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">Run by: <strong>${String(runBy).replace(/</g, '&lt;')}</strong></div>
          <div style="display:flex;gap:8px;margin-top:6px;font-size:11.5px;color:#334155;flex-wrap:wrap;">
            <span><strong>${b.documents_processed}</strong> proc</span>
            <span><strong>${b.documents_deduplicated}</strong> dup</span>
            <span style="color:${b.exceptions_quarantined > 0 ? '#dc2626' : '#64748b'};"><strong>${b.exceptions_quarantined}</strong> err</span>
          </div>
        </div>`;
    })
    .join('');

  listEl.querySelectorAll('.ingest-job-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedBatchId = card.dataset.selectBatch;
      renderBatches();
    });
  });

  const sel = state.batches.find((b) => b.batch_id === state.selectedBatchId);
  if (summaryEl && sel) {
    const taskNum = shownJobId(sel.ticket_id);
    summaryEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <h2 style="margin:0;font-size:16px;">Job <code>${sel.batch_id}</code></h2>
            <span class="badge ${sel.exceptions_quarantined > 0 ? 'badge-warn' : 'badge-ok'}">${sel.status}</span>
            <span class="badge ${sel.published_to_review ? 'badge-ok' : 'badge-warn'}">${sel.published_to_review ? 'Published to Review' : 'In Holding'}</span>
          </div>
          <div class="muted" style="font-size:12px;margin-top:4px;">
            Run by: <strong>${String(sel.submitted_by || sel.created_by || sel.published_by || state.user?.email || 'staff').replace(/</g, '&lt;')}</strong> · Task #${taskNum} · Prefix <code>${sel.control_prefix || 'CUST01'}</code> · ${sel.dedupe_scope || 'GLOBAL'} Dedupe · ${sel.denist_enabled ? 'De-NIST ON' : 'De-NIST OFF'} · <strong>${(sel.files_per_sec || 0).toFixed(1)} files/s</strong>
          </div>
        </div>
        <div>
          ${
            sel.published_to_review
              ? `<span class="muted" style="font-size:12px;">Published by ${sel.published_by || 'staff'}</span>`
              : `<button type="button" class="btn-discovery btn-sm btn-publish-batch" data-publish-batch="${sel.batch_id}">Publish Job to Review →</button>`
          }
        </div>
      </div>
      <div class="ingest-kpi-grid">
        <div class="ingest-kpi-box"><div class="ingest-kpi-val">${(sel.total_items || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">Total Items</div></div>
        <div class="ingest-kpi-box"><div class="ingest-kpi-val" style="color:#059669;">${(sel.documents_processed || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">Processed</div></div>
        <div class="ingest-kpi-box"><div class="ingest-kpi-val">${(sel.documents_deduplicated || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">Deduplicated</div></div>
        <div class="ingest-kpi-box"><div class="ingest-kpi-val">${(sel.documents_denisted || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">De-NISTed</div></div>
        <div class="ingest-kpi-box"><div class="ingest-kpi-val">${(sel.ocr_queued || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">OCR Queued</div></div>
        <div class="ingest-kpi-box"><div class="ingest-kpi-val" style="color:${sel.exceptions_quarantined > 0 ? '#dc2626' : '#0f172a'};">${(sel.exceptions_quarantined || 0).toLocaleString()}</div><div class="ingest-kpi-lbl">Exceptions</div></div>
      </div>`;

    summaryEl.querySelectorAll('.btn-publish-batch').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const batchId = btn.dataset.publishBatch;
        const banner = $('publish-status-banner');
        btn.disabled = true;
        btn.textContent = 'Publishing...';
        try {
          const res = await api(`/api/batches/${encodeURIComponent(batchId)}/publish`, { method: 'POST' });
          if (banner) {
            const count = res.docs_published ?? res.documents_published ?? 0;
            banner.classList.remove('hidden', 'err');
            banner.textContent = `Job ${res.batch_id} published to Review (${count} doc${count === 1 ? '' : 's'} promoted from Holding into Document Review by ${res.published_by}).`;
          }
          await refreshAll();
        } catch (err) {
          if (banner) {
            banner.classList.remove('hidden');
            banner.classList.add('err');
            banner.textContent = `Publish failed: ${err.message}`;
          }
          btn.disabled = false;
          btn.textContent = 'Publish Job to Review →';
        }
      });
    });
  }

  renderExceptions();
}

function renderOverlays() {
  if ($('badge-overlays')) $('badge-overlays').textContent = state.overlays.length;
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
            <div class="muted" style="font-size:12.5px;">${directoryText(o.description)} — by ${directoryText(o.operator_email)}</div>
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
      const remTicket = await tracerInAppPrompt('Enter open Remediation Ticket ID from Tracer Desk:', '');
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
  const tbody = $('exceptions-tbody');
  if (!tbody) return;
  const q = ($('ingest-exc-filter')?.value || '').trim().toLowerCase();
  const filtered = (state.exceptions || []).filter((x) => {
    if (state.selectedBatchId && x.batch_id !== state.selectedBatchId) return false;
    if (q) {
      const hay = `${x.exception_id} ${x.error_code} ${x.source_name} ${x.detail}`.toLowerCase().replaceAll('_', ' ');
      if (!hay.includes(q.replaceAll('_', ' '))) return false;
    }
    return true;
  });
  if ($('badge-exceptions')) $('badge-exceptions').textContent = filtered.length;
  if ($('exc-scope-label')) {
    $('exc-scope-label').textContent = state.selectedBatchId ? `Showing errors for ${state.selectedBatchId}` : '';
  }
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted">No quarantined exceptions for this job.</td></tr>`;
    return;
  }
  tbody.innerHTML = filtered
    .map(
      (x) => `
      <tr>
        <td><strong>${x.exception_id}</strong></td>
        <td><button type="button" class="badge badge-err btn-err-info" data-code="${String(x.error_code || '').replace(/"/g, '&quot;')}" data-file="${String(x.source_name || '').replace(/"/g, '&quot;')}" data-detail="${String(x.detail || '').replace(/"/g, '&quot;')}" style="border:none;cursor:pointer;text-decoration:underline;" title="Click for error code explanation &amp; remediation">${x.error_code === 'PASSWORD_PROTECTED' ? 'Password Protected' : directoryText(x.error_code)}</button></td>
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
      const pw = await tracerInAppPrompt('Enter archive password (leave blank to retry without password):', '');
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
  div.innerHTML = `<span style="color:#64748b;">[${ts}]</span> <span class="log-stage">[${directoryText(ev.stage || 'INFO')}]</span> <span class="${lvlCls}">${ev.file ? `(${directoryText(ev.file)}) ` : ''}${directoryText(ev.message)}</span>`;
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

// ---- Early Case Assessment: see it, shrink it, send it ----
const ecaFmtNum = (n) => Number(n || 0).toLocaleString();
function ecaFmtBytes(b) {
  const n = Number(b || 0);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
const ecaMoney = (n) => `$${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

function ecaFilterState() {
  if (!state.ecaFilter || state.ecaFilterMatter !== state.activeMatterCode) {
    state.ecaFilter = { batchId: '', custodians: [], fileTypes: [], dateFrom: '', dateTo: '' };
    state.ecaFilterMatter = state.activeMatterCode;
  }
  return state.ecaFilter;
}

function ecaQuery() {
  const f = ecaFilterState();
  const p = new URLSearchParams();
  if (state.activeMatterCode) p.set('matter_code', state.activeMatterCode);
  if (f.batchId) p.set('batch_id', f.batchId);
  f.custodians.forEach((c) => p.append('custodian', c));
  f.fileTypes.forEach((t) => p.append('file_type', t));
  if (f.dateFrom) p.set('date_from', f.dateFrom);
  if (f.dateTo) p.set('date_to', f.dateTo);
  return p;
}

function ecaRate() {
  const v = parseFloat($('eca-rate')?.value);
  return Number.isFinite(v) && v >= 0 ? v : 0;
}

async function loadEca() {
  const errEl = $('eca-error');
  try {
    const data = await api(`/api/eca?${ecaQuery().toString()}`);
    errEl?.classList.add('hidden');
    state.ecaData = data;
    renderEca(data);
  } catch (err) {
    if (errEl) {
      errEl.textContent = `Couldn't load the assessment: ${err.message || err}`;
      errEl.classList.remove('hidden');
    }
  }
}

function renderEca(data) {
  const f = ecaFilterState();
  const bk = data.basket || {};
  const jobs = data.jobs || [];
  const funnel = data.funnel || [];
  const filtersOn = Boolean(f.custodians.length || f.fileTypes.length || f.dateFrom || f.dateTo);

  // 1 · What do we have?
  const sel = $('eca-job-select');
  if (sel) {
    if (f.batchId && !jobs.some((j) => j.batch_id === f.batchId)) f.batchId = '';
    sel.innerHTML =
      `<option value="">Everything in this matter</option>` +
      jobs
        .map((j) => `<option value="${directoryText(j.batch_id)}"${j.batch_id === f.batchId ? ' selected' : ''}>${directoryText(j.batch_id)} · ${ecaFmtNum(j.documents)} documents · ${j.published_to_review ? 'sent to Review' : 'waiting'}</option>`)
        .join('');
  }
  const waiting = data.held_documents || 0;
  const people = (data.custodian_facets || []).length;
  const range = data.date_min && data.date_max ? ` sent between <strong>${directoryText(data.date_min)}</strong> and <strong>${directoryText(data.date_max)}</strong>` : '';
  const removed = [];
  if (data.duplicates_removed) removed.push(`${ecaFmtNum(data.duplicates_removed)} duplicates`);
  if (data.system_files_removed) removed.push(`${ecaFmtNum(data.system_files_removed)} system files`);
  const notes = [];
  if (removed.length) notes.push(`${removed.join(' and ')} were already removed.`);
  if (data.in_review_documents) notes.push(`${ecaFmtNum(data.in_review_documents)} are already in Review.`);
  if (data.total_exceptions) notes.push(`${ecaFmtNum(data.total_exceptions)} files couldn't be opened.`);
  $('eca-summary-line').innerHTML = waiting
    ? `<strong>${ecaFmtNum(waiting)}</strong> documents (<strong>${ecaFmtBytes(funnel.find((s) => s.key === 'waiting')?.bytes)}</strong>) from <strong>${people}</strong> ${people === 1 ? 'person' : 'people'}${range} are waiting for your decision. ${notes.join(' ')}`
    : `Nothing is waiting here. ${notes.join(' ') || 'Ingest data to get started.'}`;

  const pickList = (elId, facets, selected, kind) => {
    const max = Math.max(1, ...facets.map((x) => x.documents));
    $(elId).innerHTML = facets.length
      ? facets
          .map((x) => `<button type="button" class="eca-pick" data-kind="${kind}" data-name="${directoryText(x.name)}" aria-pressed="${selected.includes(x.name)}">
            <span class="eca-pick-meta"><span class="eca-pick-name">${directoryText(x.name || '(blank)')}</span><strong>${ecaFmtNum(x.documents)}</strong></span>
            <span class="bar-track"><span class="bar-fill" style="display:block;width:${Math.max(2, Math.round((x.documents / max) * 100))}%"></span></span></button>`)
          .join('')
      : `<div class="muted">Nothing waiting.</div>`;
  };
  pickList('eca-custodian-bars', data.custodian_facets || [], f.custodians, 'custodian');
  pickList('eca-type-bars', data.type_facets || [], f.fileTypes, 'type');

  const months = data.by_month || [];
  const mmax = Math.max(1, ...months.map((m) => m.waiting));
  $('eca-month-chart').innerHTML = months.length
    ? months
        .map((m) => `<div class="eca-month" title="${directoryText(m.month)}: ${m.selected} selected of ${m.waiting} waiting"><div class="eca-month-bar" style="height:${Math.max(2, Math.round((m.waiting / mmax) * 100))}%"><div class="eca-month-sel" style="height:${m.waiting ? Math.round((m.selected / m.waiting) * 100) : 0}%"></div></div></div>`)
        .join('')
    : `<div class="muted" style="align-self:center;">No dates yet.</div>`;
  $('eca-month-axis').innerHTML = months.length ? `<span>${directoryText(months[0].month)}</span><span>${directoryText(months[months.length - 1].month)}</span>` : '';

  // 2 · How much does it shrink?
  if ($('eca-date-from') && document.activeElement !== $('eca-date-from')) $('eca-date-from').value = f.dateFrom;
  if ($('eca-date-to') && document.activeElement !== $('eca-date-to')) $('eca-date-to').value = f.dateTo;
  $('eca-date-note').textContent = data.undated_waiting ? `${ecaFmtNum(data.undated_waiting)} documents have no readable date and always stay in.` : '';
  $('eca-clear-filters').classList.toggle('hidden', !filtersOn);
  const top = Math.max(1, funnel[0]?.documents || 1);
  $('eca-funnel').innerHTML = funnel
    .map((s, i) => {
      const prev = i > 0 ? funnel[i - 1] : null;
      const drop = prev ? prev.documents - s.documents : 0;
      const last = i === funnel.length - 1;
      const off = i > 1 && !s.active;
      return `<div class="eca-fstep${off ? ' is-off' : ''}${last ? ' is-last' : ''}">
        <div class="eca-flabel">${directoryText(s.label)}${off ? ' <span class="muted">(no choice made)</span>' : ''}</div>
        <div class="eca-ftrack"><div class="eca-ffill" style="width:${Math.round((s.documents / top) * 100)}%"></div></div>
        <div class="eca-fnum"><strong>${ecaFmtNum(s.documents)}</strong><small>${ecaFmtBytes(s.bytes)}</small></div>
        ${drop > 0 ? `<div class="eca-fdrop">${ecaFmtNum(drop)} fewer</div>` : ''}
      </div>`;
    })
    .join('');

  // 3 · What will go to Review?
  $('eca-basket-count').textContent = ecaFmtNum(bk.documents);
  $('eca-basket-sub').textContent = bk.documents ? `documents · ${ecaFmtBytes(bk.bytes)}` : 'documents. Nothing matches your choices.';
  const rateKey = `tracer_eca_rate_${state.activeMatterCode || 'all'}`;
  if ($('eca-rate') && !$('eca-rate').dataset.loaded) {
    const saved = localStorage.getItem(rateKey);
    if (saved) $('eca-rate').value = saved;
    $('eca-rate').dataset.loaded = '1';
  }
  updateEcaCost();
  const send = $('eca-send-btn');
  send.disabled = !bk.documents || !state.activeMatterCode;
  send.textContent = bk.documents ? `Send ${ecaFmtNum(bk.documents)} to Review →` : 'Send to Review →';
  send.title = state.activeMatterCode ? '' : 'Open a matter first.';

  // 4 · What needs a look first?
  const todo = [
    [bk.possibly_privileged, 'Possibly privileged', 'A lawyer should look at these before they go to Review.'],
    [bk.undated, 'With no readable date', 'They stay in even when you set a date range.'],
    [bk.ocr_pending, 'Still being read', 'Their text is not searchable yet (scanned or image files).'],
    [data.total_exceptions, 'Files that couldn’t be opened', 'Fix or retry them on the Ingest screen.'],
  ].filter((t) => t[0] > 0);
  $('eca-todo-list').innerHTML = todo.length
    ? todo.map((t) => `<li><span class="eca-todo-n warn">${ecaFmtNum(t[0])}</span><span><strong>${directoryText(t[1])}</strong></span><span class="eca-todo-why">${directoryText(t[2])}</span></li>`).join('')
    : `<li><span class="eca-todo-n">✓</span><span>Nothing needs attention.</span></li>`;

  // Already sent
  const promos = data.promotions || [];
  $('eca-promotions').innerHTML = promos.length
    ? promos
        .map((p) => `<div class="eca-promo"><strong>${ecaFmtNum(p.documents)} documents</strong><span>${ecaFmtBytes(p.bytes)}</span><span class="muted">${directoryText(new Date(p.promoted_at).toLocaleString())} · ${directoryText(p.promoted_by)}${p.batch_id ? ` · ${directoryText(p.batch_id)}` : ''}</span></div>`)
        .join('')
    : `<div class="muted">Nothing has been sent from here yet.</div>`;
}

function updateEcaCost() {
  const data = state.ecaData;
  if (!data) return;
  const rate = ecaRate();
  const docs = data.basket?.documents || 0;
  const everything = data.funnel?.find((s) => s.key === 'readable')?.documents || 0;
  $('eca-cost-line').textContent = `${ecaMoney(docs * rate)} estimated`;
  const saved = Math.max(0, everything - docs) * rate;
  $('eca-saving-line').textContent = everything > docs ? `${ecaMoney(saved)} less than reviewing all ${ecaFmtNum(everything)} documents.` : '';
}

async function ecaSendToReview() {
  const data = state.ecaData;
  const bk = data?.basket;
  const f = ecaFilterState();
  if (!bk?.documents || !state.activeMatterCode) return;
  const extra = bk.possibly_privileged ? `\n\n${ecaFmtNum(bk.possibly_privileged)} of them are marked possibly privileged.` : '';
  if (!window.confirm(`Send ${ecaFmtNum(bk.documents)} documents (${ecaFmtBytes(bk.bytes)}) to Review?${extra}\n\nThey will appear in Document Review. This is recorded in the log.`)) return;
  const btn = $('eca-send-btn');
  btn.disabled = true;
  $('eca-send-status').textContent = 'Sending…';
  try {
    const res = await api('/api/eca/promote', {
      method: 'POST',
      body: JSON.stringify({
        matter_code: state.activeMatterCode,
        batch_id: f.batchId || null,
        custodians: f.custodians,
        file_types: f.fileTypes,
        date_from: f.dateFrom || null,
        date_to: f.dateTo || null,
      }),
    });
    $('eca-send-status').textContent = `Sent ${ecaFmtNum(res.documents)} documents to Review (${res.promotion_id}).`;
    await loadEca();
    if (typeof refreshAll === 'function') refreshAll();
  } catch (err) {
    $('eca-send-status').textContent = `Couldn't send: ${err.message || err}`;
    btn.disabled = false;
  }
}

function hydratePersistedProductionMetadata(docs) {
  if (!Array.isArray(docs) || !docs.length) return;
  let sets = [];
  try { sets = JSON.parse(localStorage.getItem('tracer_prod_sets') || '[]'); } catch {}
  const matterSets = sets.filter((s) => !s.matter_code || String(s.matter_code) === String(state.activeMatterCode));
  if (!matterSets.length) return;
  const batesMap = new Map();
  matterSets.forEach((ps) => {
    if (ps.bates_by_doc && typeof ps.bates_by_doc === 'object') {
      Object.entries(ps.bates_by_doc).forEach(([did, bates]) => {
        if (!batesMap.has(did)) batesMap.set(did, { bates, set: ps.name, stamp: ps.stamp });
      });
    }
  });
  docs.forEach((d) => {
    const hit = batesMap.get(d.doc_id);
    if (hit) {
      d.beg_bates = d.beg_bates || hit.bates;
      d.end_bates = d.end_bates || hit.bates;
      d.bates_number = d.bates_number || hit.bates;
      d.production_set = d.production_set || hit.set;
      d.confidentiality = d.confidentiality || hit.stamp;
    }
  });
}

// Many actions reload the list (search box, folders, filters, saved searches, opening a matter).
// Requests can overlap and finish out of order, so only the newest one may update the grid;
// otherwise a slow whole-matter load could replace the results of the search typed after it.
let _docsLoadSeq = 0;
let _allDocsLoadSeq = 0;
async function loadDocuments() {
  const seq = ++_docsLoadSeq;
  const params = new URLSearchParams();
  // Apply both constraints before the server's result limit.
  const textQuery = ($('left-search-q')?.value || '').trim();
  const q = textQuery || (state.activeProcessingFilter ? 'processing:' + state.activeProcessingFilter : '');
  if (q) params.set('q', q);
  if (textQuery && state.activeProcessingFilter) params.set('processing_tag', state.activeProcessingFilter);
  if (state.activeMatterCode) params.set('matter_code', state.activeMatterCode);
  if (state.activeCustodian) params.set('custodian', state.activeCustodian);
  if (state.activeFileExt) params.set('file_ext', state.activeFileExt);
  if (state.activeReviewStatus) params.set('review_status', state.activeReviewStatus);
  if (state.activePrivilege) params.set('privilege_tag', state.activePrivilege);
  params.set('published_only', 'true');
  params.set('limit', '10000');
  let fetched = await api(`/api/documents?${params.toString()}`);
  if (seq !== _docsLoadSeq) return;
  hydratePersistedProductionMetadata(fetched);
  const isUnfilteredServerFetch = !q && !state.activeCustodian && !state.activeFileExt && !state.activeReviewStatus && !state.activePrivilege;
  if (isUnfilteredServerFetch) {
    _allDocsLoadSeq++;
    state.allDocs = [...fetched];
  } else if (!state.allDocs || !state.allDocs.length || (state.activeMatterCode && state.allDocs[0]?.matter_code !== state.activeMatterCode)) {
    const baseParams = new URLSearchParams({ published_only: 'true', limit: '10000' });
    if (state.activeMatterCode) baseParams.set('matter_code', state.activeMatterCode);
    const allSeq = ++_allDocsLoadSeq;
    const forMatter = state.activeMatterCode;
    api(`/api/documents?${baseParams.toString()}`).then((all) => {
      if (allSeq !== _allDocsLoadSeq || forMatter !== state.activeMatterCode) return;
      hydratePersistedProductionMetadata(all);
      state.allDocs = all;
      if (!$('left-pane-saved')?.classList.contains('hidden')) renderSavedSearches();
    }).catch(() => {});
  }
  const af = state.advFilters || {};
  if (af.author) {
    const t = af.author.toLowerCase();
    fetched = fetched.filter((d) => (d.author || '').toLowerCase().includes(t));
  }
  if (af.batesSubj) {
    const t = af.batesSubj.toLowerCase();
    fetched = fetched.filter(
      (d) =>
        (d.control_number || '').toLowerCase().includes(t) ||
        (d.doc_id || '').toLowerCase().includes(t) ||
        (d.subject || '').toLowerCase().includes(t) ||
        (d.filename || '').toLowerCase().includes(t)
    );
  }
  if (af.resp) {
    fetched = fetched.filter((d) => (d.responsiveness || '') === af.resp);
  }
  if (af.minBytes !== '' && !Number.isNaN(Number(af.minBytes))) {
    fetched = fetched.filter((d) => (Number(d.byte_size) || 0) >= Number(af.minBytes));
  }
  if (af.maxBytes !== '' && !Number.isNaN(Number(af.maxBytes))) {
    fetched = fetched.filter((d) => (Number(d.byte_size) || 0) <= Number(af.maxBytes));
  }
  if (af.exclude) {
    const exTerms = af.exclude.toLowerCase().split(/\s+/).filter(Boolean);
    fetched = fetched.filter((d) => {
      const hay = `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''}`.toLowerCase();
      return !exTerms.some((term) => hay.includes(term));
    });
  }
  if (state.activeProdFilter) {
    const pSet = state.prodTaggedIds || new Set();
    fetched = fetched.filter((d) =>
      state.activeProdFilter === 'Tagged for Production' ? pSet.has(d.doc_id) : !pSet.has(d.doc_id)
    );
  }
  if (state.activeProcessingFilter) {
    fetched = fetched.filter(d => processingTags(d).includes(state.activeProcessingFilter));
  }
  if (state.activeOcrFilter) {
    fetched = fetched.filter((d) => (d.ocr_status || 'NOT_REQUIRED') === state.activeOcrFilter);
  }
  if (state.activeDateFilter) {
    fetched = fetched.filter((d) => matchDateCriterion(d.sent_date, state.activeDateFilter));
  }
  if (state.activeSavedTagFilter) {
    fetched = fetched.filter((d) => matchTagCriterion(d, state.activeSavedTagFilter));
  }
  if (state.advSearchTree) {
    const allPublished = fetched;
    let matched = allPublished.filter((d) => evalAdvGroup(state.advSearchTree, d));
    if (state.advIncludeFamily) {
      const famIds = new Set(matched.map((d) => d.family_id).filter(Boolean));
      matched = allPublished.filter((d) => famIds.has(d.family_id));
    }
    fetched = matched;
  }
  state.docs = fetched;
  renderDocs();
  renderSmartFilters();
  renderSavedSearches();
}

function buildMattersList() {
  return state.matters || [];
}

function formatBytesSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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

async function toggleArchiveMatter(matterId, currentlyArchived) {
  await api(`/api/matters/${matterId}`, {
    method: 'PATCH',
    body: JSON.stringify({ archived: !currentlyArchived }),
  });
  await refreshAll();
}

function directoryText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function renderMattersDirectory() {
  if (typeof renderAdminLoginAuditLog === 'function') renderAdminLoginAuditLog();
  const filterText = ($('matters-filter')?.value || '').trim().toLowerCase();
  const allMatters = buildMattersList();
  const activeList = allMatters.filter((m) => !m.archived);
  const archivedList = allMatters.filter((m) => m.archived);

  if ($('count-active-matters')) $('count-active-matters').textContent = activeList.length;
  if ($('count-archived-matters')) $('count-archived-matters').textContent = archivedList.length;

  document.querySelectorAll('.matters-tab').forEach((tab) => {
    const on = tab.dataset.view === state.mattersViewMode;
    tab.classList.toggle('is-active', on);
    tab.setAttribute('aria-selected', String(on));
  });

  const baseList = state.mattersViewMode === 'archived' ? archivedList : activeList;
  const filtered = filterText
    ? baseList.filter(
        (m) =>
          String(m.matter_id).includes(filterText) ||
          String(m.matter_code || '').toLowerCase().includes(filterText) ||
          m.name.toLowerCase().includes(filterText) ||
          m.client.toLowerCase().includes(filterText) ||
          (m.matter_type || '').toLowerCase().includes(filterText)
      )
    : baseList;

  const mult = state.mattersSortDir === 'asc' ? 1 : -1;
  const matters = [...filtered].sort((a, b) => {
    const k = state.mattersSortKey;
    if (k === 'matter_id') return (Number(a.matter_id) - Number(b.matter_id)) * mult;
    if (k === 'docs') return ((a.doc_count || 0) - (b.doc_count || 0)) * mult;
    if (k === 'size_gb') return ((a.total_bytes || 0) - (b.total_bytes || 0)) * mult;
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
  const detailPane = $('matter-detail-pane');
  const clearBtn = $('matters-filter-clear');
  if (clearBtn) clearBtn.hidden = !filterText;
  if (!matters.length) {
    const emptyMsg = filterText
      ? 'No matters match your search.'
      : state.mattersViewMode === 'archived' ? 'No archived matters.' : 'No active matters.';
    list.innerHTML = '<li class="list-empty"></li>';
    list.firstElementChild.textContent = emptyMsg;
    state.selectedMatterCode = null;
    if (detailPane) {
      detailPane.classList.remove('mobile-expanded');
      detailPane.innerHTML = `<div class="detail-empty"><h2 class="detail-empty-title"></h2><p class="detail-empty-desc"></p></div>`;
      detailPane.querySelector('h2').textContent = filterText
        ? 'No matching matters'
        : state.mattersViewMode === 'archived' ? 'No archived matters' : 'No matter selected';
      detailPane.querySelector('p').textContent = filterText
        ? 'Clear or adjust the search filter to view matching matters.'
        : state.mattersViewMode === 'archived'
        ? 'Archived matters will appear here when moved out of the active directory.'
        : 'Choose New matter to set up your first vault.';
    }
    return;
  }

  if (!state.selectedMatterCode || !matters.some((m) => m.matter_code === state.selectedMatterCode)) {
    state.selectedMatterCode = matters[0].matter_code;
  }

  list.innerHTML = matters
    .map((m) => {
      const isSelected = m.matter_code === state.selectedMatterCode;
      const isArchived = Boolean(m.archived);
      const totalDocs = m.doc_count || 0;
      return `
        <li class="matter-item" role="option" aria-selected="${isSelected}">
          <button type="button" class="matter-item-btn${isSelected ? ' is-selected' : ''}" data-select-matter="${directoryText(m.matter_code)}" aria-controls="matter-detail-pane">
            <div class="matter-item-top">
              <span class="matter-item-id">${directoryText(m.matter_code)}</span>
              <span class="matter-item-status${isArchived ? ' is-archived' : ''}"><span class="status-dot${isArchived ? ' is-archived' : ''}" aria-hidden="true"></span><span>${directoryText(isArchived ? 'Archived' : m.status)}</span></span>
            </div>
            <div class="matter-item-title">${directoryText(m.name)}</div>
            <div class="matter-item-bottom"><span class="matter-item-sub">${directoryText(m.client || '-')}</span><span class="matter-item-docs">${totalDocs.toLocaleString()} docs</span></div>
          </button>
        </li>`;
    })
    .join('');

  list.querySelectorAll('.matter-item-btn').forEach((item) => {
    item.addEventListener('click', () => {
      state.selectedMatterCode = item.dataset.selectMatter;
      renderMattersDirectory();
      list.querySelector('.is-selected')?.focus({ preventScroll: true });
      if (detailPane && matchMedia('(max-width: 760px), (hover: none) and (pointer: coarse)').matches) {
        detailPane.classList.add('mobile-expanded');
        detailPane.querySelector('h2')?.focus({ preventScroll: true });
        detailPane.scrollIntoView({ block: 'start' });
      }
    });
  });

  const m = matters.find((x) => x.matter_code === state.selectedMatterCode) || matters[0];
  if (detailPane && m) {
    const isArchived = Boolean(m.archived);
    const totalDocs = m.doc_count || 0;
    const sizeStr = formatBytesSize(m.total_bytes);
    const ageSuffix = formatAgeSuffix(m.created_at);
    const row = (la, va, lb, vb) => `
      <tr>
        <td><div class="detail-field"><span class="detail-label">${la}</span><span class="detail-value">${va}</span></div></td>
        <td>${lb ? `<div class="detail-field"><span class="detail-label">${lb}</span><span class="detail-value">${vb}</span></div>` : ''}</td>
      </tr>`;
    const ecaOn = isMatterEcaEnabled(m.matter_code);

    detailPane.innerHTML = `
      <button type="button" class="bp-btn directory-back-to-list mobile-only-btn">&larr; Matter list</button>
      <div class="entity-header">
        <div class="entity-header-main">
          <div class="entity-eyebrow"><span class="status-dot${isArchived ? ' is-archived' : ''}" aria-hidden="true"></span><span>${directoryText(m.matter_code)} &middot; ${directoryText(isArchived ? 'Archived' : m.status)}</span></div>
          <h2 class="entity-title" tabindex="-1">${directoryText(m.name)}</h2>
          <p class="entity-subtitle">${directoryText(m.client || '-')} &middot; ${directoryText(m.matter_type || 'Litigation')} &middot; Created ${directoryText(m.created_at)} ${directoryText(ageSuffix)}</p>
        </div>
        <div class="entity-header-actions">
          <button type="button" class="bp-btn bp-btn-minimal btn-archive-toggle" data-archive-id="${directoryText(m.matter_id)}" data-archived="${isArchived}">${isArchived ? 'Restore matter' : 'Archive matter'}</button>
        </div>
      </div>
      <div class="action-row">
        <button type="button" class="bp-btn bp-btn-primary" data-module="search">Document Review &rarr;</button>
        <div class="bp-btn-group" role="group" aria-label="Matter modules">
          <button type="button" class="bp-btn" data-module="ingest">Ingest Holding</button>
          ${ecaOn ? '<button type="button" class="bp-btn" data-module="eca">ECA Analytics</button>' : ''}
          <button type="button" class="bp-btn" data-module="productions">Productions</button>
          <button type="button" class="bp-btn" data-module="members">Matter Admin</button>
        </div>
      </div>
      <div class="detail-body">
        <section class="bp-section-card evidence-card" aria-label="Evidence summary">
          <div class="bp-section-card-header">Evidence summary</div>
          <div class="evidence-grid">
            <div class="evidence-cell"><div class="evidence-label">Total Documents</div><div class="evidence-value">${totalDocs.toLocaleString()}</div></div>
            <div class="evidence-cell"><div class="evidence-label">Emails (.eml/.msg)</div><div class="evidence-value">${(m.email_count || 0).toLocaleString()}</div></div>
            <div class="evidence-cell"><div class="evidence-label">Text &amp; Office Docs</div><div class="evidence-value">${(m.text_count || 0).toLocaleString()}</div></div>
            <div class="evidence-cell"><div class="evidence-label">Image Files</div><div class="evidence-value">${(m.image_count || 0).toLocaleString()}</div></div>
            <div class="evidence-cell"><div class="evidence-label">Native Vault Size</div><div class="evidence-value">${directoryText(sizeStr)}</div></div>
          </div>
        </section>
        <section class="bp-section-card" aria-label="Matter details">
          <div class="bp-section-card-header">Matter details</div>
          <table class="details-table"><tbody>
            ${row('Matter ID', directoryText(m.matter_id), 'Matter Type', directoryText(m.matter_type || '-'))}
            ${row('Lead Counsel', directoryText(m.lead_counsel || '-'), 'Custodians', directoryText(m.custodian_count || 0))}
            ${row('Bates Prefix', directoryText(m.bates_prefix || 'CUST01'), 'Dedupe Scope', directoryText(m.dedupe_scope || 'GLOBAL'))}
            ${row('OCR Policy', directoryText(m.ocr_mode || 'Auto-OCR'), 'Retention', directoryText(m.retention_policy || 'Active Until Manual Archive'))}
            ${row('ECA Add-on', ecaOn ? 'Enabled' : 'Disabled', '', '')}
          </tbody></table>
        </section>
      </div>`;

    detailPane.querySelector('.directory-back-to-list').addEventListener('click', () => {
      detailPane.classList.remove('mobile-expanded');
      list.querySelector('.is-selected')?.focus();
    });
    detailPane.querySelectorAll('[data-module]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openMatterWorkspace(m.matter_code, m.name, m.bates_prefix || 'TRC', btn.dataset.module);
      });
    });
    detailPane.querySelector('.btn-archive-toggle')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const wasArchived = btn.dataset.archived === 'true';
      await toggleArchiveMatter(btn.dataset.archiveId, wasArchived);
      showMattersToast(`${wasArchived ? 'Restored' : 'Archived'} matter ${m.matter_code}`, () =>
        toggleArchiveMatter(btn.dataset.archiveId, !wasArchived)
      );
    });
  }
}

let mattersToastTimer = null;
function showMattersToast(message, onUndo) {
  const toast = $('matters-toast');
  if (!toast) return;
  $('matters-toast-msg').textContent = message;
  const undo = $('matters-toast-undo');
  undo.hidden = !onUndo;
  undo.onclick = onUndo ? () => { hideMattersToast(); onUndo(); } : null;
  toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add('is-visible'));
  clearTimeout(mattersToastTimer);
  mattersToastTimer = setTimeout(hideMattersToast, 5000);
}
function hideMattersToast() {
  const toast = $('matters-toast');
  if (!toast) return;
  toast.classList.remove('is-visible');
  setTimeout(() => { toast.hidden = true; }, 160);
}

// ===== PER-MATTER SETTINGS (stored on the server, shared by everyone on the matter) =====
function msCache() {
  if (!state._matterSettings) state._matterSettings = { code: '', values: {} };
  return state._matterSettings;
}

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

// Settings that used to live only in this browser, uploaded once to a matter that has none yet.
function legacyMatterSettings(code) {
  const read = (key) => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? undefined : JSON.parse(raw);
    } catch {
      return undefined;
    }
  };
  const out = {};
  for (const key of ['tags', 'tag_folders', 'exclusions', 'rq_folders', 'rq_folder_map', 'rq_hidden']) {
    const v = read(`tracer_madmin_${code}_${key}`);
    if (v !== undefined && v !== null) out[key] = v;
  }
  const rules = read(`tracer_tag_rules_${code}`);
  if (Array.isArray(rules) && rules.length) out.tag_rules = rules;
  const hl = read(`tracer_highlights_${code}`);
  if (hl && typeof hl === 'object') out.highlights = hl;
  const modules = {};
  const eca = read('tracer_matter_eca_map');
  if (eca && Object.prototype.hasOwnProperty.call(eca, code)) modules.eca = Boolean(eca[code]);
  const plugins = read('tracer_matter_plugins_map');
  if (plugins && Object.prototype.hasOwnProperty.call(plugins, code)) modules.plugins = Boolean(plugins[code]);
  for (const mod of ['hold', 'timeline']) {
    const enabled = localStorage.getItem(`tracer_${mod}_enabled_${code}`);
    const users = read(`tracer_${mod}_users_${code}`);
    if (enabled !== null || (users && Object.keys(users).length)) {
      modules[mod] = { enabled: enabled !== 'false', users: users && typeof users === 'object' ? users : {} };
    }
  }
  if (Object.keys(modules).length) out.modules = modules;
  return out;
}

async function loadMatterSettings(code) {
  const cache = msCache();
  cache.code = String(code || '');
  cache.values = {};
  if (!cache.code) return;
  try {
    const all = await api(`/api/matters/${encodeURIComponent(cache.code)}/settings`);
    if (cache.code !== String(code)) return;
    for (const [key, entry] of Object.entries(all || {})) cache.values[key] = entry?.value;
  } catch (err) {
    console.error('loadMatterSettings failed', err);
    return;
  }
  const legacy = legacyMatterSettings(cache.code);
  for (const [key, value] of Object.entries(legacy)) {
    if (cache.values[key] !== undefined) continue;
    // Only matter administrators can save most settings; for others this quietly does nothing.
    putMatterSetting(cache.code, key, value, { quiet: true });
  }
  if (cache.values.modules) {
    state.matterModulesByCode = { ...(state.matterModulesByCode || {}), [cache.code]: cloneJson(cache.values.modules) };
  }
  syncSavedSearchesForMatter(cache.code);
}

function matterSettingGet(key, fallback) {
  const v = msCache().values[key];
  return v === undefined || v === null ? fallback : cloneJson(v);
}

// Serialize writes per setting, preserving the last acknowledged value on failure.
const settingWrites = new Map();
function putMatterSetting(code, key, value, opts = {}) {
  const c = String(code || '');
  if (!c) return Promise.resolve(false);
  const id = JSON.stringify([c, key]);
  const values = c === msCache().code ? msCache().values : null;
  let queue = settingWrites.get(id);
  if (!queue) {
    queue = { tail: Promise.resolve(), saved: cloneJson(values?.[key]), modules: state.matterModulesByCode?.[c] };
    settingWrites.set(id, queue);
  }
  const snapshot = cloneJson(value);
  if (values) values[key] = cloneJson(snapshot);
  if (key === 'modules') state.matterModulesByCode = { ...state.matterModulesByCode, [c]: snapshot };
  clearTimeout(queue.timer);
  queue.cancel?.(false);
  return new Promise(resolve => {
    queue.cancel = resolve;
    queue.timer = setTimeout(() => {
      queue.cancel = null;
      queue.tail = queue.tail.then(async () => {
        let ok = false;
        try {
          await api('/api/matters/' + encodeURIComponent(c) + '/settings/' + encodeURIComponent(key), {
            method: 'PUT', body: JSON.stringify({ value: snapshot }),
          });
          queue.saved = snapshot;
          queue.modules = snapshot;
          ok = true;
        } catch (err) {
          if (!opts.quiet) tracerInAppAlert('Could not save this change for Matter #' + c + ': ' + err.message);
        }
        if (queue.latest === resolve) {
          if (!ok && values && values === msCache().values) values[key] = cloneJson(queue.saved);
          if (!ok && key === 'modules') state.matterModulesByCode[c] = queue.modules;
          settingWrites.delete(id);
        }
        resolve(ok);
      });
    }, opts.immediate ? 0 : 250);
    queue.latest = resolve;
  });
}

function matterSettingSet(key, value) {
  return putMatterSetting(state.activeMatterCode, key, value);
}

// Adapters for code written against JSON strings in localStorage.
function matterSettingRaw(key) {
  const v = msCache().values[key];
  return v === undefined || v === null ? null : JSON.stringify(v);
}
function matterSettingStoreRaw(key, json) {
  try {
    matterSettingSet(key, JSON.parse(json));
  } catch (err) {
    console.error('matterSettingStoreRaw failed', key, err);
  }
}

// `modules`: { eca, plugins, hold: { enabled, users: { email: bool } }, timeline: { ... } }
function matterModules(code = state.activeMatterCode) {
  const c = String(code || '');
  if (c && c === msCache().code && msCache().values.modules) return msCache().values.modules;
  return (state.matterModulesByCode || {})[c] || {};
}

function saveMatterModules(code, mutate) {
  const c = String(code || '');
  if (!c) return Promise.resolve(false);
  const next = cloneJson(matterModules(c)) || {};
  mutate(next);
  return putMatterSetting(c, 'modules', next, { immediate: true });
}

function isMatterEcaEnabled(matterCode) {
  return Boolean(matterModules(matterCode).eca);
}

function setMatterEcaEnabled(matterCode, enabled) {
  return saveMatterModules(matterCode, (m) => {
    m.eca = Boolean(enabled);
  });
}

function setModuleBadge(id, on, onText = 'On', offText = 'Off') {
  const badge = $(id);
  if (!badge) return;
  badge.textContent = on ? onText : offText;
  badge.className = `badge ${on ? 'badge-ok' : 'badge-warn'}`;
}

function syncAdminEcaToggle() {
  const enabled = isMatterEcaEnabled(state.activeMatterCode);
  if ($('admin-eca-toggle')) $('admin-eca-toggle').checked = enabled;
  setModuleBadge('admin-eca-status-badge', enabled);
}

function switchMatterApp(tabName) {
  const target = tabName || 'search';
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
  $(`tab-${target}`)?.classList.remove('hidden');
  const badge = $('active-app-badge');
  if (badge) {
    const meta = {
      search: ['Review', 'app-ctx-review'],
      ingest: ['Ingest Holding', 'app-ctx-ingest'],
      members: ['Matter Admin', 'app-ctx-admin'],
      eca: ['ECA Analytics', 'app-ctx-tools'],
      productions: ['Productions & Overlays', 'app-ctx-tools'],
    }[target] || ['Review', 'app-ctx-review'];
    badge.textContent = meta[0];
    badge.className = `app-ctx-badge ${meta[1]}`;
  }
  if (target === 'eca') loadEca();
  if (target === 'ingest') {
    if (extSourceMatter !== state.activeMatterCode) {
      resetExtLoad();
      $('ext-vol-name').value = $('ext-vol-name').defaultValue;
      extSourceMatter = state.activeMatterCode;
    }
    connectLogWebSocket();
    loadProcessingTools();
  }
  if (target === 'productions') loadProductions();
  if (target === 'members') loadMatterMembers();
}

async function openMatterWorkspace(matterCode, matterName, batesPrefix, startTab = 'search') {
  if (state.activeMatterCode !== matterCode) {
    checkedPurge = null;
    $('admin-purge-ctrl-input').value = '';
    $('admin-purge-status').textContent = '';
    $('admin-purge-audit-wrap').replaceChildren();
  }
  state.activeMatterCode = matterCode || '';
  state.activeMatterName = matterName || 'All Matters';
  const workspace = ++_workspaceSeq;
  ++_openDocSeq;
  ++_docsLoadSeq;
  ++_allDocsLoadSeq;
  state.allDocs = [];
  state.docs = [];
  state.selectedDocIds.clear();
  state.selectedDoc = null;
  state.activeProcessingFilter = '';
  renderProcessingNotice(null);
  $('preview-action-banner').classList.add('hidden');
  if (popoutWin && !popoutWin.closed) popoutWin.document.getElementById('pop-processing')?.replaceChildren();
  state.selectedDocText = '';
  state.selectedDocHasImage = false;
  state.currentFamilyNodes = [];
  replacePreviewImage(null);
  $('coding-doc-id').textContent = '';
  $('save-coding-btn').disabled = true;
  $('doc-viewer').replaceChildren();
  $('family-tree-list')?.replaceChildren();
  if (popoutWin && !popoutWin.closed) popoutWin.document.getElementById('pop-root')?.replaceChildren();
  renderDocs();
  $('active-matter-name').textContent = state.activeMatterCode
    ? `#${state.activeMatterCode} — ${state.activeMatterName}`
    : 'All Matters';
  if (state.activeMatterCode) {
    $('ing-matter').value = state.activeMatterCode;
  }
  if (batesPrefix) {
    $('ing-prefix').value = batesPrefix.replace(/[-_]\d+$/, '').trim() || 'CUST01';
  }
  await loadMatterSettings(state.activeMatterCode);
  if (workspace !== _workspaceSeq) return;
  await refreshAll();
  if (workspace !== _workspaceSeq) return;
  if (typeof syncReviewIssueTagsForMatter === 'function') syncReviewIssueTagsForMatter();
  syncAdminEcaToggle();
  if (typeof syncAdminCompanionModulesUI === 'function') syncAdminCompanionModulesUI();
  if (typeof loadExclusionsForm === 'function') loadExclusionsForm();
  showWorkspace();
  switchMatterApp(startTab);
}

async function loadGridViews() {
  try {
    state.gridViews = await api('/api/views');
    const sel = $('grid-view-select');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML =
      `<option value="default">Default EDRM View</option>` +
      `<option value="production">Production</option>` +
      state.gridViews
        .map((v) => `<option value="${v.view_id}">${v.name} ${v.is_global ? '(Global)' : '(Personal)'}</option>`)
        .join('');
    if (prev && (prev === 'default' || prev === 'production' || state.gridViews.some((v) => v.view_id === prev))) sel.value = prev;
  } catch (err) {
    console.error('loadGridViews failed', err);
  }
}

function renderColsChecklist() {
  const box = $('cols-checklist');
  if (!box) return;
  // Normalize draftColumns to only valid keys in ALL_METADATA_COLS
  const validKeys = new Set(ALL_METADATA_COLS.map((c) => c.key));
  state.draftColumns = state.draftColumns.filter((k) => validKeys.has(k));
  if (!Array.isArray(state.draftColumnOrder) || !state.draftColumnOrder.length) {
    const activeSetInit = new Set(state.draftColumns);
    state.draftColumnOrder = [
      ...state.draftColumns,
      ...ALL_METADATA_COLS.map((c) => c.key).filter((k) => !activeSetInit.has(k)),
    ];
  } else {
    state.draftColumnOrder = state.draftColumnOrder.filter((k) => validKeys.has(k));
    ALL_METADATA_COLS.forEach((c) => {
      if (!state.draftColumnOrder.includes(c.key)) state.draftColumnOrder.push(c.key);
    });
  }
  const activeSet = new Set(state.draftColumns);
  const ordered = state.draftColumnOrder
    .map((k) => ALL_METADATA_COLS.find((c) => c.key === k))
    .filter(Boolean);
  const syncDraftFromOrder = () => {
    state.draftColumns = state.draftColumnOrder.filter((k) => activeSet.has(k));
  };
  box.innerHTML = ordered
    .map((c, idx) => {
      const checked = activeSet.has(c.key);
      return `<div class="col-cfg-row draggable-col" data-col-row="${c.key}" draggable="true">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;flex:1;">
          <span class="col-drag-grip" title="Drag to reorder">⋮⋮</span>
          <input type="checkbox" data-col-key="${c.key}" ${checked ? 'checked' : ''} style="width:auto;" />
          <span style="${checked ? '' : 'color:#64748b;'}">${directoryText(c.label)}</span>
        </label>
        <div style="display:flex;gap:4px;">
          <button type="button" class="btn-ghost-sm" data-col-up="${c.key}" title="Move Up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn-ghost-sm" data-col-dn="${c.key}" title="Move Down" ${idx >= ordered.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
      </div>`;
    })
    .join('');

  let dragColKey = null;
  box.querySelectorAll('.col-cfg-row.draggable-col').forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      dragColKey = row.dataset.colRow;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragColKey);
      row.style.opacity = '0.5';
    });
    row.addEventListener('dragend', () => {
      row.style.opacity = '';
      box.querySelectorAll('.col-drag-over').forEach((el) => el.classList.remove('col-drag-over'));
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.add('col-drag-over');
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('col-drag-over');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('col-drag-over');
      const targetKey = row.dataset.colRow;
      const srcKey = dragColKey || e.dataTransfer.getData('text/plain');
      if (!srcKey || !targetKey || srcKey === targetKey) return;
      const fromIdx = state.draftColumnOrder.indexOf(srcKey);
      const toIdx = state.draftColumnOrder.indexOf(targetKey);
      if (fromIdx === -1 || toIdx === -1) return;
      const [moved] = state.draftColumnOrder.splice(fromIdx, 1);
      state.draftColumnOrder.splice(toIdx, 0, moved);
      syncDraftFromOrder();
      renderColsChecklist();
    });
  });

  box.querySelectorAll('input[data-col-key]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const k = cb.dataset.colKey;
      if (cb.checked) activeSet.add(k);
      else activeSet.delete(k);
      syncDraftFromOrder();
      renderColsChecklist();
    });
  });
  box.querySelectorAll('button[data-col-up]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const i = state.draftColumnOrder.indexOf(btn.dataset.colUp);
      if (i > 0) {
        [state.draftColumnOrder[i - 1], state.draftColumnOrder[i]] = [state.draftColumnOrder[i], state.draftColumnOrder[i - 1]];
        syncDraftFromOrder();
        renderColsChecklist();
      }
    });
  });
  box.querySelectorAll('button[data-col-dn]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const i = state.draftColumnOrder.indexOf(btn.dataset.colDn);
      if (i >= 0 && i < state.draftColumnOrder.length - 1) {
        [state.draftColumnOrder[i], state.draftColumnOrder[i + 1]] = [state.draftColumnOrder[i + 1], state.draftColumnOrder[i]];
        syncDraftFromOrder();
        renderColsChecklist();
      }
    });
  });
}

$('toggle-left-pane-btn')?.addEventListener('click', () => {
  const wb = $('tab-search');
  if (!wb) return;
  const collapsed = wb.classList.toggle('left-collapsed');
  $('toggle-left-pane-btn').textContent = collapsed ? '▶' : '◀';
});

$('toggle-right-pane-btn')?.addEventListener('click', () => {
  const wb = $('tab-search');
  if (!wb) return;
  const collapsed = wb.classList.toggle('right-collapsed');
  $('toggle-right-pane-btn').textContent = collapsed ? '◀' : '▶';
});

$('grid-view-select')?.addEventListener('change', (e) => {
  const val = e.target.value;
  if (val === 'default') {
    state.activeColumns = [...DEFAULT_COLS];
  } else if (val === 'production') {
    state.activeColumns = [...PRODUCTION_COLS];
  } else {
    const v = state.gridViews.find((x) => x.view_id === val);
    if (v) {
      try { state.activeColumns = savedGridColumns(JSON.parse(v.columns_json)); } catch {}
    }
  }
  localStorage.setItem('tracer_active_cols', JSON.stringify(state.activeColumns));
  renderDocs();
});
$('open-cols-modal')?.addEventListener('click', () => {
  state.draftColumns = [...state.activeColumns];
  renderColsChecklist();
  $('cols-modal').classList.remove('hidden');
});
$('close-cols-modal')?.addEventListener('click', () => $('cols-modal').classList.add('hidden'));
$('cols-apply-btn')?.addEventListener('click', () => {
  if (!state.draftColumns.length) return;
  state.activeColumns = [...state.draftColumns];
  localStorage.setItem('tracer_active_cols', JSON.stringify(state.activeColumns));
  $('cols-modal').classList.add('hidden');
  renderDocs();
});
$('cols-save-view-btn')?.addEventListener('click', async () => {
  const name = $('view-save-name').value.trim();
  if (!name || !state.draftColumns.length) {
    tracerInAppAlert('Enter a view name and select at least one metadata column.');
    return;
  }
  const saved = await api('/api/views', {
    method: 'POST',
    body: JSON.stringify({
      name,
      columns_json: JSON.stringify(state.draftColumns),
      is_global: $('view-save-global').checked,
    }),
  });
  state.activeColumns = [...state.draftColumns];
  localStorage.setItem('tracer_active_cols', JSON.stringify(state.activeColumns));
  $('view-save-name').value = '';
  $('cols-modal').classList.add('hidden');
  await loadGridViews();
  if ($('grid-view-select')) $('grid-view-select').value = saved.view_id;
  renderDocs();
});

async function refreshAll() {
  await loadGridViews();
  const mQuery = state.activeMatterCode
    ? `?matter_code=${encodeURIComponent(state.activeMatterCode)}`
    : '';
  const [matters, filters, batches, overlays, exceptions, modulesByCode] = await Promise.all([
    api('/api/matters'),
    api(`/api/filters${mQuery}`),
    api(`/api/batches${mQuery}`),
    api(`/api/overlays${mQuery}`),
    api(`/api/exceptions${mQuery}`),
    api('/api/matter-modules').catch(() => ({})),
  ]);
  state.matterModulesByCode = modulesByCode || {};
  if (msCache().code && msCache().values.modules) {
    state.matterModulesByCode[msCache().code] = cloneJson(msCache().values.modules);
  }
  state.matters = matters;
  state.filters = filters;
  state.batches = batches;
  state.overlays = overlays;
  state.exceptions = exceptions;
  renderMattersDirectory();
  await loadDocuments();
  renderBatches();
  renderOverlays();
  renderExceptions();
  refreshProductionTaggedQueue();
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
    const targetPort = ports[targetApp] || '4002';
    return `${protocol}//${hostname}:${targetPort}`;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    return `https://${targetApp}.${hostname}.nip.io`;
  }
  return `${protocol}//${targetApp}.${hostname}${port ? ':' + port : ''}`;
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
  const totalDocs = (state.matters || []).reduce((sum, m) => sum + (m.doc_count || 0), 0);
  $('hub-discovery-stats').innerHTML = `<strong>${buildMattersList().length}</strong> matters · <strong>${totalDocs}</strong> live indexed docs · <strong>${state.overlays.length}</strong> overlays`;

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

async function showNewMatterPage() {
  hideAllDiscoveryViews();
  $('nm-mockup-banner').classList.add('hidden');
  $('nm-code').value = '...';
  $('nm-user-label').textContent = `${state.user.display_name} · ${state.user.role}`;
  $('new-matter-view').classList.remove('hidden');
  try {
    const res = await api('/api/matters/next-id');
    $('nm-code').value = String(res.next_matter_id);
  } catch {
    $('nm-code').value = String(1001 + (state.matters?.length || 0));
  }
}

function showWorkspace() {
  hideAllDiscoveryViews();
  $('app-view').classList.remove('hidden');
}

async function bootAuthenticated(goDirectlyToMatters = true) {
  try {
    state.user = await api('/api/auth/me');
    $('user-name').textContent = state.user.display_name;
    $('user-role').textContent = state.user.role;
    await refreshAll();
    // Always land directly on Matters Directory (Desk hosts the single suite Hub)
    showMattersDirectory();
  } catch (err) {
    console.error('bootAuthenticated failed:', err);
    localStorage.removeItem('tracer_discovery_token');
    state.token = null;
    hideAllDiscoveryViews();
    $('login-view').classList.remove('hidden');
    if (err?.message && $('login-error')) {
      $('login-error').textContent = err.message;
      $('login-error').classList.remove('hidden');
    }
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
    await bootAuthenticated(true);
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

// ---------------------------------------------------------------------------
// Demo accounts and first-run status (Desk owns accounts; this gateway relays its answer)
// ---------------------------------------------------------------------------
let setupStatus = { state: 'production', demo_accounts: [] };

async function loadSetupStatus() {
  try {
    setupStatus = await api('/api/setup/status');
  } catch {
    setupStatus = { state: 'production', demo_accounts: [] };
  }
  const pending = setupStatus.state === 'pending';
  $('setup-pending')?.classList.toggle('hidden', !pending);
  if ($('setup-pending-link')) $('setup-pending-link').href = siblingUrl('desk');
  renderDemoCards();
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
    btn.className = 'sample-card' + (a.discovery_access ? '' : ' sample-blocked');
    const name = document.createElement('strong');
    name.textContent = a.display_name;
    const role = document.createElement('span');
    role.textContent = a.discovery_access ? a.role : `${a.role} · no Discovery access`;
    if (!a.discovery_access) role.className = 'text-danger';
    btn.append(name, role);
    btn.addEventListener('click', () => {
      $('email').value = a.email;
      $('password').value = setupStatus.demo_password;
    });
    grid.append(btn);
  }
}

function renderDemoModePanel() {
  const panel = $('super-admin-demo');
  if (!panel) return;
  const isAdmin = (state.user?.scopes || []).includes('admin:all');
  panel.classList.toggle('hidden', !(isAdmin && setupStatus.state === 'demo'));
}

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
const switchPasswordsMatch = wirePasswordConfirm('sr-pass', 'sr-pass2');

$('switch-real-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('sr-error');
  err.classList.add('hidden');
  if (!switchPasswordsMatch(true)) {
    $('sr-pass2').focus();
    return;
  }
  const email = $('sr-email').value.trim();
  if (!confirm(`Create administrator ${email}, remove every demo account, and sign out anyone using one (including you)?`)) return;
  try {
    await api('/api/admin/switch-to-production', {
      method: 'POST',
      body: JSON.stringify({ display_name: $('sr-name').value.trim(), email, password: $('sr-pass').value }),
    });
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
    return;
  }
  alert(`Demo mode is off. Sign in as ${email} with your new password.`);
  localStorage.removeItem('tracer_discovery_token');
  location.reload();
});

loadSetupStatus();

$('toggle-new-ingest-btn')?.addEventListener('click', () => {
  $('new-ingest-panel')?.classList.toggle('hidden');
});
$('ingest-exc-filter')?.addEventListener('input', renderExceptions);
$('open-review-from-ingest')?.addEventListener('click', () => {
  switchMatterApp('search');
  loadDocuments();
});
$('admin-eca-toggle')?.addEventListener('change', (e) => {
  if (!state.activeMatterCode) return;
  const enabled = Boolean(e.target.checked);
  setMatterEcaEnabled(state.activeMatterCode, enabled);
  syncAdminEcaToggle();
  const msg = $('admin-settings-msg');
  if (msg) {
    msg.textContent = enabled
      ? 'ECA is on. This matter now shows an ECA button in the Matters directory.'
      : 'ECA is off.';
  }
});

$('open-eca-from-review')?.addEventListener('click', () => switchMatterApp('eca'));
$('open-prods-from-review')?.addEventListener('click', () => switchMatterApp('productions'));
document.querySelectorAll('.btn-back-to-review').forEach((btn) => {
  btn.addEventListener('click', () => switchMatterApp('search'));
});

async function toggleProductionTag(docId, forceOn = null) {
  if (!docId) return;
  const currentlyTagged = (state.prodTaggedIds || new Set()).has(docId);
  const nextVal = forceOn !== null ? forceOn : !currentlyTagged;
  await api(`/api/documents/${encodeURIComponent(docId)}/production-tag`, {
    method: 'POST',
    body: JSON.stringify({ production_tag: nextVal ? 'READY_FOR_PRODUCTION' : '' }),
  });
  await refreshProductionTaggedQueue();
  updateProdTagButtonState();
}

// A document may go to the production queue only after review: Reviewed, Responsive or Hot Doc,
// and no open privilege call. The server enforces the same rule.
function productionBlockers(doc) {
  const out = [];
  if (!doc) return ['Select a document'];
  if (String(doc.review_status || '').trim().toLowerCase() !== 'reviewed') out.push('Review status must be Reviewed');
  const resp = String(doc.responsiveness || '').trim().toLowerCase();
  if (resp !== 'responsive' && resp !== 'hot doc') out.push('Responsiveness must be Responsive or Hot Doc');
  const priv = String(doc.privilege_tag || '').trim().toLowerCase();
  if (!(priv === '' || priv === 'none' || priv === 'confidential')) out.push(`Privilege tag "${doc.privilege_tag}" must be resolved first`);
  return out;
}

function updateProdTagButtonState() {
  const pill = $('prod-tag-pill');
  const btn = $('btn-tag-production');
  if (!pill || !btn) return;
  const doc = state.selectedDoc;
  const docId = doc?.doc_id;
  const isTagged = docId && (state.prodTaggedIds || new Set()).has(docId);
  const blockers = isTagged ? [] : productionBlockers(doc);
  pill.textContent = isTagged ? 'Tagged for Production' : 'Not Tagged';
  pill.className = `badge ${isTagged ? 'badge-ok' : 'badge-warn'}`;
  btn.textContent = isTagged ? 'Remove from Production Queue' : 'Tag Document for Production';
  btn.disabled = blockers.length > 0;
  const why = $('prod-tag-reason');
  if (why) {
    why.textContent = blockers.length ? `Not ready for production: ${blockers.join('; ')}. Save coding first.` : '';
    why.classList.toggle('hidden', !blockers.length);
  }
}

async function refreshProductionTaggedQueue() {
  if (!state.activeMatterCode) return;
  try {
    const tagged = await api(`/api/productions/tagged?matter_code=${encodeURIComponent(state.activeMatterCode)}`);
    state.prodTaggedIds = new Set(tagged.map((x) => x.doc_id));
    if ($('prod-tagged-count')) $('prod-tagged-count').textContent = tagged.length;
    const box = $('prod-tagged-queue');
    if (box) {
      box.innerHTML = tagged.length
        ? tagged
            .map(
              (x) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;background:#fff;border:1px solid #e2e8f0;border-radius:7px;margin-bottom:6px;">
                <div><code>${directoryText(x.control_number || x.doc_id)}</code> · <strong>${directoryText(x.subject || x.filename)}</strong> <span class="muted">(${directoryText(x.custodian)})</span></div>
                <span class="badge badge-ok">${x.production_tag}</span>
              </div>`
            )
            .join('')
        : `<span class="muted">No documents tagged for production yet. Select a document in Review and click "Tag Document for Production".</span>`;
    }
    updateProdTagButtonState();
  } catch {}
}

$('btn-tag-production')?.addEventListener('click', async () => {
  if (!state.selectedDoc) return;
  try {
    await toggleProductionTag(state.selectedDoc.doc_id);
  } catch (err) {
    tracerInAppAlert(err.message || String(err));
  }
});

const ALL_PROD_EXPORT_FIELDS = [
  'BEGDOC', 'ENDDOC', 'BEGATTACH', 'ENDATTACH', 'CONTROL_NUMBER', 'CUSTODIAN',
  'AUTHOR', 'SUBJECT', 'SENT_DATE', 'FILENAME', 'MAGIC_TYPE', 'MD5', 'SHA256',
  'CONFIDENTIALITY', 'NATIVE_LINK', 'TEXT_LINK', 'IMAGE_LINK',
];

function prodTemplatesStorageKey() {
  return `tracer_prod_templates_${state.activeMatterCode || 'default'}`;
}
function prodTemplateMapKey() {
  return `tracer_prod_tpl_map_${state.activeMatterCode || 'default'}`;
}

function getMatterProdTemplates() {
  const saved = JSON.parse(localStorage.getItem(prodTemplatesStorageKey()) || 'null');
  if (Array.isArray(saved) && saved.length) return saved;
  const defaults = [
    {
      id: 'tpl-ftc-standard',
      name: 'FTC / DOJ Second Request Standard',
      description: 'Full 17-field EDRM load file specification with hashes, confidentiality, and Native/Text/Image links.',
      fields: [...ALL_PROD_EXPORT_FIELDS],
    },
    {
      id: 'tpl-edrm-core',
      name: 'Commercial Litigation EDRM Core',
      description: 'Standard civil discovery metadata set (Bates, family, custodian, author, subject, date, MD5, links).',
      fields: ['BEGDOC', 'ENDDOC', 'BEGATTACH', 'ENDATTACH', 'CUSTODIAN', 'AUTHOR', 'SUBJECT', 'SENT_DATE', 'FILENAME', 'MD5', 'CONFIDENTIALITY', 'NATIVE_LINK', 'TEXT_LINK', 'IMAGE_LINK'],
    },
    {
      id: 'tpl-minimal-bates',
      name: 'Minimal Bates & Links Only',
      description: 'Lean load file for supplemental or rolling image-only productions.',
      fields: ['BEGDOC', 'ENDDOC', 'CUSTODIAN', 'FILENAME', 'CONFIDENTIALITY', 'IMAGE_LINK'],
    },
  ];
  localStorage.setItem(prodTemplatesStorageKey(), JSON.stringify(defaults));
  return defaults;
}

function getProdTemplateForProduction(prodId) {
  const templates = getMatterProdTemplates();
  const map = JSON.parse(localStorage.getItem(prodTemplateMapKey()) || '{}');
  const assignedId = map[prodId];
  return templates.find((t) => t.id === assignedId) || templates[0];
}

function populateProdTemplateSelect() {
  const sel = $('prod-template-select');
  if (!sel) return;
  const templates = getMatterProdTemplates();
  sel.innerHTML = templates
    .map((t) => `<option value="${t.id}">${t.name} (${t.fields.length} fields)</option>`)
    .join('');
}

function openInspectTemplateModal(tplId) {
  const templates = getMatterProdTemplates();
  const tpl = templates.find((t) => t.id === tplId) || templates[0];
  if (!tpl) return;
  $('inspect-tpl-title').textContent = `${tpl.name} (${tpl.fields.length} fields)`;
  $('inspect-tpl-desc').textContent = tpl.description || 'Locked matter production metadata template.';
  const usedSet = new Set(tpl.fields);
  $('inspect-tpl-used').innerHTML = tpl.fields
    .map((f, i) => `<span class="prod-meta-chip" style="background:#ecfdf5;border-color:#a7f3d0;color:#047857;">${i + 1}. ${f}</span>`)
    .join('');
  const unused = ALL_PROD_EXPORT_FIELDS.filter((f) => !usedSet.has(f));
  $('inspect-tpl-unused').innerHTML = unused.length
    ? unused.map((f) => `<span class="prod-meta-chip" style="opacity:0.65;">${f}</span>`).join('')
    : `<span class="muted" style="font-size:12px;">All available EDRM fields are included in this template.</span>`;
  $('inspect-template-modal')?.classList.remove('hidden');
}

function renderProdTemplatesTab() {
  const templates = getMatterProdTemplates();
  if ($('prod-templates-count')) $('prod-templates-count').textContent = templates.length;
  populateProdTemplateSelect();
  const grid = $('prod-templates-grid');
  if (!grid) return;
  grid.innerHTML = templates
    .map(
      (t) => `
      <div class="prod-tpl-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <strong style="font-size:14px;color:#0f172a;">${t.name}</strong>
          <span class="badge badge-ok">${t.fields.length} fields</span>
        </div>
        <div class="muted" style="font-size:12px;">${directoryText(t.description || 'Custom matter metadata template.')}</div>
        <div class="prod-meta-chips" style="max-width:none;">
          ${t.fields.slice(0, 8).map((f) => `<span class="prod-meta-chip">${f}</span>`).join('')}
          ${t.fields.length > 8 ? `<span class="prod-meta-chip">+${t.fields.length - 8} more</span>` : ''}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:auto;padding-top:6px;">
          <button type="button" class="btn-secondary btn-sm btn-inspect-tpl" data-tpl-id="${t.id}">Inspect All Fields</button>
          ${templates.length > 1 ? `<button type="button" class="btn-ghost-sm btn-del-tpl" data-tpl-id="${t.id}" style="color:#b91c1c;">Delete</button>` : ''}
        </div>
      </div>`
    )
    .join('');

  grid.querySelectorAll('.btn-inspect-tpl').forEach((btn) => {
    btn.addEventListener('click', () => openInspectTemplateModal(btn.dataset.tplId));
  });
  grid.querySelectorAll('.btn-del-tpl').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = getMatterProdTemplates().filter((t) => t.id !== btn.dataset.tplId);
      if (next.length) {
        localStorage.setItem(prodTemplatesStorageKey(), JSON.stringify(next));
        renderProdTemplatesTab();
        renderProductionRegister();
      }
    });
  });
}

$('prod-subtabs')?.querySelectorAll('.admin-stab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('prod-subtabs').querySelectorAll('.admin-stab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.prod-spane').forEach((p) => p.classList.add('hidden'));
    $(`psub-${btn.dataset.psub}`)?.classList.remove('hidden');
    if (btn.dataset.psub === 'templates') renderProdTemplatesTab();
  });
});

$('close-inspect-tpl-modal')?.addEventListener('click', () => $('inspect-template-modal')?.classList.add('hidden'));
$('open-new-template-modal')?.addEventListener('click', () => {
  const box = $('new-tpl-fields-box');
  if (box) {
    box.innerHTML = ALL_PROD_EXPORT_FIELDS.map(
      (f) => `<div class="col-cfg-row"><label><input type="checkbox" value="${f}" checked /> <code>${f}</code></label></div>`
    ).join('');
  }
  $('new-template-modal')?.classList.remove('hidden');
});
$('close-new-tpl-modal')?.addEventListener('click', () => $('new-template-modal')?.classList.add('hidden'));
$('cancel-new-tpl-btn')?.addEventListener('click', () => $('new-template-modal')?.classList.add('hidden'));
$('save-new-tpl-btn')?.addEventListener('click', () => {
  const name = ($('new-tpl-name')?.value || '').trim();
  const desc = ($('new-tpl-desc')?.value || '').trim();
  const fields = Array.from(document.querySelectorAll('#new-tpl-fields-box input[type="checkbox"]:checked')).map((cb) => cb.value);
  if (!name || !fields.length) {
    tracerInAppAlert('Enter a template name and select at least one metadata field.');
    return;
  }
  const templates = getMatterProdTemplates();
  templates.push({ id: `tpl-${Date.now()}`, name, description: desc, fields });
  localStorage.setItem(prodTemplatesStorageKey(), JSON.stringify(templates));
  $('new-tpl-name').value = '';
  $('new-tpl-desc').value = '';
  $('new-template-modal')?.classList.add('hidden');
  renderProdTemplatesTab();
});

function updateStampPreview() {
  const prefix = (($('prod-prefix')?.value || 'TRCR_PROD').trim().replace(/_+$/, '') || 'TRCR_PROD').toUpperCase();
  const font = $('prod-stamp-font')?.value || 'Arial';
  const size = Math.max(8, Math.min(30, Number($('prod-stamp-size')?.value) || 10));
  const confLines = [1, 2, 3, 4]
    .map((i) => ($(`prod-conf-${i}`)?.value || '').trim())
    .filter(Boolean);

  const fontCss =
    font === 'Times New Roman'
      ? '"Times New Roman", Georgia, serif'
      : font === 'Courier New'
      ? '"Courier New", Courier, monospace'
      : 'Arial, Helvetica, sans-serif';
  // Scale preview font proportionally for the miniature letter sheet (~0.62x)
  const scaledPx = Math.max(6.5, size * 0.72);

  if ($('stamp-preview-meta')) $('stamp-preview-meta').textContent = `${font} · ${size}pt · ${confLines.length} line${confLines.length === 1 ? '' : 's'}`;
  const confEl = $('stamp-preview-conf');
  const batesEl = $('stamp-preview-bates');
  if (confEl) {
    confEl.style.fontFamily = fontCss;
    confEl.style.fontSize = `${scaledPx}px`;
    confEl.textContent = confLines.join('\n') || '(No confidentiality stamp)';
    confEl.style.opacity = confLines.length ? '1' : '0.35';
  }
  if (batesEl) {
    batesEl.style.fontFamily = fontCss;
    batesEl.style.fontSize = `${scaledPx}px`;
    batesEl.textContent = `${prefix}_00000001`;
  }
}

['prod-prefix', 'prod-stamp-font', 'prod-stamp-size', 'prod-conf-1', 'prod-conf-2', 'prod-conf-3', 'prod-conf-4'].forEach((id) => {
  $(id)?.addEventListener('input', updateStampPreview);
  $(id)?.addEventListener('change', updateStampPreview);
});

$('open-create-prod-modal')?.addEventListener('click', () => {
  populateProdTemplateSelect();
  updateStampPreview();
  $('create-prod-modal')?.classList.remove('hidden');
});
$('close-create-prod-modal')?.addEventListener('click', () => {
  $('create-prod-modal')?.classList.add('hidden');
});
$('cancel-create-prod-btn')?.addEventListener('click', () => {
  $('create-prod-modal')?.classList.add('hidden');
});
$('toggle-tagged-queue-btn')?.addEventListener('click', () => {
  $('prod-tagged-drawer')?.classList.toggle('hidden');
});
$('close-tagged-queue-btn')?.addEventListener('click', () => {
  $('prod-tagged-drawer')?.classList.add('hidden');
});
$('toggle-overlays-drawer-btn')?.addEventListener('click', () => {
  $('overlays-drawer')?.classList.toggle('hidden');
});
$('close-overlays-drawer-btn')?.addEventListener('click', () => {
  $('overlays-drawer')?.classList.add('hidden');
});
$('prod-register-filter')?.addEventListener('input', () => renderProductionRegister());

async function loadProductions() {
  if (!state.activeMatterCode) return;
  await refreshProductionTaggedQueue();
  renderProdTemplatesTab();
  try {
    state.productions = await api(`/api/productions?matter_code=${encodeURIComponent(state.activeMatterCode)}`);
    renderProductionRegister();
  } catch (err) {
    console.error('loadProductions failed', err);
  }
}

function renderProductionRegister() {
  const container = $('productions-list');
  if (!container) return;
  const activeMatter = (state.matters || []).find((m) => m.matter_code === state.activeMatterCode);
  const counselDefault = activeMatter?.lead_counsel
    ? `${activeMatter.lead_counsel} (${activeMatter.client || 'Outside Counsel'})`
    : 'Lead Counsel';

  const q = ($('prod-register-filter')?.value || '').trim().toLowerCase();
  const allProds = state.productions || [];
  const list = q
    ? allProds.filter(
        (p) =>
          (p.prod_id || '').toLowerCase().includes(q) ||
          (p.prod_name || '').toLowerCase().includes(q) ||
          (p.bates_prefix || '').toLowerCase().includes(q) ||
          (p.ticket_id || '').toLowerCase().includes(q) ||
          (p.confidentiality_stamp || '').toLowerCase().includes(q) ||
          (getProdTemplateForProduction(p.prod_id)?.name || '').toLowerCase().includes(q)
      )
    : allProds;

  if ($('prod-register-count')) {
    $('prod-register-count').textContent = `${list.length} production${list.length === 1 ? '' : 's'}`;
  }

  if (!list.length) {
    container.innerHTML = `<tr><td colspan="12" class="muted" style="text-align:center;padding:24px;">No production sets for Matter #${state.activeMatterCode} yet. Click <strong>+ New Production</strong> in the top right when ready to create one.</td></tr>`;
    return;
  }

  container.innerHTML = list
    .map((p) => {
      const prefix = (p.bates_prefix || 'PROD').replace(/_+$/, '');
      const total = Math.max(0, Number(p.total_docs) || 0);
      const imagedOnly = Math.max(0, Number(p.imaged_count) || 0);
      const slipsheets = Math.max(0, Number(p.slipsheeted_count) || 0);
      const totalImages = imagedOnly + slipsheets;
      const textCount = total;
      const batesRange =
        total > 0
          ? `${prefix}_${String(1).padStart(8, '0')} – ${prefix}_${String(total).padStart(8, '0')}`
          : `${prefix}_00000000 (0 docs)`;
      const hasRedactions = /redact/i.test(p.confidentiality_stamp || '');
      const redactionBadge = hasRedactions
        ? `<span class="badge badge-warn">Redacted</span>`
        : `<span class="badge" style="background:#f1f5f9;color:#475569;">None (0)</span>`;
      const tpl = getProdTemplateForProduction(p.prod_id);
      const isProduced = p.status === 'PRODUCED';
      const isImaged = p.status === 'IMAGED_AND_SLIPSHEETED' || isProduced;
      const isQcApproved = p.counsel_qc_status === 'Approved by Counsel';

      return `
        <tr>
          <td>
            <div style="font-weight:700;color:#0f172a;">${p.prod_id}</div>
            <div style="font-size:12px;color:#334155;white-space:normal;max-width:220px;">${directoryText(p.prod_name)}</div>
            <div class="muted" style="font-size:11px;margin-top:2px;">Ticket <code>${p.ticket_id}</code></div>
          </td>
          <td>
            <code style="font-weight:600;color:#0f172a;">${batesRange}</code>
            <div class="muted" style="font-size:11px;margin-top:2px;">Prefix: <code>${prefix}</code></div>
          </td>
          <td style="text-align:right;">
            <strong>${total.toLocaleString()}</strong>
            <div class="muted" style="font-size:11px;">total</div>
          </td>
          <td style="text-align:right;">
            <strong>${total.toLocaleString()}</strong>
            <div class="muted" style="font-size:11px;">native files</div>
          </td>
          <td style="text-align:right;">
            <strong>${textCount.toLocaleString()}</strong>
            <div class="muted" style="font-size:11px;">.txt files</div>
          </td>
          <td style="text-align:right;">
            <strong>${totalImages.toLocaleString()}</strong>
            <div class="muted" style="font-size:11px;">${imagedOnly} img + ${slipsheets} slip</div>
          </td>
          <td style="text-align:right;">
            <span class="badge ${slipsheets > 0 ? 'badge-warn' : ''}" style="${slipsheets === 0 ? 'background:#f1f5f9;color:#475569;' : ''}">${slipsheets.toLocaleString()}</span>
          </td>
          <td>
            <button type="button" class="btn-tpl-pill btn-inspect-prod-tpl" data-tpl-id="${tpl.id}" title="Click to inspect all metadata fields in this template">
              <span>${tpl.name}</span>
              <span class="tpl-cnt">${tpl.fields.length}</span>
            </button>
          </td>
          <td>${redactionBadge}</td>
          <td>
            <div style="display:flex;flex-direction:column;gap:3px;max-width:240px;white-space:normal;">
              ${(p.confidentiality_stamp || 'None')
                .split('\n')
                .filter(Boolean)
                .map((ln) => `<span class="badge" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;width:fit-content;">${ln}</span>`)
                .join('')}
              <span class="muted" style="font-size:10.5px;">${p.stamp_font || 'Arial'} · ${p.stamp_font_size || 10}pt</span>
            </div>
          </td>
          <td>
            <span class="badge ${isProduced ? 'badge-ok' : 'badge-warn'}">${p.status}</span>
          </td>
          <td>
            <div class="prod-row-actions">
              ${!isImaged ? `<button type="button" class="btn-secondary btn-sm" data-prod-image="${p.prod_id}">1. Image</button>` : ''}
              ${!isQcApproved ? `<button type="button" class="btn-secondary btn-sm" data-prod-qc="${p.prod_id}">2. Counsel QC</button>` : ''}
              ${!isProduced ? `<button type="button" class="btn-discovery btn-sm" data-prod-run="${p.prod_id}">3. Run</button>` : ''}
              <button type="button" class="btn-secondary btn-sm" data-prod-csv="${p.prod_id}">.CSV</button>
              <button type="button" class="btn-secondary btn-sm" data-prod-opt="${p.prod_id}">.OPT</button>
              <button type="button" class="btn-primary btn-sm" data-prod-zip="${p.prod_id}">Export .ZIP</button>
            </div>
          </td>
        </tr>`;
    })
    .join('');

  container.querySelectorAll('.btn-inspect-prod-tpl').forEach((btn) => {
    btn.addEventListener('click', () => openInspectTemplateModal(btn.dataset.tplId));
  });
  container.querySelectorAll('button[data-prod-image]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const banner = $('prod-status');
      banner.classList.remove('hidden', 'err');
      try {
        const res = await api(`/api/productions/${btn.dataset.prodImage}/image`, { method: 'POST' });
        banner.textContent = `Imaged & stamped ${res.imaged_count} doc(s) and generated ${res.slipsheeted_count} slipsheet(s) on ${res.prod_id}.`;
        await loadProductions();
      } catch (err) {
        banner.classList.add('err');
        banner.textContent = err.message;
      }
    });
  });
  container.querySelectorAll('button[data-prod-qc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const banner = $('prod-status');
      banner.classList.remove('hidden', 'err');
      try {
        const res = await api(`/api/productions/${btn.dataset.prodQc}/counsel-qc`, {
          method: 'POST',
          body: JSON.stringify({ approver_label: counselDefault }),
        });
        banner.textContent = `Pre-Production Counsel QC approved by ${res.counsel_qc_by} on ${res.prod_id}.`;
        await loadProductions();
      } catch (err) {
        banner.classList.add('err');
        banner.textContent = err.message;
      }
    });
  });
  container.querySelectorAll('button[data-prod-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const banner = $('prod-status');
      banner.classList.remove('hidden', 'err');
      try {
        const res = await api(`/api/productions/${btn.dataset.prodRun}/run`, { method: 'POST' });
        banner.textContent = `Production ${res.production.prod_id} COMPLETED! Zero-PII receipt (${res.receipt.receipt_id}) pushed to Tracer Desk. Deliverable .ZIP ready for download.`;
        await loadProductions();
      } catch (err) {
        banner.classList.add('err');
        banner.textContent = err.message;
      }
    });
  });
  container.querySelectorAll('button[data-prod-csv]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await fetch(`/api/productions/${btn.dataset.prodCsv}/csv`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${btn.dataset.prodCsv}_METADATA.csv`;
      a.click();
    });
  });
  container.querySelectorAll('button[data-prod-opt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await fetch(`/api/productions/${btn.dataset.prodOpt}/opt`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${btn.dataset.prodOpt}.opt`;
      a.click();
    });
  });
  container.querySelectorAll('button[data-prod-zip]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await fetch(`/api/productions/${btn.dataset.prodZip}/package`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${btn.dataset.prodZip}_DELIVERABLE.zip`;
      a.click();
    });
  });
}

$('prod-create-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const banner = $('prod-status');
  banner.classList.remove('hidden', 'err');
  try {
    const confLines = [1, 2, 3, 4]
      .map((i) => ($(`prod-conf-${i}`)?.value || '').trim())
      .filter(Boolean)
      .join('\n');
    const created = await api('/api/productions', {
      method: 'POST',
      body: JSON.stringify({
        ticket_id: $('prod-ticket').value.trim(),
        matter_code: state.activeMatterCode,
        prod_name: $('prod-name').value.trim(),
        bates_prefix: $('prod-prefix').value.trim() || 'PROD',
        confidentiality_stamp: confLines,
        stamp_font: $('prod-stamp-font')?.value || 'Arial',
        stamp_font_size: Math.max(8, Math.min(30, Number($('prod-stamp-size')?.value) || 10)),
        slipsheet_extensions: $('prod-slip-exts').value.trim(),
        slipsheet_text: $('prod-slip-text').value.trim(),
      }),
    });
    const tplId = $('prod-template-select')?.value;
    if (tplId) {
      const map = JSON.parse(localStorage.getItem(prodTemplateMapKey()) || '{}');
      map[created.prod_id] = tplId;
      localStorage.setItem(prodTemplateMapKey(), JSON.stringify(map));
    }
    banner.textContent = `Created ${created.prod_id} (${created.prod_name}) with ${created.total_docs} document(s). Ready for imaging & slipsheeting.`;
    $('create-prod-modal')?.classList.add('hidden');
    await loadProductions();
  } catch (err) {
    banner.classList.add('err');
    banner.textContent = err.message;
  }
});

// ===== MATTER MEMBERS (add, edit, remove; per-member Hold / Timeline access) =====
const MEMBER_ROLE_PRESETS = {
  'Contract Reviewer': { view: true, code: true, redact: false, pdf: false, admin: false },
  'Paralegal': { view: true, code: true, redact: false, pdf: true, admin: false },
  'Senior Associate': { view: true, code: true, redact: true, pdf: true, admin: false },
  'Project Manager': { view: true, code: true, redact: true, pdf: true, admin: true },
  'Litigation Support': { view: true, code: true, redact: true, pdf: true, admin: true },
  'Lead Counsel (Matter Admin)': { view: true, code: true, redact: true, pdf: true, admin: true },
  'External Counsel (Read-Only)': { view: true, code: false, redact: false, pdf: true, admin: false },
};

function applyMemberRolePreset(role) {
  const preset = MEMBER_ROLE_PRESETS[role];
  if (!preset) return;
  $('mem-view').checked = preset.view;
  $('mem-code').checked = preset.code;
  $('mem-redact').checked = preset.redact;
  $('mem-pdf').checked = preset.pdf;
  $('mem-admin').checked = preset.admin;
}

function companionAllowed(mod, member) {
  const cfg = matterModules()[mod] || {};
  const em = String(member.email || '').toLowerCase();
  const users = cfg.users || {};
  return users[em] !== undefined ? Boolean(users[em]) : member.can_view !== false;
}

function memberStatus(text, isError = false) {
  const banner = $('member-status');
  if (!banner) return;
  banner.textContent = text;
  banner.classList.toggle('err', isError);
  banner.classList.toggle('hidden', !text);
}

function renderMembersTable() {
  const tbody = $('members-tbody');
  if (!tbody) return;
  const members = state.matterMembers || [];
  if (!members.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">Nobody has been added to Matter #${directoryText(state.activeMatterCode)} yet.</td></tr>`;
    return;
  }
  const mods = matterModules();
  const holdOn = mods.hold?.enabled !== false;
  const tlOn = mods.timeline?.enabled !== false;
  const me = String(state.user?.email || '').toLowerCase();
  tbody.innerHTML = members
    .map((m, idx) => {
      const perms = [
        m.can_view ? 'Open' : '',
        m.can_code ? 'Code' : '',
        m.can_redact ? 'Redact' : '',
        m.can_export_pdf ? 'Export' : '',
        m.can_manage_users ? 'Manage' : '',
      ].filter(Boolean);
      const companion = (mod, on) => {
        const label = mod === 'hold' ? 'tracer Hold' : 'tracer Timeline';
        const off = on ? '' : ` disabled title="${directoryText(label)} is switched off for this matter (Modules)"`;
        return `<input type="checkbox" class="comp-user-chk" data-mod="${mod}" data-idx="${idx}" aria-label="${directoryText(label)} access for ${directoryText(m.display_name || m.email)}" ${companionAllowed(mod, m) ? 'checked' : ''}${off} />`;
      };
      const isMe = String(m.email || '').toLowerCase() === me;
      return `
        <tr>
          <td><strong>${directoryText(m.display_name || m.email)}</strong>${isMe ? ' <span class="muted">(you)</span>' : ''}
            <div class="muted admin-cell-sub">${directoryText(m.email)}${m.organization ? ` · ${directoryText(m.organization)}` : ''}</div></td>
          <td>${directoryText(m.role_label || '')}</td>
          <td>${perms.length ? perms.map((p) => `<span class="badge badge-ok admin-perm-badge">${p}</span>`).join('') : '<span class="muted">No access</span>'}</td>
          <td>${companion('hold', holdOn)}</td>
          <td>${companion('timeline', tlOn)}</td>
          <td class="admin-row-actions">
            <button type="button" class="btn-secondary btn-sm" data-edit-member="${idx}">Edit</button>
            <button type="button" class="btn-danger btn-sm" data-del-member="${idx}">Remove</button>
          </td>
        </tr>`;
    })
    .join('');
  tbody.querySelectorAll('[data-edit-member]').forEach((btn) => {
    btn.addEventListener('click', () => openMemberEditor(members[Number(btn.dataset.editMember)]));
  });
  tbody.querySelectorAll('[data-del-member]').forEach((btn) => {
    btn.addEventListener('click', () => removeMatterMember(members[Number(btn.dataset.delMember)]));
  });
  tbody.querySelectorAll('.comp-user-chk').forEach((chk) => {
    chk.addEventListener('change', () => {
      const m = members[Number(chk.dataset.idx)];
      setCompanionUserAccess(chk.dataset.mod, m.email, chk.checked);
    });
  });
}

function renderAccessHistory(rows) {
  const tbody = $('access-history-tbody');
  if (!tbody) return;
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">No access changes have been recorded on this matter yet.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((r) => {
    const who = directoryText(r.display_name || r.email);
    const when = directoryText(String(r.changed_at || '').replace('T', ' ').slice(0, 16));
    const action = String(r.action || '').toUpperCase();
    const label = action === 'ADDED' ? 'Added' : action === 'REMOVED' ? 'Removed' : 'Changed';
    const access = action === 'ADDED'
      ? directoryText(r.after_access)
      : action === 'REMOVED'
        ? directoryText(r.before_access)
        : `${directoryText(r.before_access)} &rarr; ${directoryText(r.after_access)}`;
    return `<tr>
      <td>${when}</td>
      <td>${who}<div class="muted">${directoryText(r.email)}</div></td>
      <td><span class="access-history-tag ${action.toLowerCase()}">${label}</span></td>
      <td>${access}</td>
      <td>${directoryText(r.job_id || '')}</td>
      <td>${directoryText(r.changed_by || '')}</td>
    </tr>`;
  }).join('');
}

async function loadAccessHistory() {
  if (!state.activeMatterCode) return;
  const tbody = $('access-history-tbody');
  try {
    const rows = await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/access-history`);
    renderAccessHistory(Array.isArray(rows) ? rows : []);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="muted">Could not load access history: ${directoryText(err.message || err)}</td></tr>`;
  }
}

async function loadMatterMembers() {
  if (!state.activeMatterCode) return;
  try {
    const members = await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/members`);
    state.matterMembers = Array.isArray(members) ? members : [];
    if ($('badge-members')) $('badge-members').textContent = state.matterMembers.length;
    renderMembersTable();
    loadAccessHistory();
  } catch (err) {
    memberStatus(`Could not load members: ${err.message || err}`, true);
  }
}

function openMemberEditor(member) {
  const editing = Boolean(member);
  state.editingMemberEmail = editing ? member.email : '';
  $('member-editor-title').textContent = editing ? `Edit ${member.display_name || member.email}` : 'Add a member';
  $('member-editor-sub').textContent = editing
    ? 'Change what this person can do on this matter. Every change is recorded against an open Desk ticket.'
    : 'Give a tracer account access to this matter. Every change is recorded against an open Desk ticket.';
  $('mem-email').value = editing ? member.email : '';
  $('mem-email').readOnly = editing;
  $('mem-name').value = editing ? member.display_name || '' : '';
  $('mem-org').value = editing ? member.organization || '' : '';
  const roleSel = $('mem-role');
  const role = editing ? member.role_label || '' : 'Contract Reviewer';
  if (role && !Array.from(roleSel.options).some((o) => o.value === role)) {
    roleSel.add(new Option(role, role));
  }
  roleSel.value = role || 'Contract Reviewer';
  if (editing) {
    $('mem-view').checked = Boolean(member.can_view);
    $('mem-code').checked = Boolean(member.can_code);
    $('mem-redact').checked = Boolean(member.can_redact);
    $('mem-pdf').checked = Boolean(member.can_export_pdf);
    $('mem-admin').checked = Boolean(member.can_manage_users);
  } else {
    applyMemberRolePreset(roleSel.value);
  }
  $('mem-ticket').value = '';
  $('mem-submit-btn').textContent = editing ? 'Save changes' : 'Add member';
  $('member-editor').classList.remove('hidden');
  $('member-editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  (editing ? $('mem-ticket') : $('mem-email')).focus();
}

function closeMemberEditor() {
  state.editingMemberEmail = '';
  $('member-editor')?.classList.add('hidden');
}

function managerCountExcluding(email) {
  const em = String(email || '').toLowerCase();
  return (state.matterMembers || []).filter((m) => m.can_manage_users && String(m.email).toLowerCase() !== em).length;
}

async function removeMatterMember(member) {
  if (!member) return;
  if (member.can_manage_users && managerCountExcluding(member.email) === 0) {
    memberStatus(`${member.display_name || member.email} is the only person who can manage this matter. Give someone else "Manage this matter" first.`, true);
    return;
  }
  const typed = await tracerInAppPrompt(`Remove ${member.display_name || member.email} from Matter #${state.activeMatterCode}? Type REMOVE to confirm.`, '');
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== 'REMOVE') {
    memberStatus('Nothing was removed: type REMOVE to confirm.', true);
    return;
  }
  try {
    await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/members/${encodeURIComponent(member.member_id)}`, {
      method: 'DELETE',
    });
    memberStatus(`Removed ${member.display_name || member.email} from Matter #${state.activeMatterCode}.`);
    if (state.editingMemberEmail === member.email) closeMemberEditor();
    await loadMatterMembers();
  } catch (err) {
    memberStatus(err.message || String(err), true);
  }
}

$('mem-add-btn')?.addEventListener('click', () => openMemberEditor(null));
$('mem-cancel-btn')?.addEventListener('click', closeMemberEditor);
$('mem-role')?.addEventListener('change', (e) => applyMemberRolePreset(e.target.value));
$('mem-view')?.addEventListener('change', (e) => {
  if (!e.target.checked) ['mem-code', 'mem-redact', 'mem-pdf', 'mem-admin'].forEach((id) => { $(id).checked = false; });
});
['mem-code', 'mem-redact', 'mem-pdf', 'mem-admin'].forEach((id) => {
  $(id)?.addEventListener('change', (e) => {
    if (e.target.checked) $('mem-view').checked = true;
  });
});

$('member-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('mem-email').value.trim();
  const editing = Boolean(state.editingMemberEmail);
  if (editing && !$('mem-admin').checked && managerCountExcluding(email) === 0) {
    memberStatus('This matter needs at least one person who can manage it. Give someone else "Manage this matter" first.', true);
    return;
  }
  const btn = $('mem-submit-btn');
  btn.disabled = true;
  try {
    const saved = await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/members`, {
      method: 'POST',
      body: JSON.stringify({
        email,
        display_name: $('mem-name').value.trim(),
        organization: $('mem-org').value.trim(),
        role_label: $('mem-role').value,
        can_view: $('mem-view').checked,
        can_code: $('mem-code').checked,
        can_redact: $('mem-redact').checked,
        can_export_pdf: $('mem-pdf').checked,
        can_manage_users: $('mem-admin').checked,
        ticket_id: $('mem-ticket').value.trim(),
      }),
    });
    memberStatus(`${editing ? 'Updated' : 'Added'} ${saved.display_name} (${saved.email}) on Matter #${state.activeMatterCode}.`);
    closeMemberEditor();
    await loadMatterMembers();
  } catch (err) {
    memberStatus(err.message || String(err), true);
  } finally {
    btn.disabled = false;
  }
});

$('btn-export-pdf')?.addEventListener('click', async () => {
  if (!state.selectedDoc) {
    tracerInAppAlert('Select a document first to download its Bates-stamped PDF.');
    return;
  }
  const res = await fetch(`/api/documents/${encodeURIComponent(state.selectedDoc.doc_id)}/pdf`, {
    headers: { Authorization: `Bearer ${state.token}` },
  });
  if (!res.ok) {
    tracerInAppAlert(`PDF export failed: HTTP ${res.status}`);
    return;
  }
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.selectedDoc.control_number || state.selectedDoc.doc_id}.pdf`;
  a.click();
});

// Left panel switcher (Metadata vs Saved Searches vs Family Tree)
document.querySelectorAll('.left-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.left-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const mode = btn.dataset.left;
    $('left-pane-metadata')?.classList.toggle('hidden', mode !== 'metadata');
    $('left-pane-saved')?.classList.toggle('hidden', mode !== 'saved');
    $('left-pane-family')?.classList.toggle('hidden', mode !== 'family');
    const wbGrid = document.querySelector('.wb-4panel');
    if (wbGrid && !localStorage.getItem('tracer_left_pane_w')) {
      wbGrid.style.setProperty('--wb-left-w', mode === 'saved' ? '340px' : '212px');
    }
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
  btn.addEventListener('click', () => {
    applyHotkey(btn.dataset.hk);
    if (typeof validateAndApplyTagLogicRules === 'function') validateAndApplyTagLogicRules();
  });
});

$('refresh-eca-btn')?.addEventListener('click', loadEca);
$('eca-job-select')?.addEventListener('change', (e) => {
  ecaFilterState().batchId = e.target.value || '';
  loadEca();
});
function ecaToggle(list, value) {
  const i = list.indexOf(value);
  if (i >= 0) list.splice(i, 1);
  else list.push(value);
}
document.addEventListener('click', (e) => {
  const pick = e.target.closest?.('.eca-pick');
  if (!pick) return;
  const f = ecaFilterState();
  ecaToggle(pick.dataset.kind === 'custodian' ? f.custodians : f.fileTypes, pick.dataset.name);
  loadEca();
});
['eca-date-from', 'eca-date-to'].forEach((id) => {
  $(id)?.addEventListener('change', (e) => {
    const f = ecaFilterState();
    if (id === 'eca-date-from') f.dateFrom = e.target.value;
    else f.dateTo = e.target.value;
    loadEca();
  });
});
$('eca-clear-filters')?.addEventListener('click', () => {
  const f = ecaFilterState();
  f.custodians = [];
  f.fileTypes = [];
  f.dateFrom = '';
  f.dateTo = '';
  loadEca();
});
$('eca-rate')?.addEventListener('input', (e) => {
  localStorage.setItem(`tracer_eca_rate_${state.activeMatterCode || 'all'}`, e.target.value);
  updateEcaCost();
});
$('eca-send-btn')?.addEventListener('click', ecaSendToReview);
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
(function bindSavedCriteriaToggle() {
  const btn = $('saved-crit-toggle');
  if (!btn) return;
  const paint = () => {
    const on = localStorage.getItem('tracer_saved_criteria_visible') !== '0';
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on
      ? 'Hide the search criteria under each saved search'
      : 'Show the search criteria under each saved search';
    btn.setAttribute('aria-label', on ? 'Hide criteria' : 'Show criteria');
    btn.innerHTML = on ? SS_ICON_EYE_ON : SS_ICON_EYE_OFF;
  };
  paint();
  btn.addEventListener('click', () => {
    const on = localStorage.getItem('tracer_saved_criteria_visible') !== '0';
    localStorage.setItem('tracer_saved_criteria_visible', on ? '0' : '1');
    btn.classList.remove('blink');
    void btn.offsetWidth;
    btn.classList.add('blink');
    paint();
    renderSavedSearches();
  });
})();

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
$('btn-ocr').addEventListener('click', async () => {
  if (!state.selectedDoc) return;
  const d = state.selectedDoc;
  const b = $('preview-action-banner');
  const ext = (d.file_ext || '').toLowerCase();
  const magic = (d.magic_file_type || '').toLowerCase();
  const ctrl = d.control_number || d.doc_id;
  if (ext === 'pdf' && !magic.includes('pdf')) {
    b.style.background = '#fef2f2';
    b.style.color = '#991b1b';
    b.style.borderColor = '#fecaca';
    b.textContent = `OCR Error for ${ctrl}: File has a .pdf extension but is detected as "${d.magic_file_type || 'Plain Text'}" — no valid PDF or image pages available to OCR.`;
    b.classList.remove('hidden');
    return;
  }
  if (!['pdf', 'tif', 'tiff', 'png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp'].includes(ext)) {
    b.style.background = '#fffbeb';
    b.style.color = '#92400e';
    b.style.borderColor = '#fde68a';
    b.textContent = `OCR unavailable for ${ctrl} (${d.magic_file_type || ext.toUpperCase()}). Check the native file for content missing from the text preview.`;
    b.classList.remove('hidden');
    return;
  }
  b.style.background = '';
  b.style.color = '';
  b.style.borderColor = '';
  const workspace = _workspaceSeq;
  b.textContent = `Running OCR extraction on ${ctrl}...`;
  b.classList.remove('hidden', 'err');
  try {
    const out = await api(`/api/documents/${encodeURIComponent(d.doc_id)}/ocr`, { method: 'POST' });
    if (workspace !== _workspaceSeq) return;
    const update = {
      ocr_status: out.ocr_status || d.ocr_status,
      processing_tags: out.processing_tags ?? d.processing_tags,
    };
    for (const rows of [state.docs, state.allDocs]) {
      const row = rows.find(item => item.doc_id === d.doc_id);
      if (row) Object.assign(row, update);
    }
    if (state.activeProcessingFilter || state.activeOcrFilter) {
      state.docs = state.docs.filter(item =>
        (!state.activeProcessingFilter || processingTags(item).includes(state.activeProcessingFilter)) &&
        (!state.activeOcrFilter || (item.ocr_status || 'NOT_REQUIRED') === state.activeOcrFilter));
    }
    renderDocs();
    renderSmartFilters();
    if (state.advSearchTree || $('left-search-q').value.trim()) {
      loadDocuments().catch(() => tracerInAppAlert('Refresh Review to update search results after OCR.'));
    }
    if (state.selectedDoc?.doc_id !== d.doc_id) return;
    Object.assign(state.selectedDoc, update);
    state.selectedDocText = out.extracted_text || '';
    renderProcessingNotice(state.selectedDoc);
    renderDocumentPreview();
    if (popoutWin && !popoutWin.closed) renderPopoutWindow();
    const tags = processingTags(update);
    const count = out.characters ?? state.selectedDocText.length;
    const failed = tags.some(tag => PROCESSING_TAGS[tag] === 'badge-err') || update.ocr_status === 'OCR_EMPTY';
    const incomplete = tags.some(tag => PROCESSING_TAGS[tag] === 'badge-warn');
    const result = failed ? 'Extraction failed' : incomplete ? 'Text may be incomplete' : 'OCR result';
    b.classList.toggle('err', failed);
    b.textContent = `${result} for ${ctrl}. ${count.toLocaleString()} characters returned.`;
  } catch (err) {
    if (workspace !== _workspaceSeq || state.selectedDoc?.doc_id !== d.doc_id) return;
    b.classList.add('err');
    b.textContent = `OCR failed for ${ctrl}: ${err.message}`;
  }
});

let popoutWin = null;
let popoutMode = 'native';

function renderPopoutWindow() {
  if (!popoutWin || popoutWin.closed || !state.selectedDoc) return;
  const d = state.selectedDoc;
  const idx = sortedGridDocs().findIndex((x) => x.doc_id === d.doc_id);
  const total = state.docs.length;
  const bates = d.control_number || d.doc_id;
  const cleanFname = cleanDisplayFilename(d.filename) || bates;
  const rawSafeBody = (state.selectedDocText || '').replace(/</g, '&lt;');
  const nativeCleanBody = formatNativePreviewText(d, state.selectedDocText || '').replace(/</g, '&lt;');
  const ext = (d.file_ext || '').toLowerCase();

  const root = popoutWin.document.getElementById('pop-root');
  if (!root) return;
  popoutWin.document.title = `${bates} — ${cleanFname} — tracer Discovery`;
  popoutWin.document.getElementById('pop-counter').textContent = idx >= 0 ? `${idx + 1} / ${total}` : `1 / ${Math.max(1, total)}`;
  const notice = popoutWin.document.getElementById('pop-processing');
  const tags = processingTags(d);
  notice.hidden = !tags.length;
  notice.textContent = tags.length ? tags.join(' · ') + '. ' + processingGuidance(tags) : '';
  popoutWin.document.getElementById('pop-doc-label').textContent = `${bates} · ${cleanFname} · Matter #${d.matter_code}`;
  popoutWin.document.getElementById('pop-prev').disabled = idx <= 0;
  popoutWin.document.getElementById('pop-next').disabled = idx < 0 || idx >= total - 1;
  ['native', 'image', 'text'].forEach((m) => {
    const b = popoutWin.document.getElementById(`pop-tab-${m}`);
    if (b) b.className = `ptab ${popoutMode === m ? 'active' : ''}`;
  });

  if (popoutMode === 'image') {
    if (isMediaDoc(d)) {
      root.innerHTML = `<div style="padding:36px;text-align:center;color:#475569;font-weight:600;">Audio and video streams cannot be converted to static TIFF page images.</div>`;
    } else if (!state.selectedDocHasImage || !state.selectedDocImageUrl) {
      root.innerHTML = `<div style="padding:36px;text-align:center;color:#475569;font-weight:600;">There is no image rendered for this document.</div>`;
    } else {
      root.innerHTML = `<div style="background:#e2e8f0;padding:16px;border-radius:8px;text-align:center;"><img src="${state.selectedDocImageUrl}" style="width:100%;max-width:860px;height:auto;background:#fff;border:1px solid #94a3b8;" /></div>`;
    }
    return;
  }

  if (popoutMode === 'text') {
    root.innerHTML = `<pre>${rawSafeBody || '(No extracted text)'}</pre>`;
    return;
  }

  const parentRef = getParentDocumentRef(d);
  const popParentBar = parentRef
    ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:7px 12px;margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:#1e3a8a;">
        <span><strong>Attachment</strong> of Parent Document <code>${(parentRef.control_number || parentRef.doc_id).replace(/</g, '&lt;')}</code>${parentRef.subject ? ` — ${cleanDisplaySubject(parentRef).replace(/</g, '&lt;')}` : ''}</span>
        <button type="button" class="nav-btn pop-att-chip" data-att-doc="${parentRef.doc_id}" style="padding:3px 9px;font-size:11.5px;">Open Parent ↗</button>
      </div>`
    : '';

  const isNativeImage = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(ext);
  const isNativePdf = ext === 'pdf';
  const isNativeExcel = isSpreadsheetDoc(d);
  const isNativeVideo = MEDIA_VIDEO_EXTS.has(ext);
  const isNativeAudio = MEDIA_AUDIO_EXTS.has(ext);
  const isDocx = ext === 'docx';

  if (isDocx && typeof mammoth !== 'undefined') {
    root.innerHTML = `<div style="padding:28px;text-align:center;color:#64748b;">Rendering native Word document (.docx)...</div>`;
    const targetDocId = d.doc_id;
    fetch(`/api/documents/${encodeURIComponent(targetDocId)}/native`, {
      headers: { Authorization: `Bearer ${state.token}` },
    })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('Native unavailable'))))
      .then((buf) => mammoth.convertToHtml({ arrayBuffer: buf }))
      .then((res) => {
        if (!popoutWin || popoutWin.closed || state.selectedDoc?.doc_id !== targetDocId || popoutMode !== 'native') return;
        const r = popoutWin.document.getElementById('pop-root');
        if (r) r.innerHTML = `${popParentBar}<div style="max-width:860px;margin:0 auto;line-height:1.65;color:#1e293b;">${res.value || '(Empty Word document)'}</div>`;
      })
      .catch(() => {
        if (!popoutWin || popoutWin.closed) return;
        const r = popoutWin.document.getElementById('pop-root');
        if (r) r.innerHTML = `${popParentBar}<pre>${nativeCleanBody || '(No native text content extracted)'}</pre>`;
      });
    return;
  }

  if (isNativeImage || isNativePdf || isNativeExcel || isNativeVideo || isNativeAudio) {
    root.innerHTML = `<div style="padding:28px;text-align:center;color:#64748b;">Loading native ${ext.toUpperCase()}...</div>`;
    const targetDocId = d.doc_id;
    fetch(`/api/documents/${encodeURIComponent(targetDocId)}/native`, {
      headers: { Authorization: `Bearer ${state.token}` },
    })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('Native unavailable'))))
      .then((buf) => {
        if (!popoutWin || popoutWin.closed || state.selectedDoc?.doc_id !== targetDocId || popoutMode !== 'native') return;
        const r = popoutWin.document.getElementById('pop-root');
        if (!r) return;
        if (isNativeExcel && window.XLSX) {
          const wb = window.XLSX.read(new Uint8Array(buf), { type: 'array', cellFormula: true, cellStyles: true });
          let xlZoom = 100;
          let showGrid = true;
          const renderSheet = (sheetName) => {
            const ws = wb.Sheets[sheetName];
            const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
            const maxCols = Math.max(1, ...rows.map((row) => row.length));
            const colLetters = Array.from({ length: maxCols }, (_, i) => {
              let s = '';
              let n = i + 1;
              while (n > 0) { const rem = (n - 1) % 26; s = String.fromCharCode(65 + rem) + s; n = Math.floor((n - 1) / 26); }
              return s;
            });
            const headHtml = `<tr><th class="xlsx-row-num"></th>${colLetters.map((l) => `<th>${l}</th>`).join('')}</tr>`;
            const bodyHtml = rows.length
              ? rows.map((row, rIdx) => `<tr><td class="xlsx-row-num">${rIdx + 1}</td>${colLetters.map((colL, cIdx) => {
                  const addr = `${colL}${rIdx + 1}`;
                  const cellObj = ws[addr];
                  const isNum = typeof row[cIdx] === 'number';
                  const displayVal = cellObj?.w != null ? String(cellObj.w) : (isNum ? row[cIdx].toLocaleString() : String(row[cIdx] ?? ''));
                  const formulaVal = cellObj?.f ? `=${cellObj.f}` : displayVal;
                  return `<td class="${isNum ? 'xl-num' : ''}" data-xl-addr="${addr}" data-xl-fx="${formulaVal.replace(/"/g, '&quot;')}">${displayVal.replace(/</g, '&lt;')}</td>`;
                }).join('')}</tr>`).join('')
              : `<tr><td class="xlsx-row-num">1</td><td colspan="${maxCols}" style="color:#64748b;">(Empty sheet)</td></tr>`;
            const tabsHtml = wb.SheetNames.map(
              (name) => `<button type="button" class="xlsx-sheet-tab ${name === sheetName ? 'active' : ''}" data-sheet="${name.replace(/"/g, '&quot;')}">${name}</button>`
            ).join('');
            r.innerHTML = `
              ${popParentBar}
              <div class="xlsx-viewer-wrap ${showGrid ? '' : 'no-gridlines'}">
                <div class="xl-toolbar">
                  <div style="display:flex;align-items:center;gap:8px;">
                    <span style="background:#dcfce7;color:#166534;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">Native Excel Viewer</span>
                    <span style="font-size:11.5px;color:#64748b;">${wb.SheetNames.length} sheets · ${rows.length} rows × ${maxCols} cols</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button type="button" id="pop-xl-zout" class="nav-btn">−</button>
                    <span style="font-size:11.5px;min-width:36px;text-align:center;">${xlZoom}%</span>
                    <button type="button" id="pop-xl-zin" class="nav-btn">+</button>
                    <button type="button" id="pop-xl-dl" class="nav-btn" style="background:#059669;color:#fff;border-color:#059669;">Download Native</button>
                  </div>
                </div>
                <div class="xl-formula-bar">
                  <div id="pop-xl-ref" class="xl-cell-ref">A1</div>
                  <div class="xl-fx-label">fx</div>
                  <div id="pop-xl-fx" class="xl-fx-val">${(ws['A1']?.f ? `=${ws['A1'].f}` : String(rows[0]?.[0] ?? '')).replace(/</g, '&lt;')}</div>
                </div>
                <div class="xlsx-grid-scroll">
                  <table class="xlsx-table" style="font-size:${(12.5 * xlZoom / 100).toFixed(1)}px;"><thead>${headHtml}</thead><tbody>${bodyHtml}</tbody></table>
                </div>
                <div class="xlsx-sheet-tabs">${tabsHtml}</div>
              </div>`;
            r.querySelectorAll('td[data-xl-addr]').forEach((td) => {
              td.addEventListener('click', () => {
                r.querySelectorAll('td.xl-selected').forEach((el) => el.classList.remove('xl-selected'));
                td.classList.add('xl-selected');
                const refEl = popoutWin.document.getElementById('pop-xl-ref');
                const fxEl = popoutWin.document.getElementById('pop-xl-fx');
                if (refEl) refEl.textContent = td.dataset.xlAddr;
                if (fxEl) fxEl.textContent = td.dataset.xlFx;
              });
            });
            r.querySelector('td[data-xl-addr="A1"]')?.classList.add('xl-selected');
            popoutWin.document.getElementById('pop-xl-grid')?.addEventListener('click', () => { showGrid = !showGrid; renderSheet(sheetName); });
            popoutWin.document.getElementById('pop-xl-zin')?.addEventListener('click', () => { xlZoom = Math.min(150, xlZoom + 15); renderSheet(sheetName); });
            popoutWin.document.getElementById('pop-xl-zout')?.addEventListener('click', () => { xlZoom = Math.max(70, xlZoom - 15); renderSheet(sheetName); });
            popoutWin.document.getElementById('pop-xl-dl')?.addEventListener('click', () => {
              const a = popoutWin.document.createElement('a');
              a.href = URL.createObjectURL(new Blob([buf], { type: d.mime_type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
              a.download = cleanFname || 'spreadsheet.xlsx';
              a.click();
            });
            r.querySelectorAll('.xlsx-sheet-tab').forEach((btn) => {
              btn.addEventListener('click', () => renderSheet(btn.dataset.sheet));
            });
          };
          renderSheet(wb.SheetNames[0]);
          return;
        }
        if (isNativePdf) {
          const hdr = String.fromCharCode(...new Uint8Array(buf.slice(0, 5)));
          if (hdr !== '%PDF-') {
            const txt = new TextDecoder('utf-8', { fatal: false }).decode(buf);
            r.innerHTML = `${popParentBar}<pre>${txt.replace(/</g, '&lt;')}</pre>`;
            return;
          }
          r.innerHTML = `${popParentBar}<div id="pop-pdf-host"></div>`;
          mountTracerPdf(popoutWin.document.getElementById('pop-pdf-host'), buf, { height: '78vh' });
          return;
        }
        const mediaMimeMap = {
          mp4: 'video/mp4', webm: 'video/webm', mov: 'video/mp4', m4v: 'video/mp4', ogv: 'video/ogg', mkv: 'video/x-matroska',
          mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
        };
        const blobType = isNativePdf
          ? 'application/pdf'
          : (mediaMimeMap[ext] || (d.mime_type && d.mime_type !== 'application/octet-stream' ? d.mime_type : 'application/octet-stream'));
        const blob = new Blob([buf], { type: blobType });
        const url = URL.createObjectURL(blob);
        if (isNativeVideo) {
          r.innerHTML = `${popParentBar}<div style="background:#0f172a;padding:18px;border-radius:10px;text-align:center;"><video controls playsinline src="${url}" style="width:100%;max-width:860px;max-height:74vh;border-radius:6px;background:#000;"></video></div>`;
        } else if (isNativeAudio) {
          r.innerHTML = `${popParentBar}<div style="background:#f8fafc;border:1px solid #e2e8f0;padding:24px;border-radius:10px;max-width:680px;margin:16px auto;"><div style="margin-bottom:12px;font-weight:600;">${cleanFname.replace(/</g, '&lt;')}</div><audio controls src="${url}" style="width:100%;"></audio></div>`;
        } else if (isNativeImage) {
          r.innerHTML = `${popParentBar}<div style="background:#f1f5f9;padding:16px;border-radius:8px;text-align:center;"><img src="${url}" style="max-width:100%;max-height:78vh;height:auto;background:#fff;border:1px solid #cbd5e1;" /></div>`;
        } else {
          URL.revokeObjectURL(url);
          r.innerHTML = `${popParentBar}<div style="padding:24px;color:#64748b;">No native preview is available for this file here. Use the Text or Image tab.</div>`;
        }
      })
      .catch(() => {
        if (!popoutWin || popoutWin.closed) return;
        const r = popoutWin.document.getElementById('pop-root');
        if (r) r.innerHTML = `${popParentBar}<div style="padding:24px;color:#64748b;">Unable to load native ${ext.toUpperCase()} file.</div>`;
      });
    return;
  }

  const isEmail = ['eml', 'msg', 'mbox', 'pst'].includes(ext);
  const emailAtts = isEmail ? getTrueEmailAttachments(d) : [];
  const emailAttHtml = emailAtts.length
    ? `<div style="margin:10px 0 14px;padding:8px 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;">
        <span style="color:#64748b;font-weight:600;">Attachments (${emailAtts.length}):</span>
        ${emailAtts.map((a) => `<button type="button" class="nav-btn pop-att-chip" data-att-doc="${a.doc_id}" style="padding:3px 9px;font-size:11.5px;">${(cleanDisplayFilename(a.filename) || a.control_number || a.doc_id).replace(/</g, '&lt;')} ↗</button>`).join('')}
      </div>`
    : '';
  root.innerHTML = `
    ${popParentBar}
    ${isEmail ? `<h2 style="margin:0 0 6px;font-size:18px;">${(cleanDisplaySubject(d) || '(No Subject)').replace(/</g, '&lt;')}</h2><div style="font-size:12.5px;color:#64748b;margin-bottom:10px;">From: ${(d.author || '—').replace(/</g, '&lt;')} · Date: ${(d.sent_date || '—').replace(/</g, '&lt;')}</div>${emailAttHtml}` : ''}
    <div style="white-space:pre-wrap;font-size:13.5px;line-height:1.65;">${nativeCleanBody || '(No native text content extracted)'}</div>`;
}

async function stepPopout(delta) {
  if (!state.selectedDoc || !state.docs.length) return;
  const order = sortedGridDocs();
  const idx = order.findIndex((x) => x.doc_id === state.selectedDoc.doc_id);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return;
  await openDocument(order[nextIdx].doc_id);
  renderPopoutWindow();
}

function openOrInitPopoutShell(initialMode = 'native') {
  popoutMode = initialMode;
  if (!popoutWin || popoutWin.closed || !popoutWin.document.getElementById('pop-root')) {
    popoutWin = window.open('', 'tracer_doc_preview', 'width=1020,height=780,resizable=yes,scrollbars=yes');
    if (!popoutWin) return null;
    popoutWin.document.open();
    popoutWin.document.write(`<!doctype html><html><head><title>tracer Discovery Preview</title>
    <link rel="stylesheet" href="${window.location.origin}/pdf-viewer.css?v=20261211-pdf1" />
    <style>
      body{font-family:-apple-system,Segoe UI,Inter,sans-serif;margin:0;background:#f4f6f8;color:#111827;}
      .top{position:sticky;top:0;background:#fff;border-bottom:1px solid #e5e7eb;padding:10px 18px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;z-index:10;}
      .group{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
      .nav-btn{border:1px solid #cbd5e1;background:#fff;color:#1e293b;border-radius:7px;padding:6px 12px;font-weight:600;cursor:pointer;font-size:12.5px;}
      .nav-btn:hover:not(:disabled){border-color:#1e40af;color:#1e40af;background:#eff6ff;}
      .nav-btn:disabled{opacity:0.4;cursor:not-allowed;}
      .ptabs{display:inline-flex;background:#f1f5f9;padding:3px;border-radius:8px;gap:3px;}
      .ptab{border:none;background:transparent;padding:5px 12px;border-radius:6px;font-weight:600;font-size:12.5px;color:#475569;cursor:pointer;}
      .ptab.active{background:#fff;color:#047857;box-shadow:0 1px 2px rgba(0,0,0,0.08);}
      .card{max-width:1180px;margin:16px auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:18px;}
      .xlsx-viewer-wrap{display:flex;flex-direction:column;border:1px solid #cbd5e1;border-radius:8px;background:#fff;overflow:hidden;}
      .xl-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:#f8fafc;border-bottom:1px solid #cbd5e1;flex-wrap:wrap;}
      .xl-formula-bar{display:flex;align-items:center;border-bottom:1px solid #cbd5e1;background:#fff;font-size:12px;}
      .xl-cell-ref{width:64px;padding:5px 8px;border-right:1px solid #cbd5e1;font-weight:700;color:#334155;text-align:center;background:#f8fafc;font-family:ui-monospace,monospace;}
      .xl-fx-label{padding:5px 10px;color:#64748b;font-style:italic;font-weight:700;border-right:1px solid #e2e8f0;}
      .xl-fx-val{flex:1;padding:5px 10px;color:#0f172a;font-family:ui-monospace,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .xlsx-grid-scroll{overflow:auto;max-height:70vh;}
      .xlsx-table{border-collapse:collapse;width:100%;font-size:12.5px;}
      .xlsx-table th,.xlsx-table td{border:1px solid #e2e8f0;padding:5px 10px;white-space:nowrap;text-align:left;}
      .xlsx-table thead th{background:#f1f5f9;color:#475569;font-weight:600;text-align:center;position:sticky;top:0;z-index:2;}
      .xlsx-row-num{background:#f8fafc;color:#64748b;font-weight:600;text-align:center!important;width:38px;}
      .xlsx-table tbody tr:first-child td:not(.xlsx-row-num){font-weight:600;background:#f8fafc;}
      .xlsx-table td.xl-selected{outline:2px solid #10b981;outline-offset:-2px;background:#ecfdf5!important;}
      .xlsx-table td.xl-num{text-align:right;font-variant-numeric:tabular-nums;}
      .xlsx-viewer-wrap.no-gridlines .xlsx-table td{border-color:transparent;}
      .xlsx-sheet-tabs{display:flex;gap:4px;padding:6px 10px;background:#f1f5f9;border-top:1px solid #cbd5e1;overflow-x:auto;}
      .xlsx-sheet-tab{padding:5px 12px;border:1px solid #cbd5e1;border-radius:5px;background:#e2e8f0;color:#334155;font-size:12px;font-weight:600;cursor:pointer;}
      .xlsx-sheet-tab.active{background:#fff;color:#059669;border-color:#10b981;}
      pre{white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;font-size:13px;background:#f9fafb;padding:16px;border-radius:8px;border:1px solid #e5e7eb;}
      code{background:#f1f5f9;padding:1px 5px;border-radius:4px;}
    </style></head><body>
    <div class="top">
      <div class="group">
        <button type="button" id="pop-prev" class="nav-btn">&larr; Prev</button>
        <span id="pop-counter" style="font-size:12.5px;font-weight:700;min-width:54px;text-align:center;"></span>
        <button type="button" id="pop-next" class="nav-btn">Next &rarr;</button>
        <span id="pop-doc-label" style="font-size:12.5px;color:#64748b;margin-left:6px;"></span>
      </div>
      <div class="ptabs">
        <button type="button" id="pop-tab-native" class="ptab">Native</button>
        <button type="button" id="pop-tab-image" class="ptab">Image</button>
        <button type="button" id="pop-tab-text" class="ptab">Text</button>
      </div>
    </div>
    <div id="pop-processing" hidden style="padding:8px 12px;background:#fffbeb;color:#92400e;font-size:13px"></div>
    <div class="card" id="pop-root"><div style="padding:28px;text-align:center;color:#64748b;">Loading document preview...</div></div>
    </body></html>`);
    popoutWin.document.close();

    popoutWin.document.getElementById('pop-prev').addEventListener('click', () => stepPopout(-1));
    popoutWin.document.getElementById('pop-next').addEventListener('click', () => stepPopout(1));
    ['native', 'image', 'text'].forEach((m) => {
      popoutWin.document.getElementById(`pop-tab-${m}`).addEventListener('click', () => {
        popoutMode = m;
        renderPopoutWindow();
      });
    });
    popoutWin.document.getElementById('pop-root').addEventListener('click', (ev) => {
      const chip = ev.target.closest('.pop-att-chip');
      if (!chip || !chip.dataset.attDoc) return;
      openAttachmentInDatabaseAndPopout(chip.dataset.attDoc, true);
    });
    popoutWin.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowLeft') stepPopout(-1);
      if (ev.key === 'ArrowRight') stepPopout(1);
    });
  }
  try { popoutWin.focus(); } catch {}
  return popoutWin;
}

async function openAttachmentInDatabaseAndPopout(docId, shouldPopout = true) {
  if (!docId) return;
  if (shouldPopout) {
    const win = openOrInitPopoutShell('native');
    const root = win?.document?.getElementById('pop-root');
    if (root) {
      root.innerHTML = `<div style="padding:28px;text-align:center;color:#64748b;">Opening document in database &amp; loading Native preview...</div>`;
    }
  }
  state.viewerTab = 'native';
  document.querySelectorAll('.viewer-tab').forEach((b) => b.classList.toggle('active', b.dataset.vtab === 'native'));
  await openDocument(docId);
  if (shouldPopout && popoutWin && !popoutWin.closed) {
    popoutMode = 'native';
    renderPopoutWindow();
    try { popoutWin.focus(); } catch {}
  }
}

$('btn-popout').addEventListener('click', () => {
  if (!state.selectedDoc) return;
  const mode = state.viewerTab === 'image' || state.viewerTab === 'text' ? state.viewerTab : 'native';
  if (openOrInitPopoutShell(mode)) {
    renderPopoutWindow();
  }
});

// Right panel atomic coding save (tags come from the Matter Admin tag tree)
$('save-coding-btn').addEventListener('click', async () => {
  const msg = $('coding-status-msg');
  if (!state.selectedDoc) {
    msg.textContent = 'Select a document first.';
    msg.classList.remove('hidden');
    msg.classList.add('err');
    return;
  }
  if (typeof validateAndApplyTagLogicRules === 'function') {
    const ruleErr = validateAndApplyTagLogicRules();
    if (ruleErr) {
      msg.textContent = ruleErr;
      msg.classList.remove('hidden');
      msg.classList.add('err');
      return;
    }
  }
  const d = state.selectedDoc;
  const checkedTags = Array.from(document.querySelectorAll('#issue-tags-list input[type="checkbox"]:checked')).map(
    (cb) => cb.value
  );
  state.docTags[d.doc_id] = checkedTags;
  localStorage.setItem('tracer_doc_tags', JSON.stringify(state.docTags));

  const statusVal = $('code-status').value || 'Reviewed';
  const respVal = $('code-resp').value || 'Pending';
  const privVal = $('code-priv').value || d.privilege_tag || 'None';
  const propagate = Boolean($('coding-propagate-family')?.checked);
  const tagsJoined = checkedTags.join('; ');

  msg.classList.remove('hidden', 'err');
  try {
    const res = await api(`/api/review/documents/${encodeURIComponent(d.doc_id)}/code`, {
      method: 'POST',
      body: JSON.stringify({
        workspace_id: d.matter_code || state.activeMatterCode,
        queue_id: reviewWf?.activeQueue?.queue_id || null,
        batch_id: reviewWf?.activeBatch?.batch_id || null,
        session_id: reviewWf?.sessionId || null,
        decisions: {
          responsiveness: respVal,
          privilege_tag: privVal,
          issue_tags: tagsJoined,
        },
        propagate_family: propagate,
        is_mass_edit: false,
      }),
    });
    const applyLocal = (target) => {
      if (!target) return;
      target.review_status = statusVal === 'Unreviewed' ? 'Reviewed' : statusVal;
      target.responsiveness = respVal;
      target.privilege_tag = privVal;
      target.issue_tags = tagsJoined;
    };
    applyLocal(d);
    applyLocal((state.docs || []).find((x) => x.doc_id === d.doc_id));
    applyLocal((state.allDocs || []).find((x) => x.doc_id === d.doc_id));
    if (propagate && d.family_id) {
      [...(state.docs || []), ...(state.allDocs || [])].forEach((sib) => {
        if (sib.family_id === d.family_id && sib.doc_id !== d.doc_id) {
          applyLocal(sib);
          state.docTags[sib.doc_id] = [...checkedTags];
        }
      });
      localStorage.setItem('tracer_doc_tags', JSON.stringify(state.docTags));
    }
    const propNote = res?.propagated_count ? ` + propagated to ${res.propagated_count} family member(s)` : '';
    msg.textContent = `Saved coding & ${checkedTags.length} tag(s) for ${d.control_number || d.doc_id}${propNote}.`;
    renderDocs();
    renderSmartFilters();
    updateProdTagButtonState();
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
$('sidebar-home-btn')?.addEventListener('click', showMattersDirectory);
$('home-brand-btn')?.addEventListener('click', showMattersDirectory);
$('matters-brand-btn')?.addEventListener('click', showMattersDirectory);
$('nm-brand-btn')?.addEventListener('click', showMattersDirectory);
$('matters-back-btn')?.addEventListener('click', () => {
  window.location.href = siblingUrl('desk');
});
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
// Wide Side-by-Side Advanced Search Builder (Categorized Field Palette + Nested Boolean AND/OR/NOT Canvas)
const ADV_FIELD_CATALOG = [
  { cat: 'Text & Content', key: 'full_text', label: 'Full Text (Body)', kind: 'text' },
  { cat: 'Text & Content', key: 'subject', label: 'Subject / Title', kind: 'text' },
  { cat: 'Text & Content', key: 'filename', label: 'Filename', kind: 'text' },
  { cat: 'Email Headers', key: 'custodian', label: 'Custodian', kind: 'text' },
  { cat: 'Email Headers', key: 'author', label: 'Author / From', kind: 'text' },
  { cat: 'Email Headers', key: 'sent_date', label: 'Sent Date', kind: 'date' },
  { cat: 'File & System', key: 'magic_file_type', label: 'MIME / Magic Type', kind: 'text' },
  { cat: 'File & System', key: 'file_ext', label: 'File Extension', kind: 'text' },
  { cat: 'File & System', key: 'byte_size', label: 'Size (Bytes)', kind: 'num' },
  { cat: 'File & System', key: 'md5', label: 'MD5 Hash', kind: 'text' },
  { cat: 'File & System', key: 'processing_tags', label: 'Processing Tag', kind: 'enum', options: Object.keys(PROCESSING_TAGS) },
  { cat: 'File & System', key: 'sha256', label: 'SHA-256 Hash', kind: 'text' },
  { cat: 'Review & Work Product', key: 'review_status', label: 'Review Status', kind: 'enum', options: ['Unreviewed', 'Reviewed', 'Needs QC', 'Flagged'] },
  { cat: 'Review & Work Product', key: 'responsiveness', label: 'Responsiveness', kind: 'enum', options: ['Pending', 'Responsive', 'Non-Responsive', 'Hot Doc'] },
  { cat: 'Review & Work Product', key: 'privilege_tag', label: 'Privilege Tag', kind: 'enum', options: ['None', 'Attorney-Client Privileged', 'Work Product', 'Confidential'] },
  { cat: 'Review & Work Product', key: 'ocr_status', label: 'OCR Status', kind: 'enum', options: ['NOT_REQUIRED', 'COMPLETED', 'QUEUED_FOR_OCR'] },
  { cat: 'Production & Batch', key: 'control_number', label: 'Control / Bates #', kind: 'text' },
  { cat: 'Production & Batch', key: 'prod_tagged', label: 'Tagged for Production', kind: 'enum', options: ['Yes', 'No'] },
  { cat: 'Production & Batch', key: 'batch_id', label: 'Job / Batch ID', kind: 'text' },
  { cat: 'Production & Batch', key: 'ticket_id', label: 'Desk Ticket ID', kind: 'text' },
];

function opsForKind(kind) {
  if (kind === 'num') return [
    ['gt', '> Greater than'], ['gte', '>= At least'], ['lt', '< Less than'], ['lte', '<= At most'], ['eq', '= Equals'],
  ];
  if (kind === 'enum') return [['eq', 'is'], ['neq', 'is not']];
  if (kind === 'date') return [['contains', 'contains / year'], ['after', 'after'], ['before', 'before'], ['empty', 'is empty']];
  return [
    ['contains', 'contains'], ['not_contains', 'does not contain'], ['phrase', 'exact phrase'],
    ['eq', 'equals'], ['starts', 'starts with'], ['empty', 'is empty'], ['not_empty', 'is not empty'],
  ];
}

let advIdSeq = 1;
function newAdvCondition(fieldKey = 'full_text') {
  const f = ADV_FIELD_CATALOG.find((x) => x.key === fieldKey) || ADV_FIELD_CATALOG[0];
  return {
    type: 'cond',
    id: `c${advIdSeq++}`,
    field: f.key,
    op: opsForKind(f.kind)[0][0],
    value: f.options ? f.options[0] : '',
  };
}
function newAdvGroup(logic = 'AND') {
  return { type: 'group', id: `g${advIdSeq++}`, logic, negate: false, items: [newAdvCondition('full_text')] };
}

let advDraftTree = newAdvGroup('AND');
let advActiveGroupId = advDraftTree.id;

function findAdvGroup(node, id) {
  if (!node || node.type !== 'group') return null;
  if (node.id === id) return node;
  for (const it of node.items) {
    if (it.type === 'group') {
      const found = findAdvGroup(it, id);
      if (found) return found;
    }
  }
  return null;
}

function getDocFieldVal(d, field) {
  if (field === 'full_text') return `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''}`;
  if (field === 'prod_tagged') return (state.prodTaggedIds || new Set()).has(d.doc_id) ? 'Yes' : 'No';
  return d[field] == null ? '' : String(d[field]);
}

function evalAdvCond(c, d) {
  const raw = getDocFieldVal(d, c.field);
  const val = (c.value || '').trim();
  if (c.op === 'empty') return raw.trim() === '';
  if (c.op === 'not_empty') return raw.trim() !== '';
  if (!val) return true;
  if (c.field === 'processing_tags') {
    const match = processingTags(d).includes(val);
    return c.op === 'neq' ? !match : match;
  }
  if (c.field === 'byte_size') {
    const n = Number(raw) || 0;
    const t = Number(val) || 0;
    if (c.op === 'gt') return n > t;
    if (c.op === 'gte') return n >= t;
    if (c.op === 'lt') return n < t;
    if (c.op === 'lte') return n <= t;
    return n === t;
  }
  const lr = raw.toLowerCase();
  const lv = val.toLowerCase();
  if (c.op === 'eq') return lr === lv;
  if (c.op === 'neq') return lr !== lv;
  if (c.op === 'starts') return lr.startsWith(lv);
  if (c.op === 'not_contains') return !lr.includes(lv);
  if (c.op === 'after') return new Date(raw) > new Date(val);
  if (c.op === 'before') return new Date(raw) < new Date(val);
  return lr.includes(lv);
}

function evalAdvGroup(g, d) {
  if (!g || !g.items || !g.items.length) return true;
  const results = g.items.map((it) => (it.type === 'group' ? evalAdvGroup(it, d) : evalAdvCond(it, d)));
  const raw = g.logic === 'OR' ? results.some(Boolean) : results.every(Boolean);
  return g.negate ? !raw : raw;
}

function formatAdvGroupExpr(g) {
  if (!g || !g.items.length) return '';
  const parts = g.items
    .map((it) => {
      if (it.type === 'group') {
        const sub = formatAdvGroupExpr(it);
        return sub ? `(${sub})` : '';
      }
      const f = ADV_FIELD_CATALOG.find((x) => x.key === it.field);
      const lbl = f ? f.label : it.field;
      if (it.op === 'empty') return `${lbl} IS EMPTY`;
      if (it.op === 'not_empty') return `${lbl} IS NOT EMPTY`;
      if (!(it.value || '').trim()) return '';
      return `${lbl} ${it.op.toUpperCase()} "${it.value.trim()}"`;
    })
    .filter(Boolean);
  if (!parts.length) return '';
  const joined = parts.join(` ${g.logic} `);
  return g.negate ? `NOT (${joined})` : joined;
}

function renderAdvFieldPalette() {
  const box = $('adv-palette-list');
  if (!box) return;
  const q = ($('adv-palette-filter')?.value || '').trim().toLowerCase();
  const cats = {};
  ADV_FIELD_CATALOG.forEach((f) => {
    if (q && !f.label.toLowerCase().includes(q) && !f.cat.toLowerCase().includes(q)) return;
    if (!cats[f.cat]) cats[f.cat] = [];
    cats[f.cat].push(f);
  });
  box.innerHTML = Object.entries(cats)
    .map(
      ([cat, fields]) => `
      <div class="adv-pal-cat">${cat}</div>
      ${fields
        .map(
          (f) => `<button type="button" class="adv-pal-field" draggable="true" data-add-field="${f.key}" title="Click or drag into any Boolean group">
            <span>${f.label}</span><span class="adv-pal-plus">+</span>
          </button>`
        )
        .join('')}`
    )
    .join('');
  box.querySelectorAll('.adv-pal-field').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = findAdvGroup(advDraftTree, advActiveGroupId) || advDraftTree;
      target.items.push(newAdvCondition(btn.dataset.addField));
      renderAdvBuilderCanvas();
    });
    btn.addEventListener('dragstart', (e) => {
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('application/x-tracer-adv', JSON.stringify({ kind: 'palette', field: btn.dataset.addField }));
    });
  });
}

function renderAdvGroupHtml(g, depth = 0) {
  const isActive = g.id === advActiveGroupId;
  const rowsHtml = g.items
    .map((it, idx) => {
      if (it.type === 'group') return renderAdvGroupHtml(it, depth + 1);
      const f = ADV_FIELD_CATALOG.find((x) => x.key === it.field) || ADV_FIELD_CATALOG[0];
      const ops = opsForKind(f.kind);
      const hideVal = it.op === 'empty' || it.op === 'not_empty';
      const valControl = f.options
        ? `<select class="adv-val-inp" data-cid="${it.id}">${f.options.map((o) => `<option value="${o}" ${it.value === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`
        : `<input class="adv-val-inp" data-cid="${it.id}" type="${f.kind === 'num' ? 'number' : 'text'}" value="${(it.value || '').replace(/"/g, '&quot;')}" placeholder="Enter value..." ${hideVal ? 'disabled' : ''} />`;
      return `
        <div class="adv-cond-row" draggable="true" data-cid="${it.id}" data-gid="${g.id}">
          <span class="adv-drag-grip" title="Drag to reorder or move between groups">⋮⋮</span>
          ${
            idx === 0
              ? `<span class="adv-conn-pill">WHERE</span>`
              : `<select class="adv-conn-pill adv-inline-logic ${g.logic === 'OR' ? 'or' : 'and'}" data-gid="${g.id}" title="Switch group operator between AND / OR" style="cursor:pointer;border:none;font-weight:700;padding:2px 6px;width:auto;"><option value="AND" ${g.logic === 'AND' ? 'selected' : ''}>AND</option><option value="OR" ${g.logic === 'OR' ? 'selected' : ''}>OR</option></select>`
          }
          <select class="adv-field-sel" data-cid="${it.id}">
            ${ADV_FIELD_CATALOG.map((opt) => `<option value="${opt.key}" ${opt.key === it.field ? 'selected' : ''}>${opt.label}</option>`).join('')}
          </select>
          <select class="adv-op-sel" data-cid="${it.id}">
            ${ops.map(([k, lbl]) => `<option value="${k}" ${k === it.op ? 'selected' : ''}>${lbl}</option>`).join('')}
          </select>
          ${valControl}
          <button type="button" class="btn-ghost-sm adv-rm-cond" data-gid="${g.id}" data-cid="${it.id}" title="Remove condition" style="padding:2px 6px;">×</button>
        </div>`;
    })
    .join('');

  return `
    <div class="adv-bool-group ${depth > 0 ? 'nested' : ''} ${isActive ? 'active-target' : ''}" ${depth > 0 ? 'draggable="true"' : ''} data-gid="${g.id}">
      <div class="adv-group-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${depth > 0 ? `<span class="adv-drag-grip" title="Drag nested group">⋮⋮</span>` : ''}
          <strong style="font-size:11.5px;color:#334155;">${depth === 0 ? 'Root Group' : 'Nested Group ( )'}</strong>
          <select class="adv-grp-logic" data-gid="${g.id}" style="width:auto;padding:3px 7px;font-size:11.5px;">
            <option value="AND" ${g.logic === 'AND' ? 'selected' : ''}>Match ALL (AND)</option>
            <option value="OR" ${g.logic === 'OR' ? 'selected' : ''}>Match ANY (OR)</option>
          </select>
          <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;margin:0;cursor:pointer;">
            <input type="checkbox" class="adv-grp-neg" data-gid="${g.id}" ${g.negate ? 'checked' : ''} style="width:auto;" />
            <span>NOT (Exclude)</span>
          </label>
        </div>
        <div style="display:flex;gap:5px;">
          <button type="button" class="btn-ghost-sm adv-grp-add-c" data-gid="${g.id}" style="font-size:11px;">+ Row</button>
          ${depth > 0 ? `<button type="button" class="btn-ghost-sm adv-grp-rm" data-gid="${g.id}" style="color:#b91c1c;font-size:11px;">Remove Group</button>` : ''}
        </div>
      </div>
      ${rowsHtml || `<div class="muted" style="font-size:11.5px;padding:4px 0;">Click a metadata field on the left or "+ Row" to add a condition.</div>`}
    </div>`;
}

function removeAdvItem(parent, targetId) {
  parent.items = parent.items.filter((it) => it.id !== targetId);
  parent.items.forEach((it) => {
    if (it.type === 'group') removeAdvItem(it, targetId);
  });
}

function findAdvCond(node, cid) {
  for (const it of node.items) {
    if (it.type === 'cond' && it.id === cid) return it;
    if (it.type === 'group') {
      const f = findAdvCond(it, cid);
      if (f) return f;
    }
  }
  return null;
}

function updateAdvQueryPreview() {
  const expr = formatAdvGroupExpr(advDraftTree);
  if ($('adv-query-preview')) $('adv-query-preview').textContent = expr || '(All published documents)';
}

async function previewAdvHitCount() {
  const badge = $('adv-live-hit-badge');
  if (badge) badge.textContent = 'Counting...';
  const params = new URLSearchParams();
  if (state.activeMatterCode) params.set('matter_code', state.activeMatterCode);
  params.set('published_only', 'true');
  try {
    const pool = await api(`/api/documents?${params.toString()}`);
    let matched = pool.filter((d) => evalAdvGroup(advDraftTree, d));
    if ($('adv-include-family')?.checked) {
      const fams = new Set(matched.map((d) => d.family_id).filter(Boolean));
      matched = pool.filter((d) => fams.has(d.family_id));
    }
    if (badge) badge.textContent = `${matched.length.toLocaleString()} of ${pool.length.toLocaleString()} docs match`;
  } catch {
    if (badge) badge.textContent = 'Ready';
  }
}

function extractAdvItem(parent, targetId) {
  for (let i = 0; i < parent.items.length; i++) {
    if (parent.items[i].id === targetId) {
      return parent.items.splice(i, 1)[0];
    }
    if (parent.items[i].type === 'group') {
      const found = extractAdvItem(parent.items[i], targetId);
      if (found) return found;
    }
  }
  return null;
}

function groupContainsId(group, id) {
  if (!group || group.type !== 'group') return false;
  if (group.id === id) return true;
  return group.items.some((it) => it.id === id || (it.type === 'group' && groupContainsId(it, id)));
}

function renderAdvBuilderCanvas() {
  const canvas = $('adv-groups-canvas');
  if (!canvas) return;
  canvas.innerHTML = renderAdvGroupHtml(advDraftTree, 0);
  updateAdvQueryPreview();

  const clearDropMarks = () => canvas.querySelectorAll('.adv-drop-over').forEach((n) => n.classList.remove('adv-drop-over'));

  // Dragging condition rows
  canvas.querySelectorAll('.adv-cond-row').forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      if (e.target.closest('input, select, button')) { e.preventDefault(); return; }
      e.stopPropagation();
      row.classList.add('adv-dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-tracer-adv', JSON.stringify({ kind: 'item', id: row.dataset.cid }));
    });
    row.addEventListener('dragend', () => { row.classList.remove('adv-dragging'); clearDropMarks(); });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropMarks();
      row.classList.add('adv-drop-over');
    });
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropMarks();
      let payload;
      try { payload = JSON.parse(e.dataTransfer.getData('application/x-tracer-adv') || 'null'); } catch { return; }
      if (!payload) return;
      const targetGroup = findAdvGroup(advDraftTree, row.dataset.gid);
      if (!targetGroup) return;
      if (payload.kind === 'palette') {
        const idx = targetGroup.items.findIndex((x) => x.id === row.dataset.cid);
        targetGroup.items.splice(idx >= 0 ? idx : targetGroup.items.length, 0, newAdvCondition(payload.field));
        renderAdvBuilderCanvas();
      } else if (payload.kind === 'item' && payload.id !== row.dataset.cid) {
        const moving = findAdvGroup(advDraftTree, payload.id);
        if (moving && groupContainsId(moving, targetGroup.id)) return;
        const extracted = extractAdvItem(advDraftTree, payload.id);
        if (!extracted) return;
        const idx = targetGroup.items.findIndex((x) => x.id === row.dataset.cid);
        targetGroup.items.splice(idx >= 0 ? idx : targetGroup.items.length, 0, extracted);
        renderAdvBuilderCanvas();
      }
    });
  });

  // Dragging & dropping onto Boolean groups
  canvas.querySelectorAll('.adv-bool-group').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      advActiveGroupId = el.dataset.gid;
      canvas.querySelectorAll('.adv-bool-group').forEach((g) => g.classList.toggle('active-target', g.dataset.gid === advActiveGroupId));
    });
    if (el.getAttribute('draggable') === 'true') {
      el.addEventListener('dragstart', (e) => {
        if (e.target.closest('input, select, button, .adv-cond-row')) return;
        e.stopPropagation();
        el.classList.add('adv-dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-tracer-adv', JSON.stringify({ kind: 'item', id: el.dataset.gid }));
      });
      el.addEventListener('dragend', () => { el.classList.remove('adv-dragging'); clearDropMarks(); });
    }
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropMarks();
      el.classList.add('adv-drop-over');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearDropMarks();
      let payload;
      try { payload = JSON.parse(e.dataTransfer.getData('application/x-tracer-adv') || 'null'); } catch { return; }
      if (!payload) return;
      const targetGroup = findAdvGroup(advDraftTree, el.dataset.gid);
      if (!targetGroup) return;
      if (payload.kind === 'palette') {
        targetGroup.items.push(newAdvCondition(payload.field));
        advActiveGroupId = targetGroup.id;
        renderAdvBuilderCanvas();
      } else if (payload.kind === 'item' && payload.id !== targetGroup.id) {
        const moving = findAdvGroup(advDraftTree, payload.id);
        if (moving && groupContainsId(moving, targetGroup.id)) return;
        const extracted = extractAdvItem(advDraftTree, payload.id);
        if (!extracted) return;
        targetGroup.items.push(extracted);
        advActiveGroupId = targetGroup.id;
        renderAdvBuilderCanvas();
      }
    });
  });
  canvas.querySelectorAll('.adv-grp-logic').forEach((sel) => {
    sel.addEventListener('change', () => {
      const g = findAdvGroup(advDraftTree, sel.dataset.gid);
      if (g) { g.logic = sel.value; renderAdvBuilderCanvas(); }
    });
  });
  canvas.querySelectorAll('.adv-grp-neg').forEach((cb) => {
    cb.addEventListener('change', () => {
      const g = findAdvGroup(advDraftTree, cb.dataset.gid);
      if (g) { g.negate = cb.checked; updateAdvQueryPreview(); }
    });
  });
  canvas.querySelectorAll('.adv-grp-add-c').forEach((btn) => {
    btn.addEventListener('click', () => {
      const g = findAdvGroup(advDraftTree, btn.dataset.gid);
      if (g) { g.items.push(newAdvCondition('full_text')); advActiveGroupId = g.id; renderAdvBuilderCanvas(); }
    });
  });
  canvas.querySelectorAll('.adv-grp-rm').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeAdvItem(advDraftTree, btn.dataset.gid);
      if (advActiveGroupId === btn.dataset.gid) advActiveGroupId = advDraftTree.id;
      renderAdvBuilderCanvas();
    });
  });
  canvas.querySelectorAll('.adv-rm-cond').forEach((btn) => {
    btn.addEventListener('click', () => {
      removeAdvItem(advDraftTree, btn.dataset.cid);
      renderAdvBuilderCanvas();
    });
  });
  canvas.querySelectorAll('.adv-field-sel').forEach((sel) => {
    sel.addEventListener('change', () => {
      const c = findAdvCond(advDraftTree, sel.dataset.cid);
      if (c) {
        const f = ADV_FIELD_CATALOG.find((x) => x.key === sel.value) || ADV_FIELD_CATALOG[0];
        c.field = f.key;
        c.op = opsForKind(f.kind)[0][0];
        c.value = f.options ? f.options[0] : '';
        renderAdvBuilderCanvas();
      }
    });
  });
  canvas.querySelectorAll('.adv-op-sel').forEach((sel) => {
    sel.addEventListener('change', () => {
      const c = findAdvCond(advDraftTree, sel.dataset.cid);
      if (c) { c.op = sel.value; renderAdvBuilderCanvas(); }
    });
  });
  canvas.querySelectorAll('.adv-val-inp').forEach((inp) => {
    const sync = () => {
      const c = findAdvCond(advDraftTree, inp.dataset.cid);
      if (c) { c.value = inp.value; updateAdvQueryPreview(); }
    };
    inp.addEventListener('input', sync);
    inp.addEventListener('change', sync);
  });
}

$('adv-palette-filter')?.addEventListener('input', renderAdvFieldPalette);
$('left-search-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadDocuments().then(() => {
    if (state.selectedDoc) renderDocumentPreview();
  });
});

$('close-save-search-modal')?.addEventListener('click', closeSaveSearchModal);
$('cancel-save-search-btn')?.addEventListener('click', closeSaveSearchModal);
$('save-search-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = ($('save-search-name-input')?.value || '').trim();
  if (!name || !pendingSaveSearchPayload) return;
  const desc = ($('save-search-desc-input')?.value || '').trim();
  const rawPath = ($('save-search-path-input')?.value ?? 'Shared/Team').trim();
  const folderPath = rawPath === '/' || rawPath === '' ? '' : normalizeSavedPath(rawPath);
  const scopeBtn = document.querySelector('#save-search-scope-seg button[aria-pressed="true"]');
  const scope = scopeBtn?.dataset.s || (/^private\b/i.test(folderPath) ? 'mine' : 'shared');
  const dynamicFolder = Boolean($('save-search-dyn-input')?.checked);
  const owner = savedSearchOwner(null);
  state.savedSearches.unshift({
    name,
    desc,
    folderPath,
    scope,
    dynamicFolder,
    owner,
    lastRun: 'Today',
    navPath: `${state.activeMatterCode || 'Matter'} / Review / ${folderPath}`,
    ...pendingSaveSearchPayload,
  });
  state.savedOpenFolders = state.savedOpenFolders || new Set();
  const segs = folderPath.split('/');
  for (let i = 1; i <= segs.length; i++) state.savedOpenFolders.add(segs.slice(0, i).join('/'));
  state.selectedSavedIdx = 0;
  persistSavedSearches();
  renderSavedSearches();
  closeSaveSearchModal();
  showSavedSearchToast(`Saved search "${name}"`);
});

$('open-adv-search-modal')?.addEventListener('click', () => {
  renderAdvFieldPalette();
  renderAdvBuilderCanvas();
  previewAdvHitCount();
  $('adv-search-modal')?.classList.remove('hidden');
});
$('close-adv-search-modal')?.addEventListener('click', () => $('adv-search-modal')?.classList.add('hidden'));
$('adv-add-cond-btn')?.addEventListener('click', () => {
  const target = findAdvGroup(advDraftTree, advActiveGroupId) || advDraftTree;
  target.items.push(newAdvCondition('full_text'));
  renderAdvBuilderCanvas();
});
$('adv-add-group-btn')?.addEventListener('click', () => {
  const target = findAdvGroup(advDraftTree, advActiveGroupId) || advDraftTree;
  const sub = newAdvGroup('OR');
  target.items.push(sub);
  advActiveGroupId = sub.id;
  renderAdvBuilderCanvas();
});
$('adv-preview-count-btn')?.addEventListener('click', previewAdvHitCount);
$('adv-reset-btn')?.addEventListener('click', () => {
  advDraftTree = newAdvGroup('AND');
  advActiveGroupId = advDraftTree.id;
  state.advSearchTree = null;
  state.advIncludeFamily = false;
  if ($('adv-include-family')) $('adv-include-family').checked = false;
  renderAdvBuilderCanvas();
  previewAdvHitCount();
  loadDocuments();
});
$('adv-run-search-btn')?.addEventListener('click', () => {
  const expr = formatAdvGroupExpr(advDraftTree);
  state.advSearchTree = expr ? JSON.parse(JSON.stringify(advDraftTree)) : null;
  state.advIncludeFamily = Boolean($('adv-include-family')?.checked);
  $('adv-search-modal')?.classList.add('hidden');
  loadDocuments();
});
$('adv-save-search-btn')?.addEventListener('click', () => {
  const expr = formatAdvGroupExpr(advDraftTree);
  openSaveSearchModal({
    advTree: advDraftTree,
    expr,
    defaultName: expr ? expr.slice(0, 40) : 'Custom Boolean Search',
  });
});

$('matters-filter')?.addEventListener('input', renderMattersDirectory);
$('matters-filter-clear')?.addEventListener('click', () => {
  $('matters-filter').value = '';
  renderMattersDirectory();
  $('matters-filter').focus();
});
$('matters-grid')?.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...document.querySelectorAll('#matters-grid .matter-item-btn')];
  const i = items.findIndex((b) => b === document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const next = items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
  next?.click();
});
document.querySelectorAll('.matters-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.matters-tab').forEach((t) => {
      t.classList.remove('is-active');
      t.setAttribute('aria-selected', 'false');
    });
    tab.classList.add('is-active');
    tab.setAttribute('aria-selected', 'true');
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
$('open-new-matter').addEventListener('click', showNewMatterPage);
let creatingMatter = false;
$('submit-matter-mockup').addEventListener('click', async () => {
  if (creatingMatter) return;
  const banner = $('nm-mockup-banner');
  const name = $('nm-name').value.trim();
  const client = $('nm-client').value.trim();
  const leadCounsel = $('nm-counsel').value.trim();
  const rawPrefix = ($('nm-bates').value.trim() || 'TRCR').replace(/[-_]\d+$/, '').replace(/\s+/g, '');

  if (!name) {
    banner.textContent = 'Please enter a Matter Name.';
    banner.classList.remove('hidden');
    banner.classList.add('err');
    return;
  }
  if (!client) {
    banner.textContent = 'Please enter a Client Organization.';
    banner.classList.remove('hidden');
    banner.classList.add('err');
    return;
  }
  if (!leadCounsel) {
    banner.textContent = 'Please enter a Lead Counsel / Case Manager.';
    banner.classList.remove('hidden');
    banner.classList.add('err');
    return;
  }

  creatingMatter = true;
  $('submit-matter-mockup').disabled = true;
  banner.classList.remove('hidden', 'err');
  banner.textContent = 'Provisioning matter vault & syncing initial ingestion ticket with Tracer Desk...';
  try {
    const res = await api('/api/matters', {
      method: 'POST',
      body: JSON.stringify({
        name,
        client,
        matter_type: $('nm-type').value,
        lead_counsel: leadCounsel,
        docket_ref: $('nm-docket').value.trim(),
        bates_prefix: rawPrefix || 'TRCR',
        dedupe_scope: $('nm-dedup').value.includes('Custodian')
          ? 'CUSTODIAL'
          : $('nm-dedup').value.includes('No')
          ? 'NONE'
          : 'GLOBAL',
        default_timezone: $('nm-tz').value,
        ocr_mode: $('nm-ocr').value,
        export_format: $('nm-export').value,
        retention_policy: $('nm-retention').value,
      }),
    });
    const m = res.matter;
    setMatterEcaEnabled(m.matter_code, Boolean($('nm-enable-eca')?.checked));
    if ($('nm-enable-eca')) $('nm-enable-eca').checked = false;
    if (res.initial_ticket_id) {
      $('ing-ticket').value = res.initial_ticket_id;
      $('ov-ticket').value = res.initial_ticket_id;
    }
    $('nm-name').value = '';
    $('nm-client').value = '';
    $('nm-counsel').value = '';
    $('nm-docket').value = '';
    await openMatterWorkspace(m.matter_code, m.name, m.bates_prefix, 'ingest');
  } catch (err) {
    banner.classList.add('err');
    banner.textContent = err.message;
  } finally {
    creatingMatter = false;
    $('submit-matter-mockup').disabled = false;
  }
});
$('open-desk-btn').addEventListener('click', () => {
  if (!userHasDeskScope(state.user)) return;
  window.open(siblingUrl('desk'), 'tracer_desk');
});
$('open-drop-btn')?.addEventListener('click', () => {
  window.open(siblingUrl('drop'), 'tracer_drop');
});

$('clear-filters').addEventListener('click', () => {
  if ($('left-search-q')) $('left-search-q').value = '';
  if ($('meta-narrow-input')) $('meta-narrow-input').value = '';
  state.advSearchTree = null;
  state.activeCustodian = '';
  state.activeFileExt = '';
  state.activeDateFilter = '';
  state.activeOcrFilter = '';
  state.activeProcessingFilter = '';
  state.activeProdFilter = '';
  state.activeReviewStatus = '';
  state.activePrivilege = '';
  state.activeSavedTagFilter = '';
  state.advFilters = { author: '', batesSubj: '', resp: '', minBytes: '', maxBytes: '', exclude: '' };
  loadDocuments().then(() => {
    if (state.selectedDoc) renderDocumentPreview();
  });
});

// Job IDs are plain numbers (1058). Tolerate a "#" or the word "job" and stray spaces.
function shownJobId(id) { return String(id || ''); }

function normalizeJobId(raw) {
  const m = String(raw || '').trim().match(/^(?:job\s*)?#?\s*(\d+)$/i);
  return m ? m[1] : String(raw || '').trim();
}

$('ing-ticket')?.addEventListener('blur', (e) => {
  e.target.value = normalizeJobId(e.target.value);
});

$('ingest-from-drop-btn')?.addEventListener('click', async () => {
  const dropId = $('ing-drop-id').value.trim();
  const ticketId = normalizeJobId($('ing-ticket').value);
  const matterCode = $('ing-matter').value.trim();
  const custodian = $('ing-custodian').value.trim();
  const banner = $('ingest-status');
  banner.classList.remove('hidden', 'err');

  if (!dropId) {
    banner.classList.add('err');
    banner.textContent = 'Enter a Tracer Drop ID (e.g., DROP-2026-0001) to pull from staging.';
    return;
  }
  if (!custodian) {
    banner.classList.add('err');
    banner.textContent = 'Custodian is required before pulling a staged drop into the vault.';
    return;
  }
  connectLogWebSocket();
  banner.textContent = `Pulling ${dropId}/01_PREP_WORKSPACE under ${ticketId} and running 9-stage Rust ingestion...`;
  try {
    const res = await api('/api/ingest/from-drop', {
      method: 'POST',
      body: JSON.stringify({
        drop_id: dropId,
        ticket_id: ticketId,
        matter_code: matterCode,
        custodian,
        denist_enabled: $('ing-denist').value !== 'false',
        dedupe_scope: $('ing-dedupe').value,
        control_prefix: $('ing-prefix').value.trim() || 'CUST01',
      }),
    });
    banner.textContent = `Ingested ${dropId} -> Batch ${res.batch.batch_id}: ${res.batch.documents_processed} processed, ${res.batch.documents_deduplicated} deduped, ${res.batch.documents_denisted} de-NISTed, ${res.batch.exceptions_quarantined} quarantined. Zero-PII billing receipt pushed to Tracer Desk (${ticketId}).`;
    await refreshAll();
  } catch (err) {
    banner.classList.add('err');
    banner.textContent = err.message;
  }
});

$('ingest-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const banner = $('ingest-status');
  banner.classList.remove('hidden', 'err');
  banner.textContent = 'Validating Ticket ID with Tracer Desk & queueing Rust worker...';

  // The server takes one custodian per job, so files assigned to different custodians go as separate jobs.
  const ticketId = normalizeJobId($('ing-ticket').value);
  $('ing-ticket').value = ticketId;
  const defaultCustodian = $('ing-custodian').value.trim();
  const chosen = Array.from($('ing-files').files);
  const perFile = _stagedIngestRows.length === chosen.length ? _stagedIngestRows : [];
  const groups = new Map();
  chosen.forEach((file, i) => {
    const who = (perFile[i]?.custodian || '').trim() || defaultCustodian;
    if (!groups.has(who)) groups.set(who, []);
    groups.get(who).push(file);
  });
  connectLogWebSocket();

  try {
    let n = 0;
    for (const [who, groupFiles] of groups) {
      n += 1;
      const fd = new FormData();
      fd.append('ticket_id', ticketId);
      fd.append('matter_code', $('ing-matter').value.trim());
      fd.append('custodian', who);
      fd.append('control_prefix', $('ing-prefix').value.trim() || 'CUST01');
      fd.append('dedupe_scope', $('ing-dedupe').value);
      fd.append('denist_enabled', $('ing-denist').value);
      for (const file of groupFiles) fd.append('files', file);
      const label = groups.size > 1 ? `Custodian ${n} of ${groups.size} (${who}): ` : '';
      const job = await api('/api/ingest', { method: 'POST', body: fd });
      const poll = async () => {
        const current = await api(`/api/jobs/${job.job_id}`);
        banner.textContent = `${label}[${current.job_id}] ${current.status} (${current.progress_pct}%) - ${current.message}`;
        if (current.progress_pct < 100) {
          await new Promise((r) => setTimeout(r, 400));
          await poll();
        }
      };
      await poll();
    }
    await refreshAll();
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
        matter_code: state.activeMatterCode,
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

if (state.token) bootAuthenticated(true);

// Matter Admin Sub-Tabs, Tag Tree, Exclusionary Rules & Review Workflows (per-matter persisted)
function matterAdminKey(suffix) {
  return `tracer_madmin_${state.activeMatterCode || 'default'}_${suffix}`;
}

const DEFAULT_MATTER_TAGS = [
  { group: '', label: 'Hot Document' },
  { group: '', label: 'Key Evidence' },
  { group: '', label: 'Damages / Financial' },
  { group: '', label: 'Confidential — AEO' },
  { group: '', label: 'Needs Further Review' },
];

const _reviewCollapsedFolders = new Set();

function getMatterTagFolders() {
  try {
    const raw = JSON.parse(matterSettingRaw('tag_folders') || 'null');
    if (Array.isArray(raw)) return raw;
  } catch {}
  return [];
}

function saveMatterTagFolders(folders) {
  try {
    matterSettingStoreRaw('tag_folders', JSON.stringify(folders));
  } catch {}
}

// Saved-search folder paths read like file paths: no spaces around the slashes ("Shared/Team").
// Undefined/null defaults to "Shared/Team" for legacy items, while "/" or "" means top-level root.
function normalizeSavedPath(raw) {
  if (raw === undefined || raw === null) return 'Shared/Team';
  const trimmed = String(raw).trim();
  if (trimmed === '' || trimmed === '/' || /^\(top level\)$/i.test(trimmed)) return '';
  return trimmed.split('/').map((x) => x.trim()).filter(Boolean).join('/');
}

function getFolderPathLabel(folder, folders) {
  const parts = [folder.name];
  let cur = folder;
  let guard = 0;
  while (cur.parentId && guard < 6) {
    const p = folders.find((f) => f.id === cur.parentId);
    if (!p) break;
    parts.unshift(p.name);
    cur = p;
    guard++;
  }
  return parts.join(' › ');
}

function populateTagFolderSelects() {
  const folders = getMatterTagFolders();
  const parentSel = $('admin-folder-parent');
  const groupSel = $('admin-tag-group');
  const prevParent = parentSel?.value || '';
  const prevGroup = groupSel?.value || '';
  if (parentSel) {
    parentSel.innerHTML =
      `<option value="">Top-Level Folder</option>` +
      folders
        .map((f) => `<option value="${f.id.replace(/"/g, '&quot;')}">${getFolderPathLabel(f, folders).replace(/</g, '&lt;')}</option>`)
        .join('');
    if (folders.some((f) => f.id === prevParent)) parentSel.value = prevParent;
  }
  if (groupSel) {
    groupSel.innerHTML =
      `<option value="">No Folder (Top-Level Tag)</option>` +
      folders
        .map((f) => `<option value="${f.name.replace(/"/g, '&quot;')}">${getFolderPathLabel(f, folders).replace(/</g, '&lt;')}</option>`)
        .join('');
    if (folders.some((f) => f.name === prevGroup)) groupSel.value = prevGroup;
  }
}

function getMatterTagObjects() {
  try {
    const raw = JSON.parse(matterSettingRaw('tags') || 'null');
    if (Array.isArray(raw)) return raw;
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_MATTER_TAGS));
}

function updateReviewFolderSelectionBadges(listEl) {
  if (!listEl) return;
  listEl.querySelectorAll('.tag-folder-node').forEach((node) => {
    const cnt = node.querySelectorAll('input[type="checkbox"]:checked').length;
    const badge = node.querySelector(':scope > .tag-folder-hdr .tag-folder-selcnt');
    if (badge) {
      badge.textContent = cnt ? `${cnt} selected` : '';
      badge.style.display = cnt ? 'inline-block' : 'none';
    }
  });
}

function syncReviewIssueTagsForMatter() {
  const listEl = $('issue-tags-list');
  if (!listEl) return;
  const currentlyChecked = new Set(
    Array.from(listEl.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value)
  );
  const tags = getMatterTagObjects();
  const folders = getMatterTagFolders();
  const q = String($('coding-tag-search')?.value || '').trim().toLowerCase();

  const renderFolderBranch = (parentId, depth) => {
    const childFolders = folders.filter((f) => (f.parentId || '') === (parentId || ''));
    return childFolders
      .map((f) => {
        const directTags = tags.filter((t) => String(t.group || '').toLowerCase() === f.name.toLowerCase());
        const nestedHtml = renderFolderBranch(f.id, depth + 1);
        const hasDescendantContent = directTags.length > 0 || nestedHtml.trim().length > 0;
        if (!hasDescendantContent) return '';
        const collapsed = !q && _reviewCollapsedFolders.has(f.id);
        const tagsHtml = directTags
          .map((t) => {
            const safeVal = t.label.replace(/"/g, '&quot;');
            const safeTxt = t.label.replace(/</g, '&lt;');
            const safeGrp = (t.group || '').replace(/"/g, '&quot;');
            return `<label class="tag-check" style="margin-left:4px;" title="${safeGrp} › ${safeVal}"><input type="checkbox" value="${safeVal}" ${currentlyChecked.has(t.label) ? 'checked' : ''} /> <span>${safeTxt}</span></label>`;
          })
          .join('');
        return `<div class="tag-folder-node" data-folder-id="${f.id.replace(/"/g, '&quot;')}" style="margin-left:${depth * 10}px;margin-bottom:4px;">
          <button type="button" class="tag-folder-hdr" data-toggle-folder="${f.id.replace(/"/g, '&quot;')}" style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 7px;border:1px solid #e2e8f0;border-radius:6px;background:#f8fafc;color:#0f172a;font-size:11.5px;font-weight:700;cursor:pointer;text-align:left;">
            <span style="display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
              <span class="tag-folder-caret" style="font-size:10px;color:#64748b;width:10px;display:inline-block;">${collapsed ? '&#9656;' : '&#9662;'}</span>
              <span>${f.name.replace(/</g, '&lt;')}</span>
            </span>
            <span class="tag-folder-selcnt" style="display:none;font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px;background:#dbeafe;color:#1d4ed8;flex-shrink:0;"></span>
          </button>
          <div class="tag-folder-children" style="${collapsed ? 'display:none;' : 'display:flex;flex-direction:column;gap:2px;'}padding:4px 0 2px 12px;border-left:2px solid #e2e8f0;margin-left:9px;margin-top:2px;">
            ${nestedHtml}
            ${tagsHtml}
          </div>
        </div>`;
      })
      .join('');
  };

  // Top-level / ungrouped tags render cleanly outside folders
  const folderNames = new Set(folders.map((f) => f.name.toLowerCase()));
  const ungroupedHtml = tags
    .filter((t) => !folderNames.has(String(t.group || '').toLowerCase()))
    .map(
      (t) => `<label class="tag-check" title="${(t.label || '').replace(/"/g, '&quot;')}"><input type="checkbox" value="${t.label.replace(/"/g, '&quot;')}" ${currentlyChecked.has(t.label) ? 'checked' : ''} /> <span>${t.label.replace(/</g, '&lt;')}</span></label>`
    )
    .join('');

  listEl.innerHTML = renderFolderBranch('', 0) + ungroupedHtml;

  listEl.querySelectorAll('.tag-folder-hdr').forEach((hdr) => {
    hdr.addEventListener('click', () => {
      const fid = hdr.dataset.toggleFolder;
      const node = hdr.closest('.tag-folder-node');
      const body = node?.querySelector(':scope > .tag-folder-children');
      const caret = hdr.querySelector('.tag-folder-caret');
      if (!body) return;
      const isNowHidden = body.style.display !== 'none';
      body.style.display = isNowHidden ? 'none' : 'flex';
      if (!isNowHidden) body.style.flexDirection = 'column';
      if (caret) caret.innerHTML = isNowHidden ? '&#9656;' : '&#9662;';
      if (isNowHidden) _reviewCollapsedFolders.add(fid);
      else _reviewCollapsedFolders.delete(fid);
    });
  });

  if (q) {
    applyReviewTagSearchFilter(q);
  }
  updateReviewFolderSelectionBadges(listEl);
}

function applyReviewTagSearchFilter(qRaw) {
  const listEl = $('issue-tags-list');
  if (!listEl) return;
  const q = String(qRaw || '').trim().toLowerCase();
  listEl.querySelectorAll('.tag-check').forEach((lbl) => {
    const txt = `${lbl.textContent || ''} ${lbl.title || ''}`.toLowerCase();
    lbl.style.display = !q || txt.includes(q) ? '' : 'none';
  });
  const nodes = Array.from(listEl.querySelectorAll('.tag-folder-node')).reverse();
  nodes.forEach((node) => {
    const body = node.querySelector(':scope > .tag-folder-children');
    const caret = node.querySelector(':scope > .tag-folder-hdr .tag-folder-caret');
    if (!q) {
      node.style.display = '';
      const fid = node.dataset.folderId;
      const collapsed = _reviewCollapsedFolders.has(fid);
      if (body) body.style.display = collapsed ? 'none' : 'flex';
      if (caret) caret.innerHTML = collapsed ? '&#9656;' : '&#9662;';
      return;
    }
    const hasVisibleTag = Array.from(node.querySelectorAll('.tag-check')).some((l) => l.style.display !== 'none');
    node.style.display = hasVisibleTag ? '' : 'none';
    if (hasVisibleTag && body) {
      body.style.display = 'flex';
      if (caret) caret.innerHTML = '&#9662;';
    }
  });
}

function showTagTreeFeedback(msg, isError = false) {
  let banner = $('admin-tag-tree-msg');
  if (!banner) {
    const list = $('admin-tag-tree-list');
    if (!list || !list.parentElement) return;
    banner = document.createElement('div');
    banner.id = 'admin-tag-tree-msg';
    list.parentElement.insertBefore(banner, list);
  }
  if (!msg) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = 'block';
  banner.style.marginBottom = '10px';
  banner.style.padding = '8px 12px';
  banner.style.borderRadius = '8px';
  banner.style.fontSize = '12px';
  banner.style.fontWeight = '600';
  banner.style.background = isError ? '#fef2f2' : '#ecfdf5';
  banner.style.border = isError ? '1px solid #fecaca' : '1px solid #a7f3d0';
  banner.style.color = isError ? '#b91c1c' : '#047857';
  banner.textContent = msg;
}

function renderMatterTagTree() {
  populateTagFolderSelects();
  if (typeof populateTagLogicDropdowns === 'function') populateTagLogicDropdowns();
  const box = $('admin-tag-tree-list');
  if (!box) return;
  const tags = getMatterTagObjects();
  const folders = getMatterTagFolders();
  const folderNames = new Set(folders.map((f) => f.name.toLowerCase()));

  const folderSvg = (color) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  const tagSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#059669" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>`;
  const penSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`;
  const trashSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
  const upSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`;
  const downSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
  const gripSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>`;
  const iconBtnStyle = 'border:none;background:transparent;color:#94a3b8;padding:4px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;';

  const isDescendantFolder = (candidateId, ancestorId) => {
    let cur = folders.find((x) => x.id === candidateId);
    let guard = 0;
    while (cur && cur.parentId && guard < 10) {
      if (cur.parentId === ancestorId) return true;
      cur = folders.find((x) => x.id === cur.parentId);
      guard++;
    }
    return false;
  };

  const renderMoveSelect = (currentGroup, idx) => {
    const curL = String(currentGroup || '').toLowerCase();
    const opts = [
      `<option value="" ${!folderNames.has(curL) ? 'selected' : ''}>Top-Level</option>`,
      ...folders.map(
        (fl) =>
          `<option value="${fl.name.replace(/"/g, '&quot;')}" ${fl.name.toLowerCase() === curL ? 'selected' : ''}>${getFolderPathLabel(fl, folders).replace(/</g, '&lt;')}</option>`
      ),
    ].join('');
    return `<select data-move-mtag="${idx}" title="Move tag to folder" style="margin:0;padding:3px 6px;font-size:11px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#334155;max-width:165px;">${opts}</select>`;
  };

  const renderTagRow = (t, idx) => `
    <div class="col-cfg-row tag-row-drop" data-drag-kind="tag" data-drag-idx="${idx}" data-tag-idx="${idx}" style="margin:0;padding:6px 10px;cursor:grab;user-select:none;touch-action:none;transition:border-color 0.12s ease,background 0.12s ease;">
      <span style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:#1e293b;min-width:0;">
        <span style="color:#94a3b8;display:inline-flex;" title="Drag tag to reorder or drop into another folder">${gripSvg}</span>
        ${tagSvg}
        <span class="tag-label-text" data-tag-label-idx="${idx}">${t.label.replace(/</g, '&lt;')}</span>
        <button type="button" data-rename-mtag="${idx}" title="Rename tag" aria-label="Rename tag" style="${iconBtnStyle}padding:2px;" onmouseover="this.style.color='#2563eb';this.style.background='#eff6ff'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${penSvg}</button>
      </span>
      <div style="display:inline-flex;align-items:center;gap:4px;flex-shrink:0;">
        ${renderMoveSelect(t.group, idx)}
        <button type="button" data-up-mtag="${idx}" title="Move tag up" aria-label="Move tag up" style="${iconBtnStyle}" onmouseover="this.style.color='#0f172a';this.style.background='#f1f5f9'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${upSvg}</button>
        <button type="button" data-down-mtag="${idx}" title="Move tag down" aria-label="Move tag down" style="${iconBtnStyle}" onmouseover="this.style.color='#0f172a';this.style.background='#f1f5f9'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${downSvg}</button>
        <button type="button" data-rm-mtag="${idx}" title="Delete tag" aria-label="Delete tag" style="${iconBtnStyle}" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
      </div>
    </div>`;

  const renderAdminBranch = (parentId, depth) => {
    const childFolders = folders.filter((f) => (f.parentId || '') === (parentId || ''));
    return childFolders
      .map((f) => {
        const fIdx = folders.findIndex((x) => x.id === f.id);
        const directTags = tags
          .map((t, idx) => ({ t, idx }))
          .filter(({ t }) => String(t.group || '').toLowerCase() === f.name.toLowerCase());
        const nestedHtml = renderAdminBranch(f.id, depth + 1);
        const fColor = depth === 0 ? '#d97706' : '#2563eb';
        return `
          <div class="tag-drop-zone" data-drop-folder-id="${f.id.replace(/"/g, '&quot;')}" data-drop-folder="${f.name.replace(/"/g, '&quot;')}" style="margin-left:${depth * 18}px;border:1.5px solid #cbd5e1;border-radius:9px;background:#ffffff;overflow:hidden;transition:border-color 0.12s ease,box-shadow 0.12s ease;">
            <div class="folder-drag-handle" data-drag-kind="folder" data-drag-folder-id="${f.id.replace(/"/g, '&quot;')}" data-drag-idx="${fIdx}" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;background:${depth === 0 ? '#fffbeb' : '#eff6ff'};border-bottom:1px solid #e2e8f0;cursor:grab;user-select:none;touch-action:none;">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                <span style="color:#94a3b8;display:inline-flex;" title="Drag folder to reorder or nest">${gripSvg}</span>
                ${folderSvg(fColor)}
                <strong class="folder-name-text" data-folder-name-id="${f.id.replace(/"/g, '&quot;')}" style="font-size:13px;color:#0f172a;">${f.name.replace(/</g, '&lt;')}</strong>
                <button type="button" data-rename-mfolder="${f.id.replace(/"/g, '&quot;')}" title="Rename folder" aria-label="Rename folder" style="${iconBtnStyle}padding:2px;" onmouseover="this.style.color='#2563eb';this.style.background='#dbeafe'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${penSvg}</button>
                <span class="muted" style="font-size:11px;">(${directTags.length} tag${directTags.length === 1 ? '' : 's'})</span>
              </div>
              <div style="display:inline-flex;align-items:center;gap:3px;">
                <button type="button" data-up-mfolder="${fIdx}" title="Move folder up" aria-label="Move folder up" style="${iconBtnStyle}" onmouseover="this.style.color='#0f172a';this.style.background='#e2e8f0'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${upSvg}</button>
                <button type="button" data-down-mfolder="${fIdx}" title="Move folder down" aria-label="Move folder down" style="${iconBtnStyle}" onmouseover="this.style.color='#0f172a';this.style.background='#e2e8f0'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${downSvg}</button>
                <button type="button" data-rm-mfolder="${f.id.replace(/"/g, '&quot;')}" title="Delete folder" aria-label="Delete folder" style="${iconBtnStyle}" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
              </div>
            </div>
            <div style="padding:8px 12px;display:flex;flex-direction:column;gap:6px;">
              ${nestedHtml}
              <div class="tag-list-container" data-list-folder="${f.name.replace(/"/g, '&quot;')}" data-list-folder-id="${f.id.replace(/"/g, '&quot;')}" style="display:flex;flex-direction:column;gap:6px;min-height:18px;">
                ${
                  directTags.length
                    ? directTags.map(({ t, idx }) => renderTagRow(t, idx)).join('')
                    : !nestedHtml
                    ? `<div class="muted tag-empty-hint" style="font-size:11.5px;padding:2px 4px;">Drop tags here or add a tag directly below.</div>`
                    : ''
                }
              </div>
              <div style="display:flex;gap:6px;margin-top:4px;padding-top:6px;border-top:1px dashed #e2e8f0;">
                <input type="text" class="inline-folder-tag-input" data-inline-folder="${f.name.replace(/"/g, '&quot;')}" placeholder="+ Add tag inside ${f.name.replace(/"/g, '&quot;')}..." style="flex:1;margin:0;padding:4px 8px;font-size:12px;border:1px solid #cbd5e1;border-radius:6px;" />
                <button type="button" class="btn-secondary btn-sm inline-folder-tag-btn" data-inline-folder="${f.name.replace(/"/g, '&quot;')}" style="padding:4px 10px;font-size:11.5px;">+ Add Tag</button>
              </div>
            </div>
          </div>`;
      })
      .join('');
  };

  const ungroupedTags = tags
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => !folderNames.has(String(t.group || '').toLowerCase()));
  const ungroupedHtml = `
    <div id="tag-top-level-zone" class="tag-drop-zone" data-drop-folder-id="" data-drop-folder="" style="border:1.5px dashed #cbd5e1;border-radius:9px;background:#f8fafc;overflow:hidden;transition:border-color 0.12s ease,box-shadow 0.12s ease;">
      <div style="padding:7px 12px;background:#f1f5f9;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:700;color:#475569;">Top-Level Tags (${ungroupedTags.length}) — Drop folders or tags here to pull them out of a folder</div>
      <div class="tag-list-container" data-list-folder="" data-list-folder-id="" style="padding:8px 12px;display:flex;flex-direction:column;gap:6px;min-height:28px;">
        ${
          ungroupedTags.length
            ? ungroupedTags.map(({ t, idx }) => renderTagRow(t, idx)).join('')
            : '<div class="muted tag-empty-hint" style="font-size:11.5px;padding:2px 4px;">No top-level ungrouped tags. Drag any tag or sub-folder here to move it to top level.</div>'
        }
      </div>
    </div>`;

  box.innerHTML = renderAdminBranch('', 0) + ungroupedHtml;

  // Inline "+ Add Tag" directly inside each folder (with duplicate collision warning!)
  const addTagInFolder = (folderName, inputEl) => {
    const lbl = (inputEl?.value || '').trim();
    if (!lbl) return;
    const existing = tags.find((t) => t.label.toLowerCase() === lbl.toLowerCase());
    if (existing) {
      const loc = existing.group ? `"${existing.group}"` : 'Top-Level';
      showTagTreeFeedback(`Duplicate tag: "${lbl}" already exists in ${loc}. Please use a different name.`, true);
      if (inputEl) {
        inputEl.style.borderColor = '#dc2626';
        inputEl.focus();
        inputEl.select();
      }
      return;
    }
    tags.push({ group: folderName, label: lbl });
    matterSettingStoreRaw('tags', JSON.stringify(tags));
    if (inputEl) inputEl.value = '';
    showTagTreeFeedback(`Added tag "${lbl}" inside "${folderName}".`, false);
    renderMatterTagTree();
    syncReviewIssueTagsForMatter();
  };
  box.querySelectorAll('.inline-folder-tag-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = btn.parentElement?.querySelector('.inline-folder-tag-input');
      addTagInFolder(btn.dataset.inlineFolder, inp);
    });
  });
  box.querySelectorAll('.inline-folder-tag-input').forEach((inp) => {
    inp.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addTagInFolder(inp.dataset.inlineFolder, inp);
      }
    });
  });

  // Inline Rename for Tags (pen icon -> inline input, Enter saves, Esc cancels)
  box.querySelectorAll('button[data-rename-mtag]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const idx = Number(btn.dataset.renameMtag);
      const t = tags[idx];
      if (!t) return;
      const span = box.querySelector(`.tag-label-text[data-tag-label-idx="${idx}"]`);
      if (!span) return;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = t.label;
      inp.style.cssText = 'margin:0;padding:2px 6px;font-size:12.5px;border:1.5px solid #2563eb;border-radius:5px;width:190px;';
      span.replaceWith(inp);
      btn.style.display = 'none';
      inp.focus();
      inp.select();
      const commit = () => {
        const nextName = inp.value.trim();
        if (!nextName || nextName === t.label) { renderMatterTagTree(); return; }
        const dup = tags.find((x, i) => i !== idx && x.label.toLowerCase() === nextName.toLowerCase());
        if (dup) {
          showTagTreeFeedback(`Duplicate tag: "${nextName}" already exists. Choose a different name.`, true);
          inp.style.borderColor = '#dc2626';
          inp.focus();
          return;
        }
        tags[idx].label = nextName;
        matterSettingStoreRaw('tags', JSON.stringify(tags));
        showTagTreeFeedback(`Renamed tag to "${nextName}".`, false);
        renderMatterTagTree();
        syncReviewIssueTagsForMatter();
      };
      inp.addEventListener('keydown', (ke) => {
        if (ke.key === 'Enter') { ke.preventDefault(); commit(); }
        if (ke.key === 'Escape') { ke.preventDefault(); renderMatterTagTree(); }
      });
      inp.addEventListener('blur', commit);
    });
  });

  // Inline Rename for Folders (pen icon -> inline input, updates all child tags' group)
  box.querySelectorAll('button[data-rename-mfolder]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const fid = btn.dataset.renameMfolder;
      const f = folders.find((x) => x.id === fid);
      if (!f) return;
      const el = box.querySelector(`.folder-name-text[data-folder-name-id="${fid}"]`);
      if (!el) return;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = f.name;
      inp.style.cssText = 'margin:0;padding:2px 6px;font-size:13px;font-weight:700;border:1.5px solid #2563eb;border-radius:5px;width:210px;';
      el.replaceWith(inp);
      btn.style.display = 'none';
      inp.focus();
      inp.select();
      const commit = () => {
        const nextName = inp.value.trim();
        if (!nextName || nextName === f.name) { renderMatterTagTree(); return; }
        const dup = folders.find((x) => x.id !== fid && x.name.toLowerCase() === nextName.toLowerCase());
        if (dup) {
          showTagTreeFeedback(`Duplicate folder: "${nextName}" already exists. Choose a different name.`, true);
          inp.style.borderColor = '#dc2626';
          inp.focus();
          return;
        }
        const oldName = f.name;
        f.name = nextName;
        tags.forEach((t) => {
          if (String(t.group || '').toLowerCase() === oldName.toLowerCase()) t.group = nextName;
        });
        saveMatterTagFolders(folders);
        matterSettingStoreRaw('tags', JSON.stringify(tags));
        showTagTreeFeedback(`Renamed folder "${oldName}" to "${nextName}".`, false);
        renderMatterTagTree();
        syncReviewIssueTagsForMatter();
      };
      inp.addEventListener('keydown', (ke) => {
        if (ke.key === 'Enter') { ke.preventDefault(); commit(); }
        if (ke.key === 'Escape') { ke.preventDefault(); renderMatterTagTree(); }
      });
      inp.addEventListener('blur', commit);
    });
  });

  // Premium Live-Sortable Pointer Drag & Drop (zero HTML5 phantom ghost, zero 'not-allowed' cursor, real-time FLIP sibling reflow)
  const flipTagRows = (mutateDom) => {
    const allRows = Array.from(box.querySelectorAll('.tag-row-drop'));
    const before = new Map(allRows.map((r) => [r, r.getBoundingClientRect().top]));
    mutateDom();
    allRows.forEach((r) => {
      if (r.style.display === 'none') return;
      const prev = before.get(r);
      if (prev === undefined) return;
      const delta = prev - r.getBoundingClientRect().top;
      if (Math.abs(delta) > 0.5) {
        r.style.transition = 'none';
        r.style.transform = `translateY(${delta}px)`;
        requestAnimationFrame(() => {
          r.style.transition = 'transform 150ms cubic-bezier(0.2, 0, 0, 1)';
          r.style.transform = '';
        });
      }
    });
  };

  const clearZoneHighlights = () => {
    box.querySelectorAll('.tag-drop-zone').forEach((z) => {
      z.style.borderColor = '#cbd5e1';
      z.style.boxShadow = 'none';
    });
  };

  box.querySelectorAll('[data-drag-kind]').forEach((handle) => {
    handle.addEventListener('pointerdown', (downEv) => {
      if (downEv.button !== 0) return;
      if (downEv.target.closest('button, select, input, option, textarea, a')) return;
      const kind = handle.dataset.dragKind;
      const dragIdx = Number(handle.dataset.dragIdx);
      const dragFolderId = handle.dataset.dragFolderId || '';
      const startX = downEv.clientX;
      const startY = downEv.clientY;
      let started = false;
      let ghost = null;
      let placeholder = null;
      let offsetX = 0;
      let offsetY = 0;
      let hoveredZone = null;

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!started) {
          if (Math.hypot(dx, dy) < 4) return;
          started = true;
          const rect = handle.getBoundingClientRect();
          offsetX = startX - rect.left;
          offsetY = startY - rect.top;

          ghost = handle.cloneNode(true);
          ghost.style.position = 'fixed';
          ghost.style.left = `${rect.left}px`;
          ghost.style.top = `${rect.top}px`;
          ghost.style.width = `${rect.width}px`;
          ghost.style.zIndex = '99999';
          ghost.style.pointerEvents = 'none';
          ghost.style.margin = '0';
          ghost.style.opacity = '0.96';
          ghost.style.background = kind === 'folder' ? '#fffbeb' : '#ffffff';
          ghost.style.border = '1.5px solid #2563eb';
          ghost.style.borderRadius = '8px';
          ghost.style.boxShadow = '0 14px 32px rgba(15, 23, 42, 0.20), 0 4px 10px rgba(37, 99, 235, 0.16)';
          ghost.style.transform = 'scale(1.015)';
          ghost.style.cursor = 'grabbing';
          document.body.appendChild(ghost);
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';

          if (kind === 'tag') {
            placeholder = document.createElement('div');
            placeholder.className = 'tag-sort-placeholder';
            placeholder.dataset.placeholderTagIdx = String(dragIdx);
            placeholder.style.cssText = `height:${Math.max(36, Math.round(rect.height))}px;border:1.5px dashed #3b82f6;border-radius:8px;background:rgba(59,130,246,0.08);transition:all 120ms ease;box-sizing:border-box;`;
            handle.parentElement.insertBefore(placeholder, handle);
            handle.style.display = 'none';
          } else {
            handle.closest('.tag-drop-zone').style.opacity = '0.45';
          }
        }

        ev.preventDefault();
        ghost.style.left = `${ev.clientX - offsetX}px`;
        ghost.style.top = `${ev.clientY - offsetY}px`;

        const under = document.elementFromPoint(ev.clientX, ev.clientY);
        const zone = under?.closest?.('.tag-drop-zone') || null;
        clearZoneHighlights();

        if (kind === 'tag') {
          const targetZone = zone;
          if (targetZone) {
            targetZone.style.borderColor = '#2563eb';
            targetZone.style.boxShadow = '0 0 0 2px rgba(37,99,235,0.16)';
            // Find the direct .tag-list-container for this zone
            const listEl =
              Array.from(targetZone.querySelectorAll('.tag-list-container')).find(
                (c) => (c.dataset.listFolderId || '') === (targetZone.dataset.dropFolderId || '')
              ) || targetZone.querySelector('.tag-list-container');
            if (listEl) {
              const siblings = Array.from(listEl.children).filter(
                (c) => c.classList.contains('tag-row-drop') && c !== handle && c.style.display !== 'none'
              );
              let insertBeforeEl = null;
              for (const sib of siblings) {
                const sr = sib.getBoundingClientRect();
                if (ev.clientY < sr.top + sr.height / 2) {
                  insertBeforeEl = sib;
                  break;
                }
              }
              const alreadyInPlace =
                placeholder.parentElement === listEl &&
                ((insertBeforeEl && placeholder.nextElementSibling === insertBeforeEl) ||
                  (!insertBeforeEl && listEl.lastElementChild === placeholder));
              if (!alreadyInPlace) {
                flipTagRows(() => {
                  listEl.querySelectorAll(':scope > .tag-empty-hint').forEach((h) => (h.style.display = 'none'));
                  if (insertBeforeEl) listEl.insertBefore(placeholder, insertBeforeEl);
                  else listEl.appendChild(placeholder);
                });
              }
            }
          }
        } else if (kind === 'folder') {
          hoveredZone = null;
          if (zone) {
            const targetId = zone.dataset.dropFolderId || '';
            const validTarget = targetId !== dragFolderId && !(targetId && isDescendantFolder(targetId, dragFolderId));
            if (validTarget) {
              hoveredZone = zone;
              zone.style.borderColor = '#2563eb';
              zone.style.boxShadow = '0 0 0 2px rgba(37,99,235,0.18)';
            }
          }
        }
      };

      const finish = (cancelled) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('keydown', onKey);
        if (!started) return;

        clearZoneHighlights();
        if (ghost) ghost.remove();
        document.body.style.cursor = '';
        document.body.style.userSelect = '';

        if (kind === 'tag') {
          if (cancelled || !placeholder || !placeholder.parentElement) {
            if (placeholder) placeholder.remove();
            handle.style.display = '';
            return;
          }
          // Rebuild tags array from live DOM order across all .tag-list-container elements
          const nextTags = [];
          const seenIdx = new Set();
          box.querySelectorAll('.tag-list-container').forEach((listEl) => {
            const folderName = listEl.dataset.listFolder || '';
            Array.from(listEl.children).forEach((child) => {
              if (child === placeholder) {
                if (tags[dragIdx] && !seenIdx.has(dragIdx)) {
                  nextTags.push({ ...tags[dragIdx], group: folderName });
                  seenIdx.add(dragIdx);
                }
              } else if (child.classList.contains('tag-row-drop') && child !== handle) {
                const idx = Number(child.dataset.tagIdx);
                if (Number.isInteger(idx) && tags[idx] && !seenIdx.has(idx)) {
                  nextTags.push({ ...tags[idx], group: folderName });
                  seenIdx.add(idx);
                }
              }
            });
          });
          placeholder.remove();
          handle.style.display = '';
          if (nextTags.length === tags.length) {
            matterSettingStoreRaw('tags', JSON.stringify(nextTags));
            renderMatterTagTree();
            syncReviewIssueTagsForMatter();
          }
        } else if (kind === 'folder') {
          const srcCard = handle.closest('.tag-drop-zone');
          if (srcCard) srcCard.style.opacity = '1';
          if (!cancelled && hoveredZone) {
            const targetId = hoveredZone.dataset.dropFolderId || '';
            const srcFolder = folders.find((f) => f.id === dragFolderId);
            if (srcFolder && srcFolder.parentId !== targetId) {
              srcFolder.parentId = targetId;
              saveMatterTagFolders(folders);
              renderMatterTagTree();
              syncReviewIssueTagsForMatter();
            }
          }
        }
      };

      const onUp = () => finish(false);
      const onCancel = () => finish(true);
      const onKey = (ke) => {
        if (ke.key === 'Escape') finish(true);
      };

      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('keydown', onKey);
    });
  });

  // Move tag via dropdown
  box.querySelectorAll('select[data-move-mtag]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const idx = Number(sel.dataset.moveMtag);
      if (!tags[idx]) return;
      const dest = sel.value || '';
      const tagName = tags[idx].label;
      tags[idx].group = dest;
      matterSettingStoreRaw('tags', JSON.stringify(tags));
      showTagTreeFeedback(
        dest ? `Moved "${tagName}" into folder "${dest}".` : `Moved "${tagName}" to Top-Level Tags (shown at bottom of list).`,
        false
      );
      renderMatterTagTree();
      syncReviewIssueTagsForMatter();
    });
  });

  // Reorder tags Up / Down
  const swapTag = (idx, delta) => {
    const target = idx + delta;
    if (target < 0 || target >= tags.length) return;
    [tags[idx], tags[target]] = [tags[target], tags[idx]];
    matterSettingStoreRaw('tags', JSON.stringify(tags));
    renderMatterTagTree();
    syncReviewIssueTagsForMatter();
  };
  box.querySelectorAll('button[data-up-mtag]').forEach((b) => b.addEventListener('click', () => swapTag(Number(b.dataset.upMtag), -1)));
  box.querySelectorAll('button[data-down-mtag]').forEach((b) => b.addEventListener('click', () => swapTag(Number(b.dataset.downMtag), 1)));

  // Reorder folders Up / Down
  const swapFolder = (idx, delta) => {
    const target = idx + delta;
    if (target < 0 || target >= folders.length) return;
    [folders[idx], folders[target]] = [folders[target], folders[idx]];
    saveMatterTagFolders(folders);
    renderMatterTagTree();
    syncReviewIssueTagsForMatter();
  };
  box.querySelectorAll('button[data-up-mfolder]').forEach((b) => b.addEventListener('click', () => swapFolder(Number(b.dataset.upMfolder), -1)));
  box.querySelectorAll('button[data-down-mfolder]').forEach((b) => b.addEventListener('click', () => swapFolder(Number(b.dataset.downMfolder), 1)));

  box.querySelectorAll('button[data-rm-mtag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tags.splice(Number(btn.dataset.rmMtag), 1);
      matterSettingStoreRaw('tags', JSON.stringify(tags));
      renderMatterTagTree();
      syncReviewIssueTagsForMatter();
    });
  });

  box.querySelectorAll('button[data-rm-mfolder]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fid = btn.dataset.rmMfolder;
      const target = folders.find((f) => f.id === fid);
      if (!target) return;
      const nextFolders = folders
        .filter((f) => f.id !== fid)
        .map((f) => (f.parentId === fid ? { ...f, parentId: target.parentId || '' } : f));
      const nextTags = tags.map((t) =>
        String(t.group || '').toLowerCase() === target.name.toLowerCase() ? { ...t, group: '' } : t
      );
      saveMatterTagFolders(nextFolders);
      matterSettingStoreRaw('tags', JSON.stringify(nextTags));
      renderMatterTagTree();
      syncReviewIssueTagsForMatter();
    });
  });
}

$('matter-admin-tabs')?.querySelectorAll('.admin-stab').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('matter-admin-tabs').querySelectorAll('.admin-stab').forEach((tab) => {
      tab.classList.toggle('active', tab === btn);
      tab.setAttribute('aria-pressed', String(tab === btn));
    });
    document.querySelectorAll('.admin-spane').forEach((p) => p.classList.add('hidden'));
    $(`asub-${btn.dataset.asub}`)?.classList.remove('hidden');
    if (btn.dataset.asub === 'tags') renderMatterTagTree();
    if (btn.dataset.asub === 'users') loadMatterMembers();
    if (btn.dataset.asub === 'exclusions') loadExclusionsForm();
    if (btn.dataset.asub === 'purge') renderPurgeAuditTable();
    if (btn.dataset.asub === 'settings') syncAdminEcaToggle();
  });
});

$('admin-add-folder-btn')?.addEventListener('click', () => {
  const inp = $('admin-folder-name');
  const name = (inp?.value || '').trim();
  if (!name) return;
  const parentId = $('admin-folder-parent')?.value || '';
  const folders = getMatterTagFolders();
  if (folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
    showTagTreeFeedback(`Duplicate folder: "${name}" already exists. Please use a different name.`, true);
    if (inp) { inp.style.borderColor = '#dc2626'; inp.focus(); inp.select(); }
    return;
  }
  folders.push({ id: `fld-${Date.now()}`, name, parentId });
  saveMatterTagFolders(folders);
  if (inp) { inp.value = ''; inp.style.borderColor = ''; }
  showTagTreeFeedback(`Created folder "${name}".`, false);
  renderMatterTagTree();
  syncReviewIssueTagsForMatter();
});

$('admin-add-tag-btn')?.addEventListener('click', () => {
  const inp = $('admin-tag-name');
  const lbl = (inp?.value || '').trim();
  if (!lbl) return;
  const grp = $('admin-tag-group').value || '';
  const tags = getMatterTagObjects();
  const existing = tags.find((t) => t.label.toLowerCase() === lbl.toLowerCase());
  if (existing) {
    const loc = existing.group ? `"${existing.group}"` : 'Top-Level Tags';
    showTagTreeFeedback(`Duplicate tag: "${lbl}" already exists in ${loc}. Please use a different name.`, true);
    if (inp) { inp.style.borderColor = '#dc2626'; inp.focus(); inp.select(); }
    return;
  }
  tags.push({ group: grp, label: lbl });
  matterSettingStoreRaw('tags', JSON.stringify(tags));
  if (inp) { inp.value = ''; inp.style.borderColor = ''; }
  showTagTreeFeedback(grp ? `Added tag "${lbl}" inside "${grp}".` : `Added top-level tag "${lbl}".`, false);
  renderMatterTagTree();
  syncReviewIssueTagsForMatter();
});

function loadExclusionsForm() {
  const cfg = matterSettingGet('exclusions', {}) || {};
  if (!$('excl-exts')) return;
  $('excl-exts').value = cfg.exts || '';
  $('excl-domains').value = cfg.domains || '';
  $('excl-date-start').value = cfg.start || '';
  $('excl-date-end').value = cfg.end || '';
  $('excl-priv-terms').value = cfg.privTerms || '';
  const msg = $('excl-save-msg');
  if (msg) {
    const any = ['exts', 'domains', 'start', 'end', 'privTerms'].some((k) => String(cfg[k] || '').trim());
    msg.textContent = any ? '' : 'No culling rules are set for this matter.';
  }
}

$('save-excl-btn')?.addEventListener('click', async () => {
  const start = $('excl-date-start').value;
  const end = $('excl-date-end').value;
  const msg = $('excl-save-msg');
  if (start && end && start > end) {
    msg.textContent = 'The start date is after the end date.';
    return;
  }
  const cfg = {
    exts: $('excl-exts').value.trim(),
    domains: $('excl-domains').value.trim(),
    start,
    end,
    privTerms: $('excl-priv-terms').value.trim(),
  };
  msg.textContent = 'Saving…';
  const ok = await putMatterSetting(state.activeMatterCode, 'exclusions', cfg, { immediate: true });
  msg.textContent = ok ? 'Saved. These rules apply to the next ingestion into this matter.' : 'Not saved.';
});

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
        <span class="user-trigger-name">${directoryText(state.user.display_name)}</span>
        <span class="user-caret">&#9662;</span>
      </button>
      <div class="user-popover hidden" role="menu">
        <div class="user-pop-head">
          <div class="user-pop-name">${directoryText(state.user.display_name)}</div>
          <div class="user-pop-email">${state.user.email}</div>
          <span class="user-pop-role">${state.user.role}</span>
        </div>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="hub">Workspace Hub</button>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="matters">Matters Directory</button>
        <button type="button" class="user-pop-item" role="menuitem" data-upop="drop">Open tracer Drop</button>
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
    wrap.querySelector('[data-upop="matters"]').addEventListener('click', () => {
      pop.classList.add('hidden');
      showMattersDirectory();
    });
    wrap.querySelector('[data-upop="drop"]').addEventListener('click', () => {
      pop.classList.add('hidden');
      window.open(siblingUrl('drop'), 'tracer_drop');
    });
    wrap.querySelector('[data-upop="logout"]').addEventListener('click', () => {
      localStorage.removeItem('tracer_discovery_token');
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
const _origDiscShowHome = showHome;
showHome = function () {
  _origDiscShowHome();
  mountEnterpriseUserMenus();
};
const _origDiscShowMatters = showMattersDirectory;
showMattersDirectory = function () {
  _origDiscShowMatters();
  mountEnterpriseUserMenus();
};
const _origDiscShowWs = showWorkspace;
showWorkspace = function () {
  _origDiscShowWs();
  mountEnterpriseUserMenus();
};

// ---------------------------------------------------------------------------
// Embedded Document Review Workflow Subsystem (Phases 3 & 4 UI)
// ---------------------------------------------------------------------------
const reviewWf = {
  sessionId: `SES-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
  activeQueue: null,
  activeBatch: null,
  lastDecisions: null,
  lastMetrics: null,
};

async function loadReviewCenter() {
  if (!state.activeMatterCode) return;
  try {
    const qs = await api(`/api/review/queues?workspace_id=${encodeURIComponent(state.activeMatterCode)}`);
    renderReviewQueues(qs);
    await loadReviewMetrics();
  } catch (err) {
    console.error('loadReviewCenter error:', err);
  }
}

const _rqExpandedQueues = new Set();
const _rqCollapsedFolders = new Set();

function getReviewQueueFolders() {
  try {
    const raw = JSON.parse(matterSettingRaw('rq_folders') || 'null');
    if (Array.isArray(raw)) return raw;
  } catch {}
  return [];
}
function saveReviewQueueFolders(list) {
  try { matterSettingStoreRaw('rq_folders', JSON.stringify(list)); } catch {}
}
function getReviewQueueFolderMap() {
  try {
    const raw = JSON.parse(matterSettingRaw('rq_folder_map') || '{}');
    if (raw && typeof raw === 'object') return raw;
  } catch {}
  return {};
}
function saveReviewQueueFolderMap(m) {
  try { matterSettingStoreRaw('rq_folder_map', JSON.stringify(m)); } catch {}
}
function getHiddenReviewQueues() {
  try {
    const raw = JSON.parse(matterSettingRaw('rq_hidden') || '[]');
    if (Array.isArray(raw)) return new Set(raw);
  } catch {}
  return new Set();
}
function saveHiddenReviewQueues(setObj) {
  try { matterSettingStoreRaw('rq_hidden', JSON.stringify(Array.from(setObj))); } catch {}
}
function populateReviewQueueFolderSelects() {
  const folders = getReviewQueueFolders();
  const pSel = $('rq-folder-parent');
  const qSel = $('rq-folder');
  const prevP = pSel?.value || '';
  const prevQ = qSel?.value || '';
  if (pSel) {
    pSel.innerHTML =
      `<option value="">Top-Level Folder</option>` +
      folders.map((f) => `<option value="${f.id.replace(/"/g, '&quot;')}">${getFolderPathLabel(f, folders).replace(/</g, '&lt;')}</option>`).join('');
    if (folders.some((f) => f.id === prevP)) pSel.value = prevP;
  }
  if (qSel) {
    qSel.innerHTML =
      `<option value="">Top-Level (No Folder)</option>` +
      folders.map((f) => `<option value="${f.id.replace(/"/g, '&quot;')}">${getFolderPathLabel(f, folders).replace(/</g, '&lt;')}</option>`).join('');
    if (folders.some((f) => f.id === prevQ)) qSel.value = prevQ;
  }
}

function renderReviewQueues(queues) {
  reviewWf._lastQueues = Array.isArray(queues) ? queues : [];
  populateReviewQueueFolderSelects();
  const el = $('rq-queues-list');
  if (!el) return;
  const hiddenSet = getHiddenReviewQueues();
  const visibleQueues = reviewWf._lastQueues.filter((q) => !hiddenSet.has(q.queue_id));
  const folders = getReviewQueueFolders();
  const folderMap = getReviewQueueFolderMap();
  const validFolderIds = new Set(folders.map((f) => f.id));

  const folderSvg = (color) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  const queueSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><rect x="3" y="10" width="18" height="4" rx="1"/><rect x="3" y="16" width="18" height="4" rx="1"/></svg>`;
  const trashSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
  const iconBtnStyle = 'border:none;background:transparent;color:#94a3b8;padding:4px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;';

  const renderMoveQueueSelect = (qid, curFid) => {
    const opts = [
      `<option value="" ${!validFolderIds.has(curFid) ? 'selected' : ''}>Top-Level</option>`,
      ...folders.map((fl) => `<option value="${fl.id.replace(/"/g, '&quot;')}" ${fl.id === curFid ? 'selected' : ''}>${getFolderPathLabel(fl, folders).replace(/</g, '&lt;')}</option>`),
    ].join('');
    return `<select class="rq-move-folder" data-qid="${qid}" title="Move queue to folder" style="margin:0;padding:3px 6px;font-size:11px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:#334155;max-width:140px;">${opts}</select>`;
  };

  const renderQueueNode = (q) => {
    const pct = q.total_docs > 0 ? Math.round((q.coded_docs / q.total_docs) * 100) : 0;
    const isExp = _rqExpandedQueues.has(q.queue_id);
    const curFid = folderMap[q.queue_id] || '';
    return `
      <div style="border:1px solid #e2e8f0;border-radius:8px;background:#ffffff;overflow:hidden;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 12px;flex-wrap:wrap;">
          <button type="button" class="rq-expand-inline" data-qid="${q.queue_id}" data-qname="${q.name.replace(/"/g, '&quot;')}" style="border:none;background:transparent;padding:0;display:inline-flex;align-items:center;gap:8px;cursor:pointer;text-align:left;min-width:0;flex:1;">
            <span style="font-size:11px;color:#64748b;width:10px;">${isExp ? '&#9662;' : '&#9656;'}</span>
            ${queueSvg}
            <div style="min-width:0;">
              <div style="font-weight:700;font-size:13px;color:#0f172a;">${q.name.replace(/</g, '&lt;')}</div>
              <div class="muted" style="font-size:11px;"><code>${q.queue_id}</code> · ${q.queue_type} · <strong>${q.coded_docs}/${q.total_docs}</strong> coded (${pct}%)</div>
            </div>
          </button>
          <div style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge ${q.status === 'ACTIVE' ? 'badge-ok' : 'badge-warn'}" style="font-size:10.5px;">${q.status}</span>
            ${renderMoveQueueSelect(q.queue_id, curFid)}
            <button type="button" class="btn-secondary btn-sm rq-toggle-status" data-qid="${q.queue_id}" data-next="${q.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'}" style="padding:3px 8px;font-size:11px;">${q.status === 'ACTIVE' ? 'Pause' : 'Start'}</button>
            ${
              q.queue_type === 'LINEAR'
                ? `<button type="button" class="btn-discovery btn-sm rq-launch-linear" data-qid="${q.queue_id}" data-qname="${q.name.replace(/"/g, '&quot;')}" style="padding:3px 8px;font-size:11px;">Launch →</button>`
                : ''
            }
            <button type="button" class="rq-del-queue" data-qid="${q.queue_id}" title="Remove queue" aria-label="Remove queue" style="${iconBtnStyle}" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
          </div>
        </div>
        <div id="rq-inline-batches-${q.queue_id}" style="${isExp ? 'display:block;' : 'display:none;'}padding:8px 12px 10px 30px;background:#f8fafc;border-top:1px solid #e2e8f0;">
          <div class="muted" style="font-size:11.5px;">Loading batches...</div>
        </div>
      </div>`;
  };

  const renderFolderBranch = (parentId, depth) => {
    const kids = folders.filter((f) => (f.parentId || '') === (parentId || ''));
    return kids
      .map((f) => {
        const directQs = visibleQueues.filter((q) => folderMap[q.queue_id] === f.id);
        const nestedHtml = renderFolderBranch(f.id, depth + 1);
        const isCollapsed = _rqCollapsedFolders.has(f.id);
        const fColor = depth === 0 ? '#d97706' : '#2563eb';
        return `
          <div style="margin-left:${depth * 18}px;border:1px solid #cbd5e1;border-radius:9px;background:#ffffff;overflow:hidden;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;background:${depth === 0 ? '#fffbeb' : '#eff6ff'};border-bottom:1px solid #e2e8f0;">
              <button type="button" class="rq-toggle-folder" data-fid="${f.id.replace(/"/g, '&quot;')}" style="border:none;background:transparent;padding:0;display:inline-flex;align-items:center;gap:7px;cursor:pointer;text-align:left;">
                <span style="font-size:11px;color:#64748b;width:10px;">${isCollapsed ? '&#9656;' : '&#9662;'}</span>
                ${folderSvg(fColor)}
                <strong style="font-size:13px;color:#0f172a;">${f.name.replace(/</g, '&lt;')}</strong>
                <span class="muted" style="font-size:11px;">(${directQs.length} queue${directQs.length === 1 ? '' : 's'})</span>
              </button>
              <button type="button" class="rq-del-folder" data-fid="${f.id.replace(/"/g, '&quot;')}" title="Delete folder" aria-label="Delete folder" style="${iconBtnStyle}" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
            </div>
            <div style="${isCollapsed ? 'display:none;' : 'display:flex;flex-direction:column;gap:8px;'}padding:10px 12px;">
              ${nestedHtml}
              ${
                directQs.length
                  ? directQs.map(renderQueueNode).join('')
                  : !nestedHtml
                  ? `<div class="muted" style="font-size:11.5px;padding:2px 4px;">Empty folder — create a review queue in this folder or move one here.</div>`
                  : ''
              }
            </div>
          </div>`;
      })
      .join('');
  };

  const ungroupedQs = visibleQueues.filter((q) => !validFolderIds.has(folderMap[q.queue_id]));
  const treeHtml = renderFolderBranch('', 0);
  const ungroupedHtml = ungroupedQs.length
    ? `<div style="display:flex;flex-direction:column;gap:8px;">${ungroupedQs.map(renderQueueNode).join('')}</div>`
    : '';

  if (!treeHtml && !ungroupedHtml) {
    el.innerHTML = `<div class="muted" style="font-size:12.5px;padding:8px 0;">No review queues or folders created for Matter #${state.activeMatterCode} yet. Create a folder or review queue above.</div>`;
    return;
  }
  el.innerHTML = treeHtml + ungroupedHtml;

  // Bind folder collapse/expand & delete
  el.querySelectorAll('.rq-toggle-folder').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fid = btn.dataset.fid;
      if (_rqCollapsedFolders.has(fid)) _rqCollapsedFolders.delete(fid);
      else _rqCollapsedFolders.add(fid);
      renderReviewQueues(reviewWf._lastQueues);
    });
  });
  el.querySelectorAll('.rq-del-folder').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fid = btn.dataset.fid;
      const target = folders.find((f) => f.id === fid);
      if (!target) return;
      const nextF = folders
        .filter((f) => f.id !== fid)
        .map((f) => (f.parentId === fid ? { ...f, parentId: target.parentId || '' } : f));
      const nextMap = { ...folderMap };
      Object.keys(nextMap).forEach((k) => { if (nextMap[k] === fid) delete nextMap[k]; });
      saveReviewQueueFolders(nextF);
      saveReviewQueueFolderMap(nextMap);
      renderReviewQueues(reviewWf._lastQueues);
    });
  });

  // Bind queue move, status toggle, inline batch expand, linear launch, and delete
  el.querySelectorAll('.rq-move-folder').forEach((sel) => {
    sel.addEventListener('change', () => {
      const nextMap = getReviewQueueFolderMap();
      if (sel.value) nextMap[sel.dataset.qid] = sel.value;
      else delete nextMap[sel.dataset.qid];
      saveReviewQueueFolderMap(nextMap);
      renderReviewQueues(reviewWf._lastQueues);
    });
  });

  el.querySelectorAll('.rq-toggle-status').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/review/queues/${encodeURIComponent(btn.dataset.qid)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: btn.dataset.next }),
      });
      await loadReviewCenter();
    });
  });

  el.querySelectorAll('.rq-del-queue').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.dataset.qid;
      try {
        await api(`/api/review/queues/${encodeURIComponent(qid)}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'PAUSED' }),
        });
      } catch {}
      const h = getHiddenReviewQueues();
      h.add(qid);
      saveHiddenReviewQueues(h);
      _rqExpandedQueues.delete(qid);
      renderReviewQueues(reviewWf._lastQueues);
    });
  });

  el.querySelectorAll('.rq-expand-inline').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.dataset.qid;
      if (_rqExpandedQueues.has(qid)) {
        _rqExpandedQueues.delete(qid);
        renderReviewQueues(reviewWf._lastQueues);
      } else {
        _rqExpandedQueues.add(qid);
        renderReviewQueues(reviewWf._lastQueues);
        await loadInlineQueueBatches(qid, btn.dataset.qname);
      }
    });
  });

  el.querySelectorAll('.rq-launch-linear').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const res = await api(`/api/review/queues/${encodeURIComponent(btn.dataset.qid)}/next`, { method: 'POST' });
      reviewWf.activeQueue = { queue_id: btn.dataset.qid, name: btn.dataset.qname, queue_type: 'LINEAR' };
      reviewWf.activeBatch = null;
      switchMatterApp('search');
      if (res.next_doc_id) await openDocument(res.next_doc_id);
    });
  });

  // Load batches for any already-expanded queues
  Array.from(_rqExpandedQueues).forEach((qid) => {
    const qObj = visibleQueues.find((x) => x.queue_id === qid);
    if (qObj) loadInlineQueueBatches(qid, qObj.name);
  });
}

async function loadInlineQueueBatches(queueId, queueName) {
  const host = $(`rq-inline-batches-${queueId}`);
  if (!host) return;
  try {
    const batches = await api(`/api/review/queues/${encodeURIComponent(queueId)}/batches`);
    if (!Array.isArray(batches) || !batches.length) {
      host.innerHTML = `<div class="muted" style="font-size:11.5px;">No batches generated for this queue (Linear queue or 0 matching documents).</div>`;
      return;
    }
    host.innerHTML = `
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:#475569;margin-bottom:6px;">Batches (${batches.length})</div>
      <div style="display:flex;flex-direction:column;gap:5px;">
        ${batches.map((b) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 10px;background:#ffffff;border:1px solid #e2e8f0;border-radius:6px;font-size:12px;flex-wrap:wrap;">
            <div>
              <strong>Batch #${b.batch_number}</strong> <code style="font-size:11px;">${b.batch_id}</code>
              <span class="muted" style="margin-left:6px;">${b.coded_docs}/${b.total_docs} coded</span>
            </div>
            <div style="display:inline-flex;align-items:center;gap:6px;">
              <span class="badge ${b.status === 'COMPLETED' ? 'badge-ok' : b.status === 'IN_PROGRESS' ? 'badge-open' : 'badge-warn'}" style="font-size:10px;">${b.status}</span>
              <span class="muted" style="font-size:11px;">${b.assigned_to || 'Unassigned'}</span>
              <button type="button" class="btn-discovery btn-sm rq-inline-checkout" data-bid="${b.batch_id}" data-qid="${queueId}" data-qname="${(queueName || '').replace(/"/g, '&quot;')}" style="padding:2px 8px;font-size:11px;">${b.status === 'IN_PROGRESS' ? 'Resume' : 'Checkout'}</button>
            </div>
          </div>`).join('')}
      </div>`;
    host.querySelectorAll('.rq-inline-checkout').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await api(`/api/review/batches/${encodeURIComponent(btn.dataset.bid)}/checkout`, { method: 'POST' });
        reviewWf.activeQueue = { queue_id: btn.dataset.qid, name: btn.dataset.qname, queue_type: 'BATCHED' };
        reviewWf.activeBatch = res;
        switchMatterApp('search');
        if (res.doc_ids && res.doc_ids.length) await openDocument(res.doc_ids[0]);
      });
    });
  } catch (err) {
    host.innerHTML = `<div class="muted" style="font-size:11.5px;color:#dc2626;">Could not load batches: ${directoryText(err.message || err)}</div>`;
  }
}

$('rq-add-folder-btn')?.addEventListener('click', () => {
  const name = ($('rq-folder-name')?.value || '').trim();
  if (!name) return;
  const parentId = $('rq-folder-parent')?.value || '';
  const folders = getReviewQueueFolders();
  if (!folders.some((f) => f.name.toLowerCase() === name.toLowerCase() && (f.parentId || '') === parentId)) {
    folders.push({ id: `rqf-${Date.now()}`, name, parentId });
    saveReviewQueueFolders(folders);
  }
  if ($('rq-folder-name')) $('rq-folder-name').value = '';
  renderReviewQueues(reviewWf._lastQueues || []);
});

async function loadReviewBatches(queueId, queueName) {
  const card = $('rq-batches-card');
  const tbody = $('rq-batches-tbody');
  if (!card || !tbody) return;
  if ($('rq-batches-title')) $('rq-batches-title').textContent = `${queueName} (${queueId})`;
  card.classList.remove('hidden');
  const batches = await api(`/api/review/queues/${encodeURIComponent(queueId)}/batches`);
  tbody.innerHTML = batches.map((b) => `
    <tr>
      <td><strong>Batch #${b.batch_number}</strong></td>
      <td><code>${b.batch_id}</code></td>
      <td>${b.coded_docs} / ${b.total_docs}</td>
      <td><span class="badge ${b.status === 'COMPLETE' ? 'badge-ok' : b.status === 'CHECKED_OUT' ? 'badge-warn' : ''}">${b.status}</span></td>
      <td>${b.assigned_to || '—'}</td>
      <td style="display:flex;gap:6px;">
        <button type="button" class="btn-discovery btn-sm rb-checkout" data-bid="${b.batch_id}" data-qid="${queueId}" data-qname="${queueName.replace(/"/g, '&quot;')}">Check Out &amp; Review →</button>
        ${b.status === 'CHECKED_OUT' ? `<button type="button" class="btn-secondary btn-sm rb-force-in" data-bid="${b.batch_id}" data-qid="${queueId}" data-qname="${queueName.replace(/"/g, '&quot;')}">Force Check-In</button>` : ''}
      </td>
    </tr>`).join('');

  tbody.querySelectorAll('.rb-checkout').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const b = await api(`/api/review/batches/${encodeURIComponent(btn.dataset.bid)}/checkout`, { method: 'POST' });
        reviewWf.activeQueue = { queue_id: btn.dataset.qid, name: btn.dataset.qname, queue_type: 'BATCHED' };
        reviewWf.activeBatch = b;
        switchMatterApp('search');
        if (b.doc_ids && b.doc_ids.length) await openDocument(b.doc_ids[0]);
      } catch (err) {
        tracerInAppAlert(err.message);
      }
    });
  });

  tbody.querySelectorAll('.rb-force-in').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/review/batches/${encodeURIComponent(btn.dataset.bid)}/checkin`, {
        method: 'POST',
        body: JSON.stringify({ status: 'PENDING' }),
      });
      await loadReviewBatches(btn.dataset.qid, btn.dataset.qname);
    });
  });
}

async function loadReviewMetrics() {
  if (!state.activeMatterCode) return;
  const dt = Number($('rm-downtime-min')?.value || 15);
  const df = $('rm-date-from')?.value || '';
  const dtTo = $('rm-date-to')?.value || '';
  const params = new URLSearchParams({ workspace_id: state.activeMatterCode, downtime_threshold_minutes: String(dt) });
  if (df) params.set('date_from', df);
  if (dtTo) params.set('date_to', dtTo);
  const m = await api(`/api/review/metrics?${params.toString()}`);
  reviewWf.lastMetrics = m;

  const ov = m.qc_overturns || { total_qc_comparisons: 0, overturn_count: 0, overturn_rate: 0, by_field: [] };
  if ($('rm-overturn-summary')) {
    $('rm-overturn-summary').innerHTML = `
      <div style="display:flex;gap:12px;flex-wrap:wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;font-size:12.5px;">
        <span><strong>QC Overturn Rate:</strong> ${ov.overturn_rate}% (${ov.overturn_count} / ${ov.total_qc_comparisons} comparisons)</span>
        ${(ov.by_field || []).map((f) => `<span class="muted">${f.field_id}: ${f.overturn_rate}% (${f.overturns}/${f.comparisons})</span>`).join('')}
      </div>`;
  }
  const tbody = $('rm-productivity-tbody');
  if (tbody) {
    if (!m.reviewers || !m.reviewers.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="muted">No review audit events recorded for this matter yet. Code documents in Review to populate live productivity metrics.</td></tr>`;
    } else {
      tbody.innerHTML = m.reviewers.map((r) => `
        <tr>
          <td><strong>${r.user_id}</strong></td>
          <td>${Math.floor(r.active_usage_seconds / 60)}m ${r.active_usage_seconds % 60}s</td>
          <td>${r.total_views} / ${r.distinct_views}</td>
          <td>${r.total_edits} / ${r.distinct_edits}</td>
          <td><strong>${r.distinct_edits_per_hour}</strong></td>
          <td>${r.avg_seconds_per_doc}s</td>
          <td>${r.positive_rate}%</td>
          <td>${r.mass_edits}</td>
          <td>${r.propagations}</td>
          <td>${r.skips}</td>
        </tr>`).join('');
    }
  }
}

$('rq-create-btn')?.addEventListener('click', async () => {
  const name = ($('rq-name')?.value || '').trim();
  const msg = $('rw-save-msg');
  if (!name) {
    if (msg) msg.textContent = 'Enter a Queue Name first.';
    return;
  }
  try {
    const q = await api('/api/review/queues', {
      method: 'POST',
      body: JSON.stringify({
        workspace_id: state.activeMatterCode,
        name,
        queue_type: $('rq-type')?.value || 'BATCHED',
        batch_size: Number($('rq-batch-size')?.value || 25),
        unreviewed_only: Boolean($('rq-unreviewed-only')?.checked),
      }),
    });
    const chosenFolder = $('rq-folder')?.value || '';
    if (chosenFolder && q.queue_id) {
      const fm = getReviewQueueFolderMap();
      fm[q.queue_id] = chosenFolder;
      saveReviewQueueFolderMap(fm);
    }
    if (q.queue_id) _rqExpandedQueues.add(q.queue_id);
    if ($('rq-name')) $('rq-name').value = '';
    if (msg) msg.textContent = `Created ${q.queue_type} queue "${q.name}" (${q.total_docs} docs).`;
    await loadReviewCenter();
  } catch (err) {
    if (msg) msg.textContent = err.message;
  }
});

$('rq-refresh-btn')?.addEventListener('click', loadReviewCenter);
$('rm-refresh-btn')?.addEventListener('click', loadReviewMetrics);
$('rm-export-csv-btn')?.addEventListener('click', () => {
  const rows = reviewWf.lastMetrics?.reviewers || [];
  const header = 'reviewer,active_seconds,total_views,distinct_views,total_edits,distinct_edits,edits_per_hour,avg_sec_per_doc,positive_rate,mass_edits,propagations,skips';
  const csv = [header, ...rows.map((r) => [r.user_id, r.active_usage_seconds, r.total_views, r.distinct_views, r.total_edits, r.distinct_edits, r.distinct_edits_per_hour, r.avg_seconds_per_doc, r.positive_rate, r.mass_edits, r.propagations, r.skips].join(','))].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `tracer_review_productivity_${state.activeMatterCode || 'matter'}.csv`;
  a.click();
});

// Auto-load Review Center when clicking the Review Workflows admin sub-tab
document.querySelector('.admin-stab[data-asub="workflows"]')?.addEventListener('click', loadReviewCenter);

// Keyboard shortcuts in Document Review: Ctrl+Enter (Save & Next) & Alt+S (Skip + Audit)
document.addEventListener('keydown', async (e) => {
  if ($('tab-search')?.classList.contains('hidden') || !state.selectedDoc) return;
  if (e.ctrlKey && e.key === 'Enter') {
    e.preventDefault();
    $('save-coding-btn')?.click();
  } else if (e.altKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    api('/api/review/audit', {
      method: 'POST',
      body: JSON.stringify({
        workspace_id: state.activeMatterCode || state.selectedDoc.matter_code,
        queue_id: reviewWf.activeQueue?.queue_id || null,
        document_id: state.selectedDoc.doc_id,
        session_id: reviewWf.sessionId,
        event_type: 'SKIP',
      }),
    }).catch(() => {});
    const order = sortedGridDocs();
    const idx = order.findIndex((x) => x.doc_id === state.selectedDoc.doc_id);
    if (idx >= 0 && idx + 1 < order.length) openDocument(order[idx + 1].doc_id);
  }
});

// ---------------------------------------------------------------------------
// Extensible Review Plugins Framework (Per-Matter Admin Toggle + Modal)
// ---------------------------------------------------------------------------
window.TracerReviewPlugins = (() => {
  const registry = [];
  return {
    register(plugin) {
      if (!plugin || !plugin.id || !plugin.name) return;
      const idx = registry.findIndex((p) => p.id === plugin.id);
      if (idx >= 0) registry[idx] = plugin;
      else registry.push(plugin);
      renderPluginsModal();
    },
    list() {
      return [...registry];
    },
  };
})();

function isMatterPluginsEnabled(matterCode) {
  return Boolean(matterModules(matterCode).plugins);
}

function setMatterPluginsEnabled(matterCode, enabled) {
  return saveMatterModules(matterCode, (m) => {
    m.plugins = Boolean(enabled);
  });
}

function syncAdminPluginsToggle() {
  const enabled = isMatterPluginsEnabled(state.activeMatterCode);
  const chk = $('admin-plugins-toggle');
  const badge = $('admin-plugins-status-badge');
  const reviewBtn = $('open-plugins-modal');
  if (chk) chk.checked = enabled;
  if (badge) setModuleBadge('admin-plugins-status-badge', enabled);
  if (reviewBtn) reviewBtn.classList.toggle('hidden', !enabled);
}

function renderPluginsModal() {
  const body = $('plugins-modal-body');
  if (!body) return;
  const plugins = window.TracerReviewPlugins.list();
  if (!plugins.length) {
    body.innerHTML = `
      <div class="empty-box" style="padding:28px 20px;text-align:center;">
        <div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:6px;">No Plugins Installed Yet</div>
        <div class="muted" style="font-size:12.5px;max-width:460px;margin:0 auto;line-height:1.5;">
          Plugins are enabled for <strong>Matter #${state.activeMatterCode || '—'}</strong>. Custom and third-party review extensions registered via <code>window.TracerReviewPlugins.register(...)</code> will appear here and can act on the active document or selected batch.
        </div>
      </div>`;
    return;
  }
  body.innerHTML = plugins
    .map(
      (p) => `
      <div style="border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:12px;">
        <div>
          <strong style="font-size:13.5px;color:#0f172a;">${p.name}</strong>
          ${p.version ? `<span class="muted" style="font-size:11px;margin-left:6px;">v${p.version}</span>` : ''}
          <div class="muted" style="font-size:12px;margin-top:2px;">${directoryText(p.description || '')}</div>
        </div>
        <button type="button" class="btn-discovery btn-sm run-review-plugin" data-plugin-id="${p.id}">Run</button>
      </div>`
    )
    .join('');

  body.querySelectorAll('.run-review-plugin').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = window.TracerReviewPlugins.list().find((x) => x.id === btn.dataset.pluginId);
      if (p && typeof p.run === 'function') {
        p.run({
          matterCode: state.activeMatterCode,
          selectedDoc: state.selectedDoc,
          selectedDocIds: Array.from(state.selectedDocIds || []),
          docs: state.docs,
          api,
        });
      }
    });
  });
}

$('admin-plugins-toggle')?.addEventListener('change', (e) => {
  if (!state.activeMatterCode) return;
  const enabled = Boolean(e.target.checked);
  setMatterPluginsEnabled(state.activeMatterCode, enabled);
  syncAdminPluginsToggle();
  const msg = $('admin-settings-msg');
  if (msg) {
    msg.textContent = enabled
      ? 'Review plugins are on. Reviewers now see a Plugins button in Document Review.'
      : 'Review plugins are off.';
  }
});

$('open-plugins-modal')?.addEventListener('click', () => {
  renderPluginsModal();
  $('plugins-modal')?.classList.remove('hidden');
});
$('close-plugins-modal')?.addEventListener('click', () => $('plugins-modal')?.classList.add('hidden'));

const _origSyncAdminEcaToggle = syncAdminEcaToggle;
syncAdminEcaToggle = function () {
  _origSyncAdminEcaToggle();
  syncAdminPluginsToggle();
  syncAdminHighlightsToggle();
};

// ===== PERSISTENT TERM HIGHLIGHTING (RELATIVITY-STYLE PER-MATTER ENGINE) =====
const DEFAULT_HIGHLIGHT_SETS = [
  { id: 'hl-priv', name: 'Privilege & Legal Counsel', color: '#fecaca', textColor: '#991b1b', enabled: true, terms: ['privileged', 'attorney-client', 'work product', 'counsel', 'legal advice', 'confidential'] },
  { id: 'hl-key', name: 'Key Entities & Projects', color: '#fef08a', textColor: '#854d0e', enabled: true, terms: ['SpaceX', 'Starlink', 'valuation', 'acquisition', 'Enron', 'Skilling'] },
  { id: 'hl-reg', name: 'Regulatory & Compliance', color: '#bae6fd', textColor: '#075985', enabled: true, terms: ['SEC', 'subpoena', 'regulatory', 'audit', 'compliance', 'disclosure'] },
];

const CLIENT_100_KEYWORD_SETS_1001 = [
  {
    id: 'hl-client-trading',
    name: 'Client Set 1: Trading & Energy (25)',
    color: '#fef08a',
    textColor: '#0f172a',
    enabled: true,
    terms: ['enron', 'gas', 'power', 'pipeline', 'megawatt', 'ferc', 'california', 'trader', 'desk', 'swap', 'hedge', 'derivative', 'forward', 'futures', 'spot', 'commodity', 'wholesale', 'tariff', 'capacity', 'dispatch', 'outage', 'grid', 'transmission', 'curtailment', 'schedule'],
  },
  {
    id: 'hl-client-finance',
    name: 'Client Set 2: Financial & Accounting (25)',
    color: '#bae6fd',
    textColor: '#0f172a',
    enabled: true,
    terms: ['mark-to-market', 'revenue', 'ebitda', 'balance sheet', 'off-balance', 'special purpose', 'spv', 'ljm', 'raptor', 'chewco', 'andersen', 'audit', 'restatement', 'write-down', 'valuation', 'liquidity', 'credit', 'collateral', 'margin', 'invoice', 'wire', 'ledger', 'accrual', 'forecast', 'budget'],
  },
  {
    id: 'hl-client-privilege',
    name: 'Client Set 3: Privilege & Legal (25)',
    color: '#fecaca',
    textColor: '#7f1d1d',
    enabled: true,
    terms: ['privileged', 'attorney', 'counsel', 'legal advice', 'work product', 'confidential', 'litigation', 'subpoena', 'deposition', 'affidavit', 'settlement', 'indemnity', 'arbitration', 'sec', 'doj', 'investigation', 'inquiry', 'compliance', 'regulatory', 'fiduciary', 'breach', 'liability', 'contract', 'amendment', 'nda'],
  },
  {
    id: 'hl-client-risk',
    name: 'Client Set 4: Risk, Governance & Ops (25)',
    color: '#bbf7d0',
    textColor: '#14532d',
    enabled: true,
    terms: ['board', 'committee', 'executive', 'approval', 'escalation', 'exception', 'override', 'whistleblower', 'anonymous', 'concern', 'red flag', 'exposure', 'counterparty', 'default', 'bankruptcy', 'restructuring', 'retention', 'shred', 'delete', 'archive', 'backup', 'custodian', 'metadata', 'production', 'bates'],
  },
];

function defaultHighlightConfig() {
  return {
    enabled: false,
    executedAt: null,
    lastRunSummary: null,
    applyInText: true,
    applyInNative: true,
    sets: JSON.parse(JSON.stringify(DEFAULT_HIGHLIGHT_SETS)),
  };
}

function getMatterHighlightConfig(matterCode) {
  const code = String(matterCode || state.activeMatterCode || '');
  const cached = code && code === msCache().code ? msCache().values.highlights : undefined;
  return cached ? cloneJson(cached) : defaultHighlightConfig();
}

// opts.localOnly: a reviewer's own view preference for this session; not saved for the matter.
function saveMatterHighlightConfig(cfg, matterCode, opts = {}) {
  const code = String(matterCode || state.activeMatterCode || '');
  if (!code) return;
  if (opts.localOnly) {
    if (code === msCache().code) msCache().values.highlights = cloneJson(cfg);
    return;
  }
  putMatterSetting(code, 'highlights', cfg);
}

function syncAdminHighlightsToggle() {
  const cfg = getMatterHighlightConfig();
  const tog = $('admin-hl-toggle');
  const badge = $('admin-hl-status-badge');
  if (tog) tog.checked = Boolean(cfg.enabled);
  if (badge) {
    badge.textContent = cfg.enabled ? (cfg.executedAt ? 'On' : 'On (not run yet)') : 'Off';
    badge.className = cfg.enabled ? (cfg.executedAt ? 'badge badge-ok' : 'badge badge-open') : 'badge badge-warn';
  }
  refreshViewerHighlightsUI();
  if (typeof syncAdminCompanionModulesUI === 'function') syncAdminCompanionModulesUI();
}

function setCompanionModuleEnabled(moduleKey, enabled, matterCode = state.activeMatterCode) {
  return saveMatterModules(matterCode, (m) => {
    m[moduleKey] = { ...(m[moduleKey] || {}), enabled: Boolean(enabled) };
  });
}

function setCompanionUserAccess(moduleKey, email, allowed, matterCode = state.activeMatterCode) {
  return saveMatterModules(matterCode, (m) => {
    const cfg = { enabled: true, users: {}, ...(m[moduleKey] || {}) };
    cfg.users = { ...(cfg.users || {}), [String(email || '').toLowerCase()]: Boolean(allowed) };
    m[moduleKey] = cfg;
  });
}

function syncAdminCompanionModulesUI() {
  if (!state.activeMatterCode) return;
  const mods = matterModules();
  const holdOn = mods.hold?.enabled !== false;
  const tlOn = mods.timeline?.enabled !== false;
  if ($('admin-hold-toggle')) $('admin-hold-toggle').checked = holdOn;
  if ($('admin-tl-toggle')) $('admin-tl-toggle').checked = tlOn;
  setModuleBadge('admin-hold-status-badge', holdOn);
  setModuleBadge('admin-tl-status-badge', tlOn);
  renderMembersTable();
}

$('admin-hold-toggle')?.addEventListener('change', async (e) => {
  await setCompanionModuleEnabled('hold', e.target.checked);
  syncAdminCompanionModulesUI();
  if ($('admin-settings-msg')) $('admin-settings-msg').textContent = e.target.checked ? 'tracer Hold is on for this matter.' : 'tracer Hold is off for this matter.';
});
$('admin-tl-toggle')?.addEventListener('change', async (e) => {
  await setCompanionModuleEnabled('timeline', e.target.checked);
  syncAdminCompanionModulesUI();
  if ($('admin-settings-msg')) $('admin-settings-msg').textContent = e.target.checked ? 'tracer Timeline is on for this matter.' : 'tracer Timeline is off for this matter.';
});

$('admin-hl-toggle')?.addEventListener('change', (e) => {
  const cfg = getMatterHighlightConfig();
  cfg.enabled = Boolean(e.target.checked);
  saveMatterHighlightConfig(cfg);
  syncAdminHighlightsToggle();
  const msg = $('admin-settings-msg');
  if (msg) {
    msg.textContent = cfg.enabled
      ? 'Term highlighting is on. Open "Keyword sets…" to choose terms and run it.'
      : 'Term highlighting is off.';
  }
});

let _hlDraftCfg = null;
const STANDARD_HL_PALETTE = [
  { hex: '#fef08a', name: 'Yellow' },
  { hex: '#fed7aa', name: 'Amber' },
  { hex: '#fecaca', name: 'Coral' },
  { hex: '#fbcfe8', name: 'Rose' },
  { hex: '#e9d5ff', name: 'Lavender' },
  { hex: '#bae6fd', name: 'Sky Blue' },
  { hex: '#bbf7d0', name: 'Mint' },
  { hex: '#99f6e4', name: 'Teal' },
  { hex: '#d9f99d', name: 'Lime' },
  { hex: '#e2e8f0', name: 'Slate' },
];

function renderHlSetsEditor() {
  const host = $('hl-sets-editor');
  if (!host || !_hlDraftCfg) return;
  $('hl-opt-text').checked = Boolean(_hlDraftCfg.applyInText);
  $('hl-opt-native').checked = Boolean(_hlDraftCfg.applyInNative);
  if (!_hlDraftCfg.sets.length) {
    host.innerHTML = `<div class="empty-box">No highlight sets configured. Click <strong>+ Add Highlight Set</strong> to create one.</div>`;
    return;
  }
  const trashSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
  host.innerHTML = _hlDraftCfg.sets
    .map(
      (s, idx) => {
        const curColor = String(s.color || '#fef08a').toLowerCase();
        const swatches = STANDARD_HL_PALETTE.map((c) => {
          const isSel = c.hex.toLowerCase() === curColor;
          return `<button type="button" data-hl-swatch="${idx}" data-swatch-hex="${c.hex}" title="${c.name}" aria-label="${c.name}" style="width:22px;height:22px;border-radius:6px;background:${c.hex};border:${isSel ? '2.5px solid #0f172a' : '1px solid #94a3b8'};cursor:pointer;padding:0;box-shadow:${isSel ? '0 0 0 2px #ffffff inset' : 'none'};"></button>`;
        }).join('');
        return `
      <div style="border:1px solid #cbd5e1;border-radius:8px;padding:10px 12px;background:#fff;">
        <div style="display:flex;gap:10px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
          <input type="text" value="${(s.name || '').replace(/"/g, '&quot;')}" data-hl-name="${idx}" placeholder="Highlight Set Name" style="flex:1;min-width:180px;font-weight:600;" />
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;margin:0;cursor:pointer;">
            <input type="checkbox" data-hl-en="${idx}" ${s.enabled ? 'checked' : ''} style="width:auto;" />
            <span>Active</span>
          </label>
          <button type="button" data-hl-rm="${idx}" title="Delete highlight set" aria-label="Delete highlight set" style="border:none;background:transparent;color:#94a3b8;padding:4px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
          <span class="muted" style="font-size:11px;font-weight:600;margin-right:4px;">Color:</span>
          ${swatches}
        </div>
        <textarea rows="2" data-hl-terms="${idx}" placeholder="Enter keywords or phrases, one per line..." style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:12px;">${(s.terms || []).join('\n')}</textarea>
      </div>`;
      }
    )
    .join('');

  host.querySelectorAll('[data-hl-swatch]').forEach((el) => el.addEventListener('click', () => {
    _hlDraftCfg.sets[Number(el.dataset.hlSwatch)].color = el.dataset.swatchHex;
    renderHlSetsEditor();
  }));
  host.querySelectorAll('[data-hl-name]').forEach((el) => el.addEventListener('input', () => { _hlDraftCfg.sets[Number(el.dataset.hlName)].name = el.value; }));
  host.querySelectorAll('[data-hl-en]').forEach((el) => el.addEventListener('change', () => { _hlDraftCfg.sets[Number(el.dataset.hlEn)].enabled = el.checked; }));
  host.querySelectorAll('[data-hl-terms]').forEach((el) => el.addEventListener('input', () => {
    _hlDraftCfg.sets[Number(el.dataset.hlTerms)].terms = el.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  }));
  host.querySelectorAll('[data-hl-rm]').forEach((el) => el.addEventListener('click', () => {
    _hlDraftCfg.sets.splice(Number(el.dataset.hlRm), 1);
    renderHlSetsEditor();
  }));
}

function openHighlightConfigModal() {
  _hlDraftCfg = JSON.parse(JSON.stringify(getMatterHighlightConfig()));
  $('hl-run-status')?.classList.add('hidden');
  renderHlSetsEditor();
  $('hl-config-modal')?.classList.remove('hidden');
}

$('btn-open-hl-config')?.addEventListener('click', openHighlightConfigModal);
$('close-hl-config-modal')?.addEventListener('click', () => $('hl-config-modal')?.classList.add('hidden'));
$('hl-cancel-btn')?.addEventListener('click', () => $('hl-config-modal')?.classList.add('hidden'));
$('hl-add-set-btn')?.addEventListener('click', () => {
  if (!_hlDraftCfg) return;
  const palette = ['#fef08a', '#fecaca', '#bae6fd', '#bbf7d0', '#e9d5ff', '#fed7aa'];
  _hlDraftCfg.sets.push({
    id: `hl-${Date.now()}`,
    name: `Custom Set ${_hlDraftCfg.sets.length + 1}`,
    color: palette[_hlDraftCfg.sets.length % palette.length],
    textColor: '#0f172a',
    enabled: true,
    terms: [],
  });
  renderHlSetsEditor();
});

$('hl-run-btn')?.addEventListener('click', () => {
  if (!_hlDraftCfg) return;
  _hlDraftCfg.enabled = true;
  _hlDraftCfg.applyInText = Boolean($('hl-opt-text')?.checked);
  _hlDraftCfg.applyInNative = Boolean($('hl-opt-native')?.checked);
  _hlDraftCfg.executedAt = new Date().toISOString();

  // Execute highlighting parameters across loaded matter documents to compute hit metrics
  const docs = state.docs || [];
  const activeSets = _hlDraftCfg.sets.filter((s) => s.enabled && s.terms && s.terms.length);
  let matchedDocs = 0;
  let totalHits = 0;
  for (const d of docs) {
    const haystack = `${d.subject || ''} ${d.filename || d.file_name || ''} ${d.text_preview || d.extracted_text || ''}`;
    let docHits = 0;
    for (const s of activeSets) {
      for (const term of s.terms) {
        if (!term) continue;
        const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        const m = haystack.match(re);
        if (m) docHits += m.length;
      }
    }
    if (docHits > 0) {
      matchedDocs++;
      totalHits += docHits;
    }
  }
  _hlDraftCfg.lastRunSummary = `Executed ${activeSets.length} highlight set(s) across ${docs.length} document(s) — ${matchedDocs} matched (${totalHits} total hits).`;
  saveMatterHighlightConfig(_hlDraftCfg);
  syncAdminHighlightsToggle();

  const st = $('hl-run-status');
  if (st) {
    st.textContent = _hlDraftCfg.lastRunSummary;
    st.className = 'status-banner';
    st.classList.remove('hidden');
  }
  applyHighlightsToDocViewer();
});

// Highlighting engine applied safely to text nodes inside #doc-viewer
let _hlObserverPaused = false;
function clearDocViewerHighlights(root) {
  if (!root) return;
  root.querySelectorAll('mark.tracer-phl').forEach((m) => {
    const txt = document.createTextNode(m.textContent || '');
    m.replaceWith(txt);
  });
  root.normalize();
}

function applyHighlightsToDocViewer() {
  const viewer = $('doc-viewer');
  if (!viewer) return;
  const cfg = getMatterHighlightConfig();
  _hlObserverPaused = true;
  try {
    clearDocViewerHighlights(viewer);
    const vtab = state.viewerTab || 'native';
    const shouldApply =
      cfg.enabled &&
      Boolean(cfg.executedAt) &&
      ((vtab === 'text' && cfg.applyInText) || (vtab === 'native' && cfg.applyInNative));

    const perSetCounts = {};
    let totalDocHits = 0;

    if (shouldApply) {
      const activeRules = [];
      for (const s of cfg.sets || []) {
        perSetCounts[s.id] = 0;
        if (!s.enabled || !s.terms || !s.terms.length) continue;
        for (const term of s.terms) {
          if (term && term.length >= 2) {
            activeRules.push({ setId: s.id, color: s.color || '#fef08a', textColor: s.textColor || '#0f172a', term });
          }
        }
      }
      if (activeRules.length) {
        activeRules.sort((a, b) => b.term.length - a.term.length);
        const escaped = activeRules.map((r) => r.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        const masterRe = new RegExp(`(${escaped.join('|')})`, 'gi');
        const ruleLookup = new Map(activeRules.map((r) => [r.term.toLowerCase(), r]));

        const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            const p = node.parentElement;
            if (!p || p.closest('script,style,button,input,select,textarea,.empty-box,.xl-toolbar,.tracer-pdf-bar,.tracer-pdf-msg')) return NodeFilter.FILTER_REJECT;
            if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_SKIP;
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        const textNodes = [];
        let cur;
        while ((cur = walker.nextNode())) textNodes.push(cur);

        for (const tn of textNodes) {
          const val = tn.nodeValue;
          if (!masterRe.test(val)) continue;
          masterRe.lastIndex = 0;
          const frag = document.createDocumentFragment();
          let lastIdx = 0;
          let m;
          while ((m = masterRe.exec(val)) !== null) {
            if (m.index > lastIdx) frag.appendChild(document.createTextNode(val.slice(lastIdx, m.index)));
            const hitText = m[0];
            const rule = ruleLookup.get(hitText.toLowerCase()) || activeRules[0];
            const mark = document.createElement('mark');
            mark.className = 'tracer-phl';
            mark.style.backgroundColor = rule.color;
            mark.style.color = rule.textColor;
            mark.style.padding = '0 2px';
            mark.style.borderRadius = '3px';
            mark.textContent = hitText;
            frag.appendChild(mark);
            perSetCounts[rule.setId] = (perSetCounts[rule.setId] || 0) + 1;
            totalDocHits++;
            lastIdx = m.index + hitText.length;
          }
          if (lastIdx < val.length) frag.appendChild(document.createTextNode(val.slice(lastIdx)));
          tn.replaceWith(frag);
        }
      }
    }

    const badge = $('viewer-hl-hit-badge');
    if (badge) {
      if (shouldApply && totalDocHits > 0) {
        badge.textContent = String(totalDocHits);
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    }
    refreshViewerHighlightsUI(perSetCounts);
  } finally {
    setTimeout(() => { _hlObserverPaused = false; }, 30);
  }
}

function refreshViewerHighlightsUI(perSetCounts = {}) {
  const body = $('viewer-hl-popover-body');
  if (!body) return;
  const cfg = getMatterHighlightConfig();
  if (!cfg.enabled) {
    body.innerHTML = `
      <div class="muted">Persistent Highlighting is currently <strong>disabled</strong> for Matter #${state.activeMatterCode || '—'}. A Matter Admin must enable and run highlighting in <strong>Matter Admin → Matter Settings &amp; Modules</strong>.</div>
    `;
  } else if (!cfg.executedAt) {
    body.innerHTML = `
      <div class="muted">Highlighting is enabled for this matter, but a Matter Admin has not run the highlighting parameters yet.</div>
    `;
  } else {
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;">
        <div style="display:flex;gap:10px;">
          <label style="display:inline-flex;align-items:center;gap:5px;margin:0;cursor:pointer;">
            <input type="checkbox" id="hl-pop-text" ${cfg.applyInText ? 'checked' : ''} style="width:auto;" />
            <span>Text</span>
          </label>
          <label style="display:inline-flex;align-items:center;gap:5px;margin:0;cursor:pointer;">
            <input type="checkbox" id="hl-pop-native" ${cfg.applyInNative ? 'checked' : ''} style="width:auto;" />
            <span>Native</span>
          </label>
        </div>
        <div style="display:inline-flex;gap:4px;">
          <button type="button" id="hl-jump-prev" class="btn-secondary btn-sm" style="padding:2px 7px;font-size:11px;" title="Previous Highlight Hit">&#8593; Hit</button>
          <button type="button" id="hl-jump-next" class="btn-secondary btn-sm" style="padding:2px 7px;font-size:11px;" title="Next Highlight Hit">&#8595; Hit</button>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;max-height:140px;overflow-y:auto;">
        ${(cfg.sets || [])
          .map(
            (s, idx) => `<label style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin:0;cursor:pointer;">
              <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
                <input type="checkbox" data-pop-hl-idx="${idx}" ${s.enabled ? 'checked' : ''} style="width:auto;" />
                <span style="width:12px;height:12px;border-radius:3px;background:${s.color};border:1px solid rgba(0,0,0,0.15);flex-shrink:0;"></span>
                <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${s.name}</span>
              </span>
              <span class="badge badge-open" style="font-size:10px;">${perSetCounts[s.id] || 0}</span>
            </label>`
          )
          .join('')}
      </div>
      <div id="hl-hit-nav-list" style="margin-top:8px;padding-top:8px;border-top:1px solid #e2e8f0;max-height:130px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;"></div>
    `;
    const navList = $('hl-hit-nav-list');
    const marks = Array.from($('doc-viewer')?.querySelectorAll('mark.tracer-phl') || []);
    if (navList) {
      if (!marks.length) {
        navList.innerHTML = `<div class="muted" style="font-size:11px;">No highlight hits on this document.</div>`;
      } else {
        navList.innerHTML = marks.slice(0, 20).map((m, i) => {
          const ctx = (m.parentElement?.textContent || m.textContent || '').trim().slice(0, 68).replace(/</g, '&lt;');
          return `<button type="button" class="btn-secondary btn-sm hl-snip-btn" data-snip-idx="${i}" style="text-align:left;padding:3px 6px;font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">#${i + 1}: ${ctx}</button>`;
        }).join('');
        navList.querySelectorAll('.hl-snip-btn').forEach((b) => {
          b.addEventListener('click', () => {
            const target = marks[Number(b.dataset.snipIdx)];
            if (target) {
              marks.forEach((x) => { x.style.outline = ''; });
              target.style.outline = '2px solid #2563eb';
              target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          });
        });
      }
    }
    $('hl-pop-text')?.addEventListener('change', (e) => {
      const c = getMatterHighlightConfig();
      c.applyInText = e.target.checked;
      saveMatterHighlightConfig(c, null, { localOnly: true });
      applyHighlightsToDocViewer();
    });
    $('hl-pop-native')?.addEventListener('change', (e) => {
      const c = getMatterHighlightConfig();
      c.applyInNative = e.target.checked;
      saveMatterHighlightConfig(c, null, { localOnly: true });
      applyHighlightsToDocViewer();
    });
    $('hl-jump-prev')?.addEventListener('click', () => jumpViewerMark('mark.tracer-phl', -1));
    $('hl-jump-next')?.addEventListener('click', () => jumpViewerMark('mark.tracer-phl', 1));
    body.querySelectorAll('[data-pop-hl-idx]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const c = getMatterHighlightConfig();
        c.sets[Number(cb.dataset.popHlIdx)].enabled = cb.checked;
        saveMatterHighlightConfig(c, null, { localOnly: true });
        applyHighlightsToDocViewer();
      });
    });
  }
}

$('btn-viewer-highlights-menu')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('viewer-highlights-popover');
  if (!pop) return;
  const isOpening = pop.classList.contains('hidden');
  pop.classList.toggle('hidden');
  if (isOpening) applyHighlightsToDocViewer();
});
$('close-viewer-hl-popover')?.addEventListener('click', () => $('viewer-highlights-popover')?.classList.add('hidden'));
$('viewer-highlights-popover')?.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => $('viewer-highlights-popover')?.classList.add('hidden'));

const _hlViewerEl = $('doc-viewer');
if (_hlViewerEl && typeof MutationObserver !== 'undefined') {
  // One watcher runs both passes: with a watcher each, the first pass paused the second, so search
  // terms were never highlighted in the Native view. (applyActiveSearchQueryHighlight is defined below.)
  new MutationObserver(() => {
    if (_hlObserverPaused) return;
    applyHighlightsToDocViewer();
    applyActiveSearchQueryHighlight();
  }).observe(_hlViewerEl, { childList: true, subtree: true });
  // The PDF viewer adds pages in quick batches, some during the pause above; highlight each batch.
  _hlViewerEl.addEventListener('tracerpdf:pagesadded', () => {
    applyHighlightsToDocViewer();
    applyActiveSearchQueryHighlight();
    if ($('viewer-find-input')?.value.trim()) runInlineViewerFind(false);
  });
}

// ===== REVIEW ERGONOMICS: READ-ONLY / EDIT MODE, COPY PREVIOUS, SAVE & NEXT =====
let _codingReadOnly = false;
let _lastSavedCodingSnapshot = null;

function applyCodingReadOnlyState() {
  const btn = $('btn-toggle-coding-mode');
  if (btn) {
    btn.textContent = _codingReadOnly ? 'Read-Only' : 'Edit Mode';
    btn.style.background = _codingReadOnly ? '#fef3c7' : '';
    btn.style.color = _codingReadOnly ? '#92400e' : '';
    btn.style.borderColor = _codingReadOnly ? '#f59e0b' : '';
  }
  const panel = document.querySelector('.wb-right .right-scroll');
  if (!panel) return;
  panel.querySelectorAll('select, input, button:not(#btn-toggle-coding-mode)').forEach((el) => {
    el.disabled = _codingReadOnly;
  });
}

$('btn-toggle-coding-mode')?.addEventListener('click', () => {
  _codingReadOnly = !_codingReadOnly;
  applyCodingReadOnlyState();
});

// ===== ONE-CLICK CODING CHOICES =====
// Responsiveness and Privilege Tag are picked with buttons. The drop-downs stay in the page (hidden) as the
// single place the value lives, so hotkeys, saving, mass edit and the coding rules keep working untouched.
// Setting a drop-down from code updates the buttons, and a click on a button sets the drop-down.
function initCodingChoices() {
  const valueProp = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  const TONES = {
    Responsive: 'ok', 'Non-Responsive': 'no', 'Hot Doc': 'hot',
    'Potentially Privileged': 'warn', Confidential: 'warn', 'Attorney-Client Privileged': 'priv', 'Work Product': 'priv',
  };
  const RESTING = { 'code-resp': 'Pending', 'code-priv': 'None' };
  const statusSel = $('code-status');
  const syncStatus = () => {
    const v = statusSel?.value || 'Unreviewed';
    const badge = $('code-status-badge');
    if (badge) {
      badge.textContent = v;
      badge.className = `code-badge ${v === 'Reviewed' ? 'ok' : v === 'Flagged' ? 'no' : v === 'Needs QC' ? 'warn' : ''}`;
    }
    $('code-status-note')?.classList.toggle('hidden', v !== 'Unreviewed');
  };
  const hook = (sel, after) => {
    if (!sel || sel.dataset.hooked) return;
    sel.dataset.hooked = '1';
    Object.defineProperty(sel, 'value', {
      configurable: true,
      get() { return valueProp.get.call(this); },
      set(v) { valueProp.set.call(this, v); after(); },
    });
  };
  hook(statusSel, syncStatus);
  document.querySelectorAll('.code-choices').forEach((box) => {
    const sel = $(box.dataset.for);
    if (!sel) return;
    const sync = () => {
      box.querySelectorAll('.code-choice').forEach((b) => {
        const on = b.dataset.v === sel.value;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', String(on));
        b.disabled = _codingReadOnly;
      });
    };
    const render = () => {
      box.innerHTML = [...sel.options]
        .map((o) => `<button type="button" class="code-choice ${TONES[o.value] || ''}" role="radio" aria-checked="false" data-v="${directoryText(o.value)}">${directoryText(o.textContent)}</button>`)
        .join('');
      sync();
    };
    hook(sel, sync);
    new MutationObserver(render).observe(sel, { childList: true });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('.code-choice');
      if (!b || b.disabled) return;
      sel.value = b.dataset.v;
      if (b.dataset.v !== RESTING[sel.id] && statusSel?.value === 'Unreviewed') statusSel.value = 'Reviewed';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    render();
  });
  syncStatus();
}
initCodingChoices();

function captureCurrentCodingSnapshot() {
  const tags = Array.from(document.querySelectorAll('#issue-tags-list input[type="checkbox"]:checked')).map((c) => c.value);
  _lastSavedCodingSnapshot = {
    status: $('code-status')?.value || 'Reviewed',
    resp: $('code-resp')?.value || 'Pending',
    priv: $('code-priv')?.value || 'None',
    tags,
  };
}

$('save-coding-btn')?.addEventListener('click', captureCurrentCodingSnapshot);

$('btn-copy-prev-coding')?.addEventListener('click', () => {
  if (!_lastSavedCodingSnapshot) {
    const msg = $('coding-status-msg');
    if (msg) {
      msg.textContent = 'Save coding on a document first to use Copy Previous.';
      msg.classList.remove('hidden');
    }
    return;
  }
  if ($('code-status')) $('code-status').value = _lastSavedCodingSnapshot.status;
  if ($('code-resp')) $('code-resp').value = _lastSavedCodingSnapshot.resp;
  if ($('code-priv')) $('code-priv').value = _lastSavedCodingSnapshot.priv;
  const tagSet = new Set(_lastSavedCodingSnapshot.tags || []);
  document.querySelectorAll('#issue-tags-list input[type="checkbox"]').forEach((cb) => {
    cb.checked = tagSet.has(cb.value);
  });
  const msg = $('coding-status-msg');
  if (msg) {
    msg.textContent = 'Copied coding choices from previous document. Click Save or Save & Next to apply.';
    msg.classList.remove('hidden');
  }
});

$('save-and-next-btn')?.addEventListener('click', async () => {
  if (_codingReadOnly || !state.selectedDoc) return;
  captureCurrentCodingSnapshot();
  $('save-coding-btn')?.click();
  setTimeout(() => {
    const docs = state.docs || [];
    const curIdx = docs.findIndex((d) => d.doc_id === state.selectedDoc?.doc_id);
    if (curIdx >= 0 && curIdx + 1 < docs.length) {
      const nextDoc = docs[curIdx + 1];
      if (typeof selectDocument === 'function') selectDocument(nextDoc);
      else document.querySelector(`#docs-tbody tr:nth-child(${curIdx + 2})`)?.click();
    }
  }, 260);
});

// ===== MASS EDIT / MASS TAGGING & EXPORT DOCUMENT LIST TO CSV =====
function getTargetDocsForBulk() {
  const checkedIds = new Set(
    Array.from(document.querySelectorAll('#docs-tbody input.doc-row-chk:checked, #docs-tbody input[type="checkbox"]:checked'))
      .map((cb) => cb.dataset.docId || cb.value || cb.closest('tr')?.dataset?.docId)
      .filter(Boolean)
  );
  const allDocs = state.docs || [];
  if (checkedIds.size > 0) {
    return { mode: 'selected', docs: allDocs.filter((d) => checkedIds.has(d.doc_id) || checkedIds.has(String(d.doc_num))) };
  }
  return { mode: 'all', docs: allDocs };
}

$('open-mass-edit-modal')?.addEventListener('click', () => {
  const { mode, docs } = getTargetDocsForBulk();
  const info = $('mass-edit-target-info');
  if (info) {
    info.textContent = mode === 'selected'
      ? `Applying changes to ${docs.length} checked document(s).`
      : `No checkboxes selected — will apply to all ${docs.length} currently displayed document(s).`;
  }
  $('me-progress')?.classList.add('hidden');
  $('mass-edit-modal')?.classList.remove('hidden');
});
$('close-mass-edit-modal')?.addEventListener('click', () => $('mass-edit-modal')?.classList.add('hidden'));
$('cancel-mass-edit-btn')?.addEventListener('click', () => $('mass-edit-modal')?.classList.add('hidden'));

$('apply-mass-edit-btn')?.addEventListener('click', async () => {
  const { docs } = getTargetDocsForBulk();
  if (!docs.length) return;
  const stVal = $('me-status')?.value || '';
  const respVal = $('me-resp')?.value || '';
  const privVal = $('me-priv')?.value || '';
  const addTag = $('me-tag')?.value.trim() || '';
  if (!stVal && !respVal && !privVal && !addTag) {
    const p = $('me-progress');
    if (p) { p.textContent = 'Select at least one field to update.'; p.classList.remove('hidden'); }
    return;
  }
  const prog = $('me-progress');
  const btn = $('apply-mass-edit-btn');
  if (btn) btn.disabled = true;
  if (prog) { prog.textContent = `Updating 0 / ${docs.length} documents...`; prog.classList.remove('hidden'); }

  let done = 0;
  for (const d of docs) {
    const existingTags = typeof d.issue_tags === 'string'
      ? d.issue_tags.split(/[;,]/).map((s) => s.trim()).filter(Boolean)
      : (Array.isArray(d.issue_tags) ? [...d.issue_tags] : []);
    if (addTag && !existingTags.includes(addTag)) existingTags.push(addTag);
    try {
      await api(`/api/review/documents/${encodeURIComponent(d.doc_id)}/code`, {
        method: 'POST',
        body: JSON.stringify({
          workspace_id: d.matter_code || state.activeMatterCode,
          session_id: reviewWf?.sessionId || null,
          decisions: {
            responsiveness: respVal || d.responsiveness || 'Pending',
            privilege_tag: privVal || d.privilege_tag || 'None',
            issue_tags: existingTags.join('; '),
          },
          propagate_family: false,
          is_mass_edit: true,
        }),
      });
    } catch {}
    done++;
    if (prog && (done % 5 === 0 || done === docs.length)) {
      prog.textContent = `Updated ${done} / ${docs.length} documents...`;
    }
  }
  if (btn) btn.disabled = false;
  if (prog) prog.textContent = `Mass Edit complete: updated ${done} document(s).`;
  if (typeof loadDocuments === 'function') await loadDocuments();
});

$('btn-export-grid-csv')?.addEventListener('click', () => {
  const docs = state.selectedDocIds.size ? state.docs.filter(d => state.selectedDocIds.has(d.doc_id)) : state.docs;
  if (!docs.length) return;
  const cols = [
    ['DocID', (d) => d.doc_id ?? ''],
    ['UniqueID', (d) => d.unique_id ?? ''],
    ['ControlNumber', (d) => d.control_number || d.doc_id || ''],
    ['EmailSubject', (d) => d.subject || ''],
    ['FileName', (d) => d.filename || d.file_name || ''],
    ['Custodian', (d) => d.custodian || ''],
    ['FileType', (d) => d.magic_file_type || d.file_ext || ''],
    ['ReviewStatus', (d) => d.review_status || 'Unreviewed'],
    ['Responsiveness', (d) => d.responsiveness || 'Pending'],
    ['PrivilegeTag', (d) => d.privilege_tag || 'None'],
    ['IssueTags', (d) => d.issue_tags || ''],
    ['ProcessingTags', d => processingTags(d).join('; ')],
    ['MD5', (d) => d.md5 || ''],
  ];
  downloadReviewCsv('DocumentList', docs, cols);
});

$('btn-export-processing-csv').addEventListener('click', () => {
  const docs = state.docs.filter(d => processingTags(d).length);
  if (!docs.length) return tracerInAppAlert('No processing tags in the current Review results.');
  downloadReviewCsv('ProcessingExceptions', docs, [
    ['DocID', d => d.doc_id],
    ['ControlNumber', d => d.control_number || d.doc_id],
    ['BatchID', d => d.batch_id],
    ['FileName', d => d.filename],
    ['SizeBytes', d => d.byte_size],
    ['ProcessingTags', d => processingTags(d).join('; ')],
    ['OCRStatus', d => d.ocr_status],
    ['Guidance', d => processingGuidance(processingTags(d))],
  ]);
});

function downloadReviewCsv(name, docs, cols) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [cols.map(([h]) => esc(h)).join(',')];
  for (const d of docs) {
    lines.push(cols.map(([, fn]) => esc(fn(d))).join(','));
  }
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Matter_${state.activeMatterCode || 'Export'}_${name}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ===== INLINE FIND-IN-DOCUMENT & HIGHLIGHT HIT NAVIGATION =====
let _viewerJumpIdx = -1;
function jumpViewerMark(selector, delta) {
  const viewer = $('doc-viewer');
  if (!viewer) return 0;
  const marks = Array.from(viewer.querySelectorAll(selector));
  if (!marks.length) return 0;
  marks.forEach((m) => { m.style.outline = ''; });
  _viewerJumpIdx = (_viewerJumpIdx + delta + marks.length) % marks.length;
  const target = marks[_viewerJumpIdx];
  target.style.outline = '2px solid #2563eb';
  target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  return marks.length;
}

function runInlineViewerFind(jumpFirst = true) {
  const viewer = $('doc-viewer');
  const q = ($('viewer-find-input')?.value || '').trim();
  const cntEl = $('viewer-find-count');
  if (!viewer) return;
  _hlObserverPaused = true;
  try {
    viewer.querySelectorAll('mark.tracer-find-hit').forEach((m) => m.replaceWith(document.createTextNode(m.textContent || '')));
    viewer.normalize();
    _viewerJumpIdx = -1;
    if (!q) {
      if (cntEl) cntEl.textContent = '';
      return;
    }
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('script,style,button,input,select,textarea,.empty-box,.xl-toolbar,.tracer-pdf-bar,.tracer-pdf-msg')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    let total = 0;
    for (const tn of nodes) {
      const val = tn.nodeValue;
      if (!re.test(val)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = re.exec(val)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.className = 'tracer-find-hit';
        mk.style.backgroundColor = '#fde047';
        mk.style.color = '#0f172a';
        mk.style.padding = '0 1px';
        mk.style.borderRadius = '2px';
        mk.textContent = m[0];
        frag.appendChild(mk);
        total++;
        last = m.index + m[0].length;
      }
      if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
      tn.replaceWith(frag);
    }
    if (cntEl) cntEl.textContent = total ? `1/${total}` : '0/0';
    if (jumpFirst && total > 0) jumpViewerMark('mark.tracer-find-hit', 1);
  } finally {
    setTimeout(() => { _hlObserverPaused = false; }, 30);
  }
}

$('viewer-find-input')?.addEventListener('input', () => runInlineViewerFind(true));
$('viewer-find-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const total = jumpViewerMark('mark.tracer-find-hit', e.shiftKey ? -1 : 1);
    const cntEl = $('viewer-find-count');
    if (cntEl && total) cntEl.textContent = `${_viewerJumpIdx + 1}/${total}`;
  }
});
$('viewer-find-prev')?.addEventListener('click', () => {
  const total = jumpViewerMark('mark.tracer-find-hit', -1);
  const cntEl = $('viewer-find-count');
  if (cntEl && total) cntEl.textContent = `${_viewerJumpIdx + 1}/${total}`;
});
$('viewer-find-next')?.addEventListener('click', () => {
  const total = jumpViewerMark('mark.tracer-find-hit', 1);
  const cntEl = $('viewer-find-count');
  if (cntEl && total) cntEl.textContent = `${_viewerJumpIdx + 1}/${total}`;
});

// ===== COLUMN TALLY / FREQUENCY BREAKDOWN =====
function renderTallyResults() {
  const field = $('tally-field-select')?.value || 'custodian';
  const body = $('tally-results-body');
  if (!body) return;
  const docs = state.docs || [];
  const counts = new Map();
  for (const d of docs) {
    const val = String(d[field] || '—').trim() || '—';
    counts.set(val, (counts.get(val) || 0) + 1);
  }
  const rows = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const total = Math.max(1, docs.length);
  body.innerHTML = `
    <table class="data-table compact-table">
      <thead><tr><th>Value</th><th style="width:80px;text-align:right;">Count</th><th style="width:90px;text-align:right;">Share</th></tr></thead>
      <tbody>
        ${rows.map(([v, c]) => `<tr><td>${v.replace(/</g, '&lt;')}</td><td style="text-align:right;font-weight:600;">${c}</td><td style="text-align:right;" class="muted">${((c / total) * 100).toFixed(1)}%</td></tr>`).join('')}
      </tbody>
    </table>
  `;
}
$('open-tally-modal')?.addEventListener('click', () => { renderTallyResults(); $('tally-modal')?.classList.remove('hidden'); });
$('close-tally-modal')?.addEventListener('click', () => $('tally-modal')?.classList.add('hidden'));
$('tally-field-select')?.addEventListener('change', renderTallyResults);

// ===== AUTOMATED PRIVILEGE LOG GENERATOR =====
function getPrivilegedDocs() {
  return (state.docs || []).filter((d) => {
    const p = (d.privilege_tag || '').toLowerCase();
    return p && p !== 'none';
  });
}

function renderPrivilegeLogModal() {
  const privDocs = getPrivilegedDocs();
  const sum = $('priv-log-summary');
  const wrap = $('priv-log-table-wrap');
  if (sum) sum.textContent = `${privDocs.length} privileged / withheld document(s) identified in Matter #${state.activeMatterCode || '—'}.`;
  if (!wrap) return;
  if (!privDocs.length) {
    wrap.innerHTML = `<div class="empty-box" style="margin:12px;">No documents are currently tagged with a Privilege Tag (Attorney-Client Privileged, Work Product, or Confidential). Tag documents in Review to populate the Privilege Log.</div>`;
    return;
  }
  wrap.innerHTML = `
    <table class="data-table compact-table">
      <thead>
        <tr>
          <th>Priv ID</th><th>Control #</th><th>Date</th><th>Custodian</th><th>Author / From</th><th>Subject / File</th><th>Privilege Basis</th><th>Description</th>
        </tr>
      </thead>
      <tbody>
        ${privDocs
          .map((d, i) => {
            const basis = d.privilege_tag || 'Attorney-Client Privileged';
            const desc = basis.includes('Work Product')
              ? 'Communication / document prepared in anticipation of litigation.'
              : 'Confidential communication reflecting legal advice with counsel.';
            return `<tr>
              <td><strong>PRIV-${String(i + 1).padStart(4, '0')}</strong></td>
              <td><code>${directoryText(d.control_number || d.doc_id)}</code></td>
              <td>${(d.sent_date || d.ingested_at || '').slice(0, 10) || '—'}</td>
              <td>${directoryText(d.custodian || '—')}</td>
              <td>${directoryText(d.author || '—')}</td>
              <td>${(d.subject || d.filename || '—').replace(/</g, '&lt;')}</td>
              <td><span class="badge badge-warn">${directoryText(basis)}</span></td>
              <td class="muted">${desc}</td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

$('open-priv-log-modal')?.addEventListener('click', () => { renderPrivilegeLogModal(); $('priv-log-modal')?.classList.remove('hidden'); });
$('close-priv-log-modal')?.addEventListener('click', () => $('priv-log-modal')?.classList.add('hidden'));
$('cancel-priv-log-btn')?.addEventListener('click', () => $('priv-log-modal')?.classList.add('hidden'));
$('export-priv-log-csv-btn')?.addEventListener('click', () => {
  const privDocs = getPrivilegedDocs();
  if (!privDocs.length) return;
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['PrivID', 'ControlNumber', 'DocID', 'Date', 'Custodian', 'From', 'Subject_File', 'PrivilegeBasis', 'PrivilegeDescription'].map(esc).join(',')];
  privDocs.forEach((d, i) => {
    const basis = d.privilege_tag || 'Attorney-Client Privileged';
    const desc = basis.includes('Work Product')
      ? 'Communication / document prepared in anticipation of litigation.'
      : 'Confidential communication reflecting legal advice with counsel.';
    lines.push([
      `PRIV-${String(i + 1).padStart(4, '0')}`,
      d.control_number || d.doc_id,
      d.doc_id ?? '',
      (d.sent_date || d.ingested_at || '').slice(0, 10),
      d.custodian || '',
      d.author || '',
      d.subject || d.filename || '',
      basis,
      desc,
    ].map(esc).join(','));
  });
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Matter_${state.activeMatterCode || 'Case'}_PrivilegeLog_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
});

// Grid Actions 3-bar menu toggle & auto-close (fixed positioning so never clipped by center-top)
$('btn-grid-actions-menu')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('grid-actions-popover');
  const btn = $('btn-grid-actions-menu');
  if (!pop || !btn) return;
  const opening = pop.classList.contains('hidden');
  pop.classList.toggle('hidden');
  if (opening) {
    const r = btn.getBoundingClientRect();
    pop.style.position = 'fixed';
    pop.style.top = `${Math.round(r.bottom + 6)}px`;
    pop.style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`;
    pop.style.zIndex = '9999';
    pop.style.maxHeight = Math.max(80, window.innerHeight - r.bottom - 20) + 'px';
    pop.style.overflowY = 'auto';
  }
});
$('grid-actions-popover')?.addEventListener('click', (e) => {
  if (e.target.closest('button')) $('grid-actions-popover')?.classList.add('hidden');
  e.stopPropagation();
});
document.addEventListener('click', () => $('grid-actions-popover')?.classList.add('hidden'));

// ===== SEARCH TERM REPORTS =====
// Saved per matter on the server and counted on the real search index (same syntax as the search bar).
const str = { reports: [], active: null, busy: false, cleared: false, scope: 'review' };

const STR_ICON = {
  search: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6.5 1a5.5 5.5 0 014.4 8.8l3.4 3.4-1.4 1.4-3.4-3.4A5.5 5.5 0 116.5 1zm0 2a3.5 3.5 0 100 7 3.5 3.5 0 000-7z"/></svg>',
  report: '<svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10 1H4a1 1 0 00-1 1v12a1 1 0 001 1h8a1 1 0 001-1V4l-3-3zm0 1.5L11.5 4H10V2.5zM5 12V9h1.5v3H5zm2.2 0V7H8.7v5H7.2zm2.2 0V8.5H11V12H9.4z"/></svg>',
  reportBig: '<svg width="28" height="28" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10 1H4a1 1 0 00-1 1v12a1 1 0 001 1h8a1 1 0 001-1V4l-3-3zm0 1.5L11.5 4H10V2.5zM5 12V9h1.5v3H5zm2.2 0V7H8.7v5H7.2zm2.2 0V8.5H11V12H9.4z"/></svg>',
  print: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 1h8v3H4V1zM2 5h12a1 1 0 011 1v5h-3V9H4v2H1V6a1 1 0 011-1zm2 5h8v5H4v-5z"/></svg>',
  download: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M7 1h2v7h2.5L8 12 4.5 8H7V1zM2 13h12v2H2v-2z"/></svg>',
  more: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3 6.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm5 0a1.5 1.5 0 100 3 1.5 1.5 0 000-3zm5 0a1.5 1.5 0 100 3 1.5 1.5 0 000-3z"/></svg>',
  chevUp: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 5.2l4.3 4.3a.9.9 0 11-1.3 1.3L8 7.8l-3 2.8a.9.9 0 11-1.3-1.3L8 5.2z"/></svg>',
  chevDown: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.3 5.3a1 1 0 011.4 0L8 8.6l3.3-3.3a1 1 0 111.4 1.4l-4 4a1 1 0 01-1.4 0l-4-4a1 1 0 010-1.4z"/></svg>',
};

const strBase = () => `/api/matters/${encodeURIComponent(state.activeMatterCode)}/search-term-reports`;
const strTermsFromInput = () => ($('str-terms-input')?.value || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
const strFmt = (n) => Number(n || 0).toLocaleString('en-US');
const strDate = (iso) => (iso ? String(iso).slice(0, 10) : 'Not run');
const strPct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
// Escaped term text with AND / OR / NOT set in a quieter weight so the search reads at a glance.
const strTermHtml = (term) => directoryText(term).replace(/\b(AND|OR|NOT)\b/g, '<span class="str-op">$1</span>');

function strMessage(text) {
  const el = $('str-msg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
  if (text) setStrEditor(true);
}

function setStrEditor(open) {
  $('str-editor')?.classList.toggle('collapsed', !open);
  $('str-edit-toggle')?.setAttribute('aria-expanded', String(open));
  const n = strTermsFromInput().length;
  if ($('str-edit-hint')) $('str-edit-hint').textContent = open ? '' : `Click to edit the ${n} term${n === 1 ? '' : 's'}`;
}

function setStrScope(scope) {
  str.scope = scope === 'all' ? 'all' : 'review';
  document.querySelectorAll('#str-scope-seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.scope === str.scope)));
  if ($('str-scope-tag')) $('str-scope-tag').textContent = str.scope === 'all' ? 'All documents' : 'Review set';
}

function renderStrList() {
  const box = $('str-list');
  if (!box) return;
  const q = ($('str-filter')?.value || '').trim().toLowerCase();
  const list = str.reports.filter((r) => !q || r.name.toLowerCase().includes(q));
  if (!list.length) {
    box.innerHTML = `<div class="str-empty-list">${str.reports.length ? 'No report matches that name.' : 'Saved reports appear here, with their last run date.'}</div>`;
    return;
  }
  box.innerHTML = list
    .map((r) => `<div class="str-card-wrap${str.active?.report_id === r.report_id ? ' active' : ''}">
      <button type="button" class="str-card" data-str-id="${directoryText(r.report_id)}">
        <b>${directoryText(r.name)}</b>
        <span class="str-card-meta">
          <span class="bp-tag" title="Search terms in this report">${r.terms.length} term${r.terms.length === 1 ? '' : 's'}</span>
          <span class="bp-tag success" title="Documents that hit at least one term">${strFmt(r.result.docs_any_hit)} hit</span>
          <span class="str-card-date" title="Last run">${directoryText(strDate(r.run_at))}</span>
        </span>
      </button>
    </div>`)
    .join('');
}

function renderStrResults() {
  const wrap = $('str-results-wrap');
  const tiles = $('str-tiles');
  if (!wrap) return;
  const r = str.active;
  if (!r || !r.run_at || str.cleared) {
    if (tiles) tiles.innerHTML = '';
    wrap.innerHTML = `<div class="str-blank"><div class="str-blank-ic">${STR_ICON.reportBig}</div>
      <h3>${str.cleared ? 'Cleared' : r ? 'Ready to run' : 'No report open'}</h3>
      <p>${str.cleared ? 'Enter new search terms and click Save &amp; run. The saved report keeps its old results until then.' : r ? 'Click Save &amp; run to count the hits for these terms.' : 'Name a report, list your search terms and click Save &amp; run. Each term is counted on the matter\'s search index.'}</p></div>`;
    return;
  }
  const res = r.result;
  const noHits = res.rows.filter((x) => !x.docs_with_hits && !x.error).length;
  const scopeLabel = r.published_only ? 'Documents in Review' : 'All documents in matter';
  if (tiles) {
    tiles.innerHTML = `
      <div class="str-tile" style="--tile:#8f99a8"><div class="str-tile-l">${directoryText(scopeLabel)}</div><div class="str-tile-n">${strFmt(res.total_docs)}</div><div class="str-tile-s">Run ${directoryText(strDate(r.run_at))} by ${directoryText(r.created_by)}</div></div>
      <div class="str-tile" style="--tile:#7c5cbf"><div class="str-tile-l">Hit at least one term</div><div class="str-tile-n">${strFmt(res.docs_any_hit)}</div><div class="str-tile-s">${strPct(res.docs_any_hit, res.total_docs)}% of the documents searched</div></div>
      <div class="str-tile" style="--tile:#15803d"><div class="str-tile-l">With family members</div><div class="str-tile-n">${strFmt(res.docs_any_hit_family)}</div><div class="str-tile-s">${strFmt(Math.max(0, res.docs_any_hit_family - res.docs_any_hit))} added through families</div></div>
      <div class="str-tile" style="--tile:#d9822b"><div class="str-tile-l">Search terms</div><div class="str-tile-n">${strFmt(res.rows.length)}</div><div class="str-tile-s">${noHits ? `${strFmt(noHits)} with no hits` : 'Every term has hits'}</div></div>`;
  }
  const num = (n, term) => (n > 0 ? `<button type="button" class="str-num" data-str-term="${directoryText(term)}" title="Show these documents in the grid">${strFmt(n)}</button>` : '0');
  wrap.innerHTML = `<table class="str-table">
    <thead><tr><th>Search</th><th class="c2">Documents with hits</th><th class="c3">Documents exclusive to search</th><th class="c4">Documents with hits (including family members)</th></tr></thead>
    <tbody>
      ${res.rows.map((x) => `<tr class="${x.docs_with_hits ? '' : 'zero'}">
        <td><div class="str-term"><span>${strTermHtml(x.term)}</span>${x.error ? '<span class="bp-tag danger" title="' + directoryText(x.error) + '">Invalid search</span>' : (x.docs_with_hits ? '' : '<span class="bp-tag muted">No hits</span>')}</div></td>
        <td class="c2">${num(x.docs_with_hits, x.term)}</td>
        <td class="c3">${strFmt(x.exclusive)}</td>
        <td class="c4">${strFmt(x.with_family)}</td></tr>`).join('')}
      <tr class="tot"><td>All terms combined</td><td class="c2">${strFmt(res.docs_any_hit)}</td><td class="c3"></td><td class="c4">${strFmt(res.docs_any_hit_family)}</td></tr>
    </tbody></table>`;
  wrap.querySelectorAll('[data-str-term]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qInp = $('left-search-q');
      if (qInp) {
        qInp.value = btn.dataset.strTerm;
        $('left-search-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
      $('str-modal')?.classList.add('hidden');
    });
  });
}

function showStrReport(report) {
  str.active = report || null;
  str.cleared = false;
  if ($('str-more')) $('str-more').disabled = !report;
  if ($('str-name')) $('str-name').value = report ? report.name : '';
  if ($('str-terms-input')) $('str-terms-input').value = report ? report.terms.join('\n') : '';
  setStrScope(report && !report.published_only ? 'all' : 'review');
  ['print-str-btn', 'export-str-csv-btn'].forEach((id) => { if ($(id)) $(id).disabled = !report || !report.run_at; });
  strMessage('');
  updateStrTermCount();
  // A finished report shows its numbers first; a new one opens the terms box.
  setStrEditor(!report || !report.run_at);
  renderStrList();
  renderStrResults();
}

function updateStrTermCount() {
  const n = strTermsFromInput().length;
  if ($('str-term-count')) $('str-term-count').textContent = `${n} term${n === 1 ? '' : 's'}`;
}

function decorateStrButtons() {
  const set = (id, icon, label) => { const el = $(id); if (el && !el.dataset.done) { el.innerHTML = `${icon}${label ? `<span>${label}</span>` : ''}`; el.dataset.done = '1'; } };
  set('str-new', SS_ICON_PLUS, 'New report');
  set('run-str-btn', SS_ICON_PLAY, 'Save &amp; run');
  set('print-str-btn', STR_ICON.print, 'Print');
  set('export-str-csv-btn', STR_ICON.download, 'CSV');
  set('str-more', STR_ICON.more, '');
  set('str-pv-print', STR_ICON.print, 'Print');
  set('str-pv-pdf', STR_ICON.download, 'Save as PDF');
  set('str-pv-close', SS_ICON_X, '');
  set('str-hist-close', SS_ICON_X, '');
  set('str-hist-all', STR_ICON.report, 'History of all reports');
  set('str-tfind-prev', STR_ICON.chevUp, '');
  set('str-tfind-next', STR_ICON.chevDown, '');
  if ($('str-tfind-ic') && !$('str-tfind-ic').innerHTML) $('str-tfind-ic').innerHTML = STR_ICON.search;
  set('close-str-modal', SS_ICON_X, '');
  if ($('str-find-ic') && !$('str-find-ic').innerHTML) $('str-find-ic').innerHTML = STR_ICON.search;
  if ($('str-doc-ic') && !$('str-doc-ic').innerHTML) $('str-doc-ic').innerHTML = STR_ICON.report;
  if ($('str-chev') && !$('str-chev').innerHTML) $('str-chev').innerHTML = STR_ICON.chevDown;
}

async function loadStrReports(selectId) {
  if (!state.activeMatterCode) return;
  try {
    str.reports = await api(strBase());
  } catch (err) {
    str.reports = [];
    strMessage(`Could not load reports: ${err.message || err}`);
  }
  const keep = str.reports.find((r) => r.report_id === (selectId || str.active?.report_id));
  showStrReport(keep || str.reports[0] || null);
}

async function runSearchTermReport() {
  if (str.busy) return;
  const name = ($('str-name')?.value || '').trim();
  const terms = strTermsFromInput();
  if (!name) { strMessage('Give the report a name.'); $('str-name')?.focus(); return; }
  if (!terms.length) { strMessage('Enter at least one search term.'); $('str-terms-input')?.focus(); return; }
  str.busy = true;
  const btn = $('run-str-btn');
  if (btn) { btn.disabled = true; btn.querySelector('span').textContent = 'Running...'; }
  strMessage('');
  try {
    const body = JSON.stringify({ name, terms, published_only: str.scope === 'review' });
    const saved = str.active
      ? await api(`${strBase()}/${encodeURIComponent(str.active.report_id)}`, { method: 'PUT', body })
      : await api(strBase(), { method: 'POST', body });
    await loadStrReports(saved.report_id);
    setStrEditor(false);
  } catch (err) {
    strMessage(err.message || String(err));
  } finally {
    str.busy = false;
    if (btn) { btn.disabled = false; btn.querySelector('span').innerHTML = 'Save &amp; run'; }
  }
}

async function deleteStrReport(id) {
  const r = str.reports.find((x) => x.report_id === id);
  if (!r) return;
  try {
    await api(`${strBase()}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (str.active?.report_id === id) str.active = null;
    await loadStrReports();
  } catch (err) {
    strMessage(err.message || String(err));
  }
}

// Report actions: the ... button in the header, or right-click on a report in the list.
function openStrMenu(x, y, id) {
  const r = str.reports.find((q) => q.report_id === id);
  if (!r) return;
  if (window.__strMenuClose) window.__strMenuClose();
  const menu = document.createElement('div');
  menu.id = 'str-menu';
  menu.className = 'bp bp-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Report actions');
  const close = () => { menu.remove(); window.__strMenuClose = null; window.removeEventListener('click', onAway, true); window.removeEventListener('keydown', onKey, true); };
  window.__strMenuClose = close;
  const onAway = (e) => { if (!menu.contains(e.target) && !e.target.closest('#str-more')) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const main = () => {
    menu.innerHTML = `
      <button type="button" class="bp-mi" role="menuitem" data-act="pdf">${STR_ICON.print}<span>Generate PDF / Print...</span></button>
      <button type="button" class="bp-mi" role="menuitem" data-act="history">${STR_ICON.report}<span>View history</span></button>
      <button type="button" class="bp-mi" role="menuitem" data-act="rename">${SS_ICON_EDIT}<span>Rename</span></button>
      <hr class="bp-mdiv" />
      <button type="button" class="bp-mi danger" role="menuitem" data-act="delete">${SS_ICON_TRASH}<span>Delete report...</span></button>`;
  };
  const confirmDelete = () => {
    menu.innerHTML = `
      <div class="str-menu-q">Delete <b>${directoryText(r.name)}</b>? Its saved terms and results are removed for everyone on this matter.</div>
      <div class="str-menu-btns"><button type="button" class="bp-btn small" data-act="cancel">Cancel</button><button type="button" class="bp-btn small danger" data-act="confirm">Delete</button></div>`;
  };
  main();
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.act;
    if (act === 'rename') {
      close();
      if (str.active?.report_id !== id) showStrReport(r);
      const inp = $('str-name');
      inp?.focus();
      inp?.select();
    } else if (act === 'pdf') {
      close();
      if (str.active?.report_id !== id) showStrReport(r);
      openStrPreview();
    } else if (act === 'history') {
      close();
      openStrHistory(id);
    } else if (act === 'delete') {
      confirmDelete();
    } else if (act === 'cancel') {
      close();
    } else if (act === 'confirm') {
      close();
      deleteStrReport(id);
    }
  });
  document.body.appendChild(menu);
  menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - 270))}px`;
  menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - 140))}px`;
  setTimeout(() => { window.addEventListener('click', onAway, true); window.addEventListener('keydown', onKey, true); }, 0);
}

// Clear empties the terms and the results so a new set can be entered. Nothing is saved until Save & run.
function clearStrReport() {
  str.cleared = true;
  if ($('str-terms-input')) $('str-terms-input').value = '';
  strMessage('');
  updateStrTermCount();
  setStrEditor(true);
  ['print-str-btn', 'export-str-csv-btn'].forEach((id) => { if ($(id)) $(id).disabled = true; });
  renderStrResults();
  $('str-terms-input')?.focus();
}

// One Letter-size page layout: 0.6 in margins, 10 pt text, header row repeats on every page.
// ----- Print preview and PDF ---------------------------------------------------------
// The report is laid out as real Letter sheets inside the preview, so what is shown is what prints.
// "Save as PDF" uses the browser's own print dialog (pick "Save as PDF" as the printer): no extra software.
const STR_PRINT_CSS = String.raw`
@page{size:8.5in 11in;margin:0}
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
html,body{margin:0;padding:0}
body{font:9.5pt/1.4 "Segoe UI",Arial,Helvetica,sans-serif;color:#1c2127;background:#dfe3e8}
.sheet{position:relative;display:flex;flex-direction:column;width:8.5in;height:11in;padding:.6in;margin:0 auto 18px;background:#fff;overflow:hidden;break-after:page;page-break-after:always;box-shadow:0 0 0 1px rgba(17,20,24,.1),0 6px 18px rgba(17,20,24,.18)}
.sheet:last-child{break-after:auto;page-break-after:auto}
@media screen{body{padding:18px 0 2px}}
@media print{body{background:#fff;padding:0;zoom:1!important}.sheet{margin:0;box-shadow:none}}
.ph{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-bottom:9px;margin-bottom:14px;border-bottom:2px solid #047857;flex:none}
.ph img{height:28px;width:auto;display:block}
.ph .r{text-align:right;font-size:8pt;line-height:1.35;color:#5f6b7c;max-width:4.2in;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ph .r b{color:#1c2127;font-size:9pt}
.pb{flex:1;min-height:0;overflow:hidden}
.pf{flex:none;display:flex;justify-content:space-between;gap:12px;padding-top:6px;margin-top:8px;border-top:1px solid #d3d8de;font-size:7.5pt;color:#6b7686}
.intro{padding-bottom:14px}
.kick{font-size:7.5pt;font-weight:700;letter-spacing:.09em;color:#047857;text-transform:uppercase}
h1{font-size:19pt;line-height:1.2;margin:3px 0 4px;font-weight:700;overflow-wrap:anywhere}
.meta{font-size:8.5pt;color:#4a5565;line-height:1.5}
.meta b{color:#1c2127}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}
.tile{border:1px solid #d3d8de;border-top:3px solid var(--c,#8f99a8);border-radius:3px;padding:7px 9px}
.tile .l{font-size:6.8pt;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5f6b7c}
.tile .v{font-size:17pt;font-weight:700;line-height:1.15;margin-top:2px}
.tile .s{font-size:7.5pt;color:#6b7686;margin-top:1px}
table.rt{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
.rt th{padding:7px 8px;text-align:right;font-size:7.5pt;font-weight:700;color:#3b4553;vertical-align:bottom;border-top:3px solid var(--c,#8f99a8);background:var(--bg,#eef0f3);border-bottom:1px solid #b9c0ca}
.rt th.t{text-align:left}
.rt .c2{width:1.15in}.rt .c3{width:1.3in}.rt .c4{width:1.5in}
.rt th.c2{--c:#7c5cbf;--bg:#e7dff5}.rt th.c3{--c:#d9822b;--bg:#fbe3c8}.rt th.c4{--c:#15803d;--bg:#d9edcc}
.rt td{padding:5px 8px;border-bottom:1px solid #e3e7ec;vertical-align:top}
.rt td.t{overflow-wrap:anywhere}
.rt td.n{text-align:right;font-variant-numeric:tabular-nums}
.rt td+td,.rt th+th{border-left:1px solid rgba(17,20,24,.09)}
.rt td.c2{background:#f6f2fb}.rt td.c3{background:#fef6ec}.rt td.c4{background:#f1f8ec}
.rt tr.zero td{color:#8a94a3}
.rt tr.tot td{font-weight:700;border-top:2px solid #3b4553;border-bottom:0}
.op{font-size:7.5pt;font-weight:700;color:#5f6b7c;letter-spacing:.03em}
.tag{display:inline-block;margin-left:5px;padding:0 5px;border-radius:9px;font-size:6.8pt;line-height:13px;font-weight:600;vertical-align:1px;background:#e8ebef;color:#4a5565}
.tag.bad{background:#fbe1e2;color:#ac2f33}
.notes{margin-top:10px;font-size:7.5pt;line-height:1.5;color:#5f6b7c}
.notes b{color:#3b4553}
`;

const STR_PRINT_JS = String.raw`
(function () {
  var D = DATA;
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function fmt(n) { return Number(n || 0).toLocaleString('en-US'); }
  function term(t) { return esc(t).replace(/\b(AND|OR|NOT)\b/g, '<span class="op">$1</span>'); }
  var HEAD = '<div class="ph"><img src="/assets/logo-tracer-discovery.png" alt="Tracer Discovery"><div class="r"><b>Search Term Report</b><br>Matter #' + esc(D.matterCode) + (D.matterName ? ' &middot; ' + esc(D.matterName) : '') + '</div></div>';
  var THEAD = '<thead><tr><th class="t">Search</th><th class="c2">Documents with hits</th><th class="c3">Documents exclusive to search</th><th class="c4">Documents with hits (incl. family members)</th></tr></thead>';
  function row(x) {
    var tag = x.error ? '<span class="tag bad">Invalid search</span>' : (!x.hits ? '<span class="tag">No hits</span>' : '');
    return '<tr' + ((x.error || !x.hits) ? ' class="zero"' : '') + '><td class="t">' + term(x.term) + tag + '</td><td class="n c2">' + fmt(x.hits) + '</td><td class="n c3">' + fmt(x.excl) + '</td><td class="n c4">' + fmt(x.fam) + '</td></tr>';
  }
  var TOT = '<tr class="tot"><td class="t">All terms combined</td><td class="n c2">' + fmt(D.anyHit) + '</td><td class="n c3"></td><td class="n c4">' + fmt(D.anyFam) + '</td></tr>';
  var pct = D.totalDocs ? Math.round(D.anyHit / D.totalDocs * 100) : 0;
  function tile(l, v, s, c) { return '<div class="tile" style="--c:' + c + '"><div class="l">' + l + '</div><div class="v">' + v + '</div><div class="s">' + s + '</div></div>'; }
  var INTRO = '<div class="intro"><div class="kick">Search term report</div><h1>' + esc(D.title) + '</h1><div class="meta"><b>' + esc(D.scope) + '</b> &middot; run ' + esc(D.runAt) + ' by ' + esc(D.runBy) + '</div><div class="tiles">'
    + tile('Documents searched', fmt(D.totalDocs), esc(D.scope), '#8f99a8')
    + tile('Hit at least one term', fmt(D.anyHit), pct + '% of documents searched', '#7c5cbf')
    + tile('With family members', fmt(D.anyFam), fmt(Math.max(0, D.anyFam - D.anyHit)) + ' added through families', '#15803d')
    + tile('Search terms', fmt(D.termCount), fmt(D.noHits) + ' with no hits', '#d9822b') + '</div></div>';
  var NOTES = '<div class="notes"><b>Exclusive to search:</b> documents that hit this term and no other term in this report. <b>Family members:</b> every other document in the same family as a document with a hit. Counts come from the matter search index at the time the report was run.</div>';
  function sheet() {
    var s = document.createElement('section');
    s.className = 'sheet';
    s.innerHTML = HEAD + '<div class="pb"></div><div class="pf"><span>Printed ' + esc(D.printedAt) + (D.printedBy ? ' by ' + esc(D.printedBy) : '') + '</span><span class="pg"></span></div>';
    document.body.appendChild(s);
    return s;
  }
  var rows = D.rows.map(row);
  rows.push(TOT);
  // Measure everything once, then deal the rows out onto sheets.
  var probe = sheet();
  probe.style.visibility = 'hidden';
  var pb = probe.querySelector('.pb');
  pb.style.overflow = 'visible';
  pb.innerHTML = INTRO + '<table class="rt">' + THEAD + '<tbody>' + rows.join('') + '</tbody></table>' + NOTES;
  var avail = pb.clientHeight - 4;
  var introH = pb.querySelector('.intro').offsetHeight;
  var theadH = pb.querySelector('thead').offsetHeight;
  var notesH = pb.querySelector('.notes').offsetHeight + 10;
  var hs = [].map.call(pb.querySelectorAll('tbody tr'), function (tr) { return tr.getBoundingClientRect().height; });
  probe.parentNode.removeChild(probe);
  var pages = [], cur = { r: [], h: introH + theadH, intro: true, notes: false };
  for (var i = 0; i < rows.length; i++) {
    if (cur.h + hs[i] > avail && cur.r.length) {
      var carry = null;
      if (i === rows.length - 1 && cur.r.length > 1) { carry = cur.r.pop(); }
      pages.push(cur);
      cur = { r: [], h: theadH, intro: false, notes: false };
      if (carry !== null) { cur.r.push(carry); cur.h += hs[carry]; }
    }
    cur.r.push(i);
    cur.h += hs[i];
  }
  if (cur.h + notesH <= avail) { cur.notes = true; } else { pages.push(cur); cur = { r: [], h: 0, intro: false, notes: true }; }
  pages.push(cur);
  pages.forEach(function (p, n) {
    var s = sheet();
    s.querySelector('.pg').textContent = 'Page ' + (n + 1) + ' of ' + pages.length;
    var html = p.intro ? INTRO : '';
    if (p.r.length) html += '<table class="rt">' + THEAD + '<tbody>' + p.r.map(function (j) { return rows[j]; }).join('') + '</tbody></table>';
    if (p.notes) html += NOTES;
    s.querySelector('.pb').innerHTML = html;
  });
  window.__strPages = pages.length;
  function fit() { document.body.style.zoom = Math.min(1.25, Math.max(0.3, (window.innerWidth - 40) / 816)); }
  fit();
  window.addEventListener('resize', fit);
})();
`;

function buildStrPrintDoc(d) {
  const data = JSON.stringify(d).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ' ');
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + directoryText(d.title) + '</title><style>' + STR_PRINT_CSS + '</style></head><body><script>var DATA=' + data + ';' + STR_PRINT_JS + '<\/script></body></html>';
}

// Tell the audit trail that a report was printed or exported (best effort, never blocks the user).
function logStrUse(action, reportId) {
  if (!reportId) return;
  api(`${strBase()}/${encodeURIComponent(reportId)}/use`, { method: 'POST', body: JSON.stringify({ action }) }).catch(() => {});
}

function openStrPreview() {
  const r = str.active;
  if (!r || !r.run_at || str.cleared) return;
  const res = r.result;
  const noHits = res.rows.filter((x) => !x.error && !x.docs_with_hits).length;
  const payload = {
    title: r.name,
    matterCode: state.activeMatterCode || '',
    matterName: state.activeMatterName || '',
    scope: r.published_only ? 'Documents published to Review' : 'All documents in the matter',
    runAt: strDate(r.run_at),
    runBy: r.created_by || '',
    printedAt: new Date().toLocaleString(),
    printedBy: state.user?.display_name || state.user?.name || state.user?.email || '',
    totalDocs: res.total_docs,
    anyHit: res.docs_any_hit,
    anyFam: res.docs_any_hit_family,
    termCount: r.terms.length,
    noHits,
    rows: res.rows.map((x) => ({ term: x.term, hits: x.docs_with_hits, excl: x.exclusive, fam: x.with_family, error: x.error || '' })),
  };
  decorateStrButtons();
  $('str-preview')?.classList.remove('hidden');
  if ($('str-pv-pages')) $('str-pv-pages').textContent = 'Preparing...';
  const body = $('str-pv-body');
  body.innerHTML = '';
  const frame = document.createElement('iframe');
  frame.title = 'Print preview';
  frame.onload = () => {
    const n = frame.contentWindow.__strPages;
    if ($('str-pv-pages')) $('str-pv-pages').textContent = n ? `${n} page${n === 1 ? '' : 's'}` : '';
  };
  frame.srcdoc = buildStrPrintDoc(payload);
  body.appendChild(frame);
  str.previewId = r.report_id;
}

function closeStrPreview() {
  $('str-preview')?.classList.add('hidden');
  if ($('str-pv-body')) $('str-pv-body').innerHTML = '';
}

async function printStrPreview() {
  const frame = $('str-pv-body')?.querySelector('iframe');
  if (!frame?.contentWindow) return;
  const doc = frame.contentDocument;
  // Wait for the logo so it is on the page when the print window opens.
  await Promise.all([...doc.images].map((im) => (im.decode ? im.decode().catch(() => {}) : Promise.resolve())));
  frame.contentWindow.focus();
  frame.contentWindow.print();
  logStrUse('PRINTED', str.previewId);
}

// ----- CSV export --------------------------------------------------------------------
// Cells that start with = + - or @ would run as formulas in a spreadsheet, so they are marked as text.
function strCsvText(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function exportStrCsv() {
  const r = str.active;
  if (!r || !r.run_at || str.cleared) return;
  const lines = [['Search', 'Documents with hits', 'Documents exclusive to search', 'Documents with hits (including family members)'].map(strCsvText).join(',')];
  r.result.rows.forEach((x) => lines.push([strCsvText(x.term), x.docs_with_hits, x.exclusive, x.with_family].join(',')));
  lines.push([strCsvText('All terms combined'), r.result.docs_any_hit, '', r.result.docs_any_hit_family].join(','));
  // The byte order mark lets Excel read accented characters correctly.
  const blob = new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const nice = String(r.name || 'report').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'report';
  a.download = `Matter_${state.activeMatterCode || 'Case'}_${nice}_${(r.run_at || '').slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  logStrUse('EXPORTED', r.report_id);
}

// ----- Report history (the audit trail) ---------------------------------------------
const strHist = { all: true, id: '' };

async function openStrHistory(reportId) {
  strHist.id = reportId || '';
  strHist.all = !reportId;
  decorateStrButtons();
  $('str-history')?.classList.remove('hidden');
  await renderStrHistory();
}

async function renderStrHistory() {
  const body = $('str-hist-body');
  if (!body) return;
  body.innerHTML = '<div class="str-hist-empty">Loading history...</div>';
  const known = str.reports.find((x) => x.report_id === strHist.id);
  if ($('str-hist-scope')) $('str-hist-scope').textContent = strHist.all ? 'All reports on this matter' : (known ? known.name : strHist.id);
  const tog = $('str-hist-toggle');
  if (tog) {
    tog.classList.toggle('hidden', !strHist.id);
    tog.textContent = strHist.all ? 'Only this report' : 'All reports';
  }
  const q = strHist.all ? '' : `?report_id=${encodeURIComponent(strHist.id)}`;
  let list;
  try {
    list = await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/search-term-report-audit${q}`);
  } catch (err) {
    body.innerHTML = `<div class="str-hist-empty">History is shown to matter managers.<br><small>${directoryText(err.message || String(err))}</small></div>`;
    return;
  }
  if (!list.length) {
    body.innerHTML = '<div class="str-hist-empty">Nothing recorded yet.</div>';
    return;
  }
  const tone = { CREATED: ' success', DELETED: ' danger', EDITED: '', RERUN: ' muted', PRINTED: ' muted', EXPORTED: ' muted' };
  const label = { CREATED: 'Created', EDITED: 'Edited', RERUN: 'Re-run', DELETED: 'Deleted', PRINTED: 'Printed', EXPORTED: 'Exported' };
  body.innerHTML = `<table class="str-hist-table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Report</th><th>Details</th></tr></thead><tbody>${list
    .map((a) => `<tr>
      <td class="when">${directoryText(new Date(a.changed_at).toLocaleString())}</td>
      <td>${directoryText(a.changed_by)}</td>
      <td><span class="bp-tag${tone[a.action] || ''}">${directoryText(label[a.action] || a.action)}</span></td>
      <td>${directoryText(a.report_name)}</td>
      <td>${directoryText(a.detail)}${a.terms.length ? `<details><summary>${a.terms.length} term${a.terms.length === 1 ? '' : 's'} searched</summary><pre>${directoryText(a.terms.join('\n'))}</pre></details>` : ''}</td>
    </tr>`)
    .join('')}</tbody></table>`;
}

// ----- Find inside the terms box ------------------------------------------------------
const strFind = { idx: -1 };

function strFindGo(step) {
  const ta = $('str-terms-input');
  const q = ($('str-tfind')?.value || '').toLowerCase();
  const out = $('str-tfind-n');
  if (!ta || !out) return;
  if (!q) { out.textContent = ''; strFind.idx = -1; return; }
  const hay = ta.value.toLowerCase();
  const hits = [];
  for (let i = hay.indexOf(q); i !== -1 && hits.length < 5000; i = hay.indexOf(q, i + q.length)) hits.push(i);
  if (!hits.length) { out.textContent = 'No matches'; strFind.idx = -1; return; }
  strFind.idx = strFind.idx < 0 ? (step < 0 ? hits.length - 1 : 0) : (strFind.idx + step + hits.length) % hits.length;
  const at = hits[strFind.idx];
  ta.setSelectionRange(at, at + q.length);
  const line = ta.value.slice(0, at).split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 19;
  ta.scrollTop = Math.max(0, line * lh - ta.clientHeight / 2 + lh);
  out.textContent = `${strFind.idx + 1} of ${hits.length}`;
}

$('str-tfind')?.addEventListener('input', () => { strFind.idx = -1; strFindGo(1); });
$('str-tfind')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  strFindGo(e.shiftKey ? -1 : 1);
});
$('str-tfind-next')?.addEventListener('click', () => strFindGo(1));
$('str-tfind-prev')?.addEventListener('click', () => strFindGo(-1));
$('str-terms-input')?.addEventListener('input', () => { strFind.idx = -1; });
$('str-pv-print')?.addEventListener('click', printStrPreview);
$('str-pv-pdf')?.addEventListener('click', printStrPreview);
$('str-pv-close')?.addEventListener('click', closeStrPreview);
$('str-hist-close')?.addEventListener('click', () => $('str-history')?.classList.add('hidden'));
$('str-hist-all')?.addEventListener('click', () => openStrHistory(''));
$('str-hist-toggle')?.addEventListener('click', () => { strHist.all = !strHist.all; renderStrHistory(); });

$('open-str-modal')?.addEventListener('click', () => {
  decorateStrButtons();
  $('str-modal')?.classList.remove('hidden');
  loadStrReports();
});
const closeStrModal = () => $('str-modal')?.classList.add('hidden');
$('close-str-modal')?.addEventListener('click', closeStrModal);
$('str-modal')?.addEventListener('mousedown', (e) => { if (e.target === $('str-modal')) closeStrModal(); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('str-modal')?.classList.contains('hidden')) return;
  if (!$('str-preview')?.classList.contains('hidden')) { closeStrPreview(); return; }
  if (!$('str-history')?.classList.contains('hidden')) { $('str-history').classList.add('hidden'); return; }
  closeStrModal();
});
$('str-new')?.addEventListener('click', () => { showStrReport(null); $('str-name')?.focus(); });
$('str-filter')?.addEventListener('input', renderStrList);
$('str-terms-input')?.addEventListener('input', updateStrTermCount);
$('str-edit-toggle')?.addEventListener('click', () => setStrEditor($('str-editor')?.classList.contains('collapsed')));
$('str-scope-seg')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-scope]');
  if (b) setStrScope(b.dataset.scope);
});
$('str-list')?.addEventListener('click', (e) => {
  const card = e.target.closest('[data-str-id]');
  if (card) showStrReport(str.reports.find((r) => r.report_id === card.dataset.strId));
});
$('run-str-btn')?.addEventListener('click', runSearchTermReport);
$('print-str-btn')?.addEventListener('click', openStrPreview);
$('export-str-csv-btn')?.addEventListener('click', exportStrCsv);
$('str-clear')?.addEventListener('click', clearStrReport);
$('str-more')?.addEventListener('click', (e) => {
  if (!str.active) return;
  if (window.__strMenuClose) { window.__strMenuClose(); return; }
  const b = e.currentTarget.getBoundingClientRect();
  openStrMenu(b.right - 220, b.bottom + 4, str.active.report_id);
});
$('str-list')?.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('[data-str-id]');
  if (!card) return;
  e.preventDefault();
  openStrMenu(e.clientX, e.clientY, card.dataset.strId);
});

// ===== SWITCHABLE CODING LAYOUTS =====
function applyCodingLayout(layout) {
  const groups = Array.from(document.querySelectorAll('.wb-right .right-scroll > .coding-group'));
  // groups[0] = layout selector, [1] = hotkeys, [2] = status/resp/priv, [3] = issue tags, [4] = production queue, [5] = save bar
  if (groups.length < 6) return;
  const show = (el, vis) => el && el.classList.toggle('hidden', !vis);
  const statusLbl = $('code-status')?.closest('label');
  const respLbl = $('code-resp')?.closest('label');
  const privLbl = $('code-priv')?.closest('label');
  if (layout === 'first_pass') {
    show(groups[1], true); show(groups[2], true); show(groups[3], false); show(groups[4], false);
    show(statusLbl, true); show(respLbl, true); show(privLbl, false);
  } else if (layout === 'privilege_qc') {
    show(groups[1], false); show(groups[2], true); show(groups[3], false); show(groups[4], false);
    show(statusLbl, true); show(respLbl, false); show(privLbl, true);
  } else if (layout === 'issue_tagging') {
    show(groups[1], false); show(groups[2], false); show(groups[3], true); show(groups[4], false);
  } else if (layout === 'production_qc') {
    show(groups[1], false); show(groups[2], true); show(groups[3], false); show(groups[4], true);
    show(statusLbl, false); show(respLbl, true); show(privLbl, true);
  } else {
    show(groups[1], true); show(groups[2], true); show(groups[3], true); show(groups[4], true);
    show(statusLbl, true); show(respLbl, true); show(privLbl, true);
  }
}
$('coding-layout-select')?.addEventListener('change', (e) => applyCodingLayout(e.target.value));

// ===== FAMILY CONSISTENCY / CODING CONFLICTS CHECK =====
function renderFamilyConsistencyModal() {
  const docs = state.docs || [];
  const families = new Map();
  for (const d of docs) {
    const fid = d.family_id || d.parent_doc_id || d.doc_id;
    if (!families.has(fid)) families.set(fid, []);
    families.get(fid).push(d);
  }
  const conflicts = [];
  families.forEach((members, fid) => {
    if (members.length < 2) return;
    const resps = new Set(members.map((m) => m.responsiveness || 'Pending'));
    const privs = new Set(members.map((m) => m.privilege_tag || 'None'));
    if (resps.size > 1 || privs.size > 1) {
      conflicts.push({
        fid,
        members,
        respConflict: resps.size > 1 ? Array.from(resps).join(' vs ') : null,
        privConflict: privs.size > 1 ? Array.from(privs).join(' vs ') : null,
      });
    }
  });
  const sum = $('family-qc-summary');
  const body = $('family-qc-body');
  if (sum) sum.textContent = `Scanned ${families.size} document families (${docs.length} docs) — ${conflicts.length} coding conflict(s) detected.`;
  if (!body) return;
  if (!conflicts.length) {
    body.innerHTML = `<div class="empty-box" style="margin:12px;">All multi-document families have consistent Responsiveness and Privilege coding. Zero conflicts found.</div>`;
    return;
  }
  body.innerHTML = `
    <table class="data-table compact-table">
      <thead><tr><th>Family ID</th><th>Members</th><th>Responsiveness Conflict</th><th>Privilege Conflict</th><th style="width:110px;">Action</th></tr></thead>
      <tbody>
        ${conflicts
          .map(
            (c) => `<tr>
              <td><code>${c.fid}</code></td>
              <td>${c.members.length} docs (${c.members.map((m) => m.control_number || m.doc_id).slice(0, 3).join(', ')})</td>
              <td>${c.respConflict ? `<span class="badge badge-warn">${c.respConflict}</span>` : '<span class="muted">Consistent</span>'}</td>
              <td>${c.privConflict ? `<span class="badge badge-warn">${c.privConflict}</span>` : '<span class="muted">Consistent</span>'}</td>
              <td><button type="button" class="btn-secondary btn-sm fam-open-btn" data-fam-doc="${c.members[0].doc_id}">Inspect</button></td>
            </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
  body.querySelectorAll('.fam-open-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = (state.docs || []).find((d) => d.doc_id === btn.dataset.famDoc);
      if (target && typeof selectDocument === 'function') selectDocument(target);
      $('family-qc-modal')?.classList.add('hidden');
    });
  });
}
$('open-family-qc-modal')?.addEventListener('click', () => { renderFamilyConsistencyModal(); $('family-qc-modal')?.classList.remove('hidden'); });
$('close-family-qc-modal')?.addEventListener('click', () => $('family-qc-modal')?.classList.add('hidden'));

// ===== INLINE COLUMN FILTERING =====
let _inlineColFiltersEnabled = false;
function renderInlineColumnFilterRow() {
  const thead = $('docs-thead');
  if (!thead) return;
  thead.querySelector('tr.inline-filter-row')?.remove();
  if (!_inlineColFiltersEnabled) {
    document.querySelectorAll('#docs-tbody tr').forEach((tr) => { tr.style.display = ''; });
    return;
  }
  const headerRow = thead.querySelector('tr');
  if (!headerRow) return;
  const cols = Array.from(headerRow.children);
  const ftr = document.createElement('tr');
  ftr.className = 'inline-filter-row';
  ftr.style.background = '#f8fafc';
  cols.forEach((th, idx) => {
    const td = document.createElement('th');
    td.style.padding = '3px 4px';
    if (th.querySelector('input[type="checkbox"]') || !th.textContent.trim()) {
      td.innerHTML = '';
    } else {
      td.innerHTML = `<input type="text" data-col-flt="${idx}" placeholder="Filter..." style="width:100%;min-width:54px;padding:3px 5px;font-size:11px;font-weight:400;border:1px solid #cbd5e1;border-radius:4px;background:#fff;" />`;
    }
    ftr.appendChild(td);
  });
  thead.appendChild(ftr);
  ftr.querySelectorAll('input[data-col-flt]').forEach((inp) => {
    inp.addEventListener('input', applyInlineColumnFilters);
  });
}

function applyInlineColumnFilters() {
  const inputs = Array.from(document.querySelectorAll('#docs-thead input[data-col-flt]'));
  const active = inputs.map((i) => ({ idx: Number(i.dataset.colFlt), val: i.value.trim().toLowerCase() })).filter((x) => x.val);
  let visible = 0;
  document.querySelectorAll('#docs-tbody tr').forEach((tr) => {
    const ok = active.every((f) => (tr.children[f.idx]?.textContent || '').toLowerCase().includes(f.val));
    tr.style.display = ok ? '' : 'none';
    if (ok) visible++;
  });
  const cnt = $('review-hit-count');
  if (cnt && active.length) cnt.textContent = `${visible} / ${(state.docs || []).length} docs`;
}

$('toggle-inline-col-filters')?.addEventListener('click', () => {
  _inlineColFiltersEnabled = !_inlineColFiltersEnabled;
  renderInlineColumnFilterRow();
});

// ===== SEARCH HISTORY (SCOPED PER MATTER) =====
try { localStorage.removeItem('tracer_search_history'); } catch {}
function searchHistoryKey() {
  return `tracer_search_history_${state.activeMatterCode || 'default'}`;
}
function getSearchHistory() {
  try { return JSON.parse(localStorage.getItem(searchHistoryKey()) || '[]'); } catch { return []; }
}
function pushSearchHistory(q) {
  const clean = (q || '').trim();
  if (!clean) return;
  const hist = [clean, ...getSearchHistory().filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 6);
  try { localStorage.setItem(searchHistoryKey(), JSON.stringify(hist)); } catch {}
  renderSearchHistoryChips();
}
function renderSearchHistoryChips() {
  const host = $('search-history-chips');
  if (!host) return;
  const hist = getSearchHistory();
  if (!hist.length) { host.classList.add('hidden'); return; }
  host.classList.remove('hidden');
  host.innerHTML = hist
    .map((q, idx) => `<span style="display:inline-flex;align-items:center;gap:2px;background:#f1f5f9;border:1px solid #cbd5e1;border-radius:4px;padding:1px 4px;font-size:10.5px;">
      <button type="button" class="sh-chip" data-sh-q="${q.replace(/"/g, '&quot;')}" style="background:none;border:none;padding:0 2px;cursor:pointer;font-size:10.5px;color:#334155;max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="Re-run search: ${q.replace(/"/g, '&quot;')}">${q.replace(/</g, '&lt;')}</button>
      <button type="button" class="sh-del" data-sh-del="${idx}" style="background:none;border:none;padding:0 2px;cursor:pointer;font-size:11px;color:#64748b;line-height:1;" title="Remove">&times;</button>
    </span>`)
    .join('') + `<button type="button" id="sh-clear-all" style="background:none;border:none;padding:0 4px;cursor:pointer;font-size:10px;color:#64748b;text-decoration:underline;">Clear</button>`;
  host.querySelectorAll('.sh-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = $('left-search-q');
      if (inp) {
        inp.value = btn.dataset.shQ;
        $('left-search-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
    });
  });
  host.querySelectorAll('.sh-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cur = getSearchHistory();
      cur.splice(Number(btn.dataset.shDel), 1);
      try { localStorage.setItem(searchHistoryKey(), JSON.stringify(cur)); } catch {}
      renderSearchHistoryChips();
    });
  });
  $('sh-clear-all')?.addEventListener('click', () => {
    try { localStorage.removeItem(searchHistoryKey()); } catch {}
    renderSearchHistoryChips();
  });
}
$('left-search-form')?.addEventListener('submit', () => {
  const q = $('left-search-q')?.value;
  if (q && q.trim()) pushSearchHistory(q);
});
renderSearchHistoryChips();

// ===== DOCUMENT-LEVEL AUDIT HISTORY TAB =====
function renderDocAuditHistoryTab() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer || !d) return;
  const events = [
    { ts: d.created_at || d.ingested_at || '—', actor: d.ingested_by || 'Ingestion Pipeline', action: 'Ingested & Indexed', detail: `Batch ${d.batch_id || '—'} · Control # ${d.control_number || d.doc_id} · MD5 ${(d.md5 || '').slice(0, 12)}` },
    { ts: new Date().toISOString(), actor: state.user?.email || 'Current Reviewer', action: 'Document Viewed', detail: `Opened in Review Workbench (DocID ${d.doc_num ?? '—'})` },
  ];
  if (d.review_status && d.review_status !== 'Unreviewed') {
    events.push({
      ts: d.updated_at || d.coded_at || '—',
      actor: d.coded_by || state.user?.email || 'Reviewer',
      action: 'Coding Applied',
      detail: `Status: ${d.review_status} · Responsiveness: ${d.responsiveness || 'Pending'} · Privilege: ${d.privilege_tag || 'None'}`,
    });
  }
  viewer.innerHTML = `
    <div style="padding:14px 16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <strong style="font-size:13px;color:#0f172a;">Document Audit History — ${d.control_number || d.doc_id}</strong>
        <span class="badge badge-open">${events.length} event(s)</span>
      </div>
      <table class="data-table compact-table">
        <thead><tr><th style="width:170px;">Timestamp (UTC)</th><th style="width:190px;">Actor</th><th style="width:150px;">Action</th><th>Audit Details</th></tr></thead>
        <tbody>
          ${events.map((ev) => `<tr><td><code>${String(ev.ts).slice(0, 19).replace('T', ' ')}</code></td><td>${ev.actor}</td><td><span class="badge badge-ok">${ev.action}</span></td><td class="muted">${ev.detail}</td></tr>`).join('')}
        </tbody>
      </table>
    </div>
  `;
}

document.querySelector('.viewer-tab[data-vtab="history"]')?.addEventListener('click', () => {
  state.viewerTab = 'history';
  document.querySelectorAll('.viewer-tab').forEach((b) => b.classList.toggle('active', b.dataset.vtab === 'history'));
  renderDocAuditHistoryTab();
});

// ===== RELATED ITEMS (STYLIZED SIMILARITY & FAMILY CARDS) =====
let _relActiveCategory = 'all';
function computeTokenSimilarity(a, b) {
  const tok = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
  const ta = tok(a);
  const tb = tok(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  ta.forEach((w) => { if (tb.has(w)) inter += 1; });
  return Math.round((inter / Math.max(ta.size, tb.size)) * 100);
}

function renderRelatedItemsModal() {
  const d = state.selectedDoc;
  const sum = $('related-items-summary');
  const body = $('related-items-body');
  if (!body) return;
  if (!d) {
    if (sum) sum.textContent = 'Select a document in the grid first to inspect its Family, Duplicates, and Near-Duplicates.';
    body.innerHTML = `<div class="empty-box" style="margin:12px;">No document currently selected.</div>`;
    return;
  }
  const fid = d.family_id || d.parent_doc_id || d.doc_id;
  const all = state.docs || [];
  const baseText = `${d.subject || ''} ${d.filename || ''} ${d.text_preview || ''}`;

  const exactDups = [];
  const highSim = [];
  const conceptualSim = [];
  const familyDocs = [];

  all.forEach((x) => {
    const xfid = x.family_id || x.parent_doc_id || x.doc_id;
    const sameFam = xfid && xfid === fid;
    const sameMd5 = x.doc_id !== d.doc_id && d.md5 && x.md5 && x.md5 === d.md5;
    if (sameFam) familyDocs.push({ doc: x, score: 100, rel: x.doc_id === d.doc_id ? 'Current Doc' : 'Family Member' });
    if (sameMd5) {
      exactDups.push({ doc: x, score: 100, rel: 'Exact Duplicate (100%)' });
    } else if (x.doc_id !== d.doc_id) {
      const sim = computeTokenSimilarity(baseText, `${x.subject || ''} ${x.filename || ''} ${x.text_preview || ''}`);
      if (sim >= 80) highSim.push({ doc: x, score: sim, rel: `High Similarity (${sim}%)` });
      else if (sim >= 50) conceptualSim.push({ doc: x, score: sim, rel: `Conceptual (${sim}%)` });
    }
  });

  const cards = [
    {
      key: 'exact', title: 'Exact Duplicates', sub: '100% MD5 Hash Match', count: exactDups.length,
      bg: '#fef2f2', bd: '#fecaca', fg: '#991b1b', items: exactDups,
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    },
    {
      key: 'high', title: 'High Similarity', sub: '80% – 99% Near-Duplicate', count: highSim.length,
      bg: '#fffbeb', bd: '#fde68a', fg: '#92400e', items: highSim,
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    },
    {
      key: 'conceptual', title: 'Conceptual Similarity', sub: '50% – 79% Related Topics', count: conceptualSim.length,
      bg: '#eff6ff', bd: '#bfdbfe', fg: '#1e40af', items: conceptualSim,
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>',
    },
    {
      key: 'family', title: 'Family Group', sub: `Family ID: ${fid}`, count: familyDocs.length,
      bg: '#f0fdf4', bd: '#bbf7d0', fg: '#166534', items: familyDocs,
      icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    },
  ];

  if (!cards.some((c) => c.key === _relActiveCategory)) _relActiveCategory = 'family';
  const activeCard = cards.find((c) => c.key === _relActiveCategory) || cards[3];

  if (sum) sum.textContent = `Document ${d.control_number || d.doc_id} · Click a similarity tier below to inspect matching records.`;
  body.innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;padding:12px;background:#f8fafc;border-bottom:1px solid #e2e8f0;">
      ${cards.map((c) => `
        <button type="button" class="rel-cat-card" data-rel-cat="${c.key}" style="text-align:left;cursor:pointer;padding:12px 14px;border-radius:10px;background:${c.bg};border:2px solid ${c.key === _relActiveCategory ? c.fg : c.bd};transition:transform .12s;">
          <div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:${c.fg};">${c.icon}<span>${c.title}</span></div>
          <div style="font-size:24px;font-weight:800;color:${c.fg};margin:4px 0 2px;">${c.count}</div>
          <div style="font-size:11px;color:#475569;">${c.sub}</div>
        </button>
      `).join('')}
    </div>
    <div style="padding:10px;">
      ${activeCard.items.length ? `
        <table class="data-table compact-table">
          <thead><tr><th>Relation</th><th>Control #</th><th>Subject / File</th><th>Custodian</th><th>Status</th><th style="width:80px;">Action</th></tr></thead>
          <tbody>
            ${activeCard.items.map(({ doc: x, rel }) => `
              <tr>
                <td><span class="badge ${rel === 'Current Doc' ? 'badge-ok' : 'badge-open'}">${rel}</span></td>
                <td><code>${x.control_number || x.doc_id}</code></td>
                <td>${(x.subject || x.filename || '—').replace(/</g, '&lt;')}</td>
                <td>${directoryText(x.custodian || '—')}</td>
                <td>${x.review_status || 'Unreviewed'}</td>
                <td><button type="button" class="btn-secondary btn-sm rel-open-btn" data-rel-doc="${x.doc_id}" style="padding:2px 8px;font-size:11px;">Open</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : `<div class="empty-box" style="margin:8px;">No documents found in <strong>${activeCard.title}</strong> (${activeCard.sub}).</div>`}
    </div>
  `;
  body.querySelectorAll('.rel-cat-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      _relActiveCategory = btn.dataset.relCat;
      renderRelatedItemsModal();
    });
  });
  body.querySelectorAll('.rel-open-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openDocument(btn.dataset.relDoc);
      $('related-items-modal')?.classList.add('hidden');
    });
  });
}

// ===== MATTER ADMIN: INDEX & DB SYNC PANEL =====
function renderAdminSyncPanel() {
  const syncedEl = $('admin-sync-synced-count');
  const pendingEl = $('admin-sync-pending-count');
  const lastEl = $('admin-sync-last-ts');
  const histEl = $('admin-sync-history-list');
  if (!syncedEl) return;
  const matterKey = state.activeMatterCode || 'global';
  const totalDocs = (state.allDocs || state.docs || []).length;
  const holdingDocs = (state.batches || [])
    .filter((b) => !b.published_to_review)
    .reduce((sum, b) => sum + Number(b.documents_processed || 0), 0);
  syncedEl.textContent = totalDocs.toLocaleString();
  if (pendingEl) pendingEl.textContent = holdingDocs.toLocaleString();
  const hist = (() => {
    try { return JSON.parse(localStorage.getItem(`tracer_sync_log_${matterKey}`) || '[]'); } catch { return []; }
  })();
  if (lastEl) lastEl.textContent = hist.length ? hist[0].ts : 'Auto-synced on ingest';
  if (histEl) {
    histEl.innerHTML = hist.length
      ? hist.map((h) => `<div style="display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #e2e8f0;"><span><strong>${h.ts}</strong> · ${h.user}</span><span class="badge badge-ok">${h.synced} synced · ${h.duration}</span></div>`).join('')
      : '<div class="muted">No manual sync runs recorded yet for this matter. Click <strong>Sync Now</strong> to reconcile the search index and database.</div>';
  }
}

$('admin-run-sync-btn')?.addEventListener('click', async () => {
  const btn = $('admin-run-sync-btn');
  const msg = $('admin-sync-status-msg');
  if (btn) { btn.disabled = true; btn.textContent = 'Syncing...'; }
  const t0 = performance.now();
  try {
    await refreshAll();
    const dur = `${Math.max(0.1, (performance.now() - t0) / 1000).toFixed(2)}s`;
    const matterKey = state.activeMatterCode || 'global';
    const hist = (() => {
      try { return JSON.parse(localStorage.getItem(`tracer_sync_log_${matterKey}`) || '[]'); } catch { return []; }
    })();
    hist.unshift({
      ts: new Date().toLocaleString(),
      user: state.user?.email || 'admin',
      synced: (state.allDocs || state.docs || []).length.toLocaleString(),
      duration: dur,
    });
    localStorage.setItem(`tracer_sync_log_${matterKey}`, JSON.stringify(hist.slice(0, 25)));
    if (msg) {
      msg.textContent = `Index & DB Sync completed in ${dur}. All ${(state.allDocs || state.docs || []).length.toLocaleString()} documents are synchronized.`;
      msg.className = 'status-banner ok';
      msg.classList.remove('hidden');
    }
  } catch (e) {
    if (msg) {
      msg.textContent = `Sync failed: ${e.message || e}`;
      msg.className = 'status-banner err';
      msg.classList.remove('hidden');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Sync Now'; }
    renderAdminSyncPanel();
  }
});

document.querySelector('.admin-stab[data-asub="sync"]')?.addEventListener('click', () => {
  renderAdminSyncPanel();
});
$('open-related-items-modal')?.addEventListener('click', () => { renderRelatedItemsModal(); $('related-items-modal')?.classList.remove('hidden'); });
$('close-related-items-modal')?.addEventListener('click', () => $('related-items-modal')?.classList.add('hidden'));

// ===== INTERACTIVE REDACTIONS, MARKUP SETS & TRANSPARENCY TOGGLE =====
// Bounding-box redactions ONLY apply on the Image tab (rendered 300 DPI page image) and burn in on Production.
// Native redactions ONLY apply to spreadsheet mimetypes (XLSX/XLS/CSV/TSV/ODS) via cell/row/column masking.
// Audio & video files cannot be redacted or rendered to static TIFF images.
let _redactDrawMode = false;
let _redactViewMode = 'solid'; // 'solid' | 'transparent' | 'hidden'

function setRedactDrawMode(enabled) {
  _redactDrawMode = Boolean(enabled);
  const btn = $('redact-draw-toggle');
  if (btn) {
    btn.textContent = _redactDrawMode ? 'Draw Redaction: ON' : 'Draw Redaction: OFF';
    btn.style.background = _redactDrawMode ? '#dc2626' : '';
    btn.style.color = _redactDrawMode ? '#ffffff' : '';
  }
  const viewer = $('doc-viewer');
  if (viewer) {
    viewer.style.cursor = _redactDrawMode ? 'crosshair' : '';
    viewer.style.userSelect = _redactDrawMode ? 'none' : '';
  }
}

function canUseImageBoxRedactions(d = state.selectedDoc) {
  if (!d || isMediaDoc(d)) return false;
  if (state.viewerTab === 'production') return true;
  return state.viewerTab === 'image' && Boolean(state.selectedDocHasImage && state.selectedDocImageUrl);
}

function syncRedactionToolbarState() {
  const d = state.selectedDoc;
  const redactBtn = $('btn-viewer-redact-bar');
  const bar = $('viewer-redact-toolbar');
  const viewer = $('doc-viewer');

  if (!d || isMediaDoc(d)) {
    if (redactBtn) {
      redactBtn.disabled = true;
      redactBtn.style.opacity = '0.45';
      redactBtn.style.cursor = 'not-allowed';
      redactBtn.textContent = 'Redact';
      redactBtn.title = d
        ? 'Redactions are not supported on video or audio streams; produce natively or withhold with a Slipsheet'
        : 'Select a document first';
    }
    setRedactDrawMode(false);
    bar?.classList.add('hidden');
    viewer?.querySelectorAll('.tracer-redact-box').forEach((el) => el.remove());
    return;
  }

  if (isSpreadsheetDoc(d) && state.viewerTab === 'native') {
    if (redactBtn) {
      redactBtn.disabled = false;
      redactBtn.style.opacity = '';
      redactBtn.style.cursor = '';
      redactBtn.textContent = 'Native Redact';
      redactBtn.title = 'Native Spreadsheet Redaction (Cell / Row / Column masking on Native tab)';
    }
    setRedactDrawMode(false);
    bar?.classList.add('hidden');
    viewer?.querySelectorAll('.tracer-redact-box').forEach((el) => el.remove());
    return;
  }

  if (redactBtn) {
    redactBtn.disabled = false;
    redactBtn.style.opacity = '';
    redactBtn.style.cursor = '';
    redactBtn.textContent = 'Redact';
    redactBtn.title = state.viewerTab === 'image'
      ? 'Toggle Image Bounding-Box Redaction & Markup Set Tools'
      : 'Switch to Image tab to apply bounding-box redactions (Native redaction is restricted to Spreadsheets)';
  }

  if (state.viewerTab !== 'image' || !state.selectedDocHasImage || !state.selectedDocImageUrl) {
    setRedactDrawMode(false);
    bar?.classList.add('hidden');
    if (state.viewerTab !== 'production') {
      viewer?.querySelectorAll('.tracer-redact-box').forEach((el) => el.remove());
    }
  }
}

function redactStorageKey(docId, markupSet) {
  return `tracer_redactions_${docId}_${markupSet}`;
}
function loadDocRedactions(docId, markupSet) {
  try { return JSON.parse(localStorage.getItem(redactStorageKey(docId, markupSet)) || '[]'); } catch { return []; }
}
function saveDocRedactions(docId, markupSet, list) {
  try { localStorage.setItem(redactStorageKey(docId, markupSet), JSON.stringify(list)); } catch {}
  if (typeof renderDocs === 'function') renderDocs();
}

function renderRedactionOverlay() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer) return;
  viewer.querySelectorAll('.tracer-redact-box').forEach((el) => el.remove());
  const set = $('redact-markup-set')?.value || 'Primary';
  const list = d && !isMediaDoc(d) ? loadDocRedactions(d.doc_id, set) : [];
  const pill = $('redact-count-pill');
  if (pill) pill.textContent = `${list.length} redaction${list.length === 1 ? '' : 's'} (${set})`;
  if (!canUseImageBoxRedactions(d) || _redactViewMode === 'hidden') return;

  list.forEach((r, idx) => {
    const box = document.createElement('div');
    box.className = 'tracer-redact-box';
    const isInverse = r.style === 'inverse';
    const isCross = r.style === 'cross-redacted' || r.style === 'cross-priv';
    const isWhite = r.style === 'white' || isCross;
    const label = r.style === 'text-priv' || r.style === 'cross-priv'
      ? 'PRIVILEGED'
      : r.style === 'text-pii'
      ? 'PII REDACTED'
      : r.style === 'cross-redacted'
      ? 'REDACTED'
      : r.style === 'text-conf'
      ? 'CONFIDENTIAL'
      : '';
    if (isInverse) {
      box.style.cssText = `
        position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;
        background:transparent;border:2px solid #2563eb;
        box-shadow:0 0 0 9999px ${_redactViewMode === 'transparent' ? 'rgba(15,23,42,0.45)' : 'rgba(15,23,42,0.98)'};
        z-index:25;user-select:none;
      `;
      box.title = `${set} · Inverse Redaction (keeps only this region visible) · double-click border to remove`;
    } else if (isCross) {
      box.style.cssText = `
        position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;
        background:#ffffff;color:#0f172a;border:2px solid #0f172a;
        opacity:${_redactViewMode === 'transparent' ? '0.55' : '1'};
        display:flex;align-items:center;justify-content:center;
        overflow:hidden;z-index:25;user-select:none;
      `;
      box.title = `${set} · Cross-Box (${label}) · by ${r.author || 'Reviewer'} (double-click to remove)`;
      box.innerHTML = `
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;">
          <line x1="0" y1="0" x2="100" y2="100" stroke="#0f172a" stroke-width="1.5" vector-effect="non-scaling-stroke" />
          <line x1="100" y1="0" x2="0" y2="100" stroke="#0f172a" stroke-width="1.5" vector-effect="non-scaling-stroke" />
        </svg>
        <span style="position:relative;z-index:2;background:#ffffff;padding:1px 6px;font-size:10.5px;font-weight:700;letter-spacing:0.06em;border:1px solid #cbd5e1;border-radius:3px;">${directoryText(label)}</span>
      `;
    } else {
      box.style.cssText = `
        position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;
        background:${isWhite ? '#ffffff' : '#0f172a'};
        color:${isWhite ? '#0f172a' : '#ffffff'};
        border:${isWhite ? '2px solid #0f172a' : '1px solid #000'};
        opacity:${_redactViewMode === 'transparent' ? '0.45' : '1'};
        display:flex;align-items:center;justify-content:center;
        font-size:11px;font-weight:700;letter-spacing:0.06em;z-index:25;user-select:none;
      `;
      box.title = `${set} · ${label || r.style} · by ${r.author || 'Reviewer'} (double-click to remove)`;
      box.textContent = label;
    }
    box.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const cur = loadDocRedactions(d.doc_id, set);
      cur.splice(idx, 1);
      saveDocRedactions(d.doc_id, set, cur);
      renderRedactionOverlay();
    });
    viewer.appendChild(box);
  });
}

$('btn-viewer-redact-bar')?.addEventListener('click', () => {
  const d = state.selectedDoc;
  const banner = $('preview-action-banner');
  if (!d) return;
  if (isMediaDoc(d)) {
    if (banner) {
      banner.classList.remove('hidden', 'err');
      banner.textContent = 'Redactions are not supported on video or audio streams. Produce natively or withhold with a Production Slipsheet.';
    }
    return;
  }
  if (isSpreadsheetDoc(d) && state.viewerTab === 'native') {
    if (banner) {
      banner.classList.remove('hidden', 'err');
      banner.textContent = 'Native Spreadsheet Redaction active — select cells in the worksheet below and use Redact Cell, Redact Row, Redact Column, or Auto-Redact PII.';
    }
    const xlBtn = document.getElementById('xl-redact-cell-btn');
    if (xlBtn) {
      xlBtn.focus();
      xlBtn.style.boxShadow = '0 0 0 3px rgba(220, 38, 38, 0.35)';
      setTimeout(() => { xlBtn.style.boxShadow = ''; }, 1400);
    }
    return;
  }
  if (state.viewerTab !== 'image') {
    state.viewerTab = 'image';
    document.querySelectorAll('.viewer-tab').forEach((b) => b.classList.toggle('active', b.dataset.vtab === 'image'));
    renderDocumentPreview();
    if (!state.selectedDocHasImage || !state.selectedDocImageUrl) {
      if (banner) {
        banner.classList.remove('hidden', 'err');
        banner.textContent = 'Only spreadsheets support Native redaction. Render a 300 DPI TIFF page image below to apply bounding-box redactions on the Image tab.';
      }
      return;
    }
    $('viewer-redact-toolbar')?.classList.remove('hidden');
    renderRedactionOverlay();
    return;
  }
  if (!state.selectedDocHasImage || !state.selectedDocImageUrl) {
    if (banner) {
      banner.classList.remove('hidden', 'err');
      banner.textContent = 'Render a 300 DPI TIFF page image below before applying bounding-box redactions.';
    }
    return;
  }
  const bar = $('viewer-redact-toolbar');
  if (!bar) return;
  const hidden = bar.classList.toggle('hidden');
  if (hidden) setRedactDrawMode(false);
  else renderRedactionOverlay();
});
$('redact-markup-set')?.addEventListener('change', renderRedactionOverlay);
$('redact-draw-toggle')?.addEventListener('click', () => {
  if (!canUseImageBoxRedactions() || state.viewerTab !== 'image') {
    setRedactDrawMode(false);
    return;
  }
  setRedactDrawMode(!_redactDrawMode);
});
$('redact-opacity-toggle')?.addEventListener('click', () => {
  _redactViewMode = _redactViewMode === 'solid' ? 'transparent' : _redactViewMode === 'transparent' ? 'hidden' : 'solid';
  const btn = $('redact-opacity-toggle');
  if (btn) btn.textContent = _redactViewMode === 'solid' ? 'View: Solid' : _redactViewMode === 'transparent' ? 'View: QC 45%' : 'View: Hidden';
  renderRedactionOverlay();
});
$('redact-clear-doc')?.addEventListener('click', () => {
  if (!state.selectedDoc) return;
  const set = $('redact-markup-set')?.value || 'Primary';
  saveDocRedactions(state.selectedDoc.doc_id, set, []);
  renderRedactionOverlay();
});

let _redactDrag = null;
$('doc-viewer')?.addEventListener('mousedown', (e) => {
  if (!_redactDrawMode || !state.selectedDoc || state.viewerTab !== 'image' || !canUseImageBoxRedactions()) return;
  e.preventDefault();
  window.getSelection?.()?.removeAllRanges?.();
  const viewer = $('doc-viewer');
  const rect = viewer.getBoundingClientRect();
  const x = e.clientX - rect.left + viewer.scrollLeft;
  const y = e.clientY - rect.top + viewer.scrollTop;
  const preview = document.createElement('div');
  preview.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:0;height:0;background:rgba(15,23,42,0.55);border:1px dashed #ef4444;z-index:30;pointer-events:none;`;
  viewer.appendChild(preview);
  _redactDrag = { startX: x, startY: y, preview };
});
document.addEventListener('mousemove', (e) => {
  if (!_redactDrag) return;
  const viewer = $('doc-viewer');
  const rect = viewer.getBoundingClientRect();
  const cx = e.clientX - rect.left + viewer.scrollLeft;
  const cy = e.clientY - rect.top + viewer.scrollTop;
  const x = Math.min(_redactDrag.startX, cx);
  const y = Math.min(_redactDrag.startY, cy);
  const w = Math.abs(cx - _redactDrag.startX);
  const h = Math.abs(cy - _redactDrag.startY);
  _redactDrag.preview.style.left = `${x}px`;
  _redactDrag.preview.style.top = `${y}px`;
  _redactDrag.preview.style.width = `${w}px`;
  _redactDrag.preview.style.height = `${h}px`;
});
document.addEventListener('mouseup', () => {
  if (!_redactDrag) return;
  const { preview } = _redactDrag;
  const x = parseFloat(preview.style.left) || 0;
  const y = parseFloat(preview.style.top) || 0;
  const w = parseFloat(preview.style.width) || 0;
  const h = parseFloat(preview.style.height) || 0;
  preview.remove();
  _redactDrag = null;
  if (w >= 12 && h >= 10 && state.selectedDoc) {
    const set = $('redact-markup-set')?.value || 'Primary';
    const style = $('redact-style-select')?.value || 'black';
    const cur = loadDocRedactions(state.selectedDoc.doc_id, set);
    cur.push({ x, y, w, h, style, author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() });
    saveDocRedactions(state.selectedDoc.doc_id, set, cur);
    renderRedactionOverlay();
  }
});

// ===== SAVED VIEW PAGINATION & PAGE-SIZE SELECTOR =====
let _gridPage = 1;
function applyGridPagination() {
  const tbody = $('docs-tbody');
  if (!tbody) return;
  const rows = Array.from(tbody.querySelectorAll('tr'));
  const size = Number($('grid-page-size')?.value) || 50;
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  if (_gridPage > totalPages) _gridPage = totalPages;
  if (_gridPage < 1) _gridPage = 1;
  const start = (_gridPage - 1) * size;
  const end = start + size;
  rows.forEach((tr, idx) => {
    tr.style.display = idx >= start && idx < end ? '' : 'none';
  });
  const info = $('grid-page-info');
  if (info) info.textContent = total ? `Showing ${start + 1}–${Math.min(end, total)} of ${total}` : '0 docs';
  const num = $('grid-page-num');
  if (num) num.textContent = `${_gridPage} / ${totalPages}`;
  if ($('grid-page-prev')) $('grid-page-prev').disabled = _gridPage <= 1;
  if ($('grid-page-next')) $('grid-page-next').disabled = _gridPage >= totalPages;
}

$('grid-page-size')?.addEventListener('change', () => { _gridPage = 1; applyGridPagination(); });
$('grid-page-prev')?.addEventListener('click', () => { _gridPage--; applyGridPagination(); });
$('grid-page-next')?.addEventListener('click', () => { _gridPage++; applyGridPagination(); });

const _docsTbodyEl = $('docs-tbody');
if (_docsTbodyEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    if (!_inlineColFiltersEnabled) applyGridPagination();
  }).observe(_docsTbodyEl, { childList: true });
}

// ===== ACTIVE SEARCH TERM HIT HIGHLIGHTING IN DOCUMENT VIEWER =====
function applyActiveSearchQueryHighlight() {
  const viewer = $('doc-viewer');
  const q = ($('left-search-q')?.value || '').trim();
  if (!viewer || !q) return;
  const terms = q
    .replace(/\b(AND|OR|NOT)\b/gi, ' ')
    .replace(/["()*~]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (!terms.length) return;
  _hlObserverPaused = true;
  try {
    viewer.querySelectorAll('mark.tracer-sq-hit').forEach((m) => m.replaceWith(document.createTextNode(m.textContent || '')));
    viewer.normalize();
    const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('script,style,button,input,select,textarea,.empty-box,.xl-toolbar,.tracer-pdf-bar,.tracer-pdf-msg,mark')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    for (const tn of nodes) {
      const val = tn.nodeValue;
      if (!re.test(val)) continue;
      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = re.exec(val)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.className = 'tracer-sq-hit';
        mk.style.backgroundColor = '#a7f3d0';
        mk.style.color = '#065f46';
        mk.style.padding = '0 2px';
        mk.style.borderRadius = '3px';
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
      }
      if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
      tn.replaceWith(frag);
    }
  } finally {
    setTimeout(() => { _hlObserverPaused = false; }, 30);
  }
}


// ===== PIVOT / INLINE GRID DASHBOARDS (CROSS-FILTERING) =====
let _pivotFilter = null;
function renderPivotDashboard() {
  const host = $('grid-pivot-dashboard');
  if (!host || host.classList.contains('hidden')) return;
  const docs = state.docs || [];
  const widgets = [
    { key: 'custodian', title: 'By Custodian', color: '#2563eb' },
    { key: 'review_status', title: 'By Review Status', color: '#059669' },
    { key: 'magic_type', title: 'By File Type', color: '#7c3aed' },
  ];
  host.innerHTML = widgets
    .map((w) => {
      const map = new Map();
      for (const d of docs) {
        const v = String(d[w.key] || '—').trim() || '—';
        map.set(v, (map.get(v) || 0) + 1);
      }
      const top = Array.from(map.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5);
      const max = Math.max(1, top[0]?.[1] || 1);
      return `<div style="background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong style="font-size:11.5px;color:#0f172a;">${w.title}</strong>
          ${_pivotFilter && _pivotFilter.key === w.key ? `<button type="button" class="btn-secondary btn-sm pivot-clear-btn" style="padding:1px 6px;font-size:10px;">Clear</button>` : ''}
        </div>
        <div style="display:flex;flex-direction:column;gap:4px;">
          ${top
            .map(([lbl, cnt]) => {
              const isAct = _pivotFilter && _pivotFilter.key === w.key && _pivotFilter.val === lbl;
              return `<div class="pivot-bar-row" data-pkey="${w.key}" data-pval="${lbl.replace(/"/g, '&quot;')}" style="cursor:pointer;padding:2px 4px;border-radius:4px;background:${isAct ? '#eff6ff' : 'transparent'};">
                <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px;">
                  <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:140px;" title="${lbl.replace(/"/g, '&quot;')}">${lbl.replace(/</g, '&lt;')}</span>
                  <strong style="font-size:11px;">${cnt}</strong>
                </div>
                <div style="height:5px;background:#f1f5f9;border-radius:3px;overflow:hidden;">
                  <div style="height:100%;width:${Math.round((cnt / max) * 100)}%;background:${w.color};border-radius:3px;"></div>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </div>`;
    })
    .join('');

  host.querySelectorAll('.pivot-bar-row').forEach((row) => {
    row.addEventListener('click', () => {
      const k = row.dataset.pkey;
      const v = row.dataset.pval;
      _pivotFilter = _pivotFilter && _pivotFilter.key === k && _pivotFilter.val === v ? null : { key: k, val: v };
      applyPivotCrossFilter();
      renderPivotDashboard();
    });
  });
  host.querySelectorAll('.pivot-clear-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      _pivotFilter = null;
      applyPivotCrossFilter();
      renderPivotDashboard();
    });
  });
}

function applyPivotCrossFilter() {
  const docs = state.docs || [];
  const rows = Array.from(document.querySelectorAll('#docs-tbody tr'));
  if (!_pivotFilter) {
    applyGridPagination();
    return;
  }
  let shown = 0;
  rows.forEach((tr, idx) => {
    const d = docs[idx];
    const match = d && String(d[_pivotFilter.key] || '—').trim() === _pivotFilter.val;
    tr.style.display = match ? '' : 'none';
    if (match) shown++;
  });
  const cnt = $('review-hit-count');
  if (cnt) cnt.textContent = `${shown} / ${docs.length} docs (Pivot)`;
}

$('toggle-pivot-dashboard')?.addEventListener('click', () => {
  const host = $('grid-pivot-dashboard');
  if (!host) return;
  const hidden = host.classList.toggle('hidden');
  if (!hidden) renderPivotDashboard();
  else {
    _pivotFilter = null;
    applyGridPagination();
  }
});

// ===== PRODUCTION SET, BATES STAMPING & CONCORDANCE .DAT / OPTICON .OPT EXPORT =====
function getNativeSlipsheetExtensions() {
  const exts = new Set();
  document.querySelectorAll('.ps-ns-type:checked').forEach((cb) => {
    String(cb.value || '')
      .split(',')
      .map((x) => x.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean)
      .forEach((x) => exts.add(x));
  });
  String($('ps-ns-custom-exts')?.value || '')
    .split(',')
    .map((x) => x.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean)
    .forEach((x) => exts.add(x));
  return exts;
}

function buildProductionPreviewRows() {
  const { docs } = getTargetDocsForBulk();
  const prefix = ($('ps-prefix')?.value || 'SPX').trim().toUpperCase();
  let seq = Math.max(1, Number($('ps-start')?.value) || 1);
  const stamp = $('ps-stamp')?.value || '';
  const slipPriv = Boolean($('ps-slipsheet-priv')?.checked);
  const nativeSlipExts = getNativeSlipsheetExtensions();
  return docs.map((d) => {
    const bates = `${prefix}${String(seq++).padStart(6, '0')}`;
    const isPriv = Boolean(d.privilege_tag && d.privilege_tag !== 'None');
    const ext = String(d.file_ext || (d.filename || '').split('.').pop() || '').toLowerCase();
    const isNativeSlip = !isPriv && nativeSlipExts.has(ext);
    const action = isPriv && slipPriv
      ? 'SLIPSHEET (WITHHELD)'
      : isNativeSlip
        ? 'NATIVE + SLIPSHEET'
        : 'PRODUCE NATIVE + IMAGE';
    return { d, bates, isPriv, isNativeSlip, action, stamp };
  });
}

// Production Export Field & Header Mapping Configuration
const PS_FIELD_DEFS = [
  { key: 'begbates', header: 'BEGBATES', sensitive: false, presets: ['bare', 'standard', 'full'] },
  { key: 'endbates', header: 'ENDBATES', sensitive: false, presets: ['bare', 'standard', 'full'] },
  { key: 'control_no', header: 'CONTROL_NO', sensitive: false, presets: ['standard', 'full'] },
  { key: 'custodian', header: 'CUSTODIAN', sensitive: false, presets: ['bare', 'standard', 'full'] },
  { key: 'date_created', header: 'DATE_CREATED', sensitive: false, presets: ['bare', 'standard', 'full'] },
  { key: 'redacted', header: 'REDACTED', sensitive: false, presets: ['bare', 'standard', 'full'] },
  { key: 'subject', header: 'SUBJECT', sensitive: true, presets: ['standard', 'full'] },
  { key: 'filename', header: 'FILENAME', sensitive: true, presets: ['standard', 'full'] },
  { key: 'md5', header: 'MD5HASH', sensitive: true, presets: ['full'] },
  { key: 'confidentiality', header: 'CONFIDENTIALITY', sensitive: false, presets: ['standard', 'full'] },
  { key: 'output_mode', header: 'OUTPUT_MODE', sensitive: false, presets: ['full'] },
  { key: 'native_link', header: 'NATIVE_LINK', sensitive: true, presets: ['standard', 'full'] },
];

let _psFieldState = PS_FIELD_DEFS.map((f) => ({
  ...f,
  enabled: f.presets.includes('standard'),
  customHeader: f.header,
}));

function applyProdFieldPreset(preset) {
  _psFieldState.forEach((f) => {
    f.enabled = f.presets.includes(preset);
  });
  renderProdHeaderMappingGrid();
  renderProductionSetModal();
}

function renderProdHeaderMappingGrid() {
  const grid = $('ps-header-mapping-grid');
  if (!grid) return;
  grid.innerHTML = _psFieldState.map((f, idx) => `
    <div style="display:flex;align-items:center;gap:4px;background:#ffffff;border:1px solid #e2e8f0;border-radius:6px;padding:3px 6px;">
      <input type="checkbox" class="ps-field-chk" data-idx="${idx}" ${f.enabled ? 'checked' : ''} style="width:auto;margin:0;cursor:pointer;" />
      <input type="text" class="ps-field-hdr" data-idx="${idx}" value="${f.customHeader.replace(/"/g, '&quot;')}" style="flex:1;min-width:0;padding:2px 4px;font-size:11px;font-family:ui-monospace,Consolas,monospace;border:1px solid #e2e8f0;border-radius:4px;" title="Output column header name for ${f.header}" />
    </div>
  `).join('');
  grid.querySelectorAll('.ps-field-chk').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const i = Number(e.target.dataset.idx);
      if (_psFieldState[i]) _psFieldState[i].enabled = e.target.checked;
      renderProductionSetModal();
    });
  });
  grid.querySelectorAll('.ps-field-hdr').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const i = Number(e.target.dataset.idx);
      if (_psFieldState[i]) _psFieldState[i].customHeader = e.target.value.trim() || _psFieldState[i].header;
    });
  });
}

function isDocRedacted(d) {
  if (!d || isMediaDoc(d)) return false;
  try {
    const sets = ['Primary', 'Secondary', 'Confidentiality', 'AEO'];
    if (typeof loadDocRedactions === 'function' && sets.some((s) => loadDocRedactions(d.doc_id, s).length > 0)) {
      return true;
    }
    if (typeof getExcelRedactions === 'function' && Object.keys(getExcelRedactions(d.doc_id) || {}).length > 0) {
      return true;
    }
  } catch {}
  return Boolean(
    d.has_redactions
    || d.redacted
    || /redact/i.test(String(d.issue_tags || ''))
    || (Array.isArray(d.tags) && d.tags.some((t) => /redact/i.test(String(t))))
  );
}

function getProdRowFieldValue(r, key, withholdRedacted) {
  const redacted = isDocRedacted(r.d);
  const def = PS_FIELD_DEFS.find((f) => f.key === key);
  if (withholdRedacted && redacted && def?.sensitive) return '';
  const nativePath = (r.isPriv && $('ps-slipsheet-priv')?.checked) || (withholdRedacted && redacted)
    ? ''
    : `NATIVES\\${r.bates}_${r.d.filename || r.d.file_name || 'doc'}`;
  switch (key) {
    case 'begbates': return r.bates;
    case 'endbates': return r.bates;
    case 'control_no': return r.d.control_number || r.d.doc_id || '';
    case 'custodian': return r.d.custodian || '';
    case 'date_created': return r.d.sent_date || r.d.ingested_at || '';
    case 'redacted': return redacted ? 'Yes' : 'No';
    case 'subject': return r.d.subject || '';
    case 'filename': return r.d.filename || r.d.file_name || '';
    case 'md5': return r.d.md5 || '';
    case 'confidentiality': return r.stamp || '';
    case 'output_mode': return redacted && withholdRedacted ? 'Redacted (Metadata Withheld)' : r.action;
    case 'native_link': return nativePath;
    default: return '';
  }
}

function renderProductionSetModal() {
  const rows = buildProductionPreviewRows();
  const privCount = rows.filter((r) => r.isPriv).length;
  const redactCount = rows.filter((r) => isDocRedacted(r.d)).length;
  const withholdRedacted = Boolean($('ps-withhold-redacted-meta')?.checked);
  const activeFields = _psFieldState.filter((f) => f.enabled);
  const banner = $('ps-conflict-banner');
  if (banner) {
    const parts = [];
    if (privCount > 0) {
      parts.push(`Privilege Check: ${privCount} privileged doc(s) — ${$('ps-slipsheet-priv')?.checked ? 'replaced with Slipsheets' : 'WARNING: Slipsheets disabled!'}`);
    } else {
      parts.push('Privilege Check Passed (0 privileged)');
    }
    if (redactCount > 0) {
      parts.push(`Redactions: ${redactCount} redacted doc(s) — ${withholdRedacted ? 'sensitive metadata withheld' : 'full metadata included'}`);
    }
    banner.textContent = parts.join(' | ');
    banner.classList.remove('hidden');
  }
  const rangeEl = $('ps-range-label');
  if (rangeEl) {
    rangeEl.textContent = rows.length
      ? `Bates Range: ${rows[0].bates} – ${rows[rows.length - 1].bates} (${rows.length} docs, ${activeFields.length} columns)`
      : 'No documents in production set.';
  }
  const wrap = $('ps-preview-wrap');
  if (!wrap) return;
  wrap.innerHTML = `
    <table class="data-table compact-table">
      <thead><tr><th>BegBates</th><th>Control #</th><th>Custodian</th><th>Subject / File</th><th>Redacted</th><th>Output Mode</th></tr></thead>
      <tbody>
        ${rows.slice(0, 60).map((r) => {
          const red = isDocRedacted(r.d);
          const subj = red && withholdRedacted ? '<span class="muted">[Metadata Withheld]</span>' : (r.d.subject || r.d.filename || r.d.file_name || '—').replace(/</g, '&lt;');
          const modeLabel = red && withholdRedacted ? 'Redacted (Meta Withheld)' : r.action;
          return `<tr>
            <td><strong><code>${r.bates}</code></strong></td>
            <td><code>${r.d.control_number || r.d.doc_id}</code></td>
            <td>${directoryText(r.d.custodian || '—')}</td>
            <td>${subj}</td>
            <td>${red ? '<span class="badge badge-warn">Yes</span>' : '<span class="muted">No</span>'}</td>
            <td><span class="badge ${r.isPriv || red ? 'badge-warn' : 'badge-ok'}">${modeLabel}</span></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  `;
}

['ps-prefix', 'ps-start', 'ps-stamp', 'ps-slipsheet-priv', 'ps-withhold-redacted-meta'].forEach((id) => {
  $(id)?.addEventListener(id === 'ps-prefix' || id === 'ps-start' ? 'input' : 'change', renderProductionSetModal);
});
$('ps-field-preset')?.addEventListener('change', (e) => applyProdFieldPreset(e.target.value));
let _psImagesGenerated = false;
function syncProdWorkflowButtons() {
  const qcBtn = $('ps-open-image-qc-btn');
  const csvBtn = $('ps-export-csv-btn');
  const optBtn = $('ps-export-opt-btn');
  const datBtn = $('ps-export-dat-btn');
  const genBtn = $('ps-generate-images-btn');
  if (qcBtn) qcBtn.disabled = !_psImagesGenerated;
  if (csvBtn) csvBtn.disabled = !_psImagesGenerated;
  if (optBtn) optBtn.disabled = !_psImagesGenerated;
  if (datBtn) datBtn.disabled = !_psImagesGenerated;
  if (genBtn) genBtn.textContent = _psImagesGenerated ? '1. Images Ready (Re-Generate)' : '1. Generate Images & Slipsheets';
}
$('ps-generate-images-btn')?.addEventListener('click', () => {
  const btn = $('ps-generate-images-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Generating 300 DPI Images & Slipsheets...'; }
  setTimeout(() => {
    _psImagesGenerated = true;
    if (btn) btn.disabled = false;
    syncProdWorkflowButtons();
    tracerInAppAlert('Step 1 complete: Production images & native slipsheets generated. You can now run Step 2 (Image QC Check) before Bates stamping.');
  }, 450);
});
$('open-prod-set-modal')?.addEventListener('click', () => { _psImagesGenerated = false; syncProdWorkflowButtons(); renderProdHeaderMappingGrid(); renderProductionSetModal(); renderNativeSlipsheetPreview(); $('prod-set-modal')?.classList.remove('hidden'); });
$('ps-open-field-mapping-btn')?.addEventListener('click', () => { renderProdHeaderMappingGrid(); $('prod-field-mapping-modal')?.classList.remove('hidden'); });
$('close-prod-field-mapping-modal')?.addEventListener('click', () => $('prod-field-mapping-modal')?.classList.add('hidden'));
$('ps-done-field-mapping-btn')?.addEventListener('click', () => { renderProductionSetModal(); $('prod-field-mapping-modal')?.classList.add('hidden'); });

function renderNativeSlipsheetPreview() {
  const prev = $('ps-ns-live-preview');
  if (!prev) return;
  const heading = ($('ps-ns-heading')?.value || 'DOCUMENT PRODUCED IN NATIVE FORMAT').replace(/</g, '&lt;');
  const align = $('ps-ns-align')?.value || 'center';
  const fontSize = $('ps-ns-fontsize')?.value || '14';
  const border = $('ps-ns-border')?.value || '2px solid #0f172a';
  const prefix = ($('ps-prefix')?.value || 'SPX').trim().toUpperCase();
  const stamp = $('ps-stamp')?.value || 'CONFIDENTIAL';
  const rawBody = $('ps-ns-body')?.value || '';
  const renderedBody = rawBody
    .replace(/\{BATES\}/g, `${prefix}000001`)
    .replace(/\{FILENAME\}/g, 'Q3_Financial_Model.xlsx')
    .replace(/\{CUSTODIAN\}/g, 'Finance Team')
    .replace(/\{CONTROL_NO\}/g, 'CUST01_00000001')
    .replace(/\{CONFIDENTIALITY\}/g, stamp || 'NONE')
    .replace(/</g, '&lt;');
  prev.style.textAlign = align;
  prev.style.border = border;
  prev.innerHTML = `
    <div style="font-size:10px;letter-spacing:0.1em;color:#64748b;font-weight:700;">NATIVE PRODUCTION PLACEHOLDER</div>
    <div style="margin:auto 0;padding:12px 0;">
      <div style="font-size:${Number(fontSize) + 2}px;font-weight:800;color:#0f172a;letter-spacing:0.03em;margin-bottom:10px;">${heading}</div>
      <div style="white-space:pre-wrap;font-size:${fontSize}px;line-height:1.55;color:#1e293b;">${renderedBody}</div>
    </div>
    <div style="display:flex;justify-content:space-between;border-top:1px solid #cbd5e1;padding-top:8px;font-family:ui-monospace,monospace;font-size:10.5px;color:#0f172a;">
      <span>${stamp}</span>
      <strong>${prefix}000001</strong>
    </div>
  `;
}
['ps-ns-heading', 'ps-ns-align', 'ps-ns-fontsize', 'ps-ns-border', 'ps-ns-body', 'ps-ns-custom-exts', 'ps-stamp', 'ps-prefix'].forEach((id) => {
  $(id)?.addEventListener(id.includes('align') || id.includes('font') || id.includes('border') ? 'change' : 'input', () => {
    renderNativeSlipsheetPreview();
    renderProductionSetModal();
  });
});
document.querySelectorAll('.ps-ns-type').forEach((cb) => {
  cb.addEventListener('change', renderProductionSetModal);
});
$('close-prod-set-modal')?.addEventListener('click', () => $('prod-set-modal')?.classList.add('hidden'));

function finalizeLocalProductionSet(prodName, rows) {
  if (!rows.length) return;
  const prefix = ($('ps-prefix')?.value || 'SPX').trim().toUpperCase();
  const stamp = $('ps-stamp')?.value || 'CONFIDENTIAL';
  const bates_by_doc = {};
  rows.forEach((r) => {
    bates_by_doc[r.d.doc_id] = r.bates;
    [r.d, (state.docs || []).find((x) => x.doc_id === r.d.doc_id), (state.allDocs || []).find((x) => x.doc_id === r.d.doc_id)].forEach((doc) => {
      if (!doc) return;
      doc.beg_bates = r.bates;
      doc.end_bates = r.bates;
      doc.bates_number = r.bates;
      doc.production_set = prodName;
      doc.confidentiality = stamp;
    });
  });
  try {
    const sets = JSON.parse(localStorage.getItem('tracer_prod_sets') || '[]').filter((s) => s.name !== prodName);
    sets.unshift({
      name: prodName,
      matter_code: state.activeMatterCode,
      prefix,
      stamp,
      count: rows.length,
      doc_ids: rows.map((r) => r.d.doc_id),
      bates_by_doc,
      created_at: new Date().toISOString(),
    });
    localStorage.setItem('tracer_prod_sets', JSON.stringify(sets.slice(0, 50)));
  } catch {}
  renderDocs();
}

$('ps-export-dat-btn')?.addEventListener('click', () => {
  const rows = buildProductionPreviewRows();
  if (!rows.length) return;
  const activeFields = _psFieldState.filter((f) => f.enabled);
  if (!activeFields.length) return;
  const withholdRedacted = Boolean($('ps-withhold-redacted-meta')?.checked);
  const prodName = ($('ps-name')?.value || 'PROD-001').trim();
  finalizeLocalProductionSet(prodName, rows);
  const Q = '\u00FE'; // Concordance thorn quote
  const D = '\u0014'; // Concordance DC4 delimiter
  const rowLine = (vals) => vals.map((v) => `${Q}${String(v ?? '').replace(/[\r\n]+/g, ' ')}${Q}`).join(D);
  const lines = [rowLine(activeFields.map((f) => f.customHeader || f.header))];
  rows.forEach((r) => {
    lines.push(rowLine(activeFields.map((f) => getProdRowFieldValue(r, f.key, withholdRedacted))));
  });
  const blob = new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${prodName}_Concordance.dat`;
  a.click();
});

$('ps-export-csv-btn')?.addEventListener('click', () => {
  const rows = buildProductionPreviewRows();
  if (!rows.length) return;
  const activeFields = _psFieldState.filter((f) => f.enabled);
  if (!activeFields.length) return;
  const withholdRedacted = Boolean($('ps-withhold-redacted-meta')?.checked);
  const prodName = ($('ps-name')?.value || 'PROD-001').trim();
  finalizeLocalProductionSet(prodName, rows);
  const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"`;
  const lines = [activeFields.map((f) => csvEsc(f.customHeader || f.header)).join(',')];
  rows.forEach((r) => {
    lines.push(activeFields.map((f) => csvEsc(getProdRowFieldValue(r, f.key, withholdRedacted))).join(','));
  });
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${prodName}_LoadFile.csv`;
  a.click();
});

$('ps-export-opt-btn')?.addEventListener('click', () => {
  const rows = buildProductionPreviewRows();
  if (!rows.length) return;
  const prodName = ($('ps-name')?.value || 'PROD-001').trim();
  finalizeLocalProductionSet(prodName, rows);
  const lines = rows.map((r) => {
    const dir = r.isPriv || r.isNativeSlip ? 'SLIPSHEETS' : 'IMAGES';
    return `${r.bates},${prodName},${dir}\\001\\${r.bates}.tif,Y,,,1`;
  });
  const blob = new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${prodName}_Opticon.opt`;
  a.click();
});

// ===== STRUCTURED ANALYTICS: EMAIL THREADING (INCLUSIVE) & NEAR-DUPLICATES =====
let _analyticsTab = 'threads';
function renderAnalyticsModal() {
  const docs = state.docs || [];
  const body = $('analytics-body');
  const sum = $('analytics-summary');
  if (!body) return;

  $('an-tab-threads')?.classList.toggle('btn-discovery', _analyticsTab === 'threads');
  $('an-tab-threads')?.classList.toggle('btn-secondary', _analyticsTab !== 'threads');
  $('an-tab-neardups')?.classList.toggle('btn-discovery', _analyticsTab === 'neardups');
  $('an-tab-neardups')?.classList.toggle('btn-secondary', _analyticsTab !== 'neardups');
  $('an-tab-entities')?.classList.toggle('btn-discovery', _analyticsTab === 'entities');
  $('an-tab-entities')?.classList.toggle('btn-secondary', _analyticsTab !== 'entities');
  $('an-tab-tar')?.classList.toggle('btn-discovery', _analyticsTab === 'tar');
  $('an-tab-tar')?.classList.toggle('btn-secondary', _analyticsTab !== 'tar');

  if (_analyticsTab === 'tar') {
    const tokenize = (d) => `${d.subject || ''} ${d.filename || d.file_name || ''} ${d.extracted_text || d.text_preview || ''}`
      .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3);
    const posDocs = docs.filter((d) => ['Responsive', 'Hot Doc'].includes(d.responsiveness));
    const negDocs = docs.filter((d) => d.responsiveness === 'Non-Responsive');
    const unrev = docs.filter((d) => !['Responsive', 'Hot Doc', 'Non-Responsive'].includes(d.responsiveness));
    const posFreq = new Map();
    const negFreq = new Map();
    posDocs.forEach((d) => tokenize(d).forEach((w) => posFreq.set(w, (posFreq.get(w) || 0) + 1)));
    negDocs.forEach((d) => tokenize(d).forEach((w) => negFreq.set(w, (negFreq.get(w) || 0) + 1)));

    const ranked = unrev.map((d) => {
      const toks = tokenize(d);
      if (!posDocs.length && !negDocs.length) {
        return { d, score: Math.min(85, 35 + Math.min(50, Math.round(toks.length / 4))) };
      }
      let scoreSum = 0;
      toks.forEach((w) => {
        const p = (posFreq.get(w) || 0) + 1;
        const n = (negFreq.get(w) || 0) + 1;
        scoreSum += Math.log(p / n);
      });
      const prob = 1 / (1 + Math.exp(-scoreSum / Math.max(1, Math.sqrt(toks.length))));
      return { d, score: Math.max(1, Math.min(99, Math.round(prob * 100))) };
    }).sort((a, b) => b.score - a.score);

    if (sum) {
      sum.textContent = `TAR 2.0 Continuous Active Learning — Training Set: ${posDocs.length} Responsive / ${negDocs.length} Non-Responsive · ${unrev.length} Unreviewed doc(s) prioritized by likelihood.`;
    }
    body.innerHTML = ranked.length
      ? `<table class="data-table compact-table"><thead><tr><th style="width:110px;">TAR Rank</th><th>Control #</th><th>Subject / File</th><th>Custodian</th><th style="width:90px;">Action</th></tr></thead><tbody>
          ${ranked.slice(0, 50).map((r) => `<tr>
            <td><span class="badge ${r.score >= 70 ? 'badge-ok' : r.score >= 45 ? 'badge-open' : 'badge-warn'}">${r.score}% Likely</span></td>
            <td><code>${r.d.control_number || r.d.doc_id}</code></td>
            <td>${(r.d.subject || r.d.filename || '—').replace(/</g, '&lt;')}</td>
            <td>${directoryText(r.d.custodian || '—')}</td>
            <td><button type="button" class="btn-secondary btn-sm tar-open-btn" data-tar-doc="${r.d.doc_id}" style="padding:2px 8px;font-size:11px;">Review</button></td>
          </tr>`).join('')}
        </tbody></table>`
      : `<div class="empty-box" style="margin:12px;">All documents in this view have already been coded!</div>`;
    body.querySelectorAll('.tar-open-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = docs.find((x) => x.doc_id === btn.dataset.tarDoc);
        if (target && typeof selectDocument === 'function') selectDocument(target);
        $('analytics-modal')?.classList.add('hidden');
      });
    });
    return;
  }

  if (_analyticsTab === 'entities') {
    const patterns = [
      { kind: 'Email Address', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
      { kind: 'Monetary Amount', re: /\$\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})?(?:\s?(?:M|B|K|million|billion))?\b/gi },
      { kind: 'Phone Number', re: /(?:\(\d{3}\)\s*\d{3}-\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)/g },
      { kind: 'SSN (PII)', re: /\b\d{3}-\d{2}-\d{4}\b/g },
    ];
    const entityMap = new Map();
    let foreignDocs = 0;
    for (const d of docs) {
      const hay = `${d.subject || ''} ${d.extracted_text || d.text_preview || ''}`;
      if (/[\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\u0600-\u06FF]/.test(hay)) foreignDocs++;
      for (const p of patterns) {
        const m = hay.match(p.re);
        if (m) {
          for (const val of m) {
            const k = `${p.kind}::${val.trim()}`;
            entityMap.set(k, (entityMap.get(k) || 0) + 1);
          }
        }
      }
    }
    const rows = Array.from(entityMap.entries()).map(([k, cnt]) => {
      const [kind, val] = k.split('::');
      return { kind, val, cnt };
    }).sort((a, b) => b.cnt - a.cnt);
    if (sum) sum.textContent = `Extracted ${rows.length} unique entity/PII values across ${docs.length} docs · Non-English / Foreign-Script Docs detected: ${foreignDocs}.`;
    body.innerHTML = rows.length
      ? `<table class="data-table compact-table"><thead><tr><th>Entity Type</th><th>Detected Value</th><th style="width:90px;text-align:right;">Hits</th><th style="width:80px;text-align:right;">Action</th></tr></thead><tbody>
          ${rows.slice(0, 60).map((r) => `<tr>
            <td><span class="badge ${r.kind.includes('PII') ? 'badge-warn' : 'badge-open'}">${r.kind}</span></td>
            <td><code>${r.val.replace(/</g, '&lt;')}</code></td>
            <td style="text-align:right;font-weight:600;">${r.cnt}</td>
            <td style="text-align:right;"><button type="button" class="btn-secondary btn-sm ent-flt-btn" data-ent-val="${r.val.replace(/"/g, '&quot;')}" style="padding:2px 8px;font-size:11px;">Filter</button></td>
          </tr>`).join('')}
        </tbody></table>`
      : `<div class="empty-box" style="margin:12px;">No structured entities or PII patterns detected in the current document set.</div>`;
    body.querySelectorAll('.ent-flt-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inp = $('left-search-q');
        if (inp) {
          inp.value = btn.dataset.entVal;
          $('left-search-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        }
        $('analytics-modal')?.classList.add('hidden');
      });
    });
    return;
  }

  if (_analyticsTab === 'threads') {
    const groups = new Map();
    for (const d of docs) {
      const subj = (d.subject || '').trim();
      if (!subj) continue;
      const norm = subj.replace(/^(\s*(re|fw|fwd)\s*:\s*)+/i, '').trim().toLowerCase();
      if (!norm) continue;
      if (!groups.has(norm)) groups.set(norm, []);
      groups.get(norm).push(d);
    }
    const threads = Array.from(groups.entries()).sort((a, b) => b[1].length - a[1].length);
    const multiCount = threads.filter(([, m]) => m.length > 1).length;
    if (sum) sum.textContent = `Identified ${threads.length} email thread(s) (${multiCount} multi-message chains). Inclusive emails marked for priority review.`;
    const rows = [];
    threads.slice(0, 40).forEach(([norm, members]) => {
      const sorted = [...members].sort((a, b) => (b.text_preview || b.extracted_text || '').length - (a.text_preview || a.extracted_text || '').length);
      sorted.forEach((m, i) => {
        rows.push(`<tr>
          <td><span class="badge ${i === 0 ? 'badge-ok' : 'badge-open'}">${i === 0 ? 'Inclusive' : 'Non-Inclusive'}</span></td>
          <td><code>${m.control_number || m.doc_id}</code></td>
          <td>${(m.subject || norm).replace(/</g, '&lt;')}</td>
          <td>${directoryText(m.custodian || '—')}</td>
          <td>${members.length} msg</td>
          <td><button type="button" class="btn-secondary btn-sm an-open-btn" data-an-doc="${m.doc_id}" style="padding:2px 8px;font-size:11px;">Open</button></td>
        </tr>`);
      });
    });
    body.innerHTML = rows.length
      ? `<table class="data-table compact-table"><thead><tr><th>Status</th><th>Control #</th><th>Thread Subject</th><th>Custodian</th><th>Size</th><th>Action</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
      : `<div class="empty-box" style="margin:12px;">No email subjects found in the current view for threading.</div>`;
  } else {
    const tokenSets = docs.slice(0, 150).map((d) => {
      const words = `${d.subject || ''} ${d.filename || d.file_name || ''} ${d.text_preview || d.extracted_text || ''}`
        .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3);
      return { d, set: new Set(words) };
    });
    const pairs = [];
    for (let i = 0; i < tokenSets.length; i++) {
      if (tokenSets[i].set.size < 4) continue;
      for (let j = i + 1; j < tokenSets.length; j++) {
        if (tokenSets[j].set.size < 4) continue;
        let inter = 0;
        tokenSets[i].set.forEach((w) => { if (tokenSets[j].set.has(w)) inter++; });
        const union = tokenSets[i].set.size + tokenSets[j].set.size - inter;
        const sim = union ? inter / union : 0;
        if (sim >= 0.75) pairs.push({ a: tokenSets[i].d, b: tokenSets[j].d, pct: Math.round(sim * 100) });
      }
    }
    pairs.sort((x, y) => y.pct - x.pct);
    if (sum) sum.textContent = `Scanned ${tokenSets.length} documents — found ${pairs.length} near-duplicate pair(s) with ≥75% textual similarity.`;
    body.innerHTML = pairs.length
      ? `<table class="data-table compact-table"><thead><tr><th>Similarity</th><th>Principal Doc</th><th>Near-Duplicate</th><th>Action</th></tr></thead><tbody>
          ${pairs.slice(0, 50).map((p) => `<tr>
            <td><span class="badge badge-warn">${p.pct}%</span></td>
            <td><code>${p.a.control_number || p.a.doc_id}</code> · ${(p.a.subject || p.a.filename || '').slice(0, 42).replace(/</g, '&lt;')}</td>
            <td><code>${p.b.control_number || p.b.doc_id}</code> · ${(p.b.subject || p.b.filename || '').slice(0, 42).replace(/</g, '&lt;')}</td>
            <td><button type="button" class="btn-secondary btn-sm an-open-btn" data-an-doc="${p.a.doc_id}" style="padding:2px 8px;font-size:11px;">Open</button> <button type="button" class="btn-secondary btn-sm an-diff-btn" data-diff-a="${p.a.doc_id}" data-diff-b="${p.b.doc_id}" style="padding:2px 8px;font-size:11px;">Compare</button></td>
          </tr>`).join('')}
        </tbody></table>`
      : `<div class="empty-box" style="margin:12px;">No near-duplicate pairs (≥75% similarity) detected in the current document set.</div>`;
  }

  body.querySelectorAll('.an-open-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = docs.find((x) => x.doc_id === btn.dataset.anDoc);
      if (target && typeof selectDocument === 'function') selectDocument(target);
      $('analytics-modal')?.classList.add('hidden');
    });
  });
}

$('open-analytics-modal')?.addEventListener('click', () => { renderAnalyticsModal(); $('analytics-modal')?.classList.remove('hidden'); });
$('close-analytics-modal')?.addEventListener('click', () => $('analytics-modal')?.classList.add('hidden'));
$('an-tab-threads')?.addEventListener('click', () => { _analyticsTab = 'threads'; renderAnalyticsModal(); });
$('an-tab-neardups')?.addEventListener('click', () => { _analyticsTab = 'neardups'; renderAnalyticsModal(); });
$('an-tab-entities')?.addEventListener('click', () => { _analyticsTab = 'entities'; renderAnalyticsModal(); });
$('an-tab-tar')?.addEventListener('click', () => { _analyticsTab = 'tar'; renderAnalyticsModal(); });
$('open-tar-queue-btn')?.addEventListener('click', () => {
  _analyticsTab = 'tar';
  renderAnalyticsModal();
  $('analytics-modal')?.classList.remove('hidden');
});

// ===== PRODUCTION VIEWER TAB (BATES-STAMPED & BURNED-IN REDACTIONS) =====
function renderProductionViewerTab() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer || !d) return;
  const prodSets = (() => {
    try { return JSON.parse(localStorage.getItem('tracer_prod_sets') || '[]'); } catch { return []; }
  })();
  const matchedSet = prodSets.find((ps) => Array.isArray(ps.doc_ids) && ps.doc_ids.includes(d.doc_id));
  const isProduced = Boolean(d.beg_bates || d.bates_number || d.production_set || matchedSet);
  if (!isProduced) {
    viewer.innerHTML = `
      <div class="empty-box" style="padding:40px 24px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;">
        <div style="font-size:15px;font-weight:700;color:#0f172a;">Not Produced Yet</div>
        <div class="muted" style="font-size:12.5px;max-width:440px;line-height:1.5;">
          This document has not been included in any finalized production set. Tag it for production and finalize a Production Set in the <strong>Production</strong> tab to generate Bates-stamped production images.
        </div>
      </div>
    `;
    return;
  }
  const prefix = (matchedSet?.prefix || $('ps-prefix')?.value || 'SPX').trim().toUpperCase();
  const bates = matchedSet?.bates_by_doc?.[d.doc_id] || d.beg_bates || d.bates_number || `${prefix}${String(d.unique_id || 1).padStart(6, '0')}`;
  const stamp = matchedSet?.stamp || d.confidentiality || $('ps-stamp')?.value || 'CONFIDENTIAL';
  const isPriv = d.privilege_tag && d.privilege_tag !== 'None';
  const ext = String(d.file_ext || (d.filename || '').split('.').pop() || '').toLowerCase();
  const isNativeSlip = !isPriv && (isMediaDoc(d) || isSpreadsheetDoc(d) || getNativeSlipsheetExtensions().has(ext));
  const set = $('redact-markup-set')?.value || 'Primary';
  const redactions = isMediaDoc(d) ? [] : loadDocRedactions(d.doc_id, set);
  const xlCount = isSpreadsheetDoc(d) ? Object.keys(getExcelRedactions(d.doc_id) || {}).length : 0;

  if (isPriv || isNativeSlip) {
    const xlNote = !isPriv && xlCount > 0
      ? `<div style="margin-top:8px;font-size:12px;color:#991b1b;font-weight:600;">Native Spreadsheet Produced with ${xlCount} Masked Cell Redaction${xlCount === 1 ? '' : 's'}</div>`
      : '';
    viewer.innerHTML = `
      <div style="max-width:720px;margin:20px auto;background:#fff;border:2px solid #0f172a;padding:48px 36px;text-align:center;box-shadow:0 4px 16px rgba(15,23,42,0.08);">
        <div style="font-size:12px;font-weight:700;letter-spacing:0.12em;color:#64748b;margin-bottom:12px;">PRODUCTION SLIPSHEET PLACEHOLDER</div>
        <h2 style="margin:0 0 10px;font-size:20px;color:#0f172a;">${isPriv ? 'DOCUMENT WITHHELD ON BASIS OF PRIVILEGE' : (($('ps-ns-heading')?.value || 'DOCUMENT PRODUCED IN NATIVE FORMAT').replace(/</g, '&lt;'))}</h2>
        <div style="font-size:13px;color:#334155;margin-bottom:24px;">${isPriv ? `Privilege Basis: <strong>${d.privilege_tag}</strong>` : `Original File: <strong>${(d.filename || '').replace(/</g, '&lt;')}</strong>`}${xlNote}</div>
        <div style="display:flex;justify-content:space-between;border-top:1px solid #cbd5e1;padding-top:14px;font-family:ui-monospace,monospace;font-size:12px;color:#0f172a;">
          <span>${stamp}</span>
          <strong>${bates}</strong>
        </div>
      </div>
    `;
    syncRedactionToolbarState();
    return;
  }

  const bodyText = (state.selectedDocText || d.text_preview || d.extracted_text || '(No extracted text available)').replace(/</g, '&lt;');
  viewer.innerHTML = `
    <div style="max-width:820px;margin:12px auto;background:#fff;border:1px solid #cbd5e1;border-radius:6px;padding:24px 28px;box-shadow:0 4px 14px rgba(15,23,42,0.06);position:relative;">
      <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:14px;font-size:11.5px;">
        <span style="font-weight:700;color:#0f172a;">PRODUCTION VIEW (${set} Markup · ${redactions.length} Burned-In Redaction${redactions.length === 1 ? '' : 's'})</span>
        <span style="font-family:ui-monospace,monospace;font-weight:700;">${bates}</span>
      </div>
      <div style="white-space:pre-wrap;font-size:12.5px;line-height:1.6;color:#1e293b;min-height:320px;">${bodyText}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid #cbd5e1;padding-top:10px;margin-top:20px;font-family:ui-monospace,monospace;font-size:11.5px;color:#0f172a;">
        <span>${stamp}</span>
        <strong>${bates}</strong>
      </div>
    </div>
  `;
  _redactViewMode = 'solid';
  syncRedactionToolbarState();
  renderRedactionOverlay();
}

document.querySelector('.viewer-tab[data-vtab="production"]')?.addEventListener('click', () => {
  state.viewerTab = 'production';
  document.querySelectorAll('.viewer-tab').forEach((b) => b.classList.toggle('active', b.dataset.vtab === 'production'));
  renderProductionViewerTab();
});

// ===== VIEWER ZOOM & ROTATE CONTROLS =====
let _viewerZoom = 100;
let _viewerRotate = 0;
function applyViewerTransform() {
  const viewer = $('doc-viewer');
  const lbl = $('viewer-zoom-label');
  if (lbl) lbl.textContent = `${_viewerZoom}%`;
  if (!viewer) return;
  const target = viewer.firstElementChild;
  if (!target) return;
  target.style.transformOrigin = 'top left';
  target.style.transform = `scale(${_viewerZoom / 100}) rotate(${_viewerRotate}deg)`;
}
$('viewer-zoom-in')?.addEventListener('click', () => { _viewerZoom = Math.min(200, _viewerZoom + 15); applyViewerTransform(); });
$('viewer-zoom-out')?.addEventListener('click', () => { _viewerZoom = Math.max(55, _viewerZoom - 15); applyViewerTransform(); });
$('viewer-rotate-btn')?.addEventListener('click', () => { _viewerRotate = (_viewerRotate + 90) % 360; applyViewerTransform(); });

// ===== AUTOMATED PII REGEX REDACTION & REDACTION AUDIT QC LIST =====
$('redact-auto-pii')?.addEventListener('click', () => {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer || !d) return;
  const piiRe = /(\b\d{3}-\d{2}-\d{4}\b|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\(\d{3}\)\s*\d{3}-\d{4}|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:\d{4}[-\s]?){3}\d{4}\b)/g;
  _hlObserverPaused = true;
  let redactedCount = 0;
  try {
    const walker = document.createTreeWalker(viewer, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || p.closest('script,style,button,input,select,textarea,.tracer-redact-box,.tracer-pii-mask,.tracer-pdf-bar,.tracer-pdf-msg')) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && piiRe.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) { piiRe.lastIndex = 0; nodes.push(n); }
    for (const tn of nodes) {
      const val = tn.nodeValue;
      piiRe.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = piiRe.exec(val)) !== null) {
        if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
        const span = document.createElement('span');
        span.className = 'tracer-pii-mask';
        span.style.cssText = 'background:#0f172a;color:#ffffff;padding:0 5px;border-radius:3px;font-size:11px;font-weight:700;letter-spacing:0.04em;user-select:none;';
        span.title = 'Auto-Redacted PII (click to reveal in QC)';
        span.dataset.origPii = m[0];
        span.textContent = '[PII REDACTED]';
        span.addEventListener('click', () => {
          const revealed = span.textContent !== '[PII REDACTED]';
          span.textContent = revealed ? '[PII REDACTED]' : span.dataset.origPii;
          span.style.background = revealed ? '#0f172a' : '#fef08a';
          span.style.color = revealed ? '#ffffff' : '#854d0e';
        });
        frag.appendChild(span);
        redactedCount++;
        last = m.index + m[0].length;
      }
      if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
      tn.replaceWith(frag);
    }
  } finally {
    setTimeout(() => { _hlObserverPaused = false; }, 30);
  }
  const pill = $('redact-count-pill');
  if (pill) pill.textContent = `Auto-Redacted ${redactedCount} PII item${redactedCount === 1 ? '' : 's'}`;
});

function renderRedactionAuditModal() {
  const d = state.selectedDoc;
  const sum = $('redact-audit-summary');
  const body = $('redact-audit-body');
  if (!body) return;
  if (!d) {
    if (sum) sum.textContent = 'Select a document first.';
    body.innerHTML = `<div class="empty-box" style="margin:12px;">No document selected.</div>`;
    return;
  }
  const sets = ['Primary', 'Secondary', 'Confidentiality', 'AEO'];
  const all = [];
  if (!isMediaDoc(d)) {
    sets.forEach((s) => {
      loadDocRedactions(d.doc_id, s).forEach((r, idx) => all.push({ ...r, markupSet: s, idx, kind: 'image' }));
    });
    const xlMap = getExcelRedactions(d.doc_id) || {};
    Object.entries(xlMap).forEach(([cellKey, info]) => {
      all.push({
        markupSet: 'Native Excel',
        style: `Cell ${cellKey}`,
        author: info?.author || 'Reviewer',
        created_at: info?.created_at || '',
        cellKey,
        kind: 'excel',
      });
    });
  }
  if (sum) sum.textContent = `${all.length} redaction(s) recorded on ${d.control_number || d.doc_id}.`;
  body.innerHTML = all.length
    ? `<table class="data-table compact-table"><thead><tr><th>Markup Set</th><th>Scope / Style</th><th>Author</th><th>Created (UTC)</th><th>Action</th></tr></thead><tbody>
        ${all.map((r) => `<tr>
          <td><span class="badge badge-open">${r.markupSet}</span></td>
          <td>${r.style}</td>
          <td>${directoryText(r.author || 'Reviewer')}</td>
          <td><code>${(r.created_at || '—').slice(0, 19).replace('T', ' ')}</code></td>
          <td><button type="button" class="btn-secondary btn-sm ra-del-btn" data-ra-kind="${r.kind}" data-ra-cell="${r.cellKey || ''}" data-ra-set="${r.markupSet}" data-ra-idx="${r.idx ?? ''}" style="color:#b91c1c;padding:2px 8px;font-size:11px;">Delete</button></td>
        </tr>`).join('')}
      </tbody></table>`
    : `<div class="empty-box" style="margin:12px;">No redactions recorded on this document yet.</div>`;
  body.querySelectorAll('.ra-del-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.raKind === 'excel') {
        const map = getExcelRedactions(d.doc_id);
        delete map[btn.dataset.raCell];
        saveExcelRedactions(d.doc_id, map);
        applyExcelCellMasks();
      } else {
        const s = btn.dataset.raSet;
        const cur = loadDocRedactions(d.doc_id, s);
        cur.splice(Number(btn.dataset.raIdx), 1);
        saveDocRedactions(d.doc_id, s, cur);
        renderRedactionOverlay();
      }
      renderRedactionAuditModal();
    });
  });
}
$('redact-audit-list-btn')?.addEventListener('click', () => { renderRedactionAuditModal(); $('redact-audit-modal')?.classList.remove('hidden'); });
$('close-redact-audit-modal')?.addEventListener('click', () => $('redact-audit-modal')?.classList.add('hidden'));

// Clickable Family icons in the grid + Right-Click "Inspect Family Tree" modal trigger
$('docs-tbody')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.fam-ico-btn');
  if (!btn) return;
  e.stopPropagation();
  const doc = (state.docs || []).find((x) => x.doc_id === btn.dataset.famDoc);
  if (doc) {
    state.selectedDoc = doc;
    renderRelatedItemsModal();
    $('related-items-modal')?.classList.remove('hidden');
  }
});
document.querySelector('[data-ctx="family"]')?.addEventListener('click', () => {
  setTimeout(() => {
    renderRelatedItemsModal();
    $('related-items-modal')?.classList.remove('hidden');
  }, 50);
});
$('doc-viewer')?.addEventListener('click', (e) => {
  const chip = e.target.closest('.email-att-chip');
  if (!chip || !chip.dataset.attDoc) return;
  e.preventDefault();
  openAttachmentInDatabaseAndPopout(chip.dataset.attDoc, true);
});

// ===== NATIVE EXCEL CELL REDACTIONS (NO TIFF CONVERSION REQUIRED) =====
function getExcelRedactions(docId) {
  try { return JSON.parse(localStorage.getItem(`tracer_xl_redactions_${docId}`) || '{}'); } catch { return {}; }
}
function saveExcelRedactions(docId, map) {
  try { localStorage.setItem(`tracer_xl_redactions_${docId}`, JSON.stringify(map)); } catch {}
  if (typeof renderDocs === 'function') renderDocs();
}

function decorateExcelViewerWithRedactions() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer || !d || !isSpreadsheetDoc(d)) return;
  const toolbar = viewer.querySelector('.xl-toolbar');
  if (!toolbar) return;

  if (!toolbar.querySelector('#xl-redact-cell-btn')) {
    const group = document.createElement('div');
    group.style.cssText = 'display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;';
    group.innerHTML = `
      <button type="button" id="xl-redact-cell-btn" class="btn-secondary btn-sm" style="padding:3px 8px;font-size:11.5px;color:#991b1b;border-color:#fca5a5;background:#fef2f2;">Redact Cell</button>
      <button type="button" id="xl-redact-row-btn" class="btn-secondary btn-sm" style="padding:3px 8px;font-size:11.5px;color:#991b1b;border-color:#fca5a5;background:#fef2f2;">Redact Row</button>
      <button type="button" id="xl-redact-col-btn" class="btn-secondary btn-sm" style="padding:3px 8px;font-size:11.5px;color:#991b1b;border-color:#fca5a5;background:#fef2f2;">Redact Col</button>
      <button type="button" id="xl-redact-pii-btn" class="btn-secondary btn-sm" style="padding:3px 8px;font-size:11.5px;color:#991b1b;border-color:#fca5a5;background:#fef2f2;">Auto-Redact PII</button>
      <button type="button" id="xl-redact-clear-btn" class="btn-secondary btn-sm" style="padding:3px 8px;font-size:11.5px;">Clear Sheet</button>
    `;
    toolbar.appendChild(group);

    const colLetterOf = (zeroIdx) => {
      let s = '';
      let n = zeroIdx + 1;
      while (n > 0) {
        const rem = (n - 1) % 26;
        s = String.fromCharCode(65 + rem) + s;
        n = Math.floor((n - 1) / 26);
      }
      return s;
    };

    group.querySelector('#xl-redact-cell-btn')?.addEventListener('click', () => {
      const sel = viewer.querySelector('.xlsx-table td.xl-selected');
      if (!sel) return;
      const cellRef = sel.dataset.xlAddr || $('xl-cell-ref')?.textContent?.trim() || `${colLetterOf(sel.cellIndex - 1)}${sel.parentElement.rowIndex}`;
      const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
      const key = `${activeSheet}!${cellRef}`;
      const map = getExcelRedactions(d.doc_id);
      if (map[key]) delete map[key];
      else map[key] = { orig: sel.dataset.xlOrig || sel.textContent || '', author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() };
      saveExcelRedactions(d.doc_id, map);
      applyExcelCellMasks();
    });

    group.querySelector('#xl-redact-row-btn')?.addEventListener('click', () => {
      const sel = viewer.querySelector('.xlsx-table td.xl-selected');
      if (!sel || !sel.parentElement) return;
      const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
      const map = getExcelRedactions(d.doc_id);
      const cells = Array.from(sel.parentElement.querySelectorAll('td[data-xl-addr]'));
      const allRedacted = cells.length > 0 && cells.every((td) => Boolean(map[`${activeSheet}!${td.dataset.xlAddr}`]));
      cells.forEach((td) => {
        const key = `${activeSheet}!${td.dataset.xlAddr}`;
        if (allRedacted) delete map[key];
        else map[key] = { orig: td.dataset.xlOrig || td.textContent || '', author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() };
      });
      saveExcelRedactions(d.doc_id, map);
      applyExcelCellMasks();
    });

    group.querySelector('#xl-redact-col-btn')?.addEventListener('click', () => {
      const sel = viewer.querySelector('.xlsx-table td.xl-selected');
      if (!sel) return;
      const colMatch = (sel.dataset.xlAddr || '').match(/^[A-Z]+/);
      if (!colMatch) return;
      const colPrefix = colMatch[0];
      const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
      const map = getExcelRedactions(d.doc_id);
      const cells = Array.from(viewer.querySelectorAll('td[data-xl-addr]')).filter((td) => (td.dataset.xlAddr || '').replace(/[0-9]+$/, '') === colPrefix);
      const allRedacted = cells.length > 0 && cells.every((td) => Boolean(map[`${activeSheet}!${td.dataset.xlAddr}`]));
      cells.forEach((td) => {
        const key = `${activeSheet}!${td.dataset.xlAddr}`;
        if (allRedacted) delete map[key];
        else map[key] = { orig: td.dataset.xlOrig || td.textContent || '', author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() };
      });
      saveExcelRedactions(d.doc_id, map);
      applyExcelCellMasks();
    });

    group.querySelector('#xl-redact-pii-btn')?.addEventListener('click', () => {
      const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
      const piiRe = /(\b\d{3}-\d{2}-\d{4}\b|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\(\d{3}\)\s*\d{3}-\d{4}|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:\d{4}[-\s]?){3}\d{4}\b)/;
      const map = getExcelRedactions(d.doc_id);
      let hits = 0;
      viewer.querySelectorAll('td[data-xl-addr]').forEach((td) => {
        const raw = td.dataset.xlOrig ?? td.textContent ?? '';
        if (piiRe.test(raw)) {
          const key = `${activeSheet}!${td.dataset.xlAddr}`;
          if (!map[key]) {
            map[key] = { orig: raw, author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() };
            hits++;
          }
        }
      });
      saveExcelRedactions(d.doc_id, map);
      applyExcelCellMasks();
      const banner = $('preview-action-banner');
      if (banner) {
        banner.classList.remove('hidden', 'err');
        banner.textContent = `Native Excel Auto-Redact PII masked ${hits} new cell(s) on sheet "${activeSheet}".`;
      }
    });

    group.querySelector('#xl-redact-clear-btn')?.addEventListener('click', () => {
      const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
      const map = getExcelRedactions(d.doc_id);
      Object.keys(map).forEach((k) => {
        if (k.startsWith(`${activeSheet}!`)) delete map[k];
      });
      saveExcelRedactions(d.doc_id, map);
      applyExcelCellMasks();
    });
  }
  applyExcelCellMasks();
}

function applyExcelCellMasks() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer || !d) return;
  const activeSheet = viewer.querySelector('.xlsx-sheet-tab.active')?.textContent?.trim() || 'Sheet1';
  const map = getExcelRedactions(d.doc_id);
  viewer.querySelectorAll('.xlsx-table td[data-xl-addr]').forEach((td) => {
    const key = `${activeSheet}!${td.dataset.xlAddr}`;
    if (!td.dataset.xlOrig) td.dataset.xlOrig = td.textContent || '';
    if (map[key]) {
      td.textContent = '[REDACTED]';
      td.style.background = '#0f172a';
      td.style.color = '#ffffff';
      td.style.fontWeight = '700';
      td.title = `Native Excel Redaction (${key}) — select and click Redact Cell to unredact`;
    } else if (td.textContent === '[REDACTED]') {
      td.textContent = td.dataset.xlOrig;
      td.style.background = '';
      td.style.color = '';
      td.style.fontWeight = '';
      td.title = '';
    }
  });
}

if (_hlViewerEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    if (_hlViewerEl.querySelector('.xl-toolbar')) decorateExcelViewerWithRedactions();
  }).observe(_hlViewerEl, { childList: true, subtree: true });
}

// ===== REVIEWER STICKY NOTES / CALLOUTS (NON-PRODUCTION ANNOTATIONS) =====
function getDocNotes(docId) {
  try { return JSON.parse(localStorage.getItem(`tracer_doc_notes_${docId}`) || '[]'); } catch { return []; }
}
function saveDocNotes(docId, notes) {
  try { localStorage.setItem(`tracer_doc_notes_${docId}`, JSON.stringify(notes)); } catch {}
}
function renderStickyNotes() {
  const viewer = $('doc-viewer');
  const d = state.selectedDoc;
  if (!viewer) return;
  viewer.querySelectorAll('.tracer-sticky-note').forEach((n) => n.remove());
  if (!d) return;
  const notes = getDocNotes(d.doc_id);
  notes.forEach((n, idx) => {
    const el = document.createElement('div');
    el.className = 'tracer-sticky-note';
    el.style.cssText = `position:absolute;top:${16 + idx * 84}px;right:18px;width:220px;background:#fef9c3;border:1px solid #eab308;border-radius:8px;padding:8px 10px;box-shadow:0 4px 12px rgba(15,23,42,0.12);z-index:26;font-size:11.5px;color:#713f12;`;
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;font-weight:700;">
        <span>Note · ${directoryText((n.author || 'Reviewer').split('@')[0])}</span>
        <button type="button" data-del-note="${idx}" style="background:none;border:none;color:#92400e;cursor:pointer;font-size:14px;line-height:1;">&times;</button>
      </div>
      <div style="white-space:pre-wrap;">${(n.text || '').replace(/</g, '&lt;')}</div>
    `;
    el.querySelector('[data-del-note]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const cur = getDocNotes(d.doc_id);
      cur.splice(idx, 1);
      saveDocNotes(d.doc_id, cur);
      renderStickyNotes();
    });
    viewer.appendChild(el);
  });
}

$('redact-add-note')?.addEventListener('click', () => {
  if (!state.selectedDoc) return;
  const ta = $('sticky-note-textarea');
  if (ta) ta.value = '';
  $('sticky-note-modal')?.classList.remove('hidden');
  ta?.focus();
});
$('close-sticky-note-modal')?.addEventListener('click', () => $('sticky-note-modal')?.classList.add('hidden'));
$('cancel-sticky-note-btn')?.addEventListener('click', () => $('sticky-note-modal')?.classList.add('hidden'));
$('save-sticky-note-btn')?.addEventListener('click', () => {
  const d = state.selectedDoc;
  const txt = ($('sticky-note-textarea')?.value || '').trim();
  if (!d || !txt) return;
  const cur = getDocNotes(d.doc_id);
  cur.push({ text: txt, author: state.user?.email || 'Reviewer', created_at: new Date().toISOString() });
  saveDocNotes(d.doc_id, cur);
  $('sticky-note-modal')?.classList.add('hidden');
  renderStickyNotes();
});

// ===== FIND SIMILAR DOCUMENTS (CONCEPTUAL SIMILARITY) =====
document.querySelector('[data-ctx="similar"]')?.addEventListener('click', () => {
  setTimeout(() => {
    const d = state.selectedDoc;
    if (!d) return;
    const tokenize = (doc) => new Set(
      `${doc.subject || ''} ${doc.filename || doc.file_name || ''} ${doc.extracted_text || doc.text_preview || ''}`
        .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3)
    );
    const baseSet = tokenize(d);
    const scored = (state.docs || [])
      .filter((x) => x.doc_id !== d.doc_id)
      .map((x) => {
        const s = tokenize(x);
        let inter = 0;
        baseSet.forEach((w) => { if (s.has(w)) inter++; });
        const union = baseSet.size + s.size - inter;
        return { doc: x, pct: union ? Math.round((inter / union) * 100) : 0 };
      })
      .filter((r) => r.pct >= 10)
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 25);

    const sum = $('related-items-summary');
    const body = $('related-items-body');
    if (sum) sum.textContent = `Conceptually similar documents to ${d.control_number || d.doc_id} (${scored.length} matches).`;
    if (body) {
      body.innerHTML = scored.length
        ? `<table class="data-table compact-table"><thead><tr><th>Similarity</th><th>Control #</th><th>Subject / File</th><th>Custodian</th><th>Action</th></tr></thead><tbody>
            ${scored.map((r) => `<tr>
              <td><span class="badge badge-ok">${r.pct}%</span></td>
              <td><code>${r.doc.control_number || r.doc.doc_id}</code></td>
              <td>${(r.doc.subject || r.doc.filename || '—').replace(/</g, '&lt;')}</td>
              <td>${directoryText(r.doc.custodian || '—')}</td>
              <td><button type="button" class="btn-secondary btn-sm sim-open-btn" data-sim-doc="${r.doc.doc_id}" style="padding:2px 8px;font-size:11px;">Open</button></td>
            </tr>`).join('')}
          </tbody></table>`
        : `<div class="empty-box" style="margin:12px;">No conceptually similar documents found for this item.</div>`;
      body.querySelectorAll('.sim-open-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = (state.docs || []).find((x) => x.doc_id === btn.dataset.simDoc);
          if (target && typeof selectDocument === 'function') selectDocument(target);
          $('related-items-modal')?.classList.add('hidden');
        });
      });
    }
    $('related-items-modal')?.classList.remove('hidden');
  }, 50);
});


// ===== VISUAL SEARCH BUILDER & DTSEARCH PROXIMITY / WILDCARD / BOOLEAN ENGINE =====
function evalDtSearchText(haystack, query) {
  const hay = (haystack || '').toLowerCase();
  const q = (query || '').trim();
  if (!q) return true;
  const proxMatch = q.match(/^(\S+)\s+w\/(\d+)\s+(\S+)$/i);
  if (proxMatch) {
    const [, t1, nStr, t2] = proxMatch;
    const n = Number(nStr) || 5;
    const w1 = t1.toLowerCase().replace(/\*/g, '[a-z0-9]*');
    const w2 = t2.toLowerCase().replace(/\*/g, '[a-z0-9]*');
    const r1 = new RegExp(`\\b${w1}\\b(?:\\W+\\w+){0,${n}}\\W+\\b${w2}\\b`, 'i');
    const r2 = new RegExp(`\\b${w2}\\b(?:\\W+\\w+){0,${n}}\\W+\\b${w1}\\b`, 'i');
    return r1.test(hay) || r2.test(hay);
  }
  if (q.includes('*')) {
    const re = new RegExp(q.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '\\w*'), 'i');
    return re.test(hay);
  }
  if (q.startsWith('"') && q.endsWith('"') && q.length > 2) {
    return hay.includes(q.slice(1, -1).toLowerCase());
  }
  return hay.includes(q.toLowerCase());
}

let _vsConditions = [
  { field: 'full_text', op: 'contains', val: '' },
  { field: 'custodian', op: 'contains', val: '' },
];

function renderVisualSearchConditions() {
  const host = $('vs-conditions-list');
  if (!host) return;
  host.innerHTML = _vsConditions
    .map(
      (c, idx) => `<div style="display:flex;gap:6px;align-items:center;">
        <select data-vs-field="${idx}" style="width:165px;padding:5px 8px;font-size:12px;">
          <option value="full_text" ${c.field === 'full_text' ? 'selected' : ''}>Full Text / dtSearch</option>
          <option value="subject" ${c.field === 'subject' ? 'selected' : ''}>Email Subject</option>
          <option value="filename" ${c.field === 'filename' ? 'selected' : ''}>File Name</option>
          <option value="custodian" ${c.field === 'custodian' ? 'selected' : ''}>Custodian</option>
          <option value="magic_file_type" ${c.field === 'magic_file_type' ? 'selected' : ''}>File Type</option>
          <option value="review_status" ${c.field === 'review_status' ? 'selected' : ''}>Review Status</option>
          <option value="privilege_tag" ${c.field === 'privilege_tag' ? 'selected' : ''}>Privilege Tag</option>
        </select>
        <select data-vs-op="${idx}" style="width:130px;padding:5px 8px;font-size:12px;">
          <option value="contains" ${c.op === 'contains' ? 'selected' : ''}>Contains / dtSearch</option>
          <option value="equals" ${c.op === 'equals' ? 'selected' : ''}>Equals</option>
          <option value="not_contains" ${c.op === 'not_contains' ? 'selected' : ''}>Does Not Contain</option>
        </select>
        <input type="text" data-vs-val="${idx}" value="${(c.val || '').replace(/"/g, '&quot;')}" placeholder="e.g., SpaceX w/5 valuation OR stem*" style="flex:1;padding:5px 8px;font-size:12px;" />
        <button type="button" class="btn-secondary btn-sm" data-vs-rm="${idx}" style="color:#b91c1c;">&times;</button>
      </div>`
    )
    .join('');

  host.querySelectorAll('[data-vs-field]').forEach((el) => el.addEventListener('change', () => { _vsConditions[Number(el.dataset.vsField)].field = el.value; }));
  host.querySelectorAll('[data-vs-op]').forEach((el) => el.addEventListener('change', () => { _vsConditions[Number(el.dataset.vsOp)].op = el.value; }));
  host.querySelectorAll('[data-vs-val]').forEach((el) => el.addEventListener('input', () => { _vsConditions[Number(el.dataset.vsVal)].val = el.value; }));
  host.querySelectorAll('[data-vs-rm]').forEach((el) => el.addEventListener('click', () => {
    _vsConditions.splice(Number(el.dataset.vsRm), 1);
    renderVisualSearchConditions();
  }));
}

$('open-visual-search-modal')?.addEventListener('click', () => { renderVisualSearchConditions(); $('visual-search-modal')?.classList.remove('hidden'); });
$('close-visual-search-modal')?.addEventListener('click', () => $('visual-search-modal')?.classList.add('hidden'));
$('vs-add-cond-btn')?.addEventListener('click', () => { _vsConditions.push({ field: 'full_text', op: 'contains', val: '' }); renderVisualSearchConditions(); });
$('vs-reset-btn')?.addEventListener('click', () => {
  _vsConditions = [{ field: 'full_text', op: 'contains', val: '' }];
  renderVisualSearchConditions();
  applyGridPagination();
  $('visual-search-modal')?.classList.add('hidden');
});
$('vs-run-btn')?.addEventListener('click', () => {
  const logic = $('vs-logic')?.value || 'AND';
  const active = _vsConditions.filter((c) => (c.val || '').trim());
  const docs = state.docs || [];
  const rows = Array.from(document.querySelectorAll('#docs-tbody tr'));
  if (!active.length) { applyGridPagination(); $('visual-search-modal')?.classList.add('hidden'); return; }
  let matched = 0;
  rows.forEach((tr, idx) => {
    const d = docs[idx];
    if (!d) return;
    const evalCond = (c) => {
      const target = c.field === 'full_text'
        ? `${d.subject || ''} ${d.filename || d.file_name || ''} ${d.extracted_text || d.text_preview || ''} ${d.custodian || ''}`
        : String(d[c.field] || '');
      if (c.op === 'equals') return target.trim().toLowerCase() === c.val.trim().toLowerCase();
      if (c.op === 'not_contains') return !evalDtSearchText(target, c.val);
      return evalDtSearchText(target, c.val);
    };
    const ok = logic === 'AND' ? active.every(evalCond) : active.some(evalCond);
    tr.style.display = ok ? '' : 'none';
    if (ok) matched++;
  });
  const cnt = $('review-hit-count');
  if (cnt) cnt.textContent = `${matched} / ${docs.length} docs (Visual Search)`;
  $('visual-search-modal')?.classList.add('hidden');
});


// ===== SAVED SEARCH FOLDERS & PERMISSIONS (PRIVATE VS SHARED) =====
function getSavedSearchFoldersMeta() {
  try { return JSON.parse(localStorage.getItem('tracer_saved_search_folders') || '{}'); } catch { return {}; }
}
function setSavedSearchFolderMeta(name, folder, scope) {
  const m = getSavedSearchFoldersMeta();
  m[name] = { folder, scope, owner: state.user?.email || 'me' };
  try { localStorage.setItem('tracer_saved_search_folders', JSON.stringify(m)); } catch {}
}

function decorateSavedSearchFolders() {
  const list = $('saved-searches-list');
  if (!list) return;
  const activeFolder = $('saved-folder-filter')?.value || 'all';
  const meta = getSavedSearchFoldersMeta();
  // The Blueprint folder tree rows (.bp-node) already show their folder and are filtered by renderSavedSearches,
  // so only legacy rows are decorated here.
  list.querySelectorAll('.saved-item:not(.ss-row):not(.bp-node), div[data-saved-id]').forEach((item) => {
    const label = (item.textContent || '').trim().slice(0, 60);
    if (!label) return;
    const info = meta[label] || {
      folder: /priv|qc/i.test(label) ? 'Privilege & QC' : /prod/i.test(label) ? 'Production Sets' : 'Shared/Team',
      scope: 'Shared',
    };
    if (!item.querySelector('.ss-folder-pill')) {
      const pill = document.createElement('span');
      pill.className = 'ss-folder-pill';
      pill.style.cssText = 'display:inline-block;margin-left:6px;font-size:10px;padding:1px 5px;border-radius:4px;background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;';
      pill.textContent = `${info.folder} · ${info.scope}`;
      item.appendChild(pill);
    }
    const visible = activeFolder === 'all' || info.folder === activeFolder;
    item.style.display = visible ? '' : 'none';
  });
}

$('saved-folder-filter')?.addEventListener('change', decorateSavedSearchFolders);
const _ssListEl = $('saved-searches-list');
if (_ssListEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => decorateSavedSearchFolders()).observe(_ssListEl, { childList: true });
}


// Sync inline AND/OR connector dropdown with its parent group's Match ALL/ANY selector
document.addEventListener('change', (e) => {
  const sel = e.target.closest('.adv-inline-logic');
  if (!sel) return;
  const gid = sel.dataset.gid;
  const groupSel = document.querySelector(`.adv-bool-group[data-gid="${gid}"] > .adv-group-head select`);
  if (groupSel) {
    groupSel.value = sel.value;
    groupSel.dispatchEvent(new Event('change', { bubbles: true }));
  }
});


// ===== BATCH ASSIGNMENT & CHECK-IN/OUT DASHBOARD =====
function getBatchCheckoutMap() {
  try { return JSON.parse(localStorage.getItem(`tracer_batch_checkouts_${state.activeMatterCode || 'default'}`) || '{}'); } catch { return {}; }
}
function saveBatchCheckoutMap(m) {
  try { localStorage.setItem(`tracer_batch_checkouts_${state.activeMatterCode || 'default'}`, JSON.stringify(m)); } catch {}
}

function renderBatchDashboardModal() {
  const docs = state.docs || [];
  const byBatch = new Map();
  for (const d of docs) {
    const bid = d.batch_id || 'UNBATCHED';
    if (!byBatch.has(bid)) byBatch.set(bid, { total: 0, reviewed: 0 });
    const rec = byBatch.get(bid);
    rec.total++;
    if (d.review_status && d.review_status !== 'Unreviewed') rec.reviewed++;
  }
  const checkouts = getBatchCheckoutMap();
  const sum = $('batch-dash-summary');
  const body = $('batch-dash-body');
  if (sum) sum.textContent = `${byBatch.size} active batch(es) across ${docs.length} documents in Matter #${state.activeMatterCode || '—'}.`;
  if (!body) return;
  body.innerHTML = `
    <table class="data-table compact-table">
      <thead><tr><th>Batch ID</th><th>Progress</th><th style="width:180px;">Checked Out By</th><th style="width:120px;">Action</th></tr></thead>
      <tbody>
        ${Array.from(byBatch.entries())
          .map(([bid, r]) => {
            const pct = Math.round((r.reviewed / Math.max(1, r.total)) * 100);
            const owner = checkouts[bid] || '';
            return `<tr>
              <td><strong><code>${bid}</code></strong></td>
              <td>
                <div style="display:flex;align-items:center;gap:8px;">
                  <div style="flex:1;height:8px;background:#e2e8f0;border-radius:4px;overflow:hidden;"><div style="height:100%;width:${pct}%;background:#10b981;"></div></div>
                  <span style="font-size:11.5px;min-width:85px;">${r.reviewed}/${r.total} (${pct}%)</span>
                </div>
              </td>
              <td>${owner ? `<span class="badge badge-open">${owner}</span>` : '<span class="muted">Available</span>'}</td>
              <td><button type="button" class="btn-secondary btn-sm batch-co-btn" data-bid="${bid}" style="padding:2px 8px;font-size:11px;">${owner ? 'Check In' : 'Check Out'}</button></td>
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>
  `;
  body.querySelectorAll('.batch-co-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = getBatchCheckoutMap();
      const bid = btn.dataset.bid;
      if (m[bid]) delete m[bid];
      else m[bid] = state.user?.email || 'reviewer@tracerlegal.com';
      saveBatchCheckoutMap(m);
      renderBatchDashboardModal();
    });
  });
}
$('open-batch-dash-modal')?.addEventListener('click', () => { renderBatchDashboardModal(); $('batch-dash-modal')?.classList.remove('hidden'); });
$('close-batch-dash-modal')?.addEventListener('click', () => $('batch-dash-modal')?.classList.add('hidden'));

// ===== RECOMMIND AXCELERATE SIGNATURE SUITE (PHRASE CLOUD, COMM MAP, TIMELINE, REDLINE DIFF, EXCLUDE FACETS) =====
function openRedlineDiffModal(docA, docB) {
  if (!docA || !docB) return;
  $('redline-diff-sub').textContent = `Comparing ${docA.control_number || docA.doc_id} (Base) vs. ${docB.control_number || docB.doc_id} (Modified) — Deletions in red, Insertions in green.`;
  const aWords = (docA.extracted_text || docA.text_preview || docA.subject || '').split(/\s+/);
  const bWords = (docB.extracted_text || docB.text_preview || docB.subject || '').split(/\s+/);
  const bSet = new Set(bWords.map((w) => w.toLowerCase()));
  const aSet = new Set(aWords.map((w) => w.toLowerCase()));
  const html = [
    ...aWords.slice(0, 400).map((w) =>
      bSet.has(w.toLowerCase())
        ? w.replace(/</g, '&lt;')
        : `<del style="background:#fee2e2;color:#991b1b;padding:0 2px;border-radius:2px;">${w.replace(/</g, '&lt;')}</del>`
    ),
    '<hr style="margin:14px 0;border:none;border-top:1px dashed #cbd5e1;" />',
    '<div style="font-size:11px;font-weight:700;color:#065f46;margin-bottom:6px;">ADDED / UNIQUE TERMS IN SECOND DOCUMENT:</div>',
    ...bWords.slice(0, 400).filter((w) => !aSet.has(w.toLowerCase())).map((w) =>
      `<ins style="background:#dcfce7;color:#166534;padding:0 3px;border-radius:2px;text-decoration:none;">${w.replace(/</g, '&lt;')}</ins>`
    ),
  ].join(' ');
  $('redline-diff-body').innerHTML = html;
  $('redline-diff-modal')?.classList.remove('hidden');
}
$('close-redline-diff-modal')?.addEventListener('click', () => $('redline-diff-modal')?.classList.add('hidden'));
$('analytics-body')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.an-diff-btn');
  if (!btn) return;
  const docs = state.docs || [];
  openRedlineDiffModal(docs.find((x) => x.doc_id === btn.dataset.diffA), docs.find((x) => x.doc_id === btn.dataset.diffB));
});

const _origRenderAnalyticsModal = renderAnalyticsModal;
renderAnalyticsModal = function () {
  ['threads', 'neardups', 'entities', 'tar', 'cloud', 'comm', 'timeline'].forEach((t) => {
    const el = $(`an-tab-${t}`);
    if (el) {
      el.classList.toggle('btn-discovery', _analyticsTab === t);
      el.classList.toggle('btn-secondary', _analyticsTab !== t);
    }
  });
  const docs = state.docs || [];
  const body = $('analytics-body');
  const sum = $('analytics-summary');

  if (_analyticsTab === 'cloud') {
    const stop = new Set(['this', 'that', 'with', 'from', 'have', 'were', 'been', 'will', 'your', 'about', 'they', 'their', 'would', 'there', 'which', 'could', 'should', 'other', 'into', 'more', 'some', 'such', 'only', 'also', 'than', 'then', 'them', 'these', 'those', 'subject', 'email', 'message', 'original', 'forwarded']);
    const freq = new Map();
    docs.forEach((d) => {
      const words = `${d.subject || ''} ${d.extracted_text || d.text_preview || ''}`.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 4 && !stop.has(w));
      words.forEach((w) => freq.set(w, (freq.get(w) || 0) + 1));
    });
    const top = Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 36);
    const max = Math.max(1, top[0]?.[1] || 1);
    if (sum) sum.textContent = `Visual Phrase / Concept Cloud — Top ${top.length} key concepts across ${docs.length} documents. Click any concept to filter the grid.`;
    body.innerHTML = `<div style="padding:18px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;">
      ${top.map(([w, c]) => {
        const sz = Math.round(12 + (c / max) * 16);
        return `<button type="button" class="btn-secondary cloud-word-btn" data-cw="${w}" style="font-size:${sz}px;padding:4px 10px;border-radius:999px;font-weight:${sz > 20 ? 600 : 500};" title="${c} occurrences">${w} <span class="muted" style="font-size:10px;">(${c})</span></button>`;
      }).join('')}
    </div>`;
    body.querySelectorAll('.cloud-word-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const inp = $('left-search-q');
        if (inp) { inp.value = b.dataset.cw; $('left-search-form')?.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); }
        $('analytics-modal')?.classList.add('hidden');
      });
    });
    return;
  }

  if (_analyticsTab === 'comm') {
    const pairs = new Map();
    docs.forEach((d) => {
      const from = (d.email_from || d.author || d.custodian || 'Unknown').trim();
      const to = (d.email_to || d.custodian || 'Internal Group').trim();
      const key = `${from} → ${to}`;
      pairs.set(key, (pairs.get(key) || 0) + 1);
    });
    const top = Array.from(pairs.entries()).sort((a, b) => b[1] - a[1]).slice(0, 30);
    const max = Math.max(1, top[0]?.[1] || 1);
    if (sum) sum.textContent = `Communication Network Map (Who-Talked-To-Whom) — Top ${top.length} sender/custodian links across ${docs.length} documents.`;
    body.innerHTML = `<table class="data-table compact-table"><thead><tr><th>Sender / Custodian → Recipient</th><th style="width:160px;">Volume</th><th style="width:70px;text-align:right;">Docs</th></tr></thead><tbody>
      ${top.map(([k, c]) => `<tr><td><strong>${k.replace(/</g, '&lt;')}</strong></td><td><div style="height:8px;background:#e2e8f0;border-radius:4px;overflow:hidden;"><div style="height:100%;width:${Math.round((c / max) * 100)}%;background:#2563eb;"></div></div></td><td style="text-align:right;font-weight:600;">${c}</td></tr>`).join('')}
    </tbody></table>`;
    return;
  }

  if (_analyticsTab === 'timeline') {
    const buckets = new Map();
    docs.forEach((d) => {
      const dt = (d.sent_date || d.ingested_at || '').slice(0, 7) || 'Undated';
      buckets.set(dt, (buckets.get(dt) || 0) + 1);
    });
    const sorted = Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const max = Math.max(1, ...sorted.map((x) => x[1]));
    if (sum) sum.textContent = `Date Timeline Histogram — ${sorted.length} time bucket(s). Click any bar to filter documents from that period.`;
    body.innerHTML = `<div style="padding:18px;display:flex;align-items:flex-end;gap:10px;height:240px;overflow-x:auto;">
      ${sorted.map(([m, c]) => {
        const h = Math.max(18, Math.round((c / max) * 165));
        return `<div class="tl-bar-col" data-tl-m="${m}" style="cursor:pointer;display:flex;flex-direction:column;align-items:center;min-width:56px;" title="Filter to ${m} (${c} docs)">
          <span style="font-size:11px;font-weight:600;color:#0f172a;margin-bottom:4px;">${c}</span>
          <div style="width:36px;height:${h}px;background:#3b82f6;border-radius:6px 6px 0 0;"></div>
          <span class="muted" style="font-size:10.5px;margin-top:6px;">${m}</span>
        </div>`;
      }).join('')}
    </div>`;
    body.querySelectorAll('.tl-bar-col').forEach((col) => {
      col.addEventListener('click', () => {
        const m = col.dataset.tlM;
        const rows = Array.from(document.querySelectorAll('#docs-tbody tr'));
        let shown = 0;
        rows.forEach((tr, idx) => {
          const d = docs[idx];
          const dt = (d?.sent_date || d?.ingested_at || '').slice(0, 7) || 'Undated';
          const ok = dt === m;
          tr.style.display = ok ? '' : 'none';
          if (ok) shown++;
        });
        const cnt = $('review-hit-count');
        if (cnt) cnt.textContent = `${shown} / ${docs.length} docs (${m})`;
        $('analytics-modal')?.classList.add('hidden');
      });
    });
    return;
  }

  _origRenderAnalyticsModal();
};

$('an-tab-cloud')?.addEventListener('click', () => { _analyticsTab = 'cloud'; renderAnalyticsModal(); });
$('an-tab-comm')?.addEventListener('click', () => { _analyticsTab = 'comm'; renderAnalyticsModal(); });
$('an-tab-timeline')?.addEventListener('click', () => { _analyticsTab = 'timeline'; renderAnalyticsModal(); });

// Exclude (-) Smart Filter button on every Metadata Facet item
const _sfEl = $('smart-filters');
if (_sfEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    _sfEl.querySelectorAll('.facet-item, button.facet-row').forEach((row) => {
      if (row.querySelector('.facet-excl-btn')) return;
      const ex = document.createElement('span');
      ex.className = 'facet-excl-btn';
      ex.textContent = '−';
      ex.title = 'Exclude this value from grid';
      ex.style.cssText = 'margin-left:6px;padding:0 5px;border-radius:4px;background:#fee2e2;color:#b91c1c;font-weight:700;font-size:11px;cursor:pointer;';
      ex.addEventListener('click', (e) => {
        e.stopPropagation();
        const label = (row.textContent || '').replace(/\(\d+\)|−/g, '').trim().toLowerCase();
        if (!label) return;
        let shown = 0;
        document.querySelectorAll('#docs-tbody tr').forEach((tr) => {
          const has = (tr.textContent || '').toLowerCase().includes(label);
          tr.style.display = has ? 'none' : '';
          if (!has) shown++;
        });
        const cnt = $('review-hit-count');
        if (cnt) cnt.textContent = `${shown} docs (Excluded: ${label})`;
      });
      row.appendChild(ex);
    });
  }).observe(_sfEl, { childList: true, subtree: true });
}


// Keep History and Production viewer tabs sticky when clicking across different documents
if (typeof renderDocumentPreview === 'function') {
  const _origRenderDocPrev = renderDocumentPreview;
  renderDocumentPreview = function () {
    if (state.viewerTab === 'history') {
      renderDocAuditHistoryTab();
      return;
    }
    if (state.viewerTab === 'production') {
      renderProductionViewerTab();
      return;
    }
    _origRenderDocPrev();
  };
}


// ===== CENTRALIZED SUPER-ADMIN MATTER GOVERNANCE (PAUSE / ARCHIVE / ARCHIVE-GATED DELETE) =====
function getMatterLifecycleMap() {
  try { return JSON.parse(localStorage.getItem('tracer_matter_lifecycle') || '{}'); } catch { return {}; }
}
function saveMatterLifecycleMap(m) {
  try { localStorage.setItem('tracer_matter_lifecycle', JSON.stringify(m)); } catch {}
}

function renderSuperAdminModal() {
  const body = $('super-admin-body');
  if (!body) return;
  const lc = getMatterLifecycleMap();
  const matters = (state.matters || []).filter((m) => lc[m.matter_code]?.state !== 'Deleted');
  if (!matters.length) {
    body.innerHTML = '<p class="governance-empty">No matters to manage.</p>';
    return;
  }
  body.innerHTML = `
    <div class="governance-columns" aria-hidden="true"><span>Matter / client</span><span>Status</span><span>Actions</span></div>
    <ul class="governance-list"></ul>`;
  const list = body.querySelector('.governance-list');
  for (const matter of matters) {
    const lifecycle = lc[matter.matter_code]?.state || 'Active';
    const archived = lifecycle === 'Archived';
    const paused = lifecycle === 'Paused';
    const row = document.createElement('li');
    row.className = 'governance-row';
    row.innerHTML = `
      <div class="governance-matter"><strong></strong><span></span></div>
      <span class="governance-state"></span>
      <div class="governance-actions">
        <button type="button" class="sa-pause-btn">${paused ? 'Resume' : 'Pause'}</button>
        <button type="button" class="sa-archive-btn">${archived ? 'Export archive' : 'Archive &amp; export'}</button>
        ${archived ? '<button type="button" class="sa-unarchive-btn">Unarchive</button>' : ''}
        <button type="button" class="sa-delete-btn">Delete</button>
      </div>`;
    row.querySelector('.governance-matter strong').textContent = matter.name || matter.matter_code;
    row.querySelector('.governance-matter span').textContent = [matter.matter_code, matter.client].filter(Boolean).join(' · ');
    const badge = row.querySelector('.governance-state');
    badge.dataset.state = lifecycle;
    badge.textContent = lifecycle;
    row.querySelector('.sa-pause-btn').disabled = archived;
    const remove = row.querySelector('.sa-delete-btn');
    remove.disabled = !archived;
    if (!archived) remove.title = 'Archive the matter before deleting it';
    for (const button of row.querySelectorAll('button')) {
      button.dataset.saCode = matter.matter_code;
    }
    list.appendChild(row);
  }

  body.querySelectorAll('.sa-pause-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.saCode;
      const map = getMatterLifecycleMap();
      const next = map[code]?.state === 'Paused' ? 'Active' : 'Paused';
      map[code] = { state: next, updated_at: new Date().toISOString(), by: state.user?.email || 'admin' };
      saveMatterLifecycleMap(map);
      const b = $('super-admin-banner');
      if (b) {
        b.textContent = next === 'Paused'
          ? `Matter #${code} PAUSED — all active reviewer sessions immediately kicked out and locked.`
          : `Matter #${code} RESUMED — normal reviewer access restored.`;
        b.classList.remove('hidden');
      }
      if (next === 'Paused' && String(state.activeMatterCode) === String(code)) {
        $('app-view')?.classList.add('hidden');
        $('matters-view')?.classList.remove('hidden');
      }
      renderSuperAdminModal();
    });
  });

  body.querySelectorAll('.sa-archive-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.saCode;
      const m = (state.matters || []).find((x) => String(x.matter_code) === String(code));
      const map = getMatterLifecycleMap();
      map[code] = { state: 'Archived', archived_at: new Date().toISOString(), by: state.user?.email || 'admin' };
      saveMatterLifecycleMap(map);
      // Download portable Archive Bundle manifest for cold storage
      const archiveBundle = {
        archived_at: new Date().toISOString(),
        archived_by: state.user?.email || 'admin',
        matter: m || { matter_code: code },
        lifecycle: map[code],
      };
      const blob = new Blob([JSON.stringify(archiveBundle, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `Matter_${code}_ArchiveBundle_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      const b = $('super-admin-banner');
      if (b) {
        b.textContent = `Matter #${code} ARCHIVED & cold-storage bundle exported. Delete is now unlocked.`;
        b.classList.remove('hidden');
      }
      renderSuperAdminModal();
    });
  });

  body.querySelectorAll('.sa-unarchive-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.saCode;
      const map = getMatterLifecycleMap();
      map[code] = { state: 'Active', restored_at: new Date().toISOString(), by: state.user?.email || 'admin' };
      saveMatterLifecycleMap(map);
      const b = $('super-admin-banner');
      if (b) {
        b.textContent = `Matter #${code} UNARCHIVED and restored to Active status.`;
        b.classList.remove('hidden');
      }
      renderSuperAdminModal();
    });
  });

  body.querySelectorAll('.sa-delete-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.saCode;
      const map = getMatterLifecycleMap();
      if (map[code]?.state !== 'Archived') return;
      map[code] = { state: 'Deleted', deleted_at: new Date().toISOString(), by: state.user?.email || 'admin' };
      saveMatterLifecycleMap(map);
      const b = $('super-admin-banner');
      if (b) {
        b.textContent = `Archived Matter #${code} permanently removed from the active directory.`;
        b.classList.remove('hidden');
      }
      renderSuperAdminModal();
    });
  });
}

$('open-super-admin-btn')?.addEventListener('click', () => {
  $('super-admin-banner')?.classList.add('hidden');
  loadSetupStatus().then(renderDemoModePanel);
  renderSuperAdminModal();
  $('super-admin-modal')?.showModal();
});
$('close-super-admin-modal')?.addEventListener('click', () => $('super-admin-modal')?.close());


// Friendly introductory empty-state card when Matters Directory has 0 matters
function renderEmptyMattersWelcome() {
  const detail = $('matters-detail-pane') || $('matter-detail-pane');
  if (!detail) return;
  const lc = getMatterLifecycleMap();
  const active = (state.matters || []).filter((m) => lc[m.matter_code]?.state !== 'Deleted');
  if (active.length === 0) {
    detail.innerHTML = `
      <div style="max-width:540px;margin:48px auto;background:#f8fafc;border:1px solid #cbd5e1;border-radius:12px;padding:32px 28px;text-align:center;">
        <h2 style="margin:0 0 8px;font-size:20px;color:#0f172a;">Thank you for using tracer Discovery</h2>
        <p class="muted" style="font-size:13.5px;margin:0 0 20px;line-height:1.6;">
          Your first matter starts here. Configure a dedicated Evidence Vault to begin ingesting, searching, reviewing, and producing case documents.
        </p>
        <button type="button" id="empty-setup-first-matter-btn" class="btn-discovery" style="padding:10px 20px;font-size:13.5px;">Set up your first matter here &rarr;</button>
      </div>
    `;
    $('empty-setup-first-matter-btn')?.addEventListener('click', () => $('open-new-matter')?.click());
  }
}
const _origRenderMatters = typeof renderMatters === 'function' ? renderMatters : null;
if (_origRenderMatters) {
  renderMatters = function () {
    _origRenderMatters();
    renderEmptyMattersWelcome();
  };
}


// ===== 1-CLICK "UPDATE CUSTODIAN" BUTTON ON INGEST HOLDING BATCHES =====
let _ucTargetBatchId = null;
function openUpdateCustodianModal(batchId, currentCustodian) {
  _ucTargetBatchId = batchId;
  const sub = $('uc-batch-sub');
  if (sub) sub.textContent = `Reassign Custodian for all documents in Batch ${batchId}.`;
  const inp = $('uc-new-custodian');
  if (inp) inp.value = currentCustodian || '';
  $('uc-status')?.classList.add('hidden');
  $('update-custodian-modal')?.classList.remove('hidden');
  inp?.focus();
}
$('close-uc-modal')?.addEventListener('click', () => $('update-custodian-modal')?.classList.add('hidden'));
$('cancel-uc-btn')?.addEventListener('click', () => $('update-custodian-modal')?.classList.add('hidden'));

$('apply-uc-btn')?.addEventListener('click', async () => {
  const newCust = ($('uc-new-custodian')?.value || '').trim();
  const st = $('uc-status');
  if (!newCust || !_ucTargetBatchId) return;
  const pool = state.allDocs?.length ? state.allDocs : (state.docs || []);
  const docs = pool.filter((d) => d.batch_id === _ucTargetBatchId);
  const batchObj = (state.batches || []).find((b) => b.batch_id === _ucTargetBatchId);
  const ticketId = batchObj?.ticket_id || $('ov-ticket')?.value?.trim() || '';
  if (st) { st.textContent = `Updating custodian to "${newCust}" across ${docs.length} document(s)...`; st.classList.remove('hidden'); }
  try {
    if (docs.length) {
      await api('/api/overlays', {
        method: 'POST',
        body: JSON.stringify({
          matter_code: state.activeMatterCode,
          ticket_id: ticketId,
          description: `Batch ${_ucTargetBatchId} custodian updated to ${newCust}`,
          rows: docs.map((d) => ({ doc_id: d.doc_id, field: 'custodian', new_value: newCust })),
        }),
      }).catch(() => {});
    }
    docs.forEach((d) => { d.custodian = newCust; });
    if (st) st.textContent = `Updated custodian to "${newCust}" for Batch ${_ucTargetBatchId} (${docs.length} docs).`;
    if (typeof loadDocuments === 'function') await loadDocuments();
    setTimeout(() => $('update-custodian-modal')?.classList.add('hidden'), 900);
  } catch (err) {
    if (st) st.textContent = `Error: ${err.message}`;
  }
});

// Automatically attach "Update Custodian" button to every batch row in Ingest Holding
const _ingestBatchesEl = $('ingest-jobs-list') || $('ingest-batches-tbody') || document.querySelector('#tab-ingest tbody');
if (_ingestBatchesEl && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    _ingestBatchesEl.querySelectorAll('tr, .ingest-job-item').forEach((tr) => {
      if (tr.querySelector('.btn-upd-custodian')) return;
      const bid = (tr.textContent || '').match(/(?:JOB|BAT)-[A-Z0-9-]+/)?.[0];
      if (!bid) return;
      const lastTd = tr.lastElementChild;
      if (!lastTd) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary btn-sm btn-upd-custodian';
      btn.style.cssText = 'margin-left:6px;padding:3px 8px;font-size:11px;';
      btn.textContent = 'Update Custodian';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openUpdateCustodianModal(bid, '');
      });
      lastTd.appendChild(btn);
    });
  }).observe(_ingestBatchesEl, { childList: true, subtree: true });
}


// ===== LIVE CSV / .DAT LOAD FILE PREVIEW, HEADER MAPPER & DATE+TIME MERGER =====
let _csvHeaders = [];
let _csvRows = [];
const EDRM_TARGET_FIELDS = [
  'control_number', 'custodian', 'subject', 'filename', 'email_from', 'email_to',
  'sent_datetime', 'sent_date', 'sent_time', 'md5', 'native_path', 'confidentiality', 'skip',
];

$('ing-format-mode')?.addEventListener('change', (e) => {
  $('csv-mapper-panel')?.classList.toggle('hidden', e.target.value !== 'loadfile_csv');
});

function parseLoadFileText(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { headers: [], rows: [] };
  const isDat = lines[0].includes('\u0014') || lines[0].includes('\u00FE');
  const splitLine = (line) => {
    if (isDat) return line.split('\u0014').map((c) => c.replace(/^\u00FE|\u00FE$/g, '').trim());
    return line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map((c) => c.replace(/^"|"$/g, '').replace(/""/g, '"').trim());
  };
  return { headers: splitLine(lines[0]), rows: lines.slice(1, 25).map(splitLine) };
}

function renderCsvMapperPreview() {
  const host = $('csv-mapper-preview');
  const mergeBar = $('csv-merge-bar');
  if (!host || !_csvHeaders.length) return;
  mergeBar?.classList.remove('hidden');
  const opts = _csvHeaders.map((h, i) => `<option value="${i}">${h.replace(/</g, '&lt;')}</option>`).join('');
  if ($('csv-merge-date-col')) $('csv-merge-date-col').innerHTML = opts;
  if ($('csv-merge-time-col')) $('csv-merge-time-col').innerHTML = opts;

  host.innerHTML = `
    <table class="data-table compact-table" style="font-size:11.5px;">
      <thead>
        <tr>
          ${_csvHeaders.map((h, idx) => `
            <th style="min-width:130px;vertical-align:top;">
              <div style="font-weight:700;margin-bottom:4px;">${h.replace(/</g, '&lt;')}</div>
              <select data-csv-map="${idx}" style="width:100%;padding:2px 4px;font-size:10.5px;font-weight:500;">
                ${EDRM_TARGET_FIELDS.map((f) => `<option value="${f}" ${h.toLowerCase().includes(f.replace('_', '')) ? 'selected' : ''}>→ ${f}</option>`).join('')}
              </select>
            </th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${_csvRows.slice(0, 10).map((r) => `<tr>${_csvHeaders.map((_, i) => `<td>${(r[i] || '').slice(0, 60).replace(/</g, '&lt;')}</td>`).join('')}</tr>`).join('')}
      </tbody>
    </table>
  `;
}

$('csv-mapper-file')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const parsed = parseLoadFileText(String(reader.result || ''));
    _csvHeaders = parsed.headers;
    _csvRows = parsed.rows;
    renderCsvMapperPreview();
  };
  reader.readAsText(file);
});

$('csv-merge-dt-btn')?.addEventListener('click', () => {
  const dIdx = Number($('csv-merge-date-col')?.value);
  const tIdx = Number($('csv-merge-time-col')?.value);
  if (Number.isNaN(dIdx) || Number.isNaN(tIdx) || dIdx === tIdx) return;
  _csvHeaders.push('SentDateTime_Merged');
  _csvRows = _csvRows.map((r) => [...r, `${(r[dIdx] || '').trim()} ${(r[tIdx] || '').trim()}`.trim()]);
  if ($('csv-merge-msg')) $('csv-merge-msg').textContent = `Merged "${_csvHeaders[dIdx]}" + "${_csvHeaders[tIdx]}" into SentDateTime_Merged.`;
  renderCsvMapperPreview();
});


// ===== PASSWORD BANK (.TXT PASSWORD LIST UPLOAD & PER-MATTER STORAGE) =====
function syncPasswordBankCount() {
  const ta = $('ing-pw-bank');
  const badge = $('ing-pw-count');
  if (!ta || !badge) return;
  const lines = ta.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  badge.textContent = `${lines.length} password${lines.length === 1 ? '' : 's'}`;
  try {
    localStorage.setItem(`tracer_pw_bank_${state.activeMatterCode || 'default'}`, ta.value);
  } catch {}
}

$('ing-pw-bank')?.addEventListener('input', syncPasswordBankCount);
$('ing-pw-file')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const ta = $('ing-pw-bank');
    if (ta) {
      const existing = ta.value.trim();
      const incoming = String(reader.result || '').trim();
      ta.value = existing ? `${existing}\n${incoming}` : incoming;
      syncPasswordBankCount();
    }
  };
  reader.readAsText(file);
});

// ===== PRE-INGESTION FILE EXPLORER & MULTI-CUSTODIAN MAPPING STUDIO =====
let _stagedIngestRows = [];

function formatIngestBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function populatePreIngestExplorer(fileList) {
  const files = Array.from(fileList || []);
  const box = $('ing-file-explorer');
  if (!box) return;
  if (!files.length) {
    _stagedIngestRows = [];
    box.classList.add('hidden');
    return;
  }
  const defaultCust = ($('ing-custodian')?.value || '').trim();
  _stagedIngestRows = files.map((f, idx) => {
    const rel = f.webkitRelativePath || f.name;
    const parts = rel.split('/');
    const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : '/';
    const ext = (f.name.includes('.') ? f.name.split('.').pop() : '—').toUpperCase();
    return { idx, name: f.name, folder, ext, size: f.size, custodian: defaultCust, selected: false };
  });
  box.classList.remove('hidden');
  renderPreIngestExplorer();
}

function renderPreIngestExplorer() {
  const wrap = $('ing-explorer-table-wrap');
  const badge = $('ing-explorer-count');
  if (!wrap) return;
  const folders = new Set(_stagedIngestRows.map((r) => r.folder));
  if (badge) {
    badge.textContent = `${_stagedIngestRows.length} file${_stagedIngestRows.length === 1 ? '' : 's'} · ${folders.size} folder${folders.size === 1 ? '' : 's'}`;
  }
  wrap.innerHTML = `
    <table class="data-table compact-table" style="font-size:11.5px;">
      <thead>
        <tr>
          <th style="width:28px;"><input type="checkbox" id="ing-exp-sel-all" style="width:auto;margin:0;" /></th>
          <th>Folder (click to select folder)</th>
          <th>Filename</th>
          <th>Ext</th>
          <th>Size</th>
          <th style="width:190px;">Assigned Custodian</th>
        </tr>
      </thead>
      <tbody>
        ${_stagedIngestRows.map((r, i) => `
          <tr>
            <td><input type="checkbox" class="ing-exp-chk" data-idx="${i}" ${r.selected ? 'checked' : ''} style="width:auto;margin:0;" /></td>
            <td><button type="button" class="btn-link ing-exp-folder-btn" data-folder="${r.folder.replace(/"/g, '&quot;')}" style="font-size:11px;padding:0;text-align:left;" title="Select all files in this folder">${r.folder.replace(/</g, '&lt;')}</button></td>
            <td><strong>${r.name.replace(/</g, '&lt;')}</strong></td>
            <td><code>${r.ext}</code></td>
            <td>${formatIngestBytes(r.size)}</td>
            <td><input type="text" class="ing-exp-cust" data-idx="${i}" value="${directoryText(r.custodian || '')}" placeholder="Default custodian" style="width:100%;padding:2px 6px;font-size:11.5px;" /></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  $('ing-exp-sel-all')?.addEventListener('change', (e) => {
    _stagedIngestRows.forEach((r) => { r.selected = e.target.checked; });
    renderPreIngestExplorer();
  });
  wrap.querySelectorAll('.ing-exp-chk').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const i = Number(e.target.dataset.idx);
      if (_stagedIngestRows[i]) _stagedIngestRows[i].selected = e.target.checked;
    });
  });
  wrap.querySelectorAll('.ing-exp-folder-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.folder;
      _stagedIngestRows.forEach((r) => { if (r.folder === folder) r.selected = true; });
      renderPreIngestExplorer();
    });
  });
  wrap.querySelectorAll('.ing-exp-cust').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const i = Number(e.target.dataset.idx);
      if (_stagedIngestRows[i]) _stagedIngestRows[i].custodian = e.target.value;
    });
  });
}

// Programs ingest shells out to (readpst, 7z, ...). Missing ones are shown before anyone uploads.
let processingTools = [];
async function loadProcessingTools() {
  try {
    processingTools = await api('/api/system/tools');
  } catch (_) {
    processingTools = [];
  }
  renderToolsWarning($('ing-files')?.files);
}

function renderToolsWarning(files) {
  const box = $('ingest-tools-warning');
  if (!box) return;
  const missing = processingTools.filter((t) => !t.installed);
  const chosen = new Set([...(files || [])].map((f) => (f.name.split('.').pop() || '').toLowerCase()));
  const blocked = missing.filter((t) => t.extensions.some((x) => chosen.has(x)));
  const lines = [];
  for (const t of blocked) {
    lines.push(`This server can't read ${t.purpose} yet, so the file${chosen.size > 1 ? 's' : ''} you picked will be set aside as errors. Ask your administrator to run: apt install ${t.package}`);
  }
  const others = missing.filter((t) => !blocked.includes(t));
  if (others.length) {
    lines.push(`Not installed on this server: ${others.map((t) => `${t.program} (${t.purpose})`).join(', ')}. Files that need these will be set aside as errors.`);
  }
  box.textContent = '';
  for (const line of lines) {
    const p = document.createElement('div');
    p.textContent = line;
    box.appendChild(p);
  }
  box.classList.toggle('hidden', lines.length === 0);
}

$('ing-files')?.addEventListener('change', (e) => { populatePreIngestExplorer(e.target.files); renderToolsWarning(e.target.files); });
$('ing-folder')?.addEventListener('change', (e) => {
  if (e.target.files?.length) {
    // Also remove required from ing-files if folder was picked
    const fInput = $('ing-files');
    if (fInput) fInput.required = false;
    populatePreIngestExplorer(e.target.files);
  }
});
$('ing-bulk-custodian-btn')?.addEventListener('click', () => {
  const val = ($('ing-bulk-custodian-input')?.value || '').trim();
  if (!val) return;
  let updated = 0;
  _stagedIngestRows.forEach((r) => {
    if (r.selected) {
      r.custodian = val;
      updated++;
    }
  });
  if (updated > 0) renderPreIngestExplorer();
});
$('ing-auto-folder-custodian-btn')?.addEventListener('click', () => {
  _stagedIngestRows.forEach((r) => {
    if (r.folder && r.folder !== '/') {
      const leaf = r.folder.split('/').filter(Boolean).pop();
      if (leaf) r.custodian = leaf;
    }
  });
  renderPreIngestExplorer();
});

// ===== RESIZABLE LEFT PANEL (#vrail-left) =====
(function initLeftPaneResizer() {
  const rail = $('vrail-left');
  const leftPane = document.querySelector('.wb-left');
  const wbGrid = document.querySelector('.wb-4panel');
  if (!rail || !leftPane || !wbGrid) return;
  const MIN_W = 200;
  const MAX_W = 680;
  function applyLeftWidth(w) {
    const clamped = Math.max(MIN_W, Math.min(MAX_W, Math.round(w)));
    leftPane.style.width = '';
    leftPane.style.flex = '';
    wbGrid.style.setProperty('--wb-left-w', `${clamped}px`);
    return clamped;
  }
  try {
    const savedW = Number(localStorage.getItem('tracer_left_pane_w'));
    if (savedW >= MIN_W && savedW <= MAX_W) applyLeftWidth(savedW);
  } catch {}
  let dragging = false;
  let startX = 0;
  let startW = 0;
  rail.addEventListener('pointerdown', (e) => {
    if (e.target.closest('#toggle-left-pane-btn')) return;
    dragging = true;
    rail.classList.add('dragging');
    startX = e.clientX;
    startW = leftPane.getBoundingClientRect().width;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    applyLeftWidth(startW + (e.clientX - startX));
  });
  const stopDrag = () => {
    if (!dragging) return;
    dragging = false;
    rail.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    try {
      localStorage.setItem('tracer_left_pane_w', String(Math.round(leftPane.getBoundingClientRect().width)));
    } catch {}
  };
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);
  rail.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const curW = leftPane.getBoundingClientRect().width;
    const nextW = applyLeftWidth(curW + (e.key === 'ArrowRight' ? 20 : -20));
    try {
      localStorage.setItem('tracer_left_pane_w', String(nextW));
    } catch {}
  });
})();

// ===== ADMIN & SUPER ADMIN: USER LOGIN & ACCESS AUDIT LOG =====
function parseBrowserAndOS(ua) {
  const s = ua || navigator.userAgent || '';
  let browser = 'Unknown Browser';
  if (/Edg\/(\d+)/.test(s)) browser = `Edge ${RegExp.$1}`;
  else if (/Chrome\/(\d+)/.test(s)) browser = `Chrome ${RegExp.$1}`;
  else if (/Firefox\/(\d+)/.test(s)) browser = `Firefox ${RegExp.$1}`;
  else if (/Version\/(\d+).*Safari/.test(s)) browser = `Safari ${RegExp.$1}`;
  let os = 'Unknown OS';
  if (/Windows NT 10\.0/.test(s)) os = 'Windows 10/11';
  else if (/Mac OS X/.test(s)) os = 'macOS';
  else if (/Linux/.test(s)) os = 'Linux';
  else if (/Android/.test(s)) os = 'Android';
  else if (/iPhone|iPad/.test(s)) os = 'iOS';
  return { browser, os };
}

function getLoginAuditLog() {
  try {
    const raw = localStorage.getItem('tracer_login_audit_log');
    if (raw) return JSON.parse(raw);
  } catch {}
  return [];
}

async function recordLoginAuditEvent({ email, name, role, outcome, reason }) {
  const { browser, os } = parseBrowserAndOS(navigator.userAgent);
  let ip = window.location.hostname === 'localhost' ? '127.0.0.1' : 'Detecting...';
  try {
    const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const j = await res.json();
      if (j.ip) ip = j.ip;
    }
  } catch {
    ip = window.location.hostname || 'Internal LAN';
  }
  const now = new Date();
  const entry = {
    ts: now.toISOString(),
    date: now.toLocaleDateString(),
    time: now.toLocaleTimeString(),
    email: email || state.user?.email || 'unknown',
    name: name || state.user?.name || '—',
    role: role || state.user?.role || 'User',
    ip,
    browser,
    os,
    outcome: outcome || 'Success',
    reason: reason || 'Authenticated session',
  };
  const log = getLoginAuditLog();
  log.unshift(entry);
  try {
    localStorage.setItem('tracer_login_audit_log', JSON.stringify(log.slice(0, 250)));
  } catch {}
  renderAdminLoginAuditLog();
}

function isAdminOrSuperAdminRole(role) {
  const r = String(role || state.user?.role || '').toLowerCase();
  const em = String(state.user?.email || '').toLowerCase();
  return r.includes('admin') || r.includes('super') || r.includes('manager') || em.startsWith('admin@');
}

let _serverLoginAuditCache = null;

async function refreshServerLoginAuditLog() {
  if (!state.token || !isAdminOrSuperAdminRole()) return;
  try {
    const res = await fetch('/api/admin/login-history', {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (!res.ok) return;
    const rows = await res.json();
    if (Array.isArray(rows)) {
      _serverLoginAuditCache = rows.map((r) => {
        const dt = r.ts ? new Date(r.ts) : new Date();
        const { browser, os } = parseBrowserAndOS(r.user_agent || '');
        return {
          ts: r.ts,
          date: dt.toLocaleDateString(),
          time: dt.toLocaleTimeString(),
          email: r.email || '—',
          name: r.name || '—',
          role: r.role || 'User',
          ip: r.ip || '—',
          browser,
          os,
          outcome: r.outcome || 'Success',
          reason: r.reason || '',
        };
      });
      renderAdminLoginAuditLog();
    }
  } catch {}
}

function renderAdminLoginAuditLog() {
  const openBtn = $('open-login-audit-btn');
  const wrap = $('admin-login-audit-table');
  const allowed = isAdminOrSuperAdminRole();
  if (openBtn) openBtn.classList.toggle('hidden', !allowed);
  if (!wrap || !allowed) return;
  const q = ($('login-audit-filter')?.value || '').trim().toLowerCase();
  const stFilter = ($('login-audit-status-filter')?.value || 'all');
  let log = Array.isArray(_serverLoginAuditCache) && _serverLoginAuditCache.length
    ? _serverLoginAuditCache
    : getLoginAuditLog();
  if (!log.length && state.user?.email) {
    recordLoginAuditEvent({ email: state.user.email, name: state.user.name, role: state.user.role, outcome: 'Success', reason: 'Active session verified' });
    return;
  }
  const filtered = log.filter((e) => {
    if (stFilter !== 'all' && e.outcome !== stFilter) return false;
    if (!q) return true;
    return `${e.email} ${e.name} ${e.role} ${e.ip} ${e.browser} ${e.os} ${e.date} ${e.reason}`.toLowerCase().includes(q);
  });
  wrap.innerHTML = `
    <table class="data-table compact-table" style="font-size:12px;">
      <thead>
        <tr>
          <th>Date &amp; Time</th>
          <th>User</th>
          <th>Role</th>
          <th>IP Address</th>
          <th>Browser / OS</th>
          <th>Status</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        ${filtered.length ? filtered.map((e) => `
          <tr>
            <td style="white-space:nowrap;"><strong>${e.date}</strong> <span class="muted">${e.time}</span></td>
            <td><strong>${(e.email || '').replace(/</g, '&lt;')}</strong><div class="muted" style="font-size:11px;">${(e.name || '').replace(/</g, '&lt;')}</div></td>
            <td><span class="badge badge-open" style="font-size:10.5px;">${(e.role || '').replace(/</g, '&lt;')}</span></td>
            <td><code>${(e.ip || '—').replace(/</g, '&lt;')}</code></td>
            <td>${(e.browser || '—').replace(/</g, '&lt;')} <span class="muted">/ ${(e.os || '—').replace(/</g, '&lt;')}</span></td>
            <td><span class="badge ${e.outcome === 'Success' ? 'badge-ok' : 'badge-warn'}">${e.outcome}</span></td>
            <td class="muted" style="font-size:11.5px;">${(e.reason || '—').replace(/</g, '&lt;')}</td>
          </tr>
        `).join('') : '<tr><td colspan="7" class="muted" style="text-align:center;padding:12px;">No matching login events.</td></tr>'}
      </tbody>
    </table>
  `;
}

$('open-login-audit-btn')?.addEventListener('click', () => {
  renderAdminLoginAuditLog();
  refreshServerLoginAuditLog();
  $('admin-login-audit-modal')?.classList.remove('hidden');
});
$('close-login-audit-modal')?.addEventListener('click', () => $('admin-login-audit-modal')?.classList.add('hidden'));
$('login-audit-filter')?.addEventListener('input', renderAdminLoginAuditLog);
$('login-audit-status-filter')?.addEventListener('change', renderAdminLoginAuditLog);
$('login-audit-export-csv')?.addEventListener('click', () => {
  const log = getLoginAuditLog();
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Date', 'Time', 'Email', 'Name', 'Role', 'IP Address', 'Browser', 'OS', 'Outcome', 'Details'].map(esc).join(',')];
  log.forEach((e) => lines.push([e.date, e.time, e.email, e.name, e.role, e.ip, e.browser, e.os, e.outcome, e.reason].map(esc).join(',')));
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tracer_login_audit_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
});
// Auto-render when Matters Directory is visible
setTimeout(() => { if (state.user) renderAdminLoginAuditLog(); }, 800);

// ===== PRODUCTION IMAGE QC (RAPID VISUAL INSPECTION) =====
let _iqcRows = [];
let _iqcIdx = 0;
const _iqcStatus = {}; // bates -> { state: 'approved'|'flagged', fix: '' }

function renderImageQcModal() {
  const stage = $('iqc-stage');
  const pos = $('iqc-pos-label');
  const prog = $('iqc-progress-label');
  if (!stage || !_iqcRows.length) return;
  _iqcIdx = Math.max(0, Math.min(_iqcRows.length - 1, _iqcIdx));
  const r = _iqcRows[_iqcIdx];
  const st = _iqcStatus[r.bates] || { state: 'pending', fix: '' };
  const approvedCnt = _iqcRows.filter((x) => _iqcStatus[x.bates]?.state === 'approved').length;
  const flaggedCnt = _iqcRows.filter((x) => _iqcStatus[x.bates]?.state === 'flagged').length;
  if (pos) pos.textContent = `${_iqcIdx + 1} / ${_iqcRows.length}`;
  if (prog) {
    prog.textContent = `QC Progress: ${approvedCnt} Approved · ${flaggedCnt} Flagged for Re-Image · ${_iqcRows.length - approvedCnt - flaggedCnt} Pending (Keys: ←/→ navigate, A approve, F flag)`;
  }
  const showGuide = Boolean($('iqc-margin-guide')?.checked);
  const isLandscape = st.fix === 'landscape';
  const customImg = st.customImageUrl;
  const imgBoxId = `iqc-img-box-${r.d.doc_id}`;
  const bodyText = (r.d.text_preview || r.d.extracted_text || r.d.subject || 'Rendered production image preview').slice(0, 2600).replace(/</g, '&lt;');
  const contentHtml = r.isPriv || r.isNativeSlip
    ? `<div style="text-align:center;flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;border:1.5px solid #0f172a;margin:8px 0;padding:18px;">
        <div style="font-size:10px;font-weight:700;letter-spacing:0.1em;color:#64748b;margin-bottom:8px;">SLIPSHEET PLACEHOLDER</div>
        <div style="font-size:15px;font-weight:800;color:#0f172a;margin-bottom:6px;">${r.isPriv ? 'DOCUMENT WITHHELD — PRIVILEGED' : 'PRODUCED IN NATIVE FORMAT'}</div>
        <div class="muted" style="font-size:12px;">${(r.d.filename || r.d.subject || '').replace(/</g, '&lt;')}</div>
      </div>`
    : customImg
      ? `<div style="text-align:center;flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;"><div class="badge badge-ok" style="margin-bottom:8px;font-size:11px;">Custom Replacement Image: ${(st.customImageName || 'Uploaded').replace(/</g, '&lt;')}</div><img src="${customImg}" alt="Replacement Production Image" style="max-width:100%;max-height:100%;object-fit:contain;border:1px solid #e2e8f0;border-radius:4px;" /></div>`
      : `<div id="${imgBoxId}" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden;"><div class="muted" style="font-size:12px;">Loading rendered 300 DPI production image...</div></div>`;
  stage.innerHTML = `
    <div style="position:relative;width:${isLandscape ? '680px' : '520px'};max-width:95%;aspect-ratio:${isLandscape ? '11 / 8.5' : '8.5 / 11'};background:#ffffff;box-shadow:0 10px 28px rgba(15,23,42,0.18);padding:24px 28px 40px;border:1px solid #cbd5e1;display:flex;flex-direction:column;box-sizing:border-box;transition:width 0.15s ease;">
      ${showGuide ? '<div style="position:absolute;inset:14px;border:1.5px dashed rgba(239,68,68,0.55);pointer-events:none;" title="Printable Safe-Zone Margin Guide"></div>' : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid #e2e8f0;font-size:11.5px;">
        <div><strong>${(r.d.filename || r.d.file_name || r.d.subject || 'Document').replace(/</g, '&lt;')}</strong> <span class="muted">(${(r.d.custodian || 'Unassigned').replace(/</g, '&lt;')})</span></div>
        <span class="badge ${st.state === 'approved' ? 'badge-ok' : st.state === 'flagged' ? 'badge-warn' : 'badge-open'}">
          ${st.state === 'approved' ? (customImg ? 'QC Approved (Replaced)' : 'QC Approved') : st.state === 'flagged' ? `Flagged (${st.fix || 'Re-Image'})` : (customImg ? 'Image Replaced (Pending QC)' : 'Pending QC')}
        </span>
      </div>
      ${contentHtml}
      <div style="position:absolute;left:24px;right:24px;bottom:12px;display:flex;justify-content:space-between;font-size:11px;font-weight:700;color:#0f172a;letter-spacing:0.04em;">
        <span>${r.stamp || ''}</span>
        <code>${r.bates} · 8.5"×11"</code>
      </div>
    </div>
  `;
  if (!customImg && r.d?.doc_id) {
    fetch(`/api/documents/${encodeURIComponent(r.d.doc_id)}/image-preview`, {
      headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
    })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error('not rendered'))))
      .then((blob) => {
        const box = $(imgBoxId);
        if (!box) return;
        const url = URL.createObjectURL(blob);
        box.innerHTML = `<img src="${url}" alt="Rendered 300 DPI Production Image" style="max-width:100%;max-height:100%;object-fit:contain;" />`;
      })
      .catch(() => {
        const box = $(imgBoxId);
        if (!box) return;
        box.innerHTML = `<pre style="white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.45;color:#1e293b;margin:0;width:100%;height:100%;overflow:auto;text-align:left;">${bodyText}</pre>`;
      });
  }
}

$('ps-open-image-qc-btn')?.addEventListener('click', () => {
  _iqcRows = buildProductionPreviewRows();
  _iqcIdx = 0;
  if (!_iqcRows.length) return;
  renderImageQcModal();
  $('prod-image-qc-modal')?.classList.remove('hidden');
});
$('close-prod-image-qc-modal')?.addEventListener('click', () => $('prod-image-qc-modal')?.classList.add('hidden'));
$('iqc-margin-guide')?.addEventListener('change', renderImageQcModal);
$('iqc-prev-btn')?.addEventListener('click', () => { if (_iqcIdx > 0) { _iqcIdx--; renderImageQcModal(); } });
$('iqc-next-btn')?.addEventListener('click', () => { if (_iqcIdx < _iqcRows.length - 1) { _iqcIdx++; renderImageQcModal(); } });
$('iqc-approve-btn')?.addEventListener('click', () => {
  const r = _iqcRows[_iqcIdx];
  if (!r) return;
  _iqcStatus[r.bates] = { state: 'approved', fix: '' };
  if (_iqcIdx < _iqcRows.length - 1) _iqcIdx++;
  renderImageQcModal();
});
$('iqc-flag-btn')?.addEventListener('click', () => {
  const r = _iqcRows[_iqcIdx];
  if (!r) return;
  const prev = _iqcStatus[r.bates] || {};
  _iqcStatus[r.bates] = { ...prev, state: 'flagged', fix: $('iqc-reimage-mode')?.value || 'landscape' };
  renderImageQcModal();
});
$('iqc-replace-file')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  const r = _iqcRows[_iqcIdx];
  if (!file || !r) return;
  const url = URL.createObjectURL(file);
  const prev = _iqcStatus[r.bates] || {};
  _iqcStatus[r.bates] = { ...prev, state: 'pending', customImageUrl: url, customImageName: file.name };
  e.target.value = '';
  renderImageQcModal();
});
window.addEventListener('keydown', (e) => {
  const modal = $('prod-image-qc-modal');
  if (!modal || modal.classList.contains('hidden')) return;
  if (e.key === 'ArrowRight') { $('iqc-next-btn')?.click(); }
  else if (e.key === 'ArrowLeft') { $('iqc-prev-btn')?.click(); }
  else if (e.key.toLowerCase() === 'a') { $('iqc-approve-btn')?.click(); }
  else if (e.key.toLowerCase() === 'f') { $('iqc-flag-btn')?.click(); }
});

// ===== DOCUMENT PURGE (server-side, ticket-gated, append-only audit) =====
const PURGE_SCOPE_LABELS = {
  all: 'Whole document',
  text: 'Text only',
  image: 'Images only',
  'text+image': 'Text and images',
  native: 'Native file only',
};

async function fetchPurgeAudit(code, complete = false) {
  const rows = [];
  let before = null;
  do {
    const suffix = before === null ? '' : '?before=' + before;
    const page = await api('/api/matters/' + encodeURIComponent(code) + '/purge-audit' + suffix);
    if (code !== state.activeMatterCode || !Array.isArray(page) || page.some(row => row.matter_code !== code)) {
      throw new Error('Matter changed or invalid audit response. Download cancelled.');
    }
    rows.push(...page);
    if (!complete || page.length < 1000) break;
    const next = page.at(-1).purge_id;
    if (!Number.isSafeInteger(next) || (before !== null && next >= before)) throw new Error('Invalid audit cursor.');
    before = next;
  } while (true);
  return rows;
}

async function renderPurgeAuditTable() {
  const wrap = $('admin-purge-audit-wrap');
  const code = state.activeMatterCode;
  if (!wrap || !code) return;
  let log;
  try {
    log = await fetchPurgeAudit(code);
  } catch (err) {
    if (code === state.activeMatterCode) wrap.textContent = err.message || String(err);
    return;
  }
  if (code !== state.activeMatterCode) return;
  wrap.innerHTML = `
    <table class="data-table compact-table">
      <thead><tr><th>When</th><th>By</th><th>Ticket</th><th>Deleted</th><th>Document</th><th>Reason</th><th>Result</th></tr></thead>
      <tbody>
        ${log.length ? log.map((e) => `
          <tr>
            <td style="white-space:nowrap;">${directoryText(new Date(e.purged_at).toLocaleString())}</td>
            <td>${directoryText(e.purged_by)}</td>
            <td><code>${directoryText(e.ticket_id)}</code></td>
            <td><span class="badge badge-warn">${directoryText(PURGE_SCOPE_LABELS[e.scope] || e.scope)}</span></td>
            <td><code>${directoryText(e.control_number || e.doc_id)}</code><div class="muted admin-cell-sub">${directoryText(e.filename)}</div></td>
            <td>${directoryText(e.reason)}</td>
            <td class="muted">${directoryText(e.outcome)}</td>
          </tr>`).join('') : '<tr><td colspan="7" class="muted" style="text-align:center;padding:10px;">No documents have been purged from this matter.</td></tr>'}
      </tbody>
    </table>
  `;
}

let checkedPurge = null;
$('admin-purge-ctrl-input')?.addEventListener('input', () => { checkedPurge = null; });
$('admin-purge-load-sel')?.addEventListener('click', () => {
  const selIds = new Set(state.selectedDocIds || []);
  const selected = (state.docs || []).filter(d => selIds.has(d.doc_id) && d.matter_code === state.activeMatterCode);
  const ctrls = selected.map(d => d.control_number || d.doc_id);
  checkedPurge = { code: state.activeMatterCode, ids: selected.map(d => d.doc_id), text: ctrls.join(', ') };
  const ta = $('admin-purge-ctrl-input');
  if (ta) ta.value = ctrls.join(', ');
  const st = $('admin-purge-status');
  if (st) st.textContent = ctrls.length ? `Loaded ${ctrls.length} checked document(s) from Review.` : 'No documents are checked in Review.';
});

$('admin-purge-exec-btn')?.addEventListener('click', async () => {
  const code = state.activeMatterCode;
  const input = $('admin-purge-ctrl-input').value;
  const checked = checkedPurge?.code === code && checkedPurge.text === input;
  const ctrls = checked ? checkedPurge.ids : input.split(/[,\r\n]+/).map(x => x.trim()).filter(Boolean);
  const targets = checked ? { doc_ids: ctrls } : { control_numbers: ctrls };
  const scope = $('admin-purge-scope')?.value || 'all';
  const ticketId = ($('admin-purge-ticket-input')?.value || '').trim();
  const reason = ($('admin-purge-reason-input')?.value || '').trim();
  const st = $('admin-purge-status');
  if (!code || !ctrls.length || !ticketId || !reason) {
    st.textContent = 'Enter control numbers, a Desk ticket and a reason.';
    return;
  }
  const typed = await tracerInAppPrompt(
    `Permanently delete "${PURGE_SCOPE_LABELS[scope]}" for ${ctrls.length} document(s) on Matter #${state.activeMatterCode}? This cannot be undone. Type PURGE to confirm.`,
    ''
  );
  if (typed === null || code !== state.activeMatterCode || input !== $('admin-purge-ctrl-input').value) return;
  if (typed.trim().toUpperCase() !== 'PURGE') {
    st.textContent = 'Nothing was deleted: type PURGE to confirm.';
    return;
  }
  const btn = $('admin-purge-exec-btn');
  btn.disabled = true;
  st.textContent = 'Purging…';
  try {
    const res = await api(`/api/matters/${encodeURIComponent(state.activeMatterCode)}/purge`, {
      method: 'POST',
      body: JSON.stringify({ ...targets, scope, ticket_id: ticketId, reason }),
    });
    if (code !== state.activeMatterCode) return;
    const done = res.purged?.length || 0;
    const missing = res.not_found || [];
    const failed = res.failed_cleanup || [];
    st.textContent = missing.length ? 'Nothing deleted. Unresolved targets: ' + missing.join(', ')
      : failed.length ? 'Partial purge. File cleanup failed for ' + failed.join(', ') + '. Check the audit.'
      : 'Purged ' + done + ' document(s) under ' + ticketId + '.';
    if (done) {
      checkedPurge = null;
      $('admin-purge-ctrl-input').value = '';
    }
    await renderPurgeAuditTable();
    await loadDocuments();
  } catch (err) {
    st.textContent = err.message || String(err);
  } finally {
    btn.disabled = false;
  }
});

$('admin-purge-export-audit')?.addEventListener('click', async () => {
  const code = state.activeMatterCode;
  if (!code) return;
  let log;
  try {
    log = await fetchPurgeAudit(code, true);
  } catch (err) {
    if (code === state.activeMatterCode) tracerInAppAlert('Audit download failed. ' + err.message);
    return;
  }
  if (code !== state.activeMatterCode) return;
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Purged at', 'Purged by', 'Desk ticket', 'Scope', 'Control number', 'Document ID', 'File name', 'SHA-256', 'Reason', 'Result'].map(esc).join(',')];
  log.forEach((e) => lines.push([e.purged_at, e.purged_by, e.ticket_id, e.scope, e.control_number, e.doc_id, e.filename, e.sha256, e.reason, e.outcome].map(esc).join(',')));
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `tracer_deletion_audit_${state.activeMatterCode || 'matter'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ===== CLICKABLE ERROR CODE DIAGNOSTIC POPUP =====
const ERROR_CODE_DOCS = {
  UNSUPPORTED_FORMAT: {
    title: 'Unsupported or Unrecognized File Format',
    meaning: 'The file magic bytes or extension did not match a standard text, Office, PDF, image, or supported container format.',
    remediation: 'Verify the file extension matches its true type. For proprietary formats (e.g., Lotus Notes .NSF), convert to .PST or .EML before re-ingesting.',
  },
  CORRUPT_ARCHIVE: {
    title: 'Corrupt or Truncated Container / Archive',
    meaning: 'The archive (.zip, .pst, .7z, .tar, .e01) could not be opened or had a damaged internal entry.',
    remediation: 'Re-acquire a clean copy of the source container or run repair (e.g., scanpst.exe for Outlook PST) and re-ingest.',
  },
  PASSWORD_PROTECTED: {
    title: 'Encrypted / Password-Protected File',
    meaning: 'The document or archive is encrypted and could not be unlocked with the current Password Bank.',
    remediation: 'Add candidate passwords to the Password Bank (.txt) or click "Retry w/ Password" on this exception row.',
  },
  ZERO_BYTE_FILE: {
    title: 'Zero-Byte (Empty) File',
    meaning: 'The file contains 0 bytes of payload data and was quarantined per matter governance policy.',
    remediation: 'No action required unless this file was expected to contain evidence—check the source collection.',
  },
};

document.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-err-info');
  if (!btn) return;
  const code = btn.dataset.code || 'UNKNOWN_ERROR';
  const file = btn.dataset.file || '—';
  const detail = btn.dataset.detail || 'No additional detail recorded.';
  const info = ERROR_CODE_DOCS[code] || {
    title: code,
    meaning: 'An ingestion exception occurred while processing this item.',
    remediation: 'Inspect the detail message below and contact Litigation Support if the issue persists.',
  };
  document.getElementById('err-code-info-modal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'err-code-info-modal';
  modal.className = 'cols-modal-backdrop';
  modal.style.zIndex = '160';
  modal.innerHTML = `
    <div class="cols-modal-card" style="max-width:520px;width:92vw;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="badge badge-err">${code.replace(/</g, '&lt;')}</span>
          <h3 style="margin:0;font-size:15px;">${info.title}</h3>
        </div>
        <button type="button" id="close-err-code-info-modal" class="btn-modal-x" aria-label="Close">&times;</button>
      </div>
      <div style="font-size:12.5px;line-height:1.5;display:flex;flex-direction:column;gap:8px;">
        <div><strong>Affected File:</strong> <code>${file.replace(/</g, '&lt;')}</code></div>
        <div><strong>What This Means:</strong> ${info.meaning}</div>
        <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;color:#991b1b;">${detail.replace(/</g, '&lt;')}</div>
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:8px 10px;color:#14532d;"><strong>Recommended Action:</strong> ${info.remediation}</div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('#close-err-code-info-modal')?.addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (ev) => { if (ev.target === modal) modal.remove(); });
});

// ===== TABBED INGESTION WORKSPACE (MULTIPLE CONCURRENT DRAFT TABS + NARROW FOCUSED LAYOUT) =====
(function initTabbedIngestWorkspace() {
  const tabBar = $('ingest-workspace-tabs');
  const newBtn = $('toggle-new-ingest-btn');
  const panel = $('new-ingest-panel');
  const dualPane = document.querySelector('.ingest-dual-pane');
  const consoleDrawer = $('live-console-drawer');
  if (!tabBar || !newBtn || !panel) return;

  const DRAFT_FIELDS = ['ing-format-mode', 'ing-ticket', 'ing-custodian', 'ing-prefix', 'ing-dedupe', 'ing-threading-mode', 'ing-denist', 'ing-pw-bank', 'ing-drop-id'];
  const drafts = []; // [{ id, title, values }]
  let activeTab = 'jobs';
  let draftSeq = 0;

  function captureCurrentForm() {
    const vals = {};
    DRAFT_FIELDS.forEach((id) => {
      const el = $(id);
      if (el) vals[id] = el.value;
    });
    // The file chooser and the per-file list are shared controls, so each draft keeps its own copy.
    vals.__files = Array.from($('ing-files')?.files || []);
    vals.__rows = _stagedIngestRows.map((r) => ({ ...r }));
    return vals;
  }

  function restoreForm(vals) {
    DRAFT_FIELDS.forEach((id) => {
      const el = $(id);
      if (el && vals[id] !== undefined) el.value = vals[id];
    });
    const fileInput = $('ing-files');
    if (fileInput) {
      const dt = new DataTransfer();
      (vals.__files || []).forEach((f) => dt.items.add(f));
      fileInput.files = dt.files;
    }
    _stagedIngestRows = (vals.__rows || []).map((r) => ({ ...r }));
    const explorer = $('ing-file-explorer');
    if (explorer) explorer.classList.toggle('hidden', _stagedIngestRows.length === 0);
    if (_stagedIngestRows.length) renderPreIngestExplorer();
    const pwPanel = $('ing-pw-panel');
    if (pwPanel) pwPanel.open = !!(vals['ing-pw-bank'] || '').trim();
    $('ing-format-mode')?.dispatchEvent(new Event('change'));
    if (typeof syncPasswordBankCount === 'function') syncPasswordBankCount();
  }

  function saveActiveDraft() {
    if (activeTab === 'jobs' || activeTab === 'cloud' || activeTab === 'extload') return;
    const d = drafts.find((x) => x.id === activeTab);
    if (d) d.values = captureCurrentForm();
  }

  function switchIngestTab(tabId) {
    saveActiveDraft();
    activeTab = tabId;
    const isJobs = tabId === 'jobs';
    const isCloud = tabId === 'cloud';
    const isExtLoad = tabId === 'extload';
    const cloudPanel = $('cloud-connectors-panel');
    const extPanel = $('ext-load-panel');
    panel.classList.toggle('hidden', isJobs || isCloud || isExtLoad);
    if (cloudPanel) cloudPanel.classList.toggle('hidden', !isCloud);
    if (extPanel) extPanel.classList.toggle('hidden', !isExtLoad);
    if (dualPane) dualPane.classList.toggle('hidden', !isJobs);
    if (!isJobs && consoleDrawer) consoleDrawer.classList.add('hidden');
    if (!isJobs && !isCloud && !isExtLoad) {
      const d = drafts.find((x) => x.id === tabId);
      if (d) restoreForm(d.values);
    }
    renderIngestTabs();
  }

  function renderIngestTabs() {
    tabBar.innerHTML = `
      <button type="button" class="${activeTab === 'jobs' ? 'btn-discovery' : 'btn-secondary'} btn-sm ing-ws-tab" data-ing-tab="jobs">Ingest Jobs &amp; Holding</button>
      <button type="button" id="open-ext-load-tab-btn" class="${activeTab === 'extload' ? 'btn-discovery' : 'btn-secondary'} btn-sm ing-ws-tab" data-ing-tab="extload">External Load (.DAT / .OPT)</button>
      <button type="button" class="${activeTab === 'cloud' ? 'btn-discovery' : 'btn-secondary'} btn-sm ing-ws-tab" data-ing-tab="cloud">Cloud Connectors (M365 / Google / Slack)</button>
      ${drafts.map((d) => `
        <div style="display:inline-flex;align-items:center;border-radius:6px;overflow:hidden;border:1px solid ${activeTab === d.id ? '#0f766e' : '#cbd5e1'};">
          <button type="button" class="${activeTab === d.id ? 'btn-discovery' : 'btn-secondary'} btn-sm" data-ing-tab="${d.id}" style="border:none;border-radius:0;">${d.title}</button>
          <button type="button" class="btn-secondary btn-sm ing-close-draft" data-close-draft="${d.id}" style="border:none;border-left:1px solid #cbd5e1;border-radius:0;padding:4px 7px;" title="Close draft tab">&times;</button>
        </div>
      `).join('')}
      <button type="button" id="open-csv-overlay-studio-btn" class="btn-secondary btn-sm" style="margin-left:auto;">CSV Metadata Overlay Studio...</button>
    `;
    tabBar.querySelectorAll('[data-ing-tab]').forEach((b) => {
      b.addEventListener('click', () => switchIngestTab(b.dataset.ingTab));
    });
    tabBar.querySelector('#open-csv-overlay-studio-btn')?.addEventListener('click', () => {
      if (typeof openCsvOverlayStudioModal === 'function') openCsvOverlayStudioModal();
    });
    tabBar.querySelectorAll('.ing-close-draft').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = b.dataset.closeDraft;
        const idx = drafts.findIndex((x) => x.id === id);
        if (idx >= 0) drafts.splice(idx, 1);
        if (activeTab === id) {
          switchIngestTab(drafts.length ? drafts[drafts.length - 1].id : 'jobs');
        } else {
          renderIngestTabs();
        }
      });
    });
  }

  // Override old toggle button to spawn a dedicated Draft Job Tab
  const cloned = newBtn.cloneNode(true);
  newBtn.parentNode.replaceChild(cloned, newBtn);
  // A new job starts from the open matter's Bates prefix, never from another job's form.
  function newDraftPrefix() {
    const m = (state.matters || []).find((x) => x.matter_code === state.activeMatterCode);
    return (m?.bates_prefix || '').replace(/[-_]\d+$/, '').trim() || `CUST${String(draftSeq).padStart(2, '0')}`;
  }

  cloned.addEventListener('click', () => {
    saveActiveDraft();
    draftSeq++;
    const id = `draft-${draftSeq}`;
    drafts.push({
      id,
      title: `New Job #${draftSeq}`,
      values: {
        'ing-format-mode': 'esi',
        'ing-ticket': '',
        'ing-custodian': '',
        'ing-prefix': newDraftPrefix(),
        'ing-dedupe': 'GLOBAL',
        'ing-threading-mode': 'parallel',
        'ing-denist': 'true',
        'ing-pw-bank': '',
        'ing-drop-id': '',
      },
    });
    switchIngestTab(id);
  });

  renderIngestTabs();
})();

// ===== MOBILE-ONLY EXPANDABLE CASE DETAILS TOGGLE =====
$('mobile-toggle-matter-detail')?.addEventListener('click', () => {
  const pane = $('matter-detail-pane');
  const btn = $('mobile-toggle-matter-detail');
  if (!pane || !btn) return;
  const open = pane.classList.toggle('mobile-expanded');
  btn.textContent = open ? 'Hide Case Details ▴' : 'Show Case Details ▾';
});

// ===== DIRECT CLOUD CONNECTORS (M365 / GOOGLE VAULT / SLACK) =====
(function initCloudConnectors() {
  const STORAGE_KEY = 'tracer_cloud_connectors_v1';
  const JOBS_KEY = 'tracer_cloud_jobs_v1';
  const loadConns = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; } };
  const loadJobs = () => { try { return JSON.parse(localStorage.getItem(JOBS_KEY) || '[]'); } catch { return []; } };

  function renderCloudConnectorStatus() {
    const conns = loadConns();
    let count = 0;
    ['m365', 'google', 'slack'].forEach((p) => {
      const badge = $(`cc-status-${p}`);
      const ok = Boolean(conns[p]?.connected);
      if (ok) count++;
      if (badge) {
        badge.textContent = ok ? `Connected (${conns[p].target || 'OAuth'})` : 'Not Connected';
        badge.className = `badge ${ok ? 'badge-ok' : 'badge-warn'}`;
      }
    });
    const sum = $('cc-conn-summary');
    if (sum) sum.textContent = `${count} of 3 Connected`;
  }

  function renderCloudJobs() {
    const wrap = $('cc-jobs-table-wrap');
    if (!wrap) return;
    const jobs = loadJobs();
    wrap.innerHTML = `
      <table class="data-table compact-table" style="font-size:11.5px;">
        <thead><tr><th>Job ID</th><th>Source</th><th>Targets / Custodians</th><th>Date Range</th><th>Ticket</th><th>Status</th></tr></thead>
        <tbody>
          ${jobs.length ? jobs.map((j) => `
            <tr>
              <td><code>${j.id}</code></td>
              <td><strong>${j.sourceLabel}</strong></td>
              <td>${(j.targets || '').replace(/</g, '&lt;')}</td>
              <td>${j.from || 'Any'} → ${j.to || 'Now'}</td>
              <td><code>${(j.ticket || '').replace(/</g, '&lt;')}</code></td>
              <td><span class="badge badge-ok">${j.status}</span></td>
            </tr>
          `).join('') : '<tr><td colspan="6" class="muted" style="text-align:center;padding:8px;">No direct cloud collections launched yet.</td></tr>'}
        </tbody>
      </table>
    `;
  }

  document.querySelectorAll('.cc-toggle-cfg').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.provider;
      const form = $(`cc-form-${p}`);
      if (!form) return;
      const hidden = form.classList.toggle('hidden');
      btn.textContent = hidden ? 'Configure Credentials' : 'Hide Credentials';
    });
  });

  document.querySelectorAll('.cc-connect-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.provider;
      const targetVal = p === 'm365' ? $('cc-m365-tenant')?.value.trim()
        : p === 'google' ? $('cc-google-domain')?.value.trim()
        : $('cc-slack-workspace')?.value.trim();
      const secretVal = p === 'm365' ? $('cc-m365-client')?.value.trim()
        : p === 'google' ? $('cc-google-key')?.value.trim()
        : $('cc-slack-token')?.value.trim();
      const conns = loadConns();
      conns[p] = {
        connected: Boolean(targetVal || secretVal),
        target: targetVal || 'Tenant Configured',
        connectedAt: new Date().toISOString(),
      };
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(conns)); } catch {}
      renderCloudConnectorStatus();
    });
  });

  $('cc-launch-job-btn')?.addEventListener('click', () => {
    const srcEl = $('cc-job-source');
    const ticket = ($('cc-job-ticket')?.value || '').trim();
    const targets = ($('cc-job-targets')?.value || '').trim();
    const st = $('cc-job-status');
    if (!ticket || !targets) {
      if (st) st.textContent = 'Required: enter Authorized Desk Ticket ID and Custodian Email(s) or Channel(s).';
      return;
    }
    const jobs = loadJobs();
    const nextNum = jobs.length + 1;
    jobs.unshift({
      id: `CLOUD-${String(nextNum).padStart(4, '0')}`,
      source: srcEl?.value || 'm365_mail',
      sourceLabel: srcEl?.options?.[srcEl.selectedIndex]?.text || 'Cloud Source',
      targets,
      from: $('cc-job-from')?.value || '',
      to: $('cc-job-to')?.value || '',
      ticket,
      prefix: ($('cc-job-prefix')?.value || 'CLOUD01').trim(),
      status: 'Queued (API Pull Ready)',
      ts: new Date().toISOString(),
    });
    try { localStorage.setItem(JOBS_KEY, JSON.stringify(jobs)); } catch {}
    if (st) st.textContent = `Queued ${jobs[0].id} under ${ticket} for ${targets}.`;
    renderCloudJobs();
  });

  renderCloudConnectorStatus();
  renderCloudJobs();
})();

// ===== EXTERNAL PRODUCTION LOAD FILE STUDIO (.DAT / .CSV + .OPT) =====
const EXT_TARGET_FIELDS = [
  ['', '— Skip / Ignore —'],
  ['beg_bates', 'BegBates (Start Bates)'],
  ['end_bates', 'EndBates (End Bates)'],
  ['control_number', 'Control Number'],
  ['doc_id', 'Document ID'],
  ['unique_id', 'UniqueID'],
  ['custodian', 'Custodian'],
  ['filename', 'File Name'],
  ['subject', 'Email Subject'],
  ['author', 'Author / From'],
  ['sent_date', 'Sent / Created Date'],
  ['review_status', 'Review Status'],
  ['responsiveness', 'Responsiveness'],
  ['privilege_tag', 'Privilege Tag'],
  ['issue_tags', 'Issue Tags'],
  ['reviewer_notes', 'Reviewer Notes'],
  ['native_path', 'Native File Path (NATIVES/)'],
  ['text_path', 'Extracted Text Path (TEXT/)'],
  ['image_path', 'Image Path (IMAGES/)'],
  ['confidentiality', 'Confidentiality Endorsement'],
  ['md5', 'MD5 Hash'],
];

let _extParsedHeaders = [];
let _extParsedRows = [];
let _extOptPages = 0;

function autoMapExtHeader(h) {
  const n = String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (/^(begbates|begdoc|batesbeg|prod_beg)/.test(n)) return 'beg_bates';
  if (/^(endbates|enddoc|batesend|prod_end)/.test(n)) return 'end_bates';
  if (/^(control)/.test(n)) return 'control_number';
  if (/^(docid)$/.test(n)) return 'doc_id';
  if (/^(uniqueid)$/.test(n)) return 'unique_id';
  if (/custodian/.test(n)) return 'custodian';
  if (/^(filename|file_name|docname)/.test(n)) return 'filename';
  if (/subject/.test(n)) return 'subject';
  if (/^(author|from)/.test(n)) return 'author';
  if (/^(sent|date)/.test(n)) return 'sent_date';
  if (/reviewstatus/.test(n)) return 'review_status';
  if (/responsiveness/.test(n)) return 'responsiveness';
  if (/privilege/.test(n)) return 'privilege_tag';
  if (/issuetag|tags/.test(n)) return 'issue_tags';
  if (/note/.test(n)) return 'reviewer_notes';
  if (/native/.test(n)) return 'native_path';
  if (/text|ocr/.test(n)) return 'text_path';
  if (/image|tiff/.test(n)) return 'image_path';
  if (/confid|endorse|stamp/.test(n)) return 'confidentiality';
  if (/md5/.test(n)) return 'md5';
  return '';
}

function parseExtLoadText(text, delimMode) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (!lines.length) return { headers: [], rows: [] };
  let isConc = delimMode === 'concordance' || (delimMode === 'auto' && lines[0].includes('\x14'));
  const customCol = $('ext-custom-col-delim')?.value || '|';
  const customQuote = $('ext-custom-quote-delim')?.value || '"';
  const splitLine = (line) => {
    if (isConc) return line.split('\x14').map((c) => c.replace(/^\xfe|\xfe$/g, '').trim());
    if (delimMode === 'tsv' || (delimMode === 'auto' && line.includes('\t'))) return line.split('\t').map((c) => c.trim());
    const colCh = delimMode === 'pipe' ? '|' : delimMode === 'semicolon' ? ';' : delimMode === 'custom' ? customCol : ',';
    const qCh = delimMode === 'custom' ? customQuote : '"';
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (qCh && ch === qCh) {
        if (inQ && line[i + 1] === qCh) { cur += qCh; i++; }
        else inQ = !inQ;
      } else if (ch === colCh && !inQ) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitLine(lines[0]);
  const rows = lines.slice(1).map(splitLine);
  return { headers, rows };
}

const extPanel = $('ext-load-panel');
const extImportFields = new Set(['beg_bates', 'end_bates', 'custodian', 'filename', 'subject', 'author', 'sent_date', 'confidentiality']);
let extSourceMatter = state.activeMatterCode;
let extReadId = 0;
let extBrokenRows = 0;
let extReading = false;
let extBusy = false;
let extPdfWarnings = [];
const extIsPdf = () => !$('ext-pdf-load-card').classList.contains('hidden');
const extMappings = () => Array.from(extPanel.querySelectorAll('.ext-map-sel'), el => el.value);

function extMessage(text = '', tone = '') {
  const msg = $('ext-load-status-msg');
  msg.textContent = text;
  msg.className = text ? tone : 'hidden';
}

function updateExtSummary() {
  const mapped = extMappings().filter(Boolean);
  const duplicates = new Set(mapped.filter((key, idx) => mapped.indexOf(key) !== idx));
  extPanel.querySelectorAll('.ext-map-sel').forEach(sel => {
    sel.closest('.ext-sel-wrap')?.classList.toggle('has-value', !!sel.value);
    const status = sel.closest('tr').querySelector('.ext-match');
    const duplicate = duplicates.has(sel.value);
    const imported = extImportFields.has(sel.value);
    status.textContent = duplicate ? 'Duplicate' : imported ? 'Mapped' : sel.value ? 'Preview only' : 'Skipped';
    status.className = 'ext-match' + (duplicate ? ' warn' : imported ? ' mapped' : '');
  });
  updateExtTools();
  $('ext-stat-records').textContent = _extParsedRows.length.toLocaleString();
  $('ext-stat-mapped').textContent = new Set(mapped.filter(key => extImportFields.has(key))).size;
  $('ext-stat-opt').textContent = _extOptPages.toLocaleString();
  $('ext-page-label').textContent = extIsPdf() ? 'Est. PDF pages' : 'Index pages';
  const warningCount = duplicates.size + extPdfWarnings.length;
  $('ext-stat-warn').textContent = warningCount || '—';
  $('ext-stat-warn').classList.toggle('warn', !!warningCount);
  const empty = extReading || !_extParsedRows.length;
  $('ext-scan-verify-btn').disabled = empty;
  $('ext-reset').disabled = !extPanel.querySelector('.chosen');
  $('ext-run-import-btn').disabled = empty || extBusy || !!duplicates.size || !$('ext-vol-name').value.trim();
  if (duplicates.size) extMessage('Choose each destination once. Skip or remap duplicate fields.', 'warn');
  else if (extPdfWarnings.length) extMessage(extPdfWarnings[0], 'warn');
  else if (_extParsedHeaders.length && !_extParsedRows.length) extMessage('Only a header was found. Choose a file with data rows.', 'warn');
  else extMessage();
  return warningCount;
}

// ----- Path edit/verify and custodian update (External Load) -----
let extPathOriginals = null;
const EXT_PATH_KINDS = ['native_path', 'text_path', 'image_path'];
const EXT_PATH_LABEL = { native_path: 'Native', text_path: 'Text', image_path: 'Image' };
const EXT_PATH_EXT = { text_path: ['txt', 'text'], image_path: ['tif', 'tiff', 'jpg', 'jpeg', 'png', 'pdf'] };

function extColFor(key) {
  const i = extMappings().indexOf(key);
  return i < 0 ? -1 : i;
}

function extPathMessage(text, tone = '') {
  const el = $('ext-paths-result');
  el.textContent = text;
  el.className = text ? tone : 'hidden';
}

function updateExtTools() {
  const hasRows = !!_extParsedRows.length && !extIsPdf();
  const pathKinds = EXT_PATH_KINDS.filter((k) => extColFor(k) >= 0);
  $('ext-paths').classList.toggle('hidden', !hasRows || !pathKinds.length);
  $('ext-paths').querySelectorAll('tr[data-path-kind]').forEach((tr) => {
    tr.classList.toggle('hidden', !pathKinds.includes(tr.dataset.pathKind));
  });
  const hasCust = hasRows && extColFor('custodian') >= 0;
  $('ext-cust').classList.toggle('hidden', !hasRows);
  renderExtCustodianTools(hasCust);
  if (!hasRows && $('ext-cust-dialog').open) $('ext-cust-dialog').close();
}

function applyExtPathEdits() {
  let changed = 0;
  if (!extPathOriginals) {
    extPathOriginals = {};
    EXT_PATH_KINDS.forEach((k) => {
      const c = extColFor(k);
      if (c >= 0) extPathOriginals[c] = _extParsedRows.map((r) => r[c]);
    });
  }
  $('ext-paths').querySelectorAll('tr[data-path-kind]').forEach((tr) => {
    const c = extColFor(tr.dataset.pathKind);
    if (c < 0) return;
    const find = tr.querySelector('.ext-p-find').value;
    const repl = tr.querySelector('.ext-p-repl').value;
    const pre = tr.querySelector('.ext-p-pre').value;
    const suf = tr.querySelector('.ext-p-suf').value;
    if (!find && !pre && !suf) return;
    _extParsedRows.forEach((row) => {
      const old = row[c];
      if (old == null || String(old).trim() === '') return;
      let v = String(old);
      if (find) v = v.split(find).join(repl);
      v = pre + v + suf;
      if (v !== old) { row[c] = v; changed++; }
    });
  });
  // Edits are applied once to the current values, so clear the boxes to avoid applying them twice.
  $('ext-paths').querySelectorAll('input[type=text]').forEach((el) => { el.value = ''; });
  extPathMessage(changed ? `Updated ${changed.toLocaleString()} path value(s). Run Verify paths to check them.` : 'No path values changed.', changed ? 'ok' : 'warn');
}

function restoreExtPaths() {
  if (!extPathOriginals) return extPathMessage('Paths are already the original values.', 'ok');
  Object.entries(extPathOriginals).forEach(([c, vals]) => { _extParsedRows.forEach((row, i) => { row[c] = vals[i]; }); });
  extPathOriginals = null;
  extPathMessage('Restored the original paths from the file.', 'ok');
}

// Browsers cannot see the production folder, so this checks the paths themselves:
// blank values, illegal characters, expected file types, repeats, and (when an OPT is loaded) image paths found in it.
async function verifyExtPaths() {
  const problems = [];
  const summary = [];
  const norm = (v) => String(v || '').trim().replace(/\\/g, '/').toLowerCase();
  let optPaths = null;
  const optFile = $('ext-opt-file').files[0];
  if (optFile) {
    try {
      const text = new TextDecoder($('ext-encoding-select').value).decode(await optFile.arrayBuffer());
      optPaths = new Set(text.split(/\r\n?|\n/).filter((l) => l.trim()).map((l) => norm(l.split(',')[2])));
    } catch { problems.push('Could not read the OPT file to cross-check image paths.'); }
  }
  EXT_PATH_KINDS.forEach((kind) => {
    const c = extColFor(kind);
    if (c < 0) return;
    const label = EXT_PATH_LABEL[kind];
    const seen = new Set();
    let blank = 0, illegal = 0, wrongType = 0, dupes = 0, missingInOpt = 0, absolute = 0;
    _extParsedRows.forEach((row) => {
      const v = String(row[c] || '').trim();
      if (!v) { blank++; return; }
      if (/[<>"|?*\x00-\x1f]/.test(v)) illegal++;
      if (/^([a-z]:[\\/]|\\\\|\/)/i.test(v)) absolute++;
      const ext = (v.split(/[\\/]/).pop().split('.').pop() || '').toLowerCase();
      if (EXT_PATH_EXT[kind] && !EXT_PATH_EXT[kind].includes(ext)) wrongType++;
      if (seen.has(norm(v))) dupes++; else seen.add(norm(v));
      if (kind === 'image_path' && optPaths && !optPaths.has(norm(v))) missingInOpt++;
    });
    const filled = _extParsedRows.length - blank;
    summary.push(`${label}: ${filled.toLocaleString()} of ${_extParsedRows.length.toLocaleString()} filled`);
    if (blank) problems.push(`${label}: ${blank.toLocaleString()} blank path(s).`);
    if (illegal) problems.push(`${label}: ${illegal.toLocaleString()} path(s) with characters Windows does not allow.`);
    if (wrongType) problems.push(`${label}: ${wrongType.toLocaleString()} path(s) are not ${EXT_PATH_EXT[kind].join('/')} files.`);
    if (dupes && kind !== 'image_path') problems.push(`${label}: ${dupes.toLocaleString()} path(s) are used more than once.`);
    if (missingInOpt) problems.push(`Image: ${missingInOpt.toLocaleString()} path(s) are not listed in the OPT file.`);
    if (absolute) problems.push(`${label}: ${absolute.toLocaleString()} path(s) start from a drive or root. Check they point inside the production.`);
  });
  const sample = EXT_PATH_KINDS.map((k) => ({ k, c: extColFor(k) })).filter((x) => x.c >= 0 && _extParsedRows[0]?.[x.c])
    .map((x) => `${EXT_PATH_LABEL[x.k]} row 1: ${_extParsedRows[0][x.c]}`);
  extPathMessage([problems.length ? 'Check these paths. ' + problems.join(' ') : 'Paths look good.', summary.join(' · '), sample.join(' · ')].filter(Boolean).join('  '), problems.length ? 'warn' : 'ok');
}

$('ext-paths-apply').addEventListener('click', applyExtPathEdits);
$('ext-paths-undo').addEventListener('click', restoreExtPaths);
$('ext-paths-verify').addEventListener('click', verifyExtPaths);

// Custodian update. A typed "set every record" value wins; otherwise each distinct name can be renamed.
let extCustRenames = {};
function extExistingCustodians() {
  const f = state.filters?.custodians;
  const names = Array.isArray(f) ? f.map((x) => x.name || x.value || x) : Object.keys(f || {});
  const all = names.concat(extSavedCustodians());
  const seen = new Set();
  return all.map((n) => String(n || '').trim()).filter((n) => n && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
}
// Custodians typed in the override box are saved on the server with the matter (setting "ingest_custodians"),
// so everyone on the matter can pick them on later loads.
function extSavedCustodians() {
  const cache = msCache();
  if (!state.activeMatterCode || cache.code !== String(state.activeMatterCode)) return [];
  const list = matterSettingGet('ingest_custodians', []);
  return Array.isArray(list) ? list.filter((n) => typeof n === 'string') : [];
}
function extRememberCustodians(names) {
  const code = state.activeMatterCode;
  if (!code || msCache().code !== String(code)) return Promise.resolve(false);
  const have = extSavedCustodians();
  const lower = new Set(have.map((n) => n.toLowerCase()));
  const added = names.map((n) => String(n || '').trim()).filter((n) => n && !lower.has(n.toLowerCase()) && lower.add(n.toLowerCase()));
  if (!added.length) return Promise.resolve(true);
  return putMatterSetting(code, 'ingest_custodians', have.concat(added).slice(-500));
}

function extCustodianKey(v) { return String(v || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''); }

function renderExtCustodianTools(hasCol) {
  const box = $('ext-cust-map');
  const existing = extExistingCustodians();
  $('ext-cust-existing').innerHTML = existing.map((n) => `<option value="${directoryText(n)}"></option>`).join('');
  if (!hasCol) {
    box.innerHTML = '<p class="ext-hint">Map a column to Custodian to rename the names in the file. You can still set every record to one custodian above.</p>';
    return;
  }
  const c = extColFor('custodian');
  const counts = new Map();
  _extParsedRows.forEach((r) => { const v = String(r[c] || '').trim(); counts.set(v, (counts.get(v) || 0) + 1); });
  const values = Array.from(counts.keys()).slice(0, 200);
  // Offer the closest existing custodian (ignoring case, spacing and punctuation) as the starting suggestion.
  const byKey = new Map(existing.map((n) => [extCustodianKey(n), n]));
  const prev = extCustRenames;
  extCustRenames = {};
  values.forEach((v) => { extCustRenames[v] = prev[v] ?? (byKey.get(extCustodianKey(v)) || v); });
  box.innerHTML = `<table><thead><tr><th>In the file</th><th>Records</th><th>Use this custodian</th></tr></thead><tbody>${values.map((v) =>
    `<tr><td>${directoryText(v || '(blank)')}</td><td>${counts.get(v).toLocaleString()}</td><td><input type="text" class="ext-cust-rename" data-from="${directoryText(v)}" list="ext-cust-existing" value="${directoryText(extCustRenames[v])}" autocomplete="off" /></td></tr>`).join('')}</tbody></table>${counts.size > 200 ? '<p class="ext-hint">Showing the first 200 names. Use "Set every record to" for the rest.</p>' : ''}`;
}
function updateExtCustState() {
  const on = $('ext-cust-override').checked;
  const all = $('ext-cust-all').value.trim();
  const changed = Object.entries(extCustRenames).filter(([from, to]) => from && to.trim() && to.trim() !== from).length;
  $('ext-cust-state').textContent = !on ? '' : all ? `All records set to ${all}.` : changed ? `${changed} custodian name(s) will be changed.` : 'On, nothing to change yet.';
}
$('ext-cust-open').addEventListener('click', () => $('ext-cust-dialog').showModal());
$('ext-cust-dialog').addEventListener('close', updateExtCustState);
$('ext-cust-dialog').addEventListener('click', (e) => { if (e.target === $('ext-cust-dialog')) $('ext-cust-dialog').close(); });
$('ext-cust-map').addEventListener('input', (e) => {
  const el = e.target.closest('.ext-cust-rename');
  if (el) extCustRenames[el.dataset.from] = el.value;
});

// Returns the custodian to import for a record, or the fallback when nothing is set.
function extCustodianFor(raw, fallback) {
  const forced = $('ext-cust-override').checked ? $('ext-cust-all').value.trim() : '';
  if (forced) return forced;
  const v = String(raw || '').trim();
  if ($('ext-cust-override').checked && v && extCustRenames[v] && extCustRenames[v].trim()) return extCustRenames[v].trim();
  return v || fallback;
}

function renderExtMappingStudio(mappings = _extParsedHeaders.map(autoMapExtHeader)) {
  const wrap = $('ext-mapping-table-wrap');
  const sample = _extParsedRows[0] || [];
  const options = EXT_TARGET_FIELDS.map(([key, label]) => '<option value="' + key + '">' + directoryText(label) + '</option>').join('');
  if (!_extParsedHeaders.length) {
    const hint = extIsPdf() ? 'Choose Bates-stamped PDFs to preview filename ranges.' : 'Add a metadata file to review sample values and match fields.';
    wrap.innerHTML = `<div class="ext-empty"><svg aria-hidden="true"><use href="#ext-columns"/></svg>
      <strong>${extReading ? 'Reading files…' : 'No columns to map yet'}</strong><p>${extReading ? 'Preparing your preview.' : hint}</p></div>`;
  } else {
    wrap.innerHTML = `<table>
      <thead><tr><th>Source column</th><th>Sample · row 1</th><th>Tracer field</th><th>Status</th></tr></thead>
      <tbody>${_extParsedHeaders.map((header, i) => {
        const name = directoryText(header || 'Column ' + (i + 1));
        const value = directoryText(sample[i] || '—');
        return `<tr><td title="${name}">${name}</td><td title="${value}">${value}</td>
          <td><div class="ext-sel-wrap"><select class="ext-map-sel" data-col-idx="${i}" aria-label="Map ${name}">${options}</select><button type="button" class="ext-clear-map" aria-label="Clear mapping for ${name}" title="Clear (Skip / Ignore)">&times;</button></div></td>
          <td><span class="ext-match"></span></td></tr>`;
      }).join('')}</tbody></table>`;
    wrap.querySelectorAll('select').forEach((el, i) => { el.value = mappings[i]; });
  }
  const columns = '<option value="">Choose…</option>' + _extParsedHeaders.map((h, i) => `<option value="${i}">${directoryText(h)}</option>`).join('');
  $('ext-merge-date-col').innerHTML = columns;
  $('ext-merge-time-col').innerHTML = columns;
  $('ext-merge').classList.toggle('hidden', extIsPdf() || !_extParsedRows.length);
  updateExtSummary();
}

$('ext-mapping-table-wrap').addEventListener('change', updateExtSummary);
// The X clears a mapping back to "Skip / Ignore". CSS only shows it on hover or keyboard focus while a field is mapped.
$('ext-mapping-table-wrap').addEventListener('click', (e) => {
  const btn = e.target.closest('.ext-clear-map');
  if (!btn) return;
  const sel = btn.parentElement.querySelector('.ext-map-sel');
  sel.value = '';
  updateExtSummary();
  sel.focus();
});
$('ext-vol-name').addEventListener('input', updateExtSummary);
$('ext-ticket').addEventListener('blur', (e) => { e.target.value = normalizeJobId(e.target.value); });
// Start from the job already typed on the ingest form, but let people change it here.
document.addEventListener('click', (e) => {
  if (!e.target.closest('#open-ext-load-tab-btn')) return;
  if (!$('ext-ticket').value.trim()) $('ext-ticket').value = normalizeJobId($('ing-ticket')?.value || '');
});

async function readExtSource() {
  const id = ++extReadId;
  const pdf = extIsPdf();
  const files = pdf ? Array.from($('ext-pdf-files').files) : [];
  const dat = !pdf && $('ext-dat-file').files[0];
  _extParsedHeaders = [];
  _extParsedRows = [];
  extPathOriginals = null;
  extBrokenRows = 0;
  extPdfWarnings = [];
  extReading = !!(dat || files.length);
  if (pdf) _extOptPages = 0;
  renderExtMappingStudio();
  if (!extReading) return;
  try {
    if (pdf) {
      const warnings = [];
      let pages = 0;
      const rows = [];
      for (const file of files) {
        const stem = file.name.replace(/\.pdf$/i, '');
        const m = stem.match(/^([A-Za-z_]+?)(\d+)[-_\s]+([A-Za-z_]*?)(\d+)$/);
        const beg = m ? m[1] + m[2] : stem;
        const end = m ? (m[3] || m[1]) + m[4] : stem;
        const expected = m ? Math.max(1, Number(m[4]) - Number(m[2]) + 1) : 1;
        const raw = new TextDecoder('latin1').decode(await file.arrayBuffer());
        if (id !== extReadId) return;
        const actual = Math.max(1, (raw.match(/\/Type\s*\/Page\b/g) || []).length);
        if (actual !== expected) warnings.push(`${file.name} · Expected ${expected} pages, estimated ${actual}.`);
        pages += actual;
        rows.push([beg, end, file.name, actual + ' / ' + expected]);
      }
      _extParsedHeaders = ['BegBates', 'EndBates', 'FileName', 'Pages (est. / expected)'];
      _extParsedRows = rows;
      _extOptPages = pages;
      extPdfWarnings = warnings;
    } else {
      const text = new TextDecoder($('ext-encoding-select').value).decode(await dat.arrayBuffer());
      if (id !== extReadId) return;
      const parsed = parseExtLoadText(text, $('ext-delim-select').value);
      if (!parsed.headers.length) throw new Error('The metadata file is empty.');
      _extParsedHeaders = parsed.headers;
      _extParsedRows = parsed.rows;
      // Preserve original row-width checks even after adding derived date columns.
      extBrokenRows = parsed.rows.filter(row => row.length !== parsed.headers.length).length;
    }
    extReading = false;
    renderExtMappingStudio();
  } catch (err) {
    if (id !== extReadId) return;
    extReading = false;
    renderExtMappingStudio();
    extMessage('Could not read the selected files. ' + err.message, 'err');
  }
}

let extIndexId = 0;
async function readExtIndex() {
  const id = ++extIndexId;
  const file = $('ext-opt-file').files[0];
  _extOptPages = 0;
  updateExtSummary();
  if (!file) return;
  try {
    const text = new TextDecoder($('ext-encoding-select').value).decode(await file.arrayBuffer());
    if (id !== extIndexId) return;
    _extOptPages = text.split(/\r\n?|\n/).filter(line => line.trim()).length;
    updateExtSummary();
  } catch (err) {
    if (id === extIndexId) extMessage('Could not read the image index. ' + err.message, 'err');
  }
}

extPanel.querySelectorAll('.ext-source').forEach(source => {
  const input = source.querySelector('input');
  const zone = source.querySelector('.ext-drop');
  const status = zone.querySelector('span');
  const remove = source.querySelector('.ext-remove');
  const prompt = status.textContent;
  const refresh = () => {
    const files = input.files;
    status.textContent = !files.length ? prompt : files.length === 1 ? files[0].name : files.length + ' PDFs';
    zone.title = status.textContent;
    zone.classList.toggle('chosen', !!files.length);
    remove.classList.toggle('hidden', !files.length);
    zone.querySelector('b').textContent = files.length ? 'Replace' : 'Browse';
    if (source.dataset.source === 'opt') readExtIndex();
    else readExtSource();
  };
  input.addEventListener('change', refresh);
  remove.addEventListener('click', () => { input.value = ''; refresh(); input.focus(); });
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('dragging'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragging'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('dragging');
    const files = Array.from(e.dataTransfer.files);
    if (!files.length || (!input.multiple && files.length !== 1) ||
        files.some(file => !input.accept.split(',').some(ext => file.name.toLowerCase().endsWith(ext)))) {
      extMessage('Choose ' + (input.multiple ? 'files' : 'one file') + ' matching ' + input.accept + '.', 'err');
      return;
    }
    input.files = e.dataTransfer.files;
    refresh();
  });
});

function resetExtLoad() {
  ++extIndexId;
  _extOptPages = 0;
  extPanel.querySelectorAll('input[type=file]').forEach(el => {
    if (!el.files.length) return;
    el.value = '';
    el.dispatchEvent(new Event('change'));
  });
  $('ext-merge').open = false;
  readExtSource();
}
$('ext-reset').addEventListener('click', resetExtLoad);
extPanel.querySelectorAll('input[name="ext-load-mode"]').forEach(radio => radio.addEventListener('change', () => {
  $('ext-edrm-cards').classList.toggle('hidden', radio.value === 'pdf');
  $('ext-pdf-load-card').classList.toggle('hidden', radio.value !== 'pdf');
  resetExtLoad();
}));
$('ext-delim-select').addEventListener('change', e => {
  $('ext-custom').classList.toggle('hidden', e.target.value !== 'custom');
  readExtSource();
});
$('ext-encoding-select').addEventListener('change', () => { readExtSource(); readExtIndex(); });
$('ext-custom').addEventListener('input', readExtSource);
renderExtMappingStudio();

$('ext-merge-dt-btn').addEventListener('click', () => {
  const d = $('ext-merge-date-col').value;
  const t = $('ext-merge-time-col').value;
  const name = $('ext-merge-header').value.trim();
  if (!d || !t || d === t || !name) return extMessage('Choose different date and time columns and enter a new column name.', 'warn');
  const mappings = extMappings().map(key => key === 'sent_date' ? '' : key);
  const column = _extParsedHeaders.length;
  _extParsedHeaders.push(name);
  _extParsedRows.forEach(row => { row[column] = [row[d], row[t]].filter(Boolean).join(' '); });
  renderExtMappingStudio([...mappings, 'sent_date']);
  $('ext-mapping-table-wrap').scrollTop = $('ext-mapping-table-wrap').scrollHeight;
  $('ext-merge').open = false;
});

$('ext-scan-verify-btn').addEventListener('click', () => {
  const mapped = extMappings();
  const count = key => {
    const index = mapped.indexOf(key);
    return index < 0 ? 0 : _extParsedRows.filter(row => row[index]?.trim()).length;
  };
  // A single metadata record can reference many OPT pages.
  const warnings = updateExtSummary() + extBrokenRows;
  $('ext-stat-warn').textContent = warnings;
  $('ext-stat-warn').classList.toggle('warn', !!warnings);
  const details = extIsPdf() ? extPdfWarnings.join(' ') :
    `Path references · ${count('native_path')} native, ${count('text_path')} text, ${count('image_path')} image. ${extBrokenRows} rows with a different column count.`;
  const previous = $('ext-load-status-msg').textContent;
  extMessage([warnings ? 'Check mappings and source data.' : 'Scan complete.', !extIsPdf() && previous, details].filter(Boolean).join(' '), warnings ? 'warn' : 'ok');
});


$('ext-run-import-btn').addEventListener('click', async () => {
  const volName = $('ext-vol-name').value.trim();
  const btn = $('ext-run-import-btn');
  if (btn.disabled || extBusy || !volName || !_extParsedRows.length) return;
  const matter = state.activeMatterCode;
  if (!matter || matter !== extSourceMatter) {
    resetExtLoad();
    extSourceMatter = matter;
    return extMessage('Select the source files again for this matter.', 'warn');
  }
  const jobId = normalizeJobId($('ext-ticket').value);
  $('ext-ticket').value = jobId;
  if (!jobId) {
    $('ext-ticket').focus();
    return extMessage('Enter the Tracer Desk job number this import is billed to.', 'warn');
  }
  extBusy = true;
  btn.disabled = true;
  btn.textContent = 'Importing…';
  extPanel.querySelectorAll('.ext-workspace, .ext-head, .ext-footer label').forEach(el => { el.inert = true; });
  extMessage('Sending metadata records…');
  try {
    const colMap = {};
    document.querySelectorAll('#ext-mapping-table-wrap .ext-map-sel').forEach((sel) => {
      if (sel.value) colMap[sel.value] = Number(sel.dataset.colIdx);
    });
    const files = _extParsedRows.map((row, idx) => {
      const getVal = (k, fallback = '') => (colMap[k] != null ? String(row[colMap[k]] || fallback).trim() : fallback);
      const beg = getVal('beg_bates', `${volName}_${String(idx + 1).padStart(6, '0')}`);
      const end = getVal('end_bates', beg);
      const cust = extCustodianFor(getVal('custodian', ''), volName);
      const nativeP = getVal('native_path');
      const textP = getVal('text_path');
      const imageP = getVal('image_path');
      const fname = getVal('filename', `${beg}.txt`);
      const subj = getVal('subject', fname);
      const auth = getVal('author', cust);
      const sent = getVal('sent_date', '');
      const conf = getVal('confidentiality', 'CONFIDENTIAL');
      const bodyLines = [
        `From: ${auth}`,
        `Subject: ${subj}`,
        sent ? `Date: ${sent}` : '',
        `X-Production-Volume: ${volName}`,
        `X-BegBates: ${beg}`,
        `X-EndBates: ${end}`,
        `X-Confidentiality: ${conf}`,
        '',
        `External Production Record (${volName})`,
        `BegBates: ${beg} | EndBates: ${end}`,
        `Custodian: ${cust}`,
        sent ? `DateTimeSent: ${sent}` : '',
        `Original File: ${fname}`,
        nativeP ? `Native Path: ${nativeP}` : '',
        textP ? `Text Path: ${textP}` : '',
        imageP ? `Image Path: ${imageP}` : '',
      ].filter((l) => l !== '');
      return { filename: `${beg}_${fname.replace(/[^a-zA-Z0-9._-]/g, '_')}.eml`, content_utf8: bodyLines.join('\n') };
    });
    const res = await fetch('/api/ingest/json', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
      body: JSON.stringify({
        ticket_id: jobId,
        matter_code: state.activeMatterCode,
        custodian: volName,
        control_prefix: volName,
        files,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const batchId = data.batch?.batch_id || data.receipt?.batch_id || data.batch_id;
    if (!batchId) {
      extMessage('Import accepted without a batch ID. Check Ingest Jobs before retrying. Publication is unconfirmed.', 'warn');
      return;
    }
    let publishedCount;
    btn.textContent = 'Publishing…';
    try {
      const published = await fetch(`/api/batches/${encodeURIComponent(batchId)}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
        body: '{}',
      });
      if (!published.ok) throw new Error(`HTTP ${published.status}`);
      const result = await published.json().catch(() => null);
      if (Number.isSafeInteger(result?.docs_published)) publishedCount = result.docs_published;
    } catch (err) {
      extMessage(`Batch ${batchId} was imported. Publication could not be confirmed (${err.message}). Check Ingest Jobs before retrying.`, 'warn');
      return;
    }
    if ($('ext-cust-override').checked) {
      const all = $('ext-cust-all').value.trim();
      extRememberCustodians(all ? [all] : Object.entries(extCustRenames).filter(([from, to]) => from && to.trim() && to.trim() !== from).map(([, to]) => to));
    }
    if ($('ext-register-prod-chk')?.checked) {
      try {
        const sets = JSON.parse(localStorage.getItem('tracer_prod_sets') || '[]');
        sets.unshift({ name: volName, prefix: volName, type: 'External Load', count: files.length, created_at: new Date().toISOString() });
        localStorage.setItem('tracer_prod_sets', JSON.stringify(sets.slice(0, 50)));
      } catch {
        extMessage(`Batch ${batchId} published, but the local registry could not be updated.`, 'warn');
        return;
      }
    }
    const total = publishedCount === undefined ? '' : ' · ' + publishedCount.toLocaleString() + ' records';
    extMessage(`Published batch ${batchId} for ${volName}${total}.`, 'ok');
    try { await refreshAll(); } catch {
      extMessage(`Batch ${batchId} published. Refresh Ingest Jobs to see the latest data.`, 'warn');
    }
  } catch (err) {
    extMessage('Import failed. ' + err.message + (/inactive/i.test(err.message) ? ' Reactivate that job in Tracer Desk, or enter a different job number.' : ''), 'err');
  } finally {
    extPanel.querySelectorAll('.ext-workspace, .ext-head, .ext-footer label').forEach(el => { el.inert = false; });
    extBusy = false;
    btn.disabled = false;
    btn.textContent = 'Import & publish';
    if (matter !== state.activeMatterCode) resetExtLoad();
  }
});

// ===== CSV METADATA OVERLAY STUDIO POP-OUT MODAL (LIVE ETA + EXCEPTIONS + JOB HISTORY) =====
let _ovlHeaders = [];
let _ovlRows = [];
function loadOvlHistory() {
  try { return JSON.parse(localStorage.getItem(`tracer_ovl_hist_${state.activeMatterCode || 'global'}`) || '[]'); } catch { return []; }
}
function saveOvlHistory(list) {
  try { localStorage.setItem(`tracer_ovl_hist_${state.activeMatterCode || 'global'}`, JSON.stringify(list.slice(0, 50))); } catch {}
}
function renderOvlHistory() {
  const hist = loadOvlHistory();
  if ($('ovl-hist-count')) $('ovl-hist-count').textContent = String(hist.length);
  const pane = $('ovl-history-pane');
  if (!pane) return;
  pane.innerHTML = hist.length
    ? `<table class="data-table compact-table"><thead><tr><th>Job ID</th><th>Date</th><th>Matched</th><th>Exceptions</th><th>Duration</th><th>Mode</th></tr></thead><tbody>${hist.map((h) => `<tr><td><code>${h.job_id}</code></td><td>${h.ts}</td><td><span class="badge badge-ok">${h.matched}</span></td><td><span class="badge ${h.exceptions > 0 ? 'badge-warn' : 'badge-ok'}">${h.exceptions}</span></td><td>${h.duration}</td><td>${h.mode}</td></tr>`).join('')}</tbody></table>`
    : '<div class="muted" style="padding:16px;text-align:center;font-size:12px;">No overlay jobs run for this matter yet.</div>';
}

function openCsvOverlayStudioModal() {
  const mkSel = $('ovl-match-key');
  if (mkSel) {
    mkSel.innerHTML = ALL_METADATA_COLS
      .filter((c) => !['family_icon', 'mime_icon', 'summary'].includes(c.key))
      .map((c) => `<option value="${c.key}" ${c.key === 'control_number' ? 'selected' : ''}>${directoryText(c.label)}</option>`)
      .join('');
  }
  if ($('ovl-ticket-id') && state.batches?.[0]?.ticket_id) {
    $('ovl-ticket-id').value = state.batches[0].ticket_id;
  }
  renderOvlHistory();
  $('ovl-config-pane')?.classList.remove('hidden');
  $('ovl-history-pane')?.classList.add('hidden');
  $('csv-overlay-studio-modal')?.classList.remove('hidden');
}
$('open-csv-overlay-studio-btn')?.addEventListener('click', openCsvOverlayStudioModal);
$('close-csv-overlay-studio-modal')?.addEventListener('click', () => $('csv-overlay-studio-modal')?.classList.add('hidden'));
$('ovl-tab-config-btn')?.addEventListener('click', () => {
  $('ovl-config-pane')?.classList.remove('hidden');
  $('ovl-history-pane')?.classList.add('hidden');
  $('ovl-tab-config-btn')?.classList.replace('btn-secondary', 'btn-discovery');
  $('ovl-tab-history-btn')?.classList.replace('btn-discovery', 'btn-secondary');
});
$('ovl-tab-history-btn')?.addEventListener('click', () => {
  renderOvlHistory();
  $('ovl-config-pane')?.classList.add('hidden');
  $('ovl-history-pane')?.classList.remove('hidden');
  $('ovl-tab-history-btn')?.classList.replace('btn-secondary', 'btn-discovery');
  $('ovl-tab-config-btn')?.classList.replace('btn-discovery', 'btn-secondary');
});

$('ovl-csv-file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const enc = $('ovl-encoding-select')?.value || 'utf-8';
  const txt = new TextDecoder(enc, { fatal: false }).decode(await f.arrayBuffer());
  const parsed = parseExtLoadText(txt, 'auto');
  _ovlHeaders = parsed.headers;
  _ovlRows = parsed.rows;
  if ($('ovl-file-status')) $('ovl-file-status').textContent = `Loaded: ${f.name} (${_ovlRows.length} rows · ${enc.toUpperCase()})`;
  const wrap = $('ovl-mapping-wrap');
  if (wrap) {
    wrap.innerHTML = `<table class="data-table compact-table"><thead><tr><th>CSV Column</th><th>Sample Value</th><th>Overlay Target Field</th></tr></thead><tbody>${_ovlHeaders.map((h, i) => `<tr><td><code>${String(h).replace(/</g, '&lt;')}</code></td><td class="muted">${String(_ovlRows[0]?.[i] || '—').replace(/</g, '&lt;')}</td><td><select class="ovl-col-sel" data-idx="${i}" style="margin:0;padding:2px 6px;font-size:11.5px;">${EXT_TARGET_FIELDS.map(([k, lbl]) => `<option value="${k}" ${k === autoMapExtHeader(h) ? 'selected' : ''}>${lbl}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table>`;
  }
  if ($('ovl-dryrun-summary')) $('ovl-dryrun-summary').textContent = `${_ovlRows.length} rows loaded — click "1. Check & Preview (Pending)" before committing.`;
  if ($('ovl-check-btn')) $('ovl-check-btn').disabled = _ovlRows.length === 0;
  if ($('ovl-run-job-btn')) $('ovl-run-job-btn').disabled = true;
});

function getOvlColumnMappings() {
  const mappings = [];
  document.querySelectorAll('#ovl-mapping-wrap .ovl-col-sel').forEach((sel) => {
    const colIdx = Number(sel.dataset.idx);
    if (sel.value) mappings.push({ colIdx, field: sel.value });
  });
  return mappings;
}

function resolveOvlKeyColIndex(matchKey, mappings) {
  const explicit = mappings.find((m) => m.field === matchKey);
  if (explicit) return explicit.colIdx;
  const headerIdx = _ovlHeaders.findIndex((h) => autoMapExtHeader(h) === matchKey || String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '') === matchKey.replace(/[^a-z0-9]/g, ''));
  return headerIdx >= 0 ? headerIdx : 0;
}

$('ovl-check-btn')?.addEventListener('click', () => {
  if (!_ovlRows.length) return;
  const matchKey = $('ovl-match-key')?.value || 'control_number';
  const mappings = getOvlColumnMappings();
  const keyColIdx = resolveOvlKeyColIndex(matchKey, mappings);
  const docsByKey = new Map();
  const pool = state.allDocs?.length ? state.allDocs : (state.docs || []);
  pool.forEach((d) => {
    const k = String(d[matchKey] ?? d.control_number ?? d.doc_id ?? '').trim().toLowerCase();
    if (k) docsByKey.set(k, d);
  });
  let matched = 0;
  const exceptions = [];
  _ovlRows.forEach((r, i) => {
    const kv = String(r[keyColIdx] || '').trim();
    if (!kv || !docsByKey.has(kv.toLowerCase())) exceptions.push(`Row ${i + 2}: Unmatched ${matchKey} "${kv || '(blank)'}"`);
    else matched += 1;
  });
  const win = $('ovl-status-window');
  const bar = $('ovl-progress-bar');
  const title = $('ovl-status-title');
  const eta = $('ovl-status-eta');
  const metrics = $('ovl-status-metrics');
  const excBox = $('ovl-exceptions-box');
  win?.classList.remove('hidden');
  if (bar) bar.style.width = '100%';
  if (title) title.textContent = 'PENDING PREVIEW (Dry-Run — Not Committed Yet)';
  if (eta) eta.textContent = 'Ready to Commit';
  if (metrics) metrics.textContent = `Pre-Overlay Check: ${matched} matched record(s) ready to update · ${exceptions.length} exception(s) · 0 live documents modified yet.`;
  if (exceptions.length && excBox) {
    excBox.innerHTML = `<strong>Pending Exceptions (${exceptions.length}):</strong><br/>` + exceptions.slice(0, 20).map((x) => x.replace(/</g, '&lt;')).join('<br/>');
    excBox.classList.remove('hidden');
  } else {
    excBox?.classList.add('hidden');
  }
  if ($('ovl-dryrun-summary')) $('ovl-dryrun-summary').textContent = `Pending check complete: ${matched} matched, ${exceptions.length} exception(s). Review above, then click Commit & Publish.`;
  if ($('ovl-run-job-btn')) $('ovl-run-job-btn').disabled = matched === 0;
});

$('ovl-run-job-btn')?.addEventListener('click', async () => {
  if (!_ovlRows.length) return;
  const prefix = ($('ovl-job-prefix')?.value || 'OVL').trim().toUpperCase();
  const ticketId = ($('ovl-ticket-id')?.value || $('ov-ticket')?.value || '').trim();
  const hist = loadOvlHistory();
  const jobId = `${prefix}-${String(hist.length + 1).padStart(4, '0')}`;
  const matchKey = $('ovl-match-key')?.value || 'control_number';
  const mode = $('ovl-mode-select')?.value || 'overwrite';
  const mappings = getOvlColumnMappings();
  const keyColIdx = resolveOvlKeyColIndex(matchKey, mappings);
  const mutationCols = mappings.filter((m) => m.colIdx !== keyColIdx && m.field && m.field !== matchKey);

  const win = $('ovl-status-window');
  const bar = $('ovl-progress-bar');
  const title = $('ovl-status-title');
  const eta = $('ovl-status-eta');
  const metrics = $('ovl-status-metrics');
  const excBox = $('ovl-exceptions-box');
  win?.classList.remove('hidden');
  excBox?.classList.add('hidden');
  if (title) title.textContent = `Running Overlay Job ${jobId}...`;

  const docsByKey = new Map();
  const pool = state.allDocs?.length ? state.allDocs : (state.docs || []);
  pool.forEach((d) => {
    const k = String(d[matchKey] ?? d.control_number ?? d.doc_id ?? '').trim().toLowerCase();
    if (k) docsByKey.set(k, d);
  });

  const backendAllowed = new Set([
    'custodian', 'author', 'subject', 'sent_date', 'review_status',
    'privilege_tag', 'responsiveness', 'issue_tags', 'reviewer_notes', 'filename', 'production_tag',
  ]);
  const backendRows = [];
  const exceptions = [];
  let matched = 0;
  let fieldsMutated = 0;
  const t0 = performance.now();

  for (let i = 0; i < _ovlRows.length; i++) {
    const r = _ovlRows[i];
    const keyVal = String(r[keyColIdx] || '').trim();
    const targetDoc = keyVal ? docsByKey.get(keyVal.toLowerCase()) : null;
    if (!targetDoc) {
      exceptions.push(`Row ${i + 2}: Unmatched ${matchKey} "${keyVal || '(blank)'}"`);
    } else {
      matched += 1;
      for (const { colIdx, field } of mutationCols) {
        const incoming = String(r[colIdx] ?? '').trim();
        const current = String(targetDoc[field] ?? '').trim();
        let finalVal = incoming;
        if (mode === 'fill_blank') {
          if (current !== '' && current !== 'Pending' && current !== 'None' && current !== 'Unreviewed') continue;
        } else if (mode === 'append') {
          if (!incoming) continue;
          const parts = current ? current.split(/[;,]/).map((s) => s.trim()).filter(Boolean) : [];
          if (!parts.includes(incoming)) parts.push(incoming);
          finalVal = parts.join('; ');
        }
        targetDoc[field] = finalVal;
        const gridCopy = (state.docs || []).find((x) => x.doc_id === targetDoc.doc_id);
        if (gridCopy) gridCopy[field] = finalVal;
        fieldsMutated += 1;
        if (backendAllowed.has(field)) {
          backendRows.push({ doc_id: targetDoc.doc_id, field, new_value: finalVal });
        }
      }
    }
    const pct = Math.round(((i + 1) / _ovlRows.length) * 100);
    if (bar) bar.style.width = `${pct}%`;
    const elapsed = (performance.now() - t0) / 1000;
    const rate = (i + 1) / Math.max(0.05, elapsed);
    const rem = Math.max(0, (_ovlRows.length - (i + 1)) / rate);
    if (eta) eta.textContent = pct < 100 ? `ETA: ${rem.toFixed(1)}s (${Math.round(rate)} rows/s)` : `Persisting ${fieldsMutated} mutation(s)...`;
    if (metrics) metrics.textContent = `Job ${jobId} · ${i + 1}/${_ovlRows.length} processed · ${matched} matched · ${fieldsMutated} field(s) staged · ${exceptions.length} exception(s)`;
    if (i % 25 === 0) await new Promise((res) => setTimeout(res, 10));
  }

  let backendNote = '';
  if (backendRows.length) {
    try {
      const ovRes = await api('/api/overlays', {
        method: 'POST',
        body: JSON.stringify({
          ticket_id: ticketId,
          matter_code: state.activeMatterCode,
          description: `CSV Metadata Overlay Studio ${jobId} (${mode})`,
          rows: backendRows,
        }),
      });
      backendNote = ` · Committed ${ovRes.overlay.overlay_id}`;
    } catch (err) {
      // Fallback: persist coding fields via review workflow if Desk ticket validation isn't open
      const byDoc = new Map();
      backendRows.forEach((br) => {
        if (['responsiveness', 'privilege_tag', 'issue_tags', 'reviewer_notes'].includes(br.field)) {
          if (!byDoc.has(br.doc_id)) byDoc.set(br.doc_id, {});
          byDoc.get(br.doc_id)[br.field] = br.new_value;
        }
      });
      for (const [did, decs] of byDoc.entries()) {
        await api(`/api/review/documents/${encodeURIComponent(did)}/code`, {
          method: 'POST',
          body: JSON.stringify({ workspace_id: state.activeMatterCode, decisions: decs }),
        }).catch(() => {});
      }
      backendNote = ` · Applied (${err.message})`;
    }
  }

  const dur = `${((performance.now() - t0) / 1000).toFixed(2)}s`;
  if (title) title.textContent = `Overlay Job ${jobId} Finished${backendNote}`;
  if (eta) eta.textContent = `Completed in ${dur}`;
  if (exceptions.length && excBox) {
    excBox.innerHTML = `<strong>${exceptions.length} Exception(s):</strong><br/>` + exceptions.slice(0, 30).map((x) => x.replace(/</g, '&lt;')).join('<br/>');
    excBox.classList.remove('hidden');
  }
  hist.unshift({ job_id: jobId, ts: new Date().toLocaleString(), matched, exceptions: exceptions.length, duration: dur, mode });
  saveOvlHistory(hist);
  renderOvlHistory();
  renderDocs();
  renderSmartFilters();
});

// ===== TAG TREE & CONDITIONAL LOGIC STUDIO =====
function loadTagLogicRules() {
  const rules = matterSettingGet('tag_rules', []);
  return Array.isArray(rules) ? rules : [];
}
function saveTagLogicRules(rules) {
  matterSettingSet('tag_rules', rules);
}
function populateTagLogicDropdowns() {
  const ifSel = $('ts-rule-if');
  const thenSel = $('ts-rule-then');
  if (!ifSel || !thenSel) return;
  const tags = typeof getMatterTagObjects === 'function' ? getMatterTagObjects() : [];
  const stdOptions = [
    'Responsive',
    'Non-Responsive',
    'Privileged',
    'Attorney-Client',
    'Work Product',
    'Technical / Further Review',
  ];
  const buildOpts = (placeholder) => {
    const tagOpts = tags
      .map((t) => {
        const val = String(t.label || '').replace(/"/g, '&quot;');
        const disp = (t.group ? `${t.group} › ${t.label}` : t.label).replace(/</g, '&lt;');
        return `<option value="${val}">${disp}</option>`;
      })
      .join('');
    const stdHtml = stdOptions
      .map((s) => `<option value="${s.replace(/"/g, '&quot;')}">${s}</option>`)
      .join('');
    return `<option value="">${placeholder}</option>${
      tagOpts ? `<optgroup label="Matter Tags">${tagOpts}</optgroup>` : ''
    }<optgroup label="Standard Coding Fields">${stdHtml}</optgroup>`;
  };
  const prevIf = ifSel.value;
  const prevThen = thenSel.value;
  ifSel.innerHTML = buildOpts('Select IF Tag...');
  thenSel.innerHTML = buildOpts('Select THEN Tag...');
  if (prevIf) ifSel.value = prevIf;
  if (prevThen) thenSel.value = prevThen;
}

function renderTagLogicRules() {
  populateTagLogicDropdowns();
  const rules = loadTagLogicRules();
  if ($('ts-rule-count')) $('ts-rule-count').textContent = String(rules.length);
  const list = $('ts-rules-list');
  if (!list) return;
  const trashSvg = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
  list.innerHTML = rules.length
    ? rules.map((r, i) => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;font-size:12px;">
        <div>
          <span class="badge badge-open">IF</span> <strong>${String(r.ifTag).replace(/</g, '&lt;')}</strong>
          <span class="badge ${r.op === 'EXCLUDES' ? 'badge-warn' : 'badge-ok'}" style="margin:0 4px;">${r.op.replace('_', ' ')}</span>
          <strong>${String(r.thenTag).replace(/</g, '&lt;')}</strong>
        </div>
        <button type="button" class="ts-del-rule" data-ridx="${i}" title="Delete rule" aria-label="Delete rule" style="border:none;background:transparent;color:#94a3b8;padding:4px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;" onmouseover="this.style.color='#dc2626';this.style.background='#fef2f2'" onmouseout="this.style.color='#94a3b8';this.style.background='transparent'">${trashSvg}</button>
      </div>`).join('')
    : '<div class="muted" style="padding:14px;text-align:center;font-size:12px;">No conditional rules configured yet. Select IF / THEN tags above or click <strong>+ Load Standard eDiscovery Rules</strong>.</div>';
  list.querySelectorAll('.ts-del-rule').forEach((b) => {
    b.addEventListener('click', () => {
      const next = loadTagLogicRules();
      next.splice(Number(b.dataset.ridx), 1);
      saveTagLogicRules(next);
      renderTagLogicRules();
    });
  });
}
document.querySelectorAll('.tag-studio-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const isLogic = btn.dataset.tstab === 'logic';
    document.querySelectorAll('.tag-studio-tab').forEach((b) => {
      b.classList.toggle('btn-discovery', b === btn);
      b.classList.toggle('btn-secondary', b !== btn);
    });
    $('ts-pane-tree')?.classList.toggle('hidden', isLogic);
    $('ts-pane-logic')?.classList.toggle('hidden', !isLogic);
    if (isLogic) renderTagLogicRules();
  });
});
$('ts-add-rule-btn')?.addEventListener('click', () => {
  const ifTag = ($('ts-rule-if')?.value || '').trim();
  const thenTag = ($('ts-rule-then')?.value || '').trim();
  const op = $('ts-rule-op')?.value || 'EXCLUDES';
  if (!ifTag || !thenTag || ifTag.toLowerCase() === thenTag.toLowerCase()) return;
  const rules = loadTagLogicRules();
  rules.push({ ifTag, op, thenTag });
  saveTagLogicRules(rules);
  if ($('ts-rule-if')) $('ts-rule-if').value = '';
  if ($('ts-rule-then')) $('ts-rule-then').value = '';
  renderTagLogicRules();
});
$('ts-load-std-rules-btn')?.addEventListener('click', () => {
  const std = [
    { ifTag: 'Responsive', op: 'EXCLUDES', thenTag: 'Non-Responsive' },
    { ifTag: 'Hot Document', op: 'AUTO_APPLIES', thenTag: 'Responsive' },
    { ifTag: 'Attorney-Client Privileged', op: 'REQUIRES', thenTag: 'Privilege Basis' },
    { ifTag: 'Confidential — AEO', op: 'EXCLUDES', thenTag: 'Public / Non-Confidential' },
  ];
  saveTagLogicRules(std);
  renderTagLogicRules();
});

function validateAndApplyTagLogicRules() {
  const rules = loadTagLogicRules();
  if (!rules.length) return '';
  const activeTokens = new Set();
  const respVal = ($('code-resp')?.value || '').trim();
  const privVal = ($('code-priv')?.value || '').trim();
  if (respVal && respVal !== 'Pending') activeTokens.add(respVal.toLowerCase());
  if (privVal && privVal !== 'None') activeTokens.add(privVal.toLowerCase());
  document.querySelectorAll('#issue-tags-list input[type="checkbox"]:checked').forEach((cb) => {
    activeTokens.add(cb.value.trim().toLowerCase());
  });

  for (const r of rules) {
    const ifL = String(r.ifTag || '').trim().toLowerCase();
    const thenL = String(r.thenTag || '').trim().toLowerCase();
    if (!ifL || !thenL || !activeTokens.has(ifL)) continue;
    if (r.op === 'AUTO_APPLIES') {
      if (['responsive', 'non-responsive', 'hot doc'].includes(thenL) && $('code-resp')) {
        $('code-resp').value = r.thenTag;
        activeTokens.add(thenL);
      } else {
        document.querySelectorAll('#issue-tags-list input[type="checkbox"]').forEach((cb) => {
          if (cb.value.trim().toLowerCase() === thenL) {
            cb.checked = true;
            activeTokens.add(thenL);
          }
        });
      }
    } else if (r.op === 'EXCLUDES' && activeTokens.has(thenL)) {
      return `Rule Conflict: "${r.ifTag}" excludes "${r.thenTag}".`;
    } else if (r.op === 'REQUIRES' && !activeTokens.has(thenL)) {
      // Also allow group-level match (e.g., REQUIRES "Privilege Basis" satisfied by any checked tag in Privilege Basis group)
      const tagObjs = getMatterTagObjects();
      const groupSatisfied = tagObjs.some(
        (t) => t.group.toLowerCase() === thenL && activeTokens.has(t.label.toLowerCase())
      );
      if (!groupSatisfied) {
        return `Rule Requirement: "${r.ifTag}" requires "${r.thenTag}" to be selected.`;
      }
    }
  }
  return '';
}

['code-resp', 'code-priv'].forEach((id) => {
  $(id)?.addEventListener('change', () => {
    const err = validateAndApplyTagLogicRules();
    if (err) tracerInAppAlert(err);
  });
});
$('issue-tags-list')?.addEventListener('change', () => {
  if (typeof updateReviewFolderSelectionBadges === 'function') updateReviewFolderSelectionBadges($('issue-tags-list'));
  const err = validateAndApplyTagLogicRules();
  if (err) tracerInAppAlert(err);
});

// ===== REVIEW CODING: TAG SEARCH FILTER, FAMILY PROPAGATION & HIGH-SPEED HOTKEYS =====
$('coding-tag-search')?.addEventListener('input', (e) => {
  if (typeof applyReviewTagSearchFilter === 'function') {
    applyReviewTagSearchFilter(e.target.value);
  }
});

window.addEventListener('keydown', (e) => {
  if ($('tab-search')?.classList.contains('hidden')) return;
  if (!$('coding-hotkeys-toggle')?.checked || !state.selectedDoc) return;
  const tag = (e.target?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'r') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Responsive';
    tracerInAppAlert('Hotkey R: Marked Responsive');
  } else if (k === 'n') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Non-Responsive';
    tracerInAppAlert('Hotkey N: Marked Non-Responsive');
  } else if (k === 'p') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-priv')) $('code-priv').value = 'Attorney-Client Privileged';
    tracerInAppAlert('Hotkey P: Marked Attorney-Client Privileged');
  } else if (k === 'h') {
    if ($('code-status')) $('code-status').value = 'Reviewed';
    if ($('code-resp')) $('code-resp').value = 'Hot Doc';
    tracerInAppAlert('Hotkey H: Marked Hot Doc');
  }
});

// ===== MATTER VOLUME & INVENTORY POPUP (IN GRID ACTIONS DROPDOWN) =====
$('close-matter-inventory-modal')?.addEventListener('click', () => $('matter-inventory-modal')?.classList.add('hidden'));
$('open-matter-inventory-btn')?.addEventListener('click', () => {
  $('grid-actions-popover')?.classList.add('hidden');
  const docs = (state.allDocs && state.allDocs.length >= (state.docs || []).length) ? state.allDocs : (state.docs || []);
  const totalBytes = docs.reduce((s, d) => s + (Number(d.byte_size) || 0), 0);
  const textCount = docs.filter((d) => (d.text_preview || d.extracted_text || '').trim().length > 0).length;
  const imgCount = docs.filter((d) => ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff'].includes((d.file_ext || '').toLowerCase())).length;
  const emailCount = docs.filter((d) => ['eml', 'msg', 'pst', 'mbox'].includes((d.file_ext || '').toLowerCase())).length;
  const mediaCount = docs.filter((d) => ['mp4', 'mov', 'webm', 'avi', 'mkv', 'mp3', 'wav', 'ogg', 'm4a', 'flac'].includes((d.file_ext || '').toLowerCase())).length;
  const officeCount = Math.max(0, docs.length - emailCount - imgCount - mediaCount);
  if ($('minv-title')) $('minv-title').textContent = `Volume & Inventory — ${state.activeMatterName || 'Active Matter'}`;
  const body = $('minv-body');
  if (body) {
    body.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:14px;">
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 14px;">
          <div style="font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;">Total Documents / Natives</div>
          <div style="font-size:24px;font-weight:800;color:#1e3a8a;margin-top:4px;">${docs.length.toLocaleString()}</div>
        </div>
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 14px;">
          <div style="font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;">Extracted Text / OCR Indexed</div>
          <div style="font-size:24px;font-weight:800;color:#14532d;margin-top:4px;">${textCount.toLocaleString()}</div>
        </div>
        <div style="background:#faf5ff;border:1px solid #e9d5ff;border-radius:10px;padding:12px 14px;">
          <div style="font-size:11px;font-weight:700;color:#6b21a8;text-transform:uppercase;">Native Image Files</div>
          <div style="font-size:24px;font-weight:800;color:#581c87;margin-top:4px;">${imgCount.toLocaleString()}</div>
        </div>
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;">
          <div style="font-size:11px;font-weight:700;color:#475569;text-transform:uppercase;">Total Storage Footprint</div>
          <div style="font-size:24px;font-weight:800;color:#0f172a;margin-top:4px;">${(totalBytes / (1024 * 1024)).toFixed(2)} MB</div>
        </div>
      </div>
      <table class="data-table compact-table">
        <thead><tr><th>Content Category</th><th>Document Count</th></tr></thead>
        <tbody>
          <tr><td>Emails (.eml / .msg / .pst)</td><td><strong>${emailCount.toLocaleString()}</strong></td></tr>
          <tr><td>Office / PDF / Text Documents</td><td><strong>${officeCount.toLocaleString()}</strong></td></tr>
          <tr><td>Images (.jpg / .png / .tif / .heic)</td><td><strong>${imgCount.toLocaleString()}</strong></td></tr>
          <tr><td>Video &amp; Audio (.mp4 / .mov / .mp3 / .wav)</td><td><strong>${mediaCount.toLocaleString()}</strong></td></tr>
          <tr><td>Ingest Batches in Matter</td><td><strong>${(state.batches || []).length.toLocaleString()}</strong></td></tr>
        </tbody>
      </table>
    `;
  }
  $('matter-inventory-modal')?.classList.remove('hidden');
});

// ===== IN-APP MODAL PROMPT & TOAST ALERT (ZERO NATIVE BROWSER DIALOGS) =====
function tracerInAppAlert(message) {
  const toast = document.createElement('div');
  toast.textContent = String(message || '');
  toast.style.cssText = 'position:fixed;bottom:20px;right:20px;max-width:380px;background:#0f172a;color:#f8fafc;padding:10px 16px;border-radius:10px;font-size:12.5px;font-weight:500;box-shadow:0 12px 28px rgba(15,23,42,0.28);z-index:99999;';
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3400);
}

function tracerInAppPrompt(title, defaultVal = '') {
  return new Promise((resolve) => {
    document.getElementById('tracer-inapp-prompt-modal')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'tracer-inapp-prompt-modal';
    wrap.className = 'cols-modal-backdrop';
    wrap.style.zIndex = '99998';
    wrap.innerHTML = `
      <div class="cols-modal-card" style="max-width:440px;width:92vw;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <h3 style="margin:0;font-size:15px;color:#0f172a;">${String(title).replace(/</g, '&lt;')}</h3>
          <button type="button" id="tip-close" class="btn-modal-x" aria-label="Close">&times;</button>
        </div>
        <form id="tip-form" style="display:flex;flex-direction:column;gap:12px;">
          <input id="tip-input" type="text" value="${String(defaultVal ?? '').replace(/"/g, '&quot;')}" style="font-size:13px;" />
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" id="tip-cancel" class="btn-secondary btn-sm">Cancel</button>
            <button type="submit" class="btn-discovery btn-sm">Confirm</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(wrap);
    const inp = wrap.querySelector('#tip-input');
    setTimeout(() => { inp?.focus(); inp?.select(); }, 20);
    const finish = (val) => { wrap.remove(); resolve(val); };
    wrap.querySelector('#tip-close')?.addEventListener('click', () => finish(null));
    wrap.querySelector('#tip-cancel')?.addEventListener('click', () => finish(null));
    wrap.querySelector('#tip-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(inp ? inp.value : '');
    });
  });
}
