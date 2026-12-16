import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Log } from "../src/log.js";
import { showSyms } from "../src/state.js";
import { lay, ratio, calibText, spent, fits, capOf } from "../src/timeline.js";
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
  // spec がなければ断る（実施のセッションはこの会話を読めない）
  assert.match(tool(log, 2, "ready", { minutes: 20, tokens: 1 }).content[0].text, /spec/);
  assert.match(tool(log, 2, "ready", { minutes: 20, tokens: 1, spec: "x", after: ["Z"] }).content[0].text, /Z/);
  assert.ok(tool(log, 2, "ready", { minutes: 20, tokens: 1, spec: "x", after: ["B"] }).isError);
  const ok = tool(log, 2, "ready", { minutes: 20, tokens: 1000, spec: "表を作る", after: ["A"] });
  assert.ok(!ok.isError);
  assert.match(ok.content[0].text, /まだ実績がない/);
  assert.deepEqual(log.state.sessions[1].ready.after, [1]);
  assert.equal(log.state.sessions[1].ready.spec, "表を作る");
  // 見込みだけを直すときは、spec は前のまま
  tool(log, 2, "ready", { minutes: 30, tokens: 1000, after: ["A"] });
  assert.equal(log.state.sessions[1].ready.spec, "表を作る");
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

test("実施：done で終えたら済み、終えずに止まったら戻る（どちらも実際を残す）。外を待つだけなら実施のまま", () => {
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
  assert.deepEqual(log.state.calib.map((k) => [k.session, k.out, k.est, k.act.tok]), [[1, "done", { min: 10, tok: 500 }, 300], [2, "back", { min: 10, tok: 500 }, 0]]);
  assert.deepEqual(log.state.calib[0].five, [0.2, null]);
  // 比に使うのは済んだものだけ
  assert.match(calibText(log.state), /直近 1 件/);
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
  // 計画の側の減り方（直近 30 分）が入らないよう、記録より後の時刻で見る
  const now = Date.now() + 60 * M;
  // 1% = 1000 トークン、1 分 1000 トークンなので、20% → 75% は 55 分
  // やるだけのうちは、流すと線を越えるので、戻る時刻のあとに置く（門番もそれまで流さない）
  const l = lay(log.state, now, 3, 75);
  assert.equal(l.reset, 2000000000 * 1000);
  assert.deepEqual([l.blocks[0].s, l.blocks[0].cap], [l.reset, true]);
  assert.equal(l.cap, null);
  // 線がなければ（計画が OFF）、いまから置く
  assert.deepEqual([lay(log.state, now, 3, null).blocks[0].s, lay(log.state, now, 3, null).cap], [now, null]);
  // 動きだしたら、越える時刻を見込む
  log.add("go", { session: 1 });
  log.state.sessions[0].go.at = new Date(now).toISOString();
  assert.equal(lay(log.state, now, 3, 75).cap, now + 55 * M);
});

test("線を越える見込みに、計画の側（実施中でないセッション）の直近の減り方も足す", () => {
  const log = board(2);
  log.add("quota", { five: 0.1, fiveAt: 2000000000 });
  log.add("turn", { session: 2, says: [] });
  log.add("end", { session: 2, result: "x", tok: { in: 0, out: 30000, cr: 0, cw: 0 } });
  log.add("quota", { five: 0.4, fiveAt: 2000000000 });
  // 1% = 1000 トークン。計画の側は 30 分で 30000、1 分 1000 トークン = 1 分 1%
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 60, tok: 60000 });
  const now = Date.now();
  log.add("go", { session: 1 });
  // 実施の 1 分 1% と計画の側の 1 分 1% で、40% → 75% は 18 分（実施だけなら 35 分）
  log.state.sessions[0].go.at = new Date(now).toISOString();
  assert.equal(lay(log.state, now, 3, 75).cap, now + 18 * M);
  log.state.sessions[0].go.at = new Date(now + 60 * M).toISOString();
  assert.equal(lay(log.state, now + 60 * M, 3, 75).cap, now + 60 * M + 35 * M);
});

test("計画に残す割合：線は 100 − keep。前の版の枠の線（cap）は読み替える", () => {
  const log = new Log();
  assert.equal(capOf(log.state.settings), 75);
  log.add("set", { key: "keep", value: 40 });
  assert.equal(capOf(log.state.settings), 60);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-keep-"));
  const file = path.join(dir, "log.jsonl");
  fs.writeFileSync(file, JSON.stringify({ seq: 1, at: new Date().toISOString(), kind: "set", key: "cap", value: 90 }) + "\n");
  assert.equal(new Log(file).state.settings.keep, 10);
  fs.rmSync(dir, { recursive: true });
});

