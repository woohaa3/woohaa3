/**
 * 依赖分层布局（DAG 从左到右）。
 *
 * 画布的连线有方向语义：`source` 的右侧输出接 `target` 的左侧输入。所以「整理」不能把所有卡片
 * 排成一行——那样把 A→B→C 读成三个并列的东西，连线变成绕回自己的一团。正确读法是**分层**：
 * 没有上游的排最左，每往右一层就是又深了一级的依赖。
 *
 * ## 为什么要给跨层边留通道
 *
 * 只分层还不够。考虑 `A→B`、`A→C`、`B→C`：C 因为最长路径落在层 2，而 A 有一条**跨层边**直达 C。
 * 这条边横穿层 1，层 1 的 B 会正好坐在两个端点之间把线挡住——看起来就是「线断了、信息丢了」。
 *
 * 画布的连线由渲染器直接从源卡片右侧中点画到目标卡片左侧中点（三次贝塞尔曲线，不经中间拐点），
 * 在中间层 `k` 的中线处穿过 `(1 - α)·y(u) + α·y(v)`。因此先用真实卡片求出自然的层序与中心线，
 * 按每条跨层边的自然弦高决定它落在中间层哪两张卡片之间，再做「连线对齐 + 跨层弦清障 + 层内保序
 * 无重叠」的联合投影：中间层卡片被推开，跨层边留出 `rowGap` 空隙，同时不扭曲其它邻居对齐。
 *
 * ## 步骤（Sugiyama 骨架的最小子集）
 *
 * 1. **分层**：Kahn 拓扑序 + 最长路径。成环（回边）不构成层约束——环没有可满足的左右次序，
 *    按稳定顺序兜底且不递归；
 * 2. **排序**：先按原始纵向位置（可选）保序，再做左右双向重心扫描减少连线交叉；
 * 3. **定位**：先对全部真实连线做阻尼松弛 + 层内精确保序投影（PAVA，避免全局漂移与空洞放大），
 *    再为每条跨层边在中间层建立弦高清障约束并联合投影收口。
 *
 * **孤立项**（与选区里任何东西都没有连线）不塞进任何一列——塞进最后一列会被读成「最终的产物」，
 * 塞进第一列会被读成「源头」。它们单独排在流程下方一行，用更大的间距明确分开。
 *
 * 纯函数：只做数值计算，不读画布、不写 store、不产生命令。
 */

export type LayoutItemSize = {
  width: number;
  height: number;
  /** 可选：卡片整理前的纵向参考位置（如中心 y），用于同层并列时尽量保持用户原有的上下顺序。 */
  y?: number;
};

/** 项之间的有向依赖（由节点连线归约而来；`from` 排左、`to` 排右）。 */
export type LayoutEdge = { from: number; to: number };

export type LayoutPosition = {
  x: number;
  y: number;
  /** 所在层；孤立项为 `-1`。 */
  layer: number;
};

export type LayeredLayoutInput = {
  items: readonly LayoutItemSize[];
  edges: readonly LayoutEdge[];
  /** 列间距（右边输出 → 左边输入，需要留出连线空间，通常大于行间距）。 */
  columnGap: number;
  /** 行间距。 */
  rowGap: number;
  /**
   * 孤立项排布的容器宽度下限，通常是原选区宽度。
   *
   * 没有它，孤立项会按「最宽的一张」当容器宽度，退化成每张独占一行。
   */
  preferredWidth?: number;
};

export type LayeredLayoutResult = {
  positions: LayoutPosition[];
  width: number;
  height: number;
};

/** 跨层边在某个中间层的清障约束：真实卡片必须位于弦的上方或下方至少 `clearance`。 */
type SkipConstraint = {
  from: number;
  to: number;
  /** 中间层沿连线的线性插值权重 `(k - fromLayer) / (toLayer - fromLayer)`。 */
  alpha: number;
  /** 需要让位的中间层真实卡片下标。 */
  node: number;
  /** `"above"` 表示卡片在弦上方；`"below"` 表示卡片在弦下方。 */
  side: "above" | "below";
  /** 卡片中心到弦的最小纵向距离：`nodeHeight / 2 + rowGap`。 */
  clearance: number;
};

/** 真实节点基础松弛最大迭代次数（带阻尼 + 提前收敛退出，不会双周期振荡）。 */
const BASE_RELAX_ROUNDS = 48;
/** 带跨层清障约束时的联合松弛轮数。 */
const CONSTRAINED_PULL_ROUNDS = 16;
/** 纯约束投影的最大轮数（提前收敛则退出）。 */
const MAX_PROJECTION_ROUNDS = 64;
/** 重心排序迭代次数（每轮含从左到右 + 从右到左各一次扫描）。 */
const ORDER_ROUNDS = 4;
/** 松弛与约束投影的收敛容差。 */
const CONVERGENCE_EPSILON = 1e-10;

