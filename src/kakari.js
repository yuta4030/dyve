// 係：発言を読んで、どのセッションに届けるかを決める。仕事そのものはしない
// dyve の様子についての問い（いまどうなっている・次に何をする・どこへ頼めばいい）だけは、どこにも届けず係が答える（self）。
// 答えは裏で上のモデル（answer）に書かせ、チャットに返す（振り分けを待たせないため）
// 「A は〜」のように記号で始まる発言は、係に聞かずにそのまま届ける。ほかは Claude Code（速いモデル）に聞く
// 係は読む道具（Read・Grep・Glob と、dyve の session）と、人に聞く道具（dyve の ask）を持つ。書く・動かす道具は持たない
// 係が迷ったと言った回だけ、上のモデル（hard）に聞き直す
// 影：覗いているあいだに直に届けた発言も、裏で係に読ませ、答えを記録（shadow）に残すだけ。届け先は変えない（直送と係の判断を比べるため）
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { shown, CALL } from "./state.js";
import { tempName } from "./sessions.js";
import { withUser } from "./user.js";

const PROMPT = fileURLToPath(new URL("../prompts/係.md", import.meta.url));
export const ANSWER_PROMPT = fileURLToPath(new URL("../prompts/係の答え.md", import.meta.url));
// 道具を使うと時間がかかるので、長めに待つ
const TIMEOUT = 120 * 1000;
// 係に持たせる道具（読むだけ）と、dyve が貸す道具
export const KAKARI_TOOLS = "Read,Grep,Glob";
const DYVE_TOOLS = ["mcp__dyve__session", "mcp__dyve__ask"];
// 係が答えるときは、読むだけ（人に聞く ask は持たせない）
export const ANSWER_DYVE_TOOLS = ["mcp__dyve__session"];
// 係に見せる直前の発言の数
const CONTEXT = 6;
// 係が読めなかったとき、読み直すまでの間（読めないあいだは倍にしていき、上限で止める）
const RETRY = { first: 15 * 1000, max: 5 * 60 * 1000 };

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const STATUS = { idle: "まだ", run: "実行中", wait: "待ち", done: "終了", fail: "失敗", stop: "止めた" };

export const SCHEMA = {
  type: "object",
  properties: {
    says: {
      type: "array",
      items: {
        type: "object",
        properties: {
          // to：記号・new・none・self（dyve の様子についての問いに係が答える）。dyve の ask で人に聞いたら ask
          id: { type: "integer" }, to: { type: "string" }, name: { type: "string" }, text: { type: "string" },
          // 「それ」が指すもの：前の発言の id と、答えを指しているセッションの記号
          ref: { type: "array", items: { type: "integer" } }, from: { type: "string" },
          // 届け先に自信がないとき false（上のモデルに聞き直す）
          sure: { type: "boolean" },
          // new で起こす場所（場所の一覧のパスか名前。なければ既定の場所）
          room: { type: "string" },
        },
        required: ["id", "to"],
      },
    },
  },
  required: ["says"],
};

// 係が答えるときの形
// to：答えを書いてみて、ほかのセッションの受け持ちだとわかったら、その記号（人の発言をそこへ回す）
export const ANSWER_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" }, to: { type: "string" } },
  required: ["answer"],
};

// 記号で始まる発言なら、そのセッション（なければ null）
export function quick(text, sessions) {
  const m = text.normalize("NFKC").match(/^([A-Z]{1,2})(?=[\s、,。:：はにへのもってで]|$)/);
  return m ? sessions.find((x) => x.sym === m[1]) ?? null : null;
}

// 覗いていても係に回す発言：新しく起こす頼み（「新規で」「新しく」）と、係への呼びかけ（「係、」。人が付けた呼び名でも）
export function toKakari(text, name = CALL) {
  const t = String(text ?? "").normalize("NFKC").trim();
  if (/^(?:新規|新しく)/.test(t)) return true;
  return [...new Set([CALL, name].filter(Boolean))].some((n) => t.startsWith(n) && (t.length === n.length || /^[\s、,:：はにへ]/.test(t.slice(n.length))));
}

