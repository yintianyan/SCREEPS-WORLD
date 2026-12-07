/** 运输能力边界（BIZ-1，阶段 B）— carrier 运输能力的单一权威声明。
 *
 * 为什么需要这一层：帝国规划（planner.ts）对合同/缺口里的任意资源照常派单，
 * 但 carrier 执行器（creeps/roles/carrier.ts 只做 RESOURCE_ENERGY 的 withdraw/transfer）、
 * 运力估算（capacity-planning.ts 全部 e/tick 口径）与房间供给侧（systems/room/logistics.ts
 * 只登记 container 能量）共用同一能量口径。能力闸若缺失，非能量请求会生成
 * 永不可能按预期交付的 carrier 任务（错误车队规模 / 长期悬挂 / 重复重建）。
 *
 * 开放新资源的前置条件 —— 执行器、容量估算、供给侧、派单四层必须同步贯通：
 * 目标设施、按该资源真实可装载量的费用/容量估算、路线、回执与测试端到端贯通。
 * 不得只把类型从 Energy 扩成 ResourceType 就宣称支持。
 */

/**
 * carrier 当前支持的运输资源集合。
 *
 * 仅能量——因为执行器、容量公式、供给侧登记三处都只认 RESOURCE_ENERGY。
 * 在上述端到端条件贯通前，任何新资源进入该集合都会让任务以能量语义被错误执行。
 */
export const SUPPORTED_TRANSPORT_RESOURCES: ReadonlySet<ResourceConstant> = new Set([
  RESOURCE_ENERGY,
] as ResourceConstant[]);

/**
 * 判断资源是否超出当前运输能力。
 *
 * 纯函数 — 不访问 Game/Memory。规划层在派单前调用；返回非 undefined 时
 * 调用方必须把该资源收进 TransportPlan.unsupported 并跳过派单。
 *
 * @param resource 待检查的资源类型
 * @returns 支持返回 undefined；不支持返回含资源名的拒绝原因（供 unsupported
 *          条目与 Memory 统计落账复用，保持两处口径一致）
 */
export function transportCapabilityRejection(resource: ResourceConstant): string | undefined {
  if (SUPPORTED_TRANSPORT_RESOURCES.has(resource)) return undefined;
  return `resource ${resource} unsupported: carrier execution and capacity estimation are energy-only`;
}
