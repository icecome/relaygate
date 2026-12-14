'use strict';
/**
 * platform/variant.js — 平台差异的单一事实源。
 *
 * 此前平台差异散落在至少 9 个文件（域名分别定义于 lib/auth.js、credentials/oauth.js、
 * upstream/checkin.js、upstream/balance.js、workbuddy/auth.js、workbuddy/cat-trip.js），
 * 能力有无靠调用方自行比较 `edition === 'workbuddy'`（全库 40 余处），后果是新增平台
 * 容易漏改（漏一处即运行时 4001 或 404），同一事实的多个副本会分叉（如 checkin.js 与
 * balance.js 各有一份 DEFAULT_UG_HOST，改一处不改另一处即静默不一致）。
 *
 * 本模块把「一个平台是什么」收敛为一张表：域名、数据根、凭据文件名、应用身份、
 * 能力声明、错误码语义。边界（刻意不做的事）：不定义 chat/balance/checkin 的统一方法签名，
 * 也不把两个平台的实现搬进同一目录——那是 Provider 接口的范畴，需要真正接入第三平台时再做，
 * 过早抽象会把当前两家的特例（Trae 的设备指纹、WorkBuddy 的 region 映射）硬塞进假接口。
 */
const path = require('path');
const os = require('os');

/** 账号表 edition 字段的取值（也是本模块的键）。 */
const TRAE = 'trae';
const WORKBUDDY = 'workbuddy';
const ZCODE = 'zcode';
const QODER = 'qoder';
const RACCOON = 'raccoon';

/** Qoder 区域（realm）：国内版与国际版的账号体系、域名、协议三者都不同。 */
const QODER_REALM_CN = 'cn';
const QODER_REALM_INTL = 'intl';

/**
 * 平台定义表。
 *
 * 字段约定：
 * - id/label          标识与展示名
 * - edition           账号表 edition 字段的规范值（Trae 侧历史值含 cn/sg，见 normalizeEdition）
 * - capability        能力声明：调用方据此决定是否发起某类请求，不再猜 edition
 * - hosts             全部上游域名。region 相关项用 { cn, global } 形态
 * - identity          上游识别客户端所需的固定值
 * - errors            业务码语义（「已签到」「限流」这类跨模块共用的判定）
 */
