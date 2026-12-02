// CI-only browser acceptance. No application modules, private fixtures or extra packages.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { access, appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const LIMIT = 180_000;
const results = [];
let activeStep = 'startup';
let browser, server, protocol, temporary, origin, cleanupPromise;
const pages = new Set();
const safeUrl = value => {
  try { const u = new URL(value); return /^(data|blob):$/.test(u.protocol) ? u.protocol : u.origin + u.pathname; }
  catch { return 'unknown URL'; }
};
const brief = error => String(error?.message ?? error).slice(0, 1200);
function step(value) { activeStep = value; console.log('STEP ' + value); }
async function until(probe, description, milliseconds = 15_000) {
  const deadline = Date.now() + milliseconds;
  let last;
  do {
    last = await probe();
    if (last) return last;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Timeout: ' + description);
}

class CDP {
  constructor(socket) {
    this.socket = socket; this.next = 0; this.pending = new Map(); this.listeners = new Set();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const task = this.pending.get(message.id);
        if (!task) return;
        clearTimeout(task.timer); this.pending.delete(message.id);
        if (message.error) task.reject(new Error(task.method + ': ' + message.error.message));
        else task.resolve(message.result ?? {});
      } else for (const listener of this.listeners) listener(message);
    });
    socket.addEventListener('close', () => {
      for (const task of this.pending.values()) {
        clearTimeout(task.timer); task.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP connection failed')); }, { once: true });
    });
    return new CDP(socket);
  }
  send(method, params = {}, sessionId, timeout = 15_000) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error('CDP timeout: ' + method));
      }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  listen(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}

class Page {
  constructor(context, target, session, analytics) {
    this.context = context; this.target = target; this.session = session; this.analytics = analytics;
    this.errors = []; this.failures = []; this.protocolErrors = []; this.requests = new Map();
    this.external = []; this.workerTargets = []; this.downloads = new Map(); this.closed = false;
    this.sessions = new Map([[session, { sessionId: session, targetId: target, type: 'page',
      parentSession: null, attached: true, ready: true }]]);
    this.removeListener = protocol.listen(message => {
      if (message.method === 'Browser.downloadWillBegin' && (!message.params.browserContextId || message.params.browserContextId === this.context)) {
        // Only one page can download at a time; each context is disposed before the next scenario.
        this.downloads.set(message.params.guid, { ...message.params, state: 'inProgress' });
      }
      if (message.method === 'Browser.downloadProgress' && this.downloads.has(message.params.guid)) {
        Object.assign(this.downloads.get(message.params.guid), message.params);
      }
      const source = this.sessions.get(message.sessionId);
      if (!source?.attached) return;
      const p = message.params;
      if (message.method === 'Target.attachedToTarget') {
        const child = { sessionId: p.sessionId, targetId: p.targetInfo.targetId, type: p.targetInfo.type,
          parentSession: message.sessionId, attached: true, ready: false };
        this.sessions.set(p.sessionId, child);
        if (child.type === 'worker') this.workerTargets.push({ type: child.type, url: safeUrl(p.targetInfo.url) });
        if (child.type === 'iframe') void this.prepareFrameSession(child);
      }
      if (message.method === 'Target.detachedFromTarget') this.detachSession(p.sessionId);
      // Observe Preview errors in its renderer too; existing main-page network interception is unchanged.
      if (source.type !== 'page' && source.type !== 'iframe') return;
      if (message.method === 'Runtime.exceptionThrown') {
        this.errors.push(brief(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
      }
      if (message.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
        this.errors.push(p.args.map(a => brief(a.value ?? a.description)).join(' ').slice(0, 1200));
      }
      if (message.sessionId !== this.session) return;
      if (message.method === 'Network.requestWillBeSent') this.requests.set(p.requestId, p.request.url);
      if (message.method === 'Network.responseReceived' && p.response.status >= 400 && p.response.url.startsWith(origin)) {
        this.failures.push({ url: safeUrl(p.response.url), status: p.response.status });
      }
      if (message.method === 'Network.loadingFailed') {
        const url = this.requests.get(p.requestId) ?? '';
        if (url.startsWith(origin) && !p.canceled) this.failures.push({ url: safeUrl(url), error: p.errorText });
      }
      if (message.method === 'Fetch.requestPaused') {
        void this.intercept(p).catch(error => { if (!this.closed) this.protocolErrors.push(brief(error)); });
      }
    });
  }
  send(method, params = {}) { return protocol.send(method, params, this.session); }
  detachSession(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (entry) { entry.attached = false; entry.ready = false; }
    for (const child of this.sessions.values()) {
      if (child.parentSession === sessionId && child.attached) this.detachSession(child.sessionId);
    }
  }
  async prepareFrameSession(entry) {
    try {
      for (const method of ['Page.enable', 'Runtime.enable']) {
        if (!entry.attached || this.closed) return;
        await protocol.send(method, {}, entry.sessionId);
      }
      if (!entry.attached || this.closed) return;
      await protocol.send('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      }, entry.sessionId);
      entry.ready = entry.attached;
    } catch (error) {
      entry.error = brief(error);
      if (this.frameRace(error)) this.detachSession(entry.sessionId);
      else if (!this.closed && entry.attached) this.protocolErrors.push('Preview session: ' + brief(error));
    }
  }
  frameRace(error) {
    return /No frame with given id|Cannot find frame|Cannot find context|context.*destroyed|Cannot find execution context|No node with given id|Could not find node|Session (?:with given id )?not found|Target closed|target.*closed|Inspected target navigated or closed/i.test(error.message);
  }
  async intercept(event) {
    const { requestId, request } = event;
    const url = new URL(request.url);
    if (url.origin === origin || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
      await this.send('Fetch.continueRequest', { requestId }); return;
    }
    const record = { url: safeUrl(request.url), phase: this.phase ?? 'before-consent', outcome: 'paused' };
    this.external.push(record);
    if (this.analytics && url.hostname === 'mc.yandex.ru' && url.pathname === '/metrika/tag.js') {
      // A local probe SDK verifies UI/loader/destruct wiring, NOT real Yandex SDK behavior.
      record.outcome = 'fulfilled-locally';
      await this.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
        body: Buffer.from('(' + analyticsProbe.toString() + ')();').toString('base64'),
      });
    } else {
      await this.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
      record.outcome = 'cancelled-before-send';
    }
  }
  async evaluate(expression, contextId, sessionId = this.session) {
    const result = await protocol.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 12_000,
      ...(contextId ? { contextId } : {}),
    }, sessionId);
    if (result.exceptionDetails) throw new Error(brief(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
    return result.result?.value;
  }
  fn(fn, ...args) { return this.evaluate('(' + fn.toString() + ')(' + args.map(a => JSON.stringify(a)).join(',') + ')'); }
  wait(fn, description, ms) { return until(() => this.fn(fn).catch(error => {
    if (/context.*destroyed|Cannot find context/i.test(error.message)) return false;
    throw error;
  }), description, ms); }
  async navigate(path) {
    step('navigate ' + path);
    const result = await this.send('Page.navigate', { url: origin + path });
    assert.ok(!result.errorText, 'Navigation failed: ' + result.errorText);
    await this.wait(() => document.readyState === 'complete', 'document complete');
    await this.wait(() => Boolean(document.querySelector('next-route-announcer')), 'Next client hydration');
  }
  async clickExpression(expression) {
    // Layout and compositor updates after device emulation are asynchronous.
    const sample = async (scroll = false, pointer = null, settle = true) => this.evaluate('(async () => { const el = ' + expression + `;
      if (!el) return { ready: false, found: false };
      if (el.disabled) throw Error('UI control disabled');
      if (${scroll}) el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
      const rect = () => { const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height}; };
      if (${settle}) await new Promise(resolve => requestAnimationFrame(resolve));
      const before=rect();
      if (${settle}) await new Promise(resolve => requestAnimationFrame(resolve));
      const r=rect(), pointer=${JSON.stringify(pointer)};
      const x=pointer?.x ?? r.x+r.width/2, y=pointer?.y ?? r.y+r.height/2;
      const hit=x>=0 && y>=0 && x<innerWidth && y<innerHeight ? document.elementFromPoint(x,y) : null;
      const stable=Object.keys(r).every(key=>Math.abs(r[key]-before[key])<.25);
      return { found:true, ready:el.isConnected && stable && r.width>0 && r.height>0 && Boolean(hit && (hit===el || el.contains(hit))),
        x,y,rect:r,stable,hit:{tag:hit?.tagName ?? null,role:hit?.getAttribute('role') ?? null,target:hit===el,withinTarget:Boolean(hit && el.contains(hit))},
        viewport:{width:innerWidth,height:innerHeight,scrollX,scrollY,visualWidth:visualViewport?.width,visualHeight:visualViewport?.height,scale:visualViewport?.scale,offsetLeft:visualViewport?.offsetLeft,offsetTop:visualViewport?.offsetTop},
        cookieControl:Boolean(el.closest('.cookie-consent')),
        action:el.matches('.cookie-consent-close')?'close':el.textContent.trim()==='Только необходимые'?'necessary':el.textContent.trim()==='Разрешить аналитику'?'analytics':'other' };
    })()`);
    let last;
    let final;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const point = await until(async () => {
        last = await sample(true);
        this.lastClickDiagnostics = { stage: 'prepare', attempt, before: last };
        return last.ready ? last : false;
      }, 'click target visible, stable and hit-testable');
      const pointer = { x: point.x, y: point.y };
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 0, ...pointer });
      last = await sample(false, pointer);
      this.lastClickDiagnostics = { stage: 'after hover', attempt, before: last };
      if (!last.ready) continue;
      last = await sample(false, pointer, false);
      this.lastClickDiagnostics = { stage: 'before press', attempt, before: last };
      if (last.ready) {
        final = last;
        break;
      }
    }
    assert.ok(final, 'CDP click target moved away from the pointer: ' + JSON.stringify(this.lastClickDiagnostics));
    if (final.cookieControl) {
      this.lastClickDiagnostics = { before: final };
      await this.evaluate('(() => { const el = ' + expression + `;
        const original=document.querySelector('.cookie-consent');
        const choice=()=>{try{const r=JSON.parse(localStorage.getItem('optima-cookie-consent-v1') || 'null');return ['necessary','analytics','dismissed'].includes(r?.choice)?r.choice:'none';}catch{return 'not-readable';}};
        const events=[];let consentEvents=0,added=0,removed=0;
        const receive=e=>events.push({type:e.type,trusted:e.isTrusted,target:e.target===el || el.contains(e.target)});
        const changed=()=>consentEvents++;
        const isBanner=n=>n.nodeType===1 && (n.matches('.cookie-consent') || n.querySelector('.cookie-consent'));
        const observer=new MutationObserver(records=>{for(const r of records){added+=Array.from(r.addedNodes).filter(isBanner).length;removed+=Array.from(r.removedNodes).filter(isBanner).length;}});
        for(const type of ['pointerdown','mousedown','mouseup','click'])document.addEventListener(type,receive,{capture:true,passive:true});
        window.addEventListener('optima:consent-changed',changed);observer.observe(document.body,{childList:true,subtree:true});
        const key=Object.keys(el).find(k=>k.startsWith('__reactProps$'));
        const before={storedChoice:choice(),bannerCount:document.querySelectorAll('.cookie-consent').length,reactOnClick:typeof el[key]?.onClick==='function'};
        window.__optimaSmokeClickAudit=()=>{observer.disconnect();for(const type of ['pointerdown','mousedown','mouseup','click'])document.removeEventListener(type,receive,true);window.removeEventListener('optima:consent-changed',changed);
          const current=document.querySelector('.cookie-consent');return {before,events,consentEvents,storedChoice:choice(),bannerPresent:Boolean(current),bannerCount:document.querySelectorAll('.cookie-consent').length,bannerRootReplaced:Boolean(current && current!==original),added,removed};};
      })()`);
    }
    if (final.cookieControl) {
      const point = await sample(false, { x: final.x, y: final.y }, false);
      assert.ok(point.ready, 'Cookie control moved before press: ' + JSON.stringify(point));
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x: final.x, y: final.y });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: final.x, y: final.y });
    if (final.cookieControl) {
      const after = await this.fn(async () => {
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const value=window.__optimaSmokeClickAudit();delete window.__optimaSmokeClickAudit;return value;
      });
      this.lastClickDiagnostics = { before: final, after };
      console.log('COOKIE_CLICK ' + JSON.stringify(this.lastClickDiagnostics));
      assert.ok(after.events.some(e=>e.type==='click' && e.trusted && e.target), 'Real CDP click reached the cookie control: ' + JSON.stringify(this.lastClickDiagnostics));
      if (['necessary', 'analytics'].includes(final.action)) {
        assert.ok(after.consentEvents > 0, 'The consent handler emitted optima:consent-changed');
        if (after.storedChoice !== 'not-readable') assert.equal(after.storedChoice, final.action, 'The real click saved the requested consent choice');
      }
    }
  }
  click(selector) { return this.clickExpression('document.querySelector(' + JSON.stringify(selector) + ')'); }
  clickText(text, root = 'document') {
    return this.clickExpression('Array.from(' + root + '.querySelectorAll("button")).find(el => el.textContent.trim() === ' + JSON.stringify(text) + ' && el.getClientRects().length)');
  }
  async key(key, modifiers = 0) {
    const definition = { Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
      a: { code: 'KeyA', windowsVirtualKeyCode: 65 } }[key];
    assert.ok(definition, 'Known CDP keyboard key');
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, ...definition, modifiers });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, ...definition, modifiers });
  }
  async fill(selector, value) {
    await this.fn(selector => {
      const el = document.querySelector(selector);
      if (!el || el.readOnly || el.disabled) throw Error('Editable input not found');
      el.focus();
    }, selector);
    // Chromium resolves Ctrl+A through virtual key 65; key/code alone are insufficient.
    await this.key('a', 2);
    assert.equal(await this.fn(selector => {
      const el = document.querySelector(selector);
      return el.selectionStart === null || (el.selectionStart === 0 && el.selectionEnd === el.value.length);
    }, selector), true, 'Ctrl+A selected the complete editable value');
    await this.send('Input.insertText', { text: value });
    assert.equal(await this.fn((selector, value) => document.querySelector(selector)?.value === value, selector, value),
      true, 'Input.insertText replaced the complete value');
    await this.key('Tab');
    assert.equal(await this.fn((selector, value) => document.querySelector(selector)?.value === value, selector, value),
      true, 'Controlled input retains replacement after blur');
  }
  async focusState() {
    return this.fn(() => {
      const el = document.activeElement;
      const dialog = document.querySelector('#service-help-panel');
      const controls = dialog ? Array.from(dialog.querySelectorAll(
        'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]',
      )).filter(item => item.getClientRects().length > 0) : [];
      return { tag: el?.tagName, role: el?.getAttribute('role'), ariaLabel: el?.getAttribute('aria-label'),
        text: el?.matches('button,a,summary') ? el.textContent.trim().slice(0, 80) : '',
        inside: Boolean(el?.closest('#service-help-panel')), first: el === controls[0], last: el === controls.at(-1),
        controlCount: controls.length };
    });
  }
  async previewOwner() {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeIds } = await this.send('DOM.querySelectorAll', {
      nodeId: root.nodeId, selector: 'iframe[title="Предпросмотр HTML-блоков"]',
    });
    assert.ok(nodeIds.length <= 1, 'Exactly one live Preview iframe owner');
    if (!nodeIds.length) return null;
    const { node } = await this.send('DOM.describeNode', { nodeId: nodeIds[0] });
    return { backendNodeId: node.backendNodeId, frameId: node.frameId };
  }
  async frameHeading() {
    return this.evaluatePreview('({ heading:document.querySelector("#smoke-block h2")?.textContent, typography:document.querySelector("#smoke-typography")?.textContent, dynamicText:document.querySelector("#smoke-dynamic")?.textContent, dynamicScript:document.querySelector("#smoke-dynamic")?.getAttribute("data-smoke-script"), preformatted:document.querySelector("#smoke-pre")?.textContent, imageUrl:document.querySelector("#smoke-block picture img")?.currentSrc, width:innerWidth, overflow:document.documentElement.scrollWidth>innerWidth+2, readyState:document.readyState })');
  }
  async evaluatePreview(expression) {
    this.lastPreview = { targets: this.targetDiagnostics(), frames: [] };
    try {
      const owner = await this.previewOwner();
      this.lastPreview.owner = owner;
      if (!owner?.frameId) return null;
      // Page.getFrameTree is session-local. Resolve the owner's frame ID in the renderer
      // which actually contains it; do not assume targetId == frameId or select by URL.
      let candidate;
      for (const entry of this.sessions.values()) {
        if (!entry.attached || !entry.ready || !['page', 'iframe'].includes(entry.type)) continue;
        try {
          const { frameTree } = await protocol.send('Page.getFrameTree', {}, entry.sessionId);
          const frames = [];
          const visit = node => { frames.push(node.frame); for (const child of node.childFrames ?? []) visit(child); };
          visit(frameTree);
          this.lastPreview.frames.push(...frames.map(frame => ({
            id: frame.id, sessionId: entry.sessionId, targetType: entry.type,
          })));
          if (frames.some(frame => frame.id === owner.frameId)) {
            // An OOPIF's own root is authoritative if a parent also lists its placeholder.
            if (!candidate || frameTree.frame.id === owner.frameId) candidate = entry;
            if (frameTree.frame.id === owner.frameId) break;
          }
        } catch (error) {
          if (!this.frameRace(error)) throw error;
          this.lastPreview.sessionRace = { sessionId: entry.sessionId, error: brief(error) };
          if (/Session .*not found|Target closed|target.*closed/i.test(error.message)) this.detachSession(entry.sessionId);
        }
      }
      if (!candidate) return null;
      this.lastPreview.selectedSessionId = candidate.sessionId;
      this.lastPreview.selectedTargetType = candidate.type;
      const { executionContextId } = await protocol.send('Page.createIsolatedWorld', {
        frameId: owner.frameId, worldName: 'optima-smoke-read-only',
      }, candidate.sessionId);
      const preview = await this.evaluate(expression, executionContextId, candidate.sessionId);
      const current = await this.previewOwner();
      if (!candidate.attached || current?.backendNodeId !== owner.backendNodeId || current?.frameId !== owner.frameId) {
        this.lastPreview.state = 'Preview owner replaced during DOM read';
        return null;
      }
      this.lastPreview.headingState = preview.heading === undefined ? 'absent' :
        preview.heading === 'Smoke updated heading' ? 'expected' :
        preview.heading === 'Sample card one' ? 'original' : 'different';
      this.lastPreview.headingLength = preview.heading?.length ?? 0;
      this.lastPreview.readyState = preview.readyState;
      return preview;
    } catch (error) {
      this.lastPreview.error = brief(error);
      // React recreates the iframe. Retry only known stale node/frame/session/context races.
      if (this.frameRace(error)) return null;
      throw error;
    }
  }
  targetDiagnostics() {
    return Array.from(this.sessions.values(), entry => ({
      type: entry.type, targetId: entry.targetId, sessionId: entry.sessionId,
      parentSession: entry.parentSession, attached: entry.attached, ready: entry.ready,
      ...(entry.error ? { error: entry.error } : {}),
    }));
  }
  async diagnostics() {
    return { focus: await this.focusState(), targets: this.targetDiagnostics(), preview: this.lastPreview ?? null,
      editor: await this.fn(() => {
        const input = document.querySelector(':is(input,textarea)[aria-label="Заголовок"]');
        return { headingInputPresent: Boolean(input), headingLength: input?.value.length ?? 0,
          headingMatchesExpected: input?.value === 'Smoke updated heading',
          iframes: Array.from(document.querySelectorAll('iframe')).map(el => ({
            title: el.title, srcdoc: el.hasAttribute('srcdoc'), sandbox: el.getAttribute('sandbox'),
            srcdocHasExpectedHeading: el.srcdoc.includes('Smoke updated heading'),
            srcdocHasOriginalHeading: el.srcdoc.includes('Sample card one'),
          })) };
      }) };
  }
  healthy() {
    assert.deepEqual(this.errors, [], 'Critical browser JS/console errors');
    assert.deepEqual(this.failures, [], 'Failed local application requests');
    assert.deepEqual(this.protocolErrors, [], 'CDP interception errors');
  }
  async dispose() {
    this.closed = true; this.removeListener(); pages.delete(this);
    await protocol.send('Target.disposeBrowserContext', { browserContextId: this.context });
  }
}

