/** Terminal 跨房协作 — nuke 资产抢救与帝国能量/矿物互济（非市场交易通道）。 */
import { recordTyped } from "../../kernel/event-log";
import { CONFIG } from "../../config";
import type { TickContext } from "../../kernel/contracts";
import { EventKind } from "../../kernel/event-log";
import { bumpEnergyCounter, globalCache } from "../../kernel/global-cache";
import { log } from "../../kernel/log";
import { recordTransferObservation } from "../../kernel/observability";
import { canTransferBetween } from "./terminal-connectivity";
import { planEnergyAid, type RoomEnergyState } from "../../domain/economy/energy-logistics";
import {
  getEnergyPolicy,
  getEnergyPolicyForStorage,
  getStorageCapacity,
} from "../../domain/economy/energy-policy";
import { planMineralAid, type RoomMineralState } from "../../domain/economy/mineral-logistics";
import {
  pickSalvageRecipient,
  planSalvageShipment,
  type SalvageCandidate,
} from "../../domain/defense/nuke-response";
import { collectMineralInventory } from "./terminal-market";

/**
 * nuke 资产抢救：警报房（incomingNukes 非空）的 terminal 库存
 * 逐轮 send 到无警报兄弟房 — power/G/化合物优先，能量留运费地板后兜底全发。
 * 节奏：interval 200 × send 不限量 × 50000 tick 预警窗口 = 足以转空。
 * 无合格接收房（单房帝国/兄弟房全在警报）静默 — 感知事件已记录，无可抢救动作。
 */
export function tryNukeSalvage(ctx: TickContext): void {
  const snapshots = [...ctx.snapshots()];
  const alertRooms = snapshots.filter(s => (s.incomingNukes?.length ?? 0) > 0);
  if (alertRooms.length === 0) return;

  // 接收房候选：一次构建，全体警报房复用。
  const candidates: SalvageCandidate[] = snapshots.map(s => ({
    roomName: s.roomName,
    hasTerminal: s.terminal !== undefined,
    nukeAlert: (s.incomingNukes?.length ?? 0) > 0,
    terminalFree: s.terminal?.store.getFreeCapacity() ?? 0,
  }));

  for (const snapshot of alertRooms) {
    const terminal = snapshot.terminal;
    if (!terminal || terminal.cooldown > 0) continue;
    const recipient = pickSalvageRecipient(candidates, snapshot.roomName);
    if (!recipient) continue;

    // terminal 库存枚举（引擎 store 为资源→数量的普通对象映射）。
    const resources = new Map<string, number>(
      Object.entries(terminal.store as unknown as Record<string, number>),
    );
    const policy = getEnergyPolicyForStorage(snapshot.storage?.store);
    const plan = planSalvageShipment(resources, recipient.roomName, policy.terminalReserveFloor);
    if (!plan) continue;

    // 跨房抢救须经 terminal node 链连通，否则 send 必失败 — 先拦，保留 terminal 冷却。
    if (!canTransferBetween(snapshot.roomName, plan.to)) {
      recordTransferObservation({
        kind: "salvage",
        from: snapshot.roomName,
        to: plan.to,
        ok: false,
        blockedByConnection: true,
        resourceType: plan.resourceType,
        amount: plan.amount,
      });
      continue;
    }

    const salvageResult = terminal.send(
      plan.resourceType as ResourceConstant,
      plan.amount,
      plan.to,
    );
    if (salvageResult === OK) {
      // 抢救也要记账：运费永远是本房 terminal 的能量，货若是能量则记发出（对偶项）。
      if (typeof Game.market?.calcTransactionCost === "function") {
        bumpEnergyCounter(
          snapshot.roomName,
          "tradeFee",
          Game.market.calcTransactionCost(plan.amount, snapshot.roomName, plan.to),
        );
      }
      if (plan.resourceType === RESOURCE_ENERGY) {
        // 与能量互济同口径：两端都记，否则发房 −X、收房 +X 的 drift 无人解释。
        bumpEnergyCounter(snapshot.roomName, "exported", plan.amount);
        bumpEnergyCounter(plan.to, "imported", plan.amount);
      }
      recordTyped(EventKind.NukeSalvage, snapshot.roomName, {
        resourceCode: salvageResourceCode(plan.resourceType),
        amount: plan.amount,
      });
      log.info(
        "terminal",
        `[${Game.time}] nuke-salvage: ${snapshot.roomName} → ${plan.to} ${plan.amount} ${plan.resourceType}`,
      );
    }
  }
}

