/** War Planner 系统测试（战时闭环 + 自治升级）。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { demobilize, warPlannerSystem } from "../../../src/systems/military/war-planner";
import { intelligenceSystem, __resetIntelStateForTests } from "../../../src/systems/intelligence";
import { mapAbortToRecoveryAction } from "../../../src/domain/military/abort-recovery";
import { globalCache } from "../../../src/kernel/global-cache";
import { mockContext, mockSnapshot, resetGlobals, syncSquadIndex } from "../../support/factories";
import { CONFIG } from "../../../src/config";
import { NUKE_ENERGY_COST, NUKE_GHODIUM_COST } from "../../../src/domain/war/planning";
import type { GameEvent } from "../../../src/kernel/event-log";

const TICK = 1000;

/** 出队请求沙箱形状（本文件只读写这些字段，其余字段走索引签名）。 */
interface SpawnRequestShell {
  key?: string;
  role?: string;
  home?: string;
  memory: Record<string, unknown>;
  body?: unknown;
  [key: string]: unknown;
}

/** 编队成员沙箱形状（Game.creeps 值）。 */
interface CreepShell {
  memory: Record<string, unknown>;
  body?: { type: string; boost?: string }[];
}

/** 测试沙箱全局视图 — resetGlobals 已铺底，字段按本文件实际读写建模为必需，
 * 避免 (g()) 散落；运行时未赋值的字段恰是断言期望 undefined 的场景。 */
interface TestGlobal {
  Memory: {
    schemaVersion: number;
    creeps: Record<string, unknown>;
    rooms: Record<string, { spawnQueue: SpawnRequestShell[] }>;
    kernel: {
      strategy?: Record<string, unknown>;
      warPlan: Record<string, unknown>;
      warBlacklist: Record<string, number>;
      warStandDownUntil: number;
      warIntelLost: { room: string; since: number };
    };
  };
  Game: {
    time: number;
    rooms: Record<string, unknown>;
    creeps: Record<string, CreepShell>;
  };
  eventBuffer?: { events: GameEvent[] };
  energyLedger?: { rooms?: Record<string, { industrialSpend?: number; nukeSpend?: number }> };
}

const g = (): TestGlobal => globalThis as unknown as TestGlobal;

/** 空 kernel 桩 — 必填字段的运行时缺席恰是断言期望读到 undefined 的场景，
 * 断言用例从不读缺失字段的属性（那会先在 toBeUndefined 上失败）。 */
const emptyKernel = (): TestGlobal["Memory"]["kernel"] => ({}) as TestGlobal["Memory"]["kernel"];

beforeEach(() => {
  resetGlobals();
});

function setPosture(posture: "develop" | "expand" | "fortify" | "war"): void {
  g().Memory.kernel.strategy = {
    posture,
    since: 900,
    expansionAllowed: posture === "expand",
    newRemoteOpsAllowed: posture === "develop" || posture === "expand",
  };
}

/** 经观察交接通道播种情报（与生产采集路径一致）：写 handoff → intelligence 采用。 */
function seedIntel(entries: Record<string, Record<string, unknown>>): void {
  __resetIntelStateForTests();
  const g = globalCache();
  g.intelHandoff = Object.entries(entries).map(([subject, p]) => ({
    subject,
    home: "W7N4",
    source: "observer" as const,
    payload: { kind: "normal", status: "normal", lastSeen: 900, ...p } as never,
  }));
  intelligenceSystem.run(mockContext(mockSnapshot()));
}

/** 建立 home 房：我方控制器 + 邻居情报（默认 W6N4 合格 / W6N5 SK 不合格）。 */
function setupHome(extraIntel: Record<string, Record<string, unknown>> = {}): void {
  g().Game.rooms = {
    W7N4: { controller: { my: true, owner: { username: "Me" } } },
  };
  g().Memory.rooms.W7N4 = { spawnQueue: [] };
  seedIntel({
    W6N4: { owner: "Enemy", towers: 0 },
    W6N5: { kind: "sk", owner: "Enemy", towers: 0 },
    ...extraIntel,
  });
}

