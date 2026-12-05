/** 周界形态划分 — 把 min-cut 割集分成 wall（不衰减）与 rampart（自有 creep 可穿、敌方受阻）。 */

/** 平面坐标。 */
export interface PerimeterPos {
  readonly x: number;
  readonly y: number;
}

/** 划分结果：walls 建硬墙，ramparts 建通行口/结构叠盾。两者并集 = 完整割集。 */
export interface PerimeterPlan {
  readonly walls: readonly PerimeterPos[];
  readonly ramparts: readonly PerimeterPos[];
}

/** 打包坐标（与 min-cut / defense-planner 同口径）。 */
function pack(x: number, y: number): number {
  return x * 50 + y;
}

/**
 * 引擎真实移动规则：8 邻接，且**只判目标格**是否障碍 —— 两个正交角落格都是墙时
 * 依然可以斜穿（官方 move intent 只 filter 目标格的 roomObjects，没有角落格判定）。
 * 早先本仓按「不能穿两面正交墙的对角」建图，图比现实稀疏，割集因此漏封：
 * 实测同一房同一核心，错规则割集 59 格而 56/56 核心建筑的相邻格敌人可达，
 * 按引擎真规则割集 61 格而 0/56 可达。周界判定必须用真规则，否则白建。
 */
const DIRS8: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** 从 seeds 出发在 8 邻接下的步数表（-1 = 不可达）；barrier 内的格与自然墙不可进入。 */
function distanceMap(
  seeds: readonly PerimeterPos[],
  isWallTerrain: (x: number, y: number) => boolean,
  barrier: ReadonlySet<number>,
): Int32Array {
  const dist = new Int32Array(2500).fill(-1);
  const queue: number[] = [];
  for (const s of seeds) {
    const p = pack(s.x, s.y);
    if (isWallTerrain(s.x, s.y) || barrier.has(p) || dist[p]! >= 0) continue;
    dist[p] = 0;
    queue.push(p);
  }
  let head = 0;
  while (head < queue.length) {
    const p = queue[head++]!;
    const x = Math.floor(p / 50);
    const y = p % 50;
    for (const [dx, dy] of DIRS8) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
      const np = pack(nx, ny);
      if (dist[np]! >= 0 || barrier.has(np) || isWallTerrain(nx, ny)) continue;
      dist[np] = dist[p]! + 1;
      queue.push(np);
    }
  }
  return dist;
}

/** 邻接格里在该侧步数表上的最小步数（无邻接格为 -1）。 */
function nearestNeighbor(packed: number, dist: Int32Array): number {
  const x = Math.floor(packed / 50);
  const y = packed % 50;
  let best = -1;
  for (const [dx, dy] of DIRS8) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
    const d = dist[pack(nx, ny)]!;
    if (d >= 0 && (best < 0 || d < best)) best = d;
  }
  return best;
}

/** 另开一个通行口至少要省下的步数；省得比这少不值得多付一格 rampart 的衰减。 */
export const PERIMETER_DETOUR_SLACK = 15;

/**
 * 把割集划分为 wall 与 rampart。
 *
 * 为什么不是全 rampart：rampart 每 100 tick 衰减 300 hits，维持 N 格周界要长期付
 * N×3×0.01 能量/拍；自有房 constructedWall 不衰减，同样血量是一次性投入。
 * 实测某 RCL7 双源房 61 格割集全 rampart 是 1.83 能量/拍的永久税，
 * 按占用与连通性划分后是 50 wall + 11 rampart = 0.33 能量/拍。
 *
 * 为什么不是全 wall：wall 挡自己也挡敌人，会把物流锚点（源 container、controller
 * container、远端 container）关在圈外，hauler 永远进不来。通行口必须是 rampart —
 * 自有 creep 可穿，敌方仍受阻，且落在塔火力圈内可被防守。
 *
 * 通行口不靠启发式猜，靠连通性验证：先把整个割集当 wall，逐个检查锚点能否到 hub，
 * 不通就把「同时邻接锚点侧与 hub 侧」的割集格转成 rampart，直到全通。
 * 这样「围城之后自己还能走」是构造性保证，换布局重跑也不会漏。
 * 开在哪一格按绕路挑：候选格里取「锚点到该格 + 该格到 hub」步数和最小的一格，
 * 而不是排序上的第一格 —— 后者会把通行口开在死角，让每趟搬运白绕几十拍。
 *
 * 「通」不等于「顺」：只按连通性开口，整个圈外只会有一个口，去另一边远矿的搬运工每趟
 * 都先绕到那个口、再沿圈外折返回去。所以连通之后再看绕路：某锚点经现有通行口到 hub
 * 的步数，比另开一个口能得到的步数还多出 DETOUR_SLACK 以上，就再开一个。
 *
 * @param cut min-cut 割集（完整封锁集）
 * @param isWallTerrain 自然墙查询
 * @param occupied 已被结构占用的格 —— wall 不能与结构共存，这些格只能是 rampart
 * @param anchors 需要能到达 hub 的物流锚点
 * @param hub 物流汇聚点（storage）；缺失时无法验证连通性，全部退化为 rampart
 * @param maxGates 通行口上限（CPU 与防线完整性的双重保险）
 */
