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
    const results = await page.evaluate(async () => {
      const posts = [];
      tracerInAppAlert = () => {};
      tracerInAppPrompt = async () => 'PURGE';
      state.activeMatterCode = 'M';
      api = async (url, opts) => {
        if (opts?.method === 'POST') posts.push(JSON.parse(opts.body));
        if (url === '/api/documents/1') return {
          document: { doc_id: '1', matter_code: 'M', filename: 'a.txt', privilege_tag: 'Potentially Privileged' },
          full_text: 'example',
        };
        return [];
      };
      await openDocument('1');
      $('save-coding-btn').click();
      await new Promise(resolve => setTimeout(resolve, 30));
      await openDocument('1');
      $('code-priv').value = 'None';
      $('save-coding-btn').click();
      await new Promise(resolve => setTimeout(resolve, 30));
      const control = '2026 ACME_00000001';
      state.docs = [{ doc_id: '2', matter_code: 'M', control_number: control }];
      state.selectedDocIds = new Set(['2']);
      $('admin-purge-load-sel').click();
      $('admin-purge-ticket-input').value = 'T-1';
      $('admin-purge-reason-input').value = 'Synthetic test';
      $('admin-purge-exec-btn').click();
      await new Promise(resolve => setTimeout(resolve, 30));
      $('admin-purge-ctrl-input').value = control;
      $('admin-purge-ctrl-input').dispatchEvent(new Event('input'));
      $('admin-purge-exec-btn').click();
      await new Promise(resolve => setTimeout(resolve, 30));
      api = async url => url.endsWith('?before=2') ? [{ matter_code: 'M', purge_id: 1 }]
        : Array.from({ length: 1000 }, (_, i) => ({ matter_code: 'M', purge_id: 1001 - i }));
      const rows = await fetchPurgeAudit('M', true);
      let downloaded = false;
      HTMLAnchorElement.prototype.click = () => { downloaded = true; };
      state.purgeAudit = rows;
      state.activeMatterCode = 'B';
      api = async () => { throw Error('offline'); };
      $('admin-purge-export-audit').click();
      state._matterSettings = { code: 'B', values: { exclusions: 'old' } };
      await putMatterSetting('B', 'exclusions', 'new', { immediate: true });
      return [posts[0].decisions.privilege_tag, posts[1].decisions.privilege_tag, posts[2].doc_ids, posts[3].control_numbers,
        rows.length, downloaded, matterSettingGet('exclusions')];
    });
    assert.deepEqual(results, ['Potentially Privileged', 'None', ['2'], ['2026 ACME_00000001'], 1001, false, 'old']);
    assert.deepEqual(errors, []);
    console.log('PASS matter');
  } finally {
    await browser.close();
  }
})();
