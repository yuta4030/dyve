#!/usr/bin/env node
// Claude Code のふりをする小さなスクリプト。外につながず、決まった返事を返す（serve --claude にこれを渡して、通しで確かめる）
//   --version：版を出す
//   --json-schema：係。発言ごとに届け先を返す（「独り言」「うーん」で始まれば none、「続き」を含めば最後のセッション、ほかは new）。
//     「／」を含めば、区切りごとに new で分ける
//     「新規…それ」は new で、直前の発言を ref に（「A の答え」を含めば A を from に）
//     「それぞれ」を含めば、dyve の ask で分けるかを人に聞いて ask を返す。人の答えが付いていれば、それが「一つで」なら new 一つ、ほかは「／」で分ける
//     「係」で始まるか「どうなってる」を含めば self（係が答える）
//   --json-schema が order の形：計画のエージェント。やるだけのパネルを並んでいる順の逆に流す
//   --json-schema が answer の形：係の答え。渡されたセッションの記号ごとに「- A：<状態>」を並べ、最後に問いを添える
//   それ以外：セッション。発言は標準入力に stream-json で届く（下の session を見る）。答えには uuid を付ける。
//     --resume-session-at で起きたら、最初の答えに「（<ID> から）」と付ける。--replay-user-messages なら、渡された発言を ID 付きで返す
//   「書いて」を含むと、道具は Read ではなく Write にする（ファイルを書いたことにする）
//   人が止める（control_request の interrupt）と、いまのターンをやめて error_during_execution の結果を出す
//   答えには usage を、結果には窓の大きさ（modelUsage）を付ける。道具には結果を返す
//   --rewind-files：ファイルを戻すふり（作業場の rewound.txt に、会話の ID と発言の ID を書く）
const args = process.argv.slice(2);
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const out = (j) => process.stdout.write(JSON.stringify(j) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readAll = () => new Promise((ok) => { let s = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => (s += c)).on("end", () => ok(s)); });

if (args.includes("--version")) {
  process.stdout.write("0.0.0 (fake)\n");
  process.exit(0);
}

// dyve が貸す道具（MCP）を呼ぶ。--mcp-config の URL に tools/call を送る
async function callTool(name, args) {
  const conf = after("--mcp-config");
  if (!conf) return;
  const url = JSON.parse(conf).mcpServers.dyve.url;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
}

async function kakari() {
  const prompt = await readAll();
  const syms = [...prompt.matchAll(/^- ([A-Z]+)「/gm)].map((m) => m[1]);
  const block = prompt.split("新しい発言：\n")[1] ?? "";
  const says = [];
  for (const m of block.matchAll(/^- (\d+)(?:（([A-Z]+) を覗いていた）)?：(.*)(?:\n  （係の問い「.*」への人の答え：(.*)）)?$/gm)) {
    const id = Number(m[1]), peek = m[2], text = m[3], answered = m[4];
    if (/それぞれ/.test(text) && !answered) {
      await callTool("ask", { say: id, title: "分けますか", why: "済んだ報告に見える", options: [{ label: "分ける" }, { label: "一つで", recommended: true }] });
      says.push({ id, to: "ask" });
    }
    else if (/それぞれ/.test(text) && answered === "一つで") says.push({ id, to: "new", name: "まとめて" });
    else if (/^(うーん|独り言)/.test(text)) says.push({ id, to: "none" });
    else if (/^係|どうなってる/.test(text)) says.push({ id, to: "self" });
    else if (peek && /それ|あと/.test(text)) says.push({ id, to: peek });
    else if (/続き/.test(text) && syms.length) says.push({ id, to: syms.at(-1) });
    else if (/新規.*それ/.test(text)) {
      const prev = [...(prompt.split("直前の発言：\n")[1] ?? "").matchAll(/^- (\d+)（/gm)].map((m) => Number(m[1])).at(-1);
      const from = text.match(/([A-Z]+) の答え/)?.[1];
      says.push({ id, to: "new", name: "それ", ...(prev && !from ? { ref: [prev] } : {}), ...(from ? { from } : {}) });
    }
    else if (text.includes("／")) for (const part of text.split("／")) says.push({ id, to: "new", name: part.trim().slice(0, 10) });
    else says.push({ id, to: "new", name: text.slice(0, 10) });
  }
  await sleep(Number(process.env.FAKE_KAKARI_MS ?? 10));
  const json = { says };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(json), structured_output: json }));
}

