/**
 * 把终端 HTTP / WebSocket 与目录聚合挂到宿主网关。
 *
 * 顺序 44 落在日志导出之后、MCP 安装之前。application 的宽前缀只认 `/api/extensions`。
 */
import type { IncomingMessage } from "node:http";
import type { ServiceConnectionActor, ServiceConnectionRegistry } from "@woohaa3/application-service";
import { devPrincipalIdFromEnv } from "../host/base/access.js";
import type { AccessService, GatewayService } from "../host/context.js";
import type { OriginGuardResult } from "../http/origin-guard.js";
import { createAgentCatalogHandler } from "../api/agent-catalog-api.js";
import { createAgentRuntimeClient, type AgentRuntimeClient } from "./client.js";
import { createAgentTerminalHttpHandler, type AgentTerminalHttpDeps } from "./http.js";
import {
  configureTerminalWorldLeaseDeps,
  handleTerminalOsc7501Lifecycle,
  markTerminalWorkStopped,
  registerTerminalWorldContext,
  restoreLiveSessionWorldBindings,
  settleTerminalActiveRoundLease,
  unbindSessionWorldLease,
  unregisterTerminalWorldContext
} from "./lease-stop-registry.js";
import { createAgentTerminalStore, type AgentTerminalStore } from "./store.js";
import { createAgentTerminalUpgradeHandler } from "./ws.js";
import type { SettingsService } from "../settings/settings-service.js";
import { startCliCredentialSync } from "../credentials/cli-credential-bridge.js";

export const AGENT_TERMINAL_ROUTE_ORDER = 44;

export type MountAgentTerminalsDeps = {
  gateway: GatewayService;
  env: Record<string, string | undefined>;
  basePath: string;
  originGuard: (req: IncomingMessage) => OriginGuardResult;
  access: Pick<AccessService, "runtime" | "authenticator">;
  registry?: (AgentTerminalHttpDeps["registry"] & Pick<ServiceConnectionRegistry, "list">) | null;
  agentRoles?: AgentTerminalHttpDeps["agentRoles"];
  toolCatalog?: () => readonly string[];
  toolGrants?: AgentTerminalHttpDeps["toolGrants"];
  canvas?: AgentTerminalHttpDeps["canvas"];
  canvasWorkspaces?: AgentTerminalHttpDeps["canvasWorkspaces"];
  readMedia?: AgentTerminalHttpDeps["readMedia"];
  settings?: SettingsService | null;
  client?: AgentRuntimeClient;
  store?: AgentTerminalStore;
};

export async function actorForAgentTerminals(
  req: IncomingMessage,
  access: Pick<AccessService, "runtime" | "authenticator">,
  env: Record<string, string | undefined>
): Promise<ServiceConnectionActor> {
  if (!access.runtime.enabled) {
    return { owner: devPrincipalIdFromEnv(env), administrator: true, canUseSite: true };
  }
  const principal = await access.authenticator(req, "http");
  if (!principal?.subject) throw Object.assign(new Error("需要已认证用户"), { code: "unauthorized" });
  return { owner: principal.subject, administrator: false, canUseSite: true };
}

