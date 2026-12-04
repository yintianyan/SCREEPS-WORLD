/**
 * Safe Mode 每 shard 全局仲裁 — 纯判定与排序，不触 Game API。
 *
 * 背景（为什么需要仲裁）：官方规则每 shard 同时只能有一个房间处于 Safe Mode，
 * 且引擎实现在同 tick 收到多个 activateSafeMode intent 时会移除前一个 controller
 * 的待处理 intent —— 多房同 tick 各自触发时，**调用顺序决定最终保护哪个房间**。
 * 因此候选必须先全帝国收集完毕，再用稳定排序选出唯一 winner，最后单次调用 API。
 */

/** Safe Mode 触发原因（与 tower-defense 的三条判据一一对应，判据本身不在本层）。 */
export type SafeModeTriggerReason = "coreBeingDestroyed" | "coreBreached" | "fleetLossFuse";

/** 不可逆损失紧迫级（数值越小越紧急）：
 * 0 = 核心结构正被拆毁（损失正在发生）；
 * 1 = 无塔且威胁突入核心区（损失即将发生且无火力反制）；
 * 2 = 舰队伤亡熔断（编队损失，结构损失未迫在眉睫）。 */
const REASON_URGENCY: Record<SafeModeTriggerReason, number> = {
  coreBeingDestroyed: 0,
  coreBreached: 1,
  fleetLossFuse: 2,
};

/** 仲裁候选 — 只含显式证据，不含 Game 对象引用。 */
export interface SafeModeCandidate {
  roomName: string;
  /** 命中的触发原因集合（同房多判据命中时合并）。 */
  reasons: SafeModeTriggerReason[];
  /** reasons 中最紧急者的紧迫级。 */
  urgency: number;
  /** 威胁距核心锚点（spawn，缺则 controller）的最小格数；无威胁参考点时为 MAX_SAFE_INTEGER。 */
  minThreatRangeToCore: number;
}

/** 候选紧迫级 = 各触发原因中最紧急者的级别。 */
export function safeModeUrgency(reasons: readonly SafeModeTriggerReason[]): number {
  let min = Number.MAX_SAFE_INTEGER;
  for (const r of reasons) min = Math.min(min, REASON_URGENCY[r]);
  return min;
}

/**
 * 稳定选出唯一 winner：紧迫级 → 威胁距核心最小距离 → roomName 字典序。
 * 平局键刻意不用候选入队顺序 —— 重排输入后 winner 必须不变，
 * 否则 snapshot 遍历顺序就暗中决定了保护哪个房间。
 */
export function selectSafeModeWinner(
  candidates: readonly SafeModeCandidate[],
): SafeModeCandidate | undefined {
  if (candidates.length === 0) return undefined;
  let best = candidates[0]!;
  for (const c of candidates) {
    if (
      c.urgency < best.urgency ||
      (c.urgency === best.urgency && c.minThreatRangeToCore < best.minThreatRangeToCore) ||
      (c.urgency === best.urgency &&
        c.minThreatRangeToCore === best.minThreatRangeToCore &&
        c.roomName < best.roomName)
    ) {
      best = c;
    }
  }
  return best;
}
