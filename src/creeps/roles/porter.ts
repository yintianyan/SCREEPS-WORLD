/** Porter 粮道员 — storage → controller container/controller link 长途单向补给。
 *
 *  职责划转（2026-11-29）：cc 供能原由 distributor（短途分发身体）跨 20+ 格跑长途，
 *  运力错配且形成 storage 双向接触（读core喂+回吐），能量流向不明。
 *  单向律（本角色为读侧专岗）：
 *    source → harvester → 源container → hauler(只写) → STORAGE
 *           → porter(只读长途) → controller container/controller link → upgrader(只读站位)
 *  E2（storage 落成）上岗，常驻 1；RCL6+ link 网络接管主运量后退化为备援（编制不撤）。
 */
import type { Priority } from "../../kernel/contracts";
import type { ActionCandidate, ActionContext, RolePolicy } from "../engine/action-types";
import { CONFIG } from "../../config";
import { resolveControllerDowngradeRisk } from "../../domain/economy/downgrade-risk";
import { ACTION_RANGE_NEAR, runAction } from "../engine/actions/helpers";
import { defineRole } from "../engine/role-runner";

/** 供能站（controller container 或 controller link）缺能补货的起送阈值：
 *  空余 ≥ 此值才值得跑一趟（2000 容量的 10%）— 常驻岗位保站基本满，不追求极致满仓。 */
export const STATION_RESTOCK_THRESHOLD = 200;

/**
 * storage 取能水位表 —— 单向律下 porter 是 storage 的唯一长途读侧，
 * 因此升级车道的库存保护必须落在这里。
 *
 * 成因：职责划转把 cc 供能从 distributor 搬到 porter，同时摘掉了 upgrader 的
 * storage 直读与它的取能水位表。但水位表没有随职责迁过来 —— porter 只判
 * `storage > 0`，而 upgrader 的门禁只要 cc/link 有能就放行（porter 恰好保证 cc 恒有能），
 * 于是「storage 低于地板就停抽」这道保护在划转后净消失，storage 被无闸抽干。
 * 现网实测 6,436 拍 storage 始终夹在 9,531–12,552，净 −0.094/拍，攒不起来。
 *
 * 四道闸与降级风险豁免沿用划转前的语义，阈值全部复用既有 CONFIG 键。
 *
 * @param storageEnergy 当前 storage 能量
 * @param upgradeActive 升级车道闩锁（room-state 每拍写）
 * @param downgradeRisk 控制器降级风险 —— 保级优先，豁免闩锁与流失闸
 * @param prevStorageEnergy 上一拍 storage 能量（缺失按当前值，避免假流失）
 * @param carryFree 背包空余（富线以上按背包容量取满）
 * @returns 本次允许取能量；0 表示水位表拒绝，放行后续候选而非空转
 */
export function porterStorageLimit(
  storageEnergy: number,
  upgradeActive: boolean | undefined,
  downgradeRisk: boolean,
  prevStorageEnergy: number | undefined,
  carryFree: number,
): number {
  const cfg = CONFIG.economy;
  if (storageEnergy < cfg.waterlines.upgradeEnergyFloorStorage) return 0;

  // 低储回血期不从 storage 抽能；降级风险时保级优先。
  if (!downgradeRisk && upgradeActive === false) return 0;

  if (!downgradeRisk) {
    const drainRate = (prevStorageEnergy ?? storageEnergy) - storageEnergy; // 正值 = 流失
    // 双门槛：低水位 + 流失。边界严格 —— 等于阈值不触发。
    const lowWater = storageEnergy < cfg.waterlines.sustainedStorage * 2;
    if (lowWater && drainRate > cfg.upgrade.drainRateLimit) return 0;
  }

  if (storageEnergy >= cfg.waterlines.sprintStorage) return carryFree;
  if (storageEnergy >= cfg.waterlines.sustainedStorage) return cfg.upgrade.perTickWithdrawLimit;
  return cfg.upgrade.lowWaterWithdrawLimit;
}

/** 解析供能站：controller container 优先，无则 controller link（range≤2）。 */
function resolveStation(ac: ActionContext): StructureContainer | StructureLink | undefined {
  const cc = ac.snapshot.controllerContainer;
  if (cc) return cc;
  const ctrl = ac.snapshot.controller;
  if (!ctrl) return undefined;
  return ac.snapshot.links.find(l => l.pos.getRangeTo(ctrl.pos) <= 2);
}

/** 取料相：station 缺货（空余 ≥ 阈值）且 storage 水位表放行时从 storage 取能。 */
export function withdrawStorageForStation(): ActionCandidate<{
  station: StructureContainer | StructureLink;
  storage: StructureStorage;
  limit: number;
}> {
  return {
    name: "porter:withdraw-storage",
    resolve: ac => {
      const carryFree = ac.creep.store.getFreeCapacity(RESOURCE_ENERGY);
      if (carryFree <= 0) return undefined;
      const station = resolveStation(ac);
      if (!station || station.store.getFreeCapacity(RESOURCE_ENERGY) < STATION_RESTOCK_THRESHOLD)
        return undefined;
      const st = ac.snapshot.storage;
      if (!st) return undefined;
      const roomMem = Memory.rooms[ac.snapshot.roomName];
      const limit = porterStorageLimit(
        st.store.getUsedCapacity(RESOURCE_ENERGY),
        // 缺 upgradeActive 时回退 storageRichActive —— 沿用划转前 upgrade 车道的口径，
        // 旧 Memory 尚未写入新字段时不至于把「缺键」读成「闸开」。
        roomMem?.upgradeActive ?? roomMem?.storageRichActive,
        resolveControllerDowngradeRisk(roomMem?.controllerDowngradeRisk, ac.snapshot.controller),
        roomMem?.phase?.storageEnergyPrev,
        carryFree,
      );
      if (limit <= 0) return undefined;
      return { station, storage: st, limit };
    },
    execute: (ac, target) => {
      const amount = Math.min(
        target.storage.store.getUsedCapacity(RESOURCE_ENERGY),
        ac.creep.store.getFreeCapacity(RESOURCE_ENERGY),
        target.limit,
      );
      if (amount <= 0) return;
      runAction(ac.creep, target.storage, ACTION_RANGE_NEAR, () =>
        ac.creep.withdraw(target.storage, RESOURCE_ENERGY, amount),
      );
    },
  };
}

/** 投放相：背包有能且 station 有空位即送入（常驻岗位，不设缺口下限 — 站位保满）。 */
export function fillStation(): ActionCandidate<StructureContainer | StructureLink> {
  return {
    name: "porter:fill-station",
    resolve: ac => {
      if (ac.creep.store.getUsedCapacity(RESOURCE_ENERGY) <= 0) return undefined;
      const station = resolveStation(ac);
      if (!station || station.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return undefined;
      return station;
    },
    execute: (ac, station) => {
      runAction(ac.creep, station, ACTION_RANGE_NEAR, () =>
        ac.creep.transfer(station, RESOURCE_ENERGY),
      );
    },
  };
}

const policy: RolePolicy = {
  park: true,
  // storage 存在才有效；无 storage（E0-E1）角色不注册 demand（demand 按 storage 缺席不孵）。
  executionOrder: 4,
  acquire: [withdrawStorageForStation()],
  work: [fillStation()],
};

export const porterRole = defineRole("porter", 1 as Priority, policy);
