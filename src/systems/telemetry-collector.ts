/** Telemetry Collector */

import { packEventPayload } from "../kernel/event-log";
import { ACTION_SAMPLE_WINDOW, actionSampleReadout } from "../kernel/safe-run";
import type { Priority, System, TickContext } from "../kernel/contracts";
import { CONFIG } from "../config";
import { globalCache, type CpuRateSnapshot } from "../kernel/global-cache";
import { systemPhase } from "../kernel/phase";
import { freshTailDropStat } from "../kernel/tail-drop";
import {
  readCpuSegment,
  readEconomySegment,
  readEventLogSegment,
  markCpuDirty,
  markEconomyDirty,
  markEventLogDirty,
} from "../kernel/segment-store";
import {
  sampleCpu,
  sampleEconomy,
  summarizeCpuPeak,
  summarizeRoles,
  type PopulationSnapshot,
  type HeapSample,
} from "../kernel/timeseries";
import { drainEventBuffer, EventKind } from "../kernel/event-log";
import { ringPush, ringToArray } from "../kernel/ring-buffer";
import { log } from "../kernel/log";
import { settleDealCredits } from "../kernel/observability";

// ─── 系统定义 ───────────────────────────────────────────────

const round2 = (v: number): number => Math.round(v * 100) / 100;

/**
 * 房榜的显示上限。
 *
 * 房集合含过境房 ⇒ 规模**无界**，所以这里不放开截断，而是**留痕**：同一发里落一列
 * `cpuPerTickByRoomCount`，报截断**前**的房数。理由＝这张榜的唯一用途是把交通解算量按房加总
 * （实测那笔「ΣbyRoom 3.056 对 `cpuRate.bySystem["traffic-manager"]` 3.23 ⇒ 未覆盖两段 0.17/拍」
 * 就是这么算的），一旦房数越过上限，`Σ` 静默变成部分和而读数人无从得知。
 * 上限抬到 16 是给帝国房数（自有＋远矿＋过境）留余量：现读线上 n=7，只差一间房就撞旧的 8。
 */
export const ROOM_CPU_BOARD_CAP = 16;

/**
 * 角色 CPU 的跨采样 EMA（每拍口径：creep 逻辑每拍都跑，不像系统需要除 cadence）。
 *
 * 为什么要单独一份账：角色侧此前只有环里的 top-3 可见（`s1/r1` 那种三元组），
 * 而 22 只 creep 的逻辑恰好是帝国最大的单一开销块 —— 判「CPU 能不能省下来换第二房」
 * 时，看得见系统榜却看不见角色榜等于只结了一半的账。
 *
 * 消失的角色必须按 0 参与平滑，不能直接留着：否则一个已经不再孵化的角色会把它的旧账
 * 永久挂在榜上，而「某角色突然变贵」与「某角色已经不在了」读出来会是同一个数。
 */
export function updateRoleCpuEma(
  prev: Readonly<Record<string, number>> | undefined,
  current: Readonly<Record<string, number>>,
  alpha = 0.2,
): Record<string, number> {
  const out: Record<string, number> = {};
  const roles = new Set([...Object.keys(prev ?? {}), ...Object.keys(current)]);
  for (const role of roles) {
    const next = (prev?.[role] ?? 0) * (1 - alpha) + (current[role] ?? 0) * alpha;
    if (next >= 0.005) out[role] = Math.round(next * 10000) / 10000;
  }
  return out;
}

/**
 * 累计 CPU 账 → 每拍速率 + **未归因剩余**。
 *
 * 为什么要第三种口径：per-run EMA 要除以 cadence 才可比（除错一次就把低频系统读成大户），
 * 环里的 top-3 只看得见当拍的三个名字。两者实测能差 4 倍 —— 而「帝国每小时吃多少 CPU、
 * 还剩多少说不清」这个问题只能由 `累计 ÷ 观测拍数` 回答。`unexplained` 是这份账的关键产出：
 * 它不为零就说明大头既不在系统榜也不在角色榜上，此时去优化榜上任何一个名字都是在猜。
 */
export function computeCpuRate(
  cum: {
    total: number;
    systems: Record<string, number>;
    roles: Record<string, number>;
    phases?: Record<string, number>;
    tail?: number;
    ticks?: number;
  },
  windowTicks: number,
): {
  windowTicks: number;
  sampledTicks: number;
  unsampledTicks: number;
  total: number;
  unexplained: number;
  unphased: number;
  tail: number;
  bySystem: Record<string, number>;
  byRole: Record<string, number>;
  /** 截断**前**的键数（留痕式，与房榜的 `cpuPerTickByRoomCount` 同形）。
   *  这两张榜的键是无界的、按设计只留前十 ⇒ 榜里查无此标签**推不出**它没被计费（就在这上面
   *  错过一次）；只有当 count 小于上限时，"缺席"才升级为有意义的负向证据。
   */
  bySystemCount: number;
  byRoleCount: number;
  /** 榜外那段（第 11 名起）的实际成本，每拍。`0` 且 `*Count ≤ 10` ⇒ 榜即全集。 */
  bySystemTailSum: number;
  byRoleTailSum: number;
  byPhase: Record<string, number>;
} {
  const window = Math.max(1, windowTicks);
  // 分母必须是**真的走到拍尾采样那一行的拍数**，不是 `Game.time − boot`。
  // 用后者会把中途 CPU 触顶、没跑到 run() 末尾的拍也算进分母，而分子里一分钱都没有 ——
  // 线上实测：同一进程 A@1084 拍 total=9.82、B@1884 拍 total=9.76，而环里的独立采样
  // cpuAvg10 同时刻是 12.3 / 12.7，稳定差 ~2.9/t（≈真值的 23%）。那些"丢掉的拍"恰恰是
  // 最贵的拍，所以这个偏差方向永远朝着"看起来还有余量"—— 判要不要扩、要不要省都会读反。
  // 首批没有 ticks 计数（旧 Memory / 本次改动刚部署）时退回 window，行为与改动前逐字一致；
  // 一旦有计数就用它 —— 这才是"分子分母同一批拍"的那个分母。
  const w = cum.ticks === undefined ? window : Math.max(1, cum.ticks);
  const sum = (m: Record<string, number>): number => Object.values(m).reduce((a, b) => a + b, 0);
  // `limit` 默认前十，只有相位表关掉截断（见下）—— 它是这张表里唯一**规模有界**的一列。
  const perTick = (m: Record<string, number>, limit = 10): Record<string, number> =>
    Object.fromEntries(
      Object.entries(m)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([k, v]) => [k, round2(v / w)]),
    );
  /**
   * 榜被切掉那一段的实际成本（每拍/拍）。`perTick` 只留前十，于是"榜面合计 ≠ 全量"这件事
   * 一直只能用恒等式推出一个**上界**（线上实测系统标签全集 38 个、榜只给 10 个 ⇒ 28 个不在榜上），
   * 而无法说"那 28 个一共值多少"。有了这两列，判据变成可算的：
   * `count <= 10 且 tail === 0` ⇔ 榜即全集；否则榜是部分和，缺席不许升成负向结论。
   * 这里再排一次同一个数组（键量级只有几十）——把排序合并进 `perTick` 能省掉，但那会让
   * 「榜」与「尾部」两个口径互相依赖，先按可读写。
   */
  const tailPerTick = (m: Record<string, number>, limit = 10): number => {
    const rest = Object.entries(m)
      .sort((a, b) => b[1] - a[1])
      .slice(limit);
    return round2(rest.reduce((a, [, v]) => a + v, 0) / w);
  };
  return {
    windowTicks: window,
    // `sampledTicks=0` = 这个构建还没记 ticks（未知），不是"一拍都没采到"；
    // 同理 `unsampledTicks=-1` = 未知。别让"没测"读成"没有黑洞"——那正是本案的成因。
    sampledTicks: cum.ticks ?? 0,
    // 这份"拍数黑洞"才是那两个读数打架的真正原因；它为 0 时两份口径才真的可比。
    unsampledTicks: cum.ticks === undefined ? -1 : Math.max(0, window - cum.ticks),
    total: round2(cum.total / w),
    // 两个「剩余」问的是两个不同问题：unexplained = 有多少 CPU 不属于任何具名单元；
    // unphased = 有多少 CPU 不在任何已测相位里（预算/上下文/调度器自身的夹缝）。
    // tail = 拍尾−拍中的尾差（flush/segments/Memory 序列化），它是 unexplained 的一部分，
    // 但已经有名有姓 —— 剩下的 unexplained 才需要继续找归属。
    unexplained: round2((cum.total - sum(cum.systems) - sum(cum.roles)) / w),
    unphased: round2((cum.total - sum(cum.phases ?? {})) / w),
    tail: round2((cum.tail ?? 0) / w),
    bySystem: perTick(cum.systems),
    byRole: perTick(cum.roles),
    bySystemCount: Object.keys(cum.systems ?? {}).length,
    byRoleCount: Object.keys(cum.roles ?? {}).length,
    bySystemTailSum: tailPerTick(cum.systems ?? {}),
    byRoleTailSum: tailPerTick(cum.roles ?? {}),
    // 相位表**不截断**。两条理由：一、它的规模由源码里 `measuredRun("phase/…")` 的标签数决定
    // （有界，现读 10 枚），不是无界字典；二、它是 `unphased = total − Σphases` 那笔账的复算依据，
    // 而 `unphased` 用的是全量求和 ⇒ 一旦截断把某项切出表，读数人拿 `total − ΣbyPhase` 就得到**假残差**
    // （两者只在标签数 ≤ 上限时同值；`phase/early` 落地后正好装满前十，下一枚标签就会分叉）。
    byPhase: perTick(cum.phases ?? {}, Number.POSITIVE_INFINITY),
  };
}

