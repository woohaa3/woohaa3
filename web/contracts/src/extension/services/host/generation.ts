import { isSomaMotionMetadata } from "../../../task/history/guards.js";
/**
 * `ctx.generation` 与生成能力扩展点契约
 * （change: 2026-10-04-add-runninghub-and-extensionize-litellm，任务 1.2 / design D1/D2/D4）。
 *
 * 生成 Provider 作为扩展层插件贡献；生成模块（Task 领域）消费这些注册来构建 catalog、执行、
 * 投影。契约只含稳定 DTO 与不透明 provider 句柄，**不**引入 provider SDK、依赖或凭据。
 *
 * 这里同时是服务的**定义处**：注册面（`HostGenerationService`）与 Provider 契约同属
 * `ctx.generation`，宿主只实现它，不再反向定义。
 */
import { isMediaLocator, type MediaLocator } from "../../../media/storage.js";
import type { CanvasTaskModelType } from "../../../task/dto.js";
import type { ModelInteractionDescriptor } from "../../../task/model-identity.js";
import type { GenerationModelCapabilityFacts } from "../../../task/model-capabilities.js";
import { isValidStorageKey } from "../../../validation.js";

/** 模型级 prompt 要求（design D4）：required 保持既有规则，optional/none 允许纯素材工作流。 */
export const PROMPT_REQUIREMENTS = ["required", "optional", "none"] as const;
export type PromptRequirement = (typeof PROMPT_REQUIREMENTS)[number];

export function isPromptRequirement(value: unknown): value is PromptRequirement {
  return typeof value === "string" && (PROMPT_REQUIREMENTS as readonly string[]).includes(value);
}

/** 模型级取消能力：区分本地取消与远端取消。 */
export type GenerationCancelCapability = "local" | "remote" | "unsupported";

/** 模型定义（资源定义 + 运营身份；不含秘密）。 */
export type GenerationModelDefinition = {
  providerId: string;
  providerModelId: string;
  modelType: CanvasTaskModelType;
  operation?: string;
  title?: string;
  inputSchema?: Record<string, unknown>;
  defaultInput?: Record<string, unknown>;
  /** 模型级 prompt 要求；缺省 required（保持既有语义）。 */
  promptRequirement?: PromptRequirement;
  /** 受信任 interaction identity；缺省由生成模块回落到 generic。 */
  interaction?: ModelInteractionDescriptor;
  /** 取消能力；缺省 local。 */
  cancel?: GenerationCancelCapability;
  /**
   * 该模型当前能否执行。缺省表示跟随 Provider 的 `available`。
   * Provider 已就绪但这个模型还缺自己的配置（例如方舟接入点）时为 false：设置页仍列出，任务目录不收录。
   */
  executable?: boolean;
  taskTimeoutMs?: number;
  /**
   * 模型行上的一枚短标签（设置页「生成的模型」列表里显示，例如「站点在售」）。
   *
   * 只用于「这个模型的身份/来源需要额外解释」的场景（当前只有 RunningHub 保留的
   * 公开清单未收录模型）。缺省 = 不显示。
   */
  notice?: string;
  /** 参考输入声明（role/mediaKind/binding 等）；结构由生成模块校验。 */
  capabilities?: Record<string, unknown>;
  /**
   * 模型事实能力（change: 2026-10-20-declare-generation-model-capabilities）。
   *
   * 只承载 inputSchema/bindings 表达不了的事实（本期为 reasoning）；参考媒体输入
   * 仍由 inputSchema 的 bindings 表达。缺省 = 未声明（消费者按不支持处理）。
   */
  capabilityFacts?: GenerationModelCapabilityFacts;
};

/** 生成 Provider 的不透明句柄：由插件提供，生成模块原样交给运行时执行。 */
export type GenerationProviderHandle = unknown;

/**
 * 一个可执行的生成 Provider 注册。
 *
 * `provider` 是 pptask `PptaskProvider` 的不透明句柄（契约层不引入其类型）。
 * 生成模块负责把它交给 worker 运行时。
 */
