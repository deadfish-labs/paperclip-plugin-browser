import { describe, expect, it } from "vitest";
import { authorityFile, displaySteps, parseXwdHeader, toKeysym, toRgb } from "../src/browser/display.js";

/** The start of a picture file as Xvfb writes it: 25 numbers, then a name, then the colours, then the pixels. */
function xwdHeader(fields: Partial<Record<number, number>> = {}): Buffer {
  const head = Buffer.alloc(100);
  const values: Record<number, number> = {
    0: 104, // header size, with a name of four bytes
    1: 7, // version
    4: 3, // width
    5: 2, // height
    7: 0, // lowest byte first
    11: 32, // bits per pixel
    12: 16, // bytes per row: one unused pixel at the end of each row
    14: 0xff0000,
    15: 0x00ff00,
    16: 0x0000ff,
    19: 256, // colours
    ...fields,
  };
  for (const [index, value] of Object.entries(values)) head.writeUInt32BE(value as number, Number(index) * 4);
  return head;
}

describe("the picture file of the display", () => {
  it("is read from its header", () => {
    expect(parseXwdHeader(xwdHeader())).toEqual({ width: 3, height: 2, offset: 104 + 256 * 12, bytesPerLine: 16, blueFirst: true });
  });

  it("is refused when it is not what Xvfb writes", () => {
    expect(() => parseXwdHeader(Buffer.alloc(40))).toThrow(/too short/);
    expect(() => parseXwdHeader(xwdHeader({ 1: 6 }))).toThrow(/version 6/);
    expect(() => parseXwdHeader(xwdHeader({ 11: 16 }))).toThrow(/24 bits of colour/);
    expect(() => parseXwdHeader(xwdHeader({ 12: 8 }))).toThrow(/impossible size/);
  });

  it("becomes rows of red, green and blue, without the unused bytes of a row", () => {
    const framebuffer = parseXwdHeader(xwdHeader());
    const pixels = Buffer.alloc(32);
    // row 0: a red, a green and a blue pixel, each as blue, green, red, unused
    pixels.set([0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 9, 9, 9, 9], 0);
    // row 1: white, black, grey
    pixels.set([255, 255, 255, 0, 0, 0, 0, 0, 128, 128, 128, 0, 9, 9, 9, 9], 16);
    const out = Buffer.alloc(3 * 2 * 3);
    toRgb(pixels, framebuffer, out);
    expect([...out]).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 128, 128, 128]);
  });

  it("is read the other way round on a machine that stores the highest byte first", () => {
    const framebuffer = parseXwdHeader(xwdHeader({ 4: 1, 5: 1, 7: 1, 12: 4 }));
    const out = Buffer.alloc(3);
    toRgb(Buffer.from([0, 10, 20, 30]), framebuffer, out);
    expect([...out]).toEqual([10, 20, 30]);
  });
});

describe("keys for the display", () => {
  it("names keys the way X does", () => {
    expect(toKeysym("Enter")).toBe("Return");
    expect(toKeysym("ArrowLeft")).toBe("Left");
    expect(toKeysym("ControlOrMeta")).toBe("Control_L");
    expect(toKeysym("PageDown")).toBe("Next");
    expect(toKeysym("F5")).toBe("F5");
    expect(toKeysym("a")).toBe("a");
    expect(toKeysym("Z")).toBe("Z");
    expect(toKeysym("/")).toBe("U002F");
    expect(toKeysym("é")).toBe("U00E9");
    expect(toKeysym("😀")).toBe("U1F600");
  });

  it("has no name for what is not one key", () => {
    expect(toKeysym("")).toBeNull();
    expect(toKeysym("Hello")).toBeNull();
    expect(toKeysym("MediaPlayPause")).toBeNull();
    expect(toKeysym("F25")).toBeNull();
  });
});

