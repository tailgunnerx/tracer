// Run from the repo root with playwright-core and Chrome. No backend or live data required.
// Every screen that is not a main tab (Admin and its panels, SOWs, Billing, Audit) opens as its own tab
// in the strip beside the open jobs, and any tab can be dragged anywhere in that strip.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
      const page = await browser.newPage({ viewport });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(4000);
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.host !== 'localhost' || !/^\/(app\.js|sounds\.js|styles\.css|assets\/[-\w./]+)?$/.test(url.pathname)) return route.abort();
        return route.fulfill({ path: path.join('web/ticketing', url.pathname === '/' ? 'index.html' : url.pathname) });
      });
      await page.goto('http://localhost/');
      await page.evaluate(() => {
        sessionStorage.clear();
        state.user = { email: 'admin@example.test', display_name: 'Ada Admin', role: 'Administrator', scopes: ['tickets:write', 'admin:all'] };
        api = async url => {
          if (url === '/api/roles') return { roles: [], can_edit: true, catalog: [], mine: [] };
          if (url === '/api/org-charts') return { live: { name: 'Current organization', since: '2026-01-01T00:00:00Z', roles: 0 }, charts: [] };
          return [];
        };
        state.tickets = [{ ticket_id: 'TKT-1001', title: 'Job', client_name: 'Acme', status: 'Open', matter_code: '101' }];
        showWorkspace();
        state.directory = [];
        // A job tab already open, so panel tabs and job tabs share the strip.
        openTicketTabs.push('TKT-1001');
        persistOpenTicketTabs();
        renderOpenTicketTabs();
      });
      const strip = page.locator('#open-ticket-tabs');
      const keys = () => strip.locator('.chrome-ticket-tab').evaluateAll(tabs => tabs.map(t => t.dataset.key));
      const labels = () => strip.locator('.chrome-ticket-tab .chrome-tab-label').allTextContents();
      const active = () => strip.locator('.chrome-ticket-tab.active').evaluateAll(tabs => tabs.map(t => t.dataset.key));
      const panesOn = () => page.evaluate(() => [...document.querySelectorAll('.admin-pane')].filter(p => !p.classList.contains('hidden') && !p.classList.contains('admin-pane-off')).map(p => p.id || p.dataset.adminPane));
      const rail = name => page.locator('[data-rail="' + name + '"]').click();
      const visiblePage = () => page.locator('.tab-panel:visible').evaluateAll(ps => ps.map(p => p.id));
      assert.deepEqual(await keys(), ['j:TKT-1001']);

      // Admin from the rail opens a tab. Choosing another Admin panel opens another one.
      await rail('directory');
      assert.deepEqual(await keys(), ['j:TKT-1001', 'p:admin:people']);
      assert.deepEqual(await labels(), ['#1001', 'Admin · Staff']);
      assert.deepEqual(await active(), ['p:admin:people']);
      await page.click('[data-admin-tab="roles"]');
      assert.deepEqual(await keys(), ['j:TKT-1001', 'p:admin:people', 'p:admin:roles']);
      assert.deepEqual(await active(), ['p:admin:roles']);
      assert.deepEqual(await panesOn(), ['rl-settings']);
      await page.click('[data-admin-tab="jobs"]');
      assert.deepEqual((await labels()).slice(1), ['Admin · Staff', 'Admin · Roles', 'Admin · Job settings']);
      assert.deepEqual(await panesOn(), ['jt-settings', 'jl-settings']);

      // Going back to a tab already open reuses it. Nothing opens twice, and the rail button does the same.
      await page.click('[data-admin-tab="roles"]');
      await rail('directory');
      assert.equal((await keys()).length, 4);
      assert.deepEqual(await active(), ['p:admin:roles'], 'the rail returns to the Admin panel you were on');
      await strip.locator('[data-tab-panel="admin:people"] .chrome-tab-label').click();
      assert.deepEqual(await active(), ['p:admin:people']);
      assert.equal(await page.locator('#admin-tabs [data-admin-tab="people"]').getAttribute('aria-selected'), 'true', 'the panel bar follows the tab');
      assert.equal(await panesOn().then(p => p.includes('rl-settings')), false);

      // Arrow keys in the panel bar move around without opening a tab each time.
      await page.locator('#admin-tabs [data-admin-tab="people"]').focus();
      await page.keyboard.press('ArrowRight');
      assert.equal((await keys()).length, 4, 'arrows only move the focus');
      await page.keyboard.press('Enter');
      assert.deepEqual(await active(), ['p:admin:roles']);

      // Accounting screens and Audit open as tabs too; the main tabs along the top do not.
      await rail('accounting');
      await page.locator('#flyout-accounting [data-go-tab="sows"]').click();
      assert.deepEqual(await visiblePage(), ['tab-sows']);
      assert.ok((await keys()).includes('p:sows'));
      assert.deepEqual(await active(), ['p:sows']);
      await rail('accounting');
      await page.locator('#flyout-accounting [data-go-tab="billing"]').click();
      assert.deepEqual(await active(), ['p:billing']);
      await rail('audit');
      assert.deepEqual(await visiblePage(), ['tab-reports']);
      assert.deepEqual(await active(), ['p:audit']);
      await page.locator('.wtab[data-wtab="time"]').click({ force: true }).catch(() => {});
      await page.locator('.wtab[data-wtab="reports"]').click();
      assert.deepEqual(await active(), [], 'a main tab clears the highlight in the strip');
      assert.ok(!(await keys()).includes('p:reports'), 'main tabs never become strip tabs');
      assert.deepEqual(await page.locator('.wtab').evaluateAll(tabs => tabs.map(t => t.dataset.wtab).filter(Boolean)).then(t => t.includes('requests')), true);

      // Drag any tab anywhere: here the Audit tab goes in front of the job. On a phone most of the strip
      // is scrolled out of view, so the drag is sent as events instead of mouse movements.
      const drag = (from, to) => label === 'desktop' ? strip.locator(from).dragTo(strip.locator(to)) : page.evaluate(([s, d]) => {
        const dt = new DataTransfer(), src = document.querySelector('#open-ticket-tabs ' + s), dst = document.querySelector('#open-ticket-tabs ' + d);
        src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
        dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      }, [from, to]);
      const before = await keys();
      await drag('[data-tab-panel="audit"]', '[data-tab-tid="TKT-1001"]');
      const after = await keys();
      assert.equal(after[0], 'p:audit', 'a panel tab can sit before a job tab');
      assert.deepEqual([...after].sort(), [...before].sort());
      assert.equal(await page.evaluate(() => openTicketTabs.join()), 'TKT-1001', 'the job list is unchanged');
      await drag('[data-tab-tid="TKT-1001"]', '[data-tab-panel="admin:roles"]');
      const order = await keys();
      assert.ok(order.indexOf('j:TKT-1001') > order.indexOf('p:admin:roles') && order[0] === 'p:audit', 'and a job tab can move among the panels, taking the place it is dropped on');
      const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('tracer_desk_panel_tabs')));
      assert.ok(saved.panels.includes('audit') && saved.order.includes('p:audit'), 'the strip is remembered for this session');

      // Closing: another tab takes over when the active one closes; a tab behind it leaves the page alone.
      await strip.locator('[data-tab-panel="audit"] .chrome-tab-label').click();
      await strip.locator('[data-tab-panel="billing"] .chrome-tab-x').click();
      assert.deepEqual(await active(), ['p:audit'], 'closing a tab you are not on keeps you where you are');
      assert.ok(!(await keys()).includes('p:billing'));
      await strip.locator('[data-tab-panel="audit"] .chrome-tab-x').click();
      assert.ok((await active()).length === 1 && !(await active())[0].includes('audit'), 'closing the active tab shows a neighbour');
      await strip.locator('.chrome-ticket-tab.active .chrome-tab-label').focus();
      await page.keyboard.press('Delete');
      for (const key of (await keys()).filter(k => k.startsWith('p:'))) {
        await strip.locator('[data-key="' + key + '"] .chrome-tab-x').click();
      }
      assert.ok((await keys()).every(k => k.startsWith('j:')), 'only the job tab is left');
      assert.equal(await page.locator('.tab-panel:visible').count(), 1);
      assert.deepEqual(errors, []);
      console.log('PASS panel tabs ' + label);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})();