/**
 * CPU 速率滑动窗长度（tick）。
 *
 * 600 = 容量闸升档窗口（300 拍）的 2 倍：窗必须比滞回窗口长，否则升档过程中分母
 * 仍在滚动，驻留计数会被半窗数据反复清零。取 600 也让一次完整的 spawn 周期
 * （含 300 拍孵化）落在同一窗口内。
 */
export const CPU_RATE_WINDOW_TICKS = 600;

/** 累计 CPU 账的形状（与 computeCpuRate 入参一致，便于单测构造）。 */
type CpuCumulativeLike = Parameters<typeof computeCpuRate>[0];

/**
 * 把当前累计账复制成一份窗口快照。
 *
 * 快照只进 heap（`globalCache().cpuRateSnapshots`）：600 / 10 = 60 枚 × 几十个键
 * 落 Memory 会白涨数十 KB，而部署后重建窗口只需 600 拍。同一拍重复调用覆盖最后
 * 一枚，保证幂等。
 */
export function appendCpuRateSnapshot(
  prev: readonly CpuRateSnapshot[] | undefined,
  cum: CpuCumulativeLike,
  tick: number,
  windowTicks = CPU_RATE_WINDOW_TICKS,
): CpuRateSnapshot[] {
  const snapshot: CpuRateSnapshot = {
    t: tick,
    total: cum.total,
    systems: { ...cum.systems },
    roles: { ...cum.roles },
    phases: cum.phases ? { ...cum.phases } : undefined,
    tail: cum.tail,
    ticks: cum.ticks,
  };
  const next = prev ? [...prev] : [];
  const last = next[next.length - 1];
  if (last && last.t === tick) {
    // 同拍重复采样只覆盖最后一枚（不 splice：队列属主守卫禁止外模块出现 splice 调用，
    // 这里也只是普通数组元素替换）。
    next[next.length - 1] = snapshot;
  } else {
    next.push(snapshot);
  }

  // 采样长期间断（recovery 跳过遥测 / 部署）后，旧基线已不能代表「最近 600 拍」：
  // 直接丢弃，让消费侧先退回偏高的 avg10（保守），再花 100 拍重建新窗。
  const first = next[0];
  if (first && next.length >= 2 && tick - first.t > windowTicks * 2) return [snapshot];

  const cutoff = tick - windowTicks;
  while (next.length > 2) {
    const head = next[0];
    if (!head || head.t >= cutoff) break;
    next.shift();
  }
  return next;
}

/**
 * 用「当前累计账 − 窗口起点快照」得到窗口内的真实差值。
 *
 * 没有可用基线时返回 undefined：消费侧（容量闸）会退回 avg10。
 * `windowTicks` 用真实跨度（含中途 CPU 触顶、没走到拍尾的拍），与 `ticks`
 * 差值配对后，`computeCpuRate` 才能如实报出 unsampledTicks。
 */
export function buildCpuRateWindow(
  cum: CpuCumulativeLike,
  snapshots: readonly CpuRateSnapshot[] | undefined,
  tick: number,
): { cum: CpuCumulativeLike; windowTicks: number } | undefined {
  if (!snapshots || snapshots.length < 2) return undefined;
  const base = snapshots[0];
  if (!base) return undefined;
  const span = tick - base.t;
  if (span <= 0) return undefined;

  const subtract = (
    cur: Record<string, number> | undefined,
    old: Record<string, number> | undefined,
  ): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const key of new Set([...Object.keys(cur ?? {}), ...Object.keys(old ?? {})])) {
      const value = (cur?.[key] ?? 0) - (old?.[key] ?? 0);
      if (value !== 0) out[key] = value;
    }
    return out;
  };

  return {
    windowTicks: span,
    cum: {
      total: Math.max(0, cum.total - base.total),
      systems: subtract(cum.systems, base.systems),
      roles: subtract(cum.roles, base.roles),
      phases: subtract(cum.phases, base.phases),
      tail: Math.max(0, (cum.tail ?? 0) - (base.tail ?? 0)),
      ticks:
        cum.ticks !== undefined && base.ticks !== undefined
          ? Math.max(0, cum.ticks - base.ticks)
          : undefined,
    },
  };
}

