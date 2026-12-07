/** Recovery Priority */

import type { FailureNode, FailureSeverity, FailureDomain } from "./failure-propagation";
import type { ImpactAnalysisResult } from "./failure-propagation";

// ─── 恢复动作 ──────────────────────────────────────────────

/** 恢复动作类型。
 *
 * 已废弃并移除的类型（无生产者，执行语义不可闭环 —— 见优化实施方案阶段 5）：
 * - `route_fix`：全仓从未有生产者产出，也不存在可维护的 route/path cache reset
 *   API；留在类型里只会产生永远执行不了的请求（落 unknown action type）。 */
export type RecoveryActionType =
  | "spawn_recovery" // 恢复 spawn（紧急孵化）
  | "logistics_fix" // 修复物流（补充 hauler）
  | "energy_redirect" // 重定向能量（跨房调拨）
  | "defense_response" // 防御响应
  | "population_rebuild" // 人口重建
  | "development_resume" // 发展恢复（controller 进度停摆：请求升级/建造产能）
  | "remote_stall" // 远矿暂停
  | "expansion_pause" // 扩张暂停
  | "terminal_trade" // 终端交易（买/卖）
  | "cpu_conserve" // CPU 降级
  | "manual_intervention" // 需要人工干预（终态告警，不自动恢复）
  | "auto_resolve"; // 已收摊确认（终态 ack，无需恢复动作）

/** 单个恢复动作。 */
/** 无房间维度的全局失败在幂等键里占的位置。 */
export const GLOBAL_ROOM = "global";

export interface RecoveryAction {
  /** 唯一标识。 */
  id: string;
  /** 动作类型。 */
  type: RecoveryActionType;
  /** 目标失败节点 ID。 */
  targetFailureId: string;
  /** 目标领域。 */
  domain: FailureDomain;
  /**
   * 受影响的房间；无房间维度时传 GLOBAL_ROOM。
   * 必填而非可选：幂等键要按房区分，而 targetFailureId 的形状在各生产者之间并不一致
   * （`failure:<dim>:<tick>` 与 `failure:colony:<room>:<tick>` 并存），从 id 里按位置
   * 解析会把房间分量读成维度名，导致多房同类危机塌成同一条记录。
   */
  room: string;
  /** 优先级分数（0..100，越高越优先）。 */
  priority: number;
  /** 预估成本（CPU/tick 或能量）。 */
  estimatedCost: number;
  /** 预估收益（恢复的概率 × 影响范围）。 */
  estimatedBenefit: number;
  /** ROI = benefit / cost。 */
  roi: number;
  /** 是否需要立即执行（不可延迟）。 */
  urgent: boolean;
  /** 预估恢复时间（tick）。 */
  estimatedRecoveryTime: number;
  /** 人类可读描述。 */
  description: string;
  /** 建议的恢复动作详情。 */
  recommendation: string;
  /**
   * 语义化根因标识（如 "spawn-starvation"、"ATTRITION"）—— 幂等键的第 4 段。
   *
   * 硬约束：**禁止含 tick / 随机量**（如 failureId 的 `failure:<dim>:<tick>` 形状）。
   * 键的身份判据必须跨周期稳定：同根因重放 → 同键幂等（不重复提交）；
   * 不同根因同 type/room → 不同键互不遮蔽（第 2 个根因的恢复不再被第 1 个挡住）；
   * 根因变化 → 新键新周期（旧记录由追踪表 retention 自然衰减）。
   * 用 failureId 当 rootCause 会把每次重采样都判成"新根因"，幂等性直接失效。
   *
   * 可选：生产者没有稳定语义字段（如 FailureNode 无 cause/kind 类字段）时可不填，
   * 幂等键退化为旧三段格式（向后兼容）。
   */
  rootCause?: string;
}

// ─── Cooldown 追踪 ────────────────────────────────────────

