// From the repository root, build ticketing-gateway and install playwright-core first.
// Starts a loopback-only server with a disposable database and test accounts, then changes one
// person's role from the staff screen as an administrator and checks that their access follows.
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
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'desk-staffrole-'));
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
    for (const [name, role] of [['pia', 'Paralegal'], ['pat', 'Project Manager']]) {
      const made = await call(owner, 'POST', '/api/staff', { email: name + '@example.test', display_name: name, role, password, desk_access: true, discovery_access: false });
      assert.ok(made.status < 300, 'create ' + name);
      tokens[name] = await signIn(name + '@example.test');
    }
    const mine = async (who) => (await call(tokens[who], 'GET', '/api/roles')).body.mine;
    assert.deepEqual(await mine('pia'), [], 'a Paralegal starts with no abilities');

    // The server refuses what the page does not offer.
    const change = (token, email, role) => call(token, 'PATCH', '/api/staff/role', { email, role });
    assert.equal((await change(tokens.pat, 'pia@example.test', 'Operations Manager')).status, 403, 'only administrators change roles');
    assert.equal((await change(owner, 'pia@example.test', 'Chief Wizard')).status, 400, 'a role must be on the chart');
    assert.equal((await change(owner, 'nobody@example.test', 'Operations Manager')).status, 404);
    assert.deepEqual(await mine('pia'), [], 'refused changes change nothing');

    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    page.on('pageerror', e => errors.push(e.message));
    await page.route('https://**/*', r => r.abort());
    await page.goto(base + '/?view=desk');
    await page.fill('#email', 'owner@example.test');
    await page.fill('#password', password);
    await page.click('#login-submit');
    await page.selectOption('#desk-workspace', 'client');
    await page.click('[data-rail="directory"]');
    const row = page.locator('#directory-tbody tr', { hasText: 'pia@example.test' });
    await row.waitFor();
    assert.match(await row.innerText(), /Paralegal/);
    await row.click();
    const select = page.locator('#staff-role-select');
    await page.locator('#staff-role-select:not([disabled])').waitFor();
    const save = page.locator('#staff-role-form button[type=submit]');
    assert.equal(await select.inputValue(), 'Paralegal');
    assert.equal(await save.isDisabled(), true, 'nothing to save until a different role is chosen');
    await select.selectOption('Operations Manager');
    assert.equal(await save.isDisabled(), false);
    await save.click();
    await page.locator('#staff-role-msg', { hasText: 'Role changed to Operations Manager' }).waitFor();
    assert.equal(await page.locator('#staff-role-select').inputValue(), 'Operations Manager');
    assert.match(await page.locator('#staff-detail-sub').innerText(), /Operations Manager/);
    assert.equal(await page.locator('#staff-role-form button[type=submit]').isDisabled(), true);
    assert.match(await row.innerText(), /Operations Manager/, 'the staff list shows the new role');

    // Their access follows the role at once, with the same sign-in.
    assert.deepEqual(await mine('pia'), ['coord']);
    assert.equal((await call(tokens.pia, 'GET', '/api/auth/me')).body.role, 'Operations Manager', 'the signed-in view shows the current role');

    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
    console.log('PASS change a person\'s role from the staff screen: admin only, on-chart roles, access follows');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
})();
