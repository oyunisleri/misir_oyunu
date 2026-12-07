const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static(require('path').join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---- Ayarlar ----
const W = 800, H = 600;
const TPS = 30;                    // saniyede 30 tik
const SPEED = 4;                   // oyuncu hızı (piksel/tik)
const BOOST = 1.6;                 // hız rozeti çarpanı
const DASH_MULT = 2;               // "Hız Patlaması" gücünün çarpanı
const PLAYER_R = 16;               // oyuncu yarıçapı
const BULLET_R = 8;                // yağ tanesi yarıçapı
const GRAVE_R = 18;
const GRAVE_PICKUP_DELAY = TPS;
const PU_R = 16;                   // rozet yarıçapı
const START_LIVES = 2;
const BOT_SPEED = SPEED * 0.7;
const BOT_REACTION_TICKS = 18;
const MAX_LIVES = 3;
const LEVEL_TICKS = 60 * TPS;
const SALT_START = LEVEL_TICKS;
const MIXED_START = 2 * LEVEL_TICKS;
const ROUND_END = 3 * LEVEL_TICKS;
const ATTACKS = [
  { ring: 8, aimed: 1, rain: 4, ringSpeed: 3, aimSpeed: 5 },
  { ring: 9, aimed: 2, rain: 5, ringSpeed: 3, aimSpeed: 5 }
];
const GUST_R = 145;
const INVULN_TICKS = 45;           // vurulunca 1,5 sn dokunulmazlık
const OVER_TICKS = 150;            // tur bitince 5 sn bekle
const JOIN_WINDOW = 300;           // tur başladıktan sonra 10 sn içinde katılınabilir
const POWERUP_EVERY = 10 * TPS;    // 10 saniyede bir rozet çıkar
const POWERUP_TTL = 9 * TPS;       // rozet 9 sn içinde alınmazsa kaybolur
const EFFECT_TICKS = 10 * TPS;     // kalkan / hız rozeti 10 sn sürer
const POWERUP_TYPES = ['shield', 'speed', 'heart'];

// ---- Özel güçler (karakter numarasına göre) ----
const POWERS = ['dash', 'shield', 'eat', 'fling', 'blink', 'slow', 'gust', 'heal'];
const ABILITY_USES = 3;            // tur başına 3 kullanım hakkı
const ABILITY_GAP = 15;            // iki kullanım arası en az 0,5 sn
const DASH_TICKS = 5 * TPS;        // Klasik: 5 sn 2 kat hız
const SHIELD_TICKS = 5 * TPS;      // Patlamış: 5 sn kalkan
const EAT_TICKS = 4 * TPS;         // Karamelli: 4 sn yağ yeme
const EAT_R = 90;                  //   yeme yarıçapı
const EAT_PER_LIFE = 3;            //   kaç yağ = 1 can
const FLING_R = 220;               // Tuzlu: yağları toplama yarıçapı
const FLING_SPEED = 7;             //   fırlatılan yağın hızı
const BLINK_DIST = 200;            // Acılı: ışınlanma mesafesi
const SLOW_TICKS = 4 * TPS;        // Çikolata: yağlar 4 sn yavaşlar
const SLOW_FACTOR = 0.4;           //   yavaşlama oranı

// ---- Oyun durumu ----
let nextId = 1;
const players = {};         // id -> oyuncu
let bullets = [];           // yağ taneleri {x,y,vx,vy,owner}
let graves = [];
let powerup = null;         // ekrandaki rozet (aynı anda en fazla 1)
let slow = 0;               // yavaş çekim süresi (tik)
let boss = { x: W / 2, y: 50 };
let phase = 'waiting';      // 'waiting' | 'playing' | 'over'
let level = 1;
let winnerId = null;
let completed = false;
let overTimer = 0;
let tick = 0;               // turun kaçıncı tiki
const patterns = [0, 0];

function rnd(a, b) { return a + Math.random() * (b - a); }
function list() { return Object.values(players); }
function inRoundPlayers() { return list().filter((p) => p.inRound); }
function alivePlayers() { return inRoundPlayers().filter((p) => p.alive); }

function resetPlayerForRound(p) {
  p.inRound = true;
  p.alive = true;
  p.lives = p.bot ? 1 : START_LIVES;
  p.inv = 0; p.shield = 0; p.boost = 0;
  p.dash = 0; p.eat = 0; p.eaten = 0; p.pulse = 0; p.cd = 0;
  p.uses = ABILITY_USES;
  p.x = rnd(60, W - 60);
  p.y = rnd(250, H - 60);
  p.dx = 0; p.dy = 0;
  p.powerPulse = null;
}

function resetRoundState() {
  overTimer = 0;
  level = 1;
  winnerId = null;
  completed = false;
  tick = 0;
  patterns.fill(0);
  bullets = [];
  graves = [];
  powerup = null;
  slow = 0;
  boss = { x: W / 2, y: 50 };
}

function startRound() {
  resetRoundState();
  if (list().filter((p) => !p.bot).length < 2) {
    phase = 'waiting';
    delete players[-1];
    delete players[-2];
    for (const p of list()) {
      p.inRound = false;
      p.alive = false;
    }
    return;
  }

  phase = 'playing';
  players[-1] ??= makePlayer(-1, 6, 'Bot', true);
  players[-2] ??= makePlayer(-2, 7, 'Bot', true);
  for (const p of list()) resetPlayerForRound(p);
}

function finishRoundIfNeeded() {
  const survivors = alivePlayers().filter((p) => !p.bot);
  if (survivors.length > 1 && tick < ROUND_END) return;
  phase = 'over';
  completed = survivors.length > 1 && tick >= ROUND_END;
  winnerId = survivors.length === 1 ? survivors[0].id : null;
  overTimer = OVER_TICKS;
  powerup = null;
  slow = 0;
}

function addBullet(x, y, angle, speed, owner = 0, salt = false) {
  bullets.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, owner, salt });
}

