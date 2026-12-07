# dsh-plugin-rescue

English | [简体中文](README.zh-CN.md)

Finds the installed plugin whose malformed tool schema is making **every** model request fail, says which plugin it is and where the registration lives, and — once you turn auto-quarantine on — quarantines it, heals the conversation that broke, and opens a separate session that owns the fix.

- Inspects the `parameters` schema of every registered tool on `tools/change` and every 60 s, and sorts violations into 15 "certainly invalid" kinds (any JSON Schema validator rejects them) and a separate "suspect" list.
- Attributes a tool to the installed package that spells its name as a `name:` literal, with `file:line` evidence; when there is no source hit it falls back to package-name similarity and **says so**.
- Reports by default (`quarantineOnDetect: false`): the finding, the exact JSON path and the `file:line` land in the state file and `plugin_rescue_status`, and the plugin is left alone. Auto-quarantine is opt-in and stays behind three brakes.
- Heals reactively too: parses the provider error, denies the offending tool for the affected Agent only, quarantines the owner, and queues one follow-up turn (max 2 per conversation).
- Bilingual output (English first, Chinese underneath; `language: en | zh | bilingual`), including the repair task it hands to the fix session.

## Why this one

`plugin_manager` can switch a plugin off, but only if a human already knows *which* plugin and *why*. DSH itself gives you no answer to either: the tool registry checks `output.schema` at registration and stores `parameters` untouched, so a schema that the provider will reject is silently legal until the first request fails — and then every turn of that conversation fails.

Here is the whole bug class in one snippet. This registers successfully in DSH 0.2.x (`ToolsService.register()` in `@deepseek-ai/dsh-tools` calls `assertSupportedJsonSchema(output.schema)` and nothing else):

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

The model API then answers `Invalid schema for function 'hf_download': true is not of type "array"` — and it rejects the **whole request**, not that one tool. The tool is still registered, so the next turn sends the same schema and fails the same way. The user experiences "DSH is broken; nothing works any more".

`plugin-rescue` is the only thing in the stack that closes that loop: it reads the schema before the provider does, finds the package that owns it, and (if you let it) takes the plugin out of the request path and hands the fix to a session with the evidence attached.

## Install

1. From a local checkout, with the plugin manager tool:

   ```text
   plugin_manager  action: install_bundle  target: <absolute path to your checkout>
   ```

2. Or from the UI: **Plugins → Add plugin**, and pick the checkout directory.

