import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectParameters, sanitizeParameters, inspectToolList } from '../lib/schema.js'
import { classifyFailure } from '../lib/classify.js'
import { DEFAULT_NEVER_DISABLE, resolveConfig, resolveNeverDisable } from '../lib/config.js'
import { createTranslator, resolveLanguage } from '../lib/i18n.js'
import { probeContracts } from '../lib/contract.js'
import { buildRepairPrompt } from '../lib/repair.js'
import { createState } from '../lib/state.js'

let checks = 0
function check(label, fn) {
  try {
    fn()
    checks++
    console.log(`ok   ${label}`)
  } catch (error) {
    console.log(`FAIL ${label}\n     ${error.message}`)
    process.exitCode = 1
  }
}

/* ------------------------------------------------------------------ schema */

check('a well-formed tool schema reports no problem', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      repo: { type: 'string', description: 'repo id' },
      include: { type: 'array', items: { type: 'string' } },
      dryRun: { type: 'boolean' },
    },
    required: ['repo'],
  }
  assert.deepEqual(inspectParameters(schema), [])
  assert.equal(sanitizeParameters(schema), undefined)
})

check('the hf_download style bug (required: true) is flagged as fatal-by-kind', () => {
  const problems = inspectParameters({ type: 'object', properties: { repo: { type: 'string' } }, required: true })
  assert.deepEqual(problems.map(problem => problem.kind), ['required-not-array'])
})

check('properties that are not an object are flagged', () => {
  assert.deepEqual(inspectParameters({ type: 'object', properties: true }).map(p => p.kind), ['properties-not-object'])
})

check('a tuple items form is flagged', () => {
  assert.deepEqual(inspectParameters({ type: 'array', items: [{ type: 'string' }] }).map(p => p.kind), ['items-tuple'])
})

check('a bad type and an unsupported keyword are both flagged', () => {
  const problems = inspectParameters({ type: 'objekt', anyOf: [{ type: 'string' }, { type: 'number' }] })
  assert.ok(problems.some(problem => problem.kind === 'bad-type'))
  assert.ok(problems.some(problem => problem.kind === 'unsupported-keyword'))
})

check('a union type is reported as suspect, not as certainly broken', () => {
  const problems = inspectParameters({ type: 'object', properties: { flag: { type: ['string', 'null'] } } })
  assert.deepEqual(problems.map(problem => problem.kind), ['type-union'])
})

check('required naming an undeclared property is flagged', () => {
  const problems = inspectParameters({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] })
  assert.deepEqual(problems.map(problem => problem.kind), ['required-undeclared'])
})

check('nested violations carry the dotted path', () => {
  const problems = inspectParameters({
    type: 'object',
    properties: { filter: { type: 'object', properties: { tags: true } } },
  })
  assert.equal(problems[0].path, 'parameters.properties.filter.properties.tags')
})

check('repair turns required: true into a valid schema', () => {
  const repair = sanitizeParameters({
    type: 'object',
    properties: {
      repo: { type: 'string', required: true },
      dryRun: { type: 'boolean' },
    },
    required: true,
  })
  assert.ok(repair)
  assert.deepEqual(repair.schema.required, ['repo'])
  assert.deepEqual(inspectParameters(repair.schema), [])
  assert.ok(repair.changes.length > 0)
})

check('repair drops an unknown keyword and keeps the rest', () => {
  const repair = sanitizeParameters({ type: 'object', properties: { a: { type: 'string' } }, bogus: 1 })
  assert.equal(repair.schema.bogus, undefined)
  assert.deepEqual(inspectParameters(repair.schema), [])
})

check('repair refuses a schema whose root is not an object', () => {
  const repair = sanitizeParameters({ type: 'string', anyOf: [{ type: 'string' }, { type: 'number' }] })
  assert.ok(repair)
  assert.equal(repair.schema, null)
})

check('inspectToolList finds only the broken tools', () => {
  const findings = inspectToolList([
    { name: 'good', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
    { name: 'bad', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: true } },
  ])
  assert.equal(findings.length, 1)
  assert.equal(findings[0].toolName, 'bad')
})

/* ---------------------------------------------------------------- classify */

check('classifies the real hf_download failure (direct adapter)', () => {
  const incident = classifyFailure({
    message: 'Invalid schema for function \'hf_download\': true is not of type "array"',
    code: 'INVALID_REQUEST',
    status: 400,
  })
  assert.ok(incident)
  assert.deepEqual(incident.toolNames, ['hf_download'])
  assert.ok(incident.providerDetail.includes('hf_download'))
})

