import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { Kakari, quick, toKakari, routePrompt, boardPrompt, kakariArgs, roomOf, ANSWER_DYVE_TOOLS } from "../src/kakari.js";
import { answerKakari } from "../src/mcp.js";

// セッションの代わり：開いたものと、届いた発言を覚えるだけ
function fakeSessions(log) {
  const sent = [];
  return {
    sent,
    open(name, temp, room = null) { const id = log.state.sessions.length + 1; log.add("open", { session: id, name, temp, room: room ?? log.state.room }); return id; },
    send(session, say) { sent.push([session, say]); return true; },
  };
}
const setup = (answer, hard = null) => {
  const log = new Log(), sessions = fakeSessions(log), asked = [];
  const kakari = new Kakari({ log, sessions, ask: async (t) => { asked.push(t); return answer(t); }, hard });
  return { log, sessions, asked, kakari };
};

test("記号で始まる発言は、係に聞かずに届ける", () => {
  const ss = [{ id: 1, sym: "A" }, { id: 2, sym: "B" }];
  assert.equal(quick("A は今日やる", ss)?.id, 1);
  assert.equal(quick("Bに年払いも聞いて", ss)?.id, 2);
  assert.equal(quick("Ｂ、それで", ss)?.id, 2);
  assert.equal(quick("API を調べて", ss), null);
  assert.equal(quick("C は？", ss), null);
});

test("新しい頼みはセッションを起こして届け、同じ名前はまとめる", async () => {
  const { log, sessions, kakari } = setup(() => ({ ok: true, json: { says: [{ id: 1, to: "new", name: "料金" }, { id: 2, to: "new", name: "料金" }, { id: 3, to: "none" }] } }));
  kakari.start();
  log.add("say", { text: "料金を調べて" });
  log.add("say", { text: "年払いも" });
  log.add("say", { text: "うーん" });
  await kakari.kick();
  assert.equal(log.state.sessions.length, 1);
  assert.deepEqual(sessions.sent, [[1, 1], [1, 2]]);
  assert.deepEqual(log.state.said.map((s) => s.session), [1, 1, null]);
});

test("記号での続きと、知らない記号は新しく起こす", async () => {
  const { log, sessions, kakari, asked } = setup((t) => ({ ok: true, json: { says: [{ id: Number(t.match(/^- (\d+)：/m)[1]), to: /続き/.test(t.split("新しい発言：")[1]) ? "A" : "Z" }] } }));
  log.add("open", { session: 1, name: "料金" });
  const a = log.add("say", { text: "A は年払いも" }).seq;
  await kakari.kick();
  assert.equal(asked.length, 0);
  const b = log.add("say", { text: "その続きで月払いも" }).seq;
  await kakari.kick();
  const c = log.add("say", { text: "別の話" }).seq;
  await kakari.kick();
  assert.deepEqual(sessions.sent, [[1, a], [1, b], [2, c]]);
  assert.match(asked[0], /A「料金」/);
  assert.match(asked[1], /（→ A）/);
});

test("係が読めなかった発言は残し、次の発言のときに読み直す", async () => {
  let fail = true;
  const { log, sessions, kakari } = setup(() => (fail ? { ok: false, error: "落ちた" } : { ok: true, json: { says: [{ id: 1, to: "new", name: "a" }, { id: 3, to: "new", name: "b" }] } }));
  const a = log.add("say", { text: "一つめ" }).seq;
  await kakari.kick();
  assert.equal(log.state.said[0].session, undefined);
  assert.equal(log.state.said[0].error, "落ちた");
  fail = false;
  const b = log.add("say", { text: "二つめ" }).seq;
  await kakari.kick();
  assert.deepEqual(sessions.sent, [[1, a], [2, b]]);
});

test("係に渡す文：覗いていたセッションを添える", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  log.add("say", { text: "それも", peek: 1 });
  assert.match(routePrompt(log.state, log.state.said), /- 2（A を覗いていた）：それも/);
});

