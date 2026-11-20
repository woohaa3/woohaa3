import { createHash } from "node:crypto";
import type { ApplicationBackendExtensionDefinition, ApplicationExtensionExecutorFacade, ExtensionExecutorOutcome } from "@woohaa3/contracts";
import type { HostRuntimeOptions } from "./agent-runtime-adapter.js";
import {
  createUnifiedExecutorClient,
  followUnifiedTurn,
  type UnifiedTurnView
} from "./executor-backend.js";

/**
 * 扩展执行器运行时绑定（change: 2026-11-07-add-pluggable-agent-roles；
 * detach/cancel change: 2026-11-10-split-agent-runtime-lifecycle，任务 4.1/4.2；
 * 单轨切换至原生 `woohaa3-cli` change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli，任务 5.1/6.3）。
 */
export type ExecutorDisposeReason = "shutdown" | "reload" | "disable" | "upgrade" | "uninstall";

function toExecutorOutcome(view: UnifiedTurnView): ExtensionExecutorOutcome {
  if (view.status === "succeeded" || view.status === "failed" || view.status === "cancelled") {
    return {
      status: view.status,
      ...(view.result !== undefined ? { result: view.result } : {}),
      ...(view.error ? { error: view.error } : {})
    } as ExtensionExecutorOutcome;
  }
  return {
    status: "failed",
    error: view.error ?? { code: "result-unconfirmed", message: "执行器无法证明该回合终态" }
  };
}

