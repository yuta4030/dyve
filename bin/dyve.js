#!/usr/bin/env node
// CLI：サーバーを立てる
import { parseArgs } from "node:util";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { Log } from "../src/log.js";
import { createServer } from "../src/server.js";
import { Sessions, claudeSpawn, claudeRestore, claudeMissing, claudeHas, MCP_WAIT } from "../src/sessions.js";
import { Outputs } from "../src/outputs.js";
import { Kakari, claudeAsk, places, KAKARI_TOOLS, ANSWER_PROMPT, ANSWER_SCHEMA, ANSWER_DYVE_TOOLS } from "../src/kakari.js";
import { K2down, k2downMissing } from "../src/k2down.js";
import { Planner, SCHEMA as PLANNER_SCHEMA, PROMPT as PLANNER_PROMPT } from "../src/planner.js";

const HOME = path.join(os.homedir(), ".dyve");
const USAGE = `使い方:
  dyve serve [オプション]   チャットと一覧の画面を立てる（127.0.0.1 だけで待つ）

オプション:
  --port N        待つポート（既定：4750。0 なら空いているもの）
  --data FILE     記録（既定：~/.dyve/record.jsonl）
  --room DIR      セッションが起きる場所。いくつでも並べられ、一つめが既定（既定：前の場所のまま。なければいまの場所）
  --model NAME    セッションのモデル（既定：Claude Code の既定）
  --effort LEVEL  セッションの考える深さ（low・medium・high・xhigh・max。既定：Claude Code の設定のまま）
  --kakari NAME   係のモデル（既定：haiku）
  --kakari-hard NAME  係が迷ったときだけ聞き直すモデル。dyve の様子についての問いに係が答えるときも使う（既定：sonnet。none で聞き直さず、答えは --kakari のモデルで書く）
  --kakari-tools LIST 係に持たせる読む道具（Claude Code の --tools の形。既定：Read,Grep,Glob。"" で持たせない）
  --kakari-shadow on|off  覗いて直に届けた発言も、裏で係に読ませて記録に残す（既定：on。届け先は変えない）
  --planner NAME  計画のエージェントのモデル（既定：sonnet。none で起こさず、やるだけになった順に流す）
  --slots N       同時に答えていられるセッションの数（既定：3）
  --claude CMD    Claude Code のコマンド（既定：claude）
  --k2down DIR    決断ルール（k2down）の共有の場所。root に k2down の rules.json がない場所で、場所の名前を範囲にして使う
                  （root に rules.json がある場所は、渡さなくてもそれを使う）
  --k2down-cmd CMD  k2down のコマンド（既定：k2down）
  -v, --version   入っている版を出す
  -h, --help      この使い方を出す`;

