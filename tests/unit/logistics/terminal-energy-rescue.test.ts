/** terminal 高储 + storage 低储的优先补水测试。 */
import { beforeEach, describe, expect, it } from "vitest";
import { CONFIG } from "../../../src/config";
import { terminalEnergyRescue } from "../../../src/creeps/engine/actions/industry";
import { distributorRole } from "../../../src/creeps/roles/distributor";
import { haulerRole } from "../../../src/creeps/roles/hauler";
import {
  mockContext,
  mockCreep,
  mockSnapshot,
  mockStructure,
  resetGlobals,
} from "../../support/factories";

describe("terminalEnergyRescue", () => {
  beforeEach(() => {
    resetGlobals();
  });

  function makeAc(
    opts: {
      terminalEnergy?: number;
      storageEnergy?: number;
      used?: number;
      incomingNukes?: any[];
    } = {},
  ) {
    const { terminalEnergy = 122_000, storageEnergy = 24_999, used = 0, incomingNukes } = opts;
    const storage = mockStructure("storage", {
      id: "st",
      energy: storageEnergy,
      capacity: 1_000_000,
    });
    const terminal = mockStructure("terminal", {
      id: "tm",
      energy: terminalEnergy,
      capacity: 300_000,
    });
    const snap = mockSnapshot({ storage, terminal, incomingNukes });
    const creep = mockCreep({ role: "hauler", used, capacity: 300 });
    const ctx = mockContext(snap);
    return {
      ac: { creep, snapshot: snap, assignment: undefined, budget: ctx.budget, ctx },
      terminal,
      storage,
      creep,
      snap,
    };
  }

  it("storage 低于运营地板且 terminal 高于运营目标 → 取刚好补到地板的量", () => {
    const { ac } = makeAc();
    expect(terminalEnergyRescue().resolve!(ac)).toEqual({
      phase: "withdraw",
      source: ac.snapshot.terminal,
      amount: 1,
    });
  });

  it("storage 达到运营地板 → 不触发", () => {
    const { ac } = makeAc({ storageEnergy: CONFIG.market.storageEnergyFloor });
    expect(terminalEnergyRescue().resolve!(ac)).toBeUndefined();
  });

  it("terminal 达到运营目标 → 不触发", () => {
    const { ac } = makeAc({ terminalEnergy: 25_000 });
    expect(terminalEnergyRescue().resolve!(ac)).toBeUndefined();
  });

  it("取能成功后锁定，半载也直存 storage 而不是继续取能", () => {
    const { ac, terminal, storage, creep } = makeAc({ storageEnergy: 20_000 });
    const action = terminalEnergyRescue();
    const target = action.resolve!(ac) as { phase: "withdraw"; source: any; amount: number };
    expect(target.amount).toBe(300);

    action.execute!(ac, target);
    expect(creep.withdraw).toHaveBeenCalledWith(terminal, "energy", 300);
    expect(creep.memory.terminalRescue).toBe(true);

    creep.store.getUsedCapacity.mockReturnValue(300);
    expect(action.resolve!(ac)).toEqual({ phase: "deposit", dest: storage });
    action.execute!(ac, { phase: "deposit", dest: storage });
    expect(creep.transfer).toHaveBeenCalledWith(storage, "energy");
    expect(creep.memory.terminalRescue).toBeUndefined();
  });

  it("nuke 抢救期间不反向抽 terminal", () => {
    const { ac } = makeAc({ incomingNukes: [{ roomName: "W7N4", timeToHit: 1000 }] });
    expect(terminalEnergyRescue().resolve!(ac)).toBeUndefined();
  });

  it("hauler 与 distributor 都接入取能链", () => {
    for (const role of [haulerRole, distributorRole]) {
      const storage = mockStructure("storage", {
        id: `st-${role.name}`,
        energy: 20_000,
        capacity: 1_000_000,
      });
      const terminal = mockStructure("terminal", {
        id: `tm-${role.name}`,
        energy: 122_000,
        capacity: 300_000,
      });
      const snap = mockSnapshot({ storage, terminal, fillTargets: [] });
      const creep = mockCreep({
        name: `${role.name}_1`,
        role: role.name,
        used: 0,
        capacity: 300,
        mode: "acquire",
      });
      role.run(creep, mockContext(snap));
      expect(creep.withdraw).toHaveBeenCalledWith(terminal, "energy", 300);
    }
  });

  it("救援锁定负载在 work 链优先直存 storage", () => {
    for (const role of [haulerRole, distributorRole]) {
      const storage = mockStructure("storage", {
        id: `st-${role.name}`,
        energy: 5_000,
        capacity: 1_000_000,
      });
      const terminal = mockStructure("terminal", {
        id: `tm-${role.name}`,
        energy: 122_000,
        capacity: 300_000,
      });
      const spawn = mockStructure("spawn", { id: `sp-${role.name}`, energy: 0, capacity: 300 });
      const snap = mockSnapshot({ storage, terminal, fillTargets: [spawn] });
      const creep = mockCreep({
        name: `${role.name}_1`,
        role: role.name,
        used: 80,
        capacity: 300,
        mode: "work",
      });
      creep.memory.terminalRescue = true;
      role.run(creep, mockContext(snap));
      expect(creep.transfer).toHaveBeenCalledWith(storage, "energy");
      expect(creep.memory.terminalRescue).toBeUndefined();
    }
  });
});
