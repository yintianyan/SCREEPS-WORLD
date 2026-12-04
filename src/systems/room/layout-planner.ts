import { CONFIG } from "../../config";
import type { Priority, System, TickContext, RoomSnapshot } from "../../kernel/contracts";
import { resolveLinkRoleRanges } from "../../domain/economy/links";
import { roomPhase } from "../../kernel/phase";
import { globalCache } from "../../kernel/global-cache";
import { getRoomLayoutData, markLayoutDirty } from "../../kernel/segment-store";
import { getTemplateById } from "../../domain/layout/templates";
import { resolveLayoutMode } from "../../domain/layout/planner";
import type { BuildTaskCandidate } from "../../domain/layout/task-factory";
import { planRoads } from "../../domain/layout/road-planner";
import { computeLinkReserveCells } from "../../domain/layout/link-reserve";
import type { CorridorPathCacheStore } from "../../domain/layout/corridor-roads";
import { buildCorridorCostMatrix } from "../../domain/layout/corridor-roads";
import { budgetedPathSearch } from "../../kernel/path-budget";
import { evaluateCandidate, scoreCandidate } from "../../domain/layout/candidate-score";
import { packPos, unpackPos } from "../../domain/layout/types";
import { computeDistanceField } from "../../domain/layout/terrain-analysis";
import { diagnoseAnchor } from "../../domain/layout/anchor-selection";
import type { ValidationOptions } from "../../domain/layout/validation";
import { log } from "../../kernel/log";
import { assessEmergencyRebuild, isEmergencyTask } from "../../domain/construction/queue";
import {
  auditStructureGaps,
  auditLinkRoleGaps,
  auditLinkRoleSurplus,
  findSurplusControllerLinks,
  mergeLinkRoleGaps,
  type StructureGaps,
} from "../../domain/layout/gaps";
import { computeLayoutMetrics } from "../../domain/layout/metrics";
import { MINCUT_ALGO_VERSION } from "../../domain/layout/min-cut-defense";
import {
  getDeadAssetLinks,
  getLiveLinks,
  markLinkConstrained,
  createDismantlePlan,
  recordDismantleStart,
  isLinkConstrained,
} from "./link-system";
import {
  isLinkConstrained as isLinkConstrainedDomain,
  isDismantleOnCooldown as isDismantleOnCooldownDomain,
  isRoomInDefense,
} from "../../domain/layout/dismantle";
// D2 归位：纯函数已下沉到 domain/layout/planner.ts
import {
  makeTryAddTask as makeTryAddTaskDomain,
  planHubRoads as planHubRoadsDomain,
  shouldPlan as shouldPlanDomain,
  buildStage0PlanData,
  planCoreStage,
  planLogisticsStage,
  planSpawnRebuild,
  GAP_RETRY_INTERVAL,
} from "../../domain/layout/planner";

/**
 * D2 归位：常量 GAP_RETRY_INTERVAL / MAX_HUB_ROADS_* 已下沉到
 * domain/layout/planner.ts，此处只 import 复用。
 */

// ─── 4-stage 分片跨 tick 中间产物 ──────────────────

/**
 * 规划分片跨 tick 中间产物（存 globalCache，不进 Memory）。
 * 跨 tick 持久：planStage > 0 时各 stage 共享；global reset 丢失 → 下 tick 重置
 * planStage=0 重新开始（最多损失一个规划周期）。
 * stage 0 产出（只读消费于 1-3）：anchor/completedKeys/structureCounts/occupiedSet/
 * obstacleSet/minerals/validationOptions/segBlocked；stages 1-3 累加器：
 * existingKeys/existingPositions/tasksAdded/targetingChanged/queuedLinks。
 * queue 直接读写 roomMem.buildQueue（与 construction-manager 同 tick 可见）。
 */
interface PlanStageData {
  /** stage 0 启动 tick（诊断 + 防陈旧 data 误用）。 */
  startTick: number;
  /** 锚点解包坐标（stage 0 产出，stages 1-3 消费）。 */
  anchor: { x: number; y: number };
  /** 已完成结构 key 集合（依赖检查）。 */
  completedKeys: Set<string>;
  /** 结构计数（cell 验证复用）。 */
  structureCounts: Map<string, number>;
  /** 占用位置集合（packed）。 */
  occupiedSet: Set<number>;
  /** 障碍位置集合（密封守卫）。 */
  obstacleSet: Set<number>;
  /** 矿物位置（room.find(FIND_MINERALS) 结果转写）。 */
  minerals: readonly { pos: { x: number; y: number } }[];
  /** 验证选项包（多字段组合，供 task-factory 各函数消费）。 */
  validationOptions: ValidationOptions;
  /** segment blocked 黑名单（stage 0 清理过期条目后的快照）。 */
  segBlocked: Record<string, { retryAt: number }>;
  /** 队列去重 key 集合（stages 1-3 累加）。 */
  existingKeys: Set<string>;
  /** 队列去重位置集合（stages 1-3 累加）。 */
  existingPositions: Set<string>;
  /** 是否有任务入队（stages 1-3 累加，stage 3 用于决定是否 markLayoutDirty）。 */
  tasksAdded: boolean;
  /** 是否有影响 creep 目标选择的结构入队（stages 1-3 累加，stage 3 决定 revision++）。 */
  targetingChanged: boolean;
  /** 已入队 link 数（stage 2 内部累加，防超额分配 RCL link 槽位）。 */
  queuedLinks: number;
  /** 队列治理：本规划周期内因背景任务队列硬上限被拒绝的候选数。 */
  capRejected: number;
}

