// dyve がセッションと係に貸す道具（MCP の口）。セッションごとに /mcp/<鍵>/<セッション> を渡し、Streamable HTTP の最小限で答える
//   ask：人に聞く（質問・背景・選択肢ごとの効き目・おすすめ）。画面の下に一問ずつ出る
//   plan：計画・やっている・済んだの並びを書く。カードと覗いた画面の右に出る
//   done：頼まれたことを終えたと言う。ターンが終わるとカードが「終了」になる（畳まない。人が話しかければまた動く）。
//         答えを書く前に呼ぶ（道具のあとには何か書かないとターンが終わらないので、答えのあとに呼ぶと答えを書き直してしまう）
//   name：セッションの名前と、この仕事の頼み（目的を一行で）を付ける。名前は一覧のカードに、頼みは覗いた画面の右に出る。人が直したものは変えない
//   relay：ほかのセッションに伝える。宛先には発言と同じ道で「〜からの伝言」として届く（チャットにも出て、人が取り消し・付け替えできる）。
//          宛先を all にすると掲示になり、いまのボードのセッションの次のターンの頭に載る（あとから起こすものにも。リセットで消える）
//   open：新しいセッションを、自分で書いた頼み文で起こす（人に頼まれた・人が決めた仕事を手分けするとき。チャットに起こした印が出て、人が取り消せる）
//   pass：受け持ちでない人の発言を、受け持つセッションへ回す（人が付け替えるのと同じ。宛先には人の発言として届く。チャットでは回した印が付き、人が戻せる）
//   ready：実施に移したパネルが、やるだけの頼み文（spec）と見込みを知らせる。reply：実施のセッションからの問いに、パネルが答える
//   （実施のセッションの ask は、人ではなくパネルに回る）
//   quiet：人の発言なしで起きたターン（裏の見張りが時間切れで終わったなど）で、見張りを張り直しただけと言う。答えはチャットに流さず、カードも前のまま
// 係には /mcp/<鍵>/kakari を渡す（session：セッションのやり取りを読む。ask：届け先を人に聞く）
// 鍵は起動ごとに作る（ほかのプロセスから書かれないように）

import { shown, pinSyms } from "./state.js";
import { calibText, unstaged } from "./timeline.js";

