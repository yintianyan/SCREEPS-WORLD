/** 孵化请求的 body 模板和生成约束。 */

interface BodyTemplate {
  /** 有序 body 部件（Screeps 按数组顺序生成）。 */
  parts: BodyPartConstant[];
  /** 完整 body 所需的最小 energyCapacityAvailable。 */
  minCapacity: number;
}

/**
 * 按角色 → 档位索引的 body 目录，从高到低取第一个容量满足者。
 * "recovery" 档始终 ≤200 能量，供 P0 紧急孵化。
 * 用字符串字面量而非 Screeps 全局常量 — 无运行时也可测试。
 */
export const BODY_TEMPLATES: Readonly<Record<string, readonly BodyTemplate[]>> = {
  attacker: [
    // 纯战斗（无 CARRY）：TOUGH 吸收塔伤、ATTACK 拆建筑/杀敌、1:1 MOVE 无疲劳移动。
    // RCL8 攻城档 [10T,20A,20M] @4200（50 部件 = MAX_CREEP_SIZE）：20 ATTACK = 600 dmg/tick，
    // 10 TOUGH 吸 1000 塔伤保住 ATTACK 输出窗口；1:1 MOVE 平原满速突进。
    // 用于 war-planner 编队攻坚（塔 ≥2 座的重防目标），平时不孵（仅 war 姿态）。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 4200,
    },
    // RCL7 塔下攻坚档 [5T,10A,10M] @2100：10 ATTACK = 300 dmg/tick，5 TOUGH 吸 500 塔伤。
    // 2-3 塔目标可打（配合 healer 编队），无塔目标碾压。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2100,
    },
    // 满编 [3T,4A,4M] @800：抗一轮塔伤并砸穿 rampart 血线（war-planner 按编队孵化）。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 800,
    },
    // 绝境档 [1T,1A,1M]：随时可战优先于等满配（bodies.test 要求最低档 minCapacity=200）。
    { parts: ["tough", "attack", "move"], minCapacity: 200 },
  ],
  // 远程攻击者（kiting 战术）：RANGED_ATTACK 10 dmg/part/tick，射程 3，
  // 无 counter-attack 风险（vs ATTACK 的 30 dmg 但被反击）。
  // kiting = 边退边打，近战敌人永远够不到 — 对 NPC 入侵者/无 ranged 敌人无损。
  // TOUGH 前置吸塔伤，RANGED_ATTACK 比 ATTACK 贵 70/部件（150 vs 80）。
  // 用于：防御 NPC 入侵者、PvP kiting、highway 巡逻。
  rangedAttacker: [
    // RCL8 满编 [5T,10R,15M] @2750：10 RANGED_ATTACK = 100 dmg/tick，
    // 5 TOUGH 吸 500 塔伤保住 RANGED_ATTACK 输出窗口。
    // MOVE:非MOVE = 15:15 = 1:1 平原满速；kiting 需要高机动性。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2750,
    },
    // RCL7 [3T,6R,9M] @1650：6 RANGED_ATTACK = 60 dmg/tick。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1650,
    },
    // RCL5 [1T,3R,4M] @650：3 RANGED_ATTACK = 30 dmg/tick。
    {
      parts: [
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 650,
    },
    // 最小档 [1R,1M] @200：10 dmg/tick，kiting 入侵者。
    { parts: ["ranged_attack", "move"], minCapacity: 200 },
  ],
  // 拆迁者：WORK dismantle 50 dmg/part/tick（vs ATTACK 30 dmg），不触发 counter-attack。
  // 用于拆 rampart/wall/high HP 结构 — dismantle 不产能量但伤害最高。
  // TOUGH 前置吸塔伤，WORK 拆建筑，MOVE 保证机动。
  dismantler: [
    // RCL8 满编 [5T,10W,15M] @2150：10 WORK = 500 dmg/tick dismantle。
    // 5 TOUGH 吸 500 塔伤保住 WORK 输出窗口。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2150,
    },
    // RCL6 [3T,6W,9M] @1290：6 WORK = 300 dmg/tick。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1290,
    },
    // RCL4 [1T,3W,4M] @650：3 WORK = 150 dmg/tick。
    { parts: ["tough", "work", "work", "work", "move", "move", "move", "move"], minCapacity: 650 },
    // 最小档 [1W,1M] @200：50 dmg/tick dismantle。
    { parts: ["work", "move"], minCapacity: 200 },
  ],
  // 奶车（heal-tank 编队的治疗端）：1:1 HEAL:MOVE 平原无疲劳；贴身 heal 12/part/tick,
  // range 3 退化为 rangedHeal 4/part/tick。满档 10 HEAL = 120 hits/tick，
  // 双奶叠加可覆盖 2-3 塔集火的平均伤害（塔单发 600 衰减至 75）。
  // TOUGH 前置变体（RCL7+）：塔伤按 body 顺序命中，TOUGH 先死保住后面的 HEAL
  // 部件不备摧毁（社区标准实践 — Screeps Wiki Combat: TOUGH boosted 减伤）。
  healer: [
    // RCL8 TOUGH 前置档 [4T,8H,12M] @2540：8 HEAL = 96 hits/tick 贴身治疗，
    // 4 TOUGH 吸 400 塔伤保住 HEAL 部件 — 塔下生存率显著提升。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2540,
    },
    // 无 TOUGH 满档 [10H,10M] @3000：纯治疗最大化，无塔威胁时最优。
    {
      parts: [
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 3000,
    },
    // RCL7 TOUGH 前置档 [2T,5H,7M] @1590：5 HEAL = 60 hits/tick。
    {
      parts: [
        "tough",
        "tough",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1590,
    },
    // 无 TOUGH 中档 [6H,6M] @1800。
    {
      parts: [
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "heal",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1800,
    },
    { parts: ["heal", "heal", "move", "move"], minCapacity: 600 },
  ],
  // 侦察兵：[MOVE] 即足 — 无疲劳全速穿行、50 能量可抛弃；
  // 使命是「到达目标房提供一 tick 视野」，不是战斗（敌意房由 flee 保全）。
  scout: [{ parts: ["move"], minCapacity: 50 }],
  // PB 捡运者（审计缺口 2）：纯 CARRY+MOVE 一次性 — 必须在 PB 击破前预置到目标房，
  // 击破后 power 只在 ruin 里保留 10 tick，来不及从家里再赶过去。
  pbCollector: [
    // RCL7+ 大运力档 [20C,20M] @2000 成本：carry 1000。
    // PB 摧毁后 power 在 ruin 里只保留 10 tick（引擎 RUIN_DECAY_STRUCTURES.powerBank=10），
    // 必须靠「击破前预置的 collector × 单趟容量」一次抢完；容量从 500 提到 1000，
    // 同样 6 只可覆盖 6k power（多数 PB）。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2600,
    },
    // RCL7+ 大运力档 [10C,10M] @1000 成本：运 5000 power 一趟清（大 PB 掉落 6k 一趟搞定）。
    // minCapacity=1300：与 [5C,5M] 同在 RCL4(1300) 解锁，但排在更高档位。
    // 低于 1300 容量退回 [5C,5M]（5C5M 成本 750，1250 门槛确保 RCL3(800) 不用此档）。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1300,
    },
    // 5C5M：运 2500 power 一趟清（典型掉落 2k-6k，1-3 趟由 maxCount=1 串行）。
    {
      parts: ["carry", "carry", "carry", "carry", "carry", "move", "move", "move", "move", "move"],
      minCapacity: 1250,
    },
    { parts: ["carry", "carry", "carry", "move", "move", "move"], minCapacity: 750 },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 500 },
  ],
  // 次级 Invader Core 清核者（P1）：拆 level-0 reserve-only 核心（无守卫、不反击）。
  // 核心是纯能量/战利品来源 —— 无 HEAL/boost/combat 编队，body 加 CARRY 顺手把废墟
  // 战利品运回 home 存 storage 后回收。满档 8A2C10M：240 dmg/tick → 100k core ≈ 417 tick
  // 拆完；降级档 4A1C5M 仍 ≥120 dmg/tick（≈833 tick），能量紧张亦能拆。
  coreClearer: [
    {
      parts: [
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1240,
    },
    {
      parts: [
        "attack",
        "attack",
        "attack",
        "attack",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 620,
    },
  ],
  // 远矿 deposit 采集者：WORK 采集（deposit 有冷却，产量随 WORK 数放大）、
  // CARRY 单趟运力、MOVE 跨房无路通勤。三种部件等量配比 —— 1:1 平原满速。
  // 顶档 10W10C10M：单趟 500 单位，减少跨房往返趟数（通勤是这条线的主要成本）。
  depositHarvester: [
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2000,
    },
    // RCL4 档 5W5C5M @1000：运力 250，孵化 15 tick。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1000,
    },
    // RCL3 过渡档 3W3C3M @600。
    {
      parts: ["work", "work", "work", "carry", "carry", "carry", "move", "move", "move"],
      minCapacity: 600,
    },
    // 最低档 [1W,1C,1M] @200（bodies 契约要求每个非战斗角色有 200 档）。
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  worker: [
    // bootstrap 通勤载重档 —— 旧模板最大只有 1 CARRY（50 能量/趟），
    // 新房建造（spawn 5,000 + container/ext ~24k hits）被往返次数卡死。
    // 高容量 sponsor（RCL7/8，cap 5,600）应给满：3W6C3M（carry 300）/ 2W4C2M（carry 200）。
    {
      parts: [
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
      ],
      minCapacity: 750,
    },
    {
      parts: ["work", "work", "carry", "carry", "carry", "carry", "move", "move"],
      minCapacity: 500,
    },
    // 开局优化：RCL1 起始 300 能量直接用满，2 WORK 采集翻倍，大幅缩短 bootstrap。
    { parts: ["work", "work", "carry", "move"], minCapacity: 300 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  harvester: [
    // 站桩矿工：5 WORK 恰好匹配 source 再生速率（3000/300=10/tick）；按容量平滑降级，
    // 避免低容量卡在 1 WORK（2/tick）拖垮经济。
    // 2 MOVE：站桩后不需移动，但首次通勤到 container 时 1 MOVE 在沼泽上需 30 tick/步，
    // 2 MOVE 降至 15 tick/步，平原 3 tick/步 vs 1 MOVE 的 6 tick/步。
    { parts: ["work", "work", "work", "work", "work", "carry", "move", "move"], minCapacity: 650 },
    { parts: ["work", "work", "work", "work", "carry", "move"], minCapacity: 500 },
    { parts: ["work", "work", "work", "carry", "move"], minCapacity: 400 },
    { parts: ["work", "work", "carry", "move"], minCapacity: 300 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  hauler: [
    // RCL7+ 无路大运力档 [10C,10M] @1000：1:1 CARRY:MOVE 平原满速，运力 500/趟。
    // 无道路覆盖的房间或远矿路径上用此档，比 6C6M 运力 +67%。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1000,
    },
    // RCL3+ 大运力档：同样吞吐用更少 creep，省 CPU/寻路/spawn 孵化窗。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    // 300–599 补档：RCL2（容量 550）流动性陷阱高发期，卡 3C 档只有 150 运力 —
    // 断档会放大 colonyState 振荡。
    {
      parts: ["carry", "carry", "carry", "carry", "carry", "move", "move", "move", "move", "move"],
      minCapacity: 500,
    },
    {
      parts: ["carry", "carry", "carry", "carry", "move", "move", "move", "move"],
      minCapacity: 400,
    },
    { parts: ["carry", "carry", "carry", "move", "move", "move"], minCapacity: 300 },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  // Porter 粮道员 — storage→controller container/link 长途单向补给（E2+ storage 落成后上岗）。
  // 设计原则：与 distributor 相反，porter 跑长距离（storage→cc 20+ 格），
  // 大运力摊销往返；纯 CARRY+MOVE 天然零疲劳（CARRY 不计疲劳部件），平原满速。
  // 常驻 1 只，station 抽干（<20%）时 demand 编制 +1 应急。
  porter: [
    // [10C,10M] @1000：carry=500 — 长途 21 格单程，大载具摊销通勤。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1000,
    },
    // [6C,6M] @600：carry=300 — 中期过渡档。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    // [4C,4M] @400：低能期保底档。
    {
      parts: ["carry", "carry", "carry", "carry", "move", "move", "move", "move"],
      minCapacity: 400,
    },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  // Distributor — storage→spawn/extension/tower 短距离快速分发。
  // 设计原则：distributor 不是 hauler！hauler 走长距离（container→storage 20-50 格），
  // 需要大运力减少往返。distributor 走短距离（storage→sink 3-10 格），需要的是
  // 快速响应 + 快速孵化 + 高频次小批量。body 太大 = 孵化慢(每部件 3 tick) + 闲置时
  // 纯浪费（所有 sink 满了后 distributor 无事可做，大 body 的摊销成本更高）。
  // 理想运力 = 一轮核心 sink 需求（spawn 300 + extension 50×N）：
  //   RCL4: 1s+2ext=400, RCL5: 1s+4ext=500, RCL6: 1s+6ext=600,
  //   RCL7: 1s+8ext=700, RCL8: 1s+10ext=800
  // 但不需要一趟填满 — 距离短可以多跑几趟，小 body 快孵快响更划算。
  distributor: [
    // 无路平原档：1:1 CARRY:MOVE 保证平原满速（无疲劳），快速响应。
    // [6C,6M] @600：carry=300 — 一趟填满 spawn(300) 或 6 个 extension。
    // RCL4(1300) 起孵，5-6 格距离 2-3 趟覆盖全部核心 sink。
    // 孵化时间 18 tick — 远快于 10C10M 的 30 tick。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    // [4C,4M] @400：carry=200 — RCL3(800) 起用，一趟填 4 个 extension 或 2/3 个 spawn。
    // 孵化 12 tick，极快响应。早期核心 sink 少，200 运力够用。
    {
      parts: ["carry", "carry", "carry", "carry", "move", "move", "move", "move"],
      minCapacity: 400,
    },
    // [3C,3M] @300：carry=150 — 最低档，保底能填 3 个 extension 或半管 spawn。
    { parts: ["carry", "carry", "carry", "move", "move", "move"], minCapacity: 300 },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  linkKeeper: [
    // 固定岗位只搬 200/趟：4C1M 足够在 Link 冷却前排空一轮，且孵化便宜。
    {
      parts: ["carry", "carry", "carry", "carry", "move"],
      minCapacity: 300,
    },
    { parts: ["carry", "carry", "move"], minCapacity: 200 },
  ],
  upgrader: [
    // 站桩升级：1 CARRY 承接 withdraw、2 MOVE 通勤，其余全 WORK。
    // RCL<8 无引擎升级上限，大 body 直接提升升速（每 WORK = 1 energy/tick）。
    // [40W,2C,2M] @4200：RCL7 冲刺档的取能缓冲版 — 2 CARRY 缓存 100 能量，
    // 在 controller link 冷却（私服实测 3–14 tick）期间减少取能空窗。
    // 必须排在 1C 档**之前**：selectBody 按模板顺序取第一个可负担档，
    // 容量 5300 会选本档；容量 4200–4249 时本档不可负担，才回退 1C。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "move",
        "move",
      ],
      minCapacity: 4250,
    },
    // [40W,1C,2M] @4200：RCL7(5300) 冲刺档 — 40/tick 升速，比 15W 快 2.7x。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "move",
        "move",
      ],
      minCapacity: 4200,
    },
    // [25W,1C,2M] @2700：RCL6(3000) 冲刺档 — 25/tick 升速。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "move",
        "move",
      ],
      minCapacity: 2700,
    },
    // [15W,1C,2M] @1650：RCL5(1800) 起可孵；RCL8 单 creep 恰好顶满官方 15 energy/tick 上限。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "move",
        "move",
      ],
      minCapacity: 1650,
    },
    // [8W,2C,2M] @1000：RCL4(1300) 主力档。
    // 原 1C(950) 只在贴着 CC 站桩（range 1，可同 tick withdraw+upgrade）时够用；
    // 线上 W39S55 实测两只升级器在 controller range 2–3，50 能量只够 6 拍，随后花数拍
    // 走到 CC 再走回 ⇒ 占空比 ≈43%、controller 掉到 6/拍。2C 把工作窗拉到 12.5 拍，
    // 同时减少 upgrader 的 move API 调用（traffic 是动作量成本，已证）。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "move",
        "move",
      ],
      minCapacity: 1000,
    },
    // [4W] @500：RCL2-3(550/800) 过渡档。
    { parts: ["work", "work", "work", "work", "carry", "move"], minCapacity: 500 },
    { parts: ["work", "work", "carry", "move", "move"], minCapacity: 350 },
    { parts: ["work", "carry", "move", "move"], minCapacity: 250 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  builder: [
    // RCL8 大工地档 [16W,4C,10M] @2200：16 WORK = 16/tick 建造速度。
    // CARRY 降至 4C=200 — builder 取能受水位限制（满载档满取、中水位 200/趟、低水 50/趟），
    // 8C=400 在中水位取不满纯浪费；4C=200 恰好匹配中水位上限，减少无效 CARRY 投资。
    // 10 MOVE ≥ 20非MOVE/2 道路满速（20非MOVE = 16W+4C）。
    // 孵化 30 tick → 旧 36W body 孵化 36 tick，快 17%。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2200,
    },
    // RCL7 大工地档 [12W,3C,8M] @1550：12 WORK = 12/tick，比 8W 快 50%。
    // 3C=150 匹配 sustained 水位 200/趟的上限（取 150 不超限，留余量给建造消耗）。
    // 8 MOVE = 15非MOVE/2 向上取整 = 8，道路满速。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1550,
    },
    // [8W,2C,5M] @1150：RCL4 主力档。5M ≥ 10非MOVE/2 道路满速。
    // 2C=100 匹配低水位 50/趟两趟能量，不多投资 CARRY。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1150,
    },
    // [4W,2C,3M] @650：RCL3(800) 过渡档。
    {
      parts: ["work", "work", "work", "work", "carry", "carry", "move", "move", "move"],
      minCapacity: 650,
    },
    { parts: ["work", "work", "carry", "move", "move"], minCapacity: 350 },
    { parts: ["work", "carry", "move", "move"], minCapacity: 250 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  remoteHarvester: [
    // 与本地 harvester 同款 5W 站桩 + 额外 MOVE 保证跨房无道路通勤。
    {
      parts: ["work", "work", "work", "work", "work", "carry", "move", "move", "move"],
      minCapacity: 750,
    },
    // [3W,1C,2M] 中容量档。
    { parts: ["work", "work", "work", "carry", "move", "move"], minCapacity: 450 },
    // [2W,1C,2M] 低容量回退。
    { parts: ["work", "work", "carry", "move", "move"], minCapacity: 350 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  remoteHauler: [
    // RCL8 跨房大运力档 [24C,12M] @1800：2:1 配比道路满速，运力 1200/趟。
    // 远矿距离远、往返耗时长，大运力减少趟数 = 减少 CPU 消耗 + 更少 creep 编制。
    // 注意：2:1 配比在无道路时平原半速（满载 24 非 MOVE / 12 MOVE，平原 fat=48/tick，
    // 12 MOVE 消 24/tick → 净积累 24 → 隔 tick 才动一格）。远矿路径修路后此档最优。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1800,
    },
    // RCL7+ 无路平原满速大运力档 [20C,21M,1W] @2150：运力 1000/趟，平原零疲劳满速
    // （非 MOVE 21 × 2 = 42 fatigue，21 MOVE 消 42/tick）。1 WORK = 通勤路上
    // 边走边建规划器铺下的 road site（移动走意图仲裁，build 直发，同 tick 叠加，
    // 不耽误运输）——5 只通勤 hauler 并行施工，30 格路径 ~1-2K tick 铺完。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "work",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2150,
    },
    // RCL8 无路平原满速档 [16C,17M,1W] @1800：运力 800/趟，平原零疲劳满速
    // （17 非 MOVE × 2 = 34 fatigue，17 MOVE 消 34/tick）。1 WORK 同上 —— 通勤建路。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "work",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1800,
    },
    // RCL7 跨房大运力档 [16C,8M] @1200：运力 800/趟，比 8C8M 翻倍。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1200,
    },
    // RCL7 无路平原满速档 [12C,13M,1W] @1350：运力 600/趟，平原零疲劳满速。1 WORK 通勤建路。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "work",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1350,
    },
    // hauler 同款 CARRY+MOVE，额外 MOVE 保证跨房无道路可行进。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 800,
    },
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    { parts: ["carry", "carry", "carry", "move", "move", "move"], minCapacity: 300 },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  // 跨房调拨搬运工：CARRY+MOVE 1:1 平原满速跨房。
  // 模板与 remoteHauler 同构——远距离大运力减少趟数。
  carrier: [
    // RCL8 极限档 [33C,17M] @2500（50 部件上限内的最大 2:1 档）：运力 1650/趟。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2500,
    },
    // RCL8 大运力档 [24C,12M] @1800：运力 1200/趟。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1800,
    },
    // RCL7 中运力档 [16C,8M] @1200：运力 800/趟。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1200,
    },
    // RCL5 标准档 [8C,8M] @800：运力 400/趟。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 800,
    },
    // RCL4 基础档 [4C,4M] @400：运力 200/趟。
    {
      parts: ["carry", "carry", "carry", "carry", "move", "move", "move", "move"],
      minCapacity: 400,
    },
    // 最小档 [2C,2M] @200：运力 100/趟。
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  reserver: [
    // [3C,3M] @1950：reserveController 每 tick 续期 +3，reservation 每 tick 自然
    // 衰减 −1，净 +2/tick —— 从 0 爬到满 5000 约 4 个 reserver 寿命（600t/个）。
    // [2C,2M] @1300：净 +1/tick，可维持满预约（爬得慢）。
    // 满预约 5000 是 reserver 死亡到替补到岗间隙的缓冲：按替补延迟 ~200t 计，
    // 任一 ≥2 CLAIM 档都能让 source 全程不掉容量。
    // 单 CLAIM 档（650）仅作低容量回退：续期 +1 与衰减 −1 净为零，reservation
    // 只能钉死在当前值、reserver 一死即清零（线上实证：三远矿房 resv 长期 =1，
    // source 半容量运转）。
    {
      parts: ["claim", "claim", "claim", "move", "move", "move"],
      minCapacity: 1950,
    },
    { parts: ["claim", "claim", "move", "move"], minCapacity: 1300 },
    { parts: ["claim", "move"], minCapacity: 650 },
  ],
  claimer: [
    // 多 1 MOVE 加速跨房长途通勤 — CLAIM creep 仅 600 tick 寿命，路上省 1 tick 都是占领窗口。
    { parts: ["claim", "move", "move"], minCapacity: 700 },
    { parts: ["claim", "move"], minCapacity: 650 },
  ],
  labTender: [
    // 化合物搬运只需背包与腿：无 WORK（不采集不施工，不参与能量分配）。
    // 顶档取 RCL8 的 12 部件上限 = 6C6M ⇒ 背包 300，**正好一趟填满一个 input lab
    // （REACTION_LOAD_TARGET=300）**；此前的 4C4M 只有 200，每个装料目标要跑两趟。
    // 实测依据（10:33）：反应产率约 90 单位/25 分钟 ≈ 理论值的 1.2%，瓶颈是 carrier 趟次
    // 而不是 lab 或配方 ⇒ 加容量而非加 creep：**多孵一只 creep 会直接吃 creeps 相的 CPU，
    // 而 G6（CPU 档）才是现在真正挡扩张的那道闸**，所以宁可把身子做大。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 650,
    },
    { parts: ["carry", "carry", "move", "move"], minCapacity: 200 },
  ],
  mineralMiner: [
    // 站桩矿工：extractor 5-tick 冷却，1 WORK=1/tick、上限 10/tick 需 10 WORK；
    // 必须含 CARRY（harvestMineral 检查剩余容量>0，空 CARRY 永不触发）。按容量平滑降级。
    {
      parts: [
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "work",
        "carry",
        "move",
      ],
      minCapacity: 1250,
    },
    { parts: ["work", "work", "work", "work", "work", "carry", "move"], minCapacity: 650 },
    { parts: ["work", "work", "work", "carry", "move"], minCapacity: 450 },
    { parts: ["work", "carry", "move"], minCapacity: 200 },
  ],
  remoteDefender: [
    // 远矿防御者改用 RANGED_ATTACK kiting 战术 — 边退边打，近战 NPC 入侵者永远
    // 够不到，实现无损击杀。对 RANGED_ATTACK 型入侵者也能在射程内对射不落下风
    // （我方有 TOUGH 吸伤 + 数量优势）。
    //
    // 社区最佳实践（screepspl.us Combat 指南）：RANGED_ATTACK 射程 3 无 counter-attack
    // 风险，kiting = 边退边打使近战敌人永远够不到 — 对 NPC 入侵者/无 ranged 敌人无损。
    // TOUGH 前置吸伤保住 RANGED_ATTACK 输出窗口。MOVE:非MOVE = 1:1 平原满速。
    //
    // NPC 入侵者数据（docs.screeps.com/invaders）：
    //   轻型（RCL<4）：Melee [3T,5A,5M] 1500hp / Ranged [3T,3R,3M,1H] 1200hp
    //   重型（RCL≥4）：Melee [7T,11A,11M] 3700hp / Ranged [5T,7R,7M,3H] 2900hp
    // 需要的击杀时间（单只 3R kiter = 30 dmg/tick）：
    //   轻型 melee 1500hp → 50 tick；重型 melee 3700hp → 124 tick
    //   轻型 ranged 1200hp → 40 tick；重型 ranged 2900hp → 97 tick
    // 多只 kiter 车轮战可显著缩短：3 只 3R = 90 dmg/tick → 重型 melee 41 tick、
    // 重型 ranged 32 tick。配合 flee 机制（经济 creep 撤离），defender 有充足时间。

    // RCL8 满编 [3T,6R,9M] @1650：6 RANGED_ATTACK = 60 dmg/tick，
    // 3 TOUGH 吸 300 伤保住输出窗口。9:9 = 1:1 平原满速 kiting。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1650,
    },
    // RCL6 [2T,4R,6M] @1100：4 RANGED_ATTACK = 40 dmg/tick。
    {
      parts: [
        "tough",
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1100,
    },
    // RCL4 [1T,3R,4M] @650：3 RANGED_ATTACK = 30 dmg/tick。
    // 与 rangedAttacker 的 RCL5 档一致 — 远矿 defender 在无塔环境下需自给火力。
    {
      parts: [
        "tough",
        "ranged_attack",
        "ranged_attack",
        "ranged_attack",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 650,
    },
    // RCL3 [1T,2R,3M] @460：2 RANGED_ATTACK = 20 dmg/tick。
    // 75 tick 击杀轻型 melee 入侵者 — 配合经济 creep flee 撤离，时间窗口充裕。
    {
      parts: ["tough", "ranged_attack", "ranged_attack", "move", "move", "move"],
      minCapacity: 460,
    },
    // 最小档 [1R,1M] @200：10 dmg/tick，kiting 入侵者。
    // 即使最低能量也能产出有效战力 — kiting 使其不会被近战入侵者击杀。
    { parts: ["ranged_attack", "move"], minCapacity: 200 },
  ],
  defender: [
    // 本房防御者：与塔协同贴脸输出，1:1 ATTACK:MOVE 无路面也能追击。
    // RCL8 重防档 [8T,16A,16M] @2160：16 ATTACK = 480 dmg/tick，8 TOUGH 吸 800 塔伤
    // 保住 ATTACK 输出窗口。TOUGH 前置是关键 — 塔伤按部件顺序命中，TOUGH 先死
    // 保护后面的 ATTACK 不被摧毁（部件摧毁后输出骤降）。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "tough",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2160,
    },
    // RCL7+ 重防档 [4T,10A,10M] @1340：TOUGH 前置吸塔伤，10 ATTACK = 300 dmg/tick。
    // 仅比无 TOUGH 版多 40 能量（4×10），但塔下存活率显著提升。
    {
      parts: [
        "tough",
        "tough",
        "tough",
        "tough",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1340,
    },
    // [10A,10M] RCL5+ 主力档，300 damage/tick（无 TOUGH — 和平期足够）。
    {
      parts: [
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1300,
    },
    // [6A,6M] RCL3-4 档。
    {
      parts: [
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "attack",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 780,
    },
    // [4A,4M] RCL2-3 档。
    {
      parts: ["attack", "attack", "attack", "attack", "move", "move", "move", "move"],
      minCapacity: 520,
    },
    // [2A,2M] 早期最小可用防御。
    { parts: ["attack", "attack", "move", "move"], minCapacity: 260 },
    // [A,M] 绝境档 — 有防御总比没有强。
    { parts: ["attack", "move"], minCapacity: 130 },
  ],
};

/**
 * 道路优化 body 变体（约束 HA-10）：RCL4+ 核心物流路已铺设时使用 —
 * 1 MOVE 可在道路上带动 2 CARRY（fatigue-free）；道路未覆盖时退回默认模板。
 */
const ROAD_OPTIMIZED_BODIES: Readonly<Record<string, readonly BodyTemplate[]>> = {
  hauler: [
    // RCL8 道路顶档 [32C,16M] @2400：道路 2:1 配比满速，运力 1600/趟。
    // RCL8(12300) 容量远超此档 — 但 32C 已是单趟饱和点（storage→spawn 一趟填满），
    // 更多 CARRY 只增加孵化时间与成本而吞吐无增益（spawn 窗口是瓶颈）。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 2400,
    },
    // [16C,8M] @1200：RCL4(1300) 顶档。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 1200,
    },
    // [8C,4M] @600：RCL3(800) 档。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    { parts: ["carry", "carry", "carry", "carry", "move", "move"], minCapacity: 300 },
  ],
  // Distributor 道路优化 — distributor 专属设计，不与 hauler 共用！
  // hauler 走长距离（container→storage 20-50 格），需要大运力减少往返。
  // distributor 走短距离（storage→sink 3-10 格），核心需求是快速响应。
  // 道路上 1 MOVE 可带 2 CARRY（fatigue-free），用 2:1 配比降低 MOVE 投入。
  // 但 CARRY 上限控制在 8C=400 — 一趟填满 spawn(300)+2 个 ext 或覆盖大部分核心 sink。
  // 大于 8C 的 carry 在所有 sink 满后就是纯闲置浪费（distributor 无 WORK 不能升级/建造）。
  distributor: [
    // RCL5+ 道路档 [8C,4M] @600：carry=400 — 道路满速，一趟覆盖 spawn+2ext 或 8 个 ext。
    // 孵化 12 tick，快速响应。距离短（5 格）则 1 趟/tick 即可填满一轮。
    // 不用更大的 body：distributor 闲置时大 body 摊销成本 = 纯支出无收益。
    {
      parts: [
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "carry",
        "move",
        "move",
        "move",
        "move",
      ],
      minCapacity: 600,
    },
    // RCL4 道路档 [6C,3M] @450：carry=300 — 一趟填满 spawn 或 6 个 ext。
    // 孵化 9 tick。RCL4(1300) 容量充裕，但 distributor 不需要大 body。
    {
      parts: ["carry", "carry", "carry", "carry", "carry", "carry", "move", "move", "move"],
      minCapacity: 450,
    },
    // RCL4 入门档 [4C,2M] @300：carry=200 — 早期 sink 少，够用。
    { parts: ["carry", "carry", "carry", "carry", "move", "move"], minCapacity: 300 },
  ],
};

