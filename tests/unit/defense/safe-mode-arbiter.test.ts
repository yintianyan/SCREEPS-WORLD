/**
 * Safe Mode 每 shard 全局仲裁 — 排序纯函数与系统级单次调用接线。
 *
 * 立案理由：官方规则每 shard 同 tick 只能有一个 active Safe Mode，且引擎会移除
 * 同 tick 更早 controller 的待处理 intent —— 各房触发时直接调用 API 的话，
 * snapshot 遍历顺序就暗中决定保护哪个房间。改造后候选全量收集 → 稳定排序选
 * 唯一 winner → 单次 API 调用；落选房记 suppressed + winner 归因。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  safeModeUrgency,
  selectSafeModeWinner,
  type SafeModeCandidate,
} from "../../../src/domain/defense/safe-mode-arbiter";
import { towerDefenseSystem } from "../../../src/systems/military/tower-defense";
import { safeModeCounters } from "../../../src/kernel/global-cache";
import {
  mockRoomStateCtx,
  mockSnapshot,
  mockStructure,
  resetGlobals,
} from "../../support/factories";

beforeEach(() => {
  resetGlobals();
  vi.clearAllMocks();
  delete (globalThis as any).repairRooms;
  delete (globalThis as any).threatUnhandledAt;
});

function candidate(overrides: Partial<SafeModeCandidate> = {}): SafeModeCandidate {
  return {
    roomName: "W1N1",
    reasons: ["fleetLossFuse"],
    urgency: safeModeUrgency(["fleetLossFuse"]),
    minThreatRangeToCore: 5,
    ...overrides,
  };
}

describe("selectSafeModeWinner — 纯排序", () => {
  it("零候选 → undefined", () => {
    expect(selectSafeModeWinner([])).toBeUndefined();
  });

  it("单候选 → 原样返回", () => {
    const c = candidate({ roomName: "W2N2" });
    expect(selectSafeModeWinner([c])?.roomName).toBe("W2N2");
  });

  it("多候选 → 紧迫级最小者胜（coreBeingDestroyed 0 < coreBreached 1 < fleetLossFuse 2）", () => {
    const winner = selectSafeModeWinner([
      candidate({ roomName: "A", reasons: ["fleetLossFuse"], urgency: 2 }),
      candidate({ roomName: "B", reasons: ["coreBreached"], urgency: 1 }),
      candidate({ roomName: "C", reasons: ["coreBeingDestroyed"], urgency: 0 }),
    ]);
    expect(winner?.roomName).toBe("C");
  });

  it("同紧迫级 → 威胁距核心更近者胜", () => {
    const winner = selectSafeModeWinner([
      candidate({ roomName: "far", minThreatRangeToCore: 8 }),
      candidate({ roomName: "near", minThreatRangeToCore: 2 }),
    ]);
    expect(winner?.roomName).toBe("near");
  });

  it("同紧迫级同距离 → roomName 字典序打破平局（不依赖入队顺序）", () => {
    const a = candidate({ roomName: "W5N8" });
    const b = candidate({ roomName: "W5N7" });
    expect(selectSafeModeWinner([a, b])?.roomName).toBe("W5N7");
    expect(selectSafeModeWinner([b, a])?.roomName).toBe("W5N7");
  });

  it("整体重排输入顺序 → winner 不变", () => {
    const a = candidate({ roomName: "W4N1", urgency: 1, minThreatRangeToCore: 4 });
    const b = candidate({ roomName: "W4N2", urgency: 1, minThreatRangeToCore: 4 });
    const c = candidate({ roomName: "W4N3", urgency: 2, minThreatRangeToCore: 1 });
    const expected = selectSafeModeWinner([a, b, c])?.roomName;
    expect(expected).toBe("W4N1"); // 同分候选取字典序更小者
    for (const perm of [
      [b, a, c],
      [c, b, a],
      [c, a, b],
    ]) {
      expect(selectSafeModeWinner(perm)?.roomName).toBe(expected);
    }
  });
});

describe("safeModeUrgency — 原因合并取最紧急", () => {
  it("多原因命中时取最小紧迫级", () => {
    expect(safeModeUrgency(["fleetLossFuse", "coreBeingDestroyed"])).toBe(0);
    expect(safeModeUrgency(["coreBreached", "fleetLossFuse"])).toBe(1);
  });
});

// ─── 系统级接线：多房候选同 tick 只发出一次 Safe Mode intent ───

/** 无塔 + 威胁近核 + 有次数的候选房（核心突破判据）。 */
function breachedRoom(roomName: string, range = 3): any {
  const controller: any = {
    id: `ctrl_${roomName}`,
    my: true,
    level: 4,
    safeMode: 0,
    safeModeCooldown: 0,
    safeModeAvailable: 1,
    activateSafeMode: vi.fn(() => OK),
    pos: mockStructure("spawn", { id: `anchor_${roomName}` }).pos,
  };
  const threat: any = {
    id: `threat_${roomName}`,
    name: `threat_${roomName}`,
    pos: { x: 25, y: 25, roomName, getRangeTo: vi.fn(() => range) },
    body: [{ type: "attack", hits: 100 }],
    hits: 1000,
    hitsMax: 1000,
    owner: { username: "invader" },
  };
  const snap = mockSnapshot({
    roomName,
    rcl: 3,
    towers: [],
    threatCreeps: [threat],
    hostileCreeps: [threat],
    controller,
    spawns: [mockStructure("spawn", { id: `spawn_${roomName}`, hits: 5000, hitsMax: 5000 })],
  });
  // 锚点 pos 的 getRangeTo 决定仲裁次级排序证据（威胁距核心距离）。
  (snap.spawns[0]!.pos as any).getRangeTo = vi.fn(() => range);
  return snap;
}

