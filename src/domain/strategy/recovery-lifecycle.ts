/** Recovery Lifecycle */

import type { RecoveryAction, RecoveryActionType } from "./recovery-priority";
import { GLOBAL_ROOM, requiresRoomDimension } from "./recovery-priority";
import type { FailureNode, FailureDomain } from "./failure-propagation";

// ─── Recovery Action 生命周期 ──────────────────────────────

/** Recovery Action 执行状态。 */
export type RecoveryActionState =
  | "proposed" // 已产生但尚未验证/提交
  | "validated" // 验证通过（前置条件满足）
  | "submitted" // 已提交到执行系统
  | "executing" // 执行系统正在处理
  | "verifying" // 执行完成，验证 World State
  | "succeeded" // 验证通过，World State 已改善
  | "failed" // 验证失败或执行失败
  | "retryable" // 失败但可重试（资源不足等暂时性问题）
  | "terminal" // 不可恢复的失败（maxAttempts 烧穿 / 不可行）
  | "blocked"; // 被外部条件阻塞（威胁 / CPU 降级）

/** Recovery Action 追踪记录（跨 tick 持久，heap 存储）。 */
export interface RecoveryActionRecord {
  /** 关联的 RecoveryAction.id。 */
  actionId: string;
  /** 关联的 FailureNode.id。 */
  failureId: string;
  /** Correlation ID（供 Decision Trace 使用）。 */
  correlationId: string;
  /** Action 类型。 */
  type: RecoveryActionType;
  /** 目标领域。 */
  domain: FailureDomain;
  /** 目标房间。 */
  room?: string;
  /** 当前状态。 */
  state: RecoveryActionState;
  /** 尝试次数。 */
  attempts: number;
  /** 最大尝试次数。 */
  maxAttempts: number;
  /** 首次提交 tick。 */
  submittedAt: number;
  /** 最近一次状态变更 tick。 */
  updatedAt: number;
  /** 验证结果（verifying/succeeded/failed 时填充）。 */
  verificationResult?: RecoveryVerificationResult;
  /** 执行系统返回的追踪 ID（如 spawnRequestId / operationId）。 */
  executionRef?: string;
  /** 失败原因（failed/retryable/terminal/blocked 时填充）。 */
  failureReason?: string;
  /** 升级链：如果此 Action 失败并触发重新 Diagnosis，记录新 Action ID。 */
  escalatedTo?: string;
  /**
   * terminal 计数标记（heap 字段，不进 Memory schema）：首次转移到 terminal 时
   * 打上转移 tick。转移点计数 + 此标记 ⇒ 重复转移/重复扫描不会重复加数
   * （用户批复约束 3：terminal 计数只在状态真正转为 terminal 时记一次）。
   */
  terminalCountedAt?: number;
}

/** Recovery Action 追踪表（heap Map，跨 tick 持久）。 */
export type RecoveryActionTable = Map<string, RecoveryActionRecord>;

/**
 * 活跃记录的租约上限：超过这么久没有任何状态推进即判停滞。
 * 取 failed 档的保留时长同量级（1000 tick），保证"卡死的活跃记录"不会比"已失败的记录"
 * 活得更久 —— 后者本来就会在 1000 tick 后被清。
 */
export const ACTIVE_STALL_TICKS = 1000;

// ─── 房间能力门（B 方向：按动作能力拦截，非按维度一概拦截）──

/** 房间能力门的过滤结果（纯数据，观测写入由调用方系统层完成）。 */
export interface RoomDimensionGateResult {
  /** 可提交的动作子集（原序保留）。 */
  kept: RecoveryAction[];
  /** 被拦截的无房需房动作（调用方记 structural_no_room 观测，不创建执行记录）。 */
  blocked: RecoveryAction[];
}

/**
 * 房间能力门：无房 + 需房（requiresRoomDimension）的动作在**规划层**就不放行。
 *
 * executor 的 GLOBAL_ROOM 跳过是安全政策（保留为纵深防御），但让注定被拒的动作走
 * 「生成→拒→retryable→冷却→重试」死循环是纯浪费（私服实证 energy_redirect 3396 次），
 * 且烧穿在读数上不可见。本函数是纯函数 —— 拦截计数（structural_no_room，与执行拒签
 * 分类区分，语义是"规划层没有足够房间证据，因此没有生成需房动作"）由调用方在系统层
 * 经 kernel/memory.recordRecoveryRejection 写入，domain 层不触碰 Memory。
 *
 * 只过滤动作生成面：failure 节点保留完整诊断面（failureGraph/根因/自治指标照旧）。
 *
 * @param actions 优先级层输出的动作队列
 * @returns kept = 可提交的动作；blocked = 被拦截的无房需房动作
 */
export function filterRequiresRoomActions(
  actions: readonly RecoveryAction[],
): RoomDimensionGateResult {
  const kept: RecoveryAction[] = [];
  const blocked: RecoveryAction[] = [];
  for (const action of actions) {
    if (action.room === GLOBAL_ROOM && requiresRoomDimension(action.type)) {
      blocked.push(action);
      continue;
    }
    kept.push(action);
  }
  return { kept, blocked };
}

// ─── structural_no_room 连续无法归因的 streak 升级（阶段 E，BIZ-4）──

/**
 * 连续多少个评估周期"需房恢复需求无法归因到房间"后，发一次 escalation。
 *
 * 依据：恢复设计要求全局根因解析不出唯一房间时必须显式 manual_intervention /
 * 等待更多证据，不得静默丢弃。能力门（filterRequiresRoomActions）拦截即"等待更多
 * 证据"—— structural_no_room 观测已经是留痕，但若证据源永远不产出房间（如归因
 * 判据持续不满足），拦截会无限期持续；streak 达阈值把"还在等"升级成用户可见的
 * escalation 事件。数值取 5 = empire-health 5 个评估周期（interval 100t → 约 500t），
 * 与一次恢复尝试的闭环时长同量级，既过滤归因抖动又不会让人等太久。
 */
