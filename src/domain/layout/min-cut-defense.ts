/** Min-Cut 防御规划 — 用最少 rampart 封锁所有入侵路径。 */

/**
 * Min-Cut 算法版本戳：语义变更时递增，defense-planner 拼入缓存 signature
 * 使旧缓存自然失效，避免部署后读到修复前结果。
 * v2：修复超级源汇与 (49,49) 拆点冲突；v3：4 邻接 → 8 邻接 + 切角规则，
 * 修盲点：旧图忽略对角线路径，割集可能漏封对角线入侵。
 * v5：撤掉 v3 的切角规则 —— 引擎只判目标格，斜穿两墙之间是合法移动，
 * 掐对角边让图比现实稀疏、割集漏封（实测 56/56 核心建筑近战可达）。
 * v6：割集按「新建格数」计价而非按格数 —— 已建的 wall / 独立 rampart 算已付过钱的
 * 割集顶点。旧版对已建结构视而不见，最小割又不唯一，核心结构每变一次就可能在相邻
 * 一排重画一条新线，旧墙永不回收，周界越叠越厚（线上 RCL8 房 50 格墙里 25 格不在
 * 当前割集上）。
 */
export const MINCUT_ALGO_VERSION = "v6";

/**
 * 新建一格割集的代价（已建格记 1）。取 3 的含义：一条含 e 格已建结构的候选线，
 * 只要总格数不超过「全新最短线 + 2e/3」就会被选中 —— 复用旧墙，但不为省几格
 * 旧墙绕出一条长得多的防线。
 */
export const MINCUT_NEW_TILE_COST = 3;

/** Min-Cut 计算结果。 */
export interface MinCutResult {
  /** rampart 应放置的位置列表。 */
  readonly rampartPositions: { x: number; y: number }[];
  /** 最小割大小（= rampart 数量）。 */
  readonly cutSize: number;
  /** 是否成功（false = 无法完全封锁或割集过大，需 fallback）。 */
  readonly complete: boolean;
  /** 割集中尚需新建的格数（已建 wall / 独立 rampart 不计）。 */
  readonly newTiles: number;
}

/** 图节点 ID 编码：每个格 (x,y) 拆为 in/out 两个节点。 */
function nodeId(x: number, y: number, isOut: boolean): number {
  // 格索引 = x*50+y (0..2499)，in = idx*2, out = idx*2+1
  const idx = x * 50 + y;
  return idx * 2 + (isOut ? 1 : 0);
}

/** 邻接表边。 */
interface Edge {
  to: number;
  cap: number; // 残余容量
  rev: number; // 反向边在 adj[to] 中的索引
}

/** INF 容量（不可切割）。 */
const INF_CAP = 10000;

/**
 * 计算房间的最小割防御线。

 * @param getTerrain 地形查询 (x,y) → 是否墙
 * @param corePositions 核心区域格（要保护的结构位置）
 * @param exitPositions 房间出口格（敌人入口）
 * @param maxRamparts 最大允许**新建**割集格数（超过则放弃，返回 complete=false）；
 *   已建屏障不占这个名额
 */
