/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UiProvider } from "@woohaa3/ui/primitives";
import { startFrontendRuntime, type FrontendRuntime } from "../../kernel.js";
import { RuntimeProvider } from "../../react.js";
import { SlotRegistry } from "../../slots.js";
import { DialogService } from "../../services/dialogs/service.js";
import { AppThemeService } from "../../services/theme/service.js";
import { AppRouterStore } from "../../navigation/app-router-store.js";
import { invalidateCatalogOnModelPolicyChange } from "../../services/task-catalog.js";
import { createGenerationModelsStatusService } from "../../services/generation-models-status.js";
import { SETTINGS_DIALOG_ID, settingsPlugin } from "./plugin.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let runtime: FrontendRuntime | undefined;

afterEach(async () => {
  act(() => root?.unmount());
  root = undefined;
  await runtime?.dispose();
  runtime = undefined;
  document.body.innerHTML = "";
});

async function setupSettingsRuntime(options: { initialCatalogRevision: number; nextCatalogRevision: number }) {
  const slots = new SlotRegistry();
  const dialogs = new DialogService();
  const theme = new AppThemeService();
  const appRouter = new AppRouterStore({ onNavigate: () => undefined, initialPathname: "/" });
  let catalogRevision = options.initialCatalogRevision;
  const snapshot = {
    settings: [{
      key: "providers.runninghub.apiKey",
      kind: "string" as const,
      label: "API Key",
      description: "",
      reload: "hot" as const,
      secret: true,
      source: null,
      lockedBy: null,
      value: null,
      configured: true,
      pendingRestart: false,
      group: "RunningHub",
      ownerExtensionId: "runninghub-provider"
    }],
    plugins: [{
      id: "runninghub-provider",
      label: "RunningHub",
      description: "",
      layer: "extension" as const,
      settingCount: 1,
      siteManaged: false,
      provider: true,
      configPrefix: "providers.runninghub"
    }],
    installedExtensions: [{
      id: "runninghub-provider",
      label: "RunningHub",
      description: "",
      directory: "/ext/runninghub-provider",
      writable: false
    }],
    files: { config: "c", secrets: "s" }
  };
  const invalidate = vi.fn();
  const generationModels = createGenerationModelsStatusService({
    remote: {
      fetchSnapshot: async () => ({
        ok: true,
        snapshot: { revision: 1, initialized: false, models: [], catalogRevision }
      }),
      writeConfig: async () => ({
        ok: true,
        revision: 1,
        snapshot: { revision: 1, initialized: false, models: [], catalogRevision }
      })
    }
  });
  const detach = invalidateCatalogOnModelPolicyChange({ invalidate }, generationModels);
  const directoryLoad = vi.fn(async () => ({ ok: true as const, value: [] }));

  runtime = await startFrontendRuntime({
    installPlatform: (ctx) => {
      ctx.provide("slots" as never, slots as never);
      ctx.provide("dialogs" as never, dialogs as never);
      ctx.provide("theme" as never, theme as never);
      ctx.provide("appRouter" as never, appRouter as never);
      ctx.provide("taskCatalog" as never, { invalidate } as never);
      ctx.provide("generationModelsStatus" as never, generationModels as never);
      ctx.provide("currentUser" as never, { getSnapshot: () => ({ dataScopeId: "local" }) } as never);
      ctx.provide("agentConversationService" as never, { listConnections: directoryLoad } as never);
      ctx.provide("settingsRemote" as never, {
        fetchSnapshot: async () => ({ ok: true as const, snapshot }),
        write: async () => {
          catalogRevision = options.nextCatalogRevision;
          return { ok: true as const, snapshot };
        }
      } as never);
    },
    plugins: [{ id: "settings", required: true, plugin: settingsPlugin() }]
  });

  dialogs.open({ dialogId: SETTINGS_DIALOG_ID, payload: { pluginId: "runninghub-provider" } });
  const Renderer = dialogs.resolveRenderer(SETTINGS_DIALOG_ID)!;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      <RuntimeProvider runtime={runtime!}>
        <UiProvider>
          <Renderer instance={dialogs.top()!} requestClose={() => {}} setBusy={() => {}} replace={() => {}} />
        </UiProvider>
      </RuntimeProvider>
    );
    await import("./workspace/settings-workspace.js");
  });
  const configEntry = [...el.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    btn.textContent?.includes("配置") && btn.textContent?.includes("配置项")
  ) ?? el.querySelector<HTMLButtonElement>('[data-testid="plugin-page-entry-config"]');
  expect(configEntry).not.toBeNull();
  await act(async () => {
    configEntry!.click();
  });

  return { el, generationModels, invalidate, directoryLoad, detach };
}

describe("settingsPlugin 保存配置后的运行时目录失效", () => {
  it("当 generationModelsStatus 尚未建立基线（-1 → N）时，写入设置后主动使 taskCatalog 失效", async () => {
    const { el, invalidate, directoryLoad, detach } = await setupSettingsRuntime({
      initialCatalogRevision: 5,
      nextCatalogRevision: 6
    });
    const input = el.querySelector<HTMLInputElement>('[data-testid="setting-input-providers.runninghub.apiKey"]')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ai-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveButton = el.querySelector<HTMLButtonElement>('[data-testid="setting-save-providers.runninghub.apiKey"]')!;
    await act(async () => {
      saveButton.click();
    });
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(directoryLoad).toHaveBeenCalledTimes(1);
    });
    detach();
  });

  it("当 generationModelsStatus 已建立基线且 catalogRevision 前进时，只触发一次目录失效", async () => {
    const { el, generationModels, invalidate, detach } = await setupSettingsRuntime({
      initialCatalogRevision: 5,
      nextCatalogRevision: 6
    });
    await generationModels.refresh();
    expect(invalidate).not.toHaveBeenCalled();

    const input = el.querySelector<HTMLInputElement>('[data-testid="setting-input-providers.runninghub.apiKey"]')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ai-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveButton = el.querySelector<HTMLButtonElement>('[data-testid="setting-save-providers.runninghub.apiKey"]')!;
    await act(async () => {
      saveButton.click();
    });
    await vi.waitFor(() => {
      expect(invalidate).toHaveBeenCalledTimes(1);
    });
    detach();
  });
});
