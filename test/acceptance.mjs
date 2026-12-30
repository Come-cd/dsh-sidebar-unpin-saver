// Acceptance tests for dsh-sidebar-unpin-saver.
//
// These tests feed the real client.js into a simulated DSH browser runtime: a
// module loader, the slot registry (microtask-batched notifications), React
// (useSyncExternalStore + createElement), a renderer that caches an entry's
// inject face on first render while reading entry.component on every render,
// and localStorage. A "restart" reuses the same localStorage and creates every
// other piece fresh (module instance, slot registry, host memory store).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')

const STORAGE_KEY = 'dsh.sidebar.pins.v1'
const FIXED_PANEL_ID = 'plugins'
const ALL_PANELS = Object.freeze([FIXED_PANEL_ID, 'terminal', 'files', 'git', 'browser', 'debug'])
const CLIENT_ID = 'dsh-sidebar-unpin-saver'
const WRAPPED = Symbol.for('dsh-sidebar-unpin-saver.wrapped')
const LOG = '[dsh-sidebar-unpin-saver]'

// ---------------------------------------------------------------- storage ---

function createStorage (options = {}) {
  const map = new Map(Object.entries(options.initial ?? {}))
  const state = {
    getCalls: 0,
    setCalls: 0,
    failGet: options.failGet === true,
    failSet: options.failSet === true,
  }
  const api = {
    getItem (key) {
      state.getCalls += 1
      if (state.failGet) throw new Error('storage read denied')
      const k = String(key)
      return map.has(k) ? map.get(k) : null
    },
    setItem (key, value) {
      state.setCalls += 1
      if (state.failSet) throw new Error('quota exceeded')
      map.set(String(key), String(value))
    },
    removeItem (key) { map.delete(String(key)) },
  }
  return {
    api,
    map,
    state,
    raw (key = STORAGE_KEY) { return map.has(key) ? map.get(key) : null },
    json (key = STORAGE_KEY) { return JSON.parse(map.get(key)) },
    seed (value, key = STORAGE_KEY) {
      map.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    },
  }
}

// -------------------------------------------------------- host memory store ---

