# Changelog

All notable changes to this project are documented here.
The format is [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] — 2026-12-04

First public release. The behaviour changes below are small in code and large in expectations, so read the first item before upgrading.

### Changed

- **`quarantineOnDetect` now defaults to `false`.** A fresh install inspects every tool schema, writes the finding (with the exact JSON path and the `file:line` of the registration) and opens nothing; it does not disable plugins. Set `quarantineOnDetect: true` to get the previous behaviour. This is a *behaviour* break, not an API break: an existing profile that never set the key will stop auto-disabling plugins after the upgrade. The brakes (`maxQuarantinesPerHour`, `repairCooldownMs`, `startupGraceMs`, the never-disable list, the post-grace re-scan) are unchanged and still apply once the key is enabled.
- When a fatal schema is found and `quarantineOnDetect` is off, the report now says so explicitly — `automatic quarantine is off (quarantineOnDetect=false) — the plugin was NOT disabled` — and records it as an incident, so "nothing happened" can be told apart from "it failed". Reported at most once per tool per 10 minutes.
- `NEVER_DISABLE` is no longer a hard-coded constant in `index.js`. The 16 package names are now the default of the new `neverDisable` setting (`lib/config.js`), and a configured list is **merged** with that floor instead of replacing it, so adding a package can never drop `dsh-tools` from the list by accident.
- The repair magazine, the quarantine notice in the system prompt, the recovery turn, and the rendered tool output are now **bilingual**: English first, Chinese underneath. `language: en | zh | bilingual` controls it; `bilingual` is the default. The step headings, the commands, and the constraint "fix only the schema problem that made the request fail" now exist in English.

### Added

- `neverDisable: string[]` (default: the 16 framework packages). Accepts an array or a comma/whitespace separated string; merged with the built-in floor; deduplicated.
- `language: 'bilingual' | 'en' | 'zh'`.
- `lib/contract.js`: one-shot probe of the internal DSH contracts the plugin depends on (`tools.schemas()`, `ctx.on()`, `systemPrompt.section()`, `sessionController`, `pluginManager`). A missing contract disables only the capability that needs it, logs one line, and shows up in `plugin_rescue_status` — it never throws.
- `plugin_rescue_diagnose` reports `degraded: true` (instead of "nothing is broken") when `ctx.tools.schemas()` is unavailable.
- Tests: the report-only default, the never-disable list (both the built-in floor and a configured entry) against a live fake Host, contract degradation, the `neverDisable` merge rules, the bilingual repair magazine, and the bilingual prompt notice.
- `LICENSE` (MIT), `CHANGELOG.md`, this repository's package metadata (`repository`, `homepage`, `bugs`, `author`, `engines`), and a `test` script.
- README rewritten around the failure mechanism, with a "What it does NOT do" section.

### Fixed

- `docs/DETAIL.md` claimed a 20-second startup grace period; the code has always used 45 s.
- The never-disable message called every listed package "framework built-in", which is wrong for a user-added entry; it now names the actual reason (framework floor or configured `neverDisable`).

### Kept

- The four layers (detect → attribute → quarantine → verify) and their order.
- Source-literal attribution in `lib/owners.js` (no "guess from registration order").
- `maxQuarantinesPerHour`, `repairCooldownMs`, `startupGraceMs`, and the re-scan after the grace period.
- The constraint in the repair task: fix only the schema problem, no refactoring.
- Zero runtime dependencies (Node built-ins only).

## [1.0.0] — earlier

Initial internal version: schema inspection, source attribution, quarantine, reactive healing, repair sessions, and the three agent tools.
