import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Log } from "../src/log.js";
import { Sessions, withPointed } from "../src/sessions.js";
import { toKakari, callIn, routePrompt, boardPrompt } from "../src/kakari.js";
import { k2Of, k2Proposal, K2down, decisionOf } from "../src/k2down.js";
import { userPart, ownFile } from "../src/user.js";
import { rolesOf, memoryDir } from "../src/server.js";
import { callName } from "../src/state.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "dyve-roles-"));

test("呼び名：既定は係。人が変えられ、空なら係に戻る。記号や「新規」とぶつかる名前は断る", () => {
  const log = new Log();
  assert.equal(log.state.call, "係");
  log.add("call", { name: "受付" });
  assert.equal(log.state.call, "受付");
  log.add("call", { name: "" });
  assert.equal(log.state.call, "係");
  assert.throws(() => callName("A係"));
  assert.throws(() => callName("新規の人"));
  assert.throws(() => callName("受 付"));
  assert.throws(() => callName("とても長い呼び名です"));
});

test("呼び名で呼べば、覗いていても係に回す。前の名前の「係」でも呼べる", () => {
  assert.ok(toKakari("受付、いまどうなってる", "受付"));
  assert.ok(toKakari("受付", "受付"));
  assert.ok(toKakari("係、いまどうなってる", "受付"));
  assert.ok(!toKakari("受付けの画面を直して", "受付"));
  assert.ok(!toKakari("係数を直して", "受付"));
  assert.ok(toKakari("新規で調べて", "受付"));
});

test("係への指示と係に渡す一通の「係」を呼び名にする（「関係」は変えない）", () => {
  assert.equal(callIn("あなたは係です。関係のないもの", "受付"), "あなたは受付です。関係のないもの");
  assert.equal(callIn("あなたは係です", "係"), "あなたは係です");
  const log = new Log();
  log.add("call", { name: "受付" });
  const a = log.add("say", { text: "いまどうなってる" });
  log.add("route", { say: a.seq, session: null, self: true });
  const b = log.add("say", { text: "次は？" });
  assert.match(routePrompt(log.state, [log.state.said.at(-1)]), /受付が答えた/);
  assert.match(boardPrompt(log.state, log.state.said.find((s) => s.id === b.seq)), /受付が答えた/);
  // セッションに渡す清書の知らせも呼び名で
  const s = log.state.said.at(-1);
  assert.match(withPointed(log.state, { ...s, fair: "清書", text: "元" }), /上は受付が清書した文/);
});

test("係の書き足し：<呼び名>.md を読み、なければ 係.md を読む", () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, "係.md"), "前のくせ");
  assert.match(userPart(d, "受付", "係"), /前のくせ/);
  assert.equal(ownFile(d, "受付", "係"), path.join(d, "係.md"));
  fs.writeFileSync(path.join(d, "受付.md"), "新しいくせ");
  assert.match(userPart(d, "受付", "係"), /新しいくせ/);
  assert.doesNotMatch(userPart(d, "受付", "係"), /前のくせ/);
});

test("k2down：セッションが打ったコマンドから apply・reject・propose を拾う", () => {
  assert.deepEqual(k2Of(`k2down --dir "/a b" apply --decision dyve-s3-1 --problem "R-aaaaa のこと" R-k7m2q R-h4n8c`), { act: "apply", rules: ["R-k7m2q", "R-h4n8c"], decision: "dyve-s3-1" });
  assert.deepEqual(k2Of(`cd x && k2down reject --decision=dyve-s3-1 --problem p R-k7m2q`), { act: "reject", rules: ["R-k7m2q"], decision: "dyve-s3-1" });
  assert.deepEqual(k2Of(`k2down propose retire R-k7m2q --reason "古い"`), { act: "propose", rules: ["R-k7m2q"] });
  assert.deepEqual(k2Of(`/opt/bin/k2x apply --problem p R001`, "/opt/bin/k2x"), { act: "apply", rules: ["R001"] });
  assert.equal(k2Of("k2down list"), null);
  assert.equal(k2Of("ls"), null);
  assert.equal(k2Proposal("P-a2m4n"), "P-a2m4n");
  assert.equal(decisionOf(4), "dyve-s4-");
});

