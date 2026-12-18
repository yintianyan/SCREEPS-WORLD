/** Logistics Planner — 帝国物流规划逻辑（由 logistics 系统内部门控调用） */
import type { TickContext, RoomSnapshot } from "../../kernel/contracts";
import { CONFIG } from "../../config";
import { globalCache, type CreepRef } from "../../kernel/global-cache";
import { planLogistics, type PlannerInput } from "../../domain/logistics/planner";
import type { TransportPlan } from "../../domain/logistics/transport-plan";
import {
  planEmpireCapacity,
  type RoomCapacityInput,
} from "../../domain/logistics/capacity-planning";
import { RouteCache } from "../../domain/logistics/route-cache";
import { createRoute } from "../../domain/logistics/route";
import type { SupplyContract } from "../../domain/economy/supply-contract";
import {
  contractEndpointsHaveStorage,
  deserializeContract,
  openContractLedger,
} from "../../domain/economy/supply-contract";
import type { SupplyNode } from "../../domain/operation/supply-node";
import type { DemandNode } from "../../domain/operation/demand-node";
import type { OperationPriority } from "../../domain/operation/agenda-item";
import { averageLatency, computeLogisticsHealth } from "../../domain/logistics/logistics-health";
import {
  createAccounting,
  recordOperationDelivery,
  recordOperationLoss,
  summarizeAccounting,
  type TransportAccounting,
} from "../../domain/logistics/transport-accounting";
import { log } from "../../kernel/log";
import { recordLogisticsRejection, recordOperationAccounting } from "../../kernel/memory";

/** 获取本 tick 的共享快照总线。未初始化时回退到全量遍历。 */
function getCreepRefs(): CreepRef[] {
  const refs = globalCache().creepRefs;
  if (refs) return refs;
  // Fallback：buildSnapshots 未运行时回退。
  return Object.values(Game.creeps).map(c => ({
    name: c.name,
    role: c.memory.role ?? "unknown",
    home: c.memory.home ?? c.room.name,
    spawning: c.spawning === true,
    recycle: c.memory.recycle === true,
    bodyLength: c.body.length,
    body: c.body,
    roomName: c.room.name,
    x: c.pos.x,
    y: c.pos.y,
    energyCarried: c.store?.getUsedCapacity(RESOURCE_ENERGY) ?? 0,
    ticksToLive: c.ticksToLive,
    sourceId: c.memory.sourceId,
    spawnIndex: c.memory.spawnIndex,
    assignment: c.memory.assignment
      ? {
          id: (c.memory.assignment as { id: string }).id,
          kind: (c.memory.assignment as { kind: string }).kind,
          sourceId: c.memory.assignment.sourceId
            ? (c.memory.assignment.sourceId as string)
            : undefined,
          targetId: c.memory.assignment.targetId
            ? (c.memory.assignment.targetId as string)
            : undefined,
          leaseUntil: (c.memory.assignment as { leaseUntil?: number }).leaseUntil,
        }
      : undefined,
  }));
}

// ─── 路由缓存（heap，跨 tick 持久） ─────────────────────────

/** 帝国级 RouteCache — 跨 tick 持久（heap），global reset 后重建。 */
const routeCache = new RouteCache();

// 修复：跨 tick Transport Accounting 追踪（heap，跨 tick 持久）。
// 阶段 D（BIZ-3）：key = demandId（交付义务稳定身份），不再按 requestId ——
// requestId 每规划周期重生成，旧周期条目会与新周期请求互相污染。
// value = TransportAccounting。每 ~100t 由 syncAccountingFromOperations 从
// Operation 状态按每 op 游标增量调和 delivered/lost（条目上 appliedByOp 记录
// 各 op 已应用的累计量，同一 op 只入账一次）；heap 重启归零后按 Operation
// 累计量幂等重放。
const accountingByDemandId = new Map<string, TransportAccounting>();

// ─── 规划入口 ─────────────────────────────────────────────

/**
 * 帝国物流规划： Supply Contract / 战争与战术需求注入 → 运力规划 →
 * TransportPlan 产出 → Accounting 追踪 → 健康度 / 瓶颈 / 饥饿检测。
 *
 * 原 interval=100 的独立系统，合并后由 logistics 系统按
 * `tick % 100 === systemPhase("logistics-planner", 100)` 门控调用，
 * 调度节律与独立系统时期逐 tick 一致。
 */
