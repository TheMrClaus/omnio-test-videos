// The Dolby Vision record of an MP4 or MKV file, read from its header. The file reader library does not give it.
// [read](start, end) resolves to the bytes of that range; [size] is the file's length.

const ascii = (data, at) => String.fromCharCode(...data.subarray(at, at + 4));
const u32 = (data, at) => ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0;

/** The configuration record: version, then 7 bits of profile, 6 of level, 3 flags and 4 of base compatibility. */
export const dolbyRecord = (data) => (data.length < 5 ? null : { profile: data[2] >> 1, compatibility: data[4] >> 4 });

const MAX_HEADER = 32 * 1024 * 1024;

async function fromMp4(read, size) {
  for (let at = 0, n = 0; at + 8 <= size && n < 64; n++) {
    const head = await read(at, Math.min(size, at + 16));
    let length = u32(head, 0);
    if (length === 1) length = u32(head, 8) * 2 ** 32 + u32(head, 12);
    if (length === 0) length = size - at;
    if (length < 8) return null;
    if (ascii(head, 4) === "moov") return findBox(await read(at, at + Math.min(length, MAX_HEADER)));
    at += length;
  }
  return null;
}

/** A dvcC or dvvC box anywhere in the movie header: its length, name and a version 1 or later record. */
function findBox(moov) {
  for (let i = 4; i + 9 <= moov.length; i++) {
    if (moov[i] !== 0x64 || moov[i + 1] !== 0x76) continue;
    const name = ascii(moov, i);
    if ((name === "dvcC" || name === "dvvC") && u32(moov, i - 4) >= 13 && u32(moov, i - 4) <= 64 && moov[i + 4] >= 1) return dolbyRecord(moov.subarray(i + 4));
  }
  return null;
}

/** An EBML number: with [keepMarker] an element's id, else its size. Null size when unknown. */
function vint(data, at, keepMarker) {
  const first = data[at];
  if (!first) return null;
  const length = Math.clz32(first) - 23;
  if (at + length > data.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let unknown = !keepMarker && value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    value = value * 256 + data[at + i];
    unknown &&= data[at + i] === 0xff;
  }
  return { value: unknown ? null : value, length };
}

const SEGMENT = 0x18538067, TRACKS = 0x1654ae6b, CLUSTER = 0x1f43b675, TRACK = 0xae, MAPPING = 0x41e4, EXTRA = 0x41ed, TYPE = 0x41e7;
const DOLBY_TYPES = [0x64766343, 0x64767643];

function elements(data, from, to) {
  const found = [];
  for (let at = from; at < to;) {
    const id = vint(data, at, true);
    const size = id && vint(data, at + id.length, false);
    if (!size) break;
    const start = at + id.length + size.length;
    const end = size.value === null ? to : start + size.value;
    found.push({ id: id.value, start, end: Math.min(end, to), at, whole: end <= to });
    if (end <= at) break;
    at = end;
  }
  return found;
}

function fromTracks(data, tracks) {
  for (const track of elements(data, tracks.start, tracks.end).filter((e) => e.id === TRACK)) {
    for (const mapping of elements(data, track.start, track.end).filter((e) => e.id === MAPPING)) {
      const inside = elements(data, mapping.start, mapping.end);
      const type = inside.find((e) => e.id === TYPE);
      const extra = inside.find((e) => e.id === EXTRA);
      if (!type || !extra) continue;
      const number = data.subarray(type.start, type.end).reduce((sum, byte) => sum * 256 + byte, 0);
      if (DOLBY_TYPES.includes(number)) return dolbyRecord(data.subarray(extra.start, extra.end));
    }
  }
  return null;
}

async function fromMkv(read, size) {
  const data = await read(0, Math.min(size, 4 * 1024 * 1024));
  const segment = elements(data, 0, data.length).find((e) => e.id === SEGMENT);
  if (!segment) return null;
  for (const element of elements(data, segment.start, data.length)) {
    if (element.id === TRACKS) return fromTracks(data, element);
    if (element.id === CLUSTER) break;
  }
  return null;
}

export async function dolbyVision(read, size) {
  const start = await read(0, Math.min(size, 12));
  if (u32(start, 0) === 0x1a45dfa3) return fromMkv(read, size);
  if (ascii(start, 4) === "ftyp") return fromMp4(read, size);
  return null;
}
