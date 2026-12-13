// Run from repo root with playwright-core installed and Chrome available.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.host !== 'localhost') return route.abort();
      const file = path.join('web/ediscovery', url.pathname === '/' ? 'index.html' : url.pathname);
      if (!fs.existsSync(file)) return route.fulfill({ json: [] });
      return route.fulfill({ path: file, ...(file.endsWith('.mjs') ? { contentType: 'text/javascript' } : {}) });
    });
    await page.goto('http://localhost/');
    page.setDefaultTimeout(4000);
    await page.evaluate(async () => {
      state.activeMatterCode = 'QC';
      state.user = { display_name: 'Reviewer', email: 'review@example.org', scopes: [] };
      state.filters = {};
      state.viewerTab = 'text';
      const docs = [
        { doc_id: 'A', processing_tags: ['Large Document', 'Partially Indexed', 'Incomplete Extraction'] },
        { doc_id: 'B', processing_tags: ['OCR Required'], ocr_status: 'QUEUED_FOR_OCR' },
        { doc_id: 'C' },
        { doc_id: 'D', processing_tags: ['Extraction Failed', 'Password Protected'] },
      ].map(d => ({ matter_code: 'QC', filename: d.doc_id + '.png', file_ext: 'png', ...d }));
      api = async url => {
        if (url.includes('/documents?')) {
          window.lastReviewQuery = new URL(url, location.origin).searchParams;
          return structuredClone(docs);
        }
        if (url.endsWith('/ocr')) {
          const ocr = { ocr_status: 'COMPLETED', processing_tags: [], extracted_text: 'updated text' };
          Object.assign(docs[1], ocr);
          return ocr;
        }
        if (url.endsWith('/family')) return [];
        return { document: structuredClone(docs.find(d => url.endsWith('/' + d.doc_id))), full_text: 'sample' };
      };
      showWorkspace();
      switchMatterApp('search');
      await loadDocuments();
      state.exceptions = [{ error_code: 'PASSWORD_PROTECTED', source_name: 'sealed.pdf' }];
      $('ingest-exc-filter').value = 'Password Protected';
      renderExceptions();
    });
    assert.equal(await page.locator('#exceptions-tbody .btn-err-info').textContent(), 'Password Protected');
    assert.equal(await page.locator('#docs-tbody .processing-tag, #docs-thead [data-col="processing_tags"]').count(), 0);
    assert.equal(await page.locator('#smart-filters [data-key="processing"]').count(), 6);
    assert.deepEqual(await page.evaluate(() => savedGridColumns(['control_number', 'processing_tags'])), ['control_number']);
    assert.equal(await page.evaluate(() => ALL_METADATA_COLS.some(col => col.key === 'processing_tags')), false);
    await page.fill('#meta-narrow-input', 'partially');
    await page.click('[data-key="processing"][data-val="Partially Indexed"]');
    await page.waitForFunction(() => state.docs.length === 1);
    assert.equal(await page.evaluate(() => window.lastReviewQuery.get('q')), 'processing:Partially Indexed');
    await page.fill('#left-search-q', 'sample');
    await page.evaluate(() => loadDocuments());
    assert.deepEqual(await page.evaluate(() => ['q', 'processing_tag'].map(k => window.lastReviewQuery.get(k))),
      ['sample', 'Partially Indexed']);
    assert.equal(await page.locator('#docs-tbody tr').getAttribute('data-id'), 'A');
    assert.equal(await page.evaluate(() => evalAdvCond({ field: 'processing_tags', op: 'eq', value: 'Partially Indexed' }, state.docs[0])), true);
    await page.evaluate(() => openDocument('A'));
    assert.match(await page.innerText('#processing-notice'), /native file/);
    await page.click('[data-vtab="metadata"]');
    assert.equal(await page.locator('#doc-viewer .processing-tag').count(), 3);
    assert.equal(await page.locator('#issue-tags-list .processing-tag').count(), 0);
    await page.click('#clear-filters');
    await page.waitForFunction(() => state.docs.length === 4);
    for (const [button, rows] of [['grid', 5], ['processing', 4]]) {
      const pending = page.waitForEvent('download');
      await page.click('#btn-grid-actions-menu');
      await page.click('#btn-export-' + button + '-csv');
      const csv = fs.readFileSync(await (await pending).path(), 'utf8');
      assert.match(csv, /ProcessingTags/);
      assert.match(csv, /Large Document; Partially Indexed; Incomplete Extraction/);
      assert.equal(csv.split('\r\n').length, rows);
    }
    await page.fill('#meta-narrow-input', 'OCR Required');
    await page.click('[data-key="processing"][data-val="OCR Required"]');
    await page.waitForFunction(() => state.docs.length === 1);
    await page.evaluate(() => openDocument('B'));
    await page.click('#btn-ocr');
    await page.waitForFunction(() => state.docs.length === 0 && state.selectedDocText === 'updated text');
    assert.equal(await page.isVisible('#processing-notice'), false);
    assert.deepEqual(await page.evaluate(() => state.allDocs.find(d => d.doc_id === 'B').processing_tags), []);
    await page.click('#clear-filters');
    await page.waitForFunction(() => state.docs.length === 4);
    await page.evaluate(() => openDocument('C'));
    assert.equal(await page.isVisible('#processing-notice'), false);
    await page.evaluate(() => {
      api = async () => ({ ocr_status: 'OCR_EMPTY', characters: 0, processing_tags: ['OCR Required', 'Extraction Failed'] });
    });
    await page.click('#btn-ocr');
    assert.match(await page.innerText('#preview-action-banner'), /Extraction failed/);
    assert.match(await page.innerText('#processing-notice'), /native file/);
    assert.deepEqual(errors, []);
    console.log('PASS processing tags, searches, viewer, OCR, exceptions and Review CSVs');
  } finally {
    await browser.close();
  }
})();
