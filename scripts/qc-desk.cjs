// Run from repo root with playwright-core installed and Chrome available.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const [query, expected] of [
      ['?view=desk', 'workspace'],
      ['', 'home'],
      ['?view=desk&ticket=T1', 'T1'],
      ['?view=desk&ticket=unknown', 'workspace'],
    ]) {
      const page = await browser.newPage();
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.host !== 'localhost' || !['/', '/app.js'].includes(url.pathname)) return route.abort();
        return route.fulfill({ path: path.join('web/ticketing', url.pathname === '/' ? 'index.html' : 'app.js') });
      });
      await page.goto('http://localhost/' + query);
      const result = await page.evaluate(async () => {
        let destination;
        api = async () => ({ token: 'mock', display_name: 'Test', role: 'staff' });
        refreshData = async () => { state.tickets = [{ ticket_id: 'T1' }]; };
        showWorkspace = () => { destination = 'workspace'; };
        showHome = () => { destination = 'home'; };
        openTicketIssue = async id => { destination = id; };
        await performLogin();
        return destination;
      });
      assert.equal(result, expected);
      await page.close();
    }
    console.log('PASS Desk login destinations');
  } finally {
    await browser.close();
  }
})();
