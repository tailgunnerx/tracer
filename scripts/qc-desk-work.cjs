// From the repository root, build ticketing-gateway and transfer-gateway and install playwright-core first.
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
  const jwt=randomUUID();
  const portProbe=net.createServer().listen(0,'127.0.0.1');
  await once(portProbe,'listening');
  const transferPort=portProbe.address().port;
  portProbe.close();
  await once(portProbe,'close');
  const dropBase='http://127.0.0.1:'+transferPort;
  const transfer=spawn(exe.replace('ticketing-gateway','transfer-gateway'),[],{windowsHide:true,env:{
    ...process.env,TRANSFER_PORT:String(transferPort),TRACER_BIND_ADDR:'127.0.0.1',DESK_INTERNAL_URL:base,
    TRANSFER_DATA_DIR:path.join(root,'drop'),WEB_ROOT:path.resolve('web/drop'),TRACER_DEMO_MODE:'0',
    TRACER_JWT_SECRET:jwt,TRACER_INTERNAL_SERVICE_KEY:service,
  }});
  const server = spawn(exe, [], { windowsHide:true, env:{
    ...process.env, TICKETING_PORT:String(port), TRACER_BIND_ADDR:'127.0.0.1',
    TICKETING_DATA_DIR:root, WEB_ROOT:path.resolve('web/ticketing'), TRACER_DEMO_MODE:'0',
    TRANSFER_INTERNAL_URL:dropBase, TRACER_JWT_SECRET:jwt, TRACER_INTERNAL_SERVICE_KEY:service,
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
      p.on('pageerror',e=>{console.error(e.message); errors.push(e.message);});

      await p.addInitScript(()=>{
        window.chimes=0;
        // New-notification pop-ups would cover buttons these checks click, so keep them off here.
        const get=Storage.prototype.getItem;
        Storage.prototype.getItem=function(k){return String(k).startsWith('desk.toasts.')?'0':get.call(this,k);};
        const create=AudioContext.prototype.createOscillator;
        AudioContext.prototype.createOscillator=function(){window.chimes++;return create.call(this);};
      });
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

    const staff=await login('alex');

    const synced=await fetch(base+'/internal/matters',{method:'POST',headers:{'Content-Type':'application/json','x-internal-service-key':service},
      body:JSON.stringify({matter_code:'101',name:'Sample matter',client:'Sample client',operator_email:'alex@example.test'})});
    assert.ok(synced.ok);
    await owner.evaluate(()=>refreshData());
    await owner.click('[data-wtab=templates]');
    await owner.fill('#tpl-name','Delivery check');
    await owner.fill('#tpl-title','Review submitted documents');
    await owner.fill('#tpl-desc','Validate the delivery.');
    await owner.click('[data-add-pal="0"]');
    await owner.fill('[data-step-text="0"]','Compare file count.');
    await owner.click('#tpl-save-btn');
    await owner.waitForFunction(()=>Array.from(document.querySelectorAll('#nt-template option')).some(o=>o.textContent.includes('Delivery check')));
    await owner.click('.wtab[data-wtab="requests"]'); await owner.click('#open-new-ticket');
    assert.equal(await owner.inputValue('#nt-assignee'),'');
    await owner.selectOption('#nt-template',{label:'Delivery check (Ingestion)'});
    assert.equal(await owner.inputValue('#nt-title'),'Review submitted documents');
    assert.match(await owner.inputValue('#nt-desc'),/Compare file count/);
    await owner.fill('#nt-assignee','alex');
    await owner.click('#person-picker .pp-item:nth-child(2)');
    assert.equal(await owner.inputValue('#nt-assignee'),'alex@example.test');
    await owner.click('#new-ticket-form [type=submit]');
    await owner.waitForSelector('#ticket-props-toggle-btn');
    await owner.click('#ticket-props-toggle-btn');
    assert.equal(await owner.inputValue('#assignee-select'),'alex@example.test');
    await owner.click('#ticket-props-close-btn');
    await staff.click('#desk-bell');
    await staff.click('#desk-inbox .unread');
    const area='.phase-notes[data-phase=cpuboss]';
    const write=async(p,text)=>{
      await p.fill(area+' textarea',text);
      await p.click(area+' [type=submit]');
      await p.locator(area+' .comment-body').filter({hasText:text}).waitFor();
    };
    const observer=await login('pat');
    await observer.click('[data-wtab=requests]');
    const row=observer.locator('#queue-tbody tr').filter({hasText:'Review submitted documents'});
    await row.click({button:'right'});
    await observer.click('#job-menu [data-follow-job]');
    await row.locator('.job-actions .follow-bell').waitFor();
    await staff.fill(area+' textarea','Keep this draft');
    await staff.click(area+' summary');
    await write(owner,'The files are ready for intake.');
    await observer.waitForSelector('#desk-bell span:visible');
    await staff.waitForSelector(area+' .reply-link',{state:'attached'});
    assert.equal(await staff.isVisible(area+' textarea'),false);
    await staff.click(area+' summary');
    await staff.waitForSelector(area+' .reply-link');
    assert.equal(await staff.inputValue(area+' textarea'),'Keep this draft');
    await staff.click(area+' .reply-link');
    await write(staff,'I verified the file count.');
    await owner.waitForSelector(area+' .is-reply');
    await owner.waitForFunction(()=>window.chimes>0);
    await owner.click('#desk-bell');
    await owner.waitForSelector('#desk-inbox .unread');
    if(process.env.DESK_PREVIEWS) await owner.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-notifications.png')});
    await owner.click('#desk-bell');
    await owner.click('.user-trigger-btn:visible');
    await owner.click('[data-upop=settings]:visible');
    await owner.click('[data-spage=sounds]');
    await owner.click('#set-sound');
    assert.equal(await owner.getAttribute('#set-sound','aria-checked'),'false');
    assert.ok(await owner.locator('#settings-modal').isVisible());
    assert.equal(await owner.isEnabled('#settings-save'),true);
    await owner.click('#settings-save');
    await owner.getByText('Saved.',{exact:false}).first().waitFor();
    assert.equal(await owner.isDisabled('#settings-save'),true);
    await owner.click('#settings-close');
    await owner.locator('#settings-modal').waitFor({state:'hidden'});
    const before=await owner.evaluate(()=>window.chimes);
    await write(staff,'Ready for ingest.');
    await owner.getByText('Ready for ingest.',{exact:true}).first().waitFor({state:'attached'});
    assert.equal(await owner.evaluate(()=>window.chimes),before);
    await owner.click('#ticket-props-toggle-btn');
    await owner.selectOption('#priority-select','Rush / Same-Day');
    await owner.waitForSelector('#ticket-props-menu.hidden',{state:'attached'});
    await owner.click('#ticket-props-toggle-btn');
    await owner.click('#job-history');
    await owner.locator('#earlier-activity').getByText('Priority changed from Standard to Rush / Same-Day').waitFor();
    await owner.click('#earlier-activity button');
    const form=new FormData();
    for(const [k,v] of Object.entries({matter_code:'101',sender_name:'Sender',sender_email:'sender@example.test',custodian_label:'Custodian A'})) form.append(k,v);
    form.append('file',new Blob(['sample']),'sample.txt');
    const upload=await fetch(dropBase+'/api/drops',{method:'POST',body:form});
    assert.ok(upload.ok,await upload.text());
    await owner.click('.wtab[data-wtab="requests"]'); await owner.click('#open-new-ticket');
    await owner.click('#drop-picker summary');
    await owner.click('#drop-results button');
    await owner.click('#new-ticket-form [type=submit]');
    await owner.waitForSelector('#ticket-modal',{state:'hidden'});
    const id=await owner.evaluate(async()=> (await api('/api/incoming-drops'))[0].linked_ticket_id);
    assert.ok(id);
    const claim=p=>p.evaluate(id=>api('/api/tickets/'+id,{method:'PATCH',body:'{"claim":true}'}).then(()=>200,e=>e.status),id);
    assert.deepEqual((await Promise.all([claim(owner),claim(staff)])).sort(),[200,409]);
    const tabs=owner.locator('.chrome-ticket-tab');
    await tabs.nth(1).waitFor();
    await tabs.first().click({button:'right'});
    if(process.env.DESK_PREVIEWS) await owner.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-job-tabs.png')});
    await owner.locator('#job-menu').getByText('Close tabs to the right').click();
    assert.equal(await tabs.count(),1);
    await tabs.first().click({button:'right'});
    await owner.locator('#job-menu').getByText('Close all tabs').click();
    assert.equal(await tabs.count(),0);
    await owner.waitForSelector('#queue-shell');
    for(const tab of ['sows','billing','clients']){
      await owner.evaluate(tab=>switchTab(tab),tab);
      const box=await owner.locator('#tab-'+tab+' .page-header').boundingBox();
      assert.ok(box.width<=816 && box.width>700);
      if(process.env.DESK_PREVIEWS) await owner.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-'+tab+'.png')});
    }
    assert.deepEqual(errors,[]);
    console.log('PASS Desk live notes, replies, mute, assignments, Drops, claim race and document widths');
  } finally {
    if(browser) await browser.close();
    for(const child of [server,transfer]) if(child.exitCode===null){const stopped=once(child,'exit'); child.kill(); await stopped;}
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})();
