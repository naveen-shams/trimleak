// The web page. Everything happens in this tab: the page's own rules (see the CSP in page.html)
// forbid every network connection.
import {
  assembleExact, avcDescription, blobSource, cannotCopy, decoderConfig, inspect, leftOut, NotAVideo,
  openMovie, planExact, planLossless, revealLeak, revealStrays, toBlob,
} from "./mp4.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const secs = (n) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ${n.toFixed(1) === "1.0" ? "second" : "seconds"}`;
const count = (n, word) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
const embedded = (id) => Uint8Array.from(atob($(id).textContent.trim()), (c) => c.charCodeAt(0));

let job = 0; // rises with every new video, so slow work for an old one stops
let urls = [];
const urlFor = (blob) => {
  const url = URL.createObjectURL(blob);
  urls.push(url);
  return url;
};

function save(blob, name) {
  const a = el("a", { href: urlFor(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------- pictures for the strip

/** Evenly spaced pictures from a clip, as many as fit in `room`. Resolves to [] when the browser cannot play it. */
async function grab(blob, room) {
  const video = el("video", { muted: true, playsInline: true, preload: "auto", src: urlFor(blob) });
  const once = (name, ms) => new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(name)), ms);
    video.addEventListener(name, () => (clearTimeout(timer), ok()), { once: true });
    video.addEventListener("error", () => (clearTimeout(timer), fail(new Error("error"))), { once: true });
  });
  const out = [];
  try {
    await once("loadeddata", 8000);
    if (!video.videoWidth) return [];
    const shape = video.videoWidth / video.videoHeight;
    const n = Math.max(1, Math.min(8, Math.round(room.clientWidth / (room.clientHeight * shape))));
    const h = room.clientHeight * 2;
    const w = Math.round(h * shape);
    for (let i = 0; i < n; i++) {
      const seeked = once("seeked", 5000);
      video.currentTime = ((i + 0.5) / n) * video.duration;
      await seeked;
      const c = el("canvas", { width: w, height: h });
      c.getContext("2d").drawImage(video, 0, 0, w, h);
      out.push(c);
    }
  } catch { /* the strip keeps whatever was drawn so far */ }
  video.removeAttribute("src");
  video.load();
  return out;
}

/** One piece of film. Hidden pieces are buttons that play what is in them. */
function piece(label, hidden, onOpen) {
  const frames = el("div", { className: "frames" }, ...[1, 2, 3].map(() => el("div", { className: "blank" })));
  const node = el(onOpen ? "button" : "div", { className: `piece ${hidden ? "hidden-piece" : "kept-piece"}` }, frames, el("span", { className: "piece-label", textContent: label }));
  if (onOpen) {
    node.type = "button";
    node.addEventListener("click", onOpen);
  }
  node.frames = frames;
  node.fill = (pictures) => {
    if (pictures.length) frames.replaceChildren(...pictures);
    else node.classList.add("no-pictures");
  };
  return node;
}

// ---------------------------------------------------------------- checking

const PLACE = {
  before: "before the start", after: "after the end", middle: "cut from the middle", all: "never shown", forgotten: "not listed in the file’s index",
};

function show(section) {
  for (const id of ["start", "busy", "problem", "result"]) $(id).hidden = id !== section;
}

async function check(file, name) {
  const mine = ++job;
  urls.splice(0).forEach(URL.revokeObjectURL);
  show("busy");
  $("busy-name").textContent = name;
  let movie, report;
  try {
    movie = await openMovie(blobSource(file));
    report = await inspect(movie);
  } catch (e) {
    if (mine !== job) return;
    $("problem-text").textContent = e instanceof NotAVideo ? e.message : "This file could not be read. It may be damaged, or still downloading.";
    show("problem");
    $("problem-text").focus();
    return;
  }
  if (mine === job) await render(file, name, movie, report, mine);
}

