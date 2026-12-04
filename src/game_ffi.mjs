// DEAD ZONE: a top-down twin-stick zombie survival roguelike played on the open
// drawing. Every path in the drawing becomes a wall that neither zombies, the
// player, nor bullets can pass through.
//
// Everything is self-contained: graphics are drawn with the Canvas 2D API and
// sounds are synthesized with the Web Audio API, so there are no assets. The
// game runs its own requestAnimationFrame loop on <canvas id="game-canvas">,
// outside Lustre's virtual DOM, and pools its bullets, particles, enemies and
// pickups so a long run allocates almost nothing per frame.
//
// This module is imported when the app's tests run under Node, so nothing at
// the top level touches window, document or audio; that all happens in
// startGame.
//
// Gleam calls (see game.gleam):
//   setWalls(paths)    the drawing changed (a List(RenderPath)); ends a run in
//                      progress if the walls are different
//   startGame(onQuit)  start a run; onQuit() is called when the player quits
//   stopGame()         stop the loop and forget the run

// ── World and screen ───────────────────────────────────────────────────────────

// The backing store is a small fixed square, scaled up by CSS with
// `image-rendering: pixelated` for a crisp retro look.
const R = 512;
// The world is the same 1000-wide square, centred on the origin, that the
// animation canvas draws in.
const HALF = 500;
const S = R / (2 * HALF); // pixels per world unit

// The walls, at most MAX_SEGS line segments, used for collision, line of sight
// and pathfinding.
const MAX_SEGS = 900;
const MIN_WALL = 6; // the thinnest wall, in world units, so thin paths still block
// A coarse grid of wall lists, so collision only checks nearby walls.
const BUCKET = 100;
const NB = (2 * HALF) / BUCKET;
const BUCKET_PAD = 26; // larger than any character's radius
// The pathfinding grid.
const CELL = 20;
const GRID = (2 * HALF) / CELL;
const CLEARANCE = 11; // a cell is blocked if a wall comes this close to its centre

// ── Balance ────────────────────────────────────────────────────────────────────
// Tuned so that reaching level 10 is hard: the XP needed per level climbs
// steeply while spawns, zombie health and damage climb with time and gears.

const WIN_LEVEL = 10;
const xpFor = (level) => Math.round(8 * Math.pow(1.32, level - 1));
const MAX_ZOMBIES = 170;
// A kill drops an item this often, chosen by these weights.
const DROP_CHANCE = 0.5;
const KILL_DROPS = [["ammo", 0.45], ["medkit", 0.2], ["armor", 0.2], ["speed", 0.15]];
// Crates appear every CRATE_EVERY seconds (min, max), up to MAX_CRATES at once.
const CRATE_EVERY = [6, 10];
const MAX_CRATES = 4;
const START_AMMO = 120;

const ZOMBIE_TYPES = {
  walker: { hp: 40, speed: 39, rush: 0, r: 11, dmg: 10, mass: 1, xp: [1, 1] },
  sprinter: { hp: 18, speed: 60, rush: 190, r: 9, dmg: 7, mass: 0.7, xp: [1, 1] },
  brute: { hp: 260, speed: 29, rush: 0, r: 20, dmg: 26, mass: 4, xp: [3, 2] },
};

const PERKS = [
  ["+20% DAMAGE", (s) => (s.perks.dmg *= 1.2)],
  ["+15% FIRE RATE", (s) => (s.perks.rate *= 1.15)],
  ["+25 MAX HEALTH", (s) => ((s.p.maxHp += 25), (s.p.hp += 25))],
  ["+10% MOVE SPEED", (s) => (s.perks.speed *= 1.1)],
  ["+30 MAX STAMINA", (s) => ((s.p.maxStam += 30), (s.p.stam = s.p.maxStam))],
  ["BIGGER XP MAGNET", (s) => (s.perks.magnet *= 1.35)],
  ["+1 BULLET PIERCE", (s) => (s.perks.pierce += 1)],
  ["+0.6 HP/S REGEN", (s) => (s.perks.regen += 0.6)],
  ["+60 MAX AMMO, +40 AMMO", (s) => ((s.maxAmmo += 60), addAmmo(s, 40))],
];

const COLORS = {
  neon: "#39ff14",
  neonDim: "rgba(57,255,20,0.35)",
  red: "#ff2a3d",
  yellow: "#ffd400",
  cyan: "#3df5ff",
  blue: "#4d8bff",
  magenta: "#ff3df2",
  white: "#f4f4e8",
  blood: "#7a0d12",
};

// ── Module state ───────────────────────────────────────────────────────────────

let canvas = null;
let ctx = null;
let running = false;
let rafId = 0;
let lastTs = 0;
let onQuit = null;
let listening = false;

let walls = [];
let buckets = [];
let wallSig = "";
let bg = null; // the asphalt and walls, drawn once per map
let bgSig = null;
let crtLayer = null;
let nav = null;

let s = null; // the current run
let crt = true;
let muted = false;
const keys = new Set();
let buttons = []; // clickable HUD rectangles, rebuilt every frame

// ── Gleam API ──────────────────────────────────────────────────────────────────

export function setWalls(pathList) {
  const segs = [];
  const parts = [];
  for (const path of pathList) {
    const pts = [...path.points];
    const half = Math.max(path.thickness, MIN_WALL) / 2;
    for (let i = 0; i + 1 < pts.length && segs.length < MAX_SEGS; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      segs.push(makeWall(a.x, a.y, b.x, b.y, half));
      parts.push(`${a.x},${a.y},${b.x},${b.y},${half}`);
    }
  }
  const sig = parts.join(";");
  if (sig === wallSig) return;
  wallSig = sig;
  walls = segs;
  buckets = buildBuckets(walls);
  // Changing the drawing ends the run in progress.
  if (s && s.phase === "playing") endRun("map");
}

export function startGame(quit) {
  onQuit = quit;
  if (!listening) {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", () => keys.clear());
    listening = true;
  }
  ensureAudio();
  // Take the keyboard away from the code editor, so WASD moves the player.
  if (document.activeElement && document.activeElement.blur) {
    document.activeElement.blur();
  }
  keys.clear();
  newRun();  if (!running) {
    running = true;
    lastTs = performance.now();
    rafId = requestAnimationFrame(frame);
  }
}

export function stopGame() {
  running = false;
  cheat = false;
  typed = "";
  cancelAnimationFrame(rafId);
  s = null;
  keys.clear();
  canvas = null;
  ctx = null;
}

// ── Geometry ───────────────────────────────────────────────────────────────────

function makeWall(ax, ay, bx, by, half) {
  return {
    ax, ay, bx, by, half,
    minx: Math.min(ax, bx) - half,
    maxx: Math.max(ax, bx) + half,
    miny: Math.min(ay, by) - half,
    maxy: Math.max(ay, by) + half,
  };
}

function buildBuckets(ws) {
  const out = [];
  for (let i = 0; i < NB * NB; i++) out.push([]);
  for (const w of ws) {
    const x0 = bucketIndex(w.minx - BUCKET_PAD);
    const x1 = bucketIndex(w.maxx + BUCKET_PAD);
    const y0 = bucketIndex(w.miny - BUCKET_PAD);
    const y1 = bucketIndex(w.maxy + BUCKET_PAD);
    for (let by = y0; by <= y1; by++) {
      for (let bx = x0; bx <= x1; bx++) out[by * NB + bx].push(w);
    }
  }
  return out;
}

function bucketIndex(v) {
  const i = Math.floor((v + HALF) / BUCKET);
  return i < 0 ? 0 : i >= NB ? NB - 1 : i;
}

function wallsNear(x, y) {
  return buckets[bucketIndex(y) * NB + bucketIndex(x)] || [];
}

// The closest point on a wall to (px, py), written to `near`.
const near = { x: 0, y: 0 };
function closestOnWall(px, py, w) {
  const dx = w.bx - w.ax;
  const dy = w.by - w.ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - w.ax) * dx + (py - w.ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  near.x = w.ax + dx * t;
  near.y = w.ay + dy * t;
}

