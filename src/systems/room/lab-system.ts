/** Lab System */
import type { RoomSnapshot, System, TickContext } from "../../kernel/contracts";
import type {
  Compound,
  LabAssignment,
  LabDemandTable,
  LabLoadDemand,
  LabPlan,
  LabUnloadDemand,
  ReactionPlan,
} from "../../domain/industry/types";
import { BOOST_EFFECTS, BOOST_EFFECT_PART } from "../../domain/industry/types";
import {
  evaluateBoostRequests,
  decideCombatReactionTarget,
  decidePbReactionTarget,
} from "../../domain/industry/boost";
import { computeBoostSurplus } from "../../domain/industry/boost-stockpile";
import {
  evaluateReactionPlan,
  planReactionChain,
  needsReactionPlanRefresh,
  selectReactionTrios,
  LAB_REACTION_AMOUNT,
} from "../../domain/industry/reactions";
import {
  globalCache,
  publishProcurementDemands,
  recordProcurementAttempt,
  bumpEnergyCounter,
} from "../../kernel/global-cache";
import { CONFIG } from "../../config";
import { log } from "../../kernel/log";
import { collectFullInventory } from "../../domain/industry/inventory";
import { expandReactionDemands } from "../../domain/industry/procurement";
import {
  selectLocallyFeasibleTarget,
  shouldAbandonReaction,
} from "../../domain/industry/feasibility";
import type { ProcurementDemand } from "../../kernel/global-cache";
import { systemPhase } from "../../kernel/phase";
import { moveToTarget } from "../../creeps/movement";
import { recordLabObservation } from "../../kernel/observability";

// ─── Boost/装料常量（引擎数值：boostCreep 每部件 30 矿物 + 20 能量）────

const LAB_BOOST_MINERAL = 30;
const LAB_BOOST_ENERGY = 20;
/** 反应 input lab 的装料目标 — 一个批次量，避免一次抽干 storage。 */
const REACTION_LOAD_TARGET = 300;
/** runReaction 每个 trio 每批消耗 output lab 10 能量。 */
const LAB_REACTION_ENERGY = 10;
/** output lab 产物积累到此量即发布回收需求（攒批搬运，减少往返）。 */
const OUTPUT_RECLAIM_THRESHOLD = 100;
/** war 前馈激活房的休眠时长（tick）— 缩短重试间隔，market 补给基础矿后
 * 能更快恢复反应（非 war 房保持 500，防原料断供时 BFS 规划纯空转）。 */
const WAR_IDLE_TICKS = 50;

// ─── RoomMemory 扩展 ────────────────────────────────────────

interface IndustryMemory {
  /** 当前反应目标产物。 */
  reactionTarget?: Compound;
  /** 反应目标数量。 */
  reactionAmount?: number;
  /** 当前反应计划（序列化）。 */
  reactionPlan?: ReactionPlan;
  /** 已 boost 的 creep 名列表（防止重复 boost）。 */
  boostedCreeps?: string[];
  /** 原料断供休眠截止 tick — 休眠期内跳过本房 lab 规划（见 run 内注释）。 */
  idleUntil?: number;
  /** 本轮"有计划但缺料"的起点 tick；能执行或已完成时清掉。
   * 有这个字段是因为"缺料"与"完成"曾经共用一个 null，线上分不开到底在等谁。 */
  reactionWait?: number;
  /** 目标被判定为本地不可达（市场无货且反应链缺基础矿）时写入；
   *  市场恢复或目标可闭环后删除。用途＝停止每 tick 重规划与幽灵采购。 */
  blockedReason?: string;
}

function getIndustryMemory(roomName: string): IndustryMemory {
  const mem = Memory.rooms[roomName] as Record<string, unknown> | undefined;
  if (!mem) return {};
  if (!mem.industry) mem.industry = {};
  return mem.industry as IndustryMemory;
}

function mirrorIndustryTarget(roomName: string, industry: IndustryMemory, tick: number): void {
  if (!Memory.kernel) Memory.kernel = {};
  const targets = (Memory.kernel.industryTargets ??= {});
  if (!industry.reactionTarget) {
    delete targets[roomName];
    return;
  }
  targets[roomName] = {
    target: industry.reactionTarget,
    amount: industry.reactionAmount,
    blockedReason: industry.blockedReason,
    idleUntil: industry.idleUntil,
    at: tick,
  };
}

// ─── 库存收集 ───────────────────────────────────────────────

/**
 * 收集房间中所有非 energy 资源的完整库存视图。
 * 统一库存视图（阶段 0 改造）：storage + terminal + labs + factory。
 * 旧实现遗漏 factory 在制 stock — commodity 生产链的原料/产物不在口径内，
 * 反应链规划时 factory 中的化合物被忽略，可能重复规划已有库存的反应。
 */
function collectCompoundInventory(snapshot: RoomSnapshot): Record<string, number> {
  return collectFullInventory(snapshot);
}

// ─── Lab 分配 ───────────────────────────────────────────────

/**
 * 规划 lab 分配：优先 boost 排队序列，剩余做反应。
 * 策略：每个待 boost 请求分配 1 个 lab（按优先级降序）→ 剩余 lab 取贪心多三元组
 * 并行执行同一反应步骤 → 未参与反应的 idle。
 * RCL8 有 10 个 lab — 3 boost 并行 + 2 组反应（6 lab）可同时服务编队和经济。
 */
