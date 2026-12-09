/**
 * WarPlan 单写者契约（BIZ-9 / 阶段 G）— 行为侧证据。
 *
 * 钉的是写者归属与停滞可见性，而不是任何一方的内部算术：
 * 1. war 姿态下规划系统未产出时，war-planner **不兜底选目标、不写 warPlan、只等待**
 *    （legacy fallback 已退役），停滞经 `stats.warStall` 留痕 —— 这是停滞的唯一可见性通道；
 * 2. 规划系统产出新鲜计划（warPlanCache 同 tick）时，war-planner 只读消费：
 *    不覆写计划对象（引用相等）、正常补员、不计停滞。
 *
 * 静态守卫（赋值点归属）在 a5-3-1-architecture.test.ts 的「WarPlan 单写者边界」。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { warPlanningSystem } from "../../../src/systems/military/war-planning-system";
import { warPlannerSystem } from "../../../src/systems/military/war-planner";
import { CONFIG } from "../../../src/config";
import { intelligenceSystem, __resetIntelStateForTests } from "../../../src/systems/intelligence";
import { globalCache } from "../../../src/kernel/global-cache";
import type { ThreatAssessment } from "../../../src/domain/defense/threat-assessment";
import type { EmpireHealthResult } from "../../../src/domain/strategy/empire-health";
import {
  mockContext,
  mockRoomStateCtx,
  mockSnapshot,
  resetGlobals,
  syncSquadIndex,
} from "../../support/factories";

const TICK = 1000;
/** 自有房：远矿 W6N4 的运营方，也是编队的孵化方。 */
const HOST = "W7N4";
/** 我方远矿运营房（不属于我们），被敌方开采队威胁。 */
const REMOTE = "W6N4";

/** 出队请求沙箱形状（本文件只读 role）。 */
interface SpawnRequestShell {
  role?: string;
  [key: string]: unknown;
}

/** 房间 Memory 沙箱形状。 */
interface RoomShell {
  spawnQueue: SpawnRequestShell[];
  buildQueue: unknown[];
  remoteOps?: Record<string, unknown>;
}

/** 测试沙箱全局视图 — 仅建模本文件读写的字段（resetGlobals 已铺底）。
 * rooms 用具名键交叉，免收窄 HOST/REMOTE 的索引访问。 */
interface TestGlobal {
  Game: {
    time: number;
    rooms: Record<string, { controller?: { my: boolean; owner?: { username: string } } }>;
    creeps: Record<string, unknown>;
  };
  Memory: {
    rooms: Record<string, RoomShell> & { [HOST]: RoomShell };
    kernel: {
      strategy?: Record<string, unknown>;
      stats: { warStall?: { count: number; lastAt: number } };
      warPlan?: Record<string, unknown>;
    };
  };
}

const G = (): TestGlobal => globalThis as unknown as TestGlobal;
const SNAP = () =>
  mockSnapshot({
    roomName: HOST,
    rcl: 5,
    spawns: [{} as never],
    energyCapacityAvailable: 1300,
  });
const CTX = (tick: number) => mockRoomStateCtx([SNAP()], tick);

function threat(intent: string, level = "HIGH"): ThreatAssessment {
  return {
    level,
    score: {
      combat: 40,
      intent: 60,
      proximity: 50,
      objective: 50,
      boost: 0,
      defense: 30,
      economicImpact: 30,
      total: 55,
    },
    confidence: "fact",
    multiConfidence: {
      factConfidence: 0.9,
      combatConfidence: 0.9,
      intentConfidence: 0.7,
      terrainConfidence: 0.6,
      intelConfidence: 0.5,
      overallConfidence: 0.8,
    },
    estimatedPower: {
      attack: 100,
      rangedAttack: 50,
      heal: 80,
      effectiveHP: 1500,
      dismantle: 0,
      toughParts: 2,
      boosted: false,
      maxBoostTier: 0,
    },
    enemyCombatPower: {
      burstDamage: 150,
      effectiveHP: 1500,
      healOutput: 80,
      dismantlePower: 0,
      powerScore: 350,
      creepCount: 3,
      mobility: 1,
      boosted: false,
    },
    estimatedIntent: { intent, confidence: 0.7, evidence: ["fixture"] },
    timeToImpact: 50,
    sources: ["player"],
    recommendedPosture: "FORTIFY",
    tick: TICK,
  } as unknown as ThreatAssessment;
}

/** 受威胁房集合 —— war-planning-system 的输入主体（空 Map 即"无威胁"，不出计划）。 */
function seedThreats(entries: ReadonlyArray<[string, ThreatAssessment]>): void {
  globalCache().threatAssessments = new Map(entries);
}

