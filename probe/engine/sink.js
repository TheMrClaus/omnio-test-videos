// One source buffer: appends and removals one after the other, and the one retry when the browser says it is full.

/** Thrown with a fixed word for the cause; never with a browser's own text. */
export class Fault extends Error {
  constructor(word) {
    super(word);
    this.word = word;
  }
}

/**
 * [makeRoom] removes what can be removed and resolves when done. It is asked once per append that does not fit.
 */
export function createSink(mediaSource, mime, makeRoom) {
  let buffer = null;
  let tail = Promise.resolve();
  let epoch = 0;

  const idle = () => new Promise((done) => {
    if (!buffer.updating) return done();
    buffer.addEventListener("updateend", done, { once: true });
  });

  /** Runs one buffer operation in its turn; one queued before the last reset is dropped. */
  const queue = (op) => {
    const mine = epoch;
    const turn = tail.then(async () => {
      if (mine !== epoch || mediaSource.readyState === "closed") return;
      await idle();
      await op(mine);
    });
    tail = turn.catch(() => {});
    return turn;
  };

  const run = async (start) => {
    let failed = false;
    const note = () => { failed = true; };
    buffer.addEventListener("error", note, { once: true });
    start();
    await idle();
    buffer.removeEventListener("error", note);
    if (failed) throw new Fault("append");
  };

  const append = async (data) => {
    try {
      await run(() => buffer.appendBuffer(data));
    } catch (error) {
      if (error?.name !== "QuotaExceededError") throw error instanceof Fault ? error : new Fault("append");
      await makeRoom((from, to) => run(() => buffer.remove(from, to)));
      try {
        await run(() => buffer.appendBuffer(data));
      } catch (again) {
        throw new Fault(again?.name === "QuotaExceededError" ? "buffer_full" : "append");
      }
    }
  };

  return {
    open(type) {
      buffer = mediaSource.addSourceBuffer(type);
    },
    changeType(type) {
      return queue(async () => buffer.changeType(type));
    },
    append: (data) => queue(() => append(data)),
    remove: (from, to) => queue(() => run(() => buffer.remove(from, to))),
    end: () => queue(async () => { if (mediaSource.readyState === "open") mediaSource.endOfStream(); }),
    /** Drops what was waiting and empties the buffer, ready for another position. */
    async reset() {
      epoch += 1;
      await tail;
      if (!buffer || mediaSource.readyState === "closed") return;
      if (mediaSource.readyState === "open") buffer.abort();
      await idle();
      await queue(() => run(() => buffer.remove(0, Infinity)));
    },
    close() {
      epoch += 1;
    },
  };
}
