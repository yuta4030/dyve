// 係：発言を読んで、どのセッションに届けるかだけを決める。それ以外はしない
// 「A は〜」のように記号で始まる発言は、係に聞かずにそのまま届ける。ほかは Claude Code（道具なし・速いモデル）に聞く
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { shown } from "./state.js";
import { withUser } from "./user.js";

const PROMPT = fileURLToPath(new URL("../prompts/係.md", import.meta.url));
const TIMEOUT = 60 * 1000;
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
          id: { type: "integer" }, to: { type: "string" }, name: { type: "string" }, text: { type: "string" },
          // 「それ」が指すもの：前の発言の id と、答えを指しているセッションの記号
          ref: { type: "array", items: { type: "integer" } }, from: { type: "string" },
        },
        required: ["id", "to"],
      },
    },
  },
  required: ["says"],
};

// 記号で始まる発言なら、そのセッション（なければ null）
export function quick(text, sessions) {
  const m = text.normalize("NFKC").match(/^([A-Z]{1,2})(?=[\s、,。:：はにへのもってで]|$)/);
  return m ? sessions.find((x) => x.sym === m[1]) ?? null : null;
}

// 係に渡す一通
export function routePrompt(state, batch) {
  const symOf = (id) => state.sessions.find((x) => x.id === id)?.sym ?? "?";
  const first = (x) => state.said.find((p) => p.session === x.id)?.text ?? "";
  // 取り消した発言は見せない（取り消す前の届け先を後押ししてしまうため）
  const before = state.said.filter((p) => p.id > state.since && p.id < batch[0].id && p.session !== undefined && !p.canceled).slice(-CONTEXT);
  const live = shown(state);
  return [
    "いまのセッション：",
    ...(live.length
      ? live.map((x) => `- ${x.sym}「${x.name}」${STATUS[x.status]}。最初の頼み：${clip(oneLine(first(x)), 80)}。最後：${clip(oneLine(x.last), 80)}`)
      : ["（なし）"]),
    ...(before.length ? ["", "直前の発言：", ...before.map((p) => `- ${p.id}（${p.session == null ? "届けていない" : `→ ${symOf(p.session)}`}）：${clip(oneLine(p.text), 120)}`)] : []),
    "",
    `清書：${state.settings?.fair ? "する" : "しない"}`,
    "",
    "新しい発言：",
    ...batch.map((p) => `- ${p.id}${p.peek != null ? `（${symOf(p.peek)} を覗いていた）` : ""}：${p.text}`),
  ].join("\n");
}

// 本物の聞き方：道具を持たない Claude Code を一回ごとに起こし、決まった形の JSON で受ける
// prompt：指示のファイル。schema：返す形。key：返したものに必ずある項目。返すもの：Promise<{ ok, json?, error? }>
// user：利用者の書き足し（用語.md と <name>.md）を置くフォルダ。呼ぶたびに読み直す
export function claudeAsk({ cmd = "claude", model = "haiku", cwd, timeout = TIMEOUT, prompt = PROMPT, schema = SCHEMA, key = "says", user = null, name = "係" }) {
  const base = fs.readFileSync(prompt, "utf8").trim();
  const argsOf = () => [
    "-p", "--output-format", "json",
    "--tools", "", "--system-prompt", withUser(base, user, name),
    "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence",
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
      resolve(json?.[key] != null ? { ok: true, json } : { ok: false, error: "決まった形で返らなかった" });
    });
  });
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
  // retry：読めなかったときに読み直す間（ミリ秒の最初と上限）
  constructor({ log, sessions, ask, retry = RETRY }) {
    Object.assign(this, { log, sessions, ask, retry });
    this.busy = false;
    this.again = false;
    this.wait = 0; // いまの読み直すまでの間（読めたら 0 に戻す）
    this.timer = null;
  }

  start() {
    this.off = this.log.on((r) => { if (r.kind === "say") this.kick(); });
    this.kick(); // 立て直す前に届け先が決まらなかった発言
    return this;
  }

  stop() {
    this.off?.();
    clearTimeout(this.timer);
    this.timer = null;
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
    const batch = state.said.filter((p) => p.session === undefined && !p.canceled);
    if (!batch.length) return;
    const ask = [];
    for (const p of batch) {
      const x = quick(p.text, shown(state));
      if (x) this.deliver(p.id, x.id);
      else ask.push(p);
    }
    if (!ask.length) return;
    const r = await this.ask(routePrompt(state, ask));
    if (!r.ok) {
      // 同じ理由で読めないあいだは、記録を増やさない
      for (const p of ask) if (p.session === undefined && !p.canceled && p.error !== r.error) this.log.add("route", { say: p.id, error: r.error });
      this.later();
      return;
    }
    this.wait = 0;
    const made = new Map(); // 同じ回の新しいセッション（名前 -> 番号）
    for (const p of ask) {
      // 聞いているあいだに人が届け先を決めたり、取り消したりしたものは触らない
      if (p.session !== undefined || p.canceled) continue;
      const ds = r.json.says.filter((s) => s.id === p.id);
      if (!ds.length) ds.push({ to: "new" });
      // 清書は、清書する設定のときだけ受け取る（分けたときも文は一つ）
      const fairOf = (d) => (state.settings?.fair && typeof d.text === "string" && d.text.trim() ? d.text.trim() : null);
      const fair = ds.map(fairOf).find(Boolean) ?? null;
      if (ds.every((d) => String(d.to ?? "new").trim() === "none")) { this.log.add("route", { say: p.id, session: null, fair }); continue; }
      // 届け先ごとに一つ。none と、同じ先へのものは一つにまとめる
      const targets = [];
      for (const d of ds) {
        const t = String(d.to ?? "new").trim();
        if (t === "none") continue;
        const x = shown(state).find((y) => y.sym === t);
        // 知らない記号や形の崩れは、新しく起こすほうに倒す（落とさない）
        const name = clip(oneLine(d.name) || oneLine(fair ?? p.text), 20);
        if (!x && !made.has(name)) made.set(name, this.sessions.open(name));
        const target = x ? x.id : made.get(name);
        if (!targets.some((u) => u.target === target)) targets.push({ target, d, part: oneLine(d.name) ? clip(oneLine(d.name), 20) : x?.name ?? name });
      }
      const split = targets.length > 1;
      // 二つめからは写しの発言を作る（届け先・取り消し・巻き戻しを、届け先ごとに持てるように）
      // 届けた先がほかの受け持ちを知れるように、先に全部の届け先を書いてから渡す
      const sent = targets.map(({ target, d, part }, i) => {
        const say = i === 0 ? p.id : this.log.add("say", { text: p.text, peek: p.peek, of: p.id, ...(p.images ? { images: p.images } : {}) }).seq;
        this.log.add("route", { say, session: target, fair, ...pointed(this.log.state, p, d, target), ...(split ? { part } : {}) });
        return [target, say];
      });
      for (const [target, say] of sent) this.sessions.send(target, say);
    }
  }

  deliver(say, session, fair = null, about = {}) {
    this.log.add("route", { say, session, fair, ...about });
    this.sessions.send(session, say);
  }
}
