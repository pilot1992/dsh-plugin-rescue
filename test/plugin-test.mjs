import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-rescue-'))
const stateDir = path.join(root, 'state')
const profileDir = path.join(root, 'profile')
// The rescue plugin resolves a package directory exactly like the Host does:
// through the profile's own node_modules, so the fixture has to live there.
mkdirSync(profileDir, { recursive: true })
writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'fake-profile', private: true }), 'utf8')
process.env.DSH_PROFILE_DIR = profileDir

const badPackageDir = path.join(profileDir, 'node_modules', 'fake-bad-plugin')
mkdirSync(path.join(badPackageDir, 'lib'), { recursive: true })
writeFileSync(
  path.join(badPackageDir, 'package.json'),
  JSON.stringify({ name: 'fake-bad-plugin', version: '1.0.0', main: './lib/index.js' }),
  'utf8',
)
writeFileSync(
  path.join(badPackageDir, 'lib', 'index.js'),
  [
    'export function apply(ctx) {',
    "  ctx.tools.register({ name: 'bad_tool', description: 'x', parameters: { type: 'object' } })",
    "  ctx.tools.register({ name: 'lone_tool', description: 'y', parameters: { type: 'object' } })",
    '}',
    '',
  ].join('\n'),
  'utf8',
)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let checks = 0
async function check(label, fn) {
  try {
    await fn()
    checks++
    console.log(`ok   ${label}`)
  } catch (error) {
    console.log(`FAIL ${label}\n     ${error.stack ?? error.message}`)
    process.exitCode = 1
  }
}

/* ------------------------------------- the 1.1.0 default: inspect, do not act */

