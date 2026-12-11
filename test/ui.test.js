import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../src/ui.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
const fn = (name) => new Function(`${html.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}$`, "m"))[0]}; return ${name};`)();

test("外のものを読まない（CDN・フォント・外の画像）", () => {
  assert.doesNotMatch(html, /(src|href)\s*=\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /@import|url\(\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /<script\s+src/i);
});

test("画面の言葉は L にまとめる", () => {
  assert.match(script, /^const L = \{/m);
  const body = script.slice(script.indexOf("\n};", script.indexOf("const L = {")) + 3).replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(body, /["'`][^"'`\n]*[぀-ヿ一-鿿][^"'`\n]*["'`]/);
  const markup = html.replace(/<style>[\s\S]*?<\/style>|<script[^>]*>[\s\S]*?<\/script>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(markup.replace(/<[^>]*>/g, ""), /[぀-ヿ一-鿿]/);
});

test("ダイアログを出さない・フォーカスを奪わない・音を鳴らさない", () => {
  assert.doesNotMatch(script, /\b(alert|confirm|prompt)\s*\(/);
  // フォーカスを動かすのは keyFocus の中だけで、それを呼ぶのは画面のモードで人が i か / を押したとき、r・R で名前・頼みを直すとき、質問の h/l・Enter で書き添える欄まで来たとき、ジャンプで欄を選んだとき、移る手（⌘K・/）を開いて探す欄へ移り Esc で元の欄へ戻るときだけ
  assert.deepEqual(script.match(/\.focus\s*\(/g), [".focus("]);
  assert.match(script, /^function keyFocus\(el\) \{\n  el\.focus\(\);\n\}$/m);
  assert.equal(script.match(/keyFocus\(/g).length, 7);
  assert.doesNotMatch(script, /autofocus/);
  assert.doesNotMatch(html, /autofocus/);
  assert.doesNotMatch(script, /new Audio|AudioContext|\.play\s*\(|speechSynthesis/);
  assert.doesNotMatch(script, /scrollIntoView/);
});

test("web のリンクは別ウィンドウ一枚を名前で使い回す", () => {
  assert.match(script, /window\.open\(url, "dyve-view", "popup/);
});

test("ボタンは文字で作らない（アイコンか、チップ）", () => {
  // 中身がいきなり言葉のボタン（L の言葉や地の文字）を探す。チップ（pill・qref）は短い名前を持ってよい
  const text = [...script.matchAll(/<button(?![^>]*class="[^"]*\b(?:pill|qref)\b)[^>]*>(\$\{esc\(L\.|[^<$\s])/g)].map((m) => m[0]);
  assert.deepEqual(text, []);
  assert.doesNotMatch(script, /\$\("\[data-(?:reset|undo|history)\]"\)\.textContent/);
});

test("ジャンプの札：同じ長さで、どれも別の札の頭にならない", () => {
  const hintLabels = fn("hintLabels");
  assert.deepEqual(hintLabels(3, "abc"), ["a", "b", "c"]);
  const l = hintLabels(5, "abc");
  assert.equal(new Set(l).size, 5);
  assert.ok(l.every((x) => x.length === 2));
  assert.deepEqual(hintLabels(0, "abc"), []);
});

test("幅と右のパネルはブラウザに覚え、読めなくても既定の幅で描く", () => {
  assert.match(script, /try \{ return JSON\.parse\(localStorage\.getItem\("dyve\.layout"\)\) \?\? \{\}; \} catch \{ return \{\}; \}/);
  assert.match(script, /try \{ localStorage\.setItem\("dyve\.layout"/);
  assert.match(html, /data-split="chat"/);
  assert.match(script, /data-split="side"/);
  assert.match(script, /data-side aria-pressed/);
});

test("Enter で置く。Shift+Enter と IME の変換確定では置かない", () => {
  const isSendKey = fn("isSendKey");
  assert.equal(isSendKey({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }), true);
  assert.equal(isSendKey({ key: "Enter", shiftKey: true, isComposing: false, keyCode: 13 }), false);
  assert.equal(isSendKey({ key: "Enter", shiftKey: false, isComposing: true, keyCode: 229 }), false);
  assert.equal(isSendKey({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 }), false);
});

test("マイク：ブラウザの音声認識で聞きつづけ、確定したら設定に合わせて置く", () => {
  assert.match(script, /window\.SpeechRecognition \|\| window\.webkitSpeechRecognition/);
  assert.match(script, /continuous = true/);
  assert.match(script, /interimResults = true/);
  // 区切りごとにすぐ置くか、間があくまでためるか
  assert.match(script, /state\.settings\?\.send === "each"\) input\.send\(\); else input\.arm\(\)/);
  // 止めたら、ためていたものをすぐ置く
  assert.match(script, /stop\(\) \{[\s\S]*?input\.send\(\)/);
  // 音声認識のない環境ではボタンを出さない
  assert.match(html, /<button id="mic"[^>]*hidden/);
});

test("声は間があいたら置き、打ったものは Enter まで待つ", () => {
  assert.match(script, /const PAUSE = \d+/);
  assert.match(script, /compositionstart/);
  assert.match(script, /lastKey/);
});

test("返ってきた文の最初の一行", () => {
  const headOf = fn("headOf");
  assert.equal(headOf("## 結論\n\n本文"), "本文");
  assert.equal(headOf("## 結論だけ"), "結論だけ");
  assert.equal(headOf("\n- **月 20 ドル**です\n詳細"), "**月 20 ドル**です");
  assert.equal(headOf(""), "");
});

// 画面の関数を取り出して、まとめて動かす（esc と inline と md）
const grab = (name) => html.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}$`, "m"))[0];
const mdOf = (rules = []) => new Function(`const esc = ${html.match(/^const esc = (.*);$/m)[1]};
const L = { copyCode: "c", run: "r", running: "…", exit: (c) => "exit " + c, to: (s, n) => "→ " + s + " " + n, ran: (c) => "ran " + c, runNext: "next" };
let state = { sessions: [] }, symMap = null, symOf = null;
const ses = (id) => state.sessions.find((x) => x.id === id);
const runs = new Map();
const runKey = ${html.match(/^const runKey = (.*);$/m)[1]};
let runSid = null;
const withSid = ${html.match(/^const withSid = (.*);$/m)[1]};
const ranMemo = new Map();
const RAN = ${html.match(/^const RAN = (.*);$/m)[1]};
const pressed = ${html.match(/^const pressed = (.*);$/m)[1]};
let runNext = null;
const withNext = ${html.match(/^const withNext = (.*);$/m)[1]};
const SHELL = ${html.match(/^const SHELL = (.*);$/m)[1]};
const FILE = ${html.match(/^const FILE = (.*);$/m)[1]};
let LINK_RULES = [];
${["symChips", "linkify", "fileLink", "inline", "inlineText", "ranOf", "nextOf", "shellsOf", "codeBlock", "md", "excerptOf"].map(grab).join("\n")};
return (rules) => { LINK_RULES = rules; return { inline, md, linkify, runs, runKey, withSid, excerptOf, setState: (s) => { state = s; } }; };`)()(rules);