// ask の題の長さ（画面で切れずに読める）・伝言の長さ
const TITLE_MAX = 24;
const RELAY_MAX = 4000;
// spec の長さ
const SPEC_MAX = 12000;
// open で一度に起こせる数
const OPEN_MAX = 5;
const clip = (s, n) => { s = String(s ?? "").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

export const TOOLS = [
  {
    name: "ask",
    description: [
      "人に決めてもらうことがあるときに使う。人の画面の下に、質問が一問ずつ出て、人は選択肢を押して答える（いくつも選べる問いは multi にする）。人は選択肢に但し書きを添えたり、書くだけで答えたりもできる（答えは「A（ただし〜）」の形で届く）。",
      "質問ごとに、なぜ聞くのか（背景）と、選択肢ごとにそれを選ぶと何が変わるか（効き目）を、人がそれだけ読んで決められるように文で書く。勧めるものがあれば recommended にする。",
      "答えは、人の次の発言として届く。呼んだあと、答えを待たずに進められることがなければ、そこでターンを終える。呼ぶたびに、前の質問は置き換わる。",
      "人が文章で答えた・もう要らなくなったなど、画面の質問を下げたいときは、questions を空にして呼ぶ。出し直したり下げたりすると、plan の項目の ask の番号は外れるので、答えを待っている項目があれば plan も書き直す。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 0,
          maxItems: 6,
          description: "空なら、画面の質問を下げる",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: `短い見出し（10 字くらい、${TITLE_MAX} 字まで。文にしない。説明は why に）` },
              why: { type: "string", description: "なぜ聞くのか。決めるのに要る背景" },
              multi: { type: "boolean", description: "いくつでも選べる問いなら true（答えは「A、C」と並んで届く）" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 6,
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "選択肢の名前（短く）" },
                    effect: { type: "string", description: "それを選ぶと何が変わるか" },
                    recommended: { type: "boolean" },
                    stage: { type: "string", enum: ["run"], description: "実施に移すかを聞く問いの、移す選択肢にだけ \"run\" を付ける。人がそれを選ぶと、dyve がこのパネルを実施に移す（そのあと spec と見込みを書く頼みが届く）" },
                  },
                  required: ["label"],
                },
              },
            },
            required: ["title", "options"],
          },
        },
      },
      required: ["questions"],
    },
  },
  {
    name: "plan",
    description: [
      "この仕事の計画を、人に見せる単位の項目の並びで書く（細かい手順ではなく、人が読んでずれに気づける大きさ。20 まで）。人は一覧のカードと覗いた画面の右でこれを見る。",
      "手を動かす前に、まず計画を書いて呼ぶ。人はそれを読んで、ずれていれば途中で言い直す（待たずに進めてよい）。",
      "計画は約束ではなく、いまの見通し。いつ呼び直してもよい（ターンの途中でも、道具の合間でも）。項目を始めたら doing、済んだら done にし、やってみて違った・人に言い直されたときは足したり消したり並べ替えたりして、そのたびに並びの全体を書き直して呼ぶ。人に言い直されたら、続ける前にまず書き直す。",
      "聞かずに自分で決めたことは、その項目の note に「〜にした（理由）」と書く。項目が ask の質問の答えを待っているなら、ask にその質問の番号（1 から。いま画面に出ている並び）を書く。",
      "外のもの（CI・デプロイ・相手の返事・決めた日付など）が終わるのを待っている項目は wait にし、note に何を待っているかを書く（人のカードに砂時計で出る。待つものだけが残ったセッションは、人には保留と見える）。",
      "人にやってもらう手順は、who を human にした項目として並べる（人のカードに人の形で、次にやる一つが出る）。人が済ませたと言ったら done にして書き直す。",
      "その手順が人の手元で動かすシェルのコマンドなら、run にそのコマンドを書く（項目に ▶ が出て、人が押すとターミナルの窓で動き、結果があなたに届く。終了コード 0 なら dyve が済みにする）。押した窓は入力も受け取れる。",
      "wait の項目を裏のコマンド（run_in_background の見張り）で待つなら、watch にそのコマンドに付けた description と同じ文を書く（人の画面で見張りが動いているかが見え、止まっていれば次のターンの頭で知らせる）。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          maxItems: 20,
          description: "項目の配列（JSON の文字列にせず、配列のまま渡す）。空なら計画を空にする",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "何をするか（短く）" },
              status: { type: "string", enum: ["plan", "doing", "wait", "done"], description: "plan：これから。doing：やっている。wait：外のものを待っている（note に何を）。done：済んだ" },
              who: { type: "string", enum: ["human"], description: "人がやる項目なら human（あなたがやる項目には書かない）" },
              note: { type: "string", description: "自分で決めたことと理由・結果の一言（なければ書かない）" },
              ask: { type: "integer", description: "答えを待っている質問の番号（1 から）" },
              run: { type: "string", description: "人がやる項目（who: human）で、人に押して動かしてもらうシェルのコマンド" },
              watch: { type: "string", description: "wait の項目を待つ裏のコマンドの description（同じ文）" },
            },
            required: ["text", "status"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "done",
    description: [
      "頼まれたことを終えて、人に聞いていることも続けることもないときに、答えを書く前に呼ぶ。呼んだあとに答えを一度だけ書いて、ターンを終える（答えはそのあとの文が人に届く）。ターンが終わると、人の画面のカードが「待ち」ではなく「終了」になる。",
      "カードは閉じない。人が続きを話しかければ、また動く。人に決めてもらうこと・答えを待っていることがあるときは呼ばない。",
      "実施（人が実施に移し、dyve が番を回したもの）を終えるときは surprise を必ず書く。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        surprise: { type: "string", description: "実施を終えるとき：準備の段階で見込んでいなかったこと（思ったより大きかった・知らなかった仕組み・計画を変えたところ・止まりかけた問い）を一行ずつ。なければ空の文字。dyve が実績として残し、次からの見込みを良くするのに使う" },
      },
    },
  },
  {
    name: "name",
    description: [
      "このセッションの名前を付ける。人の画面の一覧のカードに出て、人はこれで仕事を見分ける。",
      "何の仕事かわかる短い名詞（10 字くらい）にする。dyve が名前は仮だと知らせたときと、話の中身が名前から離れたときに呼ぶ。",
      "goal には、このセッションで何を達成するか（人の頼みの目的）を一行で書く。人は何枚ものパネルを回していて、覗いた画面の右の一番上でこれを読んで目的を思い出す。最初に名前を付けるときと、人の頼みが変わって目的が変わったときに書き直す（手順や進み具合は plan に書く）。",
      "人が画面で直した名前・頼みは変わらない（返事にそう出る）。",
    ].join(""),
    inputSchema: { type: "object", properties: { name: { type: "string", description: "短い名前（10 字くらい）" }, goal: { type: "string", description: "このセッションで達成すること（一行。80 字くらいまで）" } }, required: ["name"] },
  },
  {
    name: "relay",
    description: [
      "ほかのセッションに伝える。宛先には、人の発言と同じように次のターンで届く（答えている途中なら差し込まれる）。人の画面のチャットにも、あなた → 宛先と本文が出る。",
      "使うのは、人に「B に伝えて」と頼まれたときと、調べてわかったことが宛先のセッションの仕事（計画・やっている項目）に直に効くとき。宛先の記号は、ターンの頭の［dyve：…］のほかのセッションの一覧から選ぶ。",
      "宛先がそれだけ読んで動けるように、わかったことと根拠を書く。返事は求めない（宛先の答えは人が見る）。伝言を受け取ったターンで、送り手に relay で返さない。",
      "ほかのセッション全部に効く取り決め（「検証環境に出すときは C に頼む」など）は、to を all にして掲示にする。掲示はいまのボードのセッションの次のターンの頭に載り、あとから起こすセッションにも最初のターンで届く（すぐには起こさない。急ぐ宛先には別に relay する）。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: { to: { type: "string", description: "宛先のセッションの記号（B など）。全員への掲示なら all" }, text: { type: "string", description: "伝えること" } },
      required: ["to", "text"],
    },
  },
  {
    name: "pass",
    description: [
      "届いた人の発言が、あなたの受け持ちではなく、ほかのセッションの仕事のとき（人が覗く先を間違えた・係が届け先を間違えた）、その発言を受け持つセッションへ回す。人が付け替えるのと同じで、宛先には人の発言として届く。人の画面のチャットには、あなたが回した印が付き、人は違えば戻せる。",
      "呼ぶのは、手を動かす前、受け持ちでないとはっきりしているときだけ。一部だけがあなたの受け持ちなら回さず、自分の分を進める（ほかの分は答えに書くか、relay で知らせる）。宛先の記号は、ターンの頭の［dyve：…］のほかのセッションの一覧から選ぶ。どれにも当たらず新しい仕事なら to を new にする。",
      "回した発言は、あなたは進めない。答えには「X へ回した」と一言だけ書いて終える。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "宛先のセッションの記号（B など）。新しく起こすなら new" },
        say: { type: "integer", description: "回す発言の番号。このターンに人の発言が一つだけなら書かない" },
      },
      required: ["to"],
    },
  },
  {
    name: "open",
    description: [
      "新しいセッションを、あなたが書いた頼み文で起こす（一度に 5 つまで）。起こしたセッションには、あなたが起こした頼みとして最初のターンで届き、人の画面のチャットにも、あなた → 新しいセッションと頼み文が出る（人は取り消せる）。",
      "使うのは、人に「それぞれ起こして」「分けて進めて」と頼まれたときと、人と決めた仕事をあなたの受け持ちの外へ手分けするとき。頼み文を答えに書いて人に貼り直させる代わりに使う。人の発言を回すだけなら pass を使う。",
      "頼み文は、受け取ったセッションがそれだけ読んで始められるように書く（目的・場所・決まっていること・終わりの形）。起こしたあと、返事は待たない（答えは人が見る）。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array", minItems: 1, maxItems: OPEN_MAX,
          items: { type: "object", properties: { text: { type: "string", description: "頼み文" }, name: { type: "string", description: "短い名前（10 字くらい。なければ頼み文の頭から仮に付ける）" } }, required: ["text"] },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "quiet",
    description: [
      "人の発言なしで起きたターン（裏で回していた見張りのコマンドが時間切れで終わったなど）で、変化がなく、見張りを張り直しただけのときに呼ぶ。そのターンの答えは人のチャットに流さず、カードの答えと状態も前のままにする（覗いた画面の流れには一行残る）。",
      "呼んだら、答えは一言で終える。変化があった・人に伝えることがある・人の発言が届いたターンでは呼ばない。",
    ].join(""),
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ready",
    description: [
      "人がこのパネルを実施に移したあと、人がいなくても止まらずにやり切れる頼み文（spec）を書けたら呼ぶ。spec と、見込み（かかる時間とトークン）と、先に済んでいてほしいほかのセッションを知らせる。",
      "dyve は見込みと前後から、いつどの枠で動かすかを計算してタイムラインに並べ、実施が ON で番が来たら、spec だけを持ったまっさらな実施のセッションを起こしてやらせる（この会話は読めない）。あなたは実施を始めない。",
      "人に決めてもらうことが残っていれば、先に ask で出しておく（答えが来るまでは順番が来ても動かさない）。見通しや spec が変わったら、また呼んで直してよい（spec を書かなければ前のまま）。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        minutes: { type: "integer", description: "やり切るまでにかかる見込みの時間（分）" },
        tokens: { type: "integer", description: "使う見込みのトークン（入力・出力・キャッシュに書いた分。キャッシュから読んだ分は数えない。サブエージェントも込み）" },
        after: { type: "array", items: { type: "string" }, description: "先に実施が済んでいてほしいパネルの記号（なければ空）。待つのは実施に移ったパネルだけ。実施に移っていないパネルや外のことは待たない" },
        note: { type: "string", description: "見込みの根拠や、実施で気をつけること（一行）" },
        spec: { type: "string", description: `実施のセッションに渡す頼み文（${SPEC_MAX} 字まで）。目的・場所・決まったことと理由・やる順・終わりの形・やってよい外に届くこと・触らないもの` },
      },
      required: ["minutes", "tokens", "spec"],
    },
  },
  {
    name: "unready",
    description: [
      "自分が ready で出したものを取り下げ、タイムラインの並びから外す（パネルは計画に戻る）。実施がもう始まっていれば、実施のセッションを止めて取り下げる（そこまでの実際は残る）。",
      "使うのは、人が「パネルで引き継いで」「実施はやめて」と言ったときや、spec の前提が崩れて実施に流すべきでなくなったとき。外したことは人のカードとタイムラインに出る。",
    ].join(""),
    inputSchema: { type: "object", properties: { why: { type: "string", description: "取り下げるわけ（一行）" } }, required: ["why"] },
  },
  {
    name: "reply",
    description: [
      "このパネルを実施している実施のセッションから問いが届いたら、答える。答えは実施のセッションの次の発言として届き、実施が続く。",
      "人と決めたこと・spec・手元で確かめられることから答える。人に聞かないと答えられないときは、stop を true にして呼ぶ（text には、なぜ止めるかを一行）。実施は止まり、パネルは「戻った」になる。そのあと人に ask で聞き、決まったら spec を直して ready で出し直す。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "問いへの答え（stop なら止めるわけ）" },
        stop: { type: "boolean", description: "人に聞かないと答えられないので、実施を止める" },
      },
      required: ["text"],
    },
  },
];