/** 在役编队计数（live）— heal-tank：attacker + healer 都计入编制。
 * boosted：注入 body 带 boost 标记的成员数（自下而上派生口径与生产一致）。 */
function setLiveSquad(attackers: number, healers = 0, boosted = 0): void {
  const creeps: Record<string, CreepShell> = {};
  let boostedLeft = boosted;
  const bodyFor = (): { type: string; boost?: string }[] =>
    boostedLeft-- > 0
      ? [{ type: "attack", boost: "XUH2O" }, { type: "move" }]
      : [{ type: "attack" }, { type: "move" }];
  for (let i = 0; i < attackers; i++) {
    creeps[`a${i}`] = {
      memory: { role: "attacker", home: "W7N4", remoteTarget: "W6N4" },
      body: bodyFor(),
    };
  }
  for (let i = 0; i < healers; i++) {
    creeps[`h${i}`] = {
      memory: { role: "healer", home: "W7N4", remoteTarget: "W6N4" },
      body: bodyFor(),
    };
  }
  g().Game.creeps = creeps;
  syncSquadIndex();
}

/** 预置一条既有战争计划（BIZ-9 单写者：warPlan 唯一写者是 war-planning-system 的
 * writeCompatibleWarPlan，本文件只测 war-planner 的消费侧，不再断言"发布"）。
 * 不带 a5ForceReq = 部署前存量计划形态：编制走 squadSize + decideHealerCount 口径。 */
function seedWarPlan(overrides: Record<string, unknown> = {}): void {
  g().Memory.kernel.warPlan = {
    targetRoom: "W6N4",
    sponsor: "W7N4",
    squadSize: 3,
    since: 900,
    towersSeen: 0,
    phase: "build",
    spawned: 0,
    ...overrides,
  };
}

/** 读取 WarOutcome 事件（kind=23）列表。 */
function warOutcomeEvents(): GameEvent[] {
  const events = g().eventBuffer?.events ?? [];
  return events.filter(e => e.k === 23);
}

describe("姿态消费与编队孵化", () => {
  it("war 姿态 + 既有计划 → 按 build 相位推 attacker + healer 首请求（不覆写计划）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();

    warPlannerSystem.run(mockContext(mockSnapshot()));

    const plan = g().Memory.kernel.warPlan;
    // 消费侧只读：计划的归属字段保持唯一写者写入的原值。
    expect(plan.targetRoom).toBe("W6N4");
    expect(plan.sponsor).toBe("W7N4");
    expect(plan.squadSize).toBe(3); // 无 tower 基数 3
    expect(plan.phase).toBe("build"); // 新计划从集结开始
    // heal-tank：同轮补 attacker(1) + healer(1) 两个请求。
    expect(plan.spawned).toBe(2);

    const queue = g().Memory.rooms.W7N4?.spawnQueue ?? [];
    expect(queue.length).toBe(2);
    const roles = queue.map(r => r.role).sort();
    expect(roles).toEqual(["attacker", "healer"]);
    expect(queue[0]?.memory.remoteTarget).toBe("W6N4");
  });

  it("编队缺口逐步补齐到合计编制（key 稳定不重复，spawned 同步累计）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();

    const ctx = mockContext(mockSnapshot());
    warPlannerSystem.run(ctx);
    const queue = g().Memory.rooms.W7N4?.spawnQueue ?? [];
    // 每轮每 role 至多 1 个新 key：首轮 attacker + healer。
    expect(queue.length).toBe(2);

    // 第 2 次运行：pending 各 1 → 再各补 1 个。
    warPlannerSystem.run(ctx);
    expect(queue.length).toBe(4);

    // 第 3 次运行：attacker 满编制 3（停止），healer 满编制 2（停止）→ 封顶 5。
    warPlannerSystem.run(ctx);
    expect(queue.length).toBe(5);

    // spawned 只随新 key 递增：与队列长度一致。
    expect(g().Memory.kernel.warPlan.spawned).toBe(5);
  });

  it("在役满编（attacker+healer 合计 ≥ 编制）→ phase advance，不再补请求", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();
    // 编制 = squadSize 3 + healer 2 = 5（合计口径）。
    setLiveSquad(3, 2);

    warPlannerSystem.run(mockContext(mockSnapshot()));

    const plan = g().Memory.kernel.warPlan;
    expect(plan.phase).toBe("advance");
    expect(plan.spawned).toBe(0); // 满编 — 无新提交
    expect(g().Memory.rooms.W7N4?.spawnQueue).toHaveLength(0);
  });

  it("只有 attacker 满（缺 healer）→ 仍 build 相位（缺奶不成编队）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();
    setLiveSquad(3, 0);

    warPlannerSystem.run(mockContext(mockSnapshot()));

    const plan = g().Memory.kernel.warPlan;
    expect(plan.phase).toBe("build");
    // 只补 healer 缺口。
    const queue = g().Memory.rooms.W7N4?.spawnQueue ?? [];
    expect(queue).toHaveLength(1);
    expect(queue[0]?.role).toBe("healer");
  });

  // 「无合格目标 → 不发布 warPlan」已随 legacy 选靶退役删除（BIZ-9）：
  // war-planner 不再选目标，规划系统缺席时只等待（停滞见 war-plan-single-writer.test.ts）。
});

