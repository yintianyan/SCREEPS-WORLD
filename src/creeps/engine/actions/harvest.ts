/**
 * Harvest actions — 从 source / mineral 采集。
 */
import type { ActionCandidate, ActionContext } from "../action-types";
import { CONFIG } from "../../../config";
import { moveToTarget, registerAnchor } from "../../movement";
import { ACTION_RANGE_NEAR, countedIntent, runAction } from "./helpers";
import { getSource } from "../../support/targeting";
import { sampleSpan } from "./helpers";
import {
  classifyLinkRole,
  computeControllerLinkTarget,
  findStorageLink,
} from "../../../domain/economy/links";
import { resolveControllerDowngradeRisk } from "../../../domain/economy/downgrade-risk";

/**
 * 从 source 采集（通用）。resolve 过滤空 source（再生期 energy===0），避免
 * harvest→ERR_NOT_ENOUGH_RESOURCES→idle 无限振荡；空时 fallthrough 或 idle+park。
 * execute 中 ERR_NOT_ENOUGH_RESOURCES 不设 idle：resolve 已过滤，此处仅为跨 tick 竞态
 * （resolve 通过后 source 被其他 creep 采空）——瞬时竞态，保持 acquire 自动重试比切 idle 更快恢复。
 */
export function harvestSource(): ActionCandidate<Source> {
  return {
    name: "harvest:source",
    resolve: ac => {
      const source = getSource(ac.creep, ac.snapshot);
      if (!source || source.energy === 0) return undefined;
      return source;
    },
    execute: (ac, source) => {
      // 采集计量归 economy 的房间级差分采样 — creep 侧同 tick 背包差值在官服恒 0。
      runAction(ac.creep, source, ACTION_RANGE_NEAR, () => ac.creep.harvest(source));
    },
  };
}

/** stationaryMine 的 resolve 返回类型。 */
interface StationaryMineTarget {
  source: Source;
  container: StructureContainer | undefined;
  link: StructureLink | undefined;
}

/**
 * 站桩采集并同 tick 倒能（定点 miner 专用）。
 * 关键（[Facts]）：harvest 与 transfer 是独立 intent，可同 tick 执行——站 source container 上
 * 或 source 与 sink 均 range<=1，1 CARRY 维持满吞吐 10/tick，消除「采满停一 tick 倒能」的 ~17% 损失。
 * 触发条件：source 旁 range<=1 有 container/link 站桩点，无则回退 harvestSource。
 * 同时置于 acquire[0] 与 work[0]：绕开「单 tick 只跑一条链」限制；作为 work[0] 拦截站桩矿工不离岗。
 */
