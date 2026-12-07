/** Empire Health System */
import { recordTyped } from "../../kernel/event-log";
import { EMPIRE_ECONOMY_SCALE, HEALTH_NAMES_BY_CODE } from "../../domain/economy/empire-snapshot";
import type { Priority, System, TickContext } from "../../kernel/contracts";
import { globalCache } from "../../kernel/global-cache";
import {
  evaluateEmpireHealth,
  mapEconomicHealth,
  mapResourceHealth,
  mapLogisticsHealth,
  mapNetworkHealth,
  mapThreatHealth,
  mapCpuHealth,
  mapSpawnHealth,
  dimensionScore,
  type DimensionHealth,
} from "../../domain/strategy/empire-health";
import {
  buildFailureGraph,
  findRootCauses,
  analyzeImpact,
  type FailureNode,
} from "../../domain/strategy/failure-propagation";
import {
  prioritizeRecovery,
  GLOBAL_ROOM,
  type CooldownTable,
  type RecoveryAction,
} from "../../domain/strategy/recovery-priority";
// filterRequiresRoomActions（房间能力门，纯函数）：无房需房动作在规划层拦截，切断
// executor 拒签死循环（私服实证 energy_redirect 3396 次）。拦截的观测写入
// （structural_no_room）在系统层经 kernel/memory.recordRecoveryRejection 完成 ——
// domain 纯度红线禁止 domain 层触碰 Memory。
// reconcileStructuralNoRoomStreak：连续 N 周期无法归因 → 显式 escalation（阶段 E，BIZ-4）；
// upsertEscalation：复用既有 escalation 清单/事件环路径。
import {
  filterRequiresRoomActions,
  reconcileStructuralNoRoomStreak,
  upsertEscalation,
} from "../../domain/strategy/recovery-lifecycle";
import { recordRecoveryRejection } from "../../kernel/memory";
import { E5_STALE_TICKS } from "../../kernel/expectations";
import {
  computeAutonomyScore,
  detectNoProgress,
  detectThrashing,
  evaluateAutonomyStatus,
} from "../../domain/strategy/autonomy-metrics";
import { log } from "../../kernel/log";
import { safeRun } from "../../kernel/safe-run";
import {
  pruneExpiredStrategyOverrides,
  reviewStrategy,
} from "../../domain/strategy/strategy-reviewer";
import { archiveTerminalEscalations } from "../../domain/strategy/recovery-lifecycle";
import { CONFIG } from "../../config";
import { EventKind } from "../../kernel/event-log";

// ─── 历史数据追踪（heap，跨 tick 持久）──────────────────

// ─── 系统定义 ──────────────────────────────────────────────

