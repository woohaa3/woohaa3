/**
 * 静态媒体模型 ↔ PresetCard 硬门禁。
 *
 * 规则：
 * 1. 所有带静态内置目录的 Provider（目前为 Ark 与百炼）声明的 `image` / `video` / `audio`
 *    模型，都必须在 `@woohaa3/contracts` 的 `BUILTIN_PRESET_CARDS` 中拥有对应模型卡；
 *    新增静态媒体模型若未先建卡，门禁直接失败。
 * 2. 命中精确模型卡的模型，执行侧 `describe*Model` 产出的参考上限、模式枚举与输出格式
 *    必须与卡片真源一致，防止「建了空壳卡、执行侧另写一套数字」发生漂移。
 * 3. 非通用模型卡必须声明官方文档链接与非空 `keeps`。
 */
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESET_CARDS,
  cardEnumValues,
  parameterPresentation,
  referenceInputCapabilityFromDescription,
  videoFamilyFor,
  type PresetCard
} from "@woohaa3/contracts";
import { ARK_CATALOG, describeArkModel } from "../extensions/ark-provider/src/provider/index.js";
import { AISTUDIO_IMAGE_MODELS } from "../extensions/aistudio-provider/src/catalog.js";
import { describeAiStudioModel } from "../extensions/aistudio-provider/src/schema.js";
import { BAILIAN_IMAGE_MODELS } from "../extensions/bailian-provider/src/catalog.js";
import { describeBailianModel } from "../extensions/bailian-provider/src/schema.js";

type MediaModelType = "image" | "video" | "audio";

function findExactCard(modelType: MediaModelType, modelId: string): PresetCard | undefined {
  return BUILTIN_PRESET_CARDS.find(
    (card) => card.modelType === modelType && card.providerModelId === modelId
  );
}

function findMatchedCard(modelType: MediaModelType, modelId: string): PresetCard | undefined {
  const exact = findExactCard(modelType, modelId);
  if (exact) return exact;
  if (modelType === "video") {
    const family = videoFamilyFor(modelId);
    if (family) {
      return BUILTIN_PRESET_CARDS.find(
        (card) => card.modelType === "video" && videoFamilyFor(card.providerModelId) === family
      );
    }
  }
  return undefined;
}

function readEnumValues(property: unknown): string[] | undefined {
  if (!property || typeof property !== "object") return undefined;
  const raw = (property as { enum?: unknown }).enum;
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object" && typeof (entry as { value?: unknown }).value === "string") {
        return (entry as { value: string }).value;
      }
      return undefined;
    })
    .filter((value): value is string => value !== undefined);
}

function readCardModeValues(card: PresetCard): string[] | undefined {
  const raw = (card.narrow?.generationMode as { enum?: unknown } | undefined)?.enum;
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((entry) => (entry && typeof entry === "object" ? (entry as { value?: unknown }).value : undefined))
    .filter((value): value is string => typeof value === "string");
}

