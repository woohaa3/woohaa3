/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UiProvider } from "@woohaa3/ui/primitives";
import { startFrontendRuntime, type FrontendRuntime } from "../../kernel.js";
import { RuntimeProvider } from "../../react.js";
import { SlotRegistry } from "../../slots.js";
import { DialogService } from "../../services/dialogs/service.js";
import { CanvasNavigationStore } from "../../navigation/store.js";
import { agentAssistantExtension } from "./plugin.js";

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

it("插件注入的 settingsRemote.test 在保存前与点测试时转发到后端验证", async () => {
  const slots = new SlotRegistry();
  const dialogs = new DialogService();
  const navigation = new CanvasNavigationStore({ openDialog: request => dialogs.open({ dialogId: request.dialogId, payload: request.payload }) });
  const snapshot = {
    settings: [{
      key: "providers.test.apiKey", kind: "string", label: "API Key", description: "", reload: "hot", secret: true,
      source: null, lockedBy: null, value: null, configured: false, pendingRestart: false, group: "测试 Provider"
    }],
    plugins: [],
    files: { config: "c", secrets: "s" }
  };
  const test = vi.fn(async () => ({ ok: false as const, error: "站点区域探测失败" }));
  const write = vi.fn(async () => ({ ok: true as const, snapshot }));
  runtime = await startFrontendRuntime({
    installPlatform: ctx => {
      ctx.provide("slots" as never, slots as never);
      ctx.provide("dialogs" as never, dialogs as never);
      ctx.provide("canvasNavigation" as never, navigation as never);
      ctx.provide("agentConversationService" as never, {
        listConnections: async () => ({ ok: true, value: [] }),
        listServiceConnections: async () => ({ ok: true, value: [] })
      } as never);
      ctx.provide("settingsRemote" as never, { fetchSnapshot: async () => ({ ok: true, snapshot }), write, test } as never);
    },
    plugins: [{ id: "agent-assistant", required: true, plugin: agentAssistantExtension() }]
  });
  dialogs.open({ dialogId: "agent-assistant", payload: { page: "add" } });
  const Renderer = dialogs.resolveRenderer("agent-assistant")!;
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => {
    root!.render(<RuntimeProvider runtime={runtime!}><UiProvider><Renderer instance={dialogs.top()!} requestClose={() => {}} setBusy={() => {}} replace={() => {}} /></UiProvider></RuntimeProvider>);
    await import("./assistant.js");
  });
  await act(async () => {
    el.querySelector<HTMLButtonElement>('[data-kind="provider:test"] button')!.click();
    await import("../settings/provider-settings-cards.js");
  });
  const field = el.querySelector<HTMLInputElement>('[data-setting-key="providers.test.apiKey"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "new-ai-key");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => field.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(test).toHaveBeenCalledWith({ "providers.test.apiKey": "new-ai-key" });
  expect(write).not.toHaveBeenCalled();
  expect(el.textContent).toContain("站点区域探测失败");
});
