import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  useHostLocation,
  useHostNavigation,
  usePluginAction,
  usePluginData,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import { ACTION_KEYS, DATA_KEYS, PAGE_ROUTE } from "../constants.js";
import { toPagePoint } from "../geometry.js";
import { keyToInput, textToInput } from "../keys.js";
import type { BrowserState, MouseButton, TabInfo } from "../protocol.js";
import { LiveMeter, useInputSender, useLivePoll, type LiveNumbers } from "./live.js";
import { announceMenuEntry, createMenuMount, isMenuEntryShown, placeMenuMount, subscribeMenuEntry } from "./menu.js";

// ---------------------------------------------------------------------------
// Looks. Colours come from Paperclip's own theme, so the page follows light and dark mode.
// ---------------------------------------------------------------------------

const border = "1px solid var(--border)";

const pageStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "8px",
  minHeight: "420px",
  boxSizing: "border-box",
};

/** Room left under the page, so it does not touch the edge of the window. */
const BOTTOM_GAP = 28;

/**
 * Make the page as tall as the room under its top edge.
 * Paperclip decides how much sits above a plugin page (its header, a back link), so the height is measured, not guessed.
 */
function useFillHeight(ref: { current: HTMLElement | null }): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    function measure() {
      const element = ref.current;
      if (!element) return;
      setHeight(Math.max(420, Math.floor(window.innerHeight - element.getBoundingClientRect().top - BOTTOM_GAP)));
    }
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [ref]);
  return height;
}

const rowStyle: CSSProperties = { display: "flex", alignItems: "center", gap: "6px", minWidth: 0 };

const buttonStyle: CSSProperties = {
  appearance: "none",
  border,
  borderRadius: "8px",
  background: "transparent",
  color: "inherit",
  padding: "6px 10px",
  fontSize: "13px",
  lineHeight: "18px",
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const primaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  background: "var(--foreground)",
  color: "var(--background)",
  borderColor: "var(--foreground)",
};

const iconButtonStyle: CSSProperties = { ...buttonStyle, padding: "6px 8px", minWidth: "32px", textAlign: "center" };

const inputStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  border,
  borderRadius: "8px",
  background: "transparent",
  color: "inherit",
  padding: "6px 10px",
  fontSize: "13px",
  lineHeight: "18px",
};

const mutedStyle: CSSProperties = { fontSize: "12px", opacity: 0.7 };

const stageStyle: CSSProperties = {
  position: "relative",
  flex: 1,
  minHeight: 0,
  border,
  borderRadius: "10px",
  overflow: "hidden",
  background: "#111",
  outline: "none",
};

const pictureStyle: CSSProperties = {
  width: "100%",
  height: "100%",
  objectFit: "contain",
  display: "block",
  userSelect: "none",
};

/** In the page and able to hold the keyboard focus, but not visible and never in the way of the pointer. */
const trapStyle: CSSProperties = {
  position: "absolute",
  left: 0,
  top: 0,
  width: "1px",
  height: "1px",
  padding: 0,
  border: 0,
  opacity: 0,
  resize: "none",
  overflow: "hidden",
  pointerEvents: "none",
};

function disabled(style: CSSProperties, off: boolean): CSSProperties {
  return off ? { ...style, opacity: 0.45, cursor: "default" } : style;
}

// ---------------------------------------------------------------------------
// The entry in the left menu
// ---------------------------------------------------------------------------

