import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { __browserClientInternals as client } from "../../packages/browser-client-rewrite/browser-client.mjs";

const source = await readFile(new URL("background.js", import.meta.url), "utf8");
const params = { session_id: "lab", turn_id: "one", tabId: 7, x: 300, y: 200, modifiers: 4 };
const info = { type: "extension", metadata: { cursorInput: true } };
function setup(sample, acknowledge = () => {}) {
  const sent = [];
  const listeners = {};
  const tab = {id:7, groupId:3, windowId:10, active:true, url:"http://127.0.0.1/"};
  const page = {hidden:false, overlays:[]};
  const chrome = {
    runtime: {},
    storage: {local: { get: async () => ({}) }},
    tabs: {
      onUpdated: {addListener(fn) { listeners.update = fn; }},
      onActivated: {addListener(fn) { listeners.activate = fn; }},
      query: async () => [tab],
      async sendMessage(tab, message) {
        assert.equal(tab, 7);
        assert.ok(["OPEN_BROWSER_USE_PING","OPEN_BROWSER_USE_CURSOR"].includes(message.type));
        if (message.type === "OPEN_BROWSER_USE_CURSOR") {
          page.overlays.push({...message});
          if (page.fail) throw new Error("Overlay unavailable");
        }
        return {ok:true, hidden:page.hidden};
      },
      connect(tab, options) {
        assert.equal(tab,7);
        assert.equal(options.frameId,0);
        assert.equal(options.name,"OPEN_BROWSER_USE_CURSOR_FRAMES");
        let closed = false, initial, index = 0;
        return {
          onMessage: {addListener(fn) { listeners.sample = fn; }},
          onDisconnect: {addListener(fn) { listeners.disconnect = fn; }},
          disconnect() { closed = true; },
          async postMessage(message) {
            if (!initial) {
              assert.equal(message.type, "OPEN_BROWSER_USE_CURSOR");
              initial = message;
            } else {
              assert.equal(message.confirmed, index);
            }
            const data = await sample(index++, sent);
            if(!closed) listeners.sample({ok:true, moveSequence:initial.moveSequence,
              sampleIndex:index, ...data});
          }
        };
      }
    },
    debugger: {
      onDetach: {addListener(fn) { listeners.detach = fn; }},
      async attach() {},
      async sendCommand({tabId},method,event) {
        assert.equal(tabId,7);
        assert.equal(method,"Input.dispatchMouseEvent");
        sent.push({...event});
        await acknowledge(sent.length-1);
      }
    }
  };
  const Backend=vm.runInNewContext(source.slice(0,source.indexOf("chrome.runtime.onInstalled.addListener"))+"\nBrowserBackend",
    {chrome, setTimeout, clearTimeout});
  const backend = new Backend();
  backend.store.getSession=async ()=>({chromeGroupId:3});
  return {backend, sent, listeners, tab, page};
}

test("background tabs keep the original overlay, arrival wait and SDK result", async () => {
  for (const active of [false, true]) {
    const {backend, sent, tab, page} = setup();
    backend.activeTabsBySession.set("lab", 7);
    tab.active = active;
    page.hidden = active; // Also cover a selected tab with a hidden document.
    for (const syncInput of [undefined, true]) {
      const move = backend.moveMouse({...params, syncInput});
      await new Promise(resolve => setImmediate(resolve));
      const message = page.overlays.at(-1);
      assert.deepEqual(message, {type:"OPEN_BROWSER_USE_CURSOR",sessionId:"lab",turnId:"one",
        moveSequence:message.moveSequence,x:300,y:200,visible:true});
      assert.equal(backend.cursorArrivalWaitersByKey.size, 1);
      assert.equal(backend.notifyCursorArrived(message), true);
      const result = await move;
      if (syncInput) assert.deepEqual({...result}, {inputDispatched:false,displayOnly:"background"});
      else assert.equal(result, undefined);
    }
    await backend.moveMouse({...params, waitForArrival:false});
    assert.equal(page.overlays.length, 3);
    assert.equal(backend.cursorArrivalWaitersByKey.size, 0);
    assert.equal(backend.attachedTabs.size, 0);
    assert.deepEqual(sent, []);
  }
});
test("only known background overlays are best effort for the paired client", async () => {
  const {backend, tab, page} = setup();
  const paired = {...params, syncInput:true};
  tab.active = undefined;
  await assert.rejects(backend.moveMouse(paired), /tab state/);
  tab.active = true;
  page.hidden = undefined;
  await assert.rejects(backend.moveMouse(paired), /visibility/);
  tab.active = false;
  page.fail = true;
  await assert.rejects(backend.moveMouse(params), /unavailable/);
  assert.equal((await backend.moveMouse(paired)).displayOnly, "background");
  assert.equal(backend.cursorArrivalWaitersByKey.size, 0);
});

