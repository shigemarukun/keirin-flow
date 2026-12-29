// KEIRIN FLOW — 予想を3Dで再生する「シアター」
//
// AIが予想した展開 (その1回の未来) を、縦長の画面で3Dのレースとして再生する。
//   上: レース名と展開の帯 / その下: いまの順番 (車番と名前)
//   中: 3Dのバンク。傾いたバンクを、車番の色の選手が走り、カメラが先頭集団を追う
//   下: 熱い実況テロップ (場面・仕掛け・ブロック…) と、ラインの並び
//   最初に「並び」、最後に「着順」とAIの予想を出す
// レースはエンジン (engine.js) でまるごと先に走らせて記録し、その記録を再生する (なめらかに・巻き戻せるように)。
// 再生した画面は、そのまま動画として保存もできる (録画)。
import { PhysicsEngine } from './engine.js';
import { shapeFor } from './track.js';

const STEP = 1 / 120;
const FPS = 30;
const W = 720, H = 1280;              // 画面 (録画もこの大きさ)
const VIEW = { y: 196, h: 704 };        // 3Dを描く場所
export const CAR_COLOR = { 1: '#f8fafc', 2: '#1f2937', 3: '#dc2626', 4: '#2563eb', 5: '#facc15', 6: '#16a34a', 7: '#f97316', 8: '#f9a8d4', 9: '#7c3aed' };
const CAR_TEXT = { 1: '#111827', 2: '#ffffff', 3: '#ffffff', 4: '#ffffff', 5: '#111827', 6: '#ffffff', 7: '#111827', 8: '#111827', 9: '#ffffff' };
const FONT = "'Hiragino Kaku Gothic ProN','Hiragino Sans','Noto Sans JP','Yu Gothic',sans-serif";

// ---------------------------------------------------------------- レースを先に走らせて記録する
export function simulateReplay(setup) {
  const e = new PhysicsEngine(setup);
  e.start();
  const frames = [];
  let t = 0, next = 0, after = null;
  const snap = () => ({
    t: e.elapsedTime,
    rem: e.raceClock?.remainingDistance ?? 0,
    r: e.riders.map(r => [r.number, r.distance, r.laneOffset, r.speed, r.finished ? 1 : 0]),
    p: e.pacer && e.pacer.state !== 'EXITED' ? [e.pacer.distance, e.pacer.laneOffset, e.pacer.speed] : null,
    fin: e.ranking.length
  });
  while (t < 200) {
    e._step(STEP); t += STEP;
    if (t >= next) { frames.push(snap()); next += 1 / FPS; }
    if (after == null && e.riders.every(r => r.finished)) after = t;
    if (after != null && t - after > 4) break;
  }
  e._finalizeRanking?.();
  let story = null; try { story = e.getStory(); } catch { /* 無くても再生はできる */ }
  return {
    frames,
    logs: e.decisionLogs.map(l => ({ t: l.time, n: l.riderNumber, msg: l.message, cat: l.category })),
    ranking: [...e.ranking].sort((a, b) => a.time - b.time).map(r => ({ n: r.number, t: r.time })),
    kimarite: story?.kimarite?.how ?? '',
    L: e.profile.TRACK_LENGTH, total: e.totalDistance, lapScale: e.lapScale ?? 1
  };
}

// ---------------------------------------------------------------- バンクの形 (3D)
// d: 距離 (m) / w: 内側の縁から外への距離 (m)。2Dのコース (ui.js) と同じ位置関係・回る向き
export function makeTrack(L) {
  const g = shapeFor(L);
  const S = g.straight, R = g.radius, C = g.corner;
  const BANK_C = 30 * Math.PI / 180, BANK_S = 8 * Math.PI / 180;
  const wrap = d => ((d + g.phase) % L + L) % L;
  // そこの傾き (コーナー30°・直線8°、つなぎ目はなめらかに)
  const bankAt = d => {
    const u = wrap(d);
    const b1 = S, b2 = S + C, b3 = 2 * S + C;
    const inCorner = (u >= b1 && u < b2) || u >= b3;
    let edge;
    if (inCorner) edge = Math.min(Math.abs(u - (u >= b3 ? b3 : b1)), Math.abs((u >= b3 ? L : b2) - u));
    else edge = Math.min(Math.abs(u - (u < b1 ? 0 : b2)), Math.abs((u < b1 ? b1 : b3) - u));
    const k = Math.min(1, edge / 14);
    const blend = inCorner ? 0.5 + 0.5 * k : 0.5 - 0.5 * k;
    return BANK_S + (BANK_C - BANK_S) * blend;
  };
  // 中心線上の点と進む向き (x,z: 水平面)。外向きは o
  const at = (d, w = 0) => {
    const u = wrap(d);
    let x, z, tx, tz, ox, oz;
    if (u < S) { const p = u / S; x = -S / 2 + S * p; z = R; tx = 1; tz = 0; ox = 0; oz = 1; }
    else if (u < S + C) { const th = Math.PI / 2 - Math.PI * ((u - S) / C); x = S / 2 + Math.cos(th) * R; z = Math.sin(th) * R; tx = Math.sin(th); tz = -Math.cos(th); ox = Math.cos(th); oz = Math.sin(th); }
    else if (u < 2 * S + C) { const p = (u - S - C) / S; x = S / 2 - S * p; z = -R; tx = -1; tz = 0; ox = 0; oz = -1; }
    else { const th = -Math.PI / 2 - Math.PI * ((u - 2 * S - C) / C); x = -S / 2 + Math.cos(th) * R; z = Math.sin(th) * R; tx = Math.sin(th); tz = -Math.cos(th); ox = Math.cos(th); oz = Math.sin(th); }
    const b = bankAt(d);
    return { x: x + ox * w, y: w * Math.tan(b), z: z + oz * w, tx, tz, ox, oz, bank: b };
  };
  return { at, bankAt, S, R, C, L, phase: g.phase };
}
// エンジンの走路位置 (laneOffset) → 内側の縁からの距離 (m)。見やすいよう少し広げる
export const laneToW = lane => 0.7 + (lane + 18) * 0.085;

