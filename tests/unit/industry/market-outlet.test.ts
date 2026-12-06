/** Phase C：市场买盘出口判定（yes/no/unknown）。 */
import { describe, expect, it } from "vitest";
import {
  collectBuyOrderResources,
  marketOutletState,
  type MarketOrderCacheView,
} from "../../../src/domain/industry/market-outlet";

function cache(
  orders: Record<string, { id: string; price: number; amount: number; roomName: string }[]>,
  tick = 1000,
): MarketOrderCacheView {
  return { tick, orders };
}

describe("marketOutletState", () => {
  it("缓存缺失/过期 → unknown（判不了不拦）", () => {
    expect(marketOutletState("H", undefined, 1000, 250)).toBe("unknown");
    expect(marketOutletState("H", cache({}, 1000), 1300, 250)).toBe("unknown");
  });

  it("缓存新鲜但无买单 → no", () => {
    expect(marketOutletState("H", cache({}), 1000, 250)).toBe("no");
    expect(marketOutletState("H", cache({ "buy/H": [] }), 1000, 250)).toBe("no");
  });

  it("存在数量 > 0 的买单 → yes", () => {
    const view = cache({
      "buy/H": [{ id: "o1", price: 10, amount: 100, roomName: "W1N1" }],
    });
    expect(marketOutletState("H", view, 1000, 250)).toBe("yes");
  });

  it("买单数量为 0 → no", () => {
    const view = cache({
      "buy/H": [{ id: "o1", price: 10, amount: 0, roomName: "W1N1" }],
    });
    expect(marketOutletState("H", view, 1000, 250)).toBe("no");
  });
});

describe("collectBuyOrderResources", () => {
  it("只收买盘且数量 > 0 的资源", () => {
    const view = cache({
      "buy/H": [{ id: "h", price: 10, amount: 100, roomName: "W1N1" }],
      "buy/O": [{ id: "o", price: 10, amount: 0, roomName: "W1N1" }],
      "sell/U": [{ id: "u", price: 10, amount: 100, roomName: "W1N1" }],
    });
    expect([...collectBuyOrderResources(view, 1000, 250)]).toEqual(["H"]);
  });

  it("缓存缺失/过期 → 空集合", () => {
    expect([...collectBuyOrderResources(undefined, 1000, 250)]).toEqual([]);
    expect([...collectBuyOrderResources(cache({}, 1000), 1300, 250)]).toEqual([]);
  });
});

describe("collectBuyOrderResources — 同拍记忆", () => {
  it("同一份缓存同一拍返回同一个集合；换拍或换缓存重算", () => {
    const cache = {
      tick: 100,
      orders: {
        "buy/OH": [{ id: "1", price: 10, amount: 100 }],
        "buy/X": [{ id: "2", price: 1, amount: 0 }],
        "sell/Z": [{ id: "3", price: 1, amount: 5 }],
      },
    };
    const first = collectBuyOrderResources(cache, 110, 1000);
    expect([...first]).toEqual(["OH"]);
    expect(collectBuyOrderResources(cache, 110, 1000)).toBe(first);
    expect(collectBuyOrderResources(cache, 111, 1000)).not.toBe(first);
    const other = collectBuyOrderResources({ tick: 100, orders: {} }, 111, 1000);
    expect(other.size).toBe(0);
    // 换回原缓存原拍仍然正确（记忆只留最近一笔，重算结果一致）
    expect([...collectBuyOrderResources(cache, 111, 1000)]).toEqual(["OH"]);
  });
});
