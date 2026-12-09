/**
 * FailureNode.cause（语义化根因身份）→ RecoveryAction.rootCause 的接线行为锁定。
 *
 * 背景：幂等键四段 `domain:type:room[:rootCause]` 上线时，empire 路径的动作不填
 * rootCause（FailureNode 当时没有稳定语义 cause 字段）——键退化为三段，同房间
 * 同类型不同根因的动作互相遮蔽，第二个根因的恢复永不发生。本文件锁定补全后的
 * 四件事：
 *   1. cause 生产纪律 —— empire-health 各失败生产点的 cause 稳定（同输入两次构造
 *      同串）且无 tick/动态量泄漏（幂等键身份判据必须跨周期同串）；
 *   2. 键语义 —— 同房同类型不同 cause → 不同键互不遮蔽；cause 缺失 → 退化旧三段键；
 *   3. 传播保真 —— 传播图与根因检测不丢 cause（当前传播函数只建边不造派生节点，
 *      派生聚合的继承契约见 FailureNode.cause 的 JSDoc）；
 *   4. 消费链接线 —— 经系统 run() 全链后，RecoveryAction.rootCause === 来源
 *      FailureNode.cause（仅 cause 存在时填写）。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildFailureGraph,
  findRootCauses,
  type FailureNode,
} from "../../../src/domain/strategy/failure-propagation";
import {
  computeRecoveryPriority,
  GLOBAL_ROOM,
  type RecoveryAction,
} from "../../../src/domain/strategy/recovery-priority";
import { recoveryIdempotencyKey } from "../../../src/domain/strategy/recovery-lifecycle";
import {
  attachFailureRootCauses,
  collectActiveFailures,
  empireHealthSystem,
} from "../../../src/systems/empire/empire-health-system";
import type {
  EmpireHealthResult,
  HealthDimensionScore,
} from "../../../src/domain/strategy/empire-health";
import { globalCache, type GlobalCache } from "../../../src/kernel/global-cache";
import { mockRoomStateCtx, mockSnapshot, resetGlobals } from "../../support/factories";
import { must } from "../../support/assertions";
import type { LogisticsHealthResult } from "../../../src/domain/logistics/logistics-health";
import type { NetworkHealthResult } from "../../../src/domain/operation/network-health";

const TICK = 8_640_000;

/** 全局缓存访问器 — 与生产入口同一类型口径（替代 `(globalThis as any)`）。 */
const g = (): GlobalCache => globalCache();

/** 构造一个处于临界/降级的健康维度评分。 */
function dim(name: string, level: "critical" | "degraded"): HealthDimensionScore {
  return {
    name,
    level,
    score: level === "critical" ? 0.2 : 0.45,
    evidence: `${name} test evidence`,
  };
}

/** 构造最小健康评估结果（collectActiveFailures 只消费 dimensions 字段）。 */
function healthResult(dimensions: HealthDimensionScore[]): EmpireHealthResult {
  return {
    level: "critical",
    score: 0.2,
    dimensions,
    worstDimension: dimensions[0]?.name ?? "",
    bottleneck: dimensions[0]?.name ?? "",
    recovering: false,
    evidence: "test",
    tick: TICK,
  };
}

/** 构造一个带默认形状的失败节点。 */
function node(overrides: Partial<FailureNode> = {}): FailureNode {
  return {
    id: `failure:energy:W1N1:${TICK}`,
    domain: "energy",
    severity: "critical",
    room: "W1N1",
    description: "energy health is critical",
    detectedAt: TICK,
    ...overrides,
  };
}

/** 走真实生产链：单节点 → 优先级动作 → rootCause 接线。 */
function actionFor(failure: FailureNode): RecoveryAction {
  const action = computeRecoveryPriority(failure, true, null, new Map(), TICK);
  if (!action) throw new Error("冷却表为空时动作不应为 null");
  return must(attachFailureRootCauses([action], [failure])[0], "rootCause 接线后的动作");
}

beforeEach(() => {
  resetGlobals();
  const cache = g();
  delete cache.empireHealth;
  delete cache.failureGraph;
  delete cache.recoveryActions;
  delete cache.recoveryCooldowns;
  delete cache.structuralNoRoomStreak;
  delete cache.__healthHistory;
  delete cache.__postureHistory;
  delete cache.__netFlowHistory;
  delete cache.__reserveHistory;
  delete cache.__populationHistory;
  delete cache.__failureCountHistory;
  delete cache.__consecutiveStableTicks;
});

// ─── 1. cause 生产纪律 ─────────────────────────────────────