/** 从 globalCache 读取 planStageData；不存在返回 undefined。 */
function getPlanStageData(roomName: string): PlanStageData | undefined {
  const g = globalCache() as any;
  const store = g.__planStageData;
  if (!store) return undefined;
  return store[roomName] as PlanStageData | undefined;
}

/** 写入 planStageData 到 globalCache。 */
function setPlanStageData(roomName: string, data: PlanStageData): void {
  const g = globalCache() as any;
  if (!g.__planStageData) g.__planStageData = {};
  g.__planStageData[roomName] = data;
}

/** 清除 planStageData（stage 3 完成或重置时调用）。 */
function clearPlanStageData(roomName: string): void {
  const g = globalCache() as any;
  if (g.__planStageData) delete g.__planStageData[roomName];
}

/**
 * D2 归位：tryAddTask 闭包逻辑已下沉到 domain/layout/planner.ts 的 makeTryAddTaskDomain。
 * 系统侧薄壳包装——从 planStageData 提取参数委托给纯函数。
 * 队列治理：启用背景任务硬上限 + 入队 tick 盖戳（queuedAt）。
 */
function makeTryAddTask(
  data: PlanStageData,
  queue: BuildTask[],
): (candidate: BuildTaskCandidate) => boolean {
  return makeTryAddTaskDomain(data.existingKeys, data.existingPositions, data.segBlocked, queue, {
    maxBackgroundQueued: CONFIG.construction.maxBackgroundQueuedPerRoom,
    nowTick: Game.time,
    stats: data,
  });
}

/**
 * 布局规划器 — P3 低频系统，负责生成和维护建造计划。

 * 动态生成 source/controller container 任务；评估交通热度生成道路候选。
 * 触发（shouldPlan 判定，每 tick 调用但内部早返回）：首次运行 / RCL 变化 /
 * nextPlanTick 到期（默认 50）/ layout.state 人工设 proposed。
 * 不使用 System.interval — kernel.shouldRunSystem 用 tick % interval 跳过会导致
 * RCL 变化触发最多延迟 interval-1 tick；改为每 tick 调用 planRoom，由 shouldPlan
 * 内部控制实际规划时机。只在 Green/Guarded 且非 BOOTSTRAP/RECOVERY/DEFENSE 运行。
 */
export const layoutPlannerSystem: System & {
  planRoom(snapshot: import("../../kernel/contracts").RoomSnapshot, ctx: TickContext): void;
} = {
  name: "layout-planner",
  priority: 3 as Priority,
  /**
   * recoveryEligible 钩子 — 任一 snapshot 命中紧急重建（关键基建
   * 缺失：spawn/storage/tower/sourceContainer）时自报 true，让 kernel
   * 将本系统提升为 P1 等效优先级通过 budget 拦截。

   * 常规 50-tick 重规划不享受 recovery 档豁免 —
   * 仅在关键基建确实缺失时提升。kernel 只读此钩子，不再硬编码 layout-planner 名字。
   */
  recoveryEligible: (ctx: TickContext): boolean => {
    for (const snapshot of ctx.snapshots()) {
      if (assessEmergencyRebuild(snapshot).any) return true;
    }
    return false;
  },

  run(ctx: TickContext): void {
    for (const snapshot of ctx.snapshots()) {
      this.planRoom(snapshot, ctx);
    }
  },

  planRoom(snapshot, ctx): void {
    const room = Game.rooms[snapshot.roomName];
    if (!room) return;

    const roomMem = Memory.rooms[snapshot.roomName];
    if (!roomMem) return;

    // 初始化 LayoutMemory（热数据留 Memory，冷数据 overrides/blocked 在 segment）。
    if (!roomMem.layout) {
      roomMem.layout = {
        version: 2,
        templateId: "compact-core-v2",
        // 先建布局的老房保持 constraint，直到显式迁移。
        mode: "constraint",
        state: "accepted",
        revision: 0,
        nextPlanTick: ctx.tick,
        // 4-stage 分片起始为 0（空闲态）。
        planStage: 0,
      };
    }

    const layout = roomMem.layout;

    // 人工 manual 状态不自动规划。
    if (layout.state === "manual") return;

    // 4-stage 分片调度。
    // stage 0：prep（锚点 + shouldPlan + 构建 PlanStageData）→ 1；
    // stage 1：核心结构（constraint/template）→ 2；
    // stage 2：物流结构（container/link/extractor）→ 3；
    // stage 3：道路 + spawn 重建 + 收尾 → 0 + 清 planStageData。
    // 跨 tick 中间产物放 globalCache（大对象不进 Memory）；global reset 丢失
    // planStageData 时下 tick 重置 planStage=0 重新开始（最多损失一个规划周期）。
    const stage = layout.planStage ?? 0;
    if (stage === 0) {
      planStage0Prep(snapshot, ctx, roomMem, layout);
      return;
    }

    const data = getPlanStageData(snapshot.roomName);
    if (!data) {
      // global reset 丢失中间产物 — 重置重新开始。
      layout.planStage = 0;
      return;
    }

    if (stage === 1) {
      planStage1Core(snapshot, ctx, roomMem, layout, data);
    } else if (stage === 2) {
      planStage2Logistics(snapshot, ctx, roomMem, layout, data);
    } else if (stage === 3) {
      planStage3RoadsAndFinalize(snapshot, ctx, roomMem, layout, data);
    }
  },
};

// ─── 4-stage 分片实现 ─────────────────────────────

/**
 * Stage 0：prep — 锚点确定 + shouldPlan 门禁 + 构建 PlanStageData。

 * 包含原 planRoom 的锚点逻辑（spawn 位置变化检测、queue 清空、site 移除）
 * 和所有 prep 计算（completedKeys、occupiedSet、distance field 等）。
 * 完成后写入 planStageData 到 globalCache，设置 planStage=1。
 */
