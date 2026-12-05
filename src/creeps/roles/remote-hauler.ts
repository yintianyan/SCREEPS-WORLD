/** RemoteHauler */
import type { Priority } from "../../kernel/contracts";
import { CONFIG } from "../../config";
import { haulTripCounters, roadBuildCounters } from "../../kernel/global-cache";
import { bumpHaulTrip, observeHaulTrip } from "../../domain/remote/haul-trip";
import { recordRoadBuildObservation, type RoadBuildLeg } from "../../kernel/observability";
import { classifyRoadBuildAttempt, roadBuildRangeBucket } from "../../domain/logistics/road-build";
import type { ActionCandidate, RolePolicy } from "../engine/action-types";
import { fillStorage, haulFillTarget } from "../engine/actions";
import { ACTION_RANGE_NEAR, runAction } from "../engine/actions/helpers";
import { defineRole } from "../engine/role-runner";
import {
  findDroppedEnergyCached,
  findMySitesCached,
  findContainersCached,
  findRuinsCached,
  findTombstonesCached,
} from "../support/room-scans";

/** 就近选择的「值得专程」阈值比例：低于背包空闲 30% 的 container 不值得专程跑。 */
const REMOTE_WORTHWHILE_RATIO = 0.3;

/** 脚下建路的射程上限 — 引擎 build 要求 range < 4（即 ≤ 3）。 */
const UNDERFOOT_BUILD_RANGE_LIMIT = 4;

/**
 * 通勤建路 — 走到哪建到哪：规划器在远矿路径铺 road site，通勤 hauler 路过
 * （build range 3）时顺手 build。build 是非移动动作、移动走意图仲裁，同 tick
 * 叠加不耽误赶路；能量从 carry 出（回程满载腿承担，一次性基建投入）。
 * 无 WORK 部件的 body build 会 ERR_NOT_ENOUGH_RESOURCES，无害跳过 — 但仍浪费
 * CPU 做 find+range 计算，前置 WORK 检查消除无效开销。
 *
 * 摊薄反例（线上实证 W37S54 tick 83188662→83200502）：一条 20 格的链上，11.8k tick 里
 * 每个 site 只拿到 ~5 点进度、roads=0 —— 每趟「就近点一下」会把一次 build 摊到不同的格
 * 子上，300 点永远凑不满，车道被一串永远建不成的 site 永久占住。判据改成射程内先建最
 * 接近完工的那个：射程不变（不额外走路），progress 单调递增（选择稳定，不会来回换）。
 *
 * @internal 导出仅供单元测试 — 业务入口是 withRoadBuild 包裹的通勤候选。
 */
