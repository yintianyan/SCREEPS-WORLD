import { flipLatch } from "../../core/scale";
import { CONFIG } from "../../config";
import { degradeBody, minimalBodyFor, RECOVERY_BODY, selectBody } from "../../config/bodies";
import { getRoleBounds, getAllRoleBounds } from "../../config/tuned";
import type { ColonyState, RoomSnapshot } from "../../kernel/contracts";
import { countPending, hasRequest, spawnKey, buildSpawnRequest } from "./queue";
import {
  classifyLinkRole,
  findLinkKeeperStand,
  findSpawnLinkAnchor,
  findStorageLink,
} from "../economy/links";
import {
  upgradeBrakeAllows,
  upgradeBrakeFloor,
  type UpgradeBrakeState,
} from "../economy/accounting";
import { demandElasticity, logisticsElasticity } from "../economy/energy-price";

/** 各角色降级时必须保留的最小部件；hauler/distributor 无需 WORK。 */
export const ROLE_REQUIRED_PARTS: Readonly<Record<string, readonly BodyPartConstant[]>> = {
  hauler: ["carry", "move"],
  distributor: ["carry", "move"],
  porter: ["carry", "move"],
  linkKeeper: ["carry", "move"],
  remoteHarvester: ["work", "carry", "move"],
  remoteHauler: ["carry", "move"],
  reserver: ["claim", "move"],
  claimer: ["claim", "move"],
  remoteDefender: ["ranged_attack", "move"],
  defender: ["attack", "move"],
};

/** 单个 creep 摘要 — 纯函数消费，不持有 Creep 对象；适配层从 Game.creeps 收集后传入。 */
export interface CreepSummary {
  name: string;
  role: string;
  home: string;
  ticksToLive?: number;
  bodyLength: number;
  sourceId?: Id<Source>;
  spawnIndex?: number;
  /** 当前位置（共享快照总线）；keeper 让位判据要求已实际到岗。 */
  roomName?: string;
  x?: number;
  y?: number;
  /** linkKeeper 固定岗位；同角色可按 storage/spawn 各一只。 */
  linkKeeperPost?: "storage" | "spawn";
  /** 是否已标记为待回收（上一 tick 或更早被 recyclePass 标记）。 */
  recycle?: boolean;
}

/** 正在孵化中的 creep 摘要。 */
export interface SpawningSummary {
  name: string;
  role: string;
  home: string;
  linkKeeperPost?: "storage" | "spawn";
}

/** 房间经济上下文 — 适配层从 Memory/Game 收集的标志位，供纯函数消费。 */
export interface RoomDemandContext {
  colonyState: ColonyState;
  controllerDowngradeRisk: boolean;
  energyAvailable: number;
  /** 经济压力梯度 (0–1)，0=健康、1=危机；用于梯度缩放 P2 角色数量。 */
  economyPressure: number;
  /** 能量边际价值 (0..1)，0=紧缺、1=充裕；用于弹性调节供需编制。 */
  energyPrice?: number;
  /**
   * Phase 2：upgrade 车道的可持续供给（e/tick），由 spawn-manager 从 snapshot 估算后注入。
   * 用于按 feed 封顶 upgrader 数量，避免「3 只 40W 抢 31 e/t 链路」的空转。
   */
  upgradeFeedCap?: number;
  /**
   * 富 storage 闩锁（50K 停 / 100K 复）。
   * true = 允许升级/工业消费；false = 低储回血期，暂停非关键孵化；
   * undefined = 调用方未注入（单测/无 storage 房）→ 回退原始水位判定。
   */
  richStorageActive?: boolean;
  /**
   * Phase D：升级专用闸（50K 停 / 60K 复）。undefined 时回退 richStorageActive。
   * 与 lab/修墙解耦的原因：三者收益不同，共用 100K 恢复线会让双 source 房永远
   * 到不了门槛而彻底停升级。
   */
  upgradeActive?: boolean;
  /**
   * Phase D：lab 专用闸（50K 停 / 55K 复）。undefined 时回退 richStorageActive。
   * 覆盖 labTender 与 mineralMiner —— 两者同属工业链，收益形式是化合物/矿物资产。
   * 恢复线低于升级（60K）：lab 反应约 1 e/t/trio，成本比单只 upgrader（15 e/t）低一个量级。
   */
  labActive?: boolean;
  /**
   * Phase C：home mineral 停采闩锁。false = 库存已达停采线且无 ticket，
   * 不再补 mineralMiner；undefined = 未注入（单测/旧路径）→ 保持旧行为。
   */
  homeMiningActive?: boolean;
  /** storage 超满仓阈值 — 触发限采 + 加速消费。 */
  storageNearFull?: boolean;
  /** 帝国负净流且本房 storage 低于容量比例受助线；停补非关键编制。 */
  strategicEnergyStress?: boolean;
  /** 流动性危机分 (0-100)（方案 C）：能量冻在 container / spawn 破产的物流死锁；
   *  与 drainScore 比较判定危机由哪一维度主导（流动性需多 hauler，偿付需收缩）。 */
  liquidityScore?: number;
  /** 偿付危机分 (0-100)；与 liquidityScore 比较判定危机主导维度。 */
  drainScore?: number;
  /** 【G-J 合规】churn 冻结表（spawn-manager 写入后注入，domain 不触 Memory）。 */
  churnFreezeUntil?: Record<string, number>;
  /** 【G-J 合规】buildQueue backlog 计数（construction-manager 维护，注入）。 */
  buildQueueBacklog?: number;
  /**
   * Phase D：低于基础防护线（`rampartBootstrapHits`）的 wall/rampart 数量。
   *
   * 为什么需要：修墙需求原本完全不参与 builder 编制 —— 只有 site / 道路 / backlog
   * 三个信号。基础防护档开了之后，W6N1 有 60+ 个低血工事却仍只养 1 只 builder，
   * 排队期间 rampart 持续衰减到塌毁（实测 4 分钟塌 18 个、防线出缺口）。
   */
  lowFortificationCount?: number;
  /**
   * Phase D：factory 内待回收的能量/产物折算的「等效 fill 目标数」。
   *
   * 为什么需要：distributor 编制只看 `fillTargets`（spawn/extension/tower），
   * 而 factory 回收（`reclaimFactoryOutput`）完全不计入。W8N3 实测 spawn/ext 与塔
   * 全满 ⇒ fillCount=0 ⇒ 编制只剩 minCount(1)，而 factory 堆着 40,410 能量要 101 趟
   * —— 1 只 distributor 永远搬不完，解压链因此被运力阀锁死。
   */
  factoryReclaimBacklog?: number;
  /**
   * 上一 tick 迟滞状态（适配层从 RoomMemory 读出注入）：distScaleUpSince
   * （distributor 扩编确认计时器）与 builderPressureState（压力迟滞带）。
   * undefined = 首次运行 → 按首现处理；domain 不访问 Memory。
   */
  prevHysteresis?: {
    distScaleUpSince?: number;
    builderPressureState?: "full" | "shrinking";
  };
  /** tuning pending（hauler min/maxCount pendingValidation）期间主动收敛到合同目标，
   *  配合 isContractMet 让调参合同能真正满足；undefined = 无 pending，按常规计算。 */
  haulerPendingTarget?: number;
  /** 帝国议程 initiative（empire-strategy 发布，spawn-manager 适配层注入）。
   *  "rcl-push" 时 upgrader 冲刺门槛放宽一档 — 目标驱动主动冲级，而非等水位自然触发。 */
  agendaInitiative?: string;
  /**
   * 工业供料链是否有活可干（反应计划在账 / labDemands 有装载或回收需求）。
   * 由 spawn-manager 从 Memory.industry / globalCache.labDemands 现读后注入；
   * domain 不访问 Memory。用途＝替代 labTender 的旧门禁「≥2 lab 已有矿物」——
   * 后者在实验室初始全空时恒假，而把矿搬进 lab 的正是 labTender ⇒ 自锁。
   */
  labSupplyNeeded?: boolean;
  /**
   * 人已授权：帝国各房已储藏能量合计（适配层注入；domain 纯函数不触 Memory）。
   *
   * 用途＝别房闲置大量能量时，不再用「本房净流」派生的价格信号缩 builder 编制。
   * 原语：energyPrice 的分子是本房 netFlow，而幼房唯一的出口正是"建自己"，
   * 于是开发支出越大 → netFlow 越负 → 价格越低 → builder 越少 → 开发越慢（自败回路）。
   * 该回路原先只对无 storage 的早期房豁免（:1091 注释），幼房一进入有 storage 段就被重新咬住，
   * 而此时兄弟房正闲置数十万能量 — 帝国层面"紧缺"这个论断不成立。
   */
  empireStoredEnergy?: number;
}

/** 认定"帝国有闲置储量可供弱房发展"的门槛（能量）。线上实证量级＝强房单房 868K。 */
export const EMPIRE_DEVELOPMENT_SURPLUS = 400_000;

/**
 * builder 价格弹性的"帝国盈余"豁免判据（纯函数，便于单测与反向实验）。
 *
 * 只在同时满足时豁免收缩：①帝国合计储量 ≥ 门槛；②本房确有待建 backlog（>0）。
 * 刻意**不**抬配额、不动 minCount/maxCount、不动 starvationDegradeFloor 与孵化侧
 * budget/reserve 判定 — 它只让"既有的编制目标"不被本房局部净流信号砍掉。
 */
export function isBuilderElasticityExempt(
  empireStoredEnergy: number,
  buildQueueBacklog: number,
): boolean {
  return empireStoredEnergy >= EMPIRE_DEVELOPMENT_SURPLUS && buildQueueBacklog > 0;
}

/**
 * 评估产出的下一 tick 迟滞状态。

 * 由适配层写回 RoomMemory。与 prevHysteresis 同构 — demand 是状态机：
 * 输入上一状态 → 输出下一状态。原本由 demand 直读写 Memory，
 * 现收敛为显式输入输出，domain 恢复纯函数。
 */
export interface HysteresisState {
  distScaleUpSince?: number;
  builderPressureState?: "full" | "shrinking";
}

interface DemandResult {
  requests: SpawnRequest[];
  /** 本 tick 评估产出的迟滞状态，适配层负责写回 RoomMemory。 */
  nextHysteresis: HysteresisState;
  /** 本 tick hauler 编制目标 — 供回收通道判定「富余 hauler」：
   *  link 化后编制收缩不能只靠死亡不补（1500 tick/代）；无物流基建或 P0 短路时为 undefined。 */
  haulerTarget?: number;
  /**
   * 源侧 container 是否压着能量（>40% 且未被 source link 覆盖）—— **事实**，不是需求信号。
   * 只供 spawn-manager 的回收通道否决「销毁富余 hauler」：容器满 ≠ 没活可干，
   * 而是活干不出去；此时吃掉运力会把积压拖得更久。详见 domain/spawn/recycle.ts 规则 3。
   */
  sourceBacklog?: boolean;
  /**
   * 本 tick 需求阶梯对 upgrader 生效的**结构钳位**（undefined = 该分支直接用 `maxCount`）。
   * 只报事实，不做判断；消费者是调优器的 ↑ 提案门槛（见 `domain/tuning/evaluator.ts`）。
   * ⚠️不含价格弹性的缩放 —— 弹性是逐拍浮动的，把"能不能扩容"挂在浮动值上会让提案振荡。
   */
  upgraderClamp?: number;
}

