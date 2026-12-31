# dsh-step-meter

English ｜ [中文](README.zh-CN.md)

One measurement per model **step**, one line in the next prompt. Nothing else.

``` 
[meter] turn 1 step 4 | context 48,210 (+14,200) / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).
```

A DSH turn can hold many steps — every tool-using assistant message ends one —
so cost accrues per step while the model normally only sees its turn. This
plugin measures at `step/end`, when the step's assistant message and usage are
already durable, and delivers at the next `agent/pre-step`, including the
per-step context delta (`+14,200` / `-3,200`) from step 2 onward.

Host-only, preset-free, tool-free: it registers no tool, rewrites no context,
and restricts nothing, contributing only one minimal system-prompt sentence
explaining `[meter]` (which presets with `complete: true` skip automatically).

## Install

Install via CLI (recommended):

```sh
dsh plugin --profile web add dsh-step-meter
# GitHub fallback:
dsh plugin --profile web add github:zyggood/dsh-step-meter
```

Or in DSH, open **Plugins** → **Install bundle** and point it at this repository:

```
github:zyggood/dsh-step-meter
```

Or from a local clone:

```
plugin_manager install_bundle target="file:C:/path/to/dsh-step-meter"
```

The bundle adds one Host-only plugin row (`step-meter`); disable or remove it
from **Plugins** at any time.

## Requirements

- DSH `^0.2.3-alpha.2` (see `engines.dsh`).

## Tests

```
node --test test/*.test.js            # 31 unit tests
node scripts/run-in-dsh.mjs test/session.integration.mjs
node test/resources.test.mjs
```

## License

MIT — see [LICENSE](LICENSE).

See [docs/DETAIL.md](docs/DETAIL.md) for the measured fields, the delivery
rules, and the verification commands. 中文详解：[docs/DETAIL.zh-CN.md](docs/DETAIL.zh-CN.md).

## DSH Plugin Listing Authorization

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
