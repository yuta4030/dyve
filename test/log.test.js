import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Log } from "../src/log.js";
import { symOf } from "../src/state.js";

test("記号は A〜Z、そのあと AA", () => {
  assert.equal(symOf(0), "A");
  assert.equal(symOf(25), "Z");
  assert.equal(symOf(26), "AA");
  assert.equal(symOf(27), "AB");
});

test("追記して、立て直すと同じ状態に戻る。読めない行は飛ばす", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dyve-log-")), "r.jsonl");
  const a = new Log(file);
  a.add("say", { text: "これ調べて" });
  a.add("open", { session: 1, name: "調べもの" });
  a.add("route", { say: 1, session: 1 });
  a.add("turn", { session: 1, says: [1] });
  a.add("step", { session: 1, what: "tool", text: "Read README.md" });
  a.add("end", { session: 1, claude: "c1", result: "答えは 42" });
  fs.appendFileSync(file, '{"seq":99,"kin');
  const b = new Log(file);
  assert.equal(b.skipped, 1);
  assert.deepEqual(b.state, a.state);
  const x = b.state.sessions[0];
  assert.equal(x.sym, "A");
  // 人に聞いていることも計画の残りもなく終えたので「終了」
  assert.equal(x.status, "done");
  assert.equal(x.claude, "c1");
  assert.deepEqual(x.flow.map((f) => f.who), ["human", "tool"]);
  assert.deepEqual(b.state.chat, [{ say: 1 }, { reply: 1, text: "答えは 42", error: false }]);
  // 書きかけの行のあとにも足せる
  b.add("say", { text: "次" });
  assert.equal(new Log(file).state.said.length, 2);
});

test("足りない記録は断る", () => {
  const log = new Log();
  assert.throws(() => log.add("say", { text: "  " }));
  assert.throws(() => log.add("nope", {}));
});

test("失敗したターンは失敗として残り、チャットにも帰る", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "x" });
  log.add("end", { session: 1, error: "止まった" });
  assert.equal(log.state.sessions[0].status, "fail");
  assert.equal(log.state.chat.at(-1).error, true);
});

test("リセット：チャットを空にし、動いていないセッションを外す。記号は空いたものから振り直す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "済んだ" });
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "動いている" });
  log.add("turn", { session: 2, says: [] });
  log.add("say", { text: "前の話" });
  log.add("reset");
  const s = log.state;
  assert.deepEqual(s.chat, []);
  assert.deepEqual(s.sessions.map((x) => !!x.hidden), [true, false]);
  log.add("open", { session: 3, name: "新しい" });
  assert.deepEqual(s.sessions.map((x) => x.sym), ["A", "B", "A"]);
});

test("リセットで外すものを人が選べる：選んだものだけ外す。動いているもの・裏で動いているものは選んでも残す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "済んだ" });
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "まだ要る" });
  log.add("end", { session: 2, result: "答え" });
  log.add("open", { session: 3, name: "動いている" });
  log.add("turn", { session: 3, says: [] });
  log.add("open", { session: 4, name: "まだ始まっていない" });
  log.add("reset", { sessions: [1, 3, 4] });
  assert.deepEqual(log.state.sessions.map((x) => !!x.hidden), [true, false, false, true]);
  assert.deepEqual(log.state.history[0].sessions, [1, 4]);
  log.add("undo");
  assert.deepEqual(log.state.sessions.map((x) => !!x.hidden), [false, false, false, false]);
  // 何も選ばなければ、チャットを空にするだけ
  log.add("reset", { sessions: [] });
  assert.deepEqual(log.state.sessions.map((x) => !!x.hidden), [false, false, false, false]);
});

test("リセットは、次に話すまで戻せる。そのあいだに帰った結果も残る", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "b" });
  log.add("turn", { session: 2, says: [] });
  log.add("reset");
  log.add("end", { session: 2, result: "帰った" });
  log.add("undo");
  assert.equal(log.state.sessions[0].hidden, false);
  assert.deepEqual(log.state.chat.map((c) => c.reply), [1, 2]);
  assert.equal(log.state.since, 0);
  log.add("reset");
  log.add("say", { text: "次" });
  assert.equal(log.state.undo, null);
});

test("リセットで外したものは履歴に残る。リセットを戻せば履歴からも外す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  const s = log.add("say", { text: "料金を" }).seq;
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "b" });
  log.add("turn", { session: 2, says: [] });
  log.add("reset");
  assert.equal(log.state.history.length, 1);
  assert.deepEqual(log.state.history[0].sessions, [1]);
  assert.deepEqual(log.state.history[0].chat.map((c) => c.say ?? c.reply), [s, 1]);
  log.add("undo");
  assert.equal(log.state.history.length, 0);
  // 何もないときにリセットしても、空の区切りは残さない
  log.add("reset");
  log.add("reset");
  assert.equal(log.state.history.length, 1);
});

