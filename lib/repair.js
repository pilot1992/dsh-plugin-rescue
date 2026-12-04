/**
 * Opening the repair conversation.
 *
 * The rescue plugin heals the *user's* conversation and then needs somewhere to
 * put the actual bug fix. That place is a normal, visible DSH Session: the user
 * can watch it, take it over, or reuse it later. Host-side Session creation is
 * a first-class service here — `sessionController.create()` publishes a live
 * Agent, and `sessionController.prompt()` starts its first turn — so no browser
 * and no owner Agent are involved.
 *
 * The task text is written for two audiences at once (see `lib/i18n.js`): the
 * session may belong to a Chinese-speaking or an English-speaking user, and it
 * is also *evidence*, so the exact command, the exact error and the exact
 * constraint are always spelled out rather than summarised.
 *
 * @module dsh-plugin-rescue/repair
 */

import { randomUUID } from 'node:crypto'
import { createTranslator } from './i18n.js'

/**
 * Render the task the repair Agent wakes up with.
 *
 * @param {{
 *   target: { moduleName: string, bundle?: string, packageDir?: string },
 *   toolNames: string[],
 *   provider?: string,
 *   providerDetail: string,
 *   requestId?: string,
 *   evidence: { file: string, line: number, text: string }[],
 *   attribution: string,
 *   incidentSessionId?: string,
 *   alternatives: { moduleName: string, score: number }[],
 *   language?: string,
 * }} input
 * @returns {string}
 */
