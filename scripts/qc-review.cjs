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
    const result = await page.evaluate(async () => {
      tracerInAppAlert = () => {};
      let finish, release, family, target;
      const doc = id => ({ document: { doc_id: id, matter_code: 'B', filename: id + '.txt' },
        full_text: 'sample', has_rendered_image: id === 'B' });
      api = async url => {
        if (url.endsWith('/A1')) return new Promise(r => { finish = r; });
        if (url.endsWith('/A/family')) return new Promise(r => { family = r; });
        if (url.endsWith('/code')) { target = url; return {}; }
        if (url.endsWith('/C')) throw Error('offline');
        if (url.endsWith('/family')) return [];
        if (url.startsWith('/api/documents/')) return doc(url.split('/').pop());
        return [];
      };
      state.activeMatterCode = 'A';
      const stale = openDocument('A1');
      await openMatterWorkspace('B', 'Matter B', 'B');
      finish({ document: { doc_id: 'A1', matter_code: 'A' }, full_text: 'old' });
      await stale;
      const empty = !state.selectedDoc && !state.docs.some(d => d.doc_id === 'A1');
      await openDocument('A');
      const ready = new Promise(resolve => {
        fetch = () => new Promise(r => { release = r; resolve(); });
      });
      const pending = openDocument('B');
      await ready;
      const disabled = $('save-coding-btn').disabled;
      await openDocument('C');
      release({ ok: false });
      await pending;
      const label = $('coding-doc-id').textContent;
      $('save-coding-btn').click();
      await new Promise(r => setTimeout(r, 30));
      state.currentFamilyNodes = [{ doc_id: 'prior' }];
      await openDocument('D');
      const cleared = state.currentFamilyNodes.length === 0;
      family([{ doc_id: 'old', filename: 'old.txt', byte_size: 12 }]);
      await new Promise(r => setTimeout(r, 0));
      return [empty, disabled, cleared, label, target, state.currentFamilyNodes.length];
    });
    assert.deepEqual(result, [true, true, true, 'A', '/api/review/documents/A/code', 0]);
    assert.deepEqual(errors, []);
    console.log('PASS review');
  } finally {
    await browser.close();
  }
})();
