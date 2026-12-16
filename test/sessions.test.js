import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Sessions, claudeArgs, toolLine, tempName, rosterOf, HANDOFF_NOTE, checkNote } from "../src/sessions.js";
import { unwatched } from "../src/state.js";

// 偽の起こし方：起こしたプロセスを覚える。writes は流し込んだ発言。answer(i) で i 番目のプロセスが一ターン答え、exit(i) で落ちる
function fakeSpawn() {
  const procs = [];
  const spawn = (job, emit) => {
    let close;
    const done = new Promise((r) => (close = r));
    const p = { job, emit, writes: [], controls: [], killed: false, ended: false, exit: (r) => close(r) };
    procs.push(p);
    return {
      done,
      write: (text) => p.writes.push(text),
      control: (id, request) => p.controls.push({ id, request }),
      end: () => { p.ended = true; close({ code: 0, stderr: "" }); },
      kill: () => { p.killed = true; close({ code: 143, stderr: "" }); },
    };
  };
  const tick = () => new Promise((r) => setImmediate(r));
  const answer = async (i, text = "答え", sid = `c${i}`) => {
    const p = procs[i];
    p.emit({ type: "system", subtype: "init", session_id: sid });
    p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "price" } }, { type: "text", text }] } });
    p.emit({ type: "assistant", parent_tool_use_id: "x", message: { content: [{ type: "text", text: "中の話" }] } });
    p.emit({ type: "result", is_error: false, result: text, session_id: sid });
    await tick();
  };
  return { spawn, procs, answer, tick };
}
// 流し込んだ文の、頭の一行（記号と名前）を除いた本文
const body = (text) => text.replace(/^(［dyve：[^\n]*］\n)+\n/, "");
const setup = ({ slots = 3, idle } = {}) => {
  const log = new Log(), f = fakeSpawn();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", slots, prompt: "P", ...(idle ? { idle } : {}) });
  const say = (text, session) => { const r = log.add("say", { text }); log.add("route", { say: r.seq, session }); sessions.send(session, r.seq); return r.seq; };
  return { log, sessions, say, ...f };
};

test("起こしっぱなしで発言を流し込む形。道具を絞らず、聞かずに進める。続きは --resume", () => {
  const a = claudeArgs({ prompt: "P" });
  assert.equal(a[a.indexOf("--input-format") + 1], "stream-json");
  assert.equal(a[a.indexOf("--output-format") + 1], "stream-json");
  assert.equal(a[a.indexOf("--permission-mode") + 1], "auto");
  assert.ok(!a.includes("--allowedTools") && !a.includes("--disallowedTools"));
  assert.ok(!a.includes("--resume"));
  const b = claudeArgs({ prompt: "P", resume: "c1", model: "sonnet" });
  assert.equal(b[b.indexOf("--resume") + 1], "c1");
  assert.equal(b[b.indexOf("--model") + 1], "sonnet");
  assert.ok(!a.includes("--effort"));
  const e = claudeArgs({ prompt: "P", effort: "high" });
  assert.equal(e[e.indexOf("--effort") + 1], "high");
  assert.ok(!b.includes("--resume-session-at"));
  // 巻き戻したあとは、その答えまでで切って枝分かれさせる
  const r = claudeArgs({ prompt: "P", resume: "c1", resumeAt: "m3" });
  assert.equal(r[r.indexOf("--resume-session-at") + 1], "m3");
  assert.ok(r.includes("--fork-session"));
  // dyve の道具の口を足すときは、その道具だけ聞かずに使える
  const c = claudeArgs({ prompt: "P", mcp: "http://127.0.0.1:1/mcp/k/3" });
  assert.deepEqual(JSON.parse(c[c.indexOf("--mcp-config") + 1]), { mcpServers: { dyve: { type: "http", url: "http://127.0.0.1:1/mcp/k/3" } } });
  assert.deepEqual(c.slice(c.indexOf("--allowedTools") + 1), ["mcp__dyve__ask", "mcp__dyve__plan", "mcp__dyve__done", "mcp__dyve__name", "mcp__dyve__relay", "mcp__dyve__pass", "mcp__dyve__quiet", "mcp__dyve__open", "mcp__dyve__ready", "mcp__dyve__unready", "mcp__dyve__reply"]);
});

test("一ターン：出来事を記録し、結果で待ちになる。中で呼ばれたものは出さない。プロセスは起きたまま", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const id = sessions.open("料金");
  say("料金を調べて", id);
  assert.equal(body(procs[0].writes[0]), "料金を調べて");
  assert.equal(procs[0].job.cwd, "/room");
  assert.equal(log.state.sessions[0].status, "run");
  await answer(0, "月 20 ドル");
  const x = log.state.sessions[0];
  assert.equal(x.status, "wait");
  assert.equal(x.claude, "c0");
  assert.equal(x.last, "月 20 ドル");
  assert.deepEqual(x.flow.map((f) => f.text), ["料金を調べて", "Grep price", "月 20 ドル"]);
  // 続きは同じプロセスに流し込む（起こし直さない）
  say("年払いも", id);
  assert.equal(procs.length, 1);
  assert.equal(body(procs[0].writes[1]), "年払いも");
});

test("答えている途中の発言は、待たずにそのまま差し込み、同じターンに足す", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const id = sessions.open("料金");
  const a = say("料金を調べて", id);
  const b = say("やっぱり年払いで", id);
  assert.equal(procs.length, 1);
  assert.deepEqual(procs[0].writes.map(body), ["料金を調べて", "やっぱり年払いで"]);
  assert.deepEqual(log.state.sessions[0].turn, [a, b]);
  await answer(0);
  assert.ok(log.state.said.every((s) => s.done));
  assert.equal(log.state.chat.filter((c) => c.reply).length, 1);
});

test("答え終えたあとに差し込みでまた動きだしたら、動いていることにする", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const id = sessions.open("a");
  say("x", id);
  await answer(0);
  assert.equal(log.state.sessions[0].status, "wait");
  procs[0].emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "追いかけて届いた分も見ます" }] } });
  assert.equal(log.state.sessions[0].status, "run");
});

test("同時に答えているのは slots まで。空いたら待たせていたものを渡す", async () => {
  const { sessions, say, procs, answer } = setup({ slots: 1 });
  const a = sessions.open("a"), b = sessions.open("b");
  say("一つめ", a);
  say("二つめ", b);
  assert.equal(procs.length, 1);
  // 答えている途中のセッションへの差し込みは、空きを待たない
  say("一つめの続き", a);
  assert.equal(procs[0].writes.length, 2);
  await answer(0);
  assert.equal(procs.length, 2);
  assert.equal(body(procs[1].writes[0]), "二つめ");
});

test("答えている途中で落ちたら失敗として残す。しばらく使わなくて閉じたときは何も残さない", async () => {
  const { log, sessions, say, procs, answer, tick } = setup({ idle: 5 });
  const id = sessions.open("x");
  say("やって", id);
  procs[0].exit({ code: 1, stderr: "warn\nError: ログインしていない\n" });
  await tick();
  assert.equal(log.state.sessions[0].status, "fail");
  assert.equal(log.state.sessions[0].last, "Error: ログインしていない");
  // 起こし直して答え、しばらく待つと閉じる。次の発言で --resume で起き直す
  say("もう一度", id);
  assert.equal(procs.length, 2);
  await answer(1, "できた", "c9");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(procs[1].ended);
  assert.equal(log.state.sessions[0].status, "wait");
  say("続き", id);
  assert.equal(procs.length, 3);
  assert.equal(procs[2].job.args[procs[2].job.args.indexOf("--resume") + 1], "c9");
});

test("道具の一行", () => {
  assert.equal(toolLine("Read", { file_path: "a.md" }), "Read a.md");
  assert.equal(toolLine("mcp__slack__search", { query: "料金" }), "mcp__slack__search 料金");
  assert.equal(toolLine("Task", {}), "Task");
});

test("止める：答えている途中はターンだけを止める（interrupt）。プロセスは残し、止まるまで次の発言は待たせる。チャットには返さない", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("料金");
  say("料金を調べて", id);
  assert.ok(sessions.stop(id).ok);
  assert.deepEqual(procs[0].controls.at(-1).request, { subtype: "interrupt" });
  assert.ok(!procs[0].killed);
  // 止まるまでに届いた発言は、止めたターンに混ぜずに待たせる
  say("やっぱり続けて", id);
  assert.equal(procs[0].writes.length, 1);
  procs[0].emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "c0" });
  await tick();
  const x = log.state.sessions[0];
  assert.equal(x.flow.findLast((f) => f.who === "note").text, "止めた");
  assert.equal(log.state.chat.filter((c) => c.reply).length, 0);
  // 止まったら、待たせていた発言を同じプロセスに渡す（起こし直さない）
  assert.equal(procs.length, 1);
  assert.equal(body(procs[0].writes.at(-1)), "やっぱり続けて");
  assert.equal(log.state.sessions[0].status, "run");
});