/**
 * 从 heap 累计账推进「最近 CPU_RATE_WINDOW_TICKS 拍」的读数，并落
 * `Memory.kernel.stats.cpuRate`（含 `at` 采样拍）。
 *
 * 为什么必须每趟（10 拍）推进：旧实现把它埋在 `sampleMemorySize`（每 100 拍）里，
 * 消费侧最多读到落后 100 拍的窗口 —— 而 100 拍恰好是 `MIN_RATE_WINDOW_TICKS` 的全部跨度，
 * 于是「窗口够不够长」的判断可能和真实窗口不同版。`at` 是为了让消费侧能拒绝超龄读数：
 * Memory 跨部署存活，没有采样时刻就分不清「本进程刚采的」与「上个进程留下的」。
 */
export function updateCpuRateWindow(tick: number): void {
  if (!Memory.kernel) Memory.kernel = {};
  const stats = Memory.kernel.stats;
  // 首 tick 由 updateStatsSummary 初始化 stats；这里不凭空造对象，消费侧会退回 avg10。
  if (!stats) return;

  const g = globalCache();
  const cum = g.cpuCumulative;
  if (!cum) {
    delete stats.cpuRate;
    return;
  }

  const snapshots = (g.cpuRateSnapshots = appendCpuRateSnapshot(g.cpuRateSnapshots, cum, tick));
  const window = buildCpuRateWindow(cum, snapshots, tick);
  if (!window) {
    // 窗未建立（global reset 后 <2 枚快照）：删旧读数，避免消费侧把部署前的生涯均值
    // 当成当前窗口。
    delete stats.cpuRate;
    return;
  }
  stats.cpuRate = { ...computeCpuRate(window.cum, window.windowTicks), at: tick };
}

export const telemetryCollectorSystem: System = {
  name: "telemetry-collector",
  priority: 3 as Priority,
  interval: CONFIG.telemetry.cpuSampleInterval,
  // 观测层豁免：由 kernel 在 tick 尾直接调用，不经过 canStart 预算闸
  // （见 System.budgetExempt 与 kernel.runObservabilitySystems 的实测理由）。
  // 位置仍在所有角色之后 —— 采样要读 runCreeps 填出来的 roleCpu 与 cpuByHome
  // 归因（放进 main 段它们还是空 Map，采到的 top-role/每房 CPU 全是零，等于瞎采）。
  budgetExempt: true,
  run(ctx: TickContext): void {
    const tick = ctx.tick;
    // CPU 窗口先于所有分支推进：recovery/conserve 档同样需要新鲜读数 ——
    // 恰是这两档最依赖容量闸（省 CPU/恢复），旧实现把它们一起跳过了。
    updateCpuRateWindow(tick);

    // Recovery tier 低频 drain：仅 flush 事件缓冲区，跳过 CPU/经济采样。
    // 确保 recovery 期间关键事件不因 eventBuffer 截断而丢失。
    if (ctx.budget.tier === "recovery") {
      // 相位修正：kernel 把本系统错峰到 tick ≡ phase (mod cpuSampleInterval)，
      // 裸 `tick % N` 与运行 tick 没有交集 → recovery 档的事件 flush 一次也没执行过。
      const phase = systemPhase("telemetry-collector", CONFIG.telemetry.cpuSampleInterval);
      if ((tick - phase) % CONFIG.telemetry.populationInterval === 0) {
        flushEventBufferOnly();
      }
      return;
    }
    // 修复：conserve 档做轻量 stats 更新（只采样 CPU，跳过事件检测和输出）。
    // 确保前馈预测使用新鲜 stats，避免 conserve→healthy 升级后前馈以旧值误判。
    if (ctx.budget.tier === "conserve") {
      const tel = globalCache().telemetry;
      if (!tel || tel.tick !== tick) return;
      sampleCpuData(tick, ctx);
      updateStatsSummary(tick);
      return;
    }

    const tel = globalCache().telemetry;
    if (!tel || tel.tick !== tick) return; // telemetry 未初始化

    // 1. CPU 时序采样（每 interval tick = 每 10 tick）
    sampleCpuData(tick, ctx);

    // 相位适配：本系统被 kernel 错峰到 tick ≡ phase (mod interval)，
    // 内部二级采样门必须用相位相对判定 — 绝对对齐 tick % 50 === 0 与
    // 运行 tick 无交集，经济/人口采样会静默永久失效（tuning 输入断供）。
    const phase = systemPhase("telemetry-collector", CONFIG.telemetry.cpuSampleInterval);

    // 2. 经济时序采样（每 economySampleInterval tick = 每 50 tick）
    if ((tick - phase) % CONFIG.telemetry.economySampleInterval === 0) {
      sampleEconomyData(tick, ctx);
    }

    // 3. 人口普查（每 populationInterval tick = 每 100 tick）
    if ((tick - phase) % CONFIG.telemetry.populationInterval === 0) {
      samplePopulationData(tick);
      // 只读普查（L0「失守房间与资产损失处理」的检测面）：这一面是手工探针才发现的
      // ——「我名下、但房不在 `Memory.rooms`」的残留结构今天**没有任何机制看得见**。
      sampleStrayAssets(tick);
      // Memory 体积监控——与人口普查同频率（每 100 tick），
      // RawMemory.get().length 零 JSON 解析成本（只读字符串长度）[Fact: typings 验证]。
      // 官服上限 2MB（2*1024*1024）；超 1.5MB 告警留 25% 余量。
      sampleMemorySize(tick);
    }

    // 4. 差分事件检测 + 事件缓冲 flush
    detectAndFlushEvents(tick, ctx);

    // 5. 更新 Memory.kernel.stats 摘要
    updateStatsSummary(tick);
  },
};

// ─── CPU 时序采样 ────────────────────────────────────────────

function sampleCpuData(tick: number, ctx: TickContext): void {
  // 显式守卫：不依赖外部调用顺序，Global Reset 后 telemetry 未重建时直接跳过。
  const tel = globalCache().telemetry;
  if (!tel || tel.tick !== tick) return;
  const sample = sampleCpu(tick, ctx.budget, tel);

  const seg = readCpuSegment();
  ringPush(seg.cpu, sample);
  markCpuDirty();
}

// ─── 经济时序采样 ────────────────────────────────────────────

