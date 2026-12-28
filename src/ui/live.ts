import { useCallback, useEffect, useRef, useState } from "react";
import { POLL_WAIT_MS } from "../constants.js";
import { compactInput } from "../keys.js";
import type { BrowserState, FrameEvent, InputEvent, PollResult } from "../protocol.js";

/** Pointer moves alone are sent at most this often. Clicks and keys go at once. */
const MOVE_GAP_MS = 40;

export interface LiveHandlers {
  onFrame(frame: FrameEvent): void;
  onState(state: BrowserState): void;
}

type PollAction = (params: Record<string, unknown>) => Promise<unknown>;

function isPollResult(value: unknown): value is PollResult {
  return Boolean(value) && typeof value === "object" && typeof (value as PollResult).stateVersion === "number";
}

/**
 * Keep asking the worker "anything new?". The worker holds each question open until it has
 * a new picture or a changed tab list, so pictures arrive as soon as they exist.
 *
 * Paperclip's plugin kit also has a push channel (`usePluginStream`), but Paperclip 2026.1221.0
 * does not switch it on, and that hook keeps every event it ever got in memory, which pictures would fill.
 *
 * Asking pauses while the browser tab is hidden. Nobody is looking, and the worker then stops making pictures.
 */
export function useLivePoll(companyId: string, poll: PollAction, handlers: LiveHandlers): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const latest = useRef({ poll, handlers });
  latest.current = { poll, handlers };

  useEffect(() => {
    let stopped = false;
    let afterSeq = 0;
    let afterStateVersion = 0;
    let fresh = true;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    async function loop() {
      while (!stopped) {
        if (document.visibilityState !== "visible") {
          fresh = true;
          await sleep(500);
          continue;
        }
        try {
          const result = await latest.current.poll({ companyId, afterSeq, afterStateVersion, waitMs: POLL_WAIT_MS, fresh });
          if (stopped) return;
          fresh = false;
          setConnected(true);
          if (!isPollResult(result)) continue;
          if (result.state) {
            afterStateVersion = result.stateVersion;
            latest.current.handlers.onState(result.state);
          }
          if (result.frame) {
            afterSeq = result.frame.seq;
            latest.current.handlers.onFrame(result.frame);
          }
        } catch {
          if (stopped) return;
          setConnected(false);
          fresh = true;
          await sleep(1_000);
        }
      }
    }

    void loop();
    return () => {
      stopped = true;
      setConnected(false);
    };
  }, [companyId]);

  return { connected };
}

/**
 * Send input to the worker in order, one call at a time.
 * While a call is on its way, new input waits and is sent together in the next call.
 */
export function useInputSender(
  send: (events: InputEvent[]) => Promise<unknown>,
  onSent: () => void,
): (events: InputEvent[]) => void {
  const queue = useRef<InputEvent[]>([]);
  const busy = useRef(false);
  const lastSentAt = useRef(0);
  const sendRef = useRef(send);
  sendRef.current = send;
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;

  const pump = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      while (queue.current.length > 0) {
        const onlyMoves = queue.current.every((event) => event.kind === "mouse" && event.action === "move");
        if (onlyMoves) {
          const wait = lastSentAt.current + MOVE_GAP_MS - performance.now();
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        }
        const batch = compactInput(queue.current.splice(0));
        if (batch.length === 0) continue;
        lastSentAt.current = performance.now();
        if (!batch.every((event) => event.kind === "mouse" && event.action === "move")) onSentRef.current();
        await sendRef.current(batch).catch(() => undefined);
      }
    } finally {
      busy.current = false;
    }
  }, []);

  return useCallback(
    (events: InputEvent[]) => {
      if (events.length === 0) return;
      queue.current.push(...events);
      void pump();
    },
    [pump],
  );
}

export interface LiveNumbers {
  /** Pictures per second over the last two seconds. */
  fps: number;
  /** Average size of one picture over the last two seconds, in kilobytes. */
  frameKb: number;
  /** Time from the last click or key to the next picture, in milliseconds. */
  inputDelayMs: number | null;
}

/** Counts what arrives, for the small line under the picture. */
export class LiveMeter {
  private arrivals: Array<{ at: number; bytes: number }> = [];
  private inputAt: number | null = null;
  private lastDelay: number | null = null;

  frame(base64Length: number, now: number = performance.now()): void {
    this.arrivals.push({ at: now, bytes: Math.floor((base64Length * 3) / 4) });
    const cutoff = now - 2_000;
    while (this.arrivals.length > 0 && (this.arrivals[0]?.at ?? 0) < cutoff) this.arrivals.shift();
    if (this.inputAt !== null) {
      this.lastDelay = Math.round(now - this.inputAt);
      this.inputAt = null;
    }
  }

  input(now: number = performance.now()): void {
    if (this.inputAt === null) this.inputAt = now;
  }

  read(now: number = performance.now()): LiveNumbers {
    const cutoff = now - 2_000;
    const recent = this.arrivals.filter((arrival) => arrival.at >= cutoff);
    const bytes = recent.reduce((sum, arrival) => sum + arrival.bytes, 0);
    return {
      fps: Math.round((recent.length / 2) * 10) / 10,
      frameKb: recent.length === 0 ? 0 : Math.round(bytes / recent.length / 1024),
      inputDelayMs: this.lastDelay,
    };
  }
}