test("リセットのあとは、一覧から外れたセッションにも前の発言にも届けない", async () => {
  const { log, sessions, kakari, asked } = setup((t) => ({ ok: true, json: { says: [{ id: Number(t.match(/^- (\d+)：/m)[1]), to: "A" }] } }));
  log.add("open", { session: 1, name: "料金" });
  log.add("end", { session: 1, result: "x" });
  const a = log.add("say", { text: "前の話" }).seq;
  log.add("route", { say: a, session: 1 });
  log.add("reset");
  const b = log.add("say", { text: "A は年払いも" }).seq;
  await kakari.kick();
  // A はもう一覧にいないので、係に聞き、知らない記号として新しく起こす
  assert.equal(asked.length, 1);
  assert.doesNotMatch(asked[0], /料金|前の話/);
  assert.deepEqual(sessions.sent, [[2, b]]);
});

test("係が読む前に取り消された発言は、届けない", async () => {
  const { log, sessions, kakari, asked } = setup(() => ({ ok: true, json: { says: [] } }));
  const a = log.add("say", { text: "やっぱなし" }).seq;
  log.add("cancel", { say: a });
  await kakari.kick();
  assert.equal(asked.length, 0);
  assert.deepEqual(sessions.sent, []);
});

test("係に聞いているあいだに人が届け先を決めた発言は、上書きしない", async () => {
  const { log, kakari } = setup(async () => {
    // 係が考えているあいだに、人が選択肢を押して届け先を決めた
    log.add("route", { say: s, session: 1 });
    return { ok: true, json: { says: [{ id: s, to: "new", name: "x" }] } };
  });
  log.add("open", { session: 1, name: "a" });
  const s = log.add("say", { text: "これ" }).seq;
  await kakari.kick();
  assert.equal(log.state.sessions.length, 1);
  assert.equal(log.state.said[0].session, 1);
});

test("清書する設定のときだけ、係の清書を受け取る", async () => {
  const { log, kakari, asked } = setup((t) => ({ ok: true, json: { says: [{ id: Number(t.match(/^- (\d+)：/m)[1]), to: "new", name: "料金", text: "料金を調べて" }] } }));
  log.add("say", { text: "えー料金を調べて" });
  await kakari.kick();
  assert.match(asked[0], /清書：しない/);
  assert.equal(log.state.said[0].fair, undefined);
  log.add("set", { key: "fair", value: true });
  log.add("say", { text: "えー料金を調べて" });
  await kakari.kick();
  assert.match(asked[1], /清書：する/);
  assert.equal(log.state.said[1].fair, "料金を調べて");
});

test("係に見せる直前の発言に、取り消したものは載せない", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  const a = log.add("say", { text: "これは料金の話じゃない" }).seq;
  log.add("route", { say: a, session: 1 });
  log.add("cancel", { say: a });
  const b = log.add("say", { text: "これは料金の話じゃない" }).seq;
  assert.doesNotMatch(routePrompt(log.state, [log.state.said.find((p) => p.id === b)]), /直前の発言/);
});

test("前の何かを指す発言：指している発言とセッションの答えを、記録に添える。中身は記録から取る", async () => {
  let a;
  const { log, sessions, kakari, asked } = setup((t) => {
    const id = Number(t.split("新しい発言：")[1].match(/^- (\d+)：/m)[1]);
    return { ok: true, json: { says: [/それ/.test(t.split("新しい発言：")[1]) ? { id, to: "new", name: "請求", ref: [a, 99], from: "A" } : { id, to: "A" }] } };
  });
  log.add("open", { session: 1, name: "料金" });
  log.add("end", { session: 1, result: "次は請求書の形を直せます" });
  a = log.add("say", { text: "A 請求書も見て" }).seq;
  await kakari.kick();
  const b = log.add("say", { text: "新規でそれやって" }).seq;
  await kakari.kick();
  assert.match(asked[0], new RegExp(`- ${a}（→ A）：A 請求書も見て`));
  const s = log.state.said.find((p) => p.id === b);
  // 知らない id は落とす。A の答えは、そのときの最後の答えを写す
  assert.deepEqual([s.session, s.ref, s.from, s.quote], [2, [a], 1, "次は請求書の形を直せます"]);
  assert.deepEqual(sessions.sent.at(-1), [2, b]);
});

