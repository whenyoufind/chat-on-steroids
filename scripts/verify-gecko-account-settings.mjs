/** Real LibreWolf + real standalone Node, with a disposable profile and intercepted
 * ChatGPT settings route. Never reads or pairs with the person's account or daemon. */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const root = path.resolve(import.meta.dirname, '..');
const temp = await mkdtemp(path.join(os.tmpdir(), 'cos-account-gecko-'));
const profile = path.join(temp, 'node'), browserProfile = path.join(temp, 'gecko'), extension = path.join(temp, 'extension');
const daemon = path.join(root, 'out/headless/main.cjs');
const env = { ...process.env, CLF_BRIDGE_PORTS: '0', COS_BROWSER_WORKSPACE: '1' };
const account = 'https://chatgpt.com/settings/account';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let node, browser, socket, stopping = false, seq = 0;
const pending = new Map();
const bidi = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error('BiDi timeout: ' + method)); }, 15000);
  pending.set(id, message => { clearTimeout(timer); message.type === 'error' ? reject(new Error(method + ': ' + message.error + ': ' + message.message)) : resolve(message.result); });
  socket.send(JSON.stringify({ id, method, params }));
});
async function until(read, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await read(); if (result) return result; await delay(100); }
  throw new Error('Timed out: ' + label);
}
async function evaluate(context, expression) {
  const reply = await bidi('script.evaluate', { target: { context }, expression, awaitPromise: true });
  if (reply.type !== 'success') throw new Error('Script failed: ' + expression.slice(0, 100));
  return reply.result;
}
const value = async (context, expression) => (await evaluate(context, expression)).value;
async function press(context, selector) {
  await value(context, `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:"center"}); true`);
  const node = await evaluate(context, `document.querySelector(${JSON.stringify(selector)})`);
  assert.ok(node.sharedId, 'native input target exists');
  await bidi('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
    { type: 'pointerMove', x: 0, y: 0, origin: { type: 'element', element: { sharedId: node.sharedId } } },
    { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }
  ] }] });
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const done = once(child, 'exit'); child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try { await done; } finally { clearTimeout(timer); }
}
try {
  await mkdir(browserProfile);
  const fixture = path.join(temp, 'fixture'); await mkdir(fixture);
  execFileSync(process.execPath, [daemon, '--profile', profile, 'init', '--manual', '--folder', fixture, '--keep-urls'], { cwd: root, env, stdio: 'pipe', timeout: 40000 });
  let boot = '';
  node = spawn(process.execPath, [daemon, '--profile', profile, 'serve'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  node.stdout.on('data', chunk => { boot = (boot + String(chunk)).slice(-16000); }); node.stderr.resume();
  const port = await until(() => /browser bridge 127\.0\.0\.1:(\d+)/.exec(boot)?.[1], 'isolated Node bridge');
  const stamp = execFileSync(process.execPath, [daemon, 'companion-build'], { encoding: 'utf8' }).trim();
  const staged = path.join(root, 'release/firefox-node', stamp);
  assert.equal((await readFile(path.join(staged, 'build-stamp.txt'), 'utf8')).trim(), stamp);
  await cp(staged, extension, { recursive: true });
  const bgFile = path.join(extension, 'background.js'), bg = await readFile(bgFile, 'utf8');
  assert.match(bg, /const PORTS = \[[^\]]+\];/);
  // Only test routing changes; never discover any production bridge.
  await writeFile(bgFile, bg.replace(/const PORTS = \[[^\]]+\];/, `const PORTS = [${port}];`));
  await writeFile(path.join(browserProfile, 'user.js'), [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.page", 0);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("remote.enabled", true);'
  ].join('\n'));
  browser = spawn(process.env.COS_TEST_GECKO || 'librewolf', ['--headless', '--new-instance', '--profile', browserProfile, '--remote-debugging-port', '0', 'about:blank'], { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const address = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('Gecko startup timeout')), 20000);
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
    const request = message.params.request, url = new URL(request.url);
    const page = url.pathname.startsWith('/settings/');
    const body = page ? '<!doctype html><html lang="en"><title>Fixture Account</title><body><main><div role="dialog" aria-modal="true"><h1>Account</h1></div></main></body></html>' : url.pathname === '/api/auth/session' ? '{"user":{"name":"Fixture account"}}' : '{}';
    void bidi('network.provideResponse', { request: request.request, statusCode: 200,
      headers: [{ name: 'content-type', value: { type: 'string', value: page ? 'text/html; charset=utf-8' : 'application/json' } }],
      body: { type: 'string', value: body } }).catch(error => { if (!stopping) console.error(error.message); });
  });
  const { capabilities } = await bidi('session.new', { capabilities: { alwaysMatch: {} } });
  await bidi('session.subscribe', { events: ['network.beforeRequestSent'] });
  await bidi('network.addIntercept', { phases: ['beforeRequestSent'], urlPatterns: [{ type: 'pattern', protocol: 'https', hostname: 'chatgpt.com' }] });
  await bidi('webExtension.install', { extensionData: { type: 'path', path: extension } });
  const page = (await bidi('browsingContext.getTree')).contexts[0].context;
  await bidi('browsingContext.navigate', { context: page, url: account, wait: 'complete' });
  const iframeUrl = await until(() => value(page, 'document.querySelector(".clf-account-settings iframe")?.src || ""'), 'account settings iframe');
  assert.ok(iframeUrl.startsWith('moz-extension://') && iframeUrl.endsWith('/workspace-permissions.html?account=1'));
  const getFrame = async () => (await bidi('browsingContext.getTree', { root: page })).contexts[0].children?.find(child => child.url === iframeUrl)?.context;
  let frame = await until(getFrame, 'extension iframe context');
  await until(() => value(frame, 'document.querySelector("#status")?.textContent?.includes("Grant access")'), 'unauthorized panel prompt');
  assert.equal(await value(frame, 'document.querySelector("#access").hidden'), true);
  assert.equal(await value(frame, 'document.querySelector("#grant").hidden'), true);
  await press(frame, '#permissionsLink');
  const standalone = await until(async () => (await bidi('browsingContext.getTree')).contexts.find(context => context.url === iframeUrl.split('?')[0])?.context, 'trusted permissions link opens a separate tab');
  await until(() => value(standalone, 'document.querySelector("#access")?.hidden === false'), 'local key file input');
  // BiDi cannot set files in privileged extension tabs. Seed only the disposable
  // extension's grant, using the same storage slot the trusted file chooser writes.
  const fixtureKey = (await readFile(path.join(profile, 'browser-workspace.key'), 'utf8')).trim();
  await value(standalone, `chrome.storage.local.set({browserWorkspaceKey:${JSON.stringify(fixtureKey)}}).then(() => true)`);
  await bidi('browsingContext.reload', { context: standalone, wait: 'complete' });
  await until(() => value(standalone, 'document.querySelector("#nodeSettings")?.hidden === false'), 'fixture key accepted by actual daemon');
  await bidi('browsingContext.activate', { context: page });
  await bidi('browsingContext.reload', { context: page, wait: 'complete' });
  frame = await until(getFrame, 'account iframe after local grant');
  await until(() => value(frame, 'document.querySelector("#nodeSettings")?.hidden === false'), 'account settings loaded');
  assert.equal(await value(frame, 'document.querySelector("#approved").hidden && document.querySelector("#grant").hidden && document.querySelector("#folders").children.length === 0'), true);
  assert.equal(await value(frame, 'document.querySelector("#waitForSubAgents").checked && document.querySelector("#waitForSubAgents").disabled && document.querySelector("#wakePrimeOnWorkerFinish").checked && document.querySelector("#wakePrimeOnWorkerFinish").disabled'), true);
  assert.equal(await value(frame, 'document.querySelector("#connectionState").textContent'), 'connected');
  await value(frame, 'document.querySelector("#maxWorkers").value="4"; document.querySelector("#defaultReasoning").value="high"; true');
  await press(frame, '#saveSettings');
  await until(() => value(frame, 'document.querySelector("#status").textContent === "Settings saved"'), 'trusted Save through extension iframe');
  const config = JSON.parse(await readFile(path.join(profile, 'config.json'), 'utf8'));
  assert.equal(config.multiAgent.maxWorkers, 4); assert.equal(config.multiAgent.defaultReasoning, 'high');
  const refusal = await value(frame, 'chrome.runtime.sendMessage({type:"workspace_permissions",action:"approve",path:"/invalid-fixture-path"}).then(r => r.error)');
  assert.equal(refusal, 'wrong_workspace_document');
  await bidi('browsingContext.reload', { context: page, wait: 'complete' });
  frame = await until(getFrame, 'reloaded panel');
  await until(() => value(frame, 'document.querySelector("#nodeSettings")?.hidden === false'), 'reloaded settings');
  assert.equal(await value(frame, 'document.querySelector("#maxWorkers").value'), '4');
  assert.equal(await value(frame, 'document.querySelector("#defaultReasoning").value'), 'high');
  await value(page, 'history.replaceState({}, "", "/settings/general"); true');
  await until(() => value(page, '!document.querySelector(".clf-account-settings")'), 'panel removed on SPA navigation');
  await value(page, 'history.replaceState({}, "", "/settings/account"); true');
  await until(() => value(page, 'document.querySelectorAll(".clf-account-settings").length === 1'), 'panel remounted once');
  console.log(JSON.stringify({ result: 'PASS', engine: capabilities.browserName, version: capabilities.browserVersion, stamp,
    scope: 'real isolated Gecko + Node; synthetic ChatGPT account route, no real account', checks: ['iframe mounted', 'local permissions tab opened; fixture key seeded (BiDi file picker unsupported)', 'settings loaded and saved through trusted UI', 'persisted config', 'settings after reload', 'embedded folder grant refused', 'SPA route lifecycle'] }));
} finally {
  stopping = true; socket?.close();
  await stopChild(browser); await stopChild(node);
  const id = createHash('sha256').update(await realpath(profile).catch(() => profile)).digest('hex');
  try { execFileSync('secret-tool', ['clear', 'application', 'chat-on-steroids-node', 'profile', id], { stdio: 'ignore', timeout: 15000 }); } catch { /* only the temporary profile */ }
  await rm(temp, { recursive: true, force: true });
}