// Mirrors ui-sidebar's createPanelPins(): a pure in-memory store that starts
// empty after every restart and knows nothing about localStorage.
function createHostPins () {
  const listeners = new Set()
  let unpinned = Object.freeze([])

  function setPinned (id, pinned) {
    const current = unpinned
    if (id === FIXED_PANEL_ID || pinned !== current.includes(id)) return
    unpinned = Object.freeze(pinned ? current.filter((entry) => entry !== id) : [...current, id])
    for (const listener of [...listeners]) listener()
  }

  const source = {
    subscribe (listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot () { return unpinned },
  }

  return {
    source,
    setPinned,
    get memoryUnpinned () { return unpinned },
  }
}

// ---------------------------------------------------------------- React ---

function createRenderer () {
  const renderer = {
    entry: null,
    tree: undefined,
    renders: 0,
    queued: false,
    subs: [],
    collector: null,
    injectCache: new Map(),
  }

  const React = {
    useSyncExternalStore (subscribe, getSnapshot) {
      const snapshot = getSnapshot()
      const collector = renderer.collector
      if (collector !== null) {
        let active = true
        const unsubscribe = subscribe(() => {
          if (active) renderer.schedule()
        })
        collector.push(() => {
          active = false
          if (typeof unsubscribe === 'function') unsubscribe()
        })
      }
      return snapshot
    },
    createElement (type, props) {
      return { type, props: props ?? {} }
    },
  }

  renderer.schedule = () => {
    if (renderer.queued) return
    renderer.queued = true
    queueMicrotask(() => {
      renderer.queued = false
      renderer.render()
    })
  }

  // Mirrors RootEntry's cachedRootInject(): the inject face (with hooks bound to
  // prop names such as useEntryPins) is computed once per entry and reused.
  renderer.injectedFor = (entry) => {
    if (renderer.injectCache.has(entry)) return renderer.injectCache.get(entry)
    const raw = typeof entry.options.inject === 'function' ? entry.options.inject() : (entry.options.inject ?? {})
    const { hooks, ...rest } = raw
    const bound = { ...rest }
    for (const [name, source] of Object.entries(hooks ?? {})) {
      const hookName = 'use' + name[0].toUpperCase() + name.slice(1)
      bound[hookName] = (selector) => {
        const snapshot = React.useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
        return selector(snapshot)
      }
    }
    const face = Object.freeze(bound)
    renderer.injectCache.set(entry, face)
    return face
  }

  // Mirrors RootEntry: reads entry.component at render time.
  renderer.render = () => {
    const entry = renderer.entry
    if (!entry) return
    const previous = renderer.subs
    const subs = []
    renderer.collector = subs
    try {
      let node = entry.component(renderer.injectedFor(entry))
      while (node && typeof node === 'object' && typeof node.type === 'function') {
        node = node.type(node.props)
      }
      renderer.tree = node
      renderer.renders += 1
    } finally {
      renderer.collector = null
    }
    renderer.subs = subs
    for (const dispose of previous) dispose()
  }

  return { renderer, React }
}

// ----------------------------------------------------------- slot registry ---

function createSlots () {
  const records = new Map()
  const EMPTY = Object.freeze([])
  let dirty = new Set()
  let queued = false

  function record (key) {
    let rec = records.get(key)
    if (!rec) {
      rec = { entries: [], listeners: new Set(), declared: false }
      records.set(key, rec)
    }
    return rec
  }

  function markDirty (key) {
    dirty.add(key)
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      const keys = [...dirty]
      dirty.clear()
      for (const k of keys) {
        const rec = records.get(k)
        if (!rec) continue
        for (const listener of [...rec.listeners]) listener()
      }
    })
  }

  return {
    entriesOfSlot (key) {
      const rec = records.get(key)
      if (!rec || !rec.declared) return EMPTY
      return rec.entries
    },
    subscribe (key, listener) {
      const rec = record(key)
      rec.listeners.add(listener)
      return () => { rec.listeners.delete(listener) }
    },
    register (key, component, inject) {
      const rec = record(key)
      const entry = {
        component,
        options: { name: key, ...(inject !== undefined ? { inject } : {}) },
      }
      rec.entries.push(entry)
      rec.declared = true
      markDirty(key)
      return entry
    },
    notify (key) { markDirty(key) },
    listenerCount (key) { return records.get(key)?.listeners.size ?? 0 },
  }
}

// ------------------------------------------------------------ module loader ---

function loadClientModule (storageApi, React, logs) {
  const registrations = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load (registration) { registrations.push(registration) },
      },
    },
    console: {
      warn: (...args) => { logs.warn.push(args) },
      error: (...args) => { logs.error.push(args) },
      log: () => {},
      info: () => {},
      debug: () => {},
    },
  }
  if (storageApi !== undefined) sandbox.localStorage = storageApi
  vm.createContext(sandbox)
  new vm.Script(clientSource, { filename: 'client.js' }).runInContext(sandbox)

  assert.equal(registrations.length, 1, 'client.js must register exactly one module')
  const registration = registrations[0]
  assert.equal(registration.id, CLIENT_ID)
  assert.equal(typeof registration.factory, 'function')

  const required = []
  const exports = registration.factory((specifier) => {
    required.push(specifier)
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  })
  assert.ok(exports && typeof exports === 'object', 'factory must return the module exports')
  assert.ok(Array.isArray(exports.inject))
  assert.deepEqual([...exports.inject], ['slots'])
  assert.equal(typeof exports.apply, 'function')
  return { registration, exports, required }
}

// ----------------------------------------------------------------- world ---

