// 状態：記録を頭から一件ずつ当てて作る。データに持つのは記録だけで、状態はいつも作り直せる
//   say   { id, text, peek, to, images, of, by, exec, query, reply } 人の発言（to は、人が選択肢を押して届け先を決めて言ったもの。images は貼った画像の名前）
//                                          by は、セッションからの伝言（relay）のとき、送ったセッション。人の発言ではない
//                                          spawn は、セッションが dyve の open で新しく起こしたときの頼み（by が起こしたセッション）
//                                          exec は門番が実施のセッションに渡した spec（by がパネル）。query は実施のセッションからパネルへの問い（by が実施）、
//                                          reply はパネルから実施のセッションへの答え（by がパネル）
//                                          of は、係が分けて届けた発言の写し（元の発言の id）。チャットには元の発言の下に並ぶ
//   route { say, session | null, error, fair, ref, from, quote, part, self, by, pass } 届け先（null はどこにも届けない。self は係が答える問い）。もう届け先がある発言なら、人が付け替えた
//     pass：受け持ちでないとして、セッションが dyve の pass で回した（回したセッション）
//     by：係が決めたときの、係が返したまま（says）・上のモデルに聞き直したか（hard）・ターン数（turns）・時間（ms）。状態には使わず、記録に残すだけ
//                                          part は、分けて届けたとき、その先が受け持つところ（係が付けた短い名前）
//                                          ref・from・quote は発言の「それ」が指すもの（前の発言の id、セッションとそのときの最後の答え）
//   fold  { session, on, finish }          人がカードを畳んだ（on）・広げた。finish は、畳む前にセッションに仕上げてもらう（畳み待ち。
//                                          そのターンを done で終えたら畳み、done なしで終えたら開いたまま。畳み待ちでもう一度畳めば、止まりしだい畳む）
//                                          handoff は、畳む前に引き継ぎを書いて open で新しいセッションを起こしてもらう（引き継いで起こし直す）
//   low   { session, on }                  人がカードを後回しにした（on）・戻した。開いたまま一覧の後ろで薄く出る。動きだしても戻さない
//   cancel { say }                         人が発言を取り消した
//   rewind { session, say, files }         人がセッションを、その発言の手前まで巻き戻した（say はターンの最初の発言。files ならファイルも戻した）
//   prompt { session, say, uuid }          渡した発言の、Claude Code での ID（ファイルをその時点に戻すときの目印）
//   asks  { session, questions, keep, by, answers } セッションが dyve の道具（ask）で人に聞いた。前の質問は置き換わる。空なら質問を下げる。
//                                          問いは { id, title, why, options }（id は dyve-<記録の番号>-<並び>。決断ルールの記録に使う）
//                                          answers は、人が押して答えた問い（{ id, title, answer }）。状態には使わず、記録に残すだけ
//                                          keep は、人が一部だけ答えて残した問いの元の番号（0 から）。木の ask の番号をそれに合わせて付け直す（なければ外す）
//                                          by は、だれが置き換えたか（session・human・dyve。dyve は付け替えたときに元へ戻したもの）
//   kask  { say, title, why, options }     係が、その発言の届け先を人に聞いた（発言の下に選択肢が出る）。人が答えるまで届けない
//   kanswer { say, answer }                人が係の問いに答えた（空ならおまかせ）。係がその答えを添えて読み直す
//   kreply { say, text | error }          係が dyve の様子についての問いに答えた。チャットに出す
//   agents { session, live, keys, kinds, since } セッションの中で裏で動いているもの（サブエージェントなど）の名前。変わったときだけ
//                                          keys は、一つずつ止められるものの鍵（止められないものは null）
//                                          kinds は種類（agent：サブエージェント・bgagent：裏のサブエージェント・shell：裏のコマンドなど）、since は動きはじめた時刻
//   halt  { session, names }               人が、裏で動いているものを止めた（その名前）
//   cut   { session, turn, lost }          dyve を起動し直したとき、そのセッションで止まったもの（turn：答えている途中だった。lost：裏で動いていたものの名前）。
//                                          次のターンの頭で伝える（dyve は起きてすぐ、このセッションを起こして伝える）
//   rest  { session }                      裏のものがみな終わったのに、セッションが続けずに閉じた（実施中なら戻った）
//   restart { session, lost }              人が、セッションを起動し直した（プロセスを閉じ、同じ会話で起こし直して MCP と設定を読み直させ、起動し直したと伝える）。lost は、いっしょに止まった裏のもの
//   ctx   { session, used, window }        いまのコンテキストの大きさと窓（トークン）。窓の 2% より動いたときと、ターンの終わり
//   compact { session, phase, trigger, pre } 要約（compact）の始まり（start）と終わり（done。trigger は auto か manual、pre は要約する前の大きさ）
//   name  { session, name, by }            セッションが dyve の道具（name）で自分の名前を付けた。by が human なら人が画面で直した（それからはセッションが付け直せない。
//                                          人が空にしたら、名前はそのままでセッションに任せ直す）
//   goal  { session, text, by }            この仕事の頼み（目的を一行で）。セッションが dyve の name で書いたか、人が画面で直した（by が human なら固定。空なら起こした発言に戻す）
//   mcp   { session, servers }             セッションの MCP のつながり。起きたとき・ターンの終わり・人が一覧を開いたときに読む（{ name, status, error }。
//                                          status は connected・failed・needs-auth・pending・disabled と、dyve が置く later（眠っているので、次に起きたときにつなぐ）・
//                                          empty（つながったが道具の一覧が空。ログインの切れたプロキシなど））。
//                                          変わったときと、前に置いてから 5 分より経ったときだけ（記録の時刻が、いつの状態かになる）
//   plan  { session, items }               セッションが dyve の道具（plan）で書いた、計画・やっている・済んだの並び（{ text, status, note, ask, who, run, watch }。status は plan・doing・wait・done。
//                                          run は人が押して動かすコマンド（who が human のとき）、watch は wait を待つ裏のコマンドの description）
//   tree  { session, groups }              前の版の、決まったこと・まだのことの木。読むときに plan に直す（決まったもの→済んだ、まだのもの→計画）
//   done  { session }                      セッションが dyve の道具（done）で、頼まれたことを終えたと言った。そのターンが終わると「終了」
//   hush  { session }                      セッションが dyve の道具（quiet）で、このターンは見張りを張り直しただけと言った（人の発言なしで起きたターンだけ）。
//                                          そのターンの答えはチャットに流さず、カードの答えも前のままにする
//   check { session, index, text, done, by } 人が、計画の「人がやる」項目を押して済みにした（done が false なら戻した）。セッションには次に伝える。
//                                          by が dyve なら、項目の run を人が押して終了コード 0 で終わったので dyve が済みにした
//   open  { session, name, room, temp, exec } 新しいセッション（room はそのセッションが起きる場所。temp は名前が仮：発言の頭から付けた。
//                                          exec は、門番がそのパネルの spec で起こした実施のセッション）
//   room  { path }                         人が、既定の場所を変えた（扱う場所にも足す）
//   turn  { session, says }                セッションに発言を渡した（答えている途中なら差し込み）。says が空なら、差し込まれた発言でまた動きだした
//   bind  { session, claude }              Claude Code の会話の ID が届いた（立て直しても続きを頼めるように、すぐ書く）
//   step  { session, what, text, sub, id, diff, key, talk } ターンの中の出来事（what は text・tool・think。sub はサブエージェントの中のとき、その名前）
//                                          id は道具の呼び出しの ID（結果を outputs から引く）。diff は書き換えの差分を outputs に置いたもの
//                                          key は、中身を outputs に置いた考え・サブエージェントの文の鍵。talk はサブエージェントの文
//   end   { session, claude, result, error, stopped, mark, lost, kept, tok, cum } ターンが終わった（stopped は人が止めた。mark はそのターンの最後の答えの ID。
//                                          lost は、止めたときにいっしょに止まった裏のもの（サブエージェントなど）の名前。
//                                          kept は、ターンだけを止めて、裏で動いたままのものの名前。
//                                          tok は、このターンに使ったトークン { in, out, cr, cw }（入力・出力・キャッシュから読んだ・書いた。サブエージェントも込み）。
//                                          cum は、そのプロセスが起きてからの累計（次に --resume で起きたとき、どこから数え始めたかを見分ける））
//   quota { five, fiveAt, week, weekAt, status } Claude の利用枠（使った割合 0〜1 と、戻る時刻の秒）。変わったときだけ
//   links { rules }                        リンクの決まり（当てはまる言葉を押せるようにする）。まるごと置き換える
//   set   { key, value }                   設定を変えた（SETTINGS にあるものだけ）
//   call  { name }                         人が、係の呼び名を変えた（画面の言葉・係への指示・声の呼びかけに使う。前の名前「係」でも呼べる）
//   k2    { session, act, rules, decision, proposal } セッションが k2down に記録した（act は apply・reject・propose。セッションが打ったコマンドから dyve が拾う）
//                                          rules はルールの ID、proposal は出した提案の ID（propose のとき）。振り返りで、どのルールがどれだけ使われたかを見るため
//   notice { session, text }               セッションが relay の宛先を「全員」にした掲示。いまのボードのセッションに、次のターンの頭で届く（あとから起こすものにも）。リセットで消える
//   reset { sessions }                     画面をまっさらにする（チャットを空にし、動いていないセッションを一覧から外す。保留・裏で動いているものは残す）。外したものは履歴に残る。
//                                          sessions があれば、外すのは人が選んだそれだけ（動いているもの・裏で動いているものは選んでも外さない）
//   restore { era, session }               履歴の区切り（era はそのリセットの seq）に戻る。いまの画面は履歴へ入る。
//                                          session があれば、そのセッション一枚だけをいまのボードに戻す（いまの画面とチャットはそのまま）
//   undo  {}                               直前のリセットを戻す（リセットのあと、まだ何も話していないときだけ）
//   mode  { plan, run }                    人が二つのスイッチを押した（計画：人がいる・実施：やるだけを流す。書いたほうだけ変える）
//   stage { session, to }                  人が、パネルを実施に移した（to が run。パネルのセッションがやるだけの頼み文 spec を書く）・計画に戻した（plan）
//   ready { session, min, tok, after, note, spec } パネルのセッションが dyve の ready で、やるだけになったと知らせた（見込みの分とトークン、
//                                          先に済んでいてほしいセッションの番号、実施のセッションに渡す頼み文）
//   go    { session, exec, five }          門番が、やるだけのパネルを動かした（exec は spec で起こした実施のセッション。five はそのときの 5h 枠の割合）。
//                                          実施のセッションが done で終えたら実施は済み（実際の時間とトークンを見込みと並べて calib に残す）、終えずに止まったら戻った
//   lineup { order, why, after, hold, now, reserve, note, error } 計画のエージェントが書いた、やるだけのパネルを流す順番と条件（理由つき）。
//                                          order：流す順（番号）。why：{ session, text } パネルごとの理由。after：{ session, after, why } 前後（after がみな済んでから）。
//                                          hold：人が戻るまで（計画が OFF のあいだ）流さない。now：順番を飛ばしていま流す。reserve：{ n, for } 空けておく枠と、使ってよいもの。
//                                          note：変えたところと理由（流れに一行残す）。error：起きたが読めなかった（順番と条件は前のまま）
//   pask  { questions }                    計画のエージェントが人に聞いた（タイムラインに出る）。前の問いは置き換わる
//   panswer { index, answer }              人が計画のエージェントの問いに答えた（その問いは下がり、答えは次に起きたときに渡す）
//   query { session, questions, stop }     実施のセッションが ask で聞いた問い（人ではなくパネルのセッションに回す）。空なら答えが来た。
//                                          stop は、パネルが人に聞かないと答えられないとして、実施を止めてもらった
import { IMAGE_NAME } from "./images.js";
import { spent, BURN, dont } from "./timeline.js";

