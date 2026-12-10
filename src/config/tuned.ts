/** Tuned Config — 运行时参数覆盖层：不改静态 CONFIG，在其上叠加 tuning-engine */

import { CONFIG } from "./index";
import { clampParam } from "../domain/tuning/bounds";

/** CONFIG.roles 是调优角色全集，新增角色无需维护第二份名称清单。 */
export const TUNABLE_ROLES = Object.keys(CONFIG.roles) as Array<keyof typeof CONFIG.roles>;

/** 角色 → 参数路径映射，用于 clampParam 安全钳制。从 TUNABLE_ROLES 派生。 */
const ROLE_PARAM_MAP: Readonly<Record<string, { min: string; max: string }>> = Object.fromEntries(
  TUNABLE_ROLES.map(role => [role, { min: `${role}.minCount`, max: `${role}.maxCount` }]),
);

/**
 * 获取角色的有效数量边界（CONFIG 默认 + 运行时覆盖）。
 * roomName 可选，用于查 per-room 覆盖。
 */
export function getRoleBounds(
  role: string,
  roomName?: string,
): { minCount: number; maxCount: number } {
  const configBounds = CONFIG.roles[role as keyof typeof CONFIG.roles];
  if (!configBounds) {
    return { minCount: 0, maxCount: 0 };
  }

  let minCount: number = configBounds.minCount;
  let maxCount: number = configBounds.maxCount;

  if (roomName) {
    const roomTuning = Memory.kernel?.tuning?.rooms?.[roomName]?.roleBounds?.[role];
    if (roomTuning) {
      if (roomTuning.minCount !== undefined) minCount = roomTuning.minCount;
      if (roomTuning.maxCount !== undefined) maxCount = roomTuning.maxCount;
    }
  }

  // 安全钳制：确保覆盖值不超出硬边界
  const paramMap = ROLE_PARAM_MAP[role];
  if (paramMap) {
    minCount = clampParam(paramMap.min, minCount);
    maxCount = clampParam(paramMap.max, maxCount);
  }

  // 不变性：minCount <= maxCount
  if (minCount > maxCount) {
    minCount = maxCount;
  }

  return { minCount, maxCount };
}

/**
 * 获取所有角色的有效边界（用于 demand.ts 的批量查询）。
 */
export function getAllRoleBounds(
  roomName?: string,
): Record<string, { minCount: number; maxCount: number }> {
  const result: Record<string, { minCount: number; maxCount: number }> = {};
  for (const role of Object.keys(CONFIG.roles)) {
    result[role] = getRoleBounds(role, roomName);
  }
  return result;
}
