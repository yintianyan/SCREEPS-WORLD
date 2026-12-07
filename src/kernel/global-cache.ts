import type { TaskPool } from "../domain/assignment/task-pool";
import type { AssignmentTaskEntry } from "../domain/assignment/service";
import type { RoomFlowPlan } from "../domain/logistics/flow-types";
import type { RemoteOpLedger, RemoteOpLedgerField } from "../domain/remote/op-ledger";
import type { RoadBuildCounters } from "../domain/logistics/road-build";
import type { ObserveCounters } from "../domain/intel";

/**
 * Safe mode 出口账本。为什么就地声明而不进 `domain/`：这三列只在
 * 「系统侧写 → telemetry flush 读」之间流动，没有任何领域判据要吃它；放进 domain 反而
 * 造出一个没人读的领域类型（同族教训）。
 *
 * 立案理由（线上）：`tryActivateSafeMode()` 丢弃 `activateSafeMode()` 的返回码，且四条前置
 * 不齐时静默跳过 ⇒ 「最后防线该响没响」今天**不可归因**：现象是"核心被拆而什么都没发生"，
 * 事后读不出是没次数、在冷却、还是引擎拒绝。三种形状要的动作不同（攒次数／等冷却／查 RCL）。
 */
export interface SafeModeCounters {
  /** 四前置齐、真发出 `activateSafeMode()` 的次数。 */
  tried: number;
  /** 进了这道判据但前置不齐（**这一列 > 0 而 `tried` 为 0，才是"该响没响"**）。 */
  guardMiss: number;
  /** 非 OK 返回码直方图，键 = String(返回码)。不写枚举名——本服码集合按记忆造会错。 */
  codes: Record<string, number>;
  /** 触发判据命中、前置也齐，但被每 shard 全局仲裁让位给其他房间的次数（每 shard
   * 同 tick 只能有一个 Safe Mode intent，落选不是故障，但必须可归因）。 */
  suppressed: number;
  /** 最近一次落选时的 winner 房间名（suppressed 的归因伴生列）。 */
  lastWinner?: string;
}

/** PathFinder 帝国预算账本 — 全仓 search 入口的统一观测与额度记账。
 * 累计计数（global reset 清零），消费侧按窗口做差：
 * - requests/executed：wrapper 收到的请求数 vs 实际调用引擎的次数（差值=拒签）。
 * - ops/cpu：result.ops 总和与 search 前后 Game.cpu.getUsed() 差值总和 ——
 *   两列现场校准「1 op ≈ 0.001 CPU」的近似关系。
 * - incomplete：incomplete 结果数（率 = incomplete/executed）。
 * - deniedOps/deniedOpsByTier：帝国 ops 总预算拒签（按请求等级分桶）。
 * - deniedReserve：因 commute 保留额度被拒签的 normal/optional/intel 次数
 *   （deniedOps 的子集 —— 保留额度是 ops 总闸的子规则）。
 * - deniedCpu/deniedCpuByTier：CPU 余量地板拒签（按请求等级分桶）。
 * - opsThisTick/opsTick：当拍已消耗 ops（额度判定用），tick 变化时归零。
 * - opsThisTickByTier：当拍已消耗 ops 按请求等级分桶（保留额度判定用）。 */
export interface PathBudgetLedger {
  requests: number;
  executed: number;
  ops: number;
  cpu: number;
  incomplete: number;
  deniedOps: number;
  deniedOpsByTier: Record<string, number>;
  deniedReserve: number;
  deniedCpu: number;
  deniedCpuByTier: Record<string, number>;
  opsThisTick: number;
  opsTick: number;
  opsThisTickByTier: Record<string, number>;
}

/**
 * 单个链位实例（按 `minAmount` 分桶）的回收漏斗。
 * 自洽式（读侧可用来自证仪器没坏）：
 *   `seen === belowThreshold + eligible`、`resolved ≤ eligible`、
 *   `executed + skippedMineralNoBank + skippedNoResource === resolved`。
 * 成功侧**不另造仪器**：`runCountedAction` 已把能量回收计入能量账本 `pickedUp`，
 * 这里只补它给不出的一半——"有没有东西被阈值/门禁挡住"。
 */
export interface RemainsLootBucket {
  /** 进入 resolve 的遗留候选数（阈值过滤**前**）。 */
  seen: number;
  /** 被本实例 minAmount 筛掉的候选数＝"零头"的流量。 */
  belowThreshold: number;
  /** 过阈可取的候选数。 */
  eligible: number;
  /** 真选出了一个目标（含随后被门禁放弃的）。 */
  resolved: number;
  /** 真发出了 `withdraw`。 */
  executed: number;
  /** 有意放弃：无 storage 且无 terminal 时不取矿物（`pickup.ts` 的文件头安全政策）。 */
  skippedMineralNoBank: number;
  /** 有意放弃：选出的目标里取不出任何资源（存量与背包口径竞态）。 */
  skippedNoResource: number;
}

/** 遗留物回收账本。桶键 = String(minAmount)，"0" 即链尾无阈值兜底档。 */
export interface RemainsLootCounters {
  buckets: Record<string, RemainsLootBucket>;
}

/**
 * 快照侧盲点体量：`room-snapshot` 先按 `store>0` 过滤，零容量遗留
 * 根本不进决策面 ⇒ "被选中后又被取空/衰减殆尽"这类竞态今天**不可见**。
 * 本计数器量的就是这个不可见面的体量，`snapshotTicks` 是它的分母（先定分子再定分母）。
 */
export interface RemainsBlindCounters {
  /** 本房被采样过的拍数（分母）。 */
  snapshotTicks: number;
  /** 进了快照的非零遗留个数（分子之一）。 */
  inSnapshot: number;
  /** 被 `store>0` 挡在快照之外的零容量遗留个数（分子之二＝盲点体量）。 */
  blindFiltered: number;
}

/**
 * per-tick 共享缓存槽的标准生命周期：同 tick 同 key 命中直接返回条目，
 * 未命中用 create 重建并写回。槽对象由调用方以 `??= {}` 就地创建，
 * 条目形状保持 GlobalCache 各槽声明不变，消除各处手写的 tick 守卫样板。
 */
export function tickCacheEntry<E extends { tick: number }>(
  slot: Record<string, E>,
  key: string,
  create: () => E,
): E {
  const cached = slot[key];
  if (cached && cached.tick === Game.time) return cached;
  const entry = create();
  slot[key] = entry;
  return entry;
}

/** assignment-service 的单 tick 缓存。 */
export interface AssignmentCache {
  tick: number;
  pool: TaskPool;
}

/** Action 级 CPU profiling 单条记录。 */
export interface ActionCpuEntry {
  count: number;
  totalCpu: number;
  /** 单次最大 CPU 开销（离群值检测）。 */
  maxCpu: number;
}

/**
 * CPU 速率滑动窗的一枚快照（heap 专用，见 telemetry-collector 的
 * `appendCpuRateSnapshot`）。
 *
 * 为什么不落 Memory：600 / 10 = 60 枚 × 几十个键，序列化后是数十 KB 的纯缓存；
 * 部署后重建只需 600 拍。快照丢了只会让容量闸短暂退回偏高的 avg10（保守侧）。
 */
export interface CpuRateSnapshot {
  /** 快照拍（Game.time）。 */
  t: number;
  /** 截至该拍的累计 CPU（拍尾口径）。 */
  total: number;
  systems: Record<string, number>;
  roles: Record<string, number>;
  phases?: Record<string, number>;
  tail?: number;
  /** 截至该拍真正走到拍尾的拍数；与 `t` 配对才能算出漏采拍数。 */
  ticks?: number;
}

/** Screeps 沙箱 `global` 对象的形态 — 所有字段可选且可重建。
 * 字段按前缀约定分域维护：
 *  - `__` 前缀：per-tick 共享缓存（hostiles/threats/sources/containers 等），tick 间可丢弃
 *    （由 RoomSnapshot / building cache 重建），避免跨 tick 污染；
 *  - 无前缀：跨 tick 或 per-tick 状态（errorLog/cooldowns/telemetry/CPU EMA 等）。
 * 所有字段平铺在单一接口上是为了零运行时开销（字段即读即写）。当字段数量继续增长，
 * 可演进为「接口按域拆 namespace + 运行时仍单对象」：类型层用 `combat: {...}`、`remote:
 * {...}` 等子接口聚合，运行时访问成本不变，仅类型层面收拢命名 — 该重构不改变任何
 * `g.xxx` 访问点，属纯类型增强，可工作在大批量、独立提交上进行。 */
