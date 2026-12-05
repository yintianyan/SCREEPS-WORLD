/** 周界形态划分契约 — wall 主体 + rampart 通行口，且围城后自有物流仍通。 */
import { describe, expect, it } from "vitest";
import { planPerimeter } from "../../../src/domain/defense/perimeter";

const pack = (x: number, y: number) => x * 50 + y;
const DIRS8: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** 独立 BFS（引擎真规则：8 邻接、只判目标格），不复用被测实现。 */
function reach(
  seeds: readonly { x: number; y: number }[],
  barrier: ReadonlySet<number>,
  isWall: (x: number, y: number) => boolean = () => false,
): Set<number> {
  const seen = new Set<number>();
  const q: number[] = [];
  for (const s of seeds) {
    const p = pack(s.x, s.y);
    if (isWall(s.x, s.y) || barrier.has(p)) continue;
    if (!seen.has(p)) {
      seen.add(p);
      q.push(p);
    }
  }
  let h = 0;
  while (h < q.length) {
    const p = q[h++]!;
    const x = Math.floor(p / 50);
    const y = p % 50;
    for (const [dx, dy] of DIRS8) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
      const np = pack(nx, ny);
      if (seen.has(np) || barrier.has(np) || isWall(nx, ny)) continue;
      seen.add(np);
      q.push(np);
    }
  }
  return seen;
}

/** (25,25) 外围 Chebyshev 距离 3 的方环，24 格 —— 8 邻接下确实封闭。 */
function ring(cx: number, cy: number, r: number) {
  const out: { x: number; y: number }[] = [];
  for (let x = cx - r; x <= cx + r; x++) {
    for (let y = cy - r; y <= cy + r; y++) {
      if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) === r) out.push({ x, y });
    }
  }
  return out;
}

const open = () => false;

describe("planPerimeter — 形态划分", () => {
  it("割集不丢格：walls ∪ ramparts 恰好等于割集，且互不相交", () => {
    const cut = ring(25, 25, 3);
    const plan = planPerimeter(cut, open, new Set(), [{ x: 10, y: 10 }], { x: 25, y: 25 }, 8);
    const all = [...plan.walls, ...plan.ramparts].map(p => pack(p.x, p.y));
    expect(all.length).toBe(cut.length);
    expect(new Set(all).size).toBe(cut.length);
    expect(new Set(all)).toEqual(new Set(cut.map(p => pack(p.x, p.y))));
  });

  it("已被结构占用的割集格必须是 rampart（wall 与结构互斥）", () => {
    const cut = ring(25, 25, 3);
    const occupied = new Set([pack(25, 22), pack(28, 25)]);
    const plan = planPerimeter(cut, open, occupied, [], { x: 25, y: 25 }, 8);
    const ramp = new Set(plan.ramparts.map(p => pack(p.x, p.y)));
    expect(ramp.has(pack(25, 22))).toBe(true);
    expect(ramp.has(pack(28, 25))).toBe(true);
  });

  it("无 storage 时全部退化为 rampart —— 无从验证连通性，宁可付衰减也不堵死自己", () => {
    const cut = ring(25, 25, 3);
    const plan = planPerimeter(cut, open, new Set(), [{ x: 10, y: 10 }], undefined, 8);
    expect(plan.walls.length).toBe(0);
    expect(plan.ramparts.length).toBe(cut.length);
  });

  it("主体用 wall：无锚点需要穿越时不白开 rampart（衰减税最小化）", () => {
    const cut = ring(25, 25, 3);
    const plan = planPerimeter(cut, open, new Set(), [], { x: 25, y: 25 }, 8);
    expect(plan.ramparts.length).toBe(0);
    expect(plan.walls.length).toBe(cut.length);
  });
});

describe("planPerimeter — 围城后自有物流仍通（构造性保证）", () => {
  it("圈外锚点：全 wall 会关死它，划分后必须能走到 storage", () => {
    const cut = ring(25, 25, 3);
    const hub = { x: 25, y: 25 };
    const anchor = { x: 10, y: 10 };
    // 先证明全 wall 确实关死锚点 —— 否则本用例没有判别力。
    const allWall = new Set(cut.map(p => pack(p.x, p.y)));
    expect(reach([anchor], allWall).has(pack(hub.x, hub.y))).toBe(false);

    const plan = planPerimeter(cut, open, new Set(), [anchor], hub, 8);
    // 自有 creep 可穿 rampart，故只把 wall 当障碍。
    const wallOnly = new Set(plan.walls.map(p => pack(p.x, p.y)));
    expect(reach([anchor], wallOnly).has(pack(hub.x, hub.y))).toBe(true);
    expect(plan.ramparts.length).toBeGreaterThan(0);
    expect(plan.ramparts.length).toBeLessThanOrEqual(8);
  });

  it("多个分散锚点：每一个都要能到 storage", () => {
    const cut = ring(25, 25, 4);
    const hub = { x: 25, y: 25 };
    const anchors = [
      { x: 5, y: 5 },
      { x: 45, y: 45 },
      { x: 5, y: 45 },
    ];
    const plan = planPerimeter(cut, open, new Set(), anchors, hub, 8);
    const wallOnly = new Set(plan.walls.map(p => pack(p.x, p.y)));
    for (const a of anchors) {
      expect(reach([a], wallOnly).has(pack(hub.x, hub.y))).toBe(true);
    }
  });

  it("圈内锚点不需要开口（本来就连通）", () => {
    const cut = ring(25, 25, 4);
    const plan = planPerimeter(cut, open, new Set(), [{ x: 25, y: 24 }], { x: 25, y: 25 }, 8);
    expect(plan.ramparts.length).toBe(0);
  });

  it("自然墙就到不了 storage 的锚点不会让划分死循环", () => {
    const cut = ring(25, 25, 3);
    // (2,2) 被自然墙四面围死，与 hub 天然不连通。
    const isWall = (x: number, y: number) =>
      (x === 1 || x === 3) && y >= 1 && y <= 3 ? true : (y === 1 || y === 3) && x >= 1 && x <= 3;
    const plan = planPerimeter(cut, isWall, new Set(), [{ x: 2, y: 2 }], { x: 25, y: 25 }, 8);
    expect(plan.walls.length + plan.ramparts.length).toBe(cut.length);
  });
});

