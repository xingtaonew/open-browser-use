// Isolated MV3 integration test. No external debugger, native host or existing profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chrome = process.env.CHROME_FOR_TESTING;
const syncInput = !process.argv.includes("--overlay-only");
const args = process.argv.slice(2).filter(x => x !== "--overlay-only");
if (!chrome) throw new Error("Set CHROME_FOR_TESTING to the Chrome for Testing executable");
const root = await mkdtemp(join(tmpdir(), "obu-cursor-test-"));
const staging = join(root, "extension");
const original = new URL("../apps/chrome-extension/", import.meta.url);
const targetRatios = [[.092,.68],[.25,.218],[.423,.735],[.523,.375],[.755,.185],[.91,.63],[.686,.794]];
const page = args[0] ? await readFile(args[0],"utf8") :
  '<!doctype html><style>body{margin:0}#board{position:absolute;left:24px;top:111px;width:975px;height:398px}</style><div id="board"></div>';
// Read the actual CSS transform in the page at event delivery, independently of CDP.
function observe(targets) {
  const b = document.getElementById("board").getBoundingClientRect();
  const points = targets.map(([x,y])=>[Math.round(b.left+x*b.width),Math.round(b.top+y*b.height)]);
  const rows = [];
  const post = (path,data) => fetch(path,{method:"POST",body:JSON.stringify(data)});
  let clicks = 0;
  for (const type of ["mousemove","pointermove","click"]) {
    window.addEventListener(type, e => {
      if (!e.isTrusted || (!clicks && type !== "click")) return;
      const icon = document.getElementById("open-browser-use-cursor");
      const matrix = new DOMMatrixReadOnly(icon?.style.transform || undefined);
      const visual = [matrix.m41+12,matrix.m42+12];
      rows.push({type, x:e.clientX, y:e.clientY, t:e.timeStamp, visual, buttons:e.buttons});
      if (type === "click" && ++clicks === points.length) post("/observed",rows);
    }, true);
  }
  post("/targets",points);
}
// This test runs inside a disposable extension worker. The ordinary extension
// backend and content script are unmodified. Only native transport is stubbed.
function runFixture(backend, origin, syncInput) {
  const post=(path,body)=>fetch(origin+path,{method:"POST",body:JSON.stringify(body)});
  chrome.runtime.onInstalled.addListener(async () => {
    try {
      const url = origin + "/stops";
      const tab = await chrome.tabs.create({url,active:true});
      const params = {tabId:tab.id,session_id:"test",turn_id:"local"};
      const points = await (await fetch(origin+"/targets")).json();
      for (;;) {
        const ready = await chrome.tabs.get(tab.id);
        if (ready.url !== url) throw new Error("Fixture navigated");
        if (ready.status === "complete") break;
        await new Promise(resolve => setTimeout(resolve,20));
      }
      await backend.claimUserTab(params);
      if (!syncInput) await backend.attach(params);
      const results = [];
      for (const [x,y] of points) {
        const start = performance.now();
        const result = await backend.moveMouse({...params,x,y,waitForArrival:true,syncInput});
        results.push({...result, ms:performance.now()-start});
        for (const type of ["mousePressed","mouseReleased"]) {
          await backend.executeCdp({...params,target:{tabId:tab.id},method:"Input.dispatchMouseEvent",
            commandParams:{type,x,y,button:"left",clickCount:1,buttons:type==="mousePressed"?1:0}});
        }
      }
      await post("/done",{results, syncInput, browser:navigator.userAgent});
    } catch(e) {
      await post("/error",{error:String(e),stack:e.stack});
    }
  });
}
const fixture=page+'<script>('+observe.toString()+')('+JSON.stringify(targetRatios)+')</script>';
const report={};
const finished=Promise.withResolvers();
const pointsReady=Promise.withResolvers();
const requireBoard=Boolean(args[0]);
const server=createServer(async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  if (req.method==="GET" && req.url==="/stops") {
    res.setHeader("Content-Type","text/html; charset=utf-8");return res.end(fixture);
  }
  if (req.method==="GET" && req.url==="/targets") {
    await pointsReady.promise;
    return res.end(JSON.stringify(report.targets));
  }
  if(req.method!=="POST" || !["/done","/error","/observed","/events","/targets"].includes(req.url)) {
    res.writeHead(404);return res.end();
  }
  const chunks=[];
  for await(const chunk of req) chunks.push(chunk);
  const data=JSON.parse(Buffer.concat(chunks));
  report[req.url.slice(1)]=data;
  if(req.url==="/targets") pointsReady.resolve();
  if(req.url==="/error") finished.reject(new Error(JSON.stringify(data)));
  if(req.url==="/events"){
    const counts={mousemove:data.events.filter(e=>e.type==="mousemove").length};
    const segments=[];
    let n=0,prev=null;
    for(const e of data.events){
      if(e.type==="mousemove") n++;
      if(e.hit){if(prev)segments.push({n});n=0;prev=e;}
    }
    res.end(JSON.stringify({id:data.id,events:data.events.length,counts,analysis:{mousemove:{segments,
      middle:data.events.filter(e=>e.type==="mousemove"&&!report.targets.some(([x,y])=>x===e.clientX&&y===e.clientY)).length}}}));
  }else res.end("ok");
  if(report.done && report.observed && (!requireBoard || report.events)) finished.resolve();
});
let child,timer;
try {
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  await cp(original,staging,{recursive:true});
  const worker=join(staging,"background.js");
  const source=await readFile(worker,"utf8");
  const stub=source.replace("new NativeTransport(NATIVE_HOST_NAME)", "{setMessageCallback(){}, sendMessage(){}}");
  assert.notEqual(stub,source);
  await writeFile(worker,stub+"\n("+runFixture.toString()+")(backend,"+JSON.stringify(origin)+","+syncInput+");");
  const manifest=JSON.parse(await readFile(join(staging,"manifest.json")));
  manifest.content_security_policy.extension_pages="script-src 'self'; object-src 'none'; connect-src 'self' "+origin+";";
  manifest.host_permissions=["http://127.0.0.1/*"];
  await writeFile(join(staging,"manifest.json"),JSON.stringify(manifest));
  child=spawn(chrome,["--headless=new","--no-first-run","--no-default-browser-check","--disable-background-networking",
    "--disable-sync","--use-mock-keychain","--window-size=1023,910","--user-data-dir="+join(root,"profile"),
    "--disable-extensions-except="+staging,"--load-extension="+staging,"about:blank"],{stdio:["ignore","ignore","pipe"]});
  let errorOutput="";
  child.stderr.on("data",b=>{errorOutput=(errorOutput+b).slice(-1600)});
  child.once("error",finished.reject);
  child.once("exit",(code,signal)=>finished.reject(new Error("Chrome exited "+code+" "+signal+" "+errorOutput)));
  timer=setTimeout(()=>finished.reject(new Error("Fixture timeout: "+Object.keys(report)+" "+errorOutput)),25000);
  await finished.promise;
  if (args[1]) await writeFile(args[1],JSON.stringify(report,null,2));
  const events = kind=>report.observed.filter(e=>e.type===kind);
  const moves=events("mousemove"), pointer=events("pointermove");
  const error=e=>Math.hypot(e.x-e.visual[0],e.y-e.visual[1]);
  const sent=report.done.results.slice(1).reduce((sum,r)=>sum+(r.frames??0),0);
  console.log(JSON.stringify({results:report.done.results,sent,received:moves.length,pointer:pointer.length,
    maxPointerError:Math.max(...pointer.map(error)),maxMouseError:Math.max(...moves.map(error)),
    board:report.events?.events.filter(e=>e.type==="mousemove").length}));
  assert.deepEqual(events("click").map(e=>[e.x,e.y]),report.targets);
  if(syncInput){
    assert.ok(moves.length>6 && pointer.length>6 && moves.every(e=>!e.buttons));
    assert.equal(moves.length,sent);
    assert.equal(pointer.length,sent);
    assert.ok(pointer.every(e=>error(e)<0.01));
    assert.ok(moves.every(e=>error(e)<1.415));
    assert.ok(report.done.results.every(r=>r.inputDispatched && r.frames>0));
  } else {
    assert.equal(sent,0);
    assert.equal(moves.length,0);
  }
  if(requireBoard)assert.equal(report.events.events.filter(e=>e.hit).length,7);
} finally {
  clearTimeout(timer);
  server.close();server.closeAllConnections();
  if(child?.pid && child.exitCode===null && child.signalCode===null){
    const exited=once(child,"exit"); child.kill("SIGTERM"); await exited;
  }
  await rm(root,{recursive:true,force:true,maxRetries:3});
}
