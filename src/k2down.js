// 決断ルール（k2down）：人が決めたことを 1 行のルールに溜め、セッションが聞かずに決められることを増やす
//   dyve が記録するもの（意味の判定は要らない、起きたことだけ）
//     セッションが ask で聞いた → k2down escalate（ルールで決まらず人に聞いた。決断 ID は質問の id）
//     人が答えを押した          → k2down decide --outcome none（人が決めた。新しいルールの候補になる）
//   セッションに渡すもの：使い方（prompts/k2down.md）と、いまのルール（k2down list --scope <場所>。rules.json が変わったときだけ読み直す）
//   場所（room）ごとにルールを分ける：k2down の範囲（scope）に場所の名前を使う。セッションには、その場所の範囲のルールと、
//   範囲のない（どこでも通じる）ルールを渡す。提案に範囲を付けるかは、セッションが決める
//   ルールで決めた（apply）・言い直された（reject）・ルールにする提案（propose）は、意味がわかるセッションが自分で記録する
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

// 記録の頼み（escalate・decide）を順に流す。順が入れ替わると、聞く前に決めたことになるため
const execRun = (cmd, dir) => (args) => new Promise((resolve, reject) => {
  execFile(cmd, ["--dir", dir, ...args], { timeout: 30000 }, (e, out, err) => (e ? reject(new Error(oneLine(err) || e.message)) : resolve(out)));
});

// 場所の範囲の名前：フォルダの名前（空白は - に）。同じ名前のフォルダは、同じルールを使う
export const scopeOf = (room) => (room ? path.basename(path.resolve(room)).replace(/\s+/g, "-") : "") || null;

export class K2down {
  // dir：ルールを置く場所。cmd：k2down のコマンド。run：記録を頼む（テストで差し替える）。warn：記録できなかったとき
  constructor({ log, dir, cmd = "k2down", run = null, list = null, warn = (m) => process.stderr.write(`注意：${m}\n`) }) {
    Object.assign(this, { log, dir, cmd, warn });
    this.run = run ?? execRun(cmd, dir);
    this.list = list ?? ((scope) => execFileSync(cmd, ["--dir", dir, "list", ...(scope ? ["--scope", scope] : [])], { encoding: "utf8", timeout: 10000 }));
    this.queue = Promise.resolve();
    this.cache = new Map(); // 範囲 -> { key, text }
  }

  start() {
    this.off = this.log.on((r) => this.see(r));
    return this;
  }

  stop() {
    this.off?.();
  }

  // 記録の頼みを順に流す。済むのを待つときは、返す約束を待つ
  push(args) {
    this.queue = this.queue.then(() => this.run(args)).catch((e) => this.warn(`k2down に記録できなかった：${e.message}`));
    return this.queue;
  }

  see(r) {
    if (r.kind !== "asks") return;
    // セッションが聞いた：問いごとに、ルールで決まらず人に聞いたと記録する（人が一部に答えて残した問いは、もう記録してある）
    if (r.by === "session") {
      for (const q of r.questions) {
        if (!q.id) continue;
        this.push(["escalate", "--decision", q.id, "--problem", oneLine([q.title, q.why].filter(Boolean).join("：")), "--reason", "no_match"]);
      }
    }
    // 人が答えを押した：人が決めたと記録する（ルールは予測していないので none。問いは escalate に書いてある）
    for (const a of r.answers ?? []) {
      if (!a.id) continue;
      this.push(["decide", "--decision", a.id, "--actual", oneLine(a.answer, 500), "--outcome", "none"]);
    }
  }

  // その場所のいまのルール（k2down list のまま。その場所の範囲と、範囲のないもの）。rules.json が変わったときだけ読み直す。読めなければ前のまま
  rules(room = null) {
    const scope = scopeOf(room), cache = this.cache.get(scope) ?? { key: null, text: "" };
    let key;
    try {
      const st = fs.statSync(path.join(this.dir, "rules.json"));
      key = `${st.mtimeMs}:${st.size}`;
    } catch {
      key = "none";
    }
    if (key === cache.key) return cache.text;
    if (key === "none") {
      this.cache.set(scope, { key, text: "" });
      return "";
    }
    try {
      this.cache.set(scope, { key, text: String(this.list(scope)).trim() });
    } catch (e) {
      this.warn(`k2down のルールが読めなかった：${oneLine(e.stderr || e.message)}`);
    }
    return this.cache.get(scope)?.text ?? "";
  }

  // セッションへの指示：使い方（room はそのセッションが起きる場所）
  prompt(room = null) {
    const cmd = /\s/.test(this.cmd) ? JSON.stringify(this.cmd) : this.cmd;
    const dir = JSON.stringify(this.dir);
    return fs.readFileSync(PROMPT, "utf8").trim().replaceAll("{k2down}", `${cmd} --dir ${dir}`).replaceAll("{scope}", scopeOf(room) ?? "");
  }
}

// いまのルールの節（ルールがなければ、ないと書く）
export const rulesPart = (text) => `### いまのルール\n${text || "（まだない）"}`;