export interface GlobalCache {
  errorLog?: Map<string, number>;
  /** 本 tick 的修复目标占用（targetId → creepName），每 tick 自动清空。 */
  repairReservations?: Map<string, string>;
  repairReservationTick?: number;
  /** 本 tick 的任务目标占用（"lab:<labId>:<res>" / "mineral:<containerId>"）。 */
  taskClaims?: Map<string, string>;
  taskClaimTick?: number;
  /** 每个 label 的连续错误计数（用于冷却跟踪）。 */
  errorCounts?: Map<string, number>;
  /** 每个 label 的冷却到期 tick（非关键插件在反复报错后暂停）。 */
  pluginCooldowns?: Map<string, number>;
  telemetry?: {
    tick: number;
    systemCpu: Record<string, number>;
    roleCpu: Record<string, number>;
    skipped: number;
    errors: number;
    /** 本 tick 按类别统计的引擎意图签发（键 = 类别名，如 move/harvest/action）。
     * 引擎意图签发实测 ≈0.1–0.22 CPU/次，是全项目最贵的原语 —— 成本模型就是
     * 「每 tick 签发了几次」。`codes` 记录每个非 OK 返回码的次数：返回码语义必须
     * 分开看（ERR_NOT_IN_RANGE 是「走向目标」的正常通勤路径，ERR_FULL/ERR_INVALID_TARGET
     * 才是白花 CPU 的无效签发），混在一个「浪费」桶里会得出错误结论。
     * 随 telemetry 每 tick 重建而归零。 */
    intents: Record<string, { ok: number; codes: Record<number, number> }>;
  };
  roomTraffic?: Record<string, Record<string, number>>;
  /** 上一个采样窗口的交通数据（用于道路策略的双窗口检查）。 */
  prevRoomTraffic?: Record<string, Record<string, number>>;
  /** 单 tick 内累加的跳过原因计数，tick 末尾低频刷入 Memory。 */
  skipBuffer?: Record<string, number>;
  /** 期望违例事件的上次记账（签名 + tick）—— 同一组违例按心跳节流，防定长事件环被刷满。 */
  expectationEvent?: import("./expectations").ExpectationEventMark;
  /** 本次进程（global reset 后第一次 tick）的 tick —— 与同样活在 heap 的 systemLastRun 对齐。 */
  processBootTick?: number;
  /** 贸易决策实测账本（写者 terminal-manager，读者 telemetry 快照）：为什么不动作的现场。 */
  tradeLedger?: import("../domain/industry/trade-ledger").TradeLedger;
  /**
   * 通勤建路实测账本（heap，按房累加，自本次进程起）：远矿道路「建成 0」这件事查了三次
   * 定不了案，因为三种归因（代价参数、落点错配、身子没有 WORK）各自都能自圆其说，
   * 而现场只有一个 `site.progress`。这份账本记录的正是缺的那类事实：
   * **有没有机会施工**（射程内有没有 site）、**有没有力气施工**（背包有没有能）、
   * **施工成没成**（build() 的返回值与投进去的能量）。不参与任何决策，只留证据。
   */
  roadBuildLedger?: Record<string, import("../domain/logistics/road-build").RoadBuildCounters>;
  /** 远矿搬运逐趟实测账本（写者 creeps/roles/remote-hauler 的 gate，读者 telemetry-collector 的 flush）。 */
  haulTripLedger?: Record<string, import("../domain/remote/haul-trip").HaulTripCounters>;
  /** Observer 请求账本（写者 systems/room-observer.ts，读者 telemetry-collector 的 flush）。 */
  observeLedger?: Record<string, import("../domain/intel").ObserveCounters>;
  /**
   * observer 视野失败黑名单（heap，房名 → 冷却到期 tick）。
   *
   * 私服/未生成的地图区域里，`observeRoom` 会返回 OK，但目标房不在 db.rooms 中 ⇒
   * 下一拍 `Game.rooms[target]` 仍为空。没有黑名单时调度会反复挑中同一批不存在的房，
   * 把观察窗口全部浪费在 lostVision 上。冷却后重试即可（房可能被其他 bot 走出来了）。
   */
  observeBlacklist?: Record<string, number>;
  /** Safe mode 出口账本（写者 systems/military/tower-defense.ts，读者 telemetry-collector 的 flush）。 */
  safeModeLedger?: Record<string, SafeModeCounters>;
  /** PathFinder 帝国预算账本（写者 kernel/path-budget.ts，读者 telemetry-collector
   * flush ⇒ Memory.kernel.stats.pathBudget）。累计计数器：消费者做差读窗口增量。 */
  pathBudgetLedger?: PathBudgetLedger;
  /** 遗留物回收账本（写者 creeps/engine/actions/pickup.ts，读者 telemetry-collector 的 flush）。 */
  remainsLootLedger?: Record<string, RemainsLootCounters>;
  /** 零容量遗留的盲点体量（写者 systems/room-snapshot.ts，读者同上）。 */
  remainsBlindLedger?: Record<string, RemainsBlindCounters>;
  /** per-tick 事件缓冲区 — 任意系统可通过 recordEvent() 写入，telemetry-collector flush。 */
  eventBuffer?: { events: import("./event-log").GameEvent[] };
  assignment?: AssignmentCache;
  /** FlowPlanner 每 tick 产出的房间流量计划（Phase 1 只含 upgrade 车道）。 */
  flowPlans?: { tick: number; byRoom: Record<string, RoomFlowPlan> };
  /** 由 flowPlan 合成的 deliver 任务；assignment-service 每 tick 合并进任务槽。 */
  flowTasks?: { tick: number; byRoom: Record<string, AssignmentTaskEntry[]> };
  /** 本 tick 已被 hauler 预约的填充目标结构 id 集合（防多 hauler 抢同一目标拥堵）。 */
  fillReservations?: Set<string>;
  /** fillReservations 上次重置所在的 tick（用于惰性按 tick 重置）。 */
  fillReservationTick?: number;
  /**
   * 本 tick 各房 RCL8 升级**已入账**的能量（creep → controller 的动作点计量）。
   *
   * 为什么需要：引擎对 RCL8 的限制是「每 tick 每 controller 最多 15 能量」，
   * 而不是「每只 creep 15」。多只 upgrader 同时升级时，第二只实际只分到剩余额度
   * （甚至 0），若按每只各记 min(carry, WORK) 就会成倍多记 —— 线上实测两只
   * 15W 各记满额 ⇒ `bk.upgraded` 30 e/t，正好是引擎上限的两倍。
   * 本字段按 intent 签发顺序先到先得，与引擎的额度分配顺序一致。
   */
  upgradeLedgerTick?: { tick: number; byRoom: Record<string, number> };
  /** 本 tick 拥有 builder/worker creep 的房间名集合（Kernel.buildSnapshots 预构建）；
   * tower-defense 消费，避免独立全量 Game.creeps 扫描。 */
  repairRooms?: ReadonlySet<string>;
  /** 和平期修墙速率预算池（2026-11-21 批次 4 #5）：房名 → 能量水位。
   * room-state（P0）每拍累加进水（rate 2、cap 10K）；塔与 builder 的和平期
   * wall/rampart 维修消费同池扣账。heap-only：global reset 清零后按 rate 重新蓄水，
   * 等价于「新进程从零预算起步」，语义无害。纯函数规则见 domain/economy/wall-budget。 */
  wallBudgets?: Record<string, number>;
  /** 本 tick 拥有存活 hauler 的房间名集合（Kernel.buildSnapshots 预构建）。
   * isLogisticsContainer 消费：container 的「物流源」身份以本房确有 hauler 为前提 —
   * 拓荒爬坡期无 hauler 时无物流消费者，builder/upgrader 应可直取
   * （withdraw 满载 1 tick vs harvest 慢采 25 tick，差一个量级）。 */
  haulerRooms?: ReadonlySet<string>;
  /** 上 tick 各 creep 的最后已知位置（Kernel.buildSnapshots 预构建）。
   * 战斗黑匣子（M9）消费：maintainMemory 清理死者 memory 时死者已不在 Game.creeps —
   * 本缓存是死亡位置的唯一来源（maintainMemory 先于 buildSnapshots 运行）。
   * global reset 后首 tick 为空 — 死亡事件降级为无位置记录，可接受。 */
  creepLastSeen?: ReadonlyMap<string, { r: string; x: number; y: number; e?: number; h?: string }>;
  /** 近期战损记录（recordCreepDeath 对 natural=0 的死亡追加，惰性清理）。
   * safe mode 舰队伤亡熔断（M11）消费：窗口内本房战损达阈值且威胁在场即触发。
   * heap 存储 — global reset 丢失可接受（reset 极少，威胁持续在场时计数快速重建）。 */
  recentCombatDeaths?: { t: number; r: string }[];
  /** 本 tick 拥有存活 distributor 的房间名集合（Kernel.buildSnapshots 预构建）。
   * hauler 的 fillStorage 消费：泵断供且 spawn/extension 有缺口时跳过囤积 storage，
   * 直送核心 sink — 否则能量锁进无人能取的仓库，energyAvailable 卡死在 spawn 自充值，
   * 全舰队孵化饥饿降级。 */
  distributorRooms?: ReadonlySet<string>;
  /** 各系统 CPU 消耗 EMA（budgetCap 局部截断判据）。heap 存储，reset 后从零重建（EMA 快速收敛可接受）。 */
  systemBudgetEma?: Map<string, number>;
  /**
   * 系统单价的 per-tick 口径（EMA ÷ interval）—— 判「这个系统一天吃多少 CPU」只能用这个，
   * 上面那份是 per-run 的，低频系统的 per-run 单价摊到每拍要小两个数量级。
   */
  systemCpuPerTick?: Record<string, number>;
  /**
   * 角色 CPU 的跨采样 EMA（每拍口径）。creep 逻辑每拍都跑，所以不需要像系统那样除 cadence，
   * 但需要平滑 —— 单拍采样会把「某一拍恰好有人在重建」读成常态。
   */
  roleCpuEma?: Record<string, number>;
  /**
   * CPU 累计账（自本次进程起）：`total` 是全帝国实测，`systems`/`roles` 是被归因的部分。
   * `total − Σsystems − Σroles` 就是「没被任何名字解释掉的剩余」—— 判「还有多少可省的」
   * 之前必须先有这笔账，否则每次都在两份口径之间打架（EMA 与环读数实测差过 4 倍）。
   */
  cpuCumulative?: {
    /** 拍尾实测累加（本拍真正的计费点）—— computeCpuRate 的分子。 */
    total: number;
    systems: Record<string, number>;
    roles: Record<string, number>;
    /** 相位跨度（`phase/*`）：与上面两张榜是**嵌套**关系，单独成桶、不与它们相加。 */
    phases?: Record<string, number>;
    /** 房间级跨度（`room/*`）：同样与 systems/roles **嵌套**——
     * 它回答的是「3.15/拍的 traffic-manager 里哪间房占多少」，system 级榜给不出这个答案。 */
    rooms?: Record<string, number>;
    /** 本拍拍中采样值（拍尾用来减出尾差的被减数，每拍覆盖）。 */
    midLast?: number;
    /** 尾差累计：拍尾 − 拍中 = 采样点之后才发生的花费（flush/segments/Memory 序列化）。 */
    tail?: number;
    /**
     * **真正跑到拍尾采样那一行的拍数**。与 `windowTicks`（= Game.time − boot，数所有拍）
     * 是两回事：中途因 CPU 触顶而提前离开 run() 的拍，一分都没进 `total` 却占着分母 ——
     * 于是「总=9.76/t」与「环读数=12.7/t」差的那 2.9/t 到底是谁错了，只有这个数能判。
     * 线上实测（同一进程 A@1084 / B@1884）两份读数都稳定差 ~2.9/t，不是启动期噪声。
     */
    ticks?: number;
  };
  /**
   * CPU 速率滑动窗快照（heap）。
   *
   * `cpuCumulative` 自进程启动累计，直接拿它算速率得到的是「生涯均值」——旧样本
   * 永不退出，容量闸会长期读出一个不再成立的结论（线上扩张被 G6 锁死的根因）。
   * 这里保留最近 ~600 拍的累计快照，用差值算窗口速率；global reset 后重建即可。
   */
  cpuRateSnapshots?: CpuRateSnapshot[];
  /**
   * 资源流状态的库存基线（heap）：房名 → 上一评估窗的末库存。
   *
   * 只在 heap：窗口差分的基线换码即清，下一窗重新播种即可；落 Memory 会白涨体积。
   * reset 后首窗按「只播种不结算」处理（与 economy 的窗口基线同一约定）。
   */
  resourceFlowStocks?: Record<string, { t: number; stocks: Record<string, number> }>;
  /** P3 能量核算 L1 计数器（bumpEnergyCounter 写入；economy 系统每窗滚动消费）。 */
  energyLedger?: { tick: number; rooms: Record<string, RoomEnergyCounters> };
  /** 远矿每 op 收支账本（key = remoteOpKey(home, target)）。
   * heap 存储：global reset 丢失可接受——重见 op 时按当前 tick 重新播种窗口，
   * 只影响 reset 后首窗的净营收统计，不参与任何决策（观测期）。 */
  remoteOpLedgers?: Map<string, RemoteOpLedger>;
  /** P3 物流请求池槽位（logistics 系统每 tick 重导出；assignment-service 同 tick 合并）。 */
  transportPool?: { tick: number; rooms: Record<string, unknown[]> };
  /**
   * 跨房运输延迟样本（heap，logistics 系统写、logistics-planner 读）。
   *
   * 每房 ring 在 logistics 模块私有 Map 里，planner 读不到；这里保留最近 N 个
   * “请求从首次出现在册到被认领”的 tick 差，供 logisticsHealth 判拥堵。
   * global reset 后清空属可接受：下一批认领即重建。
   */
  logisticsLatencyRing?: number[];
  // 【F-DEAD-1 已删除】logisticsCounters — L1 物流指标从未落地，全库零引用。
  // 物流空载率指标为纸面功能，若需重引入须同时接线生产者与消费者。
  // 【WO-4 已删除】lastDriftDiag — 只写不读的诊断字段，已清理。
  /** 本 tick 的 boost 报到分配表（lab-system 每 tick 写入）。
   * key = creep 名；ready = lab 内化合物已备足（≥ 单次 boost 用量）—
   * 报到拦截仅在 ready 时生效，避免 creep 罚站等 supplyLabs 搬运
   *（对 defender 这类威胁窗口角色，等待就是战力真空）。 */
  boostAssignments?: { tick: number; byCreep: Record<string, { labId: string; ready: boolean }> };
  /** 本 tick 的 lab 搬运需求表（lab-system 写入，supplyLabs 消费）。
   * lab 角色分配只有 lab-system 知道 — 此表是供料链的唯一化合物-lab 绑定通道。 */
  labDemands?: {
    tick: number;
    byRoom: Record<string, import("../domain/industry/types").LabDemandTable>;
  };
  /** 本 tick 的房间任务账本（每房一次，角色效用函数共享）。 */
  roomTaskLedger?: {
    tick: number;
    byRoom: Record<string, import("../creeps/support/task-ledger").RoomTaskLedger>;
  };
  /** 归位：每房每 tick 推导的关键格/道路/阻挡格集合（parking.ts 构建）。 */
  __parkRoomData?: Record<string, { tick: number; data: unknown }>;
  /** 归位：本 tick 已被预约的停车位（packed pos 集合，防聚堆）。 */
  __parkReservations?: Set<number>;
  /** 归位：__parkReservations 上次重置所在的 tick（惰性按 tick 重置）。 */
  __parkReservationsTick?: number;
  /** Action 级 CPU profiling 数据（仅当 CONFIG.debug.actionProfiling 为 true 时写入）。
   * key = "roleName/actionName/resolve|execute" | "roleName/onFlee"。按 tick 惰性重置。 */
  actionCpu?: Map<string, ActionCpuEntry>;
  /** actionCpu 上次重置所在的 tick（惰性按 tick 重置）。 */
  actionCpuTick?: number;
  /** 同一份 profiling 的 boot 内累计窗口（不按 tick 重置，供一次读取热点排序）。 */
  actionCpuWindow?: Map<string, ActionCpuEntry>;
  /** actionCpuWindow 的起始拍。 */
  actionCpuWindowSince?: number;
  /** 抽样动作剖析账本（key → 次数/耗时和/最大值）；语义见 kernel/safe-run 的 recordActionSample。 */
  actionSampleLedger?: Record<string, import("./safe-run").ActionSampleRow>;
  /** 抽样账本当前窗口的起始拍（首笔落下时记，读出后重置）。 */
  actionSampleSince?: number;
  /** Traffic Manager 的 per-tick 移动意图/锚定账本（intent.ts 构建，traffic-manager 消费）。 */
  __moveIntents?: import("../creeps/movement/intent").IntentLedger;
  /** per-tick 全局 site 创建计数器（construction-manager 与 remote-mining-manager 共享）。
   * normal = 普通槽位（每 tick 全局 1 个，自有房与远矿公平竞争）；emergency = 紧急重建槽位
   * （每 tick 1 个，独立计额）。远矿 site 永远让位 emergency。与 maxNormalLaneSites 是两个维度。 */
  sitesCreatedThisTick?: { tick: number; normal: number; emergency: number };
  /** per-tick 远矿 site 总量缓存（Σ remoteOps[*].siteCount，非 abandoned）。
   * construction-manager 全局上限判定读此值（与 ctx.globalSiteCount 相加 < maxNormalLaneSites）。
   * 由 site-quota.ts 的 getRemoteSiteTotal() 惰性构建。 */
  remoteSiteTotal?: { tick: number; count: number };
  /** 远矿 road site 跨主房总量缓存（Σ op.roadSiteCount）— 由 getRemoteRoadSiteTotal() 惰性构建。 */
  remoteRoadSiteTotal?: { tick: number; count: number };
  /** construction-manager 跳过原因 L1 计数（heap — 观测数据不上 Memory）。
   * rooms 按窗口聚合，结构化日志输出后清零。 */
  constructionSkips?: {
    rooms: Record<string, Record<string, number>>;
    total: number;
    lastReportTick?: number;
  };
  /** 死资产检测：source link 持续满足三重校验（role=source + energy=0 + !linkHasOutlet）
   * 达 DEAD_ASSET_THRESHOLD(500) tick → 判定死资产。key = link.id，value = 首次检测 tick。
   * heap 存储 — global reset 丢失可接受（reset 极少，且死资产会快速重建）。 */
  deadAssetSince?: Map<string, number>;
  /** link 几何受限标记：controller link + storage link 都放不下时标记，避免重复空转。
   * key = roomName，value = 标记 tick；LINK_CONSTRAINED_RETRY_INTERVAL(1000t) 后过期重试
   *（RCL 升级或拆改后可能解锁）。heap 存储 — global reset 丢失可接受。 */
  linkConstrained?: Map<string, number>;
  /** 拆改计划跟踪：死资产 link 检测到替代位置后创建拆改计划，跟踪
   * 「先建替代 → 验证灌能 → 拆旧」完整生命周期。key = deadLinkId，value = 拆改计划。
   * heap 存储 — global reset 丢失可接受；不进 Memory 避免结构变更与 schema 升级。 */
  dismantlePlans?: Map<string, DismantlePlan>;
  /** 拆改冷却账本：key = roomName，value = 最近一次拆改启动 tick。
   * DISMANTLE_COOLDOWN(1000t) 内不再启动新拆改 — 避免同房频繁拆改空转。
   * heap 存储 — global reset 丢失可接受（冷却期短，重开后快速恢复）。 */
  lastDismantleTick?: Map<string, number>;
  /** 累计拆改次数（拆改可观测性）：key = roomName，value = 累计启动的拆改计划数。
   * link-system.createDismantlePlan 递增，layout-metrics 采集消费。
   * heap 存储 — global reset 丢失可接受，重开后从 0 重计，不影响死资产检测/拆改逻辑。 */
  dismantleCount?: Map<string, number>;
  /** 走廊路路径缓存（漏洞 #5/#8）：key = roomName，value = 最高优先级走廊对的 PathFinder 路径。
   * 失效条件：pairKey 变化（端点 container/storage 消失或新建）/ rcl 变化（解锁新结构）/
   * anchor 变化（spawn 重建）。路径格被新建结构占用由 planCorridorRoads 内部过滤，不触发失效。
   * heap 存储 — global reset 丢失可接受（重开后首个规划周期重算，单次 PathFinder 0.5-2ms）。
   * 不进 segment — 避免 schema 升级（漏洞 #8 修正：从 segment 改为 heap）。 */
  corridorPathCache?: Map<string, CorridorPathCacheEntry>;
  /** defense-planner 的 min-cut 结果缓存（跨 global reset 从 Memory 恢复）。
   * key = roomName，value = min-cut 结果 + 核心结构签名；签名不匹配 → 重算，
   * 算法版本变更时签名前缀变化 → 旧缓存自然失效。 */
  __minCutCache?: Record<string, MinCutCache>;
  /** defense-planner 的出口位置缓存（room.find(FIND_EXIT) 结果，1000t 过期）。
   * heap 存储 — global reset 丢失可接受（重开后首个周期重建）。 */
  __exitCache?: Record<string, ExitCache>;
  /** 全局编队索引：Kernel.buildSnapshots 预构建，按 (home, remoteTarget,
   * mission) 归组的编队 creep 摘要。war-planner / power-farm-manager /
   * prospect-manager / expansion-manager 从中取子集，避免各系统独立全量遍历
   * Game.creeps（4 系统 × O(creeps) → 1 次遍历 O(creeps)）。
   * heap 存储 — global reset 丢失可接受（next tick 重建）。 */
  squadIndex?: SquadIndexEntry[];
  /** C1-F09: 全局 creep 总数 — 由 buildSnapshots 预构建，供 empire-health 消费。
   * 消除 empire-health 每 100t 的 Object.keys(Game.creeps).length 调用。 */
  totalPopulation?: number;
  /** 共享快照总线：buildSnapshots 单次遍历 Game.creeps 产出的完整 creep 摘要数组。
   * spawn-manager / assignment / logistics / logistics-planner / lab-system 消费，
   * 消除各自独立全量遍历 Game.creeps（5+ 系统 × O(M) → 1 × O(M)）。 */
  creepRefs?: CreepRef[];
  /** 阶段 1 采购需求表（publishProcurementDemands 是唯一写入口）。
   * 信道契约（审计修复）：条目持久存在直到各自 deadline —— 旧实现的 tick 守卫
   * 使整表单 tick 存活，生产者/消费者相位错开时需求静默丢失。
   * heap 存储 — global reset 丢失可接受（生产者按自身 cadence 重发）。无 schema 变更。 */
  procurementDemands?: { tick: number; byRoom: Record<string, ProcurementDemand[]> };
  /** 生产者侧指纹：每房最近一次「发布」的条数与时刻（publishProcurementDemands 就地记）。
   * 与 demandsLive 分开的理由：`demandsLive=0` 同时是"没人发布"与"发布了但消费方看时已过期"
   * 的读数，而这两种止步要修的是不同的模块（生产者 vs 信道时效）。heap 存储，可丢。 */
  procurementPublished?: Record<string, { n: number; at: number }>;
  /**
   * 生产者侧**第二道**指纹：每房最近一次「走到发布决策那一行」的时刻与算出的条数。
   *
   * 为什么 `procurementPublished` 一个数不够：它写在 `publishProcurementDemands()` 内部，
   * 而 lab-system 的两个调用点都被 `if (demands.length > 0)` 护栏包着
   * （`:302` 休眠分支、`:441` 正常分支）。于是「压根没走到那块」与「走到了、但
   * `expandReactionDemands` 算出 0 条」**都读成 published=0** —— 恰好是这把指纹被造出来
   * 要分开的那两种止步，而前者要查 lab 的控制流/相位、后者要查需求展开的口径。
   * 线上实证：1884 拍窗口里 `demandsPublished=0`，而同一次 `demandsLive=1`、`buyOk=6`
   * （那几条来自 recovery-execution，它没被护栏包住）⇒ lab 这条确实一步都没留下痕迹。
   * heap 存储，可丢。
   */
  procurementAttempted?: Record<string, { computed: number; at: number }>;
  /** factory commodity 目标缓存（factory-manager 写，distributor 的
   * stockFactoryComponents 读 — 补料锚点）。heap 存储，可丢。 */
  factoryTargets?: Record<string, string>;
  /** 阶段 4 盈余化合物卖出信号（lab-system 发布，terminal-manager 消费）。
   * lab 产出的 T3 化合物在 boost 库存已满后写入此表，供 terminal-manager 卖出变现。
   * key = 资源类型，value = 盈余量（库存 - boost 储备目标）。
   * heap 存储 — global reset 丢失可接受（下 tick 重建）。无 schema 变更。 */
  surplusCompounds?: { tick: number; items: Record<string, number> };
  /**
   * Phase B：terminal 出口需求（terminal-manager 写，distributor 的 terminal 车道读）。
   *
   * 为什么需要它：跨房矿物援助/Plan 驱动的 terminal.send 只能从 terminal 现货出货，
   * 而货常常压在 storage。无市场（私服 orders=0）时 storage 里的矿物/化合物/commodity
   * 没有任何回 terminal 的车道 —— 出口实际断裂。这里把「send 因现货不足失败」转成
   * 一张出口票，让 distributor 把货从 storage 搬到 terminal。
   *
   * 按房存、带 deadline；heap 存储，global reset 丢失可接受（terminal-manager 会重发）。
   */
  exportNeeds?: {
    tick: number;
    byRoom: Record<string, { resource: string; amount: number; deadline: number }[]>;
  };
  /** 市场行情快照（terminal-manager 每 interval 采集写入）。
   * key = 资源类型，value = { sellMin, buyMax } — 当前市场最低卖价与最高买价。
   * 所有买/卖决策以行情快照为基准计算动态价格门禁，替代 CONFIG 中的死价格。
   * heap 存储 — global reset 后首 tick 重建，无 schema 变更。 */
  marketPrices?: { tick: number; prices: Record<string, MarketPriceSnapshot> };
  /** 市场全量订单缓存（与 marketPrices 同 interval 采集）。
   * key = "type/resource"，value = 订单摘要列表。deal 函数优先从缓存读取，
   * 缺失时回退独立 getAllOrders。heap 存储 — reset 后首 tick 重建。 */
  marketOrderCache?: {
    tick: number;
    orders: Record<string, import("../domain/industry/terminal-policy").MarketOrderSummary[]>;
  };
  /** Per-room CPU 记账：kernel.runCreeps 中每只 creep 执行后按 memory.home
   * 归集 CPU 消耗。telemetry-collector 采样写入 Memory.kernel.stats.cpuByHome，
   * 供 empire-strategy / capacity 模型评估每房真实 CPU 成本。
   * heap 存储 — global reset 丢失可接受（下 tick 重建）。 */
  cpuByHome?: Map<string, number>;
  /** 各系统最近一次实际执行 tick（kernel.runSystems 记录）—— 期望自检的 P3 存活判据输入。heap 存储。 */
  systemLastRun?: Record<string, number>;
  /** 主环／post 环「预算尾丢」的聚合计数（heap，与 systemLastRun 同生命周期：
   * global reset 即清零）。这条出口故意不写 skipReason，所以没这份账就只能靠窗口抽样猜。 */
  tailDrop?: import("./tail-drop").TailDropStat;
  // 【已删除】empireTransportRequests — 帝国级跨房调拨请求池
  // 连生产者都不存在（agenda-manager 不写、logistics 不读），只有 cache 槽位和
  // 文档描述。若帝国调拨进入路线图，须重新设计完整链路而非留假装存在的槽位。
  // 【WO-DEAD 已删除】agendaMetrics — 只写不读的诊断字段，无消费者。
  /**Resource Network Snapshot（agenda-manager 每 100t 写入）。
   * heap 存储 — global reset 丢失可接受。 */
  networkSnapshot?: import("../domain/operation/network-snapshot").NetworkSnapshot;
  /**Network Health 指标（agenda-manager 每 100t 写入）。
   * heap 存储 — global reset 丢失可接受。 */
  networkHealth?: import("../domain/operation/network-health").NetworkHealthResult;
  /**Expansion Dashboard（expansion-planner 每 interval tick 写入）。
   * heap 存储 — global reset 丢失可接受。 */
  expansionDashboard?: import("../domain/expansion/dashboard").ExpansionDashboard;
  /**多资源帝国健康度（empire-economy 每 100t 写入）。
   * heap 存储 — global reset 丢失可接受（下个周期重建）。 */
  multiResourceHealth?: import("../domain/strategy/multi-resource-health").MultiResourceEmpireHealth;
  // 【WO-DEAD 已删除】resourceBottlenecks — 只写不读的诊断字段，无消费者。
  // 【WO-DEAD 已删除】empireResourceLedger — 只写不读的诊断字段，无消费者。
  /**Empire Logistics Plan（logistics-planner 每 100t 写入）。
   * 包含 Transport Requests + Routes + 成本/时间/风险估算。
   * heap 存储 — global reset 丢失可接受（下个周期重建）。 */
  logisticsPlan?: {
    tick: number;
    plan: import("../domain/logistics/transport-plan").TransportPlan;
  };
  // 【WO-DEAD 已删除】logisticsDashboard — 只写不读的仪表盘字段，无消费者。
  /** 业务动作回执（last-only，纯观测，不参与决策）。 */
  obs?: import("./observability").BusinessObservations;
  /** 已接受、待下一拍结算信用的市场 deal（纯观测）。 */
  pendingDealCredits?: Record<string, import("./observability").PendingDealCredit>;
  /**Empire Logistics Health（logistics-planner 每 100t 写入）。
   * heap 存储 — global reset 丢失可接受。 */
  logisticsHealth?: import("../domain/logistics/logistics-health").LogisticsHealthResult;
  /**Empire Logistics Capacity（logistics-planner 每 100t 写入）。
   * heap 存储 — global reset 丢失可接受。 */
  logisticsCapacity?: {
    tick: number;
    result: import("../domain/logistics/capacity-planning").EmpireCapacityResult;
  };
  // 【WO-DEAD 已删除】logisticsScaling — 只写不读的观测字段，无消费者。
  /**Transport Accounting 运行时追踪（logistics-planner 每 100t 写入）。
   * 包含 summary 统计 + entries 每条交付义务（键 = demandId）的会计明细。
   * 标注为观测字段 — summary+entries 均无代码消费者，
   * 保留在 heap 供 console 内省。 */
  logisticsAccounting?: {
    tick: number;
    summary: {
      totalRequested: number;
      totalAssigned: number;
      totalLoaded: number;
      totalDelivered: number;
      totalLost: number;
      totalRemaining: number;
      totalCost: number;
      avgDeliveryRate: number;
      avgLossRate: number;
      completedCount: number;
      activeCount: number;
    };
    entries: import("../domain/logistics/transport-accounting").TransportAccounting[];
  };
  /**Empire Health 综合评估结果（empire-health-system 每 100t 写入）。
   * 包含 8 维度健康度 + Hysteresis 等级 + 瓶颈维度 + 恢复中标记。
   * heap 存储 — global reset 丢失可接受（下个周期重建）。 */
  empireHealth?: import("../domain/strategy/empire-health").EmpireHealthResult;
  /**Failure Propagation 失败传播图（empire-health-system 每 100t 写入）。
   * 包含活跃失败节点 + 传播边 + 根因/症状标记。
   * heap 存储 — global reset 丢失可接受。 */
  failureGraph?: import("../domain/strategy/failure-propagation").FailureGraph;
  /**Recovery Priority 恢复优先级列表（empire-health-system 每 100t 写入）。
   * 排序后的恢复动作列表，供执行系统消费。
   * heap 存储 — global reset 丢失可接受。 */
  recoveryActions?: import("../domain/strategy/recovery-priority").RecoveryAction[];
  /**Autonomy Status 自治状态（empire-health-system 每 100t 写入）。
   * 包含 Autonomy Score + No-Progress + Thrashing 检测结果。
   * heap 存储 — global reset 丢失可接受。 */
  autonomyStatus?: import("../domain/strategy/autonomy-metrics").AutonomyStatus;
  /**Recovery Cooldown Table（empire-health-system 维护，跨 tick 持久）。
   * key = cooldownKey(domain, room)，value = cooldown entry。
   * heap 存储 — global reset 丢失可接受（冷却期短，重开后快速重建）。 */
  recoveryCooldowns?: import("../domain/strategy/recovery-priority").CooldownTable;
  /**structural_no_room 连续无法归因周期计数（empire-health-system 维护）。
   * key = `domain:type`，value = 连续被能力门拦截的评估周期数；达
   * STRUCTURAL_NO_ROOM_ESCALATION_STREAK 时经 escalation 路径显形（阶段 E，BIZ-4）。
   * heap 存储 — global reset 丢失可接受（streak 断线后从 0 重新累计，升级只延迟不丢失）。 */
  structuralNoRoomStreak?: Map<string, number>;
  /**健康度历史（empire-health-system 追踪，用于 Thrashing 检测）。heap 存储。 */
  __healthHistory?: Array<{ tick: number; level: string; score: number }>;
  /**姿态历史（empire-health-system 追踪，用于 Thrashing 检测）。heap 存储。 */
  __postureHistory?: Array<{ tick: number; posture: string }>;
  /**净能量流历史（empire-health-system 追踪，用于 No-Progress 检测）。heap 存储。 */
  __netFlowHistory?: number[];
  /**总储备历史（empire-health-system 追踪，用于 No-Progress 检测）。heap 存储。 */
  __reserveHistory?: number[];
  /**总人口历史（empire-health-system 追踪，用于 No-Progress 检测）。heap 存储。 */
  __populationHistory?: number[];
  /**失败计数历史（empire-health-system 追踪，用于 No-Progress 检测）。heap 存储。 */
  __failureCountHistory?: number[];
  /**连续稳态 tick 数（empire-health-system 追踪，用于 Autonomy Score）。heap 存储。 */
  __consecutiveStableTicks?: number;
  /**累计检测到的失败数（empire-health-system 追踪，用于 Autonomy Score）。heap 存储。 */
  __totalFailuresDetected?: number;
  /**累计自动恢复的失败数（empire-health-system 追踪，用于 Autonomy Score）。heap 存储。 */
  __autoRecoveredFailures?: number;
  /**累计扰动次数（empire-health-system 追踪，用于 Autonomy Score）。heap 存储。 */
  __perturbationCount?: number;
  /**累计恢复总时间（empire-health-system 追踪，用于 Autonomy Score）。heap 存储。 */
  __totalRecoveryTime?: number;
  /**失败领域循环计数（empire-health-system 追踪，用于 Thrashing 检测）。heap 存储。 */
  __failureDomainCycles?: Record<string, number>;
  /**Recovery Action 追踪表（recovery-execution-system 维护，跨 tick 持久）。
   * key = idempotencyKey(domain:type:room)，value = RecoveryActionRecord。
   * heap 存储 — global reset 丢失可接受（冷却期短，重开后快速重建）。 */
  recoveryActionTable?: import("../domain/strategy/recovery-lifecycle").RecoveryActionTable;
  /**Recovery 统计数据（recovery-execution-system 每 interval tick 写入）。heap 存储。 */
  recoveryStats?: import("../domain/strategy/recovery-lifecycle").RecoveryStats;
  /**Recovery Before-State 快照（用于 Verification 的 Before/After 对比）。heap 存储。 */
  recoveryBeforeStates?: Map<
    string,
    import("../domain/strategy/recovery-lifecycle").RecoveryWorldSnapshot
  >;
  /**per-tick 威胁评估结果（room-state 每 tick 对有威胁的自有房写入）。
   * key = roomName，value = ThreatAssessment。tower-defense / war-planner 消费。
   * heap 存储 — global reset 丢失可接受（下 tick 重建）。仅 threatCount > 0 的房有条目。 */
  threatAssessments?: Map<string, import("../domain/defense/threat-assessment").ThreatAssessment>;
  /**per-tick 远矿防御决策结果（remote-mining-manager 按 interval 写入）。
   * key = targetRoomName，value = RemoteDefenseDecision。诊断观测字段。
   * heap 存储 — global reset 丢失可接受。 */
  remoteDefenseDecisions?: Map<
    string,
    import("../domain/defense/remote-defense").RemoteDefenseDecision
  >;
  /**per-interval 军事行动计划结果（war-planning-system 按 interval 写入）。
   * 供 war-planner 消费。heap 存储 — global reset 丢失可接受。 */
  warPlanCache?: {
    tick: number;
    plan: import("../domain/military/war-planning").WarPlan | undefined;
  };
  /** 最近一次 war-planning pass 的候选漏斗计数（每 pass 换新对象，不由老化批复用）。
   * 由 intelligence 的老化批每 100 拍与 `intelCoverage` 同拍快照进 Memory —— 两道读数必须
   * 同时刻才答得出「池子里有 7 间房，为什么候选是 0」。
   * heap 存储 — global reset 丢失可接受（下一个 pass 即重建）。undefined = 本进程还没跑过 war-planning。 */
  warFunnelScratch?: import("../domain/military/war-planning").WarFunnelCounters;
  /** 观察交接缓冲：room-observer 采集管线写入，intelligence 系统采用后清空。
   * heap 存储 — global reset 丢失可接受（情报按 TTL 重访重建）；写侧有界，
   * 超限丢弃最旧（观察可复采，无丢失风险）。 */
  intelHandoff?: import("../domain/intel").RoomObservation[];
  /**战争物流需求（war-planning-system 从 WarPlan.logisticsRequirement 提取写入）。
   * 供 logistics-planner 消费作为额外 demand node。heap 存储 — global reset 丢失可接受。 */
  warLogisticsDemand?: {
    tick: number;
    sponsor: string;
    targetRoom: string;
    energy: number;
    boost: number;
    transport: number;
    replacement: number;
  };
  /**战争止损信号（war-planner demobilize 时写入）。
   * 供 recovery-execution-system 消费，触发经济恢复动作。
   * 修复：recovery-execution-system 通过纯函数 mapAbortSignalsToRecoveryActions
   * 将信号转换为 RecoveryAction，复用 recovery lifecycle 幂等机制。
   * heap 存储 — global reset 丢失可接受。 */
  warAbortSignals?: {
    tick: number;
    reason: string;
    targetRoom: string;
    sponsor: string;
    spawned: number;
    outcome: string;
    /** operationId（如果来自 war-planning 路径，诊断关联用）。 */
    operationId?: string;
  };

