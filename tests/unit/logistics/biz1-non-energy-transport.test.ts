/** BIZ-1 阶段 B 验证 — 运输能力边界（BIZ-1）落地后的正向契约。
 *
 * 审查结论（改造前缺陷）：
 *   Empire logistics 接受通用 ResourceType 请求，但 carrier 执行器与容量估算
 *   仍以能量搬运为主 → 非能量请求可能产生无效任务、错误车队规模或长期悬挂。
 *
 * 阶段 B 修复（能力闸收口）：
 *   - src/domain/logistics/transport-capability.ts：SUPPORTED_TRANSPORT_RESOURCES
 *     仅含 RESOURCE_ENERGY，transportCapabilityRejection 是能力判定的单一权威点；
 *   - src/domain/logistics/planner.ts planLogistics 两个派单入口在供需索引查找
 *     之前过闸：非能量资源收进 plan.unsupported 并跳过派单 —— 不创建请求、
 *     不占用 claimedSupply/claimedDemand 额度；
 *   - 系统层 logistics-planner 遍历 plan.unsupported 落账 Memory 计数（本文件
 *     不覆盖，见 tests/unit/logistics/transport-capability.test.ts 的 kernel 分支）。
 *
 * Assignment 层零校验为已知纵深缺口（不在本次能力闸收口范围内）。
 */
import { describe, expect, it } from "vitest";
import { createActiveSupplyContract } from "../../../src/domain/economy/supply-contract";
import { planLogistics, type PlannerInput } from "../../../src/domain/logistics/planner";
import { RouteCache } from "../../../src/domain/logistics/route-cache";
import { createRequest } from "../../../src/domain/logistics/transport-request";
import { createAssignment } from "../../../src/domain/logistics/transport-assignment";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import type { DemandNode } from "../../../src/domain/operation/demand-node";

const TICK = 1000;
/**
 * 非能量矿物。任务书建议的 RESOURCE_CATALYZED_GHODIUM_ACID 属化合物，
 * 尚未进入领域 ResourceType 联合（"energy" | MineralConstant），
 * 故按"任意非能量矿物"的口径用基础矿物 U 验证能力闸。
 */
const MINERAL = "U" as const;

function mineralSupply(room: string, available: number, safety: number): SupplyNode {
  return {
    room,
    resource: MINERAL,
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

function mineralDemand(room: string, remaining: number): DemandNode {
  return {
    room,
    resource: MINERAL,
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

describe("BIZ-1 阶段 B — 非能量运输请求被规划层显式拒绝", () => {
  it("矿物合同进入帝国规划：不产出请求，unsupported 拒绝条目字段完整", () => {
    // 矿物合同：rate 10 × 100t = 理论周期量 1000；供给与缺口均充足（闸门与供需无关）。
    const contract = createActiveSupplyContract("W1N1", "W2N1", MINERAL, 10, 5000, 2, TICK);
    const plan = planLogistics(
      input({
        contracts: [contract],
        surpluses: [mineralSupply("W1N1", 100000, 5000)],
        deficits: [mineralDemand("W2N1", 1000)],
      }),
    );

    // 能力闸在派单前拦截：无任何可执行请求（含矿物）。
    expect(plan.requests.filter(r => r.resource === MINERAL)).toHaveLength(0);
    expect(plan.requests).toHaveLength(0);

    // 矿物合同与矿物缺口分别被显式拒绝（合同条目 + ad-hoc 条目，双闸各自落账）。
    expect(plan.unsupported).toHaveLength(2);
    const contractEntry = plan.unsupported?.find(u => u.origin === contract.id);
    const adhocEntry = plan.unsupported?.find(u => u.origin === "deficit-adhoc");
    expect(contractEntry).toBeDefined();
    expect(adhocEntry).toBeDefined();
    if (!contractEntry || !adhocEntry) throw new Error("unsupported entries should exist");

    // 合同条目四字段完整：origin = 合同幂等键；amount = 闸门点可算的合同理论周期量（未夹紧）。
    expect(contractEntry.resource).toBe(MINERAL);
    expect(contractEntry.amount).toBe(1000);
    expect(contractEntry.reason).toContain(MINERAL);
    expect(contractEntry.reason).toContain("unsupported");

    // ad-hoc 条目：origin 固定标识；amount = 缺口 remaining。
    expect(adhocEntry.resource).toBe(MINERAL);
    expect(adhocEntry.amount).toBe(1000);
    expect(adhocEntry.reason).toContain(MINERAL);
  });

  it("执行链契约锁定：Assignment 模型对矿物请求零校验（已知纵深缺口，阶段 B 范围外）", () => {
    // 能力闸在规划层已拦截（见上一条用例），非能量请求不再进入执行链；
    // 但 assignment 领域模型入口本身没有任何资源校验 —— 这是已知纵深缺口
    // （不在本次能力闸收口范围内），本用例锁定该现状不静默漂移。
    const req = createRequest(
      MINERAL,
      1000,
      { room: "W1N1", type: "storage" },
      { room: "W2N1", type: "storage" },
      2,
      "empire",
      TICK + 2000,
      TICK,
      "contract:biz1-repro",
    );
    const assignment = createAssignment(req.requestId, "carrier_1", "carrier", MINERAL, 1000, TICK);

    expect(assignment.requestId).toBe(req.requestId);
    expect(assignment.resource).toBe(MINERAL);
    expect(assignment.assignedAmount).toBe(1000);
    expect(assignment.status).toBe("assigned");
  });
});