// 係への指示の「係」を、人が付けた呼び名にする（「関係」は変えない）
export const callIn = (text, name = CALL) => (name && name !== CALL ? String(text).replace(/(?<!関)係/g, name) : String(text));

// ボードが扱う場所（既定を先に）
export function places(state) {
  return [...new Set([state.room, ...(state.rooms ?? []), ...shown(state).map((x) => x.room)].filter(Boolean))];
}

const baseOf = (p) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

// 係が返した場所を、扱う場所の一つに決める（パスか、ほかと重ならない名前。わからなければ null で既定に）
export function roomOf(state, room) {
  const r = oneLine(room).replace(/[\\/]+$/, "");
  if (!r) return null;
  const all = places(state);
  const hit = all.find((p) => p === r || p.replace(/[\\/]+$/, "") === r);
  if (hit) return hit;
  const named = all.filter((p) => baseOf(p) === baseOf(r));
  return named.length === 1 ? named[0] : null;
}

// 発言の届け先を全部（分けて届けた写しも）。その発言のあとに起きたセッションには「新しい」と付ける（その発言で起こしたもの）
function destOf(state, q) {
  const all = [q, ...state.said.filter((c) => c.of === q.id && !c.canceled)].filter((c) => c.session != null);
  return all.map((c) => {
    const x = state.sessions.find((y) => y.id === c.session);
    if (!x) return "?";
    const born = x.opened > q.id && state.said.find((p) => p.session === x.id)?.id === c.id;
    return born ? `新しい ${x.sym}「${x.name}」` : x.sym;
  }).join("・");
}
// 発言の届け先の札：係が答えた・届けていない・係が聞いている・→ 届け先
function whereOf(state, q, me) {
  if (q.self) return `${me}が答えた`;
  if (q.kask) return `${me}が人に聞いている`;
  const d = destOf(state, q);
  return d ? `→ ${d}` : "届けていない";
}
// 発言の文。セッションからの伝言（relay）には送り手を添える
const sayText = (state, q) => (q.by != null ? `（${state.sessions.find((x) => x.id === q.by)?.sym ?? "?"} からの伝言）` : "") + q.text;
// 係の問いと人の答え（その発言の下に出す）
const answerLine = (q, me) => (q.answer ? `  （${me}の問い「${q.answer.title}」への人の答え：${q.answer.answer || "おまかせ"}）` : q.kask ? `  （${me}の問い「${q.kask.title}」に人の答えを待っている）` : null);

const MARK = { plan: "これから", doing: "やっている", wait: "待っている", done: "済み" };
const planLine = (it) => `計画［${it.who === "human" ? "人がやる・" : ""}${MARK[it.status] ?? it.status}］${clip(oneLine(it.text), 80)}${it.note ? `（${clip(oneLine(it.note), 100)}）` : ""}`;
// 発言が名指ししているセッション（記号か名前）。覗いていたものも
const LAST_MAX = 3000;
export function namedIn(state, batch) {
  const ids = new Set();
  for (const p of batch) {
    if (p.peek != null) ids.add(p.peek);
    const t = `${p.text ?? ""} ${p.answer?.answer ?? ""}`.normalize("NFKC");
    for (const x of shown(state)) {
      if (new RegExp(`(?<![A-Za-z])${x.sym}(?![A-Za-z])`).test(t) || (x.name?.length >= 2 && t.includes(x.name))) ids.add(x.id);
    }
  }
  return ids;
}