export function stationaryMine(): ActionCandidate<StationaryMineTarget> {
  return {
    name: "harvest:stationary-mine",
    resolve: ac => {
      const source = getSource(ac.creep, ac.snapshot);
      if (!source) return undefined;
      const container = sourceAdjacentContainer(ac, source);
      const link = sourceAdjacentLink(ac, source);
      if (!container && !link) return undefined;
      return { source, container, link };
    },
    execute: (ac, target) => {
      const { source, container, link } = target;
      // 健壮性（2026-08-01）：source link 只在有下游出口时可灌——storage link 存在（能量瞬移进
      // hub，hauler 排空）或 controller link 按需求驱动目标仍有需求（RCL<8 升级/RCL8 保级）。
      // 无出口时灌 link 只会积压 → container 满 → drop 衰减损失（rcl8-endgame 5000t 回归实证）。
      const probe = (part: string) => `harvest:stationary-mine#${part}`;
      const linkUsable =
        link !== undefined &&
        sampleSpan(ac.creep, probe("link-outlet"), () => linkHasOutlet(ac, link));
      // 站位：默认站 container 之上（range 0 倒能）或 source 旁。特例——source link 与 container
      // 分居 source 两侧、站 container 够不到 link（range>1）时，改站「贴 source 且贴 link」格，
      // 同 tick 倒进 link，能量经 link 网络瞬移入库，免去远距离 hauler 往返（source#1 病灶）。
      const linkStand =
        linkUsable &&
        ac.creep.pos.getRangeTo(link.pos) > 1 &&
        !(container && container.pos.getRangeTo(link.pos) <= 1)
          ? findSourceLinkStand(ac, source, link)
          : undefined;
      const standTarget: RoomPosition | { pos: RoomPosition } = linkStand ?? container ?? source;

      // 已在矿位 → 登记高优先级锚：站桩矿工让出矿位 = 采集吞吐崩塌，
      // 集中解算时拒绝被低优先级移动方推挤（若本 tick 又登记了移动意图，锚自动失效）。
      if (ac.creep.pos.getRangeTo(source) <= 1) {
        registerAnchor(ac.creep, CONFIG.movement.trafficPriority.anchorMiner);
      }

      // 站桩维护：站立的 source container 血量 < 80%（与 repairNearbyContainer 阈值一致）先修再采。
      // harvest 与 repair 互斥（不能同 tick），空手时先采一 tick 攒能量、本 tick 不倒，下一 tick 即修；
      // 防止 source container 坍塌断链。
      if (
        container &&
        ac.creep.pos.getRangeTo(container) <= 1 &&
        container.hits < container.hitsMax * 0.8
      ) {
        if (ac.creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
          countedIntent("repair", () => ac.creep.repair(container));
        } else if (
          source.energy > 0 &&
          sampleSpan(ac.creep, probe("harvest-intent"), () =>
            countedIntent("harvest", () => ac.creep.harvest(source)),
          ) === ERR_NOT_IN_RANGE
        ) {
          sampleSpan(ac.creep, probe("move"), () => moveToTarget(ac.creep, standTarget));
        }
        return;
      }

      // 无下游出口时不把背包倒在地上。drop 只在「背包满 且 身边 sink 全满」时触发，
      // 而那正是本房消化不了这度电的时候：落地即衰减，再被 hauler 捡回来走一趟（实测 W38S56
      // 地上 1179、150 拍里 pickedUp=1250）。抱着不动既不衰减也不产生往返签发，container 一被
      // 消费侧排空，同一判据自动放行。只封「无 storage」的房（RCL<4）——有库的房 container 满
      // 是暂态，drop→捡 仍是正确的吞吐换损耗。锚已先于此处登记 ⇒ 站桩矿位不失。
      const sinkOpen =
        (container !== undefined && container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) ||
        (linkUsable && link !== undefined && link.store.getFreeCapacity(RESOURCE_ENERGY) > 0);
      if (
        !sinkOpen &&
        ac.snapshot.storage === undefined &&
        ac.creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0
      ) {
        return;
      }

      // 背压时跳过注定失败的 harvest。身边 sink 全满且背包满 ⇒ harvest 必返 ERR_FULL，
      // 白付一次 intent（线上实证 10-27：幼房 4 个 container 2000/2000、link 全满，2 只满载
      // harvester 每拍仍付 harvest+drop ≈0.8 CPU）。其余分支（倒能/drop/站位）保持原样，
      // 世界状态与 HEAD 逐字一致，只少一次失败 API 调用。
      const backpressured = !sinkOpen && ac.creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0;
      const harvestResult =
        source.energy === 0
          ? ERR_NOT_ENOUGH_RESOURCES
          : backpressured
            ? ERR_FULL
            : sampleSpan(ac.creep, probe("harvest-intent"), () =>
                countedIntent("harvest", () => ac.creep.harvest(source)),
              );
      if (harvestResult === ERR_NOT_IN_RANGE) {
        sampleSpan(ac.creep, probe("move"), () => moveToTarget(ac.creep, standTarget));
        return;
      }
      // 已在采集范围。若选定了 link 站位而尚未站上去，同 tick 移动过去 ——
      // harvest 与 move 是独立 intent，重定位期间照常采集，零吞吐损失。
      if (linkStand && (ac.creep.pos.x !== linkStand.x || ac.creep.pos.y !== linkStand.y)) {
        sampleSpan(ac.creep, probe("move"), () => moveToTarget(ac.creep, linkStand));
      }
      // 不在 container 上且无 linkStand → 移动到 container 站桩位。
      // harvest 返回 OK 说明在 source range 1 内，但可能不在 container 上——
      // 如 source 旁有多格可站，creep 落在非 container 格上，能采但够不到 container
      // 倒能。move 与 harvest 是独立 intent，移动期间继续采集，零吞吐损失。
      else if (container && !ac.creep.pos.isEqualTo(container.pos)) {
        sampleSpan(ac.creep, probe("move"), () => moveToTarget(ac.creep, container.pos, 0));
      }
      // 同 tick 倒能：link 优先，其次 container（均需 range<=1 且有空位）。
      // 批量倒能：每拍 transfer 约 0.19 CPU（本服 intent 单价），背包留出下一拍采集量
      // 再倒 —— 5 WORK 时 40/50 才倒，transfer 次数约降到 1/4，吞吐不变。
      const harvestRate = ac.creep.body.filter(p => p.type === WORK).length * 2;
      if (
        ac.creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 &&
        (harvestRate <= 0 || ac.creep.store.getFreeCapacity(RESOURCE_ENERGY) < harvestRate)
      ) {
        const sink =
          linkUsable &&
          ac.creep.pos.getRangeTo(link) <= 1 &&
          link.store.getFreeCapacity(RESOURCE_ENERGY) > 0
            ? link
            : container &&
                ac.creep.pos.getRangeTo(container) <= 1 &&
                container.store.getFreeCapacity(RESOURCE_ENERGY) > 0
              ? container
              : undefined;
        if (sink) {
          sampleSpan(ac.creep, probe("transfer-intent"), () =>
            countedIntent("transfer", () => ac.creep.transfer(sink, RESOURCE_ENERGY)),
          );
        } else if (ac.creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) {
          // 采集空间耗尽且身边 sink 均满 → 原地 drop 保持在位继续采，
          // 掉落能量由 hauler 的 pickupDroppedEnergy 回收，绝不离岗去 fill/build/upgrade。
          countedIntent("drop", () => ac.creep.drop(RESOURCE_ENERGY));
        }
      }
    },
  };
}

