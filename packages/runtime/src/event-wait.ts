import { EventWaitInputSchema, IssueQError, type EventWaitInput, type EventWaitOutput } from "@issueq/protocol";
import type { EventStore } from "@issueq/core";

interface PendingWait { check(timedOut?: boolean): void; cancel(error: Error): void }

/** Local append hints are backed by bounded polling for other SQLite writers. */
export class EventWaiter {
  private readonly pending = new Set<PendingWait>();
  private unsubscribe: (() => void) | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private lastObservedSeq = -1;
  constructor(private readonly events: EventStore, private readonly maxWaiters = 256) {}
  get size(): number { return this.pending.size; }

  wait(rawInput: EventWaitInput = {}, signal?: AbortSignal): Promise<EventWaitOutput> {
    const input = EventWaitInputSchema.parse(rawInput);
    if (this.closed || signal?.aborted) return Promise.reject(new IssueQError("DAEMON_UNAVAILABLE", "Event wait cancelled"));
    if (this.pending.size >= this.maxWaiters) return Promise.reject(new IssueQError("RESOURCE_LIMIT", "Too many pending event waits"));
    let since = input.since ?? (input.cursor ? this.events.getCursor(input.cursor) : 0);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const cleanup = () => {
        finished = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
        this.pending.delete(waiter);
        if (!this.pending.size) { clearInterval(this.poll); this.poll = undefined; this.unsubscribe?.(); this.unsubscribe = undefined; }
      };
      const waiter: PendingWait = {
        check: (timedOut = false) => {
          if (finished) return;
          try {
            const result = this.events.readMatching({ ...input, since });
            since = result.lastSeq;
            if (result.events.length || timedOut) { cleanup(); resolve({ ...result, cursor: input.cursor ?? null, timedOut: !result.events.length }); }
          } catch (error) { waiter.cancel(error instanceof Error ? error : new Error(String(error))); }
        },
        cancel: error => { if (!finished) { cleanup(); reject(error); } },
      };
      const abort = () => waiter.cancel(new IssueQError("DAEMON_UNAVAILABLE", "Event wait cancelled"));
      // Subscribe and register before reading: a committed append cannot fall in a gap.
      this.pending.add(waiter);
      if (!this.unsubscribe) {
        this.unsubscribe = this.events.subscribe(() => this.notify());
        this.poll = setInterval(() => this.notify(), 100);
        this.poll.unref();
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      waiter.check(input.timeoutMs === 0);
      if (!finished) timer = setTimeout(() => waiter.check(true), input.timeoutMs);
    });
  }

  private notify(): void {
    if (!this.pending.size) return;
    try {
      const latest = this.events.getLatestSeq();
      if (latest === this.lastObservedSeq) return;
      this.lastObservedSeq = latest;
      for (const waiter of [...this.pending]) waiter.check();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const waiter of [...this.pending]) waiter.cancel(failure);
    }
  }
  close(): void {
    this.closed = true;
    for (const waiter of [...this.pending]) waiter.cancel(new IssueQError("DAEMON_UNAVAILABLE", "Daemon stopped during event wait"));
  }
}