test("流してよいか：いまの割合と、動いているもの・流すものの見込みで線を越えないか", () => {
  const log = board(2);
  log.add("quota", { five: 0.1, fiveAt: 2000000000 });
  log.add("turn", { session: 1, says: [] });
  log.add("end", { session: 1, result: "x", tok: { in: 0, out: 10000, cr: 0, cw: 0 } });
  log.add("quota", { five: 0.2, fiveAt: 2000000000 });
  for (const [i, tok] of [[1, 50000], [2, 10000]]) {
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok });
  }
  const now = Date.now() + 60 * M;
  const l = lay(log.state, now, 3, 75);
  assert.equal(fits(log.state, l, [2], 75), true);
  assert.equal(fits(log.state, l, [1], 75), true);
  // 二つ合わせると 20% + 60% で越える
  assert.equal(fits(log.state, l, [1, 2], 75), false);
  // 線がなければ流してよい。実績がなければ、いまの割合だけ
  assert.equal(fits(log.state, l, [1, 2], null), true);
  assert.equal(fits({ ...log.state, rate: { tok: 0, pct: 0 } }, l, [1, 2], 75), true);
});

test("実績は捨てない：実施中に計画へ戻しても残し、最初の見込みも残す。比は済んだものの直近 40 件", () => {
  const log = board(1);
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 10, tok: 500 });
  log.add("go", { session: 1 });
  log.add("ready", { session: 1, min: 30, tok: 900 });
  log.add("stage", { session: 1, to: "plan" });
  const k = log.state.calib.at(-1);
  assert.equal(k.out, "plan");
  assert.deepEqual(k.est, { min: 30, tok: 900 });
  assert.deepEqual(k.first, { min: 10, tok: 500 });
  // 50 件済ませても全部残る（比は直近 40 件）
  for (let i = 0; i < 50; i++) {
    log.add("stage", { session: 1, to: "run" });
    log.add("ready", { session: 1, min: 10, tok: 100 });
    log.add("go", { session: 1 });
    log.add("turn", { session: 1, says: [] });
    log.add("done", { session: 1 });
    log.add("end", { session: 1, result: "済んだ", tok: { in: 0, out: i < 10 ? 1000 : 100, cr: 0, cw: 0 } });
  }
  assert.equal(log.state.calib.length, 51);
  assert.equal(ratio(log.state.calib, "tok"), 1);
});

test("予想外のこと：実施を終える done は surprise がないと断り、書けば実際と並べて残す。終えずに止まったらわけを残す", () => {
  const log = board(2);
  for (const i of [1, 2]) {
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok: 500 });
    log.add("go", { session: i });
    log.add("turn", { session: i, says: [] });
  }
  assert.equal(tool(log, 1, "done", {}).isError, true);
  assert.ok(!log.state.sessions[0].finished);
  assert.ok(!tool(log, 1, "done", { surprise: "テストが遅かった" }).isError);
  log.add("end", { session: 1, result: "済んだ" });
  tool(log, 2, "ask", { questions: [{ title: "どちらの API？", options: [{ label: "A" }, { label: "B" }] }] });
  log.add("end", { session: 2, result: "聞きたい" });
  const [a, b] = log.state.calib;
  assert.equal(a.surprise, "テストが遅かった");
  assert.deepEqual(b.stop, { ask: ["どちらの API？"] });
  // 実施でなければ surprise は要らない
  log.add("open", { session: 3, name: "ふつう" });
  assert.ok(!tool(log, 3, "done", {}).isError);
});

// パネル 1 を実施に移し、spec で実施のセッション 2 を起こしたところまで。sent：dyve が渡した発言（宛先と記録の番号）
function execBoard() {
  const log = board(1), sent = [];
  const call = (session, name, args) => answer(log, session, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, (to, say) => sent.push([to, say])).result;
  log.add("stage", { session: 1, to: "run" });
  call(1, "ready", { minutes: 10, tokens: 500, spec: "表を作る" });
  log.add("open", { session: 2, name: "仕事1", exec: 1 });
  log.add("go", { session: 1, exec: 2, five: 0.2 });
  log.add("say", { text: "表を作る", to: 2, by: 1, exec: true });
  log.add("turn", { session: 2, says: [log.state.seq] });
  return { log, sent, call };
}

