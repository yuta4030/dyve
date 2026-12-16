# CLAUDE.md — dyve

入力欄が一つのまま、いくつもの仕事を切り替えずに頼める道具。何を確かめたいか・どこまで来たかは `PLAN.md`、入れ方・立て方は README。

## 守ること
- `PLAN.md` の「作らないもの」は、試して要るとわかるまで作らない。足すときは PLAN.md を先に直す
- 画面はダイアログを出さない・フォーカスを奪わない・音を鳴らさない（`test/ui.test.js` が確かめる）。フォーカスを動かすのは、人がキーで頼んだときだけ（vim の画面のモードの i と a、r・R で名前・頼みを直すとき、質問の h/l・Enter で書き添える欄まで来たとき、ジャンプで欄を選んだとき、移る手（⌘K・/）を開くときと Esc で元の欄へ戻るとき。`keyFocus` の一か所）
- ボタンは文字で作らない。アイコンだけ（説明は title）か、アイコンと短い名前のチップ（`iconBtn`・`chipBtn`。`test/ui.test.js` が確かめる）
- セッションに権限の確認を挟まない（流れを止めるため）。危ない操作は Claude Code の auto の判定に任せる

## 構成
- `bin/dyve.js`：CLI（`serve`）
- `src/state.js`：記録の種類と、記録から状態を作るところ
- `src/log.js`：追記だけの記録
- `src/kakari.js`：係（発言の届け先を決める）
- `src/mcp.js`：セッションと係に貸す道具（MCP の口。セッションには ask・plan・done・name・relay・pass・open・quiet・ready・unready・reply、係には session・ask）
- `src/sessions.js`：セッション（Claude Code を起こし、続きを頼む）と、やるだけのパネルの spec で実施のセッションを起こす門番
- `src/planner.js`：計画のエージェント（出来事が起きたときだけ起き、流す順番と条件を書く）
- `src/timeline.js`：タイムライン（実施に移したパネルを、計画のエージェントの順番と条件・見込み・前後から、いつどの枠で動かすか計算で並べる。門番と画面が同じものを使う）
- `src/images.js`：貼った画像を置く・読む
- `src/outputs.js`：道具の中身（差分・結果）・考え・サブエージェントの文を置く・読む（記録には入れない）
- `src/review.js`：振り返り（記録から、ボードごとの動きとトークンを数える）
- `src/user.js`：利用者の書き足し（用語.md と、係・セッションごとの指示）
- `src/server.js`・`src/ui.html`：サーバーと画面
- `prompts/`：係・セッション・計画のエージェントへの指示
- `test/`：テスト。`test/fake-claude.js` が Claude Code のふりをする

## 技術スタック
- 依存ゼロの Node 20+（http・fs・child_process だけ）。ビルド工程なし
- 画面は `src/ui.html` の 1 枚。外の CDN やフォントを読まない。画面の言葉は `L` にまとめる
- テストは `node --test`（`npm test`）。外にはつながず、偽の Claude Code で回す

## 文書
- 正本は一つずつ。確かめたいこと・いまあるもの・作らないものは `PLAN.md`、入れ方・立て方は README、版ごとの変更は CHANGELOG
- 結論だけを書く。経緯は CHANGELOG と git の履歴にある
- 版は `package.json` の `version` だけ。手順は README の「リリース」
