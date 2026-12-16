import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { answer, answerKakari, TOOLS, questionsOf, planOf } from "../src/mcp.js";
import { createServer } from "../src/server.js";

const setup = () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  return log;
};
const call = (log, name, args, session = 1) => answer(log, session, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

test("MCP：始まりのあいさつと道具の一覧に答え、通知には返さない", () => {
  const log = setup();
  const init = answer(log, 1, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(answer(log, 1, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = answer(log, 1, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["ask", "plan", "done", "name", "relay", "pass", "open", "quiet", "ready", "unready", "reply"]);
  assert.equal(answer(log, 1, { jsonrpc: "2.0", id: 3, method: "server/discover" }).error.code, -32601);
  assert.ok(TOOLS.every((t) => t.inputSchema.type === "object"));
});

test("ask：質問を記録に置き、前の質問は置き換わる。読めないものは断る", () => {
  const log = setup();
  const r = call(log, "ask", { questions: [{ title: "案", why: "値段が違う", options: [{ label: "甲", effect: "安い", recommended: true }, { label: "乙" }] }] });
  assert.match(r.result.content[0].text, /1 問/);
  const x = log.state.sessions[0];
  // 問いには ID（記録の番号と並び）が付く
  assert.deepEqual(x.asks.questions, [{ id: "dyve-2-1", title: "案", why: "値段が違う", options: [{ label: "甲", effect: "安い", recommended: true }, { label: "乙", effect: "" }] }]);
  call(log, "ask", { questions: [{ title: "時期", options: [{ label: "今月" }, { label: "来月" }] }] });
  assert.equal(x.asks.questions[0].title, "時期");
  assert.equal(call(log, "ask", { questions: [{ title: "", options: [] }] }).result.isError, true);
  // 空の ask は質問を下げる。計画の ask の番号も外れる
  call(log, "plan", { items: [{ text: "時期を決める", status: "plan", ask: 1 }] });
  assert.match(call(log, "ask", { questions: [] }).result.content[0].text, /下げた/);
  assert.equal(x.asks, null);
  assert.equal(x.plan[0].ask, undefined);
  assert.equal(call(log, "ask", { questions: [] }, 9).error.code, -32602);
});

test("ask：長すぎる題は黙って切らずに断り、短くして呼び直すよう返す", () => {
  const log = setup();
  const r = call(log, "ask", { questions: [{ title: "直した変更を検証の環境に流してよいかどうかを決めてほしい", options: [{ label: "流す" }, { label: "待つ" }] }] });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /why/);
  assert.equal(log.state.sessions[0].asks ?? null, null);
});

test("relay：ほかのセッションに伝言を届ける。宛先・自分・空・受け取ったターンでの返しは断る", () => {
  const log = setup();
  log.add("open", { session: 2, name: "調べもの" });
  const sent = [];
  const relay = (args, session = 1) => answer(log, session, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "relay", arguments: args } }, (to, say) => sent.push([to, say]));
  assert.equal(relay({ to: "Z", text: "x" }).result.isError, true);
  assert.equal(relay({ to: "A", text: "x" }).result.isError, true);
  assert.equal(relay({ to: "B", text: " " }).result.isError, true);
  const r = relay({ to: "ｂ", text: "前日に起きたので、この件は要らない" });
  assert.match(r.result.content[0].text, /B「調べもの」に伝えた/);
  const s = log.state.said.at(-1);
  assert.deepEqual([s.session, s.by, s.text], [2, 1, "前日に起きたので、この件は要らない"]);
  assert.deepEqual(sent, [[2, s.id]]);
  // B がその伝言を受け取ったターンでは、A に返せない
  log.add("turn", { session: 2, says: [s.id] });
  assert.equal(log.state.sessions[1].flow.at(-1).by, 1);
  assert.equal(relay({ to: "A", text: "わかった" }, 2).result.isError, true);
  // 送る口がないときは断る
  assert.equal(answer(log, 1, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "relay", arguments: { to: "B", text: "x" } } }).result.isError, true);
});