export const STRUCTURAL_NO_ROOM_ESCALATION_STREAK = 5;

/** streak 升级判定结果（纯数据；Memory/事件写入由调用方系统层完成）。 */
export interface StructuralNoRoomStreakResult {
  /** 新 streak 表（键 = `domain:type`；不改入参）。 */
  streaks: Map<string, number>;
  /** 本周期刚达阈值的键（同键连续达标只报一次；归因成功或条件消失后重新累计）。 */
  fired: Array<{
    /** streak 键（`domain:type`）。 */
    key: string;
    domain: string;
    actionType: string;
    /** 达阈值时的连续周期数（= STRUCTURAL_NO_ROOM_ESCALATION_STREAK）。 */
    streak: number;
  }>;
}

/**
 * 对账 structural_no_room 的连续无法归因周期数（纯函数）。
 *
 * 每个评估周期调用一次（empire-health-system 的 run），语义是"连续 N 周期"：
 *   - 本周期被能力门拦下的键（blocked）→ streak +1（同键一次对账只计 1，不按
 *     动作条数膨胀 —— 同周期多个同键 blocked 是同一件事）；
 *   - streak 恰好达 STRUCTURAL_NO_ROOM_ESCALATION_STREAK → 记入 fired（调用方
 *     发 escalation）。继续恶化（6、7…）不再重复报 —— 已发过的事件 + structural_no_room
 *     观测每周期照常累加，重复报只是噪声；
 *   - 本周期成功归因（kept 出现同 domain:type）→ 该键清零（归因打通 = 证据到位，
 *     旧 streak 不该延续到新病灶）；
 *   - 本周期既无 blocked 也无归因的键 → 移除（"连续"断了，下回合从 0 重新累计，
 *     防止久远旧 streak 让新病灶提前触发升级）。
 *
 * @param prev 上一周期的 streak 表（undefined = 首周期）
 * @param gate 本周期能力门过滤结果
 */
export function reconcileStructuralNoRoomStreak(
  prev: ReadonlyMap<string, number> | undefined,
  gate: RoomDimensionGateResult,
): StructuralNoRoomStreakResult {
  const streaks = new Map(prev ?? []);
  const fired: StructuralNoRoomStreakResult["fired"] = [];

  // 本周期被拦键集合（同键去重：一次对账 = 一个周期，不按动作条数计）
  const blockedKeys = new Set(gate.blocked.map(a => `${a.domain}:${a.type}`));

  for (const key of blockedKeys) {
    const next = (streaks.get(key) ?? 0) + 1;
    streaks.set(key, next);
    if (next === STRUCTURAL_NO_ROOM_ESCALATION_STREAK) {
      const [domain, actionType] = key.split(":");
      fired.push({ key, domain: domain ?? key, actionType: actionType ?? key, streak: next });
    }
  }

  // 归因成功 → 清零；条件消失 → 移除。两者都表现为删键。
  for (const k of gate.kept) streaks.delete(`${k.domain}:${k.type}`);
  for (const key of [...streaks.keys()]) {
    if (!blockedKeys.has(key)) streaks.delete(key);
  }

  return { streaks, fired };
}

// ─── Idempotency ──────────────────────────────────────────

/**
 * 生成稳定的 Idempotency Key。

 * 不使用随机 ID——基于 domain + room + actionType（+ rootCause）确定性生成。
 * 行为定义（阶段 E，BIZ-4 收口）：
 *   - rootCause 缺失 → 旧三段格式 `domain:type:room`（向后兼容，未接线生产者键不变）；
 *   - rootCause 存在 → 四段 `domain:type:room:rootCause`：
 *       · 同根因重放 → 同键幂等（不重复提交）；
 *       · 不同根因同 type/room → 不同键互不遮蔽（此前同房同类型动作互相去重，
 *         第二个根因的恢复永不发生 —— ABORT_REASON_MAP 里 ATTRITION/PLAN_TIMEOUT
 *         "互相屏蔽"的注释即此缺陷的实证）；
 *       · 根因变化 → 新键新周期（旧记录由追踪表 retention 衰减，不残留）。
 *   - rootCause 必须稳定（禁含 tick/随机量），否则重放不再幂等。

 * @param action RecoveryAction
 * @returns 稳定 key
 */
export function recoveryIdempotencyKey(action: RecoveryAction): string {
  // 房间来自 action.room，不从 targetFailureId 里按位置解析 —— 生产者的 id 形状并不
  // 统一（`failure:<dim>:<tick>` / `failure:colony:<room>:<tick>` / `war-abort:<room>`
  // 三种并存），旧实现固定取 split(":")[1]，在 colony 形状上拿到的是维度名，
  // 于是「三间房同类危机」塌成同一个键：第 2..N 间房的恢复永不发生。
  const base = `${action.domain}:${action.type}:${action.room}`;
  return action.rootCause ? `${base}:${action.rootCause}` : base;
}

/**
 * 检查 Action 是否已经在追踪表中（活跃状态）。

 * 活跃状态 = proposed/validated/submitted/executing/verifying。
 * succeeded/failed/terminal/blocked 的旧记录可以清理后重新创建。
 */
export function isActionActive(record: RecoveryActionRecord | undefined): boolean {
  if (!record) return false;
  return (
    record.state === "proposed" ||
    record.state === "validated" ||
    record.state === "submitted" ||
    record.state === "executing" ||
    record.state === "verifying"
  );
}

