// 決断ルール（k2down）：人が決めたことを 1 行のルールに溜め、セッションが聞かずに決められることを増やす
//   dyve が記録するもの（意味の判定は要らない、起きたことだけ）
//     セッションが ask で聞いた → k2down escalate（ルールで決まらず人に聞いた。決断 ID は質問の id）
//     人が答えを押した          → k2down decide --outcome none（人が決めた。新しいルールの候補になる）
//   セッションに渡すもの：使い方（prompts/k2down.md）と、いまのルール（k2down list。rules.json が変わったときだけ読み直す）
//   ルールで決めた（apply）・言い直された（reject）・ルールにする提案（propose）は、意味がわかるセッションが自分で記録する
//     決断 ID は dyve-s<セッション>-<番号>（k2down の report から、どのセッションの話かをたどれるように）
//     dyve は、セッションが打ったそのコマンドを拾って記録（k2）にも残す（振り返りで、どのルールがどれだけ使われたかを見るため）
// どこのルールを使うか（場所ごと）
//   1. 場所の root に k2down の rules.json があれば、その場所の store（k2down を場所で打ったときと同じ。範囲は付けない）
//   2. なければ、--k2down で渡した共有の store。範囲（scope）に場所のフォルダの名前を使い、その範囲と範囲のないルールを渡す
//   3. どちらもなければ、その場所では使わない
// k2down は別の道具（Python）。dyve は CLI を呼ぶだけで、依存には入れない。呼べなければ何もしない
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROMPT = fileURLToPath(new URL("../prompts/k2down.md", import.meta.url));
const oneLine = (s, n = 200) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// 呼べるか。呼べなければ、そのわけ（呼べれば null）
export function k2downMissing(cmd) {
  const r = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 10000 });
  if (r.error || r.status !== 0) return `k2down が呼べない（${cmd}）。決断ルールは使わない`;
  return null;
}

// 場所の範囲の名前：フォルダの名前（空白は - に）。同じ名前のフォルダは、同じルールを使う
export const scopeOf = (room) => (room ? path.basename(path.resolve(room)).replace(/\s+/g, "-") : "") || null;

// rules.json の変わり目（なければ null）
const stamp = (dir) => {
  try {
    const st = fs.statSync(path.join(dir, "rules.json"));
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : null;
  } catch {
    return null;
  }
};

// k2down の rules.json か（rules.json という名前のほかのものを、k2down のものとみなさないように）
const isRules = (file) => {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isInteger(j?.version) && (Array.isArray(j.rules) || (j.version === 1 && j.root && typeof j.root === "object"));
  } catch {
    return false;
  }
};

const execRun = (cmd) => (dir, args) => new Promise((resolve, reject) => {
  execFile(cmd, ["--dir", dir, ...args], { timeout: 30000 }, (e, out, err) => (e ? reject(new Error(oneLine(err) || e.message)) : resolve(out)));
});
const execList = (cmd) => (dir, scope, json = false) => execFileSync(cmd, ["--dir", dir, "list", ...(scope ? ["--scope", scope] : []), ...(json ? ["--json"] : [])], { encoding: "utf8", timeout: 10000 });

// 決断 ID の頭：dyve-s<セッション>-（セッションが番号を足す。人に聞いた問いの dyve-<記録の番号>-<並び> とは別）
export const decisionOf = (session) => `dyve-s${session}-`;

const RULE_ID = /^R(-[0-9a-z]{5}|\d{3,})$/;
const ACTS = new Set(["apply", "reject", "propose"]);
// シェルの一行を、ざっと語に分ける（引用符はほどく）
const words = (line) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

// セッションが打ったコマンドから、k2down への記録（apply・reject・propose）を拾う。なければ null
// { act, rules, decision }。cmd：dyve が呼ぶ k2down のコマンド（その名前でも拾う）
export function k2Of(command, cmd = "k2down") {
  if (typeof command !== "string" || !command.includes("k2down") && !(cmd && command.includes(path.basename(cmd)))) return null;
  const names = new Set(["k2down", cmd ? path.basename(cmd) : null].filter(Boolean));
  for (const part of command.split(/\n|;|&&|\|\||\|/)) {
    const w = words(part);
    const at = w.findIndex((t) => names.has(path.basename(t)));
    if (at < 0) continue;
    const rest = w.slice(at + 1);
    const i = rest.findIndex((t) => ACTS.has(t));
    if (i < 0) continue;
    const args = rest.slice(i + 1);
    let decision = null;
    const rules = [];
    for (let j = 0; j < args.length; j++) {
      const t = args[j];
      if (t === "--decision") { decision = args[++j] ?? null; continue; }
      if (t.startsWith("--decision=")) { decision = t.slice(11); continue; }
      // 値をとるほかのオプションは、値ごと飛ばす
      if (/^--(problem|reason|scope|source|dir|predicted|actual|outcome)$/.test(t)) { j++; continue; }
      if (RULE_ID.test(t)) rules.push(t);
    }
    return { act: rest[i], rules: [...new Set(rules)], ...(decision ? { decision } : {}) };
  }
  return null;
}

// propose の答えから、提案の ID を取る（なければ null）
export const k2Proposal = (out) => String(out ?? "").match(/\bP-[0-9a-z]{5}\b/)?.[0] ?? null;

