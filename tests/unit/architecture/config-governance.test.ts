/**
 * 配置治理审计 —— 配置化重构的「治理防回流」闸：受治理的策略参数必须引用 CONFIG，
 * 允许的例外必须在本文件集中登记理由；检查配置字段被实际消费、清理幽灵配置。
 *
 * 三道闸，全部基于 src/ 全文本静态扫描（与 compliance.test.ts 同一 fs 模式）：
 *  1. 幽灵配置审计 —— CONFIG 每个叶子字段必须能在 src/ 找到消费证据
 *     （精确叶子引用或父对象整体引用）；零消费者的"幽灵配置"必须登记在
 *     GHOST_CONFIG_EXCEPTIONS（例外表即集中登记册，每项附理由），否则测试红。
 *     防"参数存在于 CONFIG 但无生产消费者"的假配置化继续增长。
 *  2. DEFAULT_* 投影审计 —— 域默认对象禁止再以对象字面量保存生产值副本；
 *     尚未迁移的存量必须登记在 DEFAULT_LITERAL_EXCEPTIONS（待迁移批次）。
 *  3. 命名约束 —— CONFIG 叶子键禁止无语义裸名。
 *
 * 消费判定规则：叶子 P 被消费 ⇔ 文本含
 *   - 精确引用：`CONFIG.<P>`（后随非词字符，允许 `.toFixed()` 等方法调用）；
 *   - 祖先对象整体引用：`CONFIG.<任一祖先路径>`（后随非词非点字符 —— 解构/传参/展开）。
 * 边界正则保证长路径不误证短路径被读（CONFIG.logistics.routeCacheTtl 的存在
 * 不证明 promoteAfterTicks 被消费）。
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { CONFIG } from "../../../src/config";

const NL = String.fromCharCode(10);
const SRC = resolve(__dirname, "../../../src");
const TESTS = resolve(__dirname, "../../..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** 剥注释后的源文本（compliance.test.ts 同款过滤：行注释/块注释行）。 */
function codeText(src: string): string {
  return src
    .split(NL)
    .filter(l => {
      const t = l.trim();
      return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
    })
    .join(NL);
}

const ALL_SRC_FILES = walk(SRC);
/** src/config/ 是配置定义处，自身不算消费者。 */
const CONSUMER_FILES = ALL_SRC_FILES.filter(f => relative(SRC, f).split("/")[0] !== "config");
/** tests/ 也纳入消费证据 —— 治理登记表的测试校验（如 memory.ttl）依赖它。 */
const ALL_TEXTS = new Map<string, string>(
  [...ALL_SRC_FILES, ...walk(TESTS).map(f => join(f))].map(f => [
    f,
    codeText(readFileSync(f, "utf8")),
  ]),
);

/** CONFIG 树叶子枚举：返回点路径数组。数组视为单叶子；函数值跳过。 */
function configLeafPaths(node: object, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "function") continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      out.push(...configLeafPaths(value, path));
    } else {
      out.push(path);
    }
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 精确叶子引用：`CONFIG.a.b.c` 且后随非词字符（防匹配更长标识符）。 */
function hasExactLeafRef(text: string, path: string): boolean {
  return new RegExp(`CONFIG\\.${escapeRegex(path)}(?![\\w])`).test(text);
}

/** 父对象整体引用：`CONFIG.a.b` 后随非词非点字符（整体传参/解构/展开）。 */
function hasParentRef(text: string, path: string): boolean {
  return new RegExp(`CONFIG\\.${escapeRegex(path)}(?![\\w.])`).test(text);
}

function isLeafConsumed(path: string): boolean {
  // 全部祖先路径（边界严格）：`CONFIG.expansion.risk` 整体传参消费其下 weights.*；
  // 边界 (?![\w.]) 保证 `CONFIG.logistics.routeCacheTtl` 不会误证 promoteAfterTicks 被读。
  const ancestors: string[] = [];
  let seg = path;
  for (;;) {
    const dot = seg.lastIndexOf(".");
    if (dot <= 0) break;
    seg = seg.slice(0, dot);
    ancestors.push(seg);
  }
  for (const text of ALL_TEXTS.values()) {
    if (hasExactLeafRef(text, path)) return true;
    for (const anc of ancestors) {
      if (hasParentRef(text, anc)) return true;
    }
  }
  return false;
}

/**
 * 幽灵配置例外表 —— 每项必须给出理由：允许例外须有集中登记的理由。
 * 新增例外 = 新增治理债务；移除例外 = 对应项已接线或已删除。
 * 盘点确认的 7 个幽灵键已于 2026-12-14 全部处置完毕（接线或删除），本表当前为空：
 * ring 行接环容量推导、skipReasons 行接轮换窗口、maxActive 接配额校验；
 * eventDetectionInterval / promoteAfterTicks / buildEnergySurplus / squadBase / squadPerTower
 * 已删除（幻影登记、未上线策略、退役影子配置）。
 */
