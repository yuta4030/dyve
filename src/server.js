// サーバー：画面を返し、発言を受け取り、いまの状態を返し、記録が増えるたびに状態を画面へ流す（SSE）
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { shown } from "./state.js";
import { quick, toKakari, places } from "./kakari.js";
import { ownFile, GLOSSARY } from "./user.js";
import { answer as mcpAnswer, answerKakari } from "./mcp.js";
import { saveImage, readImage } from "./images.js";
import { review } from "./review.js";
import { HANDOFF_NOTE } from "./sessions.js";
import { lay, capOf } from "./timeline.js";
// この起動の印（起動ごとに変わる）と、入っている版
const BOOT = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, version: (() => { try { return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version; } catch { return ""; } })() };

const UI = new URL("./ui.html", import.meta.url);
// 画面は一枚。外のものを読まず、ほかのページに埋め込ませない
const PAGE = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'",
};
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOCAL_HOST = new Set(["localhost", "127.0.0.1", "[::1]"]);
// 記録が続けて増えるときは、まとめて一度だけ流す（ミリ秒）
const BATCH = 50;

// sessions：取り消す・止める・届け先を変える（なければその口は断る）
// room：押したシェルを動かす場所（なければその口は断る）
// opener：ファイルを開く関数（テストで差し替える）
// imageDir：貼った画像を置く場所
// terminal：押したシェルを動かすターミナルの窓を開く関数（テストで差し替える）。runDir：そのための小さなスクリプトと出力を置く場所
// mcpKey：セッションに貸す道具の口の鍵（/mcp/<鍵>/<セッション>）。なければその口は開けない
export function createServer({ log, sessions = null, room = null, shell = process.env.SHELL || "/bin/sh", opener = openFile, terminal = openTerminal, runDir = path.join(os.tmpdir(), "dyve-runs"), imageDir = path.join(os.tmpdir(), "dyve-images"), mcpKey = null, k2down = null, roles = null, home = os.homedir() }) {
  const clients = new Set();
  // 記録に残さない知らせ（ターミナルで動いているシェルの出力）。画面の中だけで使う
  const emit = (event, data) => { const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const res of clients) res.write(chunk); };
  const watching = new Set();
  let timer = null;
  // 画面に渡す状態：記録から作った状態に、いまのタイムライン（line）を添える（門番と同じ計算。時刻で変わるので記録には入れない）
  const view = () => {
    const st = log.state;
    return { ...st, line: lay(st, Date.now(), sessions?.slots ?? 3, st.mode?.plan ? capOf(st.settings) : null) };
  };
  const push = () => {
    timer = null;
    const chunk = `event: state\ndata: ${JSON.stringify(view())}\n\n`;
    for (const res of clients) res.write(chunk);
  };
  const off = log.on(() => { timer ??= setTimeout(push, BATCH); });
  // タイムラインは時刻で動くので、実施に移したものがあるあいだは 1 分ごとに流し直す
  const tick = setInterval(() => { if (clients.size && log.state.sessions.some((x) => !x.hidden && x.stage)) timer ??= setTimeout(push, BATCH); }, 60000);
  tick.unref?.();

  // 人が畳む。設定が仕上げてから（finish）で、やり残しがありそうなら、セッションに仕上げを頼んで畳み待ちにする
  // （動いている・人を待って止まった・終えたが計画に自分の項目が残っている・裏で何かが動いている）。
  // 人が止めた・失敗した・まだ動いていないものと、すぐ（now）の設定ならすぐ畳む。畳み待ちでもう一度畳めば、仕上げをやめて畳む
  const fold = (x) => {
    if (x.closing) {
      sessions.unfinish(x.id);
      const record = log.add("fold", { session: x.id, on: true });
      if (x.status === "run") sessions.stop(x.id);
      return { record };
    }
    const left = (x.plan ?? []).some((it) => it.who !== "human" && (it.status === "plan" || it.status === "doing"));
    const unfinished = x.status === "run" || x.status === "wait" || (x.status === "done" && left) || !!x.agents?.length;
    if ((log.state.settings?.close ?? "finish") === "finish" && unfinished) {
      const record = log.add("fold", { session: x.id, on: true, finish: true });
      sessions.finish(x.id);
      return { record, finishing: true };
    }
    const record = log.add("fold", { session: x.id, on: true });
    if (log.state.sessions.find((y) => y.id === x.id)?.folded) sessions.close?.(x.id);
    return { record };
  };

  const server = http.createServer(async (req, res) => {
    const json = (code, body) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    // ほかのサイトのページから読み書きされないように（DNS リバインディングも含めて）
    const origin = req.headers.origin;
    if (origin && !LOCAL_ORIGIN.test(origin)) return json(403, { ok: false, message: "ほかの場所からは使えない" });
    if (!LOCAL_HOST.has((req.headers.host || "").replace(/:\d+$/, ""))) return json(403, { ok: false, message: "localhost だけ" });
    if (req.method === "POST" && origin && origin.replace(/^https?:\/\//, "") !== req.headers.host) return json(403, { ok: false, message: "この画面からだけ書ける" });

    const { pathname } = new URL(req.url, "http://localhost");
    const route = `${req.method} ${pathname}`;
    try {
      if (route === "GET /") {
        res.writeHead(200, PAGE);
        return res.end(fs.readFileSync(UI));
      }
      if (route === "GET /api/state") return json(200, view());
      // 振り返り：いまのボードと、履歴の一枚ずつ（履歴を開いたときに読む）
      if (route === "GET /api/review") return json(200, review(log.records(), log.state));
      // 貼った画像を置く（画面から貼ったときだけ）。名前を返し、発言にはその名前を添える
      if (route === "POST /api/image") {
        if (!origin) return json(403, { ok: false, message: "画面から貼ったときだけ" });
        const b = await readJson(req, 8e6);
        return json(200, { ok: true, name: saveImage(imageDir, String(b.type ?? ""), Buffer.from(String(b.data ?? ""), "base64")) });
      }
      const img = pathname.match(/^\/api\/image\/([^/]+)$/);
      if (img && req.method === "GET") {
        const r = readImage(imageDir, img[1]);
        if (!r) return json(404, { ok: false, message: "ない" });
        res.writeHead(200, { "content-type": r.type, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
        return res.end(r.data);
      }
      // セッションに貸す道具（MCP）。鍵の合うものだけ。返事は JSON で一通ずつ（SSE は使わない）
      // 係には /mcp/<鍵>/kakari を渡す
      const mcp = pathname.match(/^\/mcp\/([^/]+)\/(\d+|kakari)$/);
      if (mcp) {
        if (!mcpKey || mcp[1] !== mcpKey) return json(404, { ok: false, message: "ない" });
        if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); return res.end(); }
        const m = await readJson(req);
        const out = mcp[2] === "kakari" ? answerKakari(log, m) : mcpAnswer(log, Number(mcp[2]), m, sessions ? (to, say) => sessions.send(to, say) : null, sessions ? (say, to) => sessions.move(say, to, Number(mcp[2])) : null,
          sessions ? (text, name) => sessions.spawnBy(Number(mcp[2]), text, name) : null,
          sessions ? (id, why) => { const x = log.state.sessions.find((y) => y.id === id), exec = x?.stage === "run" ? x.go?.exec : null; log.add("stage", { session: id, to: "plan", by: "session", ...(why ? { why } : {}) }); if (exec != null) sessions.stop?.(exec); } : null);
        if (!out) { res.writeHead(202); return res.end(); }
        return json(200, out);
      }
      // 質問に答える：答えを一通の発言にしてそのセッションへ直に渡す。答えのない問いは画面に残し、そうと知らせる。answers が空なら下げるだけ
      if (route === "POST /api/answer") {
        const b = await readJson(req);
        const x = log.state.sessions.find((y) => y.id === b.session && !y.hidden);
        if (!x || !sessions) return json(404, { ok: false, message: "そのセッションはない" });
        const qs = x.asks?.questions ?? [];
        const got = (Array.isArray(b.answers) ? b.answers : []).filter((a) => Number.isInteger(a?.q) && qs[a.q] && String(a.a ?? "").trim());
        if (!got.length) {
          log.add("asks", { session: x.id, questions: [], by: "human" });
          // 下げたことをセッションに伝える（伝えないと、答えを待ち続ける）
          sessions.dropped?.(x.id);
          return json(200, { ok: true });
        }
        // 決断ルールを使うときは、答えに決断 ID を添える（セッションが、その答えからルールを提案するときに結ぶ）
        const lines = got.map((a) => `${a.q + 1}. ${qs[a.q].title}：${String(a.a).trim()}${qs[a.q].id && k2down?.storeOfSession(x.id) ? `［決断 ${qs[a.q].id}］` : ""}`);
        const rest = qs.map((_, i) => i).filter((i) => !got.some((a) => a.q === i));
        // 先に質問を残りだけにしてから渡す（ターンの頭に載せる「画面に出ている質問」が、残りになるように）
        log.add("asks", { session: x.id, questions: rest.map((i) => qs[i]), keep: rest, by: "human", answers: got.map((a) => ({ id: qs[a.q].id, title: qs[a.q].title, answer: String(a.a).trim() })) });
        // 実施に移す選択肢（stage: "run"）を人が選んだら、段階を移す（人が押したことを根拠にする。文の答えでは移さない）
        const picked = (a) => String(a.a).trim().replace(/\uff08[^\uff08]*\uff09$/, "").split("\u3001").map((t) => t.trim());
        const go = !x.exec && (!x.stage || x.stage === "done" || x.stage === "back") && got.some((a) => qs[a.q].options.some((o) => o.stage === "run" && picked(a).includes(o.label)));
        if (go) log.add("stage", { session: x.id, to: "run" });
        const left = rest.length ? `\n\nまだ答えていない問い（画面に残してある。番号は詰め直した）\n${rest.map((i, j) => `${j + 1}. ${qs[i].title}`).join("\n")}` : "";
        const record = log.add("say", { text: `質問への答え\n${lines.join("\n")}${left}`, to: x.id });
        sessions.send(x.id, record.seq);
        if (go) sessions.prep?.(x.id);
        return json(200, { ok: true });
      }
      if (route === "POST /api/say") {
        const body = await readJson(req);
        const peek = Number.isInteger(body.peek) && log.state.sessions.some((x) => x.id === body.peek) ? body.peek : null;
        // to：選択肢を押したときの届け先。係を通さず、そのセッションへ直に渡す
        let to = Number.isInteger(body.to) && sessions && log.state.sessions.some((x) => x.id === body.to && !x.hidden) ? body.to : null;
        // 覗いているあいだの発言は、係を通さず覗いている先へ直に渡す（ほとんどがそこ宛てで、係を待つぶん遅いため）。
        // 記号で別のセッションを呼んでいるときと、新しく起こす頼み・係への呼びかけ（「新規で」「係、」）は係に任せる。違っていたら人が付け替える
        const live = shown(log.state);
        const text = String(body.text ?? "");
        if (to == null && peek != null && sessions && live.some((x) => x.id === peek) && !quick(text, live) && !toKakari(text, log.state.call)) to = peek;
        const record = log.add("say", { text: body.text, images: body.images, peek, ...(to ? { to } : {}) });
        if (to) sessions.send(to, record.seq);
        return json(200, { ok: true, record });
      }
      // 係の呼び名を変える（空なら「係」に戻す）
      if (route === "POST /api/call") {
        const b = await readJson(req);
        return json(200, { ok: true, record: log.add("call", { name: b.name }) });
      }
      // 役の面：役ごとのモデルと、効いている覚え（利用者の書き足し・CLAUDE.md・Claude Code のメモリ・k2down のルール）
      if (route === "GET /api/roles") return json(200, rolesOf({ log, roles, k2down, home }));
      // リンクの決まりを置き換える
      if (route === "POST /api/links") {
        const b = await readJson(req);
        return json(200, { ok: true, record: log.add("links", { rules: b.rules }) });
      }
      // 返事の中のシェルを、人が押したときにターミナルの新しい窓で動かす。画面から押したときだけ（Origin のない呼び出しは断る）。
      // 出力は少しずつ画面に流し、終わったら終了コードと出力をそのセッションに届ける
      if (route === "POST /api/run") {
        if (!origin) return json(403, { ok: false, message: "画面から押したときだけ" });
        if (!room) return json(409, { ok: false, message: "動かす場所がない" });
        const b = await readJson(req);
        const cmd = String(b.cmd ?? "").trim();
        if (!cmd) return json(400, { ok: false, message: "コマンドがない" });
        // そのセッションの返事の中のシェルは、そのセッションが起きた場所で動かす
        const x = log.state.sessions.find((y) => y.id === b.session);
        const dir = path.join(runDir, crypto.randomBytes(6).toString("hex"));
        const file = writeRun({ dir, cmd, cwd: x?.room ?? room, shell });
        // 画面は、どのセッションの塊かで見分ける（ほかのセッションの同じコマンドに出さないように）
        const at = x?.id ?? null;
        const stop = watchRun(dir, {
          out: (out) => emit("run", { cmd, session: at, busy: true, out }),
          end: (code, out) => {
            watching.delete(stop);
            const sent = !!(x && sessions && log.state.sessions.some((y) => y.id === x.id && !y.hidden));
            emit("run", { cmd, session: at, code, out, sent });
            // 計画の「人がやる」項目の run が終了コード 0 で終わったら、dyve が済みにする（結果より先に置き、同じターンの頭で伝わるように）
            const plan = x ? log.state.sessions.find((y) => y.id === x.id)?.plan ?? [] : [];
            const i = code === 0 ? plan.findIndex((it) => it.who === "human" && it.status !== "done" && it.run === cmd) : -1;
            if (i >= 0) {
              log.add("check", { session: x.id, index: i, text: plan[i].text, done: true, by: "dyve" });
              sessions?.checked?.(x.id);
            }
            if (sent) {
              const record = log.add("say", { text: runReport(cmd, code, out), to: x.id });
              sessions.send(x.id, record.seq);
            }
          },
        });
        watching.add(stop);
        terminal(file, (message) => { stop(); watching.delete(stop); emit("run", { cmd, session: at, code: -1, out: `ターミナルを開けなかった：${message}` }); });
        return json(200, { ok: true });
      }
      // これから起こすセッションの場所を変える。画面から押したときだけ。ある場所（フォルダ）だけ
      if (route === "POST /api/room") {
        if (!origin) return json(403, { ok: false, message: "画面から押したときだけ" });
        const b = await readJson(req);
        const dir = resolvePath(String(b.path ?? ""), log.state.room ?? room);
        if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return json(404, { ok: false, message: `フォルダが見つからない：${b.path}` });
        if (log.state.room !== dir) log.add("room", { path: dir });
        return json(200, { ok: true, path: dir });
      }
      // 返事の中のファイルを、人が押したときに手元のアプリで開く。画面から押したときだけ
      if (route === "POST /api/open") {
        if (!origin) return json(403, { ok: false, message: "画面から押したときだけ" });
        const b = await readJson(req);
        // 相対の場所は、起きる場所を先に、そのセッションが触った場所の順に探す（セッションが下のフォルダで作業していることがある）
        const x = log.state.sessions.find((y) => y.id === b.session);
        const file = [...new Set([x?.room, room, ...placesOf(x)].filter(Boolean))].map((base) => resolvePath(String(b.path ?? ""), base)).find((f) => f && fs.existsSync(f));
        if (!file) return json(404, { ok: false, message: `見つからない：${b.path}` });
        const line = Number.isInteger(b.line) && b.line > 0 ? b.line : null;
        const col = Number.isInteger(b.col) && b.col > 0 ? b.col : null;
        opener({ file, line, col, how: log.state.settings?.opener ?? "os" });
        return json(200, { ok: true, file });
      }
      // カードを畳む・広げる（人が押したとき）
      if (route === "POST /api/fold" || route === "POST /api/low") {
        const b = await readJson(req);
        const x = log.state.sessions.find((y) => y.id === b.session);
        if (!x) return json(404, { ok: false, message: "そのセッションはない" });
        if (route === "POST /api/fold" && b.on && sessions) return json(200, { ok: true, ...fold(x) });
        return json(200, { ok: true, record: log.add(route === "POST /api/fold" ? "fold" : "low", { session: b.session, on: b.on }) });
      }
      // 二つのスイッチ（計画：人がいる・実施：やるだけを流す）。書いたほうだけ変える
      if (route === "POST /api/mode") {
        const b = await readJson(req);
        return json(200, { ok: true, record: log.add("mode", { plan: b.plan, run: b.run }) });
      }
      // パネルを実施に移す（パネルのセッションに spec と見込みを書いてもらう）・計画に戻す（実施中なら実施のセッションを止める）
      if (route === "POST /api/stage") {
        const b = await readJson(req);
        const x = log.state.sessions.find((y) => y.id === b.session && !y.hidden);
        if (!x) return json(404, { ok: false, message: "そのセッションはない" });
        // 実施中に計画へ戻したら、実施のセッションを止める
        const exec = x.stage === "run" ? x.go?.exec : null;
        const record = log.add("stage", { session: x.id, to: b.to });
        if (b.to === "run") sessions?.prep?.(x.id);
        else if (exec != null) sessions?.stop?.(exec);
        return json(200, { ok: true, record });
      }
      // 計画のエージェントの問いに答える（その問いは下がり、答えは次に起きたときに渡す）
      if (route === "POST /api/panswer") {
        const b = await readJson(req);
        if (!log.state.pask?.questions?.[b.index]) return json(404, { ok: false, message: "その問いはない" });
        return json(200, { ok: true, record: log.add("panswer", { index: b.index, answer: b.answer }) });
      }
      // 人が新しいセッションに引き継いで起こし直す：セッションに引き継ぎを書いて open で起こしてもらい、done で畳む（畳み待ちと同じ道）
      if (route === "POST /api/handoff") {
        const b = await readJson(req);
        const x = log.state.sessions.find((y) => y.id === b.session && !y.hidden);
        if (!x || !sessions) return json(404, { ok: false, message: "そのセッションはない" });
        if (x.closing) return json(409, { ok: false, message: "もう畳み待ち" });
        const record = log.add("fold", { session: x.id, on: true, finish: true, handoff: true });
        sessions.finish(x.id, HANDOFF_NOTE);
        return json(200, { ok: true, record });
      }
      // 人がカードの名前・頼みを直す（空なら、名前はセッションに任せ直し、頼みは起こした発言に戻す）
      if (route === "POST /api/name") {
        const b = await readJson(req);
        if (!log.state.sessions.some((x) => x.id === b.session)) return json(404, { ok: false, message: "そのセッションはない" });
        const out = [];
        if (b.name != null) out.push(log.add("name", { session: b.session, name: b.name, by: "human" }));
        if (b.goal != null) out.push(log.add("goal", { session: b.session, text: b.goal, by: "human" }));
        return json(200, { ok: true, records: out });
      }
      // 計画の「人がやる」項目を、人が押して済みにする・戻す。動いているセッションにはすぐ伝える
      if (route === "POST /api/check") {
        const b = await readJson(req);
        const it = log.state.sessions.find((x) => x.id === b.session)?.plan?.[b.index];
        if (!it || it.who !== "human" || it.text !== b.text) return json(409, { ok: false, message: "その項目はもうない（セッションが計画を書き直した）" });
        const record = log.add("check", { session: b.session, index: b.index, text: b.text, done: b.done });
        sessions?.checked?.(b.session);
        return json(200, { ok: true, record });
      }
      // 設定を変える（決まった名前と値だけ）
      if (route === "POST /api/set") {
        const b = await readJson(req);
        return json(200, { ok: true, record: log.add("set", { key: b.key, value: b.value }) });
      }
      // リセットと、それを戻す。どちらも記録に一件足すだけで、何も消さない
      // sessions があれば、外すのは人が選んだカードだけ
      if (route === "POST /api/reset") return json(200, { ok: true, record: log.add("reset", await readJson(req)) });
      if (route === "POST /api/restore") {
        const b = await readJson(req);
        const h = log.state.history.find((e) => e.seq === b.era);
        if (!h) return json(404, { ok: false, message: "その履歴はない" });
        // session があれば、その一枚だけを戻す
        if (b.session != null && !h.sessions.includes(b.session)) return json(404, { ok: false, message: "その履歴にそのセッションはない" });
        return json(200, { ok: true, record: log.add("restore", { era: b.era, ...(b.session != null ? { session: b.session } : {}) }) });
      }
      if (route === "POST /api/undo") {
        if (!log.state.undo) return json(409, { ok: false, message: "戻せるリセットがない" });
        return json(200, { ok: true, record: log.add("undo") });
      }
      // 取り消す・止める・届け先を変える：人が画面で押したときの口
      if (route === "POST /api/rewind") {
        const b = await readJson(req);
        const r = await sessions.rewind(Number(b.session), Number(b.say), !!b.files);
        return json(r.ok ? 200 : 409, r);
      }
      // 裏で動いているものを一つ止める（key は状態の agentKeys のもの）
      if (route === "POST /api/stop-task") {
        if (!sessions) return json(409, { ok: false, message: "セッションがない" });
        const b = await readJson(req);
        const ok = sessions.stopTask(Number(b.session), String(b.key ?? ""));
        return json(ok ? 200 : 409, { ok });
      }
      // 道具の中身（差分・結果）と、考え・サブエージェントの文。画面で開いたときに読む（記録と状態には入れていない）
      if (route === "GET /api/out") {
        const q = new URL(req.url, "http://localhost").searchParams;
        const out = sessions?.outputs.get(Number(q.get("session")), String(q.get("key") ?? ""));
        return out ? json(200, { ok: true, ...out }) : json(404, { ok: false, message: "ない" });
      }
      // セッションを一つ起動し直す：裏で何かが動いていれば、force でなければ閉じずにその名前を返す
      if (route === "POST /api/restart") {
        if (!sessions) return json(409, { ok: false, message: "セッションがない" });
        const b = await readJson(req);
        const r = sessions.restart(Number(b.session), !!b.force);
        return json(r.ok ? 200 : 409, r);
      }
      if (route === "POST /api/cancel" || route === "POST /api/stop" || route === "POST /api/move") {
        if (!sessions) return json(409, { ok: false, message: "セッションがない" });
        const b = await readJson(req);
        // 止める：裏でサブエージェントなどが動いていれば、force でなければ止めずにその名前を返す（画面で確かめてから、もう一度押す）
        if (route === "POST /api/stop") {
          const r = sessions.stop(Number(b.session), !!b.force);
          return json(r.ok ? 200 : 409, r);
        }
        const ok = route === "POST /api/cancel" ? sessions.cancel(Number(b.say)) : sessions.move(Number(b.say), b.to === "new" ? "new" : Number(b.to));
        return json(ok ? 200 : 409, { ok });
      }
      // MCP をつなぎ直す（名前がなければ全部）
      if (route === "POST /api/mcp/reconnect") {
        if (!sessions) return json(409, { ok: false, message: "セッションがない" });
        const b = await readJson(req);
        const r = b.name ? sessions.mcpReconnect(String(b.name)) : sessions.mcpReconnectAll();
        return json(r.ok ? 200 : 409, r);
      }
      // MCP にログインする（ログインのページの URL を返す。画面が開く）
      if (route === "POST /api/mcp/login") {
        if (!sessions) return json(409, { ok: false, message: "no-live" });
        const b = await readJson(req);
        const r = await sessions.mcpLogin(String(b.name ?? ""));
        return json(r.ok ? 200 : 409, r);
      }
      // MCP のつながりを読み直す（人が一覧を開いたとき。起きているセッションに聞く）
      if (route === "POST /api/mcp/refresh") {
        if (!sessions) return json(409, { ok: false, message: "セッションがない" });
        return json(200, { ok: true, live: sessions.mcpRefresh() });
      }
      // 係の問いに答える（answer が空ならおまかせ）。係が答えを添えて読み直す
      if (route === "POST /api/kanswer") {
        const b = await readJson(req);
        const s = log.state.said.find((p) => p.id === Number(b.say));
        if (!s?.kask) return json(409, { ok: false, message: "その問いはもうない" });
        log.add("kanswer", { say: s.id, answer: b.answer });
        return json(200, { ok: true });
      }
      if (route === "GET /api/events") {
        // つないだときに、いまの状態をまるごと送る。あとは増えるたびにまるごと
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        // 起動ごとの印と版：画面は、つなぎ直した先が前と違う起動なら、読み直しを出す（版上げのあと古い画面が動き続けないように）
        res.write(`event: boot\ndata: ${JSON.stringify(BOOT)}\n\n`);
        res.write(`event: state\ndata: ${JSON.stringify(view())}\n\n`);
        clients.add(res);
        const beat = setInterval(() => res.write(": beat\n\n"), 25000);
        req.on("close", () => {
          clearInterval(beat);
          clients.delete(res);
        });
        return;
      }
      json(404, { ok: false, message: "ない" });
    } catch (e) {
      json(400, { ok: false, message: e.message });
    }
  });
  server.closeAll = () => {
    off();
    clearInterval(tick);
    clearTimeout(timer);
    for (const res of clients) res.end();
    clients.clear();
    for (const stop of watching) stop();
    server.close();
  };
  return server;
}

// 返事に書かれた場所を、手元のファイルの場所にする：~ は家、途中からの場所は room から
// セッションが触った場所：道具の一行に出た絶対の場所（ファイルならそのフォルダ）と cd の先、そこから上のフォルダ。近いものから
export function placesOf(x) {
  if (!x) return [];
  const seen = new Set(), out = [];
  const lines = [...(x.flow ?? []).filter((f) => f.who === "tool").map((f) => f.text), ...(x.info ?? []).filter((i) => i.kind === "file").map((i) => `Edit ${i.ref}`)].reverse();
  for (const line of lines) {
    const hits = [line.match(/^\S+ (\/\S+)/)?.[1], ...[...line.matchAll(/(?:^|[;&|]\s*|\s)cd\s+(\/[^\s;&|]+)/g)].map((m) => m[1])].filter(Boolean);
    for (const hit of hits) {
      let dir = path.normalize(hit);
      if (path.extname(dir) || /\/[^/]*\.[^/]*$/.test(dir)) dir = path.dirname(dir);
      for (; dir !== path.dirname(dir) && dir !== os.homedir(); dir = path.dirname(dir)) {
        if (!seen.has(dir)) { seen.add(dir); out.push(dir); }
      }
    }
  }
  return out;
}

export function resolvePath(p, room) {
  p = p.trim();
  if (!p) return null;
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  return path.isAbsolute(p) ? path.normalize(p) : room ? path.resolve(room, p) : null;
}

// 開くと動いてしまうもの（OS の既定で開くときは、開かずにフォルダの中で見せる）
const RUNNABLE = /\.(app|command|tool|sh|bash|zsh|exe|bat|cmd|com|msi|ps1|scpt|applescript|workflow|jar|desktop|run|bin|appimage|pkg|dmg|deb|rpm)$/i;
export function runnable(file) {
  try {
    const st = fs.statSync(file);
    return st.isDirectory() ? /\.app$/i.test(file) : RUNNABLE.test(file) || (process.platform !== "win32" && (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

// 本物の開き方。VS Code は行まで飛ぶ。OS の既定では、動いてしまうものは開かずにフォルダで見せる
export function openFile({ file, line, col, how }) {
  const at = line ? `${file}:${line}${col ? `:${col}` : ""}` : file;
  const mac = process.platform === "darwin", win = process.platform === "win32";
  let cmd, args;
  if (how === "vscode") [cmd, args] = ["code", ["-g", at]];
  else if (runnable(file)) [cmd, args] = mac ? ["open", ["-R", file]] : win ? ["explorer", [`/select,${file}`]] : ["xdg-open", [path.dirname(file)]];
  else [cmd, args] = mac ? ["open", [file]] : win ? ["cmd", ["/c", "start", "", file]] : ["xdg-open", [file]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", shell: win && cmd !== "cmd" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

// 押したシェルを、ターミナルの窓で動かすための小さなスクリプトを dir に書き、開くものの場所を返す。
// 窓では色も入力もそのまま使える（script で包む）。出力は out.log に写し、終了コードは rc に書く。
// Ctrl+C で止めたり窓を閉じたりしても、終わったとわかるように rc を書く
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export function writeRun({ dir, cmd, cwd, shell, platform = process.platform }) {
  fs.mkdirSync(dir, { recursive: true });
  const at = (f) => q(path.join(dir, f));
  fs.writeFileSync(path.join(dir, "cmd.sh"), cmd + "\n");
  fs.writeFileSync(path.join(dir, "inner.sh"), `${q(shell)} ${at("cmd.sh")}\necho $? > ${at("rc.tmp")} && mv ${at("rc.tmp")} ${at("rc")}\n`);
  const wrap = platform === "darwin" ? `script -q -t 0 ${at("out.log")} /bin/bash ${at("inner.sh")}` : `script -qfec ${q(`/bin/bash ${at("inner.sh")}`)} ${at("out.log")}`;
  const file = path.join(dir, "run.command");
  fs.writeFileSync(file, `#!/bin/bash
# dyve が開いた窓：返事の中のシェルをここで動かす。出力と終了コードは dyve に返る
trap '[ -f ${at("rc")} ] || echo 129 > ${at("rc")}; exit 129' HUP
cd ${q(cwd)} || { echo 1 > ${at("rc")}; exit 1; }
printf '\\033]0;dyve\\007'
printf '\\033[2m# %s\\033[0m\\n' "$PWD"
sed 's/^/$ /' ${at("cmd.sh")}
echo
if command -v script >/dev/null; then ${wrap}; else /bin/bash ${at("inner.sh")} 2>&1 | tee ${at("out.log")}; fi
[ -f ${at("rc")} ] || echo 130 > ${at("rc")}
printf '\\n\\033[2m# 終わった（終了コード %s）。結果は dyve に返した。Enter で閉じる\\033[0m' "$(cat ${at("rc")})"
# Enter で正常に終わる（ターミナルの「シェルの終了時」を「正常に終了した場合は閉じる」にしておくと、窓やタブが閉じる）
read -r _
exit 0
`, { mode: 0o755 });
  return file;
}

// 本物の開き方：mac はターミナル、ほかは x-terminal-emulator。開けなければ onFail に理由を渡す
export function openTerminal(file, onFail) {
  if (process.platform === "win32") return onFail("Windows ではまだ開けない");
  const mac = process.platform === "darwin";
  try {
    const child = spawn(mac ? "open" : "x-terminal-emulator", mac ? ["-a", "Terminal", file] : ["-e", "/bin/bash", file], { detached: true, stdio: "ignore" });
    child.on("error", (e) => onFail(e.message));
    if (mac) child.on("exit", (code) => { if (code) onFail(`open が終了コード ${code} で終わった`); });
    child.unref();
  } catch (e) {
    onFail(e.message);
  }
}

// ターミナルの出力を、読める文にする：色や窓の題などの制御を外し、\r で上書きした行は最後の形だけ残す。script の頭と終わりの行も外す
export function plainTerm(s) {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n").map((l) => { while (/[^\x08]\x08/.test(l)) l = l.replace(/[^\x08]\x08/, ""); return l.slice(l.lastIndexOf("\r") + 1).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""); })
    .filter((l) => !/^Script (started|done) on /.test(l))
    .join("\n").replace(/^\n+/, "").replace(/\s+$/, "");
}

// 動いているシェルの出力を見張る：増えたら out に、rc ができたら end に渡す。止める関数を返す。
// 長く終わらないものは見張るのをやめる（窓は残る）
const RUN_MAX = 20000;
const RUN_TICK = 300;
const RUN_WATCH = 6 * 60 * 60 * 1000;
export function watchRun(dir, { out, end }, tick = RUN_TICK) {
  let last = "", seen = false;
  const t0 = Date.now();
  const read = () => {
    try {
      const fd = fs.openSync(path.join(dir, "out.log"), "r");
      try {
        const size = fs.fstatSync(fd).size, n = Math.min(size, RUN_MAX * 4), buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, size - n);
        return plainTerm(buf.toString("utf8")).slice(-RUN_MAX);
      } finally { fs.closeSync(fd); }
    } catch { return ""; }
  };
  const stop = () => clearInterval(timer);
  const timer = setInterval(() => {
    let rc = null;
    try { rc = fs.readFileSync(path.join(dir, "rc"), "utf8").trim(); } catch {}
    const now = read();
    // rc を見つけたら、出力が書き終わるのを一回待ってから終える
    if (rc != null && rc !== "" && !seen) seen = true;
    else if (seen) {
      stop();
      end(Number.isFinite(Number(rc)) ? Number(rc) : -1, now);
      // 窓が終わりの行を書き終えてから片付ける
      setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 10000).unref();
      return;
    }
    if (now !== last) { last = now; out(now); }
    if (Date.now() - t0 > RUN_WATCH) stop();
  }, tick);
  return stop;
}

// セッションに届ける結果の文
export function runReport(cmd, code, out) {
  const body = out.length > 6000 ? `…\n${out.slice(-6000)}` : out;
  return `ターミナルで実行した結果（終了コード ${code}）\n\n\`\`\`\`sh\n${cmd}\n\`\`\`\`\n\n\`\`\`\`\n${body || "（出力なし）"}\n\`\`\`\`\n`;
}

function readJson(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
      if (raw.length > max) {
        reject(new Error("大きすぎる"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        const v = raw ? JSON.parse(raw) : {};
        resolve(v && typeof v === "object" ? v : {});
      } catch {
        reject(new Error("JSON として読めない"));
      }
    });
  });
}

// あるファイルなら、その場所（なければ null）
const fileAt = (p) => {
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
};
// Claude Code がその場所のメモリを置くところ（~/.claude/projects/<場所の / などを - にしたもの>/memory）
export const memoryDir = (home, room) => path.join(home, ".claude", "projects", path.resolve(room).replace(/[^A-Za-z0-9]/g, "-"), "memory");

// 役の面に出すもの。roles：起動のオプションから（{ user, kakari: { model, hard, tools }, session: { model, effort } }）
export function rolesOf({ log, roles, k2down = null, home = os.homedir() }) {
  const user = roles?.user ?? null;
  const call = log.state.call ?? "係";
  const own = (name, alias) => (user ? fileAt(ownFile(user, name, alias)) : null);
  const glossary = user ? fileAt(path.join(user, `${GLOSSARY}.md`)) : null;
  const userClaude = fileAt(path.join(home, ".claude", "CLAUDE.md"));
  const rooms = places(log.state).map((room) => {
    const mem = memoryDir(home, room);
    let notes = 0;
    try { notes = fs.readdirSync(mem).filter((n) => n.endsWith(".md") && n !== "MEMORY.md").length; } catch {}
    const k2 = k2down?.ruleList(room) ?? null;
    return {
      path: room,
      claude: fileAt(path.join(room, "CLAUDE.md")) ?? fileAt(path.join(room, ".claude", "CLAUDE.md")),
      local: fileAt(path.join(room, "CLAUDE.local.md")),
      memory: fileAt(path.join(mem, "MEMORY.md")) ? { dir: mem, index: path.join(mem, "MEMORY.md"), notes } : null,
      k2: k2 ? { dir: k2.dir, scope: k2.scope, rules: k2.rules, ...(k2.error ? { error: k2.error } : {}) } : null,
    };
  });
  return {
    call,
    // 係の書き足しは <呼び名>.md、なければ前の名前の 係.md（どちらを読んでいるかを名前で出す）
    kakari: { ...(roles?.kakari ?? {}), glossary, own: own(call, "係"), ownName: own(call, "係") ? path.basename(own(call, "係")) : `${call}.md`, userClaude },
    session: { ...(roles?.session ?? {}), glossary, own: own("セッション"), userClaude },
    rooms,
  };
}
