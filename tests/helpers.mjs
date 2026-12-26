// Test files are made with ffmpeg and checked with ffprobe, so TrimLeak is never its own judge.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { inspect, openMovie, planLossless } from "../src/mp4.js";

const exec = promisify(execFile);
const big = { maxBuffer: 1 << 28 };
export const CLIP = path.join(import.meta.dirname, "..", "test-clip.mp4");
export const dir = mkdtempSync(path.join(os.tmpdir(), "trimleak-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
export const tmp = (name) => path.join(dir, name);

export async function ffmpeg(...args) {
  await exec("ffmpeg", ["-v", "error", "-y", ...args], big);
  return args.at(-1);
}

/** Checksum of every picture. `all` also decodes what the edit list hides. */
export async function pictures(file, all = false) {
  const { stdout } = await exec("ffmpeg", ["-v", "error", ...(all ? ["-ignore_editlist", "1"] : []), "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-f", "framemd5", "-"], big);
  return stdout.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(",").at(-1).trim());
}

/** Average picture likeness of two videos, 1 is identical. */
export async function similarity(a, b) {
  const { stderr } = await exec("ffmpeg", ["-i", a, "-i", b, "-lavfi", "[0:v]setpts=N/30/TB[x];[1:v]setpts=N/30/TB[y];[x][y]ssim", "-f", "null", "-"], big);
  return Number(/All:([\d.]+)/.exec(stderr)[1]);
}

/** Decoded sound as 8 kHz mono, starting at the first moment of the video. */
export async function sound(file) {
  const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-af", "aresample=8000:async=1:first_pts=0", "-ac", "1", "-f", "s16le", "-"], { ...big, encoding: "buffer" });
  return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length >> 1);
}

/** How many seconds `part` is shifted against `whole` starting at `at`, by best match. */
export function shiftOf(whole, part, at, reach = 0.2) {
  let best = [-Infinity, 0];
  const n = Math.min(part.length, 24000);
  for (let d = -reach * 8000; d <= reach * 8000; d++) {
    let sum = 0;
    for (let i = 0; i < n; i += 3) sum += part[i] * (whole[Math.round(at * 8000) + d + i] ?? 0);
    if (sum > best[0]) best = [sum, d / 8000];
  }
  return best[1];
}

export const sourceOf = (bytes) => ({ size: bytes.length, read: async (o, n) => new Uint8Array(bytes.subarray(o, o + n)) });

export async function look(file) {
  const bytes = await readFile(file);
  const movie = await openMovie(sourceOf(bytes));
  return { bytes, movie, report: await inspect(movie) };
}

export const save = async (parts, bytes, out) => {
  await writeFile(out, Buffer.concat(parts.map((p) => (p instanceof Uint8Array ? p : bytes.subarray(p.offset, p.offset + p.size)))));
  return out;
};

export async function clean(file, out = file.replace(/(\.\w+)$/, ".clean$1")) {
  const { bytes, movie, report } = await look(file);
  const plan = planLossless(movie, report);
  if (plan) await save(plan.parts(), bytes, out);
  return { plan, out };
}

/**
 * Rewrites the edit lists of a file whose index is at the end, like editors that trim without copying.
 * Each span is [from, to, rate = 1, length = to - from]. `which` picks tracks by number.
 */
export async function hideWithEdits(file, out, spans, which = () => true) {
  const b = await readFile(file);
  const u32 = (...n) => { const x = Buffer.alloc(n.length * 4); n.forEach((v, i) => x.writeUInt32BE(v >>> 0, i * 4)); return x; };
  const parts = (from, to) => {
    const list = [];
    for (let p = from; p + 8 <= to; p += b.readUInt32BE(p)) list.push({ type: b.toString("latin1", p + 4, p + 8), from: p, to: p + b.readUInt32BE(p) });
    return list;
  };
  const wrap = (type, ...body) => { const x = Buffer.concat(body); return Buffer.concat([u32(x.length + 8), Buffer.from(type, "latin1"), x]); };
  const moov = parts(0, b.length).find((x) => x.type === "moov");
  if (moov.to !== b.length) throw new Error("index must be at the end");
  const kids = parts(moov.from + 8, moov.to);
  const scale = b.readUInt32BE(kids.find((k) => k.type === "mvhd").from + 20);
  let number = -1;
  const index = kids.map((k) => {
    if (k.type !== "trak" || !which(++number)) return b.subarray(k.from, k.to);
    const inner = parts(k.from + 8, k.to);
    const mdia = inner.find((x) => x.type === "mdia");
    const timescale = b.readUInt32BE(parts(mdia.from + 8, mdia.to).find((x) => x.type === "mdhd").from + 20);
    const old = inner.find((x) => x.type === "edts");
    const lead = old ? b.readInt32BE(old.from + 8 + 16 + 4) : 0;
    const elst = wrap("elst", u32(0, spans.length), ...spans.map(([from, to, rate = 1, length = to - from]) => u32(Math.round(length * scale), Math.round(from * timescale) + lead, rate * 65536)));
    return wrap("trak", ...inner.filter((x) => x.type !== "edts").flatMap((x) => (x.type === "mdia" ? [wrap("edts", elst), b.subarray(x.from, x.to)] : [b.subarray(x.from, x.to)])));
  });
  await writeFile(out, Buffer.concat([b.subarray(0, moov.from), wrap("moov", ...index)]));
  return out;
}