describe("tower-defense — Safe Mode 全局仲裁接线", () => {
  it("两房同 tick 命中 → 只对紧迫级更高的房间发出一次 activateSafeMode", () => {
    // W-far 无塔威胁距离 5（coreBreached=1）；W-destroyed 有塔且 spawn 正被拆毁（urgency 0）。
    const farRoom = breachedRoom("W9N9", 5);
    const destroyedRoom = breachedRoom("W9N8", 3);
    // 有塔分支需要 spawn 受损 + 攻击者贴身才构成 coreBeingDestroyed。
    destroyedRoom.towers = [makeEmptyTower("t1")];
    destroyedRoom.spawns = [mockStructure("spawn", { id: "s", hits: 100, hitsMax: 5000 })];
    const ctx = mockRoomStateCtx([farRoom, destroyedRoom]);

    towerDefenseSystem.run(ctx);

    expect(farRoom.controller.activateSafeMode).not.toHaveBeenCalled();
    expect(destroyedRoom.controller.activateSafeMode).toHaveBeenCalledTimes(1);
    const farCounters = safeModeCounters("W9N9");
    expect(farCounters.suppressed).toBe(1);
    expect(farCounters.lastWinner).toBe("W9N8");
  });

  it("重排 snapshot 顺序 → winner 不变（排序键决定保护谁，而非遍历顺序）", () => {
    const near = breachedRoom("W9N1", 2);
    const far = breachedRoom("W9N2", 7);
    towerDefenseSystem.run(mockRoomStateCtx([far, near]));
    expect(near.controller.activateSafeMode).toHaveBeenCalledTimes(1);
    expect(far.controller.activateSafeMode).not.toHaveBeenCalled();

    resetGlobals();
    delete (globalThis as any).repairRooms;
    delete (globalThis as any).threatUnhandledAt;
    const near2 = breachedRoom("W9N1", 2);
    const far2 = breachedRoom("W9N2", 7);
    towerDefenseSystem.run(mockRoomStateCtx([near2, far2]));
    expect(near2.controller.activateSafeMode).toHaveBeenCalledTimes(1);
    expect(far2.controller.activateSafeMode).not.toHaveBeenCalled();
  });

  it("API 返回非 OK → 记录原始返回码；落选房不记 suppressed（winner 已尝试）", () => {
    const room = breachedRoom("W9N3");
    room.controller.activateSafeMode = vi.fn(() => -15);
    towerDefenseSystem.run(mockRoomStateCtx([room]));
    const counters = safeModeCounters("W9N3");
    expect(counters.tried).toBe(1);
    expect(counters.codes["-15"]).toBe(1);
  });

  it("前置不齐（无次数）→ guardMiss++ 且不进候选、不发调用", () => {
    const room = breachedRoom("W9N4");
    room.controller.safeModeAvailable = 0;
    towerDefenseSystem.run(mockRoomStateCtx([room]));
    const counters = safeModeCounters("W9N4");
    expect(counters.guardMiss).toBe(1);
    expect(counters.tried).toBe(0);
    expect(room.controller.activateSafeMode).not.toHaveBeenCalled();
  });
});

function makeEmptyTower(id: string): any {
  const tower = mockStructure("tower", { id, energy: 0, capacity: 1000 });
  tower.attack = vi.fn(() => OK);
  tower.repair = vi.fn(() => OK);
  tower.pos.getRangeTo = vi.fn(() => 10);
  return tower;
}