  /** AI-2 修复：最近一次扩张结果摘要（heap only）。
   * 由 recordExpansionOutcome 写入，供 experience-collector 的
   * buildOutcomeCollectionInput case "expansion" 通过 decisionId 匹配读取。
   * decisionId 是唯一稳定关联键：由 collectExpansionDecisions 分配，
   * 存储在 Memory.kernel.expansion.decisionId 中，整个扩张生命周期不变。
   * heap 存储 — global reset 丢失可接受（与 ring buffer 同生命周期）。 */
  lastExpansionOutcome?: {
    /** 目标房名。 */
    target: string;
    /** outcome code: 0=success, 1=stolen, 2=timeout, 3=lost, 4=aborted */
    outcomeCode: number;
    /** 扩张完成/终止 tick。 */
    completedTick: number;
    /** 扩张持续时间（tick）。 */
    duration: number;
    /** 扩张开始 tick（expansion.startedAt）— 最后一次状态转换的 tick。
     * 注意：startedAt 在状态机推进中被反复覆盖，不能作为唯一关联键。 */
    startedAt: number;
    /** 关联的 DecisionRecord.decisionId — 唯一稳定关联键。
     * 与 ExperienceRecord.decision.decisionId 直接匹配。 */
    decisionId?: string;
  };

  /** E7: site 进度追踪 — 跨 tick 记录每个 site 的进度快照，用于检测长期无进展。
   * key = site id，value = { lastProgress, lastProgressTick, builderVisits }。
   * heap 存储 — global reset 丢失可接受（追踪数据是观测数据，reset 后重建）。 */
  siteProgressTracker?: Map<
    string,
    {
      lastProgress: number;
      lastProgressTick: number;
      builderVisits: number;
    }
  >;