export const empireHealthSystem: System = {
  name: "empire-health",
  priority: 1 as Priority,
  interval: 100,
  phase: "main",

  run(ctx: TickContext): void {
    const g = globalCache();
    const tick = ctx.tick;

    // ── 1. 收集各维度健康信号 ──
    const energyHealth = deriveEnergyHealth(g);
    const mineralHealth = deriveMineralHealth(g);
    const logisticsHealth = deriveLogisticsHealth(g);
    const networkHealth = deriveNetworkHealth(g);
    const colonyHealth = deriveColonyHealth(g, ctx);
    const threatHealth = deriveThreatHealth(g);
    const spawnHealth = deriveSpawnHealth(g, ctx);
    const cpuHealth = deriveCpuHealth(ctx);

    // ── 2. 获取上次评估结果（Hysteresis 输入）──
    const prevResult = g.empireHealth;
    const prevLevel = prevResult?.level;
    const prevScore = prevResult?.score;

    // ── 3. 评估帝国综合健康度 ──
    const healthResult = evaluateEmpireHealth({
      energyHealth: energyHealth.level,
      energyScore: energyHealth.score,
      mineralHealth: mineralHealth.level,
      mineralScore: mineralHealth.score,
      logisticsHealth: logisticsHealth.level,
      logisticsScore: logisticsHealth.score,
      networkHealth: networkHealth.level,
      networkScore: networkHealth.score,
      colonyHealth: colonyHealth.level,
      colonyScore: colonyHealth.score,
      threatHealth: threatHealth.level,
      threatScore: threatHealth.score,
      spawnHealth: spawnHealth.level,
      spawnScore: spawnHealth.score,
      cpuHealth: cpuHealth.level,
      cpuScore: cpuHealth.score,
      prevLevel,
      prevScore,
      tick,
    });

    // ── 4. 收集活跃失败节点 ──
    const activeFailures = collectActiveFailures(g, ctx, healthResult);

    // ── 5. 构建失败传播图 ──
    const failureGraph = buildFailureGraph(activeFailures, tick);

    // ── 6. 根因检测 + 影响范围分析 ──
    const rootCauses = findRootCauses(failureGraph);
    const rootCauseIds = new Set(rootCauses.map(r => r.id));

    const impacts = new Map<string, NonNullable<ReturnType<typeof analyzeImpact>>>();
    for (const rc of rootCauses) {
      const impact = analyzeImpact(failureGraph, rc.id);
      if (impact) impacts.set(rc.id, impact);
    }

    // ── 7. 计算恢复优先级（输出即过房间能力门）──
    // filterRequiresRoomActions：无房 + 需房类型的动作在生成面拦截，不进队列 ——
    // executor 的 GLOBAL_ROOM 跳过分支保留为纵深防御，但上游不再生产注定被拒的请求。
    // 拦截留痕 structural_no_room（与执行拒签的 retryable 等分类区分，不创建执行记录）；
    // failure 节点不受影响（诊断面完整保留）。
    const cooldowns = g.recoveryCooldowns ?? (new Map() as CooldownTable);
    const gate = filterRequiresRoomActions(
      prioritizeRecovery(activeFailures, rootCauseIds, impacts, cooldowns, tick),
    );
    for (const blocked of gate.blocked) {
      recordRecoveryRejection(
        blocked.type,
        "structural_no_room",
        `no room dimension: ${blocked.targetFailureId}`,
        tick,
      );
    }
    // 阶段 E（E.2）：拦截本身是"等待更多证据"，但若证据源永远不产出房间（归因判据
    // 持续不满足），等待不能是无限静默 —— streak 达阈值时经既有 escalation 路径
    // （Memory.kernel.escalations 清单 + RecoveryEscalation 事件环）显形为
    // "等待更多证据或人工介入"，落实恢复设计"不得静默丢弃"约束的可见化。
    const structuralStreak = reconcileStructuralNoRoomStreak(g.structuralNoRoomStreak, gate);
    g.structuralNoRoomStreak = structuralStreak.streaks;
    for (const fired of structuralStreak.fired) {
      if (!Memory.kernel) Memory.kernel = {};
      const esc = upsertEscalation(Memory.kernel.escalations, {
        room: GLOBAL_ROOM,
        domain: fired.domain,
        actionType: fired.actionType,
        tick,
        attempts: fired.streak,
        terminal: false,
      });
      Memory.kernel.escalations = esc.list;
      if (esc.shouldEmit) {
        recordTyped(EventKind.RecoveryEscalation, GLOBAL_ROOM, {
          attempts: fired.streak,
          terminal: 0,
          repeats: esc.repeats,
        });
      }
      log.info(
        "empire-health-system",
        `empire-health: STRUCTURAL_NO_ROOM escalation ${fired.key} — ` +
          `连续 ${fired.streak} 周期无法归因的需房恢复需求，等待更多证据或人工介入`,
      );
    }
    // 根因身份接线：动作生成（computeRecoveryPriority）不认识 cause 字段，在此按
    // targetFailureId 把 FailureNode.cause 填入 RecoveryAction.rootCause —— 幂等键
    // 第 4 段自此对 empire 路径生效（同房同类型不同根因互不遮蔽，同根因重放幂等）。
    // 只接线提交面（kept）：blocked 仅记 structural_no_room 观测、不建追踪键，无需身份段。
    const recoveryActions = attachFailureRootCauses(gate.kept, activeFailures);

    // ── 8. 自治指标计算 ──
    // 维护历史数据（heap）
    if (!g.__healthHistory) g.__healthHistory = [];
    if (!g.__postureHistory) g.__postureHistory = [];
    if (!g.__netFlowHistory) g.__netFlowHistory = [];
    if (!g.__reserveHistory) g.__reserveHistory = [];
    if (!g.__populationHistory) g.__populationHistory = [];
    if (!g.__failureCountHistory) g.__failureCountHistory = [];

    const healthHistory = g.__healthHistory;
    const postureHistory = g.__postureHistory;
    const netFlowHistory = g.__netFlowHistory;
    const reserveHistory = g.__reserveHistory;
    const populationHistory = g.__populationHistory;
    const failureCountHistory = g.__failureCountHistory;

    // 追加当前数据
    healthHistory.push({ tick, level: healthResult.level, score: healthResult.score });
    postureHistory.push({ tick, posture: threatHealth.evidence });

    // 从 empireEconomy snapshot 获取经济数据
    const empireEcon = Memory.kernel?.empireEconomy;
    if (empireEcon) {
      netFlowHistory.push(empireEcon.nf / EMPIRE_ECONOMY_SCALE.nf);
      reserveHistory.push(empireEcon.tr);
    }

    // 人口统计：优先复用 buildSnapshots 预构建的 globalCache.totalPopulation。
    // 消除 Object.keys(Game.creeps).length 的全量遍历。
    const totalPop = globalCache().totalPopulation ?? 0;
    populationHistory.push(totalPop);
    failureCountHistory.push(activeFailures.length);

    // 限制历史长度（10000 tick / 100 tick interval = 100 条）
    const MAX_HISTORY = 100;
    while (healthHistory.length > MAX_HISTORY) healthHistory.shift();
    while (postureHistory.length > MAX_HISTORY) postureHistory.shift();
    while (netFlowHistory.length > MAX_HISTORY) netFlowHistory.shift();
    while (reserveHistory.length > MAX_HISTORY) reserveHistory.shift();
    while (populationHistory.length > MAX_HISTORY) populationHistory.shift();
    while (failureCountHistory.length > MAX_HISTORY) failureCountHistory.shift();

    // 计算 Autonomy Score
    const consecutiveStableTicks =
      prevResult && prevResult.level !== "critical" && prevResult.level !== "degraded"
        ? (g.__consecutiveStableTicks ?? 0) + 100
        : 0;
    g.__consecutiveStableTicks = consecutiveStableTicks;

    const autonomyScore = computeAutonomyScore({
      economicLoopActive: healthResult.level !== "critical",
      economicLoopRate: energyHealth.score,
      totalFailuresDetected: g.__totalFailuresDetected ?? 0,
      autoRecoveredFailures: g.__autoRecoveredFailures ?? 0,
      activeFailures: activeFailures.length,
      manualInterventions: 0, // 自治框架不追踪人工干预（需要 console hook）
      consecutiveStableTicks,
      lastDegradedTick:
        prevResult?.level === "degraded" || prevResult?.level === "critical" ? tick : undefined,
      perturbationCount: g.__perturbationCount ?? 0,
      totalRecoveryTime: g.__totalRecoveryTime ?? 0,
      tick,
      roomCount: countOwnedRooms(ctx),
    });

    // No-Progress 检测
    const noProgress = detectNoProgress({
      netFlowHistory,
      totalReserveHistory: reserveHistory,
      populationHistory,
      failureCountHistory,
      tick,
      window: 10, // 10 个采样点 = 1000 tick
    });

    // Thrashing 检测
    const thrashing = detectThrashing({
      healthLevelHistory: healthHistory.map(h => h.level),
      healthLevelTicks: healthHistory.map(h => h.tick),
      postureHistory: postureHistory.map(p => p.posture),
      postureTicks: postureHistory.map(p => p.tick),
      failureDomainCycles: g.__failureDomainCycles ?? {},
      tick,
      window: 1000,
    });

    // 综合自治状态
    const autonomyStatus = evaluateAutonomyStatus(autonomyScore, noProgress, thrashing);

    // ── 10. 写入 globalCache ──
    g.empireHealth = healthResult;
    g.failureGraph = failureGraph;
    g.recoveryActions = recoveryActions;
    g.autonomyStatus = autonomyStatus;
    g.recoveryCooldowns = cooldowns;

    // ── 11. 可观测性：等级变更时打日志 ──
    if (prevLevel !== healthResult.level) {
      log.info(
        "empire-health-system",
        `empire-health: ${prevLevel ?? "(none)"} → ${healthResult.level}` +
          ` score=${healthResult.score.toFixed(3)}` +
          ` bottleneck=${healthResult.bottleneck}` +
          ` recovering=${healthResult.recovering}${
            recoveryActions.length > 0 ? ` recoveryQueue=${recoveryActions.length}` : ""
          } autonomy=${autonomyStatus.score.score}(${autonomyStatus.score.level})${
            noProgress.detected ? ` NO_PROGRESS:${noProgress.stuckDimensions.join(",")}` : ""
          }${thrashing.detected ? ` THRASHING:${thrashing.type}` : ""}`,
      );
    }

    // 紧急恢复动作打日志
    const urgent = recoveryActions.find(a => a.urgent);
    if (urgent) {
      log.info(
        "empire-health-system",
        `empire-health: URGENT recovery → ${urgent.type}` +
          ` domain=${urgent.domain} priority=${urgent.priority}` +
          ` roi=${urgent.roi.toFixed(2)}: ${urgent.recommendation}`,
      );
    }

    // ── 12. 自进化 L1：策略复盘（100t 末尾）──
    // 从历史遥测推导姿态参数调整建议，写入 Memory.kernel.tuning.strategyOverrides。
    // empire-strategy 每 tick 读取 override 合并到 CONFIG.posture 之上。
    // 安全侧：CPU tier conserve/recovery 下跳过（外生信号不可信 + CPU 紧张）。
    if (ctx.budget.tier === "healthy" || ctx.budget.tier === "guarded") {
      safeRun(
        "strategy-reviewer",
        () => {
          const strategyResult = reviewStrategy({
            postureHistory,
            netFlowHistory,
            reserveHistory,
            healthHistory,
            noProgress,
            thrashing,
            tick,
            currentOverrides: Memory.kernel?.tuning?.strategyOverrides,
            defaultPosture: CONFIG.posture as Record<string, number>,
          });

          if (strategyResult.suggestions.length > 0) {
            if (!Memory.kernel) Memory.kernel = {};
            if (!Memory.kernel.tuning) {
              Memory.kernel.tuning = { lastTuned: 0, rooms: {} };
            }
            if (!Memory.kernel.tuning.strategyOverrides) {
              Memory.kernel.tuning.strategyOverrides = {};
            }
            for (const s of strategyResult.suggestions) {
              Memory.kernel.tuning.strategyOverrides[s.param] = {
                value: s.value,
                adjustedAt: tick,
                reason: s.reason,
              };
            }
            log.info("empire-health-system", strategyResult.summary);
            recordTyped(EventKind.StrategyReview, "", {
              suggestionCount: strategyResult.suggestions.length,
            });
          }

          // 过期 override 物理清理（2026-11-21 批次 3，立案 #11）：每轮复盘都执行
          //（与建议是否产生无关）。读侧早已跳过期条目，但条目永留 Memory 会误导复盘
          //（线上实证：49 万拍前的 minDwell=1600 看起来像现行配置）。按条数差决定写回，
          // 无过期条目时零写放大。
          const kernelForPrune = Memory.kernel;
          const prevOverrides = kernelForPrune?.tuning?.strategyOverrides;
          if (kernelForPrune?.tuning && prevOverrides) {
            const pruned = pruneExpiredStrategyOverrides(prevOverrides, tick);
            const dropped = Object.keys(prevOverrides).length - Object.keys(pruned).length;
            if (dropped > 0) {
              kernelForPrune.tuning.strategyOverrides = pruned;
              log.info(
                "empire-health-system",
                `strategy-reviewer: pruned ${dropped} expired strategy override(s)` +
                  ` (${Object.keys(pruned).length} live)`,
              );
            }
          }

          // escalation 终态休眠行周期归档（2026-11-22）：recovery-execution 的归档钩子
          // 只在**复发**时触发 —— 无复发的休眠终态行永驻清单（线上实证 terminal_trade
          // rep=207 挂了数天无人清）。复盘器每轮无条件扫一次，与 override 清理同款卫生段。
          const kernelForEsc = Memory.kernel;
          if (kernelForEsc && (kernelForEsc.escalations?.length ?? 0) > 0) {
            const escArch = archiveTerminalEscalations(kernelForEsc.escalations);
            if (escArch.archived.length > 0) {
              kernelForEsc.escalations = escArch.list;
              log.info(
                "empire-health-system",
                `strategy-reviewer: archived ${escArch.archived.length} dormant terminal ` +
                  `escalation(s) (${escArch.archived.map(a => `${a.room}/${a.actionType}`).join(",")})`,
              );
            }
          }
        },
        false,
      );
    }
  },
};

