/** construction-manager 单元测试 — claim-secure 护栏。 */
import { beforeEach, describe, expect, it } from "vitest";
import { developmentGate, tryCreateSite } from "../../../src/systems/room/construction-manager";
import { mockContext, mockSnapshot, resetGlobals } from "../../support/factories";

beforeEach(() => {
  resetGlobals();
  (globalThis as any).Memory.rooms.W7N4.claimSecure = false;
});

describe("developmentGate — claim-secure 抑制非紧急建造", () => {
  it("claimSecure=false 且默认健康态 → 允许建造", () => {
    const snap = mockSnapshot();
    const ctx = mockContext(snap);
    expect(developmentGate(snap, ctx, { any: false } as any)).toBe(true);
  });

  it("claimSecure=true（非紧急）→ 抑制，返回 false", () => {
    (globalThis as any).Memory.rooms.W7N4.claimSecure = true;
    const snap = mockSnapshot();
    const ctx = mockContext(snap);
    expect(developmentGate(snap, ctx, { any: false } as any)).toBe(false);
  });

  it("claimSecure=true 但 emergency 重建 → 豁免，仍允许（关键基建可建）", () => {
    (globalThis as any).Memory.rooms.W7N4.claimSecure = true;
    const snap = mockSnapshot();
    const ctx = mockContext(snap);
    // emergency.any=true 走 emergency 路径，不受 claimSecure 门禁阻挡。
    expect(developmentGate(snap, ctx, { any: true } as any)).toBe(true);
  });

  it("有威胁 creep 时无论 claimSecure 都禁止建造（敌人脚下不建工地）", () => {
    (globalThis as any).Memory.rooms.W7N4.claimSecure = true;
    const hostile = { id: "h1", owner: { username: "enemy" } };
    const snap = mockSnapshot({ threatCreeps: [hostile as any] });
    const ctx = mockContext(snap);
    expect(developmentGate(snap, ctx, { any: false } as any)).toBe(false);
  });
});

describe("周界硬墙任务不再被拒", () => {
  it("min-cut 周界 wall 任务走正常 wall 配额，不再被置 blocked", () => {
    // 旧闸一律拒绝运行时 min-cut 硬墙，理由是「防不可逆围城扩大」。该风险现由
    // 割集上限 + blockedPositions 排除蓝图格承担，闸本身已移除；此处钉住新契约，
    // 防止有人照旧注释把闸加回来（那会让周界永远只有 rampart，长期付衰减税）。
    const snap = mockSnapshot();
    const task = {
      key: "defense.mincut.wall.20.20",
      pos: { x: 20, y: 20, roomName: "W7N4" },
      structureType: STRUCTURE_WALL,
      priority: 2,
      state: "queued",
      attempts: 0,
      retryAt: 0,
      queuedAt: 1,
    } as unknown as BuildTask;
    tryCreateSite([task], snap, { any: false } as any, "W7N4");
    expect(task.state).not.toBe("blocked");
  });
});
