// TrimLeak engine. Reads the index of an MP4/MOV/M4A file, works out which stored
// pictures and sound a player is told not to show, and writes a copy without them.
// Runs unchanged in browsers and in Node. A "source" is { size, read(offset, length) }.

const latin = new TextDecoder("latin1");
const utf8 = new TextDecoder();
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "mvex", "moof", "traf", "ilst"]);

/** Hidden amounts below these are normal encoder padding, not something a person cut. */
export const LIMITS = { picture: 0.1, sound: 0.25 };

export class NotAVideo extends Error {}

/** No real file has more samples than bytes. Ten million is about 24 hours of video and sound. */
const tooMany = (samples, source) => {
  if (samples > Math.min(1e7, source.size + 1000)) throw new NotAVideo("This file is damaged: its index lists more pictures than the file can hold.");
};

export const blobSource = (blob) => ({
  size: blob.size,
  read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
});

// ---------------------------------------------------------------- reading boxes

const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
const u64 = (v, p) => v.getUint32(p) * 4294967296 + v.getUint32(p + 4);
const i64 = (v, p) => v.getInt32(p) * 4294967296 + v.getUint32(p + 4);

function boxHeader(v, p, end) {
  let size = v.getUint32(p);
  let head = 8;
  if (size === 1 && p + 16 <= end) {
    size = u64(v, p + 8);
    head = 16;
  } else if (size === 0) size = end - p;
  const type = latin.decode(new Uint8Array(v.buffer, v.byteOffset + p + 4, 4));
  return { type, at: p, body: p + head, end: p + size, size, head };
}

/** Parses a box and its children into { type, bytes (whole box), body, kids }. */
function tree(bytes) {
  const v = view(bytes);
  const make = (h) => {
    const node = { type: h.type, bytes: bytes.subarray(h.at, h.end), body: bytes.subarray(h.body, h.end), kids: [] };
    let p = h.body;
    if (h.type === "meta") {
      // ISO "meta" has 4 extra bytes before its children, QuickTime "meta" does not.
      if (h.end - h.body >= 12 && latin.decode(bytes.subarray(h.body + 4, h.body + 8)) !== "hdlr") p += 4;
    } else if (!CONTAINERS.has(h.type) && h.at !== 0) return node;
    while (p + 8 <= h.end) {
      const k = boxHeader(v, p, h.end);
      if (k.size < k.head || k.end > h.end) break;
      node.kids.push(make(k));
      p = k.end;
    }
    return node;
  };
  return make(boxHeader(v, 0, bytes.length));
}

const kid = (node, ...path) => path.reduce((n, type) => n?.kids.find((k) => k.type === type), node);
const kidsOf = (node, type) => node?.kids.filter((k) => k.type === type) ?? [];

// ---------------------------------------------------------------- sample tables

function newSamples(n) {
  return {
    n,
    offset: new Float64Array(n), size: new Uint32Array(n), dts: new Float64Array(n), cts: new Float64Array(n),
    dur: new Float64Array(n), sync: new Uint8Array(n), desc: new Uint16Array(n),
  };
}

/** Calls fn(chunk offset, sample count, description number) for every chunk. */
function eachChunk(stbl, fn) {
  const co = kid(stbl, "stco") ?? kid(stbl, "co64");
  const sc = kid(stbl, "stsc");
  if (!co || !sc) return;
  const cv = view(co.body);
  const sv = view(sc.body);
  const runs = sv.getUint32(4);
  for (let c = 0, r = 0, n = cv.getUint32(4); c < n; c++) {
    while (r + 1 < runs && sv.getUint32(8 + (r + 1) * 12) <= c + 1) r++;
    fn(co.type === "stco" ? cv.getUint32(8 + c * 4) : u64(cv, 8 + c * 8), sv.getUint32(8 + r * 12 + 4), sv.getUint32(8 + r * 12 + 8));
  }
}

/**
 * Uncompressed sound counts every single moment as a sample, 48,000 a second. Reading those one by one
 * would fill the memory, so they are handled in blocks of 1024. Returns null for other tracks.
 */
function readPackedSound(stbl, timescale, source) {
  const stts = kid(stbl, "stts")?.body;
  const stsz = kid(stbl, "stsz")?.body;
  if (!stts || !stsz || view(stts).getUint32(4) !== 1) return null;
  const size = view(stsz).getUint32(4);
  const total = view(stsz).getUint32(8);
  const dur = view(stts).getUint32(12);
  if (!size || !dur || dur / timescale > 0.002) return null;
  // Old QuickTime files store the real size in the sound description instead.
  const d = view(kid(stbl, "stsd").body);
  const old = d.byteLength >= 60 && d.getUint16(24) === 1 && d.getUint32(44) && d.getUint32(52);
  const [each, bytes] = old ? [d.getUint32(44), d.getUint32(52)] : [1, size];
  const step = Math.max(1, Math.round(1024 / each)) * each;
  tooMany(total / step, source);
  const rows = [];
  let left = total;
  eachChunk(stbl, (at, count, desc) => {
    for (let n = Math.min(count, left); n > 0; n -= step, left -= Math.min(step, left)) {
      const take = Math.min(step, n);
      const length = (take / each) * bytes;
      rows.push([at, length, take * dur, desc]);
      at += length;
    }
  });
  const s = newSamples(rows.length);
  let clock = 0;
  rows.forEach(([at, length, ticks, desc], i) => {
    s.offset[i] = at;
    s.size[i] = length;
    s.dur[i] = ticks;
    s.desc[i] = desc;
    s.dts[i] = s.cts[i] = clock;
    clock += ticks;
  });
  s.sync.fill(1);
  s.packed = { size, dur };
  return s;
}

