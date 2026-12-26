import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, copyFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";
import { NotAVideo, decoderConfig, findPictures, leftOut, openMovie, planExact, revealLeak, revealStrays } from "../src/mp4.js";
import { CLIP, clean, ffmpeg, hideWithEdits, look, pictures, save, shiftOf, sound, sourceOf, tmp } from "./helpers.mjs";

const X264 = ["-c:v", "libx264", "-preset", "veryfast"];
const SOURCES = {
  "h264, B-frames, 5 s keys": null,
  "h264, no B-frames, 1 s keys": [...X264, "-bf", "0", "-g", "30", "-c:a", "copy"],
  "h264, open GOP": [...X264, "-x264-params", "open-gop=1:keyint=60:bframes=3:b-pyramid=normal", "-c:a", "copy"],
  "hevc, open GOP": ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "keyint=45:open-gop=1:log-level=error", "-tag:v", "hvc1", "-c:a", "copy"],
  "vp9 and opus": ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-g", "60", "-c:a", "libopus"],
};
const made = new Map();
const source = (name) => {
  if (!made.has(name)) made.set(name, SOURCES[name] ? ffmpeg("-i", CLIP, ...SOURCES[name], tmp(`${name.replace(/\W+/g, "-")}.mp4`)) : Promise.resolve(CLIP));
  return made.get(name);
};
const hidden = (report, where) => report.leaks.find((l) => l.where === where);

describe("trimmed by copying (ffmpeg -c copy)", { concurrency: true }, () => {
  for (const [n, name] of Object.keys(SOURCES).entries()) {
    test(name, async () => {
      const file = await ffmpeg("-ss", "8.4", "-to", "12.4", "-i", await source(name), "-c", "copy", tmp(`copy-${n}.mp4`));
      const all = await pictures(file, true);
      const seen = await pictures(file);
      const { report } = await look(file);
      const found = report.leaks.reduce((sum, l) => sum + (l.picture?.samples.length ?? 0), 0);
      assert.ok(all.length - seen.length >= 10, "the test file should hide pictures");
      assert.ok(Math.abs(found - (all.length - seen.length)) <= 1, `found ${found}, ffmpeg says ${all.length - seen.length}`);

      const { plan, out } = await clean(file);
      const kept = await pictures(out);
      assert.deepEqual(await pictures(out, true), kept, "nothing may stay hidden");
      assert.equal((await look(out)).report.leaks.length, 0);
      const at = seen.indexOf(kept[0]);
      assert.ok(at >= 0 && at / 30 <= plan.lostStart + 0.04, "it starts where the plan says");
      assert.deepEqual(kept, seen.slice(at, at + kept.length), "every kept picture is identical to the original");
      const shift = shiftOf(await sound(file), await sound(out), at / 30);
      assert.ok(Math.abs(shift) < 0.03, `sound is off by ${shift} s`);
    });
  }
});

