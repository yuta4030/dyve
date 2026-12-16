// 計画のエージェント：ボードに一つ。出来事が起きたときだけ一回起き（係と同じく、一回ごとに Claude Code を起こす）、
// やるだけのパネルの spec と見込みを見比べて、順番・前後・流す条件を理由と一緒に記録（lineup）に書く。門番とタイムラインはそれに従う。
// 見込みは書き換えない。直してほしければ、わけを添えてパネルに頼む（revise）。仕事の形を組み直すときは、人に一度にまとめて聞く（ask）
// 起きるのは：やるだけになった・済んだ・戻った・予想外のことが書かれた・見込みが線を越えそう・線で止めた・人がスイッチを切り替えた・人が問いに答えた
import { shown, showSyms } from "./state.js";
import { lay, calibText, capOf, blocked, humanBefore, unstaged } from "./timeline.js";
import { questionsOf } from "./mcp.js";
import { fileURLToPath } from "node:url";

export const PROMPT = fileURLToPath(new URL("../prompts/計画.md", import.meta.url));

const clip = (s, n) => { s = String(s ?? "").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
// 起きるまで待つ間（続けて起きた出来事をまとめる）
const WAIT = 2000;
// 見せる spec の長さ・直しの頼みの長さ・残す流れの行の数・残す人の答えの数
const SPEC_SHOW = 1500;
const REVISE_MAX = 2000;
// 計画のエージェントが見る出来事の種類（ほかの記録では、起きるかを見直さない）
const KINDS = new Set(["ready", "stage", "go", "end", "done", "mode", "asks", "check", "plan", "quota", "set", "panswer"]);

export const SCHEMA = {
  type: "object",
  properties: {
    // order：やるだけのパネルを流す順（記号）。why：パネルごとの理由
    order: { type: "array", items: { type: "object", properties: { sym: { type: "string" }, why: { type: "string" } }, required: ["sym"] } },
    // after：前後（sym は after がみな済んでから流す）
    after: { type: "array", items: { type: "object", properties: { sym: { type: "string" }, after: { type: "array", items: { type: "string" } }, why: { type: "string" } }, required: ["sym", "after"] } },
    // hold：人が戻るまで（計画が OFF のあいだ）流さない
    hold: { type: "array", items: { type: "string" } },
    // now：急ぐので、順番を飛ばしていま流す
    now: { type: "array", items: { type: "string" } },
    // reserve：空けておく枠の数と、その枠を使ってよいもの
    reserve: { type: "object", properties: { n: { type: "integer" }, for: { type: "array", items: { type: "string" } } } },
    // revise：パネルへの直しの頼み（spec・見込み）
    revise: { type: "array", items: { type: "object", properties: { sym: { type: "string" }, text: { type: "string" } }, required: ["sym", "text"] } },
    // ask：人への問い（タイムラインに出る）
    ask: { type: "array", items: { type: "object", properties: { title: { type: "string" }, why: { type: "string" }, options: { type: "array", items: { type: "object", properties: { label: { type: "string" }, effect: { type: "string" }, recommended: { type: "boolean" } }, required: ["label"] } } }, required: ["title", "options"] } },
    // note：変えたところと理由（一行。流れに残す。変えなければ空）
    note: { type: "string" },
  },
  required: ["order", "note"],
};

const MIN = 60000;
const hm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

// 計画のエージェントに渡すボードの様子
export function boardText(state, now = Date.now(), slots = 3, why = []) {
  const cap = state.mode?.plan ? capOf(state.settings) : null;
  const line = lay(state, now, slots, cap);
  const live = shown(state).filter((x) => x.exec == null);
  const bl = (x) => line.blocks.find((b) => b.session === x.id);
  const syms = (ids) => (ids ?? []).map((id) => state.sessions.find((y) => y.id === id)?.sym).filter(Boolean).join("・");
  // 前後の先：実施に移っていないものは待たないので、そう書き添える
  const afters = (ids) => { const loose = unstaged(state, ids); return `${syms(ids)}${loose.length ? `（${syms(loose)} は実施に移っていないので待たない）` : ""}`; };
  const q = state.quota;
  const lu = state.lineup;
  const ready = live.filter((x) => x.stage === "ready");
  const run = live.filter((x) => x.stage === "run");
  const prep = live.filter((x) => x.stage === "prep");
  const ended = (state.calib ?? []).slice(-8);
  return [
    `いま：${hm(now)}。スイッチ：計画 ${state.mode?.plan ? "ON（人がいる）" : "OFF（人はいない）"}・実施 ${state.mode?.run ? "ON" : "OFF"}。slots：${slots}`,
    `5h 枠：${q?.five != null ? `${Math.round(q.five * 100)}% 使った` : "わからない"}${line.reset ? `・${hm(line.reset)} に戻る` : ""}${cap != null ? `・線は ${cap}%${line.cap ? `（${hm(line.cap)} に越える見込み）` : ""}` : "・線なし（計画が OFF）"}`,
    `見込みの実績：${calibText(state)}`,
    ...(why.length ? ["", `起きたわけ：${why.join("・")}`] : []),
    "",
    "実施中：",
    ...(run.length ? run.map((x) => `- ${x.sym}「${x.name}」${bl(x) ? `${hm(bl(x).s)}–${hm(bl(x).e)} の見込み` : ""}・見込み ${x.ready?.min ?? "?"} 分・${x.ready?.tok ?? 0} トークン・ここまで ${x.go?.tok ?? 0} トークン`) : ["（なし）"]),
    "",
    "やるだけ（流す順を決めるもの）：",
    ...(ready.length ? ready.flatMap((x) => [
      `- ${x.sym}「${x.name}」見込み ${x.ready?.min} 分・${x.ready?.tok ?? 0} トークン${x.ready?.after?.length ? `・パネルが先にと言ったもの：${afters(x.ready.after)}` : ""}${blocked(x) ? `・人の出番が残っている（${x.asks ? "人への質問" : humanBefore(x).join("・")}。済むまで流れない）` : ""}${x.room ? `・場所：${x.room}` : ""}`,
      ...(x.ready?.note ? [`  見込みの根拠：${clip(oneLine(showSyms(state, x.ready.note)), 200)}`] : []),
      `  spec：${clip(oneLine(showSyms(state, x.ready?.spec ?? "")), SPEC_SHOW) || "（なし）"}`,
    ]) : ["（なし）"]),
    ...(prep.length ? ["", `準備中（まだ spec がない）：${prep.map((x) => `${x.sym}「${x.name}」`).join("・")}`] : []),
    ...(ended.length ? ["", "近ごろの実施の実際：", ...ended.map((c) => {
      const x = state.sessions.find((y) => y.id === c.session);
      const stop = c.stop ? `・止まったわけ：${clip(oneLine(JSON.stringify(c.stop)), 160)}` : "";
      return `- ${x?.sym ?? "?"}「${c.name}」${c.out === "done" ? "済んだ" : c.out === "back" ? "戻った" : "計画に戻した"}・見込み ${c.est?.min ?? "?"} 分/${c.est?.tok ?? "?"}・実際 ${c.act?.min} 分/${c.act?.tok}${c.surprise ? `・予想外：${clip(oneLine(c.surprise), 200)}` : ""}${stop}`;
    })] : []),
    "",
    "いまの順番と条件（前にあなたが書いたもの）：",
    ...(lu ? [
      `- 順：${syms(lu.order) || "（なし）"}`,
      ...(lu.why ?? []).map((w) => `  - ${syms([w.session])}：${w.text}`),
      ...(lu.after ?? []).map((a) => `- ${syms([a.session])} は ${afters(a.after)} が済んでから${a.why ? `（${a.why}）` : ""}`),
      ...(lu.hold?.length ? [`- 人が戻るまで流さない：${syms(lu.hold)}`] : []),
      ...(lu.now?.length ? [`- いま流す：${syms(lu.now)}`] : []),
      ...(lu.reserve?.n ? [`- ${lu.reserve.n} 枠を空けておく${lu.reserve.for?.length ? `（${syms(lu.reserve.for)} のため）` : ""}`] : []),
    ] : ["（まだない）"]),
    ...(state.pask?.questions?.length ? ["", `人に聞いていて、まだ答えがない問い：${state.pask.questions.map((x) => x.title).join("・")}`] : []),
    ...(state.panswers?.length ? ["", "人の答え（新しいものが後）：", ...state.panswers.map((a) => `- ${a.title}：${a.answer}`)] : []),
  ].join("\n");
}

// 起きるかを決める印：実施に移したパネルの段階・見込み・人の出番、スイッチ、線を越える見込み、人の答え
export function signature(state, now = Date.now(), slots = 3, capped = []) {
  const cap = state.mode?.plan ? capOf(state.settings) : null;
  const staged = shown(state).filter((x) => x.exec == null && x.stage);
  if (!staged.some((x) => x.stage === "ready" || x.stage === "run")) return null;
  const line = lay(state, now, slots, cap);
  return JSON.stringify([
    staged.map((x) => [x.id, x.stage, x.ready?.seq ?? 0, blocked(x), x.go?.surprise ?? null]),
    state.mode?.plan, state.mode?.run, cap, line.cap != null, capped, (state.panswers ?? []).length,
  ]);
}

// 起きたわけ（前の印と比べて）
function whyOf(prev, cur) {
  if (!prev) return ["実施に移したパネルが出た"];
  const [a, ...ra] = JSON.parse(prev), [b, ...rb] = JSON.parse(cur);
  const out = [];
  const pa = new Map(a.map((r) => [r[0], r]));
  for (const r of b) {
    const o = pa.get(r[0]);
    if (!o || o[2] !== r[2]) { if (r[1] === "ready") out.push("やるだけになった・見込みが変わった"); }
    if (o && o[1] !== r[1]) out.push(r[1] === "done" ? "済んだ" : r[1] === "back" ? "戻った" : r[1] === "run" ? "流した" : "段階が変わった");
    if (o && o[4] !== r[4] && r[4]) out.push("予想外のことが書かれた");
    if (o && o[3] !== r[3]) out.push(r[3] ? "人の出番が出た" : "人の出番が片づいた");
  }
  if (ra[0] !== rb[0] || ra[1] !== rb[1]) out.push("人がスイッチを切り替えた");
  if (ra[3] !== rb[3] && rb[3]) out.push("枠の見込みが線を越えそう");
  if (JSON.stringify(ra[4]) !== JSON.stringify(rb[4]) && rb[4].length) out.push("線で止めた");
  if (ra[5] !== rb[5]) out.push("人が問いに答えた");
  return [...new Set(out)];
}

// 返ってきたものを記録に置く：記号を番号に直し、知らない記号は捨てる。直しの頼みはパネルに送る
export function apply(log, json, send = null) {
  const state = log.state;
  const panels = shown(state).filter((x) => x.exec == null && x.stage);
  const idOf = (sym) => panels.find((x) => x.sym === String(sym ?? "").normalize("NFKC").trim().toUpperCase())?.id ?? null;
  const ids = (a) => [...new Set((Array.isArray(a) ? a : []).map(idOf).filter((id) => id != null))];
  const order = [], why = [];
  for (const o of Array.isArray(json.order) ? json.order : []) {
    const id = idOf(o?.sym);
    if (id == null || order.includes(id)) continue;
    order.push(id);
    if (o.why) why.push({ session: id, text: clip(oneLine(o.why), 200) });
  }
  const after = (Array.isArray(json.after) ? json.after : []).map((a) => ({ session: idOf(a?.sym), after: ids(a?.after), ...(a?.why ? { why: clip(oneLine(a.why), 200) } : {}) }))
    .filter((a) => a.session != null && a.after.length).map((a) => ({ ...a, after: a.after.filter((id) => id !== a.session) })).filter((a) => a.after.length);
  const n = Number.isInteger(json.reserve?.n) && json.reserve.n > 0 ? json.reserve.n : 0;
  const r = log.add("lineup", { order, why, after, hold: ids(json.hold), now: ids(json.now), ...(n ? { reserve: { n, for: ids(json.reserve.for) } } : {}), note: clip(oneLine(json.note), 300) });
  // 直しの頼み：パネルのセッションに、計画のエージェントからの頼みとして送る
  for (const v of (Array.isArray(json.revise) ? json.revise : []).slice(0, 5)) {
    const id = idOf(v?.sym), text = clip(String(v?.text ?? ""), REVISE_MAX);
    if (id == null || !text) continue;
    const s = log.add("say", { text, to: id, planner: true });
    send?.(id, s.seq);
  }
  // 人への問い：前のものは置き換わる（空なら前のまま）
  const questions = questionsOf({ questions: json.ask });
  if (questions.length) log.add("pask", { questions });
  return r;
}

export class Planner {
  // ask(text) -> Promise<{ ok, json, error }>（claudeAsk と同じ形）。sessions：直しの頼みを送るところと、slots・線で止めたもの
  constructor({ log, sessions = null, ask, slots = 3, wait = WAIT }) {
    Object.assign(this, { log, sessions, ask, slots, wait });
    this.sig = null; // 前に起きたときの印
    this.timer = null;
    this.running = null;
    this.again = false;
  }

  start() {
    this.off = this.log.on((r) => { if (KINDS.has(r.kind)) this.check(); });
    if (this.sessions) this.sessions.onCap = () => this.check();
    this.check();
    return this;
  }

  stop() {
    this.off?.();
    clearTimeout(this.timer);
  }

  // 印が変わったら、少し待って起きる
  check() {
    const sig = signature(this.log.state, Date.now(), this.slots, this.sessions?.capped ?? []);
    if (!sig || sig === this.sig) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), this.wait);
    this.timer.unref?.();
  }

  // 一回起きる。起きているあいだに印が変わったら、終わってからもう一度
  async run() {
    if (this.running) { this.again = true; return this.running; }
    const sig = signature(this.log.state, Date.now(), this.slots, this.sessions?.capped ?? []);
    if (!sig || sig === this.sig) return null;
    const why = whyOf(this.sig, sig);
    this.sig = sig;
    this.running = (async () => {
      const r = await this.ask(boardText(this.log.state, Date.now(), this.slots, why));
      if (r.ok) apply(this.log, r.json, this.sessions ? (to, say) => this.sessions.send(to, say) : null);
      else this.log.add("lineup", { ...(this.log.state.lineup ?? { order: [] }), note: "", error: clip(oneLine(r.error), 200) });
      return r;
    })();
    try {
      return await this.running;
    } finally {
      this.running = null;
      if (this.again) { this.again = false; this.check(); }
    }
  }
}