function observeWorkers() {
  const NativeWorker = window.Worker;
  window.__optimaSmokeWorkers = [];
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      if (!String(url).includes('optima-avif')) return;
      const record = { sent: [], received: [] };
      window.__optimaSmokeWorkers.push(record);
      const originalPost = this.postMessage;
      this.postMessage = function (message, ...rest) {
        record.sent.push({ kind: message.kind, requestId: message.requestId, quality: message.quality,
          width: message.width, height: message.height });
        return originalPost.call(this, message, ...rest);
      };
      this.addEventListener('message', event => {
        record.received.push({ kind: event.data.kind, requestId: event.data.requestId,
          bytes: event.data.buffer?.byteLength ?? 0 });
      });
    }
  };
}

function analyticsProbe() {
  const state = window.__optimaSmokeAnalytics = { init: 0, destruct: 0, probeAttempts: 0 };
  let active = false;
  const ping = () => {
    if (!active) return;
    state.probeAttempts++;
    void fetch('https://mc.yandex.ru/__optima_smoke_probe__', {
      mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer',
    }).catch(() => {});
  };
  window.ym = (_id, method) => {
    if (method === 'init') {
      state.init++; active = true; document.addEventListener('click', ping); ping();
    } else if (method === 'destruct') {
      state.destruct++; active = false; document.removeEventListener('click', ping);
    }
  };
}

async function newPage({ analytics = false, workers = false } = {}) {
  const { browserContextId } = await protocol.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await protocol.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await protocol.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(browserContextId, targetId, sessionId, analytics);
  pages.add(page);
  for (const method of ['Runtime.enable', 'Page.enable', 'Network.enable', 'DOM.enable']) await page.send(method);
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  await page.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  if (workers) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + observeWorkers.toString() + ')();' });
  await protocol.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName', browserContextId, downloadPath: join(temporary, 'downloads'), eventsEnabled: true,
  });
  return page;
}

async function checkHelp(page, retained = null) {
  step('instruction / FAQ / Escape / X');
  const trigger = 'nav[aria-label="Сервисы Tinymods"] [aria-label="Справка текущего инструмента"] button:first-child';
  await page.click(trigger);
  await page.wait(() => Boolean(document.querySelector('dialog#service-help-panel[open]')), 'instruction drawer');
  const initialFocus = await page.focusState();
  assert.equal(initialFocus.first && initialFocus.ariaLabel === 'Закрыть справку', true,
    'Drawer initially focuses close control: ' + JSON.stringify(initialFocus));
  // CDP modifiers: Alt=1, Ctrl=2, Meta=4, Shift=8.
  await page.key('Tab', 8);
  const backwardFocus = await page.focusState();
  assert.equal(backwardFocus.inside && backwardFocus.last, true,
    'Shift-Tab wraps to last control: ' + JSON.stringify(backwardFocus));
  await page.key('Tab');
  const forwardFocus = await page.focusState();
  assert.equal(forwardFocus.first && forwardFocus.ariaLabel === 'Закрыть справку', true,
    'Tab wraps to first control: ' + JSON.stringify(forwardFocus));
  await page.clickText('Вопрос-ответ', 'document.querySelector("#service-help-panel")');
  await page.wait(() => document.querySelector('#service-help-panel h2')?.textContent === 'Вопрос-ответ' &&
    document.querySelectorAll('#service-help-panel details').length > 0, 'FAQ contents');
  await page.key('Escape');
  await page.wait(() => !document.querySelector('dialog#service-help-panel[open]'), 'Escape closes drawer');
  assert.equal(await page.fn(selector => document.activeElement === document.querySelector(selector), trigger), true, 'Focus returns to trigger');
  await page.click(trigger);
  await page.wait(() => Boolean(document.querySelector('dialog#service-help-panel[open]')), 'reopen help');
  await page.click('#service-help-panel button[aria-label="Закрыть справку"]');
  await page.wait(() => !document.querySelector('dialog#service-help-panel[open]'), 'X closes drawer');
  assert.equal(await page.fn(selector => document.activeElement === document.querySelector(selector), trigger), true, 'X returns focus');
  if (retained) assert.equal(await page.fn(selector => document.querySelector(selector)?.value, retained.selector), retained.value, 'Help preserves input state');
}

async function checkFooterAndBanner(page, theme) {
  step('shared footer and neutral cookie geometry / ' + theme);
  const widths = [320, 390, 479, 480, 639, 640, 959, 960, 1199, 1200, 1439, 1440, 1919, 1920, 2559, 2560];
  await page.wait(() => document.querySelectorAll('.cookie-consent').length === 1, 'one shared cookie banner');
  await page.fn(async () => { await document.fonts.ready; });
  for (const width of widths) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    const ui = await page.fn(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const footer = document.querySelector('[data-tinymods-footer]');
      const banner = document.querySelector('.cookie-consent');
      const image = footer.querySelector('img');
      const r = footer.getBoundingClientRect(), ir = image.getBoundingClientRect(), b = banner.getBoundingClientRect();
      const primary = banner.querySelector('.is-primary'), secondary = banner.querySelector('.cookie-consent-actions button:not(.is-primary)');
      const close = banner.querySelector('.cookie-consent-close').getBoundingClientRect();
      const title = banner.querySelector('strong').getBoundingClientRect();
      return { count: document.querySelectorAll('[data-tinymods-footer]').length,
        theme: footer.dataset.tinymodsFooter, accent: getComputedStyle(footer).getPropertyValue('--ui-accent').trim(),
        overflow: document.documentElement.scrollWidth > innerWidth + 2 || footer.scrollWidth > footer.clientWidth + 2,
        footerFits: r.left >= -2 && r.right <= innerWidth + 2,
        logoFits: ir.width > 0 && ir.left >= r.left - 2 && ir.right <= r.right + 2,
        logoRatio: ir.width / ir.height, logoSrc: image.getAttribute('src'),
        bannerFits: b.left >= -2 && b.right <= innerWidth + 2 && banner.scrollWidth <= banner.clientWidth + 2,
        closeOverlapsTitle: close.left < title.right && close.right > title.left && close.top < title.bottom && close.bottom > title.top,
        background: getComputedStyle(banner).backgroundColor,
        headingColor: getComputedStyle(banner.querySelector('strong')).color,
        primaryBackground: getComputedStyle(primary).backgroundColor, primaryColor: getComputedStyle(primary).color,
        secondaryBackground: getComputedStyle(secondary).backgroundColor,
        iconAbsent: !banner.querySelector('.cookie-consent-mark'),
        vk: footer.querySelector('.footer-contact a').textContent.trim(), copyright: footer.querySelector('.footer-copyright').textContent.trim() };
    });
    assert.equal(ui.count, 1, 'one footer at ' + width);
    assert.equal(ui.theme, theme);
    assert.equal(ui.accent.toLowerCase(), theme === 'editor' ? '#5b7cfa' : '#3f7847');
    assert.equal(ui.overflow, false, theme + ' no horizontal overflow at ' + width);
    assert.equal(ui.footerFits && ui.logoFits && ui.bannerFits, true, theme + ' footer/banner fit at ' + width);
    assert.equal(ui.closeOverlapsTitle, false, 'close does not overlap title at ' + width);
    assert.ok(Math.abs(ui.logoRatio - 1997 / 385) < .02, 'author SVG proportions at ' + width);
    assert.equal(ui.logoSrc, '/brand/tinymods-logo.svg?v=1a069a98abb4');
    assert.equal(ui.background, 'rgb(255, 255, 255)');
    assert.equal(ui.headingColor, 'rgb(37, 41, 43)');
    assert.equal(ui.primaryBackground, 'rgb(52, 57, 60)');
    assert.equal(ui.primaryColor, 'rgb(255, 255, 255)');
    assert.equal(ui.secondaryBackground, 'rgb(255, 255, 255)');
    assert.equal(ui.iconAbsent, true);
    assert.equal(ui.vk, 'Напишите в ВК');
    assert.equal(ui.copyright, '© 2026 Tinymods. Сервис, дизайн и материалы защищены авторским правом.');
  }
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.wait(() => innerWidth === 1440 && innerHeight === 1000, 'restored 1440 viewport');
  await page.fn(async () => { scrollTo({ top: 0, behavior: 'instant' }); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  console.log('Footer/banner geometry and computed colors PASS: ' + theme + ' at ' + widths.join('/'));
}

async function checkFooterSettings(page) {
  await page.click('[data-tinymods-footer] .cookie-settings-button');
  await page.wait(() => document.querySelectorAll('.cookie-consent').length === 1, 'footer opens the single cookie banner');
  await page.click('.cookie-consent-close');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'cookie close preserves saved choice');
  await page.fn(() => scrollTo({ top: 0, behavior: 'instant' }));
}

