const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({
        viewport: mobile ? {width: 390, height: 844} : {width: 1366, height: 720},
        hasTouch: mobile, isMobile: mobile,
      });
      page.setDefaultTimeout(3000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.host !== 'localhost' || !/^\/(app\.js|styles\.css|assets\/[-\w./]+)?$/.test(url.pathname)) return route.abort();
        return route.fulfill({path: path.join('web/ticketing', url.pathname === '/' ? 'index.html' : url.pathname)});
      });
      await page.goto('http://localhost/');
      await page.evaluate(() => {
        state.user = {display_name:'Test', role:'staff', scopes:['it:manage'], email:'test@example.org'};
        state.tickets = ['T1','T2'].map(ticket_id => ({ticket_id, title: ticket_id, client_name: ticket_id, status:'Open'}));
        api = async () => [];
        showWorkspace();
      });
      const click = selector => page.locator(selector).click();
      const rail = name => click('[data-rail="' + name + '"]');
      const check = async (name, panel = name) => {
        assert.deepEqual(await page.locator('.rail-btn.active').evaluateAll(bs => bs.map(b => b.dataset.rail)), [name]);
        assert.deepEqual(await page.locator('.tab-panel:visible').evaluateAll(ps => ps.map(p => p.id)), ['tab-' + panel]);
      };
      // Time Entries is an isolated preview. A simulated submission must never write to Desk.
      await page.evaluate(() => {
        window.timeWrites = [];
        api = async (url, options) => {
          if (options?.method && options.method !== 'GET') window.timeWrites.push(url);
          return [];
        };
        state.tickets[0].assignee_email = state.user.email;
      });
      await click('[data-wtab="time"]');
      await check('workspace','time');
      assert.equal(await page.innerText('.wtab.active'), 'Time Entries');
      assert.match(await page.innerText('#tab-time h1'), /^Time Entries/);
      assert.ok(await page.locator('#time-team').isHidden());
      await click('[data-time-ticket="T1"]');
      const selectTime = (field, label) => page.selectOption('#time-'+field, {label});
      assert.equal(await page.locator('#time-start option').count(), 97);
      assert.ok(await page.locator('#time-end').isDisabled());
      await selectTime('start','11:45 PM');
      await selectTime('end','12:00 AM (next day)');
      assert.match(await page.innerText('#time-duration'), /15m/);
      await selectTime('start','12:15 PM');
      assert.equal(await page.locator('#time-end option').nth(1).innerText(), '12:30 PM');
      await selectTime('end','1:00 PM');
      assert.match(await page.innerText('#time-duration'), /45m/);
      await click('#time-save');
      assert.equal(await page.innerText('#time-total'), '45m');
      await page.fill('#time-search','T2');
      await click('[data-time-ticket="T2"]');
      await selectTime('start','10:00 AM');
      await selectTime('end','11:15 AM');
      await page.selectOption('#time-billable','0');
      await click('#time-save');
      assert.equal(await page.innerText('#time-total'), '2h');
      assert.equal(await page.innerText('#time-billed'), '45m');
      assert.equal(await page.innerText('#time-other'), '1h 15m');
      await click('[data-time-ticket="T2"]');
      await selectTime('start','10:30 AM');
      await selectTime('end','11:30 AM');
      await click('#time-save');
      assert.match(await page.innerText('#time-error'), /overlaps/);
      await click('#time-editor [data-dismiss]');
      assert.deepEqual(await page.locator('.mt-when').allTextContents(), ['10:00 AM – 11:15 AM','12:15 PM – 1:00 PM']);
      await click('.mt-entry[data-time-edit="0"]');
      await selectTime('end','1:15 PM');
      await click('#time-save');
      assert.equal(await page.innerText('#time-total'),'2h 15m');
      await click('#time-review');
      assert.match(await page.innerText('#time-rows'), /12:15 PM – 1:15 PM/);
      await click('#time-confirm');
      assert.match(await page.innerText('#time-message'), /preview only/);
      await click('[data-day="-1"]');
      assert.equal(await page.innerText('#time-total'), '0m');
      await click('[data-day="1"]');
      assert.equal(await page.innerText('#time-total'), '2h 15m');
      assert.deepEqual(await page.evaluate(() => window.timeWrites), []);
      // Only people whose role can review time (and admins) see Team review. It follows the role's
      // abilities, not the title, so a custom title with the ability sees it and a Project Manager title without it does not.
      for (const [role, abilities] of [['Project Coordinator', ['coord']], ['Operations Manager', ['coord']], ['Project Manager', ['time_review']],
          ['staff', []], ['Quality Reviewer', ['time_review']], ['Project Manager', []]]) {
        await page.evaluate(([role, abilities]) => { state.user.role = role; state.abilities = abilities; }, [role, abilities]);
        await click('[data-wtab="time"]');
        assert.equal(await page.locator('#time-team').isVisible(), abilities.includes('time_review'), role + ' ' + abilities);
      }
      await rail('directory');
      assert.ok(await page.locator('#billing-settings').isHidden());
      assert.ok(await page.locator('[data-admin-tab="billing"]').isHidden());
      await page.evaluate(() => state.user.scopes.push('admin:all'));
      await rail('directory');
      await click('[data-admin-tab="billing"]');
      assert.equal(await page.locator('[data-setting="coordinator"]').count(),0);
      assert.match(await page.innerText('#billing-route'), /Project Manager approval/);
      await click('[data-setting="projectManager"]');
      assert.doesNotMatch(await page.innerText('#billing-route'), /Project Manager/);
      assert.doesNotMatch(await page.innerText('#billing-route'), /Coordinator/);
      await click('[data-wtab="time"]');
      await click('#time-team');
      // Changing settings must not skip the original submission's review.
      const approve = '.mt-decision button[value="approve"]';
      assert.match(await page.innerText(approve), /Project Manager/);
      await page.fill('.mt-decision input','Verify allocation');
      await click('.mt-decision button[value="return"]');
      assert.match(await page.innerText('#time-message'), /Verify allocation/);
      await rail('directory');
      await click('[data-setting="projectManager"]');
      await click('[data-wtab="time"]');
      await click('#time-review');
      await click('#time-confirm');
      await click('#time-team');
      assert.match(await page.innerText(approve), /Project Manager/);
      await click(approve);
      assert.equal(await page.innerText('.mt-state'),'Ready for Accounting');
      await click('#time-recap [data-dismiss]');
      assert.deepEqual(await page.evaluate(() => window.timeWrites), []);
      await page.evaluate(() => state.user.scopes.pop());
      await rail('audit');
      await check('audit', 'reports');
      assert.equal(await page.locator('.wtab.active').count(), 0);
      const heading = page.getByRole('heading', {name:/Audit Trail/});
      const box = await heading.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, 'Audit heading in view');
      await rail('reports');
      await check('reports');
      assert.equal(await page.locator('#tab-reports').evaluate(el => el.scrollTop), 0);
      assert.ok(await page.locator('[data-wtab="reports"].active').isVisible());
      const weeklyValues = () => page.locator('#ops-weekly-changes').evaluate(el =>
        Array.from(el.querySelectorAll('div')).filter(d => !d.children.length && /^\+?\d/.test(d.textContent))
          .map(d => d.textContent.replace(/^\+/, '')));
      assert.deepEqual(await weeklyValues(), ['0','0','0','0','0 / 0','0']);
      await page.evaluate(() => {
        const recent = new Date(Date.now() - 86400000).toISOString();
        const old = new Date(Date.now() - 8 * 86400000).toISOString();
        state.matters = [{created_at:recent, status:'Closed'}, {created_at:old, status:'Closed'}];
        Object.assign(state.tickets[0], {created_at:recent, category:'Ingestion', priority:'High'});
        Object.assign(state.tickets[1], {created_at:old, category:'Production Export', priority:'High'});
      });
      await rail('audit');
      assert.deepEqual(await weeklyValues(), ['1','1','1','0','1 / 0','1']);
      await click('[data-wtab="reports"]');
      await check('reports');
      await rail('workspace');
      const menu = await page.locator('#flyout-workspace').boundingBox();
      assert.ok(menu.x + menu.width <= page.viewportSize().width);
      await page.keyboard.press('Escape');
      assert.ok(await page.locator('#flyout-workspace').isHidden());
      await check('reports');
      for (const [group, panels] of [['workspace',['clients','templates','sows']], ['accounting',['sows','billing']]]) {
        for (const panel of panels) {
          await rail(group);
          await click('#flyout-' + group + ' [data-go-tab="' + panel + '"]');
          await check(group, panel);
        }
      }
      await rail('directory');
      await check('directory');
      await rail('dashboard');
      await check('dashboard');
      await page.evaluate(() => {
        state.matters = [{matter_code:'101', name:'Sample A'}, {matter_code:'102', name:'Sample B'}];
        state.tickets.forEach((ticket, i) => { ticket.matter_code = state.matters[i].matter_code; });
        renderMatters(); renderDashboard(); renderQueue();
      });
      await click('[data-wtab="requests"]');
      for (const [matter, count] of [['101', 1], ['', 2]]) {
        await page.fill('#filter-matter-find', matter);
        assert.equal(await page.locator('#queue-tbody [data-open-tkt]').count(), count);
        assert.equal(await page.evaluate(() => getFilteredTickets().length), count);
      }
      await page.fill('#filter-matter-find', '101');
      await page.evaluate(() => {
        const rows = ['Open', 'In Progress', 'Resolved', 'Closed'].map((status, i) => ({
          it_ticket_id:'IT-' + (1001+i), status, title:['Replace laptop dock','Restore VPN access','Install PDF editor','Reset workstation'][i],
          priority:i % 2 ? 'Standard' : 'Critical Outage', category:'Workstation / Hardware',
          description:'Support request', requester_email:'test@example.org', assignee_email:'help@example.org', resolution_notes:'',
        }));
        state.itTemplates = [{id:'hardware', revision:1, name:'Workstation / Hardware',
          fields:[{label:'Which device?', required:true}], steps:['Inspect equipment']}];
        state.itTickets = structuredClone(rows);
        renderItTickets();
        window.rejectCreate = true;
        api = async (url, opts = {}) => {
          if (url === '/api/it-tickets' && opts.method === 'POST') {
            if (window.rejectCreate) throw new Error('Test save failure');
            const created = {...JSON.parse(opts.body), status:'Open', it_ticket_id:'IT-1005', requester_email:state.user.email};
            rows.unshift(created);
            return structuredClone(created);
          }
          if (url.startsWith('/api/it-tickets/') && opts.method === 'PATCH') {
            const row = rows.find(t => url.endsWith('/' + t.it_ticket_id));
            Object.assign(row, JSON.parse(opts.body));
            return {it_ticket_id:row.it_ticket_id};
          }
          if (url === '/api/it-tickets') return structuredClone(rows);
          if (url === '/api/tickets') return state.tickets;
          if (url === '/api/matters') return state.matters;
          if (url === '/api/reports/operations') return null;
          return [];
        };
      });
      await page.selectOption('#desk-workspace','it');
      assert.ok(await page.locator('#tab-it').isVisible());
      assert.equal(await page.locator('.icon-rail:visible, .workspace-tabbar:visible, #filter-matter:visible').count(), 0);
      assert.equal(await page.locator('#it-tbody [data-it-open]:visible').count(), 4);
      await click('[data-it-filter="Critical"]');
      assert.equal(await page.locator('#it-tbody [data-it-open]:visible').count(), 1);
      await click('#it-tbody [data-it-open]:visible');
      assert.match(await page.locator('#it-detail-title').innerText(), /Replace laptop dock/);
      await click('#it-detail-modal [aria-label="Close"]');
      await click('[data-it-filter="All"]');
      await click('#it-new-ticket');
      assert.ok(await page.locator('#ticket-modal').isHidden());
      await page.fill('#it-location','Remote');
      await page.fill('[data-it-answer]', 'Laptop');
      await page.fill('#it-title','VPN problem');
      await page.fill('#it-desc','Connection drops');
      await click('#new-it-form [type=submit]');
      assert.ok(await page.locator('#new-it-modal').isVisible());
      assert.equal(await page.inputValue('#it-title'),'VPN problem');
      await page.evaluate(() => { window.rejectCreate = false; });
      await click('#new-it-form [type=submit]');
      await page.locator('#new-it-modal').waitFor({state:'hidden'});
      await page.locator('[data-it-status="IT-1005"]').selectOption('In Progress');
      await page.waitForFunction(() => state.itTickets.some(t => t.it_ticket_id === 'IT-1005' && t.status === 'In Progress'));
      await page.fill('[data-it-notes="IT-1005"]','Reconnected');
      await click('[data-it-save="IT-1005"]');
      await page.waitForFunction(() => state.itTickets.some(t => t.resolution_notes === 'Reconnected'));
      await page.selectOption('#desk-workspace','client');
      await check('workspace','requests');
      assert.equal(await page.inputValue('#filter-matter'),'101');
      await rail('dashboard');
      assert.equal(await page.locator('#dash-recent-tbody [data-open-tkt]').count(), 2);
      await page.evaluate(() => { api = async () => []; });
      if (!mobile) {
        // Inspect the canvas labels without writing a download to disk.
        await page.evaluate(() => {
          const draw = CanvasRenderingContext2D.prototype.fillText;
          CanvasRenderingContext2D.prototype.fillText = function (...args) {
            window.labels.push(String(args[0]));
            return draw.apply(this, args);
          };
          HTMLAnchorElement.prototype.click = function () { window.exported = this.href.startsWith('data:image/png'); };
        });
        for (const stats of [[], [{actor_name:'Sample Analyst', total_actions:42}]]) {
          await page.evaluate(rows => {
            window.labels = [];
            window.exported = false;
            state.opsReport = {employee_daily_stats: rows};
          }, stats);
          await click('[data-wtab="reports"]');
          await click('#export-pm-png');
          await page.waitForFunction(() => window.exported);
          const labels = await page.evaluate(() => window.labels.join(' '));
          assert.match(labels, /1 \/ 0/);
          if (stats.length) assert.match(labels, /Sample Analyst.*42/);
          else assert.doesNotMatch(labels, /Test \(2 actions\)|Morgan Vance/);
        }
        await page.evaluate(async () => {
          let release;
          api = url => url.includes('/T1/') ? new Promise(resolve => {release = resolve;}) : Promise.resolve([]);
          const slow = openTicketIssue('T1');
          await openTicketIssue('T2');
          release([]);
          await slow;
        });
        assert.match(await page.locator('.issue-topbar').innerText(), /T2/);
        await click('#back-to-queue-btn');
        assert.ok(await page.locator('[data-wtab="requests"].active').isVisible());
        await click('[data-tab-tid="T2"] .chrome-tab-label');
        await rail('audit');
        await click('[data-close-tid="T2"]');
        await check('audit', 'reports');
        // Audit opens as its own tab in the strip; the job tab behind it is no longer the one in front.
        assert.deepEqual(await page.locator('.chrome-ticket-tab.active').evaluateAll(tabs => tabs.map(t => t.dataset.key)), ['p:audit']);
        await click('[data-close-panel="audit"]');
        assert.equal(await page.locator('[data-tab-panel="audit"]').count(), 0, 'closing the Audit tab removes it from the strip');
      }
      // Keep queue filters and scroll position when returning from a full-width ticket.
      await click('[data-wtab="requests"]');
      await page.evaluate(() => {
        state.tickets = Array.from({length:24}, (_, i) => ({
          ticket_id:'Q' + i, title:'Review collection ' + i, status:'Open', matter_code:i === 23 ? '102' : '101',
        }));
        renderQueue();
      });
      await click('#queue-tbody [data-open-tkt="Q0"]');
      const queue = page.locator('#queue-shell');
      const strip = page.locator('#open-ticket-tabs');
      assert.ok(await queue.isHidden());
      assert.ok(await page.locator('#issue-shell').isVisible());
      const detail = await page.locator('.ticket-phases').boundingBox();
      const shell = await page.locator('#issue-shell').boundingBox();
      assert.ok(detail.width <= 930);
      assert.ok(Math.abs(detail.x + detail.width / 2 - shell.x - shell.width / 2) <= 12);
      if (mobile) assert.ok(detail.width > shell.width * 0.85);
      const nav = await page.locator('.workspace-tabbar').boundingBox();
      assert.ok((await strip.boundingBox()).y >= nav.y + nav.height - 1);
      await click('#back-to-queue-btn');
      assert.equal(await page.locator('#queue-tbody [data-open-tkt]').count(), 23);
      const rows = page.locator('#queue-tbody [data-open-tkt]');
      await rows.nth(12).scrollIntoViewIfNeeded();
      const scrollTop = () => page.locator('#tab-requests').evaluate(el => el.scrollTop);
      const offsetBefore = await scrollTop();
      assert.ok(offsetBefore > 0);
      await rows.nth(12).click();
      await click('#back-to-queue-btn');
      assert.equal(await scrollTop(), offsetBefore);
      await click('[data-close-tid="Q12"]');
      for (let i = 1; i <= 12; i++) {
        await rows.nth(i).click();
        await click('#back-to-queue-btn');
      }
      await rows.first().click();
      assert.equal(await strip.locator('[data-tab-tid="Q0"]').count(), 1);
      assert.match(await page.locator('.issue-topbar').innerText(), /Q0/);
      await page.waitForFunction(() => {
        const host = document.querySelector('#open-ticket-tabs');
        const box = host.getBoundingClientRect();
        const active = host.querySelector('.active').getBoundingClientRect();
        return active.left >= box.left - 1 && active.right <= box.right + 1;
      });
      // Open jobs show only their number, so a dozen of them fit on a desktop screen without scrolling;
      // details appear on hover. Phones still scroll.
      const overflows = await strip.evaluate(el => el.scrollWidth > el.clientWidth);
      const labels = await strip.locator('.chrome-ticket-tab[data-tab-tid] .chrome-tab-label').allTextContents();
      assert.ok(labels.every(text => !text.includes(' · ')), 'tabs show the job number only');
      assert.ok(await strip.locator('.chrome-ticket-tab[title]').count() === await strip.locator('.chrome-ticket-tab').count(), 'every tab carries its details for hover');
      if (!mobile) assert.equal(overflows, false, 'a dozen open jobs fit without a scroll bar');
      if (!mobile && overflows) {
        await strip.hover();
        const offset = await strip.evaluate(el => el.scrollLeft);
        await page.mouse.wheel(0, 140);
        await page.waitForFunction(left => document.querySelector('#open-ticket-tabs').scrollLeft > left, offset);
      }
      await click('[data-close-tid="Q0"]');
      assert.match(await page.locator('.issue-topbar').innerText(), /Q1/);
      await strip.locator('[data-tab-tid="Q2"] .chrome-tab-label').press('Enter');
      assert.match(await page.locator('.issue-topbar').innerText(), /Q2/);
      if (!mobile) {
        const tab = id => strip.locator('[data-tab-tid="' + id + '"]');
        await tab('Q2').dragTo(tab('Q1'));
        const order = await strip.locator('[data-tab-tid]').evaluateAll(tabs => tabs.map(t => t.dataset.tabTid));
        assert.ok(order.indexOf('Q2') < order.indexOf('Q1'));
        assert.match(await page.locator('.issue-topbar').innerText(), /Q2/);
      }
      await click('#back-to-queue-btn');
      assert.ok(await page.locator('#issue-shell').isHidden());
      assert.equal(await page.inputValue('#filter-matter'), '101');
      await click('#queue-tbody tr[data-open-tkt="Q1"]');
      assert.ok(await queue.isHidden());
      // Model a stage handoff and a failed write without changing the ticket-wide status.
      await page.evaluate(async () => {
        const ticket = state.tickets.find(t => t.ticket_id === state.selectedTicketId);
        Object.assign(ticket, {phase_intake_by:'Alex', phase_cpuboss_by:'Sam',
          carrier_tracking:'sftp://files.example.org/data/Test-01/',
          ingest_checks:['Inspect load'], qc_checks:['Sample records'],
          phase_status:'Not started', can_update_phase:true});
        window.updates = [];
        const originalApi = api;
        const originalRefresh = refreshData;
        window.restoreDesk = () => { api = originalApi; refreshData = originalRefresh; };
        state.user.scopes.push('tickets:write');
        const notes = [{comment_id:1, body:'Legacy note', author_name:'Sam', created_at:new Date().toISOString()}];
        api = async (url, opts) => {
          if (url.endsWith('/comments')) {
            if (opts?.method !== 'POST') return notes.slice();
            const update = JSON.parse(opts.body);
            if (update.body === 'Retry') throw new Error('Note rejected');
            const note = {...update, author_name:'Analyst', comment_id:notes.length+1, created_at:new Date().toISOString()};
            notes.push(note);
            return note;
          }
          if (opts?.method === 'PATCH') {
            const update = JSON.parse(opts.body);
            if (update.reopen_phase) {
              window.updates.push(update);
              Object.assign(ticket, {phase_execution_by:null, phase_status:'In progress', can_update_phase:true});
              return [];
            }
            if (update.phase_status === 'Not started') throw new Error('Update rejected');
            window.updates.push(update);
            ticket.phase_status = update.phase_status;
            if (update.phase_status === 'Completed') {
              Object.assign(ticket, {phase_execution_by:'Test Analyst', phase_status:'Not started', can_update_phase:false});
            }
          }
          return [];
        };
        refreshData = renderTicketDetail;
        await renderTicketDetail();
      });
      const stage = page.locator('.phase-status[data-phase="execution"]');
      const qc = page.locator('.phase-status[data-phase="qa"]');
      assert.equal(await page.locator('.phase-panel').count(), 3);
      assert.equal(await page.locator('.phase-status:enabled').count(), 1);
      assert.equal(await page.locator('.phase-status[data-phase="cpuboss"]').inputValue(), 'Completed');
      assert.ok(await qc.isDisabled());
      if (await page.locator('#phase-cpuboss').isHidden()) await click('.phase-toggle[data-phase="cpuboss"]');
      assert.equal(await page.locator('#ticket-source-path').textContent(), 'sftp://files.example.org/data/Test-01/');
      await click('.phase-toggle[data-phase="qa"]');
      assert.equal(await page.locator('.phase-panel input[type=checkbox], #itab-receipts, #tab-receipts').count(), 0);
      assert.match(await page.locator('#phase-qa').innerText(), /Sample records/);
      assert.match(await page.locator('#phase-execution').innerText(), /Inspect load/);
      assert.match(await page.locator('#earlier-activity').textContent(), /Legacy note/);
      await click('.phase-toggle[data-phase="execution"]');
      assert.ok(await page.locator('#phase-execution').isHidden());
      assert.ok(await stage.isVisible());
      await click('.phase-toggle[data-phase="execution"]');
      assert.equal(await page.locator('.phase-note-form textarea').count(), 3);
      const draft = page.locator('#phase-qa textarea');
      await draft.fill('Draft for QC');
      const note = page.locator('#phase-execution textarea');
      const submit = page.locator('#phase-execution button[type=submit]');
      await note.fill('Retry');
      await submit.click();
      await page.locator('#phase-execution .phase-note-error').waitFor();
      assert.equal(await note.inputValue(), 'Retry');
      await note.fill('Loaded <sample> files');
      await submit.click();
      await page.getByText('Loaded <sample> files', {exact:true}).waitFor();
      await page.evaluate(() => renderTicketDetail());
      assert.match(await page.locator('#phase-execution').innerText(), /Loaded <sample> files/);
      assert.doesNotMatch(await page.locator('#phase-qa').innerText(), /Loaded <sample> files/);
      assert.equal(await draft.inputValue(), 'Draft for QC');
      assert.ok(await page.locator('#phase-cpuboss').isVisible());
      await stage.selectOption('In progress');
      await page.locator('.phase-status:enabled').waitFor();
      const colors = await page.locator('.phase-header').evaluateAll(headers => headers.map(header => ({
        background: getComputedStyle(header).backgroundColor,
        border: getComputedStyle(header.closest('.phase-panel')).borderColor,
        status: getComputedStyle(header.querySelector('select')).color,
      })));
      assert.equal(new Set(colors.map(c => c.background)).size, 1);
      assert.equal(new Set(colors.map(c => c.border)).size, 1);
      assert.equal(new Set(colors.map(c => c.status)).size, 3);
      assert.equal(await stage.inputValue(), 'In progress');
      await stage.selectOption('Not started');
      await page.locator('#ticket-detail-error').waitFor();
      assert.equal(await stage.inputValue(), 'In progress');
      await stage.selectOption('Completed');
      await page.locator('.phase-status[data-phase="execution"]:disabled').waitFor();
      assert.equal(await stage.inputValue(), 'Completed');
      assert.equal(await qc.inputValue(), 'Not started');
      assert.ok(await page.locator('#phase-qa').isVisible());
      assert.deepEqual(await page.evaluate(() => window.updates), [
        {complete_phase:'execution', phase_status:'In progress'}, {complete_phase:'execution', phase_status:'Completed'},
      ]);
      // A task completed by mistake can be taken back: only the most recent one, and only by someone allowed.
      assert.equal(await page.locator('.phase-reopen').count(), 0, 'no Reopen without the right role');
      await page.evaluate(() => { state.abilities = ['execution']; return renderTicketDetail(); });
      assert.equal(await page.locator('.phase-reopen').count(), 1, 'only the most recent completed task has Reopen');
      assert.equal(await page.locator('.phase-reopen').getAttribute('data-reopen-phase'), 'execution');
      await click('.phase-reopen');
      await page.locator('.phase-status[data-phase="execution"]:enabled').waitFor();
      assert.equal(await stage.inputValue(), 'In progress');
      assert.equal(await page.locator('.phase-reopen').count(), 0, 'Intake needs its own role to be reopened');
      assert.equal(await stage.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(238, 242, 255)', 'In progress is the same soft indigo as the job queue');
      assert.deepEqual((await page.evaluate(() => window.updates)).at(-1), {reopen_phase:'execution'});
      assert.equal(await page.locator('#signoff-whole-ticket-btn').count(), 0);
      await page.evaluate(() => window.restoreDesk());
      await click('#back-to-queue-btn');
      assert.ok(await page.locator('#queue-tbody tr[data-open-tkt="Q1"]').isVisible());
      await page.evaluate(() => {
        api = async url => url === '/api/tickets'
          ? state.tickets.map(t => ({...t, can_update_phase:t.ticket_id === 'Q3'})) : [];
      });
      await click('.q-pill[data-qview="ready"]');
      await page.locator('#queue-tbody tr[data-open-tkt="Q3"]').waitFor();
      assert.equal(await page.locator('#queue-tbody tr[data-open-tkt]').count(), 1);
      await page.selectOption('#desk-workspace', 'it');
      assert.ok(await strip.isHidden());
      // Import is a draft. Only an explicit admin save publishes it.
      await page.selectOption('#desk-workspace','client');
      await page.evaluate(async () => {
        state.user.scopes = ['admin:all'];
        window.savedSettings = {revision:0,settings:null};
        api = async (url,opts={})=>{
          if (url==='/api/billing/erpnext') return {user:true,employee:false,invoice:true};
          if (url!=='/api/billing/settings') return [];
          if (opts.method==='PUT') {
            const data=JSON.parse(opts.body);
            window.savedSettings={revision:data.revision+1,settings:data.settings};
          }
          return window.savedSettings;
        };
        await timePreview.loadSettings();
        switchTab('directory');
      });
      if (!await page.locator('#bt-import').isVisible()) await click('[data-admin-tab="billing"]');
      await click('#bt-import');
      assert.equal(await page.evaluate(()=>window.savedSettings.revision),0);
      assert.ok(await page.isChecked('#bt-invoice'));
      await click('#bt-admin details:nth-child(4) summary');
      await click('#bt-add-field');
      await page.fill('#bt-fields [name=title]','Batch ID');
      await click('#bt-save');
      assert.equal(await page.evaluate(()=>window.savedSettings.revision),1);
      await page.fill('#bt-fields [name=title]','Unsaved');
      await page.evaluate(()=>timePreview.loadSettings());
      assert.equal(await page.inputValue('#bt-fields [name=title]'),'Batch ID');
      assert.ok(await page.isChecked('#bt-invoice'));
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS Desk navigation', mobile ? 'mobile' : 'desktop');
    }
  } finally {
    await browser.close();
  }
})();
