/** Industry actions — 矿物/化合物搬运（lab 供料、矿物回收）。 */
import type { ActionCandidate, ActionContext } from "../action-types";
import { ACTION_RANGE_NEAR, countedIntent, runAction, sampleSpan } from "./helpers";
import { CONFIG } from "../../../config";
import { globalCache } from "../../../kernel/global-cache";
import { getObjectById } from "../../support/obj-cache";
import { claimTaskTarget, taskTargetClaimedByOther } from "../../support/task-claims";
import { moveToTarget } from "../../movement";
import { NUKE_ENERGY_COST, NUKE_GHODIUM_COST } from "../../../domain/war/planning";
import { collectBuyOrderResources } from "../../../domain/industry/market-outlet";
import { firstTicketOf, planTerminalLane } from "../../../domain/economy/terminal-lane";
import { getEnergyPolicyForStorage } from "../../../domain/economy/energy-policy";

/** haulMineralsToStorage 的 resolve 返回类型（仅 deposit 相：倒已携带的矿物）。 */
type MineralHaulTarget = {
  dest: StructureStorage | StructureTerminal;
  mineral: ResourceConstant;
  phase: "deposit";
};

/**
 * 把携带的矿物倒进 storage/terminal（work 链首位，高价值资源不滞留）。
 * 本动作只负责「倒已携带的矿物」，绝不在 work 链里取矿——取矿补仓由 haulMineralTopUp
 * （排在 fillStorage 之后）负责。旧实现把取矿相位塞进同动作且位于 work 链首位，导致背着
 * 能量要去存 storage 的 hauler 当 tick 被派去取矿、fillStorage 永远轮不到：能量滞留背包 +
 * hauler 卡取矿循环不回 acquire 排空 storage link（线上实证：storage-link 满、能量不入库）。
 * 分离后顺序变为：倒矿 → 倒能 → 有余量才补矿（能量生命线优先）。
 * 触发条件：creep 携非 energy 资源。
 */
export function haulMineralsToStorage(): ActionCandidate<MineralHaulTarget> {
  return {
    name: "haul:minerals-to-storage",
    resolve: ac => {
      if (!ac.snapshot.storage && !ac.snapshot.terminal) return undefined;

      // 如果 creep 正在 carrying 非 energy 资源，送到 storage/terminal
      const carriedMineral = (Object.keys(ac.creep.store) as ResourceConstant[]).find(
        r => r !== RESOURCE_ENERGY && ac.creep.store[r]! > 0,
      );
      if (!carriedMineral) return undefined; // 不携矿物 → 放行后续候选（fillStorage 先倒能）

      // W7 定位（2026-08-01 部署验证）：terminal 总容量 300,000，矿物堆满时 transfer 必返
      // ERR_FULL 且被 runAction 静默忽略 → hauler 永久背矿物锁死（W7N3 实测 terminal 恰满）。
      // 修正：deposit 目标按剩余容量选择——terminal 有空位优先（贸易/工业链），满则落 storage 兜底。
      const terminalFree = ac.snapshot.terminal ? ac.snapshot.terminal.store.getFreeCapacity() : 0;
      const dest = terminalFree > 0 ? ac.snapshot.terminal : ac.snapshot.storage;
      if (dest) return { dest, mineral: carriedMineral, phase: "deposit" as const };
      return undefined;
    },
    execute: (ac, t) => {
      runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.mineral));
    },
  };
}

/**
 * 矿物补仓（work 链尾部动作）— 能量已入库后，若仍有空闲容量且存在含矿物的
 * container，取矿回 storage/terminal。刻意排在 fillStorage/haulFillTarget 之后：
 * 能量是生命线必须优先入库；旧实现把取矿相位挂在 haulMineralsToStorage（work 链首位），
 * 背着能量要去存 storage 的 hauler 当 tick 被派去取矿 → fillStorage 轮不到 → 能量滞留 +
 * hauler 卡取矿循环不回 acquire 排空 storage link（线上实证：storage-link 满、能量不入库）。
 * 分离后：先倒矿、再倒能、有余量才补矿。
 */
export function haulMineralTopUp(): ActionCandidate<StructureContainer> {
  return {
    name: "haul:mineral-topup",
    resolve: ac => {
      if (ac.creep.store.getFreeCapacity() === 0) return undefined;
      if (!ac.snapshot.storage && !ac.snapshot.terminal) return undefined;
      // 矿物量阈值：mineral container 中矿物量低于 container 总容量的 70% 时不触发 —
      // 矿物产能极低（~10/tick），container 积累很慢；hauler 为少量矿物专程跑一趟
      // 往返几十 tick 纯浪费（线上实证：hauler 每次只拉 30-110 矿物）。
      // 阈值 = container 总容量 × 70% = 1400（container 总容量恒为 2000），
      // 确保每次取矿量值得往返成本，且 container 不会因矿物积压而挡住能量位。
      const containerCapacity = 2000; // StructureContainer 总容量恒为 2000
      const mineralThreshold = Math.floor(containerCapacity * 0.7);
      const source = ac.snapshot.containers.find(c => {
        if (taskTargetClaimedByOther("mineral", c.id, ac.creep.name)) return false;
        let mineralTotal = 0;
        for (const res of Object.keys(c.store) as ResourceConstant[]) {
          if (res === RESOURCE_ENERGY) continue;
          const qty = c.store[res];
          if (typeof qty === "number") mineralTotal += qty;
        }
        return mineralTotal >= mineralThreshold;
      });
      if (!source) return undefined;
      return source;
    },
    execute: (ac, source) => {
      claimTaskTarget("mineral", source.id, ac.creep.name);
      const mineral = (Object.keys(source.store) as ResourceConstant[]).find(
        r => r !== RESOURCE_ENERGY && source.store[r]! > 0,
      );
      if (!mineral) return;
      runAction(ac.creep, source, ACTION_RANGE_NEAR, () => ac.creep.withdraw(source, mineral));
    },
  };
}

/** supplyLabs 的 resolve 返回类型。 */
type LabSupplyTarget =
  | { dest: StructureLab; resource: ResourceConstant; phase: "deposit" }
  | { dest: StructureStorage | StructureTerminal; resource: ResourceConstant; phase: "dump" }
  | {
      source: StructureStorage | StructureTerminal;
      resource: ResourceConstant;
      amount: number;
      labId: string;
      phase: "withdraw";
    }
  | { source: StructureLab; resource: ResourceConstant; phase: "unload" };

/** storage 能量地板：低于此值不为 lab 抽能 — boost 能量不与 spawn/tower 补给抢血。
 * D-2 修复：地板对齐水位权限表刻度（distributorTiers.low = 2000）— 原私有常量 1000 低于
 * distributor 的最低档位线，lab 供料会在 distributor 已进入 tier 3 极限节流时仍照常抽血，口径脱节。 */
