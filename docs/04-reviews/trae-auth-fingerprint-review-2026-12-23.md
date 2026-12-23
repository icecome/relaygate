# TRAE 客户端鉴权与指纹审查（2026-12-23，当前修复复审）

> 审查对象：`src/lib/headers.js`、`src/lib/auth.js`、`src/upstream/client.js`（2026-12-23 工作树未提交改动）
> 参照物：`C:\opt\workstations\agents\Trae CN\resources\app\modules\ai-agent\harness.dll`（Rust 客户端，含 `harness\cloud-api\src\shared\headers.rs`）、`resources\app\extensions\ai-completion\dist\extension.js`、`resources\app\product.json`、`manifest.json`。
> 方法：静态字节级取证（grep/切片/DLL 字符串），未向真实上游发请求。

## 1. 实测差距总表

| # | 项 | 官方客户端实测值 | 网关实测发出值 | 证据位置 |
|---|---|---|---|---|
| 1 | `x-ide-version-code` / `x-app-version-code`（头） | `20260212`（domain config `xVersionCode`，8 个区域同值） | `20260811` 硬编码 | `extension.js` 模块 `55696`；`src/lib/headers.js:77-78` |
| 2 | body `ide_version_code` | `20260212`（取 `xVersionCode`） | `20260811` 硬编码 | `src/upstream/client.js:189` |
| 3 | `x-ide-version` / `x-app-version` / `app-version` | `3.4.42`（`manifest.appVersion`） | `3.4.42`（读 `client-meta`，一致） | `manifest.json` |
| 4 | `x-*.version-code` 按 manifest 读法 | `manifest.buildVersion=2.3.122315` | —— | `client-meta.js` 的 `buildVersion` |
| 5 | `x-user-region` | 官方 harness 头集合包含 | 未发 | `headers.dll` 头部块 @332029448 |
| 6 | `x-web-id` / `x-device-id` 等设备头 | 官方发 `x-web-id` | 网关无 `x-web-id` | 同上 |
| 7 | `x-harness`、`x-plugin-channel`、`X-Agent-Debug-Mode` | 官方有 | 无 | 同上 |
| 8 | `x-trae-agent-env`、`x-tt-env`、`x-use-ppe`、`x-env-lane`、`traceparent`、`x-harness-window-type` | 官方有（环境/实验分组头） | 无 | 同上 |
| 9 | `X-Trae-Authorized-Services` / `X-Trae-Exec-Review-Capability` / `X-Trae-Mobile-Commit-Id` / `X-Tunnel-ID` / `voice-conversation-id` / `X-User-Real-IP` | 官方头集合有 | 无 | 同上 |
| 10 | `X-Request-Pin` / `X-Requested-At` | 官方有 masticate 签名请求 pin（`headers.rs` 附近） | 无 | `harness.dll` @332005828 |
| 11 | `x-cloudide-token` | 官方仅 `enterprise_skill` / gtm 接口用；`llm_utils_chat` 路径没有 | 网关对所有上游请求都发 | `ai-modules-chat/dist/index.mjs`；`headers.js:73` |
| 12 | `Authorization` 形态 | `Cloud-IDE-JWT <token>`（真机） | `Cloud-IDE-JWT <token>` ✅ | `headers.rs:620` |
| 13 | trace 头 `x-tt-trace-id` | `00-<32hex>-<32hex>-01` | 同形态 ✅ | `headers.rs:682` |
| 14 | `x-flow-traceparent` | `04-<32hex>-<32hex>-01` | 同形态 ✅ | 同上 |
| 15 | `x-custom-trace-id` | 独立 trace id（无 `00-` 前缀） | `traceId.slice(0,16)` → `"00-xxxxxxxxxxxxx"` | `headers.js:79` |
| 16 | `x-ide-version-type` | `quality`（文档模板字段） | `'stable'` | `headers.rs:627` 附近；`headers.js:89` |
| 17 | `x-app-id` | `6eefa01c-1036-4c7e-9ca5-d891f63bfcd8` ✅ | 一致 | |
| 18 | `user-agent` | `TraeClient/TTNet` ✅ | 一致 | |
| 19 | `package-type` | `stable_cn` ✅ | 一致 | |
| 20 | `request-traffic-type` | `prod` ✅ | 一致 | |

## 2. 风险判断（按影响排序）

### R1 `x-ide-version-code` 系硬编码 `20260811`（与真机 `20260212` 不符）

- 真机 `x-ide-version-code` 来自 `getDomainConfig().xVersionCode`，`extension.js` 内嵌 domain JSON 的 8 个 region 的 `versionCode` 全是 **`20260212`**（用 node 切片 `55696(e){` 解析得出）。
- 网关三处硬编码 `20260811`：`src/lib/headers.js:77-78`、`src/lib/auth.js:340-341`、`src/upstream/client.js:189`。
- 与客户端真值不一致 → 上游做「版本码/客户端外观一致性」校验时是**明确非真机信号**。
- 注意：这与「manifest.buildVersion 2.3.122315」也不是同一值——`client-meta` 读到的 `buildVersion` 是 `tronBuildVersion`，不是真机 `x-ide-version-code` 的来源。`version-defaults.js` 的 `getIdeVersionCode()` 读 manifest 的路径同样不等于真机。

### R2 `x-cloudide-token` 全量发送（真机 `llm_utils_chat` 不发）

