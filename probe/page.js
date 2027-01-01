// A test page for one phone: plays one short film through the probe engine and writes down what happens.
// Sound A is a low tone (440 Hz), sound B a higher one (660 Hz). Nothing is stored and nothing is sent.
import { createEnginePlayer, openFile } from "./engine/repack.js";
import { createReader } from "./engine/reader.js";
import { openSubs } from "./subs.js";

const FILM = "film/t1-clip.mkv";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const $ = (id) => document.getElementById(id);
const box = $("box"), drawn = $("drawn"), out = $("out");
const started = performance.now();
const notes = [], answers = new Map(), cues = [];
let bytes = null, video = null, player = null, track = null, drawing = false, frames = 0, gap = 0, lastFrame = 0, inFull = false;

const stamp = () => ((performance.now() - started) / 1000).toFixed(1);
const where = () => (video ? `at ${video.currentTime.toFixed(2)} s, ${video.paused ? "paused" : "playing"}, ready ${video.readyState}` : "no video yet");
function render() {
  const has = (v) => (v ? "yes" : "no");
  out.value = [
    "Omnio test page, result",
    navigator.userAgent,
    `page ${innerWidth}x${innerHeight}, screen ${screen.width}x${screen.height}`,
    `MediaSource ${has(window.MediaSource)}, ManagedMediaSource ${has(window.ManagedMediaSource)}, element full screen ${has(box.requestFullscreen || box.webkitRequestFullscreen)}`,
    "", "Answers:", ...[...answers].map(([q, a]) => `  ${q} ${a}`), "", "Measured:", ...notes,
  ].join("\n");
}
function note(text) {
  if (notes.length < 200) notes.push(`${stamp()} ${text}`);
  render();
}
addEventListener("error", (e) => note(`page error: ${e.message}`));
addEventListener("unhandledrejection", (e) => note(`page error: ${e.reason?.message ?? e.reason}`));
document.addEventListener("securitypolicyviolation", (e) => note(`blocked by the page's policy: ${e.violatedDirective}`));

const STEPS = [
  ["play", "1 Play", "Press once and wait ten seconds: the film should start by itself, with a moving picture and a low tone.",
    ["Did it start by itself, with no second press?", "Do you see the picture move?", "Do you hear a low tone?"]],
  ["high", "2 High tone", "Press while it plays: the tone should turn high, and watch whether the picture stands still.",
    ["2: did the tone turn high?", "2: did the picture stop for a moment?"]],
  ["low", "3 Low tone again", "Press to go back: the tone should turn low again.",
    ["3: did the tone turn low again?", "3: did the picture stop for a moment?"]],
  ["subs", "4 Subtitles on the page", "Press and watch five seconds: a line starting with [en] should show on the picture.",
    ["4: do you see the line on the picture?"]],
  ["boxfs", "4b Page full screen", "Press: if the page can fill the screen, look for the line there, then press Close full screen.",
    ["4b: did the picture fill the screen?", "4b: was the line there in full screen?"]],
  ["natA", "5 iPhone full screen, test A", "Press, watch ten seconds for the [en] line, look for a small-window button, then close with the X or Done.",
    ["5: did you see the line in full screen?", "5: was there a small-window button?", "5: did the film go on after closing?"]],
  ["natB", "6 iPhone full screen, test B", "Press, watch ten seconds for the [en] line, then close it again.",
    ["6: did you see the line in full screen?", "6: did the film go on after closing?"]],
  ["pip", "7 Small window", "Press: a small floating picture may appear; swipe home to see it, come back and press again to close it.",
    ["7: did a small window appear?"]],
  ["jump", "8 Jump to the middle", "Press: the picture should jump to the middle of the film and go on.",
    ["8: did the picture jump and go on?", "8: did the tone go on?"]],
];

