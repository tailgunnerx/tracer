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

    const staff=await login('alex');
    const open=async p=>{
      assert.equal(await p.locator('.wtab[data-wtab]').last().getAttribute('data-wtab'),'files');
      await p.click('[data-wtab="files"]');
    };
    const node=name=>staff.locator('.df-node').filter({hasText:name});
    const create=async (name,root=false)=>{
      await staff.click('#df-root');
      if(root) assert.equal(await staff.inputValue('#df-target'),'0');
      await staff.fill('#df-label',name);
      await staff.click('#df-ok');
      await node(name).waitFor();
    };
    await open(staff);
    await create('Training manuals',true);
    await create('Getting started');
    await node('Training manuals').click();
    await create('Guides');
    await node('Getting started').click();
    await staff.setInputFiles('#df-input',[
      {name:'Training.docx',mimeType:'application/octet-stream',buffer:Buffer.from('UEsDBBQAAAAIALJZjV0rePbxggAAAK8AAAARAAAAd29yZC9kb2N1bWVudC54bWxFzjEOwyAMBdCroBwgjjp0QGmu0ZmCS5AwRsYR6e0r0qHL+8vX11+7DewPwqLmpFya7Y9pV60WoPkdybWZK5aT8puFnLaZJUJnCVXYY2upRMpwW5Y7kEtl2tZuXxw+I+tABro9MXsmNMpGdzQqLpVUoolHCrjCqAzlsl7+ZuB/cfsCUEsBAhQAFAAAAAgAslmNXSt49vGCAAAArwAAABEAAAAAAAAAAAAAAIABAAAAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAABAAEAPwAAALEAAAAAAA==','base64')},
      {name:'Sample.xml',mimeType:'text/xml',buffer:Buffer.from('<guide>Files</guide>')}
    ]);
    await node('Training.docx').click();
    await staff.locator('#df-view article').getByText('Welcome to the training guide').waitFor();
    assert.ok(await staff.isHidden('#df-delete'));
    const action=(p,name)=>p.getByRole('menuitem',{name,exact:true});
    await node('Sample.xml').click({button:'right'});
    assert.equal(await action(staff,'Delete…').count(),0);
    const popupPromise=staff.waitForEvent('popup');
    await action(staff,'Pop out').click();
    const popup=await popupPromise;
    await popup.locator('pre').waitFor();
    assert.equal(await popup.innerText('pre'),'<guide>Files</guide>');
    assert.match(await staff.innerText('#df-name'),/Training.docx/);
    await node('Sample.xml').press('Shift+F10');
    const download=staff.waitForEvent('download');
    await action(staff,'Download').click();
    assert.equal((await download).suggestedFilename(),'Sample.xml');
    await node('Sample.xml').click();
    assert.equal(await popup.innerText('pre'),'<guide>Files</guide>');
    await popup.close();
    assert.equal(await staff.innerText('#df-view pre'),'<guide>Files</guide>');
    await node('Getting started').dragTo(node('Guides'));
    await staff.getByText('Moved Getting started.').waitFor();
    await node('Training.docx').click();
    assert.match(await staff.innerText('#df-path'),/Guides.*Getting started/);
    const request=(data)=>staff.evaluate(async data=>{
      try{await api('/api/files',{method:'POST',body:JSON.stringify(data)});return 200;}catch(err){return err.status;}
    },data);
    assert.equal(await request({space:'s:1',action:'delete',id:4}),403);
    assert.equal(await request({space:'s:1',action:'move',id:3,parent:2}),400);
    const synced=await fetch(base+'/internal/matters',{method:'POST',headers:{'Content-Type':'application/json','x-internal-service-key':service},
      body:JSON.stringify({matter_code:'101',name:'Sample matter',client:'Sample client',operator_email:'alex@example.test'})});
    assert.ok(synced.ok);

    await staff.reload();
    await open(staff);
    await node('Sample matter').click();
    await create('Contracts');
    await staff.setInputFiles('#df-input',{name:'Scope of work.xml',mimeType:'text/xml',buffer:Buffer.from('<project>\n  <client>Sample client</client>\n  <matter>101</matter>\n  <service>Document processing</service>\n</project>')});
    await node('Scope of work.xml').click();
    await staff.locator('#df-view pre').waitFor();
    if(process.env.DESK_PREVIEWS) await staff.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-files.png')});
    await node('Contracts').click();
    const pdf=await staff.pdf();
    await staff.setInputFiles('#df-input',[
      {name:'Guide.pdf',mimeType:'application/pdf',buffer:pdf},
      {name:'Diagram.png',mimeType:'image/png',buffer:await staff.screenshot()}
    ]);
    await node('Diagram.png').click();
    await staff.waitForFunction(()=>document.querySelector('#df-view img')?.naturalWidth>0);
    await node('Guide.pdf').click();
    await staff.locator('#df-view iframe').waitFor();
    assert.equal(await staff.evaluate(async()=>(await (await fetch(document.querySelector('#df-view iframe').src)).blob()).type),'application/pdf');
    await open(owner);
    // Searching narrows both boxes; a box with nothing that matches goes away instead of listing everything.
    const groups=()=>owner.locator('.df-group h3').allTextContents();
    assert.deepEqual(await groups(),['Shared folders','Matters']);
    await owner.fill('#df-search','Sample');
    assert.deepEqual(await groups(),['Matters'],'no shared folder matches, so the Shared folders box is gone');
    assert.equal(await owner.locator('.df-node').filter({hasText:'Training manuals'}).count(),0);
    await owner.fill('#df-search','Training');
    assert.deepEqual(await groups(),['Shared folders'],'no matter matches, so the Matters box is gone');
    await owner.fill('#df-search','zzz');
    assert.deepEqual(await groups(),[]);
    await owner.locator('.df-none').waitFor();
    await owner.fill('#df-search','');
    assert.deepEqual(await groups(),['Shared folders','Matters']);
    const folder=owner.locator('.df-node').filter({hasText:'Sample matter'});
    await folder.click();
    await owner.locator('.df-entry').filter({hasText:'Contracts'}).click({button:'right'});
    await action(owner,'Open').click();
    const entry=owner.locator('.df-entry').filter({hasText:'Diagram.png'});
    await entry.click({button:'right'});
    await action(owner,'Delete…').waitFor();
    if(process.env.DESK_PREVIEWS) await owner.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-menu.png')});
    await owner.keyboard.press('Escape');
    assert.ok(await owner.isHidden('#df-menu'));
    await entry.click({button:'right'});
    owner.once('dialog',d=>d.accept());
    await action(owner,'Delete…').click();
    await entry.waitFor({state:'detached'});
    await owner.click('[data-rail="directory"]');
    await owner.click('[data-admin-tab="files"]');
    await owner.fill('#df-loc-search','Training');
    await owner.click('#df-loc-list [data-space="s:1"]');
    await owner.fill('#df-add','alex');
    await owner.click('#df-add-results [data-add-kind="user"]');
    await owner.getByText('Rule added').waitFor();
    await owner.selectOption('.ac-rule .ac-preset','none');
    await owner.getByText('Saved.').waitFor();
    // A group can carry a rule too, and the check tab explains who gets what and why.
    await owner.click('[data-ac-tab="groups"]');
    await owner.fill('#df-group-new-name','Review team');
    await owner.click('#df-group-new');
    await owner.getByText('Group created').waitFor();
    await owner.fill('#df-member-add','lee');
    await owner.click('#df-member-results [data-member]');
    await owner.getByText('Person added.').waitFor();
    await owner.click('[data-ac-tab="locations"]');
    await owner.click('#df-loc-list [data-space="s:1"]');
    await owner.fill('#df-add','Review');
    await owner.click('#df-add-results [data-add-kind="group"]');
    await owner.getByText('Rule added').waitFor();
    await owner.click('[data-ac-tab="check"]');
    await owner.fill('#df-check-person','alex');
    await owner.click('#df-check-results [data-check]');
    await owner.locator('#df-check-main tr').filter({hasText:'Training manuals'}).getByText('Their own rule on Training manuals').waitFor();
    await owner.fill('#df-check-person','lee');
    await owner.click('#df-check-results [data-check]');
    await owner.locator('#df-check-main tr').filter({hasText:'Training manuals'}).getByText('Group Review team on Training manuals').waitFor();
    await owner.click('[data-ac-tab="log"]');
    await owner.getByText('Created the group Review team').waitFor();
    if(process.env.DESK_PREVIEWS) await owner.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-files-access.png')});
    const mobile=await login('lee',true);
    await open(mobile);
    await mobile.locator('.df-node').filter({hasText:'Sample matter'}).click();
    await mobile.locator('.df-node').filter({hasText:'Contracts'}).click();
    await mobile.locator('.df-node').filter({hasText:'Scope of work.xml'}).click();
    await mobile.locator('#df-view pre').waitFor();
    await mobile.getByRole('button',{name:'Actions for Scope of work.xml'}).tap();
    await action(mobile,'Pop out').waitFor();
    const bounds=await mobile.locator('#df-menu').boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390 && bounds.y+bounds.height<=844);
    await mobile.keyboard.press('Escape');
    assert.ok(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(process.env.DESK_PREVIEWS) await mobile.screenshot({path:path.join(process.env.DESK_PREVIEWS,'desk-files-mobile.png')});
    assert.equal(await staff.evaluate(async()=> (await fetch('/api/files/4',{headers:{Authorization:'Bearer '+state.token}})).status),403);
    await open(staff);
    await node('Sample matter').waitFor();
    assert.equal(await node('Training manuals').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS shared files before matter creation, nested moves, previews and access changes');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) { const stopped=once(server,'exit'); server.kill(); await stopped; }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})();