describe("trimmed by editing only the index", { concurrency: true }, () => {
  const atEnd = () => ffmpeg("-i", CLIP, "-c", "copy", tmp(`end-${Math.random()}.mp4`));

  test("start and end", async () => {
    const file = await hideWithEdits(await atEnd(), tmp("both.mp4"), [[6.2, 13.1]]);
    const { report } = await look(file);
    assert.ok(Math.abs(hidden(report, "before").seconds - 6.2) < 0.05);
    assert.ok(Math.abs(hidden(report, "after").seconds - 6.9) < 0.05);
    const { plan, out } = await clean(file);
    const whole = await pictures(CLIP);
    const kept = await pictures(out);
    assert.deepEqual(await pictures(out, true), kept);
    assert.equal(whole.indexOf(kept[0]), 300, "starts at the key picture at 10 s");
    assert.ok(Math.abs(plan.lostStart - 3.8) < 0.01);
    assert.ok(plan.lostEnd < 0.2 && whole.indexOf(kept.at(-1)) <= 392, "ends no later than the trim");
    assert.ok(Math.abs(shiftOf(await sound(CLIP), await sound(out), 10)) < 0.03);
  });

  test("end only keeps the exact start", async () => {
    const file = await hideWithEdits(await atEnd(), tmp("endonly.mp4"), [[0, 9.5]]);
    const { plan, out } = await clean(file);
    assert.equal(plan.lostStart, 0);
    const kept = await pictures(out);
    assert.deepEqual(kept, (await pictures(CLIP)).slice(0, kept.length));
    assert.ok(kept.length > 278 && kept.length <= 285);
    assert.ok(Math.abs(shiftOf(await sound(CLIP), await sound(out), 0)) < 0.03);
  });

  test("a piece cut out of the middle", async () => {
    const file = await hideWithEdits(await atEnd(), tmp("middle.mp4"), [[0, 4], [9, 20]]);
    const { report } = await look(file);
    assert.ok(Math.abs(hidden(report, "middle").seconds - 5) < 0.05);
    assert.equal((await clean(file)).plan, null, "needs an exact copy");
    const spans = planExact(report);
    assert.deepEqual(spans.map((s) => s.times.size), [120, 330]);
    assert.ok(Math.abs(Math.min(...[...spans[1].times.values()].map((x) => x.from)) - 4) < 0.002);
  });

  test("no key picture inside the kept part", async () => {
    const { plan } = await clean(await hideWithEdits(await atEnd(), tmp("nokey.mp4"), [[6, 9]]));
    assert.equal(plan, null);
  });

  test("the hidden part can be played back", async () => {
    const file = await hideWithEdits(await atEnd(), tmp("reveal.mp4"), [[6.2, 13.1]]);
    const { bytes, movie, report } = await look(file);
    const whole = await pictures(CLIP);
    const before = await pictures(await save(revealLeak(movie, report, hidden(report, "before")), bytes, tmp("r1.mp4")));
    assert.deepEqual(before, whole.slice(0, 186));
    const after = await pictures(await save(revealLeak(movie, report, hidden(report, "after")), bytes, tmp("r2.mp4")));
    assert.deepEqual(after, whole.slice(393));
  });

  test("sound recordings", async () => {
    const m4a = await ffmpeg("-i", CLIP, "-vn", "-c", "copy", tmp("voice.m4a"));
    const file = await hideWithEdits(m4a, tmp("voice-trim.m4a"), [[5, 9]]);
    const { report } = await look(file);
    assert.ok(Math.abs(hidden(report, "before").sound.seconds - 5) < 0.05);
    assert.ok(Math.abs(hidden(report, "after").sound.seconds - 11) < 0.05);
    const { out } = await clean(file);
    assert.equal((await look(out)).report.leaks.length, 0);
    const kept = await sound(out);
    assert.ok(Math.abs(kept.length / 8000 - 4) < 0.05);
    assert.ok(Math.abs(shiftOf(await sound(CLIP), kept, 5)) < 0.01);
  });
});

describe("uncompressed sound, as cameras record it", { concurrency: true }, () => {
  for (const [codec, ext] of [["pcm_s16le", "mov"], ["pcm_s24be", "mov"], ["pcm_s16le", "mp4"]]) {
    test(`${codec} in ${ext}`, async () => {
      const src = await ffmpeg("-i", CLIP, "-c:v", "copy", "-c:a", codec, "-ac", "2", tmp(`pcm-${codec}.${ext}`));
      assert.deepEqual((await look(src)).report.leaks, []);
      const file = await hideWithEdits(src, tmp(`pcm-trim-${codec}.${ext}`), [[6.2, 13.1]]);
      const { report } = await look(file);
      assert.ok(Math.abs(hidden(report, "before").sound.seconds - 6.2) < 0.05);
      const { out } = await clean(file);
      assert.equal((await look(out)).report.leaks.length, 0);
      const kept = await sound(out);
      assert.ok(Math.abs(kept.length / 8000 - 3.1) < 0.2, `${kept.length / 8000} s of sound`);
      assert.ok(Math.abs(shiftOf(await sound(CLIP), kept, 10)) < 0.01);
    });
  }
});

describe("footage the index forgot", { concurrency: true }, () => {
  for (const type of ["free", "mdat"]) {
    test(`left in a ${type} box`, async () => {
      const file = await ffmpeg("-ss", "15", "-i", CLIP, "-c", "copy", tmp(`stray-${type}.mp4`));
      const { bytes, movie } = await look(CLIP);
      const mdat = movie.top.find((b) => b.type === "mdat");
      const old = bytes.subarray(mdat.at, mdat.end);
      const copy = Buffer.from(old);
      copy.write(type, 4, "latin1");
      await appendFile(file, copy);
      const seen = await look(file);
      assert.equal(seen.report.strays.pictures.length, 600);
      const shownAgain = await save(revealStrays(seen.movie, seen.report), seen.bytes, tmp(`stray-${type}-r.mp4`));
      assert.equal((await pictures(shownAgain)).length, 600);
      const { out } = await clean(file);
      const after = await look(out);
      assert.equal(after.report.strays.pictures.length, 0);
      assert.equal(after.report.strays.bytes, 0);
      assert.deepEqual(await pictures(out), await pictures(file));
    });
  }
});

