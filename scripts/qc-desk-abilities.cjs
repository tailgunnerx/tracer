// From the repository root, build ticketing-gateway first (no browser needed).
// Starts a loopback-only server with a disposable database and test accounts, then checks that what a
// person can do in Desk follows the abilities of their role, not the wording of their job title.
const assert = require('node:assert/strict');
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
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'desk-abilities-'));
  const exe = path.resolve(process.env.CARGO_TARGET_DIR || 'target', 'debug', 'ticketing-gateway' + (process.platform === 'win32' ? '.exe' : ''));
  const server = spawn(exe, [], { windowsHide: true, env: {
    ...process.env, TICKETING_PORT: String(port), TRACER_BIND_ADDR: '127.0.0.1',
    TICKETING_DATA_DIR: root, WEB_ROOT: path.resolve('web/ticketing'), TRACER_DEMO_MODE: '0',
    TRACER_JWT_SECRET: randomUUID(), TRACER_INTERNAL_SERVICE_KEY: service,
    TRACER_ADMIN_EMAIL: 'owner@example.test', TRACER_ADMIN_PASSWORD: password,
  } });
  try {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await fetch(base + '/api/setup/status').then(r => r.ok).catch(() => false)) break;
      await delay(150);
    }
    const call = async (token, method, url, body) => {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const signIn = async (email) => {
      const r = await call(null, 'POST', '/api/auth/login', { email, password });
      assert.equal(r.status, 200, 'sign in ' + email);
      return r.body.token;
    };
    const owner = await signIn('owner@example.test');
    const people = [['pat', 'Project Manager'], ['lee', 'Accounting'], ['ops', 'Operations Manager'], ['quinn', 'Quality Reviewer'], ['pia', 'Paralegal']];
    const tokens = {};
    for (const [name, role] of people) {
      const made = await call(owner, 'POST', '/api/staff', { email: name + '@example.test', display_name: name, role, password, desk_access: true, discovery_access: false });
      assert.ok(made.status < 300, 'create ' + name + ': ' + made.status);
      tokens[name] = await signIn(name + '@example.test');
    }
    const mine = async (who) => (await call(tokens[who], 'GET', '/api/roles')).body.mine;
    const view = (who, v) => call(tokens[who], 'GET', `/api/time?view=${v}&from=2026-01-01&to=2026-01-02`).then(r => r.status);
    const tags = (who) => call(tokens[who], 'PUT', '/api/job-labels', { tags: [] }).then(r => r.status);

    // The catalog, and an administrator can do everything.
    const first = await call(owner, 'GET', '/api/roles');
    assert.equal(first.body.can_edit, true);
    assert.deepEqual(first.body.catalog.map(a => a.key), ['cpuboss', 'execution', 'qa', 'approve', 'coord', 'time_review', 'invoices']);
    assert.equal(first.body.mine.length, 7);

    // Starting point: each title has exactly the access it had before abilities existed.
    const byName = Object.fromEntries(first.body.roles.map(r => [r.name, r.abilities]));
    assert.deepEqual(byName['Project Manager'], ['time_review']);
    assert.deepEqual(byName['Accounting'], ['invoices']);
    assert.deepEqual(byName['QA Specialist'], ['qa', 'approve']);
    assert.deepEqual(byName['Operations Manager'], ['coord']);
    assert.deepEqual(byName['Quality Reviewer'], [], 'a title Desk never knew starts with nothing');
    assert.deepEqual(await mine('pat'), ['time_review']);
    assert.deepEqual(await mine('lee'), ['invoices']);
    assert.deepEqual(await mine('ops'), ['coord']);
    assert.deepEqual(await mine('quinn'), []);
    assert.equal(await view('pat', 'team'), 200);
    assert.equal(await view('lee', 'team'), 403);
    assert.equal(await view('lee', 'invoices'), 200);
    assert.equal(await view('pat', 'invoices'), 403);
    assert.equal(await view('quinn', 'team'), 403);
    assert.notEqual(await tags('ops'), 403);
    assert.equal(await tags('quinn'), 403);
    assert.equal(await tags('pat'), 403);
    assert.equal((await call(tokens.pat, 'PUT', '/api/roles', { roles: [] })).status, 403, 'only administrators change roles');

    // An administrator changes what roles can do. People see it at once, without signing in again.
    const draft = (list) => list.map(r => ({ name: r.name, reports_to: r.reports_to, description: r.description, abilities: r.abilities }));
    let roles = draft(first.body.roles);
    const set = (name, abilities) => { roles.find(r => r.name === name).abilities = abilities; };
    set('Accounting', ['time_review']);
    set('Project Manager', []);
    set('Quality Reviewer', ['coord']);
    const saved = await call(owner, 'PUT', '/api/roles', { roles });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(await mine('lee'), ['time_review']);
    assert.deepEqual(await mine('pat'), []);
    assert.deepEqual(await mine('quinn'), ['coord']);
    assert.equal(await view('lee', 'team'), 200, 'Accounting can now review time');
    assert.equal(await view('lee', 'invoices'), 403, 'and can no longer issue invoices');
    assert.equal(await view('pat', 'team'), 403, 'a Project Manager title alone no longer does');
    assert.notEqual(await tags('quinn'), 403, 'a custom title can coordinate jobs');
    assert.notEqual(await tags('ops'), 403, 'Operations Manager kept what it was not changed on');

    // Leaving abilities out keeps what a role already has; unknown ones are refused.
    const keep = await call(owner, 'PUT', '/api/roles', { roles: roles.map(({ name, reports_to, description }) => ({ name, reports_to, description })) });
    assert.equal(keep.status, 200);
    assert.deepEqual(keep.body.roles.find(r => r.name === 'Accounting').abilities, ['time_review']);
    const bad = await call(owner, 'PUT', '/api/roles', { roles: roles.map(r => r.name === 'Accounting' ? { ...r, abilities: ['delete_everything'] } : r) });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error || bad.body.message || JSON.stringify(bad.body), /not something a role can be allowed to do/);

    // Titles are free labels: an empty built-in title can go, a role with people cannot, and a new one can be added.
    const without = (name) => roles.filter(r => r.name !== name);
    const gone = await call(owner, 'PUT', '/api/roles', { roles: without('Lead Counsel') });
    assert.equal(gone.status, 200, 'nobody is Lead Counsel, so it can be removed');
    roles = draft(gone.body.roles);
    const stuck = await call(owner, 'PUT', '/api/roles', { roles: without('Paralegal') });
    assert.equal(stuck.status, 409);
    const renamed = await call(owner, 'PUT', '/api/roles', { roles: roles.map(r => r.name === 'Paralegal' ? { ...r, name: 'Legal Assistant' } : r) });
    assert.equal(renamed.status, 409, 'renaming a role that has people would strand their sign-in');
    const added = await call(owner, 'PUT', '/api/roles', { roles: [...roles, { name: 'Intake Lead', reports_to: 'Operations Manager', description: '', abilities: ['cpuboss', 'qa'] }] });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.roles.find(r => r.name === 'Intake Lead').abilities, ['cpuboss', 'qa']);
    console.log('PASS role abilities decide access (title-independent), start from today\'s access, and apply immediately');
  } finally {
    if (server.exitCode === null) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
})();
