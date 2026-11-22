/**
 * 画布选区上下文格式化器（change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 提取画布选中节点的结构化紧凑引用（节点 ID、类型、标题、Prompt / 文本摘录、媒体资产 ID / URL、3D 脚本等），
 * 格式化为干净、可直接注入嵌入式终端 CLI 输入的多行上下文块。
 */
import type { CanvasNodeData, ServerCanvas, StoredCanvas } from "@woohaa3/contracts";
import { isModelNodeType } from "@woohaa3/contracts";

export function formatCanvasSelectionForTerminal(
  canvas: ServerCanvas | StoredCanvas | null | undefined,
  selectedNodeIds: readonly string[] | Iterable<string> | null | undefined
): string {
  if (!canvas || !selectedNodeIds) return "";
  const idSet = new Set(selectedNodeIds);
  if (idSet.size === 0) return "";

  const nodes = (canvas.document?.nodes ?? []).filter((node) => idSet.has(node.id));
  if (nodes.length === 0) return "";

  const nodeDataMap = (canvas.nodeData ?? {}) as Record<string, CanvasNodeData | undefined>;
  const assets = (canvas as ServerCanvas).assets ?? [];

  const lines: string[] = [];
  const canvasTitle = canvas.title || canvas.id;
  lines.push(`[Canvas Selection Context] (Canvas: ${canvasTitle})`);

  for (const node of nodes) {
    const data = nodeDataMap[node.id] ?? {};
    const title = data.title ? ` "${data.title}"` : "";
    lines.push(`- Node: ${node.id} (${node.type})${title}`);

    // Prompt / Panel prompt
    const prompt = data.prompt || data.panelPrompt;
    if (prompt) {
      lines.push(`  Prompt: ${prompt.trim()}`);
    }

    // Text specific
    if (node.type === "text") {
      const textContent =
        data.result?.text ||
        (!data.prompt && data.title ? data.title : undefined);
      if (textContent && textContent !== prompt) {
        lines.push(`  Text: ${textContent.trim()}`);
      }
    }

    // Media specific (image, video, audio)
    if (node.type === "image" || node.type === "video" || node.type === "audio") {
      const assetId = data.outputAssetId || data.posterAssetId;
      if (assetId) {
        lines.push(`  Asset ID: ${assetId}`);
      }
      const url = data.result?.url || assets.find((a) => a.id === assetId)?.url;
      if (url) {
        lines.push(`  Media URL: ${url}`);
      }
      const duration = data.durationSeconds ?? data.result?.durationSeconds;
      if (typeof duration === "number" && duration > 0) {
        lines.push(`  Duration: ${duration}s`);
      }
    }

    // 3D / Model specific
    if (isModelNodeType(node.type) || node.type === "model3d" || node.type === "composite-asset") {
      if (data.modelSourceKind) {
        lines.push(`  Source Kind: ${data.modelSourceKind}`);
      }
      if (data.modelAssetId) {
        lines.push(`  Model Asset ID: ${data.modelAssetId}`);
        const asset = assets.find((a) => a.id === data.modelAssetId);
        if (asset?.url) {
          lines.push(`  Model URL: ${asset.url}`);
        }
      }
      if (data.modelScript) {
        const scriptPreview =
          data.modelScript.length > 120
            ? `${data.modelScript.slice(0, 117)}...`
            : data.modelScript;
        lines.push(`  Model Script: ${scriptPreview}`);
      }
    }

    // Scene area / world camera
    if (node.type === "scene-area") {
      const area = (data as Record<string, unknown>).sceneArea as { areaId?: string } | undefined;
      if (area?.areaId) {
        lines.push(`  Scene Area ID: ${area.areaId}`);
      }
    }
    if (node.type === "world-camera") {
      const cam = (data as Record<string, unknown>).worldCamera as { cameraId?: string } | undefined;
      if (cam?.cameraId) {
        lines.push(`  Camera ID: ${cam.cameraId}`);
      }
    }
  }

  return lines.join("\n");
}