const VARIANTS = {
  [TRAE]: {
    id: TRAE,
    label: 'Trae',
    edition: TRAE,
    // 渠道展示元数据（面板「渠道接入」用）。刻意放在变体表内而不是前端常量：
    // 「新增平台」只需改这一处，前端不会漏掉入口——ZCode 曾在后端全部就绪
    // （/v1/zcode/local/preview + /local/import）的情况下前端一个按钮都没有。
    // 只写可核实的客户端来源，不写厂商归属（Qoder 的厂商在本仓库无任何证据）。
    note: 'Trae IDE 账号池；OAuth 登录换票或粘贴本机凭据 JSON',
    // 接入方式（静态声明）：oauth = 授权页换票；paste = 粘贴凭据 JSON；
    // local = 读本机桌面客户端登录态。运行时是否真可用由
    // /v1/admin/channels 逐项探测（文件在不在、登录没登录），前端按结果渲染。
    onboarding: ['oauth', 'paste'],
    capability: {
      chat: true,
      checkin: true,
      balance: true,
      growth: false,
      // 会话级用量明细（query_user_usage_group_by_session）。注意粒度：
      // 是「逐会话聚合」而非 WorkBuddy 那种逐请求，一行等于一次完整会话的
      // 积分与 token 汇总。2026-10 实测 CN 域可用（v1 路径）。
      billing: true,
      // oauthLogin = 授权换票续期（Trae 的 refreshToken 由 OAuth 换票端点发放）；
      // oauthOnboarding = 渠道卡片上的「OAuth 登录」接入入口。Trae 两者皆有。
      oauthLogin: true,
      oauthOnboarding: true,
      deviceFingerprint: true,
      // 有 refreshToken 且可静默续期（scheduler 的保活扫描按本能力位筛账号）。
      // 此前该扫描复用 oauthLogin，对 Trae 恰好成立；引入 Raccoon（非 OAuth
      // 但必须续期）后两者不能再混为一谈。
      tokenRefresh: true,
      // 保活模式：面板「参与/不参与定时保活」这句结论的唯一判据。
      // 此前前端只能从 tokenRefresh||oauthLogin 反推语义，而这两个位说的是
      // 「有没有静默续期能力」，不等于「凭据会不会过期」「网关有没有实现续期」
      // 「有没有被定时轮覆盖」——三件事混在一起，才出现尾注说「都会按需续期」、
      // 卡片说「不参与保活」这种自相矛盾。三态取值见 Qoder / ZCode 的注释。
      keepaliveMode: 'scheduled',
    },
    hosts: {
      // agent 面（chat / 模型详情）：按 edition 或 userRegion 选
      agentCn: 'https://trae-api-cn.mchost.guru',
      agentSg: 'https://coresg-normal.trae.ai',
      agentUs: 'https://coreva-normal.trae.ai',
      // UG 面（签到 / 权益）：与 agent 域分离，日志实测为 api.trae.cn
      ug: 'https://api.trae.cn',
      // OAuth 授权与换票
      oauthAuth: 'https://www.trae.cn/authorization',
      // 授权页本身的来源（本地回调监听器的 ACAO 固定值）
      oauthAuthOrigin: 'https://www.trae.cn',
      oauthExchange: 'https://api.trae.cn',
      // 授权页回调来源白名单（OAuth 提交凭据时的 Origin 校验）
      callbackOriginPattern: '^https:\\/\\/([a-z0-9-]+\\.)*trae\\.(cn|com|ai|com\\.cn)$',
      // 换票 host 白名单（SSRF 防御：env 覆盖也不得指向白名单外）
      exchangeHostAllowlist: ['api.trae.com.cn', 'api.trae.cn', 'trae-api-cn.mchost.guru'],
    },
    identity: {
      appId: '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
      packageType: 'stable_cn',
      oauthClientId: 'en1oxy7wnw8j9n',
      oauthClientSecret: '-',
    },
    // 上游端点路径
    paths: {
      chat: '/api/agent/v3/llm_utils_chat',
      modelDetail: '/api/ide/v1/get_detail_param',
      checkinStatus: '/trae/api/v2/ug/checkin_credits/status',
      checkinClaim: '/trae/api/v2/ug/checkin_credits/claim',
      entitlementUsage: '/trae/api/v2/pay/ide_user_ent_usage',
      // 会话级用量明细（v1，非 v2；v2 实测返回 404）。参数 usage_type:[7] 为
      // Cloud-IDE 会话积分口径，page_size 上限 20。
      sessionUsage: '/trae/api/v1/pay/query_user_usage_group_by_session',
    },
    errors: {
      alreadyCheckedIn: [9095],
      alreadyText: ['已经签到', '已签到', '明日再来'],
      busy: 9074,
      rateLimitCodes: [4011, 429, 3004],
      modelUnavailable: 4001,
      modelRateLimit: 6004,
      planLimit: 1005,
      // 上下文窗口超限（输入超模型真实上限）。Trae 实测无独立码，统一按
      // 网关本地拦截与文案正则兜底；WorkBuddy 显式为 11115（msg: prompt is too long）。
      contextTooLong: null,
    },
  },

  [WORKBUDDY]: {
    id: WORKBUDDY,
    label: 'WorkBuddy',
    edition: WORKBUDDY,
    note: 'CodeBuddy / WorkBuddy 桌面端登录态；含成长中心任务',
    // 'local' 自 2026-09-24 版客户端起已不可用：凭据写入时即被
    // {$wbEncrypted:1, envelope} 包裹（AES-256-GCM，密钥由客户端原生模块在进程内持有，
    // 离线拿不到），readAuthFile() 对这类文件一律返回 null。入口保留只为让探测
    // 路由（admin-channels.localProbe）能给出明确原因，而非笼统的「未找到登录态」。
    // 真正可用的接入路径是 'paste'（需先按 docs/02-technical/workbuddy-at-rest-crypto.md
    // 第二节解密 envelope 得到明文 JWT）与 'oauth'（无感登录：不退出当前客户端，
    // 在系统浏览器完成授权后新账号自动入库；实现见 workbuddy/oauth.js，
    // 端点为 {billing}/v2/plugin/auth/state + auth/token + login/account，
    // 对标 WorkDaddy 的「免退出 OAuth 授权」）。
    onboarding: ['oauth', 'local', 'paste'],
    capability: {
      chat: true,
      checkin: true,
      balance: true,
      growth: true,
      billing: true,
      // oauthLogin 的语义是「OAuth 授权换票续期」（scheduler 兼作续期判据）。
      // WorkBuddy 不是 OAuth 换票体系；它的「无感登录新账号」（state + 轮询，
      // 见 workbuddy/oauth.js）由 oauthOnboarding 单独声明 —— 两者不是一件事，
      // 此前混在一个位上，渠道卡片把「有无登录入口」误读成了这个位。
      oauthLogin: false,
      // 有「无感登录新账号」入口（渠道卡片接入方式之一）。
      oauthOnboarding: true,
      deviceFingerprint: false,
      // 有 refreshToken 且可静默续期（POST https://www.codebuddy.cn/v2/plugin/auth/token/refresh，
      // X-Refresh-Token 头；实现见 workbuddy/auth.js#refresh）。
      //
      // 2026-10-18 事故后开启。此前刻意关闭，理由是「会让 WB 账号产生全新的上游续期请求」；
      // 但关掉的代价已经实测到了：保活扫描（scheduler.keepaliveCandidates）按
      // tokenRefresh||oauthLogin 筛账号，WB 两位皆 false ⇒ 它从来没被任何一条续期链路
      // 覆盖过。上游单方面作废会话时（accessToken 的 JWT exp 还有 3 周，上游已拒绝服务），
      // 全系统没有任何机制会发现或修复——面板只看到「签到部分失败」。
      // 端点与响应结构在 workbuddy/auth.js#refresh 里，四账号 401 后实测 8/8 刷新成功。
      tokenRefresh: true,
      keepaliveMode: 'scheduled',
    },
    hosts: {
      chat: { cn: 'https://copilot.tencent.com', global: 'https://www.workbuddy.ai' },
      billing: { cn: 'https://www.codebuddy.cn', global: 'https://www.workbuddy.ai' },
      // 成长中心固定走 workbuddy.cn（无 region 区分，实测确认）
      growth: 'https://www.workbuddy.cn',
      tokenRefresh: 'https://www.codebuddy.cn/v2/plugin/auth/token/refresh',
      // 域名字段（X-Domain / 账内 domain）与 base 不同：cn 用 copilot.tencent.com
      domain: { cn: 'copilot.tencent.com', global: 'www.workbuddy.ai' },
      regionPattern: 'workbuddy\\.ai',
    },
    // 客户端身份（2026-11-10 起按桌面端 5.9.3 实测形态；5.8.3 取证见
    // docs/05-incidents/workbuddy-channel-detection-2026-10-21.md，5.9.3 差异见
    // docs/05-incidents/workbuddy-channel-detection-2026-11-10.md §4）。
    //
    // 旧值 `CLI/2.63.2 CodeBuddy/2.63.2` + `X-Client-Platform: web` 是
    // 「CodeBuddy 插件（web 端）」的身份，而上游 chat 的渠道校验认的是
    // **WorkBuddy 桌面端**：UA 必须以 `WorkBuddy/<桌面版本>` 开头，并带
    // X-IDE-* / X-Private-Data / x-codebuddy-request。取值来源是
    // resources/app.asar 里 main/server.js 的 buildVlmGatewayHeaders 与
    // applyGatewayHeaders（见 docs/05-incidents/workbuddy-channel-detection-2026-10-21.md）。
    identity: {
      userAgent: 'WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0',
      productCode: 'workbuddy',
      product: 'SaaS',
      // 桌面端版本：X-IDE-Version 与 UA 的第一段都取它
      appVersion: '5.13.1',
      // 随包 CLI 版本：UA 末段，取自 cli/package.json 的 publishConfig.customPackage.version
      cliVersion: '2.185.0',
      // 5.13.0 起 buildConversationHeaders 无条件写 X-Agent-Core: agent-cli（cli 2.185.0 取证）。
      // 同批新增的 X-Feature-Module 只在 ideType/ideName 均为 cli 时才写（值为 cli_local），
      // 桌面端 ideType=WorkBuddy，故不声明——多写一个上游不发的头同样是形状偏差。
      agentCore: 'agent-cli',
      // 客户端固定带 X-Private-Data: true（关闭「隐私数据通道」）
      privateData: 'true',
      // X-IDE-Type / X-IDE-Name 恒为 WorkBuddy（桌面端写死）
      ideType: 'WorkBuddy',
      ideName: 'WorkBuddy',
      // chat 走「官方桌面端」身份；billing/checkin 仍走 web 端（见 authHeaders）
      clientPlatform: 'web',
    },
    paths: {
      chat: '/v2/chat/completions',
      checkinStatus: '/v2/billing/meter/checkin-activity-status',
      checkinClaim: '/v2/billing/meter/daily-checkin',
      resourceSummary: '/billing/meter/get-user-resource-summary',
      requestUsage: '/billing/meter/get-user-request-usage',
      growthBase: '/activity/growth',
    },
    errors: {
      alreadyCheckedIn: [10001],
      alreadyText: ['已签到'],
      rateLimitCodes: [6004],
      modelRateLimit: 6004,
      // 模型在当前账号下不可用：
      //   11102 model [x] service info not found（目录里有、服务端没有该模型）
      //   11103 Backend [x] is not supported（模型后端类型不支持）
      // 两者都是**模型**问题而非账号问题，应换候选而不是冷却账号。
      modelUnavailable: 11102,
      modelBackendUnsupported: 11103,
      // 上下文窗口超限。WorkBuddy chat 上游在输入超模型上限时返回 HTTP 400，
      // body {"code":11115,"msg":"prompt is too long: N tokens > MAX maximum"}。
      contextTooLong: 11115,
      // 渠道校验拒绝（2026-10-21 起上游新增）。HTTP 400，
      // body {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}，
      // 客户端文案：「这次调用没通过渠道校验，可能不是官方客户端发出的」。
      // 语义是「请求形状不像官方客户端」，与模型/账号权益无关：
      // 换模型无效，换平台（trae）有效；恢复动作是修正请求身份头（见 auth.js#chatHeaders）。
      channelBlocked: 11128,
      // 账号受限（2026-10-22 社区情报新增）。HTTP 403，
      // body {"code":11140,"msg":"request illegal"}，用户可见文案「服务出现异常请重试」。
      // 语义是「这个账号被处置了」（受限/风控），与请求形状无关：换号有效、
      // 换请求无效、续期无效。社区案例显示它是封号/积分清零的前置信号。
      accountRestricted: 11140,
    },
    // 桌面客户端凭据文件（导入 / 轮换用）。两代布局并存：
    //   旧（≤ 5.12.x）：%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info
    //   新（≥ 5.13.x）：~/.workbuddy/auth/workbuddy-desktop.info
    // 5.13.x 首次启动时 main/auth-storage-location.js#migrateLegacyWorkbuddyAuthStorage
    // 把旧文件复制到新位置并写 .migrated 标记，此后客户端只读写新位置。只认旧目录
    // 会让轮换/同步往一个客户端不再读的文件里写——和 5.12.3 那次「布局变了导致指纹检查
    // 静默失效」同一类故障，必须两边都探测。新目录可由 WORKBUDDY_CONFIG_DIR 覆盖
    // （客户端 runtime-context2.js 的同一环境变量语义）。
    clientAuth: {
      dirName: ['CodeBuddyExtension', 'Data', 'Public', 'auth'],
      daemonDirName: ['.workbuddy', 'auth'],
      configDirEnv: 'WORKBUDDY_CONFIG_DIR',
      fileName: 'workbuddy-desktop.info',
    },
  },

  // ZCode（智谱 / Z.ai 的官方桌面客户端）。当前只接入账号运营面：
  // 本机凭据导入、限时套餐领取、额度查询、激活上报。转发面（messages）
  // 刻意留空——上游按设备指纹与追踪头识别客户端，头形态写错会触发 3012
  // 「unusual activity」，未充分验证前不宜并入转发池。
  [ZCODE]: {
    id: ZCODE,
    label: 'ZCode',
    edition: ZCODE,
    note: 'ZCode 桌面端登录态；限时套餐自动探测与领取（不参与对话转发）',
    // ZCode 只有本机导入一条路：客户端 JWT 无 refresh_token、也不发放可移植凭据，
    // 「粘贴凭据」在它这里没有可粘贴的东西，不要为了界面整齐而假装支持。
    onboarding: ['local'],
    capability: {
      chat: false,
      checkin: false,
      balance: true,
      growth: false,
      billing: true,
      oauthLogin: false,
      deviceFingerprint: true,
      // 运营面能力位：限时套餐探测与领取（本平台独有）
      rewardClaim: true,
      // 本机客户端凭据导入（~/.zcode/v2/credentials.json）
      localImport: true,
      // **无需保活**：ZCode 的客户端 JWT 没有 exp 字段、也不发放 refresh_token
      // （tokenRefresh/oauthLogin 两位皆 false 的原因，见 scheduler.js
      // keepaliveCandidates 的注释）。它不是「该保活而没保活」，是**没有可续期的东西**，
      // 上游作废凭据时只能重新导入。前端必须把这一态与 Qoder 的「未实现续期」分开写，
      // 否则同一句「不参与定时保活」会把两种完全不同的处置方式混成一个结论。
      keepaliveMode: 'not-needed',
    },
    hosts: {
      zcode: 'https://zcode.z.ai',
      zaiApi: 'https://api.z.ai',
      bigmodel: 'https://open.bigmodel.cn',
      chat: 'https://chat.z.ai',
      // 官方客户端 OAuth 授权页与换票端点
      oauthAuthorize: 'https://chat.z.ai/api/oauth/authorize',
      oauthToken: 'https://zcode.z.ai/api/v1/oauth/token',
      // 客户端 CDN 资源
      cdn: 'https://cdn-zcode.z.ai',
    },
    identity: {
      appId: 'client_P8X5CMWmlaRO9gyO-KSqtg',
      // X-Title = "Z Code@{sourceTitle}"，桌面端 sourceTitle=electron
      title: 'Z Code@electron',
      agent: 'glm',
      releaseChannel: 'stable',
      referer: 'https://zcode.z.ai/',
    },
    paths: {
      // 运营面
      billingPreview: '/api/v1/zcode-plan/billing/preview',
      billingClaim: '/api/v1/zcode-plan/billing/claim',
      billingBalance: '/api/v1/zcode-plan/billing/balance',
      clientConfigs: '/api/v1/client/configs',
      eventReport: '/api/v1/event/report',
      marketingTouch: '/api/v1/marketing/touch',
      incentiveBase: '/api/v1/incentive',
      oauthToken: '/api/v1/oauth/token',
      // 转发面（当前未启用；头形态见 zcode/identity.js 的风险说明）
      messages: '/api/v1/zcode-plan/anthropic/v1/messages',
      messagesFallback: '/api/anthropic/v1/messages',
    },
    errors: {
      // billing/claim 业务码（与 zcode2api claim.py 的实证映射统一）
      planNotFound: 1001,
      campaignEnded: 1002,
      alreadyClaimed: 1003,
      ineligible: 1004,
      quotaExhausted: 1005,
      paramError: 3001,
      // 验证码校验失败：换码重试一次
      captchaFailed: 3007,
      // 真风控：unusual activity，命中即应隔离账号保护资产
      riskControl: 3012,
      // 复用既有的通用分类器语义
      alreadyCheckedIn: [],
      alreadyText: ['已经领取', '已领取过'],
      rateLimitCodes: [429],
      // 额度类文案（classifyError 的 quota 分支按正则兜底）
      quotaText: ['名额已用完', '额度不足'],
    },
    // 每日限时套餐投放的时段（本地时区，运营面定时任务用）
    rewardClaimHours: [0, 21],
    rewardClaimMinute: 30,
    // 激活事件元素（preview 前的活跃上报，官方客户端首启/日活同源）
    activationElements: ['app_launch', 'app_daily_active'],
  },

  // Qoder（字节/阿里系 Agent 工作台）。双区域（cn / intl）账号体系独立，
  // 凭据加密链路同构（Chromium os_crypt v10 + DPAPI）但域名与对话协议不同：
  //   - 国际版：新版 OpenAI 兼容面 api2-v2.qoder.sh/model/v1/chat/completions（纯 Bearer）
  //   - 国内版：统一走 gateway.qoder.com.cn，/model/v1/* 实测 503，
  //             对话只能走老版 COSY 签名协议 /algo/api/v2/...
  // 运营面（每日 100 积分 / 额度查询）双区域同构，仅域名不同。
  // 转发面（capability.chat）：**仅国际版**。api2-v2.qoder.sh/model/v1/*
  // 纯 Bearer、OpenAI 兼容 SSE，已实测打通（单账号）。
  // 国内版 /model/v1/* 实测 503 必须走 COSY 老协议（未实现）——
  // realm 维度的收口见 qoderChatRealms() 与 pool.js 的 editionOk，
  // 切勿据 capability.chat=true 就认为两个 realm 都能转发。
  [QODER]: {
    id: QODER,
    label: 'Qoder',
    edition: QODER,
    note: 'Qoder 桌面端登录态，双区域（国内版 / 国际版）；对话转发仅国际版',
    // 两条接入路：本机客户端扫描（同机 Windows）+ 手动粘贴 token（跨机 / Linux 部署）。
    // 上游只认纯 Bearer 的 dt- token，凭据本身可移植，故粘贴这条路是真的能用的
    // （不像 ZCode——它的 JWT 由家目录派生、上游不发放可移植凭据）。
    onboarding: ['local', 'paste'],
    // 区域相关域名/路径的取值表。realm 由本机客户端目录推导，见 qoder/local.js。
    realms: {
      [QODER_REALM_CN]: {
        openapi: 'https://openapi.qoder.com.cn',
        gateway: 'https://gateway.qoder.com.cn',
        docsBase: 'https://docs.qoder.cn',
        // 桌面客户端目录（凭据扫描用）：%APPDATA%\<appDir> 与 ~/<homeDir>
        appDir: 'com.qodercn.app.stable',
        homeDir: '.qoder-cn',
        // 对话协议形态：intl=新版 OpenAI 兼容；cn=COSY 老版
        chatProtocol: 'cosy',
      },
      [QODER_REALM_INTL]: {
        openapi: 'https://openapi.qoder.sh',
        gateway: 'https://api2-v2.qoder.sh',
        docsBase: 'https://docs.qoder.com',
        appDir: 'com.qoder.app.stable',
        homeDir: '.qoder',
        chatProtocol: 'openai',
      },
    },
    capability: {
      // 转发面（仅国际版，见 qoderChatRealms 白名单；国内版 503 未开放）
      chat: true,
      // 运营面签到（每日 100 Credits 活动领取）由自有时段任务驱动，
      // 不并入 checkin-all 的批量签到（后者是「今日签到」语义，Qoder 是活动领取）。
      checkin: false,
      balance: true,
      growth: false,
      billing: false,
      oauthLogin: false,
      deviceFingerprint: true,
      // 运营面能力位
      rewardClaim: true,
      // 本机客户端凭据导入（auth.v1.dat，双区域）
      localImport: true,
      // **不保活（网关未实现续期）**：与 ZCode 的「无需保活」是两件事。
      // Qoder 的 dt- token **会过期**（实测 accounts.expired_at = 导入时刻 +30 天），
      // 上游也确实有续期端点（paths.jobRefresh = /api/v1/jobToken/refresh，
      // drt- refreshToken 轮换制），但本网关**没有实现它**：
      //   - auth.ensureAuth 没有 qoder 分支，落到通用 Trae 换票链路会打到 api.trae.cn；
      //   - capability.tokenRefresh / oauthLogin 皆 false ⇒ keepaliveCandidates() 不含它，
      //     定时保活轮与 15 分钟临期扫描都覆盖不到；
      //   - 转发面（qoder/chat.js）直接读 acct.token，不做任何刷新。
      // 所以到期前必须重新导出 token（scripts/ops/export-qoder-token.js）再走
      // POST /v1/qoder/manual/import —— 这是**手动**动作，不是自动保活。
      // 面板据此写「不保活 · 凭据到期需手动更新」，不再用一句「按需续期」掩盖。
      // 补齐自动续期的前提：轮换制 refresh_token 必须带正确的 machine_id
      // （md5('machine:'+uid) 前 36 位，见 docs/02-technical/channels/
      // qoder-integration-analysis-v2.md 双区域附录），打错即作废既有凭据，
      // 因此未做多账号验证前不启用。
      keepaliveMode: 'not-implemented',
    },
    // 默认（未知 realm 时按国际版）：运营面端点双区域同构，域名是唯一差异
    hosts: {
      openapi: 'https://openapi.qoder.sh',
      gateway: 'https://api2-v2.qoder.sh',
    },
    identity: {
      // 桌面端身份头（/sash 活动平台必需；缺失时服务端不报错但返回空活动列表）
      userAgent: 'Qoder',
      clientType: '10',      // CLI=5，QoderWork=6，桌面端=10
      clientVersion: '0.4.3',
      machineOs: 'x86_64_win32',
      machineHostname: 'DESKTOP-QODER',
      // COSY 协议版本（官方客户端内置常量，不是桌面版版本号）
      cosyVersion: '1.1.64',
      defaultUserType: 'personal_profession_trial',
    },
    paths: {
      // 运营面（挂 openapi 基址，纯 Bearer，无签名）
      userinfo: '/api/v1/userinfo',
      quota: '/api/v2/quota/usage',
      plan: '/api/v2/user/plan',
      devicePoll: '/api/v1/deviceToken/poll',
      deviceRefresh: '/api/v1/deviceToken/refresh',
      jobExchange: '/api/v1/jobToken/exchange',
      jobRefresh: '/api/v1/jobToken/refresh',
      // 活动平台（官方新活动平台，双区域通用）
      campaigns: '/sash/api/v1/me/campaigns',
      campaignReward: '/sash/api/v1/me/campaigns/%s/reward',
      campaignClaim: '/sash/api/v1/me/campaigns/%s/claim',
      // 旧签到接口（部分区域仍可用；实测国内版走 campaigns）
      checkinStatus: '/sash/api/v1/me/daily-check-in/status',
      checkinClaim: '/sash/api/v1/me/daily-check-in/claim',
      proEligibility: '/sash/api/v1/me/pro-upgrade/eligibility',
      proClaim: '/sash/api/v1/me/pro-upgrade/claim',
      // 对话面
      chat: '/model/v1/chat/completions',
      cosyChat: '/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1',
      cosyModels: '/algo/api/v2/model/list?Encode=1',
    },
    errors: {
      // 活动平台业务码
      alreadyClaimed: 409,
      regionUnavailable: [404, 405, 410],
      rateLimitCodes: [429],
      // COSY 签名被拒（code 101）
      signatureInvalid: 101,
    },
    // 每日积分活动的投放时刻（UTC+8 10:00 刷新；服务端时段，本地任务在其后触发）
    rewardClaimHours: [10],
    rewardClaimMinute: 15,
    // 多账号确定性错峰窗口（分钟）；0=关闭
    spreadMinutes: 10,
    // 桌面端身份头必需的 cosy-machine* 六头：本服务部署在服务器、无原生桥，
    // 按 qoder2api-hub 实证必须整体省略（发派生假值会被服务端过滤掉活动）。
    // 国内版不发头是正确行为；国际版可能因此看不到活动，UI 需明示。
    omitMachineHeaders: true,
  },

  // Raccoon（商汤小浣熊 / Raccoon Work）。移植来源与协议细节见 docs/02-technical/channels/raccoon-integration.md。
  //
  // 接入范围：**扫码登录 + 积分 + 模型目录 + 对话转发**。
  // 本机没有官方桌面客户端可读凭据（不像 WorkBuddy/ZCode/Qoder），
  // 官方那条 `office-raccoon://auth/callback` 自定义协议回调服务端进程也收不到，
  // 故登录走「本地生成 code + 面板展示二维码 + 自行轮询」（参考项目实测：
  // 任意自造 code 都被接受并进入 pending）。
  //
  // ⚠️ **刻意没有 checkin**：每日 300 积分由服务端按日自动发放（`daily_grant`），
  // 不存在可调用的端点。把它做成签到按钮必然失败 —— 一次性的是「桌面端登录奖励」
  // （`desktop/v1/login/points/grant`），语义是 onboarding 任务，不是每日签到。
  [RACCOON]: {
    id: RACCOON,
    label: 'Raccoon',
    edition: RACCOON,
    note: 'Raccoon（商汤小浣熊）Work；扫码登录，OpenAI 兼容对话与积分',
    // 登录方式：面板承载二维码 + 轮询。这是本仓库第一种「由管理面板承载登录」
    // 的渠道（其余三家都是读本机客户端或 OAuth 换票）。
    // 2026-10-15 解包实证：桌面端凭据是明文 auth.json，追加第二条入口 'local'。
    onboarding: ['login', 'local'],
    capability: {
      // 对话面：POST /api/web/llm/v2/chat/completions，标准 OpenAI 兼容 + 标准 SSE
      chat: true,
      // 无签到端点（见上）：每日 300 由服务端自动发，没有「领取」这个动作。
      // ⚠️ 但**不等于无事可做** —— 上游规则「当天登录后有效期延长至 7 天」，
      // 故存在每日必须发生一次的等价动作（当日登录），见 dailyKeepalive。
      checkin: false,
      // points/v1/balance 是真实积分口径（单位 credit），不是 token，故可写 balance 列
      balance: true,
      growth: false,
      // points/v1/bills 可查账单明细
      billing: true,
      // 不是 OAuth 换票：扫码登录会话，凭据由本网关自己保存
      oauthLogin: false,
      deviceFingerprint: false,
      // access_token 寿命 30 天（2026-10-15 实测）且有 refresh 端点 ⇒ 参与定时续期。
      // 这是独立能力位：scheduler 此前用 oauthLogin 兼作「可续期」判据，
      // 而 Raccoon 既不是 OAuth 又必须续期，两者不能再混为一谈。
      tokenRefresh: true,
      // 一次性「桌面端登录奖励」（每号一次，幂等；不是每日）
      loginReward: true,
      // 本机桌面端把凭据**明文**写在 ~/.box-agent/config/auth.json，
      // 可直接导入（2026-10-15 解包实证）。与 ZCode/Qoder 需要解密不同。
      localImport: true,
      // 「当日登录」保活：每日代打一次幂等登录请求，把当日 300 分的有效期
      // 从「当天 24:00」延长到 7 天，避免未开客户端就整额作废。
      // 与 checkin 的区别：checkin=false 是「没有领取端点」（事实），
      // dailyKeepalive=true 是「有等价动作可代做」（能力）。两者并存不矛盾。
      dailyKeepalive: true,
      // 定时保活：tokenRefresh=true，runKeepalive 每轮逐个账号写
      // lastKeepaliveAt / lastKeepaliveResult。面板该池若「从无记录」，
      // 是**执行中断或调度未跑**，不是设计使然——必须报红而不是报灰。
      keepaliveMode: 'scheduled',
    },
    hosts: {
      openapi: 'https://xiaohuanxiong.com',
      // 二维码承载的公开登录页（扫码后在微信内完成授权）。
      // ⚠️ 2026-10-18 实证：此页在新体系里由**服务端签发的 scan_path** 决定
      // （当前值是 /login/mp），不再由客户端写死；qrPage 仅作展示兜底。
      qrPage: 'https://xiaohuanxiong.com/login/mp',
    },
    identity: {
      userAgent: 'Raccoon Work/1.0.35 (Windows)',
      // `X-Client-Platform` 对 desktop/v1/login/points/grant 必需
      clientPlatform: 'desktop-windows',
      clientVersion: 'v1.0.35',
      // 短信路径必需的阿里云滑块（扫码路径不需要；2026-10-18 实测 IAM 的
      // sms/send 也强制 captcha_token，scene/prefix 与旧一致）
      aliyunCaptchaSceneId: '1pkmy0x3',
      aliyunCaptchaPrefix: 'hk1r5l',
      // 注意：**传输层加密密钥不在这里定义**。它只有一处事实源——
      // raccoon/product.js 的 PHONE_CIPHER_SECRET（encryptSecret 的实现所在）。
      // 同一常量两处定义迟早分叉，而那类分叉的表现是上游回
      // `100003 params_encryted_error`（错误信息完全不指向根因）。
      // 扫码二维码的 origin（登录页 config.qrOrigin 实测值，带尾斜杠）。
      // 二维码 URL = qrOrigin + scan_path + ?code=&appname=&source=platform
      qrOrigin: 'https://xiaohuanxiong.com/',
      qrSource: 'platform',
      // 二维码里的 appname（官方网页用品牌名；不再是旧的「商汤小浣熊官网」）
      qrAppname: '商汤小浣熊',
    },
    paths: {
      // 认证面（旧 /api/web/auth/v1 仍在线，但扫码已迁移）
      // ⚠️ 2026-10-18：**扫码三件套已迁移到新 IAM API**（/api/iam/v1）：
      //   旧 login_with_qrcode_code 的「客户端自造 code」语义已失效——
      //   新体系 code 由**服务端签发**（qr-<uuid> 形态），二维码指向的
      //   /login/mp 页面只对签发码生效。实测旧接口虽回 200 pending，
      //   但扫码页 404 ⇒ 永远走不到 success。
      // ⚠️ 旧端点保留仅为对照/降级，登录面一律走新 IAM 三件套。
      loginWithQrcode: '/api/web/auth/v1/login_with_qrcode_code',
      loginWithSms: '/api/web/auth/v1/login_with_sms',
      sendSms: '/api/web/auth/v1/send_sms',
      loginWithAuthCode: '/api/web/auth/v1/login_with_authorization_code',
      // 密码登录（真实登录入口之一，2026-10-20 实测可用）。
      // body {nation_code, phone, password}，phone 与 password 均需 AES-128-CFB 加密。
      // ⚠️ 这是「每日积分发放」在网关侧唯一可编程复刻的载体：每日积分由**真实登录**
      // 触发发放，grant/refresh 等端点都无效（见 credits.touchDailyKeepalive 注释）。
      loginWithPassword: '/api/web/auth/v1/login_with_password',
      resetPassword: '/api/web/auth/v1/reset_password',
      refresh: '/api/web/auth/v1/refresh',
      userInfo: '/api/web/auth/v1/user_info',
      // 新 IAM 面基址（相对 openapi host）
      iamBase: '/api/iam/v1',
      // 扫码三件套（新 IAM，2026-10-18 实测 200 可用）：
      //   POST iamBase + qrCreate  {}            → {qrcode_code, scan_path, expires_in, poll_interval, status}
      //   POST iamBase + qrPoll    {qrcode_code} → {status, access_token?, refresh_token?}
      //   PUT  iamBase + qrCancel  {qrcode_code, status:'canceled'}
      qrCreate: '/api/iam/v1/auth/mp/qrcode',
      qrPoll: '/api/iam/v1/auth/mp/qrcode/login',
      qrCancel: '/api/iam/v1/auth/mp/qrcode',
      // 短信面（新 IAM；仍强制滑块 captcha_token，未接入）
      iamSmsSend: '/api/iam/v1/sms/send',
      iamSmsLogin: '/api/iam/v1/auth/login/sms',
      // 积分面
      pointsBalance: '/api/web/points/v1/balance',
      pointsBills: '/api/web/points/v1/bills',
      loginRewardGrant: '/api/web/desktop/v1/login/points/grant',
      // 对话面与模型目录
      chat: '/api/web/llm/v2/chat/completions',
      modelCatalog: '/api/web/llm/v2/model_catalog',
    },
    errors: {
      // 手机号未加密 / 密文非法
      paramsEncryptedError: 100003,
      // 滑块验证码校验失败
      captchaVerifyError: 100006,
      // refresh_token 已失效（HTTP 也可能直接 401）
      refreshExpired: 200003,
      // 授权码不存在/过期/已消费
      authCodeInvalid: 200035,

      /* ---------- 对话面业务码（2026-11-25 实测，改代码前先读） ---------- */

      /**
       * 模型名不受支持。HTTP 400，
       * `{"error":{"code":100004,"message":"param model unsupport"}}`。
       *
       * 语义是**模型 id 过期/拼错**，不是账号或额度问题：换账号无效、
       * 换模型有效。2026-11-25 实测：`sn-deepseek-v4-1-flash` 回本码，
       * 而现行目录里叫 `sn-deepseek-v4-1-flash-1017` —— 上游改名后旧 id
       * 直接失效。这条码曾经因为下面的 `errors.js` 正则只吃 3~5 位数字
       * （本码 6 位）而被截成 10000，导致分类器认不出、把 400 当可重试错误
       * 去逐个候选撞墙。
       */
      modelUnsupported: 100004,

      /**
       * **账号级异常调用风控**（不是并发限流，不是配额）。HTTP 429 + `Retry-After`，
       * ```
       * retry-after: 10800
       * {"error":{"code":200108,
       *           "message":"系统检测到当前账号存在异常调用，模型调用功能已暂时受限。…",
       *           "type":"rate_limit_error"}}
       * ```
       *
       * 三条与「并发限流」的决定性差异（2026-11-25 实测）：
       *   1. **按账号**：同机同 IP 的两个账号，一个 429 一个 200 —— IP 假说当场证伪；
       *   2. **跨模型**：该账号下 7 个模型全部 429（因为整个账号被处置，不是某模型超并发）；
       *   3. **恢复窗口 3 小时**（`retry-after: 10800`），远大于任何并发限流的 5~10 分钟。
       *
       * 处置方式：**长冷却到上游给的时刻 + 不换模型重试 + 不换账号重试**。
       * 反复重试本身就是「异常调用」的典型特征，会加深风控。
       */
      accountRiskControlled: 200108,

      /**
       * 内部 limiter 排队超时（瞬时拥塞）。HTTP 429，
       * `{"code":200103,"message":"limiter_request_error","details":"request exceed max time, retry after:0s"}`。
       * 与 `accountRiskControlled` 相反：这是**真·瞬时**，短冷却即可。
       */
      limiterRequestError: 200103,
    },
  },
};