describe("收摊与战后核验", () => {
  function warPlanFixture(overrides: Record<string, unknown> = {}): void {
    g().Memory = {
      schemaVersion: 27,
      creeps: {},
      rooms: {
        W7N4: {
          spawnQueue: [
            {
              key: "attacker:W7N4:W6N4:0",
              role: "attacker",
              home: "W7N4",
              priority: 2,
              body: ["attack", "move"],
              memory: { role: "attacker", home: "W7N4", remoteTarget: "W6N4" },
              createdAt: 900,
              expiresAt: 1900,
              retries: 0,
            },
          ],
        },
      },
      kernel: {
        // 其余 kernel 字段运行时缺席，仅用于满足类型必填（断言恰好期望 undefined）。
        ...emptyKernel(),
        strategy: {
          posture: "war",
          since: 900,
          expansionAllowed: false,
          newRemoteOpsAllowed: false,
        },
        warPlan: {
          targetRoom: "W6N4",
          sponsor: "W7N4",
          squadSize: 1,
          since: 900,
          towersSeen: 2,
          ...overrides,
        },
      },
    };
    g().Game.creeps = {
      a1: { memory: { role: "attacker", home: "W7N4", remoteTarget: "W6N4" } },
      h1: { memory: { role: "healer", home: "W7N4", remoteTarget: "W6N4" } },
    };
    seedIntel({ W6N4: { owner: "Enemy", towers: 1 } });
    syncSquadIndex();
  }

  it("非 war 姿态 → 收摊：核验 failure → 黑名单 + 清计划 + 撤请求 + 回收编队（含 healer）", () => {
    warPlanFixture();
    setPosture("develop");

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warPlan).toBeUndefined();
    expect(g().Memory.rooms.W7N4?.spawnQueue).toHaveLength(0);
    expect(g().Game.creeps.a1?.memory.recycle).toBe(true);
    // heal-tank：healer 与 attacker 同收（独存奶车无意义）。
    expect(g().Game.creeps.h1?.memory.recycle).toBe(true);
    // 塔网未清零（towersSeen=2，intel towers=1）且敌主仍在 → failure → 黑名单。
    expect(g().Memory.kernel.warBlacklist.W6N4).toBe(TICK + CONFIG.war.warBlacklistTicks);
    // 黑匣子事件：outcome=failure(1)。
    expect(warOutcomeEvents()[0]?.d?.[0]).toBe(1);
  });

  it("核验 success（塔网清零）→ 不黑名单", () => {
    warPlanFixture();
    seedIntel({ W6N4: { owner: "Enemy", towers: 0 } });
    setPosture("develop");

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warBlacklist).toBeUndefined();
    expect(warOutcomeEvents()[0]?.d?.[0]).toBe(0);
  });

  it("核验 success（敌人弃房）→ 不黑名单", () => {
    warPlanFixture({ towersSeen: 0 }); // 无塔目标：弃房即胜利
    seedIntel({ W6N4: { towers: 1 } });
    setPosture("develop");

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warBlacklist).toBeUndefined();
    expect(warOutcomeEvents()[0]?.d?.[0]).toBe(0);
  });

  it("核验 success 但情报已超威胁短窗（非 fact）→ 降级 unknown（战后核验只信 fact 级复核）", () => {
    warPlanFixture();
    // towers 清零但观察已 300 tick（> 威胁短窗 200，< freshness 1500）——
    // 旧口径判 success，硬门槛口径降级 unknown（两段式重验）。
    seedIntel({ W6N4: { owner: "Enemy", towers: 0, lastSeen: TICK - 300 } });
    setPosture("develop");

    warPlannerSystem.run(mockContext(mockSnapshot()));

    // unknown → 半额冷却。
    expect(g().Memory.kernel.warBlacklist.W6N4).toBe(
      TICK + Math.floor(CONFIG.war.warBlacklistTicks / 2),
    );
    expect(warOutcomeEvents()[0]?.d?.[0]).toBe(2);
  });

  it("核验 unknown（情报过期）→ 黑名单（半额冷却 — 区分 “打不赢” 与 “没看到”）", () => {
    warPlanFixture();
    seedIntel({ W6N4: { owner: "Enemy", towers: 1, lastSeen: -600 } }); // 距今 1600 > freshness 1500
    setPosture("develop");

    warPlannerSystem.run(mockContext(mockSnapshot()));

    // unknown 用半额冷却 — intel 过期不是目标的错。
    expect(g().Memory.kernel.warBlacklist.W6N4).toBe(
      TICK + Math.floor(CONFIG.war.warBlacklistTicks / 2),
    );
    expect(warOutcomeEvents()[0]?.d?.[0]).toBe(2);
  });

  it("demobilize 幂等：重复调用仅动作一次", () => {
    warPlanFixture();
    seedIntel({ W6N4: { owner: "Enemy", towers: 0 } }); // success：免黑名单，聚焦幂等断言

    demobilize(TICK, 0);
    demobilize(TICK, 0);

    expect(g().Memory.kernel.warPlan).toBeUndefined();
    expect(g().Game.creeps.a1?.memory.recycle).toBe(true);
    // 第二次调用无计划可收 — 事件只记一次。
    expect(warOutcomeEvents()).toHaveLength(1);
  });
});