// ---------------------------------------------------------------- テロップ (実況)
const KEY = /誘導切り|突っ張|出させ|先行|叩|カマ|捲り|番手|ブロック|牽制|切り替え|踏み合い|タレ|内を突|包まれ|飲み込|競り/;
const PHRASE = [
  [/番手捲り/, '番手から捲った！'], [/カマ/, 'カマした！ 一気に先頭へ！'], [/捲り/, '捲りに出た！'],
  [/突っ張|出させ/, '突っ張る！ 前は譲らない！'], [/誘導切り/, '誘導切りへ！ 前を抑えに行く'], [/叩/, '叩いて前へ！'],
  [/ブロック|牽制/, '渾身のブロック！'], [/切り替え/, '切り替えた！'], [/踏み合い/, '激しい踏み合い！'],
  [/内を突/, '内を突いた！'], [/包まれ/, '包まれた！ 行き場がない'], [/飲み込/, '飲み込まれる！'], [/競り/, '番手の競り合い！'],
  [/タレ/, '力尽きたか…'], [/先行/, '先行態勢！']
];
const surname = n => { const s = String(n ?? '').replace(/\s/g, ''); return s.length <= 3 ? s : s.slice(0, 2); };

export function buildCaptions(rec, setup, startT) {
  const names = setup?.meta?.names ?? {};
  const nm = n => `${n}番${surname(names[n]) || ''}`;
  const out = [];
  const fr = rec.frames;
  const remAt = i => fr[i].rem / rec.lapScale;
  const orderAt = i => fr[i].r.slice().sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const lineOf = n => (setup.lines ?? []).find(l => l.members.includes(n))?.members ?? [n];
  const grp = n => lineOf(n).map(nm).join('-');
  // 場面の区切り
  const PH = [[1150, '青板'], [770, '赤板'], [600, '打鐘'], [400, '最終ホーム'], [200, '最終バック'], [100, '4コーナー'], [60, '直線']];
  let pi = PH.findIndex(([r]) => remAt(0) > r);
  for (let i = 1; i < fr.length; i++) {
    while (pi >= 0 && pi < PH.length && remAt(i) <= PH[pi][0]) {
      const [, ph] = PH[pi];
      const o = orderAt(i);
      const head = o[0];
      const text = ph === '青板' ? `青板！ 先頭は${grp(head)}`
        : ph === '赤板' ? '赤板！ ここから動き出す'
        : ph === '打鐘' ? `打鐘！ 先頭は${nm(head)}`
        : ph === '最終ホーム' ? `最終ホーム！ ${nm(head)}が先頭で駆ける`
        : ph === '最終バック' ? `最終バック！ 先頭は${nm(head)}`
        : ph === '4コーナー' ? `4コーナー！ ${nm(o[0])}・${nm(o[1])}・${nm(o[2])}`
        : '直線勝負！';
      out.push({ t: fr[i].t, text, prio: 2, tag: ph });
      pi++;
    }
  }
  // 仕掛け・ブロックなど (同じ選手の同じ動きは続けて出さない)
  const seen = new Map();
  for (const l of rec.logs) {
    if (l.n == null || !KEY.test(l.msg)) continue;
    const ph = PHRASE.find(([re]) => re.test(l.msg));
    const text = `${nm(l.n)}、${ph ? ph[1] : l.msg.replace(/\s*\(.*?\)\s*$/, '')}`;
    const k = `${l.n}|${ph?.[1] ?? l.msg}`;
    if (seen.has(k) && l.t - seen.get(k) < 12) continue;
    seen.set(k, l.t);
    out.push({ t: l.t, text, prio: /捲|カマ|番手捲り|ブロック|突っ張/.test(l.msg) ? 1.5 : 1 });
  }
  // スタートの並び (再生の最初)
  const si = Math.max(0, fr.findIndex(f => f.t >= startT));
  const o = orderAt(si);
  const groups = [];
  for (const n of o) { const ln = lineOf(n); const g = groups.find(x => x.includes(n)); if (!g) groups.push(ln.filter(m => o.includes(m)).sort((a, b) => o.indexOf(a) - o.indexOf(b))); }
  if (groups.length) out.push({ t: startT + 0.2, text: `前は${groups[0].map(nm).join('-')}${groups[1] ? `、${groups[1].map(nm).join('-')}が続く` : ''}`, prio: 3 });
  // ゴール
  if (rec.ranking.length >= 1) {
    const [a, b, c] = rec.ranking;
    out.push({ t: a.t + 0.05, text: `${nm(a.n)}、1着でゴール！${rec.kimarite ? ` (${rec.kimarite})` : ''}`, prio: 4, hold: 2.4 });
    if (b && c) out.push({ t: a.t + 2.5, text: `1着 ${nm(a.n)}\n2着 ${nm(b.n)}　3着 ${nm(c.n)}`, prio: 4, hold: 99 });
  }
  out.sort((x, y) => x.t - y.t);
  // 詰まりすぎないように: 1.6秒以内に続くものは、優先度の高い方だけ
  const res = [];
  for (const c of out) {
    if (c.t < startT - 0.5) continue;
    const last = res[res.length - 1];
    if (last && c.t - last.t < 1.6 && (last.hold ?? 0) < 99) {
      if (c.prio > last.prio) res[res.length - 1] = c;
      continue;
    }
    if (last?.hold === 99) continue;
    res.push(c);
  }
  return res;
}

