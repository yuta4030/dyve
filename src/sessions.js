// セッション：一つの仕事を受け持つ Claude Code の会話。セッションごとに Claude Code を起こしっぱなしにし（-p と stream-json の入出力）、
// 発言は届いたらすぐ流し込む。動いている途中に届いた発言も、Claude Code が道具の合間に読む（差し込み）。
// しばらく使わなければ閉じ、次に話しかけられたら --resume で同じ会話を起こし直す。同時に動いている（答えている途中の）セッションは slots まで
import { readImage } from "./images.js";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { cancelable, rewindable, shown } from "./state.js";
import { withUser, userPart } from "./user.js";

const PROMPT = fileURLToPath(new URL("../prompts/セッション.md", import.meta.url));
// 答え終えてから、この間だれも話しかけなければ閉じる（ミリ秒）
const IDLE = 10 * 60 * 1000;

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// 起こすときの引数。発言は標準入力に stream-json で一通ずつ流す
// 道具は絞らない。人に聞かずに進め、危ない操作だけを Claude Code の判定（auto）が止める
// mcp：dyve が貸す道具の口の URL（あれば --mcp-config で足し、その道具だけは聞かずに使えるようにする）
// resumeAt：巻き戻したとき、その答えまでで会話を切り、枝分かれさせて続ける
export function claudeArgs({ prompt, resume = null, resumeAt = null, model = null, mcp = null }) {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    // 渡した発言を ID 付きで返してもらう（ファイルをその時点に戻すときの目印）
    "--replay-user-messages",
    ...(resume ? ["--resume", resume] : []),
    ...(resume && resumeAt ? ["--resume-session-at", resumeAt, "--fork-session"] : []),
    "--append-system-prompt", prompt,
    ...(model ? ["--model", model] : []),
    "--permission-mode", "auto",
    ...(mcp ? ["--mcp-config", JSON.stringify({ mcpServers: { dyve: { type: "http", url: mcp } } }), "--allowedTools", "mcp__dyve__ask", "mcp__dyve__state", "mcp__dyve__done"] : []),
  ];
}

// 本物の起こし方：job { args, cwd } と、出来事（stream-json の一行ずつ）を受ける emit
// 返すもの：{ done: Promise<{ code, stderr }>, write(content)（発言を一通流す。文か、文と画像の並び）, end()（閉じる）, kill() }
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

// claude が動くかを確かめる。動かなければ、どうすればよいかを返す（動けば null）
export function claudeMissing(cmd, run = spawnSync) {
  const r = run(cmd, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!r.error && r.status === 0) return null;
  return `Claude Code（${cmd}）が動きません${r.error ? `（${r.error.code || r.error.message}）` : ""}。入れてログインしてから立て直してください：https://docs.claude.com/en/docs/claude-code/setup`;
}

// rate_limit_event の中身から、記録に置く利用枠（使った割合は 1% 刻みにまるめる）
export function quotaOf(info) {
  const w = info?.unifiedWindows ?? {};
  const pct = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  return { five: pct(w.five_hour?.utilization), fiveAt: w.five_hour?.resetsAt ?? null, week: pct(w.seven_day?.utilization), weekAt: w.seven_day?.resetsAt ?? null, status: info?.status ?? "allowed" };
}

// ほかのセッションの一覧（一行）。一覧に出ているものだけ、新しいほうから 8 つ
export function rosterOf(state, self) {
  const others = shown(state).filter((x) => x.id !== self).slice(-8).reverse();
  if (!others.length) return "ほかのセッションはない";
  const last = (x) => clip(oneLine(x.last).replace(/[［］]/g, ""), 60);
  return `ほかのセッション：${others.map((x) => `${x.sym}「${x.name}」${x.last ? `（最後：${last(x)}）` : ""}`).join("／")}`;
}

// 道具を使ったことの一行（「Read README.md」など）
export function toolLine(name, input = {}) {
  const arg = input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.command ?? input.description ?? "";
  return clip(oneLine(`${name} ${typeof arg === "string" ? arg : ""}`), 120);
}

