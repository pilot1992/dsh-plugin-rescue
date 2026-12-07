# 插件救援是怎么工作的

## 问题：一个插件能锁死所有对话

DSH 的工具注册表（`@deepseek-ai/dsh-tools`）在 `register()` 里只校验 `output.schema`：

```ts
assertSupportedJsonSchema(output.schema)   // 只校验 output
```

`parameters` 原样保留，原样发给模型 API。于是下面这种写法在注册时**完全合法**：

```js
ctx.tools.register({
  name: 'hf_download',
  parameters: {
    type: 'object',
    properties: { repo: { type: 'string' } },
    required: true,            // ← 作者 DSL 写法错进了 JSON Schema
  },
  …
})
```

模型 API 收到请求后回复：

```text
Invalid schema for function 'hf_download': true is not of type "array"
```

拒绝的是**整次请求**，不是那个工具。工具还挂在注册表里，所以下一轮、再下一轮都带着同一份坏 schema——这段对话从此发不出任何一个请求。

## 四层防御

```text
tools/change ──▶ 体检 ──▶ 必然非法？ ──是──▶ [quarantineOnDetect?]
                                                 ├─ 否（默认）──▶ 写记录 + 报告（不动插件）
                                                 └─ 是 ─────────▶ 定位插件 ──▶ 停用 ──▶ 开修复会话

agent/request-error ──▶ 解析错误 ──▶ 能定位？ ──是──▶ 禁工具 + 停用 + 补一轮
```

### 第一层：体检（主力）

`tools/change` 每触发一次（任何插件注册/注销工具都会触发），把 `ctx.tools.schemas()` 和每个活 Agent 作用域里的 schema 过一遍。判定分两档：

- **必然非法**（唯一有资格触发停用的一档）：`required` 不是字符串数组、`required` 指向未声明的属性、`properties` 不是对象、`items` 是元组、`type` 不在允许集合里、`enum` 不是非空标量数组、`additionalProperties` 不是布尔、`oneOf` 不足两分支、节点不是对象。这些写法任何 JSON Schema 校验器都会拒绝，写错了就是写错了，不存在「某些提供方容忍」的余地。
- **可疑**（只报告）：`anyOf` / `$ref` / `not` / `definitions` 这类函数调用一般不支持、但个别提供方可能放行的键。只记一笔，不动手。

**默认只报告**（`quarantineOnDetect: false`，1.1.0 起）：发现「必然非法」时只写一条事故记录并说明「自动隔离未开启，插件未被停用」，不动任何插件。要让它自动隔离，显式设 `quarantineOnDetect: true`。

启动后有 `startupGraceMs`（默认 45 秒）的静默期：loader 抖动期间只记笔记，等工具树稳定了再动手，避免把正在热加载的插件误判。静默期结束会补扫一次。

### 第二层：定位

DSH 里没有 tool→plugin 的映射关系可查：注册记录只有 `{ definition, when }`，`tools/change` 是空 payload，插件清单也只有 Loader entry。归属是**行为性**的——注册是注册方插件 fiber 的 effect，卸载插件就消失——但没有任何可读表。

所以只能找证据：每个已装插件的源码里，工具名的注册写法是字面量。

```text
lib/tools.js:421:      name: 'hf_download',
```

`lib/owners.js` 按包目录搜（跳过 `node_modules`/`dist`/`git` 等），按「是不是 `name: '<工具>'` 定义处」和「插件当前是否启用」打分；命中记下 `file:line`，直接进修复任务。搜不到时用包名与工具名的词元相似度退化猜测，并在修复任务里明确写「这是猜的」。

停用后会**验证**：轮询最多约 1 秒，确认工具真的从注册表消失；没消失就如实报告「停用未完全生效」。

### 第三层：停用

`pluginManager.setBundleEnabled(bundle, false)`；行不是 bundle 贡献的（profile 自己 patch 的）才退到 `setPluginEnabled(entryId, false)`。这和插件面板里手动关是同一条路径：写 profile 启用状态 → HMR 重算 → 卸载 fiber → 它的工具随之消失。

`ChangeResult.application` 决定措辞：`applied` 才是真的生效，`restart-required` / `overridden` / `failed` 会明确告诉你没成功，不假装。

安全闸门：

- `@deepseek-ai/*` 的包和地基层插件**只报告不停用**。这一层名单是配置项 `neverDisable` 的默认值（16 个包：plugin-manager、本插件、loader、include、timer、tools、hmr、api-gateway、host-webserver、client-modules、typert-registry、api-remotes、api-remote-access、client-connection、host-frontend-static、host-plugin-inventory）；
- 配置里的 `neverDisable` 会与这 16 个**合并去重**，不是替换——加自己的包不会把 `dsh-tools` 挤掉；
- 每小时自动停用上限（默认 4 个），防止系统性故障把 profile 清空；
- 同一插件已在停用列表里就跳过，不会重复写 patch。

### 第四层：救活对话

真正棘手的是时序：一次模型请求属于某个 step，step 进入时 `tools.resolve()` 就把工具列表冻结了，`buildRequest()` 还会 `deepFreeze(header)`。失败重试（`{ kind: 'retry' }`）用的是同一份冻结的 schema，重试只会再失败一次。