export function buildRoadSiteUnderfoot(
  creep: Creep,
  leg: RoadBuildLeg = creep.memory.mode === "work" ? "work" : "acquire",
): void {
  // 实测账本（heap，不参与任何决策）：远矿路「建成 0」查到今天，缺的从来不是想法，
  // 而是「这一拍到底为什么没施工」的分桶读数。立案与判据见 domain/logistics/road-build。
  const counters = roadBuildCounters(creep.room.name);
  counters.calls++;

  // 早退顺序与成本口径都和改之前一致（先判能、再判人，最后才扫 site）——
  // 账本不能改变 CPU 曲线，否则「加了观测之后行为变了」这笔账就分不清了。
  const energyInStore = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  const workParts = creep.getActiveBodyparts(WORK);
  if (energyInStore <= 0) {
    counters.noEnergy++;
    // 观测拆分（定价）：`noEnergy` 先于射程判定，会把「空手但脚下就有自己的 site」
    // 这一类整个盖住，于是「让空载腿留着能量施工」的收益无法计算。这里只补一次遍历
    // （site 走 room-scans 的按房按 tick 缓存；未命中最坏多一次 `find`，上界=每房每拍 1 次），
    // 不改任何动作、不发 build、不发寻路。
    // 无 WORK 的 body 即便有能也建不动，所以不计 —— 那一类要的动作是 body，不是能量。
    if (workParts > 0) {
      let inRange = 0;
      let inRangeSite: ConstructionSite | undefined;
      for (const site of findMySitesCached(creep.room)) {
        if (creep.pos.getRangeTo(site) < UNDERFOOT_BUILD_RANGE_LIMIT) {
          inRange++;
          inRangeSite ??= site;
        }
      }
      if (inRange > 0) counters.noEnergyInRange++;
      recordRoadBuildObservation(creep, {
        leg,
        outcome: inRange > 0 ? "noEnergyInRange" : "noEnergy",
        siteId: inRangeSite?.id,
        energy: energyInStore,
        workParts,
      });
    } else {
      recordRoadBuildObservation(creep, {
        leg,
        outcome: "noEnergy",
        energy: energyInStore,
        workParts,
      });
    }
    return;
  }
  if (workParts === 0) {
    counters.noWork++;
    // 与上面同族、但补的是**仪器的盲区**：`noEnergyInRange` 前置 `workParts > 0`，所以 0-WORK
    // 走廊（线上实测 W38S56/W39S56 用 `[0W 16C 16M]` 档）里那一列恒为 0，不能被读成「没机会」。
    // 这一列量的正是「补一个 WORK 就会真建上」的拍数 —— WORK 下限之问要有读数。
    // 同样只遍历 room-scans 的**按房按 tick 缓存**：命中即纯数组遍历；未命中时最坏是
    // **本房这一拍多一次 `FIND_MY_CONSTRUCTION_SITES` find**（缓存按房共享 ⇒ 增量上界是
    // 每房每拍 1 次，不随该房 creep 数放大）。不发寻路、不发 build。
    let inRangeSite: ConstructionSite | undefined;
    for (const site of findMySitesCached(creep.room)) {
      if (creep.pos.getRangeTo(site) < UNDERFOOT_BUILD_RANGE_LIMIT) {
        counters.noWorkInRange++;
        inRangeSite = site;
        break;
      }
    }
    recordRoadBuildObservation(creep, {
      leg,
      outcome: inRangeSite ? "noWorkInRange" : "noWork",
      siteId: inRangeSite?.id,
      energy: energyInStore,
      workParts,
    });
    return;
  }

  const sites = findMySitesCached(creep.room);
  let best: ConstructionSite | undefined;
  let bestRange = UNDERFOOT_BUILD_RANGE_LIMIT;
  let bestProgress = -1;
  let inRangeCount = 0;
  let minRange = Infinity;
  let nearest: ConstructionSite | undefined;
  for (const site of sites) {
    const range = creep.pos.getRangeTo(site);
    if (range < minRange) {
      minRange = range;
      nearest = site;
    }
    if (range >= UNDERFOOT_BUILD_RANGE_LIMIT) continue;
    inRangeCount++;
    const progress = site.progress;
    // 更近者优先；同射程内进度高者优先（先把脚下这条链的一格建完，再管下一格）。
    if (range > bestRange || (range === bestRange && progress <= bestProgress)) continue;
    best = site;
    bestRange = range;
    bestProgress = progress;
  }

  const outcome = classifyRoadBuildAttempt({
    energyInStore: creep.store.getUsedCapacity(RESOURCE_ENERGY),
    workParts: creep.getActiveBodyparts(WORK),
    siteCount: sites.length,
    inRangeCount,
  });
  if (outcome !== "proceed") {
    counters[outcome]++;
    if (outcome === "outOfRange") counters[roadBuildRangeBucket(minRange)]++;
    recordRoadBuildObservation(creep, {
      leg,
      outcome: outcome === "outOfRange" ? roadBuildRangeBucket(minRange) : outcome,
      siteId: nearest?.id,
      energy: energyInStore,
      workParts,
    });
    return;
  }
  // build() 的资源结算发生在意图执行阶段（本 tick 读不到余额差），所以投入速率不由
  // creep 侧计量 —— 交给 road-planner 的 roadProgressSum 快照做差。
  const target = best!;
  const code = creep.build(target);
  if (code === OK) counters.built++;
  else counters.buildRejected++;
  recordRoadBuildObservation(creep, {
    leg,
    outcome: code === OK ? "built" : "buildRejected",
    siteId: target.id,
    rc: code,
    energy: energyInStore,
    workParts,
  });
}