export function runLogisticsPlanning(ctx: TickContext): void {
  // ── 1. 收集运行时数据 ──
  const snapshots = [...ctx.snapshots()];

  // 1a. 收集 Supply Contracts（从 Memory.kernel.supplyContracts 读取）
  const contracts = collectContracts();

  // 1b. 收集 Supply/Demand Nodes（复用 agenda-manager 已写入 globalCache 的 networkSnapshot）
  const networkSnapshot = globalCache().networkSnapshot;
  const surpluses: SupplyNode[] = networkSnapshot?.supplyNodes ?? [];
  const deficits: DemandNode[] = networkSnapshot?.demandNodes ?? [];

  // 1b. 战争物流需求注入：从 globalCache.warLogisticsDemand 提取
  //   WarPlan 产出的 energy/boost/transport/replacement 需求，
  //   适配为 DemandNode 注入物流规划，使战争物资进入物流网络。
  //   source="war" + sourceRef=作战目标房（当前活跃 WarPlan 的标识），供聚合与追溯。
  const warLogi = globalCache().warLogisticsDemand;
  if (warLogi && warLogi.tick >= ctx.tick - 100) {
    // 能量需求（孵化 + 运输）— 战争物资优先级 high
    if (warLogi.energy > 0) {
      deficits.push({
        room: warLogi.sponsor,
        resource: "energy" as const,
        source: "war" as const,
        sourceRef: warLogi.targetRoom,
        requested: warLogi.energy,
        priority: 1 as OperationPriority,
        deadline: ctx.tick + 2000,
        criticality: "high" as const,
        fulfilled: 0,
        remaining: warLogi.energy,
        firstSeen: warLogi.tick,
        timestamp: warLogi.tick,
      });
    }
  }

  // 1b. 战术补给需求注入：从 globalCache.tacticalSupplyDemands 提取
  //   Tactical Runtime 产出的 energy 补给需求，
  //   适配为 DemandNode 注入物流规划，使战术物资进入物流网络
  //   （目标是 sponsor 储备 —— deliveryRoom 即 sponsor 房，非前线交付，前线消耗由编队自行完成）。
  //   source="tactical" + sourceRef=squadId，供聚合与追溯。
  const tacG = globalCache() as ReturnType<typeof globalCache> & {
    tacticalSupplyDemands?: Array<{
      squadId: string;
      operationId: string;
      resource: string;
      amount: number;
      deliveryRoom: string;
      priority: 0 | 1 | 2 | 3;
      tick: number;
      reason: string;
    }>;
  };
  const tacSupplies = tacG.tacticalSupplyDemands;
  if (tacSupplies && tacSupplies.length > 0) {
    for (const td of tacSupplies) {
      if (td.amount <= 0) continue;
      deficits.push({
        room: td.deliveryRoom,
        resource: td.resource as "energy",
        source: "tactical" as const,
        sourceRef: td.squadId,
        requested: td.amount,
        priority: td.priority as OperationPriority,
        deadline: ctx.tick + 2000,
        criticality: "high" as const,
        fulfilled: 0,
        remaining: td.amount,
        firstSeen: td.tick,
        timestamp: td.tick,
      });
    }
  }

  // 1c. 收集运力规划输入
  const capacityInputs = collectCapacityInputs(snapshots, ctx.tick);

  // 1d. 执行运力规划
  const capacity = planEmpireCapacity(capacityInputs);

  // 1e. 更新路由缓存
  refreshRouteCache(snapshots, ctx.tick);

  // 1f. 收集威胁评估
  const threats = collectThreats(snapshots);

  // ── 2. 调用纯函数：planLogistics ──
  const plannerInput: PlannerInput = {
    contracts,
    deficits,
    surpluses,
    capacity,
    routeCache,
    threats,
    tick: ctx.tick,
  };

  const plan = planLogistics(plannerInput);

  // ── 2a. 能力闸拒绝计数（BIZ-1）──
  // unsupported 是 planner 的纯 DTO 产物（domain 不触碰 Memory）；这里由系统层
  // 遍历落账到 Memory.kernel.stats.logisticsRejections，使"帝国一直在产生不可执行的
  // 非能量需求"跨部署可见。零判定影响，纯观测。
  for (const item of plan.unsupported ?? []) {
    recordLogisticsRejection(item.resource, `${item.origin}: ${item.reason}`, ctx.tick);
  }

  // ── 3. 收集 Accounting ──
  // 跨 tick Accounting 追踪（阶段 D / BIZ-3 义务视角）：
  //   1. 为 Plan 中的新义务创建 Accounting（键 = demandId，已在册义务只刷新 lastRequestId）
  //   2. 从 Memory 中的 Operation 状态按 demandId 精确调和 delivered/lost
  //   3. 写入 globalCache 供其他系统消费
  const accounting = collectAccountingWithTracking(plan, ctx.tick);
  const accountingSummary = summarizeAccounting(accounting);

  // ── 4. 计算 Logistics Health ──
  // 修复：Health 基于真实 Accounting 数据，不再全为 0。
  const avgLatency = computeAvgLatency();
  const health = computeLogisticsHealth(accounting, plan.requests, avgLatency, ctx.tick);

  // ── 8. 扩缩编决策 ──
  // 【WO-DEAD 已删除】logisticsScaling — 只写不读的观测字段，构建代码已清理。

  // ── 9. 构建 Dashboard ──
  // 【WO-DEAD 已删除】logisticsDashboard — 只写不读的仪表盘字段，构建代码已清理。

  // ── 10. 写入 globalCache 供下游消费 ──
  const g = globalCache();
  g.logisticsPlan = { tick: ctx.tick, plan };
  g.logisticsHealth = health;
  g.logisticsCapacity = { tick: ctx.tick, result: capacity };
  // 修复：暴露 Accounting 到 globalCache 供 Observability 消费。
  g.logisticsAccounting = { tick: ctx.tick, summary: accountingSummary, entries: accounting };

  // ── 11. 控制台输出（观测用，低频不会刷屏） ──
  if (plan.requests.length > 0 || health.level !== "healthy") {
    log.info(
      "logistics-planner",
      `logistics-planner: ${plan.reason}, ` +
        `health=${health.level}(${health.score.toFixed(2)}), ` +
        `delivery=${(health.deliveryRate * 100).toFixed(0)}%, ` +
        `backlog=${health.backlogCount}, ` +
        `capacity_gap=H${capacity.totalHaulerGap}/C${capacity.totalCarrierGap}, ` +
        `accounting=req=${accountingSummary.totalRequested}/del=${accountingSummary.totalDelivered}/lost=${accountingSummary.totalLost}`,
    );
  }
}

