/** Demand 聚合器 — 阶段 C（BIZ-2）：显式合并同 (room, resource) 的多来源需求。 */

import type { Criticality, DemandNode, DemandSourceEntry } from "./demand-node";

/**
 * 来源解析优先级：tactical > war > registry（数值越小优先级越高）。
 * 聚合节点的 source/sourceRef 取组内最高优先级来源，保证 demandNodeId 在聚合后
 * 仍指向"最能代表该义务"的来源。
 */
const SOURCE_PRECEDENCE: Record<string, number> = {
  tactical: 0,
  war: 1,
  registry: 2,
};

/** registry 兜底优先级 — SOURCE_PRECEDENCE.registry 的运行时读数（索引签名下
 * 取值恒为 number|undefined，聚合兜底需要具名常量而非非空断言）。 */
const REGISTRY_PRECEDENCE = SOURCE_PRECEDENCE.registry ?? 2;

/** criticality 严重度权重（数值越小越严重），用于取组内最重分级。 */
const CRITICALITY_SEVERITY: Record<Criticality, number> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

/**
 * 按 (room, resource) 聚合需求节点。
 *
 * 合并安全依据：DemandNode 是每周期从活状态重建的规划视图（非持久义务），
 * 同 (room, resource) 合并 = 一个交付义务、多个原因 —— 重建时合并无损；
 * 全部原因经 sources 清单可追溯。
 * 聚合前提：组内节点共享同一稳定业务 ID（见 demandNodeId），即同一交付
 * 义务的多个原因，数量可相加；不同业务 ID 是不同交付义务（受益方/资源/
 * 交付窗口不同），不可跨义务简单相加；优先级与截止时间差异不是拆分依据，
 * 同义务内取最急代表即可（见下方合并规则）。
 *
 * 合并规则：
 *   - requested / fulfilled / remaining = Σ
 *   - priority = min（0 最高）；criticality = 最重（critical > high > normal > low）
 *   - deadline / firstSeen = 最早；timestamp = 最晚
 *   - source / sourceRef = 组内最高优先级来源（tactical > war > registry，同优先级取先出现者）
 *   - sources = 全部来源清单（按输入顺序）
 *
 * 单节点输入原样直通（不复制）；空输入返回空数组。
 * 纯函数 — 不访问 Game/Memory。
 */
export function aggregateDemandNodes(deficits: readonly DemandNode[]): DemandNode[] {
  const groups = new Map<string, DemandNode[]>();
  for (const node of deficits) {
    const key = `${node.room}|${node.resource}`;
    const group = groups.get(key);
    if (group) group.push(node);
    else groups.set(key, [node]);
  }

  const aggregated: DemandNode[] = [];
  for (const group of groups.values()) {
    const sole = group[0];
    if (group.length === 1 && sole) {
      aggregated.push(sole);
    } else {
      aggregated.push(mergeDemandGroup(group));
    }
  }
  return aggregated;
}

/**
 * 合并同键需求组（组内 ≥ 2 条）。规则见 aggregateDemandNodes 的 JSDoc。
 */
function mergeDemandGroup(group: readonly DemandNode[]): DemandNode {
  const first = group[0];
  // 调用方保证组内 ≥1 条（length===1 && 有值才直通）；此守卫仅为通过索引类型检查。
  if (!first) throw new Error("mergeDemandGroup 需要非空需求组");
  let requested = 0;
  let fulfilled = 0;
  let remaining = 0;
  let priority = first.priority;
  let deadline = first.deadline;
  let firstSeen = first.firstSeen;
  let timestamp = first.timestamp;
  let criticality = first.criticality;
  let winner = first;
  let winnerPrecedence = sourcePrecedenceOf(first);
  const sources: DemandSourceEntry[] = [];

  for (const node of group) {
    requested += node.requested;
    fulfilled += node.fulfilled;
    remaining += node.remaining;
    if (node.priority < priority) priority = node.priority;
    if (node.deadline < deadline) deadline = node.deadline;
    if (node.firstSeen < firstSeen) firstSeen = node.firstSeen;
    if (node.timestamp > timestamp) timestamp = node.timestamp;
    if (CRITICALITY_SEVERITY[node.criticality] < CRITICALITY_SEVERITY[criticality]) {
      criticality = node.criticality;
    }
    const precedence = sourcePrecedenceOf(node);
    if (precedence < winnerPrecedence) {
      winner = node;
      winnerPrecedence = precedence;
    }
    sources.push({
      source: node.source ?? "registry",
      ...(node.sourceRef !== undefined ? { ref: node.sourceRef } : {}),
    });
  }

  return {
    room: winner.room,
    resource: winner.resource,
    source: winner.source ?? "registry",
    ...(winner.sourceRef !== undefined ? { sourceRef: winner.sourceRef } : {}),
    sources,
    requested,
    priority,
    deadline,
    criticality,
    fulfilled,
    remaining,
    firstSeen,
    timestamp,
  };
}

/** 节点来源的解析优先级（未填 source 的既有节点按 registry 处理）。 */
function sourcePrecedenceOf(node: DemandNode): number {
  return SOURCE_PRECEDENCE[node.source ?? "registry"] ?? REGISTRY_PRECEDENCE;
}
