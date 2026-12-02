/** upgrader 低水位档的真实落位 —— 钉住 demand 门槛与 bodies 档位成本的耦合。
 *
 *  成因：bodies 的 [8W] 档为修占空比加了第二个 CARRY，成本从 950 升到 1000，
 *  而 demand 低水位档的门槛仍是手抄的 950 —— `energyCapacity ≥ 950` 的房被
 *  minCapacity=1000 挡住，实际拿到 [4W,1C,1M]，升速只有设计值一半，
 *  且注释仍写着 8W。此类漂移没有编译错误，只有读数会变，故用测试钉住。 */
import { describe, expect, it } from "vitest";
import { selectBody, bodyCost, BODY_TEMPLATES } from "../../../src/config/bodies";

const works = (parts: string[]) => parts.filter(p => p === "work").length;

describe("upgrader 低水位档 — 门槛必须落在真实档位成本上", () => {
  const tier8w = BODY_TEMPLATES.upgrader?.find(t => works(t.parts) === 8);
  const tier = () => {
    if (!tier8w) throw new Error("upgrader 模板表缺少 8W 档 — 本用例的前提不成立");
    return tier8w;
  };

  it("8W 档存在，且 minCapacity 与其真实成本一致（无手抄漂移）", () => {
    const t = tier();
    expect(t.minCapacity).toBe(bodyCost(t.parts));
  });

  it("容量恰等于 8W 档成本 ⇒ 实际选中 8W（不是掉到 4W）", () => {
    const t = tier();
    const body = selectBody("upgrader", t.minCapacity, { rcl: 7 });
    expect(works(body)).toBe(8);
  });

  it("容量低于 8W 档成本 ⇒ 降档，且降档幅度被显式接受", () => {
    const body = selectBody("upgrader", tier().minCapacity - 1, { rcl: 7 });
    expect(works(body)).toBeLessThan(8);
  });

  it("维持档（1650）仍高于低水位档，两档不会互相吞并", () => {
    expect(works(selectBody("upgrader", 1650, { rcl: 7 }))).toBeGreaterThan(8);
    expect(works(selectBody("upgrader", 1000, { rcl: 7 }))).toBe(8);
  });
});