/** Cooldown 条目。 */
export interface CooldownEntry {
  /** 失败领域。 */
  domain: FailureDomain;
  /** 目标房间（可选）。 */
  room?: string;
  /** 上次尝试恢复的 tick。 */
  lastAttemptTick: number;
  /** 冷却时长（tick）。 */
  cooldownDuration: number;
  /** 尝试次数。 */
  attemptCount: number;
  /** 上次尝试是否成功。 */
  lastSuccess: boolean;
}

/** Cooldown 表。 */
export type CooldownTable = Map<string, CooldownEntry>;

/**
 * 生成 cooldown key。
 */
export function cooldownKey(domain: FailureDomain, room?: string): string {
  return room ? `${domain}:${room}` : domain;
}

/**
 * 检查某个恢复动作是否在冷却中（纯函数）。

 * @param cooldowns cooldown 表
 * @param domain 失败领域
 * @param room 目标房间（可选）
 * @param currentTick 当前 tick
 * @returns 是否在冷却中
 */
export function isOnCooldown(
  cooldowns: CooldownTable,
  domain: FailureDomain,
  room: string | undefined,
  currentTick: number,
): boolean {
  const key = cooldownKey(domain, room);
  const entry = cooldowns.get(key);
  if (!entry) return false;
  return currentTick < entry.lastAttemptTick + entry.cooldownDuration;
}

/**
 * 获取剩余冷却时间（tick）。
 */
export function remainingCooldown(
  cooldowns: CooldownTable,
  domain: FailureDomain,
  room: string | undefined,
  currentTick: number,
): number {
  const key = cooldownKey(domain, room);
  const entry = cooldowns.get(key);
  if (!entry) return 0;
  return Math.max(0, entry.lastAttemptTick + entry.cooldownDuration - currentTick);
}

/**
 * 记录一次恢复尝试（纯函数——返回新的 cooldown 表）。
 */
export function recordRecoveryAttempt(
  cooldowns: CooldownTable,
  domain: FailureDomain,
  room: string | undefined,
  currentTick: number,
  success: boolean,
  cooldownDuration: number = 200,
): CooldownTable {
  const key = cooldownKey(domain, room);
  const existing = cooldowns.get(key);
  const newEntry: CooldownEntry = {
    domain,
    room,
    lastAttemptTick: currentTick,
    cooldownDuration,
    attemptCount: (existing?.attemptCount ?? 0) + 1,
    lastSuccess: success,
  };
  const newTable = new Map(cooldowns);
  newTable.set(key, newEntry);
  return newTable;
}

// ─── 优先级计算 ────────────────────────────────────────────

/**
 * 房间能力表：缺少房间维度就无法安全执行的恢复动作类型。
 *
 * 依据 = recovery-execution-system 各 submit* 对 GLOBAL_ROOM 的**实际契约**（一对一）：
 *   - 拒签分支（spawn_recovery/logistics_fix/energy_redirect/population_rebuild/
 *     development_resume/defense_response）：无房动作被显式拒绝 → 放行只会制造
 *     「生成→拒→冷却→重试」死循环（私服实证 energy_redirect 3396 次），
 *     必须在规划层拦截。
 *   - **不在表内**的类型（按契约核对，勿凭直觉添加）：
 *     terminal_trade 对 GLOBAL_ROOM 是显式空操作**成功**（procurement:no-room）；
 *     remote_stall 的房间来自 targetFailureId；cpu_conserve 只记建议；
 *     expansion_pause 无条件成功；manual_intervention/auto_resolve 是终态 ack。
 *
 * 漂移防护：tests/unit/strategy/recovery-room-dimension-gate.test.ts 锁定全集，
 * 新增动作类型若漏登记，测试会红 —— 消灭"新动作又绕过规则"的口子。
 */
export const REQUIRES_ROOM_DIMENSION: ReadonlySet<RecoveryActionType> = new Set([
  "spawn_recovery",
  "logistics_fix",
  "energy_redirect",
  "population_rebuild",
  "development_resume",
  "defense_response",
]);