function sampleEconomyData(tick: number, ctx: TickContext): void {
  const seg = readEconomySegment();

  for (const snapshot of ctx.snapshots()) {
    const roomMem = Memory.rooms[snapshot.roomName];
    if (!roomMem?.phase) continue;

    const storageEnergy = snapshot.storage
      ? snapshot.storage.store.getUsedCapacity(RESOURCE_ENERGY)
      : 0;

    // 采集 container 级别能量流数据，用于诊断物流瓶颈。
    // containerEnergy：所有 container 能量总和（物流缓冲健康度）；
    // controllerContainerEnergy：controller 旁 container 能量（站桩升级供能链健康度）。
    let containerEnergy = 0;
    for (const c of snapshot.containers) {
      containerEnergy += c.store.getUsedCapacity(RESOURCE_ENERGY);
    }
    const controllerContainerEnergy = snapshot.controllerContainer
      ? snapshot.controllerContainer.store.getUsedCapacity(RESOURCE_ENERGY)
      : 0;

    const sample = sampleEconomy(
      tick,
      snapshot.roomName,
      roomMem.phase,
      roomMem.economyPressure ?? 0,
      {
        energyAvailable: snapshot.energyAvailable,
        energyCapacityAvailable: snapshot.energyCapacityAvailable,
        storageEnergy,
        containerEnergy,
        controllerContainerEnergy,
      },
    );
    ringPush(seg.economy, sample);
  }
  markEconomyDirty();
}

// ─── 人口普查 ───────────────────────────────────────────────

function samplePopulationData(tick: number): void {
  const counts: Record<string, number> = {};
  const ttls: Record<string, number[]> = {};
  const modeCounts = { acquire: 0, work: 0, idle: 0, flee: 0 };

  for (const creep of Object.values(Game.creeps)) {
    const role = creep.memory.role ?? "unknown";
    counts[role] = (counts[role] ?? 0) + 1;
    const ttl = creep.ticksToLive ?? 1500;
    if (!ttls[role]) ttls[role] = [];
    ttls[role].push(ttl);
    // mode 分布采集
    const mode = creep.memory.mode ?? "idle";
    if (mode in modeCounts) modeCounts[mode as keyof typeof modeCounts]++;
  }

  // 孵化状态
  let sq = 0;
  let p0 = 0;
  for (const roomMem of Object.values(Memory.rooms)) {
    if (roomMem?.spawnQueue) {
      sq += roomMem.spawnQueue.length;
      p0 += roomMem.spawnQueue.filter(r => r.priority === 0).length;
    }
  }

  let sp = 0;
  for (const spawn of Object.values(Game.spawns)) {
    if (spawn.spawning) sp++;
  }

  const avg = (role: string): number => {
    const arr = ttls[role];
    if (!arr || arr.length === 0) return 0;
    return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  };

  const roleSummary = summarizeRoles(counts);

  const snapshot: PopulationSnapshot = {
    t: tick,
    // `counts` 本就枚举了全部角色，此前只把其中 5 个写进快照 ⇒ 覆盖率 11/42，
    // 而"人均 CPU/闲置率"的分母正是它。加 `n`/`rl` 是**只增不改**——
    // hv/ha/up/bd/wk 的语义与既有读数全部保持可比。
    n: roleSummary.n,
    rl: roleSummary.rl,
    hv: counts["harvester"] ?? 0,
    ha: counts["hauler"] ?? 0,
    up: counts["upgrader"] ?? 0,
    bd: counts["builder"] ?? 0,
    wk: counts["worker"] ?? 0,
    hvTtl: avg("harvester"),
    haTtl: avg("hauler"),
    upTtl: avg("upgrader"),
    bdTtl: avg("builder"),
    sq,
    sp,
    p0,
    ma: modeCounts.acquire,
    mw: modeCounts.work,
    mi: modeCounts.idle,
    mf: modeCounts.flee,
  };

  const seg = readCpuSegment();
  seg.population = snapshot;

  // heap 监控 — 每 100 tick 采样 IVM heap 使用量。
  // 社区陷阱 I1/I5: IVM heap 限制 256MB，接近限制时 GC 暂停导致 tick 超时。
  try {
    const heapStats = (
      Game.cpu as unknown as {
        getHeapStatistics?: () => { heapTotal?: number; heapUsed?: number; heapLimit?: number };
      }
    ).getHeapStatistics?.();
    if (heapStats) {
      const heap: HeapSample = {
        t: tick,
        used: heapStats.heapUsed ?? 0,
        total: heapStats.heapTotal ?? 0,
        limit: heapStats.heapLimit ?? 0,
      };
      seg.heap = heap;

      // 告警：heap 使用超过 200MB（256MB 限制的 ~78%）
      const HEAP_ALERT = 200 * 1024 * 1024;
      if (heap.used > HEAP_ALERT) {
        console.log(
          `[HEAP WARN] tick=${tick} used=${(heap.used / 1048576).toFixed(1)}MB total=${(heap.total / 1048576).toFixed(1)}MB limit=${(heap.limit / 1048576).toFixed(1)}MB`,
        );
      }
    }
  } catch {
    // getHeapStatistics 可能不可用（私服/测试环境）
  }

  markCpuDirty();
}

// ─── Memory 体积监控 ────────────────────────────

/** Memory 体积告警阈值（字符数）。官服 RawMemory.set 上限 2*1024*1024 [Fact: typings]。
 * 1.5MB 留 25% 余量——超此值 console.log 告警，玩家可介入清理。 */
const MEMORY_SIZE_ALERT = 1_500_000;

/** 采样 Memory 原始字符串体积并告警。RawMemory.get() 返回 Memory 的 JSON 字符串
 * [Fact: typings get(): string]，.length 是零成本属性读取（不解析 JSON）。
 * 写入 stats.memorySize 供 @TELEMETRY 外部采集器追踪体积趋势。 */
