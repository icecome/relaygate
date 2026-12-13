# WorkBuddy 客户端 5.13.1 跟进：指纹、新头、凭据目录换代（2026-12-13）

- 触发：客户端自动升级到 **5.13.1**（CLI 2.185.0，安装于 2026-12-13 19:00），
  要求检查本项目依赖相关是否需要跟随更新。
- 结论先行：**需要跟随**。三处要改，其中一处是静默故障源——
  1. 身份指纹漂移（`5.12.3 / 2.181.0` → `5.13.1 / 2.185.0`）；
  2. chat 面新增 `X-Agent-Core: agent-cli`；
  3. **客户端 auth 文件搬到了 `~/.workbuddy/auth/`**，旧路径变成只读快照。
     这一条不改不会报错，只会让轮换与凭据同步静默空转。

覆盖范围：`src/platform/variant.js`、`src/workbuddy/auth.js`、
`src/jobs/{rotate-accounts,rotate-auth-dir,rotate-seed,auth-sync}.js`、
`src/routes/{workbuddy,admin-channels}.js`、4 个运维脚本、`scripts/check-wb-fingerprint.js`。
目标读者：维护 WorkBuddy 渠道的开发者。

---

## 1. 取证方法（可复现）

```pwsh
# 1) 指纹对比：声明 vs 本机安装（app.asar 为权威，注册表仅降级）
node scripts/check-wb-fingerprint.js

# 2) 头名集合 diff（退出码 1 表示有新增或形状变化）
node scripts/probes/wb-header-diff.js `
  D:\Software\Tencent\WorkBuddy\versions\5.12.3\resources\app.asar `
  D:\Software\Tencent\WorkBuddy\versions\5.13.1\resources\app.asar

# 3) 读 asar 内任意文件（版本、头集片段）
WB_ASAR=D:\Software\Tencent\WorkBuddy\versions\5.13.1\resources\app.asar `
  node scripts/probes/wb-asar.js cat main/auth-storage-location.js
```

`check-wb-fingerprint.js` 在本轮的输出（修复前）：

```
✗ appVersion 声明=5.12.3  真实=5.13.1
✗ cliVersion 声明=2.181.0  真实=2.185.0
```

## 2. 头集变化（67 → 71 个名字，无移除）

`wb-header-diff.js` 结果：新增 `X-Agent-Core`、`X-Device-Token`、`X-Feature-Module`、
`X-Forwarded-For`；`buildConversationHeaders` / `applyGatewayHeaders` / 追踪头的
形状位全部未变。逐个判定：

| 头 | 是否跟随 | 依据 |
|---|---|---|
| `X-Agent-Core: agent-cli` | **跟随** | `buildConversationHeaders` 与 `applyGatewayHeaders` 两条路径都无条件写入（cli 2.185.0 逐字取证） |
| `X-Feature-Module` | 不发 | `resolveFeatureModule({ideType,ideName})` 仅在两者均为 `cli` 时返回 `cli_local`；桌面端 `ideType=WorkBuddy`，官方本就不发 |
| `X-Device-Token` | 不发 | Turing 设备 token 由客户端进程持有；billing 面实测无该头同样 200。伪造假 token 比不带更像异常 |
| `X-Forwarded-For` | 不发 | 出站代理链路用，不属于 chat 身份头 |

判据与 5.9.3 那次一致：**只复制官方客户端在同一路径上真实会发的头**。
多写一个上游不发的头，与少写一个一样是形状偏差。

## 3. 凭据目录换代（本轮真正的坑）

### 3.1 事实

`main/auth-storage-location.js`（5.13.x 新增模块，5.12.3 的 asar 里不存在）：

```js
resolveDaemonAuthStorageDirectory()  // WORKBUDDY_CONFIG_DIR || ~/.workbuddy  → + /auth
resolveDaemonAuthFilePath()          // + /workbuddy-desktop.info
migrateLegacyWorkbuddyAuthStorage()  // 启动时把旧文件复制到新位置，写 .migrated 标记
```

`main/server.js` 的 bootstrap 段：

```js
process.env.CODEBUDDY_AUTH_FILE_PATH = Ae.r(process.env, ve);
let be = Ae.n(ve).then(() => { bootstrapProbe('afterLegacyAuthMigration') });
```

即：**先定新路径，再做迁移**。迁移后客户端只读写新位置。
旧目录 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\` 保留为快照。
`~/.workbuddy` 这个根目录来自 `main/workbuddy-product-config.js#resolveWorkbuddyDataFolderName`
（`dataFolderName: ".workbuddy"`），可由 `WORKBUDDY_CONFIG_DIR` 覆盖。

