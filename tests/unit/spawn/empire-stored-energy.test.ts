/**
 * 帝国储能汇总单次化 — 汇总口径只认当前自有房，失守/释放残留不污染。
 *
 * 立案理由：原先每房构建 RoomDemandContext 都对 Memory.rooms 全表 reduce 一遍
 * （O(R×M)），且把失守/释放房留在 Memory 里的过期 economy.cr 一并计入 ——
 * 消费方 isBuilderElasticityExempt 依据该信号豁免 builder 收缩闸，过期残值会
 * 虚高"帝国有闲置储量"的论断。改为 owned snapshot 循环外一次汇总（O(R)）。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { sumEmpireStoredEnergy } from "../../../src/systems/room/spawn-manager";
import { mockSnapshot, resetGlobals } from "../../support/factories";
import type { RoomSnapshot } from "../../../src/kernel/contracts";

beforeEach(() => {
  resetGlobals();
  (globalThis as any).Memory ??= {};
  (globalThis as any).Memory.rooms = {};
});

function roomCr(roomName: string, cr: number | undefined): RoomSnapshot {
  const snap = mockSnapshot({ roomName });
  if (cr !== undefined) {
    (globalThis as any).Memory.rooms[roomName] = { economy: { cr } };
  }
  return snap;
}

describe("sumEmpireStoredEnergy — 帝国储能汇总口径", () => {
  it("多自有房 → 各房 economy.cr 之和", () => {
    const sum = sumEmpireStoredEnergy([roomCr("W1N1", 100), roomCr("W2N2", 250)]);
    expect(sum).toBe(350);
  });

  it("Memory 里的失守/释放残留房不在 snapshots 中 → 不计入（过期不污染）", () => {
    (globalThis as any).Memory.rooms["WLOST"] = { economy: { cr: 999_999 } };
    const sum = sumEmpireStoredEnergy([roomCr("W1N1", 100)]);
    expect(sum).toBe(100);
  });

  it("缺 economy 快照或缺 cr 字段 → 该房按 0 计，不抛错", () => {
    const noEcon = roomCr("W3N3", undefined);
    (globalThis as any).Memory.rooms["W4N4"] = {}; // Memory 有行但 economy 未写入
    const sum = sumEmpireStoredEnergy([noEcon, mockSnapshot({ roomName: "W4N4" })]);
    expect(sum).toBe(0);
  });

  it("零自有房 → 0（空快照集是常态形态，不是异常）", () => {
    expect(sumEmpireStoredEnergy([])).toBe(0);
  });
});
