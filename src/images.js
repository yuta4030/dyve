// 貼った画像：記録には名前（中身の SHA-1 と拡張子）だけを書き、中身は記録と同じフォルダの images/ に置く
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const IMAGE_NAME = /^[0-9a-f]{40}\.(png|jpg|gif|webp)$/;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const TYPE = Object.fromEntries(Object.entries(EXT).map(([t, e]) => [e, t]));
// Claude に渡せる大きさ（base64 にして 5MB）まで
export const IMAGE_MAX = Math.floor((5 * 1024 * 1024 * 3) / 4);

// 置いて名前を返す。種類が違う・大きすぎるときは投げる
export function saveImage(dir, type, buf) {
  const ext = EXT[type];
  if (!ext) throw new Error(`この種類の画像は使えない：${type}`);
  if (!buf.length) throw new Error("画像が空");
  if (buf.length > IMAGE_MAX) throw new Error("画像が大きすぎる（3.75MB まで）");
  const name = `${crypto.createHash("sha1").update(buf).digest("hex")}.${ext}`;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
  return name;
}

// 名前から中身と種類を読む。ないものは null
export function readImage(dir, name) {
  if (!IMAGE_NAME.test(name)) return null;
  try {
    return { type: TYPE[name.split(".")[1]], data: fs.readFileSync(path.join(dir, name)) };
  } catch {
    return null;
  }
}
