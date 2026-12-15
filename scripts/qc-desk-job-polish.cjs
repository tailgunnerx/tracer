// Run from the repo root with playwright-core and Chrome. No backend or live data required.
// Job history badges and pinned header, coordinators reassigning from the right-click menu, and the
// custom colour chooser for Priority and Tags.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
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
      state.user = { email: 'pm@example.test', display_name: 'Pat Manager', role: 'Project Manager', scopes: ['tickets:write', 'admin:all'] };
      const at = n => new Date(Date.UTC(2026, 0, 5, 9, n)).toISOString();
      const note = (id, body, who = 'pm@example.test') => ({ comment_id: id, ticket_id: 'TKT-1001', author_email: who, author_name: who, body, created_at: at(id), phase: null });
      window.__notes = [
        note(1, 'Status changed from Open to In Progress'),
        note(2, 'Assignee changed from Unassigned to staff2@example.test'),
        note(3, 'Priority changed from Standard to Rush / Same-Day'),
        note(4, 'Tag changed from Unset to Partner review\nDue date changed from Unset to 2026-02-01'),
        note(5, 'Intake changed from Not started to Completed'),
        note(6, 'Intake changed from Completed to In progress'),
        note(7, 'Please call the client first.'),
        ...Array.from({ length: 12 }, (_, i) => note(8 + i, 'Status changed from In Progress to On Hold')),
        note(20, 'Status changed from On Hold to Closed'),
      ];
      window.__puts = [];
      api = async (url, options) => {
        if (url.includes('/comments')) return window.__notes;
        if (options?.method === 'PUT') { window.__puts.push({ url, body: JSON.parse(options.body) }); return { tags: JSON.parse(options.body).tags.map(t => ({ ...t, open_jobs: 0 })), palette: state.tagPalette }; }
        return [];
      };
      showWorkspace();
      state.directory = [{ display_name: 'Pat Manager', email: 'pm@example.test', desk_access: true, role: 'Project Manager' }, ...Array.from({ length: 3 }, (_, i) => ({ display_name: 'Staff ' + (i + 1), email: 'staff' + (i + 1) + '@example.test', desk_access: true, role: 'Paralegal' }))];
      state.matters = [{ name: 'Northwind', matter_code: '101', client: 'Northwind Group' }];
      state.jobLabels = [{ name: 'Partner review', color: '#6d28d9' }];
      paintLabelMenus();
      const job = (n, extra) => ({ ticket_id: 'TKT-' + n, matter_code: '101', title: 'Job ' + n, status: 'Open', priority: 'Standard', tag: '', assignee_email: '', category: 'Ingestion', due_date: '', requester_email: 'pm@example.test', created_at: at(0), ...extra });
      state.tickets = [job(1001, { assignee_email: 'staff1@example.test' }), job(1002)];
      switchTab('requests');
      renderQueue();
    });

    // History from the right-click menu: badges for the values, an icon for the kind of change.
    const row = id => page.locator('#queue-tbody tr[data-open-tkt="' + id + '"]');
    await row('TKT-1001').click({ button: 'right' });
    const menu = page.locator('#job-menu');
    await menu.waitFor();
    await menu.getByRole('button', { name: 'History', exact: true }).click();
    const pop = page.locator('#job-history-pop');
    await pop.locator('.hist-item').first().waitFor();
    const items = pop.locator('.hist-item');
    assert.equal(await items.count(), 20 + 1, 'every note plus the creation line');
    const first = items.first();
    assert.match(await first.innerText(), /Status[\s\S]*On Hold[\s\S]*Completed/, 'newest first, and Closed reads as Completed');
    assert.equal(await first.locator('.badge-closed').innerText(), 'Completed');
    assert.equal(await first.locator('.badge-hold').innerText(), 'On Hold');
    assert.ok(await first.locator('.hist-status svg').isVisible(), 'status changes get a status icon');
    const text = id => items.nth(20 - id);
    assert.equal(await text(1).locator('.badge-progress').innerText(), 'In Progress');
    assert.equal(await text(1).locator('.badge-open').innerText(), 'Open');
    const who = await text(2).innerText();
    assert.match(who, /Staff 2/);
    assert.doesNotMatch(who, /@/, 'people are shown by name, not email');
    assert.equal(await text(2).locator('.hist-none').innerText(), 'Unassigned');
    assert.ok(await text(2).locator('.hist-person').isVisible());
    assert.ok(await text(3).locator('.hist-flag').isVisible());
    assert.equal(await text(3).locator('.tag-badge').count(), 2, 'the old and new priority show as coloured badges');
    assert.ok(await text(4).locator('.hist-tag, .hist-edit').first().isVisible(), 'a mixed change gets the general edit icon');
    assert.match(await text(4).innerText(), /Due date[\s\S]*2026-02-01/);
    assert.equal(await text(5).locator('.badge-closed').innerText(), 'Completed', 'a task completed shows green');
    assert.equal(await text(5).locator('.badge-idle').innerText(), 'Not started');
    assert.ok(await text(6).locator('.hist-reopen').isVisible(), 'a task taken back gets its own icon');
    assert.equal(await text(6).locator('.badge-progress').innerText(), 'In progress');
    assert.ok(await text(7).locator('.hist-note').isVisible());
    assert.match(await text(7).innerText(), /Please call the client first/);
    assert.ok(await items.last().locator('.hist-created').isVisible());
    // The header with the X stays in the top right while the list scrolls.
    const place = () => pop.evaluate(d => {
      const box = el => el.getBoundingClientRect();
      const head = box(d.querySelector('header')), x = box(d.querySelector('.x-close')), dialog = box(d);
      return { headTop: Math.round(head.top), xTop: Math.round(x.top), xRightGap: Math.round(dialog.right - x.right), dialogTop: Math.round(dialog.top) };
    });
    const before = await place();
    assert.ok(before.xRightGap < 40, 'the X sits at the right edge of the header');
    const scrolled = await pop.locator('.history-list').evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
    assert.ok(scrolled > 100, 'the list scrolls');
    assert.deepEqual(await place(), before, 'the header and X do not move');
    assert.match(await pop.locator('header').innerText(), /History · Job #/);
    await pop.locator('.x-close').click();
    assert.equal(await pop.evaluate(d => d.open), false);

    // Right-click Assign: a coordinator can give a job to anyone; someone without the role can only take a free one.
    const assignRows = async id => {
      await row(id).click({ button: 'right' });
      await menu.waitFor();
      const subs = await menu.locator('.job-sub-trigger').allInnerTexts();
      const assignable = subs.some(t => /^Assign/.test(t.trim()));
      let people = 0, unassign = 0;
      if (assignable) {
        await menu.locator('.job-sub-trigger').first().click();
        people = await menu.locator('[data-assign]:visible').count();
        unassign = await menu.locator('.job-sub-clear:visible').count();
      }
      await page.keyboard.press('Escape');
      return { assignable, people, unassign };
    };
    await page.evaluate(() => { state.user.scopes = ['tickets:write']; state.abilities = ['coord']; });
    const coordinator = await assignRows('TKT-1001');
    assert.deepEqual(coordinator, { assignable: true, people: 5, unassign: 1 }, 'a coordinator sees me, the three others, and Unassign');
    await page.evaluate(() => { state.abilities = []; });
    assert.deepEqual(await assignRows('TKT-1001'), { assignable: false, people: 0, unassign: 0 }, 'without the role an assigned job cannot be given away');
    const free = await assignRows('TKT-1002');
    assert.deepEqual(free, { assignable: true, people: 1, unassign: 0 }, 'but a free job can be taken');
    await page.evaluate(() => { state.user.scopes = ['tickets:write', 'admin:all']; });

    // Colour chooser for Priority and Tags: the usual circles, plus a gradient circle for any colour.
    await page.evaluate(() => {
      state.tagPalette = ['#64748b', '#1e40af', '#0e7490', '#047857', '#4d7c0f', '#a16207', '#c2410c', '#b91c1c', '#be185d', '#6d28d9'];
      tagDraft = [{ name: 'Standard', color: '#64748b', open_jobs: 0 }];
      labelDraft = [{ name: 'Partner review', color: '#6d28d9', open_jobs: 0 }];
      switchTab('directory');
    });
    await page.click('[data-admin-tab="jobs"]');
    for (const [box, save, url] of [['#tag-editor', '#tag-save', '/api/job-tags'], ['#label-editor', '#label-save', '/api/job-labels']]) {
      await page.evaluate(() => {
        tagDraft = [{ name: 'Standard', color: '#64748b', open_jobs: 0 }];
        labelDraft = [{ name: 'Partner review', color: '#6d28d9', open_jobs: 0 }];
        renderTagEditor(); renderLabelEditor();
      });
      const editor = page.locator(box);
      await editor.locator('li .tag-swatch').first().click();
      assert.equal(await editor.locator('.tag-palette button.tag-swatch:not(.tag-custom)').count(), 10, 'the ten usual colours stay');
      const custom = editor.locator('.tag-palette .tag-custom');
      assert.equal(await custom.count(), 1, 'one gradient circle after them');
      assert.match(await custom.evaluate(el => getComputedStyle(el).backgroundImage), /conic-gradient/);
      const picker = editor.locator('.tag-picker');
      assert.equal(await picker.count(), 0, 'the picker is closed until the gradient circle is clicked');
      const original = await editor.locator('li > .tag-swatch').first().evaluate(el => getComputedStyle(el).backgroundColor);
      await custom.click();
      await picker.waitFor();
      assert.ok(await picker.locator('.cp-ok').isVisible() && await picker.locator('.cp-cancel').isVisible(), 'OK and Cancel are there');
      const hex = picker.locator('.cp-hex');
      const rowSwatch = editor.locator('li > .tag-swatch').first();
      const bg = () => rowSwatch.evaluate(el => getComputedStyle(el).backgroundColor);
      // Typing a colour previews at once, but only OK makes it stay.
      await hex.fill('#ff00aa');
      assert.equal(await bg(), 'rgb(255, 0, 170)', 'the circle previews the colour');
      assert.match(await editor.locator('.tag-badge').evaluate(el => el.getAttribute('style')), /#ff00aa/);
      await picker.locator('.cp-cancel').click();
      assert.equal(await picker.count(), 0, 'Cancel closes the picker');
      assert.equal(await bg(), original, 'Cancel puts the old colour back');
      assert.equal(await editor.locator('.tag-palette').count(), 1, 'the usual colours are still showing after Cancel');
      // Clicking the shade square and moving the hue slider both change the colour.
      await custom.click();
      await hex.fill('#ff0000');
      const area = await picker.locator('.cp-area').boundingBox();
      await page.mouse.click(area.x + area.width - 1, area.y + 1);
      const [r, g, b] = (await bg()).match(/\d+/g).map(Number);
      assert.ok(r >= 240 && g <= 12 && b <= 12, 'the top right corner is the pure hue: ' + [r, g, b]);
      await picker.locator('.cp-hue').fill('120');
      const [r2, g2] = (await bg()).match(/\d+/g).map(Number);
      assert.ok(g2 > r2, 'moving the hue slider changes the colour');
      await picker.locator('.cp-area').focus();
      await page.keyboard.press('ArrowLeft');
      assert.notEqual(await hex.inputValue(), '#00ff00', 'arrow keys nudge the shade');
      // A bad colour cannot be applied.
      await hex.fill('#12zz56');
      assert.ok(await picker.locator('.cp-ok').isDisabled(), 'OK is off for an invalid colour');
      await hex.fill('#ff00aa');
      assert.ok(await picker.locator('.cp-ok').isEnabled());
      await picker.locator('.cp-ok').click();
      assert.equal(await picker.count(), 0, 'OK closes the picker');
      assert.equal(await editor.locator('.tag-palette').count(), 0, 'and the colour list');
      assert.equal(await bg(), 'rgb(255, 0, 170)', 'OK keeps the colour');
      // A very light colour still gives readable text on its badge.
      await rowSwatch.click();
      await editor.locator('.tag-palette .tag-custom').click();
      assert.ok(await editor.locator('.tag-palette .tag-custom.is-on').count() === 1, 'a picked colour is marked as chosen');
      await editor.locator('.cp-hex').fill('#ffff00');
      await editor.locator('.cp-ok').click();
      const ink = await editor.locator('.tag-badge').evaluate(el => getComputedStyle(el).color);
      const [ir, ig] = ink.match(/\d+/g).map(Number);
      assert.ok(ir < 190 && ig < 190, 'light colours are darkened for the text: ' + ink);
      // Escape cancels; picking a usual colour while the picker is open drops it.
      await rowSwatch.click();
      await editor.locator('.tag-palette .tag-custom').click();
      await editor.locator('.cp-hex').fill('#123456');
      await editor.locator('.cp-hex').press('Escape');
      assert.equal(await editor.locator('.tag-picker').count(), 0);
      assert.equal(await bg(), 'rgb(255, 255, 0)', 'Escape cancels back to the last applied colour');
      await editor.locator('.tag-palette .tag-custom').click();
      await editor.locator('.tag-palette button.tag-swatch:not(.tag-custom)').nth(2).click();
      assert.equal(await editor.locator('.tag-picker').count(), 0);
      await rowSwatch.click();
      await editor.locator('.tag-palette .tag-custom').click();
      await editor.locator('.cp-hex').fill('#ffff00');
      await editor.locator('.cp-ok').click();
      await page.evaluate(() => { window.__puts = []; });
      await page.click(save);
      await page.waitForFunction(() => window.__puts.length === 1);
      const put = await page.evaluate(() => window.__puts[0]);
      assert.equal(put.url, url);
      assert.equal(put.body.tags[0].color, '#ffff00', 'the picked colour is what gets saved');
    }
    assert.deepEqual(errors, []);
    console.log('PASS job history badges and pinned header, coordinator assign, custom colours');
  } finally {
    await browser.close();
  }
})();