function createWorld (options = {}) {
  const store = options.storage ?? createStorage()
  const hostPins = createHostPins()
  const slots = createSlots()
  const { renderer, React } = createRenderer()
  const logs = { warn: [], error: [] }
  const sidebar = { props: null, renders: 0 }

  // Stand-in for ui-sidebar's SidebarRoot: reads the unpinned list through the
  // injected useEntryPins hook and the list of visible panels from it.
  function FakeSidebar (props) {
    sidebar.props = props
    sidebar.renders += 1
    const unpinned = [...props.useEntryPins((ids) => ids)]
    const panels = ALL_PANELS.filter((id) => id === FIXED_PANEL_ID || !unpinned.includes(id))
    return { kind: 'SidebarRoot', panels, unpinned, marker: props.marker }
  }

  // Stand-in for ui-sidebar's injectProps(): the real, in-memory pin props.
  const injection = () => ({
    setPinned: hostPins.setPinned,
    marker: 'kept',
    hooks: { entryPins: hostPins.source },
  })

  // Renderer listens for sidebar mutations and renders the latest entry.
  slots.subscribe('sidebar', () => {
    const entries = slots.entriesOfSlot('sidebar')
    if (entries.length === 0) return
    renderer.entry = entries[entries.length - 1]
    renderer.schedule()
  })

  const world = {
    storage: store,
    hostPins,
    slots,
    renderer,
    logs,
    sidebar,
    FakeSidebar,
    injection,
    entries: [],
    ctx: null,
    module: null,
  }

  world.registerSidebar = (component = FakeSidebar) => {
    const entry = slots.register('sidebar', component, injection)
    world.entries.push(entry)
    return entry
  }

  world.applyPlugin = () => {
    world.module = loadClientModule(options.withStorage === false ? undefined : store.api, React, logs)
    const ctx = {
      slots: options.slotsService === false ? undefined : slots,
      effects: [],
      effect (fn) {
        const dispose = fn()
        this.effects.push(dispose)
        return dispose
      },
      dispose () {
        while (this.effects.length > 0) {
          const dispose = this.effects.pop()
          if (typeof dispose === 'function') dispose()
        }
      },
    }
    world.ctx = ctx
    world.module.exports.apply(ctx)
    return world
  }

  world.disposePlugin = () => { world.ctx?.dispose() }

  return world
}

async function settle () {
  for (let i = 0; i < 8; i++) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

// "plugin-first": the plugin activates before the sidebar entry registers.
// "sidebar-first": the sidebar registers and renders once with the built-in
// in-memory props, then the plugin activates and the next render wraps it.
async function bootWorld (options = {}) {
  const world = createWorld(options)
  if (options.order === 'plugin-first') {
    world.applyPlugin()
    if (options.registerSidebar !== false) world.registerSidebar()
  } else {
    if (options.registerSidebar !== false) world.registerSidebar()
    await settle()
    world.applyPlugin()
    world.renderer.schedule()
  }
  await settle()
  return world
}

// ----------------------------------------------------------------- tests ---

const tests = []
function test (name, fn) { tests.push({ name, fn }) }

test('fresh profile: every panel is pinned and boot leaves storage untouched', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  const tree = world.renderer.tree
  assert.deepEqual(tree.unpinned, [])
  assert.deepEqual(tree.panels, [...ALL_PANELS])
  assert.equal(tree.marker, 'kept')
  assert.equal(world.storage.raw(), null)
  assert.equal(world.storage.state.setCalls, 0)
})

test('unpin writes localStorage synchronously and hides the panel on the next render', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  world.sidebar.props.setPinned('terminal', false)
  assert.deepEqual(world.storage.json(), ['terminal'])
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal'])
  assert.ok(!world.renderer.tree.panels.includes('terminal'))
  assert.ok(world.renderer.tree.panels.includes(FIXED_PANEL_ID))
  assert.deepEqual(world.hostPins.memoryUnpinned, [], 'the host in-memory store is bypassed')
  assert.equal(world.entries[0][WRAPPED], true)
})

test('re-pinning removes the id and persists it', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  world.sidebar.props.setPinned('git', false)
  await settle()
  world.sidebar.props.setPinned('git', true)
  assert.deepEqual(world.storage.json(), [])
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, [])
  assert.ok(world.renderer.tree.panels.includes('git'))
})

