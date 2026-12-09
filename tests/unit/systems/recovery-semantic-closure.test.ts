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
import type {
  RecoveryActionRecord,
  RecoveryActionTable,
} from "../../../src/domain/strategy/recovery-lifecycle";
import type { TacticalAbortSignal } from "../../../src/domain/tactical/types";
import type { RecoveryAction } from "../../../src/domain/strategy/recovery-priority";
import type { RoomSnapshot } from "../../../src/kernel/contracts";
import { GLOBAL_ROOM } from "../../../src/domain/strategy/recovery-priority";
import {
  mockCapacityStore,
  mockRoomStateCtx,
  mockSnapshot,
  resetGlobals,
} from "../../support/factories";

/** 测试沙箱全局视图 — 仅建模本文件读写的字段（resetGlobals 已铺底 Game/Memory）。 */
interface TestGlobal {
  Memory?: {
    kernel?: {
      stats?: { recoveryRejections?: Record<string, { lastReason?: string }> };
      escalations?: { actionType?: string; room?: string; terminal?: boolean }[];
      expansionPausedUntil?: number;
    };
    rooms?: Record<string, unknown>;
  };
  Game: { cpu: { bucket: number }; market?: { credits: number } };
}

const g = (): TestGlobal => globalThis as unknown as TestGlobal;

/** 本文件读写的 globalCache（heap）字段视图 — tacticalAbort* 尚未进 globalCache 类型，
 * 在此建模；字段可选以支持 beforeEach 的 delete。 */
interface CacheShell {
  recoveryActions?: RecoveryAction[];
  recoveryActionTable?: RecoveryActionTable;
  recoveryBeforeStates?: Map<string, unknown>;
  tacticalAbortSignals?: unknown[];
  tacticalAbortAckIds?: Map<string, number>;
  warAbortSignals?: {
    tick: number;
    reason: string;
    targetRoom: string;
    sponsor: string;
    spawned: number;
    outcome: string;
    operationId?: string;
  };
  procurementDemands?: unknown;
  procurementPublished?: Record<string, { n: number; at: number }>;
}

const cacheShell = (): CacheShell => globalCache() as unknown as CacheShell;

