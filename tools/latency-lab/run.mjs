import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { run as analyze } from './analyze.mjs';

const [dir, lab, pm, browserExe, seconds, targetId, mode, load, chooser, productVersion, productSHA256] = process.argv.slice(2);
const owned = new Set();
const log = (name, value) => appendFileSync(join(dir, name), value + '\n');
const save = (name, obj) => writeFileSync(join(dir, name), JSON.stringify(obj, null, 2));
function start(exe, args, options = {}) {
  const p = spawn(exe, args, { windowsHide: true, stdio: ['ignore','pipe','pipe'], ...options });
  owned.add(p);
  p.on('error', e => { p.failure = e; });
  p.on('exit', () => owned.delete(p));
  return p;
}
function lines(stream, fn) { createInterface({ input: stream }).on('line', fn); }
async function until(check, ms, error) {
  const end = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await sleep(180);
  } while (Date.now() < end);
  throw Error(error);
}
function alive(p, name) {
  if (p.failure || p.exitCode !== null || p.signalCode) throw Error(name + ' 已退出 ' + (p.failure ?? p.exitCode));
}
let browser, browserProcess, page, track, target = Number(targetId), probe, viewer, activeStage, room, probePresented = false;
let latestVideo = 0;
const samples = [];
const root = resolve('.');
async function phase(tag) {
  activeStage = tag;
  console.log(tag + ' 阶段，请让游戏保持前台，同样移动鼠标。若游戏未自动切回，请点击游戏。');
  const child = start('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass','-File', join(root,'scripts/capture-latency-stage.ps1'),
    '-TargetPid',String(target),'-Stage',tag,'-Seconds',seconds,'-OutputDirectory',dir,'-PresentMonExe',pm,'-FocusTarget','-AwaitStageCheck']);
  lines(child.stdout, line => console.log(line));
  const err = [];
  // Windows PowerShell localizes native pipe text in its console code page.
  lines(child.stderr, line => { err.push(line); log('capture-errors.log', line); });
  const code = await new Promise((ok,bad) => {child.once('error',bad); child.once('exit',ok);});
  if (code !== 0) throw Error(tag + ' 采集失败，请查看 ' + join(dir,tag+'.meta.json') + ' ' + err[0]);
  if (probe) alive(probe,'DX11 探针');
}
function accept(tag) {
  const file=tag+'.meta.json';
  const meta=JSON.parse(readFileSync(join(dir,file),'utf8').replace(/^\uFEFF/,''));
  meta.valid=true;
  meta.status='complete';
  save(file,meta);
}
async function mediaDiagnostics(tag) {
  // Invoke the product's Copy action after timing. Capture its text without touching the user's clipboard.
  try {
    const text=await page.evaluate(async () => {
      const cb=navigator.clipboard;
      const descriptor=Object.getOwnPropertyDescriptor(cb,'writeText');
      let timer;
      try {
        return await new Promise((ok,bad)=>{
          timer=setTimeout(()=>bad(Error('复制媒体诊断超时')),5000);
          Object.defineProperty(cb,'writeText',{configurable:true,value:async s=>ok(String(s))});
          document.querySelector('#copy-media-diagnostics').click();
        });
      } finally {
        clearTimeout(timer);
        if(descriptor) Object.defineProperty(cb,'writeText',descriptor); else delete cb.writeText;
      }
    });
    writeFileSync(join(dir,tag+'.media.txt'),text);
  } catch(e) { log('media-copy.log', tag+' '+e.message); }
}
async function state(tag) {
  const count = await page.locator('.member-seat[data-empty="false"]').count();
  const settings = track ? await track.evaluate(t => ({ state:t.readyState, muted:t.muted, ...t.getSettings() })) : null;
  const sharing = await page.locator('#stop-share').isEnabled();
  log('host.ndjson', JSON.stringify({ utc:new Date(), tag, count, sharing, settings }));
  if (count !== (tag === 'D' ? 2 : 1) || sharing !== (tag !== 'B') ||
      (settings && (settings.displaySurface !== 'monitor' || settings.state !== 'live' || settings.muted))) throw Error(tag+' 房间人数或物理共享状态发生变化');
}
async function connectHost() {
  const prefs = join(dir, 'preferences.json');
  save('preferences.json',{shareMode:'limited'});
  let url;
  const app = start(join(root,'dist','局域网屏幕共享.exe'), ['--open-browser=false'], { env:{...process.env,LANSW_PREFERENCES_PATH:prefs} });
  lines(app.stdout, s => { log('app.log',s); url ||= s.match(/http:\/\/localhost:\d+\//)?.[0]; });
  lines(app.stderr,s=>log('app.log',s));
  await until(()=>{alive(app,'正式应用');return url;},20000,'未获得本机房主页面地址');
  const profile = join(dir,'browser-profile');
  mkdirSync(profile);
  const args = ['--user-data-dir='+profile,'--remote-debugging-port=0','--no-first-run','--no-default-browser-check',
    '--disable-breakpad','--disable-crash-reporter','--disable-background-networking'];
  if (chooser === 'auto') args.push('--auto-select-screen-capture-source');
  const chrome = start(browserExe,[...args,'--app='+url],{stdio:'ignore'});
  browserProcess=chrome;
  const portFile = join(profile,'DevToolsActivePort');
  const endpoint = await until(()=>{
    alive(chrome,'可见浏览器');
    if (existsSync(portFile)) { const [port, socket] = readFileSync(portFile,'utf8').trim().split(/\r?\n/); if(socket) return 'ws://127.0.0.1:'+port+socket; }
  },30000,'无法连接新启动的可见浏览器');
  browser = await chromium.connectOverCDP(endpoint);
  const ctx=browser.contexts()[0];
  page=await until(()=>ctx.pages().find(p=>p.url().startsWith(url)),15000,'未找到正式应用页面');
  await page.locator('#quick-create-room').click();
  await page.locator('#room-discoverable').uncheck();
  await page.locator('#create-room').click();
  await page.waitForFunction(()=>/^[A-Z2-9]{8}$/.test(document.querySelector('#room-code')?.textContent));
  room = {code:await page.locator('#room-code').textContent(), host:await page.locator('#host-address').inputValue()+':'+await page.locator('#host-port').inputValue()};
  if (await page.locator('#share-mode').inputValue() !== 'limited') throw Error('无法确认无系统声音模式');
  save('session.json',{pid:target,mode,load,seconds:Number(seconds),browser:browser.version(),chooser, shareMode:'limited', productVersion, productSHA256, target:probe?'DX11':'external'});
}
async function main() {
  if (!target) {
    probe=start(join(lab,'bin','dx11-probe.exe'),['--mode',mode,'--load',load,'--duration','0']);
    lines(probe.stdout,s=>{ log('probe.log',s); if (/presentFPS=([\d.]+)/.test(s) && Number(RegExp.$1)>0) probePresented=true; });
    lines(probe.stderr,s=>log('probe.log',s));
    await until(()=>{alive(probe,'DX11 探针');return probePresented;},18000,'探针没有成功呈现。请在物理桌面的 PowerShell 运行，详见 probe.log。');
    target=probe.pid;
  }
  await phase('A'); accept('A');
  activeStage='B'; await connectHost(); await state('B'); await phase('B'); await state('B'); accept('B');
  activeStage='C';
  console.log('C 阶段，请在浏览器选择运行游戏的整块屏幕并点击共享。');
  await page.bringToFront();
  await page.locator('#start-share').click();
  const handle=await page.waitForFunction(()=>document.querySelector('#remote-screen')?.srcObject?.getVideoTracks()[0],null,{timeout:120000});
  track=handle;
  await state('C'); await phase('C'); await state('C'); accept('C'); await mediaDiagnostics('C');
  activeStage='D';
  viewer=start(join(lab,'viewer.exe'), ['-host',room.host,'-room',room.code]);
  lines(viewer.stderr,s=>log('viewer.stderr.log',s));
  lines(viewer.stdout,s=>{
    const sample=JSON.parse(s);
    log('viewer.ndjson',JSON.stringify({...sample,utc:new Date()}));
    if (sample.event==='stats') { samples.push({time:Date.now(),packets:sample.videoPackets}); if(sample.videoPackets>0) latestVideo=Date.now(); }
  });
  await until(()=>{alive(viewer,'零解码观众');return latestVideo;},45000,'观众未收到真实视频 RTP。请检查 viewer.stderr.log 和主播房间状态。');
  await state('D'); await phase('D'); await state('D');
  alive(viewer,'零解码观众');
  const meta=JSON.parse(readFileSync(join(dir,'D.meta.json'),'utf8').replace(/^\uFEFF/,''));
  const startTime=Date.parse(meta.utc), endTime=Date.parse(meta.finishedUtc);
  const received=samples.filter(s=>s.time>=startTime && s.time<=endTime && s.packets>0);
  if (received.length < Number(seconds)*0.8 || Date.now()-latestVideo>3500) throw Error('D 采集期间视频 RTP 不连续，保留记录供排查。');
  accept('D'); await mediaDiagnostics('D');
}
async function cleanup() {
  if (browser) {
    try { const c=await browser.newBrowserCDPSession(); await c.send('Browser.close'); } catch {}
    await browser.close().catch(()=>{});
  }
  for (const p of owned) p.kill();
  if (browserProcess) {
    try {
      await until(()=>browserProcess.exitCode!==null || browserProcess.signalCode,5000,'浏览器仍在使用配置');
      save('browser-closed.json',{pid:browserProcess.pid});
    } catch {}
  }
}
process.once('SIGINT',()=>{cleanup().finally(()=>process.exit(130));});
try { await main(); }
catch(e) {
  console.error(e.message); log('failure.log',e.stack);
  if(activeStage && existsSync(join(dir,activeStage+'.csv'))) {
    const file=join(dir,activeStage+'.meta.json');
    const meta=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    meta.valid=false; meta.status='failed'; meta.error=e.message; save(activeStage+'.meta.json',meta);
  }
  process.exitCode=1;
} finally {
  await cleanup();
  if(existsSync(join(dir,'A.csv'))) { const report=await analyze(dir); if(Object.values(report.stages).some(s=>s.error)) process.exitCode=1; }
  console.log('本轮记录 '+dir);
}