test("実施のセッションの問いは人ではなくパネルに回り、パネルの reply で答えが返る。待つあいだは実施のまま", () => {
  const { log, sent, call } = execBoard();
  // パネルが自分で答える問いはない
  assert.ok(call(1, "reply", { text: "x" }).isError);
  const r = call(2, "ask", { questions: [{ title: "列の順", options: [{ label: "日付", recommended: true }, { label: "金額" }] }] });
  assert.match(r.content[0].text, /パネル A/);
  // 人の画面には出さない
  assert.equal(log.state.sessions[1].asks ?? null, null);
  assert.equal(log.state.sessions[1].query.questions[0].title, "列の順");
  const q = log.state.said.at(-1);
  assert.deepEqual([q.session, q.by, q.query], [1, 2, true]);
  assert.match(q.text, /列の順[\s\S]*日付（おすすめ）/);
  assert.deepEqual(sent.at(-1), [1, q.id]);
  // 答えを待ってターンを終えても、戻ったにはしない
  log.add("end", { session: 2, result: "待つ", tok: { in: 100, out: 100, cr: 0, cw: 0 } });
  assert.equal(log.state.sessions[0].stage, "run");
  // 実施のセッションのトークンは、パネルの実施に数える（計画の側の減り方には入れない）
  assert.equal(log.state.sessions[0].go.tok, 200);
  assert.deepEqual(log.state.burn, []);
  assert.ok(!call(1, "reply", { text: "日付で" }).isError);
  assert.equal(log.state.sessions[1].query, null);
  const a = log.state.said.at(-1);
  assert.deepEqual([a.session, a.by, a.reply, a.text], [2, 1, true, "日付で"]);
  // 実施のセッションの done には surprise が要る。終えたらパネルは済み、実施のセッションは畳む
  log.add("turn", { session: 2, says: [a.id] });
  assert.ok(call(2, "done", {}).isError);
  call(2, "done", { surprise: "列が多かった" });
  log.add("end", { session: 2, result: "済んだ", tok: { in: 0, out: 100, cr: 0, cw: 0 } });
  assert.equal(log.state.sessions[0].stage, "done");
  assert.equal(log.state.sessions[1].folded, true);
  const k = log.state.calib.at(-1);
  assert.deepEqual([k.session, k.out, k.surprise, k.act.tok], [1, "done", "列が多かった", 300]);
});

test("パネルが人に聞かないと答えられないとしたら、実施のセッションに止まってもらい、パネルは戻った", () => {
  const { log, call } = execBoard();
  call(2, "ask", { questions: [{ title: "鍵", options: [{ label: "ある" }, { label: "ない" }] }] });
  assert.match(call(1, "reply", { text: "鍵は人に聞く", stop: true }).content[0].text, /戻った/);
  const a = log.state.said.at(-1);
  assert.match(a.text, /ここで止まる[\s\S]*鍵は人に聞く/);
  log.add("turn", { session: 2, says: [a.id] });
  log.add("end", { session: 2, result: "止まった" });
  assert.equal(log.state.sessions[0].stage, "back");
  assert.deepEqual(log.state.calib.at(-1).stop, { ask: ["鍵"], panel: true });
});

test("実施のセッションが裏のものに任せてターンを終えても実施のまま。裏が終わって done なら済み、続けずに閉じたら戻った", () => {
  {
    const { log, call } = execBoard();
    log.add("agents", { session: 2, live: ["実装"], kinds: ["bgagent"] });
    log.add("end", { session: 2, result: "任せて進めています", tok: { in: 0, out: 100, cr: 0, cw: 0 } });
    assert.equal(log.state.sessions[0].stage, "run");
    log.add("agents", { session: 2, live: [] });
    log.add("turn", { session: 2, says: [] });
    call(2, "done", { surprise: "なし" });
    log.add("end", { session: 2, result: "済んだ", tok: { in: 0, out: 100, cr: 0, cw: 0 } });
    assert.equal(log.state.sessions[0].stage, "done");
    assert.equal(log.state.calib.at(-1).out, "done");
  }
  {
    const { log } = execBoard();
    log.add("agents", { session: 2, live: ["実装"], kinds: ["bgagent"] });
    log.add("end", { session: 2, result: "任せて進めています" });
    log.add("agents", { session: 2, live: [] });
    log.add("rest", { session: 2 });
    assert.equal(log.state.sessions[0].stage, "back");
    assert.match(log.state.calib.at(-1).stop.result, /続けずに止まった/);
  }
});