const labEnergyStorageFloor = (): number => CONFIG.economy.distributorTiers.low;

/**
 * 按 lab-system 发布的需求表搬运（storage/terminal ↔ lab）。
 * 需求表（globalCache.labDemands）是化合物-lab 绑定的唯一真相源：lab 角色分配
 * （input1/input2/output/boost）只有 lab-system 知道，搬运端绝不自行猜测——盲搬会让错矿占位、反应死锁。
 * 四相：deposit（携资源正是某 lab 装料需求 → 送入）/ dump（携化合物无 lab 需要 → 倒回 storage 解堵）/
 * unload（空载且需清位/产物回收 → 从 lab 取出）/ withdraw（空载且有装料需求 → storage 优先取料）。
 * 注意：容量判断必须带资源参数 — lab 是受限 store，无参 getFreeCapacity() 返回 null（旧实现全链断路的根因）。
 */
export function supplyLabs(): ActionCandidate<LabSupplyTarget> {
  return {
    name: "haul:supply-labs",
    resolve: ac => {
      if (ac.snapshot.labs.length === 0) return undefined;
      const storage = ac.snapshot.storage;
      if (!storage) return undefined;

      const demands = globalCache().labDemands;
      // lab-manager 每 10 拍发布一次，原先要求同拍 ⇒ 供料 9/10 拍不可达。
      // 允许 TTL 内的旧表；执行侧按 lab 当前容量 clamp。
      const table =
        demands && Game.time - demands.tick <= CONFIG.economy.labDemandTtl
          ? demands.byRoom[ac.snapshot.roomName]
          : undefined;
      if (!table) return undefined;
      // 同一 lab+资源 每 tick 只派一人（execute 占用，其他 creep 在这里跳过）。
      const labClaimed = (labId: string, resource: ResourceConstant): boolean =>
        taskTargetClaimedByOther("lab", `${labId}:${resource}`, ac.creep.name);

      const store = ac.creep.store;
      const carriedCompound = (Object.keys(store) as ResourceConstant[]).find(
        r => r !== RESOURCE_ENERGY && store[r]! > 0,
      );

      // 1. 携带化合物：送到需要它的 lab；无需求方则倒回 storage 解堵。
      if (carriedCompound) {
        for (const load of table.loads) {
          if (load.resource !== carriedCompound) continue;
          const lab = getObjectById(load.labId as Id<StructureLab>);
          if (
            lab &&
            !labClaimed(load.labId, carriedCompound) &&
            (lab.store.getFreeCapacity(carriedCompound) ?? 0) > 0
          ) {
            return { dest: lab, resource: carriedCompound, phase: "deposit" as const };
          }
        }
        return { dest: storage, resource: carriedCompound, phase: "dump" as const };
      }

      // 2. 携带能量且 lab 有能量缺口：直接投喂（boostCreep 每部件消耗 20 能量）。
      //    **没有能量缺口时不能就此结束本动作** —— 旧写法在这里 `return undefined`，等于把
      //    "随身带着能量"当成化合物取料相的硬否决；而 distributor 的职责就是随身带能量去填
      //    spawn/extension，于是它永远不会空载。线上实证：需求表每拍都是新鲜的、挂着 4 条
      //    loads（terminal 里 X=600 / GH2O=300 就取不到），10 座 lab 连续数小时 mineralType 全空、
      //    产物 0 —— 反应链卡在这一个 return 上，不是卡在买料或布局。
      //    背包余量由 execute 侧 `min(amount, available, freeCapacity)` 兜住；混装无害
      //    （相 1 的 carriedCompound 先于本相命中，携着化合物就会去投喂或倒回 storage 解堵）。
      if (store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
        for (const load of table.loads) {
          if (load.resource !== RESOURCE_ENERGY) continue;
          const lab = getObjectById(load.labId as Id<StructureLab>);
          if (
            lab &&
            !labClaimed(load.labId, RESOURCE_ENERGY) &&
            (lab.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0) > 0
          ) {
            return { dest: lab, resource: RESOURCE_ENERGY, phase: "deposit" as const };
          }
        }
        // 满背包（无余量）时仍要退出：否则后面每一相都会返回一个 execute 里被 clamp 成 0
        // 的取料目标，本动作"占着"却不产出意图，反而挡住链上更靠后的活。
        if ((store.getFreeCapacity() ?? 0) <= 0) return undefined;
      }

      // 3. 空载：先清（错矿/产物回收）再装 — 清位不完成，装料就会 ERR_FULL 空转。
      for (const unload of table.unloads) {
        const lab = getObjectById(unload.labId as Id<StructureLab>);
        const resource = unload.resource as ResourceConstant;
        if (lab && !labClaimed(unload.labId, resource) && (lab.store[resource] ?? 0) > 0) {
          return { source: lab, resource, phase: "unload" as const };
        }
      }

      const terminal = ac.snapshot.terminal;
      for (const load of table.loads) {
        const resource = load.resource as ResourceConstant;
        if (labClaimed(load.labId, resource)) continue;
        if (resource === RESOURCE_ENERGY) {
          if (storage.store.getUsedCapacity(RESOURCE_ENERGY) > labEnergyStorageFloor()) {
            return {
              source: storage,
              resource,
              amount: load.amount,
              labId: load.labId,
              phase: "withdraw" as const,
            };
          }
          continue;
        }
        // 化合物：storage 优先，terminal 回退 — 市场买入的矿物落在 terminal，
        // 没有回退则贸易补给的原料永远进不了反应链。
        if ((storage.store[resource] ?? 0) > 0) {
          return {
            source: storage,
            resource,
            amount: load.amount,
            labId: load.labId,
            phase: "withdraw" as const,
          };
        }
        if (terminal && (terminal.store[resource] ?? 0) > 0) {
          return {
            source: terminal,
            resource,
            amount: load.amount,
            labId: load.labId,
            phase: "withdraw" as const,
          };
        }
      }
      return undefined;
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        claimTaskTarget("lab", `${t.dest.id}:${t.resource}`, ac.creep.name);
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
      } else if (t.phase === "dump") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
      } else if (t.phase === "unload") {
        claimTaskTarget("lab", `${t.source.id}:${t.resource}`, ac.creep.name);
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource),
        );
      } else {
        claimTaskTarget("lab", `${t.labId}:${t.resource}`, ac.creep.name);
        const available = t.source.store[t.resource] ?? 0;
        const amount = Math.min(t.amount, available, ac.creep.store.getFreeCapacity() ?? 0);
        if (amount <= 0) return;
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource, amount),
        );
      }
    },
  };
}

