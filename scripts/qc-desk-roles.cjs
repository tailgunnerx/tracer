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
          { name: 'Administrator', reports_to: '', description: 'Runs the system', abilities: [], people: [person('Ada Admin', 'admin@example.test')] },
          { name: 'Operations Manager', reports_to: 'Administrator', description: '', abilities: ['coord'], people: [person('Morgan Vance', 'pm@example.test')] },
          { name: 'QA Specialist', reports_to: 'Operations Manager', description: '', abilities: ['qa', 'approve'], people: [] },
          { name: 'Paralegal', reports_to: '', description: '', abilities: [], people: [person('Pat Lee', 'pat@example.test')] },
          { name: 'Intern', reports_to: '', description: '', abilities: [], people: [] },
        ];
        window.__catalog = [['cpuboss', 'Verify processing tickets'], ['execution', 'Run ingest and production'], ['qa', 'Do QA checks'], ['approve', 'Approve productions'],
          ['coord', 'Coordinate jobs'], ['time_review', 'Review time'], ['invoices', 'Issue invoices']].map(([key, label]) => ({ key, label, hint: 'What ' + label + ' allows' }));
        api = async (url, options) => {
          if (url === '/api/roles' && options?.method === 'PUT') {
            window.__saved = JSON.parse(options.body).roles;
            if (window.__saved.some(r => r.name === 'Loop')) throw new Error('"Loop" is part of a loop. Someone further up must not report back down.');
            window.__roles = window.__saved.map(r => ({ ...r, people: (window.__roles.find(o => o.name === r.name) || {}).people || [] }));
            return { roles: window.__roles, can_edit: true, catalog: window.__catalog, mine: [] };
          }
          if (url === '/api/roles') return { roles: window.__roles, can_edit: true, catalog: window.__catalog, mine: [] };
          if (url === '/api/org-charts') return { live: { name: 'Current organization', since: '2026-01-01T00:00:00Z', roles: window.__roles.length }, charts: [] };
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
      // The editor: a role with people cannot be removed, an empty one can, whatever its title.
      const rows = page.locator('.role-rows li');
      assert.equal(await rows.count(), 5);
      assert.equal(await page.locator('.role-lock').count(), 0, 'no title is locked');
      assert.equal(await rows.nth(0).locator('.role-remove').isDisabled(), true, 'has a person in it');
      assert.equal(await rows.nth(3).locator('.role-remove').isDisabled(), true, 'has a person in it');
      assert.equal(await rows.nth(2).locator('.role-remove').isDisabled(), false, 'an empty role goes, whatever its title');
      assert.equal(await rows.nth(4).locator('.role-remove').isDisabled(), false, 'empty custom role');
      assert.equal(await rows.nth(4).locator('.role-title').count(), 1, 'an empty saved role can be renamed');
      assert.equal(await rows.nth(3).locator('.role-title').count(), 0, 'a role with people in it cannot');
      // What each role can do, as a checklist per role.
      const can = (i) => rows.nth(i).locator('.role-can');
      assert.equal(await can(2).locator('summary b').innerText(), '2 abilities');
      assert.equal(await can(3).locator('summary b').innerText(), 'No abilities');
      assert.match(await page.locator('[data-role-gaps]').innerText(), /Only administrators can do this for now[\s\S]*Issue invoices/);
      await can(2).locator('summary').click();
      assert.equal(await can(2).locator('[data-ability="qa"]').isChecked(), true);
      assert.equal(await can(2).locator('[data-ability="time_review"]').isChecked(), false);
      await can(2).locator('[data-ability="approve"]').uncheck();
      assert.equal(await can(2).locator('summary b').innerText(), '1 ability');
      await can(2).locator('[data-ability="time_review"]').check();
      await can(3).locator('summary').click();
      await can(3).locator('[data-ability="invoices"]').check();
      const gaps = await page.locator('[data-role-gaps]').innerText();
      assert.match(gaps, /Verify processing tickets/);
      assert.doesNotMatch(gaps, /Issue invoices|Review time/, 'an ability that a role has is no longer listed');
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
      assert.deepEqual(saved.find(r => r.name === 'QA Specialist').abilities, ['qa', 'time_review']);
      assert.deepEqual(saved.find(r => r.name === 'Paralegal').abilities, ['invoices']);
      assert.equal(await can(2).locator('summary b').innerText(), '2 abilities', 'saved, and still open after the redraw');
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
      await page.click('#role-save');
      await page.locator('#roles-editor .tag-status', { hasText: 'Saved.' }).waitFor();
      // The org chart runs from the top down and shows who holds each role.
      await page.click('#rl-view-chart');
      assert.equal(await page.locator('#roles-editor').isHidden(), true);
      const top = page.locator('.org-tree > li > .org-node');
      assert.match(await top.innerText(), /CEO/);
      assert.match(await page.locator('.org-tree > li > ul > li > .org-node').first().innerText(), /Administrator[\s\S]*Ada Admin/);
      assert.match(await page.locator('.org-tree').innerText(), /Morgan Vance/);
      assert.equal(await page.locator('.org-tree .org-node.is-vacant').count() >= 1, true, 'an empty role reads as vacant');
      assert.match(await page.locator('.org-loose').innerText(), /Not placed yet[\s\S]*Paralegal[\s\S]*1 person/);
      assert.equal(await page.locator('.org-tree').getByText('Paralegal').count(), 0, 'unplaced roles do not widen the chart');
      const node = name => page.locator(`.org-node[data-role="${name}"]`);
      // A real mouse drag: press on the role, move a little so the drag starts, then carry it onto the target.
      const drag = async (name, target) => {
        const from = await node(name).boundingBox();
        await page.mouse.move(from.x + 20, from.y + 20);
        await page.mouse.down();
        await page.mouse.move(from.x + 40, from.y - 10, { steps: 4 });
        await page.waitForTimeout(80);
        const to = await target().boundingBox();
        await page.mouse.move(to.x + 30, to.y + Math.min(24, to.height / 2), { steps: 6 });
        await page.mouse.up();
      };
      const dirty = () => page.locator('.org-dirty').isVisible();
      assert.equal(await dirty(), false, 'nothing to save yet');
      if (label === 'desktop') {
        // Drag a role onto its manager: it moves, the chart says there are unsaved changes, and Save keeps it.
        await drag('Paralegal', () => node('Operations Manager'));
        assert.equal(await page.locator('.org-tree').getByText('Paralegal').count() > 0, true, 'Paralegal is now on the chart');
        assert.equal(await dirty(), true);
        assert.equal(await page.locator('.org-loose').count(), 0, 'nothing is left unplaced');
        // A role cannot be dropped onto something below it.
        await drag('CEO', () => node('QA Specialist'));
        assert.match(await top.innerText(), /CEO/, 'CEO stays on top');
        await page.click('[data-org-save]');
        await page.locator('.org-note', { hasText: 'Saved.' }).waitFor();
        assert.equal((await page.evaluate(() => window.__saved)).find(r => r.name === 'Paralegal').reports_to, 'Operations Manager');
        assert.equal(await dirty(), false);
        // Dropping on the top strip makes a role report to no one.
        await drag('Paralegal', () => page.locator('[data-top]'));
        assert.equal(await dirty(), true);
        await page.click('[data-org-discard]');
        assert.equal(await dirty(), false);
        // Click a role for its details; change who it reports to, add a role under it, and remove an empty one.
        await node('QA Specialist').click();
        const panel = page.locator('.org-panel');
        assert.match(await panel.innerText(), /QA Specialist[\s\S]*What it can do[\s\S]*People \(0\)/);
        assert.equal(await panel.locator('[data-org-remove]').isDisabled(), false, 'an empty role can be removed, whatever its title');
        assert.equal(await panel.locator('[data-org-ability]').count(), 7);
        assert.equal(await panel.locator('[data-org-ability="time_review"]').isChecked(), true);
        assert.equal(await panel.locator('[data-org-ability="invoices"]').isChecked(), false);
        assert.equal(await dirty(), false);
        await panel.locator('[data-org-ability="invoices"]').check();
        assert.equal(await dirty(), true, 'ticking an ability is an unsaved change');
        await page.click('[data-org-discard]');
        assert.equal(await dirty(), false);
        assert.equal(await panel.locator('[data-org-ability="invoices"]').isChecked(), false, 'discarding puts the checklist back');
        await panel.locator('[data-org-parent]').selectOption('Administrator');
        assert.equal(await dirty(), true);
        await panel.locator('[data-org-add] input').fill('Reviewer');
        await panel.locator('[data-org-add] input').press('Enter');
        assert.match(await page.locator('.org-panel').innerText(), /Reviewer/);
        assert.equal(await page.locator('.org-node.is-new').count(), 1, 'a new role is drawn dashed until it is saved');
        await page.locator('.org-panel [data-org-remove]').click();
        assert.equal(await page.locator('.org-node[data-role="Reviewer"]').count(), 0);
        await page.click('[data-org-discard]');
        // Branches fold away to make room, and Expand all brings them back.
        const before = await page.locator('.org-tree .org-node').count();
        await page.locator('[data-fold="Operations Manager"]').click();
        assert.equal(await page.locator('.org-tree .org-node').count() < before, true);
        await page.click('[data-z="expand"]');
        assert.equal(await page.locator('.org-tree .org-node').count(), before);
        // Fit: a big monitor shows the whole chart at full size; a large chart shrinks to fit without scrolling.
        await page.setViewportSize({ width: 2560, height: 1300 });
        await page.click('[data-z="fit"]');
        const fits = () => page.evaluate(() => {
          const vp = document.querySelector('.org-viewport').getBoundingClientRect(), tree = document.querySelector('.org-tree').getBoundingClientRect();
          return { inside: tree.left >= vp.left - 1 && tree.right <= vp.right + 1 && tree.top >= vp.top - 1 && tree.bottom <= vp.bottom + 1,
            pct: parseInt(document.getElementById('org-pct').textContent, 10), onScreen: vp.bottom <= innerHeight + 1 };
        });
        let f = await fits();
        assert.equal(f.inside && f.onScreen, true, 'the whole chart is on one 27 inch screen');
        assert.equal(f.pct >= 100 && f.pct <= 125, true, 'a small chart grows a little on a big monitor');
        await page.evaluate(() => { for (let i = 0; i < 30; i++) roleDraft.push({ name: 'Team ' + i, reports_to: 'Operations Manager', description: '', abilities: [], people: [], saved: false }); renderRoles(); });
        f = await fits();
        assert.equal(f.inside && f.onScreen, true, 'a large chart still fits without scrolling');
        assert.equal(f.pct < 100, true, 'and is scaled down to do it');
        const pct = () => page.evaluate(() => parseInt(document.getElementById('org-pct').textContent, 10));
        await page.click('[data-z="in"]');
        assert.equal(await pct() > f.pct, true, 'zoom in works');
        await page.click('[data-z="out"]');
        assert.equal(await pct() <= f.pct + 1, true, 'zoom out works');
        // Ctrl + scroll zooms at the pointer; a plain scroll is left alone for the page.
        const wheel = (deltaY, ctrlKey) => page.evaluate(([deltaY, ctrlKey]) => {
          const vp = document.querySelector('.org-viewport'), r = vp.getBoundingClientRect();
          const ev = new WheelEvent('wheel', { deltaY, ctrlKey, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true });
          vp.dispatchEvent(ev);
          return ev.defaultPrevented;
        }, [deltaY, ctrlKey]);
        assert.equal(await wheel(-200, false), false, 'a plain scroll is not taken over');
        const base = await pct();
        assert.equal(await wheel(-200, true), true);
        assert.equal(await pct() > base, true, 'Ctrl + scroll up zooms in');
        assert.equal(await wheel(200, true), true);
        assert.equal(await page.locator('.org-viewport.can-pan').count(), 1, 'a zoomed chart can be dragged around');
        await page.click('[data-z="fit"]');
        assert.equal(await page.locator('.org-viewport.can-pan').count(), 0);
        assert.equal(await page.locator('[data-z="fit"]').getAttribute('aria-pressed'), 'true');
        await page.click('[data-org-discard]');
        await page.setViewportSize({ width: 1440, height: 980 });
      } else {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        assert.equal(overflow, false, 'the chart does not push the phone page sideways');
        await node('QA Specialist').click();
        assert.equal(await page.locator('.org-panel [data-org-parent]').isVisible(), true, 'a phone uses the details panel to move a role');
      }
      assert.deepEqual(errors, []);
      console.log(`PASS roles tab, editor and org chart (${label})`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
})();
