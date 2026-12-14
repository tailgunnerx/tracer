// Run from the repo root with playwright-core and Chrome. No backend or live data required.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const [label, viewport] of [['desktop', { width: 1440, height: 980 }], ['mobile', { width: 390, height: 844 }]]) {
      const page = await browser.newPage({ viewport });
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
        state.user = { email: 'admin@example.test', display_name: 'Ada Admin', role: 'Administrator', scopes: ['tickets:write', 'admin:all'] };
        const person = (n, email) => ({ name: n, email });
        window.__saved = null;
        window.__roles = [
          { name: 'Administrator', reports_to: '', description: 'Runs the system', system: true, people: [person('Ada Admin', 'admin@example.test')] },
          { name: 'Operations Manager', reports_to: 'Administrator', description: '', system: true, people: [person('Morgan Vance', 'pm@example.test')] },
          { name: 'QA Specialist', reports_to: 'Operations Manager', description: '', system: true, people: [] },
          { name: 'Paralegal', reports_to: '', description: '', system: false, people: [person('Pat Lee', 'pat@example.test')] },
          { name: 'Intern', reports_to: '', description: '', system: false, people: [] },
        ];
        api = async (url, options) => {
          if (url === '/api/roles' && options?.method === 'PUT') {
            window.__saved = JSON.parse(options.body).roles;
            if (window.__saved.some(r => r.name === 'Loop')) throw new Error('"Loop" is part of a loop. Someone further up must not report back down.');
            window.__roles = window.__saved.map(r => ({ ...r, system: window.__roles.some(o => o.name === r.name && o.system), people: (window.__roles.find(o => o.name === r.name) || {}).people || [] }));
            return { roles: window.__roles, can_edit: true };
          }
          if (url === '/api/roles') return { roles: window.__roles, can_edit: true };
          return [];
        };
        showWorkspace();
        state.directory = [];
        state.jobLabels = [];
        switchTab('directory');
      });
      // Roles sits right beside Staff, and each Admin tab shows only its own sections.
      const tabs = await page.locator('#admin-tabs [data-admin-tab]:visible').allTextContents();
      assert.deepEqual(tabs.slice(0, 3), ['Staff', 'Roles', 'Job settings']);
      const panes = () => page.evaluate(() => [...document.querySelectorAll('.admin-pane')].filter(p => !p.classList.contains('hidden') && !p.classList.contains('admin-pane-off')).map(p => p.id || p.dataset.adminPane));
      await page.click('[data-admin-tab="jobs"]');
      assert.deepEqual(await panes(), ['jt-settings', 'jl-settings'], 'Job settings owns Priority and Tags');
      await page.click('[data-admin-tab="roles"]');
      assert.deepEqual(await panes(), ['rl-settings'], 'no other section shows under Roles');
      // The editor: built-in titles are locked, a role with people cannot be removed, an empty custom one can.
      const rows = page.locator('.role-rows li');
      assert.equal(await rows.count(), 5);
      assert.equal(await rows.nth(0).locator('.role-lock').count(), 1);
      assert.equal(await rows.nth(0).locator('.role-remove').isDisabled(), true, 'built in');
      assert.equal(await rows.nth(3).locator('.role-remove').isDisabled(), true, 'has a person in it');
      assert.equal(await rows.nth(4).locator('.role-remove').isDisabled(), false, 'empty custom role');
      assert.equal(await rows.nth(3).locator('.role-title').count(), 0, 'a saved title is not editable');
      assert.match(await rows.nth(1).innerText(), /1 person/);
      // A role cannot be placed under itself or anything below it.
      const options = await rows.nth(1).locator('.role-parent option').allTextContents();
      assert.ok(!options.includes('Operations Manager') && !options.includes('QA Specialist'), 'no loops offered');
      assert.ok(options.includes('Top of the company') && options.includes('Administrator'));
      // Add a CEO, put Administrator under them, and save.
      await page.click('#role-add');
      await page.locator('.role-rows li:last-child .role-title').fill('CEO');
      await page.locator('.role-rows li:last-child .role-title').blur();
      await rows.nth(0).locator('.role-parent').selectOption('CEO');
      await page.click('#role-save');
      await page.locator('#roles-editor .tag-status', { hasText: 'Saved.' }).waitFor();
      const saved = await page.evaluate(() => window.__saved);
      assert.equal(saved.find(r => r.name === 'Administrator').reports_to, 'CEO');
      assert.equal(saved.find(r => r.name === 'CEO').reports_to, '');
      // Removing a role hands its reports to its manager.
      await page.getByRole('button', { name: 'Remove Intern' }).click();
      assert.equal(await rows.count(), 5);
      // A server refusal is shown and the edits stay.
      await page.click('#role-add');
      await page.locator('.role-rows li:last-child .role-title').fill('Loop');
      await page.click('#role-save'); // straight from typing: leaving the box must not swallow the click
      await page.locator('#roles-editor .tag-status.text-danger', { hasText: 'part of a loop' }).waitFor();
      assert.equal(await page.locator('.role-rows li:last-child .role-title').inputValue(), 'Loop');
      await page.locator('.role-rows li:last-child .role-remove').click();
      // The org chart runs from the top down and shows who holds each role.
      await page.click('#rl-view-chart');
      assert.equal(await page.locator('#roles-editor').isHidden(), true);
      const top = page.locator('.org-tree > li > .org-node');
      assert.match(await top.innerText(), /CEO/);
      assert.match(await page.locator('.org-tree > li > ul > li > .org-node').first().innerText(), /Administrator[\s\S]*Ada Admin/);
      assert.match(await page.locator('.org-tree').innerText(), /Morgan Vance/);
      assert.equal(await page.locator('.org-tree .org-node.is-vacant').count() >= 1, true, 'an empty role reads as vacant');
      assert.match(await page.locator('.org-loose').innerText(), /Not placed on the chart yet[\s\S]*Paralegal[\s\S]*Pat Lee/);
      assert.equal(await page.locator('.org-tree').getByText('Paralegal').count(), 0, 'unplaced roles do not widen the chart');
      if (label === 'desktop') {
        const wrap = await page.locator('.org-wrap').evaluate(el => ({ left: el.scrollLeft, canScroll: el.scrollWidth >= el.clientWidth }));
        assert.equal(wrap.left, 0, 'a wide chart starts at its left edge');
      } else {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        assert.equal(overflow, false, 'the chart does not push the phone page sideways');
      }
      assert.deepEqual(errors, []);
      console.log(`PASS roles tab, editor and org chart (${label})`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})();
