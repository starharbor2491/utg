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
const BASE_BLUE = { x: 0, z: -1420 };
const BASE_RED = { x: 0, z: 1420 };
const SPAWN_RADIUS_MIN = 0;
const SPAWN_RADIUS_MAX = 48;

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
  /** When true, a dead human player waits in the Respawn Vehicle Chooser until Deploy is clicked. */
  public requireRespawnConfirm = true;
  /** True once the dead human player's respawn countdown has reached 0 and Deploy is ready. */
  public humanRespawnReady = false;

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
    const initialPose = this._spawnPose('blue', 'normal', null);
    this.humanVehicles = {
      normal: new Tank('you_normal', 'blue', 'normal', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      heavy: new Tank('you_heavy', 'blue', 'heavy', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      ifv: new Tank('you_ifv', 'blue', 'ifv', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      humvee: new Tank('you_humvee', 'blue', 'humvee', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      rocket: new Tank('you_rocket', 'blue', 'rocket', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      support: new Tank('you_support', 'blue', 'support', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      aa: new Tank('you_aa', 'blue', 'aa', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      littlebird: new Tank('you_littlebird', 'blue', 'littlebird', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      apache: new Tank('you_apache', 'blue', 'apache', assets, initialPose.pos, initialPose.yaw, true, 'You'),
      f22: new Tank('you_f22', 'blue', 'f22', assets, initialPose.pos, initialPose.yaw, true, 'You'),
    };

    this.tanks.push(this.humanVehicles.normal);
    scene.addChild(this.humanVehicles.normal.root);

    this._spawnFreePlayBots(this.teamSize);
  }

  public get selectedHumanClass(): VehicleClass {
    return this.pendingClass ?? this.humanClass;
  }

  public setTeamSize(size: GameModeSize): void {
    if (this.duelVehicles) return;
    this.teamSize = size;
    this.humanRespawnReady = false;
    // Dispose existing bots (keep human at tanks[0])
    for (let i = 1; i < this.tanks.length; i++) {
      this.scene.removeChild(this.tanks[i].root);
      this.tanks[i].dispose();
    }
    this.tanks.length = 1;
    this.score.blue = this.score.red = 0;
    this.feed.length = 0;
    const nextCls = this.pendingClass ?? this.humanClass;
    const pose = this._spawnPose('blue', nextCls, null);
    if (nextCls !== this.humanClass) {
      this._swapHumanVehicle(nextCls, pose.pos, pose.yaw);
      this.pendingClass = null;
    } else {
      this.human.respawnAt(pose.pos, pose.yaw);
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
    const humanSet = new Set<Tank>(Object.values(this.humanVehicles));
    if (this.duelVehicles) {
      for (const map of this.duelVehicles) {
        for (const t of map.values()) {
          if (!humanSet.has(t)) {
            this.scene.removeChild(t.root);
            t.dispose();
          }
        }
      }
    }
    for (const tank of this.tanks) {
      this.scene.removeChild(tank.root);
      if (!humanSet.has(tank)) tank.dispose();
    }
    this.tanks.length = 0;
    this.score.blue = this.score.red = 0;
    this.feed.length = 0;
    this.humanRespawnReady = false;
    this.duelVehicles = [new Map(), new Map()];
    this.mountDuelVehicle(0, this.humanClass, localTeam);
    this.mountDuelVehicle(1, 'normal', localTeam === 'blue' ? 'red' : 'blue');
  }

  /** Tears down duel vehicles cleanly and restores free-play roster without reloading the page. */
  public exitDuel(): void {
    const disposed = new Set<Tank>(Object.values(this.humanVehicles));
    if (this.duelVehicles) {
      for (const map of this.duelVehicles) {
        for (const t of map.values()) {
          this.scene.removeChild(t.root);
          if (!disposed.has(t)) {
            t.dispose();
            disposed.add(t);
          }
        }
      }
      this.duelVehicles = null;
    }
    for (const tank of this.tanks) {
      this.scene.removeChild(tank.root);
      if (!disposed.has(tank)) {
        tank.dispose();
        disposed.add(tank);
      }
    }
    this.duelPending = [null, null];
    this.tanks.length = 0;
    this.score.blue = this.score.red = 0;
    this.feed.length = 0;
    this.humanRespawnReady = false;
    this.pendingClass = null;

    const human = this.humanVehicles[this.humanClass];
    const pose = this._spawnPose('blue', this.humanClass, null);
    human.respawnAt(pose.pos, pose.yaw);
    this.scene.addChild(human.root);
    this.tanks.push(human);
    this._spawnFreePlayBots(this.teamSize);
  }

  public mountDuelVehicle(index: 0 | 1, cls: VehicleClass, team = this.tanks[index].team, pos?: Vec3, yaw?: number): Tank {
    const previous = this.tanks[index];
    if (previous?.stats.vehicleClass === cls) return previous;
    const cache = this.duelVehicles![index];
    const pose = pos !== undefined && yaw !== undefined
      ? { pos, yaw }
      : this._spawnPose(team, cls, null);
    const spawn = pos ?? pose.pos;
    const facing = yaw ?? pose.yaw;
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
    const tank = this.tanks[index];
    const nearBase = this._isNearBase(tank);
    this.duelPending[index] = nearBase ? null : cls;
    if (nearBase) {
      const pose = this._spawnPose(tank.team, cls, null);
      this.mountDuelVehicle(index, cls, tank.team, pose.pos, pose.yaw);
    }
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

  private _isNearBase(tank: Tank): boolean {
    if (!tank.alive) return false;
    if (tank.stats.drive === 'air' && tank.position.y > this.world.getHeightAt(tank.position.x, tank.position.z) + 0.8) {
      return false;
    }
    if (this.world.isInsideBaseDome) {
      return this.world.isInsideBaseDome(tank.team, tank.position);
    }
    const base = this.baseCenter(tank.team);
    return Math.hypot(tank.position.x - base.x, tank.position.z - base.z) <= 115;
  }

  /**
   * Queues a human vehicle-class change. Applies on the next respawn, or
   * immediately when the human is alive and inside their own base dome.
   */
  selectHumanClass(cls: VehicleClass): void {
    if (this.duelVehicles) { this.selectDuelClass(0, cls); return; }
    const human = this.human;
    if (this._isNearBase(human)) {
      if (cls !== this.humanClass) {
        const keepTurret = human.turretRelYaw;
        const pose = this._spawnPose(human.team, cls, null);
        this._swapHumanVehicle(cls, pose.pos, pose.yaw);
        this.human.turretRelYaw = keepTurret;
      }
      this.pendingClass = null;
    } else {
      this.pendingClass = cls;
    }
  }

  /**
   * Completes the human player's respawn once the short death countdown has finished.
   * Spawns the player inside their base in the selected vehicle class.
   */
  public confirmHumanRespawn(chosenClass?: VehicleClass): boolean {
    if (this.duelVehicles) return false;
    if (chosenClass) this.pendingClass = chosenClass;
    const human = this.human;
    if (human.alive || human.respawnTimer > 0.01) return false;
    this.humanRespawnReady = false;
    this._respawnTank(human);
    return true;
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
      if (tank.isHuman && tank.alive) {
        this.humanRespawnReady = false;
      }
      if (!tank.alive && tank.respawnTimer <= 0.01) {
        if (this.duelVehicles) {
          const index = i as 0 | 1;
          const cls = this.duelPending[index] ?? tank.stats.vehicleClass;
          const pose = this._spawnPose(tank.team, cls, null);
          if (cls === tank.stats.vehicleClass) tank.respawnAt(pose.pos, pose.yaw);
          else this.mountDuelVehicle(index, cls, tank.team, pose.pos, pose.yaw);
          this.duelPending[index] = null;
        } else if (tank.isHuman && this.requireRespawnConfirm) {
          this.humanRespawnReady = true;
        } else {
          this._respawnTank(tank);
        }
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

  private _spawnPose(team: Team, cls: VehicleClass, avoidExtra: readonly Vec3[] | null): { pos: Vec3; yaw: number } {
    this._avoid.length = 0;
    for (const t of this.tanks) {
      if (t.alive) this._avoid.push(t.position);
    }
    if (avoidExtra) {
      for (const p of avoidExtra) this._avoid.push(p);
    }
    if (this.world.getBaseSpawnPose) {
      return this.world.getBaseSpawnPose(team, cls, this._avoid);
    }
    return {
      pos: this.world.getSafeSpawnPoint(SPAWN_RADIUS_MIN, SPAWN_RADIUS_MAX, this._avoid, this.baseCenter(team)),
      yaw: this._yawTowardEnemyBase(team),
    };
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
      const pose = this._spawnPose(team, cls, null);
      const bot = new Tank(
        `${team}_bot_${i + 1}`,
        team,
        cls,
        assets,
        pose.pos,
        pose.yaw,
        false,
        `${callsignPrefix} ${callsignStart + i}`
      );
      this.scene.addChild(bot.root);
      this.tanks.push(bot);
    }
  }

  private _respawnTank(tank: Tank): void {
    if (tank.isHuman) {
      const targetCls = this.pendingClass ?? this.humanClass;
      const pose = this._spawnPose(tank.team, targetCls, null);
      if (targetCls !== this.humanClass) {
        this._swapHumanVehicle(targetCls, pose.pos, pose.yaw);
      } else {
        tank.respawnAt(pose.pos, pose.yaw);
      }
      this.pendingClass = null;
      this.humanRespawnReady = false;
      return;
    }
    const idx = this.tanks.indexOf(tank);
    if (idx > 0 && this.teamSize !== '6v6') {
      const nextCls = ALL_BOT_CLASSES[this.botRotationCursor++ % ALL_BOT_CLASSES.length];
      if (nextCls !== tank.stats.vehicleClass) {
        const pose = this._spawnPose(tank.team, nextCls, null);
        this.scene.removeChild(tank.root);
        tank.dispose();
        const nextBot = new Tank(tank.id, tank.team, nextCls, this.assets, pose.pos, pose.yaw, false, tank.callsign);
        this.scene.addChild(nextBot.root);
        this.tanks[idx] = nextBot;
        this.onBotReplaced?.(idx - 1, nextBot);
        return;
      }
    }
    const pose = this._spawnPose(tank.team, tank.stats.vehicleClass, null);
    tank.respawnAt(pose.pos, pose.yaw);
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

  public pushFeed(text: string, accent: MatchFeedEntry['accent'], actor?: TankEntity, target?: TankEntity): void {
    this._pushFeed(text, accent, actor, target);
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
