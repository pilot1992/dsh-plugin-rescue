/**
 * Attribution: which installed plugin registered the tool that the provider
 * rejected?
 *
 * DSH keeps no tool→plugin map — `tools.register()` stores only
 * `{ definition, when }`, `tools/change` carries no payload, and plugin
 * inventory lists Loader entries without their tools. Ownership is purely
 * behavioural (the registration is an effect of the registering plugin's
 * fiber), so the only reliable static evidence is the plugin's own source:
 * every tool definition spells its name as a literal.
 *
 * This module therefore searches each installed package for the tool name and
 * ranks what it finds. A hit is evidence, not proof, so callers verify the
 * decision afterwards (disable, then confirm the tool disappeared).
 *
 * @module dsh-plugin-rescue/owners
 */

import fs from 'node:fs'
import path from 'node:path'

/** Text files worth reading: built JavaScript, authored TypeScript, and JSON. */
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.json'])

/** Never part of a plugin's own source. */
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.github', 'dist', '.next', 'coverage', '.pnpm'])

/**
 * One place a tool name was spelled.
 * @typedef {object} Evidence
 * @property {string} file - absolute path.
 * @property {number} line - 1-based.
 * @property {string} text - the trimmed source line.
 * @property {'definition' | 'mention'} strength
 */

/**
 * Walk a directory, yielding regular files up to a depth and count.
 * @param {string} root
 * @param {number} depth
 * @param {number} maxFiles
 * @returns {string[]}
 */
function listFiles(root, depth, maxFiles) {
  /** @type {string[]} */
  const files = []
  /** @type {{ dir: string, depth: number }[]} */
  const queue = [{ dir: root, depth }]
  while (queue.length > 0 && files.length < maxFiles) {
    const current = /** @type {{ dir: string, depth: number }} */ (queue.shift())
    let entries
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (current.depth <= 1) continue
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        queue.push({ dir: full, depth: current.depth - 1 })
        continue
      }
      if (!entry.isFile()) continue
      if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
      if (entry.name.endsWith('.map')) continue
      files.push(full)
      if (files.length >= maxFiles) break
    }
  }
  return files
}

/**
 * Escape a tool name for use inside a regular expression.
 * @param {string} name
 * @returns {string}
 */
function escapeRegExp(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Search one package directory for a tool name.
 *
 * A `name: '<tool>'` occurrence is much stronger than the identifier appearing
 * somewhere in prose: the first is the registration itself, the second is a
 * mention in a description or a test.
 *
 * @param {string} packageDir
 * @param {string} toolName
 * @param {{ maxBytes: number, maxFiles: number }} limits
 * @returns {Evidence[]}
 */
export function scanPackage(packageDir, toolName, limits) {
  const quoted = escapeRegExp(toolName)
  const definitionPattern = new RegExp(String.raw`\bname\s*:\s*['"\x60]${quoted}['"\x60]`)
  const mentionPattern = new RegExp(String.raw`['"\x60]${quoted}['"\x60]`)
  /** @type {Evidence[]} */
  const evidence = []
  for (const file of listFiles(packageDir, 5, limits.maxFiles)) {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      continue
    }
    if (stat.size > limits.maxBytes) continue
    let content
    try {
      content = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!content.includes(toolName)) continue
    const lines = content.split(/\r?\n/)
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      if (!line.includes(toolName)) continue
      if (definitionPattern.test(line)) {
        evidence.push({ file, line: index + 1, text: line.trim().slice(0, 200), strength: 'definition' })
        continue
      }
      if (mentionPattern.test(line)) {
        evidence.push({ file, line: index + 1, text: line.trim().slice(0, 200), strength: 'mention' })
      }
    }
    if (evidence.some(item => item.strength === 'definition')) {
      // The registration site is authoritative; prose in other files adds nothing.
      return evidence.filter(item => item.strength === 'definition').slice(0, 12)
    }
  }
  return evidence.slice(0, 12)
}

/**
 * Tokens too generic to prove anything: `rescue_fixture_tool` matching
 * `dsh-tool-working-directory` on the word "tool" is not evidence.
 */
const GENERIC_TOKENS = new Set([
  'tool', 'tools', 'get', 'set', 'list', 'search', 'run', 'read', 'write', 'create', 'delete',
  'file', 'files', 'data', 'api', 'ui', 'dsh', 'plugin', 'plugins', 'module', 'base', 'core',
  'main', 'index', 'util', 'utils', 'helper', 'host', 'client', 'agent', 'model', 'web', 'http',
  'json', 'text', 'info', 'status', 'test', 'tests', 'docs', 'lib', 'src',
])

/**
 * Rank a package name against a tool name for the case where no source hit
 * exists (for example a plugin that builds tool names dynamically).
 * @param {string} moduleName
 * @param {string} toolName
 * @returns {number}
 */