function planLabs(
  snapshot: RoomSnapshot,
  boostRequests: readonly { creepName: string; compound: Compound; bodyParts: number }[],
  reactionStep: { input1: Compound; input2: Compound; output: Compound } | null,
): LabPlan {
  const labs = snapshot.labs;
  const assignments: LabAssignment[] = [];

  if (labs.length === 0) {
    return { assignments: [] };
  }

  let labIndex = 0;

  // 1. Boost labs — 排队序列：每个 boost 请求分配一个 lab。
  // RCL6 有 3 lab，最多 1 boost + 0 反应（剩余 2 不足三元组）— boost 优先。
  // RCL7 有 6 lab，最多 2 boost + 1 反应三元组。
  // RCL8 有 10 lab，最多 3 boost + 2 反应三元组（或 1 boost + 3 反应组）。
  // boost 请求已按优先级降序传入，高优先级先占 lab。
  const boostCount = Math.min(boostRequests.length, labs.length);
  for (let i = 0; i < boostCount; i++) {
    const boostLab = labs[labIndex]!;
    const req = boostRequests[i]!;
    assignments.push({
      labId: boostLab.id,
      role: "boost",
      boostTarget: req.creepName,
      boostCompound: req.compound,
      boostParts: req.bodyParts,
    });
    labIndex++;
  }

  // 2. Reaction labs（贪心多三元组：每组 2 input + 1 output 并行反应）。
  // runReaction 要求两个 input lab 均在 output lab 的 range≤2 内，
  // selectReactionTrios 贪心选出多个不相交三元组。
  const remainingLabs = labs.slice(labIndex);
  if (reactionStep && remainingLabs.length >= 3) {
    const trios = selectReactionTrios(
      remainingLabs.map(l => ({ id: l.id as string, x: l.pos.x, y: l.pos.y })),
    );
    if (trios.length > 0) {
      for (const trio of trios) {
        assignments.push(
          { labId: trio.input1, role: "input1" },
          { labId: trio.input2, role: "input2" },
          { labId: trio.output, role: "output" },
        );
      }

      // 未参与反应的剩余 lab 标记 idle。
      for (const lab of remainingLabs) {
        if (!assignments.some(a => a.labId === lab.id)) {
          assignments.push({ labId: lab.id, role: "idle" });
        }
      }

      return {
        assignments,
        reaction: { ...reactionStep, amount: LAB_REACTION_AMOUNT },
      };
    }
    // 找不到相邻三元组：lab 分散布局，本 tick 不反应，全部 idle（走下方 fallback）。
  }

  // 3. 剩余 idle
  for (let i = labIndex; i < labs.length; i++) {
    const lab = labs[i]!;
    if (!assignments.some(a => a.labId === lab.id)) {
      assignments.push({ labId: lab.id, role: "idle" });
    }
  }

  return { assignments };
}

// ─── 搬运需求推导 ───────────────────────────────────────────

/** lab 当前装载的矿物（能量除外；空 lab 返回 undefined）。 */
function heldMineral(lab: StructureLab): ResourceConstant | undefined {
  return (Object.keys(lab.store) as ResourceConstant[]).find(
    r => r !== RESOURCE_ENERGY && (lab.store[r] ?? 0) > 0,
  );
}

/**
 * 依据 lab 分配推导本 tick 的装/卸料需求表。
 * 规则：boost lab 需 boostCompound（parts×30）+ 能量（parts×20），装错矿先清位；
 * input lab 需对应反应原料至批次目标量，装错矿先清位；output lab 装着非本反应产物
 * 立即回收、产物积攒到阈值后攒批回收；idle lab 任何残留回收。
 * 错矿 lab 在清位完成前不发装料需求 — 否则搬运端会对满仓 lab 反复 ERR_FULL 空转。
 * @internal 导出仅供接线级单元测试使用，业务代码不直接调用。
 */
export function computeLabDemands(labPlan: LabPlan): LabDemandTable {
  const loads: LabLoadDemand[] = [];
  const unloads: LabUnloadDemand[] = [];
  const reaction = labPlan.reaction;

  for (const assignment of labPlan.assignments) {
    const lab = Game.getObjectById(assignment.labId as Id<StructureLab>);
    if (!lab) continue;
    const held = heldMineral(lab);

    let want: ResourceConstant | undefined;
    let target = 0;
    if (assignment.role === "boost" && assignment.boostCompound) {
      want = assignment.boostCompound as ResourceConstant;
      const parts = assignment.boostParts ?? 5;
      target = parts * LAB_BOOST_MINERAL;
      const energyMissing = parts * LAB_BOOST_ENERGY - lab.store.getUsedCapacity(RESOURCE_ENERGY);
      if (energyMissing > 0) {
        loads.push({ labId: assignment.labId, resource: RESOURCE_ENERGY, amount: energyMissing });
      }
    } else if (assignment.role === "input1" && reaction) {
      want = reaction.input1 as ResourceConstant;
      target = REACTION_LOAD_TARGET;
    } else if (assignment.role === "input2" && reaction) {
      want = reaction.input2 as ResourceConstant;
      target = REACTION_LOAD_TARGET;
    }

    if (assignment.role === "output" && reaction) {
      const energyMissing = LAB_REACTION_ENERGY - lab.store.getUsedCapacity(RESOURCE_ENERGY);
      if (energyMissing > 0) {
        loads.push({ labId: assignment.labId, resource: RESOURCE_ENERGY, amount: energyMissing });
      }
    }

    if (want) {
      if (held && held !== want) {
        unloads.push({ labId: assignment.labId, resource: held });
        continue;
      }
      const missing = target - (lab.store[want] ?? 0);
      if (missing > 0) {
        loads.push({ labId: assignment.labId, resource: want, amount: missing });
      }
      continue;
    }

    if (!held) continue;
    if (
      assignment.role === "output" &&
      reaction &&
      held === (reaction.output as ResourceConstant)
    ) {
      // 本反应的正常产出 — 攒批回收，避免每 5 单位跑一趟。
      if ((lab.store[held] ?? 0) >= OUTPUT_RECLAIM_THRESHOLD) {
        unloads.push({ labId: assignment.labId, resource: held });
      }
    } else {
      // idle 残留 / output 装着往期产物 — 立即回收清位。
      unloads.push({ labId: assignment.labId, resource: held });
    }
  }
  return { loads, unloads };
}

