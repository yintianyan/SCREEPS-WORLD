/** War Planning System */
import { recordTyped } from "../../kernel/event-log";
import type { Priority, System, TickContext } from "../../kernel/contracts";
import { globalCache } from "../../kernel/global-cache";
import { CONFIG } from "../../config";
import {
  planMilitaryOperation,
  newWarFunnel,
  type WarFunnelCounters,
  type WarPlanningInput,
  type WarPlan,
} from "../../domain/military/war-planning";
import { isOffensive } from "../../domain/military/operation";
import type { TargetCandidate } from "../../domain/military/target-selection";
import { queryRoomIntel, intelActionUsable } from "../intelligence";
import type { ThreatAssessment } from "../../domain/defense/threat-assessment";
import type { TerrainContext } from "../../domain/defense/terrain-context";
import type { MultiDimensionalConfidence } from "../../domain/defense/confidence";
import type { CombatPower } from "../../domain/combat/capability";
import { EventKind } from "../../kernel/event-log";
import { log } from "../../kernel/log";
import { roomLinearDistance } from "../../domain/remote/targeting";
import {
  computeFreshness,
  isTrackablePlayerOwner,
  playerIntelEntryToRecord,
  type PlayerIntelRecord,
} from "../../domain/defense/player-intel";
import { getPlayerIntel } from "../intelligence";
import { demobilize, REASON_TARGET_SWITCH } from "./war-planner";

// ═══════════════════════════════════════════════════════════
// 1. 系统定义
// ═══════════════════════════════════════════════════════════

export const warPlanningSystem: System = {
  name: "war-planning",
  priority: 2 as Priority,
  interval: CONFIG.war.interval,
  // 修复：war 姿态下必须运行——Recovery tier 不再跳过本系统。本系统同时是
  // warPlan 的唯一写者（BIZ-9 单写者契约）：这里被跳过，war 姿态就会停滞
  // （无计划、编队建立不起来，唯一可见性是 stats.warStall）。
  recoveryEligible: () => Memory.kernel?.strategy?.posture === "war",

  run(ctx: TickContext): void {
    const tick = ctx.tick;
    const g = globalCache();

    // 本 pass 的漏斗计量。scratch 每次换新对象 ⇒ Memory 里那份快照不会被后续 pass 改写；
    // 由 intelligence 的老化批（每 100 拍）与 intelCoverage 同拍快照进 Memory。
    const funnel = newWarFunnel(tick);
    g.warFunnelScratch = funnel;

    // 1. 采集运行时状态，适配为 WarPlanningInput
    const input = buildWarPlanningInput(ctx, tick, funnel);
    if (!input) {
      funnel.noInput = 1;
      return;
    }
    if (input.threatAssessments.length === 0) funnel.noThreats = 1;

    // 2. 调用纯函数 planMilitaryOperation
    const plan = planMilitaryOperation(input);

    // 3. 写入 globalCache.warPlanCache
    g.warPlanCache = { tick, plan };

    // 3.5 + 4. 有可执行的计划 → 解析 sponsor → 写物流需求 + 兼容 warPlan
    if (plan) {
      funnel.plans = 1;
      // sponsor 只解析一次：demand 与 warPlan 两个落点各自推导会漂移。
      const sponsor = resolveSponsor(plan.operation.target.roomName, ctx);
      if (!sponsor) {
        // 一个能孵兵的自有房都找不到（视野全丢）— 本轮不落笔，更不覆写既有计划：
        // 目标房名当 sponsor 写进 warPlan 会让 war-planner 整链静默停摆（见 resolveSponsor）。
        funnel.noSponsor = 1;
        g.warLogisticsDemand = undefined;
        log.warn(
          "war-planning",
          `no sponsor room for target=${plan.operation.target.roomName} — plan not published`,
        );
        return;
      }
      g.warLogisticsDemand = {
        tick,
        sponsor,
        targetRoom: plan.operation.target.roomName,
        energy: plan.logisticsRequirement.energy,
        boost: plan.logisticsRequirement.boost,
        transport: plan.logisticsRequirement.transport,
        replacement: plan.logisticsRequirement.replacement,
      };
      writeCompatibleWarPlan(plan, tick, sponsor);
      recordTyped(EventKind.WarPlanCreated, plan.operation.target.roomName, {
        statusCode: PLAN_EVENT_CODES[plan.operation.status] ?? 0,
        priorityScore: plan.operation.priority.score,
      });
      log.error(
        "war-planning-system",
        `war-planning: plan=${plan.operation.operationId}` +
          ` type=${plan.operation.type} target=${plan.operation.target.roomName}` +
          ` sponsor=${sponsor}` +
          ` posture=${plan.posture.posture} risk=${plan.risk.level}` +
          ` econGuard=${plan.economicGuard.passed ? "PASS" : "FAIL"}` +
          ` netValue=${plan.expectedValue.netValue}`,
      );
    } else {
      // 无计划（无威胁 / 未授权 / 经济护栏失败）：撤掉物流需求，但不清 warPlan —
      // 收摊（recycle + 撤请求 + 核验）是 war-planner 的职责，它每轮自己复核授权证据，
      // 断供超窗才撤军。这里抢着清 warPlan 会让旧编队变成没人回收的孤儿。
      // 无威胁单列一位，剩下的合并成 noPlan（domain 的三处 bail 在系统层不可分辨，
      // 复制它的判据只会与真判据漂移）。
      if (funnel.noThreats === 0) funnel.noPlan = 1;
      g.warLogisticsDemand = undefined;
    }
  },
};

