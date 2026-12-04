import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDirectoryResolver, createManager } from '../lib/manager.js'
import { scanPackage } from '../lib/owners.js'

let checks = 0
function check(label, fn) {
  try {
    fn()
    checks++
    console.log(`ok   ${label}`)
  } catch (error) {
    console.log(`FAIL ${label}\n     ${error.stack ?? error.message}`)
    process.exitCode = 1
  }
}

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-rescue-manager-'))
const profileDir = path.join(root, 'profile')
const packages = {
  'plain-package': { main: './lib/index.js' },
  'exported-package': { main: './lib/index.js', exports: { '.': './lib/index.js' } },
}
for (const [name, manifest] of Object.entries(packages)) {
  const dir = path.join(profileDir, 'node_modules', name)
  mkdirSync(path.join(dir, 'lib'), { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }), 'utf8')
  writeFileSync(path.join(dir, 'lib', 'index.js'), "export function apply(ctx) {\n  ctx.tools.register({ name: 'demo_tool' })\n}\n", 'utf8')
}
writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'fake-profile', private: true }), 'utf8')
process.env.DSH_PROFILE_DIR = profileDir
delete process.env.DSH_INSTALL_DIR

const ctx = { get: () => undefined }
const resolve = createDirectoryResolver(ctx)

check('finds a profile package by its manifest', () => {
  assert.equal(resolve('plain-package'), path.join(profileDir, 'node_modules', 'plain-package'))
})

check('walks up from a main entry point to the package root', () => {
  assert.equal(resolve('exported-package'), path.join(profileDir, 'node_modules', 'exported-package'))
})

check('answers undefined for a package that is not installed', () => {
  assert.equal(resolve('nope-not-installed'), undefined)
})

check('caches nothing for an empty specifier', () => {
  assert.equal(resolve(''), undefined)
})

check('the manager degrades to "unavailable" without pluginManager', async () => {
  const manager = createManager(ctx, { log: () => {} })
  assert.equal(manager.available(), false)
  const inventory = await manager.inventory()
  assert.equal(inventory.available, false)
  assert.deepEqual(inventory.rows, [])
  assert.equal((await manager.setEnabled({ moduleName: 'x' }, false)).application, 'unavailable')
})

check('scanPackage prefers the registration site over prose', () => {
  const evidence = scanPackage(path.join(profileDir, 'node_modules', 'plain-package'), 'demo_tool', { maxBytes: 1e6, maxFiles: 100 })
  assert.equal(evidence.length, 1)
  assert.equal(evidence[0].strength, 'definition')
  assert.ok(evidence[0].file.endsWith('index.js'))
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${checks} checks passed`)
if (process.exitCode !== undefined) process.exit(process.exitCode)
