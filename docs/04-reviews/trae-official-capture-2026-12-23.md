# 官方 Trae CN 客户端抓包对照（2026-12-23）

> 目的：用真实官方客户端请求对照 RelayGate 发往上游的请求头，校验静态审查
> （`docs/04-reviews/trae-auth-fingerprint-review-2026-12-23.md`）中未确认的项。
> 方法：系统代理指向 mitmdump（`127.0.0.1:8899`，addon `scripts/probes/capture_trae.py`），
> 官方客户端在 Trae CN 内发起一次模型对话（1 轮），抓取请求/响应概要，
> Authorization/x-ide-token/Cookie 已脱敏，只保留长度与前缀。
> 产物：`logs/trae-capture.jsonl`（156 条请求）、`logs/_headers-to-capture.txt`。

## 1. 样本

- 命中 `POST https://api5-normal.mchost.guru/api/agent/v3/llm_utils_chat`，
  HTTP 200，响应 `text/event-stream`（3445 字节，事件序列 metadata / timing_cost / output）。
- 官方同期调用的其他 agent 端点：`create_agent_task`、`workflow/start`、`commit_toolcall_result`、
  `sync_history_state`。
- 客户端 UA：`TraeCN/1.107.1 Chrome/142.0.7444.235 Electron/39.2.7 Safari/537.36`（外围）
  与 `TraeClient/TTNet`（llm_utils_chat 请求本身）。
- 版本头：`x-app-version`/`x-ide-version` = `3.4.42`；
  **`x-app-version-code` / `x-ide-version-code` = `20261217`**。

## 2. 官方 llm_utils_chat 请求头（实测，脱敏）

| 头 | 官方值（实测） | RelayGate 现状 | 判定 |
|---|---|---|---|
| `x-app-version-code` | `20261217` | `20260212` | 值不符（静态推断错了） |
| `x-ide-version-code` | `20261217` | `20260212` | 值不符 |
| `x-ide-version-type` | `stable` | `stable` | 一致（静态审查说的 `quality` 不成立） |
| `x-custom-trace-id` | 32hex，与 `traceparent` 同值 | 独立 32hex | 一致（形态一致） |
| `traceparent` | `00-<trace_id 32hex>-<span 8hex>-01` | 无 | 缺 |
| `x-tt-trace-id` | `00-<a>-<b>-01` | 同形态 | 一致 |
| `x-flow-traceparent` | `04-<trace_id 32hex>-<span>-01` | 同形态 | 一致 |
| `x-user-region` | `CN` | 无 | 缺 |
| `x-harness` | `1` | 无 | 缺 |
| `x-agent-host-type` | `0` | 无 | 缺 |
| `x-bridge-transport` | `aha` | 无 | 缺 |
| `x-ahanet-timeout` | `86400` | 无 | 缺 |
| `x-trae-exec-review-capability` | `exec_review_v1` | 无 | 缺 |
| `x-request-pin` | 每请求 16hex 随机 | 无 | 缺（每请求动态） |
| `x-requested-at` | 秒级 Unix 时间戳 | 无 | 缺（每请求） |
| `x-requested-at-ms` | 毫秒级 Unix 时间戳 | 无 | 缺（每请求） |
| `x-request-id` | `req_<uuid>` | `<uuid>` | 形态轻微不同 |
| `x-helios` | 每请求 48 字节 base64 动态值 | 无 | 缺（每请求动态） |
| `x-medusa` | 每请求 796 字节 base64 动态值 | 无 | 缺（每请求动态） |
| `x-neptune` | `-11\|50:51:59:00:09`（稳定） | 无 | 缺（稳定常量） |
| `accept` | `*/*` | `text/event-stream` | 小差异 |
| `package-type` / `request-traffic-type` | `stable_cn` /（未见 `request-traffic-type`） | 有 `request-traffic-type: prod` | 官方此请求**未发** `request-traffic-type`，relay 多发 |
| `x-trae-request-id` | 无 | 有 | relay 多发 |
| `x-uid` | 无（授权在 Authorization 内） | 有 | relay 多发 |
| `x-device-brand` | `21N5` | `82RF`（默认） | 设备指纹不同（账号实际设备） |
| `x-os-version` | `Windows 11 Enterprise LTSC 2024` | `Windows 10`（默认） | 设备指纹不同 |
| `X-Cloudide-Token` | 无 | 已删 | 一致 |

动态签名头（每请求变化，158/158 条不同值）：`x-helios`、`x-medusa`、`x-neptune`
（neptune 稳定）、`x-request-pin`（每请求 16hex，只在 `/api/agent/v3/*` 出现）。
`x-harness` 固定 `1`；`x-machine-id` 32hex、`x-device-id` 数值型。

## 3. 与静态审查结论的偏差（必须修正）

1. **`x-ide-version-type`**：静态审查写「真机为 `quality`」；实测官方 `llm_utils_chat` 发的是
   **`stable`**，RelayGate 当前值 `stable` 是对的，**不要改**。
2. **版本码**：静态审查依据 `extension.js` domain 配置写 `20260212`，但官方客户端（2026-12-23
   版本）实际发的是 **`20261217`**。`20260212` 与 `20261217` 都非旧 `20260811`，需改默认值。
3. **遗漏头**：静态审查未列出 `x-agent-host-type`、`x-ahanet-timeout`、`x-bridge-transport`、
   `traceparent`、`x-trae-exec-review-capability`、`x-requested-at(-ms)`、`x-helios`、
   `x-medusa`、`x-neptune`。其中静态常量（`x-agent-host-type=0`、`x-bridge-transport=aha`、
   `x-ahanet-timeout=86400`、`x-harness=1`、`x-neptune`）可直接补；动态头需算法。
4. **relay 多发**：官方该请求未见 `request-traffic-type: prod`、`x-trae-request-id`、`x-uid`
   （需进一步确认是否被代理层/网关剥离）。
5. 设备指纹差异（`x-device-brand`/`x-os-version`）取决于账号实际设备；RelayGate 用账号设备数据
   （`authInfo.devices`）时正常，默认值 `82RF`/`Windows 10` 仅在无设备数据时出现。

## 4. 能否验证「上游是否校验某头」

- 可做：改 `headers.js` 后发一次真实 `llm_utils_chat`（同 model 同 prompt）对比响应状态/错误码
  （参考 `scripts/probes/version-code-experiment.js`）。
- 本次抓包只证明「官方发什么」，不证明「上游校验什么」；校验实验需要动真实上游配额。

## 5. 现场状态（未收尾）

- mitmdump 仍在 `127.0.0.1:8899` 后台运行（job `bash-6a0957294540429f`）。
- 系统代理当前指向 `127.0.0.1:8899`（原：关闭，服务器 `127.0.0.1:2080`）。
- CA `mitmproxy-ca-cert.cer` 已加入当前用户 Root（如需移除：`certutil -user -delstore Root`）。
- 还原命令：`Set-ItemProperty HKCU:\...\Internet Settings ProxyEnable 0`，并恢复
  `ProxyServer=127.0.0.1:2080`。