/** stockTerminalEnergy 的 resolve 返回类型。 */
type TerminalStockTarget =
  { dest: StructureTerminal; phase: "deposit" } | { source: StructureStorage; phase: "withdraw" };

/**
 * 维持 terminal 能量储备（storage → terminal）。市场 deal 无论买卖都从本方 terminal 扣能量运费 —
 * terminal 没能量，贸易系统就是摆设。仅在 storage 能量高于地板值时搬运（经济优先于贸易）。
 * 双相候选：空载取 storage、满载送 terminal，可同时放入 acquire/work 链。
 */
export function stockTerminalEnergy(): ActionCandidate<TerminalStockTarget> {
  return {
    name: "haul:stock-terminal-energy",
    resolve: ac => {
      // 无市场（真无 market API 的服务器）时禁止向 terminal 灌能量——能量无消费方会永久锁死；
      // 有市场时靠下方 D-1 水位门禁（storage ≥ 25% 容量才备货）。与 terminal-manager 的 no-market 守卫同款。
      if (typeof Game.market?.getAllOrders !== "function") return undefined;
      const terminal = ac.snapshot.terminal;
      const storage = ac.snapshot.storage;
      if (!terminal || !storage) return undefined;
      const policy = getEnergyPolicyForStorage(storage.store);
      const need = policy.terminalEnergyTarget - terminal.store.getUsedCapacity(RESOURCE_ENERGY);
      if (need <= 0) return undefined;

      const carrying = ac.creep.store.getUsedCapacity(RESOURCE_ENERGY);
      // D-1 修复：deposit 相同样受水位门禁 — 原先只有 withdraw 相检查 floor，携能 creep 在 storage
      // 跌破地板后仍会把背包能量喂给 terminal（贸易储备侵占经济能量）。低水位返回 undefined，
      // 放行后续候选把能量送回经济 sink（distributorFillTarget 等）。
      if (storage.store.getUsedCapacity(RESOURCE_ENERGY) < policy.terminalStorageFloor) {
        return undefined;
      }
      if (carrying > 0) return { dest: terminal, phase: "deposit" as const };

      return { source: storage, phase: "withdraw" as const };
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () =>
          ac.creep.transfer(t.dest, RESOURCE_ENERGY),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, RESOURCE_ENERGY),
        );
      }
    },
  };
}

/**
 * commodity 生产补料（审计缺口 6 的 distributor 侧）：按 factory-manager
 * 缓存在 globalCache.factoryTargets 的当前生产目标，把 factory 内缺的
 * 配方组件从 storage 搬进 factory（produce 从 factory.store 扣料 — 原料
 * 不进 factory 就永远不产）。双相候选：空载取 storage 缺料、满载送 factory。
 * 无目标/无缺口/无货 → 放行后续候选（零干扰）。
 */
type FactoryComponentTarget =
  | { dest: StructureFactory; resourceType: ResourceConstant; phase: "deposit" }
  | {
      source: StructureStorage | StructureTerminal;
      resourceType: ResourceConstant;
      phase: "withdraw";
    };

export function stockFactoryComponents(): ActionCandidate<FactoryComponentTarget> {
  return {
    name: "haul:stock-factory-components",
    resolve: ac => {
      const factory = ac.snapshot.factory;
      const storage = ac.snapshot.storage;
      if (!factory || !storage) return undefined;
      // 目标锚：factory-manager 每 interval 写（无 COMMODITIES/无目标时无键）。
      const g = globalCache() as { factoryTargets?: Record<string, string> };
      const target = g.factoryTargets?.[ac.snapshot.roomName];
      if (!target) return undefined;
      const table = (
        globalThis as { COMMODITIES?: Record<string, { components?: Record<string, number> }> }
      ).COMMODITIES;
      const components = table?.[target]?.components;
      if (!components) return undefined;

      // deposit 相：背包携任意组件资源即送 factory。
      const carried = Object.entries(ac.creep.store as unknown as Record<string, number>).find(
        ([res, amount]) => amount > 0 && (components[res] ?? 0) > 0,
      );
      if (carried) {
        return {
          dest: factory,
          resourceType: carried[0] as ResourceConstant,
          phase: "deposit" as const,
        };
      }
      // withdraw 相：挑缺口最大且有货的组件 —— storage 优先、terminal 回退。
      // terminal 回退不是可选项而是必需项：市场买入的货一律落在 terminal（executeDeal
      // 的落地处），没有回退则"花钱买来的料永远进不了 factory"。本动作曾是四条工业
      // 补给腿里唯一漏掉回退的一条（supplyLabs / stockNuker / stockPowerSpawn 都有）。
      // 官服现场的后果：reductant 要 H、purifier 要 X，而 H 1,693／X 845 **只在**
      // terminal ⇒ 目标一切到这两条配方就硬死；oxidant 只要 O 且 storage 有 18,676，
      // 才把这条洞盖住（tick 83,725,642 实测 factory 只有 energy 50,000、组件全 0）。
      const terminal = ac.snapshot.terminal;
      let pick:
        { res: string; gap: number; source: StructureStorage | StructureTerminal } | undefined;
      for (const [res, amount] of Object.entries(components)) {
        const gap = amount - (factory.store[res as ResourceConstant] ?? 0);
        if (gap <= 0) continue;
        const from =
          (storage.store[res as ResourceConstant] ?? 0) > 0
            ? storage
            : terminal && (terminal.store[res as ResourceConstant] ?? 0) > 0
              ? terminal
              : undefined;
        if (!from) continue;
        if (!pick || gap > pick.gap) pick = { res, gap, source: from };
      }
      if (!pick) return undefined;
      return {
        source: pick.source,
        resourceType: pick.res as ResourceConstant,
        phase: "withdraw" as const,
      };
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () =>
          ac.creep.transfer(t.dest, t.resourceType),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resourceType),
        );
      }
    },
  };
}

/**
 * nuke 资产抢救搬运链（审计缺口 3 的 distributor 侧）：本房 nuke 落点预警时把
 * storage 库存搬向 terminal，支撑 terminal-manager 的逐轮 send（terminal 容量
 * 300k，storage 典型百万级 — 不搬运则只抢救 terminal 现货，storage 全损）。
 * 抢救语义压倒一切经济门禁：无水位地板（storage 就要没了）、无市场可用性检查
 * （send 不依赖市场）。单资源/tick 搬运 — 50000 tick 窗口 × ~200/tick 搬运速率
 * 足够清空典型库存；非能量资源（价值密度高）优先于能量。
 * 双相候选：空载从 storage 取「存量最大的非能量资源」（无则能量），满载送 terminal。
 */
