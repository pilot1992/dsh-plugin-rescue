/**
 * Agent-facing tools of the rescue plugin.
 *
 * Three tools cover the whole life cycle: look at what is broken right now
 * (`plugin_rescue_diagnose`), see what the rescue plugin already did
 * (`plugin_rescue_status`), and put a repaired plugin back
 * (`plugin_rescue_restore`). The repair Session opened by the rescue plugin is
 * expected to finish with the last one.
 *
 * Tool descriptions and rendered output are English-first with Chinese
 * underneath (see `lib/i18n.js`): the model reads the description, the user
 * reads the rendered card, and neither should be locked to one language.
 *
 * @module dsh-plugin-rescue/tools
 */

import { createTranslator } from './i18n.js'

/**
 * @param {Date} date
 * @param {string} mode
 */
function stamp(date, mode) {
  return date.toLocaleString(mode === 'en' ? 'en-GB' : 'zh-CN', { hour12: false })
}

/**
 * @typedef {object} ToolDeps
 * @property {any} settings
 * @property {any} state
 * @property {any} manager
 * @property {any} owners
 * @property {any} log
 * @property {any} [contracts]
 * @property {(reason?: string) => Promise<any>} scanNow
 * @property {(moduleName: string) => Promise<{ ok: boolean, detail: string }>} restore
 * @property {() => Promise<{ toolName: string, problems: any[], fatal: any[], attribution: any }[]>} diagnose
 * @property {() => string[]} processDenials
 */

const STATUS_DESCRIPTION = [
  'Shows the current state of plugin-rescue: which plugins are quarantined and why, which session owns the repair, and the most recent incidents.',
  'Look here first when "a tool that worked a minute ago has disappeared"; put a plugin back with plugin_rescue_restore.',
  '',
  '看 plugin-rescue 现在的状态：哪些插件被临时停用、为什么、哪个新会话在修它，以及最近发生的事故记录。',
  '排查「刚才能用现在不能用了」「某某工具怎么不见了」时先看它；恢复插件用 plugin_rescue_restore。',
].join('\n')

const STATUS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    includeIncidents: {
      type: 'boolean',
      description: 'Include the most recent incidents (default true).\n是否附带最近的事故记录（默认 true）。',
    },
    limit: {
      type: 'integer',
      description: 'How many recent incidents to include (1-30, default 12).\n最多附带几条事故记录（1–30，默认 12）。',
    },
  },
}

const STATUS_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    quarantined: { type: 'integer' },
    note: { type: 'string' },
  },
  required: ['ok'],
}

const DIAGNOSE_DESCRIPTION = [
  'Inspects the parameter schema of every registered Agent tool and reports the writings the model API is guaranteed to reject (required not an array, properties not an object, tuple items, a misspelled type, ...), plus which installed plugin registered each one (matched on the `name` literal in its source, with file:line).',
  'Read-only: it never disables anything. Use it after installing a plugin, or to answer "is anything in here able to break the conversation right now".',
  '',
  '体检当前所有已注册 Agent 工具的参数 schema：把模型 API 一定会拒绝的写法（required 不是数组、properties 不是对象、items 用元组、type 拼错等）挑出来，',
  '并指出每个工具是被哪个已安装插件注册的（按源码里的 name 字面量判断，附 file:line）。只读，不会停用任何东西。',
  '刚装完插件、或想确认「现在还有没有会炸对话的东西」时用它。',
].join('\n')

const DIAGNOSE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    includeSuspect: {
      type: 'boolean',
      description: 'Also list suspect-but-maybe-legal writings such as anyOf / $ref, which function calling does not support (default false).\n是否也列出「可疑但未必非法」的写法，例如函数调用不支持的 anyOf / $ref（默认 false）。',
    },
    limit: {
      type: 'integer',
      description: 'How many tools to list (1-60, default 20).\n最多列出多少个工具（1–60，默认 20）。',
    },
  },
}