export function createExtensionExecutorRuntime(options: HostRuntimeOptions | undefined) {
  const bindings = new Map<string, { options: HostRuntimeOptions; dispose(reason?: ExecutorDisposeReason): Promise<void> }>();
  const key = (id: string, version: number) => JSON.stringify([id, version]);
  return {
    optionsFor(id: string, version: number, executor: string): HostRuntimeOptions | undefined {
      const binding = bindings.get(key(id, version));
      if (!binding) return undefined;
      return {
        ...binding.options,
        executor,
        get mcpEndpoint() { return options?.mcpEndpoint ?? binding.options.mcpEndpoint; }
      };
    },
    async activate(definition: ApplicationBackendExtensionDefinition, version: number): Promise<{ service: ApplicationExtensionExecutorFacade; dispose(reason?: ExecutorDisposeReason): Promise<void> } | undefined> {
      /**
       * 宿主没配独立执行器：**不阻断扩展激活**，只让执行器能力缺席。
       *
       * 拥有 `agent-connection-provider` / Agent 执行需求的扩展通常还有不依赖执行器的能力
       * （连接发现、目录投影）。语义与 `services.executor` 缺省一致：扩展照常激活，需要执行器的
       * 那条路径在真正调用时按「宿主不支持」失败，而不是让整个插件消失。
       */
      if (!options?.hostCalls) return undefined;
      const client = createUnifiedExecutorClient({ ...options, backend: "cli" });
      let disposed = false;
      let detached = false;
      const controllers = new Set<AbortController>();
      const turnControllers = new Map<string, Set<AbortController>>();
      const running = new Set<Promise<unknown>>();
      const ensure = async () => {
        if (disposed) throw new Error("Executor extension is disabled");
      };
      const binding = {
        options: {
          ...options,
          backend: "cli" as const,
          executor: "",
          ensure,
          get mcpEndpoint() { return options.mcpEndpoint; }
        },
        async dispose(reason: ExecutorDisposeReason = "disable") {
          const graceful = reason === "shutdown" || reason === "reload";
          if (graceful) {
            // detach：拒绝新回合，保留 daemon 在途回合；宿主退出后由下一宿主接管。
            detached = true;
            if (bindings.get(key(definition.extensionId, version)) === binding) bindings.delete(key(definition.extensionId, version));
            return;
          }
          disposed = true;
          detached = false;
          if (bindings.get(key(definition.extensionId, version)) === binding) bindings.delete(key(definition.extensionId, version));
          for (const controller of controllers) controller.abort();
          await Promise.allSettled([...running]);
        }
      };
      bindings.set(key(definition.extensionId, version), binding);
      const turnIdFor = (input: { executor: string; owner: string; requestId: string }) => createHash("sha256").update(JSON.stringify([definition.extensionId, input.executor, input.owner, input.requestId])).digest("hex");
      const check = (executor: string) => {
        if (disposed) throw new Error("Executor extension is disabled");
        if (!executor || !executor.trim()) throw new Error("Executor id is required");
      };
      const service: ApplicationExtensionExecutorFacade = {
        async query(input) {
          check(input.executor);
          const view = await client.queryTurn(turnIdFor(input));
          if (!view || view.status === "queued" || view.status === "running" || view.status === "materializing") return null;
          return toExecutorOutcome(view);
        },
        async cancel(input) {
          check(input.executor);
          const turnId = turnIdFor(input);
          for (const controller of turnControllers.get(turnId) ?? []) controller.abort();
          await client.cancelTurn(turnId);
          await client.drainTurn(turnId);
        },
        run(input) {
          const resuming = input.since !== undefined;
          const operation = (async (): Promise<ExtensionExecutorOutcome> => {
            if (disposed) throw new Error("Executor extension is disabled");
            if (!resuming && detached) throw new Error("Executor extension is detached");
            if (!input.executor || !input.executor.trim()) throw new Error("Executor id is required");
            if (!input.prepared) throw new Error("Executor requires a prepared role turn");
            const controller = new AbortController();
            controllers.add(controller);
            const abort = () => controller.abort();
            input.signal?.addEventListener("abort", abort, { once: true });
            if (input.signal?.aborted) abort();
            const turnId = turnIdFor(input);
            const activeControllers = turnControllers.get(turnId) ?? new Set<AbortController>();
            activeControllers.add(controller);
            turnControllers.set(turnId, activeControllers);
            const lease = options.hostCalls!.registerCall(async (method, params) => {
              if (disposed || controller.signal.aborted || !input.hostCall) throw new Error("Executor host lease is revoked");
              const result = await input.hostCall(method, params);
              if (disposed || controller.signal.aborted) throw new Error("Executor host lease is revoked");
              return result;
            }, {
              turnId,
              requestId: input.requestId,
              owner: input.owner,
              methods: input.hostMethods ?? [],
              exp: 0
            });
            let submitted = false;
            const cancel = () => { void client.cancelTurn(turnId).catch(() => undefined); };
            controller.signal.addEventListener("abort", cancel, { once: true });
            try {
              if (controller.signal.aborted) return { status: "cancelled" };
              await ensure();
              if (controller.signal.aborted || disposed) return { status: "cancelled" };
              if (resuming) {
                const existing = await client.queryTurn(turnId).catch(() => null);
                if (existing) {
                  await client.adoptTurn({
                    turnId,
                    ownerId: options.workspaceKey,
                    requestId: input.requestId,
                    owner: input.owner
                  }).catch(() => undefined);
                  submitted = true;
                }
              }
              if (!submitted) {
                await client.runTurn({
                  turnId,
                  requestId: input.requestId,
                  owner: input.owner,
                  kind: "agent",
                  executor: input.executor,
                  prepared: input.prepared,
                  payload: input.payload,
                  host: { ...options.bridge, leaseId: lease.leaseId }
                });
                submitted = true;
              }
              if (controller.signal.aborted) cancel();
              // 旧回合没有 cursor 时从当前 journal 头开始，跳过历史重放。
              const since = typeof input.since === "number" ? input.since : input.since === "head" ? (await client.turnEvents(turnId, 0)).cursor : 0;
              await followUnifiedTurn(client, turnId, {
                intervalMs: 50,
                since,
                onEvent: event => input.onEvent?.(event, event.cursor)
              });
              await client.drainTurn(turnId);
              const view = await client.queryTurn(turnId);
              if (!view) throw new Error("Executor did not return a terminal view");
              return toExecutorOutcome(view);
            } catch (error) {
              if (submitted) await client.cancelTurn(turnId).catch(() => undefined);
              throw error;
            } finally {
              try { if (submitted) await client.drainTurn(turnId); }
              finally {
                lease.release();
                controller.signal.removeEventListener("abort", cancel);
                input.signal?.removeEventListener("abort", abort);
                controllers.delete(controller);
                activeControllers.delete(controller);
                if (!activeControllers.size) turnControllers.delete(turnId);
              }
            }
          })();
          running.add(operation);
          void operation.finally(() => running.delete(operation)).catch(() => undefined);
          return operation;
        }
      };
      return { service, dispose: (reason?: ExecutorDisposeReason) => binding.dispose(reason) };
    }
  };
}