export class K2down {
  // dir：共有の store（--k2down。なければ場所の root のものだけ使う）。room：セッションの場所がわからないときの場所
  // cmd：k2down のコマンド。run・list：CLI を呼ぶ（テストで差し替える）。warn：記録できなかったとき
  constructor({ log, dir = null, room = null, cmd = "k2down", run = null, list = null, warn = (m) => process.stderr.write(`注意：${m}\n`) }) {
    Object.assign(this, { log, dir, room, cmd, warn });
    this.run = run ?? execRun(cmd);
    this.list = list ?? execList(cmd);
    this.queue = Promise.resolve();
    this.rooted = new Map(); // 場所 -> { key, ok }（root の rules.json が k2down のものか）
    this.cache = new Map(); // store と範囲 -> { key, text }
  }

  start() {
    this.off = this.log.on((r) => this.see(r));
    return this;
  }

  stop() {
    this.off?.();
  }

  // その場所で使う store：{ dir, scope }（scope は共有の store のときだけ）。使わないなら null
  storeOf(room) {
    room = room ? path.resolve(room) : null;
    if (room) {
      const key = stamp(room);
      let seen = this.rooted.get(room);
      if (!seen || seen.key !== key) this.rooted.set(room, (seen = { key, ok: key !== null && isRules(path.join(room, "rules.json")) }));
      if (seen.ok) return { dir: room, scope: null };
    }
    return this.dir ? { dir: this.dir, scope: scopeOf(room) } : null;
  }

  // セッションの場所の store
  storeOfSession(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    return x ? this.storeOf(x.room ?? this.room) : null;
  }

  // 記録の頼みを順に流す（順が入れ替わると、聞く前に決めたことになるため）。済むのを待つときは、返す約束を待つ
  push(dir, args) {
    this.queue = this.queue.then(() => this.run(dir, args)).catch((e) => this.warn(`k2down に記録できなかった：${e.message}`));
    return this.queue;
  }

  see(r) {
    if (r.kind !== "asks") return;
    const store = this.storeOfSession(r.session);
    if (!store) return;
    // セッションが聞いた：問いごとに、ルールで決まらず人に聞いたと記録する（人が一部に答えて残した問いは、もう記録してある）
    if (r.by === "session") {
      for (const q of r.questions) {
        if (!q.id) continue;
        this.push(store.dir, ["escalate", "--decision", q.id, "--problem", oneLine([q.title, q.why].filter(Boolean).join("：")), "--reason", "no_match"]);
      }
    }
    // 人が答えを押した：人が決めたと記録する（ルールは予測していないので none。問いは escalate に書いてある）
    for (const a of r.answers ?? []) {
      if (!a.id) continue;
      this.push(store.dir, ["decide", "--decision", a.id, "--actual", oneLine(a.answer, 500), "--outcome", "none"]);
    }
  }

  // その場所のいまのルール（k2down list のまま）。rules.json が変わったときだけ読み直す。読めなければ前のまま。使わない場所は null
  rules(room = null) {
    const store = this.storeOf(room);
    if (!store) return null;
    const id = `${store.dir}\n${store.scope ?? ""}`, key = stamp(store.dir), cache = this.cache.get(id);
    if (cache && cache.key === key) return cache.text;
    if (key === null) {
      this.cache.set(id, { key, text: "" });
      return "";
    }
    try {
      this.cache.set(id, { key, text: String(this.list(store.dir, store.scope)).trim() });
    } catch (e) {
      this.warn(`k2down のルールが読めなかった：${oneLine(e.stderr || e.message)}`);
    }
    return this.cache.get(id)?.text ?? "";
  }

  // その場所のいまのルールを、一つずつ（{ id, rule, scopes }）。役の面で並べるため。使わない場所は null、読めなければ error
  ruleList(room = null) {
    const store = this.storeOf(room);
    if (!store) return null;
    if (stamp(store.dir) === null) return { ...store, rules: [] };
    try {
      const j = JSON.parse(String(this.list(store.dir, store.scope, true)));
      return { ...store, rules: (j.rules ?? []).map((r) => ({ id: String(r.id), rule: String(r.rule ?? ""), ...(r.scopes?.length ? { scopes: r.scopes.map(String) } : {}) })) };
    } catch (e) {
      return { ...store, rules: [], error: oneLine(e.stderr || e.message) };
    }
  }

  // セッションへの指示：使い方（room はそのセッションが起きる場所、session は決断 ID に使う）。範囲を使わない store なら、範囲の行は外す。使わない場所は null
  prompt(room = null, session = 0) {
    const store = this.storeOf(room);
    if (!store) return null;
    const cmd = /\s/.test(this.cmd) ? JSON.stringify(this.cmd) : this.cmd;
    return fs.readFileSync(PROMPT, "utf8").trim().split("\n")
      .filter((l) => store.scope || !l.includes("{scope}"))
      .join("\n")
      .replaceAll("{k2down}", `${cmd} --dir ${JSON.stringify(store.dir)}`)
      .replaceAll("{scope}", store.scope ?? "")
      .replaceAll("{decision}", decisionOf(session));
  }
}

// いまのルールの節（ルールがなければ、ないと書く）
export const rulesPart = (text) => `### いまのルール\n${text || "（まだない）"}`;
