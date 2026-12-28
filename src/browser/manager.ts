import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { displayFolderFor, normalizeAddress, type BrowserConfig } from "../config.js";
import { VirtualDisplay } from "./display.js";
import type { BrowserState, FrameEvent, HistoryAction, InputEvent, LiveEvent, TabInfo } from "../protocol.js";

export interface ManagerOptions {
  /** The profile folder of this browser. Logins are kept here between starts. */
  profileDir: string;
  config: BrowserConfig;
  /** Called for every picture and every change of the tab list. */
  emit(event: LiveEvent): void;
  log?(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void;
  /** Clock, replaceable in tests. */
  now?(): number;
}

interface Cast {
  page: Page;
  session: CDPSession;
}

/** A page as a program reads it: its parts as text, each thing that can be used with a short name like `e12`. */
export interface PageReading {
  tabId: string;
  url: string;
  title: string;
  text: string;
}

/** One thing a program does on a page. `ref` is the short name of a part, from the last reading of that page. */
export type PageStep =
  | { do: "click"; ref: string }
  | { do: "type"; ref: string; text: string; enter?: boolean }
  | { do: "select"; ref: string; value: string }
  | { do: "press"; key: string }
  | { do: "scroll"; by: number }
  | { do: "back" | "forward" | "reload" };

/** No page needs more text than this to be read. It only keeps a broken page from filling the memory. */
const MAX_READING_CHARS = 400_000;
const LOAD_TIMEOUT_MS = 30_000;
const STEP_TIMEOUT_MS = 10_000;
const SETTLE_TIMEOUT_MS = 5_000;
const STILL_PICTURE_TRIES = 3;
const STILL_PICTURE_GAP_MS = 300;
const NEW_TAB_TIMEOUT_MS = 10_000;
const PORT_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 10_000;

/**
 * Paperclip gives a program on its own machine free use of its API, unless the program carries one of the marks of an
 * agent's run. The browser gets such a mark, so a page in it, or an agent that steers it, cannot act as the owner by
 * opening Paperclip's local address. (`server/src/middleware/local-agent-process-boundary.ts` in Paperclip 2026.1221.0.)
 */
const AGENT_RUN_MARK = { PAPERCLIP_RUN_ID: "paperclip-plugin-browser" };

/**
 * One real Chromium with one profile.
 *
 * With the real window, Chromium is started the way a person starts it, with a debugging port on this machine's own
 * address, and this class attaches to that port. A browser started like that takes a sign-in at sites that refuse one
 * in a browser a test program started (Google does). The price: the port has no password, so every program on the
 * same machine can use the browser and its logins. Nothing outside the machine can reach it.
 * The port gets a number of its own. Asked to pick one itself (port 0), Chromium takes itself for a test browser.
 *
 * Without the real window the browser is controlled over a pipe (Playwright's default), which no other program can use.
 */
export class BrowserManager {
  private context: BrowserContext | null = null;
  private starting: Promise<void> | null = null;
  private readonly tabs = new Map<string, Page>();
  private readonly ids = new Map<Page, string>();
  private nextTabNumber = 1;
  private activeTabId: string | null = null;
  private cast: Cast | null = null;
  private watching = false;
  private lastError: string | null = null;
  private startedAt: string | null = null;
  private seq = 0;
  private framesSent = 0;
  private bytesSent = 0;
  private lastFrameAt = 0;
  private pendingFrame: string | null = null;
  private frameTimer: NodeJS.Timeout | null = null;
  private stateTimer: NodeJS.Timeout | null = null;
  private titleTimer: NodeJS.Timeout | null = null;
  /** Page titles, as last read from each tab. Reading a title asks the page, so it is done in the background. */
  private readonly titles = new Map<string, string>();
  private inputChain: Promise<void> = Promise.resolve();
  /** Tabs a program works in. They never push themselves in front of what the viewer is looking at. */
  private readonly background = new Set<string>();
  /** Tabs this class asked the browser for, by the browser's own id, each with who waits for it. */
  private readonly asked = new Map<string, (tabId: string) => void>();
  /** Requests for a tab that the browser has not answered yet. */
  private readonly asking = new Set<Promise<unknown>>();
  private browserSession: CDPSession | null = null;
  /** The display the browser's window is on, when the real window is shown. Null for the drawn view. */
  private display: VirtualDisplay | null = null;
  private captureTimer: NodeJS.Timeout | null = null;
  private capturing = false;
  /** With the real window: the browser's own process, and the connection to its debugging port. */
  private child: ChildProcess | null = null;
  private attached: Browser | null = null;
  private displayStopping: Promise<void> | null = null;

