/** defense-planner buildQueue 积压回归测试。 */
import { beforeEach, describe, expect, it } from "vitest";
import { resetGlobals } from "../../support/factories";
import { CONFIG } from "../../../src/config";

// defense-planner 不是纯函数模块 — addCoreRampartCoverage 内部直接操作 queue。
// 通过 mock Game + Memory 测试其入队行为是否遵守 maxBackgroundQueuedPerRoom 和 queuedAt。

const MAX_BG = CONFIG.construction.maxBackgroundQueuedPerRoom;

function makeSnapshot(rcl = 7, containerPos = { x: 21, y: 20 }): any {
  return {
    roomName: "W7N4",
    rcl,
    sources: [{ id: "s1", pos: { x: 20, y: 20 } }],
    controller: { pos: { x: 30, y: 30 } },
    spawns: [{ pos: { x: 25, y: 25 }, id: "sp1" }],
    extensions: Array.from({ length: 50 }, (_, i) => ({
      pos: { x: 26 + (i % 10), y: 26 + Math.floor(i / 10) },
    })),
    towers: [{ pos: { x: 24, y: 24 }, id: "tw1" }],
    containers: [{ pos: containerPos, id: "c1" }],
    roads: [],
    walls: [],
    ramparts: [],
    labs: [],
    links: [{ pos: { x: 23, y: 23 }, id: "l1" }],
    storage: { pos: { x: 22, y: 22 }, id: "st1" },
    constructionSites: [],
    myConstructionSites: [],
    threatCreeps: [],
  };
}

/** 左边界出口格 —— getCachedExits 走 room.find(FIND_EXIT)，夹具必须返回出口，
 *  否则 computeMinCutDefense 的 exitPositions 为空、直接 complete:false 走不到周界分支。 */
const EXIT_TILES = Array.from({ length: 12 }, (_, i) => ({ x: 0, y: 14 + i }));

/** 清掉跨用例残留的 heap 缓存（globalCache 就是 globalThis，且同一 Game.time 必命中缓存）。 */
function clearDefenseCaches(): void {
  const g = globalThis as any;
  delete g.__exitCache;
  delete g.__minCutCache;
}