function readSampleTable(stbl, source) {
  const sz = kid(stbl, "stsz") ?? kid(stbl, "stz2");
  if (!sz) return newSamples(0);
  const z = view(sz.body);
  const n = z.getUint32(8);
  tooMany(n, source);
  const s = newSamples(n);
  if (sz.type === "stsz") {
    const same = z.getUint32(4);
    for (let i = 0; i < n; i++) s.size[i] = same || z.getUint32(12 + i * 4);
  } else {
    const bits = sz.body[7];
    for (let i = 0; i < n; i++) {
      if (bits === 16) s.size[i] = z.getUint16(12 + i * 2);
      else if (bits === 8) s.size[i] = sz.body[12 + i];
      else s.size[i] = i % 2 ? sz.body[12 + (i >> 1)] & 15 : sz.body[12 + (i >> 1)] >> 4;
    }
  }

  const eachRun = (box, width, fn) => {
    if (!box) return;
    const v = view(box.body);
    const runs = v.getUint32(4);
    for (let r = 0, i = 0; r < runs && i < n; r++) {
      const count = v.getUint32(8 + r * width);
      for (let k = 0; k < count && i < n; k++, i++) fn(i, v, 8 + r * width + 4);
    }
  };
  let t = 0;
  eachRun(kid(stbl, "stts"), 8, (i, v, p) => {
    s.dts[i] = s.cts[i] = t;
    t += s.dur[i] = v.getUint32(p);
  });
  // Read as signed even in version 0: several cameras and editors write negative values there.
  eachRun(kid(stbl, "ctts"), 8, (i, v, p) => { s.cts[i] = s.dts[i] + v.getInt32(p); });

  const stss = kid(stbl, "stss");
  if (!stss) s.sync.fill(1);
  else {
    const v = view(stss.body);
    for (let r = 0, c = v.getUint32(4); r < c; r++) s.sync[v.getUint32(8 + r * 4) - 1] = 1;
  }

  let i = 0;
  eachChunk(stbl, (at, count, desc) => {
    for (let k = count; k > 0 && i < n; k--, i++) {
      s.offset[i] = at;
      s.desc[i] = desc;
      at += s.size[i];
    }
  });
  return s;
}

function readEdits(elst) {
  if (!elst) return [];
  const v = view(elst.body);
  const long = elst.body[0] === 1;
  return Array.from({ length: v.getUint32(4) }, (_, i) => {
    const p = 8 + i * (long ? 20 : 12);
    return {
      duration: long ? u64(v, p) : v.getUint32(p),
      mediaTime: long ? i64(v, p + 8) : v.getInt32(p + 4),
      rate: v.getInt32(p + (long ? 16 : 8)) / 65536,
    };
  });
}

function readTrack(trak, movieScale, source) {
  const tkhd = kid(trak, "tkhd");
  const mdhd = kid(trak, "mdia", "mdhd");
  const minf = kid(trak, "mdia", "minf");
  const stbl = kid(minf, "stbl");
  const stsd = kid(stbl, "stsd");
  if (!tkhd || !mdhd || !stsd) return null;
  const t = view(tkhd.body);
  const m = view(mdhd.body);
  const long = tkhd.body[0] === 1;
  const mLong = mdhd.body[0] === 1;
  const timescale = m.getUint32(mLong ? 20 : 12);
  const dref = kid(minf, "dinf") && tree(kid(minf, "dinf").bytes);
  const refs = kid(dref, "dref")?.body;
  const kind = latin.decode(kid(trak, "mdia", "hdlr").body.subarray(8, 12));
  return {
    id: t.getUint32(long ? 20 : 12),
    enabled: (tkhd.body[3] & 1) === 1,
    width: t.getUint32(tkhd.body.length - 8) / 65536,
    height: t.getUint32(tkhd.body.length - 4) / 65536,
    kind,
    codec: stsd.body.length >= 16 ? latin.decode(stsd.body.subarray(12, 16)) : "",
    elsewhere: !!refs && refs.length >= 20 && (refs[19] & 1) === 0,
    timescale,
    movieScale,
    language: m.getUint16(mLong ? 32 : 20),
    edits: readEdits(kid(trak, "edts", "elst")),
    raw: {
      tkhd: tkhd.bytes, hdlr: kid(trak, "mdia", "hdlr").bytes, stsd: stsd.bytes,
      media: minf.kids.find((k) => /^(vmhd|smhd|gmhd|nmhd|sthd)$/.test(k.type))?.bytes,
    },
    samples: (kind === "soun" && readPackedSound(stbl, timescale, source)) || readSampleTable(stbl, source),
  };
}

function addFragments(tracks, moov, moofs, source) {
  const defaults = new Map(kidsOf(kid(moov, "mvex"), "trex").map((x) => {
    const v = view(x.body);
    return [v.getUint32(4), { desc: v.getUint32(8), dur: v.getUint32(12), size: v.getUint32(16), flags: v.getUint32(20) }];
  }));
  const found = new Map(tracks.map((t) => [t.id, { next: 0, rows: [] }]));
  let listed = 0;
  for (const { at, node } of moofs) {
    for (const traf of kidsOf(node, "traf")) {
      const h = kid(traf, "tfhd").body;
      const hv = view(h);
      const has = hv.getUint32(0) & 0xffffff;
      const id = hv.getUint32(4);
      const track = found.get(id);
      if (!track) continue;
      const d = { ...(defaults.get(id) ?? { desc: 1, dur: 0, size: 0, flags: 0 }) };
      let p = 8;
      let base = at;
      if (has & 1) (base = u64(hv, p)), (p += 8);
      if (has & 2) (d.desc = hv.getUint32(p)), (p += 4);
      if (has & 8) (d.dur = hv.getUint32(p)), (p += 4);
      if (has & 16) (d.size = hv.getUint32(p)), (p += 4);
      if (has & 32) d.flags = hv.getUint32(p);
      const tfdt = kid(traf, "tfdt")?.body;
      if (tfdt) track.next = tfdt[0] === 1 ? u64(view(tfdt), 4) : view(tfdt).getUint32(4);
      let data = base;
      for (const trun of kidsOf(traf, "trun")) {
        const v = view(trun.body);
        const f = v.getUint32(0) & 0xffffff;
        const n = v.getUint32(4);
        tooMany((listed += n), source);
        let q = 8;
        if (f & 1) (data = base + v.getInt32(q)), (q += 4);
        let first = null;
        if (f & 4) (first = v.getUint32(q)), (q += 4);
        for (let i = 0; i < n; i++) {
          let { dur, size, flags } = d;
          let shift = 0;
          if (f & 0x100) (dur = v.getUint32(q)), (q += 4);
          if (f & 0x200) (size = v.getUint32(q)), (q += 4);
          if (f & 0x400) (flags = v.getUint32(q)), (q += 4);
          else if (i === 0 && first !== null) flags = first;
          if (f & 0x800) (shift = v.getInt32(q)), (q += 4);
          track.rows.push([data, size, track.next, track.next + shift, dur, flags & 0x10000 ? 0 : 1, d.desc]);
          data += size;
          track.next += dur;
        }
      }
    }
  }
  for (const t of tracks) {
    const { rows } = found.get(t.id);
    if (!rows.length) continue;
    const old = t.samples;
    const s = newSamples(old.n + rows.length);
    const keys = ["offset", "size", "dts", "cts", "dur", "sync", "desc"];
    for (const k of keys) s[k].set(old[k]);
    rows.forEach((row, i) => keys.forEach((k, c) => { s[k][old.n + i] = row[c]; }));
    t.samples = s;
  }
}

