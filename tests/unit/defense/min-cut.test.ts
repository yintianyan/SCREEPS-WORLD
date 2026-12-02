import { describe, it, expect } from "vitest";
import { computeMinCutDefense } from "../../../src/domain/layout/min-cut-defense";

/** 全开放地形。 */
const noWalls = (_x: number, _y: number): boolean => false;

/**
 * 走廊地形：只有一条宽 W 的水平走廊（y = corridorY ± halfW），其余全墙。
 * 出口在走廊两端（x=0 和 x=49）。
 */
function corridorTerrain(corridorY: number, halfWidth: number) {
  return (x: number, y: number): boolean => {
    if (x === 0 || x === 49) return false; // 出口边
    return Math.abs(y - corridorY) > halfWidth;
  };
}

/**
 * 瓶颈地形：中间有一堵墙，只留 1 格宽的通道。
 * 墙在 x=25，通道在 (25, corridorY)。
 */
function bottleneckTerrain(corridorY: number) {
  return (x: number, y: number): boolean => {
    if (x === 0 || x === 49) return false;
    if (x === 25 && y !== corridorY) return true; // 墙，只留 corridorY 通道
    return false;
  };
}

describe("min-cut-defense — 基本功能", () => {
  it("走廊地形（宽 3）：割集较小（<= 5 个 rampart 即可封锁）", () => {
    const terrain = corridorTerrain(25, 1); // 走廊 y=24,25,26
    const core = [{ x: 30, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(terrain, core, exits, 30);
    expect(result.complete).toBe(true);
    // 走廊宽 3 格，割集应该很小（<= 5，考虑图邻接结构）
    expect(result.cutSize).toBeLessThanOrEqual(5);
    expect(result.cutSize).toBeGreaterThanOrEqual(1);
    expect(result.rampartPositions.length).toBe(result.cutSize);
  });

  it("瓶颈地形（1 格通道）：割集很小（<= 2）", () => {
    const terrain = bottleneckTerrain(25);
    const core = [{ x: 30, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(terrain, core, exits, 30);
    expect(result.complete).toBe(true);
    // 瓶颈处割集应该非常小（1-2，取决于多路径汇聚）
    expect(result.cutSize).toBeLessThanOrEqual(2);
    expect(result.cutSize).toBeGreaterThanOrEqual(1);
  });

  it("割集位置不在 source/sink 上", () => {
    const terrain = corridorTerrain(25, 2);
    const core = [{ x: 35, y: 25 }];
    const exits = [
      { x: 0, y: 25 },
      { x: 0, y: 24 },
      { x: 0, y: 26 },
    ];

    const result = computeMinCutDefense(terrain, core, exits, 30);
    if (result.complete) {
      for (const pos of result.rampartPositions) {
        const isCore = core.some(c => c.x === pos.x && c.y === pos.y);
        const isExit = exits.some(e => e.x === pos.x && e.y === pos.y);
        expect(isCore).toBe(false);
        expect(isExit).toBe(false);
      }
    }
  });

  it("空输入返回 complete=false", () => {
    const r1 = computeMinCutDefense(noWalls, [], [{ x: 0, y: 25 }], 30);
    expect(r1.complete).toBe(false);

    const r2 = computeMinCutDefense(noWalls, [{ x: 25, y: 25 }], [], 30);
    expect(r2.complete).toBe(false);
  });
});

describe("min-cut-defense — 开放地形 fallback", () => {
  it("全开放地形 4 出口：割集过大，超过 maxRamparts 时 complete=false", () => {
    // 全开放 50×50，核心在中心，出口在四边
    // 4 方向出口 → 割集需要封锁核心周围（~8+ 格），设 maxRamparts=3 触发 fallback
    const core = [{ x: 25, y: 25 }];
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
      { x: 25, y: 0 },
      { x: 25, y: 49 },
    ];

    const result = computeMinCutDefense(noWalls, core, exits, 3);
    // 全开放地形 4 方向出口，割集 > 3，应该返回 complete=false
    expect(result.complete).toBe(false);
  });

  it("全开放地形单出口 maxRamparts=30：必须成功（断言 complete=true）", () => {
    // 评审修正要求：旧测试用 `if (result.complete)` 宽松断言，捕捉不到恒 fallback。
    // 修复 SUPER_SOURCE/SINK 冲突后必须强制断言 complete === true。
    const core = [{ x: 25, y: 25 }];
    const exits = [{ x: 0, y: 25 }]; // 单出口

    const result = computeMinCutDefense(noWalls, core, exits, 30);
    // 单出口方向，割集应该 <= 30，必须成功
    expect(result.complete).toBe(true);
    expect(result.cutSize).toBeLessThanOrEqual(30);
    expect(result.cutSize).toBeGreaterThanOrEqual(1);
    expect(result.rampartPositions.length).toBe(result.cutSize);
  });
});

/**
 * SUPER_SOURCE/SINK 与 (49,49) 拆点冲突的回归测试。

 * 旧实现 SUPER_SOURCE=4998、SUPER_SINK=4999，而 nodeId(49,49,false)=4998、
 * nodeId(49,49,true)=4999，导致 (49,49) 非墙时拆点边变成 SUPER_SOURCE→SUPER_SINK
 * 退化直连边，maxFlow 错误或恒 complete=false。

 * 这些测试在修复前会失败（complete=false 或 cutSize 异常），修复后必须通过。
 */
describe("min-cut-defense — SUPER_SOURCE/SINK 冲突回归", () => {
  it("(49,49) 非墙角落：全开地形 4 出口 maxRamparts=30 必须 complete=true", () => {
    // 全开放地形下 (49,49) 自然非墙。
    // 出口在四边中点（不含 (49,49) 本身），核心在中心。
    const core = [{ x: 25, y: 25 }];
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
      { x: 25, y: 0 },
      { x: 25, y: 49 },
    ];

    const result = computeMinCutDefense(noWalls, core, exits, 30);
    expect(result.complete).toBe(true);
    expect(result.cutSize).toBeGreaterThan(0);
    expect(result.rampartPositions.length).toBe(result.cutSize);

    // rampart 不能落在核心格或出口格上
    for (const pos of result.rampartPositions) {
      const isCore = core.some(c => c.x === pos.x && c.y === pos.y);
      const isExit = exits.some(e => e.x === pos.x && e.y === pos.y);
      expect(isCore).toBe(false);
      expect(isExit).toBe(false);
    }
  });

  it("(49,49) 为出口格：不再恒 complete=false", () => {
    // 旧实现：(49,49) 为出口格时，addEdge(SUPER_SOURCE, vOut(=SUPER_SINK), INF)
    // 直接构造 SUPER_SOURCE→SUPER_SINK 的 INF 直连边 → maxFlow 爆炸 → 恒 fallback。
    // 修复后 SUPER_SINK=5001，vOut(49,49)=4999 不再与之冲突，应正常计算。
    const core = [{ x: 25, y: 25 }];
    const exits = [{ x: 49, y: 49 }]; // (49,49) 作为唯一出口

    const result = computeMinCutDefense(noWalls, core, exits, 30);
    expect(result.complete).toBe(true);
    expect(result.cutSize).toBeGreaterThanOrEqual(1);
    expect(result.cutSize).toBeLessThanOrEqual(30);
    expect(result.rampartPositions.length).toBe(result.cutSize);
  });

  it("(49,49) 非墙且非出口：割集不含 (49,49)", () => {
    // 即使 (49,49) 非墙，它也不应被选为割集格（除非必要）。
    // 这里构造一个 (49,49) 远离核心和出口的场景，验证它不被错误地包含。
    const core = [{ x: 25, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(noWalls, core, exits, 30);
    expect(result.complete).toBe(true);
    // (49,49) 远离 (0,25)→(25,25) 的最短路径，正常割集不应包含它
    // （修复前可能因 SUPER_SOURCE/SINK 冲突而被错误选中）
    const has4949 = result.rampartPositions.some(p => p.x === 49 && p.y === 49);
    expect(has4949).toBe(false);
  });
});

describe("min-cut-defense — 多出口", () => {
  it("走廊双出口：割集覆盖两个方向", () => {
    // 走廊 y=24..26，出口在 x=0 和 x=49 两端
    const terrain = corridorTerrain(25, 1);
    const core = [{ x: 25, y: 25 }]; // 核心在走廊中间
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
    ];

    const result = computeMinCutDefense(terrain, core, exits, 30);
    expect(result.complete).toBe(true);
    // 需要封锁两个方向，割集应该 > 单方向的割集
    expect(result.cutSize).toBeGreaterThanOrEqual(2);
  });
});

describe("min-cut-defense — 性能", () => {
  it("50×50 全开放地形在合理时间内完成", () => {
    const core = [
      { x: 25, y: 25 },
      { x: 26, y: 25 },
      { x: 24, y: 25 },
    ];
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
      { x: 25, y: 0 },
      { x: 25, y: 49 },
    ];

    // 预热：首次调用包含 V8 JIT 编译开销（可达 ~50ms），
    // 实际算法计算仅 ~5ms。预热后测量真实计算性能。
    computeMinCutDefense(noWalls, core, exits, 30);

    const start = performance.now();
    const result = computeMinCutDefense(noWalls, core, exits, 30);
    const elapsed = performance.now() - start;

    // 预热后在 50ms 内完成（实际 ~1-5ms，无 JIT 开销）
    expect(elapsed).toBeLessThan(50);
    // 结果有效（无论 complete 与否）
    expect(result.cutSize).toBeGreaterThanOrEqual(0);
  });
});

// ─── 割集封闭性验证（按引擎真实移动规则）───────────────────────

/**
 * 独立验证割集是否真正保护核心 —— 判据是「敌人能否走到核心建筑的相邻格」。
 *
 * 两条历史教训写进判据本身，否则测试会与算法共享盲点：
 *
 * ① 移动规则按引擎真值：8 邻接，且**只判目标格**障碍。官方 move intent 只 filter
 *    目标格的 roomObjects，没有角落格判定 —— 两个正交角落格都是墙/rampart 时仍可斜穿。
 *    旧判据复制了算法里那条「不能穿两面正交墙的对角」的错规则，于是算法漏封时
 *    判据也判不出来，漏洞长期存活。
 *
 * ② 判据看**相邻格**而不是核心格本身。敌人不需要踩上建筑那一格，站旁边一格就能
 *    近战攻击。旧判据只查「能否到达核心格」，于是「每个建筑头上盖一个 rampart」
 *    这种毫无封锁价值的形态也能通过 —— 实测某房 74 个 rampart、51 万 hits，
 *    而 56/56 核心建筑的相邻格敌人可达。
 */
function verifyCutBlocksAllPaths(
  getTerrain: (x: number, y: number) => boolean,
  corePositions: readonly { x: number; y: number }[],
  exitPositions: readonly { x: number; y: number }[],
  cutSet: readonly { x: number; y: number }[],
): boolean {
  const cutPacked = new Set(cutSet.map(p => p.x * 50 + p.y));
  const corePacked = new Set(corePositions.map(p => p.x * 50 + p.y));
  const visited = new Set<number>();
  const queue: { x: number; y: number }[] = [];

  // 从所有非墙、非割集出口出发
  for (const p of exitPositions) {
    if (getTerrain(p.x, p.y)) continue;
    const packed = p.x * 50 + p.y;
    if (cutPacked.has(packed)) continue;
    if (!visited.has(packed)) {
      visited.add(packed);
      queue.push(p);
    }
  }

  const orthogonal: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const diagonals: ReadonlyArray<readonly [number, number]> = [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  while (queue.length > 0) {
    const { x, y } = queue.shift()!;
    const packed = x * 50 + y;
    // 到达核心 → 割集失败
    if (corePacked.has(packed)) return false;

    // 正交 4 邻接（无切角限制）
    for (const [dx, dy] of orthogonal) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) continue;
      const np = nx * 50 + ny;
      if (visited.has(np)) continue;
      if (getTerrain(nx, ny)) continue;
      if (cutPacked.has(np)) continue;
      visited.add(np);
      queue.push({ x: nx, y: ny });
    }

    // 对角线 4 邻接（与正交同规则：只判目标格，引擎允许斜穿两墙之间）
    for (const [dx, dy] of diagonals) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) continue;
      const np = nx * 50 + ny;
      if (visited.has(np)) continue;
      if (getTerrain(nx, ny)) continue;
      if (cutPacked.has(np)) continue;
      visited.add(np);
      queue.push({ x: nx, y: ny });
    }
  }

  // BFS 完成：任一核心格的相邻格可达 ⇒ 敌人可近战攻击该建筑 ⇒ 割集无封锁价值。
  for (const c of corePositions) {
    for (const [dx, dy] of [...orthogonal, ...diagonals]) {
      const nx = c.x + dx;
      const ny = c.y + dy;
      if (nx < 0 || nx >= 50 || ny < 0 || ny >= 50) continue;
      if (visited.has(nx * 50 + ny)) return false;
    }
  }
  return true;
}

