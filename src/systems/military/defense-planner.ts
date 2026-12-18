import { CONFIG } from "../../config";
import type { Priority, System, TickContext, RoomSnapshot } from "../../kernel/contracts";
import { createDefenseTasks, candidateToBuildTask } from "../../domain/layout/task-factory";
import {
  buildOccupiedPositionSet,
  buildObstaclePositionSet,
  precomputeStructureCounts,
  collectCompletedKeys,
  type ValidationOptions,
} from "../../domain/layout/validation";
import { computeMinCutDefense, MINCUT_ALGO_VERSION } from "../../domain/layout/min-cut-defense";
import { isTowerCovered, towerCoverageRatio } from "../../domain/defense/fortification";
import {
  planPerimeter,
  type PerimeterPlan,
  type PerimeterPos,
} from "../../domain/defense/perimeter";
import { globalCache, type MinCutCache, type ExitCache } from "../../kernel/global-cache";
import { COMPACT_CORE_V2 } from "../../domain/layout/templates/compact-core-v2";
import { isRoomInDefense } from "../../domain/layout/dismantle";
import { log } from "../../kernel/log";

/**
 * 防御规划器 — P3 独立系统，负责生成 rampart 建造任务（interval 10）。
 * 策略（Phase 5 升级）：优先 min-cut 算法（最少 rampart 封锁所有入侵路径）；
 * Min-cut 失败（割集过大/地形太开放）时 fallback 扇区防御。
 * CPU 优化（P1 修复）：min-cut 结果缓存 global heap，仅核心结构变化时重算；
 * bucket < 5000 完全跳过；buildQueue 已有 mincut key 时跳过计算；FIND_EXIT 缓存 heap。
 */
export const defensePlannerSystem: System = {
  name: "defense-planner",
  priority: 3 as Priority,
  interval: 10,

  run(ctx: TickContext): void {
    // P3 在 conserve/recovery 下不运行。
    if (ctx.budget.tier === "conserve" || ctx.budget.tier === "recovery") return;

    // Bucket 门禁 — 低于 5000 时完全跳过防御规划（非关键的 P3 工作，不能拖垮生存）。
    if (Game.cpu.bucket < 5000) return;

    for (const snapshot of ctx.snapshots()) {
      planDefense(snapshot, ctx.globalSiteCount);
    }
  },
};

/**
 * 把算法版本戳拼入 signature，让算法语义变更后旧缓存自然失效。

 * 旧 Memory（无版本前缀）与新计算的 signature 比较时不匹配，触发重算；
 * 新写入的 signature 含前缀，后续命中正常。无 Memory schema 变更。
 */
function withAlgoVersion(coreSig: string): string {
  return `${MINCUT_ALGO_VERSION}|${coreSig}`;
}

/** MinCutCache / ExitCache 接口已移至 kernel/global-cache.ts（GlobalCache 字段类型声明）。 */

/**
 * 获取或创建房间的 min-cut 缓存（缓存 key = roomName，存 global heap）。
 * 优先读 heap；Global Reset 后从 Memory 恢复 — 避免 bucket < 5000 时防御真空。
 */
function getMinCutCache(roomName: string): MinCutCache | undefined {
  const g = globalCache();
  if (g.__minCutCache?.[roomName]) return g.__minCutCache[roomName];

  const roomMem = Memory.rooms[roomName];
  if (roomMem?.minCut) {
    const stored = roomMem.minCut;
    const positions: { x: number; y: number }[] = [];
    for (let i = 0; i < stored.positions.length; i += 2) {
      positions.push({ x: stored.positions[i]!, y: stored.positions[i + 1]! });
    }
    const cache: MinCutCache = {
      signature: stored.sig,
      result: { rampartPositions: positions, complete: stored.complete },
      tick: 0,
    };
    // 写回 global heap
    if (!g.__minCutCache) g.__minCutCache = {};
    g.__minCutCache[roomName] = cache;
    return cache;
  }

  return undefined;
}
function setMinCutCache(roomName: string, cache: MinCutCache): void {
  const g = globalCache();
  if (!g.__minCutCache) g.__minCutCache = {};
  g.__minCutCache[roomName] = cache;

  // 同步到 Memory（跨 Global Reset 存活）
  const roomMem = Memory.rooms[roomName];
  if (roomMem) {
    const positions: number[] = [];
    for (const pos of cache.result.rampartPositions) {
      positions.push(pos.x, pos.y);
    }
    roomMem.minCut = {
      sig: cache.signature,
      positions,
      complete: cache.result.complete,
    };
  }
}

