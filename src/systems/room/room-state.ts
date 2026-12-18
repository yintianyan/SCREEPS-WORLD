import { recordTyped } from "../../kernel/event-log";
import { brakeGateSum, ECONOMY_SNAPSHOT_SCALE } from "../../domain/economy/accounting";
import { flipLatch } from "../../core/scale";
import { INVADER_USERNAME } from "../../domain/intel";
import { CONFIG } from "../../config";
import type { Priority, System, TickContext } from "../../kernel/contracts";
import {
  averageSourceFillRatio,
  evaluateColonyPhase,
  phaseToColonyState,
  computeClaimSecure,
  type PhaseState,
} from "../../domain/economy/phase";
import { computeEnergyPrice } from "../../domain/economy/energy-price";
import { accrueWallBudget } from "../../domain/economy/wall-budget";
import { nextStorageRichActive, nextUpgradeActive } from "../../domain/economy/storage-latch";
import {
  HOME_MINERAL_STOP_STOCK,
  hasHomeMineralDemand,
  nextHomeMineralMiningActive,
} from "../../domain/economy/home-mining";
import { collectRoomResourceStocks } from "../../domain/economy/resource-stock";
import { getEnergyPolicyForStorage } from "../../domain/economy/energy-policy";
import { scaledControllerRiskBand } from "../../domain/economy/downgrade-risk";
import { hasSurvivalRequest } from "../../domain/spawn/queue";
import { EventKind } from "../../kernel/event-log";
import { globalCache } from "../../kernel/global-cache";
import {
  assessThreat,
  type ThreatAssessment,
  type HostileSnapshot,
  type RoomContext,
  type DefenseContext,
  type PlayerIntelSummary,
} from "../../domain/defense/threat-assessment";
import {
  CONFIDENCE_VALUE,
  isTrackablePlayerOwner,
  playerIntelEntryToRecord,
  toPlayerIntelSummary,
  type PlayerIntelRecord,
} from "../../domain/defense/player-intel";
import { getPlayerIntel } from "../intelligence";
import { log } from "../../kernel/log";

/**
 * 房间状态系统 — P0，每 tick 运行，在所有其他系统之前。
 * 为每个自有房间计算殖民相位（evaluateColonyPhase）→ ColonyState 写入
 * RoomMemory.colonyState，并检测控制器降级风险。这是所有经济/发展决策的
 * 「一处真相」：spawn-manager / assignment-service / construction-manager /
 * kernel.runCreeps 都读 colonyState 决定门禁。
 * 替代了 kernel.computeColonyState、economy/crisis.ts 与 room-observer 中的
 * 危机/相位计算（P3/interval 5 → P0/每 tick）。
 */