// 実施のセッションなら、実施しているパネル（いま実施中のもの）。ほかは null
const panelOf = (state, session) => {
  const me = state.sessions.find((x) => x.id === session);
  const p = me?.exec != null ? state.sessions.find((x) => x.id === me.exec) : null;
  return p?.stage === "run" && p.go?.exec === session ? p : null;
};



// 受け取ったものを、記録に置ける形に整える（長すぎるものは切る）
// lim：背景（why）と選んだときのこと（effect）の長さ。人の画面に出すものは短く、パネルへの問いは長く読める
export const ASK_LIM = { why: 600, effect: 300 };
export const QUERY_LIM = { why: 2000, effect: 600 };
// 背景・選んだときのことが長すぎれば、断る文（黙って切ると、受け手が中身を読めないまま決めてしまう）
export function askTooLong(args, lim = ASK_LIM) {
  const qs = Array.isArray(args?.questions) ? args.questions : [];
  const why = qs.some((q) => String(q?.why ?? "").trim().length > lim.why);
  const eff = qs.some((q) => (Array.isArray(q?.options) ? q.options : []).some((o) => String(o?.effect ?? "").trim().length > lim.effect));
  if (!why && !eff) return null;
  return `${[why ? `why は ${lim.why} 字まで` : "", eff ? `effect は ${lim.effect} 字まで` : ""].filter(Boolean).join("・")}。黙って切らずに返した（どこにも出していない）。要点に絞るか、長い中身はファイルに書いてその場所を書き、呼び直して`;
}
export function questionsOf(args, lim = ASK_LIM) {
  const qs = Array.isArray(args?.questions) ? args.questions : [];
  return qs.slice(0, 6).map((q) => ({
    title: clip(q?.title, 40),
    why: clip(q?.why, lim.why),
    ...(q?.multi === true ? { multi: true } : {}),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 6).map((o) => ({ label: clip(o?.label, 60), effect: clip(o?.effect, lim.effect), ...(o?.recommended ? { recommended: true } : {}), ...(lim === ASK_LIM && o?.stage === "run" ? { stage: "run" } : {}) })).filter((o) => o.label),
  })).filter((q) => q.title && q.options.length);
}

