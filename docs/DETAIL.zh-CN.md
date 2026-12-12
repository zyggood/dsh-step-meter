# 步进计量

[English](DETAIL.md) ｜ 中文

一个 DSH 的 *turn* 里可以包含很多 *step*。每条带工具调用的 assistant 消息结束一个
step，它的工具批次随即执行，循环再带着结果开启下一个 step。因此开销是按 step 累
的，而模型平时只看得见自己所处的这个 turn —— 它分辨不出哪一步便宜、哪一步贵。

这个插件就补上这一段，别的什么都不做。每个 step 结束后测量一次，在下一次请求前交
给模型一行：

```
[meter] turn 1 step 4 | context 48,210 (+14,200) / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).
```

## 测了什么

| 字段 | 来源 |
|---|---|
| `turn N step M` | 正在测量的那个 `step/end` 事件 |
| `context X (+Δ) / Y tokens` | `contextPressure` 投影：`X` 是下一次请求的 prompt 大小；`+Δ` 是相对上一个已测 step 的增量（`+Δ` / `-Δ`，第一个测得 step 上省略）；`Y` 是该 route 的容量 |
| `total in` | `tokenUsage` 投影：`uncachedInputTokens` + `cacheReadTokens` + `cacheWriteTokens` |
| `(cached)` | `cacheReadTokens` 在 **`total in` 里**的占比 |
| `out` | `tokenUsage` 投影的 `outputTokens` |
| `step Xs (turn Ys)` | `step/start` 与 `turn/start` 事件的落盘时间，量到这个 `step/end` |

DSH 的四个用量桶是**互斥**的 —— `uncachedInputTokens` 不含缓存桶，而不是把它们
算在内 —— 所以 `total in` 是四者之和，与 DSH 自己的 `pressureFrom` 算法一致。若只
报未缓存那一桶，括号里的数会比它所修饰的总数还大（`total in 1,100 (cached
40,000)`）；因此 cached 这个数字永远是 `total in` 的一部分，而不是与它并列的另一项。

耗时按落盘时间算（commit-to-commit），而不是"我的监听器被触发到现在"。并且，当插件
是在 step 或 turn 已经开启*之后*才挂载时 —— 比如 profile 重组、HMR 重载，或在一个
新进程里恢复会话 —— 内存里并没有起始时钟；这时耗时会从事件日志里回溯找回，因为每
条日志事件都带着自己的落盘时间。回溯只走到当前 turn 自己的开启事件为止，所以代价
以 turn 为界，绝不会随会话总长度增长。

每个字段都是可选的。DSH 在不同时刻才报出不同的数据 —— provider 的用量要等
assistant 消息定稿才到，容量则要等适配器声明之后才有 —— 所以测不到的字段就省略，
而不是印一个猜的值；缺位置信息也省略，而不是写成 `NaN`。全都测不到时，这行就只剩
`[meter]`：

```
[meter] turn 2 step 1.
```

## 故意不做的事

- 不加工具、不加命令、不新增事件类型。
- 不写人格规则、不写多段 prompt —— 只有一句最小的 system prompt 说明 `[meter]`
  （带 `complete: true` 的 preset 会自动跳过）。
- 不改写上下文、不写 transcript 文件、不调 `tools.restrict()`。
- 不提供 agent preset：它就是一行普通的 Host 插件，所以 `minimal`、`standard`
  以及任何自定义 preset 都会自动带上，无需逐个告知。

因为它只读取 DSH 已经算好的值，并追加一条普通 `user` 消息，所以除了那条消息进入下
一次请求之外，它不会改变任何其他插件看到的东西。

## 什么时候才会投递

- 会话的第一个 step 没有东西可报，所以什么都不会收到。
- 在某个 turn 最后一个 step 测得的那行会被暂存，等下一个 turn 的第一个 step 再投递。
- 一次没有被唤醒消息的 turn 根本不花任何模型调用。插件不会碰这类 step，因此绝不会
  把这个空转变成一次计费，而那行暂存的摘要会继续等着第一个真正调用模型的 step。

## 配置

没有配置。这一行不接受 config，插件也不导出 `Config` schema；若在那里放一个普通
JSON Schema，Cordis 会去调它的 `.validate`，反而导致激活失败。

## 停用与移除

- **停用但保留安装：** 在 DSH 的 **插件** 页里关掉 **步进计量** 这一行，或在 profile
  的 `cordis.patch.yml` 里加 `- id: step-meter` 并带上 `disabled: true`。
- **卸载：** 在 **插件** 页里移除该 bundle（或 `plugin_manager remove_bundle`），插件
  行也会一并消失。

两者都不会动 `preset-minimal` 或任何其他插件的行。

## 验证

- `node test/meter.test.js` —— 格式化、字段省略，以及完整的
  `step/end` → `agent/pre-step` 状态机，包括空唤醒守卫、被拒绝的 step，和 turn 中途
  挂载后的起始时钟回溯。
- `node scripts/run-in-dsh.mjs test/session.integration.mjs` —— 用脚本化的 provider
  启动真实的 AgentLoop、会话日志、投影、token meter 与原生工具执行器，跑一个三
  step 的 turn，并断言第 2 个 step 的请求带上了实测的 `[meter]` 行。同时检查日志能连
  同注入的消息一起重载，以及空唤醒不花调用。
- `node test/resources.test.mjs` —— Plugin Manager 读取的图标与 locale 资源格式正确，
  且都由 manifest 声明。