describe("战损止损与波次相位", () => {
  it("spawned 超合计编制 × casualtyMultiplier → 收摊（attrition）+ 黑名单 + 整军休战", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    g().Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: 900,
      towersSeen: 0,
      phase: "advance",
      spawned: 14, // 14 > (3+2 healers) × 2.5 = 12.5
    };

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warPlan).toBeUndefined();
    expect(g().Memory.kernel.warBlacklist.W6N4).toBe(TICK + CONFIG.war.warBlacklistTicks);
    // 整军休战：止损后不立即换目标重开。
    expect(g().Memory.kernel.warStandDownUntil).toBe(TICK + CONFIG.war.standDownTicks);
    // 收摊原因 = attrition(1)。
    expect(warOutcomeEvents()[0]?.d?.[2]).toBe(1);
  });

  it("休战期内（warStandDownUntil 未到）→ 有计划也不补员；到期恢复补员", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();
    g().Memory.kernel.warStandDownUntil = TICK + 500;

    warPlannerSystem.run(mockContext(mockSnapshot()));

    // 休战闸只挡补员，不撤计划：整军休战期间计划与编队账本原样保留。
    expect(g().Memory.kernel.warPlan).toBeDefined();
    expect(g().Memory.rooms.W7N4?.spawnQueue).toHaveLength(0);

    // 休战到期 → 恢复补员。
    g().Memory.kernel.warStandDownUntil = TICK - 1;
    warPlannerSystem.run(mockContext(mockSnapshot()));
    expect(g().Memory.rooms.W7N4?.spawnQueue).toHaveLength(2);
  });

  it("姿态退出 war → 清除休战闸（下次 re-war 不被旧休战期卡住）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("develop");
    g().Memory.kernel.warStandDownUntil = TICK + 5000;

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warStandDownUntil).toBeUndefined();
  });

  it("advance 残编（live < squadSize × regroupRatio）→ 回落 build 重组", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    g().Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: 900,
      towersSeen: 0,
      phase: "advance",
      spawned: 3,
    };
    setLiveSquad(1); // 1 < (3+2) × 0.5 → 回落 build

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warPlan.phase).toBe("build");
  });

  it("build 未满编保持 build；满编才转 advance（迟滞不抖动）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    g().Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: 900,
      towersSeen: 0,
      phase: "build",
      spawned: 3,
    };
    setLiveSquad(2); // 2 ≥ 1.5 但 < 5（合计编制）→ 未满编仍 build

    warPlannerSystem.run(mockContext(mockSnapshot()));
    expect(g().Memory.kernel.warPlan.phase).toBe("build");
  });

  // 「黑名单目标不被重选（选次优）」已随 legacy 选靶退役删除（BIZ-9）：
  // 黑名单的消费点现在是 war-planning-system 的授权链与下一条的存续期收摊。

  it("计划存续期间目标进黑名单 → 立即收摊（防绕过滤选回）", () => {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    g().Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: 900,
      towersSeen: 0,
      phase: "advance",
      spawned: 3,
    };
    g().Memory.kernel.warBlacklist = { W6N4: TICK + CONFIG.war.warBlacklistTicks };

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warPlan).toBeUndefined();
  });
});