const STATUSES = ["plan", "doing", "wait", "done"];
// 項目の並びを取り出す。配列を JSON にした文字列で渡されることがあるので、そのときは読んでみる。読めなければ null
export function itemsOf(args) {
  let v = args?.items;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  return Array.isArray(v) ? v : null;
}
export function planOf(args) {
  const items = itemsOf(args) ?? [];
  return items.slice(0, 20).map((it) => ({
    text: clip(it?.text, 80),
    status: STATUSES.includes(it?.status) ? it.status : "plan",
    ...(it?.note ? { note: clip(it.note, 300) } : {}),
    ...(Number.isInteger(it?.ask) && it.ask > 0 ? { ask: it.ask } : {}),
    ...(it?.who === "human" ? { who: "human" } : {}),
    ...(it?.who === "human" && typeof it?.run === "string" && it.run.trim() ? { run: String(it.run).trim().slice(0, 4000) } : {}),
    ...(typeof it?.watch === "string" && it.watch.trim() ? { watch: clip(it.watch, 80) } : {}),
  })).filter((it) => it.text);
}
const PLAN_FORM = '形は {"items": [{"text": "何をするか", "status": "plan|doing|wait|done"}]}。items は文字列にせず、配列のまま渡して呼び直して';

// JSON-RPC の一通に答える（道具の口に共通のところ）。call(name, args, ok) が道具を動かす（知らない道具なら null）
function rpc(m, tools, call) {
  const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  if (m?.id === undefined) return null; // 通知（notifications/initialized など）
  switch (m.method) {
    case "initialize":
      return ok({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "dyve", version: "1" } });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools });
    case "tools/call": {
      const name = m.params?.name;
      return call(name, m.params?.arguments ?? {}, ok, fail) ?? fail(-32602, `知らない道具：${name}`);
    }
    default:
      return fail(-32601, `知らない呼び出し：${m.method}`);
  }
}

