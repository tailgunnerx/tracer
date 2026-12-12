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
      // Build a minimal mixed-orientation PDF with the only text in the last batch.
      const stream = 'BT /F1 14 Tf 30 300 Td (Needle) Tj ET\n';
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 5 /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] >>',
        ...[0, 90, 0, 0, 0].map((angle, i) =>
          '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 600] /Rotate ' + angle +
          ' /Resources << /Font << /F1 8 0 R >> >> ' + (i === 4 ? '/Contents 9 0 R' : '') + ' >>'),
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
      ];
      let pdf = '%PDF-1.4\n';
      const offsets = [];
      objects.forEach((obj, i) => {
        offsets.push(pdf.length);
        pdf += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
      });
      const start = pdf.length;
      pdf += 'xref\n0 10\n0000000000 65535 f \n' +
        offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
        'trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF';
      const host = $('doc-viewer');
      document.body.append(host);
      host.style.cssText = 'display:block;width:500px;height:400px;';
      host.addEventListener('tracerpdf:pagesadded', () => {
        const input = host.querySelector('.tracer-pdf-pagein');
        input.value = '5';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        $('viewer-find-input').value = 'Needle';
        runInlineViewerFind(false);
      }, { once: true });
      const viewer = await TracerPdfViewer.mount(host, new TextEncoder().encode(pdf).buffer, { height: '400px' });
      const landscape = () => [...host.querySelectorAll('.tracer-pdf-page')].slice(0, 2)
        .map(el => parseInt(el.style.width) > parseInt(el.style.height));
      const snapshot = () => [landscape(), viewer.currentPage, host.querySelectorAll('mark.tracer-find-hit').length];
      const initial = snapshot();
      await new Promise(resolve => {
        host.addEventListener('tracerpdf:pagesadded', e => {
          if (e.detail.pages === 5) resolve();
        });
        host.querySelector('[data-act=rotate]').click();
      });
      return [initial, snapshot()];
    });
    assert.deepEqual(result, [[[false, true], 5, 1], [[true, false], 5, 1]]);
    await page.goto('http://localhost/timeline.html');
    const timeline = await page.evaluate(async () => {
      activeMatterCode = 'M';
      _matterExhibits = [{ id: '1', title: 'Example', filename: 'a.pdf', content_type: 'application/pdf', size_bytes: 1 }];
      let release;
      fetch = () => new Promise(resolve => { release = resolve; });
      const pending = previewExhibit('1');
      const modal = $('exhibit-preview-modal');
      const shown = !modal.classList.contains('hidden') && $('preview-exh-body').textContent.includes('Loading');
      closeModal('exhibit-preview-modal');
      release({ ok: false, status: 404 });
      await pending;
      return [shown, modal.classList.contains('hidden')];
    });
    assert.deepEqual(timeline, [true, true]);
    assert.deepEqual(errors, []);
    console.log('PASS pdf');
  } finally {
    await browser.close();
  }
})();