  /** E8: 路径失败追踪 — 跨 tick 记录每个 creep 的移动失败次数和最近成功 tick。
   * key = roomName:creepName，value = { lastSuccessTick, consecutiveFailures }。
   * heap 存储 — global reset 丢失可接受（追踪数据是观测数据，reset 后重建）。 */
  pathFailureTracker?: Map<
    string,
    {
      lastSuccessTick: number;
      consecutiveFailures: number;
    }
  >;

  // ── Per-tick per-room shared find caches (roles layer) ──────────
  // 角色层 per-tick 共享缓存：同房多 creep 共享一次 room.find 结果。
  // 生命周期单 tick（tick 字段守卫）。global reset 后首 tick 重建。

  /** 远矿房掉落能量列表（remote-hauler 共享）。 */
  __remoteDropped?: Record<string, { tick: number; list: Resource[] }>;
  /** 房间内 hostile creep 列表（targeting + remote-defender 共享）。 */
  __hostilesCache?: Record<string, { tick: number; creeps: Creep[] }>;
  /** 房间内 body-aware 威胁 creep 缓存（targeting.getRoomThreatsCached 每 tick 写入）。 */
  __roomThreatsCache?: Record<string, { tick: number; creeps: Creep[] }>;
  /** 远矿房 InvaderCore 列表（invader-core + core-clearer + reserver 共享）。 */
  __remoteInvaderCore?: Record<string, { tick: number; cores: StructureInvaderCore[] }>;
  /** 远矿房废墟列表（core-clearer + remote-hauler 共享）。 */
  __remoteRuins?: Record<string, { tick: number; list: Ruin[] }>;
  /** 远矿房坟墓列表（remote-hauler 共享）。 */
  __remoteTombstones?: Record<string, { tick: number; list: Tombstone[] }>;
  /** 战争房敌方结构列表（attacker 共享）。 */
  __warStructures?: Record<string, { tick: number; list: AnyStructure[] }>;
  /** 战争房/PB 房 power bank（attacker 共享）。 */
  __powerBanks?: Record<string, { tick: number; pb: StructurePowerBank | undefined }>;
  /** PB 房掉落 power + 含 power 废墟（pb-collector 共享）。 */
  __pbRoomCache?: Record<string, { tick: number; droppedPower: Resource[]; powerRuins: Ruin[] }>;
  /** 远矿房 source 列表（remote-harvester 共享）。 */
  __remoteSources?: Record<string, { tick: number; sources: Source[] }>;
  /** 房间内己方 creep 列表（remote-harvester/healer 共享）。 */
  __myCreepsCache?: Record<string, { tick: number; creeps: Creep[] }>;
  /** 跨房 remoteHarvester 查询（remote-harvester occupancy 统计用）。 */
  __remoteHarvestersByTarget?: Record<string, { tick: number; creeps: Creep[] }>;
  /** remote-defender 防守位锚点扫描（room-scans.findContainersCached）。 */
  __containersCache?: Record<string, { tick: number; containers: StructureContainer[] }>;
  /** remote-hauler 通勤建路扫描（room-scans.findMySitesCached）。 */
  __mySitesCache?: Record<string, { tick: number; sites: ConstructionSite[] }>;
  /** dismantler 路径阻断墙扫描（room-scans.findWallsCached）。 */
  __wallStructures?: Record<string, { tick: number; list: StructureWall[] }>;

