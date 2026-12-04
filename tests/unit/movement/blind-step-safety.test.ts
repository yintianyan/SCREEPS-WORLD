/**
 * 直走回退的落点安全检查 — 预算拒签/限频降级时不朝墙/结构撞（评审修正）。
 *
 * 背景：预算拒签或限频降级的回退是"沿旧路径一步，否则 getDirectionTo 直走"。
 * 纯几何方向可能落点是地形墙或静态结构 —— creep 会持续顶墙浪费 intent。
 * blindStepToward 只在落点经验证可行走时才发 move intent。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stepToward, preloadStructureCache } from "../../../src/creeps/movement";
import { acquirePathBudget } from "../../../src/creeps/movement/pathfinding";
import { CONFIG } from "../../../src/config";
import { mockCreep, resetGlobals } from "../../support/factories";

const G = (): any => globalThis;

beforeEach(() => {
  resetGlobals();
  vi.clearAllMocks();
  G().Game.time = 1000;
  (CONFIG.movement as any).trafficManager = true;
  // 关闭帝国预算闸以隔离单房限频路径（本文件聚焦 overBudget 分支）。
  (CONFIG.movement.pathBudget as any).enabled = false;
  // 单房限频预算 = 1：先消耗掉，stepToward 即走 overBudget 降级分支。
  (CONFIG.movement as any).maxSearchesPerRoomPerTick = 1;
});

function makeCreep(cx: number, cy: number): any {
  const creep = mockCreep({ name: "c1", role: "hauler", mode: "commute", home: "W7N4" });
  creep.pos = {
    x: cx,
    y: cy,
    roomName: "W7N4",
    getRangeTo: vi.fn(() => 10),
    getDirectionTo: vi.fn(() => 3), // RIGHT — 盲走落点 (cx+1, cy)
    isEqualTo: vi.fn(() => false),
  };
  creep.room = { name: "W7N4" };
  creep.fatigue = 0;
  creep.move = vi.fn(() => 0);
  return creep;
}

function setupPathFinderMock(): void {
  G().PathFinder.search = vi.fn(() => ({
    path: [{ x: 26, y: 25, roomName: "W7N4" }],
    incomplete: false,
    ops: 10,
    cost: 20,
  }));
  G().PathFinder.CostMatrix = class {
    private _data = new Uint8Array(2500);
    set(x: number, y: number, cost: number) {
      this._data[x * 50 + y] = cost;
    }
    get(x: number, y: number) {
      return this._data[x * 50 + y] ?? 0;
    }
  };
}

describe("blindStepToward — 落点障碍安全检查", () => {
  it("落点是静态结构 blocker → 不发 move intent，返回 ERR_NO_PATH（不顶墙）", () => {
    setupPathFinderMock();
    // (26,25) 预置不可通行结构（spawn → 结构缓存 cost 255）。
    preloadStructureCache(
      "W7N4",
      [{ pos: { x: 26, y: 25, roomName: "W7N4" }, structureType: "spawn" }] as any[],
      [],
    );
    acquirePathBudget("W7N4", 1); // 耗尽限频预算 → 触发降级直走
    const creep = makeCreep(25, 25);

    const result = stepToward(creep, {
      x: 30,
      y: 25,
      roomName: "W7N4",
    } as unknown as RoomPosition);

    // traffic 模式下 move intent 在 tick 末解算 — 这里以返回码 + 无降级意图为准。
    expect(result).toBe(ERR_NO_PATH);
  });

  it("落点无障碍 → 直走正常登记 move intent（降级不冻结 creep）", () => {
    setupPathFinderMock();
    preloadStructureCache("W7N4", [], []);
    acquirePathBudget("W7N4", 1);
    const creep = makeCreep(25, 25);

    const result = stepToward(creep, {
      x: 30,
      y: 25,
      roomName: "W7N4",
    } as unknown as RoomPosition);

    expect(result).toBe(OK);
  });
});
