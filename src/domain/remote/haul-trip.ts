/** 远矿搬运工逐趟实测账本 — 一趟 = 在远矿房开始装货，到回主房卸空为止。 */

/**
 * 单只搬运工的在途趟状态（存 creep memory，趟结束即删）。
 * s=开始装货的拍；w=在远矿房空手无货可取的拍数；l=本趟观测到的最大载量。
 */
export interface HaulTripState {
  s: number;
  w: number;
  l: number;
}

/** 按远矿目标房聚合的累计账本（heap，随 global reset 归零，做差读窗口）。 */
export interface HaulTripCounters {
  /** 完成的趟数。 */
  trips: number;
  /** 载量 ≥ 背包容量 × HAUL_TRIP_FULL_RATIO 的趟数。 */
  fullTrips: number;
  /** 载量不足的趟数（trips − fullTrips 的留痕列，免得读的人自己减）。 */
  partialTrips: number;
  /** 各趟耗时之和（拍）。 */
  ticks: number;
  /** 各趟等货拍数之和。 */
  wait: number;
  /** 各趟载量之和（能量）。 */
  load: number;
  /** 各趟背包容量之和（能量，分母）。 */
  cap: number;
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
  /** 新的趟状态；undefined = 无在途趟（已清）。 */
  state?: HaulTripState;
  /** 本拍完成的一趟（仅完成时存在）。 */
  completed?: {
    ticks: number;
    wait: number;
    load: number;
    cap: number;
    full: boolean;
  };
}

/**
 * 逐拍推进趟状态机。
 *
 * 开始：在远矿房、acquire 模式、空手且无在途趟。
 * 等货：在远矿房、acquire 模式、背包未满且此刻无货可取（每拍 +1）。
 * 完成：在主房、有在途趟且背包已空 —— 回程通勤与卸货拍数自然计入耗时。
 * 在途死亡不经过这里（见 lost 列的说明：本账本只计完成的趟，死在路上的趟不可见）。
 */
export function observeHaulTrip(
  prev: HaulTripState | undefined,
  ob: HaulTripObservation,
): HaulTripOutcome {
  if (ob.inHome) {
    if (prev && ob.carried <= 0) {
      const ticks = Math.max(0, ob.tick - prev.s);
      return {
        completed: {
          ticks,
          wait: Math.min(prev.w, ticks),
          load: prev.l,
          cap: ob.capacity,
          full: ob.capacity > 0 && prev.l >= ob.capacity * HAUL_TRIP_FULL_RATIO,
        },
      };
    }
    if (prev && ob.carried > prev.l) return { state: { ...prev, l: ob.carried } };
    return { state: prev };
  }
  if (!ob.inRemote) return { state: prev };

  if (!prev) {
    if (ob.mode !== "acquire" || ob.carried > 0) return {};
    return { state: { s: ob.tick, w: 0, l: 0 } };
  }
  let next = prev;
  if (ob.carried > next.l) next = { ...next, l: ob.carried };
  if (ob.mode === "acquire" && ob.carried < ob.capacity && !ob.sourceAvailable) {
    next = { ...next, w: next.w + 1 };
  }
  return { state: next };
}

/** 把一趟完成记进账本。 */
export function bumpHaulTrip(c: HaulTripCounters, done: NonNullable<HaulTripOutcome["completed"]>): void {
  c.trips++;
  if (done.full) c.fullTrips++;
  else c.partialTrips++;
  c.ticks += done.ticks;
  c.wait += done.wait;
  c.load += done.load;
  c.cap += done.cap;
}

/** 账本的派生读数（判读口径唯一在此，免得各处各算一套）。 */
export function haulTripReadout(c: HaulTripCounters): {
  trips: number;
  avgTicks: number;
  loadRatio: number;
  waitShare: number;
  /** 每只搬运工每拍实际运回的能量（= 载量 / 趟耗时）。 */
  energyPerHaulerTick: number;
} {
  const trips = c.trips;
  return {
    trips,
    avgTicks: trips > 0 ? c.ticks / trips : 0,
    loadRatio: c.cap > 0 ? c.load / c.cap : 0,
    waitShare: c.ticks > 0 ? c.wait / c.ticks : 0,
    energyPerHaulerTick: c.ticks > 0 ? c.load / c.ticks : 0,
  };
}
