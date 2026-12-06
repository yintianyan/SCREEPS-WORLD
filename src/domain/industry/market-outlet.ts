/**
 * 市场买盘出口判定（Phase C）。
 *
 * 用于停止阀：只有「缓存新鲜且确实存在数量 > 0 的买单」才算可判定的出口。
 * 缓存缺失或过期 → unknown（判不了 ≠ 该拦），保持旧行为，避免把首次运行/
 * global reset 的行情空窗误读成「没有买盘」而停掉整条生产线。
 */
import type { MarketOrderSummary } from "./terminal-policy";

/** globalCache.marketOrderCache 的只读视图。 */
export interface MarketOrderCacheView {
  tick: number;
  orders: Record<string, readonly MarketOrderSummary[]>;
}

/** 买盘出口状态：yes=存在真实买单；no=缓存新鲜但无买单；unknown=判不了。 */
export type MarketOutletState = "yes" | "no" | "unknown";

const EMPTY_RESOURCE_SET: ReadonlySet<string> = new Set<string>();

/** 单资源买盘判定。纯函数。 */
export function marketOutletState(
  resource: string,
  cache: MarketOrderCacheView | undefined,
  currentTick: number,
  maxAge: number,
): MarketOutletState {
  if (!cache || currentTick - cache.tick > maxAge) return "unknown";
  const orders = cache.orders[`buy/${resource}`] ?? [];
  return orders.some(order => order.amount > 0) ? "yes" : "no";
}

/**
 * 上一笔调用的记忆：同一份订单缓存、同一拍再问，直接给同一个集合。
 * terminal 出口车道的 resolve 每只 distributor 每拍都会走一遍，而输入在同一拍内不会变；
 * 官服抽样实测这一步每次约 0.1 CPU。记忆只认「缓存对象同一 + 拍相同」，结果与重算逐字相同。
 */
let buyOrderMemo:
  | {
      cache: MarketOrderCacheView;
      tick: number;
      maxAge: number;
      result: ReadonlySet<string>;
    }
  | undefined;

/** 缓存新鲜时提取所有有买盘的资源；过期/缺失返回空集合。纯函数。 */
export function collectBuyOrderResources(
  cache: MarketOrderCacheView | undefined,
  currentTick: number,
  maxAge: number,
): ReadonlySet<string> {
  if (!cache || currentTick - cache.tick > maxAge) return EMPTY_RESOURCE_SET;
  if (
    buyOrderMemo &&
    buyOrderMemo.cache === cache &&
    buyOrderMemo.tick === currentTick &&
    buyOrderMemo.maxAge === maxAge
  ) {
    return buyOrderMemo.result;
  }
  const resources = new Set<string>();
  for (const [key, orders] of Object.entries(cache.orders)) {
    if (!key.startsWith("buy/")) continue;
    if (!orders.some(order => order.amount > 0)) continue;
    resources.add(key.slice("buy/".length));
  }
  buyOrderMemo = { cache, tick: currentTick, maxAge, result: resources };
  return resources;
}
