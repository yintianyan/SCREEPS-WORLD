/** Recovery Execution System */

/** Per-tick creep 缓存 — run() 入口构建一次，避免多次 Object.values(Game.creeps)。 */
let __creepCache: { tick: number; creeps: Creep[] } | null = null;

/** 获取本 tick 的 creep 缓存，未初始化时构建。 */
function getCreepCache(): Creep[] {
  if (!__creepCache || __creepCache.tick !== Game.time) {
    __creepCache = { tick: Game.time, creeps: Object.values(Game.creeps) };
  }
  return __creepCache.creeps;
}
import { recordTyped } from "../../kernel/event-log";
import type { Priority, System, TickContext } from "../../kernel/contracts";
import { CONFIG } from "../../config";
import { globalCache, publishProcurementDemands } from "../../kernel/global-cache";
import type { GlobalCache } from "../../kernel/global-cache";
import { RECOVERY_BODY, selectBody, degradeBody, minimalBodyFor } from "../../config/bodies";
import {
  hasRoomRequest,
  submitRoomRequests,
  spawnKey,
  buildSpawnRequest,
} from "../../domain/spawn/queue";
import { energyBuyAmount } from "../../domain/economy/energy-logistics";
import { getEnergyPolicy } from "../../domain/economy/energy-policy";
import {
  brakeGateSum,
  isUpgradeReserveActive,
  upgradeBrakeAllows,
  upgradeBrakeFloor,
} from "../../domain/economy/accounting";
import { type RecoveryAction, GLOBAL_ROOM } from "../../domain/strategy/recovery-priority";
// 房名一律取 `action.room`，**不要**再从 `targetFailureId` 按位置解析。
// 该 id 的形状在各生产者之间不一致（`failure:<dim>:<tick>` 与 `failure:colony:<room>:<tick>` 并存），
// `split(":")[1]` 因此常把**维度名**当房名 —— 后果不是难看而是烧钱：按房查 storage 永远落空，
// "缺能量才买"里的缺口于是恒等于整条买入地板。实测 13:0x→13:4x credits 457,666 → 331,398，
// 买的是已有 90 万存量的能量（`energy:1000/p50` 挂在一条矿物故障上）。
// 无房间维度的动作带 GLOBAL_ROOM：需要具体房才能行动的地方必须显式跳过，不能默认"买/建/孵"。
// 2026-12 起，无房需房动作已在 empire-health 的规划层被 filterRequiresRoomActions
// 拦截并记 structural_no_room 观测 —— 下面的跳过分支降级为**纵深防御**（上游拦截
// 或能力表漂移时的最后一道闸），保留不删。
import {
  recoveryIdempotencyKey,
  shouldSubmitAction,
  createActionRecord,
  markSubmitted,
  markExecuting,
  markVerifying,
  markSucceeded,
  markFailed,
  markBlocked,
  getRetryPolicy,
  classifyFailure,
  evaluateRecoveryResult,
  evaluateRecoveryBudget,
  evaluateRecoveryUnviability,
  evaluateEscalation,
  cleanupRecoveryTable,
  computeRecoveryStats,
  isActionActive,
  upsertEscalation,
  archiveTerminalEscalations,
  type RecoveryActionTable,
  type RecoveryActionRecord,
  type RecoveryWorldSnapshot,
} from "../../domain/strategy/recovery-lifecycle";
// recordRecoveryRejection 的实现已搬至 kernel/memory.ts（domain 纯度红线禁止 domain
// 代码行引用 Memory；与 recordSkip 同族的遥测写入层）。原位 re-export 保持既有
// import 路径与测试兼容。
export { recordRecoveryRejection } from "../../kernel/memory";
import { recordRecoveryRejection } from "../../kernel/memory";
import type { FailureNode } from "../../domain/strategy/failure-propagation";
import {
  mapAbortSignalsToRecoveryActions,
  type WarAbortSignal,
} from "../../domain/military/abort-recovery";
import { EventKind } from "../../kernel/event-log";
import { log } from "../../kernel/log";
import type { TacticalAbortSignal } from "../../domain/tactical";

/** 上次消费 warAbortSignals 的 tick（防止同一信号重复消费）。 */
let lastConsumedAbortTick = -1;

/** 是否有待消费的 warAbortSignals（不消费、不置位 —— 供预算门前盘点用）。 */
function hasPendingWarSignal(g: GlobalCache, tick: number): boolean {
  const signal = g.warAbortSignals;
  return Boolean(signal && signal.tick <= tick && signal.tick !== lastConsumedAbortTick);
}

// ─── 系统定义 ──────────────────────────────────────────────