test("止める：止めている途中にもう一度押したら、プロセスごと止める。続きを話せば起き直す", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("料金");
  say("料金を調べて", id);
  assert.ok(sessions.stop(id).ok);
  assert.ok(sessions.stop(id).ok);
  await tick();
  assert.ok(procs[0].killed);
  assert.equal(log.state.sessions[0].status, "stop");
  say("やっぱり続けて", id);
  assert.equal(procs.length, 2);
});

test("取り消す：空きを待っているなら渡さず、答えているところなら止めずに、進めないよう知らせる。答え終えたものは取り消せない", async () => {
  const { log, sessions, say, procs, answer, tick } = setup({ slots: 1 });
  const a = sessions.open("a"), b = sessions.open("b");
  const x = say("一つめ", a);
  const y = say("二つめ", b);
  assert.ok(sessions.cancel(y));
  await answer(0);
  assert.equal(procs.length, 1, "取り消したものは渡さない");
  assert.equal(log.state.said.find((p) => p.id === y).canceled, true);
  assert.equal(sessions.cancel(x), false);
  // 二つの発言で動いているターンなら、止めずに知らせる
  const z = say("税込みも", a);
  say("年払いも", a);
  assert.ok(sessions.cancel(z));
  await tick();
  assert.ok(!procs[0].killed);
  assert.match(procs[0].writes.at(-1), /^［dyve：人が、さっき届いた発言「税込みも」を取り消した。その頼みは進めない/);
  assert.equal(log.state.sessions[0].status, "run");
  assert.equal(log.state.sessions[0].flow.at(-1).text, "取り消した");
});

test("取り消した・付け替えた発言だけで始まったターンは、裏で何も動いていなければ止め、前の答えと状態に戻す。止まるまでに届いた発言は待たせて渡す", async () => {
  const { log, sessions, say, procs, answer, tick } = setup();
  const a = sessions.open("a");
  say("一つめ", a);
  await answer(0, "前の答え");
  const z = say("別件の頼み", a);
  assert.ok(sessions.cancel(z));
  await tick();
  assert.deepEqual(procs[0].controls.at(-1).request, { subtype: "interrupt" });
  const n = procs[0].writes.length;
  say("続きを", a);
  assert.equal(procs[0].writes.length, n, "止まるまで待たせる");
  procs[0].emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "c0" });
  await tick();
  const x = log.state.sessions[0];
  assert.equal(x.last, "前の答え");
  assert.ok(x.flow.some((f) => f.text === "取り消した・付け替えた発言のターンを止めた"));
  assert.equal(log.state.chat.filter((c) => c.reply).length, 1);
  assert.equal(body(procs[0].writes.at(-1)), "続きを");
});

test("取り消して発言が一つもなくなったセッションは、一覧から外す", async () => {
  const { log, sessions, say, tick } = setup();
  const id = sessions.open("間違い");
  const a = say("独り言", id);
  sessions.cancel(a);
  await tick();
  assert.equal(log.state.sessions[0].hidden, true);
});

test("届け先を変える：前のセッションは止めずに、その発言は進めないよう知らせ、新しい先へ渡す。間違って起きたセッションは外す", async () => {
  const { log, sessions, say, procs, answer, tick } = setup();
  const a = sessions.open("料金");
  say("料金を調べて", a);
  await answer(0);
  const wrong = sessions.open("年払い");
  const s = say("年払いも", wrong);
  assert.ok(sessions.move(s, a));
  await tick();
  assert.ok(!procs[1].killed);
  // その発言だけで起きたターンなので、知らせずに止める
  assert.deepEqual(procs[1].controls.at(-1).request, { subtype: "interrupt" });
  assert.equal(body(procs[0].writes.at(-1)), "年払いも");
  const st = log.state;
  assert.equal(st.said.find((p) => p.id === s).session, a);
  assert.equal(st.sessions.find((x) => x.id === wrong).hidden, true);
  // 新しく起こす先へ
  await answer(0);
  assert.ok(sessions.move(s, "new"));
  assert.equal(log.state.sessions.at(-1).name, "年払いも");
  assert.equal(log.state.sessions.at(-1).temp, true);
  // 名前が仮なら、セッションに付け直すよう添える
  assert.match(procs.at(-1).writes[0], /名前は仮/);
  assert.equal(procs.length, 3);
  assert.ok(!log.state.sessions.find((x) => x.id === a).hidden);
});

test("清書したものがあれば、セッションにはそれを渡す", () => {
  const { log, sessions, procs } = setup();
  const id = sessions.open("a");
  const s = log.add("say", { text: "えー料金を" }).seq;
  log.add("route", { say: s, session: id, fair: "料金を" });
  sessions.send(id, s);
  // 元の文も削らずに添える（貼り付けた材料が清書で落ちても届くように）
  assert.equal(body(procs[0].writes[0]), "料金を\n\n［dyve：上は係が清書した文。人が言った・貼った元の文はそのまま次に写す］\nえー料金を");
});

test("仮の名前：URL はホストだけにし、20 字で切る", () => {
  assert.equal(tempName("https://github.com/a/b/pull/3 を見て"), "github.com を見て");
  assert.equal(tempName("   "), "頼まれたこと");
  assert.equal(tempName("あ".repeat(30)).length, 20);
});

test("裏で動いているサブエージェント：始まりと終わりを記録し、止めるときは名前を返して確かめる。止めたら何が止まったか書く", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  const p = procs[0];
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "a1", name: "Agent", input: { description: "料金を調べる", run_in_background: true } }, { type: "tool_use", id: "a2", name: "Agent", input: { description: "仕様を読む" } }] } });
  p.emit({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "a1", description: "料金を調べる" });
  p.emit({ type: "system", subtype: "task_started", task_id: "t9", description: "npm test" });
  assert.deepEqual(log.state.sessions[0].agents, ["料金を調べる", "仕様を読む", "npm test"]);
  // 裏で動かしたものは、呼び出しの答えが返っても動いている。前で動かしたものは、答えが返ったら終わり
  p.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "a1" }, { type: "tool_result", tool_use_id: "a2" }] } });
  p.emit({ type: "system", subtype: "task_notification", task_id: "t9", status: "completed" });
  assert.deepEqual(log.state.sessions[0].agents, ["料金を調べる"]);
  // 本体のターンが終わっても、裏で動いているあいだは閉じない。止めるには確かめが要る
  p.emit({ type: "result", is_error: false, result: "待っている" });
  assert.equal(log.state.sessions[0].status, "wait");
  // 一つずつ止められるもの（Claude Code のタスク）は、その鍵も返す
  assert.deepEqual(sessions.stop(id), { ok: false, agents: ["料金を調べる"], keys: ["a1"] });
  assert.deepEqual(log.state.sessions[0].agentKeys, ["a1"]);
  assert.ok(!p.killed);
  // 確かめたら、プロセスは止めずに、裏のものを一つずつ止める
  assert.ok(sessions.stop(id, true).ok);
  await tick();
  assert.ok(!p.killed);
  assert.deepEqual(p.controls.at(-1).request, { subtype: "stop_task", task_id: "t1" });
  assert.equal(log.state.sessions[0].flow.at(-1).text, "裏の 料金を調べる を止めた");
  p.emit({ type: "system", subtype: "task_notification", task_id: "t1", status: "stopped" });
  assert.deepEqual(log.state.sessions[0].agents, []);
});

test("裏に回したサブエージェントの呼び出しが断られたら（is_error）、動いているものから外す", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  const p = procs[0];
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "a1", name: "Agent", input: { description: "下調べ", run_in_background: true } }] } });
  assert.deepEqual(log.state.sessions[0].agents, ["下調べ"]);
  p.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "a1", is_error: true, content: "権限で断られた" }] } });
  assert.deepEqual(log.state.sessions[0].agents, []);
});