// ─── 数据收集辅助函数 ─────────────────────────────────────

/**
 * 收集 Supply Contracts（从 Memory 读取）。
 * Contracts 由 supply-contract-manager（未来模块）或 empire-economy 写入。
 */
function collectContracts(): SupplyContract[] {
  const { snapshots } = openContractLedger(Memory.kernel?.supplyContracts);
  if (snapshots.length === 0) return [];
  // 存的是 serializeContract 的瘦快照（缩写键 i/s/t/r/st/…），领域字段名是 id/sourceRoom/status/…：
  // 过去这里直接 `as SupplyContract[]`，于是 `contract.status === undefined` ⇒ isContractActive 恒假
  // ⇒ 每条合同都被读成"不存在"，整个跨房供给机制静默失效。
  // 线上实证：contract:W37S58:W38S56:energy 自 83316316 起存活 16,300 拍，`td=0`、`li` 从未出现，
  // 而同期幼房在能量低谷里饿着 builders（本仓那轮 bootstrap 停摆的供能侧根因之一）。
  //
  // 第二道 filter 是新接活路径的安全闸：派生请求的 endpoint 两端都写死 type:"storage"，
  // 而合同常在目标还是幼房（storage 要 RCL4）时签发。今天唯一那条合同的 target 正是 W38S56（RCL3，
  // 无 storage）⇒ 反序列化修好后它**仍然不发单**，等幼房到 RCL4 才真正生效 —— 这道闸保证"接对"
  // 而不是"提前生成永远投递不到的请求"（那会让 carrier 白跑、把刚接活的路径又耗成降级）。
  return snapshots
    .map(deserializeContract)
    .filter(c => contractEndpointsHaveStorage(c, room => Game.rooms[room]?.storage !== undefined));
}