function sampleMemorySize(_tick: number): void {
  settleDealCredits();
  // safeRun 包裹：私服或测试环境可能无 RawMemory.get（typings 不保证所有环境）。
  try {
    const size = RawMemory.get().length;
    if (!Memory.kernel) Memory.kernel = {};
    if (!Memory.kernel.stats) {
      Memory.kernel.stats = {
        lastSample: 0,
        cpuAvg10: 0,
        cpuMax10: 0,
        bucketMin10: 0,
        crisisCount: 0,
        tierTransitions: 0,
        errorHotspot: "",
        skipHotspot: "",
      };
    }
    Memory.kernel.stats.memorySize = size;
    // spawn 利用率（有 spawn 在孵的采样占比；引擎态直读，不依赖快照入参）。
    // 独立错误边界：测试最小 mock 下 Game.rooms 形态不保证，采样失败不拖累告警。
    try {
      const smp = Memory.kernel.stats as any;
      smp.spawnUtilSamples = (smp.spawnUtilSamples ?? 0) + 1;
      let anySpawning = 0;
      for (const r of Object.values(Game.rooms ?? {}) as any[]) {
        if (!r?.controller?.my) continue;
        for (const sp of (r.find?.(FIND_MY_SPAWNS) ?? []) as any[]) {
          if (sp.spawning) {
            anySpawning = 1;
            break;
          }
        }
        if (anySpawning) break;
      }
      smp.spawnUtilSpawning = (smp.spawnUtilSpawning ?? 0) + anySpawning;
    } catch {
      /* 采样失败不放大 */
    }
    // 能量守恒账本科目（boot 起累计，铸件/复盘侧差分得速率）+ per-system CPU EMA top10。
    const g = globalCache() as any;
    if (g.energyLedger?.rooms) {
      (Memory.kernel.stats as any).energyLedger = {
        tick: g.energyLedger.tick,
        rooms: g.energyLedger.rooms,
      };
    }
    if (g.logisticsHealth) {
      // 原先只镜像 `level` 一列 ⇒ 物流被判 `critical` 时**没有任何事后线索**说它是
      // 由 `deliveryRate`／`backlogCount` 还是 `lossRate` 撑起来的。而这三列都不是装饰：
      // `deliveryRate` 是恢复生命周期的输入（`recovery-execution-system.ts:1235`→
      // `recovery-lifecycle.ts:397-398` 的 rateDelta），`backlogCount` 是战争规划的
      // `logisticsReliability`（`war-planning-system.ts:185`）。它们只活在 heap ⇒ 一次 global
      // reset 就永久不可归因（与 gclLevel/bucket、params、capacity.inputs 同族）。
      // 不镜像 `message`：那是给人看的自由文本，进 Memory 只涨字节，且数值列已够复算。
      (Memory.kernel.stats as any).logisticsHealth = {
        level: g.logisticsHealth.level,
        score: g.logisticsHealth.score,
        deliveryRate: g.logisticsHealth.deliveryRate,
        lossRate: g.logisticsHealth.lossRate,
        avgLatency: g.logisticsHealth.avgLatency,
        backlogCount: g.logisticsHealth.backlogCount,
        bottleneckRoom: g.logisticsHealth.bottleneckRoom,
        tick: Game.time,
      };
    }
    // 调度环「预算尾丢」＝唯一会整批饿死系统的出口，而它故意不写
    // skipReason（逐系统记会淹没 skipHotspot）。**恒定写**：没发作也落一份全零，
    // 于是「键缺席」严格等于「这版码没上线」，不再与「从没发生过」共用同一个形状。
    (Memory.kernel.stats as any).tailDrop = {
      ...(g.tailDrop ?? freshTailDropStat()),
      flushTick: Game.time,
    };
    // terminal 连通闸拦截累计（本 boot 进程内）：恒定写 ⇒ 键缺席严格等于该版码未上线，
    // 于是「这次部署是否生效 / 拦了多少跨房交易」成为线上可读事实。纯观测，不参与决策。
    (Memory.kernel.stats as any).tradeBlocked = {
      deals: g.tradeBlockedDeals ?? 0,
      transfers: g.tradeBlockedTransfers ?? 0,
      flushTick: Game.time,
    };
    if (g.systemBudgetEma instanceof Map && g.systemBudgetEma.size > 0) {
      // 留痕列＝**截断前**的标签数：EMA 榜只给前 10，读数人必须分得清「榜即全集」与
      // 「榜只是部分和」——否则「某标签不在榜上」会被误读成「它没有写者」。
      (Memory.kernel.stats as any).cpuBySystemCount = g.systemBudgetEma.size;
      (Memory.kernel.stats as any).cpuBySystem = Object.fromEntries(
        [...g.systemBudgetEma.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
      );
    }
    // 房间级 CPU：按房拆的跨度 ÷ 走到拍尾的拍数 —— 与 cpuPerTickBySystem 同一自证口径。
    // ⚠️它是**下界**：单意图快路径（最常见形态）不在这个跨度里，建占位表也不算进来，
    //   与 system 级 EMA 的差额就是那两部分。判"降哪间房"用它，判"总共多少"仍看 system 榜。
    const cumRoom = g.cpuCumulative as
      { rooms?: Record<string, number>; ticks?: number } | undefined;
    if (cumRoom?.rooms && (cumRoom.ticks ?? 0) > 0) {
      const denom = cumRoom.ticks ?? 1;
      // 留痕列与榜同发：`count` 是**截断前**的房数，所以读数人永远分得清
      // 「Σ 榜就是全量」与「Σ 榜只是部分和」（见 ROOM_CPU_BOARD_CAP 的因由）。
      (Memory.kernel.stats as any).cpuPerTickByRoomCount = Object.keys(cumRoom.rooms).length;
      (Memory.kernel.stats as any).cpuPerTickByRoom = Object.fromEntries(
        Object.entries(cumRoom.rooms)
          .sort((a, b) => b[1] - a[1])
          .slice(0, ROOM_CPU_BOARD_CAP)
          .map(([k, v]) => [k, Math.round((v / denom) * 1000) / 1000]),
      );
    }
    if (g.systemCpuPerTick && Object.keys(g.systemCpuPerTick).length > 0) {
      // 同一份账的 per-tick 口径（÷interval，内核算）—— 与上面那份一起落，是为了让
      // 「谁在吃产能」这个问题有唯一答案：EMA 排出来的榜会把低频系统错当成大户。
      // `*Count`＝截断前的标签数（`cpuSystemTotal` 给量级、这一列给面积，两问分开答）。
      (Memory.kernel.stats as any).cpuPerTickBySystemCount = Object.keys(
        g.systemCpuPerTick as Record<string, number>,
      ).length;
      (Memory.kernel.stats as any).cpuPerTickBySystem = Object.fromEntries(
        Object.entries(g.systemCpuPerTick as Record<string, number>)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([k, v]) => [k, Math.round(v * 100) / 100]),
      );
      // 不截断的总量：榜单只看前 10，而"creep 侧 vs 系统侧 vs 剩余"这笔账要用全量才结得平。
      (Memory.kernel.stats as any).cpuSystemTotal = round2(
        Object.values(g.systemCpuPerTick as Record<string, number>).reduce((a, b) => a + b, 0),
      );
    }
    {
      const tel = g.telemetry;
      if (tel && tel.tick === Game.time) {
        // globalCache 是带索引签名的形状，取自己加的字段必须显式定型（与上面
        // systemCpuPerTick 同一写法）—— 否则下游全部退化成 unknown。
        const roleEma: Record<string, number> = updateRoleCpuEma(
          g.roleCpuEma as Record<string, number> | undefined,
          tel.roleCpu,
        );
        g.roleCpuEma = roleEma;
        const roleEntries = Object.entries(roleEma);
        // 截断前的角色数：与 `cpuRoleTotal`（不截断的总量）配对，读数人才能自证「这张榜是全量」。
        (Memory.kernel.stats as any).cpuPerTickByRoleCount = roleEntries.length;
        (Memory.kernel.stats as any).cpuPerTickByRole = Object.fromEntries(
          roleEntries
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([k, v]) => [k, round2(v)]),
        );
        (Memory.kernel.stats as any).cpuRoleTotal = round2(
          roleEntries.reduce((sum, [, v]) => sum + v, 0),
        );
      }
    }
    // CPU 窗口已迁到 run() 顶部（updateCpuRateWindow，每 10 拍推进）——
    // 这里不再重复计算：100 拍一次的旧口径会让容量闸读到最多落后 100 拍的窗口。
    // 纯拷贝镜像清单（heap 累计账本 → Memory.kernel.stats 同名键，非空才落一份）。
    // 带排序/截断/留痕列/恒写语义的镜像（cpuBySystem 族、tailDrop、logisticsHealth）
    // 不进清单，留在各自位置——它们的形状本身就是判读口径。
    const plainMirrors: readonly { heap: string; memory: string; why: string }[] = [
      { heap: "roadBuildLedger", memory: "roadBuild", why: "通勤建路账本快照，供体检脚本做差" },
      {
        heap: "haulTripLedger",
        memory: "haulTrip",
        why: "远矿搬运逐趟账本：装载率与等货占比判搬运吞吐折半的成因",
      },
      {
        heap: "observeLedger",
        memory: "observe",
        why: "Observer 请求账本：判楼不存在/选不出目标/报错/视野没落",
      },
      {
        heap: "safeModeLedger",
        memory: "safeMode",
        why: "safe mode 出口账本：guardMiss>0 而 tried=0 是唯一正面读数",
      },
      { heap: "remainsLootLedger", memory: "remainsLoot", why: "遗留物回收漏斗分桶" },
      {
        heap: "remainsBlindLedger",
        memory: "remainsBlind",
        why: "零容量遗留盲点（blindFiltered/snapshotTicks 为率）",
      },
      { heap: "tradeLedger", memory: "trade", why: "贸易决策现场快照：判被闸挡还是跑了不交易" },
      {
        heap: "obs",
        memory: "obs",
        why: "业务动作回执：判没运行/被闸挡/执行失败/状态机循环",
      },
      {
        heap: "wallBudgets",
        memory: "wallBudget",
        why: "和平期修墙速率预算池水位（房→能量）：线上验证 rate≤2 e/t 的唯一读数",
      },
      {
        heap: "pathBudgetLedger",
        memory: "pathBudget",
        why: "PathFinder 帝国预算账本（累计计数，做差读窗口）：requests vs executed 判拒签，ops/cpu 两列现场校准单价",
      },
    ];
    for (const m of plainMirrors) {
      const v = g[m.heap] as Record<string, unknown> | undefined;
      if (v && Object.keys(v).length > 0) {
        (Memory.kernel.stats as any)[m.memory] = { ...v };
      }
    }
    // 抽样动作剖析：窗口满 ACTION_SAMPLE_WINDOW 拍才出榜并清账本 —— 窗口太短时每键只有几笔，
    // 外推后的排序是噪声。
    if (
      g.actionSampleSince !== undefined &&
      Game.time - g.actionSampleSince >= ACTION_SAMPLE_WINDOW
    ) {
      const out = actionSampleReadout();
      (Memory.kernel.stats.actionSample as unknown) = {
        ticks: out.ticks,
        since: out.since,
        rows: out.rows.map(r => ({
          key: r.key,
          cpuPerTick: round2(r.cpuPerTick),
          callsPerTick: round2(r.callsPerTick),
          max: round2(r.max),
        })),
      };
    }
    // 收口：empire-health 四键原为 heap-only（换码即失，判效只能靠日志行+人工探针）。
    // empireHealth/autonomyStatus 是小结形状全量拷贝；recoveryActions 截断 top10 + 留痕列
    // （同 cpuBySystem 的「榜 vs 全集」纪律）；failureGraph 只落规模摘要
    // （整图体积与判效价值不成比例，事后要的是根因规模不是图）。
    if (g.empireHealth) {
      (Memory.kernel.stats as any).empireHealth = { ...g.empireHealth, tick: Game.time };
    }
    if (g.autonomyStatus) {
      (Memory.kernel.stats as any).autonomyStatus = { ...g.autonomyStatus, tick: Game.time };
    }
    const recoveryActions = g.recoveryActions as unknown[] | undefined;
    if (recoveryActions && recoveryActions.length > 0) {
      (Memory.kernel.stats as any).recoveryActionsCount = recoveryActions.length;
      (Memory.kernel.stats as any).recoveryActions = recoveryActions.slice(0, 10);
    }
    const failureGraph = g.failureGraph as { nodes?: unknown[]; edges?: unknown[] } | undefined;
    if (failureGraph) {
      (Memory.kernel.stats as any).failureGraphSummary = {
        nodeCount: failureGraph.nodes?.length ?? 0,
        edgeCount: failureGraph.edges?.length ?? 0,
        tick: Game.time,
      };
    }
    if (size > MEMORY_SIZE_ALERT) {
      log.warn(
        "telemetry-collector",
        `WARNING: Memory size ${size} bytes (${(size / 1024 / 1024).toFixed(2)}MB) ` +
          `approaching 2MB limit — consider pruning Memory.rooms / remoteOps`,
      );
    }
  } catch {
    // RawMemory 不可用（测试环境）——静默跳过。
  }
}

