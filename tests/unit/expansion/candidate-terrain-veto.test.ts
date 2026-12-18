/** claim 之前的地形/锚点否决（W38S58 反例）。 */
import { describe, expect, it } from "vitest";
import {
  buildCandidate,
  revalidateCandidate,
  terrainGateVetoReason,
  type CandidateGates,
  type TerrainGateInput,
} from "../../../src/domain/expansion/candidate";
import { CONFIG } from "../../../src/config";
import type { RoomIntel } from "../../../src/domain/intel";

function makeIntel(over: Partial<RoomIntel> = {}): RoomIntel {
  return { kind: "normal", status: "normal", sources: 2, lastSeen: 1000, ...over };
}

function build(over: Partial<RoomIntel>) {
  return buildCandidate("W38S58", "W37S58", makeIntel(over), ["W37S58"], 1000, "me");
}

describe("buildCandidate — 选点前置否决", () => {
  it("W38S58 实测参数（wallRatio 0.50 + anchorToController 28）⇒ REJECTED", () => {
    const c = build({ wallRatio: 0.5, anchorToController: 28, bestAnchorScore: -12 });
    expect(c.status).toBe("REJECTED");
    expect(c.vetoReason).toMatch(/terrain-walls|anchor-far-ctrl/);
  });

  it("墙占比 0.51 ⇒ 拒（2026-11-08 阈值放宽到 0.5）", () => {
    const c = build({ wallRatio: 0.51, anchorToController: 10, bestAnchorScore: 15 });
    expect(c.status).toBe("REJECTED");
    expect(c.vetoReason).toContain("terrain-walls");
  });

  it("墙占比 0.36 ⇒ 放行（私服 W8N2 实测墙比，旧 0.3 阈值会误杀 H 矿房）", () => {
    const c = build({ wallRatio: 0.36, anchorToController: 10, bestAnchorScore: 15 });
    expect(c.status).toBe("DISCOVERED");
    expect(c.vetoReason).toBeUndefined();
  });

  it("锚点周围可放率 0.8 ⇒ 拒；0.9 ⇒ 放行", () => {
    const bad = build({
      wallRatio: 0.1,
      anchorToController: 10,
      bestAnchorScore: 15,
      anchorPlaceableRatio: 0.8,
    });
    expect(bad.status).toBe("REJECTED");
    expect(bad.vetoReason).toContain("anchor-fit");
    const good = build({
      wallRatio: 0.1,
      anchorToController: 10,
      bestAnchorScore: 15,
      anchorPlaceableRatio: 0.9,
    });
    expect(good.status).toBe("DISCOVERED");
  });

  it("锚点到 controller 26 格 ⇒ 拒（阈值 25）", () => {
    const c = build({ wallRatio: 0.1, anchorToController: 26, bestAnchorScore: 15 });
    expect(c.status).toBe("REJECTED");
    expect(c.vetoReason).toContain("anchor-far-ctrl");
  });

  it("最佳锚点评分为负 ⇒ 拒（地板 0）", () => {
    const c = build({ wallRatio: 0.1, anchorToController: 10, bestAnchorScore: -0.5 });
    expect(c.status).toBe("REJECTED");
    expect(c.vetoReason).toContain("anchor-score");
  });

  it("健康地形（0.1 / 8 / +20）⇒ DISCOVERED", () => {
    const c = build({ wallRatio: 0.1, anchorToController: 8, bestAnchorScore: 20 });
    expect(c.status).toBe("DISCOVERED");
    expect(c.vetoReason).toBeUndefined();
    expect(c.terrain.wallRatio).toBe(0.1);
    expect(c.terrain.anchorToController).toBe(8);
  });

  it("遗留 spawn 距锚点 14 ⇒ 拒（布局被旧资产锚死）", () => {
    const c = build({
      wallRatio: 0.1,
      anchorToController: 10,
      bestAnchorScore: 20,
      leftoverSpawnToAnchor: 14,
    });
    expect(c.status).toBe("REJECTED");
    expect(c.vetoReason).toContain("leftover-spawn-far");
  });

  it("遗留 spawn 距锚点 5 ⇒ 放行（可复用旧资产）", () => {
    const c = build({
      wallRatio: 0.1,
      anchorToController: 10,
      bestAnchorScore: 20,
      leftoverSpawnToAnchor: 5,
    });
    expect(c.status).toBe("DISCOVERED");
  });

  it("未侦察地形（字段缺省）⇒ 不因地形否决（留给侦察后复核）", () => {
    const c = build({});
    expect(c.status).toBe("DISCOVERED");
  });
});