function die(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

let args;
try {
  args = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      port: { type: "string", default: "4750" },
      data: { type: "string", default: path.join(HOME, "record.jsonl") },
      room: { type: "string", multiple: true },
      model: { type: "string" },
      effort: { type: "string" },
      kakari: { type: "string", default: "haiku" },
      "kakari-hard": { type: "string", default: "sonnet" },
      "kakari-tools": { type: "string", default: KAKARI_TOOLS },
      "kakari-shadow": { type: "string", default: "on" },
      planner: { type: "string", default: "sonnet" },
      slots: { type: "string", default: "3" },
      claude: { type: "string", default: "claude" },
      k2down: { type: "string" },
      "k2down-cmd": { type: "string", default: "k2down" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
} catch (e) {
  die(`${e.message}\n${USAGE}`);
}
if (args.values.version) {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  process.stdout.write(`dyve ${pkg.version}\n`);
  process.exit(0);
}
if (args.values.help) {
  process.stdout.write(USAGE + "\n");
  process.exit(0);
}
const [cmd, ...extra] = args.positionals;
if (cmd !== "serve" || extra.length) die(USAGE);
const v = args.values;

const port = Number(v.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) die(`--port は 0〜65535 の整数\n${USAGE}`);
const slots = Number(v.slots);
if (!Number.isInteger(slots) || slots < 1) die(`--slots は 1 以上の整数\n${USAGE}`);
const file = path.resolve(v.data);
const rooms = [...new Set((v.room ?? []).map((p) => path.resolve(p)))];
for (const p of rooms) if (!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) die(`--room がディレクトリでない：${p}`);
const room = rooms[0] ?? process.cwd();

let log;
try {
  log = new Log(file);
} catch (e) {
  die(`記録が読めない：${e.message}`);
}
if (log.skipped) process.stderr.write(`注意：記録の ${log.skipped} 行が読めなかったので飛ばした（ファイルには残してある）\n`);
// パスで渡されたコマンドは、いまの場所から決めておく（係とセッションは別の場所で起きるため）
const claude = v.claude.includes("/") ? path.resolve(v.claude) : v.claude;
const missing = claudeMissing(claude);
if (missing) process.stderr.write(`注意：${missing}\n`);

// 扱う場所：--room を渡したら、それを足して一つめを既定に。渡さなければ前のまま（なければいまの場所）
for (const p of rooms.slice(1).reverse()) if (!log.state.rooms.includes(p)) log.add("room", { path: p });
if (rooms.length ? log.state.room !== room : log.state.room == null) log.add("room", { path: room });
const here = log.state.room;

// 止まる前に走っていたターンと裏で動いていたものを、セッションに伝えるために残す（待ちはじめてから、そのセッションを起こして伝える）
for (const x of log.state.sessions) if (x.status === "run" || x.agents?.length) log.add("cut", { session: x.id, turn: x.status === "run", lost: x.agents ?? [] });
// 止まる前に走っていたターンは、もう帰ってこない。そうとわかるように終わらせる（続きを頼めば同じ会話で動く）
for (const x of log.state.sessions) if (x.status === "run") log.add("end", { session: x.id, error: "dyve を立て直したので止まった。続きを頼めば再開する" });
// 裏で動いていたもの（サブエージェントなど）も、もう動いていない
for (const x of log.state.sessions) if (x.agents?.length) log.add("agents", { session: x.id, live: [] });

// 決断ルール（k2down）：場所の root に rules.json があればそれを、なければ --k2down の共有の場所を使う。k2down が呼べなければ使わない
const k2cmd = v["k2down-cmd"].includes("/") ? path.resolve(v["k2down-cmd"]) : v["k2down-cmd"];
const k2no = k2downMissing(k2cmd);
if (k2no && v.k2down) process.stderr.write(`注意：${k2no}\n`);
let k2down = null;
if (!k2no) {
  const dir = v.k2down ? path.resolve(v.k2down) : null;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  k2down = new K2down({ log, dir, room, cmd: k2cmd }).start();
}

// 利用者の書き足し（用語.md・係.md・セッション.md）は、記録と同じフォルダに置く
const place = path.dirname(file);
// セッションに貸す道具の口の鍵（起動ごと）。口の URL はサーバーが待ちはじめてから決まる
const mcpKey = crypto.randomBytes(16).toString("hex");
const sessions = new Sessions({ log, room, model: v.model ?? null, effort: v.effort ?? null, slots, spawn: claudeSpawn(claude), restore: claudeRestore(claude), user: place, images: path.join(place, "images"), k2down,
  // 道具の中身・考え・サブエージェントの文は outputs/ に置く。サブエージェントの文は、その口を持つ Claude Code のときだけ流してもらう
  outputs: new Outputs(path.join(place, "outputs")), subText: claudeHas(claude, "--forward-subagent-text"), mcpWait: MCP_WAIT });
// 係は読む道具と、dyve の session・ask だけを持つ。起きる場所は記録の隣の空のディレクトリ（リポジトリの CLAUDE.md などを読まないように）。
// セッションが起きる場所は --add-dir で読めるようにする
const kakariDir = path.join(path.dirname(file), "kakari");
fs.mkdirSync(kakariDir, { recursive: true });
let kakariMcp = null;
const askOf = (model) => claudeAsk({ cmd: claude, model, cwd: kakariDir, user: place, call: () => log.state.call, tools: v["kakari-tools"], mcp: () => kakariMcp,
  dirs: () => places(log.state) });
const hard = v["kakari-hard"] && v["kakari-hard"] !== "none" ? askOf(v["kakari-hard"]) : null;
// 係は、道具の口が決まってから（サーバーが待ちはじめてから）読みはじめる
// 係が dyve の様子についての問いに答えるときは、上のモデル（なければ係と同じモデル）に、読む道具だけを持たせて書かせる
const answer = claudeAsk({ cmd: claude, model: hard ? v["kakari-hard"] : v.kakari, cwd: kakariDir, user: place, call: () => log.state.call, tools: v["kakari-tools"], mcp: () => kakariMcp,
  dirs: () => places(log.state), prompt: ANSWER_PROMPT, schema: ANSWER_SCHEMA, key: "answer", dyve: ANSWER_DYVE_TOOLS, timeout: 180 * 1000 });
const kakari = new Kakari({ log, sessions, ask: askOf(v.kakari), hard, answer, shadow: v["kakari-shadow"] !== "off" });
// 計画のエージェント：係と同じく記録の隣の空のディレクトリで、読む道具だけを持って一回ごとに起こす（道具の口は貸さない）
const planner = v.planner && v.planner !== "none" ? new Planner({ log, sessions, slots,
  ask: claudeAsk({ cmd: claude, model: v.planner, cwd: kakariDir, user: place, own: "計画", tools: v["kakari-tools"], dirs: () => places(log.state), prompt: PLANNER_PROMPT, schema: PLANNER_SCHEMA, key: "order", timeout: 180 * 1000 }) }) : null;
const server = createServer({ log, sessions, room, mcpKey, runDir: path.join(place, "runs"), imageDir: path.join(place, "images"), k2down,
  // 役の面に出すもの：役ごとのモデルと、利用者の書き足しを置く場所
  roles: { user: place, kakari: { model: v.kakari, hard: hard ? v["kakari-hard"] : null, tools: v["kakari-tools"] }, session: { model: v.model ?? null, effort: v.effort ?? null }, planner: { model: planner ? v.planner : null } } });
server.on("error", (e) => die(e.code === "EADDRINUSE" ? `ポート ${port} はもう使われている` : e.message));
server.listen(port, "127.0.0.1", () => {
  sessions.mcpUrl = (id) => `http://127.0.0.1:${server.address().port}/mcp/${mcpKey}/${id}`;
  kakariMcp = `http://127.0.0.1:${server.address().port}/mcp/${mcpKey}/kakari`;
  kakari.start();
  planner?.start();
  // MCP のつながりは、起きているセッションに 1 分ごとに聞き直す（つながっていないものは、つなぎ直しも頼む）
  sessions.watchMcp();
  // 届け先は決まったのに、空きを待っていてまだ渡せていなかった発言は、いま渡す
  for (const s of log.state.said) {
    const x = s.session != null && log.state.sessions.find((y) => y.id === s.session);
    if (x && !s.canceled && !x.flow.some((f) => f.say === s.id)) sessions.send(x.id, s.id);
  }
  // 止まる前に動いていたセッションを起こして、dyve を立て直したと伝える（裏で待っていたものをやり直せるように）
  sessions.wakeCut();
  process.stdout.write(`チャット：http://127.0.0.1:${server.address().port}/\n記録：${file}（${log.state.seq} 件）\n${k2down?.dir ? `決断ルール：${k2down.dir}（root に rules.json がある場所はそれ）\n` : k2down ? "決断ルール：root に rules.json がある場所だけ\n" : ""}既定の場所：${here}${log.state.rooms.length > 1 ? `（ほかに ${log.state.rooms.length - 1} か所）` : ""}\n`);
});
const quit = () => {
  kakari.stop();
  planner?.stop();
  k2down?.stop();
  sessions.stopAll();
  server.closeAll();
  process.exit(0);
};
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