export const recoveryExecutionSystem: System = {
  name: "recovery-execution",
  priority: 1 as Priority,
  interval: 10,

  run(ctx: TickContext): void {
    const g = globalCache() as GlobalCache & TacticalAbortQueueCache;
    const tick = ctx.tick;
    // 初始化 per-tick creep 缓存 — 供 submitEnergyRedirect/submitDefenseResponse/
    // isExecutionRefActive 复用，避免多次 Object.values(Game.creeps) 全量遍历。
    __creepCache = { tick, creeps: Object.values(Game.creeps) };

    // ── 1. 盘点动作源 ──
    // 军事止损信号（war/tactical）只在确定本 run 会处理时才消费（消费即清除）：
    // 消费发生在预算门之后 —— 预算不足的 run 不吞信号，留队下个 run 重试。
    // warAbortSignals 是单槽：war-planner 是唯一写者且全局同一时刻至多一个 warPlan，
    // 单槽覆盖该生产假设；tacticalAbortSignals 是按 signalId ack 的有界队列
    // （见 consumeTacticalAbortSignals）。
    const empireActions = g.recoveryActions ?? [];
    const tacticalQueue = g.tacticalAbortSignals;
    const hasPendingSignal =
      hasPendingWarSignal(g, tick) || (tacticalQueue !== undefined && tacticalQueue.length > 0);
    if (empireActions.length === 0 && !hasPendingSignal) {
      // 无 Recovery Action — 仍然需要做 Verification（检查已提交的 Action）
      verifyPendingActions(g, ctx);
      return;
    }

    // ── 2. 初始化追踪表 ──
    if (!g.recoveryActionTable) g.recoveryActionTable = new Map() as RecoveryActionTable;
    if (!g.recoveryBeforeStates) g.recoveryBeforeStates = new Map();
    const table = g.recoveryActionTable as RecoveryActionTable;

    // ── 3. 清理过期记录 ──
    g.recoveryActionTable = cleanupRecoveryTable(table, tick) as RecoveryActionTable;

    // ── 4. Recovery Budget 评估 ──
    const budget = evaluateRecoveryBudget({
      tick,
      cpuBudget: Game.cpu.bucket ?? 0,
      empireEnergyReserve: computeEmpireEnergyReserve(ctx),
      activeRecoveryCount: countActiveRecoveries(g.recoveryActionTable as RecoveryActionTable),
      maxCpuPerRecovery: 5,
      maxEnergyPerRecovery: 1000,
    });

    if (!budget.allowed) {
      // 预算不足 — 不提交新 Action、不消费军事信号（留队），但仍验证已提交的
      verifyPendingActions(g, ctx);
      return;
    }

    // ── 5. 消费军事止损信号（预算门后）──
    // warAbortSignals 单槽改为「peek → 处理到终态才 ack」：旧实现消费即清除，
    // 若本 run 前序动作用满提交上限（maxSubmitPerTick），战争动作没被处理而
    // 信号已被吞 —— 战争止损就此丢失。现在只有动作被处理到终态（提交成功 /
    // auto_resolve ack / 终态失败 / 幂等命中终态记录）才 ack；没轮到的信号留槽
    // 下个 run 重试（幂等键去重保证不重复提交）。军事信号（war + tactical）
    // 均排 empire actions 之前 —— empire-health 每个 interval 重写 recoveryActions，
    // 军事信号则只有一次写入机会，饿死即丢失。
    const warPeek = peekWarAbortSignal(g, tick);
    const tacticalEntries = consumeTacticalAbortSignals(g);
    const entries: RecoveryEntry[] = [
      ...(warPeek && warPeek.action ? [{ action: warPeek.action, war: true }] : []),
      ...tacticalEntries,
      ...empireActions.map(action => ({ action })),
    ];
    if (warPeek && warPeek.action === null) {
      // 信号有效但映射不出动作（畸形信号）— 立即 ack 丢弃，防单槽永久占位。
      ackWarAbortSignal(g, tick);
    }
    if (entries.length === 0) {
      verifyPendingActions(g, ctx);
      return;
    }

    // ── 6. 遍历 RecoveryActions，按优先级提交 ──
    let submittedThisTick = 0;
    const maxSubmitPerTick = 3; // 每次运行最多提交 3 个新 Action

    for (const entry of entries) {
      if (submittedThisTick >= maxSubmitPerTick) break;
      const action = entry.action;

      // NO_TARGET / TARGET_SWITCH = 计划已自行收摊（旧编队撤收，新计划自带补员）——
      // 无恢复动作可执行。落可验证终态：直接记成功（ack），不占恢复预算与 active
      // 上限、不重试、不落 unknown action type。tactical 来源的信号同时 ack。
      if (action.type === "auto_resolve") {
        const key = recoveryIdempotencyKey(action);
        (g.recoveryActionTable as RecoveryActionTable).set(
          key,
          markSucceeded(markSubmitted(createActionRecord(action, tick, 1), tick), tick, "success"),
        );
        if (entry.signalId) ackTacticalSignal(g, entry.signalId, tick);
        if (entry.war) ackWarAbortSignal(g, tick);
        log.info(
          "recovery",
          `[${tick}] recovery: STAND_DOWN_ACK ${action.type} domain=${action.domain}` +
            ` room=${action.room} corr=${recoveryIdempotencyKey(action)}`,
        );
        continue;
      }

      // Idempotency 检查
      const check = shouldSubmitAction(
        g.recoveryActionTable as RecoveryActionTable,
        action,
        tick,
        getRetryPolicy(action.type).cooldownDuration,
      );

      if (!check.submit) {
        // 军事来源信号按已有记录状态分流（评审修正：终态记录不 ack 会让信号
        // 永久占槽/占队）：
        // - 终态记录（succeeded/terminal/blocked/failed 烧穿重试）→ ack：
        //   该需求的恢复已尘埃落定，信号没有再等的价值；
        // - 活动中/冷却中的记录 → 留槽/留队：记录到终态后下个 run 再判。
        const existing = check.existing;
        const isTerminalRecord =
          existing !== undefined &&
          (existing.state === "succeeded" ||
            existing.state === "terminal" ||
            existing.state === "blocked" ||
            (existing.state === "failed" && existing.attempts >= existing.maxAttempts));
        if (isTerminalRecord) {
          if (entry.signalId) ackTacticalSignal(g, entry.signalId, tick);
          if (entry.war) ackWarAbortSignal(g, tick);
        }
        continue;
      }

      // 获取 Retry Policy
      const policy = getRetryPolicy(action.type);
      const maxAttempts = policy.maxAttempts;

      // 创建或更新追踪记录
      let record: RecoveryActionRecord;
      if (check.existing) {
        // 重试：复用已有记录但递增 attempts
        record = markSubmitted(check.existing, tick);
      } else {
        // 新 Action
        record = createActionRecord(action, tick, maxAttempts);
        record = markSubmitted(record, tick);
      }

      // 保存 Before-State 快照（用于后续 Verification）。
      // 快照捕获时机不变（仍在提交前），落表推迟到提交结果判定之后：
      // noOp 动作不进执行/验证管线，没有验证消费方，落表纯属悬空数据。
      const beforeState = captureWorldSnapshot(g, action);

      // ── 翻译并提交到执行系统 ──
      const execResult = translateAndSubmit(action, ctx, record.correlationId);

      if (execResult.submitted && execResult.noOp) {
        // 显式空操作：执行器确认无需任何执行即视为成功 —— 立即落可验证终态，
        // 不进执行/验证管线。复用 auto_resolve 的即时成功模式（attempts 已由
        // markSubmitted +1，一次提交记一次成功）；不存 Before-State。
        record = markSucceeded(markExecuting(record, tick), tick, "success");
        record.executionRef = execResult.executionRef;
        (g.recoveryActionTable as RecoveryActionTable).set(recoveryIdempotencyKey(action), record);
        // tactical 来源：终态即 ack（与提交成功同一纪律），防信号占队/占槽。
        if (entry.signalId) ackTacticalSignal(g, entry.signalId, tick);
        if (entry.war) ackWarAbortSignal(g, tick);
        log.info(
          "recovery",
          `[${tick}] recovery: NO_OP_ACK ${action.type}` +
            ` domain=${action.domain} room=${action.room}` +
            ` ref=${execResult.executionRef ?? "none"} corr=${record.correlationId}`,
        );
        continue;
      }

      (g.recoveryBeforeStates as Map<string, RecoveryWorldSnapshot>).set(
        recoveryIdempotencyKey(action),
        beforeState,
      );

      if (execResult.submitted) {
        // 提交成功
        record = markExecuting(record, tick);
        record.executionRef = execResult.executionRef;
        (g.recoveryActionTable as RecoveryActionTable).set(recoveryIdempotencyKey(action), record);
        submittedThisTick++;
        // tactical 来源：动作已被执行系统接收（幂等命中也算送达）→ ack。
        if (entry.signalId) ackTacticalSignal(g, entry.signalId, tick);
        if (entry.war) ackWarAbortSignal(g, tick);
        log.info(
          "recovery",
          `[${tick}] recovery: SUBMITTED ${action.type}` +
            ` domain=${action.domain} priority=${action.priority}` +
            ` ref=${execResult.executionRef ?? "none"}` +
            ` attempt=${record.attempts}/${record.maxAttempts}` +
            ` corr=${record.correlationId}`,
        );
      } else {
        // 提交失败
        const classification = classifyFailure(execResult.reason, action.type);
        if (classification === "blocked" || classification === "threat_blocked") {
          record = markBlocked(record, tick, execResult.reason);
        } else if (classification === "non_retryable" || record.attempts >= record.maxAttempts) {
          record = markFailed(record, tick, execResult.reason, false);
        } else {
          record = markFailed(record, tick, execResult.reason, true);
        }
        (g.recoveryActionTable as RecoveryActionTable).set(recoveryIdempotencyKey(action), record);
        // 拒因累计落 Memory。上面那张表住 heap ⇒ 每次部署归零，
        // "哪类动作反复被拒、被拒了几次"此前不可归因（与战损、漏斗同一族）。
        recordRecoveryRejection(action.type, classification, execResult.reason, tick);
        // 烧穿到 terminal 的转移点单独记一次（转移点计数 + terminalCountedAt 幂等）。
        recordTerminalTransitionOnce(record, execResult.reason, tick);
        // 军事来源：终态失败（不可重试 / 重试烧穿）→ ack，防同一坏信号占队/占槽；
        // 可重试的失败不 ack —— 信号留队/留槽，下个 run 重试（at-least-once）。
        if ((entry.signalId || entry.war) && record.state !== "retryable") {
          if (entry.signalId) ackTacticalSignal(g, entry.signalId, tick);
          if (entry.war) ackWarAbortSignal(g, tick);
        }
        // 提交期即落终态（如 manual_intervention 的显式终态拒绝）—— 与验证期
        // 失败同走 escalation 记账，保证"用户可读告警"真实落清单与事件环。
        if (record.state === "terminal") {
          maybeRecordEscalation(record, tick);
        }
      }
    }

    // ── 7. 验证已提交的 Action ──
    verifyPendingActions(g, ctx);

    // ── 8. 更新统计 ──
    g.recoveryStats = computeRecoveryStats(g.recoveryActionTable as RecoveryActionTable, tick);

    // ── 9. 更新 Autonomy Metrics 追踪 ──
    // 将 Recovery 统计反馈给 empire-health-system 的 Autonomy Score
    const stats = g.recoveryStats;
    if (stats) {
      // ⚠️吃"同拍增量"不是整表快照：succeeded 记录保留 500 拍而本系统 interval=10，
      // 快照口径会把一次成功累加成 ≈50 次（虚高来源）。
      g.__totalFailuresDetected = (g.__totalFailuresDetected ?? 0) + submittedThisTick;
      g.__autoRecoveredFailures = (g.__autoRecoveredFailures ?? 0) + stats.succeededThisTick;
      // 另一半：这两个键此前零写者 ⇒ autonomy 分的扰动支路恒按"无扰动=满分"计。
      g.__perturbationCount = (g.__perturbationCount ?? 0) + stats.succeededThisTick;
      g.__totalRecoveryTime = (g.__totalRecoveryTime ?? 0) + stats.recoveryTimeThisTick;
    }
  },
};