/** P0 恢复用的最小可用 body — 始终为 [WORK, CARRY, MOVE]，成本 200 能量。 */
export const RECOVERY_BODY: BodyPartConstant[] = ["work", "carry", "move"];

/** 各 body 部件的成本。使用与 BodyPartConstant 值匹配的字符串键。 */
const PART_COST: Readonly<Record<string, number>> = {
  move: 50,
  work: 100,
  carry: 50,
  attack: 80,
  ranged_attack: 150,
  heal: 250,
  claim: 600,
  tough: 10,
};

export function bodyCost(body: readonly BodyPartConstant[]): number {
  return body.reduce((sum, part) => sum + (PART_COST[part] ?? 0), 0);
}

/** 按可采量上限裁剪 CARRY；不改变 WORK/MOVE 配比，只去掉注定装不满的运力。 */
export function capBodyCarry(
  body: readonly BodyPartConstant[],
  maxCarryParts: number,
): BodyPartConstant[] {
  let remaining = Math.max(0, Math.floor(maxCarryParts));
  return body.filter(part => {
    if (part !== "carry") return true;
    if (remaining <= 0) return false;
    remaining -= 1;
    return true;
  });
}

/**
 * 选择适合 spawn 能量容量的最佳 body；无档位匹配时回退 RECOVERY_BODY，
 * 确保 P0 孵化不因 body 选择阻塞。options.rcl ≥ 4 时 hauler 走道路优化变体（HA-10）。
 * options.hasRoad = false 时 remoteHauler 跳过 2:1 道路配比档，选 1:1 平原满速档。
 */
