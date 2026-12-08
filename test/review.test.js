import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { review, BUCKET } from "../src/review.js";

// 時刻を決めて記録を足す（分で）
const T0 = Date.parse("2026-12-03T01:00:00Z");
function at(log, min, kind, body) {
  const r = log.add(kind, body);
  r.at = new Date(T0 + min * 60000).toISOString();
  log.mem.at(-1).at = r.at;
  return r;
}
const M = (min) => T0 + min * 60000;

test("振り返り：生きていたあいだ・答えていたあいだ・畳んで開き直した一続き・同時に動いた数・数字", () => {
  const log = new Log();
  at(log, 0, "open", { session: 1, name: "甲" });
  at(log, 0, "open", { session: 2, name: "乙" });
  const s1 = at(log, 0, "say", { text: "やって" });
  at(log, 0, "route", { say: s1.seq, session: 1 });
  at(log, 0, "turn", { session: 1, says: [s1.seq] });
  at(log, 1, "step", { session: 1, what: "tool", text: "Grep" });
  at(log, 2, "step", { session: 1, what: "think", text: "考え" });
  at(log, 3, "step", { session: 1, what: "text", text: "途中" });
  const s2 = at(log, 5, "say", { text: "こっちも" });
  at(log, 5, "route", { say: s2.seq, session: 2 });
  at(log, 5, "turn", { session: 2, says: [s2.seq] });
  at(log, 6, "plan", { session: 1, items: [{ text: "a", status: "done" }, { text: "b", status: "doing" }] });
  at(log, 8, "asks", { session: 2, questions: [], answers: [{ title: "q", answer: "はい" }] });
  at(log, 10, "end", { session: 1, result: "答え", tok: { in: 10, out: 2, cr: 100, cw: 5 } });
  at(log, 20, "end", { session: 2, result: "答え", tok: { in: 1, out: 1, cr: 1, cw: 1 } });
  at(log, 21, "done", { session: 2 });
  at(log, 30, "fold", { session: 1, on: true });
  // 畳んだものに、また話しかけた
  at(log, 40, "turn", { session: 1, says: [] });
  at(log, 50, "end", { session: 1, result: "続き" });
  const [now] = review(log.records(), log.state, M(60));
  assert.equal(now.era, null);
  const x1 = now.lanes.flat().find((x) => x.id === 1), x2 = now.lanes.flat().find((x) => x.id === 2);
  assert.deepEqual(x1.lives, [[M(0), M(30)], [M(40), M(60)]]);
  assert.deepEqual(x1.runs, [[M(0), M(10)], [M(40), M(50)]]);
  // 考えは数えない
  assert.equal(x1.acts[Math.floor(M(0) / BUCKET) * BUCKET], 2);
  assert.deepEqual(x2.lives, [[M(5), M(60)]]);
  // 二つは重なっているので別の段
  assert.equal(now.lanes.length, 2);
  assert.deepEqual(now.stats, { asks: 1, done: 1, plan: 1, max: 2, avg: 1.2, says: 2, tok: { in: 11, out: 3, cr: 101, cw: 6 } });
  assert.deepEqual(now.conc, [[M(0), 1], [M(5), 2], [M(10), 1], [M(20), 0], [M(40), 1], [M(50), 0]]);
  assert.deepEqual(now.says, [M(0), M(5)]);
});

test("振り返り：閉じたセッションの段は、あとから始まったセッションが使う。リセットした一枚は履歴に分かれる", () => {
  const log = new Log();
  for (const [id, a, b] of [[1, 0, 10], [2, 20, 30]]) {
    at(log, a, "open", { session: id, name: `s${id}` });
    const s = at(log, a, "say", { text: "やって" });
    at(log, a, "route", { say: s.seq, session: id });
    at(log, a, "turn", { session: id, says: [s.seq] });
    at(log, b, "end", { session: id, result: "答え" });
    at(log, b + 1, "fold", { session: id, on: true });
  }
  const reset = at(log, 40, "reset", {});
  log.state.history.at(-1).at = reset.at;
  const [now, era] = review(log.records(), log.state, M(50));
  assert.equal(now.from, null);
  assert.equal(era.era, reset.seq);
  assert.equal(era.lanes.length, 1);
  assert.deepEqual(era.lanes[0].map((x) => x.id), [1, 2]);
});

test("振り返り：前のリセットより前から続くセッションは、始まりで切って before を付ける（軸はリセットの時刻から）", () => {
  const log = new Log();
  at(log, 0, "open", { session: 1, name: "長い" });
  const s = at(log, 0, "say", { text: "やって" });
  at(log, 0, "route", { say: s.seq, session: 1 });
  at(log, 0, "turn", { session: 1, says: [s.seq] });
  // 動いているあいだにリセットした（動いているものは外れない）
  const reset = at(log, 700, "reset", {});
  at(log, 710, "end", { session: 1, result: "答え" });
  log.state.history.at(-1).at = reset.at;
  const s2 = at(log, 720, "say", { text: "続き" });
  at(log, 720, "route", { say: s2.seq, session: 1 });
  at(log, 720, "turn", { session: 1, says: [s2.seq] });
  at(log, 730, "end", { session: 1, result: "答え" });
  const [now] = review(log.records(), log.state, M(740));
  const x = now.lanes.flat().find((y) => y.id === 1);
  assert.equal(x.before, true);
  assert.equal(now.from, M(700));
  assert.deepEqual(x.runs, [[M(700), M(710)], [M(720), M(730)]]);
});
