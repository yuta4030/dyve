import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { spawn } from "node:child_process";
import { createServer, plainTerm } from "../src/server.js";

async function up() {
  const log = new Log();
  const server = createServer({ log });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { log, base: `http://127.0.0.1:${server.address().port}`, close: () => server.closeAll() };
}

test("発言を置き、状態を返す。覗いていたセッションを添えられる", async () => {
  const { log, base, close } = await up();
  log.add("open", { session: 1, name: "x" });
  const r = await fetch(`${base}/api/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "これ", peek: 1 }) });
  assert.equal(r.status, 200);
  const s = await (await fetch(`${base}/api/state`)).json();
  assert.equal(s.said[0].text, "これ");
  assert.equal(s.said[0].peek, 1);
  const bad = await fetch(`${base}/api/say`, { method: "POST", body: JSON.stringify({ text: " " }) });
  assert.equal(bad.status, 400);
  close();
});

test("ほかの場所からは読み書きさせない", async () => {
  const { base, close } = await up();
  const r = await fetch(`${base}/api/say`, { method: "POST", headers: { origin: "https://evil.example" }, body: JSON.stringify({ text: "x" }) });
  assert.equal(r.status, 403);
  const p = await fetch(`${base}/api/say`, { method: "POST", headers: { origin: "http://127.0.0.1:1" }, body: JSON.stringify({ text: "x" }) });
  assert.equal(p.status, 403);
  close();
});

test("画面を返す", async () => {
  const { base, close } = await up();
  const r = await fetch(`${base}/`);
  assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await r.text(), /<title>dyve<\/title>/);
  close();
});

test("リセットして戻す。戻せるものがなければ断る", async () => {
  const { log, base, close } = await up();
  const post = (p) => fetch(`${base}${p}`, { method: "POST" });
  assert.equal((await post("/api/undo")).status, 409);
  log.add("say", { text: "x" });
  assert.equal((await post("/api/reset")).status, 200);
  assert.deepEqual(log.state.chat, []);
  assert.equal((await post("/api/undo")).status, 200);
  assert.equal(log.state.chat.length, 1);
  close();
});

test("取り消す・止める・届け先を変えるの口は、セッションに渡す", async () => {
  const log = new Log();
  const calls = [];
  const sessions = { cancel: (s) => (calls.push(["cancel", s]), true), stop: (s) => (calls.push(["stop", s]), false), move: (s, to) => (calls.push(["move", s, to]), true) };
  const server = createServer({ log, sessions });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b) => fetch(`${base}${p}`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await post("/api/cancel", { say: 3 })).status, 200);
  assert.equal((await post("/api/stop", { session: 1 })).status, 409);
  assert.equal((await post("/api/move", { say: 3, to: "new" })).status, 200);
  assert.equal((await post("/api/move", { say: 3, to: 2 })).status, 200);
  assert.deepEqual(calls, [["cancel", 3], ["stop", 1], ["move", 3, "new"], ["move", 3, 2]]);
  server.closeAll();
});

test("選択肢を押した発言は、係を通さずそのセッションへ直に渡す", async () => {
  const log = new Log(), sent = [];
  log.add("open", { session: 1, name: "x" });
  const server = createServer({ log, sessions: { send: (s, say) => sent.push([s, say]) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/say`, { method: "POST", body: JSON.stringify({ text: "甲で進めて", to: 1 }) });
  const { record } = await r.json();
  assert.equal(log.state.said[0].session, 1);
  assert.deepEqual(sent, [[1, record.seq]]);
  // ないセッションへは直に渡さず、係に任せる
  await fetch(`http://127.0.0.1:${server.address().port}/api/say`, { method: "POST", body: JSON.stringify({ text: "y", to: 9 }) });
  assert.equal(log.state.said[1].session, undefined);
  server.closeAll();
});

test("設定を変える。決まっていない値は断る", async () => {
  const { log, base, close } = await up();
  const set = (b) => fetch(`${base}/api/set`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await set({ key: "send", value: "each" })).status, 200);
  assert.equal(log.state.settings.send, "each");
  assert.equal((await set({ key: "send", value: "later" })).status, 400);
  close();
});