test("裏のものが動いたままターンを止めたら、裏のものは残す。一つずつ止められないものが残っていれば、確かめてプロセスごと止める", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  const p = procs[0];
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "a1", name: "Agent", input: { description: "下調べ", run_in_background: true } }] } });
  assert.ok(sessions.stop(id).ok);
  p.emit({ type: "result", subtype: "error_during_execution", is_error: true });
  await tick();
  let x = log.state.sessions[0];
  assert.equal(x.status, "stop");
  assert.equal(x.flow.at(-1).text, "止めた。裏の 下調べ は動いたまま");
  assert.deepEqual(x.agents, ["下調べ"]);
  // タスクの ID がわからないものは、一つずつは止められない
  assert.deepEqual(sessions.stop(id), { ok: false, agents: ["下調べ"], keys: [null] });
  log.add("ask" + "s", { session: id, questions: [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }] });
  assert.ok(sessions.stop(id, true).ok);
  await tick();
  assert.ok(p.killed);
  x = log.state.sessions[0];
  assert.equal(x.flow.at(-1).text, "止めた。裏で動いていた 下調べ も止まった。質問は画面に残してある");
  assert.deepEqual(x.agents, []);
});

test("裏のものが終わりを知らせたら、動いていないことにする", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  const p = procs[0];
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "a1", name: "Task", input: { description: "下調べ", run_in_background: true } }] } });
  p.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "a1" }] } });
  p.emit({ type: "result", is_error: false, result: "待つ" });
  assert.deepEqual(log.state.sessions[0].agents, ["下調べ"]);
  p.emit({ type: "system", subtype: "task_notification", tool_use_id: "a1", status: "completed" });
  assert.deepEqual(log.state.sessions[0].agents, []);
});

test("届け間違いの発言で質問が変わっていたら、付け替えたときにターンの前の質問へ戻す", () => {
  const { log, sessions, say, procs } = setup();
  const a = sessions.open("料金");
  const q = [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }];
  log.add("asks", { session: a, questions: q, by: "session" });
  const s = say("年払いも", a);
  // 届け間違いの発言を答えと読んで、質問を下げた
  log.add("asks", { session: a, questions: [], by: "session" });
  const b = sessions.open("年払い");
  assert.ok(sessions.move(s, b));
  const x = log.state.sessions.find((y) => y.id === a);
  assert.deepEqual(x.asks.questions, q);
  assert.ok(x.flow.some((f) => f.text === "質問を元に戻した"));
  assert.ok(x.flow.some((f) => f.text === "→ B「年払い」へ付け替えた"));
  assert.ok(!procs[0].killed);
});

test("指しているものがあれば、元の文のまま添えて渡す。付け替えても残る", () => {
  const { log, sessions, procs } = setup();
  const a = sessions.open("料金");
  log.add("end", { session: a, result: "次は請求書を直せます" });
  const p = log.add("say", { text: "えー請求書も" }).seq;
  log.add("route", { say: p, session: a, fair: "請求書も" });
  const b = sessions.open("それ");
  const s = log.add("say", { text: "新規でそれやって" }).seq;
  log.add("route", { say: s, session: b, ref: [p], from: a, quote: "次は請求書を直せます" });
  sessions.send(b, s);
  assert.equal(body(procs[0].writes[0]), "新規でそれやって\n\n［dyve：この発言が指しているもの（人の言葉と、ほかのセッションの答えをそのまま写したもの）］\n人の前の発言：請求書も\nA「料金」の最後の答え：\n次は請求書を直せます");
  log.add("route", { say: s, session: a });
  assert.deepEqual(log.state.said.find((q) => q.id === s).ref, [p]);
});

test("分けて届けた発言は、受け持つところとほかの受け持ちを添えて渡す。取り消した先は外す", () => {
  const { log, sessions, procs } = setup();
  const a = sessions.open("料金"), b = sessions.open("Slack"), c = sessions.open("仕様");
  const s = log.add("say", { text: "料金と Slack と仕様" }).seq;
  const t = log.add("say", { text: "料金と Slack と仕様", of: s }).seq;
  const u = log.add("say", { text: "料金と Slack と仕様", of: s }).seq;
  log.add("route", { say: s, session: a, part: "料金" });
  log.add("route", { say: t, session: b, part: "Slack" });
  log.add("route", { say: u, session: c, part: "仕様" });
  log.add("cancel", { say: u });
  sessions.send(a, s);
  assert.equal(body(procs[0].writes[0]), "料金と Slack と仕様\n\n［dyve：この発言はいくつかの頼みを含むので、分けて届けた。あなたが受け持つのは「料金」。ほかは B「Slack」 が受け持つので、そちらには手を出さない］");
});

test("サブエージェントの中の道具は、呼んだときの名前を付けて出す。中の文は出さない", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("料金");
  say("料金を調べて", id);
  const p = procs[0];
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Agent", input: { description: "競合の料金", prompt: "…" } }] } });
  p.emit({ type: "assistant", parent_tool_use_id: "t1", message: { content: [{ type: "text", text: "調べます" }, { type: "tool_use", name: "WebFetch", input: { url: "https://example.com/pricing" } }] } });
  const x = log.state.sessions[0];
  assert.deepEqual(x.flow.slice(1).map((f) => [f.text, f.sub]), [["Agent 競合の料金", undefined], ["WebFetch https://example.com/pricing", "競合の料金"]]);
  assert.equal(x.last, "競合の料金：WebFetch https://example.com/pricing");
  assert.deepEqual(x.info, [{ kind: "page", ref: "https://example.com/pricing" }]);
  assert.equal(x.status, "run");
});

// 偽のターン：渡した発言が ID 付きで返り、答えに ID が付く
const turnOf = (procs) => (i, uuid, text, prompt = null) => {
  procs[i].emit({ type: "system", subtype: "init", session_id: "c0" });
  if (prompt) procs[i].emit({ type: "user", uuid: prompt, parent_tool_use_id: null, message: { role: "user", content: "x" } });
  procs[i].emit({ type: "user", uuid: "tr", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", content: "" }] } });
  procs[i].emit({ type: "assistant", uuid, parent_tool_use_id: null, message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.js" } }, { type: "text", text }] } });
  procs[i].emit({ type: "result", is_error: false, result: text, session_id: "c0" });
};

test("巻き戻す：その発言から後を外し、一つ前のターンの最後の答えから枝分かれさせて起こす", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const emit = turnOf(procs);
  const id = sessions.open("料金");
  const a = say("料金を", id);
  emit(0, "m1", "月 10 ドル");
  log.add("plan", { session: id, items: [{ text: "一", status: "done" }] });
  const b = say("年払いも", id);
  // 動いているあいだは戻せない
  assert.equal((await sessions.rewind(id, b)).ok, false);
  emit(0, "m2", "年 100 ドル");
  log.add("plan", { session: id, items: [{ text: "二", status: "doing" }] });
  assert.equal((await sessions.rewind(id, 999)).ok, false);
  assert.deepEqual(await sessions.rewind(id, b), { ok: true });
  const x = log.state.sessions.find((y) => y.id === id);
  assert.deepEqual(x.flow.map((f) => f.who), ["human", "tool", "ai", "note"]);
  assert.equal(x.last, "月 10 ドル");
  assert.equal(x.plan[0].text, "一");
  assert.equal(log.state.said.find((s) => s.id === b).rewound, true);
  assert.equal(procs[0].ended, true);
  // 次の発言で、m1 までで切って枝分かれさせて起きる
  say("月払いで", id);
  const args = procs[1].job.args;
  assert.equal(args[args.indexOf("--resume") + 1], "c0");
  assert.equal(args[args.indexOf("--resume-session-at") + 1], "m1");
  procs[1].emit({ type: "system", subtype: "init", session_id: "c9" });
  assert.equal(log.state.sessions.find((y) => y.id === id).resumeAt, null);
  // 最初の発言まで戻したら、会話を新しく始める
  await answer(1);
  assert.equal((await sessions.rewind(id, a)).ok, true);
  assert.equal(log.state.sessions.find((y) => y.id === id).claude, null);
  say("やり直し", id);
  assert.ok(!procs[2].job.args.includes("--resume"));
});

test("巻き戻すときファイルも：その発言の ID で戻してから会話を戻す。戻せなければ会話も戻さない", async () => {
  const log = new Log(), f = fakeSpawn(), restored = [];
  let fail = false;
  const restore = async (job) => { restored.push(job); return fail ? { ok: false, error: "だめ" } : { ok: true }; };
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", prompt: "P", restore });
  const say = (text, session) => { const r = log.add("say", { text }); log.add("route", { say: r.seq, session }); sessions.send(session, r.seq); return r.seq; };
  const emit = turnOf(f.procs);
  const id = sessions.open("料金");
  say("料金を", id);
  emit(0, "m1", "月 10 ドル", "u1");
  const b = say("年払いも", id);
  emit(0, "m2", "年 100 ドル", "u2");
  const x = () => log.state.sessions.find((y) => y.id === id);
  // 道具の結果は発言の ID と取り違えない
  assert.deepEqual(x().turns.map((t) => t.prompt), ["u1", "u2"]);
  assert.ok(f.procs[0].job.args.includes("--replay-user-messages"));
  fail = true;
  assert.deepEqual(await sessions.rewind(id, b, true), { ok: false, message: "ファイルを戻せなかった：だめ" });
  assert.equal(x().turns.length, 2);
  fail = false;
  assert.deepEqual(await sessions.rewind(id, b, true), { ok: true });
  assert.deepEqual(restored.at(-1), { claude: "c0", uuid: "u2", cwd: "/room" });
  assert.equal(x().flow.at(-1).text, "ここまで戻した（ファイルも）");
});

test("セッションは、開いたときの場所で起きる。あとで場所を変えても、続きは同じ場所で", async () => {
  const { log, sessions, say, procs, answer } = setup();
  log.add("room", { path: "/one" });
  const a = sessions.open("a");
  log.add("room", { path: "/two" });
  const b = sessions.open("b");
  say("x", a);
  say("y", b);
  assert.deepEqual(procs.map((p) => p.job.cwd), ["/one", "/two"]);
  // 場所を決めていない記録なら、起動したときの場所
  const c = new Log(), f = fakeSpawn();
  const s2 = new Sessions({ log: c, spawn: f.spawn, room: "/room", prompt: "P" });
  const id = s2.open("c");
  assert.equal(c.state.sessions[0].room, "/room");
  s2.send(id, c.add("say", { text: "z" }).seq);
  assert.equal(f.procs[0].job.cwd, "/room");
});

test("利用枠：rate_limit_event を、変わったときだけ記録に置く", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("a");
  say("x", id);
  const ev = (u) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: u, resetsAt: 100 }, seven_day: { utilization: 0.394, resetsAt: 200 } } } });
  const before = log.state.seq;
  procs[0].emit(ev(0.21));
  procs[0].emit(ev(0.2101));
  procs[0].emit(ev(0.3));
  assert.equal(log.state.quota.five, 0.3);
  assert.equal(log.state.quota.week, 0.39);
  assert.equal(log.state.quota.fiveAt, 100);
  assert.equal(log.state.seq - before, 2);
});