export function computeMinCutDefense(
  getTerrain: (x: number, y: number) => boolean,
  corePositions: readonly { x: number; y: number }[],
  exitPositions: readonly { x: number; y: number }[],
  maxRamparts = 30,
  /**
   * 不可放置割集顶点的位置（packed x*50+y）— 其拆点边容量 INF（不可切割），
   * 算法自然选其他位置，保证割集全部可建造。典型：出口紧邻区域、已有 site。
   */
  blockedPositions?: ReadonlySet<number>,
  /**
   * 已有 wall / 独立 rampart 的格（packed）— 它们已经是现成的屏障，拆点边容量记 1
   * （已付过钱），未建格记 MINCUT_NEW_TILE_COST。缺席时退化为按格数的最小割。
   * 在 source/sink/blocked 上的结构不参与（这些格本来就不可能进割集）。
   */
  existingBarriers?: ReadonlySet<number>,
): MinCutResult {
  if (corePositions.length === 0 || exitPositions.length === 0) {
    return { rampartPositions: [], cutSize: 0, complete: false, newTiles: 0 };
  }

  // 1. 标记 source/sink 格
  const coreSet = new Set<number>();
  for (const p of corePositions) coreSet.add(p.x * 50 + p.y);
  const exitSet = new Set<number>();
  for (const p of exitPositions) exitSet.add(p.x * 50 + p.y);

  // 2. 收集所有非墙格（节点）
  const openTiles: { x: number; y: number }[] = [];
  const tileIndex = new Map<number, number>(); // packed → index in openTiles
  for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
      if (getTerrain(x, y)) continue;
      const packed = x * 50 + y;
      tileIndex.set(packed, openTiles.length);
      openTiles.push({ x, y });
    }
  }

  // 普通格拆点 0..4999；超级源汇占 5000/5001，邻接表 +2 容量防越界写入被静默丢弃。
  const nodeCount = 50 * 50 * 2; // 普通格拆点节点数（不含超级源汇）
  const adj: Edge[][] = Array.from({ length: nodeCount + 2 }, () => []);

  function addEdge(from: number, to: number, cap: number): void {
    adj[from]!.push({ to, cap, rev: adj[to]!.length });
    adj[to]!.push({ to: from, cap: 0, rev: adj[from]!.length - 1 });
  }

  // 3. 建图：拆点 + 邻接边
  for (const tile of openTiles) {
    const { x, y } = tile;
    const packed = x * 50 + y;
    const vIn = nodeId(x, y, false);
    const vOut = nodeId(x, y, true);

    // 拆点边 v_in→v_out：Source/Sink/blocked 容量 INF 不可切割，普通格容量 1。
    const isSource = exitSet.has(packed);
    const isSink = coreSet.has(packed);
    const isBlocked = blockedPositions?.has(packed) ?? false;
    const vertexCap =
      isSource || isSink || isBlocked
        ? INF_CAP
        : existingBarriers?.has(packed)
          ? 1
          : MINCUT_NEW_TILE_COST;
    addEdge(vIn, vOut, vertexCap);

    // 邻接边 v_out→neighbor_in（容量 INF）。8 邻接，且对角边**无条件连通**（只要目标格非墙）。
    // 引擎的 move intent 只 filter 目标格的 roomObjects 判障碍，没有任何角落格判定 ——
    // 两个正交角落格都是墙/rampart 时，creep 依然可以斜穿。
    // 早先这里按「不能穿两面正交墙的对角」掐掉对角边，图比现实稀疏 ⇒ 割集偏小 ⇒ 漏封：
    // 实测同一房同一核心，带切角规则的 59 格割集下 56/56 核心建筑的相邻格敌人可达
    // （敌人不必踩上 rampart，站旁边一格就能近战拆建筑），按引擎真规则的 61 格割集下 0/56 可达。
    // 只多 2 格，却从全漏变全封 —— 这条规则不能凭直觉加回来。

    // 正交 4 邻接（无切角限制）
    const orthogonal: ReadonlyArray<readonly [number, number]> = [
      [x + 1, y],
      [x - 1, y],
      [x, y + 1],
      [x, y - 1],
    ];
    for (const [nx, ny] of orthogonal) {
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) continue;
      if (getTerrain(nx, ny)) continue;
      addEdge(vOut, nodeId(nx, ny, false), INF_CAP);
    }

    // 对角线 4 邻接（与正交同规则：只判目标格）
    const diagonals: ReadonlyArray<readonly [number, number]> = [
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ];
    for (const [dx, dy] of diagonals) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) continue;
      if (getTerrain(nx, ny)) continue;
      addEdge(vOut, nodeId(nx, ny, false), INF_CAP);
    }
  }

  // 4. 超级源汇。关键：用 nodeCount/nodeCount+1（5000/5001），不能用 nodeCount-2/-1 —
  // nodeId(49,49,*) 占 4998/4999，旧实现超级源汇与之冲突：退化直连边 → maxFlow 爆炸、
  // 残余图 BFS 被污染 → 割集错误或恒 complete=false。
  const SUPER_SOURCE = nodeCount; // 5000，不与任何格冲突
  const SUPER_SINK = nodeCount + 1; // 5001

  for (const p of exitPositions) {
    if (getTerrain(p.x, p.y)) continue;
    const vOut = nodeId(p.x, p.y, true);
    addEdge(SUPER_SOURCE, vOut, INF_CAP);
  }
  for (const p of corePositions) {
    if (getTerrain(p.x, p.y)) continue;
    const vIn = nodeId(p.x, p.y, false);
    addEdge(vIn, SUPER_SINK, INF_CAP);
  }

  // 5. Edmonds-Karp 最大流。预分配 typed arrays + head/tail 队列，避免每轮增广重新分配。
  // totalNodes 必须含超级源汇（nodeCount+2）— 越界写入会被 typed array 静默丢弃：
  // visited/parent 恒 0 → BFS 找不到 SUPER_SINK → maxFlow 恒 0 → 恒 complete=false。
  const totalNodes = nodeCount + 2;
  let maxFlow = 0;

  const parent = new Int32Array(totalNodes);
  const parentEdgeIdx = new Int32Array(totalNodes);
  const visited = new Uint8Array(totalNodes);
  const bfsQueue = new Int32Array(totalNodes);

  function augment(): boolean {
    // 重置工作区（typed array fill 比 regular array 快）。
    visited.fill(0);
    parent.fill(-1);
    parentEdgeIdx.fill(-1);

    // 使用 head/tail 指针替代 shift()（shift 是 O(N)）。
    let head = 0;
    let tail = 0;
    bfsQueue[tail++] = SUPER_SOURCE;
    visited[SUPER_SOURCE] = 1;

    while (head < tail) {
      const u = bfsQueue[head++]!;
      if (u === SUPER_SINK) break;
      const edges = adj[u]!;
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i]!;
        if (e.cap <= 0 || visited[e.to]) continue;
        visited[e.to] = 1;
        parent[e.to] = u;
        parentEdgeIdx[e.to] = i;
        bfsQueue[tail++] = e.to;
      }
    }

    if (!visited[SUPER_SINK]) return false;

    // 回溯增广：先求路径瓶颈（顶点容量不再恒为 1，已建格与新建格容量不同）。
    let bottleneck = INF_CAP;
    let v = SUPER_SINK;
    while (v !== SUPER_SOURCE) {
      const u = parent[v]!;
      const e = adj[u]![parentEdgeIdx[v]!]!;
      if (e.cap < bottleneck) bottleneck = e.cap;
      v = u;
    }
    v = SUPER_SINK;
    while (v !== SUPER_SOURCE) {
      const u = parent[v]!;
      const e = adj[u]![parentEdgeIdx[v]!]!;
      e.cap -= bottleneck;
      adj[e.to]![e.rev]!.cap += bottleneck;
      v = u;
    }
    maxFlow += bottleneck;
    return true;
  }

  // 执行增广直到无路径，或代价已超过「maxRamparts 格全新」的上限。
  // 每次增广至少把一条顶点边榨干，增广次数 ≤ maxRamparts × MINCUT_NEW_TILE_COST。
  const costBudget = maxRamparts * MINCUT_NEW_TILE_COST;
  while (maxFlow <= costBudget) {
    if (!augment()) break;
  }

  // 6. 提取割集：从 SUPER_SOURCE 沿残余容量 > 0 的边 BFS，可达 v_in 中
  // v_in→v_out 已满载（残余=0）的格即割集。
  if (maxFlow > costBudget) {
    return { rampartPositions: [], cutSize: maxFlow, complete: false, newTiles: maxFlow };
  }

  // 复用预分配的 bfsQueue 和 visited（重置为 reachable）。
  const reachable = visited;
  reachable.fill(0);
  let rHead = 0;
  let rTail = 0;
  bfsQueue[rTail++] = SUPER_SOURCE;
  reachable[SUPER_SOURCE] = 1;
  while (rHead < rTail) {
    const u = bfsQueue[rHead++]!;
    for (const e of adj[u]!) {
      if (e.cap > 0 && !reachable[e.to]) {
        reachable[e.to] = 1;
        bfsQueue[rTail++] = e.to;
      }
    }
  }

  // 割集：v_in 可达但 v_out 不可达的普通格（非 source/sink）
  const rampartPositions: { x: number; y: number }[] = [];
  let newTiles = 0;
  for (const tile of openTiles) {
    const packed = tile.x * 50 + tile.y;
    if (coreSet.has(packed) || exitSet.has(packed)) continue;
    const vIn = nodeId(tile.x, tile.y, false);
    const vOut = nodeId(tile.x, tile.y, true);
    if (reachable[vIn] && !reachable[vOut]) {
      rampartPositions.push({ x: tile.x, y: tile.y });
      if (!existingBarriers?.has(packed)) newTiles++;
    }
  }

  return {
    rampartPositions,
    cutSize: rampartPositions.length,
    complete: newTiles <= maxRamparts && rampartPositions.length > 0,
    newTiles,
  };
}
