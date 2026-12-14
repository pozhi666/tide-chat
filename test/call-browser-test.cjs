'use strict';
// Local Chromium: simulated audio devices, real WebRTC signaling and WebSocket traffic.
// The sandbox may not provide an ICE candidate, so assert SDP/track attachment, not audio packet delivery.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
const { Client } = require('./helpers');

async function main() {
  const chrome = process.env.CHROME_PATH || '/tmp/chromium';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'tide-call-browser-'));
  const port = process.env.CALL_BROWSER_PORT || '4327', base = 'http://127.0.0.1:'+port;
  const server = spawn(process.execPath,['server/index.js'],{cwd:path.join(__dirname,'..'),
    env:{...process.env,HOST:'127.0.0.1',PORT:port,DATA_DIR:tmp,DB_PATH:path.join(tmp,'app.db'),
      UPLOAD_DIR:path.join(tmp,'files'),BACKUP_ENABLED:'0',RATE_API_LIMIT:'10000',STUN_URLS:'stun:127.0.0.1:9'},
    stdio:['ignore','ignore','inherit']});
  let browser;
  try {
    for(let i=0;i<80;i++){if(await fetch(base+'/api/health').then(r=>r.ok).catch(()=>false))break;await sleep(100);}
    const a=new Client(base), b=new Client(base);
    await a.register('callbrowser_a','fixture-call-password','来电甲');
    await b.register('callbrowser_b','fixture-call-password','来电乙');
    const lobby=(await a.get('/api/me')).body.rooms.find(r=>r.slug==='lobby').id;
    const { launch } = await import('puppeteer-core');
    browser=await launch({executablePath:chrome,headless:true,args:['--no-sandbox','--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns','--allow-loopback-in-peer-connection']});
    const errors=[];
    const userPage=async user=>{
      const context=await browser.createBrowserContext(), page=await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror',e=>errors.push(e.message));
      await page.evaluateOnNewDocument(token=>{
        localStorage.setItem('tide.token',token);
        const OriginalPc=window.RTCPeerConnection;
        window.__testPeers=[];
        window.RTCPeerConnection=class extends OriginalPc {
          constructor(...args) { super(...args); window.__testPeers.push(this); }
        };
        const Original=window.WebSocket;
        window.WebSocket=class extends Original {
          constructor(...args) { super(...args); window.__localTestSocket=this; }
        };
      },user.token);
      await page.goto(base+'/#/room/'+lobby);
      await page.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='大厅' &&
        !document.querySelector('#messages').hasAttribute('aria-busy') && window.__localTestSocket?.readyState===1);
      return {page,context};
    };
    const {page:caller}=await userPage(a), {page:callee}=await userPage(b);
    const waitHit=async(page,sel)=>page.waitForFunction(selector=>{
      const n=document.querySelector(selector), r=n?.getBoundingClientRect();
      return !!r && n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    },{},sel);
    const dialFromLobby=async()=>{
      await caller.bringToFront();
      await waitHit(caller,'#room-name');
      await caller.click('#room-name');
      await waitHit(caller,'[data-close-members]');
      const member=await caller.evaluateHandle(()=>[...document.querySelectorAll('#member-list .member')]
        .find(n=>n.textContent.includes('来电乙')));
      await member.asElement().click();
      const dial=await caller.evaluateHandle(()=>[...document.querySelectorAll('.member-profile .modal-foot button')]
        .find(n=>n.textContent==='语音通话'));
      await dial.asElement().click();
      await caller.waitForFunction(()=>!document.querySelector('#call-overlay')?.hidden &&
        document.querySelector('#call-state')?.textContent.includes('等待对方接听'));
    };
    const incoming='#call-incoming:not([hidden]) .call-btn';
    const hiddenCall=async page=>page.waitForFunction(()=>document.querySelector('#call-overlay')?.hidden);
    await dialFromLobby();
    await callee.waitForSelector(incoming,{visible:true});
    await callee.click(incoming+'.danger');
    await Promise.all([hiddenCall(caller),hiddenCall(callee)]);
    const dm=(await a.get('/api/dm')).body.dms.find(r=>r.peer.id===b.user.id);
    assert.ok(dm);
    assert.ok((await a.get('/api/rooms/'+dm.id+'/calls')).body.calls.some(log=>log.endReason==='rejected'));
    assert.equal((await a.get('/api/rooms/'+lobby+'/calls')).body.calls.length,0);
    console.log('✓ 群资料发起的是双方私聊；拒接两边收起，记录不进群');

    const {page:mirror,context:mirrorContext}=await userPage(b);
    await dialFromLobby();
    await Promise.all([callee.waitForSelector(incoming,{visible:true}),mirror.waitForSelector(incoming,{visible:true})]);
    await callee.bringToFront();
    await callee.click(incoming+':not(.danger)');
    await hiddenCall(mirror);
    await mirrorContext.close();
    try {
      await Promise.all([caller,callee].map(p=>p.waitForFunction(()=>window.__testPeers.some(pc=>pc.signalingState==='stable' && pc.remoteDescription) &&
        [...document.querySelectorAll('#call-remotes audio')].some(n=>n.srcObject?.getAudioTracks().length && !n.paused))));
    } catch (error) {
      console.error(JSON.stringify(await Promise.all([caller,callee].map(p=>p.evaluate(()=>({
        view:document.querySelector('#call-state')?.textContent, hidden:document.querySelector('#call-overlay')?.hidden,
        notice:document.querySelector('#toast-root')?.textContent,
        media:[...document.querySelectorAll('#call-remotes audio')].map(a=>({paused:a.paused,tracks:a.srcObject?.getAudioTracks().length})),
        peers:window.__testPeers.map(pc=>({connection:pc.connectionState,ice:pc.iceConnectionState,signal:pc.signalingState,
          localCandidates:pc.localDescription?.sdp.match(/a=candidate:/g)?.length||0,
          remoteCandidates:pc.remoteDescription?.sdp.match(/a=candidate:/g)?.length||0})),
      })))),null,2));
      throw error;
    }
    await caller.$eval('#call-remotes audio',n=>{window.__firstRemoteAudio=n;});
    await sleep(2300);
    assert.ok(await caller.$eval('#call-remotes audio',n=>n===window.__firstRemoteAudio && !n.paused));
    console.log('✓ 双方接听后挂载远端音轨；刷新通话统计不重建播放器');
    assert.equal(await caller.$eval('#call-overlay',n=>n.hidden),false);
    await caller.click('#call-hangup');
    await Promise.all([hiddenCall(caller),hiddenCall(callee)]);
    assert.ok((await a.get('/api/rooms/'+dm.id+'/calls')).body.calls.some(log=>log.endReason==='ended'));
    console.log('✓ 任一端挂断后双方结束，通话记录同步');

    await dialFromLobby();
    await callee.waitForSelector(incoming,{visible:true});
    await callee.bringToFront();
    await callee.click(incoming+':not(.danger)');
    await caller.waitForFunction(()=>window.__testPeers.some(pc=>pc.signalingState==='stable' && pc.remoteDescription));
    await caller.evaluate(()=>window.__localTestSocket.close(4000,'local test drop'));
    await Promise.all([hiddenCall(caller),hiddenCall(callee)]);
    await caller.waitForFunction(()=>window.__localTestSocket?.readyState===1 &&
      !document.querySelector('#connection-bar')?.textContent.includes('正在补齐'));
    console.log('✓ 断开正在通话的连接后，双方收起通话；重新上线不复活旧来电');

    // Close every receiving socket before dialing; a newly signed-in tab must
    // be able to answer the original offer, not require a second dial.
    await callee.browserContext().close();
    await dialFromLobby();
    await caller.waitForFunction(()=>window.__testPeers.some(pc=>pc.signalingState==='have-local-offer'));
    const {page:late,context:lateContext}=await userPage(b);
    await late.waitForSelector(incoming,{visible:true});
    await late.bringToFront();
    await late.click(incoming+':not(.danger)');
    await caller.waitForFunction(()=>window.__testPeers.some(pc=>pc.signalingState==='stable' && pc.remoteDescription));
    const {page:joinedAfterAnswer,context:joinedAfterAnswerContext}=await userPage(b);
    await sleep(400);
    assert.ok(await joinedAfterAnswer.$eval('#call-overlay',n=>n.hidden));
    await joinedAfterAnswerContext.close();
    await caller.bringToFront();
    await caller.click('#call-hangup');
    await Promise.all([hiddenCall(caller),hiddenCall(late)]);
    await lateContext.close();
    console.log('✓ 对方离线时拨号，响铃期间新登录能接听；再次登录不会重复响铃');

    await dialFromLobby();
    await caller.bringToFront();
    await caller.click('#call-hangup');
    await hiddenCall(caller);
    const {page:afterCancel,context:afterCancelContext}=await userPage(b);
    await sleep(400);
    assert.ok(await afterCancel.$eval('#call-overlay',n=>n.hidden));
    await afterCancelContext.close();
    console.log('✓ 拨号方在对方离线时取消，再上线不会收到幽灵来电');

    await dialFromLobby();
    await caller.waitForFunction(()=>document.querySelector('#call-overlay')?.hidden,{timeout:42000});
    const {page:afterTimeout,context:afterTimeoutContext}=await userPage(b);
    assert.ok((await b.get('/api/rooms/'+dm.id+'/calls')).body.calls.some(log=>log.endReason==='missed'));
    const missedHistory = await b.get('/api/rooms/'+dm.id+'/messages');
    assert.ok(missedHistory.body.messages.some(m=>m.kind==='system' && m.body==='未接来电'),
      'newly signed-in account can fetch the missed call message');
    await afterTimeout.bringToFront();
    await waitHit(afterTimeout,`[data-room-id="${dm.id}"] .room-open`);
    await afterTimeout.click(`[data-room-id="${dm.id}"] .room-open`);
    try {
      await afterTimeout.waitForFunction(()=>document.querySelector('#messages')?.textContent.includes('未接来电'));
    } catch (err) {
      console.error(await afterTimeout.evaluate(()=>({
        hash:location.hash, room:document.querySelector('#room-name')?.textContent,
        messages:document.querySelector('#messages')?.textContent,
      })));
      throw err;
    }
    assert.ok(await afterTimeout.$eval('#call-overlay',n=>n.hidden));
    await afterTimeoutContext.close();
    console.log('✓ 对方超过响铃时间上线，私聊有未接记录，不再弹出接听');

    await caller.bringToFront();
    await caller.click('#btn-call-audio');
    await caller.waitForFunction(()=>!document.querySelector('#call-overlay')?.hidden);
    const {page:groupLate}=await userPage(b);
    await groupLate.waitForSelector('#call-banner:not([hidden]) #call-banner-join',{visible:true});
    assert.match(await groupLate.$eval('#call-banner-text',n=>n.textContent),/1 人/);
    await groupLate.bringToFront();
    await groupLate.click('#call-banner-join');
    await groupLate.waitForFunction(()=>!document.querySelector('#call-overlay')?.hidden &&
      window.__testPeers.some(pc=>pc.remoteDescription));
    await groupLate.click('#call-hangup');
    // The existing two-person group call UI may automatically end when
    // the final remote peer leaves. Let the host end explicitly if still in it.
    await hiddenCall(groupLate);
    await caller.bringToFront();
    await caller.evaluate(()=> {
      if (!document.querySelector('#call-overlay').hidden) document.querySelector('#call-hangup').click();
    });
    await Promise.all([hiddenCall(caller),groupLate.waitForFunction(()=>document.querySelector('#call-banner')?.hidden)]);
    console.log('✓ 群通话开始后才上线，能看到入口并加入；最后一人离开后入口消失');

    await caller.goto(base+'/#/room/'+dm.id);
    await caller.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='来电乙' &&
      !document.querySelector('#messages')?.hasAttribute('aria-busy'));
    assert.equal((await b.patch('/api/me',{displayName:'实时昵称',statusText:'刚刚更新状态'})).status,200);
    await caller.waitForFunction(()=>document.querySelector('#room-name')?.textContent==='实时昵称' &&
      document.querySelector('#room-topic')?.textContent.includes('刚刚更新状态'));
    assert.deepEqual(errors,[]);
    console.log('✓ 更改昵称和状态后，对方打开的私聊无需刷新');
  } finally {
    await browser?.close();
    if (server.exitCode === null) { const closed=once(server,'exit'); server.kill(); await closed; }
    fs.rmSync(tmp,{force:true,recursive:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
