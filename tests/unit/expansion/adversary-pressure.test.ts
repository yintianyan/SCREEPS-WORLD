/**
 * BIZ-5 敌对压力派生的判据语义。
 *
 * 钉住三条判据（信号 → 位置 → 时效/置信度）各自独立成立的必要性，以及
 * playerIntelEntryToRecord 适配层的保守语义：只有敌对信号才构成证据，
 * 中立活动观测不产生情报置信度（否则"只是被看见过的邻居"会在战争授权链上
 * 无中生有地解锁进攻放行）。
 *
 * 距离口径：roomLinearDistance 的内部坐标约定 W0→-1（同 intel.parseRoomName），
 * W7N4=(-8,-5)、W8N4=(-9,-5)、W7N5=(-8,-6)、W3N3=(-4,-4)。
 */
import { describe, expect, it } from "vitest";
import {
  ADVERSARY_ROOM_DISTANCE,
  ADVERSARY_THREAT_INDEX,
  deriveAdversaryPressure,
} from "../../../src/domain/expansion/adversary-pressure";
import {
  playerIntelEntryToRecord,
  toPlayerIntelSummary,
  isTrackablePlayerOwner,
} from "../../../src/domain/defense/player-intel";
import type { PlayerIntelEntry } from "../../../src/domain/intel";
import type { PlayerIntelRecord } from "../../../src/domain/defense/player-intel";

const TICK = 1_000_000;

/** 构造一条 PlayerIntelRecord（只填判据相关字段，其余取中性默认）。 */
function record(overrides: Partial<PlayerIntelRecord>): PlayerIntelRecord {
  return {
    username: "Rival",
    evidence: [],
    hasConflict: false,
    aggregatedConfidence: "MEDIUM",
    threatIndex: 0,
    blacklist: false,
    lastActiveRoom: "W8N4",
    lastUpdated: TICK - 100,
    ...overrides,
  };
}

/** 构造一条 PlayerIntelEntry（intelligence 玩家域的真实形态）。 */
function entry(overrides: Partial<PlayerIntelEntry>): PlayerIntelEntry {
  return {
    owner: "Rival",
    lastSeenAt: TICK - 100,
    lastHostileAt: 0,
    rooms: { W8N4: TICK - 100 },
    ...overrides,
  };
}

describe("deriveAdversaryPressure：三重判据", () => {
  it("blacklist=true 且最后活动房邻近 → 命中，signal 记 blacklist", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, aggregatedConfidence: "HIGH" })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(true);
    expect(r.evidence?.signal).toBe("blacklist");
    expect(r.evidence?.username).toBe("Rival");
  });

  it("threatIndex 达到阈值且邻近 → 命中，signal 记 threatIndex 判据", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ threatIndex: ADVERSARY_THREAT_INDEX })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(true);
    expect(r.evidence?.signal).toBe(`threatIndex>=${ADVERSARY_THREAT_INDEX}`);
  });

  it("hasConflict=true 且邻近 → 命中，signal 记 conflict", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ hasConflict: true })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(true);
    expect(r.evidence?.signal).toBe("conflict");
  });

  it("最后活动房距离 >2（远方的黑名单）→ 不算敌对压力", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      // W3N3 与 W7N4 的内部坐标差 dx=4 → 距离 4 > 2。
      playerRecords: [record({ blacklist: true, lastActiveRoom: "W3N3" })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
    expect(r.evidence).toBeNull();
  });

  it("记录已 EXPIRED（lastUpdated 超 10000 tick）→ 不算，即使信号与距离都成立", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, lastUpdated: TICK - 10_001 })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
  });

  it("聚合置信度 UNKNOWN（无情报）→ 不算", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, aggregatedConfidence: "UNKNOWN" })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
  });

  it("无敌对信号（blacklist/conflict 均否、threatIndex 低于阈值）→ 不算", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ threatIndex: ADVERSARY_THREAT_INDEX - 1 })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
  });

  it("无 lastActiveRoom（位置未知）→ 不算：敌意无法定位就不是扩张侧压力", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, lastActiveRoom: undefined })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
  });

  it("无自有房 → 恒 false（邻近判据无从成立）", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: [],
      playerRecords: [record({ blacklist: true })],
      tick: TICK,
    });
    expect(r.hasAdversaryPressure).toBe(false);
    expect(r.evidence).toBeNull();
  });

  it("myUsername 命中同名档案 → 排除（玩家 ≠ 己方：档案污染不构成战略压力）", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      // 即使信号与置信度全顶格，己方同名档案也不算敌对。
      playerRecords: [
        record({ username: "Me", blacklist: true, aggregatedConfidence: "CONFIRMED" }),
      ],
      tick: TICK,
      myUsername: "Me",
    });
    expect(r.hasAdversaryPressure).toBe(false);
    expect(r.evidence).toBeNull();
  });

  it("myUsername 只排除同名档案，不影响其他玩家的正常判定", () => {
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [
        // 己方档案若不排除会以 blacklist 命中且置信度更高——排除后轮到 Rival 胜出。
        record({ username: "Me", blacklist: true, aggregatedConfidence: "CONFIRMED" }),
        record({ username: "Rival", threatIndex: ADVERSARY_THREAT_INDEX }),
      ],
      tick: TICK,
      myUsername: "Me",
    });
    expect(r.hasAdversaryPressure).toBe(true);
    expect(r.evidence?.username).toBe("Rival");
  });

  it("多条命中取聚合置信度数值最高者，而非先出现者", () => {
    const weakerFirst = record({
      username: "Weaker",
      threatIndex: ADVERSARY_THREAT_INDEX,
      aggregatedConfidence: "MEDIUM",
    });
    const stronger = record({
      username: "Stronger",
      blacklist: true,
      aggregatedConfidence: "CONFIRMED",
    });
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [weakerFirst, stronger],
      tick: TICK,
    });
    expect(r.evidence?.username).toBe("Stronger");
  });

  it("置信度平手取最近更新者（敌情以新为准）", () => {
    const older = record({
      username: "Older",
      threatIndex: ADVERSARY_THREAT_INDEX,
      aggregatedConfidence: "HIGH",
      lastUpdated: TICK - 500,
    });
    const newer = record({
      username: "Newer",
      threatIndex: ADVERSARY_THREAT_INDEX,
      aggregatedConfidence: "HIGH",
      lastUpdated: TICK - 10,
    });
    const r = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [older, newer],
      tick: TICK,
    });
    expect(r.evidence?.username).toBe("Newer");
    expect(r.evidence?.observedAt).toBe(TICK - 10);
  });

  it("STALE 记录命中但 degraded 记录降级原因；FRESH 不带 degraded", () => {
    const stale = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, lastUpdated: TICK - 5000 })],
      tick: TICK,
    });
    expect(stale.evidence?.degraded).toBe("freshness=STALE");

    const fresh = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [record({ blacklist: true, lastUpdated: TICK - 100 })],
      tick: TICK,
    });
    expect(fresh.evidence?.degraded).toBeUndefined();
  });

  it("邻近距离上限可由 maxRoomDistance 覆盖（默认 ADVERSARY_ROOM_DISTANCE=2）", () => {
    expect(ADVERSARY_ROOM_DISTANCE).toBe(2);
    // 距离 3（W4N4 与 W7N4 差 dx=3）：默认判不过；上限放宽到 3 判过。
    const base = record({ blacklist: true, lastActiveRoom: "W4N4" });
    const tight = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [base],
      tick: TICK,
    });
    expect(tight.hasAdversaryPressure).toBe(false);
    const loose = deriveAdversaryPressure({
      ownedRooms: ["W7N4"],
      playerRecords: [base],
      tick: TICK,
      maxRoomDistance: 3,
    });
    expect(loose.hasAdversaryPressure).toBe(true);
  });
});

