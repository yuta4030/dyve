// 振り返り：ボード（いまの画面と、リセットで履歴に入った一枚ずつ）が一日どう動いたかを、記録から数える
// 状態には持たない（画面へまるごと流すので重くしない）。履歴を開いたときに、記録を頭から読んで作る
//
// 一枚のボード：{ era, from, to, stats, says, conc, lanes }
//   era：履歴の区切り（リセットの seq）。いまの画面は null
//   stats：{ asks（人が答えた問い）, done（「終了」で終えたターン：done と言ったか、人に聞いていることも計画の残りもなく終えた）, plan（計画の済んだ項目）, max・avg（同時に動いていた数の最大と、動いていたあいだの平均）, says（人の発言）, tok（トークン { in, out, cr, cw }） }
//   says：人の発言の時刻。conc：同時に動いていた数が変わった時刻と数 [[時刻, 数]…]
//   lanes：段の並び。段ごとにセッションが並ぶ { id, sym, name, room, lives, runs, acts }
//     lives：生きていたあいだ（最初に動いてから人が畳むまで。また動くか広げれば、次の一続き）[[始め, 終わり]…]
//     before：ボードを始める（前のリセットの）前から続いていた（lives・runs は始まりで切ってある）
//     runs：答えていたあいだ。acts：10 分ごとの出来事（道具を使った・答えを書いた）の数 { 区切りの始まりの時刻: 数 }
//   時刻はすべてミリ秒
export const BUCKET = 10 * 60 * 1000;
const ZERO = () => ({ in: 0, out: 0, cr: 0, cw: 0 });

export function review(records, state, now = Date.now()) {
  // 一枚の始まりは、その前のリセットの時刻（いちばん古い一枚は始まりを決めない）
  const hs = state.history ?? [], resetAt = (i) => (i >= 0 ? Date.parse(hs[i].at) : null);
  const boards = [{ era: null, sessions: state.sessions.filter((x) => !x.hidden).map((x) => x.id), says: chatSays(state.chat), start: resetAt(hs.length - 1), to: now }];
  hs.forEach((h, i) => boards.push({ era: h.seq, sessions: h.sessions, says: chatSays(h.chat), start: resetAt(i - 1), to: Date.parse(h.at) }));
  return boards.map((b) => board(records, state, b));
}

const chatSays = (chat) => (chat ?? []).filter((c) => c.say != null).map((c) => c.say);

function board(records, state, { era, sessions, says, start, to }) {
  const ids = new Set(sessions), sayIds = new Set(says);
  const per = new Map(sessions.map((id) => [id, { id, lives: [], runs: [], acts: {}, live: null, run: null, plan: null, left: 0, asking: false, fin: false }]));
  const stats = { asks: 0, done: 0, plan: 0, max: 0, avg: 0, says: 0, tok: ZERO() };
  const sayAt = [];
  for (const r of records) {
    const t = Date.parse(r.at);
    if (t > to) break;
    // セッションからの伝言（relay）は、人の発言に数えない
    if (r.kind === "say" && sayIds.has(r.seq)) { if (r.by == null) { sayAt.push(t); stats.says++; } continue; }
    if (!ids.has(r.session)) continue;
    const x = per.get(r.session);
    switch (r.kind) {
      case "turn":
        if (r.says?.length) x.fin = false;
        if (x.run == null) x.run = t;
        if (x.live == null) x.live = t;
        break;
      case "end":
        if (x.run != null) { x.runs.push([x.run, t]); x.run = null; }
        if (r.tok) for (const k of Object.keys(stats.tok)) stats.tok[k] += r.tok[k] ?? 0;
        if (!r.error && !r.stopped && (x.fin || (!x.asking && !x.left))) stats.done++;
        break;
      case "fold":
        // 畳んだら一続きを閉じる。広げたら、また生きている
        if (r.on && x.live != null && x.run == null) { x.lives.push([x.live, t]); x.live = null; }
        if (!r.on && x.live == null) x.live = t;
        break;
      case "step":
        if (r.what === "think") break;
        { const k = Math.floor(t / BUCKET) * BUCKET; x.acts[k] = (x.acts[k] ?? 0) + 1; }
        break;
      case "asks":
        stats.asks += r.answers?.length ?? 0;
        x.asking = !!r.questions?.length;
        break;
      case "done":
        x.fin = true;
        break;
      case "plan":
        x.plan = (r.items ?? []).filter((it) => it?.status === "done").length;
        x.left = (r.items ?? []).filter((it) => it?.status !== "done").length;
        break;
      case "tree":
        x.plan = (r.groups ?? []).flatMap((g) => g?.items ?? []).filter((it) => it?.done).length;
        break;
    }
  }
  // ボードの終わり（リセットした時刻か、いま）で、開いたままのものを閉じる
  const xs = [...per.values()];
  for (const x of xs) {
    if (x.run != null) x.runs.push([x.run, to]);
    if (x.live != null) x.lives.push([x.live, to]);
    stats.plan += x.plan ?? 0;
    // ボードを始める前から続いていたものは、始まりで切って印を付ける（軸が前の日に引きずられないように）
    if (start != null && x.lives.some(([a]) => a < start)) {
      x.before = true;
      const cut = (ps) => ps.filter(([, b]) => b > start).map(([a, b]) => [Math.max(a, start), b]);
      x.lives = cut(x.lives);
      x.runs = cut(x.runs);
    }
  }
  // 同時に動いていた数
  const edges = xs.flatMap((x) => x.runs.flatMap(([a, b]) => [[a, 1], [b, -1]])).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const conc = [];
  let n = 0, busy = 0, area = 0;
  for (let i = 0; i < edges.length; i++) {
    const [t, d] = edges[i];
    if (i && n > 0) { busy += t - edges[i - 1][0]; area += n * (t - edges[i - 1][0]); }
    n += d;
    if (conc.length && conc.at(-1)[0] === t) conc.at(-1)[1] = n;
    else conc.push([t, n]);
    stats.max = Math.max(stats.max, n);
  }
  stats.avg = busy ? Math.round((area / busy) * 10) / 10 : 0;
  // 段：最初に生きた順に、空いているいちばん上の段へ。一つのセッションは、最初から最後の一続きまで一つの段を持つ
  const lanes = [];
  const meta = new Map(state.sessions.map((x) => [x.id, x]));
  for (const x of xs.filter((y) => y.lives.length).sort((p, q) => p.lives[0][0] - q.lives[0][0])) {
    const a = x.lives[0][0];
    let k = lanes.findIndex((l) => l.at(-1).lives.at(-1)[1] < a);
    if (k < 0) { lanes.push([]); k = lanes.length - 1; }
    const m = meta.get(x.id);
    lanes[k].push({ id: x.id, sym: m?.sym ?? "", name: m?.name ?? "", room: m?.room ?? null, lives: x.lives, runs: x.runs, acts: x.acts, ...(x.before ? { before: true } : {}) });
  }
  const times = [...xs.flatMap((x) => x.lives.flat()), ...sayAt];
  return { era, from: times.length ? Math.min(...times) : null, to: times.length ? Math.max(...times) : null, stats, says: sayAt, conc, lanes };
}
