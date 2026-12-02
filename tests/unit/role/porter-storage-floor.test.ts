/** porter 取能水位表 — 单向律下 storage 唯一长途读侧的库存保护。
 *
 *  成因：cc 供能职责从 distributor 划转到 porter 时，upgrader 的 storage 直读
 *  与它的取能水位表一起被摘掉，但水位表没随职责迁到 porter —— porter 只判
 *  storage>0，而 upgrader 门禁只要 cc/link 有能就放行（porter 保证 cc 恒有能），
 *  于是「低于地板停抽」这道保护净消失。本文件钉住迁移后的四道闸。 */
import { describe, expect, it } from "vitest";
import { porterStorageLimit } from "../../../src/creeps/roles/porter";
import { CONFIG } from "../../../src/config";

const W = CONFIG.economy.waterlines;
const U = CONFIG.economy.upgrade;
const CARRY_FREE = 500;

/** 默认放行态：升级车道开、无降级风险、无流失。 */
function limit(
  storageEnergy: number,
  opts: {
    upgradeActive?: boolean;
    downgradeRisk?: boolean;
    prev?: number;
    carryFree?: number;
  } = {},
): number {
  return porterStorageLimit(
    storageEnergy,
    opts.upgradeActive ?? true,
    opts.downgradeRisk ?? false,
    opts.prev,
    opts.carryFree ?? CARRY_FREE,
  );
}

describe("porterStorageLimit — 硬地板", () => {
  it("storage 低于 upgradeEnergyFloorStorage ⇒ 0（不抽）", () => {
    expect(limit(W.upgradeEnergyFloorStorage - 1)).toBe(0);
  });

  it("storage 恰在地板上 ⇒ 放行（边界含等号）", () => {
    expect(limit(W.upgradeEnergyFloorStorage)).toBeGreaterThan(0);
  });

  it("storage 为 0 ⇒ 0", () => {
    expect(limit(0)).toBe(0);
  });
});

describe("porterStorageLimit — 升级车道闩锁", () => {
  it("upgradeActive=false 且无降级风险 ⇒ 0（低储回血期不抽）", () => {
    expect(limit(W.sustainedStorage * 3, { upgradeActive: false })).toBe(0);
  });

  it("upgradeActive=false 但有降级风险 ⇒ 放行（保级优先）", () => {
    expect(
      limit(W.sustainedStorage * 3, { upgradeActive: false, downgradeRisk: true }),
    ).toBeGreaterThan(0);
  });

  it("upgradeActive 缺键（undefined）不当作 false —— 缺键三歧义不能读成关闸", () => {
    expect(limit(W.sustainedStorage * 3, { upgradeActive: undefined })).toBeGreaterThan(0);
  });
});

describe("porterStorageLimit — 流失闸（双门槛，边界严格）", () => {
  const lowWater = W.sustainedStorage * 2 - 1;

  it("低水位 + 流失 > drainRateLimit ⇒ 0", () => {
    expect(limit(lowWater, { prev: lowWater + U.drainRateLimit + 1 })).toBe(0);
  });

  it("流失恰等于 drainRateLimit ⇒ 不触发（严格大于）", () => {
    expect(limit(lowWater, { prev: lowWater + U.drainRateLimit })).toBeGreaterThan(0);
  });

  it("storage 恰等于 sustainedStorage*2 ⇒ 不算低水位，不触发", () => {
    const at = W.sustainedStorage * 2;
    expect(limit(at, { prev: at + U.drainRateLimit + 100 })).toBeGreaterThan(0);
  });

  it("高水位时流失不触发（只保低水位）", () => {
    const high = W.sprintStorage;
    expect(limit(high, { prev: high + 10000 })).toBe(CARRY_FREE);
  });

  it("prev 缺失 ⇒ 流失按 0，不产生假流失", () => {
    expect(limit(lowWater, { prev: undefined })).toBeGreaterThan(0);
  });

  it("降级风险豁免流失闸", () => {
    expect(limit(lowWater, { prev: lowWater + 10000, downgradeRisk: true })).toBeGreaterThan(0);
  });

  it("storage 在涨（prev < cur）⇒ 流失为负，不触发", () => {
    expect(limit(lowWater, { prev: lowWater - 500 })).toBeGreaterThan(0);
  });
});

describe("porterStorageLimit — 分档额度", () => {
  it("≥ sprintStorage ⇒ 按背包空余取满", () => {
    expect(limit(W.sprintStorage, { carryFree: 800 })).toBe(800);
  });

  it("≥ sustainedStorage 且 < sprintStorage ⇒ perTickWithdrawLimit", () => {
    expect(limit(W.sustainedStorage)).toBe(U.perTickWithdrawLimit);
  });

  it("地板以上但 < sustainedStorage ⇒ lowWaterWithdrawLimit（涓流）", () => {
    expect(limit(W.upgradeEnergyFloorStorage)).toBe(U.lowWaterWithdrawLimit);
  });

  it("低水位档额度严格小于常规档（库存薄时更紧）", () => {
    expect(U.lowWaterWithdrawLimit).toBeLessThan(U.perTickWithdrawLimit);
  });
});
