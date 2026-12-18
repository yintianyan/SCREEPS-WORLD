/** Expansion Planner 系统 */
import { CONFIG } from "../../config";
import type {
  ExpansionCandidateMemory,
  ExpansionPlanMemory,
} from "../../domain/expansion/plan-memory";
import type { Priority, System, TickContext } from "../../kernel/contracts";
import { globalCache } from "../../kernel/global-cache";
import { queryEmpirePlannerInput, queryEmpirePlannerInputTick } from "./empire-economy";
import { queryRoomIntel, queryPlayerIntel } from "../intelligence";
import { recordStrategicInputStale } from "../../kernel/memory";
import { deriveAdversaryPressure } from "../../domain/expansion/adversary-pressure";
import { playerIntelEntryToRecord } from "../../domain/defense/player-intel";
import { evaluateExpansionPressure } from "../../domain/expansion/pressure";
import { discoverCandidates } from "../../domain/expansion/discovery";
import { scoreCandidates } from "../../domain/expansion/scoring";
import { rankCandidates, type RankedCandidate } from "../../domain/expansion/ranking";
import { estimateExpansionCost } from "../../domain/expansion/cost-model";
import { evaluatePayback } from "../../domain/expansion/payback";
import { evaluateRisk } from "../../domain/expansion/risk";
import { computeTieredBudget } from "../../domain/expansion/budget";
import { createPlan, updatePlanStatus, type ExpansionPlan } from "../../domain/expansion/plan";
import {
  deduplicatePlans,
  prunePlans,
  applyHysteresis,
  cancelStaleEvaluatedPlans,
  needsReevaluation,
  rehomePlanSponsors,
  DEFAULT_LIFECYCLE_OPTIONS,
} from "../../domain/expansion/plan-lifecycle";
import { explainDecision } from "../../domain/expansion/explanation";
import { buildExpansionDashboard } from "../../domain/expansion/dashboard";
import { evaluateExpansionReadinessExtended } from "../../domain/strategy/readiness";
import type { ExpansionCandidateV2 } from "../../domain/expansion/candidate";
import {
  dropInsufficientSources,
  dropOwnedRooms,
  dropReleasedRooms,
} from "../../domain/expansion/candidate";
import type { RoomIntel } from "../../domain/intel";

/** 从首个自有 controller 取帝国用户名；无自有房时返回 undefined（候选按无主处理）。 */
function resolveMyUsername(): string | undefined {
  for (const rn of Object.keys(Game.rooms)) {
    const ctrl = Game.rooms[rn]?.controller;
    if (ctrl?.my && ctrl.owner) return ctrl.owner.username;
  }
  return undefined;
}

/**
 * Expansion Planner 系统 — Intelligence 层薄壳。

 * 不执行任何 Expansion Action。只做评估、排序、Plan 生命周期管理。
 * 修复：推进 Plan 到 WAITING_EXECUTION 供 expansion-manager 消费。
 */

/**
 * Planner Input 快照的最大可接受年龄（tick）—— BIZ-6 输入有效期闸。
 *
 * 取 empire-economy interval（100）的 3 个周期：两个 interval 是两系统调度相位差
 * 的理论上界（见 readiness-tick.test.ts 的常态年龄推演），第三个周期留给"被 CPU
 * 档位跳过一整拍"的余量。超过它说明上游聚合已经长时间没跑（连续被跳过或
 * safe-run 吞掉了构建段），在旧快照上做 discovery/ranking 会把陈旧读数当成
 * 当拍决策依据 —— 此时跳过全量管线，只落标注 stale 的 dashboard + stats 落账。
 * 领域常量（不放 CONFIG）：这是 planner 与上游调度节奏的耦合值，不随部署配置变。
 *
 * 三方案取舍（阶段 F 设计点 2）：快照有效期（本实现）> 相位同步 > 消费者延后。
 * 相位同步依赖"两系统按固定相位先后运行"的调度假设——CPU 跳拍即失效，且失效
 * 后无法观测；消费者延后把新鲜度判断留给每个读者，口径各自漂移、读数互相矛盾。
 * 有效期闸是一处显式判定：降级行为（跳过全量管线 + stale 落账 + dashboard 标注）
 * 全部可观测，且能在测试里钉死（见 planner-input-staleness.test.ts）。
 */