export function buildRepairPrompt(input) {
  const { target, toolNames, providerDetail } = input
  const bi = createTranslator(input.language)
  const englishTools = toolNames.length === 0 ? '(not identified; only the schema problem is certain)' : toolNames.join(', ')
  const chineseTools = toolNames.length === 0 ? '未能定位（只能确定是工具 schema 问题）' : toolNames.join('、')
  /** @type {string[]} */
  const lines = []

  lines.push(bi.line(
    `You are the repair Session that plugin-rescue opened automatically. A conversation just broke: the model API rejected a tool schema registered by plugin ${target.moduleName}. That plugin has been **temporarily disabled** and the conversation has been healed. Your only job here is to fix the plugin and then restore it with one tool call.`,
    `你是 plugin-rescue 自动开的修复会话。刚才有一段对话因为插件 ${target.moduleName} 被模型 API 拒绝而无法继续，该插件已被**临时停用**，那段对话已经自动恢复。这个会话的唯一任务：把插件修好，然后用工具恢复它。`,
  ))
  lines.push('')

  lines.push(bi.heading('Facts', '现场事实'))
  lines.push(bi.line(
    'These are observed facts, not guesses. Do not re-derive them.',
    '下面都是已经确认的事实，不要重新猜。',
  ))
  lines.push(bi.line(
    `- Package: ${target.moduleName}${target.bundle === undefined ? '' : ` (bundle: ${target.bundle})`}`,
    `- 插件包：${target.moduleName}${target.bundle === undefined ? '' : `（bundle：${target.bundle}）`}`,
  ))
  if (target.packageDir !== undefined) {
    lines.push(bi.line(`- Source directory: ${target.packageDir}`, `- 源码目录：${target.packageDir}`))
  }
  lines.push(bi.line(`- Broken tool(s): ${englishTools}`, `- 出问题的工具：${chineseTools}`))
  if (input.provider !== undefined) {
    lines.push(bi.line(`- Model provider: ${input.provider}`, `- 模型提供方：${input.provider}`))
  }
  lines.push(bi.line(`- The model API said: ${providerDetail}`, `- 模型 API 原话：${providerDetail}`))
  if (input.requestId !== undefined) {
    lines.push(bi.line(
      `- request_id: ${input.requestId} (as given by the provider)`,
      `- request_id：${input.requestId}（如果提供方给了）`,
    ))
  }
  if (input.incidentSessionId !== undefined) {
    lines.push(bi.line(
      `- Conversation that broke: ${input.incidentSessionId} (the user's own conversation, already healed — do not modify it)`,
      `- 出事的会话：${input.incidentSessionId}（用户自己的对话，已恢复，不要改动它）`,
    ))
  }
  lines.push(bi.line(`- How ownership was decided: ${input.attribution}`, `- 归属判断方式：${input.attribution}`))
  if (input.evidence.length > 0) {
    lines.push(bi.line('- Registration site found in the source:', '- 源码里找到的注册位置：'))
    for (const hit of input.evidence.slice(0, 5)) lines.push(`  - ${hit.file}:${hit.line}  ${hit.text}`)
  } else if (target.packageDir !== undefined) {
    lines.push(bi.line(
      `- No direct source hit: search for \`name: '${toolNames[0] ?? '<tool>'}'\` inside ${target.packageDir} to find the registration.`,
      `- 注册位置没直接搜到：在 ${target.packageDir} 里搜 \`name: '${toolNames[0] ?? '<工具名>'}'\`，就能找到注册处。`,
    ))
  }
  if (input.alternatives.length > 0) {
    lines.push(bi.line(
      `- Other candidate packages (check these first if the attribution looks wrong): ${input.alternatives.map(item => item.moduleName).join(', ')}`,
      `- 其它候选包（归属可能有误时先看它们）：${input.alternatives.map(item => item.moduleName).join('、')}`,
    ))
  }
  lines.push('')

  lines.push(bi.heading('Why one bad schema breaks every request', '为什么会这样（机制，先读再动手）'))
  lines.push(bi.line(
    'The DSH tool registry validates only `output.schema` when a tool is registered. `parameters` is not validated at all — it is forwarded to the model API verbatim.',
    'DSH 的工具注册表只在注册时校验 `output.schema`，**完全不校验 `parameters`**；`parameters` 原样发给模型 API。',
  ))
  lines.push(bi.line(
    'So one JSON Schema mistake makes **every** model request fail, and from that point the conversation cannot send anything at all.',
    '所以一个 JSON Schema 写法错误会让**每一次**模型请求都被拒绝，于是那段对话在第一个人开口之后就彻底不能用了。',
  ))
  lines.push(bi.line(
    'Typical mistakes: `required: true` where an array of property names is expected; `properties` that is not an object; `items` written as a tuple; a misspelled `type`; and keywords function calling does not implement (`anyOf`, `$ref`, `patternProperties`, ...).',
    '典型错误：`required: true`（应该是属性名数组）、`properties` 不是对象、`items` 用了元组写法、`type` 拼错、`anyOf`/`$ref` 这类函数调用不支持的键。',
  ))
  lines.push('')

  lines.push(bi.heading('What to do', '你要做的'))
  lines.push(bi.line(
    '1. Open the registration site above and read the `parameters` of that tool (and of the other tools in the same file or directory).',
    '1. 打开上面那条注册位置，读该工具（以及同文件同目录下其它工具）的 `parameters`。',
  ))
  if (target.packageDir !== undefined) {
    lines.push(bi.line(
      `2. Scan the whole package for the same class of mistake: inside ${target.packageDir} search for \`required:\\s*true\`, \`items:\\s*\\[\`, \`anyOf\`, \`\\$ref\`.`,
      `2. 在整个包里扫一遍同类错误：在 ${target.packageDir} 搜 \`required:\\s*true\`、\`items:\\s*\\[\`、\`anyOf\`、\`\\$ref\`。`,
    ))
  } else {
    lines.push(bi.line(
      '2. Scan the whole package for the same class of mistake: search for `required:\\s*true`, `items:\\s*\\[`, `anyOf`, `$ref`.',
      '2. 在整个包里扫一遍同类错误：搜 `required:\\s*true`、`items:\\s*\\[`、`anyOf`、`$ref`。',
    ))
  }
  lines.push(bi.line(
    '3. Fix it the JSON Schema way: `required` is an array of property names; `properties` is an object; `items` is a single schema; `type` is one of object/array/string/number/integer/boolean/null.',
    '3. 按 JSON Schema 改对（`required` 是属性名数组；`properties` 是对象；`items` 是单个 schema；`type` 用 object/array/string/number/integer/boolean/null 之一）。',
  ))
  lines.push(bi.line(
    '4. Strongly recommended: add a startup self-check to the plugin\'s `apply()` that walks every tool it registers, validates `parameters`, and throws an error naming the tool and the field. The same class of bug then surfaces when the plugin activates instead of when a model request fails.',
    '4. 强烈建议在插件的 `apply()` 里加一层启动期自检：遍历自己注册的每个工具，校验 `parameters`，不合法就抛出指名工具和字段的错误。这样同类问题以后在插件激活时就能暴露，而不是等模型请求失败。',
  ))
  lines.push(bi.line(
    '5. Verify: run the plugin\'s own tests (`test/`, usually `node --test`); with no tests, at least run `node --check` on every file you changed.',
    '5. 验证：跑这个插件自带的测试（`test/` 目录下，通常 `node --test`）；没有测试至少 `node --check <改过的文件>`。',
  ))
  lines.push(bi.line(
    '6. Restore the plugin with `plugin_rescue_restore` (parameter `bundle`, value is the package name above). It re-enables the plugin, restarts it and re-scans every tool schema; if the schema is still invalid it disables the plugin again and reports what is left — keep fixing and repeat this step.',
    '6. 用工具 `plugin_rescue_restore`（参数 `bundle`，值就是上面的包名）恢复插件：它会重新启用、重启插件、再扫一遍所有工具 schema；如果仍不合法，它会再把插件停掉并把问题回报给你——那就继续修，重复本步。',
  ))
  lines.push(bi.line(
    '7. Confirm with `plugin_rescue_status` that the plugin is no longer in the quarantine list, then report in two or three sentences: which files you changed, what you verified, and what risk is left.',
    '7. 用 `plugin_rescue_status` 确认该插件已经不在停用列表里，然后用两三句话汇报：改了哪些文件、验证了什么、有没有遗留风险。',
  ))
  lines.push('')

  lines.push(bi.heading('Constraints', '约束'))
  lines.push(bi.line(
    '- Only edit the source of this plugin. Do not touch other plugins, and do not hand-edit the profile\'s `cordis.patch.yml` or `package.json`: enabling and disabling is plugin-rescue\'s job.',
    '- 只改这个插件的源码。不要动别的插件，不要手改 profile 的 `cordis.patch.yml` 或 `package.json`（停用/恢复由 plugin-rescue 负责）。',
  ))
  lines.push(bi.line(
    '- The user\'s main conversation is running. Do not post messages into it; you work only in this copy.',
    '- 用户的主对话正在继续，不要往里发消息；你只在这个副本会话里工作。',
  ))
  lines.push(bi.line(
    '- If the root cause turns out not to be this plugin (wrong attribution, or the bug is in DSH itself), stop, write the evidence down, and do not force a change.',
    '- 如果查下来根因不在这个插件（比如归属判断错了，或者问题出在 DSH 自己），停下来，把证据写清楚，别硬改。',
  ))
  lines.push(bi.line(
    '- **Fix only the schema problem that made the request fail. Do not refactor, do not upgrade dependencies, and do not widen the scope.**',
    '- 不要顺手重构、升级依赖或扩大范围；只修让请求被拒绝的那个 schema 问题。',
  ))
  return lines.join('\n')
}

