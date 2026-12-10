/** 采购需求纯函数 — terminal/lab/factory 市场改造阶段 1。 */
import type { ProcurementDemand } from "../../kernel/global-cache";

/** 基础矿物集合 — 用于区分基础矿与中间产物/化合物的价格策略。 */
const BASE_MINERALS = new Set(["H", "O", "U", "L", "K", "Z", "X"]);

/** 中间产物集合 — 反应链的中间步骤产出（OH/ZK/UL/G）。 */
const INTERMEDIATE_COMPOUNDS = new Set(["OH", "ZK", "UL", "G"]);

/** 判断资源是否为基础矿物。 */
export function isBaseMineral(resource: string): boolean {
  return BASE_MINERALS.has(resource);
}

/** 判断资源是否为中间产物（OH/ZK/UL/G）。 */
export function isIntermediateCompound(resource: string): boolean {
  return INTERMEDIATE_COMPOUNDS.has(resource);
}

/**
 * 汇总多房间的采购需求表，按 priority 降序排序，过期需求清除。
 * 同资源的多个需求取最大 priority + 合并 amount（取 max 而非 sum 防重复计数）。

 * @param byRoom 按房名索引的需求表。
 * @param currentTick 当前 tick（用于过滤过期需求）。
 * @returns 按 priority 降序排列的去重需求列表。
 */
export function collectDemands(
  byRoom: Readonly<Record<string, ProcurementDemand[]>>,
  currentTick: number,
): ProcurementDemand[] {
  // resource → 合并后的需求（取 max priority + max amount）。
  const merged = new Map<string, ProcurementDemand>();

  for (const demands of Object.values(byRoom)) {
    for (const d of demands) {
      // 过期需求跳过（防僵尸需求无限累积）。
      if (d.deadline <= currentTick) continue;
      if (d.amount <= 0) continue;

      const existing = merged.get(d.resource);
      if (existing) {
        // 同资源：取更高的 priority 和更大的 amount。
        merged.set(d.resource, {
          resource: d.resource,
          priority: Math.max(existing.priority, d.priority),
          amount: Math.max(existing.amount, d.amount),
          deadline: Math.max(existing.deadline, d.deadline),
          reason: existing.priority >= d.priority ? existing.reason : d.reason,
        });
      } else {
        merged.set(d.resource, { ...d });
      }
    }
  }

  // 按 priority 降序排列。
  return Array.from(merged.values()).sort((a, b) => b.priority - a.priority);
}

export function collectRoomDemands(
  byRoom: Readonly<Record<string, ProcurementDemand[]>>,
  roomName: string,
  currentTick: number,
): ProcurementDemand[] {
  return collectDemands({ [roomName]: byRoom[roomName] ?? [] }, currentTick);
}

/**
 * 从反应链计划展开原料缺口需求（阶段 3 扩展：含中间产物）。
 *
 * 先累计全链每种原料的总需求，再扣除现有库存与上游计划产出；只有仍需外部
 * 补给的资源才发采购需求。重复原料不会被后一步覆盖，中间品也不会在上游
 * 可自产时重复购买。
 *
 * @param reactionPlan 反应链计划。
 * @param inventory 完整库存视图。
 * @param tick 当前 tick。
 * @param deadlineOffset 需求有效期。
 * @returns 采购需求列表（基础矿 + 中间产物缺口）。
 */
export function expandReactionDemands(
  reactionPlan: {
    steps: ReadonlyArray<{ input1: string; input2: string; output: string; amount: number }>;
    target: string;
    targetAmount: number;
  },
  inventory: Readonly<Record<string, number>>,
  tick: number,
  deadlineOffset: number,
): ProcurementDemand[] {
  const required: Record<string, number> = {};
  const plannedOutput: Record<string, number> = {};

  for (const step of reactionPlan.steps) {
    for (const input of [step.input1, step.input2]) {
      required[input] = (required[input] ?? 0) + step.amount;
    }
    plannedOutput[step.output] = (plannedOutput[step.output] ?? 0) + step.amount;
  }

  const demands: ProcurementDemand[] = [];
  for (const resource in required) {
    const grossNeed = required[resource] ?? 0;
    const covered = (inventory[resource] ?? 0) + (plannedOutput[resource] ?? 0);
    const deficit = grossNeed - covered;
    if (deficit <= 0) continue;

    // 基础矿 priority=25；中间产物 priority=20（市场买入是加速通道，
    // 不如自产经济 — 但缺料时比不产强）。
    const priority = isBaseMineral(resource) ? 25 : 20;
    demands.push({
      resource,
      amount: deficit,
      priority,
      deadline: tick + deadlineOffset,
      reason: "lab-reaction",
    });
  }

  return demands;
}

/**
 * 从 commodity 配方展开原料缺口需求。

 * @param targetResource 目标产物资源类型。
 * @param components 配方原料表（资源 → 单批用量）。
 * @param inventory 完整库存视图。
 * @param tick 当前 tick。
 * @param deadlineOffset 需求有效期（tick）。
 * @returns 采购需求列表（配方的非 energy 原料缺口）。
 */
export function expandCommodityDemands(
  _targetResource: string,
  components: Readonly<Record<string, number>>,
  inventory: Readonly<Record<string, number>>,
  tick: number,
  deadlineOffset: number,
): ProcurementDemand[] {
  const demands: ProcurementDemand[] = [];

  for (const [res, amount] of Object.entries(components)) {
    // energy 不买（走能量互济/危机能量买入通道）。
    if (res === RESOURCE_ENERGY) continue;

    const have = inventory[res] ?? 0;
    const deficit = amount - have;
    if (deficit <= 0) continue;

    demands.push({
      resource: res,
      amount: deficit,
      priority: 12, // commodity 原料：低优先级（非生存）。
      deadline: tick + deadlineOffset,
      reason: "factory-commodity",
    });
  }

  return demands;
}

// ─── 阶段 5：动态价格调整 ──────────────────────────────────

/**
 * 高优先级需求的价格上浮比例。

 * 当 demand.priority ≥ PRIORITY_BOOST_THRESHOLD 时，允许价格上限上浮
 * 以提高成交概率 — boost/war 需求的时间价值高于价格差异。
 */
const PRIORITY_BOOST_THRESHOLD = 30;

/** 高优先级需求的价格上浮系数（×1.5）。 */
const HIGH_PRIORITY_PRICE_MULTIPLIER = 1.5;

/**
 * 根据需求优先级动态调整买入价格上限（阶段 5）。

 * 策略：
 * - priority ≥ 30（boost/war 级）：价格上限上浮 50%（时间价值 > 价格差异）
 * - priority < 30（commodity/反应原料级）：维持基准价格

 * 调用方将调整值与资源的 fallback 价格上限取较小值，避免优先级加价越过价格红线。

 * @param basePrice 行情驱动的基准价格上限。
 * @param priority 需求优先级（0-100）。
 * @returns 调整后的价格上限。
 */
export function adjustMaxPrice(basePrice: number, priority: number): number {
  if (priority >= PRIORITY_BOOST_THRESHOLD) {
    return basePrice * HIGH_PRIORITY_PRICE_MULTIPLIER;
  }
  return basePrice;
}
