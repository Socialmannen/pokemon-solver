const assert = require('node:assert/strict');
const net = require('node:net');
const { resolve, join } = require('node:path');

const root = resolve(process.argv[2]);
const port = 48732;
// Keep the real server process on loopback, including all outgoing HTTP clients.
// In-process workers inherit this guard and share the temporary configuration.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const host = options.host ?? options.hostname ?? 'localhost';
  if (options.path || !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Only loopback TCP is allowed by the local Showdown test');
  }
  return connect.apply(this, args);
};
process.chdir(root);
const config = require(join(root, 'dist/server/config-loader.js')).load();
Object.assign(config, {
  port, bindaddress: '127.0.0.1', ssl: null, noguestsecurity: true, nobattlesearch: true,
  loginserver: 'http://127.0.0.1:1/', remoteladder: false, backdoor: false, consoleips: [],
  repl: false, watchconfig: false, subprocesses: 0, usesqlite: false, crashguard: false,
  logchat: false, logchallenges: false, startuphook: undefined,
});
for (const name of Object.keys(config.subprocessescache)) config.subprocessescache[name] = 0;
assert.equal(config.bindaddress, '127.0.0.1');
require(join(root, 'dist/server/index.js')).readyPromise.then(() => {
  console.log('Full Showdown test listening at ' + port);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