async function imageScenario(page) {
  await page.navigate('/');
  await page.wait(() => Boolean(document.querySelector('.dropzone')), 'Optimizer upload UI');
  await page.wait(() => Boolean(document.querySelector('.cookie-consent')), 'fresh consent UI');
  await checkFooterAndBanner(page, 'optima');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'dismiss banner via necessary choice');
  await checkFooterSettings(page);
  // Native browser Canvas makes the synthetic input JPEG; it is never an output substitute.
  const jpeg = await page.fn(() => {
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 192;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 256, 192);
    gradient.addColorStop(0, '#164c38'); gradient.addColorStop(1, '#eeaa77');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, 256, 192);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(40, 40, 70, 90);
    return canvas.toDataURL('image/jpeg', .9).split(',')[1];
  });
  const bytes = Buffer.from(jpeg, 'base64');
  assert.equal(bytes.subarray(0, 3).toString('hex'), 'ffd8ff', 'Synthetic input is JPEG');
  const inputPath = join(temporary, 'synthetic.jpg'); await writeFile(inputPath, bytes);
  step('native file input upload');
  const { root } = await page.send('DOM.getDocument');
  const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
  assert.ok(nodeId, 'Native file input exists');
  await page.send('DOM.setFileInputFiles', { nodeId, files: [inputPath] });
  await page.wait(() => Boolean(document.querySelector('.crop-stage img')?.naturalWidth), 'uploaded image decoded');
  assert.equal(await page.fn(() => document.querySelector('.crop-stage img').naturalWidth), 256);
  step('Photo / available custom target 192px / Q65');
  if (!await page.fn(() => document.querySelector('input[name="optimization-mode"][value="photo"]')?.checked)) {
    await page.clickExpression('document.querySelector(\'input[name="optimization-mode"][value="photo"]\').closest("label")');
  }
  const widthSelector = 'input[aria-label="Нужная ширина файла в пикселях"]';
  assert.ok(Number(await page.fn(s => document.querySelector(s).max, widthSelector)) <= 256, 'No upscale offered');
  await page.fill(widthSelector, '192');
  await page.click('[data-quality-tier="q65"]');
  assert.equal(await page.fn(() => document.querySelector('[data-quality-tier="q65"]').getAttribute('aria-pressed')), 'true');
  await checkHelp(page, { selector: widthSelector, value: '192' });
  assert.equal(await page.fn(() => window.__optimaSmokeWorkers.flatMap(w => w.sent).filter(m => m.kind === 'encode').length), 0,
    'Changing quality/settings does not encode');
  step('Optimize and wait for real AVIF/WebP');
  await page.click('.batch-action-grid .primary-button');
  await page.wait(() => {
    const error = document.querySelector('.error-message');
    if (error?.textContent) throw Error('Optimizer error: ' + error.textContent);
    return document.querySelectorAll('.format-result-row').length === 2;
  }, 'two Photo formats', 45_000);
  const formats = await page.fn(() => Array.from(document.querySelectorAll('.format-result-row')).map(row => ({
    text: row.querySelector('span strong')?.textContent,
    label: row.querySelector('input').getAttribute('aria-label'),
    checked: row.querySelector('input').checked,
  })));
  assert.deepEqual(formats.map(f => f.text).sort(), ['AVIF', 'WEBP']);
  for (const f of formats) assert.ok(f.label.includes('192×144'), 'Result dimensions match selected target, without upscaling');
  assert.equal(await page.fn(() => document.querySelector('.result-quality')?.textContent), 'Q65');
  for (const format of ['WEBP', 'AVIF']) {
    const selector = '.format-result-row input[aria-label^="Выбрать ' + format + ' "]';
    const before = await page.fn(s => document.querySelector(s).checked, selector);
    await page.clickExpression('document.querySelector(' + JSON.stringify(selector) + ').closest("label")');
    await page.wait(() => document.querySelectorAll('.format-result-row').length === 2, 'results retained after format selection');
    assert.equal(await page.fn(s => document.querySelector(s).checked, selector), !before);
  }
  // Select AVIF alone through the actual checkbox handlers.
  for (const format of ['AVIF', 'WEBP']) {
    const selector = '.format-result-row input[aria-label^="Выбрать ' + format + ' "]';
    if (await page.fn(s => document.querySelector(s).checked, selector) !== (format === 'AVIF')) {
      await page.clickExpression('document.querySelector(' + JSON.stringify(selector) + ').closest("label")');
    }
  }
  const worker = await page.fn(() => window.__optimaSmokeWorkers);
  const sent = worker.flatMap(w => w.sent).filter(m => m.kind === 'encode');
  const completed = worker.flatMap(w => w.received).filter(m => m.kind === 'result' && m.bytes > 0);
  assert.equal(sent.length, 1, 'One real AVIF Worker encode, no benchmark');
  assert.equal(sent[0].quality, 65); assert.equal(sent[0].width, 192); assert.equal(sent[0].height, 144);
  assert.ok(completed.some(m => m.requestId === sent[0].requestId), 'Native Worker returned encoded bytes');
  assert.ok(page.workerTargets.some(t => t.type === 'worker'), 'CDP observed DedicatedWorker');
  step('real AVIF download / signature / decode');
  await page.click('.result-download-button');
  const download = await until(() => [...page.downloads.values()].find(d => d.state === 'completed'), 'download complete', 15_000);
  assert.ok(download.suggestedFilename.endsWith('.avif'), 'AVIF download filename');
  const output = await readFile(join(temporary, 'downloads', download.guid));
  assert.equal(output.subarray(4, 8).toString('ascii'), 'ftyp', 'ISO BMFF signature');
  const ftypSize = output.readUInt32BE(0);
  assert.ok(ftypSize >= 16 && ftypSize <= output.length, 'Valid ftyp box');
  const brands = [];
  for (let offset = 8; offset + 4 <= ftypSize; offset += 4) if (offset !== 12) brands.push(output.subarray(offset, offset + 4).toString('ascii'));
  assert.ok(brands.includes('avif') || brands.includes('avis'), 'AVIF brand, not Blob.type');
  const decoded = await page.fn(async base64 => {
    const blob = await (await fetch('data:application/octet-stream;base64,' + base64)).blob();
    const bitmap = await createImageBitmap(blob);
    const value = { width: bitmap.width, height: bitmap.height }; bitmap.close(); return value;
  }, output.toString('base64'));
  assert.deepEqual(decoded, { width: 192, height: 144 });
  page.healthy();
  return { jpegBytes: bytes.length, avifBytes: output.length, dimensions: decoded, workerRequests: sent.length,
    dedicatedWorkerTargets: page.workerTargets.length };
}

