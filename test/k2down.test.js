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
// k2down の rules.json を置いた場所
const rooted = (rules = []) => {
  const d = tmp();
  fs.writeFileSync(path.join(d, "rules.json"), JSON.stringify({ version: 2, rules }));
  return d;
};
const touch = (dir, rules = [{ id: "R-x", rule: String(Math.random()) }]) => fs.writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ version: 2, rules }));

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
`);
  fs.chmodSync(cmd, 0o755);
  return { cmd, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []) };
}

// 偽の起こし方：起こしたプロセスと、渡した指示
function fakeSpawn() {
  const procs = [];
  const spawn = (job) => {
    const p = { job, writes: [] };
    procs.push(p);
    return { done: new Promise(() => {}), write: (t) => p.writes.push(t), control() {}, end() {}, kill() {} };
  };
  const promptOf = (i) => procs[i].job.args[procs[i].job.args.indexOf("--append-system-prompt") + 1];
  return { spawn, procs, promptOf };
}

test("k2down：どこのルールを使うか。root に k2down の rules.json があればその場所、なければ共有の場所を範囲付きで、どちらもなければ使わない", () => {
  const shared = tmp(), own = rooted(), bare = tmp(), other = tmp();
  fs.writeFileSync(path.join(other, "rules.json"), JSON.stringify({ rules: "k2down のものではない" }));
  const k = new K2down({ log: new Log(), dir: shared });
  assert.deepEqual(k.storeOf(own), { dir: own, scope: null });
  assert.deepEqual(k.storeOf(bare), { dir: shared, scope: path.basename(bare) });
  assert.deepEqual(k.storeOf(other), { dir: shared, scope: path.basename(other) });
  const only = new K2down({ log: new Log() });
  assert.deepEqual(only.storeOf(own), { dir: own, scope: null });
  assert.equal(only.storeOf(bare), null);
  assert.equal(only.rules(bare), null);
  assert.equal(only.prompt(bare), null);
  // あとから rules.json を置けば使いはじめる
  touch(bare);
  assert.deepEqual(only.storeOf(bare), { dir: bare, scope: null });
  assert.equal(scopeOf("/work/my app/"), "my-app");
  assert.equal(scopeOf(null), null);
});

test("k2down：セッションが聞いたら escalate、人が押して答えたら decide（none）を、その場所の store に順に記録する。人が残した問いはもう記録しない", async () => {
  const own = rooted(), log = new Log(), calls = [];
  log.add("open", { session: 1, name: "API", room: own });
  log.add("open", { session: 2, name: "ほか", room: tmp() });
  const k = new K2down({ log, run: async (dir, a) => calls.push([dir, ...a]), list: () => "" }).start();
  ask(log, Q);
  ask(log, Q, 2); // 使わない場所のセッションは記録しない
  const qs = log.state.sessions[0].asks.questions;
  assert.deepEqual(qs.map((q) => q.id), ["dyve-3-1", "dyve-3-2"]);
  // 人が一つめに答え、二つめは残す（server の /api/answer と同じ記録）
  log.add("asks", { session: 1, questions: [qs[1]], keep: [1], by: "human", answers: [{ id: qs[0].id, title: qs[0].title, answer: "OAuth" }] });
  await k.queue;
  assert.deepEqual(calls, [
    [own, "escalate", "--decision", "dyve-3-1", "--problem", "認証：外向けの API", "--reason", "no_match"],
    [own, "escalate", "--decision", "dyve-3-2", "--problem", "時期", "--reason", "no_match"],
    [own, "decide", "--decision", "dyve-3-1", "--actual", "OAuth", "--outcome", "none"],
  ]);
  k.stop();
  ask(log, Q);
  await k.queue;
  assert.equal(calls.length, 3);
});

test("k2down：記録できなくても止まらず、次の記録は続ける", async () => {
  const log = new Log(), warned = [], calls = [];
  log.add("open", { session: 1, name: "API", room: rooted() });
  let n = 0;
  const k = new K2down({ log, run: async (d, a) => { if (n++ === 0) throw new Error("ロックが取れない"); calls.push(a); }, list: () => "", warn: (m) => warned.push(m) }).start();
  ask(log, Q);
  await k.queue;
  assert.match(warned[0], /記録できなかった：ロックが取れない/);
  assert.equal(calls.length, 1);
});

test("k2down：その場所で使うときだけ、答えに決断 ID を添えて渡す。押した答えはいつも記録に残す", async () => {
  for (const [room, on] of [[rooted(), true], [tmp(), false]]) {
    const log = new Log(), recs = [];
    log.add("open", { session: 1, name: "API", room });
    ask(log, Q);
    log.on((r) => recs.push(r));
    const server = createServer({ log, sessions: { send() {} }, k2down: new K2down({ log }) });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    await fetch(`http://127.0.0.1:${server.address().port}/api/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, answers: [{ q: 0, a: "鍵" }] }) });
    server.closeAll();
    const said = log.state.said.at(-1).text;
    if (on) assert.match(said, /1\. 認証：鍵［決断 dyve-2-1］/);
    else assert.doesNotMatch(said, /決断/);
    assert.deepEqual(recs.find((r) => r.kind === "asks").answers, [{ id: "dyve-2-1", title: "認証", answer: "鍵" }]);
    assert.deepEqual(log.state.sessions[0].asks.questions.map((q) => q.id), ["dyve-2-2"]);
  }
});

