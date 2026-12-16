// セッション：一つの仕事を受け持つ Claude Code の会話。セッションごとに Claude Code を起こしっぱなしにし（-p と stream-json の入出力）、
// 発言は届いたらすぐ流し込む。動いている途中に届いた発言も、Claude Code が道具の合間に読む（差し込み）。
// しばらく使わなければ閉じ、次に話しかけられたら --resume で同じ会話を起こし直す。同時に動いている（答えている途中の）セッションは slots まで
import { readImage } from "./images.js";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { cancelable, rewindable, shown, unwatched, showSyms } from "./state.js";
import { withUser, userPart } from "./user.js";
import { rulesPart, k2Of, k2Proposal } from "./k2down.js";
import { callIn } from "./kakari.js";
import { Outputs, diffOf, resultText, clipOut } from "./outputs.js";
import { lay, calibText, capOf, fits, stopText } from "./timeline.js";

// 門番が見直す記録の種類（スイッチ・見込み・人の出番の片づけ・計画・利用枠・ターンの終わり・設定）
const GATE_KINDS = new Set(["mode", "ready", "stage", "asks", "check", "plan", "quota", "end", "set", "lineup"]);
const PROMPT = fileURLToPath(new URL("../prompts/セッション.md", import.meta.url));
// 答え終えてから、この間だれも話しかけなければ閉じる（ミリ秒）
const IDLE = 10 * 60 * 1000;
// MCP のつながり：変わらなくても、これより経っていれば読んだ時刻を置き直す。
// MCP_RETRY ごとに起きているセッションを読み直し、つなぎ直しを自分から頼むのは、同じものにこの間に一度まで
const MCP_FRESH = 5 * 60 * 1000;
const MCP_RETRY = 60 * 1000;
// MCP の状態：つながっていても道具の一覧が空なら empty（認証の切れたプロキシなど、つながりはできても道具が読めない）。
// 道具の一覧は mcp_status の返事にだけある（init にはない）。一覧がない（古い Claude Code）ときはそのまま
export const mcpStatusOf = (m) => (m?.status === "connected" && Array.isArray(m.tools) && !m.tools.length ? "empty" : String(m?.status ?? ""));

// 起こしてすぐの発言は、MCP がつながり終える（pending を抜ける）まで待ってから流す。その上限と、読み直す間（ミリ秒）
// （つながる前に最初のターンが始まると、遅れてつながった MCP の道具がそのセッションの道具の一覧に入らない）
export const MCP_WAIT = 8000;
const MCP_POLL = 500;

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
// 人が畳もうとしたときに、セッションに頼む仕上げ
// 人が新しいセッションに引き継いで起こし直したい（文脈が大きくなった・区切りがいい）：引き継ぎを書いて open で起こし、done で畳む
export const HANDOFF_NOTE = "［dyve：人が、このパネルを新しいセッションに引き継いで起こし直したい（文脈が大きくなった・区切りがいいなど）。次の順でやる。1. 答えている途中のことは、区切りのいいところまで進めるか、やり残しにする。裏で回している見張りやサブエージェントは、止めてから引き継ぐ（新しいセッションで張り直せるように、何を待っていたかを書く）。2. 引き継ぎの頼み文を書く：この仕事の頼み（何を達成するか）・決めたことと理由・いまどこまで来たか・次にやること（plan の残り）・触っているファイルやブランチ・人に聞いて答えを待っていること・人の好みや言われた注意。新しいセッションはこの会話を読めないので、それだけで続きから進められるように書く。ただし調べた中身を写し直さず、ファイルや URL の場所で指す。3. dyve の open で、その頼み文と今と同じ名前の新しいセッションを一つ起こす。4. dyve の done を呼び、起こした記号を一言で答える（このパネルは畳まれる。話しかけなければ起きない）。いま止めると壊れる作業の途中など、引き継ぐべきでない理由があれば、open も done も呼ばずにその理由を一言で答える（パネルは開いたまま残る）］";

// 人がパネルを実施に移した：やるだけの頼み文（spec）と見込みを書いてもらう（見込みの参考は calib から添える）
export const prepNote = (calib) => `［dyve：人がこのパネルを「実施に移す」にした。実施は、あなたではなく、dyve がまっさらに起こす実施のセッションが、あなたの書く頼み文（spec）だけを持ってやる（この会話は読めない）。人がいなくても止まらずにやり切れる spec にする。次の順でやる。1. やり切るまでに人に決めてもらうこと・人にしかできないこと（鍵・ログイン・外に届くことの許し）を洗い出し、まとめて一度に ask で出す（人がやることは plan の人がやる項目にする。plan には「実施を待つ」項目を wait で置き、実施の前に人がやることはその前に、実施のあとに人がやること（マージ・リリースなど）はその後ろに並べる。前にある人の項目が済むまで、実施は流れない）。手元で確かめられることは聞かずに確かめる。2. spec を書く：目的・場所（ディレクトリ・ブランチ）・決まったことと理由・やる順・終わりの形（何ができたら終わりか。その場所の CLAUDE.md・スキルが決めている終わりの手順（PR のレビュー・記録など）があれば、それも終わりの形に入れる）・やってよい外に届くこと（push など、人が許したものだけ）・触らないもの。実施のセッションがそれだけ読んで始められるように、調べた中身は写さずファイルや URL の場所で指す。3. dyve の ready で、spec と見込み（かかる時間とトークン）と、先に済んでいてほしいほかのセッションを知らせる（見込みの参考：${calib}）。4. 実施は自分で始めない（dyve が順番と利用枠を見て、実施のセッションを起こす）。準備できたことを一言で答えて終える。実施のセッションから問いが届いたら、dyve の reply で答える］`;
// 実施のセッションに渡す spec の頭：人がいないものとしてやり切ってもらう
export const execNote = (panel) => `［dyve：あなたは実施のセッション。パネル ${panel.sym}「${panel.name}」の頼み文（spec）を、人がいないものとしてやり切る。人はこの頼み文を書いたパネルのセッションと相談済みで、いまはいない。決めずに済むことはおすすめで進め、決めたことと理由は plan の note に書く。あなたのカードは人の画面になく、plan の人がやる項目と ▶ も人には見えない。人にやってもらう手順は plan に置かず、ask でパネル ${panel.sym} に頼む（パネルが自分の項目として人に頼む）。予定になかった問いは dyve の ask で出す（人ではなくパネル ${panel.sym} に届き、答えは次の発言で届く。答えを待たずに進められることは進めておく）。外に届くこと・取り消せないことは、spec で許されていなければやらず、やり残しとして書く。やり切ったら dyve の done を呼んで終える（surprise に、spec で見込んでいなかったことを一行ずつ書く。なければ空）。外のものを待つなら見張りを裏で回して wait にする。spec は次のとおり］`;
export const FINISH_NOTE = "［dyve：人がこのパネルを閉じようとしている（一覧で畳む）。閉じる前に仕上げる：計画に残っているあなたの項目・書きかけのファイル・裏で回している見張りやサブエージェントがあれば片付け、plan を今に合わせる。外に届くこと（push・投稿・デプロイ・送る）は頼まれていなければやらず、やり残しとして答えに書く。仕上げて閉じてよければ dyve の done を呼び、何を片付けたかを一言で答える（パネルは畳まれ、また話しかければ続きから動く）。閉じるべきでない理由（外のものを待っている・人に決めてもらうことがある・頼まれたことが終わっていない）があれば、done を呼ばずにその理由を一言で答える（パネルは開いたまま残る）］";
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// 発言から仮の名前を付ける（セッションが dyve の name で付け直すまで）。URL はホストだけにする
export function tempName(text) {
  return clip(oneLine(text).replace(/https?:\/\/([^/\s]+)\S*/g, "$1").trim() || "頼まれたこと", 20);
}

// 起こすときの引数。発言は標準入力に stream-json で一通ずつ流す
// 道具は絞らない。人に聞かずに進め、危ない操作だけを Claude Code の判定（auto）が止める
// mcp：dyve が貸す道具の口の URL（あれば --mcp-config で足し、その道具だけは聞かずに使えるようにする）
// resumeAt：巻き戻したとき、その答えまでで会話を切り、枝分かれさせて続ける
// effort：考える深さ（渡さなければ Claude Code の設定のまま）
// subText：サブエージェントの文と考えも流してもらう（その口を持つ Claude Code のときだけ）
export function claudeArgs({ prompt, resume = null, resumeAt = null, model = null, effort = null, mcp = null, subText = false }) {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    // 渡した発言を ID 付きで返してもらう（ファイルをその時点に戻すときの目印）
    "--replay-user-messages",
    ...(subText ? ["--forward-subagent-text"] : []),
    ...(resume ? ["--resume", resume] : []),
    ...(resume && resumeAt ? ["--resume-session-at", resumeAt, "--fork-session"] : []),
    "--append-system-prompt", prompt,
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    "--permission-mode", "auto",
    ...(mcp ? ["--mcp-config", JSON.stringify({ mcpServers: { dyve: { type: "http", url: mcp } } }), "--allowedTools", "mcp__dyve__ask", "mcp__dyve__plan", "mcp__dyve__done", "mcp__dyve__name", "mcp__dyve__relay", "mcp__dyve__pass", "mcp__dyve__quiet", "mcp__dyve__open", "mcp__dyve__ready", "mcp__dyve__unready", "mcp__dyve__reply"] : []),
  ];
}

