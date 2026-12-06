import { recordTyped } from "./event-log";
import { CONFIG } from "../config";
import { globalCache, type ActionCpuEntry } from "./global-cache";
import { recordSkip } from "./memory";
import { EventKind } from "./event-log";
import { log } from "./log";

function shouldSuppress(label: string, tick: number): boolean {
  const g = globalCache();
  if (!g.errorLog) g.errorLog = new Map();
  const last = g.errorLog.get(label);
  if (last !== undefined && tick - last < CONFIG.kernel.errorLogInterval) return true;
  g.errorLog.set(label, tick);
  return false;
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}

// ──────────────────────────────────────────────
// 共享的错误处理逻辑 — safeRun 和 safeRunBuild 共用
// ──────────────────────────────────────────────

/** 检查非关键 label 是否处于冷却期。
 * 冷却跳过必须记 skipReason（「不能静默丢失」）—
 * 原实现静默 return，被冷却的 P1 系统在遥测中完全不可见。 */
function isCoolingDown(label: string, critical: boolean): boolean {
  if (critical) return false;
  const g = globalCache();
  if (!g.pluginCooldowns) g.pluginCooldowns = new Map();
  const cooldown = g.pluginCooldowns.get(label);
  const cooling = cooldown !== undefined && Game.time < cooldown;
  if (cooling) recordSkip(`${label}/cooldown`);
  return cooling;
}

function resetErrorCount(label: string): void {
  const g = globalCache();
  if (g.errorCounts) g.errorCounts.delete(label);
}

/** 处理错误：限频日志、遥测计数、非关键插件冷却。 */
function handleError(label: string, error: unknown, critical: boolean): void {
  const g = globalCache();

  if (CONFIG.kernel.logErrors && !shouldSuppress(label, Game.time)) {
    log.error("safe-run", `${label}: ${formatError(error)}`);
  }
  recordError();
  recordLastErrorSnapshot(label, error);

  // 跟踪连续错误并为非关键插件设置冷却。
  if (!critical) {
    if (!g.errorCounts) g.errorCounts = new Map();
    const count = (g.errorCounts.get(label) ?? 0) + 1;
    g.errorCounts.set(label, count);

    if (count >= 3) {
      if (!g.pluginCooldowns) g.pluginCooldowns = new Map();
      // 计数不清零 — 冷却期满后再失败从上次计数继续递增，
      // 冷却时长 80→90→…→200 真递增（50 至 200 tick）。
      // 原实现进冷却即清零 → 每轮从 3 重新触发，时长恒为 80（死代码）。
      // 成功一次仍由 resetErrorCount 归零（自愈路径不变）。
      const cooldownTicks = Math.min(50 + count * 10, 200);
      g.pluginCooldowns.set(label, Game.time + cooldownTicks);
      // 冷却是插件被禁用的帝国级事件 — 写入事件日志（此前
      // EventKind.PluginCooldown 枚举存在但从未被记录，观测链断）。
      recordTyped(EventKind.PluginCooldown, label, { cooldownTicks });
    }
  }
}

// ──────────────────────────────────────────────
// 公共 API
// ──────────────────────────────────────────────

/** 系统和 creep 角色的错误边界：一个错误不能终止剩余 tick。
 * 相同错误按频率限流避免日志刷屏（默认每 label 每 25 tick 一次）。
 * 非关键插件连续失败 3 次以上冷却 50-200 tick；关键（P0）插件只限流不冷却。 */
export function safeRun(label: string, action: () => void, critical = false): void {
  if (isCoolingDown(label, critical)) return;
  try {
    action();
    resetErrorCount(label);
  } catch (error) {
    handleError(label, error, critical);
  }
}

/** safeRun 的返回值变体 — 用于构建快照等需要返回值的场景。 */
export function safeRunBuild<T>(label: string, factory: () => T, critical = false): T | undefined {
  if (isCoolingDown(label, critical)) return undefined;
  try {
    const result = factory();
    resetErrorCount(label);
    return result;
  } catch (error) {
    handleError(label, error, critical);
    return undefined;
  }
}

/**
 * 顶层致命异常边界 — 只给 `main.loop` 用。
 *
 * `kernel.run()` 内部的分段已有 safeRun，但 `createBudget` / `Context` / `emitSummary`
 * 等骨架仍在边界之外：那里抛一次错就会杀死整拍，且此前没有任何持久痕迹。这里兜住
 * 它们，并保证诊断自身的失败不会二次抛出。
 */
export function runWithFatalGuard(action: () => void): void {
  try {
    action();
  } catch (error) {
    recordTickFatal(error);
  }
}

/**
 * 记录一次顶层致命异常：限频日志 + `lastError` 快照 + 限频事件。
 *
 * 与 `safeRun` 的区别是**不冷却**——kernel 骨架每拍都该有机会自愈，不能因为连续
 * 失败就跳过整个 tick。事件用独立 key 限频，避免和日志共用冷却表时把「日志已记」
 * 误当成「事件也记过」。
 */