/**
 * terrainGateVetoReason — 发现/重评/执行前复核共用的唯一门控实现。
 * 为什么收敛成一个函数而不只统一数值：三处各写一份内联阈值时，调门槛必须
 * 三处同步——漏一处就是"候选通过、计划一立就被复核取消"的逻辑漂移。
 */
describe("terrainGateVetoReason — 共享门控函数", () => {
  const gates: CandidateGates = CONFIG.expansion.candidateGates;

  it("恰好压线 ⇒ 放行（> 上限 / < 下限 才否决，边界值本身合法）", () => {
    const atBoundaries: TerrainGateInput = {
      wallRatio: gates.maxWallRatio,
      anchorToController: gates.maxAnchorToController,
      bestAnchorScore: gates.minBestAnchorScore,
      leftoverSpawnToAnchor: gates.maxLeftoverSpawnToAnchor,
      anchorPlaceableRatio: gates.minAnchorPlaceableRatio,
    };
    expect(terrainGateVetoReason(gates, atBoundaries)).toBeUndefined();
  });

  it("刚越线 1 个单位 ⇒ 否决，且 vetoReason 带可读数值", () => {
    expect(terrainGateVetoReason(gates, { wallRatio: gates.maxWallRatio + 0.01 })).toBe(
      `terrain-walls=${(gates.maxWallRatio + 0.01).toFixed(2)}`,
    );
    expect(
      terrainGateVetoReason(gates, { anchorToController: gates.maxAnchorToController + 1 }),
    ).toBe(`anchor-far-ctrl=${gates.maxAnchorToController + 1}`);
    expect(terrainGateVetoReason(gates, { bestAnchorScore: gates.minBestAnchorScore - 0.5 })).toBe(
      `anchor-score=${(gates.minBestAnchorScore - 0.5).toFixed(1)}`,
    );
    expect(
      terrainGateVetoReason(gates, { leftoverSpawnToAnchor: gates.maxLeftoverSpawnToAnchor + 1 }),
    ).toBe(`leftover-spawn-far=${gates.maxLeftoverSpawnToAnchor + 1}`);
    expect(
      terrainGateVetoReason(gates, { anchorPlaceableRatio: gates.minAnchorPlaceableRatio - 0.05 }),
    ).toBe(`anchor-fit=${(gates.minAnchorPlaceableRatio - 0.05).toFixed(2)}`);
  });

  it("多项越线 ⇒ first-match-wins（terrain-walls 最先判，顺序即观测契约）", () => {
    const reason = terrainGateVetoReason(gates, {
      wallRatio: gates.maxWallRatio + 0.1,
      anchorToController: gates.maxAnchorToController + 5,
      bestAnchorScore: -1,
    });
    expect(reason).toContain("terrain-walls");
  });

  it("字段缺省（未侦察）⇒ 不否决", () => {
    expect(terrainGateVetoReason(gates, {})).toBeUndefined();
  });

  it("注入自定义 gates 生效（单测可独立于 CONFIG 值覆盖边界场景）", () => {
    const strict: CandidateGates = { ...gates, maxWallRatio: 0.1 };
    expect(terrainGateVetoReason(strict, { wallRatio: 0.36 })).toContain("terrain-walls");
    expect(terrainGateVetoReason(gates, { wallRatio: 0.36 })).toBeUndefined();
  });
});

/** 重评路径（revalidateCandidate）与发现路径必须同判 —— Intel 未刷新的保留候选也按当前规则重判。 */
describe("revalidateCandidate — 与 buildCandidate 共用同一把地形尺", () => {
  it("立项后地形指标补齐且越线的候选，重评时被拒（同值同因）", () => {
    // 先以未侦察地形立项（DISCOVERED），模拟"老计划立项时没有地形指标，侦察补上"的时序。
    const candidate = build({});
    expect(candidate.status).toBe("DISCOVERED");
    candidate.terrain.wallRatio = 0.51;
    revalidateCandidate(candidate, ["W37S58"], [], "me");
    expect(candidate.status).toBe("REJECTED");
    expect(candidate.vetoReason).toContain("terrain-walls");
  });

  it("历史 REJECTED 候选在阈值放宽后重评 ⇒ 退回 DISCOVERED（可重新评分）", () => {
    const candidate = build({ wallRatio: 0.51, anchorToController: 10, bestAnchorScore: 15 });
    expect(candidate.status).toBe("REJECTED");
    candidate.terrain.wallRatio = 0.36;
    revalidateCandidate(candidate, ["W37S58"], [], "me");
    expect(candidate.status).toBe("DISCOVERED");
  });
});