/**
 * 判断动作类型是否需要房间维度才能安全执行（能力表谓词）。

 * @param actionType 恢复动作类型
 * @returns true = 无房动作应在规划层拦截（记 structural_no_room），不放行到执行器
 */
export function requiresRoomDimension(actionType: RecoveryActionType): boolean {
  return REQUIRES_ROOM_DIMENSION.has(actionType);
}

/** 严重度权重。 */
const SEVERITY_WEIGHT: Record<FailureSeverity, number> = {
  info: 10,
  warning: 30,
  error: 60,
  critical: 100,
};

/** 领域权重（某些领域的失败影响更大）。 */
const DOMAIN_WEIGHT: Record<FailureDomain, number> = {
  energy: 1.5,
  logistics: 1.3,
  spawn: 1.4,
  colony: 1.2,
  // 发展停摆是慢性故障（触发要求 10000 拍无进度），排在 colony 之下：
  // 一个正在挨饿/掉人的房应当先被救，再谈爬级。
  development: 1.0,
  network: 1.1,
  threat: 1.3,
  cpu: 1.0,
  remote: 0.8,
  expansion: 0.6,
  terminal: 0.7,
  mineral: 0.7,
  defense: 1.4,
};

/** 恢复动作推荐映射。 */
const RECOVERY_RECOMMENDATIONS: Record<
  FailureDomain,
  { type: RecoveryActionType; recommendation: string; cost: number; time: number }
> = {
  energy: {
    type: "energy_redirect",
    recommendation: "redirect energy from surplus rooms via terminal or carrier",
    cost: 500,
    time: 200,
  },
  logistics: {
    type: "logistics_fix",
    recommendation: "spawn replacement hauler + verify route",
    cost: 300,
    time: 150,
  },
  spawn: {
    type: "spawn_recovery",
    recommendation: "emergency spawn [WORK,CARRY,MOVE] with available energy",
    cost: 200,
    time: 50,
  },
  colony: {
    type: "population_rebuild",
    recommendation: "rebuild population via spawn priority adjustment",
    cost: 800,
    time: 500,
  },
  // 不复用 colony→population_rebuild：它的实做请求的是 harvester（见 recovery-execution
  // submitPopulationRebuild），而发展停摆的典型病灶是"消费出口没了、能量在顶满溢出"
  // （线上实测幼房）—— 给花不出去的房子再加采集能力是反向动作。
  development: {
    type: "development_resume",
    recommendation: "request upgrader capacity (+ builder when the room has queued sites)",
    cost: 600,
    time: 400,
  },
  network: {
    type: "energy_redirect",
    recommendation: "rebalance network via agenda-manager allocation",
    cost: 100,
    time: 100,
  },
  threat: {
    type: "defense_response",
    recommendation: "activate defense: tower focus + defender spawn",
    cost: 1000,
    time: 10,
  },
  cpu: {
    type: "cpu_conserve",
    recommendation: "activate CPU conservation mode: skip P3 systems",
    cost: 0,
    time: 0,
  },
  remote: {
    type: "remote_stall",
    recommendation: "pause remote mining ops until route safe",
    cost: 0,
    time: 0,
  },
  expansion: {
    type: "expansion_pause",
    recommendation: "pause expansion until stability restored",
    cost: 0,
    time: 0,
  },
  terminal: {
    type: "terminal_trade",
    recommendation: "execute terminal trade to rebalance resources",
    cost: 200,
    time: 100,
  },
  mineral: {
    type: "terminal_trade",
    recommendation: "buy missing minerals via terminal market",
    cost: 500,
    time: 200,
  },
  defense: {
    type: "defense_response",
    recommendation: "activate safe mode + spawn defenders",
    cost: 1000,
    time: 5,
  },
};

// ─── 核心函数 ──────────────────────────────────────────────

