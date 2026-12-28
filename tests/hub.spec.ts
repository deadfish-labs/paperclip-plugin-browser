import { describe, expect, it } from "vitest";
import { LiveHub } from "../src/hub.js";
import type { BrowserState, FrameEvent } from "../src/protocol.js";

function frame(data: string): FrameEvent {
  return { type: "frame", seq: 0, tabId: "t1", width: 800, height: 600, data, sentAt: 0 };
}

function state(overrides: Partial<BrowserState> = {}): BrowserState {
  return {
    running: true,
    starting: false,
    tabs: [],
    activeTabId: null,
    viewport: { width: 800, height: 600 },
    headless: true,
    window: false,
    byHand: false,
    byHandEndsAt: null,
    platform: "linux",
    error: null,
    stats: { framesSent: 0, bytesSent: 0, startedAt: null },
    ...overrides,
  };
}

describe("LiveHub", () => {
  it("answers at once when there is news", async () => {
    const hub = new LiveHub(1000);
    hub.publish(frame("a"));
    const result = await hub.poll(0, 0, 5_000);
    expect(result.frame?.data).toBe("a");
    expect(result.frame?.seq).toBe(1001);
  });

  it("holds the question open until news arrives", async () => {
    const hub = new LiveHub(1000);
    const started = Date.now();
    const pending = hub.poll(1000, 1000, 5_000);
    expect(hub.waiting).toBe(1);
    setTimeout(() => hub.publish(frame("late")), 30);
    const result = await pending;
    expect(result.frame?.data).toBe("late");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(hub.waiting).toBe(0);
  });

  it("answers with nothing when the wait runs out", async () => {
    const hub = new LiveHub(1000);
    const result = await hub.poll(1000, 1000, 20);
    expect(result).toEqual({ frame: null, state: null, stateVersion: 1000 });
  });

  it("keeps only the newest picture", async () => {
    const hub = new LiveHub(1000);
    hub.publish(frame("a"));
    hub.publish(frame("b"));
    hub.publish(frame("c"));
    const result = await hub.poll(0, 0, 0);
    expect(result.frame?.data).toBe("c");
    expect((await hub.poll(result.frame!.seq, 0, 0)).frame).toBeNull();
  });

  it("does not call a changed counter news", async () => {
    const hub = new LiveHub(1000);
    hub.publish({ type: "state", state: state() });
    const first = await hub.poll(0, 0, 0);
    expect(first.state?.running).toBe(true);
    hub.publish({ type: "state", state: state({ stats: { framesSent: 50, bytesSent: 9, startedAt: null } }) });
    expect((await hub.poll(0, first.stateVersion, 0)).state).toBeNull();
    hub.publish({ type: "state", state: state({ activeTabId: "t2" }) });
    expect((await hub.poll(0, first.stateVersion, 0)).state?.activeTabId).toBe("t2");
  });

  it("drops the picture when the browser stops", async () => {
    const hub = new LiveHub(1000);
    hub.publish(frame("a"));
    hub.publish({ type: "state", state: state({ running: false }) });
    expect((await hub.poll(0, 0, 0)).frame).toBeNull();
  });

  it("starts its numbers above those of a hub made earlier", () => {
    const early = new LiveHub(1000);
    early.publish(frame("a"));
    const late = new LiveHub(5000);
    late.publish(frame("b"));
    return Promise.all([early.poll(0, 0, 0), late.poll(0, 0, 0)]).then(([a, b]) => {
      expect(b.frame!.seq).toBeGreaterThan(a.frame!.seq);
    });
  });
});
