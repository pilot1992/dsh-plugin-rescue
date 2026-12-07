# dsh-plugin-rescue

[English](README.md) | 简体中文

找出那个工具 schema 写错、让**每一次**模型请求都失败的已装插件，说清它是谁、注册代码在哪；打开自动隔离之后，它会把该插件隔离掉、把崩掉的那段对话救回来，并另开一个会话专门负责修复。

## 它解决的故障

`plugin_manager` 能关掉一个插件，但前提是人已经知道是**哪个**插件、**为什么**。这两个问题 DSH 自己都不给答案：DSH 注册工具时只校验 `output.schema`，模型侧 `parameters` 原样发给 provider，所以一个 provider 会拒绝的 schema 在第一次请求失败之前一直是「合法」的——而一旦失败，那段对话的每一轮都失败。

这一类 bug 长什么样，一段代码就够。下面这段在 DSH 0.2.x 里能注册成功（`@deepseek-ai/dsh-tools` 里的 `ToolsService.register()` 只调用了 `assertSupportedJsonSchema(output.schema)`，别的什么都没查）：

```js
ctx.tools.register({
  name: 'hf_download',
  parameters: {
    type: 'object',
    properties: { repo: { type: 'string' } },
    required: true,            // author-DSL spelling that leaked into JSON Schema
  },
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({}),
})
```

模型 API 随后回答 `Invalid schema for function 'hf_download': true is not of type "array"`——而且它拒绝的是**整次请求**，不是那一个工具。这个工具仍然留在注册表里，于是下一轮发的是同一个 schema、以同样的方式失败。用户那边感受到的就是「DSH 坏了，什么都用不了」。

## 能力点

- 在 `tools/change` 事件和每 60 s 的定时扫描中，检查每个已注册工具的 `parameters` schema，把违规分成 15 类「必然非法」（任何 JSON Schema 校验器都会拒绝）和一份单独的「可疑」清单。
- 把工具归属到用 `name:` 字面量写出这个名字的已装包，并附 `file:line` 证据；源码里没有命中时退化成包名相似度匹配，并且**明确说明**这是猜测。
- 默认只报告（`quarantineOnDetect: false`）：结论、精确的 JSON 路径和 `file:line` 会写进状态文件和 `plugin_rescue_status`，插件本身不动。自动隔离需要主动开启，而且始终受三重刹车约束。
- 也做被动救火：解析 provider 报错，只对被波及的那个 Agent 拒绝该工具，隔离它的归属包，并排入一轮后续回合（每段对话最多 2 次）。
- 双语输出（英文在上、中文在下；`language: en | zh | bilingual`），包括交给修复会话的那份修复任务。

## 为什么选它

`plugin-rescue` 是这个栈里唯一能把这条链路闭上的东西：它在 provider 之前读 schema，找到拥有它的包，并且（如果你允许）把这个插件从请求路径上拿掉，同时把证据交给一个专门修复的会话。

## 安装

1. 从本地 checkout 安装，用插件管理工具：

   ```text
   plugin_manager  action: install_bundle  target: <absolute path to your checkout>
   ```

2. 或者在界面里：**Plugins → Add plugin**，选这个 checkout 目录。

