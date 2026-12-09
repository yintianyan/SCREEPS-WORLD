/**
 * E2E-024 战后核验战例（Scenario F 验收 W5）— BIZ-9 单写者契约下的战争生命周期。
 *
 * 背景（legacy fallback 退役）：Memory.kernel.warPlan 的唯一写者是
 * war-planning-system.writeCompatibleWarPlan；war-planner 在 war 姿态下只读消费。
 * 本骨架（E2E-023 已证稳定的 W4 配置）实证 canonical planner 对 W0N1→W1N1
 * 永不立项（W4 三次运行零 W0N1 计划）——即 war 姿态确立后规划系统全程静默。
 *
 * 共同骨架：主房军事化 + extension 抗闪烁 + harvester 周期补种；敌房真实塔防
 * bot + 敌塔（hits 1000）；具名玩家敌意（Enemy bot 用户）每 stage 注入（存活
 * <250t 轮换）→ lastPlayerHostileAt 持续刷新 → playerThreatRecent 永续 →
 * war 姿态 @≈5001 达成后稳定。
 *
 * it-1 单写者契约 + 停滞留痕（新契约等价场景）：war 姿态 + canonical 不产出
 * → warPlan 全程不被写入（probes 无 tgt、终态 Memory 无 warPlan）+
 * stats.warStall 落账（count > 0、lastAt 追踪到 war 末期）——BIZ-9 下这种
 * 停滞的唯一可见性通道。
 * it-2 核验裁决链路保留（计划预置）：war 姿态确立后经 console 预置兼容形状
 * warPlan（targetRoom/sponsor/squadSize/since/towersSeen/phase/spawned，形状
 * 参照 writeCompatibleWarPlan 产出）+ 拆除主房 spawn 使编队永不物化（spawned
 * 冻结 < 止损线、塔永不受损）→ t8000 停敌意注入 → threatRecent 衰减 →
 * posture war→develop（~11501）→ demobilize(REASON_POSTURE) → towersSeen(1)
 * vs intel towers=1 新鲜 fact → outcome=failure → 满额拉黑 20000t → plan
 * 清除、冷却期内不重立项。
 * （planTimeout→REASON_NO_TARGET 路径随 legacy 选靶退役：新契约下超期计划
 * 继续由编队维持 / 止损 / 断供复核消费，收摊改由唯一写者或姿态翻转触发。）
 */
import { describe, it, expect, afterAll } from "vitest";
import { ScenarioRunner } from "../framework";
import { standardRoom } from "../fixtures/rooms";
import { emptyTerrain, controller, source, mineral } from "../framework/WorldBuilder";
import type { RoomSetup } from "../framework/WorldBuilder";
import {
  injectEnemyRoom,
  injectHostileTower,
  injectFriendlyCreep,
  injectHostile,
} from "../fixtures/inject";
import { isJsError } from "../../support/errors";

const HOME = "W0N1";
const TARGET = "W1N1";

/** 引擎 world 调试 API（screeps-server 未导出类型，运行时由 private-server 提供）。 */
interface WorldDebugApi {
  addBot(opts: {
    username: string;
    room: string;
    x: number;
    y: number;
    cpu: number;
    cpuAvailable: number;
    modules: Record<string, string>;
  }): Promise<unknown>;
  addRoomObject(
    room: string,
    type: string,
    x: number,
    y: number,
    props: Record<string, unknown>,
  ): Promise<unknown>;
}

interface ProbeSample {
  tick: number;
  posture: string;
  spawned: number;
  targetRoom: string;
  blacklist: string;
  threatCount: number;
}

function parseProbe(line: string): ProbeSample | null {
  if (!line.includes("PROBE t=")) return null;
  const body = line.replace(/^.*PROBE /, "");
  const kv = new Map<string, string>();
  for (const pair of body.split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) kv.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  const num = (k: string, dflt: number) => {
    const v = kv.get(k);
    return v !== undefined && v !== "undefined" && !Number.isNaN(Number(v)) ? Number(v) : dflt;
  };
  return {
    tick: num("t", 0),
    posture: kv.get("post") ?? "?",
    spawned: num("spawned", -1),
    targetRoom: kv.get("tgt") ?? "?",
    blacklist: kv.get("bl") ?? "none",
    threatCount: num("tc", -1),
  };
}

