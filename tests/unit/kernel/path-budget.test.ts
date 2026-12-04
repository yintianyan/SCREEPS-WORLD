/**
 * PathFinder 帝国级预算服务 — 额度闸、显式 maxOps、观测账本。
 *
 * 立案理由：每房 maxSearchesPerRoomPerTick 只限次数不构成 CPU 上限（次数相同成本
 * 可差数倍）；全仓 search 入口收敛到 budgetedPathSearch 后，帝国 ops 总预算与
 * CPU 余量地板才有唯一记账处。静态守卫测试同时保证 src 无旁路直调。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  budgetedPathSearch,
  tierForMovePriority,
  type PathSearchTier,
} from "../../../src/kernel/path-budget";
import { globalCache, type PathBudgetLedger } from "../../../src/kernel/global-cache";
import { CONFIG } from "../../../src/config";
import { mockPos, resetGlobals } from "../../support/factories";

const g = (): any => globalThis as any;

beforeEach(() => {
  resetGlobals();
  vi.clearAllMocks();
  g().Memory ??= { rooms: {} };
  delete globalCache().pathBudgetLedger;
  // 恢复默认档位与 CPU 环境（用例可临时改写；CONFIG 声明为只读，测试内以宽松视图改写）。
  g().Game.cpu = { getUsed: () => 0, limit: 20, tickLimit: 500 };
  const cfg = CONFIG.movement.pathBudget as {
    enabled: boolean;
    maxOpsPerTick: number;
    commuteReservedOps: number;
    cpuPerOpsEstimate: number;
  };
  cfg.enabled = true;
  cfg.maxOpsPerTick = 40000;
  // 保留额度默认归零以隔离总预算用例；保留额度语义由专属 describe 覆盖。
  cfg.commuteReservedOps = 0;
  cfg.cpuPerOpsEstimate = 0.002;
});

function setMockSearch(impl: (origin: any, goal: any, opts: any) => any): void {
  (g().PathFinder.search as any) = vi.fn(impl);
}

function ledger(): PathBudgetLedger {
  return globalCache().pathBudgetLedger!;
}

function search(tier: PathSearchTier = "normal"): any {
  return budgetedPathSearch(
    mockPos(25, 25) as any,
    { pos: mockPos(30, 25) as any, range: 1 },
    tier,
  );
}

describe("budgetedPathSearch — 显式 maxOps", () => {
  it("按请求等级把 maxOps 传到引擎（normal/optional=2000，intel=4000）", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 10 }));
    search("normal");
    expect(g().PathFinder.search).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxOps: 2000 }),
    );
    search("optional");
    expect(g().PathFinder.search).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxOps: 2000 }),
    );
    expect(
      budgetedPathSearch(
        mockPos(25, 25) as any,
        { pos: mockPos(30, 25) as any, range: 1 },
        "intel",
      ),
    ).toBeDefined();
    expect(g().PathFinder.search).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxOps: 4000 }),
    );
  });
});

describe("budgetedPathSearch — 帝国 ops 总预算", () => {
  it("累计 ops 触顶 → 非 emergency 拒签（undefined），emergency 豁免", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 1500, cost: 1 }));
    // 26 次 ×1500 = 39000 < 40000；第 27 次预扣 1500 → 40500 > 40000 拒签。
    for (let i = 0; i < 26; i++) expect(search("normal")).toBeDefined();
    expect(search("normal")).toBeUndefined();
    // emergency 不看 ops 闸。
    expect(search("emergency")).toBeDefined();
  });

  it("拒签记 deniedOps 与按 tier 分桶，requests 与 executed 差值=拒签数", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 39000, cost: 1 }));
    search("normal");
    setMockSearch(() => ({ path: [], incomplete: false, ops: 0, cost: 0 }));
    expect(search("normal")).toBeUndefined();
    const led = ledger();
    expect(led.requests).toBe(2);
    expect(led.executed).toBe(1);
    expect(led.deniedOps).toBe(1);
    expect(led.deniedOpsByTier["normal"]).toBe(1);
  });

  it("跨 tick 归零：opsThisTick 只在 opsTick 变化时重置（次 tick 恢复服务）", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 39000, cost: 1 }));
    search("normal");
    expect(search("normal")).toBeUndefined();
    g().Game.time = 1001;
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 0 }));
    expect(search("normal")).toBeDefined();
  });

  it("enabled=false → 额度闸关闭（观测与 maxOps 仍生效）", () => {
    (CONFIG.movement.pathBudget as { enabled: boolean }).enabled = false;
    setMockSearch(() => ({ path: [], incomplete: false, ops: 999999, cost: 1 }));
    expect(search("normal")).toBeDefined();
    expect(ledger().deniedOps).toBe(0);
    expect(g().PathFinder.search).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxOps: 2000 }),
    );
  });
});

describe("budgetedPathSearch — CPU 余量地板（含单次搜索成本预扣）", () => {
  it("余量不足以覆盖单次预估成本 → 非 emergency 拒签，emergency 按其地板放行", () => {
    // 余量 5：预估成本 = 2000 ops × 0.002 = 4 CPU。normal: 5−4=1 < 3 拒；
    // emergency 地板 1：5−4=1 ≥ 1 放行。
    g().Game.cpu = { getUsed: () => 15, limit: 20, tickLimit: 500 };
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 1 }));
    expect(search("normal")).toBeUndefined();
    expect(search("emergency")).toBeDefined();
  });

  it("余量扣除预估成本后低于 emergency 地板 → 连 emergency 也拒（避免打穿当拍）", () => {
    g().Game.cpu = { getUsed: () => 19.5, limit: 20, tickLimit: 500 };
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 1 }));
    expect(search("emergency")).toBeUndefined();
    const led = ledger();
    expect(led.deniedCpu).toBe(1);
    expect(led.deniedCpuByTier["emergency"]).toBe(1);
  });

  it("准入边界：余量 − 预估成本 恰等于 emergency 地板 → 放行；再低 0.001 → 拒", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 1 }));
    // headroom 5 = 预估 4 + 地板 1 → 放行
    g().Game.cpu = { getUsed: () => 15, limit: 20, tickLimit: 500 };
    expect(search("emergency")).toBeDefined();
    // headroom 4.999 < 5 → 拒
    g().Game.cpu = { getUsed: () => 15.001, limit: 20, tickLimit: 500 };
    expect(search("emergency")).toBeUndefined();
  });

  it("tickLimit 低于 limit 时取 min（当拍硬顶，不只看 bucket 额度）", () => {
    g().Game.cpu = { getUsed: () => 4, limit: 20, tickLimit: 10 }; // min=10，余量 6
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 1 }));
    expect(search("normal")).toBeUndefined(); // 6−4=2 < 3
    expect(search("emergency")).toBeDefined(); // 6−4=2 ≥ 1
  });

  it("高成本档（intel=4000 ops）按更大预估成本准入", () => {
    setMockSearch(() => ({ path: [], incomplete: false, ops: 10, cost: 1 }));
    // 余量 9：intel 预估 = 4000×0.002 = 8 → 9−8=1 < 3 拒；normal 预估 4 → 9−4=5 ≥ 3 放行
    g().Game.cpu = { getUsed: () => 11, limit: 20, tickLimit: 500 };
    expect(
      budgetedPathSearch(
        mockPos(25, 25) as any,
        { pos: mockPos(30, 25) as any, range: 1 },
        "intel",
      ),
    ).toBeUndefined();
    expect(search("normal")).toBeDefined();
  });
});

describe("budgetedPathSearch — commute 保留额度", () => {
  it("normal 耗尽保留额度后的余额被拒，commute 仍可用全额预算", () => {
    const cfg = CONFIG.movement.pathBudget as {
      commuteReservedOps: number;
      maxOpsPerTick: number;
    };
    cfg.commuteReservedOps = 8000;
    cfg.maxOpsPerTick = 12000; // normal 限额 = 12000 − 8000 = 4000
    setMockSearch(() => ({ path: [], incomplete: false, ops: 2000, cost: 1 }));
    expect(search("normal")).toBeDefined(); // 0+2000 ≤ 4000
    expect(search("normal")).toBeDefined(); // 2000+2000 ≤ 4000
    expect(search("normal")).toBeUndefined(); // 4000+2000 > 4000 → 保留额度拒签
    const led = ledger();
    expect(led.deniedReserve).toBe(1);
    // commute 不受保留额度限制（可用全额 12000）：已耗 4000，4000+2000 ≤ 12000
    expect(search("commute")).toBeDefined();
    // emergency 完全豁免 ops 闸
    expect(search("emergency")).toBeDefined();
  });

  it("deniedReserve 是 deniedOps 的子集口径：不把保留额度拒签计入 deniedOps", () => {
    const cfg = CONFIG.movement.pathBudget as {
      commuteReservedOps: number;
      maxOpsPerTick: number;
    };
    cfg.commuteReservedOps = 8000;
    cfg.maxOpsPerTick = 12000;
    setMockSearch(() => ({ path: [], incomplete: false, ops: 2000, cost: 1 }));
    search("normal"); // 0+2000 ≤ 4000
    search("normal"); // 2000+2000 ≤ 4000
    search("normal"); // 4000+2000 > 4000 → reserve 拒签
    const led = ledger();
    expect(led.deniedReserve).toBe(1);
    expect(led.deniedOps).toBe(0);
  });
});

describe("budgetedPathSearch — 观测账本", () => {
  it("executed/ops/cpu/incomplete 累计（cpu 取 getUsed 差值）", () => {
    let cpuUsed = 0;
    g().Game.cpu = { getUsed: () => cpuUsed, limit: 20, tickLimit: 500 };
    setMockSearch(() => {
      cpuUsed += 0.25; // 模拟引擎 search 烧 CPU
      return { path: [], incomplete: true, ops: 700, cost: 5 };
    });
    search("normal");
    search("normal");
    const led = ledger();
    expect(led.executed).toBe(2);
    expect(led.ops).toBe(1400);
    expect(led.cpu).toBeCloseTo(0.5, 3);
    expect(led.incomplete).toBe(2);
    expect(led.opsThisTick).toBe(1400);
  });
});

describe("tierForMovePriority — 移动优先级到请求等级映射", () => {
  it("flee(100)→emergency；work(60)/anchorMiner(90)→commute；acquire(40)→normal；parked(0)→optional", () => {
    const p = CONFIG.movement.trafficPriority;
    expect(tierForMovePriority(p.flee)).toBe("emergency");
    expect(tierForMovePriority(p.anchorMiner)).toBe("commute");
    expect(tierForMovePriority(p.stuckEscalation)).toBe("commute");
    expect(tierForMovePriority(p.work)).toBe("commute");
    expect(tierForMovePriority(p.acquire)).toBe("normal");
    expect(tierForMovePriority(p.commute)).toBe("normal");
    expect(tierForMovePriority(p.parked)).toBe("optional");
  });
});

describe("静态守卫 — PathFinder.search 无旁路", () => {
  it("src 全域只有 kernel/path-budget.ts 直调 PathFinder.search(", () => {
    // 评审修正 3：corridor-roads 白名单已移除 —— 走廊寻路改由 system 层
    // （layout-planner）注入基于本服务的 PathFn，帝国预算账本全覆盖。
    const whitelisted = new Set([join("kernel", "path-budget.ts")]);
    const srcDir = join(process.cwd(), "src");
    const violations: string[] = [];
    const collect = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...collect(full));
        else if (entry.endsWith(".ts")) out.push(full);
      }
      return out;
    };
    for (const file of collect(srcDir)) {
      const rel = relative(srcDir, file);
      if (whitelisted.has(rel)) continue;
      const code = readFileSync(file, "utf-8")
        .split("\n")
        .filter((l: string) => {
          const t = l.trim();
          return t !== "" && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        })
        .join("\n");
      if (/PathFinder\.search\s*\(/.test(code)) violations.push(rel);
    }
    expect(
      violations,
      `以下文件绕过预算服务直调 PathFinder.search（应改走 kernel/path-budget 的 budgetedPathSearch）：\n${violations.join("\n")}`,
    ).toEqual([]);
  });
});