3. Prerequisites:

   - Node.js ≥ 22 (only `node:` built-ins are used; no runtime dependencies).
   - DSH `>=0.2.0-rc.2 <0.3.0-0` — see [Platform & limitations](#platform--limitations) for what happens on a future Host.
   - Nothing external: no server, no account, no network access.

The bundle registers one Host row (`id: plugin-rescue`, see `cordis.patch.yml`). Disable and re-enable it from the Plugins page after upgrading.

## Quick start

Ask the agent to check the current state of the tool registry:

> "Run `plugin_rescue_diagnose`. Is anything in here able to break my conversation right now?"

It walks every registered tool's `parameters` and answers with the tool name, the exact JSON path, the rule that is broken, and the source location of the registration (this is the card in `language: en`; the default `bilingual` prints the same lines with Chinese underneath):

```text
Found 1 tool schema(s) that would make the model request fail:
- hf_download ← dsh-huggingface
  parameters.required: must be an array of property names (got true)
  registration site: <plugins dir>/dsh-huggingface/lib/tools.js:421
```

From there, with auto-quarantine on, the plugin would have been switched off automatically at the moment it registered — before the first request failed. With the default (report-only), you decide: fix it in place, or ask the agent to disable it with `plugin_manager`.

The reactive path needs no prompt at all. When a request does fail, `plugin_rescue_status` shows what happened and which session owns the repair:

```text
Plugin rescue: 1 plugin(s) quarantined.
Quarantined plugins (temporarily disabled because their tool schema is rejected by the model API):
- dsh-huggingface: tools hf_download; reason: Invalid schema for function 'hf_download': true is not of type "array"
  disabled at 2026/1/4 10:31:07; repair Session session-9f2c
```

## Tools

| Tool | What it does | Key parameters |
| --- | --- | --- |
| `plugin_rescue_diagnose` | Read-only inspection of every registered tool schema. Reports certain rejections with their JSON path, the owning package, and `file:line`. Never disables anything. | `includeSuspect` (also list `anyOf`/`$ref`-style suspects), `limit` (1–60, default 20) |
| `plugin_rescue_status` | What is quarantined, why, which session owns the repair, plus the most recent incidents and the state file path. | `includeIncidents` (default true), `limit` (1–30, default 12) |
| `plugin_rescue_restore` | Re-enables a quarantined plugin, waits for it to come back, re-scans its tools, and quarantines it again if the schema is still invalid. This is the verification step, not a courtesy. | `bundle` (package name, required) |

A fourth, non-tool surface: while anything is quarantined, a `systemPrompt` section tells every Agent that those tools are gone and not to wait for them. It disappears as soon as the last plugin is restored.

## Configuration

All keys are optional and live in the row's `config` in your profile's `cordis.patch.yml`. A same-id row replaces the whole `config` object, so restate any field you want to keep.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `false` keeps the tools registered but turns every watcher off. |
| `scanTools` | `true` | Validate tool schemas whenever the tool set changes (plus a periodic re-scan). |
| `quarantineOnDetect` | **`false`** | `false`: inspect and report only — never disables. `true`: also disable the offending plugin when a schema is certainly invalid. |
| `healOnRequestError` | `true` | After a request has already failed, parse the provider error, locate the plugin, and act. |
| `denyForAgent` | `true` | Deny the offending tool for the affected Agent only (lifted when the plugin is restored). |
| `openRepairSession` | `true` | Open a separate visible session that owns the fix. |
| `autoContinue` | `true` | Queue one follow-up turn so the healed conversation continues by itself. |
| `language` | `bilingual` | `bilingual` (English first, Chinese underneath), `en`, or `zh`. Applies to the repair task, the prompt notice and the tool output. |
| `neverDisable` | 16 framework packages | Packages that are never disabled automatically. **Merged** with the built-in floor, never a replacement — adding your own cannot drop `dsh-tools` by accident. |
| `startupGraceMs` | `45000` | Quiet period after activation so loader churn is not mistaken for breakage; a re-scan runs after it. |
| `scanIntervalMs` | `60000` | Periodic re-scan, so a schema that appeared during the grace period is still caught. |
| `repairCooldownMs` | `1800000` | At most one repair session per plugin inside this window. |
| `maxQuarantinesPerHour` | `4` | Global brake on automatic disables, so a systemic problem cannot empty the profile. |
| `maxRecoveriesPerSession` | `2` | Automatic recoveries per conversation before it is left to the user. |
| `scanMaxBytes` | `2097152` | Per-file read limit while searching a package for a tool name. |
| `scanMaxFiles` | `400` | Per-package file-count limit while searching. |
| `stateDir` | `$DSH_HOME/plugin-rescue` | Where `state.json` lives. |

Turning **everything** automatic off is two keys:

```yaml
- id: plugin-rescue
  name: dsh-plugin-rescue
  config:
    quarantineOnDetect: false
    healOnRequestError: false
```

It then only ever answers `plugin_rescue_diagnose` / `plugin_rescue_status` and writes findings to the state file — no plugin is touched.

The 16 never-disable defaults are `dsh-plugin-manager`, `dsh-plugin-rescue` (itself), `cordis-plugin-loader`, `cordis-plugin-include`, `cordis-plugin-timer`, `dsh-tools`, `dsh-hmr`, `dsh-api-gateway`, `dsh-host-webserver`, `dsh-client-modules`, `dsh-typert-registry`, `dsh-api-remotes`, `dsh-api-remote-access`, `dsh-client-connection`, `dsh-host-frontend-static`, `dsh-host-plugin-inventory`. Packages published as `@deepseek-ai/*` are protected by a separate rule.

## Platform & limitations

- **This is an adapter for DSH 0.2.x.** It builds on internal contracts, not published API: `ctx.tools.schemas()`, the `tools/change` and `agent/request-error` events, `systemPrompt.section()`, `sessionController.create()/prompt()`, and the shape `pluginManager` returns. Each one is probed **once at activation** (`lib/contract.js`); a missing one switches off only the capability that needs it, writes one visible log line, and adds a row to `plugin_rescue_status`. The plugin never throws on a missing contract — a rescue plugin that crashes is worse than no rescue plugin. Concretely:
  - no `ctx.tools.schemas()` → scan and `plugin_rescue_diagnose` are off; `plugin_rescue_diagnose` answers `degraded: true` instead of pretending nothing is broken;
  - no `ctx.on()` → no event listeners; only the timer scan remains, and it is skipped too if schemas are unavailable;
  - no `sessionController` → no repair session and no automatic continuation;
  - no `pluginManager` → report-only, nothing can be disabled or restored;
  - no `systemPrompt.section()` → the quarantine notice is not injected.
- **The failing step itself cannot be saved.** The tool list is frozen when a step starts, so retrying re-sends the same schema. The plugin lets that step fail and continues the conversation on the next turn; the proactive scan is the main defence.
- **Attribution is evidence, not proof.** DSH keeps no tool→plugin map. A plugin that builds tool names dynamically will not be found by the source scan; the fallback is package-name similarity, and both the repair task and `plugin_rescue_diagnose` label it as a guess.
- **`restart-required` is reported as such.** Some host modules do not hot-unload; the plugin then says a restart is needed instead of claiming success.
- **`output.schema` is out of scope.** It is validated by DSH at registration time and cannot break a request.
- **Only "request rejected" failures are handled.** A tool that throws, a UI that goes blank, a memory leak — none of those are covered.
- **The scan is a structural check, not a full JSON Schema validator.** It catches the shapes providers reject in practice; it does not implement the spec.
- **Windows, macOS, Linux** — no platform-specific code (developed and tested on Windows; the tests use `os.tmpdir()`).
- **Cost:** one package scan per unattributed fatal tool, bounded by `scanMaxFiles` and `scanMaxBytes`; results are cached for 60 s and invalidated on `plugin-manager/changed`.

## What it does NOT do

- **It does not edit your code.** No file in the broken plugin is written, formatted, or patched. The fix happens in the repair session, under its own review, by an agent that has the evidence.
- **It does not refactor anything.** Even in the repair task the instruction is explicit: fix only the schema problem that made the request fail — no refactoring, no dependency upgrades, no widened scope.
- **It does not guess quietly.** If no installed package mentions the tool name, the reactive path gives up instead of disabling the nearest-looking package; if it does fall back to name similarity, every surface says "this is a guess".
- **It does not disable the framework.** `@deepseek-ai/*` and the 16-package floor are report-only, always.
- **It does not decide the policy for you.** Auto-quarantine is off by default; the brakes (`maxQuarantinesPerHour`, `repairCooldownMs`) and the never-disable list only matter once you opt in.
- **It does not phone home.** No network, no telemetry, no account.

## How it works

Four layers, each one able to stand alone:

1. **Detect** — on `tools/change` and on a 60 s timer, validate every registered tool's `parameters` (global view plus each live Agent's scoped view). Problems are split into "certainly invalid" (15 kinds: `required` not an array, `properties` not an object, tuple `items`, bad `type`, `additionalProperties` not boolean, `oneOf` too short, ...) and "suspect" (`anyOf`, `$ref`, `not`, ...). Only the first kind can justify a disable.
2. **Attribute** — read the profile inventory, then search each package's source for `name: '<tool>'`. A definition-site hit is strong evidence; the result carries `file:line` and the source line into the repair task. No hit → name-similarity fallback, clearly labelled.
3. **Quarantine** — `pluginManager.setBundleEnabled(bundle, false)` (or `setPluginEnabled(entryId, false)` for a row the profile patch declares), the same path the Plugins page uses. Then poll for up to ~1 s to confirm the tool actually disappeared, and record it in `$DSH_HOME/plugin-rescue/state.json`.
4. **Heal & verify** — deny the tool for the affected Agent (`agent.ctx.tools.restrict({ deny })`), queue one follow-up turn, open the repair session with the provider error, the `file:line`, and the mechanism explained. When the fix lands, `plugin_rescue_restore` re-enables, waits for the tool to return, re-scans, and only then declares success — otherwise it disables again and names the remaining problem.