/**
 * 计算分层布局。返回的坐标以 (0,0) 为左上原点，调用方自行加锚点偏移。
 *
 * 没有任何连线时退化为「逐行填充」：所有项都在 `layer: -1`，按 `preferredWidth` 排开。
 */
export function layeredLayout(input: LayeredLayoutInput): LayeredLayoutResult {
  const { items, columnGap, rowGap } = input;
  const count = items.length;
  const positions: LayoutPosition[] = new Array(count);
  if (count === 0) return { positions, width: 0, height: 0 };

  // 自环与重复边先去掉：它们不表达层关系，也不该让同一个依赖被算两次。
  const outgoing: number[][] = Array.from({ length: count }, () => []);
  const incoming: number[][] = Array.from({ length: count }, () => []);
  const edges: LayoutEdge[] = [];
  const seen = new Set<string>();
  const connected = new Set<number>();
  for (const edge of input.edges) {
    if (edge.from === edge.to) continue;
    if (edge.from < 0 || edge.from >= count || edge.to < 0 || edge.to >= count) continue;
    const key = `${edge.from}>${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(edge);
    outgoing[edge.from]!.push(edge.to);
    incoming[edge.to]!.push(edge.from);
    connected.add(edge.from);
    connected.add(edge.to);
  }

  const nodeOrder = items.map((_, index) => index);
  const dagNodes = nodeOrder.filter((index) => connected.has(index));
  const isolated = nodeOrder.filter((index) => !connected.has(index));

  let dagWidth = 0;
  let dagHeight = 0;

  if (dagNodes.length > 0) {
    const layers = layerNodes(dagNodes, outgoing, incoming);
    const layerOf = new Map<number, number>();
    layers.forEach((layer, layerIndex) => { for (const node of layer) layerOf.set(node, layerIndex); });

    // 层内初始序：若调用方提供了整理前纵向位置，尽量维持原有上下次序，不平白把分支上下翻个个。
    for (const layer of layers) {
      layer.sort((a, b) => {
        const ya = items[a]!.y;
        const yb = items[b]!.y;
        if (ya !== undefined && yb !== undefined && ya !== yb) return ya - yb;
        return a - b;
      });
    }

    orderLayers(layers, edges, layerOf);
    const centers = positionLayers(layers, items, edges, layerOf, rowGap);

    const layerWidths = layers.map((layer) => Math.max(0, ...layer.map((index) => items[index]!.width)));

    let columnX = 0;
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;
    layers.forEach((layer, layerIndex) => {
      for (const node of layer) {
        const height = items[node]!.height;
        const top = centers.get(node)! - height / 2;
        minTop = Math.min(minTop, top);
        maxBottom = Math.max(maxBottom, top + height);
        positions[node] = { x: columnX, y: top, layer: layerIndex };
      }
      columnX += layerWidths[layerIndex]! + columnGap;
    });

    // 整体上移到原点：松弛只关心相对位置；顺手去掉极小的浮点尾差（如 90.0000000001）。
    if (Number.isFinite(minTop)) {
      for (const layer of layers) {
        for (const node of layer) {
          const current = positions[node];
          if (!current) continue;
          positions[node] = { ...current, y: snapNearInteger(current.y - minTop) };
        }
      }
      dagHeight = snapNearInteger(maxBottom - minTop);
    }
    dagWidth = Math.max(0, columnX - columnGap);
  }

  let totalWidth = dagWidth;
  let totalHeight = dagHeight;

  if (isolated.length > 0) {
    // 有流程时，孤立项与流程之间留双倍行距，明确「这些还没接上」。
    const startY = dagHeight > 0 ? dagHeight + rowGap * 2 : 0;
    const containerWidth = Math.max(
      dagWidth,
      input.preferredWidth ?? 0,
      ...isolated.map((index) => items[index]!.width)
    );
    let cursorX = 0;
    let cursorY = startY;
    let rowHeight = 0;
    for (const index of isolated) {
      const item = items[index]!;
      if (cursorX > 0 && cursorX + item.width > containerWidth) {
        cursorX = 0;
        cursorY += rowHeight + rowGap;
        rowHeight = 0;
      }
      positions[index] = { x: cursorX, y: cursorY, layer: -1 };
      cursorX += item.width + rowGap;
      rowHeight = Math.max(rowHeight, item.height);
    }
    totalHeight = cursorY + rowHeight;
    totalWidth = Math.max(dagWidth, containerWidth);
  }

  return { positions, width: totalWidth, height: totalHeight };
}

/**
 * 双向重心扫描排序（Sugiyama 减少交叉）。
 *
 * 每层的位置都归一到 `(0, 1)`，跨层边与相邻边落在同一标尺上；分数相同时严格保留现有顺序，
 * 避免对称分支在多次整理间来回翻转。
 */
function orderLayers(
  layers: number[][],
  edges: readonly LayoutEdge[],
  layerOf: ReadonlyMap<number, number>
): void {
  const leftNeighbours = new Map<number, number[]>();
  const rightNeighbours = new Map<number, number[]>();
  const append = (map: Map<number, number[]>, key: number, value: number) => {
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  };
  for (const edge of edges) {
    const fromLayer = layerOf.get(edge.from);
    const toLayer = layerOf.get(edge.to);
    if (fromLayer === undefined || toLayer === undefined || toLayer <= fromLayer) continue;
    append(rightNeighbours, edge.from, edge.to);
    append(leftNeighbours, edge.to, edge.from);
  }

  const normalized = new Map<number, number>();
  const refreshNormalized = () => {
    for (const layer of layers) {
      const length = layer.length;
      layer.forEach((node, index) => normalized.set(node, (index + 0.5) / length));
    }
  };
  refreshNormalized();

  const sortLayerBy = (layer: number[], neighbours: ReadonlyMap<number, number[]>) => {
    if (layer.length <= 1) return;
    const score = new Map<number, number>();
    const prevOrder = new Map<number, number>();
    layer.forEach((node, index) => {
      prevOrder.set(node, index);
      const hits = neighbours.get(node);
      if (!hits || hits.length === 0) {
        score.set(node, normalized.get(node)!);
      } else {
        score.set(node, hits.reduce((sum, neighbour) => sum + normalized.get(neighbour)!, 0) / hits.length);
      }
    });
    layer.sort((a, b) => (score.get(a)! - score.get(b)!) || (prevOrder.get(a)! - prevOrder.get(b)!));
    refreshNormalized();
  };

  for (let round = 0; round < ORDER_ROUNDS; round += 1) {
    for (let layerIndex = 1; layerIndex < layers.length; layerIndex += 1) {
      sortLayerBy(layers[layerIndex]!, leftNeighbours);
    }
    for (let layerIndex = layers.length - 2; layerIndex >= 0; layerIndex -= 1) {
      sortLayerBy(layers[layerIndex]!, rightNeighbours);
    }
  }
}

/**
 * 计算所有真实卡片的中心 y 坐标：
 *
 * 1. 先按全部前向边（`fromLayer < toLayer`）做阻尼松弛 + 层内 PAVA 投影，得到自然对称的基准位置；
 * 2. 根据基准位置上每条跨层边的自然弦高，决定它在每个中间层落在哪两张卡片之间；
 * 3. 有跨层约束时，联合执行「邻居对齐松弛 + 跨层弦最小位移投影 + 层内 PAVA 投影」，
 *    保证既不压住跨层连线，又不把无约束卡片甩出大片空洞。
 */
function positionLayers(
  layers: readonly number[][],
  items: readonly LayoutItemSize[],
  edges: readonly LayoutEdge[],
  layerOf: ReadonlyMap<number, number>,
  rowGap: number
): Map<number, number> {
  const neighbours = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    const list = neighbours.get(a) ?? [];
    if (!list.includes(b)) list.push(b);
    neighbours.set(a, list);
  };
  const skipEdges: LayoutEdge[] = [];
  for (const edge of edges) {
    const fromLayer = layerOf.get(edge.from);
    const toLayer = layerOf.get(edge.to);
    if (fromLayer === undefined || toLayer === undefined || toLayer <= fromLayer) continue;
    link(edge.from, edge.to);
    link(edge.to, edge.from);
    if (toLayer - fromLayer > 1) skipEdges.push(edge);
  }

  // 初始位置：各层从 0 起紧排。
  const centers = new Map<number, number>();
  for (const layer of layers) {
    let cursor = 0;
    for (const node of layer) {
      const height = items[node]!.height;
      centers.set(node, cursor + height / 2);
      cursor += height + rowGap;
    }
  }

  // 第一阶段：全部真实卡片做阻尼邻居对齐（0.5 阻尼避免二分层来回振荡），收敛即停。
  for (let round = 0; round < BASE_RELAX_ROUNDS; round += 1) {
    const desired = new Map<number, number>();
    for (const layer of layers) {
      for (const node of layer) {
        const own = centers.get(node)!;
        const hits = neighbours.get(node);
        if (!hits || hits.length === 0) {
          desired.set(node, own);
        } else {
          const avg = hits.reduce((sum, neighbour) => sum + centers.get(neighbour)!, 0) / hits.length;
          desired.set(node, own * 0.5 + avg * 0.5);
        }
      }
    }
    let maxDelta = 0;
    for (const layer of layers) {
      const placed = placeLayer(
        layer.map((node) => desired.get(node)!),
        layer.map((node) => items[node]!.height),
        rowGap
      );
      layer.forEach((node, index) => {
        const nextValue = placed[index]!;
        maxDelta = Math.max(maxDelta, Math.abs(nextValue - centers.get(node)!));
        centers.set(node, nextValue);
      });
    }
    if (maxDelta <= CONVERGENCE_EPSILON) break;
  }

  if (skipEdges.length === 0) return centers;

  // 第二阶段：根据自然弦高为每条跨层边在中间层选定最近的上下两张卡片，生成清障约束。
  const constraints: SkipConstraint[] = [];
  for (const edge of skipEdges) {
    const fromLayer = layerOf.get(edge.from)!;
    const toLayer = layerOf.get(edge.to)!;
    for (let layerIndex = fromLayer + 1; layerIndex < toLayer; layerIndex += 1) {
      const alpha = (layerIndex - fromLayer) / (toLayer - fromLayer);
      const chordY = (1 - alpha) * centers.get(edge.from)! + alpha * centers.get(edge.to)!;
      const layer = layers[layerIndex]!;
      let aboveNode = -1;
      let belowNode = -1;
      for (const candidate of layer) {
        if (centers.get(candidate)! <= chordY) aboveNode = candidate;
        else if (belowNode === -1) belowNode = candidate;
      }
      if (aboveNode !== -1) {
        constraints.push({
          from: edge.from,
          to: edge.to,
          alpha,
          node: aboveNode,
          side: "above",
          clearance: items[aboveNode]!.height / 2 + rowGap
        });
      }
      if (belowNode !== -1) {
        constraints.push({
          from: edge.from,
          to: edge.to,
          alpha,
          node: belowNode,
          side: "below",
          clearance: items[belowNode]!.height / 2 + rowGap
        });
      }
    }
  }

  if (constraints.length === 0) return centers;

  // 第三阶段：前若干轮带轻度邻居对齐，随后纯投影收敛到全部清障约束与层内间距同时满足。
  const totalRounds = CONSTRAINED_PULL_ROUNDS + MAX_PROJECTION_ROUNDS;
  for (let round = 0; round < totalRounds; round += 1) {
    if (round < CONSTRAINED_PULL_ROUNDS) {
      const next = new Map<number, number>();
      for (const layer of layers) {
        for (const node of layer) {
          const own = centers.get(node)!;
          const hits = neighbours.get(node);
          if (!hits || hits.length === 0) {
            next.set(node, own);
          } else {
            const avg = hits.reduce((sum, neighbour) => sum + centers.get(neighbour)!, 0) / hits.length;
            next.set(node, own * 0.75 + avg * 0.25);
          }
        }
      }
      for (const [node, value] of next) centers.set(node, value);
    }

    // Cimmino 同时平均投影：所有受违约束的位移先累加再按命中次数均摊，
    // 严格保持上下/左右对称性，且对任意可行线性不等式组保证收敛。
    let maxViolation = 0;
    const delta = new Map<number, number>();
    const hits = new Map<number, number>();
    const addDelta = (node: number, amount: number) => {
      delta.set(node, (delta.get(node) ?? 0) + amount);
      hits.set(node, (hits.get(node) ?? 0) + 1);
    };
    for (const constraint of constraints) {
      const yFrom = centers.get(constraint.from)!;
      const yTo = centers.get(constraint.to)!;
      const yNode = centers.get(constraint.node)!;
      const chordY = (1 - constraint.alpha) * yFrom + constraint.alpha * yTo;
      const violation = constraint.side === "above"
        ? (yNode + constraint.clearance) - chordY
        : chordY - (yNode - constraint.clearance);
      if (violation <= 0) continue;
      maxViolation = Math.max(maxViolation, violation);
      // 最小二乘正交投影到超平面 `(1 - α)y_u + αy_v - y_b >= clearance`（或反向）。
      const normSq = (1 - constraint.alpha) ** 2 + constraint.alpha ** 2 + 1;
      const sign = constraint.side === "above" ? 1 : -1;
      addDelta(constraint.node, -(sign * violation) / normSq);
      addDelta(constraint.from, (sign * (1 - constraint.alpha) * violation) / normSq);
      addDelta(constraint.to, (sign * constraint.alpha * violation) / normSq);
    }
    for (const [node, sum] of delta) {
      centers.set(node, centers.get(node)! + sum / hits.get(node)!);
    }

    // 层内始终用 PAVA 收口，确保同层卡片严格保序且间距 >= rowGap。
    for (const layer of layers) {
      const placed = placeLayer(
        layer.map((node) => centers.get(node)!),
        layer.map((node) => items[node]!.height),
        rowGap
      );
      layer.forEach((node, index) => centers.set(node, placed[index]!));
    }

    if (round >= CONSTRAINED_PULL_ROUNDS && maxViolation <= CONVERGENCE_EPSILON) break;
  }

  return centers;
}

/**
 * 单层精确保序投影（Pool Adjacent Violators Algorithm / PAVA）。
 *
 * 在满足「层内顺序不变 + 相邻卡片净间距 >= rowGap」的前提下，求与 `desired` 平方偏差最小的解：
 * 只有真正发生挤压的相邻块会合并居中，彼此离得够远的卡片完全不动，不会把远处卡片连带拽走。
 */
function placeLayer(
  desired: readonly number[],
  heights: readonly number[],
  rowGap: number
): number[] {
  const length = desired.length;
  if (length === 0) return [];

  const offsets = new Array<number>(length);
  offsets[0] = 0;
  for (let index = 1; index < length; index += 1) {
    offsets[index] = offsets[index - 1]! + heights[index - 1]! / 2 + rowGap + heights[index]! / 2;
  }

  const blocks: Array<{ start: number; end: number; sum: number; count: number }> = [];
  for (let index = 0; index < length; index += 1) {
    blocks.push({ start: index, end: index, sum: desired[index]! - offsets[index]!, count: 1 });
    while (blocks.length >= 2) {
      const right = blocks[blocks.length - 1]!;
      const left = blocks[blocks.length - 2]!;
      if (left.sum / left.count <= right.sum / right.count) break;
      left.end = right.end;
      left.sum += right.sum;
      left.count += right.count;
      blocks.pop();
    }
  }

  const result = new Array<number>(length);
  for (const block of blocks) {
    const mean = block.sum / block.count;
    for (let index = block.start; index <= block.end; index += 1) {
      result[index] = mean + offsets[index]!;
    }
  }
  return result;
}

/** 消除投影收口留下的极微浮点尾差（如 89.9999999998 → 90、222.7499999998 → 222.75）。 */
function snapNearInteger(value: number): number {
  const snapped = Math.round(value * 4) / 4;
  return Math.abs(value - snapped) < 1e-6 ? snapped : value;
}

/** 最长路径分层：按拓扑序推进，层 = 所有上游层 + 1；回边因上游尚未定层而被跳过。 */
export function layerNodes(
  dagNodes: readonly number[],
  outgoing: readonly number[][],
  incoming: readonly number[][]
): number[][] {
  const inDag = new Set(dagNodes);
  const indegree = new Map<number, number>();
  for (const node of dagNodes) {
    indegree.set(node, incoming[node]!.filter((parent) => inDag.has(parent)).length);
  }

  // Kahn：稳定顺序（小 index 优先）让结果可复现。
  const ready = dagNodes.filter((node) => indegree.get(node) === 0).sort((a, b) => a - b);
  const order: number[] = [];
  const emitted = new Set<number>();
  while (ready.length > 0) {
    const node = ready.shift()!;
    order.push(node);
    emitted.add(node);
    for (const child of outgoing[node]!) {
      if (!inDag.has(child)) continue;
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort((a, b) => a - b);
      }
    }
  }
  // 有环：剩余节点按稳定顺序追加。它们之间的边在下面算层时被忽略（上游还没定层）。
  for (const node of dagNodes) {
    if (!emitted.has(node)) order.push(node);
  }

  const layerOf = new Map<number, number>();
  for (const node of order) {
    const settled = incoming[node]!.filter((parent) => layerOf.has(parent));
    layerOf.set(node, settled.length > 0 ? Math.max(...settled.map((parent) => layerOf.get(parent)! + 1)) : 0);
  }

  const layerCount = Math.max(...layerOf.values()) + 1;
  const layers: number[][] = Array.from({ length: layerCount }, () => []);
  for (const node of order) layers[layerOf.get(node)!]!.push(node);
  return layers;
}