/**
 * 收集每房的运力规划输入。
 * 从 RoomSnapshot + Game.creeps 提取：
 *   - productionRate（source 数 × 10 e/tick/source 近似）
 *   - consumptionRate（fillTargets 缺口近似）
 *   - roundTripTicks（从 layout 或经验值估算）
 *   - haulerCapacity（从 body 计算）
 *   - currentHaulerCount / currentCarrierCount（从 Game.creeps 计数）
 */
function collectCapacityInputs(
  snapshots: readonly RoomSnapshot[],
  _tick: number,
): RoomCapacityInput[] {
  const result: RoomCapacityInput[] = [];

  // 全房 creep 按 home 分桶 — 消费共享快照总线。
  const haulersByRoom = new Map<string, CreepRef[]>();
  const carriersByRoom = new Map<string, CreepRef[]>();
  for (const ref of getCreepRefs()) {
    if (ref.spawning) continue;
    const home = ref.home;
    if (!home) continue;
    const role = ref.role;
    if (role === "hauler") {
      let arr = haulersByRoom.get(home);
      if (!arr) {
        arr = [];
        haulersByRoom.set(home, arr);
      }
      arr.push(ref);
    } else if (role === "carrier") {
      let arr = carriersByRoom.get(home);
      if (!arr) {
        arr = [];
        carriersByRoom.set(home, arr);
      }
      arr.push(ref);
    }
  }

  for (const snap of snapshots) {
    // 生产率近似：每 source 10 e/tick（Screeps 标准 source 产出 3000/300 = 10 e/tick）
    const productionRate = snap.sources.length * 10;

    // 消费率近似：fillTargets 缺口总量 / 100（粗略估算）
    let consumptionRate = 0;
    for (const ft of snap.fillTargets) {
      const deficit =
        ft.store.getCapacity(RESOURCE_ENERGY) - ft.store.getUsedCapacity(RESOURCE_ENERGY);
      consumptionRate += deficit / 100;
    }

    // 往返时间：本地搬运约 20 tick（经验值，可由 layout 距离校准）
    const localRoundTripTicks = 20;

    // 跨房往返：从 RoomMemory.intel.pathCost 估算，无则 0
    const crossRoomRoundTripTicks = 0; // 本房运力规划不含跨房

    // hauler 运力：从 body 计算
    const haulers = haulersByRoom.get(snap.roomName) ?? [];
    const haulerCapacity =
      haulers.length > 0
        ? haulers[0]!.body.filter(p => p.type === CARRY).length * CARRY_CAPACITY
        : 100; // 默认 2 CARRY body

    result.push({
      room: snap.roomName,
      productionRate,
      consumptionRate,
      localRoundTripTicks,
      crossRoomRoundTripTicks,
      haulerCapacity,
      currentHaulerCount: haulers.length,
      currentCarrierCount: (carriersByRoom.get(snap.roomName) ?? []).length,
    });
  }

  return result;
}

/**
 * 刷新路由缓存：从 Game.map.describeExits 重建已知房间对的路由。
 * 仅对有 terminal 或有远矿/跨房 Operation 的房间对建路由。
 */
function refreshRouteCache(_snapshots: readonly RoomSnapshot[], tick: number): void {
  // 清理过期路由（TTL 与 agenda-manager 路由缓存共用 CONFIG.logistics.routeCacheTtl）
  const expired = routeCache.sweep(tick, CONFIG.logistics.routeCacheTtl);
  if (expired.length > 0) {
    // 静默清理 — 低频运行不刷屏
  }

  // 为有跨房需求的对建路由
  const networkSnapshot = globalCache().networkSnapshot;
  if (!networkSnapshot) return;

  // 从 SupplyNode / DemandNode 对提取需要路由的房间对
  const supplyRooms = new Set(networkSnapshot.supplyNodes.map(n => n.room));
  const demandRooms = new Set(networkSnapshot.demandNodes.map(n => n.room));

  for (const from of supplyRooms) {
    for (const to of demandRooms) {
      if (from === to) continue;
      if (!routeCache.needsReeval(from, to, 0, 0, 100, tick)) continue;

      // 从 Game.map 估算路由
      const linearDist = estimateLinearDistance(from, to);
      if (linearDist < 0) continue; // 无法计算

      const route = createRoute(
        from,
        to,
        linearDist,
        linearDist * 50, // 估算单程 tick（50 tick/room）
        linearDist * 100, // 估算成本（100 energy/room）
        tick,
        [],
      );
      routeCache.set(route);
    }
  }
}