const DIAGNOSE_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    broken: { type: 'integer' },
    suspect: { type: 'integer' },
    degraded: { type: 'boolean' },
    note: { type: 'string' },
  },
  required: ['ok'],
}

const RESTORE_DESCRIPTION = [
  'Restores a plugin that plugin-rescue quarantined: re-enables it, waits for it to restart, and re-scans its tool schemas.',
  'If the schema is still invalid it disables the plugin again and names the field that is still wrong, so calling it after a fix is the verification step.',
  'This is the closing action of a temporary quarantine; the repair Session ends with it.',
  '',
  '把一个被 plugin-rescue 临时停用的插件恢复回来：重新启用、重启插件、复扫它的工具 schema。',
  '复扫仍然不合法时会立刻再次停用并告诉你具体哪个字段还没改好——所以修完插件后再调它，能直接得到验证结论。',
  '这是「临时停用」的收尾动作；修复会话的最后一件事就是调它。',
].join('\n')

const RESTORE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    bundle: {
      type: 'string',
      description: 'Plugin package name, i.e. the one that was quarantined (for example dsh-huggingface). Use plugin_rescue_status for the exact name.\n插件包名（就是被停用的那个，例如 dsh-huggingface）。用 plugin_rescue_status 查准确名字。',
    },
  },
  required: ['bundle'],
}

const RESTORE_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    detail: { type: 'string' },
  },
  required: ['ok', 'detail'],
}

/**
 * Build the three tool definitions.
 * @param {ToolDeps} deps
 * @returns {any[]}
 */
