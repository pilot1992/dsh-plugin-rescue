/**
 * Configuration of the rescue plugin.
 *
 * Every field is optional and defensively coerced: the row's `config` is the
 * only input, and a wrong type must never stop the plugin from activating —
 * a broken rescue plugin cannot rescue anything.
 *
 * Two values deserve a comment:
 *
 * - `quarantineOnDetect` defaults to **false**. A fresh install only inspects
 *   and reports; switching another plugin off is opt-in. The brakes
 *   (`maxQuarantinesPerHour`, `repairCooldownMs`) and the never-disable list
 *   still apply when it is turned on.
 * - `neverDisable` is merged with the built-in list rather than replacing it, so
 *   adding one package can never accidentally remove the framework floor.
 *
 * @module dsh-plugin-rescue/config
 */

import os from 'node:os'
import path from 'node:path'

/** Lower/upper bounds for one millisecond field. */
const MINUTE = 60_000
const HOUR = 60 * MINUTE

/**
 * Packages that must never be switched off automatically: the framework floor.
 *
 * This is the default of `neverDisable`, not a hard-coded ceiling — a profile
 * can add to it. `dsh-plugin-rescue` itself is here so the rescue plugin cannot
 * disable the thing that is doing the rescuing.
 *
 * It is a *default* because DSH renames and merges packages: when that happens
 * the list has to be extendable without editing code.
 *
 * @type {readonly string[]}
 */
const DEFAULT_NEVER_DISABLE = [
  'dsh-plugin-manager',
  'dsh-plugin-rescue',
  'cordis-plugin-loader',
  'cordis-plugin-include',
  'cordis-plugin-timer',
  'dsh-tools',
  'dsh-hmr',
  'dsh-api-gateway',
  'dsh-host-webserver',
  'dsh-client-modules',
  'dsh-typert-registry',
  'dsh-api-remotes',
  'dsh-api-remote-access',
  'dsh-client-connection',
  'dsh-host-frontend-static',
  'dsh-host-plugin-inventory',
]

/**
 * Read a boolean with a default.
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function bool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'true' || text === '1' || text === 'yes' || text === 'on') return true
    if (text === 'false' || text === '0' || text === 'no' || text === 'off') return false
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0
  return fallback
}

/**
 * Read an integer within bounds.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function int(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/**
 * Read a non-empty string with a default.
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
function text(value, fallback) {
  const raw = String(value ?? '').trim()
  return raw === '' ? fallback : raw
}

/**
 * Read a list of strings, accepting an array or a comma/whitespace separated
 * string (YAML users write both). Entries are trimmed, empties dropped, and
 * duplicates removed while the first occurrence keeps its position.
 * @param {unknown} value
 * @returns {string[]}
 */
function stringList(value) {
  /** @type {unknown[]} */
  let raw
  if (Array.isArray(value)) raw = value
  else if (typeof value === 'string') raw = value.split(/[\s,;]+/u)
  else if (value === undefined || value === null) raw = []
  else raw = [value]

  /** @type {string[]} */
  const list = []
  for (const entry of raw) {
    const item = String(entry ?? '').trim()
    if (item === '') continue
    if (!list.includes(item)) list.push(item)
  }
  return list
}

/**
 * Merge the configured `neverDisable` list into the built-in floor.
 *
 * Merging (not replacing) is deliberate: a profile that adds one package should
 * not be able to drop `dsh-tools` from the list by accident and end up with the
 * rescue plugin switching off the framework.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function resolveNeverDisable(value) {
  /** @type {string[]} */
  const merged = [...DEFAULT_NEVER_DISABLE]
  for (const item of stringList(value)) {
    if (!merged.includes(item)) merged.push(item)
  }
  return merged
}

/**
 * Resolve the row configuration into the settings this plugin actually uses.
 * @param {unknown} config
 * @returns {{
 *   enabled: boolean,
 *   scanTools: boolean,
 *   quarantineOnDetect: boolean,
 *   healOnRequestError: boolean,
 *   denyForAgent: boolean,
 *   openRepairSession: boolean,
 *   autoContinue: boolean,
 *   language: string,
 *   neverDisable: string[],
 *   startupGraceMs: number,
 *   scanIntervalMs: number,
 *   repairCooldownMs: number,
 *   maxQuarantinesPerHour: number,
 *   maxRecoveriesPerSession: number,
 *   scanMaxBytes: number,
 *   scanMaxFiles: number,
 *   stateDir: string,
 *   dshHome: string,
 * }}
 */
export function resolveConfig(config) {
  const raw = config !== null && typeof config === 'object' ? /** @type {Record<string, unknown>} */ (config) : {}
  const dshHome = text(process.env.DSH_HOME, path.join(os.homedir(), '.dsh'))
  return {
    /** Master switch. `false` leaves the tools registered but every watcher off. */
    enabled: bool(raw.enabled, true),
    /** Validate registered tool schemas whenever the tool set changes. */
    scanTools: bool(raw.scanTools, true),
    /**
     * Inspect and report only; set `true` to also disable the offending plugin.
     * Defaults to `false` so a fresh install never turns someone else's plugin off.
     */
    quarantineOnDetect: bool(raw.quarantineOnDetect, false),
    /** Heal a failed model request that a plugin's tool schema caused. */
    healOnRequestError: bool(raw.healOnRequestError, true),
    /** Deny the offending tool for the affected Agent so its next step is valid. */
    denyForAgent: bool(raw.denyForAgent, true),
    /** Open a fresh session that owns the bug fix. */
    openRepairSession: bool(raw.openRepairSession, true),
    /** Queue a follow-up turn after the affected conversation was healed. */
    autoContinue: bool(raw.autoContinue, true),
    /** `bilingual` (English first, Chinese under it), `en`, or `zh`. */
    language: text(raw.language, 'bilingual'),
    /** Packages that are never disabled automatically; merged with the built-in floor. */
    neverDisable: resolveNeverDisable(raw.neverDisable),
    /** How long after activation the watcher stays quiet, so boot churn settles first. */
    startupGraceMs: int(raw.startupGraceMs, 45_000, 0, 10 * MINUTE),
    /** Periodic re-scan so a schema that appeared during the grace period is still caught. */
    scanIntervalMs: int(raw.scanIntervalMs, 60_000, 10_000, HOUR),
    /** At most one repair session per plugin within this window. */
    repairCooldownMs: int(raw.repairCooldownMs, 30 * MINUTE, MINUTE, 24 * HOUR),
    /** Global brake on automatic disables, so a systemic problem cannot empty the profile. */
    maxQuarantinesPerHour: int(raw.maxQuarantinesPerHour, 4, 1, 20),
    /** Automatic recoveries allowed in one conversation before it is left to the user. */
    maxRecoveriesPerSession: int(raw.maxRecoveriesPerSession, 2, 1, 10),
    /** Per-file read limit while searching a package for one tool name. */
    scanMaxBytes: int(raw.scanMaxBytes, 2 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
    /** Per-package file count limit while searching. */
    scanMaxFiles: int(raw.scanMaxFiles, 400, 20, 5000),
    /** Where quarantine and incident records live. */
    stateDir: path.resolve(text(raw.stateDir, path.join(dshHome, 'plugin-rescue'))),
    dshHome,
  }
}

export { DEFAULT_NEVER_DISABLE }
