/** porter 供能站车道 — 职责划转：controller container 供能从 distributor
 *  （短途身体跑长途）划归 porter 粮道员（storage→station 单向读侧专岗）。
 *  投放相阈值门控 + 取料相 storage 水位表。 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  fillStation,
  withdrawStorageForStation,
  STATION_RESTOCK_THRESHOLD,
} from "../../../src/creeps/roles/porter";
import { resetGlobals } from "../../support/factories";

function makeAc(opts: {
  carry: number;
  minerals?: number;
  ccFree?: number;
  storageEnergy?: number;
  upgradeActive?: boolean;
}): any {
  const cc =
    opts.ccFree === undefined
      ? undefined
      : {
          id: "cc1",
          store: {
            getFreeCapacity: () => opts.ccFree,
            getUsedCapacity: () => 2000 - (opts.ccFree ?? 0),
          },
          pos: { x: 6, y: 37 },
        };
  const storage =
    opts.storageEnergy === undefined
      ? undefined
      : { id: "st1", store: { getUsedCapacity: () => opts.storageEnergy } };
  return {
    creep: {
      memory: {} as any,
      store: {
        getUsedCapacity: (r?: string) => (r === "energy" ? opts.carry : (opts.minerals ?? 0)),
        getFreeCapacity: () => 1000 - opts.carry,
      },
    },
    snapshot: {
      roomName: "W7N4",
      controllerContainer: cc,
      storage,
      controller: undefined,
      links: [],
    },
  };
}

beforeEach(() => {
  resetGlobals();
});

describe("fillStation — 投放相", () => {
  const act = fillStation();

  it("携能 + station 有空位 ⇒ 返回 station", () => {
    const ac = makeAc({ carry: 500, ccFree: STATION_RESTOCK_THRESHOLD });
    expect(act.resolve!(ac)?.id).toBe("cc1");
  });

  it("station 已满（free=0）⇒ undefined", () => {
    const ac = makeAc({ carry: 500, ccFree: 0 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("空载 ⇒ undefined（不抢取料相）", () => {
    const ac = makeAc({ carry: 0, ccFree: 2000 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("携矿物无能量 ⇒ undefined（防静默失败冻结）", () => {
    const ac = makeAc({ carry: 0, minerals: 500, ccFree: 2000 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("无 station ⇒ undefined", () => {
    const ac = makeAc({ carry: 500 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("投放相不设缺口下限 —— 常驻岗位保站满，任意空位即送", () => {
    const ac = makeAc({ carry: 500, ccFree: 1 });
    expect(act.resolve!(ac)?.id).toBe("cc1");
  });
});

describe("withdrawStorageForStation — 取料相", () => {
  const act = withdrawStorageForStation();

  it("station 缺口 ≥ 阈值 + storage 有能 + 闸开 ⇒ 取能", () => {
    const ac = makeAc({ carry: 0, ccFree: STATION_RESTOCK_THRESHOLD, storageEnergy: 30000 });
    expect(act.resolve!(ac)?.storage?.id).toBe("st1");
  });

  it("station 缺口 < 阈值 ⇒ undefined（不值得跑一趟）", () => {
    const ac = makeAc({
      carry: 0,
      ccFree: STATION_RESTOCK_THRESHOLD - 1,
      storageEnergy: 30000,
    });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("背包已满 ⇒ undefined", () => {
    const ac = makeAc({ carry: 1000, ccFree: 2000, storageEnergy: 30000 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("无 storage ⇒ undefined", () => {
    const ac = makeAc({ carry: 0, ccFree: 2000 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("storage 低于硬地板 ⇒ undefined（水位表拒绝，放行后续候选）", () => {
    const ac = makeAc({ carry: 0, ccFree: 2000, storageEnergy: 500 });
    expect(act.resolve!(ac)).toBeUndefined();
  });

  it("升级车道关闸 ⇒ undefined（低储回血期不抽 storage）", () => {
    const ac = makeAc({ carry: 0, ccFree: 2000, storageEnergy: 30000 });
    (globalThis as any).Memory.rooms.W7N4.upgradeActive = false;
    expect(act.resolve!(ac)).toBeUndefined();
    (globalThis as any).Memory.rooms.W7N4.upgradeActive = true;
  });

  it("取能量受水位表额度约束，不是无上限搬空", () => {
    const ac = makeAc({ carry: 0, ccFree: 2000, storageEnergy: 12000 });
    const target = act.resolve!(ac);
    expect(target?.limit).toBeGreaterThan(0);
    expect(target?.limit).toBeLessThanOrEqual(500);
  });
});