check('classifies the pi-ai wrapped form with an escaped quote', () => {
  const incident = classifyFailure({
    message: '400: {"message":"Invalid schema for function \'hf_download\': true is not of type \\"array\\"","type":"invalid_request_error"}',
    code: 'INVALID_REQUEST',
  })
  assert.deepEqual(incident.toolNames, ['hf_download'])
})

check('classifies a positional tools[N] failure', () => {
  const incident = classifyFailure({ message: "Invalid 'tools[7].function.parameters': schema must be an object", code: 'INVALID_REQUEST' })
  assert.ok(incident)
  assert.equal(incident.toolIndex, 7)
})

check('ignores an unrelated transport failure', () => {
  assert.equal(classifyFailure({ message: 'fetch failed', code: 'TRANSPORT' }), undefined)
})

check('ignores a messages-shape rejection', () => {
  assert.equal(classifyFailure({ message: 'Invalid value for messages: expected an array', code: 'INVALID_REQUEST' }), undefined)
})

check('ignores a rate limit', () => {
  assert.equal(classifyFailure({ message: 'Rate limit exceeded, retry after 20s', code: 'RATE_LIMIT' }), undefined)
})

/* ------------------------------------------------------------ configuration */

check('quarantineOnDetect is off by default: a fresh install only reports', () => {
  assert.equal(resolveConfig({}).quarantineOnDetect, false)
  assert.equal(resolveConfig({ quarantineOnDetect: true }).quarantineOnDetect, true)
  assert.equal(resolveConfig({ quarantineOnDetect: 'yes' }).quarantineOnDetect, true)
})

check('the never-disable list defaults to the framework floor', () => {
  const settings = resolveConfig({})
  for (const name of ['dsh-plugin-manager', 'dsh-plugin-rescue', 'dsh-tools', 'cordis-plugin-loader', 'dsh-host-webserver']) {
    assert.ok(settings.neverDisable.includes(name), `${name} must be on the built-in list`)
  }
  assert.equal(settings.neverDisable.length, DEFAULT_NEVER_DISABLE.length)
})

check('configured never-disable entries are merged with the floor, never replacing it', () => {
  const settings = resolveConfig({ neverDisable: ['my-plugin', 'dsh-tools', ' my-plugin ', 'other'] })
  // The floor comes first, unchanged...
  assert.deepEqual(settings.neverDisable.slice(0, DEFAULT_NEVER_DISABLE.length), [...DEFAULT_NEVER_DISABLE])
  // ...and only genuinely new entries are appended, deduplicated.
  assert.deepEqual(settings.neverDisable.slice(DEFAULT_NEVER_DISABLE.length), ['my-plugin', 'other'])
  assert.equal(resolveNeverDisable(['a']).length, DEFAULT_NEVER_DISABLE.length + 1)
})

check('a comma or whitespace separated never-disable string is accepted', () => {
  assert.deepEqual(resolveConfig({ neverDisable: 'a, b\nc' }).neverDisable.slice(-3), ['a', 'b', 'c'])
  assert.deepEqual(resolveConfig({ neverDisable: [] }).neverDisable, [...DEFAULT_NEVER_DISABLE])
  assert.deepEqual(resolveConfig({ neverDisable: 42 }).neverDisable.slice(-1), ['42'])
})

check('language defaults to bilingual and unknown values stay safe', () => {
  assert.equal(resolveConfig({}).language, 'bilingual')
  assert.equal(resolveLanguage('en-US'), 'en')
  assert.equal(resolveLanguage('ZH'), 'zh')
  assert.equal(resolveLanguage('auto'), 'bilingual')
  assert.equal(resolveLanguage('klingon'), 'bilingual')
})

/* ------------------------------------------------------------------- i18n */

check('the translator renders one language or both', () => {
  assert.equal(createTranslator('en').line('A', '甲'), 'A')
  assert.equal(createTranslator('zh').line('A', '甲'), '甲')
  assert.equal(createTranslator('bilingual').line('A', '甲'), 'A\n甲')
  assert.equal(createTranslator('bilingual').line('A', 'A'), 'A')
  assert.equal(createTranslator('bilingual').heading('Facts', '现场'), '## Facts · 现场')
  assert.equal(createTranslator('en').heading('Facts', '现场'), '## Facts')
  assert.equal(createTranslator('zh').heading('Facts', '现场', 3), '### 现场')
})

/* ---------------------------------------------------------------- contracts */

check('a missing internal contract is reported, not thrown', () => {
  const events = []
  const report = probeContracts(
    {
      tools: { register() {} },
      get() {
        throw new Error('no such service')
      },
    },
    (event, detail) => events.push({ event, detail }),
  )
  assert.equal(report.toolSchemas, false)
  assert.equal(report.toolGet, false)
  assert.equal(report.toolRegister, true)
  assert.equal(report.events, false)
  assert.equal(report.systemPrompt, false)
  assert.equal(report.sessions, false)
  assert.ok(report.missing.some(item => item.name === 'tools.schemas()'))
  assert.ok(report.missing.some(item => item.name === 'ctx.on()'))
  assert.ok(report.missing.some(item => item.name === 'sessionController.create()/prompt()'))
  assert.equal(events[0].event, 'rescue.contracts-missing')
})