test("覗いているあいだの発言は、係を通さず覗いている先へ。記号で別を呼んだとき・新しく起こす頼み・係への呼びかけは係に任せる", async () => {
  const log = new Log(), sent = [];
  log.add("open", { session: 1, name: "a" });
  log.add("open", { session: 2, name: "b" });
  const server = createServer({ log, sessions: { send: (s, say) => sent.push([s, say]) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const say = (b) => fetch(`http://127.0.0.1:${server.address().port}/api/say`, { method: "POST", body: JSON.stringify(b) }).then((r) => r.json());
  const x = await say({ text: "それも見て", peek: 1 });
  await say({ text: "B は年払いも", peek: 1 });
  await say({ text: "新規で見積もりを作って", peek: 1 });
  await say({ text: "係、いまどうなってる？", peek: 1 });
  assert.deepEqual(sent, [[1, x.record.seq]]);
  assert.deepEqual(log.state.said.slice(1).map((p) => p.session), [undefined, undefined, undefined]);
  server.closeAll();
});

test("計画の「人がやる」項目を押すと済みになり、セッションに伝える。押したあとにセッションが書き直していたら断る", async () => {
  const log = new Log(), told = [];
  log.add("open", { session: 1, name: "権限" });
  log.add("plan", { session: 1, items: [{ text: "書く", status: "done" }, { text: "ロールを作る", status: "plan", who: "human" }] });
  const server = createServer({ log, sessions: { send: () => {}, checked: (s) => told.push(s) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const check = (b) => fetch(`http://127.0.0.1:${server.address().port}/api/check`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await check({ session: 1, index: 1, text: "ロールを作る", done: true })).status, 200);
  assert.equal(log.state.sessions[0].plan[1].status, "done");
  assert.equal(log.state.sessions[0].plans.at(-1).items[1].status, "done");
  assert.deepEqual(told, [1]);
  // 戻す
  await check({ session: 1, index: 1, text: "ロールを作る", done: false });
  assert.equal(log.state.sessions[0].plan[1].status, "plan");
  // 人がやる項目でない・書き直されて文が違う
  assert.equal((await check({ session: 1, index: 0, text: "書く", done: true })).status, 409);
  assert.equal((await check({ session: 1, index: 1, text: "別の項目", done: true })).status, 409);
  server.closeAll();
});

// ターミナルの窓のふり：開くものをそのまま bash で動かす（本物の script で包んだまま）
const fakeTerminal = (file) => { spawn("/bin/bash", [file], { stdio: "ignore" }); };
const fakeSessions = () => { const sent = []; return { sent, send: (id, seq) => sent.push([id, seq]) }; };
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("待ちきれなかった");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("押したシェルはターミナルの窓で動かし、終わったら終了コードと出力をそのセッションに届ける。画面から押したときだけ", async () => {
  const log = new Log(), sessions = fakeSessions();
  const fsm = await import("node:fs"), osm = await import("node:os"), pathm = await import("node:path");
  const room = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "dyve-run-"));
  log.add("open", { session: 1, name: "a", room });
  const server = createServer({ log, sessions, room, shell: "/bin/sh", terminal: fakeTerminal, runDir: pathm.join(room, ".runs") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runIt = (cmd, origin = base) => fetch(`${base}/api/run`, { method: "POST", headers: origin ? { origin } : {}, body: JSON.stringify({ cmd, session: 1 }) });
  assert.equal((await runIt("echo x", null)).status, 403);
  assert.equal((await (await runIt("printf '\\033[31mred\\033[0m\\n'; pwd; echo oops >&2; exit 3")).json()).ok, true);
  await until(() => sessions.sent.length);
  const said = log.state.said.at(-1);
  assert.deepEqual(sessions.sent, [[1, said.id]]);
  assert.match(said.text, /終了コード 3/);
  assert.match(said.text, /oops/);
  assert.match(said.text, /\nred\n/);
  assert.ok(said.text.includes(fsm.realpathSync(room)) || said.text.includes(room));
  // 計画の「人がやる」項目の run が終了コード 0 で終わったら、dyve が済みにする（0 でなければそのまま）
  log.add("plan", { session: 1, items: [{ text: "鍵を置く", status: "plan", who: "human", run: "true" }, { text: "落ちる", status: "plan", who: "human", run: "false" }] });
  await runIt("false");
  await until(() => sessions.sent.length === 2);
  assert.equal(log.state.sessions[0].plan[1].status, "plan");
  await runIt("true");
  await until(() => sessions.sent.length === 3);
  assert.equal(log.state.sessions[0].plan[0].status, "done");
  assert.equal(log.state.sessions[0].checks.at(-1).by, "dyve");
  server.closeAll();
});

test("ターミナルの出力から色・題・上書きした行・script の頭と終わりを外す", () => {
  assert.equal(plainTerm("Script started on x\n\x1b]0;dyve\x07\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\r\nab\x08c\n\nScript done on y\n"), "red\n100%\nac");
});

test("ターミナルが開けなければ、そう返す", async () => {
  const log = new Log();
  const osm = await import("node:os"), pathm = await import("node:path");
  const server = createServer({ log, room: osm.tmpdir(), terminal: (f, fail) => fail("ない"), runDir: pathm.join(osm.tmpdir(), "dyve-runs-test") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const events = [];
  const res = await fetch(`${base}/api/events`);
  const reader = res.body.getReader();
  const pump = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; events.push(new TextDecoder().decode(value)); } })().catch(() => {});
  await fetch(`${base}/api/run`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ cmd: "ls" }) });
  await until(() => events.join("").includes("event: run"));
  assert.match(events.join(""), /ターミナルを開けなかった：ない/);
  reader.cancel();
  server.closeAll();
  await pump;
});

test("押したファイルを手元のアプリで開く：途中からの場所は room から。ないものは断る", async () => {
  const log = new Log(), opened = [];
  const fsm = await import("node:fs"), osm = await import("node:os"), pathm = await import("node:path");
  const room = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "dyve-open-"));
  fsm.mkdirSync(pathm.join(room, "src"));
  fsm.writeFileSync(pathm.join(room, "src", "a.js"), "x");
  log.add("set", { key: "opener", value: "vscode" });
  const server = createServer({ log, room, opener: (o) => opened.push(o) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = (b, origin = base) => fetch(`${base}/api/open`, { method: "POST", headers: origin ? { origin } : {}, body: JSON.stringify(b) });
  assert.equal((await open({ path: "src/a.js", line: 42 })).status, 200);
  assert.deepEqual(opened, [{ file: pathm.join(room, "src", "a.js"), line: 42, col: null, how: "vscode" }]);
  assert.equal((await open({ path: "src/nope.js" })).status, 404);
  // 起きる場所に見つからなければ、そのセッションが触った場所（下のリポジトリなど）から探す
  fsm.mkdirSync(pathm.join(room, "repo", "lib"), { recursive: true });
  fsm.writeFileSync(pathm.join(room, "repo", "lib", "b.js"), "x");
  log.add("open", { session: 1, name: "a" });
  log.add("step", { session: 1, what: "tool", text: `Read ${pathm.join(room, "repo", "README.md")}` });
  assert.equal((await open({ path: "lib/b.js" })).status, 404);
  assert.equal((await open({ path: "lib/b.js", session: 1 })).status, 200);
  assert.equal(opened.at(-1).file, pathm.join(room, "repo", "lib", "b.js"));
  log.add("open", { session: 2, name: "b" });
  log.add("step", { session: 2, what: "tool", text: `Bash cd ${pathm.join(room, "repo")} && npm test` });
  assert.equal((await open({ path: "lib/b.js", session: 2 })).status, 200);
  assert.equal((await open({ path: "src/a.js" }, null)).status, 403);
  server.closeAll();
});

test("OS の既定で開くと動いてしまうものは見分ける", async () => {
  const { runnable } = await import("../src/server.js");
  const fsm = await import("node:fs"), osm = await import("node:os"), pathm = await import("node:path");
  const d = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "dyve-run-"));
  const f = (n, mode = 0o644) => { const p = pathm.join(d, n); fsm.writeFileSync(p, "x"); fsm.chmodSync(p, mode); return p; };
  assert.equal(runnable(f("a.md")), false);
  assert.equal(runnable(f("go.command")), true);
  assert.equal(runnable(f("tool", 0o755)), true);
});