describe("cause 生产纪律（empire-health 各失败生产点）", () => {
  it("维度生产点：同输入跨 tick 两次构造 → cause 同串（身份稳定），id/detectedAt 随 tick 变化", () => {
    const dims = [dim("energy", "critical"), dim("cpu", "degraded"), dim("threat", "critical")];
    const first = collectActiveFailures(g(), mockRoomStateCtx([], TICK), healthResult(dims));
    const second = collectActiveFailures(g(), mockRoomStateCtx([], TICK + 500), healthResult(dims));

    const identity = (failures: FailureNode[]) =>
      failures.map(f => `${f.domain}:${f.cause}`).sort();
    expect(identity(second)).toEqual(identity(first));
    expect(identity(first)).toEqual([
      "cpu:cpu-degradation",
      "energy:energy-poverty",
      "threat:hostile-pressure",
    ]);
    // 对照：id / detectedAt 是动态量，跨 tick 必须不同（证明比较的不是恒等对象）
    expect(second.map(f => f.id)).not.toEqual(first.map(f => f.id));
  });

  it("铺满全部生产点：每个节点的 cause 均存在且不含 tick/动态量形态（纯小写连字符串）", () => {
    Memory.rooms.W1N1 = {
      colonyState: "recovery",
      controllerProgressChangedAt: TICK - 20_000, // 停摆 20000t > 阈值 → development 生产点触发
    } as unknown as RoomMemory;
    g().logisticsHealth = {
      level: "degraded",
      message: "hauler shortage",
      bottleneckRoom: "W1N1",
    } as unknown as LogisticsHealthResult;
    g().networkHealth = {
      level: "degraded",
      message: "demand gap",
    } as unknown as NetworkHealthResult;

    const allDimensions = [
      "energy",
      "mineral",
      "logistics",
      "network",
      "colony",
      "threat",
      "spawn",
      "cpu",
    ];
    const failures = collectActiveFailures(
      g(),
      mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK),
      healthResult(allDimensions.map(n => dim(n, "critical"))),
    );

    // 8 维度 + colony 恢复态 + development 停摆 + logistics/network 补充 = 12 个生产点
    expect(failures.length).toBe(12);
    for (const f of failures) {
      expect(f.cause, `${f.id} 缺 cause`).toBeDefined();
      // tick 形态 = 数字段；身份串禁止任何数字成分（同根因跨周期必须同串）
      expect(f.cause).toMatch(/^[a-z]+(-[a-z]+)*$/);
    }
  });

  it("房间级与补充生产点的 cause 与代码已有语义对齐", () => {
    Memory.rooms.W1N1 = {
      colonyState: "recovery",
      controllerProgressChangedAt: TICK - 20_000,
    } as unknown as RoomMemory;
    g().logisticsHealth = {
      level: "degraded",
      message: "hauler shortage",
      bottleneckRoom: "W1N1",
    } as unknown as LogisticsHealthResult;
    g().networkHealth = {
      level: "degraded",
      message: "demand gap",
    } as unknown as NetworkHealthResult;

    const failures = collectActiveFailures(
      g(),
      mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK),
      healthResult([]),
    );

    const roomColony = failures.filter(f => f.id.startsWith("failure:colony:W1N1:"));
    expect(roomColony).toHaveLength(1);
    expect(must(roomColony[0], "colony 房间级失败节点").cause).toBe("population-collapse");

    const development = failures.filter(f => f.domain === "development");
    expect(development).toHaveLength(1);
    expect(must(development[0], "development 失败节点").cause).toBe("development-stall");

    // 维度环 + 补充段各产一个 logistics 节点，同根因同串（靠 room/id 其余段区分）
    const failuresWithDims = collectActiveFailures(
      g(),
      mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK),
      healthResult([dim("logistics", "degraded"), dim("network", "degraded")]),
    );
    const logistics = failuresWithDims.filter(f => f.domain === "logistics");
    expect(logistics).toHaveLength(2);
    expect(logistics.map(f => f.cause)).toEqual(["logistics-bottleneck", "logistics-bottleneck"]);

    const network = failuresWithDims.filter(f => f.domain === "network");
    expect(network).toHaveLength(2);
    expect(network.map(f => f.cause)).toEqual(["network-imbalance", "network-imbalance"]);
  });
});

// ─── 2. 幂等键四段（empire 路径）────────────────────────────

describe("幂等键四段（empire 路径经 rootCause 接线）", () => {
  it("同房同类型不同 cause → 不同键（互不遮蔽）", () => {
    const poverty = actionFor(node({ cause: "energy-poverty" }));
    const hostile = actionFor(
      node({ id: `failure:energy:W1N1:${TICK + 100}`, cause: "hostile-pressure" }),
    );
    expect(recoveryIdempotencyKey(poverty)).toBe("energy:energy_redirect:W1N1:energy-poverty");
    expect(recoveryIdempotencyKey(hostile)).toBe("energy:energy_redirect:W1N1:hostile-pressure");
    expect(recoveryIdempotencyKey(poverty)).not.toBe(recoveryIdempotencyKey(hostile));
  });

  it("同根因重放（不同 tick 重采样）→ 同键幂等", () => {
    const first = actionFor(node({ cause: "energy-poverty" }));
    const replay = actionFor(
      node({ id: `failure:energy:W1N1:${TICK + 300}`, cause: "energy-poverty" }),
    );
    expect(first.id).not.toBe(replay.id);
    expect(recoveryIdempotencyKey(replay)).toBe(recoveryIdempotencyKey(first));
  });

  it("cause 缺失 → 动作不填 rootCause，键退化旧三段（未接线生产者行为不变）", () => {
    const plain = actionFor(node());
    expect(plain.rootCause).toBeUndefined();
    expect(recoveryIdempotencyKey(plain)).toBe("energy:energy_redirect:W1N1");
  });
});