  constructor(private readonly options: ManagerOptions) {}

  get running(): boolean {
    return this.context !== null;
  }

  /** True while the browser runs or is on its way up. Such a browser must not be replaced by a second one on the same profile. */
  get alive(): boolean {
    return this.context !== null || this.starting !== null;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private log(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void {
    this.options.log?.(level, message, data);
  }

  state(): BrowserState {
    const { config } = this.options;
    const tabs: TabInfo[] = [];
    for (const [id, page] of this.tabs) {
      const url = safeUrl(page);
      tabs.push({ id, title: this.titles.get(id) || titleFromUrl(url), url, active: id === this.activeTabId });
    }
    return {
      running: this.running,
      starting: this.starting !== null,
      tabs,
      // With the real window the browser itself decides which tab is in front, and does not say which.
      activeTabId: this.activeTabId,
      viewport: { width: config.viewportWidth, height: config.viewportHeight },
      headless: config.window ? false : config.headless,
      window: config.window,
      platform: process.platform,
      error: this.lastError,
      stats: { framesSent: this.framesSent, bytesSent: this.bytesSent, startedAt: this.startedAt },
    };
  }

  /** Start the browser. Calling it again while it runs or starts does nothing. */
  async start(): Promise<void> {
    if (this.context) return;
    if (!this.starting) {
      this.starting = this.launch().finally(() => {
        this.starting = null;
      });
      this.emitStateSoon();
    }
    await this.starting;
  }

  private async launch(): Promise<void> {
    const { config, profileDir } = this.options;
    this.lastError = null;
    try {
      await mkdir(profileDir, { recursive: true, mode: 0o700 });
      const context = config.window
        ? await this.launchWindow()
        : await chromium.launchPersistentContext(profileDir, {
            headless: config.headless,
            viewport: { width: config.viewportWidth, height: config.viewportHeight },
            chromiumSandbox: config.sandbox,
            env: { ...process.env, ...AGENT_RUN_MARK },
            ...(config.executablePath ? { executablePath: config.executablePath } : {}),
          });
      this.context = context;
      this.startedAt = new Date(this.now()).toISOString();
      context.on("page", (page) => {
        const id = this.register(page);
        void this.placeOpenedPage(id, page);
      });
      context.on("close", () => this.onClosed());
      for (const page of context.pages()) this.register(page);
      const first = this.tabs.keys().next().value ?? (await this.openTab());
      const page = this.tabs.get(first);
      if (page && safeUrl(page) === "about:blank" && config.startUrl !== "about:blank") {
        const address = normalizeAddress(config.startUrl);
        if (address) await page.goto(address, { waitUntil: "commit" }).catch((error: unknown) => this.remember(error));
      }
      await this.activateTab(first);
      this.log("info", "browser started", { headless: config.headless, window: config.window, tabs: this.tabs.size });
    } catch (error) {
      this.remember(error);
      await this.closeBrowser(this.context);
      this.context = null;
      this.startedAt = null;
      await this.stopDisplay();
      throw error;
    } finally {
      this.emitStateSoon();
    }
  }

  /**
   * The real window: Chromium started like a person's browser on the display in memory, and a connection to its
   * debugging port. The port is on this machine's own address only, and Chromium picks a free one itself.
   */
  private async launchWindow(): Promise<BrowserContext> {
    const { config, profileDir } = this.options;
    const display = new VirtualDisplay({
      width: config.viewportWidth,
      height: config.viewportHeight,
      folder: displayFolderFor(profileDir),
      log: (level, message, data) => this.log(level, message, data),
    });
    // A worker that died without closing its browser leaves it, and its display, on the profile. Two browsers cannot share one.
    await endProcesses((words) => words.includes(`--user-data-dir=${profileDir}`) && !words.some((word) => word.startsWith("--type=")));
    await endProcesses((words) => /(^|\/)Xvfb$/.test(words[0] ?? "") && words.includes(displayFolderFor(profileDir)));
    await this.displayStopping;
    this.display = display;
    await display.start();
    const port = await freePort();
    const child = spawn(
      config.executablePath || chromium.executablePath(),
      [
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-address=127.0.0.1",
        `--remote-debugging-port=${port}`,
        "--no-first-run",
        "--no-default-browser-check",
        // The key for the saved logins that this plugin has always used, so that earlier logins can still be read.
        "--password-store=basic",
        "--window-position=0,0",
        `--window-size=${config.viewportWidth},${config.viewportHeight}`,
        ...(config.sandbox ? [] : ["--no-sandbox"]),
      ],
      { env: { ...process.env, ...AGENT_RUN_MARK, ...display.env }, stdio: "ignore" },
    );
    this.child = child;
    child.once("error", (error) => this.onChildGone(child, error));
    child.once("exit", () => this.onChildGone(child));
    // The port answers once the browser is up, and says where on it the browser as a whole is reached.
    const end = this.now() + PORT_TIMEOUT_MS;
    let endpoint = "";
    while (!endpoint) {
      if (this.child !== child) throw new Error(this.lastError ?? "The browser closed right after it was started.");
      if (this.now() > end) throw new Error("The browser did not open its port in time.");
      endpoint = await fetch(`http://127.0.0.1:${port}/json/version`)
        .then((answer) => answer.json() as Promise<{ webSocketDebuggerUrl?: unknown }>)
        .then((version) => (typeof version.webSocketDebuggerUrl === "string" ? version.webSocketDebuggerUrl : ""))
        .catch(() => "");
      if (!endpoint) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const browser = await chromium.connectOverCDP(endpoint, { timeout: PORT_TIMEOUT_MS });
    this.attached = browser;
    browser.on("disconnected", () => {
      if (this.attached === browser) this.onClosed();
    });
    const context = browser.contexts()[0];
    if (!context) throw new Error("The browser has no profile to work in.");
    return context;
  }

  /** The browser's process ended: it was closed from its own window, or it broke. */
  private onChildGone(child: ChildProcess, error?: Error): void {
    if (this.child !== child) return;
    this.child = null;
    if (error) this.remember(error);
    this.onClosed();
  }

  /** End the browser so that it writes its profile, logins included. */
  private async closeBrowser(context: BrowserContext | null): Promise<void> {
    const child = this.child;
    if (!child) {
      await context?.close().catch((error: unknown) => this.remember(error));
      return;
    }
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      // Chromium closes cleanly on this signal.
      child.kill("SIGTERM");
      const late = setTimeout(() => child.kill("SIGKILL"), CLOSE_TIMEOUT_MS);
      await gone;
      clearTimeout(late);
    }
    if (this.child === child) this.child = null;
    const attached = this.attached;
    this.attached = null;
    await attached?.close().catch(() => undefined);
  }

  /** Close the browser cleanly, so the profile is written to disk and logins are kept. */
  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const context = this.context;
    if (!context && !this.child) return;
    await this.stopCast();
    this.stopCapture();
    await this.closeBrowser(context);
    this.onClosed();
    await this.stopDisplay();
    this.log("info", "browser stopped");
  }

  /** Stop the display. A second caller waits for the stop that is under way. */
  private stopDisplay(): Promise<void> {
    const display = this.display;
    if (!display) return this.displayStopping ?? Promise.resolve();
    this.display = null;
    this.stopCapture();
    const stopping = display
      .stop()
      .catch((error: unknown) => this.log("warn", "the display did not stop cleanly", { error: plainError(error) }))
      .finally(() => {
        if (this.displayStopping === stopping) this.displayStopping = null;
      });
    this.displayStopping = stopping;
    return stopping;
  }

  private onClosed(): void {
    if (!this.context && this.tabs.size === 0) return;
    this.context = null;
    this.attached = null;
    this.cast = null;
    this.browserSession = null;
    this.tabs.clear();
    this.ids.clear();
    this.titles.clear();
    this.background.clear();
    this.asked.clear();
    // A browser that closed by itself leaves its display behind. Nothing draws on it any more.
    if (this.display) void this.stopDisplay();
    this.activeTabId = null;
    this.startedAt = null;
    this.pendingFrame = null;
    if (this.frameTimer) clearTimeout(this.frameTimer);
    this.frameTimer = null;
    if (this.titleTimer) clearInterval(this.titleTimer);
    this.titleTimer = null;
    this.emitStateSoon();
  }

  private remember(error: unknown): void {
    this.lastError = plainError(error);
    this.log("warn", "browser problem", { error: this.lastError });
  }

  private register(page: Page): string {
    const known = this.ids.get(page);
    if (known) return known;
    const id = `t${this.nextTabNumber++}`;
    this.tabs.set(id, page);
    this.ids.set(page, id);
    page.on("close", () => this.onTabClosed(id));
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      this.titles.delete(id);
      this.emitStateSoon();
    });
    page.on("domcontentloaded", () => void this.readTitle(id, page));
    page.on("load", () => void this.readTitle(id, page));
    this.emitStateSoon();
    return id;
  }