export function mountAgentTerminals(deps: MountAgentTerminalsDeps): () => void {
  const client = deps.client ?? createAgentRuntimeClient(deps.env);
  const store = deps.store ?? createAgentTerminalStore({ env: deps.env });
  configureTerminalWorldLeaseDeps({ client, canvas: deps.canvas ?? null });
  const actorFor = (req: IncomingMessage) => actorForAgentTerminals(req, deps.access, deps.env);
  const shared = {
    client,
    store,
    registry: deps.registry,
    agentRoles: deps.agentRoles,
    actorFor,
    originGuard: deps.originGuard,
    env: deps.env,
    basePath: deps.basePath,
    toolCatalog: deps.toolCatalog,
    toolGrants: deps.toolGrants,
    canvas: deps.canvas,
    canvasWorkspaces: deps.canvasWorkspaces,
    readMedia: deps.readMedia
  };
  // 恢复重启前仍在存活的终端世界作用域绑定，并结算旧后端进程遗留的未完成回合 SQLite 空间锁，
  // 确保重启后画布可正常拖动且新回合不会因旧进程残留 `:round:` 锁触发 lease-conflict。
  const terminalCanvasIds = new Set<string>();
  for (const grant of deps.toolGrants?.list?.() ?? []) {
    if (!grant.workId.startsWith("agent-terminal:")) continue;
    const canvasId = grant.canvasIds[0];
    if (!canvasId) continue;
    terminalCanvasIds.add(canvasId);
    if (grant.world) {
      const worldScope = grant.world.scope.scope;
      if (worldScope.kind === "scene-area" || worldScope.kind === "world-camera") {
        registerTerminalWorldContext(grant.world.contextId, {
          canvasId,
          workId: grant.workId,
          subject: grant.subject ?? "dev-admin",
          scope: worldScope,
          allowSceneAreaExpansion: false
        });
      }
    }
    if (deps.canvas?.assistantWorld) {
      markTerminalWorkStopped(grant.workId);
      void deps.canvas.assistantWorld.settleRun({
        canvasId,
        runId: grant.workId,
        status: "succeeded",
        evidence: { kind: "agent-terminal-stopped", workId: grant.workId, canvasId }
      }).catch(() => undefined);
    }
  }
  if (deps.canvas?.assistantWorld) {
    const world = deps.canvas.assistantWorld;
    for (const canvasId of terminalCanvasIds) {
      void world.recover({ canvasId }).then(async (recovered) => {
        if (!recovered.ok) return;
        for (const run of recovered.runs) {
          if (!run.runId.startsWith("agent-terminal:")) continue;
          markTerminalWorkStopped(run.runId);
          await world.settleRun({
            canvasId,
            runId: run.runId,
            status: "cancelled",
            evidence: { kind: "agent-terminal-stopped", workId: run.runId, canvasId }
          }).catch(() => undefined);
        }
      }).catch(() => undefined);
    }
  }
  // 宿主重启后将仍存活的 daemon 终端 sessionId 重新绑定到恢复出来的世界上下文，确保 OSC 7501 监听不断链。
  void restoreLiveSessionWorldBindings({ client, canvas: deps.canvas ?? null });
  const disposeCredentialSync =
    client.credentialsImportLegacy && client.credentialsSave
      ? startCliCredentialSync({
        settings: deps.settings ?? null,
        registry: deps.registry ?? null,
        actor: { owner: devPrincipalIdFromEnv(deps.env), administrator: true, canUseSite: true },
        client: {
          credentialsImportLegacy: client.credentialsImportLegacy.bind(client),
          credentialsSave: client.credentialsSave.bind(client)
        }
      })
      : () => undefined;

  const unrouteCatalog = deps.gateway.route(AGENT_TERMINAL_ROUTE_ORDER, createAgentCatalogHandler(shared));
  const unrouteHttp = deps.gateway.route(AGENT_TERMINAL_ROUTE_ORDER, createAgentTerminalHttpHandler(shared));
  const unrouteUpgrade = deps.gateway.upgrade(createAgentTerminalUpgradeHandler({
    client,
    originGuard: deps.originGuard,
    onSessionLifecycle: ({ sessionId, state, status }) => {
      // 完全由 CLI 上报的 OSC 7501 状态迁移（working/done/error/idle）与进程退出（finished）驱动解锁。
      void (async () => {
        await handleTerminalOsc7501Lifecycle({ sessionId, state, status }, deps.canvas?.assistantWorld);
        if (state !== "finished") return;
        const bound = unbindSessionWorldLease(sessionId);
        if (!bound) return;
        if (bound.worldContextId) {
          await settleTerminalActiveRoundLease(bound.worldContextId, "succeeded", deps.canvas?.assistantWorld);
          unregisterTerminalWorldContext(bound.worldContextId);
        }
        deps.toolGrants?.revoke?.(bound.workId, bound.subject);
        if (deps.canvas?.assistantWorld) {
          markTerminalWorkStopped(bound.workId);
          await deps.canvas.assistantWorld.settleRun({
            canvasId: bound.canvasId,
            runId: bound.workId,
            status: status?.state === "error" ? "failed" : "succeeded",
            evidence: { kind: "agent-terminal-stopped", workId: bound.workId, canvasId: bound.canvasId }
          }).catch(() => undefined);
        }
      })();
    }
  }));
  return () => {
    disposeCredentialSync();
    unrouteCatalog();
    unrouteHttp();
    unrouteUpgrade();
  };
}
