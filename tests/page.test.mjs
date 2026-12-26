// Drives the built page in the installed Chrome. Skipped when Playwright or Chrome is missing.
import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { CLIP, ffmpeg, hideWithEdits, look, pictures, shiftOf, similarity, sound, tmp } from "./helpers.mjs";

const PAGE = pathToFileURL(path.join(import.meta.dirname, "..", "index.html")).href;
let browser = null;
try {
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ channel: "chrome" });
} catch { /* skipped below */ }

const atEnd = (name, ...args) => ffmpeg("-i", CLIP, ...(args.length ? args : ["-c", "copy"]), tmp(name));

async function open(file, steps) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const trouble = [];
  page.on("pageerror", (e) => trouble.push(e.message));
  page.on("console", (m) => m.type() === "error" && trouble.push(m.text()));
  page.on("request", (r) => /^(file|blob|data):/.test(r.url()) || trouble.push(`network: ${r.url()}`));
  await page.goto(PAGE);
  if (file) await page.setInputFiles("#file", file);
  await page.waitForSelector("#result:not([hidden]), #problem:not([hidden]), #start:not([hidden])");
  try {
    return await steps(page);
  } finally {
    await context.close();
    assert.deepEqual(trouble, []);
  }
}

async function saveWith(page, button, name) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.click(button)]);
  await download.saveAs(tmp(name));
  assert.match(await page.innerText("#fix-status"), /nothing is hidden/);
  return tmp(name);
}

describe("the web page in Chrome", { concurrency: 3, skip: !browser && "needs Playwright and Chrome" }, () => {
  after(() => browser?.close());

  test("start and end hidden: exact copy matches a real re-encode", async () => {
    const file = await hideWithEdits(await atEnd("p1-src.mp4"), tmp("p1.mp4"), [[6.2, 13.1]]);
    await open(file, async (page) => {
      assert.match(await page.innerText("#verdict"), /13 seconds/);
      assert.equal(await page.locator(".hidden-piece").count(), 2);
      const out = await saveWith(page, "#fix-exact button", "p1-exact.mp4");
      const reference = await ffmpeg("-ss", "6.2", "-t", "6.9", "-i", CLIP, "-c:v", "libx264", "-crf", "12", tmp("p1-ref.mp4"));
      assert.equal((await pictures(out, true)).length, 207);
      assert.ok(await similarity(out, reference) > 0.97);
      assert.ok(Math.abs(shiftOf(await sound(CLIP), await sound(out), 6.2)) < 0.03);
    });
  });

  test("a piece cut from the middle: exact copy only", async () => {
    const file = await hideWithEdits(await atEnd("p2-src.mp4"), tmp("p2.mp4"), [[0, 4], [9, 20]]);
    await open(file, async (page) => {
      assert.equal(await page.isVisible("#fix-lossless"), false);
      const out = await saveWith(page, "#fix-exact button", "p2-exact.mp4");
      const reference = await ffmpeg("-i", CLIP, "-vf", "select='lt(t,4)+gte(t,9)',setpts=N/30/TB", "-an", "-c:v", "libx264", "-crf", "12", tmp("p2-ref.mp4"));
      assert.equal((await pictures(out, true)).length, 450);
      assert.ok(await similarity(out, reference) > 0.97);
      const heard = await sound(out);
      assert.ok(Math.abs(shiftOf(await sound(CLIP), heard.subarray(5 * 8000), 10)) < 0.04, "sound stays in step after the join");
    });
  });

  test("a sideways HEVC phone video keeps its rotation", async () => {
    const hevc = await atEnd("p3-src.mov", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "keyint=60:log-level=error", "-tag:v", "hvc1", "-c:a", "copy");
    const turned = await ffmpeg("-display_rotation", "90", "-i", hevc, "-c", "copy", tmp("p3-turned.mov"));
    const file = await ffmpeg("-ss", "9.5", "-t", "4", "-i", turned, "-c", "copy", tmp("p3.mov"));
    const { report } = await look(file);
    const matrix = (r) => Buffer.from(r.picture.raw.tkhd.subarray(-44, -8)).toString("hex");
    await open(file, async (page) => {
      for (const button of ["#fix-lossless button", "#fix-exact button"]) {
        if (!(await page.isVisible(button))) continue;
        const out = await saveWith(page, button, `p3-${button.length}.mov`);
        assert.equal(matrix((await look(out)).report), matrix(report));
      }
    });
  });

  test("a voice recording", async () => {
    const m4a = await ffmpeg("-i", CLIP, "-vn", "-c", "copy", tmp("p4-src.m4a"));
    const file = await hideWithEdits(m4a, tmp("p4.m4a"), [[5, 9]]);
    await open(file, async (page) => {
      assert.equal(await page.getByText("Play the hidden sound").count(), 2);
      assert.equal(await page.isVisible("#fix-exact"), false);
      const out = await saveWith(page, "#fix-lossless button", "p4-clean.m4a");
      assert.ok(Math.abs((await sound(out)).length / 8000 - 4) < 0.05);
    });
  });

  test("footage the index forgot can be played", async () => {
    const file = await ffmpeg("-ss", "15", "-i", CLIP, "-c", "copy", tmp("p5.mp4"));
    const { bytes, movie } = await look(CLIP);
    const mdat = movie.top.find((b) => b.type === "mdat");
    await appendFile(file, bytes.subarray(mdat.at, mdat.end));
    await open(file, async (page) => {
      await page.click(".hidden-piece");
      await page.waitForFunction(() => document.querySelector("#player-video").currentTime > 0.3);
      await saveWith(page, "#fix-lossless button", "p5-clean.mp4");
    });
  });

  test("a normal video and a file that is not a video", async () => {
    await open(CLIP, async (page) => {
      assert.match(await page.innerText("#verdict"), /Nothing is hidden/);
      assert.equal(await page.isVisible("#fix"), false);
    });
    await open(path.join(import.meta.dirname, "helpers.mjs"), async (page) => {
      assert.match(await page.innerText("#problem-text"), /not an MP4/);
    });
  });

  test("the page cannot reach the network", async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(PAGE);
    assert.equal(await page.evaluate(() => fetch("https://example.com").then(() => "sent", () => "blocked")), "blocked");
    await context.close();
  });
});