test("sound and random bytes are not mistaken for footage", async () => {
  const { movie } = await look(CLIP);
  const noise = new Uint8Array(24 << 20);
  for (let i = 0, x = 1; i < noise.length; i++) noise[i] = (x = (Math.imul(x, 1103515245) + 12345) >>> 0) >>> 23;
  assert.equal(findPictures(noise, decoderConfig(movie.tracks[0]), 2 << 20).length, 0);
  assert.equal(findPictures(noise, { type: "hvcC", prefix: 4 }, 2 << 20).length, 0);
});

describe("never says a file is fine when it is not", { concurrency: true }, () => {
  const atEnd = (name, ...args) => ffmpeg("-i", CLIP, ...(args.length ? args : ["-c", "copy"]), tmp(name));
  const oldFootage = async (file) => {
    const { bytes, movie } = await look(file);
    const mdat = movie.top.find((b) => b.type === "mdat");
    return Buffer.from(bytes.subarray(mdat.at, mdat.end));
  };

  for (const type of ["uuid", "wide", "abcd", "\0\0\0\0"]) {
    test(`old footage in a ${JSON.stringify(type)} box`, async () => {
      const file = await ffmpeg("-ss", "15", "-i", CLIP, "-c", "copy", tmp(`box-${type.charCodeAt(0)}.mp4`));
      const old = await oldFootage(CLIP);
      old.write(type, 4, "latin1");
      await appendFile(file, old);
      assert.ok((await look(file)).report.strays.pictures.length > 590);
    });
  }

  test("old data in a format that cannot be recognised", async () => {
    for (const [ext, ...args] of [["mp4", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"], ["m4a", "-vn", "-c", "copy"]]) {
      const whole = await atEnd(`vague-src.${ext}`, ...args);
      const file = await ffmpeg("-i", whole, "-t", "2", "-c", "copy", tmp(`vague.${ext}`));
      await appendFile(file, await oldFootage(whole));
      const { report } = await look(file);
      assert.match(report.unsure.join(), /nothing in its index explains/);
      const { out } = await clean(file);
      assert.deepEqual((await look(out)).report.unsure, []);
    }
  });

  test("extra tracks: switched off, second video, subtitles", async () => {
    await writeFile(tmp("a.srt"), Array.from({ length: 10 }, (_, i) => `${i + 1}\n00:00:${String(i * 2).padStart(2, "0")},000 --> 00:00:${String(i * 2 + 1).padStart(2, "0")},900\nLine ${i}\n`).join("\n"));
    const file = await ffmpeg("-i", CLIP, "-i", tmp("a.srt"), "-map", "0:v", "-map", "0:a", "-map", "0:a", "-map", "0:v", "-map", "1", "-c", "copy", "-c:s", "mov_text", "-disposition:a:1", "0", tmp("extra-src.mp4"));
    const { report } = await look(file);
    assert.match(report.unsure.join(), /sound track that is switched off/);
    assert.match(report.unsure.join(), /another video track/);
    assert.deepEqual(leftOut(report).sort(), ["extra sound", "extra video", "subtitle"]);
    const trimmed = await hideWithEdits(file, tmp("extra.mp4"), [[0, 4]], (n) => n >= 2);
    const names = (await look(trimmed)).report.leaks.map((l) => l.name).sort();
    assert.deepEqual(names, ["sound", "subtitle", "video"]);
    const { out } = await clean(trimmed);
    const after = (await look(out)).report;
    assert.deepEqual([after.leaks, after.unsure], [[], []]);
    assert.equal((await pictures(out)).length, 600, "the main video is untouched");
  });

  test("motion JPEG is a video, not a cover picture", async () => {
    const file = await hideWithEdits(await atEnd("mjpeg-src.mov", "-t", "8", "-c:v", "mjpeg", "-c:a", "copy"), tmp("mjpeg.mov"), [[0, 4]]);
    assert.equal(hidden((await look(file)).report, "after").picture.samples.length, 120);
    assert.equal((await pictures((await clean(file)).out)).length, 120);
  });

  test("a zero-length edit shows nothing", async () => {
    const file = await hideWithEdits(await atEnd("zero-src.mp4"), tmp("zero.mp4"), [[0, 0], [5, 9]]);
    const { report } = await look(file);
    assert.equal(report.leaks.reduce((n, l) => n + (l.picture?.samples.length ?? 0), 0), 480);
  });

  test("a frozen picture shows only that picture", async () => {
    const file = await hideWithEdits(await atEnd("still-src.mp4"), tmp("still.mp4"), [[0, 20, 0]], (n) => n === 0);
    const { report } = await look(file);
    assert.equal(report.leaks.reduce((n, l) => n + (l.picture?.samples.length ?? 0), 0), 599);
    assert.equal((await clean(file)).plan, null);
  });

  test("changed speed is refused, not copied wrongly", async () => {
    const file = await hideWithEdits(await atEnd("fast-src.mp4"), tmp("fast.mp4"), [[5, 13, 2, 4]]);
    assert.ok((await look(file)).report.leaks.length);
    assert.equal((await clean(file)).plan, null);
  });

  test("many tiny cuts add up", async () => {
    const spans = Array.from({ length: 66 }, (_, i) => [i * 0.3, i * 0.3 + 0.21]);
    const file = await hideWithEdits(await atEnd("tiny-src.mp4"), tmp("tiny.mp4"), spans);
    const { report } = await look(file);
    const found = report.leaks.reduce((n, l) => n + (l.picture?.seconds ?? 0), 0);
    assert.ok(found > 3, `${found} s`);
  });

  test("an incomplete file", async () => {
    const file = await ffmpeg("-ss", "8.4", "-i", CLIP, "-c", "copy", "-movflags", "+faststart", tmp("part.mp4"));
    const whole = await readFile(file);
    await writeFile(file, whole.subarray(0, whole.length * 0.6));
    assert.match((await look(file)).report.unsure.join(), /incomplete/);
    assert.equal((await clean(file)).plan, null);
  });
});

test("an hour-long recording", async () => {
  const m4a = await ffmpeg("-i", CLIP, "-vn", "-c", "copy", tmp("hour-src.m4a"));
  const hour = await ffmpeg("-stream_loop", "190", "-i", m4a, "-c", "copy", tmp("hour-long.m4a"));
  const { out, plan } = await clean(await hideWithEdits(hour, tmp("hour.m4a"), [[5, 3700]]));
  assert.ok(plan);
  assert.ok(Math.abs((await look(out)).report.shown - 3695) < 0.1);
});

describe("crafted files cannot freeze or fill the computer", { concurrency: true }, () => {
  const box = (type, ...parts) => { const b = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, b]); };
  test("impossible sample counts", async () => {
    const whole = await readFile(await ffmpeg("-i", CLIP, "-t", "1", "-c", "copy", tmp("count.mp4")));
    for (let p = whole.indexOf("stsz"); p > 0; p = whole.indexOf("stsz", p + 4)) {
      whole.writeUInt32BE(1, p + 8);
      whole.writeUInt32BE(150000000, p + 12);
    }
    await assert.rejects(openMovie(sourceOf(whole)), NotAVideo);
  });
  test("impossible fragment counts", async () => {
    const whole = await readFile(await ffmpeg("-i", CLIP, "-t", "1", "-c", "copy", "-movflags", "frag_keyframe+empty_moov", tmp("frag.mp4")));
    const p = whole.indexOf("trun");
    whole.writeUInt32BE(0, p + 4);
    whole.writeUInt32BE(0xffffffff, p + 8);
    await assert.rejects(openMovie(sourceOf(whole)), NotAVideo);
  });
  test("bytes made to slow the search down", () => {
    const b = Buffer.alloc(8 << 20, 0);
    for (let i = 0; i + 8 < b.length; i += 7) b.set([0, 0, 0, 3, 0x41, 0xe0, 0], i);
    for (let i = 5000; i + 9000 < b.length; i += 9000) b.fill(0xff, i, i + 4200);
    const start = performance.now();
    findPictures(new Uint8Array(b), { type: "avcC", prefix: 4 }, 65536);
    assert.ok(performance.now() - start < 3000, `${Math.round(performance.now() - start)} ms`);
  });
});

