/** 防御工事角色分类 — 纯函数，决定每个 wall/rampart 属于哪个维护档位。 */
import type { FortificationRole, RoomSnapshot } from "../../kernel/contracts";

/** 打包坐标为单数字 key（与 defense-planner 的 minCut 存储口径一致）。 */
export function packFortXY(x: number, y: number): number {
  return x * 50 + y;
}

/** 塔的有效攻击射程（Screeps TOWER range 上限）。 */
export const TOWER_COVERAGE_RANGE = 20;

/**
 * 位置是否在任一塔的火力圈内（Chebyshev ≤ 20）。
 * 塔外的墙会把敌方挡在火力圈外——敌人打墙、塔打不到，反而不如放进来杀。
 */
export function isTowerCovered(
  pos: { x: number; y: number },
  towers: readonly { pos: { x: number; y: number } }[],
): boolean {
  return towers.some(
    t => Math.max(Math.abs(t.pos.x - pos.x), Math.abs(t.pos.y - pos.y)) <= TOWER_COVERAGE_RANGE,
  );
}

/** 一组位置被塔覆盖的比例（0..1）；空集返回 0。 */
export function towerCoverageRatio(
  positions: readonly { x: number; y: number }[],
  towers: readonly { pos: { x: number; y: number } }[],
): number {
  if (positions.length === 0) return 0;
  let covered = 0;
  for (const p of positions) if (isTowerCovered(p, towers)) covered++;
  return covered / positions.length;
}

/** 分类上下文 — 位置集合，由 buildFortificationContext 预建。 */
export interface FortificationContext {
  /** min-cut 割集位置（来自 Memory.rooms[*].minCut.positions）。 */
  readonly minCutSet: ReadonlySet<number>;
  /** 核心结构位置（spawn/extension/storage/tower/link）。 */
  readonly coreSet: ReadonlySet<number>;
  /** 低值资产位置（container）。 */
  readonly utilitySet: ReadonlySet<number>;
  /** 纵深叠盾位置（spawn/storage/tower）—— 周界被破后拖住拆迁队的那一层。 */
  readonly strongholdSet: ReadonlySet<number>;
}

/**
 * 从快照 + min-cut 持久化数据构建分类上下文；每次维修决策构建一次
 * （O(结构数)，~100 项），无需跨 tick 缓存。minCutPositions 为扁平坐标
 * [x0,y0,x1,y1,...]，无数据传 undefined。
 */
export function buildFortificationContext(
  snapshot: Pick<
    RoomSnapshot,
    "spawns" | "extensions" | "towers" | "links" | "containers" | "storage"
  >,
  minCutPositions: readonly number[] | undefined,
): FortificationContext {
  const minCutSet = new Set<number>();
  if (minCutPositions) {
    for (let i = 0; i + 1 < minCutPositions.length; i += 2) {
      minCutSet.add(packFortXY(minCutPositions[i]!, minCutPositions[i + 1]!));
    }
  }

  const coreSet = new Set<number>();
  for (const s of snapshot.spawns) coreSet.add(packFortXY(s.pos.x, s.pos.y));
  for (const s of snapshot.extensions) coreSet.add(packFortXY(s.pos.x, s.pos.y));
  for (const s of snapshot.towers) coreSet.add(packFortXY(s.pos.x, s.pos.y));
  for (const s of snapshot.links) coreSet.add(packFortXY(s.pos.x, s.pos.y));
  if (snapshot.storage) coreSet.add(packFortXY(snapshot.storage.pos.x, snapshot.storage.pos.y));

  const utilitySet = new Set<number>();
  for (const c of snapshot.containers) utilitySet.add(packFortXY(c.pos.x, c.pos.y));

  const strongholdSet = new Set<number>();
  for (const s of snapshot.spawns) strongholdSet.add(packFortXY(s.pos.x, s.pos.y));
  for (const s of snapshot.towers) strongholdSet.add(packFortXY(s.pos.x, s.pos.y));
  if (snapshot.storage)
    strongholdSet.add(packFortXY(snapshot.storage.pos.x, snapshot.storage.pos.y));

  return { minCutSet, coreSet, utilitySet, strongholdSet };
}

/**
 * 该 rampart 是否仍属规划中的防线（周界格 / spawn-storage-tower 纵深）。
 *
 * 用途：新生 rampart 急救只灌规划内的盾。规划外的历史叠盾（例如逐个盖在
 * extension 上的那批）不再续命，让衰减自然清除 —— rampart 掉到 0 hits 自动消失，
 * 零能量代价，不需要线上拆墙。反之若继续无差别急救，它们会被永久钉在
 * bootstrap 线上，长期付衰减税却毫无封锁价值（叠盾只护建筑自己那一格，
 * 敌人站相邻格即可近战拆掉）。
 *
 * 无 min-cut 情报时（扇区防御房 / 尚未算出割集）一律视为规划内 —— 那些 rampart
 * 就是该房当时的防线，不能因为「没有割集情报」而放弃。
 */
export function isPlannedRampart(x: number, y: number, ctx: FortificationContext): boolean {
  if (ctx.minCutSet.size === 0) return true;
  const packed = packFortXY(x, y);
  return ctx.minCutSet.has(packed) || ctx.strongholdSet.has(packed);
}

/**
 * 分类单个防御工事；constructedWall 恒为 perimeter（不衰减的一次性路径封锁投资）。
 */
export function classifyFortification(
  x: number,
  y: number,
  isWall: boolean,
  ctx: FortificationContext,
): FortificationRole {
  if (isWall) return "perimeter";
  const packed = packFortXY(x, y);
  if (ctx.minCutSet.has(packed)) return "perimeter";
  if (ctx.coreSet.has(packed)) return "core";
  if (ctx.utilitySet.has(packed)) return "utility";
  // 未知位置：有 min-cut 情报时，割集外的散盾无防线价值 → utility；
  // 无情报（扇区防御房）时保守按周界 → 出口封锁 rampart 不降档。
  return ctx.minCutSet.size > 0 ? "utility" : "perimeter";
}

/**
 * 受袭姿态判定（战时闭环 — 帝国姿态 → 防御投资升档的统一口径）：
 * 本房真实受袭记忆（lastHostileAt 距今 < siegeMemoryTicks）恒触发升档 — 防御深度
 * 用真实威胁校准（既有行为不变）；帝国 war 姿态全局备战 — 本房未受袭也按受袭目标
 * 维护。fortify 不全局升档：单房一次 invader 目击不应烧全帝国墙血预算
 * （与 posture.ts 的 threatWindow 解耦同理）。posture 由调用方注入（纯函数不读 Memory）。
 */
export function resolveUnderSiege(
  posture: "develop" | "expand" | "fortify" | "war" | undefined,
  lastHostileAt: number | undefined,
  tick: number,
  siegeMemoryTicks: number,
): boolean {
  if (lastHostileAt !== undefined && tick - lastHostileAt < siegeMemoryTicks) return true;
  return posture === "war";
}