// ---------------------------------------------------------------- 3Dの選手
function makeRider(THREE, color, num, pacer = false) {
  const g = new THREE.Group();
  const mat = c => new THREE.MeshLambertMaterial({ color: c });
  const jersey = mat(color), black = mat('#111827'), skin = mat('#f1c7a5'), metal = mat('#9ca3af');
  const cyl = (a, b, r, m) => {
    const v = new THREE.Vector3().subVectors(b, a); const len = v.length();
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 6), m);
    mesh.position.copy(a).addScaledVector(v, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), v.normalize());
    return mesh;
  };
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  for (const z of [-0.5, 0.5]) {
    const w = new THREE.Mesh(new THREE.TorusGeometry(0.33, 0.03, 6, 18), black);
    w.rotation.y = Math.PI / 2; w.position.set(0, 0.34, z); g.add(w);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(0.31, 14), mat(z < 0 ? '#374151' : '#4b5563'));
    disc.rotation.y = Math.PI / 2; disc.position.set(0, 0.34, z); g.add(disc);
  }
  const bb = V(0, 0.32, 0), seat = V(0, 0.86, -0.18), bars = V(0, 0.9, 0.42), rear = V(0, 0.34, -0.5), front = V(0, 0.34, 0.5);
  for (const [a, b] of [[rear, bb], [bb, seat], [seat, bars], [bb, bars], [bars, front], [rear, seat]]) g.add(cyl(a, b, 0.022, pacer ? metal : jersey));
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.2, 0.62), jersey);
  torso.position.set(0, 1.13, 0.08); torso.rotation.x = 0.32; g.add(torso);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), jersey);
  head.position.set(0, 1.27, 0.46); head.scale.set(1, 0.9, 1.25); g.add(head);
  for (const s of [-1, 1]) g.add(cyl(V(0.16 * s, 1.2, 0.3), V(0.17 * s, 0.93, 0.46), 0.04, skin));
  const hips = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), black);
  hips.position.set(0, 0.98, -0.16); g.add(hips);
  // 脚 (ペダルを回す)
  const legs = [-1, 1].map(s => {
    const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.055, 1, 6), black);
    const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.04, 1, 6), skin);
    g.add(thigh); g.add(shin);
    return { s, thigh, shin };
  });
  // 背中の車番
  if (num != null) {
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 64, 64);
    x.fillStyle = '#111'; x.font = `900 52px ${FONT}`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(String(num), 32, 36);
    const back = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.22), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c) }));
    back.position.set(0, 1.26, -0.2); back.rotation.x = -Math.PI / 2 + 0.32 + Math.PI; back.rotation.z = Math.PI;
    g.add(back);
  }
  // 頭の上の車番マーク (遠くからでも誰か分かるように)
  const bc = document.createElement('canvas'); bc.width = bc.height = 64;
  const bx = bc.getContext('2d');
  bx.fillStyle = pacer ? '#0f172a' : color; bx.strokeStyle = '#fff'; bx.lineWidth = 5;
  bx.beginPath(); bx.arc(32, 32, 27, 0, Math.PI * 2); bx.fill(); bx.stroke();
  bx.fillStyle = pacer ? '#fff' : CAR_TEXT[num] ?? '#111'; bx.font = `900 ${pacer ? 26 : 38}px ${FONT}`; bx.textAlign = 'center'; bx.textBaseline = 'middle';
  bx.fillText(pacer ? '誘導' : String(num), 32, 35);
  const badge = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(bc), depthTest: false }));
  badge.scale.set(0.75, 0.75, 1); badge.position.set(0, 2.05, 0); badge.renderOrder = 10; g.add(badge);
  return { g, legs };
}
// ペダルの角度から、腰・膝・足の位置を決める (2本の骨の簡単な計算)
function poseLegs(THREE, rider, crank) {
  const T = 0.46, S = 0.46;
  for (const L of rider.legs) {
    const a = crank + (L.s > 0 ? Math.PI : 0);
    const hip = new THREE.Vector3(0.1 * L.s, 0.95, -0.16);
    const foot = new THREE.Vector3(0.11 * L.s, 0.32 + Math.sin(a) * 0.17, Math.cos(a) * 0.17);
    const d = foot.clone().sub(hip); const len = Math.min(d.length(), T + S - 0.01);
    const along = (T * T - S * S + len * len) / (2 * len), up = Math.sqrt(Math.max(0, T * T - along * along));
    const dir = d.clone().normalize();
    const perp = new THREE.Vector3(0, -dir.z, dir.y).normalize(); // 膝は前へ
    if (perp.z < 0) perp.negate();
    const knee = hip.clone().addScaledVector(dir, along).addScaledVector(perp, up);
    const place = (mesh, p, q) => {
      const v = q.clone().sub(p); mesh.position.copy(p).addScaledVector(v, 0.5);
      mesh.scale.set(1, v.length(), 1); mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), v.normalize());
    };
    place(L.thigh, hip, knee); place(L.shin, knee, foot);
  }
}