describe("command line", { concurrency: true }, () => {
  const run = (...args) => new Promise((ok) => execFile(process.execPath, [path.join(import.meta.dirname, "..", "trimleak.mjs"), ...args], (e, out) => ok({ code: e?.code ?? 0, out })));
  test("finds, cleans, and never overwrites", async () => {
    const file = await ffmpeg("-ss", "8.4", "-i", CLIP, "-c", "copy", tmp("cli $(x).mp4"));
    const before = await readFile(file);
    const first = await run(file, "--clean", "--reveal");
    assert.equal(first.code, 1);
    assert.match(first.out, /3\.4\d s hidden before the start[^]*hidden-1\.mp4[^]*clean\.mp4/);
    const saved = await readFile(tmp("cli $(x).clean.mp4"));
    const second = await run(file, "--clean");
    assert.equal(second.code, 1);
    assert.match(second.out, /hidden before the start[^]*already exists/);
    assert.deepEqual(await readFile(tmp("cli $(x).clean.mp4")), saved);
    assert.deepEqual(await readFile(file), before);
    assert.equal((await run(tmp("cli $(x).clean.mp4"))).code, 0);
  });
  test("exit codes for fine and unreadable files", async () => {
    await copyFile(CLIP, tmp("fine.mp4"));
    assert.equal((await run(tmp("fine.mp4"))).code, 0);
    await writeFile(tmp("notes.txt"), "just some notes, nothing else");
    assert.equal((await run(tmp("notes.txt"))).code, 2);
    assert.equal((await run(tmp("missing.mp4"))).code, 2);
  });
});