/**
 * 休眠期发布「预装料」需求表 —— 用反应计划当前首个未完成步骤作为预装步骤。
 *
 * 为什么必须每 tick 发布：supplyLabs 的 lab 角色绑定只认这张表；休眠分支原先
 * 直接 continue，表随之过期（labDemandTtl=20），于是 labTender/distributor
 * 都拿不到「该把哪个化合物搬进哪座 lab」。结果是 terminal 里的 O/X/H 一直躺着，
 * lab 永远空，缺料状态又被当成「无活可干」再次休眠 —— 自锁。
 *
 * 只做分配 + 需求表，不执行 runReaction（原料未齐时引擎会拒绝）；
 * 采购需求仍由调用方的 50 拍窗口重评估，避免 CPU 抖动。
 */
function publishPreloadLabDemands(
  snapshot: RoomSnapshot,
  industryMem: IndustryMemory,
  tick: number,
): void {
  const plan = industryMem.reactionPlan;
  if (!plan) return;
  const state = evaluateReactionPlan(plan, collectCompoundInventory(snapshot));
  if (state.status === "complete") return;
  const labPlan = planLabs(snapshot, [], state.step);
  const demandTable = computeLabDemands(labPlan);
  const g = globalCache();
  if (!g.labDemands || g.labDemands.tick !== tick) {
    g.labDemands = { tick, byRoom: {} };
  }
  g.labDemands.byRoom[snapshot.roomName] = demandTable;
}

// ─── 系统实现 ───────────────────────────────────────────────