本机实测：5.13.1 已安装（`versions/5.13.1/`），但**进程仍是 5.12.3**
（`Get-Process WorkBuddy*` 的 8 个进程路径全指向 `versions\5.12.3`），
所以旧目录仍是当前生效位置，`~/.workbuddy/auth` 尚未生成。
这正好是「升级已落盘、迁移尚未发生」的中间态，也是双布局探测必须两边都看的原因。

### 3.2 不改会怎样（两条静默故障）

| 链路 | 旧实现 | 后果 |
|---|---|---|
| 账号轮换 `rotate-accounts` | 往 `AUTH_FILE`（旧目录）原子写 | 迁移后客户端不读这个文件 → 切号后不热加载，活跃分不涨，面板显示「已切换」 |
| 凭据同步 `auth-sync` | 盯旧目录文件的 `mtime+size` | 用户重新登录后客户端写新目录，旧文件不变 → 池里 token 永远停在升级那一刻 |

两条都不抛错、不打日志，与 5.12.3 那次「安装布局变了导致指纹检查空转」同类。
静默失效比直接报错危险：没有任何信号提示你去查。

### 3.3 修法

目录来源收敛到 `platform/variant.js`，其余模块不再各写一份路径：

```js
clientAuthDirs(platformId)      // 全部候选，新版在前：[~/.workbuddy/auth, %LOCALAPPDATA%\...]
clientAuthDir(platformId)       // 首个候选（= 新版），保持历史调用方语义
clientAuthDirInUse(platformId)  // 第一个真含 auth 文件的候选；都没有则首个
```

- `rotate-auth-dir#resolveAuthDir` 用 `clientAuthDirInUse`（要写种子，必须选真实生效的那个）；
- `auth-sync#authDir`、`workbuddy/auth.js#locateAuthFile` 同上；
- `discoverAccounts` / `pickSkeleton` **两代目录都扫**：迁移只复制主文件，
  旧的 `.bak-*` / `.seed.*` 留在原地；只扫一个目录会让升级后「一个备份都发现不了」，
  进而重播种、把库里已有账号当新增；
- `clientAuthDir()` 语义变更（旧 = 旧目录，新 = 新版目录）已在单测里钉住，
  需要「哪个真有文件」的调用方改用 `clientAuthDirInUse()`。

`WB_AUTH_DIR` 环境变量仍然优先于以上全部逻辑（显式覆盖不被布局探测干扰）。

## 4. `check-wb-fingerprint.js --update` 的改进

旧版只改 `appVersion` / `cliVersion`，UA 模板是硬编码字符串，必须人工再核一遍
（5.12.3 那次就是靠人肉核对才没漏）。现在：

1. UA 由前两个字段派生重写：`WorkBuddy/<app> WorkBuddy/<app> CLI/<cli>`；
2. **比对表里增加 UA 一行**——声明与发送不一致本身就是漂移，
   而渠道校验真正读到的是 UA；
3. 退出码语义不变：0 = 一致或已更新，1 = 有漂移且未更新（可直接接 CI / 定时任务）。

## 5. 验证

| 项 | 命令 | 结果 |
|---|---|---|
| 指纹一致 | `node scripts/check-wb-fingerprint.js` | 三项全绿，退出码 0 |
| 头集断言 | `node scripts/probes/verify-wb-channel.js` | 39 项通过（+3：X-Agent-Core 必带、X-Feature-Module 不发、X-Device-Token 不发） |
| 单测 | `node src/test/unit.test.js` | 336 通过（+3：双布局选择、`WORKBUDDY_CONFIG_DIR` 覆盖、5.13 新头集） |
| 全量 | `npm test` | 全绿（`raccoon.test.js` 的 `login/session` 用例需真实上游可达，离线时偶发 502，与本轮改动无关） |

## 6. 生效方式与遗留

- 网关需**重启**才加载新的 UA / `X-IDE-Version` / `X-Agent-Core` 声明；
  重启前运行实例仍声明 5.12.3。
- 本机客户端进程仍是 5.12.3。**下次客户端重启后**会执行迁移、
  生成 `~/.workbuddy/auth/workbuddy-desktop.info` 与 `.migrated` 标记，
  届时 `clientAuthDirInUse` 自动切到新目录，无需再改代码。
- 若客户端把整文件也改成 `WBEF1` 封装（当前 auth 文件仍是明文 JSON +
  字段级 `$wbEncrypted`），`auth-sync` 的解密路径需要复查；
  `main/credential-protection.js` 里 `WB-AAD` / `WBEV1` / `sym-v1` 常量本轮未变。