/** 统计房间内各角色存活 creep 数（含孵化中；纯函数，接收预收集摘要）。 */
export function countCreepsByRole(
  creeps: readonly CreepSummary[],
  spawning: readonly SpawningSummary[],
  roomName: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const creep of creeps) {
    if (creep.home !== roomName) continue;
    const role = creep.role ?? "unknown";
    counts[role] = (counts[role] ?? 0) + 1;
  }
  for (const s of spawning) {
    if (s.home !== roomName) continue;
    const role = s.role ?? "unknown";
    counts[role] = (counts[role] ?? 0) + 1;
  }
  return counts;
}

/** 是否即将需替换：阈值 = body.length×3（孵化耗时）+ buffer（安全余量）+ travelTicks（通勤）。 */
export function needsReplacement(
  ticksToLive: number | undefined,
  bodyLength: number,
  travelTicks = 0,
): boolean {
  if (ticksToLive === undefined) return false;
  const threshold = bodyLength * 3 + CONFIG.spawn.replaceBuffer + travelTicks;
  return ticksToLive <= threshold;
}

/** 估算 harvester 从 spawn 到 source 的通勤 tick（Chebyshev × 1.5 地形系数，上限 50）；
 *  用于替换阈值，防「替补未到矿工已死」的采集断档。 */
export function estimateTravelTicks(
  snapshot: RoomSnapshot,
  sourceId: Id<Source> | undefined,
): number {
  if (!sourceId) return 0;
  const spawn = snapshot.spawns[0];
  if (!spawn) return 0;
  const source = snapshot.sources.find(s => s.id === sourceId);
  if (!source) return 0;
  const range = spawn.pos.getRangeTo(source.pos);
  return Math.min(50, Math.ceil(range * 1.5));
}

// ─── Body 感知配额（数量 × body 大小 = 能力，配额按能力而非头数计）───

/**
 * 降级回退守卫：selectBody 回退产物若缺角色必需部件或就是 RECOVERY_BODY 本身，
 * 改用最低档模板排队等能量而非孵出不可用单位。RECOVERY_BODY 兜底对非 W/C/M
 * 角色是陷阱（defender 会拿到无 ATTACK 的假防御者；hauler 平白多买 WORK 死重 —
 * carry/move 恰齐备会骗过缺件检查）。仅对显式声明 requiredParts 的角色生效 —
 * W/C/M 角色的兜底是正确语义，不动。
 */
function guardRoleFallback(role: string, body: BodyPartConstant[]): BodyPartConstant[] {
  const required = ROLE_REQUIRED_PARTS[role];
  if (!required) return body;
  const isRecoveryFallback =
    body.length === RECOVERY_BODY.length && body.every((p, i) => p === RECOVERY_BODY[i]);
  if (isRecoveryFallback || !required.every(p => body.includes(p))) {
    return minimalBodyFor(role);
  }
  return body;
}

/**
 * 估算「本 tick 若孵化该角色实际得到的 body」— 与 createRequest 降级路径同口径：
 * bootstrap/recovery 按 energyAvailable 降级速出保命、normal 按 energyCapacity 满配。
 * 口径不一致的后果：危机时按满配折算数量 → 头数偏少 + 实际孵出小 body → 能力双重缺口。
 */
export function estimatePlannedBody(
  role: string,
  energyCapacity: number,
  energyAvailable: number,
  colonyState: ColonyState,
  rcl: number,
): BodyPartConstant[] {
  const fullBody = selectBody(role, energyCapacity, { rcl });
  if (colonyState === "bootstrap" || colonyState === "recovery") {
    return (
      degradeBody(fullBody, energyAvailable, ROLE_REQUIRED_PARTS[role]) ??
      guardRoleFallback(role, selectBody(role, energyAvailable, { rcl }))
    );
  }
  return fullBody;
}

/** 统计 body 中指定部件的数量（至少 1，防除零）。 */
export function countBodyParts(body: readonly BodyPartConstant[], part: BodyPartConstant): number {
  return Math.max(1, body.filter(p => p === part).length);
}

// ─── 矿位分配（专职矿工口径）───────────────────────────────

/**
 * 专职 harvester 矿位占用映射 — 只统计 harvester（存活 + 队列 pending），排除 worker：
 * worker 采集只是临时行为，计入会误导分配（实测团灭恢复期 worker 挂名南源 → 两只专职
 * 矿工因平局偏向全分北源，南源荒废、采集吞吐减半）。
 * @param excludeName 排除的 creep 名（替换场景：垂死者矿位视为已空出）
 */
export function buildHarvesterOccupancy(
  creeps: readonly CreepSummary[],
  queue: readonly SpawnRequest[],
  home: string,
  excludeName?: string,
): Map<string, number> {
  const occupancy = new Map<string, number>();
  for (const c of creeps) {
    if (c.home !== home || c.role !== "harvester") continue;
    if (excludeName !== undefined && c.name === excludeName) continue;
    if (!c.sourceId) continue;
    occupancy.set(c.sourceId as string, (occupancy.get(c.sourceId as string) ?? 0) + 1);
  }
  // 队列中未孵化的 harvester 请求同样占用矿位（防同轮/跨轮重复分配）。
  for (const req of queue) {
    if (req.role !== "harvester" || req.home !== home) continue;
    const sid = req.memory.sourceId as string | undefined;
    if (sid) occupancy.set(sid, (occupancy.get(sid) ?? 0) + 1);
  }
  return occupancy;
}

/** 从占用映射中选最少拥挤的 source（平局取遍历序第一个）。 */
export function pickLeastCrowdedSource(
  sources: readonly Source[],
  occupancy: ReadonlyMap<string, number>,
): Source | undefined {
  let best: Source | undefined;
  let bestCount = Infinity;
  for (const source of sources) {
    const count = occupancy.get(source.id) ?? 0;
    if (count < bestCount) {
      bestCount = count;
      best = source;
    }
  }
  return best;
}

/**
 * 评估房间孵化需求（纯函数）— 返回待提交 SpawnRequest 列表。
 * 优先级序：P0 恢复 worker（无 harvester 时）→ P1 harvester（source 分配）/hauler
 * → P2 upgrader/builder（builder 仅在有建造需求时）。
 */