async function batchScenario(page) {
  await page.navigate('/');
  await page.wait(() => Boolean(document.querySelector('.dropzone')), 'batch upload UI');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  const fixtures = await page.fn(() => [[1000, 900], [1120, 780], [960, 720]].map(([width, height], index) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, ['#135b4a', '#874a24', '#314e8a'][index]);
    gradient.addColorStop(1, '#f5d9a3');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(width / 5, height / 4, width / 3, height / 2);
    return canvas.toDataURL('image/jpeg', .9).split(',')[1];
  }));
  const paths = [];
  for (const [index, base64] of fixtures.entries()) {
    const bytes = Buffer.from(base64, 'base64');
    assert.equal(bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
    const path = join(temporary, `batch-synthetic-${index + 1}.jpg`);
    await writeFile(path, bytes); paths.push(path);
  }
  step('batch: upload three synthetic JPEGs');
  const { root } = await page.send('DOM.getDocument');
  const { nodeId } = await page.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type="file"]' });
  assert.ok(nodeId); await page.send('DOM.setFileInputFiles', { nodeId, files: paths });
  await page.wait(() => document.querySelectorAll('.batch-card-main').length === 3, 'three batch items');
  const scope = label => page.clickText(label, 'document.querySelector(".processing-scope")');
  const photo = async index => {
    await page.clickExpression(`document.querySelectorAll('.batch-card-main')[${index}]`);
    await page.wait(() => Boolean(document.querySelector('.batch-card-main[aria-pressed="true"]')), 'active photo');
    assert.equal(await page.fn(() => Array.from(document.querySelectorAll('.batch-card-main')).findIndex(el => el.getAttribute('aria-pressed') === 'true')), index);
  };
  const ratio = label => page.clickExpression(`Array.from(document.querySelectorAll('.crop-ratios button')).find(el => el.querySelector('strong')?.textContent === ${JSON.stringify(label)})`);
  const state = () => page.fn(() => ({
    active: Array.from(document.querySelectorAll('.batch-card-main')).findIndex(el => el.getAttribute('aria-pressed') === 'true'),
    scope: Array.from(document.querySelectorAll('.processing-scope button')).find(el => el.getAttribute('aria-pressed') === 'true')?.textContent.trim(),
    quality: document.querySelector('[data-quality-tier][aria-pressed="true"]')?.getAttribute('data-quality-tier'),
    profile: document.querySelector('input[name="profile"]:checked')?.value,
    ctas: Array.from(document.querySelectorAll('.batch-action-grid button')).map(el => el.textContent.trim()),
  }));
  const initial = await state();
  assert.equal(initial.active, 0); assert.equal(initial.scope, 'Для всей очереди'); assert.equal(initial.quality, 'q85');
  assert.equal(await page.fn(() => document.querySelector('.source-row')), null, 'no redundant selected-file row');
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('.processing-scope button')).map(el => el.textContent.trim()).join('|')), 'Для всей очереди|По отдельности');
  assert.equal(await page.fn(() => Number(document.querySelector('.profile-availability strong')?.textContent.match(/—\s*(\d+)\s*px/)?.[1])), 960, 'common limit is the smallest original width');
  step('batch: whole custom-size card activates prefilled shared width');
  const initialCustomWidth = await page.fn(() => Number(document.querySelector('input[aria-label="Нужная ширина файла в пикселях"]')?.value));
  assert.equal(initialCustomWidth, 960);
  assert.equal(initial.profile, undefined, 'shared target is not committed before selection');
  await page.clickExpression('document.querySelector(".is-custom-profile .custom-size-help")');
  assert.equal((await state()).profile, 'custom', 'custom size selected by card surface click');
  assert.equal(await page.fn(() => {
    const button = document.querySelector('.batch-optimize-all');
    if (!button) return false;
    const probe = document.createElement('span');
    probe.style.backgroundColor = getComputedStyle(button).getPropertyValue('--ui-accent').trim();
    document.body.appendChild(probe);
    const sameColor = getComputedStyle(button).backgroundColor === getComputedStyle(probe).backgroundColor;
    probe.remove();
    return sameColor;
  }), true, 'shared CTA uses the primary accent background');
  await page.clickExpression('document.querySelector(\'input[name="profile"]:not([value="custom"])\').closest("label")');
  await page.click('input[aria-label="Нужная ширина файла в пикселях"]');
  assert.equal((await state()).profile, 'custom', 'focusing the numeric input selects custom without changing its value');
  assert.equal(await page.fn(() => Number(document.querySelector('input[aria-label="Нужная ширина файла в пикселях"]')?.value)), 960);
  await scope('По отдельности');
  const initialIndividual = await state();
  assert.equal(initialIndividual.scope, 'По отдельности');
  assert.equal(await page.fn(() => document.querySelector('.crop-setting-group legend')?.textContent), 'Сначала подготовьте кадр');
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('legend')).some(el => el.textContent.trim() === 'Пропорции кадров')), false);
  step('batch: individual settings stay on photo 2');
  await photo(1); await ratio('4:3'); await page.clickText('Сохранить кадр', 'document.querySelector(".crop-save-row")');
  await page.fill('input[aria-label="Нужная ширина файла в пикселях"]', '600');
  await page.click('[data-quality-tier="q65"]');
  let current = await state();
  assert.equal(current.quality, 'q65'); assert.equal(current.profile, 'custom');
  assert.equal(current.ctas.length, 1); assert.match(current.ctas[0], /Оптимизировать фото 2/i);
  await photo(0); current = await state();
  assert.equal(current.quality, 'q85'); assert.equal(current.profile, initialIndividual.profile);
  assert.equal(await page.fn(() => document.querySelector('.crop-ratios button[aria-pressed="true"] strong')?.textContent), 'Исходное');
  await photo(1); assert.equal((await state()).quality, 'q65');
  step('batch: one square crop and common size');
  await scope('Для всей очереди'); current = await state();
  assert.equal(current.scope, 'Для всей очереди'); assert.equal(current.quality, 'q85');
  assert.equal(current.ctas.length, 1); assert.match(current.ctas[0], /Оптимизировать всю очередь\s*3 фото/i);
  await ratio('1:1');
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('.crop-ratios button')).find(el => el.querySelector('strong')?.textContent === '1:1')?.getAttribute('aria-pressed')), 'true');
  const cropWidths = [];
  for (let index = 0; index < 3; index++) {
    await photo(index);
    const crop = await page.fn(() => ({
      saved: document.querySelector('.crop-save-row button')?.disabled,
      width: Number(document.querySelector('input[aria-label="Ширина области кадрирования в пикселях оригинала"]')?.value),
      height: Number(document.querySelector('input[aria-label="Высота области кадрирования в пикселях оригинала"]')?.value),
    }));
    assert.equal(crop.saved, true); assert.ok(crop.width > 0 && crop.height > 0);
    assert.ok(Math.abs(crop.width - crop.height) <= 1, 'saved crop is square');
    cropWidths.push(Math.round(crop.width));
  }
  const limitText = await page.fn(() => document.querySelector('.profile-availability strong')?.textContent);
  assert.equal(Number(limitText?.match(/—\s*(\d+)\s*px/)?.[1]), Math.min(...cropWidths));
  const preset = await page.fn(limit => Array.from(document.querySelectorAll('.profile-card')).map(card => ({
    value: card.querySelector('input[name="profile"]')?.value,
    widths: (card.querySelector('.profile-title-row strong')?.textContent.match(/\d+/g) ?? []).map(Number),
  })).find(item => item.widths.length === 2 && Math.max(...item.widths) <= limit), Math.min(...cropWidths));
  assert.ok(preset && preset.widths.length === 2, 'available paired profile');
  await page.clickExpression(`document.querySelector('input[name="profile"][value="${preset.value}"]').closest('label')`);
  await page.click('[data-quality-tier="q80"]');
  assert.equal((await state()).quality, 'q80');
  current = await state(); assert.equal(current.ctas.length, 1); assert.match(current.ctas[0], /Оптимизировать всю очередь\s*3 фото/i);
  step('batch: one click processes the entire queue');
  await page.click('.batch-optimize-all');
  await page.wait(() => {
    const error = document.querySelector('.error-message'); if (error?.textContent) throw Error('Batch error: ' + error.textContent);
    return document.querySelectorAll('.batch-strip > .is-complete').length === 3 && !document.querySelector('.progress-panel');
  }, 'all three batch results', 90_000);
  assert.equal(await page.fn(() => document.querySelectorAll('.batch-action-grid button').length), 0, 'all current hides CTA');
  const sent = await page.fn(() => window.__optimaSmokeWorkers.flatMap(worker => worker.sent).filter(message => message.kind === 'encode'));
  assert.equal(sent.length, 6); assert.ok(sent.every(job => job.quality === 80));
  assert.deepEqual(sent.map(job => job.width).sort((a, b) => a - b), [...preset.widths, ...preset.widths, ...preset.widths].sort((a, b) => a - b));
  step('batch: paired results and smallest format for each target');
  const targetWidths = async () => (await page.fn(() => Array.from(document.querySelectorAll('.preview-size-bar button')).map(el => Number(el.textContent.match(/\d+/)?.[0])))).sort((a, b) => a - b);
  const expectedWidths = [...preset.widths].sort((a, b) => a - b);

  step('batch: shared ready-result width defaults to all, with individual override');
  const resultScope = label => page.clickText(label, 'document.querySelector(".result-size-scope")');
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('.result-size-scope button'))
    .find(el => el.getAttribute('aria-pressed') === 'true')?.textContent.trim()), 'Для всей очереди');
  const chooseReadyWidth = async width => page.clickExpression(
    `Array.from(document.querySelectorAll('.preview-size-bar button')).find(el => el.textContent.trim() === "${width}px")`);
  const activeReadyWidth = () => page.fn(() => Number(
    document.querySelector('.preview-size-bar button[aria-pressed="true"]')?.textContent.match(/\d+/)?.[0]));
  const smallReadyWidth = expectedWidths[0], largeReadyWidth = expectedWidths[1];
  const toggleReadyPhoto = index => page.clickExpression(
    `document.querySelectorAll('.results .result-photo-select')[${index}]`);
  step('batch: hide result scope for just one selected ready photo');
  await toggleReadyPhoto(1);
  await toggleReadyPhoto(2);
  assert.equal(await page.fn(() => document.querySelectorAll('.result-size-scope button').length), 0,
    'one selected photo hides scope despite two ready sizes');
  assert.deepEqual(await targetWidths(), expectedWidths, 'two choices remain for the single ready photo');
  await chooseReadyWidth(smallReadyWidth);
  assert.equal(await activeReadyWidth(), smallReadyWidth, 'single ready photo can change its preview size');
  assert.equal(await page.fn(() => document.querySelector('.result-download-button')?.textContent.includes('3 файлов')), false,
    'only one checked photo contributes to download');
  await toggleReadyPhoto(1);
  assert.equal(await page.fn(() => document.querySelectorAll('.result-size-scope button').length), 2,
    'two selected ready photos restore scope with two common sizes');
  assert.equal(await page.fn(() => document.querySelector('.result-size-scope button[aria-pressed="true"]')?.textContent.trim()),
    'Для всей очереди', 'all is the initial result mode');
  await toggleReadyPhoto(2);
  await chooseReadyWidth(smallReadyWidth);
  for (let index = 0; index < 3; index++) {
    await photo(index);
    assert.equal(await activeReadyWidth(), smallReadyWidth, `photo ${index + 1} inherits shared ready width`);
    assert.equal(await page.fn(() => document.querySelectorAll('.format-result-row input:checked').length), 1);
  }
  assert.match(await page.fn(() => document.querySelector('.result-download-button')?.textContent), /Скачать 3 файлов/i);
  await resultScope('По отдельности');
  await photo(1);
  await chooseReadyWidth(largeReadyWidth);
  assert.equal(await activeReadyWidth(), largeReadyWidth);
  await photo(0); assert.equal(await activeReadyWidth(), smallReadyWidth, 'photo 1 retains its own width');
  await photo(2); assert.equal(await activeReadyWidth(), smallReadyWidth, 'photo 3 retains its own width');
  await photo(1); assert.equal(await activeReadyWidth(), largeReadyWidth, 'photo 2 retains independent width');
  await resultScope('Для всей очереди');
  for (let index = 0; index < 3; index++) {
    await photo(index);
    assert.equal(await activeReadyWidth(), largeReadyWidth, 'switching back to all syncs ready widths');
  }
  await photo(0);
  await resultScope('По отдельности');
  assert.equal(await page.fn(() => window.__optimaSmokeWorkers.flatMap(worker => worker.sent).filter(message => message.kind === 'encode').length),
    6, 'changing ready width never re-encodes files');
  for (let index = 0; index < 3; index++) {
    await photo(index);
    await page.wait(() => document.querySelectorAll('.preview-size-bar button').length === 2, 'paired result sizes');
    assert.deepEqual(await targetWidths(), expectedWidths, `photo ${index + 1} retains both targets`);
    assert.equal(await page.fn(() => document.querySelector('.result-quality')?.textContent), 'Q80');
  }
  const target = async index => {
    await page.clickExpression(`document.querySelectorAll('.preview-size-bar button')[${index}]`);
    assert.deepEqual(await targetWidths(), expectedWidths, 'target switch preserves the pair');
  };
  const selection = () => page.fn(() => Array.from(document.querySelectorAll('.format-result-row')).map(row => ({
    format: row.querySelector('span strong')?.textContent, checked: row.querySelector('input')?.checked,
  })));
  const checkSmallest = async () => {
    const auto = await selection();
    assert.equal(auto.filter(row => row.checked).length, 1);
    const sizes = {};
    for (const format of ['AVIF', 'WEBP']) {
      const row = `Array.from(document.querySelectorAll('.format-result-row')).find(row => row.querySelector('span strong')?.textContent === '${format}')`;
      await page.clickExpression(row);
      await page.clickExpression(row);
      sizes[format] = await page.fn(async () => (await (await fetch(document.querySelector('.compare img').src)).blob()).size);
    }
    assert.ok(sizes[auto.find(row => row.checked).format] <= Math.min(sizes.AVIF, sizes.WEBP), 'automatic choice has smallest actual Blob');
  };
  await target(0); await checkSmallest(); await target(1); await checkSmallest(); await target(0); await checkSmallest();
  await target(1); await target(0);
  const beforeManual = await selection();
  const other = beforeManual.find(row => !row.checked).format;
  await page.clickExpression(`Array.from(document.querySelectorAll('.format-result-row')).find(row => row.querySelector('span strong')?.textContent === '${other}')`);
  assert.equal((await selection()).find(row => row.format === other).checked, true, 'manual override persists on target');
  await target(1); await target(0); await checkSmallest();
  step('batch: scope switch alone and stale result');
  await photo(1); await scope('По отдельности');
  await page.clickExpression(`document.querySelector('input[name="profile"][value="${preset.value}"]').closest('label')`);
  await page.click('[data-quality-tier="q80"]');
  const afterIndividual = await state();
  assert.equal(afterIndividual.ctas.length, 0, 'matching individual settings are current');
  await scope('Для всей очереди'); assert.equal((await state()).ctas.length, 0, 'scope switch does not stale batch');
  await scope('По отдельности'); assert.deepEqual((await state()).ctas, afterIndividual.ctas, 'scope switch does not stale individual');
  await page.click('[data-quality-tier="q85"]');
  current = await state(); assert.equal(current.ctas.length, 1); assert.match(current.ctas[0], /Оптимизировать фото 2/i);
  assert.deepEqual(await targetWidths(), expectedWidths, 'committed result survives changed settings');
  page.healthy();
  return { images: 3, cropWidths, commonLimit: Math.min(...cropWidths), targets: expectedWidths, quality: 80, workerRequests: sent.length };
}