/** Recovery tier 最低限度事件 flush：只 drain eventBuffer 到 segment，跳过差分检测。 */
function flushEventBufferOnly(): void {
  const events = drainEventBuffer();
  if (events.length > 0) {
    const seg = readEventLogSegment();
    for (const evt of events) {
      ringPush(seg.events, evt);
    }
    markEventLogDirty();
  }
}

// ─── 差分事件检测 + 事件 flush ───────────────────────────────

/**
 * 对比 Memory 前后状态，检测关键转换并记录为事件；同时把 per-tick eventBuffer
 * 的显式事件 flush 到 segment 2。差分检测不修改现有系统 — 纯观察者，每次运行
 * 读取当前 Memory 状态与上次记录的「前值」对比。
 */
function detectAndFlushEvents(_tick: number, ctx: TickContext): void {
  const g = globalCache() as any;
  if (!g.__telemetryPrevState) g.__telemetryPrevState = {};

  const prev = g.__telemetryPrevState as {
    tier?: string;
    rooms?: Record<
      string,
      {
        phase?: string;
        colonyState?: string;
        rcl?: number;
        hadThreats?: boolean;
        downgradeRisk?: boolean;
        structures?: { sp: number; tw: number; ct: number; st: number };
      }
    >;
  };

  // 1. Tier 转换检测
  const currentTier = ctx.budget.tier;
  if (prev.tier !== undefined && prev.tier !== currentTier) {
    const prevRank = tierRank(prev.tier);
    const currRank = tierRank(currentTier);
    if (currRank > prevRank) {
      drainEventBuffer(); // 先 flush 显式事件
      pushEventDirect(
        EventKind.TierDowngrade,
        "",
        packEventPayload(EventKind.TierDowngrade, { fromRank: prevRank, toRank: currRank }),
      );
    } else {
      drainEventBuffer();
      pushEventDirect(
        EventKind.TierUpgrade,
        "",
        packEventPayload(EventKind.TierUpgrade, { fromRank: prevRank, toRank: currRank }),
      );
    }
  }
  prev.tier = currentTier;

  // 2. 房间级差分检测
  if (!prev.rooms) prev.rooms = {};

  for (const snapshot of ctx.snapshots()) {
    const roomName = snapshot.roomName;
    const roomMem = Memory.rooms[roomName];
    if (!roomMem) continue;

    const prevRoom = prev.rooms[roomName] ?? {};
    if (!prev.rooms[roomName]) prev.rooms[roomName] = {};

    // Phase 转换
    const currentPhase = roomMem.phase?.phase;
    if (
      prevRoom.phase !== undefined &&
      currentPhase !== undefined &&
      prevRoom.phase !== currentPhase
    ) {
      pushEventDirect(
        EventKind.PhaseTransition,
        roomName,
        packEventPayload(EventKind.PhaseTransition, {
          fromCode: phaseRank(prevRoom.phase),
          toCode: phaseRank(currentPhase),
        }),
      );
      // 进入 crisis 计数
      if (currentPhase === "crisis") {
        incrementCrisisCount();
      }
    }
    prev.rooms[roomName].phase = currentPhase;

    // ColonyState 转换
    const currentColony = roomMem.colonyState;
    if (
      prevRoom.colonyState !== undefined &&
      currentColony !== undefined &&
      prevRoom.colonyState !== currentColony
    ) {
      pushEventDirect(
        EventKind.ColonyStateChange,
        roomName,
        packEventPayload(EventKind.ColonyStateChange, {
          fromCode: colonyStateRank(prevRoom.colonyState),
          toCode: colonyStateRank(currentColony),
        }),
      );
    }
    prev.rooms[roomName].colonyState = currentColony;

    // RCL 变化
    const currentRcl = snapshot.rcl;
    if (prevRoom.rcl !== undefined && prevRoom.rcl !== currentRcl && currentRcl > prevRoom.rcl) {
      pushEventDirect(
        EventKind.ControllerLevelUp,
        roomName,
        packEventPayload(EventKind.ControllerLevelUp, { prevRcl: prevRoom.rcl, rcl: currentRcl }),
      );
    }
    prev.rooms[roomName].rcl = currentRcl;

    // 敌人入侵/清除
    const hasThreats = snapshot.threatCreeps.length > 0;
    if (prevRoom.hadThreats !== undefined) {
      if (hasThreats && !prevRoom.hadThreats) {
        // 战斗黑匣子（M9）：入侵事件附带敌方编队构成（数量/治疗/远程/近战
        // 部件合计），供事后复盘敌方火力与杀伤链。
        let heals = 0,
          ranged = 0,
          melee = 0;
        for (const h of snapshot.threatCreeps as Creep[]) {
          for (const p of h.body) {
            if (p.type === HEAL) heals++;
            else if (p.type === RANGED_ATTACK) ranged++;
            else if (p.type === ATTACK) melee++;
          }
        }
        pushEventDirect(
          EventKind.EnemyInvasion,
          roomName,
          packEventPayload(EventKind.EnemyInvasion, {
            count: snapshot.threatCreeps.length,
            healParts: heals,
            rangedParts: ranged,
            meleeParts: melee,
          }),
        );
      } else if (!hasThreats && prevRoom.hadThreats) {
        pushEventDirect(
          EventKind.EnemyCleared,
          roomName,
          packEventPayload(EventKind.EnemyCleared, {}),
        );
      }
    }
    prev.rooms[roomName].hadThreats = hasThreats;

    // Controller 降级风险
    const downgradeRisk = roomMem.controllerDowngradeRisk === true;
    if (downgradeRisk && !prevRoom.downgradeRisk) {
      const ctrl = snapshot.controller;
      const ticks = ctrl?.ticksToDowngrade ?? 0;
      pushEventDirect(
        EventKind.ControllerDowngradeRisk,
        roomName,
        packEventPayload(EventKind.ControllerDowngradeRisk, { ticksToDowngrade: ticks }),
      );
    }
    prev.rooms[roomName].downgradeRisk = downgradeRisk;

    // 关键结构被毁检测 — spawn/tower/container/storage 数量减少时记录事件。
    // structureTypeCode: 0=spawn, 1=tower, 2=container, 3=storage
    const currStructures = {
      sp: snapshot.spawns.length,
      tw: snapshot.towers.length,
      ct: snapshot.containers.length,
      st: snapshot.storage ? 1 : 0,
    };
    if (prevRoom.structures) {
      if (currStructures.sp < prevRoom.structures.sp) {
        pushEventDirect(
          EventKind.StructureDestroyed,
          roomName,
          packEventPayload(EventKind.StructureDestroyed, {
            structureTypeCode: 0,
            prevCount: prevRoom.structures.sp,
            currCount: currStructures.sp,
          }),
        );
      }
      if (currStructures.tw < prevRoom.structures.tw) {
        pushEventDirect(
          EventKind.StructureDestroyed,
          roomName,
          packEventPayload(EventKind.StructureDestroyed, {
            structureTypeCode: 1,
            prevCount: prevRoom.structures.tw,
            currCount: currStructures.tw,
          }),
        );
      }
      if (currStructures.ct < prevRoom.structures.ct) {
        pushEventDirect(
          EventKind.StructureDestroyed,
          roomName,
          packEventPayload(EventKind.StructureDestroyed, {
            structureTypeCode: 2,
            prevCount: prevRoom.structures.ct,
            currCount: currStructures.ct,
          }),
        );
      }
      if (currStructures.st < prevRoom.structures.st) {
        pushEventDirect(
          EventKind.StructureDestroyed,
          roomName,
          packEventPayload(EventKind.StructureDestroyed, {
            structureTypeCode: 3,
            prevCount: prevRoom.structures.st,
            currCount: currStructures.st,
          }),
        );
      }
    }
    prev.rooms[roomName].structures = currStructures;
  }

  // 3. Flush per-tick 事件缓冲区中的显式事件
  const explicitEvents = drainEventBuffer();
  if (explicitEvents.length > 0) {
    const seg = readEventLogSegment();
    for (const evt of explicitEvents) {
      ringPush(seg.events, evt);
    }
    markEventLogDirty();
  }
}

