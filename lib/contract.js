/**
 * Probing the Host contracts this plugin builds on.
 *
 * None of the following is published API: `tools.schemas()`, the `tools/change`
 * and `agent/request-error` events, `sessionController.create/prompt()`,
 * `systemPrompt.section()`, and the shape `pluginManager` returns. A DSH upgrade
 * may rename or drop any of them, and this plugin in particular must not be the
 * first thing that throws — it exists to keep a broken profile usable, so a
 * missing contract has to degrade into a smaller capability instead of an
 * exception.
 *
 * The probe runs once at activation. Callers use the booleans to skip the
 * capability that needs the missing piece; `missing` is logged and shown by
 * `plugin_rescue_status` so the loss is visible rather than silent.
 *
 * @module dsh-plugin-rescue/contract
 */

/**
 * @typedef {object} MissingContract
 * @property {string} name - the API that is absent.
 * @property {string} impact - what the plugin can no longer do (English).
 * @property {string} impactZh - the same, in Chinese.
 */

/**
 * @typedef {object} ContractReport
 * @property {boolean} toolSchemas - `tools.schemas()` exists: parameters can be enumerated.
 * @property {boolean} toolRegister - `tools.register()` exists: this plugin's own tools can be registered.
 * @property {boolean} events - `ctx.on()` exists: any listener at all can be installed.
 * @property {boolean} systemPrompt - `systemPrompt.section()` exists: the quarantine notice can be injected.
 * @property {boolean} sessions - `sessionController.create()/prompt()` exist: repair Sessions and continuations.
 * @property {boolean} managerInventory - `pluginManager.listPlugins()/listBundles()` exist: attribution can see the profile.
 * @property {boolean} managerControl - `pluginManager.setBundleEnabled()/setPluginEnabled()` exist: plugins can be disabled.
 * @property {MissingContract[]} missing
 */

/** @param {unknown} value @returns {boolean} */
function isFn(value) {
  return typeof value === 'function'
}

/**
 * `ctx.get()` throws for an unknown service in some Host versions.
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * Probe every internal contract once.
 * @param {any} ctx
 * @param {(event: string, detail?: unknown) => void} log
 * @returns {ContractReport}
 */
export function probeContracts(ctx, log) {
  const tools = ctx?.tools
  const systemPrompt = ctx?.systemPrompt
  const manager = service(ctx, 'pluginManager')
  const controller = service(ctx, 'sessionController')

  /** @type {MissingContract[]} */
  const missing = []
  /**
   * @param {string} name
   * @param {string} impact
   * @param {string} impactZh
   */
  const add = (name, impact, impactZh) => {
    missing.push({ name, impact, impactZh })
  }

  const toolSchemas = isFn(tools?.schemas)
  if (!toolSchemas) {
    add(
      'tools.schemas()',
      'schema scan and plugin_rescue_diagnose are disabled; the plugin stays report-only',
      '体检与 plugin_rescue_diagnose 关闭，插件退化为只读',
    )
  }
  const toolGet = isFn(tools?.get)
  const toolRegister = isFn(tools?.register)
  if (!toolRegister) {
    add(
      'tools.register()',
      'the plugin_rescue_* tools cannot be registered',
      'plugin_rescue_* 三个工具无法注册',
    )
  }
  const events = isFn(ctx?.on)
  if (!events) {
    add(
      'ctx.on()',
      'the tools/change and agent/request-error listeners are not installed; only the periodic scan remains',
      'tools/change 与 agent/request-error 两个监听都不装，只剩定时扫描',
    )
  }
  const systemPromptSection = isFn(systemPrompt?.section)
  if (!systemPromptSection) {
    add(
      'systemPrompt.section()',
      'the quarantine notice is not injected into Agent prompts',
      '停用公告不再注入 Agent 提示词',
    )
  }
  const sessions = isFn(controller?.create) && isFn(controller?.prompt)
  if (!sessions) {
    add(
      'sessionController.create()/prompt()',
      'no repair Session is opened and a healed conversation is not continued automatically',
      '不开修复会话，也不自动补一轮让对话继续',
    )
  }
  const managerInventory = isFn(manager?.listPlugins) && isFn(manager?.listBundles)
  if (!managerInventory) {
    add(
      'pluginManager.listPlugins()/listBundles()',
      'tool ownership cannot be resolved from the profile inventory',
      '无法从插件清单解析工具归属',
    )
  }
  const managerControl = isFn(manager?.setBundleEnabled) || isFn(manager?.setPluginEnabled)
  if (!managerControl) {
    add(
      'pluginManager.setBundleEnabled()/setPluginEnabled()',
      'nothing can be disabled or restored; the plugin is read-only',
      '既不能停用也不能恢复，插件只读',
    )
  }

  if (missing.length > 0) log('rescue.contracts-missing', { missing })
  return {
    toolSchemas,
    toolGet,
    toolRegister,
    events,
    systemPrompt: systemPromptSection,
    sessions,
    managerInventory,
    managerControl,
    missing,
  }
}

export { isFn }