function planStage0Prep(
  snapshot: RoomSnapshot,
  ctx: TickContext,
  roomMem: RoomMemory,
  layout: NonNullable<RoomMemory["layout"]>,
): void {
  const room = Game.rooms[snapshot.roomName];
  if (!room) return;

  // 确定锚点 — 优先使用 live spawn 位置；spawn 被毁时回退到存储锚点（紧急重建）。
  if (snapshot.spawns.length > 0) {
    const spawn = snapshot.spawns[0]!;
    const anchorPacked = packPos(spawn.pos.x, spawn.pos.y);

    // 首次设置锚点，或 spawn 重建在新位置时更新锚点。
    if (layout.anchor === undefined) {
      layout.anchor = anchorPacked;
      const candidateInput = evaluateCandidate(
        room,
        getTemplateById(layout.templateId),
        spawn.pos.x,
        spawn.pos.y,
      );
      if (candidateInput) {
        layout.anchorScore = scoreCandidate(candidateInput);
      }

      // Phase 3 诊断：Distance Transform 锚点质量评估。
      {
        const terrain = room.getTerrain();
        const getTerrain = (x: number, y: number): boolean =>
          terrain.get(x, y) === TERRAIN_MASK_WALL;
        const field = computeDistanceField(getTerrain);
        const exits = room.find(FIND_EXIT).map(p => ({ x: p.x, y: p.y }));
        const sources = snapshot.sources.map(s => ({ x: s.pos.x, y: s.pos.y }));
        const controller = snapshot.controller
          ? { x: snapshot.controller.pos.x, y: snapshot.controller.pos.y }
          : undefined;
        const mineral = snapshot.minerals[0]
          ? { x: snapshot.minerals[0]!.pos.x, y: snapshot.minerals[0]!.pos.y }
          : undefined;

        const diagnosis = diagnoseAnchor(spawn.pos.x, spawn.pos.y, {
          field,
          sources,
          controller,
          exits,
          mineral,
          getTerrain,
        });
        log.info(
          "layout-planner",
          `[layout] anchor diagnosis ${snapshot.roomName}: ` +
            `rank ${diagnosis.rank}/${diagnosis.total}, ` +
            `score ${diagnosis.candidate.score.toFixed(1)}, ` +
            `openness ${diagnosis.candidate.openness}, ` +
            `blocked ${diagnosis.candidate.blockedCells}, ` +
            `srcDist ${diagnosis.candidate.avgSourceDist.toFixed(1)}`,
        );
      }
    } else if (layout.anchor !== anchorPacked) {
      layout.anchor = anchorPacked;
      const segData = getRoomLayoutData(snapshot.roomName);
      segData.overrides = {};
      segData.blocked = {};
      markLayoutDirty();
      layout.revision++;
      // 锚点变化意味着所有旧坐标失效 — 清空 buildQueue，由下次规划重建。
      roomMem.buildQueue = [];
      // 同步移除按旧锚点创建的 construction site（孤儿 site 根治）。
      for (const site of snapshot.myConstructionSites) {
        site.remove();
      }
    }
  } else if (layout.anchor === undefined) {
    // 无 spawn 且无存储锚点 — 初始 bootstrap 前的正常状态，无法规划。
    return;
  }

  // 目标清单缺口审计 — 单一真相源（CONTROLLER_STRUCTURES 派生）对照已建结构 +
  // 我方在建 site + queued/blocked 队列任务。缺口 > 0 即真实未达成（audit 已把队列
  // 任务计入已有，缺口不会因队列存在而误报）：shouldPlan 据此强制规划（不等
  // nextPlanTick，受 nextGapPlanTick 节流）；落盘 layoutGaps 供控制台采样。
  const queue = roomMem.buildQueue ?? [];
  const gaps = auditStructureGaps(snapshot, queue);
  // link 角色感知（2026-08-02）：总数满足但角色分布错（死资产）时暴露真实缺口。
  const linkRoleRanges = resolveLinkRoleRanges(CONFIG.economy.link);
  mergeLinkRoleGaps(gaps, auditLinkRoleGaps(snapshot, queue, linkRoleRanges));
  // 死资产检测（2026-08-02）：source link 持续 500t 三重校验失败 → 触发规划。
  // deadAssetLink key 值为死资产数量，触发 shouldPlan；拆改走受限拆改通道。
  const deadAssets = getDeadAssetLinks(ctx.tick);
  if (deadAssets.length > 0) {
    gaps.deadAssetLink = deadAssets.length;
  }
  recordLayoutGaps(snapshot.roomName, gaps);

  // 检查触发条件。
  if (!shouldPlan(layout, ctx.tick, snapshot, gaps)) return;

  // 执行规划 — stage 0 开始。
  layout.state = "building";

  const anchor = unpackPos(layout.anchor);

  // D2 归位：规划数据预构建委托 domain 纯函数（已完成 key/计数/占用/障碍/
  // 验证选项/去重索引/link 队列计数）。
  const planData = buildStage0PlanData({
    snapshot,
    anchor,
    queue,
    globalSiteCount: ctx.globalSiteCount,
    maxNormalLaneSites: CONFIG.construction.maxNormalLaneSites,
    // link 角色半径的唯一注入点：放置搜索半径与运行时分类必须同源。
    linkRoleRanges: resolveLinkRoleRanges(CONFIG.economy.link),
  });

  // 阻塞黑名单：清理过期条目。
  const segBlocked = getRoomLayoutData(snapshot.roomName).blocked ?? {};
  for (const [blockedKey, entry] of Object.entries(segBlocked)) {
    if (ctx.tick >= entry.retryAt) {
      delete segBlocked[blockedKey];
      markLayoutDirty();
    }
  }

  // 写入 planStageData — stages 1-3 共享。
  setPlanStageData(snapshot.roomName, {
    startTick: ctx.tick,
    ...planData,
    segBlocked,
    tasksAdded: false,
    targetingChanged: false,
    capRejected: 0,
  });

  // 推进到 stage 1。
  layout.planStage = 1;
}