test("文の中の「p:X」「X「名前」」は、いま一覧にある記号だけを、そのパネルを覗く札にする。コードとリンクの中には当てない", () => {
  const { inline, md, setState } = mdOf();
  setState({ sessions: [{ id: 3, sym: "L", name: "出口" }, { id: 4, sym: "H", name: "消えた", hidden: true }] });
  // p:X は記号といまの名前
  assert.equal(inline("p:L に答える"), '<span class="symchip" data-go="3" role="link" title="→ L 出口"><b>L</b>出口</span> に答える');
  assert.match(inline("L「出口の設定」に答える"), /^<span class="symchip" data-go="3" role="link" title="→ L 出口"><b>L<\/b>出口の設定<\/span>に答える$/);
  // 一覧にない記号・英字の語の一部・形の違うものは、そのまま
  assert.equal(inline("p:H と H「消えた」と PR「12」と AL「x」と ap:L と p:LL"), "p:H と H「消えた」と PR「12」と AL「x」と ap:L と p:LL");
  assert.doesNotMatch(inline("L の朝会"), /symchip/);
  // コードとリンクの中は、そのまま
  assert.equal(inline("`p:L` と `L「出口」`"), "<code>p:L</code> と <code>L「出口」</code>");
  assert.doesNotMatch(inline("[p:L](https://example.com/p:L)"), /symchip/);
  assert.match(md("- p:L で続ける"), /<li><span class="symchip" data-go="3"/);
  assert.doesNotMatch(md("```\np:L\n```"), /symchip/);
});

