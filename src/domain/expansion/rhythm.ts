/** 扩张节奏自适应 — 从失败中学习怎么扩张。 */

import { CONFIG } from "../../config";

/** 扩张任务最终结果（每任务一条，收摊时追加）。 */
export type ExpansionOutcomeKind = "success" | "stolen" | "timeout" | "lost" | "aborted";

export interface RhythmOptions {
  /** 结果 ring 最大长度（旧条目溢出丢弃）。 */
  ringSize: number;
  /** 连续失败达此数 → 暂停。 */
  pauseFailures: number;
  /** 暂停时长（tick）。 */
  pauseTicks: number;
  /** 默认最低 source 数。 */
  minSourcesBase: number;
  /** stolen 频发时收紧到的最低 source 数。 */
  minSourcesOnStolen: number;
  /** stolen 计数窗口（最近 N 条）。 */
  stolenWindow: number;
  /** stolen 频发阈值（窗口内 ≥ 此数）。 */
  stolenThreshold: number;
  /** 放松/收紧黑名单的观察窗口（最近 N 条）。 */
  relaxWindow: number;
  /** 成功率 ≥ 此比例 → 黑名单 ×0.5。 */
  successRatioRelax: number;
}

/** 生产默认值 — 唯一来源是 {@link CONFIG.expansion.rhythm}（类型化投影；生产入口 uoem-events 已显式传 CONFIG）。 */
export const DEFAULT_RHYTHM_OPTIONS: RhythmOptions = CONFIG.expansion.rhythm;

export interface RhythmResult {
  /** 连续失败数（含最新一条）。 */
  consecutiveFailures: number;
  /** 失败暂停：>0 表示应暂停该时长。 */
  pauseTicks: number;
  /** 黑名单冷却缩放（0.5–1.5，有界）。 */
  blacklistMultiplier: number;
  /** 目标最低 source 数（stolen 频发 → 2）。 */
  minSources: number;
}

export function evaluateExpansionRhythm(
  outcomes: readonly ExpansionOutcomeKind[],
  options: RhythmOptions = DEFAULT_RHYTHM_OPTIONS,
): RhythmResult {
  const recent = outcomes.slice(-options.ringSize);

  // 连续失败：从最新往回数非 success。
  let consecutiveFailures = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (recent[i] === "success") break;
    consecutiveFailures++;
  }

  // stolen 频发 → 收紧目标门禁。
  const stolenWindow = recent.slice(-options.stolenWindow);
  const stolenCount = stolenWindow.filter(o => o === "stolen").length;
  const minSources =
    stolenCount >= options.stolenThreshold ? options.minSourcesOnStolen : options.minSourcesBase;

  // 成功率 → 黑名单缩放。
  const relaxWindow = recent.slice(-options.relaxWindow);
  const successCount = relaxWindow.filter(o => o === "success").length;
  let blacklistMultiplier = 1;
  if (relaxWindow.length >= 3) {
    if (successCount / relaxWindow.length >= options.successRatioRelax) {
      blacklistMultiplier = 0.5;
    } else if (successCount === 0) {
      blacklistMultiplier = 1.5;
    }
  }

  return {
    consecutiveFailures,
    pauseTicks: consecutiveFailures >= options.pauseFailures ? options.pauseTicks : 0,
    blacklistMultiplier,
    minSources,
  };
}

/** 追加一条结果并保持 ring 有界（旧→新）。 */
export function appendOutcome(
  outcomes: readonly ExpansionOutcomeKind[],
  outcome: ExpansionOutcomeKind,
  ringSize: number,
): ExpansionOutcomeKind[] {
  const next = [...outcomes, outcome];
  return next.slice(-ringSize);
}
