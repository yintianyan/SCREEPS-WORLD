/** 远矿搬运工逐趟实测账本 — 一趟 = 在主房卸空，到下一次在主房卸空为止的完整周期。 */

/**
 * 单只搬运工的在途趟状态（存 creep memory；卸空后不清，立即开始下一趟）。
 * s=本趟起点拍（上次在主房卸空，或新 creep 首次到远矿）；w=在远矿房空手无货可取的拍数；
 * l=本趟观测到的最大载量；d=出门前最后一次在主房的拍；f=首次载到货的拍。
 */
export interface HaulTripState {
  s: number;
  w: number;
  l: number;
  d?: number;
  f?: number;
}

/** 按远矿目标房聚合的累计账本（heap，随 global reset 归零，做差读窗口）。 */
export interface HaulTripCounters {
  /** 完成的趟数。 */
  trips: number;
  /** 载量 ≥ 背包容量 × HAUL_TRIP_FULL_RATIO 的趟数。 */
  fullTrips: number;
  /** 载量不足的趟数（trips − fullTrips 的留痕列，免得读的人自己减）。 */
  partialTrips: number;
  /** 各趟周期之和（拍）。首趟从远矿起算，不含其出门腿。 */
  ticks: number;
  /** 各趟等货拍数之和。 */
  wait: number;
  /** 各趟载量之和（能量）。 */
  load: number;
  /** 各趟背包容量之和（能量，分母）。 */
  cap: number;
  /** 主房逗留拍数之和（卸空 → 离开主房）。首趟无此段，不计。 */
  home: number;
  /** 出门通勤拍数之和（离开主房 → 首次载到货）。首趟无此段，不计。 */
  outbound: number;
}

/**
 * 满载判定比例。纯测量分桶的口径，不是策略阈值 —— 它不改变任何行为，
 * 只决定一趟记进 fullTrips 还是 partialTrips。
 */
export const HAUL_TRIP_FULL_RATIO = 0.95;

/** 一次观测的输入；全部由角色层从 creep 与房间缓存读出，本层不触 Game。 */
export interface HaulTripObservation {
  tick: number;
  /** 此刻在远矿目标房内。 */
  inRemote: boolean;
  /** 此刻在主房内。 */
  inHome: boolean;
  mode: string | undefined;
  carried: number;
  capacity: number;
  /** 远矿房此刻有无可取能量（container / 掉落堆）。 */
  sourceAvailable: boolean;
}

export interface HaulTripOutcome {
  /** 新的趟状态（恒存在：卸空即开始下一趟）。 */
  state?: HaulTripState;
  /** 本拍完成的一趟（仅完成时存在）。 */
  completed?: {
    ticks: number;
    wait: number;
    load: number;
    cap: number;
    full: boolean;
    /** 主房逗留拍数；首趟（无出门段）为 undefined。 */
    home?: number;
    /** 出门通勤拍数；首趟为 undefined。 */
    outbound?: number;
  };
}

function segments(prev: HaulTripState): { home?: number; outbound?: number } {
  if (prev.d === undefined || prev.f === undefined) return {};
  return {
    home: Math.max(0, prev.d - prev.s),
    outbound: Math.max(0, prev.f - prev.d),
  };
}

/**
 * 逐拍推进趟状态机。
 *
 * 一趟从「在主房卸空」起算，到下一次「在主房卸空」结束，随后立即开始下一趟 ——
 * 这样卸货后逗留主房、出门通勤、远矿装货与等货、回程四段全部落在周期内。
 * 新 creep 首趟没有出门段：到远矿空手时才开始，该趟的 home/outbound 不计。
 * 等货：在远矿房、acquire 模式、背包未满且此刻无货可取（每拍 +1）。
 * 在途死亡不经过完成分支，账本只计完成的趟（幸存者口径）。
 */
export function observeHaulTrip(
  prev: HaulTripState | undefined,
  ob: HaulTripObservation,
): HaulTripOutcome {
  if (ob.inHome) {
    if (prev && ob.carried <= 0 && prev.l > 0) {
      const ticks = Math.max(0, ob.tick - prev.s);
      return {
        // 卸空这一拍同时是下一趟的起点与「仍在主房」的首次记录。
        state: { s: ob.tick, w: 0, l: 0, d: ob.tick },
        completed: {
          ticks,
          wait: Math.min(prev.w, ticks),
          load: prev.l,
          cap: ob.capacity,
          full: ob.capacity > 0 && prev.l >= ob.capacity * HAUL_TRIP_FULL_RATIO,
          ...segments(prev),
        },
      };
    }
    let next = prev;
    if (!next) return {};
    if (ob.carried > next.l) next = { ...next, l: ob.carried };
    if (ob.carried <= 0 && next.l === 0) next = { ...next, d: ob.tick };
    if (ob.carried > 0 && next.f === undefined) next = { ...next, f: ob.tick };
    return { state: next };
  }

  if (ob.inRemote) {
    if (!prev) {
      if (ob.mode !== "acquire" || ob.carried > 0) return {};
      return { state: { s: ob.tick, w: 0, l: 0 } };
    }
    let next = prev;
    if (ob.carried > next.l) next = { ...next, l: ob.carried };
    if (ob.carried > 0 && next.f === undefined) next = { ...next, f: ob.tick };
    if (ob.mode === "acquire" && ob.carried < ob.capacity && !ob.sourceAvailable) {
      next = { ...next, w: next.w + 1 };
    }
    return { state: next };
  }

  // 通勤途中（既不在主房也不在远矿）：状态原样透传。
  return { state: prev };
}

/** 把一趟完成记进账本。 */
export function bumpHaulTrip(
  c: HaulTripCounters,
  done: NonNullable<HaulTripOutcome["completed"]>,
): void {
  c.trips++;
  if (done.full) c.fullTrips++;
  else c.partialTrips++;
  c.ticks += done.ticks;
  c.wait += done.wait;
  c.load += done.load;
  c.cap += done.cap;
  // 两列是后加的：旧进程留下的账本行可能没有它们，按 0 起算。
  c.home = (c.home ?? 0) + (done.home ?? 0);
  c.outbound = (c.outbound ?? 0) + (done.outbound ?? 0);
}

/** 账本的派生读数（判读口径唯一在此，免得各处各算一套）。 */
export function haulTripReadout(c: HaulTripCounters): {
  trips: number;
  /** 平均周期（拍）。 */
  avgTicks: number;
  loadRatio: number;
  /** 等货占周期。 */
  waitShare: number;
  /** 主房逗留占周期（首趟不计入分子，略偏低）。 */
  homeShare: number;
  /** 出门通勤占周期（首趟不计入分子，略偏低）。 */
  outboundShare: number;
  /** 每只搬运工每拍实际运回的能量（= 载量 / 完整周期）。 */
  energyPerHaulerTick: number;
} {
  const trips = c.trips;
  const share = (part: number | undefined): number => (c.ticks > 0 ? (part ?? 0) / c.ticks : 0);
  return {
    trips,
    avgTicks: trips > 0 ? c.ticks / trips : 0,
    loadRatio: c.cap > 0 ? c.load / c.cap : 0,
    waitShare: share(c.wait),
    homeShare: share(c.home),
    outboundShare: share(c.outbound),
    energyPerHaulerTick: c.ticks > 0 ? c.load / c.ticks : 0,
  };
}