// 係に渡す一通
export function routePrompt(state, batch) {
  const me = state.call ?? CALL;
  const symOf = (id) => state.sessions.find((x) => x.id === id)?.sym ?? "?";
  const first = (x) => state.said.find((p) => p.session === x.id)?.text ?? "";
  // 取り消した発言は見せない（取り消す前の届け先を後押ししてしまうため）。分けて届けた写しは元の発言の届け先に並べる
  const before = state.said.filter((p) => p.id > state.since && p.id < batch[0].id && p.of == null && (p.session !== undefined || p.kask) && !p.canceled).slice(-CONTEXT);
  const live = shown(state);
  // 直近のやり取り（人の発言を 2 つまで）と、扱っているもの（書いたファイル・見たページ）。似た話題のセッションを見分けるため
  const recent = (x) => x.flow.filter((f) => f.who === "human").slice(-2).map((f) => `「${clip(oneLine(f.text), 60)}」`).join("");
  const touched = (x) => (x.info ?? []).slice(-4).map((i) => clip(i.ref.split("/").filter(Boolean).at(-1) ?? i.ref, 40)).join("、");
  const status = (x) => (x.agents?.length && x.status !== "run" ? `${STATUS.run}（裏で ${x.agents.length} 件）` : STATUS[x.status]);
  // 場所が二つ以上あるときだけ、場所の一覧と、セッションごとの場所を見せる
  const all = places(state);
  const many = all.length > 1;
  const at = (x) => (many && x.room ? `場所：${baseOf(x.room)}。` : "");
  // 人がやる項目（済んでいないもの）はどのセッションにも付ける。「その提案を進めて」が指すのはたいていここ
  // 名指し・覗いているセッションには、計画の全部と最後の答えの全文を付ける
  const focus = namedIn(state, batch);
  const extra = (x) => {
    if (focus.has(x.id)) {
      const last = x.last?.trim() ? clip(x.last.trim(), LAST_MAX) : "";
      return [
        ...(x.plan ?? []).map((it) => `  - ${planLine(it)}`),
        ...(last ? ["  - 最後の答え（全文）：", ...last.split("\n").filter((l) => l.trim()).map((l) => `    ${l.trim()}`)] : []),
      ];
    }
    return (x.plan ?? []).filter((it) => it.who === "human" && it.status !== "done").map((it) => `  - ${planLine(it)}`);
  };
  const line = (x) => `- ${x.sym}「${x.name}」${status(x)}。${at(x)}最初の頼み：${clip(oneLine(first(x)), 80)}。${recent(x) ? `近ごろの頼み：${recent(x)}。` : ""}${touched(x) ? `扱っているもの：${touched(x)}。` : ""}${focus.has(x.id) ? "" : `最後：${clip(oneLine(x.last), 80)}`}`;
  return [
    ...(many ? ["場所（一つめが既定）：", ...all.map((p) => `- ${baseOf(p)}：${p}`), ""] : []),
    "いまのセッション：",
    ...(live.length ? live.flatMap((x) => [line(x), ...extra(x)]) : ["（なし）"]),
    ...(before.length ? ["", "直前の発言：", ...before.flatMap((p) => [`- ${p.id}（${whereOf(state, p, me)}）：${clip(oneLine(sayText(state, p)), 120)}`, ...[answerLine(p, me)].filter(Boolean)])] : []),
    "",
    `清書：${state.settings?.fair ? "する" : "しない"}`,
    "",
    "新しい発言：",
    ...batch.map((p) => `- ${p.id}${p.peek != null ? `（${symOf(p.peek)} を覗いていた）` : ""}：${p.text}${p.answer ? `\n${answerLine(p, me)}` : ""}`),
  ].join("\n");
}