describe("defense-planner — buildQueue 积压防护", () => {
  beforeEach(() => {
    resetGlobals();
    clearDefenseCaches();
    (globalThis as any).RawMemory = { segments: {} };
    (globalThis as any).Game.time = 82812000;
  });

  it("addCoreRampartCoverage 设置 queuedAt", async () => {
    // 直接验证 defense-planner 模块的入队行为
    const { defensePlannerSystem } = await import("../../../src/systems/military/defense-planner");
    const snapshot = makeSnapshot(7);
    (globalThis as any).Game.rooms = {
      W7N4: {
        getTerrain: () => ({ get: () => 0 }),
        find: () => [],
        lookForAt: () => [],
      },
    };
    (globalThis as any).Memory = {
      rooms: { W7N4: { buildQueue: [], layout: { anchor: 25 * 50 + 25 } } },
      kernel: {},
    };
    // P3 系统在 healthy 下运行
    const ctx: any = {
      snapshots: () => [snapshot],
      globalSiteCount: 0,
      budget: { tier: "healthy" },
    };
    (globalThis as any).Game.cpu.bucket = 10000;

    defensePlannerSystem.run(ctx);

    const queue = (globalThis as any).Memory.rooms.W7N4.buildQueue;
    expect(queue.length).toBeGreaterThan(0);
    // 每个入队的任务必须有 queuedAt
    for (const task of queue) {
      expect(task.queuedAt).toBeDefined();
      expect(typeof task.queuedAt).toBe("number");
      expect(task.queuedAt).toBe((globalThis as any).Game.time);
    }
  });

  it("addCoreRampartCoverage 遵守 maxBackgroundQueuedPerRoom 上限", async () => {
    const { defensePlannerSystem } = await import("../../../src/systems/military/defense-planner");
    const snapshot = makeSnapshot(7);
    (globalThis as any).Game.rooms = {
      W7N4: {
        getTerrain: () => ({ get: () => 0 }),
        find: () => [],
        lookForAt: () => [],
      },
    };
    // 预填充队列到上限
    const preFilled = Array.from({ length: MAX_BG }, (_, i) => ({
      key: `existing.rampart.${i}`,
      pos: { x: 1 + i, y: 1, roomName: "W7N4" },
      structureType: "rampart",
      priority: 2,
      state: "queued" as const,
      attempts: 0,
      retryAt: 0,
      queuedAt: 1000,
    }));
    (globalThis as any).Memory = {
      rooms: { W7N4: { buildQueue: preFilled, layout: { anchor: 25 * 50 + 25 } } },
      kernel: {},
    };
    (globalThis as any).Game.cpu.bucket = 10000;

    const ctx: any = {
      snapshots: () => [snapshot],
      globalSiteCount: 0,
      budget: { tier: "healthy" },
    };

    defensePlannerSystem.run(ctx);

    const queue = (globalThis as any).Memory.rooms.W7N4.buildQueue;
    // 不应超过 maxBackgroundQueuedPerRoom + 已有的非背景任务数（此处全为背景）
    const bgQueued = queue.filter(
      (t: any) => (t.state === "queued" || t.state === "blocked") && t.priority >= 2,
    ).length;
    expect(bgQueued).toBeLessThanOrEqual(MAX_BG);
  });

  it("周界入队顺序：通行口 rampart 必须排在 wall 之前", async () => {
    // 配额只有 16，且队列里只要还有未完成的 mincut 任务本系统就早退不补新的。
    // 若先排 wall，先建起来的会把核心封死而通行口还没入队 —— 自有 hauler 被关在
    // 自己围城外。顺序反过来，围合永远是最后一步闭合。
    const { defensePlannerSystem } = await import("../../../src/systems/military/defense-planner");
    // container 放在核心团块之外的远角 ⇒ 周界合上后它必然与 storage 断开，
    // planPerimeter 的连通性验证就得开出口；若它落在环内，本用例没有判别力。
    const snapshot = makeSnapshot(7, { x: 6, y: 6 });
    (globalThis as any).Game.rooms = {
      W7N4: {
        getTerrain: () => ({ get: () => 0 }),
        find: (type: number) => (type === FIND_EXIT ? EXIT_TILES : []),
        lookForAt: () => [],
      },
    };
    (globalThis as any).Memory = {
      rooms: { W7N4: { buildQueue: [], layout: { anchor: 25 * 50 + 25 } } },
      kernel: {},
    };
    (globalThis as any).Game.cpu.bucket = 10000;
    defensePlannerSystem.run({
      snapshots: () => [snapshot],
      globalSiteCount: 0,
      budget: { tier: "healthy" },
    } as any);

    const cut = (globalThis as any).Memory.rooms.W7N4.buildQueue.filter((t: any) =>
      String(t.key).startsWith("defense.mincut."),
    );
    const kinds = cut.map((t: any) => (String(t.key).includes(".wall.") ? "wall" : "rampart"));
    const firstWall = kinds.indexOf("wall");
    const lastRampart = kinds.lastIndexOf("rampart");

    // 通行口确实存在（container 在圈外 ⇒ 至少开一个口）
    expect(kinds).toContain("rampart");
    // 所有 rampart 都在第一个 wall 之前
    expect(lastRampart).toBeLessThan(firstWall);
  });

  it("通行口与硬墙同时存在时，配额截断只能截到硬墙尾部", async () => {
    // addCoreRampartCoverage 先于 min-cut 运行并同样受 16 名额约束，所以「只剩 1 格」
    // 那种设法会被 core 车道先吃掉名额，测不到 mincut 的截断行为 —— 这里改为直接
    // 断言：mincut 段里被截断保留下来的前缀必须包含全部通行口。
    const { defensePlannerSystem } = await import("../../../src/systems/military/defense-planner");
    const snapshot = makeSnapshot(7, { x: 6, y: 6 });
    (globalThis as any).Game.rooms = {
      W7N4: {
        getTerrain: () => ({ get: () => 0 }),
        find: (type: number) => (type === FIND_EXIT ? EXIT_TILES : []),
        lookForAt: () => [],
      },
    };
    (globalThis as any).Memory = {
      rooms: { W7N4: { buildQueue: [], layout: { anchor: 25 * 50 + 25 } } },
      kernel: {},
    };
    (globalThis as any).Game.cpu.bucket = 10000;
    defensePlannerSystem.run({
      snapshots: () => [snapshot],
      globalSiteCount: 0,
      budget: { tier: "healthy" },
    } as any);

    const mincut = (globalThis as any).Memory.rooms.W7N4.buildQueue.filter((t: any) =>
      String(t.key).startsWith("defense.mincut."),
    );
    const isWall = (t: any) => String(t.key).includes(".wall.");
    const rampCount = mincut.filter((t: any) => !isWall(t)).length;
    expect(rampCount).toBeGreaterThan(0);
    // 任意前缀里 wall 数量不得超过其之前应有的量：首个 wall 之前必须已排完全部 rampart。
    const firstWallIdx = mincut.findIndex(isWall);
    expect(mincut.slice(0, firstWallIdx).every((t: any) => !isWall(t))).toBe(true);
    expect(firstWallIdx).toBe(rampCount);
  });
});