type SalvageTransferTarget =
  | { dest: StructureTerminal; resourceType: ResourceConstant; phase: "deposit" }
  | { source: StructureStorage; resourceType: ResourceConstant; phase: "withdraw" };

export function salvageStorageToTerminal(): ActionCandidate<SalvageTransferTarget> {
  return {
    name: "salvage:storage-to-terminal",
    resolve: ac => {
      // 仅 nuke 警报房激活（常态零开销 — 一个字段判空）。
      if ((ac.snapshot.incomingNukes?.length ?? 0) === 0) return undefined;
      const terminal = ac.snapshot.terminal;
      const storage = ac.snapshot.storage;
      if (!terminal || !storage) return undefined;
      if (terminal.store.getFreeCapacity() <= 0) return undefined;

      // deposit 相：背包有任意资源即送 terminal。
      const carried = Object.entries(ac.creep.store as unknown as Record<string, number>).find(
        ([, amount]) => amount > 0,
      );
      if (carried) {
        return {
          dest: terminal,
          resourceType: carried[0] as ResourceConstant,
          phase: "deposit" as const,
        };
      }
      // withdraw 相：挑 storage 中存量最大的非能量资源（价值密度优先），无则能量。
      const entries = Object.entries(storage.store as unknown as Record<string, number>).filter(
        ([resourceType, amount]) => amount > 0 && resourceType !== RESOURCE_ENERGY,
      );
      const pick =
        entries.length > 0
          ? entries.reduce((a, b) => (b[1] > a[1] ? b : a))
          : (["energy", storage.store[RESOURCE_ENERGY] ?? 0] as [string, number]);
      if (pick[1] <= 0) return undefined;
      return {
        source: storage,
        resourceType: pick[0] as ResourceConstant,
        phase: "withdraw" as const,
      };
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () =>
          ac.creep.transfer(t.dest, t.resourceType),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resourceType),
        );
      }
    },
  };
}

type TerminalRescueTarget =
  | { phase: "withdraw"; source: StructureTerminal; amount: number }
  | { phase: "deposit"; dest: StructureStorage };

/** terminalEnergyRescue 的档位：storage 回灌到哪条水位为止。 */
export interface TerminalRescueOptions {
  /**
   * storage 回灌目标。缺省 = 运营危机地板（只救急）。
   * 传更高的水位（如升级冲刺线）即「增长回灌」：把滞留在 terminal 的能量放进
   * 可被消费阶梯读到的 storage。
   */
  storageFloor?: number;
  /**
   * 让位核心填充：spawn/extension 缺能量时不抢运力（已取到手的负载照常送完）。
   * 增长回灌是常态任务而非急救，不能长期霸占分发泵、把孵化现金抽干。
   */
  yieldToCoreFill?: boolean;
}

/** 回灌目标参数的默认值（缺省即改造前的危机地板语义）。 */
const RESCUE_DEFAULTS: Required<TerminalRescueOptions> = {
  storageFloor: CONFIG.market.storageEnergyFloor,
  yieldToCoreFill: false,
};

/** spawn/extension 是否有缺口（核心填充需求）。 */
function coreFillNeeded(ac: ActionContext): boolean {
  for (const t of ac.snapshot.fillTargets) {
    if (t.structureType === STRUCTURE_SPAWN || t.structureType === STRUCTURE_EXTENSION) return true;
  }
  return false;
}

/**
 * terminal 高储 + storage 低储时的优先补水。
 *
 * 只搬 terminal 超过运营目标的部分，并锁定到存入 storage 为止，避免半载后
 * 被普通任务改道、或反向被 nuke 抢救搬回 terminal。storage 达到回灌目标即退出。
 *
 * 为什么要有「增长回灌」档：危机地板只有 2.5 万，而升级编制的解锁线是升级冲刺
 * 水位 5 万（到线才从 1 只小编制升到 3 只大编制）。线上两个 RCL7 幸房于是被钉在
 * 均衡上——回灌把 storage 补到 2.5 万就停，terminal 里各躺着约 19 万能量，
 * 而所有消费阶梯只读 storage：能量在房里，升级却按「穷房」编制爬行。
 */
export function terminalEnergyRescue(
  options: TerminalRescueOptions = {},
): ActionCandidate<TerminalRescueTarget> {
  const { storageFloor, yieldToCoreFill } = { ...RESCUE_DEFAULTS, ...options };
  return {
    name: "haul:terminal-energy-rescue",
    resolve: ac => {
      const terminal = ac.snapshot.terminal;
      const storage = ac.snapshot.storage;
      if (!terminal || !storage) return undefined;

      const storageEnergy = storage.store.getUsedCapacity(RESOURCE_ENERGY);
      if (storageEnergy >= storageFloor) {
        delete ac.creep.memory.terminalRescue;
        return undefined;
      }
      if ((ac.snapshot.incomingNukes?.length ?? 0) > 0) return undefined;

      const carried = ac.creep.store.getUsedCapacity();
      if (ac.creep.memory.terminalRescue) {
        if (carried <= 0) {
          delete ac.creep.memory.terminalRescue;
          return undefined;
        }
        if (storage.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return undefined;
        return { phase: "deposit", dest: storage };
      }
      if (carried > 0) return undefined;
      if (yieldToCoreFill && coreFillNeeded(ac)) return undefined;

      const policy = getEnergyPolicyForStorage(storage.store);
      const terminalEnergy = terminal.store.getUsedCapacity(RESOURCE_ENERGY);
      if (terminalEnergy <= policy.terminalEnergyTarget) return undefined;
      const amount = Math.min(
        ac.creep.store.getFreeCapacity(RESOURCE_ENERGY),
        terminalEnergy - policy.terminalEnergyTarget,
        storageFloor - storageEnergy,
      );
      if (amount <= 0) return undefined;
      return { phase: "withdraw", source: terminal, amount };
    },
    execute: (ac, target) => {
      if (target.phase === "deposit") {
        const result = countedIntent("transfer", () =>
          ac.creep.transfer(target.dest, RESOURCE_ENERGY),
        );
        if (result === ERR_NOT_IN_RANGE) {
          moveToTarget(ac.creep, target.dest);
        } else if (
          result === OK ||
          result === ERR_FULL ||
          target.dest.store.getUsedCapacity(RESOURCE_ENERGY) >= storageFloor
        ) {
          delete ac.creep.memory.terminalRescue;
        }
        return;
      }

      const result = countedIntent("withdraw", () =>
        ac.creep.withdraw(target.source, RESOURCE_ENERGY, target.amount),
      );
      if (result === OK) {
        ac.creep.memory.terminalRescue = true;
      } else if (result === ERR_NOT_IN_RANGE) {
        moveToTarget(ac.creep, target.source);
      }
    },
  };
}

/** stockFactoryEnergy 的 resolve 返回类型。 */
type FactoryStockTarget =
  { dest: StructureFactory; phase: "deposit" } | { source: StructureStorage; phase: "withdraw" };

/**
 * 为 factory 补给压缩原料能量（storage → factory）。仅在 storage 满仓信号下触发 —
 * factory 压缩是对「必然浪费」的能量回收，正常水位下能量应流向 upgrade/build。
 * 双相候选：空载取 storage、满载送 factory。
 */
export function stockFactoryEnergy(): ActionCandidate<FactoryStockTarget> {
  return {
    name: "haul:stock-factory-energy",
    resolve: ac => {
      const factory = ac.snapshot.factory;
      const storage = ac.snapshot.storage;
      if (!factory || !storage) return undefined;
      if (Memory.rooms[ac.snapshot.roomName]?.storageNearFull !== true) return undefined;
      const need = CONFIG.factory.stockTarget - factory.store.getUsedCapacity(RESOURCE_ENERGY);
      if (need <= 0) return undefined;

      const carrying = ac.creep.store.getUsedCapacity(RESOURCE_ENERGY);
      if (carrying > 0) return { dest: factory, phase: "deposit" as const };
      return { source: storage, phase: "withdraw" as const };
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () =>
          ac.creep.transfer(t.dest, RESOURCE_ENERGY),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, RESOURCE_ENERGY),
        );
      }
    },
  };
}