// セッション：stream-json で届く発言を一通ずつ読む。答えている途中に届いた発言は、道具の合間に読んで同じターンで答える（本物と同じ）。
// 「ゆっくり」を含むと、出来事のあいだを少しあける。「失敗」を含むと結果を出さずに終わる
async function session() {
  // --fork-session なら、続きでも新しい会話の ID にする
  const id = after("--resume") && !args.includes("--fork-session") ? after("--resume") : `fake-${process.pid}-${Date.now()}`;
  const at = after("--resume-session-at");
  let n = 0;
  let turns = after("--resume") ? 1 : 0, buf = "", closed = false, working = false, abort = false;
  const queue = [];
  const say = (text) => out({ type: "assistant", uuid: `${id}-m${++n}`, message: { role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 3, cache_read_input_tokens: 12000 + 1000 * turns, output_tokens: 40 } }, parent_tool_use_id: null, session_id: id });
  // 止められていたら、ターンをやめて結果を出す（本物の interrupt と同じ形）
  const stopped = () => {
    if (!abort) return false;
    abort = false;
    out({ type: "result", subtype: "error_during_execution", is_error: true, session_id: id });
    return true;
  };
  // dyve が頭に添える［dyve：…］の行（記号と名前・画面に出ている質問）は読み飛ばす
  const take = () => queue.splice(0).map((t) => t.trim().replace(/^(［dyve：[^\n]*］(\n|$))+\n?/, ""));
  out({ type: "system", subtype: "init", session_id: id, cwd: process.cwd(), permissionMode: after("--permission-mode") });
  const work = async () => {
    if (working) return;
    working = true;
    while (queue.length) {
      // dyve が頭に添えた頼み（実施に移した・実施の番が来た）は、読み飛ばす前に拾う
      const raw = queue.join("\n");
      const asked = take();
      const slow = asked.some((t) => /ゆっくり/.test(t)) ? Number(process.env.FAKE_SLOW_MS ?? 800) : 0;
      if (asked.some((t) => /失敗/.test(t))) {
        process.stderr.write("fake: 失敗した\n");
        process.exit(2);
      }
      out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.21, resetsAt: 1795602000 }, seven_day: { utilization: 0.39, resetsAt: 1795680000 } } } });
      say("調べはじめます。");
      await sleep(slow);
      if (stopped()) continue;
      const write = asked.some((t) => /書いて/.test(t)), tid = `t${++n}`;
      out({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "README を見ればわかる" }, { type: "tool_use", id: tid, name: write ? "Write" : "Read", input: write ? { file_path: "README.md", content: "# 書いた" } : { file_path: "README.md" } }] }, parent_tool_use_id: null, session_id: id });
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: write ? "書いた" : "# README の中身" }] }, parent_tool_use_id: null, session_id: id });
      await sleep(slow);
      if (stopped()) continue;
      // 道具の合間に届いた発言は、このターンで一緒に答える
      asked.push(...take());
      const first = asked[0].split("\n")[0];
      // 実施に移された：spec と見込みを知らせる。実施のセッションとして起こされた：終えたと言う
      if (/「実施に移す」にした/.test(raw)) await callTool("ready", { minutes: 40, tokens: 50000, spec: "料金表を三社分まとめる" });
      if (/あなたは実施のセッション/.test(raw)) await callTool("done", { surprise: "思ったより表が多かった" });
      // 「選ばせて」と頼まれたら、dyve の道具で質問と木を出す
      if (/選ばせて/.test(first)) {
        out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "mcp__dyve__ask", input: {} }] }, parent_tool_use_id: null, session_id: id });
        await callTool("ask", { questions: [{ title: "案", why: "値段が違う", options: [{ label: "甲", effect: "安い", recommended: true }, { label: "乙", effect: "速い" }] }, { title: "時期", multi: true, options: [{ label: "今月" }, { label: "来月" }] }] });
        await callTool("plan", { items: [{ text: "人数を決める", status: "done", note: "8 人にした（会話で決めた）" }, { text: "案を選ぶ", status: "plan", ask: 1 }] });
      }
      let answer = /選ばせて/.test(first) ? "候補は甲と乙です。どちらにしますか？" : `「${first.slice(0, 30)}」の答えは 42 です。${turns ? "（続き）" : ""}`;
      // dyve が添えた「指しているもの」は、何を受け取ったか答えに出す
      const pointed = asked[0].match(/^人の前の発言：(.*)$/m)?.[1];
      if (pointed) answer += `（指しているもの：${pointed}）`;
      // 巻き戻して起きたときは、どこから続けたかを答えに出す
      if (at && turns === 1) answer += `（${at} から）`;
      if (asked.length > 1) answer += `（途中で：${asked.slice(1).map((t) => t.split("\n")[0]).join("／")}）`;
      turns++;
      say(answer);
      out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: id, total_cost_usd: 0.001, modelUsage: { fake: { contextWindow: 200000 } } });
    }
    working = false;
    if (closed) process.exit(0);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const j = JSON.parse(line);
        // 制御の頼み：interrupt と mcp_status（つながっている MCP はない）を受け、答える（ほかは読み流す）
        if (j.type === "control_request") {
          if (j.request?.subtype === "interrupt") { abort = working; out({ type: "control_response", response: { subtype: "success", request_id: j.request_id } }); }
          if (j.request?.subtype === "mcp_status") out({ type: "control_response", response: { subtype: "success", request_id: j.request_id, response: { mcpServers: [] } } });
          continue;
        }
        // 画像を添えた発言は、文のあとに枚数を書いたことにする
        const c = j.message.content;
        const text = typeof c === "string" ? c : c.filter((x) => x.type === "text").map((x) => x.text).join("") + (c.some((x) => x.type === "image") ? `［画像 ${c.filter((x) => x.type === "image").length} 枚］` : "");
        queue.push(text);
        // 渡された発言を ID 付きで返す（本物の --replay-user-messages と同じ）
        if (args.includes("--replay-user-messages")) out({ type: "user", uuid: `${id}-u${++n}`, message: { role: "user", content: text }, parent_tool_use_id: null, session_id: id });
      } catch {}
    }
    work();
  });
  process.stdin.on("end", () => { closed = true; if (!working) process.exit(0); });
}

