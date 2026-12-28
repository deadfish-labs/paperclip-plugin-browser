import type { BrowserState, FrameEvent, LiveEvent, PollResult } from "./protocol.js";

/**
 * Holds the newest picture and the newest state of one browser, and answers viewers that ask for news.
 *
 * Paperclip's plugin kit describes a push channel from a worker to its page (`ctx.streams`),
 * but Paperclip 2026.1221.0 never switches that channel on: its address answers 501.
 * So the page asks instead, and the question is held open until there is news or the wait runs out.
 * Only the newest picture is kept: a viewer that falls behind skips pictures, it does not queue them.
 */
export class LiveHub {
  private frame: FrameEvent | null = null;
  private state: BrowserState | null = null;
  private stateKey = "";
  /**
   * Both counters start at the clock, not at zero. A page that was open before the worker
   * restarted still holds the old numbers, and the new ones must be larger or it would wait for ever.
   */
  private seq: number;
  private stateVersion: number;
  private readonly waiters = new Set<() => void>();

  constructor(now: number = Date.now()) {
    this.seq = now;
    this.stateVersion = now;
  }

  publish(event: LiveEvent): void {
    if (event.type === "frame") {
      // The hub numbers the pictures itself, so the numbers keep rising when the browser is stopped and started again.
      this.frame = { ...event, seq: ++this.seq };
    } else {
      // The counters inside the state change with every picture. They are not news on their own.
      const key = JSON.stringify({ ...event.state, stats: null });
      this.state = event.state;
      if (key === this.stateKey) return;
      this.stateKey = key;
      this.stateVersion += 1;
      if (!event.state.running) this.frame = null;
    }
    for (const wake of [...this.waiters]) wake();
  }

  private news(afterSeq: number, afterStateVersion: number): PollResult | null {
    const frame = this.frame && this.frame.seq > afterSeq ? this.frame : null;
    const state = this.state && this.stateVersion > afterStateVersion ? this.state : null;
    if (!frame && !state) return null;
    return { frame, state, stateVersion: this.stateVersion };
  }

  /** Answer at once when there is news, else when news arrives, else with nothing after `waitMs`. */
  async poll(afterSeq: number, afterStateVersion: number, waitMs: number): Promise<PollResult> {
    const ready = this.news(afterSeq, afterStateVersion);
    if (ready || waitMs <= 0) return ready ?? { frame: null, state: null, stateVersion: this.stateVersion };
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.waiters.add(done);
    });
    return this.news(afterSeq, afterStateVersion) ?? { frame: null, state: null, stateVersion: this.stateVersion };
  }

  /** How many viewers are waiting for news right now. */
  get waiting(): number {
    return this.waiters.size;
  }
}
