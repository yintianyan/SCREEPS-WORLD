/**
 * Recovery 动作语义闭环 — 阶段 5 验收测试。
 *
 * 立案理由（优化实施方案阶段 5）：
 * - auto_resolve 曾落 `unknown action type` 静默拒绝 —— 实际语义是"计划已自行收摊"，
 *   应落可验证终态（ack），不占恢复预算、不重试。
 * - manual_intervention 曾落 `unknown action type` —— 应为显式终态告警（非重试）。
 * - route_fix 无生产者、无可靠执行 API —— 类型已删除（静态守卫断言）。
 * - tactical 止损信号曾"每 run 清空即失"：生产侧每 run 重置列表 + 消费侧 interval=10，
 *   相位错开即丢失。现为有界队列 + signalId ack（at-least-once），且消费移到
 *   预算门之后（预算不足的 run 不吞信号）。
 * - 战术桥接不再用 `operationId.replace("war-", "")` 猜房名 —— 显式 sponsorRoom/targetRoom。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { recoveryExecutionSystem } from "../../../src/systems/room/recovery-execution-system";
import { globalCache } from "../../../src/kernel/global-cache";
import type { RecoveryActionTable } from "../../../src/domain/strategy/recovery-lifecycle";
import type { TacticalAbortSignal } from "../../../src/domain/tactical/types";
import type { RecoveryAction } from "../../../src/domain/strategy/recovery-priority";
import { mockRoomStateCtx, resetGlobals } from "../../support/factories";

const g = (): any => globalThis as any;

beforeEach(() => {
  resetGlobals();
  g().Memory ??= {};
  g().Memory.kernel = { stats: {} };
  g().Memory.rooms = {};
  g().Game.cpu.bucket = 10000;
  const cache = globalCache() as any;
  delete cache.recoveryActions;
  delete cache.tacticalAbortSignals;
  delete cache.tacticalAbortAckIds;
  delete cache.warAbortSignals;
  delete cache.recoveryActionTable;
});

function action(overrides: Partial<RecoveryAction> = {}): RecoveryAction {
  return {
    id: "test-action",
    type: "population_rebuild",
    targetFailureId: "war-abort:W11N10",
    room: "W11N10",
    domain: "colony",
    priority: 80,
    estimatedCost: 800,
    estimatedBenefit: 60,
    roi: 0.075,
    urgent: true,
    estimatedRecoveryTime: 500,
    description: "test",
    recommendation: "test",
    ...overrides,
  };
}

function tacticalSignal(overrides: Partial<TacticalAbortSignal> = {}): TacticalAbortSignal {
  return {
    signalId: "tac-abort:sq1:1000",
    operationId: "war-W12N10",
    objectiveId: "tac-W12N10-100",
    squadId: "sq1",
    reason: "CASUALTY_EXCEEDED",
    tick: 1000,
    detail: "squad broken",
    evidence: ["casualties"],
    sponsorRoom: "W11N10",
    targetRoom: "W12N10",
    ...overrides,
  };
}

describe("auto_resolve — 已收摊确认（终态 ack）", () => {
  it("auto_resolve 动作直接落 succeeded 终态，不走执行翻译、不重试", () => {
    const cache = globalCache() as any;
    cache.recoveryActions = [action({ type: "auto_resolve" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("colony:auto_resolve:W11N10");
    expect(record).toBeDefined();
    expect(record!.state).toBe("succeeded");
    expect(record!.attempts).toBe(1);
  });
});

describe("manual_intervention — 终态告警", () => {
  it("拒绝理由显式（非 unknown action type），记录落终态且不可重试", () => {
    const cache = globalCache() as any;
    cache.recoveryActions = [action({ type: "manual_intervention" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("colony:manual_intervention:W11N10");
    expect(record).toBeDefined();
    expect(record!.state).toBe("terminal");
    // 拒因进入持久留痕（Memory.kernel.stats.recoveryRejections），不是 unknown
    const rejections = g().Memory.kernel.stats.recoveryRejections;
    const key = Object.keys(rejections).find(k => k.startsWith("manual_intervention:"));
    expect(key).toBeDefined();
    expect(rejections[key!].lastReason).toContain("manual intervention required");
    expect(rejections[key!].lastReason).not.toContain("unknown action type");
  });

  it("终态即升级：escapation 清单进 Memory（用户可读、活过部署），事件环收到 RecoveryEscalation", () => {
    const cache = globalCache() as any;
    cache.recoveryActions = [action({ type: "manual_intervention" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const escalations = g().Memory.kernel.escalations as any[] | undefined;
    expect(escalations).toBeDefined();
    const entry = escalations!.find(
      e => e.actionType === "manual_intervention" && e.room === "W11N10",
    );
    expect(entry).toBeDefined();
    expect(entry!.terminal).toBe(true);
  });
});

describe("route_fix — 已删除类型", () => {
  it("recovery-priority/lifecycle 的有效代码不再引用 route_fix（无生产者的死类型不产生幽灵请求）", () => {
    const stripComments = (src: string): string =>
      src
        .split("\n")
        .filter(l => {
          const t = l.trim();
          return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        })
        .join("\n");
    // 注释里保留"已废弃 route_fix"的说明是有意为之；有效代码（类型联合/
    // Record/switch）不得再引用。
    const priority = stripComments(
      readFileSync(`${process.cwd()}/src/domain/strategy/recovery-priority.ts`, "utf-8"),
    );
    expect(priority).not.toContain("route_fix");
    const lifecycle = stripComments(
      readFileSync(`${process.cwd()}/src/domain/strategy/recovery-lifecycle.ts`, "utf-8"),
    );
    expect(lifecycle).not.toContain("route_fix");
  });
});

describe("warAbortSignals — 单槽 peek/ack 纪律（评审修正 1）", () => {
  function warSignal(): any {
    return {
      tick: 1000,
      reason: "ATTRITION",
      targetRoom: "W12N10",
      sponsor: "W11N10",
      spawned: 5,
      outcome: "failure",
      operationId: "war-W12N10",
    };
  }

  it("战争动作被幂等跳过时信号留槽，等 active 记录完成后下个 run 重试", () => {
    const cache = globalCache() as any;
    // 预置同键的 active 记录（正在执行）→ shouldSubmitAction 拒绝 → 战争条目
    // 被跳过且不 ack：信号留槽，等 active 记录完成后下个 run 重试。
    cache.recoveryActionTable = new Map();
    cache.recoveryActionTable.set("colony:population_rebuild:W11N10", {
      action: action(),
      state: "executing",
      attempts: 1,
      maxAttempts: 2,
      submittedAt: 990,
      updatedAt: 990,
      correlationId: "corr-active",
    });
    // empire 动作填满提交上限（cpu_conserve 仅记日志即成功）——验证 war-first
    // 排序下军事条目先获得处理机会、上限截断只伤到 empire 动作。
    cache.recoveryActions = [
      action({ id: "a1", type: "cpu_conserve", room: "W1N1", targetFailureId: "f1" }),
      action({ id: "a2", type: "cpu_conserve", room: "W2N2", targetFailureId: "f2" }),
      action({ id: "a3", type: "cpu_conserve", room: "W3N3", targetFailureId: "f3" }),
    ];
    cache.warAbortSignals = warSignal();

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    // 幂等跳过 → 不 ack，信号留槽。
    expect(cache.warAbortSignals).toBeDefined();
    expect(cache.warAbortSignals.tick).toBe(1000);
    // 上限确实被 empire 动作用满（3 条 cpu_conserve 记录落 executing）。
    const table = cache.recoveryActionTable as RecoveryActionTable;
    let executingCount = 0;
    for (const record of table.values()) {
      if (record.state === "executing") executingCount++;
    }
    expect(executingCount).toBe(4); // 预置的 active + 3 个 cpu_conserve

    // 清掉本 run 的 cpu_conserve 记录（否则 active 恢复计数顶满预算并发上限，
    // run 2 会在预算门被拒、战争信号又留槽一轮），保留空表观察战争动作落表。
    cache.recoveryActionTable = new Map();
    cache.recoveryActions = [];
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));

    expect(cache.warAbortSignals).toBeUndefined();
    // ATTRITION → population_rebuild，sponsor 房间 W11N10 进入动作维度。
    expect(table.get("colony:population_rebuild:W11N10")).toBeDefined();
  });

  it("active 记录转入 succeeded 后，信号在下个 run 最终清槽（不永久占槽）", () => {
    const cache = globalCache() as any;
    // run 1：预置同键 active 记录 → 幂等跳过 → 信号留槽。
    // （记录只含 shouldSubmitAction 判定所需字段，测试关注状态机分流而非全量字段。）
    const table = new Map<string, unknown>();
    const record = {
      state: "executing",
      attempts: 1,
      maxAttempts: 2,
      updatedAt: 1990, // 靠近 run tick：避免被 cleanupRecoveryTable 的 retention 清掉
    };
    table.set("colony:population_rebuild:W11N10", record);
    cache.recoveryActionTable = table;
    cache.warAbortSignals = { ...warSignal(), tick: 2000 };

    recoveryExecutionSystem.run(mockRoomStateCtx([], 2000));
    expect(cache.warAbortSignals).toBeDefined(); // active → 留槽

    // run 2：验证系统把记录转成 succeeded（模拟 verifyPendingActions 的终态迁移）。
    // 注意写回 cache.recoveryActionTable —— run 1 的 cleanupRecoveryTable 返回了新 Map。
    (cache.recoveryActionTable as Map<string, unknown>).set("colony:population_rebuild:W11N10", {
      ...record,
      state: "succeeded",
      updatedAt: 2005,
    });
    recoveryExecutionSystem.run(mockRoomStateCtx([], 2010));
    // 终态记录 → ack，信号清槽：不永久占用单槽。
    expect(cache.warAbortSignals).toBeUndefined();
  });

  it("已有记录是终态（succeeded）→ 信号当 run 即 ack 清槽", () => {
    const cache = globalCache() as any;
    const table = new Map<string, unknown>();
    table.set("colony:population_rebuild:W11N10", {
      state: "succeeded",
      attempts: 1,
      maxAttempts: 2,
      updatedAt: 2990, // 靠近 run tick：避免被 retention 清掉
    });
    cache.recoveryActionTable = table;
    cache.warAbortSignals = { ...warSignal(), tick: 3000 };

    recoveryExecutionSystem.run(mockRoomStateCtx([], 3000));

    expect(cache.warAbortSignals).toBeUndefined();
  });
});
describe("tactical 止损信号 — 有界队列 + ack", () => {
  it("连续多 run 被提交上限截断 → tactical 信号军事优先，首个 run 即处理不被饿死", () => {
    const cache = globalCache() as any;
    cache.tacticalAbortSignals = [tacticalSignal({ reason: "OBJECTIVE_UNACHIEVABLE" })];
    // 每个 run 都有 3 个必然提交成功的 empire 动作（cpu_conserve 仅记日志）。
    cache.recoveryActions = [
      action({ id: "e1", type: "cpu_conserve", room: "W1N1", targetFailureId: "f1" }),
      action({ id: "e2", type: "cpu_conserve", room: "W2N2", targetFailureId: "f2" }),
      action({ id: "e3", type: "cpu_conserve", room: "W3N3", targetFailureId: "f3" }),
    ];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    // tactical 排 empire 之前 → 首 run 即 ack（auto_resolve 终态），不等到 TTL 丢弃。
    expect((cache.tacticalAbortAckIds as Map<string, number>).has("tac-abort:sq1:1000")).toBe(true);
    const table = cache.recoveryActionTable as RecoveryActionTable;
    expect(table.get("colony:auto_resolve:W11N10")).toBeDefined();

    // 第二个 run：empire 动作依旧满额，ack 幂等挡住重复处理，队列被清理。
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));
    expect((cache.tacticalAbortSignals as unknown[]).length).toBe(0);
  });

  it("预算充足：NO_TARGET 信号 → auto_resolve 终态 ack（队列清空、ack 账本留痕）", () => {
    const cache = globalCache() as any;
    cache.tacticalAbortSignals = [tacticalSignal({ reason: "OBJECTIVE_UNACHIEVABLE" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));
    // ack 后的信号在本拍仍留在队列（ack 账本是闸门），下一个 run 被清理。
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));

    expect((cache.tacticalAbortSignals as unknown[]).length).toBe(0);
    expect((cache.tacticalAbortAckIds as Map<string, number>).has("tac-abort:sq1:1000")).toBe(true);
    const table = cache.recoveryActionTable as RecoveryActionTable;
    // 显式 sponsorRoom 进入动作房间维度 —— 不再从 operationId 猜房名
    const record = table.get("colony:auto_resolve:W11N10");
    expect(record).toBeDefined();
    expect(record!.state).toBe("succeeded");
    // 第二个 run 的信号被 ack 幂等挡住 — 不重复落表/重复计数
    expect(table.size).toBe(1);
  });

  it("预算不足：信号不被消费（留队），下个 run 重试", () => {
    const cache = globalCache() as any;
    cache.tacticalAbortSignals = [tacticalSignal()];
    g().Game.cpu.bucket = 500; // < 1000 → Recovery Budget 拒绝

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    expect((cache.tacticalAbortSignals as unknown[]).length).toBe(1);
    expect(cache.tacticalAbortAckIds).toBeUndefined();
  });

  it("提交终态失败：ack 防坏信号占队；同 run 重复消费被 ack 幂等挡住", () => {
    const cache = globalCache() as any;
    // CASUALTY_EXCEEDED → population_rebuild，房间无 Memory.rooms 行 → 提交被拒
    cache.tacticalAbortSignals = [tacticalSignal()];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const keys = [...table.keys()];
    // 动作房间维度来自显式 sponsorRoom（W11N10），而非 operationId 派生（W12N10）
    const record = table.get("colony:population_rebuild:W11N10");
    expect(record).toBeDefined();
    expect(keys.some(k => k.includes("W12N10"))).toBe(false);
    // 提交失败但已到终态（attempts 烧穿或不可重试）→ ack
    if (record!.state !== "retryable") {
      expect((cache.tacticalAbortAckIds as Map<string, number>).has("tac-abort:sq1:1000")).toBe(
        true,
      );
    }
  });

  it("过期信号（超 TTL）→ 直接 ack 丢弃，不转换动作", () => {
    const cache = globalCache() as any;
    cache.tacticalAbortSignals = [tacticalSignal({ tick: 500, signalId: "tac-abort:old:500" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1500));

    expect((cache.tacticalAbortSignals as unknown[]).length).toBe(0);
    expect((cache.tacticalAbortAckIds as Map<string, number>).has("tac-abort:old:500")).toBe(true);
    expect((cache.recoveryActionTable as RecoveryActionTable).size).toBe(0);
  });
});