test("会話の ID は届いた時点で記録に書く（立て直しても続きを頼めるように）", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("料金");
  say("調べて", id);
  procs[0].emit({ type: "system", subtype: "init", session_id: "c9" });
  assert.equal(log.state.sessions[0].claude, "c9");
  assert.equal(log.state.sessions[0].status, "run");
});

test("返事が空のターンは、最後の本文を返事にする", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("a");
  say("調べて", id);
  procs[0].emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "サブエージェントに任せた結果：42" }] } });
  procs[0].emit({ type: "result", is_error: false, result: "" });
  await tick();
  assert.equal(log.state.sessions[0].last, "サブエージェントに任せた結果：42");
  assert.equal(log.state.chat.at(-1).text, "サブエージェントに任せた結果：42");
});

test("流し込むたびに、自分の記号と名前、ほかのセッションの記号・名前・最後の一行を一行で添える", async () => {
  const { sessions, say, procs, answer } = setup();
  const a = sessions.open("料金");
  say("料金を調べて", a);
  assert.match(procs[0].writes[0].split("\n")[0], /^［dyve：このセッションは A「料金」。ほかのセッションはない］$/);
  await answer(0, "月 20 ドル\n詳しくは…");
  const b = sessions.open("競合");
  say("A と同じ形で競合も", b);
  const head = procs[1].writes[0].split("\n")[0];
  assert.match(head, /このセッションは B「競合」/);
  assert.match(head, /ほかのセッション：A「料金」（最後：月 20 ドル 詳しくは…）/);
});

test("ほかのセッションの一覧に、計画でやっている項目も添える（人がやる項目は除く）", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "リリース" });
  log.add("say", { text: "出して", to: 1 });
  log.add("plan", { session: 1, items: [{ text: "出す", status: "done" }, { text: "feature-x の不具合を直す", status: "doing" }, { text: "画面を見る", status: "doing", who: "human" }] });
  log.add("open", { session: 2, name: "PR" });
  assert.equal(rosterOf(log.state, 2), "ほかのセッション：A「リリース」（やっている：feature-x の不具合を直す）");
});

test("画面に出ている自分の質問を、ターンの頭に添える", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("料金");
  log.add("asks", { session: a, questions: [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }, { title: "時期", options: [{ label: "今月" }, { label: "来月" }] }] });
  say("甲で", a);
  assert.match(procs[0].writes[0], /^［dyve：このセッションは A「料金」。[^\n]*］\n［dyve：画面に出ているあなたの質問（まだ答えがない）：1\. 案（甲／乙）　2\. 時期（今月／来月）］\n\n甲で$/);
  await answer(0);
  log.add("asks", { session: a, questions: [] });
  say("次", a);
  assert.doesNotMatch(procs[0].writes[1], /画面に出ている/);
});

test("セッション.md を書き換えたら、動いているセッションにも次のターンの頭で新しい中身を渡す", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-user-"));
  fs.writeFileSync(path.join(dir, "セッション.md"), "敬語で");
  const log = new Log(), f = fakeSpawn();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", prompt: "P", user: dir });
  const say = (text, session) => { const r = log.add("say", { text }); log.add("route", { say: r.seq, session }); sessions.send(session, r.seq); };
  const a = sessions.open("料金");
  say("一つ目", a);
  assert.doesNotMatch(f.procs[0].writes[0], /書き換わった/);
  await f.answer(0);
  fs.writeFileSync(path.join(dir, "セッション.md"), "常体で");
  say("二つ目", a);
  assert.match(f.procs[0].writes[1], /書き足し（用語\.md・セッション\.md）が書き換わった[^\n]*\n\n## 利用者からの指示\n\n常体で\n/);
  assert.match(body(f.procs[0].writes[1]), /二つ目$/);
  await f.answer(0);
  say("三つ目", a);
  assert.doesNotMatch(f.procs[0].writes[2], /書き換わった/);
  assert.equal(f.procs.length, 1);
});

test("MCP のつながり：起きたときの一覧を記録に置く。変わらなければ増やさない", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  const init = (servers) => procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: servers });
  init([{ name: "dyve", status: "connected" }, { name: "slack", status: "failed" }]);
  init([{ name: "dyve", status: "connected" }, { name: "slack", status: "failed" }]);
  assert.equal(log.state.sessions[0].mcp[1].status, "failed");
  const n = log.state.seq;
  init([{ name: "dyve", status: "connected" }, { name: "slack", status: "connected" }]);
  assert.equal(log.state.seq, n + 1);
  assert.deepEqual(log.state.sessions[0].mcp.map((m) => m.status), ["connected", "connected"]);
});

test("MCP をつなぎ直す：起きているプロセスには mcp_reconnect を流し、返事のあと mcp_status で読み直す。眠っているものは次に起きたときにつなぐ", async () => {
  const { log, sessions, say, procs, answer } = setup({ idle: 5 });
  const a = sessions.open("a"), b = sessions.open("b");
  say("一つめ", a);
  say("二つめ", b);
  const servers = [{ name: "dyve", status: "connected" }, { name: "slack", status: "failed" }];
  procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: servers });
  procs[1].emit({ type: "system", subtype: "init", session_id: "c1", mcp_servers: servers });
  await answer(1);
  // b はしばらく使わず閉じる
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sessions.mcpReconnect("slack"), { ok: true, live: 1, later: 1 });
  const st = (id) => log.state.sessions.find((x) => x.id === id).mcp.find((m) => m.name === "slack").status;
  assert.equal(st(a), "pending");
  assert.equal(st(b), "later");
  const [re] = procs[0].controls;
  assert.deepEqual(re.request, { subtype: "mcp_reconnect", serverName: "slack" });
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: re.id } });
  const status = procs[0].controls[1];
  assert.deepEqual(status.request, { subtype: "mcp_status" });
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: status.id, response: { mcpServers: [{ name: "dyve", status: "connected" }, { name: "slack", status: "failed", error: "401" }] } } });
  assert.equal(st(a), "failed");
  assert.equal(log.state.sessions.find((x) => x.id === a).mcp[1].error, "401");
  // つながっていると出ていても、起きているプロセスにはつなぎ直しを流す（応えないことがあるため）。眠っているものは次に起きたときにつながるので触らない
  assert.deepEqual(sessions.mcpReconnect("dyve"), { ok: true, live: 1, later: 0 });
  assert.deepEqual(procs[0].controls.at(-1).request, { subtype: "mcp_reconnect", serverName: "dyve" });
  assert.equal(log.state.sessions.find((x) => x.id === b).mcp.find((m) => m.name === "dyve").status, "connected");
  // 全部：名前ごとに頼む（a は dyve と slack、b は眠っていてつながっていない slack だけ）
  const n = procs[0].controls.length;
  assert.deepEqual(sessions.mcpReconnectAll(), { ok: true, live: 2, later: 1 });
  assert.deepEqual(procs[0].controls.slice(n).map((c) => c.request.serverName).sort(), ["dyve", "slack"]);
  // 止めているもの（disabled）はつなぎ直さない
  log.add("mcp", { session: a, servers: [{ name: "dyve", status: "disabled" }] });
  log.add("mcp", { session: b, servers: [{ name: "dyve", status: "disabled" }] });
  assert.equal(sessions.mcpReconnect("dyve").ok, false);
});