/** Reads the whole index. Only the index is loaded, never the footage itself. */
export async function openMovie(source) {
  const top = [];
  const magic = latin.decode(await source.read(0, Math.min(12, source.size)));
  if (magic.startsWith("\x1aE\xdf\xa3")) throw new NotAVideo("This is an MKV or WebM file. TrimLeak checks MP4, MOV and M4A files.");
  if (/^ftyp(hei|hev|mif|avi)/.test(magic.slice(4))) throw new NotAVideo("This is a photo. TrimLeak checks videos and sound recordings.");
  for (let p = 0; p + 8 <= source.size;) {
    const head = await source.read(p, Math.min(16, source.size - p));
    const h = boxHeader(view(head), 0, source.size - p);
    if (!/^[\x20-\x7e\xa9]{4}$/.test(h.type) || h.size < h.head) {
      top.push({ type: "junk", at: p, body: p, end: source.size });
      break;
    }
    top.push({ type: h.type, at: p, body: p + h.head, end: Math.min(p + h.size, source.size), cut: p + h.size > source.size });
    p += h.size;
  }
  const load = async (b) => tree(await source.read(b.at, b.end - b.at));
  const moovBox = top.find((b) => b.type === "moov");
  if (!moovBox || moovBox.cut) {
    throw new NotAVideo(top.some((b) => b.type === "mdat" || b.type === "ftyp")
      ? "This video is damaged or not finished: its index is missing."
      : "This is not an MP4, MOV or M4A file.");
  }
  const moov = await load(moovBox);
  const mvhd = kid(moov, "mvhd");
  if (!mvhd) throw new NotAVideo("This video uses a compressed index that TrimLeak cannot read.");
  const long = mvhd.body[0] === 1;
  const scale = view(mvhd.body).getUint32(long ? 20 : 12) || 1000;
  const tracks = kidsOf(moov, "trak").map((t) => readTrack(t, scale, source)).filter(Boolean);
  const moofs = [];
  for (const b of top) if (b.type === "moof") moofs.push({ at: b.at, node: await load(b) });
  if (moofs.length) addFragments(tracks, moov, moofs, source);
  for (const t of tracks) t.live = moofs.length > 0;
  const ftypBox = top.find((b) => b.type === "ftyp");
  return {
    source, top, moov, mvhd: mvhd.bytes, tracks, fragmented: moofs.length > 0,
    ftyp: ftypBox && await source.read(ftypBox.at, ftypBox.end - ftypBox.at),
  };
}

// ---------------------------------------------------------------- what is shown, what is not

/** The parts of a track a player shows: media ticks [from, to) placed at movie second `at`. */
export function shownSpans(track) {
  if (!track.edits.length) return [{ from: -Infinity, to: Infinity, at: 0, zero: 0 }];
  const spans = [];
  let t = 0;
  for (const [i, e] of track.edits.entries()) {
    const at = t / track.movieScale;
    const length = e.duration / track.movieScale;
    t += e.duration;
    if (e.mediaTime < 0) continue;
    const span = { from: e.mediaTime, to: e.mediaTime + length * track.timescale * e.rate, at, zero: e.mediaTime };
    if (e.rate === 0) spans.push({ ...span, frozen: true }); // one picture, held still
    else if (e.duration) spans.push(span);
    // A zero length means "until the end" in live-written files and when it is the only edit.
    else if (i === track.edits.length - 1 && (track.live || !spans.length)) spans.push({ ...span, to: Infinity });
  }
  return spans;
}

/** Slow motion, fast motion and still pictures made with the edit list cannot be copied faithfully. */
const changesSpeed = (track) => track.edits.some((e) => e.mediaTime >= 0 && e.rate !== 1);

/** Sample numbers in the order they are displayed, and when each stops being displayed. */
function displayOrder(track) {
  if (track.order) return track.order;
  const s = track.samples;
  const order = Uint32Array.from({ length: s.n }, (_, i) => i);
  if (order.some((_, i) => i && s.cts[i] < s.cts[i - 1])) order.sort((a, b) => s.cts[a] - s.cts[b]);
  const until = new Float64Array(s.n);
  order.forEach((i, k) => {
    const next = k + 1 < s.n ? s.cts[order[k + 1]] : s.cts[i] + s.dur[i];
    until[i] = track.kind === "vide" ? next : s.cts[i] + s.dur[i];
  });
  return (track.order = { order, until });
}

function isShown(track, spans, i) {
  const from = track.samples.cts[i];
  const to = displayOrder(track).until[i];
  // Edit lengths are rounded to the movie clock, so ignore overlaps under 2 ms.
  const slack = Math.min(track.timescale * 0.002, (to - from) / 4);
  return spans.some((p) => (p.frozen ? p.from >= from && p.from < Math.max(to, from + 1) : to > from ? Math.min(to, p.to) - Math.max(from, p.from) > slack : from >= p.from && from < p.to));
}

/** Groups of neighbouring samples that are stored but never shown. */
function hiddenRuns(track) {
  const spans = shownSpans(track);
  if (spans.length > 1000 && spans.length * track.samples.n > 2e8) throw new NotAVideo("This file has too many edits to check.");
  const { order, until } = displayOrder(track);
  const { cts } = track.samples;
  const runs = [];
  let run = null;
  for (const i of order) {
    if (isShown(track, spans, i)) {
      run = null;
      continue;
    }
    if (!run) runs.push((run = { track, samples: [], from: cts[i], to: cts[i] }));
    run.samples.push(i);
    run.to = Math.max(run.to, until[i]);
  }
  const first = spans[0];
  const last = spans[spans.length - 1];
  for (const r of runs) {
    r.seconds = (r.to - r.from) / track.timescale;
    r.where = !first ? "all" : r.from < first.from ? "before" : r.from >= last.to - track.timescale * 0.002 ? "after" : "middle";
  }
  return runs;
}

const isCover = (t) => t.kind === "vide" && t.samples.n === 1 && /^(jpeg|png |mjp[ab]|gif )$/.test(t.codec);
const isPicture = (t) => t.kind === "vide" && t.samples.n > 0 && !isCover(t);
const isSound = (t) => t.kind === "soun" && t.samples.n > 0;

