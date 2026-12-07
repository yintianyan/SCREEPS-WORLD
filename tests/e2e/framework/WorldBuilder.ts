/** WorldBuilder — 精细控制 Screeps 世界构建。 */
import { TerrainMatrix } from "screeps-server-mockup";

/**
 * 创建空地形矩阵（全平原）。
 * 用法：const terrain = emptyTerrain(); terrain.set(10, 10, 'wall');
 */
export function emptyTerrain(): TerrainMatrix {
  return new TerrainMatrix();
}

/**
 * 创建带预设墙壁的地形矩阵。
 * @param walls 墙壁坐标列表 [[x,y], ...]
 */
export function terrainWithWalls(walls: Array<[number, number]>): TerrainMatrix {
  const terrain = emptyTerrain();
  for (const [x, y] of walls) {
    terrain.set(x, y, "wall");
  }
  return terrain;
}

/**
 * 房间对象规格。type 对应 Screeps 真实对象类型。
 */
export interface ObjectSpec {
  type:
    | "controller"
    | "source"
    | "mineral"
    | "spawn"
    | "extension"
    | "container"
    | "storage"
    | "tower"
    | "road"
    | "rampart"
    | "wall"
    | "link"
    | "constructedWall"
    | "terminal";
  x: number;
  y: number;
  /** 对象属性，如 source 的 energy/energyCapacity，controller 的 level */
  props?: Record<string, unknown>;
}

/**
 * 房间初始化规格。
 */
export interface RoomSetup {
  name: string;
  /** 地形矩阵。不传则全平原。 */
  terrain?: TerrainMatrix;
  /** 房间对象列表。 */
  objects?: ObjectSpec[];
  /** 是否为已激活房间（有 owner）。默认 false。 */
  active?: boolean;
}

/** 带 Store 的结构：引擎会以 Object.entries(store) 构造 Store，缺字段即在访问时抛错。 */
const STORE_BEARING_TYPES = new Set<string>([
  "spawn",
  "extension",
  "tower",
  "container",
  "storage",
  "link",
  "lab",
  "terminal",
  "factory",
]);

/** 需要归属用户的结构类型（source/mineral/controller 不在此列 —— 控制器走 claim 流程）。 */
const OWNER_BEARING_TYPES = new Set<string>([
  "spawn",
  "extension",
  "tower",
  "storage",
  "container",
  "link",
  "lab",
  "terminal",
  "factory",
  "observer",
  "powerSpawn",
  "nuker",
  "road",
]);

/**
 * 世界构建器。封装 server.world 的房间/对象创建 API。
 */
export class WorldBuilder {
  constructor(private readonly world: any) {}

  /**
   * 添加一个房间并设置地形和对象。
   */
  async addRoom(setup: RoomSetup): Promise<void> {
    await this.world.addRoom(setup.name);

    if (setup.terrain) {
      await this.world.setTerrain(setup.name, setup.terrain);
    }

    if (setup.objects) {
      for (const obj of setup.objects) {
        await this.world.addRoomObject(setup.name, obj.type, obj.x, obj.y, obj.props ?? {});
      }
    }
  }

  /**
   * 给指定房里**尚无归属**的结构补上用户 id。必须在 bot 用户注册之后调用
   * （`addRooms` 早于 `registerTo`，那时查不到用户）。
   *
   * 为什么需要：引擎的结构归属 getter 读 `object.user`（用户 **id**），不认夹具里常见的
   * `owner: "bot"` 字符串。缺这一步的预置结构是「存在但不属于我」——
   * FIND_STRUCTURES 数得到，而 FIND_MY_STRUCTURES / energyCapacityAvailable 全部无视它
   * （实测：预置 100 个 extension，容量仍恒 300）。与 addHostileTower 同源的道理。
   */
  async assignStructuresTo(username: string, roomNames: string[]): Promise<number> {
    const { db } = await this.world.load();
    const [user] = await db.users.find({ username });
    if (!user) throw new Error(`assignStructuresTo: user ${username} not found`);
    let stamped = 0;
    for (const room of roomNames) {
      const objects = await db["rooms.objects"].find({ room });
      for (const o of objects ?? []) {
        if (!OWNER_BEARING_TYPES.has(o.type) || o.user) continue;
        const patch: Record<string, unknown> = { user: user._id };
        // 补所有权会**激活**这些结构：引擎对 owning 用户访问 object.store 时走
        // Store 构造器（Object.entries(object.store)）。夹具里 legacy 写法只给了
        // energy/energyCapacity 而缺 store → 一被拥有就抛 TypeError，整房 tick 死
        // （与 addFriendlyCreep 上那段注释同源的坑，实测踩过）。缺 store 时按 legacy
        // 口径补齐，已有 store 的夹具不动。
        if (STORE_BEARING_TYPES.has(o.type) && o.store === undefined) {
          const energy = Number(o.energy ?? 0) || 0;
          const capacity = Number(o.energyCapacity ?? 0) || 0;
          patch.store = energy > 0 ? { energy } : {};
          patch.storeCapacityResource = capacity > 0 ? { energy: capacity } : {};
        }
        await db["rooms.objects"].update({ _id: o._id }, { $set: patch });
        stamped++;
      }
    }
    return stamped;
  }