test("カードを畳む・広げる。ないセッションは断る", async () => {
  const { log, base, close } = await up();
  log.add("open", { session: 1, name: "a" });
  log.add("end", { session: 1, result: "x" });
  const fold = (b) => fetch(`${base}/api/fold`, { method: "POST", body: JSON.stringify(b) });
  assert.equal((await fold({ session: 1, on: true })).status, 200);
  assert.equal(log.state.sessions[0].folded, true);
  assert.equal((await fold({ session: 9, on: true })).status, 404);
  close();
});

test("引き継いで起こし直す：セッションに引き継ぎを頼んで畳み待ちにし、done で終えたら畳む。畳み待ちのあいだは頼み直さない", async () => {
  const log = new Log(), asked = [];
  const sessions = { finish: (id, note) => asked.push([id, note]), unfinish: () => {} };
  const server = createServer({ log, sessions });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const handoff = (session) => fetch(`${base}/api/handoff`, { method: "POST", body: JSON.stringify({ session }) });
  log.add("open", { session: 1, name: "a" });
  log.add("end", { session: 1, result: "x" });
  assert.equal((await handoff(1)).status, 200);
  assert.equal(asked.length, 1);
  assert.match(asked[0][1], /^［dyve：人が、このパネルを新しいセッションに引き継いで起こし直したい/);
  assert.match(asked[0][1], /dyve の open で/);
  const x = log.state.sessions[0];
  assert.equal(x.closing, true);
  assert.equal(x.flow.at(-1).text, "新しいセッションに引き継ぐよう頼んだ");
  assert.equal((await handoff(1)).status, 409);
  assert.equal(asked.length, 1);
  log.add("turn", { session: 1, says: [] });
  log.add("done", { session: 1 });
  log.add("end", { session: 1, result: "B に引き継いだ" });
  assert.equal(x.folded, true);
  assert.equal((await handoff(9)).status, 404);
  server.close();
});

