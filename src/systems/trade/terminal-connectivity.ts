/**
 * Terminal node 连通性判定 —「长程物流改版」后，非相邻房之间的 terminal.send /
 * market.deal 需要一条 active terminal node 链才成立；本模块只做判定，不改任何决策阈值。
 * 读取 Game.map（I/O 适配），故置于 systems 层而非纯 domain。
 */

/**
 * from → to 是否可经 terminal 传输。
 * - 缺房名或同房：视为可（无跨房传输发生）。
 * - 私服 / mockup 无 `Game.map.hasTerminalConnection`：回退为放行，与既有
 *   `calcTransactionCost` 缺失时同语义，保证旧行为不被误伤。
 * - 其余：以引擎实时连通性为准（相邻房引擎即返回 true，无需本地另算邻接）。
 */
export function canTransferBetween(from: string | undefined, to: string | undefined): boolean {
  if (!from || !to || from === to) return true;
  const hasConnection = (Game.map as { hasTerminalConnection?: (a: string, b: string) => boolean })
    .hasTerminalConnection;
  if (typeof hasConnection !== "function") return true;
  return hasConnection(from, to);
}

/**
 * 绑定"本房"的可达谓词，供纯选单函数（pickBestBuyOrder / pickBestSellOrder /
 * planEnergySale）注入：让"最优单"= "最优且可达单"，避免选中不可达单后整轮跳过、
 * 漏掉次优可达单。注入式保持 domain 纯函数不变。
 */
export function reachableFrom(room: string | undefined): (roomName: string) => boolean {
  return (roomName: string) => canTransferBetween(room, roomName);
}
