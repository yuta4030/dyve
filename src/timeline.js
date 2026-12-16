// タイムライン：実施に移したパネルを、いつどの slot で動かすかを計算で並べる（門番と画面が同じものを使う）
//   セッションの段階（stage）：prep（人が実施に移し、セッションがやるだけまで準備している）・ready（やるだけ。見込みがある）・
//   run（門番が動かした）・back（実施で、終えずに止まった）・done（実施で終えた）
//   見込み（ready）：{ min（分）, tok（トークン）, after（先に済んでいてほしいセッションの番号）}
//   順番と条件は計画のエージェントが書いたもの（lineup）に従い、時刻と枠に詰めるのは計算でする（並べ直すたびに揺れないように）。
//   lineup がなければ、やるだけになった順と、パネルが知らせた前後だけで並べる

// 数えるトークン：入力・出力・キャッシュに書いた分（キャッシュから読んだ分は数えない。軽く、枠の減り方にほとんど効かないため）
export const spent = (t) => (t ? (t.in ?? 0) + (t.out ?? 0) + (t.cw ?? 0) : 0);

// 比に使う実績：実施が済んだもの（done）の直近 CALIB 件（戻った・計画に戻したものは、途中までなので使わないが、記録には残す）
export const CALIB = 40;
const recent = (calib) => (calib ?? []).filter((c) => !c.out || c.out === "done").slice(-CALIB);

// 見込みに掛ける比（実際 ÷ 見込み）。直近の実施から中央値を取る（まだなければ 1）
export function ratio(calib, k) {
  const rs = recent(calib).filter((c) => c.est?.[k] > 0 && c.act?.[k] > 0).map((c) => c.act[k] / c.est[k]).sort((a, b) => a - b);
  if (!rs.length) return 1;
  const m = rs.length >> 1;
  return rs.length % 2 ? rs[m] : (rs[m - 1] + rs[m]) / 2;
}

// 見込みの比を一行にする（セッションが次の見積もりに使う）
export function calibText(state) {
  const n = recent(state.calib).length;
  if (!n) return "まだ実績がない";
  const f = (k) => `×${(Math.round(ratio(state.calib, k) * 10) / 10).toFixed(1)}`;
  return `直近 ${n} 件の実施では、実際は見込みの時間 ${f("min")}・トークン ${f("tok")} だった`;
}

// 1% あたりのトークン（5h 枠の減り方の実績から。まだなければ null）
export const perPct = (rate) => (rate?.pct > 0 && rate.tok > 0 ? rate.tok / (rate.pct * 100) : null);

// 枠の線（5h 枠の使った割合 %）：設定の keep（計画に残す割合）の残り
export const capOf = (settings) => 100 - (settings?.keep ?? 25);

// 実施の外（計画の側）の減り方：直近 BURN 分に、実施中でないセッションが使ったトークン（1 分あたり）
export const BURN = 30;
export const burnRate = (state, now) => (state.burn ?? []).filter((b) => b.at > now - BURN * MIN && b.at <= now).reduce((a, b) => a + b.tok, 0) / BURN;

const MIN = 60000;

