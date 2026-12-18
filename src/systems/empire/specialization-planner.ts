/** Specialization Planner — 专业化规划逻辑（由 empire-strategy 系统内部门控调用） */

import type { TickContext } from "../../kernel/contracts";
import { globalCache } from "../../kernel/global-cache";
import { computeSafetyReserve } from "../../domain/economy/ownership";
// Supply Contract 系统层接入：contract → request 链条的输入源。
import {
  createActiveSupplyContract,
  hasActiveContract,
  isContractStale,
  serializeContract,
  deserializeContract,
  commitContractLedger,
  openContractLedger,
  type SupplyContract,
} from "../../domain/economy/supply-contract";
import { log } from "../../kernel/log";

/**
 * 专业化规划：维护 Supply Contract（从 networkSnapshot 的 surplus/deficit 对
 * 创建/清理）与 pbBoostDemand 卫生清扫。
 *
 * 历史注记：本函数曾同时承载 RemoteOpportunity 管线（机会评估 → execution-gate →
 * 远矿 Operation 创建）与远矿经济健康度重估 —— 那条管线在 src 内没有生产者
 * （createOpportunity 零调用），运行时恒为空转（global.__remoteOpportunities 唯一
 * 写者是读回-存回），生产侧远矿经济由 remote-mining-manager 的 op-ledger 路线承担。
 * 管线已整体退役删除，本函数只剩活职责。
 *
 * 原 interval=100 的独立系统，合并后由 empire-strategy 系统按
 * `tick % 100 === systemPhase("specialization-planner", 100)` 门控调用，
 * 调度节律与独立系统时期逐 tick 一致。
 */
export function runSpecializationPlanning(ctx: TickContext): void {
  // 从 networkSnapshot 的 surplus/deficit 对维护 Supply Contract。
  // Supply Contract 是 logistics-planner 的 contract → request 链条的输入源。
  // 旧问题：createSupplyContract() 纯函数完整但从未被系统层调用 →
  //   Memory.kernel.supplyContracts 永远为空 → Planner 的 contract→request 链路不产出。
  // 修复：每 100t 从 networkSnapshot 提取 surplus/deficit 对，为每对创建 ACTIVE Contract。
  maintainSupplyContracts(ctx.tick);
}
// ─── Supply Contract 维护 ──────────────────────────

/**
 * 修复：从 networkSnapshot 的 surplus/deficit 对维护 Supply Contract。

 * 逻辑（2026-11-21 批次 3 拆段，立案 #6）：
 *   1. **僵尸清理段（无条件）**：终态直接丢；供需任一消失的合同给宽限窗口
 *      （isContractStale，600t），连续超时才清理。本段不读任何 heap 输入——
 *      旧实现首行 `if (!networkSnapshot) return` 让清理与创建捆绑早退，而
 *      networkSnapshot 存 heap（部署即失、agenda-manager 被预算车道饿死即缺），
 *      生产上清理路径从未执行过（线上合同 ua=ca 存活 100 万拍即此断点的铁证）。
 *      契约活性只能由 Memory 里的生命周期字段（lastMatchedAt/createdAt）自证，
 *      不能订阅意图快照。
 *   2. **创建/匹配段（依赖 networkSnapshot）**：对每个 (surplusRoom, deficitRoom,
 *      resource) 对：已有非终态 Contract → 跳过（幂等）；否则创建 ACTIVE Contract。
 *      快照缺失时仅跳过本段——清理照常落盘。
 *   3. 同周期顺带清扫 pbBoostDemand 过期残留（写者 power-farm-manager 只在
 *      自己开新计划时顺带清，无新计划期间死条目永存——同一 sweeper 周期收编）。
 *   4. 序列化写入 Memory.kernel.supplyContracts（瘦快照）

 * Contract 参数推导：
 *   - targetRate: deficit.remaining / 100（每 tick 供应量，100t 周期铺平）
 *   - minimumReserve: surplus.capacity × 0.2（Producer 保留 20% 安全储备）
 *   - priority: 由 deficit.criticality 推导
 */