/**
 * 计算核心结构的签名 — 用于检测是否需要重算 min-cut。
 * 签名包含 spawns、extensions、storage、towers、links 的位置，只有这些结构变化才重算。
 * links 必须入签名：它们同时是 sink 集合的成员，新增一只 link 就该让周界重画，
 * 否则旧签名命中缓存，新 link 永远留在墙外。
 */
function computeCoreSignature(snapshot: import("../../kernel/contracts").RoomSnapshot): string {
  const parts: string[] = [];
  for (const s of snapshot.spawns) parts.push(`s${s.pos.x},${s.pos.y}`);
  for (const s of snapshot.extensions) parts.push(`e${s.pos.x},${s.pos.y}`);
  if (snapshot.storage) parts.push(`st${snapshot.storage.pos.x},${snapshot.storage.pos.y}`);
  for (const s of snapshot.towers) parts.push(`t${s.pos.x},${s.pos.y}`);
  for (const l of snapshot.links) parts.push(`l${l.pos.x},${l.pos.y}`);
  return parts.sort().join("|");
}

/** 防线不得抢占当前蓝图中任一未来 RCL 的结构 footprint。 */
export function buildProtectedLayoutPositions(
  layout: RoomMemory["layout"] | undefined,
): Set<number> {
  const protectedPositions = new Set<number>();
  if (layout?.anchor === undefined) return protectedPositions;
  const anchorX = Math.floor(layout.anchor / 50);
  const anchorY = layout.anchor % 50;
  for (const cell of COMPACT_CORE_V2.cells) {
    const x = anchorX + cell.dx;
    const y = anchorY + cell.dy;
    if (x >= 1 && x <= 48 && y >= 1 && y <= 48) {
      protectedPositions.add(x * 50 + y);
    }
  }
  return protectedPositions;
}

/**
 * 获取或缓存房间的出口位置（room.find(FIND_EXIT) 是全房扫描，缓存避免每 10 tick 重算；
 * 出口位置在房间地形不变时固定，1000 tick 过期）。
 */
function getCachedExits(room: Room, roomName: string): { x: number; y: number }[] {
  const g = globalCache();
  if (!g.__exitCache) g.__exitCache = {};
  const cached: ExitCache | undefined = g.__exitCache[roomName];
  if (cached && Game.time - cached.tick < 1000) {
    return cached.positions;
  }
  const positions = room.find(FIND_EXIT).map(p => ({ x: p.x, y: p.y }));
  g.__exitCache[roomName] = { positions, tick: Game.time };
  return positions;
}

/**
 * min-cut 割集位置可建造性预校验（纯函数，便于单元测试）。
 * 1. 出口格及紧邻出口格不可建 wall/rampart（Screeps 出口格 x/y=0|49，紧邻格 x/y=1|48
 *    可建但防御价值为零且 min-cut 常误选）；2. 已有 construction site 的位置跳过
 *    （避免重复入队 → 创建失败 → blocked）。
 */
export function isMinCutPositionBuildable(
  pos: { x: number; y: number },
  hasConstructionSite: boolean,
): boolean {
  if (pos.x <= 1 || pos.x >= 48 || pos.y <= 1 || pos.y >= 48) return false;
  if (hasConstructionSite) return false;
  return true;
}

/**
构建不可放置割集顶点的位置集合（出口格及紧邻出口格）。

 * 这些位置在 min-cut 算法中拆点边容量设为 INF（不可切割），
 * 算法自然选其他位置作为割集，保证生成的割集全部可建造。

 * 集合包含 x≤1 或 x≥48 或 y≤1 或 y≥48 的所有格子（packed = x*50+y）。
 * defense-planner 是 P3 低频系统（interval=10, bucket≥5000），遍历开销可接受。
 */
function buildBlockedPositions(): Set<number> {
  const blocked = new Set<number>();
  for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
      if (x <= 1 || x >= 48 || y <= 1 || y >= 48) {
        blocked.add(x * 50 + y);
      }
    }
  }
  return blocked;
}

/**
 * min-cut 整房墙的规划门槛。
 * RCL4 单塔时割集在塔火圈外（W39S55 实测 22–27 格）：rampart 会挡住敌方步行，
 * 反而把敌人挡在塔射程之外——敌人打墙、塔打不到；且 50 个 rampart 的维护成本巨大。
 * 因此 RCL4 只做核心 rampart 覆盖；RCL5+ 才规划 min-cut，且割集覆盖率必须 ≥
 * CONFIG.defense.minCutCoverageFloor，否则同样退回核心 bunker。
 */
export function shouldPlanMinCut(rcl: number): boolean {
  return rcl >= 5;
}

