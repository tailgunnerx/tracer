// From the repository root, build ticketing-gateway and install playwright-core first.
// Starts a loopback-only server and uses a disposable database and test accounts.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const net = require('node:net');

(async () => {
  const probe = net.createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  probe.close();
  await once(probe,'close');
  const base = 'http://127.0.0.1:' + port;
  const password = randomUUID(), service=randomUUID();
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'desk-test-'));
  const exe = path.resolve(process.env.CARGO_TARGET_DIR || 'target','debug','ticketing-gateway' + (process.platform === 'win32' ? '.exe' : ''));
  const server = spawn(exe, [], { windowsHide:true, env:{
    ...process.env, TICKETING_PORT:String(port), TRACER_BIND_ADDR:'127.0.0.1',
    TICKETING_DATA_DIR:root, WEB_ROOT:path.resolve('web/ticketing'), TRACER_DEMO_MODE:'0',
    TRACER_JWT_SECRET:randomUUID(), TRACER_INTERNAL_SERVICE_KEY:service,
    TRACER_ADMIN_EMAIL:'owner@example.test', TRACER_ADMIN_PASSWORD:password,
  }});
  let browser;
  const errors = [];
  try {
    browser = await chromium.launch({channel:'chrome'});
    for (let attempt=0; attempt<80; attempt++) {
      if (await fetch(base+'/api/setup/status').then(r=>r.ok).catch(()=>false)) break;
      await delay(150);
    }
    const login = async (name,mobile=false) => {
      const p = await browser.newPage(mobile ? {viewport:{width:390,height:844},isMobile:true,hasTouch:true} : {viewport:{width:1366,height:800}});
      p.setDefaultTimeout(6000);
      p.on('pageerror',e=>errors.push(e.message));
      await p.route('https://**/*',r=>r.abort());
      await p.goto(base+'/?view=desk');
      await p.fill('#email',name+'@example.test');
      await p.fill('#password',password);
      await p.click('#login-submit');
      await p.selectOption('#desk-workspace','client');
      return p;
    };
    const owner = await login('owner');

    for (const [name,role] of [['alex','Staff'],['pat','Project Manager'],['lee','Accounting']]) {
      await owner.evaluate(staff=>api('/api/staff',{method:'POST',body:JSON.stringify(staff)}),
        {email:name+'@example.test',display_name:name,role,password,desk_access:true,discovery_access:false});
    }
    const synced=await fetch(base+'/internal/matters',{method:'POST',headers:{'Content-Type':'application/json','x-internal-service-key':service},
      body:JSON.stringify({matter_code:'101',name:'Sample matter',client:'Sample client',operator_email:'alex@example.test'})});
    assert.ok(synced.ok);
    await owner.click('[data-rail="directory"]');
    await owner.click('[data-admin-tab="billing"]');
    await owner.check('#bt-invoice');
    await owner.click('#bt-admin details:nth-child(3) summary');
    await owner.click('#bt-add-rate');
    await owner.fill('#bt-rates [name=title]','QC');
    await owner.fill('#bt-rates [name=billing]','125.50');
    // Work description templates: load the starter set, then give the first one billing rules.
    await owner.click('#bt-starters');
    const card=owner.locator('#bt-templates .bt-tpl').first();
    await card.locator('.bt-billing > summary').click();
    await card.locator('[data-b=enabled]').check();
    await card.locator('[data-act=list-add][data-kind=services]').click();
    await card.locator('[data-l=services]').fill('Review');
    await card.locator('[data-act=list-add][data-kind=units]').click();
    await card.locator('[data-l=units]').fill('documents');
    await card.locator('[data-b=quantityMin]').fill('1');
    await card.locator('[data-b=increment]').selectOption('30');
    await card.locator('[data-b=minBillable]').selectOption('30');
    await owner.click('#bt-save');
    await owner.getByText('Team settings saved.').waitFor();
    const alex=await login('alex',true);
    const open=async p=>p.click('[data-wtab="time"]');
    await open(alex);
    await alex.click('[data-time-ticket]');
    await alex.selectOption('#time-start','540');
    await alex.selectOption('#time-end','600');
    await alex.selectOption('#time-billable','45');
    await alex.selectOption('[data-key=activity]','QC');
    await alex.click('#time-save');
    await alex.getByText('Draft saved').waitFor();
    const date=await alex.inputValue('#time-date');
    const attempt=(p,body)=>p.evaluate(async body=>{
      try {await api('/api/time',{method:'POST',body:JSON.stringify(body)});return 200;} catch(err){return err.status;}
    },body);
    const getDay=async p=>p.evaluate(async date=>(await api('/api/time?view=mine&from='+date+'&to='+date)).days[0],date);
    const draft=await getDay(alex);
    assert.equal(draft.entries[0].rate,undefined);
    assert.equal(await getDay(owner),undefined);
    const entry=draft.entries[0];
    const save=entries=>attempt(alex,{action:'save',date,settings:1,revision:1,entries});
    assert.equal(await save([entry,entry]),400);
    assert.equal(await save([{...entry,billable:75}]),400);
    assert.equal(await save([{...entry,start:541}]),400);
    assert.equal(await save([{...entry,rate:{billing:'1'},ticket:{...entry.ticket,client_name:'Fake'}}]),200);
    assert.equal((await getDay(alex)).entries[0].ticket.client_name,'Sample client');
    assert.equal(await attempt(alex,{action:'save',date,settings:1,revision:0,entries:[]}),409);
    await alex.reload();
    await open(alex);
    await alex.locator('#time-billed').getByText('45m').waitFor();
    const submit=async ()=>{
      await alex.click('#time-review');
      await alex.click('#time-confirm');
      await alex.locator('#time-message').getByText(/Pending/).waitFor();
    };
    await submit();
    const decision={email:'alex@example.test',date,revision:3,action:'approve'};
    assert.equal(await attempt(alex,decision),403);
    assert.equal(await attempt(alex,{action:'save',date,settings:1,revision:3,entries:[]}),409);
    const pm=await login('pat');
    await open(pm);
    assert.equal(await attempt(pm,{...decision,email:'pat@example.test'}),403);
    await pm.click('#time-team');
    await pm.fill('.mt-decision input','Check billing code');
    await pm.click('.mt-decision [value=return]');
    await pm.getByText('No submitted days in this period.').waitFor();
    await pm.click('#time-recap [data-dismiss]');
    await alex.click('[data-day="0"]');
    await alex.getByText(/Changes requested/).waitFor();
    await submit();
    await pm.click('#time-team');
    await pm.click('.mt-decision [value=approve]');
    await pm.locator('.mt-state').getByText('Ready for Accounting').waitFor();
    const lee=await login('lee');
    await open(lee);
    await lee.click('#time-invoices');
    await lee.getByText(/Total .* USD 94[.]13/).waitFor();
    lee.once('dialog',dialog=>dialog.accept());
    await lee.getByText('Issue invoice',{exact:true}).click();
    await lee.getByText('Print / Save PDF').waitFor();
    const issue={action:'issue',from:date,to:date,keys:['1:0']};
    assert.match(await lee.innerText('#finance-list'),/Sample client/);
    assert.match(await lee.innerText('#finance-list'),/Matter 101/);
    assert.equal(await attempt(pm,issue),403);
    assert.equal(await attempt(lee,issue),409);
    await lee.reload();
    await open(lee);
    await lee.click('#time-invoices');
    await lee.getByText('Print / Save PDF').waitFor();
    // Templates: the server writes the description, so staff cannot send different text.
    const dayOf=n=>new Date(Date.parse(date+'T12:00:00Z')-n*864e5).toISOString().slice(0,10);
    const answers={'Number of documents':'40','Document type':'Contracts',Purpose:'privilege'};
    const tpl=(extra={},day=dayOf(1))=>attempt(alex,{action:'save',date:day,settings:1,revision:0,entries:[
      {...entry,start:600,end:660,billable:60,service:'Review',unit:'documents',quantity:'3',
       template:'Document review',answers,description:'free text that must be ignored',...extra}]});
    assert.equal(await tpl({answers:{...answers,'Document type':'Photos'}},dayOf(2)),400,'choice outside the list');
    assert.equal(await tpl({answers:{Purpose:'privilege'}},dayOf(2)),400,'required answers missing');
    assert.equal(await tpl({template:'No such template'},dayOf(2)),400,'unknown template');
    assert.equal(await tpl({billable:45},dayOf(2)),400,'billable time must follow the increment');
    assert.equal(await tpl({service:'Other'},dayOf(2)),400,'service must come from the list');
    assert.equal(await tpl({quantity:'0.5'},dayOf(2)),400,'quantity below the template minimum');
    assert.equal(await tpl(),200);
    const written=await alex.evaluate(async d=>(await api('/api/time?view=mine&from='+d+'&to='+d)).days[0].entries[0],dayOf(1));
    assert.equal(written.description,'Reviewed 40 Contracts for privilege.');
    assert.equal(written.template,'Document review');
    assert.deepEqual(written.answers,answers);
    // The time entry window builds the same text and limits billing to the template's blocks.
    const staff=await login('alex');
    await open(staff);
    await staff.fill('#time-date',dayOf(3));
    await staff.click('[data-time-ticket]');
    await staff.selectOption('#time-start','600');
    await staff.click('[data-nudge="60"]');
    await staff.selectOption('#time-template','Document review');
    await staff.fill('[data-ans="Number of documents"]','12');
    await staff.selectOption('[data-ans="Document type"]','Emails');
    await staff.selectOption('[data-ans="Purpose"]','responsiveness');
    assert.equal(await staff.inputValue('#time-description'),'Reviewed 12 Emails for responsiveness.');
    assert.deepEqual(await staff.locator('#time-billable option').allInnerTexts(),['1h','30m','0m']);
    assert.match(await staff.innerText('#time-rule-hint'),/30-minute blocks/);
    assert.deepEqual(errors,[]);
    console.log('PASS saved day, returns, approval, permissions and invoice deduplication');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) { const stopped=once(server,'exit'); server.kill(); await stopped; }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})();
