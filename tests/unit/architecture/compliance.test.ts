/** Architecture Compliance Tests —— FREEZE 红线的自动化守卫。 */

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

function importsOf(file: string): { resolved: string; isType: boolean }[] {
  const src = readFileSync(file, "utf8");
  const out: { resolved: string; isType: boolean }[] = [];
  const re = /import\s+(type\s+)?[\s\S]*?from\s+["'][^"']+["']/g;
  const specRe = /["']([^"']+)["']/;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const stmt = m[0];
    const specMatch = stmt.match(specRe);
    if (!specMatch) continue;
    const spec = specMatch[1] ?? "";
    if (!spec.startsWith(".")) continue;
    const base = resolve(file, "..", spec);
    const candidates = [base, `${base}.ts`, join(base, "index.ts")];
    const resolved =
      candidates.find(c => {
        try {
          return statSync(c).isFile();
        } catch {
          return false;
        }
      }) ?? base;
    out.push({ resolved, isType: Boolean(m[1]) });
  }
  return out;
}

function layerOf(file: string): string {
  const rel = relative(SRC, file);
  if (rel.startsWith("domain")) return "domain";
  if (rel.startsWith("systems")) return "systems";
  if (rel.startsWith("creeps")) return "creeps";
  if (rel.startsWith("kernel")) return "kernel";
  if (rel.startsWith("config")) return "config";
  return "root";
}

function codeLines(src: string): string {
  return src
    .split(NL)
    .filter(l => {
      const t = l.trim();
      return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
    })
    .join(NL);
}