function distPointSeg2(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function orient(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segSegDist2(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1 = orient(cx, cy, dx, dy, ax, ay);
  const d2 = orient(cx, cy, dx, dy, bx, by);
  const d3 = orient(ax, ay, bx, by, cx, cy);
  const d4 = orient(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
      ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(
    distPointSeg2(ax, ay, cx, cy, dx, dy),
    distPointSeg2(bx, by, cx, cy, dx, dy),
    distPointSeg2(cx, cy, ax, ay, bx, by),
    distPointSeg2(dx, dy, ax, ay, bx, by),
  );
}

// The first wall that a segment comes within `pad` of, or null. Used for line
// of sight and for bullets.
function wallBetween(x1, y1, x2, y2, pad) {
  const minx = Math.min(x1, x2) - pad;
  const maxx = Math.max(x1, x2) + pad;
  const miny = Math.min(y1, y2) - pad;
  const maxy = Math.max(y1, y2) + pad;
  for (const w of walls) {
    if (w.minx > maxx || w.maxx < minx || w.miny > maxy || w.maxy < miny) continue;
    const r = w.half + pad;
    if (segSegDist2(x1, y1, x2, y2, w.ax, w.ay, w.bx, w.by) < r * r) return w;
  }
  return null;
}

function circleHitsWall(x, y, r) {
  for (const w of wallsNear(x, y)) {
    const rr = w.half + r;
    if (distPointSeg2(x, y, w.ax, w.ay, w.bx, w.by) < rr * rr) return true;
  }
  return false;
}

// Push a circle out of every wall it overlaps.
function pushOut(o, r) {
  for (const w of wallsNear(o.x, o.y)) {
    if (o.x + r < w.minx || o.x - r > w.maxx || o.y + r < w.miny || o.y - r > w.maxy) continue;
    closestOnWall(o.x, o.y, w);
    const ex = o.x - near.x;
    const ey = o.y - near.y;
    const rr = w.half + r;
    const d2 = ex * ex + ey * ey;
    if (d2 >= rr * rr) continue;
    if (d2 > 1e-6) {
      const d = Math.sqrt(d2);
      o.x += (ex / d) * (rr - d);
      o.y += (ey / d) * (rr - d);
    } else {
      // Exactly on the wall's centre line: push along its normal.
      const wx = w.bx - w.ax;
      const wy = w.by - w.ay;
      const l = Math.hypot(wx, wy) || 1;
      o.x += (-wy / l) * rr;
      o.y += (wx / l) * rr;
    }
  }
}

// Move a circle in small steps, so fast movers can't tunnel through thin walls.
function moveCircle(o, dx, dy, r) {
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(dist / 4));
  dx /= steps;
  dy /= steps;
  for (let i = 0; i < steps; i++) {
    o.x += dx;
    o.y += dy;
    pushOut(o, r);
  }
  o.x = clamp(o.x, -HALF + r, HALF - r);
  o.y = clamp(o.y, -HALF + r, HALF - r);
}

// The name of one [name, weight] entry, chosen in proportion to its weight.
function pickWeighted(entries) {
  let total = 0;
  for (const [, w] of entries) total += w;
  let r = Math.random() * total;
  for (const [name, w] of entries) {
    r -= w;
    if (r < 0) return name;
  }
  return entries[entries.length - 1][0];
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const randInt = (lo, hi) => Math.floor(rand(lo, hi + 1));

// ── Pathfinding ────────────────────────────────────────────────────────────────
// A grid over the world marks cells too close to a wall. A breadth-first search
// from the player's cell gives every reachable cell a parent one step closer to
// the player, so zombies without line of sight follow parents around walls.

function cellOf(x, y) {
  const cx = clamp(Math.floor((x + HALF) / CELL), 0, GRID - 1);
  const cy = clamp(Math.floor((y + HALF) / CELL), 0, GRID - 1);
  return cy * GRID + cx;
}
const cellX = (i) => -HALF + ((i % GRID) + 0.5) * CELL;
const cellY = (i) => -HALF + (Math.floor(i / GRID) + 0.5) * CELL;

function buildNav() {
  const n = GRID * GRID;
  const blocked = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (circleHitsWall(cellX(i), cellY(i), CLEARANCE)) blocked[i] = 1;
  }
  // Label the open areas the walls separate, and play in the largest.
  const comp = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let best = -1;
  let bestSize = 0;
  let label = 0;
  for (let start = 0; start < n; start++) {
    if (blocked[start] || comp[start] >= 0) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    comp[start] = label;
    while (head < tail) {
      const i = queue[head++];
      const x = i % GRID;
      const y = Math.floor(i / GRID);
      const nbrs = [x > 0 ? i - 1 : -1, x < GRID - 1 ? i + 1 : -1, y > 0 ? i - GRID : -1, y < GRID - 1 ? i + GRID : -1];
      for (const j of nbrs) {
        if (j >= 0 && !blocked[j] && comp[j] < 0) {
          comp[j] = label;
          queue[tail++] = j;
        }
      }
    }
    if (tail > bestSize) {
      bestSize = tail;
      best = label;
    }
    label++;
  }
  const open = [];
  for (let i = 0; i < n; i++) if (comp[i] === best) open.push(i);
  nav = {
    blocked,
    open,
    dist: new Int32Array(n).fill(-1),
    parent: new Int32Array(n).fill(-1),
    queue,
    from: -1,
  };
}

function flowFrom(cell) {
  if (nav.from === cell) return;
  nav.from = cell;
  const { blocked, dist, parent, queue } = nav;
  dist.fill(-1);
  parent.fill(-1);
  if (blocked[cell]) return;
  let head = 0;
  let tail = 0;
  queue[tail++] = cell;
  dist[cell] = 0;
  while (head < tail) {
    const i = queue[head++];
    const x = i % GRID;
    const y = Math.floor(i / GRID);
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        if (!ox && !oy) continue;
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
        const j = ny * GRID + nx;
        if (blocked[j] || dist[j] >= 0) continue;
        // No cutting corners past a wall.
        if (ox && oy && (blocked[y * GRID + nx] || blocked[ny * GRID + x])) continue;
        dist[j] = dist[i] + 1;
        parent[j] = i;
        queue[tail++] = j;
      }
    }
  }
}

// ── Object pools ───────────────────────────────────────────────────────────────

function makePool(factory) {
  return { items: [], free: [], factory };
}

function take(pool) {
  const o = pool.free.pop() || pool.factory();
  o.dead = false;
  pool.items.push(o);
  return o;
}

// Return dead objects to the pool (swap-remove, so order isn't kept).
function sweep(pool) {
  const it = pool.items;
  for (let i = it.length - 1; i >= 0; i--) {
    if (it[i].dead) {
      pool.free.push(it[i]);
      it[i] = it[it.length - 1];
      it.pop();
    }
  }
}

function clearPool(pool) {
  for (const o of pool.items) pool.free.push(o);
  pool.items.length = 0;
}

const pools = {
  zombies: makePool(() => ({})),
  bullets: makePool(() => ({ hits: [] })),
  particles: makePool(() => ({})),
  gems: makePool(() => ({})),
  pickups: makePool(() => ({})),
  crates: makePool(() => ({})),
  numbers: makePool(() => ({})),
  decals: makePool(() => ({ blobs: [] })),
};

// ── A run ──────────────────────────────────────────────────────────────────────

function newRun() {
  buildNav();
  for (const k in pools) clearPool(pools[k]);
  // Start in the open cell of the largest area closest to the centre.
  let start = { x: 0, y: 0 };
  let bestD = Infinity;
  for (const i of nav.open) {
    const d = cellX(i) ** 2 + cellY(i) ** 2;
    if (d < bestD) {
      bestD = d;
      start = { x: cellX(i), y: cellY(i) };
    }
  }
  s = {
    phase: "playing",
    reason: "",
    time: 0,
    kills: 0,
    gears: 0,
    level: 1,
    xp: 0,
    xpNeed: xpFor(1),
    p: {
      x: start.x, y: start.y, r: 12,
      hp: 100, maxHp: 100, armor: 0,
      stam: 100, maxStam: 100, stamCd: 0,
      aim: -Math.PI / 2, speedBuff: 0, flash: 0, moving: false, step: 0,
    },
    ammo: START_AMMO,
    maxAmmo: 360,
    fireCd: 0,
    spray: 0,
    ring: 0,
    ringCd: 0,
    perks: { dmg: 1, rate: 1, speed: 1, magnet: 80, pierce: 0, regen: 0 },
    target: null,
    targetCd: 0,
    spawnCd: 1.5,
    crateCd: 6,
    shake: 0,
    muzzle: 0,
    banner: null,
    noAmmoCd: 0,
    overT: 0,
    nextId: 1,
  };
  flowFrom(cellOf(s.p.x, s.p.y));
}

function endRun(reason) {
  if (!s || s.phase !== "playing") return;
  s.phase = "over";
  s.reason = reason;
  s.overT = 0;
  keys.clear();
  if (reason === "win") sfx.win();
  else if (reason === "dead") sfx.dead();
}

const difficulty = () => ({
  hp: 1 + s.time / 150 + s.gears * 0.04,
  dmg: 1 + s.time / 240 + s.gears * 0.02,
  // Seconds between spawn waves.
  interval: clamp(2.4 / (1 + s.time / 40 + s.gears * 0.06), 0.3, 2.4),
});

// ── Update ─────────────────────────────────────────────────────────────────────

function frame(ts) {
  if (!running) return;
  rafId = requestAnimationFrame(frame);
  if (!findCanvas()) return;
  // Cap dt so a backgrounded tab can't jump the simulation far ahead.
  const dt = Math.min((ts - lastTs) / 1000, 0.05);
  lastTs = ts;
  if (!s) return;
  if (s.phase === "playing") update(dt);
  else {
    s.overT += dt;
    updateEffects(dt);
  }
  render();
}

function findCanvas() {
  const el = document.getElementById("game-canvas");
  if (!el) return false;
  if (el !== canvas) {
    canvas = el;
    canvas.width = R;
    canvas.height = R;
    ctx = canvas.getContext("2d");
    canvas.addEventListener("click", onClick);
  }
  return true;
}

