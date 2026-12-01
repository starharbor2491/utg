import type { Entity } from 'playcanvas';
import type { Vec3 } from './engine/math';
import { Tank } from './Tank';
import type { LoadedGameAssets } from './AssetLoader';
import type { DamageEvent, GameModeSize, Team, TerrainQuery, TankEntity, VehicleClass } from './types';

export interface MatchFeedEntry {
  id: number;
  text: string;
  age: number;
  accent: 'kill' | 'death' | 'info';
  actorName?: string;
  actorTeam?: Team;
  targetName?: string;
  targetTeam?: Team;
}

const MAX_FEED = 6;
const FEED_TTL = 8.0;
const BASE_BLUE = { x: 0, z: -420 };
const BASE_RED = { x: 0, z: 420 };
const SPAWN_RADIUS_MIN = 0;
const SPAWN_RADIUS_MAX = 35;

const ALL_BOT_CLASSES: readonly VehicleClass[] = [
  'normal', 'heavy', 'ifv', 'humvee', 'rocket', 'support', 'aa', 'littlebird', 'apache', 'f22',
];
const ROSTER_BY_MODE: Record<GameModeSize, { blue: readonly VehicleClass[]; red: readonly VehicleClass[] }> = {
  '2v2': { blue: ['aa'], red: ['normal', 'f22'] },
  '3v3': { blue: ['aa', 'f22'], red: ['normal', 'aa', 'apache'] },
  '6v6': {
    blue: ['normal', 'aa', 'ifv', 'littlebird', 'f22'],
    red: ['heavy', 'aa', 'humvee', 'rocket', 'apache', 'f22'],
  },
};

export class Match {
  readonly score = { blue: 0, red: 0 };
  /** tanks[0] is always the human's current vehicle; tanks[1..] are the bots. */
  readonly tanks: Tank[] = [];
  readonly feed: MatchFeedEntry[] = [];
  public teamSize: GameModeSize = '6v6';
  public onBotReplaced?: (botIndex: number, tank: Tank) => void;

  private readonly scene: Entity;
  private readonly world: TerrainQuery;
  private readonly humanVehicles: Record<VehicleClass, Tank>;
  private humanClass: VehicleClass = 'normal';
  private pendingClass: VehicleClass | null = null;
  private feedId = 0;
  private readonly _avoid: Vec3[] = [];
  private botRotationCursor = 0;

  private duelVehicles: [Map<VehicleClass, Tank>, Map<VehicleClass, Tank>] | null = null;
  private duelPending: [VehicleClass | null, VehicleClass | null] = [null, null];

  constructor(scene: Entity, world: TerrainQuery, private readonly assets: LoadedGameAssets) {
    this.scene = scene;
    this.world = world;

    // Pre-build player vehicles so switching only swaps tanks[0].
    const blueYaw = this._yawTowardEnemyBase('blue');
    const spawn = this._spawnPoint('blue', null);
    this.humanVehicles = {
      normal: new Tank('you_normal', 'blue', 'normal', assets, spawn, blueYaw, true, 'You'),
      heavy: new Tank('you_heavy', 'blue', 'heavy', assets, spawn, blueYaw, true, 'You'),
      ifv: new Tank('you_ifv', 'blue', 'ifv', assets, spawn, blueYaw, true, 'You'),
      humvee: new Tank('you_humvee', 'blue', 'humvee', assets, spawn, blueYaw, true, 'You'),
      rocket: new Tank('you_rocket', 'blue', 'rocket', assets, spawn, blueYaw, true, 'You'),
      support: new Tank('you_support', 'blue', 'support', assets, spawn, blueYaw, true, 'You'),
      aa: new Tank('you_aa', 'blue', 'aa', assets, spawn, blueYaw, true, 'You'),
      littlebird: new Tank('you_littlebird', 'blue', 'littlebird', assets, spawn, blueYaw, true, 'You'),
      apache: new Tank('you_apache', 'blue', 'apache', assets, spawn, blueYaw, true, 'You'),
      f22: new Tank('you_f22', 'blue', 'f22', assets, spawn, blueYaw, true, 'You'),
    };

    this.tanks.push(this.humanVehicles.normal);
    scene.addChild(this.humanVehicles.normal.root);

    this._spawnFreePlayBots(this.teamSize);
  }

  public setTeamSize(size: GameModeSize): void {
    if (this.duelVehicles) return;
    this.teamSize = size;
    // Remove existing bots (keep human at tanks[0])
    for (let i = 1; i < this.tanks.length; i++) {
      this.scene.removeChild(this.tanks[i].root);
    }
    this.tanks.length = 1;
    this.score.blue = this.score.red = 0;
    this.feed.length = 0;
    const sp = this._spawnPoint('blue', null);
    const yaw = this._yawTowardEnemyBase('blue');
    if (this.pendingClass !== null && this.pendingClass !== this.humanClass) {
      this._swapHumanVehicle(this.pendingClass, sp, yaw);
      this.pendingClass = null;
    } else {
      this.human.respawnAt(sp, yaw);
    }
    this._spawnFreePlayBots(size);
  }

