/**
 * Durable rescue state: what was switched off, why, and which conversation
 * owns the repair.
 *
 * The file lives under `$DSH_HOME/plugin-rescue/state.json` and is written
 * atomically. It has to survive a restart: a plugin that was quarantined stays
 * off across restarts (the profile patch records that anyway), and the new
 * session keeps its reason on record so a later `plugin_rescue_restore` call
 * knows what it is undoing.
 *
 * @module dsh-plugin-rescue/state
 */

import fs from 'node:fs'
import path from 'node:path'
import { createTranslator } from './i18n.js'

const VERSION = 1
const MAX_INCIDENTS = 80

/**
 * @typedef {object} Quarantine
 * @property {string} moduleName
 * @property {string} [bundle]
 * @property {string} [entryId]
 * @property {string} [patchId]
 * @property {string} [packageDir]
 * @property {string[]} toolNames
 * @property {string} reason
 * @property {string} [signature]
 * @property {number} at
 * @property {string} [repairSessionId]
 * @property {number} [lastRepairAt]
 * @property {number} [restoredAt]
 * @property {string} [restoreReason]
 */

/**
 * @typedef {object} Incident
 * @property {number} at
 * @property {'detect' | 'heal' | 'restore' | 'verify' | 'skip'} kind
 * @property {string} [sessionId]
 * @property {string} [moduleName]
 * @property {string} [toolName]
 * @property {string} [detail]
 */

/**
 * Read the persisted file, tolerating a missing or corrupt one.
 * @param {string} file
 * @param {(event: string, detail?: unknown) => void} log
 * @returns {{ version: number, quarantines: Record<string, Quarantine>, incidents: Incident[] }}
 */
function load(file, log) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    const quarantines = parsed?.quarantines !== null && typeof parsed?.quarantines === 'object' ? parsed.quarantines : {}
    const incidents = Array.isArray(parsed?.incidents) ? parsed.incidents : []
    return { version: VERSION, quarantines, incidents }
  } catch (error) {
    if (file !== '' && fs.existsSync(file)) log('rescue.state-unreadable', String(error))
    return { version: VERSION, quarantines: {}, incidents: [] }
  }
}

/**
 * @param {{
 *   dir: string,
 *   maxQuarantinesPerHour: number,
 *   maxRecoveriesPerSession: number,
 *   language?: string,
 *   log: (event: string, detail?: unknown) => void,
 * }}
 */
export function createState({ dir, maxQuarantinesPerHour, maxRecoveriesPerSession, language, log }) {
  const file = path.join(dir, 'state.json')
  const data = load(file, log)
  const bi = createTranslator(language)
  /** @type {Map<string, number>} */
  const recoveries = new Map()
  let persistTimer

  /** Write the whole document atomically; failures are reported, never thrown. */
  function persist() {
    if (persistTimer !== undefined) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      try {
        fs.mkdirSync(dir, { recursive: true })
        const temporary = `${file}.${process.pid}.tmp`
        fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
        fs.renameSync(temporary, file)
      } catch (error) {
        log('rescue.state-write-failed', String(error))
      }
    }, 120)
    // A pending write must not keep the Host alive.
    persistTimer.unref?.()
  }

  /** Stop the pending write timer; called when the plugin unloads. */
  function dispose() {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
  }

  /** @returns {Incident[]} */
  function incidents() {
    return data.incidents
  }

  /**
   * @param {Omit<Incident, 'at'>} incident
   */
  function push(incident) {
    data.incidents.push({ at: Date.now(), ...incident })
    if (data.incidents.length > MAX_INCIDENTS) data.incidents.splice(0, data.incidents.length - MAX_INCIDENTS)
    persist()
  }

  /** @returns {Quarantine[]} */
  function all() {
    return Object.values(data.quarantines)
  }

  /** @returns {Quarantine[]} */
  function active() {
    return all().filter(record => record.restoredAt === undefined)
  }

  /**
   * @param {string} moduleName
   * @returns {Quarantine | undefined}
   */
  function find(moduleName) {
    return data.quarantines[moduleName]
  }

  /** Automatic disables inside the last hour, for the global brake. */
  function recentQuarantineCount() {
    const since = Date.now() - 60 * 60_000
    return all().filter(record => record.at >= since && record.restoredAt === undefined).length
  }

  /**
   * Record a quarantine, replacing any earlier one for the same plugin.
   * @param {Omit<Quarantine, 'at'>} record
   * @returns {Quarantine}
   */
  function quarantine(record) {
    const stored = { ...record, at: Date.now() }
    data.quarantines[record.moduleName] = stored
    persist()
    return stored
  }

  /**
   * @param {string} moduleName
   * @param {string} sessionId
   */
  function attachRepair(moduleName, sessionId) {
    const record = data.quarantines[moduleName]
    if (record === undefined) return
    record.repairSessionId = sessionId
    record.lastRepairAt = Date.now()
    persist()
  }

  /**
   * @param {string} moduleName
   * @param {string} reason
   */
  function restore(moduleName, reason) {
    const record = data.quarantines[moduleName]
    if (record === undefined) return
    record.restoredAt = Date.now()
    record.restoreReason = reason
    persist()
  }

  /**
   * Count one automatic recovery and report whether the conversation may have
   * another. A conversation that keeps breaking must not be recovered forever.
   * @param {string} sessionId
   * @returns {boolean}
   */
  function claimRecovery(sessionId) {
    const used = recoveries.get(sessionId) ?? 0
    if (used >= maxRecoveriesPerSession) return false
    recoveries.set(sessionId, used + 1)
    return true
  }

  /** @param {string} sessionId */
  function releaseSession(sessionId) {
    recoveries.delete(sessionId)
  }

  /**
   * Whether the global brake allows one more automatic disable.
   * @returns {boolean}
   */
  function mayQuarantine() {
    return recentQuarantineCount() < maxQuarantinesPerHour
  }

  /**
   * The prompt notice every Agent sees while a plugin is quarantined, so the
   * model does not wait for a tool that is temporarily gone.
   * @returns {string}
   */
  function notice() {
    const records = active()
    if (records.length === 0) return ''
    const lines = [
      bi.heading('Plugin rescue status', '插件救援状态'),
      bi.line(
        'plugin-rescue has temporarily disabled the plugins below: their tool schemas are rejected by the model API, which makes a whole conversation unusable. Until they are fixed:',
        'plugin-rescue 已临时停用下列插件（它们的工具 schema 被模型 API 拒绝，会导致整段对话无法进行）。在这些插件修好之前：',
      ),
    ]
    for (const record of records) {
      const englishTools = record.toolNames.length === 0 ? '(tool not identified)' : record.toolNames.join(', ')
      const chineseTools = record.toolNames.length === 0 ? '（未定位到具体工具）' : record.toolNames.join('、')
      lines.push(bi.line(
        `- ${record.moduleName}: tools ${englishTools} are unavailable. Reason: ${record.reason}`,
        `- ${record.moduleName}：工具 ${chineseTools} 暂不可用。原因：${record.reason}`,
      ))
    }
    lines.push(bi.line(
      'Do not wait for these tools, and do not try to re-enable the plugin unless the user asks. Use plugin_rescue_status to see the repair progress.',
      '不要等待这些工具；也不要尝试重新启用插件，除非用户明确要求。用 plugin_rescue_status 查看修复进度。',
    ))
    return lines.join('\n')
  }

  return {
    file,
    active,
    all,
    find,
    incidents,
    push,
    quarantine,
    attachRepair,
    restore,
    claimRecovery,
    releaseSession,
    mayQuarantine,
    notice,
    dispose,
  }
}
