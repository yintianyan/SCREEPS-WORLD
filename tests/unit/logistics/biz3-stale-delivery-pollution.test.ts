/** BIZ-3 正向验证 — 交付按义务归属、一次性入账（阶段 D 已落地）。
 *
 * 审查结论（改造前缺陷）：
 *   旧实现按 (source,target,resource) 三元组匹配所有保留请求 + requestId 每规划周期
 *   重生成 ⇒ 同一笔交付复制进多条请求条目、新需求继承旧交付，污染 LogisticsHealth、
 *   EmpireHealth、战争计划及 Recovery。
 *
 * 阶段 D 修复后的语义（义务视角）：
 *   - TransportRequestV2.demandId = "demand:{room}:{resource}"（交付义务稳定身份），
 *     Operation 创建时固化同一身份；
 *   - 会计条目按 demandId 键控 —— 规划重跑前后产生的多个请求视图是同一义务
 *     的不同视图，共享一条会计；
 *   - syncAccountingFromOperations 按 demandId 精确归属，max-delta 单向调和
 *     ⇒ 一笔交付只计一次。
 *
 * 驱动方式：syncAccountingFromOperations 为模块私有函数，经公开入口
 * runLogisticsPlanning 驱动，通过 globalCache().logisticsAccounting.entries 观察断言。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { runLogisticsPlanning } from "../../../src/systems/room/logistics-planner";
import { globalCache } from "../../../src/kernel/global-cache";
import { mockBudget, mockContext, mockSnapshot, resetGlobals } from "../../support/factories";
import { must } from "../../support/assertions";
import type { NetworkSnapshot } from "../../../src/domain/operation/network-snapshot";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import type { DemandNode } from "../../../src/domain/operation/demand-node";
import type { OperationContext } from "../../../src/domain/operation/agenda-item";

const SOURCE = "W1N1";
const TARGET = "W2N1";
const RESOURCE = "energy";
/** 交付义务稳定身份：demandId 只由 (room, resource) 决定，跨规划周期不变。 */
const DEMAND_ID = `demand:${TARGET}:${RESOURCE}`;
/** 三元组前缀：requestId 格式 "tr:<scope>:<source>:<target>:<resource>:<seq>"。 */
const TRIPLE_PREFIX = `tr:empire:${SOURCE}:${TARGET}:${RESOURCE}:`;

/** 本文件注入的全局最小结构视图（Game/Memory），替代 `(globalThis as any)`。 */
interface TestGlobal {
  Game: { time: number };
  Memory: { kernel: { agendas: OperationContext[] } };
}

/** 测试全局访问器 — 以最小结构类型读写 Game/Memory，不再绕过类型检查。 */
function testGlobal(): TestGlobal {
  return globalThis as unknown as TestGlobal;
}

function supplyNode(transferable: number): SupplyNode {
  return {
    room: SOURCE,
    resource: RESOURCE,
    available: transferable + 20000,
    reserved: 0,
    safety: 20000,
    transferable,
    priority: 2,
    health: 0.8,
    capacity: 100000,
    timestamp: 1000,
  };
}

function demandNode(remaining: number): DemandNode {
  return {
    room: TARGET,
    resource: RESOURCE,
    requested: remaining,
    priority: 2,
    deadline: 3000,
    criticality: "normal",
    fulfilled: 0,
    remaining,
    firstSeen: 1000,
    timestamp: 1000,
  };
}

/** 注入最小供需网络快照（生产中由 agenda-manager 写入 globalCache）。 */
function injectNetworkSnapshot(tick: number): void {
  const snapshot: NetworkSnapshot = {
    tick,
    supplyNodes: [supplyNode(10000)],
    demandNodes: [demandNode(1000)],
    reservationCount: 0,
    activeOperationCount: 0,
    allocationPlans: [],
    totalSupply: 10000,
    totalDemand: 1000,
    totalRemaining: 1000,
    totalFulfilled: 0,
    gap: 0,
  };
  globalCache().networkSnapshot = snapshot;
}

/**
 * 构造一条跨房调拨 Operation（生产中由 agenda-manager 创建时固化 demandId，
 * 交付回执记在 Operation.deliveredAmount 上）。
 */
