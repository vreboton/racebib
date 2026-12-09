import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

const validator = fileURLToPath(new URL('../pwa/public-key.mjs', import.meta.url))
const der = curve => generateKeyPairSync('ec', { namedCurve: curve }).publicKey.export({ type: 'spki', format: 'der' })
const env = pin => ({ ...process.env, VITE_OFFLINE_PERMIT_PUBLIC_KEY: pin })

test('release fingerprint matches P-256 SPKI bytes and rejects other curves and malformed pins', () => {
  const key = der('prime256v1')
  const pin = key.toString('base64url')
  assert.equal(execFileSync(process.execPath, [validator], { env: env(pin) }).toString().trim(),
    createHash('sha256').update(key).digest('hex'))
  for (const invalid of ['', pin + '=', der('secp384r1').toString('base64url')]) {
    assert.equal(spawnSync(process.execPath, [validator], { env: env(invalid) }).status, 1)
  }
})

test('root checkpoint service worker serves the shell and leaves API traffic to the network', async () => {
  const worker = readFileSync(new URL('../../race-day-pwa/service-worker.js', import.meta.url), 'utf8')
  const handlers = new Map()
  const site = 'https://checkpoint.example.invalid'
  const manifest = JSON.parse(readFileSync(new URL('../../race-day-pwa/public/manifest.webmanifest', import.meta.url)))
  assert.equal(new URL(manifest.scope, site).href, site + '/')
  vm.runInNewContext(worker, {
    URL, SHELL_VERSION: 'test', SHELL_FILES: ['index.html', 'assets/app.js'],
    self: { registration: { scope: site + '/' }, location: { origin: site },
      addEventListener: (event, handler) => handlers.set(event, handler) },
    caches: { open: async () => ({ match: async url => url }) },
  })
  const fetch = (path, method = 'GET', mode = 'navigate') => {
    let cached
    handlers.get('fetch')({ request: { url: new URL(path, site).href, method, mode },
      respondWith: response => { cached = response } })
    return cached
  }
  assert.equal(await fetch('/'), site + '/index.html')
  assert.equal(await fetch('/assets/app.js'), site + '/assets/app.js')
  assert.equal(fetch('/api/v1/events'), undefined)
  assert.equal(fetch('/api/v1/events', 'POST'), undefined)
  assert.equal(fetch('https://other.example.invalid/index.html'), undefined)
})
