/**
 * 宿主默认图片聚焦查看器 Plugin
 * （change: default-image-focus-viewer）。
 *
 * 背景：图片聚焦的**工作区**原先完全由图片编辑器扩展（PhotoCraft）贡献。扩展未安装/未启用时，
 * 双击图片既没有默认工作区，导航 preflight 也会因为目标集合为空而拒绝进入——用户看到的是
 * 「聚焦目标不可用」。本插件补上宿主默认实现：
 *
 * - 目标校验的 canonical 兜底在 Canvas Runtime adapter（`imageFocusTargetValid`：注册集合优先，
 *   缺席时回落 canonical 判定）；本插件负责**呈现**：没有其他 kind=image 工作区贡献时注册
 *   `canvas.focus-workspace`，已安装的编辑器扩展一旦出现就让位（避免「多个扩展声明了此节点的工作区」）。
 * - 只做原地查看（取景/缩放/平移），真实画面仍由 Bevy 主画布按现有图片聚焦投影显示；
 *   不加载编辑内核、不创建作品版本、不写 nodeData/Y.Doc。
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Plugin } from "@deepseek-ai/cordis";
import { SVG_MEDIA_TYPE, normalizeMediaType, type ServerCanvas } from "@woohaa3/contracts";
import { woohaa3CanvasStore, workingCanvasOf } from "../../services/canvas-state/index.js";
import { definePlugin } from "../../plugin.js";
import { resolveImageFocusTarget } from "../../focus/image-focus-target.js";
import type { FocusContentRect } from "../../focus/types.js";
import { IMAGE_VIEW_SERVICE } from "../service-keys.js";
import { ImageViewerSession } from "./session.js";
import { ViewerImageCache } from "./prepared-cache.js";
import { ImageViewerWorkspace } from "./image-viewer-workspace.js";

export const IMAGE_VIEWER_PLUGIN_ID = "image-viewer";
const IMAGE_VIEWER_WORKSPACE_ID = "image-viewer-workspace";

export function imageViewerExtension(): Plugin.Function<void> {
  return definePlugin(
    (ctx: Context) => {
      const images = new ViewerImageCache();
      const getCanvas = () => workingCanvasOf(woohaa3CanvasStore.getState()) ?? woohaa3CanvasStore.getState().canvas;
      let session: ImageViewerSession | null = null;
      let sessionScope: import('../canvas-runtime/canvas-scope.js').CanvasScope | undefined;
      let detachViewport: (() => void) | null = null;
      let removeWorkspace: (() => void) | null = null;
      let syncing = false;

      /** 可用内容矩形：与 Bevy 取景和底部控件共用同一表面。 */
      const contentRect = (): FocusContentRect => {
        const surface = ctx.canvasRuntime.controller()?.surface() ?? { width: 1, height: 1, pixelRatio: 1 };
        return ctx.canvasRuntime.focusContentRect?.() ?? { x: 0, y: 0, width: surface.width, height: surface.height };
      };

      const exit = (): void => {
        detachViewport?.();
        detachViewport = null;
        session?.dispose();
        session = null;
        sessionScope = undefined;
      };

      const enter = (nodeId: string): void => {
        const resolved = resolveImageFocusTarget(getCanvas(), nodeId);
        if (!resolved) return;
        const focusRuntime = ctx.canvasRuntime.runtime?.() ?? null;
        const focusScope = focusRuntime?.currentCanvasScope?.() ?? undefined;
        if (focusRuntime?.canvasScopeMode?.() === 'scoped' && !focusScope) return;
        exit();
        const controller = ctx.canvasRuntime.controller();
        const current = new ImageViewerSession({
          nodeId,
          target: resolved,
          prepare: (url, edge, signal) => images.prepare(url, edge, signal),
          getCanvas,
          rect: contentRect,
          savedViewport: controller?.viewport() ?? { x: 0, y: 0, zoom: 1 },
          transition: ctx.canvasRuntime.focusTransitionPort(),
          runtime: {
            setProjection: (projection) => ctx.canvasRuntime.setImageFocus(projection, focusScope),
            setTexture: (texture) => ctx.canvasRuntime.setImageFocusTexture(texture, focusScope),
            setPending: (pending) => ctx.canvasRuntime.setImageFocusPending(pending, focusScope)
          }
        });
        session = current;
        sessionScope = focusScope;
        detachViewport = ctx.canvasRuntime.registerImageViewportTarget(current.viewportTarget());
        void current.start();
      };

      /** 其他扩展贡献的 kind=image 工作区。 */
      const otherImageWorkspaces = () =>
        ctx.slots.list("canvas.focus-workspace")
          .filter((entry) => entry.kind === "image" && entry.id !== IMAGE_VIEWER_WORKSPACE_ID);

      /** 是否有不带 matchesFocus 的全量图片编辑器接管（有则本插件完全让位）。 */
      const occupiedUnconditionally = (): boolean =>
        otherImageWorkspaces().some((entry) => typeof entry.matchesFocus !== "function");

      /** 是否有按节点筛选的图片编辑器（如 PhotoCraft 排除 SVG 时，本插件仅承接 SVG 只读查看）。 */
      const occupiedSelectively = (): boolean =>
        otherImageWorkspaces().length > 0 && !occupiedUnconditionally();

      /** 是否是 SVG 图片节点（PhotoCraft 等位图编辑器不接管 SVG 时，由默认只读查看器承接）。 */
      const isSvgNode = (canvas: ServerCanvas | null | undefined, nodeId: string | undefined): boolean => {
        if (!canvas || !nodeId) return false;
        const data = canvas.nodeData[nodeId] as { outputAssetId?: unknown } | undefined;
        const outputId = typeof data?.outputAssetId === "string" ? data.outputAssetId : "";
        if (!outputId) return false;
        const asset = canvas.assets.find((candidate) => candidate.id === outputId);
        const rawType = asset?.metadata?.contentType;
        const fallbackType = (asset as { contentType?: unknown } | undefined)?.contentType;
        const contentType = normalizeMediaType(
          typeof rawType === "string" ? rawType : typeof fallbackType === "string" ? fallbackType : undefined
        );
        return contentType === SVG_MEDIA_TYPE;
      };

      const ownsNode = (nodeId: string): boolean => {
        if (occupiedUnconditionally()) return false;
        if (occupiedSelectively()) return isSvgNode(getCanvas(), nodeId);
        return true;
      };

      let registeredMode: "all" | "svg-only" | null = null;
      const registerWorkspace = (mode: "all" | "svg-only"): void => {
        if (removeWorkspace && registeredMode === mode) return;
        if (removeWorkspace) {
          removeWorkspace();
          removeWorkspace = null;
          exit();
        }
        registeredMode = mode;
        removeWorkspace = ctx.slots.register("canvas.focus-workspace", {
          id: IMAGE_VIEWER_WORKSPACE_ID,
          owner: IMAGE_VIEWER_PLUGIN_ID,
          kind: "image",
          exclusive: true,
          ...(mode === "svg-only"
            ? { matchesFocus: ({ canvas, focus }) => isSvgNode(canvas ?? getCanvas(), focus?.nodeId) }
            : {}),
          // 不在这里声明静态 `layout`：公共宿主的 `useFocusLayoutSource` 会在工作区
          // 的 `useFocusLayout` 之后提交，静态配置会把工作区上报的 player/panel 覆盖掉
          // （症状：底部控制条高度变 0、内容溢出到屏幕底边）。video/model editor 同样只经
          // `useFocusLayout` 上报（change: default-image-focus-viewer）。
          render: ({ focus }) => (
            <ImageViewerWorkspace getSession={() => session} nodeId={focus?.nodeId ?? ""} />
          )
        });
      };

      /** 按「是否有其他图片工作区」动态切换全量 / 仅 SVG / 让位，避免同一节点出现多个 owner。 */
      const syncWorkspace = (): void => {
        if (syncing) return;
        syncing = true;
        try {
          if (occupiedUnconditionally()) {
            if (removeWorkspace) {
              removeWorkspace();
              removeWorkspace = null;
              registeredMode = null;
              exit();
            }
            return;
          }
          registerWorkspace(occupiedSelectively() ? "svg-only" : "all");
        } finally {
          syncing = false;
        }
      };

      /** 聚焦 mode → 会话：只有 kind=image 且由本插件呈现时建立会话。 */
      const reconcileFocus = (): void => {
        const mode = ctx.canvasNavigation.getSnapshot().mode;
        if (mode.type !== "node-focus" || mode.kind !== "image") { exit(); return; }
        if (ownsNode(mode.nodeId)) {
          if (session?.nodeId !== mode.nodeId) enter(mode.nodeId);
        } else {
          exit();
        }
      };
      const unsubscribeNav = ctx.canvasNavigation.subscribe(reconcileFocus);

      // runtime 实例替换时重绑 scope（旧 runtime 无 subscribe / subscribeCanvasScope 则空操作）。
      // 只在 scope 真正变化时重开会话；旧 session dispose 仍携带 enter 时冻结的旧 scope。
      let observedRuntime: ReturnType<typeof ctx.canvasRuntime.runtime> = null;
      let unsubscribeScope: () => void = () => {};
      const onScopeChange = (): void => {
        const scope = observedRuntime?.currentCanvasScope?.();
        const mode = ctx.canvasNavigation.getSnapshot().mode;
        if (
          scope
          && mode.type === "node-focus"
          && mode.kind === "image"
          && ownsNode(mode.nodeId)
          && (!session || sessionScope !== scope)
        ) enter(mode.nodeId);
      };
      const bindScopeRuntime = (): void => {
        const newRuntime = ctx.canvasRuntime.runtime?.() ?? null;
        if (newRuntime !== observedRuntime) {
          unsubscribeScope();
          observedRuntime = newRuntime;
          unsubscribeScope = newRuntime?.subscribeCanvasScope?.(onScopeChange) ?? (() => {});
        }
        onScopeChange();
      };
      const unsubscribeRuntime = ctx.canvasRuntime.subscribe?.(bindScopeRuntime) ?? (() => {});
      bindScopeRuntime();

      // 内容矩形变化（历史 drawer / 窗口尺寸）→ 重新适应窗口。
      const unsubscribeRect = ctx.canvasRuntime.subscribeFocusContentRect(() => session?.setRect());

      // 远端回流：canonical 输出变化时重开来源（同地址不动）。
      const unsubscribeCanvas = woohaa3CanvasStore.subscribe(() => session?.refreshFromCanonical());

      syncWorkspace();
      // 插件可能在聚焦之后才装配（扩展热加载/让位回收）：先对齐当前 mode 再订阅变化。
      reconcileFocus();
      // 工作区贡献集合变化（编辑器装入/卸载）既影响 owner 归属，也可能让本插件重新接管当前聚焦。
      const unsubscribeSlots = ctx.slots.subscribe("canvas.focus-workspace", () => {
        syncWorkspace();
        reconcileFocus();
      });

      // 只读查看 capability：编辑器扩展缺席时，历史面板用它换到旧版本预览
      // （与 `imageEdit` 同形，只实现只读子集；编辑器装入后 history 始终优先 imageEdit）。
      ctx.provide(IMAGE_VIEW_SERVICE as never, {
        isActive: () => session !== null,
        nodeId: () => session?.nodeId ?? null,
        setHistoryOverride: (override: { url: string } | null, nodeId?: string) => {
          if (session && (!nodeId || nodeId === session.nodeId)) session.setHistoryOverride(override);
        },
        refreshFromCanonical: () => session?.refreshFromCanonical(),
        draftState: () => "saved" as const
      } as never);

      // 退出协调 participant：查看没有净变化，只在导航 dispatch 前做取景缩回。
      const disposeParticipant = ctx.focusExit.register({
        id: IMAGE_VIEWER_PLUGIN_ID,
        hasUnsavedChanges: () => false,
        prepare: async () => ({ ok: true }),
        afterPrepare: async () => { await session?.animateExit(); }
      });

      // E2E/排障镜像（生产无副作用）。
      (globalThis as unknown as { __imageViewerDebug?: unknown }).__imageViewerDebug = () => ({
        active: session !== null,
        nodeId: session?.nodeId ?? null,
        state: session?.state() ?? null
      });

      ctx.effect(() => () => {
        unsubscribeNav();
        unsubscribeRect();
        unsubscribeCanvas();
        unsubscribeSlots();
        disposeParticipant();
        removeWorkspace?.();
        removeWorkspace = null;
        unsubscribeScope();
        unsubscribeRuntime();
        exit();
        images.dispose();
      }, "image-viewer-lifecycle");
    },
    { name: IMAGE_VIEWER_PLUGIN_ID, inject: ["slots", "canvasRuntime", "canvasNavigation", "focusExit"] }
  );
}