// セッションの道具の口に答える。返すのは送り返すもの（通知なら null）
// send(to, say)：伝言（relay）を宛先のセッションに渡す。pass(say, to)：人の発言を宛先へ回す（to はセッションの番号か "new"。回せたら true）
// spawn(text, name)：頼み文で新しいセッションを起こす（起こしたセッションの番号。起こせなければ null）
// unstage(session)：実施中のパネルを計画に戻す（実施のセッションを止める。人がカードで計画に戻すのと同じ）
export function answer(log, session, m, send = null, pass = null, spawn = null, unstage = null) {
  return rpc(m, TOOLS, (name, args, ok, fail) => {
    if (!log.state.sessions.some((x) => x.id === session)) return fail(-32602, "そのセッションはない");
    if (name === "ask") {
      // 実施のセッションの問いは、人ではなく、実施しているパネルのセッションに回す
      const panel = panelOf(log.state, session);
      if (panel) {
        if (!Array.isArray(args.questions) || !args.questions.length) {
          log.add("query", { session, questions: [] });
          return ok({ content: [{ type: "text", text: "パネルへの問いを下げた" }] });
        }
        const tooLong = askTooLong(args, QUERY_LIM);
        if (tooLong) return ok({ content: [{ type: "text", text: tooLong }], isError: true });
        const questions = questionsOf(args, QUERY_LIM);
        if (!questions.length) return ok({ content: [{ type: "text", text: "問いが読めなかった。title と、2 つ以上の options（label）を書いて呼び直して" }], isError: true });
        if (!send) return ok({ content: [{ type: "text", text: "いまは聞けない" }], isError: true });
        log.add("query", { session, questions });
        const text = questions.map((q, i) => [`${i + 1}. ${q.title}${q.why ? `：${q.why}` : ""}`, ...q.options.map((o) => `   - ${o.label}${o.recommended ? "（おすすめ）" : ""}${o.effect ? `：${o.effect}` : ""}`)].join("\n")).join("\n");
        const r = log.add("say", { text, to: panel.id, by: session, query: true });
        send(panel.id, r.seq);
        return ok({ content: [{ type: "text", text: `人ではなく、パネル ${panel.sym}「${panel.name}」に聞いた。答えは次の発言で届く。答えを待たずに進められることがあれば進め、なければ一言で答えてターンを終える（答えを待つあいだは実施のまま）` }] });
      }
      // 空の ask は、質問を下げる
      if (!Array.isArray(args.questions) || !args.questions.length) {
        log.add("asks", { session, questions: [], by: "session" });
        return ok({ content: [{ type: "text", text: "人の画面の質問を下げた" }] });
      }
      // 長すぎる題は黙って切らずに返す（画面で切れて、人に読めない）
      const long = args.questions.map((q) => String(q?.title ?? "").trim()).filter((t) => t.length > TITLE_MAX);
      if (long.length) return ok({ content: [{ type: "text", text: `題が長すぎる（${long.map((t) => `「${clip(t, 30)}」`).join("")}）。人の画面には何も出していない。title は ${TITLE_MAX} 字までの短い見出し（名詞で、10 字くらい）にし、説明は why に書いて呼び直して` }], isError: true });
      const tooLong = askTooLong(args);
      if (tooLong) return ok({ content: [{ type: "text", text: tooLong }], isError: true });
      // 問いごとの ID（記録の番号と並び。決断ルールの記録で、聞いたことと答えを結ぶ）
      const questions = questionsOf(args).map((q, i) => ({ ...q, id: `dyve-${log.state.seq + 1}-${i + 1}` }));
      if (!questions.length) return ok({ content: [{ type: "text", text: "質問が読めなかった。title と、2 つ以上の options（label）を書いて呼び直して" }], isError: true });
      log.add("asks", { session, questions, by: "session" });
      return ok({ content: [{ type: "text", text: `${questions.length} 問を人の画面に出した。答えは人の次の発言で届く。plan で答えを待っている項目があれば、この並びの番号で書き直して` }] });
    }
    if (name === "plan") {
      // 読めなかったものを黙って空の計画にしない（セッションは出したと思って人に答えてしまう）。どう直せばよいかを返す
      const raw = itemsOf(args);
      if (!raw) return ok({ content: [{ type: "text", text: `計画が読めなかった（items が項目の配列でない）。人の画面には何も出していない。${PLAN_FORM}` }], isError: true });
      const items = planOf({ items: raw });
      if (raw.length && !items.length) return ok({ content: [{ type: "text", text: `計画の項目が一つも読めなかった（どの項目にも text がない）。人の画面には何も出していない。${PLAN_FORM}` }], isError: true });
      log.add("plan", { session, items });
      // 読み替えたことは、成功の返事に添える（次から直せるように）
      const notes = [];
      if (typeof args.items === "string") notes.push("items が文字列で届いたので、JSON として読んだ。次からは配列のまま渡して");
      const odd = [...new Set(raw.map((it) => it?.status).filter((v) => v !== undefined && !STATUSES.includes(v)).map(String))];
      if (odd.length) notes.push(`status の ${odd.map((v) => `「${v}」`).join("")} は使えないので plan（これから）として読んだ。status は plan・doing・wait・done のどれか`);
      const lost = raw.length - items.length;
      if (lost > 0) notes.push(`${lost} 項目は読めなかった（text がない・20 項目を超えた）ので外した`);
      return ok({ content: [{ type: "text", text: [items.length ? `人の画面のカードと右に ${items.length} 項目の計画を出した。見通しが変わったら、いつでも書き直して` : "人の画面の計画を空にした", ...notes].join("。") }] });
    }
    if (name === "done") {
      const me = log.state.sessions.find((x) => x.id === session);
      if ((panelOf(log.state, session) || (me?.stage === "run" && me.go?.exec == null)) && typeof args.surprise !== "string") return ok({ content: [{ type: "text", text: "実施を終える done には surprise を書いて呼び直す。準備の段階で見込んでいなかったことを一行ずつ。なければ空の文字" }], isError: true });
      log.add("done", { session, ...(typeof args.surprise === "string" ? { surprise: args.surprise } : {}) });
      // 計画を閉じ忘れたまま終えると、カードが作業中に見える。あなたの項目が残っていれば、書き直してもらう
      const left = (log.state.sessions.find((x) => x.id === session)?.plan ?? []).filter((it) => it.who !== "human" && (it.status === "plan" || it.status === "doing"));
      const fix = left.length ? `。ただ、計画にまだ済んでいないあなたの項目がある（${left.map((it) => `「${it.text}」`).join("")}）。済んだなら done に、外のものを待つなら wait に、やらないなら消して、先に plan を書き直して` : "";
      return ok({ content: [{ type: "text", text: `ターンが終わると、人の画面のカードが「終了」になる。このあとに人への答えを一度だけ書いて終える（もう答えを書いてあれば、書き直さずに一言で終える）${fix}` }] });
    }
    if (name === "name") {
      const n = clip(String(args.name ?? "").replace(/\s+/g, " "), 20);
      const g = clip(String(args.goal ?? "").replace(/\s+/g, " "), 200);
      if (!n) return ok({ content: [{ type: "text", text: "名前が空。name に短い名前を書いて呼び直して" }], isError: true });
      const me = log.state.sessions.find((x) => x.id === session);
      const said = [];
      if (me?.nameBy === "human") said.push(`名前は人が「${me.name}」と付けたので変えない`);
      else { log.add("name", { session, name: n }); said.push(`名前を「${n}」にした`); }
      if (g) {
        if (me?.goalBy === "human") said.push("頼みは人が書いたので変えない");
        else { log.add("goal", { session, text: g }); said.push("頼みを書いた"); }
      }
      return ok({ content: [{ type: "text", text: said.join("。") }] });
    }
    if (name === "relay") {
      const state = log.state;
      const me = state.sessions.find((x) => x.id === session);
      const sym = String(args.to ?? "").normalize("NFKC").trim().toUpperCase();
      const to = shown(state).find((x) => x.sym === sym);
      const text = String(args.text ?? "").trim();
      // 全員への掲示：いまのボードのセッションの次のターンの頭と、あとから起こすセッションの最初のターンに載せる
      if (/^(ALL|\*|全員)$/.test(sym)) {
        if (!text) return ok({ content: [{ type: "text", text: "text が空。伝えることを書いて呼び直して" }], isError: true });
        if (text.length > RELAY_MAX) return ok({ content: [{ type: "text", text: `長すぎる（${RELAY_MAX} 字まで）。要るところに絞って呼び直して` }], isError: true });
        log.add("notice", { session, text });
        return ok({ content: [{ type: "text", text: "掲示にした（人の画面のチャットにも出した）。ほかのセッションには次のターンの頭で、あとから起こすセッションには最初のターンで届く。すぐ伝えたい宛先があれば、別に relay して" }] });
      }
      if (!to) return ok({ content: [{ type: "text", text: `その記号のセッションは一覧にない：${args.to}。ターンの頭の［dyve：…］の一覧から選んで` }], isError: true });
      if (to.id === session) return ok({ content: [{ type: "text", text: "宛先が自分になっている" }], isError: true });
      if (!text) return ok({ content: [{ type: "text", text: "text が空。伝えることを書いて呼び直して" }], isError: true });
      if (text.length > RELAY_MAX) return ok({ content: [{ type: "text", text: `長すぎる（${RELAY_MAX} 字まで）。要るところに絞って呼び直して` }], isError: true });
      if (!send) return ok({ content: [{ type: "text", text: "いまは伝えられない" }], isError: true });
      // 伝言を受け取ったターンで、送り手に返さない（セッションどうしで言い合いを続けないように）
      // ただし、実施のセッションとその spec を書いたパネルのあいだは、問いの聞き返しと答えなので返してよい
      const pair = me?.exec === to.id || to.exec === session;
      const back = !pair && (me?.status === "run" ? me.turn ?? [] : []).some((id) => state.said.find((s) => s.id === id)?.by === to.id);
      if (back) return ok({ content: [{ type: "text", text: `${to.sym} からの伝言を受け取ったターンなので、${to.sym} には返さない。答えは人が見る` }], isError: true });
      const r = log.add("say", { text, to: to.id, by: session });
      send(to.id, r.seq);
      return ok({ content: [{ type: "text", text: `${to.sym}「${to.name}」に伝えた（人の画面のチャットにも出した）。返事は待たずに続けて` }] });
    }
    if (name === "pass") {
      const state = log.state;
      const me = state.sessions.find((x) => x.id === session);
      const fail = (text) => ok({ content: [{ type: "text", text }], isError: true });
      // このターンに届いた人の発言（伝言は除く）で、まだここに届いているもの
      const mine = (me?.status === "run" ? me.turn ?? [] : []).map((id) => state.said.find((s) => s.id === id)).filter((s) => s && s.session === session && !s.canceled && s.by == null);
      if (!mine.length) return fail("このターンに回せる人の発言がない（人の発言でないもの・もう回したものは回せない）");
      const say = args.say == null ? (mine.length === 1 ? mine[0] : null) : mine.find((s) => s.id === args.say);
      if (!say) return fail(`回す発言を say に書いて。このターンの人の発言：${mine.map((s) => `${s.id}「${clip(s.fair ?? s.text, 30)}」`).join("、")}`);
      // 一度回された発言は、もう一度は回さない（セッションどうしで行ったり来たりしないように）
      if (say.passed != null) return fail("この発言はほかのセッションから回されてきたので、もう回さない。受け持てないなら、答えでそう書いて人に任せて");
      const sym = String(args.to ?? "").normalize("NFKC").trim();
      const fresh = /^new$/i.test(sym);
      const to = fresh ? null : shown(state).find((x) => x.sym === sym.toUpperCase());
      if (!fresh && !to) return fail(`その記号のセッションは一覧にない：${args.to}。ターンの頭の［dyve：…］の一覧から選ぶか、新しい仕事なら new にして`);
      if (to?.id === session) return fail("宛先が自分になっている");
      if (!pass?.(say.id, fresh ? "new" : to.id)) return fail("いまは回せない");
      const got = state.sessions.find((x) => x.id === state.said.find((s) => s.id === say.id)?.session);
      return ok({ content: [{ type: "text", text: `人の発言を ${got ? `${got.sym}「${got.name}」` : "宛先"}へ回した（チャットに回した印が出る）。この発言はもう進めない。答えは「${got?.sym ?? "宛先"} へ回した」と一言で終える` }] });
    }
    if (name === "open") {
      const tasks = (Array.isArray(args.tasks) ? args.tasks : []).map((t) => ({ text: String(t?.text ?? "").trim(), name: clip(String(t?.name ?? "").replace(/\s+/g, " "), 20) })).filter((t) => t.text);
      if (!tasks.length) return ok({ content: [{ type: "text", text: "tasks が空。頼み文（text）を一つ以上書いて呼び直して" }], isError: true });
      if (tasks.length > OPEN_MAX) return ok({ content: [{ type: "text", text: `一度に起こせるのは ${OPEN_MAX} つまで。何も起こしていない。要るものに絞るか、分けて呼び直して` }], isError: true });
      const long = tasks.filter((t) => t.text.length > RELAY_MAX);
      if (long.length) return ok({ content: [{ type: "text", text: `頼み文が長すぎる（${RELAY_MAX} 字まで）。何も起こしていない。要るところに絞って呼び直して` }], isError: true });
      if (!spawn) return ok({ content: [{ type: "text", text: "いまは起こせない" }], isError: true });
      const made = tasks.map((t) => spawn(t.text, t.name)).map((id) => log.state.sessions.find((x) => x.id === id)).filter(Boolean);
      if (!made.length) return ok({ content: [{ type: "text", text: "いまは起こせない" }], isError: true });
      return ok({ content: [{ type: "text", text: `${made.map((x) => `${x.sym}「${x.name}」`).join("・")}を起こして頼んだ（人の画面のチャットにも出した）。返事は待たずに続けて。答えには、起こした記号を一言書く` }] });
    }
    if (name === "ready") {
      const state = log.state;
      const me = state.sessions.find((x) => x.id === session);
      const fail = (text) => ok({ content: [{ type: "text", text }], isError: true });
      if (!me?.stage || me.stage === "done") return fail("人がこのパネルを実施に移していないので、やるだけにはしない。実施に移すかは、ask で聞き、移す選択肢に stage: run を付ける（人がそれを選ぶと dyve が移し、spec を書く頼みが届く）。印のない選択肢への答えや、文での「移す」では移らない。それまでは頼まれたことをふつうに進める");
      const min = Number(args.minutes), tok = Number(args.tokens ?? 0);
      if (!Number.isFinite(min) || min <= 0) return fail("minutes に、かかる見込みの時間（分、1 以上）を書いて呼び直して");
      const spec = String(args.spec ?? "").trim();
      if (!spec && !me.ready?.spec) return fail("spec に、実施のセッションに渡す頼み文を書いて呼び直して（実施のセッションはこの会話を読めないので、それだけ読んでやり切れるように）");
      if (spec.length > SPEC_MAX) return fail(`spec が長すぎる（${SPEC_MAX} 字まで）。調べた中身は写さず、ファイルや URL の場所で指して呼び直して`);
      const syms = (Array.isArray(args.after) ? args.after : typeof args.after === "string" && args.after.trim() ? args.after.split(/[,、\s]+/) : []).map((v) => String(v).normalize("NFKC").trim().toUpperCase()).filter(Boolean);
      const after = syms.map((sym) => shown(state).find((x) => x.sym === sym));
      const unknown = syms.filter((_, i) => !after[i]);
      if (unknown.length) return fail(`その記号のセッションは一覧にない：${unknown.join("・")}。ターンの頭の［dyve：…］の一覧から選んで`);
      if (after.some((x) => x.id === session)) return fail("after に自分が入っている");
      // note・spec の中の記号は、いまの番号にして持つ（記号は閉じると付け替わり、計画のエージェントや実施のセッションが別のものと読む）
      log.add("ready", { session, min, tok: Number.isFinite(tok) ? tok : 0, after: after.map((x) => x.id), ...(args.note ? { note: pinSyms(state, clip(args.note, 200)) } : {}), ...(spec ? { spec: pinSyms(state, spec) } : {}) });
      const now = log.state.sessions.find((x) => x.id === session);
      const left = now?.asks ? "。画面の質問に人が答えるまでは、番が来ても動かさない" : "";
      // after のうち実施に移っていないものは待たない（黙って受けると、待っていると読まれる）
      const loose = unstaged(log.state, after.map((x) => x.id)).map((id) => after.find((x) => x.id === id).sym);
      const nowait = loose.length ? `。after の ${loose.join("・")} は実施に移っていないので待たない（待つのは実施に移ったパネルが済むまでだけ）。そのパネルの仕事や外のこと（PR のマージなど）を待つなら、ready を出すのをそれが済むまで延ばす（待つ項目を wait にして見張る）` : "";
      return ok({ content: [{ type: "text", text: `${now?.stage === "run" ? `実施中の見込みを直した${spec ? "（spec の直しは、動いている実施のセッションには届かない。要るところは、問いが来たときに reply で伝える）" : ""}` : "やるだけにした。タイムラインに並べ、実施が ON で番が来たら、dyve が spec で実施のセッションを起こす。あなたは実施を始めず、一言で答えて終える"}${left}${nowait}。見込みの参考：${calibText(log.state)}` }] });
    }
    if (name === "unready") {
      const me = log.state.sessions.find((x) => x.id === session);
      const why = clip(String(args.why ?? "").replace(/\s+/g, " ").trim(), 120);
      if (me?.stage !== "prep" && me?.stage !== "ready" && me?.stage !== "run") return ok({ content: [{ type: "text", text: "取り下げる ready がない（実施に移っていない）。そのまま頼まれたことを進める" }], isError: true });
      // 実施が始まっていれば、実施のセッションも止める（そこまでの実際は残る）
      if (me.stage === "run") {
        if (!unstage) return ok({ content: [{ type: "text", text: "いまは実施を止められない" }], isError: true });
        unstage(session, why);
        return ok({ content: [{ type: "text", text: "実施のセッションを止めて取り下げた。パネルは計画に戻った（人のカードとタイムラインに出した）。実施のセッションがどこまで進めたかは、その変更（ブランチ・ファイル）を見て確かめてから、頼まれたことをこのパネルで進める" }] });
      }
      log.add("stage", { session, to: "plan", by: "session", ...(why ? { why } : {}) });
      return ok({ content: [{ type: "text", text: "取り下げた。タイムラインから外し、パネルは計画に戻った（人のカードとタイムラインに出した）。頼まれたことをこのパネルで進める" }] });
    }
    if (name === "reply") {
      const state = log.state;
      const me = state.sessions.find((x) => x.id === session);
      const fail = (text) => ok({ content: [{ type: "text", text }], isError: true });
      const exec = me?.stage === "run" && me.go?.exec != null ? state.sessions.find((x) => x.id === me.go.exec) : null;
      if (!exec) return fail("このパネルを実施しているセッションがない");
      if (!exec.query) return fail(`${exec.sym} から答えを待っている問いがない。伝えることがあれば relay で送って`);
      const text = String(args.text ?? "").trim();
      if (!text) return fail("text が空。答え（stop なら止めるわけ）を書いて呼び直して");
      if (text.length > RELAY_MAX) return fail(`長すぎる（${RELAY_MAX} 字まで）。要るところに絞って呼び直して`);
      if (!send) return fail("いまは答えられない");
      const stop = args.stop === true;
      log.add("query", { session: exec.id, questions: [], ...(stop ? { stop: true } : {}) });
      const body = stop ? `［dyve：パネルが、この問いは人に聞かないと答えられないとした。ここで止まる：やったところまでを plan に書き、done は呼ばずに、やり残しを一言で答えて終える］\n${text}` : text;
      const r = log.add("say", { text: body, to: exec.id, by: session, reply: true });
      send(exec.id, r.seq);
      return ok({ content: [{ type: "text", text: stop ? `${exec.sym} に止まってもらう（パネルは戻った になる）。人に ask で聞き、決まったら spec を直して ready で出し直す` : `${exec.sym} に答えた。実施が続く` }] });
    }
    if (name === "quiet") {
      const me = log.state.sessions.find((x) => x.id === session);
      if (me?.status !== "run" || (me.turn ?? []).length) return ok({ content: [{ type: "text", text: "このターンには人の発言（か伝言）が届いているので、静かには終えない。ふつうに答えて" }], isError: true });
      if (me.closing) return ok({ content: [{ type: "text", text: "人がこのパネルを閉じようとしているので、静かには終えない。仕上げて done を呼ぶか、閉じない理由を答えて" }], isError: true });
      log.add("hush", { session });
      return ok({ content: [{ type: "text", text: "このターンの答えは人のチャットに流さず、カードも前のままにする。答えは一言で終える（人の発言が途中で届いたら、ふつうに答える）" }] });
    }
    return null;
  });
}