interface DemobEvent {
  tick: number;
  target: string;
  outcome: string;
  intelAge: string;
  blacklist: number;
  reason: number;
}

function parseDemob(logs: string[]): DemobEvent[] {
  return logs.flatMap(l => {
    const m = l.match(
      /\[t(\d+)\]\[\w+\]\[war-planner\] war: demobilize (\S+) outcome=(\w+) \(intel_age=(\S+), blacklist=(\d+)t, reason=(\d+)\)/,
    );
    return m
      ? [
          {
            tick: Number(m[1]),
            target: m[2] ?? "",
            outcome: m[3] ?? "",
            intelAge: m[4] ?? "",
            blacklist: Number(m[5]),
            reason: Number(m[6]),
          },
        ]
      : [];
  });
}

/** 共用场景骨架：主房军事化 + 敌方有主房（塔防 AI bot），withTower 控制是否
 * 注入敌塔（it-1 无塔——canonical 静默场景不涉及编队；it-2 有塔——failure
 * 裁决需要 towersSeen>0 且核验时 intel towers=1）。返回 runner。 */
async function setupWar(withTower: boolean): Promise<ScenarioRunner> {
  const runner = new ScenarioRunner();
  const targetRoom: RoomSetup = {
    name: TARGET,
    terrain: emptyTerrain(),
    objects: [controller(10, 10, 1), source(10, 40), source(40, 10), mineral(40, 40)],
  };
  const home = standardRoom(HOME, 300, 6);
  (home.objects ??= []).push(
    { type: "tower", x: 20, y: 20, props: { energy: 1000, energyCapacity: 1000 } },
    { type: "storage", x: 24, y: 30, props: { store: { energy: 60000 } } },
    { type: "extension", x: 22, y: 22, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 28, y: 22, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 22, y: 28, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 28, y: 28, props: { energy: 50, energyCapacity: 50 } },
    // 10 满能量 extension（023 配方）：spawn 口袋 800 抗孵化脉冲——spendableRatio
    // 不深跌 → drainScore 不升级 → anyRecovery 无闪烁 → war 姿态稳定。
    { type: "extension", x: 25, y: 20, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 20, y: 25, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 30, y: 25, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 21, y: 25, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 29, y: 25, props: { energy: 50, energyCapacity: 50 } },
    { type: "extension", x: 25, y: 21, props: { energy: 50, energyCapacity: 50 } },
  );
  await runner.setup({
    roomName: HOME,
    rooms: [home, targetRoom],
    maxTicks: 12200,
    controllerLevel: 6,
  });
  await injectEnemyRoom(runner, TARGET, "Enemy", 1);
  // 敌方 bot 塔防 AI（真实战损源）。
  await (runner.server.server.world as unknown as WorldDebugApi).addBot({
    username: "Enemy",
    room: TARGET,
    x: 30,
    y: 30,
    cpu: 10,
    cpuAvailable: 1000,
    modules: {
      main: `
module.exports.loop = function() {
  for (const rn in Game.rooms) {
    const room = Game.rooms[rn];
    if (!room.controller || !room.controller.my) continue;
    const towers = room.find(FIND_MY_STRUCTURES).filter(function(s){ return s.structureType === STRUCTURE_TOWER; });
    if (!towers.length) continue;
    const hostiles = room.find(FIND_HOSTILE_CREEPS);
    if (!hostiles.length) continue;
    hostiles.sort(function(a, b){ return a.pos.getRangeTo(towers[0]) - b.pos.getRangeTo(towers[0]); });
    if (towers[0].store.getUsedCapacity(RESOURCE_ENERGY) >= 10) towers[0].attack(hostiles[0]);
  }
};
`,
    },
  });
  if (withTower) await injectHostileTower(runner, TARGET, 10, 25, "Enemy");

  // 种满编劳动力（同 E2E-023：初始 harvester×3 必须 t0 注入——mockup 对
  // post-t0 注入的 ticksToLive 语义异常（存活 <250t），t0 注入正常存活
  // 1500t；采集断档 → srcRatio 强制 crisis → recovery 闪烁 → war 不稳）。
  await injectFriendlyCreep(
    runner,
    HOME,
    11,
    40,
    ["work", "work", "work", "work", "move", "move"],
    "seed-harv-1",
    { role: "harvester", home: HOME },
  );
  await injectFriendlyCreep(
    runner,
    HOME,
    40,
    11,
    ["work", "work", "work", "work", "move", "move"],
    "seed-harv-2",
    { role: "harvester", home: HOME },
  );
  await injectFriendlyCreep(
    runner,
    HOME,
    26,
    25,
    ["work", "work", "work", "work", "move", "move"],
    "seed-harv-3",
    { role: "harvester", home: HOME },
  );
  await injectFriendlyCreep(
    runner,
    HOME,
    25,
    26,
    ["carry", "carry", "carry", "carry", "move", "move", "move", "move"],
    "seed-hauler-1",
    { role: "hauler", home: HOME },
  );
  await injectFriendlyCreep(
    runner,
    HOME,
    23,
    30,
    ["carry", "carry", "carry", "move", "move"],
    "seed-dist-1",
    { role: "distributor", home: HOME },
  );
  await injectFriendlyCreep(
    runner,
    HOME,
    11,
    11,
    ["work", "work", "work", "carry", "move", "move"],
    "seed-upgr-1",
    { role: "upgrader", home: HOME },
  );
  return runner;
}