/**
 * Create a session and give it the repair task.
 *
 * @param {{
 *   ctx: any,
 *   state: any,
 *   log: (event: string, detail?: unknown) => void,
 *   cooldownMs: number,
 *   language?: string,
 * }}
 */
export function createRepairer({ ctx, state, log, cooldownMs, language }) {
  /**
   * @param {{
   *   moduleName: string,
   *   bundle?: string,
   *   packageDir?: string,
   *   toolNames: string[],
   *   provider?: string,
   *   providerDetail: string,
   *   requestId?: string,
   *   evidence: { file: string, line: number, text: string }[],
   *   attribution: string,
   *   incidentSessionId?: string,
   *   alternatives: { moduleName: string, score: number }[],
   * }} request
   * @returns {Promise<{ sessionId?: string, error?: string, skipped?: string }>}
   */
  async function open(request) {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      return { error: 'this Host cannot create Sessions (sessionController is not mounted)' }
    }
    const existing = state.find(request.moduleName)
    if (existing?.repairSessionId !== undefined && existing.lastRepairAt !== undefined
      && Date.now() - existing.lastRepairAt < cooldownMs) {
      return { skipped: `a repair Session for ${request.moduleName} was opened recently`, sessionId: existing.repairSessionId }
    }

    const prompt = buildRepairPrompt({
      target: {
        moduleName: request.moduleName,
        ...request.bundle === undefined ? {} : { bundle: request.bundle },
        ...request.packageDir === undefined ? {} : { packageDir: request.packageDir },
      },
      toolNames: request.toolNames,
      ...request.provider === undefined ? {} : { provider: request.provider },
      providerDetail: request.providerDetail,
      ...request.requestId === undefined ? {} : { requestId: request.requestId },
      evidence: request.evidence,
      attribution: request.attribution,
      ...request.incidentSessionId === undefined ? {} : { incidentSessionId: request.incidentSessionId },
      alternatives: request.alternatives,
      ...language === undefined ? {} : { language },
    })
    let sessionId
    try {
      const created = await controller.create({
        ...request.packageDir === undefined ? {} : { cwd: request.packageDir },
      })
      sessionId = String(created.sessionId)
    } catch (error) {
      log('rescue.repair-create-failed', String(error))
      return { error: `could not create the repair Session: ${String(error)}` }
    }

    try {
      await controller.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, new AbortController().signal)
    } catch (error) {
      log('rescue.repair-prompt-failed', { sessionId, error: String(error) })
      return { sessionId, error: `the repair Session was created but its task was not delivered: ${String(error)}` }
    }

    state.attachRepair(request.moduleName, sessionId)
    state.push({ kind: 'heal', moduleName: request.moduleName, sessionId, detail: `repair Session opened for ${request.toolNames.join(',')}` })
    log('rescue.repair-opened', { moduleName: request.moduleName, sessionId })
    return { sessionId }
  }

  return { open }
}