test("畳む：仕上げてから（既定）なら、やり残しがありそうなものはセッションに仕上げを頼んで畳み待ちにする。done で終えたら畳む。もう一度畳めばすぐ畳む", async () => {
  const log = new Log(), asked = [], stopped = [], closed = [];
  const sessions = { finish: (id) => asked.push(id), unfinish: () => {}, stop: (id) => stopped.push(id), close: (id) => closed.push(id) };
  const server = createServer({ log, sessions });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const fold = (session) => fetch(`${base}/api/fold`, { method: "POST", body: JSON.stringify({ session, on: true }) }).then((r) => r.json());
  // 人を待って止まったもの（計画が残っている）：仕上げを頼み、done で終えたら畳む
  log.add("open", { session: 1, name: "a" });
  log.add("plan", { session: 1, items: [{ text: "直す", status: "doing" }] });
  log.add("end", { session: 1, result: "x" });
  assert.equal((await fold(1)).finishing, true);
  assert.deepEqual(asked, [1]);
  const x = log.state.sessions[0];
  assert.equal(x.closing, true);
  log.add("turn", { session: 1, says: [] });
  log.add("done", { session: 1 });
  log.add("end", { session: 1, result: "片付けた" });
  assert.equal(x.folded, true);
  assert.equal(x.closing, undefined);
  // 閉じない理由を答えたら（done なし）、開いたまま
  log.add("open", { session: 2, name: "b" });
  log.add("plan", { session: 2, items: [{ text: "CI", status: "wait" }] });
  log.add("end", { session: 2, result: "x" });
  await fold(2);
  log.add("turn", { session: 2, says: [] });
  log.add("end", { session: 2, result: "CI を待っているので閉じない" });
  const y = log.state.sessions[1];
  assert.deepEqual([y.folded, y.closing], [false, undefined]);
  // 動いているもので畳み待ちのとき、もう一度畳めば止めて畳む
  log.add("turn", { session: 2, says: [] });
  await fold(2);
  assert.equal(y.closing, true);
  await fold(2);
  assert.deepEqual(stopped, [2]);
  log.add("end", { session: 2, stopped: true });
  assert.equal(y.folded, true);
  // 終えたもの（自分の項目が残っていない）・すぐの設定は、すぐ畳んでプロセスも閉じる
  log.add("open", { session: 3, name: "c" });
  log.add("turn", { session: 3, says: [] });
  log.add("done", { session: 3 });
  log.add("end", { session: 3, result: "x" });
  assert.equal((await fold(3)).finishing, undefined);
  assert.equal(log.state.sessions[2].folded, true);
  assert.deepEqual(closed, [3]);
  log.add("set", { key: "close", value: "now" });
  log.add("open", { session: 4, name: "d" });
  log.add("end", { session: 4, result: "x" });
  await fold(4);
  assert.equal(log.state.sessions[3].folded, true);
  assert.deepEqual(asked, [1, 2, 2]);
  server.closeAll();
});