// 偽の起こし方（道具を一つ使って答える）
function fakeSpawn() {
  const procs = [];
  const spawn = (job, emit) => {
    let close;
    const done = new Promise((r) => (close = r));
    procs.push({ job, emit });
    return { done, write: () => {}, control: () => {}, end: () => close({ code: 0, stderr: "" }), kill: () => close({ code: 143, stderr: "" }) };
  };
  return { spawn, procs };
}

test("k2down の記録がうまくいったら、記録（k2）に残す。しくじったものは残さない", async () => {
  const log = new Log(), f = fakeSpawn();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", prompt: "P" });
  const id = sessions.open("認証");
  const r = log.add("say", { text: "認証を直して" });
  log.add("route", { say: r.seq, session: id });
  sessions.send(id, r.seq);
  const p = f.procs[0];
  const tool = (tid, command) => p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: tid, name: "Bash", input: { command } }] } });
  const result = (tid, text, is_error = false) => p.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: tid, content: text, is_error }] } });
  p.emit({ type: "system", subtype: "init", session_id: "c1" });
  tool("t1", `k2down --dir "/s" apply --decision dyve-s${id}-1 --problem "認証" R-k7m2q`);
  result("t1", "applied R-k7m2q");
  tool("t2", `k2down --dir "/s" apply --problem "x" R-zzzzz`);
  result("t2", "error: no such rule", true);
  tool("t3", `k2down --dir "/s" propose add "ルール" --decision dyve-s${id}-2`);
  result("t3", "P-a2m4n");
  p.emit({ type: "result", is_error: false, result: "済み", session_id: "c1" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log.state.k2.map(({ at, ...e }) => e), [
    { session: id, act: "apply", rules: ["R-k7m2q"], decision: `dyve-s${id}-1` },
    { session: id, act: "propose", rules: [], decision: `dyve-s${id}-2`, proposal: "P-a2m4n" },
  ]);
});

test("k2down の使い方に、このセッションの決断 ID の頭を書く", () => {
  const room = tmp();
  fs.writeFileSync(path.join(room, "rules.json"), JSON.stringify({ version: 2, rules: [] }));
  const k = new K2down({ log: new Log(), run: async () => "", list: () => "" });
  assert.match(k.prompt(room, 7), /apply --decision dyve-s7-<番号>/);
});

test("役の面：モデル・書き足し・場所ごとの CLAUDE.md とメモリ・k2down のルール", () => {
  const home = tmp(), user = tmp(), room = tmp();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "u");
  fs.writeFileSync(path.join(user, "用語.md"), "w");
  fs.writeFileSync(path.join(user, "係.md"), "k");
  fs.writeFileSync(path.join(room, "CLAUDE.md"), "c");
  fs.writeFileSync(path.join(room, "rules.json"), JSON.stringify({ version: 2, rules: [] }));
  const mem = memoryDir(home, room);
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, "MEMORY.md"), "- a");
  fs.writeFileSync(path.join(mem, "a.md"), "a");
  const log = new Log();
  log.add("room", { path: room });
  log.add("call", { name: "受付" });
  const k2down = new K2down({ log, run: async () => "", list: (dir, scope, json) => (json ? JSON.stringify({ rules: [{ id: "R-k7m2q", rule: "OAuth に統一する" }] }) : "") });
  const r = rolesOf({ log, roles: { user, kakari: { model: "haiku", hard: "sonnet" }, session: { model: null } }, k2down, home });
  assert.equal(r.call, "受付");
  assert.equal(r.kakari.model, "haiku");
  assert.equal(r.kakari.own, path.join(user, "係.md"));
  assert.equal(r.kakari.ownName, "係.md");
  assert.equal(r.kakari.glossary, path.join(user, "用語.md"));
  assert.equal(r.session.own, null);
  assert.equal(r.session.userClaude, path.join(home, ".claude", "CLAUDE.md"));
  assert.equal(r.rooms[0].claude, path.join(room, "CLAUDE.md"));
  assert.equal(r.rooms[0].memory.notes, 1);
  assert.deepEqual(r.rooms[0].k2.rules, [{ id: "R-k7m2q", rule: "OAuth に統一する" }]);
});
