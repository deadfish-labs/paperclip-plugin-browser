/**
 * Where the Browser entry goes in Paperclip's newer sidebar.
 *
 * That sidebar has no slot for plugins, so the plugin finds the Inbox row in the page and puts its own row under it.
 * Everything here depends on how Paperclip 2026.1221.0 builds that sidebar. When a row is not found, nothing is placed
 * and the top-bar button takes over.
 */

/** Marks the element that holds the plugin's row. */
export const MENU_MOUNT_ATTRIBUTE = "data-paperclip-plugin-browser-menu";

const SIDEBAR_NAVIGATION = "aside.coordinator-sidebar nav.design-sidebar-navigation";
const ROW_GROUP = ".design-sidebar-primary";
const TASKS_SEGMENT = "issues";
const INBOX_SEGMENTS = ["decisions", "inbox"];

function lastPathSegment(link: HTMLAnchorElement): string {
  const path = (link.getAttribute("href") ?? "").split(/[?#]/)[0] ?? "";
  return path.split("/").filter(Boolean).pop() ?? "";
}

/** The row the entry goes under: Inbox, or Tasks in a sidebar without an Inbox row. */
export function findMenuAnchor(doc: Document): Element | null {
  const navigation = doc.querySelector(SIDEBAR_NAVIGATION);
  if (!navigation) return null;
  const tasks = Array.from(navigation.querySelectorAll<HTMLAnchorElement>("a[href]")).find((link) => lastPathSegment(link) === TASKS_SEGMENT);
  const group = tasks?.closest(ROW_GROUP);
  if (!tasks || !group) return null;
  const rows = Array.from(group.children);
  const inbox = rows.find((row) => row instanceof HTMLAnchorElement && INBOX_SEGMENTS.includes(lastPathSegment(row)));
  return inbox ?? rows.find((row) => row.contains(tasks)) ?? null;
}

/**
 * Put the holder right under its row, or take it out of the page when the sidebar is not there.
 * Safe to call again and again: a holder that already sits in its place is left alone.
 */
export function placeMenuMount(doc: Document, mount: HTMLElement): boolean {
  const anchor = findMenuAnchor(doc);
  if (!anchor) {
    mount.remove();
    return false;
  }
  if (mount.previousElementSibling !== anchor) anchor.after(mount);
  return true;
}

/**
 * The row with the "Back" link that Paperclip 2026.1221.0 puts above every plugin page: the thing right before the
 * page, or before one of the boxes the page sits in, that holds nothing but a link to the dashboard.
 * Null when Paperclip draws the page differently; then nothing is hidden.
 */
export function findHostBackRow(page: Element): HTMLElement | null {
  for (let box: Element | null = page; box && box !== box.ownerDocument.body; box = box.parentElement) {
    const before = box.previousElementSibling;
    if (!(before instanceof HTMLElement)) continue;
    const links = before.querySelectorAll<HTMLAnchorElement>("a[href]");
    const link = links.length === 1 ? links[0] : undefined;
    if (link && lastPathSegment(link) === "dashboard" && (before.textContent ?? "").trim() === (link.textContent ?? "").trim()) return before;
  }
  return null;
}

/** Hide that row while the Browser page is open. Returns what puts it back. */
export function hideHostBackRow(page: Element): () => void {
  const row = findHostBackRow(page);
  if (!row) return () => undefined;
  const display = row.style.display;
  row.hidden = true;
  row.style.display = "none";
  return () => {
    row.hidden = false;
    row.style.display = display;
  };
}

export function createMenuMount(doc: Document): HTMLElement {
  const mount = doc.createElement("div");
  mount.setAttribute(MENU_MOUNT_ATTRIBUTE, "");
  // The sidebar spaces its rows itself. With this the holder takes no room and the row lines up with its neighbours.
  mount.style.display = "contents";
  return mount;
}

// ---------------------------------------------------------------------------
// Is the entry in a sidebar right now? The top-bar button asks, so that it shows only when the answer is no.
// ---------------------------------------------------------------------------

let entriesShown = 0;
const listeners = new Set<() => void>();

/** Call when an entry appears in a sidebar. The returned function says it is gone again. */
export function announceMenuEntry(): () => void {
  entriesShown += 1;
  listeners.forEach((listener) => listener());
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    entriesShown -= 1;
    listeners.forEach((listener) => listener());
  };
}

export function subscribeMenuEntry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isMenuEntryShown(): boolean {
  return entriesShown > 0;
}