test("MCP のつながり：ターンの終わりに mcp_status で読み直す。一覧を開いたら読み直し、ログインが要るものはつなぎ直しも頼む（同じものは間をあけて一度）", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("a");
  say("一つめ", a);
  procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: [{ name: "slack", status: "failed" }] });
  const at = log.state.sessions[0].mcpAt;
  assert.ok(at);
  await answer(0);
  const st = procs[0].controls.at(-1);
  assert.deepEqual(st.request, { subtype: "mcp_status" });
  // ターンの途中でつながったものに追いつく
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: st.id, response: { mcpServers: [{ name: "slack", status: "connected" }] } } });
  assert.equal(log.state.sessions[0].mcp[0].status, "connected");
  // 一覧を開いた：読み直し、ログインが要るものはつなぎ直す
  assert.equal(sessions.mcpRefresh(), 1);
  const st2 = procs[0].controls.at(-1);
  assert.deepEqual(st2.request, { subtype: "mcp_status" });
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: st2.id, response: { mcpServers: [{ name: "slack", status: "needs-auth" }] } } });
  assert.equal(log.state.sessions[0].mcp[0].status, "needs-auth");
  const re = procs[0].controls.at(-1);
  assert.deepEqual(re.request, { subtype: "mcp_reconnect", serverName: "slack" });
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: re.id } });
  assert.deepEqual(procs[0].controls.at(-1).request, { subtype: "mcp_status" });
  // すぐにもう一度開いても、つなぎ直しは重ねて頼まない
  const n = procs[0].controls.length;
  sessions.mcpRefresh();
  const st3 = procs[0].controls.at(-1);
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: st3.id, response: { mcpServers: [{ name: "slack", status: "needs-auth" }] } } });
  assert.equal(procs[0].controls.length, n + 1);
});

test("MCP：つながっていても道具の一覧が空なら empty にし、一覧を開いたらつなぎ直す。一覧のない返事はそのまま", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("a");
  say("一つめ", a);
  procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: [{ name: "proxy", status: "connected" }] });
  await answer(0);
  const st = procs[0].controls.at(-1);
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: st.id, response: { mcpServers: [{ name: "proxy", status: "connected", tools: [] }, { name: "dyve", status: "connected", tools: [{ name: "ask" }] }, { name: "old", status: "connected" }] } } });
  assert.deepEqual(log.state.sessions[0].mcp.map((m) => m.status), ["empty", "connected", "connected"]);
  assert.equal(sessions.mcpRefresh(), 1);
  const st2 = procs[0].controls.at(-1);
  procs[0].emit({ type: "control_response", response: { subtype: "success", request_id: st2.id, response: { mcpServers: [{ name: "proxy", status: "connected", tools: [] }] } } });
  assert.deepEqual(procs[0].controls.at(-1).request, { subtype: "mcp_reconnect", serverName: "proxy" });
});

test("起こしてすぐの発言は、MCP が pending を抜けるまで待って流す。待ちきれなかったものは、つながったら一度つなぎ直す", async () => {
  const log = new Log(), f = fakeSpawn();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", prompt: "P", mcpWait: 3000 });
  const st = (p, servers) => { const c = p.controls.filter((x) => x.request.subtype === "mcp_status").at(-1); p.emit({ type: "control_response", response: { subtype: "success", request_id: c.id, response: { mcpServers: servers } } }); };
  // つながり終えれば、すぐ流す
  const a = sessions.open("a");
  const r = log.add("say", { text: "一つめ" }); log.add("route", { say: r.seq, session: a }); sessions.send(a, r.seq);
  assert.equal(f.procs[0].writes.length, 0);
  st(f.procs[0], [{ name: "slow", status: "pending" }]);
  assert.equal(f.procs[0].writes.length, 0);
  await new Promise((ok) => setTimeout(ok, 600));
  assert.equal(f.procs[0].writes.length, 0);
  st(f.procs[0], [{ name: "slow", status: "connected" }]);
  assert.equal(f.procs[0].writes.length, 1);
  sessions.mcpWait = 200;
  // 待ちきれなければ流し、あとでつながったら一度だけつなぎ直す
  const b = sessions.open("b");
  const q = log.add("say", { text: "二つめ" }); log.add("route", { say: q.seq, session: b }); sessions.send(b, q.seq);
  st(f.procs[1], [{ name: "slow", status: "pending" }]);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(f.procs[1].writes.length, 1);
  sessions.mcpStatus(b);
  st(f.procs[1], [{ name: "slow", status: "connected" }]);
  assert.deepEqual(f.procs[1].controls.at(-1).request, { subtype: "mcp_reconnect", serverName: "slow" });
  const n = f.procs[1].controls.length;
  sessions.mcpStatus(b);
  st(f.procs[1], [{ name: "slow", status: "connected" }]);
  assert.equal(f.procs[1].controls.length, n + 1);
});

test("MCP にログインする：ログインを待っている起きたセッションに mcp_authenticate を頼み、ログインのページの URL を返す", async () => {
  const { log, sessions, say, procs } = setup();
  assert.deepEqual(await sessions.mcpLogin("slack"), { ok: false, message: "no-live" });
  const a = sessions.open("a"), b = sessions.open("b");
  say("一つめ", a);
  say("二つめ", b);
  procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: [{ name: "slack", status: "connected" }] });
  procs[1].emit({ type: "system", subtype: "init", session_id: "c1", mcp_servers: [{ name: "slack", status: "needs-auth" }] });
  const p = sessions.mcpLogin("slack");
  const req = procs[1].controls.at(-1);
  assert.deepEqual(req.request, { subtype: "mcp_authenticate", serverName: "slack" });
  procs[1].emit({ type: "control_response", response: { subtype: "success", request_id: req.id, response: { authUrl: "https://slack.example/oauth?x=1", requiresUserAction: true } } });
  assert.deepEqual(await p, { ok: true, url: "https://slack.example/oauth?x=1" });
  // 失敗はそのまま返す
  const q = sessions.mcpLogin("slack");
  procs[1].emit({ type: "control_response", response: { subtype: "error", request_id: procs[1].controls.at(-1).id, error: "no oauth" } });
  assert.deepEqual(await q, { ok: false, message: "no oauth" });
  // 返事がなければ、待つのをやめる
  assert.deepEqual(await sessions.mcpLogin("slack", 10), { ok: false, message: "timeout" });
  assert.equal(log.state.sessions.length, 2);
});

test("コンテキスト：答えの usage から大きさを、ターンの終わりに窓を読み、2% より動いたときだけ記録に置く。要約したら流れに書く", async () => {
  const { log, sessions, say, procs, tick } = setup();
  const id = sessions.open("長い");
  say("調べて", id);
  const p = procs[0];
  const msg = (n) => p.emit({ type: "assistant", parent_tool_use_id: null, message: { usage: { input_tokens: 10, cache_read_input_tokens: n, cache_creation_input_tokens: 0, output_tokens: 90 }, content: [{ type: "text", text: "途中" }] } });
  msg(39900);
  // 窓がわかるまでは置かない
  assert.equal(log.state.sessions[0].ctx, undefined);
  p.emit({ type: "result", is_error: false, result: "答え", modelUsage: { "claude-x": { contextWindow: 200000 }, small: { contextWindow: 100000 } } });
  await tick();
  assert.deepEqual(log.state.sessions[0].ctx, { used: 40000, window: 200000 });
  say("続き", id);
  const n = log.state.seq;
  msg(41900);
  assert.equal(log.state.seq, n + 1, "2% より小さい動きは置かない（step だけ）");
  msg(49900);
  assert.equal(log.state.sessions[0].ctx.used, 50000);
  p.emit({ type: "system", subtype: "status", status: "compacting" });
  assert.equal(log.state.sessions[0].compacting, true);
  p.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 165000 } });
  const x = log.state.sessions[0];
  assert.equal(x.compacting, false);
  assert.equal(x.ctx.used, null);
  assert.equal(x.flow.at(-1).text, "会話を要約した（自動・16.5 万トークンから）");
});