  /** 威胁未决心跳上报限频（tower-defense 写）— 房间级最近一次上报 tick。
   * heap 存储 — global reset 丢失可接受（威胁持续在场时快速重建）。 */
  threatUnhandledAt?: Record<string, number>;

  /** 远矿目标房间名集合（Kernel.buildSnapshots 预构建）。
   * economy 的 sampleRoomFlows 消费：采样范围 = owned 房 + 此集合中的远矿目标。 */
  remoteTargetRooms?: ReadonlySet<string>;
}

/**
 * 采购需求 — 消费方向采购方（terminal-manager）传递的结构化需求信号。
 * resource 可是基础矿 / 中间产物 / 化合物 / power / G — 任何可在市场交易的资源。
 */
export interface ProcurementDemand {
  /** 资源类型（基础矿/中间产物/化合物/power/G）。 */
  resource: string;
  /** 缺口量（目标量 - 当前库存）。 */
  amount: number;
  /** 优先级（0-100，越高越急）：反应原料 20-30 / boost 30-40 / commodity 10-15。 */
  priority: number;
  /** 截止 tick（超过则降级/放弃，防僵尸需求）。 */
  deadline: number;
  /** 来源标记（诊断用，如 "lab-reaction" / "factory-commodity" / "boost"）。 */
  reason: string;
}
/**
 * 发布房间采购需求 — 全表唯一写入口（多生产者合并语义）。

 * 历史：lab-system（两处）与 factory-manager 曾各自整表覆写 byRoom[room]，
 * 且 tick 守卫使容器单 tick 存活 —— 后写者覆盖先写者、跨 tick 需求静默蒸发，
 * 终端 200t 相位几乎永远看不到完整需求（lab 基础矿买入通道长期半死）。
 * 合并规则：同资源新发布覆盖旧条目；其他资源条目保留；写入时顺手丢弃已过期项。
 */
