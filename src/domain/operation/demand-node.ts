/** Demand Node */

import type { RoomRegistryEntry } from "../strategy/room-registry";
import { estimateDeficitAmount } from "./allocation";
import type { OperationPriority, ResourceType } from "./agenda-item";

/**
 * 需求紧急度分级。
 * - critical: 生存级（colonyState=recovery/bootstrap 或 riskBuffer < 100）
 * - high: 高危（riskBuffer < 400）
 * - normal: 正常（riskBuffer < 1000）
 * - low: 低（riskBuffer ≥ 1000）
 */
export type Criticality = "critical" | "high" | "normal" | "low";

/**
 * Demand 来源类型 — 标识需求由哪条生产链写入。来源必须显式声明，
 * 下游不允许靠字段形状或写入顺序隐式区分生产链。
 * - registry: RoomRegistry 基础缺口（agenda-manager 经 buildDemandNodes 产出）
 * - war: WarPlan 预置物流需求（warLogisticsDemand 适配注入）
 * - tactical: Tactical Runtime 战术补给需求（tacticalSupplyDemands 适配注入）
 */
export type DemandSource = "registry" | "war" | "tactical";

/**
 * 单条来源记录 — 聚合节点 sources 清单的元素。
 */
export interface DemandSourceEntry {
  /** 来源类型。 */
  source: DemandSource;
  /** 来源标识（war = WarPlan 作战目标房；tactical = squadId；registry 通常省略）。 */
  ref?: string;
}

/**
 * Demand Node — 单房单资源的需求节点。
 */
export interface DemandNode {
  /** 房间名。 */
  room: string;
  /** 资源类型。 */
  resource: ResourceType;
  /** 需求来源（可选 — 兼容既有生产者；缺省按 registry 处理）。 */
  source?: DemandSource;
  /** 来源标识（可选）：war = WarPlan 作战目标房；tactical = squadId。 */
  sourceRef?: string;
  /**
   * 聚合后的来源清单（可选）：同一 (room, resource) 交付义务的全部原因。
   * 聚合节点必须填写；未聚合的单来源节点可省略。
   */
  sources?: ReadonlyArray<DemandSourceEntry>;
  /** 请求总量。 */
  requested: number;
  /** 优先级（由紧急度推导，0=最高）。 */
  priority: OperationPriority;
  /** 截止 tick（超过则过期）。 */
  deadline: number;
  /** 紧急度分级。 */
  criticality: Criticality;
  /** 已满足量（来自多个 Operation 的 deliveredAmount 之和）。 */
  fulfilled: number;
  /** 剩余需求量 = requested - fulfilled（≥ 0）。 */
  remaining: number;
  /** 首次发现 tick（用于 starvation 检测和 aging）。 */
  firstSeen: number;
  /** 最近更新 tick。 */
  timestamp: number;
}

/**
 * 生成稳定的需求业务 ID。稳定性要求：相同业务输入多次规划重跑产出同一 ID；
 * 身份与元数据分离 —— 身份只由业务键构成，来源等元数据不参与身份（理由见下）。
 * 格式 `demand:{room}:{resource}`。
 *
 * 稳定性依据：room + resource 是交付义务的稳定业务键 —— ID 是这两个字段的纯投影，
 * 不含 tick / 自增序号 / 来源组合。来源（registry/war/tactical）与 sourceRef 只是
 * 需求的元数据：来源组合跨周期会变（如 war 需求消失后聚合代表来源从 war 翻回
 * registry），source 参与 ID 会把同一交付义务的会计身份撕裂，故聚合节点的
 * 代表来源选取只影响可追溯性，不影响身份。
 *
 * TransportRequestV2.demandId（transport-request.createRequest）由本函数派生，
 * 义务身份单点定义在此 —— 会计绑定链依赖两处格式一致，改动本格式必须同步核查。
 *
 * 纯函数 — 不访问 Game/Memory。
 */
export function demandNodeId(node: Pick<DemandNode, "room" | "resource">): string {
  return `demand:${node.room}:${node.resource}`;
}

/**
 * 从 RoomRegistryEntry 派生 Demand Node。

 * 只在 needsAid=true 时创建。
 * 返回 undefined 表示该房间不产生需求节点。

 * @param entry 房间注册项
 * @param inTransitAmount 已在途量（来自活跃 Operation 的 requestedAmount - deliveredAmount）
 * @param tick 当前 tick
 * @param deadline 截止 tick（默认 tick + 2000）
 * @param firstSeen 首次发现 tick（用于 aging，默认 = tick）

 * 纯函数 — 不访问 Game/Memory。
 */