test("マークダウン：一行の中", () => {
  const { inline } = mdOf();
  assert.equal(inline("**月 20 ドル**と `a<b` と *少し*"), "<b>月 20 ドル</b>と <code>a&lt;b</code> と <i>少し</i>");
  assert.equal(inline("[出典](https://example.com/a?b=1&c=2)"), '<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener">出典</a>');
  // http と https のほかはリンクにしない。属性を閉じさせない
  assert.doesNotMatch(inline("[x](javascript:alert(1))"), /<a/);
  assert.doesNotMatch(inline('[x](https://a.example/"onmouseover=")'), /"onmouseover/);
  assert.equal(inline("<script>"), "&lt;script&gt;");
  assert.equal(inline("2 * 3 * 4"), "2 * 3 * 4");
});

test("マークダウン：塊", () => {
  const { md } = mdOf();
  assert.equal(md("## 結論\n本文の一行目\n二行目"), "<h4>結論</h4><p>本文の一行目<br>二行目</p>");
  assert.equal(md("- a\n- **b**\n\n1. x\n2. y"), "<ul><li>a</li><li><b>b</b></li></ul><ol><li>x</li><li>y</li></ol>");
  assert.match(md("```js\nif (a < b) {}\n```"), /<div class="code">.*data-copy-code.*<pre><code>if \(a &lt; b\) \{\}<\/code><\/pre><\/div>/);
  assert.doesNotMatch(md("```js\nx\n```"), /data-run/);
  assert.equal(md("| 名前 | 数 |\n|---|---:|\n| 甲 | 3 |"), "<table><thead><tr><th>名前</th><th>数</th></tr></thead><tbody><tr><td>甲</td><td>3</td></tr></tbody></table>");
  assert.equal(md("> 引用\n\n---"), "<blockquote><p>引用</p></blockquote><hr>");
});

test("大きいカードの中身：はじめの何行か", () => {
  const { excerptOf } = mdOf();
  // 見出しは太く、箇条書きは「•」で字下げを残し、コードの塊と表の区切りは外す
  assert.equal(excerptOf("## 結論\n**月払い**にする\n- 安い\n  - 年 2 割\n1. 決める\n```js\nx()\n```\n|a|\n|---|\n> 引用"),
    "<b>結論</b>\n<b>月払い</b>にする\n• 安い\n　• 年 2 割\n1. 決める\n|a|\n引用");
});

test("マークダウン：入れ子の箇条書き", () => {
  const { md } = mdOf();
  // 字下げが深い行は、すぐ上の項目の中に入る。浅くなれば戻る
  assert.equal(md("- a\n  - a1\n    - a1x\n  - a2\n- b"), "<ul><li>a<ul><li>a1<ul><li>a1x</li></ul></li><li>a2</li></ul></li><li>b</li></ul>");
  // 番号つきの下に箇条書き、タブの字下げ
  assert.equal(md("1. 一\n\t- い\n2. 二"), "<ol><li>一<ul><li>い</li></ul></li><li>二</li></ol>");
  // 項目の下の字下げた行は続き。空行をはさんでも、次が箇条書きなら同じ一覧
  assert.equal(md("- a\n  続き\n\n- b\n\n本文"), "<ul><li>a<br>続き</li><li>b</li></ul><p>本文</p>");
});

test("シェルのコードの塊には実行のボタンを付け、押した結果をその下に出す", () => {
  const { md, runs, runKey, withSid } = mdOf();
  assert.match(md("```sh\nls -la\n```"), /data-run/);
  assert.match(md("```bash\nls\n```"), /data-run/);
  runs.set(runKey(1, "ls"), { code: 2, out: "<なし>" });
  const h = withSid(1, () => md("```sh\nls\n```"));
  assert.match(h, /run-out bad/);
  assert.match(h, /exit 2/);
  assert.match(h, /&lt;なし&gt;/);
  // ほかのセッションの同じコマンドには出さない
  assert.doesNotMatch(withSid(2, () => md("```sh\nls\n```")), /run-out/);
  assert.doesNotMatch(md("```sh\nls\n```"), /run-out/);
});

test("押したシェルの塊には済の印（記録に残った結果から。読み直しても消えない）、塊が二つ以上なら次に押すものに矢印", () => {
  const { md, runs, runKey, withSid, setState } = mdOf();
  const steps = "```sh\na\n```\n```sh\nb\n```\n```sh\nc\n```";
  const marks = (h) => [...h.matchAll(/<div class="code( done| next)?">/g)].map((m) => (m[1] ?? "").trim() || "-");
  setState({ sessions: [{ id: 1, flow: [] }] });
  // まだ一つも押していなければ最初が次
  assert.deepEqual(marks(withSid(1, () => md(steps))), ["next", "-", "-"]);
  // 押した結果はセッションへの発言として流れに残る（runReport の形）。そこから済を拾い、その次を次にする
  setState({ sessions: [{ id: 1, flow: [{ who: "human", text: "ターミナルで実行した結果（終了コード 0）\n\n````sh\nb\n````\n\n````\nok\n````\n" }] }] });
  const h = withSid(1, () => md(steps));
  assert.deepEqual(marks(h), ["-", "done", "next"]);
  assert.match(h, /title="ran 0"/);
  // 画面で動いているものは済にしない（結果が下に出る）。一つだけの塊には次の印を出さない
  runs.set(runKey(1, "c"), { busy: true });
  assert.deepEqual(marks(withSid(1, () => md(steps))), ["-", "done", "-"]);
  assert.deepEqual(marks(withSid(2, () => md("```sh\nz\n```"))), ["-"]);
});

test("リンク：URL と利用者の決まりに当てはまる言葉を押せるようにする。コードやリンクの中には当てない", () => {
  const { inline } = mdOf([{ re: /[A-Z][A-Z0-9]+-\d+/g, url: "https://x.atlassian.net/browse/$0" }]);
  assert.equal(inline("PROJ-12 を見て"), '<a href="https://x.atlassian.net/browse/PROJ-12" target="_blank" rel="noopener">PROJ-12</a> を見て');
  assert.equal(inline("`PROJ-12`"), "<code>PROJ-12</code>");
  assert.equal(inline("[票](https://a.example/PROJ-1)"), '<a href="https://a.example/PROJ-1" target="_blank" rel="noopener">票</a>');
  assert.equal(inline("詳しくは https://a.example/x?y=1&z=2。"), '詳しくは <a href="https://a.example/x?y=1&amp;z=2" target="_blank" rel="noopener">https://a.example/x?y=1&amp;z=2</a>。');
  // 括弧の中を差し込む
  const g = mdOf([{ re: /#(\d+)/g, url: "https://github.com/o/r/issues/$1" }]).inline;
  assert.match(g("#42 を直す"), /href="https:\/\/github\.com\/o\/r\/issues\/42"/);
});

test("手元のファイルの場所を押せるようにする。URL やふつうの言葉には当てない", () => {
  const { inline } = mdOf();
  const link = (h) => [...h.matchAll(/data-open="([^"]*)"(?: data-line="(\d+)")?(?: data-col="(\d+)")?/g)].map((m) => m.slice(1).filter(Boolean).join(":"));
  assert.deepEqual(link(inline("src/server.js:42 を直した")), ["src/server.js:42"]);
  assert.deepEqual(link(inline("`src/ui.html:10:3` と ~/notes/memo.md と /Users/me/a.txt")), ["src/ui.html:10:3", "~/notes/memo.md", "/Users/me/a.txt"]);
  assert.deepEqual(link(inline("README.md:12 を見て")), ["README.md:12"]);
  // 行のないただのファイル名・URL・版・メールは当てない
  assert.deepEqual(link(inline("README.md と https://a.example/b/c.js と v0.13.6 と a@b.example/c.md")), []);
  assert.match(inline("`src/a.js`"), /<a href="#" class="file" data-open="src\/a\.js"><code>src\/a\.js<\/code><\/a>/);
});

test("利用枠の吹き出し：戻る時刻と残り時間", () => {
  const L = { quotaLeft: (h, m) => (h ? `${h} 時間 ${m} 分` : `${m} 分`), quotaDays: (d, h) => `${d} 日 ${h} 時間` };
  const resetOf = new Function("L", `${grab("resetOf")}; return resetOf;`)(L);
  const now = new Date(2026, 10, 25, 13, 47).getTime();
  const at = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).getTime() / 1000;
  assert.deepEqual(resetOf(at(2026, 10, 25, 16, 0), now), ["11/25 16:00", "2 時間 13 分"]);
  assert.deepEqual(resetOf(at(2026, 10, 25, 13, 52), now), ["11/25 13:52", "5 分"]);
  assert.deepEqual(resetOf(at(2026, 10, 28, 15, 47), now), ["11/28 15:47", "3 日 2 時間"]);
  assert.deepEqual(resetOf(at(2026, 10, 25, 13, 0), now)[1], "0 分");
});

test("カード：大きいカードの答えはスクロールして読め、描き直しても位置を保つ。二枚分の質問のカードは左に答え、右に一枚分の質問", () => {
  assert.match(html, /#cards\.big \.card > \.last[^{]*\{[^}]*overflow-y: auto/);
  assert.match(html, /\.card\.pair \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\)/);
  assert.match(html, /\.card\.pair > \.asks \{ grid-column: 2;/);
  assert.match(script, /asking\(x\) && wide > 1 \? " pair" : ""/);
  assert.match(script, /const top = scrolled\.get\(/);
});

test("カード：質問のカードを横にするかは、見えている幅から数え直す（隠れているあいだは前のまま）。縦に重ねる設定もある", () => {
  assert.match(script, /new ResizeObserver\(recountCards\)\.observe\(\$\("#cards"\)\)/);
  assert.match(script, /if \(el\.clientWidth\) cardCols = colsOf\(el\.clientWidth\);/);
  assert.match(script, /state\.settings\?\.pair === "stack" \? 1/);
});

test("カード：大きいカードは計画を全部並べ、人に打ってもらうコマンドは答えの行より先に出す", () => {
  const stepsOf = fn("stepsOf"), cmdsOf = fn("cmdsOf");
  globalThis.esc = (s) => s;
  globalThis.markOf = (it) => `[${it.status}]`;
  globalThis.stepRow = (it) => `<div>[${it.status}]${it.text}</div>`;
  globalThis.SHELL = /^(sh|bash|zsh|shell|console|terminal)$/i;
  globalThis.codeBlock = (lang, text) => `<code>${text}</code>`;
  globalThis.shellsOf = fn("shellsOf");
  globalThis.nextOf = () => null;
  globalThis.withNext = (n, f) => f();
  const plan = [{ text: "済1", status: "done" }, { text: "中2", status: "doing" }, { text: "次3", status: "plan" }, { text: "後4", status: "plan" }];
  assert.doesNotMatch(stepsOf({ plan }), /済1|後4/);
  assert.match(stepsOf({ plan }), /中2[\s\S]*次3/);
  assert.match(stepsOf({ plan }, true), /class="steps all"[\s\S]*済1[\s\S]*中2[\s\S]*次3[\s\S]*後4/);
  assert.equal(stepsOf({ plan: [{ text: "a", status: "done" }] }, true), "");
  const flow = [{ who: "ai", text: "前の答え\n```sh\nold\n```" }, { who: "ai", text: "打って：\n```bash\nnpm i\nnpm test\n```\n```js\nx()\n```" }];
  assert.equal(cmdsOf({ status: "wait", flow }), '<div class="cmds"><code>npm i\nnpm test</code></div>');
  assert.equal(cmdsOf({ status: "run", flow }), "");
  assert.equal(cmdsOf({ status: "wait", flow: [{ who: "ai", text: "```js\nx()\n```" }] }), "");
  assert.match(script, /\$\{cmdsOf\(x\)\}\s*\$\{bodyOf\(x, bigCard\(\) \|\| \(asking\(x\) && wide > 1\)\)/);
  // 待っている項目も、やっている項目と並べる
  assert.match(stepsOf({ plan: [{ text: "済1", status: "done" }, { text: "待2", status: "wait" }, { text: "次3", status: "plan" }] }), /待2[\s\S]*次3/);
  delete globalThis.esc; delete globalThis.markOf; delete globalThis.SHELL; delete globalThis.codeBlock; delete globalThis.stepRow;
});

test("カード：動いているあいだは計画を、止まっていれば答えを先に出し、その下に待っている項目と人がやる次の一つだけ", () => {
  const stepsOf = fn("stepsOf"), bodyOf = fn("bodyOf");
  globalThis.stepsOf = stepsOf;
  globalThis.stepRow = (it) => `<div>[${it.status}${it.who ? `:${it.who}` : ""}]${it.text}</div>`;
  globalThis.inline = (s) => s;
  globalThis.headOf = (s) => s.split("\n")[0];
  globalThis.excerptOf = (s) => s;
  const plan = [{ text: "出す", status: "done" }, { text: "直す", status: "doing" }, { text: "CI", status: "wait", note: "#12" }, { text: "権限を付ける", status: "plan", who: "human" }, { text: "確かめる", status: "plan", who: "human" }];
  const run = bodyOf({ status: "run", plan, last: "途中" });
  assert.match(run, /class="steps"[\s\S]*直す/);
  assert.doesNotMatch(run, /途中/);
  for (const status of ["wait", "done"]) {
    const stopped = bodyOf({ status, plan, last: "出しました\n詳しく" });
    assert.match(stopped, /^<div class="last">出しました<\/div><div class="steps rest"><div>\[wait\]CI<\/div><div>\[plan:human\]権限を付ける<\/div><\/div>$/);
  }
  assert.equal(bodyOf({ status: "done", plan: [{ text: "直す", status: "doing" }], last: "済んだ" }), '<div class="last">済んだ</div>');
  for (const k of ["stepsOf", "stepRow", "inline", "headOf", "excerptOf"]) delete globalThis[k];
});

test("保留：止まっていて、計画が外のものを待っているとき（やっている項目・人がやる項目・質問がない）。点滅は動いているときだけ", () => {
  assert.match(html, /\.mk\.s-doing\.live svg \{ animation: blink/);
  assert.doesNotMatch(html, /\.mk\.s-doing svg \{ animation/);
  const held = new Function(`${html.match(/^const held = [\s\S]*?;$/m)[0]}; return held;`)();
  const plan = (...st) => st.map((status) => ({ text: status, status }));
  assert.equal(held({ status: "done", plan: plan("done", "wait") }), true);
  assert.equal(held({ status: "wait", plan: plan("wait") }), true);
  assert.equal(held({ status: "run", plan: plan("wait") }), false);
  assert.equal(held({ status: "wait", plan: plan("done", "wait", "plan") }), true);
  assert.equal(held({ status: "done", plan: plan("wait", "doing") }), false);
  assert.equal(held({ status: "done", plan: [{ text: "a", status: "wait" }, { text: "b", status: "plan", who: "human" }] }), false);
  assert.equal(held({ status: "wait", plan: plan("wait"), asks: { questions: [{}] } }), false);
  assert.equal(held({ status: "done", plan: plan("done") }), false);
});

test("設定は一覧の上に重ねる一枚：フォーカスは動かさず、歯車・Esc・外を押すと閉じる。プラグを押すと MCP の面", () => {
  assert.match(html, /<div id="prefs" hidden><\/div>/);
  assert.doesNotMatch(html, /<dialog|showModal/);
  assert.match(script, /if \(e\.key === "Escape" && gear && !e\.isComposing\) \{ e\.preventDefault\(\); return closePrefs\(\); \}/);
  assert.match(script, /if \(gear && e\.target\.closest\("main"\)\) return closePrefs\(\);/);
  assert.match(script, /if \(t\("#mcp"\)\) return gear && prefTab === "mcp" \? closePrefs\(\) : openPrefs\("mcp"\);/);
  assert.match(script, /data-mcp-login=/);
  // つなぎ直すボタンは、止めているもののほかはいつでも出す。全部つなぎ直すボタンも
  assert.match(script, /const canRe = \[m, \.\.\.m\.other\]\.some\(\(o\) => o\.status !== "disabled"\);/);
  assert.match(script, /iconBtn\("data-mcp-re-all", ICON\.reconnect, L\.mcpReAll\)/);
  // 振り返り（履歴）は Esc で閉じる
  assert.match(script, /if \(e\.key === "Escape" && hist && peek == null && !e\.isComposing\) \{ e\.preventDefault\(\); hist = false; return render\(\); \}/);
  // 振り返りの段は、セッションごとに最初から最後までを枠で囲む
  assert.match(script, /<span class="sess" data-rx="\$\{x\.id\}"/);
  // セッションを一つ起動し直すボタン：覗いた画面の帯に、答えていないときだけ
  assert.match(script, /iconBtn\(`data-restart="\$\{x\.id\}"`, ICON\.restart, L\.restart, "act"\)/);
  assert.match(script, /\$\{stoppable\(x\) \? stopBtn\(x\) : ""\}\$\{restartBtn\(x\)\}/);
  assert.match(script, /if \(t\("\[data-mcp-re-all\]"\)\) return void post\("\/api\/mcp\/reconnect", \{\}\);/);
});

test("設定は、中身が同じなら描き直さず、描き直しても同じ面なら読んでいた位置を保つ", () => {
  assert.match(script, /if \(html === shownPrefs\) return;/);
  assert.match(script, /el\.querySelector\("\.pbody"\)\.scrollTop = top0;/);
});

test("リンクの決まりは上から当て、設定で並べ替えられる", () => {
  assert.match(script, /data-link-grip="\$\{i\}"/);
  assert.match(script, /linkRows\.splice\(to, 0, row\);/);
  assert.match(script, /data-link-move="\$\{i\}" data-by="-1"/);
  assert.match(script, /\[linkRows\[i\], linkRows\[j\]\] = \[linkRows\[j\], linkRows\[i\]\];/);
});

test("カード：状態のアイコンはタイトルの左、計画の札はタイトルの右。札は全部済んでも残る", () => {
  assert.match(script, /<div class="head">\$\{statusOf\(x\)\}<span class="sym">\$\{esc\(x\.sym\)\}<\/span>\$\{nameOf\(x\)\}\$\{planChip\(x\)\}/);
  const planChip = fn("planChip");
  globalThis.L = { planCount: "計画", planMark: { done: "v", doing: ">", plan: "-" } };
  globalThis.ICON = { st: { done: "D", run: "R" } };
  globalThis.esc = (s) => s;
  assert.equal(planChip({ plan: [] }), "");
  assert.match(planChip({ plan: [{ text: "a", status: "done" }, { text: "b", status: "done" }] }), /class="pc all"[^>]*>D<span>2\/2<\/span>/);
  assert.match(planChip({ plan: [{ text: "a", status: "done" }, { text: "b", status: "doing" }] }), /title="計画\nv a\n> b"/);
  delete globalThis.L; delete globalThis.ICON; delete globalThis.esc;
});

test("計画の「人がやる」項目の印は押せるボタン（iconBtn）。押すとカードを開かずに済みにする・戻す", () => {
  assert.match(script, /if \(human && x && i != null && i >= 0\) return iconBtn\(`data-check="\$\{x\.id\}:\$\{i\}"`/);
  // カードを開く（data-go）より先に拾う
  assert.ok(script.indexOf('closest("[data-check]")') < script.indexOf('closest("[data-go]")'));
  assert.match(script, /post\("\/api\/check", \{ session, index, text: it\.text, done: it\.status !== "done" \}\)/);
});

test("見出しの帯の札は種類ごとにまとめ、まとめたものはチップ（chipBtn）。押すと帯の下に並べ、並べ方はブラウザに覚える", () => {
  assert.match(script, /chipBtn\(`data-info-group="\$\{esc\(g\.key\)\}"/);
  assert.match(script, /layout\.infoAll = !layout\.infoAll; saveLayout\(\)/);
  assert.match(script, /<div class="infopop"/);
});

test("画面のスクリプトは、読み込めば通る（名前のぶつかりなどで止まらない）", async () => {
  const { Script } = await import("node:vm");
  const scripts = [...html.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length);
  for (const s of scripts) assert.doesNotThrow(() => new Script(s));
});

test("移る手：⌘K（Ctrl+K）でどこからでも、vim の画面では / で開く。i・a は入力欄へ。ダイアログではなく浮く欄", () => {
  assert.match(script, /\(e\.metaKey \|\| e\.ctrlKey\) && !e\.altKey && !e\.shiftKey && e\.key\.toLowerCase\(\) === "k"/);
  assert.match(script, /if \(k === "\/"\) \{ jumpOn\(\); return true; \}/);
  assert.match(script, /if \(k === "i" \|\| k === "a"\) \{/);
  assert.match(html, /<div id="jump" hidden>/);
  // 空のままは人の番の順。前に覗いていたパネルが先頭
  assert.match(script, /if \(x\.asks && !x\.low\) return 0;\n  if \(marked\(x\)\) return 1;/);
  assert.match(script, /const before = all\.find\(\(x\) => x\.id === lastPeek && x\.id !== peek\);/);
  // 発言に当たった行は、選ぶとその発言までスクロールする（発言には番号を付けておく）
  assert.match(script, /<div class="ai md" data-f="\$\{i\}">/);
  assert.match(script, /\$\(`#peek \.turns \[data-f="\$\{f\}"\]`\)/);
  assert.match(script, /toTurn\(r\.f\);/);
});

test("質問：いくつも選べる問いは選ぶ・外すを切り替え、答えは「A、C」。書き添えた文は括弧で（文だけでも答え）", () => {
  const ansOf = new Function(`const oneLine = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();\n${script.match(/^function ansOf\(a, i\) \{[\s\S]*?^\}$/m)[0]}\nreturn ansOf;`)();
  assert.equal(ansOf({ picked: { 0: ["A", "C"] }, notes: {} }, 0), "A、C");
  assert.equal(ansOf({ picked: { 0: ["A"] }, notes: { 0: " ただし 来週 " } }, 0), "A（ただし 来週）");
  assert.equal(ansOf({ picked: {}, notes: { 0: "どちらでもない" } }, 0), "どちらでもない");
  assert.equal(ansOf({ picked: {}, notes: {} }, 0), "");
  assert.match(script, /if \(q\?\.multi\) \{/);
  assert.match(script, /<textarea class="qn\$\{[^}]*\}\$\{[^}]*\}" rows="1" data-qnote=/);
});

test("質問のキー：h/l は選択肢と書き添える欄を回り、H/L は質問と最後の送る面を回る。Space で選ぶ・外す、Enter で次へ・送る面で送る。書き添える欄の Enter も次へ", () => {
  assert.match(script, /a\.cur = \(cur \+ \(k === "l" \? 1 : opts\.length\)\) % \(opts\.length \+ 1\);/);
  assert.match(script, /if \(k === "H" \|\| k === "L"\) \{ stepPane\(x, k === "L" \? 1 : -1\); return true; \}/);
  assert.match(script, /if \(k === " " && q\.multi && cur < opts\.length\)/);
  assert.match(script, /if \(a\.at >= qs\.length\) \{\n    if \(k === "Enter" && gotOf\(x, a\)\) \{ sendAnswers\(x\); return true; \}/);
  assert.match(script, /if \(x\?\.asks\) nextAsk\(x\);/);
  // リンクの面：最近の答えに決まりを画面と同じ当て方で当て直し、決まりごとの当たりを出す
  assert.match(script, /<div class="hits" aria-label="\$\{esc\(L\.linkHits\)\}">\$\{linkHits\(\)\}<\/div>/);
  assert.match(script, /linkify\(esc\(t\), rules\)\.matchAll\(/);
  // 決まりのアイコンは本文の言葉の頭に付け（言葉は元のまま）、名前の型は札と右の欄だけ
  assert.match(script, /`<a href="\$\{toUrl\(m\)\}" target="_blank" rel="noopener">\$\{pre\}\$\{m\[0\]\}<\/a>`/);
  const linkLabel = new Function(`${script.match(/^const linkLabel = .*$/m)[0]}\nreturn linkLabel;`)();
  assert.equal(linkLabel({ label: "PR $1" }, ["#12", "12"]), "PR 12");
  assert.equal(linkLabel({ label: "" }, ["#12", "12"]), "#12");
  // リンク集は右の欄のいちばん下。右の欄を隠しているときだけ帯に札を出す
  assert.match(script, /\$\{goal\}\$\{lv\}\$\{planOf\(x\)\}\$\{infoSide\(x, info\)\}<\/aside>/);
  assert.match(script, /\$\{side \? "" : infoOf\(x\)\}/);
  // 下げるは送る面にだけ置く（上の一行の送るの隣に置かない）
  assert.equal(script.match(/data-drop=/g).length, 1);
  assert.match(script, /chipBtn\(`data-drop="\$\{x\.id\}"`/);
});

test("質問が人の手でなく下げられた・出し直された：選びかけは同じ題の問いへ移し、移せないものは残して送れる", () => {
  const ses = (id) => world.sessions.find((x) => x.id === id);
  const world = { sessions: [] };
  const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const pick = (name) => script.match(new RegExp(`^(?:const ${name} = [\\s\\S]*?^\\};|function ${name}\\([\\s\\S]*?^\\})$`, "m"))[0];
  const make = new Function("ses", "oneLine", `const answers = new Map();\n${pick("answerOf")}\nconst lost = new Map();\n${pick("keepPicks")}\n${pick("ansOf")}\nreturn { answers, answerOf, lost, keepPicks };`);
  const ui = make(ses, oneLine);
  const q = (title, ...labels) => ({ title, options: labels.map((label) => ({ label })) });
  const x = { id: 1, asks: { seq: 10, questions: [q("時期", "今週", "来週"), q("場所", "東京", "大阪")] } };
  world.sessions.push(x);
  const a = ui.answerOf(x);
  a.picked[0] = ["来週"];
  a.picked[1] = ["大阪"];
  a.notes[1] = "午後";
  // 出し直し：時期は同じ選択肢で残り、場所は選択肢が変わった
  x.asks = { seq: 11, questions: [q("時期", "今週", "来週"), q("場所", "名古屋")] };
  ui.keepPicks();
  assert.deepEqual(ui.answerOf(x).picked, { 0: ["来週"] });
  assert.deepEqual(ui.lost.get(1), [{ title: "場所", answer: "大阪（午後）" }]);
  // セッションが下げた：選びかけは残る
  x.asks = null;
  ui.keepPicks();
  assert.deepEqual(ui.lost.get(1).map((l) => l.title), ["場所", "時期"]);
  // 人が送った・下げたもの（done）は残さない
  ui.lost.clear();
  x.asks = { seq: 12, questions: [q("色", "青")] };
  const b = ui.answerOf(x);
  b.picked[0] = ["青"];
  b.done = true;
  x.asks = null;
  ui.keepPicks();
  assert.equal(ui.lost.size, 0);
});

test("リンクの札：まとめた札は、決まりの名前があれば「名前 数」、なければいちばん新しい言葉と残りの数", () => {
  assert.match(script, /g\.label \? `\$\{g\.label\} \$\{g\.items\.length\}` : g\.newest \? `\$\{g\.newest\} \+\$\{g\.items\.length - 1\}`/);
  assert.match(script, /data-part="name"/);
});

test("計画の項目：人がやる項目の run に ▶（動いているあいだは回る・0 でなければ赤）、待っている項目の見張りは動いているかを目で", () => {
  globalThis.watchedOf = fn("watchedOf");
  const itemActs = fn("itemActs");
  globalThis.esc = (s) => s;
  globalThis.runs = new Map();
  globalThis.runKey = (s, c) => `${s ?? ""}\n${String(c).trim()}`;
  globalThis.svg = (d) => `<svg>${d}</svg>`;
  globalThis.ICON = { eye: "<eye>" };
  globalThis.iconBtn = (attrs, icon, label, cls) => `<button class="${cls}" ${attrs} title="${label}">`;
  globalThis.L = { running: "…", planRun: (c) => `run ${c}`, planRunBad: (n, c) => `bad ${n} ${c}`, watchLive: (w) => `live ${w}`, watchGone: (w) => `gone ${w}` };
  const x = { id: 1, status: "wait", agents: ["gh run watch で待つ…"] };
  const run = { text: "鍵", status: "plan", who: "human", run: "make key" };
  assert.match(itemActs(run, x, 0), /class="ia run" data-plan-run="1:0" title="run make key"/);
  runs.set(runKey(1, "make key"), { busy: true });
  assert.match(itemActs(run, x, 0), /ia busy/);
  runs.set(runKey(1, "make key"), { code: 2 });
  assert.match(itemActs(run, x, 0), /ia run bad/);
  assert.equal(itemActs({ ...run, status: "done" }, x, 0), "");
  // 見張り：名前は 30 字で切られている
  const wait = { text: "CI", status: "wait", watch: "gh run watch で待つ見張りのコマンド" };
  assert.match(itemActs(wait, x, 1), /ia watch live/);
  assert.match(itemActs(wait, { ...x, agents: [] }, 1), /ia watch gone/);
  // 動いているあいだは、止まっていても出さない（張り直しの途中かもしれない）
  assert.equal(itemActs(wait, { ...x, status: "run", agents: [] }, 1), "");
});

test("計画の項目の名前：run の塊を書いたいちばん新しい答えへ飛べる（塊がなければ飛ばない）", () => {
  globalThis.SHELL = /^(sh|bash|zsh|shell|console|terminal)$/i;
  globalThis.shellsOf = fn("shellsOf");
  const runSrc = fn("runSrc");
  const x = { flow: [{ who: "ai", text: "```sh\nmake key\n```" }, { who: "human", text: "```sh\nmake key\n```" }, { who: "ai", text: "もう一度\n```bash\nmake key  \n```" }, { who: "ai", text: "済んだ" }] };
  assert.equal(runSrc(x, { who: "human", run: "make key" }), 2);
  assert.equal(runSrc(x, { who: "human", run: "other" }), null);
  assert.equal(runSrc(x, { run: "make key" }), null);
});

test("押すコマンドを質問の欄に：押していい時だけ、計画の人がやる項目の run をタブに並べ、H/L は質問・コマンド・見直す面の順に回る", () => {
  const pick = (name) => script.match(new RegExp(`^(?:const ${name} = [\\s\\S]*?^\\};|const ${name} = .*;|function ${name}\\([\\s\\S]*?^\\})$`, "m"))[0];
  let drawn = 0;
  const make = new Function("render", `const answers = new Map();\n${pick("answerOf")}\n${pick("runsOf")}\n${pick("panesOf")}\n${pick("stepPane")}\nreturn { answerOf, runsOf, panesOf, stepPane };`);
  const ui = make(() => drawn++);
  const x = { id: 1, status: "wait", asks: { seq: 3, questions: [{ title: "a", options: [] }, { title: "b", options: [] }] },
    plan: [{ text: "済んだ", who: "human", status: "done", run: "ls" }, { text: "鍵を作る", who: "human", status: "plan", run: "make key" }, { text: "次の鍵", who: "human", status: "plan", run: "make key2" }, { text: "自分の", status: "plan" }] };
  // 押していい時だけ：済んでいない最初の項目だけ。前の手順や外の待ちが残っている・答えている途中・畳み待ちなら出さない
  assert.deepEqual(ui.runsOf(x).map((r) => r.i), [1]);
  assert.deepEqual(ui.runsOf({ ...x, plan: [{ text: "CI", status: "wait" }, ...x.plan] }), []);
  assert.deepEqual(ui.runsOf({ ...x, plan: [{ text: "直す", status: "doing" }, ...x.plan] }), []);
  assert.deepEqual(ui.runsOf({ ...x, status: "run" }), []);
  assert.deepEqual(ui.runsOf({ ...x, closing: true }), []);
  const a = ui.answerOf(x);
  const at = () => (a.run != null ? `r${a.run}` : `q${a.at}`);
  const seen = [];
  for (let i = 0; i < 4; i++) { ui.stepPane(x, 1); seen.push(at()); }
  assert.deepEqual(seen, ["q1", "r0", "q2", "q0"]);
  ui.stepPane(x, -1);
  assert.equal(at(), "q2");
  // 質問がなければ、コマンドの面だけを回る（見直す面はない）
  const y = { id: 2, status: "done", plan: x.plan };
  assert.deepEqual(ui.panesOf(y).list, [{ run: 0 }]);
  // 見せ方：コマンドの全文と ▶（押す前に読める）。Enter で動かす
  assert.match(script, /<pre class="rcmd">\$\{esc\(r\.it\.run\)\}<\/pre>/);
  assert.match(script, /if \(k === "Enter" && r && !runs\.get\(runKey\(x\.id, r\.it\.run\)\)\?\.busy\) \{ runIt\(x\.id, r\.it\.run\); return true; \}/);
});