/** stockFactoryBattery 的 resolve 返回类型。 */
type FactoryBatteryTarget =
  | { dest: StructureFactory; phase: "deposit" }
  | { source: StructureStorage | StructureTerminal; phase: "withdraw" };

/** factory 内 battery 解压原料的目标量（2 批 = 100，减少搬运往返）。 */
const FACTORY_DECOMPRESS_BATTERY_TARGET = 100;

/**
 * 为 factory 补给 battery 解压原料（storage/terminal → factory）。
 * 触发条件与 `tryDecompressBattery` 同口径：storage 低于 `decompressStorageTarget`（300K）。
 *
 * 为什么不再是「仅危机」：battery 不是常规能源储备，而是 storage 满仓时的溢出容器
 * （压缩 600→50、解压 50→500，往返损耗 16.7%）。storage 只要不满仓，它就该还原成
 * 能量参与经济 —— W8N3 实测 210,850 battery 在 55K storage 里躺着，而旧门禁是 20K，
 * 中间的 20K–900K 全是死区。
 * 双相候选：空载取 storage/terminal、满载送 factory。优先 storage（terminal 的 battery 可能挂单中）。
 */
export function stockFactoryBattery(): ActionCandidate<FactoryBatteryTarget> {
  return {
    name: "haul:stock-factory-battery",
    resolve: ac => {
      const factory = ac.snapshot.factory;
      const storage = ac.snapshot.storage;
      if (!factory || !storage) return undefined;
      // 触发条件与 tryDecompressBattery 同口径（storage < 解压目标水位）。
      const storageEnergy = storage.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      if (storageEnergy >= CONFIG.factory.decompressStorageTarget) return undefined;

      const batteryInFactory = factory.store.getUsedCapacity(RESOURCE_BATTERY) ?? 0;
      if (batteryInFactory >= FACTORY_DECOMPRESS_BATTERY_TARGET) return undefined;

      // deposit 相：creep 携带 battery → 送 factory。
      const carrying = ac.creep.store.getUsedCapacity(RESOURCE_BATTERY) ?? 0;
      if (carrying > 0) return { dest: factory, phase: "deposit" as const };

      // withdraw 相：从 storage 或 terminal 取 battery。
      const storageBattery = storage.store.getUsedCapacity(RESOURCE_BATTERY) ?? 0;
      if (storageBattery > 0) return { source: storage, phase: "withdraw" as const };
      const terminalBattery = ac.snapshot.terminal?.store.getUsedCapacity(RESOURCE_BATTERY) ?? 0;
      if (terminalBattery > 0 && ac.snapshot.terminal) {
        return { source: ac.snapshot.terminal, phase: "withdraw" as const };
      }
      return undefined;
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () =>
          ac.creep.transfer(t.dest, RESOURCE_BATTERY),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, RESOURCE_BATTERY),
        );
      }
    },
  };
}

/** reclaimFactoryOutput 的 resolve 返回类型。 */
type FactoryReclaimTarget =
  | { dest: StructureStorage | StructureTerminal; resource: ResourceConstant; phase: "deposit" }
  | {
      source: StructureFactory;
      resource: ResourceConstant;
      phase: "withdraw";
      /** 仅取指定数量（运营上限回收时保留 stockTarget）；undefined = 取满。 */
      amount?: number;
    };

/** commodity 回收阈值 — 与 battery 共用，factory 总容量 50k 产出无出路必堵死。 */
const FACTORY_RECLAIM_THRESHOLD = 100;

/**
 * 回收 factory 的产出（factory → terminal/storage）。
 * 覆盖三类产出：① battery（满仓压缩产物）；② commodity（升级链产物如 circuit/wire/alloy）；
 * ③ 解压能量（battery 解压回能链的产出 — storage 危机时 factory.produce(RESOURCE_ENERGY)
 * 产出的能量需搬到 storage 供 spawn 使用）。
 * 背景：factory 总容量 50k，产出若无搬运出路，积满后投料 transfer 必返 ERR_FULL
 * 被静默忽略 → 生产链死锁。原实现只回收 battery — commodity 产出积压后 commodity 链
 * 死锁（factory-manager produce 永远 ERR_FULL）。
 * 攒批阈值触发减少往返；投放目标遵循 W7 教训：有市场时 terminal 优先（交易变现入口），
 * 无市场/满则落 storage。能量仅在 crisis 时回收（能量是 factory 运营原料，
 * 非危机时回收会抽干 factory 的 commodity/battery 生产原料）。
 */
