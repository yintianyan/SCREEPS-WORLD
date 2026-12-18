# 配置化重构盘点与实施指南

**盘点日期：2026-12-11**  
**实施状态：2026-12-13 完成（第 0–4 步全部落地，见文末「实施记录」）**  
**范围：** 将可治理的运行策略参数归并到 `CONFIG`，保持当前默认数值与行为不变；本文件不要求把所有数字都变成可配置项。

## 1. 结论与边界

建议按“策略参数集中定义、算法和协议事实留在实现附近”的范围推进。当前 `CONFIG` 已有 `economy`、`defense`、`remote`、`expansion`、`posture`、`layout`、`boost`、`capacity`、`agenda` 等分区；主要工作是补齐空缺、把分散在域默认对象中的策略参数接到现有配置树，并去掉重复默认值。

扫描口径如下：

- `src/config/index.ts` 的配置树约有 444 个非嵌套对象属性值；数组和表达式也各按一个属性值计数，因此这不是严格的标量叶节点数，更不等于 444 个策略阈值。
- 首轮命名常量/默认对象扫描命中 361 行候选模式，涉及 124 个源码文件。**该扫描不覆盖所有内联数字条件**，结果也混有枚举编码、局部实现常量和重复使用点，不能视为完整配置项数量。
- 发现 38 个 `DEFAULT_*` / 默认值定义，其中 22 个是 `*Options` 类型的默认对象。它们是第一批高价值盘点对象，详见下表。
- 复核文档时又发现：配置中的若干条目没有生产消费者，以及一批内联策略阈值和跨模块重复门槛。下文补列这些已确认项，并明确仍待逐字段核查的范围。

估算：**实用配置化约 7–12 个工程日**（含逐字段盘点、实施与定向验证）；如果把所有局部数字都迁入配置、连算法常数和协议代码也一起参数化，约 2–4 周且不建议采用。

## 2. 纳入与排除规则

### 应集中到 `CONFIG`

- 会改变业务决策的阈值、水位、储备、比例、评分权重、预算、容量上限、名额、TTL、冷却、重试次数和运行间隔。
- 多个调用方必须遵循同一业务含义的参数，即使现值相同但各自维护。
- 可被运营调优、需要审计来源或需要对照生产观测解释的值。

### 保留为实现常量或协议定义

- Screeps 引擎事实和空间/类型事实，例如房间宽高、方向枚举、资源常量、body part 能力值。
- 事件原因码、紧凑 Memory 编码、状态枚举到短码的映射；它们属于协议，不是运行策略。
- 单个算法内部的步进/下标/哨兵值，以及没有独立调优语义的公式系数。若同一系数在多处承担同一业务含义，再提升为配置候选。
- 仅为序列化测试、模拟夹具或编译期类型服务的数值，不应仅因“是数字”而配置化。

## 3. 高优先级配置族清单

表中目标路径是建议路径。实施时须先比对现有配置，复用已有字段，不得创建同义副本。`domain` 默认对象可以继续作为纯函数的类型/注入边界，但生产默认值应只由 `CONFIG` 提供。

