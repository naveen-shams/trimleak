#!/usr/bin/env node
// TrimLeak on the command line. No dependencies.
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NotAVideo, cannotCopy, inspect, leftOut, openMovie, planLossless, revealLeak, revealStrays } from "./src/mp4.js";

const HELP = `TrimLeak: is the part you cut still in your video?

  node trimleak.mjs <video or folder> ...   check files (MP4, MOV, M4A)
      --reveal   save the hidden footage next to the video, so you can watch it
      --clean    save a copy without the hidden footage, original quality
      --json     print the results as JSON

Your original files are never changed.
Exit code: 0 nothing hidden, 1 hidden footage found, 2 a file could not be fully checked.`;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const inputs = args.filter((a) => !a.startsWith("--"));
const unknown = [...flags].find((f) => !["--reveal", "--clean", "--json", "--help"].includes(f));
if (unknown || flags.has("--help") || !inputs.length) {
  console.log(unknown ? `Unknown option ${unknown}\n\n${HELP}` : HELP);
  process.exit(flags.has("--help") ? 0 : 2);
}

async function* videos(target) {
  if (!(await stat(target)).isDirectory()) return yield target;
  for (const e of await readdir(target, { withFileTypes: true })) {
    const full = path.join(target, e.name);
    if (e.isDirectory()) yield* videos(full);
    else if (/\.(mp4|m4v|mov|m4a|m4b|3gp|qt)$/i.test(e.name)) yield full;
  }
}

async function write(parts, file, out) {
  if (existsSync(out)) throw new Error(`${out} already exists, so nothing was written.`);
  const pieces = async function* () {
    for (const p of parts) {
      if (p instanceof Uint8Array) yield p;
      else yield* createReadStream(file, { start: p.offset, end: p.offset + p.size - 1 });
    }
  };
  await pipeline(Readable.from(pieces()), createWriteStream(out, { flags: "wx" }));
  return out;
}

const sec = (n) => `${n.toFixed(2)} s`;
const PLACE = { before: "before the start", after: "after the end", middle: "between two shown parts", all: "in the whole file" };

async function check(file) {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const read = async (offset, length) => {
      const b = new Uint8Array(length);
      const { bytesRead } = await handle.read(b, 0, length, offset);
      return b.subarray(0, bytesRead);
    };
    const movie = await openMovie({ size, read });
    const report = await inspect(movie);
    const { leaks, strays } = report;
    const result = {
      file, shownSeconds: +report.shown.toFixed(3),
      hidden: leaks.map((l) => ({
        where: l.where, track: l.name, seconds: +l.seconds.toFixed(3), pictures: l.picture?.samples.length ?? 0, soundSeconds: +(l.sound?.seconds ?? 0).toFixed(3),
      })),
      forgottenPictures: strays.pictures.length,
      unsure: report.unsure,
      details: report.details,
      leaking: leaks.length > 0 || strays.pictures.length > 0,
      written: [],
    };
    const name = path.join(path.dirname(file), path.parse(file).name);
    const ext = path.extname(file);
    const saveAs = async (parts, out) => {
      try {
        if (parts) result.written.push(await write(parts, file, out));
      } catch (e) {
        (result.notWritten ??= []).push(e.message);
      }
    };
    if (flags.has("--reveal")) {
      for (const [i, l] of leaks.entries()) await saveAs(revealLeak(movie, report, l), `${name}.hidden-${i + 1}${ext}`);
      if (strays.pictures.length) await saveAs(revealStrays(movie, report), `${name}.hidden-forgotten${ext}`);
    }
    if (flags.has("--clean") && (result.leaking || report.unsure.length)) {
      const plan = planLossless(movie, report);
      if (plan) {
        await saveAs(plan.parts(), `${name}.clean${ext}`);
        result.cleanStartsLater = +plan.lostStart.toFixed(3);
        result.cleanEndsEarlier = +plan.lostEnd.toFixed(3);
        result.cleanLeavesOut = leftOut(report);
      } else result.noCleanCopy = cannotCopy(report) || "There is no key picture to start from.";
    }
    return result;
  } finally {
    await handle.close();
  }
}

function print(r) {
  if (r.error) return console.log(`?  ${r.file}\n     ${r.error}`);
  console.log(`${r.leaking ? "!! " : r.unsure.length ? "?  " : "ok "}${r.file}`);
  for (const h of r.hidden) {
    const what = [h.pictures && `${h.pictures} pictures`, h.soundSeconds && `${sec(h.soundSeconds)} of sound`].filter(Boolean).join(" and ");
    console.log(`     ${sec(h.seconds)} hidden ${PLACE[h.where]} (${what || `${h.track} track`})`);
  }
  if (r.forgottenPictures) console.log(`     ${r.forgottenPictures} pictures left in the file that its index no longer lists`);
  for (const u of r.unsure) console.log(`     not sure: ${u}`);
  if (r.details.location) console.log(`     also stores a location: ${r.details.location}`);
  for (const w of r.written) console.log(`     saved ${w}`);
  if (r.cleanStartsLater) console.log(`     the clean copy starts ${sec(r.cleanStartsLater)} later, at the next key picture`);
  if (r.cleanEndsEarlier) console.log(`     the clean copy ends ${sec(r.cleanEndsEarlier)} earlier`);
  if (r.cleanLeavesOut?.length) console.log(`     the clean copy leaves out: ${r.cleanLeavesOut.join(", ")} tracks`);
  for (const w of r.notWritten ?? []) console.log(`     not saved: ${w}`);
  if (r.noCleanCopy) console.log(`     no clean copy: ${r.noCleanCopy}\n     Re-encode it instead, for example: ffmpeg -i INPUT -map_metadata -1 OUTPUT`);
}

const results = [];
for (const input of inputs) {
  try {
    for await (const file of videos(input)) {
      try {
        results.push(await check(file));
      } catch (e) {
        if (!(e instanceof NotAVideo) && !flags.has("--json")) e.message = `Could not check this file: ${e.message}`;
        results.push({ file, error: e.message });
      }
      if (!flags.has("--json")) print(results.at(-1));
    }
  } catch (e) {
    results.push({ file: input, error: e.message });
    if (!flags.has("--json")) print(results.at(-1));
  }
}
if (flags.has("--json")) console.log(JSON.stringify(results, null, 2));
process.exitCode = results.some((r) => r.leaking) ? 1 : results.some((r) => r.error || r.unsure.length) ? 2 : 0;