describe("boost 战前强化 — advance 门禁接线", () => {
  /** 建立满编编队（3 攻 + 2 奶 = 合计编制 5）+ 已存在的 build 相位计划。 */
  function setupFullSquad(boosted: number, since = 900): void {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    g().Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since,
      towersSeen: 0,
      phase: "build",
      spawned: 5,
    };
    setLiveSquad(3, 2, boosted);
  }

  it("sponsor 有 lab + 满编但未全员强化 → 保持 build（等 lab boost 链完成）", () => {
    setupFullSquad(3); // 5 人中 3 人已强化
    const snap = mockSnapshot({ rcl: 6, labs: [{ id: "L1" } as unknown as StructureLab] });

    warPlannerSystem.run(mockContext(snap));

    expect(g().Memory.kernel.warPlan.phase).toBe("build");
  });

  it("sponsor 有 lab + 满编且全员强化 → advance（强化完整才出征）", () => {
    setupFullSquad(5);
    const snap = mockSnapshot({ rcl: 6, labs: [{ id: "L1" } as unknown as StructureLab] });

    warPlannerSystem.run(mockContext(snap));

    expect(g().Memory.kernel.warPlan.phase).toBe("advance");
  });

  it("sponsor 有 lab + 宽限期过（since 距今 > boostGraceTicks）→ 豁免裸攻推进", () => {
    // 缺矿房反应链产不出 T3，永久等待等于不打 — 止损链兜底裸攻。
    setupFullSquad(0, TICK - CONFIG.war.boostGraceTicks - 1);
    const snap = mockSnapshot({ rcl: 6, labs: [{ id: "L1" } as unknown as StructureLab] });

    warPlannerSystem.run(mockContext(snap));

    expect(g().Memory.kernel.warPlan.phase).toBe("advance");
  });

  it("sponsor 无 lab → 门禁豁免，满编即 advance（低 RCL 房不受 boost 卡阻）", () => {
    setupFullSquad(0); // 无人强化
    // 默认 mockSnapshot：rcl 3 + labs [] → canBoost=false。

    warPlannerSystem.run(mockContext(mockSnapshot()));

    expect(g().Memory.kernel.warPlan.phase).toBe("advance");
  });
});

