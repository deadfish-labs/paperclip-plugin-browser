import { spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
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
/** A person who took the window to sign in gets it for this long. Then it goes back to the agents by itself. */
export const BY_HAND_LIMIT_MS = 20 * 60_000;
const BY_HAND_START_MS = 1_500;
const BY_HAND_CLOSE_MS = 10_000;

/**
 * Paperclip gives a program on its own machine free use of its API, unless the program carries one of the marks of an
 * agent's run. The browser gets such a mark, so a page in it, or an agent that steers it, cannot act as the owner by
 * opening Paperclip's local address. (`server/src/middleware/local-agent-process-boundary.ts` in Paperclip 2026.1221.0.)
 */
const AGENT_RUN_MARK = { PAPERCLIP_RUN_ID: "paperclip-plugin-browser" };

/**
 * One real Chromium with one profile.
 *
 * The browser is controlled over a pipe (Playwright's default), never over a TCP debugging port:
 * other programs on the same machine can reach every local port, and a debugging port has no password.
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
  /** True from the moment a person takes the window until it is given back. No program gets the browser then. */
  private handed = false;
  /** The browser as a person's own: the same program on the same profile, with no channel to steer it. */
  private hand: ChildProcess | null = null;
  private handEndsAt: number | null = null;
  private handTimer: NodeJS.Timeout | null = null;
  /** The browser is being closed to start it the other way. Its display stays. */
  private keepDisplay = false;
  private closingHand = false;
  /** The pages that were open when the person took the window. They open again on both sides of the change. */
  private handTabs: string[] = [];
  private handTurn: Promise<void> = Promise.resolve();

  constructor(private readonly options: ManagerOptions) {}

  get running(): boolean {
    return this.context !== null || this.hand !== null;
  }

  /** True while the browser runs or is on its way up. Such a browser must not be replaced by a second one on the same profile. */
  get alive(): boolean {
    return this.context !== null || this.starting !== null || this.handed;
  }

  /** True while a person has the window to themselves. No tool of an agent works then. */
  get byHand(): boolean {
    return this.handed;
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
      starting: this.starting !== null || (this.handed && this.hand === null),
      tabs,
      // With the real window the browser itself decides which tab is in front, and does not say which.
      activeTabId: this.activeTabId,
      viewport: { width: config.viewportWidth, height: config.viewportHeight },
      headless: config.window ? false : config.headless,
      window: config.window,
      byHand: this.handed,
      byHandEndsAt: this.handed && this.handEndsAt ? new Date(this.handEndsAt).toISOString() : null,
      platform: process.platform,
      error: this.lastError,
      stats: { framesSent: this.framesSent, bytesSent: this.bytesSent, startedAt: this.startedAt },
    };
  }

  /** Start the browser. Calling it again while it runs or starts, or while a person has the window, does nothing. */
  async start(): Promise<void> {
    if (this.context || this.handed) return;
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
      if (config.window) await this.startDisplay();
      const context = await chromium.launchPersistentContext(profileDir, {
        headless: config.window ? false : config.headless,
        // With the real window a page is as large as the window makes it, like in any browser.
        viewport: config.window ? null : { width: config.viewportWidth, height: config.viewportHeight },
        chromiumSandbox: config.sandbox,
        env: { ...process.env, ...AGENT_RUN_MARK, ...(this.display?.env ?? {}) },
        ...(config.window ? { args: ["--window-position=0,0", `--window-size=${config.viewportWidth},${config.viewportHeight}`] } : {}),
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
      await this.context?.close().catch(() => undefined);
      this.context = null;
      this.startedAt = null;
      await this.stopDisplay();
      throw error;
    } finally {
      this.emitStateSoon();
    }
  }

  /** Close the browser cleanly, so the profile is written to disk and logins are kept. */
  async stop(): Promise<void> {
    if (this.handed) {
      await this.inHandTurn(async () => {
        await this.closeHand();
        this.handed = false;
        await this.stopDisplay();
        this.emitStateSoon();
        this.log("info", "browser stopped");
      });
      return;
    }
    if (this.starting) await this.starting.catch(() => undefined);
    const context = this.context;
    if (!context) return;
    await this.stopCast();
    this.stopCapture();
    await context.close().catch((error: unknown) => this.remember(error));
    this.onClosed();
    await this.stopDisplay();
    this.log("info", "browser stopped");
  }

  private async startDisplay(): Promise<VirtualDisplay> {
    if (this.display) return this.display;
    const { config, profileDir } = this.options;
    const display = new VirtualDisplay({
      width: config.viewportWidth,
      height: config.viewportHeight,
      folder: displayFolderFor(profileDir),
      log: (level, message, data) => this.log(level, message, data),
    });
    this.display = display;
    await display.start();
    return display;
  }

  private inHandTurn(work: () => Promise<void>): Promise<void> {
    const run = this.handTurn.then(work);
    this.handTurn = run.catch(() => undefined);
    return run;
  }

  /**
   * Give the window to a person alone, to sign in.
   *
   * Some sites, Google among them, refuse a sign-in in a browser that a program steers. So the steered browser is
   * closed, and the same program is started on the same profile the way a person starts a browser: with no pipe and
   * no port, so that nothing can steer it. Only the display's pointer and keys reach it, and those are the viewer's.
   * No tool of an agent works until the window is given back. Nothing is hidden from a site: while a person has the
   * window no program steers it, and the steered browser that follows tells every site so, as before.
   */
  startByHand(): Promise<void> {
    return this.inHandTurn(async () => {
      if (this.handed) return;
      const { config, profileDir } = this.options;
      if (!config.window) throw new Error("Signing in by hand needs the real browser window. Switch it on in the plugin's settings.");
      if (this.starting) await this.starting.catch(() => undefined);
      this.handed = true;
      this.lastError = null;
      try {
        const context = this.context;
        this.handTabs = [...this.tabs.values()].map(safeUrl).filter((url) => /^https?:\/\//.test(url));
        if (context) {
          this.keepDisplay = true;
          await this.stopCast();
          await context.close().catch((error: unknown) => this.remember(error));
          this.onClosed();
        }
        await mkdir(profileDir, { recursive: true, mode: 0o700 });
        const display = await this.startDisplay();
        const child = spawn(
          config.executablePath || chromium.executablePath(),
          [
            `--user-data-dir=${profileDir}`,
            "--no-first-run",
            "--no-default-browser-check",
            // The same key for the saved logins as the steered browser uses, so that each can read what the other wrote.
            "--password-store=basic",
            "--window-position=0,0",
            `--window-size=${config.viewportWidth},${config.viewportHeight}`,
            ...(config.sandbox ? [] : ["--no-sandbox"]),
            ...this.handTabs,
          ],
          { env: { ...process.env, ...AGENT_RUN_MARK, ...display.env }, stdio: "ignore" },
        );
        this.hand = child;
        child.once("error", (error) => this.onHandGone(child, error));
        child.once("exit", () => this.onHandGone(child));
        await new Promise((resolve) => setTimeout(resolve, BY_HAND_START_MS));
        if (this.hand !== child) throw new Error(this.lastError ?? "The browser closed right after it was started for the sign-in.");
        this.startedAt = new Date(this.now()).toISOString();
        this.handEndsAt = this.now() + BY_HAND_LIMIT_MS;
        this.handTimer = setTimeout(() => {
          this.log("info", "the time for the sign-in by hand is over");
          void this.endByHand().catch((error: unknown) => this.remember(error));
        }, BY_HAND_LIMIT_MS);
        this.handTimer.unref();
        if (this.watching) {
          this.startCapture();
          await this.sendDisplayPicture(true);
        }
        this.log("info", "the window is a person's now, for a sign-in");
      } catch (error) {
        this.remember(error);
        await this.closeHand();
        this.handed = false;
        await this.stopDisplay();
        throw error;
      } finally {
        this.keepDisplay = false;
        this.emitStateSoon();
      }
    });
  }

  /** Give the window back: the person's browser closes cleanly, which writes the logins, and the steered one starts. */
  endByHand(): Promise<void> {
    return this.inHandTurn(async () => {
      if (!this.handed) return;
      await this.closeHand();
      this.handed = false;
      this.emitStateSoon();
      this.log("info", "the window is given back");
      await this.start();
      const first = this.tabs.keys().next().value;
      const again = this.handTabs.filter((address) => !isSignInPage(address));
      this.handTabs = [];
      for (const [index, address] of again.entries()) {
        try {
          if (index === 0 && first) await this.navigate(address, first);
          else await this.openTab(address);
        } catch (error) {
          this.log("info", "a page was not opened again", { error: plainError(error) });
        }
      }
      if (this.watching) await this.watch();
    });
  }

  /** The person's browser ended without being asked to: it broke, or the person closed it from its own menu. */
  private onHandGone(child: ChildProcess, error?: Error): void {
    if (this.hand !== child) return;
    // The time limit is set once the start is over. Before that, `startByHand` itself deals with a browser that went away.
    const wasUp = this.handEndsAt !== null;
    this.hand = null;
    if (error) this.remember(error);
    if (this.handTimer) clearTimeout(this.handTimer);
    this.handTimer = null;
    this.handEndsAt = null;
    this.startedAt = null;
    this.emitStateSoon();
    // A window that is gone means the person is done. The agents get their browser back.
    if (wasUp && !this.closingHand) void this.endByHand().catch((problem: unknown) => this.remember(problem));
  }

  private async closeHand(): Promise<void> {
    if (this.handTimer) clearTimeout(this.handTimer);
    this.handTimer = null;
    this.handEndsAt = null;
    const child = this.hand;
    if (!child) return;
    this.closingHand = true;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        // Chromium closes cleanly on this signal and writes the profile, logins included.
        child.kill("SIGTERM");
        const late = setTimeout(() => child.kill("SIGKILL"), BY_HAND_CLOSE_MS);
        await gone;
        clearTimeout(late);
      }
    } finally {
      this.hand = null;
      this.startedAt = null;
      this.closingHand = false;
    }
  }

  private async stopDisplay(): Promise<void> {
    const display = this.display;
    this.display = null;
    this.stopCapture();
    await display?.stop().catch((error: unknown) => this.log("warn", "the display did not stop cleanly", { error: plainError(error) }));
  }

  private onClosed(): void {
    if (!this.context && this.tabs.size === 0) return;
    this.context = null;
    this.cast = null;
    this.browserSession = null;
    this.tabs.clear();
    this.ids.clear();
    this.titles.clear();
    this.background.clear();
    this.asked.clear();
    // A browser that closed by itself leaves its display behind. Nothing draws on it any more.
    if (this.display && !this.keepDisplay) void this.stopDisplay();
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
    if (this.display && (this.context || this.hand)) {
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

/** A page of a sign-in that was under way. Opening it again would only show the old try. */
export function isSignInPage(address: string): boolean {
  try {
    const url = new URL(address);
    return /^(accounts|login|signin|auth|sso|id)\./i.test(url.hostname) || /(sign-?in|log-?in|oauth|sso)/i.test(url.pathname);
  } catch {
    return false;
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

export function plainError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright adds a long call log after the first line. The first line says what went wrong.
  return (message.split("\n")[0] ?? message).slice(0, 300);
}