/**
 * source link 是否有可用的下游出口（2026-08-02 死锁修复，与 link-system 传输计划同口径）：
 *   - storage link 存在 → true（能量瞬移进 hub，hauler 排空最后一公里）
 *   - spawn link 存在且有空位 → true（keeper 排空到孵化现金池）；
 *   - 否则 controller link 存在且 computeControllerLinkTarget > 0 → true。即使 controller link
 *     暂时充满也返回 true：upgrader 持续消耗，停倒会造成「controller link 满 → 停倒 → source
 *     link 空 → 无法补给」死锁。
 *   - 否则 false：link 是死资产（RCL8 停供 + 无 storage link），灌 container 走 hauler 物流。
 */
function linkHasOutlet(ac: ActionContext, link: StructureLink): boolean {
  const snap = ac.snapshot;
  if (snap.storage) {
    // 与布局分类同源（storageAnchorRange=3）：旧实现 range<=2 找不到距 3 格的 storage link，
    // 于是 storage 分支恒假、退化到 controller link；controller 满时 source link 无出口。
    const storageLink = findStorageLink(snap);
    // storage link 存在且有空闲容量 → source link 有出口（hauler 排空 + link-system 传输）。
    // storage link 满（free=0）→ 无出口 → harvester 应倒 container 而非灌满 source link。
    if (
      storageLink &&
      storageLink.id !== link.id &&
      storageLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0
    ) {
      return true;
    }
  }
  const spawnLink = snap.links.find(
    l =>
      l.id !== link.id &&
      classifyLinkRole(
        l.pos,
        snap.sources.map(s => s.pos),
        snap.controller?.pos,
        snap.storage?.pos,
        CONFIG.economy.link.anchorRange,
        snap.spawns.map(s => s.pos),
      ) === "spawn",
  );
  if (spawnLink && spawnLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return true;
  const ctrl = snap.controller;
  if (!ctrl || !ctrl.my) return false;
  const ctrlLink = snap.links.find(l => l.id !== link.id && l.pos.getRangeTo(ctrl.pos) <= 2);
  if (!ctrlLink) return false;
  const target = computeControllerLinkTarget(
    snap.rcl,
    ctrl,
    snap.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0,
    ctrlLink.store.getCapacity(RESOURCE_ENERGY),
    resolveControllerDowngradeRisk(Memory.rooms[snap.roomName]?.controllerDowngradeRisk, ctrl),
  );
  // target=0 表示 RCL8 满级且无降级风险 → controller link 不需要能量 → 死资产。
  // target>0 且有空闲容量 → true：修复了 target 低（如 320）时 OLD 代码误判 false 导致的
  // 「停倒 → source link 空 → controller link 耗尽后无法补给」死锁。
  // controller link 完全满（freeCapacity=0）→ false：灌 container 走 hauler 物流（rcl5-links 回归实证）。
  return target > 0 && ctrlLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
}

/**
 * 找「贴 source 且贴 link（均 range<=1）」的可站格，供 harvester 开 link 挖矿。
 * 背景：source container 与 source link 分居 source 两侧时，站 container 够不到 link，
 * 只能灌 container 靠 hauler 远搬；改站同时贴两者的格后可同 tick 倒进 link，能量瞬移入库。
 * 扫 source 八邻域：非墙 + 距 link range<=1 + 非 link 本格 + 无阻挡结构 → 首个命中即返回；
 * 找不到（几何无解）返回 undefined，调用方回退 container 站位。
 */
function findSourceLinkStand(
  ac: ActionContext,
  source: Source,
  link: StructureLink,
): RoomPosition | undefined {
  // 防御：无 getTerrain（异常上下文）时放弃 link 站位、回退 container，不抛错。
  if (typeof ac.creep.room.getTerrain !== "function") return undefined;
  const terrain = ac.creep.room.getTerrain();
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      const x = source.pos.x + dx;
      const y = source.pos.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
      if (x === link.pos.x && y === link.pos.y) continue; // link 本格不可站
      if (Math.max(Math.abs(x - link.pos.x), Math.abs(y - link.pos.y)) > 1) continue; // 须够到 link
      if (tileHasObstacleStructure(ac, x, y)) continue; // 跳过被障碍结构占用的格
      return new RoomPosition(x, y, ac.creep.room.name);
    }
  }
  return undefined;
}

