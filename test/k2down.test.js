import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Log } from "../src/log.js";
import { answer } from "../src/mcp.js";
import { createServer } from "../src/server.js";
import { Sessions } from "../src/sessions.js";
import { K2down, k2downMissing, rulesPart, scopeOf } from "../src/k2down.js";

const ask = (log, questions, session = 1) => answer(log, session, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { questions } } });
const Q = [
  { title: "認証", why: "外向けの API", options: [{ label: "OAuth", recommended: true }, { label: "鍵" }] },
  { title: "時期", options: [{ label: "今月" }, { label: "来月" }] },
];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dyve-k2-"));

// 偽の k2down：受けた引数を一行ずつ書き、list ではルールを返す
function fakeCli(dir) {
  const calls = path.join(dir, "calls.jsonl");
  const cmd = path.join(dir, "k2down");
  fs.writeFileSync(cmd, `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("k2down 0.4.0"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + "\\n");
if (a.includes("list")) console.log("R-k7m2q 外部公開 API の認証は OAuth に統一する");
if (a.includes("fail")) { console.error("だめ"); process.exit(1); }
`);
  fs.chmodSync(cmd, 0o755);
  return { cmd, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

test("k2down：セッションが聞いたら escalate、人が押して答えたら decide（none）を、順に記録する。人が残した問いはもう記録しない", async () => {
  const log = new Log(), calls = [];
  log.add("open", { session: 1, name: "API" });
  const k = new K2down({ log, dir: "/rules", run: async (a) => calls.push(a), list: () => "" }).start();
  ask(log, Q);
  const qs = log.state.sessions[0].asks.questions;
  assert.deepEqual(qs.map((q) => q.id), ["dyve-2-1", "dyve-2-2"]);
  // 人が一つめに答え、二つめは残す（server の /api/answer と同じ記録）
  log.add("asks", { session: 1, questions: [qs[1]], keep: [1], by: "human", answers: [{ id: qs[0].id, title: qs[0].title, answer: "OAuth" }] });
  await k.queue;
  assert.deepEqual(calls, [
    ["escalate", "--decision", "dyve-2-1", "--problem", "認証：外向けの API", "--reason", "no_match"],
    ["escalate", "--decision", "dyve-2-2", "--problem", "時期", "--reason", "no_match"],
    ["decide", "--decision", "dyve-2-1", "--actual", "OAuth", "--outcome", "none"],
  ]);
  // 止めたら、もう記録しない
  k.stop();
  ask(log, Q);
  await k.queue;
  assert.equal(calls.length, 3);
});

test("k2down：記録できなくても止まらず、次の記録は続ける", async () => {
  const log = new Log(), warned = [], calls = [];
  log.add("open", { session: 1, name: "API" });
  let n = 0;
  const k = new K2down({ log, dir: "/rules", run: async (a) => { if (n++ === 0) throw new Error("ロックが取れない"); calls.push(a); }, list: () => "", warn: (m) => warned.push(m) }).start();
  ask(log, Q);
  await k.queue;
  assert.match(warned[0], /記録できなかった：ロックが取れない/);
  assert.equal(calls.length, 1);
});

test("k2down：答えに決断 ID を添えて渡し、押した答えを記録に残す（使わないときは添えない）", async () => {
  for (const on of [true, false]) {
    const log = new Log(), sent = [], recs = [];
    log.add("open", { session: 1, name: "API" });
    ask(log, Q);
    log.on((r) => recs.push(r));
    const server = createServer({ log, sessions: { send: (id, seq) => sent.push(seq) }, k2down: on });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    await fetch(`${base}/api/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, answers: [{ q: 0, a: "鍵" }] }) });
    server.closeAll();
    const said = log.state.said.at(-1).text;
    if (on) assert.match(said, /1\. 認証：鍵［決断 dyve-2-1］/);
    else assert.doesNotMatch(said, /決断/);
    assert.deepEqual(recs.find((r) => r.kind === "asks").answers, [{ id: "dyve-2-1", title: "認証", answer: "鍵" }]);
    // 状態の質問は残りだけで、ID はそのまま
    assert.deepEqual(log.state.sessions[0].asks.questions.map((q) => q.id), ["dyve-2-2"]);
  }
});

test("k2down：ルールは rules.json が変わったときだけ読み直す。なければ空。指示には k2down の呼び方を書く", () => {
  const dir = tmp();
  let n = 0, text = "R-k7m2q OAuth にする";
  const k = new K2down({ log: new Log(), dir, cmd: "/opt/my tools/k2down", run: async () => {}, list: () => (n++, text) });
  assert.equal(k.rules(), "");
  assert.equal(n, 0);
  fs.writeFileSync(path.join(dir, "rules.json"), "{}");
  assert.equal(k.rules(), "R-k7m2q OAuth にする");
  text = "変わった";
  assert.equal(k.rules(), "R-k7m2q OAuth にする");
  assert.equal(n, 1);
  fs.writeFileSync(path.join(dir, "rules.json"), "{ }");
  assert.equal(k.rules(), "変わった");
  assert.match(k.prompt(), new RegExp(`"/opt/my tools/k2down" --dir "${dir}" apply`));
  assert.doesNotMatch(k.prompt(), /\{k2down\}/);
  assert.equal(rulesPart(""), "### いまのルール\n（まだない）");
});

test("k2down：本物と同じ形で CLI を呼ぶ（--dir はサブコマンドの前）。呼べないものは使わない", async () => {
  const dir = tmp(), f = fakeCli(dir);
  assert.equal(k2downMissing(f.cmd), null);
  assert.match(k2downMissing(path.join(dir, "ない")), /呼べない/);
  const log = new Log();
  log.add("open", { session: 1, name: "API" });
  const k = new K2down({ log, dir, cmd: f.cmd, warn: () => {} }).start();
  ask(log, Q.slice(1));
  await k.queue;
  fs.writeFileSync(path.join(dir, "rules.json"), "{}");
  assert.match(k.rules(), /R-k7m2q/);
  assert.deepEqual(f.calls(), [
    ["--dir", dir, "escalate", "--decision", "dyve-2-1", "--problem", "時期", "--reason", "no_match"],
    ["--dir", dir, "list"],
  ]);
});

test("k2down：セッションの指示に使い方といまのルールを足し、ルールが変わったら次の発言で渡し直す", async () => {
  const dir = tmp();
  const procs = [];
  const spawn = (job) => {
    const p = { job, writes: [] };
    procs.push(p);
    return { done: new Promise(() => {}), write: (t) => p.writes.push(t), control() {}, end() {}, kill() {} };
  };
  let text = "R-k7m2q OAuth にする";
  const k2down = new K2down({ log: new Log(), dir, cmd: "k2down", run: async () => {}, list: () => text });
  fs.writeFileSync(path.join(dir, "rules.json"), "{}");
  const log = new Log();
  const sessions = new Sessions({ log, spawn, room: "/room", prompt: "P", k2down });
  const s1 = log.add("say", { text: "API を作って" }).seq;
  const id = sessions.open("API");
  sessions.send(id, s1);
  const args = procs[0].job.args, prompt = args[args.indexOf("--append-system-prompt") + 1];
  assert.match(prompt, /^P\n\n## 決断ルール（k2down）/);
  assert.match(prompt, /### いまのルール\nR-k7m2q OAuth にする$/);
  assert.doesNotMatch(procs[0].writes[0], /ルールが変わった/);
  // ルールが変わった
  text = "R-k7m2q OAuth にする\nR-3xq9a バッチはサービスアカウント";
  fs.writeFileSync(path.join(dir, "rules.json"), "{ }");
  sessions.procs.get(id).busy = false;
  const s2 = log.add("say", { text: "続けて" }).seq;
  sessions.deliver(id, [s2]);
  assert.match(procs[0].writes.at(-1), /k2down のルールが変わった[^\n]*\n\n### いまのルール\nR-k7m2q[^\n]*\nR-3xq9a/);
  // 使わないときは足さない
  const plain = new Sessions({ log: new Log(), spawn, room: "/room", prompt: "P" });
  const l2 = plain.log, s3 = l2.add("say", { text: "x" }).seq;
  plain.send(plain.open("x"), s3);
  assert.equal(procs[1].job.args[procs[1].job.args.indexOf("--append-system-prompt") + 1], "P");
});

test("k2down：場所ごとにルールを分ける。その場所の範囲と範囲のないルールを渡し、提案の範囲の名前を指示に書く", () => {
  assert.equal(scopeOf("/work/my app/"), "my-app");
  assert.equal(scopeOf(null), null);
  const dir = tmp(), asked = [];
  fs.writeFileSync(path.join(dir, "rules.json"), "{}");
  const k2down = new K2down({ log: new Log(), dir, run: async () => {}, list: (scope) => (asked.push(scope), `R-${scope} の決まり`) });
  const procs = [];
  const spawn = (job) => {
    const p = { job, writes: [] };
    procs.push(p);
    return { done: new Promise(() => {}), write: (t) => p.writes.push(t), control() {}, end() {}, kill() {} };
  };
  const log = new Log();
  const sessions = new Sessions({ log, spawn, room: "/work/shop", prompt: "P", k2down });
  const a = sessions.open("店"), b = sessions.open("ブログ", false, "/work/blog");
  sessions.send(a, log.add("say", { text: "x" }).seq);
  sessions.send(b, log.add("say", { text: "y" }).seq);
  const promptOf = (i) => procs[i].job.args[procs[i].job.args.indexOf("--append-system-prompt") + 1];
  assert.match(promptOf(0), /範囲 `shop`/);
  assert.match(promptOf(0), /--scope shop/);
  assert.match(promptOf(0), /### いまのルール\nR-shop の決まり/);
  assert.match(promptOf(1), /### いまのルール\nR-blog の決まり/);
  assert.doesNotMatch(promptOf(1), /\{scope\}/);
  // 範囲ごとに一度だけ読む
  k2down.rules("/work/shop");
  assert.deepEqual(asked, ["shop", "blog"]);
});

test("k2down：本物と同じ形で、場所の範囲を付けて list を呼ぶ", () => {
  const dir = tmp(), f = fakeCli(dir);
  fs.writeFileSync(path.join(dir, "rules.json"), "{}");
  new K2down({ log: new Log(), dir, cmd: f.cmd, warn: () => {} }).rules("/work/shop");
  assert.deepEqual(f.calls(), [["--dir", dir, "list", "--scope", "shop"]]);
});