// ─── 翻译与提交 ────────────────────────────────────────────

interface SubmitResult {
  submitted: boolean;
  executionRef?: string;
  reason: string;
  /**
   * 显式空操作：执行器确认「本动作无需任何执行即应视为已成功完成」。
   * 提交侧必须立即 auto-resolve（直接落 succeeded 终态），禁止进入执行/验证管线
   * —— 常量占位 ref（procurement:* 等）不是真实执行凭据，进管线后
   * isExecutionRefActive 给不出真实答案，只会烧穿重试预算、在 escalation 清单里
   * 反复立案（线上实证：mineral/terminal_trade attempts=3 terminal=true 反复累积）。
   */
  noOp?: true;
}

/**
 * 将 RecoveryAction 翻译为现有执行系统的输入格式并提交。

 * 这是本系统的核心——只做翻译和提交，不做执行。
 */
/**
 * terminal 烧穿的转移点计数 —— 记录首次进入 terminal 的一次性读数。
 *
 * 为什么不在 classifyFailure 里：烧穿的转移（attempts 烧到 maxAttempts）与拒签原因
 * 是两件事 —— 此前 classifyFailure 对 GLOBAL_ROOM 拒因恒分类 retryable，即便记录
 * 烧穿到 terminal，读数键也停在 `type:retryable` ⇒ "失败最终烧穿"这一告警面
 * 永不显形。按用户批复约束 3：保留原因读数（retryable 等照旧），状态真正转为
 * terminal 时**另外**记一次 `type:terminal`。
 *
 * 幂等：转移点调用（非扫描）+ record.terminalCountedAt 标记 ⇒ 重复转移/重复
 * 扫描已 terminal 的记录不会重复加数。
 * 导出仅为可测：调用点在三处 markFailed 转移点后（本文件没有系统级夹具，接线靠
 * recovery-room-dimension-gate.test.ts 的源码形状锁 + 线上读数复核）。
 */
export function recordTerminalTransitionOnce(
  record: RecoveryActionRecord,
  reason: string,
  tick: number,
): void {
  if (record.state !== "terminal" || record.terminalCountedAt !== undefined) return;
  record.terminalCountedAt = tick;
  recordRecoveryRejection(record.type, "terminal", reason, tick);
}

/**
 * 落终态（failed/terminal）后的统一 escalation 记账 —— 提交期与验证期失败共用。
 * 清单进 Memory、事件进环：判据表住 heap，只写日志的话换码后"哪项恢复反复失败"
 * 查无实据。terminal 且 repeats 达阈值的条目归档移出清单停止累积（复发时从 1
 * 重新计数，证据新鲜有界）；shouldEmit 才发事件环。
 */
function maybeRecordEscalation(record: RecoveryActionRecord, tick: number): void {
  const escalation = evaluateEscalation({
    failedRecord: record,
    failureNode: {
      id: record.failureId,
      domain: record.domain,
      severity: "error",
      description: "",
      detectedAt: record.submittedAt,
    } as FailureNode,
    allFailures: [],
    tick,
  });
  if (!escalation.shouldEscalate) return;
  const escRoom = record.room ?? GLOBAL_ROOM;
  const esc = upsertEscalation(Memory.kernel?.escalations, {
    room: escRoom,
    domain: record.domain,
    actionType: record.type,
    tick,
    attempts: record.attempts,
    terminal: record.state === "terminal",
  });
  const arch = archiveTerminalEscalations(esc.list);
  if (Memory.kernel) Memory.kernel.escalations = arch.list;
  if (arch.archived.length > 0) {
    log.info(
      "recovery",
      `[${tick}] recovery: ARCHIVED ${arch.archived.length} terminal escalation(s)` +
        ` (${arch.archived.map(a => `${a.room}/${a.actionType}`).join(",")})`,
    );
  }
  if (esc.shouldEmit) {
    recordTyped(EventKind.RecoveryEscalation, escRoom, {
      attempts: record.attempts,
      terminal: record.state === "terminal" ? 1 : 0,
      repeats: esc.repeats,
    });
  }
  log.info(
    "recovery",
    `[${tick}] recovery: ESCALATION ${record.type}` +
      ` domain=${record.domain} reason="${escalation.reason}"` +
      ` corr=${record.correlationId} repeats=${esc.repeats}`,
  );
}

function translateAndSubmit(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  switch (action.type) {
    case "spawn_recovery":
      return submitSpawnRecovery(action, ctx, correlationId);

    case "logistics_fix":
      return submitLogisticsFix(action, ctx, correlationId);

    case "energy_redirect":
      return submitEnergyRedirect(action, ctx, correlationId);

    case "remote_stall":
      return submitRemoteStall(action, ctx, correlationId);

    case "expansion_pause":
      return submitExpansionPause(action, ctx, correlationId);

    case "terminal_trade":
      return submitTerminalTrade(action, ctx, correlationId);

    case "cpu_conserve":
      return submitCpuConserve(action, ctx, correlationId);

    case "population_rebuild":
      return submitPopulationRebuild(action, ctx, correlationId);

    case "development_resume":
      return submitDevelopmentResume(action, ctx, correlationId);

    case "defense_response":
      return submitDefenseResponse(action, ctx, correlationId);

    case "manual_intervention":
      // 终态告警：明确要求人工关注/外部接管，不伪装成自动恢复。重试策略表里
      // 本类型 maxAttempts=0 —— 记录将落 terminal 并进入 escalation 清单
      // （用户可读事件），不会重试、不会反复占用 active recovery 上限。
      return {
        submitted: false,
        reason: "manual intervention required (terminal, non-retryable)",
      };

    default:
      return { submitted: false, reason: `unknown action type: ${action.type}` };
  }
}

/**
 * SPAWN_RECOVERY：提交紧急 spawn 请求到 spawn queue。

 * 翻译：RecoveryAction → SpawnRequest { role:"worker", priority:0, body:RECOVERY_BODY }
 * 幂等：submitRequest 按 key 去重
 */
function submitSpawnRecovery(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  const key = spawnKey("worker", room, 0);

  // 幂等检查：已有同 key 请求
  if (hasRoomRequest(roomMem, key)) {
    return { submitted: true, executionRef: key, reason: "already in queue (idempotent)" };
  }

  const energyCapacity = Game.rooms[room]?.energyCapacityAvailable ?? 300;
  const energyAvailable = Game.rooms[room]?.energyAvailable ?? 0;
  const rcl = Game.rooms[room]?.controller?.level ?? 1;
  const body = degradeBody(selectBody("worker", energyCapacity, { rcl }), energyAvailable, [
    "work",
    "carry",
    "move",
  ]) ?? [...RECOVERY_BODY];

  submitRoomRequests(roomMem, [
    buildSpawnRequest(ctx.tick, {
      key,
      role: "worker",
      home: room,
      priority: 0,
      survival: true, // 本房自救工
      body,
      memory: {
        role: "worker",
        home: room,
        mode: "acquire",
        // Correlation ID 供 Decision Trace
        recoveryCorrelationId: correlationId,
      } as CreepMemory,
    }),
  ]);

  return { submitted: true, executionRef: key, reason: "spawn request submitted" };
}

/**
 * LOGISTICS_FIX：提交 hauler 替换请求到 spawn queue。

 * 翻译：RecoveryAction → SpawnRequest { role:"hauler", priority:1 }
 */