function fire(salt) {
  const source = salt ? 1 : 0;
  const attack = ATTACKS[source];
  const pattern = patterns[source];
  const x = level === 3 ? boss.x + (salt ? 35 : -35) : boss.x;
  const targets = alivePlayers();
  if (pattern === 0) {
    const offset = rnd(0, Math.PI * 2);
    for (let i = 0; i < attack.ring; i++) {
      const angle = offset + i * Math.PI * 2 / attack.ring;
      addBullet(x, boss.y, angle, attack.ringSpeed, 0, salt);
    }
  } else if (pattern === 1 && targets.length) {
    const target = targets[Math.floor(Math.random() * targets.length)];
    const angle = Math.atan2(target.y - boss.y, target.x - x);
    for (let i = 0; i < attack.aimed; i++) {
      const offset = (i - (attack.aimed - 1) / 2) * 0.18;
      addBullet(x, boss.y, angle + offset, attack.aimSpeed, 0, salt);
    }
  } else {
    for (let i = 0; i < attack.rain; i++) {
      addBullet(rnd(0, W), 0, Math.PI / 2, rnd(3, 4.5), 0, salt);
    }
  }
  patterns[source] = (pattern + 1) % 3;
}

// ---- Özel güç kullanımı ----
function fling(p) {
  // Yakındaki yağları topla, en yakın rakibe fırlat. Yağ yoksa false döner (hak harcanmaz).
  const caught = bullets.filter((b) => b.owner !== p.id && Math.hypot(b.x - p.x, b.y - p.y) < FLING_R);
  if (caught.length === 0) return false;
  bullets = bullets.filter((b) => !caught.includes(b));
  let target = null, best = Infinity;
  for (const q of alivePlayers()) {
    if (q.id === p.id) continue;
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < best) { best = d; target = q; }
  }
  caught.forEach((b, i) => {
    const base = target ? Math.atan2(target.y - p.y, target.x - p.x) + rnd(-0.12, 0.12)
                        : (i * Math.PI * 2) / caught.length;   // rakip yoksa her yöne
    const r = PLAYER_R + BULLET_R + 2;
    addBullet(p.x + Math.cos(base) * r, p.y + Math.sin(base) * r, base, FLING_SPEED, p.id, b.salt);
  });
  return true;
}

function blink(p) {
  let dx = p.dx, dy = p.dy;
  if (!dx && !dy) { dx = W / 2 - p.x; dy = H / 2 - p.y; }   // duruyorsa arena merkezine doğru
  const len = Math.hypot(dx, dy) || 1;
  p.x = Math.max(PLAYER_R, Math.min(W - PLAYER_R, p.x + (dx / len) * BLINK_DIST));
  p.y = Math.max(PLAYER_R, Math.min(H - PLAYER_R, p.y + (dy / len) * BLINK_DIST));
  p.inv = Math.max(p.inv, 15);                              // varışta yarım saniye dokunulmaz
  return true;
}

function useAbility(p) {
  if (phase !== 'playing' || !p.inRound || !p.alive || p.uses <= 0 || p.cd > 0) return;
  let ok = true;
  switch (POWERS[p.skin]) {
    case 'dash':   p.dash = DASH_TICKS; break;
    case 'shield': p.shield = Math.max(p.shield, SHIELD_TICKS); break;
    case 'eat':    p.eat = EAT_TICKS; p.eaten = 0; break;
    case 'fling':  ok = fling(p); break;
    case 'blink':  ok = blink(p); break;
    case 'slow':   slow = SLOW_TICKS; break;
    case 'gust': {
      const count = bullets.length;
      bullets = bullets.filter((b) => Math.hypot(b.x - p.x, b.y - p.y) >= GUST_R);
      ok = bullets.length < count;
      break;
    }
    case 'heal':
      ok = p.lives < MAX_LIVES;
      if (ok) p.lives++;
      break;
  }
  if (!ok) return;
  p.uses--;
  p.cd = ABILITY_GAP;
  p.pulse = 10;
  p.powerPulse = POWERS[p.skin];
}