function update(dt) {
  s.time += dt;
  const p = s.p;
  updatePlayer(dt, p);
  updateShooting(dt, p);
  updateSpawning(dt);
  updateZombies(dt, p);
  updateBullets(dt);
  updateLoot(dt, p);
  updateEffects(dt);
  if (p.hp <= 0) endRun("dead");
}

function updatePlayer(dt, p) {
  let ix = 0;
  let iy = 0;
  if (keys.has("KeyA") || keys.has("ArrowLeft")) ix -= 1;
  if (keys.has("KeyD") || keys.has("ArrowRight")) ix += 1;
  if (keys.has("KeyW") || keys.has("ArrowUp")) iy -= 1;
  if (keys.has("KeyS") || keys.has("ArrowDown")) iy += 1;
  const len = Math.hypot(ix, iy);
  p.moving = len > 0;
  const wantSprint = keys.has("ShiftLeft") || keys.has("ShiftRight");
  const sprinting = wantSprint && p.moving && p.stam > 0;
  if (sprinting) {
    p.stam = Math.max(0, p.stam - 32 * dt);
    p.stamCd = 0.7;
  } else if (p.stamCd > 0) p.stamCd -= dt;
  else p.stam = Math.min(p.maxStam, p.stam + 24 * dt);
  if (p.moving) {
    const speed = 120 * s.perks.speed * (p.speedBuff > 0 ? 1.45 : 1) * (sprinting ? 1.65 : 1);
    moveCircle(p, (ix / len) * speed * dt, (iy / len) * speed * dt, p.r);
    p.step += dt * (sprinting ? 16 : 10);
    if (p.speedBuff > 0 && Math.random() < 0.5) {
      spark(p.x, p.y, 0, 0, COLORS.cyan, 0.25, 2);
    }
  }
  if (p.speedBuff > 0) p.speedBuff -= dt;
  if (p.flash > 0) p.flash -= dt;
  if (s.perks.regen > 0) p.hp = Math.min(p.maxHp, p.hp + s.perks.regen * dt);
  flowFrom(cellOf(p.x, p.y));
}

function updateShooting(dt, p) {
  s.targetCd -= dt;
  if (s.target && s.target.dead) s.target = null;
  if (s.targetCd <= 0) {
    s.target = findTarget(p);
    s.targetCd = 0.1;
  }
  if (s.spray > 0) s.spray -= dt;
  if (s.muzzle > 0) s.muzzle -= dt;
  s.fireCd -= dt;
  s.noAmmoCd -= dt;
  const t = s.target;
  if (t) {
    s.aimGoal = Math.atan2(t.y - p.y, t.x - p.x);
    p.aim = s.aimGoal;
  }
  if (t && s.fireCd <= 0) {
    if (s.spray > 0) {
      fire(p, p.aim + rand(-0.22, 0.22), 15 * s.perks.dmg, COLORS.yellow);
      nextShotIn(1 / (12 * fireRate()), dt);
    } else if (s.ammo > 0 || cheat) {
      fire(p, p.aim + rand(-0.03, 0.03), 22 * s.perks.dmg, COLORS.white);
      if (!cheat) s.ammo -= 1;
      nextShotIn(1 / (3.6 * fireRate()), dt);
    } else if (s.noAmmoCd <= 0) {
      sfx.empty();
      s.noAmmoCd = 0.8;
    }
  }
  if (s.ring > 0) {
    s.ring -= dt;
    s.ringCd -= dt;
    if (s.ringCd <= 0) {
      const n = 16;
      const off = Math.random() * Math.PI * 2;
      for (let i = 0; i < n; i++) {
        fire(p, off + (i / n) * Math.PI * 2, 14 * s.perks.dmg, COLORS.magenta, true);
      }
      s.ringCd = 0.45 / (cheat ? CHEAT_FIRE_RATE : 1);
      sfx.ring();
    }
  }
}

// Shots per second, as a multiple of the gun's base rate: the fire-rate perks,
// tripled while the cheat is on.
const fireRate = () => s.perks.rate * (cheat ? CHEAT_FIRE_RATE : 1);

// Wait `interval` seconds before the next shot, carrying over the part of this
// frame the cooldown overshot (at most one frame), so the real rate matches the
// intended one instead of rounding every shot up to a whole frame.
function nextShotIn(interval, dt) {
  s.fireCd = Math.max(s.fireCd, -dt) + interval;
}

// ── Cheat code ─────────────────────────────────────────────────────────────────
// Typing CHEAT_CODE on the game screen at any time (playing or Game Over) turns
// on 3x fire rate for every gun and unlimited ammo, and nothing else. It stays on
// through restarts until the player stops the game.

const CHEAT_CODE = "faster";
const CHEAT_FIRE_RATE = 3;
let cheat = false;
let typed = ""; // the last few letters typed, to match against CHEAT_CODE

function trackCheat(e) {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  // Only single characters count, so Shift or the arrow keys don't break a code.
  if (typeof e.key !== "string" || e.key.length !== 1) return;
  typed = (typed + e.key.toLowerCase()).slice(-CHEAT_CODE.length);
  if (typed === CHEAT_CODE && !cheat) {
    cheat = true;
    typed = "";
    banner("CHEAT: FASTER", "3x FIRE RATE + UNLIMITED AMMO");
    sfx.levelup();
  }
}

// The nearest zombie the player can see.
const candidates = [];
function findTarget(p) {
  candidates.length = 0;
  for (const z of pools.zombies.items) {
    const d2 = (z.x - p.x) ** 2 + (z.y - p.y) ** 2;
    if (d2 < 640 * 640) candidates.push([d2, z]);
  }
  candidates.sort((a, b) => a[0] - b[0]);
  const tries = Math.min(candidates.length, 14);
  for (let i = 0; i < tries; i++) {
    const z = candidates[i][1];
    if (!wallBetween(p.x, p.y, z.x, z.y, 2)) return z;
  }
  return null;
}

function fire(p, angle, dmg, color, silent) {
  const c = Math.cos(angle);
  const sn = Math.sin(angle);
  let x = p.x + c * 16;
  let y = p.y + sn * 16;
  if (wallBetween(p.x, p.y, x, y, 2)) {
    x = p.x;
    y = p.y;
  }
  const b = take(pools.bullets);
  b.x = x;
  b.y = y;
  b.px = x;
  b.py = y;
  b.vx = c * 900;
  b.vy = sn * 900;
  b.life = 0.8;
  b.dmg = dmg;
  b.pierce = s.perks.pierce;
  b.hits.length = 0;
  b.color = color;
  if (!silent) {
    s.muzzle = 0.05;
    sfx.shot();
  }
}

function updateSpawning(dt) {
  s.spawnCd -= dt;
  if (s.spawnCd <= 0) {
    if (pools.zombies.items.length < MAX_ZOMBIES) spawnWave();
    s.spawnCd = difficulty().interval * rand(0.8, 1.2);
  }
  s.crateCd -= dt;
  if (s.crateCd <= 0) {
    if (pools.crates.items.length < MAX_CRATES) spawnCrate();
    s.crateCd = rand(CRATE_EVERY[0], CRATE_EVERY[1]);
  }
}

// A spot in the player's area, far from the player along the paths zombies walk.
function spawnSpot(minSteps) {
  const { open, dist } = nav;
  if (!open.length) return null;
  let far = -1;
  for (let k = 0; k < 40; k++) {
    const i = open[randInt(0, open.length - 1)];
    if (dist[i] >= minSteps) return { x: cellX(i), y: cellY(i) };
    if (far < 0 || dist[i] > dist[far]) far = i;
  }
  return far >= 0 && dist[far] > 4 ? { x: cellX(far), y: cellY(far) } : null;
}

function spawnWave() {
  const at = spawnSpot(16);
  if (!at) return;
  const t = s.time;
  const bruteW = t > 40 ? Math.min(0.25, 0.08 + t / 1200) : 0;
  const sprintW = t > 15 ? 0.28 : 0;
  const roll = Math.random();
  if (roll < bruteW) spawnZombie("brute", at.x, at.y);
  else if (roll < bruteW + sprintW) {
    const n = randInt(2, 3);
    for (let i = 0; i < n; i++) spawnZombie("sprinter", at.x + rand(-18, 18), at.y + rand(-18, 18));
  } else {
    // Walkers come in clusters that grow with time.
    const n = Math.min(10, randInt(3, 5) + Math.floor(t / 60));
    for (let i = 0; i < n; i++) spawnZombie("walker", at.x + rand(-30, 30), at.y + rand(-30, 30));
  }
}