// ─── 存续期情报复核（承诺不得长期越过证据）─────────────────
// 旧行为：fact + targetFreshness 只在选目标时查一次，于是 planTimeout(6000) −
// targetFreshness(1500) = 4500 tick 的「没人看见却继续烧兵」是合法的。
// 现行为：断供即停补员；断供累计超 CONFIG.war.planIntelBlackoutTicks 才撤军，
// 且撤军不写黑名单（看不见 ≠ 打不赢）。计时器住在 Memory.kernel.warIntelLost，
// 不住在 warPlan 里 —— 唯一写者（war-planning-system）每轮可能整体重写 plan 对象
// （见下面那条回归用例）。
describe("存续期情报复核", () => {
  /** 在指定 tick 跑一轮（intel 的 observedAt 取 payload.lastSeen，与 Game.time 解耦）。 */
  function runAt(tick: number): void {
    const ctx = mockContext(mockSnapshot());
    (ctx as unknown as { tick: number }).tick = tick;
    warPlannerSystem.run(ctx);
  }

  /** 建局：W6N4 为合法目标（towers:0 ⇒ 威胁短窗 TTL=200，lastSeen=900）。
   * 计划由 seedWarPlan 预置（消费侧测试），首轮 run 即补员 attacker+healer。 */
  function authorizeAt1000(): void {
    g().Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    seedWarPlan();
    runAt(1000);
  }

  /** 模拟 writeCompatibleWarPlan：用全新对象字面量整体替换 plan。 */
  function rewritePlanObject(): void {
    const k = g().Memory.kernel;
    k.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: k.warPlan.since,
      towersSeen: 0,
      phase: k.warPlan.phase,
      spawned: k.warPlan.spawned,
    };
  }

  it("断供当轮即停补员，计划本身继续存续", () => {
    authorizeAt1000();
    expect(g().Memory.kernel.warPlan.spawned).toBe(2); // attacker + healer

    // age = 1300 − 900 = 400 > ROOM_THREAT_TTL(200) ⇒ 非 fact，证据断了。
    runAt(1300);

    const k = g().Memory.kernel;
    expect(k.warPlan).toBeDefined(); // 未超容忍窗口 ⇒ 不撤军
    expect(k.warPlan.spawned).toBe(2); // 但不再添人
    expect(k.warIntelLost).toEqual({ room: "W6N4", since: 1300 });
  });

  it("断供恰好等于容忍上限时不撤军（> 才触发）", () => {
    authorizeAt1000();
    runAt(1300); // stamp warIntelLost.since = 1300
    runAt(1300 + CONFIG.war.planIntelBlackoutTicks); // 1500，不严格大于

    const k = g().Memory.kernel;
    expect(k.warPlan).toBeDefined();
    expect(k.warIntelLost.since).toBe(1300); // 起点不被后续轮次推移
  });

  it("超容忍窗口 → 撤军 reason=INTEL_STALE，且不因『看不见』拉黑目标", () => {
    authorizeAt1000();
    runAt(1300); // 断供起点
    runAt(1300 + CONFIG.war.planIntelBlackoutTicks + 1);

    const k = g().Memory.kernel;
    expect(k.warPlan).toBeUndefined();
    // 收摊原因 = 4（INTEL_STALE），且计划超时（planTimeout=6000）没有背这个锅。
    const events = warOutcomeEvents();
    expect(events.length).toBe(1);
    expect(events[0]?.d[2]).toBe(4);
    // 断供不是战败判定 ⇒ 不写黑名单（写了就是一次侦察中断换来 1~2 万 tick 的永久放弃）。
    expect(k.warBlacklist?.W6N4).toBeUndefined();
    // 计时器随收摊清除：否则下次重新授权同一目标会一进门就被判断供超窗。
    expect(k.warIntelLost).toBeUndefined();
    // 信号可被 recovery 侧消费（新增 reason 必须进映射表，否则 mapAbortToRecoveryAction 返回 null）。
    const signal = globalCache().warAbortSignals;
    expect(signal?.reason).toBe("INTEL_STALE");
    if (!signal) throw new Error("缺少 warAbortSignals");
    expect(mapAbortToRecoveryAction(signal)).not.toBeNull();
  });

  it("整体重写 warPlan 不得把断供计时冲零（计时器住在 kernel 而非 plan）", () => {
    authorizeAt1000();
    runAt(1300); // 断供起点
    rewritePlanObject(); // 写者换了一个不带该字段的对象字面量
    runAt(1300 + CONFIG.war.planIntelBlackoutTicks + 1);

    // 若计时器挂在 plan 上，这里会被重新起算 ⇒ 永不撤军（E2E-021 实测 2700 tick 零视野）。
    expect(g().Memory.kernel.warPlan).toBeUndefined();
    expect(warOutcomeEvents().at(-1)?.d[2]).toBe(4);
  });

  it("视野恢复 → 清断供计时并恢复补员", () => {
    authorizeAt1000();
    runAt(1300); // 断供，停补员
    expect(g().Memory.kernel.warPlan.spawned).toBe(2);

    // 重新观测同一目标（age = 1310 − 1310 = 0 ⇒ fact）。
    seedIntel({ W6N4: { owner: "Enemy", towers: 0, lastSeen: 1310 } });
    runAt(1310);

    const k = g().Memory.kernel;
    expect(k.warIntelLost).toBeUndefined();
    expect(k.warPlan.spawned).toBeGreaterThan(2); // 补员恢复
  });
});

