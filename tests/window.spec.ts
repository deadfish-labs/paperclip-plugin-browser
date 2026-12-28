import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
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

describe.skipIf(!canShowWindow)("the browser's window on a display in memory", () => {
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
      config: resolveConfig({ viewportWidth: 1000, viewportHeight: 700, maxFps: 10, sandbox: process.env.BROWSER_TEST_NO_SANDBOX !== "1" }),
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
    expect(state).toMatchObject({ running: true, viewport: { width: 1000, height: 700 } });
    firstTab = state.tabs[0]?.id ?? "";
    await manager.load(firstTab, address);
    await until(async () => (await page(firstTab).title()) === "Shop", "the test page");
    const frame = await until(() => frames().at(-1), "a picture");
    const picture = await sharp(Buffer.from(frame.data, "base64")).metadata();
    expect(picture).toMatchObject({ format: "jpeg", width: 1000, height: 700 });
    // The page is smaller than the window: the browser's own tabs and address bar take the rest.
    const size = await page(firstTab).evaluate(() => ({ inner: window.innerHeight, outer: window.outerHeight }));
    expect(size.outer - size.inner).toBeGreaterThan(40);
    // And nothing more than those two: no bar of the browser's own under the address bar.
    expect(size.outer - size.inner).toBeLessThan(120);
    expect(await windowNamed("Shop")).toBe(true);
  });

  it("sends a new picture when the window changes, and none while it stands still", async () => {
    // A browser started like a person's still draws for some seconds after its start: its bars, the page's icon,
    // hints of its own that fade in and out. Three seconds without a picture show that a window that stands still
    // sends none: pictures that came whether or not anything changed would never leave such a gap.
    await until(() => Date.now() - (frames().at(-1)?.sentAt ?? Date.now()) > 3_000, "the window to stand still", 60_000);
    const still = frames().length;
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

  it("copies what is selected, for the viewer's own clipboard", async () => {
    // The field still holds the pasted text, and the paste left it all selected or not: select it all again.
    await click(await onDisplay(firstTab, "#name"));
    await manager.input([
      { kind: "key", action: "down", key: "ControlOrMeta" },
      { kind: "key", action: "down", key: "a" },
      { kind: "key", action: "up", key: "a" },
      { kind: "key", action: "up", key: "ControlOrMeta" },
    ]);
    expect(await manager.copy()).toBe("pasted --from the owner: ção 😀");
  });

  it("copies nothing when nothing is selected, and the display's clipboard keeps what it held", async () => {
    const display = inside().display;
    if (!display) throw new Error("no display");
    const clipboard = () => display.run("xclip", ["-out", "-selection", "clipboard", "-target", "UTF8_STRING"]);
    expect(await clipboard()).toBe("pasted --from the owner: ção 😀");
    // A click on the bare page takes the selection out of the field.
    await click({ x: 700, y: 560 });
    expect(await manager.copy()).toBe("");
    expect(await clipboard()).toBe("pasted --from the owner: ção 😀");
  });

  it("cuts what is selected", async () => {
    await click(await onDisplay(firstTab, "#name"));
    await manager.input([
      { kind: "key", action: "down", key: "ControlOrMeta" },
      { kind: "key", action: "down", key: "a" },
      { kind: "key", action: "up", key: "a" },
      { kind: "key", action: "up", key: "ControlOrMeta" },
    ]);
    expect(await manager.copy(true)).toBe("pasted --from the owner: ção 😀");
    await until(async () => (await page(firstTab).evaluate(() => (document.getElementById("name") as HTMLInputElement).value)) === "", "the field to be empty");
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

  it("draws no pointer of its own: the spot under the pointer looks the same as before the pointer came", async () => {
    const display = inside().display;
    if (!display) throw new Error("no display");
    // The manager's own pictures are stopped meanwhile, so that only this test reads the display.
    await manager.unwatch();
    const spot = async () => {
      const picture = await display.picture(90, true);
      if (!picture) throw new Error("no picture");
      return sharp(picture).extract({ left: 580, top: 500, width: 40, height: 40 }).raw().toBuffer();
    };
    await manager.input([{ kind: "mouse", action: "move", x: 120, y: 620 }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const away = await spot();
    await manager.input([{ kind: "mouse", action: "move", x: 600, y: 520 }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await spot()).equals(away)).toBe(true);
    await manager.watch();
  });

  it("stops sending pictures when nobody watches, and sends one to a viewer who comes back", async () => {
    await manager.unwatch();
    const before = frames().length;
    await page(firstTab).evaluate(() => {
      document.body.style.background = "rgb(30, 30, 200)";
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(frames().length).toBe(before);
    await manager.watch();
    await until(() => frames().length > before, "a picture for the viewer who came back");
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

describe.skipIf(!canShowWindow)("the real window's browser, started like a person's with a port on this machine", () => {
  let server: Server;
  let address: string;
  let profileDir: string;
  let manager: BrowserManager;
  const sandbox = process.env.BROWSER_TEST_NO_SANDBOX !== "1";

  const inside = () => manager as unknown as { display: VirtualDisplay | null; child: ChildProcess | null; context: BrowserContext | null };
  const windowNamed = async (name: string): Promise<boolean> => {
    const display = inside().display;
    if (!display) return false;
    return (await display.run("xdotool", ["search", "--name", name])).trim() !== "";
  };
  const answers = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port, timeout: 1_500 });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
    });
  const firstTab = () => manager.state().tabs[0]?.id;

  beforeAll(async () => {
    // The page shows in its title what a site can read about the browser, and "signs in" with a cookie that is kept.
    server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": request.url === "/signin" ? "who=owner; Max-Age=3600; Path=/" : "seen=1; Path=/" });
      response.end(`<!doctype html><html><head><title>wait</title></head><body><script>document.title = "webdriver " + navigator.webdriver;</script></body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    profileDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-browser-port-"));
    manager = new BrowserManager({
      profileDir,
      config: resolveConfig({ viewportWidth: 1000, viewportHeight: 700, maxFps: 10, sandbox }),
      emit: () => undefined,
    });
  });

  afterAll(async () => {
    await manager?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileDir, { recursive: true, force: true });
  });

  it("starts with a port and no pipe, and the port answers on this machine's own address only", async () => {
    await manager.start();
    const words = readFileSync(`/proc/${inside().child?.pid}/cmdline`, "utf8").split("\0");
    const port = Number(words.find((word) => word.startsWith("--remote-debugging-port="))?.split("=")[1]);
    expect(port).toBeGreaterThan(1024);
    expect(words.filter((word) => /remote-debugging-pipe|enable-automation|headless/.test(word))).toEqual([]);
    expect(await answers("127.0.0.1", port)).toBe(true);
    const outside = Object.values(os.networkInterfaces())
      .flat()
      .find((card) => card && card.family === "IPv4" && !card.internal)?.address;
    if (outside) expect(await answers(outside, port)).toBe(false);
  });

  it("is a browser that a site takes for a person's, as the one on the old machine was", async () => {
    await manager.load(firstTab() ?? "", address);
    await until(() => windowNamed("^webdriver false"), "the page to see a browser no test program started");
  });

  it("keeps a login over a stop and a start", async () => {
    await manager.load(firstTab() ?? "", `${address}signin`);
    await until(async () => (await inside().context?.cookies(address))?.some((cookie) => cookie.name === "who"), "the login");
    await manager.stop();
    expect(manager.state().running).toBe(false);
    await manager.start();
    const cookies = await inside().context?.cookies(address);
    expect(cookies?.find((cookie) => cookie.name === "who")?.value).toBe("owner");
  });

  it("is stopped, display and all, when the browser is closed from its own window", async () => {
    const folder = displayFolderFor(profileDir);
    inside().child?.kill("SIGTERM");
    await until(() => !manager.state().running && !existsSync(path.join(folder, "Xvfb_screen0")), "the browser and its display to be gone");
    expect(manager.state().tabs).toEqual([]);
  });

  it("opens on the start address of the settings", async () => {
    await manager.stop();
    const other = new BrowserManager({
      profileDir,
      config: resolveConfig({ viewportWidth: 1000, viewportHeight: 700, sandbox, startUrl: address }),
      emit: () => undefined,
    });
    try {
      await other.start();
      await until(() => other.state().tabs.some((tab) => tab.url.startsWith(address)), "the start address in a tab");
      expect(other.state().tabs).toHaveLength(1);
    } finally {
      await other.stop();
    }
  });

  it("ends a browser that a dead worker left on the profile, and starts", async () => {
    const left = spawn(chromium.executablePath(), [`--user-data-dir=${profileDir}`, "--headless=new", "--no-first-run", ...(sandbox ? [] : ["--no-sandbox"]), "about:blank"], { stdio: "ignore" });
    await until(() => existsSync(path.join(profileDir, "SingletonLock")), "the left-over browser to hold the profile", 5_000).catch(() => undefined);
    await manager.start();
    expect(manager.state().running).toBe(true);
    await until(() => left.exitCode !== null || left.signalCode !== null, "the left-over browser to end");
    expect(manager.state().tabs.length).toBeGreaterThan(0);
  });
});