  private _spawnFreePlayBots(size: GameModeSize): void {
    const roster = ROSTER_BY_MODE[size];
    this._spawnTeamBots('blue', roster.blue, 'Anvil', 2, this.assets);
    this._spawnTeamBots('red', roster.red, 'Viper', 1, this.assets);
  }

  get human(): Tank {
    return this.tanks[0];
  }

  public beginDuel(localTeam: Team): void {
    for (const tank of this.tanks) this.scene.removeChild(tank.root);
    this.tanks.length = 0;
    this.score.blue = this.score.red = 0;
    this.feed.length = 0;
    this.duelVehicles = [new Map(), new Map()];
    this.mountDuelVehicle(0, this.humanClass, localTeam);
    this.mountDuelVehicle(1, 'normal', localTeam === 'blue' ? 'red' : 'blue');
  }

  public mountDuelVehicle(index: 0 | 1, cls: VehicleClass, team = this.tanks[index].team, pos?: Vec3, yaw?: number): Tank {
    const previous = this.tanks[index];
    if (previous?.stats.vehicleClass === cls) return previous;
    const cache = this.duelVehicles![index];
    const spawn = pos ?? this._spawnPoint(team, null);
    const facing = yaw ?? this._yawTowardEnemyBase(team);
    let tank = cache.get(cls);
    if (!tank) {
      tank = index === 0 && team === 'blue' ? this.humanVehicles[cls] :
        new Tank(`${team}_${cls}`, team, cls, this.assets, spawn, facing, true, index === 0 ? 'You' : 'Opponent');
      cache.set(cls, tank);
    }
    tank.respawnAt(spawn, facing);
    if (previous) this.scene.removeChild(previous.root);
    this.scene.addChild(tank.root);
    this.tanks[index] = tank;
    return tank;
  }

  public selectDuelClass(index: 0 | 1, cls: VehicleClass): void {
    const tank = this.tanks[index], base = this.baseCenter(tank.team);
    const nearBase = tank.alive && Math.hypot(tank.position.x - base.x, tank.position.z - base.z) <= 35 &&
      (tank.stats.drive !== 'air' || tank.position.y <= this.world.getHeightAt(tank.position.x, tank.position.z) + 0.8);
    this.duelPending[index] = nearBase ? null : cls;
    if (nearBase) this.mountDuelVehicle(index, cls, tank.team, tank.position, tank.hullYaw);
  }

  /** Every Tank instance that can ever be killed: current roster + prebuilt human vehicles. */
  public forEachTankEver(fn: (t: Tank) => void): void {
    const seen = new Set<Tank>();
    for (const t of this.tanks) {
      seen.add(t);
      fn(t);
    }
    for (const cls of Object.keys(this.humanVehicles) as VehicleClass[]) {
      const t = this.humanVehicles[cls];
      if (!seen.has(t)) fn(t);
    }
  }

  baseCenter(team: Team): { x: number; z: number } {
    return team === 'blue' ? BASE_BLUE : BASE_RED;
  }

  /**
   * Queues a human vehicle-class change. Applies on the next respawn, or
   * immediately when the human is alive and within 35m of the blue base.
   */
  selectHumanClass(cls: VehicleClass): void {
    if (this.duelVehicles) { this.selectDuelClass(0, cls); return; }
    const human = this.human;
    const base = BASE_BLUE;
    const nearBase =
      human.alive &&
      (human.stats.drive !== 'air' || human.position.y <= this.world.getHeightAt(human.position.x, human.position.z) + 0.8) &&
      Math.hypot(human.position.x - base.x, human.position.z - base.z) <= 35;
    if (nearBase) {
      if (cls !== this.humanClass) {
        const keepTurret = human.turretRelYaw;
        const pos = human.position.clone();
        const yaw = human.hullYaw;
        this._swapHumanVehicle(cls, pos, yaw);
        this.human.turretRelYaw = keepTurret;
      }
      this.pendingClass = null;
    } else {
      this.pendingClass = cls;
    }
  }

  /** KO-reason histogram across the match (AMMO DETONATION / FUEL EXPLOSION / CREW KNOCKED OUT / COOK-OFF). */
  public readonly killReasons: Record<string, number> = {};
  /** Victim-class kill counts across the match. */
  public readonly classKills: Record<string, number> = {};

  onDamage(ev: DamageEvent): void {
    const victim = ev.victim;
    const attacker = ev.attacker;
    if (!ev.killed) return;
    const reason = ev.killReason ?? ev.xrayReport?.killReason ?? 'UNKNOWN';
    this.killReasons[reason] = (this.killReasons[reason] ?? 0) + 1;
    const vc = victim.stats?.vehicleClass ?? 'unknown';
    this.classKills[vc] = (this.classKills[vc] ?? 0) + 1;
    if (!attacker || attacker.team === victim.team) return;
    this.score[attacker.team]++;
    const accent = attacker.team === this.human.team && attacker.isHuman ? 'kill' :
      victim.team === this.human.team && victim.isHuman ? 'death' : 'info';
    this._pushFeed(`${attacker.callsign} destroyed ${victim.callsign}`, accent, attacker, victim);
  }