// ─── 维度健康度推导辅助 ────────────────────────────────────

interface DimensionResult {
  level: DimensionHealth;
  score: number;
  evidence: string;
}

function deriveEnergyHealth(_g: ReturnType<typeof globalCache>): DimensionResult {
  const econ = Memory.kernel?.empireEconomy;
  if (!econ) {
    return { level: "stable", score: 0.75, evidence: "no-economy-data" };
  }
  // econ.h 是 HEALTH_CODES 编码的 economic health（码表唯一真源=empire-snapshot）
  const healthStr = HEALTH_NAMES_BY_CODE[econ.h] ?? "stable";
  const level = mapEconomicHealth(healthStr);
  return { level, score: dimensionScore(level), evidence: `economic=${healthStr}` };
}

function deriveMineralHealth(g: ReturnType<typeof globalCache>): DimensionResult {
  const mrh = g.multiResourceHealth;
  if (!mrh) {
    return { level: "stable", score: 0.75, evidence: "no-mineral-data" };
  }
  const level = mapResourceHealth(mrh.health);
  return {
    level,
    score: dimensionScore(level),
    evidence: `multiResource=${mrh.health} worstMineral=${mrh.worstMineral ?? "none"}`,
  };
}

function deriveLogisticsHealth(g: ReturnType<typeof globalCache>): DimensionResult {
  const lh = g.logisticsHealth;
  if (!lh) {
    return { level: "stable", score: 0.75, evidence: "no-logistics-data" };
  }
  const level = mapLogisticsHealth(lh.level);
  return { level, score: dimensionScore(level), evidence: `logistics=${lh.level}` };
}