test("relay の宛先を all にすると掲示：チャットに出て、ほかのセッションの次のターンの頭に載る。リセットで消える", async () => {
  const { noticeNote } = await import("../src/sessions.js");
  const log = setup();
  log.add("open", { session: 2, name: "検証" });
  const r = answer(log, 2, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "relay", arguments: { to: "all", text: "検証に出すときは B に頼む" } } });
  assert.match(r.result.content[0].text, /掲示/);
  assert.deepEqual(log.state.notices.map((n) => [n.by, n.text]), [[2, "検証に出すときは B に頼む"]]);
  assert.equal(log.state.chat.at(-1).notice, log.state.notices[0].seq);
  assert.match(noticeNote(log.state, 1), /B「検証」：検証に出すときは B に頼む/);
  assert.equal(noticeNote(log.state, 2), "");
  assert.equal(noticeNote(log.state, 1, log.state.notices[0].seq), "");
  log.add("reset", {});
  assert.deepEqual(log.state.notices, []);
  log.add("undo", {});
  assert.equal(log.state.notices.length, 1);
});

test("open：頼み文で新しいセッションを起こす。空・多すぎ・口がないときは断る", () => {
  const log = setup();
  const made = [];
  const spawn = (text, name) => { const id = 10 + made.length; log.add("open", { session: id, name: name || "仮" }); made.push([text, name]); return id; };
  const open = (args, s = spawn) => answer(log, 1, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "open", arguments: args } }, null, null, s);
  assert.equal(open({ tasks: [] }).result.isError, true);
  assert.equal(open({ tasks: Array.from({ length: 6 }, (_, i) => ({ text: `t${i}` })) }).result.isError, true);
  assert.equal(open({ tasks: [{ text: "x" }] }, null).result.isError, true);
  const r = open({ tasks: [{ text: "請求書の下書きを作る", name: "請求書" }, { text: "会議の部屋を取る" }] });
  assert.match(r.result.content[0].text, /B「請求書」・C「仮」を起こして頼んだ/);
  assert.deepEqual(made, [["請求書の下書きを作る", "請求書"], ["会議の部屋を取る", ""]]);
});

test("name：セッションの名前を付ける（仮の名前でなくなる）。空なら断る。質問はだれが下げたか残す", () => {
  const log = setup();
  log.add("open", { session: 2, name: "https://exa…", temp: true });
  assert.match(call(log, "name", { name: "  見積もり   の比較 " }, 2).result.content[0].text, /見積もり の比較/);
  const x = log.state.sessions.find((y) => y.id === 2);
  assert.equal(x.name, "見積もり の比較");
  assert.equal(x.temp, false);
  assert.equal(call(log, "name", { name: " " }, 2).result.isError, true);
  call(log, "ask", { questions: [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }] }, 2);
  call(log, "ask", { questions: [] }, 2);
  assert.equal(x.flow.at(-1).text, "セッションが質問を下げた");
});

test("name：goal で頼みも書く。人が直した名前・頼みはセッションが変えられない。人が空にすれば任せ直す", () => {
  const log = setup();
  call(log, "name", { name: "請求書", goal: "来月分の請求書を出せる形にする" });
  const x = log.state.sessions[0];
  assert.deepEqual([x.name, x.goal], ["請求書", "来月分の請求書を出せる形にする"]);
  log.add("name", { session: 1, name: "請求 12 月", by: "human" });
  log.add("goal", { session: 1, text: "12 月分だけ出す", by: "human" });
  const r = call(log, "name", { name: "請求書まとめ", goal: "全部まとめる" });
  assert.match(r.result.content[0].text, /人が「請求 12 月」と付けたので変えない。頼みは人が書いたので変えない/);
  assert.deepEqual([x.name, x.goal, x.nameBy], ["請求 12 月", "12 月分だけ出す", "human"]);
  log.add("name", { session: 1, name: "", by: "human" });
  log.add("goal", { session: 1, text: "", by: "human" });
  assert.equal(x.goal, undefined);
  call(log, "name", { name: "請求書まとめ" });
  assert.equal(x.name, "請求書まとめ");
});