/**
 * Stage 1：核心结构 — constraint 模式（placeStructures）或 template 模式（blueprintToTasks + relocation）。

 * 从 planStageData 读取 stage 0 产出的 anchor、occupiedSet、validationOptions 等，
 * 入队核心结构任务，推进到 stage 2。
 */
function planStage1Core(
  snapshot: RoomSnapshot,
  ctx: TickContext,
  roomMem: RoomMemory,
  layout: NonNullable<RoomMemory["layout"]>,
  data: PlanStageData,
): void {
  const room = Game.rooms[snapshot.roomName];
  if (!room) return;

  const queue = roomMem.buildQueue ?? [];
  const segData = getRoomLayoutData(snapshot.roomName);

  // D2 归位：核心结构规划委托 domain 纯函数（constraint/template 双模式 +
  // 失效 cell relocation 决策）。segment 覆盖写由系统侧落地并统一标脏。
  const result = planCoreStage({
    mode: resolveLayoutMode(Memory.rooms[snapshot.roomName]?.layout?.mode, CONFIG.layout.mode),
    blueprint: getTemplateById(Memory.rooms[snapshot.roomName]?.layout?.templateId),
    snapshot,
    room,
    anchor: data.anchor,
    occupiedSet: data.occupiedSet,
    validationOptions: data.validationOptions,
    existingKeys: data.existingKeys,
    existingPositions: data.existingPositions,
    segBlocked: data.segBlocked,
    overrides: new Map(Object.entries(segData.overrides ?? {})),
    queue,
    maxBackgroundQueued: CONFIG.construction.maxBackgroundQueuedPerRoom,
    nowTick: ctx.tick,
    capStats: data,
    onShortfall: shortfalls => {
      for (const s of shortfalls) {
        log.warn(
          "layout",
          `placement shortfall in ${s.roomName ?? "?"}: ${s.type} need ${s.needed} placed ${
            s.placed
          }`,
        );
      }
    },
  });
  if (result.tasksAdded) data.tasksAdded = true;
  const overrideKeys = Object.keys(result.overrideWrites);
  if (overrideKeys.length > 0) {
    segData.overrides ??= {};
    for (const key of overrideKeys) {
      segData.overrides[key] = result.overrideWrites[key]!;
    }
    markLayoutDirty();
  }

  roomMem.buildQueue = queue;
  layout.planStage = 2;
}

/**
 * Stage 2：物流结构 — source/controller container + link 网络 + extractor + mineral container。

 * Link 槽位按 RCL 分级分配（2026-08-02 修订）：
 *   RCL5 source+controller（controller 优先于 storage，避免 storage 几何失败连累升级链）
 *   RCL6 +storage, RCL7 维持, RCL8 +source2+spawn（第六槽不设虚假 hub 需求）
 * 推进到 stage 3。
 */
