import { describe, expect, it } from "vitest";
import { compactInput, isPrintable, keyToInput, textToInput, toRemoteKey } from "../src/keys.js";
import type { InputEvent } from "../src/protocol.js";

const plain = { ctrlKey: false, metaKey: false, altKey: false };

describe("isPrintable", () => {
  it("knows one character from a named key", () => {
    expect(isPrintable("a")).toBe(true);
    expect(isPrintable("é")).toBe(true);
    expect(isPrintable("😀")).toBe(true);
    expect(isPrintable("Enter")).toBe(false);
    expect(isPrintable("")).toBe(false);
  });
});

describe("toRemoteKey", () => {
  it("renames the keys that browsers name differently", () => {
    expect(toRemoteKey(" ", "Meta")).toBe("Space");
    expect(toRemoteKey("Esc", "Meta")).toBe("Escape");
    expect(toRemoteKey("Enter", "Meta")).toBe("Enter");
  });

  it("turns the viewer's command key into the remote one", () => {
    expect(toRemoteKey("Meta", "Meta")).toBe("ControlOrMeta");
    expect(toRemoteKey("Control", "Control")).toBe("ControlOrMeta");
    expect(toRemoteKey("Control", "Meta")).toBe("Control");
  });

  it("drops keys that are not key presses", () => {
    expect(toRemoteKey("Dead", "Meta")).toBeNull();
    expect(toRemoteKey("Unidentified", "Meta")).toBeNull();
  });
});

describe("keyToInput", () => {
  it("sends nothing for a key that types a character", () => {
    expect(keyToInput({ key: "a", ...plain }, "down", "Meta")).toEqual([]);
    expect(keyToInput({ key: "a", ...plain }, "up", "Meta")).toEqual([]);
  });

  it("sends a named key down and up", () => {
    expect(keyToInput({ key: "Enter", ...plain }, "down", "Meta")).toEqual([{ kind: "key", action: "down", key: "Enter" }]);
    expect(keyToInput({ key: "Enter", ...plain }, "up", "Meta")).toEqual([{ kind: "key", action: "up", key: "Enter" }]);
  });

  it("sends a shortcut as keys", () => {
    expect(keyToInput({ key: "a", ctrlKey: false, metaKey: true, altKey: false }, "down", "Meta")).toEqual([{ kind: "key", action: "down", key: "a" }]);
    expect(keyToInput({ key: "a", ctrlKey: true, metaKey: false, altKey: false }, "down", "Control")).toEqual([{ kind: "key", action: "down", key: "a" }]);
  });

  it("treats Control with Alt as typing, as the AltGr key does", () => {
    expect(keyToInput({ key: "@", ctrlKey: true, metaKey: false, altKey: true }, "down", "Control")).toEqual([]);
  });

  it("sends nothing for a dead key", () => {
    expect(keyToInput({ key: "Dead", ...plain }, "down", "Meta")).toEqual([]);
  });
});

describe("textToInput", () => {
  it("sends one typed character as text", () => {
    expect(textToInput("a", false)).toEqual([{ kind: "text", text: "a" }]);
  });

  it("puts longer text into the page whole", () => {
    expect(textToInput("こんにちは", false)).toEqual([{ kind: "paste", text: "こんにちは" }]);
  });

  it("lets the command key go before a paste", () => {
    expect(textToInput("x", true)).toEqual([
      { kind: "key", action: "up", key: "ControlOrMeta" },
      { kind: "paste", text: "x" },
    ]);
  });

  it("sends nothing for no text", () => {
    expect(textToInput("", false)).toEqual([]);
  });
});

describe("compactInput", () => {
  it("keeps only the last of several pointer moves in a row", () => {
    const events: InputEvent[] = [
      { kind: "mouse", action: "move", x: 1, y: 1 },
      { kind: "mouse", action: "move", x: 2, y: 2 },
      { kind: "mouse", action: "move", x: 3, y: 3 },
    ];
    expect(compactInput(events)).toEqual([{ kind: "mouse", action: "move", x: 3, y: 3 }]);
  });

  it("never drops or reorders a click", () => {
    const events: InputEvent[] = [
      { kind: "mouse", action: "move", x: 1, y: 1 },
      { kind: "mouse", action: "down", x: 1, y: 1 },
      { kind: "mouse", action: "move", x: 5, y: 5 },
      { kind: "mouse", action: "move", x: 9, y: 9 },
      { kind: "mouse", action: "up", x: 9, y: 9 },
    ];
    expect(compactInput(events).map((event) => (event.kind === "mouse" ? event.action : event.kind))).toEqual(["move", "down", "move", "up"]);
  });

  it("joins typed characters and adds up wheel steps", () => {
    expect(
      compactInput([
        { kind: "text", text: "h" },
        { kind: "text", text: "i" },
        { kind: "wheel", x: 1, y: 1, deltaX: 0, deltaY: 10 },
        { kind: "wheel", x: 2, y: 2, deltaX: 0, deltaY: 15 },
      ]),
    ).toEqual([
      { kind: "text", text: "hi" },
      { kind: "wheel", x: 2, y: 2, deltaX: 0, deltaY: 25 },
    ]);
  });

  it("keeps pasted text apart from typed text", () => {
    expect(
      compactInput([
        { kind: "text", text: "a" },
        { kind: "paste", text: "b" },
      ]),
    ).toHaveLength(2);
  });
});