export const PLANNER_INPUT_MAX_AGE_TICKS = 300;

export const expansionPlannerSystem: System = {
  name: "expansion-planner",
  priority: 1 as Priority,
  /** 每 100 tick 执行一次（与 empire-economy 同频，在其后运行消费 Planner Input）。 */
  interval: 100,
  run(ctx: TickContext): void {
    // ── 前置：消费 empire-economy 产出的 Planner Input ──
    const plannerInput = queryEmpirePlannerInput();
    if (!plannerInput) return;

    // Planner Input 快照的构建拍与年龄（BIZ-6 新鲜度闸的输入）。
    const plannerInputTick = queryEmpirePlannerInputTick();
    const plannerInputAge = ctx.tick - plannerInputTick;

    // ── 步 1：Expansion Pressure ──
    // BIZ-5：hasAdversaryPressure 从硬编码 false 改为从玩家情报派生（见
    // deriveAdversaryPressure 的判据注释）。ownedRooms 在这里提前采集一次，
    // 供超龄分支之前完成 pressure 计算，且与下方步 2 复用同一数组（避免
    // 对 ctx.snapshots() 的重复遍历）。
    const ownedRoomNames = Array.from(ctx.snapshots()).map(s => s.roomName);
    const playerRecords = queryPlayerIntel().map(e => playerIntelEntryToRecord(e, ctx.tick));
    const adversary = deriveAdversaryPressure({
      ownedRooms: ownedRoomNames,
      playerRecords,
      tick: ctx.tick,
      // 玩家 ≠ 己方（BIZ-5 判据 0）：排除情报面里理论不该存在的己方同名档案。
      myUsername: resolveMyUsername(),
    });
    const pressure = evaluateExpansionPressure(
      {
        view: plannerInput.resourceView,
        budget: plannerInput.budget,
        capacityProfiles: plannerInput.capacityProfiles,
        gclLevel: Game.gcl?.level ?? 1,
        ownedRoomCount: plannerInput.resourceView.roomCount,
        candidateCount: Memory.kernel?.expansionCandidates?.length ?? 0,
        hasAdversaryPressure: adversary.hasAdversaryPressure,
        // 生产默认值显式来自 CONFIG（治理：决策与观测必须可追溯到配置消费端）。
      },
      CONFIG.expansion.pressure,
    );

    // ── BIZ-6：Planner Input 超龄闸 ──
    // 快照年龄超上限 → 跳过全量管线（在陈旧 resourceView/budget 上做 discovery、
    // ranking、plan 生命周期推进会产出与当拍世界脱节的决策），只落标注 stale 的
    // dashboard 保持外部可观测性，并把超龄事件落 stats（跨部署可查）。
    // failedGates 照旧落：它们本来就引用的是这份旧缓存，如实落盘旧值 + 明示年龄，
    // 比漏掉这一趟的读数诚实。
    if (plannerInputAge > PLANNER_INPUT_MAX_AGE_TICKS) {
      recordStrategicInputStale(ctx.tick, plannerInputAge);
      if (!Memory.kernel) Memory.kernel = {};
      const staleSummary =
        `Expansion Dashboard @${ctx.tick} | Pressure=${pressure.level}(${pressure.score.toFixed(2)})` +
        ` | stale planner input (age=${plannerInputAge}) | pipeline skipped`;
      Memory.kernel.expansionDashboard = {
        tick: ctx.tick,
        readinessTick: plannerInputTick,
        plannerInputAge,
        summary: staleSummary,
        failedGates: plannerInput.readiness.gates
          .filter(g => !g.passed)
          .map(g => `${g.name}(v=${g.value}|${g.condition})`),
        adversaryEvidence: adversary.evidence ?? undefined,
      };
      const gStale = globalCache();
      const tieredBudgetStale = computeTieredBudget(plannerInput.budget, CONFIG.expansion.budget);
      gStale.expansionDashboard = {
        tick: ctx.tick,
        pressure: { level: pressure.level, score: pressure.score, dimensions: pressure.dimensions },
        adversaryEvidence: adversary.evidence ?? undefined,
        readiness: {
          readiness: plannerInput.readiness.readiness,
          evidence: plannerInput.readiness.evidence,
          failedGates: plannerInput.readiness.gates.filter(g => !g.passed).map(g => g.name),
        },
        budget: {
          available: tieredBudgetStale.availableExpansion,
          total: tieredBudgetStale.totalEnergy,
          coreInvaded: tieredBudgetStale.coreInvaded,
        },
        candidates: { total: 0, qualified: 0, rejected: 0, unknown: 0 },
        plans: { active: 0, waitingExecution: 0 },
        summary: staleSummary,
      };
      return;
    }

    // ── 步 5：从 Memory 反序列化已有 Plan（提前到 pressure 之后做早退判断） ──
    let plans = deserializePlans(Memory.kernel?.expansionPlans);

    // 早退：压力 LOW + 无活跃 Plan 需要重评 + 无候选变化 → 跳过全量管线。
    // 仍持久化 dashboard 瘦快照保持外部可观测性，但跳过 step 2-4,6-9 的全量计算。
    const hasActivePlan = plans.some(
      p =>
        p.status === "EVALUATED" ||
        p.status === "READY" ||
        p.status === "APPROVED" ||
        p.status === "WAITING_EXECUTION",
    );
    const existingCandidateCount = Memory.kernel?.expansionCandidates?.length ?? 0;
    if (pressure.level === "LOW" && !hasActivePlan && existingCandidateCount === 0) {
      if (!Memory.kernel) Memory.kernel = {};
      const tieredBudgetFast = computeTieredBudget(plannerInput.budget, CONFIG.expansion.budget);
      Memory.kernel.expansionDashboard = {
        tick: ctx.tick,
        readinessTick: queryEmpirePlannerInputTick(),
        plannerInputAge,
        summary: `Expansion Dashboard @${ctx.tick} | Pressure=LOW(early-exit) | no candidates, no active plans`,
        // 早退分支也要落 failedGates：它上面那份 heap 读数有，Memory 这份没有 ——
        // 于是"低压早退"之后读到的数组是**上一轮全量**留下的，摘要与闸门明细分属两次运行。
        // （本轮就差点因此把一个跨时刻的对照当成仪表说谎。）
        failedGates: plannerInput.readiness.gates
          .filter(g => !g.passed)
          .map(g => `${g.name}(v=${g.value}|${g.condition})`),
        adversaryEvidence: adversary.evidence ?? undefined,
      };
      const g0 = globalCache();
      g0.expansionDashboard = {
        tick: ctx.tick,
        pressure: { level: pressure.level, score: pressure.score, dimensions: pressure.dimensions },
        readiness: {
          readiness: plannerInput.readiness.readiness,
          evidence: plannerInput.readiness.evidence,
          failedGates: plannerInput.readiness.gates.filter(g => !g.passed).map(g => g.name),
        },
        budget: {
          available: tieredBudgetFast.availableExpansion,
          total: tieredBudgetFast.totalEnergy,
          coreInvaded: tieredBudgetFast.coreInvaded,
        },
        candidates: { total: 0, qualified: 0, rejected: 0, unknown: 0 },
        plans: { active: 0, waitingExecution: 0 },
        summary: `Expansion Dashboard @${ctx.tick} | Pressure=LOW(early-exit) | no candidates, no active plans`,
      };
      return;
    }

    // ── 步 2：Candidate Discovery ──
    // ownedRoomNames 已在步 1 之前采集（BIZ-5 的敌对压力派生需要它），此处复用。
    const intelBySponsor: Record<string, Record<string, RoomIntel>> = {};
    for (const entry of queryRoomIntel()) {
      (intelBySponsor[entry.observedBy] ??= {})[entry.subject] = entry.payload;
    }

    // 从 Memory 恢复已有候选
    const existingCandidates = deserializeCandidates(Memory.kernel?.expansionCandidates);
    // 重占排除：刚主动放弃的房在排除期内不进候选池（含存量已评分记录，理由见
    // candidate.dropReleasedRooms）。
    const releasedRooms = Memory.kernel?.releasedRooms;
    const releasedRoomNames = releasedRooms ? Object.keys(releasedRooms) : [];
    const discoveryResult = discoverCandidates({
      ownedRoomNames,
      releasedRoomNames,
      intelBySponsor,
      tick: ctx.tick,
      // myUsername：`Game` 没有官方 username 字段（旧写法 `Game.username` 恒 undefined），
      // 导致 candidate 的 `isHostileReserved` 把所有 `reservedBy` 都当敌方 —
      // 线上 W8N3 的己方预定房 W8N2/W7N4 因此被 veto 成 `reservedBy=admin`。
      // 与 war-planner 同口径：从首个自有 controller 的 owner 取。
      myUsername: resolveMyUsername(),
      existingCandidates,
    });
    // 节奏自适应的第三路输出（minSources）此前无人消费：它唯一的旧调用方
    // domain/expansion/evaluator.ts 在生产里零引用（只有自己的测试在读）⇒「连续被抢之后
    // 只挑 ≥2 source 的目标」从未生效过一次。接在候选池上（与 releasedRooms 同一层），
    // 值为默认 1 时原样返回 ⇒ 接线不改变今天的行为，只是让那条安全收紧真的存在。
    const candidatePool = dropInsufficientSources(
      // 自有房复检：占领成功不会让那条候选失效（候选只在 Intel 刷新时重建），
      // 于是它会顶着旧的 QUALIFIED 状态白占一格并把 candidateCount 读高。
      // 线上实证 t=83386099：`W38S56 st=QUALIFIED` 而 W38S56 就是我自己的幼房。
      dropOwnedRooms(dropReleasedRooms(discoveryResult.candidates, releasedRooms), ownedRoomNames),
      Memory.kernel?.expansionRhythm?.minSources ?? 1,
    );

    // ── 步 3：Candidate Scoring (7-Factor) ──
    const evaluable = candidatePool.filter(
      c => c.status === "DISCOVERED" && c.sourceCount !== undefined && !c.vetoReason,
    );
    const scored = scoreCandidates(evaluable, {}, ctx.tick, CONFIG.expansion.scoring);

    // 合并已评分和未评分候选
    const allCandidates = [
      ...scored,
      ...candidatePool.filter(
        c => c.status !== "DISCOVERED" || c.vetoReason || c.sourceCount === undefined,
      ),
    ];

    // ── 步 4：Candidate Ranking ──
    const ranked: RankedCandidate[] = rankCandidates(
      allCandidates,
      ctx.tick,
      CONFIG.expansion.ranking,
    );

    // ── 步 6：重评已有 Plan（经济/Intel 变化时） ──
    plans = plans.map(p => {
      if (needsReevaluation(p, ctx.tick)) {
        return { ...p, updatedAt: ctx.tick };
      }
      return p;
    });

    // ── 步 6.5：Sponsor 不在手里了的 Plan —— 改挂或撤销 ──
    // 不做这一步，一张挂着已放弃主房的 Plan 会一路骗到执行层：submitClaimer 静默 return，
    // claimer 永不入场，直到 6,000 tick 超时才被撤 —— 期间它还占着 MAX_ACTIVE_PLANS 名额。
    const prevPlans = plans;
    plans = rehomePlanSponsors(plans, ownedRoomNames, allCandidates, ctx.tick);
    const rehomed = plans.filter((p, i) => p !== prevPlans[i]).length;
    if (rehomed > 0) {
      log.info(
        "expansion-planner",
        `expansion-planner: ${rehomed} 张 Plan 的 sponsor 已不在手里 —— 改挂在场房或撤销（sponsor-lost）`,
      );
    }

    // ── 步 7：Hysteresis 推进（EVALUATED → READY） ──
    const tieredBudget = computeTieredBudget(plannerInput.budget, CONFIG.expansion.budget);
    const topCandidate = ranked[0]?.candidate;
    const cost = topCandidate
      ? estimateExpansionCost(topCandidate, CONFIG.expansion.costModel)
      : undefined;
    const payback =
      topCandidate && cost
        ? evaluatePayback(topCandidate, cost, CONFIG.expansion.payback)
        : undefined;
    const risk =
      topCandidate && cost
        ? evaluateRisk(
            topCandidate,
            cost,
            plannerInput.budget.reserve,
            ctx.tick - topCandidate.lastSeen,
            10000,
            CONFIG.expansion.risk,
          )
        : undefined;
    const extendedReadiness = evaluateExpansionReadinessExtended(
      topCandidate,
      cost,
      risk,
      tieredBudget,
      CONFIG.strategy.readiness,
    );
    const isReady = extendedReadiness.allPassed && plannerInput.readiness.readiness !== "NOT_READY";

    plans = plans.map(p => applyHysteresis(p, isReady, ctx.tick, CONFIG.expansion.lifecycle));

    // ── 步 7.5：EVALUATED 僵尸 TTL 作废 ──
    // 被 G6 等执行闸长期挡住的计划永停 EVALUATED（线上滞留 40 万 tick），超期作废，
    // 释放 MAX_ACTIVE_PLANS 名额；rebuildCooldown 挡「作废→立即重建」抖动。
    const stale = cancelStaleEvaluatedPlans(plans, ctx.tick, CONFIG.expansion.lifecycle);
    if (stale.cancelled > 0) {
      log.info(
        "expansion-planner",
        `expansion-planner: ${stale.cancelled} 张滞留 EVALUATED 超过 ` +
          `${DEFAULT_LIFECYCLE_OPTIONS.evaluatedStaleTicks}t，作废（stale-evaluated）`,
      );
    }
    plans = stale.plans;

    // 停摆可见性：EVALUATED 卡了多久是这道门唯一的外界证据 —— 旧实现把计数器放在 heap 里，
    // 既不被任何读数看到，也在每次部署时清零，于是「扩张从不执行」这件事持续了 75 万 tick 无人察觉。
    const stalled = plans.filter(p => p.status === "EVALUATED" && p.readySince !== undefined);
    if (stalled.length > 0) {
      const top = stalled[0]!;
      log.info(
        "expansion-planner",
        `expansion-planner: ready 已累计 ${ctx.tick - (top.readySince ?? ctx.tick)}t / ${
          DEFAULT_LIFECYCLE_OPTIONS.upgradeTicks
        }t（isReady=${isReady}，等待中的 Plan ${stalled.length} 张，top=${top.roomName}）`,
      );
    }

    // ── 步 8：READY → APPROVED → WAITING_EXECUTION ──
    plans = plans.map(p => {
      if (p.status === "READY") {
        const decision = explainDecision({
          plan: p,
          pressure,
          budget: tieredBudget,
          readiness: plannerInput.readiness,
          tick: ctx.tick,
        });

        if (decision.outcome === "APPROVE") {
          let approved = updatePlanStatus(p, "APPROVED", ctx.tick);
          approved = updatePlanStatus(approved, "WAITING_EXECUTION", ctx.tick);
          log.info(
            "expansion-planner",
            `expansion-planner: Plan ${p.planId} APPROVED → WAITING_EXECUTION`,
          );
          return approved;
        }
      }
      return p;
    });

    // ── 步 9：为新合格候选拉创建新 Plan ──
    if (
      topCandidate &&
      topCandidate.status === "QUALIFIED" &&
      payback?.worthwhile &&
      cost &&
      payback &&
      risk
    ) {
      const newPlan = createPlan({
        candidate: topCandidate,
        reason: "resource",
        cost,
        payback,
        risk,
        tick: ctx.tick,
      });

      const dedupResult = deduplicatePlans(plans, newPlan);
      plans = dedupResult.plans;
    }

    // ── 步 10：清理终态 Plan ──
    plans = prunePlans(plans, ctx.tick, CONFIG.expansion.lifecycle);

    // ── 步 11：持久化到 Memory ──
    if (!Memory.kernel) Memory.kernel = {};
    Memory.kernel.expansionPlans = plans.map(serializePlan);
    const persistedCandidates = allCandidates
      .slice(0, CANDIDATE_PERSIST_CAP)
      .map(serializeCandidate);
    Memory.kernel.expansionCandidates = persistedCandidates;

    // ── 步 12：Dashboard ──
    const dashboard = buildExpansionDashboard({
      tick: ctx.tick,
      pressure,
      adversaryEvidence: adversary.evidence,
      readiness: plannerInput.readiness,
      budget: tieredBudget,
      candidates: allCandidates,
      plans,
    });

    const g = globalCache();
    g.expansionDashboard = dashboard;

    Memory.kernel.expansionDashboard = {
      tick: ctx.tick,
      readinessTick: queryEmpirePlannerInputTick(),
      plannerInputAge,
      summary: dashboard.summary,
      // 截断要留痕：`expansionCandidates` 只落盘前 CANDIDATE_PERSIST_CAP 条，读数人拿它的
      // length 当池规模就会把前缀当全集（同族先例＝`stats.cpuBySystem` 的 top-10 榜）。
      // 早退分支不写这两列 —— 那一趟跳过了全量管线，条数不是"算出来少了"而是"没算"。
      poolTotal: allCandidates.length,
      poolCut: allCandidates.length - persistedCandidates.length,
      // 闸门明细本来就已经算出来了，只是从来没落盘：线上只看到 `Readiness=NOT_READY`
      // 这一个词，而 G0（在打仗）/G1（有活威胁）/G6（CPU 余量）三种 NOT_READY 的动作
      // 完全不同 —— 分不清就会去优化错的那一个。
      failedGates: dashboard.readiness.failedGates,
      adversaryEvidence: adversary.evidence ?? undefined,
    };

    log.info("expansion-planner", `expansion-planner: ${dashboard.summary}`);
  },
};