/**
 * 估算两房间的线性距离。
 * 使用 Game.map.getRoomLinearDistance（如果可用）。
 */
function estimateLinearDistance(from: string, to: string): number {
  try {
    return Game.map.getRoomLinearDistance(from, to) ?? -1;
  } catch {
    return -1;
  }
}

/**
 * 收集威胁评估：从 RoomSnapshot.threatCreeps 推导每房威胁等级。
 */
function collectThreats(snapshots: readonly RoomSnapshot[]): Map<string, number> {
  const threats = new Map<string, number>();
  for (const snap of snapshots) {
    const hostileCount = snap.threatCreeps.length;
    const threat = hostileCount > 0 ? Math.min(1, hostileCount / 5) : 0;
    threats.set(snap.roomName, threat);
  }
  return threats;
}

/**
 * 跨 tick Accounting 追踪（阶段 D / BIZ-3：义务视角）。

 * 逻辑：
 *   1. 为 Plan 中的新义务创建 Accounting（键 = demandId）；已在册义务只刷新
 *      lastRequestId（显示用途）—— 会计数字不随请求重生而重置
 *   2. 从 Memory 中的 Operation 状态按 demandId 精确调和 delivered/lost
 *   3. 清理已完成的 Accounting 条目（防止无限增长）
 *   4. 返回当前 Plan 覆盖的义务条目（同一 demandId 的多个请求视图去重后只返回一条，
 *      避免健康度分母按视图重复计数）
 */
function collectAccountingWithTracking(plan: TransportPlan, tick: number): TransportAccounting[] {
  // 本周期在册义务集合：cleanup 用它判定"不再活跃"，避免读 globalCache 里
  // 上一轮写入的 logisticsPlan（滞后一轮会让"本轮刚把 remaining 清零"的条目被误删）。
  const currentDemandIds = new Set(plan.requests.map(r => r.demandId));

  // 1. 为新义务创建初始 Accounting / 已在册义务刷新 lastRequestId
  for (const req of plan.requests) {
    const existing = accountingByDemandId.get(req.demandId);
    if (!existing) {
      accountingByDemandId.set(
        req.demandId,
        createAccounting(req.demandId, req.amount, req.requestId, tick),
      );
    } else {
      accountingByDemandId.set(req.demandId, { ...existing, lastRequestId: req.requestId });
    }
  }

  // 2. 从 Operation 状态调和 delivered/lost（按 demandId 精确归属）
  syncAccountingFromOperations(tick);

  // 3. 清理已完成的条目（delivered + lost >= requested 且不在本周期 Plan 中）
  cleanupCompletedAccounting(currentDemandIds);

  // 4. 返回 Plan 覆盖的义务条目（按 demandId 去重）
  const seen = new Set<string>();
  const entries: TransportAccounting[] = [];
  for (const req of plan.requests) {
    if (seen.has(req.demandId)) continue;
    seen.add(req.demandId);
    const acc = accountingByDemandId.get(req.demandId);
    if (acc) entries.push(acc);
  }
  return entries;
}

/**
 * 从 Memory 中的 Operation 状态调和 delivered/lost 到 Accounting
 * （阶段 D / BIZ-3：按 demandId 精确归属，替代旧三元组匹配）。
 *
 * 绑定语义（义务视角）：
 *   - op.demandId 存在 → 精确取该键条目应用增量；条目缺失 ⇒ 该交付义务当前不在册
 *     （不在本周期 Plan 内 / heap 重启后未重建）→ 计 orphanDeliveries 并跳过，
 *     不凭空建账；
 *   - op.demandId 缺失（阶段 D 部署前的存量 Operation）→ 计 legacyOperations 并
 *     跳过 —— 不按 (source, target, resource) 三元组猜绑（方案 D.4：无法归属
 *     进入 orphan/legacy 指标，不猜绑到新需求）。
 *
 * delta 语义（每 op 游标增量，条目级 appliedByOp/appliedLostByOp 游标）：
 *   op.deliveredAmount 是该 Operation 的累计交付计数器；每同步周期对每个
 *   supply op 补差 delta = op 累计 − 该 op 已应用游标，仅正增量入账并推进游标
 *   —— 多个 Operation 共享同一义务键时账面 delivered = 各 op 增量之和，先后
 *   累计交付不再因取 max 而少计。同一 op 的累计计数器只入账一次（重复同步/
 *   重试/重载均不双计），op 累计量回退不产生负增量。lost 同构：终态
 *   （failed/cancelled）op 的未交付部分按同键每 op 游标调和，终态 op 每周期
 *   重现不会重复累加。
 *   heap 重启归零后条目（含游标）归零，重放按 Operation 累计量幂等重建
 *   （迁移只允许幂等重跑）。
 */
