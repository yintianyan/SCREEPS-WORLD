/** 阶段 D（BIZ-3）— Operation 交付归属与一次性会计的单元验证。
 *
 * 覆盖面：
 *   1. demandNodeId：来源组合变化（war → registry）不改变交付义务身份
 *   2. TransportRequestV2.demandId：合同路径与 ad-hoc 路径均按 (目标房, 资源) 正确派生
 *   3. Operation.demandId：Plan 驱动创建点从请求原样固化（绑定链第一环）
 *   4. syncAccountingFromOperations：单笔交付只计一次 / 增量跨 tick 单调 /
 *      legacy op 计数跳过 / entry 缺失计 orphanDeliveries / lost 按同键应用
 *
 * 驱动方式：syncAccountingFromOperations 为模块私有函数，经公开入口
 * runLogisticsPlanning 驱动；模块私有 accountingByDemandId 是 heap 态无法从外部
 * 重置 —— 各用例使用互不相同的目标房（demandId 键互不重叠），避免跨用例串味。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { runLogisticsPlanning } from "../../../src/systems/room/logistics-planner";
import { agendaManagerSystem } from "../../../src/systems/empire/agenda-manager";
import { globalCache } from "../../../src/kernel/global-cache";
import { mockBudget, mockContext, mockSnapshot, resetGlobals } from "../../support/factories";
import { createActiveSupplyContract } from "../../../src/domain/economy/supply-contract";
import { planLogistics, type PlannerInput } from "../../../src/domain/logistics/planner";
import { RouteCache } from "../../../src/domain/logistics/route-cache";
import { createRoute } from "../../../src/domain/logistics/route";
import { demandNodeId } from "../../../src/domain/operation/demand-node";
import type { DemandNode } from "../../../src/domain/operation/demand-node";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import type { NetworkSnapshot } from "../../../src/domain/operation/network-snapshot";
import type { OperationContext } from "../../../src/domain/operation/agenda-item";
import type { TransportRequestV2 } from "../../../src/domain/logistics/transport-request";

const TICK = 1000;

// ─── 1. demandNodeId：身份与元数据分离 ─────────────────────

describe("demandNodeId — 来源变化不换 ID", () => {
  it("war 来源消失、聚合代表来源翻回 registry 后，同一 (room, resource) 仍是同一交付义务 ID", () => {
    // 场景：war 需求（source=war, ref=作战目标房）叠加在基础缺口上时，聚合节点
    // 的代表来源是 war；war 需求消失后翻回 registry。source 只是元数据，
    // 参与 ID 会把同一义务的会计身份撕裂（阶段 D 前的隐患）。
    const warNode = { room: "W2N1", resource: "energy", source: "war", sourceRef: "W5N5" } as const;
    const registryNode = { room: "W2N1", resource: "energy" } as const;

    expect(demandNodeId(warNode)).toBe(demandNodeId(registryNode));
    expect(demandNodeId(warNode)).toBe("demand:W2N1:energy");
  });
});

// ─── 2. TransportRequestV2.demandId 派生 ───────────────────

/** 构造 DemandNode（registry 来源，中性默认值）。 */
function demandNode(room: string, remaining: number): DemandNode {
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

function input(overrides: Partial<PlannerInput>): PlannerInput {
  return {
    contracts: [],
    deficits: [],
    surpluses: [],
    capacity: { rooms: [], totalHaulerGap: 0, totalCarrierGap: 0 } as any,
    routeCache: new RouteCache(),
    threats: new Map(),
    tick: TICK,
    ...overrides,
  };
}

describe("createRequest — demandId 按 (目标房, 资源) 派生", () => {
  it("合同路径：demandId = demand:{contract.targetRoom}:{resource}，与 requestId 身份分离", () => {
    const contract = createActiveSupplyContract("W1N1", "W5N1", "energy", 5, 5000, 2, TICK);
    const plan = planLogistics(
      input({
        contracts: [contract],
        surpluses: [supply("W1N1", 100000, 5000)],
        deficits: [demandNode("W5N1", 500)],
      }),
    );

    const req = plan.requests.find(r => r.origin === contract.id)!;
    expect(req).toBeDefined();
    expect(req.demandId).toBe("demand:W5N1:energy");
    // 身份分离：requestId 每周期重生成，demandId 稳定
    expect(req.requestId).not.toBe(req.demandId);
    expect(req.requestId.startsWith("tr:empire:W1N1:W5N1:energy:")).toBe(true);
  });

  it("ad-hoc 路径：demandId = demand:{deficit.room}:{resource}（destination.room 即义务目标房）", () => {
    const routeCache = new RouteCache();
    routeCache.set(createRoute("W1N1", "W5N2", 2, 100, 200, TICK, []));

    const plan = planLogistics(
      input({
        surpluses: [supply("W1N1", 100000, 5000)],
        deficits: [demandNode("W5N2", 800)],
        routeCache,
      }),
    );

    const req = plan.requests.find(r => r.origin === "deficit-adhoc")!;
    expect(req).toBeDefined();
    expect(req.destination.room).toBe("W5N2");
    expect(req.demandId).toBe("demand:W5N2:energy");
  });
});

// ─── 3. Plan 驱动 Operation.demandId 固化 ──────────────────

/** agenda-manager 行为级夹具所需的两枚房快照（口径见 agenda-manager-carrier-binding 测试）。 */
function storeStub(used: number, free: number) {
  return {
    getCapacity: () => used + free,
    getUsedCapacity: () => used,
    getFreeCapacity: () => free,
    getFreeTypeSpace: () => free,
    getUsedAmount: () => used,
    getAmount: () => used,
    getUsedTypes: () => ["energy" as any],
    getTypes: () => ["energy" as any],
  };
}

function fixtureSnapshot(roomName: string) {
  return {
    roomName,
    rcl: 8,
    spawns: [{ id: `${roomName}-spawn`, name: `spawn-${roomName}` }],
    sources: [{ id: `${roomName}-s1`, pos: { x: 10, y: 10 }, container: undefined }],
    storage: { my: true, store: storeStub(500000, 400000) },
    terminal: { my: true, store: storeStub(0, 200000) },
    energyAvailable: 8000,
    energyCapacityAvailable: 1200,
    threatCreeps: [],
  } as any;
}

function fixtureCtx(tick: number) {
  return {
    tick,
    budget: { tier: "healthy", isExhausted: () => false, cpuAvailable: 20, used: 5 },
    snapshots: () => [fixtureSnapshot("W0N1"), fixtureSnapshot("W0N2")],
    getSnapshot: (roomName: string) => fixtureSnapshot(roomName),
    ownedRooms: ["W0N1", "W0N2"],
    getRoom: () => undefined,
  } as any;
}

/** 构造带义务身份的 Plan 请求（生产中由 planLogistics/createRequest 产出）。 */
function empireRequest(): TransportRequestV2 {
  return {
    requestId: "tr:empire:W0N1:W0N2:energy:0",
    demandId: "demand:W0N2:energy",
    resource: "energy",
    amount: 1000,
    source: { room: "W0N1", type: "storage" },
    destination: { room: "W0N2", type: "storage" },
    priority: 2,
    scope: "empire",
    deadline: TICK + 2000,
    minBatch: 100,
    maxBatch: 5000,
    status: "pending",
    createdAt: TICK,
    updatedAt: TICK,
    origin: "deficit-adhoc",
  };
}

describe("agenda-manager Plan 驱动创建点 — Operation.demandId 固化", () => {
  beforeEach(() => {
    resetGlobals();
    (globalThis as any).Game.time = TICK;
    // computeRoute 依赖 Game.map.findRoute：返回空路由（hops=0，可达）走 happy path。
    (globalThis as any).Game.map.findRoute = () => [];
    (globalThis as any).Memory.rooms.W0N1 = {
      colonyState: "normal",
      phase: "steady",
      economyPressure: 0,
      storageNearFull: false,
      controllerDowngradeRisk: false,
      claimSecure: false,
      lastHostileAt: 0,
      remoteOps: {},
    };
    (globalThis as any).Memory.rooms.W0N2 = {
      ...(globalThis as any).Memory.rooms.W0N1,
    };
    (globalThis as any).Memory.kernel.agendas = [];
  });

  it("Plan 请求的 demandId 原样固化到新建 supply Operation 并落盘 Memory.kernel.agendas", () => {
    const req = empireRequest();
    globalCache().logisticsPlan = {
      tick: TICK,
      plan: {
        requests: [req],
        assignments: [],
        routes: [],
        estimatedCost: 0,
        estimatedTime: 0,
        risk: 0,
        expectedDelivery: 0,
        plannedAt: TICK,
        reason: "test",
        unsupported: [],
      },
    };

    agendaManagerSystem.run(fixtureCtx(TICK));

    const saved = (globalThis as any).Memory.kernel.agendas as OperationContext[];
    const created = saved.find(op => op.type === "supply");
    expect(created).toBeDefined();
    // 绑定链第一环：TransportRequestV2.demandId → Operation.demandId
    expect(created!.demandId).toBe("demand:W0N2:energy");
    expect(created!.demandId).toBe(req.demandId);
    expect(created!.sourceRoom).toBe("W0N1");
    expect(created!.targetRoom).toBe("W0N2");
  });
});

// ─── 4. syncAccountingFromOperations — 会计归属语义 ────────

// 各用例独占目标房：模块私有 accountingByDemandId（heap 态）跨用例不可重置，
// demandId 键互不重叠即可隔离。
const ROOM_ONCE = "W3N1"; // 单笔交付只计一次 + 增量跨 tick 单调
const ROOM_LEGACY = "W3N2"; // legacy op（无 demandId）
const ROOM_ORPHAN = "W3N3"; // op.demandId 对应条目缺失
const ROOM_LOST = "W3N4"; // lost（failed op）

function injectNetworkSnapshot(demandRooms: string[], tick: number): void {
  const snapshot: NetworkSnapshot = {
    tick,
    supplyNodes: [supply("W1N1", 100000, 5000)],
    demandNodes: demandRooms.map(room => demandNode(room, 1000)),
    reservationCount: 0,
    activeOperationCount: 0,
    allocationPlans: [],
    totalSupply: 100000,
    totalDemand: demandRooms.length * 1000,
    totalRemaining: demandRooms.length * 1000,
    totalFulfilled: 0,
    gap: 0,
  };
  (globalCache() as any).networkSnapshot = snapshot;
}

function supplyOperationFor(
  demandId: string | undefined,
  status: OperationContext["status"],
  deliveredAmount: number,
  tick: number,
): OperationContext {
  const target = demandId?.split(":")[2] ?? "W9N9";
  return {
    id: `supply:W1N1:${target}:energy`,
    type: "supply",
    status,
    sourceRoom: "W1N1",
    targetRoom: target,
    requestedAmount: 1000,
    deliveredAmount,
    reservedAmount: 0,
    priority: 2,
    resource: "energy",
    ...(demandId !== undefined ? { demandId } : {}),
    deadline: tick + 2000,
    createdAt: tick,
    updatedAt: tick,
    retries: 0,
    maxRetries: 3,
  };
}

/** 复位 heap 槽位 + 预置 stats（观测断言需要 Memory.kernel.stats 存在）。 */
function resetPlannerHeap(): void {
  for (const slot of [
    "networkSnapshot",
    "logisticsPlan",
    "logisticsAccounting",
    "logisticsHealth",
    "logisticsCapacity",
    "logisticsLatencyRing",
  ]) {
    delete (globalThis as any)[slot];
  }
  (globalThis as any).Memory.kernel.stats = {};
}

describe("syncAccountingFromOperations — 义务归属与一次性入账", () => {
  beforeEach(() => {
    resetGlobals();
    resetPlannerHeap();
  });

  it("单笔交付只计一次：op.deliveredAmount 不变时重复同步不重复累加（max-delta 幂等）", () => {
    (globalThis as any).Game.time = TICK;
    injectNetworkSnapshot([ROOM_ONCE], TICK);
    (globalThis as any).Memory.kernel.agendas = [
      supplyOperationFor(`demand:${ROOM_ONCE}:energy`, "running", 400, TICK),
    ];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    const entryOf = () =>
      globalCache().logisticsAccounting!.entries.filter(
        e => e.demandId === `demand:${ROOM_ONCE}:energy`,
      );
    expect(entryOf()).toHaveLength(1);
    expect(entryOf()[0]!.delivered).toBe(400);

    // op 累计不变 → 同步重跑不重复入账
    (globalThis as any).Game.time = TICK + 100;
    injectNetworkSnapshot([ROOM_ONCE], TICK + 100);
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));
    expect(entryOf()[0]!.delivered).toBe(400);
    expect(globalCache().logisticsAccounting!.summary.totalDelivered).toBe(400);
  });

  it("增量跨 tick 单调：op 累计从 400→900 时只补记增量 500，账面单调不回退", () => {
    (globalThis as any).Game.time = TICK;
    injectNetworkSnapshot([ROOM_ONCE], TICK);
    const op = supplyOperationFor(`demand:${ROOM_ONCE}:energy`, "running", 400, TICK);
    (globalThis as any).Memory.kernel.agendas = [op];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));
    expect(
      globalCache().logisticsAccounting!.entries.find(
        e => e.demandId === `demand:${ROOM_ONCE}:energy`,
      )!.delivered,
    ).toBe(400);

    // op 累计涨到 900：增量 500 入账
    (globalThis as any).Game.time = TICK + 100;
    injectNetworkSnapshot([ROOM_ONCE], TICK + 100);
    (globalThis as any).Memory.kernel.agendas = [
      supplyOperationFor(`demand:${ROOM_ONCE}:energy`, "running", 900, TICK),
    ];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));
    const entry = globalCache().logisticsAccounting!.entries.find(
      e => e.demandId === `demand:${ROOM_ONCE}:energy`,
    )!;
    expect(entry.delivered).toBe(900);
    expect(entry.remaining).toBe(100);
  });

  it("legacy op（部署前存量，无 demandId）计数并跳过：不猜绑、不凭空入账", () => {
    (globalThis as any).Game.time = TICK;
    injectNetworkSnapshot([ROOM_LEGACY], TICK);
    // 同三元组 (W1N1→W3N2:energy) 的义务在 Plan 中在册，但 op 缺 demandId
    (globalThis as any).Memory.kernel.agendas = [
      supplyOperationFor(undefined, "running", 600, TICK),
    ];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    const entry = globalCache().logisticsAccounting!.entries.find(
      e => e.demandId === `demand:${ROOM_LEGACY}:energy`,
    )!;
    expect(entry).toBeDefined();
    // 方案 D.4：不按 (source, target, resource) 三元组猜绑 —— 600 不入账
    expect(entry.delivered).toBe(0);
    // 观测留痕：legacy 计数 ≥ 1
    const obs = (globalThis as any).Memory.kernel.stats.operationAccounting;
    expect(obs).toBeDefined();
    expect(obs.legacyOperations).toBeGreaterThanOrEqual(1);
    expect(obs.lastAt).toBe(TICK);
  });

  it("op.demandId 对应的会计条目缺失时计 orphanDeliveries 并跳过（不凭空建账）", () => {
    (globalThis as any).Game.time = TICK;
    // W3N3 不进需求清单 → Plan 无该义务 → 条目缺失
    injectNetworkSnapshot([], TICK);
    (globalThis as any).Memory.kernel.agendas = [
      supplyOperationFor(`demand:${ROOM_ORPHAN}:energy`, "running", 500, TICK),
    ];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    // 不凭空建账：entries 中不存在该义务条目
    expect(
      globalCache().logisticsAccounting!.entries.some(
        e => e.demandId === `demand:${ROOM_ORPHAN}:energy`,
      ),
    ).toBe(false);
    const obs = (globalThis as any).Memory.kernel.stats.operationAccounting;
    expect(obs).toBeDefined();
    expect(obs.orphanDeliveries).toBeGreaterThanOrEqual(1);
  });

  it("failed op 的未交付部分按同键记入 lost，且终态 op 重复同步不重复累加", () => {
    (globalThis as any).Game.time = TICK;
    injectNetworkSnapshot([ROOM_LOST], TICK);
    (globalThis as any).Memory.kernel.agendas = [
      supplyOperationFor(`demand:${ROOM_LOST}:energy`, "failed", 300, TICK),
    ];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));

    const demandId = `demand:${ROOM_LOST}:energy`;
    let entry = globalCache().logisticsAccounting!.entries.find(e => e.demandId === demandId)!;
    expect(entry.delivered).toBe(300);
    expect(entry.lost).toBe(700);
    expect(entry.remaining).toBe(0);

    // 终态 op 每周期重现：max-delta 保证 lost 不重复累加
    (globalThis as any).Game.time = TICK + 100;
    injectNetworkSnapshot([ROOM_LOST], TICK + 100);
    (globalThis as any).Memory.kernel.agendas = [supplyOperationFor(demandId, "failed", 300, TICK)];
    runLogisticsPlanning(mockContext(mockSnapshot(), mockBudget()));
    entry = globalCache().logisticsAccounting!.entries.find(e => e.demandId === demandId)!;
    expect(entry.lost).toBe(700);
  });
});