// `quarantineOnDetect` defaults to false, so a fresh install reports a broken
// schema and leaves the plugin alone. This scenario gets its own tiny Host
// because the lifecycle scenario below opts in explicitly.
console.log('--- a fresh install (quarantineOnDetect unset)')
{
  const defaultRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-default-'))
  const defaultRegistry = new Map()
  const defaultHandlers = new Map()
  const defaultDisposers = []
  /** @type {{ name: string, enabled: boolean }[]} */
  const disableCalls = []
  /** @type {string[]} */
  const sessionsCreated = []

  const legacyManager = {
    async listBundles() {
      return [{
        name: 'fake-legacy-plugin',
        enabled: true,
        installed: true,
        availability: 'profile',
        optional: false,
        removable: true,
        official: false,
        overrides: [],
        rows: [{ rowId: 'fake-legacy', moduleName: 'fake-legacy-plugin', entryId: 'include:fake-legacy' }],
      }]
    },
    async listPlugins() {
      return [{
        entryId: 'include:fake-legacy',
        patchId: 'fake-legacy',
        moduleName: 'fake-legacy-plugin',
        enabled: true,
        fiberPhase: 'active',
      }]
    },
    async setBundleEnabled(name, enabled) {
      disableCalls.push({ name, enabled })
      return { changed: true, application: 'applied' }
    },
  }

  const legacyCtx = {
    logger: () => ({ info: () => {}, debug: () => {} }),
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') defaultDisposers.push(disposer)
      return () => {}
    },
    on(event, handler) {
      defaultHandlers.set(event, handler)
      return () => defaultHandlers.delete(event)
    },
    get(name) {
      if (name === 'pluginManager') return legacyManager
      if (name === 'sessionController') {
        return {
          async create() {
            const sessionId = `session-legacy-${sessionsCreated.length + 1}`
            sessionsCreated.push(sessionId)
            return { sessionId }
          },
          async prompt() {
            return { accepted: true }
          },
        }
      }
      return undefined
    },
    tools: {
      register(definition) {
        defaultRegistry.set(definition.name, definition)
        return () => defaultRegistry.delete(definition.name)
      },
      schemas: () => [...defaultRegistry.values()].map(definition => ({ name: definition.name, parameters: definition.parameters })),
      get: name => defaultRegistry.get(name),
    },
    systemPrompt: { section: () => () => {} },
    agents: { list: () => [] },
  }

  apply(legacyCtx, {
    stateDir: path.join(defaultRoot, 'state'),
    startupGraceMs: 0,
    scanIntervalMs: 3_600_000,
    repairCooldownMs: 60_000,
  })

  defaultRegistry.set('legacy_tool', {
    name: 'legacy_tool',
    description: 'legacy',
    parameters: { type: 'object', properties: { repo: { type: 'string' } }, required: true },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({}),
  })
  defaultHandlers.get('tools/change')()
  await sleep(1_000)

  await check('a broken schema is left alone, not disabled', () => {
    assert.deepEqual(disableCalls, [], 'a fresh install must not disable anything')
    assert.equal(defaultRegistry.has('legacy_tool'), true, 'the broken tool must stay registered')
  })

  await check('the report says quarantineOnDetect=false and that nothing was disabled', async () => {
    const value = await defaultRegistry.get('plugin_rescue_status').execute({ includeIncidents: true })
    const rendered = defaultRegistry.get('plugin_rescue_status').output.render({}, value)[0].text
    assert.match(rendered, /quarantineOnDetect=false/, rendered)
    assert.match(rendered, /NOT disabled|未被停用/, rendered)
    assert.equal(value.quarantined, 0)
  })

  await check('no repair Session is opened for a report-only finding', () => {
    assert.deepEqual(sessionsCreated, [])
  })

  await check('a missing tools.schemas() degrades instead of throwing', async () => {
    const degradedCtx = {
      logger: () => ({ info: () => {}, debug: () => {} }),
      effect: () => () => {},
      get: () => undefined,
      tools: {
        register() {},
        // no schemas(), no get()
      },
      systemPrompt: { section: () => () => {} },
      agents: { list: () => [] },
      // no on() at all: the event listeners must be skipped, not thrown
    }
    const registered = new Map()
    degradedCtx.tools.register = definition => registered.set(definition.name, definition)
    apply(degradedCtx, {
      stateDir: path.join(defaultRoot, 'state-degraded'),
      startupGraceMs: 0,
      scanIntervalMs: 3_600_000,
    })
    assert.equal(registered.size, 3, 'the three tools should still be registered')
    const value = await registered.get('plugin_rescue_diagnose').execute({})
    assert.equal(value.ok, false)
    assert.equal(value.degraded, true)
    const rendered = registered.get('plugin_rescue_diagnose').output.render({}, value)[0].text
    assert.match(rendered, /Degraded|已降级/, rendered)
    const status = await registered.get('plugin_rescue_status').execute({})
    const statusText = registered.get('plugin_rescue_status').output.render({}, status)[0].text
    assert.match(statusText, /Degraded|已降级/, statusText)
  })

  for (const dispose of defaultDisposers.reverse()) {
    try {
      await dispose()
    } catch {
      // a fake Host never throws on dispose
    }
  }
  rmSync(defaultRoot, { recursive: true, force: true })
}

/* --------------------------------------------------------------- fake Host */

/** What the fake bad plugin's tools look like right now. */
const badPluginTools = new Map()
/** Every `setBundleEnabled` call, in order. */
const bundleCalls = []
/** Every Session the rescue plugin opened. */
const repairSessions = []
/** Every queued prompt: `{ sessionId, text }`. */
const prompts = []
/** Restrictions applied to a fake Agent scope. */
const denials = []

const registry = new Map()
const handlers = new Map()
const disposers = []
let sectionText
let bundlesEnabled = true

function schemasOf() {
  return [...registry.values()].map(definition => ({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
  }))
}

function notifyChange() {
  const handler = handlers.get('tools/change')
  if (handler !== undefined) handler()
}

function putTool(name, parameters) {
  badPluginTools.set(name, parameters)
  const definition = { name, description: `${name} tool`, parameters, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) }
  registry.set(name, definition)
  notifyChange()
}

function dropTools(names) {
  for (const name of names) registry.delete(name)
  notifyChange()
}