check('a fully mounted Host reports no missing contract', () => {
  const ctx = {
    tools: {
      schemas: () => [],
      get: () => undefined,
      register: () => {},
    },
    systemPrompt: { section: () => () => {} },
    on: () => () => {},
    get(name) {
      if (name === 'pluginManager') return { listPlugins: async () => [], listBundles: async () => [], setBundleEnabled: async () => ({}) }
      if (name === 'sessionController') return { create: async () => ({}), prompt: async () => ({}) }
      return undefined
    },
  }
  const report = probeContracts(ctx, () => {})
  assert.deepEqual(report.missing, [])
  assert.equal(report.toolSchemas, true)
  assert.equal(report.sessions, true)
  assert.equal(report.managerControl, true)
})

/* ----------------------------------------------------------- repair magazine */

// Fixture paths are temp-dir based: no machine-specific absolute path is baked
// into the repository.
const fakePluginDir = path.join(os.tmpdir(), 'dsh-rescue-fixture', 'demo-plugin')
const fakeEntryFile = path.join(fakePluginDir, 'lib', 'index.js')

const repairInput = {
  target: { moduleName: 'demo-plugin', bundle: 'demo-plugin', packageDir: fakePluginDir },
  toolNames: ['demo_tool'],
  provider: 'demo-provider',
  providerDetail: "Invalid schema for function 'demo_tool': true is not of type \"array\"",
  requestId: 'req-demo',
  evidence: [{ file: fakeEntryFile, line: 12, text: "name: 'demo_tool'," }],
  attribution: 'source hit',
  incidentSessionId: 'session-demo',
  alternatives: [],
}

check('the repair magazine carries the English constraint and the restore command', () => {
  const text = buildRepairPrompt(repairInput)
  // The two things that must never be lost in translation:
  assert.ok(text.includes('Fix only the schema problem that made the request fail'), text)
  assert.ok(text.includes('Do not refactor'), text)
  assert.ok(text.includes('plugin_rescue_restore'), text)
  assert.ok(text.includes('`required: true`'), text)
  // Bilingual by default: English first, Chinese underneath.
  assert.ok(text.includes('## Facts · 现场事实'), text)
  assert.ok(text.includes('只修让请求被拒绝的那个 schema 问题'), text)
  // Evidence and commands are language-neutral.
  assert.ok(text.includes(`${fakeEntryFile}:12`), text)
  assert.ok(text.includes('node --check'), text)
})

check('language "en" produces an English-only magazine', () => {
  const text = buildRepairPrompt({ ...repairInput, language: 'en' })
  // The prose is English only. (The fixture paths themselves may contain
  // non-ASCII characters — a real user's directories can too — so test the
  // template, not the interpolated paths.)
  for (const chinese of ['现场事实', '为什么会这样', '你要做的', '约束', '只修让请求被拒绝的那个 schema 问题', '请在']) {
    assert.equal(text.includes(chinese), false, `"${chinese}" must not appear in the English-only magazine`)
  }
  assert.ok(text.includes('## Facts'), text)
  assert.ok(text.includes('## Constraints'), text)
  assert.ok(text.includes('plugin_rescue_restore'), text)
})

check('language "zh" still works for Chinese users', () => {
  const text = buildRepairPrompt({ ...repairInput, language: 'zh' })
  assert.ok(text.includes('## 现场事实'), text)
  assert.ok(text.includes('只修让请求被拒绝的那个 schema 问题'), text)
})

/* ------------------------------------------------------------ prompt notice */

check('the quarantine notice is English first, Chinese underneath', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-state-'))
  try {
    const state = createState({ dir, maxQuarantinesPerHour: 4, maxRecoveriesPerSession: 2, language: 'bilingual', log: () => {} })
    state.quarantine({ moduleName: 'demo-plugin', toolNames: ['demo_tool'], reason: 'parameters.required: must be an array' })
    const notice = state.notice()
    assert.ok(notice.startsWith('## Plugin rescue status · 插件救援状态'), notice)
    assert.ok(notice.includes('demo-plugin'), notice)
    assert.ok(notice.includes('demo_tool'), notice)
    assert.ok(notice.includes('Do not wait for these tools'), notice)
    assert.ok(notice.includes('不要等待这些工具'), notice)
    state.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${checks} checks passed`)