function submitLogisticsFix(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  const key = spawnKey("hauler", room, 0);

  if (hasRoomRequest(roomMem, key)) {
    return { submitted: true, executionRef: key, reason: "already in queue (idempotent)" };
  }

  const energyCapacity = Game.rooms[room]?.energyCapacityAvailable ?? 300;
  const energyAvailable = Game.rooms[room]?.energyAvailable ?? 0;
  const rcl = Game.rooms[room]?.controller?.level ?? 1;
  const body =
    degradeBody(selectBody("hauler", energyCapacity, { rcl }), energyAvailable, [
      "carry",
      "move",
    ]) ?? minimalBodyFor("hauler");

  submitRoomRequests(roomMem, [
    buildSpawnRequest(ctx.tick, {
      key,
      role: "hauler",
      home: room,
      priority: 1,
      survival: false, // 恢复链常规补位（P1）：不授停建否决（与拆分前的实际生效集一致）
      body,
      memory: {
        role: "hauler",
        home: room,
        mode: "acquire",
        recoveryCorrelationId: correlationId,
      } as CreepMemory,
    }),
  ]);

  return { submitted: true, executionRef: key, reason: "hauler spawn request submitted" };
}

/**
 * ENERGY_REDIRECT：触发跨房能量调拨。
 * 直接在目标房 spawn queue 提交 distributor 请求以加速能量分发（不等 agenda-manager 的 100t 重规划周期）。
 */
function submitEnergyRedirect(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  // agenda-manager 有独立 100t 周期的重规划——Recovery System 不能等 100t。
  // 直接在目标房的 spawn queue 提交 distributor 请求以加速能量分发。
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  // 如果房间有 storage 但没有 distributor，提交 distributor 请求
  const hasStorage = Game.rooms[room]?.storage !== undefined;
  if (!hasStorage) {
    return { submitted: false, reason: "no storage — energy redirect not applicable" };
  }

  // 统计存活 distributor
  const livingDistributors = getCreepCache().filter(
    c => c.memory.role === "distributor" && c.memory.home === room,
  ).length;

  if (livingDistributors > 0) {
    return { submitted: false, reason: "distributor already alive — energy redirect not needed" };
  }

  const key = spawnKey("distributor", room, 0);

  if (hasRoomRequest(roomMem, key)) {
    return { submitted: true, executionRef: key, reason: "already in queue (idempotent)" };
  }

  const energyCapacity = Game.rooms[room]?.energyCapacityAvailable ?? 300;
  const energyAvailable = Game.rooms[room]?.energyAvailable ?? 0;
  const rcl = Game.rooms[room]?.controller?.level ?? 1;
  const body = degradeBody(selectBody("distributor", energyCapacity, { rcl }), energyAvailable, [
    "carry",
    "move",
  ]) ?? [CARRY, CARRY, MOVE, MOVE];

  submitRoomRequests(roomMem, [
    buildSpawnRequest(ctx.tick, {
      key,
      role: "distributor",
      home: room,
      priority: 1,
      survival: false, // 同上
      body,
      memory: {
        role: "distributor",
        home: room,
        mode: "acquire",
        recoveryCorrelationId: correlationId,
      } as CreepMemory,
    }),
  ]);

  return { submitted: true, executionRef: key, reason: "distributor spawn for energy redirect" };
}

/**
 * REMOTE_STALL：暂停远矿运营。

 * 翻译：RecoveryAction → RemoteOp.recoveryPauseUntil（有时限的节流请求）
 *
 * 不直接写 `op.state`：paused 属 op-lifecycle 所有，且它按 `lastSeen` 计废弃时长 ——
 * 越权暂停会把"很久没看见"直接当成"已暂停很久"，在重新可见的那一 tick 判死矿点。
 * 请求由属主在下个评估周期落地，并在到期后按自己的条件恢复。
 */
function submitRemoteStall(
  action: RecoveryAction,
  ctx: TickContext,
  _correlationId: string,
): SubmitResult {
  // remote_stall 的目标房间从 failureId 提取
  const parts = action.targetFailureId.split(":");
  const homeRoom = parts[1] ?? "";
  const targetRoom = parts[2] ?? "";

  if (!homeRoom || !targetRoom) {
    return { submitted: false, reason: "cannot determine remote target room" };
  }

  const roomMem = Memory.rooms[homeRoom];
  if (!roomMem?.remoteOps) {
    return { submitted: false, reason: "no remote ops found" };
  }

  const op = roomMem.remoteOps[targetRoom];
  if (!op || op.state === "abandoned") {
    // 矿点不存在或已自行废弃 ⇒ 暂停目标已达成，无需任何执行。
    // noOp：立即落成功终态 —— 废弃态的 op 永远不会转 paused，伪 ref 进验证
    // 管线只能靠无关的域分数波动碰运气，白烧一次 non_retryable 预算。
    return {
      submitted: true,
      executionRef: `${homeRoom}:${targetRoom}`,
      reason: "already abandoned (idempotent)",
      noOp: true,
    };
  }

  // 只留请求，不改状态：窗口取一个 staleThreshold，够覆盖一次恢复尝试，
  // 又远短于 paused → abandoned 的 3×staleThreshold，不会把矿点拖进判死。
  const until = ctx.tick + CONFIG.remote.staleThreshold;
  op.recoveryPauseUntil = Math.max(op.recoveryPauseUntil ?? 0, until);
  return {
    submitted: true,
    executionRef: `${homeRoom}:${targetRoom}`,
    reason: "remote pause requested",
  };
}

/**
 * EXPANSION_PAUSE：暂停扩张。

 * 翻译：RecoveryAction → Memory.kernel.expansionPausedUntil = tick + cooldown
 */
function submitExpansionPause(
  _action: RecoveryAction,
  ctx: TickContext,
  _correlationId: string,
): SubmitResult {
  if (!Memory.kernel) Memory.kernel = {};

  const existing = Memory.kernel.expansionPausedUntil ?? 0;
  if (existing > ctx.tick) {
    // 暂停窗口仍生效 ⇒ 暂停目标已达成，本次无需执行。noOp：立即落成功终态，
    // 避免"目标已达成"的动作进验证管线后因域分数无变化烧穿成 escalation。
    return {
      submitted: true,
      executionRef: "expansion-pause",
      reason: "already paused (idempotent)",
      noOp: true,
    };
  }

  // 暂停 1000 tick（让 Recovery 有时间恢复）
  Memory.kernel.expansionPausedUntil = ctx.tick + 1000;

  return { submitted: true, executionRef: "expansion-pause", reason: "expansion paused for 1000t" };
}

/**
 * TERMINAL_TRADE：发布采购需求。

 * 翻译：RecoveryAction → publishProcurementDemands()
 */
function submitTerminalTrade(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const room = action.room;
  if (room === GLOBAL_ROOM) {
    // 没有房间维度的故障买能量无处交付 ⇒ 显式空操作，不发不相干的需求。
    // noOp：提交侧立即落成功终态 —— 伪 ref 进验证管线只会烧穿重试预算，
    // 在 escalation 清单里反复立案后经 retention 清除重启循环。
    return {
      submitted: true,
      executionRef: "procurement:no-room",
      reason: "action has no room dimension (GLOBAL_ROOM)",
      noOp: true,
    };
  }

  // 从 action.recommendation 推断需要的资源
  // 当前简化：只处理能量交易
  //
  // 但"买多少"必须由缺口决定，不能是写死的 5000。这条通道原先对**任何** failure 都发
  // energy:5000/p50 —— 实测那条需求就来自矿物故障（reason=`recovery:rcv-recovery:failure:mineral:…`），
  // 而 p50 在采购侧还带 +50% 价格上浮。官服后果：storage=899,331 能量（买入地板是 5,000）时
  // 仍按 29.9/单位成交，单笔 ≈150,000 credits 买回帝国已经有 180 倍的东西。
  // "缺能量才买"这个语义原先只在 tryBuyCrisisEnergy 那一条路径上设防 ⇒ 这里复用同一把尺
  // （energyBuyAmount），storage ≥ floor 时缺口为 0，没缺口就不发布需求。
  let storageEnergy = 0;
  let storageCapacity = 0;
  for (const s of ctx.snapshots()) {
    if (s.roomName === room) {
      storageEnergy = s.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      storageCapacity = s.storage?.store.getCapacity(RESOURCE_ENERGY) ?? 0;
      break;
    }
  }
  // 按最高买价预算可负担量（保守：实际成交价只低不高）—— 与危机买能量同一算法。
  const affordable = Math.floor(
    ((Game.market?.credits ?? 0) - CONFIG.market.creditFloor) /
      CONFIG.energy.maxCrisisEnergyBuyPrice,
  );
  const amount = energyBuyAmount(
    storageEnergy,
    getEnergyPolicy(storageCapacity).crisisBuyFloor,
    CONFIG.market.maxDealAmount,
    affordable,
  );
  if (amount <= 0) {
    // 无缺口（storage ≥ 危机买入地板，或 credits 不可负担）⇒ 显式空操作，不发布需求。
    // noOp：同 GLOBAL_ROOM 分支 —— 立即落成功终态，禁止进验证管线空转烧穿。
    return {
      submitted: true,
      executionRef: "procurement:no-deficit",
      reason: `energy not deficient (storage=${storageEnergy})`,
      noOp: true,
    };
  }

  publishProcurementDemands(
    room,
    [
      {
        resource: "energy",
        amount,
        priority: 50,
        deadline: ctx.tick + 500,
        reason: `recovery:${correlationId}`,
      },
    ],
    ctx.tick,
  );

  return {
    submitted: true,
    executionRef: `procurement:${room}`,
    reason: "procurement demand published",
  };
}

