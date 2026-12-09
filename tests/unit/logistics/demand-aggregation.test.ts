/** 阶段 C（BIZ-2 / BIZ-8）— 需求身份、聚合与战术补给语义的单元验证。
 *
 * 覆盖面：
 *   1. 聚合器 aggregateDemandNodes：同键合并各字段规则 / 不同 room|resource 不合并 /
 *      空列表与单节点直通 / sources 来源清单与代表来源选取
 *   2. demandNodeId：规划重跑稳定（同输入同 ID）、不同业务输入不同 ID
 *   3. planner 集成：聚合后合同派单消耗共享额度、ad-hoc 对同键多来源只出单条请求
 *   4. tactical 语义：detectSupplyDemand 产出 deliveryRoom = sponsor 储备（非前线交付）
 */
import { describe, expect, it } from "vitest";
import { createActiveSupplyContract } from "../../../src/domain/economy/supply-contract";
import { planLogistics, type PlannerInput } from "../../../src/domain/logistics/planner";
import { RouteCache } from "../../../src/domain/logistics/route-cache";
import { createRoute } from "../../../src/domain/logistics/route";
import type { SupplyNode } from "../../../src/domain/operation/supply-node";
import { aggregateDemandNodes } from "../../../src/domain/operation/demand-aggregation";
import { demandNodeId, type DemandNode } from "../../../src/domain/operation/demand-node";
import type { ResourceType } from "../../../src/domain/operation/agenda-item";
import { detectSupplyDemand } from "../../../src/systems/military/tactical-runtime-system";
import type { SquadPlan } from "../../../src/domain/tactical";
import { must } from "../../support/assertions";

const TICK = 1000;

// ─── 测试数据构造 ──────────────────────────────────────────