function planStage2Logistics(
  snapshot: RoomSnapshot,
  ctx: TickContext,
  roomMem: RoomMemory,
  layout: NonNullable<RoomMemory["layout"]>,
  data: PlanStageData,
): void {
  const room = Game.rooms[snapshot.roomName];
  if (!room) return;

  const queue = roomMem.buildQueue ?? [];
  const tryAddTask = makeTryAddTask(data, queue);

  // D2 归位：物流结构规划委托 domain 纯函数（container/link 槽位分配/
  // extractor/mineral container；link 几何受限 fallback 以标记位返回，
  // 系统侧据此记录受限冷却）。
  const result = planLogisticsStage({
    snapshot,
    room,
    validationOptions: data.validationOptions,
    queuedLinks: data.queuedLinks,
    linkConstrained: isLinkConstrainedDomain(
      globalCache().linkConstrained,
      snapshot.roomName,
      ctx.tick,
    ),
    tryAdd: tryAddTask,
  });
  data.queuedLinks = result.queuedLinks;
  if (result.tasksAdded) data.tasksAdded = true;
  if (result.targetingChanged) data.targetingChanged = true;
  if (result.controllerGeometryBlocked && result.storageGeometryBlocked) {
    markLinkConstrained(snapshot.roomName, ctx.tick);
    log.info(
      "layout-planner",
      `[layout] link constrained in ${snapshot.roomName}: ` +
        `controller + storage link geometry blocked, retry after ${1000}t`,
    );
  }

  // 3.6 受限拆改：死资产 link 检测到替代位置后创建拆改计划。
  // 流程：死资产检测就绪（getDeadAssetLinks 持续 500t 三重校验失败）→ 替代位置由
  // createSourceLinkTasks 搜索（死 link 不可喂 → findAdjacentBuildable 找新位置 →
  // 替代任务已入队）→ 此处登记拆改计划，跟踪「替代建成 → 验证灌能 → destroy 旧 link」。
  // 门禁（避免空转）：冷却（DISMANTLE_COOLDOWN=1000t）；战时暂停（defense 不新建计划）；
  // 替代任务必须存在（本周期未入队 → 跳过）；已有计划不重复创建。
  // 执行与验证由 construction-manager 负责（每 tick 消费 dismantlePlans）。
  {
    const deadAssets = getDeadAssetLinks(ctx.tick);
    if (
      deadAssets.length > 0 &&
      !isRoomInDefense(Memory.rooms[snapshot.roomName]?.colonyState) &&
      !isDismantleOnCooldownDomain(globalCache().lastDismantleTick, snapshot.roomName, ctx.tick)
    ) {
      const existingPlans = globalCache().dismantlePlans ?? new Map();
      for (const deadLinkId of deadAssets) {
        if (existingPlans.has(deadLinkId)) continue;
        // 死资产 link 必须属于本房（跨房死资产由各自 layout-planner 处理）。
        if (!snapshot.links.some(l => l.id === deadLinkId)) continue;
        const candidate = Game.getObjectById(deadLinkId) as StructureLink | null;
        if (candidate?.structureType !== STRUCTURE_LINK || !candidate.my) continue;
        const deadLink = candidate;
        // 在 queue 中找到紧邻同一 source 的 queued 状态替代任务。
        // 安全性：死资产 link 是已建成 structure，不会有对应 queued 任务；
        // 若替代任务已 done（建成）且灌能，死资产已被清除不会走到这里；
        // 若替代任务已 done 但未灌能（替代也是死资产），createSourceLinkTasks
        // 不会再创建新任务 → 无 queued 任务 → 不创建拆改计划 → 由 fallback 路径处理。
        const replacementTask = findReplacementForDeadLink(deadLink, snapshot, queue);
        if (!replacementTask) continue;
        roomMem.dismantleCount = (roomMem.dismantleCount ?? 0) + 1;
        createDismantlePlan(
          deadLinkId,
          snapshot.roomName,
          replacementTask.key,
          { x: replacementTask.pos.x, y: replacementTask.pos.y },
          ctx.tick,
        );
        log.info(
          "layout-planner",
          `[layout] dismantle plan created: dead link ${deadLinkId} in ${snapshot.roomName}, ` +
            `replacement at (${replacementTask.pos.x},${replacementTask.pos.y})`,
        );
      }
    }
  }

  // RCL8 历史超配：controller 旁多余 Link 先由 link-system 排空，这里只拆空壳。
  // 每房沿用 1000t 拆改冷却，一次一条，保留距 controller 最近的有效入口。
  if (
    snapshot.rcl >= 8 &&
    !isRoomInDefense(Memory.rooms[snapshot.roomName]?.colonyState) &&
    !isDismantleOnCooldownDomain(globalCache().lastDismantleTick, snapshot.roomName, ctx.tick)
  ) {
    const liveLinks = getLiveLinks(snapshot);
    const surplusIds = findSurplusControllerLinks(
      { ...snapshot, links: liveLinks },
      resolveLinkRoleRanges(CONFIG.economy.link),
    );
    for (const id of surplusIds) {
      const link = liveLinks.find(l => l.id === id);
      if (!link || link.store.getUsedCapacity(RESOURCE_ENERGY) > 0) continue;
      if (link.destroy() === OK) {
        recordDismantleStart(snapshot.roomName, ctx.tick);
        log.info(
          "layout-planner",
          `[layout] removed surplus controller link ${id} in ${snapshot.roomName}`,
        );
      }
      break;
    }
  }

  roomMem.buildQueue = queue;
  layout.planStage = 3;
}

/**
 * Stage 3：道路 + spawn 重建 + 收尾。

 * - planRoads 生成道路任务
 * - 紧急 spawn 重建（无 spawn 且 anchor 已设置）
 * - rotateTraffic 数据轮换
 * - 更新 buildQueue、revision、nextPlanTick（带房间相位偏移）
 * - 重置 planStage=0 + 清 planStageData
 */
