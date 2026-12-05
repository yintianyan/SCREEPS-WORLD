/**
 * 远矿搬运逐趟账本 — 把「到货只有模型一半」拆成装载率 / 等货 / 主房逗留 / 出门通勤四段。
 *
 * 钉住三件事：
 * 1. 趟状态机的完整周期边界（主房卸空 → 主房卸空）与四段拆分（纯函数）；
 * 2. 角色挂点不改行为（gate 恒 true）且只在 acquire 态扫货源；
 * 3. 账本镜像的派生读数口径唯一。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  HAUL_TRIP_FULL_RATIO,
  bumpHaulTrip,
  haulTripReadout,
  observeHaulTrip,
  type HaulTripCounters,
  type HaulTripState,
} from "../../../src/domain/remote/haul-trip";
import { globalCache, haulTripCounters } from "../../../src/kernel/global-cache";
import { observeRemoteHaulTrip } from "../../../src/creeps/roles/remote-hauler";
import { resetGlobals } from "../../support/factories";

const g = (): any => globalThis as any;

function ob(over: Partial<Parameters<typeof observeHaulTrip>[1]> = {}) {
  return {
    tick: 1000,
    inRemote: false,
    inHome: false,
    mode: "acquire",
    carried: 0,
    capacity: 1000,
    sourceAvailable: true,
    ...over,
  };
}

describe("趟状态机 observeHaulTrip", () => {
  it("远矿房 + acquire + 空手 + 无在途 ⇒ 开始一趟", () => {
    const out = observeHaulTrip(undefined, ob({ inRemote: true, tick: 500 }));
    expect(out.state).toEqual({ s: 500, w: 0, l: 0 });
    expect(out.completed).toBeUndefined();
  });

  it("主房/通勤中/有货在身 ⇒ 不开始", () => {
    expect(observeHaulTrip(undefined, ob({ inHome: true })).state).toBeUndefined();
    expect(observeHaulTrip(undefined, ob()).state).toBeUndefined();
    expect(observeHaulTrip(undefined, ob({ inRemote: true, carried: 10 })).state).toBeUndefined();
    expect(observeHaulTrip(undefined, ob({ inRemote: true, mode: "work" })).state).toBeUndefined();
  });

  it("等货：acquire + 背包未满 + 无货可取才 +1；有货可取或已满载不计", () => {
    const prev: HaulTripState = { s: 500, w: 3, l: 0 };
    expect(observeHaulTrip(prev, ob({ inRemote: true, sourceAvailable: false })).state?.w).toBe(4);
    expect(observeHaulTrip(prev, ob({ inRemote: true, sourceAvailable: true })).state?.w).toBe(3);
    expect(
      observeHaulTrip(prev, ob({ inRemote: true, sourceAvailable: false, carried: 1000, capacity: 1000 }))
        .state?.w,
    ).toBe(3);
    // 回程（work 模式）在远矿房不记等货
    expect(
      observeHaulTrip(prev, ob({ inRemote: true, mode: "work", sourceAvailable: false })).state?.w,
    ).toBe(3);
  });

  it("载量取在途最大值（多次装货累加）", () => {
    let st: HaulTripState | undefined = { s: 500, w: 0, l: 0 };
    st = observeHaulTrip(st, ob({ inRemote: true, carried: 300, sourceAvailable: true })).state;
    st = observeHaulTrip(st, ob({ inRemote: true, mode: "work", carried: 1050 })).state;
    st = observeHaulTrip(st, ob({ inRemote: false, inHome: false, mode: "work", carried: 1050 })).state;
    expect(st?.l).toBe(1050);
  });

  it("完成：主房 + 已载过货 + 背包空 ⇒ 产出本趟并立即开始下一趟；等货不超过耗时", () => {
    const prev: HaulTripState = { s: 500, w: 999, l: 950, d: 505, f: 545 };
    const out = observeHaulTrip(prev, ob({ inHome: true, tick: 650, capacity: 1000 }));
    expect(out.completed).toEqual({
      ticks: 150,
      wait: 150,
      load: 950,
      cap: 1000,
      full: true,
      home: 5,
      outbound: 40,
    });
    expect(out.state).toEqual({ s: 650, w: 0, l: 0, d: 650 });
  });

  it("首趟无出门段：home/outbound 为 undefined", () => {
    const done = observeHaulTrip(
      { s: 500, w: 0, l: 950, f: 510 },
      ob({ inHome: true, tick: 650 }),
    ).completed!;
    expect(done.home).toBeUndefined();
    expect(done.outbound).toBeUndefined();
  });

  it("主房逗留与出门通勤的拆分：d 取离开主房前最后一拍，f 取首次载到货", () => {
    let st: HaulTripState | undefined = { s: 1000, w: 0, l: 0, d: 1000 };
    // 在主房逗留 3 拍（每拍刷新 d）
    for (let t = 1001; t <= 1003; t++) {
      st = observeHaulTrip(st, ob({ inHome: true, tick: t })).state;
    }
    expect(st?.d).toBe(1003);
    // 通勤途中不改变 d
    st = observeHaulTrip(st, ob({ tick: 1010 })).state;
    expect(st?.d).toBe(1003);
    // 到远矿空手 2 拍（无货），第 3 拍载到货
    st = observeHaulTrip(st, ob({ inRemote: true, tick: 1020, sourceAvailable: false })).state;
    st = observeHaulTrip(st, ob({ inRemote: true, tick: 1021, sourceAvailable: false })).state;
    st = observeHaulTrip(st, ob({ inRemote: true, tick: 1022, carried: 400 })).state;
    expect(st?.f).toBe(1022);
    expect(st?.w).toBe(2);
    const done = observeHaulTrip(st, ob({ inHome: true, tick: 1200 })).completed!;
    expect(done).toMatchObject({ home: 3, outbound: 19, wait: 2, ticks: 200, load: 400 });
  });

  it("主房还有余货 ⇒ 不完成，只更新载量", () => {
    const out = observeHaulTrip({ s: 500, w: 0, l: 900 }, ob({ inHome: true, carried: 980 }));
    expect(out.completed).toBeUndefined();
    expect(out.state?.l).toBe(980);
  });

  it("满载判定按容量比例；容量读不到（0）时不算满载", () => {
    const full = observeHaulTrip(
      { s: 0, w: 0, l: 1000 * HAUL_TRIP_FULL_RATIO },
      ob({ inHome: true, capacity: 1000 }),
    ).completed!;
    expect(full.full).toBe(true);
    const partial = observeHaulTrip({ s: 0, w: 0, l: 500 }, ob({ inHome: true, capacity: 1000 }))
      .completed!;
    expect(partial.full).toBe(false);
    const noCap = observeHaulTrip({ s: 0, w: 0, l: 500 }, ob({ inHome: true, capacity: 0 }))
      .completed!;
    expect(noCap.full).toBe(false);
  });
});

describe("账本 bumpHaulTrip / haulTripReadout", () => {
  const zero = (): HaulTripCounters => ({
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

  it("旧进程留下的账本行缺 home/outbound 两列 ⇒ 按 0 起算，不产生 NaN", () => {
    const legacy = {
      trips: 1,
      fullTrips: 1,
      partialTrips: 0,
      ticks: 100,
      wait: 0,
      load: 1000,
      cap: 1000,
    } as unknown as HaulTripCounters;
    bumpHaulTrip(legacy, {
      ticks: 100,
      wait: 0,
      load: 1000,
      cap: 1000,
      full: true,
      home: 8,
      outbound: 30,
    });
    expect(legacy.home).toBe(8);
    expect(legacy.outbound).toBe(30);
    expect(Number.isNaN(haulTripReadout(legacy).homeShare)).toBe(false);
  });

  it("满载趟与欠载趟分桶累计", () => {
    const c = zero();
    bumpHaulTrip(c, { ticks: 100, wait: 10, load: 1000, cap: 1000, full: true, home: 5, outbound: 20 });
    bumpHaulTrip(c, { ticks: 300, wait: 150, load: 300, cap: 1000, full: false });
    expect(c).toEqual({
      trips: 2,
      fullTrips: 1,
      partialTrips: 1,
      ticks: 400,
      wait: 160,
      load: 1300,
      cap: 2000,
      home: 5,
      outbound: 20,
    });
    const r = haulTripReadout(c);
    expect(r.avgTicks).toBe(200);
    expect(r.loadRatio).toBeCloseTo(0.65);
    expect(r.waitShare).toBeCloseTo(0.4);
    expect(r.homeShare).toBeCloseTo(0.0125);
    expect(r.outboundShare).toBeCloseTo(0.05);
    expect(r.energyPerHaulerTick).toBeCloseTo(3.25);
  });

  it("空账本读数全为 0，不产生 NaN", () => {
    const r = haulTripReadout(zero());
    expect(r).toEqual({
      trips: 0,
      avgTicks: 0,
      loadRatio: 0,
      waitShare: 0,
      homeShare: 0,
      outboundShare: 0,
      energyPerHaulerTick: 0,
    });
  });
});

let tickSeed = 90000;

describe("角色挂点 observeRemoteHaulTrip", () => {
  function hauler(opts: {
    room?: string;
    home?: string;
    remoteTarget?: string;
    mode?: string;
    carried?: number;
    capacity?: number;
    containers?: number[];
    dropped?: number;
    trip?: HaulTripState;
  }): any {
    g().Game.time = ++tickSeed; // 同用例内第二只也换 tick，避开共享缓存
    return {
      name: "rh-trip",
      memory: {
        role: "remoteHauler",
        home: opts.home ?? "W37S58",
        remoteTarget: opts.remoteTarget ?? "W37S57",
        mode: opts.mode ?? "acquire",
        ...(opts.trip ? { haulTrip: opts.trip } : {}),
      },
      store: {
        getUsedCapacity: vi.fn(() => opts.carried ?? 0),
        getCapacity: vi.fn(() => opts.capacity ?? 1000),
      },
      room: {
        name: opts.room ?? "W37S57",
        find: vi.fn((type: number) =>
          type === FIND_STRUCTURES
            ? (opts.containers ?? []).map(e => ({
                structureType: STRUCTURE_CONTAINER,
                store: { getUsedCapacity: vi.fn(() => e) },
              }))
            : (opts.dropped ?? 0) > 0
              ? Array.from({ length: opts.dropped ?? 0 }, () => ({ resourceType: RESOURCE_ENERGY }))
              : [],
        ),
      },
    };
  }

  beforeEach(() => {
    resetGlobals();
    vi.clearAllMocks();
    tickSeed += 100;
    g().Game.time = tickSeed; // 每用例换 tick：按房按拍的容器/掉落缓存不跨用例串味
    globalCache().haulTripLedger = undefined; // 账本是 heap 的，跨用例必须清
  });

  it("到远矿开始一趟，容器有货不记等货", () => {
    const c = hauler({ containers: [500] });
    const startedAt = g().Game.time;
    observeRemoteHaulTrip(c);
    expect(c.memory.haulTrip).toEqual({ s: startedAt, w: 0, l: 0 });
  });

  it("容器全空且无掉落 ⇒ 记一拍等货；只有掉落堆时不算无货", () => {
    const c = hauler({ containers: [], trip: { s: 89900, w: 0, l: 0 } });
    observeRemoteHaulTrip(c);
    expect(c.memory.haulTrip.w).toBe(1);
    const d = hauler({ containers: [0], dropped: 2, trip: { s: 89900, w: 0, l: 0 } });
    observeRemoteHaulTrip(d);
    expect(d.memory.haulTrip.w).toBe(0);
  });

  it("work 态不扫货源（find 不被调用）", () => {
    const c = hauler({ mode: "work", carried: 1000, trip: { s: 89900, w: 0, l: 0 } });
    observeRemoteHaulTrip(c);
    expect(c.room.find).not.toHaveBeenCalled();
    expect(c.memory.haulTrip.l).toBe(1000);
  });

  it("回主房卸空 ⇒ 完成一趟记进目标房账本，并立即开始下一趟（状态不删）", () => {
    const c = hauler({
      room: "W37S58",
      home: "W37S58",
      mode: "acquire",
      carried: 0,
      capacity: 1000,
      trip: { s: g().Game.time + 1 - 200, w: 40, l: 420, d: g().Game.time + 1 - 195, f: g().Game.time + 1 - 150 },
    });
    const now = g().Game.time;
    observeRemoteHaulTrip(c);
    expect(c.memory.haulTrip).toEqual({ s: now, w: 0, l: 0, d: now });
    expect(haulTripCounters("W37S57")).toEqual({
      trips: 1,
      fullTrips: 0,
      partialTrips: 1,
      ticks: 200,
      wait: 40,
      load: 420,
      cap: 1000,
      home: 5,
      outbound: 45,
    });
    expect(globalCache().haulTripLedger?.W37S57?.trips).toBe(1);
  });

  it("通勤途中（既不在主房也不在远矿）不动状态", () => {
    const c = hauler({ room: "W37S59", trip: { s: 89900, w: 5, l: 700 } });
    observeRemoteHaulTrip(c);
    expect(c.memory.haulTrip).toEqual({ s: 89900, w: 5, l: 700 });
    expect(c.room.find).not.toHaveBeenCalled();
  });

  it("非远矿角色（无 remoteTarget）不建账", () => {
    const c = hauler({ remoteTarget: undefined });
    delete c.memory.remoteTarget;
    observeRemoteHaulTrip(c);
    expect(c.memory.haulTrip).toBeUndefined();
    expect(globalCache().haulTripLedger).toBeUndefined();
  });
});
