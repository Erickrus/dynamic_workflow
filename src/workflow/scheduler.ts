import type { RunEvent, RunOptions } from "../types.ts";

/**
 * A bounded-concurrency task pool.
 *
 * `parallel` fans out N jobs but runs at most `limit` at a time. Ordering of
 * groups ("finish each group of ~20 before the next" pacing) is
 * expressed by a plain `for` loop around `parallel`, matching the official
 * dynamic-workflow DSL, which has no `sequential` primitive.
 */
export class Scheduler {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly limit: number;
  private readonly onEvent?: (ev: RunEvent) => void;

  constructor(opts: RunOptions = {}) {
    this.limit = opts.concurrency && opts.concurrency > 0 ? opts.concurrency : 20;
    this.onEvent = opts.onEvent;
  }

  emit(ev: RunEvent): void {
    this.onEvent?.(ev);
  }

  /** Run many jobs with bounded concurrency, preserving input order. */
  async parallel<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const workers = Math.max(1, Math.min(this.limit, items.length));

    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await fn(items[i], i);
      }
    };

    await Promise.all(Array.from({ length: workers }, () => worker()));
    return results;
  }
}
