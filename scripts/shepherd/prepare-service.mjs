import { accessSync, constants, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const name = 'chat-on-steroids-node';
const allowed = [
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR', 'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XAUTHORITY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GUIX_LOCPATH'
];
function scheme(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid service string');
  return JSON.stringify(value);
}
function executable(file) {
  accessSync(file, constants.X_OK);
  return file;
}
function findSecretTool(env) {
  for (const dir of (env.PATH || '').split(':').filter(path.isAbsolute)) {
    try { return executable(path.join(dir, 'secret-tool')); } catch { /* next */ }
  }
  throw new Error('secret-tool not on PATH. Use guix shell libsecret -- node ... or --secret-tool /absolute/path.');
}
/** The production service has no test port overrides, no credentials and no --show-url. */
export function serviceEnvironment(env, secretTool, checkout = root) {
  const home = env.HOME || homedir();
  if (!path.isAbsolute(home)) throw new Error('Absolute HOME required');
  const runtime = env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid();
  const bus = env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=' + path.join(runtime, 'bus');
  if (!path.isAbsolute(runtime) || !bus.startsWith('unix:')) throw new Error('Local session D-Bus required');
  const paths = [path.dirname(secretTool), path.dirname(process.execPath),
    path.join(checkout, 'resources/rg'), path.join(home, '.guix-home/profile/bin'),
    path.join(home, '.guix-profile/bin'), '/run/current-system/profile/bin',
    ...((env.PATH || '').split(':').filter(path.isAbsolute))];
  const result = allowed.flatMap(key => env[key] ? [key + '=' + env[key]] : []);
  for (const key of ['HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'])
    if (!result.some(row => row.startsWith(key + '='))) result.push(key + '=' + ({ HOME: home, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: bus })[key]);
  // Node's native fetch needs explicit opt-in to proxy environment variables.
  // Never serialize proxy credentials into a generated Scheme configuration.
  const proxy = key => {
    const upper = env[key], lower = env[key.toLowerCase()];
    if (upper && lower && upper !== lower) throw new Error('Conflicting proxy environment variables: ' + key);
    const value = upper || lower;
    if (!value) return null;
    let url;
    try { url = new URL(value); } catch { throw new Error('Invalid proxy URL: ' + key); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || url.pathname !== '/')
      throw new Error('Use an HTTP(S) proxy without embedded credentials: ' + key);
    return value;
  };
  const http = proxy('HTTP_PROXY'), https = proxy('HTTPS_PROXY');
  if (http || https) {
    for (const [key, value] of [['HTTP_PROXY', http || https], ['HTTPS_PROXY', https || http]]) {
      result.push(key + '=' + value, key.toLowerCase() + '=' + value);
    }
    const bypass = [...new Set(['localhost', '127.0.0.1', '::1',
      ...[env.NO_PROXY, env.no_proxy].flatMap(value => (value || '').split(',').map(s => s.trim()).filter(Boolean))])].join(',');
    result.push('NO_PROXY=' + bypass, 'no_proxy=' + bypass, 'NODE_USE_ENV_PROXY=1');
  }
  if (env.NODE_USE_SYSTEM_CA === '1') result.push('NODE_USE_SYSTEM_CA=1');
  result.push('PATH=' + [...new Set(paths)].join(':'));
  return result;
}
export function renderService({ command, directory, environment, logfile, requirement = ['dbus'] }) {
  const strings = values => '(list ' + values.map(scheme).join(' ') + ')';
  if (!requirement.every(item => /^[a-z][a-z0-9-]*$/.test(item))) throw new Error('Invalid service requirement');
  return `;; Generated for the USER Shepherd. Load explicitly; does not start automatically.
(use-modules (shepherd service))
(register-services
 (list
  (service '(${name})
    #:documentation "Chat On Steroids standalone Node daemon"
    #:requirement '(${requirement.join(' ')})
    #:respawn? #f
    #:start (make-forkexec-constructor
             ${strings(command)}
             #:directory ${scheme(directory)}
             #:environment-variables ${strings(environment)}
             #:file-creation-mask #o077
             #:log-file ${scheme(logfile)})
    #:stop (make-kill-destructor #:grace-period 90))))
`;
}
export function prepareService({ profile, secretTool, env = process.env }) {
  const directory = realpathSync(root);
  const target = path.resolve(profile || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), 'chat-on-steroids-node'));
  const helper = secretTool || findSecretTool(env);
  if (!path.isAbsolute(helper) || path.basename(helper) !== 'secret-tool') throw new Error('Use an absolute secret-tool path');
  executable(helper);
  accessSync(path.join(directory, 'out/headless/main.cjs'), constants.R_OK);
  return renderService({
    command: [executable(process.execPath), path.join(directory, 'out/headless/main.cjs'), '--profile', target, 'serve'],
    directory, environment: serviceEnvironment(env, helper, directory),
    logfile: path.join(target, 'shepherd.log')
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { profile: { type: 'string' }, 'secret-tool': { type: 'string' } } });
  process.stdout.write(prepareService({ profile: values.profile, secretTool: values['secret-tool'] }));
}