test("指しているものが届く先と同じなら、添えない", async () => {
  const { log, kakari } = setup((t) => ({ ok: true, json: { says: [{ id: Number(t.split("新しい発言：")[1].match(/^- (\d+)：/m)[1]), to: "A", ref: [1], from: "A" }] } }));
  log.add("open", { session: 1, name: "料金" });
  log.add("end", { session: 1, result: "答え" });
  log.add("say", { text: "A 料金を" });
  await kakari.kick();
  const b = log.add("say", { text: "それもお願い" }).seq;
  await kakari.kick();
  const s = log.state.said.find((p) => p.id === b);
  assert.deepEqual([s.session, s.ref, s.from], [1, undefined, undefined]);
});

test("頼みがいくつも入った発言は、分けて届け、写しの発言を届け先ごとに作る", async () => {
  const { log, sessions, kakari } = setup(() => ({ ok: true, json: { says: [{ id: 2, to: "new", name: "料金" }, { id: 2, to: "new", name: "Slack" }, { id: 2, to: "A", name: "仕様" }, { id: 2, to: "none" }] } }));
  log.add("open", { session: 1, name: "API" });
  const a = log.add("say", { text: "料金調べて、Slack の件まとめて、API の仕様も" }).seq;
  await kakari.kick();
  const said = log.state.said;
  assert.equal(log.state.sessions.length, 3);
  assert.equal(said.length, 3);
  const copies = said.filter((s) => s.of === a);
  assert.equal(copies.length, 2);
  assert.ok(copies.every((s) => s.text === said[0].text));
  assert.deepEqual(said.map((s) => [s.session, s.part]), [[2, "料金"], [3, "Slack"], [1, "仕様"]]);
  assert.deepEqual(sessions.sent.map(([x]) => x), [2, 3, 1]);
  // チャットには一つだけ
  assert.deepEqual(log.state.chat, [{ say: a }]);
});

test("係が人に聞いた発言は、答えるまで届けず読み直さない。答えたら答えを添えて読み直す", async () => {
  let n = 0;
  const { log, sessions, asked, kakari } = setup((t) => {
    n++;
    // 一回めは dyve の ask で聞いて to: ask を返す。二回めは答えを読んで届ける
    if (!/人の答え/.test(t)) {
      answerKakari(log, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { say: 1, title: "分ける？", options: [{ label: "3 つに分ける", recommended: true }, { label: "一つで" }] } } });
      return { ok: true, json: { says: [{ id: 1, to: "ask" }] } };
    }
    return { ok: true, json: { says: [{ id: 1, to: "new", name: "パネル" }] } };
  });
  kakari.start();
  log.add("say", { text: "これをそれぞれパネル化して" });
  await kakari.idle;
  assert.equal(log.state.said[0].kask.title, "分ける？");
  assert.equal(log.state.said[0].session, undefined);
  await kakari.kick();
  assert.equal(n, 1, "答えるまで読み直さない");
  log.add("kanswer", { say: 1, answer: "一つで" });
  await kakari.idle;
  kakari.stop();
  assert.equal(n, 2);
  assert.match(asked.at(-1), /（係の問い「分ける？」への人の答え：一つで）/);
  assert.deepEqual(sessions.sent, [[1, 1]]);
  assert.equal(log.state.said[0].kask, undefined);
});

test("ask と返したのに聞いていなければ、新しく起こすほうに倒す", async () => {
  const { log, sessions, kakari } = setup(() => ({ ok: true, json: { says: [{ id: 1, to: "ask" }] } }));
  log.add("say", { text: "料金調べて" });
  await kakari.kick();
  assert.deepEqual(sessions.sent, [[1, 1]]);
});

