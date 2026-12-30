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
import { marketTrifecta } from './odds.js';
import { betHits } from './bets.js';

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
  // 計算の時計を実際の時計に直して記録する (engine.realTime・realSpeed)。コマは実際の時間で1秒30コマ
  const rt = x => (e.realTime ? e.realTime(x) : x), rv = v => (e.realSpeed ? e.realSpeed(v) : v);
  const frames = [];
  let t = 0, next = 0, after = null;
  const snap = () => ({
    t: rt(e.elapsedTime),
    rem: e.raceClock?.remainingDistance ?? 0,
    r: e.riders.map(r => [r.number, r.distance, r.laneOffset, rv(r.speed), r.finished ? 1 : 0]),
    p: e.pacer && e.pacer.state !== 'EXITED' ? [e.pacer.distance, e.pacer.laneOffset, rv(e.pacer.speed)] : null,
    fin: e.ranking.length
  });
  while (rt(t) < 200) {
    e._step(STEP); t += STEP;
    if (rt(t) >= next) { frames.push(snap()); next += 1 / FPS; }
    if (after == null && e.riders.every(r => r.finished)) after = rt(t);
    if (after != null && rt(t) - after > 4) break;
  }
  e._finalizeRanking?.();
  let story = null; try { story = e.getStory(); } catch { /* 無くても再生はできる */ }
  return {
    frames,
    logs: e.decisionLogs.map(l => ({ t: rt(l.time), n: l.riderNumber, msg: l.message, cat: l.category })),
    ranking: [...e.ranking].sort((a, b) => a.time - b.time).map(r => ({ n: r.number, t: rt(r.time) })),
    kimarite: story?.kimarite?.how ?? '',
    L: e.profile.TRACK_LENGTH, total: e.totalDistance, lapScale: e.lapScale ?? 1
  };
}

// ---------------------------------------------------------------- バンクの形 (3D)
// d: 距離 (m) / w: 内側の縁から外への距離 (m)。2Dのコース (ui.js) と同じ位置関係・回る向き
// straight: みなし直線 (m, 4コーナーの出口からゴールまで) / cant: コーナーの傾き (度)。出走表にあればその場の形に近づける
export function makeTrack(L, { straight = null, cant = null } = {}) {
  const g0 = shapeFor(L);
  const g = { ...g0 };
  if (straight > 20 && straight < g0.straight * 1.6) {
    // ゴールまでの距離をみなし直線にし、直線全体はそれより少し長く (周長は変えない: コーナーで調整)
    g.phase = straight;
    g.straight = Math.max(g0.straight, straight + 8);
    g.corner = (L - 2 * g.straight) / 2;
    g.radius = g.corner / Math.PI;
  }
  const S = g.straight, R = g.radius, C = g.corner;
  const cantDeg = cant > 15 && cant < 40 ? cant : L <= 340 ? 32 : L >= 480 ? 28 : 30.5; // 出走表に無ければ、周長ごとのおおよその値
  const BANK_C = cantDeg * Math.PI / 180, BANK_S = 8 * Math.PI / 180;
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
  return { at, bankAt, S, R, C, L, phase: g.phase, cant: cantDeg };
}
// エンジンの走路位置 (laneOffset) → 内側の縁からの距離 (m)。見やすいよう少し広げる
export const laneToW = lane => 0.7 + (lane + 18) * 0.085;

// ---------------------------------------------------------------- テロップ (実況)
// 実況は、そのレースで起きたこと (エンジンの判断の記録と、走った位置の記録) から作る。台本はない。
// 言い回しは場面ごとに何通りも用意し、レースごとに選ぶ (同じレースを見直したときは同じ実況になる)。
const KEY = /誘導切り|突っ張|出させ|中団|先行|叩|カマ|捲り|番手|ブロック|牽制|切り替え|踏み合い|タレ|内を突|包まれ|飲み込|競り/;
// {n} = 「5番菅野」
const PHRASES = [
  [/番手捲り/, ['{n}、番手から捲った！', '{n}が自力で出た！ 番手捲り！', '番手の{n}、我慢できずに前へ！']],
  [/カマ/, ['{n}、カマした！ 一気に先頭へ！', '{n}がカマす！ 後ろから一気！', '{n}、仕掛けた！ 叩きに行く！']],
  [/捲り/, ['{n}、捲りに出た！', '外から{n}！ 捲って来た！', '{n}が捲る！ 届くか！']],
  // (「出させて」は突っ張りの反対。前受けが上昇を前に入れる動き)
  [/出させて後方へ引く|後方まで引いて/, ['{n}は引いた！ 後ろから巻き返しを狙う', '前受けの{n}、下げて後方へ', '{n}、引いて脚を溜める']],
  [/出させて、その後ろの中団/, ['{n}は前に入れて、その後ろの中団を狙う', '{n}、出させて中団へ']],
  [/上昇に続いて中団/, ['{n}も続いて上昇！ 中団を狙う', '{n}のラインも一緒に上がる！']],
  [/中団を取り合い/, ['中団の取り合い！ {n}が外で並ぶ', '{n}、中団を取りに外で併走！']],
  [/どかして中団/, ['{n}が中団を奪った！', '{n}、内に入って中団確保！']],
  [/中団を譲らない/, ['{n}、外で併走！ 中団を譲らない', '{n}は外併走で中団を守る']],
  [/中団の位置に戻る/, ['{n}は中団の位置に戻る']],
  // 突っ張りは「突っ張りにいく」と「結果」を分けて言う (突っ張り切れなかったのに「突っ張った！」とは言わない)
  [/突っ張りにいく/, ['{n}、合わせて踏む！ 突っ張りにいく！', '{n}が踏み上げる！ 出させない構え']],
  [/突っ張り切って/, ['{n}が突っ張った！ 前は譲らない！', '{n}、突っ張り切った！']],
  [/突っ張られ/, ['{n}は突っ張られて下げる', '{n}、前に出られず後退']],
  [/叩き切る/, ['{n}が叩き切った！', '{n}、踏み勝って前へ！']],
  [/踏み合いを制して前を守る/, ['{n}、踏み合いを制した！', '{n}が前を守り切った！']],
  [/突っ張/, ['{n}と外の選手が並んで踏み合い！', '激しい踏み合い！ {n}も引かない！']],
  [/誘導切り/, ['{n}、誘導切りへ！ 前を抑えに行く', '{n}が上がって前を抑える！', '{n}のラインが前へ動く！']],
  [/叩/, ['{n}、叩いて前へ！', '{n}が外から叩く！', '{n}、前に出た！']],
  [/ブロック|牽制/, ['{n}、渾身のブロック！', '{n}が外を張る！', '{n}、体を張って止める！']],
  [/切り替え/, ['{n}、切り替えた！', '{n}が別の選手の後ろへ！']],
  [/踏み合い/, ['激しい踏み合い！ {n}も引かない！', '{n}、踏み合いだ！']],
  [/内を突/, ['{n}、内を突いた！', '{n}がインから伸びる！']],
  [/包まれ/, ['{n}、包まれた！ 行き場がない', '{n}が詰まった！']],
  [/飲み込/, ['{n}、飲み込まれる！', '{n}、後ろに沈む！']],
  [/競り/, ['番手の競り合い！ {n}が仕掛ける', '{n}、番手を取りに行く！']],
  [/タレ/, ['{n}、力尽きたか…', '{n}の脚が止まった！', '{n}、苦しくなった！']],
  [/先行/, ['{n}、先行態勢！', '{n}が先頭で風を切る！', '{n}が主導権を取りに行く！']]
];
const surname = n => { const s = String(n ?? '').replace(/\s/g, ''); return s.length <= 3 ? s : s.slice(0, 2); };
// 決まった乱数 (同じレースなら同じ言い回し)
const pickBy = (arr, key) => { let h = 2166136261; for (const ch of key) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return arr[Math.abs(h) % arr.length]; };