function planStage3RoadsAndFinalize(
  snapshot: RoomSnapshot,
  ctx: TickContext,
  roomMem: RoomMemory,
  layout: NonNullable<RoomMemory["layout"]>,
  data: PlanStageData,
): void {
  const room = Game.rooms[snapshot.roomName];
  if (!room) return;

  const queue = roomMem.buildQueue ?? [];
  const { anchor, occupiedSet, existingKeys, existingPositions, segBlocked } = data;
  const isBlacklisted = (key: string): boolean => segBlocked[key] !== undefined;

  // 未来 link 角色的预留格 —— 根因：引擎按 RCL 门控 link 槽位（5:2／6:3／7:4／8:6），
  // 而道路 RCL2 就开始按棋盘格占地；不预留则等槽位到位时 storage/controller 邻域已铺死
  // （线上 W8N3：storage 的 ≤2 环 24 格全被 extension/road/lab 占满）。
  // 占用口径并入「已排队/阻塞的任务」，避免把格预留给一条已经排队的路、白让一格。
  const reserveOccupancy = new Set<number>(occupiedSet);
  for (const t of queue) {
    if (t.state === "queued" || t.state === "blocked") {
      reserveOccupancy.add(packPos(t.pos.x, t.pos.y));
    }
  }
  const linkReserve = computeLinkReserveCells({
    snapshot,
    queue,
    terrain: room.getTerrain(),
    occupiedSet: reserveOccupancy,
    ranges: resolveLinkRoleRanges(CONFIG.economy.link),
  });

  // 3.9-5. 道路规划。
  // 【D-1/D-2 修复】从 system 层注入 globalCache 数据（交通热度 + 路径缓存），
  // domain 层不再直读 globalCache。
  {
    const g = globalCache();
    const currentTraffic = g.roomTraffic?.[snapshot.roomName];
    const prevTraffic = g.prevRoomTraffic?.[snapshot.roomName];
    // 构建路径缓存接口实现，注入给 domain 层。
    const corridorCacheStore: CorridorPathCacheStore | undefined = (() => {
      const cache = g;
      return {
        ensureMap() {
          if (cache.corridorPathCache === undefined) cache.corridorPathCache = new Map();
        },
        get(roomName: string) {
          return cache.corridorPathCache?.get(roomName);
        },
        set(roomName: string, entry: import("../../kernel/global-cache").CorridorPathCacheEntry) {
          if (!cache.corridorPathCache) cache.corridorPathCache = new Map();
          cache.corridorPathCache.set(roomName, entry);
        },
      };
    })();
    const roadTasks = planRoads({
      snapshot,
      room,
      blueprint: getTemplateById(Memory.rooms[snapshot.roomName]?.layout?.templateId),
      anchor,
      occupiedSet,
      queue,
      existingKeys,
      tick: ctx.tick,
      currentTraffic,
      prevTraffic,
      corridorCacheStore,
      // 走廊寻路走帝国预算服务（optional 档 = 引擎缺省 2000 ops，road-planner
      // 原行为）—— domain 层不再直调 PathFinder.search，预算账本全覆盖（评审修正 3）。
      corridorPathFnFactory: protectedPositions => {
        // 每规划周期只构建一次 CostMatrix（N 个走廊对复用一次 50x50 扫描）。
        const cost = buildCorridorCostMatrix(snapshot, room, protectedPositions);
        return (from, to) => {
          const ret = budgetedPathSearch(
            new RoomPosition(from.x, from.y, from.roomName),
            { pos: new RoomPosition(to.x, to.y, to.roomName), range: 1 },
            "optional",
            { plainCost: 2, swampCost: 10, roomCallback: () => cost },
          );
          // 帝国预算拒签 → 空路径：本轮走廊规划跳过，下一规划周期重算。
          return ret ? ret.path.map(p => ({ x: p.x, y: p.y })) : [];
        };
      },
      linkReserve,
    });
    for (const task of roadTasks) {
      const posKey = `${task.pos.x},${task.pos.y}`;
      if (existingKeys.has(task.key) || existingPositions.has(posKey)) continue;
      if (isBlacklisted(task.key)) continue;
      // 队列治理：道路是背景任务（priority 3），直达 push 也受硬上限约束。
      const backgroundQueued = queue.filter(
        t => (t.state === "queued" || t.state === "blocked") && t.priority >= 2,
      ).length;
      if (backgroundQueued >= CONFIG.construction.maxBackgroundQueuedPerRoom) {
        data.capRejected++;
        break;
      }
      queue.push(task);
      task.queuedAt = ctx.tick;
      existingKeys.add(task.key);
      existingPositions.add(posKey);
      data.tasksAdded = true;
    }
  }

  // 3.9-6. 枢纽道路联动 — 物流枢纽结构（spawn/storage/terminal/factory/lab/link）
  // 邻格预铺 1-2 条 road，不等热度采样（W7N4 实证滞后病灶：RCL8 满配后 ext 邻路率 32%）。
  // 门禁（预算感知 + 规模感知）：仅 RCL6+（terminal/lab 时代城区成型）；必须有 storage
  // （无 storage 贫困房额外 builder 需求会延迟 harvester 重建 — RCL5 脉冲世界 1500t
  // 未恢复实证）；经济承压（economyPressure >= 0.5 / recovery）不铺。
  // 基于已建枢纽（snapshot）而非排队任务 — 修复「结构建成后路网滞后」本体。
  const economyOk = (Memory.rooms[snapshot.roomName]?.economyPressure ?? 0) < 0.5;
  if (economyOk && !snapshot.needsRecovery && snapshot.rcl >= 6 && snapshot.storage) {
    planHubRoads(
      snapshot,
      room,
      anchor,
      // hub 路把预留格视作已占用 —— 与核心路/流量路/走廊路同一让位口径。
      linkReserve.size === 0 ? occupiedSet : new Set([...occupiedSet, ...linkReserve]),
      queue,
      existingKeys,
      existingPositions,
      isBlacklisted,
    );
  }

  // ── 紧急 spawn 重建（D2 归位：决策下沉 domain，入队与日志在系统侧）──
  const rebuild = planSpawnRebuild({
    hasSpawn: snapshot.spawns.length > 0,
    anchor,
    existingKeys,
    getTerrain: (x, y) => room.getTerrain().get(x, y) === TERRAIN_MASK_WALL,
    occupiedSet,
  });
  if (rebuild?.kind === "stuck") {
    log.warn(
      "layout-planner",
      `[layout] WARN: spawn rebuild stuck in ${snapshot.roomName}, ` +
        `no relocation position found near anchor`,
    );
  } else if (rebuild) {
    if (rebuild.kind === "relocated") {
      log.info(
        "layout-planner",
        `[layout] spawn rebuild: anchor (${anchor.x},${anchor.y}) blocked, ` +
          `relocating to (${rebuild.pos.x},${rebuild.pos.y}) in ${snapshot.roomName}`,
      );
    }
    const spawnKey = "constraint.spawn.01";
    queue.push({
      key: spawnKey,
      pos: { x: rebuild.pos.x, y: rebuild.pos.y, roomName: snapshot.roomName },
      structureType: STRUCTURE_SPAWN,
      priority: 0,
      state: "queued",
      attempts: 0,
      retryAt: 0,
      queuedAt: ctx.tick,
    });
    existingKeys.add(spawnKey);
    existingPositions.add(`${rebuild.pos.x},${rebuild.pos.y}`);
    data.tasksAdded = true;
    data.targetingChanged = true;
  }

  // 交通数据轮换（无论 RCL 都执行，确保 RCL4 时已有 prevTraffic 可用）。
  // 【D-1 修复】轮换逻辑在 system 层实现，domain 层不再直读 globalCache。
  {
    const g = globalCache();
    const currentTraffic = g.roomTraffic?.[snapshot.roomName];
    if (currentTraffic) {
      if (!g.prevRoomTraffic) g.prevRoomTraffic = {};
      g.prevRoomTraffic[snapshot.roomName] = { ...currentTraffic };
    }
    if (g.roomTraffic) {
      g.roomTraffic[snapshot.roomName] = {};
    }
  }

  roomMem.buildQueue = queue;

  // 队列治理观测：本周期背景任务上限拒绝计数（每规划周期至多一条日志）。
  if (data.capRejected > 0) {
    log.info(
      "layout-planner",
      `[layout] queue cap reached in ${snapshot.roomName}: rejected ${data.capRejected} ` +
        `background candidates (max ${CONFIG.construction.maxBackgroundQueuedPerRoom})`,
    );
  }

  // 仅在影响 creep 目标选择的结构入队时递增 revision。
  if (data.targetingChanged) {
    layout.revision++;
  }

  // 更新规划时间戳和 RCL 跟踪。
  // nextPlanTick 加房间名哈希偏移 — 消除「N 个房每 50 tick 同一 tick 扎堆重规划」
  // 的 CPU 尖峰（roomPhase 与 systemPhase 同 DJB-like 哈希算法）。首次初始化不加偏移 —
  // 房间刚建立时需立即规划。
  // 2026-08-01 目标清单闭环：用更新后队列重算缺口（本周期新任务已入队，缺口应闭合）；
  // 缺口仍存在 = 受限地形放置失败 → GAP_RETRY_INTERVAL(500) 慢速重试，避免每 50 tick
  // 空转重规划（W7N3 实证病灶）；缺口闭合 → 恢复正常 planInterval。nextGapPlanTick 同步
  // 节流 gap-force，防止下 tick 立即被缺口强制触发抵消慢速节流。
  const gapsAfter = auditStructureGaps(snapshot, roomMem.buildQueue);
  // link 角色感知（同 stage 0 入口）：合并角色缺口，暴露死资产/角色分布错。
  mergeLinkRoleGaps(
    gapsAfter,
    auditLinkRoleGaps(snapshot, roomMem.buildQueue, resolveLinkRoleRanges(CONFIG.economy.link)),
  );
  recordLayoutGaps(snapshot.roomName, gapsAfter);
  // 布局可观测通道重新接线。metrics.ts 此前**零调用点**（dist 里连 "layoutMetrics" 字样都没有），
  // 而 Memory.kernel.layoutMetrics 里躺着旧二进制留下的化石值 —— 读者（包括今天的我）会把它当现值。
  // 只写在能拿到真输入的地方；minCut 未算完时靠 defenseCutComplete 标出"防御两格是占位"。
  recordLayoutMetrics(snapshot, gapsAfter, ctx.tick, roomMem);
  const gapsOpen = Object.keys(gapsAfter).length > 0;
  const interval = gapsOpen ? GAP_RETRY_INTERVAL : CONFIG.layout.planInterval;
  layout.nextPlanTick = ctx.tick + interval + roomPhase(snapshot.roomName, interval);
  if (gapsOpen) {
    layout.nextGapPlanTick = ctx.tick + GAP_RETRY_INTERVAL;
  } else {
    delete layout.nextGapPlanTick;
  }
  roomMem.lastRcl = snapshot.rcl;

  // 收尾 — 重置 planStage + 清 planStageData。
  layout.planStage = 0;
  clearPlanStageData(snapshot.roomName);
}

