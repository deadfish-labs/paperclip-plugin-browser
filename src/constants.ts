/** The plugin's id in Paperclip. It is also the key in the plugin's API addresses. */
export const PLUGIN_ID = "paperclip-plugin-browser";
export const PLUGIN_VERSION = "0.4.0";

/** The page is mounted at `/<company prefix>/browser`. */
export const PAGE_ROUTE = "browser";

export const SLOT_IDS = {
  page: "browser-page",
  sidebar: "browser-sidebar-link",
  menu: "browser-menu-entry",
  toolbar: "browser-toolbar-button",
} as const;

export const EXPORT_NAMES = {
  page: "BrowserPage",
  sidebar: "BrowserSidebarLink",
  menu: "BrowserMenuEntry",
  toolbar: "BrowserToolbarButton",
} as const;

export const DATA_KEYS = {
  state: "state",
} as const;

export const ACTION_KEYS = {
  start: "start",
  stop: "stop",
  byHand: "by-hand",
  giveBack: "give-back",
  openTab: "open-tab",
  closeTab: "close-tab",
  activateTab: "activate-tab",
  navigate: "navigate",
  history: "history",
  input: "input",
  poll: "poll",
} as const;

/** The page asks for the next picture and the worker holds the question open for at most this long. */
export const POLL_WAIT_MS = 8_000;
/** With no question from any viewer for this long, the worker stops making pictures. The browser keeps running. */
export const WATCH_TIMEOUT_MS = 20_000;