/** 已建屏障格（packed）：自有 wall 与 rampart。两者对敌人等价 —— 都是割集顶点。 */
function builtBarrierSet(snapshot: import("../../kernel/contracts").RoomSnapshot): {
  walls: Set<number>;
  ramparts: Set<number>;
  all: Set<number>;
} {
  const walls = new Set<number>();
  for (const w of snapshot.walls) walls.add(w.pos.x * 50 + w.pos.y);
  const ramparts = new Set<number>();
  for (const r of snapshot.ramparts) ramparts.add(r.pos.x * 50 + r.pos.y);
  return { walls, ramparts, all: new Set([...walls, ...ramparts]) };
}

/** 房间名的坐标方向：目标房相对本房的 (dx, dy)，符号即东西/南北（纯函数，便于单测）。 */
export function roomDirection(from: string, to: string): { dx: number; dy: number } {
  // W 数往西递增、E 数往东递增，两条经线在 W0|E0 之间相接：E 取 n+1、W 取 −n 才单调。
  const coord = (name: string): { x: number; y: number } => {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return { x: 0, y: 0 };
    return {
      x: m[1] === "E" ? Number(m[2]) + 1 : -Number(m[2]),
      y: m[3] === "S" ? Number(m[4]) + 1 : -Number(m[4]),
    };
  };
  const a = coord(from);
  const b = coord(to);
  return { dx: Math.sign(b.x - a.x), dy: Math.sign(b.y - a.y) };
}

/** 从 seeds 出发、只把自然墙当障碍的步数表（-1 = 不可达）。给周界通行口选位用。 */
function terrainDistance(
  seeds: readonly PerimeterPos[],
  isWallTerrain: (x: number, y: number) => boolean,
): Int32Array {
  const dist = new Int32Array(2500).fill(-1);
  const queue: number[] = [];
  for (const s of seeds) {
    const p = s.x * 50 + s.y;
    if (isWallTerrain(s.x, s.y) || dist[p]! >= 0) continue;
    dist[p] = 0;
    queue.push(p);
  }
  let head = 0;
  while (head < queue.length) {
    const p = queue[head++]!;
    const x = Math.floor(p / 50);
    const y = p % 50;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const np = nx * 50 + ny;
        if (dist[np]! >= 0 || isWallTerrain(nx, ny)) continue;
        dist[np] = dist[p]! + 1;
        queue.push(np);
      }
    }
  }
  return dist;
}

/**
 * 远矿方向的周界锚点 —— 每个在采远矿在「朝向它的那一边」给一个出境格，让通行口开在
 * 搬运工实际出境的方向上。
 *
 * 为什么需要：周界只给「被关在圈外的 container」开口。远矿房没有 container 锚点，
 * 通行口落在哪里全看割集排序 —— 只开出一个离主房storage 很远的口时，去另一边远矿的
 * 搬运工每趟都要先绕到那个口、再沿圈外绕回去。
 *
 * 锚点为什么取房间边缘的出口格而不是圈内的近处格：周界会把核心与一部分贴边的开阔地
 * 一起围进去，「朝向那一边离 storage 最近的格」完全可能落在圈内 —— 圈内锚点不缺通行口，
 * 开口逻辑对它无事可做。搬运工真正要去的是边缘出口，锚点放那里才对得上。
 * 取朝向那一边、只走自然地形离 storage 步数最近的非墙出口格；对角远矿取对应角。
 * 真正开在哪一格由 planPerimeter 按绕路最短挑。
 */
export function remoteGateAnchors(
  homeRoom: string,
  remoteRooms: readonly string[],
  getTerrain: (x: number, y: number) => boolean,
  hub: PerimeterPos | undefined,
): PerimeterPos[] {
  if (!hub || remoteRooms.length === 0) return [];
  const hubDist = terrainDistance([hub], getTerrain);
  const anchors: PerimeterPos[] = [];
  const seen = new Set<number>();
  for (const remote of remoteRooms) {
    const { dx, dy } = roomDirection(homeRoom, remote);
    if (dx === 0 && dy === 0) continue;
    const xEdge = dx < 0 ? 0 : dx > 0 ? 49 : -1;
    const yEdge = dy < 0 ? 0 : dy > 0 ? 49 : -1;
    // 直线相邻：只看朝向那一边的整条边（不含两端角）。对角相邻：只看对应角的 6×6 角块，
    // 外加离角点的距离，免得锚点滑到相邻的边上去。
    const corner = dx !== 0 && dy !== 0;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let v = 0; v <= 49; v++) {
      const nearX = Math.abs(v - xEdge) <= 5;
      const nearY = Math.abs(v - yEdge) <= 5;
      if (xEdge === v || (corner && nearX)) xs.push(v);
      if (yEdge === v || (corner && nearY)) ys.push(v);
      // 该轴没有朝向约束（直线相邻的另一轴）时整轴都看，但避开两个角。
      if (xEdge < 0 && v >= 6 && v <= 43) xs.push(v);
      if (yEdge < 0 && v >= 6 && v <= 43) ys.push(v);
    }
    let best: PerimeterPos | undefined;
    let bestCost = Infinity;
    for (const x of xs) {
      for (const y of ys) {
        if (getTerrain(x, y)) continue;
        const d = hubDist[x * 50 + y]!;
        if (d < 0) continue;
        // 8 邻接下同一条边上大量格步数相同（Chebyshev 平台），用曼哈顿距离做次序，
        // 把锚点拉到正对 hub 的那一格，而不是扫描到的第一格。
        const cost =
          (d + (corner ? 3 * Math.max(Math.abs(x - xEdge), Math.abs(y - yEdge)) : 0)) * 1000 +
          Math.abs(x - hub.x) +
          Math.abs(y - hub.y);
        if (cost < bestCost) {
          bestCost = cost;
          best = { x, y };
        }
      }
    }
    if (best) {
      const packed = best.x * 50 + best.y;
      if (!seen.has(packed)) {
        seen.add(packed);
        anchors.push(best);
      }
    }
  }
  return anchors;
}