// 係が答えるときに渡す一通：ボードの様子（セッションごとの状態・計画・聞いていること・最後の答え）と、近ごろの発言と、問い
const TURN = { idle: "まだ動いていない", run: "実行中", wait: "人の番（答え終えて人を待っている）", done: "終了", fail: "失敗", stop: "人が止めた" };
const RECENT = 10;
export function boardPrompt(state, p, now = Date.now()) {
  const me = state.call ?? CALL;
  const live = shown(state);
  const many = places(state).length > 1;
  const symOf = (id) => state.sessions.find((x) => x.id === id)?.sym ?? "?";
  const ago = (at) => {
    const m = Math.max(0, Math.round((now - Date.parse(at)) / 60000));
    return m < 1 ? "いま" : m < 60 ? `${m} 分前` : `${Math.floor(m / 60)} 時間 ${m % 60} 分前`;
  };
  const card = (x) => [
    `- ${x.sym}「${x.name}」${TURN[x.status] ?? x.status}${x.agents?.length ? `（裏で ${x.agents.length} 件動いている）` : ""}${x.status !== "run" && x.endedAt ? `・${ago(x.endedAt)}から` : ""}${many && x.room ? `・場所：${baseOf(x.room)}` : ""}`,
    ...(x.plan ?? []).map((it) => `  - ${planLine(it)}`),
    ...(x.asks?.questions?.length ? [`  - 人に聞いている：${x.asks.questions.map((q) => clip(oneLine(q.title), 30)).join("・")}`] : []),
    ...(x.last?.trim() ? ["  - 最後の答え：", ...x.last.trim().split("\n").filter((l) => l.trim()).slice(0, 4).map((l) => `    ${clip(l.trim(), 120)}`)] : []),
  ];
  // 分けて届けた写しは、元の発言の届け先に並べる
  const recent = state.said.filter((q) => q.id > state.since && q.id < p.id && q.of == null && !q.canceled && (q.session !== undefined || q.kask)).slice(-RECENT);
  return [
    "いまのセッション：",
    ...(live.length ? live.flatMap(card) : ["（なし）"]),
    ...(recent.length ? ["", "近ごろの人の発言：", ...recent.flatMap((q) => [
      `- ${ago(q.at)}（${whereOf(state, q, me)}）：${clip(oneLine(sayText(state, q)), 120)}`,
      ...[answerLine(q, me)].filter(Boolean),
      ...(q.reply ? [`  ${me}の答え：${clip(oneLine(q.reply), 200)}`] : []),
    ])] : []),
    "",
    `人の問い${p.peek != null ? `（${symOf(p.peek)} を覗いていた）` : ""}：`,
    p.text,
  ].join("\n");
}

// 本物の聞き方：道具を持たない Claude Code を一回ごとに起こし、決まった形の JSON で受ける
// prompt：指示のファイル。schema：返す形。key：返したものに必ずある項目。返すもの：Promise<{ ok, json?, error? }>
// user：利用者の書き足し（用語.md と <呼び名>.md。なければ 係.md）を置くフォルダ。呼ぶたびに読み直す
// call()：いまの呼び名（人が設定で変える）。指示の「係」をこれにする
// tools：係に持たせる組み込みの道具（Claude Code の --tools の形）。読むものだけにする
// mcp()：dyve が係に貸す道具の口の URL（サーバーが待ちはじめてから決まる。なければ貸さない）
// dirs()：係が読んでよい場所（セッションが起きる場所）。係は空のフォルダで起き、ここを --add-dir で足す
// 許しは聞かない（dontAsk）。持たせた道具と dyve の道具だけを許し、ほかは断られる
// dyve：dyve が貸す道具のうち許すもの
// own：係でない者（計画のエージェントなど）の名前。指示の「係」は読み替えず、利用者の書き足しは <own>.md を読む
export function claudeAsk({ cmd = "claude", model = "haiku", cwd, timeout = TIMEOUT, prompt = PROMPT, schema = SCHEMA, key = "says", user = null, call = () => CALL, tools = KAKARI_TOOLS, dyve = DYVE_TOOLS, mcp = () => null, dirs = () => [], own = null }) {
  const base = fs.readFileSync(prompt, "utf8").trim();
  const argsOf = () => [
    ...kakariArgs({ tools, dyve, mcp: mcp(), dirs: dirs() }),
    "--system-prompt", own ? withUser(base, user, own) : withUser(callAs(base, call()), user, call(), CALL),
    "--json-schema", JSON.stringify(schema),
    ...(model ? ["--model", model] : []),
  ];
  return (text) => new Promise((resolve) => {
    const args = argsOf();
    let out = "", err = "", child;
    try {
      child = nodeSpawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    const timer = setTimeout(() => { child.kill("SIGTERM"); resolve({ ok: false, error: `${timeout / 1000} 秒で返らなかった` }); }, timeout);
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    child.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (err = (err + c).slice(-2000)));
    child.stdin.on("error", () => {});
    child.stdin.end(text);
    child.on("close", (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out); } catch {}
      if (!j) return resolve({ ok: false, error: clip(oneLine(err.trim().split("\n").at(-1) || `終了コード ${code}`), 200) });
      if (j.is_error) return resolve({ ok: false, error: clip(oneLine(j.result || j.subtype), 200) });
      const json = j.structured_output ?? (() => { try { return JSON.parse(j.result); } catch { return null; } })();
      // turns・ms：道具を使ったか・かかった時間（記録に残して、あとで判断を追えるように）
      const meta = { ...(Number.isFinite(j.num_turns) ? { turns: j.num_turns } : {}), ...(Number.isFinite(j.duration_ms) ? { ms: j.duration_ms } : {}) };
      resolve(json?.[key] != null ? { ok: true, json, meta } : { ok: false, error: "決まった形で返らなかった" });
    });
  });
}