File map:

```text
index.js            Plugin entry: the two watchers, the four layers, the three tools
lib/schema.js       Pure JSON Schema inspection + mechanical repair (no Host access)
lib/classify.js     Provider error text → structured incident
lib/owners.js       tool → package attribution by source evidence
lib/manager.js      Defensive pluginManager facade + package directory resolution
lib/repair.js       Repair task text (bilingual) and session creation
lib/state.js        Durable quarantine/incident record, hourly brake, prompt notice
lib/tools.js        The three agent tools: schemas, execution, rendered output
lib/config.js       Settings, defaults, the never-disable floor
lib/contract.js     One-shot probe of the internal Host contracts
lib/i18n.js         English/Chinese/bilingual rendering
```

`lib/schema.js` is deliberately free of Host imports — it is the part worth reusing in a CI lint for plugin authors.

The plugin's detail document (the same page DSH shows in **Plugins**) is [`docs/DETAIL.md`](docs/DETAIL.md) — currently written in Simplified Chinese.

## Development

```bash
node --test test/unit.mjs test/plugin-test.mjs test/manager-test.mjs
npm test                       # same command
node --check index.js          # repeat for every changed file
npm pack --dry-run             # inspect the published file list
```

The suite needs no service and no network: `plugin-test.mjs` builds a fake Host (registry, event map, plugin manager, session controller) and drives the full life cycle — detect → attribute → quarantine → repair session → restore → re-check → reactive heal → never-disable. There are 60+ assertions across the three files.

