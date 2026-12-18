// Run from the repository root with Chrome and playwright-core installed.
// All requests are intercepted. The test never connects to a Tracer gateway.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const demo = { state: 'demo', demo_password: 'pw-demo', demo_accounts: [
  { email: 'sam@example.com', display_name: 'Sam Patel', role: 'Administrator', desk_access: true },
] };

async function open(browser, { token, dropsStatus = 200 } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  const calls = [];
  page.on('pageerror', e => errors.push(e.message));
  if (token) await page.addInitScript(t => localStorage.setItem('tracer_drop_staff_token', t), token);
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.host !== 'localhost') return route.abort();
    if (url.pathname === '/api/setup/status') return route.fulfill({ json: demo });
    if (url.pathname === '/api/auth/login') {
      calls.push('login');
      return route.fulfill({ json: { token: 'tok', user: { email: 'sam@example.com', display_name: 'Sam Patel', role: 'Administrator' } } });
    }
    if (url.pathname === '/api/drops') { calls.push(req.method()); return route.fulfill({ status: dropsStatus, json: dropsStatus === 200 ? [] : { error: 'no' } }); }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: [] });
    const asset = path.join('web/drop', url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(asset) ? route.fulfill({ path: asset }) : route.abort();
  });
  await page.goto('http://localhost/');
  return { page, errors, calls };
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    // Signed out: only the sign-in screen is usable, and demo accounts only fill the form.
    let { page, errors, calls } = await open(browser);
    assert.ok(await page.locator('#drop-auth-gate').isVisible());
    assert.ok(!(await page.locator('#drop-landing-screen').isVisible()));
    assert.ok(!(await page.locator('.mode-tabs').isVisible()));
    assert.ok(!(await page.locator('#drop-user-bar').isVisible()));
    await page.locator('#gate-demo-list button', { hasText: 'Sam Patel' }).click();
    assert.equal(await page.locator('#gate-email').inputValue(), 'sam@example.com');
    assert.ok(await page.locator('#drop-auth-gate').isVisible(), 'a demo card must not sign anyone in');
    assert.ok(!calls.includes('login'));
    // Sign in: the site unlocks and the badge shows who is signed in.
    await page.locator('#gate-login-btn').click();
    await page.waitForFunction(() => !document.body.classList.contains('signed-out'));
    assert.ok(await page.locator('#drop-landing-screen').isVisible());
    assert.equal((await page.locator('#drop-user-name').innerText()).trim(), 'Sam Patel');
    assert.equal((await page.locator('#drop-user-role').innerText()).trim(), 'Administrator');
    // The badge sits at the top right of the header.
    const badge = await page.locator('#drop-user-bar').boundingBox();
    assert.ok(badge.x + badge.width > 1100 && badge.y < 80);
    // Sign out locks it again.
    await page.locator('#drop-logout-btn').click();
    assert.ok(await page.locator('#drop-auth-gate').isVisible());
    assert.ok(!(await page.locator('#drop-landing-screen').isVisible()));
    assert.deepEqual(errors, []);
    await page.close();

    // A saved token that the server rejects drops back to the sign-in screen.
    ({ page, errors } = await open(browser, { token: 'stale', dropsStatus: 401 }));
    await page.waitForFunction(() => document.body.classList.contains('signed-out'));
    assert.ok(await page.locator('#drop-auth-gate').isVisible());
    assert.equal(await page.evaluate(() => localStorage.getItem('tracer_drop_staff_token')), null);
    await page.close();

    // A valid saved token stays signed in.
    ({ page } = await open(browser, { token: 'good' }));
    await page.waitForTimeout(300);
    assert.ok(!(await page.evaluate(() => document.body.classList.contains('signed-out'))));
    await page.close();
    console.log('PASS Drop login');
  } finally {
    await browser.close();
  }
})();