export function selectBody(
  role: string,
  energyCapacityAvailable: number,
  options?: { rcl?: number; hasRoad?: boolean },
): BodyPartConstant[] {
  // 可负担性必须按这份 body 的**真实成本**判：`minCapacity` 是模板自己声明的"档位下限"，
  // 不等于 `bodyCost(parts)`。只看 minCapacity 时，一个容量刚好卡在某个数值上的房会拿到
  // 永远付不起的 body —— 线上幼房 W38S56 `energyCapacityAvailable=450`，队列里却躺着
  // cost 500 的 upgrader 与 cost 800 的 hauler：这种请求在 spawn-manager:478 每次尝试都
  // `retries++`，烧穿 maxRetries(12) 即 purge → 隔离 1000 拍，于是"这条道孵不出人"被
  // 当成配置错误反复惩罚（升级道/防线/建造力先后各中招一次）。
  const affordable = (t: BodyTemplate): boolean =>
    energyCapacityAvailable >= t.minCapacity && bodyCost(t.parts) <= energyCapacityAvailable;

  // 远矿 hauler 无路场景：跳过 2:1 配比档（第 0、2 档），选 1:1 平原满速档。
  // hasRoad 默认 true（保守：有路优先），仅远矿路径明确无路时传 false。
  if (role === "remoteHauler" && options?.hasRoad === false) {
    const templates = BODY_TEMPLATES[role];
    if (templates) {
      // 无路档索引：跳过 2:1 道路配比档（idx 0 和 3），只查 1:1 平原满速档及后续。
      // idx 0 [24C,12M] 和 idx 3 [16C,8M] 是 2:1 配比（平原半速），其余为 1:1（平原满速）。
      const roadlessIndices = [1, 2, 4, 5, 6, 7, 8]; // 1:1 档 + fallback 档
      for (const idx of roadlessIndices) {
        if (idx >= templates.length) break;
        const t = templates[idx]!;
        if (affordable(t)) return [...t.parts];
      }
    }
  }

  if (options?.rcl !== undefined && options.rcl >= 4) {
    const roadTiers = ROAD_OPTIMIZED_BODIES[role];
    if (roadTiers) {
      for (const t of roadTiers) {
        if (affordable(t)) return [...t.parts];
      }
    }
  }

  const templates = BODY_TEMPLATES[role];
  if (templates) {
    for (const t of templates) {
      if (affordable(t)) return [...t.parts];
    }
  }
  return [...RECOVERY_BODY];
}