export function recordTickFatal(error: unknown): void {
  try {
    handleError("loop-fatal", error, true);
    if (!shouldSuppress("loop-fatal-event", Game.time)) {
      recordTyped(EventKind.TickFatal, "", {});
    }
  } catch {
    // 诊断写入失败绝不放大故障（与 recordLastErrorSnapshot 同一纪律）
  }
}

/** 执行操作并测量其 CPU 消耗用于遥测。返回 CPU 消耗量。 */
export function measuredRun(label: string, action: () => void): number {
  const before = Game.cpu.getUsed();
  let cost = 0;
  try {
    action();
  } finally {
    const after = Game.cpu.getUsed();
    cost = after - before;
    recordCpu(label, cost);
  }
  return cost;
}

function recordError(): void {
  const g = globalCache();
  if (!g.telemetry || g.telemetry.tick !== Game.time) return;
  g.telemetry.errors++;
}

/**
 * 最近一次系统级错误的现场快照（线上运维通道 —— 官服无控制台历史回读 API，
 * 熔断限流日志转瞬即逝；落 Memory 让外部采集器可拉取真实异常文本）。
 * 有界：单条覆盖式写入，不累积。 */
function recordLastErrorSnapshot(label: string, error: unknown): void {
  try {
    const mem = Memory as { kernel?: { stats?: Record<string, unknown> } };
    if (!mem.kernel) mem.kernel = {};
    if (!mem.kernel.stats) mem.kernel.stats = {} as never;
    (mem.kernel.stats as Record<string, unknown>).lastError = {
      label,
      msg: formatError(error).split("\n").slice(0, 8).join(" | ").slice(0, 1500) ?? "",
      tick: Game.time,
    };
  } catch {
    // 诊断写入自身的失败绝不放大故障
  }
}

function recordCpu(label: string, cost: number): void {
  const g = globalCache();
  if (!g.telemetry || g.telemetry.tick !== Game.time) return;
  if (label.startsWith("system/")) {
    const name = label.slice("system/".length);
    g.telemetry.systemCpu[name] = (g.telemetry.systemCpu[name] ?? 0) + cost;
    // 累计口径：per-run EMA 要除以 cadence 才可比，而 cadence 只有注册处知道
    // （除错一次就把低频系统读成大户）。累计值 ÷ 观测拍数是**自证**的速率，
    // 不需要任何人再猜 interval —— 两份口径打架时（实测差 4 倍）它是最先该看的那一个。
    const cum = (g.cpuCumulative ??= { total: 0, systems: {}, roles: {} });
    cum.systems[name] = (cum.systems[name] ?? 0) + cost;
  } else if (label.startsWith("creep/")) {
    const parts = label.split("/");
    const role = parts[2] ?? "unknown";
    g.telemetry.roleCpu[role] = (g.telemetry.roleCpu[role] ?? 0) + cost;
    const cum = (g.cpuCumulative ??= { total: 0, systems: {}, roles: {} });
    cum.roles[role] = (cum.roles[role] ?? 0) + cost;
  } else if (label.startsWith("room/")) {
    // 房间级账：system 榜只能说"traffic-manager 3.15/拍"，
    // 而「要降哪间房、降完省多少」必须把同一份 getUsed 差按房拆开才答得出。
    const roomName = label.split("/")[1] ?? "unknown";
    const cum = (g.cpuCumulative ??= { total: 0, systems: {}, roles: {} });
    cum.rooms ??= {};
    cum.rooms[roomName] = (cum.rooms[roomName] ?? 0) + cost;
  } else if (label.startsWith("phase/")) {
    // 相位账是「谁在吃 CPU」的另一半：systems/roles 两张榜只覆盖被逐个包裹的单元，
    // 而实测有六成 CPU 落在那两张榜之外。相位跨度把一整拍切完，剩余才真正可判 ——
    // 注意相位之间是嵌套包含关系，所以它单独成一份桶，绝不与系统/角色榜相加。
    const name = label.slice("phase/".length);
    const cum = (g.cpuCumulative ??= { total: 0, systems: {}, roles: {} });
    const phases = (cum.phases ??= {});
    phases[name] = (phases[name] ?? 0) + cost;
  }
}

/**
 * 按**已知跨度**记一笔相位账，用于 `recordCpu` 的时标闸结构上打不开的那一段。
 *
 * 为什么要有这个入口（不是 convenience wrapper）：`recordCpu` 第一行要 `g.telemetry.tick === Game.time`，
 * 而那个时标是在 `phase/pre` **内部**的 telemetry-init 才刷新的 ⇒ 早于它的语句（预算与上下文构造）
 * 用 `measuredRun` 包也只会得到构造性的 0。唯一诚实的写法是在闸打开之后，把"从拍首到现在的总跨度"
 * 减去已记账的那段补记一笔 —— 跨度由调用方在第一条语句处取，本函数只负责入桶。
 * 命名与 `measuredRun("phase/x")` 完全同构（同一个桶、同一份语义），所以 `unphased` 的恒等式不变。
 */
