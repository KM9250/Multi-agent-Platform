// Offline validation only. Never read a real API key; permit local test servers.
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const local = host => ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(host);
function assertLocal(input) {
  const hostname = input instanceof URL ? input.hostname : typeof input === 'string'
    ? new URL(input).hostname : input?.hostname ?? input?.host ?? 'localhost';
  if (!local(hostname)) throw new Error('OFFLINE_VALIDATION_EXTERNAL_NETWORK_BLOCKED');
}
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => { assertLocal(input instanceof Request ? input.url : input); return nativeFetch(input, init); };
for (const client of [http, https]) {
  for (const method of ['request', 'get']) {
    const original = client[method];
    client[method] = function(input, ...rest) { assertLocal(input); return original.call(this, input, ...rest); };
  }
}
syncBuiltinESMExports();

// Direct execution runs a command with credential variables removed; preload only blocks network.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error('usage: node test/bench/offline.mjs <command> [args...]');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)));
  env.NODE_OPTIONS = '--import=' + JSON.stringify(fileURLToPath(import.meta.url));
  const result = spawnSync(command, args, { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
