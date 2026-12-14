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
  const password = randomUUID();
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'desk-test-'));
  const exe = path.resolve(process.env.CARGO_TARGET_DIR || 'target','debug','ticketing-gateway' + (process.platform === 'win32' ? '.exe' : ''));
  const server = spawn(exe, [], { windowsHide:true, env:{
    ...process.env, TICKETING_PORT:String(port), TRACER_BIND_ADDR:'127.0.0.1',
    TICKETING_DATA_DIR:root, WEB_ROOT:path.resolve('web/ticketing'), TRACER_DEMO_MODE:'0',
    TRACER_JWT_SECRET:randomUUID(), TRACER_INTERNAL_SERVICE_KEY:randomUUID(),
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
      await p.selectOption('#desk-workspace','it');
      return p;
    };
    const owner = await login('owner');
    for (const name of ['support','alex','riley']) {
      await owner.evaluate(staff=>api('/api/staff',{method:'POST',body:JSON.stringify(staff)}),
        {email:name+'@example.test',display_name:name,role:'Staff',password,desk_access:true,discovery_access:false,it_manage:name==='support'});
    }
    const tech = await login('support');
    const shot = async (page,name) => {
      if (process.env.DESK_PREVIEWS) await page.screenshot({path:path.join(process.env.DESK_PREVIEWS,name+'.png')});
    };
    await tech.click('#manage-it-templates');
    await tech.fill('#it-template-name','New employee setup');
    await tech.fill('#it-template-fields input[type=text]','Which department is the employee joining?');
    await tech.fill('#it-template-steps input','Prepare workstation');
    await tech.click('#add-it-step');
    await tech.locator('#it-template-steps input').last().fill('Confirm sign-in with employee');
    await shot(tech,'builder');
    await tech.click('#save-it-template');
    await tech.locator('#it-template-modal').waitFor({state:'hidden'});
    const employee = await login('alex',true);
    assert.ok(await employee.locator('#manage-it-templates').isHidden());
    await employee.click('#it-new-ticket');
    assert.equal(await employee.locator('#it-cat option').count(),6);
    await employee.selectOption('#it-cat',{label:'New employee setup'});
    await employee.fill('#it-title','Set up a laptop for Monday');
    await employee.fill('#it-location','North office, desk 14');
    await employee.fill('[data-it-answer]','Operations');
    await employee.fill('#it-desc','Please include a docking station.');
    await shot(employee,'request-mobile');
    await employee.click('#new-it-form [type=submit]');
    await employee.locator('#new-it-modal').waitFor({state:'hidden'});
    await tech.click('#refresh-it');
    await tech.click('[data-it-open]');
    assert.equal(await tech.inputValue('#it-reassign'), '');
    await tech.check('[data-it-step="0"]');
    await tech.waitForFunction(()=>state.itTickets[0].intake.steps[0].done);
    await tech.fill('#it-reassign','support@example.test');
    await tech.click('#it-reassign-form [type=submit]');
    await tech.waitForFunction(()=>state.itTickets[0].assignee_email==='support@example.test');
    await tech.keyboard.press('Escape');
    await tech.fill('[data-it-notes]','Dock reserved.');
    await tech.click('[data-it-save]');
    await tech.waitForFunction(()=>state.itTickets[0].resolution_notes==='Dock reserved.');
    await tech.click('#manage-it-templates');
    await tech.selectOption('#it-template-picker',{label:'New employee setup'});
    await tech.locator('#it-template-steps input').first().fill('New step for future tickets');
    await tech.click('#save-it-template');
    await tech.locator('#it-template-modal').waitFor({state:'hidden'});
    const peer = await login('riley');
    assert.equal(await peer.locator('[data-it-status], [data-it-save]').count(),0);
    await peer.click('[data-it-open]');
    const body = await peer.innerText('#it-detail-body');
    // People are shown by name, so the assignee appears as their name (or the address when they are not in the directory).
    const assigneeShown = await peer.evaluate(() => personName('support@example.test'));
    for (const value of ['Operations','Dock reserved.',assigneeShown,'North office','docking station']) assert.ok(body.includes(value),value);
    assert.ok(await peer.isChecked('[data-it-step="0"]'));
    assert.ok(await peer.isDisabled('[data-it-step="0"]'));
    assert.match(await peer.innerText('#it-workflow'),/Prepare workstation/);
    assert.deepEqual(errors,[]);
    console.log('PASS Desk live IT workflow, shared read-only details and template history');
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) { const stopped=once(server,'exit'); server.kill(); await stopped; }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
})();