describe("playerIntelEntryToRecord：Entry → Record 的保守适配", () => {
  it("新鲜敌对信号 → threatIndex 越过扩张侧阈值、置信度非 UNKNOWN", () => {
    const r = playerIntelEntryToRecord(entry({ lastHostileAt: TICK - 100 }), TICK);
    expect(r.threatIndex).toBeGreaterThanOrEqual(ADVERSARY_THREAT_INDEX);
    expect(r.aggregatedConfidence).not.toBe("UNKNOWN");
    expect(r.blacklist).toBe(false);
    expect(r.hasConflict).toBe(false);
  });

  it("lastActiveRoom 取 rooms 中最近观测的房；lastUpdated 回填 Entry 时间轴", () => {
    const r = playerIntelEntryToRecord(
      entry({
        rooms: { W8N4: TICK - 900, W7N5: TICK - 10 },
        lastSeenAt: TICK - 10,
        lastHostileAt: TICK - 100,
      }),
      TICK,
    );
    expect(r.lastActiveRoom).toBe("W7N5");
    expect(r.lastUpdated).toBe(TICK - 10);
  });

  it("无敌对信号（只是被看见过的邻居）→ 置信度 UNKNOWN、threatIndex 0", () => {
    const r = playerIntelEntryToRecord(entry({ lastHostileAt: 0, lastSeenAt: TICK - 50 }), TICK);
    expect(r.aggregatedConfidence).toBe("UNKNOWN");
    expect(r.threatIndex).toBe(0);
    expect(r.evidence).toHaveLength(0);
  });

  it("过期敌对信号（>10000 tick）→ 经聚合管线 decay 归 UNKNOWN、threatIndex 0", () => {
    const r = playerIntelEntryToRecord(entry({ lastHostileAt: TICK - 10_500 }), TICK);
    expect(r.aggregatedConfidence).toBe("UNKNOWN");
    expect(r.threatIndex).toBe(0);
  });

  it("陈旧敌对信号（2000-10000 tick）→ 降级但仍有参考（confidence=LOW）", () => {
    const r = playerIntelEntryToRecord(entry({ lastHostileAt: TICK - 5000 }), TICK);
    // COMBAT_LOG FACT HIGH 降两级 → LOW（0.3），仍非 UNKNOWN：扩张侧判据
    // 允许它命中但 evidence 会带 degraded=freshness=STALE。
    expect(r.aggregatedConfidence).toBe("LOW");
    expect(r.threatIndex).toBeGreaterThanOrEqual(ADVERSARY_THREAT_INDEX);
  });

  it(" rooms 为空 → lastActiveRoom 缺失（扩张侧位置判据自然不成立）", () => {
    const r = playerIntelEntryToRecord(entry({ rooms: {}, lastHostileAt: TICK - 100 }), TICK);
    expect(r.lastActiveRoom).toBeUndefined();
  });
});

describe("Summary 投影与 owner 判定", () => {
  it("toPlayerIntelSummary 只投影字段子集", () => {
    const s = toPlayerIntelSummary(record({ threatIndex: 77, blacklist: true }));
    expect(s).toEqual({
      username: "Rival",
      threatIndex: 77,
      blacklist: true,
      lastActiveRoom: "W8N4",
      nemesisDistance: undefined,
    });
  });

  it("isTrackablePlayerOwner 排除 unknown / Invader / Source Keeper", () => {
    expect(isTrackablePlayerOwner("SomePlayer")).toBe(true);
    expect(isTrackablePlayerOwner("unknown")).toBe(false);
    expect(isTrackablePlayerOwner("Invader")).toBe(false);
    expect(isTrackablePlayerOwner("Source Keeper")).toBe(false);
  });
});
