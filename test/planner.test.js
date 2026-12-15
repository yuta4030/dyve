// 計画のエージェント：出来事が起きたときだけ起き、順番と条件を lineup に書く。門番とタイムラインはそれに従う
import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { lay } from "../src/timeline.js";
import { Planner, apply, boardText, signature } from "../src/planner.js";

// パネルを n 枚開き、実施に移して spec と見込みを出したところまで
function board(n) {
  const log = new Log();
  for (let i = 1; i <= n; i++) {
    log.add("open", { session: i, name: `仕事${i}` });
    const r = log.add("say", { text: `頼み${i}` });
    log.add("route", { say: r.seq, session: i });
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok: 100, spec: `spec${i}` });
  }
  return log;
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test("ボードの様子：やるだけのパネルの spec・見込み・前に書いた順番と理由・人の答えを渡す", () => {
  const log = board(2);
  apply(log, { order: [{ sym: "B", why: "小さい" }, { sym: "A" }], note: "B を先に" });
  const t = boardText(log.state, Date.now(), 3, ["やるだけになった"]);
  assert.match(t, /起きたわけ：やるだけになった/);
  assert.match(t, /A「仕事1」見込み 10 分・100 トークン[\s\S]*spec：spec1/);
  assert.match(t, /順：B・A[\s\S]*B：小さい/);
  // 実施のセッションは並べない
  log.add("open", { session: 3, name: "仕事1", exec: 1 });
  assert.doesNotMatch(boardText(log.state), /C「/);
});

test("lineup：順番・前後・人が戻るまで流さない・いま流す・空けておく枠が、タイムラインと門番の順に効く", () => {
  const log = board(4);
  assert.deepEqual(lay(log.state).order, [1, 2, 3, 4]);
  // 知らない記号は捨てる
  apply(log, { order: [{ sym: "D", why: "急ぎ" }, { sym: "C" }, { sym: "Z" }, { sym: "B" }, { sym: "A" }], after: [{ sym: "B", after: ["C"], why: "C のブランチに乗る" }], hold: ["A"], now: ["C"], reserve: { n: 1, for: ["D"] }, note: "D を先に" });
  const lu = log.state.lineup;
  assert.deepEqual(lu.order, [4, 3, 2, 1]);
  assert.deepEqual(lu.after, [{ session: 2, after: [3], why: "C のブランチに乗る" }]);
  assert.deepEqual(lu.reserve, { n: 1, for: [4] });
  assert.equal(log.state.lineNotes.at(-1).text, "D を先に");
  // 人がいる（計画が ON）あいだは、hold も流す。いま流すものが先、B は C の後
  let line = lay(log.state, Date.now(), 3);
  assert.deepEqual(line.order.slice(0, 2), [3, 4]);
  assert.ok(!line.order.includes(2));
  assert.ok(line.order.includes(1));
  assert.equal(line.blocks.find((b) => b.session === 4).why, "急ぎ");
  assert.deepEqual(line.reserve, { n: 1, for: [4] });
  // 人が抜けたら、hold は流さない
  log.add("mode", { plan: false });
  line = lay(log.state, Date.now(), 3);
  assert.ok(!line.order.includes(1));
  assert.equal(line.blocks.find((b) => b.session === 1).kind, "hold");
});

test("直しの頼みはパネルに計画のエージェントからの頼みとして送り、人への問いはタイムラインに出して、答えは下げて残す", () => {
  const log = board(2), sent = [];
  apply(log, { order: [], revise: [{ sym: "A", text: "見込みが甘い。前の実施は 3 倍かかった" }, { sym: "Z", text: "x" }], ask: [{ title: "まとめる？", options: [{ label: "まとめる", recommended: true }, { label: "別々" }] }], note: "" }, (to, say) => sent.push([to, say]));
  const s = log.state.said.at(-1);
  assert.deepEqual([s.session, s.planner, s.by], [1, true, undefined]);
  assert.deepEqual(sent, [[1, s.id]]);
  assert.equal(log.state.pask.questions[0].title, "まとめる？");
  log.add("panswer", { index: 0, answer: "別々" });
  assert.equal(log.state.pask, null);
  assert.deepEqual(log.state.panswers.map((a) => [a.title, a.answer]), [["まとめる？", "別々"]]);
  assert.match(boardText(log.state), /人の答え[\s\S]*まとめる？：別々/);
});

test("起きるのは印が変わったときだけ。続けて起きた出来事はまとめ、起きているあいだに変わったら終わってからもう一度", async () => {
  const log = new Log();
  const asked = [];
  let hold = null;
  const ask = (text) => { asked.push(text); return new Promise((r) => { hold = () => r({ ok: true, json: { order: [{ sym: "A" }], note: "" } }); }); };
  const p = new Planner({ log, ask, wait: 1 }).start();
  // 実施に移したパネルがなければ起きない
  log.add("open", { session: 1, name: "仕事1" });
  log.add("mode", { run: true });
  await tick();
  assert.equal(asked.length, 0);
  assert.equal(signature(log.state), null);
  log.add("stage", { session: 1, to: "run" });
  await tick();
  assert.equal(asked.length, 0);
  log.add("ready", { session: 1, min: 10, tok: 100, spec: "s" });
  await tick();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /起きたわけ：実施に移したパネルが出た/);
  // 起きているあいだに人がスイッチを切り替えた：終わってからもう一度
  log.add("mode", { plan: false });
  await tick();
  assert.equal(asked.length, 1);
  hold();
  await tick(); await tick();
  assert.equal(asked.length, 2);
  assert.match(asked[1], /人がスイッチを切り替えた/);
  hold();
  await tick();
  // 変わらなければ起きない（lineup を書いても印は変わらない）
  log.add("quota", { five: 0.1, fiveAt: 2000000000 });
  await tick();
  assert.equal(asked.length, 2);
  // 読めなかったときは、順番と条件は前のまま、読めなかったことだけを流れに残す
  const before = log.state.lineup;
  const p2 = new Planner({ log, ask: async () => ({ ok: false, error: "返らなかった" }), wait: 1 });
  await p2.run();
  assert.deepEqual(log.state.lineup, before);
  assert.equal(log.state.lineNotes.at(-1).error, true);
  p.stop();
});