// 人の出番が残っているか：画面に質問が出ている・計画の人がやる項目が残っている
// 前後で待たないもの：実施に移っていない（stage がない）パネル。タイムラインは実施に移ったものしか並べないので、待つ先にならない
export const unstaged = (state, ids) => (ids ?? []).filter((id) => { const y = state.sessions.find((z) => z.id === id); return y && !y.hidden && !y.stage; });
// 戻ったものを残す長さ（分）
const BACK = 6 * 60;
// 止まったわけを一行に
export function stopText(stop) {
  if (!stop) return "";
  if (stop.ask) return `${stop.panel ? "パネルに聞いた" : "人に聞いた"}：${stop.ask.join("・")}`;
  if (stop.human) return `人の出番：${stop.human.join("・")}`;
  if (stop.error) return `失敗：${stop.error}`;
  if (stop.stopped) return "止めた";
  return String(stop.result ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
}
// 人にやらないでほしいこと（「しない：…」の人がやる項目）。済むものではないので、人の出番には数えない
export const dont = (it) => /^しない[:：]/.test(String(it?.text ?? ""));
// 実施の前に人の手が要る項目：済んでいない人がやる項目のうち、後ろにまだ済んでいない人以外の項目（実施を待つ項目など）があるもの。
// 実施のあとに人がやる項目（マージ・リリースなど、計画の終わりに並ぶもの）は流すのを止めない
export const humanBefore = (x) => {
  const plan = x.plan ?? [];
  const last = plan.findLastIndex((it) => it.who !== "human" && it.status !== "done");
  // 「しない：…」（人にやらないでほしいこと）は済むものではないので数えない
  return plan.filter((it, i) => i < last && it.who === "human" && it.status !== "done" && !dont(it)).map((it) => it.text);
};
export const blocked = (x) => !!x.asks || humanBefore(x).length > 0;

// 実施中のものが見込みを過ぎたら、少し先に終わるとみなす
const OVER = 5;

// 並べる。now はミリ秒、slots は同時に動かせる数
// 返すもの：{ now, slots, blocks, pins, order, reset, cap }
//   blocks：{ session, sym, name, slot, s, e, kind（run・ready・wait・hold）, min, tok, why }（s・e はミリ秒。hold は人が戻るまで流さないもの。why は計画のエージェントの理由）
//   pins：人の出番 { session, sym, at, kind（ask・human） }
//   order：門番が動かしてよい順（やるだけで、人の出番も前のものも片づいていて、いま始められるもの）
//   reset：5h 枠の戻る時刻（ミリ秒）。cap：線を越える見込みの時刻（ミリ秒。実績がないか、越えなければ null）
//   reserve：計画のエージェントが空けておく枠 { n, for }（なければ null）
export function lay(state, now = Date.now(), slots = 3, capPct = null) {
  const shownS = state.sessions.filter((x) => !x.hidden);
  const rt = ratio(state.calib, "min"), rk = ratio(state.calib, "tok");
  const free = Array.from({ length: Math.max(1, slots) }, () => now);
  const blocks = [], pins = [];
  const at = (x) => Date.parse(x.go?.at ?? "") || now;
  // 実施中：始めた時刻から見込みの長さ
  for (const x of shownS.filter((y) => y.stage === "run").sort((a, b) => at(a) - at(b))) {
    const min = Math.max(1, Math.round((x.ready?.min ?? 30) * rt)), tok = Math.round((x.ready?.tok ?? 0) * rk);
    const s = at(x), e = Math.max(s + min * MIN, now + OVER * MIN);
    let i = free.indexOf(Math.min(...free));
    if (free[i] > now) { free.push(now); i = free.length - 1; }
    free[i] = e;
    blocks.push({ session: x.id, sym: x.sym, name: x.name, slot: i, s, e, kind: "run", min, tok, left: Math.max(0, tok - (x.go?.tok ?? 0)) });
  }
  // やるだけ：計画のエージェントの順（いま流すものを先に）、なければやるだけになった順。前のものが済む順に置く（前後の輪は、この順で切る）
  const lu = state.lineup;
  const pos = (x) => { const i = lu?.order?.indexOf(x.id) ?? -1; return (lu?.now?.includes(x.id) ? -1e6 : 0) + (i < 0 ? 1e5 + (x.ready?.seq ?? 0) : i); };
  const ready = shownS.filter((y) => y.stage === "ready").sort((a, b) => pos(a) - pos(b) || (a.ready?.seq ?? 0) - (b.ready?.seq ?? 0));
  const ids = new Set(ready.map((x) => x.id));
  const placed = new Map(blocks.map((b) => [b.session, b]));
  // 前後：パネルが知らせたものと、計画のエージェントが書いたもの
  const extra = (x) => (lu?.after ?? []).filter((a) => a.session === x.id).flatMap((a) => a.after);
  const waits = (x) => [...new Set([...(x.ready?.after ?? []), ...extra(x)])].filter((id) => id !== x.id && shownS.some((y) => y.id === id && y.stage && y.stage !== "done" && y.stage !== "back"));
  // 人が戻るまで流さない（計画が OFF のあいだ）
  const hold = (x) => !state.mode?.plan && !!lu?.hold?.includes(x.id);
  const whyOf = (x) => lu?.why?.find((w) => w.session === x.id)?.text ?? "";
  const order = [];
  const reset = Number.isFinite(state.quota?.fiveAt) ? state.quota.fiveAt * 1000 : null;
  let rest = [...ready];
  while (rest.length) {
    // 前のものがみな置かれたもの（なければ、輪なので頭のものを置く）
    // （準備中で、まだタイムラインにないものは待たずに置く。始めるのはそれが済んでから）
    const x = rest.find((y) => waits(y).every((id) => placed.has(id) || !ids.has(id))) ?? rest[0];
    rest = rest.filter((y) => y !== x);
    const min = Math.max(1, Math.round((x.ready?.min ?? 30) * rt)), tok = Math.round((x.ready?.tok ?? 0) * rk);
    let after = Math.max(now, ...waits(x).map((id) => placed.get(id)?.e ?? now));
    // 始められる時刻がいちばん早い枠。並べば、空くのがいちばん遅い枠（前のものを待つあいだ、ほかの枠を空けておく）
    const pick = () => {
      let k = 0;
      for (let j = 1; j < free.length; j++) {
        const sj = Math.max(free[j], after), sk = Math.max(free[k], after);
        if (sj < sk || (sj === sk && free[j] > free[k])) k = j;
      }
      return k;
    };
    let i = pick(), s = Math.max(free[i], after), e = s + min * MIN;
    // 5h 枠の線（門番と同じ決まり）：戻る前に流すと見込みで線を越えるなら、戻る時刻のあとに置く（門番もそれまで流さない）
    let capWait = false;
    if (capPct != null && (reset == null || s < reset) && capAt(state, [...blocks, { s, e, left: tok }], now, reset, capPct) != null) {
      capWait = true;
      if (reset != null) { after = Math.max(after, reset); i = pick(); s = Math.max(free[i], after); e = s + min * MIN; }
    }
    free[i] = e;
    const human = blocked(x);
    const stop = human ? (x.asks ? x.asks.questions.map((q) => q.title) : humanBefore(x)) : null;
    const b = { session: x.id, sym: x.sym, name: x.name, slot: i, s, e, kind: human ? "wait" : hold(x) ? "hold" : "ready", min, tok, left: tok, ...(whyOf(x) ? { why: whyOf(x) } : {}), ...(stop ? { stop: { [x.asks ? "ask" : "human"]: stop } } : {}), ...(capWait ? { cap: true } : {}) };
    blocks.push(b);
    placed.set(x.id, b);
    if (human) pins.push({ session: x.id, sym: x.sym, at: now, kind: x.asks ? "ask" : "human" });
    // いま始められるか：人の出番がなく、前のものが（タイムラインの上で）残っていない
    if (!human && !hold(x) && !waits(x).length) order.push(x.id);
  }
  // 戻ったもの：実施した時間を、止まったわけと一緒に薄く残す（見込みが黙って消えたように見えないように）。
  // 重ならない枠のうちいちばん左に置く（入らなければ出さない）
  for (const x of shownS.filter((y) => y.stage === "back")) {
    const c = (state.calib ?? []).findLast((k) => k.session === x.id);
    const s = Date.parse(c?.at ?? ""), e = Date.parse(c?.end ?? "");
    if (c?.out !== "back" || !(e > now - BACK * MIN)) continue;
    const i = free.findIndex((_, j) => !blocks.some((b) => b.slot === j && b.s < Math.max(e, s + MIN) && s < b.e));
    if (i < 0) continue;
    blocks.push({ session: x.id, sym: x.sym, name: x.name, slot: i, s, e: Math.max(e, s + MIN), kind: "back", min: c.act?.min ?? 0, tok: c.act?.tok ?? 0, left: 0, why: stopText(c.stop) });
  }
  // 門番の順は、始まる時刻の順（同じなら計画のエージェントの順。いま流すものは先に）
  order.sort((a, b) => (lu?.now?.includes(b) ?? false) - (lu?.now?.includes(a) ?? false) || placed.get(a).s - placed.get(b).s);
  return { now, slots: free.length, blocks, pins, order, reset, cap: capAt(state, blocks, now, reset, capPct), proj: projOf(state, blocks, now, reset, capPct), reserve: lu?.reserve ?? null };
}

// 5h 枠の割合の見込み：いまの割合に、実施のブロックの見込みのトークン（見込み × 実績の比）を時間に均したものと、
// 計画の側の減り方の実績を、1 分ずつ足していく。トークンを割合に直すのは 5h 枠の減り方の実績。
// 返すもの：{ cap（線を越える見込みの時刻。越えなければ null）, proj（[{ t, v }] を STEP 分ごと。戻る時刻で 0 に戻す） }
const STEP = 10;
function simulate(state, blocks, now, reset, capPct, end) {
  const per = perPct(state.rate), five = state.quota?.five;
  if (five == null) return { cap: null, proj: [] };
  const line = capPct == null ? null : capPct / 100;
  const proj = [{ t: now, v: five }];
  if (line != null && five >= line) return { cap: now, proj };
  if (!per) return { cap: null, proj };
  const burn = burnRate(state, now);
  let used = five, cap = null, zeroed = false;
  for (let t = now; t < end; t += MIN) {
    // 戻る時刻を過ぎたら、0 から数え直す（線を越えるかは、戻る前だけを見る）
    if (reset != null && !zeroed && t >= reset) { used = 0; zeroed = true; proj.push({ t: reset, v: 0 }); }
    used += burn / per / 100;
    for (const b of blocks) {
      const s = Math.max(b.s, now);
      if (t < s || t >= b.e || b.e <= s) continue;
      used += b.left / ((b.e - s) / MIN) / per / 100;
    }
    if (cap == null && !zeroed && line != null && used >= line) cap = t + MIN;
    if ((t + MIN - now) % (STEP * MIN) === 0) proj.push({ t: t + MIN, v: Math.min(used, 1.5) });
  }
  return { cap, proj };
}
// 線を越える見込みの時刻（戻る時刻を過ぎたら見ない）
function capAt(state, blocks, now, reset, capPct) {
  if (capPct == null) return null;
  const end = Math.min(reset ?? Infinity, now + 12 * 60 * MIN, Math.max(now, ...blocks.map((b) => b.e)));
  return simulate(state, blocks, now, reset, capPct, end).cap;
}
// タイムラインに描く見込みの線：ブロックの終わりか、いまから 4 時間の遅いほうまで（戻る時刻を越えてよい）
function projOf(state, blocks, now, reset, capPct) {
  const end = Math.min(now + 12 * 60 * MIN, Math.max(now + 4 * 60 * MIN, ...blocks.map((b) => b.e)));
  return simulate(state, blocks, now, reset, capPct, end).proj;
}

// 門番が新しく流してよいか：いま動いているものと、流すもの（ids。いま始めるとして）の見込みと、計画の側の減り方を足して、
// 流すものが終わるまでに線を越えないか。線がない（計画が OFF）なら流してよい。減り方の実績がまだなければ、いまの割合だけで決める
export function fits(state, line, ids, capPct) {
  if (capPct == null) return true;
  const five = state.quota?.five;
  if (five == null) return true;
  const bs = line.blocks.filter((b) => b.kind === "run" || ids.includes(b.session))
    .map((b) => (b.kind === "run" ? b : { ...b, s: line.now, e: line.now + b.min * MIN }));
  return capAt(state, bs, line.now, line.reset, capPct) == null;
}
