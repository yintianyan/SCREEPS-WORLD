/**
 * 扩张侧敌对压力派生（阶段 F / BIZ-5）—— 纯函数，不读 Game/Memory。
 *
 * 数据流：intelligence 的 PlayerIntelEntry 经 playerIntelEntryToRecord 适配为
 * PlayerIntelRecord 后进入本函数；判定结果填进 evaluateExpansionPressure 的
 * hasAdversaryPressure 输入（pressure.ts:136 的 strategicPosition 维度此前
 * 硬编码 false，"有对手逼近时更要扩张"这条战略信号从未生效过）。
 *
 * 判据刻意三重独立（信号 → 位置 → 时效/置信度），任一不成立即判无压力：
 * 敌对信号（blacklist / hasConflict / threatIndex≥阈值）保证"确实有敌意"；
 * lastActiveRoom 距自有房 ≤2 保证"敌意在我边上"（远方的黑名单不构成扩张压力）；
 * freshness 非 EXPIRED + confidence 非 UNKNOWN 保证"情报还没烂掉"。
 * 三者与 computeFreshness/CONFIDENCE_VALUE 全部复用 defense 既有口径，不造第二把尺。
 */
import {
  CONFIDENCE_VALUE,
  computeFreshness,
  type PlayerIntelConfidence,
  type PlayerIntelRecord,
} from "../defense/player-intel";
import { roomLinearDistance } from "../remote/targeting";

/** 敌对威胁指数判据：threatIndex ≥ 此值视为敌对信号（threatIndex 是 0-100 的敌意指数）。 */
export const ADVERSARY_THREAT_INDEX = 60;

/** 邻近判据：敌对玩家最后活动房与任一自有房的线性距离 ≤ 此值才算"逼近"。 */
export const ADVERSARY_ROOM_DISTANCE = 2;

/**
 * 敌对压力证据——BIZ-5 的决策解释字段：谁、凭哪条信号、多可信、是否降级。
 * 写进 expansionDashboard.adversaryEvidence，让"strategic=yes"可以逐条归因。
 */
export interface AdversaryEvidence {
  /** 敌对玩家名。 */
  username: string;
  /** 命中的信号判据（blacklist / conflict / threatIndex≥N）。 */
  signal: string;
  /** 该记录最后更新拍（PlayerIntelRecord.lastUpdated）。 */
  observedAt: number;
  /** 该记录的聚合置信度。 */
  confidence: PlayerIntelConfidence;
  /** 降级原因（freshness 已进入 decay 区间时记录，如 "freshness=STALE"）。 */
  degraded?: string;
}

/** deriveAdversaryPressure 的输入。 */
export interface AdversaryPressureInput {
  /** 自有房名集合。 */
  ownedRooms: readonly string[];
  /** 玩家情报记录（来自 intelligence 玩家域的适配投影）。 */
  playerRecords: readonly PlayerIntelRecord[];
  /** 当前 tick。 */
  tick: number;
  /** 邻近距离上限（默认 ADVERSARY_ROOM_DISTANCE）。 */
  maxRoomDistance?: number;
  /**
   * 己方用户名（可选）。玩家域里理论上不该有己方档案，但观察交接/威胁采集的
   * 极端边界可能让同名条目混入——"自己威胁自己"是档案污染，不是战略压力，
   * 宁可在判定入口多一道防御也不让扩张决策被自己吓住。
   */
  myUsername?: string;
}

/**
 * 派生敌对压力信号（纯函数）。
 *
 * 返回 hasAdversaryPressure + 最优证据；无命中（含全部过期/置信度 UNKNOWN/距离过远）
 * 返回 false + evidence=null —— 消费方据此把 pressure.dimensions.strategicPosition
 * 归 0，且 dashboard 不带 adversaryEvidence 字段（无信号 ≠ 信号为零，缺键即"未观测到"）。
 */
export function deriveAdversaryPressure(input: AdversaryPressureInput): {
  hasAdversaryPressure: boolean;
  evidence: AdversaryEvidence | null;
} {
  const maxDistance = input.maxRoomDistance ?? ADVERSARY_ROOM_DISTANCE;
  if (input.ownedRooms.length === 0) return { hasAdversaryPressure: false, evidence: null };

  let best: AdversaryEvidence | null = null;
  let bestValue = -1;

  for (const record of input.playerRecords) {
    // 判据 0：玩家 ≠ 己方。同名档案只会来自情报面污染（防御性排除，见输入 JSDoc）。
    if (input.myUsername !== undefined && record.username === input.myUsername) continue;

    // 判据 1：敌对信号（三选一）。
    const signal = record.blacklist
      ? "blacklist"
      : record.hasConflict
        ? "conflict"
        : record.threatIndex >= ADVERSARY_THREAT_INDEX
          ? `threatIndex>=${ADVERSARY_THREAT_INDEX}`
          : null;
    if (!signal) continue;

    // 判据 2：位置邻近——lastActiveRoom 与任一自有房的线性距离 ≤ maxDistance。
    // roomLinearDistance 是 Chebyshev 房间距离的纯函数版（近似语义：不寻路，
    // 只回答"隔几个房间"，公路/地形差异不在此修正）。
    const activeRoom = record.lastActiveRoom;
    if (!activeRoom) continue;
    const distance = Math.min(
      ...input.ownedRooms.map(owned => roomLinearDistance(activeRoom, owned)),
    );
    if (distance > maxDistance) continue;

    // 判据 3：时效与置信度——记录级 freshness 非 EXPIRED，聚合置信度非 UNKNOWN。
    const freshness = computeFreshness(input.tick - record.lastUpdated);
    if (freshness === "EXPIRED") continue;
    if (record.aggregatedConfidence === "UNKNOWN") continue;

    const evidence: AdversaryEvidence = {
      username: record.username,
      signal,
      observedAt: record.lastUpdated,
      confidence: record.aggregatedConfidence,
      // RECENT/STALE 意味着聚合管线已对该记录的证据做过 1~2 级 decay——
      // 消费方读数时应知道这条证据"打了折"。FRESH 不写 degraded（无降级）。
      degraded: freshness === "FRESH" ? undefined : `freshness=${freshness}`,
    };

    // 多条命中取最优：聚合置信度数值高者优先；平手取最近更新者（敌情以新为准）。
    const value = CONFIDENCE_VALUE[record.aggregatedConfidence];
    if (
      value > bestValue ||
      (value === bestValue && record.lastUpdated > (best?.observedAt ?? 0))
    ) {
      best = evidence;
      bestValue = value;
    }
  }

  return { hasAdversaryPressure: best !== null, evidence: best };
}
