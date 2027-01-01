// The engine way: reads the file by ranges, copies the picture untouched, copies the sound or decodes it and writes it
// as AAC stereo, and feeds fragmented MP4 to the video element. Nothing leaves the browser.
import {
  ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, canEncodeAudio, EncodedAudioPacketSource, EncodedPacketSink,
  EncodedVideoPacketSource, Input, Logging, Mp4InputFormat, Mp4OutputFormat, NullTarget, Output, CustomSource, BufferSource, BufferTarget, MkvOutputFormat,
} from "../vendor/mediabunny.min.mjs";
import { createHeld } from "./held.js";
import { dolbyVision } from "./header.js";
import { READER } from "./reader.js";
import { createLimiter, decimate, layoutName, stereo } from "./mix.js";
import { bufferLimit, hasRoom, isAudible, LIMITS, mimeOf, outRate, refusal, soundWay, videoTag, writtenWord } from "./rules.js";
import { createSink, Fault } from "./sink.js";

// The library's warnings can name the address it reads.
Logging.level = 0;

// Every worker is a file of this site: the page's policy allows no worker made on the spot.
const vendor = (file) => new URL(`../vendor/${file}`, import.meta.url).href;
globalThis[Symbol.for("mediabunny:workerUrl")] = vendor("mediabunny.worker.js");
for (const name of ["ac3", "dts", "truehd", "aac-encoder"]) {
  globalThis[Symbol.for(`@mediabunny/${name}:workerUrl`)] = vendor(`mediabunny-${name}.worker.js`);
}

/** Which extension decodes a format the browser does not. */
const DECODERS = { ac3: ["ac3", "registerAc3Decoder"], eac3: ["ac3", "registerAc3Decoder"], dts: ["dts", "registerDtsDecoder"], truehd: ["truehd", "registerTrueHdDecoder"] };
const BITRATE = 192_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function registerFrom(name, register) {
  const module = await import(vendor(`mediabunny-${name}.min.mjs`));
  module[register]();
}

/** Every channel of one decoded sample, looked at for anything that is not silence. */
function loudSample(sample) {
  for (let plane = 0; plane < sample.numberOfChannels; plane++) {
    const samples = new Float32Array(sample.numberOfFrames);
    sample.copyTo(samples, { planeIndex: plane, format: "f32-planar" });
    if (isAudible(samples)) return true;
  }
  return false;
}

const planesOf = (sample) => Array.from({ length: sample.numberOfChannels }, (_v, planeIndex) => {
  const samples = new Float32Array(sample.numberOfFrames);
  sample.copyTo(samples, { planeIndex, format: "f32-planar" });
  return samples;
});

/** The decoded sample as two channels at [rate]. The library's own mixing holds seconds of sound back. */
function mixed(sample, layout, rate, limit) {
  let planes = stereo(planesOf(sample), layout);
  const factor = sample.sampleRate / rate;
  const whole = Number.isInteger(factor) && factor > 1;
  if (whole) planes = planes.map((plane) => decimate(plane, factor));
  const [left, right] = limit(planes.map((plane) => Float32Array.from(plane)));
  const data = new Float32Array(left.length * 2);
  data.set(left, 0);
  data.set(right, left.length);
  return new AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: whole ? rate : sample.sampleRate, timestamp: sample.timestamp });
}