/**
 * 检查 RecoveryAction 是否应该被提交（Idempotency 检查）。

 * 规则：
 *   1. 追踪表中没有此 key → 可以提交
 *   2. 追踪表中有但状态为 succeeded/failed/terminal → 可以重新创建（新周期）
 *   3. 追踪表中有且状态为活跃 → 不重复提交
 *   4. 追踪表中有且状态为 retryable → 如果 cooldown 已过可以重试
 *   5. 追踪表中有且状态为 blocked → 冷却到期后可以重试（阶段 E 审计修复：
 *      blocked = 外部条件未满足而非动作失败，条件解除只能靠重试探测；
 *      旧实现永久拒绝，出路只剩 retention 清理的隐式删记录，恢复被无谓拖延）
 */
export function shouldSubmitAction(
  table: RecoveryActionTable,
  action: RecoveryAction,
  currentTick: number,
  cooldownDuration: number = 200,
): { submit: boolean; reason: string; existing?: RecoveryActionRecord } {
  const key = recoveryIdempotencyKey(action);
  const existing = table.get(key);

  if (!existing) {
    return { submit: true, reason: "new action" };
  }

  if (isActionActive(existing)) {
    return { submit: false, reason: "already active", existing };
  }

  if (existing.state === "retryable") {
    const cooldownEnd = existing.updatedAt + cooldownDuration;
    if (currentTick >= cooldownEnd) {
      return { submit: true, reason: "cooldown expired, retrying", existing };
    }
    return { submit: false, reason: `cooldown ${cooldownEnd - currentTick}t remaining`, existing };
  }

  if (existing.state === "succeeded") {
    return { submit: false, reason: "already succeeded", existing };
  }

  if (existing.state === "terminal") {
    return { submit: false, reason: "terminal failure — no retry", existing };
  }

  if (existing.state === "blocked") {
    // blocked = 外部条件未满足（威胁 / CPU 降级），不是动作本身的失败 ⇒ 冷却到期后
    // 重试探测条件是否解除（同 failed/retryable 语义）。每轮重试若再被拒为 blocked，
    // markBlocked 会刷新 updatedAt —— 记录不会在冷却窗口内被 retention 清掉；
    // 条件长期不解除时每窗一次提交尝试 + recordRecoveryRejection 留痕（有界、可见）。
    const cooldownEnd = existing.updatedAt + cooldownDuration;
    if (currentTick >= cooldownEnd) {
      return { submit: true, reason: "blocked cooldown expired, retrying", existing };
    }
    return {
      submit: false,
      reason: `blocked by external condition, cooldown ${cooldownEnd - currentTick}t remaining`,
      existing,
    };
  }

  // failed — 检查是否超过 maxAttempts
  if (existing.state === "failed") {
    if (existing.attempts >= existing.maxAttempts) {
      return { submit: false, reason: "max attempts exceeded", existing };
    }
    const cooldownEnd = existing.updatedAt + cooldownDuration;
    if (currentTick >= cooldownEnd) {
      return { submit: true, reason: "retry after failure cooldown", existing };
    }
    return { submit: false, reason: `cooldown ${cooldownEnd - currentTick}t remaining`, existing };
  }

  return { submit: false, reason: "unknown state", existing };
}

// ─── Action 状态转换 ────────────────────────────────────────

/**
 * 创建新的 Recovery Action 追踪记录。
 */
export function createActionRecord(
  action: RecoveryAction,
  tick: number,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
): RecoveryActionRecord {
  return {
    actionId: action.id,
    failureId: action.targetFailureId,
    correlationId: `rcv-${action.id}-${tick}`,
    type: action.type,
    domain: action.domain,
    // 房间只取 action.room —— 幂等键（:81）也是这么算的。
    // 从 targetFailureId 按位置解析会把房间分量读成**维度名**（id 形状在各生产者之间不一致，
    // 见 RecoveryAction.room 的注释），于是记录里挂着一个不存在的房名，下游按房取数全部落空。
    room: action.room,
    state: "proposed",
    attempts: 0,
    maxAttempts,
    submittedAt: tick,
    updatedAt: tick,
  };
}

/**
 * 转换 Action 状态（纯函数——返回新记录）。
 */
export function transitionAction(
  record: RecoveryActionRecord,
  newState: RecoveryActionState,
  tick: number,
  extra?: Partial<RecoveryActionRecord>,
): RecoveryActionRecord {
  return {
    ...record,
    state: newState,
    updatedAt: tick,
    ...extra,
  };
}

/**
 * 标记 Action 为已提交。
 */
export function markSubmitted(
  record: RecoveryActionRecord,
  tick: number,
  executionRef?: string,
): RecoveryActionRecord {
  return transitionAction(record, "submitted", tick, {
    executionRef,
    attempts: record.attempts + 1,
  });
}

/**
 * 标记 Action 为执行中。
 */
export function markExecuting(record: RecoveryActionRecord, tick: number): RecoveryActionRecord {
  return transitionAction(record, "executing", tick);
}

/**
 * 标记 Action 为验证中。
 */
export function markVerifying(record: RecoveryActionRecord, tick: number): RecoveryActionRecord {
  return transitionAction(record, "verifying", tick);
}

/**
 * 标记 Action 为成功。
 */
export function markSucceeded(
  record: RecoveryActionRecord,
  tick: number,
  verification: RecoveryVerificationResult,
): RecoveryActionRecord {
  return transitionAction(record, "succeeded", tick, {
    verificationResult: verification,
  });
}

/**
 * 标记 Action 为失败。
 */
export function markFailed(
  record: RecoveryActionRecord,
  tick: number,
  reason: string,
  retryable: boolean = false,
): RecoveryActionRecord {
  const state: RecoveryActionState = retryable
    ? "retryable"
    : record.attempts >= record.maxAttempts
      ? "terminal"
      : "failed";
  return transitionAction(record, state, tick, {
    failureReason: reason,
  });
}

/**
 * 标记 Action 为阻塞。
 */