test("出力：書き換えの差分と道具の結果は outputs に置き、記録には ID だけ。考えとサブエージェントの文も鍵で引く", async () => {
  const log = new Log(), f = fakeSpawn();
  const sessions = new Sessions({ log, spawn: f.spawn, room: "/room", prompt: "P", subText: true });
  const id = sessions.open("直し");
  const s = log.add("say", { text: "直して" }).seq;
  log.add("route", { say: s, session: id });
  sessions.send(id, s);
  const p = f.procs[0];
  assert.ok(p.job.args.includes("--forward-subagent-text"));
  p.emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "thinking", thinking: "まず a.js を読む\nそれから" }, { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "a.js", old_string: "x = 1", new_string: "x = 2" } }, { type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test" } }] } });
  p.emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }, { type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "1 failed" }], is_error: true }] } });
  p.emit({ type: "assistant", parent_tool_use_id: "e1", message: { content: [{ type: "text", text: "中を見た" }] } });
  const flow = log.state.sessions[0].flow;
  const think = flow.find((x) => x.who === "think");
  assert.equal(think.text, "まず a.js を読む それから");
  assert.deepEqual(sessions.outputs.get(id, think.key), { text: "まず a.js を読む\nそれから" });
  const edit = flow.find((x) => x.id === "e1");
  assert.equal(edit.diff, true);
  assert.deepEqual(sessions.outputs.get(id, "e1"), { diff: { file: "a.js", edits: [{ old: "x = 1", new: "x = 2" }] }, out: "ok" });
  assert.deepEqual(sessions.outputs.get(id, "b1"), { out: "1 failed", error: true });
  const talk = flow.at(-1);
  assert.equal(talk.talk, true);
  assert.equal(sessions.outputs.get(id, talk.key).text, "中を見た");
  // 記録には中身を書かない
  assert.ok(!JSON.stringify(log.state).includes("1 failed"));
});

test("人が計画の「人がやる」項目を押したら、答えている途中ならすぐ、止まっていれば次の発言の頭で伝える（一度だけ）", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("権限");
  say("権限の手順を", a);
  log.add("plan", { session: a, items: [{ text: "ロールを作る", status: "plan", who: "human" }, { text: "ポリシーを付ける", status: "plan", who: "human" }] });
  // 答えている途中：すぐ差し込む
  log.add("check", { session: a, index: 0, text: "ロールを作る", done: true });
  sessions.checked(a);
  assert.equal(procs[0].writes.at(-1), "［dyve：人が画面で、計画の「人がやる」項目を押した：「ロールを作る」を済みにした。plan を書き直すときは、これに合わせる］");
  await answer(0);
  // 止まっているあいだ：次の発言の頭に添える。押し直したものは最後のものだけ
  log.add("check", { session: a, index: 1, text: "ポリシーを付ける", done: true });
  log.add("check", { session: a, index: 1, text: "ポリシーを付ける", done: false });
  log.add("check", { session: a, index: 1, text: "ポリシーを付ける", done: true });
  sessions.checked(a);
  const n = procs[0].writes.length;
  say("できた", a);
  assert.equal(procs[0].writes.length, n + 1);
  const head = procs[0].writes.at(-1);
  assert.match(head, /\n［dyve：人が画面で、計画の「人がやる」項目を押した：「ポリシーを付ける」を済みにした。/);
  assert.doesNotMatch(head, /ロールを作る/);
  await answer(0);
  say("ほかには", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /項目を押した/);
});

test("dyve が run で済みにした項目は、そうと分けて伝える", () => {
  assert.equal(checkNote({ checks: [{ seq: 1, text: "鍵を置く", done: true, by: "dyve" }, { seq: 2, text: "見る", done: true }] }),
    "［dyve：人が画面で、計画の「人がやる」項目を押した：「見る」を済みにした。「鍵を置く」の run を押して終了コード 0 で終わったので、dyve が済みにした（結果が違えば戻してよい）。plan を書き直すときは、これに合わせる］");
});

test("待っている項目の見張り（watch）が裏で動いていなければ、次の発言の頭で一度だけ伝える。動いていれば伝えない", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("CI");
  say("CI を待って", a);
  log.add("plan", { session: a, items: [{ text: "CI を待つ", status: "wait", watch: "gh run watch 123 で CI の終わりを待つ見張りのコマンド" }] });
  // 裏で動いている（名前は 30 字で切られる）
  log.add("agents", { session: a, live: ["gh run watch 123 で CI の終わりを待つ見張…"], keys: [null], kinds: ["shell"], since: [null] });
  await answer(0);
  assert.deepEqual(unwatched(log.state.sessions[0]), []);
  say("どう？", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /見張りが、裏で動いていない/);
  await answer(0);
  // 見張りが終わった：次の発言の頭で伝える（一度だけ）
  log.add("agents", { session: a, live: [], keys: [], kinds: [], since: [] });
  assert.equal(unwatched(log.state.sessions[0]).length, 1);
  say("まだ？", a);
  assert.match(procs[0].writes.at(-1), /\n［dyve：計画の待っている項目「CI を待つ」（見張り：gh run watch 123/);
  await answer(0);
  say("もう一度", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /見張りが、裏で動いていない/);
});

test("人が質問を答えずに下げたら、答えている途中ならすぐ、止まっていれば次の発言の頭で伝える（一度だけ。答えて空になったときは伝えない）", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("出す日");
  say("いつ出すか決めて", a);
  const q = (title) => ({ title, options: [{ label: "今週" }, { label: "来週" }] });
  log.add("asks", { session: a, questions: [q("時期")], by: "session" });
  log.add("asks", { session: a, questions: [], by: "human" });
  sessions.dropped(a);
  assert.equal(procs[0].writes.at(-1), "［dyve：人が画面で、あなたの質問「時期」を答えずに下げた。押し間違いのこともある。答えがないと進めないなら、次に答えるときに出し直す（ask）。要らなくなったのなら、そのまま進める］");
  await answer(0);
  // 止まっているあいだに下げたもの：次の発言の頭に添える
  log.add("asks", { session: a, questions: [q("場所")], by: "session" });
  log.add("asks", { session: a, questions: [], by: "human" });
  sessions.dropped(a);
  const n = procs[0].writes.length;
  // 答えて空になったものは、下げたことにしない
  log.add("asks", { session: a, questions: [q("色")], by: "session" });
  log.add("asks", { session: a, questions: [], by: "human", answers: [{ title: "色", answer: "青" }] });
  // 流れの「質問を下げた」は、答えずに下げた二つだけ
  assert.equal(log.state.sessions[0].flow.filter((f) => f.text === "質問を下げた").length, 2);
  say("どう？", a);
  assert.equal(procs[0].writes.length, n + 1);
  const head = procs[0].writes.at(-1);
  assert.match(head, /\n［dyve：人が画面で、あなたの質問「場所」を答えずに下げた。/);
  assert.doesNotMatch(head, /「時期」|「色」/);
  await answer(0);
  say("ほかには", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /答えずに下げた/);
});

