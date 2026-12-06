/** min-cut 周界与已建墙的关系 — 复用旧墙、远矿方向开口、清理遗墙。 */
import { beforeEach, describe, expect, it } from "vitest";
import { resetGlobals } from "../../support/factories";
import {
  memoizedPerimeter,
  remoteGateAnchors,
  roomDirection,
  staleBarrierPositions,
} from "../../../src/systems/military/defense-planner";

const pack = (x: number, y: number) => x * 50 + y;
const open = () => false;

describe("roomDirection — 房间坐标方向", () => {
  it("W 数大在西、S 数大在南；同房为零", () => {
    expect(roomDirection("W37S58", "W38S58")).toEqual({ dx: -1, dy: 0 });
    expect(roomDirection("W37S58", "W36S58")).toEqual({ dx: 1, dy: 0 });
    expect(roomDirection("W37S58", "W37S57")).toEqual({ dx: 0, dy: -1 });
    expect(roomDirection("W37S58", "W36S59")).toEqual({ dx: 1, dy: 1 });
    expect(roomDirection("W37S58", "W37S58")).toEqual({ dx: 0, dy: 0 });
    // 跨 0 经线/赤道也不翻号
    expect(roomDirection("W0N0", "E0N0")).toEqual({ dx: 1, dy: 0 });
    expect(roomDirection("W1N0", "W1S0")).toEqual({ dx: 0, dy: 1 });
  });
});

describe("remoteGateAnchors — 远矿方向的周界锚点", () => {
  it("直线相邻取朝向那一边、离 hub 步数最近的非墙出口格；对角取对应角", () => {
    const hub = { x: 20, y: 30 };
    const [east, north, northEast] = remoteGateAnchors(
      "W37S58",
      ["W36S58", "W37S57", "W36S57"],
      open,
      hub,
    );
    expect(east).toEqual({ x: 49, y: 30 });
    expect(north).toEqual({ x: 20, y: 0 });
    // 对角：代价 = 到 hub 步数 + 3 × 离角点 Chebyshev 距离 —— 贴边的角点优先，
    // 免得锚点滑进周界圈内就开不出通行口。
    expect(northEast).toEqual({ x: 49, y: 0 });
  });

  it("边上的自然墙让开：退到同一侧的下一个可达格", () => {
    const hub = { x: 20, y: 30 };
    const isWall = (x: number, y: number) => x === 49 && y >= 28 && y <= 32;
    const [east] = remoteGateAnchors("W37S58", ["W36S58"], isWall, hub);
    expect(east).toEqual({ x: 49, y: 27 });
  });

  it("同方向的多个远矿共用一个锚点；无 hub 不给锚点", () => {
    const hub = { x: 20, y: 30 };
    expect(remoteGateAnchors("W37S58", ["W36S58", "W35S58"], open, hub).length).toBe(1);
    expect(remoteGateAnchors("W37S58", ["W36S58", "W37S57"], open, hub).length).toBe(2);
    expect(remoteGateAnchors("W37S58", ["W36S58"], open, undefined)).toEqual([]);
    expect(remoteGateAnchors("W37S58", ["W37S58"], open, hub)).toEqual([]);
  });
});

describe("staleBarrierPositions — 不在割集上的遗墙", () => {
  const cut = [{ x: 10, y: 10 }];
  const structurePositions = new Set([pack(20, 20)]);

  it("割集上的保留；割集外空地上的 wall / 独立 rampart 都算遗墙", () => {
    const walls = new Set([pack(10, 10), pack(11, 10), pack(30, 30)]);
    const ramparts = new Set([pack(10, 10), pack(12, 10)]);
    expect(staleBarrierPositions(cut, walls, ramparts, new Set())).toEqual([
      pack(11, 10),
      pack(12, 10),
      pack(30, 30),
    ]);
  });

  it("蓝图 footprint 上的不算", () => {
    const walls = new Set([pack(20, 20)]);
    expect(staleBarrierPositions(cut, walls, new Set(), structurePositions)).toEqual([]);
  });
});

