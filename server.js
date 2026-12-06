const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');

const app = express();
app.use(express.static('public'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---- Ayarlar ----
const W = 800, H = 600;
const SPEED = 4;            // oyuncu hızı (piksel/tik)
const PLAYER_R = 16;        // oyuncu yarıçapı
const BULLET_R = 8;         // yağ tanesi yarıçapı
const START_LIVES = 2;
const INVULN_TICKS = 45;    // vurulunca 1,5 sn dokunulmazlık
const OVER_TICKS = 150;     // tur bitince 5 sn bekle
const TPS = 30;             // saniyede 30 tik
const JOIN_WINDOW = 300;    // tur başladıktan sonra 10 sn içinde katılınabilir

// ---- Oyun durumu ----
let nextId = 1;
const players = {};         // id -> oyuncu
let bullets = [];           // yağ taneleri
let boss = { x: W / 2, y: 50 };
let phase = 'playing';      // 'playing' | 'over'
let winnerId = null;
let overTimer = 0;
let tick = 0;               // turun kaçıncı tiki
let pattern = 0;

function rnd(a, b) { return a + Math.random() * (b - a); }
function list() { return Object.values(players); }
function inRoundPlayers() { return list().filter((p) => p.inRound); }
function alivePlayers() { return inRoundPlayers().filter((p) => p.alive); }

function startRound() {
  phase = 'playing';
  winnerId = null;
  tick = 0;
  pattern = 0;
  bullets = [];
  boss = { x: W / 2, y: 50 };
  for (const p of list()) {
    p.inRound = true;
    p.alive = true;
    p.lives = START_LIVES;
    p.inv = 0;
    p.x = rnd(60, W - 60);
    p.y = rnd(250, H - 60);
    p.dx = 0; p.dy = 0;
  }
}

function addBullet(x, y, angle, speed) {
  bullets.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed });
}

function fire() {
  const targets = alivePlayers();
  if (pattern === 0) {
    // Her yöne yağ patlaması
    const n = 12, off = rnd(0, Math.PI * 2);
    for (let i = 0; i < n; i++) addBullet(boss.x, boss.y, off + (i * Math.PI * 2) / n, 3);
  } else if (pattern === 1 && targets.length) {
    // Rastgele bir oyuncuya nişan al (3'lü atış)
    const t = targets[Math.floor(Math.random() * targets.length)];
    const a = Math.atan2(t.y - boss.y, t.x - boss.x);
    for (const d of [-0.2, 0, 0.2]) addBullet(boss.x, boss.y, a + d, 5);
  } else {
    // Yukarıdan yağmur
    for (let i = 0; i < 7; i++) addBullet(rnd(0, W), 0, Math.PI / 2, rnd(3, 4.5));
  }
  pattern = (pattern + 1) % 3;
}

wss.on('connection', (ws) => {
  const id = nextId++;
  players[id] = { id, x: W / 2, y: H / 2, dx: 0, dy: 0, lives: START_LIVES,
                  alive: false, inRound: false, inv: 0 };
  const others = inRoundPlayers().filter((p) => p.id !== id).length;
  if (others === 0) {
    startRound();                       // oda boşsa hemen yeni tur
  } else if (phase === 'playing' && tick < JOIN_WINDOW) {
    const p = players[id];              // turun ilk 10 saniyesinde katılanlar oyuna girer
    p.inRound = true; p.alive = true;
    p.x = rnd(60, W - 60); p.y = rnd(250, H - 60);
  }                                     // geç gelenler sıradaki turu bekler
  ws.send(JSON.stringify({ type: 'welcome', id, w: W, h: H }));

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.type === 'input') {
      players[id].dx = Math.max(-1, Math.min(1, Number(msg.dx) || 0));
      players[id].dy = Math.max(-1, Math.min(1, Number(msg.dy) || 0));
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => delete players[id]);
});

function update() {
  if (phase === 'playing') {
    tick++;

    // Oyuncular
    for (const p of alivePlayers()) {
      p.x = Math.max(PLAYER_R, Math.min(W - PLAYER_R, p.x + p.dx * SPEED));
      p.y = Math.max(PLAYER_R, Math.min(H - PLAYER_R, p.y + p.dy * SPEED));
      if (p.inv > 0) p.inv--;
    }

    // Tereyağı sağa sola gider, zamanla daha sık atar
    boss.x = W / 2 + Math.sin(tick / 70) * (W / 2 - 80);
    const interval = Math.max(18, 45 - Math.floor(tick / 300) * 3);
    if (tick % interval === 0) fire();

    // Yağ taneleri hareket eder ve çarpışma kontrolü
    const next = [];
    for (const b of bullets) {
      b.x += b.vx; b.y += b.vy;
      if (b.x < -30 || b.x > W + 30 || b.y < -30 || b.y > H + 30) continue;
      let hit = false;
      for (const p of alivePlayers()) {
        if (p.inv > 0) continue;
        if (Math.hypot(p.x - b.x, p.y - b.y) < PLAYER_R + BULLET_R) {
          p.lives--;
          p.inv = INVULN_TICKS;
          if (p.lives <= 0) p.alive = false;   // patladı
          hit = true;
          break;
        }
      }
      if (!hit) next.push(b);
    }
    bullets = next;

    // Tur bitti mi?
    const round = inRoundPlayers().length;
    const alive = alivePlayers();
    if ((round >= 2 && alive.length <= 1) || (round === 1 && alive.length === 0) || round === 0) {
      phase = 'over';
      overTimer = OVER_TICKS;
      winnerId = round >= 2 && alive.length === 1 ? alive[0].id : null;
    }
  } else {
    overTimer--;
    if (overTimer <= 0) startRound();
  }

  const state = JSON.stringify({
    type: 'state',
    phase, winnerId,
    overIn: Math.ceil(overTimer / TPS),
    alive: alivePlayers().length,
    total: inRoundPlayers().length,
    boss: { x: Math.round(boss.x), y: boss.y },
    bullets: bullets.map((b) => [Math.round(b.x), Math.round(b.y)]),
    players: list().map((p) => ({
      id: p.id, x: Math.round(p.x), y: Math.round(p.y),
      lives: p.lives, alive: p.alive, inRound: p.inRound, hurt: p.inv > 0
    }))
  });
  wss.clients.forEach((c) => c.readyState === 1 && c.send(state));
}

setInterval(update, 1000 / TPS);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Çalışıyor: http://localhost:' + PORT));