function maintainSupplyContracts(tick: number): void {
  // 读取现有 Contracts（从 Memory 反序列化）—— 清理段与创建段共用一次读。
  const existing = loadContractsFromMemory();

  const networkSnapshot = globalCache().networkSnapshot;
  // 快照缺失 ⇒ 键集为空 ⇒ 本 pass 无合同被"匹配"（lastMatchedAt 不刷新）。
  // 宽限窗（600t）远大于快照写节律（100t），heap 空窗由宽限自然吸收：
  // 快照连续 600t 不在 ⇒ 合同确实无法再验证 ⇒ 按 stale 清，语义正确。
  const supplyKeys = new Set(
    (networkSnapshot?.supplyNodes ?? []).map(node => `${node.room}|${node.resource}`),
  );
  const demandKeys = new Set(
    (networkSnapshot?.demandNodes ?? []).map(node => `${node.room}|${node.resource}`),
  );

  // 存活合同：终态直接丢；供需任一消失的合同给宽限窗口，连续超时才清理。
  // 旧实现只过滤终态，而产线没有任何终态转换 ⇒ 合同一旦签发就永久派单，
  // 需求消失后仍持续抽源房（线上有过存活 16,300 拍的旧合同）。
  const activeContracts: SupplyContract[] = [];
  let expiredContracts = 0;
  for (const contract of existing) {
    if (isContractTerminalStatus(contract.status)) continue;
    const matched =
      supplyKeys.has(`${contract.sourceRoom}|${contract.resource}`) &&
      demandKeys.has(`${contract.targetRoom}|${contract.resource}`);
    if (matched) {
      contract.lastMatchedAt = tick;
      activeContracts.push(contract);
      continue;
    }
    if (isContractStale(contract, tick)) {
      expiredContracts++;
      continue;
    }
    activeContracts.push(contract);
  }
  if (expiredContracts > 0) {
    log.info(
      "specialization-planner",
      `specialization-planner: expired ${expiredContracts} stale supply contracts ` +
        `(supply/demand pair absent > grace window)`,
    );
  }
  // 清理段独立落盘：快照缺失也要把清完的名单写回（旧实现早退 = 连名单都不保存）。
  saveContractsToMemory(activeContracts, tick);

  // pbBoostDemand 清扫同属无条件卫生段：不依赖 heap 快照（见函数注释）。
  pruneExpiredPbBoostDemand(tick);

  // ── 创建/匹配段：快照缺失时到此为止 ──
  if (!networkSnapshot) return;

  const supplyNodes = networkSnapshot.supplyNodes;
  const demandNodes = networkSnapshot.demandNodes;
  let newContractsCreated = 0;

  for (const supply of supplyNodes) {
    for (const demand of demandNodes) {
      // 只匹配同资源类型
      if (supply.resource !== demand.resource) continue;
      // 不为同一房创建
      if (supply.room === demand.room) continue;

      // 幂等检查：已有非终态 Contract → 跳过
      if (hasActiveContract(activeContracts, supply.room, demand.room, supply.resource)) {
        continue;
      }

      // 推导 Contract 参数
      const targetRate = Math.max(1, Math.ceil(demand.remaining / 100));
      const minimumReserve = Math.floor(computeSafetyReserve(supply.capacity));
      const priority = criticalityToPriority(demand.criticality);

      const contract = createActiveSupplyContract(
        supply.room,
        demand.room,
        supply.resource,
        targetRate,
        minimumReserve,
        priority,
        tick,
        undefined, // sourceRole — 后续接入 empireRole
        undefined, // targetRole
        `network-surplus-deficit-pair`,
      );
      contract.lastMatchedAt = tick;

      activeContracts.push(contract);
      newContractsCreated++;
    }
  }

  // 序列化写入 Memory.kernel.supplyContracts
  saveContractsToMemory(activeContracts, tick);

  if (newContractsCreated > 0) {
    log.info(
      "specialization-planner",
      `specialization-planner: created ${newContractsCreated} supply contracts ` +
        `(${activeContracts.length} active total)`,
    );
  }
}

/**
 * 清扫 Memory.kernel.pbBoostDemand 中过期的前馈补产条目（`until <= tick`）。
 * 写者（power-farm-manager）只在自己开新计划时顺带清一遍；连续无新计划期间
 * 死条目永存并被 lab-system 当现行需求读（僵尸状态误导复盘）。
 * 同一 sweeper 周期收编到这里——pbBoostDemand 与 supplyContracts 同属
 * 「Memory 里只增不清的生命周期外状态」。
 */
function pruneExpiredPbBoostDemand(tick: number): void {
  const demand = Memory.kernel?.pbBoostDemand;
  if (!demand) return;
  let dropped = 0;
  for (const roomName of Object.keys(demand)) {
    const entry = demand[roomName];
    if (!entry || entry.until <= tick) {
      delete demand[roomName];
      dropped++;
    }
  }
  if (dropped > 0) {
    log.info(
      "specialization-planner",
      `specialization-planner: pruned ${dropped} expired pbBoostDemand entries`,
    );
  }
}

/**
 * 从 Memory.kernel.supplyContracts 读取并反序列化 Contracts。
 */
function loadContractsFromMemory(): SupplyContract[] {
  if (!Memory.kernel) return [];
  const tx = openContractLedger(Memory.kernel.supplyContracts);
  if (tx.malformed > 0) {
    log.info(
      "specialization-planner",
      `specialization-planner: dropped ${tx.malformed} malformed contract snapshot(s)`,
    );
  }
  return tx.snapshots.map(deserializeContract);
}

/**
 * 序列化并写入 Memory.kernel.supplyContracts（瘦快照）。
 */
function saveContractsToMemory(contracts: SupplyContract[], _tick: number): void {
  if (!Memory.kernel) Memory.kernel = {};
  // 只保存非终态 Contract（终态的已被清理）
  const snapshots = contracts
    .filter(c => !isContractTerminalStatus(c.status))
    .map(serializeContract);
  Memory.kernel.supplyContracts = commitContractLedger({ malformed: 0, snapshots });
}

/**
 * 判断 Contract 状态是否为终态。
 */
function isContractTerminalStatus(status: string): boolean {
  return status === "completed" || status === "cancelled";
}

/**
 * 从 Criticality 推导 OperationPriority。
 */
function criticalityToPriority(
  criticality: string,
): import("../../domain/operation/agenda-item").OperationPriority {
  switch (criticality) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "normal":
      return 2;
    case "low":
      return 3;
    default:
      return 2;
  }
}
