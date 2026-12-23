# 2026-12-23 Trae CN 假版本头与 AHA 层差异排查

范围：Trae CN 渠道（`mchost.guru` 域）的 `llm_utils_chat` 请求与官方 Trae CN 客户端（AHA 层）实测的差异，以及 RelayGate 为此做的修正。

## 结论

1. `x-ide-version-code` / `x-app-version-code` 的真值不是 `20260212`。官方 Trae CN 客户端 AHA 层（`x-bridge-transport: aha`，`app_id 1030602`）上报 `app_version = 20261217`，`llm_utils_chat` 请求头两个版本码均为 `20261217`。`20260212` 是 IDE/补全层（`api/ide/v1/*`）domain config 的值；`2.3.122315` 是 `tronBuildVersion`。
2. `x-helios` / `x-medusa` 是官方客户端私有签名头，由本地二进制（native DLL）生成，算法不在 JS bundle 中；RelayGate 无法自行伪造，已确认不属于版本问题。
3. 官方请求还包含我们此前缺失的静态/每请求头（`x-harness`、`x-agent-host-type`、`x-ahanet-timeout`、`x-bridge-transport`、`traceparent`、`x-request-pin`、`x-requested-at` 等），已补进 `src/lib/headers.js`；官方 `llm_utils_chat` 不发的 `request-traffic-type`、`x-uid`、`X-Trae-Request-ID` 已移除。
4. `npm test` 全绿（`unit.test.js` 339，含新增头对齐回归用例），probe 对比 `status: MATCH`。

## 限流（4011）与头

- 上游 4011 的测试映射见 `src/test/rate-limit.test.js`（`upstreamCode 3004` + `UPSTREAM_STREAM_ERROR` → `rate_limit`，换号）。
- 流内错误若由 `openai.js` 的 SSE error 事件上报，会记模型冷却并换号；本次现象（traffic 500、无 `[pool]` 日志）尚未最终定位，不能把 4011 直接归因为版本头导致，仍需真实的 `llm_utils_chat` 响应体确认。

## 验证状态

- 已验证：`npm test` 全绿（`unit.test.js` 339），`scripts/probes/trae-cn-client-probe.js` 输出 `status: MATCH`。
- 未验证：线上重启后 `llm_utils_chat` 的真实响应是否从 500 / 限流转为 200；需要重启网关后以真实对话请求确认。
- 生效方式：结束占用 19900 端口的 node 进程后按平时启动方式拉起（本机 13:00 启动的旧进程仍在运行）。

## 涉及文件

- `src/lib/version-defaults.js`：`DEFAULT_IDE_VERSION_CODE` → `20261217`。
- `src/lib/headers.js`：补齐官方头，移除多余头。
- `scripts/probes/trae-cn-client-probe.js`：对比基准同步为 `20261217`。
- `src/upstream/client.js`：注释同步。
- `src/test/unit.test.js`：新增「llm_utils_chat 头对齐官方抓包」用例。
- `CHANGELOG.md`：记录本次改动。