export const labSystem: System = {
  name: "lab-manager",
  priority: 1,

  run(ctx: TickContext): void {
    for (const snapshot of ctx.snapshots()) {
      // RCL6+ 才有 lab
      if (snapshot.rcl < 6) continue;
      if (snapshot.labs.length === 0) continue;

      const room = Game.rooms[snapshot.roomName];
      if (!room) continue;

      const industryMem = getIndustryMemory(snapshot.roomName);
      mirrorIndustryTarget(snapshot.roomName, industryMem, ctx.tick);

      // 市场可用性 —— 有挂单才认为"买得到"。私服实测 market.orders=0，
      // 采购需求发布后永远无成交，必须走本地降级/blocked 路径而不是无限等待。
      const marketCache = globalCache().marketOrderCache;
      const marketAvailable =
        typeof Game.market?.getAllOrders === "function" &&
        marketCache !== undefined &&
        Object.values(marketCache.orders).some(orders => orders.length > 0);
      if (marketAvailable && industryMem.blockedReason !== undefined) {
        delete industryMem.blockedReason;
      }

      // war 前馈激活判定（boost 战前强化链）：war 姿态且本房是 sponsor（或
      // 计划未立 — sponsor 未知时所有 RCL6+ 房先备料，反正化合物不浪费）。
      // 仅 sponsor 前馈：非参战房继续默认 XGH2O 生产线不受打扰。
      const warPlan = Memory.kernel?.warPlan;
      const warActive =
        Memory.kernel?.strategy?.posture === "war" &&
        (!warPlan || warPlan.sponsor === snapshot.roomName);
      // PB 野采前馈：本房 sponsor 的 PB 任务存在时，combat 化合物（XUH2O→XLHO2）
      // 与 war 同链前馈 — PB 编队 killWindow 由寿命反推后以 boost 为前提，
      // 孵化闸等料，前馈必须先行（decideCombatReactionTarget 与 war 共用）。
      const pbSponsorActive = (Memory.kernel?.powerFarmMissions ?? []).some(
        m => m.sponsor === snapshot.roomName,
      );
      const combatFeedActive = warActive || pbSponsorActive;
      // PB hold：boost 口径 PB 任务存在 → 编队角色按 build 相位口径放宽报到窗口。
      const pbBoostHold = (Memory.kernel?.powerFarmMissions ?? []).some(
        m => m.boostPlanned === true && m.sponsor === snapshot.roomName,
      );
      // 任务档位化合物透传：PB creep 的 boost 请求按任务契约选化合物。
      const pbBoostCompounds = (Memory.kernel?.powerFarmMissions ?? []).find(
        m => m.boostPlanned === true && m.sponsor === snapshot.roomName,
      )?.boostCompounds;

      // 原料断供休眠：单房间只产一种矿物，多矿种原料在市场/跨房补给接入前
      // 不会自行出现。此时每 tick「规划反应链 → 无可执行步骤 → 清除 → 再规划」
      // 是纯 CPU 空转。休眠期内跳过 lab 分配与反应执行。
      //
      // 但休眠期间仍需发布采购需求（procurementDemands）— 否则 terminal-manager
      // 收不到买入信号，基础矿永远为 0，lab 永远无法解除休眠（死锁循环）。
      // 休眠期间低频重评估：每 50 tick 重新规划一次反应链并发布采购需求，
      // 平衡 CPU 开销与响应速度。
      if (industryMem.idleUntil !== undefined && ctx.tick < industryMem.idleUntil) {
        // boost 需求优先于休眠 —— 反应缺料不等于工业无事可做。
        // 若存在可执行的 boost 请求，退出休眠并落到下方正常分支执行 boost；
        // 否则 idle 会持续跳过 boost，化合物永远进不了 lab，upgrader 只能裸奔。
        const idleInventory = collectCompoundInventory(snapshot);
        const idleBoostRequests = evaluateBoostRequests(
          (globalCache().creepRefs ?? [])
            .filter(r => r.home === snapshot.roomName)
            .map(r => ({
              name: r.name,
              role: r.role,
              ticksToLive: r.ticksToLive ?? 0,
              boosted: (industryMem.boostedCreeps ?? []).includes(r.name),
              body: r.body,
              mission: r.mission,
            })),
          snapshot.rcl,
          idleInventory,
          // 生产默认值显式来自 CONFIG（治理：boost 策略可追溯消费端）。
          CONFIG.boost.policy,
          warPlan?.phase === "build" || pbBoostHold,
        );

        if (idleBoostRequests.length > 0) {
          delete industryMem.idleUntil;
        } else {
          const idlePlanState = industryMem.reactionPlan
            ? evaluateReactionPlan(industryMem.reactionPlan, idleInventory)
            : undefined;
          if (idlePlanState && idlePlanState.status !== "waitingInput") {
            // 料已齐或链已完成：立即退出休眠走正常分配/执行，不能再干等 500 拍。
            delete industryMem.idleUntil;
          } else {
            // 休眠期仍每 tick 发布预装料需求表 —— 缺料不等于「没活干」：
            // 已有原料（O/X/H 等）必须先搬进 lab，反应才能在料齐后立即开工。
            publishPreloadLabDemands(snapshot, industryMem, ctx.tick);

            // 每 50 tick 一次窗口：重新规划 + 发布采购需求（不执行 lab 分配/反应）。
            if (ctx.tick % 50 !== systemPhase("lab-manager", 50)) continue;

            // 修正：已 blocked 但本地出现可行目标（反应只是慢/料已搬到位）→ 恢复。
            // 否则一条"可达但慢"的链会被永久钉在 blocked，反应与 boost 一起停摆。
            if (industryMem.blockedReason !== undefined) {
              const rescue = selectLocallyFeasibleTarget(
                idleInventory,
                snapshot.minerals.map(m => m.mineralType as string),
                industryMem.reactionAmount ?? 300,
              );
              if (rescue !== undefined) {
                delete industryMem.blockedReason;
                industryMem.reactionTarget = rescue;
                industryMem.reactionAmount = 300;
                industryMem.reactionPlan = undefined;
                delete industryMem.reactionWait;
                delete industryMem.idleUntil;
              }
            }

            // idle 期间重新设定默认目标（idle 前可能已清除 reactionTarget）。
            // blocked 期间不再重设 —— 否则每 50 拍就会撤销"不可达"判定，
            // 重新开始一轮 600 拍缺料等待 + 幽灵采购。blocked 由市场恢复或
            // 显式目标切换解除（见 run 开头与 waitingInput 分支）。
            if (!industryMem.reactionTarget && industryMem.blockedReason === undefined) {
              industryMem.reactionTarget = "XGH2O";
              industryMem.reactionAmount = 300;
            }
            const idleTarget = industryMem.reactionTarget;
            if (
              idleTarget !== undefined &&
              needsReactionPlanRefresh(industryMem.reactionPlan, idleTarget)
            ) {
              industryMem.reactionPlan =
                planReactionChain(idleTarget, industryMem.reactionAmount ?? 300, idleInventory) ??
                undefined;
            }

            // 发布采购需求 — terminal-manager 据此买入基础矿。
            if (industryMem.reactionPlan) {
              const demands = expandReactionDemands(
                industryMem.reactionPlan,
                idleInventory,
                ctx.tick,
                CONFIG.market.interval + 50,
              );
              // 发布决策的足迹要留在护栏**外面**：published=0 单独存在时，分不清
              // 「这一行没走到」与「走到了但算出 0 条需求」，而这两种止步要修的是不同模块。
              recordProcurementAttempt(snapshot.roomName, demands.length, ctx.tick);
              if (demands.length > 0) {
                publishProcurementDemands(
                  snapshot.roomName,
                  demands as ProcurementDemand[],
                  ctx.tick,
                );
              }
            }
            continue;
          }
        }
      }

      const inventory = collectCompoundInventory(snapshot);

      // 清理已死亡 creep 的名字，防止 boostedCreeps 无限累积。
      // 复用 Game.creeps 判断存活，去重后仅保留仍在世的名字（无需 schema 迁移）。
      if (industryMem.boostedCreeps && industryMem.boostedCreeps.length > 0) {
        industryMem.boostedCreeps = industryMem.boostedCreeps.filter(
          name => Game.creeps[name] !== undefined,
        );
      }

      // ── 0.5 Unboost 回收 ──
      // 被标记回收（recycle=true）的 boosted creep 先去 lab 执行 unboostCreep，
      // 回收 50% 矿物化合物后再去 spawn 回收残值能量。
      // unboost 与 boost/reaction 共享 lab — 优先级最高（recycle 的 creep
      // 时钟在倒计时，错过即矿物随尸体灭失）。同 tick 最多 1 个 lab 执行 unboost
      //（冷却长，多 lab 并行 unboost 无意义）。
      let unboostLab: StructureLab | undefined;
      let unboostCreep: Creep | undefined;
      const recycleCreeps = (globalCache().creepRefs ?? []).filter(
        r => r.home === snapshot.roomName && r.recycle,
      );
      for (const ref of recycleCreeps) {
        const creep = Game.creeps[ref.name];
        if (!creep) continue;
        // 只处理有 boost 部件的 creep。
        if (!creep.body.some(p => p.boost !== undefined && p.boost !== null)) continue;
        // 找一个可用的 lab（无冷却、creep 相邻或在可达范围）。
        // 快照元素即本 tick 的活对象，无需再经 Game.getObjectById 回查。
        for (const lab of snapshot.labs) {
          if (lab.cooldown > 0) continue;
          if (creep.pos.getRangeTo(lab) <= 1) {
            // 相邻 — 可执行 unboost。
            const result = lab.unboostCreep(creep);
            if (result === OK) {
              // unboost 成功 — 矿物掉落在 creep 脚下，hauler 会自动回收。
              unboostLab = lab;
              unboostCreep = creep;
            }
            break;
          }
          // 不相邻 — 记录为候选，引导 creep 前往（下方引导逻辑）。
          if (!unboostLab) {
            unboostLab = lab;
            unboostCreep = creep;
          }
        }
        if (unboostCreep && unboostLab && unboostCreep === creep) break;
      }
      // 引导 recycle+boosted creep 去最近的 lab（spawn-manager 的 recyclePass
      // 也会引导去 spawn，但 unboost 优先 — 矿物价值远高于残值能量）。
      if (unboostCreep && unboostLab && unboostCreep.pos.getRangeTo(unboostLab) > 1) {
        moveToTarget(unboostCreep, unboostLab);
      }

      // ── 1. Boost 决策 ──
      // 消费共享快照总线 — 不再独立遍历 Game.creeps。
      // mission 透传：PB 编队 healer 需要 lab 分配优先于 attacker（孵化序同步）。
      const creepSummaries = (globalCache().creepRefs ?? [])
        .filter(r => r.home === snapshot.roomName)
        .map(r => ({
          name: r.name,
          role: r.role,
          ticksToLive: r.ticksToLive ?? 0,
          boosted: (industryMem.boostedCreeps ?? []).includes(r.name),
          body: r.body,
          mission: r.mission,
          ...(pbBoostCompounds && r.mission === "powerBank"
            ? {
                missionBoost: {
                  attack: pbBoostCompounds.attack as Compound,
                  heal: pbBoostCompounds.heal as Compound,
                },
              }
            : {}),
        }));

      const boostRequests = evaluateBoostRequests(
        creepSummaries,
        snapshot.rcl,
        inventory,
        CONFIG.boost.policy,
        warPlan?.phase === "build" || pbBoostHold,
      );

      // ── 2. 反应规划（含自动目标选择） ──
      // PB combat 前馈目标（无条件先算）：任务档位（T3/T2）优先、demand 留痕
      // 次之 — 产出必须与闸门/请求同一档位。需求 = 任务 boostNeed ∪ demand
      // 留痕，各 +reserve。
      const pbMission = (Memory.kernel?.powerFarmMissions ?? []).find(
        m => m.boostPlanned === true && m.sponsor === snapshot.roomName && m.boostNeed,
      );
      const pbDemandEntry =
        Memory.rooms[snapshot.roomName]?.strategicEnergyStress === true
          ? undefined
          : Memory.kernel?.pbBoostDemand?.[snapshot.roomName];
      const pbCompounds = pbMission?.boostCompounds
        ? {
            attack: pbMission.boostCompounds.attack as Compound,
            heal: pbMission.boostCompounds.heal as Compound,
          }
        : pbDemandEntry && pbDemandEntry.until > ctx.tick
          ? (pbDemandEntry.compounds as { attack: Compound; heal: Compound })
          : undefined;
      const pbNeedBase = pbMission?.boostNeed ?? { attackUnits: 0, healUnits: 0 };
      const pbNeed = {
        attack: pbNeedBase.attackUnits + CONFIG.boost.reserveAmount,
        heal: pbNeedBase.healUnits + CONFIG.boost.reserveAmount,
      };
      if (pbDemandEntry && pbDemandEntry.until > ctx.tick) {
        pbNeed.attack = Math.max(
          pbNeed.attack,
          pbDemandEntry.attackUnits + CONFIG.boost.reserveAmount,
        );
        pbNeed.heal = Math.max(pbNeed.heal, pbDemandEntry.healUnits + CONFIG.boost.reserveAmount);
      }
      const pbTarget = pbCompounds
        ? decidePbReactionTarget(inventory, pbNeed.attack, pbNeed.heal, pbCompounds)
        : undefined;

      // PB combat 前馈抢占：被 latch 的经济链（XGH2O 等默认生产线）让位给
      // combat 化合物 — 私服实证：XGH2O 链因催化剂 X 断供休眠 latch 数万
      // tick，PB 前馈永远翻不进去。抢占代价有界（丢弃 ≤ 一个 300 批次半成品），
      // 沿 G 备弹抢占先例（战时/威慑供给 > 经济 boost）。
      const combatCompounds: ReadonlySet<string> = new Set(["XUH2O", "XLHO2", "UH2O", "LHO2"]);
      if (
        pbTarget &&
        industryMem.reactionTarget &&
        industryMem.reactionTarget !== pbTarget &&
        !combatCompounds.has(industryMem.reactionTarget)
      ) {
        industryMem.reactionTarget = pbTarget;
        industryMem.reactionAmount = 300;
        delete industryMem.reactionPlan;
        log.info(
          "lab-system",
          `lab: PB combat 前馈抢占 ${snapshot.roomName} 反应目标 → ${pbTarget}`,
        );
      }

      if (!industryMem.reactionTarget) {
        // 目标未 latch 时的优先级：PB combat 前馈（按任务档位逐化合物对齐）>
        // war 前馈（库存缺口预产编队化合物）> G 威慑备弹 > boost 请求化合物 >
        // 默认 XGH2O。
        const warTarget =
          pbTarget ??
          decideCombatReactionTarget(combatFeedActive, inventory, CONFIG.war.boostStockpile);
        const gTotal =
          (inventory[RESOURCE_GHODIUM] ?? 0) + (snapshot.nuker?.store[RESOURCE_GHODIUM] ?? 0);
        const gShort = snapshot.nuker !== undefined && gTotal < CONFIG.nuker.ghodiumStockpile;
        if (warTarget) {
          industryMem.reactionTarget = warTarget;
          industryMem.reactionAmount = 300;
        } else if (gShort) {
          // G 备弹量纲大（5k），整链一次规划到位（300/批重规划会在 5000/300≈17
          // 个批次间反复重建计划）；反应执行仍按 5/tick 涓流，装填由 stockNuker 搬运。
          industryMem.reactionTarget = "G";
          industryMem.reactionAmount = CONFIG.nuker.ghodiumStockpile;
        } else if (boostRequests.length > 0) {
          // 优先生产 boost 需要的化合物
          industryMem.reactionTarget = boostRequests[0]!.compound;
          industryMem.reactionAmount = 300; // 一批 300 单位
        } else {
          // 默认生产 XGH2O（upgrade boost，最高价值）
          industryMem.reactionTarget = "XGH2O";
          industryMem.reactionAmount = 300;
        }
      } else if (
        !combatFeedActive &&
        industryMem.reactionTarget !== "G" &&
        snapshot.nuker !== undefined &&
        (snapshot.nuker.store[RESOURCE_GHODIUM] ?? 0) + (inventory[RESOURCE_GHODIUM] ?? 0) <
          CONFIG.nuker.ghodiumStockpile
      ) {
        // ★G 短缺**抢占**已设定的经济目标（2026-10-18 人拍板「威慑 > 反应链」）。
        // 上面那整块裹在 `if (!industryMem.reactionTarget)` 里 ⇒ 目标一旦被 XGH2O 占住，
        // gShort 分支就再也轮不到；而 XGH2O 链的第一步正是 G+H→GH —— 等于让经济 boost
        // 和核弹备弹抢同一份 G，且抢的一方（经济链）先占住目标就永远赢。
        // 现场账（官服 tick 83,725,855）：nuker.G = 0 对备弹目标 5,000，而帝国 G 合计
        // 只有 4,500（W37S58 terminal 4,200 + storage 300）⇒ 本来就不够装满，链上再消耗
        // 一单位就少一单位。抢占代价＝丢弃半成品，这次为零：XGH2O 库存 360
        //（storage 265 + terminal 95）已高于 boost.dailyStockpile(300)，那条链本就是盈余。
        // 产出量纲仍按 ghodiumStockpile 整链规划（planReactionChain 会扣掉在手库存），
        // 装填由 stockNuker 搬运。
        industryMem.reactionTarget = "G";
        industryMem.reactionAmount = CONFIG.nuker.ghodiumStockpile;
        // 计划按目标缓存（`reactionPlan.target !== reactionTarget` 才重建）——
        // 显式清掉，避免沿用旧目标的步骤表。
        industryMem.reactionPlan = undefined;
        delete industryMem.reactionWait;
      }

      let reactionStep: { input1: Compound; input2: Compound; output: Compound } | null = null;

      if (industryMem.reactionTarget && industryMem.reactionAmount) {
        // 使用持久化的反应计划
        if (needsReactionPlanRefresh(industryMem.reactionPlan, industryMem.reactionTarget)) {
          industryMem.reactionPlan =
            planReactionChain(industryMem.reactionTarget, industryMem.reactionAmount, inventory) ??
            undefined;
        }

        // 需求发布必须在"不可执行 ⇒ 清空计划"**之前**。
        //
        // `getNextExecutableStep` 返回 null 有两种完全不同的原因 —— 链已完成 与 链缺料，
        // 而这里把两者都当成"完成"来清 target/amount/plan。缺料正是采购需求唯一要救的
        // 场景：一旦先清掉 plan，下面 `if (reactionPlan)` 的发布判据就永远不成立，于是
        // 「缺基础矿 ⇒ 不发需求 ⇒ terminal 不买 ⇒ 永远缺料」自己锁死（线上 10 座 lab
        // 全空、`stats.trade.demandsLive=0` 而 reactionPlan 明明在账上，就是这个形状）。
        // 休眠分支早就为这件事加了"休眠期间仍发布需求"的旁路，非休眠分支漏了 —— 这里
        // 把发布挪到决策之前，两条路径同一口径。
        if (industryMem.reactionPlan) {
          const demands = expandReactionDemands(
            industryMem.reactionPlan,
            inventory,
            ctx.tick,
            CONFIG.market.interval + 50,
          );
          // 同休眠分支：足迹写在护栏外面，否则 published=0 又变成两种止步共用一个读数。
          recordProcurementAttempt(snapshot.roomName, demands.length, ctx.tick);
          if (demands.length > 0) {
            publishProcurementDemands(snapshot.roomName, demands as ProcurementDemand[], ctx.tick);
          }
        }

        if (industryMem.reactionPlan) {
          const state = evaluateReactionPlan(industryMem.reactionPlan, inventory);
          if (state.status === "ready") {
            reactionStep = state.step;
            delete industryMem.reactionWait;
          } else if (state.status === "waitingInput") {
            // 缺料 ≠ 完成：**计划必须留着** —— 上面那段采购发布判据读的就是它。
            // 旧写法在这里和"完成"共用一个 null，于是"还等料"被当成"这轮做完了"，
            // 计划被清 ⇒ 需求不再发布 ⇒ 刚买来的料用不完也不再补 ⇒ 自锁。
            if (industryMem.reactionWait === undefined) industryMem.reactionWait = ctx.tick;
            // 市场无货且缺料等待超过 3 个市场周期 ⇒ 当前目标不可达。
            // 先尝试本地可闭环的降级目标（XGH2O→GH2O→GH→OH），全部不可行才 blocked。
            // blocked 会清空计划并写长休眠，避免每 tick 重规划与幽灵采购。
            if (shouldAbandonReaction(industryMem.reactionWait, ctx.tick, marketAvailable)) {
              const ownMineralTypes = snapshot.minerals.map(m => m.mineralType as string);
              const fallback = selectLocallyFeasibleTarget(
                inventory,
                ownMineralTypes,
                industryMem.reactionAmount ?? 300,
              );
              if (fallback !== undefined && fallback !== industryMem.reactionTarget) {
                // 当前目标不可达，但存在可本地闭环的降级目标 ⇒ 切换。
                industryMem.reactionTarget = fallback;
                industryMem.reactionAmount = 300;
                industryMem.reactionPlan = undefined;
                delete industryMem.reactionWait;
              } else if (fallback === undefined) {
                // 连降级目标都不可行 ⇒ 真正没有本地闭环路径，标记 blocked。
                industryMem.blockedReason = "unreachable-inputs";
                industryMem.reactionTarget = undefined;
                industryMem.reactionAmount = undefined;
                industryMem.reactionPlan = undefined;
                delete industryMem.reactionWait;
                industryMem.idleUntil = ctx.tick + 1000;
              } else {
                // fallback === 当前目标：第一步原料在手，只是反应慢/料在途（labTender 搬运中），
                // **不能**判成"不可达"——否则会反复清空计划、停掉正在推进的反应链。
                // 重新计时，每 3 个市场周期再评估一次。
                industryMem.reactionWait = ctx.tick;
              }
            }
          } else {
            // 反应链完成（产物已达批量目标），清除目标让下 tick 重新评估。
            industryMem.reactionTarget = undefined;
            industryMem.reactionAmount = undefined;
            industryMem.reactionPlan = undefined;
            delete industryMem.reactionWait;
          }
        }
      }

      // ── 2.6 发布盈余化合物卖出信号（阶段 4 改造 + 分级库存上限）──
      // lab 产出的 boost 化合物在库存超过各自上限后可卖出变现。
      // 旧实现只卖 homeMineral 和 battery — T3 化合物（XGH2O/XUH2O 等）永远囤着不卖，
      // 库存膨胀后 lab output 无处回收 → 反应链停摆。此处让盈余信号从生产方传到卖出方。
      //
      // 分级库存上限（审计缺口修复）：
      // - war 编队化合物（XUH2O/XLHO2）→ war.boostStockpile(600) 战略储备
      // - 日常 boost 化合物（XGH2O/XUHO2/XLH2O 等）→ boost.dailyStockpile(300)
      //   日常消费低频，300 够 2 个 creep 全强化，超出即卖防止 lab output 积压。
      {
        const g = globalCache();
        if (!g.surplusCompounds || g.surplusCompounds.tick !== ctx.tick) {
          g.surplusCompounds = { tick: ctx.tick, items: {} };
        }
        // 检查所有 boost 化合物库存是否超过各自分级上限。
        for (const [res, qty] of Object.entries(inventory)) {
          if (res === RESOURCE_ENERGY) continue;
          // 只对 boost 化合物（T1-T3 tier）发卖出信号 — 不卖基础矿（走 homeMineral 通道）。
          const boostEffect = BOOST_EFFECTS[res as Compound];
          if (!boostEffect) continue;
          const surplus = computeBoostSurplus(
            res,
            qty,
            CONFIG.war.boostStockpile,
            CONFIG.boost.dailyStockpile,
          );
          if (surplus > 0) {
            g.surplusCompounds.items[res] = (g.surplusCompounds.items[res] ?? 0) + surplus;
          }
        }
      }

      mirrorIndustryTarget(snapshot.roomName, industryMem, ctx.tick);

      // 无可执行反应且无 boost 需求 → 进入休眠，等原料库存变化后再评估。
      // 500 tick ≈ 一个 tuning 评估窗口，对 boost 时效的影响可忽略；
      // war 前馈房用短休眠（WAR_IDLE_TICKS）— 缺矿时 market 买入（tryBuyDeficit）
      // 补给后能更快恢复预产，战时等待即战机。
      if (!reactionStep && boostRequests.length === 0) {
        industryMem.idleUntil = ctx.tick + (warActive ? WAR_IDLE_TICKS : 500);
        continue;
      }

      // ── 3. Lab 分配 ──
      const labPlan = planLabs(snapshot, boostRequests, reactionStep);
      if (reactionStep && !labPlan.reaction && boostRequests.length === 0) {
        industryMem.blockedReason = "no-reaction-trio";
        industryMem.idleUntil = ctx.tick + 500;
        mirrorIndustryTarget(snapshot.roomName, industryMem, ctx.tick);
        continue;
      }

      // ── 3.2 发布搬运需求表 ──
      // lab 角色分配只有本系统知道 — 不发布需求表，supplyLabs 只能盲搬，
      // 化合物永远进不了正确的 lab（工业链断路的第二层根因）。
      // 系统先于角色运行，同 tick 数据可达。
      const demandTable = computeLabDemands(labPlan);
      {
        const g = globalCache();
        if (!g.labDemands || g.labDemands.tick !== ctx.tick) {
          g.labDemands = { tick: ctx.tick, byRoom: {} };
        }
        g.labDemands.byRoom[snapshot.roomName] = demandTable;
      }

      // ── 3.5 发布 boost 报到分配（排队序列）──
      // 把「creep → boost lab」写入 globalCache，供 role-runner 引导新生 creep
      // 走到 lab 旁（boostCreep 要求相邻）。系统先于角色运行，同 tick 数据可达。
      // ready = lab 内化合物与能量均已备足（boostCreep 每部件 30 矿物 + 20 能量，
      // 缺任一项都会 ERR_NOT_ENOUGH_RESOURCES）：未备足时不引导报到
      //（creep 先正常干活，supplyLabs 搬运到位后的评估周期再来），防止在 lab 旁空等。
      // 排队序列：多个 boost assignment 各自映射到不同 lab，多个 creep 可同时报到。
      for (const assignment of labPlan.assignments) {
        if (assignment.role !== "boost" || !assignment.boostTarget) continue;
        const g = globalCache();
        if (!g.boostAssignments || g.boostAssignments.tick !== ctx.tick) {
          g.boostAssignments = { tick: ctx.tick, byCreep: {} };
        }
        const boostLab = Game.getObjectById(assignment.labId as Id<StructureLab>);
        const stocked =
          assignment.boostCompound !== undefined &&
          (boostLab?.store[assignment.boostCompound as ResourceConstant] ?? 0) >=
            LAB_BOOST_MINERAL &&
          (boostLab?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0) >= LAB_BOOST_ENERGY;
        g.boostAssignments.byCreep[assignment.boostTarget] = {
          labId: assignment.labId,
          ready: stocked,
        };
      }

      // ── 4. 执行 boost（排队序列：多个 lab 可同 tick 执行不同 creep 的 boost）──
      for (const assignment of labPlan.assignments) {
        if (assignment.role !== "boost" || !assignment.boostTarget || !assignment.boostCompound)
          continue;

        const lab = Game.getObjectById(assignment.labId as Id<StructureLab>);
        const creep = Game.creeps[assignment.boostTarget];
        if (!lab || !creep) continue;

        // 部件数按三重约束封顶：矿物存量 / 能量存量 / creep 实际可强化的部件数。
        // 不封顶直接 boostCreep 会尝试强化全部匹配部件 — 备料只够 5 个部件时
        // 必然 ERR_NOT_ENOUGH_RESOURCES，boost 永不成功。
        const compound = assignment.boostCompound as ResourceConstant;
        const effect = BOOST_EFFECTS[assignment.boostCompound];
        const partType = effect ? BOOST_EFFECT_PART[effect] : undefined;
        if (!partType) continue;
        const matchedParts = creep.body.filter(p => p.type === partType && !p.boost).length;
        const energyBefore = lab.store.getUsedCapacity(RESOURCE_ENERGY);
        const byMineral = Math.floor((lab.store[compound] ?? 0) / LAB_BOOST_MINERAL);
        const byEnergy = Math.floor(energyBefore / LAB_BOOST_ENERGY);
        const parts = Math.min(matchedParts, byMineral, byEnergy);
        if (parts <= 0) {
          // 备料未到位 — supplyLabs 依据需求表补给后，下一评估周期执行。
          continue;
        }

        const result = lab.boostCreep(creep, parts);
        recordLabObservation({
          room: snapshot.roomName,
          kind: "boost",
          ok: result === OK,
          rc: result,
          labIds: [lab.id],
          target: creep.name,
          compound,
          parts,
          energyBefore,
        });
        if (result === OK) {
          bumpEnergyCounter(snapshot.roomName, "industrialSpend", parts * LAB_BOOST_ENERGY);
          if (!industryMem.boostedCreeps) industryMem.boostedCreeps = [];
          industryMem.boostedCreeps.push(creep.name);
        }
      }

      // ── 5. 执行反应（多三元组并行）──
      // 每个 input1+input2+output 三元组独立执行 runReaction —
      // RCL8 有 10 个 lab 时可并行 3 组，产能 5→15/tick。
      // 低储回血期暂停反应（每个 trio 每 10 tick 消耗 10 能量 ≈ 1 e/t）。
      // Phase D：RCL8 用 50K/55K 回差；RCL<8 由 room-state 用 10K 维持线。
      // 反应成本约 1–3 e/t，幼房不应因为储备未满 50K 而停止工业。
      // 闩锁由 room-state 单写者每拍落盘（storage 存在必定义、无 storage 必删除
      // ⇒ undefined 仅出现在无 storage 房，反应本就不该跑）——原始水位回退层
      // 与 fail-open catch 在单写者后不可达，删除（fail-open 本身是行为隐患）。
      const reactionEnergyOk = Memory.rooms[snapshot.roomName]?.labActive ?? false;
      if (labPlan.reaction && reactionEnergyOk) {
        const input1Assignments = labPlan.assignments.filter(a => a.role === "input1");
        const input2Assignments = labPlan.assignments.filter(a => a.role === "input2");
        const outputAssignments = labPlan.assignments.filter(a => a.role === "output");

        // 三元组数量 = min(input1, input2, output) — planLabs 保证它们成对，
        // 但防御性取最小值防错配。
        const trioCount = Math.min(
          input1Assignments.length,
          input2Assignments.length,
          outputAssignments.length,
        );
        for (let i = 0; i < trioCount; i++) {
          const input1Lab = Game.getObjectById(input1Assignments[i]!.labId as Id<StructureLab>);
          const input2Lab = Game.getObjectById(input2Assignments[i]!.labId as Id<StructureLab>);
          const outputLab = Game.getObjectById(outputAssignments[i]!.labId as Id<StructureLab>);
          if (!input1Lab || !input2Lab || !outputLab) continue;

          // 确保 input labs 中有正确的原料（每 tick 每组各需 5 单位）。
          const input1Amount = input1Lab.store[labPlan.reaction.input1 as ResourceConstant] ?? 0;
          const input2Amount = input2Lab.store[labPlan.reaction.input2 as ResourceConstant] ?? 0;
          if (input1Amount >= LAB_REACTION_AMOUNT && input2Amount >= LAB_REACTION_AMOUNT) {
            const energyBefore = outputLab.store.getUsedCapacity(RESOURCE_ENERGY);
            const result = outputLab.runReaction(input1Lab, input2Lab);
            recordLabObservation({
              room: snapshot.roomName,
              kind: "reaction",
              ok: result === OK,
              rc: result,
              labIds: [input1Lab.id, input2Lab.id, outputLab.id],
              compound: labPlan.reaction.output,
              energyBefore,
              input1: input1Amount,
              input2: input2Amount,
            });
          }
        }
      }
    }
  },
};