// ─── 序列化 / 反序列化辅助 ──────────────────────────────

/** 序列化 Plan 到 Memory 瘦结构。 */
function serializePlan(plan: ExpansionPlan): ExpansionPlanMemory {
  return {
    pid: plan.planId,
    rn: plan.roomName,
    sr: plan.sponsorRoom,
    rs: plan.reason,
    pr: plan.priority,
    sc: Math.round(plan.candidateScore * 100) / 100,
    tc: plan.cost.totalCost,
    pb: plan.payback.paybackTicks === Infinity ? -1 : plan.payback.paybackTicks,
    roi: Math.round(plan.payback.roi * 100) / 100,
    rk: Math.round(plan.risk.score * 100) / 100,
    rl: plan.risk.level,
    st: plan.status,
    ca: plan.createdAt,
    ua: plan.updatedAt,
    aa: plan.approvedAt,
    cr: plan.cancelReason,
    rd: plan.readySince,
    nd: plan.notReadySince,
    ex: plan.explanation.slice(0, 200),
  };
}

/** 从 Memory 瘦结构反序列化 Plan。 */
function deserializePlans(stored: ExpansionPlanMemory[] | undefined): ExpansionPlan[] {
  if (!stored || !Array.isArray(stored)) return [];
  return stored.map(m => deserializePlan(m)).filter((p): p is ExpansionPlan => p !== null);
}