test('unpinning several panels preserves their order', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  world.sidebar.props.setPinned('terminal', false)
  world.sidebar.props.setPinned('git', false)
  world.sidebar.props.setPinned('browser', false)
  assert.deepEqual(world.storage.json(), ['terminal', 'git', 'browser'])
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal', 'git', 'browser'])
  assert.deepEqual(world.renderer.tree.panels, [FIXED_PANEL_ID, 'files', 'debug'])
})

test('restart restores the unpinned list before the first wrapped render', async () => {
  const first = await bootWorld({ order: 'plugin-first' })
  first.sidebar.props.setPinned('terminal', false)
  first.sidebar.props.setPinned('git', false)
  await settle()

  const second = await bootWorld({ storage: first.storage, order: 'plugin-first' })
  assert.deepEqual(second.hostPins.memoryUnpinned, [], 'host memory starts empty on every launch')
  assert.equal(second.sidebar.renders, 1, 'the sidebar is rendered once, already restored')
  assert.deepEqual(second.renderer.tree.unpinned, ['terminal', 'git'])
  assert.deepEqual(second.renderer.tree.panels, [FIXED_PANEL_ID, 'files', 'browser', 'debug'])
  assert.deepEqual(second.storage.json(), ['terminal', 'git'], 'restoring does not rewrite storage')
})

test('a change made after a restart survives the next restart', async () => {
  const storage = createStorage({ initial: { [STORAGE_KEY]: JSON.stringify(['terminal', 'git']) } })
  const first = await bootWorld({ storage, order: 'plugin-first' })
  assert.deepEqual(first.renderer.tree.unpinned, ['terminal', 'git'])

  first.sidebar.props.setPinned('terminal', true)
  first.sidebar.props.setPinned('browser', false)
  await settle()
  assert.deepEqual(storage.json(), ['git', 'browser'])

  const second = await bootWorld({ storage, order: 'plugin-first' })
  assert.deepEqual(second.renderer.tree.unpinned, ['git', 'browser'])
  assert.deepEqual(second.renderer.tree.panels, [FIXED_PANEL_ID, 'terminal', 'files', 'debug'])
})

test('redundant pin and unpin calls neither write nor notify', async () => {
  const storage = createStorage()
  const world = await bootWorld({ storage, order: 'plugin-first' })
  const setPinned = world.sidebar.props.setPinned
  const beforeSets = storage.state.setCalls
  const beforeRenders = world.sidebar.renders

  setPinned('terminal', true) // already pinned
  await settle()
  assert.equal(storage.state.setCalls, beforeSets)
  assert.equal(world.sidebar.renders, beforeRenders)

  setPinned('terminal', false)
  setPinned('terminal', false) // duplicate unpin
  await settle()
  assert.deepEqual(storage.json(), ['terminal'])
  assert.equal(storage.state.setCalls, beforeSets + 1)
  assert.equal(world.sidebar.renders, beforeRenders + 1, 'one real change causes one render')

  setPinned('terminal', true)
  setPinned('terminal', true) // duplicate repin
  await settle()
  assert.deepEqual(storage.json(), [])
  assert.equal(storage.state.setCalls, beforeSets + 2)
  assert.equal(world.sidebar.renders, beforeRenders + 2)
})

test('the plugins seat can never be unpinned or written', async () => {
  const storage = createStorage()
  const world = await bootWorld({ storage, order: 'plugin-first' })
  const beforeRenders = world.sidebar.renders

  world.sidebar.props.setPinned(FIXED_PANEL_ID, false)
  await settle()
  assert.equal(storage.raw(), null)
  assert.equal(storage.state.setCalls, 0)
  assert.equal(world.sidebar.renders, beforeRenders)
  assert.deepEqual(world.renderer.tree.unpinned, [])
  assert.ok(world.renderer.tree.panels.includes(FIXED_PANEL_ID))

  world.sidebar.props.setPinned('git', false)
  assert.deepEqual(storage.json(), ['git'])
  await settle()
  assert.ok(world.renderer.tree.panels.includes(FIXED_PANEL_ID))
})