export const roomStateSystem: System = {
  name: "room-state",
  priority: 0 as Priority,
  interval: 1,
  run(ctx: TickContext): void {
    for (const snapshot of ctx.snapshots()) {
      const roomMem = Memory.rooms[snapshot.roomName];
      if (!roomMem) continue;

      // 0. 分级消费闩锁（唯一写者 —— 自 spawn-manager 迁入，决策字段统一由 room-state 落盘）。
      //    cadence 由 5t 变 1t：阈值与纯函数不变，只提前响应（快了不慢了）。
      //    storage 富余闩锁（50K 停 / 100K 复），upgrade/lab/节流共用。
      //    无 storage 的早期房不适用（否则 0 能量会让闩锁恒关，误伤 RCL1-3 的发展）。
      let storageEnergyNow = 0;
      try {
        storageEnergyNow = snapshot.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      } catch {
        storageEnergyNow = 0;
      }
      const storageRichActive: boolean | undefined =
        snapshot.storage === undefined
          ? undefined
          : nextStorageRichActive(
              roomMem.storageRichActive,
              storageEnergyNow,
              CONFIG.economy.waterlines.sprintStorage,
              CONFIG.economy.waterlines.richStorageResume,
            );
      if (storageRichActive === undefined) {
        if (roomMem.storageRichActive !== undefined) delete roomMem.storageRichActive;
      } else if (roomMem.storageRichActive !== storageRichActive) {
        roomMem.storageRichActive = storageRichActive;
      }

      const energyPolicy = getEnergyPolicyForStorage(snapshot.storage?.store);
      const empireGateSum = brakeGateSum(Memory.kernel?.brakeNetFlow, Memory.kernel?.gateNetFlow);
      // 帝国级闸已在 100 拍趟上做双向往复保持；房间侧只叠 storage 门槛，不再按零线逐拍翻面。
      const empireGateClosed = Memory.kernel?.upgradeBrake?.closed ?? empireGateSum < 0;
      const strategicEnergyStress =
        snapshot.storage !== undefined &&
        empireGateClosed &&
        storageEnergyNow < energyPolicy.aidRecipientFloor;
      roomMem.strategicEnergyStress = strategicEnergyStress;

      // 分级消费闸 —— RCL8 停线统一 50K，恢复线按收益/紧迫度分开；
      // RCL<8 的升级与实验室都用 sustainedStorage(10K) 单门槛，避免幼房永久停摆。
      let upgradeActive: boolean | undefined;
      let labActive: boolean | undefined;
      let fortifyActive: boolean | undefined;
      if (snapshot.storage !== undefined) {
        // RCL8 用 60K 回差（GCL 复利可选）；RCL<8 入线取 sustainedStorage（10K）——
        // 与 demand 编制阶梯的「10K 维持 1 upgrader」档、phase 破产线同源：RCL<8
        // 升级是刚需，10K-50K 区间不应停摆（旧 50K 入线让该区间 RCL 推进停滞）。
        // 单门槛不带回差（回差会在 50–60K 制造死区 → 房永远卡在当前 RCL）。
        // 见 nextUpgradeActive —— enterThreshold 按分支双角色取值。
        const upgradeEnter =
          snapshot.rcl < 8
            ? CONFIG.economy.waterlines.sustainedStorage
            : CONFIG.economy.waterlines.sprintStorage;
        upgradeActive = strategicEnergyStress
          ? false
          : nextUpgradeActive(
              roomMem.upgradeActive,
              snapshot.rcl,
              storageEnergyNow,
              upgradeEnter,
              CONFIG.economy.waterlines.gclResumeStorage,
            );
        const labEnter =
          snapshot.rcl < 8
            ? CONFIG.economy.waterlines.sustainedStorage
            : CONFIG.economy.waterlines.sprintStorage;
        labActive = strategicEnergyStress
          ? false
          : nextUpgradeActive(
              roomMem.labActive,
              snapshot.rcl,
              storageEnergyNow,
              labEnter,
              CONFIG.economy.waterlines.labResumeStorage,
            );
        fortifyActive = nextStorageRichActive(
          roomMem.fortifyActive,
          storageEnergyNow,
          CONFIG.economy.waterlines.sprintStorage,
          CONFIG.defense.fortifyResumeStorage,
        );
      }
      for (const [key, value] of [
        ["upgradeActive", upgradeActive],
        ["labActive", labActive],
        ["fortifyActive", fortifyActive],
      ] as const) {
        if (value === undefined) {
          if (roomMem[key] !== undefined) delete roomMem[key];
        } else if (roomMem[key] !== value) {
          roomMem[key] = value;
        }
      }

      // 和平期修墙速率预算池进水（2026-11-21 批次 4 #5）：P0 每拍累加，塔/builder
      // 的和平期 wall 维修消费同池扣账（塔 10/笔整笔、builder 按实际 intent 能量）。
      // 进水无条件（豁免只作用于支出侧 —— 备战期不修墙，池照常蓄水到 cap）。
      // 本系统是 P0 且先于塔/creep 执行 ⇒ 当拍进水当拍可用，消费端无顺序竞态。
      {
        const gc = globalCache();
        if (!gc.wallBudgets) gc.wallBudgets = {};
        gc.wallBudgets[snapshot.roomName] = accrueWallBudget(gc.wallBudgets[snapshot.roomName], 1);
      }

      // home mineral 停采闩锁（10K 停 / 5K 复）。无矿物的房不启用。
      const homeMineral = snapshot.minerals[0]?.mineralType;
      let homeMiningActive: boolean | undefined;
      if (homeMineral !== undefined) {
        const homeStock = collectRoomResourceStocks(snapshot)[homeMineral] ?? 0;
        // ticket 只在停采线以下才考虑：库存已 ≥10K 时，现有库存本身就覆盖了
        // lab/factory/援助需求，再拿 ticket 顶开闸只会让 81K 的 H 继续涨。
        const hasDemand =
          homeStock < HOME_MINERAL_STOP_STOCK &&
          hasHomeMineralDemand(snapshot, roomMem, homeMineral, ctx.tick);
        homeMiningActive = nextHomeMineralMiningActive(
          roomMem.homeMiningActive,
          homeStock,
          hasDemand,
        );
        if (roomMem.homeMiningActive !== homeMiningActive) {
          roomMem.homeMiningActive = homeMiningActive;
        }
      } else if (roomMem.homeMiningActive !== undefined) {
        delete roomMem.homeMiningActive;
      }

      // 1. 总储备 = energyAvailable + containers + storage + terminal + 在途 creep 携带能量。
      // 计入 creep 身上能量：hauler 取/送不再改变 reserve，避免物流搬运制造假危机信号。
      let reserve = snapshot.energyAvailable;
      for (const c of snapshot.containers) {
        reserve += c.store.getUsedCapacity(RESOURCE_ENERGY);
      }
      if (snapshot.storage) {
        reserve += snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY);
      }
      reserve += snapshot.terminal?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
      reserve += snapshot.creepEnergy ?? 0;

      // 2. 有效采集者 = Σ sourceOccupancy + pendingHarvesters。
      // 复用 Kernel 预构建映射避免遍历 Game.creeps；pendingHarvesters 计入
      // 已存活未分配与孵化中的，避免替换期假 bootstrap 冻结 P2 角色。
      let harvesterCount = 0;
      for (const count of snapshot.sourceOccupancy.values()) {
        harvesterCount += count;
      }
      harvesterCount += snapshot.pendingHarvesters ?? 0;

      // 2.5 流动性信号（方案 C）—— 检测「富得流油却花不出去」的物流死锁。
      // spendableRatio：spawn 口袋可达能量占比，低 = spawn 实际破产。
      // frozenRatio：最满 container 填充率，高 = 能量积压搬不走。
      // 两者同时极端（spawn 空 + container 满）= 搬运能力缺失 = 真死锁，而非正常中转。
      const spendableRatio =
        snapshot.energyCapacityAvailable > 0
          ? snapshot.energyAvailable / snapshot.energyCapacityAvailable
          : 0;
      let frozenRatio = 0;
      for (const c of snapshot.containers) {
        const cap = c.store.getCapacity(RESOURCE_ENERGY);
        if (cap > 0) {
          const fill = c.store.getUsedCapacity(RESOURCE_ENERGY) / cap;
          if (fill > frozenRatio) frozenRatio = fill;
        }
      }

      // 2.6 srcRatio 信号（采集塌方失明）。
      // **平均**填充率（口径定义见 averageSourceFillRatio）：harvester body 退化导致采集
      // 能力塌方时所有 source 一起满载，平均照样 >0.9；而 source 数 > harvester 数时
      // 「没被派人的那颗必然满」，取最满会让强制 crisis 通道常驻（实测 5-source 房 stall
      // 8730/9000 tick，把编制不满报成塌方）。srcRatio + storageDrainRate 双条件强制
      // crisis 通道绕过迟滞。
      const srcRatio = averageSourceFillRatio(snapshot.sources);

      // 2.6b RCL 变更锚点：lastRclChangeAt 记录等级变化的 tick（期望自检 E5
      // RCL 停滞检测的年龄基准；lastRclLevel 用于区分「变化」与「延续」）。
      if (roomMem.lastRclLevel !== snapshot.rcl) {
        roomMem.lastRclLevel = snapshot.rcl;
        roomMem.lastRclChangeAt = ctx.tick;
      }

      // 2.6c controller 进度锚点：progress 与上拍不同就刷新 changedAt，E5 的停滞时长 =
      // tick - changedAt。基准落 Memory 而非 heap —— 会掐断升级道的改动本身就是一次部署，
      // 部署把 heap 计时器归零后，10000 拍的阈值在迭代期永远够不到（真实停摆因此静默）。
      const controllerProgress = snapshot.controller?.progress ?? 0;
      if (roomMem.controllerProgressSeen !== controllerProgress) {
        roomMem.controllerProgressSeen = controllerProgress;
        roomMem.controllerProgressChangedAt = ctx.tick;
        // 分母与分子同处刷新。`progressTotal`（升到下一级需要多少）只在进度动的那一拍读，
        // 零额外成本；没有它就只能报速率、报不出「还有多久」——线上两个会话的 RCL5 ETA 因此差出 ~2,000 拍。
        roomMem.controllerProgressTotalSeen =
          snapshot.controller?.progressTotal ?? roomMem.controllerProgressTotalSeen ?? 0;
      }

      // 2.7 storageDrainRate — 跨 tick storage 净流出率（E/tick），负值 = 流失。
      // 符号语义对齐 PhaseInput.storageDrainRate（流失为负）。
      const currentStorageEnergy = snapshot.storage
        ? snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY)
        : 0;
      const prevStorageEnergy = roomMem.phase?.storageEnergyPrev ?? currentStorageEnergy;
      // drainRate = current - prev（流失为负，符合 PhaseInput 语义）；无 storage 时为 0；
      // 首次运行用 current 兜底 → drainRate=0，避免假流失。
      const storageDrainRate = snapshot.storage ? currentStorageEnergy - prevStorageEnergy : 0;

      // 3. 评估殖民相位（带迟滞的纯函数），随后持久化相位状态供下一 tick 迟滞计算。
      const prevPhase: PhaseState = {
        phase: roomMem.phase?.phase ?? "growth",
        prevReserve: roomMem.phase?.reserve,
        drainScore: roomMem.phase?.drainScore ?? 0,
        liquidityScore: roomMem.phase?.liquidityScore ?? 0,
        liquidityTrapTicks: roomMem.phase?.liquidityTrapTicks ?? 0,
        bandTicks: roomMem.phase?.bandTicks ?? 0,
        srcStallTicks: roomMem.phase?.srcStallTicks ?? 0,
        bootstrapTicks: roomMem.phase?.bootstrapTicks ?? 0,
        storageDrainAccum: roomMem.phase?.storageDrainAccum,
      };
      const phaseResult = evaluateColonyPhase(
        {
          reserve,
          spendable: snapshot.energyAvailable,
          spendableRatio,
          frozenRatio,
          harvesterCount,
          sourceCount: snapshot.sources.length,
          rcl: snapshot.rcl,
          srcRatio,
          storageDrainRate,
          // storage 水位供 forceCrisis 满仓豁免。无 storage 时 undefined。
          storageRatio: snapshot.storage
            ? snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY) /
              snapshot.storage.store.getCapacity(RESOURCE_ENERGY)
            : undefined,
        },
        prevPhase,
        // 生产默认值显式来自 CONFIG（治理要求：参数存在于配置但生产调用仍用域默认值
        // 属于假配置化）；单测注入路径不受影响。
        CONFIG.economy.phase,
      );

      // 4. 持久化相位状态（供下一 tick 迟滞计算）。
      roomMem.phase = {
        phase: phaseResult.phase,
        reserve,
        reserveDelta: phaseResult.reserveDelta,
        drainScore: phaseResult.drainScore,
        liquidityScore: phaseResult.liquidityScore,
        // 流动性陷阱驻留计数：不持久化则每 tick 被当 0 重数，驻留闸永远开不了
        // （等于静默关掉整条 liquidityScore 通道 —— 分数能涨但没人判它爆表）。
        liquidityTrapTicks: phaseResult.liquidityTrapTicks,
        bandTicks: phaseResult.bandTicks,
        srcStallTicks: phaseResult.srcStallTicks,
        // 欠员驻留计数必须在写侧也落盘：漏一行 = 静默关掉 bootstrapEnterTicks 这道闸。
        bootstrapTicks: phaseResult.bootstrapTicks,
        // 持久化当前 storage 能量供下一 tick 计算 drainRate。
        // 无 storage 时记 0（下一 tick drainRate=0，srcRatio 通道永不触发）。
        storageEnergyPrev: currentStorageEnergy,
        // 持久化累积净流失量，供下一 tick 累积计算。
        storageDrainAccum: phaseResult.storageDrainAccum,
        harvesterCount,
        sourceCount: snapshot.sources.length,
        rcl: snapshot.rcl,
      };

      // 5. 映射为 ColonyState 并写入 RoomMemory。
      // lastHostileAt 只在威胁新增（count 增加）时刷新，防旧威胁停留永久维持 defense
      // （旧逻辑每 tick 刷新 → 消费方 tower-defense siegeMemory 等永不过期）。
      // 审计登记（2026-08-21 深审复核）：这是有意经济取舍——武装敌人静止在场超
      // threatStaleTicks 即退出 defense 让经济恢复，代价是持续围攻期经济门禁放宽。
      // 接受依据：塔防实时开火不受此记忆影响；repairFortifications 在活敌在场时
      // 整体让位（threatCreeps>0 提前返回）；真正依赖 lastHostileAt 的只有经济
      // 门禁与下方 stale 判定。若未来出现「围攻中门禁放宽造成实证损失」，再引入
      // 损伤信号区分「静止驻留」与「交战中」，不为假想场景预建抽象。
      const threatCount = snapshot.threatCreeps.length;
      const prevThreatCount = roomMem.prevThreatCount ?? 0;
      const threatIncreased = threatCount > prevThreatCount;
      roomMem.prevThreatCount = threatCount;

      // lastHostileAt 只在威胁新增时刷新（首次到达或增援）。
      if (threatCount > 0 && threatIncreased) {
        roomMem.lastHostileAt = ctx.tick;
        // 同一拍按行凶者身份分尺盖章。只落盘、不参与任何判定（消费者为零），
        // 目的是让「按来源降 war 尾税」有输入可谈——现在房级一把尺把 NPC 骚扰与
        // 玩家宣战记成同一件事，而段 5 的按人敌意列对 NPC 恒为 0。
        const cls = classifyThreatOwners(snapshot.threatCreeps);
        if (cls.invader) roomMem.lastInvaderHostileAt = ctx.tick;
        if (cls.player) roomMem.lastPlayerHostileAt = ctx.tick;
        // 锚上抬要留**历史**，不只是留最新值。现状是三样载体都答不了
        // 「NPC 骚扰多久来一次」：事件环跨度实测 3,162 拍 < 威胁窗 5,000 拍；
        // `lastHostileAt` 每次覆写、无历史；巡检锁是散文。这条有界环是第一个能算
        // 簇间隔的载体 —— 只落盘，零消费者，不参与任何判定（按来源降尾税
        // 决策需要的是频率证据，不是又一个瞬时值）。
        roomMem.hostileEdges = recordHostileEdge(
          roomMem.hostileEdges,
          ctx.tick,
          cls.player ? "player" : cls.invader ? "invader" : "unknown",
        );
      }

      // nuke 落点预警差分（审计缺口 1）：新 nuke id 首次出现即报事件 + 限流
      // console（黑匣子可追溯）。已消失的（落地/记录误报）惰性清出集合。
      // 差分基线放 globalCache 而非 Memory — nuke 逐 tick 可见（timeToLand
      // 递减），无需持久化；global reset 后重报一次无害（事件为幂等记录）。
      const incoming = snapshot.incomingNukes ?? [];
      if (incoming.length > 0) {
        const g = globalCache() as { seenNukeIds?: Set<string> };
        if (!g.seenNukeIds) g.seenNukeIds = new Set();
        const aliveIds = new Set(incoming.map(n => n.id as string));
        for (const n of incoming) {
          if (g.seenNukeIds.has(n.id as string)) continue;
          g.seenNukeIds.add(n.id as string);
          recordTyped(EventKind.NukeDetected, snapshot.roomName, { timeToLand: n.timeToLand });
          log.info(
            "room-state",
            `nuke/${snapshot.roomName}: 落点预警！launch=${n.launchRoomName} timeToLand=${n.timeToLand} — 资产抢救链启动`,
          );
        }
        for (const id of g.seenNukeIds) {
          if (!aliveIds.has(id)) g.seenNukeIds.delete(id);
        }
      }

      // 无害侦察观测 — 有敌对但无威胁部件（侦察兵）时记录目击。
      // 持续目击 = 有人盯防的信号（与 lastHostileAt 威胁记忆刻意分开：
      // 不触发 defense/姿态，纯情报）。塔侧由 tower-defense 放空动作让
      // 引擎自动点杀（见 tower-defense 的无害敌对分支）。
      const observerCount = Math.max(0, snapshot.hostileCreeps.length - threatCount);
      if (observerCount > 0) {
        const firstSighting = roomMem.observerSightings === undefined;
        roomMem.lastObserverAt = ctx.tick;
        roomMem.observerSightings = Math.min((roomMem.observerSightings ?? 0) + 1, 100000);
        // 首次目击 + 每 500 tick 限流日志 — 盯防信号必须可见但不刷屏。
        if (firstSighting || ctx.tick % 500 === 0) {
          log.info(
            "room-state",
            `observer/${snapshot.roomName}: 无害侦察目击 #${roomMem.observerSightings}（hostile=${snapshot.hostileCreeps.length}）`,
          );
        }
      }

      // 威胁过期失效 — threatCreeps>0 但 lastHostileAt 超过 threatStaleTicks 未刷新
      // 视为 stale threat（旧威胁停留或快照未更新），不再触发 defense。
      const lastHostileAge =
        roomMem.lastHostileAt !== undefined ? ctx.tick - roomMem.lastHostileAt : Infinity;
      const threatStale =
        threatCount > 0 &&
        roomMem.lastHostileAt !== undefined &&
        lastHostileAge > CONFIG.defense.threatStaleTicks;
      const threatPresent = threatCount > 0 && !threatStale;
      // 退出 defense 迟滞 — 威胁消除后仍维持 defense defenseExitHysteresis tick，
      // 防敌人短暂进出导致 colonyState 高频抖动（525 次/327k tick）绕过 phase 的
      // minBandTicks 保护；进入 defense 仍 1 tick 触发（防御不延迟）。
      const prevInDefense = roomMem.colonyState === "defense";
      const inExitHysteresis =
        prevInDefense &&
        roomMem.lastHostileAt !== undefined &&
        lastHostileAge < CONFIG.defense.defenseExitHysteresis;
      const hasHostiles = threatPresent || inExitHysteresis;

      const newColonyState = phaseToColonyState(phaseResult.phase, hasHostiles);
      if (newColonyState !== roomMem.colonyState) {
        roomMem.colonyStateSince = ctx.tick;
      }
      roomMem.colonyState = newColonyState;

      // 威胁评估集成 — threatCount > 0 时调用 assessThreat() 纯函数，
      // 将结构化威胁评估（含 intent / combatPower / recommendedPosture）写入
      // globalCache.threatAssessments，供 tower-defense / war-planner 消费。
      // CPU 预算：仅在有威胁时调用（绝大多数 tick 无威胁 → 零成本）；
      // assessThreat 复杂度 O(hostiles × body.length)，hostiles 通常 ≤ 10。
      // 无威胁时从 Map 中移除旧条目（防跨 tick 残留）。
      const gThreats = (globalCache().threatAssessments ??= new Map());
      if (threatCount > 0 && threatPresent) {
        const threatAssessment = buildThreatAssessment(
          snapshot.threatCreeps,
          snapshot,
          ctx.tick,
          roomMem.lastHostileAt,
          prevThreatCount,
          roomMem.colonyState,
        );
        if (threatAssessment) {
          gThreats.set(snapshot.roomName, threatAssessment);
        }
      } else {
        gThreats.delete(snapshot.roomName);
      }

      // 5.5 经济压力梯度 (0.0–1.0)：取双维度最大值（方案 C），drainScore 与 liquidityScore
      // 任一升高都推高压力，使建造门禁 / P2 缩放对「富得流油却花不出去」也做出反应。
      // 映射：score 0→midpoint → pressure 0.0→0.5；midpoint→midpoint+range → 0.5→1.0。
      // RS-1：clamp 到 1.0 — score 上限（drainEnterScore=150）> midpoint+range(100)，
      // 无 clamp 时深度危机输出 ~1.42，而所有消费端都假设 0..1 闭区间，超界会产生负乘数等失真。
      const { midpoint, range } = CONFIG.economy.economyPressure;
      const score = Math.max(phaseResult.drainScore, phaseResult.liquidityScore);
      roomMem.economyPressure = Math.min(
        1,
        score <= midpoint ? (score / midpoint) * 0.5 : 0.5 + ((score - midpoint) / range) * 0.5,
      );

      // 5.6 energyPrice — 能量边际价值（价格信号），供 demand 弹性调节各角色编制。
      // 基于 economy 系统核算的 netFlow EMA 和 estimatedIncome；未核算过时为中性 0.5。
      const econMem = roomMem.economy;
      if (econMem) {
        const nf = econMem.nf / ECONOMY_SNAPSHOT_SCALE.nf;
        const ei = econMem.ei / ECONOMY_SNAPSHOT_SCALE.ei;
        roomMem.energyPrice = computeEnergyPrice(nf, ei);
      } else {
        roomMem.energyPrice = 0.5;
      }

      // 6. Storage 满仓检测 — 超过阈值时标记，供 demand 限采 + 加速消费
      // （满仓 = 能量在源头被 harvester drop 浪费，必须加速升级/建造消化盈余）。
      if (snapshot.storage) {
        const storageEnergy = snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY);
        const storageCapacity = snapshot.storage.store.getCapacity(RESOURCE_ENERGY);
        roomMem.storageNearFull =
          storageCapacity > 0 &&
          storageEnergy / storageCapacity >= CONFIG.economy.storageFullThreshold;
      } else {
        roomMem.storageNearFull = false;
      }

      // 6. 控制器降级风险（非对称迟滞带）：进入阈值 controllerDowngradeThreshold (10000)，
      // 退出阈值 controllerDowngradeExitThreshold (15000)；用 roomMem.controllerDowngradeRisk
      // 旧值作状态记忆，无需额外字段。
      // ⚠️迟滞带必须先折进本级值域（levelCapTicks）：引擎的 CONTROLLER_DOWNGRADE 表非单调
      // （RCL2 上限 10000 < RCL1/RCL3 的 20000），固定退出线 15000/20000 在 RCL2 按构造不可达
      // ⇒ 每个 RCL2 房间永久「保级态」（线上实证 W38S56：ttd 恒等于上限，两个标志恒真）。
      // RCL7-8 反向：上限 150k/200k，固定 10k/15k 只有 5–10% ⇒ 按本级 10%/15% 放大
      // （W37S58 RCL8 ttd=12,525 曾仍 risk=false，用户指出阈值太低）。
      const controller = snapshot.controller;
      const levelCapTicks = CONTROLLER_DOWNGRADE[snapshot.rcl];
      if (controller != null && controller.my) {
        const ttd = controller.ticksToDowngrade;
        const band = scaledControllerRiskBand(
          levelCapTicks,
          CONFIG.economy.controllerDowngradeThreshold,
          CONFIG.economy.controllerDowngradeExitThreshold,
        );
        // 双阈折带后的翻转收敛到 flipLatch：进入 ttd<enter、退出 ttd>=exit、带内维持原态
        roomMem.controllerDowngradeRisk = flipLatch(
          roomMem.controllerDowngradeRisk === true,
          ttd < band.enter,
          ttd >= band.exit,
          0,
          0,
          0,
        );
      } else {
        roomMem.controllerDowngradeRisk = false;
      }

      // 6.5 脆弱新房护栏标记（claim-secure）：RCL<4 且 controller 临近降级时标记，
      // 供 construction-manager 抑制非必要建造、upgrader 放宽取能地板 —— 集中能量
      // 保住 controller（新房无 storage 缓冲，builder 抢能量致降级实证：W38S59）。
      // 迟滞双门槛（enter/exit）防「保级/发展」在临界 ttd 高频振荡；退出线由 computeClaimSecure
      // 折进本级值域（RCL2 上限 10000，固定 20000 会永久拉闸）。
      if (controller != null && controller.my) {
        roomMem.claimSecure = computeClaimSecure(
          snapshot.rcl,
          controller.ticksToDowngrade,
          roomMem.claimSecure ?? false,
          levelCapTicks,
        );
      } else {
        roomMem.claimSecure = false;
      }

      // spawnStarvationCount 派生 — 从真实 spawn/demand/capacity 状态派生。
      // 检测条件：spawnQueue 有 P0 请求但 energyAvailable < bodyCost(RECOVERY_BODY)
      // （即有紧急孵化需求但能量不够孵最小 body），或所有 spawn 都在忙碌且队列有 P0。
      // 每 tick 条件满足则递增，条件不满足则归零。
      const queue = roomMem.spawnQueue ?? [];
      const hasSurvivalPending = hasSurvivalRequest(queue);
      const allSpawnsBusy = snapshot.spawns.length > 0 && snapshot.spawns.every(s => s.spawning);
      const energyAvailable = snapshot.energyAvailable;
      // RECOVERY_BODY = [WORK, CARRY, MOVE] = 200 energy
      const minSpawnEnergy = 200;
      const isStarving = hasSurvivalPending && (energyAvailable < minSpawnEnergy || allSpawnsBusy);

      if (isStarving) {
        const prev =
          (roomMem as RoomMemory & { spawnStarvationCount?: number }).spawnStarvationCount ?? 0;
        (roomMem as RoomMemory & { spawnStarvationCount?: number }).spawnStarvationCount = prev + 1;
      } else {
        // 条件不满足 → 归零（恢复后重置）
        const prev = (roomMem as RoomMemory & { spawnStarvationCount?: number })
          .spawnStarvationCount;
        if (prev !== undefined && prev > 0) {
          (roomMem as RoomMemory & { spawnStarvationCount?: number }).spawnStarvationCount = 0;
        }
      }
    }
  },
};