/**
 * 角色最低档模板 body（无视能量约束）— RECOVERY_BODY 兜底对必需部件非
 * [W,C,M] 的角色是陷阱：缺能量时 defender 会拿到无 ATTACK 的 [W,C,M]、
 * hauler 平白多买用不上的 WORK。调用方在回退产物缺必需部件时改用它：
 * 请求带最低档 body 排队，能量一到位即孵出真正可用的单位。
 */
export function minimalBodyFor(role: string): BodyPartConstant[] {
  const templates = BODY_TEMPLATES[role];
  const last = templates?.[templates.length - 1];
  return last ? [...last.parts] : [...RECOVERY_BODY];
}

/**
 * 将 body 降级以适应当前可用能量。
 * 每次移除最贵的可移除部件（优先砍 WORK=100，保留 CARRY/MOVE），
 * 直到成本满足或无可移除部件。至少保留 requiredParts 中每种各一个。
 * 默认要求 [WORK, CARRY, MOVE]；hauler 等纯 CARRY+MOVE 角色可传入 ["carry", "move"]。
 * 如果连最小 body 也无法满足，返回 undefined（调用方应推迟请求）。
 *
 * MOVE 配比守卫（关键）：CARRY 与 MOVE 同价（各 50），朴素「砍最贵」会把
 * MOVE 一路砍到只剩 1 个 —— 产出 nC1M 独腿 body，满载后 fatigue 恢复趋零，
 * 无路时寸步难移，transfer 永远 ERR_NOT_IN_RANGE 卡死（线上实测全房停摆根因）。
 * 因此移除时对 MOVE 施加地板：保证 MOVE 数 ≥ 其余部件数的一半（向上取整）。
 * 引擎疲劳机制：非 MOVE 部件平原产 2 fatigue/格、道路 1、沼泽 10，每 MOVE 消 2/tick —
 * 2 非MOVE : 1 MOVE 是道路 fatigue-free 的临界配比，平原为半速（隔 tick 一格），
 * 仍保有可用机动性，不会退化为独腿卡死。
 */