test("トークン：ターンの終わりに、プロセスの累計（modelUsage）から前のターンとの差を置く。--resume で前の累計から数え始めたときも差にする", async () => {
  const { log, sessions, say, procs, tick } = setup({ idle: 5 });
  const id = sessions.open("x");
  const usage = (i, inp, out, cr, cw) => {
    procs[i].emit({ type: "system", subtype: "init", session_id: "c1" });
    procs[i].emit({ type: "result", is_error: false, result: "答え", session_id: "c1",
      modelUsage: { a: { inputTokens: inp, outputTokens: out, cacheReadInputTokens: cr, cacheCreationInputTokens: cw, contextWindow: 200000 }, b: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
    return tick();
  };
  const last = () => log.records().filter((r) => r.kind === "end").at(-1);
  say("やって", id);
  await usage(0, 100, 10, 1000, 50);
  assert.deepEqual(last().tok, { in: 100, out: 10, cr: 1000, cw: 50 });
  say("続き", id);
  await usage(0, 150, 20, 1500, 60);
  assert.deepEqual(last().tok, { in: 50, out: 10, cr: 500, cw: 10 });
  assert.deepEqual(log.state.sessions[0].cum, { in: 150, out: 20, cr: 1500, cw: 60 });
  // 閉じて --resume で起きる。前の累計から数え始めていれば、そこからの差
  await new Promise((r) => setTimeout(r, 20));
  say("また", id);
  assert.equal(procs.length, 2);
  await usage(1, 160, 25, 1600, 70);
  assert.deepEqual(last().tok, { in: 10, out: 5, cr: 100, cw: 10 });
  // 前の累計より小さければ、0 から数え始めた
  await new Promise((r) => setTimeout(r, 20));
  say("さらに", id);
  assert.equal(procs.length, 3);
  await usage(2, 30, 3, 300, 0);
  assert.deepEqual(last().tok, { in: 30, out: 3, cr: 300, cw: 0 });
  // modelUsage がなければ置かない
  say("最後", id);
  procs[2].emit({ type: "result", is_error: false, result: "答え", session_id: "c1" });
  await tick();
  assert.equal(last().tok, undefined);
});

test("セッションを一つ起動し直す：プロセスを閉じ、次に話しかけたら同じ会話で起きる。答えている途中は断り、裏で動いていれば確かめる", async () => {
  const { log, sessions, say, procs, answer, tick } = setup();
  const id = sessions.open("調べ");
  say("調べて", id);
  // 答えている途中は断る（先に止める）
  assert.deepEqual(sessions.restart(id), { ok: false, message: "busy" });
  procs[0].emit({ type: "system", subtype: "init", session_id: "c0", mcp_servers: [{ name: "aws", status: "connected" }, { name: "x", status: "disabled" }] });
  await answer(0);
  assert.deepEqual(sessions.restart(id), { ok: true });
  assert.ok(procs[0].ended && !procs[0].killed);
  const x = log.state.sessions[0];
  assert.equal(x.flow.at(-1).text, "起動し直した");
  assert.deepEqual(x.mcp.map((m) => m.status), ["later", "disabled"]);
  // 閉じ終えたら、同じ会話で起こし直して、起動し直したと伝える（人の発言はない）
  await tick();
  assert.equal(procs.length, 2);
  assert.equal(procs[1].job.args[procs[1].job.args.indexOf("--resume") + 1], "c0");
  assert.match(procs[1].writes[0], /［dyve：人がこのセッションを起動し直した（MCP と Claude Code の設定を読み直した）。会話はそのまま。/);
  assert.equal(x.flow.at(-1).text, "起動し直したことを伝えた");
  assert.equal(x.flow.filter((f) => f.who === "human").length, 1);
  await answer(1, "つながっています", "c0");
  say("続けて", id);
  assert.equal(procs.length, 2);
  // 裏で動いているものがあれば、名前を返して確かめる。force なら止めて閉じる
  procs[1].emit({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "a1", name: "Agent", input: { description: "見張り", run_in_background: true } }] } });
  procs[1].emit({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "a1" }] } });
  procs[1].emit({ type: "result", is_error: false, result: "待っている" });
  await tick();
  assert.deepEqual(sessions.restart(id), { ok: false, agents: ["見張り"] });
  assert.ok(!procs[1].killed);
  assert.deepEqual(sessions.restart(id, true), { ok: true });
  assert.ok(procs[1].killed);
  assert.match(log.state.sessions[0].flow.at(-1).text, /裏で動いていた 見張り も止まった/);
  assert.deepEqual(log.state.sessions[0].agents, []);
  await tick();
  assert.match(procs[2].writes[0], /裏で動いていた 見張りは止まった。/);
});

test("dyve を立て直して止まったセッション（cut）は、発言なしで起こし、頭で止まったものを伝える。空きがなければ待たせる", async () => {
  const { log, sessions, procs } = setup({ slots: 1 });
  const a = sessions.open("見張り"), b = sessions.open("調べ"), c = sessions.open("済み");
  log.add("cut", { session: a, turn: false, lost: ["CI を待つ"] });
  log.add("cut", { session: b, turn: true, lost: [] });
  assert.match(log.state.sessions[0].flow.at(-1).text, /裏の CI を待つ は止まった/);
  assert.equal(sessions.wakeCut(), 2);
  assert.equal(procs.length, 1);
  assert.match(procs[0].writes[0], /［dyve：dyve（この道具）を起動し直した。裏で動いていた CI を待つは止まった。/);
  const x = log.state.sessions[0];
  assert.equal(x.status, "run");
  assert.equal(x.cut, undefined);
  assert.equal(x.flow.at(-1).text, "dyve を立て直したことを伝えた");
  assert.deepEqual(x.turn, []);
  // 空きを待っている b は、a が終われば起きる
  procs[0].emit({ type: "result", is_error: false, result: "見張りをやり直した", session_id: "c0" });
  await new Promise((r) => setImmediate(r));
  assert.equal(procs.length, 2);
  assert.match(procs[1].writes[0], /答えている途中だったターンは止まった/);
  // 止まっていないセッションは起こさない
  assert.equal(log.state.sessions.find((y) => y.id === c).status, "idle");
  assert.equal(sessions.wakeCut(), 0);
});

test("伝言（relay）は、人の発言ではないと添えて届ける", async () => {
  const { withPointed } = await import("../src/sessions.js");
  const { Log } = await import("../src/log.js");
  const log = new Log();
  log.add("open", { session: 1, name: "調べもの" });
  log.add("open", { session: 2, name: "直し" });
  const r = log.add("say", { text: "前日に起きた", to: 2, by: 1 });
  const t = withPointed(log.state, log.state.said.find((s) => s.id === r.seq));
  assert.match(t, /人ではなく、A「調べもの」からの伝言/);
  assert.match(t, /前日に起きた$/);
});

test("pass で回した発言：回したセッションには進めないよう知らせず、宛先へ人の発言として渡す", async () => {
  const { log, sessions, say, procs, answer, tick } = setup();
  const a = sessions.open("料金");
  say("料金を調べて", a);
  await answer(0);
  const b = sessions.open("リリース");
  const s = say("検証環境に出して", b);
  assert.ok(sessions.move(s, a, b));
  await tick();
  assert.ok(!procs[1].writes.some((w) => typeof w === "string" && /付け替えた/.test(w)));
  assert.equal(body(procs[0].writes.at(-1)), "検証環境に出して");
  assert.equal(log.state.said.find((p) => p.id === s).passed, b);
});

test("人の付け替えの知らせは、その発言だけに当たると書く", async () => {
  const { sessions, say, procs, answer, tick } = setup();
  const a = sessions.open("料金");
  say("料金を調べて", a);
  await answer(0);
  const wrong = sessions.open("年払い");
  const s = say("年払いも", wrong);
  say("月払いも", wrong);
  sessions.move(s, a);
  await tick();
  assert.match(procs[1].writes.at(-1), /「年払いも」を A「料金」へ付け替えた。その頼みは進めない/);
  assert.match(procs[1].writes.at(-1), /この知らせは、この発言だけに当たる。ほかの頼み（このあと届く発言も）/);
});

test("同じ場所で動いているほかのセッションがいれば、ターンの頭で commit を絞るよう知らせる", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("料金");
  say("料金を調べて", a);
  const b = sessions.open("リリース");
  say("出して", b);
  assert.match(procs[1].writes.at(-1), /同じ場所で A「料金」 も動いている。git は stage と commit を/);
  assert.doesNotMatch(procs[0].writes.at(-1), /同じ場所で/);
  // ほかの場所なら知らせない
  await answer(0);
  const c = log.add("open", { session: 99, name: "別", room: "/other" }).seq && 99;
  say("別の仕事", c);
  assert.doesNotMatch(procs.at(-1).writes.at(-1), /同じ場所で/);
});

test("open で起こしたセッションには、起こした者からの頼みとして届く。掲示は新しいセッションの最初のターンと、ほかのセッションの次のターンに一度だけ載る", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("朝会");
  say("今日の作業を挙げて", a);
  await answer(0);
  log.add("notice", { session: a, text: "検証は A に頼む" });
  const b = sessions.spawnBy(a, "請求書の下書きを作る", "請求書");
  const x = log.state.sessions.find((y) => y.id === b);
  assert.equal(x.name, "請求書");
  assert.ok(!x.temp);
  const w = procs[1].writes[0];
  assert.match(w, /A「朝会」があなたを起こして頼んだこと/);
  assert.match(w, /このボードの掲示[^\n]*\n- A「朝会」：検証は A に頼む/);
  assert.match(w, /請求書の下書きを作る/);
  assert.equal(log.state.said.at(-1).spawn, true);
  // 出した本人には載せない
  say("続けて", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /掲示/);
  // 二度目のターンには載せない
  await answer(1);
  say("続けて", b);
  assert.doesNotMatch(procs[1].writes.at(-1), /掲示/);
  // 名前がなければ仮
  const c = sessions.spawnBy(a, "会議の部屋を取る");
  assert.ok(log.state.sessions.find((y) => y.id === c).temp);
});

