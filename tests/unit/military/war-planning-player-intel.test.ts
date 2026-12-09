/**
 * BIZ-7：威胁源玩家情报进入战争决策输入时的保守过滤契约。
 *
 * war-planning-system.buildWarPlanningInput 会把最高威胁房的威胁源玩家档案
 * （resolveThreatSourceRecord）放进 WarPlanningInput.playerIntel。这里钉住该入口
 * 的保守语义（缺失=保守）：
 * 1. 新鲜且可建档的敌对档案 → 传入（带 username / lastUpdated / 聚合置信度）；
 * 2. 记录级过期（computeFreshness=EXPIRED）、聚合置信度 UNKNOWN（无有效敌对
 *    证据）、无档案、NPC owner → 一律保持 undefined，威胁评估按无情报处理。
 *
 * 观测点：planMilitaryOperation 被 vi stub，捕获 WarPlanningInput（该字段当前的
 * 类型消费位 evaluateWarPosture 尚未读它，故只能从输入侧取证）。
 * 情报播种走真实 intelligence 系统（threatCreeps → adoptPassiveThreats /
 * intelHandoff → adoptHandoff），不直写 IntelState heap。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/domain/military/war-planning", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/domain/military/war-planning")>();
  // planMilitaryOperation 用纯 stub（不透传）：本文件只取证 WarPlanningInput 的
  // playerIntel 字段；真函数的编队/目标算术由 war-planning-a5-3 与
  // war-planning-system-compat 覆盖，且瘦威胁夹具喂不饱它（读缺失字段即崩）。
  return { ...actual, planMilitaryOperation: vi.fn(() => undefined) };
});

import { planMilitaryOperation } from "../../../src/domain/military/war-planning";
import type { WarPlanningInput } from "../../../src/domain/military/war-planning";
import { warPlanningSystem } from "../../../src/systems/military/war-planning-system";
import { intelligenceSystem, __resetIntelStateForTests } from "../../../src/systems/intelligence";
import { globalCache } from "../../../src/kernel/global-cache";
import type { ThreatAssessment } from "../../../src/domain/defense/threat-assessment";
import type { EmpireHealthResult } from "../../../src/domain/strategy/empire-health";
import {
  mockRoomStateCtx,
  mockSnapshot,
  resetGlobals,
  syncSquadIndex,
} from "../../support/factories";

const TICK = 1000;
/** 自有房：被威胁，也是威胁源玩家的观测地。 */
const HOST = "W7N4";

/** 测试沙箱全局视图 — 仅建模本文件读写的字段（resetGlobals 已铺底）。 */
interface TestGlobal {
  Game: {
    time: number;
    rooms: Record<string, { controller?: { my: boolean; owner?: { username: string } } }>;
    creeps: Record<string, unknown>;
  };
  Memory: {
    rooms: Record<string, { spawnQueue: unknown[]; buildQueue: unknown[] }>;
    kernel: { strategy?: Record<string, unknown> };
  };
}

const G = (): TestGlobal => globalThis as unknown as TestGlobal;

/** 最高威胁房夹具——planMilitaryOperation 在授权判定前只读 level/intent/multiConfidence。 */
function threat(): ThreatAssessment {
  return {
    level: "HIGH",
    estimatedIntent: { intent: "SIEGE", confidence: 0.7, evidence: ["fixture"] },
    multiConfidence: {
      factConfidence: 0.9,
      combatConfidence: 0.9,
      intentConfidence: 0.7,
      terrainConfidence: 0.6,
      intelConfidence: 0.5,
      overallConfidence: 0.8,
    },
  } as unknown as ThreatAssessment;
}

/** 自有房被威胁的快照：threatCreeps 的 owner 即"威胁源玩家"。 */
function hostUnderThreat(owner: string) {
  return mockSnapshot({
    roomName: HOST,
    rcl: 5,
    spawns: [{} as never],
    threatCreeps: [{ owner: { username: owner } } as never],
  });
}