/** 包装通勤候选：执行前先建脚下的路（移动意图由内层 execute 照常登记）。 */
function withRoadBuild<T>(inner: ActionCandidate<T>): ActionCandidate<T> {
  return {
    name: inner.name,
    resolve: inner.resolve,
    execute: (ac, target) => {
      buildRoadSiteUnderfoot(ac.creep);
      inner.execute(ac, target);
    },
  };
}

/** 从远矿 container 取能。 */
function withdrawRemoteContainer(): ActionCandidate<StructureContainer> {
  return {
    name: "remote-hauler:withdraw-container",
    resolve: ac => {
      const remoteTarget = ac.creep.memory.remoteTarget;
      if (!remoteTarget || ac.creep.room.name !== remoteTarget) return undefined;
      return findRemoteContainer(ac.creep);
    },
    execute: (ac, container) => {
      const available = container.store.getUsedCapacity(RESOURCE_ENERGY);
      const carryFree = ac.creep.store.getFreeCapacity(RESOURCE_ENERGY);
      const amount = Math.min(available, carryFree);
      if (amount <= 0) return;
      runAction(ac.creep, container, ACTION_RANGE_NEAR, () =>
        ac.creep.withdraw(container, RESOURCE_ENERGY, amount),
      );
    },
  };
}

/** 从远矿房坟墓/废墟中提取遗留能量。
 * 坟墓/废墟不能用 pickup，必须用 withdraw。远矿房 creep 死亡后留下坟墓，
 * 坟墓在 5 tick 后消失，能量随之灭失——应优先于 container 回收（container 不衰减）。
 * minAmount 过滤零头：大额遗留值得专程，零头由链尾实例兜底（与本地 hauler 同构）。 */
function lootRemoteRemains(minAmount = 0): ActionCandidate<Tombstone | Ruin> {
  return {
    name: "remote-hauler:loot-remains",
    resolve: ac => {
      const remoteTarget = ac.creep.memory.remoteTarget;
      if (!remoteTarget || ac.creep.room.name !== remoteTarget) return undefined;
      const threshold = Math.max(1, minAmount);
      const candidates: (Tombstone | Ruin)[] = [];
      for (const t of findTombstonesCached(ac.creep.room)) {
        if (t.store.getUsedCapacity(RESOURCE_ENERGY) >= threshold) candidates.push(t);
      }
      for (const r of findRuinsCached(ac.creep.room)) {
        if (r.store.getUsedCapacity(RESOURCE_ENERGY) >= threshold) candidates.push(r);
      }
      if (candidates.length === 0) return undefined;
      return ac.creep.pos.findClosestByRange(candidates) ?? candidates[0];
    },
    execute: (ac, remains) => {
      const available = remains.store.getUsedCapacity(RESOURCE_ENERGY);
      const carryFree = ac.creep.store.getFreeCapacity(RESOURCE_ENERGY);
      const amount = Math.min(available, carryFree);
      if (amount <= 0) return;
      runAction(ac.creep, remains, ACTION_RANGE_NEAR, () =>
        ac.creep.withdraw(remains, RESOURCE_ENERGY, amount),
      );
    },
  };
}

/** 拾取远矿房地上掉落的能量（remoteHarvester drop 的）。
 * minAmount 过滤零头：大额溢出值得专程，零头由链尾实例兜底（与本地 hauler 同构）。 */
function pickupRemoteDropped(minAmount = 0): ActionCandidate<Resource> {
  return {
    name: "remote-hauler:pickup-dropped",
    resolve: ac => {
      const remoteTarget = ac.creep.memory.remoteTarget;
      if (!remoteTarget || ac.creep.room.name !== remoteTarget) return undefined;
      return findDroppedEnergy(ac.creep, minAmount);
    },
    execute: (ac, dropped) => {
      runAction(ac.creep, dropped, ACTION_RANGE_NEAR, () => ac.creep.pickup(dropped));
    },
  };
}