/**
 * D2 归位：枢纽道路联动纯函数已下沉到 domain/layout/planner.ts。
 * 系统侧薄壳——从 snapshot 组装参数委托给纯函数。
 */
function planHubRoads(
  snapshot: import("../../kernel/contracts").RoomSnapshot,
  room: Room,
  anchor: { x: number; y: number },
  occupiedSet: ReadonlySet<number>,
  queue: BuildTask[],
  existingKeys: Set<string>,
  existingPositions: Set<string>,
  isBlacklisted: (key: string) => boolean,
): void {
  const hubs: { x: number; y: number }[] = [
    ...snapshot.spawns.map(s => ({ x: s.pos.x, y: s.pos.y })),
    ...snapshot.labs.map(s => ({ x: s.pos.x, y: s.pos.y })),
    ...snapshot.links.map(s => ({ x: s.pos.x, y: s.pos.y })),
  ];
  if (snapshot.storage) hubs.push({ x: snapshot.storage.pos.x, y: snapshot.storage.pos.y });
  if (snapshot.terminal) hubs.push({ x: snapshot.terminal.pos.x, y: snapshot.terminal.pos.y });
  if (snapshot.factory) hubs.push({ x: snapshot.factory.pos.x, y: snapshot.factory.pos.y });

  planHubRoadsDomain(
    snapshot.roomName,
    hubs,
    anchor,
    room.getTerrain(),
    occupiedSet,
    queue,
    existingKeys,
    existingPositions,
    isBlacklisted,
  );
}

/**
 * D2 归位：shouldPlan 纯函数已下沉到 domain/layout/planner.ts。
 * 系统侧薄壳——从 Memory/快照提取参数委托给纯函数。
 */
function shouldPlan(
  layout: NonNullable<RoomMemory["layout"]>,
  tick: number,
  snapshot: import("../../kernel/contracts").RoomSnapshot,
  gaps: StructureGaps,
): boolean {
  const roomMem = Memory.rooms[snapshot.roomName];
  const emergency = assessEmergencyRebuild(snapshot);
  const queue = roomMem?.buildQueue ?? [];
  const hasPendingEmergencyTask =
    emergency.any &&
    queue.some(
      t => (t.state === "queued" || t.state === "site") && isEmergencyTask(t, snapshot, emergency),
    );
  return shouldPlanDomain(
    layout.state,
    layout.nextPlanTick,
    layout.nextGapPlanTick,
    layout.anchor !== undefined,
    Object.keys(gaps).length > 0,
    tick,
    roomMem?.lastRcl,
    snapshot.rcl,
    emergency.any,
    hasPendingEmergencyTask,
  );
}

