import { describe, expect, it, vi } from "vitest";
import type { AgentAdapterRunInput, ApplicationExtensionExecutorFacade } from "@woohaa3/contracts";
import type { ConnectionMetadataRecord, ConnectionService } from "@woohaa3/agent-connections";
import { buildTestPreparedTurn } from "@woohaa3/test-fixtures-agent-role-turns";
import { findSdkAgentAdapter } from "../shared.js";
import {
  CLI_SDK_HOST_METHODS,
  createSdkAgentConversationAdapter,
  resolveSdkEngineSpec
} from "./execution-client.js";

describe("SDK Agent CLI executor backend", () => {
  describe("resolveSdkEngineSpec", () => {
    it("maps native SDK engines correctly", () => {
      expect(resolveSdkEngineSpec("codex-agent-sdk")).toEqual({ engine: "codex" });
      expect(resolveSdkEngineSpec("claude-agent-sdk")).toEqual({ engine: "claude" });
      expect(resolveSdkEngineSpec("anthropic-messages")).toEqual({ engine: "claude" });
      expect(resolveSdkEngineSpec("dsh-agent-sdk")).toEqual({ engine: "dsh" });
      expect(resolveSdkEngineSpec("dsh")).toEqual({ engine: "dsh" });
    });

    it("maps remote-http engines correctly with protocol and deadlineMs: 0", () => {
      expect(resolveSdkEngineSpec("gemini-agent-adk")).toEqual({
        engine: "remote-http",
        protocol: "gemini",
        deadlineMs: 0
      });
      expect(resolveSdkEngineSpec("openai-responses")).toEqual({
        engine: "remote-http",
        protocol: "openai-responses",
        deadlineMs: 0
      });
      expect(resolveSdkEngineSpec("compat-chat")).toEqual({
        engine: "remote-http",
        protocol: "openai-chat",
        deadlineMs: 0
      });
    });
  });

  describe("turn.run submission in cli mode", () => {
    it("submits native engine spec, Whitelist methods, zero plaintext credentials, and handles host callbacks", async () => {
      const record: ConnectionMetadataRecord = {
        owner: "owner-1",
        connectionId: "conn-sdk-1",
        adapterId: "codex-agent-sdk",
        name: "Codex SDK",
        runCategory: "agent-sdk",
        authMode: "api-key",
        configRevision: 1,
        credentialEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
        updatedAt: "2026-11-20T00:00:00.000Z"
      };

      const service = {
        get: vi.fn(async () => record),
        readCredential: vi.fn(async () => ({ apiKey: "sk-super-secret-key" })),
        resolveNativeBinding: vi.fn(async () => ({ nativeId: "native-1", credentialEpoch: 1 })),
        setNativeBinding: vi.fn(async () => ({ ok: true as const, value: record })),
        setRuntimeProbe: vi.fn(async () => undefined),
        setStatus: vi.fn(async () => ({ ok: true as const, value: record }))
      } as unknown as ConnectionService;

      const tools = {
        issue: vi.fn(async () => ({
          token: "grant-token",
          canvasIds: ["canvas-1"],
          nodeIds: ["node-1"],
          tools: ["canvas_op"],
          workId: "req-1"
        })),
        revoke: vi.fn()
      };

      const authoring = {
        readNode: vi.fn(async () => ({ id: "node-1" } as any))
      };

      let capturedRequest: any;
      const executor: ApplicationExtensionExecutorFacade = {
        query: vi.fn(),
        cancel: vi.fn(),
        run: vi.fn(async (request) => {
          capturedRequest = request;

          // 1. Verify hostMethods whitelist
          expect(request.hostMethods).toEqual(CLI_SDK_HOST_METHODS);

          // 2. Verify Host Bridge callbacks
          // connection.credential
          const cred = await request.hostCall!("connection.credential", []);
          expect(cred).toEqual({ apiKey: "sk-super-secret-key" });

          // connection.native.get
          const nativeGet = await request.hostCall!("connection.native.get", []);
          expect(nativeGet).toEqual({ nativeId: "native-1", credentialEpoch: 1 });

          // connection.native.set
          await request.hostCall!("connection.native.set", [{ threadId: "thread-xyz" }]);
          expect(service.setNativeBinding).toHaveBeenCalled();

          // connection.probe
          await request.hostCall!("connection.probe", ["ready", { ok: true }]);
          expect(service.setRuntimeProbe).toHaveBeenCalled();

          // connection.status
          await request.hostCall!("connection.status", [{ credential: { state: "ready" } }]);
          expect(service.setStatus).toHaveBeenCalled();

          // tools.issue
          const grant = await request.hostCall!("tools.issue", []);
          expect(grant).toEqual(expect.objectContaining({ token: "grant-token" }));

          // tools.revoke
          await request.hostCall!("tools.revoke", []);
          expect(tools.revoke).toHaveBeenCalledWith("req-1", { subject: "owner-1", authLevel: "authenticated" });

          // authoring.read
          const node = await request.hostCall!("authoring.read", []);
          expect(node).toEqual({ id: "node-1" });

          // unknown method throws
          await expect(request.hostCall!("forbidden.action", [])).rejects.toThrow("Unknown SDK host method");

          return {
            status: "succeeded" as const,
            result: {
              outcome: {
                status: "succeeded",
                assistantText: "SDK run finished"
              }
            }
          };
        })
      };

      const adapter = createSdkAgentConversationAdapter(findSdkAgentAdapter("codex-agent-sdk")!, {
        env: { WOOHAA3_EXECUTOR_BACKEND: "cli" },
        service,
        tools,
        authoring,
        executor,
        allowHttp: false
      });

      const prepared = buildTestPreparedTurn({
        requestId: "req-1",
        target: { canvasId: "canvas-1", nodeId: "node-1", mode: "model3d" },
        prompt: "Run codex prompt",
        tools: ["canvas_op"]
      });

      const input: AgentAdapterRunInput = {
        owner: "owner-1",
        conversationId: "conv-1",
        canvasId: "canvas-1",
        requestId: "req-1",
        turnId: "turn-1",
        connection: {
          connectionId: "conn-sdk-1",
          adapterId: "codex-agent-sdk",
          configRevision: 1,
          credentialEpoch: 1
        },
        history: [],
        intent: {
          action: "modify",
          canvasId: "canvas-1",
          nodeId: "node-1",
          mode: "model3d",
          prompt: "Run codex prompt",
          model: "gpt-5-codex"
        },
        prepared,
        signal: new AbortController().signal,
        emit: vi.fn()
      };

      const outcome = await adapter.run(input);
      expect(outcome).toMatchObject({
        status: "succeeded",
        assistantText: "SDK run finished"
      });

      // Standardized turn.run payload checks
      expect(capturedRequest.executor).toBe("sdk-agent");
      expect(capturedRequest.payload).toMatchObject({
        engine: "codex",
        connectionId: "conn-sdk-1",
        credentialEpoch: 1,
        model: "gpt-5-codex"
      });

      // Zero plaintext credentials leaked in payload
      const serialized = JSON.stringify(capturedRequest.payload);
      expect(serialized).not.toContain("sk-super-secret-key");
      expect(serialized).not.toContain("apiKey");
      expect(serialized).not.toContain("password");
    });

    it("submits remote-http engine spec for gemini-agent-adk", async () => {
      const record: ConnectionMetadataRecord = {
        owner: "owner-1",
        connectionId: "conn-gemini",
        adapterId: "gemini-agent-adk",
        name: "Gemini",
        runCategory: "agent-sdk",
        authMode: "api-key",
        configRevision: 1,
        credentialEpoch: 1,
        createdAt: "2026-11-20T00:00:00.000Z",
        updatedAt: "2026-11-20T00:00:00.000Z"
      };

      const service = {
        get: vi.fn(async () => record),
        readCredential: vi.fn(async () => ({ apiKey: "gemini-key" }))
      } as unknown as ConnectionService;

      let capturedPayload: any;
      const executor: ApplicationExtensionExecutorFacade = {
        query: vi.fn(),
        cancel: vi.fn(),
        run: vi.fn(async (request) => {
          capturedPayload = request.payload;
          return {
            status: "succeeded" as const,
            result: { outcome: { status: "succeeded", assistantText: "Gemini reply" } }
          };
        })
      };

      const adapter = createSdkAgentConversationAdapter(findSdkAgentAdapter("gemini-agent-adk")!, {
        env: { WOOHAA3_EXECUTOR_BACKEND: "cli" },
        service,
        executor,
        allowHttp: false
      });

      const prepared = buildTestPreparedTurn({
        requestId: "req-gemini",
        target: { canvasId: "canvas-1", mode: "world" },
        prompt: "Gemini prompt",
        tools: []
      });

      await adapter.run({
        owner: "owner-1",
        conversationId: "conv-1",
        canvasId: "canvas-1",
        requestId: "req-gemini",
        turnId: "turn-gemini",
        connection: {
          connectionId: "conn-gemini",
          adapterId: "gemini-agent-adk",
          configRevision: 1,
          credentialEpoch: 1
        },
        history: [],
        intent: { action: "discuss", canvasId: "canvas-1", mode: "world", prompt: "Gemini prompt", model: "gemini-2.5-pro" },
        prepared,
        signal: new AbortController().signal,
        emit: vi.fn()
      });

      expect(capturedPayload).toMatchObject({
        engine: "remote-http",
        protocol: "gemini",
        deadlineMs: 0,
        connectionId: "conn-gemini",
        credentialEpoch: 1,
        model: "gemini-2.5-pro"
      });
      expect(JSON.stringify(capturedPayload)).not.toContain("gemini-key");
    });
  });
});
