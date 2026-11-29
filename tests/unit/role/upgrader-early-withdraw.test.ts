/** RCL<4 早期房允许 upgrader 从 source container 取能（mature 房不变）；
 *  选择器必须散布（能量-距离+名字哈希）— 纯最满会让全部直采 upgrader 涌向同一 container
 *  （W5N8 实测 4 只围 source 1、source 2 满仓闲置）。 */
import { describe, expect, it, beforeEach } from "vitest";
import { resetGlobals, registerObject } from "../../support/factories";
import { withdrawRichestContainerEarly } from "../../../src/creeps/engine/actions/withdraw";
import { getSource } from "../../../src/creeps/support/targeting";

function makeAc(rcl: number, energies: number[], creepName = "upgrader-W5N8-1", dist = 5): any {
  const containers = energies.map((e, i) => ({
    id: `c${i}`,
    store: { getUsedCapacity: () => e },
    pos: { getRangeTo: () => dist },
  }));
  const creep = {
    name: creepName,
    pos: { getRangeTo: () => dist },
  };
  return { snapshot: { rcl, containers }, creep } as any;
}

describe("withdrawRichestContainerEarly — RCL<4 兜底", () => {
  it("RCL2 + 有能量的 source container ⇒ 取最满那只（等距时）", () => {
    const ac = makeAc(2, [500, 1800]);
    const best = withdrawRichestContainerEarly().resolve!(ac);
    expect(best?.id).toBe("c1");
  });

  it("RCL4+ ⇒ 不生效（保持不抢物流源）", () => {
    const ac = makeAc(4, [1800]);
    expect(withdrawRichestContainerEarly().resolve!(ac)).toBeUndefined();
  });

  it("RCL2 + 容器全空 ⇒ 返回 undefined", () => {
    const ac = makeAc(2, [0, 0]);
    expect(withdrawRichestContainerEarly().resolve!(ac)).toBeUndefined();
  });

  it("距离破平局：近的低量容器压过远的高量容器（score=能量−距离×10）", () => {
    // c0=1000 距 20 → score 800；c1=900 距 1 → score 890 ⇒ 近者胜
    const containers = [
      { id: "c0", store: { getUsedCapacity: () => 1000 }, pos: { getRangeTo: () => 20 } },
      { id: "c1", store: { getUsedCapacity: () => 900 }, pos: { getRangeTo: () => 1 } },
    ];
    const ac = {
      snapshot: { rcl: 2, containers },
      creep: { name: "u", pos: { getRangeTo: (c: { id: string }) => (c.id === "c0" ? 20 : 1) } },
    } as any;
    expect(withdrawRichestContainerEarly().resolve!(ac)?.id).toBe("c1");
  });

  it("名字哈希散布：同能量同距离时不同名 creep 稳定选不同容器", () => {
    const ids = ["u-aaa", "u-bbb", "u-ccc", "u-ddd", "u-eee", "u-fff", "u-ggg", "u-hhh"];
    const picks = new Set(
      ids.map(name => {
        const ac = makeAc(2, [1000, 1000], name, 5);
        return withdrawRichestContainerEarly().resolve!(ac)?.id;
      }),
    );
    expect(picks.size).toBeGreaterThan(1);
  });
});

/** getSource 对直采者读 bindOccupancy：同绑一侧的 upgrader 会被拥挤迁移推到空 source。 */
describe("getSource — bindOccupancy 直采互见", () => {
  beforeEach(() => {
    resetGlobals();
    registerObject("s1", { id: "s1" });
    registerObject("s2", { id: "s2" });
  });

  function makeSnapshot(bindCounts: [string, number][]): any {
    const occ = new Map<string, number>(bindCounts);
    return {
      sources: [{ id: "s1" }, { id: "s2" }],
      bindOccupancy: occ,
      sourceOccupancy: new Map<string, number>(),
    } as any;
  }

  function makeCreep(sourceId?: string): any {
    return { name: "upgrader-W5N8-2-x", memory: { role: "upgrader", sourceId }, pos: {} };
  }

  it("4 只同绑 s1（bindOccupancy s1=3/s2=0）⇒ 第 4 只迁移到 s2", () => {
    const snapshot = makeSnapshot([
      ["s1", 3],
      ["s2", 0],
    ]);
    const src = getSource(makeCreep("s1"), snapshot);
    expect(src?.id).toBe("s2");
  });

  it("bindOccupancy 缺失（旧快照）⇒ 回退 sourceOccupancy，行为不变", () => {
    const snapshot: any = {
      sources: [{ id: "s1" }, { id: "s2" }],
      sourceOccupancy: new Map<string, number>([
        ["s1", 1],
        ["s2", 0],
      ]),
    };
    const src = getSource(makeCreep("s1"), snapshot);
    // s1 占用 1 = fairShare(ceil(1/2)=1)，不迁移
    expect(src?.id).toBe("s1");
  });

  it("采矿角色（harvester）读 sourceOccupancy 而非 bindOccupancy", () => {
    const snapshot: any = {
      sources: [{ id: "s1" }, { id: "s2" }],
      bindOccupancy: new Map<string, number>([
        ["s1", 0],
        ["s2", 0],
      ]),
      sourceOccupancy: new Map<string, number>([
        ["s1", 3],
        ["s2", 0],
      ]),
    };
    const creep: any = { name: "h-1", memory: { role: "harvester", sourceId: "s1" }, pos: {} };
    expect(getSource(creep, snapshot)?.id).toBe("s2");
  });
});