describe("defense-planner — 已建墙进签名与遗墙清理（整链）", () => {
  const EXIT_TILES = Array.from({ length: 50 }, (_, y) => ({ x: 0, y }));

  function mount(snapshot: any, roomOverrides: Record<string, unknown> = {}) {
    (globalThis as any).Game.rooms = {
      W7N4: {
        getTerrain: () => ({ get: () => 0 }),
        find: (type: number) => (type === FIND_EXIT ? EXIT_TILES : []),
        lookForAt: () => [],
        ...roomOverrides,
      },
    };
    (globalThis as any).Memory = {
      rooms: { W7N4: { buildQueue: [], layout: { anchor: 25 * 50 + 25 } } },
      kernel: {},
    };
    (globalThis as any).Game.cpu.bucket = 10000;
    return snapshot;
  }

  async function run(snapshot: any) {
    const { defensePlannerSystem } = await import("../../../src/systems/military/defense-planner");
    defensePlannerSystem.run({
      snapshots: () => [snapshot],
      globalSiteCount: 0,
      budget: { tier: "healthy" },
    } as any);
    return (globalThis as any).Memory.rooms.W7N4.buildQueue;
  }

  beforeEach(() => {
    resetGlobals();
    const g = globalThis as any;
    delete g.__exitCache;
    delete g.__minCutCache;
    g.Game.time = (g.Game.time ?? 0) + 7;
  });

  it("签名含已建屏障：墙数变化后缓存失效、割集重算并沿用已建那格", async () => {
    const snapshot = mount({
      roomName: "W7N4",
      rcl: 7,
      sources: [{ id: "s1", pos: { x: 20, y: 20 } }],
      controller: { pos: { x: 30, y: 30 } },
      spawns: [{ pos: { x: 25, y: 25 }, id: "sp1" }],
      extensions: [],
      towers: [{ pos: { x: 24, y: 24 }, id: "tw1" }],
      containers: [],
      roads: [],
      walls: [],
      ramparts: [],
      labs: [],
      links: [],
      storage: { pos: { x: 22, y: 22 }, id: "st1" },
      constructionSites: [],
      myConstructionSites: [],
      threatCreeps: [],
    });
    await run(snapshot);
    const cached = (globalThis as any).__minCutCache.W7N4;
    expect(cached.signature).toContain("built:");
    expect(cached.signature).not.toContain("built:525");
  });

  /** 把割集上的格全部标成已建 wall，外加一个圈外遗墙；lookForAt 如实返回格上结构。 */
  async function mountBuiltOut(snapshot: any, extraStale: [number, number][]) {
    const destroyed: string[] = [];
    await run(snapshot);
    const cut: { x: number; y: number }[] = (globalThis as any).__minCutCache.W7N4.result
      .rampartPositions;
    const walls = new Map<number, any>();
    const mk = (x: number, y: number) => {
      const wall = {
        structureType: STRUCTURE_WALL,
        destroy: () => {
          walls.delete(x * 50 + y);
          destroyed.push(`${x},${y}`);
          return OK;
        },
      };
      walls.set(x * 50 + y, wall);
      return wall;
    };
    for (const p of cut) mk(p.x, p.y);
    for (const [x, y] of extraStale) mk(x, y);
    const sync = () => {
      snapshot.walls = [...walls.entries()].map(([packed]) => ({
        pos: { x: Math.floor(packed / 50), y: packed % 50 },
        id: `w-${packed}`,
      }));
    };
    sync();
    (globalThis as any).Game.rooms.W7N4.lookForAt = (_t: number, x: number, y: number) => {
      const w = walls.get(x * 50 + y);
      return w ? [w] : [];
    };
    // 割集任务全部建成（队列里不再有未完成的 mincut 任务）。
    for (const t of (globalThis as any).Memory.rooms.W7N4.buildQueue) {
      if (t.key.startsWith("defense.mincut.")) t.state = "done";
    }
    return { cut, sync, destroyed };
  }
  function baseSnapshot(over: Record<string, unknown> = {}) {
    return mount({
      roomName: "W7N4",
      rcl: 7,
      sources: [{ id: "s1", pos: { x: 20, y: 20 } }],
      controller: { pos: { x: 30, y: 30 } },
      spawns: [{ pos: { x: 25, y: 25 }, id: "sp1" }],
      extensions: [],
      towers: [{ pos: { x: 24, y: 24 }, id: "tw1" }],
      containers: [],
      roads: [],
      walls: [],
      ramparts: [],
      labs: [],
      links: [],
      storage: { pos: { x: 22, y: 22 }, id: "st1" },
      constructionSites: [],
      myConstructionSites: [],
      threatCreeps: [],
      ...over,
    });
  }

  it("割集全部落地后，割集外的空地遗墙被拆", async () => {
    const snapshot = baseSnapshot();
    const { sync, destroyed } = await mountBuiltOut(snapshot, [
      [11, 10],
      [12, 10],
      [13, 10],
    ]);
    // 每次规划最多拆 2 格；跑够几轮，三格遗墙都必须被拆掉。
    for (let i = 0; i < 6; i++) {
      sync();
      await run(snapshot);
    }
    expect(destroyed.sort()).toEqual(["11,10", "12,10", "13,10"]);
  });

  it("通行口位置上立着的 wall 被拆掉，同一格补上 rampart 任务", async () => {
    // container 在核心团块之外 ⇒ 周界必须给它开通行口；整条割集都是 wall 时口开不了。
    const snapshot = baseSnapshot({ containers: [{ pos: { x: 6, y: 6 }, id: "c1" }] });
    const { sync, destroyed } = await mountBuiltOut(snapshot, []);
    // 第一轮只拆墙（入队发生在拆墙之前，那时格上还是墙）；下一轮墙没了才补 rampart 任务。
    sync();
    await run(snapshot);
    sync();
    await run(snapshot);
    const queue = (globalThis as any).Memory.rooms.W7N4.buildQueue;
    expect(destroyed.length).toBeGreaterThan(0);
    for (const p of destroyed) {
      const [x, y] = p.split(",");
      expect(queue.some((t: any) => t.key === `defense.mincut.rampart.${x}.${y}`)).toBe(true);
    }
    // 没拆过的格不会以 rampart 重新入队（已建 wall 的割集格跳过）。
    expect(
      queue.filter(
        (t: any) =>
          String(t.key).startsWith("defense.mincut.rampart.") &&
          destroyed.every(p => t.key !== `defense.mincut.rampart.${p.replace(",", ".")}`),
      ),
    ).toEqual([]);
  });
});

describe("memoizedPerimeter — 周界划分记忆", () => {
  it("同一房同一指纹不重算；指纹变了才重算；不同房互不干扰", () => {
    const empty = { walls: [], ramparts: [] };
    let calls = 0;
    const compute = () => {
      calls++;
      return empty;
    };
    expect(memoizedPerimeter("W7N4", "a", compute)).toBe(empty);
    expect(memoizedPerimeter("W7N4", "a", compute)).toBe(empty);
    expect(calls).toBe(1);
    expect(memoizedPerimeter("W7N4", "b", compute)).toBe(empty);
    expect(calls).toBe(2);
    expect(memoizedPerimeter("W8N4", "b", compute)).toBe(empty);
    expect(calls).toBe(3);
  });
});