export function publishProcurementDemands(
  roomName: string,
  demands: readonly ProcurementDemand[],
  tick: number,
): void {
  const g = globalCache();
  if (!g.procurementDemands) g.procurementDemands = { tick, byRoom: {} };
  g.procurementDemands.tick = tick;
  const merged = new Map<string, ProcurementDemand>();
  for (const d of g.procurementDemands.byRoom[roomName] ?? []) {
    if (d.deadline > tick) merged.set(d.resource, d);
  }
  for (const d of demands) merged.set(d.resource, { ...d });
  g.procurementDemands.byRoom[roomName] = Array.from(merged.values());
  // 生产者侧指纹：记的是「生产者交出了几条」，与合并/过期过滤后的表内容无关 ——
  // 这个数唯一要回答的问题是「发布这一行到底有没有被执行」。配合消费侧 demandsLive
  // 才能把「没人发布」与「发了但消费方看时已过期」分开店（两者此前都读成同一个 0）。
  (g.procurementPublished ??= {})[roomName] = { n: demands.length, at: tick };
}

/**
 * 记「走到了采购需求的发布决策」这一事实本身，与随后是否真的发出无关。
 * 调用点必须**在 `if (demands.length > 0)` 之外**——这行唯一的作用就是把
 * 「没走到」与「走到但算出 0 条」分开，写在护栏里面就白记了。
 */
export function recordProcurementAttempt(roomName: string, computed: number, tick: number): void {
  const g = globalCache();
  (g.procurementAttempted ??= {})[roomName] = { computed, at: tick };
}