/**
 * CPU_CONSERVE：标记 CPU 降级建议。

 * 翻译：RecoveryAction → 日志建议（kernel scheduler 有独立的 bucket 看门狗）
 */
function submitCpuConserve(
  _action: RecoveryAction,
  ctx: TickContext,
  _correlationId: string,
): SubmitResult {
  // Kernel scheduler 有独立的四档 bucket 看门狗——Recovery System 只记录建议
  log.info(
    "recovery",
    `[${ctx.tick}] recovery: CPU_CONSERVE recommended — kernel bucket watchdog will handle`,
  );
  // 本动作的全部产出就是这条建议，没有任何可执行/可验证的凭据。noOp：立即落
  // 成功终态 —— 常量伪 ref 进验证管线后只能靠 cpu 域分数波动碰运气，烧穿即
  // 误报 terminal escalation（真正的 CPU 处置归 kernel 看门狗所有）。
  return {
    submitted: true,
    executionRef: "cpu-conserve",
    reason: "cpu conserve recommended (kernel handles)",
    noOp: true,
  };
}

/**
 * POPULATION_REBUILD：提交多角色 spawn 请求。

 * 翻译：RecoveryAction → SpawnRequest { role:"harvester", priority:1 } + SpawnRequest { role:"hauler", priority:1 }
 */
function submitPopulationRebuild(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  const harvesterKey = spawnKey("harvester", room, 0);
  let submitted = false;

  const energyCapacity = Game.rooms[room]?.energyCapacityAvailable ?? 300;
  const energyAvailable = Game.rooms[room]?.energyAvailable ?? 0;
  const rcl = Game.rooms[room]?.controller?.level ?? 1;
  const harvesterBody = degradeBody(
    selectBody("harvester", energyCapacity, { rcl }),
    energyAvailable,
    ["work", "carry", "move"],
  ) ?? [WORK, CARRY, MOVE];

  // 提交 harvester 请求
  if (!hasRoomRequest(roomMem, harvesterKey)) {
    submitRoomRequests(roomMem, [
      buildSpawnRequest(ctx.tick, {
        key: harvesterKey,
        role: "harvester",
        home: room,
        priority: 1,
        survival: false, // 同上
        body: harvesterBody,
        memory: {
          role: "harvester",
          home: room,
          mode: "acquire",
          recoveryCorrelationId: correlationId,
        } as CreepMemory,
      }),
    ]);
    submitted = true;
  }
  return submitted
    ? {
        submitted: true,
        executionRef: harvesterKey,
        reason: "population rebuild: harvester submitted",
      }
    : { submitted: true, executionRef: harvesterKey, reason: "already in queue (idempotent)" };
}

/**
 * DEVELOPMENT_RESUME：房级发展停摆（controller 进度长时间不动）的定向响应。
 *
 * 只加出口、不动任何闸：往该房既有孵化队列请求 upgrader（真的有在建任务时再加 builder），
 * body 选择/降级走既有 selectBody/degradeBody，去重走既有 spawnKey + hasRequest。
 * key 形状与 demand 同构（`role:home:index`，见 demand.ts:970/1075 用的就是 slot 序号），
 * 所以两种结果都是对的：demand 本来就排到那个 slot ⇒ hasRequest 命中，这条不额外孵；
 * demand 排得少 ⇒ 这条把 slot 1 补上，等于"停摆期间强制保留第二个工位"，这是本动作的全部效果。
 */
/**
 * DEVELOPMENT_RESUME 的角色真值表（导出仅为可测 —— 判据本身在三行内）。
 *
 * `upgraderBrakeOpen=false` 时不请求 upgrader：闸关着孵出来的那只会在控制器旁边被 idle
 * （role-runner 写 mode=idle 后直接 return，那一拍零意图），线上实测这样每 ≈693 拍烧掉
 * 一枚 body、交付 0。**builder 不受这把闸管**，工地还在就应该建 —— 所以"闸关"不等于
 * "本臂整个不动作"，那样会把建造道也一起缴械。
 */
export function developmentResumeRoles(input: {
  upgraderBrakeOpen: boolean;
  hasBuildQueue: boolean;
}): string[] {
  const roles: string[] = input.upgraderBrakeOpen ? ["upgrader"] : [];
  if (input.hasBuildQueue) roles.push("builder");
  return roles;
}

function submitDevelopmentResume(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  const gameRoom = Game.rooms[room];
  const energyCapacity = gameRoom?.energyCapacityAvailable ?? 300;
  const energyAvailable = gameRoom?.energyAvailable ?? 0;
  const rcl = gameRoom?.controller?.level ?? 1;

  // 戊（拆闭环）：上面的注释「只加出口、不动任何闸」在失血闸面前不成立 ——
  // 闸掐升级 ⇒ controller 停摆 ⇒ E5 `rclStale` 立案 ⇒ 本臂孵 upgrader ⇒ 落地即被同一把闸
  // idle。线上实测转一圈 ≈693 拍、单枚 900–6,450 e、交付 0（25 枚，凭证 recoveryCorrelationId），
  // 而且它写 priority:1 会抢在正常编制请求前面。
  // 出口必须先问闸：闸关着就不孵 upgrader。这不改闸的任何判据，只是不再往闸里灌新产能。
  // builder 不受此限 —— 它不归这把闸管，工地还在就应该建。
  const sumGate = brakeGateSum(Memory.kernel?.brakeNetFlow, Memory.kernel?.gateNetFlow);
  const brakeFloor = upgradeBrakeFloor(
    isUpgradeReserveActive(rcl, Memory.kernel?.expansionPlans),
    CONFIG.economy.upgradeReserveNetFlow,
  );
  const upgraderBrakeOpen = upgradeBrakeAllows(sumGate, brakeFloor, Memory.kernel?.upgradeBrake);

  const roles = developmentResumeRoles({
    upgraderBrakeOpen,
    hasBuildQueue: (roomMem.buildQueue?.length ?? 0) > 0,
  });
  if (roles.length === 0) {
    return {
      submitted: false,
      reason:
        `upgrade brake closed (Σ=${sumGate.toFixed(2)} floor=${brakeFloor}) —— ` +
        "孵出来会被同一把闸 idle，本次不动出口",
    };
  }

  const requested: string[] = [];
  for (const role of roles) {
    const key = spawnKey(role, room, 1);
    if (hasRoomRequest(roomMem, key)) continue;
    const body = degradeBody(selectBody(role, energyCapacity, { rcl }), energyAvailable, [
      "work",
      "carry",
      "move",
    ]) ?? [WORK, CARRY, MOVE];
    submitRoomRequests(roomMem, [
      buildSpawnRequest(ctx.tick, {
        key,
        role,
        home: room,
        priority: 1,
        survival: false,
        body,
        memory: {
          role,
          home: room,
          mode: "acquire",
          recoveryCorrelationId: correlationId,
        } as CreepMemory,
      }),
    ]);
    requested.push(role);
  }

  return requested.length > 0
    ? {
        submitted: true,
        executionRef: `dev:${room}:${requested.join(",")}`,
        reason: `development resume: ${requested.join(", ")} requested`,
      }
    : {
        submitted: true,
        executionRef: `dev:${room}`,
        reason: "already in queue (idempotent)",
      };
}