/**
 * 计算单个失败的恢复优先级（纯函数）。

 * 优先级 = 严重度权重 × 领域权重 × 影响因子 × 紧急因子 × ROI 因素

 * @param failure 失败节点
 * @param rootCauses 根因检测结果（如果是根因，优先级更高）
 * @param impact 影响范围分析结果
 * @param cooldowns cooldown 表
 * @param currentTick 当前 tick
 * @returns 恢复动作（或 null 如果在冷却中）
 */
export function computeRecoveryPriority(
  failure: FailureNode,
  isRootCause: boolean,
  impact: ImpactAnalysisResult | null,
  cooldowns: CooldownTable,
  currentTick: number,
): RecoveryAction | null {
  // 检查冷却
  if (isOnCooldown(cooldowns, failure.domain, failure.room, currentTick)) {
    return null;
  }

  const severityW = SEVERITY_WEIGHT[failure.severity] ?? 30;
  const domainW = DOMAIN_WEIGHT[failure.domain] ?? 1.0;

  // 影响因子：受影响节点数
  const impactFactor = impact ? Math.min(2, 1 + impact.affectedNodes.length * 0.1) : 1;

  // 紧急因子：critical 且无 cooldown → urgent
  const urgent = failure.severity === "critical" || failure.severity === "error";

  // 根因优先：根因的优先级提升 50%
  const rootCauseBoost = isRootCause ? 1.5 : 1.0;

  // 获取恢复建议
  const rec = RECOVERY_RECOMMENDATIONS[failure.domain] ?? RECOVERY_RECOMMENDATIONS.energy;

  // ROI 计算
  const estimatedCost = rec.cost;
  const estimatedBenefit = severityW * domainW * impactFactor;
  const roi = estimatedCost > 0 ? estimatedBenefit / estimatedCost : estimatedBenefit;

  // 最终优先级分数
  const priority = Math.min(100, Math.round(severityW * domainW * impactFactor * rootCauseBoost));

  return {
    id: `recovery:${failure.id}`,
    type: rec.type,
    targetFailureId: failure.id,
    domain: failure.domain,
    room: failure.room ?? GLOBAL_ROOM,
    priority,
    estimatedCost,
    estimatedBenefit,
    roi,
    urgent,
    estimatedRecoveryTime: rec.time,
    description: failure.description,
    recommendation: rec.recommendation,
  };
}

/**
 * 对多个失败节点排序恢复优先级（纯函数）。

 * 排序规则：
 *   1. urgent 优先
 *   2. 根因优先（isRootCause）
 *   3. priority 分数降序
 *   4. ROI 降序（同分时）

 * @param failures 失败节点列表
 * @param rootCauseIds 根因节点 ID 集合
 * @param impacts 影响范围分析结果映射
 * @param cooldowns cooldown 表
 * @param currentTick 当前 tick
 * @returns 排序后的恢复动作列表（已过滤冷却中的）
 */
export function prioritizeRecovery(
  failures: readonly FailureNode[],
  rootCauseIds: ReadonlySet<string>,
  impacts: ReadonlyMap<string, ImpactAnalysisResult>,
  cooldowns: CooldownTable,
  currentTick: number,
): RecoveryAction[] {
  const actions: RecoveryAction[] = [];

  for (const failure of failures) {
    if (failure.resolved) continue;

    const isRoot = rootCauseIds.has(failure.id);
    const impact = impacts.get(failure.id) ?? null;

    const action = computeRecoveryPriority(failure, isRoot, impact, cooldowns, currentTick);

    if (action) actions.push(action);
  }

  // 排序：urgent → rootCause → priority desc → roi desc
  actions.sort((a, b) => {
    // urgent 优先
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    // 根因优先
    const aRoot = rootCauseIds.has(a.targetFailureId) ? 1 : 0;
    const bRoot = rootCauseIds.has(b.targetFailureId) ? 1 : 0;
    if (aRoot !== bRoot) return bRoot - aRoot;
    // priority 降序
    if (a.priority !== b.priority) return b.priority - a.priority;
    // ROI 降序
    return b.roi - a.roi;
  });

  return actions;
}
