/** RoleRunner — 共享角色生命周期 + Action-Candidate 评估引擎。 */
import type { CreepRole, Priority, TickContext } from "../../kernel/contracts";
import type { ActionContext, RolePolicy } from "./action-types";
import {
  ensureHome,
  flee,
  getAssignment,
  shouldFlee,
  shouldFleeForeignRoom,
  fleeToHome,
  shelterAtCore,
  evadeNuke,
  updateMode,
  releaseAssignment,
} from "../support";
import { parkIdleCreep } from "../movement";
import { drawStatusLight } from "./status-light";
import { interceptForBoost } from "./boost-report";
import { CONFIG } from "../../config";
import { actionSampled, recordActionCpu, recordActionSample } from "../../kernel/safe-run";
import { runUtilityArbitration } from "./arbiter";
import { recordRoleObservation } from "../../kernel/observability";
import { globalCache } from "../../kernel/global-cache";

/** 创建一个由 RolePolicy 驱动的 CreepRole。 */
export function defineRole(name: string, priority: Priority, policy: RolePolicy): CreepRole {
  return {
    name,
    priority,
    // recovery 豁免从 RolePolicy 透传（builder/mineralMiner 自报）。
    recoveryEligible: policy.recoveryEligible === true,
    recoveryEligibleYoungRoom: policy.recoveryEligibleYoungRoom === true,
    noIdleCadence: policy.noIdleCadence === true,
    // 生命线角色透传：ESM 下仅此角色运行。
    isLifeLine: policy.isLifeLine === true,
    // 角色自报分类标签透传 — kernel 不硬编码角色名。
    isRepairWorker: policy.isRepairWorker === true,
    isDistributor: policy.isDistributor === true,
    isHauler: policy.isHauler === true,
    isSourceWorker: policy.isSourceWorker === true,
    executionOrder: policy.executionOrder,
    // 战斗标志透传：供 kernel recovery 门禁紧急旁路（war/真实入侵时不冻结作战单位）。
    combat: policy.combat === true,
    run(creep: Creep, ctx: TickContext): void {
      // finally 块在 CONFIG.debug.statusLight 关闭时为零开销（函数内首行即 return）。
      // 抽样剖析：抽中的那一拍量整段角色逻辑与各候选耗时；没抽中时零开销。
      const sampled = actionSampled(creep.name);
      const runStart = sampled ? Game.cpu.getUsed() : 0;
      try {
        // 修复：去掉非空断言。home 为空时跳过 snapshot 依赖逻辑，
        // 直接到 ensureHome（它会用 creep.room.name 设置 home）。下一 tick 正常工作。
        const home = creep.memory.home;
        const snapshot = home ? ctx.getSnapshot(home) : undefined;
        if (home && !snapshot) return;

        // 已标记回收的 creep 停止角色工作（移动由 spawn-manager 接管）。
        if (creep.memory.recycle) {
          creep.memory.mode = "idle";
          return;
        }

        // 敌人检测先于导航（遇袭即逃，无论是否在通勤途中）；战斗角色豁免——职责是接敌。
        // 威胁来源按实际所在房选择：外部房（远矿房/过境中间房）无 snapshot，直接扫当前房
        // （shouldFleeForeignRoom，修复 transit 盲区——必须排在 ensureHome 之前）；
        // home 房用 snapshot 的 threatCreeps（shouldFlee）。
        // home 为空时 snapshot 为 undefined，跳过 snapshot 依赖逻辑到 ensureHome。
        const inForeignRoom = creep.room.name !== creep.memory.home;
        // pushThrough（recon scout）：跳过过境房威胁逃跑检测，继续向侦察目标推进。
        // 否则 scout 钻进敌方房（如 Aguia 的 W38S58）即 flee 回 home，永远到不了 remoteTarget。
        if (
          !policy.combat &&
          !policy.pushThrough &&
          inForeignRoom &&
          shouldFleeForeignRoom(creep)
        ) {
          creep.memory.mode = "flee";
          fleeToHome(creep);
          return;
        }
        // 以下逻辑依赖 snapshot——home 为空时跳过到 ensureHome。
        if (!snapshot) {
          // ensureHome 会用 creep.room.name 设置 home，下一 tick 正常工作。
        } else {
          // Nuke 落点规避优先于敌情 flee：核弹不在 threatCreeps 里，必须单独判定。
          // 含战斗角色——核弹伤害不分敌我，编队也不该站在落点上；仅在落地窗口内接管。
          if (!inForeignRoom && snapshot.incomingNukes?.length) {
            if (evadeNuke(creep, snapshot)) return;
          }
          // M11 战时集结避险：小队威胁在场时非战斗角色全员撤入核心集结区。
          // 不限 fleeRange——小队会主动追猎，散布全房各自逃跑就是被逐个点名；撤入塔火力圈反杀。
          if (!policy.combat && !inForeignRoom && snapshot.squadThreat) {
            creep.memory.mode = "flee";
            shelterAtCore(creep, snapshot);
            return;
          }
          if (!policy.combat && !inForeignRoom && shouldFlee(creep, snapshot)) {
            creep.memory.mode = "flee";
            // G-SM-05: flee 期间释放普通 assignment，仅移动到安全位置。
            if (creep.memory.assignment) {
              releaseAssignment(creep);
            }
            // 调用角色级 onFlee 钩子 — 角色可自行处理安全区行为（如防御圈内充能）。
            // 返回 true 表示已处理，跳过通用 flee 移动；返回 false 表示需要通用 flee 接管。
            const fleeAc: ActionContext = {
              creep,
              snapshot,
              assignment: undefined,
              budget: ctx.budget,
              ctx,
            };
            if (policy.onFlee) {
              if (CONFIG.debug.actionProfiling) {
                const before = Game.cpu.getUsed();
                const handled = policy.onFlee(fleeAc);
                recordActionCpu(`${name}/onFlee`, Game.cpu.getUsed() - before);
                if (!handled) flee(creep, snapshot);
              } else {
                if (!policy.onFlee(fleeAc)) flee(creep, snapshot);
              }
            } else {
              flee(creep, snapshot);
            }
            return;
          }
        } // end of snapshot-dependent flee logic

        // 威胁消除后重置 flee mode：ensureHome 先于 updateMode，残留 mode=flee 会触发
        // ensureHome 回 home 导航并短路 updateMode，mode 永不被重置（remoteHarvester 到站不采集）。
        if (creep.memory.mode === "flee") {
          creep.memory.mode = undefined;
        }

        // Boost 报到：新生 creep（报到窗口内）被 lab-system 分配 boost lab 时引导其到 lab 旁
        // 等待 boostCreep 执行。排在 flee 之后（安全优先）、正常工作流之前（先强化再上岗）。
        if (interceptForBoost(creep)) return;

        // 战备集结（hold）：角色声明集结条件（如 attacker 在 war build 阶段）时接管本 tick。
        // 必须排在 ensureHome 之前：否则集结中的角色被 ensureHome 直接导航进目标房 —
        // attacker「散兵逐个送」的添油战术正源于此。
        if (policy.hold && policy.hold(creep, ctx)) return;

        // 确认在目标房间（home 或 remoteTarget）。
        if (!ensureHome(creep)) {
          // 远矿角色通勤中保持原 mode——ensureHome 对 idle 模式会导航回 home，
          // 导致 home↔remoteTarget 振荡；本地角色（无 remoteTarget）仍切 idle 防止在异房作业。
          if (!creep.memory.remoteTarget) {
            creep.memory.mode = "idle";
          }
          policy.onCommute?.(creep);
          return;
        }

        // ensureHome 后 home 已确保设置——重新获取 snapshot。
        // home 可能在 ensureHome 中刚被设置，原 snapshot 为 undefined。
        const homeAfter = creep.memory.home;
        if (!homeAfter) return; // 防御性检查——ensureHome 返回 true 后不应命中
        const snap = ctx.getSnapshot(homeAfter);
        if (!snap) return;

        updateMode(creep);
        const assignment = getAssignment(creep, ctx);
        const ac: ActionContext = {
          creep,
          snapshot: snap,
          assignment,
          budget: ctx.budget,
          ctx,
        };

        // 角色级门禁（gate）：不通过则切 idle。
        if (policy.gate && !policy.gate(ac)) {
          creep.memory.mode = "idle";
          if (globalCache().obs?.roles?.[creep.name]?.at !== Game.time) {
            recordRoleObservation(creep, { exit: "gate-blocked", candidate: name });
          }
          return;
        }

        // 按 mode 选择候选列表：resolve 返回非 undefined 即执行，目标只解析一次，
        // 消除 predicate-execute 重复计算。actionProfiling 开启时测量每个 resolve/execute
        // 并记录到 globalCache；关闭时走原始路径（零开销）。
        const candidates = creep.memory.mode === "work" ? policy.work : policy.acquire;
        // work 模式可走效用仲裁（评分选最高价值候选）；acquire 永远保持链式。
        // 仲裁无结果时回落到链式 —— 双保险，防评分层 bug 把整只 creep 变 idle。
        const useUtility = policy.arbitration === "utility" && creep.memory.mode === "work";
        if (CONFIG.debug.actionProfiling) {
          if (useUtility) {
            const before = Game.cpu.getUsed();
            const outcome = runUtilityArbitration(ac, candidates, policy.decisionInterval);
            recordActionCpu(`${name}/utility`, Game.cpu.getUsed() - before);
            if (outcome) return;
          }
          for (const candidate of candidates) {
            const key = `${name}/${candidate.name}`;
            let target: unknown;
            {
              const before = Game.cpu.getUsed();
              target = candidate.resolve?.(ac);
              recordActionCpu(`${key}/resolve`, Game.cpu.getUsed() - before);
            }
            if (target !== undefined) {
              const before = Game.cpu.getUsed();
              candidate.execute(ac, target);
              recordActionCpu(`${key}/execute`, Game.cpu.getUsed() - before);
              return;
            }
          }
        } else {
          if (useUtility) {
            const before = sampled ? Game.cpu.getUsed() : 0;
            const handled = runUtilityArbitration(ac, candidates, policy.decisionInterval);
            if (sampled) recordActionSample(`${name}/utility`, Game.cpu.getUsed() - before);
            if (handled) return;
          }
          for (const candidate of candidates) {
            const key = `${name}/${candidate.name}`;
            let before = sampled ? Game.cpu.getUsed() : 0;
            const target = candidate.resolve?.(ac);
            if (sampled) recordActionSample(`${key}/resolve`, Game.cpu.getUsed() - before);
            if (target !== undefined) {
              before = sampled ? Game.cpu.getUsed() : 0;
              candidate.execute(ac, target);
              if (sampled) recordActionSample(`${key}/execute`, Game.cpu.getUsed() - before);
              return;
            }
          }
        }

        // 无匹配候选 → idle（移动角色先归位）。
        if (policy.park) {
          parkIdleCreep(creep, snap);
        }
        // 远矿角色不在目标房间时不切 idle——idle 会让 ensureHome 导航回 home，
        // 形成 idle→updateMode→acquire→fail→idle 死循环，永远到不了 remoteTarget。
        // 原 remoteHauler work-at-home 硬编码下沉为 RolePolicy 钩子，
        // 由角色 policy 声明"无候选时是否切 idle"，引擎不再感知角色名。
        const remoteTarget = creep.memory.remoteTarget;
        if (
          !remoteTarget ||
          creep.room.name === remoteTarget ||
          policy.shouldIdleWhenNoCandidate?.(ac) === true
        ) {
          creep.memory.mode = "idle";
        }
        if (globalCache().obs?.roles?.[creep.name]?.at !== Game.time) {
          recordRoleObservation(creep, { exit: "no-candidate", candidate: name });
        }
      } finally {
        if (sampled) recordActionSample(`${name}/<role-run>`, Game.cpu.getUsed() - runStart);
        drawStatusLight(creep);
      }
    },
  };
}