// ---------------------------------------------------------------- シアター本体
export async function openTheater({ setup, extra = {} }) {
  const THREE = await import('./vendor/three.module.min.js');
  const rec = simulateReplay(setup);
  const names = setup?.meta?.names ?? {};
  const race = setup?.meta?.race ?? {};
  const track = makeTrack(rec.L);
  const fr = rec.frames;
  const remAt = i => fr[i].rem / rec.lapScale;
  // 見どころから: 赤板の少し前 (残り約900m・400バンク換算) から。最初からも選べる
  const hiIdx = Math.max(0, fr.findIndex(f => f.rem / rec.lapScale <= 900));
  let fromStart = false;
  const startT = () => (fromStart ? 0 : fr[hiIdx].t);
  let captions = buildCaptions(rec, setup, startT());
  const lastT = fr[fr.length - 1].t;

  // ---- 画面 (DOM)
  const root = document.createElement('div');
  root.className = 'th-root';
  root.innerHTML = `
    <div class="th-stage"><canvas class="th-canvas" width="${W}" height="${H}"></canvas></div>
    <div class="th-top"><button type="button" class="th-btn th-close" aria-label="閉じる">×</button></div>
    <div class="th-bar">
      <button type="button" class="th-btn th-play" aria-label="一時停止">❚❚</button>
      <button type="button" class="th-btn th-restart" aria-label="最初から">↺</button>
      <button type="button" class="th-btn th-speed">1x</button>
      <button type="button" class="th-btn th-from">見どころから</button>
      <button type="button" class="th-btn th-rec">● 録画</button>
    </div>
    <p class="th-msg" role="status"></p>`;
  document.body.appendChild(root);
  document.body.classList.add('th-open');
  const out = root.querySelector('.th-canvas');
  const ctx = out.getContext('2d');
  const msg = t => { root.querySelector('.th-msg').textContent = t ?? ''; };

  // ---- 3D
  const glCanvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(W, VIEW.h, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#9fc4e8');
  scene.fog = new THREE.Fog('#b9d3ea', 120, 340);
  scene.add(new THREE.HemisphereLight('#ffffff', '#6b8e5a', 1.15));
  const sun = new THREE.DirectionalLight('#fff7e6', 1.1); sun.position.set(60, 120, 40); scene.add(sun);
  const camera = new THREE.PerspectiveCamera(38, W / VIEW.h, 0.5, 600);
  // 地面
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(900, 900), new THREE.MeshLambertMaterial({ color: '#4f7d3a' }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.05; scene.add(ground);
  // バンク: 走路 (灰) ・内側の青い帯・赤線・白線・外の柵
  const TW = 7.6, N = 420;
  const strip = (w0, w1, color, lift = 0) => {
    const pos = [], idx = [];
    for (let i = 0; i <= N; i++) {
      const d = rec.L * i / N;
      for (const w of [w0, w1]) { const p = track.at(d, w); pos.push(p.x, p.y + lift, p.z); }
      if (i < N) { const a = i * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
    }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx); geo.computeVertexNormals();
    const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide })); scene.add(m); return m;
  };
  strip(-3, 0, '#5c8f45');                 // 内側の芝
  strip(0, 0.55, '#2f63b8', 0.01);         // 内側の青い帯
  strip(0.55, TW, '#a7adb3');              // 走路
  strip(1.1, 1.16, '#dc2626', 0.02);       // 赤線 (スプリンターライン)
  strip(3.4, 3.46, '#f8fafc', 0.02);       // 白線
  strip(TW, TW + 0.15, '#e5e7eb', 0.01);
  // 外の柵 (立てる)
  {
    const pos = [], idx = [];
    for (let i = 0; i <= N; i++) { const d = rec.L * i / N; const p = track.at(d, TW + 0.15); pos.push(p.x, p.y, p.z, p.x, p.y + 1.1, p.z); if (i < N) { const a = i * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); } }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx); geo.computeVertexNormals();
    scene.add(new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: '#e2e8f0', side: THREE.DoubleSide })));
  }
  // ゴールライン (0m地点)
  {
    const pos = [], idx = [];
    for (const [k, dd] of [[0, -0.25], [1, 0.25]]) for (const w of [0.55, TW]) { const p = track.at(dd, w); pos.push(p.x, p.y + 0.03, p.z); }
    idx.push(0, 2, 1, 1, 2, 3);
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx);
    scene.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: '#ffffff', side: THREE.DoubleSide })));
  }
  // スタンド (ホーム側の外)
  {
    const p = track.at(0, TW + 34);
    for (let k = 0; k < 6; k++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(track.S * 1.25, 1.6, 3), new THREE.MeshLambertMaterial({ color: k % 2 ? '#64748b' : '#94a3b8' }));
      b.position.set(0, 0.8 + k * 1.6, p.z + k * 3); scene.add(b);
    }
    const roof = new THREE.Mesh(new THREE.BoxGeometry(track.S * 1.3, 0.5, 20), new THREE.MeshLambertMaterial({ color: '#1e3a8a' }));
    roof.position.set(0, 12, p.z + 8); scene.add(roof);
  }
  // 選手と誘導員
  const riders = new Map();
  for (const [n] of fr[0].r) { const m = makeRider(THREE, CAR_COLOR[n] ?? '#ccc', n); scene.add(m.g); riders.set(n, m); }
  const pacer = makeRider(THREE, '#0f172a', null, true); scene.add(pacer.g);
  const basis = new THREE.Matrix4();
  const place = (obj, d, lane, crank) => {
    const w = laneToW(lane);
    const p = track.at(d, w);
    const fwd = new THREE.Vector3(p.tx, 0, p.tz);
    const out3 = new THREE.Vector3(p.ox, 0, p.oz);
    // バンクに垂直に立つ (内側へ傾く)
    const up = new THREE.Vector3(0, Math.cos(p.bank), 0).addScaledVector(out3, -Math.sin(p.bank)).normalize();
    const right = new THREE.Vector3().crossVectors(up, fwd).normalize();
    const f2 = new THREE.Vector3().crossVectors(right, up).normalize();
    basis.makeBasis(right, up, f2);
    obj.g.quaternion.setFromRotationMatrix(basis);
    obj.g.position.set(p.x, p.y, p.z);
    poseLegs(THREE, obj, crank);
    return p;
  };

  if (globalThis.KF_THEATER_DEBUG) globalThis.__th = { scene, camera, riders, track };
  // ---- 再生の状態
  let playT = startT(), speed = 1, playing = false, introLeft = 3.2, ended = false, endHold = 0;
  const cam = { d: null };
  const frameAt = t => {
    const f = Math.max(0, Math.min(fr.length - 1.001, (t - fr[0].t) * FPS));
    const i = Math.floor(f), k = f - i;
    return { a: fr[i], b: fr[i + 1] ?? fr[i], k, i };
  };
  const lerp = (a, b, k) => a + (b - a) * k;

  // ---- 2Dの重ね描き
  const roundRect = (x, y, w, h, r) => { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); };
  const chip = (n, x, y, s = 34) => {
    ctx.fillStyle = CAR_COLOR[n] ?? '#ccc'; roundRect(x, y, s, s, 6); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = CAR_TEXT[n] ?? '#111'; ctx.font = `900 ${s * 0.7}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(n), x + s / 2, y + s / 2 + 2);
  };
  const outlined = (text, x, y, size, fill = '#fff', stroke = '#b91c1c', align = 'center') => {
    ctx.font = `900 ${size}px ${FONT}`; ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.strokeStyle = '#000'; ctx.lineWidth = size * 0.32; ctx.strokeText(text, x, y);
    ctx.strokeStyle = stroke; ctx.lineWidth = size * 0.18; ctx.strokeText(text, x, y);
    ctx.fillStyle = fill; ctx.fillText(text, x, y);
  };
  const fitSize = (text, max, size) => { ctx.font = `900 ${size}px ${FONT}`; const w = ctx.measureText(text).width; return w > max ? Math.floor(size * max / w) : size; };
  const lines = setup.formation?.length ? setup.formation : (setup.lines ?? []).map(l => l.members);
  const title = [race.venue, race.raceNo ? `${race.raceNo}R` : ''].filter(Boolean).join(' ') || 'KEIRIN FLOW';

  const drawHeader = () => {
    const g = ctx.createLinearGradient(0, 0, 0, 150); g.addColorStop(0, '#0b1a3a'); g.addColorStop(1, '#13254f');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, VIEW.y);
    ctx.fillStyle = '#b91c1c'; roundRect(20, 18, W - 40, 62, 8); ctx.fill();
    ctx.strokeStyle = '#facc15'; ctx.lineWidth = 3; ctx.stroke();
    outlined(`KEIRIN FLOW 予想再生  ${title}`, W / 2, 50, fitSize(`KEIRIN FLOW 予想再生  ${title}`, W - 80, 34), '#ffffff', '#7f1d1d');
    ctx.fillStyle = '#0f172a'; roundRect(20, 90, W - 40, 52, 8); ctx.fill(); ctx.strokeStyle = '#facc15'; ctx.lineWidth = 2; ctx.stroke();
    const sub = extra.scenario ? `${extra.scenario}` : 'AIの予想した展開';
    ctx.fillStyle = '#fde047'; ctx.font = `900 ${fitSize(sub, W - 80, 28)}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(sub, W / 2, 117);
  };
  const drawTicker = order => {
    ctx.fillStyle = 'rgba(2,6,23,.85)'; ctx.fillRect(0, 150, W, 44);
    const n = order.length, cw = (W - 16) / n;
    order.forEach((c, i) => {
      const x = 8 + i * cw;
      ctx.fillStyle = '#e2e8f0'; ctx.font = `700 15px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      chip(c, x + 2, 157, 28);
      ctx.fillStyle = '#f8fafc'; ctx.font = `700 ${Math.min(17, cw - 36)}px ${FONT}`; ctx.textAlign = 'left'; ctx.fillText(surname(names[c]) || '', x + 34, 172);
    });
  };
  const drawCaption = (text, alpha) => {
    const y0 = VIEW.y + VIEW.h;
    const g = ctx.createLinearGradient(0, y0, 0, H); g.addColorStop(0, '#0b1a3a'); g.addColorStop(1, '#060d1f');
    ctx.fillStyle = g; ctx.fillRect(0, y0, W, H - y0);
    if (text) {
      ctx.globalAlpha = alpha;
      const rows = text.split('\n').flatMap(t => wrap(t, 15));
      const size = rows.length > 2 ? 42 : 52;
      rows.slice(0, 3).forEach((row, i) => outlined(row, W / 2, y0 + 70 + (i - (Math.min(3, rows.length) - 1) / 2) * size * 1.25, fitSize(row, W - 40, size), i === 0 ? '#ffffff' : '#fde047', '#b91c1c'));
      ctx.globalAlpha = 1;
    }
    // ラインの並び
    const y = H - 150;
    ctx.fillStyle = 'rgba(15,23,42,.9)'; roundRect(16, y, W - 32, 120, 10); ctx.fill(); ctx.strokeStyle = 'rgba(250,204,21,.6)'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#94a3b8'; ctx.font = `700 18px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText('並び', 30, y + 22);
    let x = 30, yy = y + 58;
    for (const grp of lines) {
      const wGroup = grp.length * 96 + 10;
      if (x + wGroup > W - 30) { x = 30; yy += 44; }
      grp.forEach((c, i) => { chip(c, x, yy - 15, 30); ctx.fillStyle = '#f1f5f9'; ctx.font = `700 18px ${FONT}`; ctx.textAlign = 'left'; ctx.fillText(surname(names[c]) || '', x + 35, yy + 1); x += 96; if (i < grp.length - 1) { ctx.fillStyle = '#64748b'; ctx.fillText('-', x - 14, yy); } });
      x += 18;
    }
  };
  const wrap = (t, max) => { const out = []; let s = t; while (s.length > max) { let cut = max; const p = Math.max(...['、', '！', '。', ' ', '・', '-'].map(ch => s.slice(0, max + 1).lastIndexOf(ch))); if (p > 5) cut = p + 1; out.push(s.slice(0, cut).trim()); s = s.slice(cut); } if (s.trim()) out.push(s.trim()); return out; };
  const drawRaceLabel = (rem) => {
    const y = VIEW.y + VIEW.h - 74;
    ctx.fillStyle = 'rgba(2,6,23,.78)'; roundRect(14, y, 250, 60, 8); ctx.fill();
    ctx.fillStyle = '#facc15'; ctx.font = `900 24px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(title, 28, y + 20);
    ctx.fillStyle = '#e2e8f0'; ctx.font = `700 20px ${FONT}`; ctx.fillText(rem > 0 ? `残り ${Math.ceil(rem)}m` : 'ゴール', 28, y + 44);
  };
  // 最初の「並び」カード
  const drawIntro = a => {
    ctx.globalAlpha = a;
    ctx.fillStyle = 'rgba(10,20,50,.92)'; roundRect(40, VIEW.y + 60, W - 80, VIEW.h - 160, 14); ctx.fill();
    ctx.strokeStyle = '#facc15'; ctx.lineWidth = 3; ctx.stroke();
    outlined(`${title}  並び`, W / 2, VIEW.y + 110, 38, '#fde047', '#7f1d1d');
    let y = VIEW.y + 180;
    for (const grp of lines) {
      const solo = grp.length === 1;
      ctx.fillStyle = solo ? '#334155' : '#1e3a8a'; roundRect(70, y - 32, W - 140, 64, 8); ctx.fill();
      grp.forEach((c, i) => {
        const x = 90 + i * 180;
        chip(c, x, y - 20, 40);
        ctx.fillStyle = '#fff'; ctx.font = `800 24px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(surname(names[c]) || `${c}番`, x + 48, y - 4);
        ctx.fillStyle = '#93c5fd'; ctx.font = `700 15px ${FONT}`; ctx.fillText(solo ? '単騎' : ['先頭', '番手', '3番手', '4番手'][i] ?? '', x + 48, y + 18);
      });
      y += 78;
    }
    ctx.globalAlpha = 1;
  };
  // 最後の「着順」とAIの予想
  const drawResult = a => {
    ctx.globalAlpha = a;
    ctx.fillStyle = 'rgba(8,16,40,.94)'; roundRect(30, VIEW.y + 40, W - 60, VIEW.h - 80, 14); ctx.fill();
    ctx.strokeStyle = '#facc15'; ctx.lineWidth = 3; ctx.stroke();
    outlined(`${title}  着順 (予想の再生)`, W / 2, VIEW.y + 90, fitSize(`${title}  着順 (予想の再生)`, W - 100, 32), '#fde047', '#7f1d1d');
    rec.ranking.slice(0, 5).forEach((r, i) => {
      const y = VIEW.y + 160 + i * 66;
      ctx.fillStyle = i < 3 ? '#1e40af' : '#1e293b'; roundRect(60, y - 26, W - 120, 54, 8); ctx.fill();
      ctx.fillStyle = '#fde047'; ctx.font = `900 26px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(`${i + 1}着`, 78, y + 1);
      chip(r.n, 150, y - 18, 36);
      ctx.fillStyle = '#fff'; ctx.font = `800 26px ${FONT}`; ctx.textAlign = 'left'; ctx.fillText(String(names[r.n] ?? `${r.n}番`), 200, y + 1);
    });
    let y = VIEW.y + 160 + 5 * 66 + 10;
    ctx.fillStyle = '#e2e8f0'; ctx.font = `700 22px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    if (rec.kimarite) { ctx.fillText(`決まり手: ${rec.kimarite}`, 70, y); y += 36; }
    if (extra.bets) { ctx.fillStyle = '#fde047'; ctx.font = `800 21px ${FONT}`; wrap(`AIの買い目 ${extra.bets}`, 26).slice(0, 3).forEach(row => { ctx.fillText(row, 70, y); y += 32; }); }
    ctx.fillStyle = '#94a3b8'; ctx.font = `600 16px ${FONT}`; ctx.fillText('AIが予想した展開の1つを再生したものです (実際の結果ではありません)', 70, VIEW.y + VIEW.h - 64);
    ctx.globalAlpha = 1;
  };

  // ---- 1コマ描く
  let lastNow = performance.now(), raf = 0, rec2 = null, curCap = null, capStart = 0;
  const tick = now => {
    const dt = Math.min(0.1, (now - lastNow) / 1000); lastNow = now;
    if (playing) {
      if (introLeft > 0) introLeft -= dt;
      else if (!ended) { playT += dt * speed; if (playT >= lastT) { playT = lastT; ended = true; } }
      else endHold += dt;
    }
    const { a, b, k } = frameAt(playT);
    // 選手
    const pos = [];
    const bm = new Map(b.r.map(x => [x[0], x]));
    for (const ra of a.r) {
      const rb = bm.get(ra[0]) ?? ra;
      const d = lerp(ra[1], rb[1], k), lane = lerp(ra[2], rb[2], k);
      const m = riders.get(ra[0]);
      const p = place(m, d, lane, d / 7.2 * Math.PI * 2);
      pos.push({ n: ra[0], d, p, w: laneToW(lane), v: lerp(ra[3], rb[3], k) });
    }
    if (a.p) { pacer.g.visible = true; place(pacer, lerp(a.p[0], (b.p ?? a.p)[0], k), lerp(a.p[1], (b.p ?? a.p)[1], k), a.p[0] / 7.2 * Math.PI * 2); }
    else pacer.g.visible = false;
    // カメラ: 先頭集団を、内側 (芝) の少し高いところから並走して追う。
    // 位置はバンクに沿った距離でなめらかにし、速さの分だけ前に補正する (遅れて後ろの選手ばかり映らないように)
    const order = [...pos].sort((x, y) => y.d - x.d);
    const lead = order.filter(x => x.d < rec.total + 30).slice(0, 4);
    const focus = lead.length ? lead : order.slice(0, 4);
    const dc = focus.reduce((s2, x) => s2 + x.d, 0) / focus.length;
    const wc = focus.reduce((s2, x) => s2 + x.w, 0) / focus.length;
    const spd = focus.reduce((s2, x) => s2 + x.v, 0) / focus.length;
    const rem = lerp(a.rem, b.rem, k);
    const rem4 = rem / rec.lapScale;
    const K = 3;
    const sk = 1 - Math.exp(-dt * K * Math.max(1, speed));
    if (cam.d == null || Math.abs(dc - cam.d) > 60) Object.assign(cam, { d: dc, w: wc, inw: 12, up: 7, back: 9 });
    cam.d += (dc - cam.d) * sk; cam.w += (wc - cam.w) * sk;
    const corner = track.bankAt(cam.d) > 0.4;
    const fin = rem4 < 70 && rem4 > 0;
    const goal = { inw: fin ? 9 : corner ? 13 : 12, up: fin ? 4.6 : corner ? 8 : 7, back: fin ? -2 : 9 };
    const so = 1 - Math.exp(-dt * 1.2);
    for (const key of ['inw', 'up', 'back']) cam[key] += (goal[key] - cam[key]) * so;
    const cp = track.at(cam.d + spd / K, cam.w);
    camera.position.set(cp.x - cp.ox * cam.inw - cp.tx * cam.back, cp.y + cam.up, cp.z - cp.oz * cam.inw - cp.tz * cam.back);
    camera.lookAt(cp.x + cp.tx * 3, cp.y + 0.8, cp.z + cp.tz * 3);
    renderer.render(scene, camera);

    // 2D
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.drawImage(glCanvas, 0, VIEW.y, W, VIEW.h);
    drawHeader();
    drawTicker(order.map(x => x.n));
    drawRaceLabel(rem);
    // テロップ
    const now2 = playT;
    const cap = [...captions].reverse().find(c => c.t <= now2 + 0.01);
    if (cap !== curCap) { curCap = cap; capStart = now2; }
    const age = now2 - capStart;
    const showCap = cap && (age < (cap.hold ?? 7) || cap.hold === 99) && introLeft <= 0;
    drawCaption(showCap ? cap.text : introLeft > 0 ? `${title}　まもなく発走` : '', showCap ? Math.min(1, age * 5) : 1);
    if (introLeft > 0) drawIntro(Math.min(1, introLeft / 0.5));
    if (ended && endHold > 2.2) drawResult(Math.min(1, (endHold - 2.2) * 3));
    // 録画は結果を少し見せてから止める
    if (rec2 && ended && endHold > 6) stopRecording();
    raf = requestAnimationFrame(tick);
  };

  // ---- 操作
  const playBtn = root.querySelector('.th-play');
  const setPlaying = v => { playing = v; playBtn.textContent = v ? '❚❚' : '▶'; playBtn.setAttribute('aria-label', v ? '一時停止' : '再生'); };
  const restart = () => { playT = startT(); introLeft = 3.2; ended = false; endHold = 0; cam.d = null; curCap = null; setPlaying(true); };
  root.addEventListener('click', e => {
    if (e.target.closest('.th-close')) { close(); return; }
    if (e.target.closest('.th-play')) { if (ended) restart(); else setPlaying(!playing); return; }
    if (e.target.closest('.th-restart')) { restart(); return; }
    const sp = e.target.closest('.th-speed');
    if (sp) { speed = speed === 1 ? 2 : speed === 2 ? 0.5 : 1; sp.textContent = `${speed}x`; return; }
    const fb = e.target.closest('.th-from');
    if (fb) { fromStart = !fromStart; fb.textContent = fromStart ? '最初から' : '見どころから'; captions = buildCaptions(rec, setup, startT()); restart(); return; }
    if (e.target.closest('.th-rec')) { rec2 ? stopRecording() : startRecording(); }
  });
  const onKey = e => { if (e.key === 'Escape') close(); if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); } };
  document.addEventListener('keydown', onKey);

  // ---- 録画 (画面をそのまま動画に)
  let chunks = [];
  function startRecording() {
    if (!out.captureStream || typeof MediaRecorder === 'undefined') { msg('この端末では録画できません'); return; }
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
    const type = types.find(t => MediaRecorder.isTypeSupported?.(t)) ?? '';
    try {
      rec2 = new MediaRecorder(out.captureStream(FPS), type ? { mimeType: type, videoBitsPerSecond: 6_000_000 } : undefined);
    } catch { msg('この端末では録画できません'); rec2 = null; return; }
    chunks = [];
    rec2.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
    rec2.onstop = saveRecording;
    rec2.start(500);
    root.querySelector('.th-rec').textContent = '■ 止める';
    root.classList.add('is-rec');
    msg('録画中… 結果まで再生すると自動で止まります');
    restart();
  }
  function stopRecording() {
    if (!rec2) return;
    const r = rec2; rec2 = null;
    try { r.stop(); } catch { /* 止まっていればよい */ }
    root.querySelector('.th-rec').textContent = '● 録画';
    root.classList.remove('is-rec');
  }
  async function saveRecording() {
    const type = chunks[0]?.type || 'video/webm';
    const ext = /mp4/.test(type) ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type });
    const file = new File([blob], `keirin-flow-${(title || 'race').replace(/\s/g, '')}.${ext}`, { type });
    try {
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: `${title} 予想再生` }); msg('保存・共有しました'); return; }
    } catch { /* 共有をやめた → ダウンロードへ */ }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    msg(`動画 (${ext}) を保存しました`);
  }

  function close() {
    stopRecording();
    cancelAnimationFrame(raf);
    document.removeEventListener('keydown', onKey);
    renderer.dispose();
    root.remove();
    document.body.classList.remove('th-open');
  }

  setPlaying(true);
  raf = requestAnimationFrame(t => { lastNow = t; tick(t); });
  return { close };
}