export function createTools(deps) {
  const { settings, state, manager, scanNow, restore, diagnose, processDenials } = deps
  const bi = createTranslator(settings?.language)
  const contracts = deps.contracts ?? { toolSchemas: true, sessions: true }

  /* ------------------------------------------------------ plugin_rescue_status */

  const status = {
    name: 'plugin_rescue_status',
    description: STATUS_DESCRIPTION,
    parameters: STATUS_PARAMETERS,
    output: {
      schema: STATUS_OUTPUT,
      render(_args, value) {
        const lines = []
        lines.push(bi.line(
          value.quarantined === 0
            ? 'Plugin rescue: no plugin is quarantined.'
            : `Plugin rescue: ${value.quarantined} plugin(s) quarantined.`,
          value.quarantined === 0
            ? '插件救援：没有插件处于临时停用状态。'
            : `插件救援：当前有 ${value.quarantined} 个插件被临时停用。`,
        ))
        if (value.quarantined !== 0) {
          lines.push(bi.line(
            'Quarantined plugins (temporarily disabled because their tool schema is rejected by the model API):',
            '以下插件被 plugin-rescue 临时停用（它们的工具 schema 被模型 API 拒绝）：',
          ))
          for (const record of value.records) {
            lines.push(bi.line(
              `- ${record.moduleName}: tools ${record.tools}; reason: ${record.reason}`,
              `- ${record.moduleName}：工具 ${record.tools}；原因：${record.reason}`,
            ))
            lines.push(bi.line(
              `  disabled at ${record.since}${record.repairSessionId === undefined ? '' : `; repair Session ${record.repairSessionId}`}`,
              `  停用于 ${record.since}${record.repairSessionId === undefined ? '' : `；修复会话 ${record.repairSessionId}`}`,
            ))
          }
        }
        if (value.incidents.length > 0) {
          lines.push('')
          lines.push(bi.line('Recent incidents:', '最近的事故：'))
          for (const incident of value.incidents) {
            const who = incident.moduleName === undefined ? '' : `${incident.moduleName} `
            const tool = incident.toolName === undefined ? '' : `[${incident.toolName}] `
            lines.push(`- ${incident.at} ${incident.kind} ${who}${tool}${incident.detail}`)
          }
        }
        if (value.notes.length > 0) {
          lines.push('')
          lines.push(...value.notes)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const includeIncidents = args?.includeIncidents !== false
      const limit = typeof args?.limit === 'number' ? Math.min(30, Math.max(1, Math.trunc(args.limit))) : 12
      const records = state.active().map(record => ({
        moduleName: record.moduleName,
        tools: record.toolNames.length === 0 ? '（未定位 / not identified）' : record.toolNames.join('、'),
        reason: record.reason,
        since: stamp(new Date(record.at), bi.mode),
        ...record.repairSessionId === undefined ? {} : { repairSessionId: record.repairSessionId },
        ...record.restoreReason === undefined ? {} : { restoreReason: record.restoreReason },
      }))
      const incidents = includeIncidents
        ? state.incidents().slice(-limit).reverse().map(incident => ({
          at: stamp(new Date(incident.at), bi.mode),
          kind: incident.kind,
          ...incident.moduleName === undefined ? {} : { moduleName: incident.moduleName },
          ...incident.toolName === undefined ? {} : { toolName: incident.toolName },
          ...incident.sessionId === undefined ? {} : { sessionId: incident.sessionId },
          detail: incident.detail ?? '',
        }))
        : []
      /** @type {string[]} */
      const notes = []
      if (!manager.available()) {
        notes.push(bi.line(
          'Note: this profile has no pluginManager mounted, so plugin-rescue cannot disable or restore plugins.',
          '注意：这个 profile 没有挂 pluginManager，plugin-rescue 无法停用或恢复插件。',
        ))
      }
      try {
        const controller = deps.controller?.()
        if (controller === undefined) {
          notes.push(bi.line(
            'Note: this Host cannot create Sessions (sessionController is not mounted), so no repair Session is opened on failure.',
            '注意：这个 Host 不能新建会话（sessionController 未挂载），插件故障时不会自动开修复会话。',
          ))
        }
      } catch {
        // optional probe
      }
      if (contracts.toolSchemas === false) {
        notes.push(bi.line(
          'Degraded: ctx.tools.schemas() is unavailable on this Host, so schema inspection is off.',
          '已降级：这个 Host 没有 ctx.tools.schemas()，schema 体检不可用。',
        ))
      }
      const denied = processDenials()
      if (denied.length > 0) {
        notes.push(bi.line(
          `${denied.length} conversation(s) temporarily deny the offending tool (lifted when the plugin is restored).`,
          `${denied.length} 个会话因为事故临时禁用了出问题的工具（恢复插件后会自动解禁）。`,
        ))
      }
      return {
        ok: true,
        quarantined: records.length,
        records,
        incidents,
        notes,
        stateFile: state.file,
      }
    },
  }

  /* ---------------------------------------------------- plugin_rescue_diagnose */

  const diagnoseTool = {
    name: 'plugin_rescue_diagnose',
    description: DIAGNOSE_DESCRIPTION,
    parameters: DIAGNOSE_PARAMETERS,
    output: {
      schema: DIAGNOSE_OUTPUT,
      render(args, value) {
        const lines = []
        if (value.degraded === true) {
          lines.push(bi.line(
            'Degraded: this Host does not expose ctx.tools.schemas(), so nothing could be inspected.',
            '已降级：这个 Host 没有提供 ctx.tools.schemas()，无法体检。',
          ))
          for (const note of value.notes ?? []) lines.push(note)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (value.broken === 0) {
          lines.push(bi.line(
            'No tool schema would make the model API reject a request.',
            '没有发现模型 API 一定会拒绝的工具 schema。',
          ))
        } else {
          lines.push(bi.line(
            `Found ${value.broken} tool schema(s) that would make the model request fail:`,
            `发现 ${value.broken} 个工具的参数 schema 会让模型请求被拒绝：`,
          ))
          for (const finding of value.findings) {
            lines.push(`- ${finding.toolName}${finding.moduleName === undefined ? '（未定位注册插件 / owner not identified）' : ` ← ${finding.moduleName}`}`)
            for (const problem of finding.problems) lines.push(`  ${problem}`)
            for (const hit of finding.evidence) lines.push(bi.line(`  registration site: ${hit}`, `  注册位置：${hit}`))
            if (finding.note !== undefined) lines.push(`  ${finding.note}`)
          }
        }
        if (args?.includeSuspect === true && value.suspects.length > 0) {
          lines.push('')
          lines.push(bi.line(
            'Suspect (not certainly invalid, but some providers reject it):',
            '可疑（未必非法，但部分提供方会拒绝）：',
          ))
          for (const suspect of value.suspects) lines.push(`- ${suspect.toolName}：${suspect.problems.join('；')}`)
        }
        if (value.quarantined?.length > 0) {
          lines.push('')
          lines.push(bi.line(
            `Currently quarantined: ${value.quarantined.join(', ')}`,
            `当前处于临时停用：${value.quarantined.join('、')}`,
          ))
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const limit = typeof args?.limit === 'number' ? Math.min(60, Math.max(1, Math.trunc(args.limit))) : 20
      const includeSuspect = args?.includeSuspect === true
      if (contracts.toolSchemas === false) {
        return {
          ok: false,
          degraded: true,
          broken: 0,
          suspect: 0,
          findings: [],
          suspects: [],
          quarantined: [],
          notes: [bi.line(
            'ctx.tools.schemas() is unavailable on this Host, so plugin_rescue_diagnose cannot inspect anything.',
            '这个 Host 没有 ctx.tools.schemas()，plugin_rescue_diagnose 无法体检。',
          )],
        }
      }
      const inspected = await diagnose()
      const findings = inspected.filter(item => item.fatal.length > 0).slice(0, limit).map((item) => {
        const method = item.attribution?.method
        return {
          toolName: item.toolName,
          problems: item.fatal.map(problem => problem.text),
          moduleName: item.attribution?.moduleName,
          evidence: (item.attribution?.evidence ?? []).map(hit => `${hit.file}:${hit.line}`),
          ...method === 'source'
            ? {}
            : {
                note: method === 'affinity'
                  ? bi.line('the registrar could not be found in any source; the package name is a guess.', '注册者没能在源码里直接搜到，包名是猜的。')
                  : bi.line('no installed package mentions this tool name in its source; the owner is unknown.', '没有任何已装插件的源码里出现这个工具名，归属未知。'),
              },
        }
      })
      const suspects = includeSuspect
        ? inspected.filter(item => item.fatal.length === 0).slice(0, limit).map(item => ({
          toolName: item.toolName,
          problems: item.problems.map(problem => problem.text),
        }))
        : []
      return {
        ok: true,
        broken: findings.length,
        suspect: suspects.length,
        degraded: false,
        findings,
        suspects,
        quarantined: state.active().map(record => record.moduleName),
      }
    },
  }

  /* ----------------------------------------------------- plugin_rescue_restore */

  const restoreTool = {
    name: 'plugin_rescue_restore',
    description: RESTORE_DESCRIPTION,
    parameters: RESTORE_PARAMETERS,
    output: {
      schema: RESTORE_OUTPUT,
      render(_args, value) {
        return [{ type: 'text', text: value.ok ? `✅ ${value.detail}` : `❌ ${value.detail}` }]
      },
    },
    async execute(args) {
      const bundle = typeof args?.bundle === 'string' ? args.bundle.trim() : ''
      if (bundle === '') {
        return {
          ok: false,
          detail: bi.line(
            'bundle must not be empty: pass the package name of the quarantined plugin.',
            'bundle 不能为空：填被停用的插件包名。',
          ),
        }
      }
      const outcome = await restore(bundle)
      if (!outcome.ok) return { ok: false, detail: outcome.detail }
      return { ok: true, detail: outcome.detail }
    },
  }

  return [status, diagnoseTool, restoreTool]
}

export { DIAGNOSE_PARAMETERS, RESTORE_PARAMETERS, STATUS_PARAMETERS }