export function evaluateDemand(
  snapshot: RoomSnapshot,
  queue: readonly SpawnRequest[],
  colonyState: ColonyState,
  creeps: readonly CreepSummary[],
  spawning: readonly SpawningSummary[],
  roomCtx: RoomDemandContext,
  tick: number,
  /** 全帝国 gateNetFlow 之和（system 层现读后传入；domain 保持纯函数）。 */
  empireGateSum = 0,
  /** 本房是否处于“扩张推进态”（RCL≥7 且存在 EVALUATED/… 计划）。
   * 为 true 时升级补孵的净流门槛抬到 `upgradeReserveNetFlow`；缺省 false 保持原语义。
   * 由 spawn-manager 现读 Memory 后注入，domain 保持纯函数。 */
  expansionPush = false,
  /** 扩张推进态下 CPU 是否有余量（tier ≤ comfortable）。false 时连净流够也停升级。 */
  cpuAllowsUpgrade = true,
  /**
   * 失血闸闩锁（回差＋最短保持期）。由 spawn-manager 现读 Memory 注入，domain 保持纯函数。
   * 缺省 undefined ⇒ 开放，与旧实现同语义。
   * 与 `upgraderGate`（角色闸）共用 `upgradeBrakeAllows` —— 两侧必须同一把尺，
   * 否则会出现"签发放行、到岗即被 idle"的带内自相矛盾（那只抱能石化的 creep 就是这么来的）。
   */
  upgradeBrake?: UpgradeBrakeState,
): DemandResult {
  const requests: SpawnRequest[] = [];
  const home = snapshot.roomName;
  const energyCapacity = snapshot.energyCapacityAvailable;
  /** hauler 编制目标（供回收通道判定富余）。 */
  let haulerTarget: number | undefined;
  // 统一经济状态：recovery 涵盖 crisis + recovery 相位，收缩非关键消耗。
  const inCrisis = colonyState === "recovery";
  const strategicEnergyStress = roomCtx.strategicEnergyStress === true;
  // Storage 满仓信号 — 限采 + 加速消费。
  const storageNearFull = roomCtx.storageNearFull === true;
  // 低储回血期（闩锁显式关闭）。undefined 视为未注入，不节流。
  // Phase D：分级 —— 升级看 upgradeActive(60K)，工业看 labActive(55K)。
  const upgradeLatchClosed = roomCtx.upgradeActive === false;
  const labLatchClosed = roomCtx.labActive === false;
  // 供需价格信号 — 0=紧缺（抑制消费），1=充裕（鼓励消费）。
  const energyPrice = roomCtx.energyPrice ?? 0.5;
  // 消费端 + 物流端弹性系数（crisis 时不应用弹性调节 — crisis 路径已有独立收缩逻辑）。
  const demandFactor = inCrisis ? 0.0 : demandElasticity(energyPrice);
  const logisticsFactor = inCrisis ? 1.0 : logisticsElasticity(energyPrice);

  // 迟滞输出缓冲 — 从 prevHysteresis 复制（未变更字段透传），各评估块写入后返回。
  const nextHysteresis: HysteresisState = {
    distScaleUpSince: roomCtx.prevHysteresis?.distScaleUpSince,
    builderPressureState: roomCtx.prevHysteresis?.builderPressureState,
  };

  // 读取 churnFreezeUntil 构造冻结角色集（spawn-manager 在 cleanQueue 后写入）—
  // 熔断期间跳过对应角色评估。P0 worker 恢复路径（livingHarvesters===0）绝对不冻结 —
  // rcl1-survival 生命线（见下方 P0 块早期 return）。
  const frozenRoles = new Set<string>();
  const churnFreeze = roomCtx.churnFreezeUntil;
  if (churnFreeze) {
    for (const [role, until] of Object.entries(churnFreeze)) {
      if (typeof until === "number" && tick < until) frozenRoles.add(role);
    }
  }

  // 角色计数单次遍历；pending 按 home 过滤 — sponsor 房代孵的拓荒请求（home 指向他房）
  // 寄宿本房队列，不得计入本房人口预算。
  const counts = countCreepsByRole(creeps, spawning, home);
  const pending = {
    harvester: countPending(queue, "harvester", home),
    worker: countPending(queue, "worker", home),
    hauler: countPending(queue, "hauler", home),
    distributor: countPending(queue, "distributor", home),
    porter: countPending(queue, "porter", home),
    upgrader: countPending(queue, "upgrader", home),
    builder: countPending(queue, "builder", home),
  };

  // P0：恢复 worker — 无存活 harvester/worker 时。仅看存活数不看 pending：
  // stale 请求可能永远无法孵化（能量不足降级失败），计入会导致 P0 worker 不创建而死锁。
  const livingHarvesters = (counts.harvester ?? 0) + (counts.worker ?? 0);

  if (livingHarvesters === 0) {
    // W-3：P0 恢复不无视 defense 态 — 威胁仍在时先孵的 worker 出门即被杀（200 能量白送）；
    // 先入队 P0 defender 清场，worker 同队跟进（同优先级按 createdAt，defender 先孵）。
    if (snapshot.threatCreeps.length > 0) {
      const defKey = spawnKey("defender", home, 0);
      if (!hasRequest(queue, defKey)) {
        requests.push(
          createRequest(
            "defender",
            home,
            0,
            defKey,
            0,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
          ),
        );
      }
    }
    const key = spawnKey("worker", home, 0);
    requests.push(
      createRequest(
        "worker",
        home,
        0,
        key,
        0,
        energyCapacity,
        roomCtx.energyAvailable,
        colonyState,
        snapshot.rcl,
        tick,
      ),
    );
    // P0 阻塞路径：迟滞状态透传 prevHysteresis（不更新，下一 tick 重新评估）。
    return { requests, nextHysteresis: roomCtx.prevHysteresis ?? {} };
  }

  // P1：Defender — 威胁响应（防御优先于经济扩员）：塔远程集火、defender 贴脸补刀；
  // 无塔窗口期（RCL1-2/塔被打空）它是唯一主动防线。数量按威胁数缩放、maxCount 封顶；
  // 威胁清除后不补充，存量自然到期（minCount=0）。M11：小队威胁（≥2 武装或武装+治疗）
  // 升级响应 — 保底 2 只且优先级升 P0（插队所有经济孵化）。定位是清剿护航，不是救火
  // （救火归塔与集结避险）。
  //
  // 优化：有塔且有足够能量时，单 NPC 入侵者由塔独自处理即可 —
  // defender body 大孵化慢（满配 24 tick+），等孵出来仗都打完了，纯浪费能量。
  // 仅在以下情况孵化 defender：
  //   1) 无塔（RCL<3 或塔被摧毁）— defender 是唯一防线
  //   2) 小队威胁（≥2 武装或武装+治疗）— 塔可能被奶量压制，需 defender 补火力
  //   3) 塔能量不足（全部塔 < TOWER_ENERGY_COST=10）— 塔无法开火，defender 接管
  // 社区实践（screepspl.us）："a tower's effectiveness depends on the distance to
  // the target. Use towers to set up automatic defense of your room." —
  // 塔设计上就是自动防御，单 NPC 入侵者在其射程内会被秒杀。
  if (snapshot.threatCreeps.length > 0) {
    const defenderConfig = getRoleBounds("defender", home);
    const defenderPending = countPending(queue, "defender", home);
    const defenderTotal = (counts.defender ?? 0) + defenderPending;
    const squad = snapshot.squadThreat;
    // 有塔且有能量时，单入侵者不需要 defender（塔独自处理）。
    const hasTowers = snapshot.towers.length > 0;
    const towersHaveEnergy =
      hasTowers && snapshot.towers.some(t => t.store.getUsedCapacity(RESOURCE_ENERGY) >= 10);
    const towerSufficient = hasTowers && towersHaveEnergy && !squad;
    if (towerSufficient) {
      // 塔足以应对 — 不孵化 defender。跳过整个 defender 评估块。
    } else {
      const defenderTarget = squad
        ? Math.min(Math.max(2, snapshot.threatCreeps.length), defenderConfig.maxCount)
        : Math.min(snapshot.threatCreeps.length, defenderConfig.maxCount);
      const defenderPriority = squad ? 0 : 1;
      for (let i = defenderTotal; i < defenderTarget; i++) {
        const key = spawnKey("defender", home, i);
        if (!hasRequest(queue, key)) {
          requests.push(
            createRequest(
              "defender",
              home,
              i,
              key,
              defenderPriority,
              energyCapacity,
              roomCtx.energyAvailable,
              colonyState,
              snapshot.rcl,
              tick,
            ),
          );
        }
      }
    }
  }

  // P1：Harvester — 按实际占用分配到最少拥挤的 source；本地占用副本让同轮多次孵化
  // 看到前序分配。churn 熔断跳过评估；P0 worker 已早期 return，不受影响（生命线不冻结）。
  const harvesterConfig = getRoleBounds("harvester", home);
  const harvesterLiving = counts.harvester ?? 0;
  const harvesterTotal = harvesterLiving + pending.harvester;

  // storage 满仓时限采 — 目标降为 source 数（每 source 保底 1），不再补 minCount；
  // 满仓产出被 drop 浪费，省下能量给 upgrader/builder 消化库存。
  // Body 感知饱和封顶：source 再生 10/tick、5 个 WORK 即采空 → 每 source 矿工数 =
  // ceil(5/单体 WORK 数)，受 maxMinersPerSource 封顶。超出饱和线的头数无产出可采，
  // 纯浪费（tuned minCount 是头数思维，body 长大后不会自动缩）。
  const harvesterBody = estimatePlannedBody(
    "harvester",
    energyCapacity,
    roomCtx.energyAvailable,
    colonyState,
    snapshot.rcl,
  );
  const workPerHarvester = countBodyParts(harvesterBody, "work");
  const minersPerSource = Math.min(
    CONFIG.assignment.maxMinersPerSource,
    Math.ceil(CONFIG.economy.harvestWorkingParts / workPerHarvester),
  );
  const saturationTarget = snapshot.sources.length * minersPerSource;
  const harvesterTarget = storageNearFull
    ? Math.min(snapshot.sources.length, harvesterConfig.minCount)
    : Math.min(harvesterConfig.minCount, saturationTarget);
  if (harvesterTotal < harvesterTarget && !frozenRoles.has("harvester")) {
    // 专职口径占用映射（排除 worker 等流动角色）；循环内累加避免同轮重复分配同源。
    const localOccupancy = buildHarvesterOccupancy(creeps, queue, home);

    for (let i = harvesterTotal; i < harvesterTarget; i++) {
      const bestSource = pickLeastCrowdedSource(snapshot.sources, localOccupancy);
      const sourceId = bestSource?.id as Id<Source> | undefined;
      // 累加本地占用 — 确保下一只分配到不同 source。
      if (sourceId) {
        localOccupancy.set(sourceId as string, (localOccupancy.get(sourceId as string) ?? 0) + 1);
      }
      const key = spawnKey("harvester", home, i, sourceId as string | undefined);
      if (!hasRequest(queue, key)) {
        // 危机时 harvester 提为 P0：经济引擎优先于一切，尽快恢复采集。
        requests.push(
          createRequest(
            "harvester",
            home,
            1,
            key,
            inCrisis ? 0 : 1,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
            sourceId,
          ),
        );
      }
    }
  }

  // P1：Hauler — 仅在有 container/storage 时创建（无 WORK 不能自采）。能量驱动配额：
  // container 能量 >80% → +2（严重积压）、>40% → +1（正常压力）、<40% → 0（过剩不孵），
  // 跟随实际积压而非固定乘数，container 空时不白孵。
  //
  // RCL5+ Link 物流：source link 在线时 harvester 优先倒 link，container 几乎不填 →
  // container 贡献自然降 0（反馈 loop 正常）；能量瞬移到 storage link 后需 hauler 排空
  // （withdrawStorageLink）— 这是新物流任务，必须纳入需求信号。排空后需求归 0 →
  // minCount 地板兜底 → tuning-engine 观测空置（containerFillRatio 代理）降 minCount →
  // hauler 数自然减少。这就是「RCL5 后 link 参与物流，hauler 慢慢变少」的机制。
  const haulerConfig = getRoleBounds("hauler", home);
  const haulerTotal = (counts.hauler ?? 0) + pending.hauler;
  const hasLogistics = snapshot.containers.length > 0 || snapshot.storage !== undefined;
  let dynamicHaulerTarget = 0;
  let sourceBacklogSeen = false;
  if (hasLogistics) {
    // 接收端可达性闸门：有 storage 时它是无限 sink，container 堆积必为运力不足 → 加人正确；
    // 无 storage 且所有 sink（spawn/ext/tower/cc）均满时，堆积是消费瓶颈而非运力瓶颈 —
    // 加 hauler 只会满载 idle 当移动仓库（单边积压反馈的盲点），回落 minCount；
    // sink 开口后 fillTargets 重现，backlog 信号自动恢复 — 安全、自愈。
    const canDeliver = snapshot.storage !== undefined || snapshot.fillTargets.length > 0;
    // 1. Source container 积压信号（RCL1-4 主物流路径；仅可投放时才算运力不足）。
    //    剔除有 source link 的 container — link 化后容器满是背压症状
    //    （link 满倒不进 / storage link 未排空），不是「需更多 hauler」；真需求由下方
    //    storage link 信号处理。不剔除会致编制不降反升（W7N3/W7N4：满 2000 计 +2/+2
    //    而 4 只 hauler 已有空载在晃）。
    // link 覆盖判定与「源侧积压事实」都必须在 canDeliver 闸门之外算 —— 闸门会把这段整个跳过，
    // 而 sourceBacklog 恰恰要在闸门关闭时还有值（见下方注释）。
    const sourceWithLink = new Set<string>();
    for (const s of snapshot.sources) {
      const hasLink = snapshot.links.some(
        l =>
          l.pos.getRangeTo(s.pos) <= CONFIG.economy.link.anchorRange &&
          classifyLinkRole(
            l.pos,
            snapshot.sources.map(p => p.pos),
            snapshot.controller?.pos,
            snapshot.storage?.pos,
            CONFIG.economy.link.anchorRange,
            snapshot.spawns.map(p => p.pos),
          ) === "source",
      );
      if (hasLink) sourceWithLink.add(s.id);
    }
    const isLinkCovered = (c: (typeof snapshot.containers)[number]): boolean =>
      snapshot.sources.some(s => sourceWithLink.has(s.id) && c.pos.getRangeTo(s.pos) <= 1);
    const fillRatioOf = (c: (typeof snapshot.containers)[number]): number => {
      const capacity = c.store.getCapacity(RESOURCE_ENERGY) || 1;
      return c.store.getUsedCapacity(RESOURCE_ENERGY) / capacity;
    };
    /**
     * 源侧积压**事实**（与「加人」信号同阈值 0.4，但不受 canDeliver 影响）。
     *
     * 它唯一的用途是**否决销毁性的 hauler 回收**（spawn-manager 的 recyclePass 规则 3）。
     * 立案依据（线上实测 2026-09-30，W38S56 RCL3 无 storage）：`canDeliver` 会因为
     * 「核心池刚好满 (ea 550/550) 且没有 fillTargets」而关闭 ⇒ 目标塌回 minCount ⇒ keep 变小 ⇒
     * recyclePass 按 ttl 升序把**最年轻**的 hauler 回收掉。sink 一开又得重孵。
     * 实测代价：事件环 1225 拍内 25 次 `CreepDeath(hauler, natural=0)`，age 中位 202，
     * 死亡位置全部贴在 spawn(26,12) 邻格，且 `EnemyCleared=83330705` 之后仍在继续 ⇒ 不是战损，是自家人杀的。
     * ⚠️这个闸门对「孵化」是安全侧（不白孵），对「销毁」却不成立：**容器里压着 3×2000 能量时，
     * 不是「没活可干」，而是「活干不出去」** —— 吃掉运力只会让积压更久。
     */
    for (const c of snapshot.containers) {
      if (isLinkCovered(c)) continue;
      if (fillRatioOf(c) > 0.4) {
        sourceBacklogSeen = true;
        break;
      }
    }
    if (canDeliver) {
      for (const c of snapshot.containers) {
        if (isLinkCovered(c)) continue;
        const fillRatio = fillRatioOf(c);
        if (fillRatio > 0.8) dynamicHaulerTarget += 2;
        else if (fillRatio > 0.4) dynamicHaulerTarget += 1;
      }
    }
    // 2. Storage link 积压信号（RCL5+ link 网络最后一公里）：link-system 将 source link
    //    能量瞬移到 storage link，需 hauler 排空到 storage；无 storage 时不存在 storage link。
    if (snapshot.storage) {
      // 与布局分类同源：旧 range<=2 找不到距 3 格的 storage link（W8N3 实测），
      // 于是 hauler 编制从不感知 storage link 积压。
      const storageLink = findStorageLink(snapshot);
      if (storageLink) {
        // ②b 守卫：controller link 缺能时 storage link 被 distributor 用于灌升级链（非 source
        // 背压）且 withdrawStorageLink 挡住 hauler 不抽 — 满不代表需排空，不计入，避免过孵。
        const ctrl = snapshot.controller;
        const ctrlLink = ctrl
          ? snapshot.links.find(l => l.id !== storageLink.id && l.pos.getRangeTo(ctrl) <= 2)
          : undefined;
        // 只有 controller 真缺能（free ≥ 400）时才抑制 hauler 扩编；
        // 缺口 <400 属于正常补给窗口，storage link 的积压应计入运力需求。
        const feedingController =
          ctrlLink !== undefined &&
          ctrlLink.store.getFreeCapacity(RESOURCE_ENERGY) >=
            CONFIG.economy.link.controllerFeedSuppressFree;
        if (!feedingController) {
          const linkCap = storageLink.store.getCapacity(RESOURCE_ENERGY) || 1;
          const linkFillRatio = storageLink.store.getUsedCapacity(RESOURCE_ENERGY) / linkCap;
          if (linkFillRatio > 0.8) dynamicHaulerTarget += 2;
          else if (linkFillRatio > 0.4) dynamicHaulerTarget += 1;
        }
      }
    }
    // 运力归一化：积压档（+1/+2）按基准运力（referenceCarryCapacity=6C）折算头数 —
    // 大 body 折减、小 body 扩编，头数 × 单体运力 ≈ 恒定总运力，消除「配额不随 body 变」
    // 的浪费（大 body 时代多孵的每一头都是纯闲置）。
    if (dynamicHaulerTarget > 0) {
      const haulerBody = estimatePlannedBody(
        "hauler",
        energyCapacity,
        roomCtx.energyAvailable,
        colonyState,
        snapshot.rcl,
      );
      const carryPerHauler = countBodyParts(haulerBody, "carry") * 50;
      dynamicHaulerTarget = Math.ceil(
        (dynamicHaulerTarget * CONFIG.economy.referenceCarryCapacity) / carryPerHauler,
      );
    }
    // 至少 minCount（保证基本物流不断），至多 maxCount。
    dynamicHaulerTarget = Math.min(
      haulerConfig.maxCount,
      Math.max(haulerConfig.minCount, dynamicHaulerTarget),
    );
    // 物流端弹性：价格信号缩放（充裕时满编、紧缺时保留 50% 保命运力）。
    dynamicHaulerTarget = Math.max(1, Math.round(dynamicHaulerTarget * logisticsFactor));

    // TD-015：economyPressure>0.6 时线性衰减（1.0 缩至 minCount），物流端平滑感知压力，
    // 而非 inCrisis 二值开关突砍。
    const haulerPressure = roomCtx.economyPressure;
    if (haulerPressure > 0.6) {
      dynamicHaulerTarget = Math.max(
        haulerConfig.minCount,
        Math.round(dynamicHaulerTarget * (1 - (haulerPressure - 0.6) / 0.4)),
      );
    }
  }
  // 能量危机收缩（仅偿付危机适用）：缩到 minCount，只保留搬能量回 spawn 供孵化的最小力量，
  // 避免孵出无能量可搬的空闲头白耗能量。方案 C 例外：流动性危机（liquidityScore 主导、
  // 能量冻在 container）时 hauler 是解药，必须满量孵化搬空积压、打破「spawn 破产」死锁 —
  // 收缩会让死锁永久化（W37S58 根因之一）。
  const liquidityScore = roomCtx.liquidityScore ?? 0;
  const drainScore = roomCtx.drainScore ?? 0;
  const liquidityDriven = liquidityScore >= 40 && liquidityScore >= drainScore;
  haulerTarget = strategicEnergyStress
    ? Math.min(dynamicHaulerTarget, haulerConfig.minCount)
    : inCrisis && !liquidityDriven
      ? Math.min(dynamicHaulerTarget, haulerConfig.minCount)
      : dynamicHaulerTarget;
  // tuning pending 期间收敛到合同目标（上调扩编/下调缩编），让 isContractMet 可满足；
  // 危机/战略储备收缩优先级更高 — 合同延后到危机解除后验证。
  if (
    !strategicEnergyStress &&
    !(inCrisis && !liquidityDriven) &&
    roomCtx.haulerPendingTarget !== undefined
  ) {
    haulerTarget = roomCtx.haulerPendingTarget;
  }
  if (haulerTotal < haulerTarget && hasLogistics) {
    for (let i = haulerTotal; i < haulerTarget; i++) {
      const key = spawnKey("hauler", home, i);
      if (!hasRequest(queue, key)) {
        requests.push(
          createRequest(
            "hauler",
            home,
            i,
            key,
            1,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
          ),
        );
      }
    }
  }

  // P1：Link Keeper — storage/spawn Link 的固定双向转运。几何不合格时不孵，
  // hauler/distributor 继续走原回退；同岗位只保留一只，临死提前补位。
  const spawnLink = findSpawnLinkAnchor(snapshot);
  const keeperPosts: {
    post: "storage" | "spawn";
    index: number;
    link: StructureLink | undefined;
    anchor: { pos: RoomPosition } | undefined;
  }[] = [
    {
      post: "storage",
      index: 0,
      link: findStorageLink(snapshot),
      anchor: snapshot.storage,
    },
    {
      post: "spawn",
      index: 1,
      link: spawnLink?.link,
      anchor: spawnLink?.anchor,
    },
  ];
  for (const job of keeperPosts) {
    if (!job.link || !job.anchor || job.link.pos.getRangeTo(job.anchor.pos) > 2) continue;
    if (!findLinkKeeperStand(snapshot, job.link, job.anchor)) continue;
    if (job.post === "storage" && snapshot.rcl < 5) continue;
    if (job.post === "spawn" && snapshot.rcl < 8) continue;
    if (colonyState !== "normal" && colonyState !== "recovery") continue;
    const healthy = creeps.filter(
      c =>
        c.role === "linkKeeper" &&
        c.linkKeeperPost === job.post &&
        (c.ticksToLive ?? 0) >= CONFIG.spawn.keeperReplaceHorizon,
    ).length;
    const hatching = spawning.filter(
      s => s.role === "linkKeeper" && s.linkKeeperPost === job.post,
    ).length;
    const queued = queue.filter(
      r => r.role === "linkKeeper" && r.memory.linkKeeperPost === job.post,
    ).length;
    if (healthy + hatching + queued > 0) continue;
    const key = spawnKey("linkKeeper", home, job.index);
    if (hasRequest(queue, key)) continue;
    const request = createRequest(
      "linkKeeper",
      home,
      job.index,
      key,
      1,
      energyCapacity,
      roomCtx.energyAvailable,
      colonyState,
      snapshot.rcl,
      tick,
    );
    request.memory.linkKeeperPost = job.post;
    requests.push(request);
  }

  // P1：Distributor — 仅在有 storage 时创建（RCL4+）：storage→sink 分发
  // （spawn/extension/tower/lab）。与 hauler 职责分离：hauler 收集（源→storage）、
  // distributor 分发（storage→sink）；无 storage 时 hauler 直接 container→sink 直送。
  // 数量基于 fillTarget 需求量。
  const distConfig = getRoleBounds("distributor", home);
  // 2026-11-08：distributor 也做平滑补员 —— 4 只同批死亡会把 ext 现金池打回 300，
  // 补员又因现金池低而卡住（实测 4 只 → 1 只 → ext 324）。临死的提前计为缺口。
  const distHealthy =
    creeps.filter(
      c =>
        c.role === "distributor" &&
        c.home === home &&
        (c.ticksToLive ?? 0) >= CONFIG.spawn.upgraderReplaceHorizon,
    ).length + spawning.filter(s => s.role === "distributor" && s.home === home).length;
  const distTotal = distHealthy + pending.distributor;
  const hasStorage = snapshot.storage !== undefined;
  let distTarget = 0;
  if (hasStorage) {
    // fillTarget 数按单体运力折算头数：每 150 运力承接 1 个（6C=300 → 2 个/头、
    // 16C=800 → 5 个/头，大 body 自动减员）。D-3：编制信号与服务范围同口径 —
    // tier≥1（storage<full 50k）时 distributor 拒服 tower（水位节流），tower 就不得计入
    // 需求信号，否则「按含 tower 缺口扩编 → 扩出的编制不服务 tower」信号虚高一档、
    // 尖峰期多孵的每一头都是常驻浪费。
    const storageEnergy = snapshot.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
    const servesTowerFully = storageEnergy >= CONFIG.economy.distributorTiers.full;
    const towerAmmoFloor = CONFIG.economy.distributorTiers.towerAmmoFloor;
    // SN-1 连带：非 full 档编制信号排除 controller container — 容量 2000 几乎恒有空位，
    // 计入会恒定抬高需求信号（cc 由既有编制顺路服务）。tower 与服务范围同口径：
    // full 档全量计入；战备线档（≥low）只计低于弹药地板的塔 — 信号瞬态，不常驻虚高。
    const fillCount = servesTowerFully
      ? snapshot.fillTargets.length
      : snapshot.fillTargets.filter(t => {
          if (t.structureType === STRUCTURE_SPAWN || t.structureType === STRUCTURE_EXTENSION)
            return true;
          return (
            t.structureType === STRUCTURE_TOWER &&
            storageEnergy >= CONFIG.economy.distributorTiers.low &&
            t.store.getUsedCapacity(RESOURCE_ENERGY) < towerAmmoFloor
          );
        }).length;
    const distBody = estimatePlannedBody(
      "distributor",
      energyCapacity,
      roomCtx.energyAvailable,
      colonyState,
      snapshot.rcl,
    );
    const fillPerDistributor = Math.max(
      2,
      Math.floor((countBodyParts(distBody, "carry") * 50) / 150),
    );
    // Phase D：factory 回收也是分发工作量 —— 折算成等效 fill 目标并入编制信号。
    const reclaimBacklog = roomCtx.factoryReclaimBacklog ?? 0;
    const effectiveFillCount = fillCount + reclaimBacklog;
    distTarget = Math.min(
      distConfig.maxCount,
      Math.max(distConfig.minCount, Math.ceil(effectiveFillCount / fillPerDistributor)),
    );
    // 物流端弹性：价格信号缩放。富 storage（≥50K）时 pump 是升级/孵化的命脉，
    // 价格=0 把 4 只砍成 2 只会让 core/upgrade 车道互相抢人（Phase 2 实盘 W8N3）。
    const distFactor = storageEnergy >= CONFIG.economy.distributorTiers.full ? 1 : logisticsFactor;
    distTarget = Math.max(1, Math.round(distTarget * distFactor));
    // 高耗远距 sink 排空反馈（镜像 hauler 积压反馈，方向相反）：fillCount 把 cc 当
    // 「1 个待填结构」，但 cc 是高抽取率 sink（upgrader 连续抽）且常远离 storage，
    // 缺的是并行运力而非「多算 1 个目标」（大 body 的 fillPerDistributor 会稀释）。
    // 无 controller link 时 cc 见底 = 供能不足 → 按 hauler 同款 +1/+2 档补头数；有 link
    // 由 link 供能不补。只在 storage ≥ sustained（养得起升级）时补，crisis/pressure 下方裁剪。
    if (
      snapshot.controllerContainer !== undefined &&
      snapshot.controller?.my === true &&
      storageEnergy >= CONFIG.economy.distributorTiers.sustained
    ) {
      // 判据用「link 在场且有能量」而非仅在场：link 网络未通（持续空）时 distributor
      // 必须接管 cc 供能，否则 upgrader 半饿（link 在场却没通）。
      const controllerLinkServing = snapshot.links.some(
        l =>
          snapshot.controller != null &&
          l.pos.getRangeTo(snapshot.controller) <= 2 &&
          l.store.getUsedCapacity(RESOURCE_ENERGY) > 0,
      );
      if (!controllerLinkServing) {
        const ccCap = snapshot.controllerContainer.store.getCapacity(RESOURCE_ENERGY) || 1;
        const ccFill = snapshot.controllerContainer.store.getUsedCapacity(RESOURCE_ENERGY) / ccCap;
        // fill 低 = 被抽干 = 运力不足；不做运力归一化 —— 远距 sink 要并行头数而非大 body。
        if (ccFill < 0.2) distTarget += 2;
        else if (ccFill < 0.5) distTarget += 1;
        distTarget = Math.min(distConfig.maxCount, distTarget);
      }
    }
    // TD-015：economyPressure 梯度衰减 — 与 hauler 同公式，pressure > 0.6 时线性降低 distributor 配额。
    const distPressure = roomCtx.economyPressure;
    if (distPressure > 0.6) {
      distTarget = Math.max(
        distConfig.minCount,
        Math.round(distTarget * (1 - (distPressure - 0.6) / 0.4)),
      );
    }
    // 危机时收缩到 minCount。
    if (inCrisis) distTarget = Math.min(distTarget, distConfig.minCount);

    // 升编趋势确认：孵化瞬间抽干 spawn/extension 的 fillTargets 尖峰是日常工作信号
    // 而非缺员（在途编制一两趟即补满）。扩编（超现有编制且超 minCount 地板）须等需求
    // 持续 distributorScaleUpDelay tick 才放行；补 minCount 与缩编即时生效。
    // 不确认的后果：50 tick 尖峰换来活 1500 tick 的常驻编制（与 builderPressureState
    // 同为 Memory 短 key 迟滞先例）。prev→next 显式传递，domain 不直读写 Memory。
    let nextDistScaleUpSince = roomCtx.prevHysteresis?.distScaleUpSince;
    if (distTarget > distTotal && distTarget > distConfig.minCount) {
      const since = nextDistScaleUpSince;
      if (since === undefined) {
        // 需求首现 — 记录起点，本轮压回地板（现有编制或 minCount 的较大者）。
        nextDistScaleUpSince = tick;
        distTarget = Math.min(distTarget, Math.max(distTotal, distConfig.minCount));
      } else if (tick - since < CONFIG.spawn.distributorScaleUpDelay) {
        // 确认窗口未满 — 继续压回地板。
        distTarget = Math.min(distTarget, Math.max(distTotal, distConfig.minCount));
      }
      // 窗口已满 → 需求真实持续，放行扩编（distTarget 保持折算值）。
    } else if (nextDistScaleUpSince !== undefined) {
      // 需求回落或编制已满足 — 尖峰未获确认，重置计时器。
      nextDistScaleUpSince = undefined;
    }
    // 缓存到外层 nextHysteresis（与 builder 状态合并）。
    nextHysteresis.distScaleUpSince = nextDistScaleUpSince;
  }
  if (strategicEnergyStress) {
    distTarget = Math.min(distTarget, distConfig.minCount);
  }
  if (distTotal < distTarget && hasStorage) {
    for (let i = distTotal; i < distTarget; i++) {
      const key = spawnKey("distributor", home, i);
      if (!hasRequest(queue, key)) {
        requests.push(
          createRequest(
            "distributor",
            home,
            i,
            key,
            1,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
          ),
        );
      }
    }
  }

  // P1.5：Porter 粮道员 — storage 落成（E2+）常驻 1：storage→cc/ctrlLink 长途单向补给。
  // 职责划转（2026-11-29）：cc 供能原由 distributor 跨区跑长途，运力错配且形成 storage
  // 双向接触；porter 是读侧专岗（storage 只读 → cc/ctrlLink 只写）。
  // 应急 +1：station 抽干（fill < 20%）说明单只运力不足（长途 21 格往返 + upgrader 高抽取）。
  // link 网络接管主运量后 station 常满 → 常驻 1 退化为备援巡岗，不撤编（单向律读侧专岗）。
  const porterConfig = getRoleBounds("porter", home);
  const porterStation =
    snapshot.controllerContainer ??
    snapshot.links.find(
      l =>
        snapshot.controller !== null &&
        snapshot.controller !== undefined &&
        l.pos.getRangeTo(snapshot.controller!) <= 2,
    );
  if (snapshot.storage !== undefined && porterStation !== undefined) {
    const porterTotal = (counts.porter ?? 0) + pending.porter;
    const stationFill =
      porterStation.store.getUsedCapacity(RESOURCE_ENERGY) /
      Math.max(1, porterStation.store.getCapacity(RESOURCE_ENERGY));
    const porterTarget =
      stationFill < 0.2 ? Math.min(porterConfig.maxCount, 2) : Math.max(porterConfig.minCount, 1);
    if (porterTotal < porterTarget) {
      for (let i = porterTotal; i < porterTarget; i++) {
        const key = spawnKey("porter", home, i);
        if (!hasRequest(queue, key)) {
          requests.push(
            createRequest(
              "porter",
              home,
              i,
              key,
              1,
              energyCapacity,
              roomCtx.energyAvailable,
              colonyState,
              snapshot.rcl,
              tick,
            ),
          );
        }
      }
    }
  }

  // P2：Mineral Miner — RCL6+ 且 extractor 就位、mineral 未采空、有 terminal/storage 容纳
  // 时孵 1 个专职矿工（工业链第一环 extractor→container→hauler）。采空后不再孵
  // （minCount=0，存量老死不补，替换门禁 3 天然阻止）。normal 全量 / recovery 保底
  // （矿物收入不耗能量，是脱困路径）；bootstrap 不开（保命孵化优先）。
  const mineral = snapshot.minerals[0];
  if (
    roomCtx.homeMiningActive !== false &&
    !labLatchClosed &&
    !strategicEnergyStress &&
    (colonyState === "normal" || colonyState === "recovery") &&
    snapshot.rcl >= 6 &&
    snapshot.extractor !== undefined &&
    mineral !== undefined &&
    mineral.mineralAmount > 0 &&
    (snapshot.terminal !== undefined || hasStorage)
  ) {
    const minerConfig = getRoleBounds("mineralMiner", home);
    const minerTotal = (counts.mineralMiner ?? 0) + countPending(queue, "mineralMiner", home);
    for (let i = minerTotal; i < minerConfig.maxCount; i++) {
      const key = spawnKey("mineralMiner", home, i);
      if (!hasRequest(queue, key)) {
        requests.push(
          createRequest(
            "mineralMiner",
            home,
            i,
            key,
            2,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
          ),
        );
      }
    }
  }

  // P2：Lab Tender — 化合物 storage/terminal → lab 的专职搬运（反应链最后一公里）。
  // 必要性是实测出来的，不是设计偏好：线上 terminal 里 X=600/GH2O=300 到位、需求表每拍
  // 新鲜（loads=4），而 10 座 lab 的 mineralType 连续数小时全空 —— 因为取料相在两个
  // 现有角色上都结构性不可达（distributor 的背包被孵化能量常驻占用；hauler 的 work 态
  // 要求满载，见 roles/lab-tender.ts 头注）。补一个只干这件事的角色，而不是把化合物
  // 提到孵化能量之前 —— 后者会让工业压过生存侧不变量。
  // 门禁：RCL6+（有 lab 才有意义）且 lab ≥ 3（能组成三元组）且有 terminal（买入化合物落点）；
  // maxCount=1，无料可搬时它 park，成本是一个 4C4M 身子 + <0.1 CPU/tick。
  // bootstrap 与 recovery 不开：保命孵化优先，工业是投资不是救生索。
  // 无“可反应”条件时（<2 个带矿物 lab）不补孵 labTender —— 现场 2 只全 idle，
  // 4C4M 身子 + 维持纯属浪费；实验室能工作时再放开。
  // 修正：旧判据在「实验室初始全空」时恒假，而把矿搬进 lab 的正是 labTender
  // ⇒ 结构性自锁（W8N3 实测：6 座 lab 连续数小时全空、terminal 里 O/X/H 一直躺着）。
  // 现改为「有反应计划或有搬运需求表」即放行 —— 空 lab 也能孵出第一个搬运工；
  // 无任何工业需求时仍不补孵，保留上述成本约束。
  const labWorkPossible =
    roomCtx.labSupplyNeeded === true || snapshot.labs.filter(l => l.mineralAmount > 0).length >= 2;
  if (
    !labLatchClosed &&
    !strategicEnergyStress &&
    colonyState === "normal" &&
    snapshot.rcl >= 6 &&
    snapshot.labs.length >= 3 &&
    snapshot.terminal !== undefined &&
    labWorkPossible
  ) {
    const tenderConfig = getRoleBounds("labTender", home);
    const tenderTotal = (counts.labTender ?? 0) + countPending(queue, "labTender", home);
    for (let i = tenderTotal; i < tenderConfig.maxCount; i++) {
      const key = spawnKey("labTender", home, i);
      if (!hasRequest(queue, key)) {
        requests.push(
          createRequest(
            "labTender",
            home,
            i,
            key,
            2,
            energyCapacity,
            roomCtx.energyAvailable,
            colonyState,
            snapshot.rcl,
            tick,
          ),
        );
      }
    }
  }

  // P2：Upgrader — 仅 normal；有降级风险时 recovery/bootstrap 也允许（P1 优先级）。
  const hasDowngradeRisk = roomCtx.controllerDowngradeRisk;
  // RCL8 满级：关闭 GCL 升级时停孵/停替换（存量由角色 gate 停烧、老死不补）；
  // 开启 gclUpgrade 后继续孵化 —— RCL8 的 upgrade 能量计入 GCL 进度，
  // 编制由下方 RCL8 的 maxWorkParts(15) 折算上限（15W body → 1 只，恰好顶满引擎）。
  const rcl8NoUpgrade =
    snapshot.rcl >= 8 && !hasDowngradeRisk && !CONFIG.economy.upgrade.gclUpgrade;
  // 早期房（无 storage）**不因相位抖进 crisis/recovery 就失去整条升级道**。
  // 理由不是"它更需要升级"这种偏好，而是这条闸对它**测的不是它声称测的东西**：
  // recovery 的语义是"保库存"，而无 storage 的房没有库存可保 —— 它的 reserve 负值
  // 恰恰是"正在建设自己"。于是相位机每在 minBandTicks(=100) 的带上抖一次，就把这房
  // **唯一的消费出口**掐掉，顺带阻止满寿 upgrader 的替换。
  // 线上实证：幼房 W38S56 的 ColonyStateChange 以 `normal↔recovery` 每 50~400 拍横跳
  //（编码 2=normal/1=recovery），同时容器与 controller container 能量在涨、`ea` 顶满、
  // 建造+升级消费归零 —— 掐的就是这条道。
  // 真正的缺能保护不在这儿：下面的 `!hasStorage` 压力阶梯（pressure>0.7 ⇒ target 0）与
  // spawn 侧 body 降级才是连续的、按实际能量说话的那把闸。
  const earlyRoom = snapshot.storage === undefined;
  // 帝国失血期（gateNetFlow 和为负）不补孵 upgrader —— 角色闸会把它 idle，
  // 补出来只会白付孵化与维持；降级风险/无 storage 早房仍豁免。RCL8 另由 rcl8NoUpgrade 关。
  // cpuAllowsUpgrade 是“扩张推进态才停升级”信号，不能外溢到非扩张房。
  // 线上 W39S55：storage 建成后 earlyRoom=false，CPU tight 让 allowUpgrader 恒假，
  // 房间 258K storage、0 upgrader、controller 冻结。非 expansionPush 房继续按水位升级。
  // 满仓时 CPU 门必须让位——storage 已无处可放，停升级只会把盈余白扔掉；
  // 升级器本来就已经存活（CPU 花在角色上），让它们工作只增加动作开销。
  const cpuAllowsThisRoomUpgrade =
    !expansionPush || cpuAllowsUpgrade || roomCtx.storageNearFull === true;
  // Phase 1：与 `upgrader.ts` 的 richStorage 同一把尺。
  // 帝国净流闸在 storage 富余房会结构性关死升级（W8N3 878K、W7N2 999K 都曾 0 upgrader）；
  // storage ≥ sprintStorage 时升级是把库存换 RCL 复利，不应被帝国净流和挡住。
  // 闩锁由 room-state 单写者每拍注入（storage 存在必定义）——原始水位回退层
  // 在单写者后不可达，删除（M3a 等价化简）。
  const richStorageForUpgrade = roomCtx.upgradeActive;
  const allowUpgrader =
    (colonyState === "normal" || hasDowngradeRisk || earlyRoom) &&
    !rcl8NoUpgrade &&
    (!strategicEnergyStress || hasDowngradeRisk) &&
    (cpuAllowsThisRoomUpgrade || hasDowngradeRisk || earlyRoom) &&
    (richStorageForUpgrade ||
      hasDowngradeRisk ||
      earlyRoom ||
      // 闩锁显式关闭时连净流闸也不放行：低储期只允许保级路径，先让 storage 回血。
      (!upgradeLatchClosed &&
        upgradeBrakeAllows(
          empireGateSum,
          upgradeBrakeFloor(expansionPush, CONFIG.economy.upgradeReserveNetFlow),
          upgradeBrake,
        )));

  // 本 tick 需求阶梯对 upgrader **实际生效的结构钳位**（undefined = 该分支直接用 maxCount）。
  // 存在的理由：调优器只看"在场数 ≥ 当前上限"就提 upgrader.maxCount ↑，而很多分支根本不用 maxCount
  // （冲刺非满仓只到 2、维持与低水位只到 1、无站桩 container 只到 minCount）⇒ 那些 ↑ 按构造落不了地，
  // 验证时人口合同的 `roleCount >= pre+1` 必假 ⇒ 每 ~3×verifyDelay 被撤一次。
  // 报"事实"而不是让调优器复算这套分支，是为了不让同一个谓词活两处（折叠错误的教训）。
  // ⚠️RCL8 满级不在这张表里：那时 `rcl8NoUpgrade` 把整条阶梯关掉（target 恒 0）、钳位留空 ⇒ 读作"放行"，
  // 但那时也不会有 upgrader 在场，提案侧的"编制已满"条件自己就把它拦下了 —— 两道条件叠出来的覆盖面，
  // 别误以为钳位是唯一那道闸。
  let upgraderClamp: number | undefined;

  if (allowUpgrader && !frozenRoles.has("upgrader")) {
    const upgraderConfig = getRoleBounds("upgrader", home);
    // 平滑补员 — 只把「健康窗口内」的 upgrader 计入编制。临死者（ttl <
    // upgraderReplaceHorizon）提前计为缺口，新替补在旧个体死亡前孵化/通勤到位，
    // 避免同批死亡后 129 拍孵化 + 30 格通勤造成的升级断档（线上实测 0→45→0 波动）。
    const upgraderHealthy =
      creeps.filter(
        c =>
          c.role === "upgrader" &&
          c.home === home &&
          (c.ticksToLive ?? 0) >= CONFIG.spawn.upgraderReplaceHorizon,
      ).length + spawning.filter(s => s.role === "upgrader" && s.home === home).length;
    const upgraderTotal = upgraderHealthy + pending.upgrader;

    // 升级功率由「storage 水位 + 大 body WORK 数」驱动，替代固定小 body 数量梯度 —
    // 盈余能量优先灌 controller（RCL 是复利）；15W 大 body 站桩 1 只即跑满 ≈15/tick，
    // creep 数更少、CPU 更省。
    const stationUpgradeOnline = snapshot.controllerContainer !== undefined;
    const ctrl = snapshot.controller;
    const crisisNeedsGuard =
      inCrisis &&
      ctrl !== undefined &&
      ctrl.ticksToDowngrade < CONFIG.economy.crisis.downgradeGuard;

    const pressure = roomCtx.economyPressure;
    const upgradeCfg = CONFIG.economy.upgrade;
    const hasStorage = snapshot.storage !== undefined;
    const storageEnergy = hasStorage ? snapshot.storage!.store.getUsedCapacity(RESOURCE_ENERGY) : 0;

    // 议程 rcl-push 时冲刺门槛放宽一档（sustained 水位即可冲刺、压力容忍至 0.4）—
    // 议程是帝国主动目标，允许比被动水位反应更进取；门禁仍由既有 pressure/水位逻辑兜底。
    const agendaPush = roomCtx.agendaInitiative === "rcl-push";
    const sprintStorageGate = agendaPush
      ? CONFIG.economy.waterlines.sustainedStorage
      : CONFIG.economy.waterlines.sprintStorage;
    const sprintPressureGate = agendaPush ? 0.4 : 0.3;

    // Body 分阶：upgrader body 不是越大越好 — 升级阶段决定 body 大小。
    // 冲刺（storage ≥ sprintGate + pressure 低）：用满配 body（RCL7 可 40W），烧库换 RCL 复利。
    // 维持（storage ≥ sustained）：用 15W body（minCapacity=1650），RCL8 恰好顶满引擎 15/tick、
    //   RCL<8 也平衡效率（15/tick ≈ 盈余全喂 controller）。
    // 保级/低水位（storage < sustained）：用 8W body，最小够保级的 body，不抽干 storage。
    //   降级风险时 demand 拉满 maxCount，用数量补偿小 body 的低升速。
    //   门槛取该模板的**真实成本 1000**（[8W,2C,2M]），不是早先的 950 —— 该档后来为修
    //   占空比加了第二个 CARRY，成本从 950 升到 1000，而这里的数字没跟上，于是
    //   `energyCapacity ≥ 950` 的房被 minCapacity=1000 挡住，低水位实际拿到 [4W,1C,1M]，
    //   升速只有设计值一半。这类「手抄的档位下限」正是数字归巢要防的形状。
    // 无 storage（RCL1-3）：用满配 body（早期猛冲，能量不升级也浪费）。
    const isSprintPhase =
      (hasStorage && storageEnergy >= sprintStorageGate && pressure <= sprintPressureGate) ||
      !hasStorage;
    const isSustainedPhase =
      hasStorage && storageEnergy >= CONFIG.economy.waterlines.sustainedStorage;
    // 档位常量必须被本房的物理容量封顶：1650 这档模板自己的注释是「RCL5(1800) 起可孵」，
    // 而 RCL4 幼房 cap=1300（extension 还没建起来）——按 1650 出 body 就是造一把孵不出来的钥匙：
    // 线上实测队列里 `upgrader:W38S56:0` 18 件/cost 1650 恒 `budget` 拒（1022 拍 +441），
    // controller.progress 冻结 2,473 拍。收口成 min 只会降档不会升档，水位/压力门槛一个没动。
    const bodyEnergyCap = Math.min(
      snapshot.rcl >= 8 || !isSprintPhase ? (isSustainedPhase ? 1650 : 1000) : energyCapacity,
      energyCapacity,
    );
    const workPerBody =
      selectBody("upgrader", bodyEnergyCap, { rcl: snapshot.rcl }).filter(p => p === "work")
        .length || 1;

    let upgraderTarget: number;
    if (hasDowngradeRisk || crisisNeedsGuard) {
      // 保级紧急：拉满（自采也要保级）。
      upgraderTarget = upgraderConfig.maxCount;
      upgraderClamp = undefined; // 保级档直接用 maxCount ⇒ 抬上限可绑定
    } else if (!stationUpgradeOnline) {
      // 无 controller container：多 upgrader 长途自采，通勤浪费抵消数量优势，保持 minCount。
      upgraderTarget = pressure <= 0.7 ? upgraderConfig.minCount : 0;
      upgraderClamp = upgraderConfig.minCount;
    } else if (hasStorage && storageEnergy >= sprintStorageGate && pressure <= sprintPressureGate) {
      // 冲刺：库存充足且经济健康，烧库存换 RCL 复利（3 个满 body 站桩）；
      // storage 满仓时拉满 maxCount — 盈余必须被消化，否则在源头被浪费。
      // 非满仓封顶 2 → 3。W8N3 实测 CPU 9.8/100、storage 819k，2×40W 的
      // 实际吞吐仅 ~45 progress/tick（理论 80），加一只可再提 ~50%，且 CPU 仍有余量。
      upgraderTarget = storageNearFull
        ? upgraderConfig.maxCount
        : Math.min(upgraderConfig.maxCount, 3);
      // ⚠️这一行就是现场病灶：非满仓时需求封顶在 3，`maxCount` 里超出 3 的那部分是惰性的。
      upgraderClamp = storageNearFull ? undefined : 3;
    } else if (hasStorage && storageEnergy >= CONFIG.economy.waterlines.sustainedStorage) {
      // 维持：1 个大 body 站桩 ≈ 15/tick，盈余全喂 controller。
      upgraderTarget = 1;
      upgraderClamp = 1;
    } else if (!hasStorage) {
      // RCL1-3 早期猛冲（无 storage，能量不升级也是浪费）：pressure 0–0.3 满目标、
      // 0.3–0.7 线性缩到 minCount、0.7–1.0 缩到 0。
      const fullTarget = stationUpgradeOnline ? upgraderConfig.maxCount : upgraderConfig.minCount;
      // 压力斜坡是"缩"不是"结构上限"⇒ 结构上限仍是 fullTarget。
      upgraderClamp = stationUpgradeOnline ? undefined : upgraderConfig.minCount;
      if (pressure <= 0.3) {
        upgraderTarget = fullTarget;
      } else if (pressure <= 0.7) {
        const t = (pressure - 0.3) / 0.4;
        upgraderTarget = Math.round(fullTarget + t * (upgraderConfig.minCount - fullTarget));
      } else {
        const t = (pressure - 0.7) / 0.3;
        upgraderTarget = Math.round(upgraderConfig.minCount * (1 - t));
      }
    } else {
      // storage 低水位（< sustained）：最多 1 个大 body，pressure 高则停升级攒库存。
      upgraderTarget = pressure <= 0.5 ? 1 : 0;
      upgraderClamp = 1;
    }

    // 消费端弹性：价格信号缩放 upgrader 编制（保级/冲刺不受影响）。
    // ⚠️早期房（无 storage）**不套这把闸**。下面那段 `!hasStorage` 豁免的本意是
    //   "早期房不因 economyPressure 失去整条升级道"，但它只把结果兜到 minCount=1 ——
    //   弹性仍会把 pressure 阶梯算出的 3 先砍成 1，等于把要保住的那条道又收走。
    //   根因与 builder 同一条：`price = 0.5 + netFlow/(income×0.3)×0.5`，价格的分子就是净流；
    //   早期房支出以"建/升级自己"为主，缩编制压低支出、再压低读数，形成自锁。
    //   仍保留的压力阶梯（0.3/0.7 分段）、WORK 限速与保级覆盖不受影响。
    if (hasStorage && !hasDowngradeRisk && !crisisNeedsGuard) {
      // 富 storage 不吃价格弹性：W7N2 energyPrice=0 曾把 target 乘成 0。
      const consumptionFactor = richStorageForUpgrade ? 1 : demandFactor;
      upgraderTarget = Math.round(upgraderTarget * consumptionFactor);
    }

    // Phase 2：按可持续供给封顶 upgrader 数量。
    // 例：W8N3 feed≈65 e/t、workPerBody=40 ⇒ cap=1；3 只 40W 只会空转。
    if (
      hasStorage &&
      !hasDowngradeRisk &&
      !crisisNeedsGuard &&
      roomCtx.upgradeFeedCap !== undefined
    ) {
      // floor：feed 37 e/t、workPerBody 30 ⇒ 只留 1 只。多只 upgrader 只是把
      // 同一股供给切成两半（总 progress 不变），但多出的空仓个体会来回 acquire/idle。
      const feedCap = Math.max(1, Math.floor(roomCtx.upgradeFeedCap / Math.max(1, workPerBody)));
      upgraderTarget = Math.min(upgraderTarget, feedCap);
      upgraderClamp = Math.min(upgraderClamp ?? feedCap, feedCap);
    }

    // 无 storage 的房（storage 要 RCL4，所以这覆盖的全部是早期房）不因 economyPressure 失去整条升级道。
    // 早期房的 pressure 测的就是"它在建自己"的支出 —— 现场 W38S56：容器满能 4000、spawn 只剩 97、
    // 三个工地在施，于是按定义它永远"很穷"。而上 RCL3 才能落布局里那一格 tower
    // （compact-core-v2 `core.tower.01` 门在 rcl3），归零升级 ⇒ "建房显得穷 ⇒ 不许升级 ⇒
    // 永远没有防御" 的自耗回路。这与本文件对 RCL1-3 既有的判断一致（"能量不升级也浪费"）。
    // 有 storage 的成熟房不动：那里 pressure 保护的是攒下来的库存，是另一种取舍。
    if (!hasStorage) {
      upgraderTarget = Math.max(upgraderTarget, upgraderConfig.minCount);
    }

    // WORK 部件限速：仅 RCL8 时生效（引擎硬限制 15 energy/tick）。
    // RCL<8 时无引擎上限——解除自限速策略，body 随容量放大（RCL7 可孵 40W body），
    // upgrader 数量由 storage 水位 + economyPressure 驱动的 demand 逻辑自然调节。
    // RCL8 时按 body WORK 数折算 creep 上限（15W → 1 个恰好顶满引擎 15/tick）。
    if (snapshot.rcl >= 8) {
      const maxWorkParts = upgradeCfg.maxWorkParts ?? upgradeCfg.rcl8MaxWorkParts;
      const maxCountByWork = Math.max(1, Math.floor(maxWorkParts / workPerBody));
      upgraderTarget = Math.min(upgraderTarget, maxCountByWork);
      // WORK 限速也是真实生效的结构钳位，必须写进 clamp ——
      // 否则调优器会把 target 压在 1 误读成「阶梯封顶 3」，抬 maxCount 永远落不了地。
      upgraderClamp = Math.min(upgraderClamp ?? maxCountByWork, maxCountByWork);
    }
    // 保级覆盖：控制器快降级时至少保留 minCount。
    if (crisisNeedsGuard || hasDowngradeRisk) {
      upgraderTarget = Math.max(upgraderTarget, upgraderConfig.minCount);
    }

    if (upgraderTotal < upgraderTarget) {
      // 降级风险时提升为 P1 优先级，确保快速保级。
      const upgraderPriority: 0 | 1 | 2 | 3 | 4 = hasDowngradeRisk ? 1 : 2;
      for (let i = upgraderTotal; i < upgraderTarget; i++) {
        const key = spawnKey("upgrader", home, i);
        if (!hasRequest(queue, key)) {
          requests.push(
            createRequest(
              "upgrader",
              home,
              i,
              key,
              upgraderPriority,
              bodyEnergyCap,
              roomCtx.energyAvailable,
              colonyState,
              snapshot.rcl,
              tick,
            ),
          );
        }
      }
    }
  }

  // P2：Builder — 独立于 upgrader 门禁：recovery 时是生存角色必须允许 spawn；bootstrap 不孵。
  // 动态数量：每活跃 site 配 1 个 builder，上限受经济承载力约束。
  // 道路维修需求信号：布局建成后 site 归零 → builder 消亡，但道路持续衰减且塔不修路
  // （只修 critical 与 wall/rampart）— 无此信号道路只能塌毁重建（重建耗能约 6 倍 +
  // 塌毁窗口物流减速）；待修道路达门槛时即使无 site 也维持 1 个 builder 巡修
  // （builder work 链自带 repairRoads，无需新增行为）。
  const roadsNeedingRepair = snapshot.roads.filter(
    r => r.hits < r.hitsMax * CONFIG.construction.roadRepairThreshold,
  ).length;
  const roadRepairDemand = roadsNeedingRepair >= CONFIG.construction.roadRepairBuilderFloor;
  // 纳入 buildQueue backlog（保守权重 0.5）— site 数受配额限制（默认 3）看不到
  // backlog，backlogWeighted 补盲；roomMem 由 construction-manager 每 tick 维护。
  const queuedBacklog = roomCtx.buildQueueBacklog ?? 0;
  const backlogWeighted = Math.floor(queuedBacklog * 0.5);
  // Phase D：低血工事也是 builder 的真实需求。数量多时按 2 只扩编 ——
  // 单个 builder 要同时建造/修路/修墙，60+ 个低血 rampart 会让修墙长期排不上队。
  const lowFortifications = roomCtx.lowFortificationCount ?? 0;
  const fortificationDemand = lowFortifications >= 20 ? 2 : lowFortifications > 0 ? 1 : 0;
  if (
    colonyState !== "bootstrap" &&
    (snapshot.myConstructionSites.length > 0 ||
      roadRepairDemand ||
      backlogWeighted > 0 ||
      fortificationDemand > 0) &&
    !frozenRoles.has("builder")
  ) {
    const builderConfig = getRoleBounds("builder", home);
    const builderTotal = (counts.builder ?? 0) + pending.builder;
    const economyCap = (counts.harvester ?? 0) + (counts.worker ?? 0) + 1;
    let dynamicBuilderTarget = Math.min(
      builderConfig.maxCount,
      economyCap,
      Math.max(
        builderConfig.minCount,
        snapshot.myConstructionSites.length,
        // backlog 按 0.5 权重折算编制，加速消化建造队列。
        backlogWeighted,
        // 纯维修需求保底 1 个 — minCount 可能为 0（成熟房 tuning 收缩后）。
        roadRepairDemand ? 1 : 0,
        fortificationDemand,
      ),
    );
    // B-5：编制感知取能供给（水位权限表）— site 数是需求信号，但编制不得超过供给可承载：
    // storage<low(2k) 时 builder 已被拒取能（只能 container/直采）→ 封顶 minCount
    // （多孵的每一头都在排队等能量）；<sustained(10k) 时 50/趟 涓流只养得起 1 个。
    // 无 storage（RCL1-3）时直采供给由 economyCap（harvester+worker+1）近似。
    if (snapshot.storage) {
      const builderStorageEnergy = snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY);
      const supplyTiers = CONFIG.economy.distributorTiers;
      if (builderStorageEnergy < supplyTiers.low) {
        dynamicBuilderTarget = Math.min(dynamicBuilderTarget, builderConfig.minCount);
      } else if (builderStorageEnergy < supplyTiers.sustained) {
        dynamicBuilderTarget = Math.min(dynamicBuilderTarget, Math.max(builderConfig.minCount, 1));
      }
    }
    // 低储回血期 builder 缩到 1 个 —— 工地是长期投资，孵化与运力先让给
    // core/spawn 补能与 hauler 回库；存量 builder 继续干，不撤单。
    // Phase D 修正：缩编线从 richStorageActive(100K) 改为 sustainedStorage×2(20K)。
    // 100K 恢复线在修复升级/lab 闸后几乎永远是 false（storage 稳定在 40–60K），
    // 导致所有房 builder 被永久压到 1 只 —— 这正是 W6N1 一次塌 18 个 rampart 的深层原因。
    // 20K 是生存线的 2 倍，低于它才真的该把所有运力让给补员。
    const builderStorageNow = snapshot.storage
      ? snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY)
      : undefined;
    if (
      builderStorageNow !== undefined &&
      builderStorageNow < CONFIG.economy.waterlines.sustainedStorage * 2
    ) {
      dynamicBuilderTarget = Math.min(dynamicBuilderTarget, Math.max(builderConfig.minCount, 1));
    }
    // TD-016：economyPressure 迟滞带替代单阈值开关 — 进入收缩 >0.35、退出 <=0.25，
    // 带内保持状态，消除阈值附近的目标跳变振荡。prev→next 显式传递，
    // domain 不直读写 Memory。
    const builderPressure = roomCtx.economyPressure;
    const shrinking = flipLatch(
      roomCtx.prevHysteresis?.builderPressureState === "shrinking",
      builderPressure > 0.35,
      builderPressure <= 0.25,
      0,
      0,
      0,
    );
    const state: "full" | "shrinking" = shrinking ? "shrinking" : "full";
    nextHysteresis.builderPressureState = state;
    let builderTarget: number;
    if (state === "full") {
      builderTarget = dynamicBuilderTarget;
    } else {
      // shrinking：从 0.35 开始线性收缩，到 1.0 缩至 minCount。
      const t = Math.min(1, (builderPressure - 0.35) / 0.65);
      builderTarget = Math.round(
        dynamicBuilderTarget + t * (builderConfig.minCount - dynamicBuilderTarget),
      );
      builderTarget = Math.max(builderTarget, builderConfig.minCount);
    }
    // 消费端弹性：价格信号缩放 builder 编制。
    // ⚠️无 storage 的早期房**不套这把闸**（与上面 upgrader 的 `!hasStorage` 豁免同源，同一理由）：
    //   energyPrice 的分子就是 netFlow（`price = 0.5 + netFlow/(income×0.3)×0.5`），而早期房唯一的
    //   出口正是"建自己" ⇒ 缩 builder 会压低消耗、进而压低净流读数，形成
    //   「建房显得穷 ⇒ 少建房 ⇒ 一直穷」的自锁。线上实证：幼房容器与 spawn 池全满
    //   （ea=ec=650）、6 个工地待建，price=0.2256 ⇒ elasticity=0.314 ⇒ 编制从 3 被砍到 1。
    //   而且盈余已不会被倒在地上，这把闸原本要防的浪费不存在了。
    //   仍留三重兜底不会超编：economyCap（harvester+1）、B-5 水位权限表、builderPressure 迟滞带。
    // 兄弟房闲置大量能量且本房确有工地待建时，跳过这把"按本房净流收缩"的闸。
    const elasticityExempt = isBuilderElasticityExempt(
      roomCtx.empireStoredEnergy ?? 0,
      roomCtx.buildQueueBacklog ?? 0,
    );
    if (snapshot.storage !== undefined && !elasticityExempt) {
      builderTarget = Math.max(0, Math.round(builderTarget * demandFactor));
    }
    if (builderTotal < builderTarget) {
      // recovery 时提升为 P1（重建被毁基建是生存行为）；normal 时保持 P2（发展）。
      const builderPriority: 0 | 1 | 2 | 3 | 4 = inCrisis ? 1 : 2;
      for (let i = builderTotal; i < builderTarget; i++) {
        const key = spawnKey("builder", home, i);
        if (!hasRequest(queue, key)) {
          requests.push(
            createRequest(
              "builder",
              home,
              i,
              key,
              builderPriority,
              energyCapacity,
              roomCtx.energyAvailable,
              colonyState,
              snapshot.rcl,
              tick,
            ),
          );
        }
      }
    }
  }

  // 即将死亡 creep 的替换请求。四重门禁防数量激增：
  // 1. 角色存在性（worker 有 harvester 不替换、builder 无 site 不替换）
  // 2. maxCount 硬上限（living+pending 已达上限）3. 盈余检查（去掉将死者仍 ≥ minCount）
  // 4. 稳定 key（不含 sourceId，防 assignment 重分配致 key 漂移产生重复）。
  const roleConfigs = getAllRoleBounds(home);

  for (const creep of creeps) {
    if (creep.home !== home) continue;
    // harvester 的替换阈值计入 spawn→source 通勤路程，
    // 防止替补还没走到矿位老矿工已死、采集断档。
    const travelTicks =
      creep.role === "harvester" ? estimateTravelTicks(snapshot, creep.sourceId) : 0;
    if (!needsReplacement(creep.ticksToLive, creep.bodyLength, travelTicks)) continue;
    const role = creep.role;
    const config = roleConfigs[role];
    if (!config) continue;

    // churn 熔断期间不替换 frozen 角色 — 替换会立即重建请求，与熔断「暂停该 role
    // 孵化」语义冲突；worker 不冻结（P0 生命线）。
    if (frozenRoles.has(role)) continue;

    // 门禁 1：角色存在性 — worker 是紧急角色，harvester 建立后不再替换。
    if (role === "worker" && (counts.harvester ?? 0) + (counts.worker ?? 0) > 1) continue;
    // builder 无建造 site 且无道路维修需求时不替换（避免孵化无事可做的 builder）。
    if (role === "builder" && snapshot.myConstructionSites.length === 0 && !roadRepairDemand)
      continue;
    // upgrader 在 colonyState 不允许时不替换。
    if (role === "upgrader" && !allowUpgrader) continue;

    // 门禁 2：maxCount 硬上限。
    const livingCount = counts[role] ?? 0;
    const pendingCount =
      countPending(queue, role, home) + requests.filter(r => r.role === role).length;
    if (livingCount + pendingCount >= config.maxCount) continue;

    // 门禁 3：盈余检查 — 去掉将死者后仍 ≥ minCount 说明有多余，不替换；只有将死者是维持
    // minCount 的必要成员时才提前替换（overlap 无缝衔接）。
    if (livingCount - 1 + pendingCount >= config.minCount) continue;

    // 门禁 4：稳定 key — 不含 sourceId，防止 assignment 重分配导致 key 漂移。
    const index = creep.spawnIndex ?? 0;
    const key = spawnKey(role, home, index);
    if (!hasRequest(queue, key) && !requests.some(r => r.key === key)) {
      const priority = role === "harvester" || role === "worker" ? 1 : 2;
      // harvester 替补重选矿位：垂死者矿位视为已空出，按专职口径重挑 — 常态选回原矿位
      // （无缝接班语义不变）；历史错配（两只矿工挤同源）时替补自动纠偏到最空 source，
      // 不盲目继承垂死者矿位让错配永续。
      let assignSourceId = creep.sourceId;
      if (role === "harvester" && snapshot.sources.length > 0) {
        const occ = buildHarvesterOccupancy(creeps, queue, home, creep.name);
        assignSourceId =
          (pickLeastCrowdedSource(snapshot.sources, occ)?.id as Id<Source> | undefined) ??
          creep.sourceId;
      }
      const req = createRequest(
        role,
        home,
        index,
        key,
        priority,
        energyCapacity,
        roomCtx.energyAvailable,
        colonyState,
        snapshot.rcl,
        tick,
        assignSourceId,
      );
      req.replaceBy = tick + req.body.length * 3 + CONFIG.spawn.replaceBuffer + travelTicks;
      requests.push(req);
    }
  }

  const result: DemandResult = { requests, nextHysteresis };
  if (haulerTarget !== undefined) result.haulerTarget = haulerTarget;
  result.sourceBacklog = sourceBacklogSeen;
  if (upgraderClamp !== undefined) result.upgraderClamp = upgraderClamp;
  return result;
}

