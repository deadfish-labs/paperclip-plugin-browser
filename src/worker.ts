import { definePlugin, runWorker, type PluginContext } from "@paperclipai/plugin-sdk";
import { missingPrograms } from "./browser/display.js";
import { BrowserManager, plainError } from "./browser/manager.js";
import { configProblems, profileDirFor, resolveConfig, type BrowserConfig } from "./config.js";
import { ACTION_KEYS, DATA_KEYS, POLL_WAIT_MS, WATCH_TIMEOUT_MS } from "./constants.js";
import { LiveHub } from "./hub.js";
import type { BrowserState, HistoryAction, InputEvent } from "./protocol.js";
import { APP_SLUG, TOOLS, newToolMemory, runTool, type ToolMemory } from "./tools.js";

interface Entry {
  manager: BrowserManager;
  hub: LiveHub;
  config: BrowserConfig;
  /** What the agents' tools remember: whose tab is whose. It belongs to one run of the browser, as tab ids do. */
  tools: ToolMemory;
  /** When a viewer last asked for news. 0 = nobody is watching. */
  lastWatchAt: number;
  /** A person pressed Stop. The agents' tools then leave the browser stopped until a person starts it again. */
  heldStopped: boolean;
}

/** Starts that are on their way, one per company. A second caller waits for the first one instead of starting a second browser on the same profile. */
const starts = new Map<string, Promise<Entry>>();

/** One browser per company. A company's browser is made the first time somebody asks for it. */
const browsers = new Map<string, Entry>();
let watchTimer: NodeJS.Timeout | null = null;

function companyOf(params: Record<string, unknown>): string {
  const companyId = params.companyId;
  if (typeof companyId !== "string" || companyId.trim() === "") throw new Error("companyId is required.");
  return companyId;
}