// ═══════════════════════════════════════════════════════════
// 2. 运行时数据采集 → WarPlanningInput
// ═══════════════════════════════════════════════════════════

/**
 * 从运行时状态采集并适配为 WarPlanningInput。

 * 采集来源：
 * - Memory.kernel.strategy.posture → empirePosture
 * - globalCache.empireHealth → empireHealth
 * - globalCache.threatAssessments → threatAssessments
 * - globalCache.multiResourceHealth → empireEnergyReserve（近似）
 * - Memory.kernel.warBlacklist → blacklist
 * - ctx.snapshots() → spawnCapacity, ourPower
 * - queryRoomIntel()（intelligence 的 heap 索引）→ targetCandidates
 * - CONFIG.war.* → freshnessThreshold, maxTowers, maxDistance
 */
function buildWarPlanningInput(
  ctx: TickContext,
  tick: number,
  funnel: WarFunnelCounters,
): WarPlanningInput | undefined {
  const g = globalCache();

  // 帝国姿态
  const strategy = Memory.kernel?.strategy;
  const empirePosture = strategy?.posture ?? "develop";

  // 帝国健康度
  const empireHealth = g.empireHealth;
  if (!empireHealth) return undefined;

  // 威胁评估
  const threatMap = g.threatAssessments;
  const threatAssessments: {
    roomName: string;
    assessment: ThreatAssessment;
    terrain?: TerrainContext;
  }[] = [];
  if (threatMap) {
    for (const [roomName, assessment] of threatMap) {
      threatAssessments.push({ roomName, assessment });
    }
  }

  // CPU tier
  const cpuTier = ctx.budget.tier;

  // 帝国能量储备（从 storage 合计近似）
  let empireEnergyReserve = 0;
  let spawnCapacity = 0;
  let activeRemoteCount = 0;

  for (const snap of ctx.snapshots()) {
    const room = Game.rooms[snap.roomName];
    empireEnergyReserve += room?.storage?.store.energy ?? 0;
    empireEnergyReserve += room?.terminal?.store.energy ?? 0;
    spawnCapacity += snap.spawns.filter(s => !s.spawning).length;

    const remoteOps = Memory.rooms[snap.roomName]?.remoteOps;
    if (remoteOps) {
      for (const op of Object.values(remoteOps)) {
        if (op && op.state === "active") activeRemoteCount++;
      }
    }
  }

  // 我方战斗力（从 squadIndex 聚合 attacker/healer/defender）
  const ourPower = computeOurPower(g);

  // 物流可靠性（从 logisticsHealth 近似）
  const logisticsHealth = g.logisticsHealth;
  const logisticsReliability = logisticsHealth
    ? Math.max(0, 1 - logisticsHealth.backlogCount / 20)
    : 0.5;

  // 恢复能力
  const recoveryStats = g.recoveryStats;
  const recoveryCapability = recoveryStats
    ? Math.min(
        1,
        recoveryStats.succeededCount /
          Math.max(1, recoveryStats.succeededCount + recoveryStats.failedCount),
      )
    : 0.5;

  // 替换能力（spawn 空闲率近似）
  const replacementCapacity = spawnCapacity > 0 ? Math.min(1, spawnCapacity / 3) : 0;

  // 黑名单
  const blacklist: Readonly<Record<string, number>> = Memory.kernel?.warBlacklist ?? {};

  // 目标候选（从 intel 采集）
  const targetCandidates = buildTargetCandidates(tick, funnel);

  // 玩家情报（从 threatAssessments 中最高威胁房的 intelEvidence 推导）
  const firstAssessment = threatAssessments[0];
  const maxThreat = firstAssessment
    ? threatAssessments.reduce((max, t) => {
        const rank: Record<string, number> = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
        const r = rank[t.assessment.level] ?? 0;
        const mr = rank[max.assessment.level] ?? 0;
        return r > mr ? t : max;
      }, firstAssessment)
    : undefined;

  // BIZ-7：威胁源玩家情报接线（原 `= undefined` 占位）。
  // 从最高威胁房的可见敌对 creep 解析玩家 owner，经 intelligence 的玩家域记录
  // 适配为 PlayerIntelRecord。注意真正的授权链生效点是 threat assessment 的
  // 生产侧（room-state.buildThreatAssessment → multiConfidence.intelConfidence →
  // 下面的 confidence 字段）；本字段是 WarPlanningInput.playerIntel 的消费位
  // （evaluateWarPosture 类型已声明），数据先就位，消费开放时采集链无需再动。
  // 找不到可建档玩家（NPC 威胁 / 无情报 / 档案过期或无置信度）时保持 undefined
  // —— 缺失=保守，威胁评估按无情报处理。
  const playerIntel = resolveThreatSourceRecord(maxThreat?.roomName, ctx, tick);
  const confidence: MultiDimensionalConfidence | undefined = maxThreat?.assessment.multiConfidence;

  // 是否有活跃 Operation
  const hasActiveOperation = !!Memory.kernel?.warPlan;

  return {
    tick,
    empirePosture,
    empireHealth,
    empireEnergyReserve,
    cpuTier,
    threatAssessments,
    playerIntel,
    confidence,
    targetCandidates,
    ourPower,
    spawnCapacity,
    activeRemoteCount,
    logisticsReliability,
    recoveryCapability,
    replacementCapacity,
    blacklist,
    freshnessThreshold: CONFIG.war.targetFreshness,
    maxTowers: CONFIG.war.maxTowers,
    maxDistance: 10,
    hasActiveOperation,
    energyPerCreep: 300,
    boostCostPerCreep: 200,
    seq: (g.warPlanCache?.tick ?? 0) === tick ? 1 : 0,
  };
}

