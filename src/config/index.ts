import type { CpuTier, Priority } from "../kernel/contracts";
import type { Compound } from "../domain/industry/types";

/**
 * 根据 RCL 返回 wall/rampart 的目标维护血量（约束 G-DF-08）。
 * RCL3-4: 100K / RCL5-6: 1M / RCL7-8: 10M。
 */
export function getWallTargetHits(
  rcl: number,
  underSiege = false,
  role: import("../kernel/contracts").FortificationRole = "perimeter",
): number {
  // utility（container 等低值资产）：只维持新生急救地板，受袭也不升档 —
  // 塌了损失有限，能量留给周界。
  if (role === "utility") return CONFIG.defense.rampartBootstrapHits;
  const base =
    rcl >= 7
      ? CONFIG.defense.wallTargetHits.rcl7_8
      : rcl >= 5
        ? CONFIG.defense.wallTargetHits.rcl5_6
        : CONFIG.defense.wallTargetHits.rcl3_4;
  // core（结构叠盾）：只需撑过「周界已破 → 塔/defender 处理」窗口，
  // 打折防内圈盾与周界同价维护的经济黑洞。
  const scaled = role === "core" ? Math.round(base * CONFIG.defense.coreRampartFactor) : base;
  if (!underSiege) return scaled;
  // 受袭姿态：以真实威胁校准防御深度，和平期不为假想敌过度投资
  // （修墙能量 = 少升的 RCL）；官方上限 300M 封顶防溢出。
  return Math.min(scaled * CONFIG.defense.siegeWallMultiplier, 300_000_000);
}

/**
 * phase / waterlines / roles 共享的能量与编制源（单源约束）。
 * 提取为模块常量的原因：CONFIG 字面量内部无法引用 CONFIG 自身（TDZ），
 * 而 `CONFIG.economy.phase.investmentReserveFloor` 等字段按设计必须与
 * `waterlines.sprintStorage` / `sustainedStorage` / `roles.harvester.minCount`
 * 保持同一来源 —— 三个消费点引用同一常量，改一处即全链同步。
 */
const SPRINT_STORAGE_ENERGY = 50000;
const SUSTAINED_STORAGE_ENERGY = 10000;
const HARVESTER_MIN_STAFFING = 2;
/** 拓荒编队规模：实际孵化（expansion/state-machine）与成本估算（expansion.costModel）共源。 */
const PIONEER_WORKER_COUNT = 2;
const PIONEER_BUILDER_COUNT = 2;