/** NukeSalvage 事件的资源编码：0=power/1=G/2=浓缩化合物(X*)/3=battery/4=基础矿物/5=能量/6=其他。 */
function salvageResourceCode(resourceType: string): number {
  if (resourceType === RESOURCE_POWER) return 0;
  if (resourceType === RESOURCE_GHODIUM) return 1;
  if (resourceType.startsWith("X")) return 2;
  if (resourceType === RESOURCE_BATTERY) return 3;
  if (["H", "O", "U", "L", "K", "Z"].includes(resourceType)) return 4;
  if (resourceType === RESOURCE_ENERGY) return 5;
  return 6;
}

/**
 * 帝国能量互济 — 每轮至多一笔（决策纯函数，本函数只做采集与执行）。
 * 发送方 terminal 须同时承担 货量 + 能量运费 + 储备地板；
 * calcTransactionCost 不可用（部分私服）时整体跳过。
 */
export function tryEmpireEnergyAid(ctx: TickContext): void {
  if (typeof Game.market?.calcTransactionCost !== "function") return;
  const snapshots = [...ctx.snapshots()];
  if (snapshots.length < 2) return;

  const rooms: RoomEnergyState[] = snapshots.map(s => ({
    roomName: s.roomName,
    storageEnergy: s.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0,
    canSend: s.terminal !== undefined && s.terminal.cooldown === 0,
    canReceive: s.terminal !== undefined,
  }));
  const capacity = Math.max(0, ...snapshots.map(s => getStorageCapacity(s.storage?.store)));
  const policy = getEnergyPolicy(capacity);
  const roomsWithStorage = new Set(
    snapshots.filter(s => s.storage !== undefined).map(s => s.roomName),
  );
  const emergencyDonor = rooms.some(
    room => roomsWithStorage.has(room.roomName) && room.storageEnergy < policy.crisisBuyFloor,
  );
  const plan = planEnergyAid(rooms, {
    recipientFloor: policy.aidRecipientFloor,
    donorFloor: emergencyDonor ? policy.emergencyDonorFloor : policy.aidDonorFloor,
    maxTransfer: CONFIG.energy.aidMaxTransfer,
    minTransfer: CONFIG.energy.aidMinTransfer,
  });
  if (!plan) return;

  // 非相邻房互济须有 active terminal node 链，不通则跳过（不占冷却、不登记错误出口票）。
  if (!canTransferBetween(plan.from, plan.to)) {
    recordTransferObservation({
      kind: "energyAid",
      from: plan.from,
      to: plan.to,
      ok: false,
      blockedByConnection: true,
      resourceType: RESOURCE_ENERGY,
      amount: plan.amount,
    });
    return;
  }

  const terminal = ctx.getSnapshot(plan.from)?.terminal;
  if (!terminal || terminal.cooldown > 0) return;

  // 发送方 terminal 须同时承担 货量 + 运费 + 储备地板。
  // 规划量装不下时按 terminal 余量降额；连最小援助量都装不下则等
  // stockTerminalEnergy 按 terminalEnergyTarget 回补后下一轮再发，不登记无人消费的能量出口票。
  const reserve = policy.terminalReserveFloor;
  const held = terminal.store.getUsedCapacity(RESOURCE_ENERGY);
  let amount = Math.min(plan.amount, Math.max(0, held - reserve));
  let fee = amount > 0 ? Game.market.calcTransactionCost(amount, plan.from, plan.to) : 0;
  while (amount > 0 && amount + fee + reserve > held) {
    amount = Math.max(0, amount - (amount + fee + reserve - held));
    if (amount > 0) fee = Game.market.calcTransactionCost(amount, plan.from, plan.to);
  }
  if (amount < CONFIG.energy.aidMinTransfer) return;

  const result = terminal.send(RESOURCE_ENERGY, amount, plan.to);
  if (result === OK) {
    // 两端都记（实情与最初登记不同，这里写清）：此前 terminal 互济**两侧都不记账**，
    // 所以帝国净流并没有被加两次，而是两房各背一段无法解释的 drift（发房 −X、收房 +X）。
    // 只补发端会把误差翻到另一侧 ⇒ 同处补记收端 `imported`。到达要跨 cooldown，
    // 这里按"发给自己房必达"结算（极端情况：收端 terminal 在途中被拆 ⇒ 多记一笔收入，已知偏差）。
    bumpEnergyCounter(plan.from, "exported", amount);
    bumpEnergyCounter(plan.from, "tradeFee", fee);
    bumpEnergyCounter(plan.to, "imported", amount);
    recordTyped(EventKind.EnergyTransfer, plan.to, { amount });
    log.info(
      "terminal",
      `[${Game.time}] energy-aid: ${plan.from} → ${plan.to} ${amount} energy ` +
        `(requested=${plan.amount}, fee=${fee})`,
    );
  }
}