// 係に貸す道具。係は届け先を決めるだけなので、読むことと、人に聞くことだけ
export const KAKARI_TOOLS = [
  {
    name: "session",
    description: [
      "セッション一つの、近ごろのやり取り（人の発言・答え・使った道具）と、扱っているファイル・ページを読む。",
      "似た話題のセッションが並んでいて、どれの続きか一覧だけではわからないときに使う。明らかなときは使わない（使うほど届くのが遅れる）。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: { sym: { type: "string", description: "セッションの記号（A など）" }, n: { type: "integer", description: "読む出来事の数（既定 20、50 まで）" } },
      required: ["sym"],
    },
  },
  {
    name: "ask",
    description: [
      "届け先を人に決めてもらう。人の画面の、その発言の下に選択肢が出て、人は押すだけで答える。答えは、その発言を読み直すときに添えて届く。",
      "新しいセッションを二つ以上起こす分け方をしたいとき（「n つに分ける」「一つで」など）と、読んでも届け先がわからないときに使う。呼んだ発言は、返す JSON で to を ask にする。",
      "一つの発言に一問だけ。選択肢は、人が選べば届け先が決まるものにする。",
    ].join(""),
    inputSchema: {
      type: "object",
      properties: {
        say: { type: "integer", description: "聞く発言の id" },
        title: { type: "string", description: "短い問い（20 字くらい）" },
        why: { type: "string", description: "なぜ聞くのか" },
        options: {
          type: "array", minItems: 2, maxItems: 6,
          items: { type: "object", properties: { label: { type: "string" }, effect: { type: "string", description: "選ぶとどう届けるか" }, recommended: { type: "boolean" } }, required: ["label"] },
        },
      },
      required: ["say", "title", "options"],
    },
  },
];