// 呼び名を変えていれば、指示の「係」を呼び名にし、前の名前でも呼ばれることを書き添える
function callAs(base, name) {
  return name && name !== CALL ? `${callIn(base, name)}\n\n人はあなたを、前の名前の「${CALL}」で呼ぶこともあります。` : base;
}

// 係の道具と許しの引数
export function kakariArgs({ tools = KAKARI_TOOLS, dyve = DYVE_TOOLS, mcp = null, dirs = [] } = {}) {
  const allow = [...(tools ? tools.split(",").map((t) => t.trim()).filter(Boolean) : []), ...(mcp ? dyve : [])];
  return [
    "-p", "--output-format", "json",
    "--tools", tools,
    ...(mcp ? ["--mcp-config", JSON.stringify({ mcpServers: { dyve: { type: "http", url: mcp } } })] : []),
    "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
    "--permission-mode", "dontAsk",
    ...(allow.length ? ["--allowedTools", ...allow] : []),
    ...[...new Set(dirs.filter(Boolean))].flatMap((d) => ["--add-dir", d]),
  ];
}

// 発言の「それ」が指すもの。係は番号と記号だけを返し、中身は dyve が記録から取る（言い換えさせない）
//   ref：前の発言（取り消したもの・同じ先へ届いたものは除く）。from と quote：指しているセッションと、そのときの最後の答え
export function pointed(state, p, d, target) {
  const ref = [...new Set(Array.isArray(d.ref) ? d.ref : [])]
    .map((id) => state.said.find((q) => q.id === id))
    .filter((q) => q && q.id < p.id && !q.canceled && q.session !== target)
    .map((q) => q.id);
  const x = typeof d.from === "string" ? shown(state).find((y) => y.sym === d.from.trim()) : null;
  const quote = x && x.id !== target && x.last?.trim() ? x.last.trim() : null;
  return { ...(ref.length ? { ref } : {}), ...(quote ? { from: x.id, quote } : {}) };
}

export class Kakari {
  // ask(text) -> Promise<{ ok, json, error }>
  // hard：係が迷った（sure が false の）回だけ聞き直す、上のモデル（ask と同じ形。なければ聞き直さない）
  // retry：読めなかったときに読み直す間（ミリ秒の最初と上限）
  // shadow：直送した発言も裏で係に読ませて記録に残すか
  // answer：dyve の様子についての問いに答える（ask と同じ形で、返すのは { answer }。なければ答えずにどこにも届けない）
  constructor({ log, sessions, ask, hard = null, answer = null, retry = RETRY, shadow = false }) {
    Object.assign(this, { log, sessions, ask, hard, answer, retry, shadow });
    this.replying = new Set(); // 係が答えを書いているもの
    this.shadows = []; // 影で読む発言の順番待ち（一つずつ読む）
    this.shadowing = null;
    this.busy = false;
    this.again = false;
    this.wait = 0; // いまの読み直すまでの間（読めたら 0 に戻す）
    this.timer = null;
  }

  start() {
    // 新しい発言と、係の問いに人が答えたとき
    this.off = this.log.on((r) => {
      if (r.kind === "say" || r.kind === "kanswer") this.kick();
      // 覗いている先へ直に届けた発言（選択肢や質問への答えは除く）
      if (this.shadow && r.kind === "say" && r.peek != null && r.to === r.peek) this.watch(r.seq);
    });
    this.kick(); // 立て直す前に届け先が決まらなかった発言
    return this;
  }