/** 在远矿房按就近原则查找 container 取能。
 *
 * 目标：以最快速度满载运回主房。近处 source 能满载就不跑远处；
 * 近处不足时去远处，绝不停在一处等资源——取完即走，下 tick 重新评估。
 *
 * 三层贪心：
 * Round 1 — 最近的「够满载」的 container (available ≥ carryFree) → 一次取满，距离最近者
 * Round 2 — 无够满载时，最近的「值得专程」的 container (≥ carryFree × 30%) → 取完即走
 * Round 3 — 都不值得专程时，选能量最大的（去积攒处比在空 container 旁等强）
 *
 * container 列表走 per-tick per-room 共享缓存（同房多 hauler 一次 find），
 * 消除「角色禁止全房 find」硬约束违规。每 tick 重新评估目标——
 * 不缓存 containerId，实现取完近处即走、不停留等回填。 */
export function findRemoteContainer(creep: Creep): StructureContainer | undefined {
  const containers = findContainersCached(creep.room).filter(
    c => c.store.getUsedCapacity(RESOURCE_ENERGY) > 0,
  );
  if (containers.length === 0) return undefined;

  const carryFree = creep.store.getFreeCapacity(RESOURCE_ENERGY);
  if (carryFree <= 0) return undefined;

  // 按距离从近到远排序。
  const sorted = containers
    .map(c => ({
      container: c,
      energy: c.store.getUsedCapacity(RESOURCE_ENERGY),
      dist: creep.pos.getRangeTo(c),
    }))
    .sort((a, b) => a.dist - b.dist);

  // Round 1：最近的「够满载」的 container。
  for (const e of sorted) {
    if (e.energy >= carryFree) return e.container;
  }

  // Round 2：最近的「值得专程」的 container。
  const worthwhile = carryFree * REMOTE_WORTHWHILE_RATIO;
  for (const e of sorted) {
    if (e.energy >= worthwhile) return e.container;
  }

  // Round 3：都不值得专程 — 选能量最大的（去积攒处比在空 container 旁等强）。
  let best = sorted[0]!;
  for (const e of sorted) {
    if (e.energy > best.energy) best = e;
  }
  return best.container;
}

/** 在远矿房查找最近的掉落能量。

 * 掉落资源列表走 per-tick per-room 缓存：远矿房无 RoomSnapshot 预热，
 * 若每 tick 直接 room.find，container 空档期内 acquire 链每 tick 都会全房扫描，
 * 违反「角色禁止全房 find」硬约束。缓存生命周期单 tick，同房多 hauler 共享。
 */
function findDroppedEnergy(creep: Creep, minAmount = 0): Resource | undefined {
  const all = findDroppedEnergyCached(creep.room);
  const resources = minAmount > 0 ? all.filter(r => r.amount >= minAmount) : all;
  if (resources.length === 0) return undefined;
  return creep.pos.findClosestByRange(resources) ?? resources[0];
}

/**
 * 逐趟实测（纯观测，不改任何行为）：每拍推进搬运趟状态机，趟完成记进目标房账本。
 *
 * 为什么需要：编制模型（domain/remote/staffing）按「理想往返 × 每次满载」算搬运工数量，
 * 而线上远矿账本只给整条线的到货与补员成本 —— 到货只有模型一半时，分不清是
 * 装载率低（取了零头就走）、等货久（容器被抽空、采集接不上）还是单纯路远。
 * 这份账本把一趟拆成耗时/等货/载量/容量/主房逗留/出门通勤，成因从此可判。
 *
 * 趟的边界是「主房卸空 → 下一次主房卸空」的完整周期：首版从「远矿开始装货」起算，
 * 线上读数随即暴露盲区 —— W36S58 容器常满、装载率 0.98，可 3 只里平均只有 1.58 只在途，
 * 每趟完成后约 137 拍不在远矿房内，而这段恰好落在账外，分不清是主房耽搁还是出门路远。
 *
 * 等货判据取 container 与掉落堆（都走按房按拍共享缓存）；坟墓/废墟不计 —— 它们出现的拍
 * 本就有候选可执行，不影响「无货可取」的语义。死在途中的趟不经过完成分支，账本只计
 * 完成的趟（幸存者口径：真实每只吞吐 ≤ 这里的读数）。
 *
 * @internal 导出仅供单元测试 — 业务入口是 policy.gate。
 */