/** 52 stage × 250t 主循环。 */
async function runWar(
  runner: ScenarioRunner,
  opts: {
    removeTargetCreepsAt: number | null;
    removeTowerAt: number | null;
    removeSpawnAt: number | null;
    hostileStopStage: number;
    captureAt: number | null;
    enemyUserId?: string;
    /** war 姿态确立后经 console 预置兼容形状 warPlan（BIZ-9 单写者契约下
     * canonical 不产出时的测试注入口；形状参照 writeCompatibleWarPlan）。 */
    presetPlanAtWar?: boolean;
  },
): Promise<{ probes: ProbeSample[]; warLogs: string[]; errors: number; posture: string[] }> {
  const probes: ProbeSample[] = [];
  const warLogs: string[] = [];
  let errors = 0;
  const posture: string[] = [];
  const scoutSpots: Array<[number, number]> = [
    [45, 5],
    [36, 36],
    [38, 38],
    [42, 38],
    [44, 25],
    [40, 10],
    [44, 15],
    [44, 35],
  ];
  let planPreset = false;

  for (let i = 0; i < 52; i++) {
    const tick = i * 250;
    // 注入配方：具名玩家敌意（Enemy）每 stage 注入（存活 <250t）：post-t0 注入
    // 存活 <250t → 注入间隙 liveThreat 假；250t 节奏让断档窗口趋零，压住
    // anyRecovery && !liveThreat 的 war→fortify 翻转。每次注入 count 0→1 新增 →
    // lastPlayerHostileAt 刷新 → playerThreatRecent 永续 → war 姿态 @≈5001
    // 达成后稳定贯穿全窗口。
    const hostileSpots: Array<[number, number]> = [
      [46, 46],
      [45, 46],
      [46, 45],
      [45, 45],
      [47, 46],
      [46, 47],
      [45, 47],
      [47, 45],
    ];
    if (i < opts.hostileStopStage) {
      const spot = hostileSpots[i % hostileSpots.length] ?? [46, 46];
      const [ix, iy] = spot;
      // 具名玩家敌意注入（owner=Enemy，复用 injectEnemyRoom 创建的用户）：姿态机
      // war 全链只认玩家敌意（lastPlayerHostileAt，room-state 按行凶者身份分尺），
      // NPC invader 只盖 invader 尺、永远驱动不了 war 姿态（探针实证 posture 恒
      // develop）。每 stage 注入一只存活 <250t 的玩家敌 creep → count 0→1 脉冲
      // → lastPlayerHostileAt 每 250t 刷新 → playerThreatRecent 永续。
      await injectHostile(runner, HOME, ix, iy, ["attack", "move"], `enemy-raider-${i}`, "Enemy");
    }
    // scout 每 500t 补种（保鲜目标房 intel——核验时点必须 fresh fact）。
    if (i % 2 === 0 && (opts.removeTargetCreepsAt === null || tick < opts.removeTargetCreepsAt)) {
      const spot = scoutSpots[(i / 2) % scoutSpots.length] ?? [45, 25];
      const [sx, sy] = spot;
      await injectFriendlyCreep(runner, TARGET, sx, sy, ["move"], `scout-wt-${i}`, {
        role: "scout",
        home: HOME,
        remoteTarget: TARGET,
      });
    }
    // harvester 每 1250t 补种（编制恒 ≥2 → bootstrap 永不发生 → anyRecovery 恒假）。
    if (i % 5 === 0) {
      await injectFriendlyCreep(
        runner,
        HOME,
        11,
        40,
        ["work", "work", "work", "work", "move", "move"],
        `seed-harv-${i}-a`,
        { role: "harvester", home: HOME },
      );
      await injectFriendlyCreep(
        runner,
        HOME,
        40,
        11,
        ["work", "work", "work", "work", "move", "move"],
        `seed-harv-${i}-b`,
        { role: "harvester", home: HOME },
      );
    }
    // 故障注入点：持续压制目标房 creep（it-1 情报冻结）——一次性移除不够：
    // 孵化中的 attacker 进房即成新视野源（refreshNeighborIntel 对可见邻房
    // 每 50t 刷新），必须每 stage 持续清除才能让情报真冻结。
    if (opts.removeTargetCreepsAt !== null && tick >= opts.removeTargetCreepsAt) {
      const { db } = runner.server.server.common.storage;
      await db["rooms.objects"].removeWhere({ room: TARGET, type: "creep" });
    }
    if (opts.removeTowerAt !== null && tick === opts.removeTowerAt) {
      const { db } = runner.server.server.common.storage;
      await db["rooms.objects"].removeWhere({ room: TARGET, type: "tower" });
    }
    if (opts.removeSpawnAt !== null && tick === opts.removeSpawnAt) {
      const { db } = runner.server.server.common.storage;
      await db["rooms.objects"].removeWhere({ room: HOME, type: "spawn" });
    }
    if (opts.captureAt !== null && tick === opts.captureAt && opts.enemyUserId) {
      const { db } = runner.server.server.common.storage;
      // 攻占：删除有主 controller 并重建无主 controller——$set user:null 可能
      // 被引擎/存储层忽略，删除重建保证 owner getter 返回 undefined。
      await db["rooms.objects"].removeWhere({ room: TARGET, type: "controller" });
      await (runner.server.server.world as unknown as WorldDebugApi).addRoomObject(
        TARGET,
        "controller",
        10,
        10,
        {
          level: 0,
        },
      );
    }
    // 预置 warPlan（it-2）：必须在拆除主房 spawn **之后**（同一 stage 顺序保证）
    // 且 war 姿态已确立。原因：spawn 在则会真实孵化编队去拆塔——敌塔 hits 仅
    // 1000，塔被打掉后 intel towers 翻 0 会把裁决污染成 success。拆 spawn 后
    // 补员请求无处可孵（编队永不物化）→ spawned 冻结 < 止损线（squadSize 2 +
    // healer 1 → spawned ≤3，止损阈值 (2+1)×2.5=7.5）→ 目标房结构不受损 →
    // 裁决时点 intel towers=1 新鲜 fact。
    if (
      opts.presetPlanAtWar &&
      !planPreset &&
      opts.removeSpawnAt !== null &&
      tick >= opts.removeSpawnAt &&
      (posture.at(-1) ?? "").endsWith(":war")
    ) {
      await runner.bot.sendConsole(
        `Memory.kernel.warPlan = { targetRoom: "${TARGET}", sponsor: "${HOME}", squadSize: 2, since: Game.time, towersSeen: 1, phase: "build", spawned: 0 };`,
      );
      planPreset = true;
    }
    await runner.bot.sendConsole(
      'console.log("PROBE t=" + Game.time + " post=" + Memory.kernel.strategy?.posture +' +
        ' " spawned=" + Memory.kernel.warPlan?.spawned + " tgt=" + Memory.kernel.warPlan?.targetRoom +' +
        ' " tc=" + Game.rooms["W0N1"].find(FIND_HOSTILE_CREEPS).length +' +
        ' " wc=" + Game.rooms["W0N1"].find(FIND_STRUCTURES).filter(function(s){ return s.structureType === "constructedWall"; }).length +' +
        ' " bl=" + (Memory.kernel.warBlacklist ?' +
        ' Object.keys(Memory.kernel.warBlacklist).map(function(k){ return k + "@" + Memory.kernel.warBlacklist[k]; }).join(";") : "none"))',
    );
    const snaps = await runner.runTicks(250);
    errors += snaps.flatMap(s => s.consoleLogs).filter(isJsError).length;
    for (const l of snaps.flatMap(s => s.consoleLogs)) {
      const sample = parseProbe(l);
      if (sample) probes.push(sample);
      if (/demobilize|war:|posture |WarOutcome/.test(l)) warLogs.push(l.slice(0, 400));
    }
    const last = snaps.at(-1);
    if (!last) throw new Error("runTicks 未返回快照样本");
    const mem = await runner.bot.getMemory();
    posture.push(`t${last.tick}:${mem?.kernel?.strategy?.posture ?? "?"}`);
  }
  return { probes, warLogs, errors, posture };
}