export function planPerimeter(
  cut: readonly PerimeterPos[],
  isWallTerrain: (x: number, y: number) => boolean,
  occupied: ReadonlySet<number>,
  anchors: readonly PerimeterPos[],
  hub: PerimeterPos | undefined,
  maxGates: number,
): PerimeterPlan {
  const ordered = [...cut].sort((a, b) => pack(a.x, a.y) - pack(b.x, b.y));
  const cutSet = new Set(ordered.map(p => pack(p.x, p.y)));
  const gates = new Set<number>();

  // 已占用格强制 rampart：wall 与结构互斥，硬发 wall 任务只会 blocked。
  for (const p of ordered) {
    if (occupied.has(pack(p.x, p.y))) gates.add(pack(p.x, p.y));
  }

  const asRampart = () => ordered.filter(p => gates.has(pack(p.x, p.y)));
  const asWall = () => ordered.filter(p => !gates.has(pack(p.x, p.y)));

  // 无 hub（storage 未落成）无从验证连通性 —— 保守全 rampart，宁可付衰减也不堵死自己。
  if (!hub) return { walls: [], ramparts: ordered };

  const barrierOf = () => {
    const b = new Set<number>();
    for (const p of cutSet) if (!gates.has(p)) b.add(p);
    return b;
  };

  // 自然地形就到不了 hub 的锚点不是周界造成的，转通行口也救不回来 —— 先排除，
  // 否则循环会为它反复找不存在的候选格。
  // 落在割集上的锚点**不排除**：它虽被强制 rampart（可走），但「可走」不等于
  // 「连通到 hub」——最小割未必单层，该格可能只贴外侧。交给下面的连通性检查判。
  const openReach = distanceMap([hub], isWallTerrain, new Set());
  const pending = anchors.filter(a => openReach[pack(a.x, a.y)]! >= 0);

  for (let round = 0; round < ordered.length && gates.size < maxGates; round++) {
    const barrier = barrierOf();
    const inside = distanceMap([hub], isWallTerrain, barrier);

    /** 该锚点经现有通行口的绕行步数；不可达为 -1。 */
    const detourOf = (a: PerimeterPos): number => inside[pack(a.x, a.y)]!;

    /** 给锚点挑绕路最短的候选格及其步数；没有同时贴两侧的格为 undefined。 */
    const cheapestGate = (a: PerimeterPos): { packed: number; cost: number } | undefined => {
      const outside = distanceMap([a], isWallTerrain, barrier);
      let picked: { packed: number; cost: number } | undefined;
      for (const p of ordered) {
        const packed = pack(p.x, p.y);
        if (gates.has(packed)) continue;
        const fromAnchor = nearestNeighbor(packed, outside);
        const toHub = nearestNeighbor(packed, inside);
        if (fromAnchor < 0 || toHub < 0) continue;
        const cost = fromAnchor + toHub;
        if (!picked || cost < picked.cost) picked = { packed, cost };
      }
      return picked;
    };

    // 1) 被关在圈外的锚点优先 —— 不通是硬伤，不看绕路。
    const strandedIdx = pending.findIndex(a => detourOf(a) < 0);
    if (strandedIdx >= 0) {
      const picked = cheapestGate(pending[strandedIdx]!);
      // 找不到同时贴两侧的格 ⇒ 该锚点被自然墙与周界共同隔离，放弃它而不是死循环。
      if (!picked) {
        pending.splice(strandedIdx, 1);
        continue;
      }
      gates.add(picked.packed);
      continue;
    }
    if (pending.length === 0) break;

    // 2) 都连通之后再看绕路：取「另开一个口能省最多」的锚点。
    let best: { packed: number; saving: number } | undefined;
    for (const a of pending) {
      const current = detourOf(a);
      const gate = cheapestGate(a);
      if (!gate) continue;
      const saving = current - gate.cost;
      if (saving > PERIMETER_DETOUR_SLACK && (!best || saving > best.saving)) {
        best = { packed: gate.packed, saving };
      }
    }
    if (!best) break;
    gates.add(best.packed);
  }

  return { walls: asWall(), ramparts: asRampart() };
}