/**
 * 不在当前割集上的已建 wall / 独立 rampart（packed）—— 旧割集的遗墙。
 * 只收「空地上的」屏障：叠在结构上的 rampart 是核心纵深，不在清理之列；
 * 蓝图 footprint 上的格也不动（将来要放建筑，清了又建是无谓 churn）。
 */
export function staleBarrierPositions(
  cut: readonly PerimeterPos[],
  walls: ReadonlySet<number>,
  ramparts: ReadonlySet<number>,
  structurePositions: ReadonlySet<number>,
): number[] {
  const inCut = new Set(cut.map(p => p.x * 50 + p.y));
  const out: number[] = [];
  for (const packed of walls) {
    if (!inCut.has(packed) && !structurePositions.has(packed)) out.push(packed);
  }
  for (const packed of ramparts) {
    if (!inCut.has(packed) && !structurePositions.has(packed)) out.push(packed);
  }
  return out.sort((a, b) => a - b);
}

/**
 * 周界划分的记忆化结果（房名 → 输入指纹与划分）。本系统每 10 拍对每个自有房跑一遍，
 * 而绝大多数拍里割集、已建屏障、锚点都没变 —— 绕路判定每轮要做十来次全房步数搜索，
 * 实测单次约 3ms，不记一下就是每拍白付约 0.5 CPU。输入指纹取割集缓存签名（已含核心
 * 结构、蓝图与已建屏障）加锚点与占用格来源的数量。
 */
const perimeterMemo = new Map<string, { key: string; plan: PerimeterPlan }>();

/** 输入没变就复用上次的划分；变了才重算并覆盖。纯记忆化，不改任何决策。 */
export function memoizedPerimeter(
  roomName: string,
  key: string,
  compute: () => PerimeterPlan,
): PerimeterPlan {
  const hit = perimeterMemo.get(roomName);
  if (hit && hit.key === key) return hit.plan;
  const plan = compute();
  perimeterMemo.set(roomName, { key, plan });
  return plan;
}

/** 每次规划最多拆几格遗墙 —— destroy 是同步操作，摊开到多个周期做。 */
const MAX_STALE_BARRIER_REMOVALS_PER_RUN = 2;