  stop() {
    this.off?.();
    clearTimeout(this.timer);
    this.timer = null;
  }

  // 影：直送した発言を一つずつ係に読ませ、係が返したままを記録に残す。届け先には触らない
  watch(say) {
    this.shadows.push(say);
    return this.drain();
  }

  // 片付けは読み終えてから（一度も待たずに終わったときも、shadowing が残らないように）。終えるまでに積まれたものがあれば続けて読む
  drain() {
    this.shadowing ??= (async () => {
      while (this.shadows.length && this.off) {
        const id = this.shadows.shift();
        const p = this.log.state.said.find((q) => q.id === id);
        if (!p || p.canceled) continue;
        // 係から見えるのは、ふつうに係を通したときと同じもの（覗いていた印も付く）
        const r = await this.ask(routePrompt(this.log.state, [p]));
        if (!this.off) break;
        this.log.add("shadow", r.ok ? { say: p.id, by: { says: r.json.says.filter((s) => s.id === p.id), ...r.meta } } : { say: p.id, error: r.error });
      }
    })().finally(() => {
      this.shadowing = null;
      if (this.shadows.length && this.off) this.drain();
    });
    return this.shadowing;
  }

  // 係が答える：ボードの様子を渡して答えを書かせ、チャットに返す（kreply）。振り分けは待たせない
  reply(say) {
    const job = (async () => {
      const p = this.log.state.said.find((q) => q.id === say);
      if (!p || !this.answer) return;
      const r = await this.answer(boardPrompt(this.log.state, p));
      if (!this.off || this.log.state.said.find((q) => q.id === say)?.canceled) return;
      const text = r.ok ? String(r.json.answer ?? "").trim() : "";
      // 受け持つセッションがあると答えたら、人の発言をそこへ回す（人が送り直さずに済むように）
      const sym = r.ok ? String(r.json.to ?? "").normalize("NFKC").trim().toUpperCase() : "";
      const to = sym ? shown(this.log.state).find((x) => x.sym === sym) : null;
      if (to) {
        this.log.add("kreply", { say, text: text || `${to.sym}「${to.name}」に回した` });
        this.sessions.move(say, to.id);
        return;
      }
      this.log.add("kreply", text ? { say, text } : { say, error: r.ok ? "答えが空だった" : r.error });
    })();
    this.replying.add(job);
    job.finally(() => this.replying.delete(job));
    return job;
  }

  // 読めなかった発言を、少し置いてから読み直す（ネットワークが戻ったら、人が話さなくても届くように）
  later() {
    if (this.timer || !this.off) return;
    this.wait = Math.min(this.wait ? this.wait * 2 : this.retry.first, this.retry.max);
    this.timer = setTimeout(() => { this.timer = null; this.kick(); }, this.wait);
    this.timer.unref?.();
  }

  kick() {
    if (this.busy) { this.again = true; return this.idle; }
    this.busy = true;
    this.idle = (async () => {
      do {
        this.again = false;
        await this.read();
      } while (this.again);
      this.busy = false;
    })();
    return this.idle;
  }

