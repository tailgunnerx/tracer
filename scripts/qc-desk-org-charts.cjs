// From the repository root, build ticketing-gateway and install playwright-core first.
// Starts a loopback-only server with a disposable database and test accounts, then works through a
// reorganisation in the browser: draft a new org chart beside the one in use, preview what changes,
// move people, make it the chart in use, and look at the archived one.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const net = require('node:net');

(async () => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  await once(probe, 'close');
  const base = 'http://127.0.0.1:' + port;
  const password = randomUUID(), service = randomUUID();
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'desk-charts-'));
  const exe = path.resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'ticketing-gateway' + (process.platform === 'win32' ? '.exe' : ''));
  const server = spawn(exe, [], { windowsHide: true, env: {
    ...process.env, TICKETING_PORT: String(port), TRACER_BIND_ADDR: '127.0.0.1',
    TICKETING_DATA_DIR: root, WEB_ROOT: path.resolve('web/ticketing'), TRACER_DEMO_MODE: '0',
    TRACER_JWT_SECRET: randomUUID(), TRACER_INTERNAL_SERVICE_KEY: service,
    TRACER_ADMIN_EMAIL: 'owner@example.test', TRACER_ADMIN_PASSWORD: password,
  } });
  let browser;
  const errors = [];
  try {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await fetch(base + '/api/setup/status').then(r => r.ok).catch(() => false)) break;
      await delay(150);
    }
    const call = async (token, method, url, body) => {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const signIn = async (email) => (await call(null, 'POST', '/api/auth/login', { email, password })).body.token;
    const owner = await signIn('owner@example.test');
    const tokens = {};
    for (const [name, role] of [['ann', 'Accounting'], ['pia', 'Paralegal'], ['pat', 'Project Manager']]) {
      const made = await call(owner, 'POST', '/api/staff', { email: name + '@example.test', display_name: name, role, password, desk_access: true, discovery_access: false });
      assert.ok(made.status < 300, 'create ' + name);
      tokens[name] = await signIn(name + '@example.test');
    }
    const mine = async (who) => (await call(tokens[who], 'GET', '/api/roles')).body.mine;
    const liveNames = async () => (await call(owner, 'GET', '/api/roles')).body.roles.map(r => r.name);
    assert.equal((await call(tokens.ann, 'GET', '/api/org-charts')).status, 403, 'only administrators manage charts');
    assert.deepEqual(await mine('ann'), ['invoices']);

    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => d.accept());
    await page.route('https://**/*', r => r.abort());
    await page.goto(base + '/?view=desk');
    await page.fill('#email', 'owner@example.test');
    await page.fill('#password', password);
    await page.click('#login-submit');
    await page.selectOption('#desk-workspace', 'client');
    await page.click('[data-rail="directory"]');
    await page.click('[data-admin-tab="roles"]');
    const rows = page.locator('.role-rows li');
    await rows.first().waitFor();
    const pick = page.locator('#rl-chart-pick');
    assert.equal(await pick.inputValue(), 'live');
    assert.match(await page.locator('#rl-charts').innerText(), /in use, so changes here apply to everyone right away/);

    // Start a draft as a copy of the chart in use.
    await page.click('[data-chart-new]');
    await page.fill('#rl-new-name', '2027 structure');
    await page.click('[data-chart-create] button[type=submit]');
    await page.locator('.rl-draft').waitFor();
    assert.equal(await page.locator('#rl-chart-name').inputValue(), '2027 structure');
    assert.match(await page.locator('#rl-charts').innerText(), /Not in use yet/);
    const liveCount = (await liveNames()).length;
    assert.equal(await rows.count(), liveCount, 'a draft starts as a copy');

    // In a draft any role can go, even one people hold today. Add the new role and save.
    await page.getByRole('button', { name: 'Remove Accounting' }).click();
    await page.getByRole('button', { name: 'Remove Paralegal' }).click();
    await page.click('#role-add');
    await page.locator('.role-rows li:last-child .role-title').fill('Finance Lead');
    await page.locator('.role-rows li:last-child .role-title').blur();
    await page.locator('.role-rows li:last-child .role-can summary').click();
    await page.locator('.role-rows li:last-child [data-ability="invoices"]').check();
    await page.click('#role-save');
    await page.locator('#roles-editor .tag-status', { hasText: 'Saved.' }).waitFor();
    assert.equal(await rows.count(), liveCount - 1, 'two roles out, one in');

    // Nothing about the chart in use, or anyone's access, has changed.
    const names = await liveNames();
    assert.ok(names.includes('Accounting') && names.includes('Paralegal') && !names.includes('Finance Lead'));
    assert.deepEqual(await mine('ann'), ['invoices']);

    // Making it the chart in use: people on titles it lacks must be moved first.
    await page.click('[data-chart-activate]');
    await page.locator('[data-chart-move]').first().waitFor();
    assert.equal(await page.locator('[data-chart-move]').count(), 2);
    assert.equal(await page.locator('[data-chart-confirm]').isDisabled(), true, 'cannot go ahead with people left without a role');
    await page.selectOption('[data-chart-move="Accounting"]', 'Finance Lead');
    await page.locator('[data-chart-move="Paralegal"]').waitFor();
    await page.selectOption('[data-chart-move="Paralegal"]', 'Operations Manager');
    await page.locator('[data-chart-confirm]:not([disabled])').waitFor();
    const preview = await page.locator('.rl-activate').innerText();
    assert.match(preview, /ann[\s\S]*Accounting → Finance Lead/);
    assert.match(preview, /pia[\s\S]*Paralegal → Operations Manager[\s\S]*Gains: Coordinate jobs/);
    assert.deepEqual(await mine('pia'), [], 'still nothing has changed');
    await page.click('[data-chart-confirm]');
    await page.locator('#rl-charts .tag-status', { hasText: 'is now the chart in use' }).waitFor();
    assert.equal(await pick.inputValue(), 'live');
    assert.match(await pick.locator('option:checked').innerText(), /In use: 2027 structure/);

    // Now it is live: the same sign-ins (no new login) have the new roles' abilities.
    assert.deepEqual(await mine('ann'), ['invoices']);
    assert.deepEqual(await mine('pia'), ['coord']);
    assert.deepEqual(await mine('pat'), ['time_review'], 'a title that carried over keeps what it had');
    const after = await liveNames();
    assert.ok(after.includes('Finance Lead') && !after.includes('Accounting') && !after.includes('Paralegal'));
    const person = (await call(owner, 'GET', '/api/roles')).body.roles.find(r => r.name === 'Finance Lead').people.map(p => p.name);
    assert.deepEqual(person, ['ann']);

    // The old chart is kept, read only, and can be copied back into a draft.
    await pick.selectOption({ label: 'Archived: Current organization' });
    await page.locator('.rl-archived').waitFor();
    assert.equal(await page.locator('.role-fs[disabled]').count(), 1);
    assert.equal(await page.locator('#role-save').isHidden(), true);
    assert.ok((await rows.allInnerTexts()).some(t => /Accounting/.test(t)));
    await page.click('[data-chart-copy]');
    await page.locator('.rl-draft').waitFor();
    assert.equal(await page.locator('#rl-chart-name').inputValue(), 'Copy of Current organization');
    assert.ok((await rows.allInnerTexts()).some(t => /Accounting/.test(t)));
    await page.click('[data-chart-delete]');
    await page.locator('#rl-charts .tag-status', { hasText: 'Deleted.' }).waitFor();
    assert.equal(await pick.inputValue(), 'live');
    await pick.selectOption({ label: 'Archived: Current organization' });
    await page.click('[data-chart-delete]');
    await page.locator('#rl-charts .tag-status', { hasText: 'Deleted.' }).waitFor();
    assert.deepEqual((await call(owner, 'GET', '/api/org-charts')).body.charts, []);

    // The server refuses what the page does not offer.
    const draft = (await call(owner, 'POST', '/api/org-charts', { name: 'Scratch', from: 'blank' })).body;
    const empty = await call(owner, 'POST', `/api/org-charts/${draft.id}/activate`, {});
    assert.equal(empty.status, 400, 'an empty chart cannot go live');
    assert.equal((await call(owner, 'PUT', `/api/org-charts/${draft.id}`, { roles: [{ name: 'A', reports_to: 'B' }, { name: 'B', reports_to: 'A' }] })).status, 400, 'loops are refused in drafts too');
    assert.equal((await call(owner, 'PUT', '/api/org-charts/9999', { roles: [] })).status, 404);
    assert.deepEqual(errors, []);
    console.log('PASS draft org chart: edit beside the live one, preview, move people, make it live, archive');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
})();