test("係の道具：session でセッションの近ごろのやり取りを読み、ask で届け先を人に聞く（届け先が決まった発言には聞けない）", () => {
  const log = setup();
  const s1 = log.add("say", { text: "料金表を直して" }).seq;
  log.add("route", { say: s1, session: 1 });
  log.add("turn", { session: 1, says: [s1] });
  log.add("step", { session: 1, what: "tool", text: "Edit src/price.js" });
  log.add("step", { session: 1, what: "text", text: "直した" });
  log.add("end", { session: 1, result: "直した" });
  const k = (name, args) => answerKakari(log, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.deepEqual(answerKakari(log, { jsonrpc: "2.0", id: 1, method: "tools/list" }).result.tools.map((t) => t.name), ["session", "ask"]);
  const text = k("session", { sym: "A" }).result.content[0].text;
  assert.match(text, /扱っているもの：src\/price\.js/);
  assert.match(text, /人：料金表を直して\n道具：Edit src\/price\.js\n答え：直した/);
  assert.equal(k("session", { sym: "Z" }).result.isError, true);
  assert.equal(k("ask", { say: s1, title: "どこ", options: [{ label: "A" }, { label: "新規" }] }).result.isError, true);
  const s2 = log.add("say", { text: "それぞれパネル化して" }).seq;
  assert.match(k("ask", { say: s2, title: "分ける？", why: "済んだ報告に見える", options: [{ label: "3 つに分ける" }, { label: "一つで", recommended: true }] }).result.content[0].text, /to を ask/);
  const s = log.state.said.find((p) => p.id === s2);
  assert.equal(s.kask.title, "分ける？");
  assert.equal(s.kask.options[1].recommended, true);
  log.add("kanswer", { say: s2, answer: "一つで" });
  assert.deepEqual(s.answer, { title: "分ける？", answer: "一つで" });
  assert.equal(s.kask, undefined);
  assert.equal(k("nope", {}).error.code, -32602);
});

test("plan：計画の並びを記録に置く。長すぎるものや形の崩れは整える", () => {
  const log = setup();
  call(log, "plan", { items: [{ text: "人数を決める", status: "done", note: "8 人にした" }, { text: "案を選ぶ", status: "doing", ask: 1 }, { text: "見積もる", status: "?" }, { text: "" }] });
  assert.deepEqual(log.state.sessions[0].plan, [{ text: "人数を決める", status: "done", note: "8 人にした" }, { text: "案を選ぶ", status: "doing", ask: 1 }, { text: "見積もる", status: "plan" }]);
  assert.equal(questionsOf({ questions: [{ title: "x".repeat(100), options: [{ label: "a" }] }] })[0].title.length, 40);
  // いくつも選べる問いは multi を残す（true のときだけ）
  assert.equal(questionsOf({ questions: [{ title: "t", multi: true, options: [{ label: "a" }] }] })[0].multi, true);
  assert.equal("multi" in questionsOf({ questions: [{ title: "t", multi: "yes", options: [{ label: "a" }] }] })[0], false);
  assert.deepEqual(planOf({}), []);
  // run は人がやる項目だけに残す。watch はどの項目にも（80 字まで）
  assert.deepEqual(planOf({ items: [{ text: "鍵を置く", status: "plan", who: "human", run: "  security add x  " }, { text: "自分で", status: "plan", run: "ls" }, { text: "CI", status: "wait", watch: "CI を待つ" }] }),
    [{ text: "鍵を置く", status: "plan", who: "human", run: "security add x" }, { text: "自分で", status: "plan" }, { text: "CI", status: "wait", watch: "CI を待つ" }]);
});

test("plan：items が JSON の文字列なら読み、読めない・一つも残らないときは空にせずエラーで直し方を返す", () => {
  const log = setup();
  const text = (r) => r.result.content[0].text;
  // 文字列にした配列は読む。enum にない status は読み替えたと添える
  let r = call(log, "plan", { items: JSON.stringify([{ text: "調べる", status: "todo" }, { text: "書く", status: "doing" }]) });
  assert.ok(!r.result.isError);
  assert.deepEqual(log.state.sessions[0].plan, [{ text: "調べる", status: "plan" }, { text: "書く", status: "doing" }]);
  assert.match(text(r), /2 項目/);
  assert.match(text(r), /文字列/);
  assert.match(text(r), /「todo」/);
  // 読めない文字列・配列でないもの・項目が一つも読めないものは、記録せずにエラー
  const seq = log.state.seq;
  for (const items of ["[{", { a: 1 }, undefined, [{ status: "plan" }], [{ title: "見出しだけ" }]]) {
    r = call(log, "plan", { items });
    assert.equal(r.result.isError, true);
    assert.match(text(r), /何も出していない/);
    assert.match(text(r), /配列のまま/);
  }
  assert.equal(log.state.seq, seq);
  // 空の配列は、計画を空にする
  r = call(log, "plan", { items: [] });
  assert.ok(!r.result.isError);
  assert.deepEqual(log.state.sessions[0].plan, []);
});

test("前の版の木の記録は、計画の並びに直して読む", () => {
  const log = setup();
  log.add("tree", { session: 1, groups: [{ name: "契約", items: [{ done: true, name: "人数", value: "8 人", why: "会話で決めた" }, { done: false, name: "案", ask: 1 }] }] });
  assert.deepEqual(log.state.sessions[0].plan, [{ text: "人数：8 人", status: "done", note: "会話で決めた" }, { text: "案", status: "plan", ask: 1 }]);
});

test("MCP の口：鍵の合うものだけ答える。答えると質問を一通の発言にしてそのセッションへ渡し、質問を下げる", async () => {
  const log = setup(), sent = [];
  const server = createServer({ log, mcpKey: "k", sessions: { send: (s, say) => sent.push([s, say]) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = (path, m) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(m) });
  assert.equal((await rpc("/mcp/nope/1", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 404);
  const r = await rpc("/mcp/k/1", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { questions: [{ title: "案", options: [{ label: "甲" }, { label: "乙" }] }, { title: "時期", options: [{ label: "今月" }, { label: "来月" }] }] } } });
  assert.equal(r.status, 200);
  assert.equal((await rpc("/mcp/k/1", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const a = await fetch(`${base}/api/answer`, { method: "POST", body: JSON.stringify({ session: 1, answers: [{ q: 0, a: "乙" }, { q: 1, a: "来月" }, { q: 5, a: "x" }] }) });
  assert.equal(a.status, 200);
  const say = log.state.said.at(-1);
  assert.equal(say.text, "質問への答え\n1. 案：乙\n2. 時期：来月");
  assert.equal(say.session, 1);
  assert.deepEqual(sent, [[1, say.id]]);
  assert.equal(log.state.sessions[0].asks, null);
  server.closeAll();
});

test("ask の選択肢に stage: run を付けられ、人がそれを選ぶと dyve がパネルを実施に移す。印のない答えでは移らない", async () => {
  const log = setup(), sent = [], prepped = [];
  const server = createServer({ log, mcpKey: "k", sessions: { send: (s, say) => sent.push([s, say]), prep: (id) => prepped.push(id) } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ask = () => call(log, "ask", { questions: [{ title: "実施", options: [{ label: "移す", stage: "run", recommended: true }, { label: "ここで作る" }] }] });
  ask();
  assert.deepEqual(log.state.sessions[0].asks.questions[0].options[0], { label: "移す", effect: "", recommended: true, stage: "run" });
  const answer = (a) => fetch(`${base}/api/answer`, { method: "POST", body: JSON.stringify({ session: 1, answers: [{ q: 0, a }] }) });
  await answer("ここで作る（移すのはあと）");
  assert.equal(log.state.sessions[0].stage, undefined);
  ask();
  await answer("移す（急ぎで）");
  assert.equal(log.state.sessions[0].stage, "prep");
  assert.deepEqual(prepped, [1]);
  server.closeAll();
});

test("done：終えたと言ったターンは「終了」。また話しかけると動き、次のターンは言わなければ「待ち」", () => {
  const log = setup();
  const s = log.add("say", { text: "料金調べて", to: 1 }).seq;
  log.add("turn", { session: 1, says: [s] });
  assert.match(call(log, "done", {}).result.content[0].text, /終了/);
  assert.equal(log.state.sessions[0].status, "run");
  log.add("end", { session: 1, result: "調べた" });
  assert.equal(log.state.sessions[0].status, "done");
  const t = log.add("say", { text: "年払いも", to: 1 }).seq;
  log.add("turn", { session: 1, says: [t] });
  assert.equal(log.state.sessions[0].status, "run");
  log.add("end", { session: 1, result: "どちらにする？" });
  assert.equal(log.state.sessions[0].status, "wait");
});

test("plan：外のものを待つ項目（wait）と、人がやる項目（who: human）を持てる", () => {
  const log = setup();
  const r = call(log, "plan", { items: [{ text: "CI を待つ", status: "wait", note: "#12" }, { text: "権限を付ける", status: "plan", who: "human" }, { text: "見る", status: "plan", who: "robot" }] });
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(log.state.sessions[0].plan, [{ text: "CI を待つ", status: "wait", note: "#12" }, { text: "権限を付ける", status: "plan", who: "human" }, { text: "見る", status: "plan" }]);
  const plan = TOOLS.find((t) => t.name === "plan");
  assert.deepEqual(plan.inputSchema.properties.items.items.properties.status.enum, ["plan", "doing", "wait", "done"]);
});

test("done：計画にあなたの済んでいない項目が残っていれば、書き直すよう返す。待つ項目・人がやる項目だけなら言わない", () => {
  const log = setup();
  call(log, "plan", { items: [{ text: "直す", status: "doing" }, { text: "CI", status: "wait" }, { text: "確かめる", status: "plan", who: "human" }] });
  assert.match(call(log, "done", {}).result.content[0].text, /済んでいないあなたの項目がある（「直す」）。済んだなら done に/);
  call(log, "plan", { items: [{ text: "直す", status: "done" }, { text: "CI", status: "wait" }, { text: "確かめる", status: "plan", who: "human" }] });
  assert.doesNotMatch(call(log, "done", {}).result.content[0].text, /済んでいない/);
});

test("done：答えを書く前に呼ぶよう伝える。終えたあとに同じ答えを書き直しても、重ねて出さない", () => {
  const done = TOOLS.find((t) => t.name === "done");
  assert.match(done.description, /答えを書く前に呼ぶ/);
  const log = setup();
  const s = log.add("say", { text: "調べて" }).seq;
  log.add("route", { say: s, session: 1 });
  log.add("turn", { session: 1, says: [s] });
  log.add("step", { session: 1, what: "text", text: "答えは 42 です。" });
  assert.match(call(log, "done", {}).result.content[0].text, /書き直さず/);
  log.add("step", { session: 1, what: "tool", text: "mcp__dyve__done" });
  log.add("step", { session: 1, what: "text", text: "答えは 42 です。\n" });
  log.add("step", { session: 1, what: "text", text: "答えは 42 です。" });
  const x = log.state.sessions[0];
  assert.deepEqual(x.flow.filter((f) => f.who === "ai").map((f) => f.text), ["答えは 42 です。"]);
  // 違う文は出す
  log.add("step", { session: 1, what: "text", text: "以上です。" });
  assert.equal(x.flow.filter((f) => f.who === "ai").length, 2);
  log.add("end", { session: 1, claude: "c", result: "以上です。" });
  assert.equal(x.status, "done");
});

test("pass：このターンの人の発言を受け持つセッションへ回す。伝言・回されてきたもの・宛先違いは断る", () => {
  const log = setup();
  log.add("open", { session: 2, name: "リリース" });
  const moved = [];
  // 本物の move の代わり：route を置く（pass の印付き）
  const mover = (say, to) => { log.add("route", { say, session: to === "new" ? 9 : to, pass: 1 }); moved.push([say, to]); return true; };
  const pass = (args, session = 1) => answer(log, session, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "pass", arguments: args } }, null, mover);
  // A には自分の仕事もある（回したあとも一覧に残る）
  const own = log.add("say", { text: "料金を調べて" }).seq;
  log.add("route", { say: own, session: 1 });
  // ターンに人の発言がないと回せない
  assert.equal(pass({ to: "B" }).result.isError, true);
  const a = log.add("say", { text: "検証環境に出して" }).seq;
  log.add("route", { say: a, session: 1 });
  log.add("turn", { session: 1, says: [a] });
  assert.equal(pass({ to: "Z" }).result.isError, true);
  assert.equal(pass({ to: "A" }).result.isError, true);
  const r = pass({ to: "ｂ" });
  assert.match(r.result.content[0].text, /B「リリース」へ回した/);
  assert.deepEqual(moved, [[a, 2]]);
  const s = log.state.said.find((p) => p.id === a);
  assert.deepEqual([s.session, s.passed], [2, 1]);
  // 回されてきた発言は、もう回さない
  log.add("turn", { session: 2, says: [a] });
  assert.match(pass({ to: "A" }, 2).result.content[0].text, /もう回さない/);
  // 発言が二つなら say で選ぶ
  const b = log.add("say", { text: "一つめ" }).seq, c = log.add("say", { text: "二つめ" }).seq;
  for (const id of [b, c]) log.add("route", { say: id, session: 2 });
  log.add("turn", { session: 2, says: [b, c] });
  assert.equal(pass({ to: "A" }, 2).result.isError, true);
  assert.equal(pass({ to: "A", say: c }, 2).result.isError, undefined, "回せる");
  assert.deepEqual(moved.at(-1), [c, 1]);
  // 人や係が付け替えたら、回した印は外れる
  log.add("route", { say: c, session: 2 });
  assert.equal(log.state.said.find((p) => p.id === c).passed, undefined);
});

test("quiet：人の発言なしで起きたターンだけ。答えはチャットに流さず、カードの答え・状態・畳みも前のまま", () => {
  const log = setup();
  const a = log.add("say", { text: "CI を見張って" }).seq;
  log.add("route", { say: a, session: 1 });
  log.add("turn", { session: 1, says: [a] });
  // 人の発言が届いたターンでは断る
  assert.equal(call(log, "quiet", {}).result.isError, true);
  log.add("end", { session: 1, result: "見張りを回した" });
  log.add("fold", { session: 1, on: true });
  const x = () => log.state.sessions[0];
  const before = { last: x().last, endedAt: x().endedAt, chat: log.state.chat.length };
  log.add("turn", { session: 1, says: [] });
  assert.equal(call(log, "quiet", {}).result.isError, undefined);
  log.add("end", { session: 1, result: "まだ変化なし" });
  assert.deepEqual([x().last, x().endedAt, log.state.chat.length], [before.last, before.endedAt, before.chat]);
  assert.deepEqual([x().status, x().folded], ["wait", true]);
  assert.equal(x().flow.at(-1).text, "見張りを張り直した");
  // 途中で人の発言が届いたら、ふつうに答える
  log.add("turn", { session: 1, says: [] });
  call(log, "quiet", {});
  const b = log.add("say", { text: "どう？" }).seq;
  log.add("route", { say: b, session: 1 });
  log.add("turn", { session: 1, says: [b] });
  log.add("end", { session: 1, result: "まだです" });
  assert.equal(x().last, "まだです");
  assert.equal(log.state.chat.length, before.chat + 2);
});
