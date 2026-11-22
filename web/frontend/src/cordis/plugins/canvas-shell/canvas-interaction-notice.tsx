/**
 * 画布交互拒绝/回滚提示（如拖动导演区物体因空间锁占用或版本冲突被后端拒绝并复原）。
 *
 * 汇总两条真实拒绝来源：
 * 1. `onInteractionError`（镜头视锥拖动、导演区整体搬动、带动画模型拖动等）；
 * 2. `ctx.canvasEdit` 队列里新进入 `state === "conflict"` 的普通节点/模型编辑回滚。
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { CanvasEditService } from "../../services/canvas-state/index.js";
import { CloseIcon } from "@woohaa3/ui/icons";

export type CanvasInteractionNoticeState = {
  id: number;
  message: string;
};

const AUTO_DISMISS_MS = 6000;

export function formatCanvasInteractionError(error: unknown, label?: string): string {
  const raw = (error instanceof Error ? error.message : typeof error === "string" ? error : "操作未保存").trim() || "操作未保存";
  const prefix = label?.trim() ? `${label.trim()}未保存` : "操作未保存";
  if (/lease-conflict|占用|occupied|locked/i.test(raw)) {
    return `${prefix}，已恢复原位置：目标正在被助手占用，请等待当前步骤完成`;
  }
  if (raw.includes("未保存") || raw.includes("已恢复")) {
    return raw;
  }
  return `${prefix}，已恢复原位置：${raw}`;
}

class CanvasInteractionNoticeStore {
  private seq = 0;
  private state: CanvasInteractionNoticeState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): CanvasInteractionNoticeState | null => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  notify = (error: unknown, label?: string): void => {
    const message = formatCanvasInteractionError(error, label);
    this.seq += 1;
    this.state = { id: this.seq, message };
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state !== null) {
        this.state = null;
        this.emit();
      }
    }, AUTO_DISMISS_MS);
    this.emit();
  };

  dismiss = (): void => {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.state === null) return;
    this.state = null;
    this.emit();
  };
}

export const canvasInteractionNoticeStore = new CanvasInteractionNoticeStore();

export function CanvasInteractionNotice({ edit }: { edit: CanvasEditService }) {
  const notice = useSyncExternalStore(
    canvasInteractionNoticeStore.subscribe,
    canvasInteractionNoticeStore.getSnapshot,
    canvasInteractionNoticeStore.getSnapshot
  );
  const editSnapshot = useSyncExternalStore(
    (listener) => edit.subscribe(() => listener()),
    () => edit.getSnapshot(),
    () => edit.getSnapshot()
  );
  const seenConflictsRef = useRef(new Set<string>());

  useEffect(() => {
    const conflicts = editSnapshot.pending.filter((entry) => entry.state === "conflict");
    const activeIds = new Set(conflicts.map((entry) => entry.id));
    for (const id of [...seenConflictsRef.current]) {
      if (!activeIds.has(id)) seenConflictsRef.current.delete(id);
    }
    const latestNew = [...conflicts].reverse().find((entry) => !seenConflictsRef.current.has(entry.id));
    for (const entry of conflicts) seenConflictsRef.current.add(entry.id);
    if (latestNew) {
      canvasInteractionNoticeStore.notify(latestNew.error ?? "操作被拒绝", latestNew.label);
    }
  }, [editSnapshot.pending]);

  if (!notice) return null;

  return (
    <div
      className="canvas-undo-toast canvas-interaction-notice"
      role="alert"
      data-testid="canvas-interaction-notice"
    >
      <span className="canvas-undo-toast__text">{notice.message}</span>
      <button
        type="button"
        className="canvas-undo-toast__close"
        aria-label="关闭提示"
        onClick={canvasInteractionNoticeStore.dismiss}
      >
        <CloseIcon />
      </button>
    </div>
  );
}