beforeEach(() => {
  resetGlobals();
  const mem = (g().Memory ??= {});
  mem.kernel = { stats: {} };
  mem.rooms = {};
  g().Game.cpu.bucket = 10000;
  const cache = cacheShell();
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
    const cache = cacheShell();
    cache.recoveryActions = [action({ type: "auto_resolve" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("colony:auto_resolve:W11N10");
    expect(record).toBeDefined();
    expect(record?.state).toBe("succeeded");
    expect(record?.attempts).toBe(1);
  });
});

describe("manual_intervention — 终态告警", () => {
  it("拒绝理由显式（非 unknown action type），记录落终态且不可重试", () => {
    const cache = cacheShell();
    cache.recoveryActions = [action({ type: "manual_intervention" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("colony:manual_intervention:W11N10");
    expect(record).toBeDefined();
    expect(record?.state).toBe("terminal");
    // 拒因进入持久留痕（Memory.kernel.stats.recoveryRejections），不是 unknown
    const rejections = g().Memory?.kernel?.stats?.recoveryRejections;
    const key = Object.keys(rejections ?? {}).find(k => k.startsWith("manual_intervention:"));
    expect(key).toBeDefined();
    if (!key) throw new Error("缺少 manual_intervention 拒因记录");
    expect(rejections?.[key]?.lastReason).toContain("manual intervention required");
    expect(rejections?.[key]?.lastReason).not.toContain("unknown action type");
  });

  it("终态即升级：escapation 清单进 Memory（用户可读、活过部署），事件环收到 RecoveryEscalation", () => {
    const cache = cacheShell();
    cache.recoveryActions = [action({ type: "manual_intervention" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const escalations = g().Memory?.kernel?.escalations;
    expect(escalations).toBeDefined();
    const entry = escalations?.find(
      e => e.actionType === "manual_intervention" && e.room === "W11N10",
    );
    expect(entry).toBeDefined();
    expect(entry?.terminal).toBe(true);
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
  function warSignal(): NonNullable<CacheShell["warAbortSignals"]> {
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
    const cache = cacheShell();
    // 预置同键的 active 记录（正在执行）→ shouldSubmitAction 拒绝 → 战争条目
    // 被跳过且不 ack：信号留槽，等 active 记录完成后下个 run 重试。
    // 【阶段 E 翻转】幂等键加入根因身份：war ATTRITION 信号 → rootCause=ATTRITION，
    // 键由三段 `colony:population_rebuild:W11N10` 扩为四段。
    cache.recoveryActionTable = new Map();
    cache.recoveryActionTable.set("colony:population_rebuild:W11N10:ATTRITION", {
      action: action(),
      state: "executing",
      attempts: 1,
      maxAttempts: 2,
      submittedAt: 990,
      updatedAt: 990,
      correlationId: "corr-active",
      // 记录仅含 shouldSubmitAction 判定所需字段（运行时按需读取），类型层面收窄。
    } as unknown as RecoveryActionRecord);
    // empire 动作用 3 个 cpu_conserve 占位（noOp 即时成功，不占执行管线与提交上限）
    // —— 验证 war-first 排序下军事条目先获得处理机会。
    cache.recoveryActions = [
      action({ id: "a1", type: "cpu_conserve", room: "W1N1", targetFailureId: "f1" }),
      action({ id: "a2", type: "cpu_conserve", room: "W2N2", targetFailureId: "f2" }),
      action({ id: "a3", type: "cpu_conserve", room: "W3N3", targetFailureId: "f3" }),
    ];
    cache.warAbortSignals = warSignal();

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    // 幂等跳过 → 不 ack，信号留槽。
    expect(cache.warAbortSignals).toBeDefined();
    expect(cache.warAbortSignals?.tick).toBe(1000);
    // 预置的 active 记录保持 executing；3 个 cpu_conserve 为显式空操作 →
    // 即时落 succeeded 终态（不进执行管线，也不计入活跃恢复数）。
    const table = cache.recoveryActionTable as RecoveryActionTable;
    let executingCount = 0;
    let noOpSucceeded = 0;
    for (const record of table.values()) {
      if (record.state === "executing") executingCount++;
      if (record.state === "succeeded") noOpSucceeded++;
    }
    expect(executingCount).toBe(1); // 预置的 active 记录
    expect(noOpSucceeded).toBe(3); // 3 个 cpu_conserve noOp 即时成功

    // 清空追踪表（预置的 active 记录会以同键幂等挡住战争动作），
    // 保留空表观察战争动作落表。
    cache.recoveryActionTable = new Map();
    cache.recoveryActions = [];
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));

    expect(cache.warAbortSignals).toBeUndefined();
    // ATTRITION → population_rebuild，sponsor 房间 W11N10 进入动作维度。
    // 【阶段 E 翻转】键含根因段（rootCause=ATTRITION）。
    expect(table.get("colony:population_rebuild:W11N10:ATTRITION")).toBeDefined();
  });

  it("active 记录转入 succeeded 后，信号在下个 run 最终清槽（不永久占槽）", () => {
    const cache = cacheShell();
    // run 1：预置同键 active 记录 → 幂等跳过 → 信号留槽。
    // （记录只含 shouldSubmitAction 判定所需字段，测试关注状态机分流而非全量字段。）
    const table = new Map<string, RecoveryActionRecord>();
    const record = {
      state: "executing",
      attempts: 1,
      maxAttempts: 2,
      updatedAt: 1990, // 靠近 run tick：避免被 cleanupRecoveryTable 的 retention 清掉
      // 记录只含 shouldSubmitAction 判定所需字段，测试关注状态机分流而非全量字段。
    } as unknown as RecoveryActionRecord;
    // 【阶段 E 翻转】键含根因段（war ATTRITION 信号 → rootCause=ATTRITION）。
    table.set("colony:population_rebuild:W11N10:ATTRITION", record);
    cache.recoveryActionTable = table;
    cache.warAbortSignals = { ...warSignal(), tick: 2000 };

    recoveryExecutionSystem.run(mockRoomStateCtx([], 2000));
    expect(cache.warAbortSignals).toBeDefined(); // active → 留槽

    // run 2：验证系统把记录转成 succeeded（模拟 verifyPendingActions 的终态迁移）。
    // 注意写回 cache.recoveryActionTable —— run 1 的 cleanupRecoveryTable 返回了新 Map。
    cache.recoveryActionTable?.set("colony:population_rebuild:W11N10:ATTRITION", {
      ...record,
      state: "succeeded",
      updatedAt: 2005,
    } as unknown as RecoveryActionRecord);
    recoveryExecutionSystem.run(mockRoomStateCtx([], 2010));
    // 终态记录 → ack，信号清槽：不永久占用单槽。
    expect(cache.warAbortSignals).toBeUndefined();
  });

  it("已有记录是终态（succeeded）→ 信号当 run 即 ack 清槽", () => {
    const cache = cacheShell();
    const table = new Map<string, RecoveryActionRecord>();
    // 【阶段 E 翻转】键含根因段（war ATTRITION 信号 → rootCause=ATTRITION）。
    table.set("colony:population_rebuild:W11N10:ATTRITION", {
      state: "succeeded",
      attempts: 1,
      maxAttempts: 2,
      updatedAt: 2990, // 靠近 run tick：避免被 retention 清掉
    } as unknown as RecoveryActionRecord);
    cache.recoveryActionTable = table;
    cache.warAbortSignals = { ...warSignal(), tick: 3000 };

    recoveryExecutionSystem.run(mockRoomStateCtx([], 3000));

    expect(cache.warAbortSignals).toBeUndefined();
  });
});
describe("tactical 止损信号 — 有界队列 + ack", () => {
  it("连续多 run 被提交上限截断 → tactical 信号军事优先，首个 run 即处理不被饿死", () => {
    const cache = cacheShell();
    cache.tacticalAbortSignals = [tacticalSignal({ reason: "OBJECTIVE_UNACHIEVABLE" })];
    // 每个 run 都有 3 个必然提交成功的 empire 动作（cpu_conserve 为 noOp 即时成功）。
    cache.recoveryActions = [
      action({ id: "e1", type: "cpu_conserve", room: "W1N1", targetFailureId: "f1" }),
      action({ id: "e2", type: "cpu_conserve", room: "W2N2", targetFailureId: "f2" }),
      action({ id: "e3", type: "cpu_conserve", room: "W3N3", targetFailureId: "f3" }),
    ];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    // tactical 排 empire 之前 → 首 run 即 ack（auto_resolve 终态），不等到 TTL 丢弃。
    expect(cache.tacticalAbortAckIds?.has("tac-abort:sq1:1000")).toBe(true);
    const table = cache.recoveryActionTable as RecoveryActionTable;
    // 【阶段 E 翻转】桥接映射 OBJECTIVE_UNACHIEVABLE → NO_TARGET，rootCause=NO_TARGET 进键。
    expect(table.get("colony:auto_resolve:W11N10:NO_TARGET")).toBeDefined();

    // 第二个 run：empire 动作依旧满额，ack 幂等挡住重复处理，队列被清理。
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));
    expect(cache.tacticalAbortSignals?.length).toBe(0);
  });

  it("预算充足：NO_TARGET 信号 → auto_resolve 终态 ack（队列清空、ack 账本留痕）", () => {
    const cache = cacheShell();
    cache.tacticalAbortSignals = [tacticalSignal({ reason: "OBJECTIVE_UNACHIEVABLE" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));
    // ack 后的信号在本拍仍留在队列（ack 账本是闸门），下一个 run 被清理。
    recoveryExecutionSystem.run(mockRoomStateCtx([], 1010));

    expect(cache.tacticalAbortSignals?.length).toBe(0);
    expect(cache.tacticalAbortAckIds?.has("tac-abort:sq1:1000")).toBe(true);
    const table = cache.recoveryActionTable as RecoveryActionTable;
    // 显式 sponsorRoom 进入动作房间维度 —— 不再从 operationId 猜房名
    // 【阶段 E 翻转】键含根因段（OBJECTIVE_UNACHIEVABLE → NO_TARGET）。
    const record = table.get("colony:auto_resolve:W11N10:NO_TARGET");
    expect(record).toBeDefined();
    expect(record?.state).toBe("succeeded");
    // 第二个 run 的信号被 ack 幂等挡住 — 不重复落表/重复计数
    expect(table.size).toBe(1);
  });

  it("预算不足：信号不被消费（留队），下个 run 重试", () => {
    const cache = cacheShell();
    cache.tacticalAbortSignals = [tacticalSignal()];
    g().Game.cpu.bucket = 500; // < 1000 → Recovery Budget 拒绝

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    expect(cache.tacticalAbortSignals?.length).toBe(1);
    expect(cache.tacticalAbortAckIds).toBeUndefined();
  });

  it("提交终态失败：ack 防坏信号占队；同 run 重复消费被 ack 幂等挡住", () => {
    const cache = cacheShell();
    // CASUALTY_EXCEEDED → population_rebuild，房间无 Memory.rooms 行 → 提交被拒
    cache.tacticalAbortSignals = [tacticalSignal()];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const keys = [...table.keys()];
    // 动作房间维度来自显式 sponsorRoom（W11N10），而非 operationId 派生（W12N10）
    // 【阶段 E 翻转】CASUALTY_EXCEEDED 桥接为 ATTRITION，rootCause 进键。
    const record = table.get("colony:population_rebuild:W11N10:ATTRITION");
    expect(record).toBeDefined();
    expect(keys.some(k => k.includes("W12N10"))).toBe(false);
    // 提交失败但已到终态（attempts 烧穿或不可重试）→ ack
    if (record?.state !== "retryable") {
      expect(cache.tacticalAbortAckIds?.has("tac-abort:sq1:1000")).toBe(true);
    }
  });

  it("过期信号（超 TTL）→ 直接 ack 丢弃，不转换动作", () => {
    const cache = cacheShell();
    cache.tacticalAbortSignals = [tacticalSignal({ tick: 500, signalId: "tac-abort:old:500" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1500));

    expect(cache.tacticalAbortSignals?.length).toBe(0);
    expect((cache.tacticalAbortAckIds as Map<string, number>).has("tac-abort:old:500")).toBe(true);
    expect((cache.recoveryActionTable as RecoveryActionTable).size).toBe(0);
  });
});

describe("阶段 E 审计（E.4）— 验证期终局路径的 escalation 一致性", () => {
  /**
   * 四类终局路径中，验证期 `no_progress` 超时烧穿到 terminal 是唯一没走
   * maybeRecordEscalation 的分支（提交期烧穿、验证期 failed 都走）。烧穿若发生，
   * 终态只有 heap 里的转移计数、没有 Memory 清单/事件环 —— 换码即失。
   * 注：当前 evaluateRecoveryResult 对 elapsed > estimatedRecoveryTime*2 先判 "failed"
   * 抢先，no_progress∧elapsed>200t 分支实际不可达（防御性修复 + 形状锁双保险）；
   * 若未来验证阈值调整使分支复活，此锁保证 escalation 落账不被遗漏。
   */
  const source = readFileSync("src/systems/room/recovery-execution-system.ts", "utf8");
  const noProgressBranch = source.slice(
    source.indexOf('case "no_progress":'),
    source.indexOf("/**\n * 检查执行引用是否仍然活跃"),
  );

  it("no_progress 烧穿分支与 failed 分支同权：terminal 时落 escalation（清单 + 事件环）", () => {
    expect(noProgressBranch).toContain("recordTerminalTransitionOnce");
    expect(noProgressBranch).toContain('if (newRecord.state === "terminal") maybeRecordEscalation');
  });

  it("验证期 failed 分支的 escalation 基线保持（failed 与 terminal 都落账）", () => {
    const failedBranch = source.slice(
      source.indexOf('case "failed": {'),
      source.indexOf('case "no_progress":'),
    );
    expect(failedBranch).toContain("maybeRecordEscalation");
    expect(failedBranch).toContain("recordTerminalTransitionOnce");
  });
});

describe("显式空操作（noOp）— 提交即落成功终态，不进执行/验证管线", () => {
  /**
   * 线上实证：GLOBAL_ROOM terminal_trade 曾返回伪 ref（procurement:no-room）申报
   * 「提交成功」，进执行/验证管线后伪 ref 永远验证不出结果 → 重试 ×3 → terminal
   * → escalation 立案 → 记录被 retention 清除 → 循环重启。修复后空操作在提交侧
   * 即时落 succeeded，伪 ref 根本不进管线。
   */
  const rejectionKeys = (): string[] =>
    Object.keys(g().Memory?.kernel?.stats?.recoveryRejections ?? {});

  it("terminal_trade GLOBAL_ROOM：记录直接 succeeded（verificationResult=success）、无 Before-State、不发布采购、无失败链", () => {
    const cache = cacheShell();
    cache.recoveryActions = [
      action({ type: "terminal_trade", domain: "mineral", room: GLOBAL_ROOM }),
    ];

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get(`mineral:terminal_trade:${GLOBAL_ROOM}`);
    expect(record).toBeDefined();
    expect(record?.state).toBe("succeeded");
    expect(record?.verificationResult).toBe("success");
    expect(record?.executionRef).toBe("procurement:no-room");
    // 无验证管线消费 ⇒ 不存 Before-State 快照
    expect(cache.recoveryBeforeStates?.has(`mineral:terminal_trade:${GLOBAL_ROOM}`)).toBe(false);
    // 空操作不发布任何采购需求
    expect(cache.procurementDemands).toBeUndefined();
    expect(cache.procurementPublished).toBeUndefined();
    // 无 markFailed 路径被触发：无 terminal_trade 拒因、无 escalation 立案
    expect(rejectionKeys().some(k => k.startsWith("terminal_trade:"))).toBe(false);
    expect(g().Memory?.kernel?.escalations).toBeUndefined();
  });

  it("terminal_trade 无缺口（storage ≥ 危机买入地板）：同语义，立即 succeeded 不发布需求", () => {
    const cache = cacheShell();
    // capacity 100000 → crisisBuyFloor = 10000；storage 20000 ≥ floor ⇒ 无缺口
    const snap = mockSnapshot({
      roomName: "W11N10",
      storage: { store: mockCapacityStore(20000, 100000) } as unknown as RoomSnapshot["storage"],
    });
    cache.recoveryActions = [action({ type: "terminal_trade", domain: "energy", room: "W11N10" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([snap], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("energy:terminal_trade:W11N10");
    expect(record).toBeDefined();
    expect(record?.state).toBe("succeeded");
    expect(record?.verificationResult).toBe("success");
    expect(record?.executionRef).toBe("procurement:no-deficit");
    expect(cache.recoveryBeforeStates?.has("energy:terminal_trade:W11N10")).toBe(false);
    expect(cache.procurementDemands).toBeUndefined();
    expect(rejectionKeys().some(k => k.startsWith("terminal_trade:"))).toBe(false);
  });

  it("回归：真有缺口时仍走 submitted→executing→verify 原管线（存 Before-State、发布需求、验证可失败）", () => {
    const cache = cacheShell();
    g().Game.market = { credits: 1_000_000 };
    // storage 0 < floor 10000 ⇒ 缺口成立，且 credits 可负担
    const snap = mockSnapshot({
      roomName: "W11N10",
      storage: { store: mockCapacityStore(0, 100000) } as unknown as RoomSnapshot["storage"],
    });
    cache.recoveryActions = [action({ type: "terminal_trade", domain: "energy", room: "W11N10" })];

    recoveryExecutionSystem.run(mockRoomStateCtx([snap], 1000));

    const table = cache.recoveryActionTable as RecoveryActionTable;
    const key = "energy:terminal_trade:W11N10";
    const record = table.get(key);
    expect(record).toBeDefined();
    expect(record?.state).toBe("executing"); // 原管线：不即时落终态
    expect(record?.executionRef).toBe("procurement:W11N10");
    expect((cache.recoveryBeforeStates as Map<string, unknown> | undefined)?.has(key)).toBe(true);
    expect(cache.procurementPublished?.W11N10?.n).toBe(1);

    // 验证管线照常接管：300t 后 World State 无改善 → 可重试失败（非空操作即时成功）。
    // cleanupRecoveryTable 每 run 返回新 Map —— 断言前必须重新取表引用。
    recoveryExecutionSystem.run(mockRoomStateCtx([snap], 1300));
    const tableAfterVerify = cache.recoveryActionTable as RecoveryActionTable;
    expect(tableAfterVerify.get(key)?.state).toBe("retryable");
    expect(tableAfterVerify.get(key)?.failureReason).toContain("verification");
  });

  it("线上对齐：GLOBAL_ROOM terminal_trade 反复重写不再烧穿出 terminal 态与 escalation 立案", () => {
    const cache = cacheShell();
    cache.recoveryActions = [
      action({ type: "terminal_trade", domain: "mineral", room: GLOBAL_ROOM }),
    ];

    // 模拟 empire-health 每 interval(10t) 重写动作 + 记录 retention(500t) 轮回，
    // 跨度覆盖旧缺陷「重试 ×3 → terminal → escalation → retention 清除 → 重启」整周期。
    for (let t = 1000; t <= 2600; t += 10) {
      recoveryExecutionSystem.run(mockRoomStateCtx([], t));
    }

    const table = cache.recoveryActionTable as RecoveryActionTable;
    for (const record of table.values()) {
      if (record.type === "terminal_trade") {
        expect(record.state).toBe("succeeded");
        expect(record.verificationResult).toBe("success");
      }
    }
    const escalations = g().Memory?.kernel?.escalations;
    expect(escalations?.find(e => e.actionType === "terminal_trade")).toBeUndefined();
    expect(rejectionKeys().some(k => k.startsWith("terminal_trade:"))).toBe(false);
  });

  it("noOp 即时成功同样 ack 军事信号（war POSTURE → expansion_pause 已在暂停中）", () => {
    // 军事信号映射不出 terminal_trade，ack 纪律借同走 noOp 分支的 expansion_pause 验证。
    const cache = cacheShell();
    const kernel = g().Memory?.kernel;
    if (!kernel) throw new Error("缺少 Memory.kernel");
    kernel.expansionPausedUntil = 2000; // tick=1000 时已在暂停中 → noOp 分支
    cache.warAbortSignals = {
      tick: 1000,
      reason: "POSTURE",
      targetRoom: "W12N10",
      sponsor: "W11N10",
      spawned: 3,
      outcome: "unknown",
      operationId: "war-W12N10",
    };

    recoveryExecutionSystem.run(mockRoomStateCtx([], 1000));

    // 动作落终态（noOp 即时成功）→ war 单槽信号 ack 清槽
    expect(cache.warAbortSignals).toBeUndefined();
    const table = cache.recoveryActionTable as RecoveryActionTable;
    const record = table.get("expansion:expansion_pause:W11N10:POSTURE");
    expect(record).toBeDefined();
    expect(record?.state).toBe("succeeded");
    expect(record?.verificationResult).toBe("success");
    expect(record?.executionRef).toBe("expansion-pause");
  });
});