  private onTabClosed(id: string): void {
    const page = this.tabs.get(id);
    if (!page) return;
    this.tabs.delete(id);
    this.ids.delete(page);
    this.titles.delete(id);
    this.background.delete(id);
    if (this.cast?.page === page) this.cast = null;
    if (this.activeTabId === id) {
      this.activeTabId = null;
      const next = [...this.tabs.keys()].pop();
      if (next) void this.activateTab(next).catch(() => undefined);
    }
    this.emitStateSoon();
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw new Error("The browser is not running. Start it first.");
    return this.context;
  }

  private requireTab(tabId?: string | null): { id: string; page: Page } {
    const id = tabId ?? this.activeTabId;
    const page = id ? this.tabs.get(id) : undefined;
    if (!id || !page) throw new Error("That tab is no longer open.");
    return { id, page };
  }

  async openTab(address?: string): Promise<string> {
    this.requireContext();
    let target: string | null = null;
    if (address !== undefined && address.trim() !== "") {
      target = normalizeAddress(address);
      if (!target) throw new Error("That is not a web address.");
    }
    const id = await this.createTab(false);
    await this.activateTab(id);
    if (target && target !== "about:blank") {
      const { page } = this.requireTab(id);
      await page.goto(target, { waitUntil: "commit" }).catch((error: unknown) => this.remember(error));
    }
    this.emitStateSoon();
    return id;
  }

