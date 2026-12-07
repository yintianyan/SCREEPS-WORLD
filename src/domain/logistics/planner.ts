/** Empire Logistics Planner */

import type { SupplyContract } from "../economy/supply-contract";
import { isContractActive, computeCycleAmount } from "../economy/supply-contract";
import type { DemandNode } from "../operation/demand-node";
import { aggregateDemandNodes } from "../operation/demand-aggregation";
import type { SupplyNode } from "../operation/supply-node";
import type { TransportRequestV2, TransportEndpoint } from "./transport-request";
import { createRequest } from "./transport-request";
import type { Route } from "./route";
import { routeScore, isRouteUsable } from "./route";
import type { RouteCache } from "./route-cache";
import type { TransportPlan } from "./transport-plan";
import { transportCapabilityRejection } from "./transport-capability";
import type { EmpireCapacityResult } from "./capacity-planning";

// ─── Planner 输入 ─────────────────────────────────────────

/**
 * Planner 输入。
 */
export interface PlannerInput {
  /** 活跃 Supply Contracts。 */
  contracts: readonly SupplyContract[];
  /** 当前 Deficit 节点。 */
  deficits: readonly DemandNode[];
  /** 当前 Surplus 节点。 */
  surpluses: readonly SupplyNode[];
  /** 运力规划。 */
  capacity: EmpireCapacityResult;
  /** 可用路由缓存。 */
  routeCache: RouteCache;
  /** 威胁评估（room → threat 0..1）。 */
  threats: ReadonlyMap<string, number>;
  /** 当前 tick。 */
  tick: number;
}

// ─── 核心规划算法 ──────────────────────────────────────────

/**
 * Empire Logistics Planner。

 * 规划步骤：
 *   0. 聚合 Deficit（阶段 C/BIZ-2）：同一 (room, resource) 的多来源需求（registry 基础
 *      缺口 + warLogisticsDemand + tacticalSupplyDemands）先合并为一个交付义务，
 *      再进入索引与派单 —— 一个业务需求只产生一份订单
 *   1. 从 Contract 派生 Transport Request（派单前过运输能力闸：非能量资源
 *      收进 unsupported 拒绝列表，不创建永不可能按预期交付的请求）
 *   2. 从聚合后的 Deficit 派生 Ad-hoc Transport Request（同一能力闸）
 *   3. 评估每个 Request 的 Route
 *   4. 输出 Transport Plan（含 unsupported 拒绝列表，由系统层负责 Memory 计数）

 * 纯函数。
 */