test("履歴の区切りに戻る：いまの画面は履歴へ入り、その区切りのチャットとセッションが戻る。記号がぶつかれば付け直す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  const a = log.add("say", { text: "料金を" }).seq;
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "動いている" });
  log.add("turn", { session: 2, says: [] });
  const era = log.add("reset").seq;
  // リセットのあとに起きたセッションは、空いた A をもらう
  log.add("open", { session: 3, name: "新しい" });
  const b = log.add("say", { text: "新しい話" }).seq;
  log.add("end", { session: 3, result: "答え" });
  log.add("restore", { era });
  const s = log.state;
  assert.deepEqual(s.sessions.map((x) => [x.id, x.sym, !!x.hidden]), [[1, "A", false], [2, "B", false], [3, "A", true]]);
  assert.deepEqual(s.chat.map((c) => c.say ?? c.reply), [a, 1]);
  assert.equal(s.since, 0);
  // いまの画面だったものが、履歴に入っている
  assert.equal(s.history.length, 1);
  assert.deepEqual(s.history[0].sessions, [3]);
  assert.deepEqual(s.history[0].chat.map((c) => c.say ?? c.reply), [b, 3]);
  // そこへまた戻れる。動いている B と A がぶつからないように付け直す
  log.add("restore", { era: s.history[0].seq });
  assert.deepEqual(log.state.sessions.map((x) => [x.id, x.sym, !!x.hidden]), [[1, "A", true], [2, "B", false], [3, "A", false]]);
  assert.equal(log.state.undo, null);
});

test("リセットは、保留のもの（外のものを待っている）と裏で何かが動いているものを外さない", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "済んだ" });
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "CI 待ち" });
  log.add("plan", { session: 2, items: [{ text: "直す", status: "done" }, { text: "CI を待つ", status: "wait", note: "パイプライン" }] });
  log.add("end", { session: 2, result: "待っている" });
  log.add("open", { session: 3, name: "裏で動く" });
  log.add("agents", { session: 3, live: ["調べる"] });
  log.add("end", { session: 3, result: "裏で調べている", kept: ["調べる"] });
  log.add("open", { session: 4, name: "人の番" });
  log.add("plan", { session: 4, items: [{ text: "権限を付ける", status: "plan", who: "human" }, { text: "待つ", status: "wait" }] });
  log.add("end", { session: 4, result: "やってください" });
  log.add("reset");
  assert.deepEqual(log.state.sessions.map((x) => [x.id, !!x.hidden]), [[1, true], [2, false], [3, false], [4, true]]);
  assert.deepEqual(log.state.history[0].sessions, [1, 4]);
});

test("履歴の一枚だけを、いまのボードに戻す。いまの画面とチャットはそのまま。記号がぶつかれば付け直す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  log.add("end", { session: 1, result: "答え" });
  log.add("open", { session: 2, name: "見積もり" });
  log.add("end", { session: 2, result: "答え" });
  const era = log.add("reset").seq;
  log.add("open", { session: 3, name: "新しい" });
  const b = log.add("say", { text: "新しい話" }).seq;
  log.add("restore", { era, session: 1 });
  const s = log.state;
  assert.deepEqual(s.sessions.map((x) => [x.id, x.sym, !!x.hidden]), [[1, "B", false], [2, "B", true], [3, "A", false]]);
  assert.deepEqual(s.chat.map((c) => c.say), [b]);
  assert.deepEqual(s.history.map((h) => h.sessions), [[2]]);
  // 区切りにないセッションは戻さない
  log.add("restore", { era, session: 1 });
  assert.deepEqual(s.sessions.filter((x) => !x.hidden).map((x) => x.id), [1, 3]);
});

test("作業する場所：これから起こすセッションの場所を変える。使った場所は新しいほうから覚える", () => {
  const log = new Log();
  log.add("room", { path: "/a" });
  log.add("open", { session: 1, name: "x", room: "/a" });
  log.add("room", { path: "/b" });
  log.add("room", { path: "/a" });
  assert.equal(log.state.room, "/a");
  assert.deepEqual(log.state.rooms, ["/a", "/b"]);
  assert.equal(log.state.sessions[0].room, "/a");
  assert.throws(() => log.add("room", { path: " " }));
});