  async closeTab(tabId: string): Promise<void> {
    const { page } = this.requireTab(tabId);
    if (this.tabs.size <= 1) {
      // Closing the last tab would close the whole browser window. Empty the tab instead.
      await page.goto("about:blank").catch((error: unknown) => this.remember(error));
      this.emitStateSoon();
      return;
    }
    await page.close();
  }

  /** A channel to the browser as a whole, over the same pipe. It can ask for a tab that opens behind the others. */
  private async session(): Promise<CDPSession> {
    if (this.browserSession) return this.browserSession;
    const context = this.requireContext();
    const browser = context.browser();
    const anyPage = context.pages()[0];
    if (browser) this.browserSession = await browser.newBrowserCDPSession();
    else if (anyPage) this.browserSession = await context.newCDPSession(anyPage);
    else throw new Error("The browser has no tab to open another one from.");
    return this.browserSession;
  }

  /** The browser's own id of a page. */
  private async targetIdOf(page: Page): Promise<string | null> {
    const context = this.context;
    if (!context) return null;
    const session = await context.newCDPSession(page);
    try {
      const info = (await session.send("Target.getTargetInfo")) as { targetInfo?: { targetId?: string } };
      return info.targetInfo?.targetId ?? null;
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  /**
   * Ask the browser for one more tab and wait until it is there.
   * `background` = it opens behind the tab that is in front, in a real window too.
   */
  private async createTab(background: boolean): Promise<string> {
    const session = await this.session();
    const request = session.send("Target.createTarget", { url: "about:blank", background }) as Promise<{ targetId: string }>;
    const answered = request.catch(() => undefined);
    this.asking.add(answered);
    let targetId: string;
    let arrived: Promise<string>;
    try {
      ({ targetId } = await request);
      arrived = new Promise<string>((resolve) => this.asked.set(targetId, resolve));
    } finally {
      this.asking.delete(answered);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        arrived,
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The browser did not open a new tab.")), NEW_TAB_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this.asked.delete(targetId);
    }
  }

  /**
   * Decide where a new page goes.
   * One this class asked for goes to whoever asked. One that a site opens itself (a sign-in window, a link in a new
   * tab) comes to the front, unless it was opened from a tab a program works in while nobody looks at that tab.
   */
  private async placeOpenedPage(id: string, page: Page): Promise<void> {
    // The browser may tell of the new page before it has answered the request for it.
    await Promise.all([...this.asking]);
    const targetId = await this.targetIdOf(page).catch(() => null);
    const waiting = targetId ? this.asked.get(targetId) : undefined;
    if (waiting) {
      waiting(id);
      return;
    }
    // In a real window the browser shows a new page the way a browser does. There is nothing to place.
    if (this.display) return;
    const opener = await page.opener().catch(() => null);
    const openerId = opener ? this.ids.get(opener) : undefined;
    if (openerId && this.background.has(openerId) && openerId !== this.activeTabId) {
      this.background.add(id);
      return;
    }
    await this.activateTab(id).catch(() => undefined);
  }

  async activateTab(tabId: string): Promise<void> {
    const { id, page } = this.requireTab(tabId);
    await page.bringToFront().catch(() => undefined);
    if (this.display) {
      // The window shows the tab that is in front by itself.
      this.emitStateSoon();
      return;
    }
    this.activeTabId = id;
    if (this.watching) {
      await this.startCast(page);
      // A tab that shows a still page sends no picture by itself. The viewer must not keep seeing the tab it left.
      void this.sendStillPicture(page);
    }
    this.emitStateSoon();
  }

  async navigate(address: string, tabId?: string | null): Promise<void> {
    const target = normalizeAddress(address);
    if (!target) throw new Error("That is not a web address.");
    const { page } = this.requireTab(tabId);
    this.lastError = null;
    await page.goto(target, { waitUntil: "commit" }).catch((error: unknown) => this.remember(error));
    this.emitStateSoon();
  }

  async history(action: HistoryAction, tabId?: string | null): Promise<void> {
    const { page } = this.requireTab(tabId);
    const options = { waitUntil: "commit" as const };
    const step = action === "back" ? page.goBack(options) : action === "forward" ? page.goForward(options) : page.reload(options);
    await step.catch((error: unknown) => this.remember(error));
    this.emitStateSoon();
  }

  // -------------------------------------------------------------------------
  // For programs (an agent's tools). They name their tab, and what they do never takes the viewer's picture away.
  // Unlike the viewer's actions above, a problem here is thrown back to the caller and not shown to the viewer.
  // -------------------------------------------------------------------------

  hasTab(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  /** Open an empty tab behind the one the viewer is looking at. */
  async openBackgroundTab(): Promise<string> {
    const id = await this.createTab(true);
    this.background.add(id);
    // A browser that shows the drawn view and had no tab left needs one in front.
    if (!this.display && !this.activeTabId) await this.activateTab(id);
    return id;
  }

  /** Load an address in a tab and wait until the page can be read. */
  async load(tabId: string, address: string): Promise<void> {
    const target = normalizeAddress(address);
    if (!target) throw new Error("That is not a web address.");
    const { page } = this.requireTab(tabId);
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: LOAD_TIMEOUT_MS });
    this.emitStateSoon();
  }

  async read(tabId: string): Promise<PageReading> {
    const { id, page } = this.requireTab(tabId);
    const text = await page.ariaSnapshot({ mode: "ai", timeout: STEP_TIMEOUT_MS });
    const title = (await page.title().catch(() => "")).slice(0, 200);
    return { tabId: id, url: safeUrl(page), title, text: text.slice(0, MAX_READING_CHARS) };
  }

  async act(tabId: string, step: PageStep): Promise<void> {
    const { page } = this.requireTab(tabId);
    const timeout = STEP_TIMEOUT_MS;
    if ("ref" in step && (await page.getByRef(step.ref).count()) === 0) {
      // Said at once. Without this the browser would wait the whole time limit for a part that is not there.
      throw new Error(`No element is named ${step.ref} in the last reading.`);
    }
    switch (step.do) {
      case "click":
        await page.getByRef(step.ref).click({ timeout });
        break;
      case "type":
        await page.getByRef(step.ref).fill(step.text, { timeout });
        if (step.enter) await page.getByRef(step.ref).press("Enter", { timeout });
        break;
      case "select":
        await page.getByRef(step.ref).selectOption(step.value, { timeout });
        break;
      case "press":
        await page.keyboard.press(step.key);
        break;
      case "scroll": {
        // With the wheel over the middle of the page, as a person would: that also moves a list that scrolls inside
        // its own box, which `window.scrollBy` does not.
        const middle = await page.evaluate(() => ({ x: Math.floor(window.innerWidth / 2), y: Math.floor(window.innerHeight / 2) }));
        await page.mouse.move(middle.x, middle.y);
        await page.mouse.wheel(0, step.by);
        break;
      }
      case "back":
        await page.goBack({ waitUntil: "domcontentloaded", timeout: LOAD_TIMEOUT_MS });
        break;
      case "forward":
        await page.goForward({ waitUntil: "domcontentloaded", timeout: LOAD_TIMEOUT_MS });
        break;
      case "reload":
        await page.reload({ waitUntil: "domcontentloaded", timeout: LOAD_TIMEOUT_MS });
        break;
    }
    // A click may load another page. Give it a moment, so that the next reading shows the result.
    await page.waitForLoadState("domcontentloaded", { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
    this.emitStateSoon();
  }

  /** A picture of what a tab shows, as a JPEG. */
  async picture(tabId: string): Promise<Buffer> {
    const { page } = this.requireTab(tabId);
    return page.screenshot({ type: "jpeg", quality: 70, timeout: STEP_TIMEOUT_MS });
  }

  /** Replay pointer and keyboard input on the active tab, in the order it was made. */
  input(events: InputEvent[]): Promise<void> {
    const run = this.inputChain.then(() => this.replay(events));
    this.inputChain = run.catch(() => undefined);
    return run;
  }

  private async replay(events: InputEvent[]): Promise<void> {
    if (this.display) {
      // The real window takes the pointer and the keys like a screen with a mouse and a keyboard would.
      await this.display.input(events);
      return;
    }
    const { page } = this.requireTab();
    for (const event of events) {
      switch (event.kind) {
        case "mouse":
          if (event.action === "move") await page.mouse.move(event.x, event.y);
          else {
            await page.mouse.move(event.x, event.y);
            const options = { button: event.button ?? "left", clickCount: event.clickCount ?? 1 };
            if (event.action === "down") await page.mouse.down(options);
            else await page.mouse.up(options);
          }
          break;
        case "wheel":
          await page.mouse.move(event.x, event.y);
          await page.mouse.wheel(event.deltaX, event.deltaY);
          break;
        case "key":
          if (event.action === "down") await page.keyboard.down(event.key);
          else await page.keyboard.up(event.key);
          break;
        case "text":
          await page.keyboard.type(event.text);
          break;
        case "paste":
          await page.keyboard.insertText(event.text);
          break;
      }
    }
  }

  /**
   * A viewer is looking. Pictures are only made while somebody looks:
   * making and sending them costs processor time, and nobody would see them.
   */
  async watch(): Promise<void> {
    this.watching = true;
    this.emit({ type: "state", state: this.state() });
    if (this.context && this.display) {
      this.startCapture();
      await this.sendDisplayPicture(true);
      return;
    }
    if (!this.context || !this.activeTabId) return;
    const { page } = this.requireTab();
    await this.startCast(page);
    await this.sendStillPicture(page);
    if (!this.titleTimer) {
      // A page can change its title without any event. Look for that while somebody watches.
      this.titleTimer = setInterval(() => {
        for (const [id, tab] of this.tabs) void this.readTitle(id, tab);
      }, 2_000);
      this.titleTimer.unref();
    }
  }

  /** Nobody is looking any more. The browser keeps running. */
  async unwatch(): Promise<void> {
    this.watching = false;
    if (this.titleTimer) clearInterval(this.titleTimer);
    this.titleTimer = null;
    this.stopCapture();
    await this.stopCast();
  }

  /** With the real window: look at the display so many times a second and send a picture when it changed. */
  private startCapture(): void {
    if (this.captureTimer) return;
    this.captureTimer = setInterval(() => void this.sendDisplayPicture(false), Math.round(1000 / this.options.config.maxFps));
    this.captureTimer.unref();
  }

  private stopCapture(): void {
    if (this.captureTimer) clearInterval(this.captureTimer);
    this.captureTimer = null;
  }

  private async sendDisplayPicture(always: boolean): Promise<void> {
    const display = this.display;
    if (!display || this.capturing) return;
    this.capturing = true;
    try {
      const picture = await display.picture(this.options.config.jpegQuality, always);
      if (picture && this.watching && this.display === display) this.sendFrame(picture.toString("base64"));
    } catch (error) {
      this.log("info", "no picture of the display", { error: plainError(error) });
    } finally {
      this.capturing = false;
    }
  }

  private async startCast(page: Page): Promise<void> {
    if (this.cast?.page === page) return;
    await this.stopCast();
    const context = this.requireContext();
    const { config } = this.options;
    const session = await context.newCDPSession(page);
    const cast: Cast = { page, session };
    this.cast = cast;
    session.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
      void session.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
      if (this.cast === cast) this.offerFrame(frame.data);
    });
    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: config.jpegQuality,
      maxWidth: config.viewportWidth,
      maxHeight: config.viewportHeight,
      everyNthFrame: 1,
    });
  }

  private async stopCast(): Promise<void> {
    const cast = this.cast;
    this.cast = null;
    this.pendingFrame = null;
    if (this.frameTimer) clearTimeout(this.frameTimer);
    this.frameTimer = null;
    if (!cast) return;
    await cast.session.send("Page.stopScreencast").catch(() => undefined);
    await cast.session.detach().catch(() => undefined);
  }

  /**
   * The browser only sends a picture when the page changes. A new viewer needs one right away.
   *
   * A tab that has just come to the front, or is still loading, sometimes cannot be pictured yet. Then it is tried
   * again. A picture that does not come is no problem of the browser, so the viewer is not shown an error for it:
   * the next change of the page brings a picture anyway.
   */
  private async sendStillPicture(page: Page): Promise<void> {
    for (let attempt = 1; attempt <= STILL_PICTURE_TRIES; attempt += 1) {
      if (this.cast?.page !== page) return;
      try {
        const picture = await page.screenshot({ type: "jpeg", quality: this.options.config.jpegQuality, timeout: STEP_TIMEOUT_MS });
        if (this.cast?.page === page) this.sendFrame(picture.toString("base64"));
        return;
      } catch (error) {
        if (attempt === STILL_PICTURE_TRIES) this.log("info", "no still picture of a tab", { error: plainError(error) });
        else await new Promise((resolve) => setTimeout(resolve, STILL_PICTURE_GAP_MS));
      }
    }
  }

  /** Hold pictures back so that no more than `maxFps` leave per second. The newest one always wins. */
  private offerFrame(data: string): void {
    const gap = 1000 / this.options.config.maxFps;
    const wait = this.lastFrameAt + gap - this.now();
    if (wait <= 0 && !this.frameTimer) {
      this.sendFrame(data);
      return;
    }
    this.pendingFrame = data;
    if (!this.frameTimer) {
      this.frameTimer = setTimeout(() => {
        this.frameTimer = null;
        const pending = this.pendingFrame;
        this.pendingFrame = null;
        if (pending) this.sendFrame(pending);
      }, Math.max(0, wait));
    }
  }

  private sendFrame(data: string): void {
    const tabId = this.display ? "window" : this.activeTabId;
    if (!tabId) return;
    const { config } = this.options;
    this.lastFrameAt = this.now();
    this.framesSent += 1;
    this.bytesSent += Math.floor((data.length * 3) / 4);
    const frame: FrameEvent = {
      type: "frame",
      seq: ++this.seq,
      tabId,
      width: config.viewportWidth,
      height: config.viewportHeight,
      data,
      sentAt: this.lastFrameAt,
    };
    this.emit(frame);
  }

  private emit(event: LiveEvent): void {
    try {
      this.options.emit(event);
    } catch (error) {
      this.log("warn", "could not send a live event", { error: plainError(error) });
    }
  }

  /** Many small changes in a row (a page loading) become one update of the tab list. */
  private emitStateSoon(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      this.emit({ type: "state", state: this.state() });
    }, 120);
    this.stateTimer.unref();
  }

  /** Read one tab's title and tell the viewers when it changed. */
  private async readTitle(id: string, page: Page): Promise<void> {
    try {
      const title = (await page.title()).slice(0, 200);
      if (this.tabs.get(id) !== page || this.titles.get(id) === title) return;
      this.titles.set(id, title);
      this.emitStateSoon();
    } catch {
      // The page was closing or loading. The next read will get it.
    }
  }
}

function safeUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

function titleFromUrl(url: string): string {
  if (!url || url === "about:blank") return "New tab";
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function processLives(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A port on this machine's own address that nothing uses right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("No free port for the browser."))));
    });
  });
}

/**
 * End the processes on this machine whose command line `isOurs` says yes to, and wait until they are gone.
 * It is asked only about command lines that name this plugin's own profile folder or display folder.
 */
async function endProcesses(isOurs: (words: string[]) => boolean): Promise<void> {
  const found: number[] = [];
  for (const name of await readdir("/proc").catch(() => [] as string[])) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const words = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (words[0] && isOurs(words)) found.push(pid);
  }
  const signal = (how: NodeJS.Signals) => {
    for (const pid of found) {
      try {
        process.kill(pid, how);
      } catch {
        // Gone already, or not ours to end.
      }
    }
  };
  if (found.length === 0) return;
  signal("SIGTERM");
  for (let tries = 0; tries < CLOSE_TIMEOUT_MS / 100 && found.some(processLives); tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  if (found.some(processLives)) {
    signal("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

export function plainError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright adds a long call log after the first line. The first line says what went wrong.
  return (message.split("\n")[0] ?? message).slice(0, 300);
}