export const CONFIG = {
  memory: {
    schemaVersion: 49,
    /** 数据族 TTL 表：每族 {maxAge, sweepPolicy}。
     * sweepPolicy: "ring"（定长环自动截断，容量 = maxAge ÷ 采样间隔，segment-store 推导）| "hook"（由既有清理钩子执行）。
     * maxAge 是观察窗口时长的**源**：ring 行的环容量由此推导（单一来源，不手工维护两套数值）。
     * hook 行的 maxAge 语义 = 该族的清理/轮换周期，钩子直接读值。 */
    ttl: {
      telemetryRing: { maxAge: 3000, sweepPolicy: "ring" },
      economyRing: { maxAge: 10000, sweepPolicy: "ring" },
      eventLogRing: { maxAge: 5000, sweepPolicy: "ring" },
      skipReasons: { maxAge: 500, sweepPolicy: "hook" },
    } as Record<string, { maxAge: number; sweepPolicy: "ring" | "hook" | "planned" }>,
    /** segment 配额表：id 唯一、≤10 active。
     * segment-store 消费本表 id；新增段必须在此登记并保持 ≤10。 */
    segments: {
      maxActive: 10,
      layout: { id: 0 },
      cpu: { id: 1 },
      eventLog: { id: 2 },
      economy: { id: 3 },
      // 4 预留。
      // 5: 情报玩家域冷存（月级 TTL，heap reset 后须存活）
      intelPlayers: { id: 5 },
      // 6–9 预留。
    },
  },

  kernel: {
    /** 硬上限以下保留的安全 CPU 余量。 */
    cpuReserve: 0.8,
    logErrors: true,
    /** 相同错误日志的最小重复间隔 tick 数。 */
    errorLogInterval: 25,
    /** 统一 Logger 级别门（OUT-OF-FREEZE 参数）。 */
    logLevel: "info" as "debug" | "info" | "warn" | "error",
    /** creep 被判定为卡位后重新寻路前的 tick 数。 */
    stuckThreshold: 2,
    /** 释放目标前的最大重新寻路次数。
     * 4（2026-08-31 从 2 调优）：RCL3 高密度交通期间 traffic-manager 需要多 tick
     * 仲裁才能解算所有意图，2 tick 不足导致频繁 Level 3 弃目标→TD-001 黑名单
     * 触发→任务 churn。4 tick 给 traffic 更多解算窗口，减少 pathFailure consec。 */
    repathLimit: 4,
  },

  /**
   * P3 物流请求池参数——阈值均为 tuning 候选。
   */
  logistics: {
    /** 请求 TTL（tick）：到期未被认领完成 → 出池 + RequestExpired 回执。 */
    requestTtlTicks: 300,
    /** 塔饥渴阈值（能量）：任一塔低于此值 → 收集请求整体提级 P0。 */
    towerStarveThreshold: 200,
    /** L2 池收缩门槛：风险缓冲（tick）低于此值 → 只保 P0/P1 请求。 */
    shrinkRiskBufferTicks: 400,
    /**
     * 路由缓存 TTL（tick）— 唯一来源，双消费方：
     * agenda-manager 的路径缓存失效窗 与 logistics-planner 的 RouteCache.sweep。
     * 两处曾各自内联 5000（"看起来一致但没有推导关系"），改同一字段防单侧改值漂移。
     */
    routeCacheTtl: 5000,
  },

  telemetry: {
    /** CPU 时序采样间隔（tick）。10 tick 一次 → 500 条 = 5000 tick 窗口。 */
    cpuSampleInterval: 10,
    /** 经济时序采样间隔（tick）。50 tick 一次 → 300 条 = 15000 tick 窗口。 */
    economySampleInterval: 50,
    /** 人口普查间隔（tick）。100 tick 一次，仅保留最新快照。 */
    populationInterval: 100,
    /** 差分事件检测随 telemetry-collector 同节拍运行（注册 interval = cpuSampleInterval），
     * 不设独立间隔字段 —— 旧 eventDetectionInterval 曾是无消费者的幻影登记。 */
  },

  tuning: {
    /** 调优引擎评估间隔（tick）。500 tick = 10 次 economy 采样窗口。 */
    evalInterval: 500,
    /**
     * 调优基线版本戳：CONFIG.roles 的 minCount/maxCount 基线调整时 +1 —
     * tuning-engine 检测不匹配即清空 Memory 存量覆盖，从新基线重新收敛。
     * 版本检查在 evalInterval 评估周期开头执行，升版后旧覆盖最长残留
     * 500 tick 才清（可接受，自调优会重新收敛）。
     * v2：tuning 闭环验证机制上线（pendingValidation/frozenParams/verifyDelay/
     * 人口合同前置/下调护栏/冻结复位基线）；升版触发 rooms 清空。
     */
    baselineVersion: 2,
  },

  cpu: {
    /** 各档位 bucket 阈值（降级立即生效）。 */
    tiers: {
      healthy: { min: 7000, recoveryHysteresis: 500, recoveryTicks: 20 },
      guarded: { min: 3000, recoveryHysteresis: 500, recoveryTicks: 20 },
      conserve: { min: 1000, recoveryHysteresis: 500, recoveryTicks: 20 },
      recovery: { min: 0, recoveryHysteresis: 500, recoveryTicks: 20 },
    },
    /** 各档位软/硬 CPU 上限比例（相对 Game.cpu.limit，0–1）— 比例化适配任意
     * CPU 限制（官服 20/私服 100/可变配额），数值反推自原 20 CPU 绝对值
     * （官服下行为零变化，私服高 CPU 下不再被静态值压死）。
     * 运行时 soft/hard = effectiveLimit × ratio（见 scheduler.CpuBudget）。 */
    limits: {
      healthy: { softRatio: 0.875, hardRatio: 0.96 },
      guarded: { softRatio: 0.8, hardRatio: 0.925 },
      conserve: { softRatio: 0.7, hardRatio: 0.85 },
      recovery: { softRatio: 0.6, hardRatio: 0.775 },
    },
    /** 【bucket 借用】bank 满时允许单 tick 超出 Game.cpu.limit 一截。
     * 为什么需要：实测常态 cpuAvg10=19.6 / cpuMax10=20.4 贴着 limit=20，而 bucket
     * 常年 10000 一分未动 —— 被拒的是 construction-manager / layout-planner /
     * room-observer / tactical-pipeline 这类"整批被拒就完全不干活"的突发型系统
     * （一个 500-tick 窗口里各 ≈262 次，即每 tick 都拒）。
     * 额度按 bucket 线性：≤fromBucket 借 0，≥toBucket 借满 maxCpu。
     * 下界 7200 > healthy 档地板 7000 —— 借用只存在于满仓区间；动用 bank 掉到 7000
     * 以下会先降成 guarded（比例收紧 + 借用同时归零），tier 门仍是唯一兜底，
     * 不再另造一层保护。上限只进调度器，**不进扩张/态势 ROI**（domain/strategy/
     * capacity.ts 仍按 min(cpuLimit, tickLimit) 算）：借来的是冲刺额度，
     * 不能当可持续产能去规划新房。maxCpu=0 即完全回到旧行为。 */
    borrow: {
      maxCpu: 6,
      fromBucket: 7200,
      toBucket: 10000,
    },
    /** 各档位允许的最大优先级。 */
    maxPriority: {
      healthy: 4 as Priority,
      guarded: 3 as Priority,
      conserve: 2 as Priority,
      recovery: 1 as Priority,
    },
    /** 自愿放血宽限窗口（tick）— generatePixel 后 tier 地板抬到 conserve 的时长。
     * pixel 吃光整个 bucket，但常态负载 2-5 CPU 时降到 recovery 是看门狗误判；
     * 700 覆盖 0→conserve 阈值(1000+滞回) 的自然爬升加数轮滞回等待，
     * 窗口内真实超支仍由逐 tick 硬上限兜底。 */
    pixelGraceTicks: 700,
    /** cadence 覆盖层：按系统名覆盖注册时的 interval（空=全用注册值）。
     * 真相源仍是各系统注册值；本表只做治理性覆盖，kernel 消费。
     * G6 降耗（10-23）：按现读 `cpuPerTickBySystem` 只放缓决策类系统，
     * 姿态/孵化/实验室的判定规则不变，仅更新节律延迟 ≤4～9 拍。 */
    cadenceOverrides: {
      "empire-strategy": 5,
      "spawn-manager": 5,
      "lab-manager": 10,
      // 远矿管理器单趟 ~10 CPU（interval 10 ⇒ 摊 1.0/拍），决策不要求 10 拍内；
      // 危险撤退由角色侧 per-tick 检测兜底，管理器只写 dangerUntil/道路计划。
      // 20→30（单趟实测已降到 ~7 CPU ⇒ 均摊 0.37/拍）。脱离/ROI 判决的延迟上限
      // 由 20 变 30 拍，对小时级决策无影响；角色侧危险撤退仍是每拍。
      "remote-mining-manager": 30,
      // 链接/侦察是 4 拍级延迟可接受的治理系统；construction-manager 保持 1
      // （实测：interval 5 会让 RCL2 紧急通道场景 500 拍内建不出 extension site）。
      // link-system 5→10 —— link 有 400~800 能量缓冲，source link 产 10/拍，
      // 10 拍窗口最多积 100，不会溢出；控制器 link 被 upgrader 连续抽，10 拍补一次足够。
      "link-system": 10,
      // room-observer **不得**在这里降频：observeRoom 的视野只存活下一 tick，
      // 且系统内部用绝对 tick 的 25/50 拍门。被覆盖成 5 时运行拍是 tick≡2 (mod 5)，
      // 与 tick%25==0 永无交集 —— 线上实测系统每 5 拍都在跑、observer 却一次都没请求过
      // （stats.observe 恒空、Power Bank/Deposit 永远进不了 intel）。系统自身只在到点拍做重活。
    } as Record<string, number>,
  },

  pixel: {
    /** Pixel 收割总开关 — **关闭**（2026-09-27 线上实测后重新关回）。
     *
     * 两条独立理由，任一都足以否决：
     * 1. reload death loop：generatePixel 吃光整个 bucket，若清零时刻恰逢 global reset
     *    （部署/迁移），bundle 加载成本 > tickLimit ⇒ 每 tick 加载即被杀、bucket 永不回充
     *    （线上实测 187+ tick 停摆）。
     * 2. 更贵的那条：bucket 在本仓库**首先是档位时钟**（healthy≥7000 / guarded≥3000 /
     *    conserve≥1000），借用额度只是附带的 6 点。一次放血=10000 全清，按 ~1.2/tick 的回血
     *    要 **1,500+ tick** 才爬回 healthy；这期间 layout-planner / room-observer 这类
     *    P3 系统几乎每 tick 被拒（实测 500 tick 窗口内各 478 次）。
     *
     * 曾试过"只在真富余时放血"的闸（`pixel-system.ts` 的 cpuMax10 判据），**已被线上否定**：
     * 放血前那段是 bucket=10000 + tier=healthy + cpu 12.7~15.4，峰值够不到 limit ⇒ 闸判"没在借用"
     * 而放行；同一段却有 18~19 项/tick 被拒 ⇒ 本帝国不存在"用不满产能"的自洽状态，
     * 拿被后果压下去的用量判富余是自证式读数。想要 pixel 收入，前提是先让 P3 不再被常态拒。 */
    enabled: false,
    /** 生成一个 pixel 的 bucket 成本 —— 引擎常量 PIXEL_CPU_COST（实测本服 10000，
     * 取自 @screeps/common/lib/constants.js）。
     *
     * 这里不再提供 bucketReserve：bucket 上限就等于生成成本，"生成后仍保留 N 点缓冲"
     * 在数学上不成立。旧配置 `门槛 = 10000 + 3000 = 13000` 恒不可达，pixel 从未生成过，
     * 连带让"自愿放血宽限"整条链（pixelAt → scheduler tier 地板）零执行。
     * 放血后的降档风险改由 CONFIG.cpu.pixelGraceTicks 承担。 */
    cpuCost: 10000,
  },

  spawn: {
    /** body 替换窗口：ticksToLive <= body.length * 3 + 15（+ 路程项，见 demand.needsReplacement）。 */
    replaceBuffer: 15,
    /** 孵化请求被隔离前的最大重试次数。上调至 12：给能量低谷更多重试余量，
     * 避免 normal 态因瞬时 energyAvailable 跌破最小 body 成本而连续失败、误触
     * purge→隔离（配合 spawn-manager 采集角色永不隔离，进一步降低非采集角色误 purge）。 */
    maxRetries: 12,
    /** 为 P0 恢复 body 预留的最低能量。 */
    recoveryEnergyReserve: 200,
    /** Phase 2：常态预留（非 P0 请求的可支付上限），按房容量 25% 钳制。 */
    energyReserve: 1200,
    /** P3 风险预留门槛：风险缓冲（断供耐受 tick 数，economy 瘦快照 rb/10）低于此值时，
     * 非 P0 孵化预算额外扣除 recoveryEnergyReserve——RCL4+ storage 经济的排产预留
     * （冷启动崩塌对策）。仅合同储备 >0 的房间生效。 */
    lowRiskBufferTicks: 400,
    /** P3 预测性替换预留（Reservation①前馈）：采集者 TTL 低于此值即视为「替换窗口开启」，
     * 非 P0 孵化预算扣 recoveryEnergyReserve——防「替换潮来临前 P2 支出抽干
     * 孵化现金」（低容量房无合同储备口径时的前馈形态）。 */
    replacementHorizonTicks: 600,
    /** 饥饿降级的最低 body 成本地板：无地板会在能量低谷铸出残废 body（如 1C1M
     * distributor），其存活整个生命周期 → 吞吐塌方 → 自强化回路。降级产物低于
     * 地板继续排队等能量；生存降级路径（P0/bootstrap/recovery）豁免，保「速出保命」。 */
    starvationDegradeFloor: 300,
    /** Distributor 升编趋势确认窗口（tick）：孵化瞬间抽干 spawn/ext 的 fillTarget
     * 尖峰是日常工作信号而非缺员信号；扩编必须等需求持续此窗口才生效 — 防一次
     * 50 tick 瞬时尖峰换来多个活 1500 tick 的常驻编制。补足 minCount 地板与缩编
     * 不受确认约束。 */
    distributorScaleUpDelay: 150,
    /**
     * 孵化请求 TTL：cleanQueue 按 expiresAt 清超期请求，防需求消失后的 stale 请求
     * 永久排队。需求仍在时下一 tick 以同 key 重建（hasRequest 守卫解除）。
     * 硬约束：必须大于 trySpawn 的饥饿降级窗口（P1 饥饿 ≈100 tick、P2 ≈540 tick）—
     * 否则请求在降级触发前被清除重建、createdAt 重置，饥饿计时器永远归零 → 重新
     * 引入「等满配 → 永远凑不够」死锁（W37S58）。
     */
    requestTtl: 1000,
    /** upgrader 平滑补员的「健康窗口」——ttl 低于此值的 upgrader 不计入编制，
     *  提前请求替补，避免同批死亡后集中补员造成 129 拍孵化 + 通勤的升级断档。
     *  取值 400 ≈ 3 个孵化周期（body 43 件 × 3 = 129）＋通勤余量；重叠期最多 1-2 只。 */
    upgraderReplaceHorizon: 400,
    /** linkKeeper 固定核心区，5 件身体孵化 15 拍；补位窗口只覆盖孵化，不制造长期双 keeper。 */
    keeperReplaceHorizon: 15,
  },

  /**
   * 工作模式的效用仲裁（utility arbitration）。
   * 动作链是「第一个可执行者胜」，每新增需求都要插到链上正确位置，插错就饿死链尾
   * （feed 车道、builder 常规修路、hauler 的 lab 供料都因此被遮蔽）。
   * utility 模式在每个决策点给所有可执行候选打分，按「价值 × 老化」选最高者；
   * 只作用于 work 模式，acquire 保持链式（取能的安全次序不允许被分数改写）。
   * 回退：把 RolePolicy.arbitration 改回 "chain"（默认），或整体置 enabled=false。
   */
  arbitration: {
    /** 总开关：false 时所有角色退回链式（唯一回滚通道，无需改角色文件）。 */
    enabled: true,
    /** 决策间隔（tick）：两次完整评分之间只复核当前任务，避免每 tick 全量扫描。 */
    decisionInterval: 5,
    /** 承诺窗（tick）：当前任务在窗内获得 stickyBonus，防振荡/减少来回通勤。 */
    dwellTicks: 40,
    /** 承诺窗内的得分加成。 */
    stickyBonus: 1.35,
    /** 老化上限（tick 当量）：被饿死的候选按 1 + neglect/agingDivisor 提权，最高 3 倍。 */
    agingCap: 200,
    agingDivisor: 100,
    /** 切换余量：当前任务仍可执行时，新任务得分必须超过 current × 此值才换。 */
    switchMargin: 1.15,
  },

  movement: {
    /** 本地寻路的 maxRooms。remote 角色未来通过 route/waypoint 跨房，本地任务始终为 1。 */
    localMaxRooms: 1 /**
     * Traffic Manager 总开关。开启：角色只登记移动意图，tick 末后置系统按房集中
     * 解算（同格仲裁/对向换位/推挤静止者/锚定豁免）后统一签发 move，
     * yield/pull 旧让路机制同时短路禁用（双仲裁并存会互相打架）。
     * 关闭：登记函数直通引擎 move（完全恢复旧行为），后置系统空转 — 唯一回滚通道。
     */,
    trafficManager: true,
    /**
     * 移动/锚定优先级表 — 数值越大越优先；同格争抢高优者胜，推挤仅当移动方严格大于阻挡方。
     * flee 逃命高于一切（被堵住 = 死亡）；anchorMiner 让出矿位 = 采集吞吐崩塌；
     * work/anchorStation 携能交付与站桩同档 — 绕行代价远小于让出工作位；
     * stuckEscalation 卡位升级 — 连续卡住的移动方临时高于站桩者，可把占住目标格的
     * 站桩 creep 推到相邻格（站桩者移一格无损失，卡死者不解锁=永久空转）；
     * 低于 anchorMiner：站桩矿工永不被挤走（矿位让出=吞吐崩塌），低于 flee（逃命最高）。
     * acquire 空载被挤一格无损失；commute 跨房通勤；parked 待命者最该被推开。
     */
    trafficPriority: {
      flee: 100,
      anchorMiner: 90,
      stuckEscalation: 70,
      work: 60,
      anchorStation: 60,
      acquire: 40,
      commute: 30,
      parked: 0,
    },
    /**
     * 动态目标寻路限频。根因：traffic 模式下
     * registerStepViaPathfinder 的缓存 key = 目标精确格 + 路网 revision，
     * 动态目标（flee 逃逸点/追击 hostile/跟车目标）每 tick 变化 → 缓存必 miss →
     * 每 tick 每 creep 一次 PathFinder.search（战时 10 creep 同时 flee ≈ 10-30 CPU，
     * 直接爆 hard limit）。
     *   档 1 quantizeDynamicTarget：3×3 区块 key 替代精确格，区块内移动不触发重寻路。
     *     （注：字段名含 "Dynamic" 但实现不区分动静态目标 — 静态目标同样量化，
     *     同区块相邻静态目标可能共享 key 错走 1 tick，路径耗尽后自愈；改名涉及
     *     6 处测试与运行时配置兼容，收益不抵成本，以注释澄清而非改名。）
     *   档 2 dynamicRepathInterval：同一 creep 两次 search 最小间隔，冷却内沿旧路径走一步。
     *   档 3 maxSearchesPerRoomPerTick：每房每 tick search 上限（战时保险丝，
     *     0=不限制），超预算意图降级为「沿旧路径走一步」或「原地让行」，
     *     遥测记 path-budget skip。
     * 驻留量化在 1-2 格微操场景路径略钝 — 可接受，flee 场景活下来优先于路径最优。
     */
    quantizeDynamicTarget: true,
    dynamicRepathInterval: 3,
    // 审计修复：默认从 0（关闭）改为启用 —— 原配置使「战时保险丝」缺位，
    // 且 L0 直算路径不受限频。20 ≈ 常态新算需求上界（三级缓存命中为主、
    // miss 稀疏），集体失效时刻封顶单房 search 数，溢出意图降级让行，
    // 下 tick 自然补齐。设回 0 可恢复不限流（不推荐）。
    maxSearchesPerRoomPerTick: 20,
    /**
     * 帝国级 PathFinder 预算（A 层）。每房 maxSearchesPerRoomPerTick 只限次数，
     * 不构成帝国总 CPU 上限 —— 同样次数的 search 成本随 maxRooms/矩阵大小浮动，
     * 且 ops 单价随服务器浮动。本账本覆盖全仓所有 PathFinder.search 入口
     * （统一走 kernel/path-budget 的 budgetedPathSearch，其余直调被静态守卫测试拦截）。
     * enabled=false 仅关闭帝国额度闸，显式 maxOps 与观测账本仍然生效。
     */
    pathBudget: {
      /** 总开关。false = 不执行帝国 ops/CPU 闸（显式 maxOps 与观测账本仍生效）。
       * true：2026-12-04 依据私服 1.6 万 tick 基线批准 —— 边际单价 0.0011-0.0021
       * CPU/op（覆盖 0.002 预扣）、常态负载 ~67 ops/tick ≪ 40000、p95 8-12/100、
       * bucket 满、tailDrop 零。回退条件：flee 失败 / 持续 stuck / 关键通勤受阻 /
       * CPU 或 tailDrop 恶化 → 改回 false。 */
      enabled: true,
      /** 每 tick 帝国 search ops 总预算（单位 ops，非 CPU）。引擎近似「1 op ≈ 0.001
       * CPU」只是上界口径，实际单价以 stats.pathBudget 的 ops/cpu 两列现场校准。
       * 40000 ≈ 20 次满档（2000 ops）search；0 = 不限制。2026-12-04 批准。 */
      maxOpsPerTick: 40000,
      /** 关键通勤保留额度（单位 ops）：commute/emergency 可用全额预算，
       * normal/optional/intel 只能用扣除本额度后的余额 —— 防止低优先级搜索
       * 先耗尽总额度、挤占后到的关键通勤（系统调用次序不应决定通勤能否成行）。
       * 8000 ≈ 4 次满档通勤 search。2026-12-04 批准。 */
      commuteReservedOps: 8000,
      /** 单次 search 的预估 CPU 单价（CPU/ops）：官方近似 ~0.001 上浮一倍保守
       * 系数 —— 用于「余量 − maxOps×本值 ≥ 地板」的单次搜索准入判定，保证单次
       * search 不会把当拍余量打穿地板。私服实测：短搜索固定开销 0.006-0.008/op，
       * 满预算大搜索边际 0.0011-0.0021 —— 预扣公式按最坏满档校准，维持 0.002。
       * 2026-12-04 批准。 */
      cpuPerOpsEstimate: 0.002,
      /** 非 emergency 级请求的 CPU 余量地板（单位 CPU）：min(limit, tickLimit) −
       * getUsed() 扣除单次预估成本后低于此值时 commute/normal/optional/intel
       * 拒签（沿旧路径/直走降级），emergency 仍按其地板判定。2026-12-04 批准。 */
      cpuHeadroomFloor: 3,
      /** emergency 级的绝对余量地板（单位 CPU）：余量扣除单次预估成本后低于此值
       * 连逃生 search 也不放行（降级移动仍可用，避免 CPU termination）。
       * 2026-12-04 批准。 */
      cpuEmergencyFloor: 1,
      /** 单次 search 的显式 maxOps 分档（单位 ops）。emergency/commute/normal/
       * optional 与引擎「不传 maxOps 时的缺省 2000」对齐 —— 行为不变、显式化
       * 以便预算可核算；intel（room-observer 情报评估）沿用其原有显式 4000。 */
      maxOpsByTier: {
        emergency: 2000,
        commute: 2000,
        normal: 2000,
        optional: 2000,
        intel: 4000,
      },
    },
  },

  construction: {
    /** 常态建造跑动间隔（tick）。紧急重建（spawn/storage/tower/source container
     * 缺失）不受此限、仍每拍跑。实测 construction-manager 每拍实付 0.318 CPU（含
     * queue sync + 门禁 + site 创建），是 G6 缺口（12.8→12.0）里的最大实时项；
     * 常态下 site 创建延迟 2 拍对 builder 无感（interval=5 回归只发生在
     * 把**紧急**也降频时）。 */
    normalInterval: 3,
    /** 每房最大活跃建造 site 数（普通）。3：让 priority-1 的 controller container
     * 无需等待 extension 完工即可插队入场，加速 RCL2→RCL3 站桩升级链路成型。 */
    maxNormalSitesPerRoom: 3,
    /** 每房道路专用 site 名额 — 独立于普通名额，保证走廊路能与 extension 并行建造，
     * 不被 priority 3 饥饿永久挤占。 */
    maxRoadSitesPerRoom: 2,
    /** 每房 wall 专用 site 名额。周界硬墙走此额度，与 rampart 同类独立计额。
     * 硬墙不衰减（自有房 constructedWall 无 decayTime），同样血量是一次性投入，
     * 因此周界主体用 wall、只在物流必须穿越处留 rampart 通行口。 */
    maxWallSitesPerRoom: 2,
    /** 每房 rampart 专用 site 名额 — 核心覆盖 rampart + min-cut 有结构位置的 rampart，
     * 与 wall 同类独立计额，不与 normal/road 竞争。 */
    maxRampartSitesPerRoom: 2,
    /** 每房额外允许的关键 site 数。 */
    maxCriticalSitesPerRoom: 1,
    /**
     * normal / development 车道的活跃 site 上限（名字直说它管什么：7 个名额）。
     * 取值理由：容纳 3 extension + 2 road + 关键 container（source/controller）并行，
     * 避免被毁的 source container 重建被占满名额而阻塞。
     *
     * **它不是"帝国土地总数"的不变量** ——
     * 生效点是 `domain/layout/validation.ts` 规则 6（`globalSiteCount >= maxNormalLaneSites
     * → "site-limit"`，`globalSiteCount` 由 kernel 按各房 `myConstructionSites` 求和，
     * 再加 remote 侧在挂数），而各独立车道（critical / storage / source container /
     * road / wall / rampart）走**每房**配额、emergency 重建道完全不查本值。
     * 所以帝国总 site 数可以合法地超过 7：实测 2 房 8 个（storage×2 + tower×2 +
     * extension×2 + container×2），设计上的量级是 `7 + 房数 × 3`（额外车道各 1/房）。
     * 曾有一条 e2e 断言把"总数 ≤ 7"当不变量而长红 —— 那是断言写错了对象，不是配额漏查
     * （现由 `tests/e2e/scenarios/26-site-quota.test.ts` 按上面的真不变量钉住）。
     * 不改成真全局上限的理由：把关键基建挤进同一个名额池，正是注释里那句"被毁的 source
     * container 重建被占满名额而阻塞"要避免的事故形状。
     * （旧名 maxGlobalSites —— "global" 一词让人反复把 7 读成帝国总量，故改。）
     */
    maxNormalLaneSites: 7,
    /** 永久位置冲突任务的黑名单冷却（tick）：blocked 任务连续 3 次 ERR_INVALID_TARGET
     * 被清除后其 key 入黑名单，冷却期内规划器不得重新入队 — 否则「入队 → blocked →
     * 删除 → 再入队」无限空转。10000 给足冲突源（如玩家手工建筑）被移除的时间。 */
    blockedRetryDelay: 10000,
    /** 道路维修判定的血量比例阈值：repairRoads 动作与 builder 维修需求信号共用，
     * 保证「何时算需要修」口径一致。0.4 在任何地形下给约 20000 tick 修复窗口。 */
    roadRepairThreshold: 0.4,
    /**
     * Phase C：低储期的常规修路进场线（更严格）。storage 能量 < sprintStorage(50K) 时，
     * 常规修路只接 hits < 此比例的道路，把 16W builder 的维修支出让给 storage 回血。
     * W8N3 实测：132/134 条路受损、1 只 16W builder 满速维修 ≈ 16 e/t，
     * 正好抵消全部采集净流入（storage 67K→47K），闩锁永远回不到 100K。
     * 急救档（<15%）不受此限：塌路重建成本约 6 倍且占建造名额。
     */
    lowStorageRoadHits: 0.3,
    /** 维修驱动 builder 的道路数门槛：待修道路达此数量时，即使无建造 site 也维持
     * 1 个 builder 巡修。成熟房 site 归零 → builder 消亡而塔不修路，道路只能塌毁
     * 重建（耗能约为持续维修 6 倍，且窗口期物流减速）。3 条起孵避免为单条路养 builder。 */
    roadRepairBuilderFloor: 3,
    /** 孤儿工地清扫间隔（tick）：低频遍历 Game.constructionSites（全局、无视野也可
     * remove），清掉「既非我方殖民地、又非活跃远矿目标、又非当前扩张目标」房间的工地。 */
    orphanSweepInterval: 100,
    /** construction-manager 跳过原因结构化日志的输出间隔（tick）。
     * 跳过计数按此窗口聚合输出一条日志后清零（heap L1 — 不进 Memory）。 */
    skipReportInterval: 100,
    /** 队列治理：每房 buildQueue 背景任务（priority >= 2）硬上限。
     * P0/P1（生存 + 关键发展：spawn/container/extension/tower）不受此限 —
     * 上限只约束道路/防御等背景任务的无限追加（layout 重规划防膨胀）。 */
    maxBackgroundQueuedPerRoom: 16,
    /** 队列治理：queued 任务最大等待年龄（tick）。超龄且 priority > 0 的
     * 任务被清除（不进黑名单 — 超龄≠永久无效），规划器下周期可重新入队。 */
    maxQueuedTaskAge: 3000,
    /** 关键发展通道能量地板（绝对值）：RCL2-3 extension/controller container
     * 在门禁被 claimSecure/pressure/conserve 拉闸时仍可建 site 的最低能量储备。
     * 独立于门禁的 60% 容量梯度阈值 — 那个阈值正是 RCL2 停摆的拉闸点之一。 */
    developmentLaneEnergyFloor: 150,
    /** 关键发展通道适用 RCL 上界（含）：RCL2-3 生效，RCL4+ 有 storage/emergency
     * 通道接管，extension 回归常规门禁。 */
    developmentLaneMaxRcl: 3,
    /** 常规门禁能量地板的绝对上限（energyAvailable 达到它即可通过能量一项）。
     *
     * 门禁本身按容量比例随压力线性抬升（0.3 以下 60% → 0.8 以上 90%，见
     * `domain/construction/queue.ts`），这个值只负责不让大房为了建房等到接近满仓：
     * RCL8（容量 1800）在压力 0.8 时要 1620，比一次普通建造的成本还高。
     * 旧写法是 `min(容量×比例, buildEnergySurplus + recoveryEnergyReserve)`，
     * 那两项相加 = 400，于是容量 ≥ 667（RCL3 起）的房永远卡在 400，
     * 压力梯度整段失效 —— 拿两个不相关的常量凑出一个上限，是它一直没被发现的原因。
     * 1200 ≈ RCL6 容量(1300) 的 90%，即梯度对小中房全程有效，只在大房封顶。 */
    maxEnergyFloor: 1200,
  },
  layout: {
    /** 布局模式：constraint = 约束推导放置（默认），template = 固定模板（compact-core-v2，fallback）。 */
    mode: "constraint" as "template" | "constraint",
    /** 布局规划器的重规划间隔（tick）。
     * 50→100。布局只在 RCL 变化/人工 proposed/nextPlanTick 到期时重算，而 RCL 变化
     * 走 shouldPlan 的即时触发分支（不受本间隔限制）⇒ 翻倍只是让「无变化的周期重扫」
     * 减半。实测 layout-planner 均摊 0.41 CPU/拍（两房 4-stage 规划），是本轮 G6 缺口
     * （usage 12.8→12.0）里最大的一块可削项之一。 */
    planInterval: 100,
    road: {
      /** 采样窗口内位置被判定为高频的最小通行次数。
       * 5：RCL2-3 仅 2-3 个 hauler 时每格每窗口约 3-6 次通行，阈值 10 会让最该修路的
       * 早期修不出路；双窗口要求防瞬时尖峰误判。 */
      minTraffic: 5,
      /** 每房最多返回的道路候选数。 */
      maxCandidates: 5,
      /** 候选位置到高价值端点（source/spawn/storage/controller）的最大曼哈顿距离。 */
      maxDistanceToEndpoints: 10,
    },
    /** 锚点评分权重 — 唯一生产默认值来源（类型契约见 anchor-selection.ts 的 DEFAULT_WEIGHTS 投影）。
     * 语义：地形平坦度最重要（openness 正权），blockedCells 强惩罚；source/controller 距离为负权（越近越好）。 */
    anchorWeights: {
      /** 核心 5×5 开放度权重（Distance Transform 值）。 */
      openness: 5,
      /** 到所有 source 平均距离权重（负 = 越近越好）。 */
      sourceDist: -2,
      /** 到 controller 距离权重（负 = 越近越好）。 */
      controllerDist: -1.5,
      /** 到最近出口距离权重（正 = 越远越安全）。 */
      exitDistance: 2,
      /** 核心 7×7 内被阻挡格数权重（强惩罚）。 */
      blockedCells: -3,
      /** 到 mineral 距离权重。 */
      mineralDist: -0.5,
    },
    /** 走廊路规划参数。 */
    corridor: {
      /** 单次规划最多入队的道路格数 — 分段铺设，避免一次性占用过多 builder 拖慢 RCL 冲刺。 */
      maxRoadsPerCycle: 12,
    },
    /** 约束推导放置算法参数。 */
    placer: {
      /** 核心区域搜索半径（与 compact-core-v2 的 ±6 外环对齐）。 */
      maxRadius: 7,
      /** 最低开放度门槛（确保结构周围有走道）。 */
      minOpenness: 2,
      /**
       * 密封守卫容忍度：type → 允许「正交全堵但斜向可达」的容忍格数。
       * extension 容忍 1：破碎房最后几格正交常被占满、斜向仍可站（transfer 射程 1
       * 含对角），严格正交守卫下 RCL7/8 批次永远放不下 → 静默缺建（W7N3 实证 ext 41/60）。
       */
      sealTolerance: {
        // "extension" === STRUCTURE_EXTENSION（引擎常量是字符串字面量）；
        // 不用计算属性引用全局常量 —— vitest node 环境无 Screeps 运行时全局。
        extension: 1,
      } as Readonly<Record<string, number>>,
    },
    /** 动态防御工事生成参数（task-factory 扇区防御线；消费方 defense-planner）。
     * 归 layout 而非 defense 的原因：这是布局生成参数（往哪放、放多少），不是运行时防御策略。 */
    defense: {
      /** 开始建造防御工事的最低 RCL。RCL3 =「刚有 Tower 但无 rampart」的最脆弱窗口期。 */
      minRcl: 3,
      /** 防御线半径 — 核心向外第几格放置 rampart 线（越大 = 敌人越早被拦截）。 */
      defenseRadius: 7,
      /** 每条防御线的 rampart 数量（垂直于出口方向排列）。5 格形成连续封锁面（旧 3 格宽出口可绕行）。 */
      lineLength: 5,
      /** 单次规划最多生成的防御线数。2 条线提供纵深，首线被破后第二线为 tower 争取输出窗口。 */
      maxLinesPerCycle: 2,
    },
  },

  assignment: {
    /** 本地任务租约时长（tick）。50 tick 给足单趟通勤 + 工作时间（builder 从
     * storage 取能走到工地可能要 20+ tick）；20 tick 的 lease 会在通勤途中过期，
     * 导致每 tick 重分配 — creep 在「摇摆」。仅在条件真正变化时才重分配。 */
    leaseDuration: 50,
    /** 能量低于此阈值时触发紧急抢占 — 释放普通任务转为 fill。 */
    emergencyFillThreshold: 300,
    /** 单个 source 最多可同时分配的矿工数（maxWorkers 语义 = creep 数而非目标 WORK 数）。
     * 近似「可站矿位」上限：一个饱和矿工即可采空 source（10/tick），3 为安全上限，
     * 既容纳早期小矿工多开，又杜绝 RCL7-8 时 5-8 个大矿工挤一个 source 过采/堵位。 */
    maxMinersPerSource: 3,
  },

  economy: {
    /** lab 搬运需求表 TTL（tick）。lab-manager 每 10 拍才发布一次需求表，
     * 而 supplyLabs 原先要求 `tick === Game.time` ⇒ lab 供料每 10 拍只有 1 拍可达
     * （结构性断供，与 fillStorage 遮蔽叠加）。20 拍覆盖两个发布周期；执行侧仍会按
     * lab 当前容量 clamp，陈旧需求不会超灌。 */
    labDemandTtl: 20,
    /** 扩张推进态的升级预留净流（e/tick）。**仅在**本房 RCL≥7 且存在
     * `isExpansionPushPlan` 计划（WAITING_EXECUTION/EXECUTING——只认资源已被
     * 真实占用的状态，EVALUATED/READY/APPROVED 是纸面候选、零占用不算，见
     * plan.ts 语义契约）时，升级刹车从 0 抬到本值——把盈余留给扩张门 G4。
     * 2026-11-08：5 → 2，与 G4 `minNetFlow` 同步。实测 W8N3 净流在 5.1 附近抖动，
     * 一个 EVALUATED 的 W6N1 计划把升级刹车钉在 5 ⇒ 每次升级消耗把净流压到 4.x
     * 就触发 gate 关闭、停升，随后净流回升又开 —— progress 被切成 0.2/tick 的碎拍。
     * 两处门槛必须同源：G4 既然接受 2 以上就算"有盈余"，升级就不该在 2–5 之间被误杀。 */
    upgradeReserveNetFlow: 2,
    /**
     * 关闸后的最短保持期（tick，100 的整数倍）。默认 1200 = 12 个量子。
     * 依据：一个「取能→通勤→站桩」循环实测下限 518 拍（冷孵）～600+ 拍，而已证明有效的
     * 生产窗是 1,076 拍 —— 保持期必须跨过循环下限，否则"开闸"在生产上等于没开
     * （现网实测开闸窗 80–100 拍时产出恒 0，窗 1,076 拍时产出 47/拍）。
     */
    brakeMinClosedTicks: 1200,
    /** 开闸后的最短保持期（tick）。默认 1200。
     * 这条牺牲的是保护灵敏度，换来的是「窗口可用性」：不加的话 Σ 在 0 附近摆时，
     * 开闸后 100 拍就会被再次关死，与改造前同病。代价可量化 —— 延迟关闸至多
     * 1,200 拍 × 升级支出 ≈8 e/拍 ≈ 9,600 e，对现网 storage ≈40 万是 2.4%。 */
    brakeMinOpenTicks: 1200,
    harvestWorkingParts: 5,
    /** 物流配额归一化的基准运力（6 CARRY = 300）：hauler 的 container 积压启发式
     * 与 distributor 的 fillTarget 折算均按此标定；实际运力更大时头数折减、更小时
     * 扩编 — 消除「body 随容量长大而配额公式不变」的头数浪费。 */
    referenceCarryCapacity: 300,
    /** 触发紧急升级的控制器 ticksToDowngrade 阈值（迟滞进入阈值）。 */
    controllerDowngradeThreshold: 10000,
    /** controllerDowngradeRisk 迟滞退出阈值 —— ticksToDowngrade 回升到此值以上才退出风险状态。
     * ⚠️这是「高水位房间」的口径：引擎 CONTROLLER_DOWNGRADE 表非单调（RCL1/3=20000、
     * RCL2=10000、RCL8=200000），所以 room-state 会把这对阈值按 `cap/exit` 折进本级值域
     * （RCL2 ⇒ 进入 6667 / 退出 10000）。不折算的话退出线高于本级上限 ⇒ 按构造不可达，
     * 每个 RCL2 房间永久「保级态」（线上实证 W38S56）。 */
    controllerDowngradeExitThreshold: 15000,
    /**
     * claim-secure 护栏「进入」阈值（controller ticksToDowngrade）：RCL<4 无 storage
     * 缓冲的新房，ttd 低于此值即进入「保级优先」态 —— 比 controllerDowngradeRisk(10000)
     * 更前置，把能量预留给 upgrader 防降级，而非等降到 10000 才反应。迟滞退出见下。
     */
    claimSecureEnterTtd: 15000,
    /**
     * claim-secure 护栏「退出」迟滞阈值：ttd 回升到此值以上才解除（双门槛防振荡）。
     * ⚠️不是「所有房间的最大 ttd」：引擎 CONTROLLER_DOWNGRADE 表里 RCL1/RCL3 才是 20000，
     * **RCL2 的上限只有 10000** ⇒ 直接用 20000 当退出线时，每个 RCL2 新房永久处于「保级优先」
     * （developmentGate 对每条 road 返回 "claim-secure"，建造道被拉闸到 RCL3 才解）。
     * 故 computeClaimSecure 收下 levelCapTicks 并按 `cap/exit` 折带（RCL2 ⇒ 进入 7500 / 退出 10000）。
     */
    claimSecureExitTtd: 20000,
    /** 升级功率控制（storage 水位驱动 + WORK 部件限速）。 */
    /** 升级功率控制（storage 水位驱动 + WORK 部件限速）。 */
    upgrade: {
      /**
       * RCL8 是否继续升级以累计 GCL。
       *
       * Screeps 中 RCL8 房间的 controller 仍接受 upgrade，能量按 1:1 计入 GCL 进度，
       * 是扩大房间上限的唯一增长通道。旧实现按「RCL8 满级后升级零收益」直接停供
       * （demand 停孵 + upgrader gate 停烧 + controller link 目标 0），把这条通道关死。
       *
       * 开启后：RCL8 与 RCL<8 共用 storage 水位分级供能；引擎 15 energy/tick 上限
       * 由 maxWorkParts 折算成 upgrader 编制上限（15W body → 1 只），不会过量占人。
       * 关闭后回到旧行为（仅降级风险时保级小水位）。
       */
      gclUpgrade: true,
      /** RCL8 时引擎硬限制（15 energy/tick），RCL<8 时无引擎上限。
       * 此值仅在 RCL8 时生效，用于匹配引擎硬限制；RCL<8 时不限速——
       * upgrader 数量由 storage 水位 + economyPressure 驱动的 demand 逻辑自然调节。
       * 参见 demand.ts 中的 maxCountByWork 逻辑（RCL<8 时不禁用）。 */
      maxWorkParts: 15,
      /** upgrader 单次从 storage 取能上限（防止 storage 突降触发 economyPressure）。
       * 单向律下 storage 的长途读侧是 porter，此额度由 porter 取能水位表使用。 */
      perTickWithdrawLimit: 500,
      /** 低水位档（storage ≥ upgradeEnergyFloorStorage 但 < sustainedStorage）单次取能上限。
       * 比 perTickWithdrawLimit 更紧：库存薄时涓流补站，避免一趟抽走大半库存。 */
      lowWaterWithdrawLimit: 200,
      /** storage 净流失率上限（E/tick，正值=流失）：跨 tick prev-cur > 此值
       * 且低水位（< sustainedStorage*2）时停止从 storage 取能，让 storage
       * 回血；降级风险时豁免（保级优先）。读侧为 porter 取能水位表。 */
      drainRateLimit: 5,
    },

    /**
     * storage 能量水位表 — 全帝国 storage 消费点（升级/工业/lab/修墙/塔/危机相位）
     * 取水位的唯一取数家。绝对刻度阈值不随容量缩放，同一数值在不同规模房间
     * 语义会漂移（distributorTiers 与 GCL 门禁都踩过）；比例刻度以引擎总容量为归一基准。
     */
    waterlines: {
      /** storage 能量 ≥ 此值且 pressure ≤ 0.3 时进入升级冲刺（燃烧库存换 RCL 复利）。
       * 与 economy.phase.investmentReserveFloor 共源（SPRINT_STORAGE_ENERGY）。 */
      sprintStorage: SPRINT_STORAGE_ENERGY,
      /** richStorage 闩锁的恢复水位。低于 sprintStorage 停升级/工业，
       *  必须回到此值才恢复，避免 50K 阈值每 tick 穿越的振荡。 */
      richStorageResume: 100000,
      /**
       * Phase D：升级（GCL）专用恢复线。
       *
       * 旧的单一 100K 恢复线把「升级 / lab 反应 / 修墙」绑在一起：三者收益完全不同，
       * 却共用同一个开关。双 source 房净盈余只有约 3–4 e/t，永远到不了 100K
       * （W8N3 实测 5–6 万反复振荡），于是升级被永久关死；而 W7N2 有 50 万时
       * 三闸全开（15+16+e/t），把库存烧到 7.4 万。
       *
       * 分级后：升级 60K 就恢复（长期复利，最该优先），lab 55K，修墙 300K。
       * 停线仍统一为 sprintStorage(50K)，形成 10K/5K/250K 的回差。
       */
      gclResumeStorage: 60000,
      /**
       * Phase D：RCL8 的 lab 反应恢复线。
       *
       * RCL<8 不走这条回差，而由 room-state 使用 sustainedStorage(10K) 单门槛；
       * 幼房反应成本仅约 1–3 e/t，50K/55K 会让 RCL6–7 的工业链长期停摆。
       * RCL8 仍保留 sprintStorage(50K) 停 / labResumeStorage(55K) 复的回差。
       */
      labResumeStorage: 55000,
      /** storage 能量 ≥ 此值时维持大 body 满功率升级（≈ 盈余全喂 controller）。
       * 与 economy.phase.bankruptReserveFloor 共源（SUSTAINED_STORAGE_ENERGY）。 */
      sustainedStorage: SUSTAINED_STORAGE_ENERGY,
      /**
       * 深贫困地板：storage 低于此值时，远矿编制连替换与一次性军事投资（coreClearer）
       * 也停 —— 维持成本会把 storage 继续往下拉（2026-10-24 现场：2,886 storage 时
       * 替换仍在补员，越补越穷）。是消费降级链位于 low(2k) 与 sustained(10k) 之后的
       * 最后一档，仅 poverty gate（远矿首孵/扩编/替换与 coreClearer 门）使用。
       */
      deepPovertyFloor: 4000,
      /**
       * RCL8 冲 GCL 的容量比例富线（占总容量比）：**RCL8 专属** — RCL<8 的
       * upgrade 是房间刚需（升 RCL 本身），沿用绝对刻度低线；RCL8 的 upgrade
       * 只产出账号级 GCL，是奢侈品，必须等 storage 真正富余：
       * ≥ gclPushStartRatio(50% = 500K/1M) 才开冲，跌破 gclPushStopRatio
       * (30% = 300K) 停冲。旧绝对刻度 50K 只有总容量的 2%（20 倍差），
       * 等于常年裸奔冲 GCL，把 PB 任务（36K/次）、war 储备、boost 能量
       * 的池子抽在警戒线上。比例刻度随引擎容量自缩放。
       */
      gclPushStartRatio: 0.5,
      /** RCL8 冲 GCL 的停冲水位（占比）— 与起始线构成 20% 容量回差防振荡。 */
      gclPushStopRatio: 0.3,
      /** upgrader 允许工作前的最低 extension 能量（RCL1-3）。 */
      upgradeEnergyFloor: 300,
      /** upgrader 允许工作前的最低 storage 能量（RCL4+）。 */
      upgradeEnergyFloorStorage: 1000,
    },
    /**
     * 殖民相位（ColonyPhase）评估参数 — 唯一生产默认值来源。
     * 类型契约由 domain/economy/phase.ts 的 `DEFAULT_PHASE_OPTIONS: PhaseOptions = CONFIG.economy.phase`
     * 静态校验（缺字段/类型不符即编译失败）；字段单位与迟滞语义的详细标定理由
     * 见 PhaseOptions 接口注释，此处仅保留单位/语义摘要。
     */
    phase: {
      // ── 偿付维度（drainScore，0..100 分）──
      /** 赤字分数 ≥ 此值进入 crisis（分）。 */
      drainEnterScore: 150,
      /** 带内赤字分数降到此值退出 crisis 进入 recovery（分）。 */
      drainExitScore: 30,
      /** recovery 分数降到此值彻底脱离危机带（分）。 */
      recoveryClearScore: 5,
      /** 流量口径：每累积多少净流失能量记 1 分（E/分）。 */
      drainEnergyPerPoint: 3,
      /** 盈余侧消分效力倍数（无量纲，沿用次数计时代 40/15 的非对称比）。 */
      recoveryBias: 40 / 15,
      /** 单 tick 积分上限（分）— 单次异常大脉冲不得独自推进危机带。 */
      drainStepCap: 60,
      /** 偿付赤字计分门槛：spendableRatio 低于此值时储备下降才累加 drainScore（0..1）。 */
      drainSpendableFloor: 0.5,
      /** 绝对可支付豁免线（E）：总储备 ≥ 此值时储备下降不计赤字。共源 waterlines.sprintStorage。 */
      investmentReserveFloor: SPRINT_STORAGE_ENERGY,
      /** 危机带最短驻留评估次数（次；room-state 每 tick 评估一次 → 等效 tick）。 */
      minBandTicks: 100,
      /** 连续静止多少 tick 后开始慢消分（tick，0=关闭该出口通道）。 */
      idleDecayTicks: 200,
      /** 超过 idleDecayTicks 的静止后每 tick 消解分数（分/tick）。 */
      idleRecoveryStep: 0.5,
      // ── 流动性维度（liquidityScore，0..100 分）──
      /** 流动性陷阱阈值：spendableRatio 低于此视为 spawn 破产（0..1）。 */
      liquiditySpendableRatio: 0.15,
      /** 流动性陷阱阈值：frozenRatio 高于此视为能量积压（0..1）。 */
      liquidityFrozenRatio: 0.8,
      /** 陷阱成立时每次评估的分数增量（分）。 */
      liquidityStep: 15,
      /** 恢复时每次评估的分数减量（分，> liquidityStep 非对称防振荡）。 */
      liquidityRecoveryStep: 50,
      /** 陷阱需连续成立多少次评估才开始计分（次，0=关闭驻留要求）。 */
      liquidityEnterTicks: 50,
      // ── 绝对水位兜底（不进分数体系）──
      /** 绝对破产兜底线（E，仅房内有 storage 时生效）：储备低于此值直接判 crisis。共源 waterlines.sustainedStorage。 */
      bankruptReserveFloor: SUSTAINED_STORAGE_ENERGY,
      /** 破产线 Schmitt 边距：带内退出水位 = floor × 此值（无量纲）。 */
      bankruptExitMargin: 1.5,
      // ── srcRatio 强制 crisis 通道（采集塌方失明）──
      /** srcRatio 强制危机通道的填充率阈值（0..1）。 */
      srcRatioTrap: 0.9,
      /** 双条件持续多少次评估后强制 crisis（次）。 */
      srcStallEnterTicks: 50,
      /** srcRatio 高位期间 storage 累积净流失触发阈值（E）。 */
      storageDrainAccumThreshold: 1000,
      /** forceCrisis 满仓豁免阈值：storageRatio 超过此值不触发（0..1）。 */
      forceCrisisStorageHigh: 0.8,
      // ── 欠员 → bootstrap 通道 ──
      /** 欠员判据的最低采集编制（人数）。共源 roles.harvester.minCount。 */
      harvesterMinStaffing: HARVESTER_MIN_STAFFING,
      /** 欠员需连续成立多少个评估周期才判 bootstrap（次，一断即归零）。 */
      bootstrapEnterTicks: 20,
    },
    /** 能量危机检测与响应参数。 */
    crisis: {
      /** 危机时仅当 ticksToDowngrade 低于此值才保留 1 个 upgrader 保级，否则停升级省能。 */
      downgradeGuard: 3000,
    },
    /**
     * P3 能量核算参数——窗口/平滑/漂移容差。
     * 刷新频率合同：每 N tick（10–100，错峰散列）。
     */
    accounting: {
      /** 核算窗长度（tick）。 */
      windowTicks: 50,
      /**
       * 净流 EMA 平滑系数（每窗更新，等效半衰 ≈ ln2/α 窗）。
       *
       * ⚠️ 这里必须是**快**的（0.3）：这个 EMA 同时喂健康度与预算分配器
       * （`empire-economy.ts:282 allocateEmpireBudget(view, health)`），而幼房的真实流量本来就在
       * 快速变化 —— 把它放慢到 τ≈2500 拍会让预算迟迟不肯放行。
       * 实测否证（不是推断）：α=0.02 时 `rcl3-economy.test.ts:391「持续孵化不阻塞」`
       * 稳定失败（totalSpawned=2，要求 >2），改回 0.3 同一用例 6/6 通过 —— 同机同数据一对一换。
       *
       * 但扩张闸 G3/G4 要的是**长视界**（50 拍窗对 1000~2000 一包的投递脉冲抽样会混叠，
       * 线上实测同一量 100 拍内在 17.7 / 0.4 / −2.8 之间翻，闸跟着翻脸）。
       * ⇒ 两个需求不能用一根时钟满足：正确解法是给就绪度闸**单开一台慢仪器**
       * 而不是把这台快的调慢。
       */
      netFlowAlpha: 0.3,
      /**
       * 扩张就绪度**专用**的净流平滑系数（每窗更新）—— 比上面那台慢得多，τ≈50/α=2500 拍。
       *
       * 为什么要单开一台而不是把上面那台调慢（我上一轮就是这么做的，被实测否掉后回退）：
       * `netFlowAlpha` 那台同时喂预算分配器（`allocateEmpireBudget(view, health)`），
       * 幼房的真实流量本来就在快速变化，把它放慢会让预算迟迟不放行 ——
       * A/B 实测：α=0.02 时 `rcl3-economy.test.ts:391「持续孵化不阻塞」` 稳定失败
       * （totalSpawned=2，要求 >2），改回 0.3 同一用例 6/6 通过。
       *
       * 而扩张闸需要慢：能量是成包到达的（远矿一趟投递 1000~2000、一次孵化约 2000），
       * 50 拍窗与这个脉搏同量级 ⇒ 混叠。线上同一量在相隔 100 拍的读数里走
       * 17.7 → 0.4 → −2.8 → 12.1 → 17.2，`Blocked` 跟着翻脸，
       * 而 plan 晋升要求就绪度**连续** 500 拍（`plan-lifecycle.ts:41`）——
       * 一根时钟服务两个主，谁都用不成。
       * ⇒ 消费方：`empire-economy.ts` 步 4b/步 8，只用于 G3/G4（readiness），不进预算。
       */
      netFlowGateAlpha: 0.02,
      /** 效率系数 EMA 平滑系数。 */
      efficiencyAlpha: 0.1,
      /** drift 绝对容差地板（能量）。 */
      driftFloor: 20,
      /** drift 相对吞吐比容差。 */
      driftRatio: 0.02,
      /** 风险缓冲速率 ε 地板（能量/tick），防零除。 */
      riskEpsilon: 0.05,
    },
    /** Link 传输参数。 */
    link: {
      /**
       * 单次发送容量口径（能量）：flow-planner 的持续发送容量模型
       * （linkSendCapacity = capacity / (距离+1)）使用。引擎单次发送量由发送方
       * 自定，此处是规划器的容量假设；与 economy.link 其余字段同一参数对象。
       */
      capacity: 800,
      /** link 链路每跳损耗比例（0..1，引擎固定 3%，规划器按 (1-loss)^hops 折算送达率）。 */
      lossRatio: 0.03,
      /** source link 发起传输的最小能量阈值（攒够再发，避免小额传输占冷却致 source link 溢出）。
       * Phase 1：400 → 300。W8N3 两个 source link 实测停在 300，低于 400 永不发；
       * 对 300 能量 + 3% 损耗 + cooldown=距离（22/23）仍是正收益，且能补 ~20 e/t 给 controller link。 */
      minTransfer: 300,
      /** source→storage 的最小目标空闲量：storage link 只剩 1-2 格时不再发小额传输。
       *  私服 link 每 tick 只能发一次、发后还有 3-14 tick cooldown —— 用一次冷却换 1-2 单位
       *  到账是纯亏损，也是 storage link 常年 798/799 的放大器。200 保证每次传输有实际意义。 */
      storageSinkMinFree: 200,
      /** controller link 缺口小于此值时，不再用「喂升级链」为由抑制 hauler 扩编。
       *  controller 缺 1-399 能量属于正常补给窗口，storage link 的积压应正常计入运力需求；
       *  只有缺口 ≥400（真正的供能不足）时才让 hauler 编制让位。 */
      controllerFeedSuppressFree: 400,
      /** distributor 灌 storage link（controller 补给链）的最低现金池裕度。
       *  现金池缺口（energyCapacityAvailable - energyAvailable）≥ 本值时，
       *  distributor 必须优先填 spawn/extension，不得抽一只去灌 storage link —
       *  否则 5000 容量的 ext 长期只有 40–50%，大 body（4200）请求被 degradeGateClosed
       *  卡死（线上 W8N3 累计 105,795 次）。ext 接近满后才允许给升级链留一只。 */
      distributorLinkMinCashGap: 2000,
      /** link 角色分类的锚定半径（Chebyshev）：source／controller／spawn 用此值。
       * 取 2：harvester 站 container（贴 source）上仍能 range1 够到隔一格的 link，
       * 故 source link 放 range≤2 内均可被灌能。
       * ⚠️不得在此之外再抄一份数字 —— 放置侧与分类侧一律经
       * `resolveLinkRoleRanges(CONFIG.economy.link)` 取同一个对象。 */
      anchorRange: 2,
      /**
       * storage 角色的半径，默认 3 = anchorRange + 1。
       * 为什么单独放宽：link 槽位由引擎按 RCL 门控（5:2／6:3／7:4／8:6），而道路与
       * extension 从 RCL1 就开始占地 —— 等 storage link 有槽位时 storage 的 ≤2 邻域
       * 常已被铺满，缺口按构造不可满足（线上 W8N3：storage (21,15) 的 24 格邻域
       * 全是 extension/road/lab ⇒ `layoutGaps.linkStorage` 恒红 + 规划器被钉在慢速重试）。
       */
      storageAnchorRange: 3,
      /** spawn 能量 Link 的锚定半径；RCL8 第一个空位服务孵化现金池。 */
      spawnAnchorRange: 2,
      /** 固定 keeper 的低/高水位带；broker 在带内不动，避免每拍倒手。 */
      keeperLowWater: 300,
      keeperHighWater: 500,
      /** keeper 从 storage 灌 Link 时保留的最低库存。 */
      keeperStorageFloor: 20000,
      /**
       * RCL8 满级保级水位（2026-08-01）：controller link 的目标能量。满级后升级零收益
       * （controller.progress=0），默认停供（target=0）；仅降级风险
       * （ticksToDowngrade < controllerDowngradeThreshold）时维持此小水位，保级不烧库存。
       */
      maintainTarget: 200,
      /** RCL<8 半供门槛：storage 低于 sustainedStorage(10k) 但高于此值时，
       * controller link 只供 lowSupplyRatio 比例（慢升不饿死经济）。 */
      lowSupplyStorage: 4000,
      /** 半供比例：controller link 目标 = capacity × 此值（RCL<8 低水位）。 */
      lowSupplyRatio: 0.4,
      /** 枯竭保级比例：storage < lowSupplyStorage 时 controller link 目标 = capacity × 此值。 */
      maintainRatio: 0.2,
    },
    /** Storage 满仓阈值 — 超过此比例时触发限采 + 加速消费。 */
    storageFullThreshold: 0.9,
    /**
     * Distributor 水位分级的绝对能量阈值（storage 库存）。必须用绝对值而非容量比例：
     * storage 总容量 1,000,000（STORAGE_CAPACITY），按比例分级时 10% 档 = 10 万 —
     * 发展期房间（库存常年数百到数万）永久卡在最低档，extension 断供。
     * 与 waterlines.sprintStorage(50000)/sustainedStorage(10000) 同一参照系。

     * ── 水位权限表（Batch 2 统一刻度 — 全部 storage 消费者按此表取能）──
     * | storage 水位      | distributor      | upgrader        | builder   | lab  | terminal |
     * | ≥ full(50k)       | 全目标满载        | 冲刺(=sprint)   | 满载      | 放行 | ≥20k 放行 |
     * | ≥ sustained(10k)  | 仅 spawn/ext 满载 | 500/趟          | 200/趟    | 放行 | <20k 拒   |
     * | ≥ low(2k)         | 限额 400          | 200/趟(≥1k)     | 50/趟     | 放行 | 拒       |
     * | < low(2k)         | 限额 200          | 拒取(<1k floor) | 拒取      | 拒   | 拒       |
     * 消费端实现：upgrader/builder 经 withdrawStorageCapped（限额 ≤0 时 resolve 拒绝，
     * fallthrough 到 container/直采）；lab/terminal 在 industry.ts 双相门禁；
     * distributor 经 computeDistributorTier；builder 编制（demand B-5）按本表封顶。
     */
    distributorTiers: {
      /** ≥ 此值为 tier 0：满载取能，全目标（含 tower 补满/controller container）。 */
      full: 50000,
      /** ≥ 此值为 tier 1：满载取能，spawn/extension + tower 战备线 + controller container 兜底。 */
      sustained: 10000,
      /** ≥ 此值为 tier 2：限取 400/tick，spawn/extension + tower 战备线；低于则 tier 3（限取 200/tick，仍服务 spawn/extension — 节流靠限额而非裁剪目标）。 */
      low: 2000,
      /**
       * Tower 弹药战备线：tier 1-2 时 tower 能量低于此值才触发补给（补满由 tier 0 负责）。
       * 威慑资产必须平时有弹 — 战后弹药真空 + 反应式补弹意味着下次袭击前几十 tick
       * 塔是哑的。500 = 50 发，低于塔烧墙门槛（70% 能量），战备能量不会被墙体维护
       * 黑洞消耗；触发线语义（低于才补）保证低水位期投入有上界。
       */
      towerAmmoFloor: 500,
    },
    /**
     * 遗留能量（掉落堆/坟墓/废墟）值得 hauler 专程回收的最小数量：达阈值优先于
     * container 取货（遗留能量衰减/限时灭失，container 不衰减）；低于阈值的零头
     * 走链尾兜底，避免「捡零头→半载往返」空转。100 ≈ 衰减损失开始可感知的规模
     * （ceil(amount/1000)/tick）。
     */
    lootThreshold: 100,
    /** economyPressure 分段映射参数（room-state.ts 使用）。 */
    economyPressure: {
      /** 健康→谨慎的分界点（score 0..midpoint 映射 pressure 0.0..0.5）。 */
      midpoint: 40,
      /** 谨慎→危机的区间宽度（score midpoint..midpoint+range 映射 pressure 0.5..1.0）。 */
      range: 60,
    },
    /** 资源健康度评估参数 — 唯一生产默认值来源（类型契约见 resource-health.ts 投影）。 */
    resourceHealth: {
      /** STABLE 档的最低覆盖倍数（储备 / 消耗速率）。 */
      stableCoverageRatio: 1.0,
      /** HEALTHY 档的最低覆盖倍数。 */
      healthyCoverageRatio: 2.0,
      /** DEFICIT 判定的绝对储备地板（能量/单位数）。 */
      deficitAbsoluteThreshold: 100,
      /** 资源净速率 EMA 平滑系数（每窗更新）。 */
      rateAlpha: 0.15,
    },
    /** 瓶颈评分参数（三维权重合计 1.0）。 */
    bottleneck: {
      /** 危机乘数（分数放大系数，突出最紧缺资源）。 */
      criticalMultiplier: 1.5,
      /** 缺口维度权重。 */
      deficitWeight: 0.4,
      /** 产能差距维度权重。 */
      productionGapWeight: 0.3,
      /** 健康度维度权重。 */
      healthWeight: 0.3,
    },
  },

  defense: {
    /** 联盟白名单：owner 命中者一律视为非威胁（不逃跑 / 不开火 / 不停经济）。 */
    allies: [] as readonly string[],
    /** 威胁判定部件：具备任一即视为威胁 creep（与 domain/defense/threat.ts 同口径）。 */
    threatParts: [
      "attack",
      "ranged_attack",
      "heal",
      "work",
      "claim",
    ] as readonly BodyPartConstant[],
    /** 无塔时，威胁 creep 靠近 spawn/controller 至此 range 内才激活 safe mode（避免过境 scout 误烧）。 */
    safeModeTriggerRange: 5,
    /** 非战斗 creep 的逃跑触发距离：威胁 creep 在此范围内才逃跑 —
     * 远端过境的威胁不会中断经济，靠近时才触发 flee。 */
    fleeRange: 10,
    /** M11 战时集结半径：小队威胁在场时非战斗 creep 撤至核心锚点（storage/spawn）
     * 此范围内 — 塔在核心区，圈内即塔火力覆盖圈，追进来的敌人吃满塔伤。 */
    shelterRadius: 5,
    /** M11 safe mode 舰队伤亡熔断：窗口内战损（非自然死亡）达阈值且威胁仍在场 →
     * 激活 safe mode。触发必须保守 — safe mode 是消耗品（RCL 每级仅送一次，
     * ghodium 制造需 RCL7+），3 只 ≈ 舰队四分之一，已是「不烧就真团灭」的证据水位。 */
    fleetLossFuse: { windowTicks: 200, deaths: 3 },
    /** Hauler 在 flee 状态下的"防御圈内安全充能"半径：距 spawn ≤ 此值
     * 且携带能量时允许向圈内需能量结构（tower 优先）充能 — 解决战斗中 Tower 能量
     * 耗尽无人补给的死局，细化 G-SM-05 语义。 */
    safeRefuelRange: 3,
    /** Tower 维修 wall/rampart 的目标血量，按 RCL 分级（约束 G-DF-08）。 */
    wallTargetHits: {
      rcl3_4: 100_000,
      rcl5_6: 1_000_000,
      rcl7_8: 10_000_000,
    },
    /** 新生 rampart 急救线（hits）：rampart 建成时仅 1 hit 且每 100 tick 衰减 300 —
     * 不灌血必死于首个衰减周期，塌毁后重建又 1 hit，形成「建了就塌」死循环。
     * 低于此线由 repairFreshRampart 无门禁急救，灌到 10k ≈ 3300 tick 存活余量。 */
    rampartBootstrapHits: 10_000,
    /**
     * Phase D：修墙闸恢复线。和平期 storage 必须回到此值才允许 creep 维修 wall/rampart。
     *
     * 为什么单独一条且远高于升级/lab：RCL8 的 perimeter 目标是 1,000 万 hits，
     * 118 个 rampart 全在目标线以下 ⇒ 一旦开门就是 16 e/t 的无底洞，且**没有任何
     * 直接的 RCL/GCL 收益**。旧实现与升级共用 100K 闩锁，导致「升级刚恢复就被修墙吃掉」。
     */
    fortifyResumeStorage: 300_000,
    /** 受袭记忆窗口（tick）：lastHostileAt 距今小于此值视为受袭姿态。 */
    siegeMemoryTicks: 10000,
    /** min-cut 割集被当前塔火力覆盖的最低比例。低于此值不建整房墙——
     * 塔外的 rampart 会把敌人挡在火力圈外（敌人打墙、塔打不到），且维护成本巨大；
     * 单塔 RCL4 割集覆盖率通常为 0，应只做核心 bunker。 */
    minCutCoverageFloor: 0.8,
    /** min-cut 割集允许的最大格数；超过则放弃整房周界（complete=false）退回核心叠盾。
     *
     * 取值依据：棋盘式 compact-core 布局下，sink 是散落的 50 extension + spawn/storage/tower，
     * 实测某 RCL7 双源房按引擎真 8 邻接算出的最小割是 61 格（带错切角规则时 59 格）。
     * 旧值 50 只差 9–11 格，却让 complete 恒 false ⇒ 周界一格不建，线上只剩逐建筑叠盾，
     * 而叠盾只护住建筑自己那一格，敌人站相邻格即可近战拆掉 —— 51 万 hits 的保护价值为零。
     * 80 给实测锚点约 30% 余量以容纳其他布局；再大则周界投资与建造吞吐失去约束。 */
    maxCutTiles: 80,
    /** 周界通行口（rampart）数量上限。通行口是自有物流穿越周界的唯一通道，
     * 由连通性验证逐个开出；上限既是 CPU 保险，也防止割集被开成筛子。 */
    maxPerimeterGates: 8,
    /** 威胁过期 tick 数：threatCreeps>0 但 lastHostileAt 超过此值未刷新视为
     * stale — 旧威胁停留（无新增）超过此窗口不再维持 defense 姿态，让经济恢复。 */
    threatStaleTicks: 100,
    /** 退出 defense 迟滞 tick 数：威胁消除（threatCount=0）后若 lastHostileAt
     * 距今小于此值仍维持 defense 姿态 — 防敌人短暂进出导致 colonyState 高频抖动
     * （525 次/327k tick）。进入 defense 仍 1 tick 触发（防御不延迟）。 */
    defenseExitHysteresis: 50,
    /** 受袭姿态下 wall/rampart 目标血量的放大倍数。 */
    siegeWallMultiplier: 5,
    /** core 档（核心结构叠盾）目标血量相对周界全额的折扣系数：内圈盾只需撑过
     * 「周界已破 → 塔/defender 接战」窗口。0.3 在 RCL5-6 = 30 万（够拖垮一支拆迁队），
     * 却把 ~40 个 extension 叠盾的灌注成本砍掉 70% — 释放的能量是 RCL 复利。 */
    coreRampartFactor: 0.3,
  },

  roles: {
    // minCount 与 economy.phase.harvesterMinStaffing 共源（HARVESTER_MIN_STAFFING）—
    // phase 的欠员判据与 spawn 侧编制下限脱钩会重新制造永久 bootstrap。
    harvester: { minCount: HARVESTER_MIN_STAFFING, maxCount: 4 },
    hauler: { minCount: 2, maxCount: 6 },
    // 2026-11-08：3 → 4。W8N3 实测 50 个 extension（容量 5000）+ 2 spawn 的现金池
    // 长期只有 378–2209，大 body（upgrader 4200）请求反复 degradeGateClosed（累计 106k）。
    // 3 只 6C6M（carry 300）= 900/趟，填满 5600 需 6 趟；4 只把并行运力提到 1200/趟。
    distributor: { minCount: 1, maxCount: 4 },
    // Porter 粮道员：storage→cc/ctrlLink 长途单向补给（E2+ 常驻 1，station 抽干应急 +1）。
    porter: { minCount: 1, maxCount: 2 },
    /** Link Keeper：storage/spawn 两个固定岗位各一只，几何不合格时不孵。 */
    linkKeeper: { minCount: 0, maxCount: 2 },
    upgrader: { minCount: 1, maxCount: 3 },
    builder: { minCount: 1, maxCount: 4 },
    worker: { minCount: 0, maxCount: 2 },
    // 本房防御者：仅在房内出现威胁时按威胁数孵化（见 demand 的防御响应块）。
    defender: { minCount: 0, maxCount: 2 },
    // 远矿角色：每远矿目标 1 harvester + 1 hauler + 1 reserver
    remoteHarvester: { minCount: 0, maxCount: 6 },
    remoteHauler: { minCount: 0, maxCount: 6 },
    reserver: { minCount: 0, maxCount: 3 },
    // 远矿防御者：远矿房出现威胁时按需孵化（见 remote demand）。必须在此表注册 —
    // roles 表同时是 recyclePass 的「在役角色」白名单，漏配会让角色孵出即被判
    // 废弃回收，形成孵化→回收→再孵化的烧能循环，且远矿威胁永远无人处理。
    remoteDefender: { minCount: 0, maxCount: 2 },
    // 扩张占领：同一时刻至多一个扩张行动（见 expansion-manager）。
    claimer: { minCount: 0, maxCount: 1 },
    // 矿物采集：RCL6+ 有 extractor 且 mineral 未采空时孵化（见 demand 矿工块）。
    // minCount=0 → 矿采空后自然停孵，存量矿工老死不补。
    mineralMiner: { minCount: 0, maxCount: 1 },
    // 化合物 lab 供料专职（见 roles/lab-tender.ts：取料相在 distributor/hauler 上都结构性
    // 不可达）。同时是 recyclePass 的在役白名单 — 漏配会让它孵出即被判废弃回收。
    // （2026-11-08 实测）：单只 6C6M（300/趟）要同时服务 2 个反应 trio 的
    // ZK/UL/H 装料，GH 产出被压在 +5/1700 拍、boost 阈值 130 永远差一截。
    // 提到 2 只：两只并行覆盖两个 trio，载重 600/趟，CPU 增量 <0.1/tick。
    labTender: { minCount: 0, maxCount: 2 },
    // 跨房远征攻击者：仅 war 姿态时由 war-planner 孵化（CONFIG.roles 兼任
    // recyclePass「在役角色」白名单 — 漏配会让攻击者孵出即被判废弃回收）。
    // maxCount 8 覆盖 war 编队与 PB 野采编队（4）并行峰值。
    attacker: { minCount: 0, maxCount: 8 },
    // 治疗者（heal-tank 编队）：war 姿态由 war-planner 按 healerSquadRatio 孵化；
    // PB 野采按「2 治疗/攻击手」覆盖 PB 50% 反弹伤害（单任务最多 12）。
    // 依赖此表作为 recyclePass 白名单。
    healer: { minCount: 0, maxCount: 12 },
    // 远程攻击者（kiting 战术）：RANGED_ATTACK 射程 3 无反击风险。
    // 仅 war/defense 姿态时孵化。maxCount 4 覆盖 kiting 编队 + 防御 NPC 入侵者。
    // 依赖此表作为 recyclePass 白名单（与 attacker/healer 同口径）。
    rangedAttacker: { minCount: 0, maxCount: 4 },
    // 拆迁者（dismantle 战术）：WORK dismantle 50 dmg/part/tick，不触发 counter-attack。
    // 仅 war 姿态时孵化。maxCount 2 覆盖 rampart/wall 拆迁编队。
    dismantler: { minCount: 0, maxCount: 2 },
    // 侦察兵：prospect 任务临时孵化，同一时刻至多 1 只。
    scout: { minCount: 0, maxCount: 1 },
    // PB 野采捡运者（审计缺口 2）：PB 击破前预置到目标房，ruin 只活 10 tick，
    // 数量由 power-farm-manager 按 PB 内含 power 规划（可多只并行）。
    // 依赖此表作为 recyclePass 白名单。
    pbCollector: { minCount: 0, maxCount: 8 },
    // 次级 Invader Core 清核者（P1）：拆 level-0 reserve-only 核心回收远矿 op 名额。
    // 每房至多 1 只在场（demand 单只节流），maxCount 2 防替补窗口真空。
    coreClearer: { minCount: 0, maxCount: 2 },
    // 跨房调拨搬运工：由 agenda-manager 按 Operation 需求孵化，
    // 不走 demand 评估（maxCount 6 覆盖多对多调拨峰值）。
    carrier: { minCount: 0, maxCount: 6 },
    // 远矿 deposit 采集者：由 deposit-manager 按可见 deposit 派工（每 home 至多 1 条线）。
    // 不走 demand 评估；本表同时是 recyclePass 的在役白名单，漏配会让它孵出即被回收。
    depositHarvester: { minCount: 0, maxCount: 1 },
  },

  war: {
    /** 战争规划器运行间隔（tick）。 */
    interval: 10,
    /** 目标情报新鲜度窗口（tick）：超过此值未更新的视野视为不可信，不选。 */
    targetFreshness: 1500,
    /** 目标 tower 数上限（含此值以下才可攻击；超过视为不可破，等待或换目标）。 */
    maxTowers: 3,
    // 编队人数由 war-planning 唯一写者按能力推导（BIZ-9），不设 squadBase/squadPerTower
    // 旧公式字段 —— 那两个是无消费者的影子配置。
    /** 治疗配比（heal-tank 编队）：每 N 个编制位（attacker+healer 合计口径）配
     * 1 个 healer，向上取整且至少 1 — 无奶的进攻编队在塔下即送。 */
    healerSquadRatio: 2,
    /** 战争计划最长期限（tick）：超期重新选目标（目标可能已迁房/易主）。 */
    planTimeout: 6000,
    /** 存续期情报断供容忍（tick）：warPlan 的授权门槛（fact 级 + targetFreshness）
     * 必须在计划存续期内继续成立。看不到目标房时**立即停止补员/发射核弹**（不再往
     * 看不见的地方送兵），但计划本身可再存续这么久而不撤军 —— 远程征途中视野本就
     * 会阶段性中断，证据一断就撤等于把「暂时没看见」当成「打完了」。
     * 刻意与 targetFreshness 同量级：越过证据的上限就是一个新鲜度周期，不是 planTimeout
     * 那种 6000（旧值下 planTimeout − targetFreshness = 4500 tick 的空白承诺是合法的）。 */
    planIntelBlackoutTicks: 1500,
    /** 低血撤退线：攻击者血量低于 hitsMax × 此比例 → 标记回收撤出战区。 */
    retreatRatio: 0.3,
    /** sponsor 快照缺失时的容量回退（测试/边缘态）— body 仍由 selectBody 约束。 */
    fallbackCapacity: 800,
    /** 战损止损上限：单计划累计提交的孵化请求数超过 squadSize × 此倍数即判
     * 消耗战失败 — 收编队 + 目标黑名单。2.5×：容忍首波全灭 + 半波替补，再打不穿
     * 就止损，不让 spawn 永续给远征添油。 */
    casualtyMultiplier: 2.5,
    /** 波次重组线：advance 阶段在役攻击者低于 squadSize × 此比例 → 计划回落
     * build，幸存者归建，补满编队后再整波推进 — 用「整波集结」替代「散兵逐个送」。 */
    waveRegroupRatio: 0.5,
    /** 战争目标黑名单冷却（tick）：核验失败/未知的战争目标在冷却期内不被重选，
     * 防止「打不过 → 收摊 → 下一轮又选中 → 再送」的循环。 */
    warBlacklistTicks: 20000,
    /** 战损止损后的整军休战期（tick）：消耗战收摊后不立即换目标重开 — 黑名单
     * 只挡单目标，休战期挡「A 止损 → 立刻打 B → 再止损 → 打 C」的跨目标添油循环。 */
    standDownTicks: 2000,
    /** boost 战前强化：编队化合物（XUH2O/XLHO2）预产库存目标（单位）。
     * 满编 3 攻 + 2 奶全强化约需 360 XUH2O + 600 XLHO2，600 统一目标
     * 覆盖大头并留余量（defender 亦消耗 XUH2O）。 */
    boostStockpile: 600,
    /** boost 战前强化：build 相位等强化的宽限（tick，自计划建立起算）。
     * 超期放弃门禁裸攻推进 — sponsor 缺基础矿时反应链产不出 T3，
     * 永久等待等于不打，止损链（casualtyMultiplier）兜底裸攻损失。 */
    boostGraceTicks: 2500,
  },

  /** boost 化合物分级库存管理（审计缺口：日常 boost 化合物无独立上限）。
   * 与 war.boostStockpile 分离：war 编队化合物维持 600 战略储备，日常 boost
   * 化合物（XGH2O/XUHO2/XLH2O 等）用独立的 dailyStockpile 上限，超出即卖出。 */
  boost: {
    /** 日常 boost 化合物库存上限（单位）。
     * 够 2 个 creep 全强化（5 WORK × 30 = 150/creep，2 creep = 300）—
     * 单房日常 boost 消费低频（creep 存活 1500 tick，换代才需新 boost），
     * 300 够一个换代周期 + 余量。超出部分卖出变现，防止 lab output 积压死锁。 */
    dailyStockpile: 300,
    /** 反应原料保留量：化合物库存低于「本值 + 单次强化用量(30)」时不发起 boost，
     * 避免把反应链最后的原料吃掉导致下一批反应断料。
     * 与 boost.policy.reserveAmount 共源（BOOST_RESERVE_AMOUNT）——
     * policy 是完整 BoostPolicy 形状，而 PB 编队闸门等消费点直接读本字段。 */
    reserveAmount: 100,
    /**
     * boost 决策策略 — 完整 BoostPolicy 形状，生产默认值唯一来源
     * （类型契约见 domain/industry/boost.ts 的 DEFAULT_BOOST_POLICY 投影；
     * 生产入口 lab-system 两处 evaluateBoostRequests 消费）。
     * 化合物值域由 Compound 类型校验；反应配方表（BOOST_EFFECTS）是协议事实，
     * 留在 domain/industry/types.ts，不在此复制。
     */
    policy: {
      /** 角色 → 期望 boost 化合物。与 types.ts BOOST_EFFECTS 线路对齐：
       * GH=upgrade、UO=harvest、LH=build/repair、UH=attack（勿混），倍率为 X 系 T3 最高档。 */
      roleBoosts: {
        upgrader: "XGH2O", // upgradeController ×2
        harvester: "XUHO2", // harvest ×7
        builder: "XLH2O", // build/repair ×2
        // defender 是威胁期短窗口角色，boost 属即时战力。
        defender: "XUH2O", // attack ×4
        // war 编队（boost 战前强化链）：attacker 顶塔 DPS、healer 治疗翻倍 —
        // X 系 T3 是编队战力的数量级提升，无 boost 的编队在塔下即送。
        attacker: "XUH2O", // attack ×4
        healer: "XLHO2", // heal ×4
        // rangedAttacker kiting 编队：rangedAttack ×3，远程压制。
        rangedAttacker: "XKHO2", // rangedAttack ×3
        // dismantler 拆迁编队：dismantle ×4，快速拆墙。
        dismantler: "XZH2O", // dismantle ×4
      } as Readonly<Record<string, Compound>>,
      /** 降级 boost 链：T3 库存不足时按序降级到 T2/T1。
       * 降级 boost 远好于零 boost：T2 upgrade ×1.8 vs 无 boost ×1.0。
       * 只列经济角色（upgrader/harvester/builder）— 战斗角色不降级：
       * T2 战斗倍率不足以在塔下存活，裸攻止损链兜底更安全。 */
      fallbackBoosts: {
        upgrader: ["GH2O", "GH"], // T2 → T1
        harvester: ["UHO2", "UO"], // T2 → T1
        builder: ["LH2O", "LH"], // T2 → T1
      } as Readonly<Record<string, readonly Compound[]>>,
      /** 最低 RCL 才启用 boost（RCL6 = lab + 化合物链解锁）。 */
      minRcl: 6,
      /** 共源 BOOST_RESERVE_AMOUNT（见外层 reserveAmount 注释）。 */
      reserveAmount: 100,
    },
  },

  /**
   * 情报域调度参数 — 唯一生产默认值来源。
   * 覆盖三个消费方：intelligence（老化批）、room-observer（观察调度）、
   * deposit-manager（deposit 情报老化）。各消费者的同名 TTL 语义不同，不跨域合并。
   * 系统注册 interval（intelligence.PARENT_INTERVAL / deposit.DEPOSIT_SCAN_INTERVAL）
   * 不在此表 —— 注册节律受 CONFIG.cpu.cadenceOverrides 治理，另入配置会造成双源。
   */
  intel: {
    /** intelligence 老化批周期（tick）：写事件式采集每 interval 都跑，老化低频批处理。 */
    agingInterval: 100,
    /** room-observer 观察调度族。 */
    observe: {
      /** 邻居情报刷新间隔（tick）：房态/归属变化慢，50 tick 足够且零 CPU 压力。 */
      scanInterval: 50,
      /** Observer 视野请求间隔（tick）：每次挑一个最陈旧的邻房刷新。 */
      observeInterval: 25,
      /** intel 视野数据的陈旧阈值（tick）：超过则值得用 observer 刷新。 */
      staleAfter: 2000,
      /** observer 射程（线性距离，房数）。引擎上限 10，但实测 10 经常拿不到视野
       * （lostVision），且 8 房外 deposit 通勤成本过高 —— 取 8，把观察预算留给可运营资源点。 */
      range: 8,
      /** 已知有 Deposit/Power Bank 的 highway 房刷新周期（tick）：资源点寿命约 5000，1500 足够。 */
      resourceHighwayRefreshAge: 1500,
      /** 空 highway 房的巡检周期（tick）：用于发现"后来新生成"的 Deposit/Power Bank。 */
      emptyHighwayRefreshAge: 3000,
      /** 视野失败后的冷却（tick）：避免反复挑中不存在的房，把观察窗口全耗在 lostVision 上。 */
      lostVisionCooldown: 5000,
    },
    /** deposit 情报最大可信年龄（tick）：超过则不作为派工依据。 */
    depositIntelMaxAgeTicks: 5000,
    /** deposit 威胁房记忆 TTL（tick）：avoid-rooms 规避记忆的过期窗口。
     * 与 powerFarm.threatMemoryTicks 同值不同义（deposit 采集规避 vs PB 行军路由），不合并。 */
    depositThreatMemoryTicks: 50000,
  },

  debug: {
    /** 在 creep 头顶绘制状态指示灯（work=绿 / acquire=黄 / idle=红 / flee=橙）。
     * 纯诊断功能，默认关闭；开启时每 creep 每 tick 约 0.001-0.005 CPU。 */
    statusLight: false,
    /** Action 级 CPU profiling 开关：每个 action 的 resolve/execute 调用都用
     * Game.cpu.getUsed() 测量（约 0.001 CPU/次；50 creep × 5 actions × 2 calls
     * ≈ 0.5 CPU/tick），数据在 globalCache 中按 tick 聚合。仅定位热点时开启。
     * 标定已收（热点＝stationary-mine execute 0.25/次，采集 API 本身不可再优化）
     * ⇒ 恒关；需要复测时再临时打开。 */
    actionProfiling: false,
  },

  remote: {
    /** 逐 home→target 的人工策略：disabled 停用并禁选，reactivate 从已有记录恢复。 */
    targetPolicies: {
      "W37S58>W39S57": { disabled: true },
      "W37S58>W37S57": { reactivate: true },
    } as Record<string, { disabled?: boolean; reactivate?: boolean }>,
    /** 远矿管理器运行间隔（tick）。 */
    managerInterval: 10,
    /** 最大同时运营远矿目标数（CPU 预算保护）。 */
    maxOperations: 2,
    /** 无 storage 时的开点上限 — 本房 sink（spawn/ext/tower/cc ≈ 4300 容量）消化
     * 能力有限，多点并发流入会背压空转（container 溢出 drop 衰减）。storage 建成后
     * 自动放开到 maxOperations。 */
    maxOperationsNoStorage: 1,
    /** 每个远矿目标的 harvester 数（op.sources 缺失时的回退值）。 */
    harvestersPerTarget: 1,
    /** 每个远矿目标的 harvester 数上限 — 按 source 数孵化（2-source 房需 2 只，
     * 否则第二源白白再生浪费）；上限防未知房 sources 异常虚增编制、占满孵化位。 */
    harvestersMaxPerTarget: 2,
    /** 每个远矿目标的 hauler 数（评选期未算出 haulerNeed 时的回退值）。 */
    haulersPerTarget: 1,
    /** 动态 hauler 编制上限 — 道路修复后大多数 op 降到 1-2，但极远房
     * （pathCost 150+）有路时仍可能需要 4。minNetScore 门槛通常已过滤
     * 极远房，4 作为安全裕量。 */
    haulersMax: 4,
    /** 净收益门槛（e/tick）— 评分低于此值的候选剔除：名额只有 maxOperations 个，
     * 烂目标（沼泽远房）占位比空置更亏。 */
    minNetScore: 3,
    /** 现役 op 经济重估宽限期（tick，A-3/B-6）— netScore 连续低于 minNetScore 超过
     * 此时长才废弃，抗路况/source 瞬时波动误撤边际 op（按 interval(10) 约 100 轮评估）。 */
    lowScoreGrace: 1000,
    /** 实测净营收下限（e/tick）— 已开点、有实测数据的远矿线，净营收速率低于此值
     * 判定为「运回来也不划算」，收缩停投。
     *
     * 与 minNetScore 的分工：minNetScore 是开点**前**的静态摊销预测（回答「稳态划不
     * 划算」）；本值是开点**后**的实测投资回收口径（回答「这轮投资回本了吗」）。
     * 静态模型永远看不到 container 溢出衰减、编队被反复击杀、道路迟迟不落地这些
     * 实测损失，只有账本能。
     *
     * 取 0.5 而非 0：净营收刚好为 0 是「白干」，运维波动会把它推成负数；
     * 留一点正裕量才值得占一个远矿名额与孵化位。 */
    closeNetRate: 0.5,
    /** 承诺期（tick）— 开点后至少运行这么久才允许因实测经济废弃。
     * 必须覆盖「首笔孵化投入 → 首次交付回本」的时延：投入在开点瞬间付出、
     * 交付要等通勤 + 采集，窗口未满时 netRate 必然为负，不设承诺期会把
     * 每个新开的点都误杀（开→废抖动，每来回白烧一整套编队 body）。 */
    minDuration: 5000,
    /** 零交付止损的孵化投入门槛（能量）— 过承诺期仍零交付、且孵化累计投入
     * 达到此值时废弃（2026-09 实证：W36S58 冻结在 haulerNeed=1 运力仅为产出
     * 12%，18k tick 零交付、烧掉 15 万孵化，实测门因 delivered=0 豁免、空转门
     * 因编队总有成员在工作而不触发、静态门看的是开点预测 —— 三门全部漏接，
     * 只有账本里「零交付 + 高投入」这个组合能兜底）。取 10000 ≈ RCL5-6 一套
     * 完整编队（harvester+hauler+reserver）的 3 倍：给足重启/换班的机会，
     * 又不让黑洞烧过一套半编队。 */
    zeroDeliverySpawnCost: 10000,
    /** 实测亏损废弃后的候选冷却（tick）— 不冷却的话静态门会立刻把同一房重新
     * 选回来，形成开→废循环。取 10000：实测亏损多由距离/地形决定（结构性），
     * 不会在几千 tick 内改变；但道路建成会显著改变运力，留出施工兑现窗口。 */
    econCooldown: 10000,
    /** 是否启用 reserver（RCL3+ 才有意义，CLAIM 部件 600 能量）。 */
    enableReserver: true,
    /** 是否启用 remoteDefender（远矿防御者，杀 NPC reserver/Invader）。 */
    enableDefender: true,
    /** 是否启用外国前置 spawn 拆除任务：远矿房出现非我方已建成 spawn 且 controller
     * 仍 neutral 时派 dismantler 拆除（claim 前是唯一低成本拆除窗）。对方 claim 后
     * 任务自动不成立（对等战争走 war 战役路径）。 */
    enableDismantleForeignSpawn: true,
    /** 是否启用远矿路径修路：按实测通勤热度在远矿房侧铺 road site，
     * 由通勤 hauler（1W body）边走边建。落点不预测（预测线与真正走的那条线不是一条）。 */
    enableRoadPlanning: true,
    /** 每次 manager 运行最多新下的 road site 数（全帝国口径，限速防挤占工地预算）。 */
    roadSitesPerRun: 3,
    /**
     * 一格要被当作「通勤真的走过」的证据，需要累计被踩的次数下限。
     * 定标依据：一趟往返约 50-100 tick，hauler 每趟踩过同一片走廊 —— 3 次约等于
     * 「不止一次偶然路过」，又不至于要等很久才铺第一段路。远矿修路的落点现在**只认这个**
     * （预测线铺 site 的旧口径量出来是 14 格 site / 0 条建成路，见 road-planner 注释）。
     * 累计口径见 roadHeatMergeTicks —— 只算本次进程的话，部署节奏会把它反复清零。
     */
    roadMinTileWalks: 3,
    /**
     * 通勤热度并入跨进程账本的窗口（tick）。
     *
     * heap 里的 roomTraffic 每次 global reset 归零，而部署/reset 的间隔可以短到几分钟 ——
     * 门槛 3 次踩格在"每次重来"的节奏下几乎永远攒不满，规划器于是恒停在无证据分支。
     * 每窗口把 heap 增量合并进 `op.roadHeat` 并清空该房 heap（合并即入账，不重复计）。
     * 取 500 ≈ 5-10 趟往返：一次合并就够走廊成形，又不至于让 reset 丢掉太多。
     * 合并另有第二道闸 —— 本进程 uptime 也要满一个窗口。否则部署打断积累时，新进程第一次跑
     * 就"距上次合并已满"，拿半份增量去合并不是"少攒一点"，而是把旧账白白衰减一次
     * （roadHeatAt 跨进程，而 heap 不跨），部署比窗口快时会把走廊一路抹平。
     */
    roadHeatMergeTicks: 500,
    /** 每次合并作用于旧热度的衰减系数（0-1）—— 遗忘才不会被偶然路过永久加热成"证据"。 */
    roadHeatDecay: 0.7,
    /** `op.roadHeat` 条目上限（只留最热的 N 格）—— 远矿房走廊量级几十格，此为硬护栏。 */
    roadHeatCap: 96,
    /**
     * 线外 road site 的「冻多久才回收」窗口（tick）。
     *
     * 只删零进度是不够的：线上 W36S58 那 14 格进度和恒为 970（两次读数零增量），也就是说是
     * 一批**有进度却不再长**的残骸占满了跨主房车道（14+6=20=roadSitesPerOpTotal），热度规划器
     * 一格也铺不进去。有进度又不长的格恰恰是"另一条线、另一批 creep"留下的。
     * 判据因此是时间而不是进度值：线外格的进度和连续这么多 tick 一点没变才收 —— 有变化说明
     * 施工仍在发生（此刻可能只是热度还没攒够），不能删。取 2000 ≈ 一趟往返(~100 tick)的 20 倍，
     * 真在建的格不可能 20 次经过都碰不到。
     */
    roadStaleReapTicks: 2000,
    /** 线内格（规划器自己铺的、在热度 halo 内）的冻结回收窗。
     * 2026-11-22 立案：原「线外进度和」式计时对规划器自己的产物永不武装 —— E7 实测
     * W36S58 19 格 noProg=10900 拍、车道 20/20 锁死。逐格冻结钟下，在线格 6000 拍
     * 无人施工即证明这条线已不是现行走线，回收并同时把该格热度减半（自纠正降温）。
     * 取 3× roadStaleReapTicks：给前沿格留足「排队等施工」的余量，又不至于无限期豁免。 */
    roadStaleReapOnlineTicks: 6000,
    /** 单个远矿 op 同时挂起的 road site 上限（铺完自然回落）。 */
    maxRoadSitesPerOp: 20,
    /** 全帝国待建 road site 总上限 —— 独立于 maxNormalLaneSites 的基建车道
     * （自有房常规工地帽会被 lab/rampart 长周期大活顶满，道路被饿死）。 */
    roadSitesPerOpTotal: 20,
    /** 远矿目标过期 tick 数（lastSeen 超过此值则暂停运营）。 */
    staleThreshold: 5000,
    /** 远矿启用 RCL 门限（低于此 RCL 不开远矿，集中能量发展本房）。 */
    minRcl: 4,
    /** 逐房就绪门（Phase 1b）：一个房要「新开」远矿，除帝国姿态放行外，本房还须
     * 自身经济成熟（RCL ≥ roomMinRcl 且 storage ≥ roomMinStorage 且 colonyState=normal）
     * — 防 RCL4 新占嫩房过早分兵（本该闷头冲级）。现役远矿不受影响。
     * roomMinStorage 取 8000 而非 20000：20000 门槛对「storage 常年见底」的 2-source
     * 房是贫困陷阱 — 越穷越开不了远矿、越开不了越穷；远矿正是突破单房 20/tick
     * 收入天花板的唯一杠杆。8000 仍留一层缓冲防真嫩房过早分兵。 */
    roomMinRcl: 5,
    roomMinStorage: 8000,
    /** 低储期暂停远矿「首孵/扩编」的水位线（替换请求不受此限）。
     * 与 waterlines.richStorageResume 同一刻度：storage 跌破 50K 后，先回血到 100K
     * 再投资新远矿点位，避免新增编制把刚恢复的库存再次抽干（W8N3/W7N2 审计：
     * 47–49K 时 storage 持续净失血）。现役编队照常工作，收入不断。 */
    expansionMinStorage: 100000,
    /** 远矿房威胁的危险冷却（tick）— 冷却期内不作为新远矿/扩张候选。 */
    dangerCooldown: 2000,
    /** 普通威胁的失明保持窗口（tick，RM-2）：有视野见威胁后，失明期间维持威胁态
     * （暂停经济孵化）的时长。审查修正 — 复用 dangerCooldown(2000) 会在
     * enableDefender=false 时让单次威胁目击变成 2000 tick 收入黑洞；defender 在场
     * 时通常数十 tick 清场并确认解除，300 覆盖一轮 defender 孵化 + 通勤 + 交战。 */
    threatBlindHold: 300,
    /** InvaderCore 压制冷却（tick）— 发现核心后孵化冻结的持续时长。这是重新探测
     * 节奏而非核心寿命估计：到期恢复孵化，首个抵达的 creep 带回视野 — 核心仍在则
     * 续期，已消失则运营恢复。5000 tick 把「送死探测」频率压到每 5000 tick 一只的成本。 */
    coreBlockCooldown: 5000,
    /** 远矿空转止损（v33）：op 编队全员空转（idle/flee 或 stuck≥stallStuckTicks）
     * 连续超过此时长 → 废弃（线上实证：W36S58 墙线困住整编队空转 44k tick）。
     * 阈值须大于最坏通勤+脱困时延（编队换代 ~600 tick + 卡位自愈窗口），
     * 1500 tick 足够覆盖「替换窗口内新编队尚未到岗」的正常空窗，又不放过
     * 「物理上无法作业」的永久空转。任一成员恢复工作立即清零计时（抗抖动）。 */
    stallAbandonTicks: 1500,
    /** 远矿空转判定中的卡位阈值：stuckTicks 达到此值视为空转（卡住不动=不产出）。 */
    stallStuckTicks: 20,
    /** 每房保留的「废弃墓碑」条数（Memory.rooms[home].remoteGraveyard，纯观测）。
     * 为什么需要：op 一旦 abandoned，经 staleThreshold×6 就被卫生层整条 delete，
     * 非自有房的 intel 又只在 heap —— 线上「remoteOps 从 4 掉到 2」事后完全无痕迹可查。
     * 8 条废弃路径共用这张碑（原因码见 domain/remote/op-outcome.REMOTE_ABANDON）。
     * 按条数不按时间清理：一个采集周期本身就可能长过任何合理 TTL。
     * 体积上限 ≈10×(房名+3 字段) ≈ 每房几百字节，两房 <1KB，可忽略。 */
    graveyardCap: 10,
  },

  territory: {
    /** 领土处置（放弃自有房）运行间隔（tick）。无在途指令时本系统只做一次空判断。 */
    interval: 10,
    /** 排空截止（tick）：op 弃尽 + 编队进回收 + 队列清空 都在这个窗口内完成，
     * 超期即强行 unclaim，残余无家 creep 交给 territory-manager 的事后清扫。
     * 没有截止时，一只走不动的远程 creep 就能把整间房继续挂成自有房烧编制与 CPU。
     * 1200 ≈ 跨 1-2 房归航（回收通道）+ 一个孵化周期的余量。 */
    drainDeadlineTicks: 1200,
    /** unclaim 连续未成交的最大喊话次数，超出则本轮 abort（保留指令、下轮重开计数）。 */
    maxUnclaimAttempts: 5,
    /** 事后清扫窗口（tick）：最近一次释放后在此窗口内才扫无家 creep，避免为历史事件
     * 永久付出 Game.creeps 遍历成本。3000 > 最长 creep 寿命 1500 的两倍余量。 */
    homelessSweepTicks: 3000,
    /** 重占排除项有效期（tick）：期内扩张候选硬否决这间房。
     * 不做永久排除 —— 房里的前置工事（路/容器/link）是真实价值，够久之后应由扩张
     * 评估按当下条件重新判断，而不是被一次历史决定永久锁死。 */
    releasedExclusionTicks: 50000,
    /** 重占排除表条数帽（超出丢最旧）。 */
    releasedRoomsCap: 16,
  },

  expansion: {
    /** 扩张管理器运行间隔（tick）。 */
    interval: 100,
    /** sponsor 房最低 RCL — 经济未成熟不供养殖民行动。 */
    sponsorMinRcl: 5,
    /** 拓荒编队规模：worker（采集/填充/升级）+ builder（建 spawn）。
     * 与 expansion.costModel.pioneerWorkerCount/pioneerBuilderCount 共源 —— 成本估算必须反映真实编队。 */
    pioneerWorkers: PIONEER_WORKER_COUNT,
    pioneerBuilders: PIONEER_BUILDER_COUNT,
    /** claim 阶段超时（claimer 寿命 600 + 通勤 + 重派余量）。 */
    claimTimeout: 6000,
    /** 拓荒阶段超时 — 到期仅停止编队补充，房间保留自治。 */
    pioneerTimeout: 20000,
    /** 失败目标的黑名单冷却。 */
    blacklistCooldown: 20000,
    /** 扩张节奏自适应（消费 ExpansionOutcome 台账）。 */
    rhythm: {
      /** 结果 ring 最大长度（旧条目溢出丢弃）。 */
      ringSize: 8,
      /** 连续失败达此数 → 全局扩张暂停。 */
      pauseFailures: 3,
      /** 暂停时长（tick）。 */
      pauseTicks: 20000,
      /** 默认最低 source 数。 */
      minSourcesBase: 1,
      /** stolen 频发时收紧到的最低 source 数（差房人人抢）。 */
      minSourcesOnStolen: 2,
      /** stolen 计数窗口（最近 N 条）。 */
      stolenWindow: 6,
      /** stolen 频发阈值（窗口内 ≥ 此数）。 */
      stolenThreshold: 2,
      /** 黑名单缩放的观察窗口（最近 N 条）。 */
      relaxWindow: 6,
      /** 成功率 ≥ 此比例 → 黑名单 ×0.5（零成功 → ×1.5）。 */
      successRatioRelax: 2 / 3,
    },
    /**
     * 扩张计划生命周期参数 — 生产默认值唯一来源。
     * 类型契约由 domain/expansion/plan-lifecycle.ts 的
     * `DEFAULT_LIFECYCLE_OPTIONS: LifecycleOptions = CONFIG.expansion.lifecycle` 静态校验。
     * 单位均为 tick。
     */
    lifecycle: {
      /** EVALUATED → READY 的最小就绪驻留（tick）。 */
      upgradeTicks: 500,
      /** 就绪条件丢失 → 降级回 EVALUATED 的容忍（tick，迟滞防抖）。 */
      downgradeTicks: 200,
      /** 作废计划的重立冷却（tick）— 挡「作废 → 立即重建」抖动。 */
      rebuildCooldown: 10000,
      /** 计划重评间隔（tick）。 */
      reevalInterval: 500,
      /** EVALUATED 滞留超此时长即作废（tick，释放名额）。 */
      evaluatedStaleTicks: 50000,
    },
    /** 候选排序参数（权重均为无量纲系数）。 */
    ranking: {
      /** 排序后保留的候选池上限（个）。 */
      maxPoolSize: 10,
      /** 距离惩罚权重。 */
      distanceWeight: 0.2,
      /** source 数加成权重。 */
      sourceWeight: 0.3,
      /** 情报新鲜度加成权重。 */
      freshnessWeight: 0.1,
    },
    /** 扩张风险五维评估参数（阈值均为 0..1 比例，maxDistance 为房间跳数）。 */
    risk: {
      /** 综合风险 ≥ 此值判 high（0..1）。 */
      highThreshold: 0.6,
      /** 综合风险 ≥ 此值判 medium（0..1）。 */
      mediumThreshold: 0.35,
      /** 综合风险 ≥ 此值判 critical（0..1）。 */
      criticalThreshold: 0.8,
      /** 总成本占帝国储备比例上限（0..1）。 */
      maxCostRatio: 0.3,
      /** 最大可接受距离（房间跳数）。 */
      maxDistance: 3,
      /** 五维权重（合计 1.0）：economic/operational/distance/recovery/defense。 */
      weights: {
        economic: 0.25,
        operational: 0.2,
        distance: 0.2,
        recovery: 0.15,
        defense: 0.2,
      },
    },
    /** 扩张投资回收评估参数。 */
    payback: {
      /** 单 source 名义收入（E/tick）。 */
      nominalIncomePerSource: 10,
      /** 建设期假设效率（0..1）。 */
      assumedEfficiency: 0.3,
      /** 最大可接受回收周期（tick）。 */
      maxPaybackTicks: 50000,
      /** 最低 ROI 门槛（倍数）。 */
      minRoi: 1.5,
      /** 成熟期效率（0..1）。 */
      matureEfficiency: 0.7,
    },
    /** 帝国扩张压力七维信号的饱和阈值（均为 0..1 利用率/比例）。 */
    pressure: {
      /** 产能利用率 ≥ 此值视为饱和（0..1）。 */
      productionSaturated: 0.8,
      /** storage 水位 ≥ 此值视为饱和（0..1）。 */
      storageSaturated: 0.85,
      /** spawn 利用率 ≥ 此值视为饱和（0..1）。 */
      spawnSaturated: 0.8,
      /** 压力 ≥ 此值判 HIGH（0..1）。 */
      highThreshold: 0.6,
      /** 压力 ≥ 此值判 MEDIUM（0..1）。 */
      mediumThreshold: 0.35,
      /** 基建余量利用率 ≥ 此值视为饱和（0..1）。 */
      infraSaturated: 0.9,
    },
    /** 扩张冷却与并发上限。 */
    cooldown: {
      /** 上一次扩张完成后的最短冷却（tick）。 */
      cooldownTicks: 10000,
      /** 最大并发扩张数（个）。 */
      maxConcurrentExpansions: 1,
    },
    /**
     * 扩张候选地形门（选点前置硬否决）— 唯一数值来源。
     * 「发现」（candidate.buildCandidate）、「重评」（candidate.revalidateCandidate）、
     * 「执行前复核」（plan-adapter.isCandidateStillValid）三个环节共用同一门控函数
     * terrainGateVetoReason —— 只统一数值而逻辑各写一份，会让"候选通过、计划一立就被
     * 复核取消"这类漂移以新形态复发（plan-adapter 历史注释的原话）。
     */
    candidateGates: {
      /** 自然墙占比上限（0..1）。2026-11-08 放宽 0.3→0.5：私服 W8N3 周边 10 个候选的
       * 墙比集中在 0.32–0.49，0.3 会把 U/L/H/O 矿房全部挡死（原料扩张长期为 0）；
       * 0.5 仍拒绝 0.62 的 Z 房，且布局可放率门继续兜底。 */
      maxWallRatio: 0.5,
      /** 最佳锚点到 controller 的最大曼哈顿距离。W38S58 实测反例：wallRatio 0.50、
       * anchorToController 28 ⇒ 必须在立项前被拒。 */
      maxAnchorToController: 25,
      /** 最佳锚点评分下限（与 claim 后同一套 selectAnchors 评分）。 */
      minBestAnchorScore: 0,
      /** 回 claim 房遗留 spawn 到最佳锚点的最大距离：过远说明布局已被旧资产锚死，
       * 新房会继承一条长通勤骨架（W38S58：spawn 28,28 vs controller 15,13 的教训）。 */
      maxLeftoverSpawnToAnchor: 12,
      /** 锚点周围模板格可放率下限（0..1）：<85% ⇒ 布局必然残缺（30% 墙的模拟缺口 ≤20%）。 */
      minAnchorPlaceableRatio: 0.85,
    },
    /** 递进式扩张预算的储备比例（均相对帝国总能量，0..1）。 */
    budget: {
      /** 应急储备比例（不可触碰）。 */
      emergencyRatio: 0.2,
      /** 核心储备比例（在应急之上）。 */
      coreRatio: 0.1,
      /** 运营储备比例（survival+production+infrastructure 预算外追加）。 */
      operationalRatio: 0.6,
    },
    /** 候选综合评分参数（w1-w8 权重合计 1.0，其余为 0..1 分值映射）。 */
    scoring: {
      /** w1: sourceValue 权重。 */
      w1: 0.25,
      /** w2: mineralValue 权重。 */
      w2: 0.05,
      /** w3: distanceScore 权重。 */
      w3: 0.15,
      /** w4: neighborSafety 权重。 */
      w4: 0.15,
      /** w5: rivalProximity 权重（减项）。 */
      w5: 0.15,
      /** w6: defensibility 权重。 */
      w6: 0.1,
      /** w7: layoutFitness 权重。 */
      w7: 0.05,
      /** w8: 地形适配权重（wallRatio + 锚点到 controller 距离）。 */
      w8: 0.15,
      /** center 房加成（4 源且必有 controller，0..1）。 */
      centerBonus: 0.1,
      /** 合格门槛（综合分 ≥ 此值为 QUALIFIED，0..1）。 */
      qualificationThreshold: 0.5,
      /** 2/3 source 房的基准价值。 */
      twoSourceValue: 1.0,
      /** 1 source 房的基准价值。 */
      oneSourceValue: 0.5,
      /** 直接邻居（1 跳）的距离分数。 */
      distance1Score: 1.0,
      /** 2 跳的距离分数。 */
      distance2Score: 0.6,
      /** 3 跳的距离分数。 */
      distance3Score: 0.3,
      /** 3 跳以上的距离分数。 */
      distanceFarScore: 0.1,
    },
    /** 扩张成本估算模型参数（能量单位除注明外均为 E）。 */
    costModel: {
      /** Claimer body 成本（1 CLAIM + MOVE ≈ 650 E）。 */
      claimerBodyCost: 650,
      /** 单个拓荒 worker body 成本（3W3C3M = 600 E）。 */
      pioneerWorkerBodyCost: 600,
      /** 单个拓荒 builder body 成本（同 worker）。 */
      pioneerBuilderBodyCost: 600,
      /** 拓荒 worker 数量 — 共源 expansion.pioneerWorkers（成本估算跟随真实编队）。 */
      pioneerWorkerCount: PIONEER_WORKER_COUNT,
      /** 拓荒 builder 数量 — 共源 expansion.pioneerBuilders。 */
      pioneerBuilderCount: PIONEER_BUILDER_COUNT,
      /** Spawn 建造所需能量（E）。 */
      spawnEnergyCost: 5000,
      /** 基建结构初期估算成本（E，extensions+containers+roads 简化）。 */
      infrastructureBase: 3000,
      /** 自举期输血估算系数（E/tick/跳）。 */
      bootstrapEnergyPerTickPerHop: 10,
      /** 自举期估算时长（tick）。 */
      bootstrapDuration: 5000,
      /** 通勤损耗系数（E/跳/tick）。 */
      travelLossPerHop: 5,
    },
  },

  factory: {
    /** 运行间隔（tick）— battery 生产冷却即为 10，更高频率无收益。 */
    interval: 10,
    /** battery 单批配方能量（COMMODITIES battery: 600 energy → 50 battery）。 */
    batchEnergy: 600,
    /**
     * battery 解压目标水位（storage 能量）：低于此值就把 battery 还原成能量。
     *
     * 依据：battery **不是**常规能源储备，而是「storage 满仓时防止采集溢出」的容器
     * （压缩 600 energy → 50 battery，解压 50 battery → 500 energy，往返损耗 16.7%、
     * 存储密度 10 倍）。storage 不满时它既不产生收益又占用 21% 柜位 —— W8N3 实测
     * 210,850 battery 在 55K storage 里躺了数小时，而解压触发线是 5,000（危机线），
     * 中间的 5K–900K 全是死区。
     *
     * 取 300K = `fortifyResumeStorage`：storage 到 30 万才算「宽裕」（修墙才开闸），
     * 在那之下 battery 应该全部回流成能量，去支撑升级 / lab / 基础防护。
     */
    decompressStorageTarget: 300_000,
    /**
     * battery 解压期间 factory 内能量的水位阀：超过即暂停解压 produce，
     * 等回收链（reclaimFactoryOutput / distributor）把能量搬回 storage 再继续。
     *
     * 依据：解压注入 50 e/t 远超 distributor 搬运能力（W8N3 实测 3 只 8C ≈ 1,200/趟），
     * 不设阀时 factory energy 一度堆到 19.9K；堆满 50K 容量后 produce 返 ERR_FULL，
     * 整条解压链静默停摆。与 market.storageEnergyFloor(20k) 同值不同物 —— 那是
     * storage 水位（terminal 装填/互济门），这是 factory 自身 store 的解压节流阀。
     */
    decompressEnergyCap: 20_000,
    /** distributor 为 factory 维持的能量库存目标（5 批缓冲）。 */
    stockTarget: 3000,
    /** commodity 采购需求的价格闸（比例，非绝对价）：只有
     * `产物卖出额 ≥ 买齐缺料代价 × (1 + 本值)` 才上报需求（见 domain/industry/market-pricing
     * 的 commodityBatchRoi）。0.35 的来由：跨房运费实测占货量 33%~79% 的量级 + 手续费 +
     * 冷却机会成本 —— 取一个明显偏保守的下界，宁可少买不买错。 */
    commodityRoiMargin: 0.35,
    /**
     * battery 回收阈值 — factory 内 battery 攒到此量即搬出到 terminal/storage。
     * factory 总容量 50k，产出无出路必堵死压缩链（投料 ERR_FULL 静默），此值是解堵开关。
     */
    batteryReclaimThreshold: 200,
    /** powerSpawn 能量库存目标（processPower 每次耗 50 能量，按 interval 10 折算涓流）。 */
    powerSpawnEnergyTarget: 1000,
    /** powerSpawn power 库存目标（= 市场买入目标量，terminal+storage+powerSpawn 合计口径）。 */
    powerSpawnPowerTarget: 100,
    /**
     * processPower 的 storage 能量地板 — GPL 是投资不是生存，余裕不足时暂停烧
     *（power 不会腐坏，暂停零损失）。取 30k（高于 nuker 装填地板 20k）体现
     * 「威慑 > 增值」的优先序：两链同时缺料时先保核弹。
     */
    processEnergyFloor: 30000,
    /**
     * commodity 生产的能量储备地板（审计缺口 6）— 与 processEnergyFloor 分离：
     * commodity 是能量→高值资产的转换（非烧掉），储备门槛低得多；仅防把
     * 最后一点能量投进 factory 卡死孵化。
     */
    commodityEnergyReserve: 5000,
  },

  powerCreeps: {
    /** 系统运行间隔（tick）— PC 动作全为低频（最大 cd 800），10 tick 轮询足够。 */
    interval: 10,
    /** TTL 低于此值优先续命（renew 免费，驻留房内移动成本低，提前续防意外）。 */
    renewBelowTicks: 1000,
    /** ops 库存缓冲线 — 低于此值先补 ops（ops 断供会让所有 operate 停摆）。 */
    opsBuffer: 200,
    /** 能量缺口（1-avail/cap）超过此比例才值得用 OPERATE_EXTENSION（2 ops 便宜但省力有限）。 */
    extensionFillGap: 0.5,
    /** 目标效果剩余 tick 低于此值才续杯（OPERATE_SPAWN dur1000/cd300）。 */
    effectRefreshMargin: 250,
  },

  /**
   * nuker 战略威慑链（RCL8 解锁）：威慑备弹（常态装填 energy 50k + G 5k）+
   * 战时发射授权（war 姿态 + warPlanner 决策）。装填/备弹经济上属「威慑投资」，
   * 排位在生存与工业之后：能量装填受 market.storageEnergyFloor 门禁（不与
   * spawn/tower 抢血），G 采购受高信用门槛。
   */
  nuker: {
    /**
     * G 备弹库存目标（nuker+storage+terminal+lab 合计口径）= 一发当量（5,000）。
     * lab 前馈据此判定是否切反应链产 G；市场买入据此判定缺口。
     */
    ghodiumStockpile: 5000,
    /**
     * 发射塔数门槛（攻坚 doctrine）：目标 intel 塔数 ≥ 此值才发射 —
     * 重防目标地面编队啃不动（塔 DPS 叠加），核弹是唯一性价比解；
     * 轻防目标交给编队，也避免核弹砸掉我方想抢占的轻防房。
     */
    launchTowerThreshold: 2,
    /** 发射射程预检（线性距离口径；引擎 NUKE_RANGE=10，走廊约束由 launchNuke 返回码兜底）。 */
    maxRange: 10,
    /** G 兆底买入价 — 行情缺失时兆底（lab 自产是主通道，市场只是加速）。 */
    fallbackGhodiumBuyMaxPrice: 300,
    /** G 买入的信用门禁 — 战略物资不许挤占生存/工业采购预算。 */
    ghodiumBuyCreditFloor: 10000,
  },

  market: {
    /** 交易系统运行间隔（tick）— getAllOrders 是重调用，必须低频。 */
    interval: 200,
    /** bucket 低于此值不做市场操作（贸易不是生存关键）。 */
    minBucket: 8000,
    /**
     * 动态定价策略参数 — 市场行情快照驱动的相对价格门禁。

     * 核心思路：买/卖价格不写死绝对值，而是以 marketPrices 行情快照为基准 ×
     * 策略系数计算。市场通胀/通缩时门禁自动浮动，代码不需要调整。

     * fallback 值仅在行情空窗期（首 tick / global reset / 无卖单）兆底，
     * 正常运行时由行情快照接管。
     */
    /** 买入溢价系数：买入上限 = 市场最低卖价 × 此系数（>1 确保吃到单子）。 */
    buyPremium: 1.1,
    /** 卖出折价系数：卖出下限 = 市场最高买价 × 此系数（<1 确保成交）。 */
    sellDiscount: 0.9,
    /**
     * 行情缺失时的兆底买入价（credits/单位）— 仅在无行情快照时生效。
     * 取当前市场的大致中位数（2026-08 校准），防首 tick / global reset 空窗。
     * 市场正常运行时由 sellMin × buyPremium 接管，此值不生效。
     */
    fallbackMaxBuyPrice: {
      H: 370,
      O: 65,
      U: 13,
      L: 150,
      K: 15,
      Z: 16,
      X: 240,
    } as Readonly<Record<string, number>>,
    /** 行情缺失时的兆底卖出价 — 低于此价不卖（防无买盘时 0 价格挂单）。 */
    fallbackMinSellPrice: 0.5,
    /** 卖出保留量：本房矿物合计低于此量不卖（留作自用反应原料）。 */
    sellReserve: 3000,
    /** 单笔 deal 最大成交量 — 控制单笔运费与坏单风险。
     * 2026-10-18 由 1,000 抬到 5,000（人已授权）。清库速率由此从 5 单位/拍
     *（1,000 ÷ 200 拍 interval）升到 25 单位/拍 ⇒ W37S58 terminal 里那 270,621 单位
     * 非能量现货的清空时间从 ≈54,000 拍（≈2.5 天）降到 ≈11,000 拍（≈12 小时）。
     * 运费侧核过：5,000 单位跨 20 房的成交运费 ≈110 能量，对 terminal 的 10k
     * 运费储备（energyTarget）无压力。同时影响买入与跨房矿物互济（mineralAid
     * maxTransfer 共用此值）—— 互济单笔从 1,000 抬到 5,000 同样是想要的方向。 */
    maxDealAmount: 5000,
    /**
     * terminal 空闲容量地板 — 低于此值时 `buy-deficit` 从"压过一切卖出"降到
     * DEFICIT_PRIORITY_BASE(20)，让位给一切腾容量的卖出（见 terminal-manager.ts）。
     *
     * 取值来由：terminal 容量 300,000，本值 = 1/6 容量 ≈ 10 笔 maxDealAmount 的余量。
     * 它要同时兜住三件事：① 单笔买入最多 5,000 单位得有地方落；② 矿物搬运的投放相
     * 是 terminal 优先（industry.ts haulMineralsToStorage），满了就整条断；
     * ③ factory 产出回收（reclaimFactoryOutput）也是 terminal 优先。
     * 官服实测触发点：2026-10-18 空格跌到 15,412（已用 95%）而买入侧仍在
     * runs=2/buyOk=2 地吃满每一个成交窗口。
     */
    buyFreeCapacityFloor: 50000,
    /**
     * 运营危机地板（storage 能量低于此值）：factory 危机回收 / terminal 急救抽能，
     * 以及 terminal 高储时的优先补水。不是战略储备线；战略闸统一走
     * CONFIG.energy.policyRatios × storageCapacity。
     */
    storageEnergyFloor: 25000,
    /** credits 低于此值暂停买入（保留应急余额）。 */
    creditFloor: 100,
    /** battery 兆底卖出价 — battery 是满仓溢能的压缩资产（1 battery ≈ 12 能量），
     * 低于等值能量的合理溢价不贱卖。正常运行时由行情快照接管。 */
    fallbackMinBatterySellPrice: 0.8,
    /** power 兆底买入价 — 行情缺失时兆底。正常运行时由 sellMin × buyPremium 接管。 */
    fallbackPowerBuyMaxPrice: 1100,
    /**
     * power 买入的高信用门禁 — power 是 GPL 长期投资而非生存物资，
     * credits 低于此值时预算全部让位给矿物/能量采购。
     */
    powerBuyCreditFloor: 20000,
    /** 跨房矿物互济最小起送量 — 低于此值不值得占用一次 terminal 冷却与运费。 */
    mineralAidMinTransfer: 100,
    /** 挂单价格溢价系数（审计缺口 4）：挂单价 = 最优 buy 价 × 此系数。
     * 1.15 = 比最优 bid 高 15% — 吃单即刻成交的价差补偿。 */
    sellOrderMarkup: 1.15,
    /** 竞品卖盘压价步长 — 存在更便宜竞品卖单时，挂单价取竞品 ask − 此步长
     * （市场无自动撮合，买家只吃最低 ask；不压价则永远排不上队）。 */
    sellUndercutStep: 0.01,
    /** 单笔挂单量上限（手续费与流动性暴露封顶）。
     * 2026-10-18 由 5,000 抬到 25,000（人已授权"交易节流常数可以抬"）。
     * 来由：这两个上限是按"能量几分钱、矿物几毛钱"的便宜行情定的，而官服 shard3
     * 实测（tick 83,725,692）O 最优买 37.846、battery 200、G 422.92 ⇒ 5,000 单位 O
     * 已经是 189,230 credits 的单笔暴露，"控制流动性暴露"的原意早就被通胀吃掉了；
     * 与此同时 terminal 只有 300,000 容量、每 200 拍一个成交窗口，5,000/单等于把
     * 117,009 单位 O 的清库排到 23 张单之后。抬到 25,000 让挂单通道真正担得起
     * "大宗出口"这个角色（deal 通道仍按 maxDealAmount 涓流）。 */
    maxOrderAmount: 25000,
    /** 挂单量下限 — 低于此量的 5% 手续费不值得挂。 */
    minOrderAmount: 1000,
    /**
     * 挂单超龄（**拍**，零成交）→ 撤单。
     * ⚠️ 量纲必须是拍而不是毫秒：Screeps 的 Order 只有 `created`（拍号），没有
     * `createdTimestamp`。旧键 `orderStaleMs` 配 `order.createdTimestamp ?? 0` 再和
     * `Date.now()` 比 ⇒ 恒为真 ⇒ 这道闸形同不存在（每轮都判超龄）。
     * 语义同时收窄：**改价不再受挂龄约束**（每轮跟行情，changeOrderPrice 不重收
     * 手续费），撤单只在"改不了价（无 bid 锚）且真超龄"时发生。20,000 拍 ≈ 22 小时。
     */
    orderStaleTicks: 20000,
    /** pixel 兆底卖出价 — 行情缺失时兆底（pixel 是账户资源无仓储成本）。 */
    fallbackMinPixelSellPrice: 300,
  },

  /** 帝国能量网络与市场深化 — 跨房互济 + 能量市场交易。 */
  energy: {
    /**
     * 战略能量闸的容量比例。storage 容量 1,000,000 时：
     * 10% 危机买线 / 25% 受助线 / 40% 援助 donor 线 / 30% 紧急 donor 线 / 40% 主动卖能线。
     * terminal 与 nuker 是独立战略资产，也按同一容量刻度取门，避免 2k/10k 这种
     * 对 1M storage 几乎无意义的绝对小线。运营即时供水仍走 distributorTiers 低绝对值。
     *
     * 刻度分工台账：policyRatios 只管「跨房援助/市场买卖/terminal/nuker」等战略闸；
     * economy.waterlines/distributorTiers 只管「spawn/extension/upgrade/lab/fortify」
     * 的即时运营水位。room-state.strategicEnergyStress 是两者唯一的桥：
     * 帝国负净流且 storage 低于 aidRecipient 比例时，临时关闭运营消费与超量补员。
     */
    policyRatios: {
      crisisBuy: 0.1,
      aidRecipient: 0.25,
      aidDonor: 0.4,
      aidEmergencyDonor: 0.3,
      sale: 0.4,
      terminalStorage: 0.25,
      terminalEnergyTarget: 0.025,
      terminalReserve: 0.005,
      nukerStorage: 0.7,
    },
    /** 单次跨房救助最大量（terminal 能量目标 25k，批次以不掏空捐赠方 terminal 为界）。 */
    aidMaxTransfer: 10000,
    /** 低于此量不送（能量运费不划算）。 */
    aidMinTransfer: 2000,
    /** 能量绝对最低卖出价（credits/单位）；主动收益线实际取市场买价 × sellDiscount 与此值的大者。 */
    minEnergySellPrice: 0.02,
    /** 危机能量买价硬顶（credits/单位）：覆盖当前市场地板，同时限制极端通胀下的救急支出。 */
    maxCrisisEnergyBuyPrice: 35,
    /** 危机买价相对市场最低卖价的溢价系数；与硬顶取小。 */
    crisisEnergyBuyPremium: 1.5,
  },

  /** 帝国议程 — 主动自治的短期目标层。 */
  agenda: {
    /** 受袭记忆窗口：lastHostileAt 距今小于此值 → defense-readiness（主动备战）。 */
    threatWindow: 3000,
    /** rcl-push 的最低 storage 水位（至少一房达标才主动冲级）。 */
    rclPushStorage: 20000,
    /** rcl-push 允许的最高平均经济压力（打不起不冲）。 */
    rclPushMaxPressure: 0.3,
    /** 普通目标切换的最短驻留（防 rcl-push ↔ develop 抖动；紧急目标立即生效）。 */
    minDwell: 200,
    /** 跨房调拨预留 TTL（tick）：到期未完成自动释放。500 ≈ 运输往返 + 安全余量。
     * 消费：agenda-manager 的 createReservation / heartbeatReservation（经域默认参数）。 */
    reservationTtl: 500,
    /** Operation 默认超时（tick）：2000 ≈ 运输 + 验证 + 重试。 */
    operationDeadline: 2000,
    /** 终态 Operation 归档保留（tick）：终态保留此时长后清理。 */
    terminalRetention: 1000,
  },

  /** 帝国姿态（单仲裁：empire-strategy 唯一裁决者）— 全部参数可调，避免写死常量。
   *  注意与 agenda.threatWindow/minDwell 刻意解耦（姿态用更长窗口防扩张永冻）。 */
  posture: {
    /** 威胁记忆窗口（最近敌情判定）— 缩短只加快威胁散去后的恢复、不削弱在袭响应。 */
    threatWindow: 3000,
    /** fortify → war 的耐心窗口：设防状态持续超过此时长且敌情未消 → 升战争。 */
    warPatience: 5000,
    /** war 可持续性耐心窗口：war 下经济压力持续超 warMaxPressure 达此值 → 降级。 */
    warExitPatienceTicks: 1000,
    /** 降级最短驻留期：fortify/war 至少维持此时长才允许回落（防抖）。 */
    minDwell: 1000,
    /** expand 姿态要求的最低 bucket（扩张是 CPU 重投资）。 */
    expandMinBucket: 7000,
    /** expand 姿态要求的最高平均经济压力。 */
    expandMaxPressure: 0.4,
    /** 扩张 CPU ROI 门禁——总 creep CPU 占 limit 比例超过此值时拒绝扩张。
     *  新房间增量 ~3-5 CPU/tick（harvester/hauler/upgrader/builder），余量不足触发死亡螺旋。 */
    expandMaxCpuRatio: 0.6,
    /** war 姿态要求的最高平均经济压力（打不起就不打）。 */
    warMaxPressure: 0.4,
    /** 殖民门：sponsor 房最低 RCL（成熟到拥有 terminal + 多 spawn + 收入余量）。 */
    colonizeSponsorRcl: 7,
    /** 殖民门：sponsor 房库存地板（饿死防护，非代孵能力门槛）。详见 posture.ts
     *  sponsorReady 注释——稳定性模型取代旧版 100000 死门槛，量级取 bootstrap 成本若干倍。 */
    colonizeSponsorFloor: 8000,
    /** 殖民门：所有己方房 RCL 须 ≥ 此值（最新/最嫩房已自立，不再是拖累）。 */
    colonizeYoungestFloorRcl: 5,
  },

  /** PB 野采（审计缺口 2）— power bank 打击任务：自给 power 供给源。 */
  powerFarm: {
    /** 任务管理器运行间隔（tick）。 */
    interval: 50,
    /** 最大并行任务数：同时追踪多个 PB 目标。2 个任务需 2×4=8 attacker + 2 healer。 */
    maxConcurrentMissions: 2,
    /** PB 情报新鲜度上限（tick）：PB 出现后 ~5000 tick 自动消失，旧情报大概率扑空。 */
    intelFreshness: 2000,
    /**
     * 出击距离上限 = **行军路线长度**（正交口径，规避驻守房后的实际路径房数），
     * 不是 Chebyshev — 规避会把路线拉长，Chebyshev 7 的目标正交可能 11 房，
     * creep 寿命（1500，highway 无法续命）根本不够用。与寿命账本
     * （travel + boostWait + kill + safety ≤ 1500）构成双重闸门；
     * selectPowerBankTarget 对 linearDistance 的过滤保留作廉价预筛。
     */
    maxRange: 7,
    /** 战斗编队 attacker 数（4 × [4A] = 480 hits/tick → 2M hits ≈ 4200 tick，
     * 留足 PB 衰减余量）。 */
    squadSize: 4,
    /** 治疗配比：每 N 个编制位配 1 healer（向上取整至少 1）— PB 反击需 heal 覆盖。 */
    healerSquadRatio: 3,
    /** 任务全程超时（tick）：击破 + 捡运总预算，超期止损收摊。 */
    missionTimeout: 8000,
    /** 战损止损倍数：spawned 超编队规模 × 此值判消耗失败（PB 房无塔，
     * 超编队损耗只可能是路途截杀 — 停手）。 */
    casualtyMultiplier: 2,
    /** collect 阶段（PB 击破后）等待 collector 的宽限（tick）。 */
    collectGraceTicks: 2000,
    /**
     * boost 停滞收摊（tick）：boost 口径任务超过此时长仍无任何成员强化成功
     * → 判 lab 供给链断（无 labTender/化合物耗尽/换矿死锁），收摊止损。
     * 取值 > 孵化全队时长（~600t）× 余量，让「还没轮到」与「永远轮不到」分开。
     */
    boostStallTicks: 3000,
    /**
     * 行军威胁房记忆 TTL（tick）：intel 的 room 域是 heap、global reset 即空，
     * 驻守房（NPC/玩家塔防）靠 kernel.threatRooms 跨重启记忆规避。塔防不会
     * 频繁迁移，取 50000 ≈ PB 天然重生周期量级，过期自然洗白。
     */
    threatMemoryTicks: 50000,
    /**
     * boost 等料驻留估算（tick）：hold 设计下编队孵化后等 lab 进料才出征，
     * 这段烧寿命 — boost 口径任务的寿命检查含此段（travel + boostWait + kill
     * + safety ≤ 1500）。实测 labTender 换矿喂料 200-400t，取 300。
     * 660t 行军（11 房正交路线）的任务在此口径下不可行 — 只开短路线任务。
     */
    boostWaitTicks: 300,
    /**
     * boost 需求留痕 TTL（tick）：候选「数学可行但库存不足」时需求写
     * kernel.pbBoostDemand 驱动前馈补产，deadline 过期自然失效。取值要覆盖
     * T3 化合物从基础矿到产出的整链时长（数百至上千 tick），取 5000。
     */
    boostDemandTtlTicks: 5000,
    /**
     * 目标击杀窗口（tick）：按此窗口反推攻击手数量。PB 有 200 万 hits，
     * 窗口内打不完说明 RCL/body/boost 还不够，直接判不可行 —— 派队硬打只会
     * 被反弹烧光。
     *
     * 取值由 creep 寿命反推（引擎 CREEP_LIFE_TIME=1500，highway 无法 renew）：
     * 在场时钟 = maxRange×travel(7×60=420) + kill + safety(300) ≤ 1500
     * → kill ≤ 780，取 750 留微余量。旧值 2500 允许 kill=1667，编队必然
     * 寿终在战斗中途，替换波零退款（自然死亡 dropRate×剩余寿命比≈0），
     * 毛成本翻倍（私服审计实证）。RCL8 裸 body 满足此窗口需要 5 攻击手，
     * 反弹治疗覆盖不上（12 healer×96 < 5×300）→ 判不可行；X 系 T3 boost
     * 后 2 攻击手 kill=417，单寿命内完成 — PB 野采事实上以 boost 为前提。
     */
    killWindowTicks: 750,
    /** 单任务攻击手上限（弱 body 时可多派，防无限扩张）。 */
    maxAttackers: 6,
    /** 单任务治疗手上限：PB 反弹 50%，HEAL 必须覆盖攻击手反伤。 */
    maxHealers: 12,
    /**
     * 出力联盟上限（多房协同）：单房扛整套编队 = 30k+ 能量 + 串行孵化 +
     * 单房 lab 喂料三重瓶颈；多房各出一份（splitShare 均摊），孵化并行、
     * 负担分摊，编队集结更快。按路线距离就近取房，各自过路由/寿命/预算/闸门；
     * 三房联盟让核心房十 lab 池参与 heal 链，避免幼房 lab 被 attack 独占。
     */
    maxSponsors: 3,
    /**
     * 单任务预置 collector 上限。PB 摧毁后 power 在 ruin 里只留 10 tick
     * （引擎 RUIN_DECAY_STRUCTURES.powerBank=10），必须击破前到位、一次抢完。
     * PB 内含 power ∈ [500, 10000]（引擎 POWER_BANK_CAPACITY_MIN/MAX=500/5000，
     * POWER_BANK_CAPACITY_CRIT=0.3 概率再加满额 5000）— 10×1000 carry 恰好
     * 覆盖理论上限；旧值 6 只够 6000，约 22% 的 crit PB 会漏收最高 4000
     * power（市值数万 credits）烂在 ruin 里。超出 maxCollectors 的部分由
     * plan.powerOverflow 记录（日志留痕，不拒开任务）。
     */
    maxCollectors: 10,
    /** 预估每房通勤 tick（含出入房），用于时间可行性判定。 */
    travelTicksPerRoom: 60,
    /** 每 body 部件孵化 tick（3 tick/part）。 */
    spawnTicksPerPart: 3,
    /** 规划的安全余量（孵化抖动/走位/交通）。 */
    planSafetyTicks: 300,
    /** 低于此 power 的 PB 不值得一套编队（collector 一次抢回口径）。 */
    minPowerLoot: 1000,
    /** intel 未带 hits 时的规划值（引擎 POWER_BANK_HITS）。 */
    defaultPowerBankHits: 2_000_000,
    /** intel 未带 power 时的规划值（引擎容量均值量级）。 */
    defaultPowerBankPower: 5000,
    /**
     * 单任务编队成本占 sponsor storage 能量的上限。
     * 取 0.75 而非更保守的 0.5：Screeps 回收按剩余寿命退还 body 能量
     * （引擎 _die dropRate=1），PB 编队收摊后大部分成本会以掉落形式回到 spawn 旁，
     * 真正的净支出远低于孵化峰值；0.75 只负责不让孵化瞬间抽干 storage。
     */
    maxStorageFraction: 0.75,
  },

  /** 主动情报 — 侦察任务：为扩张决策主动获取候选房视野。 */
  prospect: {
    /** 任务管理器运行间隔（tick）。 */
    interval: 25,
    /** 成功判定：目标 intel 距今 ≤ 此值且 sources 已知 → 决策就绪。 */
    intelFreshness: 50,
    /** 任务全程超时（含孵化等待）：超时判失败 + 目标冷却。 */
    maxMissionTicks: 1200,
    /** 最多孵化侦察兵数（含首发）：死亡达上限判失败 + 冷却。 */
    maxSpawns: 2,
    /** 失败/超时/死亡目标冷却：冷却期内不重选。 */
    cooldownTicks: 20000,
    /**
     * 成功目标冷却：SUCCESS 收摊后此期限内不重选同一目标。
     * 为什么需要：room-observer 以 25t 节奏轮刷邻房 intel，而 SUCCESS 只要求
     * intel 新鲜——observer 顺手刷新就能让刚开的任务提前收摊并回收在途 scout
     * （线上实证：W38S58 每 50t 一只 scout 死于出生点 age≈40，ProspectOutcome
     * [0,1] 每 50t 一条——「stale→选中→observer 刷新→SUCCESS→回收→再 stale」
     * 跑步机，SUCCESS 无冷却时无限循环）。冷却值取「一次完整任务的自然周期」
     * 量级（maxMissionTicks=1200），既打断跑步机又不饿死远房的重探。
     */
    successCooldownTicks: 2000,
    /**
     * 已知房重探门槛（selectProspectTarget 的 known 候选过滤用，独立于成功判据
     * intelFreshness）。取值须远超 room-observer 的轮刷周期（25t/次，6 邻房 ≈
     * 每 150t 一轮）：否则 observer 覆盖内的邻房 intel 在 50t 成功窗口边缘周期性
     * 过期，每 ~100t 轮番产生一个「选中→observer 刷新→SUCCESS→回收在途 scout」
     * 的空转任务（线上实证：ProspectOutcome 每 ~100t 一条、scout 死于出生点）。
     * 2000 = 远房真过期才派 scout，observer 覆盖内靠 observer 自己维持新鲜。
     */
    rescoutTicks: 2000,
    /** 侦察是纯发展投资：bucket 低于此值不开新任务（进行中任务不受影响）。 */
    minBucket: 5000,
    /**
     * 瞬时 posture 翻转脱敏窗口（Opt B）：pixel 放血会周期清空 bucket、令 posture 临时翻
     * develop（expansionAllowed=false），若在途任务立即撤会孤儿化 scout。在此窗口内非 expand
     * 不撤任务，仅 (a) 现场有活敌，或 (b) 持续非 expand 超过本窗口，才中止。窗口须明显大于
     * pixel 放血导致的 develop 时长（≈ bucket 0→expandMinBucket 的回血，约 700~1000 tick），
     * 又能区分真实战略撤退（持续 develop/war 远超本窗口，则果断收摊）。
     */
    postureGraceTicks: 2000,
    /**
     * 视野外扩圈数上限（房）：prospect 除重探已知房外，主动侦察「已知房（含己方房）相邻、
     * 但 intel 未收录」的前沿房，使帝国能发现第 2 圈及以外的干净中立房。
     * 背景：room-observer 的邻房情报只从己方房出口刷新（room-observer.ts:156），
     * 已知世界被锁死在己方房直接邻居；当直接邻居全不可殖民（敌方所有 / 带遗迹 spawn）
     * 时，expansion 永久饿死。外扩让 scout 探明第 2 圈，落库 intel 后 expansion 评估器
     * 即可见干净房。horizon=0 退化为旧行为（只重探已知房）。
     */
    horizon: 3,
  },

  /** 算力容量模型 — 规模规划的 CPU 前馈分层。 */
  capacity: {
    /** avg/limit ≤ 此比例 → abundant（可扩雄心：远矿/扩张加码）。 */
    abundantRatio: 0.35,
    /** avg/limit 超过此比例 → tight；comfortable 均值线只花一半配额。 */
    tightRatio: 0.5,
    /** avg/limit 超过此比例 → constrained（只保生存与恢复）。 */
    constrainedRatio: 0.8,
    /** P95/limit ≤ 此比例 → abundant。 */
    abundantPeakRatio: 0.45,
    /** P95/limit 超过此比例 → tight；至少留 30% 峰值余量给战斗、重活与未启用业务。 */
    tightPeakRatio: 0.7,
    /** P95/limit 超过此比例 → constrained。 */
    constrainedPeakRatio: 0.85,
    /** P95 最少样本数；不足时扩张闸退回更保守的 cpuMax10，不把短窗当稳定峰值。 */
    peakMinSamples: 30,
    /** 升档滞回窗口：均值与峰值都满足目标档位并持续该 tick 数才升档。 */
    upgradeWindowTicks: 300,
  },

  /** 帝国战略层评估参数 — 唯一生产默认值来源（类型契约见各域 DEFAULT_* 投影）。
   * recovery-lifecycle 的重试上限表不在此（每值带独立业务理由，域常量 + 人工批复红线）。 */
  strategy: {
    /** 帝国预算分配比例（相对帝国总能量，合计 1.2 —— emergency+core+expansion 三重
     * 储备与生产/基建/生存车道允许重叠扣减，见 domain/strategy/budget.ts 的分配顺序）。 */
    budget: {
      /** 应急储备比例（保命底线）。 */
      emergencyReserveRatio: 0.2,
      /** 核心储备比例。 */
      coreReserveRatio: 0.1,
      /** 扩张储备比例。 */
      expansionReserveRatio: 0.15,
      /** 生产车道比例。 */
      productionRatio: 0.4,
      /** 基建车道比例。 */
      infrastructureRatio: 0.2,
      /** 生存车道追加比例。 */
      survivalExtraRatio: 0.15,
    },
    /** 安全边际评分参数（资源阈值 + 五维权重，合计 1.0）。 */
    safetyMargin: {
      /** 储备满线（能量）：达到即该维满分。 */
      reserveFullMark: 1000,
      /** 储备及格线（能量）：低于即 0 分。 */
      reservePassMark: 200,
      /** 产能满线（E/tick）。 */
      productionFullMark: 10,
      /** 自给率满线（0..1）。 */
      selfSufficiencyFullMark: 0.7,
      /** 产能维度权重。 */
      weightProduction: 0.3,
      /** 储备维度权重。 */
      weightReserve: 0.2,
      /** 健康维度权重。 */
      weightHealth: 0.25,
      /** 自给率维度权重。 */
      weightSelfSufficiency: 0.15,
      /** 人口维度权重。 */
      weightPopulation: 0.1,
    },
    /** 帝国经济健康度分级阈值（critical/deficit 由固定判据派生，不在此）。 */
    economicHealth: {
      /** Stable 档最低风险缓冲（能量/tick 当量）。 */
      stableMinRiskBuffer: 500,
      /** Growing 档最低核心房数。 */
      growingMinCoreRooms: 1,
      /** Growing 档最低自给率（0..1）。 */
      growingMinSelfSufficiency: 0.5,
      /** Healthy 档最低核心房数。 */
      healthyMinCoreRooms: 2,
      /** Healthy 档最低自给率（0..1）。 */
      healthyMinSelfSufficiency: 0.7,
      /** Healthy 档最低风险缓冲（能量/tick 当量）。 */
      healthyMinRiskBuffer: 1000,
    },
    /** 扩张就绪度门（G3-G14）。 */
    readiness: {
      /** READY 要求的最低帝国健康档。 */
      minHealth: "growing",
      /** STRONGLY_READY 要求的最低帝国健康档。 */
      stronglyMinHealth: "healthy",
      /** READY 要求的最低核心房数。 */
      minCoreRooms: 1,
      /** STRONGLY_READY 要求的最低核心房数。 */
      stronglyMinCoreRooms: 2,
      /** READY 要求的最低 CPU 档位。 */
      minCpuTier: "comfortable",
      /** STRONGLY_READY 要求的最低 CPU 档位。 */
      stronglyMinCpuTier: "abundant",
      /** G4 净流门槛（能量/tick）：仍要求正向盈余，但允许"边升级边缓慢扩张"
       * （旧值 5 被升级支出压死，2026-11-08 线上实证后降 2）。 */
      minNetFlow: 2,
      /** STRONGLY_READY 的净流门槛（能量/tick）。 */
      stronglyMinNetFlow: 15,
      /** READY 要求的最低扩张可用预算（能量）。 */
      minExpansionBudget: 2000,
      /** 有活威胁时禁止扩张。 */
      blockOnLiveThreat: true,
      /** 有困难房时禁止扩张。 */
      blockOnStruggling: true,
      /** G12 候选评分最低阈值（2026-11-08：0.5→0.45，W7N6 U 矿房 0.49 差一点挡死）。 */
      minCandidateScore: 0.45,
      /** G14 风险分数最高阈值（超过则 NOT_READY，0..1）。 */
      maxRiskScore: 0.8,
    },
  },
} as const;

/** 类型安全的档位上限比例查询。 */
export function tierLimits(tier: CpuTier): { softRatio: number; hardRatio: number } {
  return CONFIG.cpu.limits[tier];
}

/** 类型安全的最大优先级查询。 */
export function tierMaxPriority(tier: CpuTier): Priority {
  return CONFIG.cpu.maxPriority[tier];
}
