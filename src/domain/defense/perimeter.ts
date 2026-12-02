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

/** 从 seeds 出发在 8 邻接下可达的格集合；barrier 内的格与自然墙不可进入。 */
function reachable(
  seeds: readonly PerimeterPos[],
  isWallTerrain: (x: number, y: number) => boolean,
  barrier: ReadonlySet<number>,
): Set<number> {
  const seen = new Set<number>();
  const queue: number[] = [];
  for (const s of seeds) {
    const p = pack(s.x, s.y);
    if (isWallTerrain(s.x, s.y) || barrier.has(p) || seen.has(p)) continue;
    seen.add(p);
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
      if (seen.has(np) || barrier.has(np) || isWallTerrain(nx, ny)) continue;
      seen.add(np);
      queue.push(np);
    }
  }
  return seen;
}

/** 该格是否与集合中某格 8 邻接。 */
function touches(x: number, y: number, set: ReadonlySet<number>): boolean {
  for (const [dx, dy] of DIRS8) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
    if (set.has(pack(nx, ny))) return true;
  }
  return false;
}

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
  const openReach = reachable([hub], isWallTerrain, new Set());
  const pending = anchors.filter(a => openReach.has(pack(a.x, a.y)));

  for (let round = 0; round < ordered.length && gates.size < maxGates; round++) {
    const barrier = barrierOf();
    const inside = reachable([hub], isWallTerrain, barrier);
    const stranded = pending.find(a => !inside.has(pack(a.x, a.y)));
    if (!stranded) break;

    const outside = reachable([stranded], isWallTerrain, barrier);
    let picked: number | undefined;
    for (const p of ordered) {
      const packed = pack(p.x, p.y);
      if (gates.has(packed)) continue;
      if (touches(p.x, p.y, outside) && touches(p.x, p.y, inside)) {
        picked = packed;
        break;
      }
    }
    // 找不到同时贴两侧的格 ⇒ 该锚点被自然墙与周界共同隔离，放弃它而不是死循环。
    if (picked === undefined) {
      const idx = pending.indexOf(stranded);
      if (idx >= 0) pending.splice(idx, 1);
      continue;
    }
    gates.add(picked);
  }

  return { walls: asWall(), ramparts: asRampart() };
}
