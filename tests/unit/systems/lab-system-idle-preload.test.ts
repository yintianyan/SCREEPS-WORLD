import { beforeEach, describe, expect, it } from "vitest";
import { labSystem } from "../../../src/systems/room/lab-system";
import { globalCache } from "../../../src/kernel/global-cache";
import { systemPhase } from "../../../src/kernel/phase";
import { mockPos, mockSnapshot, mockStructure, resetGlobals } from "../../support/factories";

/**
 * lab-system 休眠期必须持续发布「预装料」需求表。
 *
 * 线上 W8N3 的形状：反应缺 U 进入 waitingInput → idleUntil 分支直接 continue，
 * labDemands 随 TTL(20) 过期 → supplyLabs 无表可执行 → terminal 里的 O/X/H
 * 一直进不了 lab；缺料又被当成「无活可干」再次休眠 ⇒ 自锁。
 */
describe("lab-system 休眠期预装料需求表", () => {
  beforeEach(() => {
    resetGlobals();
    (globalThis as any).Memory.rooms.W7N4 = {};
    (globalThis as any).Game.rooms.W7N4 = {};
    globalCache().labDemands = undefined;
  });

  function runLabSystem(
    tick: number,
    industry: Record<string, unknown>,
    terminalContents: Record<string, number> = {},
    labPositions: Array<[number, number]> = [
      [25, 25],
      [25, 25],
      [25, 25],
    ],
  ): void {
    (globalThis as any).Memory.rooms.W7N4.industry = industry;
    const labs = [1, 2, 3].map(i => mockStructure("lab", { id: `lab${i}` }));
    labs.forEach((lab, i) => {
      lab.pos = mockPos(labPositions[i]![0], labPositions[i]![1]);
    });
    const terminal = mockStructure("terminal", { id: "term1", energy: 10000, capacity: 300000 });
    Object.assign(terminal.store, terminalContents);
    const snap = mockSnapshot({ rcl: 7, labs: labs as never, terminal: terminal as never });
    labSystem.run({ tick, snapshots: () => [snap] } as never);
  }

  const reactionPlan = {
    target: "XGH2O",
    targetAmount: 300,
    steps: [{ input1: "U", input2: "L", output: "UL", amount: 300 }],
  };

  it("idle 分支有 reactionPlan ⇒ 每 tick 发布预装料 loads（空 lab 也能搬料）", () => {
    runLabSystem(1000, {
      idleUntil: 2000,
      reactionTarget: "XGH2O",
      reactionAmount: 300,
      reactionPlan,
    });

    const table = globalCache().labDemands?.byRoom.W7N4;
    expect(table).toBeDefined();
    expect(table!.loads.length).toBeGreaterThan(0);
    // 第一步 input1/input2 都应被预装（各 300，lab 全空）
    expect(table!.loads.some(l => l.resource === "U" && l.amount === 300)).toBe(true);
    expect(table!.loads.some(l => l.resource === "L" && l.amount === 300)).toBe(true);
    expect((globalThis as any).Memory.kernel.industryTargets.W7N4.target).toBe("XGH2O");
  });

  it("休眠中原料已齐 ⇒ 立即退出休眠并执行反应", () => {
    (globalThis as any).Memory.rooms.W7N4.labActive = true;
    runLabSystem(
      1000,
      {
        idleUntil: 2000,
        reactionTarget: "XGH2O",
        reactionAmount: 300,
        reactionPlan: {
          target: "XGH2O",
          targetAmount: 300,
          steps: [
            {
              input1: "X",
              input2: "GH2O",
              output: "XGH2O",
              amount: 300,
              requiredAmount: 300,
            },
          ],
        },
      },
      { X: 300, GH2O: 300 },
    );

    expect((globalThis as any).Memory.rooms.W7N4.industry.idleUntil).toBeUndefined();
    expect(globalCache().labDemands?.byRoom.W7N4).toBeDefined();
  });

  it("旧计划缺 requiredAmount ⇒ 自动重建并镜像新目标", () => {
    const tick = systemPhase("lab-manager", 50);
    runLabSystem(tick, {
      idleUntil: tick + 1000,
      reactionTarget: "XGH2O",
      reactionAmount: 300,
      reactionPlan: {
        target: "XGH2O",
        targetAmount: 300,
        steps: [{ input1: "X", input2: "GH2O", output: "XGH2O", amount: 300 }],
      },
    });

    const industry = (globalThis as any).Memory.rooms.W7N4.industry;
    expect(
      industry.reactionPlan.steps.every((step: any) => typeof step.requiredAmount === "number"),
    ).toBe(true);
    expect((globalThis as any).Memory.kernel.industryTargets.W7N4).toMatchObject({
      target: "XGH2O",
      amount: 300,
      at: tick,
    });
  });

  it("首步产物已够时，休眠预装切到下一个未完成步骤", () => {
    const plan = {
      target: "XGH2O",
      targetAmount: 300,
      steps: [
        { input1: "O", input2: "H", output: "OH", amount: 115 },
        { input1: "G", input2: "H", output: "GH", amount: 205 },
      ],
    };
    runLabSystem(
      1000,
      { idleUntil: 2000, reactionTarget: "XGH2O", reactionAmount: 300, reactionPlan: plan },
      { OH: 162, G: 500 },
    );

    const table = globalCache().labDemands?.byRoom.W7N4;
    expect(table).toBeDefined();
    expect(table!.loads.some(l => l.resource === "G")).toBe(true);
    expect(table!.loads.some(l => l.resource === "H")).toBe(true);
    expect(table!.loads.some(l => l.resource === "O")).toBe(false);
  });

  it("idle 分支无 reactionPlan ⇒ 不发布空表（不制造幽灵搬运需求）", () => {
    runLabSystem(1000, { idleUntil: 2000 });
    expect(globalCache().labDemands?.byRoom.W7N4).toBeUndefined();
  });

  it("战略能量压力房不响应旧 PB 前馈需求", () => {
    (globalThis as any).Memory.rooms.W7N4.strategicEnergyStress = true;
    (globalThis as any).Memory.kernel.pbBoostDemand = {
      W7N4: {
        attackUnits: 600,
        healUnits: 960,
        until: 2000,
        compounds: { attack: "XUH2O", heal: "XLHO2" },
      },
    };

    runLabSystem(1000, {});

    expect((globalThis as any).Memory.rooms.W7N4.industry.reactionTarget).toBe("XGH2O");
  });

  it("反应步骤就绪但 lab 几何无合法三元组 ⇒ 明确 blocked，不发幽灵搬运需求", () => {
    (globalThis as any).Memory.rooms.W7N4.labActive = true;
    runLabSystem(
      1000,
      {
        reactionTarget: "XUH2O",
        reactionAmount: 300,
        reactionPlan: {
          target: "XUH2O",
          targetAmount: 300,
          steps: [
            {
              input1: "X",
              input2: "UH2O",
              output: "XUH2O",
              amount: 300,
              requiredAmount: 300,
            },
          ],
        },
      },
      { X: 300, UH2O: 300 },
      [
        [29, 22],
        [29, 24],
        [29, 14],
      ],
    );

    expect((globalThis as any).Memory.rooms.W7N4.industry.blockedReason).toBe("no-reaction-trio");
    expect((globalThis as any).Memory.rooms.W7N4.industry.idleUntil).toBe(1500);
    expect(globalCache().labDemands?.byRoom.W7N4).toBeUndefined();
    expect((globalThis as any).Memory.kernel.industryTargets.W7N4.blockedReason).toBe(
      "no-reaction-trio",
    );
  });

  it("非 idle 分支且反应缺料 ⇒ 进入休眠前不丢已有表（表由后续 tick 补齐）", () => {
    // tick ≥ idleUntil = 500 → 走正常分支；缺料 → 设新 idleUntil 并 continue。
    // 本用例只断言不崩、不产生错误的预装表（预装表由下一 tick 的 idle 分支发布）。
    runLabSystem(1000, {
      idleUntil: 500,
      reactionTarget: "XGH2O",
      reactionAmount: 300,
      reactionPlan,
    });
    expect(globalCache().labDemands?.byRoom.W7N4).toBeUndefined();
  });
});