function nameAffinity(moduleName, toolName) {
  const packageTokens = moduleName.toLowerCase().replace(/^@[^/]+\//, '').split(/[^a-z0-9]+/).filter(Boolean)
  const toolTokens = toolName.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length >= 2 && !GENERIC_TOKENS.has(token))
  if (toolTokens.length === 0) return 0
  let score = 0
  let proven = 0
  for (const token of toolTokens) {
    if (packageTokens.some(candidate => candidate === token)) {
      score += 3
      proven++
    } else if (packageTokens.some(candidate => candidate.startsWith(token) || token.startsWith(candidate))) {
      score += 2
      proven++
    } else if (packageTokens.some(candidate => candidate.includes(token) || token.includes(candidate))) {
      score += 1
      proven++
    }
  }
  // A guess needs at least one non-generic token to hold on to.
  return proven === 0 ? 0 : score
}

/**
 * Build the attribution index.
 * @param {{
 *   inventory: () => Promise<{ rows: import('./manager.js').ManagedRow[], bundles: any[], available: boolean }>,
 *   limits: { maxBytes: number, maxFiles: number },
 *   log: (event: string, detail?: unknown) => void,
 * }}
 */
export function createOwnerIndex({ inventory, limits, log }) {
  /** @type {Map<string, { at: number, result: any }>} */
  const cache = new Map()
  const ttlMs = 60_000

  /**
   * Scan one pass of candidate rows for one tool name.
   * @param {import('./manager.js').ManagedRow[]} rows
   * @param {string} toolName
   * @returns {{ row: any, evidence: Evidence[], score: number }[]}
   */
  function scanRows(rows, toolName) {
    /** @type {{ row: any, evidence: Evidence[], score: number }[]} */
    const hits = []
    for (const row of rows) {
      if (row.moduleName === '') continue
      const packageDir = row.packageDir ?? undefined
      if (packageDir === undefined) continue
      const evidence = scanPackage(packageDir, toolName, limits)
      if (evidence.length === 0) continue
      const definitions = evidence.filter(item => item.strength === 'definition').length
      hits.push({ row, evidence, score: definitions * 10 + (row.enabled ? 3 : 0) + Math.min(evidence.length, 4) })
    }
    hits.sort((left, right) => right.score - left.score)
    return hits
  }

  /**
   * Attribute one tool name to a managed plugin.
   *
   * Search order matters for cost. Profile-installed plugins — the ones a user
   * can actually be asked to fix — are searched first; only when that finds
   * nothing are the shipped `@deepseek-ai/*` packages walked.
   *
   * @param {string} toolName
   * @returns {Promise<{
   *   toolName: string,
   *   moduleName?: string,
   *   bundle?: string,
   *   entryId?: string,
   *   patchId?: string,
   *   packageDir?: string,
   *   evidence: Evidence[],
   *   alternatives: { moduleName: string, score: number }[],
   *   method: 'source' | 'affinity' | 'none',
   * }>}
   */
  async function attribute(toolName) {
    const cached = cache.get(toolName)
    if (cached !== undefined && Date.now() - cached.at < ttlMs) return cached.result

    const { rows } = await inventory()
    const shipped = (row) => row.moduleName.startsWith('@deepseek-ai/')
    let hits = scanRows(rows.filter(row => !shipped(row)), toolName)
    if (hits.length === 0) hits = scanRows(rows.filter(shipped), toolName)

    /** @type {any} */
    let result
    const best = hits[0]
    if (best !== undefined && best.score >= 10) {
      result = {
        toolName,
        moduleName: best.row.moduleName,
        ...best.row.bundle === undefined ? {} : { bundle: best.row.bundle },
        ...best.row.entryId === undefined ? {} : { entryId: best.row.entryId },
        ...best.row.patchId === undefined ? {} : { patchId: best.row.patchId },
        ...best.row.packageDir === undefined ? {} : { packageDir: best.row.packageDir },
        evidence: best.evidence,
        alternatives: hits.slice(1, 4).map(hit => ({ moduleName: hit.row.moduleName, score: hit.score })),
        method: 'source',
      }
    } else {
      const scored = rows
        .map(row => ({ moduleName: row.moduleName, score: nameAffinity(row.moduleName, toolName), row }))
        .filter(entry => entry.score > 0)
        .sort((left, right) => right.score - left.score)
      const candidate = scored[0]
      result = {
        toolName,
        ...candidate === undefined ? {} : { moduleName: candidate.moduleName },
        ...candidate?.row.bundle === undefined ? {} : { bundle: candidate.row.bundle },
        ...candidate?.row.entryId === undefined ? {} : { entryId: candidate.row.entryId },
        ...candidate?.row.patchId === undefined ? {} : { patchId: candidate.row.patchId },
        ...candidate?.row.packageDir === undefined ? {} : { packageDir: candidate.row.packageDir },
        evidence: [],
        alternatives: scored.slice(1, 4).map(entry => ({ moduleName: entry.moduleName, score: entry.score })),
        method: candidate === undefined ? 'none' : 'affinity',
      }
    }
    cache.set(toolName, { at: Date.now(), result })
    log('rescue.attribute', {
      toolName,
      method: result.method,
      moduleName: result.moduleName,
      evidence: result.evidence.slice(0, 3),
    })
    return result
  }

  /** Drop cached attribution, e.g. after the profile changed. */
  function invalidate() {
    cache.clear()
  }

  return { attribute, invalidate }
}