export function recordPhaseSpan(name: string, cost: number): void {
  recordCpu(`phase/${name}`, cost);
}

/** 记录 Action 级 CPU profiling 数据（仅当 CONFIG.debug.actionProfiling 为 true 时调用 —
 * 调用方负责门禁）。key 格式："roleName/actionName/resolve|execute" | "roleName/onFlee"。
 * 按 tick 惰性重置 Map。 */
export function recordActionCpu(key: string, cost: number): void {
  const g = globalCache();
  if (!g.actionCpu || g.actionCpuTick !== Game.time) {
    g.actionCpu = new Map();
    g.actionCpuTick = Game.time;
  }
  const entry = g.actionCpu.get(key);
  if (entry) {
    entry.count++;
    entry.totalCpu += cost;
    if (cost > entry.maxCpu) entry.maxCpu = cost;
  } else {
    g.actionCpu.set(key, { count: 1, totalCpu: cost, maxCpu: cost });
  }

  // boot 内累计窗口：单拍 Map 噪声太大，热点排序要跨多拍读。
  if (!g.actionCpuWindow) {
    g.actionCpuWindow = new Map();
    g.actionCpuWindowSince = Game.time;
  }
  const win = g.actionCpuWindow.get(key);
  if (win) {
    win.count++;
    win.totalCpu += cost;
    if (cost > win.maxCpu) win.maxCpu = cost;
  } else {
    g.actionCpuWindow.set(key, { count: 1, totalCpu: cost, maxCpu: cost });
  }
}

/**
 * 抽样动作剖析：每只 creep 每 ACTION_SAMPLE_PERIOD 拍被抽中 1 拍，量它本拍整段角色逻辑
 * 与各候选 resolve/execute 的耗时。全量剖析（CONFIG.debug.actionProfiling）每拍每只多
 * 十几次 getUsed，线上长开不划算；抽样 1/25 把开销压到约 0.2 CPU/拍量级，换来一份能落
 * Memory 的热点榜 —— 「采集阶段 8 CPU/拍，其中多少是选动作的框架开销」只能靠它回答。
 */
export const ACTION_SAMPLE_PERIOD = 25;
/** 出榜的窗口长度（拍）。 */
export const ACTION_SAMPLE_WINDOW = 600;

/** 抽样账本的一行（heap，纯观测）。 */
export interface ActionSampleRow {
  /** 抽中的次数。 */
  c: number;
  /** 抽中那些拍的耗时之和。 */
  total: number;
  /** 单次最大耗时。 */
  max: number;
}

/** 这只 creep 本拍是否被抽中：按名字散列错开，每拍约 1/PERIOD 的 creep 被量。 */
export function actionSampled(creepName: string): boolean {
  let h = 0;
  for (let i = 0; i < creepName.length; i++) h = (h * 31 + creepName.charCodeAt(i)) | 0;
  const period = ACTION_SAMPLE_PERIOD;
  return ((h % period) + period) % period === Game.time % period;
}

/** 记一笔抽样耗时；窗口起点在首笔时落。 */
export function recordActionSample(key: string, cost: number): void {
  const g = globalCache();
  if (g.actionSampleSince === undefined) g.actionSampleSince = Game.time;
  const ledger = (g.actionSampleLedger ??= {});
  const row = ledger[key];
  if (row) {
    row.c++;
    row.total += cost;
    if (cost > row.max) row.max = cost;
  } else {
    ledger[key] = { c: 1, total: cost, max: cost };
  }
}

/**
 * 把抽样账本换算成「每拍 CPU」的热点榜并清空窗口。
 * 抽中率是 1/PERIOD，所以某键的每拍耗时 = 抽中耗时之和 × PERIOD / 窗口拍数。
 */
export function actionSampleReadout(maxRows = 40): {
  ticks: number;
  since: number;
  rows: { key: string; cpuPerTick: number; callsPerTick: number; max: number }[];
} {
  const g = globalCache();
  const since = g.actionSampleSince;
  if (since === undefined || !g.actionSampleLedger) return { ticks: 0, since: Game.time, rows: [] };
  const ticks = Math.max(1, Game.time - since);
  const rows = Object.entries(g.actionSampleLedger)
    .map(([key, r]) => ({
      key,
      cpuPerTick: (r.total * ACTION_SAMPLE_PERIOD) / ticks,
      callsPerTick: (r.c * ACTION_SAMPLE_PERIOD) / ticks,
      max: r.max,
    }))
    .sort((a, b) => b.cpuPerTick - a.cpuPerTick)
    .slice(0, maxRows);
  g.actionSampleLedger = undefined;
  g.actionSampleSince = Game.time;
  return { ticks, since, rows };
}

/** 获取当前 tick 的 action profiling 数据（按 totalCpu 降序排序）。 */
export function getActionCpuSnapshot(): ReadonlyMap<string, ActionCpuEntry> | undefined {
  const g = globalCache();
  if (!g.actionCpu || g.actionCpuTick !== Game.time) return undefined;
  return g.actionCpu;
}
