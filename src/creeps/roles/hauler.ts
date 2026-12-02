/** Hauler */
import { CONFIG } from "../../config";
import type { Priority } from "../../kernel/contracts";
import { globalCache } from "../../kernel/global-cache";
import type { ActionCandidate, ActionContext, RolePolicy } from "../engine/action-types";
import {
  fillStorage,
  haulFillTarget,
  haulMineralsToStorage,
  haulMineralTopUp,
  lootRemains,
  pickupDroppedEnergy,
  supplyLabs,
  terminalEnergyRescue,
  withdrawCapped,
  withdrawStorageLink,
} from "../engine/actions";
import { countedIntent } from "../engine/actions/helpers";
import { selectHaulSourceContainer, pickHaulFillTargetInRange } from "../support/targeting";
import { defineRole } from "../engine/role-runner";
import { scored } from "../engine/arbiter";
import { getRoomTaskLedger, ledgerValue } from "../support/task-ledger";
import { transferToLowBuilder, dropNearConstruction } from "../engine/actions/feed";
import { haulFillTargetExcludingControllerContainer } from "../engine/actions/fill";
import { moveToTarget, stepToward } from "../movement";
import { getObjectById } from "../support/obj-cache";

/** 从 assignment 指定的 container 限量取能。
 * TD-013 修复：运行时结构类型检查 — assignment service 已不再将 storage 作为 haul source，
 * 但防御性检查仍保留，防止未来回退路径 reintroduction 导致 hauler 隐蔽从 storage 取能。 */
function withdrawAssignmentContainer(): ActionCandidate<StructureContainer> {
  return {
    name: "withdraw:assignment-container",
    resolve: ac => {
      if (!ac.assignment?.sourceId) return undefined;
      const obj = getObjectById(ac.assignment.sourceId as unknown as Id<StructureContainer>);
      if (obj === null) return undefined;
      // 运行时类型守卫：仅允许 StructureContainer，拒绝 storage 等其他结构。
      // hauler 架构约束：永不从 storage 取能（storage → sink 由 distributor 负责）。
      if (obj.structureType !== STRUCTURE_CONTAINER) return undefined;
      const container = obj as StructureContainer;
      if (container.store.getUsedCapacity(RESOURCE_ENERGY) <= 0) return undefined;
      return container;
    },
    execute: (ac, container) => {
      const available = container.store.getUsedCapacity(RESOURCE_ENERGY);
      const carryFree = ac.creep.store.getFreeCapacity(RESOURCE_ENERGY);
      const amount = Math.min(available, carryFree);
      const result = countedIntent("withdraw", () =>
        ac.creep.withdraw(container, RESOURCE_ENERGY, amount),
      );
      if (result === ERR_NOT_IN_RANGE) {
        moveToTarget(ac.creep, container);
      } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
        ac.creep.memory.mode = "idle";
      }
    },
  };
}

/** 从最值得疏解的非 controller container 限量取能（满溢程度 + 距离权衡）。
 * 禁止从 controller container 取能：hauler 的 work 链会向它倒能（haulFillTarget 将低于半满的
 * controller container 列为最高优先级填充目标），acquire 同时取会形成「取→倒→取→倒」振荡。
 * 选择器由 findRichestContainer（纯最满、平局恒选首个）改为 selectHaulSourceContainer
 * （满溢 vs 距离权衡 + 名字哈希散布）：修复两侧 source container 同为满仓时所有 hauler 涌向
 * 同一个、另一侧持续溢出无人疏解的羊群偏置。
 */
function withdrawRichestCapped(): ActionCandidate {
  return withdrawCapped((ac: ActionContext) => {
    // 排除 controller container — 它是 hauler 的填充目标，不是取能来源。
    const candidates = ac.snapshot.controllerContainer
      ? ac.snapshot.containers.filter(c => c.id !== ac.snapshot.controllerContainer!.id)
      : ac.snapshot.containers;
    const best = selectHaulSourceContainer(ac.creep, candidates);
    if (!best || best.store.getUsedCapacity(RESOURCE_ENERGY) <= 0) return undefined;
    return best;
  });
}

// ─── onFlee：防御圈内安全充能（从 lifecycle.ts 迁移）─────────

/**
 * Hauler flee 状态下的"防御圈内安全充能"。触发（全部满足）：已在 spawn 安全区内
 * （距 spawn ≤ safeRefuelRange）；存在需能结构（fillTargets）且也在圈内；目标不在敌人侧
 * （目标距敌人 ≥ hauler 距敌人，避免向敌人移动）。
 * 执行：transfer 范围内直接 transfer，否则移动到目标（仍在圈内）。优先级与 getHaulFillTarget
 * 对齐（threat 时 tower 优先）。返回 true=已充能（flee 跳过原移动）；false=需通用 flee 接管。
 */