test("既定の場所：最後に話しかけたセッションの場所になる。人が選べばそれが既定", () => {
  const log = new Log();
  log.add("room", { path: "/a" });
  log.add("open", { session: 1, name: "x", room: "/a" });
  log.add("room", { path: "/b" });
  const s = log.add("say", { text: "続き" }).seq;
  log.add("route", { say: s, session: 1 });
  assert.equal(log.state.room, "/a");
  assert.deepEqual(log.state.rooms, ["/a", "/b"]);
  log.add("room", { path: "/b" });
  assert.equal(log.state.room, "/b");
});

test("付け替えた発言は、前のセッションが止まっても答え終えたことにしない", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  log.add("open", { session: 2, name: "b" });
  const s = log.add("say", { text: "x" }).seq;
  log.add("route", { say: s, session: 1 });
  log.add("turn", { session: 1, says: [s] });
  log.add("route", { say: s, session: 2 });
  log.add("end", { session: 1, stopped: true });
  assert.equal(log.state.said[0].done, false);
  assert.equal(log.state.sessions[0].hidden, true);
});

test("設定：決まった名前と値だけ変えられ、立て直しても残る", () => {
  const log = new Log();
  assert.deepEqual(log.state.settings, { send: "pause", pause: 2, fair: false, opener: "os", keys: "plain", pair: "side", close: "finish", handoff: "hand", hot: 20, quiet: 2, diff: true, out: true, think: true, subtext: true });
  log.add("set", { key: "fair", value: true });
  log.add("set", { key: "pause", value: 3 });
  assert.equal(log.state.settings.fair, true);
  assert.equal(log.state.settings.pause, 3);
  assert.throws(() => log.add("set", { key: "pause", value: 4 }));
  assert.throws(() => log.add("set", { key: "nope", value: 1 }));
});

test("設定：前の版で選べた値（Cursor）が記録に残っていたら、既定に戻す", async () => {
  const { step, empty } = await import("../src/state.js");
  const state = empty();
  step(state, { seq: 1, kind: "set", key: "opener", value: "vscode" });
  assert.equal(state.settings.opener, "vscode");
  step(state, { seq: 2, kind: "set", key: "opener", value: "cursor" });
  assert.equal(state.settings.opener, "os");
});

test("清書した文は元の文と別に持ち、セッションには清書を渡す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  const s = log.add("say", { text: "えーと料金を、あの、調べて" }).seq;
  log.add("route", { say: s, session: 1, fair: "料金を調べて" });
  log.add("turn", { session: 1, says: [s] });
  assert.equal(log.state.said[0].text, "えーと料金を、あの、調べて");
  assert.equal(log.state.said[0].fair, "料金を調べて");
  assert.equal(log.state.sessions[0].flow[0].text, "料金を調べて");
});

test("リンクの決まり：読めない正規表現・空に当たるもの・http でない URL は断る", () => {
  const log = new Log();
  log.add("links", { rules: [{ pattern: "[A-Z]+-\\d+", url: "https://x.atlassian.net/browse/$0" }] });
  assert.equal(log.state.links.length, 1);
  // 名前は任意。空なら置かない
  log.add("links", { rules: [{ pattern: "PR-\\d+", url: "https://a/$0", name: " PR " }, { pattern: "c\\w+", url: "https://a/$0", name: "" }] });
  assert.deepEqual(log.state.links.map((r) => r.name), ["PR", undefined]);
  // アイコン（名前だけ。読めないものは外す）と、札に出す名前の型
  log.add("links", { rules: [{ pattern: "R-(\\w+)", url: "https://a/$0", icon: "rule", label: "  決断  $1 " }, { pattern: "x\\d", url: "https://a/$0", icon: "<svg>", label: "" }] });
  assert.deepEqual(log.state.links.map((r) => [r.icon, r.label]), [["rule", "決断 $1"], [undefined, undefined]]);
  assert.throws(() => log.add("links", { rules: [{ pattern: "(", url: "https://a" }] }));
  assert.throws(() => log.add("links", { rules: [{ pattern: "a*", url: "https://a" }] }));
  assert.throws(() => log.add("links", { rules: [{ pattern: "a", url: "javascript:alert(1)" }] }));
  assert.throws(() => log.add("links", { rules: [{ pattern: "a", url: 'https://a/"x' }] }));
});