/** Trae 侧的 edition 历史值（cn/sg/us/manual）归一到 trae。 */
function normalizeEdition(edition) {
  const e = String(edition || '').toLowerCase();
  if (e === WORKBUDDY) return WORKBUDDY;
  if (e === ZCODE) return ZCODE;
  if (e === QODER) return QODER;
  if (e === RACCOON) return RACCOON;
  return TRAE;
}

/**
 * 取平台定义；未知或缺失时按 Trae 处理（保持既有行为：Trae 是默认池）。
 * @param {string} id edition / platform / builtin 值
 * @returns {typeof VARIANTS[string]}
 */
function variantOf(id) {
  return VARIANTS[normalizeEdition(id)] || VARIANTS[TRAE];
}

/**
 * 账号 edition 的规范值（转发池分流用）。
 *
 * 与 variantOf 的区别：本函数不把未知值回退成 trae，而是原样返回小写值，
 * 让调用方能区分「确实是 trae」与「不认识的值」。pool.pick 这类会实际发上游请求的
 * 地方必须用本函数，否则新增平台会被静默当成 Trae。
 */
function editionOf(id) {
  return String(id || '').toLowerCase();
}

/** 是否为可进转发池的平台（capability.chat）。 */
function canChat(platformId) {
  return variantOf(platformId).capability.chat === true;
}

