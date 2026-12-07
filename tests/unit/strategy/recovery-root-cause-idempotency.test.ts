/**
 * 阶段 E（BIZ-4 收口）— 幂等键根因身份 + 重试政策审计的行为锁定。
 *
 * 立案依据（改造前缺陷 + 幂等键与重试政策审计）：
 * - 旧幂等键 `domain:type:room` 三段：同房同类型但**不同根因**的动作互相去重遮蔽
 *   （ABORT_REASON_MAP 注释里"ATTRITION/PLAN_TIMEOUT 同 sponsor 互相屏蔽"即实证），
 *   第二个根因的恢复永不发生。
 * - blocked 状态在 shouldSubmitAction 里无重试出路：语义是"外部条件未满足"，条件
 *   解除只能靠重试探测；旧实现永久拒绝，出路只剩 retention 清理的隐式删记录。
 * - per-type maxAttempts 此前埋在 DEFAULT_RETRY_POLICIES 里无独立命名常量 ——
 *   审计后抽为 MAX_ATTEMPTS_BY_TYPE 域常量表（数值保持不变，不新增 CONFIG 键）。
 */
import { describe, expect, it } from "vitest";
import {
  recoveryIdempotencyKey,
  shouldSubmitAction,
  getRetryPolicy,
  MAX_ATTEMPTS_BY_TYPE,
  DEFAULT_MAX_ATTEMPTS,
  type RecoveryActionTable,
  type RecoveryActionRecord,
} from "../../../src/domain/strategy/recovery-lifecycle";
import type {
  RecoveryAction,
  RecoveryActionType,
} from "../../../src/domain/strategy/recovery-priority";
import { mapAbortToRecoveryAction } from "../../../src/domain/military/abort-recovery";

const TICK = 5_000_000;

