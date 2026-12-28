/**
 * What the worker and the screen say to each other.
 * Both sides import this file, so it holds types only and no Node or browser code.
 */

export interface Viewport {
  width: number;
  height: number;
}

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface LiveStats {
  framesSent: number;
  bytesSent: number;
  /** ISO time the browser was started, or null while it is stopped. */
  startedAt: string | null;
}

export interface BrowserState {
  running: boolean;
  starting: boolean;
  tabs: TabInfo[];
  activeTabId: string | null;
  viewport: Viewport;
  headless: boolean;
  /** True when the picture is the browser's real window, with its own tabs and address bar. The page then draws none of its own. */
  window: boolean;
  /**
   * True while a person has the window to themselves, to sign in: the browser then runs with nothing that could steer
   * it, and no tool of an agent works.
   */
  byHand: boolean;
  /** ISO time the window goes back to the agents by itself, or null. */
  byHandEndsAt: string | null;
  /** The operating system of the machine the browser runs on, as Node names it. */
  platform: string;
  /** The last thing that went wrong, in plain words, or null. */
  error: string | null;
  stats: LiveStats;
}

export interface FrameEvent {
  type: "frame";
  seq: number;
  tabId: string;
  /** Size of the page the picture shows, in page pixels. Pointer positions use this size. */
  width: number;
  height: number;
  /** One JPEG picture, base64. */
  data: string;
  /** Worker clock when the picture was sent, in milliseconds. */
  sentAt: number;
}

export interface StateEvent {
  type: "state";
  state: BrowserState;
}

export type LiveEvent = FrameEvent | StateEvent;

export type MouseButton = "left" | "middle" | "right";

export type InputEvent =
  | { kind: "mouse"; action: "move" | "down" | "up"; x: number; y: number; button?: MouseButton; clickCount?: number }
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: "key"; action: "down" | "up"; key: string }
  /** Typed characters. They are replayed as key presses where the remote keyboard has such a key. */
  | { kind: "text"; text: string }
  /** Pasted text. It is put into the page in one piece, whatever keys are held down. */
  | { kind: "paste"; text: string };

export type HistoryAction = "back" | "forward" | "reload";

/**
 * The answer to "anything new?". The page says which picture and which state it already has;
 * the worker answers with the newer ones, or with nothing when the wait ran out.
 */
export interface PollResult {
  frame: FrameEvent | null;
  state: BrowserState | null;
  stateVersion: number;
}