/** (x,y) 是否被障碍型结构占用（container/road/rampart 可站，其余结构阻挡）。 */
function tileHasObstacleStructure(ac: ActionContext, x: number, y: number): boolean {
  const s = ac.snapshot;
  for (const list of [s.spawns, s.extensions, s.towers, s.links, s.labs]) {
    for (const st of list) if (st.pos.x === x && st.pos.y === y) return true;
  }
  for (const single of [s.storage, s.terminal, s.factory, s.observer, s.powerSpawn]) {
    if (single && single.pos.x === x && single.pos.y === y) return true;
  }
  return false;
}

/** 找到与 source 相邻（range<=1）的 container（站桩倒能点）。 */
function sourceAdjacentContainer(
  ac: ActionContext,
  source: Source,
): StructureContainer | undefined {
  return ac.snapshot.containers.find(c => c.pos.getRangeTo(source.pos) <= 1);
}

/** 找到本 source 的 source link（RCL5+）。
 * 放宽到 range≤anchorRange(2) 且要求该 link 的 role 为 source（classifyLinkRole 判定，与
 * link-system 分类同源）：让「container 隔在 source 与 link 之间」的几何也能开 link 挖矿；
 * 只认 role===source，绝不误灌 controller/storage link。够不到时由灌能 range≤1 守卫回退 container。 */
function sourceAdjacentLink(ac: ActionContext, source: Source): StructureLink | undefined {
  const range = CONFIG.economy.link.anchorRange;
  const sourcePts = ac.snapshot.sources.map(s => s.pos);
  const ctrlPt = ac.snapshot.controller?.pos;
  const storagePt = ac.snapshot.storage?.pos;
  return ac.snapshot.links.find(
    l =>
      l.pos.getRangeTo(source.pos) <= range &&
      classifyLinkRole(
        l.pos,
        sourcePts,
        ctrlPt,
        storagePt,
        range,
        ac.snapshot.spawns.map(s => s.pos),
      ) === "source",
  );
}

/** harvestMineral 的 resolve 返回类型。 */
interface MineralTarget {
  mineral: Mineral;
}

/**
 * 从 mineral 采集（需要 extractor）。触发条件：房有 extractor + mineral 有储量 + carry 有空间。
 * 用于 source 再生期间的空闲利用（RCL6+）。
 */
export function harvestMineral(): ActionCandidate<MineralTarget> {
  return {
    name: "harvest:mineral",
    resolve: ac => {
      if (!ac.snapshot.extractor) return undefined;
      if (ac.snapshot.minerals.length === 0) return undefined;
      const mineral = ac.snapshot.minerals[0]!;
      if (mineral.mineralAmount <= 0 || ac.creep.store.getFreeCapacity() <= 0) return undefined;
      return { mineral };
    },
    execute: (ac, target) => {
      const { mineral } = target;
      // 站位：mineral 旁 range<=1 有 container 则以 container 为通勤终点（range0 倒矿 + range1 采矿，
      // 零穿梭），镜像 harvester.stationaryMine 的 container 站位，防「采↔倒」来回走格。
      const container = ac.snapshot.containers.find(c => c.pos.getRangeTo(mineral.pos) <= 1);
      const standTarget: RoomPosition | { pos: RoomPosition } = container ?? mineral;
      runAction(ac.creep, standTarget, ACTION_RANGE_NEAR, () => ac.creep.harvest(mineral), {
        [ERR_NOT_ENOUGH_RESOURCES]: () => {
          ac.creep.memory.mode = "idle";
        },
        [ERR_TIRED]: () => {
          ac.creep.memory.mode = "idle";
        },
      });
    },
  };
}