/**
 * DEFENSE_RESPONSE：基于威胁评估触发防御响应。

 * 翻译：RecoveryAction → 读取 globalCache.threatAssessments 获取威胁详情
 *   - 威胁 CRITICAL + safeModeAvailable > 0 → 标记 safeMode 需求
 *   - 威胁 ≥ HIGH + 无存活 defender → 提交 defender spawn 请求
 *   - 威胁 < HIGH → 标记给 tower-defense 系统处理（已有独立链路）

 * 不直接调用 Game API（不调 safeMode / 不调 spawnCreep）。
 * 只标记需求，由各系统自行消费。
 */
function submitDefenseResponse(
  action: RecoveryAction,
  ctx: TickContext,
  correlationId: string,
): SubmitResult {
  const g = globalCache();
  const room = action.room;
  const roomMem = Memory.rooms[room];
  if (!roomMem) {
    return {
      submitted: false,
      // 故意跳过与查找失败必须分开记：GLOBAL_ROOM 的动作本就要求具体房才能行动（文件头安全政策），
      // 把它们混在 "room memory not found" 里会让账本把设计读成故障。
      reason:
        room === GLOBAL_ROOM || room === undefined
          ? "action has no room dimension (GLOBAL_ROOM)"
          : `room memory not found: ${room}`,
    };
  }

  // 读取威胁评估结果
  const threatAssessment = g.threatAssessments?.get(room);
  if (!threatAssessment) {
    // 无威胁评估数据——防御有独立链路（tower-defense），标记不重复
    return {
      submitted: false,
      reason: "no threat assessment available — tower-defense handles independently",
    };
  }

  const level = threatAssessment.level;
  const intent = threatAssessment.estimatedIntent.intent;
  const posture = threatAssessment.recommendedPosture;

  // CRITICAL + NUCLEAR/SIEGE + safeMode 可用 → 标记 safeMode 需求
  // 不直接调 Game.rooms[room].controller.activateSafeMode()——由 kernel 层在下一 tick 消费
  if (
    level === "CRITICAL" &&
    (intent === "NUCLEAR" || intent === "FULL_ASSAULT" || intent === "SIEGE") &&
    (Game.rooms[room]?.controller?.safeModeAvailable ?? 0) > 0
  ) {
    // 标记 safeMode 需求到 room memory，供 kernel/consumers 读取
    if (!roomMem.defenseState) roomMem.defenseState = {} as RoomMemory["defenseState"];
    if (roomMem.defenseState) {
      roomMem.defenseState.safeModeRequested = true;
      roomMem.defenseState.safeModeRequestTick = ctx.tick;
      roomMem.defenseState.safeModeReason = `CRITICAL+${intent} corr=${correlationId}`;
    }
    log.info(
      "recovery",
      `[${ctx.tick}] recovery: DEFENSE_RESPONSE safeMode requested` +
        ` room=${room} level=${level} intent=${intent} corr=${correlationId}`,
    );
    return {
      submitted: true,
      executionRef: `safe-mode:${room}`,
      reason: `safeMode requested for CRITICAL ${intent} threat`,
    };
  }

  // HIGH/CRITICAL → 提交 defender spawn 请求
  if (level === "HIGH" || level === "CRITICAL") {
    // 检查是否已有存活 defender
    const livingDefenders = getCreepCache().filter(
      c => c.memory.role === "defender" && c.memory.home === room && !c.spawning,
    ).length;

    if (livingDefenders >= 2) {
      // 守卫已在岗 ⇒ 防御需求已被满足，无需任何执行。noOp：立即落成功终态
      // —— "defenders-existing:*" 不是真实 spawn ref（按 role:room 解析必落空），
      // 进验证管线会以 retryable 形态重试烧穿（defense_response 5×50t）。
      return {
        submitted: true,
        executionRef: `defenders-existing:${room}`,
        reason: `${livingDefenders} defenders already alive`,
        noOp: true,
      };
    }

    // 提交 defender spawn 请求
    const key = spawnKey("defender", room, 0);

    if (hasRoomRequest(roomMem, key)) {
      return {
        submitted: true,
        executionRef: key,
        reason: "defender already in queue (idempotent)",
      };
    }

    const energyCapacity = Game.rooms[room]?.energyCapacityAvailable ?? 300;
    const energyAvailable = Game.rooms[room]?.energyAvailable ?? 0;
    const rcl = Game.rooms[room]?.controller?.level ?? 1;
    const body = degradeBody(selectBody("defender", energyCapacity, { rcl }), energyAvailable, [
      "attack",
      "move",
    ]) ?? [ATTACK, MOVE];

    submitRoomRequests(roomMem, [
      buildSpawnRequest(ctx.tick, {
        key,
        role: "defender",
        home: room,
        priority: 0, // P0 紧急——防御响应
        survival: true, // 本房防御响应
        body,
        memory: {
          role: "defender",
          home: room,
          mode: "acquire",
          recoveryCorrelationId: correlationId,
        } as CreepMemory,
      }),
    ]);

    log.info(
      "recovery",
      `[${ctx.tick}] recovery: DEFENSE_RESPONSE defender spawned` +
        ` room=${room} level=${level} intent=${intent} posture=${posture}` +
        ` corr=${correlationId}`,
    );
    return {
      submitted: true,
      executionRef: key,
      reason: `defender spawn submitted for ${level} ${intent} threat`,
    };
  }

  // MEDIUM 或更低 → tower-defense 独立处理
  // 移交声明即本动作的全部产出：tower-defense 有独立链路，恢复管线没有可执行
  // /可验证的凭据。noOp：立即落成功终态 —— 伪 ref 进验证管线会以 retryable
  // 形态重试烧穿，制造与威胁实态无关的 escalation 噪声。
  return {
    submitted: true,
    executionRef: `tower-defense:${room}`,
    reason: `threat ${level} handled by tower-defense (posture=${posture})`,
    noOp: true,
  };
}

// ─── Verification ─────────────────────────────────────────

/**
 * 验证已提交的 Action（检查 World State 是否改善）。

 * 对状态为 "executing" 的 Action：
 *   1. 检查 executionRef 是否仍然有效（spawn 请求是否还在队列 / creep 是否已出生）
 *   2. 如果已过 estimatedRecoveryTime → 进入 verifying
 *   3. 对比 Before/After World State
 */