// ═══════════════════════════════════════════════════════════
// 3. 目标候选采集
// ═══════════════════════════════════════════════════════════

/**
 * 解析最高威胁房的威胁源玩家情报（BIZ-7）。
 *
 * 数据源：ctx.snapshots() 里与受威胁房名匹配的快照的 threatCreeps —— 本拍可见
 * 的敌对 creep 是"威胁来源玩家"的权威信号（ThreatAssessment.sources 只记类别
 * 不记名字，无法从 assessment 反查 owner）。第一个可建档玩家（isTrackablePlayerOwner
 * 排除 Invader / Source Keeper / unknown）经 intelligence 玩家域记录适配为
 * PlayerIntelRecord。
 *
 * 保守过滤（缺失=保守）：无档案、记录级已过期（computeFreshness=EXPIRED，>10000t
 * 无任何观测）、或聚合置信度 UNKNOWN（无有效敌对证据，只是"被看见过"）的玩家，
 * 一律返回 undefined —— 战争决策输入按"无情报"处理，绝不把陈旧/无置信档案当成
 * 活跃威胁源（这正是 BIZ-7 要防的"误用陈旧情报"）。与 room-state 生产侧的
 * decay→UNKNOWN→intelConfidence=0 口径一致。
 */
function resolveThreatSourceRecord(
  threatRoom: string | undefined,
  ctx: TickContext,
  tick: number,
): PlayerIntelRecord | undefined {
  if (!threatRoom) return undefined;
  for (const snap of ctx.snapshots()) {
    if (snap.roomName !== threatRoom) continue;
    for (const creep of snap.threatCreeps) {
      const owner = creep.owner?.username ?? "";
      if (!isTrackablePlayerOwner(owner)) continue;
      const entry = getPlayerIntel(owner);
      if (!entry) return undefined;
      const record = playerIntelEntryToRecord(entry, tick);
      const isRecordFresh = computeFreshness(tick - record.lastUpdated) !== "EXPIRED";
      const hasUsableConfidence = record.aggregatedConfidence !== "UNKNOWN";
      if (!isRecordFresh || !hasUsableConfidence) return undefined;
      return record;
    }
    return undefined;
  }
  return undefined;
}

