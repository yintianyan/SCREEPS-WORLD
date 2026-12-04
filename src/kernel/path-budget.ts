/**
 * PathFinder 帝国级预算服务 — 全仓唯一的 PathFinder.search 入口。
 *
 * 背景：每房 maxSearchesPerRoomPerTick 只限调用次数，不构成帝国总 CPU 上限 ——
 * 次数相同的两次 search 成本可能差数倍（maxRooms/矩阵大小不同），且官方给出的
 * 「1 op ≈ 0.001 CPU」只是近似口径。本服务把所有 search 入口收敛到一处：
 * 按请求等级显式 maxOps、按帝国 ops 总预算与 CPU 余量拒签、累计观测账本
 * （stats.pathBudget）供现场校准单价。
 *
 * 拒签语义：返回 undefined，调用方沿既有降级路径（旧路径一步/直走/跳过本轮评估），
 * 不重试、不排队 —— 排队会把 CPU 峰值平移而不是削峰；下 tick 预算恢复自然补齐。
 */

import { CONFIG } from "../config";
import { globalCache, type PathBudgetLedger } from "./global-cache";
import { recordSkip } from "./memory";

/** 请求等级（按动作价值排序）：emergency 逃生/威胁规避 > commute 关键任务通勤
 * （携能交付/站桩/卡位升级）> normal 普通移动 > optional 可选的道路规划 >
 * intel 情报评估（room-observer 原显式 4000 ops 档）。 */
export type PathSearchTier = "emergency" | "commute" | "normal" | "optional" | "intel";

/** PathFinder.search 的目标描述（与引擎参数一致）。 */
export interface PathSearchGoal {
  pos: RoomPosition;
  range: number;
}

/**
 * 移动意图优先级 → 请求等级。阈值取 CONFIG.movement.trafficPriority 的语义分界
 * （flee=逃命最高；work/anchorStation/stuckEscalation/anchorMiner=交付与站桩），
 * 不另立一份阈值表。parked（0）与未登记优先级的走 optional。
 */
export function tierForMovePriority(priority: number): PathSearchTier {
  const p = CONFIG.movement.trafficPriority;
  if (priority >= p.flee) return "emergency";
  if (priority >= p.work) return "commute";
  if (priority > p.parked) return "normal";
  return "optional";
}

/** 账本建行/取行（global reset 丢失可接受 —— 观测断档本身也是信号）。 */
function ledger(): PathBudgetLedger {
  const g = globalCache();
  return (g.pathBudgetLedger ??= {
    requests: 0,
    executed: 0,
    ops: 0,
    cpu: 0,
    incomplete: 0,
    deniedOps: 0,
    deniedOpsByTier: {},
    deniedReserve: 0,
    deniedCpu: 0,
    deniedCpuByTier: {},
    opsThisTick: 0,
    opsTick: Game.time,
    opsThisTickByTier: {},
  });
}

/** Cpu API 的最小形状（mock 环境可能缺字段，不假设完整 Screeps 全局）。 */
type MinimalCpu = { getUsed?: () => number; limit?: number; tickLimit?: number };

function gameCpu(): MinimalCpu | undefined {
  return (Game as { cpu?: MinimalCpu }).cpu;
}

/** CPU 余量 = min(limit, tickLimit) − getUsed()。tickLimit 是 bucket 调整后的当拍
 * 终止上限 —— 只看 bucket 会高估余量（bucket 是跨 tick 额度，当拍仍有硬顶）。
 * mock 环境缺 cpu API 时按 Infinity 处理（额度闸失效，观测仍记账）。 */
function cpuHeadroom(): number {
  const cpu = gameCpu();
  if (!cpu || typeof cpu.getUsed !== "function") return Number.POSITIVE_INFINITY;
  const limit = Math.min(
    cpu.limit ?? Number.POSITIVE_INFINITY,
    cpu.tickLimit ?? Number.POSITIVE_INFINITY,
  );
  return limit - cpu.getUsed();
}

function deny(
  led: PathBudgetLedger,
  field: "deniedOps" | "deniedCpu",
  tierField: "deniedOpsByTier" | "deniedCpuByTier",
  skipTag: string,
  tier: PathSearchTier,
): void {
  led[field]++;
  led[tierField][tier] = (led[tierField][tier] ?? 0) + 1;
  recordSkip(skipTag);
}

