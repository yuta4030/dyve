import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { lay, ratio, calibText, spent } from "../src/timeline.js";
import { answer } from "../src/mcp.js";

const M = 60000;
// セッションを開いて、実施に移して、見込みを出したところまで
function board(n) {
  const log = new Log();
  for (let i = 1; i <= n; i++) {
    log.add("open", { session: i, name: `仕事${i}` });
    const r = log.add("say", { text: `頼み${i}` });
    log.add("route", { say: r.seq, session: i });
  }
  return log;
}
const tool = (log, session, name, args) => answer(log, session, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).result;

test("見込みの比は実績の中央値。数えるトークンはキャッシュから読んだ分を除く", () => {
  assert.equal(ratio([], "min"), 1);
  const calib = [{ est: { min: 10, tok: 100 }, act: { min: 20, tok: 100 } }, { est: { min: 10, tok: 100 }, act: { min: 10, tok: 50 } }, { est: { min: 10, tok: 0 }, act: { min: 30, tok: 9 } }];
  assert.equal(ratio(calib, "min"), 2);
  assert.equal(ratio(calib, "tok"), 0.75);
  assert.match(calibText({ calib }), /直近 3 件.*時間 ×2\.0・トークン ×0\.8/);
  assert.equal(spent({ in: 1, out: 2, cr: 1000, cw: 3 }), 6);
});

test("ready は人が実施に移したパネルだけ受け、記号で前後を書ける", () => {
  const log = board(2);
  assert.ok(tool(log, 1, "ready", { minutes: 30, tokens: 1000 }).isError);
  log.add("stage", { session: 1, to: "run" });
  log.add("stage", { session: 2, to: "run" });
  assert.equal(log.state.sessions[0].stage, "prep");
  assert.ok(tool(log, 2, "ready", { minutes: 0, tokens: 1 }).isError);
  assert.match(tool(log, 2, "ready", { minutes: 20, tokens: 1, after: ["Z"] }).content[0].text, /Z/);
  assert.ok(tool(log, 2, "ready", { minutes: 20, tokens: 1, after: ["B"] }).isError);
  const ok = tool(log, 2, "ready", { minutes: 20, tokens: 1000, after: ["A"] });
  assert.ok(!ok.isError);
  assert.match(ok.content[0].text, /まだ実績がない/);
  assert.deepEqual(log.state.sessions[1].ready.after, [1]);
  assert.equal(log.state.sessions[1].stage, "ready");
  // 計画に戻すと外れる
  log.add("stage", { session: 2, to: "plan" });
  assert.equal(log.state.sessions[1].stage, undefined);
  assert.equal(log.state.sessions[1].ready, undefined);
});

test("並べ方：前のものの後ろに置き、人の出番が残るものと前が済んでいないものは門番の順に入れない", () => {
  const log = board(4);
  for (const i of [1, 2, 3, 4]) log.add("stage", { session: i, to: "run" });
  log.add("ready", { session: 1, min: 30, tok: 100 });
  log.add("ready", { session: 2, min: 20, tok: 100, after: [1] });
  log.add("ready", { session: 3, min: 10, tok: 100 });
  log.add("ready", { session: 4, min: 10, tok: 100 });
  log.add("asks", { session: 4, questions: [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }], by: "session" });
  const now = Date.parse("2026-12-14T04:00:00Z");
  const l = lay(log.state, now, 2);
  const b = (id) => l.blocks.find((x) => x.session === id);
  assert.equal(b(1).s, now);
  assert.equal(b(2).s, b(1).e);
  assert.equal(b(3).slot, 1);
  assert.equal(b(4).kind, "wait");
  assert.deepEqual(l.pins.map((p) => [p.session, p.kind]), [[4, "ask"]]);
  assert.deepEqual(l.order, [1, 3]);
  // 実施中のものは始めた時刻から。過ぎていれば少し先に終わるとみなす
  log.add("go", { session: 1 });
  const later = lay(log.state, Date.parse(log.state.sessions[0].go.at) + 60 * M, 2);
  const run = later.blocks.find((x) => x.session === 1);
  assert.equal(run.kind, "run");
  assert.equal(run.e, later.now + 5 * M);
  assert.ok(!later.order.includes(2));
});

test("実施：done で終えたら済みで実際が残り、終えずに止まったら戻る。外を待つだけなら実施のまま", () => {
  const log = board(3);
  for (const i of [1, 2, 3]) {
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok: 500 });
    log.add("go", { session: i, five: 0.2 });
    log.add("turn", { session: i, says: [] });
  }
  log.add("done", { session: 1 });
  log.add("end", { session: 1, result: "済んだ", tok: { in: 100, out: 200, cr: 9999, cw: 0 } });
  log.add("end", { session: 2, result: "聞きたい" });
  log.add("plan", { session: 3, items: [{ text: "CI を待つ", status: "wait" }] });
  log.add("end", { session: 3, result: "待っている" });
  const [a, b, c] = log.state.sessions;
  assert.equal(a.stage, "done");
  assert.deepEqual(log.state.calib.map((k) => [k.session, k.est, k.act.tok]), [[1, { min: 10, tok: 500 }, 300]]);
  assert.equal(b.stage, "back");
  assert.equal(c.stage, "run");
});

test("5h 枠の減り方：同じ枠のあいだに増えた割合を、そのあいだに数えたトークンと並べ、線を越える時刻を見込む", () => {
  const log = board(1);
  log.add("quota", { five: 0.1, fiveAt: 2000000000 });
  log.add("turn", { session: 1, says: [] });
  log.add("end", { session: 1, result: "x", tok: { in: 0, out: 10000, cr: 0, cw: 0 } });
  log.add("quota", { five: 0.2, fiveAt: 2000000000 });
  assert.deepEqual(log.state.rate, { tok: 10000, pct: 0.1 });
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 60, tok: 60000 });
  const now = Date.parse("2026-12-14T04:00:00Z");
  // 1% = 1000 トークン、1 分 1000 トークンなので、20% → 75% は 55 分
  const l = lay(log.state, now, 3, 75);
  assert.equal(l.cap, now + 55 * M);
  assert.equal(l.reset, 2000000000 * 1000);
  assert.equal(lay(log.state, now, 3, null).cap, null);
});
