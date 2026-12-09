/** 运输能力边界（BIZ-1 阶段 B）— 能力闸与拒绝落账的单元契约。
 *
 * 覆盖四块：
 *   1. transportCapabilityRejection 纯函数判定（能力声明的单一权威点）；
 *   2. planLogistics 正常路径：能量合同照常派单、unsupported 为空；
 *   3. 能力闸拒绝路径：矿物合同 / 矿物 deficit 显式进 unsupported，
 *      不产出请求、不污染供需额度；
 *   4. kernel.recordLogisticsRejection 持久计数（系统层落账口径）。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  SUPPORTED_TRANSPORT_RESOURCES,
  transportCapabilityRejection,
} from "../../../src/domain/logistics/transport-capability";
import { createActiveSupplyContract } from "../../../src/domain/economy/supply-contract";
import { planLogistics, type PlannerInput } from "../../../src/domain/logistics/planner";
import { RouteCache } from "../../../src/domain/logistics/route-cache";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import type { DemandNode } from "../../../src/domain/operation/demand-node";
import { recordLogisticsRejection } from "../../../src/kernel/memory";
import { resetGlobals } from "../../support/factories";
import { must } from "../../support/assertions";

const TICK = 1000;
/** 非能量基础矿物（领域 ResourceType 联合内的任意非能量成员）。 */
const MINERAL = "U" as const;

/** 本文件注入的全局最小结构视图（Memory.kernel.stats），替代 `(globalThis as any)`。 */
interface TestGlobal {
  Memory: {
    kernel: {
      stats?: {
        logisticsRejections?: Record<string, { count: number; lastAt: number; lastReason: string }>;
      };
    };
  };
}

/** 测试全局访问器 — 以最小结构类型读 Memory.kernel，不再绕过类型检查。 */
function testGlobal(): TestGlobal {
  return globalThis as unknown as TestGlobal;
}

