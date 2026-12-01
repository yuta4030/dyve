import { test } from "node:test";
import assert from "node:assert/strict";
import { Log } from "../src/log.js";
import { Kakari, quick, routePrompt, kakariArgs, roomOf } from "../src/kakari.js";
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