function planDefense(
  snapshot: import("../../kernel/contracts").RoomSnapshot,
  globalSiteCount: number,
): void {
  // 修复：RCL 门禁从 4 降为 3。
  // RCL3 是"刚有 Tower 但无 rampart"的最脆弱窗口期 — 一波突袭就破。
  // RCL3 时跳过昂贵的 min-cut，走扇区防御 fallback（少量 rampart 包围核心）。
  if (snapshot.rcl < 3) return;

  const room = Game.rooms[snapshot.roomName];
  if (!room) return;

  const roomMem = Memory.rooms[snapshot.roomName];
  if (!roomMem) return;

  const queue = roomMem.buildQueue ?? [];
  const protectedLayoutPositions = buildProtectedLayoutPositions(roomMem.layout);
  const existingKeys = new Set<string>();
  for (const t of queue) existingKeys.add(t.key);

  let added = false;

  // 核心结构 rampart 覆盖（P1：保护建筑不被直接攻击）──
  // rampart 可与建筑共格 — 在每个核心结构位置叠加 rampart，
  // 使敌方必须先拆 rampart 才能攻击建筑。独立于 min-cut/扇区路径封锁逻辑。
  added = addCoreRampartCoverage(queue, snapshot, existingKeys) || added;

  // RCL4 不规划新的 min-cut 整房墙，并清掉尚未落地的
  // queued/blocked mincut 任务（已建 rampart 与已建 site 保留）。
  const minCutAllowed = shouldPlanMinCut(snapshot.rcl);
  if (snapshot.rcl >= 4 && !minCutAllowed) {
    let removed = false;
    for (let i = queue.length - 1; i >= 0; i--) {
      const task = queue[i]!;
      if (
        task.key.startsWith("defense.mincut.") &&
        (task.state === "queued" || task.state === "blocked")
      ) {
        queue.splice(i, 1);
        removed = true;
      }
    }
    if (added || removed) roomMem.buildQueue = queue;
    return;
  }

  // 快速检查：buildQueue 已有未完成的 mincut 防御建筑 key → 跳过 min-cut 计算。
  // 旧格式 defense.mincut.wall.* 也匹配前缀检查，由 construction-manager 阻断。
  const mincutKeyCount = queue.filter(
    t => t.key.startsWith("defense.mincut.") && t.state !== "done" && t.state !== "blocked",
  ).length;

  // P0 修复：已有未完成的 mincut rampart 任务时跳过全部计算（任务存 Memory，跨 reset 存活，
  // 无需因 global cache 清空而重算）。核心结构已变时旧 rampart 会 ERR_INVALID_TARGET →
  // blocked → cleanTasks 清理后 mincutKeyCount 归零，自然触发重算。
  if (mincutKeyCount > 0) {
    if (added) roomMem.buildQueue = queue;
    return; // rampart 任务已在队列中，无需重算 min-cut
  }

  // mincutKeyCount == 0：所有 rampart 已建成或从未创建 — 检查缓存决定是否重算。
  const cached = getMinCutCache(snapshot.roomName);
  // 已建屏障进签名：墙每多建/少建一格，割集的「新建代价」就变，必须重画。
  // 收敛性：建墙只会让割集上的格更便宜，建完再算仍是同一条线（代价只降不升，
  // 同代价的备选线只会在更短的时候被换，换了也不会再换回来）。
  const built = builtBarrierSet(snapshot);
  const coreSig = `${computeCoreSignature(snapshot)}|layout:${[...protectedLayoutPositions].sort((a, b) => a - b).join(",")}|built:${[...built.all].sort((a, b) => a - b).join(",")}`;

  // 使用缓存的出口位置。
  const exitPositions = getCachedExits(room, snapshot.roomName);

  // 核心区域格（要保护的结构）。
  const corePositions: { x: number; y: number }[] = [];
  for (const s of snapshot.spawns) corePositions.push({ x: s.pos.x, y: s.pos.y });
  for (const s of snapshot.extensions) corePositions.push({ x: s.pos.x, y: s.pos.y });
  if (snapshot.storage)
    corePositions.push({ x: snapshot.storage.pos.x, y: snapshot.storage.pos.y });
  for (const s of snapshot.towers) corePositions.push({ x: s.pos.x, y: s.pos.y });

  // ── 策略 1：Min-Cut（最少 rampart 完全封锁）──
  // RCL3 跳过 min-cut — 核心结构少，扇区防御更快且够用。
  // min-cut 计算昂贵（图论算法），RCL3 的简单布局不值得这个成本。
  // RCL4 仅在近期玩家威胁时启用；RCL5+ 默认启用。
  if (minCutAllowed) {
    // 仅在缓存 miss 时执行昂贵的 min-cut 计算。
    let cutResult: { rampartPositions: { x: number; y: number }[]; complete: boolean };
    // 地形查询在缓存命中路径也要用（周界划分要判自然墙），故提到分支外。
    const terrain = room.getTerrain();
    const getTerrain = (x: number, y: number): boolean => terrain.get(x, y) === TERRAIN_MASK_WALL;

    if (cached && cached.signature === withAlgoVersion(coreSig)) {
      // 核心结构未变但 mincut key 为 0（可能任务被清理了）— 用缓存结果重新生成任务。
      cutResult = cached.result;
    } else {
      // 缓存 miss 或核心结构已变 — 执行 min-cut 计算。
      // 构建不可放置割集顶点的位置集合（出口格及紧邻出口格）。
      // 这些位置 min-cut 会设为不可切割，算法选其他位置作为割集，
      // 保证生成的割集全部可建造（与入队预校验双重保险）。
      const blockedPositions = buildBlockedPositions();
      for (const packed of protectedLayoutPositions) blockedPositions.add(packed);
      const computed = computeMinCutDefense(
        getTerrain,
        corePositions,
        exitPositions,
        CONFIG.defense.maxCutTiles,
        blockedPositions,
        built.all,
      );
      cutResult = {
        rampartPositions: computed.rampartPositions,
        complete: computed.complete,
      };
      // 缓存结果。signature 含算法版本戳，旧版本缓存自然失效。
      setMinCutCache(snapshot.roomName, {
        signature: withAlgoVersion(coreSig),
        result: cutResult,
        tick: Game.time,
      });
    }

    if (cutResult.complete) {
      // 位置评估——整房墙只有被塔火力覆盖才有意义。覆盖不足时，
      // 墙会把敌人挡在塔外（敌人打墙、塔打不到），不如只留核心 bunker。
      const coverage = towerCoverageRatio(cutResult.rampartPositions, snapshot.towers);
      if (coverage < CONFIG.defense.minCutCoverageFloor) {
        if (added) roomMem.buildQueue = queue;
        return; // 核心 coverage 已加；不建整房墙，也不走扇区 fallback
      }
      // Min-cut 成功：割集分 wall 主体 + rampart 通行口。
      //
      // 为什么主体用 wall：自有房 constructedWall 不衰减，同样血量是一次性投入；
      // rampart 每 100 tick 掉 300 hits，N 格周界要长期付 N×3×0.01 能量/拍。
      // 实测某 RCL7 双源房 61 格割集：全 rampart = 1.83 能量/拍永久税；
      // 按占用与连通性划分后是 50 wall + 11 rampart = 0.33 能量/拍（11 格是已被
      // container/link/road 占用的割集格，wall 不能与结构共存）。
      // 双源房毛收入天花板只有 20 能量/拍，这笔税直接决定 storage 能不能攒起来。
      //
      // 为什么通行口必须是 rampart：wall 挡自己也挡敌人，全 wall 会把源 container /
      // controller container 关在圈外，hauler 永远进不来。planPerimeter 用连通性验证
      // 逐个开口（不是启发式猜位置），保证围城之后自有物流仍然通到 storage。
      //
      // 已建 rampart/wall 位置跳过 — 缓存命中的再生成路径若不对照实建结构去重，
      // 会为已建成的割集位置重复入队（建 site 必失败 → blocked → purge →
      // 下周期再生成，幽灵任务无限 churn；core 覆盖路径同款去重，此处补齐）。
      const builtRamparts = built.ramparts;
      const builtWalls = built.walls;
      const hub: PerimeterPos | undefined = snapshot.storage
        ? { x: snapshot.storage.pos.x, y: snapshot.storage.pos.y }
        : undefined;

      // wall 不能与结构共存；已建 rampart 的格也保持 rampart（同格二者互斥）。
      const occupied = buildOccupiedPositionSet(
        snapshot,
        snapshot.minerals as readonly { pos: { x: number; y: number } }[],
      );
      for (const packed of builtRamparts) occupied.add(packed);
      // 割集上已建的 wall 不按「占用」处理：占用格会被强制当成通行口，可它立着的是墙，
      // 走不通。把它从占用集里拿掉，让通行口选位把它当普通候选 —— 选中后由下方拆墙补口。
      for (const packed of builtWalls) occupied.delete(packed);
      const anchors: { x: number; y: number }[] = snapshot.containers.map(c => ({
        x: c.pos.x,
        y: c.pos.y,
      }));
      // 在采远矿各给一个出境锚点，通行口开在搬运工实际走的那一边、绕路最短的位置。
      const remoteOps = roomMem.remoteOps;
      const activeRemotes = remoteOps
        ? Object.entries(remoteOps)
            .filter(([, op]) => op.state === "active")
            .map(([room]) => room)
        : [];
      anchors.push(...remoteGateAnchors(snapshot.roomName, activeRemotes, getTerrain, hub));
      const anchorKey = anchors
        .map(a => a.x * 50 + a.y)
        .sort((a, b) => a - b)
        .join(",");
      const plan = memoizedPerimeter(
        snapshot.roomName,
        // 割集缓存签名已含核心结构、蓝图与全部已建屏障；占用格只可能在结构增减时变。
        `${withAlgoVersion(coreSig)}|${anchorKey}|${occupied.size}`,
        () =>
          planPerimeter(
            cutResult.rampartPositions,
            getTerrain,
            occupied,
            anchors,
            hub,
            CONFIG.defense.maxPerimeterGates,
          ),
      );

      // 入队顺序必须是通行口在前、硬墙在后：后台配额每房只有 16 个名额，且队列里只要还有
      // 未完成的 mincut 任务本函数就早退、不补新任务。若先排 wall，先建起来的那批会把核心
      // 封死而通行口还没入队 —— 自有 hauler 被关在自己围城外，物流断。反过来先开通行口，
      // 围合永远是最后一步闭合，任何时刻都还走得出去。
      const perimeterTasks: { pos: { x: number; y: number }; wall: boolean }[] = [
        ...plan.ramparts.map(pos => ({ pos, wall: false })),
        ...plan.walls.map(pos => ({ pos, wall: true })),
      ];
      for (const { pos, wall } of perimeterTasks) {
        const packed = pos.x * 50 + pos.y;
        // 已建 rampart 或 wall 的位置跳过
        if (builtRamparts.has(packed) || builtWalls.has(packed)) continue;

        // 可建造性预校验 — 避免入队注定 blocked 的任务。
        const sites = room.lookForAt(LOOK_CONSTRUCTION_SITES, pos.x, pos.y);
        if (!isMinCutPositionBuildable(pos, sites.length > 0)) continue;

        const key = `defense.mincut.${wall ? "wall" : "rampart"}.${pos.x}.${pos.y}`;
        if (existingKeys.has(key)) continue;
        // Respect the background queue cap to avoid unbounded backlog.
        const backgroundQueued = queue.filter(
          t => (t.state === "queued" || t.state === "blocked") && t.priority >= 2,
        ).length;
        if (backgroundQueued >= CONFIG.construction.maxBackgroundQueuedPerRoom) break;
        queue.push({
          key,
          pos: { x: pos.x, y: pos.y, roomName: snapshot.roomName },
          structureType: wall ? STRUCTURE_WALL : STRUCTURE_RAMPART,
          priority: 2,
          state: "queued",
          attempts: 0,
          retryAt: 0,
          queuedAt: Game.time,
        });
        existingKeys.add(key);
        added = true;
      }
      // 当前割集已全部落地 ⇒ 可以动已建屏障了（没建完就拆会开天窗）。战时不拆（留作纵深）。
      // 两类要拆：① 通行口位置上立着 wall —— 通行口必须是 rampart，墙不拆掉口开不了；
      // ② 不在割集上的旧墙/独立 rampart —— 历次重画的遗墙，第一层已封闭，它们只是白占通行。
      if (
        cutResult.rampartPositions.every(p => built.all.has(p.x * 50 + p.y)) &&
        !isRoomInDefense(roomMem.colonyState)
      ) {
        const gateWalls = plan.ramparts
          .filter(p => builtWalls.has(p.x * 50 + p.y))
          .map(p => p.x * 50 + p.y);
        const structurePositions = new Set<number>();
        for (const p of protectedLayoutPositions) structurePositions.add(p);
        const removals = [
          ...gateWalls,
          ...staleBarrierPositions(
            cutResult.rampartPositions,
            builtWalls,
            builtRamparts,
            structurePositions,
          ),
        ].slice(0, MAX_STALE_BARRIER_REMOVALS_PER_RUN);
        for (const packed of removals) {
          const x = Math.floor(packed / 50);
          const y = packed % 50;
          const structures = room.lookForAt(LOOK_STRUCTURES, x, y);
          // 格上还有别的结构（container/road/link…）说明这不是空地遗墙，保留下个周期再看。
          if (structures.length !== 1) continue;
          const only = structures[0]!;
          if (only.structureType !== STRUCTURE_WALL && only.structureType !== STRUCTURE_RAMPART)
            continue;
          const found = only as StructureWall | StructureRampart;
          if (found.structureType === STRUCTURE_RAMPART && !(found as StructureRampart).my)
            continue;
          const result = found.destroy();
          if (result === OK) {
            log.info(
              "defense-planner",
              `[mincut] removed ${gateWalls.includes(packed) ? "wall on gate" : "stale barrier"} ` +
                `at ${snapshot.roomName} (${x},${y})`,
            );
          }
        }
      }
      if (added) {
        roomMem.buildQueue = queue;
      }
      return; // min-cut 成功，不需要 fallback
    }
  }

  // ── 策略 2：扇区防御（RCL3 的主路径 / RCL4+ 的 fallback）──
  const minerals = snapshot.minerals as readonly { pos: { x: number; y: number } }[];
  const occupiedSet = buildOccupiedPositionSet(snapshot, minerals);
  const validationOptions: ValidationOptions = {
    completedKeys: collectCompletedKeys(queue),
    // 审计修复：曾硬编码 0 —— 扇区防御路径完全绕过全局 site 配额
    // （validation.ts 对 globalSiteCount >= maxNormalLaneSites 返回 "site-limit"
    // 拒绝候选），帝国接近上限时此路径仍无限入队。接通 kernel 逐 tick
    // 汇总的真实计数，与 construction-manager / remote-mining-manager 同一口径。
    globalSiteCount,
    maxNormalLaneSites: CONFIG.construction.maxNormalLaneSites,
    minerals,
    structureCounts: precomputeStructureCounts(snapshot),
    occupiedSet,
    obstacleSet: buildObstaclePositionSet(snapshot),
  };

  // 防御线生成参数显式来自 CONFIG（治理：minRcl/半径/线长/条数可追溯）。
  const defenseCandidates = createDefenseTasks(
    snapshot,
    exitPositions,
    room,
    validationOptions,
    CONFIG.layout.defense,
  );

  for (const candidate of defenseCandidates) {
    if (existingKeys.has(candidate.key)) continue;
    // Respect the background queue cap to avoid unbounded backlog.
    const backgroundQueued = queue.filter(
      t => (t.state === "queued" || t.state === "blocked") && t.priority >= 2,
    ).length;
    if (backgroundQueued >= CONFIG.construction.maxBackgroundQueuedPerRoom) break;
    queue.push(candidateToBuildTask(candidate, Game.time));
    existingKeys.add(candidate.key);
    added = true;
  }

  if (added) {
    roomMem.buildQueue = queue;
  }
}