const pluginManager = {
  async listBundles() {
    return [{
      name: 'fake-bad-plugin',
      enabled: bundlesEnabled,
      installed: true,
      availability: 'profile',
      optional: false,
      removable: true,
      official: false,
      overrides: [],
      rows: [{ rowId: 'fake-bad', moduleName: 'fake-bad-plugin', entryId: 'include:fake-bad' }],
    }]
  },
  async listPlugins() {
    return [{
      entryId: 'include:fake-bad',
      patchId: 'fake-bad',
      moduleName: 'fake-bad-plugin',
      enabled: bundlesEnabled,
      fiberPhase: bundlesEnabled ? 'active' : null,
    }]
  },
  async setBundleEnabled(name, enabled) {
    bundleCalls.push({ name, enabled })
    bundlesEnabled = enabled
    if (!enabled) dropTools(badPluginTools.keys())
    else for (const [toolName, parameters] of badPluginTools) {
      registry.set(toolName, {
        name: toolName,
        description: `${toolName} tool`,
        parameters,
        output: { schema: { type: 'object' }, render: () => [] },
        execute: async () => ({}),
      })
    }
    notifyChange()
    return { changed: true, application: 'applied' }
  },
  async setPluginEnabled() {
    return { changed: false, application: 'unaddressable' }
  },
}

const sessionController = {
  async create(request) {
    const sessionId = `session-repair-${repairSessions.length + 1}`
    repairSessions.push({ sessionId, cwd: request?.cwd })
    return { sessionId }
  },
  async prompt(request) {
    prompts.push({ sessionId: String(request.sessionId), text: request.content.map(part => part.text ?? '').join('') })
    return { accepted: true }
  },
}

/** Fake Agent scope: `restrict` records the denial and hides that tool from its view. */
function makeAgent(id) {
  const hidden = new Set()
  return {
    id,
    hidden,
    ctx: {
      tools: {
        schemas: () => schemasOf().filter(schema => !hidden.has(schema.name)),
        get: name => (hidden.has(name) ? undefined : registry.get(name)),
        restrict({ deny }) {
          denials.push({ sessionId: id, deny: [...deny] })
          for (const name of deny) hidden.add(name)
          return () => {
            for (const name of deny) hidden.delete(name)
          }
        },
      },
    },
  }
}

const liveAgents = []

const ctx = {
  logger: () => ({ info: () => {}, debug: () => {} }),
  effect(fn) {
    const disposer = fn()
    if (typeof disposer === 'function') disposers.push(disposer)
    return () => {}
  },
  on(name, handler) {
    handlers.set(name, handler)
    return () => handlers.delete(name)
  },
  get(name) {
    if (name === 'pluginManager') return pluginManager
    if (name === 'sessionController') return sessionController
    return undefined
  },
  tools: {
    register(definition) {
      registry.set(definition.name, definition)
      notifyChange()
      return () => {
        registry.delete(definition.name)
        notifyChange()
      }
    },
    schemas: schemasOf,
    get: name => registry.get(name),
  },
  systemPrompt: {
    section(section) {
      sectionText = section.text
      return () => {}
    },
  },
  agents: { list: () => liveAgents },
}

/* ------------------------------------------------------------------ scenario */

console.log('--- activating plugin-rescue')
apply(ctx, {
  stateDir,
  startupGraceMs: 0,
  scanIntervalMs: 3_600_000,
  repairCooldownMs: 60_000,
  maxQuarantinesPerHour: 4,
  maxRecoveriesPerSession: 2,
  // Opted in for this suite: the lifecycle below is about the auto-quarantine
  // path. The default (report-only) is covered by the scenario at the top.
  quarantineOnDetect: true,
  // One extra name on top of the built-in floor, exercised further down.
  neverDisable: ['fake-never-plugin'],
})

const ourTools = ['plugin_rescue_status', 'plugin_rescue_diagnose', 'plugin_rescue_restore']

await check('registers its three tools', () => {
  for (const name of ourTools) assert.ok(registry.has(name), `${name} is missing`)
})

await check('its own tool schemas are valid (diagnose reports nothing broken)', async () => {
  const value = await registry.get('plugin_rescue_diagnose').execute({})
  assert.equal(value.broken, 0, JSON.stringify(value.findings))
})

await check('the prompt notice is empty while nothing is quarantined', () => {
  assert.equal(sectionText(), '')
})