export function buildCaptions(rec, setup, startT, { readNames = true } = {}) {
  const names = setup?.meta?.names ?? {};
  const girls = !!setup?.rules?.girls;
  const nm = n => `${n}番${surname(names[n]) || ''}`;
  const sayNm = n => (readNames ? nm(n) : `${n}番`);
  const salt = `${rec.frames.length}|${rec.ranking.map(r => r.n).join('')}`;
  const P = (arr, key) => pickBy(arr, `${salt}|${key}`);
  const out = [];
  const push = (t, tmpl, n, prio, extra = {}) => out.push({ t, text: tmpl.replaceAll('{n}', n != null ? nm(n) : ''), say: (extra.sayTmpl ?? tmpl).replaceAll('{n}', n != null ? sayNm(n) : ''), prio, ...extra });
  const fr = rec.frames;
  const remAt = i => fr[i].rem / rec.lapScale;
  const posOf = (i, n) => fr[i].r.find(x => x[0] === n);
  const orderAt = i => fr[i].r.slice().sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const lines = girls ? [] : (setup.lines ?? []).map(l => l.members).filter(m => m.length >= 2);
  const lineOf = n => lines.find(l => l.includes(n)) ?? [n];
  // 場面の区切り
  const PH = [[1150, '青板'], [770, '赤板'], [600, '打鐘'], [400, '最終ホーム'], [200, '最終バック'], [100, '4コーナー'], [60, '直線']];
  const PHT = {
    青板: ['青板！ 先頭は{n}', '青板通過、前は{n}'],
    赤板: girls ? ['赤板！ ここから動き出す', '赤板通過！ 位置取りが始まる'] : ['赤板！ ここから動き出す', '赤板！ 各ラインが動く', '赤板通過！ 位置取りが始まる'],
    打鐘: ['打鐘！ 先頭は{n}', 'ジャンが鳴った！ 前は{n}', '打鐘！ {n}が主導権'],
    最終ホーム: ['最終ホーム！ {n}が先頭で駆ける', '最終ホーム！ 前は{n}', '残り1周！ 先頭は{n}'],
    最終バック: ['最終バック！ 先頭は{n}', '最終バック、先頭は{n}！', '最終バック、{n}が逃げる！'],
    '4コーナー': ['4コーナー！ {n}・{2}・{3}', '4角！ 先頭{n}、続いて{2}'],
    直線: ['直線勝負！', '直線！ 届くか！', 'さあ直線！']
  };
  const PHSAY = { 打鐘: ['さあ打鐘！ 先頭は{n}！', 'ジャン！ 前は{n}！'], 最終ホーム: ['最終ホーム！ 先頭は{n}！'], 最終バック: ['最終バック！ 先頭は{n}！', '最終バック、前は{n}！'] };
  let pi = PH.findIndex(([r]) => remAt(0) > r);
  for (let i = 1; i < fr.length; i++) {
    while (pi >= 0 && pi < PH.length && remAt(i) <= PH[pi][0]) {
      const [, ph] = PH[pi];
      const o = orderAt(i);
      const raw = P(PHT[ph], ph);
      const tmpl = raw.replaceAll('{2}', nm(o[1])).replaceAll('{3}', nm(o[2]));
      const sayT = (PHSAY[ph] ? P(PHSAY[ph], `${ph}s`) : raw).replaceAll('{2}', sayNm(o[1])).replaceAll('{3}', sayNm(o[2]));
      push(fr[i].t, tmpl, o[0], 2, { tag: ph, sayTmpl: sayT });
      pi++;
    }
  }
  // 仕掛け・ブロックなど (エンジンの判断の記録から。同じ選手の同じ動きは続けて出さない)
  const seen = new Map();
  for (const l0 of rec.logs) {
    // (判断の記録の末尾にある「見立て: 突っ張り15%…」は実況に関係ないので外して読む)
    const l = { ...l0, msg: String(l0.msg ?? '').replace(/\s*\(見立て[^)]*\)/g, '') };
    if (l.n == null || !KEY.test(l.msg)) continue;
    if (girls && /ブロック|牽制|番手|競り/.test(l.msg)) continue; // ガールズにブロック・番手はない
    const ph = PHRASES.find(([re]) => re.test(l.msg));
    const k = `${l.n}|${ph?.[0] ?? l.msg}`;
    if (seen.has(k) && l.t - seen.get(k) < 12) continue;
    seen.set(k, l.t);
    push(l.t, ph ? P(ph[1], `${k}|${Math.round(l.t)}`) : `{n}、${l.msg.replace(/\s*\(.*?\)\s*$/, '')}`, l.n, /捲|カマ|番手捲り|ブロック|突っ張|引く|中団/.test(l.msg) ? 1.5 : 1);
  }
  // 走った位置の記録から: 誘導員が離れた・先頭が入れ替わった・千切れた
  let pacerGone = false, lastHead = null, headSince = 0;
  const chig = new Set();
  for (let i = 1; i < fr.length; i++) {
    const f = fr[i];
    if (!pacerGone && fr[i - 1].p && !f.p) { pacerGone = true; push(f.t, P(['誘導員が離れる！ ここからが勝負！', '誘導員が退避！ レースが動く！'], 'pacer'), null, 1.2); }
    if (remAt(i) < 800 && remAt(i) > 70) {
      const head = orderAt(i)[0];
      if (head !== lastHead) {
        if (lastHead != null && f.t - headSince > 2.5 && remAt(i) < 700) push(f.t, P(['{n}が先頭に立った！', '{n}、前に出た！ 主導権を奪う！', '先頭が替わった！ {n}！'], `head${head}|${i}`), head, 1.4);
        lastHead = head; headSince = f.t;
      }
    }
    // 千切れ: ラインの前の選手から10m以上離れ、しかも離れていく (男子のみ・最終周)
    if (!girls && remAt(i) < 420 && remAt(i) > 40 && i % 6 === 0) {
      for (const ln of lines) for (let k = 1; k < ln.length; k++) {
        const fwd = posOf(i, ln[k - 1]), me = posOf(i, ln[k]), me0 = posOf(Math.max(0, i - 15), ln[k]), fw0 = posOf(Math.max(0, i - 15), ln[k - 1]);
        if (!fwd || !me || chig.has(ln[k]) || fwd[4] || me[4]) continue;
        const gap = fwd[1] - me[1], gap0 = fw0[1] - me0[1];
        if (gap > 10 && gap > gap0 + 2) { chig.add(ln[k]); push(f.t, P(['{n}、千切れた！', '{n}が付いていけない！', '{n}、離れてしまった！'], `chig${ln[k]}`), ln[k], 1.3); }
      }
    }
  }
  // スタートの並び (再生の最初)
  const si = Math.max(0, fr.findIndex(f => f.t >= startT));
  const o = orderAt(si);
  const groups = [];
  for (const n of o) { if (groups.some(g => g.includes(n))) continue; groups.push(lineOf(n).filter(m => o.includes(m)).sort((a, b) => o.indexOf(a) - o.indexOf(b))); }
  if (groups.length) {
    const g0 = groups[0].map(nm).join('-'), g1 = groups[1]?.map(nm).join('-');
    const txt = girls ? `周回は${o.slice(0, 3).map(nm).join('・')}の順` : `前は${g0}${g1 ? `、${g1}が続く` : ''}`;
    out.push({ t: startT + 0.2, text: txt, say: girls ? `周回は${o.slice(0, 3).map(sayNm).join('、')}の順。` : `前は${groups[0].map(sayNm).join('、')}${groups[1] ? `。${groups[1].map(sayNm).join('、')}が続く` : ''}。`, prio: 3 });
  }
  // ゴール: 接戦か・突き放したか・直線で逆転したか・ラインで独占したか
  if (rec.ranking.length >= 1) {
    const [a, b, c] = rec.ranking;
    const gap = b ? b.t - a.t : 9;
    const fi = fr.findIndex(f => f.rem / rec.lapScale <= 60);
    const leadAt60 = fi >= 0 ? orderAt(fi)[0] : a.n;
    const turned = leadAt60 !== a.n;
    if (gap < 0.03) out.push({ t: a.t + 0.02, text: '並んでゴール！ 写真判定…！', say: '並んでゴール！ 写真判定！', prio: 4.5, hold: 1.4 });
    const win = gap < 0.08 ? [`{n}か！ ${b ? nm(b.n) : ''}か！ わずかに{n}！`]
      : turned ? ['最後の最後で{n}が逆転！', '{n}、ゴール前でとらえた！ 逆転！']
      : gap > 0.45 ? ['{n}、後続を突き放して圧勝！', '{n}、強い！ 独走でゴール！']
      : ['{n}、1着でゴール！', '{n}が押し切った！'];
    const wt = P(win, 'win');
    out.push({ t: a.t + (gap < 0.03 ? 1.7 : 0.05), text: `${wt.replaceAll('{n}', nm(a.n))}${rec.kimarite ? ` (${rec.kimarite})` : ''}`, say: wt.replaceAll('{n}', sayNm(a.n)).replace(nm(b?.n ?? 0), b ? sayNm(b.n) : ''), prio: 4, hold: 2.4 });
    if (b && c) {
      const sweep = !girls && lines.find(l => [a.n, b.n, c.n].every(n => l.includes(n)));
      const pair = !girls && !sweep && lines.find(l => l.includes(a.n) && l.includes(b.n));
      const tail = sweep ? `\n${sweep.map(n => `${n}`).join('-')}ラインで上位独占！` : pair ? '\nライン決着！' : '';
      out.push({ t: a.t + (gap < 0.03 ? 3.5 : 2.6), text: `1着 ${nm(a.n)}\n2着 ${nm(b.n)}　3着 ${nm(c.n)}${tail}`, say: `1着は${sayNm(a.n)}。2着${sayNm(b.n)}、3着${sayNm(c.n)}。${sweep ? 'ラインで上位独占！' : pair ? 'ライン決着！' : ''}`, prio: 4, hold: 99 });
    }
  }
  out.sort((x, y) => x.t - y.t);
  // 詰まりすぎないように: 1.6秒以内に続くものは、優先度の高い方だけ
  const res = [];
  for (const cc of out) {
    if (cc.t < startT - 0.5) continue;
    const last = res[res.length - 1];
    if (last && cc.t - last.t < 1.6 && (last.hold ?? 0) < 99) {
      // 大事な場面 (優先度1.5以上: 突っ張り・捲り・引くなど) は、捨てずに少し遅らせて出す (2秒以内なら)
      if (cc.prio >= 1.5 && last.prio >= 1.5 - 1e-9 || (cc.prio >= 1.5 && cc.prio <= last.prio)) {
        const t2 = last.t + 1.6;
        if (t2 - cc.t <= 2) { res.push({ ...cc, t: t2 }); continue; }
      }
      if (cc.prio > last.prio) res[res.length - 1] = cc;
      continue;
    }
    if (last?.hold === 99) continue;
    res.push(cc);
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
    // スポーク (細い線を数本)
    for (let k = 0; k < 8; k++) {
      const sp = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.62, 0.008), metal);
      sp.position.set(0, 0.34, z); sp.rotation.x = k * Math.PI / 8; g.add(sp);
    }
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.08, 8), metal);
    hub.rotation.z = Math.PI / 2; hub.position.set(0, 0.34, z); g.add(hub);
  }
  // 足もとの影
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(0.55, 16), new THREE.MeshBasicMaterial({ color: '#000', transparent: true, opacity: 0.28, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.scale.set(0.45, 1.5, 1); shadow.position.set(0, 0.02, 0); g.add(shadow);
  const bb = V(0, 0.32, 0), seat = V(0, 0.86, -0.18), bars = V(0, 0.9, 0.42), rear = V(0, 0.34, -0.5), front = V(0, 0.34, 0.5);
  for (const [a, b] of [[rear, bb], [bb, seat], [seat, bars], [bb, bars], [bars, front], [rear, seat]]) g.add(cyl(a, b, 0.022, pacer ? metal : jersey));
  // 上半身はまとめて動かす (立ちこぎで持ち上がる・揺れる)
  const upper = new THREE.Group(); g.add(upper);
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.2, 0.62), jersey);
  torso.position.set(0, 1.13, 0.08); torso.rotation.x = 0.32; upper.add(torso);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), jersey);
  head.position.set(0, 1.27, 0.46); head.scale.set(1, 0.9, 1.25); upper.add(head);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.05, 0.08), black);
  visor.position.set(0, 1.24, 0.6); upper.add(visor);
  for (const s of [-1, 1]) { upper.add(cyl(V(0.16 * s, 1.2, 0.3), V(0.17 * s, 1.03, 0.4), 0.04, jersey)); upper.add(cyl(V(0.17 * s, 1.03, 0.4), V(0.17 * s, 0.93, 0.46), 0.035, skin)); }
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
    upper.add(back);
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
  return { g, legs, upper };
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
export async function openTheater({ setup, extra = {}, audioCtx = null }) {
  const THREE = await import('./vendor/three.module.min.js');
  const rec = simulateReplay(setup);
  const names = setup?.meta?.names ?? {};
  const race = setup?.meta?.race ?? {};
  const track = makeTrack(rec.L, { straight: race.straight, cant: race.cant });
  // 時間帯: ミッドナイト (夜・無観客) / ナイター (夜・観客あり) / 昼
  const session = race.session ?? 'day';
  const night = session === 'midnight' || session === 'night';
  const noCrowd = session === 'midnight';
  const girls = !!setup?.rules?.girls;
  let readNames = (() => { try { return localStorage.getItem('keirin-flow:th-names') !== '0'; } catch { return true; } })();
  const fr = rec.frames;
  const remAt = i => fr[i].rem / rec.lapScale;
  // 見どころから: 赤板の少し前 (残り約900m・400バンク換算) から。最初からも選べる
  const hiIdx = Math.max(0, fr.findIndex(f => f.rem / rec.lapScale <= 900));
  let fromStart = false;
  const startT = () => (fromStart ? 0 : fr[hiIdx].t);
  let captions = buildCaptions(rec, setup, startT(), { readNames });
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
      <button type="button" class="th-btn th-from">見どころ</button>
      <button type="button" class="th-btn th-voice" aria-pressed="true" aria-label="実況と音">🔊名前</button>
      <button type="button" class="th-btn th-rec">●録画</button>
    </div>
    <p class="th-msg" role="status"></p>`;
  document.body.appendChild(root);
  document.body.classList.add('th-open');
  const out = root.querySelector('.th-canvas');
  root.querySelector('.th-voice').textContent = readNames ? '🔊名前' : '🔊車番';
  const ctx = out.getContext('2d');
  const msg = t => { root.querySelector('.th-msg').textContent = t ?? ''; };

  // ---- 3D
  const glCanvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, powerPreference: 'high-performance' });
  // 描く大きさ (重い端末では自動で下げる)
  let quality = 1;
  renderer.setPixelRatio(1); renderer.setSize(W, VIEW.h, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(night ? '#060b1c' : '#9fc4e8');
  scene.fog = new THREE.Fog(night ? '#0a1124' : '#b9d3ea', night ? 160 : 120, night ? 420 : 340);
  scene.add(new THREE.HemisphereLight(night ? '#cfe0ff' : '#ffffff', night ? '#1a2a1a' : '#6b8e5a', night ? 0.75 : 1.15));
  const sun = new THREE.DirectionalLight(night ? '#f1f5ff' : '#fff7e6', night ? 1.25 : 1.1); sun.position.set(night ? 20 : 60, 120, 40); scene.add(sun);
  const camera = new THREE.PerspectiveCamera(40, W / VIEW.h, 0.5, 700);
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
    // 観客 (色の粒) をスタンドに
    const fans = new THREE.InstancedMesh(new THREE.BoxGeometry(0.45, 0.6, 0.45), new THREE.MeshLambertMaterial(), 420);
    const tmp = new THREE.Object3D(), col = new THREE.Color();
    for (let i = 0; i < 420; i++) {
      const row = i % 6, x = (Math.random() - 0.5) * track.S * 1.2;
      tmp.position.set(x, 1.9 + row * 1.6, p.z + row * 3 - 0.6); tmp.updateMatrix(); fans.setMatrixAt(i, tmp.matrix);
      fans.setColorAt(i, col.setHSL(Math.random(), 0.45, 0.35 + Math.random() * 0.35));
    }
    if (!noCrowd) scene.add(fans);
    // バック側の小さいスタンドと、照明の塔
    const q = track.at(track.S + track.C + track.S / 2 - track.phase, TW + 26);
    for (let k = 0; k < 3; k++) {
      const b2 = new THREE.Mesh(new THREE.BoxGeometry(track.S * 0.9, 1.4, 3), new THREE.MeshLambertMaterial({ color: k % 2 ? '#64748b' : '#94a3b8' }));
      b2.position.set(0, 0.7 + k * 1.4, q.z - k * 3); scene.add(b2);
    }
    for (const [dx, dz] of [[-1, 1], [1, 1], [-1, -1], [1, -1]]) {
      const x = dx * (track.S / 2 + track.R + 22), z = dz * (track.R + 22);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.5, 34, 8), new THREE.MeshLambertMaterial({ color: '#cbd5e1' }));
      pole.position.set(x, 17, z); scene.add(pole);
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(5, 3, 1), new THREE.MeshBasicMaterial({ color: '#fef9c3' }));
      lamp.position.set(x, 34, z); lamp.lookAt(0, 0, 0); scene.add(lamp);
    }

  }
  // 選手と誘導員
  const riders = new Map();
  for (const [n] of fr[0].r) { const m = makeRider(THREE, CAR_COLOR[n] ?? '#ccc', n); m.g.scale.setScalar(1.15); scene.add(m.g); riders.set(n, m); }
  const pacer = makeRider(THREE, '#0f172a', null, true); pacer.g.scale.setScalar(1.15); scene.add(pacer.g);
  const basis = new THREE.Matrix4();
  const place = (obj, d, lane, crank, sprint = 0) => {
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
    // もがく (立ちこぎ): 自転車を左右に振り、腰が上がる
    if (sprint > 0) {
      const roll = Math.sin(crank) * 0.13 * sprint;
      obj.g.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), roll));
    }
    obj.upper.position.y = 0.07 * sprint;
    obj.g.position.set(p.x, p.y, p.z);
    poseLegs(THREE, obj, crank);
    return p;
  };

  if (globalThis.KF_THEATER_DEBUG) globalThis.__th = { scene, camera, riders, track };
  // ---- 再生の状態
  let playT = startT(), speed = 1, playing = false, introLeft = 3.2, ended = false, endHold = 0;
  const cam = { d: null };
  // この決着の配当の目安 (オッズがあれば。3連単は無ければ2車単から推定)
  const payout = (() => {
    const od = extra.odds?.odds; if (!od || rec.ranking.length < 3) return null;
    const [a1, a2, a3] = rec.ranking.slice(0, 3).map(r => r.n);
    const cars = fr[0].r.map(x => x[0]);
    // 無い券種は、みんなの見立て (3連単の確率) から推定する
    const mt = marketTrifecta(od, cars);
    const pOf = test => Object.entries(mt).reduce((sum, [k, v]) => sum + (test(k.split('-').map(Number)) ? v.p : 0), 0);
    const est = p => (p > 0 ? Math.max(1, Math.round(0.75 / p * 10) / 10) : null);
    const sk = arr => [...arr].sort((x, y) => x - y).join('-');
    const set3 = sk([a1, a2, a3]), set2 = sk([a1, a2]);
    const real = { trifecta: od.trifecta?.[`${a1}-${a2}-${a3}`], exacta: od.exacta?.[`${a1}-${a2}`], trio: od.trio?.[set3], quinella: od.quinella?.[set2], wide: od.wide?.[set2] };
    const guess = {
      trifecta: mt[`${a1}-${a2}-${a3}`]?.odds,
      exacta: est(pOf(([x, y]) => x === a1 && y === a2)),
      trio: est(pOf(k => sk(k) === set3)),
      quinella: est(pOf(([x, y]) => sk([x, y]) === set2)),
      wide: null
    };
    const byType = Object.fromEntries(Object.keys(real).map(k => [k, real[k] ?? guess[k] ?? null]));
    const fmt = v => (v >= 100 ? `${Math.round(v)}倍` : `${v.toFixed(1)}倍`);
    const lines = [['3連単', 'trifecta'], ['2車単', 'exacta'], ['3連複', 'trio']].filter(([, k]) => byType[k]).map(([lab, k]) => `${lab} ${fmt(byType[k])}${real[k] ? '' : '(推定)'}`);
    return lines.length ? { at: extra.odds.at ?? '', lines, byType } : null;
  })();
  // 誘導員が離れた時点 (記録上はそこで消えるので、その後の動きはこちらで作る)
  const pacerExit = (() => { for (let i = 1; i < fr.length; i++) if (fr[i - 1].p && !fr[i].p) return { t: fr[i - 1].t, d: fr[i - 1].p[0], l: fr[i - 1].p[1], v: fr[i - 1].p[2] }; return null; })();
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
    const head = `KEIRIN FLOW 予想再生  ${title}${session === 'midnight' ? ' ミッドナイト' : session === 'night' ? ' ナイター' : ''}${girls ? ' ガールズ' : ''}`;
    outlined(head, W / 2, 50, fitSize(head, W - 80, 34), '#ffffff', '#7f1d1d');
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
    rec.ranking.slice(0, 3).forEach((r, i) => {
      const y = VIEW.y + 150 + i * 62;
      ctx.fillStyle = '#1e40af'; roundRect(60, y - 25, W - 120, 52, 8); ctx.fill();
      ctx.fillStyle = '#fde047'; ctx.font = `900 26px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(`${i + 1}着`, 78, y + 1);
      chip(r.n, 150, y - 18, 36);
      ctx.fillStyle = '#fff'; ctx.font = `800 26px ${FONT}`; ctx.textAlign = 'left'; ctx.fillText(String(names[r.n] ?? `${r.n}番`), 200, y + 1);
    });
    let y = VIEW.y + 150 + 3 * 62;
    ctx.fillStyle = '#cbd5e1'; ctx.font = `700 22px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(`4着以下: ${rec.ranking.slice(3).map(r => `${r.n}${surname(names[r.n]) || ''}`).join(' ')}`, 70, y); y += 34;
    if (rec.kimarite) { ctx.fillStyle = '#e2e8f0'; ctx.font = `700 24px ${FONT}`; ctx.fillText(`決まり手: ${rec.kimarite}`, 70, y); y += 38; }
    // この決着の配当の目安 (オッズを入れていれば) と、AIの買い目が当たったか
    const res3 = rec.ranking.slice(0, 3).map(r => r.n);
    if (payout) {
      ctx.fillStyle = '#86efac'; ctx.font = `800 24px ${FONT}`;
      wrap(`この決着の配当 (${payout.at}時点): ${payout.lines.join(' / ')}`, 22).slice(0, 3).forEach(row => { ctx.fillText(row, 70, y); y += 34; });
    } else { ctx.fillStyle = '#94a3b8'; ctx.font = `600 18px ${FONT}`; ctx.fillText('オッズを入れると、配当の目安も出ます', 70, y); y += 30; }
    if (extra.betKeys?.keys?.length) {
      const hit = extra.betKeys.keys.some(k => betHits(extra.betKeys.type, k, res3));
      const pay = hit && payout?.byType?.[extra.betKeys.type];
      ctx.fillStyle = hit ? '#fde047' : '#fca5a5'; ctx.font = `900 25px ${FONT}`;
      wrap(`AIの買い目 ${extra.bets} → ${hit ? `的中！${pay ? ` 払戻の目安 ${Math.round(pay * 100).toLocaleString()}円 (各100円・計${extra.betKeys.keys.length * 100}円)` : ''}` : '外れ'}`, 21).slice(0, 4).forEach(row => { ctx.fillText(row, 70, y); y += 34; });
    }
    ctx.fillStyle = '#94a3b8'; ctx.font = `600 16px ${FONT}`; ctx.fillText('AIが予想した展開の1つを再生したものです (実際の結果ではありません)', 70, VIEW.y + VIEW.h - 50);
    ctx.globalAlpha = 1;
  };

  // ---- 音: 打鐘の鐘 (ジャン) と歓声。録画にも入るよう、録画用の出口にもつなぐ
  const sound = (() => {
    const C = window.AudioContext || window.webkitAudioContext;
    let ctx = audioCtx;
    try { if (!ctx && C) ctx = new C(); } catch { ctx = null; }
    if (!ctx) return { update() {}, stream: null, pause() {}, resume() {}, stop() {}, setOn() {} };
    ctx.resume?.();
    const master = ctx.createGain(); master.gain.value = 0.9;
    const dest = ctx.createMediaStreamDestination ? ctx.createMediaStreamDestination() : null;
    master.connect(ctx.destination); if (dest) master.connect(dest);
    // 歓声: ざわめき (ノイズを帯域で絞る) の大きさを場面で変える
    const len = ctx.sampleRate * 2, buf = ctx.createBuffer(1, len, ctx.sampleRate), ch = buf.getChannelData(0);
    let last = 0; for (let i = 0; i < len; i++) { last = 0.97 * last + 0.03 * (Math.random() * 2 - 1); ch[i] = last * 6 + (Math.random() * 2 - 1) * 0.15; }
    const noise = ctx.createBufferSource(); noise.buffer = buf; noise.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 900; bp.Q.value = 0.6;
    const crowd = ctx.createGain(); crowd.gain.value = 0;
    noise.connect(bp); bp.connect(crowd); crowd.connect(master); noise.start();
    let ringing = false, nextBell = 0, cheered = false, on = true;
    const strike = at => {
      [880, 1760, 2640, 3520].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain(), d2 = 0.5 / (i + 1);
        o.type = i ? 'triangle' : 'sine'; o.frequency.setValueAtTime(f * 1.12, at);
        g.gain.setValueAtTime(0.16 / (i + 1), at); g.gain.exponentialRampToValueAtTime(0.0001, at + d2);
        o.connect(g); g.connect(master); o.start(at); o.stop(at + d2 + 0.05);
      });
    };
    return {
      stream: dest?.stream ?? null,
      setOn(v) { on = v; master.gain.setTargetAtTime(v ? 0.9 : 0, ctx.currentTime, 0.05); },
      update(r4, t, running) {
        if (!running) { crowd.gain.setTargetAtTime(0.02, ctx.currentTime, 0.3); return; }
        // 打鐘から最終ホームまで鐘を連打
        ringing = r4 <= 600 && r4 > 400;
        if (ringing && ctx.currentTime >= nextBell) { strike(ctx.currentTime + 0.01); nextBell = ctx.currentTime + 0.21 / Math.max(0.5, speed); }
        // ミッドナイトは無観客: 歓声なし (風の音だけ小さく)
        const lv = noCrowd ? 0.015 : r4 > 770 ? 0.05 : r4 > 600 ? 0.08 : r4 > 400 ? 0.13 : r4 > 200 ? 0.2 : r4 > 0 ? 0.32 : 0.22;
        crowd.gain.setTargetAtTime(lv * (!noCrowd && t >= t1 && t < t1 + 3 ? 1.6 : 1), ctx.currentTime, 0.4);
        bp.frequency.setTargetAtTime(r4 > 200 ? 900 : 1300, ctx.currentTime, 0.5);
        if (!cheered && t >= t1) { cheered = true; }
      },
      reset() { cheered = false; nextBell = 0; },
      pause() { ctx.suspend?.(); }, resume() { ctx.resume?.(); },
      stop() { try { noise.stop(); } catch { /* 止まっていればよい */ } if (!audioCtx) ctx.close?.(); else crowd.gain.value = 0; }
    };
  })();
  // ---- 実況の読み上げ (端末の声)。録画には入らない
  const synth = window.speechSynthesis;
  let voiceOn = !!synth, soundOn = true;
  const voice = (() => { try { const vs = synth?.getVoices?.() ?? []; return vs.find(v => /ja/i.test(v.lang) && /Kyoko|Otoya|Hattori|O-Ren|Google/.test(v.name)) ?? vs.find(v => /ja/i.test(v.lang)) ?? null; } catch { return null; } })();
  const speak = text => {
    if (!voiceOn || !synth || !text) return;
    try {
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text.replace(/\n/g, '、').replace(/[()（）]/g, ' '));
      u.lang = 'ja-JP'; if (voice) u.voice = voice;
      u.rate = Math.min(2, 1.18 * Math.max(1, speed)); u.pitch = 1.12; u.volume = 1;
      synth.speak(u);
    } catch { /* 読み上げできない端末 */ }
  };

  // ---- 1コマ描く
  let lastNow = performance.now(), raf = 0, rec2 = null, curCap = null, capStart = 0;
  // ゴール前はスローに (接戦が見えるように)。1着の0.8秒前から、3着が入るまで
  const t1 = rec.ranking[0]?.t ?? Infinity, t3 = rec.ranking[2]?.t ?? t1;
  const slowFrom = t1 - 0.8, slowTo = Math.min(t3, t1 + 1.2) + 0.3;
  const slowAt = t => (t >= slowFrom && t <= slowTo ? 0.35 : 1);
  let perfT = 0, perfN = 0;
  const tick = now => {
    const dt = Math.min(0.1, (now - lastNow) / 1000); lastNow = now;
    // 重い端末では、3Dを描く大きさを自動で下げる (2秒ごとに見直し)
    perfT += dt; perfN++;
    if (perfT > 2) {
      const ms = perfT / perfN * 1000; perfT = 0; perfN = 0;
      if (ms > 38 && quality > 0.55) { quality = Math.round((quality - 0.15) * 100) / 100; renderer.setSize(Math.round(W * quality), Math.round(VIEW.h * quality), false); }
    }
    if (playing) {
      if (introLeft > 0) introLeft -= dt;
      else if (!ended) { playT += dt * speed * slowAt(playT); if (playT >= lastT) { playT = lastT; ended = true; } }
      else endHold += dt;
    }
    const { a, b, k } = frameAt(playT);
    // 選手
    const pos = [];
    const bm = new Map(b.r.map(x => [x[0], x]));
    for (const ra of a.r) {
      const rb = bm.get(ra[0]) ?? ra;
      const d = lerp(ra[1], rb[1], k), lane0 = lerp(ra[2], rb[2], k);
      const m = riders.get(ra[0]);
      // 横の動きは、見た目だけ少しなめらかにする (計算の細かい左右のゆれで、ふらついて見えないように)
      if (m.laneS == null || Math.abs(lane0 - m.laneS) > 14) m.laneS = lane0;
      else m.laneS += (lane0 - m.laneS) * (1 - Math.exp(-dt * Math.max(1, speed) * 7));
      const lane = m.laneS;
      // ギア比約3.9・車輪1周2.1m → 1回転で約8.2m進む
      const v = lerp(ra[3], rb[3], k);
      const acc = (rb[3] - ra[3]) * FPS;
      const sp = Math.max(0, Math.min(1, (acc - 0.35) * 1.6)) * (v > 13 ? 1 : 0);
      m.sprint = (m.sprint ?? 0) + (sp - (m.sprint ?? 0)) * Math.min(1, dt * 4);
      const p = place(m, d, lane, d / 8.2 * Math.PI * 2, m.sprint);
      pos.push({ n: ra[0], d, p, w: laneToW(lane), v });
    }
    if (a.p) { pacer.g.visible = true; place(pacer, lerp(a.p[0], (b.p ?? a.p)[0], k), lerp(a.p[1], (b.p ?? a.p)[1], k), a.p[0] / 8.2 * Math.PI * 2); }
    else {
      // 誘導員は消さずに、内側へ下がりながら速度を落として離れていく (4秒)
      const ex = pacerExit && playT - pacerExit.t;
      if (pacerExit && ex >= 0 && ex < 4) {
        const v = Math.max(4, pacerExit.v - 2.2 * ex);
        const d = pacerExit.d + (pacerExit.v + v) / 2 * ex;
        pacer.g.visible = true; place(pacer, d, pacerExit.l - 6 * ex, d / 8.2 * Math.PI * 2);
      } else pacer.g.visible = false;
    }
    // カメラ1 (ふだん): 9車が全部入るように、内側 (芝) の高いところから集団全体を追う。
    //   集団の長さに合わせて引き、位置はバンクに沿った距離でなめらかにして、速さの分だけ前に補正する
    // カメラ2 (ゴール前): バンクの外側・ゴール線の少し先から、内側のゴール線を狙う (接戦が見えるように)
    const order = [...pos].sort((x, y) => y.d - x.d);
    const leadD = order[0].d;
    const field = order.filter(x => leadD - x.d < 90 && x.d < rec.total + 25);
    const all = field.length >= 2 ? field : order;
    const dMax = all[0].d, dMin = all[all.length - 1].d;
    const spd = all.reduce((s2, x) => s2 + x.v, 0) / all.length;
    const rem = lerp(a.rem, b.rem, k);
    const rem4 = rem / rec.lapScale;
    const K = 3;
    const sk = 1 - Math.exp(-dt * K * Math.max(1, speed));
    const centerD = (dMax + dMin) / 2, span = dMax - dMin;
    if (cam.d == null || Math.abs(centerD - cam.d) > 60) Object.assign(cam, { d: centerD, span, fin: 0 });
    cam.d += (centerD - cam.d) * sk; cam.span += (span - cam.span) * (1 - Math.exp(-dt * 1.5));
    const half = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.min(1, camera.aspect);
    const dist = Math.max(15, Math.min(70, (cam.span / 2 + 4.5) / half));
    const elev = THREE.MathUtils.degToRad(19);
    const cp = track.at(cam.d + spd / K, 3.6);
    const followPos = new THREE.Vector3(cp.x - cp.ox * dist * Math.cos(elev) - cp.tx * dist * 0.12, cp.y + dist * Math.sin(elev), cp.z - cp.oz * dist * Math.cos(elev) - cp.tz * dist * 0.12);
    const followLook = new THREE.Vector3(cp.x + cp.tx * 2 + cp.ox * 1.5, cp.y + 1.6, cp.z + cp.tz * 2 + cp.oz * 1.5);
    // ゴール前のカメラ: 外側の柵の上、ゴール線の6m先から、線の少し手前を見る
    const finishing = (rem4 < 48 && dMax > rec.total - 60 && playT < t3 + 1.2) || (playT >= t1 - 0.5 && playT < t3 + 1.2);
    cam.fin = finishing ? 1 : 0; // テレビ中継のように、カメラはパッと切り替える
    let camPos3 = followPos, camLook3 = followLook;
    if (cam.fin > 0.01) {
      const fp = track.at(rec.total + 6, 7.6 + 6);
      const fl = track.at(Math.max(rec.total - 28, Math.min(rec.total + 10, leadD - 2)), 2.6); // 先頭を追って振り、ゴール線を横切る瞬間を正面に
      const finPos = new THREE.Vector3(fp.x, fp.y + 4.4, fp.z), finLook = new THREE.Vector3(fl.x, fl.y + 0.7, fl.z);
      camPos3 = followPos.clone().lerp(finPos, cam.fin); camLook3 = followLook.clone().lerp(finLook, cam.fin);
      camera.fov = 40 - 12 * cam.fin; camera.updateProjectionMatrix();
    } else if (camera.fov !== 40) { camera.fov = 40; camera.updateProjectionMatrix(); }
    camera.position.copy(camPos3); camera.lookAt(camLook3);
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
    if (cap !== curCap) { curCap = cap; capStart = now2; if (cap && playing && introLeft <= 0) speak(cap.say ?? cap.text); }
    sound.update(rem4, playT, playing && introLeft <= 0 && !ended);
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
  const setPlaying = v => { playing = v; playBtn.textContent = v ? '❚❚' : '▶'; playBtn.setAttribute('aria-label', v ? '一時停止' : '再生'); if (v) { sound.resume(); synth?.resume?.(); } else { sound.pause(); synth?.cancel(); } };
  const restart = () => { playT = startT(); introLeft = 3.2; ended = false; endHold = 0; cam.d = null; curCap = null; sound.reset?.(); synth?.cancel(); setPlaying(true); };
  root.addEventListener('click', e => {
    if (e.target.closest('.th-close')) { close(); return; }
    if (e.target.closest('.th-play')) { if (ended) restart(); else setPlaying(!playing); return; }
    if (e.target.closest('.th-restart')) { restart(); return; }
    const sp = e.target.closest('.th-speed');
    if (sp) { speed = speed === 1 ? 2 : speed === 2 ? 0.5 : 1; sp.textContent = `${speed}x`; return; }
    const fb = e.target.closest('.th-from');
    if (fb) { fromStart = !fromStart; fb.textContent = fromStart ? '最初から' : '見どころ'; captions = buildCaptions(rec, setup, startT(), { readNames }); restart(); return; }
    const vb = e.target.closest('.th-voice');
    if (vb) {
      // 🔊名前 → 🔊車番 (名前の読み間違いを避ける) → 🔇 の順に切り替え
      if (soundOn && readNames) readNames = false;
      else if (soundOn) { soundOn = false; readNames = true; }
      else soundOn = true;
      try { localStorage.setItem('keirin-flow:th-names', readNames ? '1' : '0'); } catch { /* 覚えられなくても動く */ }
      voiceOn = soundOn && !!synth; sound.setOn(soundOn); if (!voiceOn) synth?.cancel();
      captions = buildCaptions(rec, setup, startT(), { readNames }); curCap = null;
      vb.textContent = !soundOn ? '🔇' : readNames ? '🔊名前' : '🔊車番';
      vb.setAttribute('aria-pressed', String(soundOn));
      msg(!soundOn ? '音を消しました' : readNames ? '実況: 名前で読みます' : '実況: 車番だけで読みます (名前の読み間違いを避ける)');
      if (soundOn && !synth) msg('この端末は実況の読み上げに対応していません (鐘と歓声だけ鳴ります)');
      return;
    }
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
      const vs = out.captureStream(FPS);
      const tracks = [...vs.getVideoTracks(), ...(sound.stream?.getAudioTracks() ?? [])];
      rec2 = new MediaRecorder(new MediaStream(tracks), type ? { mimeType: type, videoBitsPerSecond: 6_000_000 } : undefined);
    } catch { msg('この端末では録画できません'); rec2 = null; return; }
    chunks = [];
    rec2.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
    rec2.onstop = saveRecording;
    rec2.start(500);
    root.querySelector('.th-rec').textContent = '■止める';
    root.classList.add('is-rec');
    msg('録画中… (鐘と歓声は入ります。実況の声は端末の仕組み上、動画には入りません)');
    restart();
  }
  function stopRecording() {
    if (!rec2) return;
    const r = rec2; rec2 = null;
    try { r.stop(); } catch { /* 止まっていればよい */ }
    root.querySelector('.th-rec').textContent = '●録画';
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
    synth?.cancel(); sound.stop();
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