// 本物の起こし方：job { args, cwd } と、出来事（stream-json の一行ずつ）を受ける emit
// 返すもの：{ done: Promise<{ code, stderr }>, write(content)（発言を一通流す。文か、文と画像の並び）, control(id, request)（制御の頼みを一通流す。MCP をつなぎ直すなど）, end()（閉じる）, kill() }
export function claudeSpawn(cmd = "claude") {
  return (job, emit) => {
    let child = null;
    const done = new Promise((resolve) => {
      let buf = "", tail = "";
      const lines = (flush) => {
        let i;
        while ((i = buf.indexOf("\n")) >= 0 || (flush && buf)) {
          const line = i >= 0 ? buf.slice(0, i) : buf;
          buf = i >= 0 ? buf.slice(i + 1) : "";
          try {
            emit(JSON.parse(line));
          } catch {}
        }
      };
      try {
        child = nodeSpawn(cmd, job.args, { cwd: job.cwd, env: CHECKPOINT, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        return resolve({ code: -1, stderr: e.message });
      }
      child.on("error", (e) => resolve({ code: -1, stderr: e.message }));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { buf += c; lines(false); });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => { tail = (tail + c).slice(-2000); });
      child.on("close", (code) => { lines(true); resolve({ code, stderr: tail }); });
      child.stdin.on("error", () => {});
    });
    return {
      done,
      write: (content) => child?.stdin.writable && child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n"),
      control: (id, request) => child?.stdin.writable && child.stdin.write(JSON.stringify({ type: "control_request", request_id: id, request }) + "\n"),
      end: () => child?.stdin.end(),
      kill: () => child?.kill("SIGTERM"),
    };
  };
}

// ファイルを書き換える前に保存点を取ってもらう（-p で起こすときは、これがないと取らない）
const CHECKPOINT = { ...process.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: "1" };

// 本物のファイルの戻し方：その会話が書き換えたファイルを、渡した発言の時点に戻して終わる
// job { claude（会話の ID）, uuid（発言の ID）, cwd }。返すもの：Promise<{ ok, error? }>
export function claudeRestore(cmd = "claude", timeout = 60 * 1000) {
  return (job) => new Promise((resolve) => {
    let err = "", child;
    try {
      child = nodeSpawn(cmd, ["-p", "--resume", job.claude, "--rewind-files", job.uuid], { cwd: job.cwd, env: CHECKPOINT, stdio: ["ignore", "ignore", "pipe"] });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    child.stderr.setEncoding("utf8").on("data", (c) => (err = (err + c).slice(-2000)));
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? { ok: true } : { ok: false, error: clip(oneLine(err.trim().split("\n").at(-1) || `終了コード ${code}`), 200) }); });
  });
}

