/** BIZ-2 阶段 C 验证 — 需求显式聚合替代 room|resource last-write-wins。
 *
 * 背景（改造前缺陷）：
 *   WarPlan 与 TacticalSupplyDemand 会叠加到基础物流缺口；旧实现 demandIndex 按
 *   room/resource last-write-wins（先写来源被静默覆盖），ad-hoc 再对原始 deficits
 *   逐条全额下单（同一业务需求重复下单）。
 *
 * 修复（阶段 C）：
 *   - src/domain/operation/demand-aggregation.ts：aggregateDemandNodes 按
 *     (room, resource) 把多来源合并为一个交付义务（数量求和、priority 取最小、
 *     deadline 取最早、sources 保留全部来源清单）；
 *   - src/domain/logistics/planner.ts：planLogistics 先聚合再建索引与 ad-hoc 派单 ——
 *     合同派单消耗聚合后的共享额度，ad-hoc 只出单条全额请求；
 *   - 生产者补身份：registry/war/tactical 节点带 source + sourceRef，
 *     业务 ID 由 demandNodeId 生成（规划重跑稳定）。
 *
 * 本文件验证修复后的正向行为（原复现断言已在阶段 C 翻转）。
 */
import { describe, expect, it } from "vitest";
import { createActiveSupplyContract } from "../../../src/domain/economy/supply-contract";
import { planLogistics, type PlannerInput } from "../../../src/domain/logistics/planner";
import { RouteCache } from "../../../src/domain/logistics/route-cache";
import { createRoute } from "../../../src/domain/logistics/route";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import { aggregateDemandNodes } from "../../../src/domain/operation/demand-aggregation";
import type { DemandNode } from "../../../src/domain/operation/demand-node";

const TICK = 1000;

function supply(room: string, available: number, safety: number): SupplyNode {
  return {
    room,
    resource: "energy",
    available,
    reserved: 0,
    safety,
    transferable: Math.max(0, available - safety),
    priority: 2,
    health: 0.8,
    capacity: 100000,
    timestamp: TICK,
  };
}

/** registry 基础缺口（生产中由 buildDemandNodes 产出，source=registry）。 */
function demand(room: string, remaining: number): DemandNode {
  return {
    room,
    resource: "energy",
    source: "registry",
    requested: remaining,
    priority: 2,
    deadline: TICK + 2000,
    criticality: "normal",
    fulfilled: 0,
    remaining,
    firstSeen: TICK,
    timestamp: TICK,
  };
}

/** WarPlan 预置需求（生产中由 warLogisticsDemand 适配注入：priority=1 / criticality=high / source=war / sourceRef=作战目标房）。 */
function warPlanDemand(room: string, remaining: number): DemandNode {
  return {
    ...demand(room, remaining),
    source: "war",
    sourceRef: "W3N2",
    priority: 1,
    criticality: "high",
  };
}

function input(overrides: Partial<PlannerInput>): PlannerInput {
  return {
    contracts: [],
    deficits: [],
    surpluses: [],
    capacity: {
      rooms: [],
      totalRequiredHaulers: 0,
      totalRequiredCarriers: 0,
      totalHaulerGap: 0,
      totalCarrierGap: 0,
      empireUtilization: 0,
    },
    routeCache: new RouteCache(),
    threats: new Map(),
    tick: TICK,
    ...overrides,
  };
}

/** 预置 W1N1→W2N1 可用路由（ad-hoc 派单路径必须命中可用 route 才会出单）。 */
function routeCacheWithW1N1ToW2N1(): RouteCache {
  const cache = new RouteCache();
  cache.set(createRoute("W1N1", "W2N1", 2, 100, 200, TICK, []));
  return cache;
}

describe("BIZ-2 阶段 C — 需求显式聚合", () => {
  it("同一 (room, resource) 两条来源需求：聚合后合同派单消耗共享需求额度（300+500=800）", () => {
    // 注入顺序与 runLogisticsPlanning 一致：基础缺口先进、WarPlan 预置后进。
    const baseDeficit = demand("W2N1", 300);
    const warDeficit = warPlanDemand("W2N1", 500);

    // cycleAmount = 10 × 100t = 1000 ≥ 300 + 500，供给充足
    // ⇒ 请求量只受聚合后 demandLeft（= 800）约束。
    const contract = createActiveSupplyContract("W1N1", "W2N1", "energy", 10, 5000, 2, TICK);
    const plan = planLogistics(
      input({
        contracts: [contract],
        surpluses: [supply("W1N1", 100000, 5000)],
        deficits: [baseDeficit, warDeficit],
      }),
    );

    const contractReqs = plan.requests.filter(r => r.origin === contract.id);
    expect(contractReqs).toHaveLength(1);

    // 聚合语义：base 300 + war 500 合并为一个交付义务，合同对共享 remaining=800 派单
    // （旧 last-write-wins 行为是只剩 war 的 500、base 的 300 被覆盖丢失）。
    expect(contractReqs[0]?.amount).toBe(800);
  });

  it("同一 (room, resource) 两条来源需求：ad-hoc 聚合为单条全额请求（800），不再重复下单", () => {
    const baseDeficit = demand("W2N1", 300);
    const warDeficit = warPlanDemand("W2N1", 500);

    const plan = planLogistics(
      input({
        contracts: [],
        surpluses: [supply("W1N1", 100000, 5000)],
        deficits: [baseDeficit, warDeficit],
        routeCache: routeCacheWithW1N1ToW2N1(),
      }),
    );

    const adhocReqs = plan.requests.filter(r => r.origin === "deficit-adhoc");

    // 聚合语义：两条来源合并为一条交付义务，ad-hoc 只对它出一次单
    // （旧行为是 [500, 300] 两条同目标请求，同一份业务需求被重复下单）。
    expect(adhocReqs).toHaveLength(1);
    const adhocReq = adhocReqs[0];
    if (!adhocReq) throw new Error("ad-hoc request should exist");
    expect(adhocReq.amount).toBe(800);
    expect(adhocReq.source.room === "W1N1" && adhocReq.destination.room === "W2N1").toBe(true);

    // 聚合节点保留全部来源清单（registry + war），原因可追溯。
    const [merged] = aggregateDemandNodes([baseDeficit, warDeficit]);
    if (!merged) throw new Error("merged demand node should exist");
    expect(merged.sources).toEqual([{ source: "registry" }, { source: "war", ref: "W3N2" }]);
    // 聚合后代表来源取最高优先级（war > registry）。
    expect(merged.source).toBe("war");
    expect(merged.priority).toBe(1); // min(2, 1)
  });
});