  update(dt: number): void {
    const safeDt = Math.min(Math.max(dt, 0.0001), 0.1);

    for (let i = 0; i < this.tanks.length; i++) {
      const tank = this.tanks[i];
      if (!tank.alive && tank.respawnTimer <= 0.01) {
        if (this.duelVehicles) {
          const index = i as 0 | 1;
          const cls = this.duelPending[index] ?? tank.stats.vehicleClass;
          const pos = this._spawnPoint(tank.team, null), yaw = this._yawTowardEnemyBase(tank.team);
          if (cls === tank.stats.vehicleClass) tank.respawnAt(pos, yaw);
          else this.mountDuelVehicle(index, cls, tank.team, pos, yaw);
          this.duelPending[index] = null;
        } else this._respawnTank(tank);
      }
    }

    for (let i = this.feed.length - 1; i >= 0; i--) {
      const m = this.feed[i];
      m.age += safeDt;
      if (m.age > FEED_TTL) {
        this.feed.splice(i, 1);
      }
    }
  }

  private _yawTowardEnemyBase(team: Team): number {
    const base = this.baseCenter(team);
    const target = this.baseCenter(team === 'blue' ? 'red' : 'blue');
    return Math.atan2(target.x - base.x, target.z - base.z);
  }

  private _spawnPoint(team: Team, avoidExtra: readonly Vec3[] | null): Vec3 {
    this._avoid.length = 0;
    for (const t of this.tanks) {
      if (t.alive) this._avoid.push(t.position);
    }
    if (avoidExtra) {
      for (const p of avoidExtra) this._avoid.push(p);
    }
    return this.world.getSafeSpawnPoint(SPAWN_RADIUS_MIN, SPAWN_RADIUS_MAX, this._avoid, this.baseCenter(team));
  }

  private _spawnTeamBots(
    team: Team,
    classes: readonly VehicleClass[],
    callsignPrefix: string,
    callsignStart: number,
    assets: LoadedGameAssets
  ): void {
    for (let i = 0; i < classes.length; i++) {
      const cls = classes[i];
      const pos = this._spawnPoint(team, null);
      const yaw = this._yawTowardEnemyBase(team);
      const bot = new Tank(
        `${team}_bot_${i + 1}`,
        team,
        cls,
        assets,
        pos,
        yaw,
        false,
        `${callsignPrefix} ${callsignStart + i}`
      );
      this.scene.addChild(bot.root);
      this.tanks.push(bot);
    }
  }

  private _respawnTank(tank: Tank): void {
    const sp = this._spawnPoint(tank.team, null);
    const yaw = this._yawTowardEnemyBase(tank.team);

    if (tank.isHuman) {
      if (this.pendingClass !== null && this.pendingClass !== this.humanClass) {
        this._swapHumanVehicle(this.pendingClass, sp, yaw);
      } else {
        tank.respawnAt(sp, yaw);
      }
      this.pendingClass = null;
      return;
    }
    const idx = this.tanks.indexOf(tank);
    if (idx > 0 && this.teamSize !== '6v6') {
      const nextCls = ALL_BOT_CLASSES[this.botRotationCursor++ % ALL_BOT_CLASSES.length];
      if (nextCls !== tank.stats.vehicleClass) {
        this.scene.removeChild(tank.root);
        const nextBot = new Tank(tank.id, tank.team, nextCls, this.assets, sp, yaw, false, tank.callsign);
        this.scene.addChild(nextBot.root);
        this.tanks[idx] = nextBot;
        this.onBotReplaced?.(idx - 1, nextBot);
        return;
      }
    }
    tank.respawnAt(sp, yaw);
  }

  private _swapHumanVehicle(cls: VehicleClass, pos: Vec3, yaw: number): void {
    const prev = this.tanks[0];
    this.scene.removeChild(prev.root);
    this.humanClass = cls;
    const next = this.humanVehicles[cls];
    next.respawnAt(pos, yaw);
    this.scene.addChild(next.root);
    this.tanks[0] = next;
  }

  private _pushFeed(text: string, accent: MatchFeedEntry['accent'], actor?: TankEntity, target?: TankEntity): void {
    this.feed.unshift({
      id: ++this.feedId,
      text,
      age: 0,
      accent,
      actorName: actor?.callsign,
      actorTeam: actor?.team,
      targetName: target?.callsign,
      targetTeam: target?.team,
    });
    if (this.feed.length > MAX_FEED) {
      this.feed.length = MAX_FEED;
    }
  }
}