/**
 * Phase B：登记一条 terminal 出口需求（现货不足 → distributor 从 storage 搬）。
 *
 * 触发场景：跨房援助/Plan 驱动 send 已规划成功，但 terminal 里没有足够现货 —
 * 货压在 storage，而 `terminal.send` 只能从 terminal 出货。无市场（私服 orders=0）时
 * 这是唯一能让 storage 沉淀重新流动的通道，因此必须把「发不出去」转成一张搬运票。
 *
 * 按房累积、resource 去重取最大值、deadline = 2×市场周期；heap 存储，reset 可丢。
 */
export function recordExportNeed(
  roomName: string,
  resource: string,
  amount: number,
  tick: number,
): void {
  if (amount <= 0) return;
  const g = globalCache();
  g.exportNeeds ??= { tick, byRoom: {} };
  g.exportNeeds.tick = tick;
  const deadline = tick + CONFIG.market.interval * 2;
  const list = (g.exportNeeds.byRoom[roomName] ?? []).filter(n => n.deadline > tick);
  const existing = list.find(n => n.resource === resource);
  if (existing) {
    existing.amount = Math.max(existing.amount, amount);
    existing.deadline = deadline;
  } else {
    list.push({ resource, amount, deadline });
  }
  g.exportNeeds.byRoom[roomName] = list;
}

/**
 * 帝国矿物互济 — 每轮至多一笔（决策纯函数 planMineralAid，本函数只做采集与执行）。
 * 与能量互济同款预算口径：发送方 terminal 须同时承担 货量 + 能量运费 + 储备地板。
 */
export function tryEmpireMineralAid(ctx: TickContext): void {
  if (typeof Game.market?.calcTransactionCost !== "function") return;
  const snapshots = [...ctx.snapshots()];
  if (snapshots.length < 2) return;

  const rooms: RoomMineralState[] = snapshots.map(s => {
    const inventory = collectMineralInventory(s);
    const homeMineral = s.minerals[0]?.mineralType;
    return {
      roomName: s.roomName,
      homeMineral,
      homeStock: homeMineral ? (inventory[homeMineral] ?? 0) : 0,
      inventory,
      canSend: s.terminal !== undefined && s.terminal.cooldown === 0,
      canReceive: s.terminal !== undefined,
    };
  });

  const plan = planMineralAid(rooms, {
    donorReserve: CONFIG.market.sellReserve,
    maxTransfer: CONFIG.market.maxDealAmount,
    minTransfer: CONFIG.market.mineralAidMinTransfer,
  });
  if (!plan) return;

  const terminal = ctx.getSnapshot(plan.from)?.terminal;
  if (!terminal || terminal.cooldown > 0) return;

  // 非相邻房矿物调拨须有 terminal node 链连通，不通则跳过（不登记出口需求、不占冷却）。
  if (!canTransferBetween(plan.from, plan.to)) {
    recordTransferObservation({
      kind: "mineralAid",
      from: plan.from,
      to: plan.to,
      ok: false,
      blockedByConnection: true,
      resourceType: plan.mineral,
      amount: plan.amount,
    });
    return;
  }

  // Phase B：terminal 现货不足时登记出口需求，让 distributor 从 storage 补货。
  // 旧实现直接 send，缺货时静默失败 → storage 里的矿物永远不会被搬到 terminal，
  // 援助计划每轮重算同一笔、每轮失败（无市场私服的长期断流形态）。
  const held = terminal.store.getUsedCapacity(plan.mineral as ResourceConstant) ?? 0;
  if (held < plan.amount) {
    recordExportNeed(plan.from, plan.mineral, plan.amount - held, ctx.tick);
    return;
  }

  const fee = Game.market.calcTransactionCost(plan.amount, plan.from, plan.to);
  const energyInTerminal = terminal.store.getUsedCapacity(RESOURCE_ENERGY);
  const policy = getEnergyPolicyForStorage(ctx.getSnapshot(plan.from)?.storage?.store);
  if (energyInTerminal < fee + policy.terminalReserveFloor) return;

  const result = terminal.send(plan.mineral as ResourceConstant, plan.amount, plan.to);
  if (result === OK) {
    // 货是矿物 ⇒ 不记 exported；但运费永远是**本房 terminal 的能量**。
    bumpEnergyCounter(plan.from, "tradeFee", fee);
    recordTyped(EventKind.MineralTransfer, plan.to, { amount: plan.amount });
    log.info(
      "terminal",
      `[${Game.time}] mineral-aid: ${plan.from} → ${plan.to} ${plan.amount} ${plan.mineral} (fee=${fee})`,
    );
  }
}