## Privacy

This plugin collects nothing and sends nothing. It reads: the profile's plugin inventory, the source files of installed packages (bounded by `scanMaxFiles`/`scanMaxBytes`), registered tool schemas, and the text of a failed model request. Its own state is exactly one file outside the package: `$DSH_HOME/plugin-rescue/state.json` (quarantine records and up to 80 recent incidents). Quarantining a plugin also flips its enablement in your profile — that is the feature, and it goes through `pluginManager`, the same path the Plugins page uses. No credentials are read or stored; there is no network code in the bundle.

## License

MIT © 2026 pilot1992

---

## 中文速览

**它是什么**：一个插件的工具 `parameters` 写错，DSH 注册时只校验 `output.schema`、`parameters` 原样发给模型 API，于是模型 API 会拒绝**整次请求**——那段对话从此每一轮都失败，用户看到的现象是「DSH 坏了」。这个插件专门处理这类事故，四层：体检 → 源码定位 → 隔离 → 复验。

**怎么装**：把仓库放在本机，用 `plugin_manager` 的 `install_bundle` 指向这个目录的绝对路径；或 **插件 → 添加插件** 选目录。需要 Node ≥ 22、DSH `>=0.2.0-rc.2 <0.3.0-0`，不依赖任何外部服务。

**最常用的一条命令**：让 agent 调 `plugin_rescue_diagnose`（只读），它会列出当前所有会让请求被拒的 schema，并指出是哪个已装插件注册的（附 `file:line`）。修好之后用 `plugin_rescue_restore` 恢复并复验；`plugin_rescue_status` 随时看现状。

**默认行为（1.1.0 起）**：只体检、只报告，**不会自动停用别人的插件**。想开自动隔离，在 profile 的 `cordis.patch.yml` 里给这一行加 `quarantineOnDetect: true`（另有每小时 4 次上限、同插件 30 分钟冷却、16 个地基层包永不自动停用）。`neverDisable` 可以追加你自己的包名，会和内置名单合并。

**注意事项**：出错那一步救不回来（工具列表在 step 开始时已冻结），它让这一步正常报错、下一轮接着走；归属靠源码里的 `name:` 字面量，动态拼名字的插件会退化成包名猜测并明确标注；它**不改你的代码**，只把证据交给修复会话，另外开一个可见的会话去修。