function makePlayer(id, skin, name, bot = false) {
  return { id, skin, name, bot, x: W / 2, y: H / 2, dx: 0, dy: 0,
           lives: START_LIVES, alive: false, inRound: false, inv: 0, shield: 0,
           boost: 0, dash: 0, eat: 0, eaten: 0, pulse: 0, cd: 0, uses: ABILITY_USES };
}

function join(id, skin, name) {
  skin = Number.isInteger(skin) && skin >= 0 && skin < POWERS.length ? skin : 0;
  if (players[id]) {
    players[id].skin = skin;
    return;
  }

  if (typeof name !== 'string') return;
  name = Array.from(name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, 24).join('').trim();
  if (!name) return;
  players[id] = makePlayer(id, skin, name);
  if (phase === 'waiting') {
    startRound();
  } else if (phase === 'playing' && tick < JOIN_WINDOW) {
    resetPlayerForRound(players[id]);
  }
}

function moveBot(p) {
  const nearest = bullets.find((b) => b.owner !== p.id && Math.hypot(p.x - b.x, p.y - b.y) < 38);
  const target = nearest
    ? { x: p.x + (p.x - nearest.x), y: p.y + (p.y - nearest.y) }
    : { x: W / 2 + Math.sin(tick / 95 + p.id * 2) * 240,
        y: H / 2 + Math.cos(tick / 110 + p.id) * 170 };
  const dx = target.x - p.x, dy = target.y - p.y;
  const distance = Math.hypot(dx, dy) || 1;
  p.dx = dx / distance;
  p.dy = dy / distance;
}

wss.on('connection', (ws) => {
  const id = nextId++;
  ws.send(JSON.stringify({ type: 'welcome', id, w: W, h: H }));

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'join') {
      join(id, msg.skin, msg.name);
    } else if (msg.type === 'input' && players[id]) {
      players[id].dx = Math.max(-1, Math.min(1, Number(msg.dx) || 0));
      players[id].dy = Math.max(-1, Math.min(1, Number(msg.dy) || 0));
    } else if (msg.type === 'ability' && players[id]) {
      useAbility(players[id]);
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    delete players[id];
    if (!list().some((p) => !p.bot)) startRound();
    else if (phase === 'playing') finishRoundIfNeeded();
  });
});

function applyPowerup(p, type) {
  if (type === 'shield') p.shield = Math.max(p.shield, EFFECT_TICKS);
  else if (type === 'speed') p.boost = EFFECT_TICKS;
  else if (type === 'heart') p.lives = Math.min(MAX_LIVES, p.lives + 1);
}