describe("E2E-024 战后核验 — BIZ-9 单写者契约下的战争生命周期（Scenario F · W5）", () => {
  const runners: ScenarioRunner[] = [];

  afterAll(async () => {
    for (const r of runners) await r.teardown();
  });

  it("单写者契约：war 姿态 + canonical 不产出 → warPlan 不写入且 stats.warStall 落账", async () => {
    // 新契约等价场景（替代原「canonical 静默 → legacy plan 存续」依赖）：
    // 骨架实证 canonical planner 对 W1N1 永不立项 → war 姿态确立后 war-planner
    // 每个 interval 都处于「无计划且无同 tick 新鲜 cache」状态 → 只等待不写入
    // （BIZ-9：不兜底选目标），停滞经 recordWarStall 留痕 stats.warStall。
    const runner = await setupWar(false);
    runners.push(runner);
    // 敌意注入 30 stage（至 t7250）维持 playerThreatRecent：war 姿态达成后
    // war-planner 每个 interval 都处于「无计划且无同 tick 新鲜 cache」状态 →
    // 只等待不写入（BIZ-9：不兜底选目标），停滞经 recordWarStall 留痕。
    // war 窗口可能因经济/压力分支提前收束（实测 war@≈3251 达成、@≈6141 收束）
    // ——停滞窗口末期以**实际观测到的 war 样本**为锚，不硬编码 tick。
    const { probes, errors, posture } = await runWar(runner, {
      removeTargetCreepsAt: null,
      removeTowerAt: null,
      removeSpawnAt: null,
      hostileStopStage: 30,
      captureAt: null,
    });

    console.log(`[soak-evidence] w5-stall posture: ${posture.join(" | ")}`);

    // 前置：war 姿态确实达成（骨架有效性）。
    const warFirstIdx = posture.findIndex(p => p.endsWith(":war"));
    expect(
      warFirstIdx,
      `war 姿态未达成（骨架回归）——停滞场景前提不成立：\n${posture.join(", ")}`,
    ).toBeGreaterThanOrEqual(0);
    const warTick = (warFirstIdx + 1) * 250;
    // war 窗口实际终点：最后一个 war 姿态样本（样本 i 的读数 tick = (i+1)*250）。
    let lastWarTick = warTick;
    for (let i = posture.length - 1; i > warFirstIdx; i--) {
      if (posture[i]?.endsWith(":war")) {
        lastWarTick = (i + 1) * 250;
        break;
      }
    }

    // 单写者契约：canonical 静默 → warPlan 全程不被写入。
    const planAppeared = probes.find(s => s.targetRoom === TARGET);
    expect(
      planAppeared,
      `warPlan 被写入（违反单写者契约——canonical 静默场景下不应有写入者）：\n${posture.join(", ")}`,
    ).toBeUndefined();
    expect(
      probes.every(s => s.spawned === -1),
      `warPlan.spawned 被写入——单写者契约被破坏`,
    ).toBe(true);
    // 终态内存硬断言（比 probe 更直接）。
    const finalMem = await runner.bot.getMemory();
    expect(finalMem?.kernel?.warPlan, `终态 Memory.kernel.warPlan 应为 undefined`).toBeUndefined();

    // 停滞留痕：recordWarStall 落账 stats.warStall = { count, lastAt }。
    const warStall = finalMem?.kernel?.stats?.warStall;
    expect(
      warStall,
      `stats.warStall 未落账——war-planner 停滞不可见（BIZ-9 可观测性缺失）`,
    ).toBeDefined();
    expect(
      warStall?.count,
      `warStall.count=${warStall?.count} 应 >0——war 姿态下停滞未被记录`,
    ).toBeGreaterThan(0);
    expect(
      warStall?.lastAt,
      `warStall.lastAt=${warStall?.lastAt} 应 ≥ war 确立 tick ${warTick}`,
    ).toBeGreaterThanOrEqual(warTick);
    // lastAt 追踪到停滞窗口末期：war 收束发生在最后一个 war 样本之后的 250t
    // 采样间隙内，收束前最后一次落账 ≥ 最后 war 样本读数 tick。
    expect(
      warStall?.lastAt,
      `warStall.lastAt=${warStall?.lastAt} 应追踪到 war 窗口末期（≥${lastWarTick}）`,
    ).toBeGreaterThanOrEqual(lastWarTick);
    // 同 tick 节流（BIZ-9 可观测性契约）：war-planner interval=10 每 interval 至多
    // 记 1 次 → count ≤ 窗口 tick 数 / 10。缓冲 40 覆盖 war 达成判定与实际首记之间
    // 的采样粒度差（≤250t/10=25）+ 节拍相位差。
    const stallWindowTicks = (warStall?.lastAt ?? 0) - warTick;
    expect(
      warStall?.count,
      `warStall.count=${warStall?.count} 超过节流上界 ${Math.floor(stallWindowTicks / 10) + 40} ` +
        `（窗口 ${stallWindowTicks}t）——同 tick 节流失效或重复计数`,
    ).toBeLessThanOrEqual(Math.floor(stallWindowTicks / 10) + 40);
    expect(errors, `全程检测到 JS 错误 ${errors} 条`).toBe(0);
  }, 1200000);

  it("核验裁决链路：预置 warPlan → posture 翻转触发 demobilize → evaluateWarOutcome 判 failure 满额拉黑", async () => {
    // 有塔敌房（预置 towersSeen=1）+ 全程 scout 保鲜（核验时点 intel 必然
    // fresh fact towers=1——塔未受损 → outcome=failure → 满额拉黑）。
    // demobilize 触发路径（新契约）：敌意注入停 @t8000 → threatRecent 衰减 →
    // posture war→develop → war-planner 姿态分支收摊（REASON_POSTURE=0）。
    // 预置 plan + 拆 spawn 双保险保证核验时点世界状态确定性（见 runWar 内注释）。
    const runner = await setupWar(true);
    runners.push(runner);
    const { probes, warLogs, errors, posture } = await runWar(runner, {
      removeTargetCreepsAt: null,
      removeTowerAt: null,
      removeSpawnAt: 5500,
      hostileStopStage: 32,
      captureAt: null,
      presetPlanAtWar: true,
    });

    const firstPlan = probes.find(s => s.targetRoom === TARGET);
    const demobs = parseDemob(warLogs);
    const verdict = demobs.find(e => e.target === TARGET);
    const afterVerdict = verdict ? probes.filter(s => s.tick > verdict.tick) : [];
    const blAfter = afterVerdict.map(s => s.blacklist).find(b => b.includes(TARGET));
    console.log(
      `[soak-evidence] w5-outcome: firstPlan=${firstPlan?.tick ?? "never"} ` +
        `demobs=${JSON.stringify(demobs)} verdict=${JSON.stringify(verdict ?? null)} blAfter=${blAfter ?? "(none)"}`,
    );
    console.log(`[soak-evidence] w5-outcome posture: ${posture.join(" | ")}`);

    // 前置：预置计划被消费（war 姿态下 probe 读到 tgt）+ 核验发生。
    expect(
      firstPlan,
      `预置 warPlan 未生效（war 姿态未达成或预置时机失败）：\n${posture.join(", ")}`,
    ).toBeDefined();
    expect(
      verdict,
      `未观测到 W1N1 核验事件（姿态翻转/止损/黑名单任一路径都应触发 demobilize）：\n${warLogs.join("\n")}`,
    ).toBeDefined();
    // 收摊由姿态翻转触发（reason=0 POSTURE）——canonical 覆盖预置计划会先走
    // TARGET_SWITCH(5) recall 且无 demobilize 日志，此断言同时是单写者旁证。
    expect(
      verdict?.reason,
      `收摊原因 reason=${verdict?.reason} ≠ 0（POSTURE）——预置计划被其他路径收摊`,
    ).toBe(0);
    // 核验 = failure（核验时点 fresh fact towers=1——塔未破不判胜）。
    expect(
      verdict?.outcome,
      `裁决 outcome=${verdict?.outcome} ≠ failure——fresh fact + 塔在应判未胜`,
    ).toBe("failure");
    // 满额冷却 20000t（对照：unknown→10000 半额、success→无黑名单，单测层）。
    expect(verdict?.blacklist, `failure 核验黑名单 ${verdict?.blacklist}t ≠ 满额 20000t`).toBe(
      20000,
    );
    expect(blAfter, `核验后 warBlacklist 未登记 ${TARGET}`).toBeDefined();
    if (blAfter) {
      const blRaw = blAfter.replace(/&#x3E;/g, ">").replace(/&#x22;/g, '"');
      const m = blRaw.match(new RegExp(`${TARGET}@(\\d+)`));
      const until = m ? Number(m[1]) : 0;
      expect(
        until,
        `黑名单冷却不足（bl=${blRaw}，核验 tick=${verdict?.tick}）——failure 应满额 20000t`,
      ).toBeGreaterThanOrEqual((verdict?.tick ?? 0) + 19000);
    }
    // 核验后 plan 清除（收摊执行）。
    const planGone = afterVerdict.filter(s => s.targetRoom !== TARGET);
    expect(planGone.length, `核验后 warPlan 未清除——收摊未执行`).toBeGreaterThan(0);
    // 冷却期内不重立项（canonical 静默 + 黑名单双保险）。
    const rePlanned = afterVerdict.some(s => s.targetRoom === TARGET);
    expect(rePlanned, `黑名单冷却期内 ${TARGET} 被重新立项——冷却失效`).toBe(false);
    expect(errors, `全程检测到 JS 错误 ${errors} 条`).toBe(0);
  }, 1200000);
});