/**
 * 采集战争目标候选。
 *
 * ⚠️数据源是 `queryRoomIntel()`（`systems/intelligence.ts` 的模块级 heap Map，**不是** `Memory.rooms[].intel`
 * ——那个键并不存在）。旧注释曾把消费方引向空键，照着它排查会得出"战争系统读空键⇒永久无目标"这条**假根因**。
 *
 * ⚠️**本函数的产物今天不在决策路径上**（计数时读码实证，写单测才撞出来的）：
 * `deriveOperationType()` 的 10 个 ThreatIntent 分支只返回 `DEFEND | ESCORT | RETREAT`，
 * `isOffensive()` 因此恒 false ⇒ `deriveTarget()` 必走防御支（目标＝受威胁房本身），
 * `selectTarget()` 与它携带的 `occupied/blacklist/targetFreshness·maxTowers·maxDistance`
 * 四道进攻闸**从生产链上进不到**（唯一调用者是 `tests/unit/military/war-planning-a5-3.test.ts` 手递的进攻夹具）。
 * ⇒ 推论："零计划零编队"只可能由 `noThreats` 解释，**不能**由候选被筛光解释；
 * 反过来"候选表是空的"也不是缺陷证据。这些计数是为进攻链接线那天预备的仪器。
 *
 * 在此处计前三道出口（非 fact / 无主或我方 / `kind!=='normal'`）+ 池子规模 + 存活数；
 * 后四道在 domain 的 `selectTarget` 里，其拒因随 `rejectedAlternatives` 落进计划，本处不重复计
 * （复制一份判据只会与真判据漂移）。
 */
