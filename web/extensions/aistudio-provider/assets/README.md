# aistudio-provider 品牌图形与目录来源

`icon.png` 是设置页插件卡片用的第三方品牌图形，随扩展包发布。

取自 `@lobehub/icons-static-svg` 的彩色 Gemini 品牌矢量
`https://unpkg.com/@lobehub/icons-static-svg@latest/icons/gemini-color.svg`，用
`rsvg-convert -w 512 -h 512` 栅格化为 512×512 PNG（2026-12-09）。

- 用途：Google AI Studio Provider 在设置页的卡片图标。
- 处理：矢量按 512×512 栅格化，图形本身未改动。
- 归属：Google AI Studio / Gemini 名称与图形归 Google 所有。

新增或更换图形时：保持文件名 `icon.png`，更新本文件的来源说明，并在 `extension.json` 的
`icon.asset` 里指向它；宿主目录里的副本由 `pnpm -C web run icons:sync` 生成。

## 模型目录的来源

`src/catalog.ts` 不自己登记模型：它直接从 `@woohaa3/contracts` 的
`task/generation-parameters/cards/image/google/` 读取卡片投影（`GOOGLE_AISTUDIO_CARDS`）。
画幅、分辨率档位、原生透明背景、输出格式、思考深度与参考图上限只在卡片里维护一份，
参数家族（`image-parameters`）、跨 Provider 预设（`model-presets`）与本 Provider 共享同一份事实。

事实来源（2026-12-09 核对）：

- 生图总览 <https://aistudio.google.com/docs/image-generation>
- Nano Banana 3 <https://aistudio.google.com/docs/models/gemini-nano-banana-3>
- Nano Banana 2.1 <https://aistudio.google.com/docs/models/gemini-nano-banana-2.1>
- Gemini 3.1 Flash Image <https://aistudio.google.com/docs/models/gemini-3.1-flash-image>
- Gemini 3.1 Flash Lite Image <https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image>
- Gemini 3 Pro Image <https://aistudio.google.com/docs/models/gemini-3-pro-image>
- Gemini 2.5 Flash Image <https://aistudio.google.com/docs/models/gemini-2.5-flash-image>
- Interactions API <https://aistudio.google.com/api-reference/interactions-api/create-interaction>
- Files API <https://aistudio.google.com/docs/files>
- 模型列表（`GET /v1beta/models`）<https://aistudio.google.com/api-reference/models/list-models>