function notSync(moof) {
  const v = new DataView(moof.buffer, moof.byteOffset, moof.byteLength), NO = 0x01010000;
  const kids = (from, to) => { const out = []; for (let p = from; p + 8 <= to;) { const n = v.getUint32(p); out.push([String.fromCharCode(...moof.subarray(p + 4, p + 8)), p, p + n]); p += n; } return out; };
  for (const [t, a, b] of kids(8, moof.length)) {
    if (t !== "traf") continue;
    let head = null;
    for (const [u, c] of kids(a + 8, b)) {
      if (u === "tfhd") head = c;
      if (u !== "trun" || head === null || v.getUint32(head + 12) !== 1) continue;
      const f = v.getUint32(c + 8) & 0xffffff;
      let q = c + 16 + (f & 1 ? 4 : 0);
      if (f & 4) { v.setUint32(q, NO); return "first"; }
      if (f & 0x400) { q += (f & 0x100 ? 4 : 0) + (f & 0x200 ? 4 : 0); v.setUint32(q, NO); return "sample"; }
      const h = v.getUint32(head + 8) & 0xffffff;
      v.setUint32(head + 16 + (h & 1 ? 8 : 0) + (h & 2 ? 4 : 0) + (h & 8 ? 4 : 0) + (h & 0x10 ? 4 : 0), NO);
      return "default";
    }
  }
  return "none";
}

/** Reads the header: what the file holds. Used to choose the way and, on the engine way, to play it. */
export async function openFile(reader) {
  const size = await reader.size();
  const input = new Input({
    formats: ALL_FORMATS,
    // The reader keeps its own cache, so that what is held is known.
    source: new CustomSource({ getSize: () => size, read: (from, to) => reader.read(from, to), maxCacheSize: 0, handleUnhandledError: () => {} }),
  });
  try {
    const dolby = await dolbyVision((from, to) => reader.read(from, to), size);
    const format = await input.getFormat();
    const picture = await input.getPrimaryVideoTrack();
    if (!picture) throw new Fault("picture_format");
    const audio = await input.getPrimaryAudioTrack();
    const videoCodec = await picture.getCodec();
    const audioCodec = audio ? await audio.getCodec() : null;
    const cause = refusal({ dolby, videoCodec, hasAudio: Boolean(audio), audioCodec });
    if (cause) throw new Fault(cause);
    const [videoString, videoConfig, audioString, audioConfig] = await Promise.all([
      picture.getCodecParameterString(), picture.getDecoderConfig(),
      audio ? audio.getCodecParameterString() : null, audio ? audio.getDecoderConfig() : null,
    ]);
    if (!videoString || !videoConfig) throw new Fault("picture_format");
    return {
      input, picture, audio, videoCodec, videoString, videoConfig, codec: audioCodec, audioString, audioConfig,
      hasAudio: Boolean(audio), isMp4: format instanceof Mp4InputFormat,
      sampleRate: audio ? await audio.getSampleRate() : 48_000,
      channels: audio ? await audio.getNumberOfChannels() : 0,
      duration: await input.computeDuration(),
    };
  } catch (error) {
    input.dispose();
    throw error instanceof Fault ? error : new Fault("bad_file");
  }
}

/**
 * Plays [tracks] (see openFile) into [video]. [managed] takes the managed media source even where the plain one exists.
 * [onFail] is told once, with a fixed word; [onSound] once, when the sound is known to be there (or not at all).
 */