function deriveNetworkHealth(g: ReturnType<typeof globalCache>): DimensionResult {
  const nh = g.networkHealth;
  if (!nh) {
    return { level: "stable", score: 0.75, evidence: "no-network-data" };
  }
  const level = mapNetworkHealth(nh.level);
  return { level, score: dimensionScore(level), evidence: `network=${nh.level}` };
}

function deriveColonyHealth(_g: ReturnType<typeof globalCache>, ctx: TickContext): DimensionResult {
  // 聚合各 Colony 的 StabilityScore
  // 简化：用 ColonyState 推导
  let worstLevel: DimensionHealth = "healthy";
  let roomCount = 0;
  for (const snap of ctx.snapshots()) {
    roomCount++;
    const roomMem = Memory.rooms[snap.roomName];
    const colonyState = roomMem?.colonyState ?? "normal";
    if (colonyState === "recovery" || colonyState === "bootstrap") {
      worstLevel = "critical";
    } else if (colonyState === "defense" && worstLevel !== "critical") {
      worstLevel = "degraded";
    }
  }
  if (roomCount === 0) {
    return { level: "critical", score: 0.1, evidence: "no-rooms" };
  }
  return {
    level: worstLevel,
    score: dimensionScore(worstLevel),
    evidence: `rooms=${roomCount} worst=${worstLevel}`,
  };
}