  /**
   * 批量添加房间。
   */
  async addRooms(setups: RoomSetup[]): Promise<void> {
    for (const setup of setups) {
      await this.addRoom(setup);
    }
  }

  /**
   * 设置房间间的连接关系（通过 exit）。
   * Screeps 自动根据房间名推断 exit，但需要确保房间已存在。
   */
  async linkRooms(roomNames: string[]): Promise<void> {
    // screeps-server-mockup 自动处理房间连接，这里只是确保房间都存在
    for (const _name of roomNames) {
      // 房间应该已经通过 addRoom 创建
    }
  }

  /**
   * 注入敌方 creep 到指定房间（用于 tower 防御测试）。

   * [Facts] Screeps 中 hostile creep 的 owner 不是当前玩家。
   * screeps-server-mockup 的 addRoomObject 直接创建对象。

   * @param roomName 房间名
   * @param x x 坐标
   * @param y y 坐标
   * @param body 身体部件数组（如 [ATTACK, MOVE]）
   * @param name creep 名称
   * @param owner 所有者用户名（默认 "invader"）
   */
  /**
   * 注入 bot 友方 creep（含 Memory.creeps 种子）——为场景提供生产采集路径的
   * 视野源（如侦察诱饵房）。creep.memory 在 driver 中存于用户 Memory 内，
   * 读-改-写注入种子；bot 首 tick 全量回写后由 bot 接管。
   */
  async addFriendlyCreep(
    roomName: string,
    x: number,
    y: number,
    body: string[],
    name: string,
    memory: Record<string, unknown>,
    username = "bot",
    opts: { ticksToLive?: number } = {},
  ): Promise<void> {
    const { db, env } = await this.world.load();
    const [user] = await db.users.find({ username });
    if (!user) throw new Error(`addFriendlyCreep: user ${username} not found`);
    // [Facts] 引擎 Store 构造器对 object.store 做 Object.entries（store.js）——
    // 注入对象缺 store 字段时首次访问 .store 即抛 TypeError，且 bot 侧
    // buildSnapshots 的 Game.creeps 遍历在 safeRun 之外 → 整 tick 静默死亡。
    // creep 的 canonical DB 形态必须带 store + storeCapacityResource。
    const carryCapacity = body.filter(t => t === "carry").length * 50;
    await this.world.addRoomObject(roomName, "creep", x, y, {
      body: body.map(type => ({ type, hits: 100 })),
      name,
      user: user._id,
      hits: body.length * 100,
      hitsMax: body.length * 100,
      fatigue: 0,
      spawning: false,
      ticksToLive: opts.ticksToLive ?? 1500,
      store: {},
      storeCapacityResource: { energy: carryCapacity },
    });
    const memKey = env.keys.MEMORY + user._id;
    const raw = await env.get(memKey);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed.creeps ??= {};
    parsed.creeps[name] = { ...memory };
    await env.set(memKey, JSON.stringify(parsed));
  }

