// Run with a local Drop that already has one drop for matter 1007 holding the example production zip.
// Usage: DROP_URL=http://127.0.0.1:4003 DROP_TOKEN=<staff token> node scripts/qc-drop-explorer.cjs
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const url = process.env.DROP_URL, token = process.env.DROP_TOKEN, out = process.env.SHOTS || '.';
(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((t) => localStorage.setItem('tracer_drop_staff_token', t), token);
  await page.goto(url);
  await page.locator('.mode-tab[data-tab="queue"]').click();
  await page.locator('#sx-toggle').waitFor({ state: 'visible' });
  await page.locator('#sx-toggle').click();
  page.on('dialog', (d) => d.accept());
  await page.locator('#sx-reset').click(); // start from the real layout every run
  await page.locator('#sx-msg', { hasText: 'Back to the original layout' }).waitFor();
  const open = async (name) => { await page.locator('#sx-list .sx-row', { hasText: name }).first().dblclick(); await page.waitForTimeout(250); };
  const pick = async (name) => { await page.locator('#sx-list .sx-row', { hasText: name }).first().click(); await page.waitForTimeout(500); };
  await page.waitForSelector('#sx-list .sx-row');
  await open('1007'); await open('FROM'); await open('DROP-2026-0001');
  await pick('Example_External_Production.zip');
  await page.locator('#sx-preview', { hasText: 'files in' }).waitFor();
  await page.screenshot({ path: `${out}/sx-1-zip-check.png` });
  assert.ok(await page.locator('#sx-extract').isEnabled());
  await page.locator('#sx-extract').click();
  await page.locator('#sx-msg', { hasText: 'Extracted' }).waitFor();
  console.log('MSG', await page.locator('#sx-msg').innerText());
  await open('Example_External_Production_extracted'); await open('Example_External_Production'); await open('DATA');
  await pick('loadfile.opt');
  await page.locator('#sx-view table').waitFor();
  await page.screenshot({ path: `${out}/sx-2-opt-table.png` });
  console.log('OPT warns doubled slashes:', await page.locator('.sx-warn-inline').count());
  // click a path in the load file: it opens that image from the production folder
  await page.locator('.sx-pathlink').first().click();
  await page.locator('.sx-img').waitFor({ timeout: 15000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/sx-3-tiff.png` });
  console.log('IMG size text:', (await page.locator('#sx-preview .muted').nth(1).innerText()).slice(0, 80));
  // text file
  await page.locator('.sx-crumb', { hasText: 'Example_External_Production' }).last().click();
  await open('TEXT'); await open('001'); await pick('EX000001.txt');
  await page.locator('#sx-preview .sx-pre').waitFor();
  assert.match(await page.locator('#sx-preview .sx-pre').innerText(), /Sample Contract Document 01/);
  // drag the zip into TO
  await page.locator('.sx-crumb', { hasText: 'DROP-2026-0001' }).click();
  await page.locator('#sx-list .sx-row', { hasText: 'Example_External_Production.zip' }).dragTo(page.locator('#sx-tree .sx-node', { hasText: 'TO' }));
  await page.locator('#sx-msg', { hasText: 'Moved' }).waitFor();
  assert.equal(await page.locator('#sx-list .sx-row', { hasText: 'Example_External_Production.zip' }).count(), 0);
  await page.locator('#sx-tree .sx-node', { hasText: 'TO' }).click();
  await page.waitForSelector('#sx-list .sx-row');
  assert.equal(await page.locator('#sx-list .sx-row', { hasText: 'Example_External_Production.zip' }).count(), 1);
  await page.screenshot({ path: `${out}/sx-4-moved.png` });
  assert.deepEqual(errors, []);
  console.log('PASS Drop explorer');
  await browser.close();
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