/**
 * 从 RoomSnapshot 构建 ThreatAssessmentInput 并调用 assessThreat()。

 * 系统层薄壳：将 Runtime Creep 对象转换为纯数据 HostileSnapshot，
 * 然后委托给 assessThreat() 纯函数。转换成本 O(threats × body.length)。

 * 返回 undefined 表示输入不完整（无核心锚点等），调用方跳过写入。
 */
function buildThreatAssessment(
  threatCreeps: readonly Creep[],
  snapshot: import("../../kernel/contracts").RoomSnapshot,
  tick: number,
  lastHostileAt: number | undefined,
  prevThreatCount: number,
  colonyState: string,
): ThreatAssessment | undefined {
  if (threatCreeps.length === 0) return undefined;

  // 核心锚点：spawn 优先，无 spawn 退到 controller。
  const anchor = snapshot.spawns[0] ?? snapshot.controller;
  if (!anchor) return undefined;

  // 防御性检查：测试 mock 中的 threatCreeps 可能缺少 pos/room 属性。
  // 缺少必要属性时跳过评估（不破坏现有测试，也不影响生产行为——
  // 生产环境中的 RoomSnapshot.threatCreeps 始终是完整 Creep 对象）。
  if (threatCreeps.some(c => !c.pos || !c.room)) return undefined;

  // HostileSnapshot 转换 — 仅提取 assessThreat 需要的纯数据。
  const hostiles: HostileSnapshot[] = threatCreeps.map(c => ({
    id: c.id as string,
    owner: c.owner?.username ?? "unknown",
    pos: c.pos.x * 50 + c.pos.y,
    body: c.body.map(p => ({
      type: p.type,
      boost: p.boost as string | undefined,
      damaged: p.hits <= 0,
    })),
    hits: c.hits,
    hitsMax: c.hitsMax,
    ticksToLive: c.ticksToLive,
    room: c.room.name,
  }));

  // RoomContext 构建 — 从 snapshot 提取防御相关静态信息。
  const towerEnergyTotal = snapshot.towers.reduce(
    (sum: number, t) => sum + t.store.getUsedCapacity(RESOURCE_ENERGY),
    0,
  );
  const rampartCoverage =
    snapshot.ramparts.length > 0
      ? Math.min(snapshot.ramparts.length / 20, 1) // 粗估：20 个 rampart = 满覆盖
      : 0;

  const roomContext: RoomContext = {
    roomName: snapshot.roomName,
    corePos: anchor.pos.x * 50 + anchor.pos.y,
    towerCount: snapshot.towers.length,
    towerEnergyTotal,
    rampartCoverage,
    rcl: snapshot.rcl,
    safeModeAvailable: snapshot.controller?.safeModeAvailable ?? 0,
    safeModeTicks: snapshot.controller?.safeMode ?? undefined,
    hasStorage: snapshot.storage !== undefined,
    hasSpawn: snapshot.spawns.length > 0,
    friendlyCreepCount: snapshot.creepPositions
      ? Array.from(snapshot.creepPositions.values()).filter(
          (v: { name: string; my: boolean; fatigue: number }) => v.my,
        ).length
      : 0,
    sourceCount: snapshot.sources.length,
    isRemoteRoom: false, // 自有房不是远矿房
    incomingNukes: snapshot.incomingNukes?.length ?? 0,
  };

  const defenseContext: DefenseContext = {
    colonyState,
    lastHostileAt,
    prevThreatCount,
  };

  // BIZ-7：威胁源玩家情报接线。此前这里不传 playerIntel/playerIntelRecord，
  // assessThreat 的 intelConfidence 恒 0 → war-posture 的情报门（intelConfidence<0.2）
  // 恒触发 CONTAIN，"情报充分时才升级进攻"这条授权链从未真正生效。
  // 接线后：有敌对信号记录的玩家会贡献非零 intelConfidence；无记录/过期记录的玩家
  // 经 playerIntelEntryToRecord 的保守语义归 UNKNOWN → intelConfidence=0，
  // 行为与接线前一致（缺失=保守，不重复造降级）。
  const threatIntel = buildThreatPlayerIntel(hostiles, tick);

  return assessThreat({
    tick,
    hostiles,
    roomContext,
    defenseContext,
    playerIntel: threatIntel.summaryByOwner.size > 0 ? threatIntel.summaryByOwner : undefined,
    playerIntelRecord: threatIntel.bestRecord,
  });
}

