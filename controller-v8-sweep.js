// mr-muse v5 — hybrid anti-meta: drone + mbt + missile + scout.
// Drone spots (sensor 36) and duels enemy drones via our missile lock race;
// missile kills drones/carriers first; MBT anchors and captures; scout is AA + capture wingman.
// Anti-missile ground play: tight formation, jink while spotted, push revealed carriers.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let passGrid, fields = [], spawnField, objMeta = [], centreIdx = -1, spawnXY = [0, 0];
let centreOpensAt = 500;
const bb = new Map();
let focusId = 0, focusTick = -99;      // ground focus (mbt/scout)
let lockId = 0, lockSeenTick = -999;   // missile lock target
let enemyDroneSeenTick = -999;
let carrierSeenTick = -999, carrierPos = null;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }

function bfs(sx, sy) {
  const d = new Int32Array(W * H).fill(-1);
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0, seed = -1;
  outer: for (let r = 0; r < 8; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const x = sx + dx, y = sy + dy;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      if (passGrid[y * W + x] === 1) { seed = y * W + x; break outer; }
    }
  }
  if (seed < 0) return d;
  d[seed] = 0; q[qt++] = seed;
  while (qh < qt) {
    const c = q[qh++]; const cx = c % W, cy = (c / W) | 0; const nd = d[c] + 1;
    if (cx > 0 && d[c - 1] < 0 && passGrid[c - 1]) { d[c - 1] = nd; q[qt++] = c - 1; }
    if (cx < W - 1 && d[c + 1] < 0 && passGrid[c + 1]) { d[c + 1] = nd; q[qt++] = c + 1; }
    if (cy > 0 && d[c - W] < 0 && passGrid[c - W]) { d[c - W] = nd; q[qt++] = c - W; }
    if (cy < H - 1 && d[c + W] < 0 && passGrid[c + W]) { d[c + W] = nd; q[qt++] = c + W; }
  }
  return d;
}
function fieldGoal(field, x, y) {
  const [tx, ty] = tileOf(x, y);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return null;
  let bestD = field[ty * W + tx];
  if (bestD < 0) return null;
  let bx = tx, by = ty;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    const nd = field[ny * W + nx];
    if (nd >= 0 && nd < bestD) { bestD = nd; bx = nx; by = ny; }
  }
  return [bx * FP + FP / 2, by * FP + FP / 2, bestD];
}
function steerTo(order, u, gx, gy, spec, sf) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  const ad = Math.abs(d);
  order.throttle = Math.round(FP * sf * (ad > 900 ? 0.25 : ad > 450 ? 0.6 : 1));
  if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = FP; }
}
function laneClear(u, tx, ty, units) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return true;
  for (const f of units) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.98) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.95) return false;
  }
  return true;
}
function predict(c, ticks) {
  const rad = (c.heading / FULL) * 2 * Math.PI;
  return [c.x + Math.cos(rad) * c.speed * ticks, c.y + Math.sin(rad) * c.speed * ticks];
}
const LOCK_PRIO = { drone: 0, missile: 1, artillery: 2, mbt: 3, apc: 4, engineer: 5, scout: 6 };
const THREAT = { mbt: 1.0, missile: 0.95, artillery: 0.85, apc: 0.55, engineer: 0.45, scout: 0.35, drone: 0.5 };

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["drone", "mbt", "missile", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    centreOpensAt = (rules.objectives && rules.objectives.centreOpensAt) || 500;
    passGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    let bestCentreD = Infinity;
    objMeta = (h.objectives || []).map((o, i) => {
      const [tx, ty] = tileOf(o.x, o.y);
      const dd = Math.hypot(tx - W / 2, ty - H / 2);
      if (dd < bestCentreD) { bestCentreD = dd; centreIdx = i; }
      return { x: o.x, y: o.y, tx, ty };
    });
    fields = objMeta.map(o => bfs(o.tx, o.ty));
    const sp = map.spawns[side];
    spawnXY = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    spawnField = bfs(sp[0], sp[1]);
    bb.clear(); focusId = 0; lockId = 0; enemyDroneSeenTick = -999; carrierSeenTick = -999; carrierPos = null;
  },

  tick(o) {
    const units = o.units;
    const contacts = o.contacts || [];
    const objectives = o.objectives || [];
    const orders = [];
    const mbt = units.find(u => u.alive && u.kind === "mbt") || null;
    const myDrone = units.find(u => u.alive && u.kind === "drone") || null;

    for (const c of contacts) {
      if (c.kind === "drone") enemyDroneSeenTick = o.tick;
      if (c.kind === "missile") { carrierSeenTick = o.tick; carrierPos = [c.x, c.y]; }
    }
    const droneThreat = o.tick - enemyDroneSeenTick < 120;

    // missile lock target: sticky, priority drone > missile > ...
    const curLock = contacts.find(c => c.id === lockId);
    if (curLock) lockSeenTick = o.tick;
    if (!curLock || o.tick - lockSeenTick > 45) {
      let best = null, bs = 1e9;
      for (const c of contacts) {
        const s = (LOCK_PRIO[c.kind] ?? 9) * 10 + (c.hpFrac / FP) * 2;
        if (s < bs) { bs = s; best = c; }
      }
      if (best) { lockId = best.id; lockSeenTick = o.tick; }
    }
    const lockTgt = contacts.find(c => c.id === lockId) || null;

    // ground focus
    if (o.tick - focusTick >= 5) {
      focusTick = o.tick;
      let best = null, bestScore = -Infinity;
      for (const c of contacts) {
        if (c.kind === "drone") continue;
        const hpFrac = c.hpFrac / FP;
        let nearest = Infinity;
        for (const u of units) if (u.alive && u.kind !== "drone") { const d = dist(u.x, u.y, c.x, c.y); if (d < nearest) nearest = d; }
        let s = (1 - hpFrac) * 2.6 + (THREAT[c.kind] ?? 0.4) * 1.1 - nearest / FP / 60;
        if (c.id === focusId) s += 0.35;
        if (s > bestScore) { bestScore = s; best = c; }
      }
      focusId = best ? best.id : 0;
    }
    const focus = contacts.find(c => c.id === focusId) || null;
    const scoreDiff = o.score[side] - o.score[1 - side];
    const lateGame = o.tick > 4200;

    for (const u of units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      let b = bb.get(u.id);
      if (!b) { b = { mode: "advance", objIdx: -1, lastHp: u.hp, hpTick: o.tick, hpDrop: 0, jinkDir: 1, jinkTick: 0 }; bb.set(u.id, b); }
      if (o.tick - b.hpTick >= 20) { b.hpDrop = b.lastHp - u.hp; b.lastHp = u.hp; b.hpTick = o.tick; }
      const hpFrac = u.hp / u.maxHp;
      let near = null, nearD = Infinity;
      for (const c of contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }
      let nearGround = null, nearGroundD = Infinity;
      for (const c of contacts) if (c.kind !== "drone") { const d = dist(u.x, u.y, c.x, c.y); if (d < nearGroundD) { nearGroundD = d; nearGround = c; } }

      // objective assignment for ground units
      if (u.kind !== "drone" && (b.objIdx < 0 || (o.tick + u.id * 3) % 20 === 0)) {
        let bestI = -1, bestS = -Infinity;
        for (let i = 0; i < objectives.length; i++) {
          const ob = objectives[i];
          const dTiles = dist(u.x, u.y, ob.x, ob.y) / FP;
          let s = ob.weight * (ob.owner === side ? 0.75 : 1.35) / (1 + dTiles / 14);
          if (i === centreIdx) s *= o.tick < centreOpensAt ? (u.kind === "mbt" ? 1.15 : u.kind === "missile" ? 1.0 : 0.4) : 1.7;
          if (u.kind === "scout" && i !== centreIdx) s *= 1.3;
          if (s > bestS) { bestS = s; bestI = i; }
        }
        b.objIdx = bestI;
      }
      const obj = b.objIdx >= 0 ? objectives[b.objIdx] : null;

      // dodge incoming
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 25 && dist(u.x, u.y, inc.x, inc.y) < FP * 3.2) {
          const away = angleTo(inc.x, inc.y, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI;
          steerTo(order, u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, spec, 1);
          dodging = true; break;
        }
      }

      if (!dodging && o.canMove) {
        if (u.kind === "drone") {
          // shadow nearest enemy drone at sensor edge (keep it lit); else orbit centroid
          let cx = map.width * FP / 2, cy = map.height * FP / 2;
          let eDrone = null, eDroneD = Infinity;
          for (const c of contacts) if (c.kind === "drone") { const d = dist(u.x, u.y, c.x, c.y); if (d < eDroneD) { eDroneD = d; eDrone = c; } }
          if (eDrone) { cx = eDrone.x; cy = eDrone.y; }
          else if (contacts.length) { cx = 0; cy = 0; for (const c of contacts) { cx += c.x; cy += c.y; } cx /= contacts.length; cy /= contacts.length; }
          else if (carrierPos) { cx = carrierPos[0]; cy = carrierPos[1]; }
          else {
            // search sweep: advance toward enemy-side objectives to find their drones first
            const es = map.spawns[1 - side];
            const ex = es[0] * FP + FP / 2, ey = es[1] * FP + FP / 2;
            const phase = Math.min(1, o.tick / 700);
            cx = (map.width * FP / 2) * (1 - phase * 0.55) + ex * phase * 0.55;
            cy = (map.height * FP / 2) * (1 - phase * 0.55) + ey * phase * 0.55;
          }
          let aa = null, aaD = Infinity;
          for (const c of contacts) if (c.kind === "scout" || c.kind === "apc") { const d = dist(u.x, u.y, c.x, c.y); if (d < aaD) { aaD = d; aa = c; } }
          if (o.tick - b.jinkTick > 16) { b.jinkDir = -b.jinkDir; b.jinkTick = o.tick; }
          if (aa && aaD < FP * 23) {
            const away = angleTo(aa.x, aa.y, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI;
            steerTo(order, u, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, spec, 1);
          } else {
            const d = dist(u.x, u.y, cx, cy);
            if (d > FP * 34) steerTo(order, u, cx, cy, spec, 1);
            else if (d < FP * 30) { const away = angleTo(cx, cy, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI; steerTo(order, u, u.x + Math.cos(rad) * FP * 7, u.y + Math.sin(rad) * FP * 7, spec, 1); }
            else {
              const tang = angleTo(cx, cy, u.x, u.y) + 1024 * b.jinkDir; const rad = (tang / FULL) * 2 * Math.PI;
              steerTo(order, u, u.x + Math.cos(rad) * FP * 7, u.y + Math.sin(rad) * FP * 7, spec, 1);
            }
          }
          if (hpFrac < 0.35) { // preserve the eye: fall back toward spawn side
            steerTo(order, u, spawnXY[0], spawnXY[1], spec, 1);
          }
        } else if (u.kind === "missile") {
          const gun = spec.gun;
          if (u.ammo === 0) {
            const g = fieldGoal(spawnField, u.x, u.y);
            if (g) steerTo(order, u, g[0], g[1], spec, 1);
            if (dist(u.x, u.y, spawnXY[0], spawnXY[1]) < FP * 2.6) { order.throttle = 0; order.steer = 0; }
          } else if (lockTgt) {
            const d = dist(u.x, u.y, lockTgt.x, lockTgt.y);
            let threat = null, thD = Infinity;
            for (const c of contacts) if (c.kind === "mbt" || c.kind === "scout" || c.kind === "apc") { const dd = dist(u.x, u.y, c.x, c.y); if (dd < thD) { thD = dd; threat = c; } }
            if (threat && thD < FP * 27) {
              const away = angleTo(threat.x, threat.y, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI;
              steerTo(order, u, u.x + Math.cos(rad) * FP * 7, u.y + Math.sin(rad) * FP * 7, spec, 1);
            } else if (d < FP * 26) {
              const away = angleTo(lockTgt.x, lockTgt.y, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI;
              steerTo(order, u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, spec, 1);
            } else if (d > FP * 33) steerTo(order, u, lockTgt.x, lockTgt.y, spec, 1);
            else { order.throttle = 0; const dAng = angDiff(u.heading, angleTo(u.x, u.y, lockTgt.x, lockTgt.y)); order.steer = Math.max(-FP, Math.min(FP, Math.round((dAng / spec.turnRate) * FP))); }
          } else if (obj) {
            const mbtU = units.find(x => x.alive && x.kind === "mbt");
            if (mbtU && dist(u.x, u.y, mbtU.x, mbtU.y) > FP * 14) {
              steerTo(order, u, mbtU.x, mbtU.y, spec, 1);
            } else {
              const g = fields[b.objIdx] ? fieldGoal(fields[b.objIdx], u.x, u.y) : null;
              if (g) steerTo(order, u, g[0], g[1], spec, 0.9);
            }
          }
          // weapons
          if (lockTgt && u.ammo > 0) {
            const d = dist(u.x, u.y, lockTgt.x, lockTgt.y);
            order.target = lockTgt.id;
            if (u.lockTarget === lockTgt.id && u.lockTicks >= spec.gun.lockTicks && u.reload === 0 && d >= spec.gun.minRange && d <= spec.gun.maxRange) order.fire = true;
          }
        } else {
          // MBT / scout ground play
          const gun = spec.gun;
          if (u.kind === "mbt" && u.ammo >= 0 && u.ammo <= 2) b.mode = "resupply";
          if (b.mode === "resupply" && u.ammo >= 14) b.mode = "advance";
          if (b.mode !== "resupply") {
            if (hpFrac < 0.22 && !(lateGame && scoreDiff < 0)) b.mode = "retreat";
            else if (b.mode === "retreat" && hpFrac > 0.35) b.mode = "advance";
            else if (b.mode !== "retreat") b.mode = nearGround && nearGroundD < FP * 36 ? "engage" : "advance";
          }
          if (b.mode === "resupply" || b.mode === "retreat") {
            const g = fieldGoal(spawnField, u.x, u.y);
            if (g) steerTo(order, u, g[0], g[1], spec, 1);
            if (b.mode === "resupply" && dist(u.x, u.y, spawnXY[0], spawnXY[1]) < FP * 2.6) { order.throttle = 0; order.steer = 0; }
          } else if (b.mode === "engage" && nearGround) {
            const tgt = focus || nearGround;
            const d = dist(u.x, u.y, tgt.x, tgt.y);
            let lo = FP * 12, hi = FP * 17;
            if (u.kind === "mbt") { lo = FP * 13; hi = FP * 26; }
            const ready = u.reload <= 3 && d <= gun.maxRange;
            if (ready && u.kind === "mbt") {
              order.throttle = 0;
              const dAng = angDiff(u.heading, angleTo(u.x, u.y, tgt.x, tgt.y));
              order.steer = Math.max(-FP, Math.min(FP, Math.round((dAng / spec.turnRate) * FP)));
            } else if (d < lo) {
              if (u.kind === "mbt" && hpFrac > 0.45) {
                order.throttle = 0;
                const dAng = angDiff(u.heading, angleTo(u.x, u.y, tgt.x, tgt.y));
                order.steer = Math.max(-FP, Math.min(FP, Math.round((dAng / spec.turnRate) * FP)));
              } else {
                const away = angleTo(tgt.x, tgt.y, u.x, u.y); const rad = (away / FULL) * 2 * Math.PI;
                steerTo(order, u, u.x + Math.cos(rad) * FP * 5, u.y + Math.sin(rad) * FP * 5, spec, 0.95);
              }
            } else if (d > hi) steerTo(order, u, tgt.x, tgt.y, spec, 1);
            else {
              const dAng = angDiff(u.heading, angleTo(u.x, u.y, tgt.x, tgt.y));
              order.steer = Math.max(-FP, Math.min(FP, Math.round((dAng / spec.turnRate) * FP)));
              order.throttle = 0;
            }
          } else if (obj) {
            let droneCharge = null;
            if (u.kind === "scout") {
              let bd = null, bdD = Infinity;
              for (const c of contacts) if (c.kind === "drone") { const d = dist(u.x, u.y, c.x, c.y); if (d < bdD) { bdD = d; bd = c; } }
              if (bd && bdD < FP * 24 && hpFrac > 0.5) droneCharge = bd;
            }
            if (droneCharge) {
              steerTo(order, u, droneCharge.x, droneCharge.y, spec, 1);
            } else {
            // formation advance: scout stays within support of MBT while drones threaten
            let goalField = fields[b.objIdx];
            let gx = obj.x, gy = obj.y;
            const g = goalField ? fieldGoal(goalField, u.x, u.y) : null;
            if (g) { gx = g[0]; gy = g[1]; }
            if (u.kind === "scout" && mbt && droneThreat) {
              const dMbt = dist(u.x, u.y, mbt.x, mbt.y);
              const dObjScout = dist(u.x, u.y, obj.x, obj.y);
              const dObjMbt = dist(mbt.x, mbt.y, obj.x, obj.y);
              if (dMbt > FP * 13 && dObjScout < dObjMbt - FP * 6) { gx = mbt.x; gy = mbt.y; }
            }
            const dObj = dist(u.x, u.y, obj.x, obj.y);
            if (dObj <= obj.radius && (obj.owner !== side || u.kind === "scout")) {
              const enemySpawn = map.spawns[1 - side];
              const dAng = angDiff(u.heading, angleTo(u.x, u.y, enemySpawn[0] * FP, enemySpawn[1] * FP));
              order.steer = Math.max(-FP, Math.min(FP, Math.round((dAng / spec.turnRate) * FP)));
              order.throttle = 0;
              // jink while holding under drone threat (break lock visibility rhythm)
              if (droneThreat && o.tick % 44 < 8) order.throttle = FP;
            } else {
              steerTo(order, u, gx, gy, spec, 1);
              if (droneThreat && o.tick % 40 < 6) { // periodic heading jink while spotted
                order.steer = Math.max(-FP, Math.min(FP, (order.steer || 0) + (b.jinkDir * FP / 2 | 0)));
              }
            }
            }
          }
          // weapons: scout hunts drones (AA) when supported; MBT shoots ground focus
          let tgt = null;
          if (u.kind === "scout") {
            let bd = null, bdD = Infinity;
            for (const c of contacts) if (c.kind === "drone") { const d = dist(u.x, u.y, c.x, c.y); if (d < bdD) { bdD = d; bd = c; } }
            const supported = mbt && dist(u.x, u.y, mbt.x, mbt.y) < FP * 24;
            if (bd && bdD <= gun.maxRange && (supported || bdD < FP * 13)) tgt = bd;
            else tgt = focus || nearGround;
          } else {
            tgt = focus || nearGround;
          }
          if (tgt && b.mode !== "resupply") {
            const d = dist(u.x, u.y, tgt.x, tgt.y);
            if (d <= gun.maxRange) {
              const shellTicks = gun.shellSpeed ? d / gun.shellSpeed : 0;
              const [px, py] = predict(tgt, Math.min(shellTicks, 30));
              order.aimAt = [Math.round(px), Math.round(py)];
              const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= (gun.aimTolerance || 64);
              const steady = Math.abs(u.speed) < spec.maxSpeed * 0.35 || d < FP * 9;
              if (u.reload === 0 && aimed && laneClear(u, tgt.x, tgt.y, units) && (steady || u.kind === "scout")) order.fire = true;
            }
          }
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