/**
 * 带预算的 PathFinder.search。opts 透传引擎（roomCallback/plainCost/swampCost/
 * maxRooms 等），maxOps 由本服务按请求等级注入 —— 调用方不得自带 maxOps。
 * 拒签（返回 undefined）时调用方走降级路径；观测账本无论放行与否都记账。
 */
export function budgetedPathSearch(
  origin: RoomPosition,
  goal: PathSearchGoal,
  tier: PathSearchTier,
  opts: Omit<PathFinderOpts, "maxOps"> = {},
): PathFinderPath | undefined {
  const cfg = CONFIG.movement.pathBudget;
  const led = ledger();
  led.requests++;

  if (cfg.enabled) {
    const headroom = cpuHeadroom();
    const maxOps = cfg.maxOpsByTier[tier];
    // CPU 准入（评审修正：单次搜索成本预扣）：官方「1 op ≈ 0.001 CPU」只是近似且
    // 随服务器浮动，先验无法精确得知单次 search 的实际成本 —— 用保守系数
    // （cpuPerOpsEstimate）把本次 maxOps 折算成预估 CPU，要求扣除预估成本后
    // 仍高于地板（emergency 同样适用）。否则会出现「余量仅剩 1 CPU 时仍放行
    // 2000 ops 搜索」把当拍打穿地板的情况。
    const estimatedCpu = maxOps * cfg.cpuPerOpsEstimate;
    const floor = tier === "emergency" ? cfg.cpuEmergencyFloor : cfg.cpuHeadroomFloor;
    if (headroom - estimatedCpu < floor) {
      deny(led, "deniedCpu", "deniedCpuByTier", "movement/path-budget-cpu", tier);
      return undefined;
    }
    // 帝国 ops 总闸（emergency 豁免）：按本次 maxOps 预扣额度，防单个 tick 被
    // 高成本搜索连环击穿；实际消耗按 result.ops 回补口径记账（opsThisTick）。
    // 通勤保留额度：commute/emergency 可用全额；normal/optional/intel 只能用
    // 扣除 commuteReservedOps 后的余额 —— 防止低优先级搜索先耗尽总额度、
    // 挤占后到的关键通勤（系统调用次序不应决定通勤能否成行）。
    if (tier !== "emergency" && cfg.maxOpsPerTick > 0) {
      if (led.opsTick !== Game.time) {
        led.opsTick = Game.time;
        led.opsThisTick = 0;
        led.opsThisTickByTier = {};
      }
      const limit =
        tier === "commute" ? cfg.maxOpsPerTick : cfg.maxOpsPerTick - cfg.commuteReservedOps;
      if (led.opsThisTick + maxOps > limit) {
        // 保留额度是 ops 总闸的子规则：分开计数以便观测「保留额度是否真的
        // 救到了通勤」；skip 标签与总闸共用（同一拒签面）。
        if (led.opsThisTick + maxOps > cfg.maxOpsPerTick) {
          led.deniedOps++;
        } else {
          led.deniedReserve++;
        }
        led.deniedOpsByTier[tier] = (led.deniedOpsByTier[tier] ?? 0) + 1;
        recordSkip("movement/path-budget-ops");
        return undefined;
      }
    }
  }

  const maxOps = cfg.maxOpsByTier[tier];
  const before = gameCpu()?.getUsed?.() ?? 0;
  const result = PathFinder.search(origin, goal, { ...opts, maxOps });
  const cost = (gameCpu()?.getUsed?.() ?? 0) - before;
  led.executed++;
  led.ops += result.ops ?? 0;
  // 序列化边界纪律：cpu 累计在写入时一次性取整（3 位小数），域内不做多次换算。
  led.cpu = Math.round((led.cpu + cost) * 1000) / 1000;
  if (led.opsTick === Game.time) {
    led.opsThisTick += result.ops ?? 0;
    led.opsThisTickByTier[tier] = (led.opsThisTickByTier[tier] ?? 0) + (result.ops ?? 0);
  }
  if (result.incomplete) led.incomplete++;
  return result;
}
