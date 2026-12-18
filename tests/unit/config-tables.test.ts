import { describe, expect, it } from "vitest";
import { CONFIG } from "../../src/config";
import { registry } from "../../src/bootstrap";
import { buildCadenceTable } from "../../src/kernel/cadence";
import { DEFAULT_PHASE_OPTIONS } from "../../src/domain/economy/phase";
import { DEFAULT_POSTURE_OPTIONS } from "../../src/domain/strategy/posture";
import { DEFAULT_CAPACITY_OPTIONS } from "../../src/domain/strategy/capacity";
import { DEFAULT_AGENDA_OPTIONS } from "../../src/domain/strategy/agenda";
import { DEFAULT_BUDGET_OPTIONS } from "../../src/domain/strategy/budget";
import { DEFAULT_SAFETY_MARGIN_OPTIONS } from "../../src/domain/strategy/safety-margin";
import { DEFAULT_HEALTH_OPTIONS } from "../../src/domain/strategy/economic-health";
import { DEFAULT_READINESS_OPTIONS } from "../../src/domain/strategy/readiness";
import { DEFAULT_BOTTLENECK_OPTIONS } from "../../src/domain/economy/bottleneck";
import { DEFAULT_RESOURCE_HEALTH_OPTIONS } from "../../src/domain/economy/resource-health";
import { DEFAULT_BOOST_POLICY } from "../../src/domain/industry/boost";
import {
  DEFAULT_LINK_CAPACITY,
  DEFAULT_LINK_LOSS_RATIO,
} from "../../src/domain/logistics/flow-planner";
import { DEFAULT_LINK_ROLE_RANGES } from "../../src/domain/economy/links";
import { DEFAULT_WEIGHTS } from "../../src/domain/layout/anchor-selection";
import { DEFAULT_CORRIDOR_OPTIONS } from "../../src/domain/layout/corridor-roads";
import { DEFAULT_ROAD_OPTIONS } from "../../src/domain/layout/road-policy";
import { DEFAULT_PLACER_CONFIG } from "../../src/domain/layout/constraint-placer";
import { DEFAULT_DEFENSE_OPTIONS } from "../../src/domain/layout/task-factory";
import { DEFAULT_LIFECYCLE_OPTIONS } from "../../src/domain/expansion/plan-lifecycle";
import { DEFAULT_RANKING_OPTIONS } from "../../src/domain/expansion/ranking";
import { DEFAULT_RISK_OPTIONS } from "../../src/domain/expansion/risk";
import { DEFAULT_PAYBACK_OPTIONS } from "../../src/domain/expansion/payback";
import { DEFAULT_PRESSURE_OPTIONS } from "../../src/domain/expansion/pressure";
import { DEFAULT_COOLDOWN_CONFIG } from "../../src/domain/expansion/expansion-cooldown";
import { DEFAULT_RHYTHM_OPTIONS } from "../../src/domain/expansion/rhythm";
import { DEFAULT_TIERED_BUDGET_OPTIONS } from "../../src/domain/expansion/budget";
import { DEFAULT_SCORING_OPTIONS } from "../../src/domain/expansion/scoring";
import { DEFAULT_COST_OPTIONS } from "../../src/domain/expansion/cost-model";