test('saved data is sanitized: only strings survive and the fixed seat is dropped', async () => {
  const storage = createStorage({
    initial: { [STORAGE_KEY]: JSON.stringify(['terminal', 42, null, 'plugins', { id: 'x' }, 'git']) },
  })
  const world = await bootWorld({ storage, order: 'plugin-first' })
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal', 'git'])
  assert.ok(!world.renderer.tree.panels.includes('terminal'))
  assert.ok(world.renderer.tree.panels.includes(FIXED_PANEL_ID))

  world.sidebar.props.setPinned('files', false)
  assert.deepEqual(storage.json(), ['terminal', 'git', 'files'])
})

test('unreadable JSON or a non-array value degrades to all pinned', async () => {
  for (const bad of ['{not json', '{"unpinned":["git"]}', '"terminal"', '42', 'null']) {
    const storage = createStorage({ initial: { [STORAGE_KEY]: bad } })
    const world = await bootWorld({ storage, order: 'plugin-first' })
    assert.deepEqual(world.renderer.tree.unpinned, [], 'malformed value ' + JSON.stringify(bad) + ' must degrade')
    assert.deepEqual(world.renderer.tree.panels, [...ALL_PANELS])

    world.sidebar.props.setPinned('git', false)
    await settle()
    assert.deepEqual(storage.json(), ['git'], 'a later real action rewrites valid data')
    assert.deepEqual(world.renderer.tree.unpinned, ['git'])
  }
})

test('a failed write is logged but the toggle still renders in memory', async () => {
  const storage = createStorage()
  const world = await bootWorld({ storage, order: 'plugin-first' })
  storage.state.failSet = true

  assert.doesNotThrow(() => world.sidebar.props.setPinned('terminal', false))
  assert.equal(storage.raw(), null)
  assert.equal(world.logs.error.length, 1)
  assert.equal(world.logs.error[0][0], LOG)
  assert.match(String(world.logs.error[0][1]), /could not save the unpinned panel list/)

  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal'])

  storage.state.failSet = false
  world.sidebar.props.setPinned('git', false)
  assert.deepEqual(storage.json(), ['terminal', 'git'])
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal', 'git'])
})

test('a failed read degrades to all pinned and later writes still work', async () => {
  const storage = createStorage({ initial: { [STORAGE_KEY]: JSON.stringify(['git']) } })
  storage.state.failGet = true
  const world = await bootWorld({ storage, order: 'plugin-first' })
  assert.deepEqual(world.renderer.tree.unpinned, [])
  assert.equal(world.logs.error.length, 0, 'read failures are swallowed silently')

  storage.state.failGet = false
  world.sidebar.props.setPinned('terminal', false)
  assert.deepEqual(storage.json(), ['terminal'])
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal'])
})

test('without localStorage the sidebar keeps working in memory', async () => {
  const world = await bootWorld({ order: 'plugin-first', withStorage: false })
  assert.deepEqual(world.renderer.tree.unpinned, [])
  assert.doesNotThrow(() => world.sidebar.props.setPinned('terminal', false))
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['terminal'])
  world.sidebar.props.setPinned('terminal', true)
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, [])
  assert.equal(world.logs.error.length, 0)
  assert.equal(world.storage.state.setCalls, 0)
})

test('a sidebar registered after activation is wrapped with the restored pins', async () => {
  const storage = createStorage({ initial: { [STORAGE_KEY]: JSON.stringify(['git']) } })
  const world = await bootWorld({ storage, order: 'plugin-first', registerSidebar: false })
  assert.equal(world.entries.length, 0)
  assert.equal(world.renderer.tree, undefined)

  const entry = world.registerSidebar()
  await settle()
  assert.equal(entry[WRAPPED], true)
  assert.notEqual(entry.component, world.FakeSidebar)
  assert.equal(entry.component.displayName, 'SidebarPinPersist')
  assert.deepEqual(world.renderer.tree.unpinned, ['git'])
  assert.ok(!world.renderer.tree.panels.includes('git'))
})