/** Trae 侧的 edition 取值全集（含历史值）。 */
const TRAE_EDITIONS = new Set([TRAE, 'cn', 'sg', 'us', 'manual']);

/**
 * 是否为 Trae 系账号——显式白名单判定，不回退未知值。
 *
 * 与 variantOf 的区别：variantOf('__unknown__') 会回退成 Trae（保持历史行为），
 * 但「按平台筛账号」的地方绝不能回退，否则新增平台会被静默抓进 Trae 链路。
 * 需要按平台过滤账号时一律用本函数或 capability 位。
 */
function isTrae(edition) {
  return TRAE_EDITIONS.has(String(edition || '').toLowerCase());
}

/** 是否为指定平台的账号（显式比较，不回退）。 */
function isEdition(edition, platformId) {
  const e = String(edition || '').toLowerCase();
  const want = String(platformId || '').toLowerCase();
  if (want === TRAE) return isTrae(e);
  return e === want;
}

/** 能力查询：调用方据此决定是否发起某类请求，替代散落的 edition 比较。 */
function can(platformId, capability) {
  return variantOf(platformId).capability[capability] === true;
}

/**
 * 按 region 取多区域域名的具体值。
 * @param {{cn:string, global:string}|string} hostSpec
 * @param {string} region 'cn' | 'global'
 */