export function planLogistics(input: PlannerInput): TransportPlan {
  const {
    contracts,
    deficits,
    surpluses,
    capacity: _capacity,
    routeCache,
    threats: _threats,
    tick,
  } = input;

  // 阶段 C（BIZ-2）：显式聚合替代 last-write-wins 与 ad-hoc 分叉。聚合后同一
  // (room, resource) 只剩一个节点，下方索引键天然唯一 —— last-write-wins 的 set
  // 保留作防御，但不再承担"丢弃先写来源"的语义。合同派单（步骤 1）因此对合并后
  // 的共享 remaining 派单，ad-hoc（步骤 2）不再对同一业务需求重复下单。
  const aggregatedDeficits = aggregateDemandNodes(deficits);

  const requests: TransportRequestV2[] = [];
  const routes: Route[] = [];
  // 能力闸拒绝列表（BIZ-1）：非能量资源在此显式拦截，由系统层遍历计数落账。
  const unsupported: {
    resource: ResourceConstant;
    origin: string;
    amount: number;
    reason: string;
  }[] = [];
  let totalCost = 0;
  let totalRisk = 0;
  let expectedDelivery = 0;

  // 供需索引：合同派单必须对着**当前**的供给/需求节点，而不是签发时的那一对。
  // 同一源/目标的多条合同共享额度，防止各自独立计算后合计越过安全储备。
  const supplyIndex = new Map<string, SupplyNode>();
  for (const supply of surpluses) supplyIndex.set(`${supply.room}|${supply.resource}`, supply);
  // 索引输入为聚合后节点：同键只出现一次，set 覆盖语义退化为幂等写（见上方聚合注释）。
  const demandIndex = new Map<string, DemandNode>();
  for (const demand of aggregatedDeficits)
    demandIndex.set(`${demand.room}|${demand.resource}`, demand);
  const claimedSupply = new Map<string, number>();
  const claimedDemand = new Map<string, number>();

  // 步骤 1: 从 Contract 派生 Request
  for (const contract of contracts) {
    if (!isContractActive(contract.status)) continue;

    // 能力闸（BIZ-1）：放在供需索引查找之前，省掉注定无用的查询；isContractActive
    // 保留在前（终态合同连拒绝都不计）。拒绝条目不创建请求、不占用 claimedSupply/
    // claimedDemand 额度 —— 额度只该被真实可执行的请求消耗。
    const rejection = transportCapabilityRejection(contract.resource);
    if (rejection) {
      unsupported.push({
        resource: contract.resource,
        origin: contract.id,
        // 闸门点在供需夹紧之前，取合同自身的理论周期量（与主路径同一公式，未夹紧）。
        amount: computeCycleAmount(contract, 100),
        reason: rejection,
      });
      continue;
    }

    const supplyKey = `${contract.sourceRoom}|${contract.resource}`;
    const demandKey = `${contract.targetRoom}|${contract.resource}`;
    const supply = supplyIndex.get(supplyKey);
    const demand = demandIndex.get(demandKey);
    // 供需任一消失 ⇒ 这条合同当前没有可执行的现实基础。合同本身由 specialization-planner
    // 的宽限窗口负责清理；这里只保证不继续派单（旧实现无条件派单，需求消失后仍永久抽源房）。
    if (!supply || !demand) continue;

    const demandLeft = Math.max(0, demand.remaining - (claimedDemand.get(demandKey) ?? 0));
    if (demandLeft <= 0) continue;

    // 安全储备：取合同声明与供给节点自带 safety 的较大者 —— 两者都是“不许抽走”的地板。
    const reserve = Math.max(contract.minimumReserve, supply.safety);
    const supplyLeft = Math.max(
      0,
      supply.available - supply.reserved - reserve - (claimedSupply.get(supplyKey) ?? 0),
    );
    if (supplyLeft <= 0) continue;

    const cycleAmount = Math.min(computeCycleAmount(contract, 100), demandLeft, supplyLeft);
    if (cycleAmount <= 0) continue;
    claimedSupply.set(supplyKey, (claimedSupply.get(supplyKey) ?? 0) + cycleAmount);
    claimedDemand.set(demandKey, (claimedDemand.get(demandKey) ?? 0) + cycleAmount);

    const source: TransportEndpoint = {
      room: contract.sourceRoom,
      type: "storage",
    };
    const destination: TransportEndpoint = {
      room: contract.targetRoom,
      type: "storage",
    };

    const request = createRequest(
      contract.resource,
      cycleAmount,
      source,
      destination,
      contract.priority,
      "empire",
      tick + 2000,
      tick,
      contract.id,
    );
    requests.push(request);

    // 评估 Route
    const route = routeCache.get(contract.sourceRoom, contract.targetRoom);
    if (route && isRouteUsable(route.status)) {
      routes.push(route);
      totalCost += route.cost;
      totalRisk = Math.max(totalRisk, route.risk);
      expectedDelivery += Math.min(cycleAmount, route.successRate * cycleAmount);
    }
  }

  // 步骤 2: 从聚合后的 Deficit 派生 Ad-hoc Request（同键多来源已合并，不再重复下单）
  for (const deficit of aggregatedDeficits) {
    if (deficit.remaining <= 0) continue;

    // 能力闸（BIZ-1）：同合同路径，放在 findBestSupply 之前省掉无用查询。
    const rejection = transportCapabilityRejection(deficit.resource);
    if (rejection) {
      unsupported.push({
        resource: deficit.resource,
        origin: "deficit-adhoc",
        amount: deficit.remaining,
        reason: rejection,
      });
      continue;
    }

    // 找最优 supply
    const bestSupply = findBestSupply(deficit, surpluses, routeCache);
    if (!bestSupply) continue;

    const source: TransportEndpoint = {
      room: bestSupply.room,
      type: "storage",
    };
    const destination: TransportEndpoint = {
      room: deficit.room,
      type: "storage",
    };

    const request = createRequest(
      deficit.resource,
      deficit.remaining,
      source,
      destination,
      deficit.priority,
      "empire",
      deficit.deadline,
      tick,
      "deficit-adhoc",
    );
    requests.push(request);

    // 评估 Route
    const route = routeCache.get(bestSupply.room, deficit.room);
    if (route && isRouteUsable(route.status)) {
      routes.push(route);
      totalCost += route.cost;
      totalRisk = Math.max(totalRisk, route.risk);
      expectedDelivery += Math.min(deficit.remaining, route.successRate * deficit.remaining);
    }
  }

  // 步骤 3: 估算总时间
  const estimatedTime = routes.length > 0 ? Math.max(...routes.map(r => r.travelTime)) : 0;

  return {
    requests,
    assignments: [], // assignments 由系统侧在执行时创建
    routes,
    estimatedCost: totalCost,
    estimatedTime,
    risk: totalRisk,
    expectedDelivery: Math.floor(expectedDelivery),
    plannedAt: tick,
    reason: `planned ${requests.length} requests from ${contracts.filter(c => isContractActive(c.status)).length} contracts + ${aggregatedDeficits.length} deficits`,
    unsupported,
  };
}

// ─── 内部工具 ──────────────────────────────────────────────

/**
 * 找最优 supply（transferable 最大 + route 可用 + 距离最近）。
 */
function findBestSupply(
  deficit: DemandNode,
  surpluses: readonly SupplyNode[],
  routeCache: RouteCache,
): SupplyNode | undefined {
  let best: SupplyNode | undefined;
  let bestScore = -1;

  for (const supply of surpluses) {
    if (supply.resource !== deficit.resource) continue;
    if (supply.transferable <= 0) continue;

    const route = routeCache.get(supply.room, deficit.room);
    if (!route || !isRouteUsable(route.status)) continue;

    // 评分 = transferable × routeScore
    const score = supply.transferable * routeScore(route);
    if (score > bestScore) {
      bestScore = score;
      best = supply;
    }
  }

  return best;
}