test("after に実施に移っていないパネルを書いたら、待たないと返し、計画のエージェントにもそう渡す", async () => {
  const { boardText } = await import("../src/planner.js");
  const log = board(2);
  log.add("stage", { session: 2, to: "run" });
  const r = tool(log, 2, "ready", { minutes: 20, tokens: 1000, spec: "表を作る", after: ["A"] });
  assert.match(r.content[0].text, /A は実施に移っていないので待たない/);
  assert.match(boardText(log.state), /先にと言ったもの：A（A は実施に移っていないので待たない）/);
  // 待たないので、すぐ流せる
  const line = lay(log.state);
  assert.ok(line.order.includes(2));
  // 実施に移ったパネルなら、待つと読める（書き添えない）
  log.add("stage", { session: 1, to: "run" });
  assert.doesNotMatch(tool(log, 2, "ready", { minutes: 20, tokens: 1000, after: ["A"] }).content[0].text, /待たない/);
});

test("戻った実施は、止まったわけを添えた薄いブロックでタイムラインに残る", () => {
  const { log } = execBoard();
  log.add("end", { session: 2, result: "途中で止まった" });
  assert.equal(log.state.sessions[0].stage, "back");
  const b = lay(log.state).blocks.find((x) => x.session === 1);
  assert.equal(b.kind, "back");
  assert.match(b.why, /途中で止まった/);
  // 6 時間より前のものは出さない
  assert.equal(lay(log.state, Date.now() + 7 * 60 * M).blocks.length, 0);
});

test("人がやる項目は、実施より前にあるものだけ流すのを止める。止めている項目をブロックに添える", () => {
  const log = board(2);
  for (const i of [1, 2]) { log.add("stage", { session: i, to: "run" }); log.add("ready", { session: i, min: 10, tok: 100 }); }
  // 実施のあとにやる人の項目（マージ・リリース）は止めない
  log.add("plan", { session: 1, items: [{ text: "spec を書く", status: "done" }, { text: "実施を待つ", status: "wait" }, { text: "マージ", status: "plan", who: "human" }, { text: "リリース", status: "plan", who: "human" }] });
  // 実施の前に人がやる項目は止める
  log.add("plan", { session: 2, items: [{ text: "鍵を入れる", status: "plan", who: "human" }, { text: "しない：検証の回を承認する", status: "plan", who: "human" }, { text: "実施を待つ", status: "wait" }] });
  const l = lay(log.state, Date.parse("2026-12-14T04:00:00Z"), 2);
  const b = (id) => l.blocks.find((x) => x.session === id);
  assert.equal(b(1).kind, "ready");
  assert.equal(b(1).stop, undefined);
  assert.equal(b(2).kind, "wait");
  assert.deepEqual(b(2).stop, { human: ["鍵を入れる"] });
  assert.deepEqual(l.order, [1]);
});

test("実施のセッションの問いの背景は黙って切らず、長すぎれば断る。パネルと実施のあいだは、問われたターンでも relay で聞き返し・返せる", () => {
  const { log, sent, call } = execBoard();
  const long = call(2, "ask", { questions: [{ title: "差分", why: "あ".repeat(2100), options: [{ label: "通す" }, { label: "止める" }] }] });
  assert.ok(long.isError);
  assert.match(long.content[0].text, /why は 2000 字まで/);
  assert.equal(log.state.sessions[1].query ?? null, null);
  // 人の画面より長い背景も、パネルには全部届く
  call(2, "ask", { questions: [{ title: "差分", why: "い".repeat(900), options: [{ label: "通す" }, { label: "止める" }] }] });
  assert.match(log.state.said.at(-1).text, /い{900}/);
  // パネルは、問いで起きたターンでも実施のセッションに聞き返せる
  log.add("turn", { session: 1, says: [log.state.said.at(-1).id] });
  assert.ok(!call(1, "relay", { to: log.state.sessions[1].sym, text: "変わる資源の数は？" }).isError);
  const r = log.state.said.at(-1);
  assert.deepEqual(sent.at(-1), [2, r.id]);
  // 実施のセッションも、その伝言で起きたターンでパネルに返せる
  log.add("turn", { session: 2, says: [r.id] });
  assert.ok(!call(2, "relay", { to: "A", text: "12 個。消えるものはない" }).isError);
  // 人の画面に出す問いは 600 字まで
  assert.ok(call(1, "ask", { questions: [{ title: "案", why: "う".repeat(700), options: [{ label: "甲" }, { label: "乙" }] }] }).isError);
});