  async addHostileCreep(
    roomName: string,
    x: number,
    y: number,
    body: Array<{ type: string } | string>,
    name: string,
    owner = "invader",
  ): Promise<void> {
    // screeps-server-mockup 期望 body 为字符串数组（部件类型）
    const bodyParts = body.map(b => (typeof b === "string" ? b : b.type));
    // 引擎的 creep.owner getter 是 runtimeData.users[o.user].username —— 注入必须带
    // 真实 user id（mockup world.reset 预置 NPC：'2'=Invader、'3'=Source Keeper），
    // 传 owner 字符串会被 DB 存下但 getter 解析 undefined 直接抛 TypeError。
    const carryCapacity = bodyParts.filter(t => t === "carry").length * 50;
    let userId: string;
    if (owner === "invader" || owner === "source-keeper") {
      // NPC 白名单路径：映射到 world.reset 预置的 NPC 用户 id（行为与历史版本一致）。
      userId = owner === "source-keeper" ? "3" : "2";
    } else {
      // 具名玩家路径：威胁分尺（room-state.classifyThreatOwners）把非 "Invader"
      // 归为玩家敌意（lastPlayerHostileAt），而姿态机 war 全链只认玩家尺 ——
      // NPC 注入永远驱动不了 war 姿态，玩家敌意场景必须注入具名真实用户。
      // 查不到即建（用户形状与 ScenarioRunner.addEnemyOwnedRoom 一致，二者可
      // 复用同一用户）。
      const { db } = await this.world.load();
      let [user] = await db.users.find({ username: owner });
      if (!user) {
        user = await db.users.insert({
          username: owner,
          cpu: 100,
          cpuAvailable: 10000,
          gcl: 1,
          active: 10000,
          badge: "enemy",
        });
      }
      userId = user._id;
    }
    await this.world.addRoomObject(roomName, "creep", x, y, {
      body: bodyParts.map(type => ({ type, hits: 100 })),
      name,
      user: userId,
      hits: bodyParts.length * 100,
      hitsMax: bodyParts.length * 100,
      fatigue: 0,
      spawning: false,
      ticksToLive: 1500,
      store: {},
      storeCapacityResource: { energy: carryCapacity },
    });
  }

  /**
   * 注入敌方有主塔（war 目标形态）。
   * [Facts] 情报采集（collectRoomVision）与 attacker 目标搜索都用
   * FIND_HOSTILE_STRUCTURES —— 无主建筑不算 hostile：塔必须带真实
   * user id 才会进情报 towers 计数与军队目标列表。
   */
  async addHostileTower(roomName: string, x: number, y: number, username = "Enemy"): Promise<void> {
    const { db } = await this.world.load();
    const [user] = await db.users.find({ username });
    if (!user) throw new Error(`addHostileTower: user ${username} not found`);
    await this.world.addRoomObject(roomName, "tower", x, y, {
      user: user._id,
      hits: 1000,
      hitsMax: 1000,
      energy: 1000,
      energyCapacity: 1000,
      store: { energy: 1000 },
      storeCapacityResource: { energy: 1000 },
    });
  }
}

/**
 * 创建标准 source 对象规格。
 * [Facts] source 默认 energyCapacity=3000，regeneration=300 tick。
 */
export function source(x: number, y: number, overrides: Record<string, unknown> = {}): ObjectSpec {
  return {
    type: "source",
    x,
    y,
    props: {
      energy: 3000,
      energyCapacity: 3000,
      ticksToRegeneration: 300,
      ...overrides,
    },
  };
}

/**
 * 创建标准 controller 对象规格。
 * @param level RCL 等级（0=未占领，1+=已激活）
 */
export function controller(x: number, y: number, level = 0): ObjectSpec {
  return {
    type: "controller",
    x,
    y,
    props: { level },
  };
}

/**
 * 创建标准 mineral 对象规格。
 * [Facts] mineral 默认 mineralAmount=3000，density=3。
 */
export function mineral(
  x: number,
  y: number,
  mineralType: string = "H",
  overrides: Record<string, unknown> = {},
): ObjectSpec {
  return {
    type: "mineral",
    x,
    y,
    props: {
      mineralType,
      density: 3,
      mineralAmount: 3000,
      ...overrides,
    },
  };
}

/**
 * 创建 spawn 对象规格。
 * 用于灾后恢复场景：预设已有 spawn。
 */
export function spawn(x: number, y: number, name: string, energy = 300): ObjectSpec {
  return {
    type: "spawn",
    x,
    y,
    props: {
      name,
      energy,
      energyCapacity: 300,
      owner: "bot",
    },
  };
}
