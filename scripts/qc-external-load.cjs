// Run from the repository root with Chrome and playwright-core installed.
// All requests are intercepted. The test never connects to a Tracer gateway.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
const dat = file('HARBOR_VOL001.dat', [
  ['BegBates', 'EndBates', 'Custodian', 'FileName', 'Subject', 'Date', 'Time'],
  ['HBR000001', 'HBR000002', 'Jordan Park', 'Forecast.xlsx', 'Quarterly forecast', '2026-07-16', '11:42'],
  ['HBR000003', 'HBR000003', 'Sam Lee', 'Memo.docx', 'Budget review', '2026-07-18', '09:20'],
].map(row => row.map(x => 'þ' + x + 'þ').join('\x14')).join('\r\n'));
const opt = file('HARBOR_VOL001.opt', [
  'HBR000001,VOL001,IMAGES/001.tif,Y,,,2',
  'HBR000002,VOL001,IMAGES/002.tif,,,,',
  'HBR000003,VOL001,IMAGES/003.tif,Y,,,1',
].join('\r\n'));

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 880 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  const posts = [];
  let outcome = 'success';
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.host !== 'localhost') return route.abort();
    if (url.pathname.startsWith('/api/')) {
      if (req.method() === 'POST') posts.push([url.pathname, req.postDataJSON()]);
      if (url.pathname === '/api/ingest/json') {
        const json = outcome === 'missing' ? { receipt: { receipt_id: 'R1' } } : { batch: { batch_id: 'B1' } };
        return route.fulfill({ status: 201, json });
      }
      if (url.pathname.endsWith('/publish')) {
        return outcome === 'failure' ? route.fulfill({ status: 400, json: { error: 'Not ready' } })
          : route.fulfill({ json: { batch_id: 'B1', docs_published: 1 } });
      }
      return route.fulfill({ json: [] });
    }
    const asset = path.join('web/ediscovery', url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
  });
  await page.goto('http://localhost/');
  await page.evaluate(() => {
    state.activeMatterCode = 'HBR-26';
    state.activeMatterName = 'Harbor';
    state.batches = [{ ticket_id: '123' }];
    $('ing-ticket').value = '123';
    connectLogWebSocket = () => {};
    refreshAll = async () => {};
    tracerInAppAlert = () => {};
    showWorkspace();
    switchMatterApp('ingest');
  });
  const el = id => page.locator('#ext-' + id);
  const expectCount = (key, n) => page.waitForFunction(([key, n]) =>
    document.getElementById('ext-stat-' + key).textContent.trim() === String(n), [key, n]);
  const fits = async () => {
    const overflow = await page.locator('#tab-ingest').evaluate(panel => panel.scrollWidth - panel.clientWidth);
    assert.ok(overflow <= 1, width + 'px viewport overflows by ' + overflow + 'px');
  };
  await page.locator('#open-ext-load-tab-btn').click();
  // Volume name and job number start empty, with no example text, even when the Ingest form has a job number.
  assert.equal(await el('vol-name').inputValue(), '');
  assert.equal(await el('ticket').inputValue(), '');
  assert.equal(await el('vol-name').getAttribute('placeholder'), null);
  assert.equal(await el('ticket').getAttribute('placeholder'), null);
  assert.ok(await el('run-import-btn').isDisabled());
  await fits();
  await el('vol-name').fill('HARBOR_VOL001');
  await el('delim-select').selectOption('custom');
  await el('custom-col-delim').fill('|');
  await fits();
  await el('dat-file').setInputFiles(file('Pipe.txt', 'BegBates|Subject\nP1|Example'));
  await expectCount('records', 1);
  assert.equal(await page.locator('.ext-map-sel').count(), 2);
  await el('reset').click();
  await expectCount('records', 0);
  await el('delim-select').selectOption('auto');
  await el('dat-file').setInputFiles(dat);
  await expectCount('records', 2);
  await el('opt-file').evaluate((input, text) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([text], 'HARBOR_VOL001.opt'));
    input.closest('label').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  }, opt.buffer.toString());
  await expectCount('opt', 3);
  const fields = page.locator('#ext-mapping-table-wrap .ext-map-sel');
  assert.equal(await fields.count(), 7);
  assert.equal(await fields.first().inputValue(), 'beg_bates');
  await fields.nth(6).selectOption('beg_bates');
  assert.ok(await el('run-import-btn').isDisabled());
  await fields.nth(6).selectOption('author');
  await expectCount('mapped', 7);
  await fields.nth(6).selectOption('');
  await expectCount('mapped', 6);
  await fits();
  await page.locator('#ext-merge summary').click();
  await el('merge-date-col').selectOption('5');
  await el('merge-time-col').selectOption('6');
  await el('merge-dt-btn').click();
  assert.equal(await fields.count(), 8);
  assert.match(await el('mapping-table-wrap').innerText(), /2026-07-16 11:42/);
  await el('scan-verify-btn').click();
  assert.ok(await el('load-status-msg').isVisible());
  await el('ticket').fill('123');
  await el('run-import-btn').click();
  await page.waitForFunction(() => !document.getElementById('ext-run-import-btn').disabled);
  assert.deepEqual(posts.map(p => p[0]), ['/api/ingest/json', '/api/batches/B1/publish']);
  const payload = posts[0][1];
  assert.equal(payload.matter_code, 'HBR-26');
  assert.equal(payload.files.length, 2);
  assert.match(payload.files[0].content_utf8, /X-BegBates: HBR000001/);
  assert.match(payload.files[0].content_utf8, /X-EndBates: HBR000002/);
  assert.equal(payload.control_prefix, 'HARBOR_VOL001');
  assert.equal(payload.ticket_id, '123');
  await page.locator('input[name="ext-load-mode"][value="pdf"]').evaluate(radio => radio.click());
  assert.ok(await el('run-import-btn').isDisabled());
  await expectCount('records', 0);
  await fits();
  await el('pdf-files').setInputFiles(file('ABC001-ABC002.pdf', '%PDF-1.4\n/Type /Page\n/Type /Page\n%%EOF'));
  await expectCount('records', 1);
  assert.match(await el('mapping-table-wrap').innerText(), /ABC001/);
  await page.locator('input[name="ext-load-mode"][value="edrm"]').evaluate(radio => radio.click());
  await el('dat-file').setInputFiles(file('Supplement_'.repeat(12) + '.csv', 'BegBates,Subject\nS001,"Price, final"'));
  await expectCount('records', 1);
  assert.match(await el('mapping-table-wrap').innerText(), /Price, final/);
  await fits();
  // Path edits, path verification, custodian update, and the clear (X) button.
  await el('dat-file').setInputFiles(file('Paths.csv', 'BegBates,Custodian,NativePath,TextPath,ImagePath\nS001,jordan park,C:\\old\\a.xlsx,TEXT/a.pdf,IMAGES/001.tif'));
  await expectCount('records', 1);
  assert.equal(await page.locator('#ext-load-archive, #ext-zip-file').count(), 0);
  // Each path column has its own gear that opens a panel for just that path.
  const gearFor = (row) => page.locator('#ext-mapping-table-wrap tbody tr').nth(row).locator('.ext-path-gear');
  const rowChanged = (row) => page.locator('#ext-mapping-table-wrap tbody tr').nth(row).evaluate(tr => tr.classList.contains('ext-row-changed'));
  assert.equal(await page.locator('#ext-mapping-table-wrap .ext-path-gear:visible').count(), 3);
  assert.ok(!(await gearFor(0).isVisible()));
  await gearFor(2).click();
  assert.match(await el('path-title').innerText(), /Native path options/);
  await el('p-find').fill('C:\\old');
  await el('p-repl').fill('NATIVES');
  await el('p-suf').fill('.bak');
  await el('paths-apply').click();
  assert.match(await el('paths-result').innerText(), /Updated 1 path/);
  await el('paths-verify').click();
  assert.match(await el('paths-result').innerText(), /NATIVES\\a\.xlsx\.bak/);
  await page.keyboard.press('Escape');
  // An edited path highlights its own row only.
  assert.ok(await rowChanged(2));
  assert.ok(!(await rowChanged(3)));
  assert.match(await page.locator('#ext-mapping-table-wrap tbody tr').nth(2).locator('.ext-match').innerText(), /Updated/);
  await gearFor(2).click();
  await el('paths-undo').click();
  await page.keyboard.press('Escape');
  assert.ok(!(await rowChanged(2)));
  // The Text panel checks the text column, not the native one.
  await gearFor(3).click();
  assert.match(await el('path-title').innerText(), /Text path options/);
  await el('paths-verify').click();
  assert.match(await el('paths-result').innerText(), /Text: 1 path\(s\) are not txt/);
  assert.doesNotMatch(await el('paths-result').innerText(), /Native:/);
  await page.keyboard.press('Escape');
  // Doubled backslashes in the load file are flagged and can be fixed in one click.
  await el('dat-file').setInputFiles(file('Dbl.csv', 'BegBates,Custodian,NativePath,TextPath,ImagePath\nS001,jordan park,NATIVES\\\\a.xlsx,TEXT\\\\001\\\\EX000010.txt,IMAGES/001.tif'));
  await expectCount('records', 1);
  await gearFor(3).click();
  await el('paths-verify').click();
  assert.match(await el('paths-result').innerText(), /Text: 1 path\(s\) have doubled slashes/);
  await el('paths-fix').click();
  assert.match(await el('paths-result').innerText(), /Fixed doubled backslashes in 1 path/);
  await el('paths-verify').click();
  assert.doesNotMatch(await el('paths-result').innerText(), /doubled slashes/);
  assert.equal(await page.evaluate(() => _extParsedRows[0][3]), 'TEXT\\001\\EX000010.txt');
  assert.equal(await page.evaluate(() => _extParsedRows[0][2]), 'NATIVES\\\\a.xlsx');
  await el('paths-undo').click();
  assert.equal(await page.evaluate(() => _extParsedRows[0][3]), 'TEXT\\\\001\\\\EX000010.txt');
  await page.keyboard.press('Escape');
  await el('dat-file').setInputFiles(file('Paths.csv', 'BegBates,Custodian,NativePath,TextPath,ImagePath\nS001,jordan park,C:\\old\\a.xlsx,TEXT/a.pdf,IMAGES/001.tif'));
  await expectCount('records', 1);
  // Without the production folder, Verify must not claim the files are fine.
  await gearFor(2).click();
  await el('paths-verify').click();
  assert.match(await el('paths-result').innerText(), /files were NOT checked/);
  assert.doesNotMatch(await el('paths-result').innerText(), /^All paths look good/);
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'extload-'));
  fs.mkdirSync(path.join(folder, 'TEXT')); fs.mkdirSync(path.join(folder, 'IMAGES'));
  fs.writeFileSync(path.join(folder, 'TEXT', 'a.pdf'), 'x'); fs.writeFileSync(path.join(folder, 'IMAGES', '001.tif'), 'x');
  await el('paths-folder').setInputFiles(folder);
  await page.waitForFunction(() => extFolderIndex && extFolderIndex.size > 0);
  await el('paths-verify').click();
  assert.match(await el('paths-result').innerText(), /Native: 1 file\(s\) not found/);
  await page.keyboard.press('Escape');
  await gearFor(4).click();
  await el('paths-verify').click();
  assert.doesNotMatch(await el('paths-result').innerText(), /not found/);
  fs.rmSync(folder, { recursive: true, force: true });
  await page.keyboard.press('Escape');
  assert.ok(!(await el('cust-dialog').isVisible()));
  const optsBtn = page.locator('#ext-mapping-table-wrap .ext-cust-opts').nth(1);
  assert.ok(await optsBtn.isVisible());
  assert.equal(await page.locator('#ext-mapping-table-wrap .ext-cust-opts:visible').count(), 1);
  await optsBtn.click();
  assert.ok(await el('cust-dialog').isVisible());
  await el('cust-override').check();
  await el('cust-all').fill('Jordan Park');
  assert.equal(await page.evaluate(() => extCustodianFor('jordan park', 'x')), 'Jordan Park');
  await el('cust-all').fill('');
  assert.equal(await page.locator('.ext-cust-rename').count(), 1);
  await page.locator('.ext-cust-rename').fill('Jordan R. Park');
  assert.equal(await page.evaluate(() => extCustodianFor('jordan park', 'x')), 'Jordan R. Park');
  // Adding a custodian in the dialog saves it for the matter right away, and it can be removed again.
  await page.evaluate(() => { msCache().code = 'HBR-26'; msCache().values = {}; });
  await page.route('**/api/matters/*/settings/ingest_custodians', route => route.fulfill({ json: {} }));
  await el('cust-add').fill('Riley Stone');
  await el('cust-add-btn').click();
  await page.waitForFunction(() => extSavedCustodians().includes('Riley Stone'));
  await page.waitForFunction(() => /Riley Stone/.test(document.getElementById('ext-cust-chips').innerText));
  // The dropdown lists every saved custodian even though the box already holds a name.
  await page.locator('.ext-cust-rename').locator('xpath=following-sibling::button').click();
  assert.ok(await el('combo-menu').isVisible());
  assert.match(await el('combo-menu').innerText(), /Riley Stone/);
  await page.locator('.ext-combo-opt', { hasText: 'Riley Stone' }).click();
  assert.equal(await page.locator('.ext-cust-rename').inputValue(), 'Riley Stone');
  assert.ok(!(await el('combo-menu').isVisible()));
  await page.locator('.ext-chip-x[data-name="Riley Stone"]').click();
  await page.waitForFunction(() => !extSavedCustodians().includes('Riley Stone'));
  await page.locator('.ext-cust-rename').fill('Jordan R. Park');
  await page.keyboard.press('Escape');
  assert.ok(!(await el('combo-menu').isVisible()));
  assert.ok(await el('cust-dialog').isVisible());
  await page.keyboard.press('Escape');
  assert.ok(!(await el('cust-dialog').isVisible()));
  assert.match(await optsBtn.getAttribute('title'), /changed/);
  // The Custodian row is marked and a note explains the change.
  assert.ok(await page.locator('#ext-mapping-table-wrap tr.ext-row-changed').count() === 1);
  assert.match(await el('cust-note-text').innerText(), /Custodian updated: 1 name changed/);
  assert.match(await page.locator('#ext-mapping-table-wrap tr.ext-row-changed .ext-match').innerText(), /Updated/);
  // Pressing inside the box and releasing on the backdrop must not close it.
  await optsBtn.click();
  const box = await el('cust-dialog').boundingBox();
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x - 20, box.y - 20);
  await page.mouse.up();
  assert.ok(await el('cust-dialog').isVisible());
  await page.keyboard.press('Escape');
  const custSel = page.locator('#ext-mapping-table-wrap .ext-map-sel').nth(1);
  assert.equal(await custSel.inputValue(), 'custodian');
  const clearBtn = page.locator('.ext-clear-map').nth(1);
  assert.ok(!(await clearBtn.isVisible()));
  await custSel.hover();
  assert.ok(await clearBtn.isVisible());
  await clearBtn.click();
  assert.equal(await custSel.inputValue(), '');
  await el('ticket').fill('');
  await el('run-import-btn').click();
  assert.match(await el('load-status-msg').innerText(), /job number/i);
  await el('ticket').fill('Job 1058');
  for (outcome of ['failure', 'missing']) {
    posts.length = 0;
    await el('run-import-btn').click();
    await page.waitForFunction(() => !document.getElementById('ext-run-import-btn').disabled);
    assert.equal(posts.length, outcome === 'failure' ? 2 : 1);
    assert.match(await el('load-status-msg').innerText(), /unconfirmed|could not be confirmed|check ingest jobs/i);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tracer_prod_sets')).length), 1);
  }
  await page.evaluate(() => {
    state.activeMatterCode = 'HBR-27';
    switchMatterApp('ingest');
  });
  await expectCount('records', 0);
  assert.ok(await el('run-import-btn').isDisabled());
  // A custodian typed as an override is saved on the server (matter setting) and offered on later loads.
  await page.evaluate(() => { msCache().code = 'HBR-27'; msCache().values = {}; });
  const saved = [];
  await page.route('**/api/matters/*/settings/ingest_custodians', route => {
    saved.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  assert.equal(await page.evaluate(async () => { await extRememberCustodians(['Casey Doe', 'casey doe']); return extSavedCustodians().filter((n) => /casey/i.test(n)).length; }), 1);
  assert.ok(await page.evaluate(() => extExistingCustodians().includes('Casey Doe')));
  await page.waitForFunction(() => true);
  assert.deepEqual(saved, [{ value: ['Casey Doe'] }]);
  // Production DAT: Date Sent uses MM/DD/YYYY with slashes, Time Sent is HH:MM:SS.
  const sent = await page.evaluate(() => [
    '2001-05-14T10:30:45', '2001-05-14 09:05', '2001-05-14', '5/4/2001 1:07 PM', 'not a date', '',
  ].map((v) => splitSentDateTime(v)));
  assert.deepEqual(sent, [
    { date: '05/14/2001', time: '10:30:45 AM' }, { date: '05/14/2001', time: '09:05:00 AM' }, { date: '05/14/2001', time: '' },
    { date: '05/04/2001', time: '01:07:00 PM' }, { date: 'not a date', time: '' }, { date: '', time: '' },
  ]);
  assert.equal(await page.evaluate(() => getProdRowFieldValue({ d: { sent_date: '2001-05-14T10:30:45' }, bates: 'X1', stamp: '' }, 'date_sent', false)), '05/14/2001');
  assert.equal(await page.evaluate(() => getProdRowFieldValue({ d: { sent_date: '2001-05-14T10:30:45' }, bates: 'X1', stamp: '' }, 'time_sent', false)), '10:30:45 AM');
  assert.deepEqual(await page.evaluate(() => ['2001-05-14T00:15:00', '2001-05-14T12:00:00', '2001-05-14T23:59:59'].map((v) => splitSentDateTime(v).time)), ['12:15:00 AM', '12:00:00 PM', '11:59:59 PM']);
  assert.deepEqual(await page.evaluate(() => _psFieldState.filter((f) => f.key === 'date_sent' || f.key === 'time_sent').map((f) => [f.header, f.enabled])), [['DATE_SENT', true], ['TIME_SENT', true]]);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('PASS External Load at ' + width + 'px');
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const width of [1440, 1024, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})();
