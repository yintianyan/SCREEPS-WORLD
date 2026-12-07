/** 架构护栏 — 阻止新代码进入 Legacy Decision 路径。 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const NL = String.fromCharCode(10);
const SRC = resolve(__dirname, "../../../src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const ALL_FILES = walk(SRC);

function codeLines(src: string): string {
  return src
    .split(NL)
    .filter(l => {
      const t = l.trim();
      return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
    })
    .join(NL);
}

function importsOf(file: string): string[] {
  const src = readFileSync(file, "utf8");
  const out: string[] = [];
  const re = /import\s+(?:type\s+)?[\s\S]*?from\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push(m[1]!);
  }
  return out;
}

// ─── 规则 1: Legacy 选靶已退役（BIZ-9 单写者收敛），禁止任何文件复活 import ───

describe("Legacy 选靶退役守卫", () => {
  it("生产 src 无任何文件 import 已退役的 selectWarTarget / decideSquadSize", () => {
    // 两个函数已随 war-planner 的 fallback 写入一并删除（domain/war/planning.ts
    // 不再导出）；这里守的是「死代码复活」——谁想把它加回来，先过这道闸。
    const re = /import\s*(?:type\s+)?\{[^}]*(?:selectWarTarget|decideSquadSize)[^}]*\}\s*from/s;
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const src = readFileSync(f, "utf8");
      if (re.test(src)) bad.push(relative(SRC, f));
    }
    expect(bad, `retired legacy fns imported by: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// ─── 规则 2: 新增 system 文件禁止 import domain/war/planning.ts ───

describe("新 system 禁止 Legacy 路径", () => {
  it("systems/ 下只有 war-planner.ts 可以 import domain/war/planning", () => {
    // power-farm-manager.ts import decideHealerCount from domain/war/planning —
    // 这是已有复用，标记为 LEGACY_COMPATIBILITY_ONLY 允许
    const allowed = ["systems/military/war-planner.ts", "systems/military/power-farm-manager.ts"];
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (!rel.startsWith("systems/")) continue;
      if (allowed.some(a => rel.endsWith(a))) continue;
      const src = readFileSync(f, "utf8");
      if (src.includes("domain/war/planning")) {
        bad.push(rel);
      }
    }
    expect(bad, `domain/war/planning imported by non-legacy: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// ─── 规则 3: domain/military/ 纯度 ───

describe("domain/military/ Domain Purity", () => {
  const militaryDomainFiles = ALL_FILES.filter(f =>
    relative(SRC, f).startsWith("domain/military/"),
  );

  it("不引用 Game / Memory / RawMemory / console", () => {
    const bad: string[] = [];
    for (const f of militaryDomainFiles) {
      const code = codeLines(readFileSync(f, "utf8"));
      if (
        /Game\./.test(code) ||
        /Memory\./.test(code) ||
        /RawMemory\./.test(code) ||
        /console\./.test(code)
      ) {
        bad.push(relative(SRC, f));
      }
    }
    expect(bad, `Runtime refs found in: ${bad.join(", ")}`).toHaveLength(0);
  });

  it("不 import systems/ 或 creeps/", () => {
    const bad: string[] = [];
    for (const f of militaryDomainFiles) {
      for (const imp of importsOf(f)) {
        if (imp.includes("systems/") || imp.includes("creeps/")) {
          bad.push(`${relative(SRC, f)} -> ${imp}`);
        }
      }
    }
    expect(bad, `Cross-layer imports: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// ─── 规则 4: recovery-execution-system 是唯一消费 warAbortSignals 的系统 ───

describe("warAbortSignals 消费边界", () => {
  it("只有 recovery-execution-system.ts 在 systems/ 中读取 warAbortSignals", () => {
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (!rel.startsWith("systems/")) continue;
      if (rel.endsWith("recovery-execution-system.ts")) continue; // 唯一允许
      if (rel.endsWith("war-planner.ts")) continue; // 写入者允许
      const code = codeLines(readFileSync(f, "utf8"));
      if (code.includes("warAbortSignals")) {
        bad.push(rel);
      }
    }
    expect(bad, `warAbortSignals read by: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// ─── 规则 5: spawnCreep 只在 spawn-manager 中 ───

describe("spawnCreep 边界", () => {
  it("spawnCreep 只在 spawn-manager.ts 中", () => {
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (rel.endsWith("spawn-manager.ts")) continue;
      const code = codeLines(readFileSync(f, "utf8"));
      if (/spawnCreep\s*\(/.test(code)) {
        bad.push(rel);
      }
    }
    expect(bad, `spawnCreep found in: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// ─── 规则 6: WarPlan 单写者边界（BIZ-9）───

describe("WarPlan 单写者边界", () => {
  it("生产 src 中 Memory.kernel.warPlan 的赋值只出现在 war-planning-system.ts", () => {
    // 唯一写者 = writeCompatibleWarPlan（operation + forceRequirement 投影）。
    // war-planner 只读消费；demobilize 的 `delete` 是收摊义务不是写入，不在此列。
    const allowed = "systems/military/war-planning-system.ts";
    const re = /Memory\.kernel(?:!|\?)?\.warPlan\s*=(?!=)/;
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (rel.endsWith(allowed)) continue;
      const code = codeLines(readFileSync(f, "utf8"));
      if (re.test(code)) bad.push(rel);
    }
    expect(bad, `warPlan assignment found in: ${bad.join(", ")}`).toHaveLength(0);
  });
});
