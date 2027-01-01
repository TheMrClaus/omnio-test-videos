// The only code that asks the video host for bytes: by ranges, in blocks, with a small cache that is counted as it
// is. A link that ended is replaced, a lost network is waited out, and close() leaves no request running.
// The address stays in this module's memory: no error or event here holds it.
import { answerOf } from "./rules.js";
import { Fault } from "./sink.js";

const BLOCK = 4 * 1024 * 1024;
/** The one limit on a silent start: after this long with no new data, a video without its picture is given up. */
export const FIRST_DATA_MS = 15_000;

export const READER = {
  blockBytes: BLOCK,
  blocks: 3,
  /** A request that brings nothing for this long is given up and asked again. */
  silentMs: 4000,
  /** Longest wait between two tries: a film goes on soon after the network is back. */
  retryMs: 2000,
  /** Failed tries before the first byte ever came: the address cannot be read at all. */
  firstTries: 4,
  /** A network that stays lost this long may be an ended link that hides its answer: a new one is asked for. */
  renewAfterMs: 30_000,
  giveUpMs: 10 * 60_000,
  /** Tries that bring nothing for this long are told to the page, once. */
  dryMs: 60_000,
  quietMs: FIRST_DATA_MS,
};

/**
 * [source].link(why) resolves to an address; [why] is "start" or "ended". [notify] gets "waiting", "resumed", "link", "dry", "fed", "quiet".
 */