function verifyPendingActions(g: ReturnType<typeof globalCache>, ctx: TickContext): void {
  const table = g.recoveryActionTable as RecoveryActionTable | undefined;
  if (!table || table.size === 0) return;

  const beforeStates = g.recoveryBeforeStates as Map<string, RecoveryWorldSnapshot> | undefined;
  if (!beforeStates) return;

  const tick = ctx.tick;

  for (const [key, record] of table) {
    if (record.state !== "executing" && record.state !== "verifying") continue;

    // 获取 Before-State
    const beforeState = beforeStates.get(key);
    if (!beforeState) continue;

    // 捕获 After-State
    const afterState = captureWorldSnapshot(g, {
      id: record.actionId,
      type: record.type,
      domain: record.domain,
      room: record.room ?? GLOBAL_ROOM,
      targetFailureId: record.failureId,
    } as RecoveryAction);

    // 检查是否过了 estimatedRecoveryTime
    const elapsed = tick - record.submittedAt;

    // 对于 executing 状态，先检查执行引用是否仍然活跃
    if (record.state === "executing") {
      const stillActive = isExecutionRefActive(record.executionRef, record.type);
      if (!stillActive && elapsed > 50) {
        // 执行引用不活跃 — 可能已完成或失败
        // 进入验证阶段
        const newRecord = markVerifying(record, tick);
        table.set(key, newRecord);
        continue;
      }
    }

    // 验证结果
    const verification = evaluateRecoveryResult({
      beforeState,
      afterState,
      action: {
        id: record.actionId,
        type: record.type,
        targetFailureId: record.failureId,
        domain: record.domain,
        room: record.room ?? GLOBAL_ROOM,
        priority: 0,
        estimatedCost: 0,
        estimatedBenefit: 0,
        roi: 0,
        urgent: false,
        estimatedRecoveryTime: 100,
        description: "",
        recommendation: "",
      } as RecoveryAction,
      elapsedTicks: elapsed,
    });

    // 只有在足够时间过去后才判定
    if (elapsed < 50) continue; // 至少等 50 tick 才验证

    switch (verification) {
      case "success": {
        const newRecord = markSucceeded(record, tick, verification);
        table.set(key, newRecord);
        beforeStates.delete(key);
        log.info(
          "recovery",
          `[${tick}] recovery: SUCCEEDED ${record.type}` +
            ` domain=${record.domain} attempt=${record.attempts}` +
            ` corr=${record.correlationId}`,
        );
        break;
      }
      case "partial":
        // 部分恢复 — 继续等待
        continue;
      case "failed": {
        const policy = getRetryPolicy(record.type);
        const retryable =
          record.attempts < record.maxAttempts && policy.classification === "retryable";
        const newRecord = markFailed(
          record,
          tick,
          `verification: no improvement after ${elapsed}t`,
          retryable,
        );
        table.set(key, newRecord);
        // 验证期烧穿同样走转移点计数（attempts 烧满 → terminal）。
        recordTerminalTransitionOnce(
          newRecord,
          `verification: no improvement after ${elapsed}t`,
          tick,
        );

        // 检查是否需要 Escalation
        if (newRecord.state === "failed" || newRecord.state === "terminal") {
          maybeRecordEscalation(newRecord, tick);

          // 检查是否需要标记为不可恢复
          if (newRecord.state === "terminal") {
            const unviability = evaluateRecoveryUnviability({
              room: record.room ?? "",
              domain: record.domain,
              totalAttempts: newRecord.attempts,
              totalInvested: 0,
              totalRecoveryTime: tick - record.submittedAt,
              tick,
            });
            if (unviability.unviable) {
              log.info(
                "recovery",
                `[${tick}] recovery: UNVIABLE ${record.type}` +
                  ` domain=${record.domain} room=${record.room ?? "global"}` +
                  ` reason="${unviability.reason}"` +
                  ` corr=${record.correlationId}`,
              );
            }
          }
        }
        break;
      }
      case "no_progress":
        // 提交成功但无进展 — 继续等待直到 estimatedRecoveryTime * 2
        if (elapsed > 200) {
          // 超时 — 标记失败
          const newRecord = markFailed(record, tick, "no progress after 200t", true);
          table.set(key, newRecord);
          // 无进展超时也可能烧穿（attempts 已满时 markFailed 落 terminal）。
          recordTerminalTransitionOnce(newRecord, "no progress after 200t", tick);
          // 阶段 E 审计（E.4）：烧穿到 terminal 与提交期烧穿、验证期 failed 同权 ——
          // 落 escalation 清单/事件环。此前缺这一步：终态只有 heap 里的转移计数，
          // 换码即失，"这条恢复从来没起过作用"在 Memory 里查无实据。
          if (newRecord.state === "terminal") maybeRecordEscalation(newRecord, tick);
        }
        break;
    }
  }
}

/**
 * 检查执行引用是否仍然活跃。
 *
 * 兜底行为确认（不改）：非 spawn 族、非 remote_stall 的动作类型一律返回 true
 * （默认视为活跃）—— 即未识别的 ref 不会因「引用失活」提前转入 verifying，
 * 只能靠 World State 对比在时间窗后判定。因此执行器侧绝不允许把常量占位 ref
 * （procurement:* / cpu-conserve 等）随 submitted:true 送进管线：这类动作已被
 * noOp 语义在提交侧即时落终态，正常不会到达本函数；本函数对未知 ref 返回 true
 * 只是既有的宽容兜底（宁可多等一个验证窗，也不误杀真实执行中的动作）。
 */
function isExecutionRefActive(executionRef: string | undefined, actionType: string): boolean {
  if (!executionRef) return false;

  // spawn 请求：检查是否还在队列
  if (
    actionType === "spawn_recovery" ||
    actionType === "logistics_fix" ||
    actionType === "population_rebuild" ||
    actionType === "energy_redirect" ||
    actionType === "defense_response"
  ) {
    // 检查是否已有对应 creep 存活
    // executionRef 格式: "role:room:index"（与 spawnKey 统一）
    const parts = executionRef.split(":");
    const role = parts[0] ?? "";
    const room = parts[1] ?? "";

    // 如果已有存活 creep → 执行引用已转化为实际行动
    const hasCreep = getCreepCache().some(
      c => c.memory.role === role && c.memory.home === room && !c.spawning,
    );
    if (hasCreep) return true; // creep 存活 = 仍在执行

    // 检查请求是否还在队列
    const roomMem = Memory.rooms[room];
    if (roomMem?.spawnQueue) {
      return hasRoomRequest(roomMem, executionRef);
    }
    return false;
  }

  // remote_stall：检查 op.state 是否仍为 paused
  if (actionType === "remote_stall") {
    const parts = executionRef.split(":");
    const home = parts[0] ?? "";
    const target = parts[1] ?? "";
    const op = Memory.rooms[home]?.remoteOps?.[target];
    return op?.state === "paused";
  }

  return true; // 默认认为仍然活跃
}

// ─── 辅助函数 ──────────────────────────────────────────────

/**
 * 捕获当前 World State 快照（用于 Verification 的 Before/After 对比）。
 */
function captureWorldSnapshot(
  g: ReturnType<typeof globalCache>,
  action: RecoveryAction,
): RecoveryWorldSnapshot {
  const health = g.empireHealth;
  const failureGraph = g.failureGraph;
  // 房名一律取 action.room。此前这里写的是 `action.targetFailureId.split(":")[1]`
  // —— 也就是本文件头部注释明令禁止的那种按位置解析：id 的形状在生产者之间不一致
  // （`failure:<dim>:<tick>` 与 `failure:colony:<room>:<tick>` 并存），split 拿到的其实是**维度名**，
  // 于是 before/after 两侧的 room/energyAvailable/activeRemoteOps 永远取不到值，
  // 验收只剩全局人口一个指标可用。
  const room = action.room;

  // 目标领域的健康度
  const dim = health?.dimensions.find(d => d.name === action.domain);
  const domainScore = dim?.score ?? 0.5;
  const domainLevel = dim?.level ?? "stable";

  // 房间级数据
  let energyAvailable: number | undefined;
  let controllerProgress: number | undefined;
  if (room && Game.rooms[room]) {
    energyAvailable = Game.rooms[room]!.energyAvailable;
    controllerProgress = Game.rooms[room]!.controller?.progress;
  }

  // 人口
  const population = Object.keys(Game.creeps).length;

  // 物流投递率
  const deliveryRate = g.logisticsHealth?.deliveryRate;

  // 远矿运营数
  let activeRemoteOps = 0;
  if (room) {
    const ops = Memory.rooms[room]?.remoteOps;
    if (ops) {
      for (const op of Object.values(ops)) {
        if (op.state === "active") activeRemoteOps++;
      }
    }
  }

  return {
    healthScore: health?.score ?? 0.5,
    healthLevel: health?.level ?? "stable",
    activeFailureCount: failureGraph?.nodes.filter(n => !n.resolved).length ?? 0,
    domainScore,
    domainLevel,
    room,
    energyAvailable,
    population,
    controllerProgress,
    deliveryRate,
    activeRemoteOps,
  };
}

/**
 * 计算帝国总能量储备。
 */
function computeEmpireEnergyReserve(ctx: TickContext): number {
  let total = 0;
  for (const snap of ctx.snapshots()) {
    total += snap.energyAvailable;
    if (snap.storage) {
      total += snap.storage.store.getUsedCapacity(RESOURCE_ENERGY);
    }
  }
  return total;
}