describe("min-cut-defense — v3 对角线路径封锁", () => {
  it("开放地形单出口：v3 割集阻断所有 8 邻接路径", () => {
    const core = [{ x: 25, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(noWalls, core, exits, 50);
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(noWalls, core, exits, result.rampartPositions)).toBe(true);
  });

  it("开放地形 4 出口：v3 割集阻断所有方向（含对角线）", () => {
    const core = [{ x: 25, y: 25 }];
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
      { x: 25, y: 0 },
      { x: 25, y: 49 },
    ];

    const result = computeMinCutDefense(noWalls, core, exits, 50);
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(noWalls, core, exits, result.rampartPositions)).toBe(true);
  });

  it("走廊地形：v3 割集阻断含对角线的所有路径", () => {
    const terrain = corridorTerrain(25, 1); // 走廊 y=24,25,26
    const core = [{ x: 30, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(terrain, core, exits, 50);
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(terrain, core, exits, result.rampartPositions)).toBe(true);
  });

  it("瓶颈地形：v3 割集阻断对角线绕行", () => {
    const terrain = bottleneckTerrain(25);
    const core = [{ x: 30, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const result = computeMinCutDefense(terrain, core, exits, 50);
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(terrain, core, exits, result.rampartPositions)).toBe(true);
  });

  it("多核心格：v3 割集封锁所有核心的 8 邻接路径", () => {
    const core = [
      { x: 24, y: 25 },
      { x: 25, y: 25 },
      { x: 26, y: 25 },
      { x: 25, y: 24 },
      { x: 25, y: 26 },
    ];
    const exits = [
      { x: 0, y: 25 },
      { x: 49, y: 25 },
    ];

    const result = computeMinCutDefense(noWalls, core, exits, 50);
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(noWalls, core, exits, result.rampartPositions)).toBe(true);
  });
});

