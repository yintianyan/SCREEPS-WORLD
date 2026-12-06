/** 抽样动作剖析 — 每 N 拍抽 1 拍量角色逻辑与候选耗时，外推成每拍热点榜。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_SAMPLE_PERIOD,
  ACTION_SAMPLE_WINDOW,
  actionSampleReadout,
  actionSampled,
  recordActionSample,
} from "../../../src/kernel/safe-run";
import { globalCache } from "../../../src/kernel/global-cache";
import { defineRole } from "../../../src/creeps/engine/role-runner";
import type { ActionCandidate, RolePolicy } from "../../../src/creeps/engine/action-types";
import type { Priority } from "../../../src/kernel/contracts";
import { mockContext, mockCreep, mockSnapshot, resetGlobals } from "../../support/factories";

beforeEach(() => {
  resetGlobals();
  vi.clearAllMocks();
  globalCache().actionSampleLedger = undefined;
  globalCache().actionSampleSince = undefined;
});

describe("actionSampled — 抽中节拍", () => {
  it("同一只 creep 在一个周期内恰好被抽中 1 拍；不同名字错开", () => {
    const hits = (name: string) => {
      let n = 0;
      for (let t = 0; t < ACTION_SAMPLE_PERIOD; t++) {
        Game.time = 100000 + t;
        if (actionSampled(name)) n++;
      }
      return n;
    };
    expect(hits("harvester-W37S58-0-1-a")).toBe(1);
    expect(hits("x")).toBe(1);
    // 名字散列的落点不全相同（否则全编制挤在同一拍被量）
    const slots = new Set(["a", "b", "c", "d", "e", "f", "g", "h"].map(hitsName));
    expect(slots.size).toBeGreaterThan(1);
    function hitsName(name: string): number {
      for (let t = 0; t < ACTION_SAMPLE_PERIOD; t++) {
        Game.time = 100000 + t;
        if (actionSampled(name)) return t;
      }
      return -1;
    }
  });
});

describe("actionSampleReadout — 外推与清窗", () => {
  it("每拍耗时 = 抽中耗时和 × 周期 / 窗口拍数；读出后账本清空、窗口重置", () => {
    Game.time = 1000;
    recordActionSample("harvester/harvest:source/resolve", 0.2);
    Game.time = 1010;
    recordActionSample("harvester/harvest:source/resolve", 0.4);
    recordActionSample("distributor/withdraw/execute", 0.9);
    Game.time = 1020;
    const out = actionSampleReadout();
    expect(out.ticks).toBe(20);
    expect(out.since).toBe(1000);
    expect(out.rows[0]).toEqual({
      key: "distributor/withdraw/execute",
      cpuPerTick: (0.9 * ACTION_SAMPLE_PERIOD) / 20,
      callsPerTick: ACTION_SAMPLE_PERIOD / 20,
      max: 0.9,
    });
    expect(out.rows[1]!.key).toBe("harvester/harvest:source/resolve");
    expect(globalCache().actionSampleLedger).toBeUndefined();
    expect(globalCache().actionSampleSince).toBe(1020);
  });

  it("空账本不出榜；榜单按 cpuPerTick 截断", () => {
    expect(actionSampleReadout()).toEqual({ ticks: 0, since: Game.time, rows: [] });
    Game.time = 1000;
    for (let i = 0; i < 50; i++) recordActionSample(`k${i}/x`, i / 1000);
    Game.time = 1100;
    const out = actionSampleReadout(5);
    expect(out.rows.length).toBe(5);
    expect(out.rows[0]!.key).toBe("k49/x");
  });
});

describe("role-runner 挂点", () => {
  function policy(
    resolve: ActionCandidate["resolve"],
    execute: ActionCandidate["execute"],
  ): RolePolicy {
    return {
      acquire: [{ name: "stub", resolve, execute }],
      work: [{ name: "stub", resolve, execute }],
    };
  }

  function runAt(tick: number, name: string) {
    Game.time = tick;
    const creep = mockCreep({ name, role: "worker", home: "W1N1" });
    const ctx = mockContext(mockSnapshot({ roomName: "W1N1" }));
    const role = defineRole(
      "worker",
      2 as Priority,
      policy(
        () => "target",
        () => undefined,
      ),
    );
    role.run(creep as Creep, ctx as unknown as Parameters<typeof role.run>[1]);
  }

  it("抽中的拍记整段角色逻辑与各候选；没抽中的拍不记", () => {
    const name = "worker-W1N1-0-1-a";
    let sampledTick = -1;
    for (let t = 0; t < ACTION_SAMPLE_PERIOD; t++) {
      if (((hash(name) % ACTION_SAMPLE_PERIOD) + ACTION_SAMPLE_PERIOD) % ACTION_SAMPLE_PERIOD === t)
        sampledTick = t;
    }
    function hash(s: string): number {
      let h = 0;
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
      return h;
    }
    runAt(100000 + ((sampledTick + 1) % ACTION_SAMPLE_PERIOD), name);
    expect(globalCache().actionSampleLedger).toBeUndefined();
    runAt(100000 + sampledTick, name);
    const ledger = globalCache().actionSampleLedger!;
    expect(ledger["worker/<role-run>"]?.c).toBe(1);
    expect(ledger["worker/stub/resolve"]?.c).toBe(1);
    expect(ledger["worker/stub/execute"]?.c).toBe(1);
  });
});

describe("telemetry 出榜窗口", () => {
  it("窗口长度是 600 拍", () => {
    expect(ACTION_SAMPLE_WINDOW).toBe(600);
  });
});

describe("sampleSpan — 把 execute 再拆段", () => {
  it("抽中的拍记一段并透传返回值；没抽中的拍不记", async () => {
    const { sampleSpan } = await import("../../../src/creeps/engine/actions/helpers");
    Game.time = 1000;
    expect(actionSampled("harvester_1")).toBe(false);
    expect(sampleSpan({ name: "harvester_1" } as Creep, "k#part", () => 7)).toBe(7);
    expect(globalCache().actionSampleLedger).toBeUndefined();
    let tick = 1001;
    while (!actionSampled("harvester_1")) Game.time = ++tick;
    expect(sampleSpan({ name: "harvester_1" } as Creep, "k#part", () => 7)).toBe(7);
    expect(globalCache().actionSampleLedger!["k#part"]?.c).toBe(1);
  });
});