describe("ordinary videos are not accused", { concurrency: true }, () => {
  const cases = {
    "test clip": ["-c", "copy"],
    "re-encoded trim": ["-ss", "8.4", "-t", "4", ...X264],
    "hevc": ["-t", "5", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error"],
    "live-written (fragmented)": ["-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof"],
    "fragmented, no default base": ["-c", "copy", "-movflags", "frag_keyframe"],
    "variable frame rate": ["-vf", "select='not(mod(n\\,7))+lt(n\\,60)'", "-fps_mode", "vfr", ...X264],
    "sound starts late": ["-af", "adelay=700", ...X264],
    "opus": ["-c:v", "copy", "-c:a", "libopus"],
    "no sound": ["-an", "-c", "copy"],
    "av1": ["-t", "3", "-c:v", "libsvtav1", "-preset", "12", "-c:a", "copy"],
  };
  for (const [n, [name, args]] of Object.entries(cases).entries()) {
    test(name, async () => {
      for (const ext of ["mp4", ...(/copy/.test(args.join()) && !/opus|av1/.test(args.join()) ? ["mov"] : [])]) {
        const { report } = await look(await ffmpeg("-i", CLIP, ...args, tmp(`ok-${n}.${ext}`)));
        assert.deepEqual(report.leaks, []);
        assert.equal(report.strays.pictures.length, 0);
        assert.deepEqual(report.unsure, []);
      }
    });
  }
});

describe("other files get a clear answer", { concurrency: true }, () => {
  const refuses = (bytes, words) => assert.rejects(openMovie(sourceOf(bytes)), (e) => e instanceof NotAVideo && words.test(e.message));
  test("text", () => refuses(Buffer.from("hello, this is not a video at all"), /not an MP4/));
  test("empty", () => refuses(Buffer.alloc(0), /not an MP4/));
  test("mkv", async () => refuses(await readFile(await ffmpeg("-i", CLIP, "-c", "copy", tmp("a.mkv"))), /MKV/));
  test("cut-off download", async () => {
    const whole = await readFile(await ffmpeg("-i", CLIP, "-c", "copy", tmp("whole.mp4")));
    await refuses(whole.subarray(0, whole.length / 2), /index is missing/);
  });
  test("random damage never hangs or crashes the reader", async () => {
    const whole = await readFile(CLIP);
    for (let round = 0; round < 60; round++) {
      const b = Buffer.from(whole);
      for (let i = 0; i < 40; i++) b[32 + ((round * 7919 + i * 104729) % 24000)] = (round * 31 + i * 17) & 255;
      await writeFile(tmp("dmg"), "");
      try { await (await import("../src/mp4.js")).inspect(await openMovie(sourceOf(b))); } catch (e) { assert.ok(e instanceof Error); }
    }
  });
});

test("location and device details are found, and gone from the clean copy", async () => {
  const file = await ffmpeg("-ss", "8.4", "-i", CLIP, "-c", "copy", "-metadata", "location=+25.2048+055.2708/", "-metadata", "make=Acme", "-metadata", "model=Phone 9", tmp("gps.mov"));
  const { report } = await look(file);
  assert.equal(report.details.location, "+25.2048+055.2708/");
  const { out } = await clean(file);
  assert.deepEqual((await look(out)).report.details, {});
});