/** 经观察交接通道播种情报（与生产采集路径一致），供 war-planning-system 采集。 */
function seedIntel(subject: string): void {
  __resetIntelStateForTests();
  globalCache().intelHandoff = [
    {
      subject,
      home: HOST,
      source: "observer",
      payload: {
        kind: "normal",
        status: "normal",
        lastSeen: TICK - 100,
        owner: "Enemy",
        towers: 0,
      },
    },
  ];
  intelligenceSystem.run(mockContext(SNAP()));
}

function setup(opts: { remoteOp?: boolean } = {}): void {
  resetGlobals();
  G().Game.time = TICK;
  G().Game.rooms = {
    [HOST]: { controller: { my: true, owner: { username: "Me" } } },
    ...(opts.remoteOp ? { [REMOTE]: { controller: { my: false } } } : {}),
  };
  G().Memory.rooms[HOST] = { spawnQueue: [], buildQueue: [] };
  if (opts.remoteOp) {
    G().Memory.rooms[HOST].remoteOps = {
      [REMOTE]: { state: "active", createdAt: TICK - 5000, lastSeen: TICK - 10 },
    };
  }
  G().Memory.kernel.strategy = {
    posture: "war",
    since: TICK - 200,
    expansionAllowed: false,
    newRemoteOpsAllowed: false,
  };
  // recordWarStall 与既有 stats 落账同风格：stats 缺席即静默返回。
  // 生产中 stats 由 kernel 初始化保证存在，测试与生产同形（显式给出空表）。
  G().Memory.kernel.stats = {};
  globalCache().empireHealth = { level: "stable" } as unknown as EmpireHealthResult;
  G().Game.creeps = {};
  syncSquadIndex();
}

beforeEach(() => {
  setup();
});

describe("WarPlan 单写者 — 规划系统缺席时 war-planner 等待不兜底", () => {
  it("war 姿态且规划系统未产出 → 不写 warPlan，warStall 落账一次", () => {
    // 不 seed 威胁、不跑 war-planning-system —— 模拟规划系统本 tick 未产出。
    warPlannerSystem.run(CTX(TICK));

    // 单写者契约：war-planner 不再兜底写入。
    expect(G().Memory.kernel.warPlan).toBeUndefined();
    // 停滞唯一可见性通道：count=1、lastAt=触发当拍。
    expect(G().Memory.kernel.stats.warStall).toEqual({ count: 1, lastAt: TICK });
  });

  it("同一 tick 重复运行按节流不重复计数，下一窗口再计", () => {
    warPlannerSystem.run(CTX(TICK));
    warPlannerSystem.run(CTX(TICK));
    expect(G().Memory.kernel.stats.warStall?.count).toBe(1);

    // 下一窗口（interval 后）：新的一次停滞，count 递增、lastAt 前移。
    const nextTick = TICK + CONFIG.war.interval;
    warPlannerSystem.run(CTX(nextTick));
    expect(G().Memory.kernel.stats.warStall).toEqual({ count: 2, lastAt: nextTick });
  });

  it("warPlanCache 新鲜但计划未落笔（no sponsor 出口）→ 不算停滞", () => {
    // 规划系统活着且在运作（cache 已落），只是找不到 sponsor ——
    // 不是「等不来计划」的停滞，不应被 warStall 污染。
    setup({ remoteOp: true });
    // 自有房全部失视野：一个能孵兵的房都看不到。
    G().Game.rooms = { [REMOTE]: { controller: { my: false } } };
    seedThreats([[REMOTE, threat("REMOTE_MINING_ATTACK")]]);

    warPlanningSystem.run(mockRoomStateCtx([], TICK));
    expect(globalCache().warPlanCache?.tick).toBe(TICK);
    expect(G().Memory.kernel.warPlan).toBeUndefined();

    warPlannerSystem.run(mockRoomStateCtx([], TICK));

    expect(G().Memory.kernel.warPlan).toBeUndefined();
    expect(G().Memory.kernel.stats.warStall).toBeUndefined();
  });
});

describe("WarPlan 单写者 — 规划系统产出时 war-planner 只读消费", () => {
  it("warPlanCache 新鲜 → 消费计划补员，不覆写对象、不计停滞", () => {
    setup({ remoteOp: true });
    seedIntel(REMOTE);
    seedThreats([[REMOTE, threat("REMOTE_MINING_ATTACK")]]);

    const c = CTX(TICK);
    warPlanningSystem.run(c);
    const written = G().Memory.kernel.warPlan;
    expect(written).toBeDefined();

    warPlannerSystem.run(c);

    // 引用相等 = war-planner 没有覆写计划（单写者契约的行为侧证据）。
    expect(G().Memory.kernel.warPlan).toBe(written);
    // 编队维持照常运转：sponsor 队列里出现 attacker/healer 补员请求。
    const roles = G().Memory.rooms[HOST].spawnQueue.map(r => r.role as string);
    expect(roles).toContain("attacker");
    expect(roles).toContain("healer");
    // 计划存在 ⇒ 无停滞可记。
    expect(G().Memory.kernel.stats.warStall).toBeUndefined();
  });
});