// ファイルを戻す：本物の代わりに、どの会話のどの発言の時点に戻したかを作業場の rewound.txt に書いて終わる
if (args.includes("--rewind-files")) {
  (await import("node:fs")).writeFileSync("rewound.txt", `${after("--resume")} ${after("--rewind-files")}`);
  process.exit(0);
}
// 係の答え：ボードの一覧から記号と状態を拾って並べる
async function answer() {
  const prompt = await readAll();
  const lines = [...prompt.matchAll(/^- ([A-Z]+)「[^」]*」([^・\n（]+)/gm)].map((m) => `- ${m[1]}：${m[2]}`);
  const asked = prompt.split(/人の問い[^\n]*：\n/)[1]?.trim() ?? "";
  await sleep(Number(process.env.FAKE_KAKARI_MS ?? 10));
  const json = { answer: [...lines, `（問い：${asked}）`].join("\n") };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(json), structured_output: json }));
}

// 計画のエージェント：やるだけのパネルを、並んでいる順の逆に流す（順番が効いたかを見分けられるように）。理由は「後から来た」
async function planner() {
  const prompt = await readAll();
  const ready = (prompt.split("やるだけ（流す順を決めるもの）：\n")[1] ?? "").split("\n\n")[0];
  const syms = [...ready.matchAll(/^- ([A-Z]+)「/gm)].map((m) => m[1]).reverse();
  const json = { order: syms.map((sym) => ({ sym, why: "後から来た" })), note: syms.length ? `順：${syms.join("→")}` : "" };
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(json), structured_output: json }));
}

const schema = args.includes("--json-schema") ? JSON.parse(after("--json-schema")) : null;
if (schema?.properties?.answer) answer();
else if (schema?.properties?.order) planner();
else if (args.includes("--json-schema")) kakari();
else session();