function stringOf(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string") throw new Error(`${key} is required.`);
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

async function makeManager(ctx: PluginContext, companyId: string, hub: LiveHub): Promise<{ manager: BrowserManager; config: BrowserConfig; tools: ToolMemory }> {
  const config = resolveConfig(await ctx.config.get(companyId));
  const manager = new BrowserManager({
    profileDir: profileDirFor(config, companyId),
    config,
    emit: (event) => hub.publish(event),
    log: (level, message, data) => ctx.logger[level](message, data),
  });
  return { manager, config, tools: newToolMemory() };
}

/** The company's browser, started if it was stopped. Settings are read when the browser starts, so a stopped browser picks up changed settings. */
async function runningEntry(ctx: PluginContext, companyId: string): Promise<Entry> {
  const onItsWay = starts.get(companyId);
  if (onItsWay) return onItsWay;
  const start = (async () => {
    const entry = await entryFor(ctx, companyId);
    // A browser that is still starting counts as there: replacing it would start a second one on the same profile.
    if (!entry.manager.alive) Object.assign(entry, await makeManager(ctx, companyId, entry.hub));
    await entry.manager.start();
    return entry;
  })();
  starts.set(companyId, start);
  try {
    return await start;
  } finally {
    if (starts.get(companyId) === start) starts.delete(companyId);
  }
}

async function entryFor(ctx: PluginContext, companyId: string): Promise<Entry> {
  const existing = browsers.get(companyId);
  if (existing) return existing;
  const hub = new LiveHub();
  const entry: Entry = { ...(await makeManager(ctx, companyId, hub)), hub, lastWatchAt: 0, heldStopped: false };
  browsers.set(companyId, entry);
  return entry;
}

function stoppedState(config: BrowserConfig): BrowserState {
  return {
    running: false,
    starting: false,
    tabs: [],
    activeTabId: null,
    viewport: { width: config.viewportWidth, height: config.viewportHeight },
    headless: config.window ? false : config.headless,
    window: config.window,
    byHand: false,
    byHandEndsAt: null,
    platform: process.platform,
    error: null,
    stats: { framesSent: 0, bytesSent: 0, startedAt: null },
  };
}

/** Stop making pictures for companies whose last viewer went away (a closed tab, a lost connection). */
function sweepWatchers(): void {
  const now = Date.now();
  for (const entry of browsers.values()) {
    if (entry.lastWatchAt !== 0 && now - entry.lastWatchAt > WATCH_TIMEOUT_MS) {
      entry.lastWatchAt = 0;
      void entry.manager.unwatch().catch(() => undefined);
    }
  }
}

const VALID_HISTORY: readonly HistoryAction[] = ["back", "forward", "reload"];

function wholeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function parseInput(value: unknown): InputEvent[] {
  if (!Array.isArray(value)) throw new Error("events must be a list.");
  if (value.length > 500) throw new Error("Too many input events in one call.");
  const events: InputEvent[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const number = (key: string) => (typeof item[key] === "number" && Number.isFinite(item[key]) ? (item[key] as number) : 0);
    if (item.kind === "mouse" && (item.action === "move" || item.action === "down" || item.action === "up")) {
      const button = item.button === "middle" || item.button === "right" ? item.button : "left";
      const clickCount = Math.min(3, Math.max(1, Math.round(number("clickCount")) || 1));
      events.push({ kind: "mouse", action: item.action, x: number("x"), y: number("y"), button, clickCount });
    } else if (item.kind === "wheel") {
      events.push({ kind: "wheel", x: number("x"), y: number("y"), deltaX: number("deltaX"), deltaY: number("deltaY") });
    } else if (item.kind === "key" && (item.action === "down" || item.action === "up") && typeof item.key === "string" && item.key.length <= 32) {
      events.push({ kind: "key", action: item.action, key: item.key });
    } else if ((item.kind === "text" || item.kind === "paste") && typeof item.text === "string" && item.text.length <= 100_000) {
      events.push({ kind: item.kind, text: item.text });
    }
  }
  return events;
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.data.register(DATA_KEYS.state, async (params) => {
      const companyId = companyOf(params);
      const entry = browsers.get(companyId);
      if (entry) return entry.manager.state();
      return stoppedState(resolveConfig(await ctx.config.get(companyId)));
    });

    ctx.actions.register(ACTION_KEYS.start, async (params) => {
      const entry = await runningEntry(ctx, companyOf(params));
      entry.heldStopped = false;
      entry.lastWatchAt = Date.now();
      await entry.manager.watch();
      return entry.manager.state();
    });

    ctx.actions.register(ACTION_KEYS.stop, async (params) => {
      const entry = browsers.get(companyOf(params));
      if (!entry) return { ok: true };
      entry.heldStopped = true;
      await entry.manager.stop();
      return entry.manager.state();
    });

    // A person takes the window to sign in. Until it is given back, the browser has nothing an agent could steer it with.
    ctx.actions.register(ACTION_KEYS.byHand, async (params) => {
      const companyId = companyOf(params);
      await starts.get(companyId)?.catch(() => undefined);
      const entry = await entryFor(ctx, companyId);
      // Settings are read when the browser starts. A stopped browser picks up changed ones here too.
      if (!entry.manager.alive) Object.assign(entry, await makeManager(ctx, companyId, entry.hub));
      entry.heldStopped = false;
      entry.lastWatchAt = Date.now();
      await entry.manager.watch();
      await entry.manager.startByHand();
      return entry.manager.state();
    });

    ctx.actions.register(ACTION_KEYS.giveBack, async (params) => {
      const entry = browsers.get(companyOf(params));
      if (!entry) return { ok: true };
      await entry.manager.endByHand();
      return entry.manager.state();
    });

    // The page asks "anything new?" and the answer waits until there is a new picture or a changed tab list.
    ctx.actions.register(ACTION_KEYS.poll, async (params) => {
      const companyId = companyOf(params);
      const entry = await entryFor(ctx, companyId);
      const newViewer = entry.lastWatchAt === 0 || params.fresh === true;
      entry.lastWatchAt = Date.now();
      // A new viewer has no picture yet: start making pictures and send one right away.
      if (newViewer) await entry.manager.watch().catch((error: unknown) => ctx.logger.warn("could not start the live picture", { error: plainError(error) }));
      const waitMs = Math.min(POLL_WAIT_MS, wholeNumber(params.waitMs, POLL_WAIT_MS));
      const result = await entry.hub.poll(wholeNumber(params.afterSeq, 0), wholeNumber(params.afterStateVersion, 0), waitMs);
      entry.lastWatchAt = Date.now();
      return result;
    });

    ctx.actions.register(ACTION_KEYS.openTab, async (params) => {
      const entry = await entryFor(ctx, companyOf(params));
      const tabId = await entry.manager.openTab(optionalString(params, "url"));
      return { tabId };
    });

    ctx.actions.register(ACTION_KEYS.closeTab, async (params) => {
      const entry = await entryFor(ctx, companyOf(params));
      await entry.manager.closeTab(stringOf(params, "tabId"));
      return { ok: true };
    });

    ctx.actions.register(ACTION_KEYS.activateTab, async (params) => {
      const entry = await entryFor(ctx, companyOf(params));
      await entry.manager.activateTab(stringOf(params, "tabId"));
      return { ok: true };
    });

    ctx.actions.register(ACTION_KEYS.navigate, async (params) => {
      const entry = await entryFor(ctx, companyOf(params));
      await entry.manager.navigate(stringOf(params, "url"), optionalString(params, "tabId"));
      return { ok: true };
    });

    ctx.actions.register(ACTION_KEYS.history, async (params) => {
      const entry = await entryFor(ctx, companyOf(params));
      const action = params.action as HistoryAction;
      if (!VALID_HISTORY.includes(action)) throw new Error("action must be back, forward or reload.");
      await entry.manager.history(action, optionalString(params, "tabId"));
      return { ok: true };
    });

    ctx.actions.register(ACTION_KEYS.input, async (params) => {
      const entry = browsers.get(companyOf(params));
      if (!entry || !entry.manager.running) return { ok: false };
      await entry.manager.input(parseInput(params.events));
      return { ok: true };
    });

    // The agents' tools. An agent that needs the browser gets it started; nobody has to press Start first.
    for (const tool of TOOLS) {
      ctx.connectors.register(APP_SLUG, tool.name, async (params, run) => {
        if (browsers.get(run.companyId)?.heldStopped) {
          return { content: "Problem: a person stopped the browser. It stays stopped until a person presses Start on the Browser page." };
        }
        if (browsers.get(run.companyId)?.manager.byHand) {
          return { content: "Problem: the owner is signing in by hand in the browser right now. No tool works until he gives the window back, within 20 minutes at most. Do other work first, or say so on your task." };
        }
        let entry: Entry;
        try {
          entry = await runningEntry(ctx, run.companyId);
        } catch (error) {
          return { content: `Problem: the browser could not start. ${plainError(error)}` };
        }
        return { content: await runTool(tool.name, params, { agentId: run.agentId, runId: run.runId }, entry.manager, entry.tools) };
      });
    }

    watchTimer = setInterval(sweepWatchers, 5_000);
    watchTimer.unref();
    ctx.logger.info("browser plugin ready");
  },

  async onHealth() {
    const running = [...browsers.values()].filter((entry) => entry.manager.running).length;
    return {
      status: "ok",
      message: running === 0 ? "No browser is running." : `${running} browser${running === 1 ? " is" : "s are"} running.`,
      details: { running },
    };
  },

  async onValidateConfig(config) {
    const errors = configProblems(config);
    const warnings: string[] = [];
    if (config.window === true) {
      if (process.platform !== "linux") errors.push("The real browser window works on Linux only.");
      else if (missingPrograms().length > 0) errors.push(`The real browser window needs these programs on the machine: ${missingPrograms().join(", ")}. On Debian: apt-get install xvfb xdotool xclip.`);
    }
    if (config.sandbox === false) warnings.push("Chromium's own sandbox is off. A web page that breaks out of the browser can then reach this machine.");
    return { ok: errors.length === 0, errors, warnings };
  },

  /** Paperclip gives a worker a few seconds to finish. Closing the browser cleanly is what keeps the logins. */
  async onShutdown() {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = null;
    const closing = [...browsers.values()].map((entry) => entry.manager.stop().catch((error: unknown) => plainError(error)));
    browsers.clear();
    await Promise.all(closing);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
