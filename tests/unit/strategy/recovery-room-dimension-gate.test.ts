/**
 * 房间能力门（GLOBAL_ROOM 死循环修复）的行为锁定。
 *
 * 缺陷背景（私服 2.7 万 tick 实证）：empire-health 的物流/网络/健康维度失败节点不带
 * 房名 → 优先级层按构造补 GLOBAL_ROOM → executor 对需房动作显式拒签 → retryable
 * 冷却 → 重试 → 再拒，死循环且永不及 terminal 告警面（读码确认烧穿也记在 retryable 键下）。
 *
 * 修复策略（用户批复）：A（限信号源自带房名归因的维度）+ B（按**动作能力**拦截），
 * 不做 C（执行器不替帝国选房）。本文件锁定四件事：
 *   1. 能力矩阵 —— requiresRoom 全集，与 executor 的 6 个 GLOBAL_ROOM 拒签分支
 *      一一对应（terminal_trade 的契约是显式空操作**成功**，不在表内）；
 *   2. 过滤门 —— 无房的需房动作在规划层被拦截并记 structural_no_room 观测，
 *      全局动作（expansion_pause/cpu_conserve）与带房动作照常通过；
 *   3. 归因唯一性 —— network/spawn 选房"唯一且有证据"，并列或无数据不猜房名；
 *   4. terminal 分键 —— 状态首次转移到 terminal 时记一次 type:terminal，
 *      重复转移/重复扫描不加数；retryable 原因读数保持不变。
 *
 * 覆盖边界（同 recovery-rejection-tally 的坦白）：系统级接线（empire-health 的
 * 调用点、executor 的跳过分支数量）没有系统夹具，用源码形状锁钉住，语义复核
 * 留给线上读数（旧 *:retryable 键冻结、*:structural_no_room 显形）。
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GLOBAL_ROOM,
  REQUIRES_ROOM_DIMENSION,
  requiresRoomDimension,
  type RecoveryAction,
  type RecoveryActionType,
} from "../../../src/domain/strategy/recovery-priority";
import { filterRequiresRoomActions } from "../../../src/domain/strategy/recovery-lifecycle";
import type { RecoveryActionRecord } from "../../../src/domain/strategy/recovery-lifecycle";
import { recordRecoveryRejection } from "../../../src/kernel/memory";
import { computeNetworkHealth } from "../../../src/domain/operation/network-health";
import type { NetworkSnapshot } from "../../../src/domain/operation/network-snapshot";
import type { DemandNode } from "../../../src/domain/operation/demand-node";
import { pickUniqueMaxStarvationRoom } from "../../../src/systems/empire/empire-health-system";
import { recordTerminalTransitionOnce } from "../../../src/systems/room/recovery-execution-system";
import { resetGlobals } from "../../support/factories";

const TICK = 8_640_000;
const G = () => globalThis as any;

function tally(): Record<string, { count: number; lastAt: number; lastReason: string }> {
  return G().Memory.kernel.stats.recoveryRejections;
}

function makeAction(type: RecoveryActionType, room: string): RecoveryAction {
  return {
    id: `recovery:test:${type}:${room}`,
    type,
    targetFailureId: `failure:test:${TICK}`,
    domain: "energy",
    room,
    priority: 50,
    estimatedCost: 100,
    estimatedBenefit: 50,
    roi: 0.5,
    urgent: false,
    estimatedRecoveryTime: 100,
    description: "test action",
    recommendation: "test",
  };
}

beforeEach(() => {
  resetGlobals();
  G().Memory.kernel = { stats: {} };
});

// ─── 1. 能力矩阵 ───────────────────────────────────────────

describe("能力矩阵（requiresRoomDimension，与 executor 契约一一对应）", () => {
  it("6 个需房类型 → true（executor 对 GLOBAL_ROOM 拒签的那一族）", () => {
    const requiresRoom: RecoveryActionType[] = [
      "spawn_recovery",
      "logistics_fix",
      "energy_redirect",
      "population_rebuild",
      "development_resume",
      "defense_response",
    ];
    for (const t of requiresRoom) {
      expect(requiresRoomDimension(t), `${t} 需要房间维度`).toBe(true);
    }
  });

  it("6 个不需房类型 → false（executor 契约：无房也可安全执行）", () => {
    // terminal_trade 对 GLOBAL_ROOM 是显式空操作成功（procurement:no-room），
    // remote_stall 的房间来自 targetFailureId，cpu_conserve 只记建议，
    // expansion_pause 无条件成功，manual_intervention/auto_resolve 是终态 ack。
    const roomFree: RecoveryActionType[] = [
      "terminal_trade",
      "remote_stall",
      "cpu_conserve",
      "expansion_pause",
      "manual_intervention",
      "auto_resolve",
    ];
    for (const t of roomFree) {
      expect(requiresRoomDimension(t), `${t} 不需要房间维度`).toBe(false);
    }
  });

  it("能力表恰好 6 项（新增动作类型漏登记时此断言红——防绕过规则）", () => {
    expect(REQUIRES_ROOM_DIMENSION.size).toBe(6);
  });
});

// ─── 2. 过滤门（B：按动作能力拦截，纯函数；观测写入在系统层接线）──────

describe("过滤门 filterRequiresRoomActions（纯函数）", () => {
  it("无房 + 需房类型 → 拦进 blocked，不进 kept", () => {
    const gate = filterRequiresRoomActions([makeAction("energy_redirect", GLOBAL_ROOM)]);

    expect(gate.kept).toEqual([]);
    expect(gate.blocked.map(a => a.type)).toEqual(["energy_redirect"]);
    // 纯函数：不触碰 Memory（观测写入在系统层，见下方 structural_no_room 键语义 + 接线锁）
    expect(G().Memory.kernel.stats).toEqual({});
  });

  it("带房 + 需房类型 → 照常通过", () => {
    const gate = filterRequiresRoomActions([makeAction("energy_redirect", "W5N8")]);

    expect(gate.kept).toHaveLength(1);
    expect(gate.blocked).toEqual([]);
  });

  it("无房 + 全局动作（expansion_pause / cpu_conserve）→ 照常通过", () => {
    const gate = filterRequiresRoomActions([
      makeAction("expansion_pause", GLOBAL_ROOM),
      makeAction("cpu_conserve", GLOBAL_ROOM),
    ]);

    expect(gate.kept).toHaveLength(2);
    expect(gate.blocked).toEqual([]);
  });

  it("混合批次：只拦无房需房动作，kept 原序保留", () => {
    const gate = filterRequiresRoomActions([
      makeAction("expansion_pause", GLOBAL_ROOM),
      makeAction("population_rebuild", GLOBAL_ROOM),
      makeAction("energy_redirect", "W5N8"),
      makeAction("defense_response", GLOBAL_ROOM),
    ]);

    expect(gate.kept.map(a => a.type)).toEqual(["expansion_pause", "energy_redirect"]);
    expect(gate.blocked.map(a => a.type)).toEqual(["population_rebuild", "defense_response"]);
  });
});

describe("structural_no_room 观测键语义（empire-health 接线写入的形状）", () => {
  it("拦截留痕记 structural_no_room，与 classifyFailure 产物（retryable）分键", () => {
    // 系统（empire-health）对 gate.blocked 逐条调用记录器 —— 键形状在此锁定
    recordRecoveryRejection("energy_redirect", "structural_no_room", "no room dimension: f1", TICK);

    expect(tally()["energy_redirect:structural_no_room"]).toEqual({
      count: 1,
      lastAt: TICK,
      lastReason: "no room dimension: f1",
    });
    expect(tally()["energy_redirect:retryable"]).toBeUndefined();
  });
});

// ─── 3. 归因唯一性（A：唯一且有证据，否则不猜）────────────

describe("network worstDemandRoom 归因（computeNetworkHealth 纯计算）", () => {
  function demand(
    room: string,
    criticality: DemandNode["criticality"],
    remaining: number,
  ): DemandNode {
    return {
      room,
      resource: "energy",
      requested: remaining,
      priority: 0,
      deadline: TICK + 100,
      criticality,
      fulfilled: 0,
      remaining,
      firstSeen: TICK - 10,
      timestamp: TICK,
    };
  }

  function snapshot(nodes: DemandNode[]): NetworkSnapshot {
    return {
      tick: TICK,
      supplyNodes: [],
      demandNodes: nodes,
      reservationCount: 0,
      activeOperationCount: 0,
      allocationPlans: [],
      totalSupply: 0,
      totalDemand: nodes.reduce((s, n) => s + n.requested, 0),
      totalRemaining: nodes.reduce((s, n) => s + n.remaining, 0),
      totalFulfilled: 0,
      gap: nodes.reduce((s, n) => s + n.remaining, 0),
    } as NetworkSnapshot;
  }

  it("唯一 critical 最大 remaining → 该房（正常路径）", () => {
    const r = computeNetworkHealth(
      snapshot([demand("W4N1", "critical", 500), demand("W4N2", "critical", 900)]),
      [],
      TICK,
    );
    expect(r.worstDemandRoom).toBe("W4N2");
  });

  it("并列最大 remaining → undefined（无唯一证据，不猜房名）", () => {
    const r = computeNetworkHealth(
      snapshot([demand("W4N1", "critical", 900), demand("W4N2", "critical", 900)]),
      [],
      TICK,
    );
    expect(r.worstDemandRoom).toBeUndefined();
  });

  it("无 critical 候选 / 空节点 → undefined；非 critical 不参与", () => {
    expect(
      computeNetworkHealth(snapshot([demand("W4N1", "high", 900)]), [], TICK).worstDemandRoom,
    ).toBeUndefined();
    expect(computeNetworkHealth(snapshot([]), [], TICK).worstDemandRoom).toBeUndefined();
    // critical 但已满足（remaining=0）不参与
    expect(
      computeNetworkHealth(snapshot([demand("W4N1", "critical", 0)]), [], TICK).worstDemandRoom,
    ).toBeUndefined();
  });
});

describe("spawn 最差房归因 pickUniqueMaxStarvationRoom", () => {
  it("唯一最高 starvation 房 → 该房（正常路径）", () => {
    expect(
      pickUniqueMaxStarvationRoom([
        { room: "W4N1", count: 3 },
        { room: "W4N2", count: 7 },
      ]),
    ).toBe("W4N2");
  });

  it("并列最高 → undefined；全零 / 空表 → undefined", () => {
    expect(
      pickUniqueMaxStarvationRoom([
        { room: "W4N1", count: 5 },
        { room: "W4N2", count: 5 },
      ]),
    ).toBeUndefined();
    expect(pickUniqueMaxStarvationRoom([{ room: "W4N1", count: 0 }])).toBeUndefined();
    expect(pickUniqueMaxStarvationRoom([])).toBeUndefined();
  });
});

// ─── 4. terminal 分键（首次转移记一次）────────────────────

describe("terminal 转移计数 recordTerminalTransitionOnce", () => {
  const TYPE = "energy_redirect" as RecoveryAction["type"];

  function record(
    state: RecoveryActionRecord["state"],
    terminalCountedAt?: number,
  ): RecoveryActionRecord {
    return {
      actionId: "a1",
      failureId: "f1",
      correlationId: "c1",
      type: TYPE,
      domain: "energy",
      room: "W5N8",
      state,
      attempts: 3,
      maxAttempts: 3,
      submittedAt: TICK - 100,
      updatedAt: TICK,
      terminalCountedAt,
    };
  }

  it("retryable 失败 → 不写 terminal 键（原因读数保持原样）", () => {
    const rec = record("retryable");
    recordTerminalTransitionOnce(rec, "verification: no improvement", TICK);
    // 未写计数时表按 ??= 惰性创建 —— 可能整体缺表
    expect((tally() ?? {})[`${TYPE}:terminal`]).toBeUndefined();
  });

  it("首次转到 terminal → 记一次 type:terminal 并打上已计标记", () => {
    // 调用时序：markFailed 产出 terminal 态记录之后（转移点后调用）
    const rec = record("terminal");
    recordTerminalTransitionOnce(rec, "attempts exhausted", TICK);

    expect(rec.terminalCountedAt).toBe(TICK);
    expect(tally()[`${TYPE}:terminal`]).toEqual({
      count: 1,
      lastAt: TICK,
      lastReason: "attempts exhausted",
    });
  });

  it("重复扫描已计数的 terminal 记录 → 不再加数（幂等）", () => {
    const rec = record("terminal", TICK - 50);
    recordTerminalTransitionOnce(rec, "again", TICK);
    recordTerminalTransitionOnce(rec, "again2", TICK + 1);

    expect((tally() ?? {})[`${TYPE}:terminal`]).toBeUndefined();
  });

  it("同一记录两次调用（无预标记）→ 只计首次", () => {
    const rec = record("terminal");
    recordTerminalTransitionOnce(rec, "first", TICK);
    recordTerminalTransitionOnce(rec, "second", TICK + 1);

    expect(tally()[`${TYPE}:terminal`]).toMatchObject({ count: 1, lastAt: TICK });
  });
});

// ─── 5. 接线锁（源码形状）─────────────────────────────────

describe("接线（源码形状锁）", () => {
  const empireSource = readFileSync("src/systems/empire/empire-health-system.ts", "utf8");
  const execSource = readFileSync("src/systems/room/recovery-execution-system.ts", "utf8");

  it("empire-health：过滤门包住 prioritizeRecovery（动作生成面拦截）", () => {
    expect(empireSource).toMatch(
      /const\s+\w+\s*=\s*filterRequiresRoomActions\(\s*prioritizeRecovery\(/,
    );
    expect(empireSource).toContain("structural_no_room");
  });

  it("empire-health：三路归因接线存在（bottleneckRoom / worstDemandRoom+双校验 / starvation）", () => {
    expect(empireSource).toContain("bottleneckRoom");
    expect(empireSource).toContain("worstDemandRoom");
    // 双校验：storage 存在且无存活 distributor 才归因（防次生 retryable 循环）
    expect(empireSource).toMatch(/storage[^.\n]*distributor|distributor[^.\n]*storage/s);
    expect(empireSource).toContain("pickUniqueMaxStarvationRoom");
  });

  it("executor：7 个 GLOBAL_ROOM 安全跳过分支原样保留（纵深防御不可删）", () => {
    const occurrences = execSource.split("action has no room dimension (GLOBAL_ROOM)").length - 1;
    expect(occurrences).toBe(7);
  });

  it("executor：recordRecoveryRejection 只剩 2 个调用点（拒签分类 + terminal 转移），定义已搬至 lifecycle", () => {
    const parenOccurrences = execSource.split("recordRecoveryRejection(").length - 1;
    expect(parenOccurrences).toBe(2);
    expect(execSource).toContain("recordTerminalTransitionOnce");
    expect(execSource).toMatch(/export\s*\{[^}]*recordRecoveryRejection[^}]*\}\s*from/);
  });
});