function hostFor(hostSpec, region) {
  if (typeof hostSpec === 'string') return hostSpec;
  if (!hostSpec) return '';
  return region === 'global' ? hostSpec.global : hostSpec.cn;
}

/** 由域名或主机串推导 region（无法识别时归 cn）。 */
function regionOf(domainOrHost, platformId = WORKBUDDY) {
  const v = variantOf(platformId);
  const s = String(domainOrHost || '').toLowerCase();
  if (v.hosts.regionPattern && new RegExp(v.hosts.regionPattern).test(s)) return 'global';
  return 'cn';
}

/** 规范化 region 取值。 */
function validRegion(r) {
  return r === 'global' ? 'global' : 'cn';
}

/**
 * 桌面客户端 auth 目录的全部候选，按「客户端当前实际读写的位置」排序。
 *
 * 新版（≥ 5.13.x）daemon 布局优先：客户端启动时先把旧文件迁移到新目录并写
 * `.migrated` 标记，之后只认新位置；此时旧目录里的文件是迁移快照，继续往里写
 * 等于写进死信（客户端不读，轮换与 auth-sync 全部空转）。旧布局只在没有新版
 * 目录时兜底，保证 5.12.x 及更早仍可用。
 *
 * 显式 WB_AUTH_DIR 由调用方（rotate-auth-dir / auth-sync）先行短路，不在此处混入。
 *
 * @returns {string[]} 绝对路径数组；无 clientAuth 声明的平台返回空数组
 */
