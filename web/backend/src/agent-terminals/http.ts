/**
 * 嵌入式终端 HTTP 控制面。
 *
 * 密钥只从服务连接注册表解析。请求体里的 apiKey / baseUrl / wireApi 一律忽略。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentRoleRegistry, ServiceConnectionActor, ServiceConnectionRegistry } from "@woohaa3/application-service";
import { canvasGroupEpoch, type CanvasService } from "@woohaa3/canvas-service";
import {
  BUILTIN_AGENT_CATALOG_TOOL_IDS,
  decodeAssistantWorldScope,
  readWorldCaptureImageDimensions,
  readWorldCaptureImageType,
  type AgentCatalogToolId,
  type ApplicationToolGrant,
  type AssistantWorldScopeSelection,
  type CreateAgentTerminalRequest
} from "@woohaa3/contracts";
import type { OriginGuardResult } from "../http/origin-guard.js";
import { internalModelMcpUrl } from "../host/core/model-mcp-url.js";
import type { ToolGrantRegistry } from "../ports/authoring-adapters.js";
import type { AgentRuntimeClient } from "./client.js";
import {
  bindSessionWorldLease,
  markTerminalWorkStopped,
  registerTerminalWorldContext,
  settleTerminalActiveRoundLease,
  unbindSessionWorldLease,
  unregisterTerminalWorldContext
} from "./lease-stop-registry.js";
import { resolveTerminalProviderCredential } from "./provider.js";
import type { AgentTerminalStore } from "./store.js";

const PREFIX = "/api/agent-terminals";
const MAX_BODY_BYTES = 64 * 1024;
const TOOL_IDS = new Set<string>([...BUILTIN_AGENT_CATALOG_TOOL_IDS, "custom"]);
const AUTHORING_MODES = new Set(["model3d", "text", "world", "canvas-group"]);

export type AgentTerminalHttpDeps = {
  client: AgentRuntimeClient;
  store: AgentTerminalStore;
  registry?: Pick<ServiceConnectionRegistry, "get" | "resolve"> | null;
  agentRoles?: Pick<AgentRoleRegistry, "resolve" | "prepare"> | null;
  actorFor: (req: IncomingMessage) => Promise<ServiceConnectionActor>;
  originGuard: (req: IncomingMessage) => OriginGuardResult;
  env?: Record<string, string | undefined>;
  basePath?: string;
  toolCatalog?: () => readonly string[];
  toolGrants?: Pick<ToolGrantRegistry, "issue" | "revoke" | "list"> | null;
  canvas?: CanvasService | null;
  canvasWorkspaces?: { location: (input: { owner: string; canvasId: string }) => Promise<string> } | null;
  readMedia?: (storageKey: string, canvasId: string) => Promise<{ bytes: Uint8Array; contentType?: string }>;
  now?: () => string;
};

type IssuedTerminalLease = {
  workId: string;
  subject: string;
  canvasId: string;
  worldContextId?: string;
  scopeKey?: string;
};

type ResolvedTargetContext = {
  mode?: "model3d" | "text" | "world" | "canvas-group";
  worldScope?: AssistantWorldScopeSelection;
  groupScope?: { canvasId: string; rootGroupId: string; scopeEpoch: number };
};

function pathnameOf(url: string | undefined): string {
  return new URL(url ?? "/", "http://localhost").pathname;
}

function send(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload))
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("请求体过大"), { code: "too-large" });
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw Object.assign(new Error("请求体不是 JSON"), { code: "invalid" });
  }
}

function statusFor(error: unknown): number {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
  if (code === "not-found" || code === "terminal-not-found") return 404;
  if (code === "unauthorized") return 401;
  if (code === "forbidden") return 403;
  if (code === "invalid" || code === "invalid-params") return 400;
  if (code === "too-large") return 413;
  if (code === "unavailable" || code === "stale") return 409;
  return 502;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "终端请求失败";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sessionIdOf(pathname: string): string | null {
  const match = /^\/api\/agent-terminals\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

function worldScopeKey(canvasId: string, scope: AssistantWorldScopeSelection): string {
  return scope.kind === "scene-area"
    ? `${canvasId}:scene-area:${scope.areaId}`
    : `${canvasId}:world-camera:${scope.cameraId}`;
}

async function resolveTargetContext(input: {
  canvas?: CanvasService | null;
  canvasId?: string;
  nodeId?: string;
  mode?: "model3d" | "text" | "world" | "canvas-group";
  worldScope?: AssistantWorldScopeSelection;
}): Promise<ResolvedTargetContext> {
  let mode = input.mode;
  let worldScope = input.worldScope;
  let groupScope: ResolvedTargetContext["groupScope"];

  const canvasId = input.canvasId?.trim();
  const nodeId = input.nodeId?.trim();
  if (canvasId && nodeId && input.canvas?.sync) {
    try {
      const room = await input.canvas.sync.registry.resolve(canvasId);
      const snapshot = room?.exportCanvas();
      if (snapshot?.ok) {
        const node = snapshot.canvas.document.nodes.find((entry) => entry.id === nodeId);
        const data = snapshot.canvas.nodeData?.[nodeId] as Record<string, unknown> | undefined;
        if (node?.type === "scene-area") {
          mode ??= "world";
          const areaId = isRecord(data?.sceneArea) && typeof data.sceneArea.areaId === "string"
            ? data.sceneArea.areaId.trim()
            : "";
          if (!worldScope && areaId) worldScope = { kind: "scene-area", areaId };
        } else if (node?.type === "world-camera") {
          mode ??= "world";
          const cameraId = isRecord(data?.worldCamera) && typeof data.worldCamera.cameraId === "string"
            ? data.worldCamera.cameraId.trim()
            : "";
          if (!worldScope && cameraId) worldScope = { kind: "world-camera", cameraId };
        } else if (node?.type === "workflow-group-2d") {
          mode ??= "canvas-group";
          groupScope = {
            canvasId,
            rootGroupId: nodeId,
            scopeEpoch: canvasGroupEpoch(canvasId, nodeId)
          };
        } else if (node?.type === "text") {
          mode ??= "text";
        } else if (node?.type === "model3d" || node?.type === "composite-asset") {
          mode ??= "model3d";
        }
      }
    } catch {
      // 快照暂不可读时保留前端显式传入的 mode/worldScope
    }
  }

  if (mode === "canvas-group" && canvasId && nodeId && !groupScope) {
    groupScope = {
      canvasId,
      rootGroupId: nodeId,
      scopeEpoch: canvasGroupEpoch(canvasId, nodeId)
    };
  }

  return {
    ...(mode ? { mode } : {}),
    ...(worldScope ? { worldScope } : {}),
    ...(groupScope ? { groupScope } : {})
  };
}

function buildTerminalRoleGuidance(input: {
  agentRoles?: Pick<AgentRoleRegistry, "resolve" | "prepare"> | null;
  roleId?: string;
  target: ResolvedTargetContext;
  canvasId?: string;
  nodeId?: string;
  allowSceneAreaExpansion?: boolean;
  userPrompt: string;
}): string {
  const lines = [
    "[Woohaa3 宿主授权与工具指引]",
    "本轮已通过 MCP 服务器 `woohaa3-canvas` 预签发目标画布与作用域的完整读写授权（环境变量 WOOHAA3_MCP_URL / WOOHAA3_MCP_BEARER）。",
    "若当前 CLI 已直接暴露 `woohaa3-canvas` MCP 工具请直接调用；否则可通过 Streamable HTTP JSON-RPC（Authorization: Bearer $WOOHAA3_MCP_BEARER，Accept: application/json, text/event-stream）调用。",
    "不要探索或修改 Woohaa3 源码目录；直接通过 MCP 工具完成画布创作，只有工具返回成功后才报告已完成。"
  ];
  // 优先复用宿主 AgentRoleRegistry 中注册的权威角色指令（standard-agent-roles/*），
  // 避免终端入口与既有 agent-role 规范分叉。
  const registeredRole = input.roleId ? input.agentRoles?.resolve(input.roleId) ?? null : null;
  if (registeredRole && registeredRole.definition.requirements.toolCalling && input.target.mode !== "text") {
    lines.push("", `[角色规范: ${registeredRole.ref.namespacedId} (${registeredRole.definition.title})]`);
    lines.push(registeredRole.definition.instructions);
    if (input.canvasId && input.agentRoles) {
      const prepared = input.agentRoles.prepare({
        roleId: registeredRole.ref.namespacedId,
        input: {
          prompt: input.userPrompt,
          action: "generate",
          ...(input.target.mode ? { mode: input.target.mode } : {})
        },
        context: {},
        target: {
          canvasId: input.canvasId,
          ...(input.nodeId ? { nodeId: input.nodeId } : {}),
          ...(input.target.mode ? { mode: input.target.mode } : {}),
          ...(input.target.worldScope ? { worldScope: input.target.worldScope } : {})
        },
        requestId: `term:${randomBytes(6).toString("hex")}`,
        channel: {
          toolCalling: true,
          imageInput: false,
          structuredOutput: "none",
          nativeCapabilities: []
        }
      });
      if (prepared.ok) {
        const extra = prepared.turn.messages
          .filter((msg) => msg.role === "user")
          .map((msg) => msg.content.trim())
          .filter(Boolean);
        if (extra.length > 0) {
          lines.push("", ...extra);
          return lines.join("\n");
        }
      }
    }
    lines.push("", input.userPrompt);
    return lines.join("\n");
  }

  if (input.target.worldScope?.kind === "scene-area") {
    lines.push(
      `本轮目标为导演区（scene-area: ${input.target.worldScope.areaId}，allowSceneAreaExpansion=${input.allowSceneAreaExpansion === true}），已签发权威世界上下文与写租约。`,
      "标准流程：1) 先调用 get_world_context 读取范围/bounds/现有模型与镜头；2) 编写 3D 脚本前先调 get_model_api 获取 scene.* API（人物/胶囊人优先用 scene.somaHumanoid 或 scene.capsule/scene.box 等模型 API，世界坐标为 u/v 地面 + h 竖直向上米制）；3) 用 edit_world_model(operation=create/update) 与 edit_world_model_script 放置/修改模型，用 edit_world_camera(operation=create/update, 优先传 lookAt) 创建/调整镜头；每次写入携带最新 expectedVersion/expectedParentVersion 与独立 operationId。"
    );
  } else if (input.target.worldScope?.kind === "world-camera") {
    lines.push(
      `本轮目标为世界镜头（world-camera: ${input.target.worldScope.cameraId}），已签发权威镜头上下文与写租约。`,
      "标准流程：先调 get_world_context 与 read_world_resource(resourceType=world_camera, operation=get) 获取当前镜头配置和版本，再调 edit_world_camera(operation=update, 优先传 lookAt) 做最小必要调整。"
    );
  } else if (input.target.mode === "model3d") {
    lines.push(
      "本轮目标为 3D 模型卡片：先调 get_model_api 与 get_model_node 读取权威脚本和 expectedModelContentHash，再调 submit_model_script 提交完整脚本。"
    );
  } else if (input.target.mode === "canvas-group") {
    lines.push(
      "本轮目标为 2D 组（workflow-group-2d）：先调 get_canvas_graph 与 get_canvas_script_api，再经 validate_canvas_script 和 submit_canvas_script 修改组内卡片。"
    );
  } else if (input.target.mode === "text" && input.canvasId && input.nodeId) {
    lines.push(
      `本轮目标为文字节点（canvasId="${input.canvasId}", nodeId="${input.nodeId}"）：生成完成后必须调用 set_node_prompt({ canvasId: "${input.canvasId}", nodeId: "${input.nodeId}", prompt: "<正文>", requestId: "<唯一ID>" }) 将最终正文写回该节点。`
    );
  }
  lines.push("", input.userPrompt);
  return lines.join("\n");
}

async function releaseGrantLease(
  deps: Pick<AgentTerminalHttpDeps, "canvas" | "toolGrants">,
  lease: IssuedTerminalLease,
  status: "succeeded" | "cancelled" = "succeeded"
): Promise<void> {
  if (lease.worldContextId) {
    await settleTerminalActiveRoundLease(lease.worldContextId, status, deps.canvas?.assistantWorld);
    unregisterTerminalWorldContext(lease.worldContextId);
  }
  markTerminalWorkStopped(lease.workId);
  if (lease.worldContextId && !lease.worldContextId.startsWith("agent-terminal-ctx:") && deps.canvas?.assistantWorld) {
    await deps.canvas.assistantWorld.cancel({
      canvasId: lease.canvasId,
      contextId: lease.worldContextId
    }).catch(() => undefined);
  }
  if (deps.canvas?.assistantWorld && lease.workId.startsWith("agent-terminal:")) {
    await deps.canvas.assistantWorld.settleRun({
      canvasId: lease.canvasId,
      runId: lease.workId,
      status,
      evidence: { kind: "agent-terminal-stopped", workId: lease.workId, canvasId: lease.canvasId }
    }).catch(() => undefined);
  }
  deps.toolGrants?.revoke?.(lease.workId, lease.subject);
}

export async function mcpInjectionForCanvas(input: {
  canvasId?: string;
  nodeId?: string;
  mode?: "model3d" | "text" | "world" | "canvas-group";
  worldScope?: AssistantWorldScopeSelection;
  allowSceneAreaExpansion?: boolean;
  env: Record<string, string | undefined>;
  basePath: string;
  toolCatalog?: () => readonly string[];
  toolGrants?: Pick<ToolGrantRegistry, "issue" | "revoke" | "list"> | null;
  canvas?: CanvasService | null;
  subject: string;
}): Promise<{
  mcp: { name: "woohaa3-canvas"; url: string; bearerToken: string };
  lease: IssuedTerminalLease;
  target: ResolvedTargetContext;
} | undefined> {
  const canvasId = input.canvasId?.trim();
  if (!canvasId) return undefined;
  const tools = input.toolCatalog?.() ?? [];
  if (tools.length === 0 || !input.toolGrants) return undefined;

  const target = await resolveTargetContext({
    canvas: input.canvas,
    canvasId,
    nodeId: input.nodeId,
    mode: input.mode,
    worldScope: input.worldScope
  });
  const token = randomBytes(24).toString("base64url");
  const workId = `agent-terminal:${canvasId}:${token.slice(0, 8)}`;

  let worldGrant: ApplicationToolGrant["world"];
  let worldContextId: string | undefined;
  let scopeKey: string | undefined;

  if (target.worldScope) {
    const assistantWorld = input.canvas?.assistantWorld;
    if (!assistantWorld) {
      throw Object.assign(new Error("宿主未装配世界助手权威"), { code: "unavailable" });
    }
    scopeKey = worldScopeKey(canvasId, target.worldScope);
    // 长驻终端不在创建时预占锁；登记受控作用域后，在回合实际调用世界工具时签发本轮空间锁，
    // 并在 CLI 通过 OSC 7501 上报 done/error/idle（或进程退出/关闭）时统一解锁。
    worldContextId = `agent-terminal-ctx:${randomBytes(12).toString("base64url")}`;
    registerTerminalWorldContext(worldContextId, {
      canvasId,
      workId,
      subject: input.subject,
      scope: target.worldScope,
      allowSceneAreaExpansion: input.allowSceneAreaExpansion === true
    });
    worldGrant = {
      contextId: worldContextId,
      completionId: `comp:${workId}`,
      runId: workId,
      epoch: 0,
      executionId: workId,
      scope: {
        scope: target.worldScope,
        scopeVersion: "terminal-osc7501"
      }
    };
  }

  const grant: ApplicationToolGrant = {
    token,
    canvasIds: [canvasId],
    nodeIds: [],
    tools,
    workId,
    subject: input.subject,
    ...(worldGrant ? { world: worldGrant } : {}),
    ...(target.groupScope ? { groupScope: target.groupScope } : {})
  };
  input.toolGrants.issue(grant, input.subject);

  return {
    mcp: {
      name: "woohaa3-canvas",
      url: internalModelMcpUrl({
        port: input.env.BACKEND_PORT ?? input.env.PORT ?? "5180",
        basePath: input.basePath
      }),
      bearerToken: token
    },
    lease: {
      workId,
      subject: input.subject,
      canvasId,
      ...(worldContextId ? { worldContextId } : {}),
      ...(scopeKey ? { scopeKey } : {})
    },
    target
  };
}

type MaterializedReferenceImage = {
  nodeId: string;
  title?: string;
  absolutePath: string;
  relativePath: string;
  width?: number;
  height?: number;
};

async function materializeReferenceImages(input: {
  canvas?: CanvasService | null;
  readMedia?: (storageKey: string, canvasId: string) => Promise<{ bytes: Uint8Array; contentType?: string }>;
  canvasId?: string;
  referenceNodeIds?: readonly string[];
  workspaceDir?: string;
}): Promise<MaterializedReferenceImage[]> {
  if (!input.canvasId || !input.referenceNodeIds?.length || !input.canvas?.sync || !input.readMedia || !input.workspaceDir) {
    return [];
  }
  const room = await input.canvas.sync.registry.resolve(input.canvasId).catch(() => null);
  const snapshot = room?.exportCanvas();
  if (!snapshot?.ok) return [];
  const canvas = snapshot.canvas;
  const refsDir = path.join(input.workspaceDir, "references");
  const results: MaterializedReferenceImage[] = [];
  for (const refNodeId of input.referenceNodeIds) {
    const node = canvas.document.nodes.find((entry) => entry.id === refNodeId && entry.type === "image");
    if (!node) continue;
    const nodeData = canvas.nodeData?.[refNodeId] as { title?: unknown; outputAssetId?: unknown } | undefined;
    const assetId = typeof nodeData?.outputAssetId === "string" ? nodeData.outputAssetId : undefined;
    const asset = assetId ? canvas.assets.find((item) => item.id === assetId && item.status === "ready" && item.mediaKind === "image") : undefined;
    const storageKey = typeof asset?.metadata?.storageKey === "string" ? asset.metadata.storageKey : undefined;
    if (!asset || !storageKey) continue;
    try {
      const image = await input.readMedia(storageKey, input.canvasId);
      const mimeType = readWorldCaptureImageType(image.bytes);
      const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
      const dimensions = mimeType ? readWorldCaptureImageDimensions(image.bytes, mimeType) : null;
      const safeId = refNodeId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "reference";
      const fileName = `${safeId}.${ext}`;
      mkdirSync(refsDir, { recursive: true });
      const absolutePath = path.join(refsDir, fileName);
      writeFileSync(absolutePath, image.bytes);
      const title = typeof nodeData?.title === "string" && nodeData.title.trim()
        ? nodeData.title.trim()
        : asset.title?.trim() || undefined;
      results.push({
        nodeId: refNodeId,
        ...(title ? { title } : {}),
        absolutePath,
        relativePath: `./references/${fileName}`,
        ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {})
      });
    } catch {
      // 单张参考图读取失败不阻塞终端启动；上层上下文仍保留节点信息。
    }
  }
  return results;
}

function parseCreate(body: unknown): CreateAgentTerminalRequest {
  if (!isRecord(body) || typeof body.toolId !== "string" || !TOOL_IDS.has(body.toolId)) {
    throw Object.assign(new Error("toolId 无效"), { code: "invalid" });
  }
  const command = Array.isArray(body.customCommand) ? body.customCommand.filter((part): part is string => typeof part === "string" && part.length > 0) : undefined;
  const customToolId = typeof body.customToolId === "string" && body.customToolId.trim().length > 0 ? body.customToolId.trim() : undefined;
  if (body.toolId === "custom" && (!command || command.length === 0) && !customToolId) {
    throw Object.assign(new Error("自定义工具必须提供 customCommand 或 customToolId"), { code: "invalid" });
  }
  const cols = body.cols === undefined ? undefined : Number(body.cols);
  const rows = body.rows === undefined ? undefined : Number(body.rows);
  if (cols !== undefined && (!Number.isInteger(cols) || cols < 20 || cols > 500)) {
    throw Object.assign(new Error("cols 超出 20..500"), { code: "invalid" });
  }
  if (rows !== undefined && (!Number.isInteger(rows) || rows < 5 || rows > 200)) {
    throw Object.assign(new Error("rows 超出 5..200"), { code: "invalid" });
  }
  const canvasId = typeof body.canvasId === "string" && body.canvasId.trim().length > 0 ? body.canvasId.trim() : undefined;
  const nodeId = typeof body.nodeId === "string" && body.nodeId.trim().length > 0 ? body.nodeId.trim() : undefined;
  const roleId = typeof body.roleId === "string" && body.roleId.trim().length > 0 ? body.roleId.trim() : undefined;
  const mode = typeof body.mode === "string" && AUTHORING_MODES.has(body.mode)
    ? (body.mode as CreateAgentTerminalRequest["mode"])
    : undefined;
  let worldScope: AssistantWorldScopeSelection | undefined;
  if (body.worldScope !== undefined) {
    const decoded = decodeAssistantWorldScope(body.worldScope);
    if (!decoded.ok) {
      throw Object.assign(new Error(decoded.message), { code: "invalid" });
    }
    worldScope = decoded.value;
  }
  const referenceNodeIds = Array.isArray(body.referenceNodeIds)
    ? Array.from(
        new Set(
          body.referenceNodeIds
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
        )
      ).slice(0, 8)
    : undefined;
  return {
    toolId: body.toolId as AgentCatalogToolId,
    ...(typeof body.title === "string" ? { title: body.title } : {}),
    ...(canvasId ? { canvasId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(mode ? { mode } : {}),
    ...(worldScope ? { worldScope } : {}),
    ...(typeof body.allowSceneAreaExpansion === "boolean" ? { allowSceneAreaExpansion: body.allowSceneAreaExpansion } : {}),
    ...(roleId ? { roleId } : {}),
    ...(customToolId ? { customToolId } : {}),
    ...(typeof body.serviceConnectionId === "string" ? { serviceConnectionId: body.serviceConnectionId } : {}),
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    ...(command && command.length > 0 ? { customCommand: command } : {}),
    ...(cols !== undefined ? { cols } : {}),
    ...(rows !== undefined ? { rows } : {}),
    ...(typeof body.initialContext === "string" ? { initialContext: body.initialContext } : {}),
    ...(typeof body.submitInitialContext === "boolean" ? { submitInitialContext: body.submitInitialContext } : {}),
    ...(referenceNodeIds && referenceNodeIds.length > 0 ? { referenceNodeIds } : {})
  };
}

export function createAgentTerminalHttpHandler(deps: AgentTerminalHttpDeps) {
  const env = deps.env ?? process.env;
  const basePath = deps.basePath ?? "/";
  const sessionLeases = new Map<string, IssuedTerminalLease>();

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const pathname = pathnameOf(req.url);
    const catalogCustom = pathname === "/api/agent-catalog/custom-tools" || pathname.startsWith("/api/agent-catalog/custom-tools/");
    const catalogOverride = pathname === "/api/agent-catalog/provider-override";
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`) && !catalogCustom && !catalogOverride) return false;

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = deps.originGuard(req);
      if (!origin.ok) {
        send(res, 403, { code: origin.code, message: origin.message });
        return true;
      }
    }

    try {
      if (catalogCustom || catalogOverride) return await handleCatalogMutation(pathname, method, req, res, deps);
      if (pathname === PREFIX && method === "GET") {
        const search = new URL(req.url ?? "/", "http://localhost").searchParams;
        const canvasId = search.get("canvasId")?.trim() || undefined;
        const nodeId = search.get("nodeId")?.trim() || undefined;
        const includeRaw = search.get("includeFinished")?.trim().toLowerCase();
        const includeFinished = includeRaw === "1" || includeRaw === "true"
          ? true
          : includeRaw === "0" || includeRaw === "false"
            ? false
            : undefined;
        const params = {
          ...(canvasId ? { canvasId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(includeFinished !== undefined ? { includeFinished } : {})
        };
        const listed = Object.keys(params).length > 0
          ? await deps.client.terminalList(params)
          : await deps.client.terminalList();
        send(res, 200, { sessions: listed.sessions });
        return true;
      }
      if (pathname === PREFIX && method === "POST") {
        const created = await createTerminal(req, res, deps, env, basePath, sessionLeases);
        return created;
      }
      const sessionId = sessionIdOf(pathname);
      if (!sessionId) {
        send(res, 404, { code: "not-found", message: "终端会话不存在" });
        return true;
      }
      const suffix = pathname.slice(`${PREFIX}/${encodeURIComponent(sessionId)}`.length) || pathname.slice(`${PREFIX}/${sessionId}`.length);
      if ((suffix === "" || suffix === "/") && method === "GET") {
        const got = await deps.client.terminalGet({ sessionId });
        send(res, 200, got);
        return true;
      }
      if (suffix === "/context" && method === "POST") {
        const body = await readJson(req);
        if (!isRecord(body) || typeof body.text !== "string") {
          send(res, 400, { code: "invalid", message: "缺少 text" });
          return true;
        }
        const result = await deps.client.terminalSendContext({
          sessionId,
          text: body.text,
          ...(typeof body.submit === "boolean" ? { submit: body.submit } : {})
        });
        send(res, 200, result);
        return true;
      }
      if (suffix === "/interrupt" && method === "POST") {
        send(res, 200, await deps.client.terminalInterrupt({ sessionId }));
        return true;
      }
      if ((suffix === "" || suffix === "/") && method === "DELETE") {
        const killed = await deps.client.terminalKill({ sessionId });
        const lease = sessionLeases.get(sessionId);
        unbindSessionWorldLease(sessionId);
        if (lease) {
          sessionLeases.delete(sessionId);
          await releaseGrantLease(deps, lease);
        }
        send(res, 200, killed);
        return true;
      }
      send(res, 404, { code: "not-found", message: "未知的终端路由" });
      return true;
    } catch (error) {
      send(res, statusFor(error), { code: error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "terminal-failed", message: messageOf(error) });
      return true;
    }
  };
}

async function handleCatalogMutation(
  pathname: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: AgentTerminalHttpDeps
): Promise<boolean> {
  if (pathname === "/api/agent-catalog/custom-tools" && method === "POST") {
    const body = await readJson(req);
    if (!isRecord(body) || typeof body.label !== "string" || !Array.isArray(body.command)) {
      send(res, 400, { code: "invalid", message: "自定义工具缺少 label 或 command" });
      return true;
    }
    const saved = deps.store.saveTool({
      ...(typeof body.id === "string" ? { id: body.id } : {}),
      label: body.label,
      command: body.command.filter((part): part is string => typeof part === "string"),
      ...(typeof body.description === "string" ? { description: body.description } : {})
    });
    send(res, 200, { tool: saved });
    return true;
  }
  const customMatch = /^\/api\/agent-catalog\/custom-tools\/([^/]+)$/.exec(pathname);
  if (customMatch && method === "DELETE") {
    const id = decodeURIComponent(customMatch[1]!);
    if (!deps.store.deleteTool(id)) {
      send(res, 404, { code: "not-found", message: "自定义工具不存在" });
      return true;
    }
    send(res, 200, { ok: true });
    return true;
  }
  if (pathname === "/api/agent-catalog/provider-override" && method === "POST") {
    const body = await readJson(req);
    if (!isRecord(body) || typeof body.serviceConnectionId !== "string") {
      send(res, 400, { code: "invalid", message: "缺少 serviceConnectionId" });
      return true;
    }
    const override = body.overrideToolId;
    if (override !== null && (typeof override !== "string" || !TOOL_IDS.has(override) || override === "custom")) {
      send(res, 400, { code: "invalid", message: "overrideToolId 无效" });
      return true;
    }
    deps.store.setOverride(body.serviceConnectionId, override as Exclude<AgentCatalogToolId, "custom"> | null);
    send(res, 200, { ok: true });
    return true;
  }
  send(res, 404, { code: "not-found", message: "未知的目录路由" });
  return true;
}

async function createTerminal(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AgentTerminalHttpDeps,
  env: Record<string, string | undefined>,
  basePath: string,
  sessionLeases: Map<string, IssuedTerminalLease>
): Promise<boolean> {
  const request = parseCreate(await readJson(req));
  let resolvedCommand = request.customCommand;
  let resolvedTitle = request.title?.trim() || undefined;
  if (request.toolId === "custom" && request.customToolId && (!resolvedCommand || resolvedCommand.length === 0)) {
    const saved = deps.store.getTool(request.customToolId);
    if (!saved) {
      throw Object.assign(new Error(`自定义工具不存在: ${request.customToolId}`), { code: "not-found" });
    }
    resolvedCommand = saved.command;
    if (!resolvedTitle) resolvedTitle = saved.label;
  }
  const actor = request.serviceConnectionId || request.canvasId ? await deps.actorFor(req) : null;
  let provider: Awaited<ReturnType<typeof resolveTerminalProviderCredential>> | null = null;
  if (request.serviceConnectionId) {
    if (!deps.registry) {
      send(res, 503, { code: "unavailable", message: "服务连接未装配" });
      return true;
    }
    provider = await resolveTerminalProviderCredential(deps.registry, actor!, request.serviceConnectionId, request.model);
  }
  const mcpIssued = await mcpInjectionForCanvas({
    canvasId: request.canvasId,
    nodeId: request.nodeId,
    mode: request.mode,
    worldScope: request.worldScope,
    allowSceneAreaExpansion: request.allowSceneAreaExpansion,
    env,
    basePath,
    toolCatalog: deps.toolCatalog,
    toolGrants: deps.toolGrants,
    canvas: deps.canvas,
    subject: actor?.owner ?? "dev-admin"
  });
  let resolvedCwd: string | undefined;
  if (request.canvasId && deps.canvasWorkspaces) {
    try {
      const workspaceDir = (await deps.canvasWorkspaces.location({
        owner: actor?.owner ?? "dev-admin",
        canvasId: request.canvasId
      })).trim();
      if (workspaceDir) {
        mkdirSync(workspaceDir, { recursive: true });
        resolvedCwd = workspaceDir;
      }
    } catch {
      // 非桌面或未配置画布工作区根目录时由 woohaa3-cli 落至 <state_dir>/canvas-workspaces/<canvasId>
    }
  }
  const materializedReferences = await materializeReferenceImages({
    canvas: deps.canvas,
    readMedia: deps.readMedia,
    canvasId: request.canvasId,
    referenceNodeIds: request.referenceNodeIds,
    workspaceDir: resolvedCwd
  });
  const baseInitial = request.initialContext?.trim() ? request.initialContext : undefined;
  const rawInitial = materializedReferences.length > 0
    ? [
        baseInitial,
        [
          "参考图片已落盘到当前工作区（可直接读取查看，请据此还原主体、比例、构图及画幅）：",
          ...materializedReferences.map((item) => {
            const label = item.title ? ` "${item.title}"` : "";
            const dims = item.width && item.height ? `，画幅 ${item.width}x${item.height}` : "";
            return `- 节点 ${item.nodeId}${label}: ${item.absolutePath}（工作区相对路径: ${item.relativePath}${dims}）`;
          })
        ].join("\n")
      ].filter(Boolean).join("\n\n")
    : baseInitial;
  const initialPrompt = rawInitial && mcpIssued
    ? buildTerminalRoleGuidance({
      agentRoles: deps.agentRoles,
      roleId: request.roleId,
      target: mcpIssued.target,
      canvasId: request.canvasId,
      nodeId: request.nodeId,
      allowSceneAreaExpansion: request.allowSceneAreaExpansion,
      userPrompt: rawInitial
    })
    : rawInitial;
  let vaultHasCredential = false;
  if (provider && deps.client.credentialsGet) {
    try {
      const checked = await deps.client.credentialsGet({ id: provider.serviceConnectionId });
      vaultHasCredential = checked?.credential?.credentialConfigured === true;
    } catch {
      vaultHasCredential = false;
    }
  }
  let session: Record<string, unknown>;
  try {
    session = await deps.client.terminalCreate({
      toolId: request.toolId,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(request.cols !== undefined ? { cols: request.cols } : {}),
      ...(request.rows !== undefined ? { rows: request.rows } : {}),
      ...(resolvedCommand ? { command: resolvedCommand } : {}),
      ...(request.canvasId ? { canvasId: request.canvasId } : {}),
      ...(request.nodeId ? { nodeId: request.nodeId } : {}),
      ...(request.serviceConnectionId ? { serviceConnectionId: request.serviceConnectionId } : {}),
      ...(provider?.model || request.model ? { model: provider?.model ?? request.model } : {}),
      ...(initialPrompt ? { initialPrompt, submitInitialPrompt: request.submitInitialContext ?? true } : {}),
      ...(mcpIssued ? { mcp: mcpIssued.mcp } : {}),
      ...(provider ? {
        providerInjection: {
          credentialId: provider.serviceConnectionId,
          serviceConnectionId: provider.serviceConnectionId,
          wireApi: provider.wireApi,
          baseUrl: provider.baseUrl,
          // 金库已持有加密凭据时不再经 IPC 透传明文 apiKey，由 woohaa3-cli 进程内直接解封。
          ...(!vaultHasCredential ? { apiKey: provider.apiKey } : {}),
          ...(provider.model ? { model: provider.model } : {})
        }
      } : {}),
      enableOsc7501Hook: true
    });
  } catch (error) {
    if (mcpIssued) {
      await releaseGrantLease(deps, mcpIssued.lease);
    }
    throw error;
  }
  if (mcpIssued && typeof session.sessionId === "string") {
    sessionLeases.set(session.sessionId, mcpIssued.lease);
    bindSessionWorldLease(session.sessionId, {
      workId: mcpIssued.lease.workId,
      canvasId: mcpIssued.lease.canvasId,
      subject: mcpIssued.lease.subject,
      ...(mcpIssued.lease.worldContextId ? { worldContextId: mcpIssued.lease.worldContextId } : {})
    });
  }
  send(res, 201, { session });
  return true;
}