/** Runs worth reporting. Encoders pad the start and end a little, so only longer runs count there. */
function realRuns(track, limit) {
  const runs = hiddenRuns(track);
  const long = runs.filter((r) => r.seconds >= limit);
  const small = runs.filter((r) => r.seconds < limit && r.where === "middle");
  const seconds = small.reduce((n, r) => n + r.seconds, 0);
  if (seconds >= limit) long.push({ ...small[0], samples: small.flatMap((r) => r.samples), to: small.at(-1).to, seconds, cuts: small.length });
  return long;
}

const nameOf = (t) => {
  if (isPicture(t)) return "video";
  if (isSound(t)) return "sound";
  if (/^(text|sbtl|subt|clcp)$/.test(t.kind)) return "subtitle";
  return t.kind === "tmcd" ? "time code" : "data";
};

/** The track a player shows as the picture. */
export const mainPicture = (movie) => movie.tracks.find((t) => isPicture(t) && t.enabled) ?? movie.tracks.find(isPicture);

export const shownSeconds = (movie) => Math.max(0, ...movie.tracks.filter((t) => isPicture(t) || isSound(t)).map((t) => {
  const { cts, dur, n } = t.samples;
  let end = 0;
  for (let i = 0; i < n; i++) end = Math.max(end, cts[i] + dur[i]);
  const s = shownSpans(t).at(-1);
  return s ? s.at + (Math.min(s.to, end) - s.zero) / t.timescale : 0;
}));

/**
 * Finds everything stored in the file that a viewer does not see.
 * leaks: groups by position, each with its hidden picture and sound, or `other` for subtitles and data.
 * strays: footage in the file that its index no longer mentions at all.
 * unsure: reasons why "nothing found" would not mean "nothing there".
 */
export async function inspect(movie) {
  const picture = mainPicture(movie);
  const sound = movie.tracks.find((t) => isSound(t) && t.enabled) ?? movie.tracks.find(isSound);
  const sounds = sound ? [sound] : []; // most players play one sound track
  if (!picture && !sounds.length) throw new NotAVideo("This file has no video or sound in it.");
  if (movie.tracks.some((t) => /^enc[va]$/.test(t.codec))) throw new NotAVideo("This video is copy-protected, so TrimLeak cannot check it.");
  if ([picture, ...sounds].some((t) => t?.elsewhere)) throw new NotAVideo("This file only points to footage in another file. Check that other file.");

  const leaks = [];
  const add = (track, key, limit) => {
    for (const r of realRuns(track, limit)) {
      const main = track === picture || sounds.includes(track);
      let group = main && r.where !== "middle" && leaks.find((l) => l.main && l.where === r.where && !l[key]);
      if (!group) leaks.push((group = { where: r.where, main, name: nameOf(track), picture: null, sound: null, other: null }));
      group[key] = r;
    }
  };
  const others = movie.tracks.filter((t) => t !== picture && !sounds.includes(t) && t.samples.n && !isCover(t));
  if (picture) add(picture, "picture", LIMITS.picture);
  for (const t of sounds) add(t, "sound", LIMITS.sound);
  for (const t of others) {
    if (isPicture(t)) add(t, "picture", LIMITS.picture);
    else if (isSound(t)) add(t, "sound", LIMITS.sound);
    // Two bytes is an empty subtitle, which only fills a pause.
    else if (hiddenRuns(t).some((r) => r.samples.some((i) => t.samples.size[i] > 2))) add(t, "other", 0.5);
  }
  for (const l of leaks) l.seconds = Math.max(...[l.picture, l.sound, l.other].map((r) => r?.seconds ?? 0));
  const rank = { all: 0, before: 0, middle: 1, after: 2 };
  leaks.sort((a, b) => rank[a.where] - rank[b.where]);

  const strays = await findStrays(movie, picture);
  const incomplete = movie.tracks.some((t) => t.samples.offset.some((at, i) => at + t.samples.size[i] > movie.source.size));
  const unsure = [];
  if (incomplete) unsure.push("The file is incomplete: its index lists footage that is not there.");
  if (strays.bytes >= 4096 && !strays.pictures.length) {
    unsure.push(`It holds ${Math.round(strays.bytes / 1024).toLocaleString("en")} KB that nothing in its index explains. That can be old footage or sound, or harmless app data.`);
  }
  for (const t of others) {
    // "apac" is the surround version iPhones store next to the same sound in stereo.
    if (!(isPicture(t) || isSound(t)) || t.codec === "apac") continue;
    unsure.push(t.enabled ? `It has another ${nameOf(t)} track, and most players play only the first.` : `It has a ${nameOf(t)} track that is switched off, so most players never play it.`);
  }
  return { picture, sounds, leaks, strays, unsure, incomplete, others, shown: shownSeconds(movie), details: readDetails(movie) };
}

/** Names of the tracks a clean copy leaves out, for example "subtitle" or "extra sound". */
export const leftOut = (report) => [...new Set(report.others.map((t) => (isPicture(t) || isSound(t) ? `extra ${nameOf(t)}` : nameOf(t))))];

// ---------------------------------------------------------------- footage the index forgot

const PARAMS = { avc1: ["avcC", 4], avc3: ["avcC", 4], hvc1: ["hvcC", 21], hev1: ["hvcC", 21], dvh1: ["hvcC", 21], dvhe: ["hvcC", 21] };

/** The decoder settings stored with an H.264 or HEVC track, or null for other formats. */
export function decoderConfig(track) {
  const want = track && PARAMS[track.codec];
  if (!want) return null;
  const entry = track.raw.stsd.subarray(16);
  const v = view(entry);
  for (let p = 86; p + 8 <= v.getUint32(0);) {
    const h = boxHeader(v, p, entry.length);
    if (h.type === want[0]) {
      const bytes = entry.subarray(h.body, h.end);
      return { type: want[0], bytes, prefix: (bytes[want[1]] & 3) + 1 };
    }
    if (h.size < 8) break;
    p = h.end;
  }
  return null;
}

/** Reads one "ue(v)" number, the variable-length format H.264 headers use. Returns [value, next bit]. */
function readUe(b, bit) {
  const at = (n) => (b[n >> 3] >> (7 - (n & 7))) & 1;
  let zeros = 0;
  while (zeros < 16 && !at(bit)) zeros++, bit++;
  let value = 0;
  for (let i = 0; i <= zeros; i++) value = value * 2 + at(bit++);
  return [value - 1, bit];
}

/**
 * Finds compressed pictures in raw bytes that may also hold sound or unrelated data.
 * There is no marker to search for, so a match must look like a video unit and have
 * others close behind it. `cap` is the largest believable size of one unit.
 */
