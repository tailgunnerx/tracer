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
      for (const [group, panels] of [['workspace',['clients','templates','sows']], ['accounting',['sows','billing','receipts']]]) {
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
        await page.selectOption('#filter-matter', matter);
        assert.equal(await page.locator('#queue-tbody [data-open-tkt]').count(), count);
        assert.equal(await page.evaluate(() => getFilteredTickets().length), count);
      }
      await page.selectOption('#filter-matter', '101');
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
      await click('#topbar-new-ticket');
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
        assert.equal(await page.locator('.chrome-ticket-tab.active').count(), 0);
      }
      // A ticket opens beside a filtered queue. Reopening it reuses its tab.
      await click('[data-wtab="requests"]');
      await page.evaluate(() => {
        state.tickets = Array.from({length:24}, (_, i) => ({
          ticket_id:'Q' + i, title:'Review collection ' + i, status:'Open', matter_code:i === 23 ? '102' : '101',
        }));
        renderQueue();
      });
      await click('#queue-tbody [data-open-tkt="Q0"]');
      const list = page.locator('#compact-ticket-list');
      const strip = page.locator('#open-ticket-tabs');
      assert.ok(await list.isVisible());
      assert.ok(await page.locator('#issue-shell').isVisible());
      assert.equal(await list.locator('[data-open-tkt]').count(), 23);
      const nav = await page.locator('.workspace-tabbar').boundingBox();
      assert.ok((await strip.boundingBox()).y >= nav.y + nav.height - 1);
      for (let i = 1; i <= 12; i++) await click('#compact-ticket-list [data-open-tkt="Q' + i + '"]');
      await click('#compact-ticket-list [data-open-tkt="Q0"]');
      assert.equal(await strip.locator('[data-tab-tid="Q0"]').count(), 1);
      assert.match(await page.locator('.issue-topbar').innerText(), /Q0/);
      await page.waitForFunction(() => {
        const host = document.querySelector('#open-ticket-tabs');
        const box = host.getBoundingClientRect();
        const active = host.querySelector('.active').getBoundingClientRect();
        return host.scrollWidth > host.clientWidth && active.left >= box.left - 1 && active.right <= box.right + 1;
      });
      if (!mobile) {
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
      await click('#view-kanban-btn');
      await click('.kanban-card[data-open-tkt="Q1"]');
      assert.ok(await list.isVisible());
      await click('#back-to-queue-btn');
      assert.ok(await page.locator('.kanban-card[data-open-tkt="Q1"]').isVisible());
      await page.selectOption('#desk-workspace', 'it');
      assert.ok(await strip.isHidden());
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS Desk navigation', mobile ? 'mobile' : 'desktop');
    }
  } finally {
    await browser.close();
  }
})();