function buildTargetCandidates(tick: number, funnel: WarFunnelCounters): TargetCandidate[] {
  const candidates: TargetCandidate[] = [];
  const occupied = new Set<string>();

  // 我方房
  for (const rn of Object.keys(Game.rooms)) {
    if (Game.rooms[rn]?.controller?.my) occupied.add(rn);
  }
  // 远矿运营目标
  for (const rn of Object.keys(Memory.rooms)) {
    const ops = Memory.rooms[rn]?.remoteOps;
    if (ops) {
      for (const target of Object.keys(ops)) {
        const remoteOp = ops[target];
        if (remoteOp && remoteOp.state !== "abandoned") occupied.add(target);
      }
    }
  }
  // 扩张目标
  const expansionTarget = Memory.kernel?.expansion?.target;
  if (expansionTarget) occupied.add(expansionTarget);

  // 我方用户名
  let myUsername = "";
  for (const rn of Object.keys(Game.rooms)) {
    const room = Game.rooms[rn];
    if (room?.controller?.my && room.controller.owner) {
      myUsername = room.controller.owner.username;
      break;
    }
  }

  // 从 intel 采集候选
  const blacklist = Memory.kernel?.warBlacklist ?? {};
  const entries = queryRoomIntel();
  funnel.intelEntries = entries.length;
  for (const entry of entries) {
    // 授权硬门槛：非 fact 级情报不进入战争目标候选。
    if (!intelActionUsable(entry.subject, tick)) {
      funnel.notFact++;
      continue;
    }
    const e = entry.payload;
    // 只选有主非我方房
    if (!e.owner) {
      funnel.unowned++;
      continue;
    }
    if (e.owner === myUsername) {
      funnel.mine++;
      continue;
    }
    if (e.kind !== "normal") {
      funnel.notNormal++;
      continue;
    }

    candidates.push({
      roomName: entry.subject,
      occupied: occupied.has(entry.subject),
      owner: e.owner,
      towers: e.towers,
      rcl: undefined,
      distance: e.pathCost ?? 5,
      intelAge: tick - entry.observedAt,
      blacklisted: (blacklist[entry.subject] ?? 0) > tick,
      isRemote: false,
      isCore: false,
    });
  }

  funnel.candidates = candidates.length;
  return candidates;
}

// ═══════════════════════════════════════════════════════════
// 4. 我方战斗力聚合
// ═══════════════════════════════════════════════════════════

/**
 * 从 squadIndex 聚合我方军事 creep 的战斗力。

 * 统计 attacker + healer + defender 的 body parts，
 * 用 computeCombatPower 的简化版估计。
 */
// ─── Screeps body part 常量 ────────────────────────────────
// ATTACK=ATTACK, RANGED_ATTACK=RANGED_ATTACK, HEAL=HEAL, WORK=WORK, TOUGH=TOUGH, MOVE=MOVE
// 均为 Screeps 全局常量。伤害值用硬编码（跨引擎一致）。
const PART_ATTACK_POWER = 30; // ATTACK part damage/tick
const PART_RANGED_POWER = 10; // RANGED_ATTACK part damage/tick
const PART_HEAL_POWER = 12; // HEAL part heal/tick (ranged: 4, melee: 12)
const PART_DISMANTLE_POWER = 50; // WORK part dismantle/tick