/** 市场行情快照 — 单种资源在采集时刻的最低卖价与最高买价。 */
export interface MarketPriceSnapshot {
  /** 市场最低卖单价格（买入基准）。0 = 无卖单。 */
  sellMin: number;
  /** 市场最高买单价格（卖出基准）。0 = 无买单。 */
  buyMax: number;
}

/** 编队索引条目 — 仅记录编队判定所需的最小字段集（不持有 Creep 引用）。 */
export interface SquadIndexEntry {
  /** creep 名（用于 recycle 标记等操作）。 */
  name: string;
  /** 角色（attacker / healer / scout / claimer / pbCollector / worker / builder 等）。 */
  role: string;
  /** memory.home — 编队归属房。 */
  home: string;
  /** memory.remoteTarget — 远程目标房（war/PB/远矿/扩张目标）。 */
  remoteTarget?: string;
  /** memory.mission — 任务标记（powerBank / powerCollect）。 */
  mission?: string;
  /** body 中是否有 boost 部件（war-planner boost 门禁判定）。 */
  boosted: boolean;
  /** 是否正在孵化（spawning=true — war-planner 编队统计计入 live 而非 pending）。 */
  spawning: boolean;
}

/**
 * 共享快照总线 — buildSnapshots 单次遍历 Game.creeps 产出的完整 creep 摘要。
 * 消除 5+ 系统各自独立遍历 Game.creeps 的冗余（spawn-manager / assignment /
 * logistics / logistics-planner / lab-system），250 creep × 7 遍历 → 1 遍历。
 */
export interface CreepRef {
  name: string;
  role: string;
  home: string;
  spawning: boolean;
  sourceId?: Id<Source>;
  spawnIndex?: number;
  recycle: boolean;
  ticksToLive?: number;
  bodyLength: number;
  body: BodyPartDefinition[];
  /** memory.remoteTarget — 远程目标房（scout 侦察目标等）。 */
  remoteTarget?: string;
  /** memory.mode — 当前模式（acquire/work/idle/flee）。 */
  mode?: string;
  /** memory.mission — 任务标记（powerBank/powerCollect）；lab-system 给 PB healer 抬 lab 优先级。 */
  mission?: string;
  /** memory.linkKeeperPost — 固定 Link 岗位，供旧物流角色让位。 */
  linkKeeperPost?: "storage" | "spawn";
  assignment?: {
    id: string;
    kind: string;
    sourceId?: string;
    targetId?: string;
    leaseUntil?: number;
  };
  roomName: string;
  x: number;
  y: number;
  energyCarried: number;
}

/**
 * 拆改计划（完整 Plan 契约）。
 * 生命周期：waiting（替代 link 未建成，construction-manager 检查替代任务 state）→
 * validating（替代建成，等 500t 验证灌能 energy > 0）→ 终态。
 * 终态：success（验证灌能成功 → destroy 旧 link + clearDeadAssetLink）；
 * aborted（ttl 到期 DISMANTLE_TTL=1500t 或替代任务被清理，保留旧 link）；
 * fallback（验证超时且替代 energy=0 → markLinkConstrained + clearDeadAssetLink，避免重复空转）。
 * 战时降级：colonyState === "defense" 时暂停处理（不 destroy，保留计划），恢复 peace 后继续。
 */
export interface DismantlePlan {
  /** 死资产 link 的 id（待拆除）。 */
  deadLinkId: string;
  roomName: string;
  /** 替代 link 的 build task key（用于在 buildQueue 中追踪替代 link 建造状态）。 */
  replacementKey: string;
  /** 替代 link 的位置（验证阶段查找结构用）。 */
  replacementPos: { x: number; y: number };
  startedAt: number;
  /** ttl 到期 tick（startedAt + DISMANTLE_TTL）。到期未完成 → abort。 */
  expiresAt: number;
  /** 当前状态：waiting（等替代建成） / validating（验证替代灌能）。 */
  state: "waiting" | "validating";
  /** 进入 validating 状态的 tick（用于计算验证超时）。state=waiting 时为 undefined。 */
  validatingSince?: number;
}

/** 走廊路路径缓存条目（漏洞 #5/#8）：缓存最高优先级走廊对的 PathFinder 结果，
 * 避免每 50 tick 重算。失效由 signature 比对完成：pairKey + rcl + anchor 任一变化即失效。 */
export interface CorridorPathCacheEntry {
  /** 走廊对签名 "fromx,fromy→tox,toy"，端点变化即失效。 */
  pairKey: string;
  /** 缓存时的 RCL，RCL 升级即失效（解锁新结构，路径可能变化）。 */
  rcl: number;
  /** 缓存时的锚点位置，spawn 重建即失效。 */
  anchor: { x: number; y: number };
  /** PathFinder 计算的路径格列表（未过滤占用）。 */
  path: { x: number; y: number }[];
  tick: number;
}

/** defense-planner 的 min-cut 结果缓存条目：核心结构签名变化 → 重算；
 * 算法版本戳（MINCUT_ALGO_VERSION）拼入 signature 前缀，旧版本缓存自然失效。 */
export interface MinCutCache {
  /** 核心结构位置的签名（含算法版本前缀，用于检测是否需要重算）。 */
  signature: string;
  result: { rampartPositions: { x: number; y: number }[]; complete: boolean };
  tick: number;
}

/** defense-planner 的出口位置缓存条目（room.find(FIND_EXIT) 结果，1000t 过期）。 */
export interface ExitCache {
  positions: { x: number; y: number }[];
  tick: number;
}

/**
 * 从 squadIndex 中查询编队成员 — 供 war-planner / power-farm-manager /
 * prospect-manager / expansion-manager 复用，替代各自独立遍历 Game.creeps。

 * 过滤维度均为可选：undefined = 不过滤该维度。
 * 返回的条目可直接用于统计计数；如需对 Creep 对象操作（如标记 recycle），
 * 调用方按 name 从 Game.creeps 取 — 这比全量遍历廉价得多（通常 ≤ 十几条）。
 */
export function querySquad(filter: {
  home?: string;
  remoteTarget?: string;
  role?: string;
  mission?: string;
}): readonly SquadIndexEntry[] {
  const idx = globalCache().squadIndex;
  if (!idx) return [];
  return idx.filter(
    e =>
      (filter.home === undefined || e.home === filter.home) &&
      (filter.remoteTarget === undefined || e.remoteTarget === filter.remoteTarget) &&
      (filter.role === undefined || e.role === filter.role) &&
      (filter.mission === undefined || e.mission === filter.mission),
  );
}

/**
 * P3 能量核算 L1 计数器（平台 Metrics 设施）。
 * 结构镜像 domain/economy/accounting.EnergyLedger —— kernel 不 import 业务类型，
 * 两侧字段集必须保持一致（economy 系统按结构消费）。
 */
export interface RoomEnergyCounters {
  harvested: number;
  pickedUp: number;
  spawned: number;
  recycledRefund: number;
  upgraded: number;
  built: number;
  repaired: number;
  towerSpent: number;
  /** 用途分桶（纯观测，精确划分 towerSpent：三者之和恒等于合计；不进 CONSUMPTION_FIELDS）。 */
  towerSpendCombat: number;
  towerSpendStructures: number;
  towerSpendWalls: number;
  // 【审计修复 Phase 4-5】市场交易能量入 L1 账本 — 买入/卖出的能量量。
  // 消除 drift 恒等式的市场交易缺口（之前 market.deal 的能量买卖未入账，
  // pool 变化被 drift 捕获但不精确）。
  bought: number;
  sold: number;
  /** 跨房「发出」侧对偶项（与收端 imported 成对）—— 见 accounting.ts。 */
  exported: number;
  /** 交易运费：从本房 terminal 真烧掉的能量，进消费侧（不可记进 sold）。 */
  tradeFee: number;
  /**
   * 运费的通道分桶（纯观测，**不进** CONSUMPTION_FIELDS ⇒ 不改净流口径）：
   * 合计格把买料/卖矿/互济/卖能量混在一起，而本服实测运费占货量 3%~87% 随对手房变化，
   * 只有分桶后"卖能量是不是净亏"才可判。恒等式 `tradeFee ≥ sell桶 + buy桶`。
   */
  tradeFeeEnergySell: number;
  tradeFeeEnergyBuy: number;
  /** 工业池实扣能量（纯观测，不进 CONSUMPTION_FIELDS；drift 解释项加回）。 */
  industrialSpend: number;
  /** 核弹发射耗能（industrialSpend 的子集；nuker 储能不在受踪池 ⇒ drift 不补）。 */
  nukeSpend: number;
  /**
   * 跨房导入本房的能量（carrier 卸能 + 远矿 hauler 交付到本房 sink 时计）。
   * **已并入 `ledgerIncome`**（见 accounting.ts），对偶项是 `exported`。
   * 只记跨房：房内 container→storage 的搬运不计，否则同一度电记两次收入。
   */
  imported: number;
}

export type EnergyCounterField = keyof RoomEnergyCounters;

/**
 * L1 计数累加（每 tick 近零成本，声明：聚合档位=economy 50tick 窗）。
 * 计数在堆生命周期内**累计**（不按 tick 重置）——核算窗取前后两次累计差值，
 * 中间 tick 的账不丢。非法输入（非有限/非正）静默忽略，维持 ≥0 不变量。
 * global reset 清零可接受：economy 系统按「无基线/tick 断档」重新播种窗口起点。
 */