async function editorScenario(page) {
  await page.navigate('/html-content-editor/');
  await page.wait(() => Boolean(document.querySelector('#block-1-fragment-1')), 'Editor code input');
  await checkFooterAndBanner(page, 'editor');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'Editor necessary choice');
  await checkFooterSettings(page);
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('label,button,h2,h3')).some(el => /^(Проект|Проекты|Сохранить проект|Восстановить проект)$/i.test(el.textContent.trim()))), false);
  const actions = block => `[role="group"][aria-labelledby="block-${block}-code-actions-label"]`;
  const clickAction = (block, text) => page.clickText(text, 'document.querySelector(' + JSON.stringify(actions(block)) + ')');
  const copyLabel = 'СКОПИРОВАТЬ КОД БЛОКА';
  async function actionState(block, copyEnabled, resetEnabled, lock = null, modal = false) {
    const state = await page.fn(selector => {
      const group = document.querySelector(selector);
      const buttons = [...group.querySelectorAll('button:not([data-copy-lock])')];
      const lockButton = group.querySelector('[data-copy-lock]');
      return {
        label: group.querySelector('strong').textContent,
        buttons: buttons.map(button => ({ label: button.textContent.trim(), enabled: !button.disabled })),
        lock: lockButton ? { locked: lockButton.getAttribute('aria-pressed') === 'true',
          enabled: !lockButton.disabled, label: lockButton.getAttribute('aria-label') } : null,
      };
    }, actions(block));
    assert.deepEqual(state, { label: 'Блок ' + block, buttons: [
      { label: copyLabel, enabled: copyEnabled }, { label: 'Сбросить', enabled: resetEnabled },
    ], lock: lock === null ? null : { locked: lock, enabled: !modal,
      label: lock ? 'Разрешить повторное копирование' : 'Заблокировать копирование' } });
  }
  const feedback = block => page.fn(selector => document.querySelector(selector + ' [role="status"]').textContent, actions(block));
  const copyDialog = 'dialog[aria-labelledby="copy-success-title"]';
  const closeCopyDialog = async block => {
    await page.wait(() => Boolean(document.querySelector('dialog[aria-labelledby="copy-success-title"]:modal')), 'Successful Clipboard API opens modal');
    await actionState(block, false, true, true, true);
    await page.click(copyDialog + ' button[aria-label="Закрыть подтверждение копирования"]');
    await page.wait(() => !document.querySelector('dialog[aria-labelledby="copy-success-title"]'), 'Copy dialog closes explicitly');
    await actionState(block, false, true, true);
  };
  await page.wait(() => Boolean(document.querySelector('[aria-labelledby="block-1-code-actions-label"]')), 'Preview code actions rendered');
  await actionState(1, false, false);

  const fixture = await readFile('tests/fixtures/html-content-editor/responsive-slider.html', 'utf8');
  const article = fixture.match(/<article\b[\s\S]*?<\/article>/)?.[0];
  assert.ok(article?.includes('<h2>Sample card one</h2>'), 'Existing synthetic fixture structure');
  const [portrait, landscape, square] = await page.fn(() => {
    const canvas = document.createElement('canvas');
    return [[3, 5], [5, 3], [4, 4]].map(([width, height]) => {
      canvas.width = width;
      canvas.height = height;
      return canvas.toDataURL('image/png');
    });
  });
  const broken = 'data:image/png;base64,AAAA';
  const video = 'data:video/mp4;base64,AAAA';
  const source = '<!-- smoke-preserve -->\n<section id="smoke-block">' + article +
    '<a href="/privacy/">Smoke link</a><p id="smoke-typography">В <em>лесу</em></p>' +
    '<p id="smoke-dynamic">Ожидание</p><pre id="smoke-pre">На берегу</pre>' +
    '<picture><source media="(max-width: 640px)" srcset="/favicon.svg"><img alt="Smoke portrait" src="' + portrait + '"></picture>' +
    '<div style="--sample-preview-desktop:url(/favicon.svg); background-image:url(' + landscape + ')"></div>' +
    '<img alt="Smoke broken image" src="' + broken + '"><video src="' + video + '" poster="' + square + '"></video>' +
    '<video><source src="/favicon.ico" type="video/mp4"></video></section>' +
    '<script>(()=>{const target=document.querySelector("#smoke-dynamic");target.dataset.smokeScript="registered";' +
    'window.addEventListener("load",()=>{target.dataset.smokeScript="load";setTimeout(()=>{' +
    'const node=Array.from(target.childNodes).find(child=>child.nodeType===Node.TEXT_NODE&&child.data==="Ожидание");' +
    'if(!node)throw new Error("Smoke dynamic text node Ожидание not found");' +
    'node.data="Дом с камином";target.dataset.smokeScript="text-written";},50);},{once:true});})();</script>';
  step('load existing synthetic HTML fixture through UI');
  await page.fill('#block-1-fragment-1', source);
  await page.clickText('Загрузить код', 'document.querySelector("section[aria-label=\\"Загрузка кода\\"]")');
  await page.wait(() => Boolean(document.querySelector(':is(input,textarea)[aria-label="Заголовок"]')), 'Content heading input');
  const headingSelector = ':is(input,textarea)[aria-label="Заголовок"]';
  await actionState(1, false, false);
  await page.fill(headingSelector, 'Sample card one');
  await actionState(1, false, false);
  await page.fill(headingSelector, 'Smoke updated heading');
  await actionState(1, true, true);
  step('verify edited text inside real sandboxed Preview');
  const previewChecks = [
    { field: 'heading', name: 'Preview edited heading', expected: 'Smoke updated heading' },
    { field: 'typography', name: 'Preview typography across inline boundary', expected: 'В\u00a0лесу' },
    { field: 'dynamicText', name: 'Preview dynamic text typography', expected: 'Дом с\u00a0камином' },
    { field: 'preformatted', name: 'Preview PRE exclusion', expected: 'На берегу' },
  ];
  const previewFailures = [];
  for (const { field, name, expected } of previewChecks) {
    let frame;
    let iframe;
    try {
      await until(async () => {
        frame = await page.frameHeading();
        iframe = page.lastPreview;
        return frame?.[field] === expected && (field !== 'dynamicText' || frame.dynamicScript === 'text-written');
      }, name);
    } catch (error) {
      previewFailures.push({ name, error: brief(error) });
    }
    console.log('PREVIEW_CHECK ' + JSON.stringify({
      name, expected, actual: frame?.[field] ?? null, exists: frame?.[field] !== undefined,
      status: previewFailures.some(failure => failure.name === name) ? 'FAIL' : 'PASS',
      iframe: { frameId: iframe?.owner?.frameId, readyState: frame?.readyState ?? null,
        attached: Boolean(frame), state: iframe?.state, error: iframe?.error },
      ...(field === 'dynamicText' ? { script: frame?.dynamicScript ?? null } : {}),
    }));
  }
  assert.deepEqual(previewFailures, [], 'Preview browser checks must all pass');
  for (const expected of ['Вертикальное', 'Горизонтальное', 'Квадратное', 'Предпросмотр недоступен · Размер неизвестен']) {
    await until(async () => await page.fn((label) => {
      const thumbs = Array.from(document.querySelectorAll('[data-content-scroll] [data-media-preview]'));
      for (const thumb of thumbs) {
        if (thumb.dataset.mediaPreview === 'loading') {
          thumb.scrollIntoView({ block: 'nearest' });
          break;
        }
      }
      return thumbs.some(thumb => thumb.textContent.includes(label));
    }, expected), 'Content thumbnail ' + expected);
  }
  assert.equal(await page.fn(() => Array.from(document.querySelectorAll('[data-content-scroll] [data-media-preview]'))
    .some(thumb => thumb.textContent.includes('Предпросмотр недоступен') &&
      thumb.querySelector('[aria-hidden="true"]')?.textContent === '▶' && !thumb.querySelector('video,iframe,img'))), true,
  'Video without a poster has a placeholder');
  assert.equal(await page.fn((source, poster) => Array.from(document.querySelectorAll('[data-content-scroll] input'))
    .filter(input => input.value === source).some(input =>
      input.parentElement.querySelector('[data-media-preview] img')?.getAttribute('src') === poster), video, square), true,
  'Content shows the video poster as an image');
  assert.equal(await page.fn(() => {
    const content = document.querySelector('[data-content-scroll]');
    return getComputedStyle(content).overflowY === 'auto' && parseFloat(getComputedStyle(content).maxHeight) >= innerHeight - 132;
  }), true, 'Content uses the viewport while retaining inner scrolling');
  for (const width of [390, 1440]) {
    await page.clickExpression('Array.from(document.querySelectorAll("[aria-label=\\"Размер предпросмотра\\"] button")).find(el => el.querySelector("small")?.textContent === ' + JSON.stringify(String(width)) + ')');
    await until(async () => {
      const preview = await page.frameHeading();
      const correctImage = width === 390 ? preview?.imageUrl?.endsWith('/favicon.svg') : preview?.imageUrl === portrait;
      return preview?.width === width && preview.heading === 'Smoke updated heading' && !preview.overflow && correctImage;
    }, 'Preview width ' + width + ' without horizontal overflow');
    assert.equal(await page.fn(() => document.documentElement.scrollWidth <= innerWidth + 2), true, 'Editor page has no horizontal overflow');
  }
  step('measure placement of code actions below the main Preview and above the video gallery');
  const actionWidths = [390, 479, 480, 639, 640, 959, 960, 1199, 1200, 1439, 1440, 1919, 1920, 2559, 2560];
  for (const width of actionWidths) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    const geometry = await page.fn(async selector => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const group = document.querySelector(selector);
      const strip = group.parentElement;
      const stage = strip.previousElementSibling;
      const panel = strip.parentElement;
      const gallery = document.querySelector('section[aria-label="Предпросмотр видео"]');
      const content = document.querySelector('[data-content-scroll]');
      const bounds = group.getBoundingClientRect();
      const stageBounds = stage.getBoundingClientRect();
      return {
        width: innerWidth,
        belowPreview: Boolean(stage.querySelector('iframe[sandbox="allow-scripts"]')) && stageBounds.bottom <= bounds.top + 1,
        aboveGallery: Boolean(gallery && gallery === panel.nextElementSibling &&
          strip.getBoundingClientRect().bottom <= gallery.getBoundingClientRect().top + 1),
        visibleButtonsFit: [...group.querySelectorAll('button')].every(button => {
          const rect = button.getBoundingClientRect();
          return rect.height >= 44 && rect.left >= bounds.left && rect.right <= bounds.right;
        }),
        copyCount: [...document.querySelectorAll('button')].filter(button => button.textContent.trim() === 'СКОПИРОВАТЬ КОД БЛОКА').length,
        resetCount: [...document.querySelectorAll('button')].filter(button => button.textContent.trim() === 'Сбросить').length,
        position: getComputedStyle(panel.parentElement).position,
        contentScroll: getComputedStyle(content).overflowY,
        pageFits: document.documentElement.scrollWidth <= innerWidth + 2,
      };
    }, actions(1));
    assert.deepEqual(geometry, {
      width, belowPreview: true, aboveGallery: true, visibleButtonsFit: true, copyCount: 1, resetCount: 1,
      position: width >= 960 ? 'sticky' : 'static', contentScroll: 'auto', pageFits: true,
    }, 'Preview code actions at ' + width + ' px');
  }
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.click('section[aria-label="Предпросмотр видео"] button[aria-label="Открыть видео 1"]');
  await page.wait(() => Boolean(document.querySelector('[role="dialog"][aria-label="Предпросмотр видео"]')), 'Video gallery opens its modal');
  await page.clickText('Закрыть', 'document.querySelector(' + JSON.stringify('[role="dialog"][aria-label="Предпросмотр видео"]') + ')');
  await page.wait(() => !document.querySelector('[role="dialog"][aria-label="Предпросмотр видео"]'), 'Video modal closes');

  step('copy edited block and read native clipboard');
  await protocol.send('Browser.grantPermissions', {
    browserContextId: page.context, origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  await page.fn(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true, value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')),
  }));
  await clickAction(1, copyLabel);
  await until(async () => (await feedback(1)) === 'Не удалось скопировать код.', 'Rejected Clipboard API has no success confirmation');
  assert.equal(await page.fn(selector => Boolean(document.querySelector(selector)), copyDialog), false);
  await actionState(1, true, true);
  await page.fn(() => { delete navigator.clipboard.writeText; });
  await clickAction(1, copyLabel);
  await page.wait(() => Boolean(document.querySelector('dialog[aria-labelledby="copy-success-title"]:modal')), 'Successful copy displays a modal');
  await actionState(1, false, true, true, true);
  await delay(2200);
  assert.deepEqual(await page.fn(selector => {
    const dialog = document.querySelector(selector);
    const rect = dialog.getBoundingClientRect();
    return { count: document.querySelectorAll(selector).length, title: dialog.querySelector('h2').textContent,
      description: dialog.querySelector('p').textContent,
      titleLines: [...dialog.querySelectorAll('h2 > span')].map(line => ({
        text: line.textContent, block: getComputedStyle(line).display === 'block',
        singleLine: line.getBoundingClientRect().height <= parseFloat(getComputedStyle(line).lineHeight) + 1,
      })),
      // Layout viewport excludes the reserved vertical scrollbar gutter.
      centered: Math.abs(rect.x + rect.width / 2 - document.documentElement.clientWidth / 2) <= 2 &&
        Math.abs(rect.y + rect.height / 2 - document.documentElement.clientHeight / 2) <= 2,
      compact: rect.width <= 420 && rect.width < innerWidth };
  }, copyDialog), { count: 1, title: 'Ваш изменённый код скопирован в буфер обмена.',
    description: 'Перейдите на страницу редактора сайта и вставьте код в нужный блок.',
    titleLines: [{ text: 'Ваш изменённый код', block: true, singleLine: true },
      { text: 'скопирован в буфер обмена.', block: true, singleLine: true }],
    centered: true, compact: true });
  await closeCopyDialog(1);
  const copied = await until(async () => {
    const text = await page.evaluate('navigator.clipboard.readText()');
    return text.includes('Smoke updated heading') ? text : null;
  }, 'clipboard contains exported heading');
  assert.ok(copied === source.replace('Sample card one', 'Smoke updated heading'),
    'Copied HTML preserves all unchanged source; actual length=' + copied.length);
  assert.ok(!/data-tinymods|installPreview|preview-controls/.test(copied), 'Export contains no Preview service controls');
  step('unlock and recopy unchanged code without changing Preview');
  const lockSelector = actions(1) + ' [data-copy-lock]';
  await page.fn(() => { window.__copyLockPreview = document.querySelector('iframe[title="Предпросмотр HTML-блоков"]'); });
  await page.click(lockSelector);
  await actionState(1, true, true, false);
  await page.click(lockSelector);
  await actionState(1, false, true, true);
  await page.click(lockSelector);
  await actionState(1, true, true, false);
  assert.equal(await page.fn(selector => document.querySelector(selector).value, headingSelector), 'Smoke updated heading');
  assert.equal(await page.fn(() => document.querySelector('iframe[title="Предпросмотр HTML-блоков"]') === window.__copyLockPreview), true,
    'Unlocking and relocking must not recreate Preview');
  await page.evaluate('navigator.clipboard.writeText("clipboard overwritten")');
  await clickAction(1, copyLabel);
  await closeCopyDialog(1);
  assert.equal(await page.evaluate('navigator.clipboard.readText()'), copied, 'Repeat copy restores the exact same HTML');
  await page.fn(() => { delete window.__copyLockPreview; });
  await checkHelp(page, { selector: headingSelector, value: 'Smoke updated heading' });
  const canonical = await page.fn(() => document.querySelector('link[rel="canonical"]')?.href);
  assert.match(canonical, /^https:\/\/tinymods\.ru\/html-content-editor\/?$/);
  step('test edited media, reset and copy per block');
  await actionState(1, false, true, true);
  await page.fill(headingSelector, 'Smoke edited again');
  await actionState(1, true, true);
  assert.equal(await feedback(1), '', 'Editing clears the previous copy feedback');

  await page.clickText('+ ДОБАВИТЬ БЛОК');
  const webp = await page.fn(() => document.createElement('canvas').toDataURL('image/webp'));
  assert.ok(webp.startsWith('data:image/webp;'));
  const secondSource = '<!-- second --><section><h2>Second block</h2><img src="' + webp + '" alt="Smoke ALT"></section>';
  const secondInput = '#block-2-fragment-1';
  await page.fill(secondInput, secondSource);
  await page.clickText('Загрузить код', 'document.querySelector(' + JSON.stringify(secondInput) + ').parentElement');
  const secondImage = '[data-content-scroll] input[id^="block-2-image-"][id$="-src"]';
  await page.wait(() => Boolean(document.querySelector('input[id^="alt-image-"]')), 'Second block ALT field');
  await actionState(2, false, false);
  await page.fill('input[id^="alt-image-"]', 'Changed ALT');
  await actionState(2, true, true);
  await clickAction(2, copyLabel);
  await until(async () => (await page.evaluate('navigator.clipboard.readText()')) === secondSource.replace('Smoke ALT', 'Changed ALT'), 'Copy targets block 2 only');
  await closeCopyDialog(2);
  await clickAction(2, 'Сбросить');
  await actionState(2, false, false);
  assert.equal(await feedback(2), '', 'Reset clears the previous copy confirmation');
  assert.equal(await page.fn(selector => document.querySelector(selector).value, 'input[id^="alt-image-"]'), 'Smoke ALT');

  await page.fill(secondImage, portrait);
  await actionState(2, true, true);
  await clickAction(2, copyLabel);
  await until(async () => (await page.evaluate('navigator.clipboard.readText()')) === secondSource.replace(webp, portrait), 'Image URL edit exports only the changed URL');
  await closeCopyDialog(2);
  await page.clickExpression('document.querySelector(' + JSON.stringify(secondImage) + ').parentElement.querySelector(' + JSON.stringify('button[aria-label="Очистить медиа"]') + ')');
  await actionState(2, false, true);
  assert.equal(await page.fn(selector => document.querySelector(selector).getAttribute('aria-invalid'), secondImage), 'true');
  await actionState(1, true, true);
  await clickAction(2, 'Сбросить');
  await actionState(2, false, false);
  assert.equal(await page.fn(selector => document.querySelector(selector).value, secondImage), webp);
  assert.equal(await page.fn(selector => document.querySelector(selector).value, headingSelector), 'Smoke edited again', 'Reset block 2 preserves block 1');

  await clickAction(1, 'Сбросить');
  await actionState(1, false, false);
  await until(async () => (await page.frameHeading())?.heading === 'Sample card one', 'Reset restores original heading in Preview');
  await page.clickText('Загрузить другой код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await page.fill('#block-1-fragment-1', '<section id="smoke-block"><h2>В новом блоке</h2></section>');
  await page.clickText('Загрузить код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await until(async () => (await page.frameHeading())?.heading === 'В\u00a0новом блоке', 'Replacement Preview applies typography');
  assert.equal(await page.fn(() => document.querySelector('[data-content-scroll]').querySelector('[data-media-preview]')), null,
    'Replacement clears old media thumbnails in block 1');
  step('replace full formatted heading, Preview, Clipboard, Reset');
  const originalComposite = '<section id="smoke-block"><h1 class="hero-title">Маленькие <span class="accent">инструменты для больших идей</span></h1><p>Другой текст</p></section>';
  const replacement = 'Инструменты для разработчиков';
  await page.clickText('Загрузить другой код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await page.fill('#block-1-fragment-1', originalComposite);
  await page.clickText('Загрузить код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await page.wait(() => Boolean(document.querySelector(':is(input,textarea)[aria-label="Заголовок"]')), 'Composite heading control');
  step('keep the same focused text control across the compact/multiline threshold');
  const compositeSelector = ':is(input,textarea)[aria-label="Заголовок"]';
  // Start with one focus operation, as in fill(); all subsequent text uses CDP input without refocusing.
  await page.fn(selector => {
    const field = document.querySelector(selector);
    field.focus();
    window.__smokeHeadingControl = field;
  }, compositeSelector);
  const assertHeadingFocus = async (expected, caret = expected.length) => {
    assert.deepEqual(await page.fn(selector => {
      const field = document.querySelector(selector);
      return { same: field === window.__smokeHeadingControl, focused: document.activeElement === field,
        value: field?.value, start: field?.selectionStart, end: field?.selectionEnd };
    }, compositeSelector), { same: true, focused: true, value: expected, start: caret, end: caret },
    'Typing retains the original DOM control, focus and caret');
  };
  await page.key('a', 2);
  const longHeading = 'Инструменты '.repeat(8).trim();
  await page.send('Input.insertText', { text: longHeading });
  await assertHeadingFocus(longHeading);
  await page.key('a', 2);
  await page.send('Input.insertText', { text: replacement[0] });
  await assertHeadingFocus(replacement[0]);
  await until(async () => {
    const rendered = await page.evaluatePreview('document.querySelector(".hero-title")?.textContent');
    return rendered?.trim() === replacement[0];
  }, 'Preview updates after the first typed character');
  await assertHeadingFocus(replacement[0]);
  for (let i = 1; i < replacement.length; i++) {
    await page.send('Input.insertText', { text: replacement[i] });
    await assertHeadingFocus(replacement.slice(0, i + 1));
  }
  await page.fn(selector => {
    document.querySelector(selector).setSelectionRange(1, 1);
  }, compositeSelector);
  await page.send('Input.insertText', { text: 'X' });
  await assertHeadingFocus(replacement[0] + 'X' + replacement.slice(1), 2);
  await page.key('a', 2);
  await page.send('Input.insertText', { text: replacement });
  await assertHeadingFocus(replacement);
  await page.key('Tab');
  await page.fn(() => { delete window.__smokeHeadingControl; });
  await actionState(1, true, true);
  assert.equal(await page.fn(() => Boolean(document.querySelector('[data-content-scroll] :is(input,textarea)[aria-label="Заголовок"][aria-invalid="true"]'))),
    false, 'whole title replacement is accepted');
  await until(async () => {
    const rendered = await page.evaluatePreview('document.querySelector(".hero-title")?.textContent');
    return rendered?.replace(/\u00a0/g, ' ').trim() === replacement;
  }, 'New heading is visible in sandbox Preview');
  assert.equal(await page.fn(() => [...document.querySelectorAll('[role="note"]')].some(el =>
    el.textContent.includes('Вся фраза заменена простым текстом'))), true);
  await clickAction(1, copyLabel);
  const expectedCopy = '<section id="smoke-block"><h1 class="hero-title">' + replacement + '</h1><p>Другой текст</p></section>';
  await until(async () => (await page.evaluate('navigator.clipboard.readText()')) === expectedCopy, 'Copied block contains new heading');
  await closeCopyDialog(1);
  await clickAction(1, 'Сбросить');
  await actionState(1, false, false);
  await until(async () => (await page.evaluatePreview('document.querySelector(".hero-title")?.textContent'))?.includes('Маленькие'),
    'Reset restores formatted source');
  page.healthy();
  return { previewWidths: [390, 1440], actionWidths, clipboardCharacters: copied.length, canonical };
}

async function checkTutorialVideo(page) {
  step('instruction video / local poster / play pause ended / nested dialog');
  const trigger = 'nav[aria-label="Сервисы Tinymods"] [aria-label="Справка текущего инструмента"] button:first-child';
  await page.click(trigger);
  await page.wait(() => document.querySelectorAll('[data-instruction-video] > [data-instruction-player]').length === 3, 'All three tutorial videos in instruction');
  assert.equal(await page.fn(() => {
    const tutorials = [...document.querySelectorAll('[data-instruction-video]')];
    const firstHeading = [...document.querySelectorAll('#service-help-panel h3')].find(heading => heading.textContent.startsWith('1.'));
    return tutorials[0].dataset.instructionVideo === 'html-editor' &&
      tutorials[1].dataset.instructionVideo === 'tilda-site-styles' &&
      tutorials[2].dataset.instructionVideo === 'tilda-image-link' &&
      tutorials[1].previousElementSibling?.textContent === 'или в аналогичном поле с CSS-кодом страницы/сайта.' &&
      Boolean(tutorials[0].compareDocumentPosition(firstHeading) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      tutorials.every(tutorial => tutorial.querySelector('svg[data-tutorial-artwork]')?.getAttribute('viewBox') === '0 0 1672 941' &&
        !tutorial.querySelector('video').hasAttribute('src'));
  }), true, 'Tutorials retain their order and all posters are vector');
  const inline = '[data-instruction-video="tilda-image-link"] > [data-instruction-player]';
  const modal = 'dialog[data-instruction-video-dialog][open]';
  await page.fn(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), inline);
  assert.equal(await page.fn(selector => {
    const player = document.querySelector(selector);
    const video = player.querySelector('video');
    const panel = player.parentElement.parentElement;
    return !video.hasAttribute('src') && !video.loop && !video.autoplay &&
      video.getAttribute('poster').endsWith('/help/tilda-image-link-poster.webp') &&
      player.querySelector('svg[data-tutorial-artwork="tilda-image-link"]')?.getAttribute('viewBox') === '0 0 1672 941' &&
      Math.abs(player.querySelector('[data-tutorial-artwork]').getBoundingClientRect().width - video.getBoundingClientRect().width) <= 1 &&
      getComputedStyle(player.querySelector('[data-tutorial-artwork]')).pointerEvents === 'none' &&
      player.getBoundingClientRect().width < panel.clientWidth;
  }, inline), true);
  // Real playback using the existing synthetic clip, without external traffic in CI.
  await page.fn(encoded => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0))], { type: 'video/mp4' }));
    window.__tutorialTestUrl = url;
    window.__tutorialSrcDescriptor = descriptor;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      ...descriptor,
      set(value) {
        if (/tinymods-tilda-tutorial-[123]\.mp4/.test(value)) {
          this.addEventListener('loadedmetadata', () => { this.playbackRate = .25; }, { once: true });
          return descriptor.set.call(this, url);
        }
        return descriptor.set.call(this, value);
      },
    });
  }, smokeClip.toString('base64'));
  const siteStyles = '[data-instruction-video="tilda-site-styles"] > [data-instruction-player]';
  await page.fn(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), siteStyles);
  await page.click(siteStyles + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('[data-instruction-video="tilda-site-styles"] > [data-instruction-player]')?.dataset.playing === 'true', 'Third tutorial plays');
  await page.fn(() => document.querySelector('[data-instruction-video="tilda-site-styles"] > button').click());
  await page.wait(() => Boolean(document.querySelector('dialog[data-instruction-video-dialog]:modal svg[data-tutorial-artwork="tilda-site-styles"]')), 'Third tutorial has its own modal cover');
  assert.equal(await page.fn(() => document.querySelector('[data-instruction-video="tilda-site-styles"] video').paused), true, 'Expanded third tutorial pauses inline video');
  await page.click(modal + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('dialog[data-instruction-video-dialog] [data-instruction-player]')?.dataset.playing === 'true', 'Third modal plays');
  await page.click(modal + ' button[aria-label="Закрыть видео"]');
  await page.wait(() => !document.querySelector('dialog[data-instruction-video-dialog]'), 'Third tutorial modal closes');
  await page.fn(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), inline);
  await page.click(inline + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('[data-instruction-video="tilda-image-link"] > [data-instruction-player]')?.dataset.playing === 'true', 'Tutorial plays on click');
  await page.wait(() => !document.querySelector('[data-instruction-video="tilda-image-link"] > [data-instruction-player] [data-tutorial-artwork]'), 'Inline vector cover is removed on playback');
  await page.fn(selector => document.querySelector(selector + ' button').click(), inline);
  await page.wait(() => document.querySelector('[data-instruction-video="tilda-image-link"] > [data-instruction-player] video')?.paused, 'Tutorial pauses');
  await page.fn(selector => document.querySelector(selector + ' button').click(), inline);
  await page.wait(() => document.querySelector('[data-instruction-video="tilda-image-link"] > [data-instruction-player] video')?.ended, 'Tutorial ends without looping');
  await page.wait(() => Boolean(document.querySelector('[data-instruction-video="tilda-image-link"] > [data-instruction-player] button[aria-label="Воспроизвести видео"]')), 'Play icon returns at end');
  await page.fn(() => document.querySelector('[data-instruction-video="tilda-image-link"] > button').click());
  await page.wait(() => Boolean(document.querySelector('dialog[data-instruction-video-dialog]:modal')), 'Separate centered modal');
  assert.equal(await page.fn(selector => {
    const dialog = document.querySelector(selector);
    const rect = dialog.getBoundingClientRect();
    const video = dialog.querySelector('video').getBoundingClientRect();
    return Math.abs(rect.width - video.width) <= 1 && Math.abs(rect.height - video.height) <= 1 &&
      Math.abs(rect.x + rect.width / 2 - document.documentElement.clientWidth / 2) <= 2 &&
      Math.abs(rect.y + rect.height / 2 - document.documentElement.clientHeight / 2) <= 2 &&
      !dialog.querySelector('video').hasAttribute('src');
  }, modal), true, 'Modal tightly fits video and does not autoplay');
  assert.equal(await page.fn(selector => {
    const dialog = document.querySelector(selector);
    const artwork = dialog.querySelector('svg[data-tutorial-artwork="tilda-image-link"]');
    const video = dialog.querySelector('video');
    const rect = artwork?.getBoundingClientRect();
    const videoRect = video.getBoundingClientRect();
    return artwork?.getAttribute('viewBox') === '0 0 1672 941' &&
      artwork.textContent.includes('Как загрузить изображение') &&
      artwork.textContent.includes('получить ссылку') &&
      Math.abs(rect.width - videoRect.width) <= 1 &&
      Math.abs(rect.height - videoRect.height) <= 1 &&
      getComputedStyle(artwork).pointerEvents === 'none';
  }, modal), true, 'Large dialog cover is vector artwork covering the whole video');
  await page.click(modal + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('dialog[data-instruction-video-dialog] [data-instruction-player]')?.dataset.playing === 'true', 'Modal video plays');
  await page.wait(() => !document.querySelector('dialog[data-instruction-video-dialog] [data-tutorial-artwork]'), 'Vector cover is removed on playback');
  await page.click(modal + ' button[aria-label="Закрыть видео"]');
  await page.wait(() => !document.querySelector('dialog[data-instruction-video-dialog]'), 'Video modal closes');
  assert.equal(await page.fn(() => Boolean(document.querySelector('#service-help-panel:modal'))), true, 'Instruction remains open');
  const intro = '[data-instruction-video="html-editor"] > [data-instruction-player]';
  await page.fn(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), intro);
  await page.click(intro + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('[data-instruction-video="html-editor"] > [data-instruction-player]')?.dataset.playing === 'true', 'Intro video plays');
  await page.fn(() => document.querySelector('[data-instruction-video="html-editor"] > button').click());
  await page.wait(() => Boolean(document.querySelector('dialog[data-instruction-video-dialog]:modal svg[data-tutorial-artwork="html-editor"]')), 'Intro opens its own vector poster in modal');
  assert.equal(await page.fn(() => document.querySelector('[data-instruction-video="html-editor"] video').paused), true, 'Opening enlarged intro pauses inline video');
  await page.click(modal + ' button[aria-label="Воспроизвести видео"]');
  await page.wait(() => document.querySelector('dialog[data-instruction-video-dialog] [data-instruction-player]')?.dataset.playing === 'true', 'Enlarged intro video plays');
  await page.click(modal + ' button[aria-label="Закрыть видео"]');
  await page.wait(() => !document.querySelector('dialog[data-instruction-video-dialog]'), 'Intro modal closes');
  await page.fn(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'src', window.__tutorialSrcDescriptor);
    URL.revokeObjectURL(window.__tutorialTestUrl);
    delete window.__tutorialSrcDescriptor;
    delete window.__tutorialTestUrl;
  });
  await page.click('#service-help-panel button[aria-label="Закрыть справку"]');
  await page.wait(() => !document.querySelector('#service-help-panel'), 'Instruction closes');
}