/* ---- proactive detection ------------------------------------------------- */

console.log('--- a plugin registers a tool with a fatal schema')
putTool('bad_tool', { type: 'object', properties: { repo: { type: 'string' } }, required: true })
await sleep(1000)

await check('quarantines the plugin that owns the broken tool', () => {
  assert.deepEqual(bundleCalls, [{ name: 'fake-bad-plugin', enabled: false }])
  assert.equal(registry.has('bad_tool'), false, 'the broken tool should be gone from the registry')
})

await check('opens one visible repair Session in the plugin package', () => {
  assert.equal(repairSessions.length, 1)
  assert.equal(repairSessions[0].cwd, badPackageDir)
})

await check('the repair task names the provider error, the tool, and the source location', () => {
  assert.equal(prompts.length, 1)
  const text = prompts[0].text
  assert.ok(text.includes('fake-bad-plugin'), text)
  assert.ok(text.includes('bad_tool'), text)
  assert.ok(text.includes(`${path.join(badPackageDir, 'lib', 'index.js')}:2`), text)
  assert.ok(text.includes('required'), text)
  assert.ok(text.includes('plugin_rescue_restore'), text)
})

await check('tells every Agent about the quarantine through the prompt section', () => {
  const notice = sectionText()
  assert.ok(notice.includes('fake-bad-plugin'), notice)
  assert.ok(notice.includes('bad_tool'), notice)
})

await check('status reports the quarantine and the repair Session', async () => {
  const value = await registry.get('plugin_rescue_status').execute({})
  assert.equal(value.quarantined, 1)
  const rendered = registry.get('plugin_rescue_status').output.render({}, value)[0].text
  assert.ok(rendered.includes('fake-bad-plugin'), rendered)
  assert.ok(rendered.includes('session-repair-1'), rendered)
})

await check('does not quarantine the same plugin twice', async () => {
  putTool('bad_tool', { type: 'object', properties: { repo: { type: 'string' } }, required: true })
  await sleep(800)
  assert.equal(bundleCalls.length, 1, 'a second quarantine must not happen')
})

/* ---- restore / re-check -------------------------------------------------- */

console.log('--- restoring while the schema is still broken')
await check('re-enables, re-checks, and quarantines again', async () => {
  const value = await registry.get('plugin_rescue_restore').execute({ bundle: 'fake-bad-plugin' })
  assert.equal(value.ok, false, value.detail)
  assert.ok(value.detail.includes('required'), value.detail)
  assert.deepEqual(bundleCalls.slice(-2), [
    { name: 'fake-bad-plugin', enabled: true },
    { name: 'fake-bad-plugin', enabled: false },
  ])
  assert.equal(registry.has('bad_tool'), false)
})

console.log('--- the schema is fixed, restoring again')
badPluginTools.set('bad_tool', { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] })

await check('restores the plugin and passes the re-check', async () => {
  const value = await registry.get('plugin_rescue_restore').execute({ bundle: 'fake-bad-plugin' })
  assert.equal(value.ok, true, value.detail)
  assert.equal(registry.has('bad_tool'), true, 'the tool should be back')
})

await check('the notice disappears after a successful restore', () => {
  assert.equal(sectionText(), '')
})

await check('diagnose now reports nothing broken', async () => {
  const value = await registry.get('plugin_rescue_diagnose').execute({})
  assert.equal(value.broken, 0)
})

/* ---- reactive heal ------------------------------------------------------- */

console.log('--- a request fails with a tool-schema rejection we did not detect')