test("畳む前の仕上げ：止まっていれば次のターンの頭で、答えている途中なら差し込みで頼む。仕上げて畳んだらプロセスを閉じる", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("a");
  say("調べて", a);
  // 答えている途中：そのまま差し込む
  sessions.finish(a);
  assert.match(procs[0].writes.at(-1), /^［dyve：人がこのパネルを閉じようとしている/);
  await answer(0);
  // 止まっている：発言なしのターンを起こし、頭に添える
  log.add("fold", { session: a, on: true, finish: true });
  sessions.finish(a);
  assert.match(procs[0].writes.at(-1), /このセッションは A「a」[\s\S]*人がこのパネルを閉じようとしている/);
  assert.equal(log.state.sessions[0].status, "run");
  log.add("done", { session: a });
  await answer(0);
  assert.equal(log.state.sessions[0].folded, true);
  assert.equal(procs[0].ended, true);
});

test("引き継ぎの頼み：仕上げと同じ道で、止まっていれば次のターンの頭に、引き継ぎの知らせを添える（一度だけ）", async () => {
  const { log, sessions, say, procs, answer } = setup();
  const a = sessions.open("a");
  say("調べて", a);
  await answer(0);
  log.add("fold", { session: a, on: true, finish: true, handoff: true });
  sessions.finish(a, HANDOFF_NOTE);
  assert.match(procs[0].writes.at(-1), /このセッションは A「a」[\s\S]*新しいセッションに引き継いで起こし直したい/);
  assert.doesNotMatch(procs[0].writes.at(-1), /閉じようとしている/);
  await answer(0);
  say("続き", a);
  assert.doesNotMatch(procs[0].writes.at(-1), /引き継いで/);
});

test("門番：実施が ON のときだけ、やるだけを slots まで動かし、計画が ON なら 5h 枠の線を越えたら流さない", async () => {
  const { log, sessions, procs, tick } = setup({ slots: 1 });
  for (const i of [1, 2]) {
    log.add("open", { session: i, name: `仕事${i}` });
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok: 100 });
  }
  assert.deepEqual(sessions.gate(), []);
  log.add("mode", { run: true });
  log.add("quota", { five: 0.8, fiveAt: 2000000000 });
  await tick();
  assert.deepEqual(sessions.gate(), []);
  log.add("set", { key: "keep", value: 10 });
  await tick();
  assert.equal(log.state.sessions[0].stage, "run");
  assert.equal(log.state.sessions[1].stage, "ready");
  // パネルではなく、spec を持ったまっさらな実施のセッションを起こす（同じ場所・同じ名前）
  const e = log.state.sessions.find((x) => x.exec === 1);
  assert.equal(e.name, "仕事1");
  assert.equal(log.state.sessions[0].go.exec, e.id);
  assert.equal(procs.length, 1);
  assert.match(procs[0].writes.at(-1), /あなたは実施のセッション。パネル A「仕事1」の頼み文/);
  // 計画を OFF にすれば線を外す（slots が埋まっているので二つ目は待つ）
  log.add("set", { key: "keep", value: 50 });
  log.add("mode", { plan: false });
  assert.deepEqual(sessions.gate(), []);
  assert.equal(procs.length, 1);
});

test("門番：計画が ON なら、流すと見込みで線を越えるものは流さず、越えないものを先に流す", async () => {
  const { log, sessions, procs, tick } = setup({ slots: 2 });
  // 減り方の実績：1% = 1000 トークン
  log.add("open", { session: 9, name: "前の仕事" });
  log.add("quota", { five: 0.5, fiveAt: 2000000000 });
  log.add("turn", { session: 9, says: [] });
  log.add("end", { session: 9, result: "x", tok: { in: 0, out: 10000, cr: 0, cw: 0 } });
  log.add("quota", { five: 0.6, fiveAt: 2000000000 });
  // 線は 75%。大きいほう（20% 分）は越え、小さいほう（5% 分）は越えない
  for (const [i, tok] of [[1, 20000], [2, 5000]]) {
    log.add("open", { session: i, name: `仕事${i}` });
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok });
  }
  log.add("mode", { run: true });
  await tick();
  assert.equal(log.state.sessions.find((x) => x.id === 2).stage, "run");
  assert.equal(log.state.sessions.find((x) => x.id === 1).stage, "ready");
  assert.deepEqual(sessions.gate(), []);
  // 計画を OFF にすれば線を外し、見込みでも止めない
  log.add("mode", { plan: false });
  await tick();
  assert.equal(log.state.sessions.find((x) => x.id === 1).stage, "run");
  assert.equal(procs.length >= 2, true);
});

test("門番：計画のエージェントの順で流し、空けておく枠は使ってよいものだけが使う。線で止めたら知らせる", async () => {
  const { log, sessions, tick } = setup({ slots: 2 });
  for (const i of [1, 2, 3]) {
    log.add("open", { session: i, name: `仕事${i}` });
    log.add("stage", { session: i, to: "run" });
    log.add("ready", { session: i, min: 10, tok: 100, spec: `spec${i}` });
  }
  // C を先に。1 枠は B のために空けておく
  log.add("lineup", { order: [3, 1, 2], reserve: { n: 1, for: [2] } });
  let told = 0;
  sessions.onCap = () => told++;
  log.add("mode", { run: true });
  await tick();
  const stage = (id) => log.state.sessions.find((x) => x.id === id).stage;
  assert.deepEqual([stage(3), stage(1), stage(2)], ["run", "ready", "run"]);
  assert.equal(told, 0);
});

test("門番：線で止めたものが変わったら、計画のエージェントに知らせる", async () => {
  const { log, sessions, tick } = setup({ slots: 2 });
  let told = 0;
  sessions.onCap = () => told++;
  log.add("quota", { five: 0.9, fiveAt: 2000000000 });
  log.add("open", { session: 1, name: "仕事1" });
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 10, tok: 100, spec: "s" });
  log.add("mode", { run: true });
  await tick();
  assert.deepEqual(sessions.capped, [1]);
  assert.equal(told, 1);
  // 同じなら知らせ直さない
  sessions.gate();
  assert.equal(told, 1);
});

test("実施が済んだ・戻ったら、パネルに結果（最後の答え・予想外・やり残し）を送って起こす", async () => {
  const { log, sessions, procs, tick } = setup({ slots: 2 });
  log.add("open", { session: 1, name: "仕事1" });
  log.add("stage", { session: 1, to: "run" });
  log.add("ready", { session: 1, min: 10, tok: 100, spec: "表を作る" });
  log.add("mode", { run: true });
  await tick();
  const e = log.state.sessions.find((x) => x.exec === 1);
  log.add("plan", { session: e.id, items: [{ text: "列を足す", status: "done" }, { text: "テストを書く", status: "plan" }] });
  log.add("done", { session: e.id, surprise: "列が多かった" });
  log.add("end", { session: e.id, result: "列を足した" });
  await tick();
  assert.equal(log.state.sessions[0].stage, "done");
  const r = log.state.said.at(-1);
  assert.deepEqual([r.session, r.by, r.result], [1, e.id, true]);
  assert.match(r.text, /実施が済んだ[\s\S]*列を足した[\s\S]*列が多かった[\s\S]*テストを書く/);
  const panel = procs.find((p) => p.writes.some((w) => /このパネルを実施した/.test(w)));
  assert.ok(panel);
  assert.match(panel.writes.at(-1), /足りているかを[\s\S]*確かめる/);
});

test("実施に移っているパネルには、毎ターンの頭で、自分で作るなら先に unready で取り下げるよう知らせる", () => {
  const { log, sessions, say, procs } = setup();
  const id = sessions.open("料金");
  log.add("stage", { session: id, to: "run" });
  log.add("ready", { session: id, min: 10, tok: 100, spec: "表を作る" });
  say("やっぱりここで作って", id);
  assert.match(procs[0].writes.at(-1), /実施に移してあり[\s\S]*unready で取り下げる（人にボタンを頼まない）/);
  // 計画のパネルには出さない
  const other = sessions.open("ほか");
  say("調べて", other);
  assert.doesNotMatch(procs[1].writes.at(-1), /unready/);
});