function supplyNode(
  room: string,
  resource: "energy" | typeof MINERAL,
  available: number,
  safety: number,
): SupplyNode {
  return {
    room,
    resource,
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

function demandNode(
  room: string,
  resource: "energy" | typeof MINERAL,
  remaining: number,
): DemandNode {
  return {
    room,
    resource,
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

// ─── 1. 纯函数判定 ────────────────────────────────────────

describe("transportCapabilityRejection — 能力判定纯函数", () => {
  it("能量资源返回 undefined（支持，无拒绝原因）", () => {
    expect(transportCapabilityRejection(RESOURCE_ENERGY)).toBeUndefined();
    expect(transportCapabilityRejection("energy")).toBeUndefined();
  });

  it("非能量矿物返回含资源名与 unsupported 字样的拒绝原因", () => {
    const reason = transportCapabilityRejection(MINERAL);
    expect(reason).toBeDefined();
    expect(reason).toContain(MINERAL);
    expect(reason).toContain("unsupported");
  });

  it("支持集合仅含能量（锁定单一权威口径，防止静默扩集合）", () => {
    expect([...SUPPORTED_TRANSPORT_RESOURCES]).toEqual([RESOURCE_ENERGY]);
  });
});

// ─── 2/3. planLogistics 能力闸集成 ────────────────────────

describe("planLogistics — 能力闸集成", () => {
  it("能量合同正常派单：请求产出、unsupported 为空（正常路径）", () => {
    const contract = createActiveSupplyContract("W1N1", "W3N1", "energy", 10, 5000, 2, TICK);
    const plan = planLogistics(
      input({
        contracts: [contract],
        surpluses: [supplyNode("W1N1", "energy", 10000, 5000)],
        deficits: [demandNode("W3N1", "energy", 1000)],
      }),
    );

    expect(plan.requests).toHaveLength(1);
    expect(must(plan.requests[0], "能量合同请求").resource).toBe("energy");
    // min(合同周期量 1000, demandLeft 1000, supplyLeft 5000)。
    expect(must(plan.requests[0], "能量合同请求").amount).toBe(1000);
    expect(plan.unsupported).toHaveLength(0);
  });

  it("矿物合同被拒：无请求、unsupported 条目字段正确，同源房 energy 合同不受影响（额度不被污染）", () => {
    // 矿物合同先于 energy 合同；若闸门缺失或污染了共享状态，第二条派单会异常。
    const mineralContract = createActiveSupplyContract("W1N1", "W2N1", MINERAL, 10, 5000, 2, TICK);
    const energyContract = createActiveSupplyContract("W1N1", "W3N1", "energy", 10, 5000, 2, TICK);
    const plan = planLogistics(
      input({
        contracts: [mineralContract, energyContract],
        surpluses: [
          supplyNode("W1N1", MINERAL, 10000, 5000),
          supplyNode("W1N1", "energy", 10000, 5000),
        ],
        deficits: [demandNode("W2N1", MINERAL, 1000), demandNode("W3N1", "energy", 1000)],
      }),
    );

    // 矿物：无请求；energy：正常派单（若闸门误伤/污染 claimedSupply，amount 会偏离 1000）。
    expect(plan.requests.filter(r => r.resource === MINERAL)).toHaveLength(0);
    const energyReqs = plan.requests.filter(r => r.resource === "energy");
    expect(energyReqs).toHaveLength(1);
    expect(must(energyReqs[0], "energy 合同请求").amount).toBe(1000);

    // unsupported 含矿物合同 + 矿物 deficit 两条拒绝（ad-hoc 闸对同资源缺口独立落账），
    // 无任何 energy 条目 —— energy 路径完全不受影响。
    const unsupported = must(plan.unsupported, "unsupported 列表");
    const mineralEntries = unsupported.filter(u => u.resource === MINERAL);
    expect(mineralEntries).toHaveLength(2);
    const contractEntry = must(
      mineralEntries.find(u => u.origin === mineralContract.id),
      "矿物合同拒绝条目",
    );
    const adhocEntry = must(
      mineralEntries.find(u => u.origin === "deficit-adhoc"),
      "ad-hoc 拒绝条目",
    );
    expect(contractEntry).toBeDefined();
    expect(contractEntry.amount).toBe(1000);
    expect(contractEntry.reason).toContain(MINERAL);
    expect(adhocEntry).toBeDefined();
    expect(adhocEntry.amount).toBe(1000);
    expect(unsupported.every(u => u.resource === MINERAL)).toBe(true);
  });

  it("矿物 deficit 的 ad-hoc 请求被拒：无请求、origin=deficit-adhoc、amount=remaining", () => {
    const plan = planLogistics(
      input({
        deficits: [demandNode("W2N1", MINERAL, 500)],
        surpluses: [supplyNode("W1N1", MINERAL, 10000, 5000)],
      }),
    );

    expect(plan.requests.filter(r => r.resource === MINERAL)).toHaveLength(0);
    expect(plan.requests).toHaveLength(0);
    const unsupported = must(plan.unsupported, "unsupported 列表");
    expect(unsupported).toHaveLength(1);
    const rejected = must(unsupported[0], "拒绝条目");
    expect(rejected.resource).toBe(MINERAL);
    expect(rejected.origin).toBe("deficit-adhoc");
    expect(rejected.amount).toBe(500);
    expect(rejected.reason).toContain(MINERAL);
  });
});

// ─── 4. kernel 持久计数 ──────────────────────────────────

describe("recordLogisticsRejection — kernel 持久计数", () => {
  beforeEach(() => {
    resetGlobals();
  });

  const stats = () => testGlobal().Memory.kernel.stats;

  it("同资源两次拒绝：count 累计、lastAt/lastReason 取最新一次", () => {
    testGlobal().Memory.kernel = { stats: {} };

    recordLogisticsRejection(MINERAL, "first reason", 100);
    recordLogisticsRejection(MINERAL, "second reason", 250);

    expect(stats()?.logisticsRejections?.[MINERAL]).toEqual({
      count: 2,
      lastAt: 250,
      lastReason: "second reason",
    });
  });

  it("不同资源各自独立计数（key = resource）", () => {
    testGlobal().Memory.kernel = { stats: {} };

    recordLogisticsRejection(MINERAL, "u reason", 100);
    recordLogisticsRejection("Z" as ResourceConstant, "z reason", 200);

    expect(stats()?.logisticsRejections?.[MINERAL]).toEqual({
      count: 1,
      lastAt: 100,
      lastReason: "u reason",
    });
    expect(stats()?.logisticsRejections?.Z).toEqual({
      count: 1,
      lastAt: 200,
      lastReason: "z reason",
    });
  });

  it("reason 超 120 字符被截断（防 Memory 长串）", () => {
    testGlobal().Memory.kernel = { stats: {} };

    const longReason = "x".repeat(300);
    recordLogisticsRejection(MINERAL, longReason, 100);

    expect(
      must(must(stats(), "Memory.kernel.stats").logisticsRejections?.[MINERAL], "U 拒绝条目")
        .lastReason,
    ).toHaveLength(120);
  });

  it("stats 不存在时不抛错、不创建表（前置守卫与 recoveryRejections 同族）", () => {
    testGlobal().Memory.kernel = {};

    expect(() => recordLogisticsRejection(MINERAL, "reason", 100)).not.toThrow();
    expect(stats()).toBeUndefined();
  });
});