test("係の引数：読む道具と dyve の道具だけを許し、ほかは聞かずに断る。セッションの場所を読めるようにする", () => {
  const a = kakariArgs({ mcp: "http://127.0.0.1:1/mcp/k/kakari", dirs: ["/r1", "/r2", "/r1", null] });
  assert.equal(a[a.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(a[a.indexOf("--permission-mode") + 1], "dontAsk");
  assert.deepEqual(a.slice(a.indexOf("--allowedTools") + 1, a.indexOf("--allowedTools") + 6), ["Read", "Grep", "Glob", "mcp__dyve__session", "mcp__dyve__ask"]);
  assert.equal(JSON.parse(a[a.indexOf("--mcp-config") + 1]).mcpServers.dyve.url, "http://127.0.0.1:1/mcp/k/kakari");
  assert.deepEqual(a.filter((x, i) => a[i - 1] === "--add-dir"), ["/r1", "/r2"]);
  assert.ok(a.includes("--strict-mcp-config"));
  // 道具の口がまだなければ、dyve の道具は貸さない
  const b = kakariArgs({ tools: "" });
  assert.ok(!b.includes("--mcp-config") && !b.includes("--allowedTools"));
});

test("迷った（sure が false の）回だけ、上のモデルに聞き直す。読めなければ、はじめの答えを使う", async () => {
  let hardAsked = 0;
  const { log, kakari } = setup(
    (t) => ({ ok: true, json: { says: [{ id: Number(t.match(/^- (\d+)：/m)[1]), to: "A", sure: /迷う/.test(t) ? false : true }] } }),
    async (t) => { hardAsked++; return /読めない/.test(t) ? { ok: false, error: "x" } : { ok: true, json: { says: [{ id: Number(t.match(/^- (\d+)：/m)[1]), to: "B" }] } }; });
  log.add("open", { session: 1, name: "料金" });
  log.add("open", { session: 2, name: "請求" });
  log.add("say", { text: "これ" });
  await kakari.kick();
  assert.equal(hardAsked, 0);
  assert.equal(log.state.said[0].session, 1);
  log.add("say", { text: "迷うやつ" });
  await kakari.kick();
  assert.equal(hardAsked, 1);
  assert.equal(log.state.said[1].session, 2);
  log.add("say", { text: "迷う読めない" });
  await kakari.kick();
  assert.equal(hardAsked, 2);
  assert.equal(log.state.said[2].session, 1);
});

test("係には、セッションごとの近ごろの頼みと、扱っているもの、裏で動いている数も見せる", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  const s = log.add("say", { text: "料金表を直して" }).seq;
  log.add("route", { say: s, session: 1 });
  log.add("turn", { session: 1, says: [s] });
  log.add("step", { session: 1, what: "tool", text: "Edit /repo/src/price.js" });
  log.add("agents", { session: 1, live: ["調べもの"] });
  log.add("end", { session: 1, result: "直した" });
  const t = routePrompt(log.state, [{ id: 9, text: "次" }]);
  assert.match(t, /A「料金」実行中（裏で 1 件）/);
  assert.match(t, /近ごろの頼み：「料金表を直して」/);
  assert.match(t, /扱っているもの：price\.js/);
});

test("一つの届け先なら分けず、受け持ちも付けない", async () => {
  const { log, kakari } = setup(() => ({ ok: true, json: { says: [{ id: 1, to: "new", name: "料金" }, { id: 1, to: "new", name: "料金" }] } }));
  log.add("say", { text: "料金調べて" });
  await kakari.kick();
  assert.equal(log.state.said.length, 1);
  assert.equal(log.state.said[0].part, undefined);
});

test("係が読めなかったら、少し置いて自分で読み直す。同じ理由の失敗は記録を増やさない", async () => {
  let n = 0;
  const log = new Log(), sessions = fakeSessions(log);
  const kakari = new Kakari({ log, sessions, retry: { first: 5, max: 20 }, ask: async () => (++n < 3 ? { ok: false, error: "つながらない" } : { ok: true, json: { says: [{ id: 1, to: "new", name: "料金" }] } }) });
  const errors = [];
  log.on((r) => { if (r.kind === "route" && r.error) errors.push(r); });
  kakari.start();
  log.add("say", { text: "料金調べて" });
  for (let i = 0; i < 50 && !sessions.sent.length; i++) await new Promise((r) => setTimeout(r, 5));
  kakari.stop();
  assert.equal(n, 3);
  assert.deepEqual(sessions.sent, [[1, 1]]);
  assert.equal(log.state.said[0].error, null);
  assert.equal(errors.length, 1);
});

test("係が決めた届け先の記録に、係が返したままと、聞き直したかを添える", async () => {
  const ids = [];
  const first = () => ({ ok: true, json: { says: [{ id: ids[0], to: "A", sure: false }, { id: ids[1], to: "new", name: "料金" }, { id: ids[1], to: "new", name: "Slack" }] }, meta: { turns: 1, ms: 900 } });
  const again = async () => ({ ok: true, json: { says: [{ id: ids[0], to: "new", name: "チケット" }, { id: ids[1], to: "new", name: "料金" }, { id: ids[1], to: "new", name: "Slack" }] }, meta: { turns: 3, ms: 4000 } });
  const { log, kakari } = setup(first, again);
  const routes = [];
  log.on((r) => { if (r.kind === "route") routes.push(r); });
  log.add("open", { session: 1, name: "設計" });
  ids.push(log.add("say", { text: "https://example.com/browse/X-1 返信来た" }).seq);
  ids.push(log.add("say", { text: "料金調べて、あと Slack まとめて" }).seq);
  await kakari.kick();
  const of = (say) => routes.filter((r) => r.say === say);
  assert.deepEqual(of(ids[0])[0].by, { says: [{ id: ids[0], to: "new", name: "チケット" }], hard: true, turns: 3, ms: 4000 });
  // 分けたときは、元の発言の route にだけ添える
  assert.equal(of(ids[1])[0].by.says.length, 2);
  assert.equal(routes.filter((r) => r.by).length, 2);
  // 人が付け替えた route には付かない
  log.add("route", { say: ids[0], session: 1 });
  assert.equal(routes.at(-1).by, undefined);
});

test("影：覗いて直送した発言も係に読ませ、答えを記録に残すだけで届け先は変えない", async () => {
  const log = new Log(), sessions = fakeSessions(log), asked = [];
  const kakari = new Kakari({ log, sessions, shadow: true, ask: async (t) => { asked.push(t); const id = Number(t.match(/^- (\d+)（/m)[1]); return { ok: true, json: { says: [{ id, to: "new", name: "振り返り" }] }, meta: { turns: 1, ms: 800 } }; } });
  const shadows = [];
  log.on((r) => { if (r.kind === "shadow") shadows.push(r); });
  log.add("open", { session: 1, name: "朝会" });
  kakari.start();
  const a = log.add("say", { text: "振り返りは別のペインでやろうか", peek: 1, to: 1 }).seq;
  // 質問への答え（覗いていない直送）は読まない
  log.add("say", { text: "質問への答え", to: 1 });
  await kakari.shadowing;
  assert.equal(asked.length, 1);
  assert.match(asked[0], /（A を覗いていた）：振り返りは別のペインで/);
  assert.deepEqual(shadows.map((r) => [r.say, r.by]), [[a, { says: [{ id: a, to: "new", name: "振り返り" }], turns: 1, ms: 800 }]]);
  assert.equal(log.state.said.find((p) => p.id === a).session, 1);
  assert.equal(log.state.sessions.length, 1);
  assert.deepEqual(sessions.sent, []);
  kakari.stop();
});

test("影：先にほかの発言があっても読み、読めない発言が混じっても止まらない", async () => {
  const log = new Log(), sessions = fakeSessions(log), asked = [];
  const kakari = new Kakari({ log, sessions, shadow: true, ask: async (t) => { asked.push(t); return { ok: true, json: { says: [] } }; } });
  log.add("open", { session: 1, name: "朝会" });
  log.add("say", { text: "朝会して", to: 1 });
  kakari.start();
  const a = log.add("say", { text: "それでいい", peek: 1, to: 1 }).seq;
  await kakari.shadowing;
  // 見つからない発言だけなら、一度も待たずに読み終える。そのあとも次の発言を読む
  await kakari.watch(999);
  assert.equal(kakari.shadowing, null);
  const c = log.add("say", { text: "あと一つ", peek: 1, to: 1 }).seq;
  await kakari.shadowing;
  assert.equal(asked.length, 2);
  assert.match(asked[0], /：それでいい/);
  assert.match(asked[1], /：あと一つ/);
  assert.deepEqual(log.state.said.filter((p) => p.id === a || p.id === c).map((p) => p.session), [1, 1]);
  kakari.stop();
});

test("影は既定では読まない", async () => {
  const { log, kakari, asked } = setup(() => ({ ok: true, json: { says: [] } }));
  log.add("open", { session: 1, name: "朝会" });
  kakari.start();
  log.add("say", { text: "いいよ", peek: 1, to: 1 });
  await kakari.kick();
  assert.equal(asked.length, 0);
  kakari.stop();
});

test("場所：場所が二つ以上なら係に一覧を見せ、係が選んだ場所で起こす。知らない場所や書かなければ既定で", async () => {
  const { log, kakari, asked } = setup((t) => {
    const ids = [...t.split("新しい発言：")[1].matchAll(/^- (\d+)：/gm)].map((m) => Number(m[1]));
    return { ok: true, json: { says: ids.map((id, i) => ({ id, to: "new", name: `n${id}`, ...(i === 0 ? { room: "/nope" } : { room: "web" }) })) } };
  });
  log.add("room", { path: "/w/web" });
  log.add("room", { path: "/w/api" });
  log.add("say", { text: "何か" });
  log.add("say", { text: "web のボタン直して" });
  await kakari.kick();
  assert.match(asked[0], /場所（一つめが既定）：\n- api：\/w\/api\n- web：\/w\/web/);
  assert.deepEqual(log.state.sessions.map((x) => x.room), ["/w/api", "/w/web"]);
  assert.equal(roomOf(log.state, "/w/web/"), "/w/web");
  assert.equal(roomOf(log.state, ""), null);
});

test("場所が一つなら、場所の一覧を見せない", () => {
  const log = new Log();
  log.add("room", { path: "/w/web" });
  log.add("say", { text: "a" });
  assert.doesNotMatch(routePrompt(log.state, log.state.said), /場所/);
});

test("覗いていても係に回す発言：新しく起こす頼みと、係への呼びかけ", () => {
  for (const t of ["新規で料金調べて", "新規：API の仕様", "新しくセッション起こして見積もり", "係、いまどうなってる？", "係は何してる", "係"]) assert.ok(toKakari(t), t);
  for (const t of ["それで新規の分も", "A は新規で", "係数を調べて", "いまどうなってる？"]) assert.ok(!toKakari(t), t);
});

test("係が答えを書いてみて、受け持つセッションがあると返したら、人の発言をそこへ回す", async () => {
  const log = new Log(), sessions = fakeSessions(log), moved = [];
  sessions.move = (say, to) => { log.add("route", { say, session: to }); moved.push([say, to]); return true; };
  const kakari = new Kakari({ log, sessions, ask: async () => ({ ok: true, json: { says: [{ id: 3, to: "self" }] } }),
    answer: async () => ({ ok: true, json: { answer: "A「dyve振り返り」に回した（dyve の要望を記録している）", to: "a" } }) });
  log.add("open", { session: 1, name: "dyve振り返り" });
  log.add("say", { text: "要望を記録して", to: 1 });
  kakari.start();
  const id = log.add("say", { text: "dyve、カードの名前を直せるようにしてほしい" }).seq;
  await kakari.kick();
  await Promise.all(kakari.replying);
  assert.deepEqual(moved, [[id, 1]]);
  const s = log.state.said.find((p) => p.id === id);
  assert.equal(s.session, 1);
  assert.equal(s.self, undefined);
  assert.match(log.state.chat.at(-1).text, /A「dyve振り返り」に回した/);
  kakari.stop();
});

test("係が答える（self）：どこにも届けず、上のモデルに答えを書かせてチャットに返す", async () => {
  const log = new Log(), sessions = fakeSessions(log), boards = [];
  const kakari = new Kakari({ log, sessions, ask: async () => ({ ok: true, json: { says: [{ id: 3, to: "self" }] } }),
    answer: async (t) => { boards.push(t); return { ok: true, json: { answer: "- A：人の番。質問に答える" } }; } });
  log.add("open", { session: 1, name: "料金" });
  log.add("say", { text: "料金調べて", to: 1 });
  kakari.start();
  const id = log.add("say", { text: "いまどうなってる？" }).seq;
  await kakari.kick();
  const s = log.state.said.find((p) => p.id === id);
  assert.equal(s.session, null);
  assert.equal(s.self, true);
  assert.deepEqual(sessions.sent, []);
  await Promise.all(kakari.replying);
  assert.equal(boards.length, 1);
  assert.match(boards[0], /^- A「料金」まだ動いていない/m);
  assert.match(boards[0], /人の問い：\nいまどうなってる？$/);
  assert.equal(s.reply, "- A：人の番。質問に答える");
  assert.deepEqual(log.state.chat.at(-1), { kakari: id, text: "- A：人の番。質問に答える" });
  // 続けて聞いたときの係には、前に係が答えたと見える
  log.add("say", { text: "じゃあ次は？" });
  assert.match(routePrompt(log.state, [log.state.said.at(-1)]), new RegExp(`- ${id}（係が答えた）：いまどうなってる`));
  kakari.stop();
});

test("係が答えられなければ、そうとチャットに返す。答える手がなければ、どこにも届けないのと同じ", async () => {
  const { log, kakari } = setup(() => ({ ok: true, json: { says: [{ id: 1, to: "self" }] } }));
  kakari.start();
  log.add("say", { text: "係、まとめて" });
  await kakari.kick();
  assert.equal(log.state.said[0].session, null);
  assert.equal(log.state.said[0].self, undefined);
  assert.equal(log.state.chat.length, 1);
  kakari.stop();

  const log2 = new Log(), k2 = new Kakari({ log: log2, sessions: fakeSessions(log2), ask: async () => ({ ok: true, json: { says: [{ id: 1, to: "self" }] } }), answer: async () => ({ ok: false, error: "180 秒で返らなかった" }) });
  k2.start();
  log2.add("say", { text: "係、まとめて" });
  await k2.kick();
  await Promise.all(k2.replying);
  assert.deepEqual(log2.state.chat.at(-1), { kakari: 1, text: "180 秒で返らなかった", error: true });
  assert.equal(log2.state.said[0].replyError, "180 秒で返らなかった");
  k2.stop();
});

test("人が付け替えたら、係が答える印は外れる", async () => {
  const log = new Log();
  log.add("open", { session: 1, name: "料金" });
  log.add("say", { text: "いまどうなってる？" });
  log.add("route", { say: 2, session: null, self: true });
  assert.equal(log.state.said[0].self, true);
  log.add("route", { say: 2, session: 1 });
  assert.equal(log.state.said[0].self, undefined);
});

test("係が答えるときのボード：状態・計画・聞いていること・最後の答えの頭と、近ごろの発言", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "リリース" });
  log.add("say", { text: "検証に出して", to: 1 });
  log.add("turn", { session: 1, says: [2] });
  log.add("plan", { session: 1, items: [{ text: "検証に出す", status: "done" }, { text: "パイプラインを待つ", status: "wait", note: "#123" }, { text: "画面を確かめる", status: "plan", who: "human" }] });
  log.add("asks", { session: 1, questions: [{ title: "出す先", options: [{ label: "検証" }, { label: "本番" }] }] });
  log.add("end", { session: 1, result: "出しました。\n\n次はパイプラインです\n三行目\n四行目\n五行目" });
  const at = Date.parse(log.state.sessions[0].endedAt);
  const p = log.add("say", { text: "何待ちだっけ", peek: 1 });
  const t = boardPrompt(log.state, log.state.said.find((s) => s.id === p.seq), at + 5 * 60000);
  assert.match(t, /^- A「リリース」人の番（答え終えて人を待っている）・5 分前から$/m);
  assert.match(t, /計画［済み］検証に出す/);
  assert.match(t, /計画［待っている］パイプラインを待つ（#123）/);
  assert.match(t, /計画［人がやる・これから］画面を確かめる/);
  assert.match(t, /人に聞いている：出す先/);
  assert.match(t, /    四行目/);
  assert.doesNotMatch(t, /五行目/);
  assert.match(t, /- 5 分前（→ A）：検証に出して/);
  assert.match(t, /人の問い（A を覗いていた）：\n何待ちだっけ$/);
});