export type GenerationProvider = {
  /** Explicit per-source execution. Omitted Providers reject personal source bindings. */
  serviceConnectionFactory?: {
    protocols: readonly import("../../host/service-connection.js").ServiceConnectionProtocol[];
    assistantProtocol?: import("../../host/service-connection.js").ServiceConnectionProtocol;
    /**
     * Provider 贡献的按协议固定端点（例如文字模型与媒体任务走不同域名）。
     *
     * core 不识别 Provider id；这里缺省时才回落到用户配置的 `baseUrl` / `baseURL`。
     * 用户显式配置的地址仍按既有信任规则覆盖。
     */
    endpoints?: Partial<Record<import("../../host/service-connection.js").ServiceConnectionProtocol, string>>;
    /**
     * 画布里的模型身份 → 上游要发送的模型 ID。
     *
     * 目录身份可能带来源前缀（例如 RunningHub 的 `llm/<原始 id>`），但助手通道会把模型名
     * 原样发给上游；不给出映射时上游会以 404 拒绝。缺省表示两者相同。
     */
    upstreamModelId?: (modelId: string) => string;
    create(input: { secret: string; endpoint: string; validate: () => Promise<void>; fetch?: typeof globalThis.fetch }): GenerationProviderHandle;
  };
  /**
   * 语言模型逐模型能力证据（图片输入/流式）。
   *
   * 文本模型统一视为支持工具调用；`tools` 仅保留为目录展示信息，不再作为 Agent 工具回合门槛。
   * 缺省或某个模型没有图片输入证据时，消费者 MUST 按不支持处理；不得从提供商品牌或媒体模型推测。
   */
  languageCapabilities?: (providerModelId: string) =>
    | { tools?: boolean; imageInput?: boolean; streaming?: boolean }
    | undefined;
  extensionId: string;
  providerId: string;
  /** 该 Provider 当前是否可执行（凭据/配置就绪）。 */
  available: boolean;
  /**
   * 模型启用集合的权威来源（change: 2026-10-20-reserve-remote-generation-provider）。
   *
   * 缺省 `local`：按站点运营策略过滤；`server`：Provider 自己的目录（例如远端托管生成）
   * 就是权威，模型直接进入 catalog，本地策略 MUST NOT 过滤，也不因此改写策略存储。
   */
  selectionAuthority?: "local" | "server";
  /**
   * 目录版本（可选，单调）。Provider 只改 schema/能力、不改模型 id 集合时，用它参与
   * 生成签名，使 catalog 失效重算；缺省不参与。
   */
  catalogRevision?: number;
  /**
   * 凭据修订（可选，单调；只放不可逆摘要，绝不放明文密钥）。
   *
   * Task 侧 registry 按签名缓存 provider 实例，签名只含模型/能力事实时，**换 key 不会失效**：
   * 任务继续用缓存里那个持旧 key 的实例，配置显示已保存、`testConnection` 也通过（它现读配置），
   * 但真实生成持续失败，只有重启进程才恢复（2026-11-16 现场：RunningHub 同 key 重启前后
   * 一失败一成功，中间从未换过 key）。把凭据修订纳入签名即可让换 key 立刻重建实例。
   *
   * 缺省不参与签名（从不换凭据的 Provider 无需实现）。
   */
  credentialEpoch?: number;
  /** 不透明执行句柄。 */
  provider: GenerationProviderHandle;
  /** 模型注册表 + 静态描述（describe 不发网络请求）。 */
  models: GenerationModelDefinition[];
  /** 按 providerModelId 取模型定义。 */
  describe?: (providerModelId: string) => GenerationModelDefinition | undefined;
  /**
   * 把已校验参数与稳定参考输入编译成 Provider 真正需要的输入
   * （change: 2026-10-04-...，任务 4.2/4.4 / design D4）。
   *
   * 缺省时生成模块使用通用 `prompt + parameters + urls/videoUrls/audioUrls` 形状。
   * RunningHub 之类需要 `providerOptions.<providerId>.input` 的 Provider 提供本钩子。
   * 输入只含稳定引用与已校验参数，不含凭据或任意 URL。
   */
  prepareInput?: (input: GenerationPrepareInput) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Provider 自带上传参考素材（设计稿 storage-extension-point 的生成链路 ①）。
   *
   * 提交时 Task 先问 Provider：有本钩子且能把参考字节读出来，就交给它自己上传（返回的地址
   * 直接进参考输入）；返回空或没实现时才走存储的 `expose` 签出地址。凭据不出插件。
   */
  uploadReference?: GenerationReferenceUpload;
  /**
   * 动态描述一个模型（含 `inputSchema`/`defaultInput`/`capabilities`），用于构建 catalog。
   * （change: 2026-10-06-add-runninghub-api-models-and-provider-credentials，任务 1.3）
   *
   * Provider 自己的 `describe` 是参数 schema 的权威（litellm 图像走 OpenAI Images 字段、
   * runninghub 的 params 都在此）；缺省时 catalog 只用注册时声明的静态 `inputSchema`。
   * 返回的 providerId/modelId MUST NOT 覆盖注册表身份（生成模块只取描述字段）。
   */
  describeModel?: (input: { providerModelId: string; modelType: "language" | "image" | "video" | "audio" | "motion" }) =>
    Promise<GenerationModelDescription | undefined> | GenerationModelDescription | undefined;
  /**
   * 逻辑模型 → 具体执行 endpoint 的路由（change: 2026-10-06-add-runninghub-api-models-and-provider-credentials，
   * design D1b）。合并模型（如 t2i/i2i 合并）在提交时按输入选择具体 providerModelId；
   * 缺省时执行身份仍是 catalog 的 providerModelId。
   *
   * 两个钩子都允许返回 Promise：隔离在 Extension Host 子进程里的受管 Provider 只能异步应答
   * （change: 2026-10-21-isolate-extension-host-process）。
   */
  resolveProviderModel?: (input: GenerationResolveModelInput) => string | Promise<string>;
};