beforeEach(() => {
  resetGlobals();
  __resetIntelStateForTests();
  vi.mocked(planMilitaryOperation).mockClear();

  G().Game.time = TICK;
  G().Game.rooms = { [HOST]: { controller: { my: true, owner: { username: "Me" } } } };
  G().Memory.rooms[HOST] = { spawnQueue: [], buildQueue: [] };
  G().Memory.kernel.strategy = {
    posture: "war",
    since: TICK - 200,
    expansionAllowed: false,
    newRemoteOpsAllowed: false,
  };
  globalCache().empireHealth = { level: "stable" } as unknown as EmpireHealthResult;
  globalCache().threatAssessments = new Map([[HOST, threat()]]);
  G().Game.creeps = {};
  syncSquadIndex();
});

/** 经真实 intelligence 系统把 threatCreeps owner 写进玩家域（敌对记忆，lastHostileAt=TICK）。 */
function seedHostileMemory(owner: string): void {
  intelligenceSystem.run(mockRoomStateCtx([hostUnderThreat(owner)], TICK));
}

/** 经观察交接播种"只是被看见过"的中立玩家（无敌对信号 → 聚合置信度 UNKNOWN）。 */
function seedNeutralMemory(owner: string): void {
  globalCache().intelHandoff = [
    {
      subject: HOST,
      home: HOST,
      source: "observer",
      payload: { kind: "normal", status: "normal", lastSeen: TICK - 100, owner, towers: 0 },
    },
  ];
  // 情报采集快照不带 threatCreeps：否则 adoptPassiveThreats 会把它标成敌对。
  intelligenceSystem.run(mockRoomStateCtx([mockSnapshot({ roomName: HOST, rcl: 5 })], TICK));
}

/** 跑一次 war-planning 并捕获传入 planMilitaryOperation 的 WarPlanningInput。 */
function captureInput(owner = "Enemy", tick = TICK): WarPlanningInput {
  warPlanningSystem.run(mockRoomStateCtx([hostUnderThreat(owner)], tick));
  const input = vi.mocked(planMilitaryOperation).mock.calls.at(-1)?.[0];
  expect(input).toBeDefined();
  if (!input) throw new Error("planMilitaryOperation 未被捕获到 WarPlanningInput");
  return input;
}

describe("威胁源玩家情报的保守过滤（BIZ-7）", () => {
  it("新鲜敌对档案 → playerIntel 传入，携带用户名/时间轴/聚合置信度", () => {
    seedHostileMemory("Enemy");

    const input = captureInput("Enemy");

    expect(input.playerIntel).toBeDefined();
    expect(input.playerIntel?.username).toBe("Enemy");
    // lastUpdated 回填 Entry 时间轴（非"刚刚"），消费方可据此算真实年龄。
    expect(input.playerIntel?.lastUpdated).toBe(TICK);
    expect(input.playerIntel?.lastActiveRoom).toBe(HOST);
    // 敌对信号（lastHostileAt=TICK）经聚合管线 → 非 UNKNOWN 的置信度。
    expect(input.playerIntel?.aggregatedConfidence).not.toBe("UNKNOWN");
    expect(input.playerIntel?.evidence.length).toBeGreaterThan(0);
  });

  it("档案记录级过期（>10000t 无观测）→ undefined 保守，不把旧档案当活跃威胁源", () => {
    seedHostileMemory("Enemy");

    const input = captureInput("Enemy", TICK + 10_500);

    expect(input.playerIntel).toBeUndefined();
  });

  it("无敌对证据（只是被看见过 → 置信度 UNKNOWN）→ undefined 保守", () => {
    seedNeutralMemory("Neighbor");

    const input = captureInput("Neighbor");

    expect(input.playerIntel).toBeUndefined();
  });

  it("威胁源玩家无档案（从未被观测）→ undefined 保守，不造空档案", () => {
    const input = captureInput("Ghost");

    expect(input.playerIntel).toBeUndefined();
  });

  it("威胁源是 NPC（Invader）→ undefined（不建档、不进决策输入）", () => {
    const input = captureInput("Invader");

    expect(input.playerIntel).toBeUndefined();
  });
});