export function bumpEnergyCounter(
  roomName: string,
  field: EnergyCounterField,
  amount: number,
): void {
  if (!(amount > 0) || !Number.isFinite(amount)) return;
  const g = globalCache();
  if (g.energyLedger === undefined) {
    g.energyLedger = {
      tick: (globalThis as { Game?: { time?: number } }).Game?.time ?? 0,
      rooms: {},
    };
  }
  const entry = (g.energyLedger.rooms[roomName] ??= {
    harvested: 0,
    pickedUp: 0,
    spawned: 0,
    recycledRefund: 0,
    upgraded: 0,
    built: 0,
    repaired: 0,
    towerSpent: 0,
    towerSpendCombat: 0,
    towerSpendStructures: 0,
    towerSpendWalls: 0,
    bought: 0,
    sold: 0,
    imported: 0,
    exported: 0,
    tradeFee: 0,
    tradeFeeEnergySell: 0,
    tradeFeeEnergyBuy: 0,
    industrialSpend: 0,
    nukeSpend: 0,
  });
  entry[field] += amount;
}

// ─── 远矿 op 账本存储（观测期；净营收口径在 domain/remote/op-ledger）───
// 键格式由 store 侧独占，调用方不自行拼接或解析。

const OP_LEDGER_SEP = "|";

function remoteOpLedgerKey(home: string, target: string): string {
  return `${home}${OP_LEDGER_SEP}${target}`;
}

/** 读某 op 的账本；不存在时返回 undefined（不播种，供调用方判定 reset 后空壳）。 */
export function peekRemoteOpLedger(home: string, target: string): RemoteOpLedger | undefined {
  return globalCache().remoteOpLedgers?.get(remoteOpLedgerKey(home, target));
}

/** 写入（覆盖）某 op 的账本。跨 global reset 的恢复与播种走此入口。 */
export function setRemoteOpLedger(home: string, target: string, ledger: RemoteOpLedger): void {
  const g = globalCache();
  if (!g.remoteOpLedgers) g.remoteOpLedgers = new Map();
  g.remoteOpLedgers.set(remoteOpLedgerKey(home, target), ledger);
}

/** 取（或按当前 tick 播种）某 op 的账本。 */
function getRemoteOpLedger(home: string, target: string): RemoteOpLedger {
  const existing = peekRemoteOpLedger(home, target);
  if (existing) return existing;
  const tick = currentTick();
  // 字面量须覆盖 RemoteOpLedger 全部字段——domain 侧加字段时此处编译失败，防漂移。
  const created: RemoteOpLedger = {
    delivered: 0,
    spawnCost: 0,
    refund: 0,
    infraCost: 0,
    cpuPerTick: 0,
    windowStart: tick,
    lastTick: tick,
  };
  setRemoteOpLedger(home, target, created);
  return created;
}

/** 记一笔 op 收支。target 缺失（非远矿 creep）或金额非法时静默跳过。 */
export function bumpRemoteOpLedger(
  home: string,
  target: string | undefined,
  field: RemoteOpLedgerField,
  amount: number,
): void {
  if (!target) return;
  if (!(amount > 0) || !Number.isFinite(amount)) return;
  const l = getRemoteOpLedger(home, target);
  l[field] += amount;
  l.lastTick = currentTick();
}

/** 遍历全部 op 账本（键解析集中在此，调用方拿结构化条目）。 */
export function eachRemoteOpLedger(): {
  home: string;
  target: string;
  ledger: RemoteOpLedger;
}[] {
  const map = globalCache().remoteOpLedgers;
  if (!map || map.size === 0) return [];
  const out: { home: string; target: string; ledger: RemoteOpLedger }[] = [];
  for (const [key, ledger] of map) {
    const sep = key.indexOf(OP_LEDGER_SEP);
    if (sep < 0) continue;
    out.push({
      home: key.slice(0, sep),
      target: key.slice(sep + OP_LEDGER_SEP.length),
      ledger,
    });
  }
  return out;
}

/**
 * 丢弃某母房下不再存在的 op 账本（op 废弃/删除时调用）。
 * 不清理会让重新开启同一目标房时继承旧计数，净营收从第一笔交付起就是错的。
 */
export function pruneRemoteOpLedgers(home: string, liveTargets: ReadonlySet<string>): void {
  const map = globalCache().remoteOpLedgers;
  if (!map || map.size === 0) return;
  const prefix = `${home}${OP_LEDGER_SEP}`;
  for (const key of Array.from(map.keys())) {
    if (!key.startsWith(prefix)) continue;
    if (liveTargets.has(key.slice(prefix.length))) continue;
    map.delete(key);
  }
}

function currentTick(): number {
  return (globalThis as { Game?: { time?: number } }).Game?.time ?? 0;
}

/** 取（或建行）某房的通勤建路账本。写者两处：creep 侧记「为什么没施工」，
 * road-planner 侧记「实际建成什么」。这里的零值字面量是全仓唯一建行处 ——
 * 类型契约在 domain/logistics/road-build，而内核不得值导入业务模块，所以零值在此就地构造。 */
export function roadBuildCounters(room: string): RoadBuildCounters {
  const g = globalCache();
  const ledger = (g.roadBuildLedger ??= {});
  return (ledger[room] ??= {
    calls: 0,
    noEnergy: 0,
    noEnergyInRange: 0,
    noWork: 0,
    noWorkInRange: 0,
    noSiteAtAll: 0,
    outOfRange: 0,
    outOfRangeNear: 0,
    outOfRangeMid: 0,
    outOfRangeFar: 0,
    built: 0,
    buildRejected: 0,
    builtRemoteLeg: 0,
    roadProgressSum: 0,
    roadSitesPending: 0,
    roadsBuilt: 0,
  });
}

/** 取（或建行）某远矿目标房的搬运逐趟账本。零值字面量是全仓唯一建行处（同 roadBuildCounters）。 */
export function haulTripCounters(
  room: string,
): import("../domain/remote/haul-trip").HaulTripCounters {
  const g = globalCache();
  const ledger = (g.haulTripLedger ??= {});
  return (ledger[room] ??= {
    trips: 0,
    fullTrips: 0,
    partialTrips: 0,
    ticks: 0,
    wait: 0,
    load: 0,
    cap: 0,
    home: 0,
    outbound: 0,
  });
}

/** 取（或建行）某自有房的 Observer 请求账本。写者唯一：systems/room-observer.ts；
 * 读者：telemetry-collector flush ⇒ Memory.kernel.stats.observe。零值字面量全仓唯一建行处 ——
 * 类型契约在 domain/intel，内核不得值导入业务模块，所以零值在此就地构造。 */
export function observeCounters(room: string): ObserveCounters {
  const g = globalCache();
  const ledger = (g.observeLedger ??= {});
  return (ledger[room] ??= {
    gate: 0,
    noObserver: 0,
    noTarget: 0,
    ok: 0,
    codes: {},
    captured: 0,
    lostVision: 0,
    staleSlot: 0,
  });
}

/** 取（或建行）某房的 Safe mode 出口账本。写者唯一：systems/military/tower-defense.ts；
 * 读者：telemetry-collector flush ⇒ Memory.kernel.stats.safeMode。零值字面量全仓唯一建行处。 */
export function safeModeCounters(room: string): SafeModeCounters {
  const g = globalCache();
  const ledger = (g.safeModeLedger ??= {});
  return (ledger[room] ??= {
    tried: 0,
    guardMiss: 0,
    codes: {},
    suppressed: 0,
  });
}

/** 取（或建行）某房的遗留物回收账本。写者唯一：creeps/engine/actions/pickup.ts。 */
export function remainsLootCounters(room: string): RemainsLootCounters {
  const g = globalCache();
  const ledger = (g.remainsLootLedger ??= {});
  return (ledger[room] ??= { buckets: {} });
}

/**
 * 取（或建行）某房某链位的漏斗（桶键 = String(minAmount)）。
 * 零值字面量全仓唯一建行处——新增列只改这里，否则旧条目缺键会被 `+=` 写成 NaN。
 */
export function remainsLootBucket(room: string, minAmount: number): RemainsLootBucket {
  const counters = remainsLootCounters(room);
  const key = String(minAmount);
  return (counters.buckets[key] ??= {
    seen: 0,
    belowThreshold: 0,
    eligible: 0,
    resolved: 0,
    executed: 0,
    skippedMineralNoBank: 0,
    skippedNoResource: 0,
  });
}

/** 取（或建行）某房的零容量遗留盲点。写者唯一：systems/room-snapshot.ts。 */
export function remainsBlindCounters(room: string): RemainsBlindCounters {
  const g = globalCache();
  const ledger = (g.remainsBlindLedger ??= {});
  return (ledger[room] ??= {
    snapshotTicks: 0,
    inSnapshot: 0,
    blindFiltered: 0,
  });
}
/** Screeps 沙箱 `global` 对象的类型安全访问器。
 * 用 `globalThis` 避免与 `@types/node` 的 `global` 类型冲突（沙箱中二者同一作用域）。
 * 所有字段可选，必须在 global reset 后可惰性重建。 */
export function globalCache(): GlobalCache {
  return globalThis as unknown as GlobalCache;
}