async function checkServiceNavigationGeometry(page, theme) {
  step('centered service navigation / ' + theme);
  for (const width of [320, 360, 390, 479, 480, 640, 960, 1199, 1200, 1440, 1920, 2560]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    const layout = await page.fn(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const nav = document.querySelector('nav[aria-label="Сервисы Tinymods"]');
      const brand = nav.children[0], scroller = nav.children[1], help = nav.children[2];
      const links = [...scroller.querySelectorAll('a')];
      const active = links.find(link => link.getAttribute('aria-current') === 'page');
      const inactive = links.find(link => link !== active);
      const n = nav.getBoundingClientRect(), a = links[0].getBoundingClientRect(), b = links.at(-1).getBoundingClientRect();
      const style = element => getComputedStyle(element);
      const overlap = (x, y) => x.left < y.right - 1 && x.right > y.left + 1 && x.top < y.bottom - 1 && x.bottom > y.top + 1;
      const h = help.getBoundingClientRect(), logo = brand.getBoundingClientRect();
      return {
        theme: nav.dataset.uiTheme,
        fullWidth: Math.abs(n.width - document.documentElement.clientWidth) <= 2,
        centered: Math.abs((a.left + b.right) / 2 - (n.left + n.right) / 2) <= 2,
        fits: scroller.scrollWidth <= scroller.clientWidth + 1 && a.left >= n.left && b.right <= n.right &&
          h.left >= n.left && h.right <= n.right && logo.left >= n.left && logo.right <= n.right,
        noOverlap: !overlap(logo,h) && !overlap(logo,a) && !overlap(logo,b) && !overlap(h,a) && !overlap(h,b),
        flat: [nav, ...links].every(element => style(element).backgroundImage === 'none'),
        samePalette: style(active).color === style(inactive).color &&
          style(active).getPropertyValue('--ui-accent').trim() === style(inactive).getPropertyValue('--ui-accent').trim(),
        distinguishable: style(active).backgroundColor !== style(inactive).backgroundColor,
        marker: links.reduce((count, link) => count + link.querySelectorAll('[aria-hidden="true"]').length, 0) === 1 &&
          Boolean(active.querySelector('[aria-hidden="true"]')),
      };
    });
    assert.deepEqual(layout, { theme, fullWidth: true, centered: true, fits: true, noOverlap: true,
      flat: true, samePalette: true, distinguishable: true, marker: true }, 'Navigation at ' + width + 'px');
  }
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
}