export function findPictures(b, config, cap = 1 << 24) {
  const { prefix } = config;
  const hevc = config.type === "hvcC";
  const NEAR = 4096; // room for the sound packets that sit between pictures
  const v = view(b);
  const unit = (p, inPicture) => {
    if (p + prefix + 4 > b.length) return null;
    const len = prefix === 4 ? v.getUint32(p) : prefix === 2 ? v.getUint16(p) : b[p];
    const q = p + prefix;
    if (len < 3 || len > cap || q + len > b.length || b[q] & 0x80) return null;
    let slice, first, key;
    if (hevc) {
      const type = b[q] >> 1;
      if (b[q] & 1 || b[q + 1] >> 3 || !(b[q + 1] & 7) || (type > 9 && type < 16) || (type > 21 && type < 32) || type > 40) return null;
      slice = type < 32;
      first = !!(b[q + 2] & 0x80);
      key = type >= 16 && type < 24;
    } else {
      const type = b[q] & 31;
      const isRef = (b[q] & 0x60) !== 0;
      if (![1, 5, 6, 7, 8].includes(type) || (type === 6 ? isRef : type !== 1 && !isRef)) return null;
      slice = type === 1 || type === 5;
      key = type === 5;
      if (slice) {
        const [mb, bit] = readUe(b, (q + 1) * 8);
        const [kind, bit2] = readUe(b, bit);
        first = mb === 0;
        if (kind > 9 || readUe(b, bit2)[0] > 3) return null;
      }
    }
    if (slice && !first && !inPicture) return null;
    return { from: p, end: q + len, slice, first, key };
  };
  let budget = b.length * 4 + 1e6; // stops crafted files from freezing the page
  const near = (p) => {
    for (let q = p; q < p + NEAR && q < b.length && budget-- > 0; q++) {
      const u = unit(q, q === p);
      if (u) return u;
    }
    return null;
  };
  const believable = (u) => {
    for (let k = 0; k < 3 && u.end < b.length; k++) if (!(u = near(u.end))) return false;
    return true;
  };

  const pictures = [];
  let pic = null;
  let last = -Infinity;
  for (let p = 0; p + prefix + 4 <= b.length && budget > 0;) {
    const u = unit(p, p === last);
    if (!u || (p - last > NEAR && !believable(u))) {
      p++;
      continue;
    }
    if (!pic || p !== last || (pic.slices && (!u.slice || u.first))) pictures.push((pic = { from: p, to: p, slices: 0, key: false }));
    pic.to = u.end;
    if (u.slice) pic.slices++;
    pic.key ||= u.key;
    p = last = u.end;
  }
  return pictures.filter((x) => x.slices);
}

const XMP = "be7acfcb97a942e89c71999491e3afac"; // Adobe’s text notes, not footage

async function findStrays(movie, picture) {
  const used = [];
  for (const { samples: s } of movie.tracks) {
    for (let i = 0; i < s.n; i++) {
      const last = used[used.length - 1];
      if (last && last[1] === s.offset[i]) last[1] += s.size[i];
      else used.push([s.offset[i], s.offset[i] + s.size[i]]);
    }
  }
  used.sort((a, b) => a[0] - b[0]);
  const gaps = [];
  for (const box of movie.top) {
    if (!box.cut && /^(ftyp|styp|moov|moof|sidx|ssix|mfra|pdin|prft|emsg)$/.test(box.type)) continue;
    let p = box.body;
    if (box.type === "uuid" && XMP === [...await movie.source.read(p, 16)].map((x) => x.toString(16).padStart(2, "0")).join("")) continue;
    for (const [from, to] of used) {
      if (to <= p) continue;
      if (from >= box.end) break;
      if (from > p) gaps.push([p, from]);
      p = to;
    }
    if (p < box.end) gaps.push([p, box.end]);
  }

  const config = decoderConfig(picture);
  const cap = Math.max(65536, 4 * (picture?.samples.size.reduce((m, x) => Math.max(m, x), 0) ?? 0));
  const strays = { bytes: 0, pictures: [], seconds: 0 };
  const index = movie.top.find((b) => b.type === "moov").at;
  const spare = (node) => {
    for (const k of node.kids) {
      if (/^(free|skip)$/.test(k.type) || (node === movie.moov && !/^(mvhd|trak|udta|meta|mvex|iods)$/.test(k.type))) {
        gaps.push([index + k.body.byteOffset - movie.moov.bytes.byteOffset, index + k.body.byteOffset - movie.moov.bytes.byteOffset + k.body.length]);
      } else spare(k);
    }
  };
  spare(movie.moov);
  const STEP = 64 * 1024 * 1024;
  for (const [from, to] of gaps) {
    if (to - from < 512) continue;
    for (let p = from; p < to; p += STEP) {
      const bytes = await movie.source.read(p, Math.min(STEP, to - p));
      if (bytes.every((x) => x === 0)) continue;
      strays.bytes += bytes.length;
      if (!config) continue;
      for (const x of findPictures(bytes, config, cap)) strays.pictures.push({ offset: p + x.from, size: x.to - x.from, key: x.key });
    }
  }
  if (strays.pictures.length) {
    const { samples: s, timescale } = picture;
    strays.tick = s.n > 1 ? (s.dts[s.n - 1] - s.dts[0]) / (s.n - 1) : timescale / 30;
    strays.seconds = (strays.pictures.length * strays.tick) / timescale;
    if (strays.seconds < LIMITS.picture) strays.pictures = [];
  }
  return strays;
}

// ---------------------------------------------------------------- location, device and app details

