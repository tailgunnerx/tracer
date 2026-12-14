// Run from the repo root with playwright-core and Chrome. No backend or live data required.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

async function loadDashboard(page, email = 'alex@example.test') {
  await page.goto('http://localhost/');
  await page.evaluate(email => {
    state.user = { email, display_name: 'Alex Rivera', role: 'Project Manager', scopes: ['tickets:read'] };
    api = async () => [];
    showWorkspace();
    mountEnterpriseUserMenus();
    const names = ['Devon Park', 'Maya Chen', 'Alex Rivera', 'Jordan Reed', 'Eva Clarke'];
    state.directory = names.map((display_name, i) => ({display_name, email:'staff'+i+'@example.test'}));
    state.matters = ['Northwind','Summit','Horizon','Alder','Westlake','Sierra'].map((name,i) => ({
      name, matter_code:String(101+i), client:name+' Group'
    }));
    state.sows = state.matters.map(m => ({matter_code:m.matter_code, status:'Active'}));
    state.opsReport = {company_kpis:{total_estimated_revenue:63420}};
    const titles = ['Review submitted documents','Validate custodian list','Prepare rolling production','Review privilege log','Verify export counts','Ingest supplemental records'];
    state.tickets = Array.from({length:48}, (_, i) => {
      const matter = state.matters[i % state.matters.length];
      const due = new Date();
      due.setDate(due.getDate()+i-1);
      const stage = i%10;
      return {
        ticket_id:'TKT-'+(1358-i), matter_code:matter.matter_code, client_name:matter.client,
        title:titles[i%titles.length], status:i>=35?'Closed':stage<3?'Open':'In Progress',
        priority:i%7===0?'Rush / Same-Day':i%11===0?'Court/SEC Deadline':'Standard',
        assignee_email:state.directory[[0,1,2,0,3,1,4,0,2,5,1,0][i%12]]?.email || '', category:'Ingestion',
        due_date:[due.getFullYear(),String(due.getMonth()+1).padStart(2,'0'),String(due.getDate()).padStart(2,'0')].join('-'),
        phase_cpuboss_by:stage>=3?'Devon Park':null, phase_execution_by:stage>=7?'Maya Chen':null,
        phase_qa_by:stage>=9?'Jordan Reed':null,
      };
    });
    renderDashboard();
  }, email);
}

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    for (const mobile of [false,true]) {
      const page = await browser.newPage({
        viewport:mobile?{width:390,height:844}:{width:1440,height:980},
        isMobile:mobile, hasTouch:mobile,
      });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(3500);
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if(url.host!=='localhost' || !/^\/(app\.js|sounds\.js|styles\.css|assets\/[-\w./]+)?$/.test(url.pathname)) return route.abort();
        return route.fulfill({path:path.join('web/ticketing',url.pathname==='/'?'index.html':url.pathname)});
      });
      const click = selector => page.locator(selector).click();
      const order = () => page.locator('#dash-board > [data-panel]:visible').evaluateAll(panels=>panels.map(p=>p.dataset.panel));
      const screenshot = async step => {
        if(!process.env.DESK_PREVIEWS) return;
        await page.screenshot({path:path.join(process.env.DESK_PREVIEWS,'dashboard-'+step+(mobile?'-phone':'')+'.png')});
      };
      const checkLocked = async () => {
        assert.ok(await page.isVisible('#dash-edit'));
        assert.equal(await page.locator('#tab-dashboard [draggable=true],#tab-dashboard [data-move]:visible,#dash-save:visible').count(),0);
        assert.equal(await page.locator('#dash-new-ticket,#dash-open-builder').count(),0);
        assert.ok(await page.evaluate(()=>{
          const panel=document.querySelector('#tab-dashboard');
          return panel.scrollWidth<=panel.clientWidth+1;
        }),'Dashboard overflows horizontally');
      };

      await loadDashboard(page);
      await screenshot('view');
      await checkLocked();
      const initial = await order();
      assert.ok(initial.includes('queue') && initial.includes('overview') && !initial.includes('priority'));
      assert.equal(await page.locator('#dash-deadlines [data-due-job]').count(),35);
      assert.equal(await page.locator('#dash-deadlines time.late').count(),1);
      await click('#dash-edit');
      await screenshot('edit');
      const first = page.locator('#dash-board > [data-panel]:visible').first();
      const down = first.locator('[data-move=down]');
      if (mobile) await down.tap();
      else await down.press('Enter');
      assert.deepEqual(await order(),[initial[1],initial[0],...initial.slice(2)]);
      await page.evaluate(()=>renderDashboard());
      assert.equal((await order())[0],initial[1]);
      await click('#dash-cancel');
      assert.deepEqual(await order(),initial);
      await checkLocked();

      await click('#dash-edit');
      if (!mobile) {
        const source=page.locator('[data-panel=status] [data-drag]');
        const target=page.locator('[data-panel=workload]');
        await source.dragTo(target,{targetPosition:{x:20,y:110}});
        assert.notDeepEqual(await order(),initial);
      }
      await click('[data-panel=workload] [data-hide]');
      await click('[data-add=priority]');
      const custom=await order();
      assert.ok(custom.includes('priority') && !custom.includes('workload'));
      await click('#dash-save');
      await checkLocked();
      await loadDashboard(page);
      assert.deepEqual(await order(),custom);
      await click('#dash-edit');
      await click('#dash-reset');
      assert.deepEqual(await order(),initial);
      await click('[data-wtab=requests]');
      assert.ok(await page.isVisible('#open-new-ticket'));
      await click('[data-wtab=dashboard]');
      await checkLocked();
      assert.deepEqual(await order(),custom);
      await loadDashboard(page,'other@example.test');
      assert.deepEqual(await order(),initial);
      await click('#dash-deadlines button:first-child');
      assert.equal(await page.evaluate(()=>state.selectedTicketId),'TKT-1358');
      await click('[data-wtab=dashboard]');
      await page.evaluate(()=>{state.tickets=[];renderDashboard();});
      await checkLocked();
      assert.doesNotMatch(await page.innerText('#tab-dashboard'),/New Job|Workflow Template/i);
      await click('#dash-edit');
      await page.selectOption('#desk-workspace','it');
      await page.selectOption('#desk-workspace','client');
      await checkLocked();
      assert.deepEqual(errors,[]);
      console.log('PASS dashboard customization', mobile?'mobile':'desktop');
      await page.close();
    }
  } finally { await browser.close(); }
})();