export function createReader(source, { notify = () => {}, fetchFn = (...a) => fetch(...a), limits = {} } = {}) {
  const T = globalThis.T2C ?? {};
  const set = { ...READER, ...limits, ...(T.block ? { blockBytes: T.block, blocks: Math.ceil((3 * BLOCK) / T.block) } : {}) };
  let cuts = new AbortController(), last = -2;
  const cache = new Map();
  const loading = new Map();
  const abort = new AbortController();
  let address = null;
  let asking = null;
  let size = null;
  /** The length of the file at one address, asked or being asked, for a host that hides it from ranged answers. */
  let length = null;
  let got = false;
  let waiting = false;
  /** Since when tries have brought nothing, and whether the page was told. */
  let drySince = null;
  let dry = false;
  /** Since when bytes have been waited for and none came; null while nothing is being loaded. */
  let quietSince = null;
  let asked = 0;
  let running = 0;
  let loadingBytes = 0;

  const closed = () => abort.signal.aborted;
  const pause = (ms) => new Promise((done) => {
    const finish = () => { clearTimeout(timer); abort.signal.removeEventListener("abort", finish); done(); };
    const timer = setTimeout(finish, ms);
    abort.signal.addEventListener("abort", finish);
  });

  /** One new address for all requests that found the old one dead. */
  function renew(dead) {
    if (dead !== address) return asking ?? Promise.resolve();
    asking ??= (async () => {
      asked += 1;
      const next = await source.link(dead === null ? "start" : "ended");
      if (closed()) return;
      address = next;
      if (dead !== null) notify("link");
    })().finally(() => { asking = null; });
    return asking;
  }

  /** A request without a range, given up as soon as its headers are here. No caller's timer ends it, only close(). */
  async function measure(url) {
    const request = new AbortController();
    const stop = () => request.abort();
    abort.signal.addEventListener("abort", stop);
    const timer = setTimeout(stop, set.silentMs);
    running += 1;
    try {
      const res = await fetchFn(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: request.signal });
      if (res.status !== 200) return { answer: answerOf(res.status) === "ended" ? "ended" : "retry" };
      const total = Number(res.headers.get("content-length"));
      return Number.isSafeInteger(total) && total > 0 ? { answer: "data", total } : { answer: "retry" };
    } catch {
      return { answer: "retry" };
    } finally {
      running -= 1;
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", stop);
      request.abort();
    }
  }

  /** One request per address for all who wait for it; a failed one is asked again. */
  function lengthOf(url) {
    // After close() nothing is asked and no address is kept.
    if (closed()) return Promise.resolve({ answer: "retry" });
    if (length?.url !== url) {
      const result = measure(url).then((found) => {
        if (found.answer !== "data" && length?.result === result) length = null;
        return found;
      });
      length = { url, result };
    }
    return length.result;
  }

  /** Fills [out] from [done] on with one request; returns how far it got and what the host said. */
  async function ask(url, start, out, done) {
    const request = new AbortController();
    const stop = () => request.abort();
    abort.signal.addEventListener("abort", stop);
    cuts.signal.addEventListener("abort", stop);
    let timer = setTimeout(stop, set.silentMs);
    running += 1;
    try {
      const res = await fetchFn(url, {
        headers: { Range: `bytes=${start + done}-${start + out.length - 1}` },
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: request.signal,
      });
      const answer = answerOf(res.status);
      if (answer !== "data") return { done, answer };
      let total = Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1]);
      if (!Number.isSafeInteger(total)) {
        // The host hides the header. The wait for the other answer is not this request's silence.
        clearTimeout(timer);
        const found = await lengthOf(url);
        if (found.answer !== "data") return { done, answer: found.answer };
        total = found.total;
        timer = setTimeout(stop, set.silentMs);
      }
      if (size === null && Number.isSafeInteger(total) && total > 0) size = total;
      // A new link must lead to the same file.
      else if (Number.isSafeInteger(total) && total !== size) return { done, answer: "changed" };
      const reader = res.body.getReader();
      while (done < out.length) {
        const chunk = await reader.read();
        if (chunk.done) break;
        clearTimeout(timer);
        timer = setTimeout(stop, set.silentMs);
        const part = chunk.value.subarray(0, out.length - done);
        out.set(part, done);
        done += part.length;
        got = true;
        drySince = null;
        quietSince = Date.now();
        if (dry) { dry = false; notify("fed"); }
      }
      return { done, answer: "data" };
    } catch {
      return { done, answer: "retry" };
    } finally {
      running -= 1;
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", stop);
      request.abort();
    }
  }

  async function load(start, length) {
    const cut = cuts.signal;
    const out = new Uint8Array(length);
    let done = 0;
    let tries = 0;
    let renewed = false;
    let failingSince = null;
    while (done < length) {
      if (closed()) throw new Fault("stopped");
      let url = address;
      let answer = "retry";
      const before = done;
      if (cut.aborted) throw new Fault("stopped");
      quietSince ??= Date.now();
      try {
        if (url === null) await renew(null);
        url = address;
        ({ done, answer } = await ask(url, start, out, done));
        if (done > before) { tries = 0; failingSince = null; }
      } catch {
        // The source could not give a link just now.
      }
      if (closed() || cut.aborted) throw new Fault("stopped");
      // The size of the file is only known from the first answer, so a short file ends the block there.
      const end = size === null ? length : Math.min(length, size - start);
      if (done >= end) {
        quietSince = null;
        if (waiting) { waiting = false; notify("resumed"); }
        return out.subarray(0, end);
      }
      if (done === before) {
        drySince ??= Date.now();
        if (!dry && Date.now() - drySince >= set.dryMs) { dry = true; notify("dry"); }
        if (quietSince !== null && Date.now() - quietSince >= set.quietMs) notify("quiet");
      }
      if (answer === "data") continue;
      if (answer === "no_ranges") throw new Fault("no_ranges");
      if (answer === "changed") throw new Fault("file_changed");
      if (answer === "ended") {
        if (renewed) throw new Fault("link_ended");
        renewed = true;
        await renew(url).catch(() => { renewed = false; });
        if (address !== url) continue;
      }
      failingSince ??= Date.now();
      tries += 1;
      if (!got && tries >= set.firstTries) throw new Fault("not_readable");
      if (Date.now() - failingSince > set.giveUpMs) throw new Fault("network");
      if (!waiting && tries > 1) { waiting = true; notify("waiting"); }
      if (!renewed && Date.now() - failingSince > set.renewAfterMs) {
        renewed = true;
        await renew(url).catch(() => { renewed = false; });
      }
      await pause(Math.min(set.retryMs, 250 * 2 ** tries));
    }
    return out;
  }

  function block(index) {
    const kept = cache.get(index);
    if (kept) {
      // The one used last goes last.
      cache.delete(index);
      cache.set(index, kept);
      return Promise.resolve(kept);
    }
    let pending = loading.get(index);
    if (!pending) {
      const start = index * set.blockBytes;
      const length = size === null ? set.blockBytes : Math.min(set.blockBytes, size - start);
      loadingBytes += length;
      const mine = load(start, length).then((data) => {
        if (!closed()) {
          cache.set(index, data);
          for (const old of cache.keys()) {
            if (cache.size <= set.blocks + (T.ahead ?? 0)) break;
            cache.delete(old);
          }
        }
        return data;
      }).finally(() => { if (loading.get(index) === mine) loading.delete(index); loadingBytes -= length; });
      pending = mine;
      loading.set(index, pending);
    }
    return pending;
  }

  return {
    async size() {
      if (size === null) await block(0);
      return size;
    },
    /** The bytes from [start] up to [end], as a copy of its own. */
    async read(start, end) {
      const out = new Uint8Array(end - start);
      for (let at = start; at < end;) {
        const index = Math.floor(at / set.blockBytes);
        const wanted = block(index);
        // Read-ahead: once two blocks in a row are read, the next ones are asked for before they are wanted.
        if (T.ahead && (index === last + 1 || index === last)) for (let i = 1; i <= T.ahead && (size === null || (index + i) * set.blockBytes < size); i++) block(index + i).catch(() => {});
        last = index;
        const data = await wanted;
        const from = at - index * set.blockBytes;
        const part = data.subarray(from, from + end - at);
        if (part.length === 0) throw new Fault("bad_file");
        out.set(part, at - start);
        at += part.length;
      }
      return out;
    },
    heldBytes: () => [...cache.values()].reduce((sum, data) => sum + data.length, 0) + loadingBytes,
    running: () => running,
    asked: () => asked,
    /** A jump: what is in flight is given up. */
    cancel() { cuts.abort(); cuts = new AbortController(); loading.clear(); },
    close() {
      abort.abort();
      cache.clear();
      address = null;
      length = null;
    },
  };
}