test("作業する場所を変える：あるフォルダだけ。画面から押したときだけ。シェルはそのセッションの場所で動く", async () => {
  const fsm = await import("node:fs"), osm = await import("node:os"), pathm = await import("node:path");
  const room = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "dyve-room-"));
  fsm.mkdirSync(pathm.join(room, "sub"));
  const log = new Log();
  const server = createServer({ log, room });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (u, b, origin = base) => fetch(`${base}${u}`, { method: "POST", headers: origin ? { origin } : {}, body: JSON.stringify(b) });
  assert.equal((await post("/api/room", { path: "sub" })).status, 200);
  assert.equal(log.state.room, pathm.join(room, "sub"));
  assert.equal((await post("/api/room", { path: "nope" })).status, 404);
  assert.equal((await post("/api/room", { path: room }, null)).status, 403);
  log.add("open", { session: 1, name: "a", room: pathm.join(room, "sub") });
  const ran = [];
  server.closeAll();
  const server2 = createServer({ log, room, terminal: (f) => ran.push(f), runDir: pathm.join(room, ".runs") });
  await new Promise((r) => server2.listen(0, "127.0.0.1", r));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  await fetch(`${base2}/api/run`, { method: "POST", headers: { origin: base2 }, body: JSON.stringify({ cmd: "pwd", session: 1 }) });
  assert.match(fsm.readFileSync(ran[0], "utf8"), new RegExp(`cd '${pathm.join(room, "sub")}'`));
  server2.closeAll();
});

test("自動で引き継ぐ：設定で選んだときだけ、見回りで条件に合うセッションに引き継ぎを頼む", async () => {
  const log = new Log(), asked = [];
  const sessions = { finish: (id, note) => asked.push([id, note]), unfinish: () => {} };
  const server = createServer({ log, sessions, autoTick: 20 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  log.add("open", { session: 1, name: "CI" });
  log.add("turn", { session: 1, says: [] });
  log.add("agents", { session: 1, live: ["CI を待つ"], kinds: ["shell"], cmds: ["until x; do sleep 60; done"] });
  log.add("plan", { session: 1, items: [{ text: "CI", status: "wait", watch: "CI を待つ" }] });
  log.add("ctx", { session: 1, used: 250000, window: 1000000 });
  log.add("end", { session: 1, result: "待っている" });
  log.state.sessions[0].endedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const wait = () => new Promise((r) => setTimeout(r, 80));
  await wait();
  assert.equal(asked.length, 0);
  log.add("set", { key: "handoff", value: "auto" });
  await wait();
  assert.equal(asked.length, 1);
  assert.match(asked[0][1], /引き継いで起こし直したい/);
  const x = log.state.sessions[0];
  assert.equal(x.closing, true);
  assert.equal(x.handoff.watches[0].cmd, "until x; do sleep 60; done");
  // 引き継がない理由を答えて開いたままでも、もう頼まない
  log.add("turn", { session: 1, says: [] });
  log.add("end", { session: 1, result: "いまは引き継がない" });
  x.endedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  await wait();
  assert.equal(asked.length, 1);
  server.closeAll();
});