test("k2down：ルールは rules.json が変わったときだけ読み直す。指示には k2down の呼び方を書き、範囲を使わない store では範囲の行を外す", () => {
  const shared = tmp(), own = rooted(), bare = tmp(), asked = [];
  let text = "R-k7m2q OAuth にする";
  const k = new K2down({ log: new Log(), dir: shared, cmd: "/opt/my tools/k2down", run: async () => {}, list: (d, s) => (asked.push([d, s]), text) });
  assert.equal(k.rules(bare), ""); // 共有の場所にまだ rules.json がない
  touch(shared);
  assert.equal(k.rules(bare), "R-k7m2q OAuth にする");
  text = "変わった";
  assert.equal(k.rules(bare), "R-k7m2q OAuth にする");
  touch(shared);
  assert.equal(k.rules(bare), "変わった");
  assert.equal(k.rules(own), "変わった");
  assert.deepEqual(asked, [[shared, path.basename(bare)], [shared, path.basename(bare)], [own, null]]);
  const p1 = k.prompt(bare), p2 = k.prompt(own);
  assert.match(p1, new RegExp(`"/opt/my tools/k2down" --dir "${shared}" apply`));
  assert.match(p1, new RegExp(`--scope ${path.basename(bare)}`));
  assert.match(p2, new RegExp(`--dir "${own}" apply`));
  assert.doesNotMatch(p2, /scope|範囲/);
  for (const p of [p1, p2]) assert.doesNotMatch(p, /\{k2down\}|\{scope\}/);
  assert.equal(rulesPart(""), "### いまのルール\n（まだない）");
});

test("k2down：本物と同じ形で CLI を呼ぶ（--dir はサブコマンドの前）。呼べないものは使わない", async () => {
  const dir = tmp(), f = fakeCli(dir), own = rooted();
  assert.equal(k2downMissing(f.cmd), null);
  assert.match(k2downMissing(path.join(dir, "ない")), /呼べない/);
  const log = new Log();
  log.add("open", { session: 1, name: "API", room: own });
  const k = new K2down({ log, dir, cmd: f.cmd, warn: () => {} }).start();
  ask(log, Q.slice(1));
  await k.queue;
  k.rules(own);
  touch(dir);
  k.rules("/work/shop");
  assert.deepEqual(f.calls(), [
    ["--dir", own, "escalate", "--decision", "dyve-2-1", "--problem", "時期", "--reason", "no_match"],
    ["--dir", own, "list"],
    ["--dir", dir, "list", "--scope", "shop"],
  ]);
});

test("k2down：セッションの指示に使い方とその場所のルールを足し、変わったら次の発言で渡し直す。使わない場所には足さない", () => {
  const shared = tmp(), own = rooted();
  touch(shared);
  let text = "R-k7m2q OAuth にする";
  const k2down = new K2down({ log: new Log(), dir: shared, run: async () => {}, list: (d, s) => `${s ?? "own"}: ${text}` });
  const f = fakeSpawn(), log = new Log();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/work/shop", prompt: "P", k2down });
  const a = sessions.open("店"), b = sessions.open("自前", false, own);
  sessions.send(a, log.add("say", { text: "x" }).seq);
  sessions.send(b, log.add("say", { text: "y" }).seq);
  assert.match(f.promptOf(0), /^P\n\n## 決断ルール（k2down）/);
  assert.match(f.promptOf(0), /範囲 `shop`/);
  assert.match(f.promptOf(0), /### いまのルール\nshop: R-k7m2q OAuth にする$/);
  assert.match(f.promptOf(1), /### いまのルール\nown: R-k7m2q/);
  assert.doesNotMatch(f.promptOf(1), /範囲/);
  assert.doesNotMatch(f.procs[0].writes[0], /ルール/);
  // ルールが変わった
  text = "変わった";
  touch(shared);
  sessions.procs.get(a).busy = false;
  sessions.deliver(a, [log.add("say", { text: "続けて" }).seq]);
  assert.match(f.procs[0].writes.at(-1), /k2down のルールが変わった[^\n]*\n\n### いまのルール\nshop: 変わった/);
  // 使わない場所には足さず、あとで root に rules.json ができたら使いはじめる
  const bare = tmp(), plain = new K2down({ log: new Log(), list: () => "R-new 新しい" });
  const g = fakeSpawn(), l2 = new Log();
  const s2 = new Sessions({ log: l2, spawn: g.spawn, room: bare, prompt: "P", k2down: plain });
  const c = s2.open("x");
  s2.send(c, l2.add("say", { text: "x" }).seq);
  assert.equal(g.promptOf(0), "P");
  touch(bare);
  s2.procs.get(c).busy = false;
  s2.deliver(c, [l2.add("say", { text: "続き" }).seq]);
  assert.match(g.procs[0].writes.at(-1), /k2down の決断ルールを使いはじめた[^\n]*\n\n## 決断ルール（k2down）[\s\S]*### いまのルール\nR-new 新しい/);
});