function deriveThreatHealth(_g: ReturnType<typeof globalCache>): DimensionResult {
  // 从 Memory.kernel.strategy 读取 posture
  const posture = Memory.kernel?.strategy?.posture ?? "develop";
  const level = mapThreatHealth(posture);
  return { level, score: dimensionScore(level), evidence: `posture=${posture}` };
}

function deriveSpawnHealth(_g: ReturnType<typeof globalCache>, ctx: TickContext): DimensionResult {
  // 检查各房 spawn 状态
  let spawnAvailable = false;
  let starvationCount = 0;
  for (const snap of ctx.snapshots()) {
    if (snap.spawns && snap.spawns.length > 0) {
      spawnAvailable = true;
    }
    // spawn starvation 从 room memory 读取（可选字段，缺失视为 0）
    const roomMem = Memory.rooms[snap.roomName] as RoomMemory & { spawnStarvationCount?: number };
    if (roomMem?.spawnStarvationCount) {
      starvationCount += roomMem.spawnStarvationCount;
    }
  }
  const level = mapSpawnHealth(spawnAvailable, starvationCount);
  return {
    level,
    score: dimensionScore(level),
    evidence: `spawnAvail=${spawnAvailable} starvation=${starvationCount}`,
  };
}

function deriveCpuHealth(ctx: TickContext): DimensionResult {
  const tier = ctx.budget.tier;
  const level = mapCpuHealth(tier);
  return { level, score: dimensionScore(level), evidence: `cpuTier=${tier}` };
}