function haulerOnFlee(ac: ActionContext): boolean {
  const creep = ac.creep;
  const snapshot = ac.snapshot;

  // 仅携带能量的 hauler 才执行安全充能。
  if (creep.store.getUsedCapacity(RESOURCE_ENERGY) <= 0) return false;
  if (snapshot.spawns.length === 0) return false;
  if (snapshot.fillTargets.length === 0) return false;

  const spawn = snapshot.spawns[0]!;
  const safeRange = CONFIG.defense.safeRefuelRange;

  // hauler 必须已在 spawn 安全区内
  if (creep.pos.getRangeTo(spawn.pos) > safeRange) return false;

  const nearestHostile =
    creep.pos.findClosestByRange(snapshot.threatCreeps as Creep[]) ?? undefined;

  // 复用 getHaulFillTarget 的优先级层级（haulerFillTiers）选择防御圈内最近的需能量结构。
  // 不使用预约系统 — flee 是临时行为，不应消耗正常 hauler 的预约配额。
  const target = pickHaulFillTargetInRange(creep, snapshot, spawn.pos, safeRange);
  if (!target) return false;

  // 安全检查：目标不能在敌人侧（目标距敌人 < hauler 距敌人 = 向敌人移动）
  if (nearestHostile) {
    const hostileToTarget = nearestHostile.pos.getRangeTo(target.pos);
    const creepToHostile = creep.pos.getRangeTo(nearestHostile.pos);
    if (hostileToTarget < creepToHostile) return false;
  }

  const dist = creep.pos.getRangeTo(target.pos);
  if (dist <= 1) {
    countedIntent("transfer", () => creep.transfer(target, RESOURCE_ENERGY));
    return true;
  }

  // 移动到目标（仍在防御圈内，双模出口 — traffic 关闭时即 ignoreCreeps:false 绕行）
  stepToward(creep, target);
  return true;
}

/**
 * 顺路卸能（伴随动作，不占候选链）— acquire 途中携带上一趟残余能量、恰好路过 storage（range<=1）
 * 时顺手存入。transfer 与 move 是独立 intent 可同 tick 并行：零通勤成本把滞留能量变成 storage
 * 可分发库存；位置触发天然「顺路才卸」，绝不产生专程往返（半载专程卸货违背满载搬运原则）。
 * 让位守卫（与 work 链 fillStorage 同口径，防止把本该直送的能量提前锁仓）：威胁在场（应直送 tower）、
 * 泵断供（本房无存活 distributor，锁仓即无人能取）、storage 满（transfer 必失败）。
 * 恒返回 true — 副作用钩子，不拦截正常候选链。
 */
