// Disposable real Shepherd + Node smoke. No live bot, tunnel, normal bridge,
// profile or user Shepherd socket is touched.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderService, serviceEnvironment, prepareService } from './prepare-service.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const temp = await mkdtemp(path.join(os.tmpdir(), 'cos-shepherd-'));
const profile = path.join(temp, 'profile');
const socket = path.join(temp, 'socket');
const config = path.join(temp, 'init.scm');
const log = path.join(temp, 'service.log');
const daemon = path.join(root, 'out/headless/main.cjs');
const secretTool = execFileSync('which', ['secret-tool'], { encoding: 'utf8' }).trim();
const environment = serviceEnvironment(process.env, secretTool, root);
const env = Object.fromEntries(environment.map(row => [row.slice(0, row.indexOf('=')), row.slice(row.indexOf('=') + 1)]));
const cli = (...args) => execFileSync(process.execPath, [daemon, '--profile', profile, ...args], { cwd: root, env, stdio: 'pipe', timeout: 40000 });
const herd = (...args) => execFileSync('herd', ['-s', socket, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 100000 });
const wait = async (fn, timeout = 20000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await fn(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Isolated Shepherd readiness timed out');
};
let manager, started = false;
try {
  const fixture = path.join(temp, 'fixture');
  await mkdir(fixture);
  cli('init', '--manual', '--folder', fixture);
  // Production config must not accidentally capture test ports or credentials.
  const production = prepareService({ profile, secretTool, env: { ...process.env, CLF_BRIDGE_PORTS: '0', COS_TEST_SECRET: 'not-for-service', NODE_OPTIONS: '--bad' } });
  assert.doesNotMatch(production, /CLF_BRIDGE_PORTS|COS_TEST_SECRET|NODE_OPTIONS|--show-url|--bridge-only/);
  assert.match(production, /#:requirement '\(dbus\)/);
  // Deliberately only this disposable daemon receives the ephemeral port and
  // bridge-only flags. No production service exposes these options.
  await writeFile(config, renderService({
    command: [process.execPath, daemon, '--profile', profile, 'serve', '--bridge-only'],
    directory: root, environment: [...environment, 'CLF_BRIDGE_PORTS=0'],
    logfile: log, requirement: []
  }), { mode: 0o600 });
  manager = spawn('shepherd', ['-s', socket, '-c', config, '-l', path.join(temp, 'manager.log')], { cwd: temp, stdio: 'ignore' });
  await wait(async () => (await stat(socket).catch(() => null))?.isSocket());
  const start = () => { herd('start', 'chat-on-steroids-node'); started = true; };
  const stop = async () => { herd('stop', 'chat-on-steroids-node'); started = false; await wait(async () => !(await stat(path.join(profile, 'daemon.lock')).catch(() => null))); };
  const ready = async () => wait(async () => {
    const body = await readFile(log, 'utf8').catch(() => '');
    const ports = [...body.matchAll(/browser bridge 127\.0\.0\.1:(\d+)/g)];
    const port = ports.at(-1)?.[1];
    if (!port) return;
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/hello', { signal: AbortSignal.timeout(1000) });
      return response.ok && (await response.json()).app === 'chat-on-steroids' ? Number(port) : undefined;
    } catch { return; }
  });
  start();
  await ready();
  await stop();
  await writeFile(log, '');
  start();
  await ready();
  await stop();
  console.log('PASS: real isolated Shepherd start/stop/restart, private Node profile, ephemeral bridge, graceful lock release, no polling.');
} finally {
  if (started) { try { herd('stop', 'chat-on-steroids-node'); } catch { /* test failed */ } }
  if (manager && manager.exitCode === null) {
    const done = once(manager, 'exit');
    manager.kill('SIGTERM');
    const timer = setTimeout(() => manager.kill('SIGKILL'), 5000);
    await done; clearTimeout(timer);
  }
  const id = createHash('sha256').update(await realpath(profile).catch(() => profile)).digest('hex');
  try { execFileSync(secretTool, ['clear', 'application', 'chat-on-steroids-node', 'profile', id], { stdio: 'ignore', timeout: 15000 }); } catch { /* test-only entry absent */ }
  await rm(temp, { recursive: true, force: true });
}