export function markBlocked(
  record: RecoveryActionRecord,
  tick: number,
  reason: string,
): RecoveryActionRecord {
  return transitionAction(record, "blocked", tick, {
    failureReason: reason,
  });
}

// ─── Verification ─────────────────────────────────────────

/** Recovery 验证结果。 */
export type RecoveryVerificationResult =
  | "success" // World State 完全恢复
  | "partial" // 部分恢复（有改善但未达标）
  | "failed" // 无改善
  | "no_progress"; // 提交成功但 World State 零变化

/** Recovery 验证输入。 */
export interface RecoveryVerificationInput {
  /** Action 执行前的 World State 快照。 */
  beforeState: RecoveryWorldSnapshot;
  /** Action 执行后的 World State 快照。 */
  afterState: RecoveryWorldSnapshot;
  /** Recovery Action。 */
  action: RecoveryAction;
  /** 提交后经过的 tick 数。 */
  elapsedTicks: number;
}

/** Recovery World State 快照（用于验证的 Before/After 对比）。 */
export interface RecoveryWorldSnapshot {
  /** 帝国健康度分数（0..1）。 */
  healthScore: number;
  /** 健康度等级。 */
  healthLevel: string;
  /** 活跃失败数。 */
  activeFailureCount: number;
  /** 目标领域的健康度分数（0..1）。 */
  domainScore: number;
  /** 目标领域的健康度等级。 */
  domainLevel: string;
  /** 目标房间（如果适用）。 */
  room?: string;
  /** 房间能量可用量（如果适用）。 */
  energyAvailable?: number;
  /** 房间总人口。 */
  population?: number;
  /** 目标房 controller.progress（development_resume 的唯一验收量）。 */
  controllerProgress?: number;
  /** 物流投递率（0..1）。 */
  deliveryRate?: number;
  /** 远矿活跃运营数。 */
  activeRemoteOps?: number;
}

/**
 * 评估 Recovery 结果（纯函数）。

 * 判定逻辑：
 *   - domainLevel 从 critical/degraded 改善 → success 或 partial
 *   - domainLevel 未变但有其他指标改善 → partial
 *   - domainLevel 未变且无任何改善 → no_progress 或 failed
 *   - 提交后经过足够时间（> estimatedRecoveryTime）仍无改善 → failed

 * @param input 验证输入
 * @returns 验证结果
 */
export function evaluateRecoveryResult(
  input: RecoveryVerificationInput,
): RecoveryVerificationResult {
  const { beforeState, afterState, action, elapsedTicks } = input;

  // ── 1. 检查 domain level 是否改善 ──
  const levelRank: Record<string, number> = {
    critical: 1,
    degraded: 2,
    stable: 3,
    healthy: 4,
  };
  const beforeRank = levelRank[beforeState.domainLevel] ?? 0;
  const afterRank = levelRank[afterState.domainLevel] ?? 0;

  if (afterRank > beforeRank) {
    // 等级提升 → success
    return "success";
  }

  // ── 2. 检查 domain score 是否改善 ──
  const scoreDelta = afterState.domainScore - beforeState.domainScore;
  if (scoreDelta > 0.1) {
    // 分数显著改善（>10%） → partial
    return "partial";
  }

  // ── 3. 检查其他指标 ──
  const failureDelta = beforeState.activeFailureCount - afterState.activeFailureCount;
  if (failureDelta > 0) {
    // 活跃失败数减少 → partial
    return "partial";
  }

  // ── 4. 检查特定 Action 类型的指标 ──
  switch (action.type) {
    case "spawn_recovery":
    case "population_rebuild":
      // 检查人口是否增长
      if (beforeState.population !== undefined && afterState.population !== undefined) {
        const popDelta = afterState.population - beforeState.population;
        if (popDelta > 0) return "partial";
      }
      break;
    case "development_resume":
      // 发展恢复的验收只看一件事：controller 进度又开始动了。
      // （人口/投递率这些间接量在"消费出口没了"的病灶下会一起好看，不能用来判它。）
      if (
        beforeState.controllerProgress !== undefined &&
        afterState.controllerProgress !== undefined &&
        afterState.controllerProgress > beforeState.controllerProgress
      ) {
        return "partial";
      }
      break;
    case "logistics_fix":
      // 检查投递率是否改善
      if (beforeState.deliveryRate !== undefined && afterState.deliveryRate !== undefined) {
        const rateDelta = afterState.deliveryRate - beforeState.deliveryRate;
        if (rateDelta > 0.05) return "partial";
      }
      break;
    case "energy_redirect":
      // 检查能量是否增加
      if (beforeState.energyAvailable !== undefined && afterState.energyAvailable !== undefined) {
        const energyDelta = afterState.energyAvailable - beforeState.energyAvailable;
        if (energyDelta > 100) return "partial";
      }
      break;
    case "remote_stall":
      // remote_stall 的目标是暂停（不是恢复）—— 检查活跃远矿数是否减少
      if (beforeState.activeRemoteOps !== undefined && afterState.activeRemoteOps !== undefined) {
        const opsDelta = beforeState.activeRemoteOps - afterState.activeRemoteOps;
        if (opsDelta > 0) return "success"; // 暂停成功 = success
      }
      break;
  }

  // ── 5. 无任何改善 ──
  if (elapsedTicks > action.estimatedRecoveryTime * 2) {
    // 超过 2 倍预估恢复时间仍无改善 → failed
    return "failed";
  }

  // ── 6. 提交成功但还没到恢复时间 → no_progress ──
  return "no_progress";
}

// ─── Retry Policy ─────────────────────────────────────────