describe("planPerimeter — 对敌方仍然封闭", () => {
  it("wall 与 rampart 都挡敌人：核心相邻格从圈外不可达", () => {
    const cut = ring(25, 25, 3);
    const hub = { x: 25, y: 25 };
    const plan = planPerimeter(cut, open, new Set(), [{ x: 10, y: 10 }], hub, 8);
    // 敌方视角：rampart 非公有 ⇒ 也是障碍。
    const enemyBarrier = new Set([...plan.walls, ...plan.ramparts].map(p => pack(p.x, p.y)));
    const outside = reach([{ x: 10, y: 10 }], enemyBarrier);
    for (const [dx, dy] of DIRS8) {
      expect(outside.has(pack(hub.x + dx, hub.y + dy))).toBe(false);
    }
  });
});
describe("planPerimeter — 锚点落在割集上", () => {
  it("割集上的锚点强制 rampart，且仍要验证它连通到 storage", () => {
    const cut = ring(25, 25, 3);
    const anchor = { x: 25, y: 22 }; // 恰在环上
    expect(cut.some(p => p.x === anchor.x && p.y === anchor.y)).toBe(true);
    const occupied = new Set([pack(anchor.x, anchor.y)]);
    const plan = planPerimeter(cut, open, occupied, [anchor], { x: 25, y: 25 }, 8);
    const ramp = new Set(plan.ramparts.map(p => pack(p.x, p.y)));
    expect(ramp.has(pack(anchor.x, anchor.y))).toBe(true);
    const wallOnly = new Set(plan.walls.map(p => pack(p.x, p.y)));
    expect(reach([anchor], wallOnly).has(pack(25, 25))).toBe(true);
  });

  it("割集上多个锚点：都被强制 rampart 且都连通", () => {
    const cut = ring(25, 25, 4);
    const anchors = [
      { x: 25, y: 21 },
      { x: 29, y: 25 },
    ];
    const occupied = new Set(anchors.map(a => pack(a.x, a.y)));
    const plan = planPerimeter(cut, open, occupied, anchors, { x: 25, y: 25 }, 8);
    const wallOnly = new Set(plan.walls.map(p => pack(p.x, p.y)));
    for (const a of anchors) {
      expect(reach([a], wallOnly).has(pack(25, 25))).toBe(true);
    }
  });
});

describe("planPerimeter — 通行口按绕路最短选位", () => {
  it("圈外锚点：开的口是锚点到 hub 步数和最小的一格，而不是排序第一格", () => {
    // 割集 = (25,25) 外 Chebyshev 6 的方环；外面再套一圈 Chebyshev 9 的自然墙，只在
    // (22,16) 留 1 格宽的口，并用两对墙把入口到割集之间收成 x=22 的独走廊。
    // 锚点在正北墙外 ⇒ 只能从顶边中段接近割集。按排序取第一格会取到西北角的 (19,19)，
    // 那一格离锚点远 4 步；按步数选则落在顶边中段。
    const cut = ring(25, 25, 6);
    const outer = new Set(ring(25, 25, 9).map(p => pack(p.x, p.y)));
    outer.delete(pack(22, 16));
    for (const [x, y] of [
      [21, 17],
      [23, 17],
      [21, 18],
      [23, 18],
    ] as const)
      outer.add(pack(x, y));
    const isWall = (x: number, y: number) => outer.has(pack(x, y));
    const anchor = { x: 22, y: 10 };
    const plan = planPerimeter(cut, isWall, new Set(), [anchor], { x: 25, y: 25 }, 8);
    const ramp = plan.ramparts.map(p => pack(p.x, p.y));
    expect(ramp.length).toBe(1);
    expect([pack(21, 19), pack(22, 19), pack(23, 19)]).toContain(ramp[0]);
    expect(ramp[0]).not.toBe(pack(19, 19));
    // 开了之后锚点确实能走到 hub
    const after = reach([anchor], new Set(plan.walls.map(p => pack(p.x, p.y))), isWall);
    expect(after.has(pack(25, 25))).toBe(true);
  });

  it("锚点在斜向且地形全开：口落在离锚点与 hub 都近的角上", () => {
    const cut = ring(25, 25, 6);
    const anchor = { x: 3, y: 3 };
    const plan = planPerimeter(cut, open, new Set(), [anchor], { x: 25, y: 25 }, 8);
    const ramp = plan.ramparts.map(p => pack(p.x, p.y));
    expect(ramp.length).toBe(1);
    const cost = (p: number) =>
      Math.max(Math.abs(Math.floor(p / 50) - 3), Math.abs((p % 50) - 3)) +
      Math.max(Math.abs(Math.floor(p / 50) - 25), Math.abs((p % 50) - 25));
    expect(cost(ramp[0]!)).toBe(Math.min(...cut.map(c => cost(pack(c.x, c.y)))));
    expect(ramp[0]).toBeLessThan(pack(19, 20));
  });
});