/**
 * 从威胁快照提取威胁源玩家的 PlayerIntel（BIZ-7）。
 *
 * 每个 hostiles 里出现的可建档玩家（isTrackablePlayerOwner 排除 NPC/unknown）
 * 查一次 intelligence 的玩家域记录（Map.get O(1)，威胁源玩家通常 ≤2）并适配为
 * PlayerIntelRecord；同时投影 PlayerIntelSummary 填充 assessThreat 的旧消费形状
 * （inferThreatIntent 的 FULL_ASSAULT 置信度增强分支）。
 * playerIntelRecord 取多条中聚合置信度数值最高者——多威胁源并存时，
 * 情报维度评估的是"对这些威胁源我们了解多少"的上界。
 */
function buildThreatPlayerIntel(
  hostiles: readonly HostileSnapshot[],
  tick: number,
): { summaryByOwner: Map<string, PlayerIntelSummary>; bestRecord?: PlayerIntelRecord } {
  const summaryByOwner = new Map<string, PlayerIntelSummary>();
  let bestRecord: PlayerIntelRecord | undefined;
  let bestValue = -1;
  const seen = new Set<string>();
  for (const h of hostiles) {
    if (seen.has(h.owner)) continue;
    seen.add(h.owner);
    if (!isTrackablePlayerOwner(h.owner)) continue;
    const entry = getPlayerIntel(h.owner);
    if (!entry) continue;
    const record = playerIntelEntryToRecord(entry, tick);
    summaryByOwner.set(h.owner, toPlayerIntelSummary(record));
    const value = CONFIDENCE_VALUE[record.aggregatedConfidence];
    if (value > bestValue) {
      bestValue = value;
      bestRecord = record;
    }
  }
  return { summaryByOwner, bestRecord };
}