// 計画のエージェントの流れに残す行の数・人の答えを残す数
const NOTES = 30;
// 5h 枠の割合の移りを持つ長さ（分）：3 日
const FIVES_KEEP = 3 * 24 * 60;
const ANSWERS = 10;

// 記号：A〜Z、そのあと AA, AB…
// 文の中の記号（p:B）を、書いた時点のセッションの番号（p:#12）にして持つ。記号は閉じると付け替わるので、あとで読むと別のセッションを指してしまう
const SYM_REF = /(?<![A-Za-z0-9_])p:([A-Z]{1,2})(?![A-Za-z0-9])/g;
export const pinSyms = (state, text) => String(text ?? "").replace(SYM_REF, (m, sym) => { const x = state.sessions.find((y) => !y.hidden && y.sym === sym); return x ? `p:#${x.id}` : m; });
// 番号で持ったものを、いまの記号に戻す（読むセッション・計画のエージェント・人の画面に渡すとき）。閉じたものは名前で書く
export const showSyms = (state, text) => String(text ?? "").replace(/p:#(\d+)/g, (m, id) => { const x = state.sessions.find((y) => y.id === Number(id)); return !x ? m : x.hidden ? `「${x.name}」（閉じたパネル）` : `p:${x.sym}`; });
export function symOf(n) {
  let s = "";
  for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// 設定：名前 -> 取れる値（最初のものが既定）
//   send：声の送り方（pause は間があいたらまとめて、each は区切りごとにすぐ）。pause：間の秒数。fair：係が清書するか
//   opener：返事の中のファイルを押したときに開くもの（os は OS の既定のアプリ）。keys：キー操作（vim なら入力欄と画面を vim のキーで動かす）
//   close：人が畳むとき（finish は、やり残しがありそうならセッションに仕上げてもらってから畳む。now はすぐ畳む）
//   pair：質問が出ているカード（side は幅があれば二枚分で左に答え・右に質問、stack は一枚分で答えの下に質問）
//   diff・out・think・subtext：覗いた画面に出すもの（書き換えの差分・道具の結果・考え・サブエージェントの文）
//   keep：計画に残す割合（5h 枠の %）。計画が ON のとき、使った割合が 100 − keep の線を越える見込みなら、門番は新しく流さない
export const SETTINGS = { keep: [25, 10, 15, 20, 30, 40, 50], send: ["pause", "each"], pause: [2, 1, 3, 5], fair: [false, true], opener: ["os", "vscode"], keys: ["plain", "vim"], pair: ["side", "stack"], close: ["finish", "now"],
  diff: [true, false], out: [true, false], think: [true, false], subtext: [true, false] };
const defaults = () => Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v[0]]));