// ─── 活跃失败节点收集 ──────────────────────────────────────

/**
 * 健康维度 → 语义化根因标识（FailureNode.cause，幂等键第 4 段的身份判据）。
 *
 * 为什么收拢成常量表：cause 必须跨周期稳定（同根因同串），散落在各生产点内联
 * 拼串会让同一维度的根因身份随实现漂移，幂等键被拆散。命名全部取自代码已有语义：
 * bottleneck（logistics 归因字段）、starvation（spawn 计数字段）、population
 * collapse（spawn→colony 传播规则的条件文案）、hostile/posture（威胁姿态）、
 * tier degradation（CPU 预算降级）、poverty/shortage（经济/矿物匮乏）、imbalance
 * （网络净流量失衡）。禁止加入任何 tick / 随机量 / 动态数值成分。
 */
const DIMENSION_CAUSES: Readonly<Record<string, string>> = {
  energy: "energy-poverty",
  mineral: "mineral-shortage",
  logistics: "logistics-bottleneck",
  network: "network-imbalance",
  colony: "population-collapse",
  threat: "hostile-pressure",
  spawn: "spawn-starvation",
  cpu: "cpu-degradation",
};

/**
 * spawn 维度的房间归因：starvation 计数**唯一**最高的房。
 * 归因纪律（用户批复约束 4）：唯一且有证据才给房名 —— 并列最高或全零/无数据
 * 返回 undefined，调用方让动作落 structural_no_room 结构观测，不猜房名。
 *
 * @param entries 各房 starvation 计数
 * @returns 唯一最高房名，或 undefined
 */
export function pickUniqueMaxStarvationRoom(
  entries: readonly { room: string; count: number }[],
): string | undefined {
  const positive = entries.filter(e => e.count > 0);
  if (positive.length === 0) return undefined;
  const max = Math.max(...positive.map(e => e.count));
  const top = positive.filter(e => e.count === max);
  const first = top[0];
  return top.length === 1 && first ? first.room : undefined;
}

/**
 * network 维度的房间归因：worstDemandRoom + 双前置校验。
 *
 * 双校验的原因（防次生循环）：energy_redirect 的执行前置是"房有 storage 且无存活
 * distributor"（recovery-execution submitEnergyRedirect L607-618）—— demand 节点
 * 告诉我们哪里缺，但**不能执行**的缺口（无 storage 可调 / distributor 已在岗）不是
 * 它的病灶，带房只会把 GLOBAL_ROOM 死循环换成 "no storage"/"distributor alive"
 * 的 retryable 次生循环。校验在诊断侧完成，执行器契约不重复实现。
 * 成本：每 100t 一次 O(creeps) 遍历（仅 network 维度 degraded/critical 时），
 * 量级 <0.05 CPU/次。
 */
