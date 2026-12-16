/**
 * Work that must reach Enigma in the order of the page.
 *
 * Enigma runs the calls of a page side by side, so two calls sent one after the other can arrive
 * the other way round. Work with the same key runs one after another, in the order it was queued:
 * each waits for the end of the work before it, a failure included. Work with other keys still
 * runs side by side.
 */
/** Run `fn` now; a throw becomes a failed answer, as it would inside `then`. */
function start<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

export class Turns {
  private readonly last = new Map<string, Promise<void>>();

  /** Queue work under a key. It starts at once when nothing of the key is on its way. The answer is the answer of `fn`. */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.last.get(key);
    const result = before ? before.then(fn) : start(fn);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(key, done);
    void done.then(() => {
      if (this.last.get(key) === done) this.last.delete(key);
    });
    return result;
  }

  /** When the work queued so far under a key has ended. */
  settled(key: string): Promise<void> {
    return this.last.get(key) ?? Promise.resolve();
  }

  /** For the tests: forget the work on its way. */
  clear(): void {
    this.last.clear();
  }
}
