# Step meter

English ｜ [中文](DETAIL.zh-CN.md)

A DSH *turn* can contain many *steps*. Each assistant message that carries tool
calls ends a step, its tool batch runs, and the loop opens the next step with
the results. Cost therefore accrues per step, but the model normally only sees
the turn it is inside — it cannot tell a cheap step from an expensive one.

This plugin closes that gap and does nothing else. After every step it measures,
and before the next request it hands the model one line:

```
[meter] turn 1 step 4 | context 48,210 (+14,200) / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).
```

## What it measures

| Field | Source |
|---|---|
| `turn N step M` | the `step/end` event being measured |
| `context X (+Δ) / Y tokens` | the `contextPressure` projection (`X`, next request prompt size), per-step delta from the previous measured step (`+Δ` / `-Δ`, omitted on the first measured step), and the route's capacity (`Y`) |
| `total in` | the `tokenUsage` projection: `uncachedInputTokens` + `cacheReadTokens` + `cacheWriteTokens` |
| `(cached)` | the `cacheReadTokens` share **of `total in`** |
| `out` | the `tokenUsage` projection's `outputTokens` |
| `step Xs (turn Ys)` | the commit times of the `step/start` and `turn/start` events, measured to this `step/end` |

DSH's four usage buckets are **disjoint** — `uncachedInputTokens` excludes the
cache buckets rather than containing them — so `total in` is their sum, the same
arithmetic DSH's own `pressureFrom` performs. Reporting only the uncached bucket
would produce a parenthetical larger than the total it qualifies
(`total in 1,100 (cached 40,000)`); the cached figure is therefore always a
part of `total in`, never a peer of it.

Elapsed time is commit-to-commit rather than "time since my listener fired", and
it is recovered from the event log when this plugin mounted *after* the step
or turn opened — a profile recomposition, an HMR reload, or a session resumed
in a fresh process holds no in-memory start clock, but every log event carries
its commit time. The recovery walk stops at the current turn's own opening
event, so its cost is bounded by the turn, never by total session length.

Every field is optional. DSH reports each one at a different moment — provider
usage only arrives with a settled assistant message, a capacity only when an
adapter advertises one — so a field that could not be measured is omitted
rather than printed as a guess, and a missing position is omitted too rather
than rendered as `NaN`. With nothing measurable the line is just `[meter]`.

```
[meter] turn 2 step 1.
```

## What it deliberately does not do

- No tool, no command, no new event type.
- No persona rules or multi-paragraph prompt — only one minimal system-prompt sentence explaining `[meter]` (skipped automatically by presets with `complete: true`).
- No context rewriting, no transcript file, no `tools.restrict()`.
- No agent preset: it is an ordinary Host plugin row, so `minimal`, `standard`,
  and any custom preset all get it without being told.

Because it only reads values DSH already computed and appends one ordinary
`user` message, it cannot change what any other plugin sees apart from that one
message entering the next request.

## When a line is delivered

- The first step of a session has nothing to report, so it receives nothing.
- A line measured at the last step of a turn is held and delivered at the first
  step of the next turn.
- A turn opened with no waking message spends no model call at all. The plugin
  leaves such a step untouched, so it never turns that no-op into a charge, and
  the held line stays pending for the first step that really calls the model.

## Configuration

None. The row takes no config, and the plugin exports no `Config` schema; a
plain JSON Schema there would make Cordis call `.validate` on it and fail
activation.

## Disabling or removing

- **Disable, keep installed:** turn off the **Step meter** row under
  **Plugins** in DSH, or add `- id: step-meter` with `disabled: true` to the
  profile's `cordis.patch.yml`.
- **Uninstall:** remove the bundle in **Plugins** (or
  `plugin_manager remove_bundle`), which also drops the row.

Neither touches `preset-minimal` or any other plugin's row.

## Verification

- `node test/meter.test.js` — formatting, field omission, and the full
  `step/end` → `agent/pre-step` state machine, including the empty-wake guard,
  a rejected step, and start-clock recovery after a mid-turn mount.
- `node scripts/run-in-dsh.mjs test/session.integration.mjs` — boots the real
  AgentLoop, session log, projections, token meter, and native tool executor
  against a scripted provider, runs one turn of three steps, and asserts the
  request for step 2 carried a measured `[meter]` line. It also checks that the
  log reloads with the injected messages and that an empty wake spends no call.
- `node test/resources.test.mjs` — the icon and locale resources Plugin Manager
  reads are well-formed and declared by the manifest.
