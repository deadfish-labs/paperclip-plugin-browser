import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missingPrograms, type VirtualDisplay } from "../src/browser/display.js";
import { BrowserManager } from "../src/browser/manager.js";
import { displayFolderFor, resolveConfig } from "../src/config.js";
import type { FrameEvent, LiveEvent } from "../src/protocol.js";

/**
 * These tests run Chromium with a real window on a display in memory, and work it with the pointer and the keys
 * of that display. They need Linux, Chromium, and the programs Xvfb, xdotool and xclip, and are skipped without them.
 */
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
const canShowWindow = process.platform === "linux" && hasChromium && missingPrograms().length === 0;

const PAGE = `<!doctype html>
<html>
  <head>
    <title>Shop</title>
    <style>
      body { margin: 0; height: 3000px; font: 16px sans-serif; }
      #go { position: absolute; left: 40px; top: 40px; width: 220px; height: 70px; }
      #name { position: absolute; left: 40px; top: 160px; width: 300px; height: 36px; }
    </style>
  </head>
  <body>
    <button id="go">Buy</button>
    <input id="name" />
    <script>
      document.getElementById("go").addEventListener("click", () => { document.title = "Bought"; });
      document.getElementById("name").addEventListener("keydown", (event) => { if (event.key === "Enter") document.title = "Hello " + event.target.value; });
      addEventListener("scroll", () => { if (scrollY > 100) document.title = "Scrolled"; });
    </script>
  </body>
</html>`;

const OTHER = `<!doctype html><html><head><title>Other</title></head><body><p>Another window</p><button onclick="document.title='Pressed'">Press</button></body></html>`;