/** 创建孵化请求（纯函数）；energyAvailable/tick 显式传入，不读 Game/Memory。 */
function createRequest(
  role: string,
  home: string,
  index: number,
  key: string,
  priority: 0 | 1 | 2 | 3 | 4,
  energyCapacity: number,
  energyAvailable: number,
  colonyState: ColonyState,
  rcl: number,
  tick: number,
  sourceId?: Id<Source>,
): SpawnRequest {
  // X-16：body 选择分层 — P0/crisis/recovery/bootstrap 按 energyAvailable 降级速出保命；
  // P1 harvester normal 用 energyCapacity 满配（2W=4/tick vs 1W=2/tick，多等 ~50 tick
  // 换 1500 tick 双倍产出，ROI 极高；trySpawn 对非 P0 会自动等能量，无需请求层降级）；
  // P2+ 满配。
  let body: BodyPartConstant[];
  // defender 始终降级：防御时间敏感 — 30 tick 后出场的满配不如现在出场的半配（塔补火力差）。
  const shouldDegrade =
    priority === 0 ||
    role === "defender" ||
    colonyState === "bootstrap" ||
    colonyState === "recovery";
  if (shouldDegrade) {
    const fullBody = selectBody(role, energyCapacity, { rcl });
    const requiredParts = ROLE_REQUIRED_PARTS[role];
    // 优雅降级：先出当前能量可负担的最大 body，宁可低效也要维持 colony 存活 —
    // 为等大 body 让 harvester 断档归零曾陷入「无 harvester→无收入→永远孵不起」死锁。
    // 能量连最低档都不够时（如 defender @130）带最低档排队等能量，不铸缺必需部件的废件。
    body =
      degradeBody(fullBody, energyAvailable, requiredParts) ??
      guardRoleFallback(role, selectBody(role, energyAvailable, { rcl }));
  } else {
    body = selectBody(role, energyCapacity, { rcl });
  }

  const memory: CreepMemory = {
    role,
    home,
    mode: "acquire",
    spawnIndex: index,
    ...(sourceId ? { sourceId } : {}),
  };

  // 生命周期字段（createdAt/expiresAt/retries）由 buildSpawnRequest 统一赋值 —
  // TTL 语义见 CONFIG.spawn.requestTtl 注释（TTL > 饥饿降级窗口，不干扰降级计时）。
  return buildSpawnRequest(tick, {
    key,
    role,
    home,
    priority,
    survival: priority === 0, // 本房人口需求：P0 就是这间房在自救
    body,
    memory,
  });
}