| 配置族               | 当前默认定义 / 入口                                                                                                                                                                                                                        | 建议归属                                                                               | 优先级与注意点                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 殖民相位             | [`phase.ts`](../src/domain/economy/phase.ts#L125) 的 `PhaseOptions`、`DEFAULT_PHASE_OPTIONS`；生产入口 [`room-state.ts`](../src/systems/room/room-state.ts#L275) 不传 options                                                              | `CONFIG.economy.phase`                                                                 | **P0**。线上实际使用域内默认值；完整保留现值、迟滞语义、比例/能量单位。`harvesterMinStaffing` 已引用 `CONFIG.roles.harvester.minCount`，必须继续保持单源。 |
| 帝国姿态             | [`posture.ts`](../src/domain/strategy/posture.ts#L67) 的 `DEFAULT_POSTURE_OPTIONS`；[`empire-strategy.ts`](../src/systems/empire/empire-strategy.ts#L78) 已合并 `DEFAULT → CONFIG.posture → 环境基线 → strategyOverrides`                  | `CONFIG.posture`                                                                       | **P0**。已有较完整的接线范例；对照配置对象逐字段找出仍只来自 DEFAULT 的参数，保留当前优先级和实际值落盘逻辑。                                              |
| 扩张规划策略         | `expansion/{plan-lifecycle,ranking,risk,payback,pressure,expansion-cooldown,rhythm,budget,scoring,cost-model}.ts` 的默认 Options/Policy                                                                                                    | `CONFIG.expansion`                                                                     | **P0**。配置分区已存在，重点是将默认对象逐项映射到现有树；扩张超时、暂停、成本/收益门槛须区分单位和用途。                                                  |
| 帝国容量、预算与恢复 | `strategy/{capacity,budget,safety-margin,economic-health,readiness,agenda,recovery-lifecycle}.ts` 默认策略                                                                                                                                 | `CONFIG.capacity`、`CONFIG.agenda`、`CONFIG.energy` 或新增 `CONFIG.strategy` 子段      | **P1**。先查当前已存在的 capacity/agenda/energy 字段，避免重复。重试策略和恢复阈值属于业务策略；恢复状态码不属于配置。                                     |
| 房间布局             | `layout/{anchor-selection,corridor-roads,road-policy,constraint-placer,task-factory}.ts` 的权重、Policy/Placer/Defense 默认值                                                                                                              | `CONFIG.layout`、`CONFIG.construction`、`CONFIG.defense`                               | **P1**。模板/结构配额可能触及布局验收门槛；约束、权重、名额需与现有 blueprint 和 construction 配额区分。                                                   |
| 资源健康与瓶颈       | `economy/{resource-health,bottleneck}.ts` 默认 Options；`ownership.ts` 的 `DEFAULT_SAFETY_RESERVE_RATIO`                                                                                                                                   | `CONFIG.economy`                                                                       | **P1**。水位、储备比例应合并同义定义；资源定义表本身是域数据，只有运行策略阈值纳入配置。                                                                   |
| 远矿评估策略         | `remote/{economic-health,operation-budget,remote-value}.ts` 的默认配置对象                                                                                                                                                                 | `CONFIG.remote`                                                                        | **P1**。已有远矿参数较多；按收益、预算、健康度分组复用现有字段。不要把远矿目标的持久化人工策略混同为静态默认配置。                                         |
| 物流链路模型         | `flow-planner.ts` 的 `DEFAULT_LINK_CAPACITY`、`DEFAULT_LINK_LOSS_RATIO`；`links.ts` 的 `DEFAULT_LINK_ROLE_RANGES`                                                                                                                          | `CONFIG.economy.link` / `CONFIG.logistics`                                             | **P1**。先确认是否已有 `CONFIG.economy.link`（源码已有消费路径）；所有 link 算法与房间角色应使用同一参数对象。                                             |
| Boost 策略           | `industry/boost.ts` 的 `DEFAULT_BOOST_POLICY`                                                                                                                                                                                              | `CONFIG.boost`                                                                         | **P2**。已有 `boost` 分区，核对现有字段与可选化合物门槛，区分策略和化合物配方常量。                                                                        |
| 运营周期、TTL 与容量 | `operation/reservation.ts` 的默认 TTL；`agenda-manager.ts` 的 deadline/retention/cache TTL；`power-farm-manager.ts` 的 creep 生命周期；`intelligence.ts`、`room-observer.ts`、`deposit-manager.ts` 的刷新/老化周期；各类日志/队列/缓存 CAP | `CONFIG.memory.ttl`、`CONFIG.agenda`、`CONFIG.remote`、`CONFIG.telemetry` 或相应域分区 | **P2**。这是分布最广的一族；逐个核实是否已有等价配置，尤其不同消费者的同名 TTL 不一定同义。存储协议上限与业务保留时长应分开。                              |

### 第二轮发现的内联阈值与重复门槛

首轮扫描依赖命名常量和默认对象，因此漏掉了直接写在条件/公式里的策略值。以下是复核时已经确认的实例，实施时应纳入逐字段清单：

| 候选             | 代码证据                                                                                                                                                                                                                               | 建议处理                                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 施工能量压力梯度 | [`queue.ts`](../src/domain/construction/queue.ts#L349) 内联 `0.3`、`0.8`、`0.5`、`0.6`、`0.9`；只把 `maxEnergyFloor` 接到了配置                                                                                                        | 把拐点、基础比例和上限比例放入现有 `CONFIG.construction`，并保留已有 `CONFIG.construction.maxEnergyFloor`。                                       |
| 道路维修阈值     | [`repair.ts`](../src/creeps/engine/actions/repair.ts#L27) 的急救进场比例 `0.15`、常规维修放手线 `0.9`；现有 `CONFIG.construction.roadRepairThreshold=0.4` 和 `lowStorageRoadHits=0.3` 含义不同                                         | 将急救线、放手线明确归入 `CONFIG.construction`；不要拿已有常规线或低储线替代它们。                                                                |
| 扩张候选地形门   | [`candidate.ts`](../src/domain/expansion/candidate.ts#L182) 与 [plan-adapter.ts](../src/systems/empire/expansion/plan-adapter.ts#L171) 重复使用 wall ratio `0.5`、锚点距离 `25`、锚点评分 `0`、遗留 spawn 距离 `12`、模板可放率 `0.85` | 收敛到一个候选门配置对象，并让“发现/重评”和“执行前复核”共用同一门控函数，避免只统一数值但逻辑继续漂移。建议归 `CONFIG.expansion.candidateGates`。 |
| 路由缓存 TTL     | [`agenda-manager.ts`](../src/systems/empire/agenda-manager.ts#L81) 是 `5000`；[`logistics-planner.ts`](../src/systems/room/logistics-planner.ts#L351) 另传同值给 `RouteCache.sweep`                                                    | 同语义 TTL 应有一个来源；归 `CONFIG.logistics.routeCacheTtl` 或共用单一常量，并同时接到两个缓存。                                                 |
| 地形可行性分类   | [`terrain-context.ts`](../src/domain/defense/terrain-context.ts#L204) 用 `0.75/0.5/0.25` 分类可行走性                                                                                                                                  | 若要运营调优，归防御/战术配置；若只是模型标签边界，保留为有名算法常量并说明原因。                                                                 |
| 建筑段上限       | [`config/index.ts`](../src/config/index.ts#L27) 的 `300_000_000` 是官方 wall/rampart hit 上限                                                                                                                                          | **不建议配置化**：这是引擎事实，应归入排除项，而非可运营调参。                                                                                    |

### 配置声明但无生产消费者的条目

对配置叶字段做文本引用筛查并抽查消费者后，确认以下条目目前不能视为“已经生效的配置”。此类项目应先选择接线或移除，不应仅因为它们出现在 `CONFIG` 就计入已配置覆盖率。

| 配置 / API                                                                                                      | 当前证据                                                                                    | 处理建议                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `CONFIG.memory.ttl` 全表（`telemetryRing`、`economyRing`、`eventLogRing`、`skipReasons`、`deadCreepPathCache`） | 除配置表自检外，没有生产代码读取；实际环容量和清理仍由 segment/kernel 中的独立常量/钩子决定 | 明确它是纯治理登记，或接线消费者并从配置推导实际容量/TTL。若继续作为登记表，需有测试校验登记与消费者实现一致。 |
| `CONFIG.memory.segments.maxActive`                                                                              | 运行时只使用各 segment 的 ID；上限值只在配置测试/注释中出现                                 | 若此上限是运行约束，加入启动/CI 配额校验；否则标注为文档元数据，不纳入有效运行配置统计。                       |
| `CONFIG.telemetry.eventDetectionInterval`                                                                       | 当前生产代码没有字段读取                                                                    | 接入事件检测调度，或删除此未生效配置；不能假设它正在控制采样周期。                                             |
| `CONFIG.logistics.promoteAfterTicks` 与 `promoteAged()`                                                         | `promoteAged()` 只有定义和单测调用，没有生产调用；因此配置字段不会触发请求老化提级          | 业务需要老化提级则把它接入物流请求池运行路径；若该策略退役，则一起移除函数、配置和仅针对其行为的测试。         |
| `CONFIG.economy.buildEnergySurplus`                                                                             | 生产代码无读取；目前只留在配置注释/测试说明中，常规施工门改由 `maxEnergyFloor` 控制         | 核对 builder 供能门是否已完全退役；确认后删掉 stale 配置。                                                     |
| `CONFIG.war.squadBase`、`CONFIG.war.squadPerTower`                                                              | 生产代码无读取                                                                              | 对照当前编队人数公式确认是否遗留配置；如当前公式自有配置，删掉这两个影子字段。                                 |

另有 `CONFIG.memory.ttl` 的登记值与实际 `CPU_RING_CAPACITY`、`ECONOMY_RING_CAPACITY` 等容量存在“看起来相等但没有推导关系”的情况。若希望保留统一 TTL 表，应确定采样频率和环容量谁是源，再推导另一项；不可手工维护两套值。

### 默认策略对象逐文件索引

下面是扫描到的 38 个默认定义入口，供实施时建立逐字段迁移表；其中并非每个字段都一定应成为用户可调参数。

| 域                       | 文件与默认定义                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Economy                  | `domain/economy/phase.ts: DEFAULT_PHASE_OPTIONS`；`resource-health.ts: DEFAULT_RESOURCE_HEALTH_OPTIONS`；`bottleneck.ts: DEFAULT_BOTTLENECK_OPTIONS`；`links.ts: DEFAULT_LINK_ROLE_RANGES`；`ownership.ts: DEFAULT_SAFETY_RESERVE_RATIO`                                                                                                                                                                                                 |
| Strategy                 | `domain/strategy/posture.ts: DEFAULT_POSTURE_OPTIONS`；`capacity.ts: DEFAULT_CAPACITY_OPTIONS`；`agenda.ts: DEFAULT_AGENDA_OPTIONS`；`budget.ts: DEFAULT_BUDGET_OPTIONS`；`economic-health.ts: DEFAULT_HEALTH_OPTIONS`；`readiness.ts: DEFAULT_READINESS_OPTIONS`；`safety-margin.ts: DEFAULT_SAFETY_MARGIN_OPTIONS`；`recovery-lifecycle.ts: DEFAULT_MAX_ATTEMPTS / DEFAULT_RETRY_POLICIES`                                             |
| Expansion                | `domain/expansion/plan-lifecycle.ts: DEFAULT_LIFECYCLE_OPTIONS`；`ranking.ts: DEFAULT_RANKING_OPTIONS`；`risk.ts: DEFAULT_RISK_OPTIONS`；`payback.ts: DEFAULT_PAYBACK_OPTIONS`；`pressure.ts: DEFAULT_PRESSURE_OPTIONS`；`expansion-cooldown.ts: DEFAULT_COOLDOWN_CONFIG`；`rhythm.ts: DEFAULT_RHYTHM_OPTIONS`；`budget.ts: DEFAULT_TIERED_BUDGET_OPTIONS`；`scoring.ts: DEFAULT_SCORING_OPTIONS`；`cost-model.ts: DEFAULT_COST_OPTIONS` |
| Layout                   | `domain/layout/anchor-selection.ts: DEFAULT_WEIGHTS`；`corridor-roads.ts: DEFAULT_CORRIDOR_OPTIONS`；`road-policy.ts: DEFAULT_ROAD_OPTIONS`；`constraint-placer.ts: DEFAULT_PLACER_CONFIG`；`task-factory.ts: DEFAULT_DEFENSE_OPTIONS`                                                                                                                                                                                                   |
| Remote                   | `domain/remote/economic-health.ts: DEFAULT_HEALTH_CONFIG`；`operation-budget.ts: DEFAULT_BUDGET_POLICY`；`remote-value.ts: DEFAULT_VALUE_CONFIG`                                                                                                                                                                                                                                                                                         |
| Industry / cross-cutting | `domain/industry/boost.ts: DEFAULT_BOOST_POLICY`；`operation/reservation.ts: DEFAULT_RESERVATION_TTL`；`domain/logistics/flow-planner.ts: DEFAULT_LINK_CAPACITY / DEFAULT_LINK_LOSS_RATIO`；`systems/empire/agenda-manager.ts: DEFAULT_OPERATION_DEADLINE`；`systems/military/power-farm-manager.ts: DEFAULT_CREEP_LIFETIME`                                                                                                             |

## 4. 审查覆盖范围与未完成项

本文件是可执行的**盘点基线**，但当前复核还不能称作“每个数字都已人工审完”：

- 已逐一核对 38 个 `DEFAULT_*` / 默认值定义，并补上了一轮内联策略阈值、重复门槛和无生产消费者配置检查。
- 首轮 361 行搜索只扫描命名默认/常量模式；未对 350 多个 TypeScript 文件里的每一个 numeric literal 完成语义分类。`0/1`、游戏规则参数、公式系数和条件阈值需要从 AST/调用上下文继续筛选。
- 配置无消费者清单是静态引用与定点抽查的结果；动态索引、对象展开、间接传参可能令简单文本扫描误判。表中项目已人工复查，但**整棵 CONFIG 尚未逐叶完成引用证明**。
- 因而，在进入迁移前，第 0 步必须产出逐字段表并关闭未分类项；这不是可以跳过的文档工作，而是将这次审查扩展为完整库存所需的首个实施任务。

额外确认的一项纯重复实现：`power-farm-manager.ts` 同时定义 `DEFAULT_CREEP_LIFETIME` 与 `CREEP_LIFETIME_TICKS`，均为 1500 且分别供不同路径使用。它们对应标准 creep 寿命引擎事实，应合并为一个命名常量，但不放进运行策略配置。

## 5. 已有配置的重点复核项

新增配置前，先完成以下“同义项合并”核验：

1. **相位与经济水位：** `CONFIG.economy` 已有 waterlines/accounting 等子段；把 `PhaseOptions` 放入独立 `phase` 子段，不要把分数阈值、储备能量和比例混成无单位的平面字段。
2. **姿态参数：** `CONFIG.posture` 已经存在，且有环境基线与 Memory override 的高优先级覆盖。只补缺字段，不重建合并链。
3. **布局/施工配额：** `CONFIG.layout` 与 `CONFIG.construction` 已有约束；布局算法权重可以归布局，结构数量限制应留在 construction，避免同值两份。
4. **远矿/扩张：** 两个配置分区都已存在，域内默认值不得继续作为生产侧第二默认源。
5. **Telemetry 与 Memory TTL：** `CONFIG.memory.ttl`、`CONFIG.telemetry` 里已有部分登记项；确认每项由实际 sweeper/采样器消费。治理登记而无消费者的值不应继续增长。
6. **cadence：** 系统注册 `interval` 是初始节律，`CONFIG.cpu.cadenceOverrides` 是治理覆盖；两者语义不同但要有明确覆盖优先级，不能在业务模块再维护相同周期。

## 6. 推荐实施步骤

### 第 0 步：冻结基线与清单

- 以当前 `CONFIG` 与各 `DEFAULT_*` 的数值建立逐字段表：字段名、单位、现值、语义、定义位置、所有生产消费者、现有配置候选、是否写入 Memory、对应测试。
- 先查完全重复和仅名称相似的候选。单位不同（tick/评估轮次、能量/比例、每房/全帝国）不得合并。
- 记录构建产物大小作为基线；本阶段不动数值。

### 第 1 步：先做零行为变化的接线

- 优先迁移 Phase、posture、expansion、strategy 这四组业务策略默认值。
- `CONFIG` 保存唯一生产默认值；纯函数仍接收 Options 参数，以便单测注入边界场景。
- 有多层策略覆盖的域，明确低到高的来源顺序，并让“实际生效值”的观测记录与决策使用同一对象。
- 删除旧 `DEFAULT_*` 中生产值副本；如果保留类型定义，避免再保留一份完整运行默认对象。

### 第 2 步：按域迁移周期、TTL、容量与角色策略

- 每个域单独提交，按 `economy → expansion/strategy → remote/logistics → layout/industry → kernel/telemetry` 推进。
- 同一语义被多个模块使用时，只在对应配置分区定义一次；调用方引用同一字段。
- 协议编码、引擎常量和数据结构硬限制继续留在实现处，并在清单中标明“排除原因”。

### 第 3 步：加入治理防回流

- 增加静态审计清单或 lint 检查：受治理的策略参数必须引用 `CONFIG`；允许例外须有集中登记的理由。
- 检查配置字段被实际消费，清理只有登记、没有消费者的幽灵配置。
- 对单位和命名做约束，例如 `Ticks`、`Ratio`、`Energy`、`Cap`、`PerRoom`，禁止无语义裸数字名。

### 第 4 步：分域验收

- 每个提交至少跑 `npm run typecheck`、受影响域单测、`npm run build`；全部配置迁移结束后跑 `npm run test:unit`、`npm run check:docs` 和完整构建。
- 关键 Phase、姿态、扩张、远矿场景做边界/迟滞/超时回归；对比同输入下迁移前后的决策结果。
- 检查 bundle 大小和配置消费路径；配置值不应导致无意的重复对象或额外每 tick 分配。
- 若改动触及 Memory 中保存的策略覆盖、配置快照或字段形态，再单独按 schema 迁移规范升版本；纯代码默认值搬迁且 Memory 结构不变时不升 Memory schema。

## 7. 工作量拆分

| 工作包           | 内容                                           |       估算 |
| ---------------- | ---------------------------------------------- | ---------: |
| 逐字段盘点       | 语义/单位/重复项/消费者/测试表；确认排除项     | 2–3 工程日 |
| 核心策略接线     | Phase、posture、expansion、strategy 默认值接入 | 2–3 工程日 |
| 周期和其他域接线 | TTL、容量、远矿、物流、布局、industry 等       | 2–4 工程日 |
| 验收和治理       | 回归、静态防回流、文档与构建                   | 1–2 工程日 |

**总计：实用版约 7–12 工程日。** 相比初估增加了 inline 条件、重复生产者和无效配置项的核实成本；多数域可以分小提交并行评审，但须避免并行改同一 `CONFIG` 分区或变更默认数值。

若要求对所有候选文件逐个分类每个数字，并把策略、算法和协议事实都尝试搬迁，粗估 2–4 周；该范围会增加配置维护成本，且违反“配置只承载有业务语义的参数”这一边界。

## 8. 风险与审批

- 本指南假定所有配置迁移保持现有生产值不变。阈值、储备、水位、预算、市场、战争和付费资源策略的数值调整不属于本次重构。
- `AGENT.md` 将 `CONFIG` 数值调整列为人工批复项。实施时应将“结构迁移”和“调参”拆开审查；发现原值疑似错误也先记录，不在迁移提交中顺手改值。
- 最大行为风险不是类型错误，而是覆盖层顺序改变、单位误读、同名异义字段合并，以及原来只供测试注入的参数意外成为生产配置。
- 配置迁移不能取代策略接线：参数存在于 `CONFIG` 但生产调用仍使用域默认值，属于假配置化；每个字段必须能追到消费端。

## 9. 建议首批实施顺序

1. `CONFIG.economy.phase`：保持 `DEFAULT_PHASE_OPTIONS` 完整现值，修改生产默认来源，保留 options 注入测试。
2. `CONFIG.posture` 缺项核对：采用现有环境与 Memory 覆盖链，不重新设计姿态策略。
3. `CONFIG.expansion` 默认策略核对：先覆盖生命周期、评分、风险、收益、节奏和预算对象。
4. `CONFIG.capacity` / `CONFIG.agenda` 与域策略默认值对齐。
5. 其余周期、TTL、容量、缓存 CAP 按域迁移；每一项先证明它是策略，而不是引擎事实或协议约束。

## 10. 实施记录（2026-12-13 收尾）

**已完成**（全部零行为变化，Memory schema 未升版）：

- **第 0/1 步（核心策略接线）**：`economy.phase`（24 字段）、`posture`、`expansion`（10 个子段 + candidateGates 逻辑收敛为共享门控函数 `terrainGateVetoReason`）、`capacity`/`agenda`——域 `DEFAULT_*` 全部改为 CONFIG 引用投影，生产入口显式传参。跨段派生字段（水线豁免/破产线/欠员编制/拓荒编队）以模块常量保持单源。
- **第 2 步（按域迁移）**：remote（economicHealth；operation-budget/remote-value 因零生产消费者**主动跳过**——迁移即制造幽灵配置）、logistics（link capacity/lossRatio、角色半径派生、路由缓存 TTL 双处收敛单源）、layout（anchorWeights/corridor/placer/defense 四子段 + road-policy 投影到既有 `layout.road`）、industry（boost.policy 补齐 roleBoosts/fallbackBoosts/minRcl 三缺项）、周期/TTL 族（agenda 补 reservationTtl/operationDeadline/terminalRetention；新开 `intel` 分区接线 intelligence/room-observer/deposit-manager 调度老化参数）。排除项：各类 CAP/ring 容量（存储协议）、系统注册 interval（cadenceOverrides 治理）、power-farm 寿命常量（引擎事实，两份重复已合并为单一命名常量）。
- **第 3 步（治理防回流）**：`tests/unit/architecture/config-governance.test.ts` 三道闸——幽灵配置审计（全叶子消费证据扫描 + 例外登记 + 摘牌守护）、DEFAULT_* 对象字面量禁令（存量例外集中登记）、CONFIG 键命名约束。例外表即活登记册：幽灵 7 项、待迁移字面量 10 项。
- **第 4 步（分域验收）**：typecheck ✓；全量单测 6193 通过（含新增防回流 + 门控边界用例）；`check:docs` 通过；e2e 素材齐备。**bundle 基线对比：迁移前 855,782 B → 迁移后 856,650 B（+868 B，+0.10%）**——无重复对象膨胀。迟滞回归：关键域（phase/姿态/扩张/远矿）迁移前 1315 → 迁移后 1322 用例（+7 为新增门控边界用例），既有迟滞/边界断言全部原值通过，同输入同决策。

**遗留待办**（治理审计例外表为唯一权威清单）：

1. ~~幽灵配置 6 项业务决策~~（2026-12-14 已处置：三 ring 行接环容量推导、skipReasons 接轮换窗口、maxActive 接配额校验；eventDetectionInterval/promoteAfterTicks/buildEnergySurplus/squadBase/squadPerTower 删除，promoteAged 函数随策略退役一并移除）。
2. ~~P1 待迁移字面量 7 个~~（2026-12-14 已迁移：新开 `CONFIG.strategy` 四子段 budget/safetyMargin/economicHealth/readiness + `CONFIG.economy` 两子段 resourceHealth/bottleneck，生产入口 empire-economy/expansion-planner 显式传参。recovery-lifecycle 的重试上限表**维持域常量排除**——每值带独立业务理由且数值调整属人工批复红线，原表 §3 该行按实现排除理由关闭）。
3. ~~remote 2 个默认对象~~（2026-12-15 已决策**删除**：RemoteOpportunity 管线在 src 内零生产者——生产侧远矿经济由 op-ledger 路线承担，operation-budget/remote-value 的全部评估函数随管线退役删除，仅保留被活代码引用的 BudgetStatus/RemoteResourceValue/ValueGrade 类型并附历史注记；对应死函数测试块同步移除。治理审计 DEFAULT_* 例外表仅剩 links 派生 1 项——非字面量副本，永久豁免）。
4. ~~RemoteOpportunity 管线整体退役~~（2026-12-18 已执行：删除 remote/ 下 9 个死文件（remote-opportunity/execution-gate/economic-health/economic-accounting/roi/flow-accounting/remote-source/remote-value/operation-budget）与 operation/remote-mining-op.ts，specialization-planner 只剩 Supply Contract 活职责，CONFIG.remote.economicHealth 连带删除（其消费点在死链上——"文本消费 ≠ 运行时消费"的审计盲区实例），global.d.ts 的 RemoteOp 4 个迁移预留字段（operationId/checkpoint/economicHealth/budgetConsumed，零读者）一并移除。净删 ~2,700 行，bundle -4,685 B。3 个死测试文件 git mv 至 tmp/deprecated-remote-pipeline-tests 留档。Memory schema 无变化（旧管线数据只住 heap）。