function describe(leak) {
  const parts = [];
  if (leak.picture) parts.push(count(leak.picture.samples.length, "picture"));
  if (leak.sound) parts.push(`${secs(leak.sound.seconds)} of sound`);
  if (leak.other) parts.push(`part of a ${leak.name} track`);
  const what = parts.join(" and ");
  return leak.main || leak.other ? what : `${what}, in an extra ${leak.name} track`;
}

async function render(file, name, movie, report, mine) {
  const { leaks, strays, details, unsure } = report;
  const finds = leaks.map((l) => ({ where: l.where, seconds: l.seconds, text: describe(l), sound: !l.picture && !l.other, playable: !l.other, make: () => revealLeak(movie, report, l) }));
  if (strays.pictures.length) {
    finds.push({ where: "forgotten", seconds: strays.seconds, text: `about ${count(strays.pictures.length, "picture")}`, playable: true, make: () => revealStrays(movie, report) });
  }
  const total = finds.reduce((n, f) => n + f.seconds, 0);
  const leaking = finds.length > 0;

  $("result").className = leaking ? "leaking" : unsure.length ? "unsure" : "clear";
  $("verdict").textContent = leaking ? `${secs(total)} you can’t see ${total.toFixed(1) === "1.0" ? "is" : "are"} still in this video`
    : unsure.length ? "No hidden footage found, but not everything could be checked" : "Nothing is hidden in this video";
  $("verdict-more").textContent = leaking
    ? "Players skip this part, but it is in the file. Anyone you send the file to can get it back."
    : unsure.length ? "If the part you cut was private, share a clean copy instead of this file."
      : "Everything stored in the file is part of what plays, give or take the fraction of a second that encoders add.";
  $("unsure").replaceChildren(...unsure.map((t) => el("li", { textContent: t })));
  $("file-name").textContent = `${name}, plays for ${secs(report.shown)}`;

  // The strip: hidden pieces hang off the kept one.
  const open = (f) => () => play(f, name);
  const pieces = finds.map((f) => ({ f, node: piece(`${secs(f.seconds)} ${PLACE[f.where]}`, true, f.playable && open(f)) }));
  const kept = piece("What people see", false);
  const at = (where) => pieces.filter((p) => p.f.where === where).map((p) => p.node);
  $("strip").replaceChildren(...at("before"), ...at("all"), kept, ...at("middle"), ...at("after"), ...at("forgotten"));
  $("player").hidden = true;
  $("player-video").removeAttribute("src");

  $("finds").replaceChildren(...finds.map((f) => el("li", {},
    el("span", { textContent: `${secs(f.seconds)} ${PLACE[f.where]}: ${f.text}` }),
    f.playable ? el("button", { type: "button", className: "quiet", textContent: f.sound ? "Play the hidden sound" : "Play the hidden part", onclick: open(f) }) : "")));

  const also = [];
  if (details.location) also.push(`Where it was filmed (${details.location})`);
  if (details.sensors) also.push("A movement and GPS track from the camera");
  if (details.maker || details.model) also.push(`The device: ${[details.maker, details.model].filter(Boolean).join(" ")}`);
  if (details.date) also.push(`When it was filmed (${details.date})`);
  if (details.app) also.push(`The app or system that saved it: ${details.app}`);
  if (details.cover) also.push("A cover picture");
  $("also").hidden = !also.length;
  $("also-list").replaceChildren(...also.map((t) => el("li", { textContent: t })));

  await offerFix(file, name, movie, report, leaking || unsure.length > 0);
  if (mine !== job) return;
  show("result");
  $("verdict").focus({ preventScroll: true });
  $("result").scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });

  (async () => {
    for (const p of pieces) {
      if (p.f.sound) {
        p.node.classList.add("sound-only");
        continue;
      }
      const parts = p.f.make();
      const pictures = parts ? await grab(toBlob(parts, file), p.node.frames) : [];
      if (mine !== job) return;
      p.node.fill(pictures);
    }
    const pictures = report.picture ? await grab(file, kept.frames) : [];
    if (mine === job) kept.fill(pictures);
  })();

  function play(f) {
    const parts = f.make();
    const video = $("player-video");
    $("player").hidden = false;
    $("player-title").textContent = `${secs(f.seconds)} ${PLACE[f.where]}`;
    $("player-save").hidden = !parts;
    if (!parts) {
      $("player-note").textContent = "This part is incomplete, so it cannot be played here.";
      video.hidden = true;
      return;
    }
    const blob = toBlob(parts, file);
    video.hidden = false;
    video.src = urlFor(blob);
    $("player-note").textContent = "";
    video.onerror = () => {
      video.hidden = true;
      $("player-note").textContent = "This browser cannot play this kind of video. Save the hidden part and open it in VLC or another player.";
    };
    video.play().catch(() => {});
    $("player-save").onclick = () => save(blob, `${stem(name)} hidden part.${ext(name)}`);
    $("player").scrollIntoView({ block: "nearest", behavior: "auto" });
  }
}