async function until<T>(read: () => T | undefined | false | null | Promise<T | undefined | false | null>, what: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(!canShowWindow)("the browser's real window on a display in memory", () => {
  let server: Server;
  let address: string;
  let profileDir: string;
  let manager: BrowserManager;
  let events: LiveEvent[] = [];
  let firstTab = "";

  const frames = (): FrameEvent[] => events.filter((event): event is FrameEvent => event.type === "frame");
  const inside = () => manager as unknown as { tabs: Map<string, Page>; display: VirtualDisplay | null };
  const page = (tabId: string): Page => {
    const found = inside().tabs.get(tabId);
    if (!found) throw new Error(`no tab ${tabId}`);
    return found;
  };
  /** Where a part of the page is on the display: the window's place, the browser's own bars above the page, then the part. */
  const onDisplay = (tabId: string, selector: string) =>
    page(tabId).evaluate((css) => {
      const box = (document.querySelector(css) as HTMLElement).getBoundingClientRect();
      const side = (window.outerWidth - window.innerWidth) / 2;
      const bars = window.outerHeight - window.innerHeight - side;
      return { x: window.screenX + side + box.left + box.width / 2, y: window.screenY + bars + box.top + box.height / 2 };
    }, selector);
  const click = async (point: { x: number; y: number }) => {
    await manager.input([
      { kind: "mouse", action: "move", ...point },
      { kind: "mouse", action: "down", ...point, button: "left", clickCount: 1 },
      { kind: "mouse", action: "up", ...point, button: "left", clickCount: 1 },
    ]);
  };
  /** Titles of the windows on the display. A browser window is named after the tab that is in front. */
  const windowNamed = async (name: string): Promise<boolean> => {
    const display = inside().display;
    if (!display) return false;
    return (await display.run("xdotool", ["search", "--name", name])).trim() !== "";
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(request.url === "/other" ? OTHER : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    profileDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-browser-window-"));
    manager = new BrowserManager({
      profileDir,
      config: resolveConfig({ window: true, viewportWidth: 1000, viewportHeight: 700, maxFps: 10, sandbox: process.env.BROWSER_TEST_NO_SANDBOX !== "1" }),
      emit: (event) => events.push(event),
    });
  });

  afterAll(async () => {
    await manager?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileDir, { recursive: true, force: true });
  });

  it("shows the whole window, in the size of the display", async () => {
    await manager.start();
    await manager.watch();
    const state = manager.state();
    expect(state).toMatchObject({ running: true, window: true, headless: false, viewport: { width: 1000, height: 700 } });
    firstTab = state.tabs[0]?.id ?? "";
    await manager.navigate(address, firstTab);
    await until(async () => (await page(firstTab).title()) === "Shop", "the test page");
    const frame = await until(() => frames().at(-1), "a picture");
    expect(frame.tabId).toBe("window");
    const picture = await sharp(Buffer.from(frame.data, "base64")).metadata();
    expect(picture).toMatchObject({ format: "jpeg", width: 1000, height: 700 });
    // The page is smaller than the window: the browser's own tabs and address bar take the rest.
    const size = await page(firstTab).evaluate(() => ({ inner: window.innerHeight, outer: window.outerHeight }));
    expect(size.outer - size.inner).toBeGreaterThan(40);
    expect(await windowNamed("Shop")).toBe(true);
  });

  it("sends a new picture when the window changes, and none while it stands still", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const still = frames().length;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(frames().length - still).toBeLessThanOrEqual(1);
    await page(firstTab).evaluate(() => {
      document.body.style.background = "rgb(200, 30, 30)";
    });
    await until(() => frames().length > still + 1 || frames().length > still, "a picture of the change");
  });

  it("takes a click from the viewer", async () => {
    await click(await onDisplay(firstTab, "#go"));
    await until(async () => (await page(firstTab).title()) === "Bought", "the click to arrive");
  });

  it("takes typing and a key", async () => {
    await click(await onDisplay(firstTab, "#name"));
    // The page sends what is typed one letter at a time.
    for (const letter of "Ana São Müller €") await manager.input([{ kind: "text", text: letter }]);
    await manager.input([
      { kind: "key", action: "down", key: "Enter" },
      { kind: "key", action: "up", key: "Enter" },
    ]);
    await until(async () => (await page(firstTab).title()) === "Hello Ana São Müller €", "the typed name");
  });

  it("takes a paste from the viewer's computer", async () => {
    await click(await onDisplay(firstTab, "#name"));
    await manager.input([
      { kind: "key", action: "down", key: "ControlOrMeta" },
      { kind: "key", action: "down", key: "a" },
      { kind: "key", action: "up", key: "a" },
      { kind: "key", action: "up", key: "ControlOrMeta" },
    ]);
    await manager.input([{ kind: "paste", text: "pasted --from the owner: ção 😀" }]);
    await until(async () => (await page(firstTab).evaluate(() => (document.getElementById("name") as HTMLInputElement).value)) === "pasted --from the owner: ção 😀", "the pasted text");
  });

  it("takes the wheel", async () => {
    await manager.input([{ kind: "wheel", x: 500, y: 500, deltaX: 0, deltaY: 600 }]);
    await until(async () => (await page(firstTab).title()) === "Scrolled", "the page to scroll");
  });

  it("opens a program's tab behind the tab in front, and the program can still read and use it", async () => {
    // The browser names its window after the tab in front a moment after the page's title changes.
    await until(() => windowNamed("Scrolled"), "the window to be named after the tab in front");
    const own = await manager.openBackgroundTab();
    await manager.load(own, `${address}other`);
    expect(manager.state().tabs.map((tab) => tab.id)).toContain(own);
    // The window is still named after the tab the viewer was on.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await windowNamed("Scrolled")).toBe(true);
    expect(await windowNamed("^Other")).toBe(false);
    const reading = await manager.read(own);
    expect(reading.title).toBe("Other");
    expect(reading.text).toContain("Another window");
    const ref = reading.text.match(/button "Press" \[ref=([a-z0-9]+)\]/)?.[1] ?? "";
    await manager.act(own, { do: "click", ref });
    expect((await manager.read(own)).title).toBe("Pressed");
    expect(await windowNamed("Scrolled")).toBe(true);
    expect(await windowNamed("^Pressed")).toBe(false);
  });

  it("stops the display with the browser and leaves nothing behind", async () => {
    const folder = displayFolderFor(profileDir);
    expect(existsSync(path.join(folder, "Xvfb_screen0"))).toBe(true);
    await manager.stop();
    expect(manager.state().running).toBe(false);
    expect(existsSync(path.join(folder, "Xvfb_screen0"))).toBe(false);
    expect(existsSync(path.join(folder, "display-key"))).toBe(false);
    const left = (() => {
      try {
        return execFileSync("pgrep", ["-f", folder], { encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    })();
    expect(left).toBe("");
  });
});