/** Retry 分类。 */
export type RetryClassification =
  | "retryable" // 可重试（暂时性问题：资源不足、spawn 忙）
  | "non_retryable" // 不可重试（永久性问题：body 超容量、目标消失）
  | "blocked" // 被阻塞（威胁/CPU 降级——等待外部条件解除）
  | "resource_constrained" // 资源受限（能量不足——等待能量恢复）
  | "threat_blocked"; // 威胁阻塞（需要先处理威胁）

/** Retry Policy 配置。 */
export interface RetryPolicy {
  /** 最大尝试次数。 */
  maxAttempts: number;
  /** 冷却时长（tick）。 */
  cooldownDuration: number;
  /** Retry 分类。 */
  classification: RetryClassification;
}

/** 未列类型的默认尝试上限（域常量，不进 CONFIG —— 数值调整属需人工批复的项目红线）。 */
export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * 按动作类型的重试上限表（阶段 E 审计产出，域常量）。
 *
 * 未列类型统一用 DEFAULT_MAX_ATTEMPTS（3）。跨类型差异只在有明确业务理由时设：
 *   - manual_intervention 0：终态告警，根本不执行，重试无意义；
 *   - auto_resolve 1：终态 ack（执行层特判直落 succeeded，此值仅兜底）；
 *   - remote_stall / expansion_pause / cpu_conserve 1：单次请求/建议类动作，
 *     语义上没有"再试一次"，失败即落终态告警；
 *   - energy_redirect 2：单次成本高（500 能量）且失败多为结构性（无 storage /
 *     distributor 已在岗），结构性失败多试无益，烧穿即 terminal 告警止损；
 *   - population_rebuild 2：单次成本最高（800 能量，每试孵一窝 creep），
 *     快速烧穿避免重复铺人口；
 *   - development_resume 2：触发它的停摆判据要 10000 拍才成立、冷却已给 1000 拍，
 *     两次已覆盖两轮孵化闭环，再多只是重复下单；
 *   - defense_response 5：防御窗口时效性强、单次成本低（冷却仅 50t），威胁态势
 *     变化快，需要比默认更宽的重试窗口。
 * spawn_recovery / logistics_fix / terminal_trade 无差异化理由 → 默认 3（不列）。
 */
export const MAX_ATTEMPTS_BY_TYPE: Partial<Record<RecoveryActionType, number>> = {
  manual_intervention: 0,
  auto_resolve: 1,
  remote_stall: 1,
  expansion_pause: 1,
  cpu_conserve: 1,
  energy_redirect: 2,
  population_rebuild: 2,
  development_resume: 2,
  defense_response: 5,
};

/** 冷却时长与重试分类映射（maxAttempts 统一取 MAX_ATTEMPTS_BY_TYPE，不在此重复）。 */
const DEFAULT_RETRY_POLICIES: Record<RecoveryActionType, Omit<RetryPolicy, "maxAttempts">> = {
  spawn_recovery: { cooldownDuration: 100, classification: "retryable" },
  logistics_fix: { cooldownDuration: 200, classification: "retryable" },
  energy_redirect: { cooldownDuration: 300, classification: "retryable" },
  defense_response: { cooldownDuration: 50, classification: "retryable" },
  population_rebuild: { cooldownDuration: 500, classification: "retryable" },
  // 触发它的那条停摆本身要 10000 拍才成立，所以冷却给长（1000 拍）：
  // 一次请求的孵化+通勤+开工闭环约几百拍，短冷却只会重复下单。
  development_resume: { cooldownDuration: 1000, classification: "retryable" },
  remote_stall: { cooldownDuration: 0, classification: "non_retryable" },
  expansion_pause: { cooldownDuration: 0, classification: "non_retryable" },
  terminal_trade: { cooldownDuration: 200, classification: "retryable" },
  cpu_conserve: { cooldownDuration: 0, classification: "non_retryable" },
  manual_intervention: { cooldownDuration: 0, classification: "non_retryable" },
  auto_resolve: { cooldownDuration: 0, classification: "non_retryable" },
};

/**
 * 获取 Action 的 Retry Policy。
 * maxAttempts 来源：MAX_ATTEMPTS_BY_TYPE（未列类型用 DEFAULT_MAX_ATTEMPTS）。
 */
export function getRetryPolicy(actionType: RecoveryActionType): RetryPolicy {
  const base = DEFAULT_RETRY_POLICIES[actionType] ?? DEFAULT_RETRY_POLICIES.auto_resolve!;
  return {
    ...base,
    maxAttempts: MAX_ATTEMPTS_BY_TYPE[actionType] ?? DEFAULT_MAX_ATTEMPTS,
  };
}

/**
 * 分类失败原因 → Retry Classification。
 */
export function classifyFailure(
  reason: string,
  actionType: RecoveryActionType,
): RetryClassification {
  const lower = reason.toLowerCase();

  if (lower.includes("threat") || lower.includes("hostile") || lower.includes("attack")) {
    return "threat_blocked";
  }
  if (lower.includes("energy") || lower.includes("resource")) {
    return "resource_constrained";
  }
  if (lower.includes("cpu") || lower.includes("bucket") || lower.includes("tier")) {
    return "blocked";
  }
  if (lower.includes("not found") || lower.includes("gone") || lower.includes("destroyed")) {
    return "non_retryable";
  }
  if (lower.includes("busy") || lower.includes("queue") || lower.includes("timeout")) {
    return "retryable";
  }

  return DEFAULT_RETRY_POLICIES[actionType]?.classification ?? "retryable";
}

// ─── Recovery Budget ───────────────────────────────────────

/** Recovery Budget 输入。 */
export interface RecoveryBudgetInput {
  /** 当前 tick。 */
  tick: number;
  /** 可用 CPU 预算（剩余 bucket）。 */
  cpuBudget: number;
  /** 帝国总能量储备。 */
  empireEnergyReserve: number;
  /** 活跃 Recovery Action 数量。 */
  activeRecoveryCount: number;
  /** 单次 Recovery 最大 CPU 成本。 */
  maxCpuPerRecovery: number;
  /** 单次 Recovery 最大能量成本。 */
  maxEnergyPerRecovery: number;
}