export function observeRemoteHaulTrip(creep: Creep): void {
  const remoteTarget = creep.memory.remoteTarget;
  const home = creep.memory.home;
  if (!remoteTarget || !home) return;
  const inRemote = creep.room.name === remoteTarget;
  const inHome = creep.room.name === home;
  if (!inRemote && !inHome) return;

  // 只在「可能记等货」的态下才扫货源，其余态不付这次遍历。
  let sourceAvailable = true;
  if (inRemote && creep.memory.mode === "acquire") {
    sourceAvailable =
      findContainersCached(creep.room).some(c => c.store.getUsedCapacity(RESOURCE_ENERGY) > 0) ||
      findDroppedEnergyCached(creep.room).length > 0;
  }
  const outcome = observeHaulTrip(creep.memory.haulTrip, {
    tick: Game.time,
    inRemote,
    inHome,
    mode: creep.memory.mode,
    carried: creep.store.getUsedCapacity(RESOURCE_ENERGY),
    capacity: creep.store.getCapacity(RESOURCE_ENERGY),
    sourceAvailable,
  });
  if (outcome.completed) bumpHaulTrip(haulTripCounters(remoteTarget), outcome.completed);
  if (outcome.state) creep.memory.haulTrip = outcome.state;
  else if (creep.memory.haulTrip) delete creep.memory.haulTrip;
}

const policy: RolePolicy = {
  park: true,
  // 恒返回 true：只是借 gate 的「每拍、候选链之前必跑」时序挂观测。
  gate: ac => {
    observeRemoteHaulTrip(ac.creep);
    return true;
  },
  onCommute: creep => {
    if (creep.memory.mode !== "work" || creep.room.name !== creep.memory.remoteTarget) return;
    buildRoadSiteUnderfoot(creep, "commute");
  },
  // 原 role-runner 硬编码 `role === "remoteHauler" && mode === "work" && room === home`
  //   下沉为角色钩子。work 在 home 房无候选时切 idle（ensureHome 保持在家）；
  //   acquire 在 home 房不切 idle（保持 acquire mode，ensureHome 导航去 remoteTarget）。
  shouldIdleWhenNoCandidate: ac => {
    const c = ac.creep;
    return c.memory.mode === "work" && c.room.name === c.memory.home;
  },
  acquire: [
    // 大额衰减资源优先回收：坟墓/废墟/掉落堆在衰减或限时灭失，container 不衰减。
    // 阈值（lootThreshold）挡住零头——只有值得专程的大额遗留才插队；
    // 否则 container 满溢时 harvester 持续 drop 少量能量，hauler 每 tick 被零头吸引
    // 离开 container、拾取少量又回来，来回抖动且满 container 始终没被抽干（溢出根源未除）。
    withRoadBuild(lootRemoteRemains(CONFIG.economy.lootThreshold)),
    withRoadBuild(pickupRemoteDropped(CONFIG.economy.lootThreshold)),
    // 从 container 取能（不衰减，可延后）。先抽满 container 消除溢出根源。
    withRoadBuild(withdrawRemoteContainer()),
    // 零头兜底 — 仅当无大额遗留且无 container 可取时才触发。
    withRoadBuild(lootRemoteRemains(1)),
    withRoadBuild(pickupRemoteDropped()),
  ],
  work: [
    // 存入 storage（RCL4+）。
    withRoadBuild(fillStorage()),
    // 回退：直送 spawn/extension。
    withRoadBuild(haulFillTarget()),
    // 所有 sink 满 — 待命（ensureHome 会导航回 home，parkIdleCreep 归位）。
  ],
};

export const remoteHaulerRole = defineRole("remoteHauler", 1 as Priority, policy);