export function reclaimFactoryOutput(): ActionCandidate<FactoryReclaimTarget> {
  return {
    name: "haul:reclaim-factory-output",
    resolve: ac => {
      const factory = ac.snapshot.factory;
      if (!factory) return undefined;

      // ── 能量回收：两种触发 ──
      // ① crisis（storage < 20K）：解压能量必须立刻搬出供 spawn，否则 factory 积满
      //    后 produce(RESOURCE_ENERGY) 返 ERR_FULL，解压链死锁；
      // ② 运营上限（factory energy 超水位且 storage 未达目标）：
      //    只回收「超出运营水位」的部分，保留 stockTarget 作为生产原料。
      //    旧实现只有 crisis 分支 ⇒ W8N3 实测 49,865 能量长期躺在 factory 里，
      //    既不在 storage 也不参与 spawn，是标准的死库存。
      //
      // Phase D：解压期（storage < decompressStorageTarget=300K）把回收水位从
      // 2×stockTarget(6K) 降到 stockTarget(3K)。解压每 10 tick 产 500 能量，
      // 堆到 6K 要 120 tick —— 期间这些能量既不升级也不修墙，只是换了地方滞留。
      const storageEnergy = ac.snapshot.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      const factoryEnergy = factory.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      const inCrisis = storageEnergy < CONFIG.market.storageEnergyFloor;
      const decompressPhase = storageEnergy < CONFIG.factory.decompressStorageTarget;
      const reclaimCap = decompressPhase
        ? CONFIG.factory.stockTarget
        : CONFIG.factory.stockTarget * 2;
      const overOperatingCap = factoryEnergy > reclaimCap && decompressPhase;
      if (inCrisis || overOperatingCap) {
        if (factoryEnergy > 0) {
          // deposit 相：creep 携带能量 → 送 storage（storage 优先于 terminal）。
          const carrying = ac.creep.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
          if (carrying > 0 && ac.snapshot.storage) {
            return {
              dest: ac.snapshot.storage,
              resource: RESOURCE_ENERGY,
              phase: "deposit" as const,
            };
          }
          // withdraw 相：crisis 全搬；运营上限只搬超出 stockTarget 的部分。
          if (ac.creep.store.getFreeCapacity() > 0) {
            const amount = inCrisis
              ? undefined
              : Math.max(0, factoryEnergy - CONFIG.factory.stockTarget);
            if (amount !== 0) {
              return {
                source: factory,
                resource: RESOURCE_ENERGY,
                phase: "withdraw" as const,
                amount,
              };
            }
          }
        }
      }

      // 扫描 factory store 中所有非 energy 产出资源。
      const outputs: { res: ResourceConstant; qty: number }[] = [];
      for (const res of Object.keys(factory.store) as ResourceConstant[]) {
        if (res === RESOURCE_ENERGY) continue;
        const qty = factory.store[res] ?? 0;
        if (qty > 0) outputs.push({ res, qty });
      }

      // deposit 相：creep 携带产出资源 → 送 terminal（有市场有空位）或 storage。
      const carriedOutput = (Object.keys(ac.creep.store) as ResourceConstant[]).find(
        r => r !== RESOURCE_ENERGY && (ac.creep.store[r] ?? 0) > 0,
      );
      if (carriedOutput) {
        const marketAvailable = typeof Game.market?.getAllOrders === "function";
        const terminalFree =
          marketAvailable && ac.snapshot.terminal
            ? (ac.snapshot.terminal.store.getFreeCapacity(carriedOutput) ?? 0)
            : 0;
        const dest = terminalFree > 0 ? ac.snapshot.terminal : ac.snapshot.storage;
        if (dest) return { dest, resource: carriedOutput, phase: "deposit" as const };
        return undefined;
      }

      // withdraw 相：挑存量最大的产出资源（battery 或 commodity），达阈值才搬。
      // battery 攒批阈值更高（200，压缩产物量大），commodity 阈值更低（100，高值不积压）。
      if (ac.creep.store.getFreeCapacity() === 0) return undefined;
      let pick: { res: ResourceConstant; qty: number } | undefined;
      for (const o of outputs) {
        const threshold =
          o.res === RESOURCE_BATTERY
            ? CONFIG.factory.batteryReclaimThreshold
            : FACTORY_RECLAIM_THRESHOLD;
        if (o.qty < threshold) continue;
        if (!pick || o.qty > pick.qty) pick = o;
      }
      if (!pick) return undefined;
      return { source: factory, resource: pick.res, phase: "withdraw" as const };
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
      } else if (t.amount !== undefined) {
        // ⚠️ amount 必须按背包空闲截断。resolve 给的「超出运营上限的部分」是库存口径
        // （W8N3 实测 42,410 − 3,000 = 39,410），而 distributor 容量只有 400 ——
        // 直接把 39,410 传给 withdraw 会返回 ERR_FULL，**一格能量都取不到**。
        // 这正是「7 只空仓 distributor 围着 factory 转了上千拍、库存纹丝不动」的根因。
        const amount = Math.min(
          t.amount,
          ac.creep.store.getFreeCapacity(t.resource as ResourceConstant),
        );
        if (amount <= 0) return;
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource, amount),
        );
      } else {
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource),
        );
      }
    },
  };
}

/** stockPowerSpawn 的 resolve 返回类型。 */
type PowerSpawnStockTarget =
  | { dest: StructurePowerSpawn; resource: ResourceConstant; phase: "deposit" }
  | { source: StructureStorage | StructureTerminal; resource: ResourceConstant; phase: "withdraw" };

// ─── nuker 装填（战略威慑链）────────────────────────────────

/** stockNuker 的 resolve 返回类型。 */
type NukerStockTarget =
  | { dest: StructureNuker; resource: ResourceConstant; phase: "deposit" }
  | { source: StructureStorage | StructureTerminal; resource: ResourceConstant; phase: "withdraw" };

/**
 * 为 nuker 装填威慑备弹（energy 50k：storage → nuker；G 5k：storage/terminal → nuker）。
 * 背景：nuker 建成即死链与 powerSpawn 同款 — 无搬运通道则威慑资产恒空弹。
 * 威慑语义是「常态装填」：装满后停放（敌方进攻前会掂量报复成本），战时由
 * war-planner 决策发射。
 * 能量门禁用 market.storageEnergyFloor（20k）而非 distributorTiers.low —
 * 50k 装填量是 powerSpawn 涓流的 50 倍，低水位地板防它一口气抽干经济储备；
 * storage 跌破地板时暂停装填（已装入的当量保留，发射不受影响）。
 * G 是矿物不抢生存能量，无地板门禁。
 */
