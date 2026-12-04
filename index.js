/**
 * DeepSeek Harness 插件救援（plugin-rescue）· Host 半部。
 *
 * 一个插件的工具 `parameters` 写错，就会让模型 API 拒绝**整次**请求，于是那段
 * 对话此后每一轮都失败——用户看到的就是「整个 DSH 都不能用了」。这个插件专门
 * 处理这种事故：
 *
 * 1. **盯**（detect）：工具集合一变化就校验每个 `parameters`；结构上必然非法的
 *    立刻定位到注册它的插件。
 * 2. **停**（quarantine）：把插件临时停用（写 profile 的启用状态，可逆），这样
 *    坏 schema 从请求里彻底消失。
 * 3. **救**（heal）：万一还是撞上模型 API 的拒绝（我们没预料到的规则），从错误
 *    文本里解析出工具名，定位插件、停用、给受影响的 Agent 禁掉这个工具，然后
 *    自动补一轮让对话接着走。
 * 4. **修**（repair）：单开一个新的会话，把现场证据（错误原文、插件目录、
 *    注册位置 file:line）和修复要求交给它；修完用 `plugin_rescue_restore`
 *    恢复插件并复验。
 *
 * 所有判断都留证据：每条事故都记进 `$DSH_HOME/plugin-rescue/state.json`，
 * `plugin_rescue_status` 可以随时查。
 *
 * **Contracts.** `tools.schemas()`, the `tools/change` and `agent/request-error`
 * events, `sessionController` and `systemPrompt.section()` are internal DSH
 * APIs, not published ones. Every one of them is probed once at activation
 * (`lib/contract.js`); a missing one switches off exactly the capability that
 * needs it and is reported, never thrown. See `README.md#platform--limitations`.
 *
 * @module dsh-plugin-rescue
 */

import { classifyFailure } from './lib/classify.js'
import { resolveConfig } from './lib/config.js'
import { probeContracts } from './lib/contract.js'
import { createTranslator } from './lib/i18n.js'
import { createManager } from './lib/manager.js'
import { createOwnerIndex } from './lib/owners.js'
import { createRepairer } from './lib/repair.js'
import { SchemaProblem, inspectParameters } from './lib/schema.js'
import { createState } from './lib/state.js'
import { createTools } from './lib/tools.js'

/** Loader 里显示的名字。 */
export const name = 'plugin-rescue'

/**
 * 工具注册表与提示词装配是两条硬依赖；`pluginManager` 与 `sessionController`
 * 用 `ctx.get()` 取，缺了只降级不报错（headless profile 也能装上）。
 */
export const inject = ['tools', 'systemPrompt']

/**
 * 结构上必然非法的违规类型：任何 JSON Schema 校验器都会拒绝它们，不存在
 * 「某些提供方容忍」的余地，因此可以直接作为停用依据。
 */
const FATAL_PROBLEMS = new Set([
  'not-object',
  'required-not-array',
  'required-not-strings',
  'required-undeclared',
  'required-on-non-object',
  'properties-not-object',
  'properties-on-non-object',
  'items-tuple',
  'items-on-non-array',
  'bad-type',
  'enum-not-array',
  'enum-not-scalars',
  'enum-on-container',
  'additionalProperties-not-boolean',
  'oneOf-not-array',
])

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  // Deliberately not unref'd: the awaiting caller needs the timer to fire.
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * A logger that works with the Host logger when present and never throws.
 * @param {any} ctx
 * @returns {(event: string, detail?: unknown) => void}
 */
function makeLogger(ctx) {
  /** @type {any} */
  let bound
  try {
    if (typeof ctx.logger === 'function') bound = ctx.logger('plugin-rescue')
  } catch {
    bound = undefined
  }
  return (event, detail) => {
    let tail = ''
    if (detail !== undefined) {
      try {
        tail = ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
      } catch {
        tail = ` ${String(detail)}`
      }
    }
    const line = `${event}${tail}`
    for (const method of ['info', 'debug']) {
      try {
        if (typeof bound?.[method] === 'function') {
          bound[method](line)
          return
        }
      } catch {
        // fall through to console
      }
    }
    try {
      console.log(`[plugin-rescue] ${line}`)
    } catch {
      // a Host without console: nothing else to do
    }
  }
}

/** @param {string} moduleName @returns {boolean} */
function isShipped(moduleName) {
  return moduleName.startsWith('@deepseek-ai/')
}

/**
 * Human-readable reason from a set of schema problems.
 * @param {SchemaProblem[]} problems
 * @returns {string}
 */
function reasonOf(problems) {
  return problems.map(problem => problem.text).join('; ')
}