/** Recovery Budget 判定结果。 */
export interface RecoveryBudgetResult {
  /** 是否允许执行 Recovery。 */
  allowed: boolean;
  /** 允许的 Recovery 数量上限。 */
  maxConcurrent: number;
  /** 允许的单次能量成本上限。 */
  energyBudget: number;
  /** 原因。 */
  reason: string;
}

/**
 * 评估 Recovery Budget（纯函数）。

 * 规则：
 *   - CPU bucket < 1000 → 不允许任何 Recovery（保命优先）
 *   - 帝国能量储备 < 500 → 只允许 spawn_recovery（生存级）
 *   - 活跃 Recovery 数 ≥ 5 → 不再新增（避免风暴）
 *   - 低价值远矿房持续失败 → RECOVERY_UNVIABLE
 */
export function evaluateRecoveryBudget(input: RecoveryBudgetInput): RecoveryBudgetResult {
  // CPU 门槛
  if (input.cpuBudget < 1000) {
    return { allowed: false, maxConcurrent: 0, energyBudget: 0, reason: "CPU bucket too low" };
  }

  // 并发上限
  const maxConcurrent = Math.min(5, Math.floor(input.cpuBudget / 500));
  if (input.activeRecoveryCount >= maxConcurrent) {
    return {
      allowed: false,
      maxConcurrent,
      energyBudget: 0,
      reason: `max concurrent reached (${input.activeRecoveryCount}/${maxConcurrent})`,
    };
  }

  // 能量预算
  const energyBudget = Math.min(
    input.maxEnergyPerRecovery,
    Math.floor(input.empireEnergyReserve * 0.1), // 最多用 10% 储备
  );

  if (input.empireEnergyReserve < 500) {
    return {
      allowed: true,
      maxConcurrent: 1,
      energyBudget: 0, // 只允许零成本 Recovery（如 cpu_conserve）
      reason: "low energy — only zero-cost recovery allowed",
    };
  }

  return {
    allowed: true,
    maxConcurrent,
    energyBudget,
    reason: "budget available",
  };
}

/** Recovery Unviability 判定输入。 */
export interface RecoveryUnviabilityInput {
  /** 目标房间。 */
  room: string;
  /** 失败领域。 */
  domain: FailureDomain;
  /** 累计尝试次数。 */
  totalAttempts: number;
  /** 累计投入资源。 */
  totalInvested: number;
  /** 累计恢复时间（tick）。 */
  totalRecoveryTime: number;
  /** 当前 tick。 */
  tick: number;
}

/** Recovery Unviability 判定结果。 */
export interface RecoveryUnviabilityResult {
  /** 是否判定为不可恢复。 */
  unviable: boolean;
  /** 原因。 */
  reason: string;
  /** 建议动作。 */
  recommendation: string;
}

/**
 * 评估 Recovery 是否不可行（纯函数）。

 * 规则：
 *   - 累计尝试 > 10 → unviable
 *   - 累计投入 > 5000 能量且无改善 → unviable
 *   - 累计恢复时间 > 5000 tick 且无改善 → unviable
 */
export function evaluateRecoveryUnviability(
  input: RecoveryUnviabilityInput,
): RecoveryUnviabilityResult {
  if (input.totalAttempts > 10) {
    return {
      unviable: true,
      reason: `too many attempts (${input.totalAttempts})`,
      recommendation: `abandon recovery for ${input.room}:${input.domain} — mark as permanently degraded`,
    };
  }

  if (input.totalInvested > 5000 && input.totalRecoveryTime > 5000) {
    return {
      unviable: true,
      reason: `excessive investment (${input.totalInvested} energy, ${input.totalRecoveryTime} ticks)`,
      recommendation: `abandon recovery for ${input.room}:${input.domain} — ROI negative`,
    };
  }

  return { unviable: false, reason: "viable", recommendation: "continue recovery" };
}

// ─── Recovery Escalation ───────────────────────────────────

/** Escalation 输入。 */
export interface EscalationInput {
  /** 失败的 Recovery Action Record。 */
  failedRecord: RecoveryActionRecord;
  /** 关联的 FailureNode。 */
  failureNode: FailureNode;
  /** 当前活跃的所有 Failure 节点。 */
  allFailures: readonly FailureNode[];
  /** 当前 tick。 */
  tick: number;
}

/** Escalation 结果。 */
export interface EscalationResult {
  /** 是否需要升级（重新 Diagnosis）。 */
  shouldEscalate: boolean;
  /** 升级原因。 */
  reason: string;
  /** 建议的新 Action 类型（如果需要改变方向）。 */
  suggestedActionType?: RecoveryActionType;
  /** 建议的新目标领域（如果根因变了）。 */
  suggestedDomain?: FailureDomain;
}

/**
 * 评估是否需要 Recovery Escalation（纯函数）。

 * 规则：
 *   - 同一 Action 失败 ≥ 2 次 → 重新 Diagnosis
 *   - Action 类型是 spawn_recovery 但失败原因是能量不足 → 应该先修 Energy
 *   - Action 类型是 logistics_fix 但失败原因是威胁 → 应该先修 Defense
 *   - 累计 3+ 次不同 Action 都失败 → 标记整个领域为 unviable
 */