describe("domain 纯度", () => {
  const domainFiles = ALL_FILES.filter(f => layerOf(f) === "domain");

  it("不 import systems/* 或 creeps/*", () => {
    const bad: string[] = [];
    for (const f of domainFiles) {
      for (const imp of importsOf(f)) {
        const l = layerOf(imp.resolved);
        if (l === "systems" || l === "creeps")
          bad.push(`${relative(SRC, f)} -> ${relative(SRC, imp.resolved)}`);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });

  it("kernel 导入仅允许 global-cache（值）或任意 kernel 模块的 type-only", () => {
    const bad: string[] = [];
    for (const f of domainFiles) {
      for (const imp of importsOf(f)) {
        if (layerOf(imp.resolved) !== "kernel") continue;
        if (imp.isType) continue;
        if (imp.resolved.includes("global-cache")) continue;
        bad.push(`${relative(SRC, f)} -> ${relative(SRC, imp.resolved)}`);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });

  it("代码行不得引用 Game./Memory./console.", () => {
    const bad: string[] = [];
    for (const f of domainFiles) {
      const code = codeLines(readFileSync(f, "utf8"));
      if (/Game\./.test(code) || /Memory\./.test(code) || /console\./.test(code))
        bad.push(relative(SRC, f));
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("creeps 不 import systems", () => {
  const creepFiles = ALL_FILES.filter(f => layerOf(f) === "creeps");
  it("零命中", () => {
    const bad: string[] = [];
    for (const f of creepFiles) {
      for (const imp of importsOf(f)) {
        if (layerOf(imp.resolved) === "systems") bad.push(relative(SRC, f));
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("systems→creeps 仅限 movement/support", () => {
  const systemFiles = ALL_FILES.filter(f => layerOf(f) === "systems");
  it("禁 roles/engine", () => {
    const bad: string[] = [];
    for (const f of systemFiles) {
      for (const imp of importsOf(f)) {
        if (layerOf(imp.resolved) !== "creeps") continue;
        const rel = relative(SRC, imp.resolved);
        if (!rel.includes("creeps/movement/") && !rel.includes("creeps/support"))
          bad.push(`${relative(SRC, f)} -> ${rel}`);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("strategy 状态唯一写者", () => {
  it("赋值写只在 empire-strategy.ts", () => {
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const code = codeLines(readFileSync(f, "utf8"));
      if (/Memory\.kernel\.strategy\s*(?:\.[a-zA-Z_$][\w$]*)?\s*=[^=]/.test(code)) {
        const rel = relative(SRC, f);
        if (!rel.endsWith("empire-strategy.ts")) bad.push(rel);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("roles 动作红线", () => {
  const roleFiles = ALL_FILES.filter(f => relative(SRC, f).startsWith("creeps/roles"));
  it("禁 spawnCreep/createConstructionSite/PathFinder.search/Game.market", () => {
    const bad: string[] = [];
    for (const f of roleFiles) {
      const code = codeLines(readFileSync(f, "utf8"));
      if (/spawnCreep\s*\(/.test(code)) bad.push(`${relative(SRC, f)}: spawnCreep`);
      if (/createConstructionSite\s*\(/.test(code))
        bad.push(`${relative(SRC, f)}: createConstructionSite`);
      if (/PathFinder\.search\s*\(/.test(code)) bad.push(`${relative(SRC, f)}: PathFinder.search`);
      if (/Game\.market/.test(code)) bad.push(`${relative(SRC, f)}: Game.market`);
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("roles 禁止 Room.find 和全局扫描", () => {
  const roleFiles = ALL_FILES.filter(f => relative(SRC, f).startsWith("creeps/roles"));
  // 已修复：所有角色文件的 room.find / Game.getObjectById / Object.values(Game.creeps)
  // 已收敛到 creeps/support/room-scans.ts 和 obj-cache.ts 的 per-tick per-room 共享缓存。
  // 豁免列表已清空。
  const R8_EXEMPTIONS = new Set<string>([]);
  it("禁 room.find / Object.values(Game.creeps) / Game.getObjectById", () => {
    const bad: string[] = [];
    for (const f of roleFiles) {
      const rel = relative(SRC, f);
      const code = codeLines(readFileSync(f, "utf8"));
      if (
        /(?:^|[^.])\broom\.find\s*\(|creep\.room\.find\s*\(/.test(code) &&
        !R8_EXEMPTIONS.has(`${rel}:room.find`)
      ) {
        bad.push(`${rel}: room.find`);
      }
      if (
        /Object\.values\(Game\.creeps\)/.test(code) &&
        !R8_EXEMPTIONS.has(`${rel}:Object.values(Game.creeps)`)
      ) {
        bad.push(`${rel}: Object.values(Game.creeps)`);
      }
      if (/Game\.getObjectById/.test(code) && !R8_EXEMPTIONS.has(`${rel}:Game.getObjectById`)) {
        bad.push(`${rel}: Game.getObjectById`);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("Kernel 禁止 import 业务模块", () => {
  const kernelFiles = ALL_FILES.filter(f => layerOf(f) === "kernel");
  // 已登记白名单例外：
  // - pruneDeadCreepCache from creeps/movement/pathfinding（值导入例外）
  // - getRoomThreatsCached from creeps/support/targeting（共享 body-aware 威胁查询，kernel 只读结果集合）
  // - type-only 导入豁免（全局类型共享，无运行时副作用）
  // - global-cache.ts 的 TaskPool type import 豁免
  // - outcome-channel.ts 的 uoem-types type import 豁免
  // 已修复：buildRoomSnapshot 通过 Registry.registerWorldModelBuilder 注入，
  // classifyThreats 内联为 CONFIG.defense.threatParts 判定，
  // MINCUT_ALGO_VERSION 改为参数注入。豁免列表已清空。
  const R9_VALUE_EXEMPTIONS = new Set<string>([]);
  it("值导入业务模块仅在白名单中", () => {
    const bad: string[] = [];
    for (const f of kernelFiles) {
      const rel = relative(SRC, f);
      for (const imp of importsOf(f)) {
        if (imp.isType) continue; // type-only 豁免
        const targetLayer = layerOf(imp.resolved);
        if (targetLayer !== "systems" && targetLayer !== "creeps" && targetLayer !== "domain")
          continue;
        // 已登记白名单：pruneDeadCreepCache
        if (rel === "kernel/kernel.ts" && imp.resolved.includes("creeps/movement/pathfinding"))
          continue;
        // 已登记白名单：getRoomThreatsCached（共享 body-aware 威胁查询，
        // 消除 kernel 内嵌 find/isThreat 与角色层重复扫描；kernel 只读结果集合）
        if (rel === "kernel/kernel.ts" && imp.resolved.includes("creeps/support/targeting"))
          continue;
        // 已登记白名单（2026-11-21 批次 4 #14）：pickCpuUsagePerTick（纯函数，零副作用）。
        // CPU 逐拍均量的信任规则必须单一来源：L1 调度前馈（scheduler.canStart）与
        // systems 容量分档（empire-strategy）同尺 —— 两处各写一份必然漂移
        //（同族教训见 empire-strategy 的 cpuUsageMeasurement 注释）。
        // 规则读本侧 stats 形状、落在 domain 纯函数层，kernel 只读结果。
        if (rel === "kernel/scheduler.ts" && imp.resolved.includes("domain/strategy/capacity"))
          continue;
        const targetRel = relative(SRC, imp.resolved);
        const exemptKey = `${rel}:${targetRel}`;
        if (R9_VALUE_EXEMPTIONS.has(exemptKey)) continue;
        bad.push(`${rel} -> ${targetRel}`);
      }
    }
    expect(bad, bad.join(NL)).toHaveLength(0);
  });
});

describe("无循环依赖", () => {
  it("src 相对导入图无环（忽略 type-only）", () => {
    const graph = new Map<string, Set<string>>();
    for (const f of ALL_FILES) {
      graph.set(f, new Set());
      for (const imp of importsOf(f)) {
        if (imp.isType) continue;
        if (imp.resolved.startsWith(SRC)) graph.get(f)?.add(imp.resolved);
      }
    }
    const WHITE = 0,
      GRAY = 1,
      BLACK = 2;
    const color = new Map<string, number>();
    let cyclic: string | undefined;
    const visit = (n: string): void => {
      color.set(n, GRAY);
      for (const next of graph.get(n) ?? []) {
        const c = color.get(next) ?? WHITE;
        if (c === GRAY) {
          cyclic = `${n} -> ${next}`;
          return;
        }
        if (c === WHITE) visit(next);
        if (cyclic) return;
      }
      color.set(n, BLACK);
    };
    for (const n of graph.keys()) {
      if ((color.get(n) ?? WHITE) === WHITE) {
        visit(n);
        if (cyclic) break;
      }
    }
    expect(cyclic, `circular dependency at ${cyclic}`).toBeUndefined();
  });
});

describe("bootstrap 注册集合一致性", () => {
  const bootstrapPath = resolve(SRC, "bootstrap.ts");
  const bootstrapSrc = readFileSync(bootstrapPath, "utf8");

  // 提取 registerSystem(...) 调用中的参数标识符
  const systemCalls = [...bootstrapSrc.matchAll(/\.registerSystem\(\s*(\w+)\s*\)/g)].map(
    m => m[1] ?? "",
  );
  // 提取 registerRole(...) 调用中的参数标识符
  const roleCalls = [...bootstrapSrc.matchAll(/\.registerRole\(\s*(\w+)\s*\)/g)].map(
    m => m[1] ?? "",
  );

  it("每个 registerSystem 参数都有对应 import 声明", () => {
    const missing: string[] = [];
    for (const ident of systemCalls) {
      // 检查 bootstrap.ts 中是否有 import { ident } from "..." 声明
      const re = new RegExp(`import\\s+[^{]*\\{[^}]*\\b${ident}\\b[^}]*\\}\\s+from\\s+["']`, "");
      if (!re.test(bootstrapSrc)) {
        missing.push(ident);
      }
    }
    expect(missing, `registerSystem 参数无 import: ${missing.join(", ")}`).toHaveLength(0);
  });

  it("每个 registerRole 参数都有对应 import 声明", () => {
    const missing: string[] = [];
    for (const ident of roleCalls) {
      const re = new RegExp(`import\\s+[^{]*\\{[^}]*\\b${ident}\\b[^}]*\\}\\s+from\\s+["']`, "");
      if (!re.test(bootstrapSrc)) {
        missing.push(ident);
      }
    }
    expect(missing, `registerRole 参数无 import: ${missing.join(", ")}`).toHaveLength(0);
  });

  it("每个 import 的模块文件实际存在", () => {
    const missing: string[] = [];
    const importRe = /import\s+(?:type\s+)?[^{]*\{[^}]*\}\s+from\s+["'](\.\.\/[^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(bootstrapSrc)) !== null) {
      const spec = m[1] ?? "";
      const resolved = resolve(SRC, spec.replace(/^\.\.\//, "./"));
      const tsFile = `${resolved}.ts`;
      try {
        readFileSync(tsFile, "utf8");
      } catch {
        missing.push(`${spec} → ${relative(SRC, tsFile)}`);
      }
    }
    expect(missing, `import 目标文件不存在: ${missing.join(", ")}`).toHaveLength(0);
  });

  it("系统数量在合理范围内（30-40）", () => {
    expect(systemCalls.length).toBeGreaterThanOrEqual(30);
    expect(systemCalls.length).toBeLessThanOrEqual(40);
  });

  it("角色数量在合理范围内（15-25）", () => {
    expect(roleCalls.length).toBeGreaterThanOrEqual(15);
    expect(roleCalls.length).toBeLessThanOrEqual(25);
  });
});

describe("systems 间值导入审计", () => {
  const systemFiles = ALL_FILES.filter(f => relative(SRC, f).startsWith("systems/"));

  // 白名单：每条记录 "导入文件:被导入文件" 及其合法理由。
  // 合法标准：被导入的是公开查询函数（query*）、共享账本（site-quota）、
  // 或同一架构单元内的子系统编排（tactical-runtime-pipeline 及其子阶段）。
  const R11_WHITELIST = new Set<string>([
    // site-quota 是共享账本模块，非系统
    "systems/room/construction-manager.ts:systems/site-quota.ts",
    "systems/remote/remote-mining-manager.ts:systems/site-quota.ts",
    // 公开查询函数
    "systems/empire/agenda-manager.ts:systems/room/economy.ts",
    "systems/empire/empire-economy.ts:systems/room/economy.ts",
    "systems/empire/expansion-planner.ts:systems/empire/empire-economy.ts",
    // IntelQuery 公开查询函数（消费者只读 API）
    "systems/military/war-planner.ts:systems/intelligence.ts",
    "systems/military/war-planning-system.ts:systems/intelligence.ts",
    "systems/military/tactical-runtime-system.ts:systems/intelligence.ts",
    "systems/military/power-farm-manager.ts:systems/intelligence.ts",
    "systems/empire/prospect-manager.ts:systems/intelligence.ts",
    "systems/empire/empire-strategy.ts:systems/intelligence.ts",
    "systems/empire/specialization-planner.ts:systems/intelligence.ts",
    "systems/empire/expansion-manager.ts:systems/intelligence.ts",
    "systems/empire/expansion-planner.ts:systems/intelligence.ts",
    "systems/remote/remote-mining-manager.ts:systems/intelligence.ts",
    "systems/room-observer.ts:systems/intelligence.ts",
    // link-system 暴露的拆改/死资产协调接口
    "systems/room/layout-planner.ts:systems/room/link-system.ts",
    "systems/room/construction-manager.ts:systems/room/link-system.ts",
    // tactical-runtime-pipeline 编排其 4 个子阶段
    "systems/military/tactical-runtime-pipeline.ts:systems/military/tactical-runtime-system.ts",
    "systems/military/tactical-runtime-pipeline.ts:systems/military/squad-movement-runtime.ts",
    "systems/military/tactical-runtime-pipeline.ts:systems/military/tactical-engagement-runtime.ts",
    "systems/military/tactical-runtime-pipeline.ts:systems/military/combat-micro-runtime.ts",
    // 合并进父系统的规划模块（父系统内部门控调用，同架构单元编排）
    "systems/room/logistics.ts:systems/room/logistics-planner.ts",
    "systems/empire/empire-strategy.ts:systems/empire/specialization-planner.ts",
    // 收摊义务的唯一实现：换目标必须先清算旧编队（recycle + 撤请求 + 止损信号），
    // 这条义务只有一份实现，在 war-planner.demobilize —— war-planning-system
    // （WarPlan 唯一写者，BIZ-9 单写者收敛）改判换目标时调它，而不是抄第二份收摊。
    // warPlan 的 legacy 第二写者已随 fallback 一并退役，此边仅为收摊义务保留。
    "systems/military/war-planning-system.ts:systems/military/war-planner.ts",
    // Squad 级战术状态的归属模块：战术状态必须有单一读写口，
    // 三个 stage runtime + combat-micro 原先各自从 warPlan.phase 现推（4 份副本）。
    // 同 systems/remote/op-lifecycle.ts 的形状：从宿主系统里抽出来的生命周期属主。
    "systems/military/tactical-runtime-system.ts:systems/military/squad-state.ts",
    "systems/military/tactical-engagement-runtime.ts:systems/military/squad-state.ts",
    "systems/military/squad-movement-runtime.ts:systems/military/squad-state.ts",
    "systems/military/combat-micro-runtime.ts:systems/military/squad-state.ts",
    // pipeline 内子阶段间的数据传递
    "systems/military/tactical-engagement-runtime.ts:systems/military/squad-movement-runtime.ts",
    "systems/military/combat-micro-runtime.ts:systems/military/tactical-engagement-runtime.ts",
    "systems/military/combat-micro-runtime.ts:systems/military/squad-movement-runtime.ts",
    // terminal-manager 拆分出的子模块：manager 编排 market/selfaid，
    // selfaid 复用 market 的库存查询（collectMineralInventory）
    "systems/trade/terminal-manager.ts:systems/trade/terminal-market.ts",
    "systems/trade/terminal-manager.ts:systems/trade/terminal-selfaid.ts",
    "systems/trade/terminal-selfaid.ts:systems/trade/terminal-market.ts",
    // terminal-connectivity：跨房 send/deal 的 Game.map 连通判定适配器，trade 三子模块共用
    "systems/trade/terminal-market.ts:systems/trade/terminal-connectivity.ts",
    "systems/trade/terminal-selfaid.ts:systems/trade/terminal-connectivity.ts",
    "systems/trade/terminal-manager.ts:systems/trade/terminal-connectivity.ts",
    // expansion-manager 拆分出的子模块：manager 编排 Plan 消费/状态机/UOEM/自举车道
    "systems/empire/expansion-manager.ts:systems/empire/expansion/uoem-events.ts",
    "systems/empire/expansion-manager.ts:systems/empire/expansion/bootstrap-lane.ts",
    "systems/empire/expansion-manager.ts:systems/empire/expansion/plan-adapter.ts",
    "systems/empire/expansion-manager.ts:systems/empire/expansion/state-machine.ts",
    // state-machine 编排 plan-adapter（预算查询）与 uoem-events（终态出口），
    // plan-adapter 消费 IntelQuery（公开查询函数）
    "systems/empire/expansion/state-machine.ts:systems/empire/expansion/plan-adapter.ts",
    "systems/empire/expansion/state-machine.ts:systems/empire/expansion/uoem-events.ts",
    "systems/empire/expansion/plan-adapter.ts:systems/intelligence.ts",
    // deposit-manager 消费 IntelQuery 的公开只读 API（queryRoomIntel），
    // 与 plan-adapter 同形：观察值由 intelligence 唯一写入，消费方只读。
    "systems/remote/deposit-manager.ts:systems/intelligence.ts",
    "systems/empire/expansion/plan-adapter.ts:systems/empire/expansion/uoem-events.ts",
    // remote-mining-manager 拆分出的子模块：manager 编排四块，
    // road-planner 复用账本结构成本（op-lifecycle）与 dismantle 回收（creep-recycle）
    // 及共享账本 site-quota
    "systems/remote/remote-mining-manager.ts:systems/remote/op-lifecycle.ts",
    "systems/remote/remote-mining-manager.ts:systems/remote/creep-recycle.ts",
    "systems/remote/remote-mining-manager.ts:systems/remote/blocker-intel.ts",
    "systems/remote/remote-mining-manager.ts:systems/remote/road-planner.ts",
    "systems/remote/road-planner.ts:systems/remote/op-lifecycle.ts",
    // 主房释放必须走 op 生命周期属主的唯一废弃入口（墓碑 + 首次落碑 + 状态计时），
    // 而不是在 territory-manager 里抄一份 `op.state = "abandoned"`。
    // 出口条件：op 生命周期上收到统一的 Operation 属主后随其它 remote 边一起迁移。
    "systems/empire/territory-manager.ts:systems/remote/op-lifecycle.ts",
    "systems/remote/road-planner.ts:systems/remote/creep-recycle.ts",
    "systems/remote/road-planner.ts:systems/site-quota.ts",
    // BIZ-7 威胁评估生产侧接线：room-state 的 buildThreatPlayerIntel 需要按 owner
    // 单查 intelligence 的玩家域档案（getPlayerIntel，Map.get O(1)，威胁源玩家通常
    // ≤2）。写侧仍是 intelligence 独占（IntelState 单写者未被破坏），此边只读。
    "systems/room/room-state.ts:systems/intelligence.ts",
  ]);

  it("系统间值导入必须在白名单中", () => {
    const bad: string[] = [];
    for (const f of systemFiles) {
      const rel = relative(SRC, f);
      for (const imp of importsOf(f)) {
        if (imp.isType) continue; // type-only 豁免
        if (!imp.resolved.startsWith(SRC)) continue;
        const targetRel = relative(SRC, imp.resolved);
        if (!targetRel.startsWith("systems/")) continue;
        if (targetRel === relative(SRC, f)) continue; // 自导入跳过
        const key = `${rel}:${targetRel}`;
        if (R11_WHITELIST.has(key)) continue;
        bad.push(`${rel} -> ${targetRel}`);
      }
    }
    expect(bad, `未登记的系统间值导入: ${bad.join(", ")}`).toHaveLength(0);
  });
});

describe("同名导出唯一（定义权守卫）", () => {
  // 现存同名导出豁免台账——概念收编进统一 schema 后必须从表中移除，台账只许缩不许涨。
  // 语义分叉组（同名不同物）收编时必须改名或合并；同名同形组收编时保留一份。
  // 现存同名只保留「同形同义、跨域独立演化」的三组 —— 它们取值集合完全一致，
  // 合并需要引入跨域依赖（军事 ↔ 扩张），收益不足以抵消分层破坏：
  // - RiskLevel / RiskResult：两地都是 LOW/MEDIUM/HIGH/CRITICAL 与分数+明细形状，
  //   但一个评估作战风险、一个评估选址风险，评估维度不同。
  // - TargetCandidate：一个面向作战目标选择、一个面向集火，字段面不同但同属
  //   「候选目标」概念的自然并行实现。
  // 其余概念冲突组已收编：威胁分级的扩张侧改名 ExpansionThreatSignal（三级交通灯
  // ≠ 五级威胁量级）、军事操作族改名 MilitaryOperation*（作战模型 ≠ 调拨议程）、
  // 玩家情报档案与 segment 存储骨架分流为 PlayerIntel* / PlayerIntelStoredRecord、
  // 执行门按粒度分流为 ExpansionGateCheckResult / RemoteGateVerdict。
  const EXEMPT = new Set(["RiskLevel", "RiskResult", "TargetCandidate"]);

  it("export 的 type/interface/enum/class/const 名全仓唯一（豁免台账外）", () => {
    const defs = new Map<string, Set<string>>();
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(
        /^export\s+(?:type|interface|enum|class|const)\s+([A-Za-z_$][\w$]*)/gm,
      )) {
        const name = m[1] ?? "";
        if (!defs.has(name)) defs.set(name, new Set());
        defs.get(name)?.add(rel);
      }
    }
    const dupes = [...defs.entries()].filter(([, files]) => files.size > 1);
    const bad = dupes.filter(([n]) => !EXEMPT.has(n));
    const stale = [...EXEMPT].filter(n => !defs.has(n) || (defs.get(n)?.size ?? 0) <= 1);
    expect(
      bad.map(([n, files]) => `${n}: ${[...files].join(", ")}`),
      `同名导出未登记豁免——先收编概念，再考虑登记: ${bad.map(([n]) => n).join(", ")}`,
    ).toHaveLength(0);
    expect(stale, `豁免台账失效（同名已消除，请从台账移除）: ${stale.join(", ")}`).toHaveLength(0);
  });
});

describe("core 层纯度（定义权原语零依赖）", () => {
  it("core/ 内文件不 import 其他层", () => {
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (!rel.startsWith("core/")) continue;
      for (const imp of importsOf(f)) {
        if (!imp.resolved.startsWith(SRC)) continue;
        const targetRel = relative(SRC, imp.resolved);
        if (!targetRel.startsWith("core/")) bad.push(`${rel} -> ${targetRel}`);
      }
    }
    expect(bad, `core 层出现对外依赖: ${bad.join(", ")}`).toHaveLength(0);
  });
});

// production bundle parity 守卫已迁出 unit 层 —— dist 仅在 build 后存在，
// 守卫必须在 build 之后运行（unit 层在 CI 中先于 build，恒走 skip 分支形同虚设；
// 「已删模块不回流」检查一并迁移）。

describe("spawnQueue 单写者（所有权守卫）", () => {
  // 整体写（spawnQueue = / ??=）只允许两处：queue 模块本体（出口实现所在）与
  // spawn-manager（属主）。外部生产者一律走 domain/spawn/queue 的 submitRoomRequests
  // 出口；在宿主已有队列上调用本模块纯函数就地变更不构成整体写，不在拦截范围。
  // state-machine 新房初始化 `spawnQueue: []` 是「已纳管」标记语义，字段创建形式
  // （冒号后跟类型/字面量）与本守卫的赋值判据天然不重叠。codeLines 过滤注释行，
  // 注释中的示例写法（如 bootstrap-lane 的历史记述）不误报。
  const QUEUE_WRITERS = new Set(["domain/spawn/queue.ts", "systems/room/spawn-manager.ts"]);

  it("spawnQueue 整体写只出现在 queue 模块与 spawn-manager", () => {
    const re = /spawnQueue\s*\??=/;
    const bad: string[] = [];
    for (const f of ALL_FILES) {
      const rel = relative(SRC, f);
      if (QUEUE_WRITERS.has(rel)) continue;
      if (re.test(codeLines(readFileSync(f, "utf8")))) bad.push(rel);
    }
    expect(bad, `spawnQueue 整体写泄漏: ${bad.join(", ")}`).toHaveLength(0);
  });
});
