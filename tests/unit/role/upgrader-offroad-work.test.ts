/** upgrader 工作位让道 — 站在 road 上烧能量会占 hauler 物流道，
 *  选格须满足升级射程内/非 road/无人/非墙，非沼泽与贴供能点优先。 */
import { describe, expect, it } from "vitest";
import { pickOffRoadWorkStep } from "../../../src/creeps/roles/upgrader";

/** 9 宫格地形构造：rows[0]=y-1、rows[1]=y、rows[2]=y+1，每行 3 字符（x-1,x,x+1）。
 *  '#'=墙 '.'=平原 '~'=沼泽；road/creep 由集合指定（绝对坐标）。 */
function makeCtx(opts: {
  pos: { x: number; y: number };
  rows: [string, string, string];
  roads?: [number, number][];
  creeps?: [number, number][];
}) {
  const terrainGet = (x: number, y: number) => {
    const dx = x - opts.pos.x;
    const dy = y - opts.pos.y;
    if (dx < -1 || dx > 1 || dy < -1 || dy > 1) return 0;
    const ch = opts.rows[dy + 1]![dx + 1]!;
    if (ch === "#") return 1;
    if (ch === "~") return 2;
    return 0;
  };
  const roadSet = new Set((opts.roads ?? []).map(([x, y]) => y * 50 + x));
  const creepSet = new Set((opts.creeps ?? []).map(([x, y]) => y * 50 + x));
  return {
    terrainGet,
    isRoad: (x: number, y: number) => roadSet.has(y * 50 + x),
    hasCreep: (x: number, y: number) => creepSet.has(y * 50 + x),
  };
}

const ctrl = { x: 5, y: 38 };
const container = { x: 6, y: 37 };

describe("pickOffRoadWorkStep — 工作位让道选格", () => {
  it("站在 road 上 ⇒ 滑向最优邻格：贴供能点的 container 本格（score 100）", () => {
    // 镜像 W5N8：(7,36) road，8 邻全平原（container 可站 — 站桩 withdraw+upgrade 零通勤）
    const ctx = makeCtx({
      pos: { x: 7, y: 36 },
      rows: ["...", "...", "..."],
      roads: [[7, 36]],
    });
    const step = pickOffRoadWorkStep(
      { x: 7, y: 36 },
      ctx.terrainGet,
      ctx.isRoad,
      ctx.hasCreep,
      ctrl,
      container,
    );
    expect(step).toEqual({ dx: -1, dy: 1 });
  });

  it("非沼泽优先：供能点上沼泽时让位给次优平原", () => {
    // (6,37) 沼泽（rows[2][0]='~'），(6,36) 被 creep 占 ⇒ (7,37) score 99 胜出
    const ctx = makeCtx({
      pos: { x: 7, y: 36 },
      rows: ["...", "...", "~.."],
      roads: [[7, 36]],
      creeps: [[6, 36]],
    });
    const step = pickOffRoadWorkStep(
      { x: 7, y: 36 },
      ctx.terrainGet,
      ctx.isRoad,
      ctx.hasCreep,
      ctrl,
      container,
    );
    expect(step).toEqual({ dx: 0, dy: 1 });
  });

  it("贴供能点优先：container 在东侧时平局偏向东邻（dx=+1）", () => {
    // container 移到 (10,37)：东侧邻格 (8,35)/(8,36)/(8,37) 距 2 = score 98，
    // 西侧距 4 = 96 ⇒ 首个 98 在扫描序中为 (8,35)（dx=+1,dy=-1）
    const ctx = makeCtx({
      pos: { x: 7, y: 36 },
      rows: ["...", "...", "..."],
      roads: [[7, 36]],
    });
    const step = pickOffRoadWorkStep(
      { x: 7, y: 36 },
      ctx.terrainGet,
      ctx.isRoad,
      ctx.hasCreep,
      ctrl,
      { x: 10, y: 37 },
    );
    expect(step).toEqual({ dx: 1, dy: -1 });
  });

  it("全邻格 road/占用/墙 ⇒ undefined（维持原地，无回退风险）", () => {
    const ctx = makeCtx({
      pos: { x: 7, y: 36 },
      rows: ["##.", "###", "##."],
      roads: [
        [7, 36],
        [8, 36],
        [7, 37],
        [6, 35],
        [8, 35],
      ],
      creeps: [
        [7, 35],
        [8, 37],
      ],
    });
    const step = pickOffRoadWorkStep(
      { x: 7, y: 36 },
      ctx.terrainGet,
      ctx.isRoad,
      ctx.hasCreep,
      ctrl,
      container,
    );
    expect(step).toBeUndefined();
  });

  it("升级射程外邻格被排除（STATION_RANGE=3 约束）", () => {
    // controller 很远：(7,37) 距 Chebyshev(0,9)=9 > 3，其余同理 ⇒ undefined
    const farCtrl = { x: 7, y: 46 };
    const ctx = makeCtx({
      pos: { x: 7, y: 36 },
      rows: ["...", "...", "..."],
      roads: [[7, 36]],
    });
    const step = pickOffRoadWorkStep(
      { x: 7, y: 36 },
      ctx.terrainGet,
      ctx.isRoad,
      ctx.hasCreep,
      farCtrl,
      container,
    );
    expect(step).toBeUndefined();
  });
});