/** Provider 对单个模型的动态描述（catalog 用；身份仍由注册表固定）。 */
export type GenerationModelDescription = {
  providerId?: string;
  modelId?: string;
  modelType?: string;
  title?: string;
  inputSchema?: Record<string, unknown>;
  defaultInput?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  /** 模型事实能力；缺省 = 未声明（消费者按不支持处理）。 */
  capabilityFacts?: GenerationModelCapabilityFacts;
  promptRequirement?: PromptRequirement;
  cancel?: GenerationCancelCapability;
};

/** 稳定参考输入（`url` 模式下的形状，顺序与提交一致）。 */
export type GenerationReference = { role: string; mediaKind?: string; mediaType: string; url: string };

/**
 * 交给 Provider 的稳定参考输入：位置 + 原始稳定身份。
 *
 * 三种形态只表达同一件事——「字节在哪」：
 * - `locator`：本部署存储里的不透明位置（Task 调 `uploadReference` 之后由存储给）；
 * - `url`：Provider 自己的素材服务地址（它自己上传的，或存储 expose 签出的）；
 * - `storageKey`：本机媒体命名空间内的逻辑键，只在没有上两者时可用（本机 Provider）。
 * Provider 按自己的能力挑一个，**不得**把一种当成另一种来解析。
 */
export type GenerationTaskReference = {
  role: string;
  mediaKind?: string;
  mediaType: string;
  /** 执行期地址（`url` 模式必有；`storage-key` 模式缺省）。 */
  url?: string;
  assetId?: string;
  /** media namespace 内的稳定键；`storage-key` 模式下是唯一传递凭据。 */
  storageKey?: string;
  /**
   * 字节的不透明定位符。
   *
   * Provider 把它原样交给自己的上游（远端托管生成提交的就是它）；调用方不解析。
   */
  locator?: MediaLocator;
};

/**
 * Provider 自带上传的输入（设计稿 storage-extension-point 的生成链路 ①）。
 *
 * 有 `uploadReference` 的 Provider 先自己把参考素材传到它的素材服务，返回可直接传给生成
 * API 的地址/句柄；返回空表示这次不做，由宿主按存储的 expose 解析顺序签出地址。
 * 凭据不出插件。
 */
export type GenerationReferenceUploadInput = {
  reference: { role: string; mediaKind?: string; mediaType: string };
  bytes: Uint8Array;
  contentType: string;
  /**
   * 这次提交属于哪张画布。
   *
   * 只用于选择落点（画布命名空间 vs 主体命名空间），**不是**读取凭据：
   * 上传成功后由 Provider 返回 locator，提交体只带 locator。
   * 本机 Provider 忽略它。
   */
  canvasId?: string;
  /** 素材在本机的稳定键（诊断与去重可用；远端 Provider 用它对齐提交键）。 */
  storageKey?: string;
};