function networkAttributionRoom(g: ReturnType<typeof globalCache>): string | undefined {
  const room = g.networkHealth?.worstDemandRoom;
  if (!room) return undefined;
  if (Game.rooms[room]?.storage === undefined) return undefined;
  const hasLivingDistributor = Object.values(Game.creeps).some(
    c => c.memory.role === "distributor" && c.memory.home === room,
  );
  return hasLivingDistributor ? undefined : room;
}

/**
 * 收集本周期活跃失败节点（empire-health 全部 FailureNode 生产点的唯一入口）。
 *
 * 导出给测试：cause 的稳定性（同输入同串、无 tick 泄漏）需要直接对生产点断言，
 * 走系统 run() 全链会引入无关的 Memory/事件噪声。本函数只读 Memory.rooms 与
 * globalCache 信号，不写任何状态。
 */
export function collectActiveFailures(
  g: ReturnType<typeof globalCache>,
  ctx: TickContext,
  health: ReturnType<typeof evaluateEmpireHealth>,
): FailureNode[] {
  const failures: FailureNode[] = [];
  const tick = ctx.tick;

  // 房间归因（A 方向）：只对信号源自带房名归因的维度给房 —— logistics 的
  // bottleneckRoom 是健康度计算的直接产物；network 走双校验；spawn 取唯一最高。
  // 拿不到唯一可靠房间的维度（energy/mineral/threat/cpu/colony）不硬造房名，
  // 动作落 GLOBAL_ROOM 由能力门拦成 structural_no_room 观测（B 方向）。
  const roomByDomain = new Map<string, string>();
  const lhRoom = g.logisticsHealth?.bottleneckRoom;
  if (lhRoom) roomByDomain.set("logistics", lhRoom);
  const nhRoom = networkAttributionRoom(g);
  if (nhRoom) roomByDomain.set("network", nhRoom);
  const spawnEntries: { room: string; count: number }[] = [];
  for (const snap of ctx.snapshots()) {
    const roomMem = Memory.rooms[snap.roomName] as RoomMemory & { spawnStarvationCount?: number };
    if (roomMem?.spawnStarvationCount) {
      spawnEntries.push({ room: snap.roomName, count: roomMem.spawnStarvationCount });
    }
  }
  const spawnRoom = pickUniqueMaxStarvationRoom(spawnEntries);
  if (spawnRoom) roomByDomain.set("spawn", spawnRoom);

  // 从健康度维度推导失败节点
  for (const dim of health.dimensions) {
    if (dim.level === "critical" || dim.level === "degraded") {
      const domain = mapDimensionToDomain(dim.name);
      failures.push({
        id: `failure:${dim.name}:${tick}`,
        domain,
        severity: dim.level === "critical" ? "critical" : "error",
        description: `${dim.name} health is ${dim.level}: ${dim.evidence}`,
        detectedAt: tick,
        room: roomByDomain.get(domain),
        cause: DIMENSION_CAUSES[dim.name],
      });
    }
  }

  // 从 colony failure 检测结果补充
  for (const snap of ctx.snapshots()) {
    const roomMem = Memory.rooms[snap.roomName];
    const colonyState = roomMem?.colonyState;
    if (colonyState === "recovery") {
      failures.push({
        id: `failure:colony:${snap.roomName}:${tick}`,
        domain: "colony",
        severity: "critical",
        room: snap.roomName,
        description: `Colony ${snap.roomName} in recovery state`,
        detectedAt: tick,
        // 进入 recovery 态即人口已坍缩（spawn→colony 传播规则的同源语义）；
        // 与维度级 colony 失败共用一个根因身份，靠 room 段区分键。
        cause: "population-collapse",
      });
    }
  }

  // 发展停摆：controller.progress 长时间一动不动（复用 E5 的阈值与锚点，不新增阈值）。
  // 为什么不能靠上面那条 colonyState==="recovery"：那是**每 100 拍的瞬时抽样**，
  // 对一个在 normal↔recovery 之间每 50~400 拍横跳的房是概率性的，
  // 而对"人口齐备但升级/建造角色被抑制"的房（线上实测幼房）压根不响。
  // 锚点在 Memory（room-state 2.6c 维护），所以跨部署连续 —— 换码不会把这计时清零。
  for (const snap of ctx.snapshots()) {
    // 与 E5 同保护：满级房不判停摆（RCL8 由降级风险带那套迟滞自己管）。
    if (snap.rcl >= 8) continue;
    const changedAt = Memory.rooms[snap.roomName]?.controllerProgressChangedAt;
    if (changedAt === undefined) continue;
    const stall = tick - changedAt;
    if (stall <= E5_STALE_TICKS) continue;
    failures.push({
      id: `failure:development:${snap.roomName}:${tick}`,
      domain: "development",
      severity: "error",
      room: snap.roomName,
      description: `Controller progress stalled ${stall} ticks at rcl=${snap.rcl} in ${snap.roomName}`,
      detectedAt: tick,
      cause: "development-stall",
    });
  }

  // 从 logistics health 补充（房间归因同上：bottleneckRoom 有则带，无则 GLOBAL_ROOM 落能力门）
  const lh = g.logisticsHealth;
  if (lh && (lh.level === "critical" || lh.level === "degraded")) {
    failures.push({
      id: `failure:logistics:${tick}`,
      domain: "logistics",
      severity: lh.level === "critical" ? "critical" : "warning",
      description: `Logistics health ${lh.level}: ${lh.message}`,
      detectedAt: tick,
      room: lhRoom,
      cause: "logistics-bottleneck",
    });
  }

  // 从 network health 补充（worstDemandRoom 已过双校验：有 storage 且无 distributor 在岗）
  const nh = g.networkHealth;
  if (nh && (nh.level === "critical" || nh.level === "degraded")) {
    failures.push({
      id: `failure:network:${tick}`,
      domain: "network",
      severity: nh.level === "critical" ? "critical" : "warning",
      description: `Network health ${nh.level}`,
      detectedAt: tick,
      room: nhRoom,
      cause: "network-imbalance",
    });
  }

  return failures;
}

