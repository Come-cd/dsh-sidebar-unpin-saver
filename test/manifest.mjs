// Manifest / bundle-shape tests for dsh-sidebar-unpin-saver.
//
// Usage: node test/manifest.mjs [package-root]

import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(process.argv[2] ?? join(here, '..'))

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const clientSource = readFileSync(join(root, 'client.js'), 'utf8')
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const patchYml = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

function isFile (rel) {
  const full = resolve(root, rel)
  return full === root || full.startsWith(root + '\\') || full.startsWith(root + '/')
    ? existsSync(full) && statSync(full).isFile()
    : false
}

const checks = []
function check (name, fn) { checks.push({ name, fn }) }

check('package identity', () => {
  assert.equal(pkg.name, 'dsh-sidebar-unpin-saver')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.main, 'lib/index.js')
})

check('exports point at real files', () => {
  assert.equal(pkg.exports['.'], './lib/index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./package.json'], './package.json')
  for (const rel of ['lib/index.js', 'client.js', 'package.json']) {
    assert.ok(isFile(rel), 'missing export target ' + rel)
  }
})

check('declared package files all exist', () => {
  for (const required of ['lib', 'client.js', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(required), 'files[] must include ' + required)
  }
  for (const rel of pkg.files) {
    const full = resolve(root, rel)
    assert.ok(full.startsWith(root), 'files[] entry escapes the package root: ' + rel)
    assert.ok(existsSync(full), 'files[] entry does not exist: ' + rel)
  }
})

check('dsh client manifest', () => {
  assert.equal(pkg.dsh.engines.dsh, '>=0.3.0-rc.1 <0.4.0')
  assert.equal(pkg.engines.node, '>=20')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(Array.isArray(pkg.dsh.client.inject))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'))
  for (const key of ['name', 'description', 'keywords', 'repository', 'homepage', 'bugs']) {
    assert.ok(pkg[key], 'package.json is missing ' + key)
  }
})

check('host half exports a no-op apply', async () => {
  const host = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.apply({}, {}), undefined)
})

check('cordis.patch.yml inserts exactly the sidebar-unpin-saver row', () => {
  const lines = patchYml.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  assert.deepEqual(lines, ['- insert:', '- id: sidebar-unpin-saver', 'name: dsh-sidebar-unpin-saver'])
})

check('client bundle registers one module through window.__ModuleLoader__', () => {
  const registrations = []
  const sandbox = {
    window: { __ModuleLoader__: { load (registration) { registrations.push(registration) } } },
    console: { warn () {}, error () {}, log () {} },
  }
  vm.createContext(sandbox)
  new vm.Script(clientSource, { filename: 'client.js' }).runInContext(sandbox)
  assert.equal(registrations.length, 1)
  const registration = registrations[0]
  assert.equal(registration.id, 'dsh-sidebar-unpin-saver')
  assert.equal(typeof registration.factory, 'function')

  const required = []
  const React = { useSyncExternalStore () {}, createElement () {} }
  const exports = registration.factory((specifier) => {
    required.push(specifier)
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  })
  assert.deepEqual(required, ['react'])
  assert.deepEqual([...exports.inject], ['slots'])
  assert.equal(typeof exports.apply, 'function')
  assert.equal(exports.apply.length, 1)
})

check('client console is a classic browser script, not an ES module', () => {
  assert.match(clientSource, /window\.__ModuleLoader__\.load\(\{/)
  assert.ok(!/^\s*import\s/m.test(clientSource), 'client.js must not contain import statements')
  assert.ok(!/^\s*export\s/m.test(clientSource), 'client.js must not contain export statements')
  assert.ok(clientSource.trimEnd().endsWith('})'), 'client.js must close the ModuleLoader.load call')
})

check('storage key and fixed seat are consistent between code and README', () => {
  assert.match(clientSource, /const STORAGE_KEY = 'dsh\.sidebar\.pins\.v1'/)
  assert.match(clientSource, /const FIXED_PANEL_ID = 'plugins'/)
  assert.ok(readme.includes('dsh.sidebar.pins.v1'), 'README must document the storage key')
  assert.ok(!readme.includes('dsh.sidebar.panelPins.v1'), 'README still mentions the retired storage key')
  assert.ok(!clientSource.includes('dsh.sidebar.panelPins.v1'), 'client.js still uses the retired storage key')
})

check('README describes the component-wrapping approach and verification', () => {
  assert.ok(readme.includes('entry.component'))
  assert.ok(readme.includes('useEntryPins'))
  assert.ok(readme.includes('setPinned'))
  assert.ok(readme.includes('lib/index.js') || readme.includes('dsh.client'))
  assert.ok(readme.includes('test/acceptance.mjs'))
  assert.ok(readme.includes('test/manifest.mjs'))
})

check('referenced test files exist in the package', () => {
  assert.ok(isFile('test/acceptance.mjs'))
  assert.ok(isFile('test/manifest.mjs'))
})

check('npm test script runs both suites', () => {
  assert.equal(pkg.scripts?.test, 'node test/acceptance.mjs && node test/manifest.mjs .')
})

let passed = 0
let failed = 0
for (const c of checks) {
  try {
    await c.fn()
    passed += 1
    console.log(String(passed + failed).padStart(2, '0') + ' ok   - ' + c.name)
  } catch (error) {
    failed += 1
    console.error('not ok - ' + c.name)
    console.error(String(error?.stack ?? error).split('\n').slice(0, 4).join('\n'))
  }
}

console.log('')
console.log(passed + ' passed, ' + failed + ' failed, ' + checks.length + ' total')
if (failed > 0) process.exitCode = 1
