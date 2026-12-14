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
      state.user = { email: 'pm@example.test', display_name: 'Pat Manager', role: 'Project Manager', scopes: ['tickets:write', 'admin:all'] };
      api = async () => [];
      showWorkspace();
      state.directory = [{ display_name: 'Pat Manager', email: 'pm@example.test', desk_access: true }, ...Array.from({ length: 9 }, (_, i) => ({ display_name: 'Staff ' + (i + 1), email: 'staff' + (i + 1) + '@example.test', role: 'Analyst', desk_access: true }))];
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
    assert.equal(heads.indexOf('Tag'), heads.indexOf('Priority') - 1, 'Tag sits just left of Priority');
    const cells = await page.locator('#queue-tbody tr').evaluateAll(rows => rows.map(r => r.children[3].textContent.trim()));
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
    // Assigning lives in the right-click menu only: no button on the rows, and the list can be searched.
    assert.equal(await page.locator('#queue-tbody [data-claim]').count(), 0);
    assert.equal(await menu.locator('.job-sub-trigger').count(), 3, 'Assign, Status and Tag');
    await menu.locator('.job-sub-trigger').first().click();
    assert.equal(await menu.locator('[data-assign]:visible').count(), 10, 'me, nine others and nothing to unassign yet');
    await menu.locator('.job-sub-filter').fill('staff 3');
    assert.equal(await menu.locator('[data-assign]:visible').count(), 2, 'Assign to me stays; the search narrows the rest');
    // Status and Tag are rows that open a side list; the choices stay hidden until the row is opened.
    assert.equal(await menu.locator('[data-set-status]:visible').count(), 0, 'no status can be clicked before opening the list');
    await menu.locator('.job-sub-trigger').nth(1).click();
    assert.deepEqual(await menu.locator('[data-set-status]:visible').evaluateAll(b => b.map(x => x.textContent.replace(/\s*\(current\)/, '').trim())), ['Open', 'In Progress', 'On Hold', 'Completed']);
    await menu.locator('.job-sub-trigger').nth(2).click();
    assert.equal(await menu.locator('[data-set-status]:visible').count(), 0, 'opening Tag closes Status');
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
    // Workload panel: who has how many open jobs, flagged heavy or free, and choosing a name filters the list.
    await page.evaluate(() => {
      const extra = Array.from({ length: 5 }, (_, i) => ({ ticket_id: 'TKT-20' + i, matter_code: '101', title: 'Extra ' + i, status: 'In Progress', priority: 'Standard', tag: '', assignee_email: 'staff1@example.test', category: 'Ingestion', due_date: '' }));
      state.tickets = [...state.tickets, ...extra];
      switchTab('requests');
      renderQueue();
    });
    await page.locator('#queue-workload').click();
    const panel = page.locator('#workload-panel');
    await panel.waitFor();
    assert.equal(await page.locator('#queue-workload').getAttribute('aria-expanded'), 'true');
    assert.match(await panel.locator('.wl-tile').first().textContent(), /8[\s\S]*Open jobs/);
    assert.equal(await panel.locator('.wl-list .wl-row').count(), 10);
    assert.match(await panel.locator('.wl-row.is-heavy [data-x], .wl-list .wl-row.is-heavy').first().textContent(), /Staff 1[\s\S]*5\s*Heavy/);
    assert.equal(await panel.locator('.wl-list .wl-row.is-free').count(), 9);
    assert.match(await panel.locator('[data-wl-unassigned]').textContent(), /Unassigned[\s\S]*3/);
    await panel.locator('[data-wl-person="Staff 1"]').click();
    assert.equal(await page.inputValue('#filter-assignee'), 'Staff 1');
    assert.equal(await page.locator('#queue-tbody tr[data-open-tkt]').count(), 5);
    await panel.locator('[data-wl-clear]').click();
    assert.equal(await page.inputValue('#filter-assignee'), '');
    await panel.locator('#wl-close').click();
    assert.equal(await panel.isHidden(), true);
    // Avatar circles use the person's own initials; a bracketed tag after the name is never part of them.
    const faces = await page.evaluate(() => ['Bruce Miller (@bruce)', 'Morgan Vance (@pm)', 'Sam Patel', 'Madonna'].map(initialsOfName));
    assert.deepEqual(faces, ['BM', 'MV', 'SP', 'MA']);
    assert.equal(await page.evaluate(() => plainName('Devon Park (@IT)')), 'Devon Park');
    assert.deepEqual(errors, []);
    console.log('PASS tags column, filter, right-click, new-jobs count and workload panel');
  } finally {
    await browser.close();
  }
})();