test('a sidebar rendered before activation is wrapped on the next render using the cached inject face', async () => {
  const storage = createStorage({ initial: { [STORAGE_KEY]: JSON.stringify(['git']) } })
  const world = createWorld({ storage })
  const entry = world.registerSidebar()
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, [], 'before activation only the empty host store is visible')
  const cachedFace = world.renderer.injectedFor(entry)

  world.applyPlugin()
  assert.notEqual(entry.component, world.FakeSidebar)
  world.renderer.schedule()
  await settle()

  assert.equal(world.renderer.injectedFor(entry), cachedFace, 'the renderer cached inject face is not replaced')
  assert.deepEqual(world.renderer.tree.unpinned, ['git'], 'the wrapper restores pins despite the cached inject face')
  assert.equal(world.renderer.tree.marker, 'kept', 'unrelated injected props still reach the sidebar')

  world.sidebar.props.setPinned('terminal', false)
  await settle()
  assert.deepEqual(world.renderer.tree.unpinned, ['git', 'terminal'])
})

test('repeated slot notifications never wrap the entry twice', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  const entry = world.entries[0]
  const wrapper = entry.component
  const rendersBefore = world.sidebar.renders

  for (let i = 0; i < 3; i++) {
    world.slots.notify('sidebar')
    await settle()
  }
  assert.equal(entry.component, wrapper)
  assert.equal(entry[WRAPPED], true)
  assert.equal(world.sidebar.renders, rendersBefore + 3, 'one render per notification, no nested wrappers')
})

test('a replacement sidebar entry is wrapped again', async () => {
  const world = await bootWorld({ order: 'plugin-first' })
  const firstEntry = world.entries[0]
  const firstWrapper = firstEntry.component

  function Replacement (props) {
    return world.FakeSidebar(props)
  }
  const second = world.registerSidebar(Replacement)
  await settle()
  assert.equal(world.entries.length, 2)
  assert.notEqual(second.component, Replacement)
  assert.equal(second.component.displayName, 'SidebarPinPersist')
  assert.equal(firstEntry.component, firstWrapper, 'the old entry is left untouched')

  world.sidebar.props.setPinned('git', false)
  await settle()
  assert.deepEqual(world.storage.json(), ['git'])
  assert.deepEqual(world.renderer.tree.unpinned, ['git'])
})

test('disposing stops wrapping new entries while saved data stays behind', async () => {
  const storage = createStorage({ initial: { [STORAGE_KEY]: JSON.stringify(['git']) } })
  const world = await bootWorld({ storage, order: 'plugin-first' })
  assert.deepEqual(world.renderer.tree.unpinned, ['git'])

  world.disposePlugin()
  function Late (props) {
    return world.FakeSidebar(props)
  }
  const late = world.registerSidebar(Late)
  await settle()
  assert.equal(late.component, Late, 'after dispose the plugin no longer wraps')
  assert.deepEqual(world.renderer.tree.unpinned, [], 'the built-in in-memory store is back in charge')
  assert.equal(storage.raw(), JSON.stringify(['git']), 'saved data is left intact')
})

test('a missing slot registry only warns and leaves storage alone', async () => {
  const storage = createStorage()
  const world = await bootWorld({ storage, order: 'sidebar-first', slotsService: false, registerSidebar: false })
  assert.equal(world.logs.warn.length, 1)
  assert.equal(world.logs.warn[0][0], LOG)
  assert.match(String(world.logs.warn[0][1]), /slot registry unavailable/)
  assert.equal(storage.state.setCalls, 0)
  assert.equal(storage.raw(), null)
})

// ------------------------------------------------------------------ runner ---

let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    passed += 1
    console.log(String(passed + failed).padStart(2, '0') + ' ok   - ' + t.name)
  } catch (error) {
    failed += 1
    console.error('not ok - ' + t.name)
    console.error(String(error?.stack ?? error).split('\n').slice(0, 6).join('\n'))
  }
}

console.log('')
console.log(passed + ' passed, ' + failed + ' failed, ' + tests.length + ' total')
if (failed > 0) process.exitCode = 1