test("係が答えるときは、dyve の道具は読むものだけ", () => {
  const args = kakariArgs({ mcp: "http://x", dyve: ANSWER_DYVE_TOOLS });
  const allow = args.slice(args.indexOf("--allowedTools") + 1);
  assert.ok(allow.includes("mcp__dyve__session"));
  assert.ok(!allow.includes("mcp__dyve__ask"));
});

test("係の材料：分けて届けた先を全部並べ、その発言で起きたセッションは「新しい」と書く。係の問いと人の答えも下に出す", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "提案" });
  log.add("say", { text: "案を出して", to: 1 });
  const p = log.add("say", { text: "B の提案を全部起こして" }).seq;
  log.add("kask", { say: p, title: "いくつに分ける？", options: [{ label: "二つ" }] });
  log.add("kanswer", { say: p, answer: "提案どおり全部" });
  log.add("open", { session: 2, name: "検証" });
  log.add("open", { session: 3, name: "権限" });
  log.add("route", { say: p, session: 2, part: "検証" });
  const c = log.add("say", { text: "B の提案を全部起こして", of: p }).seq;
  log.add("route", { say: c, session: 3, part: "権限" });
  // 既にあるセッションにも同じ文を届けた（一斉の伝言）
  const q = log.add("say", { text: "区切りで止めて" }).seq;
  log.add("route", { say: q, session: 1 });
  const c2 = log.add("say", { text: "区切りで止めて", of: q }).seq;
  log.add("route", { say: c2, session: 2 });
  const ask = log.add("say", { text: "一つ落としてない？" }).seq;
  const b = boardPrompt(log.state, log.state.said.find((s) => s.id === ask));
  assert.match(b, /（→ 新しい B「検証」・新しい C「権限」）：B の提案を全部起こして/);
  assert.match(b, /係の問い「いくつに分ける？」への人の答え：提案どおり全部/);
  assert.match(b, /（→ A・B）：区切りで止めて/);
  const r = routePrompt(log.state, [log.state.said.find((s) => s.id === ask)]);
  assert.match(r, new RegExp(`- ${p}（→ 新しい B「検証」・新しい C「権限」）`));
  assert.doesNotMatch(r, new RegExp(`- ${c}（`));
});

