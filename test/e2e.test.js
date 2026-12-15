// 通し：serve を立て、Claude Code のふりをするスクリプト（fake-claude.js）を本物の spawn で起こす。外にはつながない
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/dyve.js", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-claude.js", import.meta.url));

async function serve(dir) {
  const p = spawn(process.execPath, [BIN, "serve", "--port", "0", "--data", path.join(dir, "record.jsonl"), "--room", dir, "--claude", FAKE], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const base = await new Promise((ok, ng) => {
    p.stdout.on("data", (c) => { out += c; const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)\//); if (m) ok(`http://127.0.0.1:${m[1]}`); });
    p.on("exit", (code) => ng(new Error(`serve が終わった（${code}）`)));
  });
  const stop = () => new Promise((r) => { p.once("exit", r); p.kill("SIGTERM"); });
  return { base, stop };
}
const state = async (base) => (await fetch(`${base}/api/state`)).json();
const say = (base, text) => fetch(`${base}/api/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).then((r) => r.json());
async function until(base, fn, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const s = await state(base);
    if (fn(s)) return s;
    if (Date.now() - t0 > ms) throw new Error(`待ちきれなかった：${JSON.stringify(s).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("喋ると二つのセッションが並んで動き、記号で続きを頼め、立て直しても残る", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  let { base, stop } = await serve(dir);
  await say(base, "料金を調べて");
  await say(base, "うーん");
  await say(base, "競合も調べて");
  let s = await until(base, (s) => s.sessions.length === 2 && s.sessions.every((x) => x.status === "wait"));
  assert.deepEqual(s.sessions.map((x) => x.sym), ["A", "B"]);
  assert.equal(s.said[1].session, null);
  assert.match(s.sessions[0].last, /料金を調べて.*42/);
  await say(base, "A は年払いも");
  s = await until(base, (s) => s.chat.filter((c) => c.reply === 1).length === 2);
  assert.match(s.sessions[0].last, /年払い.*（続き）/);
  await stop();
  ({ base, stop } = await serve(dir));
  s = await state(base);
  assert.equal(s.sessions.length, 2);
  await say(base, "B、それで続きも");
  s = await until(base, (s) => s.sessions[1].flow.filter((f) => f.who === "human").length === 2 && s.sessions[1].status === "wait");
  assert.match(s.sessions[1].last, /（続き）/);
  await stop();
});

test("走っているあいだに止めたセッションは、立て直すと止まったとわかり、dyve が起こして立て直したと伝える", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  let { base, stop } = await serve(dir);
  await say(base, "ゆっくり調べて");
  await until(base, (s) => s.sessions[0]?.status === "run");
  await stop();
  ({ base, stop } = await serve(dir));
  try {
    const s = await until(base, (s) => s.sessions[0].status === "wait");
    const notes = s.sessions[0].flow.filter((f) => f.who === "note").map((f) => f.text);
    assert.ok(notes.includes("dyve を立て直したことを伝えた"));
    assert.equal(s.sessions[0].cut, undefined);
    // 人の発言は増えない（dyve が伝えただけ）
    assert.equal(s.sessions[0].flow.filter((f) => f.who === "human").length, 1);
  } finally {
    await stop();
  }
});

test("セッションが dyve の道具で質問と木を出し、答えると同じセッションに届く", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  await say(base, "候補を選ばせて");
  let s = await until(base, (s) => s.sessions[0]?.asks?.questions.length === 2 && s.sessions[0]?.plan && s.sessions[0].status === "wait");
  assert.equal(s.sessions[0].asks.questions[0].options[0].recommended, true);
  assert.equal(s.sessions[0].plan[1].ask, 1);
  await fetch(`${base}/api/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, answers: [{ q: 0, a: "甲" }] }) });
  s = await until(base, (s) => s.sessions[0].flow.filter((f) => f.who === "human").length === 2 && s.sessions[0].status === "wait");
  assert.equal(s.sessions.length, 1);
  // 答えのない問いは画面に残り、番号を詰め直す。答えた問いを指していた計画の番号は外れる
  assert.deepEqual(s.sessions[0].asks.questions.map((q) => q.title), ["時期"]);
  assert.equal(s.sessions[0].plan[1].ask, undefined);
  assert.match(s.said[1].text, /1\. 案：甲/);
  assert.match(s.said[1].text, /まだ答えていない問い[^\n]*\n1\. 時期/);
  // 何も選ばずに送ると、質問を下げる
  await fetch(`${base}/api/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, answers: [] }) });
  s = await until(base, (s) => s.sessions[0].asks === null);
  await stop();
});

