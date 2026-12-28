import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser/manager.js";
import { resolveConfig } from "../src/config.js";
import type { BrowserState, FrameEvent, LiveEvent } from "../src/protocol.js";

/**
 * These tests drive a real Chromium. They are skipped on a machine that has none:
 * run `npx playwright-core install chromium` to get it.
 */
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const PAGE = `<!doctype html>
<html>
  <head>
    <title>Test page</title>
    <style>
      body { margin: 0; height: 3000px; font: 16px sans-serif; }
      #go { position: absolute; left: 20px; top: 20px; width: 200px; height: 60px; }
      #name { position: absolute; left: 20px; top: 120px; width: 200px; height: 30px; }
    </style>
  </head>
  <body>
    <button id="go">Go</button>
    <input id="name" />
    <script>
      if (localStorage.getItem("seen")) document.title = "Welcome back";
      localStorage.setItem("seen", "yes");
      document.getElementById("go").addEventListener("click", () => { document.title = "Clicked"; });
      document.getElementById("name").addEventListener("input", (event) => { document.title = "Typed " + event.target.value; });
      addEventListener("scroll", () => { if (scrollY > 100) document.title = "Scrolled"; });
    </script>
  </body>
</html>`;

async function until<T>(read: () => T | undefined | false | null, what: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(!hasChromium)("BrowserManager with a real Chromium", () => {
  let server: Server;
  let address: string;
  let profileDir: string;
  let manager: BrowserManager;
  let events: LiveEvent[] = [];

  const lastState = (): BrowserState | undefined => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "state") return event.state;
    }
    return undefined;
  };
  const frames = (): FrameEvent[] => events.filter((event): event is FrameEvent => event.type === "frame");
  const activeTitle = () => manager.state().tabs.find((tab) => tab.active)?.title;

  function makeManager(): BrowserManager {
    events = [];
    return new BrowserManager({
      profileDir,
      // Some CI machines forbid the user namespaces that Chromium's sandbox needs. Only there it is switched off.
      config: resolveConfig({ headless: true, viewportWidth: 800, viewportHeight: 600, maxFps: 30, sandbox: process.env.BROWSER_TEST_NO_SANDBOX !== "1" }),
      emit: (event) => events.push(event),
    });
  }

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    profileDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-browser-test-"));
    manager = makeManager();
  });

  afterAll(async () => {
    await manager?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileDir, { recursive: true, force: true });
  });

  it("starts with one tab and sends a picture to a viewer", async () => {
    await manager.start();
    await manager.watch();
    expect(manager.state().running).toBe(true);
    expect(manager.state().tabs).toHaveLength(1);
    const frame = await until(() => frames()[0], "the first picture");
    expect(frame.width).toBe(800);
    expect(frame.height).toBe(600);
    // A JPEG picture starts with the bytes FF D8, which is "/9j/" in base64.
    expect(frame.data.startsWith("/9j/")).toBe(true);
  });

  it("opens an address and reports the page title", async () => {
    await manager.navigate(address);
    await until(() => activeTitle() === "Test page", "the page title");
    // Viewers hear about it a moment later: changes of the tab list are sent in one update.
    const told = await until(() => (lastState()?.tabs[0]?.title === "Test page" ? lastState() : undefined), "the viewers to be told");
    expect(told.tabs[0]?.url).toBe(address);
  });

  it("refuses an address that is not a web page", async () => {
    await expect(manager.navigate("file:///etc/passwd")).rejects.toThrow("not a web address");
  });

  it("replays a click", async () => {
    const before = frames().length;
    await manager.input([
      { kind: "mouse", action: "down", x: 100, y: 50, button: "left", clickCount: 1 },
      { kind: "mouse", action: "up", x: 100, y: 50, button: "left", clickCount: 1 },
    ]);
    await until(() => activeTitle() === "Clicked", "the click to arrive");
    await until(() => frames().length > before, "a picture after the click");
  });

  it("replays typing and pasting", async () => {
    await manager.input([
      { kind: "mouse", action: "down", x: 100, y: 135 },
      { kind: "mouse", action: "up", x: 100, y: 135 },
      { kind: "text", text: "hi" },
    ]);
    await until(() => activeTitle() === "Typed hi", "the typed text");
    await manager.input([{ kind: "paste", text: " there" }]);
    await until(() => activeTitle() === "Typed hi there", "the pasted text");
  });

  it("replays the wheel", async () => {
    await manager.input([{ kind: "wheel", x: 400, y: 300, deltaX: 0, deltaY: 600 }]);
    await until(() => activeTitle() === "Scrolled", "the page to scroll");
  });

  it("opens, switches and closes tabs", async () => {
    const second = await manager.openTab();
    expect(manager.state().tabs).toHaveLength(2);
    expect(manager.state().activeTabId).toBe(second);
    const first = manager.state().tabs[0]!.id;
    const before = frames().length;
    await manager.activateTab(first);
    expect(manager.state().activeTabId).toBe(first);
    // The tab shows a still page. The viewer still gets its picture at once.
    const shown = await until(() => frames()[before], "a picture of the tab that came to the front");
    expect(shown.tabId).toBe(first);
    await manager.closeTab(second);
    await until(() => manager.state().tabs.length === 1, "the tab to close");
  });

  it("empties the last tab instead of closing the browser", async () => {
    const only = manager.state().tabs[0]!.id;
    await manager.closeTab(only);
    expect(manager.state().running).toBe(true);
    expect(manager.state().tabs).toHaveLength(1);
    expect(manager.state().tabs[0]!.url).toBe("about:blank");
  });

  it("tries a still picture again, and shows no error to the viewer when none comes", async () => {
    type Pictured = { screenshot: (...args: unknown[]) => Promise<Buffer> };
    const id = manager.state().activeTabId ?? "";
    const page = (manager as unknown as { tabs: Map<string, Pictured> }).tabs.get(id);
    if (!page) throw new Error("no active tab");
    const real = page.screenshot.bind(page);
    const refuse = () => Promise.reject(new Error("page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot"));
    try {
      // The first try fails, the second one works: the viewer gets the picture.
      let calls = 0;
      page.screenshot = (...args) => ((calls += 1) === 1 ? refuse() : real(...args));
      const before = frames().length;
      await manager.activateTab(id);
      await until(() => calls >= 2 && frames().length > before, "the picture of the second try");
      expect(manager.state().error).toBeNull();

      // No try works: still no error on the viewer's page.
      calls = 0;
      page.screenshot = () => ((calls += 1), refuse());
      await manager.activateTab(id);
      await until(() => calls >= 3, "three tries");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(calls).toBe(3);
      expect(manager.state().error).toBeNull();
    } finally {
      page.screenshot = real;
    }
  });

  it("stops sending pictures when nobody watches", async () => {
    await manager.unwatch();
    await manager.navigate(address);
    await until(() => activeTitle() !== "New tab", "the page to load");
    const before = frames().length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(frames().length).toBe(before);
  });

  it("stops cleanly and keeps what the profile holds", async () => {
    await manager.stop();
    expect(manager.state().running).toBe(false);
    expect(manager.state().tabs).toHaveLength(0);

    manager = makeManager();
    await manager.start();
    await manager.navigate(address);
    await until(() => activeTitle() === "Welcome back", "the page to recognise the profile");
  });
});
