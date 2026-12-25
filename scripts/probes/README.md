'use strict';
/**
 * scripts/probes/README.md
 *
 * 本目录是一次性取证/排障探针，**不属于产品运行路径**，也不会被 npm scripts
 * 或服务启动引用。它们的价值是「可复跑的证据」——结论见
 * ../../docs/05-incidents/workbuddy-channel-detection-2026-10-21.md。
 *
 * ⚠️ 两类探针的副作用不同，跑之前先看这里：
 *
 * | 脚本 | 会打真实上游？ | 副作用 |
 * |---|---|---|
 * | `probe-wb-*.js` | 是 | **消耗真实账号积分**（每次请求 max_tokens=1，费用极小但非零） |
 * | `e2e-wb-11128.js` | 是（经本机网关） | 同上，且需要网关在跑 |
 * | `dump-wb-request.js` | 否 | 纯本地：把 fetch 换成记录器，不发出任何请求 |
 * | `verify-wb-*.js` | 否 | 纯本地断言 |
 * | `wb-asar.js` | 否 | 只读解析本机 WorkBuddy app.asar |
 * | `wb-growth-status.js` | 是（只读 GET） | 连登/补登卡/热力/旅行/签到日历巡检表，不扣卡 |
 * | `wb-streak-raw.js` | 是（只读 GET） | 打印 `/streak` 与 `/heatmap` 原始响应，排「假候选」用 |
 * | `wb-travel-status.js` | 是（只读 GET） | 旅行三态明细：出发/到达/服务器时刻、今日已派标记、可领奖励 |
 * | `trae-image-upload-probe.js` | 是（真实 Trae CN 上游） | 上传纯色 PNG → 带 image_id 发 `create_agent_task`，确认模型读到图片内容；消耗一轮对话积分 |
 *
 * 约定：
 *   - 需要真实上游的探针都在文件头写明了「会消耗积分」；
 *   - 默认只跑单个变体（带参数），不要无参全跑；
 *   - 任何写操作都不在本目录出现（登录/改密/删号/用补登卡一律不进这里；
 *     用补登卡的脚本在 `../ops/wb-growth-makeup.js`）。
 */