export function createEnginePlayer(video, tracks, reader, { managed = false, onFail = () => {}, onReady = () => {}, onSound = () => {} } = {}) {
  const Plain = window.MediaSource;
  const Managed = window.ManagedMediaSource;
  const Kind = managed || !Plain ? Managed : Plain;
  const state = {
    source: Kind === Managed && Managed ? "managed" : "mse",
    sound: "none", encoder: "none", fail: "none", stalls: 0, loud: false, complete: false, told: false,
  };
  const held = createHeld(() => reader.heldBytes());
  const limit = createLimiter();
  let mediaSource = null;
  let sink = null;
  let output = null;
  let stopped = false;
  let generation = 0;
  let pumping = Promise.resolve();
  let streaming = true;
  let way = null;
  let layout = null;
  /** How far the sound has been written, for the check of copied sound. */
  let soundAt = 0;

  const fail = (word) => {
    if (stopped || state.fail !== "none") return;
    state.fail = word;
    onFail(word);
  };
  const failFrom = (error) => fail(error instanceof Fault ? error.word : "bad_file");
  const tellSound = () => {
    const written = writtenWord(state.loud, state.complete);
    if (!state.told && !stopped && written !== "unchecked") {
      state.told = true;
      onSound(written);
    }
  };

  const ahead = () => {
    const now = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= now + 0.5 && video.buffered.end(i) >= now) return video.buffered.end(i) - now;
    }
    return 0;
  };
  const covered = (time) => {
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) - 0.1 <= time && video.buffered.end(i) - 0.2 >= time) return true;
    }
    return false;
  };

  // T2c: every sound track, kept as packets; sound in a source buffer of its own.
  const opt = globalThis.T2C ?? {};
  let asink = null, asinkMime = "", want = 0, sounds2 = [], kept = [], switching = 0;
  const facts = { cuts: {}, switches: [], decodes: 0, decodeMs: 0 };
  globalThis.t2c = {
    switchAudio(k) { want = k; switching = performance.now(); facts.switches.push({ to: k, at: switching }); },
    facts: () => ({ ...facts, switches: facts.switches.map((x) => ({ ...x, at: undefined })), kept: kept.map((list) => ({ n: list.length, bytes: list.reduce((n, p) => n + p.data.byteLength, 0), secs: list.length ? +(list.at(-1).timestamp - list[0].timestamp).toFixed(1) : 0 })), video: held.bufferedBytes() }),
  };
  const videoMime = () => mimeOf(videoTag(tracks.videoString));

  async function prepareSounds() {
    for (const track of await tracks.input.getAudioTracks()) {
      const codec = await track.getCodec();
      const found = soundWay((mime) => Kind.isTypeSupported(mime), tracks.videoString, codec);
      const config = await track.getDecoderConfig();
      const rate = await track.getSampleRate();
      const one = { track, codec, config, rate, way: found.way, mime: `audio/mp4; codecs="${found.mime.split(", ")[1].replace('"', "")}"` };
      if (found.way === "converted") {
        if (!(await track.canDecode())) { await registerFrom(...DECODERS[codec]); if (!(await track.canDecode())) throw new Fault("sound_format"); }
        if (!(await canEncodeAudio("aac", { numberOfChannels: 2, sampleRate: outRate(rate), bitrate: BITRATE }))) await registerFrom("aac-encoder", "registerAacEncoder");
        one.layout = layoutName(codec, await track.getNumberOfChannels(), (await new EncodedPacketSink(track).getFirstPacket())?.data);
      }
      sounds2.push(one);
    }
  }

  /** The kept packets of one chunk, decoded from a file made in memory; one packet before them warms the decoder. */
  async function decode(one, before, chunk, out, limiter) {
    const t0 = performance.now();
    const target = new BufferTarget();
    const file = new Output({ format: new MkvOutputFormat(), target });
    const source = new EncodedAudioPacketSource(one.codec);
    file.addAudioTrack(source);
    await file.start();
    let first = true;
    for (const packet of before ? [before, ...chunk] : chunk) { await source.add(packet, first ? { decoderConfig: one.config } : undefined); first = false; }
    await file.finalize();
    const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(target.buffer) });
    let frames = 0;
    for await (const sample of new AudioSampleSink(await input.getPrimaryAudioTrack()).samples()) {
      if (sample.timestamp < chunk[0].timestamp - 0.005) { sample.close(); continue; }
      sample.setTimestamp(chunk[0].timestamp + frames / sample.sampleRate);
      frames += sample.numberOfFrames;
      const two = mixed(sample, one.layout, outRate(one.rate), limiter);
      sample.close();
      await out.add(two);
      two.close();
    }
    input.dispose();
    facts.decodes += 1;
    facts.decodeMs += performance.now() - t0;
  }

  async function pumpSplit(from, mine) {
    const stale = () => stopped || mine !== generation || state.fail !== "none";
    const frag = opt.frag ?? 0.25;
    const falseStarts = new Set();
    const writers = [];
    const make = (parts, min, video_) => {
      let ftyp = null, moof = null, at = 0;
      const out = new Output({
        format: new Mp4OutputFormat({
          fastStart: "fragmented", minimumFragmentDuration: min,
          onFtyp: (data) => { ftyp = data.slice(); },
          onMoov: (data) => parts.push({ start: null, data: [ftyp, data.slice()] }),
          onMoof: (data, _p, timestamp) => {
            moof = data.slice(); at = timestamp;
            if (video_ && [...falseStarts].some((ms) => ms / 1000 >= timestamp - 0.002 && ms / 1000 < timestamp + 0.1)) { const how = notSync(moof); facts.cuts[how] = (facts.cuts[how] ?? 0) + 1; }
          },
          onMdat: (data) => parts.push({ start: at, data: [moof, data.slice()] }),
        }),
        target: new NullTarget(),
      });
      writers.push(out);
      return out;
    };
    const vparts = [], aparts = [];
    const videoSink = new EncodedPacketSink(tracks.picture);
    const startKey = from > 0 ? await videoSink.getKeyPacket(opt.keys ? (opt.keys.filter((k) => k <= from + 0.001).at(-1) ?? 0) + 0.001 : from, { verifyKeyPackets: true }) : null;
    const first = startKey ?? (await videoSink.getFirstPacket({ verifyKeyPackets: true }));
    const vout = make(vparts, frag * 0.9, true);
    const videoOut = new EncodedVideoPacketSource(tracks.videoCodec);
    vout.addVideoTrack(videoOut);
    await vout.start();
    const iters = [], nexts = [];
    kept = [];
    for (const one of sounds2) {
      const sink2 = new EncodedPacketSink(one.track);
      const start = (await sink2.getPacket(first.timestamp + (opt.snd ?? 0))) ?? (await sink2.getFirstPacket());
      iters.push(sink2.packets(start ?? undefined));
      nexts.push(await iters.at(-1).next());
      kept.push([]);
    }
    const pictures = videoSink.packets(first);
    let picture = await pictures.next();
    let sel = -1, aout = null, asource = null, cursor = 0, pending = [], warm = null, fed = false, limiter = null;
    let cutAt = first.timestamp, maxTs = -Infinity, firstPicture = true;

    const flush = async () => {
      while (vparts.length > 0 && !stale()) {
        const part = vparts.shift();
        if (part.start !== null) held.appended(part.start, part.data[0].byteLength + part.data[1].byteLength);
        for (const box of part.data) await sink.append(box);
        if (video.currentTime === 0 && video.buffered.length > 0 && video.buffered.start(0) > 0 && video.buffered.start(0) < 1) video.currentTime = video.buffered.start(0);
      }
      while (aparts.length > 0 && !stale()) {
        const part = aparts.shift();
        for (const box of part.data) await asink.append(box);
        // The first film of the new sound has been handed to the browser.
        const last = facts.switches.at(-1);
        if (part.start !== null && last && last.to === sel && last.handedMs === undefined) last.handedMs = Math.round(performance.now() - switching);
      }
    };

    async function change() {
      const k = want, one = sounds2[k], t = video.currentTime;
      const old = aout;
      const switched = old !== null;
      aparts.length = 0;
      if (old) await old.cancel().catch(() => {});
      if (switched && !opt.overlay) await asink.remove(Math.max(0, t - (opt.back ?? 0.1)), Infinity);
      if (asinkMime !== one.mime) { await asink.changeType(one.mime); asinkMime = one.mime; }
      sel = k;
      aout = make(aparts, 0.2, false);
      if (one.way === "copy") asource = new EncodedAudioPacketSource(one.codec);
      else asource = new AudioSampleSource({ codec: "aac", bitrate: BITRATE, onEncodedPacket: () => {} });
      aout.addAudioTrack(asource);
      await aout.start();
      const list = kept[k];
      const at = switched ? list.findIndex((p) => p.timestamp + p.duration > t - 0.2) : 0;
      cursor = at < 0 ? list.length : at;
      warm = cursor > 0 ? list[cursor - 1] : null;
      pending = []; fed = false; limiter = createLimiter();
      if (switched) Object.assign(facts.switches.at(-1) ?? {}, { removedMs: Math.round(performance.now() - switching), backlogSecs: list.length > cursor ? +(list.at(-1).timestamp - list[cursor].timestamp).toFixed(1) : 0, place: +t.toFixed(2) });
    }

    async function feed(packet) {
      const one = sounds2[sel];
      if (one.way === "copy") { await asource.add(packet, fed ? undefined : { decoderConfig: one.config }); fed = true; return; }
      pending.push(packet);
      if (pending.at(-1).timestamp - pending[0].timestamp >= 0.22) {
        await decode(one, warm, pending, asource, limiter);
        warm = pending.at(-1); pending = [];
        state.loud = true;
      }
    }

    try {
      while (!stale()) {
        held.mark();
        if (want !== sel) await change();
        if (cursor < kept[sel].length) {
          await feed(kept[sel][cursor++]);
          if (aparts.length > 0) await flush();
          continue;
        }
        if (picture.done && nexts.every((n) => n.done)) break;
        const bufferLimitBytes = bufferLimit((READER.blocks + 1) * READER.blockBytes, held.largestPiece());
        if (!hasRoom({ aheadBytes: held.aheadBytes(video.currentTime), bufferedBytes: held.bufferedBytes(), aheadSeconds: ahead(), streaming, bufferLimitBytes })) {
          await trim(bufferLimitBytes);
          await sleep(100);
          continue;
        }
        let k = -1, best = picture.done ? Infinity : picture.value.timestamp;
        nexts.forEach((n, i) => { if (!n.done && n.value.timestamp <= best) { best = n.value.timestamp; k = i; } });
        if (k >= 0) {
          kept[k].push(nexts[k].value);
          nexts[k] = await iters[k].next();
        } else {
          let packet = picture.value;
          const ts = packet.timestamp;
          if (packet.type === "key") cutAt = ts;
          else if (frag && ts - cutAt >= frag && ts > maxTs) { packet = packet.clone({ type: "key" }); falseStarts.add(Math.round(ts * 1000)); cutAt = ts; }
          maxTs = Math.max(maxTs, ts);
          held.fed(packet.data.byteLength);
          await videoOut.add(packet, firstPicture ? { decoderConfig: tracks.videoConfig } : undefined);
          firstPicture = false;
          picture = await pictures.next();
          // Packets far behind the place are let go.
          kept.forEach((list, i) => { while (list.length && list[0].timestamp < video.currentTime - 12) { list.shift(); if (i === sel && cursor > 0) cursor -= 1; } });
        }
        if (vparts.length > 0 || aparts.length > 0) { await flush(); await trim(bufferLimitBytes); }
      }
      if (!stale()) { await vout.finalize(); await aout.finalize(); await flush(); if (!stale()) await sink.end(); }
    } finally {
      pictures.return?.().catch?.(() => {});
      for (const i of iters) i.return?.().catch?.(() => {});
      for (const w of writers) if (w.state !== "finalized") await w.cancel().catch(() => {});
    }
  }

  /** Removes the film well behind the playing position. */
  async function trim(bufferLimitBytes = LIMITS.bufferBytes) {
    const behind = held.bufferedBytes() < bufferLimitBytes ? LIMITS.behindSeconds : LIMITS.behindFullSeconds;
    const end = held.removableBefore(video.currentTime - behind);
    if (end === null || end <= 0) return;
    await sink.remove(0, end);
    if (asink) await asink.remove(0, end);
    held.removedBefore(end);
  }

  /** The browser's buffer is full: everything behind the playing position goes. */
  async function makeRoom(remove) {
    const end = held.removableBefore(video.currentTime - 1);
    if (end === null || end <= 0) return;
    await remove(0, end);
    held.removedBefore(end);
  }

  const choose = () => {
    const found = soundWay((mime) => Kind.isTypeSupported(mime), tracks.videoString, tracks.codec);
    if (!found) throw new Fault("picture_format");
    return found;
  };

  async function decoderFor() {
    if (await tracks.audio.canDecode()) return true;
    const found = DECODERS[tracks.codec];
    if (!found) return false;
    await registerFrom(...found);
    return tracks.audio.canDecode();
  }

  async function prepareConversion() {
    if (!(await decoderFor())) throw new Fault("sound_format");
    const wanted = { numberOfChannels: 2, sampleRate: outRate(tracks.sampleRate), bitrate: BITRATE };
    if (state.encoder === "none") {
      if (await canEncodeAudio("aac", wanted)) state.encoder = "browser";
      else {
        await registerFrom("aac-encoder", "registerAacEncoder");
        state.encoder = "package";
      }
    }
  }

  /**
   * Copied sound is not decoded on its way; it is decoded here beside it, never further than what was written, until
   * something loud turns up. A silent opening of any length is followed to its end.
   */
  async function checkCopied() {
    try {
      if (!(await decoderFor())) return;
      for await (const sample of new AudioSampleSink(tracks.audio).samples(await tracks.audio.getFirstTimestamp())) {
        const at = sample.timestamp;
        state.loud ||= planesOf(sample).some(isAudible);
        sample.close();
        while (!state.loud && !stopped && at > soundAt) await sleep(250);
        if (state.loud || stopped) break;
      }
      state.complete = !stopped;
      tellSound();
    } catch {
      // What could not be decoded stays unchecked.
    }
  }

  /** Writes the film from the keyframe at or before [from] until the end, or until another position is asked for. */
  async function pump(from, mine) {
    const stale = () => stopped || mine !== generation || state.fail !== "none";
    const parts = [];
    let ftyp = null;
    let moof = null;
    let at = 0;
    const frag = opt.frag ?? 0;
    const falseStarts = new Set();
    let cutAt = null, maxTs = -Infinity;
    const writer = new Output({
      format: new Mp4OutputFormat({
        fastStart: "fragmented", ...(frag ? { minimumFragmentDuration: frag * 0.9 } : {}),
        onFtyp: (data) => { ftyp = data.slice(); },
        onMoov: (data) => parts.push({ start: null, data: [ftyp, data.slice()] }),
        onMoof: (data, _position, timestamp) => { moof = data.slice(); at = timestamp; if ([...falseStarts].some((ms) => ms / 1000 >= timestamp - 0.002 && ms / 1000 < timestamp + 0.1)) { const how = notSync(moof); facts.cuts[how] = (facts.cuts[how] ?? 0) + 1; } },
        // The two boxes are appended one after the other, so no joined copy is made.
        onMdat: (data) => parts.push({ start: at, data: [moof, data.slice()] }),
      }),
      target: new NullTarget(),
    });
    output = writer;

    const flush = async () => {
      while (parts.length > 0 && !stale()) {
        const part = parts.shift();
        if (part.start !== null) held.appended(part.start, part.data[0].byteLength + part.data[1].byteLength);
        for (const box of part.data) await sink.append(box);
        // A film may start a moment after zero; the player would wait for that moment for ever.
        if (video.currentTime === 0 && video.buffered.length > 0 && video.buffered.start(0) > 0 && video.buffered.start(0) < 1) {
          video.currentTime = video.buffered.start(0);
        }
      }
    };

    const videoSink = new EncodedPacketSink(tracks.picture);
    const startKey = from > 0 ? await videoSink.getKeyPacket(opt.keys ? (opt.keys.filter((k) => k <= from + 0.001).at(-1) ?? 0) + 0.001 : from, { verifyKeyPackets: true }) : null;
    const first = startKey ?? (await videoSink.getFirstPacket({ verifyKeyPackets: true }));
    if (!first) throw new Fault("bad_file");

    const videoOut = new EncodedVideoPacketSource(tracks.videoCodec);
    writer.addVideoTrack(videoOut);
    let audioOut = null;
    let sounds = null;
    if (way.way === "copy") {
      audioOut = new EncodedAudioPacketSource(tracks.codec);
      const audioSink = new EncodedPacketSink(tracks.audio);
      const start = (await audioSink.getPacket(first.timestamp + (opt.snd ?? 0))) ?? (await audioSink.getFirstPacket());
      sounds = audioSink.packets(start ?? undefined);
    } else if (way.way === "converted") {
      const rate = outRate(tracks.sampleRate);
      const factor = tracks.sampleRate / rate;
      audioOut = new AudioSampleSource({
        codec: "aac",
        bitrate: BITRATE,
        // Only a rate the encoder does not take is resampled, at the price of the library's five seconds.
        ...(Number.isInteger(factor) ? {} : { transform: { sampleRate: rate } }),
        onEncodedPacket: (packet) => held.fed(packet.data.byteLength),
      });
      sounds = new AudioSampleSink(tracks.audio).samples(first.timestamp + (opt.snd ?? 0));
    }
    if (audioOut) writer.addAudioTrack(audioOut);
    const pictures = videoSink.packets(first);
    try {
      await writer.start();
      let picture = await pictures.next();
      let sound = sounds ? await sounds.next() : { done: true };
      let firstSound = true;
      let firstPicture = true;
      while (!stale() && (!picture.done || !sound.done)) {
        held.mark();
        if (held.waitingBytes() > LIMITS.pieceBytes) throw new Fault("too_heavy");
        // The browser may throw film away by itself; what is gone under the playing position is written again.
        if (!opt.split && video.readyState < 3 && !video.seeking && held.lastStart() > video.currentTime + 1 && !covered(video.currentTime)) {
          restart(video.currentTime);
          break;
        }
        // The file cache at its fullest: its blocks and the one being loaded.
        const bufferLimitBytes = bufferLimit((READER.blocks + 1) * READER.blockBytes, held.largestPiece());
        if (!hasRoom({ aheadBytes: held.aheadBytes(video.currentTime), bufferedBytes: held.bufferedBytes(), aheadSeconds: ahead(), streaming, bufferLimitBytes })) {
          await trim(bufferLimitBytes);
          await sleep(200);
          continue;
        }
        const soundNext = !sound.done && (picture.done || sound.value.timestamp <= picture.value.timestamp);
        if (soundNext) {
          soundAt = Math.max(soundAt, sound.value.timestamp);
          if (way.way === "copy") {
            held.fed(sound.value.data.byteLength);
            await audioOut.add(sound.value, firstSound ? { decoderConfig: tracks.audioConfig } : undefined);
          } else {
            const two = mixed(sound.value, layout, outRate(tracks.sampleRate), limit);
            sound.value.close();
            state.loud ||= planesOf(two).some(isAudible);
            tellSound();
            await audioOut.add(two);
            two.close();
          }
          firstSound = false;
          sound = await sounds.next();
        } else {
          held.fed(picture.value.data.byteLength);
          let packet = picture.value;
          const ts = packet.timestamp;
          if (packet.type === "key" || cutAt === null) cutAt = ts;
          else if (frag && ts - cutAt >= frag && ts > maxTs) { packet = packet.clone({ type: "key" }); falseStarts.add(Math.round(ts * 1000)); cutAt = ts; }
          maxTs = Math.max(maxTs, ts);
          await videoOut.add(packet, firstPicture ? { decoderConfig: tracks.videoConfig } : undefined);
          firstPicture = false;
          picture = await pictures.next();
        }
        if (parts.length > 0) {
          await flush();
          await trim(bufferLimitBytes);
        }
      }
      if (!stale()) {
        await writer.finalize();
        await flush();
        if (!stale()) {
          await sink.end();
          if (way.way === "converted" && from === 0) { state.complete = true; tellSound(); }
        }
      }
    } finally {
      pictures.return?.().catch?.(() => {});
      sounds?.return?.().catch?.(() => {});
      if (writer.state !== "finalized") await writer.cancel().catch(() => {});
    }
  }

  /** Starts writing at [time]; late work of the position before is thrown away. */
  function restart(time) {
    const mine = ++generation;
    if (opt.abort) reader.cancel();
    pumping = pumping.then(async () => {
      if (stopped || mine !== generation) return;
      await sink.reset();
      if (asink) await asink.reset();
      held.clear();
      await (opt.split ? pumpSplit : pump)(time, mine);
    }).catch((error) => { if (!stopped && mine === generation) failFrom(error); });
  }

  const onSeeking = () => { if (sink && !covered(video.currentTime)) restart(video.currentTime); };
  let waitingSince = null;
  const onWaiting = () => { if (!video.seeking && video.currentTime > 0) waitingSince ??= performance.now(); };
  const onResumed = () => {
    if (waitingSince !== null && performance.now() - waitingSince > 1000) state.stalls += 1;
    waitingSince = null;
  };
  const onSeekStarted = () => { waitingSince = null; };

  async function start() {
    way = choose();
    state.sound = way.way;
    if (way.way === "converted") {
      await prepareConversion();
      const first = await new EncodedPacketSink(tracks.audio).getFirstPacket();
      layout = layoutName(tracks.codec, tracks.channels, first?.data);
    }
    if (mediaSource.readyState !== "open") await new Promise((done) => mediaSource.addEventListener("sourceopen", done, { once: true }));
    if (stopped) return;
    if (opt.split) await prepareSounds();
    mediaSource.duration = tracks.duration;
    sink = createSink(mediaSource, way.mime, makeRoom);
    sink.open(opt.split ? videoMime() : way.mime);
    if (opt.split) { asinkMime = sounds2[0].mime; asink = createSink(mediaSource, asinkMime, makeRoom); asink.open(asinkMime); }
    onReady({ sound: way.way, duration: tracks.duration });
    if (way.way === "copy" && !opt.split) checkCopied();
    const mine = ++generation;
    await (opt.split ? pumpSplit : pump)(0, mine).catch((e) => { if (mine === generation) throw e; });
  }

  let objectUrl = "";
  if (!Kind) {
    queueMicrotask(() => fail("browser_unsupported"));
  } else {
    mediaSource = new Kind();
    if (state.source === "managed") {
      // The managed source is only given to a player that will not hand the film to another screen.
      video.disableRemotePlayback = true;
      mediaSource.addEventListener("startstreaming", () => { streaming = true; });
      mediaSource.addEventListener("endstreaming", () => { streaming = false; });
    }
    objectUrl = URL.createObjectURL(mediaSource);
    video.src = objectUrl;
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeking", onSeekStarted);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onResumed);
    pumping = start().catch((error) => { if (!stopped) failFrom(error); });
  }

  return {
    stats: () => ({
      sound: state.sound, encoder: state.encoder, source: state.source, written: writtenWord(state.loud, state.complete),
      heldBytes: held.total(), heldPeak: held.peak(), stalls: state.stalls,
    }),
    /** Stops everything and lets go of the file, the writer and the buffer. */
    async stop() {
      stopped = true;
      generation += 1;
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("seeking", onSeekStarted);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("playing", onResumed);
      sink?.close();
      asink?.close();
      // The reader is closed by the caller first, so a waiting read ends and the pump can finish.
      // A source that was never opened would never answer: do not wait for it.
      await Promise.race([pumping.catch(() => {}), sleep(3000)]);
      await output?.cancel().catch(() => {});
      tracks.input.dispose();
      held.clear();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      video.removeAttribute("src");
      video.load();
    },
  };
}