function syncAccountingFromOperations(tick: number): void {
  const operations = loadOperations();
  let orphanDeliveries = 0;
  let legacyOperations = 0;

  for (const op of operations) {
    // 只处理 supply 类型的 Operation（跨房调拨）
    if (op.type !== "supply") continue;

    // 部署前存量：无义务身份，不猜绑（方案 D.4）
    if (op.demandId === undefined) {
      legacyOperations++;
      continue;
    }

    // 义务不在册：不凭空建账，只留观测痕迹
    const acc = accountingByDemandId.get(op.demandId);
    if (!acc) {
      orphanDeliveries++;
      continue;
    }

    // 同步 delivered（每 op 游标：仅该 op 的新增量入账，多 op 共享键时各计各的）
    accountingByDemandId.set(op.demandId, recordOperationDelivery(acc, op.id, op.deliveredAmount));

    // 同步 lost（Operation 进入失败/取消终态时，未交付部分按同键每 op 游标调和）
    if (op.status === "failed" || op.status === "cancelled") {
      // 交付调和可能返回新条目对象，损失调和须基于 map 中最新条目
      const current = accountingByDemandId.get(op.demandId)!;
      const lostTotal = Math.max(0, op.requestedAmount - op.deliveredAmount);
      accountingByDemandId.set(op.demandId, recordOperationLoss(current, op.id, lostTotal));
    }
  }

  // 观测落账（与 recordLogisticsRejection 同风格）：有 orphan/legacy 才写 Memory，
  // 口径 = 每次同步周期（~100t）遇到一条计一次（op 存续期间重复计入，数字 = 频次×规模）。
  if (orphanDeliveries > 0 || legacyOperations > 0) {
    recordOperationAccounting(orphanDeliveries, legacyOperations, tick);
  }
}

/**
 * 从 Memory 读取 Operations（与 agenda-manager 的 loadOperations 同口径）。
 * 修复：原先读 global.__operations（从未被写入），改为读 Memory.kernel.agendas。
 */
function loadOperations(): import("../../domain/operation/agenda-item").OperationContext[] {
  const stored = Memory.kernel?.agendas;
  if (!stored || !Array.isArray(stored)) return [];
  return stored as unknown as import("../../domain/operation/agenda-item").OperationContext[];
}

/**
 * 清理已完成的 Accounting 条目（防止 Map 无限增长）。
 * 完成条件：delivered + lost >= requested（remaining=0）且不在本周期 Plan 中。
 */
function cleanupCompletedAccounting(currentDemandIds: ReadonlySet<string>): void {
  for (const [demandId, acc] of accountingByDemandId) {
    // 如果不在本周期 Plan 中且已完成/失败，清理
    if (!currentDemandIds.has(demandId) && acc.remaining <= 0) {
      accountingByDemandId.delete(demandId);
    }
  }

  // 安全上限：最多保留 200 条 Accounting（防止异常情况下的无限增长）
  if (accountingByDemandId.size > 200) {
    // 删除最早创建的条目（按 demandId 排序，旧的先删）
    const sorted = [...accountingByDemandId.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const toRemove = sorted.slice(0, accountingByDemandId.size - 200);
    for (const [id] of toRemove) {
      accountingByDemandId.delete(id);
    }
  }
}

/**
 * 计算平均延迟（从 logistics 系统写入 heap 的跨房样本环）。
 * 旧实现恒返回 0，导致 logisticsHealth 的 congested 分支永远不可达。
 */
function computeAvgLatency(): number {
  return averageLatency(globalCache().logisticsLatencyRing ?? []);
}

/**
 * 收集 hauler 运力信息（供 Dashboard）。
 */