// A second plugin whose tool looks fine to the local validator but that the
// provider rejects for its own reason: only the reactive path can catch it.
const reactivePackageDir = path.join(profileDir, 'node_modules', 'fake-reactive-plugin')
mkdirSync(path.join(reactivePackageDir, 'lib'), { recursive: true })
writeFileSync(
  path.join(reactivePackageDir, 'package.json'),
  JSON.stringify({ name: 'fake-reactive-plugin', version: '1.0.0', main: './lib/index.js' }),
  'utf8',
)
writeFileSync(
  path.join(reactivePackageDir, 'lib', 'index.js'),
  "export function apply(ctx) {\n  ctx.tools.register({ name: 'quirky_tool' })\n}\n",
  'utf8',
)
pluginManager.listBundles = async () => [
  {
    name: 'fake-bad-plugin',
    enabled: true,
    installed: true,
    availability: 'profile',
    optional: false,
    removable: true,
    official: false,
    overrides: [],
    rows: [{ rowId: 'fake-bad', moduleName: 'fake-bad-plugin', entryId: 'include:fake-bad' }],
  },
  {
    name: 'fake-reactive-plugin',
    enabled: true,
    installed: true,
    availability: 'profile',
    optional: false,
    removable: true,
    official: false,
    overrides: [],
    rows: [{ rowId: 'fake-reactive', moduleName: 'fake-reactive-plugin', entryId: 'include:fake-reactive' }],
  },
]
pluginManager.listPlugins = async () => [
  { entryId: 'include:fake-bad', patchId: 'fake-bad', moduleName: 'fake-bad-plugin', enabled: true, fiberPhase: 'active' },
  { entryId: 'include:fake-reactive', patchId: 'fake-reactive', moduleName: 'fake-reactive-plugin', enabled: true, fiberPhase: 'active' },
]
registry.set('quirky_tool', {
  name: 'quirky_tool',
  description: 'quirky',
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({}),
})

const agent = makeAgent('session-user-1')
liveAgents.push(agent)
let nextCalls = 0
const handler = handlers.get('agent/request-error')
assert.ok(handler !== undefined, 'agent/request-error listener must be registered')

await check('denies the tool for the affected Agent and quarantines its owner', async () => {
  await handler({
    agent,
    turn: 1,
    step: 1,
    provider: 'deepseek-official',
    failure: {
      message: 'Invalid schema for function \'quirky_tool\': true is not of type "array"',
      code: 'INVALID_REQUEST',
      status: 400,
      requestId: 'req-123',
    },
  }, async () => {
    nextCalls++
    return undefined
  })
  assert.deepEqual(denials, [{ sessionId: 'session-user-1', deny: ['quirky_tool'] }])
  assert.equal(bundleCalls.at(-1).name, 'fake-reactive-plugin')
  assert.equal(bundleCalls.at(-1).enabled, false)
  assert.equal(nextCalls, 1, 'the failing step must be allowed to end normally')
})

await sleep(1200)

await check('queues a follow-up turn so the conversation continues', () => {
  const continuation = prompts.filter(prompt => prompt.sessionId === 'session-user-1')
  assert.equal(continuation.length, 1, JSON.stringify(prompts))
  assert.ok(continuation[0].text.includes('plugin-rescue 自动恢复'), continuation[0].text)
})

await check('the repair Session for the reactive incident exists too', () => {
  const reactive = repairSessions.filter(session => session.cwd === reactivePackageDir)
  assert.equal(reactive.length, 1, JSON.stringify(repairSessions))
})

await check('the request_id from the provider reaches the repair task', () => {
  const text = prompts.find(prompt => prompt.sessionId.startsWith('session-repair') && prompt.text.includes('quirky_tool'))?.text ?? ''
  assert.ok(text.includes('req-123'), text)
})

await check('a second identical failure does not open a second repair Session', async () => {
  const before = repairSessions.length
  await handler({
    agent,
    turn: 1,
    step: 2,
    provider: 'deepseek-official',
    failure: { message: 'Invalid schema for function \'quirky_tool\': true is not of type "array"', code: 'INVALID_REQUEST' },
  }, async () => undefined)
  await sleep(300)
  assert.equal(repairSessions.length, before)
})

/* ---- attribution survives the row leaving the inventory ------------------ */

console.log('--- a second conversation hits the same tool after the plugin is off')

// Once a bundle is switched off, its rows can leave `listPlugins()`. A fresh
// failure then has no source row to scan, so the recorded quarantine has to
// carry the attribution — otherwise it degrades to guessing.
pluginManager.listPlugins = async () => [
  { entryId: 'include:fake-bad', patchId: 'fake-bad', moduleName: 'fake-bad-plugin', enabled: true, fiberPhase: 'active' },
]
const otherAgent = makeAgent('session-user-2')
liveAgents.push(otherAgent)