function haulerGate(ac: ActionContext): boolean {
  const creep = ac.creep;
  // F12 修复：被降级的 distributor 在 storage 重建后转回 distributor 角色。
  if (creep.memory.distributorDegraded && ac.snapshot.storage) {
    creep.memory.role = "distributor";
    delete creep.memory.distributorDegraded;
    return false; // 跳过本 tick，下一 tick 以 distributor 角色运行
  }
  if (creep.memory.mode !== "acquire") return true;
  if (creep.store.getUsedCapacity(RESOURCE_ENERGY) <= 0) return true;
  const st = ac.snapshot.storage;
  if (!st || st.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return true;
  if (creep.pos.getRangeTo(st) > 1) return true;
  if (ac.snapshot.threatCreeps.length > 0) return true;
  const pumpRooms = globalCache().distributorRooms;
  if (pumpRooms && !pumpRooms.has(creep.memory.home ?? creep.room.name)) return true;
  countedIntent("transfer", () => creep.transfer(st, RESOURCE_ENERGY));
  return true;
}

/** fill 目标的账本价值：核心 / 塔 / CC 分档（CC 在施工期自动降档，见 task-ledger）。 */
function fillValue(ac: ActionContext, t: AnyOwnedStructure): number {
  const ledger = getRoomTaskLedger(ac.snapshot);
  if (t.structureType === STRUCTURE_SPAWN || t.structureType === STRUCTURE_EXTENSION) {
    return ledgerValue(ledger, "fill-core", 70);
  }
  if (t.structureType === STRUCTURE_TOWER) return ledgerValue(ledger, "fill-tower", 85);
  return ledgerValue(ledger, "fill-cc", 50);
}

const policy: RolePolicy = {
  park: true,
  isHauler: true,
  isLifeLine: true,
  executionOrder: 2,
  // work 模式走房间任务账本 + 效用仲裁。acquire 保持链式（取能安全次序）。
  // 账本给出「核心/storage/CC/施工/lab/矿物」的基础价值；老化由 arbiter 统一叠加，
  // 因此 storage 不再因为「永远有空位」把 lab 供料/矿物补仓永久饿死。
  arbitration: "utility",
  // 物流任务稳定，10 拍决策一次（其余拍只复核当前任务）——把全量评分开销减半。
  decisionInterval: 10,
  gate: haulerGate,
  onFlee: haulerOnFlee,
  acquire: [
    // 0. 排空 storage link — link 物流链的「最后一公里」，永远最先。
    //    storage link 不排空则 source link 背压瘫痪：矿工向 source link 倒能失败转而 drop，
    //    地面衰减堆越积越多 — 排水是溢出的止血源头。
    withdrawStorageLink(),
    // 1. 大额遗留能量 — 衰减资源优先原则的执行点，必须在 assignment 之前：
    //    坟墓/废墟/掉落堆都在衰减或限时灭失，container 能量不衰减；任务池只为 container 生成
    //    haul 任务（任务层看不见地面能量），assignment 在前会把 hauler 钉死在 container 上
    //    （线上实测：矿位 2500+ 的溢出堆每 tick 白丢 3 能量，hauler 站堆旁抽同格 container 零头）。
    //    阈值（lootThreshold）挡住零头，只有值得专程的大额遗留才插队；捡满卸货后下一趟回任务 container。
    lootRemains(CONFIG.economy.lootThreshold),
    pickupDroppedEnergy(CONFIG.economy.lootThreshold),
    // terminal 高储 + storage 低储：锁定补水，优先于普通任务与 container 取能。
    terminalEnergyRescue(),
    // 2. assignment 指定的 container（任务驱动，定向搬运）。
    withdrawAssignmentContainer(),
    // 3. 回退到最满 container —— 主取能源。必须排在零头拾取之前：container 满溢时 harvester
    //    drop 溢出能量，先捡零头会让 hauler 半满离开、回来再捡，来回空转而满 container 始终
    //    没被抽干（溢出根源未除）。先抽最满：一口装满背包且抽干即消除溢出根源。
    withdrawRichestCapped(),
    // （3.6 cc storage 补货腿已摘除 — 单向律：hauler 对 storage 只写不读。
    //    cc 供能由 porter 粮道员专岗承担，2026-11-29 职责划转。）
    // 3.5 矿物补仓（能量装完后有余量才取矿）— 接力 mineral-miner 倒在 extractor 旁 container
    //    的矿物去 storage/terminal。刻意排在能量源之后：能量是生命线，先装满能量再顺路取矿，
    //    且本动作在 work 链的 fillStorage 之后也有一份（能量入库后有余量才补矿），双位保证
    //    矿物搬运不脱节（旧实现把取矿相位塞在 haulMineralsToStorage 的 work 链首位，既抢占
    //    fillStorage 致能量滞留 + storage-link 满，又因「work 态必满」门槛几乎触发不了 → 矿物
    //    名义有、实际不跑）。
    haulMineralTopUp(),
    // 4. 零头兜底 — 残余清理（死亡掉落零头 / container 被毁残留 / 溢出小堆）。
    //    降至最后：仅当无 link / 大额遗留 / assignment / container 可取时才触发。
    lootRemains(1),
    pickupDroppedEnergy(),
    // 注意：hauler 永不从 storage 取能 — storage → sink 分发由 distributor 负责（消除 storage→storage 循环）。
  ],

  work: [
    // 救援锁定的能量直存 storage，绕过普通 fillStorage 的让位与评分。
    scored(terminalEnergyRescue(), () => 210),
    // 倒已携带矿物（高价值资源不滞留）；仅 deposit 相——取矿补仓见下方 haulMineralTopUp。
    scored(haulMineralsToStorage(), () => 140),
    // （cc 承诺投放腿已摘除随 storage 读腿一并 — 单向律见上；cc 供能由 porter 承担，
    //    hauler 携新鲜产能路过时仍可经 haulFillTarget 兜底顺路补 cc。）
    // RCL4+: 优先填充 storage（distributor 从 storage 分发）；RCL1-3 无 storage → fallthrough。
    // 值来自任务账本（95，低水位 100）——它不再因为「永远有空位」压死 lab/矿物。
    scored(fillStorage(), ac => ledgerValue(getRoomTaskLedger(ac.snapshot), "store-energy", 95)),
    // 核心接近满时先供建造；由账本给出 feed 价值，老化保证 CC/矿物轮转。
    scored(transferToLowBuilder(), ac =>
      ledgerValue(getRoomTaskLedger(ac.snapshot), "feed-construction", 75),
    ),
    scored(dropNearConstruction(), ac =>
      Math.max(0, ledgerValue(getRoomTaskLedger(ac.snapshot), "feed-construction", 75) - 10),
    ),
    // 填 spawn/extension/tower（施工期排除 CC 优先档）；CC 仍由普通 haulFillTarget 兜底。
    scored(haulFillTargetExcludingControllerContainer(), fillValue),
    // spawn/extension 回退 + controller container 兜底（升级不断粮）。
    scored(haulFillTarget(), fillValue),
    // 矿物补仓（能量已入库后）：账本按 backlog 给值，老化防止永久饿死。
    scored(haulMineralTopUp(), ac =>
      ledgerValue(getRoomTaskLedger(ac.snapshot), "haul-minerals", 65),
    ),
    // 化合物/能量供料到 lab。账本按 lab 搬运条目数提权，lab 供料不再被
    // fillStorage 永久遮蔽；同时修了 lab 需求表只在发布拍可读的 1/10 断供。
    scored(supplyLabs(), ac => ledgerValue(getRoomTaskLedger(ac.snapshot), "supply-labs", 90)),
    // 所有 sink 均满 — 原地待命。hauler 无 WORK 部件不能升级（upgradeController 会
    // ERR_NO_BODYPART）；空闲是正确信号：供给 > 需求，demand 系统据此减少 hauler 孵化。
  ],
};

export const haulerRole = defineRole("hauler", 1 as Priority, policy);
