// Probe: text subtitles of MKV (S_TEXT) and MP4 (tx3g) read through the engine's own reader.
const num = (d, a = 0, b = d.length) => { let v = 0; for (let i = a; i < b; i++) v = v * 256 + d[i]; return v; };
const str = (d) => new TextDecoder().decode(d);
function vint(d, at, keep) {
  const n = Math.clz32(d[at]) - 23;
  let v = keep ? d[at] : d[at] & (0xff >> n);
  for (let i = 1; i < n; i++) v = v * 256 + d[at + i];
  return [v, n];
}
const head = async (read, at, size) => {
  const d = await read(at, Math.min(size, at + 12));
  const [id, a] = vint(d, 0, true), [len, b] = vint(d, a, false);
  return { id, start: at + a + b, end: at + a + b + len };
};
function* kids(d) {
  for (let at = 0; at < d.length;) {
    const [id, a] = vint(d, at, true), [len, b] = vint(d, at + a, false);
    yield [id, d.subarray(at + a + b, at + a + b + len)];
    at += a + b + len;
  }
}
const kid = (d, want) => { for (const [id, v] of kids(d)) if (id === want) return v; return null; };

async function mkv(read, exact, size, { onCue, lookback, useIndex }) {
  let at = 0, el = await head(read, 0, size);
  at = el.end;
  const seg = await head(read, at, size);
  let scale = 1e6, first = 0, cuesAt = 0, subs = [];
  const points = [], index = [];
  for (at = seg.start; at < size;) {
    el = await head(read, at, size);
    if (el.id === 0x1f43b675) { first = at; break; }
    const d = [0x114d9b74, 0x1549a966, 0x1654ae6b].includes(el.id) ? await read(el.start, el.end) : null;
    if (el.id === 0x114d9b74) for (const [sid, s] of kids(d)) { if (sid !== 0x4dbb) continue; const id = kid(s, 0x53ab); if (id && num(id) === 0x1c53bb6b) cuesAt = seg.start + num(kid(s, 0x53ac)); }
    if (el.id === 0x1549a966) { const v = kid(d, 0x2ad7b1); if (v) scale = num(v); }
    if (el.id === 0x1654ae6b) for (const [id, t] of kids(d)) {
      if (id !== 0xae || num(kid(t, 0x83)) !== 17) continue;
      const enc = kid(t, 0x6d80), comp = enc && kid(kid(enc, 0x6240) ?? new Uint8Array(), 0x5034);
      subs.push({ number: num(kid(t, 0xd7)), codec: str(kid(t, 0x86)), name: str(kid(t, 0x536e) ?? new Uint8Array()),
        forced: Boolean(num(kid(t, 0x55aa) ?? [0])), zlib: Boolean(comp) && num(kid(comp, 0x4254) ?? [0]) === 0, strip: comp && num(kid(comp, 0x4254) ?? [0]) === 3 ? kid(comp, 0x4255) : null });
    }
    at = el.end;
  }
  const sec = (v) => (v * scale) / 1e9;
  if (cuesAt) {
    el = await head(read, cuesAt, size);
    for (const [pid, p] of kids(await read(el.start, el.end))) {
      if (pid !== 0xbb) continue;
      const time = sec(num(kid(p, 0xb3)));
      for (const [id, tp] of kids(p)) {
        if (id !== 0xb7) continue;
        const track = num(kid(tp, 0xf7)), cluster = seg.start + num(kid(tp, 0xf1)), rel = kid(tp, 0xf0);
        const sub = subs.find((s) => s.number === track);
        if (sub) { if (rel) index.push({ time, cluster, rel: num(rel), sub }); } else points.push({ time, cluster });
      }
    }
  }
  const seen = new Set();
  async function emit(body, cluster, duration) {
    const [track, n] = vint(body, 0, false);
    const sub = subs.find((s) => s.number === track);
    if (!sub) return;
    const rel = (num(body, n, n + 2) << 16) >> 16;
    let data = body.subarray(n + 3);
    if (sub.strip) data = new Uint8Array([...sub.strip, ...data]);
    if (sub.zlib) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    let text = str(data);
    if (/ASS|SSA/.test(sub.codec)) text = text.split(",").slice(8).join(",").replace(/\{[^}]*\}/g, "").replace(/\\N/g, "\n");
    const start = sec(cluster + rel), key = `${track}:${start}`;
    if (!seen.has(key)) { seen.add(key); onCue({ track: subs.indexOf(sub), start, end: start + sec(duration || 0), text }); }
  }
  /** One cluster child at [at]; a subtitle block is read whole, any other only its first bytes. */
  async function block(e, clusterTime, rd) {
    const want = async (s, x) => { const t = await rd(s, Math.min(x, s + 4)); return subs.some((u) => u.number === vint(t, 0, false)[0]); };
    if (e.id === 0xa3 && (await want(e.start, e.end))) await emit(await rd(e.start, e.end), clusterTime, 0);
    if (e.id === 0xa0) {
      const inner = await head(rd, e.start, e.end);
      if (inner.id !== 0xa1 || !(await want(inner.start, inner.end))) return;
      const g = await rd(e.start, e.end);
      await emit(kid(g, 0xa1), clusterTime, num(kid(g, 0x9b) ?? [0]));
    }
  }
  let pos = first, inside = null, done = -1;
  return {
    tracks: subs, indexed: index.length,
    async from(t) {
      const indexed = useIndex && index.length > 0;
      if (indexed) await Promise.all(index.filter((q) => q.time <= t && q.time > t - 30).map(async (p) => {
        const c = await head(exact, p.cluster, size);
        let stamp = await head(exact, c.start, size);
        while (stamp.id !== 0xe7) stamp = await head(exact, stamp.end, size);
        await block(await head(exact, c.start + p.rel, size), num(await exact(stamp.start, stamp.end)), exact);
      }));
      const back = indexed ? t : Math.max(0, t - lookback);
      pos = t === 0 ? first : (points.findLast((p) => p.time <= back)?.cluster ?? first);
      inside = null; done = -1;
    },
    /** Walks on until the cluster that starts after [time]. */
    async upTo(time) {
      while (done <= time && pos < size) {
        const e = await head(read, pos, size);
        if (inside === null) {
          if (e.id === 0x1f43b675) { inside = { end: e.end, time: 0 }; pos = e.start; } else pos = e.end;
          continue;
        }
        if (e.id === 0xe7) { inside.time = num(await read(e.start, e.end)); done = sec(inside.time); } else await block(e, inside.time, read);
        pos = e.end;
        if (pos >= inside.end) inside = null;
      }
    },
  };
}