// その Claude Code が、そのオプションを持っているか（--help に出るか）。古い版に知らないオプションを渡すと起きないため
export function claudeHas(cmd, flag, run = spawnSync) {
  const r = run(cmd, ["--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000 });
  return !r.error && String(r.stdout ?? "").includes(flag);
}

// claude が動くかを確かめる。動かなければ、どうすればよいかを返す（動けば null）
export function claudeMissing(cmd, run = spawnSync) {
  const r = run(cmd, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!r.error && r.status === 0) return null;
  return `Claude Code（${cmd}）が動きません${r.error ? `（${r.error.code || r.error.message}）` : ""}。入れてログインしてから立て直してください：https://docs.claude.com/en/docs/claude-code/setup`;
}

// トークンの数え方：入力・出力・キャッシュから読んだ・キャッシュに書いた
const TOK = ["in", "out", "cr", "cw"];
const USAGE = { in: "inputTokens", out: "outputTokens", cr: "cacheReadInputTokens", cw: "cacheCreationInputTokens" };
// modelUsage（モデルごと）を足し合わせる。数が一つもなければ null
export function sumUsage(usage) {
  const ms = Object.values(usage ?? {}).filter((m) => m && TOK.some((k) => Number.isFinite(m[USAGE[k]])));
  if (!ms.length) return null;
  return Object.fromEntries(TOK.map((k) => [k, ms.reduce((n, m) => n + (Number.isFinite(m[USAGE[k]]) ? m[USAGE[k]] : 0), 0)]));
}

// rate_limit_event の中身から、記録に置く利用枠（使った割合は 1% 刻みにまるめる）
export function quotaOf(info) {
  const w = info?.unifiedWindows ?? {};
  const pct = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  return { five: pct(w.five_hour?.utilization), fiveAt: w.five_hour?.resetsAt ?? null, week: pct(w.seven_day?.utilization), weekAt: w.seven_day?.resetsAt ?? null, status: info?.status ?? "allowed" };
}

// 人が答えずに下げた質問の知らせ（since より後のもの。なければ空）
export function dropNote(x, since = 0) {
  const fresh = (x.drops ?? []).filter((d) => d.seq > since);
  if (!fresh.length) return "";
  const titles = [...new Set(fresh.flatMap((d) => d.titles))].map((t) => `「${clip(oneLine(t), 40)}」`).join("");
  return `［dyve：人が画面で、あなたの質問${titles}を答えずに下げた。押し間違いのこともある。答えがないと進めないなら、次に答えるときに出し直す（ask）。要らなくなったのなら、そのまま進める］`;
}

// 待っている項目の見張りが裏で動いていない知らせ（なければ空）
export function watchNote(x) {
  const gone = unwatched(x);
  if (!gone.length) return "";
  return `［dyve：計画の待っている項目${gone.map((it) => `「${clip(oneLine(it.text), 40)}」（見張り：${clip(oneLine(it.watch), 40)}）`).join("")}の見張りが、裏で動いていない（終わった・止まった）。まだ待つなら見張りを張り直す。待つものが済んだ・要らなくなったなら plan を書き直す］`;
}

// 人が押した「人がやる」項目の知らせ（since より後のもの。なければ空）
export function checkNote(x, since = 0) {
  const fresh = (x.checks ?? []).filter((c) => c.seq > since);
  if (!fresh.length) return "";
  const last = new Map(fresh.map((c) => [c.text, c])); // 同じ項目を何度も押したら、最後のものだけ
  const list = (f) => [...last.values()].filter(f).map((c) => `「${clip(oneLine(c.text), 40)}」`).join("");
  const human = (done) => list((c) => c.by !== "dyve" && c.done === done), ran = list((c) => c.by === "dyve" && c.done);
  const parts = [human(true) && `${human(true)}を済みにした`, human(false) && `${human(false)}を済んでいないに戻した`, ran && `${ran}の run を押して終了コード 0 で終わったので、dyve が済みにした（結果が違えば戻してよい）`].filter(Boolean).join("。");
  return `［dyve：人が画面で、計画の「人がやる」項目を押した：${parts}。plan を書き直すときは、これに合わせる］`;
}

// 掲示（relay の宛先を全員にしたもの）のうち、since より後で、自分が出したものでないもの。なければ空
export function noticeNote(state, self, since = 0) {
  const fresh = (state.notices ?? []).filter((n) => n.seq > since && n.by !== self);
  if (!fresh.length) return "";
  const from = (n) => { const x = state.sessions.find((y) => y.id === n.by); return x ? `${x.sym}「${x.name}」` : "ほかのセッション"; };
  return `\n［dyve：このボードの掲示（ほかのセッションが全員に向けた取り決め。従う）］\n${fresh.map((n) => `- ${from(n)}：${n.text}`).join("\n")}\n`;
}

// ほかのセッションの一覧（一行）。一覧に出ているものだけ、新しいほうから 8 つ。最後の一行と、計画でやっている項目
export function rosterOf(state, self) {
  const others = shown(state).filter((x) => x.id !== self).slice(-8).reverse();
  if (!others.length) return "ほかのセッションはない";
  const last = (x) => clip(oneLine(x.last).replace(/[［］]/g, ""), 60);
  // 計画でやっている項目も添える（ほかのセッションの受け持ちと重なる頼みに気づけるように）
  const doing = (x) => (x.plan ?? []).filter((it) => it.status === "doing" && it.who !== "human").slice(0, 2).map((it) => clip(oneLine(it.text).replace(/[［］]/g, ""), 40)).join("・");
  const about = (x) => [x.last ? `最後：${last(x)}` : "", doing(x) ? `やっている：${doing(x)}` : ""].filter(Boolean).join("。");
  return `ほかのセッション：${others.map((x) => `${x.sym}「${x.name}」${about(x) ? `（${about(x)}）` : ""}`).join("／")}`;
}

// 同じ場所で、いま動いているほかのセッション（答えている・裏で何かが動いている）。いれば、commit が混ざらないよう知らせる一行
// base：場所を持たないセッションが起きる場所（起動のときの既定）
export function sameRoom(state, self, base = null) {
  const at = (x) => x.room ?? base;
  const me = state.sessions.find((x) => x.id === self);
  if (!me || !at(me)) return "";
  const busy = shown(state).filter((x) => x.id !== self && at(x) === at(me) && (x.status === "run" || x.agents?.length));
  if (!busy.length) return "";
  return `\n［dyve：同じ場所で ${busy.map((x) => `${x.sym}「${x.name}」`).join("・")} も動いている。git は stage と commit をあなたが書いたファイルだけに絞り（add -A・commit -a を使わない）、push の前に自分の commit だけかを確かめる］`;
}

// 道具を使ったことの一行（「Read README.md」など）
export function toolLine(name, input = {}) {
  const arg = input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.command ?? input.description ?? "";
  return clip(oneLine(`${name} ${typeof arg === "string" ? arg : ""}`), 120);
}

// 発言の文（清書したものがあれば）。「それ」が指すものがあれば元の文のまま添え、分けて届けたなら受け持つところを添える
export function withPointed(state, q) {
  if (!q) return "";
  // ほかのセッションからの伝言（relay）。人の発言ではないと添える
  if (q.by != null) {
    const by = state.sessions.find((x) => x.id === q.by);
    if (q.exec) return `${execNote(by ?? { sym: "?", name: "" })}\n${q.text}`;
    if (q.query) return `［dyve：次は人ではなく、このパネルを実施している ${by ? `${by.sym}「${by.name}」` : "実施のセッション"}からの問い。人と決めたこと・spec から答えられるなら、dyve の reply で答える（答えは実施のセッションに届く）。問いの中身（差分の要点・数など）が足りず決められないなら、人に頼む前に dyve の relay で ${by?.sym ?? "実施のセッション"} に足りないものを聞き返す（実施は止まらない。返事は次の発言で届く）。人に聞かないと答えられないなら、reply を stop にして呼び（実施は止まり、パネルは戻った）、人に ask で聞く。実施のセッションのカードは人の画面にないので、人に手を動かしてもらうことは、あなたの plan の人がやる項目（run）として頼む］\n${q.text}`;
    if (q.result) return `［dyve：次は人ではなく、このパネルを実施した ${by ? `${by.sym}「${by.name}」` : "実施のセッション"}の結果。頼まれたことをやっただけで足りているかを、人と決めたこと・spec の目的に照らして確かめる（変わったものを見て確かめてよい）。作業した場所の CLAUDE.md・スキルが決めている終わりの手順（PR のレビュー・記録など）が済んでいるかも確かめ、済んでいなければ人にマージなどを頼む前に済ませる。plan を書き直し、人に結果を一言で返す。足りないところ・やり残しがあれば、それを書き、直す・人に聞く・もう一度実施に移すのどれがよいかを添える］\n${q.text}`;
    if (q.reply) return `［dyve：次は、パネル ${by ? `${by.sym}「${by.name}」` : ""}からの、あなたの問いへの答え。これで進める］\n${q.text}`;
    if (q.spawn) return `［dyve：次は人ではなく、${by ? `${by.sym}「${by.name}」` : "ほかのセッション"}があなたを起こして頼んだこと（dyve の open）。人の頼みと同じに進める。決めてもらうことは人に聞く（ask）］\n${q.text}`;
    // 実施しているパネルからの伝言（問いの聞き返しなど）：聞かれたことには relay で返す
    const me = state.sessions.find((x) => x.id === q.to);
    if (by && me?.exec === by.id) return `［dyve：次は人ではなく、あなたが実施している spec を書いたパネル ${by.sym}「${by.name}」からの伝言（dyve の relay）。聞かれたことがあれば、dyve の relay で ${by.sym} に返す（これは返してよい）。手を止めずに続ける］\n${q.text}`;
    return `［dyve：次は人ではなく、${by ? `${by.sym}「${by.name}」` : "ほかのセッション"}からの伝言（dyve の relay）。あなたの仕事に効くところを取り込む。${by?.sym ?? "送り手"}には relay で返さない（答えは人が見る）］\n${q.text}`;
  }
  // 計画のエージェントからの直しの頼み
  if (q.planner) return `［dyve：次は人ではなく、計画のエージェントからの頼み（やるだけのパネルを見比べて、流す順と条件を決めている）。spec や見込みを直したら ready で出し直す。直さないほうがよければ、わけを人への答えに一行書く］\n${q.text}`;
  // 清書したものは頼みとして渡し、元の文も削らずに添える（貼り付けた材料が清書で落ちても、届くように）
  const text = q.fair && q.fair !== q.text ? `${q.fair}\n\n［dyve：上は${state.call ?? "係"}が清書した文。人が言った・貼った元の文はそのまま次に写す］\n${q.text}` : q.text;
  const refs = (q.ref ?? []).map((id) => state.said.find((r) => r.id === id)).filter((r) => r && !r.canceled);
  const from = q.quote ? state.sessions.find((x) => x.id === q.from) : null;
  const root = q.of ?? q.id;
  const others = q.part ? state.said.filter((r) => r.id !== q.id && (r.id === root || r.of === root) && !r.canceled && r.part && r.session != null)
    .map((r) => state.sessions.find((x) => x.id === r.session)).filter(Boolean) : [];
  const out = [text];
  if (others.length) out.push("", `［dyve：この発言はいくつかの頼みを含むので、分けて届けた。あなたが受け持つのは「${q.part}」。ほかは ${others.map((x) => `${x.sym}「${x.name}」`).join("・")} が受け持つので、そちらには手を出さない］`);
  if (refs.length || from) out.push(
    "", "［dyve：この発言が指しているもの（人の言葉と、ほかのセッションの答えをそのまま写したもの）］",
    ...refs.map((r) => `人の前の発言：${r.fair ?? r.text}`),
    ...(from ? [`${from.sym}「${from.name}」の最後の答え：`, q.quote] : []),
  );
  return out.join("\n");
}

export class Sessions {
  // user：利用者の書き足し（用語.md とセッション.md）を置くフォルダ。起こすたびに読み、ターンごとにも読み直す
  // mcpUrl(session)：そのセッションに貸す道具の口の URL（サーバーが待ちはじめてから決まる）
  // restore(job)：ファイルを戻す（claudeRestore と同じ形）
  // outputs：道具の中身・考え・サブエージェントの文を置くところ（Outputs。なければ覚えておくだけ）
  // subText：サブエージェントの文と考えも流してもらう（claudeHas で確かめてから）
  // mcpWait：起こしてすぐの発言を、MCP がつながり終えるまで待たせる上限（0 なら待たない）
  constructor({ log, spawn, room, model = null, effort = null, slots = 3, prompt = null, idle = IDLE, user = null, mcpUrl = null, restore = null, images = null, k2down = null, outputs = null, subText = false, mcpWait = 0 }) {
    // k2down：決断ルール（その場所で使うときだけ、使い方といまのルールを指示に足す）
    Object.assign(this, { log, spawn, room, model, effort, slots, idle, user, mcpUrl, restore, images, k2down, subText, mcpWait });
    this.outputs = outputs ?? new Outputs();
    this.prompt = prompt ?? fs.readFileSync(PROMPT, "utf8").trim();
    this.pending = new Map(); // セッション -> 空きを待っている発言（動いているセッションが slots に達しているとき）
    this.procs = new Map(); // セッション -> 起きている Claude Code { h, busy, says（いまのターンで渡した発言）, stopped, quiet, timer }
    // 門番：番が来たかもしれない記録が増えたら、まとめて一度見る
    this.gating = false;
    // 実施の結果：実施が済んだ・戻ったら（実績が増えたら）、パネルに結果を送って起こす（前からある実績は送らない）
    this.calibN = log.state.calib?.length ?? 0;
    log.on(() => {
      const all = this.log.state.calib ?? [];
      if (all.length <= this.calibN) return;
      const news = all.slice(this.calibN);
      this.calibN = all.length;
      setImmediate(() => { for (const c of news) this.report(c); });
    });
    log.on((r) => {
      if (!GATE_KINDS.has(r.kind) || this.gating) return;
      this.gating = true;
      setImmediate(() => { this.gating = false; this.gate(); });
    });
  }

  // 門番：実施が ON なら、やるだけのパネルをタイムラインの順に、slots が空いていれば動かす。
  // 計画が ON のときは、5h 枠が線を越えている、または流すと見込みで線を越えるなら新しく流さない（越えないものは先に流す）
  gate(now = Date.now()) {
    const st = this.log.state;
    if (!st.mode?.run) return [];
    const cap = st.mode.plan ? capOf(st.settings) : null;
    const line = lay(st, now, this.slots, cap);
    const went = [], capped = [];
    // 計画のエージェントが空けておく枠：その枠は、使ってよいものだけが使う
    const keep = line.reserve?.n ?? 0, mayUse = new Set(line.reserve?.for ?? []);
    for (const id of line.order) {
      if (this.busy() >= this.slots) break;
      if (keep && !mayUse.has(id) && this.busy() >= this.slots - keep) continue;
      if (!fits(st, line, [...went, id], cap)) { capped.push(id); continue; }
      this.execute(id);
      went.push(id);
    }
    // 線で止めたものが変わったら、計画のエージェントに知らせる
    if (JSON.stringify(capped) !== JSON.stringify(this.capped ?? [])) { this.capped = capped; this.onCap?.(); }
    return went;
  }

  // 実施のセッションを、パネルの spec でまっさらに起こす（パネルと同じ場所・同じ名前）。返すもの：起こしたセッションの番号
  execute(panel) {
    const x = this.log.state.sessions.find((y) => y.id === panel);
    if (!x || x.stage !== "ready") return null;
    const id = this.open(x.name, false, x.room ?? null, panel);
    this.log.add("go", { session: panel, exec: id, five: this.log.state.quota?.five ?? null });
    const r = this.log.add("say", { text: (x.ready?.spec && showSyms(this.log.state, x.ready.spec)) || x.goal || x.name, to: id, by: panel, exec: true });
    this.send(id, r.seq);
    return id;
  }

  // 人がパネルを実施に移した：やるだけまで準備してもらう
  prep(session) {
    return this.finish(session, prepNote(calibText(this.log.state)));
  }

  // 新しいセッション。返すのはその番号
  // temp：名前が仮（発言の頭から付けた）。セッションに、中身から付け直すよう頼む
  // room：起きる場所（係が決めた場所。なければ既定の場所）
  // exec：門番がそのパネルの spec で起こす実施のセッション
  open(name, temp = false, room = null, exec = null) {
    const id = Math.max(0, ...this.log.state.sessions.map((x) => x.id)) + 1;
    // 起きる場所は、開いたときの場所で決める（あとで既定が変わっても、続きは同じ場所で）
    this.log.add("open", { session: id, name, room: room ?? this.log.state.room ?? this.room, ...(temp ? { temp: true } : {}), ...(exec != null ? { exec } : {}) });
    return id;
  }

  busy() {
    return [...this.procs.values()].filter((p) => p.busy).length;
  }

  // 発言を渡す。答えている途中なら、そのまま差し込む。空きがなければ待たせる
  // 止めている途中（interrupt の答えを待っている）なら、止まってから渡す（止めたターンに混ざらないように）
  // 実施の結果をパネルに送る：実施のセッションの答え・予想外だったこと・やり残した項目・止まったわけ。
  // パネルが自分で止めたもの（実施の問いに reply の stop で返した）は、パネルが知っているので送らない
  report(c) {
    const st = this.log.state, panel = st.sessions.find((x) => x.id === c.session);
    const exec = panel?.go?.exec != null ? st.sessions.find((x) => x.id === panel.go.exec) : null;
    if (!panel || panel.hidden || !exec || c.stop?.panel) return;
    const left = (exec.plan ?? []).filter((it) => it.status !== "done").map((it) => `- ${it.text}${it.status === "wait" ? "（待っている）" : ""}`);
    const text = [
      c.out === "done" ? `実施が済んだ（${c.act?.min ?? "?"} 分・見込み ${c.est?.min ?? "?"} 分）。` : `実施が終えずに止まった（戻った）：${stopText(c.stop) || "わけはわからない"}`,
      `${exec.sym} の最後の答え：`, clip(String(exec.last ?? ""), 3000) || "（なし）",
      ...(c.surprise ? ["予想外だったこと：", c.surprise] : []),
      ...(left.length ? ["実施の計画で済んでいない項目：", ...left] : []),
    ].join("\n");
    const s = this.log.add("say", { text, to: panel.id, by: exec.id, result: true });
    this.send(panel.id, s.seq);
  }

  send(session, say) {
    if (!this.log.state.sessions.some((x) => x.id === session)) return false;
    const p = this.procs.get(session);
    // 止めている（interrupt を待っている）あいだに届いた発言は、止まるまで待たせる
    if (!p?.stopping && !p?.retracting && (p?.busy || this.busy() < this.slots)) this.deliver(session, [say]);
    else {
      if (!this.pending.has(session)) this.pending.set(session, []);
      this.pending.get(session).push(say);
    }
    return true;
  }

  pump() {
    for (const [session, says] of this.pending) {
      if (this.busy() >= this.slots) return;
      if (this.procs.get(session)?.stopping || this.procs.get(session)?.retracting) continue;
      this.pending.delete(session);
      this.deliver(session, says);
    }
  }

  deliver(session, says) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    const p = this.procs.get(session) ?? this.wake(session);
    clearTimeout(p.timer);
    // dyve を起動し直して止まったもの（turn の記録で消えるので先に取る。このターンを起こした理由のこともある）
    const wasCut = x.cut;
    // 清書したものがあればそれを渡す
    const text = says.map((id) => withPointed(this.log.state, this.log.state.said.find((r) => r.id === id))).filter(Boolean).join("\n\n");
    // 人が計画の「人がやる」項目を押したことを、まだ伝えていなければ添える（伝えたかは、このプロセスで覚えたものか、前のターンの始まり）
    const told = Math.max(p.toldCheck ?? 0, x.turns?.at(-1)?.seq ?? 0);
    const checked = checkNote(x, told);
    if (checked) p.toldCheck = x.checks.at(-1).seq;
    const dropped = dropNote(x, Math.max(p.toldDrop ?? 0, x.turns?.at(-1)?.seq ?? 0));
    if (dropped) p.toldDrop = x.drops.at(-1).seq;
    // 掲示も、まだ伝えていないものを添える（新しいセッションには、いまの掲示を全部）
    const posted = noticeNote(this.log.state, session, Math.max(p.toldNotice ?? 0, x.turns?.at(-1)?.seq ?? 0));
    // 見張りの止まった待ちの項目（同じものは、このプロセスで一度だけ）。turn の記録の前に読む（turn で状態が run になると数えないため）
    const lapsed = watchNote(x), lapsedKey = unwatched(x).map((it) => it.watch).join("\n");
    const watchedNote = lapsed && lapsedKey !== p.toldWatch ? `\n${lapsed}` : "";
    p.toldWatch = lapsedKey;
    if (posted) p.toldNotice = this.log.state.notices.at(-1).seq;
    p.busy = true;
    p.says.push(...says);
    p.sent.push(says);
    this.log.add("turn", { session, says });
    // セッションは dyve のことを知らないので、毎回一行で添える：自分の記号と名前、ほかのセッションの記号・名前・最後の一行
    // （「C の続き」「B のやつ」と呼ばれても通じるように）
    // 画面に出ている自分の質問も添える（人が文章で答えたとき、何を聞いていたかわかるように）
    const asked = x.asks?.questions?.length ? `\n［dyve：画面に出ているあなたの質問（まだ答えがない）：${x.asks.questions.map((q, i) => `${i + 1}. ${q.title}（${q.options.map((o) => o.label).join("／")}）`).join("　")}］` : "";
    // 利用者の書き足し（用語.md・セッション.md）が起きたときから変わっていたら、新しい中身を添える
    const now = userPart(this.user, "セッション");
    const renewed = now !== p.userNote ? `\n［dyve：利用者の書き足し（用語.md・セッション.md）が書き換わった。ここからは、起きたときに読んだものに代えて、次に従う］\n\n${now || "（書き足しはなくなった）"}\n` : "";
    p.userNote = now;
    // 決断ルールが起きたときから変わっていたら、新しいルールを添える
    // 場所の root に rules.json ができた・なくなったときも、ここで知らせる
    const rules = this.k2down?.rules(x.room ?? this.room) ?? null;
    const ruled = rules === p.rules ? ""
      : rules === null ? "\n［dyve：k2down のルールはこの場所では使わなくなった。ここからは決断ルールの指示に従わない］\n"
      : p.rules === null ? `\n［dyve：この場所で k2down の決断ルールを使いはじめた。ここからは次に従う］\n\n${this.k2down.prompt(x.room ?? this.room, session)}\n\n${rulesPart(rules)}\n`
      : `\n［dyve：k2down のルールが変わった。ここからは、起きたときに読んだものに代えて、次のルールを使う］\n\n${rulesPart(rules)}\n`;
    p.rules = rules;
    const temp = x.temp ? "\n［dyve：このセッションの名前は仮（発言の頭を切ったもの）。何の仕事かわかったら、dyve の name で短い名前を付ける］" : "";
    const cutWhat = wasCut ? [wasCut.turn ? "答えている途中だったターン" : "", wasCut.lost.length ? `裏で動いていた ${wasCut.lost.join("・")}` : ""].filter(Boolean).join("と") : "";
    const cut = !wasCut ? ""
      : wasCut.by === "human" ? `\n［dyve：人がこのセッションを起動し直した（MCP と Claude Code の設定を読み直した）。${cutWhat ? `${cutWhat}は止まった。` : ""}会話はそのまま。裏で待っていたもの（CI の待ち・見張りなど）があればやり直す。ほかに要ることがなければ、何もせず短く答えて終える］`
      : `\n［dyve：dyve（この道具）を起動し直した。${cutWhat || "このセッションのプロセス"}は止まった。会話はそのまま。止まったところの続きが要るなら進め、裏で待っていたもの（CI の待ち・見張りなど）はやり直す。要らなければ何もせず、短く答えて終える］`;
    // 人が畳もうとしている：仕上げを頼む（このターンで一度だけ）
    const finishNote = this.finishing?.get(session);
    this.finishing?.delete(session);
    const finish = finishNote ? `\n${finishNote}` : "";
    // 実施に移っているパネル：人の頼みで自分が手を動かすなら、先に unready で外すよう毎ターン知らせる（外さないと、番が来て実施のセッションが同じ作業を始める）
    const ex = x.stage === "run" && x.go?.exec != null ? this.log.state.sessions.find((y) => y.id === x.go.exec) : null;
    const staged = x.stage === "prep" || x.stage === "ready"
      ? "\n［dyve：このパネルは実施に移してあり、dyve が番を回すと実施のセッションが spec をやる。人に頼まれてこのパネルで同じ作業をするなら、手を動かす前に dyve の unready で取り下げる（人にボタンを頼まない）］"
      : x.stage === "run" ? `\n［dyve：このパネルの spec を、いま実施のセッション${ex ? ` ${ex.sym}` : ""}がやっている。人に頼まれてこのパネルで同じ作業を引き取るなら、手を動かす前に dyve の unready で実施を止めて取り下げる（人にボタンを頼まない）］` : "";
    const head = `［dyve：このセッションは ${x.sym}「${x.name}」。${rosterOf(this.log.state, session)}］${sameRoom(this.log.state, session, this.room)}${staged}${cut}${asked}${checked ? `\n${checked}` : ""}${dropped ? `\n${dropped}` : ""}${watchedNote}${temp}${posted}${renewed}${ruled}${finish}`;
    // 貼った画像は、文のあとに画像として添える
    const images = says.flatMap((id) => this.log.state.said.find((r) => r.id === id)?.images ?? []).map((n) => readImage(this.images, n)).filter(Boolean);
    this.put(p, images.length
      ? [{ type: "text", text: `${head}\n\n${text}` }, ...images.map((m) => ({ type: "image", source: { type: "base64", media_type: m.type, data: m.data.toString("base64") } }))]
      : `${head}\n\n${text}`);
  }

  // Claude Code を起こす（前の会話があれば --resume で引き継ぐ）
  wake(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    // live：裏で動いているもの（サブエージェント・裏のシェルなど）。鍵は道具の呼び出しの ID か、タスクの ID
    // used・window：いまのコンテキストの大きさと窓（トークン）。stopping：interrupt を頼んで、ターンの終わりを待っている
    const p = { busy: false, says: [], sent: [], stopped: false, stopping: false, quiet: false, timer: null, claude: x.claude, live: new Map(), bg: new Set(), tasks: new Map(), kind: new Map(), since: new Map(), ctrl: new Map(), used: null, window: x.ctx?.window ?? null, resumed: !!x.claude, cum: null };
    // 種類：agent（サブエージェント）・bgagent（裏のサブエージェント）・shell（裏のコマンドなど）
    const sync = () => {
      const all = [...p.live.keys()];
      const now = [...p.live.values()], keys = all.map((k) => (this.taskOf(p, k) ? k : null));
      const kinds = all.map((k) => p.kind.get(k) ?? "shell"), since = all.map((k) => p.since.get(k) ?? null);
      const y = this.log.state.sessions.find((z) => z.id === session), was = y?.agents ?? [], wasKeys = y?.agentKeys ?? [], wasKinds = y?.agentKinds ?? [];
      if (now.length !== was.length || now.some((n, i) => n !== was[i] || keys[i] !== (wasKeys[i] ?? null) || kinds[i] !== wasKinds[i])) this.log.add("agents", { session, live: now, keys, kinds, since });
      // 裏のものが終わって、答えてもいなければ、しばらく待って閉じる
      if (!now.length && !p.busy && !p.quiet && this.procs.get(session) === p) this.rest(session, p);
    };
    // コンテキストの大きさを記録に置く：窓がわかっていて、前に置いたものから窓の 2% より動いたとき（force ならいつでも、変わっていれば）
    const ctx = (force = false) => {
      if (p.used == null || !p.window) return;
      const cur = this.log.state.sessions.find((y) => y.id === session)?.ctx;
      if (cur && cur.used === p.used && cur.window === p.window) return;
      if (!force && cur?.used != null && cur.window === p.window && Math.abs(cur.used - p.used) < p.window * 0.02) return;
      this.log.add("ctx", { session, used: p.used, window: p.window });
    };
    const emit = (ev) => {
      if (ev.session_id && ev.session_id !== p.claude) {
        p.claude = ev.session_id;
        this.log.add("bind", { session, claude: p.claude });
      }
      // 渡した発言が ID 付きで返ってきた（渡した順に返る）。道具の結果も user で届くので、それは除く
      if (ev.type === "user" && !ev.parent_tool_use_id && ev.uuid) {
        const content = ev.message?.content;
        const isResult = Array.isArray(content) && content.some((c) => c?.type === "tool_result");
        const says = isResult ? null : p.sent.shift();
        if (says?.length) this.log.add("prompt", { session, say: says[0], uuid: ev.uuid });
      }
      // 道具の結果は、記録ではなく outputs に置く（画面で開いたときに読む）。サブエージェントの中の道具も同じ
      if (ev.type === "user" && Array.isArray(ev.message?.content)) {
        for (const c of ev.message.content) if (c?.type === "tool_result" && c.tool_use_id) {
          this.outputs.put(session, c.tool_use_id, { out: clipOut(resultText(c.content)), ...(c.is_error ? { error: true } : {}) });
          this.k2done(c);
        }
      }
      // サブエージェントの答えが返ったら、もう動いていない（裏で動かしたものは、終わりの知らせまで待つ）
      if (ev.type === "user" && !ev.parent_tool_use_id && Array.isArray(ev.message?.content)) {
        let changed = false;
        // 裏に回したものでも、呼び出しが断られた・起こせなかった（is_error）なら、終わりの知らせは来ないので、ここで外す
        for (const c of ev.message.content) if (c?.type === "tool_result" && p.live.has(c.tool_use_id) && (!p.bg.has(c.tool_use_id) || c.is_error)) { p.live.delete(c.tool_use_id); p.bg.delete(c.tool_use_id); changed = true; }
        if (changed) sync();
      }
      // 裏で動くもの（タスク）の始まりと終わり。サブエージェントの呼び出しと同じものなら、その名前のまま
      if (ev.type === "system" && ev.subtype === "task_started" && ev.task_id) {
        const key = ev.tool_use_id && p.live.has(ev.tool_use_id) ? ev.tool_use_id : ev.task_id;
        p.tasks.set(ev.task_id, key);
        if (ev.tool_use_id && key === ev.tool_use_id) p.bg.add(key);
        // サブエージェントの呼び出しが裏に回ったものは裏のサブエージェント、ほかは裏のコマンドなど
        p.kind.set(key, p.agents?.has(key) || ev.task_type === "local_agent" ? "bgagent" : "shell");
        if (!p.since.has(key)) p.since.set(key, new Date().toISOString());
        if (!p.live.has(key)) p.live.set(key, clip(oneLine(ev.description || "裏の作業"), 30));
        sync();
      }
      if (ev.type === "system" && ev.subtype === "task_notification" && (ev.task_id || ev.tool_use_id)) {
        const key = p.tasks.get(ev.task_id) ?? ev.tool_use_id ?? ev.task_id;
        if (p.live.delete(key)) sync();
      }
      // サブエージェントの中の出来事：道具を、呼んだ側の一行の下に出す（動いているあいだも画面が止まって見えないように）
      // 文は返事ではないので、道具と同じ一行にし、中身は outputs に置く（流してもらうときだけ届く）
      if (ev.type === "assistant" && ev.parent_tool_use_id) {
        const sub = p.agents?.get(ev.parent_tool_use_id) ?? "サブエージェント";
        for (const c of ev.message?.content ?? []) {
          if (c.type === "tool_use") this.toolStep(session, c, sub);
          if (c.type === "text" && c.text?.trim() && this.subText) {
            const key = this.keyOf();
            this.outputs.put(session, key, { text: c.text.trim() });
            this.log.add("step", { session, what: "tool", text: clip(oneLine(c.text), 120), sub, key, talk: true });
          }
        }
      }
      if (ev.type === "assistant" && !ev.parent_tool_use_id) {
        if (ev.uuid) p.mark = ev.uuid;
        // 答え終えたあとに、差し込まれた発言でまた動きだしたら、動いていることにする
        if (!p.busy) { p.busy = true; this.log.add("turn", { session, says: [] }); }
        // いまのコンテキストの大きさ：この呼び出しに渡したもの（キャッシュも含む）と、書いたもの
        const u = ev.message?.usage;
        if (u && Number.isFinite(u.input_tokens)) {
          p.used = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"].reduce((n, k) => n + (Number.isFinite(u[k]) ? u[k] : 0), 0);
          ctx();
        }
        for (const c of ev.message?.content ?? []) {
          // 考え：頭の一行だけを記録に、中身は outputs に（空や伏せられたものは出さない）
          if (c.type === "thinking" && c.thinking?.trim()) {
            const key = this.keyOf();
            this.outputs.put(session, key, { text: c.thinking.trim() });
            this.log.add("step", { session, what: "think", text: clip(oneLine(c.thinking), 120), key });
          }
          if (c.type === "text" && c.text.trim()) this.log.add("step", { session, what: "text", text: c.text.trim() });
          if (c.type === "tool_use") {
            // サブエージェントを呼んだら、その中の出来事に付ける名前を覚える
            if ((c.name === "Agent" || c.name === "Task") && c.id) {
              const name = clip(oneLine(c.input?.description || c.input?.subagent_type || "サブエージェント"), 30);
              (p.agents ??= new Map()).set(c.id, name);
              p.live.set(c.id, name);
              p.kind.set(c.id, c.input?.run_in_background ? "bgagent" : "agent");
              p.since.set(c.id, new Date().toISOString());
              if (c.input?.run_in_background) p.bg.add(c.id);
              sync();
            }
            this.toolStep(session, c);
          }
        }
      }
      // 要約（compact）：始まりと終わり。終わりには、自動か手で頼んだかと、要約する前の大きさが届く
      if (ev.type === "system" && ev.subtype === "status" && ev.status === "compacting" && !p.compacting) {
        p.compacting = true;
        this.log.add("compact", { session, phase: "start" });
      }
      if (ev.type === "system" && ev.subtype === "compact_boundary") {
        p.compacting = false;
        p.used = null;
        const m = ev.compact_metadata ?? {};
        this.log.add("compact", { session, phase: "done", trigger: m.trigger, pre: m.pre_tokens });
      }
      // 起きたときの MCP のつながり（どれがつながり、どれが落ちたか）。変わったときだけ記録に置く
      if (ev.type === "system" && ev.subtype === "init" && Array.isArray(ev.mcp_servers)) this.noteMcp(session, ev.mcp_servers);
      // 制御の頼み（MCP をつなぎ直すなど）への返事
      if (ev.type === "control_response" && ev.response?.request_id) {
        const cb = p.ctrl.get(ev.response.request_id);
        p.ctrl.delete(ev.response.request_id);
        cb?.(ev.response);
      }
      // 利用枠は、変わったときだけ記録に置く
      if (ev.type === "rate_limit_event") {
        const q = quotaOf(ev.rate_limit_info), cur = this.log.state.quota;
        if (!cur || ["five", "fiveAt", "week", "weekAt", "status"].some((k) => cur[k] !== q[k])) this.log.add("quota", q);
      }
      // ターンの終わり。プロセスは起こしたまま、次の発言を待つ
      // 人が止めた（interrupt）ターンは、止めたこととして終える。裏で動いているものは残る
      if (ev.type === "result" && !p.stopped) {
        // 窓の大きさは、ターンの終わりに使ったモデルごとに届く
        const win = Math.max(0, ...Object.values(ev.modelUsage ?? {}).map((m) => m?.contextWindow).filter(Number.isFinite));
        if (win) p.window = win;
        ctx(true);
        const tok = this.tokens(p, session, ev.modelUsage);
        p.busy = false;
        p.says = [];
        p.compacting = false;
        // MCP のつながりは起きたときのものなので、ターンの終わりに読み直す（あとからつながった・切れたものに追いつく）
        this.mcpStatus(session);
        if (p.retracting) {
          p.retracting = false;
          this.log.add("end", { session, claude: p.claude, retracted: true, mark: p.mark, ...tok });
        }
        else if (p.stopping) {
          p.stopping = false;
          this.log.add("end", { session, claude: p.claude, stopped: true, mark: p.mark, kept: [...p.live.values()] });
        }
        else this.log.add("end", ev.is_error
          ? { session, claude: p.claude, error: oneLine(ev.result || ev.subtype || "失敗した"), ...tok }
          : { session, claude: p.claude, result: String(ev.result ?? "").trim(), mark: p.mark, ...tok });
        // 畳んだもの（仕上げて畳んだ・畳み待ちで止めた）は、裏で何も動いていなければすぐ閉じる
        if (this.log.state.sessions.find((y) => y.id === session)?.folded && !p.live.size) this.close(session);
        else this.rest(session, p);
        this.pump();
      }
    };
    // 起きたときに読んだ書き足し（ターンごとに読み直して、変わっていたら知らせる）
    p.userNote = userPart(this.user, "セッション");
    // 決断ルールは、使い方といまのルールを dyve の指示の後ろ（利用者の書き足しの前）に足す（その場所で使うときだけ）
    p.rules = this.k2down?.rules(x.room ?? this.room) ?? null;
    // 係の呼び名を変えていれば、指示の「係」もそれにする
    const own = callIn(this.prompt, this.log.state.call);
    const base = p.rules !== null ? `${own}\n\n${this.k2down.prompt(x.room ?? this.room, session)}\n\n${rulesPart(p.rules)}` : own;
    p.h = this.spawn({ args: claudeArgs({ prompt: withUser(base, this.user, "セッション"), resume: x.claude, resumeAt: x.resumeAt, model: this.model, effort: this.effort, mcp: this.mcpUrl?.(session) ?? null, subText: this.subText }), cwd: x.room ?? this.room }, emit);
    this.procs.set(session, p);
    if (this.mcpWait) this.holdForMcp(session, p);
    p.h.done.then(({ code, stderr }) => {
      clearTimeout(p.timer);
      if (this.procs.get(session) === p) this.procs.delete(session);
      const lost = [...p.live.values()];
      p.live.clear();
      if (p.stopped) this.log.add("end", { session, claude: p.claude, stopped: true, mark: p.mark, lost });
      // interrupt を待っているあいだに落ちたら、止めたことにする
      else if (p.retracting) this.log.add("end", { session, claude: p.claude, retracted: true, mark: p.mark });
      else if (p.stopping) this.log.add("end", { session, claude: p.claude, stopped: true, mark: p.mark, lost });
      else if (lost.length) sync();
      // 答えている途中で落ちたら、そうとわかるように終わらせる（しばらく使わなくて閉じたときは何も書かない）
      else if (p.busy && !p.quiet) this.log.add("end", { session, claude: p.claude, error: stderr?.trim() ? clip(oneLine(stderr.trim().split("\n").at(-1)), 200) : `結果を出さずに終わった（終了コード ${code}）` });
      this.pump();
    });
    return p;
  }

  // 発言を一通流す。MCP を待っているあいだは、待ち終えてから順に流す
  put(p, content) {
    if (p.hold) p.hold.push(content);
    else p.h.write(content);
  }

  // 起こしたばかりのプロセスの発言を、MCP が pending を抜けるまで止めておく（mcpWait まで。読めなければすぐ流す）。
  // 待ちきれなかったものは late に覚え、あとで connected になったら一度だけつなぎ直す（道具の一覧に入れ直すため）
  holdForMcp(session, p) {
    p.hold = [];
    let waiting = [];
    const flush = () => {
      if (!p.hold) return;
      clearTimeout(p.holdTimer);
      const q = p.hold;
      p.hold = null;
      for (const m of q) p.h.write(m);
    };
    p.holdTimer = setTimeout(() => { if (waiting.length) p.late = new Set(waiting); flush(); }, this.mcpWait);
    p.holdTimer.unref?.();
    const ask = () => {
      if (!p.hold || this.procs.get(session) !== p) return;
      const sent = this.mcpStatus(session, (servers) => {
        waiting = servers.filter((m) => m?.status === "pending").map((m) => String(m.name));
        if (!waiting.length) return flush();
        const t = setTimeout(ask, MCP_POLL);
        t.unref?.();
      });
      if (!sent) flush();
    };
    ask();
  }

  // このターンに使ったトークン（振り返りに出す）。modelUsage は、プロセスが起きてからの累計（サブエージェントも込み）なので、前のターンとの差を置く。
  // --resume で起きると、前のプロセスの累計から数え始めることがある（その会話が場所で最後に閉じたものなら）。
  // 起きて最初のターンは、前のプロセスの終わりの累計（cum）以上なら、そこから数え始めたとみなす
  tokens(p, session, usage) {
    const cum = sumUsage(usage);
    if (!cum) return {};
    const x = this.log.state.sessions.find((y) => y.id === session);
    const prev = p.resumed && x?.cum && TOK.every((k) => cum[k] >= x.cum[k]) ? x.cum : null;
    const base = p.cum ?? prev ?? Object.fromEntries(TOK.map((k) => [k, 0]));
    p.cum = cum;
    return { tok: Object.fromEntries(TOK.map((k) => [k, Math.max(0, cum[k] - base[k])])), cum };
  }

  // 答え終えたら、しばらく待って閉じる（次に話しかけられたら起こし直す）
  rest(session, p) {
    clearTimeout(p.timer);
    // 裏でサブエージェントなどが動いているあいだは閉じない（閉じると止まる）
    p.timer = setTimeout(() => {
      if (p.busy || p.live.size) return;
      // 実施中のまま閉じる（裏のものに任せて止まり、裏が終わっても続けなかった）：戻ったにする
      const x = this.log.state.sessions.find((y) => y.id === session);
      const panel = x?.exec != null ? this.log.state.sessions.find((y) => y.id === x.exec) : x;
      if (panel?.stage === "run") this.log.add("rest", { session });
      p.quiet = true; p.h.end();
    }, this.idle);
    p.timer.unref?.();
  }

  // MCP のつながりを記録に置く。servers は Claude Code の形（{ name, status, error, tools }）
  // 変わったときと、前に置いてから MCP_FRESH より経ったときだけ置く（画面に「いつの状態か」を出すため。記録を増やしすぎないように）
  noteMcp(session, servers) {
    const now = servers.map((m) => ({ name: String(m?.name ?? ""), status: mcpStatusOf(m), ...(m?.error ? { error: String(m.error) } : {}) })).filter((m) => m.name);
    const x = this.log.state.sessions.find((y) => y.id === session);
    const stale = !x?.mcpAt || Date.now() - Date.parse(x.mcpAt) > MCP_FRESH;
    if (stale || JSON.stringify(now) !== JSON.stringify(x?.mcp ?? null)) this.log.add("mcp", { session, servers: now });
  }

  // 起きているプロセスに、いまの MCP のつながりを聞いて記録に置く。then(servers) は読めたあとに呼ぶ
  mcpStatus(session, then = null) {
    return this.control(session, { subtype: "mcp_status" }, (r) => {
      if (!Array.isArray(r.response?.mcpServers)) return then?.([]);
      this.noteMcp(session, r.response.mcpServers);
      // 起きたときに待ちきれなかった MCP が、あとでつながった：一度だけつなぎ直して、道具を読み込ませる
      const p = this.procs.get(session);
      for (const m of r.response.mcpServers) {
        if (!p?.late?.has(String(m?.name)) || m.status !== "connected") continue;
        p.late.delete(String(m.name));
        this.control(session, { subtype: "mcp_reconnect", serverName: m.name }, () => this.mcpStatus(session));
      }
      then?.(r.response.mcpServers);
    });
  }

  // 起きているセッションのつながりを読み直す（MCP_RETRY ごとと、人が一覧を開いたとき）。ログインが要る・つながらなかったものは、
  // つなぎ直しも頼む（ターミナルの /mcp でログインし直したあとに、ボタンなしで追いつくように）。同じものは MCP_RETRY に一度まで
  // どちらも Claude Code への制御の頼みで、モデルは通らない（利用枠を使わない）
  // 返すもの：読み直しを頼んだプロセスの数
  mcpRefresh() {
    let n = 0;
    const tried = (this.mcpTried ??= new Map());
    for (const session of this.procs.keys()) {
      const ok = this.mcpStatus(session, (servers) => {
        for (const m of servers) {
          if (!["needs-auth", "failed", "empty"].includes(mcpStatusOf(m))) continue;
          const k = `${session}:${m.name}`;
          if (Date.now() - (tried.get(k) ?? 0) < MCP_RETRY) continue;
          tried.set(k, Date.now());
          this.control(session, { subtype: "mcp_reconnect", serverName: m.name }, () => this.mcpStatus(session));
        }
      });
      if (ok) n++;
    }
    return n;
  }

  // 起きているプロセスに制御の頼みを流す。返事が来たら cb(response)
  control(session, request, cb) {
    const p = this.procs.get(session);
    if (!p?.h.control) return false;
    const id = `dyve-${(this.ctrlSeq = (this.ctrlSeq ?? 0) + 1)}`;
    p.ctrl.set(id, cb);
    p.h.control(id, request);
    return true;
  }

  // MCP をつなぎ直す：人が押したときだけ。一覧のセッションのうち、その MCP を持つものに頼む
  // つながっていると出ていても応えないことがあるので、起きているプロセスには止めているもの（disabled）のほかはいつでも mcp_reconnect を流し、終わったら mcp_status で今のつながりを読み直す
  // 眠っているセッションは次に起きたときに新しくつなぐので、つながっていないものだけ later にしておく。返すもの：{ ok, live（頼んだ数）, later }
  mcpReconnect(name) {
    let live = 0, later = 0;
    const mark = (x, status) => this.log.add("mcp", { session: x.id, servers: x.mcp.map((m) => (m.name === name ? { name, status } : m)) });
    for (const x of shown(this.log.state)) {
      const m = x.mcp?.find((o) => o.name === name);
      if (!m || m.status === "disabled") continue;
      const reread = () => this.mcpStatus(x.id);
      if (this.control(x.id, { subtype: "mcp_reconnect", serverName: name }, reread)) { live++; mark(x, "pending"); }
      else if (m.status !== "connected") { later++; mark(x, "later"); }
    }
    return { ok: live + later > 0, live, later };
  }

  // MCP を全部つなぎ直す：一覧のセッションが持つ MCP の名前ごとに mcpReconnect
  mcpReconnectAll() {
    const names = [...new Set(shown(this.log.state).flatMap((x) => (x.mcp ?? []).map((m) => m.name)))];
    let live = 0, later = 0;
    for (const n of names) { const r = this.mcpReconnect(n); live += r.live; later += r.later; }
    return { ok: live + later > 0, live, later };
  }

  // 人が畳もうとした：仕上げのターンを頼む。答えている途中ならそのまま差し込み、止まっていれば次のターンで（空きがなければ待たせる）
  // note：頼む中身（引き継いで起こし直すときは HANDOFF_NOTE）
  finish(session, note = FINISH_NOTE) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    if (!x) return false;
    const p = this.procs.get(session);
    if (p?.busy && !p.stopping) { this.put(p, note); return true; }
    (this.finishing ??= new Map()).set(session, note);
    if (this.pending.has(session) || p?.stopping) return true;
    if (this.busy() < this.slots) this.deliver(session, []);
    else this.pending.set(session, []);
    return true;
  }

  // 仕上げを頼むのをやめる（まだ渡していなければ）
  unfinish(session) {
    this.finishing?.delete(session);
    if (this.pending.get(session)?.length === 0) this.pending.delete(session);
  }

  // 起きているプロセスを閉じる（答えておらず、裏で何も動いていないときだけ。次に話しかけられたら同じ会話で起き直す）
  close(session) {
    const p = this.procs.get(session);
    if (!p || p.busy || p.live.size) return false;
    clearTimeout(p.timer);
    p.quiet = true;
    p.h.end();
    return true;
  }

  // いまそのセッションの裏で動いているもの（サブエージェントなど）の名前
  live(session) {
    return [...(this.procs.get(session)?.live.values() ?? [])];
  }

  // 人が止める。待たせていた発言も渡さない
  // 答えている途中なら、いまのターンだけを止める（Claude Code に interrupt を頼む。プロセスも、裏で動いているサブエージェントやシェルも残る）。
  // 止めている途中にもう一度頼まれたら（interrupt が効かないとき）、プロセスごと止める。続きを話せば --resume で起き直す
  // 答えていなくて裏で何かが動いているときは、force でなければ止めずに、その名前と止める鍵を返す（人に見せて確かめる）。
  // force なら裏のものを一つずつ止める（一つずつ止められないものがあれば、プロセスごと）
  // 返すもの：{ ok, agents?, keys? }
  stop(session, force = false) {
    const p = this.procs.get(session);
    const agents = this.live(session);
    if (p?.busy && !p.stopping && this.control(session, { subtype: "interrupt" }, () => {})) {
      this.pending.delete(session);
      p.stopping = true;
      return { ok: true };
    }
    if (!p?.busy && agents.length && !force) return { ok: false, agents, keys: [...p.live.keys()].map((k) => (this.taskOf(p, k) ? k : null)) };
    this.pending.delete(session);
    if (p && !p.busy && agents.length && [...p.live.keys()].every((k) => this.taskOf(p, k))) {
      for (const k of [...p.live.keys()]) this.stopTask(session, k);
      return { ok: true };
    }
    if (p && (p.busy || agents.length)) {
      p.stopped = true;
      p.h.kill();
      return { ok: true };
    }
    const x = this.log.state.sessions.find((y) => y.id === session);
    if (x?.status === "idle") this.log.add("end", { session, stopped: true });
    return { ok: !!x };
  }

  // dyve を起動し直して止まったセッション（cut）を起こして、そうと伝える。空きがなければ待たせる。返すもの：起こした・待たせた数
  wakeCut() {
    let n = 0;
    for (const x of shown(this.log.state)) if (this.wakeOne(x.id)) n++;
    return n;
  }

  // 止まったと伝えることがある（cut）セッションを、発言なしで起こす。空きがなければ待たせる
  wakeOne(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    if (!x?.cut || this.procs.get(session)?.busy || this.pending.has(session)) return false;
    if (this.busy() < this.slots) this.deliver(session, []);
    else this.pending.set(session, []);
    return true;
  }

  // 人がセッションを一つ起動し直す（MCP や Claude Code の設定を変えたあと、読み直させるため）。
  // プロセスを閉じ、閉じ終えたら --resume で同じ会話のまま起こして（MCP と設定を読み直す）、起動し直したと伝える。
  // 答えている途中は断る（先に止める）。裏で何かが動いていれば、force でなければ閉じずにその名前を返す（人に見せて確かめる）
  // 返すもの：{ ok, message?, agents? }
  restart(session, force = false) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    if (!x) return { ok: false, message: "ない" };
    const p = this.procs.get(session);
    if (p?.busy || this.pending.has(session)) return { ok: false, message: "busy" };
    const lost = p ? [...p.live.values()] : [];
    if (lost.length && !force) return { ok: false, agents: lost };
    if (p) {
      clearTimeout(p.timer);
      p.quiet = true;
      this.procs.delete(session);
      p.live.clear();
      if (lost.length) p.h.kill();
      else p.h.end();
    }
    this.log.add("restart", { session, lost });
    if (p) p.h.done.then(() => this.wakeOne(session));
    else this.wakeOne(session);
    return { ok: true };
  }

  // 裏で動いているもの（鍵は live の鍵）の、Claude Code のタスクの ID（一つずつ止められるもの。なければ null）
  taskOf(p, key) {
    for (const [task, k] of p.tasks) if (k === key) return task;
    return null;
  }

  // 裏で動いているものを一つ止める（Claude Code に stop_task を頼む。止まったら task_notification が届いて一覧から消える）
  stopTask(session, key) {
    const p = this.procs.get(session), task = p ? this.taskOf(p, key) : null;
    if (!task) return false;
    this.control(session, { subtype: "stop_task", task_id: task }, () => {});
    this.log.add("halt", { session, names: [p.live.get(key)] });
    return true;
  }

  // 道具を使ったことを記録に置く（id は道具の呼び出しの ID。結果を outputs から引くため）。書き換える道具なら差分を outputs に置く
  toolStep(session, c, sub = null) {
    // k2down に記録したコマンド（apply・reject・propose）は、結果が返ってうまくいったら記録に残す（振り返りで、どのルールがどれだけ使われたかを見るため）
    const k2 = c.name === "Bash" && c.id ? k2Of(c.input?.command, this.k2down?.cmd) : null;
    if (k2) (this.k2wait ??= new Map()).set(String(c.id), { session, ...k2 });
    const diff = diffOf(c.name, c.input);
    if (diff && c.id) this.outputs.put(session, c.id, { diff });
    this.log.add("step", { session, what: "tool", text: toolLine(c.name, c.input), ...(sub ? { sub } : {}), ...(c.id ? { id: String(c.id) } : {}), ...(diff && c.id ? { diff: true } : {}) });
  }

  // k2down に記録したコマンドの結果が返った：うまくいっていれば記録に残す（提案なら、返った提案の ID も）
  k2done(c) {
    const w = this.k2wait?.get(String(c.tool_use_id));
    if (!w) return;
    this.k2wait.delete(String(c.tool_use_id));
    const out = resultText(c.content);
    if (c.is_error || /^error:/m.test(out)) return;
    const proposal = w.act === "propose" ? k2Proposal(out) : null;
    this.log.add("k2", { session: w.session, act: w.act, rules: w.rules, ...(w.decision ? { decision: w.decision } : {}), ...(proposal ? { proposal } : {}) });
  }

  // outputs に置く中身の鍵（考え・サブエージェントの文）
  keyOf() {
    return `k${Date.now().toString(36)}-${(this.keySeq = (this.keySeq ?? 0) + 1)}`;
  }

  // 発言をセッションから引き上げる：空きを待っているなら外す。いま答えているところなら、セッションは止めずに、その発言は進めないよう知らせる
  // （止めると、ほかの発言のために動いているサブエージェントや、出していた質問までなくなるため）。
  // ただし、その発言だけで始まったターンで裏に何も動いていなければ、ターンごと止めて、前の答えと状態に戻す
  // why：知らせに書く、人がしたこと
  withdraw(say, why = "取り消した") {
    for (const [session, q] of this.pending) {
      const i = q.indexOf(say);
      if (i < 0) continue;
      q.splice(i, 1);
      if (!q.length) this.pending.delete(session);
      return;
    }
    for (const [session, p] of this.procs) {
      if (!p.busy || !p.says.includes(say)) continue;
      const x = this.log.state.sessions.find((y) => y.id === session);
      const s = this.log.state.said.find((r) => r.id === say);
      const only = p.says.every((id) => id === say);
      p.says = p.says.filter((id) => id !== say);
      // その発言だけで始まったターンの間に質問が変わっていたら、ターンの前の質問に戻す（届け間違いの発言で下げた・出し直したもの）
      const back = only && x && (x.asks ?? null) !== (x.turnAsks ?? null);
      if (back) this.log.add("asks", { session, questions: x.turnAsks?.questions ?? [], by: "dyve" });
      // その発言だけで始まったターンで、裏で何も動いていなければ、ターンごと止める（「進めていません」と答えるだけのターンを回さない）
      if (only && !p.live.size && !p.stopping && this.control(session, { subtype: "interrupt" }, () => {})) {
        p.retracting = true;
        return;
      }
      this.put(p, `［dyve：人が、さっき届いた発言「${clip(oneLine(s?.fair ?? s?.text), 60)}」を${/^[A-Z]/.test(why) ? " " : ""}${why}。その頼みは進めない。そのために始めたことがあれば、そこでやめる。${back ? "そのあと出し直したり下げたりした質問は、dyve が元に戻した。" : ""}この知らせは、この発言だけに当たる。ほかの頼み（このあと届く発言も）や、裏で動いているサブエージェントは、そのまま続ける］`);
      return;
    }
  }

  // 回した発言を、いまのターンの発言から外すだけ（知らせは書かない）
  drop(say) {
    for (const p of this.procs.values()) if (p.says.includes(say)) p.says = p.says.filter((id) => id !== say);
  }

  // 人が計画の「人がやる」項目を押した。答えている途中なら、すぐに知らせる（計画を書き直すときに戻されないように）。止まっていれば次の発言に添える
  checked(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    const p = this.procs.get(session);
    if (!x?.checks?.length || !p?.busy) return;
    const note = checkNote(x, p.toldCheck ?? 0);
    if (!note) return;
    p.toldCheck = x.checks.at(-1).seq;
    this.put(p, note);
  }

  // 人が質問を答えずに下げた。答えている途中なら、すぐに知らせる（同じ質問を待ち続けないように）。止まっていれば次の発言に添える
  dropped(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    const p = this.procs.get(session);
    if (!x?.drops?.length || !p?.busy) return;
    const note = dropNote(x, p.toldDrop ?? 0);
    if (!note) return;
    p.toldDrop = x.drops.at(-1).seq;
    this.put(p, note);
  }

  // 取り消す：まだ答え終えていない発言だけ
  cancel(say) {
    const s = this.log.state.said.find((p) => p.id === say);
    if (!cancelable(s)) return false;
    this.withdraw(say, "取り消した");
    this.log.add("cancel", { say });
    return true;
  }

  // 届け先を付け替える。to はセッションの番号か "new"（発言から名前を付けて新しく起こす）
  // by：セッションが dyve の pass で回したとき、そのセッション（回したセッションには、進めないよう知らせない。自分で回したので）
  move(say, to, by = null) {
    const s = this.log.state.said.find((p) => p.id === say);
    if (!s || s.canceled) return false;
    if (to !== "new" && !shown(this.log.state).some((x) => x.id === to)) return false;
    if (to === s.session) return true;
    // 名前は仮に発言の頭から付け、セッションが中身から付け直す
    const target = to === "new" ? null : to;
    const fresh = target ?? this.open(tempName(s.fair ?? s.text), true);
    const x = this.log.state.sessions.find((y) => y.id === fresh);
    if (by != null) this.drop(say);
    else if (s.session != null && !s.done) this.withdraw(say, `${x.sym}「${x.name}」へ付け替えた`);
    this.log.add("route", { say, session: fresh, ...(by != null ? { pass: by } : {}) });
    this.send(fresh, say);
    return true;
  }

  // セッションが dyve の open で新しいセッションを起こす：頼み文を、起こしたセッションからの発言にして渡す。返すもの：起こしたセッションの番号
  // 名前がなければ頼み文の頭から仮に付け、セッションが中身から付け直す。起きる場所は起こしたセッションと同じ
  spawnBy(by, text, name = "") {
    const me = this.log.state.sessions.find((x) => x.id === by);
    if (!me) return null;
    const id = this.open(name || tempName(text), !name, me.room ?? null);
    const r = this.log.add("say", { text, to: id, by, spawn: true });
    this.send(id, r.seq);
    return id;
  }

  // 巻き戻す：止まっているセッションを、その発言の手前まで。起きたままのプロセスは閉じ、次の発言で枝分かれさせて起こす
  // files なら、このセッションが書き換えたファイルもその発言の時点に戻す（戻せなければ、会話も戻さない）
  // 返すもの：Promise<{ ok, message? }>
  async rewind(session, say, files = false) {
    const ready = () => {
      const x = this.log.state.sessions.find((y) => y.id === session);
      return rewindable(x, say) && !this.procs.get(session)?.busy && !this.pending.has(session) && !this.rewinding?.has(session) ? x : null;
    };
    let x = ready();
    if (!x) return { ok: false, message: "いまは戻せない" };
    const uuid = x.turns.find((t) => t.say === say)?.prompt;
    if (files && !(uuid && x.claude && this.restore)) return { ok: false, message: "この発言の時点のファイルはわからない" };
    (this.rewinding ??= new Set()).add(session);
    try {
      const p = this.procs.get(session);
      if (p) { clearTimeout(p.timer); p.quiet = true; this.procs.delete(session); p.h.end(); await p.h.done; }
      if (files) {
        const r = await this.restore({ claude: x.claude, uuid, cwd: x.room ?? this.room });
        if (!r.ok) return { ok: false, message: `ファイルを戻せなかった：${r.error}` };
      }
    } finally {
      this.rewinding.delete(session);
    }
    if (!(x = ready())) return { ok: false, message: "いまは戻せない" };
    this.log.add("rewind", { session, say, ...(files ? { files: true } : {}) });
    return { ok: true };
  }

  // MCP にログインする：起きているセッション一つに mcp_authenticate を頼み、ログインのページの URL をもらう（モデルは通らない）。
  // 人がそのページでログインすると、Claude Code が手元で受けて、そのセッションはつながる。ほかのセッションは MCP_RETRY ごとのつなぎ直しで追いつく
  // 返すもの：Promise<{ ok, url?（開くページ。要らなければない）, message? }>
  mcpLogin(name, wait = 20000) {
    const mine = (id) => this.log.state.sessions.find((y) => y.id === id)?.mcp?.find((m) => m.name === name);
    // その MCP がログインを待っているセッションを先に、なければその MCP を持つセッション
    const ids = [...this.procs.keys()].filter((id) => mine(id)).sort((a, b) => (mine(b).status === "needs-auth") - (mine(a).status === "needs-auth"));
    if (!ids.length) return Promise.resolve({ ok: false, message: "no-live" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: "timeout" }), wait);
      const sent = this.control(ids[0], { subtype: "mcp_authenticate", serverName: name }, (r) => {
        clearTimeout(timer);
        if (r.subtype === "error") return resolve({ ok: false, message: String(r.error ?? "error") });
        const url = r.response?.authUrl;
        if (typeof url === "string" && /^https?:\/\//.test(url)) return resolve({ ok: true, url });
        // ログインが要らなかった（もう済んでいた）ときは、つなぎ直して読み直す
        this.control(ids[0], { subtype: "mcp_reconnect", serverName: name }, () => this.mcpStatus(ids[0]));
        resolve({ ok: true });
      });
      if (!sent) { clearTimeout(timer); resolve({ ok: false, message: "no-live" }); }
    });
  }

  // MCP のつながりを MCP_RETRY ごとに読み直しはじめる（眠っているセッションは、起きたときに読む）
  watchMcp() {
    clearInterval(this.mcpTimer);
    this.mcpTimer = setInterval(() => this.mcpRefresh(), MCP_RETRY);
    this.mcpTimer.unref?.();
    return this;
  }

  stopAll() {
    clearInterval(this.mcpTimer);
    this.pending.clear();
    for (const p of this.procs.values()) { p.quiet = true; p.h.kill(); }
  }
}