export function evaluateEscalation(input: EscalationInput): EscalationResult {
  const { failedRecord, failureNode: _failureNode, tick: _tick } = input;

  // ── 1. 同一 Action 失败 ≥ 2 次 ──
  if (failedRecord.attempts >= 2 && failedRecord.state === "failed") {
    // 重新 Diagnosis：可能根因不是当前 domain
    const reason = failedRecord.failureReason ?? "unknown";

    // spawn 失败因为能量不足 → 先修 Energy
    if (
      failedRecord.type === "spawn_recovery" &&
      (reason.includes("energy") || reason.includes("resource"))
    ) {
      return {
        shouldEscalate: true,
        reason: `spawn failed due to energy — root cause may be energy, not spawn`,
        suggestedActionType: "energy_redirect",
        suggestedDomain: "energy",
      };
    }

    // logistics 失败因为威胁 → 先修 Defense
    if (
      failedRecord.type === "logistics_fix" &&
      (reason.includes("threat") || reason.includes("hostile"))
    ) {
      return {
        shouldEscalate: true,
        reason: `logistics failed due to threat — root cause may be defense`,
        suggestedActionType: "defense_response",
        suggestedDomain: "defense",
      };
    }

    // 通用升级：标记为需要重新 Diagnosis
    return {
      shouldEscalate: true,
      reason: `action failed ${failedRecord.attempts} times — re-diagnose root cause`,
    };
  }

  // ── 2. Action 到达 terminal 状态 ──
  if (failedRecord.state === "terminal") {
    return {
      shouldEscalate: true,
      reason: `action reached terminal state — must find alternative recovery path`,
    };
  }

  return {
    shouldEscalate: false,
    reason: "no escalation needed",
  };
}

// ─── 清理过期记录 ───────────────────────────────────────────

/**
 * 清理过期的 Recovery Action 记录（防止 Map 无限增长）。

 * 清理规则：
 *   - succeeded 记录保留 500 tick 后清理
 *   - failed/terminal 记录保留 1000 tick 后清理
 *   - blocked 记录保留 500 tick 后清理
 *   - 活跃记录不清理

 * @param table Recovery Action 追踪表
 * @param currentTick 当前 tick
 * @returns 新的追踪表（不可变更新）
 */
