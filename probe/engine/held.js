// The one place that counts what the engine holds: film in the browser's buffer and not yet removed, media read or
// converted that is not written out yet, and the file cache as it really is.

export function createHeld(cacheBytes = () => 0) {
  /** Parts of the film in the buffer, in order: where each starts and how long it is. */
  let parts = [];
  let waiting = 0;
  let peak = 0;
  let largest = 0;
  const buffered = () => parts.reduce((sum, part) => sum + part.bytes, 0);
  const total = () => buffered() + cacheBytes() + waiting;
  const mark = () => { peak = Math.max(peak, total()); };
  /** Where part [i] ends: where the next one starts. The last one has no known end. */
  const end = (i) => parts[i + 1]?.start ?? Infinity;
  return {
    /** Media handed to the writer that it has not put out yet. */
    fed(bytes) { waiting += bytes; mark(); },
    /** A finished part; its bytes are no longer waiting. */
    appended(start, bytes) {
      waiting = Math.max(0, waiting - bytes);
      largest = Math.max(largest, bytes);
      parts.push({ start, bytes });
      mark();
    },
    /** Everything before [time] was removed from the buffer. */
    removedBefore(time) { parts = parts.filter((_part, i) => end(i) > time + 0.001); },
    /** The buffer was emptied, or the player stopped. */
    clear() {
      parts = [];
      waiting = 0;
    },
    /** The end of the last part that lies wholly before [time], or null. */
    removableBefore(time) {
      let found = null;
      for (let i = 0; i < parts.length && end(i) <= time; i++) found = end(i);
      return found;
    },
    /** The start of the newest part, or null. */
    lastStart: () => parts.at(-1)?.start ?? null,
    mark,
    bufferedBytes: buffered,
    aheadBytes: (now) => parts.reduce((sum, part, i) => sum + (end(i) > now ? part.bytes : 0), 0),
    waitingBytes: () => waiting,
    largestPiece: () => Math.max(largest, waiting),
    total,
    peak: () => peak,
  };
}