- 客户端 `x-cloudide-token` 仅用于 `ai-modules-chat` 的 `gtm/tob/api/v1/enterprise_skill/*` 接口（`ai-modules-chat/dist/index.mjs` 3 处 fetch 均只在 enterprise_skill 路径）。
- `harness.dll` 的 `llm_utils_chat` 请求头集合里 `authorization` + `x-ide-token` 都在，但**没有 `X-Cloudide-Token`**（grep 计数 `X-Cloudide-Token` = 0）。
- 网关 `headers.js:73` 对每个上游请求都发 `X-Cloudide-Token: <token>`，与真机 `llm_utils_chat` 形态不符，等于多给上游一枚「非真机」信号。

### R3 缺 13 个官方头（含 `x-user-region`、`x-web-id`、`x-harness`、`x-plugin-channel`、`x-trace-id`、`x-user-real-ip`、`x-tt-env`/`x-use-ppe`/`x-env-lane`、`x-harness-window-type`、`X-Trae-Authorized-Services`、`X-Tunnel-ID`、`X-Request-Pin`）

- 官方 harness `headers.rs` 的请求头集合里这些是「客户端身份 + 环境 + 签名」必需项；网关全缺。
- 其中 `X-Request-Pin`/`X-Requested-At` 是 masticate 请求签名（`harness.dll` @332005828，`masticate is enabled but key mics_sj3gy is missing`）。这是最硬的「真机 vs 代理」区分点。
- 但注意：`X-Tunnel-ID`、`X-Trae-Mobile-Commit-Id`、`voice-conversation-id` 等是条件头（只在特定会话/隧道有值），不一定必带。要补的是「公共必带」组：`x-user-region`、`x-harness`、`x-plugin-channel`、`x-ide-version-type`。

### R4 `x-custom-trace-id` 取 `traceId.slice(0,16)` 形态错误

- 网关：`x-custom-trace-id = "00-<13hex>"`（因为 `traceId` 以 `00-` 开头，`slice(0,16)` 截出来是 `00-xxxxxxxxxxxxx`）。
- 真机：`x-custom-trace-id` 是独立 trace id（`headers.rs:682` 附近，与 `04–`、`00-` trace-id 分开生成）。

### R5 `x-ide-version-type` 值是 `'stable'`（真机模板字段是 `quality`）

- `headers.rs:627` 模板 `app_version x-app-version x-ide-version quality x-ide-version-type`，即 `x-ide-version-type` 取 `quality` 变量；真机值域要再取一次（见下）。当前网关写 `stable`，`manifest.channel=stable` 是 **channel** 不是 **version-type**。

## 3. 已验证一致的项（勿动）

- `Authorization: Cloud-IDE-JWT <token>`、`x-app-id`、`user-agent: TraeClient/TTNet`、`package-type: stable_cn`、`request-traffic-type: prod`、`x-app-version`/`x-ide-version` = `3.4.42`（读 manifest）、`x-tt-trace-id` 与 `x-flow-traceparent` 形态。
- `trae-cn-client-probe.js` 的 `diffs` 当前输出：只有 3 条（`x-app-version-code`/`x-ide-version-code`/`ide_version_code` = `20260811` vs 其 `official` 值 `2.3.122315`）；说明探针认为真值应为 `manifest.buildVersion`。**但本例复核指出**：这与「真机 `20260212`」不同，探针的 `expectedHeaders` 假设本身需修正。

## 4. 可执行改法（按优先级）

### P0-1 版本码统一读真机 source

在 `src/lib/version-defaults.js` 增加读 `extension.js` domain config 的取值（代价低，纯本地文件扫描）：

```js
const DOMAIN_JSON_DEFAULT_VERSION_CODE = '20260212'; // 真机 versionCode（domain config）
```

并把 `headers.js:77-78`、`client.js:189`、`auth.js:340-341` 三处 `'20260811'` 换成 `getIdeVersionCode()`，让 `getIdeVersionCode()` 顺序变为：env `TRAE_IDE_VERSION_CODE` > `client-meta` buildVersion > domain 默认 `20260212`。

### P0-2 去掉 `X-Cloudide-Token`

`headers.js:73` 删除 `'X-Cloudide-Token': authInfo.token,` 一行（`Authorization` + `x-ide-token` 保留）。

### P1-1 补公共必带头

`headers.js` `buildCommonHeaders` 增加：
- `x-user-region`（取 `authInfo.userRegion?.region` 或按 `_edition` 映射 `cn`/`sg`/`us`）
- `x-harness`（固定或取 `process.env.TRAE_HARNESS_VERSION`）
- `x-plugin-channel`（`process.env.TRAE_PLUGIN_CHANNEL || ''`）
- `x-ide-version-type` 改 `'quality'`（或 env 覆盖）

### P1-2 修 `x-custom-trace-id`

`headers.js:79` 改为独立随机 32hex（或 `uuidv4().replace(/-/g,'')`），不再 `traceId.slice(0,16)`。

### P2-1 条件头按需

`x-trae-agent-env`/`x-tt-env`/`x-use-ppe`/`x-env-lane`/`traceparent`/`x-harness-window-type` 仅在 env 设了才发（不设不发）。

## 5. 验证步骤

```powershell
cd C:\opt\workstations\project\web\RelayGate
node scripts/probes/trae-cn-client-probe.js   # 看 drifts 是否归零
node src/test/unit.test.js                     # 338 通过
```

预期：改完后 probe `status: MATCH`；真实请求 `4011` 不回升（地面前提：已观察修复后 09:09Z 起 0 条 4011 外泄）。

## 6. 未能确认的项

- 真实上游是否实际校验 `x-cloudide-token` 缺失或 `20260811` 不一致 → 需要一次真实发送实验（按探针脚本 `scripts/probes/version-code-experiment.js` 改测 `20260212` 与删 `X-Cloudide-Token` 两组）。未做。