/**
 * @param {any} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)
  const log = makeLogger(ctx)
  const bi = createTranslator(settings.language)
  // Probe before building anything that depends on a Host contract, so the
  // report exists even when half the profile is unavailable.
  const contracts = probeContracts(ctx, log)
  const neverDisable = new Set(settings.neverDisable)
  const state = createState({
    dir: settings.stateDir,
    maxQuarantinesPerHour: settings.maxQuarantinesPerHour,
    maxRecoveriesPerSession: settings.maxRecoveriesPerSession,
    language: settings.language,
    log,
  })
  const manager = createManager(ctx, { log })
  const owners = createOwnerIndex({
    inventory: manager.inventory,
    limits: { maxBytes: settings.scanMaxBytes, maxFiles: settings.scanMaxFiles },
    log,
  })
  const repairer = createRepairer({
    ctx,
    state,
    log,
    cooldownMs: settings.repairCooldownMs,
    language: settings.language,
  })

  const startedAt = Date.now()
  /** @type {Map<string, number>} 每个会话最近一次自动恢复的时间。 */
  const lastRecovery = new Map()
  /** @type {Map<string, (() => void)[]>} 每个会话因救援而加的工具限制。 */
  const sessionDenials = new Map()
  /** @type {Map<string, number>} 已经报告过的「可疑但非必然非法」的问题。 */
  const reportedSuspects = new Map()
  /** @type {Map<string, number>} 已经报告过的「必然非法但现在不会停用」的问题。 */
  const reportedBlocked = new Map()

  // A missing contract is not fatal, but it must not be silent either: the
  // record shows up in plugin_rescue_status like any other incident.
  if (contracts.missing.length > 0) {
    state.push({
      kind: 'skip',
      detail: bi.line(
        `This Host is missing ${contracts.missing.length} internal contract(s): ${contracts.missing.map(item => `${item.name} (${item.impact})`).join('; ')}`,
        `这个 Host 缺少 ${contracts.missing.length} 个内部契约：${contracts.missing.map(item => `${item.name}（${item.impactZh}）`).join('；')}`,
      ),
    })
  }

  /**
   * Install one Host event listener, degrading instead of throwing.
   * @param {string} event
   * @param {(...args: any[]) => any} handler
   * @returns {boolean} whether the listener is installed
   */
  function listen(event, handler) {
    if (!contracts.events) {
      log('rescue.listener-skipped', { event, reason: 'ctx.on is not available' })
      return false
    }
    try {
      ctx.effect(() => ctx.on(event, handler), `plugin-rescue: ${event}`)
      return true
    } catch (error) {
      log('rescue.listener-failed', { event, error: String(error) })
      return false
    }
  }

  ctx.effect(() => () => {
    state.dispose()
    for (const disposers of sessionDenials.values()) {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // the Agent may already be disposed
        }
      }
    }
    sessionDenials.clear()
  })

  /* ------------------------------------------------------------------ helpers */

  /**
   * 停用并记录。返回是否真的停掉了。
   * @param {{
   *   target: any,
   *   toolNames: string[],
   *   reason: string,
   *   providerDetail?: string,
   *   signature?: string,
   *   origin: 'detect' | 'heal',
   *   sessionId?: string,
   * }} input
   * @returns {Promise<{ disabled: boolean, detail: string }>}
   */
  async function quarantine(input) {
    const { target, toolNames, reason } = input
    const moduleName = String(target.moduleName ?? '')
    if (moduleName === '') {
      return {
        disabled: false,
        detail: bi.line(
          'cannot tell which plugin registered this tool',
          '无法判断是哪个插件注册了这个工具',
        ),
      }
    }

    const known = state.find(moduleName)
    if (known !== undefined && known.restoredAt === undefined) {
      return {
        disabled: false,
        detail: bi.line(
          `${moduleName} was already quarantined at ${new Date(known.at).toISOString()}`,
          `${moduleName} 之前已经被停用（${new Date(known.at).toLocaleString()}）`,
        ),
      }
    }
    if (neverDisable.has(moduleName) || isShipped(moduleName)) {
      state.push({
        kind: 'skip',
        moduleName,
        toolName: toolNames[0],
        sessionId: input.sessionId,
        detail: bi.line(
          `refusing to disable ${moduleName} automatically: it is on the never-disable list (framework floor or configured neverDisable): ${reason}`,
          `不想自动停用 ${moduleName}：它在 never-disable 名单里（框架地基层或配置的 neverDisable）：${reason}`,
        ),
      })
      return {
        disabled: false,
        detail: bi.line(
          `${moduleName} is on the never-disable list (framework floor or configured neverDisable); plugin-rescue only reports it`,
          `${moduleName} 在 never-disable 名单里（框架地基层或配置的 neverDisable），plugin-rescue 只报告、不停用`,
        ),
      }
    }
    if (!state.mayQuarantine()) {
      state.push({
        kind: 'skip',
        moduleName,
        toolName: toolNames[0],
        sessionId: input.sessionId,
        detail: bi.line(
          `the hourly limit for automatic disables is reached (maxQuarantinesPerHour=${settings.maxQuarantinesPerHour}): ${reason}`,
          `每小时自动停用次数已达上限（maxQuarantinesPerHour=${settings.maxQuarantinesPerHour}）：${reason}`,
        ),
      })
      return {
        disabled: false,
        detail: bi.line(
          'the hourly limit for automatic disables is reached; giving up on the disable',
          '每小时自动停用次数已达上限，已放弃自动停用',
        ),
      }
    }

    const result = await manager.setEnabled(target, false)
    if (!result.changed) {
      state.push({
        kind: 'skip',
        moduleName,
        toolName: toolNames[0],
        sessionId: input.sessionId,
        detail: bi.line(
          `the disable did not take effect (${result.application}): ${result.detail ?? reason}`,
          `停用没有生效（${result.application}）：${result.detail ?? reason}`,
        ),
      })
      return {
        disabled: false,
        detail: bi.line(
          `the disable did not take effect: ${result.application}${result.detail === undefined ? '' : ` (${result.detail})`}`,
          `停用没有生效：${result.application}${result.detail === undefined ? '' : `（${result.detail}）`}`,
        ),
      }
    }

    // 等 loader 把这一行真正卸载干净，再确认工具确实消失了。
    let stillThere = false
    for (let attempt = 0; attempt < 6; attempt++) {
      await delay(150)
      stillThere = toolNames.some(name => {
        try {
          return ctx.tools.get(name) !== undefined
        } catch {
          return false
        }
      })
      if (!stillThere) break
    }

    state.quarantine({
      moduleName,
      ...target.bundle === undefined ? {} : { bundle: target.bundle },
      ...target.entryId === undefined ? {} : { entryId: target.entryId },
      ...target.patchId === undefined ? {} : { patchId: target.patchId },
      ...target.packageDir === undefined ? {} : { packageDir: target.packageDir },
      toolNames,
      reason,
      ...input.signature === undefined ? {} : { signature: input.signature },
      // Keep the repair history across a re-break so the cooldown still holds
      // and the same conversation is not opened twice.
      ...known?.lastRepairAt === undefined ? {} : { lastRepairAt: known.lastRepairAt },
      ...known?.repairSessionId === undefined ? {} : { repairSessionId: known.repairSessionId },
    })
    state.push({
      kind: input.origin === 'detect' ? 'detect' : 'heal',
      moduleName,
      toolName: toolNames[0],
      sessionId: input.sessionId,
      detail: bi.line(
        `disabled (${result.application}): ${reason}`,
        `已停用（${result.application}）：${reason}`,
      ),
    })
    log('rescue.quarantined', { moduleName, toolNames, application: result.application, stillThere })

    const english = result.application === 'applied'
      ? `Temporarily disabled ${moduleName}.`
      : `Temporarily disabled ${moduleName}. Note: this change reports "${result.application}"${result.application === 'restart-required' ? ' — DSH has to restart before it is really unloaded' : ''}.`
    const chinese = result.application === 'applied'
      ? `已临时停用 ${moduleName}。`
      : `已临时停用 ${moduleName}。（注意：这次变更的生效状态是 ${result.application}${result.application === 'restart-required' ? '，需要重启 DSH 才会真正卸载' : ''}）`
    return {
      disabled: true,
      detail: `${bi.line(english, chinese)}${stillThere
        ? bi.line(
          ' The tool is still registered, so the unload was incomplete and the next turn may fail again.',
          ' 但工具仍然存在，说明停用未完全卸载，下一轮可能会重复失败。',
        )
        : ''}`,
    }
  }

  /**
   * 给某个 Agent 禁掉一个工具（只影响这个 Agent，可撤销）。
   * @param {any} agent
   * @param {string[]} toolNames
   * @returns {boolean}
   */
  function denyForAgent(agent, toolNames) {
    if (!settings.denyForAgent) return false
    const scoped = agent?.ctx
    if (scoped === undefined || typeof scoped.tools?.restrict !== 'function') return false
    /** @type {(() => void)[]} */
    const disposers = []
    const known = []
    for (const name of toolNames) {
      try {
        if (scoped.tools.get(name) === undefined) continue
      } catch {
        // treat an unreadable registry as "still there"
      }
      known.push(name)
    }
    if (known.length === 0) return false
    try {
      disposers.push(scoped.tools.restrict({ deny: known }))
    } catch (error) {
      log('rescue.restrict-failed', { toolNames: known, error: String(error) })
      return false
    }
    const sessionId = String(agent.id ?? '')
    const existing = sessionDenials.get(sessionId) ?? []
    sessionDenials.set(sessionId, [...existing, ...disposers])
    return true
  }

  /**
   * 撤销某个会话因救援而加的全部限制。
   * @param {string} sessionId
   */
  function releaseDenials(sessionId) {
    const disposers = sessionDenials.get(sessionId)
    if (disposers === undefined) return
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // already gone
      }
    }
    sessionDenials.delete(sessionId)
  }

  /**
   * 恢复某个会话：补一轮让对话继续。
   * @param {string} sessionId
   * @param {string} moduleName
   * @param {string[]} toolNames
   * @returns {Promise<boolean>}
   */
  async function continueSession(sessionId, moduleName, toolNames) {
    if (!settings.autoContinue) return false
    if (!contracts.sessions) {
      state.push({
        kind: 'skip',
        sessionId,
        moduleName,
        detail: bi.line(
          'cannot queue a follow-up turn: sessionController.prompt() is not mounted on this Host',
          '不能补一轮：这个 Host 没有挂载 sessionController.prompt()',
        ),
      })
      return false
    }
    if (!state.claimRecovery(sessionId)) {
      state.push({
        kind: 'skip',
        sessionId,
        moduleName,
        detail: bi.line(
          'this conversation used up its automatic recoveries; leaving it to the user',
          '这个会话的自动恢复次数已用尽，交给用户决定',
        ),
      })
      return false
    }
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.prompt !== 'function') return false
    const englishTools = toolNames.length === 0 ? 'that tool' : toolNames.join(', ')
    const chineseTools = toolNames.length === 0 ? '那个工具' : toolNames.join('、')
    const text = [
      bi.line(
        `(plugin-rescue auto-recovery: the previous model request failed because the tool ${englishTools} registered by plugin ${moduleName} has a tool schema that the model API rejects. The plugin has been quarantined and that tool is now denied in this conversation, so requests go through again.)`,
        `（plugin-rescue 自动恢复：上一步的模型请求失败了，原因是插件 ${moduleName} 提供的工具 ${chineseTools} 的 schema 不合法，被模型 API 拒绝。插件已临时停用，这个工具在本会话已禁用，现在请求可以正常发出了。）`,
      ),
      bi.line(
        'Please continue with the user\'s previous request. Do not explain plugin internals unless the user asks, and do not try to call that tool.',
        '请接着完成用户上一条要求。不必向用户解释插件细节，除非用户问起；也不要尝试调用那个工具。',
      ),
    ].join('\n')
    try {
      await controller.prompt({
        requestId: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
      lastRecovery.set(sessionId, Date.now())
      state.push({
        kind: 'heal',
        sessionId,
        moduleName,
        detail: bi.line('queued a follow-up turn', '已补一轮继续对话'),
      })
      return true
    } catch (error) {
      log('rescue.continue-failed', { sessionId, error: String(error) })
      return false
    }
  }

  /**
   * 完整的事故处理：定位 → 停用 → 开修复会话。
   * @param {{
   *   toolNames: string[],
   *   toolIndex?: number,
   *   provider?: string,
   *   providerDetail: string,
   *   requestId?: string,
   *   sessionId?: string,
   *   origin: 'detect' | 'heal',
   * }} incident
   * @returns {Promise<{ handled: boolean, moduleName?: string, detail: string, repairSessionId?: string }>}
   */
  async function investigate(incident) {
    const toolNames = [...new Set(incident.toolNames.filter(name => typeof name === 'string' && name !== ''))]
    if (toolNames.length === 0) {
      return {
        handled: false,
        detail: bi.line(
          'the error text names no tool, so the owning plugin cannot be located',
          '错误文本里没有工具名，无法定位插件',
        ),
      }
    }
    /** @type {string[]} */
    const details = []
    /** @type {string[]} */
    const quarantinedModules = []
    /** @type {string | undefined} */
    let repairSessionId
    let handled = false

    for (const toolName of toolNames.slice(0, 2)) {
      // A tool that was quarantined before keeps its attribution on record. That
      // matters because the row can leave the plugin inventory once its bundle is
      // switched off, which would send a second failure down the guessing path.
      const recorded = state.all().find(record => record.restoredAt === undefined && record.toolNames.includes(toolName))
      const target = recorded !== undefined
        ? {
            toolName,
            moduleName: recorded.moduleName,
            ...recorded.bundle === undefined ? {} : { bundle: recorded.bundle },
            ...recorded.entryId === undefined ? {} : { entryId: recorded.entryId },
            ...recorded.patchId === undefined ? {} : { patchId: recorded.patchId },
            ...recorded.packageDir === undefined ? {} : { packageDir: recorded.packageDir },
            evidence: [],
            alternatives: [],
            method: 'source',
          }
        : await owners.attribute(toolName)
      if (target.method === 'none' || target.moduleName === undefined) {
        state.push({
          kind: 'skip',
          toolName,
          sessionId: incident.sessionId,
          detail: bi.line(
            'no installed plugin mentions this tool name in its source; giving up on the disable',
            '没有任何已安装插件的源码里出现这个工具名，放弃停用',
          ),
        })
        details.push(bi.line(
          `${toolName}: no installed plugin could be identified as the registrar, so nothing was disabled`,
          `${toolName}：没能在已安装插件里定位到注册者，未自动停用`,
        ))
        continue
      }
      const already = state.find(target.moduleName)
      const alreadyActive = already !== undefined && already.restoredAt === undefined
      const outcome = await quarantine({
        target,
        toolNames: [toolName],
        reason: incident.providerDetail,
        ...incident.requestId === undefined ? {} : { signature: incident.requestId },
        origin: incident.origin,
        sessionId: incident.sessionId,
      })
      handled = handled || outcome.disabled
      // The method label is the only translatable part here; `outcome.detail`
      // already carries both languages, so it is not wrapped a second time.
      details.push(
        `${toolName} → ${target.moduleName} (${target.method === 'source' ? 'source hit / 源码命中' : 'package-name similarity / 包名相似'}): ${outcome.detail}`,
      )

      if (outcome.disabled || alreadyActive) {
        if (!quarantinedModules.includes(target.moduleName)) quarantinedModules.push(target.moduleName)
        if (settings.openRepairSession) {
          try {
            const opened = await repairer.open({
              moduleName: target.moduleName,
              ...target.bundle === undefined ? {} : { bundle: target.bundle },
              ...target.packageDir === undefined ? {} : { packageDir: target.packageDir },
              toolNames: [toolName],
              ...incident.provider === undefined ? {} : { provider: incident.provider },
              providerDetail: incident.providerDetail,
              ...incident.requestId === undefined ? {} : { requestId: incident.requestId },
              evidence: target.evidence ?? [],
              attribution: target.method === 'source'
                ? bi.line(
                  'found the `name:` literal that registers this tool in the source of an installed plugin',
                  '在已安装插件的源码里搜到了注册这个工具的 `name:` 字面量',
                )
                : bi.line(
                  'no source hit; guessed from the similarity between package name and tool name (this may be wrong)',
                  '源码里没搜到，按包名与工具名的相似度猜的（可能是错的）',
                ),
              ...incident.sessionId === undefined ? {} : { incidentSessionId: incident.sessionId },
              alternatives: target.alternatives ?? [],
            })
            if (opened.sessionId !== undefined) repairSessionId = opened.sessionId
            if (opened.error !== undefined) {
              details.push(bi.line(
                `could not open the repair Session: ${opened.error}`,
                `开修复会话失败：${opened.error}`,
              ))
            }
            if (opened.skipped !== undefined) {
              details.push(bi.line(
                `a repair Session already exists: ${opened.sessionId ?? '(unknown)'}`,
                `已有修复会话：${opened.sessionId ?? '（未知）'}`,
              ))
            }
          } catch (error) {
            log('rescue.repair-open-failed', String(error))
            details.push(bi.line(
              `opening the repair Session failed: ${String(error)}`,
              `开修复会话时出错：${String(error)}`,
            ))
          }
        }
      }
    }

    owners.invalidate()
    return {
      handled,
      ...quarantinedModules.length > 0 ? { moduleName: quarantinedModules[0] } : {},
      ...repairSessionId === undefined ? {} : { repairSessionId },
      detail: details.join('\n'),
    }
  }

  /* ------------------------------------------------------------ reactive heal */

  const reactiveHandler = async (payload, next) => {
    if (!settings.enabled || !settings.healOnRequestError) return next()
    const failure = payload?.failure
    const incident = classifyFailure(failure)
    if (incident === undefined) return next()

    const sessionId = String(payload?.agent?.id ?? '')
    const stamp = lastRecovery.get(sessionId)
    if (stamp !== undefined && Date.now() - stamp < 10_000) return next()

    log('rescue.request-error', { sessionId, provider: payload?.provider, code: failure?.code, message: failure?.message })
    state.push({
      kind: 'heal',
      sessionId,
      toolName: incident.toolNames[0],
      detail: bi.line(
        `model request failed: ${incident.providerDetail}`,
        `模型请求失败：${incident.providerDetail}`,
      ),
    })

    // 先给这个 Agent 禁掉出问题的工具，再停插件：前者只影响这段对话，且要求
    // 工具此刻仍然注册着（restrict 校验名字必须已知），所以顺序不能反。
    if (incident.toolNames.length > 0) denyForAgent(payload?.agent, incident.toolNames)

    let outcome
    try {
      outcome = await investigate({
        toolNames: incident.toolNames,
        toolIndex: incident.toolIndex,
        provider: payload?.provider,
        providerDetail: incident.providerDetail,
        requestId: typeof failure?.requestId === 'string' ? failure.requestId : undefined,
        sessionId,
        origin: 'heal',
      })
    } catch (error) {
      log('rescue.investigate-failed', String(error))
      return next()
    }

    // 这一步的请求已经不可挽回（工具列表在进入 step 时就冻结了），所以让这一
    // 步按正常错误结束，再把对话接回来。
    const moduleName = outcome.moduleName ?? ''
    if (moduleName !== '') {
      const toolNames = incident.toolNames
      const timer = setTimeout(() => {
        void continueSession(sessionId, moduleName, toolNames)
      }, 700)
      timer.unref?.()
    }
    return next()
  }

  if (!listen('agent/request-error', reactiveHandler)) {
    log('rescue.reactive-heal-off', {
      reason: contracts.events ? 'the listener could not be installed' : 'ctx.on() is not available on this Host',
    })
  }

  /* ---------------------------------------------------------- proactive scan */

  let scanTimer
  let scanning = false

  /**
   * Every tool schema visible right now: the global view plus each live Agent's
   * scoped view. First name wins, so a tool shadowed per Agent is inspected once.
   * @returns {Map<string, unknown>}
   */
  function collectSchemas() {
    /** @type {Map<string, unknown>} */
    const schemas = new Map()
    if (!contracts.toolSchemas) return schemas
    try {
      for (const schema of ctx.tools.schemas()) {
        const name = String(schema.name)
        if (!schemas.has(name)) schemas.set(name, schema.parameters)
      }
    } catch (error) {
      log('rescue.scan-global-failed', String(error))
    }
    try {
      const agents = typeof ctx.agents?.list === 'function' ? ctx.agents.list() : []
      for (const agent of agents.slice(0, 20)) {
        try {
          const scoped = agent.ctx
          if (scoped === undefined || typeof scoped.tools?.schemas !== 'function') continue
          for (const schema of scoped.tools.schemas()) {
            const name = String(schema.name)
            if (!schemas.has(name)) schemas.set(name, schema.parameters)
          }
        } catch {
          // a disposed Agent can leave a dangling scope
        }
      }
    } catch (error) {
      log('rescue.scan-agents-failed', String(error))
    }
    return schemas
  }

  /**
   * Read-only inspection of every registered tool schema.
   * @returns {Promise<{ toolName: string, problems: SchemaProblem[], fatal: SchemaProblem[], attribution: any }[]>}
   */
  async function diagnose() {
    /** @type {{ toolName: string, problems: SchemaProblem[], fatal: SchemaProblem[], attribution: any }[]} */
    const findings = []
    for (const [toolName, parameters] of collectSchemas()) {
      const problems = inspectParameters(parameters)
      if (problems.length === 0) continue
      const fatal = problems.filter(problem => FATAL_PROBLEMS.has(problem.kind))
      let attribution
      if (fatal.length > 0) {
        try {
          attribution = await owners.attribute(toolName)
        } catch (error) {
          log('rescue.diagnose-attribute-failed', { toolName, error: String(error) })
        }
      }
      findings.push({ toolName, problems, fatal, attribution })
    }
    return findings
  }

  /**
   * 扫一遍当前所有可见的工具 schema。
   * @param {'boot' | 'change' | 'interval'} reason
   * @returns {Promise<{ findings: any[], quarantined: string[], notes: string[], degraded: boolean }>}
   */
  async function scanNow(reason) {
    /** @type {{ toolName: string, problems: SchemaProblem[], fatal: SchemaProblem[] }[]} */
    const findings = []
    /** @type {string[]} */
    const notes = []

    // Without tools.schemas() there is nothing to inspect. Report it once per
    // scan instead of throwing on every timer tick.
    if (!contracts.toolSchemas) {
      notes.push(bi.line(
        'schema inspection is unavailable: this Host does not expose ctx.tools.schemas(). plugin-rescue is running degraded (report-only).',
        'schema 体检不可用：这个 Host 没有提供 ctx.tools.schemas()。plugin-rescue 以降级模式运行（只读）。',
      ))
      log('rescue.scan', { reason, degraded: true, notes })
      return { findings, quarantined: [], notes, degraded: true }
    }

    for (const [toolName, parameters] of collectSchemas()) {
      const problems = inspectParameters(parameters)
      if (problems.length === 0) continue
      findings.push({ toolName, problems, fatal: problems.filter(problem => FATAL_PROBLEMS.has(problem.kind)) })
    }

    /** @type {string[]} */
    const quarantined = []
    const fatal = findings.filter(finding => finding.fatal.length > 0)
    const withinGrace = Date.now() - startedAt < settings.startupGraceMs

    for (const finding of fatal) {
      if (withinGrace) {
        notes.push(bi.line(
          `${finding.toolName} has an invalid schema; waiting for the startup grace period to end: ${reasonOf(finding.fatal)}`,
          `${finding.toolName} 的 schema 有问题，等启动期结束后再处理：${reasonOf(finding.fatal)}`,
        ))
        continue
      }
      if (!settings.quarantineOnDetect) {
        // Default since 1.1.0: report only. The message has to say both that
        // automatic quarantine is off *and* that the plugin was left alone,
        // otherwise "nothing happened" is indistinguishable from "it failed".
        const detail = bi.line(
          `${finding.toolName} has a structurally invalid tool schema, but automatic quarantine is off (quarantineOnDetect=false) — the plugin was NOT disabled: ${reasonOf(finding.fatal)}`,
          `${finding.toolName} 的 schema 结构上必然非法，但自动隔离未开启（quarantineOnDetect=false），插件未被停用：${reasonOf(finding.fatal)}`,
        )
        notes.push(detail)
        const key = `${finding.toolName}:${finding.fatal.map(problem => problem.kind).join(',')}`
        const seen = reportedBlocked.get(key)
        if (seen === undefined || Date.now() - seen >= 10 * 60_000) {
          reportedBlocked.set(key, Date.now())
          state.push({ kind: 'skip', toolName: finding.toolName, detail })
        }
        continue
      }
      const outcome = await investigate({
        toolNames: [finding.toolName],
        providerDetail: reasonOf(finding.fatal),
        origin: 'detect',
      })
      // `outcome.detail` is already bilingual; do not wrap it twice.
      notes.push(`${finding.toolName}: ${outcome.detail}`)
      if (outcome.moduleName !== undefined && outcome.moduleName !== '') quarantined.push(outcome.moduleName)
    }

    for (const finding of findings.filter(item => item.fatal.length === 0)) {
      const key = `${finding.toolName}:${finding.problems.map(problem => problem.kind).join(',')}`
      const seen = reportedSuspects.get(key)
      if (seen !== undefined && Date.now() - seen < 10 * 60_000) continue
      reportedSuspects.set(key, Date.now())
      notes.push(bi.line(
        `${finding.toolName} has a suspect (not certainly invalid) schema: ${reasonOf(finding.problems)}`,
        `${finding.toolName} 的 schema 可疑（未到直接停用的程度）：${reasonOf(finding.problems)}`,
      ))
    }

    if (notes.length > 0) log('rescue.scan', { reason, notes })
    return { findings, quarantined, notes, degraded: false }
  }

  /** @param {string} reason */
  function scheduleScan(reason) {
    if (!settings.scanTools || !contracts.toolSchemas) return
    if (scanTimer !== undefined) clearTimeout(scanTimer)
    scanTimer = setTimeout(() => {
      scanTimer = undefined
      if (scanning) return
      scanning = true
      void scanNow(reason === 'boot' ? 'boot' : 'change')
        .catch(error => log('rescue.scan-failed', String(error)))
        .finally(() => {
          scanning = false
        })
    }, 400)
    scanTimer.unref?.()
  }

  if (!listen('tools/change', () => {
    if (!settings.enabled) return
    scheduleScan('change')
  })) {
    log('rescue.tools-change-off', {
      reason: contracts.toolSchemas
        ? 'the listener could not be installed; falling back to the periodic scan'
        : 'schema inspection is unavailable anyway',
    })
  }

  listen('plugin-manager/changed', () => {
    owners.invalidate()
  })

  // 启动期结束后必须再扫一次：启动窗口里的坏 schema 只记了笔记，没有处理。
  ctx.effect(() => () => {
    if (scanTimer !== undefined) clearTimeout(scanTimer)
  })

  if (settings.enabled && settings.scanTools && contracts.toolSchemas) {
    const intervalTimer = setInterval(() => {
      if (scanning) return
      scanning = true
      void scanNow('interval')
        .catch(error => log('rescue.scan-failed', String(error)))
        .finally(() => {
          scanning = false
        })
    }, settings.scanIntervalMs)
    intervalTimer.unref?.()
    ctx.effect(() => () => clearInterval(intervalTimer))

    const bootTimer = setTimeout(() => {
      void scanNow('boot').catch(error => log('rescue.scan-failed', String(error)))
    }, settings.startupGraceMs + 1_000)
    bootTimer.unref?.()
    ctx.effect(() => () => clearTimeout(bootTimer))
  } else if (settings.enabled && settings.scanTools) {
    log('rescue.scan-off', 'no scan timer is started because ctx.tools.schemas() is unavailable')
  }

  /* -------------------------------------------------------------- prompt text */

  if (contracts.systemPrompt) {
    try {
      ctx.systemPrompt.section({
        name: 'plugin-rescue',
        order: 1500,
        text: () => state.notice(),
      })
    } catch (error) {
      log('rescue.prompt-section-failed', String(error))
    }
  } else {
    log('rescue.prompt-section-skipped', 'systemPrompt.section() is not available; the quarantine notice will not be injected')
  }

  /* ------------------------------------------------------------- restore path */

  /**
   * 恢复一个被救援停用的插件，并复验它的工具 schema。
   * @param {string} moduleName
   * @returns {Promise<{ ok: boolean, detail: string }>}
   */
  async function restore(moduleName) {
    const record = state.find(moduleName)
    if (record === undefined) {
      return {
        ok: false,
        detail: bi.line(
          `there is no quarantine record for ${moduleName}; if it is disabled, enable it with plugin_manager`,
          `没有 ${moduleName} 的停用记录；如果它现在是停用状态，用 plugin_manager 手动启用`,
        ),
      }
    }
    if (record.restoredAt !== undefined) {
      return {
        ok: false,
        detail: bi.line(
          `${moduleName} was already restored at ${new Date(record.restoredAt).toISOString()}`,
          `${moduleName} 已经恢复过（${new Date(record.restoredAt).toLocaleString()}）`,
        ),
      }
    }
    const described = await manager.describe(moduleName)
    const fallbackRow = described.rows[0]
    const entryId = record.entryId ?? fallbackRow?.entryId
    const patchId = record.patchId ?? fallbackRow?.patchId
    const target = {
      moduleName,
      ...record.bundle === undefined ? {} : { bundle: record.bundle },
      ...entryId === undefined ? {} : { entryId },
      ...patchId === undefined ? {} : { patchId },
    }
    const enabled = await manager.setEnabled(target, true)
    if (!enabled.changed) {
      return {
        ok: false,
        detail: bi.line(
          `the restore did not take effect: ${enabled.application}${enabled.detail === undefined ? '' : ` (${enabled.detail})`}`,
          `恢复没有生效：${enabled.application}${enabled.detail === undefined ? '' : `（${enabled.detail}）`}`,
        ),
      }
    }

    // 插件重新加载需要一小段时间；等它的工具回来再看 schema。
    let problems = []
    let rechecked = false
    // Without `tools.get()` the re-check cannot see the tool at all; claiming a
    // pass would be a silent lie, so the verdict says what was and was not checked.
    if (contracts.toolGet) {
      for (let attempt = 0; attempt < 10; attempt++) {
        await delay(200)
        const present = record.toolNames.filter(name => {
          try {
            return ctx.tools.get(name) !== undefined
          } catch {
            return false
          }
        })
        if (present.length === 0) continue
        problems = []
        for (const name of present) {
          let definition
          try {
            definition = ctx.tools.get(name)
          } catch {
            definition = undefined
          }
          if (definition === undefined) continue
          const found = inspectParameters(definition.parameters)
          if (found.length > 0) problems.push(...found.map(problem => new SchemaProblem(`${name}.${problem.path}`, problem.kind, problem.message)))
        }
        rechecked = true
        break
      }
    }

    if (problems.length > 0) {
      const again = await manager.setEnabled(target, false)
      const detail = bi.line(
        `${moduleName} was re-enabled, but the re-check still fails and it was disabled again. ${reasonOf(problems)}`,
        `已重新启用 ${moduleName}，但复验仍然不合法，已再次停用。${reasonOf(problems)}`,
      )
      state.push({
        kind: 'verify',
        moduleName,
        detail: bi.line(
          `the re-check after restoring still fails: ${reasonOf(problems)}`,
          `恢复后复验仍然不合法：${reasonOf(problems)}`,
        ),
      })
      return {
        ok: false,
        detail: again.changed
          ? detail
          : `${detail}${bi.line(' (the second disable also failed: use plugin_manager)', '（再次停用失败，请用 plugin_manager 处理）')}`,
      }
    }

    state.restore(moduleName, 'restored by plugin_rescue_restore after a passing re-check')
    state.push({
      kind: 'restore',
      moduleName,
      detail: rechecked
        ? bi.line('restored and re-checked', '恢复并复验通过')
        : bi.line(
          'restored, but the re-check could not run (no ctx.tools.get(), or the tools did not come back in time)',
          '已恢复，但未能复验（没有 ctx.tools.get()，或工具没在等待时间内回来）',
        ),
    })
    for (const sessionId of [...sessionDenials.keys()]) releaseDenials(sessionId)
    owners.invalidate()
    const englishTail = !contracts.toolGet
      ? 'the tool schemas could not be re-checked because ctx.tools.get() is unavailable on this Host; run plugin_rescue_diagnose once it is back'
      : !rechecked
        ? 'the plugin is back but its tools did not reappear in time, so the re-check did not run; run plugin_rescue_diagnose to confirm'
        : record.toolNames.length === 0
          ? 'no tool name was recorded, so nothing could be re-checked item by item; run plugin_rescue_diagnose once more to confirm'
          : `the schemas of ${record.toolNames.join(', ')} pass the re-check`
    const chineseTail = !contracts.toolGet
      ? '这个 Host 没有 ctx.tools.get()，未能复验工具 schema；等它恢复后再跑一次 plugin_rescue_diagnose'
      : !rechecked
        ? '插件已回来，但它的工具没有在等待时间内重新出现，因此没能复验；用 plugin_rescue_diagnose 确认'
        : record.toolNames.length === 0
          ? '没有记录到具体工具名，未能逐项复验，请再跑一次 plugin_rescue_diagnose 确认'
          : `工具 ${record.toolNames.join('、')} 的 schema 复验通过`
    return {
      ok: true,
      detail: `${bi.line(`Restored ${moduleName} (${enabled.application}).`, `已恢复 ${moduleName}（${enabled.application}）。`)} ${bi.line(`${englishTail}.`, `${chineseTail}。`)}`,
    }
  }

  /* -------------------------------------------------------------------- tools */

  if (contracts.toolRegister) {
    for (const tool of createTools({
      settings,
      state,
      manager,
      owners,
      log,
      contracts,
      scanNow,
      diagnose,
      restore,
      controller: () => ctx.get('sessionController'),
      processDenials: () => [...sessionDenials.keys()],
    })) {
      ctx.tools.register(tool)
    }
  } else {
    log('rescue.tools-skipped', 'tools.register() is not available: plugin_rescue_* tools are not registered')
  }

  log('rescue.ready', {
    stateFile: state.file,
    language: bi.mode,
    scanTools: settings.scanTools && contracts.toolSchemas,
    quarantineOnDetect: settings.quarantineOnDetect,
    healOnRequestError: settings.healOnRequestError && contracts.events,
    autoContinue: settings.autoContinue && contracts.sessions,
    neverDisable: settings.neverDisable.length,
    missingContracts: contracts.missing.map(item => item.name),
  })
}