const stem = (name) => name.replace(/\.[^.]+$/, "");
const ext = (name) => /\.([^.]+)$/.exec(name)?.[1] ?? "mp4";

// ---------------------------------------------------------------- the clean copy

async function offerFix(file, name, movie, report, needed) {
  $("fix").hidden = !needed;
  $("fix-status").textContent = "";
  if (!needed) return;
  const lossless = planLossless(movie, report);
  const exact = report.picture ? cannotCopy(report) || await exactProblem(report) : "sound";
  const without = leftOut(report);
  $("fix-without").textContent = `Clean copies leave out the location, device, app and date details${without.length ? `, and this file’s ${without.join(" and ")} track${without.length > 1 ? "s" : ""}` : ""}.`;
  const [quick, slow] = [$("fix-lossless"), $("fix-exact")];
  const lost = lossless && lossless.lostStart + lossless.lostEnd > 0.05;

  quick.hidden = !lossless;
  if (lossless) {
    const cost = [
      lossless.lostStart > 0.05 && `starts ${secs(lossless.lostStart)} later`,
      lossless.lostEnd > 0.05 && `ends ${secs(lossless.lostEnd)} earlier`,
    ].filter(Boolean).join(" and ");
    $("fix-lossless-note").textContent = cost ? `Original quality. It ${cost} than your trim, because video can only be cut without quality loss at certain pictures.` : "Original quality, same start and end.";
    quick.querySelector("button").onclick = () => finish(() => toBlob(lossless.parts(), file));
  }
  slow.hidden = !(lost || !lossless) || !!exact;
  if (!slow.hidden) slow.querySelector("button").onclick = () => finish((progress) => exactCopy(file, movie, report, progress));
  $("fix-none").hidden = !(quick.hidden && slow.hidden);
  $("fix-none").textContent = `${exact && exact !== "sound" ? `${exact} ` : ""}To remove the hidden part, export this video again with an editor that re-encodes it, then check the new file here.`;

  let running = false;
  async function finish(make) {
    if (running) return;
    running = true;
    const mine = job;
    const status = $("fix-status");
    status.textContent = "Making the clean copy…";
    try {
      const blob = await make((done) => { if (mine === job) status.textContent = `Making the clean copy… ${Math.round(done * 100)}%`; });
      const again = await inspect(await openMovie(blobSource(blob)));
      if (mine !== job) return;
      if (again.leaks.length || again.strays.pictures.length || again.unsure.length) throw new Error("the copy still holds hidden footage");
      const out = `${stem(name)} clean.${ext(name)}`;
      save(blob, out);
      status.replaceChildren(
        `Saved as “${out}”. The new file was checked and nothing is hidden in it. Your original is unchanged and still has the hidden part, so send the new one. `,
        el("button", { type: "button", className: "quiet", textContent: "Save again", onclick: () => save(blob, out) }));
    } catch (e) {
      if (mine === job) status.textContent = `The clean copy could not be made (${e.message}). Your original is unchanged.`;
    } finally {
      running = false;
    }
  }
}

