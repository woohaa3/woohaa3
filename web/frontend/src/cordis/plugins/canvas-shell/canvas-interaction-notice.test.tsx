// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  CanvasInteractionNotice,
  canvasInteractionNoticeStore,
  formatCanvasInteractionError
} from "./canvas-interaction-notice.js";
import type { CanvasEditService, CanvasEditSnapshot } from "../../services/canvas-state/index.js";

function fakeEditService(initial: CanvasEditSnapshot): {
  service: CanvasEditService;
  push: (next: CanvasEditSnapshot) => void;
} {
  let snapshot = initial;
  const listeners = new Set<(s: CanvasEditSnapshot) => void>();
  return {
    service: {
      getSnapshot: () => snapshot,
      subscribe: (listener: (s: CanvasEditSnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    } as unknown as CanvasEditService,
    push: (next) => {
      snapshot = next;
      for (const l of listeners) l(next);
    }
  };
}

const BASE_SNAPSHOT: CanvasEditSnapshot = {
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  busy: false,
  writable: true,
  blockedReason: null,
  size: 0,
  pending: [],
  lastAction: null
};

describe("CanvasInteractionNotice", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    canvasInteractionNoticeStore.dismiss();
  });

  afterEach(() => {
    canvasInteractionNoticeStore.dismiss();
    vi.useRealTimers();
  });

  it("formats lease-conflict rejections into a clear rollback explanation", () => {
    expect(formatCanvasInteractionError(new Error("目标正在被其他运行占用"), "移动对象"))
      .toBe("移动对象未保存，已恢复原位置：目标正在被助手占用，请等待当前步骤完成");
    expect(formatCanvasInteractionError("lease-conflict"))
      .toBe("操作未保存，已恢复原位置：目标正在被助手占用，请等待当前步骤完成");
  });

  it("renders a visible alert toast when a drag edit rolls back as conflict and auto-dismisses", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const { service, push } = fakeEditService(BASE_SNAPSHOT);

    act(() => {
      root.render(<CanvasInteractionNotice edit={service} />);
    });
    expect(container.querySelector("[data-testid=canvas-interaction-notice]")).toBeNull();

    act(() => {
      push({
        ...BASE_SNAPSHOT,
        pending: [
          {
            id: "e1",
            kind: "canvas",
            label: "移动模型",
            state: "conflict",
            commandId: "cmd-1",
            enqueuedAt: 1,
            submittedAt: "2026-11-22T00:00:00.000Z",
            slow: false,
            undoRequested: false,
            redoRequested: false,
            error: "目标正在被其他运行占用"
          }
        ]
      });
    });

    const toast = container.querySelector("[data-testid=canvas-interaction-notice]");
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain("移动模型未保存，已恢复原位置：目标正在被助手占用");

    act(() => {
      vi.advanceTimersByTime(6500);
    });
    expect(container.querySelector("[data-testid=canvas-interaction-notice]")).toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("shows direct onInteractionError notifications and supports manual close", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const { service } = fakeEditService(BASE_SNAPSHOT);

    act(() => {
      root.render(<CanvasInteractionNotice edit={service} />);
    });

    act(() => {
      canvasInteractionNoticeStore.notify(new Error("lease-conflict"), "移动镜头");
    });
    const toast = container.querySelector("[data-testid=canvas-interaction-notice]");
    expect(toast?.textContent).toContain("移动镜头未保存，已恢复原位置：目标正在被助手占用");

    const closeBtn = container.querySelector<HTMLButtonElement>(".canvas-undo-toast__close");
    act(() => {
      closeBtn?.click();
    });
    expect(container.querySelector("[data-testid=canvas-interaction-notice]")).toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