test("答えている途中の発言は差し込まれ、同じターンで答えが返る", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  await say(base, "ゆっくり料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "run");
  await say(base, "A、やっぱり年払いで");
  const s = await until(base, (s) => s.sessions[0]?.status === "wait");
  assert.match(s.sessions[0].last, /途中で：A、やっぱり年払いで/);
  assert.equal(s.chat.filter((c) => c.reply).length, 1);
  assert.equal(s.sessions.length, 1);
  await stop();
});

test("「新規でそれやって」は、指している前の発言を添えて新しいセッションに届く", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  await say(base, "料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "wait");
  await say(base, "新規でそれやって");
  const s = await until(base, (s) => s.sessions[1]?.status === "wait");
  assert.match(s.sessions[1].last, /指しているもの：料金を調べて/);
  await stop();
});

test("覗いたまま「係、」と聞くと、どこにも届けず係がボードの様子をチャットに答える。覗いて直に届けた発言は影でも読む", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  const post = (b) => fetch(`${base}/api/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
  await say(base, "料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "wait");
  const direct = (await post({ text: "それで続けて", peek: 1 })).record.seq;
  await until(base, (s) => s.sessions[0]?.status === "wait" && s.said.length === 2);
  const q = (await post({ text: "係、いまどうなってる？", peek: 1 })).record.seq;
  const s = await until(base, (s) => s.chat.some((c) => c.kakari === q));
  const p = s.said.find((x) => x.id === q);
  assert.equal(p.session, null);
  assert.equal(p.self, true);
  assert.match(s.chat.find((c) => c.kakari === q).text, /^- A：人の番/m);
  assert.equal(s.sessions[0].flow.filter((f) => f.who === "human").length, 2);
  await stop();
  // 影の記録（二つめの発言は、先に別の発言があっても読まれる）
  const kinds = fs.readFileSync(path.join(dir, "record.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(kinds.filter((r) => r.kind === "shadow").map((r) => r.say), [direct]);
});

test("巻き戻すと、その発言から後が外れ、次の発言は手前の答えから枝分かれして続く", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  await say(base, "料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "wait");
  await say(base, "A は年払いも");
  let s = await until(base, (s) => s.sessions[0].turns?.length === 2 && s.sessions[0].status === "wait");
  const mark = s.sessions[0].turns[0].mark, second = s.sessions[0].turns[1].say;
  const r = await fetch(`${base}/api/rewind`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, say: second }) });
  assert.equal(r.status, 200);
  await say(base, "A は月払いで");
  s = await until(base, (s) => s.sessions[0].status === "wait" && s.sessions[0].flow.at(-1)?.who === "ai" && /月払い/.test(s.sessions[0].last));
  assert.match(s.sessions[0].last, new RegExp(`（${mark} から）`));
  assert.ok(!s.sessions[0].flow.some((f) => /年払い/.test(f.text)));
  await stop();
});

test("巻き戻すときファイルも戻すと、その発言の時点を Claude Code に渡す", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  await say(base, "料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "wait");
  await say(base, "A は年払いも");
  const s = await until(base, (s) => s.sessions[0].turns?.length === 2 && s.sessions[0].turns[1].prompt && s.sessions[0].status === "wait");
  const t = s.sessions[0].turns[1];
  const r = await fetch(`${base}/api/rewind`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: 1, say: t.say, files: true }) });
  assert.equal(r.status, 200);
  assert.equal(fs.readFileSync(path.join(dir, "rewound.txt"), "utf8"), `${s.sessions[0].claude} ${t.prompt}`);
  await stop();
});

test("リセットした会話に履歴から戻ると、同じセッションで続きを頼める", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  const post = (u, b) => fetch(`${base}${u}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  await say(base, "料金を調べて");
  let s = await until(base, (s) => s.sessions[0]?.status === "wait");
  const claude = s.sessions[0].claude;
  await post("/api/reset", {});
  s = await state(base);
  assert.equal((await post("/api/restore", { era: 999 })).status, 404);
  assert.equal((await post("/api/restore", { era: s.history[0].seq })).status, 200);
  await say(base, "A は年払いも");
  s = await until(base, (s) => s.sessions[0].status === "wait" && /年払い/.test(s.sessions[0].last));
  assert.equal(s.sessions[0].claude, claude);
  assert.match(s.sessions[0].last, /（続き）/);
  await stop();
});