export function cleanupRecoveryTable(
  table: RecoveryActionTable,
  currentTick: number,
): RecoveryActionTable {
  const RETENTION = {
    succeeded: 500,
    failed: 1000,
    terminal: 1000,
    blocked: 500,
  };

  const newTable = new Map(table);

  for (const [key, record] of newTable) {
    if (isActionActive(record)) {
      // 活跃租约：executing/verifying 之类状态本身没有出口 —— 执行引用消失、被别的
      // 系统抢改、验证分支永不返回，都会让记录永久留在表里，而
      // evaluateRecoveryBudget 的 maxConcurrent（≤5）按活跃记录数封顶，攒满即
      // 拒绝一切新恢复 = 全帝国恢复能力死锁。长期无推进的一律落成 failed，
      // 交回既有的 maxAttempts / cooldown 通道处理。
      if (currentTick - record.updatedAt <= ACTIVE_STALL_TICKS) continue;
      record.state = "failed";
      record.failureReason = `stalled: no progress for ${ACTIVE_STALL_TICKS} ticks`;
      record.updatedAt = currentTick;
    }

    const retention = RETENTION[record.state as keyof typeof RETENTION] ?? 500;
    if (currentTick - record.updatedAt > retention) {
      newTable.delete(key);
    }
  }

  // 安全上限：最多保留 100 条记录
  if (newTable.size > 100) {
    // 删除最老的记录
    const sorted = [...newTable.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const toRemove = sorted.slice(0, newTable.size - 100);
    for (const [key] of toRemove) {
      newTable.delete(key);
    }
  }

  return newTable;
}

// ─── 统计 ──────────────────────────────────────────────────

/** Recovery 统计数据。 */
export interface RecoveryStats {
  /** 活跃 Action 数。 */
  activeCount: number;
  /** 成功 Action 数 —— **整表快照**：记录在保留期内每次调用都会被数到，不能当事件增量累加。 */
  succeededCount: number;
  /** 本拍新跃迁到 succeeded 的次数（record.updatedAt === currentTick）。消费侧累计请用这个。 */
  succeededThisTick: number;
  /** 本拍新成功记录贡献的恢复时长之和（tick）。 */
  recoveryTimeThisTick: number;
  /** 失败 Action 数（累计）。 */
  failedCount: number;
  /** 终态 Action 数。 */
  terminalCount: number;
  /** 阻塞 Action 数。 */
  blockedCount: number;
  /** 总尝试次数。 */
  totalAttempts: number;
  /** 平均恢复时间（tick）。 */
  avgRecoveryTime: number;
}

/**
 * 从追踪表计算统计数据（纯函数）。
 */
export function computeRecoveryStats(
  table: RecoveryActionTable,
  currentTick: number,
): RecoveryStats {
  let activeCount = 0;
  let succeededCount = 0;
  let succeededThisTick = 0;
  let recoveryTimeThisTick = 0;
  let failedCount = 0;
  let terminalCount = 0;
  let blockedCount = 0;
  let totalAttempts = 0;
  let totalRecoveryTime = 0;

  for (const record of table.values()) {
    totalAttempts += record.attempts;

    if (isActionActive(record)) {
      activeCount++;
    } else if (record.state === "succeeded") {
      succeededCount++;
      totalRecoveryTime += record.updatedAt - record.submittedAt;
      if (record.updatedAt === currentTick) {
        succeededThisTick++;
        recoveryTimeThisTick += record.updatedAt - record.submittedAt;
      }
    } else if (record.state === "failed" || record.state === "retryable") {
      failedCount++;
    } else if (record.state === "terminal") {
      terminalCount++;
    } else if (record.state === "blocked") {
      blockedCount++;
    }
  }

  const avgRecoveryTime = succeededCount > 0 ? Math.round(totalRecoveryTime / succeededCount) : 0;

  return {
    activeCount,
    succeededCount,
    succeededThisTick,
    recoveryTimeThisTick,
    failedCount,
    terminalCount,
    blockedCount,
    totalAttempts,
    avgRecoveryTime,
  };
}

// ─── 升级（escalation）清单：把"我自己修不好"变成跨部署的持久痕迹 ───

/**
 * 一条升级记录 = 一个「房 × 域 × 动作类型」的慢性失败案例，而不是一次失败。
 *
 * 为什么必须有：升级判定此前只变成一行 console log，而它读的 `recoveryActionTable` 是 heap
 * —— 一次部署就把"哪项恢复失败了、试了几次、是否已判不可恢复"整个抹掉。日志会滚掉，
 * Memory 里的这条清单不会。与 E5 修的是同一族问题：**信号存在但不留痕**。
 */
export interface EscalationEntry {
  /** 受影响的房；无房间维度时为 GLOBAL_ROOM。 */
  room: string;
  /** 失败领域。 */
  domain: string;
  /** 烧穿重试预算的动作类型。 */
  actionType: string;
  /** 该案例首次被记录的 tick。 */
  firstAt: number;
  /** 最近一次重复出现的 tick。 */
  lastAt: number;
  /** 该案例被记录的次数（同一房同域同类型的累计，不是逐拍追加）。 */
  repeats: number;
  /** 最近一次的 attempts 计数。 */
  attempts: number;
  /** 是否已判不可恢复（terminal）。 */
  terminal: boolean;
}

/** 清单条数上限（按 lastAt 淘汰最旧的案例）：宁可丢历史也不撑爆 Memory。 */
export const ESCALATIONS_CAP = 12;

/** 同一案例多久重报一次事件（防刷屏；清单条目本身每次都更新）。 */
export const ESCALATION_EVENT_HEARTBEAT_TICKS = 2000;

export interface EscalationUpsertInput {
  room: string;
  domain: string;
  actionType: string;
  tick: number;
  attempts: number;
  terminal: boolean;
}

export interface EscalationUpsertResult {
  /** 新清单（不改入参，调用方负责写回 Memory）。 */
  list: EscalationEntry[];
  /** 是否值得记一条事件：新案例，或同一案例跨过心跳窗。 */
  shouldEmit: boolean;
  /**
   * **本次被 upsert 那一条**的 repeats（不是 `list[0]` 的）。
   * 为什么由函数给而不是调用方自己查：清单的身份判据是 `(room, domain, actionType)`，
   * 而新条目 `unshift`、旧条目原地更新不移位 ⇒ `list[0]` 只代表"最近新建的那条"，
   * 更新非队首条目时它属于**另一个房/另一个域**（错因就在调用方读了 `list[0].repeats`）。
   */
  repeats: number;
}

/**
 * 更新升级清单（纯函数）。
 *
 * 同一「房 × 域 × 动作类型」只占一条：重复出现就更新（repeats+1、lastAt 前移），
 * 不新增条目 —— 失败状态是持续性的，逐拍追加会在几十拍内挤爆清单，
 * 正如期望自检违例曾经挤爆事件环（见 kernel/expectations 的事件心跳注释）。
 */
export function upsertEscalation(
  prev: readonly EscalationEntry[] | undefined,
  input: EscalationUpsertInput,
): EscalationUpsertResult {
  const list = (prev ?? []).slice();
  const idx = list.findIndex(
    e => e.room === input.room && e.domain === input.domain && e.actionType === input.actionType,
  );

  if (idx >= 0) {
    const existing = list[idx]!;
    const shouldEmit =
      existing.terminal !== input.terminal ||
      input.tick - existing.lastAt >= ESCALATION_EVENT_HEARTBEAT_TICKS;
    const repeats = existing.repeats + 1;
    list[idx] = {
      ...existing,
      lastAt: input.tick,
      repeats,
      attempts: input.attempts,
      terminal: input.terminal,
    };
    return { list, shouldEmit, repeats };
  }

  list.unshift({
    room: input.room,
    domain: input.domain,
    actionType: input.actionType,
    firstAt: input.tick,
    lastAt: input.tick,
    repeats: 1,
    attempts: input.attempts,
    terminal: input.terminal,
  });
  return { list: list.slice(0, ESCALATIONS_CAP), shouldEmit: true, repeats: 1 };
}

/** 终态案例归档阈值：terminal 且 repeats 达到此值 ⇒ 从清单移除（归档），停止累积。
 * 线上实证（2026-11-21 立案 #10）：terminal_trade repeats=177 且 terminal=true 仍持续累积
 * —— 事件心跳只限流 emission，不限流清单条目本身的 repeats 增长。归档后若条件仍在，
 * 下一次复发从 1 重新计数：证据保持**新鲜且有界**，历史明细在事件环（RecoveryEscalation）。 */
export const ESCALATION_ARCHIVE_REPEATS = 50;

export interface EscalationArchiveResult {
  /** 归档后的清单（不改入参，调用方负责写回 Memory）。 */
  list: EscalationEntry[];
  /** 本次被归档的条目（供调用方打日志/事件）。 */
  archived: EscalationEntry[];
}

/**
 * 归档终态且 repeats 达标的升级条目（纯函数）。
 * 非终态条目不受影响——慢性失败（反复重试烧穿）的证据必须持续累积供复盘；
 * 只有已判"不可恢复"的终态案例才需要止损：它的处置结论已定，继续累积只是噪声。
 */
export function archiveTerminalEscalations(
  prev: readonly EscalationEntry[] | undefined,
): EscalationArchiveResult {
  const list: EscalationEntry[] = [];
  const archived: EscalationEntry[] = [];
  for (const e of prev ?? []) {
    if (e.terminal && e.repeats >= ESCALATION_ARCHIVE_REPEATS) archived.push(e);
    else list.push(e);
  }
  return { list, archived };
}
