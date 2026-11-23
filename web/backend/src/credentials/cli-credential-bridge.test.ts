import { describe, expect, it, vi } from "vitest";
import type { ServiceConnectionView } from "@woohaa3/contracts";
import { syncLegacyCredentialsToCliVault, type CliVaultClient } from "./cli-credential-bridge.js";

describe("cli credential bridge", () => {
  it("merges site settings and service connection endpoints (e.g. TokenHub /v1) and calls importLegacy idempotently", async () => {
    const settings = {
      describe: () => [
        { key: "providers.tokenhub.apiKey", secret: true, configured: true },
        { key: "providers.tokenhub.baseUrl", secret: false, configured: true }
      ],
      plugins: () => [{ id: "tokenhub-provider", label: "TokenHub", configPrefix: "providers.tokenhub" }],
      section: () => ({ apiKey: "sk-th-secret-1234", baseUrl: "https://tokenhub.tencentmaas.com" })
    };
    const tokenhubConn: ServiceConnectionView = {
      serviceConnectionId: "service-tokenhub-1",
      scope: "site",
      kind: "api",
      name: "TokenHub",
      endpoints: [
        { protocol: "provider:tokenhub", baseUrl: "https://tokenhub.tencentmaas.com" },
        { protocol: "chat-completions", baseUrl: "https://tokenhub.tencentmaas.com/v1" }
      ],
      capabilities: [
        { purpose: "text", protocol: "chat-completions", modelId: "deepseek-v4.1-flash", imageInput: false, evidence: "adapter" }
      ],
      bindings: [
        {
          bindingId: "provider-assistant:tokenhub",
          extensionId: "sdk-agent",
          consumer: "agent",
          consumerId: "shared:chat-completions",
          purposes: ["text"],
          modelKeys: ["deepseek-v4.1-flash"]
        }
      ],
      enabled: true,
      removed: false,
      credentialConfigured: true,
      locked: false,
      managedByAdministrator: true,
      configRevision: 1,
      credentialEpoch: 1
    };
    const registry = {
      list: vi.fn(async () => [tokenhubConn]),
      get: vi.fn(async () => tokenhubConn),
      resolve: vi.fn(async (_actor, _ext, req: { endpoint: string }) => ({
        secret: "sk-th-secret-1234",
        endpoint: req.endpoint,
        configRevision: 1,
        credentialEpoch: 1
      }))
    };
    const client: CliVaultClient = {
      credentialsImportLegacy: vi.fn(async () => ({ imported: 2, skipped: 0, alreadyMigrated: false })),
      credentialsSave: vi.fn(async () => ({}))
    };

    const result = await syncLegacyCredentialsToCliVault({
      settings: settings as never,
      registry: registry as never,
      actor: { owner: "dev-admin", administrator: true, canUseSite: true },
      client
    });
    expect(result).toEqual({ imported: 2, skipped: 0, alreadyMigrated: false });
    const call = (client.credentialsImportLegacy as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(call.sourceId).toBe("legacy-host-v1");
    expect(call.overwriteExisting).toBe(false);
    const byId = Object.fromEntries(call.entries.map((e: { id: string }) => [e.id, e]));
    expect(byId["provider:tokenhub"]?.endpoints).toEqual([
      { protocol: "provider:tokenhub", baseUrl: "https://tokenhub.tencentmaas.com" },
      { protocol: "chat-completions", baseUrl: "https://tokenhub.tencentmaas.com/v1" }
    ]);
    expect(byId["service-tokenhub-1"]?.apiKey).toBe("sk-th-secret-1234");
  });
});