const four = (d, at) => String.fromCharCode(...d.subarray(at, at + 4));
function* boxes(d) { for (let at = 0; at + 8 <= d.length;) { const n = num(d, at, at + 4) || d.length - at; yield [four(d, at + 4), d.subarray(at + 8, at + n)]; at += n; } }
const box = (d, ...path) => path.reduce((v, name) => { if (!v) return v; for (const [k, b] of boxes(v)) if (k === name) return b; return null; }, d);

async function mp4(read, exact, size, { onCue }) {
  let moov = null;
  for (let at = 0; at + 8 <= size && !moov;) {
    const h = await read(at, Math.min(size, at + 16));
    let n = num(h, 0, 4);
    if (n === 1) n = num(h, 8, 16);
    if (four(h, 4) === "moov") moov = await read(at + 8, at + n);
    at += n || size;
  }
  const tracks = [];
  for (const [name, trak] of boxes(moov)) {
    if (name !== "trak") continue;
    const mdia = box(trak, "mdia"), kind = four(box(mdia, "hdlr"), 8), stbl = box(mdia, "minf", "stbl");
    if (!["sbtl", "text", "subt"].includes(kind)) continue;
    const mdhd = box(mdia, "mdhd"), scale = num(mdhd, mdhd[0] ? 20 : 12, mdhd[0] ? 24 : 16);
    const u = (d, at) => num(d, at, at + 4);
    const stsz = box(stbl, "stsz"), stts = box(stbl, "stts"), stsc = box(stbl, "stsc"), stco = box(stbl, "stco"), co64 = box(stbl, "co64");
    const times = [];
    for (let i = 0, t = 0; i < u(stts, 4); i++) for (let k = 0; k < u(stts, 8 + i * 8); k++) { times.push([t / scale, (t + u(stts, 12 + i * 8)) / scale]); t += u(stts, 12 + i * 8); }
    const chunks = stco ? u(stco, 4) : u(co64, 4), samples = [];
    for (let c = 0, s = 0, e = 0; c < chunks; c++) {
      while (e + 1 < u(stsc, 4) && u(stsc, 8 + (e + 1) * 12) <= c + 1) e++;
      let at = stco ? u(stco, 8 + c * 4) : num(co64, 8 + c * 8, 16 + c * 8);
      for (let k = 0; k < u(stsc, 12 + e * 12); k++, s++) { const n = u(stsz, 4) || u(stsz, 12 + s * 4); samples.push({ at, n, start: times[s][0], end: times[s][1] }); at += n; }
    }
    tracks.push({ codec: four(box(stbl, "stsd"), 12), samples, next: 0 });
  }
  async function give(t, s, rd) {
    if (s.done || s.n <= 2) return;
    s.done = true;
    const d = await rd(s.at, s.at + s.n);
    onCue({ track: tracks.indexOf(t), start: s.start, end: s.end, text: str(d.subarray(2, 2 + num(d, 0, 2))) });
  }
  return {
    tracks, indexed: tracks.length,
    async from(time) { for (const t of tracks) { t.next = t.samples.findIndex((s) => s.end > time); if (t.next < 0) t.next = t.samples.length; for (const s of t.samples.slice(t.next, t.next + 1)) if (s.start <= time) await give(t, s, exact); } },
    async upTo(time) { for (const t of tracks) while (t.next < t.samples.length && t.samples[t.next].start <= time) await give(t, t.samples[t.next++], read); },
  };
}

export async function openSubs(read, exact, size, options) {
  const d = await read(0, 12);
  return num(d, 0, 4) === 0x1a45dfa3 ? mkv(read, exact, size, options) : mp4(read, exact, size, options);
}
