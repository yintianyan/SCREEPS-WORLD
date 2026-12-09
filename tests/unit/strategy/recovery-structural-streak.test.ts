/**
 * 阶段 E（E.2，BIZ-4 收口）— structural_no_room 连续无法归因的 streak 升级。
 *
 * 立案依据（恢复设计约束）：全局根因解析不出唯一房间时，能力门拦截是
 * "等待更多证据"，但若证据源永远不产出房间，等待不能是无限静默 —— 连续
 * STRUCTURAL_NO_ROOM_ESCALATION_STREAK(5) 个评估周期无法归因时，经既有 escalation
 * 路径（Memory.kernel.escalations 清单 + RecoveryEscalation 事件环）显形为
 * "等待更多证据或人工介入"，不得静默丢弃。
 *
 * 覆盖边界：streak 语义全部在纯函数 reconcileStructuralNoRoomStreak 上验证；
 * 系统层（empire-health-system）的 Memory/事件写入按本仓惯例用源码形状锁钉住
 * （无系统级夹具，同 recovery-room-dimension-gate.test.ts 的坦白）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  STRUCTURAL_NO_ROOM_ESCALATION_STREAK,
  filterRequiresRoomActions,
  reconcileStructuralNoRoomStreak,
  type RoomDimensionGateResult,
} from "../../../src/domain/strategy/recovery-lifecycle";
import { GLOBAL_ROOM, type RecoveryAction } from "../../../src/domain/strategy/recovery-priority";

function makeAction(
  type: RecoveryAction["type"],
  room: string,
  domain: RecoveryAction["domain"] = "energy",
): RecoveryAction {
  return {
    id: `recovery:${type}:${room}`,
    type,
    targetFailureId: "failure:test:0",
    domain,
    room,
    priority: 50,
    estimatedCost: 100,
    estimatedBenefit: 50,
    roi: 0.5,
    urgent: false,
    estimatedRecoveryTime: 100,
    description: "test",
    recommendation: "test",
  };
}

/** 构造一个"能量域重定向无房"的周期输入（最典型的无法归因形态）。 */
function blockedCycle(): RoomDimensionGateResult {
  return filterRequiresRoomActions([makeAction("energy_redirect", GLOBAL_ROOM)]);
}

/** 归因成功周期：同 domain:type 的动作带上了房间。 */
function attributedCycle(): RoomDimensionGateResult {
  return filterRequiresRoomActions([makeAction("energy_redirect", "W5N8")]);
}

function emptyCycle(): RoomDimensionGateResult {
  return { kept: [], blocked: [] };
}

