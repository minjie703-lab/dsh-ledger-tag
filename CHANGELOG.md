# Changelog

## 0.2.1 - 2026-12-15

### Changed
- Renamed the plugin/package/repository to `dsh-ledger-tag` (the npm name `dsh-ledger` is taken by an unrelated package). Plugin id `ledger`, data directory `.ledger`, and the `<!-- dsh-ledger:generated` view marker are unchanged for compatibility.
- Identity strings in tool descriptions, log messages, and injected instructions now say `dsh-ledger-tag`.
- Added package metadata (`author`, `homepage`, `repository`, `bugs`, `keywords`, `files`), `LICENSE` (MIT), and `.gitignore`; peer dependency ranges now carry explicit prerelease branches per the plugin-market guidance.

## 0.2.0 - 2026-12-15

### Added
- `ledger_status` tool and `state_set` event: project state card (`title` / `doing` / `next` / `warnings`) folded from events, injected into sessions, and included in `handover.md`.
- `event` entry kind and `model` source (model / simulation runs, distinct from `measured`).
- State card, glossary one-liner (enabled projects), and ranked/capped lessons in session injection; full lessons list (workspace + global) in `handover.md`.
- `ledger_glossary` accepts glossary tables whose header uses `叫法` / `词`; table cells containing `—` / `–` count as missing sources like `-`.

### Fixed
- **DSH registration compatibility**: `defineTool()` received a raw JSON Schema object as `parameters`, which DSH 0.2.x rejects (`must be a value schema object`). Added `jsonSchemaToParameterSpec()` to convert tool definitions to the DSH property-map DSL; tool registration is now guarded per tool, and injection errors no longer propagate.
- Glossary table parser counted the header row (`叫法`) as a term.

## 0.1.0 - 2026-12-12

### Added
- Layered architecture: `store`, `validate`, `inject`, `render`, `tools`, `i18n`.
- Zero-dependency in-process queue + cross-process `wx` file lock with stale-lock preemption and jittered backoff.
- Append-only `events.jsonl` with corrupt/half-line preservation and event folding for status, tags, lessons, and glossary reviews.
- Write-time validation for `claim` conditions, `source`, non-`void` refs, tag vocabulary, and actionable lesson format.
- Strictly read-only `ledger_check` with evidence path/line/anchor/escape verification.
- Trust-gated, fenced, priority-truncated `systemPrompt` injection.
- Conditional registration of `ledger_lesson` and `ledger_glossary`.
- Bilingual `zh-CN` / `en` message table and `node:test` test suite.