// セッション一つの、近ごろのやり取りを文にする（係が読むもの）
export function sessionText(state, x, n = 20) {
  const line = (f) => (f.who === "human" ? `人：${clip(f.text, 600)}` : f.who === "ai" ? `答え：${clip(f.text, 600)}` : f.who === "tool" ? `道具：${f.sub ? `${f.sub}：` : ""}${clip(f.text, 120)}` : `（${clip(f.text, 120)}）`);
  return [
    `${x.sym}「${x.name}」${x.room ? `（場所：${x.room}）` : ""}`,
    ...(x.info?.length ? [`扱っているもの：${x.info.map((i) => i.ref).join("、")}`] : []),
    ...(x.agents?.length ? [`裏で動いているもの：${x.agents.join("、")}`] : []),
    "",
    ...x.flow.slice(-Math.min(Math.max(1, n), 50)).map(line),
  ].join("\n");
}

// 係の道具の口に答える
export function answerKakari(log, m) {
  return rpc(m, KAKARI_TOOLS, (name, args, ok) => {
    const state = log.state;
    if (name === "session") {
      const x = state.sessions.find((y) => !y.hidden && y.sym === String(args.sym ?? "").trim());
      if (!x) return ok({ content: [{ type: "text", text: `その記号のセッションはない：${args.sym}` }], isError: true });
      return ok({ content: [{ type: "text", text: sessionText(state, x, Number.isInteger(args.n) ? args.n : 20) }] });
    }
    if (name === "ask") {
      const s = state.said.find((p) => p.id === args.say);
      if (!s || s.session !== undefined || s.canceled) return ok({ content: [{ type: "text", text: "その発言は、もう届け先が決まっているか、ない" }], isError: true });
      const [q] = questionsOf({ questions: [args] });
      if (!q) return ok({ content: [{ type: "text", text: "問いが読めなかった。title と、2 つ以上の options（label）を書いて呼び直して" }], isError: true });
      log.add("kask", { say: s.id, ...q });
      return ok({ content: [{ type: "text", text: "人の画面のその発言の下に出した。返す JSON では、この発言の to を ask にする" }] });
    }
    return null;
  });
}