所以补救路径不能靠重试：

1. **禁工具**：`agent.ctx.tools.restrict({ deny: [工具名] })`，只影响出事的那一个 Agent，下一步生效，插件恢复后自动解除。必须先做——`restrict` 要求工具名此刻仍然已知。
2. **停插件**：见第三层。
3. **补一轮**：让这一步按正常错误结束，然后 `sessionController.prompt({ sessionId, mode: 'queue', … })` 往同一段对话排一条消息，说明发生了什么、让它接着做用户上一条要求。限制：同一会话最多 `maxRecoveriesPerSession` 次，10 秒内不重复。

顺带：只要有插件处于停用状态，`systemPrompt.section` 就会给**所有** Agent 一段公告（工具名单 + 原因 + 「不要等这些工具」）。恢复后公告自动消失（空串会被 DSH 过滤掉）。

### 修复会话

`sessionController.create()` 建一个正常的、可见的会话——就是你侧边栏里会多出来的那一段。工作目录设成插件源码目录（这样沙盒允许它改那里），然后 `sessionController.prompt()` 投递任务。

任务文本（`lib/repair.js`）不是「有个插件坏了你去看看」，而是把现场都摆好：

- 插件包 / bundle / 源码目录
- 出问题的工具名 + 注册位置 `file:line` + 那行源码
- 模型 API 原话（含 `request_id`）
- 机制解释（为什么一个 schema 能锁死整段对话）
- 明确步骤：改 schema → 全包扫同类错误 → 加启动期自检 → 跑测试 → `plugin_rescue_restore` → 汇报
- 明确约束：只改这个插件、不手改 profile、不碰用户主对话、**只修让请求被拒绝的那个 schema 问题，不要顺手重构**

任务文本是双语的（英文在前、中文在后；`language: en | zh | bilingual`）。它会被写进**别人**的会话，纯中文对英文用户等于不可读；命令、步骤标题和那条「不要顺手重构」的约束必须两种语言都在。

`plugin_rescue_restore` 是闭环的关键：重新启用 → 等插件重新注册 → 复扫该插件的工具 schema → 还坏就再停掉并指出哪个字段。所以「修好了」不是修复 Agent 说的，是复验结果说的。

## 内部契约与降级

它踩的都是 DSH 的内部 API，不是公开稳定接口：`ctx.tools.schemas()`、`tools/change` 与 `agent/request-error` 两个事件、`systemPrompt.section()`、`sessionController.create()/prompt()`、以及 `pluginManager` 返回的形状。DSH 升级后这些都可能改名或消失——而它恰恰是「防止插件把会话搞崩」的那个插件，自己先抛错是最难看的结局。

所以启动时（`lib/contract.js`）逐个探测一次，缺哪个就关掉用到它的那一项能力，并记一条可见日志 + 一条事故记录（`plugin_rescue_status` 里能看到）：

| 缺失的契约 | 后果 |
| --- | --- |
| `ctx.tools.schemas()` | 体检与 `plugin_rescue_diagnose` 关闭（诊断工具返回 `degraded: true`，而不是假装「没有问题」）；不启动任何扫描定时器 |
| `ctx.on()` | 两个事件监听都不装，只剩定时扫描（若 schemas 也不可用则连定时扫描也没有） |
| `sessionController.create()/prompt()` | 不开修复会话、不自动补一轮；其余照常（禁工具、停用仍可做） |
| `pluginManager` 相关方法 | 只读模式：能报告，不能停用也不能恢复 |
| `systemPrompt.section()` | 公告不再注入提示词 |

任何一个缺失都不会让 `apply()` 抛错——插件照常挂载，只是能力变小。

## 数据放在哪

`$DSH_HOME/plugin-rescue/state.json`，原子写、坏文件只报告不阻塞：

```json
{
  "version": 1,
  "quarantines": {
    "dsh-huggingface": {
      "moduleName": "dsh-huggingface",
      "bundle": "dsh-huggingface",
      "toolNames": ["hf_download"],
      "reason": "parameters.required: must be an array of property names (got true)",
      "at": 1760000000000,
      "repairSessionId": "session-…",
      "lastRepairAt": 1760000000500
    }
  },
  "incidents": [{ "at": 1760000000000, "kind": "detect", "moduleName": "dsh-huggingface", "toolName": "hf_download", "detail": "已停用（applied）：…" }]
}
```

## 边界

- 只处理**请求被拒**这一类故障。工具执行报错、UI 崩、内存泄漏都不在范围。
- 出错那一步救不回来（工具列表已冻结），只能让这一步失败并自动接下一轮；因此第一层体检才是主力。
- 归属依赖源码里的字面量注册；动态拼名字的插件会退化成猜测，并在任务文本里标出来。
- 不改插件的代码本身——改代码是修复会话里那个 Agent 的活。
- 默认**不停用**任何插件（`quarantineOnDetect: false`）。补救路径（`healOnRequestError`）默认仍是开的：请求已经失败之后再动手，属于「已经在救火」，不想要就把它也关掉。
- 只是结构检查，不是完整的 JSON Schema 校验器：抓的是提供方实际会拒绝的写法，不是规范全覆盖。