async function shellScenario(page) {
  await page.navigate('/');
  await page.wait(() => Boolean(document.querySelector('.dropzone')), 'Optimizer hydrated');
  await page.wait(() => Boolean(document.querySelector('.cookie-consent')), 'fresh Shell consent UI');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'Shell banner dismissed');
  await checkServiceNavigationGeometry(page, 'optima');
  await page.click('nav[aria-label="Сервисы Tinymods"] a[href^="/html-content-editor"]');
  await page.wait(() => location.pathname.replace(/\/$/, '') === '/html-content-editor' &&
    Boolean(document.querySelector('#block-1-fragment-1')), 'client navigation to Editor');
  await checkServiceNavigationGeometry(page, 'editor');
  await checkHelp(page);
  await checkTutorialVideo(page);
  await page.click('nav[aria-label="Сервисы Tinymods"] a[href="/"]:not([aria-label])');
  await page.wait(() => location.pathname === '/' && Boolean(document.querySelector('.dropzone')), 'client navigation back to Optimizer');
  await checkHelp(page);
  page.healthy();
  return { transitions: 2, helpOnBothServices: true };
}

async function consentScenario(page) {
  await page.navigate('/privacy/');
  await page.wait(() => Boolean(document.querySelector('.cookie-consent')), 'first visit consent banner');
  await page.click('h1');
  assert.equal(page.external.length, 0, 'No analytic request attempts before consent');
  step('necessary only');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'necessary choice closes banner');
  await page.click('h1');
  assert.equal(page.external.length, 0, 'No analytic attempts after refusal');
  step('grant with locally fulfilled probe SDK');
  page.phase = 'grant';
  await page.click('.cookie-settings-button');
  await page.clickText('Разрешить аналитику', 'document.querySelector(".cookie-consent")');
  await page.wait(() => window.__optimaSmokeAnalytics?.init === 1, 'probe init after grant');
  await until(() => page.external.some(r => r.url.endsWith('/__optima_smoke_probe__') && r.outcome === 'cancelled-before-send'), 'probe attempt observed and cancelled');
  step('withdraw through UI; subsequent probe requests must stop');
  await page.click('.cookie-settings-button');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => window.__optimaSmokeAnalytics?.destruct === 1, 'destruct called on withdrawal');
  const expectedAttempts = await page.fn(() => window.__optimaSmokeAnalytics.probeAttempts);
  await until(() => page.external.filter(r => r.url.endsWith('/__optima_smoke_probe__')).length === expectedAttempts &&
    page.external.every(r => r.outcome !== 'paused'), 'all initiated pre-withdrawal requests intercepted');
  page.phase = 'after-withdrawal';
  const before = page.external.length;
  for (let i = 0; i < 3; i++) {
    await page.click('.cookie-settings-button');
    await page.click('.cookie-consent-close');
  }
  await delay(500); // Bounded observation window for the synchronous controlled probe.
  assert.equal(page.external.length, before, 'No new attempts after probe destruct; cancelled requests are NOT treated as absent attempts');
  assert.equal(page.external.filter(r => r.outcome === 'fulfilled-locally').length, 1, 'One local SDK fulfillment');
  assert.ok(page.external.every(r => ['fulfilled-locally', 'cancelled-before-send'].includes(r.outcome)), 'No external request continued');
  const cancelled = page.external.filter(r => r.outcome === 'cancelled-before-send').length;
  page.healthy();
  return { sdk: 'controlled local probe, NOT real Yandex SDK', attempts: page.external.length,
    fulfilledLocally: 1, cancelledBeforeSend: cancelled, continuedExternally: 0, attemptsAfterWithdrawal: 0 };
}

async function runCase(name, body, options = {}) {
  const before = Date.now();
  let page;
  try {
    page = await newPage(options);
    const details = await body(page);
    results.push({ name, status: 'PASS', milliseconds: Date.now() - before, details });
  } catch (error) {
    const diagnostics = { step: activeStep, error: brief(error), click: page?.lastClickDiagnostics ?? null, consoleErrors: page?.errors ?? [],
      localNetworkErrors: page?.failures ?? [], interceptionErrors: page?.protocolErrors ?? [],
      ui: page ? await page.diagnostics().catch(error => ({ error: brief(error) })) : null };
    results.push({ name, status: 'FAIL', diagnostics });
    console.error('FAIL ' + name + ': ' + JSON.stringify(diagnostics));
    if (page?.lastClickDiagnostics) {
      const safe = JSON.stringify({ scenario: name, step: activeStep, error: brief(error), click: page.lastClickDiagnostics });
      console.error('::error title=Browser click diagnostic::' + safe.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A'));
    }
  } finally {
    if (page) await page.dispose().catch(error => {
      results.push({ name: name + ' context cleanup', status: 'FAIL', diagnostics: { error: brief(error) } });
    });
  }
}

const smokeMediaRequests = [];
const smokeImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSFcAAAAASUVORK5CYII=', 'base64');
// A synthetic 32×24 H.264 clip with its index at the start, generated using a solid-color FFmpeg input.
const smokeClip = Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMybW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAZAAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAl10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAZAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAYAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAGQAAAAAAABAAAAAAHVbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAEABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABgG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUBzdGJsAAAAuHN0c2QAAAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAGABIAAAASAAAAAAAAAABFUxhdmM2Mi4xMS4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAK/+EAF2dCwAraJflwEQAAAwABAAADABQPEiagAQAEaM4PyAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAADLwAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAEAAAEAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAEAAAAAQAAACRzdHN6AAAAAAAAAAAAAAAEAAACcQAAAAkAAAAJAAAACQAAABRzdGNvAAAAAAAAAAEAAANiAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2Mi4zLjEwMAAAAAhmcmVlAAAClG1kYXQAAAJUBgX//1DcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MSBkZWJsb2NrPTA6MDowIGFuYWx5c2U9MDowIG1lPWRpYSBzdWJtZT0wIHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTAgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0wIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PTAgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTAgaW50cmFfcmVmcmVzaD0wIHJjPWNyZiBtYnRyZWU9MCBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0wAIAAAAAVZYiEOhGKAAIxccAAQ8o4AAgFyddeAAAABUGaIDKLAAAABUGaQDaLAAAABUGaYDaL', 'base64');
const smokeMovie = Buffer.alloc(768 * 1024);
smokeClip.copy(smokeMovie);
smokeMovie.writeUInt32BE(smokeMovie.length - smokeClip.length, smokeClip.length);
smokeMovie.write('free', smokeClip.length + 4);

function serveSmokeMedia(path, request, response) {
  if (!path.startsWith('/__smoke_media/')) return false;
  const range = request.headers.range ?? null;
  smokeMediaRequests.push({ path, method: request.method, range });
  if (path.endsWith('/image.png')) {
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': smokeImage.length });
    response.end(request.method === 'HEAD' ? undefined : smokeImage);
  } else if (path.endsWith('/movie.mp4')) {
    const match = range?.match(/^bytes=0-(\d+)$/);
    if (!match) {
      response.writeHead(400).end();
    } else {
      const end = Number(match[1]);
      assert.ok(end >= 0 && end < smokeMovie.length - 1);
      response.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': end + 1,
        'Content-Range': 'bytes 0-' + end + '/' + smokeMovie.length });
      response.end(smokeMovie.subarray(0, end + 1));
    }
  } else {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Provider download page</p>');
  }
  return true;
}

async function editorMediaScenario(page) {
  await page.navigate('/html-content-editor/');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'Media editor consent dismissed');
  const location = origin + '/__smoke_media/';
  const image = location + 'image.png';
  await page.fn(source => {
    const original = performance.getEntriesByName.bind(performance);
    performance.getEntriesByName = (name, type) => name === source ? [] : original(name, type);
  }, image);
  const source = '<section><h2>Synthetic media</h2><img src="' + image + '"><img src="' + image + '">' +
    '<video preload="none" src="' + location + 'movie.mp4"></video>' +
    '<video preload="none" src="' + location + 'posted.mp4" poster="' + image + '"></video>' +
    '<video preload="none" src="' + location + 'provider.mp4"></video></section>';
  await page.fill('#block-1-fragment-1', source);
  await page.clickText('Загрузить код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await until(() => page.fn((source, bytes) => {
    const previews = [...document.querySelectorAll('[data-content-scroll] [data-media-preview]')]
      .filter(element => element.querySelector('img')?.getAttribute('src') === source);
    for (const preview of previews) {
      if (preview.dataset.mediaPreview === 'loading') preview.scrollIntoView({ block: 'nearest' });
    }
    return previews.filter(preview => preview.textContent.includes(bytes + ' B') &&
      preview.textContent.includes('1 × 1 px')).length >= 2;
  }, image, smokeImage.length), 'Image size, dimensions and shared HEAD in Content');
  assert.equal(smokeMediaRequests.filter(request => request.path.endsWith('/image.png') && request.method === 'HEAD').length, 1);

  const gallery = 'section[aria-label="Предпросмотр видео"]';
  await page.wait(() => document.querySelectorAll('section[aria-label="Предпросмотр видео"] button').length === 3, 'Three gallery cards');
  await page.fn(selector => document.querySelector(selector).scrollIntoView({ block: 'center' }), gallery);
  await page.wait(() => {
    const frame = document.querySelector('[aria-label="Открыть видео 1"] [data-video-preview="ready"]');
    const video = frame?.querySelector('video');
    return video?.paused && !video.autoplay && video.videoWidth === 32 && video.videoHeight === 24 &&
      video.src.startsWith('blob:');
  }, 'Ordinary MP4 decodes an editor frame from the bounded response');
  assert.equal(await page.fn(() => {
    const card = document.querySelector('[aria-label="Открыть видео 2"] [data-video-preview="poster"]');
    return Boolean(card?.querySelector('video[poster]:not([src])'));
  }), true, 'Poster avoids loading original video');
  await page.fn(() => document.querySelector('[aria-label="Открыть видео 3"]').scrollIntoView({ block: 'center', inline: 'center' }));
  await page.wait(() => Boolean(document.querySelector('[aria-label="Открыть видео 3"] [data-video-preview="error"] video:not([src])')),
    'Provider page without partial media response shows placeholder');
  assert.deepEqual(smokeMediaRequests.filter(request => request.path.endsWith('/movie.mp4')).map(request => request.range),
    ['bytes=0-0', 'bytes=0-524287']);
  assert.equal(smokeMediaRequests.filter(request => request.path.endsWith('/posted.mp4')).length, 0);
  assert.deepEqual(smokeMediaRequests.filter(request => request.path.endsWith('/provider.mp4')).map(request => request.range), ['bytes=0-0']);
  page.healthy();
  return { imageBytes: smokeImage.length, sharedHeadRequests: 1, partialVideoBytes: 512 * 1024, decodedFrame: '32 × 24', posterAndFallback: true };
}

async function mixedGalleryScenario(page) {
  await page.navigate('/html-content-editor/');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'Consent dismissed');
  const image = origin + '/__smoke_media/image.png';
  const video = origin + '/__smoke_media/posted.mp4';
  const html = '<section class="sample-photo-slider"><div class="sample-photo-slider__container"><div class="sample-photo-slider__viewport"><div class="sample-photo-slider__track">' +
    '<article class="sample-photo-slider__item portrait"><div><img class="video-poster" src="' + image + '" alt=""><video preload="none" poster="' + image + '" data-src="' + video + '"></video></div></article>' +
    Array.from({ length: 10 }, (_, i) => '<article class="sample-photo-slider__item ' + (i % 2 ? 'portrait' : 'landscape') + '"><div><img src="' + image + '" alt="Photo ' + i + '"></div></article>').join('') +
    '</div></div><div class="sample-photo-slider__nav"><button class="sample-button--prev" aria-label="Предыдущая фотография">←</button><button class="sample-button--next" aria-label="Следующая фотография">→</button></div></div></section>' +
    '<style>.sample-photo-slider__viewport{overflow-x:auto;width:100%}.sample-photo-slider__track{display:flex;gap:16px;width:max-content}.sample-photo-slider__item{flex:none;width:360px;height:180px}.sample-photo-slider__item.portrait{width:200px}.sample-photo-slider__item img{width:100%;height:180px;object-fit:cover}.sample-photo-slider__item video{display:none}</style>';
  await page.fill('#block-1-fragment-1', html);
  await page.clickText('Загрузить код', 'document.querySelector("#block-1-fragment-1").parentElement');
  await page.wait(() => document.querySelectorAll('[data-content-scroll] details').length === 11, 'All eleven media slides editable');
  await page.wait(() => document.querySelectorAll('section[aria-label="Предпросмотр видео"] button').length === 1, 'Inline lazy video appears in gallery');
  await page.fn(() => document.querySelector('section[aria-label="Предпросмотр видео"]').scrollIntoView({ block: 'center' }));
  await page.wait(() => Boolean(document.querySelector('section[aria-label="Предпросмотр видео"] video[poster]')), 'Video gallery shows the poster');
  await page.clickText('+ ДОБАВИТЬ БЛОК');
  await page.clickText('+ ДОБАВИТЬ БЛОК');
  await page.wait(() => document.querySelectorAll('[aria-labelledby$="-code-actions-label"]').length === 3, 'Three code action groups');
  assert.equal(await page.fn(() => {
    const panel = document.querySelector('[data-content-scroll]').parentElement;
    const boxes = [...panel.parentElement.children].map(item => item.getBoundingClientRect());
    return boxes.length === 3 && boxes[0].bottom <= boxes[1].top && boxes[1].bottom <= boxes[2].top;
  }), true, 'Empty blocks do not overlap the loaded media fields');
  const pos = () => page.evaluatePreview('document.querySelector(".sample-photo-slider__viewport")?.scrollLeft');
  await page.wait(() => Boolean(document.querySelector('button[aria-label="Следующий слайд"]:not(:disabled)')), 'Editor next arrow available');
  await page.fn(() => document.querySelector('button[aria-label="Следующий слайд"]').focus());
  await page.fn(() => document.querySelector('button[aria-label="Следующий слайд"]').click());
  await until(async () => (await pos()) > 0, 'Editor arrow scrolls media gallery without JS');
  await page.evaluatePreview('document.querySelector(".sample-button--prev").click()');
  await until(async () => (await pos()) <= 2, 'Native media previous button recovers without JS');
  const script = '<!-- Additional script --> <script>document.querySelector(".sample-button--next").addEventListener("click",()=>{const viewport=document.querySelector(".sample-photo-slider__viewport");viewport.scrollLeft+=123;window.sampleClicks=(window.sampleClicks||0)+1});</script>';
  await page.clickText('+ ДОБАВИТЬ КОД К БЛОКУ', 'document.querySelector("#block-1-fragment-1").closest("article")');
  const extraId = await page.fn(() => document.querySelector('#block-1-fragment-1').closest('article').querySelectorAll('textarea')[1].id);
  await page.fill('#' + extraId, script);
  await page.clickText('Загрузить код', 'document.querySelector(' + JSON.stringify('#' + extraId) + ').parentElement');
  await until(async () => (await page.evaluatePreview('document.querySelector(".sample-photo-slider__viewport")?.scrollLeft')) === 0, 'Additional script preview loaded');
  await page.evaluatePreview('document.querySelector(".sample-button--next").click()');
  await until(async () => (await page.evaluatePreview('window.sampleClicks')) === 1, 'Additional native script executes');
  await delay(350);
  assert.equal(await pos(), 123, 'Native working control is not moved a second time');
  page.healthy();
  return { slides: 11, videoGallery: true, independentPanels: 3, nativeAndEditorNavigation: true };
}

