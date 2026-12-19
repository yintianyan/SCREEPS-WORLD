/**
 * Terminal node 官方新 API 的类型补全。
 *
 * @types/screeps 3.4.0 滞后于线上文档（见 https://docs.screeps.com/api/#StructureTerminalNode），
 * 此处补「长程物流改版」新增的连通性判定与中转结构面。仅声明，无运行时代码。
 */

export {};

declare global {
  interface GameMap {
    /**
     * 两个房间之间是否存在 active terminal node 链路（可供 terminal.send / market.deal 使用）。
     * 相邻房与同房恒为 true；房名非法或落在世界之外时为 false。结果每 tick 开始固定。
     */
    hasTerminalConnection(roomName1: string, roomName2: string): boolean;
  }

  type STRUCTURE_TERMINAL_NODE = "terminalNode";
  const STRUCTURE_TERMINAL_NODE: STRUCTURE_TERMINAL_NODE;

  /** 中转 terminal 传输的中立结构；世界里每个房都内嵌一个。 */
  interface StructureTerminalNode extends Structure {
    readonly structureType: STRUCTURE_TERMINAL_NODE;
    /** 节点是否已修满并处于 active 状态（仅 active 节点参与中转）。 */
    isActive(): boolean;
  }

  /** 终端节点满血 hits（= hitsMax），需 WORK 部件修复到满血才 active。 */
  const TERMINAL_NODE_HITS: number;
  /** 单个 WORK 部件每 tick 对终端节点的修复量。 */
  const TERMINAL_NODE_REPAIR_PER_TICK: number;
}
