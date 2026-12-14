// Run from the repo root with playwright-core and Chrome. No backend or live data required.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(3500);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.host !== 'localhost' || !/^\/(app\.js|sounds\.js|styles\.css|assets\/[-\w./]+)?$/.test(url.pathname)) return route.abort();
      return route.fulfill({ path: path.join('web/ticketing', url.pathname === '/' ? 'index.html' : url.pathname) });
    });
    await page.goto('http://localhost/');
    await page.evaluate(() => {
      state.user = { email: 'pm@example.test', display_name: 'Pat Manager', role: 'Project Manager', scopes: ['tickets:write'] };
      api = async () => [];
      showWorkspace();
      state.directory = [{ display_name: 'Pat Manager', email: 'pm@example.test' }];
      state.matters = [{ name: 'Northwind', matter_code: '101', client: 'Northwind Group' }];
      state.jobLabels = [{ name: 'Waiting on client', color: '#1e40af' }, { name: 'Partner review', color: '#6d28d9' }];
      paintLabelMenus();
      const job = (n, tag) => ({ ticket_id: 'TKT-' + n, matter_code: '101', title: 'Job ' + n, status: 'Open', priority: 'Standard', tag, assignee_email: '', category: 'Ingestion', due_date: '' });
      state.tickets = [job(1001, 'Partner review'), job(1002, ''), job(1003, 'Waiting on client')];
      switchTab('requests');
      renderQueue();
    });
    // The Tag column sits beside Priority and shows each job's tag or a dash.
    const heads = await page.locator('.queue-table thead th').allTextContents();
    assert.equal(heads.indexOf('Tag'), heads.indexOf('Priority') + 1);
    const cells = await page.locator('#queue-tbody tr').evaluateAll(rows => rows.map(r => r.children[4].textContent.trim()));
    assert.deepEqual(cells.sort(), ['-', 'Partner review', 'Waiting on client']);
    // The filter keeps one tag, or only untagged jobs.
    const shown = async value => {
      await page.selectOption('#filter-tag', value);
      return page.locator('#queue-tbody tr[data-open-tkt]').count();
    };
    assert.equal(await shown('Partner review'), 1);
    assert.equal(await shown('__none'), 1);
    assert.equal(await shown(''), 3);
    // The right-click menu offers every tag, marks the current one and can clear it.
    await page.locator('#queue-tbody tr[data-open-tkt="TKT-1001"]').click({ button: 'right' });
    const menu = page.locator('#job-menu');
    await menu.waitFor();
    assert.equal(await menu.locator('[data-set-tag]').count(), 3, 'two tags and Remove tag');
    assert.equal(await menu.locator('[data-set-tag="Partner review"]').isDisabled(), true);
    assert.equal(await menu.locator('[data-set-tag=""]').textContent(), 'Remove tag');
    // The Jobs tab counts jobs that appeared while you were on another tab, and clears on opening Jobs.
    const badge = () => page.locator('[data-wtab="requests"] .wtab-new').allTextContents();
    await page.evaluate(() => { jobsBadge.reset(); jobsBadge.update(state.tickets); switchTab('time'); });
    assert.deepEqual(await badge(), []);
    await page.evaluate(() => jobsBadge.update([...state.tickets, { ticket_id: 'TKT-1004' }, { ticket_id: 'TKT-1005' }]));
    assert.deepEqual(await badge(), ['2']);
    assert.match(await page.locator('[data-wtab="requests"]').getAttribute('aria-label'), /2 new/);
    await page.evaluate(() => switchTab('requests'));
    assert.deepEqual(await badge(), []);
    assert.deepEqual(errors, []);
    console.log('PASS tags column, filter, right-click and new-jobs count');
  } finally {
    await browser.close();
  }
})();
