/**
 * Terminal node 连通闸 ——「长程物流改版」后非相邻房 deal 需要 active node 链。
 * 只验连通预检与回退语义，不触碰任何价格/经济阈值。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeDeal } from "../../../src/systems/trade/terminal-market";
import {
  canTransferBetween,
  reachableFrom,
} from "../../../src/systems/trade/terminal-connectivity";
import { recordTransferObservation } from "../../../src/kernel/observability";
import { resetGlobals } from "../../support/factories";

const g = (): any => globalThis as any;
const ledgerOf = (room: string): any => g().energyLedger?.rooms?.[room];

function terminalWith(energy: number): any {
  return {
    store: {
      getUsedCapacity: (r: string) => (r === RESOURCE_ENERGY ? energy : 0),
      getFreeCapacity: () => 0,
    },
  };
}

const order = {
  id: "o1",
  roomName: "W10N10",
  price: 0.02,
  type: ORDER_BUY,
  resourceType: RESOURCE_ENERGY,
};

beforeEach(() => {
  resetGlobals();
  g().Game.market = {
    credits: 1000,
    orders: {},
    getAllOrders: () => [],
    calcTransactionCost: () => 30,
    deal: vi.fn(() => OK),
  };
});

describe("canTransferBetween — 判定与回退", () => {
  it("缺房名或同房：视为可（无跨房传输）", () => {
    g().Game.map.hasTerminalConnection = vi.fn(() => false);
    expect(canTransferBetween("W1N1", "W1N1")).toBe(true);
    expect(canTransferBetween(undefined, "W1N1")).toBe(true);
    expect(canTransferBetween("W1N1", undefined)).toBe(true);
    expect(g().Game.map.hasTerminalConnection).not.toHaveBeenCalled();
  });

  it("私服/mockup 无 hasTerminalConnection：回退放行（旧行为不误伤）", () => {
    expect((g().Game.map as any).hasTerminalConnection).toBeUndefined();
    expect(canTransferBetween("W1N1", "W40N40")).toBe(true);
  });

  it("有 API 时以引擎连通性为准（相邻/连通 true，断链 false）", () => {
    g().Game.map.hasTerminalConnection = vi.fn((a: string, b: string) => a === b);
    expect(canTransferBetween("W1N1", "W1N2")).toBe(false);
    expect(canTransferBetween("W2N2", "W2N2")).toBe(true);
  });
});

describe("reachableFrom — 选单绑定谓词", () => {
  it("绑定本房后按引擎连通性判定", () => {
    g().Game.map.hasTerminalConnection = vi.fn((a: string, b: string) => a === b);
    const reach = reachableFrom("W1N1");
    expect(reach("W1N1")).toBe(true);
    expect(reach("W9N9")).toBe(false);
  });

  it("无 hasTerminalConnection（私服/mockup）时全放行，选单退回旧行为", () => {
    const reach = reachableFrom("W1N1");
    expect(reach("W40N40")).toBe(true);
  });
});

describe("连通拦截累计 — 供 telemetry 镜像到 Memory.kernel.stats.tradeBlocked", () => {
  it("executeDeal 被 no-connection 拦下时累加 deals 计数", () => {
    g().tradeBlockedDeals = 0;
    g().Game.map.hasTerminalConnection = () => false;
    executeDeal(order as any, 1000, terminalWith(5000), "W37S58");
    expect(g().tradeBlockedDeals).toBe(1);
  });

  it("recordTransferObservation 阻断时累加 transfers 计数", () => {
    g().tradeBlockedTransfers = 0;
    recordTransferObservation({
      kind: "energyAid",
      from: "W37S58",
      to: "W10N10",
      ok: false,
      blockedByConnection: true,
      resourceType: RESOURCE_ENERGY,
      amount: 4000,
    });
    expect(g().tradeBlockedTransfers).toBe(1);
  });
});

describe("executeDeal — 连通闸", () => {
  it("断链时不 deal、不扣账、回执标记 no-connection", () => {
    g().Game.map.hasTerminalConnection = vi.fn(() => false);
    const deal = g().Game.market.deal as ReturnType<typeof vi.fn>;

    expect(executeDeal(order as any, 1000, terminalWith(5000), "W37S58", "energySell")).toBe(false);

    expect(deal).not.toHaveBeenCalled();
    expect(ledgerOf("W37S58")?.tradeFee ?? 0).toBe(0);
    expect(g().obs.deals["W37S58:energySell"]).toMatchObject({
      ok: false,
      reason: "no-connection",
      fee: 0,
    });
    expect(g().obs.deals["W37S58:energySell"].rc).toBeUndefined();
  });

  it("连通时正常走原 deal 路径", () => {
    g().Game.map.hasTerminalConnection = vi.fn(() => true);

    expect(executeDeal(order as any, 1000, terminalWith(5000), "W37S58", "energySell")).toBe(true);

    expect(g().Game.market.deal).toHaveBeenCalledOnce();
    expect(ledgerOf("W37S58").tradeFee).toBe(30);
    expect(g().obs.deals["W37S58:energySell"]).toMatchObject({ ok: true });
  });
});

describe("recordTransferObservation — send 阻断观测", () => {
  it("按 kind:from→to 聚合计数，零决策影响", () => {
    recordTransferObservation({
      kind: "energyAid",
      from: "W37S58",
      to: "W10N10",
      ok: false,
      blockedByConnection: true,
      resourceType: RESOURCE_ENERGY,
      amount: 5000,
    });
    recordTransferObservation({
      kind: "energyAid",
      from: "W37S58",
      to: "W10N10",
      ok: false,
      blockedByConnection: true,
      resourceType: RESOURCE_ENERGY,
      amount: 4000,
    });
    const t = g().obs.transfers["energyAid:W37S58→W10N10"];
    expect(t).toMatchObject({ ok: false, blockedByConnection: true, count: 2 });
  });
});
