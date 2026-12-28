import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { normalizeAddress, type BrowserConfig } from "../config.js";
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

  constructor(private readonly options: ManagerOptions) {}

  get running(): boolean {
    return this.context !== null;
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
      activeTabId: this.activeTabId,
      viewport: { width: config.viewportWidth, height: config.viewportHeight },
      headless: config.headless,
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
      const context = await chromium.launchPersistentContext(profileDir, {
        headless: config.headless,
        viewport: { width: config.viewportWidth, height: config.viewportHeight },
        chromiumSandbox: config.sandbox,
        ...(config.executablePath ? { executablePath: config.executablePath } : {}),
      });
      this.context = context;
      this.startedAt = new Date(this.now()).toISOString();
      context.on("page", (page) => {
        const id = this.register(page);
        // A page that a site opens itself (a sign-in window, a link in a new tab) comes to the front.
        void this.activateTab(id).catch(() => undefined);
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
      this.log("info", "browser started", { headless: config.headless, tabs: this.tabs.size });
    } catch (error) {
      this.remember(error);
      await this.context?.close().catch(() => undefined);
      this.context = null;
      this.startedAt = null;
      throw error;
    } finally {
      this.emitStateSoon();
    }
  }

  /** Close the browser cleanly, so the profile is written to disk and logins are kept. */
  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const context = this.context;
    if (!context) return;
    await this.stopCast();
    await context.close().catch((error: unknown) => this.remember(error));
    this.onClosed();
    this.log("info", "browser stopped");
  }

  private onClosed(): void {
    if (!this.context && this.tabs.size === 0) return;
    this.context = null;
    this.cast = null;
    this.tabs.clear();
    this.ids.clear();
    this.titles.clear();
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
    const context = this.requireContext();
    let target: string | null = null;
    if (address !== undefined && address.trim() !== "") {
      target = normalizeAddress(address);
      if (!target) throw new Error("That is not a web address.");
    }
    const page = await context.newPage();
    const id = this.register(page);
    await this.activateTab(id);
    if (target && target !== "about:blank") {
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

  async activateTab(tabId: string): Promise<void> {
    const { id, page } = this.requireTab(tabId);
    this.activeTabId = id;
    await page.bringToFront().catch(() => undefined);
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

  /** Replay pointer and keyboard input on the active tab, in the order it was made. */
  input(events: InputEvent[]): Promise<void> {
    const run = this.inputChain.then(() => this.replay(events));
    this.inputChain = run.catch(() => undefined);
    return run;
  }

  private async replay(events: InputEvent[]): Promise<void> {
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
    await this.stopCast();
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

  /** The browser only sends a picture when the page changes. A new viewer needs one right away. */
  private async sendStillPicture(page: Page): Promise<void> {
    try {
      const picture = await page.screenshot({ type: "jpeg", quality: this.options.config.jpegQuality });
      if (this.cast?.page === page) this.sendFrame(picture.toString("base64"));
    } catch (error) {
      this.remember(error);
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
    const tabId = this.activeTabId;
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

export function plainError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright adds a long call log after the first line. The first line says what went wrong.
  return (message.split("\n")[0] ?? message).slice(0, 300);
}