// 発言の文（清書したものがあれば）。「それ」が指すものがあれば元の文のまま添え、分けて届けたなら受け持つところを添える
export function withPointed(state, q) {
  if (!q) return "";
  const text = q.fair ?? q.text;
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
  constructor({ log, spawn, room, model = null, slots = 3, prompt = null, idle = IDLE, user = null, mcpUrl = null, restore = null, images = null }) {
    Object.assign(this, { log, spawn, room, model, slots, idle, user, mcpUrl, restore, images });
    this.prompt = prompt ?? fs.readFileSync(PROMPT, "utf8").trim();
    this.pending = new Map(); // セッション -> 空きを待っている発言（動いているセッションが slots に達しているとき）
    this.procs = new Map(); // セッション -> 起きている Claude Code { h, busy, says（いまのターンで渡した発言）, stopped, quiet, timer }
  }

  // 新しいセッション。返すのはその番号
  open(name) {
    const id = Math.max(0, ...this.log.state.sessions.map((x) => x.id)) + 1;
    // 起きる場所は、開いたときの場所で決める（あとで人が場所を変えても、続きは同じ場所で）
    this.log.add("open", { session: id, name, room: this.log.state.room ?? this.room });
    return id;
  }

  busy() {
    return [...this.procs.values()].filter((p) => p.busy).length;
  }

  // 発言を渡す。答えている途中なら、そのまま差し込む。空きがなければ待たせる
  send(session, say) {
    if (!this.log.state.sessions.some((x) => x.id === session)) return false;
    if (this.procs.get(session)?.busy || this.busy() < this.slots) this.deliver(session, [say]);
    else {
      if (!this.pending.has(session)) this.pending.set(session, []);
      this.pending.get(session).push(say);
    }
    return true;
  }

  pump() {
    for (const [session, says] of this.pending) {
      if (this.busy() >= this.slots) return;
      this.pending.delete(session);
      this.deliver(session, says);
    }
  }

  deliver(session, says) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    const p = this.procs.get(session) ?? this.wake(session);
    clearTimeout(p.timer);
    // 清書したものがあればそれを渡す
    const text = says.map((id) => withPointed(this.log.state, this.log.state.said.find((r) => r.id === id))).filter(Boolean).join("\n\n");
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
    const head = `［dyve：このセッションは ${x.sym}「${x.name}」。${rosterOf(this.log.state, session)}］${asked}${renewed}`;
    // 貼った画像は、文のあとに画像として添える
    const images = says.flatMap((id) => this.log.state.said.find((r) => r.id === id)?.images ?? []).map((n) => readImage(this.images, n)).filter(Boolean);
    p.h.write(images.length
      ? [{ type: "text", text: `${head}\n\n${text}` }, ...images.map((m) => ({ type: "image", source: { type: "base64", media_type: m.type, data: m.data.toString("base64") } }))]
      : `${head}\n\n${text}`);
  }

  // Claude Code を起こす（前の会話があれば --resume で引き継ぐ）
  wake(session) {
    const x = this.log.state.sessions.find((y) => y.id === session);
    const p = { busy: false, says: [], sent: [], stopped: false, quiet: false, timer: null, claude: x.claude };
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
      // サブエージェントの中の出来事：道具だけを、呼んだ側の一行の下に出す（文は返事ではないので出さない）
      // 動いているあいだも画面が止まって見えないように
      if (ev.type === "assistant" && ev.parent_tool_use_id) {
        const sub = p.agents?.get(ev.parent_tool_use_id) ?? "サブエージェント";
        for (const c of ev.message?.content ?? []) if (c.type === "tool_use") this.log.add("step", { session, what: "tool", text: toolLine(c.name, c.input), sub });
      }
      if (ev.type === "assistant" && !ev.parent_tool_use_id) {
        if (ev.uuid) p.mark = ev.uuid;
        // 答え終えたあとに、差し込まれた発言でまた動きだしたら、動いていることにする
        if (!p.busy) { p.busy = true; this.log.add("turn", { session, says: [] }); }
        for (const c of ev.message?.content ?? []) {
          if (c.type === "text" && c.text.trim()) this.log.add("step", { session, what: "text", text: c.text.trim() });
          if (c.type === "tool_use") {
            // サブエージェントを呼んだら、その中の出来事に付ける名前を覚える
            if ((c.name === "Agent" || c.name === "Task") && c.id) (p.agents ??= new Map()).set(c.id, clip(oneLine(c.input?.description || c.input?.subagent_type || "サブエージェント"), 30));
            this.log.add("step", { session, what: "tool", text: toolLine(c.name, c.input) });
          }
        }
      }
      // 利用枠は、変わったときだけ記録に置く
      if (ev.type === "rate_limit_event") {
        const q = quotaOf(ev.rate_limit_info), cur = this.log.state.quota;
        if (!cur || ["five", "fiveAt", "week", "weekAt", "status"].some((k) => cur[k] !== q[k])) this.log.add("quota", q);
      }
      // ターンの終わり。プロセスは起こしたまま、次の発言を待つ
      if (ev.type === "result" && !p.stopped) {
        p.busy = false;
        p.says = [];
        this.log.add("end", ev.is_error
          ? { session, claude: p.claude, error: oneLine(ev.result || ev.subtype || "失敗した") }
          : { session, claude: p.claude, result: String(ev.result ?? "").trim(), mark: p.mark });
        this.rest(session, p);
        this.pump();
      }
    };
    // 起きたときに読んだ書き足し（ターンごとに読み直して、変わっていたら知らせる）
    p.userNote = userPart(this.user, "セッション");
    p.h = this.spawn({ args: claudeArgs({ prompt: withUser(this.prompt, this.user, "セッション"), resume: x.claude, resumeAt: x.resumeAt, model: this.model, mcp: this.mcpUrl?.(session) ?? null }), cwd: x.room ?? this.room }, emit);
    this.procs.set(session, p);
    p.h.done.then(({ code, stderr }) => {
      clearTimeout(p.timer);
      if (this.procs.get(session) === p) this.procs.delete(session);
      if (p.stopped) this.log.add("end", { session, claude: p.claude, stopped: true, mark: p.mark });
      // 答えている途中で落ちたら、そうとわかるように終わらせる（しばらく使わなくて閉じたときは何も書かない）
      else if (p.busy && !p.quiet) this.log.add("end", { session, claude: p.claude, error: stderr?.trim() ? clip(oneLine(stderr.trim().split("\n").at(-1)), 200) : `結果を出さずに終わった（終了コード ${code}）` });
      this.pump();
    });
    return p;
  }

  // 答え終えたら、しばらく待って閉じる（次に話しかけられたら起こし直す）
  rest(session, p) {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => { if (!p.busy) { p.quiet = true; p.h.end(); } }, this.idle);
    p.timer.unref?.();
  }

  // 人が止める：答えている途中なら止め、待たせていた発言も渡さない。続きを話せば --resume で起き直す
  stop(session) {
    this.pending.delete(session);
    const p = this.procs.get(session);
    if (p?.busy) {
      p.stopped = true;
      p.h.kill();
      return true;
    }
    const x = this.log.state.sessions.find((y) => y.id === session);
    if (x?.status === "idle") this.log.add("end", { session, stopped: true });
    return !!x;
  }

  // 発言をセッションから引き上げる：空きを待っているなら外し、いま答えているところなら止める
  withdraw(say) {
    for (const [session, q] of this.pending) {
      const i = q.indexOf(say);
      if (i < 0) continue;
      q.splice(i, 1);
      if (!q.length) this.pending.delete(session);
      return;
    }
    for (const [session, p] of this.procs) if (p.busy && p.says.includes(say)) return void this.stop(session);
  }

  // 取り消す：まだ答え終えていない発言だけ
  cancel(say) {
    const s = this.log.state.said.find((p) => p.id === say);
    if (!cancelable(s)) return false;
    this.withdraw(say);
    this.log.add("cancel", { say });
    return true;
  }

  // 届け先を付け替える。to はセッションの番号か "new"（発言から名前を付けて新しく起こす）
  move(say, to) {
    const s = this.log.state.said.find((p) => p.id === say);
    if (!s || s.canceled) return false;
    if (to !== "new" && !shown(this.log.state).some((x) => x.id === to)) return false;
    if (to === s.session) return true;
    if (s.session != null && !s.done) this.withdraw(say);
    const target = to === "new" ? this.open(clip(oneLine(s.text), 20)) : to;
    this.log.add("route", { say, session: target });
    this.send(target, say);
    return true;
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

  stopAll() {
    this.pending.clear();
    for (const p of this.procs.values()) { p.quiet = true; p.h.kill(); }
  }
}