describe("streak 连续无法归因升级（纯函数语义）", () => {
  it("常量值为 5（empire-health 5 个评估周期 ≈ 500t）", () => {
    expect(STRUCTURAL_NO_ROOM_ESCALATION_STREAK).toBe(5);
  });

  it("连续 5 个周期 blocked → 第 5 次触发一次 escalation，第 6 次不重复", () => {
    let streaks: Map<string, number> | undefined;
    let firedCount = 0;
    for (let cycle = 1; cycle <= 6; cycle++) {
      const result = reconcileStructuralNoRoomStreak(streaks, blockedCycle());
      streaks = result.streaks;
      if (result.fired.length > 0) {
        firedCount++;
        expect(cycle).toBe(STRUCTURAL_NO_ROOM_ESCALATION_STREAK);
        expect(result.fired[0]).toMatchObject({
          key: "energy:energy_redirect",
          domain: "energy",
          actionType: "energy_redirect",
          streak: 5,
        });
      }
    }
    // 只有第 5 个周期触发；第 6 个周期（streak=6）不重复报
    expect(firedCount).toBe(1);
    expect(streaks?.get("energy:energy_redirect")).toBe(6);
  });

  it("归因成功（kept 出现同 domain:type）→ streak 清零；重新累计后是新的一次升级", () => {
    // 累计到触发
    let streaks: Map<string, number> | undefined;
    for (let i = 0; i < STRUCTURAL_NO_ROOM_ESCALATION_STREAK; i++) {
      streaks = reconcileStructuralNoRoomStreak(streaks, blockedCycle()).streaks;
    }
    expect(streaks?.get("energy:energy_redirect")).toBe(5);

    // 归因成功 → 清零
    const attributed = reconcileStructuralNoRoomStreak(streaks, attributedCycle());
    expect(attributed.streaks.has("energy:energy_redirect")).toBe(false);
    expect(attributed.fired).toEqual([]);

    // 归因后再无法归因 → 从 0 重新累计（新病灶新周期，不继承旧 streak）
    let again: Map<string, number> | undefined = attributed.streaks;
    let firedAgain = 0;
    for (let i = 0; i < STRUCTURAL_NO_ROOM_ESCALATION_STREAK; i++) {
      const r = reconcileStructuralNoRoomStreak(again, blockedCycle());
      again = r.streaks;
      firedAgain += r.fired.length;
    }
    expect(firedAgain).toBe(1);
  });

  it("不同 domain:type 各自独立计数（fire 互不牵连）", () => {
    const energyBlocked = blockedCycle();
    const bothBlocked: RoomDimensionGateResult = filterRequiresRoomActions([
      makeAction("energy_redirect", GLOBAL_ROOM),
      makeAction("spawn_recovery", GLOBAL_ROOM, "spawn"),
    ]);

    let streaks: Map<string, number> | undefined;
    let energyFired = 0;
    let spawnFired = 0;
    // 周期 1-2：只有 energy 无法归因
    for (let i = 0; i < 2; i++) {
      streaks = reconcileStructuralNoRoomStreak(streaks, energyBlocked).streaks;
    }
    // 周期 3-5：energy 与 spawn 同时无法归因
    for (let i = 0; i < 3; i++) {
      const r = reconcileStructuralNoRoomStreak(streaks, bothBlocked);
      streaks = r.streaks;
      energyFired += r.fired.filter(f => f.key === "energy:energy_redirect").length;
      spawnFired += r.fired.filter(f => f.key === "spawn:spawn_recovery").length;
    }
    // energy 达 5 → fire；spawn 只累计到 3 → 不 fire（两键互不牵连）
    expect(energyFired).toBe(1);
    expect(spawnFired).toBe(0);
    expect(streaks?.get("energy:energy_redirect")).toBe(5);
    expect(streaks?.get("spawn:spawn_recovery")).toBe(3);
  });

  it("条件消失（既无 blocked 也无归因）→ streak 移除，连续性断裂", () => {
    let streaks: Map<string, number> | undefined;
    for (let i = 0; i < 4; i++) {
      streaks = reconcileStructuralNoRoomStreak(streaks, blockedCycle()).streaks;
    }
    expect(streaks?.get("energy:energy_redirect")).toBe(4);

    // 一个空周期（问题消失）→ 表清空；再出现时从 1 重新起算，不会借旧值提前触发
    const gap = reconcileStructuralNoRoomStreak(streaks, emptyCycle());
    expect(gap.streaks.size).toBe(0);

    const resumed = reconcileStructuralNoRoomStreak(gap.streaks, blockedCycle());
    expect(resumed.streaks.get("energy:energy_redirect")).toBe(1);
    expect(resumed.fired).toEqual([]);
  });

  it("同周期出现多个同键 blocked 动作 → 只计 1 个周期（周期语义，不按动作条数膨胀）", () => {
    const double = filterRequiresRoomActions([
      makeAction("energy_redirect", GLOBAL_ROOM),
      makeAction("energy_redirect", GLOBAL_ROOM),
    ]);
    const result = reconcileStructuralNoRoomStreak(undefined, double);
    expect(result.streaks.get("energy:energy_redirect")).toBe(1);
  });
});

// ─── empire-health 系统层接线（源码形状锁）────────────────

describe("empire-health-system streak 接线（源码形状锁）", () => {
  const source = readFileSync("src/systems/empire/empire-health-system.ts", "utf8");

  it("streak 对账包住能力门结果，写回 globalCache", () => {
    expect(source).toMatch(
      /reconcileStructuralNoRoomStreak\(\s*g\.structuralNoRoomStreak\s*,\s*gate\s*\)/,
    );
    expect(source).toContain("g.structuralNoRoomStreak = structuralStreak.streaks");
  });

  it("达阈值经既有 escalation 路径：upsertEscalation 落 Memory 清单 + RecoveryEscalation 事件环", () => {
    expect(source).toContain("upsertEscalation(Memory.kernel.escalations");
    expect(source).toMatch(/recordTyped\(\s*EventKind\.RecoveryEscalation\s*,\s*GLOBAL_ROOM\s*,/);
  });

  it("升级原因注明『等待更多证据或人工介入』（不得静默丢弃的可见化文案）", () => {
    expect(source).toContain("等待更多证据或人工介入");
  });
});