function spawnZombie(kind, x, y) {
  if (pools.zombies.items.length >= MAX_ZOMBIES) return;
  const type = ZOMBIE_TYPES[kind];
  const z = take(pools.zombies);
  const d = difficulty();
  z.id = s.nextId++;
  z.kind = kind;
  z.type = type;
  z.x = x;
  z.y = y;
  z.r = type.r;
  z.maxHp = type.hp * d.hp;
  z.hp = z.maxHp;
  z.speed = type.speed * rand(0.85, 1.15);
  z.dmg = type.dmg * d.dmg;
  z.kvx = 0;
  z.kvy = 0;
  z.sx = 0;
  z.sy = 0;
  z.flash = 0;
  z.atkCd = 0.5;
  z.los = false;
  z.losCd = Math.random() * 0.3;
  z.ang = 0;
  z.born = 0;
  z.wob = Math.random() * 10;
  pushOut(z, z.r);
  for (let i = 0; i < 4; i++) spark(x, y, rand(-30, 30), rand(-30, 30), "#2a1810", 0.5, 4);
}

function updateZombies(dt, p) {
  const zs = pools.zombies.items;
  // Keep zombies from piling into each other.
  for (const z of zs) {
    z.sx = 0;
    z.sy = 0;
  }
  for (let i = 0; i < zs.length; i++) {
    const a = zs[i];
    for (let j = i + 1; j < zs.length; j++) {
      const b = zs[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const rr = a.r + b.r;
      if (dx > rr || dx < -rr || dy > rr || dy < -rr) continue;
      const d2 = dx * dx + dy * dy;
      if (d2 >= rr * rr || d2 < 1e-6) continue;
      const d = Math.sqrt(d2);
      const push = ((rr - d) / d) * 6;
      const wa = b.type.mass / (a.type.mass + b.type.mass);
      a.sx -= dx * push * wa;
      a.sy -= dy * push * wa;
      b.sx += dx * push * (1 - wa);
      b.sy += dy * push * (1 - wa);
    }
  }
  for (const z of zs) {
    z.born += dt;
    if (z.flash > 0) z.flash -= dt;
    z.atkCd -= dt;
    const dx = p.x - z.x;
    const dy = p.y - z.y;
    const d = Math.hypot(dx, dy) || 1;
    z.losCd -= dt;
    if (z.losCd <= 0) {
      z.los = d < 480 && !wallBetween(z.x, z.y, p.x, p.y, z.r * 0.6);
      z.losCd = 0.25 + Math.random() * 0.1;
    }
    let speed = z.speed;
    if (z.type.rush && z.los && d < 210) speed = z.type.rush;
    if (z.born < 0.4) speed *= z.born / 0.4;
    // Head straight for the player when in sight, else follow the path.
    let tx = p.x;
    let ty = p.y;
    if (!z.los) {
      const c = cellOf(z.x, z.y);
      const next = nav.parent[c];
      if (nav.dist[c] > 0 && next >= 0) {
        tx = cellX(next);
        ty = cellY(next);
      }
    }
    const mx = tx - z.x;
    const my = ty - z.y;
    const ml = Math.hypot(mx, my) || 1;
    let vx = (mx / ml) * speed;
    let vy = (my / ml) * speed;
    z.ang = Math.atan2(vy, vx);
    // Don't walk into the player; attack instead.
    const reach = z.r + p.r + 3;
    if (d < reach) {
      vx = 0;
      vy = 0;
      if (z.atkCd <= 0) {
        hurtPlayer(z.dmg, z.kind === "brute");
        z.atkCd = 0.9;
      }
    }
    z.kvx *= Math.exp(-9 * dt);
    z.kvy *= Math.exp(-9 * dt);
    moveCircle(z, (vx + z.kvx + z.sx) * dt, (vy + z.kvy + z.sy) * dt, z.r);
    // Keep out of the player's body.
    const ex = z.x - p.x;
    const ey = z.y - p.y;
    const ed = Math.hypot(ex, ey);
    const minD = z.r + p.r;
    if (ed < minD && ed > 1e-6) {
      z.x = p.x + (ex / ed) * minD;
      z.y = p.y + (ey / ed) * minD;
      pushOut(z, z.r);
    }
  }
  sweep(pools.zombies);
}

function updateBullets(dt) {
  for (const b of pools.bullets.items) {
    b.px = b.x;
    b.py = b.y;
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    b.life -= dt;
    if (b.life <= 0 || Math.abs(b.x) > HALF || Math.abs(b.y) > HALF) {
      b.dead = true;
      continue;
    }
    // Walls stop bullets.
    if (wallBetween(b.px, b.py, b.x, b.y, 1)) {
      for (let i = 0; i < 4; i++) spark(b.px, b.py, rand(-120, 120), rand(-120, 120), COLORS.yellow, 0.2, 2);
      sfx.ricochet();
      b.dead = true;
      continue;
    }
    for (const z of pools.zombies.items) {
      if (z.dead || b.hits.includes(z.id)) continue;
      const rr = z.r + 2;
      if (distPointSeg2(z.x, z.y, b.px, b.py, b.x, b.y) < rr * rr) {
        const sp = Math.hypot(b.vx, b.vy) || 1;
        hurtZombie(z, b.dmg, b.vx / sp, b.vy / sp);
        if (b.pierce > 0) {
          b.pierce -= 1;
          b.hits.push(z.id);
        } else {
          b.dead = true;
          break;
        }
      }
    }
  }
  sweep(pools.bullets);
  sweep(pools.zombies);
}

function hurtZombie(z, dmg, dirx, diry) {
  z.hp -= dmg;
  z.flash = 0.07;
  const kb = 170 / z.type.mass;
  z.kvx += dirx * kb;
  z.kvy += diry * kb;
  floatText(z.x + rand(-4, 4), z.y - z.r - 4, String(Math.round(dmg)), z.hp <= 0 ? COLORS.red : COLORS.white);
  for (let i = 0; i < 3; i++) {
    spark(z.x, z.y, dirx * rand(40, 160) + rand(-40, 40), diry * rand(40, 160) + rand(-40, 40), COLORS.blood, 0.4, 3);
  }
  sfx.hit();
  if (z.hp <= 0) killZombie(z, dirx, diry);
}

function killZombie(z, dirx, diry) {
  z.dead = true;
  s.kills += 1;
  if (s.target === z) s.target = null;
  const brute = z.kind === "brute";
  splat(z.x, z.y, brute ? 2.2 : 1);
  for (let i = 0; i < (brute ? 26 : 8); i++) {
    spark(z.x, z.y, dirx * rand(20, 120) + rand(-90, 90), diry * rand(20, 120) + rand(-90, 90), COLORS.blood, 0.6, brute ? 4 : 3);
  }
  // XP gems; brutes drop extra.
  const [count, value] = z.type.xp;
  for (let i = 0; i < count; i++) dropGem(z.x + rand(-8, 8), z.y + rand(-8, 8), value);
  if (Math.random() < DROP_CHANCE) dropPickup(pickWeighted(KILL_DROPS), z.x, z.y);
  if (brute) {
    // A brute bursts: an explosion of gore that shakes the screen.
    s.shake = Math.min(12, s.shake + 7);
    sfx.boom();
    if (Math.random() < 0.5) dropPickup("gear", z.x + rand(-10, 10), z.y + rand(-10, 10));
  } else sfx.die();
}

function hurtPlayer(dmg, heavy) {
  const p = s.p;
  if (p.armor > 0) {
    const absorbed = Math.min(p.armor, dmg * 0.7);
    p.armor -= absorbed;
    dmg -= absorbed;
  }
  p.hp -= dmg;
  p.flash = 0.15;
  s.shake = Math.min(12, s.shake + (heavy ? 8 : 4));
  floatText(p.x, p.y - 18, "-" + Math.round(dmg), COLORS.red);
  for (let i = 0; i < 5; i++) spark(p.x, p.y, rand(-80, 80), rand(-80, 80), COLORS.red, 0.35, 3);
  sfx.hurt();
}

// ── Loot ───────────────────────────────────────────────────────────────────────

function dropGem(x, y, value) {
  if (pools.gems.items.length > 260) pools.gems.items[0].dead = true;
  const g = take(pools.gems);
  g.x = x;
  g.y = y;
  g.vx = rand(-40, 40);
  g.vy = rand(-40, 40);
  g.value = value;
  g.life = 45;
  g.t = Math.random() * 6;
}

function dropPickup(kind, x, y) {
  const it = take(pools.pickups);
  it.kind = kind;
  it.x = x;
  it.y = y;
  pushOut(it, 8);
  it.life = 25;
  it.t = Math.random() * 6;
}

function spawnCrate() {
  const at = spawnSpot(8);
  if (!at) return;
  const c = take(pools.crates);
  c.x = at.x;
  c.y = at.y;
  c.t = 0;
}

function openCrate(c) {
  c.dead = true;
  sfx.crate();
  s.shake = Math.min(12, s.shake + 2);
  for (let i = 0; i < 12; i++) spark(c.x, c.y, rand(-150, 150), rand(-150, 150), "#8a5a2b", 0.5, 3);
  const gears = randInt(1, 2);
  for (let i = 0; i < gears; i++) dropPickup("gear", c.x + rand(-14, 14), c.y + rand(-14, 14));
  // Two supplies, plus one timed special weapon half the time. Out of ammo
  // always gets ammo, and low health always gets a medkit.
  const at = () => [c.x + rand(-16, 16), c.y + rand(-16, 16)];
  if (s.ammo === 0) dropPickup("ammo", ...at());
  if (s.p.hp < s.p.maxHp * 0.35) dropPickup("medkit", ...at());
  for (let i = 0; i < 2; i++) dropPickup(pickWeighted(CRATE_SUPPLIES), ...at());
  if (Math.random() < 0.5) dropPickup(Math.random() < 0.5 ? "spray" : "ring", ...at());
}

const CRATE_SUPPLIES = [["medkit", 0.3], ["ammo", 0.3], ["armor", 0.25], ["speed", 0.15]];

function addAmmo(st, n) {
  st.ammo = Math.min(st.maxAmmo, st.ammo + n);
}

function applyPickup(it) {
  const p = s.p;
  switch (it.kind) {
    case "ammo":
      addAmmo(s, 40);
      floatText(it.x, it.y - 10, "+40 AMMO", COLORS.yellow);
      break;
    case "speed":
      p.speedBuff = 8;
      floatText(it.x, it.y - 10, "SPEED!", COLORS.cyan);
      break;
    case "armor":
      p.armor = Math.min(100, p.armor + 50);
      floatText(it.x, it.y - 10, "+ARMOR", COLORS.blue);
      break;
    case "medkit":
      p.hp = Math.min(p.maxHp, p.hp + 35);
      floatText(it.x, it.y - 10, "+35 HP", COLORS.neon);
      break;
    case "spray":
      s.spray = 10;
      banner("SPRAY FIRE", "10 SECONDS, NO AMMO USED");
      break;
    case "ring":
      s.ring = 8;
      s.ringCd = 0;
      banner("360 FIRE", "8 SECONDS");
      break;
    case "gear":
      s.gears += 1;
      floatText(it.x, it.y - 10, "+GEAR", COLORS.yellow);
      sfx.gear();
      return;
  }
  sfx.pickup();
}

function updateLoot(dt, p) {
  const magnet = s.perks.magnet;
  for (const g of pools.gems.items) {
    g.t += dt;
    g.life -= dt;
    if (g.life <= 0) {
      g.dead = true;
      continue;
    }
    const dx = p.x - g.x;
    const dy = p.y - g.y;
    const d = Math.hypot(dx, dy) || 1;
    if (d < p.r + 6) {
      g.dead = true;
      gainXp(g.value);
      continue;
    }
    if (d < magnet) {
      const pull = 900 * (1 - d / magnet) + 120;
      g.vx += (dx / d) * pull * dt;
      g.vy += (dy / d) * pull * dt;
    }
    g.vx *= Math.exp(-4 * dt);
    g.vy *= Math.exp(-4 * dt);
    moveCircle(g, g.vx * dt, g.vy * dt, 3);
  }
  sweep(pools.gems);
  for (const it of pools.pickups.items) {
    it.t += dt;
    it.life -= dt;
    if (it.life <= 0) it.dead = true;
    else if (Math.hypot(p.x - it.x, p.y - it.y) < p.r + 10) {
      it.dead = true;
      applyPickup(it);
    }
  }
  sweep(pools.pickups);
  for (const c of pools.crates.items) {
    c.t += dt;
    if (Math.hypot(p.x - c.x, p.y - c.y) < p.r + 13) openCrate(c);
  }
  sweep(pools.crates);
}

function gainXp(n) {
  s.xp += n;
  sfx.xp();
  while (s.xp >= s.xpNeed && s.phase === "playing") {
    s.xp -= s.xpNeed;
    s.level += 1;
    s.xpNeed = xpFor(s.level);
    if (s.level >= WIN_LEVEL) {
      endRun("win");
      return;
    }
    // Level up: a random perk, applied at once.
    const [name, apply] = PERKS[randInt(0, PERKS.length - 1)];
    apply(s);
    s.p.hp = Math.min(s.p.maxHp, s.p.hp + 15);
    banner("LEVEL " + s.level, name);
    sfx.levelup();
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      spark(s.p.x, s.p.y, Math.cos(a) * 160, Math.sin(a) * 160, COLORS.neon, 0.5, 3);
    }
  }
}