async function editorLogicalGroupsScenario(page) {
  await page.navigate('/html-content-editor/');
  await page.clickText('Только необходимые', 'document.querySelector(".cookie-consent")');
  await page.wait(() => !document.querySelector('.cookie-consent'), 'Consent dismissed');
  const source = (await readFile('tests/fixtures/html-content-editor/logical-components.html', 'utf8')).replace(/\r\n/g, '\n');
  const load = async (block, html) => {
    const selector = '#block-' + block + '-fragment-1';
    await page.fill(selector, html);
    await page.clickText('Загрузить код', 'document.querySelector(' + JSON.stringify(selector) + ').parentElement');
  };
  const actions = block => 'document.querySelector("[aria-labelledby=\\"block-' + block + '-code-actions-label\\"]")';
  const selectInPreview = async selector => {
    await until(async () => (await page.evaluatePreview(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      if (!target || target.closest('[inert]') || !target.getClientRects().length) return {};
      target.click();
      return { clicked: true };
    })()`))?.clicked, 'Visible Preview selection: ' + selector);
  };
  const selected = (side, title) => page.wait(() => {
    const field = document.querySelector('[data-logical-side][open] [data-selected-field]');
    const group = field?.closest('[data-logical-group][open]');
    if (!group) return false;
    const panel = field.closest('[data-content-scroll]');
    const fieldBounds = field.getBoundingClientRect();
    const panelBounds = panel.getBoundingClientRect();
    return fieldBounds.bottom >= panelBounds.top && fieldBounds.top <= panelBounds.bottom;
  }, 'Selected field in open logical side').then(async () => {
    assert.deepEqual(await page.fn(() => {
      const field = document.querySelector('[data-logical-side][open] [data-selected-field]');
      return [field.closest('[data-logical-side]').querySelector('summary span').textContent,
        field.closest('[data-logical-group]').querySelector('summary span').textContent];
    }), [side, title]);
  });

  await load(1, source);
  await page.wait(() => document.querySelectorAll('[data-logical-group]').length === 5, 'Five logical groups');
  const fields = await page.fn(() => document.querySelectorAll('[data-content-scroll] input,[data-content-scroll] textarea').length);
  assert.equal(fields, 26, 'All editable fields render exactly once');
  assert.deepEqual(await page.fn(() => [...document.querySelectorAll('[data-logical-group] > summary span')].map(el => el.textContent)),
    ['Заголовки блока', 'Grove front', 'Pond front', 'Самостоятельные фотографии', 'Декоративные изображения']);
  await selectInPreview('#grove-front h3');
  await selected('Лицевая сторона', 'Grove front');
  await selectInPreview('#grove-front button');
  await selectInPreview('#grove-back img');
  await selected('Оборотная сторона', 'Grove front');
  assert.equal(await page.fn(() => Boolean(document.querySelector('[data-logical-side] [data-selected-field] [data-media-preview]'))), true);
  assert.equal((await page.evaluatePreview('({ front: document.querySelector("#grove-front").inert, back: document.querySelector("#grove-back").inert })')).front, true);

  const backSide = '[data-logical-group] [data-logical-side][open] [data-selected-field]';
  await page.click(backSide + ' button[aria-label="Очистить медиа"]');
  await page.clickExpression('document.querySelector(' + JSON.stringify(backSide) + ').closest("[data-logical-group]").querySelector("summary")');
  await page.wait(() => Boolean(document.querySelector('[data-logical-group]:not([open]) > summary em')), 'Collapsed group shows blocking error');
  assert.equal(await page.fn(() => document.querySelector('[aria-labelledby="block-1-code-actions-label"] button').disabled), true);
  await page.clickText('Сбросить', actions(1));

  await page.clickExpression('Array.from(document.querySelectorAll("[aria-label=\\"Размер предпросмотра\\"] button")).find(el => el.querySelector("small")?.textContent === "390")');
  await until(async () => {
    const state = await page.evaluatePreview(`(() => {
      const card = document.querySelector("[data-sample-card=pond]");
      return { width: innerWidth, order: card ? getComputedStyle(card).order : "" };
    })()`);
    return state?.width === 390 && state.order === '-1';
  }, 'Mobile Preview reorders cards');
  await selectInPreview('#grove-front h3');
  await selected('Лицевая сторона', 'Grove front');
  await page.fill('[data-logical-group] [data-selected-field] :is(input,textarea)', 'Renamed grove');
  await page.wait(() => [...document.querySelectorAll('[data-logical-group][open] > summary span')].some(el => el.textContent === 'Renamed grove'), 'Open card keeps its state after rename');
  await page.clickText('+ ДОБАВИТЬ БЛОК');
  const otherBlock = await page.wait(() => document.querySelectorAll('textarea[id$="-fragment-1"]')[1]?.id.split('-')[1],
    'Independent block code input');
  const independentTitle = '#block-' + otherBlock + '-content-0-text';
  await load(otherBlock, '<h2>Independent block</h2>');
  await page.fill(independentTitle, 'Independent edit');
  await protocol.send('Browser.grantPermissions', {
    browserContextId: page.context, origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  await page.clickText('СКОПИРОВАТЬ КОД БЛОКА', actions(1));
  await until(async () => (await page.evaluate('navigator.clipboard.readText()')) === source.replace('Grove front', 'Renamed grove'), 'Copy preserves the exact edited block');
  await page.wait(() => Boolean(document.querySelector('dialog[aria-labelledby="copy-success-title"]:modal')), 'Logical group copy modal opens');
  await page.click('dialog[aria-labelledby="copy-success-title"] button[aria-label="Закрыть подтверждение копирования"]');
  await page.wait(() => !document.querySelector('dialog[aria-labelledby="copy-success-title"]'), 'Logical group copy modal closes');
  await page.clickText('Сбросить', actions(1));
  assert.equal(await page.fn(selector => document.querySelector(selector).value, independentTitle), 'Independent edit');
  assert.equal(await page.fn(() => document.querySelector('[aria-labelledby="block-1-code-actions-label"] button').disabled), true);
  page.healthy();
  return { logicalGroups: 5, fields, facesSelected: 2, previewWidths: [1440, 390], exactClipboard: true };
}

const mime = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2' };
async function startServer() {
  const root = resolve('out');
  await access(join(root, 'index.html'));
  server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
      if (serveSmokeMedia(path, request, response)) return;
      let file = resolve(root, '.' + path);
      if (!file.startsWith(root + sep) && file !== root) throw Error('path outside export');
      let info;
      try { info = await stat(file); }
      catch (error) {
        // Next static-export RSC requests may use /route.txt or /route/index.txt.
        if (!file.endsWith('.txt')) throw error;
        file = join(file.slice(0, -4), 'index.txt'); info = await stat(file);
      }
      if (info.isDirectory()) {
        file = join(file, request.headers.rsc === '1' ? 'index.txt' : 'index.html');
        info = await stat(file);
      }
      if (!info.isFile()) throw Error('not a file');
      response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
        'Content-Length': info.size, 'Cache-Control': 'no-store' });
      if (request.method === 'HEAD') response.end();
      else createReadStream(file).on('error', () => response.destroy()).pipe(response);
    } catch { response.writeHead(404, { 'Content-Type': 'text/plain' }); response.end('Not found'); }
  });
  server.requestTimeout = 5000; server.keepAliveTimeout = 1000;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
}

async function startChrome() {
  const candidates = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  let executable;
  for (const file of candidates) { try { await access(file); executable = file; break; } catch {} }
  assert.ok(executable, 'Installed Google Chrome not found; no installation will be attempted');
  const profile = join(temporary, 'profile');
  let launchError;
  browser = spawn(executable, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
    '--disable-breakpad', '--disable-crash-reporter',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  browser.on('error', error => { launchError = error; });
  let stderr = '';
  browser.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const portFile = await until(async () => {
    if (launchError) throw launchError;
    if (browser.exitCode !== null) throw Error('Chrome exited: ' + browser.exitCode + '; ' + stderr.slice(-800));
    try { return await readFile(join(profile, 'DevToolsActivePort'), 'utf8'); } catch { return null; }
  }, 'Chrome local CDP endpoint', 15_000);
  const [port, path] = portFile.trim().split('\n');
  assert.match(port, /^\d+$/); assert.ok(path.startsWith('/devtools/browser/'));
  protocol = await CDP.connect('ws://127.0.0.1:' + port + path);
  const version = await protocol.send('Browser.getVersion');
  console.log('Browser: ' + version.product + '; Node: ' + process.version + '; OS: ' + process.platform);
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    if (protocol) await protocol.send('Browser.close', {}, undefined, 1500).catch(() => {});
    if (browser?.pid) {
      // The detached Linux process group belongs exclusively to this spawned Chrome.
      const signalGroup = signal => {
        try { process.kill(-browser.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      };
      signalGroup('SIGTERM');
      if (browser.exitCode === null && browser.signalCode === null) {
        await Promise.race([once(browser, 'exit').catch(() => {}), delay(2000)]);
      }
      signalGroup('SIGKILL'); // Also remove any surviving children of our own group.
      if (browser.exitCode === null && browser.signalCode === null) {
        await Promise.race([once(browser, 'exit').catch(() => {}), delay(1000)]);
      }
    }
    for (const page of pages) { page.closed = true; page.removeListener(); }
    pages.clear();
    protocol?.socket.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (temporary) {
      assert.ok(basename(temporary).startsWith('optima-browser-smoke-') && dirname(temporary) === resolve(tmpdir()));
      await rm(temporary, { recursive: true, force: true });
    }
  })();
  return cleanupPromise;
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'CI-only: do not execute this browser test on the local laptop');
  assert.equal(process.platform, 'linux', 'Use the Ubuntu GitHub runner');
  temporary = await mkdtemp(join(resolve(tmpdir()), 'optima-browser-smoke-'));
  await mkdir(join(temporary, 'downloads'));
  const timer = setTimeout(() => {
    console.error('FAIL whole browser smoke timeout: ' + JSON.stringify({ step: activeStep,
      consoleErrors: [...pages].flatMap(p => p.errors), localNetworkErrors: [...pages].flatMap(p => p.failures) }));
    void cleanup().finally(() => process.exit(1));
  }, LIMIT);
  const terminate = () => { void cleanup().finally(() => process.exit(1)); };
  process.once('SIGTERM', terminate); process.once('SIGINT', terminate);
  try {
    await startServer(); await startChrome();
    await runCase('Image Optimizer: JPEG/Q65/AVIF/Worker/download', imageScenario, { workers: true });
    await runCase('Image Optimizer: individual and batch scope', batchScenario, { workers: true });
    await runCase('HTML Editor: load/edit/Preview/clipboard', editorScenario);
    await runCase('HTML Editor: cached image bytes and bounded video thumbnails', editorMediaScenario);
    await runCase('HTML Editor: logical groups and Preview selection', editorLogicalGroupsScenario);
    await runCase('HTML Editor: wrapped mixed media gallery and independent blocks', mixedGalleryScenario);
    await runCase('Shell navigation and help', shellScenario);
    await runCase('Consent UI with intercepted local probe SDK', consentScenario, { analytics: true });
    results.push({ name: 'Browser AVIF fallback fault injection', status: 'NOT TESTED',
      reason: 'No Worker fault injection; existing Node fallback tests remain unchanged.' });
    results.push({ name: 'Real Yandex SDK post-withdrawal network behavior', status: 'NOT TESTED',
      reason: 'Only local probe SDK is fulfilled. A separate controlled real-SDK interception scenario is still required.' });
  } finally {
    await cleanup();
    clearTimeout(timer); process.removeListener('SIGTERM', terminate); process.removeListener('SIGINT', terminate);
  }
  console.log(JSON.stringify({ browserSmoke: results }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['\n## Browser smoke (Chrome / CDP)\n', '| Scenario | Result |', '|---|---|',
      ...results.map(r => '| ' + r.name + ' | ' + r.status + ' |'),
      '\nPASS applies only to the named assertions. Real Yandex SDK revocation and browser fallback are NOT TESTED. No screenshots, HTML or downloads are uploaded.\n'];
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  }
  assert.ok(results.filter(r => r.status === 'PASS').length === 8 && !results.some(r => r.status === 'FAIL'),
    'Mandatory browser smoke scenarios did not all pass');
}

main().catch(error => { console.error('Browser smoke failed at ' + activeStep + ': ' + brief(error)); process.exitCode = 1; });