describe("核弹发射 — 工业消耗桶", () => {
  function resStore(resources: Record<string, number>): Record<string, number> {
    const store: Record<string, number> = { ...resources };
    Object.defineProperty(store, "getUsedCapacity", {
      enumerable: false,
      value: (r?: string) =>
        r ? (resources[r] ?? 0) : Object.values(resources).reduce((a, b) => a + b, 0),
    });
    return store;
  }

  function authorize(): TestGlobal {
    const shell = g();
    shell.Memory = { schemaVersion: 27, creeps: {}, rooms: {}, kernel: emptyKernel() };
    setupHome();
    setPosture("war");
    shell.Memory.kernel.warPlan = {
      targetRoom: "W6N4",
      sponsor: "W7N4",
      squadSize: 3,
      since: 900,
      towersSeen: CONFIG.nuker.launchTowerThreshold,
      phase: "advance",
      spawned: 0,
    };
    return shell;
  }

  it("launchNuke OK → industrialSpend 与 nukeSpend 各记一发当量", () => {
    const g = authorize();
    const launchNuke = vi.fn(() => OK);
    const nuker = {
      store: resStore({ energy: NUKE_ENERGY_COST, G: NUKE_GHODIUM_COST }),
      cooldown: 0,
      launchNuke,
    };
    const snap = mockSnapshot({
      roomName: "W7N4",
      rcl: 8,
      nuker: nuker as unknown as StructureNuker,
    });

    warPlannerSystem.run(mockContext(snap));

    expect(launchNuke).toHaveBeenCalled();
    const ledger = g.energyLedger?.rooms?.W7N4;
    expect(ledger?.industrialSpend).toBe(NUKE_ENERGY_COST);
    expect(ledger?.nukeSpend).toBe(NUKE_ENERGY_COST);
  });

  it("launchNuke 被拒 → 不记工业桶", () => {
    const g = authorize();
    const launchNuke = vi.fn(() => ERR_INVALID_TARGET);
    const nuker = {
      store: resStore({ energy: NUKE_ENERGY_COST, G: NUKE_GHODIUM_COST }),
      cooldown: 0,
      launchNuke,
    };
    const snap = mockSnapshot({
      roomName: "W7N4",
      rcl: 8,
      nuker: nuker as unknown as StructureNuker,
    });

    warPlannerSystem.run(mockContext(snap));

    expect(launchNuke).toHaveBeenCalled();
    expect(g.energyLedger?.rooms?.W7N4?.industrialSpend).toBeUndefined();
  });
});
