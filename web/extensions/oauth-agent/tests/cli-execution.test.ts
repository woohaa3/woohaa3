import { describe, expect, it, vi } from "vitest";
import type { ApplicationExtensionExecutorFacade } from "@woohaa3/contracts";
import { buildTestPreparedTurn } from "@woohaa3/test-fixtures-agent-role-turns";
import { createExecutorCodexAdapter } from "../src/backend/execution-client.js";
import type { CodexRunInput } from "../src/backend/codex-adapter.js";

describe("OAuth Agent CLI executor backend", () => {
  it("submits engine: oauth, hostMethods whitelist, zero plaintext token, and dispatches host callbacks in cli mode", async () => {
    let capturedRequest: any;
    const executor: ApplicationExtensionExecutorFacade = {
      query: vi.fn(),
      cancel: vi.fn(),
      run: vi.fn(async (request) => {
        capturedRequest = request;

        // 1. Host methods whitelist
        expect(request.hostMethods).toEqual(["oauth.access-token", "oauth.tool-grant"]);

        // 2. Callbacks
        const token = await request.hostCall!("oauth.access-token", []);
        expect(token).toBe("secret-oauth-access-token-12345");

        const grant = await request.hostCall!("oauth.tool-grant", []);
        expect(grant).toBe("scoped-tool-grant-token");

        // unknown method throws
        await expect(request.hostCall!("unknown.method", [])).rejects.toThrow("Unknown OAuth host method");

        // emit event
        request.onEvent?.({
          type: "oauth-event",
          payload: { type: "delta", text: "Streaming answer" } as any
        });

        return {
          status: "succeeded" as const,
          result: {
            finalResponse: "Completed OAuth response"
          }
        };
      })
    };

    const accessTokenFor = vi.fn(async (ownerId: string) => {
      expect(ownerId).toBe("owner-1");
      return "secret-oauth-access-token-12345";
    });

    const adapter = createExecutorCodexAdapter({
      env: { WOOHAA3_EXECUTOR_BACKEND: "cli" },
      executor,
      accessTokenFor,
      codexHomeDir: "/fake/codexHome",
      workspaceDir: "/fake/workspace",
      workspace: { cwd: "/fake/workspace" },
      codexBin: "codex"
    });

    const prepared = buildTestPreparedTurn({
      requestId: "req-oauth-1",
      target: { canvasId: "canvas-1", mode: "world" },
      prompt: "Tell me something",
      tools: []
    });

    const streamedEvents: any[] = [];
    const input: CodexRunInput = {
      ownerId: "owner-1",
      prompt: "Tell me something",
      model: "gpt-5-codex",
      noTools: true,
      requestId: "req-oauth-1",
      prepared,
      mcpGrantToken: "scoped-tool-grant-token"
    };

    const result = await adapter.runStreamed(input, (event) => streamedEvents.push(event));
    expect(result).toEqual({ finalResponse: "Completed OAuth response" });

    // Verify standardized payload
    expect(capturedRequest.executor).toBe("oauth-agent");
    expect(capturedRequest.payload).toMatchObject({
      engine: "oauth",
      model: "gpt-5-codex",
      prompt: "Tell me something",
      cwd: "/fake/workspace",
      noTools: true
    });

    // Verify zero plaintext access token in payload
    const serialized = JSON.stringify(capturedRequest.payload);
    expect(serialized).not.toContain("secret-oauth-access-token-12345");
    expect(serialized).not.toContain("scoped-tool-grant-token");

    // Verify event streaming
    expect(streamedEvents).toContainEqual({ type: "delta", text: "Streaming answer" });
  });

  it("submits legacy format when WOOHAA3_EXECUTOR_BACKEND is not cli", async () => {
    let capturedRequest: any;
    const executor: ApplicationExtensionExecutorFacade = {
      query: vi.fn(),
      cancel: vi.fn(),
      run: vi.fn(async (request) => {
        capturedRequest = request;
        return {
          status: "succeeded" as const,
          result: {
            finalResponse: "Legacy response"
          }
        };
      })
    };

    const adapter = createExecutorCodexAdapter({
      env: { WOOHAA3_EXECUTOR_BACKEND: "legacy" },
      executor,
      accessTokenFor: vi.fn(async () => "token"),
      codexHomeDir: "/fake/codexHome",
      workspaceDir: "/fake/workspace",
      codexBin: "codex"
    });

    const prepared = buildTestPreparedTurn({
      requestId: "req-legacy-oauth",
      target: { canvasId: "canvas-1", mode: "world" },
      prompt: "Legacy prompt",
      tools: []
    });

    const result = await adapter.run({
      ownerId: "owner-1",
      prompt: "Legacy prompt",
      model: "gpt-5-codex",
      noTools: true,
      requestId: "req-legacy-oauth",
      prepared
    });

    expect(result).toEqual({ finalResponse: "Legacy response" });
    // Legacy payload has input and deployment properties, and does NOT have engine: "oauth"
    expect(capturedRequest.payload.engine).toBeUndefined();
    expect(capturedRequest.payload.deployment).toMatchObject({
      codexHomeDir: "/fake/codexHome",
      workspaceDir: "/fake/workspace",
      codexBin: "codex"
    });
  });
});