export function degradeBody(
  body: readonly BodyPartConstant[],
  energyAvailable: number,
  requiredParts: readonly BodyPartConstant[] = ["work", "carry", "move"],
): BodyPartConstant[] | undefined {
  const parts = [...body];

  while (bodyCost(parts) > energyAvailable) {
    const counts = new Map<string, number>();
    for (const p of parts) counts.set(p, (counts.get(p) ?? 0) + 1);

    const moveCount = counts.get("move") ?? 0;
    const nonMoveCount = parts.length - moveCount;

    // 找最贵的可移除部件（满足 requiredParts 与 MOVE 配比约束）。
    let worstIdx = -1;
    let worstCost = -1;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const cost = PART_COST[p] ?? 0;
      if (cost < worstCost) continue;
      // 每种 requiredParts 至少保留 1 个。
      const isRequired = requiredParts.includes(p);
      const currentCount = counts.get(p) ?? 0;
      if (isRequired && currentCount <= 1) continue;
      // MOVE 配比守卫：移除后仍须 move ≥ ceil(nonMove/2)，否则跳过该 MOVE。
      if (p === "move") {
        const moveAfter = moveCount - 1;
        const needed = Math.ceil(nonMoveCount / 2);
        if (moveAfter < needed) continue;
      }
      worstIdx = i;
      worstCost = cost;
    }

    if (worstIdx === -1) break; // 无可移除部件（保配比后卡住）
    parts.splice(worstIdx, 1);
  }

  for (const part of requiredParts) {
    if (!parts.includes(part)) return undefined;
  }
  if (bodyCost(parts) > energyAvailable) return undefined;
  return parts;
}