for (const [id, label, text, asks] of STEPS) {
  const section = document.createElement("section");
  const button = document.createElement("button");
  button.id = id;
  button.textContent = label;
  button.disabled = true;
  const p = document.createElement("p");
  p.textContent = text;
  section.append(button, p);
  for (const [n, question] of asks.entries()) {
    const row = document.createElement("div");
    row.className = "ask";
    const span = document.createElement("span");
    span.textContent = question.replace(/^\w+: (.)/, (_m, first) => first.toUpperCase());
    row.append(span);
    for (const answer of ["yes", "no"]) {
      const b = document.createElement("button");
      b.id = `${id}-${n}-${answer}`;
      b.textContent = answer;
      b.addEventListener("click", () => {
        answers.set(question, answer);
        for (const other of row.querySelectorAll("button")) other.classList.toggle("on", other === b);
        render();
      });
      row.append(b);
    }
    section.append(row);
  }
  $("steps").append(section);
}
const press = (id, fn) => $(id).addEventListener("click", () => {
  note(`press ${$(id).textContent} (${where()})`);
  try { fn(); } catch (e) { note(`error: ${e.name} ${e.message}`); }
});

async function load() {
  $("play").textContent = "Loading the film";
  const res = await fetch(FILM, { cache: "no-store" });
  if (!res.ok) throw new Error(`film ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader(), parts = [];
  for (let got = 0; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) $("play").textContent = `Loading the film ${Math.min(99, Math.round((100 * got) / total))} %`;
  }
  bytes = await new Blob(parts).arrayBuffer();
  $("play").textContent = "1 Play";
  $("play").disabled = false;
  note(`film loaded, ${bytes.byteLength} bytes`);
  // All subtitles of the short film are read at once.
  const read = async (a, b) => new Uint8Array(bytes.slice(a, b));
  const subs = await openSubs(read, read, bytes.byteLength, { lookback: 0, useIndex: false, onCue: (c) => { if (c.track === 0) cues.push(c); } });
  await subs.from(0);
  await subs.upTo(Infinity);
  note(`subtitle lines read: ${cues.length}`);
}

/** The engine reads ranges; they come from the copy in memory. */
function memoryReader() {
  const fetchFn = async (_url, o) => {
    const [, a, b] = /(\d+)-(\d*)/.exec(o.headers.Range);
    const end = b ? Math.min(+b, bytes.byteLength - 1) : bytes.byteLength - 1;
    return new Response(bytes.slice(+a, end + 1), { status: 206, headers: { "content-range": `bytes ${a}-${end}/${bytes.byteLength}` } });
  };
  return createReader({ link: async () => FILM }, { fetchFn });
}

function frame(now) {
  frames += 1;
  if (lastFrame) gap = Math.max(gap, now - lastFrame);
  lastFrame = now;
  video.requestVideoFrameCallback(frame);
}

function draw() {
  const t = video.currentTime;
  const text = drawing ? cues.filter((c) => c.start <= t && c.end > t).map((c) => c.text).join("\n") : "";
  if (drawn.textContent !== text) drawn.textContent = text;
  requestAnimationFrame(draw);
}

async function start() {
  const at = performance.now();
  const since = () => Math.round(performance.now() - at);
  video = document.createElement("video");
  video.playsInline = true;
  video.controls = true;
  video.loop = true;
  $("stage").replaceChildren(video);
  // Asked inside the press, before anything is waited for, so that the phone counts it as his.
  const first = video.play();
  // Setting the film's address ends this first request (AbortError): that is expected.
  first?.catch((e) => { if (e.name !== "AbortError") note(`first play refused: ${e.name}`); });
  video.addEventListener("playing", () => note(`playing ${since()} ms after press 1, muted ${video.muted}, volume ${video.volume}`), { once: true });
  video.addEventListener("error", () => note(`video error ${video.error?.code}: ${video.error?.message}`));
  for (const name of ["pause", "play", "stalled"]) video.addEventListener(name, () => note(`video ${name} (${where()})`));
  for (const name of ["webkitbeginfullscreen", "webkitendfullscreen", "enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged"]) video.addEventListener(name, () => note(`${name}${video.webkitPresentationMode ? ` ${video.webkitPresentationMode}` : ""} (${where()})`));
  // The phone says it left full screen in one of these two ways.
  video.addEventListener("webkitendfullscreen", afterFullscreen);
  video.addEventListener("webkitpresentationmodechanged", () => { if (video.webkitPresentationMode === "inline") afterFullscreen(); });
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(frame);
  requestAnimationFrame(draw);

  track = video.addTextTrack("subtitles", "Test", "en");
  track.mode = "hidden";

  globalThis.T2C = { split: true };
  const reader = memoryReader();
  const tracks = await openFile(reader);
  player = createEnginePlayer(video, tracks, reader, {
    managed: Boolean(window.ManagedMediaSource),
    onFail: (word) => note(`engine failed: ${word}`),
    onReady: (facts) => {
      note(`engine ready ${since()} ms, sound ${facts.sound}, ${window.ManagedMediaSource ? "managed" : "plain"} media source, film ${facts.duration.toFixed(1)} s`);
      video.play().catch((e) => { note(`play after loading refused: ${e.name}`); });
      for (const c of cues) track.addCue(new VTTCue(c.start, c.end, c.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")));
    },
  });
  await sleep(10_000);
  const moved = video.currentTime > 2 && !video.paused;
  note(`ten seconds after press 1: ${moved ? "running by itself" : "NOT running"} (${where()}), frames seen ${frames}`);
  if (!moved) {
    const again = document.createElement("button");
    again.id = "again";
    again.textContent = "1b Start now";
    $("play").after(again);
    press("again", () => { video.play().then(() => note("second press: playing"), (e) => note(`second press refused: ${e.name}`)); });
  }
}

/** Keeps the film well inside its 45 seconds before a test, and playing. */
function readyToTest() {
  if (video.ended || video.currentTime > 28) video.currentTime = 1;
  if (video.paused) video.play().catch((e) => note(`play refused: ${e.name}`));
}

async function switchSound(to) {
  readyToTest();
  await sleep(video.seeking ? 1500 : 0);
  const t0 = performance.now(), before = video.currentTime;
  let waits = 0;
  const wait = () => { waits += 1; };
  video.addEventListener("waiting", wait);
  gap = 0;
  const framesBefore = frames;
  globalThis.t2c.switchAudio(to);
  await sleep(5000);
  video.removeEventListener("waiting", wait);
  const moved = video.currentTime - before - (performance.now() - t0) / 1000;
  const last = globalThis.t2c.facts().switches.at(-1) ?? {};
  note(`sound ${to ? "high" : "low"}: new sound handed over ${last.handedMs ?? "never"} ms, longest wait between frames ${frames > framesBefore ? `${Math.round(gap)} ms` : "not seen"}, waiting ${waits} times, place off by ${moved.toFixed(2)} s`);
}

/** After the phone's full screen: does the film go on by itself? */
async function afterFullscreen() {
  if (!inFull) return;
  inFull = false;
  const t = video.currentTime;
  track.mode = "hidden";
  await sleep(2500);
  note(`2.5 s after full screen: moved ${(video.currentTime - t).toFixed(2)} s, ${video.paused ? "paused" : "playing"}`);
  if (video.paused) video.play().then(() => note("started again by the page"), (e) => note(`page could not start it again: ${e.name}`));
}

function nativeFullscreen(mode) {
  readyToTest();
  drawing = false;
  track.mode = mode;
  const enter = video.webkitEnterFullscreen ?? video.requestFullscreen;
  note(`native full screen, text track ${mode}, ${track.cues?.length ?? 0} lines, supported ${video.webkitSupportsFullscreen ?? "?"}`);
  inFull = true;
  const asked = enter?.call(video);
  asked?.catch?.((e) => note(`full screen refused: ${e.name}`));
  if (!enter) note("no video full screen here");
  setTimeout(() => note(`in full screen 3 s: ${Boolean(video.webkitDisplayingFullscreen ?? document.fullscreenElement === video)}, track ${track.mode}, active lines ${track.activeCues?.length ?? 0}`), 3000);
}

const boxFull = () => document.fullscreenElement === box || document.webkitFullscreenElement === box;
const leaveBox = () => (document.exitFullscreen ?? document.webkitExitFullscreen)?.call(document);

press("play", () => {
  $("play").disabled = true;
  for (const [id] of STEPS.slice(1)) $(id).disabled = false;
  start().catch((e) => note(`error: ${e.word ?? e.name} ${e.message}`));
});
press("high", () => { switchSound(1).catch((e) => note(`error: ${e.message}`)); });
press("low", () => { switchSound(0).catch((e) => note(`error: ${e.message}`)); });
press("subs", () => {
  readyToTest();
  drawing = true;
  track.mode = "hidden";
  // A line shows for 3 of every 5 seconds: look until one is there.
  (async () => {
    for (let i = 0; i < 60 && !drawn.textContent; i++) await sleep(100);
    note(`page subtitles on, line on screen: ${JSON.stringify(drawn.textContent)}`);
  })();
});
press("boxfs", () => {
  readyToTest();
  drawing = true;
  const enter = box.requestFullscreen ?? box.webkitRequestFullscreen;
  if (!enter) return note("page full screen: the phone does not offer it for a box");
  enter.call(box)?.catch?.((e) => note(`page full screen refused: ${e.name}`));
  setTimeout(() => note(`page full screen: ${boxFull() ? `yes, ${innerWidth}x${innerHeight}` : "no"}`), 1500);
});
$("close").addEventListener("click", () => leaveBox());
press("natA", () => nativeFullscreen("showing"));
press("natB", () => nativeFullscreen("hidden"));
press("pip", () => {
  readyToTest();
  const mode = "picture-in-picture";
  const webkit = Boolean(video.webkitSupportsPresentationMode?.(mode));
  note(`small window offered: standard ${Boolean(document.pictureInPictureEnabled)}, Safari's own ${webkit}`);
  if (webkit) video.webkitSetPresentationMode(video.webkitPresentationMode === mode ? "inline" : mode);
  else if (document.pictureInPictureElement) document.exitPictureInPicture();
  else video.requestPictureInPicture?.().catch((e) => note(`small window refused: ${e.name}`));
  setTimeout(() => note(`small window open: ${video.webkitPresentationMode === mode || document.pictureInPictureElement === video}`), 1500);
});
press("jump", async () => {
  const to = video.duration / 2;
  // From near the start the middle is not loaded yet, so this is a real jump.
  if (video.currentTime > 12) {
    video.currentTime = 1;
    const back = performance.now();
    while (performance.now() - back < 15_000 && !(video.currentTime > 1.5 && !video.seeking)) await sleep(20);
  }
  const t0 = performance.now();
  video.currentTime = to;
  if (video.paused) video.play().catch(() => {});
  while (performance.now() - t0 < 15_000 && !(video.currentTime > to + 0.25 && !video.seeking)) await sleep(20);
  const ok = video.currentTime > to + 0.25;
  note(`jump from near the start to ${to.toFixed(1)} s: ${ok ? `moving after ${Math.round(performance.now() - t0 - 250)} ms` : "NOT moving after 15 s"} (${where()})`);
});
$("copy").addEventListener("click", () => {
  render();
  const byHand = () => { out.focus(); out.select(); out.setSelectionRange(0, out.value.length); $("copy").textContent = document.execCommand("copy") ? "Copied" : "Select the text and copy it"; };
  if (navigator.clipboard) navigator.clipboard.writeText(out.value).then(() => { $("copy").textContent = "Copied"; }, byHand);
  else byHand();
});
load().catch((e) => note(`error: ${e.message}`));
render();