/** True on the Browser page of the company on screen. */
function useOnBrowserPage(href: string): boolean {
  const { pathname } = useHostLocation();
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Paperclip's classic sidebar has a slot for plugin entries. This fills it. */
export function BrowserSidebarLink(_props: PluginSidebarProps) {
  const hostNavigation = useHostNavigation();
  const href = hostNavigation.resolveHref(`/${PAGE_ROUTE}`);
  const isActive = useOnBrowserPage(href);
  useEffect(() => announceMenuEntry(), []);
  return (
    <a
      {...hostNavigation.linkProps(`/${PAGE_ROUTE}`)}
      aria-current={isActive ? "page" : undefined}
      // The same classes as Paperclip's own sidebar rows, so the entry lines up with them and follows the theme.
      className={[
        "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:py-1 text-left font-medium transition-colors",
        isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      ].join(" ")}
    >
      <span className="relative flex size-4 shrink-0 items-center justify-center">
        <GlobeIcon size={16} />
      </span>
      <span className="min-w-0 flex-1 truncate">Browser</span>
    </a>
  );
}

/**
 * Paperclip's newer sidebar has no slot for plugin entries. This part is on every page, draws nothing where it sits,
 * and puts the Browser row into that sidebar itself, under Inbox.
 */
export function BrowserMenuEntry() {
  const mount = useMenuMount();
  return mount ? createPortal(<BrowserMenuRow />, mount) : null;
}

/** Keeps the holder for the row in its place while Paperclip redraws its sidebar. Null while that sidebar is not on screen. */
function useMenuMount(): HTMLElement | null {
  const [placed, setPlaced] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const mount = createMenuMount(document);
    let frame = 0;
    function check() {
      frame = 0;
      setPlaced(placeMenuMount(document, mount) ? mount : null);
    }
    // Paperclip redraws parts of the page all the time. One look per painted frame is enough.
    const observer = new MutationObserver(() => {
      if (frame === 0) frame = window.requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    check();
    return () => {
      observer.disconnect();
      if (frame !== 0) window.cancelAnimationFrame(frame);
      mount.remove();
    };
  }, []);
  return placed;
}

function BrowserMenuRow() {
  const hostNavigation = useHostNavigation();
  const href = hostNavigation.resolveHref(`/${PAGE_ROUTE}`);
  const isActive = useOnBrowserPage(href);
  useEffect(() => announceMenuEntry(), []);
  return (
    <a
      {...hostNavigation.linkProps(`/${PAGE_ROUTE}`)}
      aria-current={isActive ? "page" : undefined}
      // The classes of the Tasks and Inbox rows. That sidebar colours the row under the pointer and the open page itself.
      className="design-sidebar-item flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 pointer-coarse:py-1 text-left font-medium transition-colors"
    >
      <span className="relative flex size-4 shrink-0 items-center justify-center">
        <GlobeIcon size={16} />
      </span>
      <span className="min-w-0 flex-1 truncate">Browser</span>
    </a>
  );
}

// ---------------------------------------------------------------------------
// The button in the top bar
// ---------------------------------------------------------------------------

/** A sidebar needs a moment to appear after a page opens. The button waits this long before it shows. */
const FALLBACK_WAIT_MS = 1_500;

/**
 * The way to the Browser page when no sidebar shows the entry: on a narrow screen with the sidebar closed,
 * or in a Paperclip whose sidebar the plugin does not know. While an entry is in a sidebar, this draws nothing.
 */
export function BrowserToolbarButton() {
  const hostNavigation = useHostNavigation();
  const href = hostNavigation.resolveHref(`/${PAGE_ROUTE}`);
  const isActive = useOnBrowserPage(href);
  const entryShown = useSyncExternalStore(subscribeMenuEntry, isMenuEntryShown, isMenuEntryShown);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaited(true), FALLBACK_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  if (entryShown || !waited) return null;
  return (
    <a
      {...hostNavigation.linkProps(`/${PAGE_ROUTE}`)}
      title="Browser"
      aria-current={isActive ? "page" : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        border,
        borderRadius: "8px",
        padding: "4px 10px",
        fontSize: "12px",
        lineHeight: "18px",
        color: "inherit",
        textDecoration: "none",
        background: isActive ? "color-mix(in srgb, var(--foreground) 10%, transparent)" : "transparent",
      }}
    >
      <GlobeIcon size={14} />
      Browser
    </a>
  );
}

function GlobeIcon({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9s1.3-6.4 3.8-9z" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export function BrowserPage({ context }: PluginPageProps) {
  if (!context.companyId) {
    return <div style={{ padding: "16px", ...mutedStyle }}>Pick a company to see its browser.</div>;
  }
  return <BrowserScreen key={context.companyId} companyId={context.companyId} />;
}

const BUTTONS: MouseButton[] = ["left", "middle", "right"];

function primaryModifier(): "Meta" | "Control" {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control";
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error);
}

function isState(value: unknown): value is BrowserState {
  return Boolean(value) && typeof value === "object" && Array.isArray((value as BrowserState).tabs);
}