/** 直接推入事件到 segment（绕过 heap buffer，用于差分检测）。 */
function pushEventDirect(kind: EventKind, roomName: string, data: number[]): void {
  const seg = readEventLogSegment();
  ringPush(seg.events, {
    t: Game.time,
    k: kind,
    r: roomName,
    d: data,
  });
  markEventLogDirty();
}

// ─── Memory.kernel.stats 摘要 ────────────────────────────────

function updateStatsSummary(tick: number): void {
  if (!Memory.kernel) Memory.kernel = {};
  // 防御性初始化：stats 可能为 undefined 或部分字段缺失（Memory 损坏/旧版本残留）
  if (!Memory.kernel.stats) {
    Memory.kernel.stats = {
      lastSample: 0,
      cpuAvg10: 0,
      cpuMax10: 0,
      bucketMin10: 0,
      crisisCount: 0,
      tierTransitions: 0,
      errorHotspot: "",
      skipHotspot: "",
    };
  }
  // 确保关键字段存在（防止部分字段缺失导致 NaN/undefined 传播）
  const stats = Memory.kernel.stats;
  if (stats.cpuAvg10 === undefined) stats.cpuAvg10 = 0;
  if (stats.cpuMax10 === undefined) stats.cpuMax10 = 0;
  if (stats.bucketMin10 === undefined) stats.bucketMin10 = 0;
  if (stats.crisisCount === undefined) stats.crisisCount = 0;
  if (stats.errorHotspot === undefined) stats.errorHotspot = "";
  if (stats.skipHotspot === undefined) stats.skipHotspot = "";
  const seg = readCpuSegment();
  const cpuSamples = ringToArray(seg.cpu);
  const peak = summarizeCpuPeak(cpuSamples);
  if (peak) {
    stats.cpuP95Window = peak.p95;
    stats.cpuMaxWindow = peak.max;
    stats.cpuPeakSamples = peak.samples;
    stats.cpuPeakSpanTicks = peak.spanTicks;
  }

  // 取最近 10 个采样点
  const recent = cpuSamples.slice(-10);
  if (recent.length > 0) {
    let sum = 0;
    let max = 0;
    let bucketMin = Infinity;
    for (const s of recent) {
      sum += s.cpu;
      if (s.cpu > max) max = s.cpu;
      if (s.bk < bucketMin) bucketMin = s.bk;
    }
    stats.cpuAvg10 = Math.round((sum / recent.length) * 10) / 10;
    stats.cpuMax10 = Math.round(max * 10) / 10;
    stats.bucketMin10 = bucketMin === Infinity ? 0 : bucketMin;
  }

  stats.lastSample = tick;

  // Per-room CPU 记账：从 globalCache.cpuByHome 采样写入 Memory。
  // 供 empire-strategy / capacity 评估每房真实 CPU 成本。
  const byHome = globalCache().cpuByHome;
  if (byHome && byHome.size > 0) {
    const record: Record<string, number> = {};
    for (const [room, cpu] of byHome) {
      record[room] = Math.round(cpu * 1000) / 1000;
    }
    stats.cpuByHome = record;
  }

  // 最频繁的 skip 原因
  if (Memory.kernel.skipReasons) {
    let maxSkip = 0;
    let hotspot = "";
    for (const [reason, count] of Object.entries(Memory.kernel.skipReasons)) {
      if (count > maxSkip) {
        maxSkip = count;
        hotspot = reason;
      }
    }
    stats.skipHotspot = hotspot;
  }

  // 最频繁的错误 label（从 globalCache 读取，per-tick 限频日志的计数）
  const g = globalCache();
  if (g.errorCounts && g.errorCounts.size > 0) {
    let maxErr = 0;
    let hotspot = "";
    for (const [label, count] of g.errorCounts) {
      if (count > maxErr) {
        maxErr = count;
        hotspot = label;
      }
    }
    stats.errorHotspot = hotspot;
  } else if ((g.telemetry?.errors ?? 0) === 0) {
    // 审计修复：boot 后零错误时回写空串 —— 旧实现保留上一 boot 的陈旧
    // hotspot，误导线上诊断（本次事故实证：terminal-manager 陈旧值残留）。
    // 本 tick 仍有错误但 counts 为空的理论态不清理（粘滞语义，测试契约）。
    stats.errorHotspot = "";
  }
}