/** 反序列化单个 Plan。 */
function deserializePlan(m: ExpansionPlanMemory): ExpansionPlan | null {
  if (!m || typeof m !== "object") return null;
  // 重建简化的候选/成本/回收/风险对象（足够用于执行决策）
  const cost: ExpansionCostEstimate = {
    roomName: m.rn,
    totalCost: m.tc,
    claimerCost: 650,
    pioneerCost: 0,
    spawnCost: 5000,
    travelCost: 0,
    infrastructureCost: 0,
    bootstrapEnergy: 0,
    evidence: "",
  };
  const payback: PaybackResult = {
    roomName: m.rn,
    totalCost: m.tc,
    expectedIncomePerTick: 0,
    paybackTicks: m.pb === -1 ? Infinity : m.pb,
    roi: m.roi,
    worthwhile: m.roi >= 1,
    evidence: "",
  };
  const risk: RiskResult = {
    roomName: m.rn,
    score: m.rk,
    level: m.rl as RiskLevel,
    dimensions: { economic: 0, operational: 0, distance: 0, recovery: 0, defense: 0 },
    evidence: "",
  };
  const candidate: ExpansionCandidateV2 = {
    roomName: m.rn,
    sponsorRoom: m.sr,
    kind: "normal",
    roomStatus: "normal",
    sourceCount: 2,
    mineral: undefined,
    terrain: { exitCount: 4, sealedExitCount: 0, wallCount: 0 },
    controller: { hasOwner: false, isMine: false, isHostileReserved: false },
    pathCost: undefined,
    lastSeen: m.ca,
    distance: 1,
    neighborRooms: [],
    score: m.sc,
    status: "QUALIFIED",
    discoveredAt: m.ca,
  };
  return {
    planId: m.pid,
    roomName: m.rn,
    sponsorRoom: m.sr,
    reason: m.rs as ExpansionReason,
    priority: m.pr as PlanPriority,
    candidateScore: m.sc,
    cost,
    payback,
    risk,
    candidate,
    status: m.st as PlanStatus,
    createdAt: m.ca,
    updatedAt: m.ua ?? m.ca,
    approvedAt: m.aa,
    cancelReason: m.cr,
    readySince: m.rd,
    notReadySince: m.nd,
    cancelConditions: [
      "claim stolen / timeout",
      "spawn not built within pioneerTimeout",
      "bootstrap net flow negative beyond threshold",
      "empire CPU below Guarded",
    ],
    dependencies: [],
    explanation: m.ex ?? "",
  };
}

