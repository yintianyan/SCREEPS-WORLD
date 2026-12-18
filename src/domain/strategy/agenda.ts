/** 帝国议程 — 主动自治的短期目标层。 */

import { CONFIG } from "../../config";

export type AgendaInitiative = "recovery" | "defense-readiness" | "rcl-push" | "develop";

export interface AgendaRoomInput {
  colonyState: string;
  economyPressure: number;
  /** 最近一次房内出现威胁的 tick（无记录为 undefined）。 */
  lastHostileAt?: number;
  rcl: number;
  storageEnergy: number;
}

export interface AgendaOptions {
  /** 受袭记忆窗口：lastHostileAt 距今小于此值 → defense-readiness。 */
  threatWindow: number;
  /** rcl-push 的最低 storage 水位（至少一房达标）。 */
  rclPushStorage: number;
  /** rcl-push 允许的最高平均经济压力。 */
  rclPushMaxPressure: number;
  /** 普通目标切换的最短驻留（tick）。 */
  minDwell: number;
}

/** 生产默认值 — 唯一来源是 {@link CONFIG.agenda}（类型化投影）。生产入口 empire-strategy 已逐字段显式传 CONFIG。 */
export const DEFAULT_AGENDA_OPTIONS: AgendaOptions = CONFIG.agenda;

export interface AgendaInput {
  tick: number;
  rooms: readonly AgendaRoomInput[];
  /** 上一次评估结果（滞回基准）；首次为 undefined。 */
  prev?: { initiative: AgendaInitiative; since: number };
}

export interface AgendaResult {
  initiative: AgendaInitiative;
  since: number;
}

export function evaluateAgenda(
  input: AgendaInput,
  options: AgendaOptions = DEFAULT_AGENDA_OPTIONS,
): AgendaResult {
  const { tick, rooms, prev } = input;

  // ColonyState 无 "crisis" 值：phase=crisis 在 phaseToColonyState 映射为 recovery，
  // 危机房已被下面的 recovery 分支覆盖（此前的 "crisis" 分支按构造不可达，已删）。
  const anyCrisis = rooms.some(r => r.colonyState === "bootstrap" || r.colonyState === "recovery");
  const threatRecent = rooms.some(
    r => r.lastHostileAt !== undefined && tick - r.lastHostileAt < options.threatWindow,
  );
  const avgPressure =
    rooms.length > 0 ? rooms.reduce((sum, r) => sum + r.economyPressure, 0) / rooms.length : 1;
  const canPushRcl =
    !threatRecent &&
    rooms.length > 0 &&
    rooms.every(r => r.rcl < 8) &&
    rooms.some(r => r.storageEnergy >= options.rclPushStorage) &&
    avgPressure <= options.rclPushMaxPressure;

  const target: AgendaInitiative = anyCrisis
    ? "recovery"
    : threatRecent
      ? "defense-readiness"
      : canPushRcl
        ? "rcl-push"
        : "develop";

  const prevInitiative = prev?.initiative ?? "develop";
  const since = prev?.since ?? tick;
  if (target === prevInitiative) {
    return { initiative: target, since };
  }
  // 首次评估（无历史）直接采纳目标；此后紧急目标立即生效，普通切换需驻留
  // （防 rcl-push ↔ develop 在阈值附近抖动）。
  if (prev === undefined) {
    return { initiative: target, since: tick };
  }
  const emergency = target === "recovery" || target === "defense-readiness";
  if (!emergency && tick - since < options.minDwell) {
    return { initiative: prevInitiative, since };
  }
  return { initiative: target, since: tick };
}