/**
 * 统计活跃 Recovery 数量。
 */
function countActiveRecoveries(table: RecoveryActionTable): number {
  let count = 0;
  for (const record of table.values()) {
    if (isActionActive(record)) count++;
  }
  return count;
}

// ─── War Abort Signal 消费 ──────────────────

/**
 * 侦读 globalCache.warAbortSignals（单槽，纯读不改状态）并转换为 RecoveryAction。
 *
 * 幂等性机制（双层去重）：
 *   1. tick 级去重：lastConsumedAbortTick（ack 时置位）确保已处理过的信号不再消费
 *   2. domain 级去重：recoveryIdempotencyKey 确保同一 sponsor+reason
 *      不重复提交（lifecycle cooldown 机制）
 *
 * 边界：
 *   - 只读 globalCache.warAbortSignals（Military 写入的公开信号）
 *   - 通过 domain 纯函数 mapAbortSignalsToRecoveryActions 转换
 *   - 不执行 Recovery（只产出 Action，由 translateAndSubmit 执行）
 *
 * @returns signal + 转换结果（action 可为 null）；无待消费信号返回 undefined。
 * ack 由调用方在动作处理到终态后调用 ackWarAbortSignal —— 提交上限截断时
 * 信号留槽重试，不丢。
 */
function peekWarAbortSignal(
  g: ReturnType<typeof globalCache>,
  tick: number,
): { signal: WarAbortSignal; action: RecoveryAction | null } | undefined {
  const signal = g.warAbortSignals;
  if (!signal) return undefined;
  // tick 级幂等：ack 过的信号不再消费
  if (signal.tick === lastConsumedAbortTick) return undefined;
  // 只消费当前或更早 tick 写入的信号（不消费未来信号）
  if (signal.tick > tick) return undefined;
  // 通过 domain 纯函数转换
  const action = mapAbortSignalsToRecoveryActions([signal as WarAbortSignal])[0] ?? null;
  return { signal, action };
}

/**
 * ack 一条 war 止损信号：置 tick 级去重标记、清单槽、记录 WarOutcome 事件。
 * 仅在动作处理到终态（提交成功 / auto_resolve ack / 终态失败）后调用；
 * 信号有效但映射不出动作时也由调用方立即 ack（防单槽永久占位）。
 */
function ackWarAbortSignal(g: ReturnType<typeof globalCache>, tick: number): void {
  const signal = g.warAbortSignals;
  if (!signal) return;
  lastConsumedAbortTick = signal.tick;
  g.warAbortSignals = undefined;
  // outcomeCode=-1 是 Recovery 触发的特殊编码
  recordTyped(EventKind.WarOutcome, signal.targetRoom, {
    outcomeCode: -1,
    spawned: signal.spawned,
    reasonCode: 1,
  });
  log.info(
    "recovery",
    `[${tick}] recovery: WAR_ABORT acked` +
      ` reason=${signal.reason} outcome=${signal.outcome}` +
      ` sponsor=${signal.sponsor} target=${signal.targetRoom}`,
  );
}

// ─── Tactical Abort Signal 消费 ──────────────────

/** tactical 止损信号队列与 ack 账本（globalCache 堆层扩展，global reset 同生共死）。 */
interface TacticalAbortQueueCache {
  tacticalAbortSignals?: TacticalAbortSignal[];
  /** 已处理的 signalId → ack tick。有界：消费时按 TTL 清理过期 ack。 */
  tacticalAbortAckIds?: Map<string, number>;
}

/** tactical 信号入队后的最大存活窗口（tick）：与生产侧 tactical-runtime 的队列
 * TTL 同一窗口量级 —— 超窗信号按过期 ack 丢弃（战场状态已过时）。 */
const TACTICAL_SIGNAL_TTL_TICKS = 200;

/** 消费条目：转换出的动作 + 来源信号标记（处理到终态后 ack 用）。 */
interface RecoveryEntry {
  action: RecoveryAction;
  /** tactical 队列来源的信号 id（ack 账本键）。 */
  signalId?: string;
  /** warAbortSignals 单槽来源（ack = 置 lastConsumedAbortTick 并清槽）。 */
  war?: boolean;
}

/**
 * 消费 globalCache.tacticalAbortSignals —— 有界队列 + signalId ack（at-least-once）。
 *
 * 原实现是「每 run 清空即失」：tactical-runtime 每 run 重置列表、本系统 interval=10，
 * 相位因 CPU 跳拍错开时未消费的信号直接丢失。现在：
 * - 未 ack 的信号留队（生产侧不再清空，队列由生产侧 TTL/容量维持有界）；
 * - 动作提交成功或落终态后由 run 循环 ack；可重试失败不 ack，下个 run 重试；
 * - 超过 TTL 的信号按过期 ack 丢弃（不再转换）。
 *
 * 房间维度取 signal.sponsorRoom / signal.targetRoom 显式字段 —— 禁止从
 * operationId 按位置猜房名（形状未经约定，必然读错；显式字段由生产侧填充）。
 */
function consumeTacticalAbortSignals(g: GlobalCache & TacticalAbortQueueCache): RecoveryEntry[] {
  const signals = g.tacticalAbortSignals;
  if (!signals || signals.length === 0) return [];

  const acks = (g.tacticalAbortAckIds ??= new Map<string, number>());
  const now = Game.time;
  for (const [id, at] of acks) {
    if (now - at > TACTICAL_SIGNAL_TTL_TICKS) acks.delete(id);
  }

  const pending: TacticalAbortSignal[] = [];
  const entries: RecoveryEntry[] = [];
  for (const sig of signals) {
    if (acks.has(sig.signalId)) continue; // 已处理 — ack 幂等
    if (now - sig.tick > TACTICAL_SIGNAL_TTL_TICKS) {
      // 过期 — ack 丢弃：转换出来也是过期决策，且防坏信号无限占队。
      acks.set(sig.signalId, now);
      continue;
    }
    const action = bridgeTacticalAbortSignal(sig);
    if (!action) {
      // 缺房间维度或无匹配映射 — 转换结果是永久的（无动作可做），ack 防重扫。
      log.warn(
        "recovery",
        `[${now}] recovery: TACTICAL_ABORT dropped (no bridgeable action)` +
          ` op=${sig.operationId} reason=${sig.reason}`,
      );
      acks.set(sig.signalId, now);
      continue;
    }
    entries.push({ action, signalId: sig.signalId });
    pending.push(sig); // 未 ack — 留队等待处理结果
  }
  g.tacticalAbortSignals = pending;
  return entries;
}

/** 单条 tactical 信号 → WarAbortSignal（复用既有映射管线）。 */
function bridgeTacticalAbortSignal(sig: TacticalAbortSignal): RecoveryAction | null {
  if (!sig.sponsorRoom || !sig.targetRoom) return null;
  // TacticalAbortReason → WarAbortSignal.reason 映射
  const reasonMap: Record<string, string> = {
    SQUAD_BROKEN: "ATTRITION",
    HEALER_LOST: "ATTRITION",
    ENEMY_CAPABILITY_SURGE: "ATTRITION",
    INTEL_STALE: "PLAN_TIMEOUT",
    LOGISTICS_FAILURE: "ATTRITION",
    CASUALTY_EXCEEDED: "ATTRITION",
    OBJECTIVE_UNACHIEVABLE: "NO_TARGET",
    AUTHORIZATION_REVOKED: "POSTURE",
  };
  return (
    mapAbortSignalsToRecoveryActions([
      {
        tick: sig.tick,
        reason: reasonMap[sig.reason] ?? "ATTRITION",
        targetRoom: sig.targetRoom,
        sponsor: sig.sponsorRoom,
        spawned: 0,
        outcome: "unknown",
        operationId: sig.operationId,
      },
    ])[0] ?? null
  );
}

/** ack 一条 tactical 信号（处理到终态后调用；幂等 — 重复 ack 无副作用）。 */
function ackTacticalSignal(
  g: GlobalCache & TacticalAbortQueueCache,
  signalId: string,
  tick: number,
): void {
  (g.tacticalAbortAckIds ??= new Map<string, number>()).set(signalId, tick);
}
