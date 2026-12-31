# dsh-step-meter

[English](README.md) ｜ 中文

每个模型 **step** 测一次，下一轮 prompt 里多一行。别的什么都不做。

```
[meter] turn 1 step 4 | context 48,210 (+14,200) / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).
```

一个 DSH 的 turn 里可以装很多 step —— 每条带工具调用的 assistant 消息都结束一个
step —— 所以开销是按 step 累的，而模型平时只看得见自己所处的 turn。这个插件在
`step/end` 处测量（此时该 step 的 assistant 消息与用量都已落盘），并在下一次
`agent/pre-step` 时投递，从第 2 个 step 起还带上每一步的上下文增量
（`+14,200` / `-3,200`）。

Host-only、不带 preset、不提供工具：不注册任何工具、不改写上下文、也不限制任何
东西，只贡献一句最小的 system prompt 来说明 `[meter]`（带 `complete: true` 的
preset 会自动跳过这句）。

## 安装

推荐通过 CLI 安装：

```sh
dsh plugin --profile web add dsh-step-meter
# GitHub 源：
dsh plugin --profile web add github:zyggood/dsh-step-meter
```

或者在 DSH 里打开 **插件** → **安装 bundle**，填这个仓库：

```
github:zyggood/dsh-step-meter
```

或者用本地克隆：

```
plugin_manager install_bundle target="file:C:/path/to/dsh-step-meter"
```

这个 bundle 只加一行 Host-only 插件（`step-meter`）；随时可以在**插件**页里把它
停用或移除。

## 环境要求

- DSH `^0.2.3-alpha.2`（见 `engines.dsh`）。

## 测试

```
node --test test/*.test.js            # 31 个单元测试
node scripts/run-in-dsh.mjs test/session.integration.mjs
node test/resources.test.mjs
```

## 许可证

MIT —— 见 [LICENSE](LICENSE)。

测了哪些字段、什么时机投递、怎么验证，见
[中文详解](docs/DETAIL.zh-CN.md) ｜ [English](docs/DETAIL.md)。

## DSH Plugin 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
