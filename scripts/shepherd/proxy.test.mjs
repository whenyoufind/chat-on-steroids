import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceEnvironment } from './prepare-service.mjs';
const base = { HOME: '/home/example', XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/bin' };
const helper = '/gnu/store/example-libsecret/bin/secret-tool';
const envOf = env => Object.fromEntries(serviceEnvironment({ ...base, ...env }, helper).map(row => [row.slice(0, row.indexOf('=')), row.slice(row.indexOf('=') + 1)]));
test('preserves local HTTP proxy, system CA and loopback bypass without unrelated secrets', () => {
  const proxy = 'http://127.0.0.1:10809';
  const env = envOf({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'example.test', NODE_USE_SYSTEM_CA: '1', CLF_BRIDGE_PORTS: '0', COS_TEST_SECRET: 'private' });
  assert.equal(env.HTTP_PROXY, proxy);
  assert.equal(env.https_proxy, proxy);
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(env.NODE_USE_SYSTEM_CA, '1');
  for (const entry of ['localhost', '127.0.0.1', '::1', 'example.test']) assert.ok(env.NO_PROXY.split(',').includes(entry));
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.CLF_BRIDGE_PORTS, undefined);
  assert.equal(env.COS_TEST_SECRET, undefined);
});
test('lowercase proxy is normalized and direct mode stays direct', () => {
  const env = envOf({ https_proxy: 'http://127.0.0.1:10809' });
  assert.equal(env.HTTPS_PROXY, env.https_proxy);
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.equal(envOf({}).NODE_USE_ENV_PROXY, undefined);
});
test('rejects credentials and conflicting proxy values without printing them', () => {
  assert.throws(() => envOf({ HTTPS_PROXY: 'http://user:secret@localhost:1234' }), /without embedded credentials/);
  assert.throws(() => envOf({ HTTPS_PROXY: 'http://localhost:1234', https_proxy: 'http://localhost:5678' }), /Conflicting proxy/);
});