function computeOurPower(g: ReturnType<typeof globalCache>): CombatPower {
  const squadIndex = g.squadIndex;
  if (!squadIndex || squadIndex.length === 0) {
    return {
      burstDamage: 0,
      effectiveHP: 0,
      healOutput: 0,
      dismantlePower: 0,
      powerScore: 0,
      creepCount: 0,
      mobility: 1,
      boosted: false,
    };
  }

  // 只统计军事角色
  const militaryCreeps = squadIndex.filter(
    e => e.role === "attacker" || e.role === "healer" || e.role === "defender",
  );

  if (militaryCreeps.length === 0) {
    return {
      burstDamage: 0,
      effectiveHP: 0,
      healOutput: 0,
      dismantlePower: 0,
      powerScore: 0,
      creepCount: 0,
      mobility: 1,
      boosted: false,
    };
  }

  let totalAttack = 0;
  let totalRanged = 0;
  let totalHeal = 0;
  let totalDismantle = 0;
  let totalTough = 0;
  let totalMove = 0;
  let boosted = false;

  for (const entry of militaryCreeps) {
    const creep = Game.creeps[entry.name];
    if (!creep || creep.spawning) continue;
    for (const part of creep.body) {
      switch (part.type) {
        case ATTACK:
          totalAttack += PART_ATTACK_POWER;
          break;
        case RANGED_ATTACK:
          totalRanged += PART_RANGED_POWER;
          break;
        case HEAL:
          totalHeal += PART_HEAL_POWER;
          break;
        case TOUGH:
          totalTough += 100;
          break;
        case WORK:
          totalDismantle += PART_DISMANTLE_POWER;
          break;
        case MOVE:
          totalMove++;
          break;
      }
      if (part.boost) boosted = true;
    }
  }

  const burstDamage = totalAttack + totalRanged;
  const effectiveHP = totalTough + militaryCreeps.length * 200; // 粗估
  const healOutput = totalHeal;
  const dismantlePower = totalDismantle;
  const powerScore = Math.round(
    burstDamage * 1.0 + effectiveHP * 0.1 + healOutput * 0.5 + dismantlePower * 0.3,
  );

  return {
    burstDamage,
    effectiveHP,
    healOutput,
    dismantlePower,
    powerScore,
    creepCount: militaryCreeps.length,
    mobility: totalMove > 0 ? Math.min(2, totalMove / militaryCreeps.length) : 1,
    boosted,
  };
}

// ═══════════════════════════════════════════════════════════
// 5. 兼容写入 Memory.kernel.warPlan
// ═══════════════════════════════════════════════════════════

/**
 * 解析编队的孵化房（sponsor）= 「谁来出这支兵」。
 *
 * 这不是 domain 能回答的问题：`plan.spawnRequirement[].home` 填的是**目标房**
 * （纯函数只有情报视野，没有"我方哪间房"的概念），把它当 sponsor 用会让
 * war-planner 去读 `Memory.rooms[目标房].spawnQueue` —— 敌房/远矿恒无此条，
 * :117 直接 return，编队维持/波次相位/核弹/止损整链静默停摆（防御型目标恰好
 * 是同值才一直没暴露）。同理，止损信号的 `room` 也会记到一间不属于我们的房上。
 *
 * 推导次序（越靠前越确定）：
 * 1. 目标就是自有房 → 就地防御，本房自孵；
 * 2. 目标是某自有房的在运营远矿 → 由运营它的 host 出兵（谁受益谁付）；
 * 3. 通勤最近的、有空闲孵化位的自有房。
 */
function resolveSponsor(targetRoom: string, ctx: TickContext): string | undefined {
  if (Game.rooms[targetRoom]?.controller?.my === true) return targetRoom;

  for (const [host, mem] of Object.entries(Memory.rooms)) {
    const op = mem?.remoteOps?.[targetRoom];
    if (op && op.state !== "abandoned" && Game.rooms[host]?.controller?.my === true) {
      return host;
    }
  }

  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const snap of ctx.snapshots()) {
    if (snap.spawns.length === 0) continue;
    const distance = roomLinearDistance(snap.roomName, targetRoom);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = snap.roomName;
    }
  }
  return best;
}

/**
 * 将新 WarPlan 兼容写入 Memory.kernel.warPlan，
 * 使 attacker/healer 角色无感知切换。

 * 兼容格式：
 *   targetRoom, sponsor, squadSize, since, towersSeen, phase, spawned

 * 新字段（运行时字段，无 schema 变更）：
 *   operationId, warPosture, operationType

 * sponsor 由调用方解析后传入（见 resolveSponsor）——本函数只负责投影，
 * 不再自己猜孵化房。
 */