// ── blockedPositions 参数测试 ──
describe("min-cut blockedPositions — 不可放置割集顶点排除", () => {
  it("blockedPositions 中的位置不出现在割集中", () => {
    // 走廊地形（宽 3），core 在右侧，出口在左侧
    const terrain = corridorTerrain(25, 1); // 走廊 y=24,25,26
    const core = [{ x: 40, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    // 先不加 blockedPositions，获取基准割集
    const baseline = computeMinCutDefense(terrain, core, exits, 30);
    expect(baseline.complete).toBe(true);

    // 把基准割集中的所有位置加入 blockedPositions
    const blocked = new Set<number>();
    for (const p of baseline.rampartPositions) {
      blocked.add(p.x * 50 + p.y);
    }

    // 重新计算：blockedPositions 中的位置不可切割，算法应选其他位置
    const result = computeMinCutDefense(terrain, core, exits, 30, blocked);
    if (result.complete) {
      // 割集中不应包含任何 blockedPositions
      for (const p of result.rampartPositions) {
        expect(blocked.has(p.x * 50 + p.y)).toBe(false);
      }
    }
    // 无论 complete 与否，blockedPositions 中的位置都不应出现在割集中
    for (const p of result.rampartPositions) {
      expect(blocked.has(p.x * 50 + p.y)).toBe(false);
    }
  });

  it("blockedPositions 为空时行为与不传一致", () => {
    const terrain = corridorTerrain(25, 1);
    const core = [{ x: 40, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    const withoutBlocked = computeMinCutDefense(terrain, core, exits, 30);
    const withEmptyBlocked = computeMinCutDefense(terrain, core, exits, 30, new Set());
    expect(withEmptyBlocked.complete).toBe(withoutBlocked.complete);
    expect(withEmptyBlocked.cutSize).toBe(withoutBlocked.cutSize);
  });

  it("blockedPositions 不影响出口格和核心格的不可切割性", () => {
    // 出口格和核心格本身已设为 INF（不可切割），blockedPositions 不改变此行为
    const terrain = corridorTerrain(25, 1);
    const core = [{ x: 40, y: 25 }];
    const exits = [{ x: 0, y: 25 }];

    // 把出口和核心位置加入 blockedPositions（冗余，应无副作用）
    const blocked = new Set<number>([0 * 50 + 25, 40 * 50 + 25]);
    const result = computeMinCutDefense(terrain, core, exits, 30, blocked);
    expect(result.complete).toBe(true);
    // 出口和核心位置不应出现在割集中（本来就不可切割）
    for (const p of result.rampartPositions) {
      expect(p.x * 50 + p.y).not.toBe(0 * 50 + 25);
      expect(p.x * 50 + p.y).not.toBe(40 * 50 + 25);
    }
  });
});

describe("事故复现 — 逐建筑叠盾不构成封锁", () => {
  /** 棋盘式核心：结构只落在 (x+y) 偶数格，与 compact-core 布局同形。 */
  function checkerboardCore(cx: number, cy: number, r: number) {
    const out: { x: number; y: number }[] = [];
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        if ((x + y) % 2 === 0) out.push({ x, y });
      }
    }
    return out;
  }

  it("每个核心结构头上盖一个 rampart：判据必须判它无封锁价值", () => {
    // 线上现场：某 RCL7 房 74 个 rampart 里 63 个是这类叠盾，51 万 hits，
    // 而 56/56 核心建筑的相邻格敌人可达 —— 敌人不必踩上建筑格，站旁边就能近战拆。
    // 旧判据只查「能否到达核心格」，这种形态照样通过，漏洞因此长期存活。
    const core = checkerboardCore(25, 25, 3);
    const exits = [{ x: 0, y: 25 }];
    const overlay = core.map(p => ({ x: p.x, y: p.y }));
    expect(verifyCutBlocksAllPaths(() => false, core, exits, overlay)).toBe(false);
  });

  it("同地形同核心：真割集通过判据，叠盾不通过", () => {
    const core = checkerboardCore(25, 25, 3);
    const exits: { x: number; y: number }[] = [];
    for (let i = 0; i < 50; i++) {
      exits.push({ x: 0, y: i }, { x: 49, y: i }, { x: i, y: 0 }, { x: i, y: 49 });
    }
    const terrain = () => false;
    const result = computeMinCutDefense(terrain, core, exits, 200, new Set());
    expect(result.complete).toBe(true);
    expect(verifyCutBlocksAllPaths(terrain, core, exits, result.rampartPositions)).toBe(true);
    expect(verifyCutBlocksAllPaths(terrain, core, exits, core)).toBe(false);
  });

  it("对角缝：两 rampart 斜邻且两侧可走时，敌人可斜穿（引擎只判目标格）", () => {
    // 这是旧切角规则的直接反例：(24,25) 与 (25,24) 都是障碍，
    // 但 (24,24) → (25,25) 的对角移动在引擎里合法（目标格 (25,25) 非障碍）。
    const core = [{ x: 25, y: 25 }];
    const exits = [{ x: 20, y: 20 }];
    const diagonalPair = [
      { x: 24, y: 25 },
      { x: 25, y: 24 },
    ];
    expect(verifyCutBlocksAllPaths(() => false, core, exits, diagonalPair)).toBe(false);
  });
});
