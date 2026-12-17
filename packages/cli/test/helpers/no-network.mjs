// Preloaded into the CLI (node --import) by tests that must prove a command
// opens no network connection and starts no other program: every such entry
// point throws and is recorded on stderr.
import childProcess from 'node:child_process'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import {syncBuiltinESMExports} from 'node:module'
import net from 'node:net'
import tls from 'node:tls'

const trap = (name, target, key) => {
  target[key] = () => {
    process.stderr.write(`NETWORK-OR-PROCESS-TRAP ${name}\n`)
    throw new Error(`${name} is not allowed in this test`)
  }
}
for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny']) trap(`dns.${key}`, dns, key)
for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6']) trap(`dns.promises.${key}`, dns.promises, key)
for (const key of ['connect', 'createConnection']) trap(`net.${key}`, net, key)
trap('tls.connect', tls, 'connect')
for (const [name, module] of [['http', http], ['https', https]]) for (const key of ['request', 'get']) trap(`${name}.${key}`, module, key)
for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) trap(`child_process.${key}`, childProcess, key)
// ES modules that imported these by name see the traps too.
syncBuiltinESMExports()

// The terminal renderer loads its WebAssembly layout engine from a data: URL; that stays allowed.
const realFetch = globalThis.fetch
globalThis.fetch = (input, ...rest) => {
  if (String(input instanceof Request ? input.url : input).startsWith('data:')) return realFetch(input, ...rest)
  process.stderr.write('NETWORK-OR-PROCESS-TRAP fetch\n')
  return Promise.reject(new Error('fetch is not allowed in this test'))
}