function update() {
  if (phase === 'playing') {
    tick++;
    if (tick === SALT_START || tick === MIXED_START) {
      level++;
      if (level === 2) bullets = [];
      patterns.fill(0);
    }

    // Oyuncular
    for (const p of alivePlayers()) {
      if (p.bot && tick % BOT_REACTION_TICKS === 0) moveBot(p);
      let mult = 1;
      if (p.boost > 0) mult = BOOST;
      if (p.dash > 0) mult = DASH_MULT;
      const sp = (p.bot ? BOT_SPEED : SPEED) * mult;
      p.x = Math.max(PLAYER_R, Math.min(W - PLAYER_R, p.x + p.dx * sp));
      p.y = Math.max(PLAYER_R, Math.min(H - PLAYER_R, p.y + p.dy * sp));
      if (p.inv > 0) p.inv--;
      if (p.shield > 0) p.shield--;
      if (p.boost > 0) p.boost--;
      if (p.dash > 0) p.dash--;
      if (p.eat > 0) p.eat--;
      if (p.pulse > 0) p.pulse--;
      if (p.cd > 0) p.cd--;
    }

    const survivors = alivePlayers();
    graves = graves.filter((grave) => {
      if (tick < grave.availableAt) return true;
      const collector = survivors.find((p) =>
        p.lives < MAX_LIVES && Math.hypot(p.x - grave.x, p.y - grave.y) < PLAYER_R + GRAVE_R);
      if (!collector) return true;
      applyPowerup(collector, 'heart');
      return false;
    });

    // Rozet: 10 saniyede bir yeni rozet çıkar
    if (tick % POWERUP_EVERY === 0) {
      powerup = {
        type: POWERUP_TYPES[Math.floor(Math.random() * POWERUP_TYPES.length)],
        x: rnd(60, W - 60), y: rnd(160, H - 60), ttl: POWERUP_TTL
      };
    }
    if (powerup) {
      powerup.ttl--;
      if (powerup.ttl <= 0) {
        powerup = null;
      } else {
        for (const p of alivePlayers()) {
          if (Math.hypot(p.x - powerup.x, p.y - powerup.y) < PLAYER_R + PU_R) {
            applyPowerup(p, powerup.type);
            powerup = null;
            break;
          }
        }
      }
    }

    // Tereyağı sağa sola gider, zamanla daha sık atar
    boss.x = W / 2 + Math.sin(tick / 70) * (W / 2 - 80);
    const levelTick = tick - (level - 1) * LEVEL_TICKS;
    const oilInterval = Math.max(34, 56 - Math.floor(levelTick / 300) * 4);
    if (tick < ROUND_END) {
      if (level !== 2 && levelTick > 0 && levelTick % oilInterval === 0) fire(false);
      if (level !== 1 && levelTick % 36 === 0) fire(true);
    }

    // Yağ taneleri hareket eder (yavaş çekimde daha yavaş)
    const f = slow > 0 ? SLOW_FACTOR : 1;
    if (slow > 0) slow--;
    for (const b of bullets) { b.x += b.vx * f; b.y += b.vy * f; }

    // "Yağ Yiyici": yakındaki yağları yer, her 3 yağ = 1 can
    for (const p of alivePlayers()) {
      if (p.eat <= 0) continue;
      bullets = bullets.filter((b) => {
        if (Math.hypot(p.x - b.x, p.y - b.y) >= EAT_R) return true;
        p.eaten++;
        if (p.eaten >= EAT_PER_LIFE) { p.eaten -= EAT_PER_LIFE; p.lives = Math.min(MAX_LIVES, p.lives + 1); }
        return false;
      });
    }

    // Çarpışma kontrolü
    const next = [];
    for (const b of bullets) {
      if (b.x < -30 || b.x > W + 30 || b.y < -30 || b.y > H + 30) continue;
      let hit = false;
      for (const p of alivePlayers()) {
        if (p.id === b.owner) continue;              // kendi fırlattığı yağ kendine zarar vermez
        if (p.inv > 0 || p.shield > 0) continue;     // dokunulmaz ya da kalkanlı: yağ içinden geçer
        if (Math.hypot(p.x - b.x, p.y - b.y) < PLAYER_R + BULLET_R) {
          p.lives--;
          p.inv = INVULN_TICKS;
          if (p.lives <= 0) {
            p.alive = false;
            graves.push({ x: p.x, y: p.y, availableAt: tick + GRAVE_PICKUP_DELAY });
          }
          hit = true;
          break;
        }
      }
      if (!hit) next.push(b);
    }
    bullets = next;

    finishRoundIfNeeded();
  } else if (phase === 'over') {
    overTimer--;
    if (overTimer <= 0) startRound();
  }

  const state = JSON.stringify({
    type: 'state',
    phase, winnerId, level, completed,
    levelIn: Math.max(0, Math.ceil((level * LEVEL_TICKS - tick) / TPS)),
    overIn: Math.ceil(overTimer / TPS),
    alive: alivePlayers().length,
    total: inRoundPlayers().length,
    slow: Math.ceil(slow / TPS),
    boss: { x: Math.round(boss.x), y: boss.y },
    bullets: bullets.map((b) => [Math.round(b.x), Math.round(b.y), b.owner ? 1 : 0, b.salt ? 1 : 0]),
    graves: graves.map((g) => ({ x: Math.round(g.x), y: Math.round(g.y) })),
    powerup: powerup && { type: powerup.type, x: Math.round(powerup.x), y: Math.round(powerup.y),
                          ttl: Math.ceil(powerup.ttl / TPS) },
    players: list().map((p) => ({
      id: p.id, skin: p.skin, name: p.name, bot: p.bot, x: Math.round(p.x), y: Math.round(p.y),
      lives: p.lives, alive: p.alive, inRound: p.inRound, hurt: p.inv > 0,
      shield: Math.ceil(p.shield / TPS), boost: Math.ceil(p.boost / TPS),
      dash: Math.ceil(p.dash / TPS), eat: Math.ceil(p.eat / TPS), pulse: p.pulse, powerPulse: p.powerPulse, uses: p.uses
    }))
  });
  wss.clients.forEach((c) => c.readyState === 1 && c.send(state));
}

setInterval(update, 1000 / TPS);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Çalışıyor: http://localhost:' + PORT));
