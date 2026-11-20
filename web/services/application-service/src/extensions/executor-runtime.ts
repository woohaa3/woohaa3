import { createHash, randomUUID } from "node:crypto";
import type { ApplicationBackendExtensionDefinition, ApplicationExtensionExecutorFacade, ExtensionExecutorOutcome } from "@woohaa3/contracts";
import type { HostRuntimeOptions } from "./agent-runtime-adapter.js";
import {
  createUnifiedExecutorClient,
  followUnifiedTurn,
  resolveExecutorBackend,
  type UnifiedTurnView
} from "./executor-backend.js";

/**
 * 扩展执行器运行时绑定（change: 2026-11-07-add-pluggable-agent-roles；
 * detach/cancel change: 2026-11-10-split-agent-runtime-lifecycle，任务 4.1/4.2；
 * 双轨灰度接入 change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli，任务 4.1）。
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
  const bindings = new Map<string, { options: HostRuntimeOptions; isCli: boolean; dispose(reason?: ExecutorDisposeReason): Promise<void> }>();
  const key = (id: string, version: number) => JSON.stringify([id, version]);
  return {
    optionsFor(id: string, version: number, executor: string): HostRuntimeOptions | undefined {
      const binding = bindings.get(key(id, version));
      if (!binding) return undefined;
      return {
        ...binding.options,
        executor: binding.isCli ? executor : `${binding.options.executor}/${executor}`,
        get mcpEndpoint() { return options?.mcpEndpoint ?? binding.options.mcpEndpoint; }
      };
    },
    async activate(definition: ApplicationBackendExtensionDefinition, version: number): Promise<{ service: ApplicationExtensionExecutorFacade; dispose(reason?: ExecutorDisposeReason): Promise<void> } | undefined> {
      if (!definition.executors?.length) return undefined;
      /**
       * 宿主没配独立执行器：**不阻断扩展激活**，只让执行器能力缺席。
       *
       * 声明 `executors` 的扩展通常还有不依赖执行器的能力——最典型的是
       * `agent-connection-provider`（连接发现、目录投影）。此前这里直接抛错，
       * 整个扩展被回滚，于是 `/connections` 里只剩没有执行器的 `remote-server`，
       * 文本节点与导演台看不到任何 Provider 语言模型（线上实测 sdk-agent /
       * local-agent / oauth-agent 三个同时 `activation-failed`）。
       *
       * 语义与 `services.executor` 缺省一致：扩展照常激活，需要执行器的那条路径
       * 在真正调用时按「宿主不支持」失败，而不是让整个插件消失。
       */
      if (!options?.hostCalls) return undefined;
      const backend = options.backend ?? resolveExecutorBackend();
      const isCli = backend === "cli";
      const client = createUnifiedExecutorClient({ ...options, backend });
      const registrationId = `${definition.extensionId}:${version}:${randomUUID()}`;
      const ids = new Set(definition.executors.map(item => item.id));
      let disposed = false;
      let detached = false;
      const controllers = new Set<AbortController>();
      const turnControllers = new Map<string, Set<AbortController>>();
      const running = new Set<Promise<unknown>>();
      const ensure = async () => {
        if (disposed) throw new Error("Executor extension is disabled");
        // `cli` 模式下原生引擎内置在 `woohaa3-cli` 中，不再动态注册 `dist/executor.js`。
        if (isCli) return;
        await client.call("executor.register", { registrationId, modules: definition.executors });
      };
      await ensure();
      const binding = {
        isCli,
        options: {
          ...options,
          backend,
          executor: isCli ? "" : registrationId,
          ensure,
          get mcpEndpoint() { return options.mcpEndpoint; }
        },
        async dispose(reason: ExecutorDisposeReason = "disable") {
          const graceful = reason === "shutdown" || reason === "reload";
          if (graceful) {
            // detach：拒绝新回合，保留 daemon 在途回合；宿主退出后由下一宿主接管。
            detached = true;
            if (bindings.get(key(definition.extensionId, version)) === binding) bindings.delete(key(definition.extensionId, version));
            if (!isCli) {
              await client.detach({ registrationId }).catch(() => undefined);
            }
            return;
          }
          disposed = true;
          detached = false;
          if (bindings.get(key(definition.extensionId, version)) === binding) bindings.delete(key(definition.extensionId, version));
          for (const controller of controllers) controller.abort();
          await Promise.allSettled([...running]);
          if (!isCli) {
            await client.call("executor.unregister", { registrationId });
          }
        }
      };
      bindings.set(key(definition.extensionId, version), binding);
      const turnIdFor = (input: { executor: string; owner: string; requestId: string }) => createHash("sha256").update(JSON.stringify([definition.extensionId, input.executor, input.owner, input.requestId])).digest("hex");
      const check = (executor: string) => { if (disposed || !ids.has(executor)) throw new Error("Executor is not declared by this extension"); };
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
            if (disposed || (!resuming && detached) || !ids.has(input.executor)) throw new Error("Executor is not declared by this extension");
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
              if (isCli && resuming) {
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
                  executor: isCli ? input.executor : `${registrationId}/${input.executor}`,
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