describe("what the viewer did, as steps for the display", () => {
  it("joins pointer and key steps into one call and keeps their order", () => {
    expect(
      displaySteps([
        { kind: "mouse", action: "move", x: 10.4, y: 20.6 },
        { kind: "mouse", action: "down", x: 10, y: 21, button: "left" },
        { kind: "mouse", action: "up", x: 10, y: 21, button: "left" },
        { kind: "key", action: "down", key: "ControlOrMeta" },
        { kind: "key", action: "down", key: "a" },
        { kind: "key", action: "up", key: "a" },
        { kind: "key", action: "up", key: "ControlOrMeta" },
      ]),
    ).toEqual([
      {
        xdotool: ["mousemove", "10", "21", "mousemove", "10", "21", "mousedown", "1", "mousemove", "10", "21", "mouseup", "1", "keydown", "Control_L", "keydown", "a", "keyup", "a", "keyup", "Control_L"],
      },
    ]);
  });

  it("gives typed text to xdotool as input, never as words of the command", () => {
    expect(displaySteps([{ kind: "key", action: "down", key: "Shift" }, { kind: "text", text: "--help; rm" }, { kind: "key", action: "up", key: "Shift" }])).toEqual([
      { xdotool: ["keydown", "Shift_L"] },
      { xdotool: ["type", "--delay", "0", "--file", "-"], stdin: "--help; rm" },
      { xdotool: ["keyup", "Shift_L"] },
    ]);
  });

  it("types a letter that is on no US keyboard with a short pause, and an emoji by way of the clipboard", () => {
    expect(displaySteps([{ kind: "text", text: "ã" }])).toEqual([{ xdotool: ["type", "--delay", "25", "--file", "-"], stdin: "ã" }]);
    expect(displaySteps([{ kind: "text", text: "a" }])).toEqual([{ xdotool: ["type", "--delay", "0", "--file", "-"], stdin: "a" }]);
    expect(displaySteps([{ kind: "text", text: "😀" }])).toEqual([{ clipboard: "😀" }]);
  });

  it("turns pasted text into the clipboard and a paste", () => {
    expect(displaySteps([{ kind: "paste", text: "two\nlines" }])).toEqual([{ clipboard: "two\nlines" }]);
  });

  it("turns the wheel into whole steps and keeps the rest for the next call", () => {
    const rest = { x: 0, y: 0 };
    expect(displaySteps([{ kind: "wheel", x: 5, y: 6, deltaX: 0, deltaY: 250 }], rest)).toEqual([
      { xdotool: ["mousemove", "5", "6", "click", "--repeat", "2", "--delay", "0", "5"] },
    ]);
    expect(rest.y).toBe(50);
    expect(displaySteps([{ kind: "wheel", x: 5, y: 6, deltaX: 0, deltaY: 60 }], rest)).toEqual([
      { xdotool: ["mousemove", "5", "6", "click", "--repeat", "1", "--delay", "0", "5"] },
    ]);
    expect(displaySteps([{ kind: "wheel", x: 5, y: 6, deltaX: -120, deltaY: -130 }], rest)).toEqual([
      { xdotool: ["mousemove", "5", "6", "click", "--repeat", "1", "--delay", "0", "4", "click", "--repeat", "1", "--delay", "0", "6"] },
    ]);
  });

  it("skips a key the display has no name for", () => {
    expect(displaySteps([{ kind: "key", action: "down", key: "MediaPlayPause" }])).toEqual([]);
  });
});

describe("the key of the display", () => {
  it("is written as one entry that fits any display", () => {
    const cookie = Buffer.from("0123456789abcdef");
    const file = authorityFile(cookie);
    const name = "MIT-MAGIC-COOKIE-1";
    expect(file.length).toBe(2 + 2 + 2 + 2 + name.length + 2 + 16);
    expect([...file.subarray(0, 6)]).toEqual([0xff, 0xff, 0, 0, 0, 0]);
    expect(file.subarray(8, 8 + name.length).toString()).toBe(name);
    expect(file.subarray(file.length - 16).equals(cookie)).toBe(true);
  });
});