function supplyOperation(deliveredAmount: number, tick: number): OperationContext {
  return {
    id: `supply:${SOURCE}:${TARGET}:${RESOURCE}`,
    type: "supply",
    status: "running",
    sourceRoom: SOURCE,
    targetRoom: TARGET,
    requestedAmount: 1000,
    deliveredAmount,
    reservedAmount: 0,
    priority: 2,
    resource: RESOURCE,
    demandId: DEMAND_ID,
    deadline: tick + 2000,
    createdAt: tick,
    updatedAt: tick,
    retries: 0,
    maxRetries: 3,
  };
}

describe("BIZ-3 正向 — 交付按义务归属、一次性入账（经 runLogisticsPlanning 公开入口驱动）", () => {
  beforeEach(() => {
    resetGlobals();
    // resetGlobals 不清理 heap 槽位（networkSnapshot/logisticsPlan 等直接挂在
    // globalThis 上），显式删掉 logistics-planner 相关槽位，避免跨用例串味。
    // 模块私有的 accountingByDemandId / RouteCache / 请求序号为 heap 态无法从
    // 外部重置——本文件只用一个 demandId，断言全部基于 demandId 键与动态捕获的
    // requestId，不受影响。
    for (const slot of [
      "networkSnapshot",
      "logisticsPlan",
      "logisticsAccounting",
      "logisticsHealth",
      "logisticsCapacity",
      "logisticsLatencyRing",
    ]) {
      delete (globalThis as unknown as Record<string, unknown>)[slot];
    }
  });

  it("同一交付义务跨周期只保留一条会计条目，100 单位交付只计一次（新旧请求视图是同一义务的两个视图）", () => {
    // ── 周期 1：规划产生首个请求视图 r1（会计 delivered = 0）──
    testGlobal().Game.time = 1000;
    injectNetworkSnapshot(1000);
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    const afterCycle1 = globalCache();
    const r1 = must(afterCycle1.logisticsPlan?.plan.requests[0], "周期 1 请求视图 r1");
    expect(r1.requestId.startsWith(TRIPLE_PREFIX)).toBe(true);
    // 义务身份：requestId 跨周期重生成，demandId 跨周期稳定
    expect(r1.demandId).toBe(DEMAND_ID);
    const acc1 = must(
      afterCycle1.logisticsAccounting?.entries.find(e => e.demandId === DEMAND_ID),
      "周期 1 会计条目",
    );
    expect(acc1.delivered).toBe(0);

    // ── 现实世界发生一次 100 单位交付（回执记在 Operation.deliveredAmount）──
    testGlobal().Memory.kernel.agendas = [supplyOperation(100, 1000)];

    // ── 周期 2：规划重跑，同一义务生成新请求视图 r2（requestId 序号递增）──
    testGlobal().Game.time = 1100;
    injectNetworkSnapshot(1100);
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    const afterCycle2 = globalCache();
    const r2 = must(afterCycle2.logisticsPlan?.plan.requests[0], "周期 2 请求视图 r2");
    // 前置确认：r2 是新请求视图（ID 不同），但与 r1 是同一交付义务。
    expect(r2.requestId).not.toBe(r1.requestId);
    expect(r2.requestId.startsWith(TRIPLE_PREFIX)).toBe(true);
    expect(r2.demandId).toBe(DEMAND_ID);

    // ── 义务视角断言（阶段 D）──
    // entries 只有一条（键 = demandId）：旧实现按三元组把交付复制进 r1/r2 两条
    // 独立条目（各记 100 = 重复计账 200），新实现同一义务共享一条会计。
    const demandEntries = afterCycle2.logisticsAccounting?.entries.filter(
      e => e.demandId === DEMAND_ID,
    );
    expect(demandEntries).toHaveLength(1);

    // 100 只计一次：交付归属到义务本身（r1 在册期间发生），新视图 r2 不再凭空
    // 继承一条独立副本，也不重置会计。
    expect(must(demandEntries?.[0], "义务会计条目").delivered).toBe(100);
    // lastRequestId 刷新为最新请求视图（显示用途），会计数字不随请求重生而重置。
    expect(must(demandEntries?.[0], "义务会计条目").lastRequestId).toBe(r2.requestId);
    // remaining = 1000 - 100 = 900：义务视角下剩余量真实（旧缺陷下新请求条目
    // 被旧交付压掉 100，下游 LogisticsHealth 的 backlog/交付率口径失真）。
    expect(must(demandEntries?.[0], "义务会计条目").remaining).toBe(900);
  });
});