function readDetails(movie) {
  const { moov } = movie;
  const found = {};
  const put = (key, value) => { if (value?.trim() && !found[key]) found[key] = value.trim(); };
  const names = {
    "©xyz": "location", "©mak": "maker", "©mod": "model", "©swr": "app", "©too": "app",
    "com.apple.quicktime.location.ISO6709": "location", "com.apple.quicktime.make": "maker",
    "com.apple.quicktime.model": "model", "com.apple.quicktime.software": "app",
    "com.apple.quicktime.creationdate": "date", "com.android.model": "model", "com.android.manufacturer": "maker",
  };
  const itemText = (item) => {
    const data = tree(new Uint8Array([0, 0, 0, 0, 105, 108, 115, 116, ...item.body.subarray(0, 4096)])).kids.find((k) => k.type === "data");
    return data && utf8.decode(data.body.subarray(8));
  };
  const udta = kid(moov, "udta");
  for (const k of udta?.kids ?? []) {
    if (names[k.type] && k.body.length > 4) put(names[k.type], utf8.decode(k.body.subarray(4, 4 + view(k.body).getUint16(0))));
  }
  for (const meta of [kid(moov, "meta"), kid(udta, "meta")]) {
    const keys = [];
    const kb = kid(meta, "keys")?.body;
    if (kb) {
      for (let p = 8, v = view(kb); p + 8 <= kb.length;) {
        const size = v.getUint32(p);
        if (size < 8) break;
        keys.push(latin.decode(kb.subarray(p + 8, p + size)));
        p += size;
      }
    }
    for (const item of kid(meta, "ilst")?.kids ?? []) {
      const number = view(item.bytes).getUint32(4);
      if (item.type === "covr") found.cover = "yes";
      const name = names[item.type] ?? names[keys[number - 1]];
      if (name) put(name, itemText(item));
    }
  }
  if (movie.tracks.some((t) => /^(gpmd|camm)$/.test(t.codec))) found.sensors = "yes";
  return found;
}

// ---------------------------------------------------------------- writing

const join = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};
const words = (...n) => {
  const out = new Uint8Array(n.length * 4);
  n.forEach((x, i) => view(out).setUint32(i * 4, x >>> 0));
  return out;
};
const long = (n) => words(Math.floor(n / 4294967296), n % 4294967296);
const text = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type, ...parts) => {
  const body = join(parts);
  return join([words(body.length + 8), text(type), body]);
};
const runLengths = (values) => {
  const runs = [];
  for (const x of values) {
    if (runs.length && runs[runs.length - 1][1] === x) runs[runs.length - 1][0]++;
    else runs.push([1, x]);
  }
  return runs;
};
const runBox = (type, version, values) => {
  const runs = runLengths(values);
  return box(type, words(version << 24, runs.length), join(runs.map((r) => words(r[0], r[1]))));
};

/**
 * Lays out a new file. Each track: { like (source track), stsd, timescale, edits, samples }
 * where a sample is { offset, size } (copied from the source) or { data }, plus dts, cts, dur, sync, desc.
 * Returns parts: byte arrays and { offset, size } ranges to copy from the source.
 */
function layOut(movie, tracks) {
  const lead = tracks[0];
  const end = Math.max(...tracks.flatMap((t) => t.edits.map((e) => e.at + e.length)));
  const scale = lead.timescale <= 100000 && end * lead.timescale < 4e9 ? lead.timescale : 1000;
  const ticks = (sec) => Math.round(sec * scale);

  // Copied samples keep the order they have in the source, so long stretches can be copied in one go.
  // Otherwise tracks are interleaved in half-second chunks, so players can stream the result.
  const queue = tracks.map((t) => ({ t, next: 0, chunks: [] }));
  const inOrder = tracks.every((t) => t.samples.every((x, i) => !x.data && (!i || x.offset > t.samples[i - 1].offset)));
  const chunks = [];
  for (;;) {
    let pick = null;
    for (const q of queue) {
      const x = q.t.samples[q.next];
      if (!x) continue;
      q.rank = inOrder ? x.offset : x.dts / q.t.timescale;
      if (!pick || q.rank < pick.rank) pick = q;
    }
    if (!pick) break;
    const { samples, timescale } = pick.t;
    const others = Math.min(...queue.map((q) => (q === pick ? Infinity : q.t.samples[q.next]?.offset ?? Infinity)));
    const chunk = { samples: [], desc: samples[pick.next].desc, offset: 0 };
    const until = pick.rank + 0.5;
    for (let x; (x = samples[pick.next]) && x.desc === chunk.desc && (inOrder ? x.offset < others : x.dts / timescale < until); pick.next++) chunk.samples.push(x);
    pick.chunks.push(chunk);
    chunks.push(chunk);
  }
  const dataSize = tracks.reduce((n, t) => n + t.samples.reduce((m, s) => m + s.size, 0), 0);
  const big = dataSize > 4e9;

  const trackBox = ({ t, chunks: own }) => {
    const { like, samples } = t;
    const edits = [];
    let at = 0;
    for (const e of t.edits) {
      if (ticks(e.at) > at) edits.push(words(ticks(e.at) - at, 0xffffffff, 65536));
      edits.push(words(ticks(e.at + e.length) - ticks(e.at), Math.round(e.mediaTime), 65536));
      at = ticks(e.at + e.length);
    }
    const tkhd = like.raw.tkhd.slice();
    const v = view(tkhd);
    const isLong = tkhd[8] === 1;
    tkhd.fill(0, 12, isLong ? 28 : 20); // creation and modification dates
    tkhd[11] |= 1;
    if (isLong) tkhd.set(long(at), 36);
    else v.setUint32(28, at);
    const total = samples.reduce((n, s) => n + s.dur, 0);
    const lang = words(like.language << 16);
    const mdhd = total < 4e9
      ? box("mdhd", words(0, 0, 0, t.timescale, total), lang)
      : box("mdhd", words(1 << 24, 0, 0, 0, 0, t.timescale), long(total), lang);
    const shifts = samples.map((s) => s.cts - s.dts);
    const syncs = samples.flatMap((s, i) => (s.sync ? [i + 1] : []));
    const { packed } = like.samples;
    const units = (list) => (packed ? list.reduce((n, x) => n + x.dur, 0) / packed.dur : list.length);
    const layout = own.map((c) => `${units(c.samples)},${c.desc}`);
    const stsc = [];
    layout.forEach((l, i) => { if (l !== layout[i - 1]) stsc.push(words(i + 1, ...l.split(",").map(Number))); });
    // Without this note Apple players skip an extra 2112 samples of AAC, and the sound runs early.
    const roll = like.codec === "mp4a" ? join([
      box("sgpd", words(1 << 24), text("roll"), words(2, 1), new Uint8Array([255, 255])),
      box("sbgp", words(0), text("roll"), words(1, samples.length, 1)),
    ]) : new Uint8Array(0);
    const stbl = box("stbl",
      t.stsd,
      packed ? box("stts", words(0, 1, units(samples), packed.dur)) : runBox("stts", 0, samples.map((s) => s.dur)),
      shifts.some((x) => x) ? runBox("ctts", shifts.some((x) => x < 0) ? 1 : 0, shifts) : new Uint8Array(0),
      syncs.length < samples.length ? box("stss", words(0, syncs.length), join(syncs.map((x) => words(x)))) : new Uint8Array(0),
      box("stsc", words(0, stsc.length), join(stsc)),
      packed ? box("stsz", words(0, packed.size, units(samples))) : box("stsz", words(0, 0, samples.length), join(samples.map((s) => words(s.size)))),
      box(big ? "co64" : "stco", words(0, own.length), join(own.map((c) => (big ? long(c.offset) : words(c.offset))))),
      roll);
    return box("trak", tkhd,
      box("edts", box("elst", words(0, edits.length), join(edits))),
      box("mdia", mdhd, like.raw.hdlr,
        box("minf", like.raw.media ?? box("nmhd", words(0)), box("dinf", box("dref", words(0, 1), box("url ", words(1)))), stbl)));
  };
  const moov = () => {
    const matrix = words(65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000);
    return box("moov",
      box("mvhd", words(0, 0, 0, scale, ticks(end), 65536, 0x01000000, 0, 0), matrix, new Uint8Array(24),
        words(Math.max(...movie.tracks.map((t) => t.id)) + 1)),
      ...queue.map(trackBox));
  };

  const ftyp = movie.ftyp ?? box("ftyp", text("qt  "), words(512), text("qt  "));
  const mdatHead = big ? join([words(1), text("mdat"), long(dataSize + 16)]) : join([words(dataSize + 8), text("mdat")]);
  let p = ftyp.length + moov().length + mdatHead.length; // the index has the same size whatever the offsets are
  const parts = [];
  for (const c of chunks) {
    c.offset = p;
    for (const s of c.samples) {
      const last = parts[parts.length - 1];
      if (s.data) parts.push(s.data);
      else if (last?.size && last.offset + last.size === s.offset) last.size += s.size;
      else parts.push({ offset: s.offset, size: s.size });
      p += s.size;
    }
  }
  return [ftyp, moov(), mdatHead, ...parts];
}

