// The decisions of the engine, without a browser: which way a film goes, what is copied and what is decoded and
// written again, how much may be held, what counts as sound, and why a film is refused.

const MIB = 1024 * 1024;

export const LIMITS = {
  /** All that may be held: film in the browser's buffer, film not yet written out and the file cache. */
  targetBytes: 135_000_000,
  /** Film in the buffer ahead of the playing position. */
  aheadBytes: 56 * MIB,
  /** Film in the buffer altogether, at most. Less when the file comes in large pieces, see bufferLimit. */
  bufferBytes: 80 * MIB,
  /** One piece of film the writer has not put out yet. A larger one is refused: it cannot be held safely. */
  pieceBytes: 100_000_000,
  aheadSeconds: 8,
  behindSeconds: 10,
  /** Film kept behind the playing position when the buffer is at its byte limit. */
  behindFullSeconds: 1,
  /** Film kept ready while a phone's browser asks for nothing more. */
  restingSeconds: 4,
};

/** How full the buffer may be, leaving room under the target for the file cache and for the next piece of film. */
export const bufferLimit = (cacheBytes, largestPiece, limits = LIMITS) =>
  Math.max(8 * MIB, Math.min(limits.bufferBytes, limits.targetBytes - cacheBytes - largestPiece));

/** Whether more may be read and written now. [streaming] is false while a managed source asks for nothing more. */
export function hasRoom({ aheadBytes, bufferedBytes, aheadSeconds, streaming, bufferLimitBytes }, limits = LIMITS) {
  if (!streaming && aheadSeconds >= limits.restingSeconds) return false;
  // With almost nothing ahead the film must go on, however large its pieces are.
  if (aheadSeconds < 1) return bufferedBytes < limits.bufferBytes;
  return aheadBytes < limits.aheadBytes && bufferedBytes < bufferLimitBytes && aheadSeconds < limits.aheadSeconds;
}

/** The sound formats inside MP4, by the name the file reader gives them. */
const SOUND_TAGS = { aac: "mp4a.40.2", ac3: "ac-3", eac3: "ec-3", dts: "dtsc", truehd: "mlpa", opus: "Opus", flac: "fLaC", mp3: "mp4a.6B" };

/** HEVC is always written as hvc1: Apple's players refuse the other tag. */
export const videoTag = (codec) => codec.replace(/^hev1/, "hvc1");

export const mimeOf = (video, sound) => `video/mp4; codecs="${sound ? `${video}, ${sound}` : video}"`;

/**
 * How the sound goes in: copied when the browser takes its format inside MP4, else decoded and written as AAC.
 * "none" for a film without a sound track. Null when the browser does not take the picture.
 */
export function soundWay(supported, video, codec, convert = false) {
  const picture = videoTag(video);
  if (codec === null) return supported(mimeOf(picture)) ? { way: "none", mime: mimeOf(picture) } : null;
  const tag = SOUND_TAGS[codec];
  if (!convert && tag && supported(mimeOf(picture, tag))) return { way: "copy", mime: mimeOf(picture, tag) };
  const mime = mimeOf(picture, SOUND_TAGS.aac);
  return supported(mime) ? { way: "converted", mime } : null;
}

/**
 * An MP4 goes to the plain video element only when the browser takes its picture AND its sound; every other file goes
 * through the engine. [canPlay] is video.canPlayType; the codec strings are those of the file.
 */
export function goesPlain(canPlay, { isMp4, videoString, audioString, hasAudio }) {
  if (!isMp4 || !videoString || (hasAudio && !audioString)) return false;
  return canPlay(mimeOf(videoString, hasAudio ? audioString : null)) !== "";
}

/**
 * Why a film cannot be shown, from its header, or null. [dolby] is the Dolby Vision record. Without a base picture a
 * normal screen can show (compatibility 0) the colours come out wrong, so such a film is refused.
 */
export function refusal({ dolby, videoCodec, hasAudio, audioCodec }) {
  if (dolby && dolby.compatibility === 0) return "dolby_vision";
  if (!videoCodec) return "picture_format";
  if (hasAudio && !audioCodec) return "sound_format";
  return null;
}

/** 44.1 kHz and its multiples are written at 44.1 kHz, everything else at 48 kHz. */
export const outRate = (rate) => (rate === 44_100 || rate === 88_200 || rate === 176_400 ? 44_100 : 48_000);

export const isAudible = (samples) => samples.some((s) => Math.abs(s) > 0.01);

/**
 * What the sound holds: "sound" as soon as anything was loud. "silence" only when the whole track was looked at
 * ([complete]): a film may open with silence, and is not called silent for that.
 */
export const writtenWord = (loud, complete) => (loud ? "sound" : complete ? "silence" : "unchecked");

/** What an answer of the video host means for the reader. */
export function answerOf(status) {
  if (status === 206) return "data";
  if (status === 200) return "no_ranges";
  if (status === 401 || status === 403 || status === 404 || status === 410) return "ended";
  return "retry";
}
