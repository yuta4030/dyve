import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Outputs, diffOf, clipOut, resultText } from "../src/outputs.js";

test("outputs：セッションごとのファイルに追記し、同じ鍵の行は重ねて一つにする", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dyve-out-"));
  const o = new Outputs(dir);
  o.put(1, "t1", { diff: { file: "a", edits: [] } });
  o.put(2, "t1", { out: "ほかのセッション" });
  o.put(1, "t1", { out: "ok" });
  assert.deepEqual(new Outputs(dir).get(1, "t1"), { diff: { file: "a", edits: [] }, out: "ok" });
  assert.equal(o.get(1, "t9"), null);
  assert.equal(o.get(3, "t1"), null);
});

test("差分・結果の文・長いものの詰め方", () => {
  assert.deepEqual(diffOf("Write", { file_path: "b.md", content: "hi" }), { file: "b.md", edits: [{ old: "", new: "hi" }] });
  assert.equal(diffOf("Read", { file_path: "b.md" }), null);
  assert.equal(diffOf("MultiEdit", { file_path: "c", edits: [{ old_string: "a", new_string: "b" }] }).edits[0].new, "b");
  assert.equal(resultText([{ type: "text", text: "a" }, { type: "image" }]), "a\n［image］");
  const long = clipOut("x".repeat(30), 10);
  assert.match(long, /^x{5}\n…（20 字を略した）…\nx{5}$/);
});