/** Takes the given samples of a track (in decode order) and restarts their clock at zero. */
function takeSamples(track, list) {
  const s = track.samples;
  let clock = 0;
  return list.map((i, k) => {
    // Pictures keep their distance when some between them were left out. Sound packets simply join up.
    const dur = track.kind === "vide" && k + 1 < list.length ? s.dts[list[k + 1]] - s.dts[i] : s.dur[i];
    const out = { offset: s.offset[i], size: s.size[i], dts: clock, cts: clock + s.cts[i] - s.dts[i], dur, sync: s.sync[i], desc: s.desc[i] || 1 };
    clock += dur;
    return out;
  });
}

/** Sound between two movie seconds, cut to the nearest packet (about 0.02 s), with timing kept exact. */
function takeSound(track, spans, from, to) {
  const s = track.samples;
  const list = [];
  const edits = [];
  let clock = 0;
  for (const p of spans) {
    const zero = Math.max(p.from, p.zero + (from - p.at) * track.timescale);
    const stop = Math.min(p.to, p.zero + (to - p.at) * track.timescale);
    const mine = [];
    let end = 0;
    for (let i = 0; i < s.n; i++) {
      if (Math.min(s.cts[i] + s.dur[i], stop) - Math.max(s.cts[i], zero) <= Math.min(track.timescale * 0.0005, s.dur[i] / 4)) continue;
      mine.push(i);
      end = s.cts[i] + s.dur[i];
    }
    if (!mine.length) continue;
    const first = s.cts[mine[0]];
    const start = Math.max(first, zero);
    edits.push({
      at: p.at + (start - p.zero) / track.timescale - from,
      length: (Math.min(end, stop) - start) / track.timescale,
      mediaTime: clock + start - first,
    });
    for (const i of mine) list.push(i);
    clock += mine.reduce((n, i) => n + s.dur[i], 0);
  }
  return list.length ? { like: track, stsd: track.raw.stsd, timescale: track.timescale, edits, samples: takeSamples(track, list) } : null;
}

const soundTracks = (report, from, to) => report.sounds.map((t) => takeSound(t, shownSpans(t), from, to)).filter(Boolean);

/** Why no clean copy of any kind can be made, or "". */
export function cannotCopy(report) {
  if (report.incomplete) return "This file is incomplete, so a copy would be broken.";
  if ([report.picture, ...report.sounds].some((t) => t && changesSpeed(t))) return "This video changes speed with instructions that a copy would lose.";
  return "";
}

/**
 * Plans a copy that keeps the original quality. Compressed video can only start at a key picture,
 * so the copy may start a little later than the trim. Returns null when no key picture is available.
 */
export function planLossless(movie, report) {
  const { picture } = report;
  if (cannotCopy(report)) return null;
  if (!picture) {
    const tracks = soundTracks(report, 0, Infinity);
    return tracks.length ? { lostStart: 0, lostEnd: 0, parts: () => layOut(movie, tracks) } : null;
  }
  const spans = shownSpans(picture);
  if (spans.length !== 1) return null;
  const [span] = spans;
  const s = picture.samples;
  const { until } = displayOrder(picture);
  const shown = (i) => isShown(picture, spans, i);
  const slack = picture.timescale * 0.002;
  const cutsStart = report.leaks.some((l) => l.picture?.track === picture && l.where === "before");
  const cutsEnd = report.leaks.some((l) => l.picture?.track === picture && l.where === "after");

  let first = 0;
  if (cutsStart) {
    first = -1;
    for (let i = 0; i < s.n && first < 0; i++) if (s.sync[i] && s.cts[i] >= span.from - slack && shown(i)) first = i;
    if (first < 0) return null;
  }
  const list = [];
  for (let i = first; i < s.n; i++) {
    if (cutsStart && s.cts[i] < s.cts[first]) continue; // needs pictures from before the key picture
    if (cutsEnd && s.cts[i] >= span.to - slack) break; // later pictures may depend on this hidden one
    list.push(i);
  }
  if (!list.some(shown)) return null;
  const start = list.reduce((m, i) => (shown(i) ? Math.min(m, s.cts[i]) : m), Infinity);
  const end = list.reduce((m, i) => Math.max(m, until[i]), 0);
  const dataEnd = displayOrder(picture).order.reduce((m, i) => Math.max(m, until[i]), 0);
  const zero = Number.isFinite(span.from) ? span.from : 0;
  const from = cutsStart ? Math.max(start, zero) : zero;
  const to = Math.min(end, span.to);
  const second = (t) => span.at + (t - span.zero) / picture.timescale;
  const movieFrom = cutsStart ? second(from) : 0;
  const lostEnd = Math.max(0, (Math.min(span.to, dataEnd) - to) / picture.timescale);
  const samples = takeSamples(picture, list);
  const shift = samples[0].cts - s.cts[list[0]];
  const video = {
    like: picture, stsd: picture.raw.stsd, timescale: picture.timescale, samples,
    edits: [{ at: second(Math.max(from, start)) - movieFrom, length: (to - Math.max(from, start)) / picture.timescale, mediaTime: Math.max(from, start) + shift }],
  };
  // Sound may run past the last picture. Only shorten it when the picture had to be shortened.
  const movieTo = lostEnd > 0.002 ? second(to) : Infinity;
  return {
    lostStart: cutsStart ? (from - span.from) / picture.timescale : 0,
    lostEnd: lostEnd > 0.002 ? lostEnd : 0,
    parts: () => layOut(movie, [video, ...soundTracks(report, movieFrom, movieTo)]),
  };
}