// ─── 辅助函数 ───────────────────────────────────────────────

function tierRank(tier: string): number {
  return tier === "healthy" ? 0 : tier === "guarded" ? 1 : tier === "conserve" ? 2 : 3;
}

function phaseRank(phase: string): number {
  return phase === "bootstrap"
    ? 0
    : phase === "growth"
      ? 1
      : phase === "crisis"
        ? 2
        : phase === "recovery"
          ? 3
          : 4; // steady
}

function colonyStateRank(state: string): number {
  return state === "bootstrap" ? 0 : state === "recovery" ? 1 : state === "normal" ? 2 : 3; // defense
}

function incrementCrisisCount(): void {
  if (!Memory.kernel) Memory.kernel = {};
  if (!Memory.kernel.stats) {
    Memory.kernel.stats = {
      lastSample: 0,
      cpuAvg10: 0,
      cpuMax10: 0,
      bucketMin10: 0,
      crisisCount: 0,
      tierTransitions: 0,
      errorHotspot: "",
      skipHotspot: "",
    };
  }
  Memory.kernel.stats.crisisCount++;
}

/**
 * 残留资产普查的**纯归集部分**（机器可读版）。
 *
 * 为什么要有：L0 要求处理"失守房间与资产损失"，但今天**没有任何机制能发现**
 * "我名下、而那个房不在 `Memory.rooms`"的结构 —— W37S55 那两只 spawn 是靠手工探针
 * 两次读数才发现的。凡按 `Memory.rooms`/`snapshots()` 遍历的机制
 * 对它天然失明，所以这台仪器特意**反过来走**：从"我拥有的对象"出发，问它们在哪个房。
 *
 * 取数口径：`Game.structures` / `Game.constructionSites` 就是"我方对象登记表"，
 * **零 `find`、零视野依赖** ⇒ 无视野的残留房也能被数到（这正是本条要的）。
 */
export function tallyStrayObjects(
  entries: readonly { pos?: { roomName: string } }[],
  managed: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) {
    const roomName = e.pos?.roomName;
    if (!roomName) continue; // 无位置信息（异常输入）跳过
    if (managed.has(roomName)) continue; // 在管控内 ⇒ 不是残留
    out[roomName] = (out[roomName] ?? 0) + 1;
  }
  return out;
}

/**
 * 每 `populationInterval`（100 拍）一次，写在相位相对门里（相位偏移约定，见 run() 的注释）。
 * ⚠️**干净态也落盘**（`structures: {}`）—— 这台仪器的"没残留"必须是正面读数；
 * 键整个不见只意味着两件事之一：这段代码没上线，或本 boot 段没跑到那一拍。
 */
function sampleStrayAssets(tick: number): void {
  const managed = new Set(Object.keys(Memory.rooms ?? {}));
  const structures = tallyStrayObjects(
    Object.values(Game.structures ?? {}) as { pos?: { roomName: string } }[],
    managed,
  );
  const sites = tallyStrayObjects(
    Object.values(Game.constructionSites ?? {}) as { pos?: { roomName: string } }[],
    managed,
  );
  // ⚠️守卫而不是直写：`Memory.kernel.stats` 在**首拍**可能还不存在（本文件后面的大块才建它），
  // 直接写会在那一拍抛异常、连带打断同拍的人口普查与体积监控（现有夹具当场复现过）。
  // 生产态下 stats 几乎总是已存在 ⇒ 跳过的那一拍只是少一次 100 拍普查，无副作用。
  const stats = Memory.kernel?.stats as Record<string, unknown> | undefined;
  if (!stats) return;
  stats.strayAssets = { tick, structures, sites };
}
