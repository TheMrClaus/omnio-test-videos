// Three to eight channels into two, with every side staying on its side.

/** Centre and surround channels go into the two front ones at this level, as browsers mix 5.1 down. */
const MIX = Math.SQRT1_2;

// L, R front; C centre; B bass; l, r a side or rear one; c a single rear centre.
const LAYOUTS = { "3.0": "LRC", "2.1": "LRB", "2/1": "LRc", "4.0": "LRCc", quad: "LRlr", "3.1": "LRCB", "5.0": "LRClr", "4.1": "LRCBc", "5.1": "LRCBlr", "6.0": "LRCclr", "6.1": "LRCBclr", "7.1": "LRCBlrlr" };
const DEFAULTS = { 3: "3.0", 4: "4.0", 5: "5.0", 6: "5.1", 7: "6.1", 8: "7.1" };

/** Reads [width] bits from [from] on. */
const bits = (data, from, width) => {
  let value = 0;
  for (let i = from; i < from + width; i++) value = (value << 1) | ((data[i >> 3] >> (7 - (i & 7))) & 1);
  return value;
};

/**
 * The layout the sound's own first frame names, for the formats where the number of channels is not enough. FLAC,
 * Opus and Vorbis put four channels as two front and two rear.
 */
export function layoutName(codec, count, frame) {
  if (frame && frame.length >= 8) {
    if ((codec === "ac3" || codec === "eac3") && frame[0] === 0x0b && frame[1] === 0x77) {
      const enhanced = bits(frame, 40, 5) > 10;
      // AC-3: acmod is the top of byte 6. E-AC-3: after type, stream id, size and rate.
      const mode = enhanced ? bits(frame, 36, 3) : bits(frame, 48, 3);
      if (count === 3) return mode === 3 ? "3.0" : mode === 4 ? "2/1" : "2.1";
      if (count === 4) return mode === 6 ? "quad" : mode === 5 ? "4.0" : "3.1";
      if (count === 5) return mode === 7 ? "5.0" : "4.1";
    }
    // DTS core: AMODE after sync, frame type, deficit, CRC flag, block count and frame size.
    if (codec === "dts" && frame[0] === 0x7f && frame[1] === 0xfe && count === 4 && bits(frame, 60, 6) === 8) return "quad";
  }
  if (count === 4 && (codec === "flac" || codec === "opus" || codec === "vorbis")) return "quad";
  return DEFAULTS[count] ?? null;
}

/**
 * Two channels from any count, one array per channel. The bass channel is left out; centres go to both sides.
 * A sum over full scale is left as it is here, see createLimiter.
 */
export function stereo(planes, layout = DEFAULTS[planes.length]) {
  const [left, right = left] = planes;
  if (planes.length < 3) return [left, right];
  const roles = LAYOUTS[layout]?.length === planes.length ? LAYOUTS[layout] : LAYOUTS[DEFAULTS[planes.length]] ?? "LR";
  const out = [Float32Array.from(left), Float32Array.from(right)];
  for (let channel = 2; channel < planes.length; channel++) {
    const role = roles[channel];
    const sides = role === "C" || role === "c" ? [0, 1] : role === "l" ? [0] : role === "r" ? [1] : [];
    for (const side of sides) for (let i = 0; i < out[side].length; i++) out[side][i] += MIX * planes[channel][i];
  }
  return out;
}

/**
 * Keeps a loud mix under full scale without making every film quieter: the level drops at once for a block that would
 * clip and comes back slowly. Both sides get the same level.
 */
export function createLimiter(recover = 0.01) {
  let gain = 1;
  return (planes) => {
    let top = 0;
    for (const plane of planes) for (const s of plane) top = Math.max(top, Math.abs(s));
    gain = Math.min(top > 1 ? 1 / top : 1, gain + recover);
    if (gain < 1) for (const plane of planes) for (let i = 0; i < plane.length; i++) plane[i] *= gain;
    return planes;
  };
}

/** 88.2, 96, 176.4 or 192 kHz brought down by a whole factor. The library's own resampler holds seconds of sound. */
export function decimate(plane, factor) {
  const out = new Float32Array(Math.floor(plane.length / factor));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) sum += plane[i * factor + j];
    out[i] = sum / factor;
  }
  return out;
}