function BrowserScreen({ companyId }: { companyId: string }) {
  const initial = usePluginData<BrowserState>(DATA_KEYS.state, { companyId });
  const [state, setState] = useState<BrowserState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hasPicture, setHasPicture] = useState(false);
  const [focused, setFocused] = useState(false);
  const [numbers, setNumbers] = useState<LiveNumbers>({ fps: 0, frameKb: 0, inputDelayMs: null });
  const [address, setAddress] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);

  const pageRef = useRef<HTMLDivElement>(null);
  const pageHeight = useFillHeight(pageRef);
  const stageRef = useRef<HTMLDivElement>(null);
  /** A hidden text field that holds the keyboard focus. Typed, pasted and composed text arrives in it. */
  const trapRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const pictureRef = useRef<HTMLImageElement>(null);
  const meter = useRef(new LiveMeter());
  const stateRef = useRef<BrowserState | null>(null);
  stateRef.current = state;
  const pressed = useRef<MouseButton | null>(null);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);

  // The action functions may be new on every render. Timers and listeners reach them through this box.
  const currentActions = {
    start: usePluginAction(ACTION_KEYS.start),
    stop: usePluginAction(ACTION_KEYS.stop),
    byHand: usePluginAction(ACTION_KEYS.byHand),
    giveBack: usePluginAction(ACTION_KEYS.giveBack),
    poll: usePluginAction(ACTION_KEYS.poll),
    openTab: usePluginAction(ACTION_KEYS.openTab),
    closeTab: usePluginAction(ACTION_KEYS.closeTab),
    activateTab: usePluginAction(ACTION_KEYS.activateTab),
    navigate: usePluginAction(ACTION_KEYS.navigate),
    history: usePluginAction(ACTION_KEYS.history),
    input: usePluginAction(ACTION_KEYS.input),
  };
  const actions = useRef(currentActions);
  actions.current = currentActions;

  useEffect(() => {
    if (initial.data && !stateRef.current) setState(initial.data);
  }, [initial.data]);

  const { connected } = useLivePoll(companyId, (params) => actions.current.poll(params), {
    onFrame(frame) {
      const picture = pictureRef.current;
      if (picture) picture.src = `data:image/jpeg;base64,${frame.data}`;
      meter.current.frame(frame.data.length);
      setHasPicture(true);
    },
    onState(next) {
      setState(next);
      if (!next.running) setHasPicture(false);
    },
  });

  useEffect(() => {
    const timer = window.setInterval(() => setNumbers(meter.current.read()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const activeTab: TabInfo | null = state?.tabs.find((tab) => tab.active) ?? null;
  const activeUrl = activeTab?.url ?? "";
  useEffect(() => {
    if (!editingAddress) setAddress(activeUrl === "about:blank" ? "" : activeUrl);
  }, [activeUrl, editingAddress]);

  const run = useCallback(async (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setProblem(null);
    try {
      const result = await work();
      if (isState(result)) setState(result);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(null);
    }
  }, []);

  const sendInput = useInputSender(
    (events) => actions.current.input({ companyId, events }),
    () => meter.current.input(),
  );

  const pointAt = useCallback((clientX: number, clientY: number) => {
    const picture = pictureRef.current;
    const current = stateRef.current;
    if (!picture || !current) return null;
    const rect = picture.getBoundingClientRect();
    return toPagePoint(clientX, clientY, { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, current.viewport);
  }, []);

  const running = Boolean(state?.running);
  const live = running && hasPicture;
  /** The picture is the browser's real window: it has its own tabs and address bar, so the page draws none. */
  const windowed = Boolean(state?.window);
  const byHand = Boolean(state?.byHand);
  const handEnds = state?.byHandEndsAt ? new Date(state.byHandEndsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

  function onMouseDown(event: ReactMouseEvent) {
    if (!live) return;
    event.preventDefault();
    trapRef.current?.focus({ preventScroll: true });
    const point = pointAt(event.clientX, event.clientY);
    if (!point) return;
    const button = BUTTONS[event.button] ?? "left";
    pressed.current = button;
    lastPoint.current = point;
    sendInput([{ kind: "mouse", action: "down", ...point, button, clickCount: Math.max(1, event.detail) }]);
  }

  function onMouseUp(event: ReactMouseEvent) {
    if (!live || !pressed.current) return;
    event.preventDefault();
    const point = pointAt(event.clientX, event.clientY) ?? lastPoint.current;
    const button = pressed.current;
    pressed.current = null;
    if (point) sendInput([{ kind: "mouse", action: "up", ...point, button, clickCount: Math.max(1, event.detail) }]);
  }

  function onMouseMove(event: ReactMouseEvent) {
    if (!live) return;
    const point = pointAt(event.clientX, event.clientY);
    if (!point) return;
    lastPoint.current = point;
    sendInput([{ kind: "mouse", action: "move", ...point }]);
  }

  // A button released outside the picture must still be released in the remote browser.
  useEffect(() => {
    function onWindowMouseUp(event: MouseEvent) {
      if (!pressed.current || stageRef.current?.contains(event.target as Node)) return;
      const button = pressed.current;
      pressed.current = null;
      if (lastPoint.current) sendInput([{ kind: "mouse", action: "up", ...lastPoint.current, button, clickCount: 1 }]);
    }
    window.addEventListener("mouseup", onWindowMouseUp);
    return () => window.removeEventListener("mouseup", onWindowMouseUp);
  }, [sendInput]);

  // The wheel must not scroll Paperclip's own page while the pointer is on the picture.
  // React's wheel handler cannot stop that, so this one is attached by hand.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function onWheel(event: WheelEvent) {
      if (!stateRef.current?.running) return;
      const point = pointAt(event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      sendInput([{ kind: "wheel", ...point, deltaX: event.deltaX * unit, deltaY: event.deltaY * unit }]);
    }
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [pointAt, sendInput]);

  function isPasteShortcut(event: ReactKeyboardEvent): boolean {
    const primary = primaryModifier() === "Meta" ? event.metaKey : event.ctrlKey;
    return primary && event.key.toLowerCase() === "v";
  }

  function onKeyDown(event: ReactKeyboardEvent) {
    if (!live) return;
    // Paste is left to this browser: the text lands in the hidden field and travels from there.
    if (isPasteShortcut(event)) return;
    const events = keyToInput(event, "down", primaryModifier());
    if (events.length === 0) return;
    event.preventDefault();
    sendInput(events);
  }

  function onKeyUp(event: ReactKeyboardEvent) {
    if (!live || isPasteShortcut(event)) return;
    const events = keyToInput(event, "up", primaryModifier());
    if (events.length === 0) return;
    event.preventDefault();
    sendInput(events);
  }

  /** Take what was typed, pasted or composed out of the hidden field and send it on. */
  function takeText(pasted: boolean) {
    const trap = trapRef.current;
    if (!trap) return;
    const text = trap.value;
    trap.value = "";
    if (live && text) sendInput(textToInput(text, pasted));
  }

  function onTextInput(event: FormEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as globalThis.InputEvent;
    // While an input method is still composing a word, wait for the finished word.
    if (native.isComposing || composing.current) return;
    takeText(native.inputType === "insertFromPaste" || native.inputType === "insertFromDrop");
  }

  function onSubmitAddress(event: FormEvent) {
    event.preventDefault();
    const url = address.trim();
    if (!url || !running) return;
    setEditingAddress(false);
    void run("go", () => actions.current.navigate({ companyId, url }));
    trapRef.current?.focus({ preventScroll: true });
  }

  const stats: string[] = [];
  stats.push(connected ? "Connected" : "Connecting…");
  if (state) stats.push(`${state.viewport.width} × ${state.viewport.height}`);
  if (state) stats.push(state.byHand ? "yours alone, the agents wait" : state.window ? "the browser's own window" : state.headless ? "no window on the machine" : "window on the machine");
  if (live) {
    stats.push(`${numbers.fps} pictures a second`);
    if (numbers.frameKb > 0) stats.push(`${numbers.frameKb} KB each`);
    if (numbers.inputDelayMs !== null) stats.push(`last click or key to picture: ${numbers.inputDelayMs} ms`);
  }

  return (
    <div ref={pageRef} style={{ ...pageStyle, height: pageHeight ?? "70vh" }}>
      <div style={rowStyle}>
        {running ? (
          <button type="button" style={disabled(buttonStyle, busy !== null)} disabled={busy !== null} onClick={() => void run("stop", () => actions.current.stop({ companyId }))}>
            {busy === "stop" ? "Stopping…" : "Stop browser"}
          </button>
        ) : (
          <button type="button" style={disabled(primaryButtonStyle, busy !== null)} disabled={busy !== null} onClick={() => void run("start", () => actions.current.start({ companyId }))}>
            {busy === "start" || state?.starting ? "Starting…" : "Start browser"}
          </button>
        )}
        {windowed && byHand ? (
          <button type="button" style={disabled(primaryButtonStyle, busy !== null)} disabled={busy !== null} onClick={() => void run("give-back", () => actions.current.giveBack({ companyId }))}>
            {busy === "give-back" ? "Giving it back…" : "Done, give it back to the agents"}
          </button>
        ) : null}
        {windowed && !byHand ? (
          <button
            type="button"
            style={disabled(buttonStyle, busy !== null)}
            disabled={busy !== null}
            title="For a site that refuses a sign-in in a browser that programs steer, like Google. The browser restarts with nothing that could steer it, and the agents wait until you give it back."
            onClick={() => void run("by-hand", () => actions.current.byHand({ companyId }))}
          >
            {busy === "by-hand" ? "Restarting for you…" : "Sign in by hand"}
          </button>
        ) : null}
        {windowed ? (
          <span style={{ ...mutedStyle, flex: 1 }}>
            {byHand
              ? `The window is yours alone${handEnds ? ` until ${handEnds}` : ""}: no agent and no program can steer it. Sign in, then give it back.`
              : "This is the browser's own window. Use its tabs and its address bar."}
          </span>
        ) : null}
        {windowed ? null : (
          <>
            <button type="button" title="Back" aria-label="Back" style={disabled(iconButtonStyle, !running)} disabled={!running} onClick={() => void run("history", () => actions.current.history({ companyId, action: "back" }))}>
              ←
            </button>
            <button type="button" title="Forward" aria-label="Forward" style={disabled(iconButtonStyle, !running)} disabled={!running} onClick={() => void run("history", () => actions.current.history({ companyId, action: "forward" }))}>
              →
            </button>
            <button type="button" title="Reload" aria-label="Reload" style={disabled(iconButtonStyle, !running)} disabled={!running} onClick={() => void run("history", () => actions.current.history({ companyId, action: "reload" }))}>
              ⟳
            </button>
            <form onSubmit={onSubmitAddress} style={{ ...rowStyle, flex: 1 }}>
              <input
                aria-label="Address"
                placeholder={running ? "Type an address and press Enter" : "Start the browser first"}
                style={disabled(inputStyle, !running)}
                disabled={!running}
                value={address}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setAddress(event.target.value)}
                onFocus={() => setEditingAddress(true)}
                onBlur={() => setEditingAddress(false)}
              />
            </form>
          </>
        )}
      </div>

      <div style={{ ...rowStyle, overflowX: "auto", paddingBottom: "2px", display: windowed ? "none" : "flex" }} role="tablist" aria-label="Tabs">
        {(state?.tabs ?? []).map((tab) => (
          <TabChip
            key={tab.id}
            tab={tab}
            onPick={() => void run("tab", () => actions.current.activateTab({ companyId, tabId: tab.id }))}
            onClose={() => void run("tab", () => actions.current.closeTab({ companyId, tabId: tab.id }))}
          />
        ))}
        {running ? (
          <button type="button" title="New tab" aria-label="New tab" style={iconButtonStyle} onClick={() => void run("tab", () => actions.current.openTab({ companyId }))}>
            +
          </button>
        ) : null}
      </div>

      {problem || state?.error ? (
        <div role="alert" style={{ fontSize: "12px", color: "#dc2626" }}>
          {problem ?? state?.error}
        </div>
      ) : null}

      <div
        ref={stageRef}
        role="application"
        aria-label="Live browser"
        style={{ ...stageStyle, boxShadow: focused && live ? "0 0 0 2px color-mix(in srgb, #2563eb 70%, transparent)" : "none", cursor: live ? "default" : "auto" }}
        onMouseDown={onMouseDown}
        onMouseUp={onMouseUp}
        onMouseMove={onMouseMove}
        onContextMenu={(event) => event.preventDefault()}
      >
        <textarea
          ref={trapRef}
          aria-label="Keyboard for the live browser"
          style={trapStyle}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          rows={1}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onInput={onTextInput}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
            takeText(false);
          }}
        />
        <img ref={pictureRef} alt="" draggable={false} style={{ ...pictureStyle, visibility: live ? "visible" : "hidden" }} />
        {!live ? (
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "#d4d4d4", fontSize: "13px", textAlign: "center", padding: "16px" }}>
            {running ? "Waiting for the first picture…" : state?.starting || busy === "start" ? "Starting the browser…" : "The browser is stopped."}
          </div>
        ) : null}
      </div>

      <div style={mutedStyle}>
        {stats.join(" · ")}
        {live && !focused ? " · click the picture to type in it" : ""}
      </div>
    </div>
  );
}

function TabChip({ tab, onPick, onClose }: { tab: TabInfo; onPick: () => void; onClose: () => void }) {
  const style: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    border,
    borderRadius: "8px",
    padding: "2px 2px 2px 10px",
    fontSize: "12px",
    maxWidth: "220px",
    flexShrink: 0,
    background: tab.active ? "color-mix(in srgb, var(--foreground) 10%, transparent)" : "transparent",
  };
  const plain: CSSProperties = { appearance: "none", border: "none", background: "transparent", color: "inherit", cursor: "pointer", fontSize: "12px", padding: "4px 2px" };
  return (
    <div style={style}>
      <button type="button" role="tab" aria-selected={tab.active} title={tab.url} onClick={onPick} style={{ ...plain, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: tab.active ? 600 : 400 }}>
        {tab.title || "New tab"}
      </button>
      <button type="button" aria-label={`Close ${tab.title || "tab"}`} title="Close tab" onClick={onClose} style={{ ...plain, padding: "4px 6px", opacity: 0.7 }}>
        ×
      </button>
    </div>
  );
}
