import "server-only";

type Entry<T> = { at: number; read: Promise<T>; answer?: { value: T } };

/**
 * Answers that are read once and then kept for a while. Whoever asks while one is
 * being read joins that read, so asking often costs no more than asking once.
 */
export class Kept<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(private keepMs: number) {}

  /** `read` must not fail: what it answers instead of failing is kept like any other answer. */
  get(key: string, read: () => Promise<T>): Entry<T> {
    const now = Date.now();
    for (const [other, entry] of this.entries) {
      if (entry.answer && now - entry.at >= this.keepMs) this.entries.delete(other);
    }
    const known = this.entries.get(key);
    if (known) return known;
    const entry: Entry<T> = { at: now, read: read() };
    void entry.read.then((value) => {
      entry.at = Date.now();
      entry.answer = { value };
    });
    this.entries.set(key, entry);
    return entry;
  }
}