/**
 * 候选池的落盘上限。`Memory.kernel.expansionCandidates` 是**按数组尾截断的投影**，不是全集
 * （线上实测：同一趟 pass 里仪表盘串 `Candidates=13` 而落盘表 10 条，全部差值落在被
 * REJECTED+BLACKLISTED 折叠过的那一档）⇒ 从落盘表数出的池规模只是下界，分母要看快照里
 * 同拍的 `poolTotal` / `poolCut` 两列。
 */
export const CANDIDATE_PERSIST_CAP = 10;

/** 序列化候选到 Memory 瘦结构。 */
function serializeCandidate(c: ExpansionCandidateV2): ExpansionCandidateMemory {
  return {
    rn: c.roomName,
    sr: c.sponsorRoom,
    k: c.kind,
    rs: c.roomStatus,
    sc: c.sourceCount,
    mn: c.mineral,
    s: Math.round(c.score * 100) / 100,
    d: c.distance,
    pc: c.pathCost,
    ls: c.lastSeen,
    st: c.status,
    da: c.discoveredAt,
    ea: c.evaluatedAt,
    vr: c.vetoReason,
  };
}

/** 从 Memory 反序列化候选。 */
function deserializeCandidates(
  stored: ExpansionCandidateMemory[] | undefined,
): ExpansionCandidateV2[] {
  if (!stored || !Array.isArray(stored)) return [];
  return stored.map(m => ({
    roomName: m.rn,
    sponsorRoom: m.sr,
    kind: m.k as ExpansionCandidateV2["kind"],
    roomStatus: m.rs,
    sourceCount: m.sc,
    mineral: m.mn,
    terrain: { exitCount: 4, sealedExitCount: 0, wallCount: 0 },
    controller: { hasOwner: false, isMine: false, isHostileReserved: false },
    pathCost: m.pc,
    lastSeen: m.ls,
    distance: m.d,
    neighborRooms: [],
    score: m.s,
    status: m.st as ExpansionCandidateV2["status"],
    discoveredAt: m.da,
    evaluatedAt: m.ea,
    vetoReason: m.vr,
  }));
}

// ─── 类型导入（避免循环依赖）──
import type { ExpansionCostEstimate } from "../../domain/expansion/cost-model";
import type { PaybackResult } from "../../domain/expansion/payback";
import type { RiskResult, RiskLevel } from "../../domain/expansion/risk";
import type { ExpansionReason } from "../../domain/expansion/candidate";
import type { PlanStatus, PlanPriority } from "../../domain/expansion/plan";
import { log } from "../../kernel/log";
