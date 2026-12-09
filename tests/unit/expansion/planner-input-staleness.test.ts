/**
 * BIZ-6 Planner Input 新鲜度闸的不变量。
 *
 * 钉住三件事：
 * 1. 闸的参数语义：PLANNER_INPUT_MAX_AGE_TICKS 必须覆盖两系统调度相位差的
 *    理论上界（2×interval，见 readiness-tick.test.ts 的常态年龄推演），又不能
 *    宽到"上游死了一个周期还没人察觉"（3×interval 内必须报警）。
 * 2. 分支次序：超龄闸必须先于早退分支与全量管线——在陈旧 resourceView 上做
 *    discovery/ranking 是这个闸存在的全部理由。
 * 3. 落账行为：recordStrategicInputStale 的 stats 形状（跨部署存活，风格同
 *    recordLogisticsRejection）。
 *
 * 为什么不真实跑 expansionPlannerSystem.run：planner 的输入来自 empire-economy
 * 的模块级 heap 缓存（cachedPlannerInput），测试无法从外部注入 —— 与
 * readiness-tick.test.ts 同一约束，语义钉在常量/源码形状/纯函数三层。
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PLANNER_INPUT_MAX_AGE_TICKS } from "../../../src/systems/empire/expansion-planner";
import { recordStrategicInputStale } from "../../../src/kernel/memory";

const EMPIRE_ECONOMY_INTERVAL = 100;

describe("PLANNER_INPUT_MAX_AGE_TICKS 的参数语义", () => {
  it("常量 = 300（empire-economy interval=100 的三个周期）", () => {
    expect(PLANNER_INPUT_MAX_AGE_TICKS).toBe(300);
  });

  it("必须 ≥ 2×interval：健康状态下两系统相位差理论上界之内不误报", () => {
    expect(PLANNER_INPUT_MAX_AGE_TICKS).toBeGreaterThanOrEqual(2 * EMPIRE_ECONOMY_INTERVAL);
  });

  it("必须 ≤ 3×interval：上游静默满三个整周期必然触发降级（触发点 age>300，不能无限等）", () => {
    // 注意不能写成 toBeLessThan：300 本身就是"2 个相位周期 + 1 个跳拍余量"
    // 的设计值（见 PLANNER_INPUT_MAX_AGE_TICKS 的 JSDoc），< 3×interval 会与
    // 上面的 toBe(300) 自相矛盾——此前这里就是红的。
    expect(PLANNER_INPUT_MAX_AGE_TICKS).toBeLessThanOrEqual(3 * EMPIRE_ECONOMY_INTERVAL);
  });
});

describe("expansion-planner 的源码形状", () => {
  const src = readFileSync("src/systems/empire/expansion-planner.ts", "utf8");

  it("hasAdversaryPressure 不再是硬编码 false（BIZ-5 接线留痕）", () => {
    expect(src).not.toMatch(/hasAdversaryPressure:\s*false/);
    expect(src).toMatch(/hasAdversaryPressure:\s*adversary\.hasAdversaryPressure/);
  });

  it("超龄分支先于早退分支与全量管线（在陈旧输入上重算正是本闸要防的事）", () => {
    const staleAt = src.indexOf("stale planner input");
    const earlyExitAt = src.indexOf("Pressure=LOW(early-exit)");
    const discoveryAt = src.indexOf("Candidate Discovery");
    expect(staleAt).toBeGreaterThan(-1);
    expect(earlyExitAt).toBeGreaterThan(-1);
    expect(discoveryAt).toBeGreaterThan(-1);
    expect(staleAt).toBeLessThan(earlyExitAt);
    expect(earlyExitAt).toBeLessThan(discoveryAt);
  });

  it("超龄分支调用 recordStrategicInputStale 落账（静默降级必须有跨部署读数）", () => {
    const staleBlock = src.slice(
      src.indexOf("stale planner input") - 2000,
      src.indexOf("stale planner input") + 2000,
    );
    expect(staleBlock).toContain("recordStrategicInputStale(ctx.tick, plannerInputAge)");
  });

  it("超龄分支与正常路径的 Memory 快照都带 plannerInputAge（缺键会被读成'没测'）", () => {
    const writes = src.split("\n").filter(l => l.trim() === "plannerInputAge,").length;
    expect(writes).toBeGreaterThanOrEqual(2);
  });

  it("早退分支的 Memory 快照也落 adversaryEvidence（敌对信号在低压早退时同样要可见）", () => {
    const earlyExitBlock = src.slice(
      src.indexOf("Pressure=LOW(early-exit)"),
      src.indexOf("g0.expansionDashboard"),
    );
    expect(earlyExitBlock).toContain("adversaryEvidence: adversary.evidence ?? undefined");
  });
});

describe("recordStrategicInputStale 的落账行为", () => {
  const G = (): { Memory: unknown } => globalThis as unknown as { Memory: unknown };
  let savedMemory: unknown;

  afterEach(() => {
    G().Memory = savedMemory;
  });

  function seedStats(): Record<string, unknown> {
    savedMemory = G().Memory;
    const stats: Record<string, unknown> = {};
    G().Memory = { kernel: { stats } };
    return stats;
  }

  it("首次落账写入 count=1 与当拍 tick/age", () => {
    const stats = seedStats();
    recordStrategicInputStale(83_617_305, 421);
    expect(stats.strategicInputStale).toEqual({ count: 1, lastAt: 83_617_305, lastAge: 421 });
  });

  it("重复落账累计 count 并覆盖 lastAt/lastAge（口径 = 频次 × 最近一次）", () => {
    const stats = seedStats();
    recordStrategicInputStale(1000, 350);
    recordStrategicInputStale(1100, 400);
    expect(stats.strategicInputStale).toEqual({ count: 2, lastAt: 1100, lastAge: 400 });
  });

  it("stats 未初始化时静默返回（观测失败不阻塞主流程，同族 record* 约定）", () => {
    savedMemory = G().Memory;
    G().Memory = { kernel: {} };
    expect(() => recordStrategicInputStale(1000, 400)).not.toThrow();
  });
});