function assertSchemaMatchesCard(
  label: string,
  description: { inputSchema?: Record<string, unknown>; capabilities?: Record<string, unknown> },
  card: PresetCard
): void {
  const properties = (description.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const bindings = referenceInputCapabilityFromDescription(description).bindings;
  const refLimits = card.limits?.references;

  if (refLimits) {
    for (const [kind, semantic] of [
      ["image", "reference-image"],
      ["video", "reference-video"],
      ["audio", "reference-audio"]
    ] as const) {
      const limit = refLimits[kind];
      if (!limit || limit.max === 0) continue;
      const binding = bindings.find((entry) => entry.semantic === semantic);
      expect(
        binding?.maxItems,
        `${label} 的 ${semantic} 上限必须与模型卡 ${card.id}（max=${limit.max}）一致`
      ).toBe(limit.max);
    }
  }

  const cardModes = readCardModeValues(card);
  if (cardModes && cardModes.length > 0 && properties.generationMode) {
    expect(
      readEnumValues(properties.generationMode),
      `${label} 的 generationMode 枚举必须与模型卡 ${card.id} 一致`
    ).toEqual(cardModes);
  }

  const cardFormats = cardEnumValues(card, "outputFormat");
  if (cardFormats && cardFormats.length > 0 && properties.outputFormat) {
    expect(
      readEnumValues(properties.outputFormat),
      `${label} 的 outputFormat 枚举必须与模型卡 ${card.id} 一致`
    ).toEqual(cardFormats);
  }
}

const PANEL_OWNED_PROPERTY_KEYS = new Set(["prompt", "urls", "images", "videoUrls", "audioUrls"]);

function assertHasCommonPresentation(
  label: string,
  description: { inputSchema?: Record<string, unknown> }
): void {
  const properties = (description.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const configurable = Object.entries(properties).filter(([key, schema]) => {
    if (PANEL_OWNED_PROPERTY_KEYS.has(key)) return false;
    const semantic = schema?.["x-pptask-semantic"];
    if (typeof semantic === "string" && semantic.startsWith("reference-")) return false;
    return true;
  });
  if (configurable.length === 0) return;
  const commonKeys = configurable
    .filter(([, schema]) => parameterPresentation(schema).section === "common")
    .map(([key]) => key);
  expect(
    commonKeys.length,
    `${label} 有 ${configurable.length} 个可配置参数（${configurable.map(([k]) => k).join("、")}），` +
      `但没有任何字段声明 section: "common"（或共享语义控件），会导致「生成参数」顶层空白、全部掉进「高级参数」`
  ).toBeGreaterThan(0);
}

describe("静态媒体模型卡硬门禁", () => {
  it("Ark 目录中的每个 image / video / audio 模型都必须命中 BUILTIN_PRESET_CARDS", () => {
    const missing: string[] = [];
    for (const model of ARK_CATALOG) {
      if (model.kind === "language") continue;
      const card = findMatchedCard(model.kind, model.id);
      if (!card) {
        missing.push(`${model.kind}:${model.id}（请先在 contracts/src/task/generation-parameters/cards/${model.kind}/ark/ 建卡）`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("Ark 精确命中模型卡的 image / audio 模型与卡片能力边界零漂移", () => {
    for (const model of ARK_CATALOG) {
      if (model.kind !== "image" && model.kind !== "audio") continue;
      const card = findExactCard(model.kind, model.id);
      expect(card, `Ark ${model.kind} 模型 ${model.id} 缺少精确 PresetCard`).toBeDefined();
      assertSchemaMatchesCard(`ark:${model.id}`, describeArkModel(model.id), card!);
    }
  });

  it("百炼目录中的每个生图模型都精确命中模型卡且能力边界零漂移", () => {
    expect(BAILIAN_IMAGE_MODELS.length).toBeGreaterThan(0);
    for (const model of BAILIAN_IMAGE_MODELS) {
      const card = findExactCard("image", model.id);
      expect(card, `百炼模型 ${model.id} 缺少精确 PresetCard`).toBeDefined();
      assertSchemaMatchesCard(`bailian:${model.id}`, describeBailianModel(model), card!);
    }
  });

  it("Google AI Studio 目录中的每个生图模型都精确命中模型卡且能力边界零漂移", () => {
    expect(AISTUDIO_IMAGE_MODELS.length).toBeGreaterThan(0);
    for (const model of AISTUDIO_IMAGE_MODELS) {
      const card = findExactCard("image", model.providerModelId);
      expect(card, `Google AI Studio 模型 ${model.providerModelId} 缺少精确 PresetCard`).toBeDefined();
      assertSchemaMatchesCard(`aistudio:${model.providerModelId}`, describeAiStudioModel(model), card!);
    }
  });

  it("所有非通用模型卡必须声明官方文档地址与非空 keeps", () => {
    for (const card of BUILTIN_PRESET_CARDS) {
      if (card.vendor === "generic") continue;
      expect(card.docs, `卡片 ${card.id} 缺少官方文档 URL`).toMatch(/^https?:\/\//);
      expect(card.keeps.length, `卡片 ${card.id} 的 keeps 不能为空`).toBeGreaterThan(0);
    }
  });

  it("所有静态媒体模型的可配置参数至少有一个落在常用区（不能全部掉进高级参数）", () => {
    for (const model of ARK_CATALOG) {
      if (model.kind === "language") continue;
      assertHasCommonPresentation(`ark:${model.id}`, describeArkModel(model.id));
    }
    for (const model of BAILIAN_IMAGE_MODELS) {
      assertHasCommonPresentation(`bailian:${model.id}`, describeBailianModel(model));
    }
    for (const model of AISTUDIO_IMAGE_MODELS) {
      assertHasCommonPresentation(`aistudio:${model.providerModelId}`, describeAiStudioModel(model));
    }
  });
});