/**
 * 把失败节点的语义根因（FailureNode.cause）接线到恢复动作的幂等键身份
 * （RecoveryAction.rootCause，幂等键第 4 段）。
 *
 * 为什么在消费链补接线而不是改动作生成函数：动作生成是 domain 纯函数，不认识
 * FailureNode 之外的类型；本函数是唯一知道"哪个失败节点产出了哪个动作"的接线点
 * （按 targetFailureId 对号入座）。契约：
 *   - 仅 cause 存在的节点填写 rootCause；缺失时不填 —— 动作键退化为三段，与
 *     接线前行为一致（向后兼容）；
 *   - 纯函数，不改入参；动作顺序与条数保持不变（只增补身份字段）。
 *
 * @param actions 优先级层输出的动作队列（提交面）
 * @param failures 本周期收集的活跃失败节点（cause 来源）
 * @returns 增补 rootCause 后的新动作数组
 */
export function attachFailureRootCauses(
  actions: readonly RecoveryAction[],
  failures: readonly FailureNode[],
): RecoveryAction[] {
  const causeByFailureId = new Map<string, string>();
  for (const failure of failures) {
    // 同 id 后到者不覆盖先到者：cause 是常量级身份，同 id 理应同 cause，取首个即语义不变
    if (failure.cause !== undefined && !causeByFailureId.has(failure.id)) {
      causeByFailureId.set(failure.id, failure.cause);
    }
  }
  return actions.map(action => {
    const cause = causeByFailureId.get(action.targetFailureId);
    return cause === undefined ? action : { ...action, rootCause: cause };
  });
}

function mapDimensionToDomain(
  dimName: string,
): import("../../domain/strategy/failure-propagation").FailureDomain {
  switch (dimName) {
    case "energy":
      return "energy";
    case "mineral":
      return "mineral";
    case "logistics":
      return "logistics";
    case "network":
      return "network";
    case "colony":
      return "colony";
    case "threat":
      return "threat";
    case "spawn":
      return "spawn";
    case "cpu":
      return "cpu";
    default:
      return "energy";
  }
}

function countOwnedRooms(ctx: TickContext): number {
  let count = 0;
  for (const _ of ctx.snapshots()) count++;
  return count;
}