// ── Effects ────────────────────────────────────────────────────────────────────

function spark(x, y, vx, vy, color, life, size) {
  if (pools.particles.items.length > 700) return;
  const q = take(pools.particles);
  q.x = x;
  q.y = y;
  q.vx = vx;
  q.vy = vy;
  q.color = color;
  q.life = life;
  q.max = life;
  q.size = size;
}

function floatText(x, y, text, color) {
  if (pools.numbers.items.length > 80) pools.numbers.items[0].dead = true;
  const n = take(pools.numbers);
  n.x = x;
  n.y = y;
  n.text = text;
  n.color = color;
  n.life = 0.8;
}

function splat(x, y, scale) {
  const decals = pools.decals;
  if (decals.items.length > 140) decals.items[0].dead = true;
  const d = take(decals);
  d.x = x;
  d.y = y;
  d.life = 22;
  d.blobs.length = 0;
  const n = randInt(5, 9);
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = rand(0, 14) * scale;
    d.blobs.push(Math.cos(a) * r, Math.sin(a) * r, rand(3, 8) * scale);
  }
}

function banner(text, sub) {
  s.banner = { text, sub, life: 2.2 };
}

function updateEffects(dt) {
  for (const q of pools.particles.items) {
    q.life -= dt;
    if (q.life <= 0) {
      q.dead = true;
      continue;
    }
    q.x += q.vx * dt;
    q.y += q.vy * dt;
    q.vx *= Math.exp(-5 * dt);
    q.vy *= Math.exp(-5 * dt);
  }
  sweep(pools.particles);
  for (const n of pools.numbers.items) {
    n.life -= dt;
    n.y -= 40 * dt;
    if (n.life <= 0) n.dead = true;
  }
  sweep(pools.numbers);
  for (const d of pools.decals.items) {
    d.life -= dt;
    if (d.life <= 0) d.dead = true;
  }
  sweep(pools.decals);
  s.shake = Math.max(0, s.shake - 30 * dt);
  if (s.banner) {
    s.banner.life -= dt;
    if (s.banner.life <= 0) s.banner = null;
  }
}

// ── Rendering ──────────────────────────────────────────────────────────────────

function render() {
  if (bgSig !== wallSig || !bg) buildBackground();
  if (!crtLayer) buildCrt();
  buttons = [];
  const shx = s.shake > 0 ? rand(-s.shake, s.shake) : 0;
  const shy = s.shake > 0 ? rand(-s.shake, s.shake) : 0;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = "#050507";
  ctx.fillRect(0, 0, R, R);
  ctx.drawImage(bg, Math.round(shx), Math.round(shy));
  ctx.setTransform(S, 0, 0, S, R / 2 + shx, R / 2 + shy);
  drawDecals();
  drawLoot();
  drawZombies();
  drawPlayer();
  drawBullets();
  drawParticles();
  drawNumbers();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  drawHud();
  if (s.banner) drawBanner();
  if (crt) ctx.drawImage(crtLayer, 0, 0);
  if (s.phase === "over") drawGameOver();
  drawToggles();
}

