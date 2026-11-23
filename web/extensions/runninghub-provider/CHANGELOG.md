# CHANGELOG

## 2.2.1

- 2026-11-13 `2.2.1`（上一版 `2.2.0`）：feat(extensions): 扩展发版版本治理

## 2.2.2

- 2026-11-13 `2.2.2`（上一版 `2.2.1`）：同步官方模型快照（媒体 40 / LLM 83）

## 2.2.3

- 2026-11-15 `2.2.3`（上一版 `2.2.2`）：补齐 GPT Image 2.6 Flare / Sunburst 的参数面板映射

## 2.2.4

- 2026-11-15 `2.2.4`（上一版 `2.2.3`）：将 Dola Seedream 5.5 对齐到 5.0 Pro 参数卡

## 2.2.5

- 2026-11-16 `2.2.5`（上一版 `2.2.4`）：补齐 Seedream 5.5（含 `seedream-v5.5`）的比例到像素请求转换

## 2.2.6

- 2026-11-16 `2.2.6`（上一版 `2.2.5`）：fix(credentials): 让换 API Key 立即重建执行实例（credentialEpoch 参与 registry 签名）

## 2.2.7

- 2026-11-16 `2.2.7`（上一版 `2.2.6`）：对齐即梦卡片的官方像素表修正
  - 5.5 / 5.0 pro 族的比例换算改用官方 pro 表（如 2K 16:9 = 2816x1584、9:16 = 1584x2816）
  - 4.0 现在有官方比例表，面板改用「比例 + 档位」，不再摆 width/height

## 2.3.0

- 2026-11-17 `2.3.0`（上一版 `2.2.7`）：feat(region): 按 API Key 自动识别 RunningHub 国内站/国际站，持久化区域并统一派生媒体、文字、临时图床、余额与目录端点
  - 媒体目录按区域隐藏上游明确返回 1001 的端点（如国内站不展示 `seedream-v5-flash`）
  - 内置国内站文字目录快照（28 个模型），换 Key 后不再先展示国际站独有的 Claude/Gemini 目录

## 2.3.1

- 2026-11-17 `2.3.1`（上一版 `2.3.0`）：fix(hosting): 跟随 exposer 契约移除 `validitySeconds` 声明

## 2.3.2

- 2026-11-17 `2.3.2`（上一版 `2.3.1`）：fix(region): 改用上传鉴权探测站点；媒体目录按国内站 SKU 白名单与 `isOversea` 过滤，GPT Image／全能图片／`dola-` Seedream 不再出现在国内站

## 2.3.3

- 2026-11-17 `2.3.3`（上一版 `2.3.2`）：fix(hosting): 跟随 exposer 契约移除 `validitySeconds` 声明

## 2.3.4

- 2026-11-22 `2.3.4`（上一版 `2.3.3`）：fix(local-agent,backend): speak JSON-RPC 2.0 to woohaa3-cli proc.ensure, settle both runId/requestId spatial leases, bump local-agent to 0.2.1

## 2.4.0

- 2026-11-22 `2.4.0`（上一版 `2.3.4`）：新增 woohaa3-provider-v1 进程外插件入口（provider-dist/entry.mjs），接入 woohaa3-cli 统一媒体执行与加密凭据金库