function clientAuthDirs(platformId = WORKBUDDY) {
  const spec = variantOf(platformId).clientAuth;
  if (!spec) return [];
  const home = os.homedir() || '';
  const out = [];
  if (spec.daemonDirName) {
    const cfgDir = process.env[spec.configDirEnv || ''] || '';
    const base = cfgDir.trim() ? path.resolve(cfgDir.trim()) : path.join(home, spec.daemonDirName[0]);
    out.push(path.join(base, ...spec.daemonDirName.slice(1)));
  }
  out.push(path.join(process.env.LOCALAPPDATA || home, ...spec.dirName));
  return out;
}

/**
 * 桌面客户端 auth 目录绝对路径（仅 WorkBuddy 有；无则返回 null）。
 *
 * 返回**首个候选**，与历史调用方语义一致；需要按「哪个目录真实存在」判定时用
 * clientAuthDirs() + clientAuthDirInUse()。
 */
function clientAuthDir(platformId = WORKBUDDY) {
  const dirs = clientAuthDirs(platformId);
  return dirs.length ? dirs[0] : null;
}

/**
 * 实际生效的 auth 目录：第一个含 auth 文件的候选；都不含文件时返回首个候选
 * （调用方还要往里写种子，需要一个确定的落点）。
 *
 * 两代目录可能**同时**含 auth 文件：5.13.x 迁移是把旧文件复制到新目录，旧目录
 * 那份成为死快照。候选顺序已经把新版放在前面，这里再补一条显式判据——新目录
 * 存在迁移标记（`.migrated`，客户端迁移完成后写出）或迁移报告时直接认定新目录，
 * 不再看旧目录里是否还留着文件。旧目录里的残留标记（`.logged-out`）因此不会
 * 让轮换误判失败。
 *
 * @param {(p:string)=>boolean} [exists] 测试用依赖注入
 */