function action(overrides: Partial<RecoveryAction> = {}): RecoveryAction {
  return {
    id: `recovery:test:${TICK}`,
    type: "population_rebuild",
    targetFailureId: `failure:colony:W11N10:${TICK}`,
    domain: "colony",
    room: "W11N10",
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

function record(overrides: Partial<RecoveryActionRecord> = {}): RecoveryActionRecord {
  return {
    actionId: "a1",
    failureId: `failure:colony:W11N10:${TICK}`,
    correlationId: "c1",
    type: "population_rebuild",
    domain: "colony",
    room: "W11N10",
    state: "proposed",
    attempts: 0,
    maxAttempts: 3,
    submittedAt: TICK,
    updatedAt: TICK,
    ...overrides,
  };
}

// ─── E.3 幂等键根因身份 ────────────────────────────────────

describe("幂等键 rootCause 身份（E.3）", () => {
  it("同根因同 type/room 重放 → 同键（幂等保持）", () => {
    const a1 = action({ id: "first", rootCause: "ATTRITION" });
    const a2 = action({ id: `replay:${TICK + 300}`, rootCause: "ATTRITION" });
    expect(recoveryIdempotencyKey(a1)).toBe(recoveryIdempotencyKey(a2));
    expect(recoveryIdempotencyKey(a1)).toBe("colony:population_rebuild:W11N10:ATTRITION");
  });

  it("不同根因同 type/room → 不同键（互不遮蔽）", () => {
    const attrition = action({ rootCause: "ATTRITION" });
    const timeout = action({ rootCause: "PLAN_TIMEOUT" });
    expect(recoveryIdempotencyKey(attrition)).not.toBe(recoveryIdempotencyKey(timeout));
  });

  it("rootCause 缺失 → 退化为旧三段格式（向后兼容）", () => {
    const plain = action();
    expect(recoveryIdempotencyKey(plain)).toBe("colony:population_rebuild:W11N10");
  });

  it("rootCause 不含 tick/随机量：id 形状变化不影响键（稳定性判据）", () => {
    // 生产者的 id/failureId 多数含 tick —— 键必须只由语义字段构成
    const a1 = action({ id: "x", rootCause: "ATTRITION" });
    const a2 = action({ id: `y:${TICK + 99999}`, rootCause: "ATTRITION" });
    expect(recoveryIdempotencyKey(a1)).toBe(recoveryIdempotencyKey(a2));
  });

  it("根因变化 → 新键无旧记录 → 新周期重新提交（与 shouldSubmitAction 联测）", () => {
    const table: RecoveryActionTable = new Map();
    const first = action({ rootCause: "ATTRITION" });
    // 旧根因的记录已烧穿到 terminal
    table.set(
      recoveryIdempotencyKey(first),
      record({ state: "terminal", attempts: 2, maxAttempts: 2 }),
    );

    // 同键：terminal → 不重试
    expect(shouldSubmitAction(table, first, TICK + 2000, 200).submit).toBe(false);

    // 根因变化 → 新键，表里无记录 → 新周期提交（不被旧根因的 terminal 遮蔽）
    const next = action({ rootCause: "PLAN_TIMEOUT" });
    const verdict = shouldSubmitAction(table, next, TICK + 2000, 200);
    expect(verdict.submit).toBe(true);
    expect(verdict.reason).toBe("new action");
  });

  it("war/tactical 生产者接线：rootCause = 止损原因（稳定枚举，无 tick）", () => {
    const attrition = mapAbortToRecoveryAction({
      tick: TICK,
      reason: "ATTRITION",
      targetRoom: "W12N10",
      sponsor: "W11N10",
      spawned: 5,
      outcome: "failure",
    });
    const timeout = mapAbortToRecoveryAction({
      tick: TICK,
      reason: "PLAN_TIMEOUT",
      targetRoom: "W12N10",
      sponsor: "W11N10",
      spawned: 5,
      outcome: "failure",
    });
    expect(attrition?.rootCause).toBe("ATTRITION");
    expect(timeout?.rootCause).toBe("PLAN_TIMEOUT");
    // 同信号重放（重采样 tick 变化）—— id 含新 tick，但键只由语义字段构成
    const replay = mapAbortToRecoveryAction({
      tick: TICK + 300,
      reason: "ATTRITION",
      targetRoom: "W12N10",
      sponsor: "W11N10",
      spawned: 5,
      outcome: "failure",
    });
    // 同 sponsor、同 type（population_rebuild）、不同止损原因 → 不同键：
    // 修复 ABORT_REASON_MAP 注释记载的"互相屏蔽"缺陷
    if (!attrition || !timeout || !replay) throw new Error("映射不应返回 null");
    expect(recoveryIdempotencyKey(attrition)).not.toBe(recoveryIdempotencyKey(timeout));
    // 同根因重放 → 同键幂等
    expect(recoveryIdempotencyKey(replay)).toBe(recoveryIdempotencyKey(attrition));
  });
});

// ─── E.5 blocked 冷却重试出路 ──────────────────────────────

describe("blocked 状态的冷却重试出路（E.5 审计修复）", () => {
  it("blocked 记录冷却期内不重试", () => {
    const table: RecoveryActionTable = new Map();
    table.set(
      recoveryIdempotencyKey(action()),
      record({ state: "blocked", updatedAt: TICK, failureReason: "cpu bucket low" }),
    );
    const verdict = shouldSubmitAction(table, action(), TICK + 100, 200);
    expect(verdict.submit).toBe(false);
    expect(verdict.reason).toContain("blocked");
    expect(verdict.reason).toContain("cooldown");
  });

  it("blocked 记录冷却到期后允许重试（外部条件解除靠重试探测）", () => {
    const table: RecoveryActionTable = new Map();
    table.set(
      recoveryIdempotencyKey(action()),
      record({ state: "blocked", updatedAt: TICK, failureReason: "threat detected" }),
    );
    const verdict = shouldSubmitAction(table, action(), TICK + 250, 200);
    expect(verdict.submit).toBe(true);
    expect(verdict.reason).toBe("blocked cooldown expired, retrying");
    expect(verdict.existing).toBeDefined();
  });

  it("terminal 语义不受影响：永久拒绝保持（对照）", () => {
    const table: RecoveryActionTable = new Map();
    table.set(
      recoveryIdempotencyKey(action()),
      record({ state: "terminal", attempts: 3, maxAttempts: 3, updatedAt: TICK }),
    );
    const verdict = shouldSubmitAction(table, action(), TICK + 5000, 200);
    expect(verdict.submit).toBe(false);
    expect(verdict.reason).toBe("terminal failure — no retry");
  });
});

// ─── E.5 per-type maxAttempts 常量表 ───────────────────────

describe("MAX_ATTEMPTS_BY_TYPE 重试上限表（E.5 审计产出）", () => {
  it("未列类型用默认 3（spawn_recovery / logistics_fix / terminal_trade）", () => {
    expect(DEFAULT_MAX_ATTEMPTS).toBe(3);
    for (const t of ["spawn_recovery", "logistics_fix", "terminal_trade"] as const) {
      expect(MAX_ATTEMPTS_BY_TYPE[t]).toBeUndefined();
      expect(getRetryPolicy(t).maxAttempts).toBe(3);
    }
  });

  it("列出类型的 maxAttempts 与既有行为一致（重构不改数值）", () => {
    const expected: Partial<Record<RecoveryActionType, number>> = {
      manual_intervention: 0,
      auto_resolve: 1,
      remote_stall: 1,
      expansion_pause: 1,
      cpu_conserve: 1,
      energy_redirect: 2,
      population_rebuild: 2,
      development_resume: 2,
      defense_response: 5,
    };
    for (const [t, n] of Object.entries(expected)) {
      expect(getRetryPolicy(t as RecoveryActionType).maxAttempts).toBe(n);
    }
  });

  it("表只登记有差异化业务理由的类型（新增类型漏登记时默认 3 兜底，登记前须给理由）", () => {
    expect(Object.keys(MAX_ATTEMPTS_BY_TYPE).length).toBe(9);
  });
});