test("each response supplies exactly one ordered button-free move including the endpoint",async()=>{
  const {backend,sent}=setup((index,existing)=>{
    if(index===0) return {arrived:false,x:110.4,y:170.5};
    assert.equal(existing.length,1);
    return {arrived:true,x:300,y:200};
  });
  const result=await backend.moveMouse(params);
  assert.equal(result.frames,2);
  assert.equal(result.inputDispatched,true);
  assert.deepEqual(sent.map(e=>[e.type,e.x,e.y,e.buttons,e.modifiers]),[
    ["mouseMoved",110.4,170.5,0,4],["mouseMoved",300,200,0,4]]);
  assert.equal(backend.inputMoves.size,0);
});
test("the next pose is submitted on confirmation and the endpoint must also be confirmed",async()=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  const started=[Promise.withResolvers(),Promise.withResolvers()];
  const {backend,sent}=setup(i=>({x:i?300:100,y:200,arrived:i===1,sampleIndex:i?10:1}),
    i=>{started[i].resolve();return gates[i].promise});
  let finished=false;
  const move=backend.moveMouse(params).then(r=>{finished=true;return r});
  await started[0].promise;
  assert.equal(sent.length,1);
  gates[0].resolve();
  await started[1].promise;
  assert.equal(finished,false);
  gates[1].resolve();
  const result=await move;
  assert.deepEqual([result.frames,result.samples,result.skipped],[2,10,8]);
});
test("the original animation clock keeps ticking through input delays and retains its endpoint",async()=>{
  const src=await readFile(new URL("content-cursor.js",import.meta.url),"utf8");
  const callbacks=new Map(), samples=[];
  let time=0, next=0;
  const window={
    requestAnimationFrame(fn) {callbacks.set(++next,fn);return next;},
    cancelAnimationFrame(id){callbacks.delete(id);},
    setTimeout(){return 0},clearTimeout(){},
  };
  const element=()=>({style:{},dataset:{},appendChild(node){this.child=node},replaceChildren(){},remove(){}});
  const root=element();
  const create=vm.runInNewContext(src.slice(src.indexOf("const BASE_ROTATION"))+"\ncreateCursorRenderer",
    {window,document:{createElement:element},performance:{now:()=>time}});
  const renderer=create(root,{assetUrl:""});
  const state={isVisible:true,turnKey:"t",viewportSize:{width:800,height:600}};
  renderer.setState({...state,cursor:{moveSequence:1,x:30,y:50}});
  const publish=frame=>samples.push(frame);
  renderer.setState({...state,cursor:{moveSequence:2,x:300,y:200},sample:publish});
  function tick(){
    time+=1000/60;
    for(const fn of [...callbacks.values()]) fn(time);
  }
  tick();
  const pose=root.child.style.transform;
  for(let n=0;n<90;n++) tick();
  assert.equal(samples.length,1);
  assert.equal(samples[0].arrived,false);
  assert.equal(root.child.style.transform,pose);
  renderer.confirmFrame(publish,999);
  assert.equal(samples.length,1);
  renderer.confirmFrame(publish,samples[0].sampleIndex);
  assert.equal(samples.length,2);
  assert.ok(samples[1].sampleIndex>5);
  assert.deepEqual([samples[1].x,samples[1].y,samples[1].arrived],[300,200,true]);
  assert.notEqual(root.child.style.transform,pose);
  renderer.destroy();
});
test("an input error or a closed channel prevents any later move",async()=>{
  for (const stop of ["error","disconnect"]){
    const gate=Promise.withResolvers(), started=Promise.withResolvers();
    const {backend,listeners,sent}=setup(i=>({x:i?300:100,y:200,arrived:i===1}),
      ()=>{started.resolve();return gate.promise});
    const move=backend.moveMouse(params);
    await started.promise;
    if(stop==="error") gate.reject(new Error("dispatch failed"));
    else listeners.disconnect();
    await assert.rejects(move,/dispatch failed|channel disconnected/);
    gate.resolve();
    assert.equal(backend.inputMoves.size,0);
    assert.equal(sent.length,1);
  }
});
test("snap sends one frame, a drag overlay sends no button-free move", async()=>{
  const {backend,sent}=setup(()=>({x:300,y:200,arrived:true}));
  await backend.moveMouse({...params,waitForArrival:false});
  assert.equal(sent.length,0);
  assert.equal(backend.attachedTabs.size,0);
  assert.equal((await backend.moveMouse(params)).frames,1);
  assert.equal(sent.length,1);
});
test("reject bad scope, stale replies, bad data and wrong endpoint",async()=>{
  for(const data of [{moveSequence:999},{sampleIndex:0},{x:NaN},{x:299},{ok:false},{arrived:null}]){
    const {backend,sent}=setup(()=>({x:300,y:200,arrived:true,...data}));
    await assert.rejects(backend.moveMouse({...params,tabId:8}),/not part/);
    await assert.rejects(backend.moveMouse(params));
    assert.equal(sent.length,0);
    assert.equal(backend.inputMoves.size,0);
  }
});
for(const stop of ["navigation","detach","activation"]){
  test(stop+" invalidates an outstanding sample before it can be sent", async()=>{
    const pending=Promise.withResolvers(), started=Promise.withResolvers();
    const {backend,sent,listeners}=setup(()=>{started.resolve();return pending.promise});
    const move=backend.moveMouse(params);
    await started.promise;
    await assert.rejects(backend.moveMouse(params),/in progress/);
    if(stop==="navigation") listeners.update(7,{status:"loading"});
    else if(stop==="activation") listeners.activate({windowId:10,tabId:8});
    else listeners.detach({tabId:7});
    pending.resolve({arrived:true,x:300,y:200});
    await assert.rejects(move,/interrupted/);
    assert.equal(sent.length,0);
  });
}
test("switching a different window leaves the original move running", async () => {
  const {backend,listeners} = setup(() => {
    listeners.activate({windowId:11,tabId:8});
    return {x:300,y:200,arrived:true};
  });
  assert.equal((await backend.moveMouse(params)).inputDispatched, true);
});
function controller(moveMouse, metadata=info){
  const events=[];
  const cdp={ensureAttachedTab:async()=>{},call:async (_id,_name,event)=>events.push(event),waitForPageLoadEvent:async()=>{}};
  return {events,driver:new client.CuaController(cdp,new client.UiBridge({moveMouse},metadata))};
}
test("synchronized hover avoids a second endpoint; legacy backends get the ordinary move",async()=>{
  for (const modern of [true,false]){
    const {driver,events}=controller(async()=>modern?{inputDispatched:true}:{},modern?info:{});
    await driver.dispatchMouseMove(7,{x:1,y:2},0);
    assert.equal(events.length,modern?0:1);
  }
});
test("background clicks and explicit moves match legacy CDP events", async () => {
  const legacy=controller(async()=>undefined,{});
  const background=controller(async()=>({inputDispatched:false,displayOnly:"background"}));
  const point={x:23,y:24};
  for (const {driver,events} of [legacy,background]) {
    driver.cdp.ensureAttachedTab=async()=>assert.fail("unexpected attach before overlay");
    await driver.clickPoint({tabId:7,point,clickCount:2,modifiers:8});
    await driver.dispatchMouseMove(7,point,4);
    assert.deepEqual(events.map(e=>e.type),["mousePressed","mouseReleased","mousePressed","mouseReleased","mouseMoved"]);
  }
  assert.deepEqual(background.events,legacy.events);
});
test("a failed sync prevents clicks, a confirmed sync preserves double clicks",async()=>{
  const command={tabId:7,point:{x:23,y:24},clickCount:2,modifiers:8};
  for (const result of [undefined,{}, {inputDispatched:false}, {displayOnly:"background"}, {inputDispatched:1}]) {
    const failed=controller(async()=>result);
    await assert.rejects(failed.driver.clickPoint(command),/not confirmed/);
    assert.equal(failed.events.length,0);
  }
  const gate=Promise.withResolvers();
  const {events,driver}=controller(async p=>{assert.equal(p.modifiers,8);return gate.promise});
  const click=driver.clickPoint(command);
  assert.equal(events.length,0);
  gate.resolve({inputDispatched:true});
  await click;
  assert.deepEqual(events.map(e=>e.type),["mousePressed","mouseReleased","mousePressed","mouseReleased"]);
});
test("pressed drag steps preserve button mask and modifiers",async()=>{
  const {events,driver}=controller(async()=>({inputDispatched:true}));
  await driver.dragPath({tabId:7,modifiers:2,path:[{x:10,y:15},{x:20,y:25},{x:33,y:77}]});
  assert.deepEqual(events.map(e=>[e.type,e.buttons,e.modifiers]),
    [["mousePressed",1,2],["mouseMoved",1,2],["mouseMoved",1,2],["mouseReleased",0,2]]);
});