/**
 * 把一批发威胁 creep 按行凶者身份分成 NPC / 玩家两类。
 *
 * 为什么要单独成函数：房级只有一把 `lastHostileAt`，NPC 骚扰与玩家宣战被记成同一件事，
 * 而按人域（段 5）对 NPC 恒为 0（`intelligence.ts:83-91` 显式排除 `INVADER_USERNAME`）——
 * 于是"按来源降 war 尾税"连输入都没有。这里只分类、只落盘，不参与任何判定。
 * 无 owner（对象已消失/读不到）不算任何一类，免得把"看不见"记成"没发生"。
 */
/** 敌意锚历史上限（条/房）：40 条足够算出簇间隔的分布，又把 Memory 体积钉住。 */
export const HOSTILE_EDGE_HISTORY_CAP = 40;

/** 一次锚上抬的记录：拍号 + 来源（`player` 优先于 `invader`，两者同时在场记 player）。 */
export interface HostileEdgeRecord {
  /** tick。 */
  t: number;
  /** 来源：player / invader / unknown。 */
  s: "player" | "invader" | "unknown";
}

/**
 * 追加一条"敌意锚上抬"记录并按上限裁剪（纯函数，旧→新）。
 *
 * @internal 导出仅供单元测试——业务入口是 room-state 的房态更新。
 */
export function recordHostileEdge(
  history: HostileEdgeRecord[] | undefined,
  tick: number,
  source: HostileEdgeRecord["s"],
): HostileEdgeRecord[] {
  const next = Array.isArray(history) ? history.slice(-HOSTILE_EDGE_HISTORY_CAP) : [];
  const last = next.length > 0 ? next[next.length - 1] : undefined;
  // 同一拍重复盖章（增援与首达同拍）不重复入账，否则间隔序列会出现 0 拍毛刺。
  if (last && last.t === tick) {
    return last.s === "unknown" && source !== "unknown"
      ? next.slice(0, -1).concat({ t: tick, s: source })
      : next;
  }
  return next.concat({ t: tick, s: source }).slice(-HOSTILE_EDGE_HISTORY_CAP);
}

export function classifyThreatOwners(
  creeps: ReadonlyArray<{ owner?: { username?: string } | undefined }>,
): { invader: boolean; player: boolean } {
  let invader = false;
  let player = false;
  for (const c of creeps) {
    const who = c.owner?.username;
    if (!who) continue;
    if (who === INVADER_USERNAME) invader = true;
    else player = true;
  }
  return { invader, player };
}
