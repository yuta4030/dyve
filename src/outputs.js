// 道具の中身（書き換えの差分・道具の結果）と、考え・サブエージェントの文。記録と同じフォルダの outputs/ に、セッションごとに追記する。
// 状態には入れない（状態は変わるたびに画面へまるごと流すので、重いものは置かない）。画面で開いたときに、鍵（道具の呼び出しの ID など）で読む
//   一行：{ k（鍵）, diff?: { file, edits: [{ old, new }] }, out?: 文, error?: true, text?: 文 }。同じ鍵の行は重ねて一つにする
import fs from "node:fs";
import path from "node:path";

// 一つの中身の長さ。超えたら頭と尻を残して、間を詰める
const MAX = 20000;
export const clipOut = (s, n = MAX) => {
  s = String(s ?? "");
  return s.length > n ? `${s.slice(0, n / 2)}\n…（${s.length - n} 字を略した）…\n${s.slice(-n / 2)}` : s;
};

// 書き換える道具の入力から差分を作る（Edit・MultiEdit・Write・NotebookEdit）。書き換えでなければ null
export function diffOf(name, input = {}) {
  const file = String(input.file_path ?? input.notebook_path ?? "");
  if (name === "Edit") return { file, edits: [{ old: clipOut(input.old_string), new: clipOut(input.new_string) }] };
  if (name === "MultiEdit" && Array.isArray(input.edits)) return { file, edits: input.edits.slice(0, 50).map((e) => ({ old: clipOut(e?.old_string), new: clipOut(e?.new_string) })) };
  if (name === "Write") return { file, edits: [{ old: "", new: clipOut(input.content) }] };
  if (name === "NotebookEdit") return { file, edits: [{ old: "", new: clipOut(input.new_source) }] };
  return null;
}

// 道具の結果（文か、文の塊の並び）を一つの文にする。画像などは名前だけ
export function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c?.type === "text" ? c.text : c?.type ? `［${c.type}］` : "")).join("\n");
}

export class Outputs {
  // dir：置くフォルダ（なければ覚えておくだけ。テスト用）
  constructor(dir = null) {
    this.dir = dir;
    this.mem = new Map();
  }

  file(session) {
    return path.join(this.dir, `${Number(session)}.jsonl`);
  }

  put(session, key, part) {
    if (!key) return;
    const line = { k: String(key), ...part };
    if (!this.dir) {
      const m = this.mem.get(session) ?? new Map();
      m.set(line.k, { ...m.get(line.k), ...part });
      this.mem.set(session, m);
      return;
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.file(session), JSON.stringify(line) + "\n");
    } catch {}
  }

  // 鍵の中身（なければ null）
  get(session, key) {
    key = String(key);
    if (!this.dir) return this.mem.get(session)?.get(key) ?? null;
    let text;
    try { text = fs.readFileSync(this.file(session), "utf8"); } catch { return null; }
    let out = null;
    for (const line of text.split("\n")) {
      if (!line.includes(key)) continue;
      try {
        const { k, ...part } = JSON.parse(line);
        if (k === key) out = { ...out, ...part };
      } catch {}
    }
    return out;
  }
}