export function stockNuker(): ActionCandidate<NukerStockTarget> {
  return {
    name: "haul:stock-nuker",
    resolve: ac => {
      const nuker = ac.snapshot.nuker;
      const storage = ac.snapshot.storage;
      if (!nuker || !storage) return undefined;

      const energyShort = nuker.store.getUsedCapacity(RESOURCE_ENERGY) < NUKE_ENERGY_COST;
      const ghodiumShort = (nuker.store[RESOURCE_GHODIUM] ?? 0) < NUKE_GHODIUM_COST;

      // 携带 energy/G：nuker 缺该资源才认领（不劫持经济能量 — 与 stockPowerSpawn 同款防呆）。
      const carried = ([RESOURCE_ENERGY, RESOURCE_GHODIUM] as ResourceConstant[]).find(
        r => (ac.creep.store[r] ?? 0) > 0,
      );
      if (carried) {
        const wanted = carried === RESOURCE_ENERGY ? energyShort : ghodiumShort;
        if (wanted && (nuker.store.getFreeCapacity(carried) ?? 0) > 0) {
          return { dest: nuker, resource: carried, phase: "deposit" as const };
        }
        return undefined;
      }

      // 空载：能量装填受战略储备地板（storage ≥ 70% 容量才补核弹，不与运营抢血）。
      const policy = getEnergyPolicyForStorage(storage.store);
      if (
        energyShort &&
        storage.store.getUsedCapacity(RESOURCE_ENERGY) > policy.nukerStorageFloor
      ) {
        return { source: storage, resource: RESOURCE_ENERGY, phase: "withdraw" as const };
      }
      if (ghodiumShort) {
        if ((storage.store[RESOURCE_GHODIUM] ?? 0) > 0) {
          return { source: storage, resource: RESOURCE_GHODIUM, phase: "withdraw" as const };
        }
        const terminal = ac.snapshot.terminal;
        if (terminal && (terminal.store[RESOURCE_GHODIUM] ?? 0) > 0) {
          return { source: terminal, resource: RESOURCE_GHODIUM, phase: "withdraw" as const };
        }
      }
      return undefined;
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
      } else {
        const available = t.source.store[t.resource] ?? 0;
        const amount = Math.min(available, ac.creep.store.getFreeCapacity() ?? 0);
        if (amount <= 0) return;
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource, amount),
        );
      }
    },
  };
}

// ─── Phase B：terminal 出口车道 ─────────────────────────────

/** terminalExportLane 的 resolve 返回类型（四相）。 */
type TerminalLaneTarget =
  | { phase: "trim-deposit"; dest: StructureStorage; resource: ResourceConstant }
  | {
      phase: "trim-withdraw";
      source: StructureTerminal;
      resource: ResourceConstant;
      amount: number;
    }
  | { phase: "export-deposit"; dest: StructureTerminal; resource: ResourceConstant }
  | {
      phase: "export-withdraw";
      source: StructureStorage;
      resource: ResourceConstant;
      amount: number;
    };

/** store → 纯资源表（过滤方法键与零/负值）。 */
function storeToStocks(store: unknown): Record<string, number> {
  const stocks: Record<string, number> = {};
  for (const [resource, amount] of Object.entries(store as Record<string, unknown>)) {
    if (typeof amount === "number" && amount > 0) stocks[resource] = amount;
  }
  return stocks;
}

/** 订单缓存在与行情同窗口内视为新鲜。 */
const MARKET_CACHE_TTL = CONFIG.market.interval + 50;

/** 读取本房未过期的跨房出口需求（terminal-manager 写入）。 */
function collectAidNeeds(roomName: string): { resource: string; amount: number }[] {
  const table = globalCache().exportNeeds;
  if (!table) return [];
  const list = table.byRoom[roomName];
  if (!list) return [];
  return list
    .filter(need => need.deadline > Game.time)
    .map(need => ({ resource: need.resource, amount: need.amount }));
}

/**
 * terminal 出口车道（Phase B）— storage ↔ terminal 的双向搬运。
 *
 * 两个方向、四个相：
 * - `trim`：terminal 内资源超过契约配额 → 搬回 storage。terminal 是 300K 共享瓶颈，
 *   实测 W8N3 battery 占 70%，不清退则矿物/factory 产物/买入落地全部无处可放。
 * - `export`：storage 有货、terminal 配额有空间、且有真实出口需求（跨房援助或市场买盘）
 *   → 搬进 terminal。没有 ticket 的资源绝不搬 — 那只是把沉淀从 storage 移到 terminal。
 *
 * 为什么必须双向：旧实现里矿物/化合物/commodity 只有 `terminal→market` 出口，
 * 而货在 storage；`trySellHomeMineral` 等只看 terminal 现货，于是 storage 成了终点站。
 * trim 先于 export：先腾出容量，再谈搬入。
 */
/**
 * 本房本拍的 terminal 车道票据记忆。票据只由房间状态决定（storage/terminal 库存、
 * 本房矿物、行情缓存、援助需求），同拍内每只 distributor 各算一遍得到的是同一份结果。
 * 官服抽样实测这条 resolve 每次约 0.12–0.16 CPU、每拍被调 6–7 次，是 distributor
 * 最大的单项开销。记忆只认「同房同拍」，结果与重算逐字相同。
 */
let laneTicketsMemo:
  | {
      room: string;
      tick: number;
      storageUsed: number;
      terminalUsed: number;
      /** 行情缓存与援助需求的对象身份：换了一份就重算。 */
      marketCache: unknown;
      exportNeeds: unknown;
      tickets: ReturnType<typeof planTerminalLane>;
    }
  | undefined;

let laneTicketsMemoHits = 0;

/** 票据记忆的命中次数（纯观测，供单测断言「第二次确实没重算」）。 */
export function terminalLaneMemoHits(): number {
  return laneTicketsMemoHits;
}

function terminalLaneTickets(ac: ActionContext): ReturnType<typeof planTerminalLane> {
  const tick = Game.time;
  const storage = ac.snapshot.storage!;
  const terminal = ac.snapshot.terminal!;
  // 库存总量一并核对：两次调用之间库存变了就不是同一份输入（结算在拍末，正常不会发生；
  // 核对只多两次读容量，换来不依赖「同拍库存不变」这个保证）。
  const storageUsed = storage.store.getUsedCapacity() ?? 0;
  const terminalUsed = terminal.store.getUsedCapacity() ?? 0;
  const marketCache = globalCache().marketOrderCache;
  const exportNeeds = globalCache().exportNeeds;
  if (
    laneTicketsMemo &&
    laneTicketsMemo.room === ac.snapshot.roomName &&
    laneTicketsMemo.tick === tick &&
    laneTicketsMemo.storageUsed === storageUsed &&
    laneTicketsMemo.terminalUsed === terminalUsed &&
    laneTicketsMemo.marketCache === marketCache &&
    laneTicketsMemo.exportNeeds === exportNeeds
  ) {
    laneTicketsMemoHits++;
    return laneTicketsMemo.tickets;
  }
  const tickets = planTerminalLane({
    storageStocks: storeToStocks(storage.store),
    terminalStocks: storeToStocks(terminal.store),
    terminalFree: terminal.store.getFreeCapacity() ?? 0,
    homeMineral: ac.snapshot.minerals[0]?.mineralType,
    buyOrderResources: sampleSpan(ac.creep, "haul:terminal-export-lane#buy-orders", () =>
      collectBuyOrderResources(globalCache().marketOrderCache, Game.time, MARKET_CACHE_TTL),
    ),
    surplusCompounds: globalCache().surplusCompounds?.items,
    aidNeeds: sampleSpan(ac.creep, "haul:terminal-export-lane#aid-needs", () =>
      collectAidNeeds(ac.snapshot.roomName),
    ),
    reserveFree: CONFIG.market.buyFreeCapacityFloor,
    sellReserve: CONFIG.market.sellReserve,
  });
  laneTicketsMemo = {
    room: ac.snapshot.roomName,
    tick,
    storageUsed,
    terminalUsed,
    marketCache,
    exportNeeds,
    tickets,
  };
  return tickets;
}