/** CONFIG 四表与 cadence 治理表的契约测试（参数表结构冻结）。 */
describe("F1 config tables", () => {
  it("memory.ttl 表：每行含 maxAge 与合法 sweepPolicy", () => {
    for (const [family, entry] of Object.entries(CONFIG.memory.ttl)) {
      expect(entry.maxAge, family).toBeGreaterThan(0);
      expect(["ring", "hook", "planned"]).toContain(entry.sweepPolicy);
    }
  });

  it("memory.segments 配额表：id 唯一且 ≤10 active", () => {
    const segs = CONFIG.memory.segments as Record<string, { id: number } | number>;
    const ids: number[] = [];
    for (const [name, entry] of Object.entries(segs)) {
      if (name === "maxActive") {
        expect(entry as number).toBeLessThanOrEqual(10);
        continue;
      }
      const id = (entry as { id: number }).id;
      expect(Number.isInteger(id), name).toBe(true);
      ids.push(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    // maxActive 的配额校验：登记的 segment 数不得超配额（引擎 10 active 上限的治理闸）。
    expect(ids.length, "登记 segment 数").toBeLessThanOrEqual(CONFIG.memory.segments.maxActive);
  });

  it("memory.ttl ring 行与采样间隔推导一致：maxAge 必须能被对应采样间隔整除", () => {
    // segment-store 的环容量 = maxAge ÷ 采样间隔；若不可整除，容量会取非整数条数，
    // 观察窗口与登记值脱节。此断言钉住推导关系的良构性。
    expect(CONFIG.memory.ttl.telemetryRing!.maxAge % CONFIG.telemetry.cpuSampleInterval).toBe(0);
    expect(CONFIG.memory.ttl.economyRing!.maxAge % CONFIG.telemetry.economySampleInterval).toBe(0);
    expect(CONFIG.memory.ttl.eventLogRing!.maxAge % CONFIG.telemetry.cpuSampleInterval).toBe(0);
  });

  it("cadence 表：覆盖全部注册系统，override 值 ≥1，且与 CONFIG 覆盖层一致", () => {
    const table = buildCadenceTable(registry);
    for (const system of registry.getSystems()) {
      const entry = table.get(system.name);
      expect(entry, system.name).toBeDefined();
      expect(entry!.interval, system.name).toBeGreaterThanOrEqual(1);
      const override = CONFIG.cpu.cadenceOverrides?.[system.name];
      if (override !== undefined) {
        expect(entry!.via, system.name).toBe("override");
        expect(entry!.interval, system.name).toBe(Math.max(1, override));
      }
    }
  });
});

// 线上幼房 W38S56（83323951）：`energyCapacityAvailable=450`，而 spawnQueue 里躺着 cost 500 的
// upgrader（retries 已烧到 9）与 cost 800 的 hauler —— selectBody 原本只比模板声明的 minCapacity，
// 从不比这份 body 的真实成本，于是容量刚好卡在某个数值上的房会拿到**永远付不起**的请求，
// 在 spawn-manager:478 每次尝试烧 retries、烧穿即隔离 1000 拍。这条不变量必须长期钉住。
describe("selectBody 产物必须落在给定容量内", () => {
  it("全角色 × 关键容量档 × rcl 组合：bodyCost(产物) ≤ 给定容量", async () => {
    const { BODY_TEMPLATES, bodyCost, selectBody } = await import("../../src/config/bodies");
    const capacities = [300, 350, 400, 450, 500, 550, 800, 1050, 1300, 1800, 1950];
    const bad: string[] = [];
    for (const cap of capacities) {
      for (const role of Object.keys(BODY_TEMPLATES)) {
        for (const opts of [{}, { rcl: 2 }, { rcl: 4 }, { rcl: 8 }, { hasRoad: false }]) {
          const cost = bodyCost(selectBody(role, cap, opts));
          if (cost > cap) bad.push(`${role} cap=${cap} opts=${JSON.stringify(opts)} cost=${cost}`);
        }
      }
      // 远矿 hauler 的无路档是另一条分支，单独扫一遍
      for (const opts of [{ hasRoad: false }, { rcl: 8, hasRoad: false }]) {
        const cost = bodyCost(selectBody("remoteHauler", cap, opts));
        if (cost > cap)
          bad.push(`remoteHauler cap=${cap} opts=${JSON.stringify(opts)} cost=${cost}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

/**
 * 配置化重构防回流：「参数存在于 CONFIG 但生产调用仍使用域默认值」属于假配置化 ——
 * 域侧 DEFAULT_* 只允许是 CONFIG 的引用投影，禁止再保存一份生产值副本。
 * （生产消费端可追溯是配置化重构的最大行为风险条款——覆盖层顺序、单位误读、
 * 同名异义合并都靠"每个字段能追到消费端"这条底线拦截。）
 */
describe("域默认对象必须是 CONFIG 投影（单源）", () => {
  it("DEFAULT_PHASE_OPTIONS 与 CONFIG.economy.phase 引用相等（不是复制值）", () => {
    expect(DEFAULT_PHASE_OPTIONS).toBe(CONFIG.economy.phase);
  });

  it("DEFAULT_POSTURE_OPTIONS 与 CONFIG.posture 引用相等（不是复制值）", () => {
    expect(DEFAULT_POSTURE_OPTIONS).toBe(CONFIG.posture);
  });

  it("strategy 家族（capacity/agenda）DEFAULT_* 与对应 CONFIG 分区引用相等", () => {
    expect(DEFAULT_CAPACITY_OPTIONS).toBe(CONFIG.capacity);
    expect(DEFAULT_AGENDA_OPTIONS).toBe(CONFIG.agenda);
  });

  it("phase 派生字段与共享源同值：水线豁免/破产线取 waterlines，欠员编制取 roles.harvester", () => {
    // 即使有人把投影改成内联字面量（引用相等测试已红），这三条仍能定位到具体漂移字段。
    expect(CONFIG.economy.phase.investmentReserveFloor).toBe(
      CONFIG.economy.waterlines.sprintStorage,
    );
    expect(CONFIG.economy.phase.bankruptReserveFloor).toBe(
      CONFIG.economy.waterlines.sustainedStorage,
    );
    expect(CONFIG.economy.phase.harvesterMinStaffing).toBe(CONFIG.roles.harvester.minCount);
  });

  it("expansion 家族全部 DEFAULT_* 与 CONFIG.expansion 对应子段引用相等", () => {
    const projections: readonly [unknown, unknown, string][] = [
      [DEFAULT_LIFECYCLE_OPTIONS, CONFIG.expansion.lifecycle, "lifecycle"],
      [DEFAULT_RANKING_OPTIONS, CONFIG.expansion.ranking, "ranking"],
      [DEFAULT_RISK_OPTIONS, CONFIG.expansion.risk, "risk"],
      [DEFAULT_PAYBACK_OPTIONS, CONFIG.expansion.payback, "payback"],
      [DEFAULT_PRESSURE_OPTIONS, CONFIG.expansion.pressure, "pressure"],
      [DEFAULT_COOLDOWN_CONFIG, CONFIG.expansion.cooldown, "cooldown"],
      [DEFAULT_RHYTHM_OPTIONS, CONFIG.expansion.rhythm, "rhythm"],
      [DEFAULT_TIERED_BUDGET_OPTIONS, CONFIG.expansion.budget, "budget"],
      [DEFAULT_SCORING_OPTIONS, CONFIG.expansion.scoring, "scoring"],
      [DEFAULT_COST_OPTIONS, CONFIG.expansion.costModel, "costModel"],
    ];
    for (const [domain, config, name] of projections) {
      expect(domain, name).toBe(config);
    }
  });

  it("costModel 编队人数与 expansion.pioneerWorkers/pioneerBuilders 共源（估算跟随真实编队）", () => {
    expect(CONFIG.expansion.costModel.pioneerWorkerCount).toBe(CONFIG.expansion.pioneerWorkers);
    expect(CONFIG.expansion.costModel.pioneerBuilderCount).toBe(CONFIG.expansion.pioneerBuilders);
  });

  it("remote/logistics/layout 家族 DEFAULT_* 与对应 CONFIG 分区引用或派生关系成立", () => {
    // 引用相等（投影）：
    expect(DEFAULT_BOOST_POLICY).toBe(CONFIG.boost.policy);
    expect(DEFAULT_BUDGET_OPTIONS).toBe(CONFIG.strategy.budget);
    expect(DEFAULT_SAFETY_MARGIN_OPTIONS).toBe(CONFIG.strategy.safetyMargin);
    expect(DEFAULT_HEALTH_OPTIONS).toBe(CONFIG.strategy.economicHealth);
    expect(DEFAULT_READINESS_OPTIONS).toBe(CONFIG.strategy.readiness);
    expect(DEFAULT_BOTTLENECK_OPTIONS).toBe(CONFIG.economy.bottleneck);
    expect(DEFAULT_RESOURCE_HEALTH_OPTIONS).toBe(CONFIG.economy.resourceHealth);
    expect(DEFAULT_WEIGHTS).toBe(CONFIG.layout.anchorWeights);
    expect(DEFAULT_CORRIDOR_OPTIONS).toBe(CONFIG.layout.corridor);
    expect(DEFAULT_ROAD_OPTIONS).toBe(CONFIG.layout.road);
    expect(DEFAULT_PLACER_CONFIG).toBe(CONFIG.layout.placer);
    expect(DEFAULT_DEFENSE_OPTIONS).toBe(CONFIG.layout.defense);
    // 派生相等（字段映射）：
    expect(DEFAULT_LINK_CAPACITY).toBe(CONFIG.economy.link.capacity);
    expect(DEFAULT_LINK_LOSS_RATIO).toBe(CONFIG.economy.link.lossRatio);
    expect(DEFAULT_LINK_ROLE_RANGES).toEqual({
      source: CONFIG.economy.link.anchorRange,
      controller: CONFIG.economy.link.anchorRange,
      storage: CONFIG.economy.link.storageAnchorRange,
      spawn: CONFIG.economy.link.spawnAnchorRange,
    });
  });

  it("路由缓存 TTL 单源：CONFIG.logistics.routeCacheTtl 存在且为正", () => {
    // 消费方 agenda-manager / logistics-planner 直接读该字段（静态可查）；
    // 此处钉住字段存在性，防误删后两处内联回潮。
    expect(CONFIG.logistics.routeCacheTtl).toBeGreaterThan(0);
  });

  it("boost.reserveAmount 与 boost.policy.reserveAmount 共源同值（policy 是完整 BoostPolicy 形状）", () => {
    expect(CONFIG.boost.policy.reserveAmount).toBe(CONFIG.boost.reserveAmount);
    expect(CONFIG.boost.policy.minRcl).toBeGreaterThanOrEqual(6);
  });

  it("周期/TTL 族：agenda 预留/超时/保留 与 intel 调度族存在且为正", () => {
    expect(CONFIG.agenda.reservationTtl).toBeGreaterThan(0);
    expect(CONFIG.agenda.operationDeadline).toBeGreaterThan(0);
    expect(CONFIG.agenda.terminalRetention).toBeGreaterThan(0);
    expect(CONFIG.intel.agingInterval).toBeGreaterThan(0);
    expect(CONFIG.intel.observe.scanInterval).toBeGreaterThan(0);
    expect(CONFIG.intel.observe.observeInterval).toBeGreaterThan(0);
    expect(CONFIG.intel.observe.staleAfter).toBeGreaterThan(0);
    expect(CONFIG.intel.observe.range).toBeGreaterThan(0);
    expect(CONFIG.intel.depositIntelMaxAgeTicks).toBeGreaterThan(0);
    // 同值不同义护栏：deposit 与 powerFarm 的威胁记忆 TTL 是两个独立字段，不合并。
    expect(CONFIG.intel.depositThreatMemoryTicks).toBe(CONFIG.powerFarm.threatMemoryTicks);
  });
});