test("unready：番が来る前なら、パネルが自分の ready を取り下げてタイムラインから外せる。取り下げはカードとタイムラインに出る", () => {
  const log = board(1);
  assert.ok(tool(log, 1, "unready", { why: "パネルで引き継ぐ" }).isError);
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 10, tok: 100, spec: "表を作る" });
  assert.ok(!tool(log, 1, "unready", { why: "パネルで引き継ぐ" }).isError);
  const x = log.state.sessions[0];
  assert.equal(x.stage, undefined);
  assert.match(x.flow.at(-1).text, /取り下げた：パネルで引き継ぐ/);
  assert.match(log.state.lineNotes.at(-1).text, /取り下げた/);
  assert.equal(lay(log.state, Date.now(), 2).blocks.length, 0);
  // 実施が始まっていれば、実施のセッションを止めて取り下げる
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 10, tok: 100, spec: "表を作る" });
  log.add("go", { session: 1, exec: 9 });
  const unstaged = [];
  const r = answer(log, 1, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "unready", arguments: { why: "ここで作る" } } }, null, null, null, (id, why) => { unstaged.push([id, why]); log.add("stage", { session: id, to: "plan", by: "session", why }); }).result;
  assert.ok(!r.isError);
  assert.deepEqual(unstaged, [[1, "ここで作る"]]);
  assert.equal(log.state.sessions[0].stage, undefined);
  // 実施の実際は残る
  assert.equal(log.state.calib.at(-1).out, "plan");
  // 実施に移っていなければ断る
  assert.ok(tool(log, 1, "unready", { why: "x" }).isError);
});

test("5h 枠の割合の移りを持ち、タイムラインに見込みの線を出す（戻る時刻で 0 から数え直す）", () => {
  const log = board(1);
  log.add("quota", { five: 0.1, fiveAt: 2e9 });
  log.add("quota", { five: 0.1, fiveAt: 2e9 });
  log.add("quota", { five: 0.2, fiveAt: 2e9 });
  assert.deepEqual(log.state.fives.map((p) => p.v), [0.1, 0.2]);
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 60, tok: 600000, spec: "x" });
  const now = Date.parse("2026-12-14T04:00:00Z");
  log.state.rate = { tok: 1e6, pct: 0.1 }; // 1% あたり 10 万
  log.state.quota = { ...log.state.quota, fiveAt: (now + 90 * M) / 1000 };
  const l = lay(log.state, now, 2, 75);
  assert.equal(l.proj[0].v, 0.2);
  // 60 分で 60 万（6%）足して 26% 前後。戻る時刻の後は 0 から
  const at60 = l.proj.find((p) => p.t === now + 60 * M);
  assert.ok(Math.abs(at60.v - 0.26) < 0.005, String(at60.v));
  assert.ok(l.proj.some((p) => p.t === now + 90 * M && p.v === 0));
  assert.equal(l.cap, null);
  // 減り方の実績がなければ、いまの点だけ
  log.state.rate = { tok: 0, pct: 0 };
  assert.deepEqual(lay(log.state, now, 2, 75).proj, [{ t: now, v: 0.2 }]);
});

test("5h 枠：流すと線を越えるものは戻る時刻のあとに置き、越えないものはいまから置く", () => {
  const log = board(2);
  for (const i of [1, 2]) log.add("stage", { session: i, to: "run" });
  log.add("ready", { session: 1, min: 60, tok: 5000000 });
  log.add("ready", { session: 2, min: 30, tok: 100000 });
  const now = Date.parse("2026-12-14T04:00:00Z");
  log.state.rate = { tok: 1e6, pct: 0.1 }; // 1% あたり 10 万
  log.state.quota = { five: 0.5, fiveAt: (now + 120 * M) / 1000 };
  const l = lay(log.state, now, 2, 75);
  const b = (id) => l.blocks.find((x) => x.session === id);
  // 50% に 50% 足すと越えるので、戻る時刻から
  assert.deepEqual([b(1).s, b(1).cap], [now + 120 * M, true]);
  // 1% なら越えないので、いまから
  assert.deepEqual([b(2).s, b(2).cap], [now, undefined]);
  // 見込みの線は、戻ったあとに 1 のぶん積み上がる
  assert.ok(l.proj.at(-1).v > 0.4);
});

test("ready の note・spec の中の記号は番号で持ち、読むときにいまの記号に戻す（閉じたものは名前で）", () => {
  const log = board(3);
  for (const i of [1, 2]) log.add("stage", { session: i, to: "run" });
  tool(log, 1, "ready", { minutes: 10, tokens: 1, note: "入口の部品は p:C も触る", spec: "p:B の後で、p:C と同じファイルを直す" });
  assert.equal(log.state.sessions[0].ready.note, "入口の部品は p:#3 も触る");
  assert.equal(log.state.sessions[0].ready.spec, "p:#2 の後で、p:#3 と同じファイルを直す");
  // C を閉じたら、計画のエージェントには名前で渡る
  log.add("reset", { sessions: [3] });
  assert.equal(showSyms(log.state, log.state.sessions[0].ready.note), "入口の部品は 「仕事3」（閉じたパネル） も触る");
  assert.equal(showSyms(log.state, "p:#2"), "p:B");
});