/**
 * 目标清单缺口落盘（观测通道）：Memory.kernel.layoutGaps[roomName] = type → 缺口数。

 * 缺口集合变化时写入，稳定态不产生序列化抖动；缺口闭合后删除该房条目（不留历史）。
 */
function recordLayoutGaps(roomName: string, gaps: StructureGaps): void {
  Memory.kernel ??= {};
  const prev = Memory.kernel.layoutGaps?.[roomName];
  const keys = Object.keys(gaps);
  if (keys.length === 0) {
    if (prev !== undefined) {
      const store = (Memory.kernel.layoutGaps ??= {});
      delete store[roomName];
    }
    return;
  }
  if (prev === undefined || Object.keys(prev).length !== keys.length) {
    const store = (Memory.kernel.layoutGaps ??= {});
    store[roomName] = { ...gaps };
    return;
  }
  for (const k of keys) {
    if (prev[k] !== gaps[k]) {
      const store = (Memory.kernel.layoutGaps ??= {});
      store[roomName] = { ...gaps };
      return;
    }
  }
}

// ─── 拆改辅助 ─────────────────────────────────────────

/**
 * 为死资产 link 找到对应的替代 build task。
 * 关联逻辑：死资产 link 紧邻某 source → createSourceLinkTasks 为同一 source 生成替代
 * 任务（key = `logistics.link.source.<sourceId>`）；本函数遍历 queue 中 queued 状态的
 * link 任务，找到紧邻同一 source 的任务作为替代。死 link 不紧邻 source（异常，死资产判定
 * 要求 role=source）或 queue 无 queued 替代任务时返回 undefined。
 * 导出便于单测覆盖关联逻辑（2026-08-02 review：曾因调用层用 existingKeys 过滤导致
 * 恒为空，已修复并补测试）。
 */
export function findReplacementForDeadLink(
  deadLink: { pos: { x: number; y: number } },
  snapshot: RoomSnapshot,
  newLinkTasks: readonly BuildTask[],
): BuildTask | undefined {
  // 找到死 link 紧邻的 source（range <= 1）。
  const adjacentSource = snapshot.sources.find(
    s => Math.abs(s.pos.x - deadLink.pos.x) <= 1 && Math.abs(s.pos.y - deadLink.pos.y) <= 1,
  );
  if (!adjacentSource) return undefined;
  // 替代任务紧邻同一 source（但位置不同 — occupiedSet 排除了死 link 位置）。
  // 只匹配 queued 状态：done 表示替代 link 已建成，此时死资产仍在说明替代也是
  // 死资产 → 不应创建拆改计划（应由 fallback 路径 markLinkConstrained 处理）。
  return newLinkTasks.find(
    t =>
      t.structureType === STRUCTURE_LINK &&
      t.state === "queued" &&
      Math.abs(t.pos.x - adjacentSource.pos.x) <= 1 &&
      Math.abs(t.pos.y - adjacentSource.pos.y) <= 1,
  );
}

// ─── 布局指标落盘（重新接线）─────────────────────────────

/**
 * 把布局可观测指标写进 `Memory.kernel.layoutMetrics[room]`。
 * 全部输入都有真实来源：死资产 link 计时（link-system）、link 几何受限标记、
 * 本房累计拆改次数、min-cut 割集。**没有任何字段用 0 顶替"测不出来"**——
 * 那正是本模块上次变成化石时的样子。
 */
function recordLayoutMetrics(
  snapshot: RoomSnapshot,
  gaps: StructureGaps,
  tick: number,
  roomMem: RoomMemory,
): void {
  const minCut = roomMem.minCut;
  const positions: Array<{ x: number; y: number }> = [];
  if (minCut?.complete) {
    for (let i = 0; i + 1 < minCut.positions.length; i += 2) {
      positions.push({ x: minCut.positions[i]!, y: minCut.positions[i + 1]! });
    }
  }
  const metrics = computeLayoutMetrics(
    snapshot,
    gaps,
    auditLinkRoleSurplus(
      snapshot,
      roomMem.buildQueue ?? [],
      resolveLinkRoleRanges(CONFIG.economy.link),
    ),
    getDeadAssetLinks(tick).length,
    roomMem.dismantleCount ?? 0,
    isLinkConstrained(snapshot.roomName, tick),
    { cutPositions: positions, complete: !!minCut?.complete },
    MINCUT_ALGO_VERSION,
  );
  Memory.kernel ??= {};
  const store = (Memory.kernel.layoutMetrics ??= {});
  const prev = store[snapshot.roomName];
  // 仅变化时写（避免每 50 拍一次的序列化抖动）。
  if (
    prev === undefined ||
    prev.deadAssetRate !== metrics.deadAssetRate ||
    prev.linkUtilization !== metrics.linkUtilization ||
    prev.mvcGapCount !== metrics.mvcGapCount ||
    prev.linkRoleSurplus !== metrics.linkRoleSurplus ||
    prev.dismantleCount !== metrics.dismantleCount ||
    prev.linkConstrained !== metrics.linkConstrained ||
    prev.defenseWallRatio !== metrics.defenseWallRatio ||
    prev.defenseRampartWeakPoints !== metrics.defenseRampartWeakPoints ||
    prev.defenseAlgoVersion !== metrics.defenseAlgoVersion ||
    prev.defenseCutComplete !== metrics.defenseCutComplete
  ) {
    store[snapshot.roomName] = metrics;
  }
}