// リンクの決まりを確かめる：pattern は正規表現（空の文字に当たらないもの）、url は http か https で、$0（当たった言葉全体）や $1… を差し込める。name は任意の種類の名前
export function linkRules(rules) {
  if (!Array.isArray(rules) || rules.length > 20) throw new Error("リンクの決まりは 20 個まで");
  return rules.map((r) => {
    const pattern = String(r?.pattern ?? "").trim(), url = String(r?.url ?? "").trim();
    let re;
    try { re = new RegExp(pattern); } catch (e) { throw new Error(`正規表現として読めない：${pattern}`); }
    if (!pattern || re.test("")) throw new Error(`空の文字に当たる決まりは使えない：${pattern}`);
    if (!/^https?:\/\/[^\s"<>]+$/.test(url)) throw new Error(`URL は http か https で、空白や " < > を含まない：${url}`);
    // name：札をまとめたときに出す種類の名前（「PR」「commit」など。任意）
    const name = String(r?.name ?? "").trim().slice(0, 20);
    // icon：画面に入っているアイコンの名前（本文の言葉の頭と、札に出す）。label：札と右の欄に出す名前の型（$0・$1 で当たった言葉。本文は元の言葉のまま）
    const icon = /^[a-z]{1,16}$/.test(String(r?.icon ?? "")) ? r.icon : "";
    const label = String(r?.label ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    return { pattern, url, ...(name ? { name } : {}), ...(icon ? { icon } : {}), ...(label ? { label } : {}) };
  });
}

// since：最後にリセットした記録の番号（それより前の発言は、係にも見せない）。undo：リセットを戻すための控え
// room：既定の場所（係が場所を決めなかったとき、新しいセッションが起きるところ。null なら起動したときの --room）。
//   人が画面で選んだ場所か、最後に話しかけたセッションの場所の、新しいほう。rooms：ボードが扱う場所（新しく使ったほうから）
// history：リセットで外した区切り（古いほうから）。{ at, seq, since, chat, sessions（外したセッションの番号） }
// 場所を既定にし、扱う場所の先頭に置く
const ROOMS = 12;
// 係の呼び名（既定）と、決め方：空白・記号を含まない 8 字まで。記号（A・B…）や「新規」「新しく」で始まる名前は、届け先の見分けとぶつかるので断る
export const CALL = "係";
export function callName(v) {
  const n = String(v ?? "").normalize("NFKC").trim();
  if (!n) return CALL;
  if (n.length > 8 || /[\s、。,.:：!?！？「」()（）]/.test(n)) throw new Error("呼び名は空白や記号を含まない 8 字まで");
  if (/^[A-Za-z]/.test(n) || /^(新規|新しく)/.test(n)) throw new Error("呼び名は英字や「新規」「新しく」で始められない");
  return n;
}
// k2down の記録から拾うもの
const K2ACTS = ["apply", "reject", "propose"];
const K2KEEP = 1000;
function useRoom(state, p) {
  state.room = p;
  state.rooms = [p, ...state.rooms.filter((q) => q !== p)].slice(0, ROOMS);
}

// mode：二つのスイッチ。calib：実施の見込みと実際（keepAct）。予測を良くするために捨てずに全部持つ（比に使うのは done の直近 CALIB 件）
// rate：5h 枠の減り方の実績（数えたトークンと、そのあいだに増えた割合）。spent：前の利用枠の記録から数えたトークン
// burn：実施中でないセッションが使ったトークン（{ at（ミリ秒）, tok } の直近 BURN 分。計画の側の減り方）
// fives：5h 枠の使った割合の移り（{ at（ミリ秒）, v（0〜1）}。変わったときだけ、直近 FIVES_KEEP 分。タイムラインに実際の線を描く）
export const empty = () => ({ seq: 0, since: 0, said: [], sessions: [], chat: [], notices: [], undo: null, settings: defaults(), call: CALL, k2: [], quota: null, links: [], room: null, rooms: [], history: [],
  mode: { plan: true, run: false }, calib: [], rate: { tok: 0, pct: 0 }, spent: 0, burn: [], fives: [], lineup: null, lineNotes: [], pask: null, panswers: [] });

// 実施の実際を残す（実施が済んだ done・終えずに止まった back・人が計画へ戻した plan のどれでも。ひとつも捨てない）
//   { session, name, at（始めた時刻）, end, out, est（最後の見込み）, first（最初の見込み）, act: { min, tok }, five: [始めた時の割合, 終わりの割合],
//     surprise（done でセッションが書いた予想外のこと。空ならなかった）, stop（終えずに止まったわけ：ask は止めた問いの題、human は人がやる項目、error、stopped は人が止めた） }
// 実施で終えずに止まったわけ（予想外のことの手がかり）
function stopOf(x, r) {
  if (x.queryStop) return { ask: x.queryStop, panel: true };
  if (x.asks) return { ask: x.asks.questions.map((q) => String(q.title ?? "")) };
  const human = (x.plan ?? []).filter((it) => it.who === "human" && it.status !== "done" && !dont(it)).map((it) => it.text);
  if (human.length) return { human };
  if (r.error) return { error: String(r.error).slice(0, 300) };
  if (r.stopped) return { stopped: true };
  return { result: String(r.result ?? "").slice(0, 300) };
}

// e：実施のセッション（止まったわけは、そのセッションから読む。前の版のように、パネルが自分で実施したものなら x と同じ）
function keepAct(state, x, at, out, r = {}, e = x) {
  const act = { min: Math.max(1, Math.round((Date.parse(at) - Date.parse(x.go.at)) / 60000)), tok: x.go.tok };
  state.calib = [...(state.calib ?? []), { session: x.id, name: x.name, at: x.go.at, end: at, out,
    ...(x.ready ? { est: { min: x.ready.min, tok: x.ready.tok }, first: x.ready.first ?? { min: x.ready.min, tok: x.ready.tok } } : {}),
    act, five: [x.go.five ?? null, state.quota?.five ?? null],
    ...(typeof x.go.surprise === "string" ? { surprise: x.go.surprise } : {}),
    ...(out === "back" ? { stop: stopOf(e, r) } : {}) }];
  return act;
}

// 一覧に出ているセッション
export const AGENT_KINDS = ["agent", "bgagent", "shell"];
export const shown = (state) => state.sessions.filter((x) => !x.hidden);
// 保留：止まっていて、計画が外のものを待っている（待つ項目があり、やっている項目・人がやる項目・人に聞いていることがない。画面の held と同じ決まり）
// 計画の wait の項目の watch（見張りのコマンドの description）が、いま裏で動いているものに当たるか。
// 裏のものの名前は description を一行にして 30 字で切ったもの（切ったら「…」）、watch は 80 字で切ったもの
export function watched(x, it) {
  const cut = (s) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.endsWith("…") ? [s.slice(0, -1), true] : [s, false]; };
  const [w, wc] = cut(it?.watch);
  if (!w) return false;
  return (x?.agents ?? []).some((name) => { const [n, nc] = cut(name); return n === w || (nc && w.startsWith(n)) || (wc && n.startsWith(w)); });
}
// 見張りが止まっている待ちの項目：wait で watch があり、裏に当たるものがない（セッションが動いているあいだは張り直しの途中かもしれないので数えない）
export const unwatched = (x) => (x?.status === "run" ? [] : (x?.plan ?? []).filter((it) => it.status === "wait" && it.watch && !watched(x, it)));

export const held = (x) => (x.status === "wait" || x.status === "done") && !x.asks && (x.plan ?? []).some((it) => it.status === "wait")
  && !(x.plan ?? []).some((it) => it.status === "doing" || (it.who === "human" && it.status !== "done" && !dont(it)));
// 一覧に出ているセッションが使っていない、いちばん若い記号
// 一覧にあるものに加えて、いまのボード（前のリセットから）で起きて外れたもの（取り消しで外れたものなど）の記号も避ける
// （人が答えやチャットで見た記号が、すぐ別のセッションを指さないように）
const freeSym = (state) => {
  const shelved = new Set(state.history.flatMap((h) => h.sessions));
  const used = new Set(state.sessions.filter((x) => !x.hidden || (x.opened > state.since && !shelved.has(x.id))).map((x) => x.sym));
  let n = 0;
  while (used.has(symOf(n))) n++;
  return symOf(n);
};

// 計画の項目が指す質問の番号（1 から）を付け直す。keep[i] が元の番号（0 から）なら i + 1 に、keep にないものは外す
function renumber(items, keep) {
  return items.map((it) => {
    if (!it.ask) return it;
    const { ask, ...rest } = it, i = keep.indexOf(ask - 1);
    return i >= 0 ? { ...rest, ask: i + 1 } : rest;
  });
}

// 前の版の木を、計画の並びに直す
const fromTree = (groups) => (Array.isArray(groups) ? groups : []).flatMap((g) => (g.items ?? []).map((it) => ({
  text: [it.name, it.value].filter(Boolean).join("："), status: it.done ? "done" : "plan", ...(it.why ? { note: it.why } : {}), ...(it.ask ? { ask: it.ask } : {}),
})));

// トークンの数（入力・出力・キャッシュから読んだ・キャッシュに書いた）。数でなければ null
const tokens = (t) => (t && ["in", "out", "cr", "cw"].every((k) => Number.isFinite(t[k])) ? { in: t.in, out: t.out, cr: t.cr, cw: t.cw } : null);

const need = (v, what) => {
  if (v == null || v === "") throw new Error(`${what}がない`);
  return v;
};

// 種類ごとの、記録に書く中身の作り方（足りなければ断る）
export const KINDS = {
  // images：貼った画像の名前。画像だけの発言も置ける
  say: (b) => {
    const images = (Array.isArray(b.images) ? b.images : []).filter((n) => IMAGE_NAME.test(n)).slice(0, 10);
    const text = String(b.text ?? "").trim() || (images.length ? "（画像）" : "");
    return { text: need(text, "文"), peek: Number.isInteger(b.peek) ? b.peek : null, ...(Number.isInteger(b.to) ? { to: b.to } : {}), ...(images.length ? { images } : {}), ...(Number.isInteger(b.of) ? { of: b.of } : {}), ...(Number.isInteger(b.by) ? { by: b.by } : {}), ...(Number.isInteger(b.by) && b.spawn ? { spawn: true } : {}),
      ...(Number.isInteger(b.by) && b.exec ? { exec: true } : {}), ...(Number.isInteger(b.by) && b.query ? { query: true } : {}), ...(Number.isInteger(b.by) && b.reply ? { reply: true } : {}), ...(Number.isInteger(b.by) && b.result ? { result: true } : {}), ...(b.planner ? { planner: true } : {}) };
  },
  notice: (b) => ({ session: need(b.session, "セッション"), text: need(String(b.text ?? "").trim(), "掲示") }),
  route: (b) => ({ say: need(b.say, "発言"), session: b.session ?? null, ...(b.error ? { error: String(b.error) } : {}), ...(b.fair ? { fair: String(b.fair).trim() } : {}),
    ...(Array.isArray(b.ref) && b.ref.length ? { ref: b.ref.filter(Number.isInteger) } : {}),
    ...(Number.isInteger(b.from) && b.quote ? { from: b.from, quote: String(b.quote) } : {}),
    ...(b.part ? { part: String(b.part).trim() } : {}), ...(b.self ? { self: true } : {}), ...(Number.isInteger(b.pass) ? { pass: b.pass } : {}),
    ...(b.by && typeof b.by === "object" && Array.isArray(b.by.says) ? { by: b.by } : {}) }),
  quota: (b) => {
    const n = (v) => (Number.isFinite(v) ? v : null);
    return { five: n(b.five), fiveAt: n(b.fiveAt), week: n(b.week), weekAt: n(b.weekAt), status: String(b.status ?? "allowed") };
  },
  links: (b) => ({ rules: linkRules(b.rules) }),
  set: (b) => {
    if (!Object.hasOwn(SETTINGS, b.key) || !SETTINGS[b.key].includes(b.value)) throw new Error(`変えられない設定：${b.key}=${b.value}`);
    return { key: b.key, value: b.value };
  },
  call: (b) => ({ name: callName(b.name) }),
  k2: (b) => ({ session: need(b.session, "セッション"), act: need(K2ACTS.includes(b.act) ? b.act : null, "k2down の記録の種類"),
    rules: (Array.isArray(b.rules) ? b.rules : []).map(String).filter((id) => /^R(-[0-9a-z]{5}|\d{3,})$/.test(id)).slice(0, 20),
    ...(b.decision ? { decision: String(b.decision).slice(0, 80) } : {}), ...(b.proposal && /^P-[0-9a-z]{5}$/.test(b.proposal) ? { proposal: String(b.proposal) } : {}) }),
  open: (b) => ({ session: need(b.session, "セッション"), name: String(b.name ?? "").trim() || "頼まれたこと", ...(b.room ? { room: String(b.room) } : {}), ...(b.temp ? { temp: true } : {}), ...(Number.isInteger(b.exec) ? { exec: b.exec } : {}) }),
  name: (b) => b.by === "human"
    ? { session: need(b.session, "セッション"), name: String(b.name ?? "").replace(/\s+/g, " ").trim().slice(0, 30), by: "human" }
    : { session: need(b.session, "セッション"), name: need(String(b.name ?? "").trim().slice(0, 30), "名前") },
  goal: (b) => ({ session: need(b.session, "セッション"), text: String(b.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300), ...(b.by === "human" ? { by: "human" } : {}) }),
  mcp: (b) => ({ session: need(b.session, "セッション"), servers: (Array.isArray(b.servers) ? b.servers : []).slice(0, 40)
    .map((m) => ({ name: String(m?.name ?? "").slice(0, 60), status: String(m?.status ?? "").slice(0, 30), ...(m?.error ? { error: String(m.error).slice(0, 300) } : {}) })).filter((m) => m.name) }),
  agents: (b) => ({ session: need(b.session, "セッション"), live: (Array.isArray(b.live) ? b.live : []).map(String),
    ...(Array.isArray(b.keys) && b.keys.some((k) => k != null) ? { keys: b.keys.map((k) => (k == null ? null : String(k))) } : {}),
    ...(Array.isArray(b.kinds) && b.kinds.length ? { kinds: b.kinds.map((k) => (AGENT_KINDS.includes(k) ? k : "shell")) } : {}),
    ...(Array.isArray(b.since) && b.since.some((t) => t != null) ? { since: b.since.map((t) => (t == null ? null : String(t))) } : {}) }),
  halt: (b) => ({ session: need(b.session, "セッション"), names: (Array.isArray(b.names) ? b.names : []).map(String) }),
  cut: (b) => ({ session: need(b.session, "セッション"), turn: !!b.turn, lost: (Array.isArray(b.lost) ? b.lost : []).map(String) }),
  rest: (b) => ({ session: need(b.session, "セッション") }),
  restart: (b) => ({ session: need(b.session, "セッション"), lost: (Array.isArray(b.lost) ? b.lost : []).map(String) }),
  ctx: (b) => ({ session: need(b.session, "セッション"), used: Number.isFinite(b.used) ? b.used : null, window: Number.isFinite(b.window) ? b.window : null }),
  compact: (b) => ({ session: need(b.session, "セッション"), phase: b.phase === "done" ? "done" : "start", ...(b.trigger ? { trigger: String(b.trigger) } : {}), ...(Number.isFinite(b.pre) ? { pre: b.pre } : {}) }),
  kask: (b) => ({ say: need(b.say, "発言"), title: need(String(b.title ?? "").trim(), "問い"), why: String(b.why ?? ""),
    options: need(Array.isArray(b.options) && b.options.length ? b.options : null, "選択肢") }),
  kanswer: (b) => ({ say: need(b.say, "発言"), answer: String(b.answer ?? "").trim() }),
  // 係が dyve の様子についての問いに答えた（答えられなければ error）
  kreply: (b) => (b.error ? { say: need(b.say, "発言"), error: String(b.error) } : { say: need(b.say, "発言"), text: need(String(b.text ?? "").trim(), "答え") }),
  room: (b) => ({ path: need(String(b.path ?? "").trim(), "場所") }),
  turn: (b) => ({ session: need(b.session, "セッション"), says: b.says ?? [] }),
  bind: (b) => ({ session: need(b.session, "セッション"), claude: need(b.claude, "会話") }),
  step: (b) => ({ session: need(b.session, "セッション"), what: ["tool", "think"].includes(b.what) ? b.what : "text", text: String(b.text ?? ""), ...(b.sub ? { sub: String(b.sub) } : {}),
    ...(b.id ? { id: String(b.id) } : {}), ...(b.diff ? { diff: true } : {}), ...(b.key ? { key: String(b.key) } : {}), ...(b.talk ? { talk: true } : {}) }),
  end: (b) => ({ session: need(b.session, "セッション"), claude: b.claude ?? null, result: b.result ?? null, ...(b.error ? { error: String(b.error) } : {}), ...(b.stopped ? { stopped: true } : {}), ...(b.retracted ? { retracted: true } : {}), ...(b.mark ? { mark: String(b.mark) } : {}),
    ...(Array.isArray(b.lost) && b.lost.length ? { lost: b.lost.map(String) } : {}), ...(Array.isArray(b.kept) && b.kept.length ? { kept: b.kept.map(String) } : {}),
    ...(tokens(b.tok) ? { tok: tokens(b.tok) } : {}), ...(tokens(b.cum) ? { cum: tokens(b.cum) } : {}) }),
  rewind: (b) => ({ session: need(b.session, "セッション"), say: need(b.say, "発言"), ...(b.files ? { files: true } : {}) }),
  prompt: (b) => ({ session: need(b.session, "セッション"), say: need(b.say, "発言"), uuid: String(need(b.uuid, "ID")) }),
  cancel: (b) => ({ say: need(b.say, "発言") }),
  fold: (b) => ({ session: need(b.session, "セッション"), on: !!b.on, ...(b.on && b.finish ? { finish: true } : {}), ...(b.on && b.finish && b.handoff ? { handoff: true } : {}) }),
  low: (b) => ({ session: need(b.session, "セッション"), on: !!b.on }),
  asks: (b) => ({ session: need(b.session, "セッション"), questions: Array.isArray(b.questions) ? b.questions : [], ...(Array.isArray(b.keep) ? { keep: b.keep.filter(Number.isInteger) } : {}),
    ...(["session", "human", "dyve"].includes(b.by) ? { by: b.by } : {}),
    ...(Array.isArray(b.answers) && b.answers.length ? { answers: b.answers.map((a) => ({ ...(a?.id ? { id: String(a.id) } : {}), title: String(a?.title ?? ""), answer: String(a?.answer ?? "") })) } : {}) }),
  plan: (b) => ({ session: need(b.session, "セッション"), items: Array.isArray(b.items) ? b.items : [] }),
  tree: (b) => ({ session: need(b.session, "セッション"), groups: Array.isArray(b.groups) ? b.groups : [] }),
  done: (b) => ({ session: need(b.session, "セッション"), ...(typeof b.surprise === "string" ? { surprise: b.surprise.trim().slice(0, 2000) } : {}) }),
  hush: (b) => ({ session: need(b.session, "セッション") }),
  // 人が、計画の「人がやる」項目を済みにした（done が false なら戻した）
  check: (b) => ({ session: need(b.session, "セッション"), index: need(Number.isInteger(b.index) && b.index >= 0 ? b.index : null, "項目"), text: String(b.text ?? ""), done: !!b.done, ...(b.by === "dyve" ? { by: "dyve" } : {}) }),
  reset: (b) => (Array.isArray(b.sessions) ? { sessions: b.sessions.filter(Number.isInteger) } : {}),
  restore: (b) => ({ era: need(b.era, "区切り"), ...(Number.isInteger(b.session) ? { session: b.session } : {}) }),
  undo: () => ({}),
  // 直送した発言を、裏で係にも読ませた答え。状態には使わず、記録に残すだけ（直送と係の判断を比べるため）
  mode: (b) => ({ ...(typeof b.plan === "boolean" ? { plan: b.plan } : {}), ...(typeof b.run === "boolean" ? { run: b.run } : {}) }),
  stage: (b) => ({ session: need(b.session, "セッション"), to: need(["run", "plan"].includes(b.to) ? b.to : null, "移す先"), ...(b.by === "session" ? { by: "session" } : {}), ...(b.why ? { why: String(b.why).slice(0, 200) } : {}) }),
  ready: (b) => ({ session: need(b.session, "セッション"), min: need(Number.isFinite(b.min) && b.min > 0 ? Math.round(b.min) : null, "見込みの分"),
    tok: Number.isFinite(b.tok) && b.tok > 0 ? Math.round(b.tok) : 0, after: (Array.isArray(b.after) ? b.after : []).filter(Number.isInteger), ...(b.note ? { note: String(b.note) } : {}), ...(b.spec ? { spec: String(b.spec) } : {}) }),
  go: (b) => ({ session: need(b.session, "セッション"), ...(Number.isInteger(b.exec) ? { exec: b.exec } : {}), five: Number.isFinite(b.five) ? b.five : null }),
  lineup: (b) => {
    const ids = (a) => (Array.isArray(a) ? a : []).filter(Number.isInteger);
    return { order: ids(b.order), why: (Array.isArray(b.why) ? b.why : []).filter((w) => Number.isInteger(w?.session)).map((w) => ({ session: w.session, text: String(w.text ?? "") })),
      after: (Array.isArray(b.after) ? b.after : []).filter((a) => Number.isInteger(a?.session)).map((a) => ({ session: a.session, after: ids(a.after), ...(a.why ? { why: String(a.why) } : {}) })),
      hold: ids(b.hold), now: ids(b.now), ...(Number.isInteger(b.reserve?.n) && b.reserve.n > 0 ? { reserve: { n: b.reserve.n, for: ids(b.reserve.for) } } : {}),
      note: String(b.note ?? ""), ...(b.error ? { error: String(b.error) } : {}) };
  },
  pask: (b) => ({ questions: Array.isArray(b.questions) ? b.questions : [] }),
  panswer: (b) => ({ index: need(Number.isInteger(b.index) && b.index >= 0 ? b.index : null, "問い"), answer: String(b.answer ?? "").trim() }),
  query: (b) => ({ session: need(b.session, "セッション"), questions: Array.isArray(b.questions) ? b.questions : [], ...(b.stop ? { stop: true } : {}) }),
  shadow: (b) => ({ say: need(b.say, "発言"), ...(b.by && typeof b.by === "object" && Array.isArray(b.by.says) ? { by: b.by } : {}), ...(b.error ? { error: String(b.error) } : {}) }),
};

// 右上の情報：道具の一行から、見たページと書いたファイルを拾う（新しいものを後ろに、同じものは一つに、40 まで。画面では種類ごとにまとめる）
const PAGE = /^(WebFetch) (https?:\/\/\S+)/;
const FILE = /^(Edit|Write|MultiEdit|NotebookEdit) (\S.*)$/;
function noteInfo(x, line) {
  const m = line.match(PAGE) ?? line.match(FILE);
  if (!m) return;
  const it = { kind: PAGE.test(line) ? "page" : "file", ref: m[2].trim() };
  x.info = [...(x.info ?? []).filter((i) => i.ref !== it.ref), it].slice(-40);
}

// まだ取り消せる発言：届けていて（または届け先を決めているところで）、セッションがまだ答え終えていないもの
export const cancelable = (s) => !!s && !s.canceled && !s.done && s.session !== null;

// 巻き戻せるか：止まっていて、その発言がターンの最初で、一つ前のターンの終わりがわかっている（最初のターンなら新しく始める）
export const rewindable = (x, say) => {
  if (!x || x.status === "run" || x.status === "idle") return false;
  const i = x.turns?.findIndex((t) => t.say === say) ?? -1;
  return i === 0 || (i > 0 && !!x.turns[i - 1].mark);
};

// いまの画面を履歴へ入れる：チャットを空にし、止まっているセッションを一覧から外す
// （動いているもの・まだ始まっていないもの・保留のもの・裏で何かが動いているものは、続いている仕事なので残す）
// 人が外すものを選んだとき（r.sessions）は、それだけを外す。動いているもの・裏で動いているものは選ばれても残す
// 返すもの：外したセッションの番号
const shelvable = (x) => x.status !== "run" && !x.agents?.length;
function shelve(state, r) {
  const hide = shown(state).filter((x) => shelvable(x) && (r.sessions ? r.sessions.includes(x.id) : x.status !== "idle" && !held(x)));
  if (state.chat.length || hide.length) state.history.push({ at: r.at, seq: r.seq, since: state.since, chat: state.chat, sessions: hide.map((x) => x.id) });
  for (const x of hide) x.hidden = true;
  state.chat = [];
  // 掲示はボードごと
  state.notices = [];
  state.since = r.seq;
  return hide.map((x) => x.id);
}

export function step(state, r) {
  state.seq = r.seq;
  const ses = (id) => state.sessions.find((x) => x.id === id);
  // x が実施しているパネル（実施のセッションならそのパネル、パネルが自分で実施したものなら x）。実施中でなければ null
  const runsOf = (x) => {
    const panel = x.exec != null ? ses(x.exec) : null;
    return panel?.stage === "run" && panel.go?.exec === x.id ? panel : x.stage === "run" && x.go && x.go.exec == null ? x : null;
  };
  // 発言が一つも届いていないセッションは、間違って起きたものとして一覧から外す
  const orphan = (id) => {
    const x = ses(id);
    if (x && !state.said.some((p) => p.session === id && !p.canceled)) x.hidden = true;
  };
  switch (r.kind) {
    case "say": {
      const s = { id: r.seq, at: r.at, text: r.text, peek: r.peek, session: r.to ?? undefined, done: false, canceled: false, ...(r.images ? { images: r.images } : {}), ...(r.of != null ? { of: r.of } : {}), ...(r.by != null ? { by: r.by } : {}), ...(r.spawn ? { spawn: true } : {}),
        ...(r.exec ? { exec: true } : {}), ...(r.query ? { query: true } : {}), ...(r.reply ? { reply: true } : {}), ...(r.result ? { result: true } : {}), ...(r.planner ? { planner: true } : {}) };
      state.said.push(s);
      // 分けて届けた写しは、チャットでは元の発言の下に並べる
      if (r.of == null) state.chat.push({ say: s.id });
      state.undo = null;
      break;
    }
    case "route": {
      const s = state.said.find((p) => p.id === r.say);
      if (!s) break;
      const old = s.session;
      s.session = r.error ? undefined : r.session;
      s.error = r.error ?? null;
      s.done = false;
      // 清書した文（元の文は text に残す）。元と同じなら持たない
      if (r.fair && r.fair !== s.text) s.fair = r.fair;
      // 「それ」が指すもの。人が付け替えたとき（ref も from もない route）は、前のものを残す
      if (r.ref) s.ref = r.ref;
      if (r.from != null) Object.assign(s, { from: r.from, quote: r.quote });
      if (r.part) s.part = r.part;
      // セッションが dyve の pass で回した（そのセッション）。人や係が付け替えたら外す
      if (r.pass != null) s.passed = r.pass;
      else delete s.passed;
      // 係が答える問い（人が付け替えたら外す）
      if (r.self) s.self = true;
      else delete s.self;
      delete s.kask;
      // 話しかけた先の場所を既定にする（続けて同じ場所で頼むことが多いため）
      const at = s.session != null ? ses(s.session)?.room : null;
      if (at) useRoom(state, at);
      // 答えている途中のセッションから付け替えたら、そのセッションの流れにそうと書く（セッションは止めない）
      if (old != null && old !== s.session) {
        const x = ses(old), to = ses(s.session);
        if (x?.status === "run" && (x.turn ?? []).includes(s.id)) x.flow.push({ who: "note", text: to ? `→ ${to.sym}「${to.name}」へ付け替えた` : "どこにも届けないことにした" });
        orphan(old);
      }
      break;
    }
    case "kask": {
      const s = state.said.find((p) => p.id === r.say);
      if (!s || s.session !== undefined) break;
      s.kask = { title: r.title, why: r.why, options: r.options };
      s.error = null;
      break;
    }
    case "kreply": {
      const s = state.said.find((p) => p.id === r.say);
      if (!s) break;
      if (r.error) s.replyError = r.error;
      else { s.reply = r.text; delete s.replyError; }
      state.chat.push({ kakari: s.id, text: r.text ?? r.error, ...(r.error ? { error: true } : {}) });
      break;
    }
    case "kanswer": {
      const s = state.said.find((p) => p.id === r.say);
      if (!s?.kask) break;
      // 何を聞かれて何と答えたかを残し、係に読み直させる
      s.answer = { title: s.kask.title, answer: r.answer };
      delete s.kask;
      break;
    }
    case "name": {
      const x = ses(r.session);
      if (!x) break;
      // 人が直した名前は、セッションには付け直させない（人が空にしたら任せ直す）
      if (r.by === "human") {
        if (r.name) { x.name = r.name; x.temp = false; x.nameBy = "human"; }
        else delete x.nameBy;
        break;
      }
      if (x.nameBy === "human") break;
      x.name = r.name; x.temp = false;
      break;
    }
    case "goal": {
      const x = ses(r.session);
      if (!x) break;
      if (r.by === "human") {
        if (r.text) { x.goal = r.text; x.goalBy = "human"; }
        else { delete x.goal; delete x.goalBy; }
        break;
      }
      if (x.goalBy === "human") break;
      if (r.text) x.goal = r.text;
      break;
    }
    case "mcp": {
      const x = ses(r.session);
      if (x) { x.mcp = r.servers; x.mcpAt = r.at; }
      break;
    }
    case "agents": {
      const x = ses(r.session);
      if (x) {
        x.agents = r.live; x.agentKeys = r.keys ?? []; x.agentKinds = r.kinds ?? []; x.agentSince = r.since ?? [];
        // サブエージェントのいまの道具は、動いているものの分だけ残す
        if (x.subLast) x.subLast = Object.fromEntries(Object.entries(x.subLast).filter(([n]) => r.live.includes(n)));
      }
      break;
    }
    case "cut": {
      const x = ses(r.session);
      if (!x) break;
      x.cut = { turn: r.turn, lost: r.lost };
      if (r.lost.length) x.flow.push({ who: "note", text: `dyve を立て直したので、裏の ${r.lost.join("・")} は止まった` });
      break;
    }
    case "rest": {
      const x = ses(r.session);
      // 外のものを待って止まっているもの・パネルの答えを待っているものは実施のまま
      const runs = x && x.status !== "run" && !held(x) && !x.query && runsOf(x);
      if (!runs) break;
      const why = "裏のものが終わったが、続けずに止まった";
      x.flow.push({ who: "note", text: why });
      keepAct(state, runs, r.at, "back", { result: why }, x);
      runs.stage = "back";
      break;
    }
    case "restart": {
      const x = ses(r.session);
      if (!x) break;
      x.flow.push({ who: "note", text: `起動し直した${r.lost.length ? `。裏で動いていた ${r.lost.join("・")} も止まった` : ""}` });
      // 起こし直して、起動し直したと伝える（次のターンの頭で）
      x.cut = { turn: false, lost: r.lost, by: "human" };
      x.agents = []; x.agentKinds = []; x.agentSince = [];
      x.agentKeys = [];
      // MCP は次に起きたときにつなぐ
      if (x.mcp) x.mcp = x.mcp.map((m) => (m.status === "disabled" ? m : { name: m.name, status: "later" }));
      break;
    }
    case "halt": {
      const x = ses(r.session);
      if (x && r.names.length) x.flow.push({ who: "note", text: `裏の ${r.names.join("・")} を止めた` });
      break;
    }
    case "ctx": {
      const x = ses(r.session);
      if (x) x.ctx = { used: r.used, window: r.window };
      break;
    }
    case "compact": {
      const x = ses(r.session);
      if (!x) break;
      x.compacting = r.phase === "start";
      if (r.phase !== "done") break;
      // 要約したあとの大きさは、次の答えで届く
      if (x.ctx) x.ctx = { ...x.ctx, used: null };
      const pre = r.pre ? `・${(r.pre / 10000).toFixed(1)} 万トークンから` : "";
      x.flow.push({ who: "note", text: `会話を要約した（${r.trigger === "manual" ? "頼まれて" : "自動"}${pre}）` });
      break;
    }
    case "asks": {
      const x = ses(r.session);
      if (!x) break;
      // 質問がだれの手で消えたか、流れに残す（人が答えていないのに消えたとき、あとでわかるように）
      if (x.asks && !r.questions.length && !r.answers?.length) x.flow.push({ who: "note", text: r.by === "session" ? "セッションが質問を下げた" : r.by === "dyve" ? "質問を元に戻した" : "質問を下げた" });
      if (r.by === "dyve" && r.questions.length) x.flow.push({ who: "note", text: "質問を元に戻した" });
      // 人が答えずに下げた質問は、セッションに伝えるまで残す（次の発言の頭か、動いていればすぐに）。答えて空になったときは除く
      if (r.by === "human" && x.asks && !r.questions.length && !r.answers?.length) (x.drops ??= []).push({ seq: r.seq, titles: x.asks.questions.map((q) => String(q.title ?? "")) });
      x.asks = r.questions.length ? { questions: r.questions, at: r.at, seq: r.seq } : null;
      // 計画の ask の番号は、新しい並びに合わせる（残した問いは付け直し、ほかは外す）
      if (x.plan) {
        x.plan = renumber(x.plan, r.keep ?? []);
        if (x.plans?.length) x.plans.at(-1).items = x.plan;
      }
      break;
    }
    case "done": {
      const x = ses(r.session);
      if (x) x.finished = true;
      // 実施中なら、予想外だったことを実際と並べて残す（空ならなかった）
      if (x?.go && typeof r.surprise === "string") x.go.surprise = r.surprise;
      if (x?.exec != null && typeof r.surprise === "string") x.surprise = r.surprise;
      break;
    }
    case "hush": {
      const x = ses(r.session);
      if (x?.status === "run" && !(x.turn ?? []).length) x.hush = true;
      break;
    }
    case "check": {
      // 人が押したときの計画の項目と同じものだけ（セッションが書き直していたら触らない）
      const x = ses(r.session), it = x?.plan?.[r.index];
      if (!it || it.who !== "human" || it.text !== r.text) break;
      x.plan = x.plan.map((y, i) => (i === r.index ? { ...y, status: r.done ? "done" : "plan" } : y));
      if (x.plans?.length) x.plans.at(-1).items = x.plan;
      // セッションに伝えるまで残す（次の発言の頭か、動いていればすぐに）
      (x.checks ??= []).push({ seq: r.seq, at: r.at, text: r.text, done: r.done, ...(r.by ? { by: r.by } : {}) });
      break;
    }
    case "plan":
    case "tree": {
      const x = ses(r.session);
      const items = r.kind === "tree" ? fromTree(r.groups) : r.items;
      if (x) { x.plan = items; (x.plans ??= []).push({ seq: r.seq, items }); }
      break;
    }
    case "low": {
      const x = ses(r.session);
      if (x) x.low = !!r.on;
      break;
    }
    case "fold": {
      const x = ses(r.session);
      if (!x) break;
      // 仕上げてから畳む：畳み待ちにして、そのターンの終わりで決める（前の「終えた」は数えない）
      if (r.finish) {
        x.closing = true;
        x.finished = false;
        if (r.handoff) x.flow.push({ who: "note", text: "新しいセッションに引き継ぐよう頼んだ" });
        break;
      }
      // 畳み待ちで動いているものをもう一度畳んだ：止まりしだい畳む
      if (r.on && x.closing && x.status === "run") { x.closing = "now"; break; }
      // 畳めるのは止まっているものだけ
      x.folded = r.on && x.status !== "run" && x.status !== "idle";
      delete x.closing;
      break;
    }
    case "cancel": {
      const s = state.said.find((p) => p.id === r.say);
      if (!s) break;
      s.canceled = true;
      const x = s.session != null ? ses(s.session) : null;
      if (x?.status === "run" && (x.turn ?? []).includes(s.id)) x.flow.push({ who: "note", text: "取り消した" });
      if (s.session != null) orphan(s.session);
      break;
    }
    case "open":
      state.sessions.push({ id: r.session, sym: freeSym(state), name: r.name, at: r.at, opened: r.seq, status: "idle", claude: null, flow: [], last: "", room: r.room ?? null, ...(r.temp ? { temp: true } : {}), ...(r.exec != null ? { exec: r.exec } : {}) });
      break;
    case "turn": {
      const x = ses(r.session);
      if (!x) break;
      // 答えている途中に届いた発言（差し込み）は、いまのターンに足す
      // 止まっているところから発言で始まったターンは、巻き戻せる区切りとして覚える
      if (x.status !== "run" && r.says.length) (x.turns ??= []).push({ say: r.says[0], seq: r.seq, flowAt: x.flow.length, mark: null });
      // ターンが始まったときの質問（届け間違いの発言を付け替えたとき、元に戻すため）
      if (x.status !== "run") x.turnAsks = x.asks ?? null;
      x.turn = x.status === "run" ? [...(x.turn ?? []), ...r.says] : r.says;
      // 起動し直して止まったものは、このターンの頭で伝えた。発言なしで起こしたときは、そうと流れに書く
      if (x.cut) {
        if (!r.says.length) x.flow.push({ who: "note", text: x.cut.by === "human" ? "起動し直したことを伝えた" : "dyve を立て直したことを伝えた" });
        delete x.cut;
      }
      // 動きだす前の状態と畳み（見張りを張り直しただけのターンなら、終わったら戻す）
      if (x.status !== "run") x.prev = { status: x.status, folded: !!x.folded, endedAt: x.endedAt ?? null };
      // 畳んでいたものも、また動きだしたら広げる（もう終わっていないので）
      x.folded = false;
      // 本体が動きはじめた時刻（右のパネルに、動いてからの時間を出す）
      if (x.status !== "run") x.runAt = r.at;
      x.status = "run";
      // 新しく届いた発言があれば、前の「終えた」は取り消す（また言うまで「待ち」）
      if (r.says.length) x.finished = false;
      // 人の発言が差し込まれたら、張り直しだけのターンではなくなる（答えを人に返す）
      if (r.says.length) delete x.hush;
      // 畳み待ちのあいだに人が話しかけたら、畳むのはやめる（また使うので）
      if (r.says.some((id) => state.said.find((p) => p.id === id)?.by == null)) delete x.closing;
      for (const id of r.says) {
        const s = state.said.find((p) => p.id === id);
        if (s) x.flow.push({ who: "human", text: s.fair ?? s.text, say: id, ...(s.by != null ? { by: s.by } : {}), ...(s.planner ? { planner: true } : {}) });
      }
      break;
    }
    case "bind": {
      const x = ses(r.session);
      if (x) { x.claude = r.claude; x.resumeAt = null; }
      break;
    }
    case "step": {
      const x = ses(r.session);
      if (!x) break;
      // 終えたと言ったあとに、前と同じ答えを書き直したものは重ねて出さない
      if (x.finished && r.what === "text" && !r.sub && r.text.trim() === x.flow.findLast((f) => f.who === "ai")?.text.trim()) break;
      // 考えは流れにだけ置く（カードの最後の一行にはしない）
      if (r.what === "think") { x.flow.push({ who: "think", text: r.text, key: r.key }); break; }
      x.flow.push({ who: r.what === "tool" ? "tool" : "ai", text: r.text, ...(r.sub ? { sub: r.sub } : {}), ...(r.id ? { id: r.id } : {}), ...(r.diff ? { diff: true } : {}), ...(r.key ? { key: r.key } : {}), ...(r.talk ? { talk: true } : {}) });
      x.last = r.sub ? `${r.sub}：${r.text}` : r.text;
      // カードの一行がサブエージェントのものか（印を付ける）と、サブエージェントごとのいまの道具
      x.lastSub = r.sub ?? null;
      if (r.sub && r.what === "tool") x.subLast = { ...(x.subLast ?? {}), [r.sub]: r.text };
      if (r.what === "tool" && !r.talk) noteInfo(x, r.text);
      break;
    }
    case "end": {
      const x = ses(r.session);
      if (!x) break;
      // 数えたトークン：5h 枠の減り方の実績と、実施の実際に足す
      const used = spent(r.tok);
      state.spent = (state.spent ?? 0) + used;
      // 実施のセッションなら、そのパネルの実施に数える（パネル自身のターンは計画の側）
      const runs = runsOf(x);
      if (runs) runs.go.tok += used;
      else if (used > 0) {
        const at = Date.parse(r.at);
        state.burn = [...(state.burn ?? []).filter((b) => b.at > at - BURN * 60000), { at, tok: used }];
      }
      if (r.claude) x.claude = r.claude;
      if (r.cum) x.cum = r.cum;
      if (r.mark && x.turns?.length) x.turns.at(-1).mark = r.mark;
      // 答え終えた発言（ほかへ付け替えたものは除く）。人が止めたときは、待たせていた発言も渡さないので同じく終える
      for (const s of state.said) if (s.session === x.id && ((x.turn ?? []).includes(s.id) || r.stopped)) s.done = true;
      x.turn = [];
      x.endedAt = r.at;
      x.compacting = false;
      // 付け替えた発言だけで始まったターンを dyve が止めた：答えも状態も前のまま（チャットにもカードにも出さず、流れに一行だけ）
      if (r.retracted) {
        x.status = x.prev?.status ?? "wait";
        x.folded = !!x.prev?.folded;
        x.endedAt = x.prev?.endedAt ?? x.endedAt;
        x.flow.push({ who: "note", text: "取り消した・付け替えた発言のターンを止めた" });
        break;
      }
      if (r.stopped) {
        // 人が止めたものは、チャットに返さない（止めたのは人なので知っている）
        x.status = "stop";
        // 畳み待ちで止めたものは、そのまま畳む
        if (x.closing) { x.folded = true; delete x.closing; }
        // いっしょに止まったもの・動いたままのものと、画面に残した質問を書く
        x.flow.push({ who: "note", text: `止めた${r.lost?.length ? `。裏で動いていた ${r.lost.join("・")} も止まった` : ""}${r.kept?.length ? `。裏の ${r.kept.join("・")} は動いたまま` : ""}${x.asks ? "。質問は画面に残してある" : ""}` });
        // ターンだけを止めたときは、裏のものは動いたまま
        if (!r.kept?.length) { x.agents = []; x.agentKeys = []; x.agentKinds = []; x.agentSince = []; }
        if (runs && runs !== x) { keepAct(state, runs, r.at, "back", r, x); runs.stage = "back"; }
        else if (runs) runs.stage = "back";
        break;
      }
      // 見張りを張り直しただけのターン：答えはチャットに流さず、カードの答えと状態も前のまま（流れには一行残す）
      const hush = x.hush && !r.error;
      delete x.hush;
      if (hush) {
        x.status = x.prev?.status ?? "wait";
        x.folded = !!x.prev?.folded;
        // 新しい答えの印も付けない
        x.endedAt = x.prev?.endedAt ?? x.endedAt;
        x.flow.push({ who: "note", text: "見張りを張り直した" });
        break;
      }
      // 終えたと言ったターンは「終了」、ほかは人を「待ち」
      x.status = r.error ? "fail" : x.finished ? "done" : "wait";
      // 実施中：終えたら済み（実際を見込みと並べて残す）。外のものを待って止まっただけ・裏のものに任せて止まっただけなら実施のまま。ほかは戻った
      // 実施のセッションの問いにパネルの答えを待っているあいだも、実施のまま
      if (runs) {
        if (x.status === "done") {
          if (x !== runs && typeof x.surprise === "string") runs.go.surprise = x.surprise;
          runs.stage = "done";
          runs.act = keepAct(state, runs, r.at, "done", r, x);
          // 済んだ実施のセッションは畳む（中身はパネルから覗ける）
          if (x !== runs) x.folded = true;
        } else if (!held(x) && !x.query && !x.agents?.length) { keepAct(state, runs, r.at, "back", r, x); runs.stage = "back"; }
      }
      // 畳み待ち：仕上げて done で終えたら畳む。done なしで終えたら（閉じない理由を答えた）開いたまま
      if (x.closing) {
        if (x.closing === "now" || (x.finished && !r.error)) x.folded = true;
        else x.flow.push({ who: "note", text: "閉じなかった（理由は答えに）" });
        delete x.closing;
      }
      // 返事が空のターン（裏でサブエージェントを待ったときなど）は、最後の本文を返事にする
      const said = x.flow.filter((f) => f.who === "ai").at(-1)?.text;
      x.last = r.error ? r.error : r.result?.trim() ? r.result : said ?? x.last;
      if (r.error) x.flow.push({ who: "error", text: r.error });
      if (!x.hidden) state.chat.push({ reply: x.id, text: x.last, error: !!r.error });
      break;
    }
    case "prompt": {
      const t = ses(r.session)?.turns?.find((u) => u.say === r.say);
      if (t) t.prompt = r.uuid;
      break;
    }
    case "rewind": {
      const x = ses(r.session);
      const i = x?.turns?.findIndex((t) => t.say === r.say) ?? -1;
      if (!x || i < 0 || !rewindable(x, r.say)) break;
      const t = x.turns[i];
      // その発言から後の発言は、答え終えたことにする（取り消しや付け替えの的にしない）
      const gone = new Set(x.flow.slice(t.flowAt).filter((f) => f.say != null).map((f) => f.say));
      for (const s of state.said) if (gone.has(s.id) && s.session === x.id) Object.assign(s, { done: true, rewound: true });
      x.flow = [...x.flow.slice(0, t.flowAt), { who: "note", text: r.files ? "ここまで戻した（ファイルも）" : "ここまで戻した" }];
      // 最初の発言まで戻したら、会話を新しく始める。そうでなければ、一つ前のターンの最後の答えから枝分かれさせる
      x.resumeAt = i ? x.turns[i - 1].mark : null;
      if (!i) x.claude = null;
      x.turns = x.turns.slice(0, i);
      x.last = x.flow.filter((f) => f.who === "ai").at(-1)?.text ?? "";
      if (x.asks && x.asks.seq > t.seq) x.asks = null;
      x.plans = (x.plans ?? []).filter((u) => u.seq < t.seq);
      x.plan = x.plans.at(-1)?.items ?? null;
      x.info = [];
      break;
    }
    case "mode":
      state.mode = { ...(state.mode ?? { plan: true, run: false }), ...(r.plan != null ? { plan: r.plan } : {}), ...(r.run != null ? { run: r.run } : {}) };
      break;
    case "stage": {
      const x = ses(r.session);
      if (!x) break;
      // 実施中に計画へ戻したときも、そこまでの実際を残す
      if (x.stage === "run" && x.go) keepAct(state, x, r.at, "plan");
      if (r.to === "run") { x.stage = "prep"; delete x.ready; delete x.go; delete x.act; }
      else {
        // パネルが自分で取り下げた（unready）：カードとタイムラインの流れに出す（黙って消えると、人には壊れたように見える）
        if (r.by === "session" && x.stage) {
          const text = `${x.sym} が実施から取り下げた${r.why ? `：${r.why}` : ""}`;
          x.flow.push({ who: "note", text });
          state.lineNotes = [...(state.lineNotes ?? []), { at: r.at, seq: r.seq, text }].slice(-NOTES);
        }
        delete x.stage; delete x.ready; delete x.go;
      }
      break;
    }
    case "ready": {
      const x = ses(r.session);
      // やるだけにできるのは、人が実施に移したものだけ（実施中に見込みを直したときは、段階はそのまま）
      if (!x?.stage || x.stage === "done") break;
      // first：この準備で最初に出した見込み（実施中に直しても残す。見込みの直し方も実績にするため）
      // spec は書き直さなければ前のまま
      const spec = r.spec ?? x.ready?.spec;
      x.ready = { min: r.min, tok: r.tok, after: r.after, ...(r.note ? { note: r.note } : {}), ...(spec ? { spec } : {}), seq: r.seq, at: r.at, first: x.ready?.first ?? { min: r.min, tok: r.tok } };
      if (x.stage !== "run") x.stage = "ready";
      break;
    }
    case "go": {
      const x = ses(r.session);
      if (!x || x.stage !== "ready") break;
      x.stage = "run";
      x.go = { at: r.at, seq: r.seq, five: r.five, tok: 0, ...(r.exec != null ? { exec: r.exec } : {}) };
      break;
    }
    case "lineup": {
      // 読めなかったときは、順番と条件は前のまま、読めなかったことだけを流れに残す
      if (!r.error) state.lineup = { order: r.order, why: r.why, after: r.after, hold: r.hold, now: r.now, ...(r.reserve ? { reserve: r.reserve } : {}), note: r.note, at: r.at, seq: r.seq };
      if (r.note || r.error) state.lineNotes = [...(state.lineNotes ?? []), { at: r.at, seq: r.seq, text: r.note || r.error, ...(r.error ? { error: true } : {}) }].slice(-NOTES);
      break;
    }
    case "pask":
      state.pask = r.questions.length ? { questions: r.questions, at: r.at, seq: r.seq } : null;
      break;
    case "panswer": {
      const q = state.pask?.questions?.[r.index];
      if (!q) break;
      state.panswers = [...(state.panswers ?? []), { title: q.title, answer: r.answer, at: r.at }].slice(-ANSWERS);
      const rest = state.pask.questions.filter((_, i) => i !== r.index);
      state.pask = rest.length ? { ...state.pask, questions: rest } : null;
      break;
    }
    case "query": {
      const x = ses(r.session);
      if (!x) break;
      // 答えずに止めてもらった問いは、止まったわけに残す
      if (r.stop && x.query) x.queryStop = x.query.questions.map((q) => String(q.title ?? ""));
      x.query = r.questions.length ? { questions: r.questions, at: r.at, seq: r.seq } : null;
      break;
    }
    case "notice":
      (state.notices ??= []).push({ seq: r.seq, at: r.at, by: r.session, text: r.text });
      state.chat.push({ notice: r.seq, by: r.session, text: r.text });
      state.undo = null;
      break;
    case "room":
      useRoom(state, r.path);
      break;
    case "quota": {
      // 同じ枠のあいだに割合が増えたら、そのあいだに数えたトークンと並べて、減り方の実績にする
      const q = state.quota;
      if (q && q.fiveAt === r.fiveAt && r.five != null && q.five != null && r.five > q.five && state.spent > 0) {
        state.rate = { tok: (state.rate?.tok ?? 0) + state.spent, pct: (state.rate?.pct ?? 0) + (r.five - q.five) };
      }
      if (!q || q.fiveAt !== r.fiveAt || (r.five ?? 0) !== (q.five ?? 0)) state.spent = 0;
      state.quota = { five: r.five, fiveAt: r.fiveAt, week: r.week, weekAt: r.weekAt, status: r.status, at: r.at };
      if (r.five != null) {
        const at = Date.parse(r.at), f = state.fives ?? [];
        if (f.at(-1)?.v !== r.five) state.fives = [...f.filter((p) => p.at > at - FIVES_KEEP * 60000), { at, v: r.five }];
      }
      break;
    }
    case "links":
      state.links = r.rules;
      break;
    case "call":
      state.call = r.name || CALL;
      break;
    case "k2":
      state.k2 = [...state.k2, { session: r.session, act: r.act, rules: r.rules, ...(r.decision ? { decision: r.decision } : {}), ...(r.proposal ? { proposal: r.proposal } : {}), at: r.at }].slice(-K2KEEP);
      break;
    case "set": {
      // 前の版の枠の線（cap：使ってよい割合）は、計画に残す割合（keep）に読み替える
      const [key, value] = r.key === "cap" ? ["keep", 100 - r.value] : [r.key, r.value];
      // 今はもうない値（前の版で選んだもの）は、既定に戻す
      state.settings[key] = SETTINGS[key]?.includes(value) ? value : SETTINGS[key]?.[0];
      break;
    }
    case "reset": {
      const before = { since: state.since, chat: state.chat, notices: state.notices ?? [] };
      state.undo = { ...before, hidden: shelve(state, r), seq: r.seq };
      break;
    }
    case "restore": {
      // 履歴の区切りに戻る：いまの画面はリセットと同じく履歴へ入れ、その区切りのチャットとセッションを戻す
      const h = state.history.find((e) => e.seq === r.era);
      if (!h) break;
      // 一枚だけ戻す：その区切りからそのセッションを外して、いまのボードに足す（記号がぶつかれば付け直す）
      if (r.session != null) {
        const x = h.sessions.includes(r.session) ? ses(r.session) : null;
        if (!x) break;
        h.sessions = h.sessions.filter((id) => id !== r.session);
        if (shown(state).some((y) => y.sym === x.sym)) x.sym = freeSym(state);
        x.hidden = false;
        break;
      }
      shelve(state, r);
      state.history = state.history.filter((e) => e !== h);
      for (const id of h.sessions) {
        const x = ses(id);
        if (!x) continue;
        // 今も一覧にあるもの（動いていて外さなかったもの）と記号がぶつかれば、空いた記号に付け直す
        if (shown(state).some((y) => y.sym === x.sym)) x.sym = freeSym(state);
        x.hidden = false;
      }
      state.chat = [...h.chat, ...state.chat];
      state.since = h.since ?? 0;
      state.undo = null;
      break;
    }
    case "undo": {
      const u = state.undo;
      if (!u) break;
      for (const x of state.sessions) if (u.hidden.includes(x.id)) x.hidden = false;
      state.chat = [...u.chat, ...state.chat];
      state.notices = [...(u.notices ?? []), ...(state.notices ?? [])];
      state.since = u.since;
      if (state.history.at(-1)?.seq === u.seq) state.history.pop();
      state.undo = null;
      break;
    }
  }
  return state;
}
