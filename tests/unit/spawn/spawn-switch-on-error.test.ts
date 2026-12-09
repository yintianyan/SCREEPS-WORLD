/**
 * spawnCreep 非常规错误的换号语义单测。
 *
 * 线上实证（W5N8 崩塌复盘）：spawn1 被引擎置 off（spawnCreep 恒 -14）时，
 * 旧实现"所有其他错误"分支只 retries++ 不换号——后续请求全部撞死在同一坏
 * spawn 上直到烧穿隔离名单，健康 spawn2/3 永远轮不上 ⇒ 队列全员隔离、
 * 人口归零死锁。修复：其他错误分支也 spawnIdx++，坏 spawn 每拍只消耗一次
 * 重试计数，后续请求立即落到健康 spawn。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { trySpawn } from "../../../src/systems/room/spawn-manager";
import { mockSnapshot, resetGlobals, mockPos } from "../../support/factories";

const ROOM = "W7N4";
const ERR_RCL_NOT_ENOUGH = -14;
const ERR_NOT_ENOUGH_ENERGY = -6;

function mockSpawn(behavior: () => number, id: string): StructureSpawn {
  return {
    id,
    structureType: "spawn",
    spawning: null,
    room: { energyAvailable: 1300, energyCapacityAvailable: 1300 },
    spawnCreep: vi.fn(behavior),
    pos: mockPos(),
  } as unknown as StructureSpawn;
}

function makeRequest(key: string): SpawnRequest {
  return {
    key,
    role: "hauler",
    home: ROOM,
    priority: 1,
    survival: false,
    // [carry,carry,move,move] = 200 能量，1300 预算下全部闸门放行。
    body: ["carry", "carry", "move", "move"] as BodyPartConstant[],
    memory: { role: "hauler", home: ROOM, mode: "acquire" } as CreepMemory,
    createdAt: (globalThis as unknown as { Game: { time: number } }).Game.time,
    retries: 0,
  };
}

beforeEach(() => {
  resetGlobals();
  Memory.rooms[ROOM] = { colonyState: "normal", economyPressure: 0 };
});

describe("spawnCreep 非常规错误 — 换号", () => {
  it("spawn1 恒 -14（被 off）、spawn2 健康 ⇒ 第二条请求落到 spawn2 成功，首条仅 retries+1 留队", () => {
    const bad = mockSpawn(() => ERR_RCL_NOT_ENOUGH, "sp1");
    const good = mockSpawn(() => 0, "sp2");
    const first = makeRequest("hauler:W7N4:0");
    const second = makeRequest("hauler:W7N4:1");
    const queue = [first, second];

    trySpawn(mockSnapshot({ spawns: [bad, good] }), queue, 3, 1, false);

    expect(bad.spawnCreep).toHaveBeenCalledTimes(1); // 坏 spawn 每拍只消耗一次尝试
    expect(good.spawnCreep).toHaveBeenCalledTimes(1); // 健康 spawn 接住后续请求
    expect(first.retries).toBe(1); // 重试计数语义不变
    expect(queue.map(r => r.key)).toEqual(["hauler:W7N4:0"]); // 成功的出队，失败的留队
  });

  it("两个坏 spawn、三条请求 ⇒ 每个坏 spawn 各消耗一次尝试，请求各自 retries+1 留队", () => {
    const bad1 = mockSpawn(() => -1, "sp1");
    const bad2 = mockSpawn(() => ERR_RCL_NOT_ENOUGH, "sp2");
    const a = makeRequest("hauler:W7N4:0");
    const b = makeRequest("hauler:W7N4:1");
    const c = makeRequest("hauler:W7N4:2");
    const queue = [a, b, c];

    trySpawn(mockSnapshot({ spawns: [bad1, bad2] }), queue, 3, 1, false);

    expect(bad1.spawnCreep).toHaveBeenCalledTimes(1);
    expect(bad2.spawnCreep).toHaveBeenCalledTimes(1);
    expect(a.retries).toBe(1);
    expect(b.retries).toBe(1);
    expect(c.retries).toBe(0); // spawn 用尽，第三条本拍未被尝试
    expect(queue).toHaveLength(3); // 无成功 ⇒ 全部留队
  });

  it("回归：ERR_NOT_ENOUGH_ENERGY 不换号（能量是全房问题，换 spawn 无意义）", () => {
    const poor = mockSpawn(() => ERR_NOT_ENOUGH_ENERGY, "sp1");
    const other = mockSpawn(() => 0, "sp2");
    const queue = [makeRequest("hauler:W7N4:0"), makeRequest("hauler:W7N4:1")];

    trySpawn(mockSnapshot({ spawns: [poor, other] }), queue, 3, 1, false);

    expect(poor.spawnCreep).toHaveBeenCalledTimes(2); // 两条请求都在同一 spawn 上尝试
    expect(other.spawnCreep).not.toHaveBeenCalled();
    expect(queue).toHaveLength(2);
  });

  it("回归：ERR_BUSY 仍换号（防御性分支既有语义）", () => {
    const busy = mockSpawn(() => -4, "sp1");
    const good = mockSpawn(() => 0, "sp2");
    const queue = [makeRequest("hauler:W7N4:0"), makeRequest("hauler:W7N4:1")];

    trySpawn(mockSnapshot({ spawns: [busy, good] }), queue, 3, 1, false);

    expect(good.spawnCreep).toHaveBeenCalledTimes(1);
    expect(queue.map(r => r.key)).toEqual(["hauler:W7N4:0"]);
  });
});