/**
 * Provider 上传参考素材的结果：二选一，都表达「上游怎么拿到这堆字节」。
 *
 * - `locator`：写进了本部署存储，交给生成服务端按位置读；
 * - `url`：写进了 Provider 自己的素材服务，上游直接拉。
 */
export type GenerationReferenceUploadResult = {
  locator?: MediaLocator;
  url?: string;
};

export type GenerationReferenceUpload = (
  input: GenerationReferenceUploadInput
) => Promise<GenerationReferenceUploadResult | undefined> | GenerationReferenceUploadResult | undefined;

/** 生成模块交给插件 `prepareInput` 的规范输入。 */
export type GenerationPrepareInput = {
  providerModelId: string;
  modelType: "language" | "image" | "video" | "audio" | "motion";
  prompt: string;
  parameters: Record<string, unknown>;
  /** 稳定参考输入（顺序与提交一致）。 */
  references: ReadonlyArray<GenerationTaskReference>;
  /** 这次执行属于哪张画布（远端 ACL 与对象键作用域都需要）。 */
  canvasId?: string;
  /** 客户端幂等执行键（通常等于 workerTaskKey）。 */
  taskKey?: string;
  runId?: string;
  /** 插件在 `resolveProviderModel` 中选出的具体 endpoint（合并模型路由结果）。 */
  endpoint?: string;
};

/** 生成模块交给插件 `resolveProviderModel` 的规范输入。 */
export type GenerationResolveModelInput = {
  providerModelId: string;
  modelType: "language" | "image" | "video" | "audio" | "motion";
  prompt: string;
  parameters: Record<string, unknown>;
  references: ReadonlyArray<GenerationTaskReference>;
  canvasId?: string;
  taskKey?: string;
  runId?: string;
};

/**
 * 已被服务端持久化的稳定媒体结果（change: 2026-10-20-reserve-remote-generation-provider）。
 *
 * Provider（典型是远端托管生成）可直接返回这种形状；Task worker 会先用 Media `verify`
 * 按画布作用域确认对象可读，再写 `TaskResultSummary`，**不再搬运字节**。顺序：主媒体在前，
 * `poster` 只用于视频。MUST NOT 包含签名 URL 或字节。
 */
export type GenerationStableMediaResult = {
  media: {
    storageKey: string;
    /**
     * 结果字节的不透明定位符（media://<backend>/<opaque>）。
     *
     * 远端托管生成必填：结果在服务端命名空间里，没有它客户端只能靠猜键或带外字段。
     * 本机 Provider 可以不给（字节本来就在本机存储里，键就够）。
     */
    locator?: MediaLocator;
    contentType: string;
    size: number;
    checksum?: string;
    durationSeconds?: number;
    fps?: number;
    motion?: import("../../../task/history/types.js").SomaMotionMetadata;
    // 海报的主键同样可能是 locator（主体命名空间没有画布逻辑键）。
    poster?: { storageKey?: string; locator?: MediaLocator; contentType: string; size: number; checksum?: string };
    // 伴生/额外媒体产物（例如分层 SVG 输出附带的合成 PNG 预览）；主产物仍在顶层。
    extraOutputs?: Array<{ storageKey?: string; locator?: MediaLocator; contentType: string; size: number; checksum?: string }>;
  };
};