function codecName(config) {
  const b = config.bytes;
  const hex = (n) => n.toString(16).toUpperCase().padStart(2, "0");
  if (config.type === "avcC") return `avc1.${hex(b[1])}${hex(b[2])}${hex(b[3])}`;
  const flags = ((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5]) >>> 0;
  let reversed = 0;
  for (let i = 0; i < 32; i++) if (flags & (1 << i)) reversed |= 1 << (31 - i);
  const constraints = [...b.subarray(6, 12)];
  while (constraints.length && !constraints.at(-1)) constraints.pop();
  return ["hvc1", `${["", "A", "B", "C"][b[1] >> 6]}${b[1] & 31}`, (reversed >>> 0).toString(16), `${b[1] & 32 ? "H" : "L"}${b[12]}`, ...constraints.map((x) => x.toString(16))].join(".");
}

/** Why an exact copy is not possible here, or "" when it is. */
async function exactProblem(report) {
  const config = decoderConfig(report.picture);
  if (!("VideoEncoder" in window) || !("VideoDecoder" in window)) return "This browser cannot re-encode video.";
  if (!config) return "This video format cannot be re-encoded here.";
  const deep = config.type === "hvcC" ? (config.bytes[17] & 7) > 0 : [110, 122, 244].includes(config.bytes[1]);
  if (deep) return "This is an HDR or 10-bit video, and re-encoding it here would damage its colours.";
  const { supported } = await VideoDecoder.isConfigSupported({ codec: codecName(config), description: config.bytes }).catch(() => ({}));
  return supported ? "" : "This browser cannot read this kind of video well enough to re-encode it.";
}