export function terminalExportLane(): ActionCandidate<TerminalLaneTarget> {
  return {
    name: "haul:terminal-export-lane",
    resolve: ac => {
      const terminal = ac.snapshot.terminal;
      const storage = ac.snapshot.storage;
      if (!terminal || !storage) return undefined;

      // 生命线守卫：spawn/extension 有空位时让位给补能。
      // trim 的动机是「terminal 容量被堵死」，而孵化池空位是更硬的生存约束；
      // 把 trim 排在补能之后会让它永远轮不到（controller link 差 1 点也会命中补能门禁）。
      // 先于票据判定：守卫命中时不必再算票据。
      if (
        ac.snapshot.fillTargets.some(
          t => t.structureType === STRUCTURE_SPAWN || t.structureType === STRUCTURE_EXTENSION,
        )
      ) {
        return undefined;
      }
      const tickets = terminalLaneTickets(ac);
      if (tickets.length === 0) return undefined;

      // 携载分支：按该资源的票据方向决定送往 storage 还是 terminal。
      const carried = (Object.keys(ac.creep.store) as ResourceConstant[]).find(
        resource => resource !== RESOURCE_ENERGY && (ac.creep.store[resource] ?? 0) > 0,
      );
      if (carried) {
        if (tickets.some(t => t.direction === "trim" && t.resource === carried)) {
          return { phase: "trim-deposit", dest: storage, resource: carried };
        }
        if (tickets.some(t => t.direction === "export" && t.resource === carried)) {
          return { phase: "export-deposit", dest: terminal, resource: carried };
        }
        return undefined;
      }

      // 背着能量的 distributor 必须让位给 spawn/extension 填充：本车道只搬非能量资源，
      // 否则会把「刚取到能量准备补能」的个体劫去 terminal 取 battery，饿死孵化池。
      if ((ac.creep.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0) > 0) return undefined;

      // 空载：trim 优先（释放 terminal 容量），其次 export。
      const trim = firstTicketOf(tickets, "trim");
      if (trim) {
        return {
          phase: "trim-withdraw",
          source: terminal,
          resource: trim.resource as ResourceConstant,
          amount: trim.amount,
        };
      }
      const exportTicket = firstTicketOf(tickets, "export");
      if (exportTicket) {
        return {
          phase: "export-withdraw",
          source: storage,
          resource: exportTicket.resource as ResourceConstant,
          amount: exportTicket.amount,
        };
      }
      return undefined;
    },
    execute: (ac, t) => {
      if (t.phase === "trim-deposit" || t.phase === "export-deposit") {
        // 目的地满则本 tick 放弃（下一 tick 计划会重算，不空转 intent）。
        if ((t.dest.store.getFreeCapacity(t.resource) ?? 0) <= 0) return;
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
        return;
      }
      const available = t.source.store.getUsedCapacity(t.resource) ?? 0;
      const amount = Math.min(available, ac.creep.store.getFreeCapacity() ?? 0, t.amount);
      if (amount <= 0) return;
      runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
        ac.creep.withdraw(t.source, t.resource, amount),
      );
    },
  };
}

/**
 * 为 powerSpawn 补给原料（能量: storage → powerSpawn；power: terminal/storage → powerSpawn）。
 * 背景：processPower 消耗 1 power + 50 energy/次，此前两样都无搬运通道 — 结构建成
 * 即死链（GPL 恒为 0）。power 从 terminal 取（市场 deal 落地处），storage 回退。
 * 能量抽取受 distributorTiers.low 水位地板 — 与 lab 供料同口径，不与 spawn/tower 抢血。
 * 投放相仅在 powerSpawn 确有缺口时认领携载资源，防止劫走 spawn 填充用的能量。
 */
export function stockPowerSpawn(): ActionCandidate<PowerSpawnStockTarget> {
  return {
    name: "haul:stock-power-spawn",
    resolve: ac => {
      const ps = ac.snapshot.powerSpawn;
      const storage = ac.snapshot.storage;
      if (!ps || !storage) return undefined;

      const energyShort =
        ps.store.getUsedCapacity(RESOURCE_ENERGY) < CONFIG.factory.powerSpawnEnergyTarget;
      const powerShort =
        ps.store.getUsedCapacity(RESOURCE_POWER) < CONFIG.factory.powerSpawnPowerTarget;

      // 携带能量/power：只有 powerSpawn 缺该资源才认领（否则放行给经济 sink）。
      const carried = ([RESOURCE_ENERGY, RESOURCE_POWER] as ResourceConstant[]).find(
        r => (ac.creep.store[r] ?? 0) > 0,
      );
      if (carried) {
        const wanted = carried === RESOURCE_ENERGY ? energyShort : powerShort;
        if (wanted && (ps.store.getFreeCapacity(carried) ?? 0) > 0) {
          return { dest: ps, resource: carried, phase: "deposit" as const };
        }
        return undefined;
      }

      // 空载：能量缺口优先（运营必需），且 storage 高于水位地板才抽能。
      if (energyShort && storage.store.getUsedCapacity(RESOURCE_ENERGY) > labEnergyStorageFloor()) {
        return { source: storage, resource: RESOURCE_ENERGY, phase: "withdraw" as const };
      }
      if (powerShort) {
        if ((storage.store[RESOURCE_POWER] ?? 0) > 0) {
          return { source: storage, resource: RESOURCE_POWER, phase: "withdraw" as const };
        }
        const terminal = ac.snapshot.terminal;
        if (terminal && (terminal.store[RESOURCE_POWER] ?? 0) > 0) {
          return { source: terminal, resource: RESOURCE_POWER, phase: "withdraw" as const };
        }
      }
      return undefined;
    },
    execute: (ac, t) => {
      if (t.phase === "deposit") {
        runAction(ac.creep, t.dest, ACTION_RANGE_NEAR, () => ac.creep.transfer(t.dest, t.resource));
      } else {
        const available = t.source.store[t.resource] ?? 0;
        const amount = Math.min(available, ac.creep.store.getFreeCapacity() ?? 0);
        if (amount <= 0) return;
        runAction(ac.creep, t.source, ACTION_RANGE_NEAR, () =>
          ac.creep.withdraw(t.source, t.resource, amount),
        );
      }
    },
  };
}
