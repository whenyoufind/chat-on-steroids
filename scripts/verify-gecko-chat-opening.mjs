/**
 * Real Gecko/WebExtension lifecycle against a synthetic ChatGPT page and bridge.
 * Never uses the person's profile, account, installed add-on or running CoS.
 * Run: COS_TEST_GECKO=librewolf node scripts/verify-gecko-chat-opening.mjs
 * Worker bootstrap with early URL cleanup: COS_GECKO_WORKERS=1 COS_GECKO_CASES=1 COS_TEST_GECKO=librewolf node scripts/verify-gecko-chat-opening.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { stageFirefoxExtension } from './stage-firefox-extension.mjs';

const count = Number(process.env.COS_GECKO_CASES || 20);
assert(Number.isInteger(count) && count > 0 && count <= 100);
const workerBatch = Number(process.env.COS_GECKO_WORKER_BATCH || (process.env.COS_GECKO_WORKERS === '1' ? 1 : 0));
const earlyCleanup = process.env.COS_GECKO_WORKERS === '1' || process.env.COS_GECKO_EARLY_CLEANUP === '1';
assert(Number.isInteger(workerBatch) && workerBatch >= 0 && workerBatch <= 16);
const work = await mkdtemp(path.join(os.tmpdir(), 'cos-gecko-opening-'));
const profile = path.join(work, 'profile'), extension = path.join(work, 'extension');
const output = path.resolve('outputs/gecko-chat-opening');
await mkdir(output, { recursive: true });
await mkdir(profile);
const cases = new Map(), sockets = new Set(), traffic = new Map();
const baselineRef = process.env.COS_GECKO_BASELINE_REF || null;
const report = { engine: null, scope: 'real isolated Gecko, synthetic provider and bridge', baselineRef, workerBatch, cases: [] };
let current = null, browser, socket, stopping = false;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const wake = () => { for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.send('wake'); };
const server = http.createServer(async (req, res) => {
  const route = new URL(req.url, 'http://localhost').pathname;
  traffic.set(route, (traffic.get(route) || 0) + 1);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch {}
  let answer = { ok: true };
  const row = cases.get(body.id);
  if (route === '/hello') answer = { app: 'chat-on-steroids', bridge: 15, compatible: true, paired: false };
  else if (route === '/pair') answer = { token: 'isolated-fixture-token' };
  else if (route === '/status') {
    const active = [...cases.values()].filter(item => item.worker && !item.done);
    const placement = active.find(item => !item.placedAt);
    if (placement) placement.placedAt = Date.now();
    answer = {
      ok: true, background: true, backgroundPlacement: 'window', workerWindow: workerBatch > 0,
      inputs: current && !current.done ? [{ id: current.id, conversationId: null }] : [],
      inputOpeningIds: current && !current.done ? [current.id] : [],
      inputSendingIds: current?.owner && !current.done ? [current.id] : [],
      nonDiscardableConversations: [], commandIds: active.map(item => item.id), managedConversations: [],
      ...(placement ? { placement: { id: placement.id, model: 'gpt-fixture', reasoningEffort: placement.effort, background: true, active: false, workerWindow: true } } : {})
    };
    if (active.some(item => !item.placedAt)) setTimeout(wake, 25);
  } else if (route === '/commands/redeem') {
    if (!row?.worker || row.done || (row.owner && row.owner !== body.client)) { res.writeHead(404); res.end('{}'); return; }
    row.redeems++;
    row.owner = body.client;
    row.claimedAt ??= Date.now();
    answer = { command: { id: row.id, type: 'worker', kind: 'open-chat', text: row.text, agent: `worker-${row.index + 1}`,
      model: 'gpt-fixture', reasoningEffort: row.effort, conversationId: null, expiresAt: row.started + 210000 } };
  } else if (route === '/commands/step' && row?.worker) {
    answer = { ok: true, expiresAt: row.started + 210000 };
  } else if (route === '/commands/ack' && row?.worker) {
    row.acks++;
    if (body.client !== row.owner || body.status !== 'sent' || body.conversationId !== row.conversation) {
      row.error = body.error || 'invalid worker receipt';
      row.done = true;
    } else {
      row.done = true;
      row.ackedAt ??= Date.now();
      // Simulate a durable receipt accepted by the bridge but its first HTTP
      // response lost. The same receipt may retry; the native Send may not.
      if (row.loseAck && row.acks === 1) { wake(); res.destroy(); return; }
    }
    answer = { ok: true, committed: true };
    wake();
  }
  else if (route === '/input/claim') {
    if (!row || row.done || (row.owner && row.owner !== body.owner)) answer = { ok: false };
    else if (body.authorize) {
      row.authorizations++;
      row.authorizedAt = Date.now();
      answer = { ok: true };
    } else {
      row.owner = body.owner;
      row.claimedAt ??= Date.now();
      answer = { input: { id: row.id, owner: row.owner, text: row.text, model: 'gpt-fixture', reasoningEffort: row.effort, purpose: 'user', images: [] } };
    }
  } else if (route === '/input/ack' && row) {
    row.acks++;
    if (row.owner !== body.owner || !row.authorizedAt || body.conversationId !== row.conversation || body.messageId !== row.message) {
      row.error = 'invalid receipt';
      answer = { ok: false };
    } else {
      row.done = true;
      row.ackedAt ??= Date.now();
    }
  } else if (route === '/input/fail' && row) {
    row.error = body.error;
    row.done = true;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(answer));
});
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  ws.once('message', data => {
    if (String(data) !== 'isolated-fixture-token') return ws.close();
    sockets.add(ws); ws.send('wake');
    ws.on('close', () => sockets.delete(ws));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// Use the staged Firefox runtime. The only test substitution in the extension
// is the discovery port, so it cannot discover the user's running bridge.
const staged = path.resolve('release', `gecko-opening-fixture-${randomUUID()}`);
try { await cp(await stageFirefoxExtension(staged), extension, { recursive: true }); }
finally { await rm(staged, { recursive: true, force: true }); }
const bgFile = path.join(extension, 'background.js');
const commit = baselineRef ? execFileSync('git', ['rev-parse', '--verify', baselineRef + '^{commit}'], { encoding: 'utf8' }).trim() : null;
const bg = commit ? execFileSync('git', ['show', commit + ':extension/background.js'], { encoding: 'utf8' }) : await readFile(bgFile, 'utf8');
assert.match(bg, /const PORTS = \[[^\]]+\];/);
await writeFile(bgFile, bg.replace(/const PORTS = \[[^\]]+\];/, `const PORTS = [${port}];`));
if (commit) {
  report.baselineRef = commit;
  await writeFile(path.join(extension, 'chatgpt-dom.js'), execFileSync('git', ['show', commit + ':extension/chatgpt-dom.js']));
}
await writeFile(path.join(profile, 'user.js'), [
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("browser.startup.page", 0);',
  'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  'user_pref("remote.enabled", true);'
].join('\n'));

// The provider fixture exposes the real picker contract, with late React owner
// metadata and native keyboard/click handlers. No CLF_DOM/Fiber code is stubbed.
function provider(row) {
  const editor = document.querySelector('#prompt-textarea'), trigger = document.querySelector('#model');
  const version = { id: 'latest', displayTextForIntelligence: 'Latest', enabled: true };
  const choice = (bucket, effort) => ({
    bucket, modelSlug: 'gpt-fixture', thinkingEffort: effort,
    availability: { status: 'available' },
    category: { modelLane: 'thinking', shortLabel: 'Fixture model' }
  });
  const choices = [choice(1, 'standard'), choice(2, 'extended')];
  const state = { bucketSelections: choices, currentBucket: 1, selectedVersionEntry: version, currentSelection: choices[0] };
  const owner = { memoizedProps: { modelsData: { versions: [version] }, composerIntelligencePickerState: state, modelSwitcherDenialsBySlug: {} }, return: null };
  const evidence = globalThis.fixtureEvidence = { loaded: performance.now(), visibility: document.visibilityState, hydrated: null, opened: 0, toggles: 0, sends: 0, frames: 0, visibilityChanges: [], markerCleaned: !location.search && !location.hash };
  document.addEventListener('visibilitychange', () => evidence.visibilityChanges.push(document.visibilityState));
  const hydrate = () => { trigger.__reactFiber$fixture = owner; evidence.hydrated = performance.now(); };
  const frame = () => { evidence.frames++; };
  requestAnimationFrame(frame);
  if (row.mode === 'frame') setTimeout(() => requestAnimationFrame(hydrate), 300);
  else setTimeout(hydrate, 300);
  function renderPicker() {
    if (trigger.getAttribute('aria-expanded') !== 'true' || document.querySelector('[data-testid="composer-intelligence-picker-content"]')) return;
    evidence.opened++;
    const panel = document.createElement('div'); panel.dataset.testid = 'composer-intelligence-picker-content';
    panel.__reactFiber$fixture = owner;
    const slider = document.createElement('div'); slider.setAttribute('role', 'menuitem'); slider.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight'); slider.tabIndex = 0;
    slider.textContent = 'Effort';
    slider.addEventListener('keydown', event => {
      const next = event.key === 'ArrowRight' ? 2 : event.key === 'ArrowLeft' ? 1 : state.currentBucket;
      state.currentBucket = next; state.currentSelection = choices[next - 1];
      slider.dataset.selection = String(next);
    });
    panel.append(slider); document.body.append(panel);
  }
  function closePicker() {
    trigger.setAttribute('aria-expanded', 'false');
    document.querySelector('[data-testid="composer-intelligence-picker-content"]')?.remove();
  }
  function toggle() {
    evidence.toggles++;
    if (trigger.getAttribute('aria-expanded') === 'true') return closePicker();
    trigger.setAttribute('aria-expanded', 'true');
    if (row.mode === 'deferred-portal') {
      // The control accepts the open action immediately, but the portal mounts
      // only after three Gecko paint callbacks. Hidden pages delay these.
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(renderPicker)));
    } else renderPicker();
  }
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); toggle(); } });
  trigger.addEventListener('click', toggle);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closePicker();
  });
  document.querySelector('form').addEventListener('submit', event => event.preventDefault());
  document.querySelector('[data-testid="send-button"]').addEventListener('click', event => {
    event.preventDefault();
    evidence.sends++;
    evidence.sentText = editor.innerText.trim();
    evidence.sentEffort = state.currentSelection.thinkingEffort;
    evidence.sentVisibility = document.visibilityState;
    history.pushState({}, '', '/c/' + row.conversation);
    const section = document.createElement('section'); section.dataset.testid = 'conversation-turn-1';
    section.dataset.turn = 'user'; section.dataset.turnId = row.message;
    const message = document.createElement('div'); message.dataset.messageId = row.message;
    message.dataset.messageAuthorRole = 'user';
    const content = document.createElement('div'); content.className = 'whitespace-pre-wrap'; content.textContent = evidence.sentText;
    message.append(content); section.append(message); document.querySelector('#thread').append(section);
    editor.textContent = '';
  });
}
const html = row => `<!doctype html><html lang="en"><title>Isolated CoS provider</title>${row.worker && earlyCleanup ? "<script>history.replaceState(null,'','/')</script>" : ''}<body>
<main><div id="thread"></div><form><div id="prompt-textarea" contenteditable="true" role="textbox" style="min-height:30px"><p><br></p></div>
<div data-testid="composer-trailing-actions"><button type="button" id="model" data-codex-intelligence-trigger>Model</button><button type="button" data-testid="send-button">Send</button></div></form></main>
<script>(${provider.toString()})(${JSON.stringify(row)})</script></body></html>`;

let seq = 0;
const pending = new Map();
function bidi(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('BiDi timeout: ' + method)); }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      if (message.type === 'error') reject(new Error(method + ': ' + message.error + ': ' + message.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function until(read, timeout, label) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await delay(50); }
  throw new Error('Timed out: ' + label);
}
try {
  browser = spawn(process.env.COS_TEST_GECKO || 'librewolf', ['--headless', '--new-instance', '--profile', profile,
    '--remote-debugging-port', '0', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const address = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('Gecko startup timeout: ' + log.slice(-1000))), 20000);
    for (const stream of [browser.stdout, browser.stderr]) stream.on('data', data => {
      log = (log + data).slice(-8000);
      const match = log.match(/WebDriver BiDi listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    browser.once('exit', code => { clearTimeout(timer); reject(new Error('Gecko exited: ' + code)); });
  });
  socket = new WebSocket(address + '/session');
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); return; }
    if (message.method !== 'network.beforeRequestSent' || !message.params.isBlocked) return;
    const request = message.params.request;
    const url = new URL(request.url);
    const row = cases.get(url.searchParams.get('cos-input') || url.searchParams.get('clf'));
    if (row) { row.loads++; row.context = message.params.context; }
    const body = row ? html({ mode: row.mode, conversation: row.conversation, message: row.message, worker: row.worker })
      : url.pathname === '/api/auth/session' ? '{"user":{"name":"Fixture account"}}' : '{}';
    void bidi('network.provideResponse', { request: request.request, statusCode: 200,
      headers: [{ name: 'content-type', value: { type: 'string', value: row ? 'text/html; charset=utf-8' : 'application/json' } }],
      body: { type: 'string', value: body } }).catch(error => { if (!stopping) console.error(error.message); });
  });
  const { capabilities } = await bidi('session.new', { capabilities: { alwaysMatch: {} } });
  report.engine = { name: capabilities.browserName, version: capabilities.browserVersion, headless: capabilities['moz:headless'] };
  await bidi('session.subscribe', { events: ['network.beforeRequestSent'] });
  await bidi('network.addIntercept', { phases: ['beforeRequestSent'], urlPatterns: [{ type: 'pattern', protocol: 'https', hostname: 'chatgpt.com' }] });
  await bidi('webExtension.install', { extensionData: { type: 'path', path: extension } });
  await until(() => sockets.size, 20000, 'extension wake connection');
  const baseline = (await bidi('browsingContext.getTree')).contexts.map(context => context.context);
  const baselineWindows = (await bidi('browser.getClientWindows')).clientWindows;
  report.baselineWindows = baselineWindows;
  console.log('Isolated Gecko ready:', report.engine);
  for (let start = 0; start < count; start += workerBatch || 1) {
    const batch = [];
    for (let index = start; index < Math.min(count, start + (workerBatch || 1)); index++) {
      // Alternate already-selected and required picker changes; frame-gated
      // hydration is separate from timer-only hydration in the report.
      const row = { id: randomUUID(), index, conversation: randomUUID(), message: randomUUID(), text: 'Isolated opening ' + index,
        mode: process.env.COS_GECKO_MODE || ['timer', 'timer', 'frame', 'frame', 'deferred-portal'][index % 5],
        effort: process.env.COS_GECKO_EFFORT || (index % 5 === 1 || index % 5 >= 3 ? 'high' : 'medium'),
        worker: workerBatch > 0, loseAck: workerBatch > 0 && process.env.COS_GECKO_LOSE_ACK === '1' && index % 4 === 3,
        loads: 0, acks: 0, redeems: 0, authorizations: 0, started: Date.now() };
      cases.set(row.id, row); batch.push(row); if (!workerBatch) current = row;
    }
    wake();
    try { await until(() => batch.every(row => row.done && (!row.loseAck || row.acks >= 2)), workerBatch ? 120000 : 25000, 'batch receipts'); }
    catch (error) { for (const row of batch.filter(row => !row.done || (row.loseAck && row.acks < 2))) row.error = error.message; }
    for (const row of batch) {
      const index = row.index;
      row.elapsedMs = (row.ackedAt || Date.now()) - row.started;
      if (row.context) {
        try {
          const reply = await bidi('script.evaluate', { target: { context: row.context }, expression: 'JSON.stringify(globalThis.fixtureEvidence || null)', awaitPromise: false });
          row.page = JSON.parse(reply.result.value || 'null');
        } catch (error) { row.observationError = error.message; }
      }
      try {
        row.windows = await until(async () => {
          const windows = (await bidi('browser.getClientWindows')).clientWindows;
          const owned = windows.filter(window => !baselineWindows.some(before => before.clientWindow === window.clientWindow));
          if (owned.length === 1 && owned[0].state === 'minimized') return windows;
          row.windows = windows;
          return null;
        }, 4000, 'owned background window restoration');
        row.windowRestored = true;
      } catch (error) { row.windowRestored = false; row.windowError = error.message; }
      const userWindowUnchanged = row.windows && baselineWindows.every(before => row.windows.some(after =>
        after.clientWindow === before.clientWindow && after.state === before.state));
      row.baselineWindowFocusUnchanged = row.windows && baselineWindows.every(before => row.windows.some(after =>
        after.clientWindow === before.clientWindow && after.active === before.active));
      const contexts = (await bidi('browsingContext.getTree')).contexts;
      row.baselineContextsUnchanged = baseline.every(id => contexts.some(context => context.context === id && context.url === 'about:blank'));
      const receiptProof = row.worker ? row.redeems === 1 && (row.loseAck ? row.acks >= 2 : row.acks === 1) : row.authorizations === 1 && row.acks === 1;
      row.success = !!row.ackedAt && !row.error && receiptProof && row.loads === 1 &&
        row.page?.sends === 1 && row.page.sentText === row.text &&
        (!row.worker || row.page.sentVisibility === 'visible') &&
        (!row.worker || !earlyCleanup || row.page.markerCleaned) &&
        row.page.sentEffort === (row.effort === 'high' ? 'extended' : 'standard') &&
        row.windowRestored && userWindowUnchanged && row.baselineContextsUnchanged &&
        row.page.toggles === (row.effort === 'high' ? 1 : 0);
      report.cases.push({ ...row, owner: undefined });
      console.log(JSON.stringify({ index, mode: row.mode, effort: row.effort, success: row.success, elapsedMs: row.elapsedMs,
        error: row.error, loads: row.loads, redeems: row.redeems, acks: row.acks, page: row.page, windowRestored: row.windowRestored, windows: row.windows,
        claim: row.claimedAt ? row.claimedAt - row.started : null }));
    }
    current = null;
    // Keep the real browser and app-owned background window for the whole run.
    // Terminal fixture conversations are not eligible for new chat reuse.
    wake();
    await delay(100);
    if (process.env.COS_GECKO_STOP_ON_FAILURE === '1' && batch.some(row => !row.success)) break;
  }
  report.baselineContexts = baseline.length;
  report.finalContexts = (await bidi('browsingContext.getTree')).contexts.length;
  report.traffic = Object.fromEntries(traffic);
  report.successes = report.cases.filter(row => row.success).length;
  report.failures = report.cases.length - report.successes;
  const durations = report.cases.filter(row => row.success).map(row => row.elapsedMs).sort((a, b) => a - b);
  if (durations.length) {
    const percentile = fraction => durations[Math.ceil(durations.length * fraction) - 1];
    report.latencyMs = { min: durations[0], median: percentile(0.5), p95: percentile(0.95), max: durations.at(-1) };
  }
  await writeFile(path.join(output, baselineRef ? 'baseline.json' : workerBatch ? 'worker-verification.json' : 'verification.json'), JSON.stringify(report, null, 2));
  console.log('Summary:', report.successes, '/', report.cases.length);
  if (report.failures) process.exitCode = 1;
} finally {
  stopping = true;
  socket?.close();
  if (browser && browser.exitCode === null) {
    browser.kill();
    await Promise.race([new Promise(resolve => browser.once('exit', resolve)), delay(3000)]);
  }
  for (const ws of wss.clients) ws.terminate();
  wss.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(work, { recursive: true, force: true });
}