test("貼った画像は記録と同じフォルダに置かれ、発言に添えてセッションに画像として届く", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  // 1×1 の PNG
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const up = (body, origin = base) => fetch(`${base}/api/image`, { method: "POST", headers: origin ? { origin } : {}, body: JSON.stringify(body) });
  assert.equal((await up({ type: "image/png", data: png }, null)).status, 403);
  assert.equal((await up({ type: "text/html", data: png })).status, 400);
  const { name } = await (await up({ type: "image/png", data: png })).json();
  assert.ok(fs.existsSync(path.join(dir, "images", name)));
  const got = await fetch(`${base}/api/image/${name}`);
  assert.equal(got.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await got.arrayBuffer()).toString("base64"), png);
  assert.equal((await fetch(`${base}/api/image/..%2Frecord.jsonl`)).status, 404);
  await fetch(`${base}/api/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "", images: [name, "../x.png"] }) });
  const s = await until(base, (s) => s.sessions[0]?.status === "wait");
  assert.deepEqual(s.said[0].images, [name]);
  assert.match(s.sessions[0].last, /（画像）［画像 1 枚］/);
  await stop();
});

test("止めるとターンだけが止まり、続きは同じ会話で動く。道具の中身とコンテキストの大きさが見える", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  const post = (url, body) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  await say(base, "ゆっくり調べて");
  let s = await until(base, (s) => s.sessions[0]?.flow.some((f) => f.who === "ai"));
  assert.ok((await post("/api/stop", { session: 1 })).ok);
  s = await until(base, (s) => s.sessions[0].status === "stop");
  assert.equal(s.sessions[0].flow.at(-1).text, "止めた");
  await say(base, "A は書いて");
  s = await until(base, (s) => s.sessions[0].status === "wait");
  const x = s.sessions[0];
  assert.match(x.last, /書いて/);
  assert.equal(x.ctx.window, 200000);
  assert.ok(x.flow.some((f) => f.who === "think"));
  const w = x.flow.find((f) => f.who === "tool" && f.diff);
  const out = await (await fetch(`${base}/api/out?session=1&key=${w.id}`)).json();
  assert.deepEqual(out.diff.edits, [{ old: "", new: "# 書いた" }]);
  assert.equal(out.out, "書いた");
  assert.ok(fs.readdirSync(path.join(dir, "outputs")).includes("1.jsonl"));
  await stop();
});

test("実施に移すと、パネルが spec と見込みを出し、実施を ON にすると門番が spec で実施のセッションを起こし、済むと実際が残る", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-e2e-"));
  const { base, stop } = await serve(dir);
  const post = (url, body) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  await say(base, "料金を調べて");
  await until(base, (s) => s.sessions[0]?.status === "wait");
  assert.ok((await post("/api/stage", { session: 1, to: "run" })).ok);
  let s = await until(base, (s) => s.sessions[0].stage === "ready" && s.sessions[0].status === "wait");
  assert.deepEqual([s.sessions[0].ready.min, s.sessions[0].ready.tok], [40, 50000]);
  // 実施が OFF のあいだは動かさないが、タイムラインには乗る
  assert.equal(s.line.blocks[0].kind, "ready");
  assert.deepEqual(s.line.order, [1]);
  // 計画のエージェントが起きて、順番と理由を書く
  s = await until(base, (s) => s.lineup?.order?.[0] === 1);
  assert.equal(s.lineNotes.at(-1).text, "順：A");
  assert.equal(s.line.blocks[0].why, "後から来た");
  assert.ok((await post("/api/mode", { run: true })).ok);
  s = await until(base, (s) => s.sessions[0].stage === "done");
  // 実施は、spec だけを持ったまっさらな実施のセッションがやり、済んだら畳む
  const e = s.sessions.find((x) => x.exec === 1);
  assert.equal(e.status, "done");
  assert.equal(e.folded, true);
  assert.equal(e.go, undefined);
  assert.equal(s.sessions[0].go.exec, e.id);
  assert.equal(s.calib.length, 1);
  assert.deepEqual(s.calib[0].est, { min: 40, tok: 50000 });
  assert.ok(s.calib[0].act.min >= 1);
  assert.equal(s.calib[0].surprise, "思ったより表が多かった");
  await stop();
});