/** What a decoder has to read, and which movie second each shown picture belongs to, for an exact copy. */
export function planExact(report) {
  const { picture } = report;
  const s = picture.samples;
  const { until } = displayOrder(picture);
  return shownSpans(picture).map((span) => {
    const wanted = [];
    for (let i = 0; i < s.n; i++) if (isShown(picture, [span], i)) wanted.push(i);
    if (!wanted.length) return { decode: [], times: new Map() };
    let start = wanted[0];
    while (start > 0 && !s.sync[start]) start--;
    const second = (t) => span.at + (t - span.zero) / picture.timescale;
    const from = Number.isFinite(span.from) ? span.from : 0;
    return {
      decode: Array.from({ length: wanted.at(-1) - start + 1 }, (_, k) => start + k),
      times: new Map(wanted.map((i) => [i, { from: second(Math.max(s.cts[i], from)), to: second(Math.min(until[i], span.to)) }])),
    };
  });
}

/** Builds the exact copy from re-encoded pictures: [{ data, from, to, key }] in seconds, plus the original sound. */
export function assembleExact(movie, report, pictures, stsd) {
  const timescale = 90000;
  const start = pictures.reduce((m, p) => Math.min(m, p.from), Infinity);
  const ticks = (sec) => Math.round((sec - start) * timescale);
  // Encoders may store pictures out of display order, so storing times are the sorted display times.
  const clock = pictures.map((p) => ticks(p.from)).sort((a, b) => a - b);
  const end = ticks(pictures.reduce((m, p) => Math.max(m, p.to), 0));
  const samples = pictures.map((p, i) => ({
    data: p.data, size: p.data.length, dts: clock[i], cts: ticks(p.from), dur: (clock[i + 1] ?? end) - clock[i], sync: p.key, desc: 1,
  }));
  const video = { like: report.picture, stsd, timescale, samples, edits: [{ at: start, length: end / timescale, mediaTime: 0 }] };
  return layOut(movie, [video, ...soundTracks(report, 0, Infinity)]);
}

/** The sample description for re-encoded H.264, keeping the original size and colour information. */
export function avcDescription(track, avcC) {
  const entry = track.raw.stsd.subarray(16);
  const keep = [];
  for (let p = 86; p + 8 <= view(entry).getUint32(0);) {
    const h = boxHeader(view(entry), p, entry.length);
    if (h.size < 8) break;
    if (h.type === "colr" || h.type === "pasp") keep.push(entry.subarray(p, h.end));
    p = h.end;
  }
  const head = entry.slice(8, 86);
  head.fill(0, 34, 66); // compressor name
  return box("stsd", words(0, 1), box("avc1", head, box("avcC", avcC), ...keep));
}

/** A playable clip of one leak, so people can see for themselves what is still inside. */
export function revealLeak(movie, report, leak) {
  if (leak.other || report.incomplete) return null;
  const tracks = [];
  let window = null;
  if (leak.picture) {
    const { track, samples: hidden, from, to } = leak.picture;
    const s = track.samples;
    let start = hidden.reduce((m, i) => Math.min(m, i), Infinity);
    const last = hidden.reduce((m, i) => Math.max(m, i), 0);
    while (start > 0 && !s.sync[start]) start--;
    const list = Array.from({ length: last - start + 1 }, (_, k) => start + k);
    const samples = takeSamples(track, list);
    const shift = samples[0].cts - s.cts[start];
    tracks.push({ like: track, stsd: track.raw.stsd, timescale: track.timescale, samples, edits: [{ at: 0, length: (to - from) / track.timescale, mediaTime: from + shift }] });
    window = movieWindow(leak.picture);
  } else window = movieWindow(leak.sound);
  for (const t of leak.where === "middle" ? [] : leak.main ? report.sounds : leak.sound ? [leak.sound.track] : []) {
    const spans = shownSpans(t);
    const edge = leak.where === "after" ? spans.at(-1) : spans[0];
    if (!edge) continue;
    const zero = Number.isFinite(edge.zero) ? edge.zero : 0;
    const sound = takeSound(t, [{ from: 0, to: Infinity, at: edge.at, zero }], ...window);
    if (sound) tracks.push(sound);
  }
  if (!tracks.length) return null;
  return layOut(movie, tracks);
}

/** Where a hidden run would sit on the viewer's clock: negative seconds are before the start. */
export function movieWindow(run) {
  const spans = shownSpans(run.track);
  const edge = (run.where === "after" ? spans.at(-1) : run.where === "middle" ? spans.findLast((p) => p.from <= run.from) : spans[0]) ?? { at: 0, zero: 0 };
  return [run.from, run.to].map((t) => edge.at + (t - edge.zero) / run.track.timescale);
}

/** A playable clip of footage the index forgot. Needs at least one key picture to start from. */
export function revealStrays(movie, report) {
  const { picture, strays } = report;
  const first = strays.pictures.findIndex((x) => x.key);
  if (first < 0) return null;
  const tick = Math.max(1, Math.round(strays.tick));
  const samples = strays.pictures.slice(first).map((x, i) => ({ ...x, dts: i * tick, cts: i * tick, dur: tick, sync: x.key, desc: 1 }));
  return layOut(movie, [{ like: picture, stsd: picture.raw.stsd, timescale: picture.timescale, samples, edits: [{ at: 0, length: (samples.length * tick) / picture.timescale, mediaTime: 0 }] }]);
}

/** Turns planned parts into a Blob without loading the footage into memory. */
export const toBlob = (parts, file, type = "video/mp4") =>
  new Blob(parts.map((p) => (p instanceof Uint8Array ? p : file.slice(p.offset, p.offset + p.size))), { type });