function rng(seed) {
  // A small deterministic generator, so the street looks the same each run.
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function buildBackground() {
  bgSig = wallSig;
  bg = document.createElement("canvas");
  bg.width = R;
  bg.height = R;
  const g = bg.getContext("2d");
  const rnd = rng(61);
  // Asphalt.
  g.fillStyle = "#17171c";
  g.fillRect(0, 0, R, R);
  for (let i = 0; i < 26; i++) {
    g.fillStyle = `rgba(0,0,0,${0.12 + rnd() * 0.18})`;
    g.beginPath();
    g.ellipse(rnd() * R, rnd() * R, 10 + rnd() * 40, 6 + rnd() * 24, rnd() * 3, 0, Math.PI * 2);
    g.fill();
  }
  for (let i = 0; i < 9000; i++) {
    g.fillStyle = rnd() < 0.5 ? "rgba(255,255,255,0.045)" : "rgba(0,0,0,0.35)";
    g.fillRect(Math.floor(rnd() * R), Math.floor(rnd() * R), 1, 1);
  }
  // Faded lane markings.
  g.fillStyle = "rgba(255,212,0,0.10)";
  for (const y of [R * 0.25, R * 0.75]) {
    for (let x = 0; x < R; x += 24) g.fillRect(x, Math.floor(y), 12, 2);
  }
  g.fillStyle = "rgba(244,244,232,0.07)";
  for (const x of [R * 0.5]) {
    for (let y = 0; y < R; y += 24) g.fillRect(Math.floor(x), y, 2, 12);
  }
  // Cracks.
  g.strokeStyle = "rgba(0,0,0,0.55)";
  g.lineWidth = 1;
  for (let i = 0; i < 14; i++) {
    let x = rnd() * R;
    let y = rnd() * R;
    g.beginPath();
    g.moveTo(x, y);
    for (let k = 0; k < 6; k++) {
      x += rnd() * 16 - 8;
      y += rnd() * 16 - 8;
      g.lineTo(x, y);
    }
    g.stroke();
  }
  // Hazard-striped border.
  const stripes = document.createElement("canvas");
  stripes.width = 16;
  stripes.height = 16;
  const sg = stripes.getContext("2d");
  sg.fillStyle = "#111";
  sg.fillRect(0, 0, 16, 16);
  sg.fillStyle = COLORS.yellow;
  sg.beginPath();
  sg.moveTo(0, 0); sg.lineTo(8, 0); sg.lineTo(16, 8); sg.lineTo(16, 16); sg.closePath();
  sg.moveTo(0, 8); sg.lineTo(8, 16); sg.lineTo(0, 16); sg.closePath();
  sg.fill();
  g.fillStyle = g.createPattern(stripes, "repeat");
  const B = 5;
  g.fillRect(0, 0, R, B);
  g.fillRect(0, R - B, R, B);
  g.fillRect(0, 0, B, R);
  g.fillRect(R - B, 0, B, R);
  g.strokeStyle = COLORS.neonDim;
  g.strokeRect(B + 0.5, B + 0.5, R - 2 * B - 1, R - 2 * B - 1);
  // The drawing's paths, as hazard-striped concrete barriers.
  g.setTransform(S, 0, 0, S, R / 2, R / 2);
  g.lineCap = "round";
  const strokeWalls = (style, extra, dx, dy, dash) => {
    g.strokeStyle = style;
    g.setLineDash(dash || []);
    for (const w of walls) {
      g.lineWidth = w.half * 2 + extra;
      g.beginPath();
      g.moveTo(w.ax + dx, w.ay + dy);
      g.lineTo(w.bx + dx, w.by + dy);
      g.stroke();
    }
  };
  strokeWalls("rgba(0,0,0,0.6)", 6, 5, 5);
  strokeWalls("rgba(57,255,20,0.16)", 10, 0, 0);
  strokeWalls("#4b4b47", 2, 0, 0);
  strokeWalls("#151515", -1, 0, 0);
  strokeWalls(COLORS.yellow, -1, 0, 0, [9, 9]);
  g.setLineDash([]);
}

function buildCrt() {
  crtLayer = document.createElement("canvas");
  crtLayer.width = R;
  crtLayer.height = R;
  const g = crtLayer.getContext("2d");
  g.fillStyle = "rgba(0,0,0,0.22)";
  for (let y = 0; y < R; y += 3) g.fillRect(0, y, R, 1);
  const v = g.createRadialGradient(R / 2, R / 2, R * 0.3, R / 2, R / 2, R * 0.75);
  v.addColorStop(0, "rgba(0,0,0,0)");
  v.addColorStop(1, "rgba(0,0,0,0.55)");
  g.fillStyle = v;
  g.fillRect(0, 0, R, R);
}

function drawDecals() {
  for (const d of pools.decals.items) {
    ctx.globalAlpha = 0.65 * Math.min(1, d.life / 8);
    ctx.fillStyle = COLORS.blood;
    const b = d.blobs;
    for (let i = 0; i < b.length; i += 3) {
      ctx.beginPath();
      ctx.arc(d.x + b[i], d.y + b[i + 1], b[i + 2], 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function drawLoot() {
  for (const g of pools.gems.items) {
    const bob = Math.sin(g.t * 5) * 1.5;
    const blink = g.life < 5 && Math.floor(g.life * 6) % 2 === 0;
    if (blink) continue;
    ctx.fillStyle = "rgba(57,255,20,0.25)";
    ctx.beginPath();
    ctx.arc(g.x, g.y + bob, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = g.value > 1 ? COLORS.cyan : COLORS.neon;
    ctx.beginPath();
    ctx.moveTo(g.x, g.y + bob - 6);
    ctx.lineTo(g.x + 4, g.y + bob);
    ctx.lineTo(g.x, g.y + bob + 6);
    ctx.lineTo(g.x - 4, g.y + bob);
    ctx.closePath();
    ctx.fill();
  }
  for (const c of pools.crates.items) {
    const pulse = 0.5 + 0.5 * Math.sin(c.t * 4);
    ctx.fillStyle = `rgba(255,212,0,${0.12 + pulse * 0.12})`;
    ctx.fillRect(c.x - 18, c.y - 18, 36, 36);
    ctx.fillStyle = "#6b4420";
    ctx.fillRect(c.x - 12, c.y - 12, 24, 24);
    ctx.strokeStyle = "#2a1a0c";
    ctx.lineWidth = 2;
    ctx.strokeRect(c.x - 12, c.y - 12, 24, 24);
    ctx.beginPath();
    ctx.moveTo(c.x - 12, c.y - 12);
    ctx.lineTo(c.x + 12, c.y + 12);
    ctx.moveTo(c.x + 12, c.y - 12);
    ctx.lineTo(c.x - 12, c.y + 12);
    ctx.stroke();
    ctx.fillStyle = COLORS.yellow;
    ctx.fillRect(c.x - 12, c.y - 3, 24, 6);
  }
  for (const it of pools.pickups.items) {
    if (it.life < 5 && Math.floor(it.life * 6) % 2 === 0) continue;
    drawPickup(it.kind, it.x, it.y + Math.sin(it.t * 4) * 2);
  }
}

function drawPickup(kind, x, y) {
  const glow = {
    ammo: COLORS.yellow, speed: COLORS.cyan, armor: COLORS.blue, medkit: COLORS.neon,
    spray: "#ff8a00", ring: COLORS.magenta, gear: COLORS.yellow,
  }[kind];
  ctx.fillStyle = glow;
  ctx.globalAlpha = 0.22;
  ctx.beginPath();
  ctx.arc(x, y, 14, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 2;
  switch (kind) {
    case "ammo":
      ctx.fillStyle = "#3b3b1a";
      ctx.fillRect(x - 8, y - 6, 16, 12);
      ctx.fillStyle = COLORS.yellow;
      for (let i = -5; i <= 5; i += 5) ctx.fillRect(x + i - 1.5, y - 4, 3, 8);
      break;
    case "speed":
      ctx.fillStyle = COLORS.cyan;
      ctx.beginPath();
      ctx.moveTo(x + 2, y - 9); ctx.lineTo(x - 5, y + 1); ctx.lineTo(x, y + 1);
      ctx.lineTo(x - 2, y + 9); ctx.lineTo(x + 5, y - 1); ctx.lineTo(x, y - 1);
      ctx.closePath();
      ctx.fill();
      break;
    case "armor":
      ctx.fillStyle = COLORS.blue;
      ctx.beginPath();
      ctx.moveTo(x - 8, y - 7); ctx.lineTo(x + 8, y - 7); ctx.lineTo(x + 7, y + 2);
      ctx.lineTo(x, y + 9); ctx.lineTo(x - 7, y + 2);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#c8dcff";
      ctx.stroke();
      break;
    case "medkit":
      ctx.fillStyle = COLORS.white;
      ctx.fillRect(x - 8, y - 7, 16, 14);
      ctx.fillStyle = COLORS.red;
      ctx.fillRect(x - 2, y - 5, 4, 10);
      ctx.fillRect(x - 5, y - 2, 10, 4);
      break;
    case "spray":
    case "ring":
      ctx.fillStyle = "#111";
      ctx.fillRect(x - 10, y - 7, 20, 14);
      ctx.strokeStyle = glow;
      ctx.strokeRect(x - 10, y - 7, 20, 14);
      ctx.fillStyle = glow;
      ctx.font = "bold 10px monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(kind === "spray" ? "SPR" : "360", x, y + 1);
      break;
    case "gear":
      drawGear(x, y, 8, COLORS.yellow);
      break;
  }
}

function drawGear(x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const rr = i % 2 === 0 ? r : r * 0.72;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#17171c";
  ctx.beginPath();
  ctx.arc(x, y, r * 0.3, 0, Math.PI * 2);
  ctx.fill();
}

const ZOMBIE_LOOK = {
  walker: { body: "#5d7a3a", dark: "#2e3d1c", arm: "#4a6230" },
  sprinter: { body: "#9a3f2c", dark: "#4a1a10", arm: "#7a2e20" },
  brute: { body: "#4f5e2a", dark: "#1f2610", arm: "#3e4a20" },
};

function drawZombies() {
  for (const z of pools.zombies.items) {
    const look = ZOMBIE_LOOK[z.kind];
    const fade = Math.min(1, z.born / 0.4);
    ctx.globalAlpha = fade;
    const c = Math.cos(z.ang);
    const sn = Math.sin(z.ang);
    // Shadow.
    ctx.fillStyle = "rgba(0,0,0,0.4)";
    ctx.beginPath();
    ctx.arc(z.x + 3, z.y + 4, z.r, 0, Math.PI * 2);
    ctx.fill();
    // Arms reaching toward where it walks.
    const sway = Math.sin(z.wob + z.born * 8) * 2;
    ctx.strokeStyle = look.arm;
    ctx.lineWidth = z.r * 0.45;
    ctx.lineCap = "round";
    for (const side of [-1, 1]) {
      const bx = z.x + -sn * side * z.r * 0.7;
      const by = z.y + c * side * z.r * 0.7;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + c * (z.r * 1.1 + sway * side), by + sn * (z.r * 1.1 + sway * side));
      ctx.stroke();
    }
    ctx.fillStyle = z.flash > 0 ? COLORS.white : look.body;
    ctx.beginPath();
    ctx.arc(z.x, z.y, z.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = look.dark;
    ctx.lineWidth = 2;
    ctx.stroke();
    // Glowing eyes.
    ctx.fillStyle = z.kind === "sprinter" ? COLORS.yellow : COLORS.red;
    for (const side of [-1, 1]) {
      ctx.fillRect(z.x + c * z.r * 0.45 - sn * side * z.r * 0.35 - 1.5, z.y + sn * z.r * 0.45 + c * side * z.r * 0.35 - 1.5, 3, 3);
    }
    if (z.kind === "brute" && z.hp < z.maxHp) {
      ctx.fillStyle = "#000";
      ctx.fillRect(z.x - 18, z.y - z.r - 10, 36, 4);
      ctx.fillStyle = COLORS.red;
      ctx.fillRect(z.x - 18, z.y - z.r - 10, 36 * Math.max(0, z.hp / z.maxHp), 4);
    }
  }
  ctx.globalAlpha = 1;
}

function drawPlayer() {
  const p = s.p;
  const c = Math.cos(p.aim);
  const sn = Math.sin(p.aim);
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.beginPath();
  ctx.arc(p.x + 3, p.y + 4, p.r, 0, Math.PI * 2);
  ctx.fill();
  // Muzzle flash, lighting the street around the gun.
  if (s.muzzle > 0) {
    const mx = p.x + c * 22;
    const my = p.y + sn * 22;
    ctx.fillStyle = "rgba(255,200,80,0.18)";
    ctx.beginPath();
    ctx.arc(mx, my, 40, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#fff6c0";
    ctx.beginPath();
    ctx.moveTo(mx + c * 12, my + sn * 12);
    ctx.lineTo(mx - sn * 6, my + c * 6);
    ctx.lineTo(mx + sn * 6, my - c * 6);
    ctx.closePath();
    ctx.fill();
  }
  // Gun.
  ctx.strokeStyle = "#9a9a9a";
  ctx.lineWidth = 5;
  ctx.lineCap = "butt";
  ctx.beginPath();
  ctx.moveTo(p.x + c * 4, p.y + sn * 4);
  ctx.lineTo(p.x + c * 20, p.y + sn * 20);
  ctx.stroke();
  // Body: a green jacket, with a blue ring while armored.
  if (p.armor > 0) {
    ctx.strokeStyle = COLORS.blue;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r + 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = p.flash > 0 ? COLORS.red : "#2f6b3a";
  ctx.beginPath();
  ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = COLORS.neon;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = "#d9b38c";
  ctx.beginPath();
  ctx.arc(p.x + c * 2, p.y + sn * 2, p.r * 0.5, 0, Math.PI * 2);
  ctx.fill();
}

function drawBullets() {
  ctx.lineCap = "round";
  for (const b of pools.bullets.items) {
    ctx.strokeStyle = b.color;
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(b.x - b.vx * 0.03, b.y - b.vy * 0.03);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(b.x - b.vx * 0.015, b.y - b.vy * 0.015);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
}

function drawParticles() {
  for (const q of pools.particles.items) {
    ctx.globalAlpha = Math.max(0, q.life / q.max);
    ctx.fillStyle = q.color;
    ctx.fillRect(q.x - q.size / 2, q.y - q.size / 2, q.size, q.size);
  }
  ctx.globalAlpha = 1;
}

function drawNumbers() {
  ctx.font = "bold 20px monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const n of pools.numbers.items) {
    ctx.globalAlpha = Math.min(1, n.life / 0.4);
    ctx.fillStyle = "#000";
    ctx.fillText(n.text, n.x + 2, n.y + 2);
    ctx.fillStyle = n.color;
    ctx.fillText(n.text, n.x, n.y);
  }
  ctx.globalAlpha = 1;
}

// ── HUD ────────────────────────────────────────────────────────────────────────

function bar(x, y, w, h, frac, color, label, value) {
  ctx.fillStyle = "#000";
  ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
  ctx.fillStyle = "#26262b";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, Math.round(w * clamp(frac, 0, 1)), h);
  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.fillRect(x, y, Math.round(w * clamp(frac, 0, 1)), 1);
  ctx.fillStyle = COLORS.white;
  ctx.textAlign = "left";
  ctx.fillText(label, x - 22, y + h / 2 + 1);
  if (value) {
    ctx.textAlign = "right";
    ctx.fillText(value, x + w - 2, y + h / 2 + 1);
  }
}

function drawHud() {
  const p = s.p;
  const x = 10;
  const y = 10;
  ctx.fillStyle = "rgba(5,5,8,0.72)";
  ctx.fillRect(x, y, 182, 92);
  ctx.strokeStyle = COLORS.neonDim;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, 182, 92);
  ctx.fillStyle = COLORS.red;
  ctx.fillRect(x, y, 3, 92);
  ctx.font = "bold 9px monospace";
  ctx.textBaseline = "middle";
  const bx = x + 30;
  const bw = 142;
  bar(bx, y + 8, bw, 8, p.hp / p.maxHp, COLORS.red, "HP", `${Math.ceil(Math.max(0, p.hp))}`);
  if (p.armor > 0) {
    ctx.fillStyle = COLORS.blue;
    ctx.fillRect(bx, y + 14, Math.round(bw * (p.armor / 100)), 2);
  }
  bar(bx, y + 22, bw, 6, p.stam / p.maxStam, "#c8f54d", "ST", "");
  bar(bx, y + 34, bw, 8, s.xp / s.xpNeed, COLORS.neon, "LV" + s.level, `${s.xp}/${s.xpNeed}`);
  // Weapon and ammo.
  ctx.textAlign = "left";
  let weapon = "PISTOL";
  let wColor = COLORS.white;
  if (s.spray > 0) {
    weapon = `SPRAY ${s.spray.toFixed(1)}s`;
    wColor = "#ff8a00";
  }
  ctx.fillStyle = wColor;
  ctx.fillText(weapon, x + 8, y + 55);
  const empty = s.ammo === 0 && !cheat;
  ctx.fillStyle = cheat
    ? COLORS.magenta
    : empty && Math.floor(s.time * 4) % 2 === 0 ? COLORS.red : COLORS.yellow;
  ctx.textAlign = "right";
  const ammoText = cheat ? "AMMO INF 3x" : empty ? "NO AMMO" : `AMMO ${String(s.ammo).padStart(3, "0")}`;
  ctx.fillText(ammoText, x + 174, y + 55);
  ctx.textAlign = "left";
  const effects = [];
  if (s.ring > 0) effects.push(`360 ${s.ring.toFixed(0)}s`);
  if (p.speedBuff > 0) effects.push(`SPD ${p.speedBuff.toFixed(0)}s`);
  if (p.armor > 0) effects.push(`ARM ${Math.ceil(p.armor)}`);
  ctx.fillStyle = COLORS.cyan;
  ctx.fillText(effects.join("  "), x + 8, y + 68);
  // Kill counter and gears.
  ctx.fillStyle = COLORS.red;
  ctx.fillText(`KILLS ${String(s.kills).padStart(4, "0")}`, x + 8, y + 82);
  ctx.fillStyle = COLORS.yellow;
  ctx.textAlign = "right";
  ctx.fillText(`GEARS ${s.gears}`, x + 174, y + 82);
  // Controls hint.
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(244,244,232,0.45)";
  ctx.fillText("WASD/ARROWS MOVE  SHIFT SPRINT  Q QUIT", 10, R - 12);
}

function drawToggles() {
  ctx.font = "bold 9px monospace";
  ctx.textBaseline = "middle";
  const items = [
    [`[M] SOUND ${muted ? "OFF" : "ON"}`, toggleMute],
    [`[C] CRT ${crt ? "ON" : "OFF"}`, toggleCrt],
  ];
  let x = R - 10;
  for (const [label, action] of items) {
    const w = ctx.measureText(label).width + 12;
    x -= w;
    const y = R - 22;
    ctx.fillStyle = "rgba(5,5,8,0.75)";
    ctx.fillRect(x, y, w, 16);
    ctx.strokeStyle = COLORS.neonDim;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, 15);
    ctx.fillStyle = COLORS.neon;
    ctx.textAlign = "center";
    ctx.fillText(label, x + w / 2, y + 8.5);
    buttons.push({ x, y, w, h: 16, action });
    x -= 6;
  }
}

function drawBanner() {
  const b = s.banner;
  const a = Math.min(1, b.life / 0.4, (2.2 - b.life) / 0.15);
  ctx.globalAlpha = a;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "rgba(0,0,0,0.6)";
  ctx.fillRect(0, R * 0.32 - 22, R, 44);
  ctx.font = "bold 22px monospace";
  ctx.fillStyle = "#000";
  ctx.fillText(b.text, R / 2 + 2, R * 0.32 - 6 + 2);
  ctx.fillStyle = COLORS.neon;
  ctx.fillText(b.text, R / 2, R * 0.32 - 6);
  ctx.font = "bold 10px monospace";
  ctx.fillStyle = COLORS.yellow;
  ctx.fillText(b.sub, R / 2, R * 0.32 + 12);
  ctx.globalAlpha = 1;
}

function drawGameOver() {
  const a = Math.min(1, s.overT / 0.4);
  ctx.globalAlpha = a;
  ctx.fillStyle = "rgba(4,4,6,0.82)";
  ctx.fillRect(0, 0, R, R);
  const titles = {
    dead: ["YOU DIED", COLORS.red, "THE HORDE GOT YOU"],
    win: ["YOU MADE IT OUT", COLORS.neon, `LEVEL ${WIN_LEVEL} REACHED`],
    map: ["THE MAP CHANGED", COLORS.yellow, "EDITING THE DRAWING ENDS THE RUN"],
  };
  const [title, color, sub] = titles[s.reason] || titles.dead;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  // Hazard stripes behind the title.
  ctx.fillStyle = COLORS.yellow;
  for (let x = -20; x < R + 20; x += 20) {
    ctx.beginPath();
    ctx.moveTo(x, 116); ctx.lineTo(x + 10, 116); ctx.lineTo(x + 2, 124); ctx.lineTo(x - 8, 124);
    ctx.closePath();
    ctx.fill();
  }
  ctx.font = "bold 34px monospace";
  ctx.fillStyle = "#000";
  ctx.fillText(title, R / 2 + 3, 152 + 3);
  ctx.fillStyle = color;
  ctx.fillText(title, R / 2, 152);
  ctx.font = "bold 11px monospace";
  ctx.fillStyle = COLORS.white;
  ctx.fillText(sub, R / 2, 182);
  const mins = Math.floor(s.time / 60);
  const secs = Math.floor(s.time % 60);
  const stats = [
    ["ZOMBIES KILLED", String(s.kills)],
    ["GEARS COLLECTED", String(s.gears)],
    ["TIME SURVIVED", `${mins}:${String(secs).padStart(2, "0")}`],
    ["LEVEL REACHED", String(s.level)],
  ];
  ctx.font = "bold 12px monospace";
  stats.forEach(([k, v], i) => {
    const y = 222 + i * 22;
    ctx.textAlign = "left";
    ctx.fillStyle = "rgba(244,244,232,0.7)";
    ctx.fillText(k, R / 2 - 120, y);
    ctx.textAlign = "right";
    ctx.fillStyle = COLORS.neon;
    ctx.fillText(v, R / 2 + 120, y);
    ctx.fillStyle = "rgba(57,255,20,0.15)";
    ctx.fillRect(R / 2 - 120, y + 9, 240, 1);
  });
  const btns = [
    ["[R] RESTART", COLORS.neon, () => restart()],
    ["[Q] QUIT", COLORS.red, () => quit()],
  ];
  btns.forEach(([label, c, action], i) => {
    const w = 120;
    const h = 28;
    const x = R / 2 - w - 8 + i * (w + 16);
    const y = 330;
    ctx.fillStyle = "#0b0b0f";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = c;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
    ctx.fillStyle = c;
    ctx.font = "bold 12px monospace";
    ctx.textAlign = "center";
    ctx.fillText(label, x + w / 2, y + h / 2 + 1);
    buttons.push({ x, y, w, h, action });
  });
  ctx.globalAlpha = 1;
}

// ── Input ──────────────────────────────────────────────────────────────────────

const GAME_KEYS = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "ShiftLeft", "ShiftRight",
]);

function typingElsewhere(e) {
  // Keys typed into the code editor or a form control belong to it.
  const t = e.target;
  return t && t.closest && t.closest(".cm-editor, input, select, textarea, button");
}

function onKeyDown(e) {
  if (!running || !s || typingElsewhere(e)) return;
  ensureAudio();
  trackCheat(e);
  if (GAME_KEYS.has(e.code)) {
    e.preventDefault();
    if (s.phase === "playing") keys.add(e.code);
    return;
  }
  if (e.repeat) return;
  switch (e.code) {
    case "KeyM":
      toggleMute();
      break;
    case "KeyC":
      toggleCrt();
      break;
    case "KeyR":
      if (s.phase === "over") restart();
      break;
    case "KeyQ":
    case "Escape":
      quit();
      break;
  }
}

function onKeyUp(e) {
  keys.delete(e.code);
}

function onClick(e) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * R;
  const y = ((e.clientY - rect.top) / rect.height) * R;
  for (const b of buttons) {
    if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
      ensureAudio();
      b.action();
      return;
    }
  }
}

function restart() {
  keys.clear();
  newRun();
  sfx.pickup();
}

function quit() {
  if (onQuit) onQuit();
}

function toggleMute() {
  muted = !muted;
  if (master) master.gain.value = muted ? 0 : MASTER_VOLUME;
}

function toggleCrt() {
  crt = !crt;
}

// ── Sound (Web Audio API) ──────────────────────────────────────────────────────

const MASTER_VOLUME = 0.32;
let audio = null;
let master = null;
let noiseBuf = null;
const lastPlayed = {};

function ensureAudio() {
  try {
    if (!audio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audio = new AC();
      master = audio.createGain();
      master.gain.value = muted ? 0 : MASTER_VOLUME;
      master.connect(audio.destination);
      noiseBuf = audio.createBuffer(1, audio.sampleRate, audio.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (audio.state === "suspended") audio.resume();
  } catch {
    audio = null;
  }
}

// Skip a sound played again within `gap` seconds, so rapid fire stays crisp.
function ready(name, gap) {
  if (!audio || muted) return false;
  const now = audio.currentTime;
  if (lastPlayed[name] !== undefined && now - lastPlayed[name] < gap) return false;
  lastPlayed[name] = now;
  return true;
}

function tone(type, f0, f1, dur, vol, delay = 0) {
  const t = audio.currentTime + delay;
  const o = audio.createOscillator();
  const g = audio.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g);
  g.connect(master);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function noise(dur, vol, freq, type = "lowpass", delay = 0) {
  const t = audio.currentTime + delay;
  const src = audio.createBufferSource();
  src.buffer = noiseBuf;
  const f = audio.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  const g = audio.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f);
  f.connect(g);
  g.connect(master);
  src.start(t, Math.random() * 0.5);
  src.stop(t + dur + 0.02);
}

const sfx = {
  shot() {
    if (!ready("shot", 0.045)) return;
    noise(0.07, 0.55, 2600, "highpass");
    tone("square", 260, 60, 0.08, 0.22);
  },
  ring() {
    if (!ready("ring", 0.2)) return;
    tone("sawtooth", 900, 200, 0.16, 0.2);
    noise(0.1, 0.3, 3000, "highpass");
  },
  hit() {
    if (!ready("hit", 0.03)) return;
    noise(0.04, 0.3, 1400, "bandpass");
  },
  ricochet() {
    if (!ready("ricochet", 0.08)) return;
    tone("triangle", 2400, 900, 0.07, 0.08);
  },
  die() {
    if (!ready("die", 0.05)) return;
    tone("sawtooth", 150, 40, 0.18, 0.25);
    noise(0.12, 0.25, 500);
  },
  boom() {
    if (!ready("boom", 0.1)) return;
    noise(0.45, 0.8, 700);
    tone("sine", 100, 28, 0.4, 0.6);
  },
  hurt() {
    if (!ready("hurt", 0.12)) return;
    tone("sawtooth", 120, 50, 0.18, 0.35);
  },
  empty() {
    if (!ready("empty", 0.2)) return;
    tone("square", 1600, 1500, 0.025, 0.15);
    tone("square", 1200, 1100, 0.025, 0.12, 0.05);
  },
  xp() {
    if (!ready("xp", 0.03)) return;
    tone("square", 1200 + Math.random() * 300, 1800, 0.04, 0.07);
  },
  pickup() {
    if (!ready("pickup", 0.05)) return;
    tone("square", 520, 1040, 0.1, 0.16);
  },
  gear() {
    if (!ready("gear", 0.05)) return;
    tone("triangle", 988, 988, 0.07, 0.25);
    tone("triangle", 1480, 1480, 0.12, 0.25, 0.07);
  },
  crate() {
    if (!ready("crate", 0.05)) return;
    noise(0.15, 0.45, 900);
    tone("square", 180, 90, 0.1, 0.15);
  },
  levelup() {
    if (!ready("levelup", 0.2)) return;
    [523, 659, 784, 1047, 1319].forEach((f, i) => tone("square", f, f, 0.1, 0.17, i * 0.07));
  },
  win() {
    if (!ready("win", 0.5)) return;
    [392, 523, 659, 784, 1047].forEach((f, i) => tone("square", f, f * 1.01, 0.22, 0.2, i * 0.13));
  },
  dead() {
    if (!ready("dead", 0.5)) return;
    [330, 262, 196, 131].forEach((f, i) => tone("sawtooth", f, f * 0.9, 0.3, 0.22, i * 0.2));
  },
};