/**
 * 核心结构 rampart 纵深 — 在 spawn / storage / tower 位置生成 rampart 任务。

 * rampart 可与建筑共格，使敌方必须先拆 rampart 才能攻击建筑。
 * 用 snapshot.ramparts 去重，避免对已有 rampart 的位置重复入队。

 * 只覆盖这三类高价值目标，且它们是周界被破后的纵深，不是封锁手段本身 ——
 * 封锁由 min-cut 周界负责（见 planPerimeter）。

 * 返回是否新增了任务。
 */
function addCoreRampartCoverage(
  queue: BuildTask[],
  snapshot: RoomSnapshot,
  existingKeys: Set<string>,
): boolean {
  // 构建已有 rampart 位置集合（去重）
  const existingRampartPositions = new Set<number>();
  for (const r of snapshot.ramparts) {
    existingRampartPositions.add(r.pos.x * 50 + r.pos.y);
  }

  // 核心结构位置集合 —— 只留 spawn / storage / tower 作纵深。
  //
  // 为什么不再逐个盖 extension/link/container：周界封住后敌人根本到不了核心，
  // 叠盾只护住建筑自己那一格，而敌人站相邻格就能近战拆掉它 —— 叠盾本身不构成封锁。
  // 实测某 RCL7 房 74 个 rampart 里 63 个是这类叠盾，51 万 hits，而 56/56 核心建筑
  // 的相邻格敌人可达：保护价值为零，却长期付 74×3×0.01 = 2.22 能量/拍的衰减税。
  // 双源房净盈余只有 3–4 能量/拍，这笔税吃掉大半，storage 因此永远攒不起来。
  // 保留 spawn/storage/tower 是纵深（周界被破后拖住拆迁队），成本 6×0.03 = 0.18 能量/拍。
  const corePositions: { x: number; y: number }[] = [];
  for (const s of snapshot.spawns) corePositions.push({ x: s.pos.x, y: s.pos.y });
  if (snapshot.storage)
    corePositions.push({ x: snapshot.storage.pos.x, y: snapshot.storage.pos.y });
  for (const s of snapshot.towers) corePositions.push({ x: s.pos.x, y: s.pos.y });

  const maxBackgroundQueued = CONFIG.construction.maxBackgroundQueuedPerRoom;
  let added = false;
  for (const pos of corePositions) {
    // RCL4 单塔只覆盖核心圈；塔外的 container/link 盾（如远端 source container）
    // 既不进塔火力、又要维护，暂不建。RCL5+ 恢复全量 core coverage。
    if (snapshot.rcl === 4 && snapshot.towers.length > 0 && !isTowerCovered(pos, snapshot.towers)) {
      continue;
    }
    const packed = pos.x * 50 + pos.y;
    if (existingRampartPositions.has(packed)) continue;
    const key = `defense.core.rampart.${pos.x}.${pos.y}`;
    if (existingKeys.has(key)) continue;
    // Respect the background queue cap to avoid unbounded backlog.
    const backgroundQueued = queue.filter(
      t => (t.state === "queued" || t.state === "blocked") && t.priority >= 2,
    ).length;
    if (backgroundQueued >= maxBackgroundQueued) break;
    queue.push({
      key,
      pos: { x: pos.x, y: pos.y, roomName: snapshot.roomName },
      structureType: STRUCTURE_RAMPART,
      priority: 2,
      state: "queued",
      attempts: 0,
      retryAt: 0,
      queuedAt: Game.time,
    });
    existingKeys.add(key);
    added = true;
  }
  return added;
}