test("畳む：止まっているカードだけ畳め、また動きだしたら広がる", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  log.add("turn", { session: 1, says: [] });
  log.add("fold", { session: 1, on: true });
  assert.equal(log.state.sessions[0].folded, false, "動いているものは畳めない");
  log.add("end", { session: 1, result: "x" });
  log.add("fold", { session: 1, on: true });
  assert.equal(log.state.sessions[0].folded, true);
  log.add("fold", { session: 1, on: false });
  assert.equal(log.state.sessions[0].folded, false);
  log.add("fold", { session: 1, on: true });
  log.add("turn", { session: 1, says: [] });
  assert.equal(log.state.sessions[0].folded, false);
});

test("右上の情報：見たページと書いたファイルを、道具の一行から拾う", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  for (const t of ["WebFetch https://claude.com/pricing", "Read README.md", "Edit src/a.js", "WebSearch 料金", "WebFetch https://claude.com/pricing", "Write docs/見積もり.md"]) log.add("step", { session: 1, what: "tool", text: t });
  assert.deepEqual(log.state.sessions[0].info, [{ kind: "file", ref: "src/a.js" }, { kind: "page", ref: "https://claude.com/pricing" }, { kind: "file", ref: "docs/見積もり.md" }]);
});

test("後回し：人が付けたら残り、動きだしても外さない。戻せる", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "a" });
  log.add("low", { session: 1, on: true });
  assert.equal(log.state.sessions[0].low, true);
  const s = log.add("say", { text: "続き", to: 1 }).seq;
  log.add("turn", { session: 1, says: [s] });
  log.add("end", { session: 1, result: "x" });
  assert.equal(log.state.sessions[0].low, true);
  log.add("low", { session: 1, on: false });
  assert.equal(log.state.sessions[0].low, false);
});

test("取り消しで外れたセッションの記号は、そのボードでは使い回さない。リセットしたら空く", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "B の続き" });
  log.add("open", { session: 2, name: "付け替え先", temp: true });
  const s = log.add("say", { text: "B の続き" }).seq;
  log.add("route", { say: s, session: 2 });
  log.add("cancel", { say: s });
  assert.equal(log.state.sessions[1].hidden, true);
  log.add("open", { session: 3, name: "次" });
  assert.equal(log.state.sessions[2].sym, "C");
  // リセットで外したあとは、外れた記号も空く
  log.add("reset", {});
  log.add("open", { session: 4, name: "明日" });
  assert.equal(log.state.sessions[3].sym, "B");
});

test("自動で引き継ぐ：文脈が大きく、保留で、裏は見張りだけでコマンドがわかり、止まって 2 分経ったものだけ。一度だけ", async () => {
  const { autoHandoffDue } = await import("../src/state.js");
  const log = new Log();
  log.add("open", { session: 1, name: "CI" });
  log.add("turn", { session: 1, says: [] });
  log.add("agents", { session: 1, live: ["CI を待つ"], kinds: ["shell"], cmds: ["until x; do sleep 60; done"] });
  log.add("plan", { session: 1, items: [{ text: "CI", status: "wait", watch: "CI を待つ" }] });
  log.add("ctx", { session: 1, used: 250000, window: 1000000 });
  log.add("end", { session: 1, result: "待っている" });
  const x = log.state.sessions[0], t = Date.parse(x.endedAt);
  assert.equal(autoHandoffDue(x, t + 60 * 1000), false);
  assert.equal(autoHandoffDue(x, t + 3 * 60 * 1000), true);
  // 文脈が小さい・人に聞いている・サブエージェントがいる・見張りのコマンドがわからない、なら引き継がない
  assert.equal(autoHandoffDue({ ...x, ctx: { used: 100000 } }, t + 3e5), false);
  assert.equal(autoHandoffDue({ ...x, asks: { questions: [{}] } }, t + 3e5), false);
  assert.equal(autoHandoffDue({ ...x, agents: ["CI を待つ", "調べ"], agentKinds: ["shell", "bgagent"] }, t + 3e5), false);
  assert.equal(autoHandoffDue({ ...x, agentCmds: [] }, t + 3e5), false);
  assert.equal(autoHandoffDue({ ...x, agents: [], agentKinds: [] }, t + 3e5), false);
  // 線と間は設定で変えられる
  assert.equal(autoHandoffDue(x, t + 3 * 60 * 1000, { quiet: 5 }), false);
  assert.equal(autoHandoffDue(x, t + 6 * 60 * 1000, { quiet: 5 }), true);
  assert.equal(autoHandoffDue(x, t + 3e5, { hot: 30 }), false);
  // 一度頼んだら（引き継がない理由を答えても）もう頼まない
  log.add("fold", { session: 1, on: true, finish: true, handoff: true, auto: true });
  assert.equal(x.autoTried, true);
  assert.match(x.flow.at(-1).text, /自動/);
});