function writeCompatibleWarPlan(plan: WarPlan, tick: number, sponsor: string): void {
  if (!Memory.kernel) Memory.kernel = {};

  const existing = Memory.kernel.warPlan;
  const targetRoom = plan.operation.target.roomName;
  const squadSize = plan.forceRequirement.total;
  const freshTowers = plan.targetSelection.selected?.towers ?? 0;

  // 换目标必须先收摊（demobilize 是唯一实现）：旧目标的在役编队要标 recycle、
  // 旧 sponsor 的在队 attacker/healer 请求要撤、止损信号要报给 recovery。
  // 只重置 since/spawned 而不收摊 = 旧编队永久孤儿（squadIndex 按
  // home+remoteTarget 键死，新计划再也不会查到它们）+ 旧房队列滞留。
  const switching = existing !== undefined && existing.targetRoom !== targetRoom;
  if (switching) demobilize(tick, REASON_TARGET_SWITCH);
  // switching 后 warPlan 已被 demobilize 删除，此处必须用切换前的结论，不能再读 existing。
  // keep 为真 ⟺ existing 存在，keptPlan 仅为让收窄过类型检查，运行时同值。
  const keep = !switching && existing !== undefined;
  const keptPlan = keep ? existing : undefined;

  Memory.kernel.warPlan = {
    targetRoom,
    sponsor,
    squadSize: Math.max(1, squadSize),
    since: keptPlan ? keptPlan.since : tick,
    // 恒 0，且这是正确值不是丢失：只产防御型目标（受威胁的自有房/远矿房），
    // deriveTarget 的合成候选 towers=undefined。towersSeen 的用途是「进去时要拆掉几座
    // 塔」（核弹门槛 + 战后核验基线），对自家/远矿房本就无从谈起 —— 核弹门在防御型
    // 计划上不发射是期望行为，真正的进攻型计划由 war-planner 的选目标路径给出塔数。
    towersSeen: freshTowers,
    phase: keptPlan?.phase ? keptPlan.phase : "build",
    spawned: keptPlan ? (keptPlan.spawned ?? 0) : 0,
    spawnedKeys: keptPlan?.spawnedKeys,
  };

  // 运行时扩展字段（无 schema 变更）
  const wp = Memory.kernel.warPlan as typeof Memory.kernel.warPlan & {
    operationId?: string;
    warPosture?: string;
    operationType?: string;
    warPlanHash?: string;
  };
  wp.operationId = plan.operation.operationId;
  wp.warPosture = plan.posture.posture;
  wp.operationType = plan.operation.type;
  wp.warPlanHash = plan.hash;

  // 编队需求：写入 a5ForceReq 供 war-planner 消费
  // war-planner 用它替代旧 decideSquadSize/decideHealerCount
  const a5 = {
    attacker: plan.forceRequirement.attacker + plan.forceRequirement.ranged,
    healer: plan.forceRequirement.healer,
    tank: plan.forceRequirement.tank,
    dismantler: plan.forceRequirement.dismantler,
    total: plan.forceRequirement.total,
  };
  // 防御性行动且目标为自有房：威胁在本房，塔 + 本地 defender 已覆盖，
  // attacker/healer 编队（remoteTarget=自家）无敌可打、集结后只能整队回收
  // （线上实证：编队从未出击即被回收，自有房反被拉进 warBlacklist）。
  // 编队需求清零——战争姿态保留，进攻编队只对外。
  const defensiveOwnTarget =
    !isOffensive(plan.operation.type) && Game.rooms[targetRoom]?.controller?.my === true;
  if (defensiveOwnTarget) {
    a5.attacker = 0;
    a5.healer = 0;
    a5.tank = 0;
    a5.dismantler = 0;
    a5.total = 0;
  }
  wp.a5ForceReq = a5;
}

// ═══════════════════════════════════════════════════════════
// 6. 事件编码
// ═══════════════════════════════════════════════════════════

const PLAN_EVENT_CODES: Record<string, number> = {
  PLANNED: 0,
  AUTHORIZED: 1,
  PREPARING: 2,
  READY: 3,
  ACTIVE: 4,
  DEGRADED: 5,
  ABORTING: 6,
  COMPLETED: 7,
  FAILED: 8,
  EXPIRED: 9,
};