  async read() {
    const state = this.log.state;
    // 係が人に聞いているものは、人が答えるまで読まない
    const batch = state.said.filter((p) => p.session === undefined && !p.canceled && !p.kask);
    if (!batch.length) return;
    const ask = [];
    for (const p of batch) {
      const x = quick(p.text, shown(state));
      if (x) this.deliver(p.id, x.id);
      else ask.push(p);
    }
    if (!ask.length) return;
    const text = routePrompt(state, ask);
    let r = await this.ask(text), hard = false;
    // 迷った発言があれば、上のモデルに聞き直す（読めなければ、はじめの答えを使う）
    if (r.ok && this.hard && r.json.says.some((d) => d.sure === false)) {
      const again = await this.hard(text);
      if (again.ok) { r = again; hard = true; }
    }
    if (!r.ok) {
      // 同じ理由で読めないあいだは、記録を増やさない
      for (const p of ask) if (p.session === undefined && !p.canceled && p.error !== r.error) this.log.add("route", { say: p.id, error: r.error });
      this.later();
      return;
    }
    this.wait = 0;
    const made = new Map(); // 同じ回の新しいセッション（名前 -> 番号）
    for (const p of ask) {
      // 聞いているあいだに人が届け先を決めたり、取り消したりしたものは触らない。係が人に聞いたものは、答えを待つ
      if (p.session !== undefined || p.canceled || p.kask) continue;
      // ask と返したのに聞いていなければ、知らない届け先と同じく新しく起こすほうに倒す
      const ds = r.json.says.filter((s) => s.id === p.id && String(s.to ?? "").trim() !== "ask");
      // 係が返したまま（あとで、何を見てどう決めたかを追えるように記録に添える）
      const by = { says: r.json.says.filter((s) => s.id === p.id), ...(hard ? { hard } : {}), ...r.meta };
      if (!ds.length) ds.push({ to: "new" });
      // 清書は、清書する設定のときだけ受け取る（分けたときも文は一つ）
      const fair = ds.map((d) => (state.settings?.fair && typeof d.text === "string" && d.text.trim() ? d.text.trim() : null)).find(Boolean) ?? null;
      // 係が答える問い。答える手がなければ、どこにも届けないのと同じ
      const self = ds.some((d) => String(d.to ?? "").trim() === "self");
      const rest = ds.filter((d) => String(d.to ?? "").trim() !== "self");
      if (rest.every((d) => String(d.to ?? "new").trim() === "none")) {
        this.log.add("route", { say: p.id, session: null, fair, by, ...(self && this.answer ? { self: true } : {}) });
        if (self) this.reply(p.id);
        continue;
      }
      this.apply(p, rest, fair, made, by);
      if (self) this.reply(p.id);
    }
  }

  // 届け先の並び（係の答えの形）のとおりに届ける。made：同じ回の新しいセッション（名前 -> 番号）。by：係が返したまま（元の発言の route にだけ添える）
  apply(p, ds, fair, made = new Map(), by = null) {
    const state = this.log.state;
    // 届け先ごとに一つ。none と、同じ先へのものは一つにまとめる
    const targets = [];
    for (const d of ds) {
      const t = String(d.to ?? "new").trim();
      if (t === "none") continue;
      const x = shown(state).find((y) => y.sym === t);
      // 知らない記号や形の崩れは、新しく起こすほうに倒す（落とさない）。係が名前を付けなければ仮の名前にし、セッションに付け直してもらう
      const name = oneLine(d.name) ? clip(oneLine(d.name), 20) : tempName(fair ?? p.text);
      if (!x && !made.has(name)) made.set(name, this.sessions.open(name, !oneLine(d.name), roomOf(state, d.room)));
      const target = x ? x.id : made.get(name);
      if (!targets.some((u) => u.target === target)) targets.push({ target, d, part: oneLine(d.name) ? clip(oneLine(d.name), 20) : x?.name ?? name });
    }
    const split = targets.length > 1;
    // 二つめからは写しの発言を作る（届け先・取り消し・巻き戻しを、届け先ごとに持てるように）
    // 届けた先がほかの受け持ちを知れるように、先に全部の届け先を書いてから渡す
    const sent = targets.map(({ target, d, part }, i) => {
      const say = i === 0 ? p.id : this.log.add("say", { text: p.text, peek: p.peek, of: p.id, ...(p.images ? { images: p.images } : {}) }).seq;
      this.log.add("route", { say, session: target, fair, ...pointed(this.log.state, p, d, target), ...(split ? { part } : {}), ...(i === 0 && by ? { by } : {}) });
      return [target, say];
    });
    for (const [target, say] of sent) this.sessions.send(target, say);
  }

  deliver(say, session, fair = null, about = {}) {
    this.log.add("route", { say, session, fair, ...about });
    this.sessions.send(session, say);
  }
}