/** 构造 DemandNode，缺省为 registry 来源（未覆盖的字段用中性默认值）。 */
function demandNode(
  overrides: Partial<DemandNode> & Pick<DemandNode, "room" | "remaining">,
): DemandNode {
  return {
    resource: "energy",
    source: "registry",
    requested: overrides.remaining,
    priority: 2,
    deadline: TICK + 2000,
    criticality: "normal",
    fulfilled: 0,
    firstSeen: TICK,
    timestamp: TICK,
    ...overrides,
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

/** 构造最小 SquadPlan：detectSupplyDemand 只读 squadId/operationId/members[].boosted，
 *  其余编队字段不影响该路径，故以最小成员集 + 断言宽化构造。 */
function squadWithBoosted(boosted: boolean): SquadPlan {
  return {
    squadId: "squad-1",
    operationId: "op-1",
    members: [
      {
        name: "attacker-1",
        role: "attacker",
        pos: 0,
        room: "W1N1",
        hits: 100,
        hitsMax: 100,
        boosted,
      },
    ],
  } as unknown as SquadPlan;
}

/** 构造最小 warPlan（覆盖 KernelMemory["warPlan"] 的必填字段）。 */
function warPlanOf(phase: "build" | "advance") {
  return {
    targetRoom: "W5N5",
    sponsor: "W1N1",
    squadSize: 2,
    since: TICK,
    towersSeen: 2,
    phase,
  };
}

// ─── 1. 聚合器 ─────────────────────────────────────────────

describe("aggregateDemandNodes — 同键多来源合并", () => {
  it("同 (room, resource) 两条来源合并：数量求和、priority 取最小、deadline/firstSeen 取最早、timestamp 取最晚、criticality 取最重", () => {
    const base = demandNode({
      room: "W2N1",
      remaining: 300,
      priority: 2,
      deadline: TICK + 1000,
      firstSeen: TICK - 100,
      timestamp: TICK,
      criticality: "normal",
    });
    const war = demandNode({
      room: "W2N1",
      remaining: 500,
      requested: 500,
      source: "war",
      sourceRef: "W5N5",
      priority: 1,
      deadline: TICK + 3000,
      firstSeen: TICK,
      timestamp: TICK + 100,
      criticality: "high",
    });

    const merged = must(aggregateDemandNodes([base, war])[0], "两来源合并节点");

    expect(merged.room).toBe("W2N1");
    expect(merged.requested).toBe(800);
    expect(merged.fulfilled).toBe(0);
    expect(merged.remaining).toBe(800);
    expect(merged.priority).toBe(1); // min(2, 1)，0 最高
    expect(merged.deadline).toBe(TICK + 1000); // 最早
    expect(merged.criticality).toBe("high"); // 最重
    expect(merged.firstSeen).toBe(TICK - 100); // 最早
    expect(merged.timestamp).toBe(TICK + 100); // 最晚
  });

  it("合并节点保留全部来源清单，代表来源取最高优先级（tactical > war > registry）", () => {
    const base = demandNode({ room: "W2N1", remaining: 300 });
    const squadA = demandNode({
      room: "W2N1",
      remaining: 200,
      source: "tactical",
      sourceRef: "squad-A",
    });
    const squadB = demandNode({
      room: "W2N1",
      remaining: 100,
      source: "tactical",
      sourceRef: "squad-B",
    });

    const merged = must(aggregateDemandNodes([base, squadA, squadB])[0], "三来源合并节点");

    // sources 按输入顺序保留全部原因
    expect(merged.sources).toEqual([
      { source: "registry" },
      { source: "tactical", ref: "squad-A" },
      { source: "tactical", ref: "squad-B" },
    ]);
    // 代表来源 = 组内最高优先级来源的首个出现（tactical 优先于 registry）
    expect(merged.source).toBe("tactical");
    expect(merged.sourceRef).toBe("squad-A");
    expect(merged.remaining).toBe(600);
  });

  it("不同 room 的节点不合并", () => {
    const a = demandNode({ room: "W2N1", remaining: 300 });
    const b = demandNode({ room: "W4N4", remaining: 200 });

    const out = aggregateDemandNodes([a, b]);

    expect(out).toHaveLength(2);
    expect(out.map(n => n.room).sort()).toEqual(["W2N1", "W4N4"]);
  });

  it("同 room 不同 resource 的节点不合并", () => {
    const energy = demandNode({ room: "W2N1", remaining: 300, resource: "energy" as ResourceType });
    const power = demandNode({ room: "W2N1", remaining: 50, resource: "power" as ResourceType });

    const out = aggregateDemandNodes([energy, power]);

    expect(out).toHaveLength(2);
    expect(out.map(n => n.resource).sort()).toEqual(["energy", "power"]);
  });

  it("空列表返回空数组", () => {
    expect(aggregateDemandNodes([])).toEqual([]);
  });

  it("单节点输入原样直通（同一引用，不复制不聚合）", () => {
    const node = demandNode({ room: "W2N1", remaining: 300, sourceRef: undefined });

    const out = aggregateDemandNodes([node]);

    expect(out).toHaveLength(1);
    expect(out[0]).toBe(node);
  });
});

// ─── 2. demandNodeId 稳定性 ────────────────────────────────

describe("demandNodeId — 规划重跑稳定", () => {
  it("相同输入两次调用得到相同 ID（不含 tick/序号）", () => {
    const a = demandNodeId({ room: "W2N1", resource: "energy" });
    const b = demandNodeId({ room: "W2N1", resource: "energy" });

    expect(a).toBe(b);
    expect(a).toBe("demand:W2N1:energy");
  });

  it("来源变化不改变 ID：同一 (room, resource) 在 war 来源与 registry 来源下是同一交付义务（阶段 D：身份与元数据分离）", () => {
    // war 需求消失后聚合代表来源从 war 翻回 registry —— source 只是元数据，
    // 不参与身份；否则同一义务的会计身份会被来源翻转撕裂。
    const war = demandNode({ room: "W2N1", remaining: 500, source: "war", sourceRef: "W5N5" });
    const registry = demandNode({ room: "W2N1", remaining: 300 });
    const tactical = demandNode({
      room: "W2N1",
      remaining: 100,
      source: "tactical",
      sourceRef: "squad-1",
    });

    expect(demandNodeId(war)).toBe(demandNodeId(registry));
    expect(demandNodeId(tactical)).toBe(demandNodeId(registry));
  });

  it("不同 room / 不同 resource 产生不同 ID", () => {
    const base = demandNodeId({ room: "W2N1", resource: "energy" });

    expect(demandNodeId({ room: "W4N4", resource: "energy" })).not.toBe(base);
    expect(demandNodeId({ room: "W2N1", resource: "power" as ResourceType })).not.toBe(base);
  });
});

// ─── 3. planner 集成 ───────────────────────────────────────

describe("planLogistics — 聚合后的派单语义", () => {
  it("合同派单消耗共享需求额度：两条同目标合同依次扣减聚合 remaining（500+300，不超额 800）", () => {
    // 聚合需求：registry 300 + war 500 = 800（W2N1|energy）
    const deficits = [
      demandNode({ room: "W2N1", remaining: 300 }),
      demandNode({
        room: "W2N1",
        remaining: 500,
        source: "war",
        sourceRef: "W5N5",
        priority: 1,
        criticality: "high",
      }),
    ];

    // 两条合同源房不同（合同 ID 由 source|target|resource 决定），周期量各 500
    const contractA = createActiveSupplyContract("W1N1", "W2N1", "energy", 5, 5000, 2, TICK);
    const contractB = createActiveSupplyContract("W3N3", "W2N1", "energy", 5, 5000, 2, TICK);

    const plan = planLogistics(
      input({
        contracts: [contractA, contractB],
        surpluses: [supply("W1N1", 100000, 5000), supply("W3N3", 100000, 5000)],
        deficits,
      }),
    );

    const reqA = plan.requests.filter(r => r.origin === contractA.id);
    const reqB = plan.requests.filter(r => r.origin === contractB.id);
    const reqAFirst = must(reqA[0], "合同 A 请求");
    const reqBFirst = must(reqB[0], "合同 B 请求");

    expect(reqA).toHaveLength(1);
    expect(reqAFirst.amount).toBe(500); // min(500, demandLeft=800)
    expect(reqB).toHaveLength(1);
    expect(reqBFirst.amount).toBe(300); // min(500, demandLeft=800-500=300)
    // 共享额度合计不越过聚合缺口
    expect(reqAFirst.amount + reqBFirst.amount).toBe(800);
  });

  it("ad-hoc 对同键多来源只产出单条全额请求（300+500 合并为 800）", () => {
    const routeCache = new RouteCache();
    routeCache.set(createRoute("W1N1", "W2N1", 2, 100, 200, TICK, []));

    const plan = planLogistics(
      input({
        surpluses: [supply("W1N1", 100000, 5000)],
        deficits: [
          demandNode({ room: "W2N1", remaining: 300 }),
          demandNode({
            room: "W2N1",
            remaining: 500,
            source: "war",
            sourceRef: "W5N5",
            priority: 1,
            criticality: "high",
          }),
        ],
        routeCache,
      }),
    );

    const adhocReqs = plan.requests.filter(r => r.origin === "deficit-adhoc");
    const adhoc = must(adhocReqs[0], "ad-hoc 请求");

    expect(adhocReqs).toHaveLength(1);
    expect(adhoc.amount).toBe(800);
    expect(adhoc.destination.room).toBe("W2N1");
    expect(adhoc.priority).toBe(1); // 聚合取最急来源的优先级
  });
});

// ─── 4. tactical 补给语义（deliveryRoom = sponsor 储备，非前线交付）───────

describe("detectSupplyDemand — 补给送达房语义", () => {
  it("advance 相位且编队含 boosted 成员：产出 deliveryRoom = warPlan.sponsor（sponsor 储备，非前线交付）", () => {
    const result = detectSupplyDemand(squadWithBoosted(true), warPlanOf("advance"), TICK);
    const supplyDemand = must(result, "advance 相位补给需求");

    expect(result).not.toBeNull();
    expect(supplyDemand.deliveryRoom).toBe("W1N1"); // sponsor 储备
    expect(supplyDemand.deliveryRoom).not.toBe("W5N5"); // 不是前线目标房
    expect(supplyDemand.resource).toBe("energy");
    expect(supplyDemand.amount).toBe(200); // 1 名 boosted 成员 × 200
    expect(supplyDemand.squadId).toBe("squad-1");
  });

  it("build 相位（编队在 home）不产出补给需求", () => {
    const result = detectSupplyDemand(squadWithBoosted(true), warPlanOf("build"), TICK);

    expect(result).toBeNull();
  });

  it("advance 相位但无 boosted 成员：无额外补给需求", () => {
    const result = detectSupplyDemand(squadWithBoosted(false), warPlanOf("advance"), TICK);

    expect(result).toBeNull();
  });
});