// ─── 3. 传播保真 ───────────────────────────────────────────

describe("传播分析的 cause 保真", () => {
  it("buildFailureGraph 保留源节点 cause；findRootCauses 返回的根因节点携带 cause", () => {
    const root = node({ id: "failure:energy:W1N1:1", cause: "energy-poverty" });
    const symptom = node({
      id: "failure:network:2",
      domain: "network",
      room: undefined,
      description: "network health is degraded",
    });
    const graph = buildFailureGraph([root, symptom], TICK);

    // energy → network 传播规则存在：根因节点在图里，cause 原样保留
    expect(graph.nodes.find(n => n.id === root.id)?.cause).toBe("energy-poverty");
    expect(graph.edges.some(e => e.from === root.id && e.to === symptom.id)).toBe(true);

    const roots = findRootCauses(graph);
    expect(roots.map(r => r.id)).toEqual([root.id]);
    expect(must(roots[0], "根因节点").cause).toBe("energy-poverty");
  });
});

// ─── 4. empire-health 全链集成 ──────────────────────────────

describe("empire-health 全链集成（run → RecoveryAction.rootCause）", () => {
  it("colony 恢复态：population_rebuild 动作 rootCause === failure.cause，幂等键四段生效", () => {
    Memory.rooms.W1N1 = { colonyState: "recovery" } as unknown as RoomMemory;

    empireHealthSystem.run(mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK));

    const actions = must(g().recoveryActions, "recoveryActions");
    const rebuild = must(
      actions.find(a => a.type === "population_rebuild" && a.room === "W1N1"),
      "population_rebuild 动作",
    );
    expect(rebuild).toBeDefined();
    expect(rebuild.rootCause).toBe("population-collapse");
    expect(recoveryIdempotencyKey(rebuild)).toBe(
      "colony:population_rebuild:W1N1:population-collapse",
    );

    // 来源失败节点携带同一身份；维度级 colony 节点（无房）已被能力门拦在提交面之外
    const graph = must(g().failureGraph, "failureGraph");
    const source = graph.nodes.find((n: FailureNode) => n.id === rebuild.targetFailureId);
    expect(source?.cause).toBe("population-collapse");
    expect(
      actions.find(a => a.type === "population_rebuild" && a.room === GLOBAL_ROOM),
    ).toBeUndefined();
  });

  it("development 停摆：development_resume 动作带 development-stall 根因", () => {
    Memory.rooms.W1N1 = { controllerProgressChangedAt: TICK - 20_000 } as unknown as RoomMemory;

    empireHealthSystem.run(mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK));

    const actions = g().recoveryActions as RecoveryAction[];
    const resume = actions.find(a => a.type === "development_resume");
    expect(resume).toBeDefined();
    expect(resume?.room).toBe("W1N1");
    expect(resume?.rootCause).toBe("development-stall");
    if (!resume) throw new Error("缺少 development_resume 动作");
    expect(recoveryIdempotencyKey(resume)).toBe(
      "development:development_resume:W1N1:development-stall",
    );
  });

  it("多病灶周期：提交面上每条动作的 rootCause 与其来源失败节点 cause 逐条一致", () => {
    Memory.rooms.W1N1 = {
      colonyState: "recovery",
      controllerProgressChangedAt: TICK - 20_000,
    } as unknown as RoomMemory;
    g().logisticsHealth = {
      level: "degraded",
      message: "hauler shortage",
      bottleneckRoom: "W1N1",
    } as unknown as LogisticsHealthResult;
    g().networkHealth = {
      level: "degraded",
      message: "demand gap",
    } as unknown as NetworkHealthResult;

    empireHealthSystem.run(mockRoomStateCtx([mockSnapshot({ roomName: "W1N1", rcl: 3 })], TICK));

    const actions = g().recoveryActions as RecoveryAction[];
    const graph = g().failureGraph;
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      const source = graph?.nodes.find((n: FailureNode) => n.id === action.targetFailureId);
      expect(source).toBeDefined();
      expect(`${action.type}:${action.rootCause}`).toBe(`${action.type}:${source?.cause}`);
    }
  });
});