3. 前置条件：

   - Node.js ≥ 22（只用 `node:` 内置模块；没有运行时依赖）。
   - DSH `>=0.2.0-rc.2 <0.3.0-0` —— 未来 Host 上会发生什么，见[平台与限制](#平台与限制)。
   - 不需要任何外部东西：没有服务端、没有账号、没有网络访问。

这个 bundle 会注册一行 Host 记录（`id: plugin-rescue`，见 `cordis.patch.yml`）。升级之后在 Plugins 页面里先停用、再重新启用即可。

## 快速开始

让 agent 检查一下工具注册表现在的状态：

> "运行 `plugin_rescue_diagnose`。这里面现在有能把我这段对话弄崩的东西吗？"

它会走一遍每个已注册工具的 `parameters`，然后给出工具名、精确的 JSON 路径、被违反的规则，以及注册处的源码位置（这是 `language: en` 时的卡片；默认的 `bilingual` 会在同样的行下面再打一行中文）：

```text
Found 1 tool schema(s) that would make the model request fail:
- hf_download ← dsh-huggingface
  parameters.required: must be an array of property names (got true)
  registration site: <plugins dir>/dsh-huggingface/lib/tools.js:421
```

从这里往下：如果开着自动隔离，这个插件在注册那一刻就已经被自动停用了——在第一次请求失败之前。用默认的（只报告）时，由你来决定：就地修掉，还是让 agent 用 `plugin_manager` 把它停掉。

被动路径完全不需要提示词。当请求真的失败时，`plugin_rescue_status` 会显示发生了什么、以及哪个会话负责修复：

```text
Plugin rescue: 1 plugin(s) quarantined.
Quarantined plugins (temporarily disabled because their tool schema is rejected by the model API):
- dsh-huggingface: tools hf_download; reason: Invalid schema for function 'hf_download': true is not of type "array"
  disabled at 2026/1/4 10:31:07; repair Session session-9f2c
```

## 工具

| 工具 | 做什么 | 关键参数 |
| --- | --- | --- |
| `plugin_rescue_diagnose` | 只读检查每个已注册工具的 schema。报告必然被拒的项，附 JSON 路径、归属包和 `file:line`。从不改变任何东西。 | `includeSuspect`（同时列出 `anyOf`/`$ref` 这类可疑项）、`limit`（1–60，默认 20） |
| `plugin_rescue_status` | 现在隔离了什么、为什么、哪个会话负责修复，外加最近的故障记录和状态文件路径。 | `includeIncidents`（默认 true）、`limit`（1–30，默认 12） |
| `plugin_rescue_restore` | 重新启用一个被隔离的插件，等它回来，重扫它的工具，schema 仍然非法就再次隔离。这一步是复验，不是人情。 | `bundle`（包名，必填） |

第四个入口不是工具：只要还有东西被隔离着，就有一段 `systemPrompt` 告诉每个 Agent 那些工具已经不在了、不要等它们。最后一个插件恢复后，它立刻消失。

## 配置

所有键都是可选的，写在 profile 的 `cordis.patch.yml` 里这一行的 `config` 下。同 id 的行会整体替换 `config` 对象，所以想保留哪个字段就要重新写一遍。

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。`false` 时工具仍然注册，但所有监视器都关掉。 |
| `scanTools` | `true` | 工具集合变化时校验工具 schema（外加周期性重扫）。 |
| `quarantineOnDetect` | **`false`** | `false`：只检查、只报告——从不停用。`true`：schema 确定非法时，同时停用出问题的插件。 |
| `healOnRequestError` | `true` | 请求已经失败之后，解析 provider 报错、定位插件并动手。 |
| `denyForAgent` | `true` | 只在被波及的那个 Agent 上拒绝该工具（插件恢复后解除）。 |
| `openRepairSession` | `true` | 另开一个可见的会话，专门负责修复。 |
| `autoContinue` | `true` | 排入一轮后续回合，让救回来的对话自己接着往下走。 |
| `language` | `bilingual` | `bilingual`（英文在上、中文在下）、`en` 或 `zh`。作用于修复任务、提示词通告和工具输出。 |
| `neverDisable` | 16 个框架包 | 永不自动停用的包。与内置底名单**合并**，不是替换——追加你自己的包，不会意外漏掉 `dsh-tools`。 |
| `startupGraceMs` | `45000` | 激活后的静默期（45 s），避免把加载器的抖动当成故障；静默期结束后会跑一次重扫。 |
| `scanIntervalMs` | `60000` | 周期性重扫（60 s），这样在静默期内出现的 schema 也会被抓到。 |
| `repairCooldownMs` | `1800000` | 同一个插件在这个时间窗内（30 分钟）最多开一个修复会话。 |
| `maxQuarantinesPerHour` | `4` | 自动停用的全局刹车（每小时最多 4 次），免得一个系统性问题把整个 profile 清空。 |
| `maxRecoveriesPerSession` | `2` | 每段对话自动恢复的次数，超过就交给用户。 |
| `scanMaxBytes` | `2097152` | 在包里搜工具名时，单个文件的读取上限。 |
| `scanMaxFiles` | `400` | 搜索时单个包的文件数上限。 |
| `stateDir` | `$DSH_HOME/plugin-rescue` | `state.json` 放在哪。 |

把**所有**自动化都关掉，只需要两个键：

```yaml
- id: plugin-rescue
  name: dsh-plugin-rescue
  config:
    quarantineOnDetect: false
    healOnRequestError: false
```

此后它就只会回答 `plugin_rescue_diagnose` / `plugin_rescue_status`，并把发现写进状态文件——不碰任何插件。

16 个「永不自动停用」的默认包是 `dsh-plugin-manager`、`dsh-plugin-rescue`（它自己）、`cordis-plugin-loader`、`cordis-plugin-include`、`cordis-plugin-timer`、`dsh-tools`、`dsh-hmr`、`dsh-api-gateway`、`dsh-host-webserver`、`dsh-client-modules`、`dsh-typert-registry`、`dsh-api-remotes`、`dsh-api-remote-access`、`dsh-client-connection`、`dsh-host-frontend-static`、`dsh-host-plugin-inventory`。以 `@deepseek-ai/*` 发布的包由另一条规则保护。

## 平台与限制

- **这是 DSH 0.2.x 的适配层。** 它建立在内部契约上，而不是已发布的 API：`ctx.tools.schemas()`、`tools/change` 与 `agent/request-error` 事件、`systemPrompt.section()`、`sessionController.create()/prompt()`，以及 `pluginManager` 返回的结构。每一项都**只在激活时探测一次**（`lib/contract.js`）；缺哪一项，就只关掉需要它的那项能力，写一行可见的日志，并在 `plugin_rescue_status` 里加一行。插件绝不会因为契约缺失而抛异常——一个会崩的救援插件比没有救援插件更糟。具体是：
  - 没有 `ctx.tools.schemas()` → 扫描和 `plugin_rescue_diagnose` 关闭；`plugin_rescue_diagnose` 会回答 `degraded: true`，而不是假装什么都没坏；
  - 没有 `ctx.on()` → 没有事件监听；只剩定时扫描，而 schema 不可用时它也会一起跳过；
  - 没有 `sessionController` → 没有修复会话，也没有自动续跑；
  - 没有 `pluginManager` → 只能报告，什么都停用不了、也恢复不了；
  - 没有 `systemPrompt.section()` → 隔离通告不会被注入。
- **失败的那一步本身救不回来。** 工具列表在 step 开始时就已冻结，重试发的还是同一个 schema。插件让这一步正常失败，下一轮接着走对话；主动扫描才是主要防线。
- **归属是证据，不是证明。** DSH 不保存 tool→plugin 映射。动态拼工具名的插件，源码扫描找不到它；退路是包名相似度匹配，而修复任务和 `plugin_rescue_diagnose` 都会把它标成猜测。
- **`restart-required` 就照实报 `restart-required`。** 有些 host 模块不支持热卸载；这种情况下插件会说需要重启，而不是声称成功。
- **`output.schema` 不在范围内。** DSH 在注册时就校验它，它不可能弄坏请求。
- **只处理「请求被拒」这一类故障。** 工具抛异常、界面变空白、内存泄漏——这些都不覆盖。
- **扫描是结构检查，不是完整的 JSON Schema 校验器。** 它抓的是 provider 实际会拒绝的那些形状；没有实现规范。
- **Windows、macOS、Linux** —— 没有平台相关代码（在 Windows 上开发和测试；测试用 `os.tmpdir()`）。
- **开销：** 每个无法归属的致命工具做一次包扫描，受 `scanMaxFiles` 与 `scanMaxBytes` 约束；结果缓存 60 s，在 `plugin-manager/changed` 时失效。

## 它不做什么

- **它不改你的代码。** 出问题的插件里，没有一个文件被写入、格式化或打补丁。修复发生在修复会话里，由那个握着证据的 agent 按自己的审查流程完成。
- **它不做重构。** 即使在修复任务里，指令也是明确的：只修让请求失败的那个 schema 问题——不重构、不升级依赖、不扩大范围。
- **它不悄悄猜。** 如果没有已装包提到这个工具名，被动路径会直接放弃，而不是去停用「看起来最像」的那个包；真的退到包名相似度时，每个界面都会写明「这是猜测」。
- **它不停用框架。** `@deepseek-ai/*` 和那 16 个地基层包永远只报告。
- **它不替你定策略。** 自动隔离默认关闭；那些刹车（`maxQuarantinesPerHour`、`repairCooldownMs`）和永不自动停用名单，只在你主动开启之后才起作用。
- **它不联网回传。** 没有网络、没有遥测、没有账号。

## 实现方式

四层，每层都能单独成立：

1. **体检（Detect）** —— 在 `tools/change` 和 60 s 定时器上，校验每个已注册工具的 `parameters`（全局视图，加上每个活着的 Agent 的作用域视图）。问题被分成「必然非法」（15 类：`required` 不是数组、`properties` 不是对象、`items` 是元组写法、`type` 写错、`additionalProperties` 不是布尔、`oneOf` 太短……）和「可疑」（`anyOf`、`$ref`、`not`……）。只有第一类才够格触发停用。
2. **归属（Attribute）** —— 读 profile 清单，然后在每个包的源码里搜 `name: '<tool>'`。命中定义点是强证据；结果会带着 `file:line` 和那一行源码进修复任务。没命中 → 退到包名相似度，并明确标注。
3. **隔离（Quarantine）** —— `pluginManager.setBundleEnabled(bundle, false)`（profile patch 里声明的那一行则用 `setPluginEnabled(entryId, false)`），和 Plugins 页面走的是同一条路径。然后轮询最多约 1 s，确认工具真的消失了，再记录到 `$DSH_HOME/plugin-rescue/state.json`。
4. **修复与复验（Heal & verify）** —— 对受影响的 Agent 拒绝该工具（`agent.ctx.tools.restrict({ deny })`），排入一轮后续回合，带着 provider 报错、`file:line` 和机制说明开修复会话。修复落地后，`plugin_rescue_restore` 重新启用、等工具回来、重扫，然后才宣布成功——否则再次停用，并指出仍然存在的问题。

文件职责：

```text
index.js            插件入口：两个监视器、四层、三个工具
lib/schema.js       纯 JSON Schema 检查 + 机械修复（不访问 Host）
lib/classify.js     provider 报错文本 → 结构化故障记录
lib/owners.js       tool → 包：靠源码证据做归属
lib/manager.js      pluginManager 的防御性封装 + 包目录解析
lib/repair.js       修复任务文本（双语）与会话创建
lib/state.js        持久化的隔离/故障记录、每小时刹车、提示词通告
lib/tools.js        三个 agent 工具：schema、执行、渲染输出
lib/config.js       设置、默认值、永不自动停用名单
lib/contract.js     一次性探测内部 Host 契约
lib/i18n.js         英文/中文/双语渲染
```

`lib/schema.js` 刻意不引入任何 Host 依赖——这一部分值得在给插件作者用的 CI lint 里复用。

插件的详情文档（就是 DSH 在 **Plugins** 里显示的那一页）是 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 开发

```bash
node --test test/unit.mjs test/plugin-test.mjs test/manager-test.mjs
npm test                       # same command
node --check index.js          # repeat for every changed file
npm pack --dry-run             # inspect the published file list
```

测试套件不需要服务、不需要网络：`plugin-test.mjs` 造了一个假 Host（注册表、事件表、插件管理器、会话控制器），驱动整条生命周期——体检 → 归属 → 隔离 → 修复会话 → 恢复 → 复查 → 被动救火 → 永不停止。三个文件合计 60+ 条断言。

## 隐私

这个插件不收集任何东西，也不发送任何东西。它读取：profile 的插件清单、已装包的源文件（受 `scanMaxFiles`/`scanMaxBytes` 约束）、已注册工具的 schema，以及一次失败的模型请求的文本。它自己的状态只有一个文件，在包外：`$DSH_HOME/plugin-rescue/state.json`（隔离记录和最多 80 条最近故障）。隔离一个插件也会在你的 profile 里翻转它的启用状态——那正是这个功能本身，而且走的是 `pluginManager`，和 Plugins 页面同一条路径。不读取、不存储任何凭据；bundle 里没有网络代码。

## 许可证

MIT © 2026 pilot1992