export function buildDemandNode(
  entry: RoomRegistryEntry,
  inTransitAmount: number,
  tick: number,
  deadline: number = tick + 2000,
  firstSeen: number = tick,
  resource: ResourceType = "energy",
): DemandNode | undefined {
  if (!entry.needsAid) return undefined;

  const requested = estimateDeficitAmount(entry, inTransitAmount);
  if (requested <= 0) return undefined;

  const criticality = deriveCriticality(entry);
  const priority = criticalityToPriority(criticality);

  return {
    room: entry.roomName,
    resource,
    source: "registry",
    requested,
    priority,
    deadline,
    criticality,
    fulfilled: inTransitAmount,
    remaining: Math.max(0, requested - inTransitAmount),
    firstSeen,
    timestamp: tick,
  };
}

/**
 * 批量构建 Demand Nodes。
 * 从 RoomRegistry + 在途量派生所有活跃需求节点。
 * 返回按 criticality 升序（critical 优先）排列的列表。

 * 纯函数 — 不访问 Game/Memory。
 */
export function buildDemandNodes(
  deficitRooms: readonly RoomRegistryEntry[],
  inTransitByTarget: ReadonlyMap<string, number>,
  tick: number,
  firstSeenByRoom: ReadonlyMap<string, number> = new Map(),
): DemandNode[] {
  const nodes: DemandNode[] = [];
  for (const entry of deficitRooms) {
    const inTransit = inTransitByTarget.get(entry.roomName) ?? 0;
    const firstSeen = firstSeenByRoom.get(entry.roomName) ?? tick;
    const node = buildDemandNode(entry, inTransit, tick, tick + 2000, firstSeen);
    if (node) nodes.push(node);
  }
  // 排序：critical 优先，同 criticality 按 remaining 降序
  nodes.sort((a, b) => {
    const ca = criticalityRank(a.criticality);
    const cb = criticalityRank(b.criticality);
    if (ca !== cb) return ca - cb;
    return b.remaining - a.remaining;
  });
  return nodes;
}

/**
 * 更新 Demand Node 的已满足量（部分满足）。
 * 返回新 Demand Node（不可变）。
 */
export function updateFulfillment(
  node: DemandNode,
  deliveredAmount: number,
  tick: number,
): DemandNode {
  const fulfilled = Math.min(node.requested, node.fulfilled + deliveredAmount);
  const remaining = Math.max(0, node.requested - fulfilled);
  return { ...node, fulfilled, remaining, timestamp: tick };
}

/**
 * 判断 Demand Node 是否已完全满足。
 */
export function isFulfilled(node: DemandNode): boolean {
  return node.remaining <= 0;
}

/**
 * 判断 Demand Node 是否处于饥饿状态（长期未被满足）。
 * 饥饿 = 非 critical 但 firstSeen 距今超过 starvationThreshold tick。
 */
export function isStarving(node: DemandNode, tick: number, starvationThreshold = 1000): boolean {
  if (node.criticality === "critical") return false; // critical 不算饥饿（它一直在最前面）
  if (node.remaining <= 0) return false; // 已满足
  return tick - node.firstSeen > starvationThreshold;
}

/**
 * 对饥饿的 Demand Node 应用 aging：提升优先级。
 * 每经过 starvationThreshold tick，priority 减 1（最高到 0）。
 */
export function applyAging(node: DemandNode, tick: number, starvationThreshold = 1000): DemandNode {
  if (node.remaining <= 0) return node;
  if (node.criticality === "critical") return node;

  const ageTicks = tick - node.firstSeen;
  const agingSteps = Math.floor(ageTicks / starvationThreshold);
  if (agingSteps <= 0) return node;

  const agedPriority = Math.max(0, node.priority - agingSteps) as OperationPriority;
  if (agedPriority === node.priority) return node;

  return { ...node, priority: agedPriority };
}

// ── 内部工具函数 ──────────────────────────────────────────

/**
 * 从房间状态推导紧急度。
 */
function deriveCriticality(entry: RoomRegistryEntry): Criticality {
  if (entry.isStruggling) return "critical";
  if (entry.riskBuffer < 100) return "critical";
  if (entry.riskBuffer < 400) return "high";
  if (entry.riskBuffer < 1000) return "normal";
  return "low";
}

/**
 * 紧急度 → 优先级映射。
 */
function criticalityToPriority(c: Criticality): OperationPriority {
  switch (c) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "normal":
      return 2;
    case "low":
      return 3;
  }
}

/**
 * 紧急度排序权重（用于 sort）。
 */
function criticalityRank(c: Criticality): number {
  switch (c) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "normal":
      return 2;
    case "low":
      return 3;
  }
}

/**
 * 计算所有 Demand Nodes 的总剩余需求量。
 */
export function sumDemandRemaining(nodes: readonly DemandNode[]): number {
  let sum = 0;
  for (const n of nodes) sum += n.remaining;
  return sum;
}