test("振り分けの材料：人がやる項目はどのセッションにも、名指ししたセッションには計画の全部と最後の答えの全文を付ける", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "提案" });
  log.add("open", { session: 2, name: "料金" });
  for (const s of [1, 2]) {
    log.add("say", { text: "始めて", to: s });
    log.add("plan", { session: s, items: [{ text: `仕事${s}-1`, status: "done" }, { text: `人の仕事${s}`, status: "plan", who: "human" }] });
    log.add("end", { session: s, result: `${"長い".repeat(60)}\n二行目${s}\n三行目${s}\n四行目${s}\n五行目${s}` });
  }
  const p = log.add("say", { text: "A の提案を全部進めて" }).seq;
  const t = routePrompt(log.state, [log.state.said.find((s) => s.id === p)]);
  assert.match(t, /計画［人がやる・これから］人の仕事1/);
  assert.match(t, /計画［人がやる・これから］人の仕事2/);
  assert.match(t, /計画［済み］仕事1-1/);
  assert.doesNotMatch(t, /仕事2-1/);
  assert.match(t, /最後の答え（全文）：[\s\S]*五行目1/);
  assert.doesNotMatch(t, /五行目2/);
});

test("セッションからの伝言は、係の材料で人の発言と見分けられる", () => {
  const log = new Log();
  log.add("open", { session: 1, name: "調べもの" });
  log.add("open", { session: 2, name: "直し" });
  log.add("say", { text: "前日に起きた", to: 2, by: 1 });
  const p = log.add("say", { text: "いまどうなってる？" });
  const t = boardPrompt(log.state, log.state.said.find((s) => s.id === p.seq));
  assert.match(t, /（A からの伝言）前日に起きた/);
});