/** 识别稳定媒体结果；非法形状一律返回 false（调用方回落到既有 URL/bytes 路径）。 */
export function isGenerationStableMediaResult(value: unknown): value is GenerationStableMediaResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const media = (value as { media?: unknown }).media;
  if (typeof media !== "object" || media === null || Array.isArray(media)) return false;
  const entry = media as Record<string, unknown>;
  // 位置二选一：locator（任何后端）或稳定键（画布命名空间）。两者都没有才不是稳定结果。
  const hasLocator = typeof entry.locator === "string" && isMediaLocator(entry.locator);
  const hasStorageKey = typeof entry.storageKey === "string" && entry.storageKey !== "" && isValidStorageKey(entry.storageKey);
  if (!hasLocator && !hasStorageKey) return false;
  if (typeof entry.contentType !== "string" || entry.contentType === "") return false;
  if (typeof entry.size !== "number" || !Number.isFinite(entry.size) || entry.size < 0) return false;
  if (entry.checksum !== undefined && typeof entry.checksum !== "string") return false;
  if (entry.durationSeconds !== undefined && (typeof entry.durationSeconds !== "number" || !Number.isFinite(entry.durationSeconds) || entry.durationSeconds < 0)) return false;
  if (entry.fps !== undefined && (typeof entry.fps !== "number" || !Number.isFinite(entry.fps) || entry.fps <= 0 || entry.fps > 240)) return false;
  if (entry.contentType === "application/x-npz" && !isSomaMotionMetadata(entry.motion)) return false;
  if (entry.motion !== undefined && entry.contentType !== "application/x-npz") return false;
  if (entry.poster !== undefined) {
    if (typeof entry.poster !== "object" || entry.poster === null || Array.isArray(entry.poster)) return false;
    const poster = entry.poster as Record<string, unknown>;
    const posterHasLocator = typeof poster.locator === "string" && isMediaLocator(poster.locator);
    const posterHasKey = typeof poster.storageKey === "string" && poster.storageKey !== "" && isValidStorageKey(poster.storageKey);
    if (!posterHasLocator && !posterHasKey) return false;
    if (typeof poster.contentType !== "string" || poster.contentType === "") return false;
    if (typeof poster.size !== "number" || !Number.isFinite(poster.size) || poster.size < 0) return false;
    if (poster.checksum !== undefined && typeof poster.checksum !== "string") return false;
  }
  if (entry.extraOutputs !== undefined) {
    if (!Array.isArray(entry.extraOutputs)) return false;
    for (const rawExtra of entry.extraOutputs) {
      if (typeof rawExtra !== "object" || rawExtra === null || Array.isArray(rawExtra)) return false;
      const extra = rawExtra as Record<string, unknown>;
      const extraHasLocator = typeof extra.locator === "string" && isMediaLocator(extra.locator);
      const extraHasKey = typeof extra.storageKey === "string" && extra.storageKey !== "" && isValidStorageKey(extra.storageKey);
      if (!extraHasLocator && !extraHasKey) return false;
      if (typeof extra.contentType !== "string" || extra.contentType === "") return false;
      if (typeof extra.size !== "number" || !Number.isFinite(extra.size) || extra.size < 0) return false;
      if (extra.checksum !== undefined && typeof extra.checksum !== "string") return false;
    }
  }
  return true;
}

/**
 * `ctx.generation`：生成 Provider 的注册面，Task 从这里读取。
 *
 * 服务形状在这里定义，本机宿主的生成模块实现注册表；Provider / 转换提供方契约与它同属这个
 * 服务（见上），不再散落在后端目录里。
 */
export type HostGenerationService = {
  /** 注册 Provider；返回注销函数（插件放进 `ctx.effect`，卸载时自动注销）。 */
  register(provider: GenerationProvider): () => void;
  unregister(providerId: string): void;
  /** 注册「转为片场」转换提供方；返回注销函数。 */
  list(): readonly GenerationProvider[];
  resolve(providerId: string): GenerationProvider | undefined;
  /**
   * 本机模型启停策略的**只读**快照（可选能力）。
   *
   * 为什么扩展需要它：任何把上游模型目录投影给用户的地方（例如远端助手的连接视图）
   * 都必须与设置页的启停开关给出同一个答案。只读上游 `/v1/models` 会让用户在下拉里
   * 看到自己关掉的模型——那不是"目录不全"，而是两个界面说了相反的话。
   *
   * 只读且不初始化：返回 `initialized=false` 表示策略库还没有任何行，调用方按
   * 「未初始化 = 全开」处理（与 catalog 同一语义）。旧宿主没有这个方法时同样按全开。
   */
  policySnapshot?(): GenerationModelPolicySnapshot;
};

/** 一条模型启停策略事实（与设置页「生成的模型」同源）。 */
export type GenerationModelPolicyRow = {
  /** `<providerId>:<providerModelId>`。 */
  modelKey: string;
  enabled: boolean;
  /** 已被移除的模型：即使 enabled 为真也不该出现在任何可选列表里。 */
  tombstone?: boolean;
};

/** 策略快照。`initialized=false` 表示库是空的，调用方按全部可用处理。 */
export type GenerationModelPolicySnapshot = {
  initialized: boolean;
  models: readonly GenerationModelPolicyRow[];
};