await check('reuses the recorded attribution and keeps the conversation going', async () => {
  await handler({
    agent: otherAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek-official',
    failure: { message: 'Invalid schema for function \'quirky_tool\': true is not of type "array"', code: 'INVALID_REQUEST' },
  }, async () => undefined)
  await sleep(1200)
  const continuation = prompts.filter(prompt => prompt.sessionId === 'session-user-2')
  assert.equal(continuation.length, 1, JSON.stringify(prompts.map(prompt => prompt.sessionId)))
  assert.ok(continuation[0].text.includes('fake-reactive-plugin'), continuation[0].text)
})

/* --------------------------------------------------- the never-disable list */

console.log('--- a broken schema in a package that must never be disabled')

// Two packages, two reasons to be protected:
// - `dsh-tools` is on the built-in framework floor (the default of `neverDisable`);
// - `fake-never-plugin` was added through the `neverDisable` config of this run.
// Both register a structurally invalid tool, and the plugin must report them
// without switching anything off.
for (const [name, toolName] of [['dsh-tools', 'framework_tool'], ['fake-never-plugin', 'configured_tool']]) {
  const dir = path.join(profileDir, 'node_modules', name)
  mkdirSync(path.join(dir, 'lib'), { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: './lib/index.js' }), 'utf8')
  writeFileSync(
    path.join(dir, 'lib', 'index.js'),
    `export function apply(ctx) {\n  ctx.tools.register({ name: '${toolName}' })\n}\n`,
    'utf8',
  )
}

pluginManager.listBundles = async () => ['fake-bad-plugin', 'fake-reactive-plugin', 'dsh-tools', 'fake-never-plugin'].map(name => ({
  name,
  enabled: true,
  installed: true,
  availability: 'profile',
  optional: false,
  removable: true,
  official: false,
  overrides: [],
  rows: [{ rowId: name, moduleName: name, entryId: `include:${name}` }],
}))
pluginManager.listPlugins = async () => ['fake-bad-plugin', 'fake-reactive-plugin', 'dsh-tools', 'fake-never-plugin'].map(name => ({
  entryId: `include:${name}`,
  patchId: name,
  moduleName: name,
  enabled: true,
  fiberPhase: 'active',
}))
const denyBefore = denials.length
const callsBefore = bundleCalls.length
putTool('framework_tool', { type: 'object', properties: { repo: { type: 'string' } }, required: true })
putTool('configured_tool', { type: 'object', properties: { repo: { type: 'string' } }, required: true })
await sleep(1_200)

await check('a package on the never-disable list is reported, not disabled', () => {
  assert.equal(bundleCalls.length, callsBefore, `no disable call may happen: ${JSON.stringify(bundleCalls.slice(callsBefore))}`)
  assert.equal(registry.has('framework_tool'), true, 'framework_tool must stay registered')
  assert.equal(registry.has('configured_tool'), true, 'configured_tool must stay registered')
  assert.equal(denials.length, denyBefore, 'no Agent denial either')
})

await check('the report names the never-disable reason', async () => {
  const value = await registry.get('plugin_rescue_status').execute({ includeIncidents: true, limit: 30 })
  const rendered = registry.get('plugin_rescue_status').output.render({}, value)[0].text
  assert.match(rendered, /never-disable/, rendered)
  // `fake-reactive-plugin` is still quarantined from the reactive scenario; the
  // two protected packages must not appear among the quarantined records.
  const names = value.records.map(record => record.moduleName)
  assert.ok(!names.includes('dsh-tools'), JSON.stringify(names))
  assert.ok(!names.includes('fake-never-plugin'), JSON.stringify(names))
})

/* --------------------------------------------------------------- teardown */

for (const dispose of disposers.reverse()) {
  try {
    await dispose()
  } catch (error) {
    console.log('dispose error:', error.message)
  }
}
rmSync(root, { recursive: true, force: true })

console.log(`\n${checks} checks passed`)
if (process.exitCode !== undefined) process.exit(process.exitCode)
