import type { InputEvent } from "./protocol.js";

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/** Keys a browser reports that are not a key press a page can use. */
const IGNORED = new Set(["Dead", "Unidentified", "Process", "Compose", "AltGraph", "CapsLock", "NumLock", "ScrollLock", "Fn", "FnLock"]);

const RENAMED: Record<string, string> = {
  " ": "Space",
  Esc: "Escape",
  Del: "Delete",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
  OS: "Meta",
};

/** One visible character, counted the way a person counts it (an emoji is one). */
export function isPrintable(key: string): boolean {
  return key.length > 0 && [...key].length === 1;
}

/**
 * The name Playwright uses for a key.
 * `primaryModifier` is the key that means "command" on the viewer's keyboard: Meta on a Mac, Control elsewhere.
 * It becomes "ControlOrMeta", so Cmd+A on a Mac selects all in a browser that runs on Linux.
 */
export function toRemoteKey(key: string, primaryModifier: "Meta" | "Control"): string | null {
  if (!key || IGNORED.has(key)) return null;
  const name = RENAMED[key] ?? key;
  if (name === primaryModifier) return "ControlOrMeta";
  return name;
}

/**
 * True when the key press types a character, false when it is a shortcut or a named key.
 * Control together with Alt is how the AltGr key shows up on Windows, and AltGr types characters.
 */
export function typesCharacter(event: KeyLike): boolean {
  return isPrintable(event.key) && !event.metaKey && (!event.ctrlKey || event.altKey);
}

/**
 * What to send for a key going down or up.
 *
 * A key press that types a character sends nothing here: the character arrives as text
 * (see `textToInput`), which also covers phones, other keyboard layouts and input methods
 * that never send a usable key press. Named keys (Enter, Tab, arrows) and shortcuts are sent as keys.
 */
export function keyToInput(event: KeyLike, action: "down" | "up", primaryModifier: "Meta" | "Control"): InputEvent[] {
  if (typesCharacter(event)) return [];
  const key = toRemoteKey(event.key, primaryModifier);
  return key ? [{ kind: "key", action, key }] : [];
}

/**
 * What to send for text that arrived in one piece.
 * One typed character is replayed as a real key press where the remote keyboard has that key.
 * Longer text (a paste, a word from an input method) is put into the page whole.
 * After a paste the command key is still held down, so it is let go first,
 * or the text would act as shortcuts in the remote browser.
 */
export function textToInput(text: string, pasted: boolean): InputEvent[] {
  if (!text) return [];
  if (pasted) {
    return [
      { kind: "key", action: "up", key: "ControlOrMeta" },
      { kind: "paste", text },
    ];
  }
  return isPrintable(text) ? [{ kind: "text", text }] : [{ kind: "paste", text }];
}

/**
 * Shrink a batch before it is sent: of several pointer moves in a row only the last one matters.
 * Clicks, keys and text keep their order.
 */
export function compactInput(events: InputEvent[]): InputEvent[] {
  const out: InputEvent[] = [];
  for (const event of events) {
    const last = out[out.length - 1];
    if (event.kind === "mouse" && event.action === "move" && last && last.kind === "mouse" && last.action === "move") {
      out[out.length - 1] = event;
    } else if (event.kind === "text" && last && last.kind === "text") {
      out[out.length - 1] = { kind: "text", text: last.text + event.text };
    } else if (event.kind === "wheel" && last && last.kind === "wheel") {
      out[out.length - 1] = { kind: "wheel", x: event.x, y: event.y, deltaX: last.deltaX + event.deltaX, deltaY: last.deltaY + event.deltaY };
    } else {
      out.push(event);
    }
  }
  return out;
}