async function exactCopy(file, movie, report, progress) {
  const track = report.picture;
  const s = track.samples;
  const config = decoderConfig(track);
  const spans = planExact(report);
  const steps = spans.reduce((n, p) => n + p.decode.length, 0);
  if (!steps) throw new Error("no visible pictures");

  const decoding = { codec: codecName(config), description: config.bytes };
  const micro = (sec) => Math.round(sec * 1e6);
  const pause = () => new Promise((ok) => setTimeout(ok, 4));
  const encoded = [];
  const slots = new Map(); // encoder timestamp to the movie seconds it stands for
  let description = null;
  let failure = null;
  let encoder = null;
  let sinceKey = Infinity;
  let bytesIn = 0;
  for (const i of spans.flatMap((p) => [...p.times.keys()])) bytesIn += s.size[i];
  const seconds = spans.reduce((n, p) => [...p.times.values()].reduce((m, t) => m + t.to - t.from, n), 0);

  async function startEncoder(frame) {
    const width = frame.displayWidth & ~1;
    const height = frame.displayHeight & ~1;
    const bitrate = Math.round(Math.max((bytesIn * 8 * 1.3) / seconds, width * height * 1.5));
    const framerate = Math.max(1, Math.min(240, Math.round(spans.reduce((n, p) => n + p.times.size, 0) / seconds)));
    for (const codec of ["avc1.640028", "avc1.640033", "avc1.640034", "avc1.4d0034", "avc1.42002a"]) {
      const c = { codec, width, height, bitrate, framerate, avc: { format: "avc" } };
      if (!(await VideoEncoder.isConfigSupported(c)).supported) continue;
      encoder = new VideoEncoder({
        output(chunk, meta) {
          const d = meta?.decoderConfig?.description;
          if (d) description ??= ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice() : new Uint8Array(d).slice();
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          encoded.push({ data, key: chunk.type === "key", ...slots.get(chunk.timestamp) });
        },
        error: (e) => { failure = e; },
      });
      encoder.configure(c);
      return;
    }
    throw new Error("this browser cannot write video of this size");
  }

  // Decoded pictures wait here, because starting the encoder takes a moment.
  const waiting = [];
  async function drain() {
    while (waiting.length) {
      const { frame, slot } = waiting.shift();
      if (!encoder) await startEncoder(frame);
      const timestamp = micro(slot.from);
      slots.set(timestamp, slot);
      const next = new VideoFrame(frame, { timestamp });
      frame.close();
      sinceKey += slot.to - slot.from;
      const keyFrame = sinceKey >= 2;
      if (keyFrame) sinceKey = 0;
      encoder.encode(next, { keyFrame });
      next.close();
      while (encoder.encodeQueueSize > 8 && !failure) await pause();
      if (failure) throw failure;
    }
  }

  const reader = samplesFrom(file, s);
  let done = 0;
  for (const span of spans) {
    if (!span.decode.length) continue;
    const byTime = new Map();
    const decoder = new VideoDecoder({
      output(frame) {
        const slot = span.times.get(byTime.get(frame.timestamp));
        if (slot) waiting.push({ frame, slot });
        else frame.close();
      },
      error: (e) => { failure = e; },
    });
    decoder.configure(decoding);
    for (const i of span.decode) {
      const timestamp = micro(s.cts[i] / track.timescale);
      byTime.set(timestamp, i);
      decoder.decode(new EncodedVideoChunk({ type: s.sync[i] ? "key" : "delta", timestamp, data: await reader(i) }));
      // A decoder stops when too many of its pictures are still open, so keep emptying the queue.
      do {
        await drain();
        if (decoder.decodeQueueSize > 8) await pause();
      } while (decoder.decodeQueueSize > 8 && !failure);
      if (failure) throw failure;
      if (++done % 15 === 0) progress(done / steps);
    }
    let flushed = false;
    const flush = decoder.flush().finally(() => { flushed = true; });
    while (!flushed) {
      await drain();
      await pause();
    }
    await flush;
    await drain();
    decoder.close();
  }
  if (!encoder) throw new Error("no pictures could be read");
  await encoder.flush();
  encoder.close();
  if (failure) throw failure;
  return toBlob(assembleExact(movie, report, encoded, avcDescription(track, description)), file);
}

/** Reads samples through a 4 MB window instead of one tiny read per picture. */
function samplesFrom(file, s) {
  let from = 0;
  let data = new Uint8Array(0);
  return async (i) => {
    const a = s.offset[i];
    const b = a + s.size[i];
    if (a < from || b > from + data.length) {
      from = a;
      data = new Uint8Array(await file.slice(a, Math.max(b, a + 4194304)).arrayBuffer());
    }
    return data.subarray(a - from, b - from);
  };
}

// ---------------------------------------------------------------- page controls

const pick = $("file");
document.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => pick.click()));
pick.addEventListener("change", () => {
  if (pick.files[0]) check(pick.files[0], pick.files[0].name);
  pick.value = "";
});
$("try-sample").addEventListener("click", () => check(new Blob([embedded("sample-data")], { type: "video/mp4" }), "Our week by the sea.mp4"));
$("get-clip").addEventListener("click", () => save(new Blob([embedded("clip-data")], { type: "video/mp4" }), "trimleak-test-clip.mp4"));

let over = 0;
addEventListener("dragenter", (e) => (e.preventDefault(), over++, document.body.classList.add("dropping")));
addEventListener("dragleave", () => { if (--over <= 0) (over = 0), document.body.classList.remove("dropping"); });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  over = 0;
  document.body.classList.remove("dropping");
  const file = e.dataTransfer.files[0];
  if (file) check(file, file.name);
});

// On GitHub Pages the address says where the source code lives.
const [, owner] = /^([\w-]+)\.github\.io$/.exec(location.hostname) ?? [];
if (owner) {
  const repo = location.pathname.split("/")[1];
  $("source-link").href = `https://github.com/${owner}/${repo}`;
  $("source-link").hidden = false;
}