function clientAuthDirInUse(platformId = WORKBUDDY, exists) {
  const fs = require('fs');
  const isFile = exists || ((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const dirs = clientAuthDirs(platformId);
  const spec = variantOf(platformId).clientAuth || {};
  const name = spec.fileName;
  if (dirs.length > 1 && name) {
    const fresh = dirs[0];
    const migrated = isFile(path.join(fresh, `${name}.migrated`))
      || isFile(path.join(fresh, `${name}.migration.json`));
    if (migrated) return fresh;
  }
  for (const d of dirs) {
    if (name && isFile(path.join(d, name))) return d;
  }
  return dirs.length ? dirs[0] : null;
}

/** 规范化 Qoder realm；无法识别时归 intl（运营面端点双区域同构，域名是唯一差异）。 */
function qoderRealm(realm) {
  const r = String(realm || '').toLowerCase();
  if (r === QODER_REALM_CN) return QODER_REALM_CN;
  return QODER_REALM_INTL;
}

/**
 * Qoder 某 realm 的域名/目录/协议定义。
 * @param {string} realm 'cn' | 'intl'
 */
function qoderRealmConfig(realm) {
  return variantOf(QODER).realms[qoderRealm(realm)];
}

/**
 * 由账号记录推导 Qoder realm。
 *
 * 刻意不用域名后缀判断：国际版客户端的 fastEndpoint 实测指向 api6.qoder.com.cn
 * （一个 .com.cn 域名），靠 host 猜 realm 会误判。realm 只在凭据导入时由
 * 「扫到哪个客户端目录」确定，之后随账号持久化（accounts.qoder_realm）。
 */
function qoderRealmOfAccount(acct) {
  if (!acct) return QODER_REALM_INTL;
  return qoderRealm(acct.qoderRealm || acct.qoder_realm);
}

/** Qoder 账号的 openapi 基址（运营面）。 */
function qoderOpenapiBase(realm) {
  return qoderRealmConfig(realm).openapi;
}

/** Qoder 账号的 gateway 基址（对话面 / COSY）。 */
function qoderGatewayBase(realm) {
  return qoderRealmConfig(realm).gateway;
}

/**
 * Qoder 支持对话转发的 realm 白名单。
 *
 * 国内版不在其中：/model/v1/* 实测 503，必须走 COSY 老协议（签名 + 自定义
 * Base64），实现成本高且未经多账号验证。国际版 api2-v2.qoder.sh 纯 Bearer、
 * OpenAI 兼容，已实测打通（单账号）。
 *
 * 用函数而非常量导出：测试需要能临时改写白名单以覆盖「国内版被显式请求」
 * 这条拒绝分支，写死的常量只能靠改模块源码。
 */
function qoderChatRealms() {
  const raw = String(process.env.QODER_CHAT_REALMS || '').trim();
  if (!raw) return [QODER_REALM_INTL];
  return raw.split(',').map((s) => qoderRealm(s)).filter((r, i, arr) => arr.indexOf(r) === i);
}

/**
 * Qoder 账号能否进入对话转发池。
 * 两个条件同时满足：realm 在白名单内 + 有 token。
 * 供 credentials/pool.js 的 editionOk 调用（那里负责 edition 维度的分池）。
 */
function qoderChatOk(acct) {
  if (!acct) return false;
  const realm = qoderRealmOfAccount(acct);
  if (!qoderChatRealms().includes(realm)) return false;
  return !!String(acct.token || '').trim();
}

/**
 * 平台的保活模式（'scheduled' | 'not-needed' | 'not-implemented'）。
 *
 * 单一判据：`scheduler.keepaliveCandidates()` 与前端渠道面板都读它。
 * 此前前端只能从 `tokenRefresh || oauthLogin` 反推，一个布尔压住了
 * 「凭据会不会过期」「网关有没有实现续期」「定时轮覆不覆盖」三件事，
 * 于是同一屏出现「卡片说不参与保活、尾注说会按需续期」的自相矛盾。
 *
 * 未声明 keepaliveMode 的历史 edition（如 Trae 的 cn/sg/us 折叠形态）
 * 回落到 `tokenRefresh || oauthLogin`，与旧判据等价，不改变覆盖范围。
 */
function keepaliveModeOf(edition) {
  const cap = variantOf(edition).capability || {};
  if (cap.keepaliveMode) return cap.keepaliveMode;
  return cap.tokenRefresh === true || cap.oauthLogin === true ? 'scheduled' : 'not-implemented';
}

/** 该平台是否参与定时保活（keepaliveModeOf 的便捷谓词）。 */
function isKeepaliveScheduled(edition) {
  return keepaliveModeOf(edition) === 'scheduled';
}

/**
 * 全部渠道变体，按展示顺序返回。
 *
 * 顺序即 VARIANTS 的定义顺序（JS 对象字符串键保序）：Trae / WorkBuddy / ZCode / Qoder。
 * /v1/admin/channels 与面板「渠道接入」直接消费它——新增平台只需往 VARIANTS 里
 * 加一项，聚合端点与前端渠道卡片会自动出现，不必再改第二处（这正是 ZCode
 * 当初漏掉入口的根因：能力位在变体表里，前端却各写各的弹窗）。
 */
function allVariants() {
  return Object.values(VARIANTS);
}

module.exports = {
  TRAE,
  WORKBUDDY,
  ZCODE,
  QODER,
  RACCOON,
  QODER_REALM_CN,
  QODER_REALM_INTL,
  VARIANTS,
  allVariants,
  TRAE_EDITIONS,
  variantOf,
  normalizeEdition,
  editionOf,
  can,
  canChat,
  keepaliveModeOf,
  isKeepaliveScheduled,
  isTrae,
  isEdition,
  hostFor,
  regionOf,
  validRegion,
  clientAuthDir,
  clientAuthDirs,
  clientAuthDirInUse,
  qoderRealm,
  qoderRealmConfig,
  qoderRealmOfAccount,
  qoderOpenapiBase,
  qoderGatewayBase,
  qoderChatRealms,
  qoderChatOk,
};