const GHOST_CONFIG_EXCEPTIONS: Readonly<Record<string, string>> = {};

/**
 * DEFAULT_* 对象字面量例外表 —— 尚未迁移到 CONFIG 的存量域默认对象。
 * 迁移完成后从表中移除；新增对象字面量 DEFAULT_* 会直接红。
 * remote 的 operation-budget/remote-value 两文件曾因零生产消费者暂缓迁移，
 * 后随 RemoteOpportunity 管线整体退役（9 个 remote 文件 + remote-mining-op 一并删除）。
 */
const DEFAULT_LITERAL_EXCEPTIONS: Readonly<Record<string, string>> = {
  "domain/economy/links.ts":
    "DEFAULT_LINK_ROLE_RANGES 是 CONFIG.economy.link 的字段映射派生（无生产值副本），非字面量副本。",
};

/** CONFIG 键禁止的无语义裸名：禁止无语义裸数字名进配置树。 */
const BANNED_KEY_NAMES = new Set([
  "a",
  "b",
  "x",
  "y",
  "n",
  "num",
  "val",
  "value",
  "tmp",
  "temp",
  "data",
  "item",
  "foo",
  "bar",
]);

describe("config-governance — 幽灵配置审计", () => {
  it("CONFIG 全部叶子字段有消费证据，或在例外表登记理由", () => {
    const leaves = configLeafPaths(CONFIG);
    expect(leaves.length).toBeGreaterThan(300);
    const ghosts: string[] = [];
    for (const path of leaves) {
      if (isLeafConsumed(path)) continue;
      if (GHOST_CONFIG_EXCEPTIONS[path] !== undefined) continue;
      // 例外表前缀覆盖：登记了父路径 = 登记整棵子树（如 memory.ttl 的各 TTL 行）。
      const dot = path.lastIndexOf(".");
      const parentKey = dot > 0 ? path.slice(0, dot) : "";
      if (parentKey && GHOST_CONFIG_EXCEPTIONS[parentKey] !== undefined) continue;
      ghosts.push(path);
    }
    expect(
      ghosts,
      `以下 CONFIG 字段在 src/ 无任何消费证据且未登记例外（接线、删除，或在` +
        ` GHOST_CONFIG_EXCEPTIONS 登记理由）：\n  ${ghosts.join("\n  ")}`,
    ).toEqual([]);
  });

  it("例外表每一项在 src/ 确实零消费（防止登记后已接线却不摘牌）", () => {
    const stale: string[] = [];
    for (const path of Object.keys(GHOST_CONFIG_EXCEPTIONS)) {
      // 精确叶子引用出现 = 已接线，例外登记应摘除。
      if (hasExactLeafRefInSrc(path)) stale.push(path);
    }
    expect(
      stale,
      `以下例外项在 src/ 已出现精确引用（CONFIG.${stale.join("、CONFIG.")}），` +
        `说明已接线 —— 请从 GHOST_CONFIG_EXCEPTIONS 摘除登记`,
    ).toEqual([]);
  });
});

function hasExactLeafRefInSrc(path: string): boolean {
  for (const file of CONSUMER_FILES) {
    if (hasExactLeafRef(ALL_TEXTS.get(file) ?? "", path)) return true;
  }
  return false;
}

describe("config-governance — DEFAULT_* 投影审计", () => {
  it("域默认对象禁止对象字面量（必须是 CONFIG 投影），存量例外集中登记", () => {
    const violations: string[] = [];
    for (const file of ALL_SRC_FILES) {
      const rel = relative(SRC, file);
      const src = readFileSync(file, "utf8");
      // 剥注释后匹配：export const DEFAULT_xxx(: T)?= {（对象字面量起点）。
      const code = codeText(src);
      const re = /export const (DEFAULT_\w+)\s*(?::[^=]+)?=\s*\{/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(code)) !== null) {
        const name = m[1] ?? "";
        if (DEFAULT_LITERAL_EXCEPTIONS[rel] !== undefined) continue;
        violations.push(`${rel}: ${name}`);
      }
    }
    expect(
      violations,
      `以下域默认对象仍以对象字面量保存生产值副本（迁入 CONFIG 投影，或在` +
        ` DEFAULT_LITERAL_EXCEPTIONS 登记）：\n  ${violations.join("\n  ")}`,
    ).toEqual([]);
  });
});

describe("config-governance — 命名约束", () => {
  it("CONFIG 叶子键禁止无语义裸名", () => {
    const bad: string[] = [];
    for (const path of configLeafPaths(CONFIG)) {
      const key = path.slice(path.lastIndexOf(".") + 1);
      if (BANNED_KEY_NAMES.has(key)) bad.push(path);
    }
    expect(bad).toEqual([]);
  });
});
