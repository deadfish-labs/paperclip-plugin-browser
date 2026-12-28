import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { InputEvent } from "../protocol.js";

/**
 * A display that exists only in memory, for a browser with a real window on a machine without a screen.
 *
 * It is the X server `Xvfb`. The browser draws its whole window on it: its own tabs, its address bar, its menus,
 * the windows that sites open. The plugin reads the picture of that display from a file that Xvfb keeps up to date,
 * and gives the viewer's pointer and keys to the display with `xdotool`, as if they came from a real mouse and keyboard.
 */

/** Programs that must be installed for the window view. On Debian: the packages `xvfb`, `xdotool` and `xclip`. */
export const DISPLAY_PROGRAMS = ["Xvfb", "xdotool", "xclip"] as const;

export function missingPrograms(pathVariable: string = process.env.PATH ?? ""): string[] {
  const folders = pathVariable.split(path.delimiter).filter(Boolean);
  return DISPLAY_PROGRAMS.filter((program) => !folders.some((folder) => existsSync(path.join(folder, program))));
}

// ---------------------------------------------------------------------------
// The picture: Xvfb's framebuffer file, in the "xwd" format
// ---------------------------------------------------------------------------

export interface Framebuffer {
  width: number;
  height: number;
  /** Where the pixels start in the file. */
  offset: number;
  /** Bytes from one row of pixels to the next. It can be more than four times the width. */
  bytesPerLine: number;
  /** True for the usual order of a pixel's four bytes: blue, green, red, unused. */
  blueFirst: boolean;
}

/** The fixed part of an xwd header: 25 numbers of four bytes each, highest byte first. */
const XWD_FIXED_HEADER = 100;
const XWD_COLOR_ENTRY = 12;

export function parseXwdHeader(head: Buffer): Framebuffer {
  if (head.length < XWD_FIXED_HEADER) throw new Error("The display's picture file is too short.");
  const field = (index: number) => head.readUInt32BE(index * 4);
  const headerSize = field(0);
  const version = field(1);
  const width = field(4);
  const height = field(5);
  const lowestByteFirst = field(7) === 0;
  const bitsPerPixel = field(11);
  const bytesPerLine = field(12);
  const redMask = field(14);
  const blueMask = field(16);
  const colors = field(19);
  if (version !== 7) throw new Error(`The display's picture file has version ${version}, not 7.`);
  if (bitsPerPixel !== 32 || redMask !== 0xff0000 || blueMask !== 0xff) throw new Error("The display must use 24 bits of colour in 32-bit pixels.");
  if (width < 1 || height < 1 || bytesPerLine < width * 4) throw new Error("The display's picture file has an impossible size.");
  return { width, height, offset: headerSize + colors * XWD_COLOR_ENTRY, bytesPerLine, blueFirst: lowestByteFirst };
}

/** Turn the display's pixels into rows of red, green, blue: what a JPEG is made from. `out` holds width x height x 3 bytes. */
export function toRgb(pixels: Buffer, framebuffer: Framebuffer, out: Buffer): void {
  const { width, height, bytesPerLine, blueFirst } = framebuffer;
  const red = blueFirst ? 2 : 1;
  const green = blueFirst ? 1 : 2;
  const blue = blueFirst ? 0 : 3;
  let to = 0;
  for (let row = 0; row < height; row += 1) {
    let from = row * bytesPerLine;
    for (let column = 0; column < width; column += 1) {
      out[to] = pixels[from + red] as number;
      out[to + 1] = pixels[from + green] as number;
      out[to + 2] = pixels[from + blue] as number;
      to += 3;
      from += 4;
    }
  }
}

// ---------------------------------------------------------------------------
// The pointer and the keys: what to tell xdotool
// ---------------------------------------------------------------------------

/** Names of keys as the page sends them, and the names the X display uses. */
const KEYSYMS: Record<string, string> = {
  Enter: "Return",
  Backspace: "BackSpace",
  Tab: "Tab",
  Escape: "Escape",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "Prior",
  PageDown: "Next",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Space: "space",
  Control: "Control_L",
  ControlOrMeta: "Control_L",
  Shift: "Shift_L",
  Alt: "Alt_L",
  Meta: "Super_L",
  ContextMenu: "Menu",
  PrintScreen: "Print",
  Pause: "Pause",
};

/** The X name of a key, or null for a key the display has no name for. */
export function toKeysym(key: string): string | null {
  const named = KEYSYMS[key];
  if (named) return named;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  const characters = [...key];
  if (characters.length !== 1) return null;
  if (/^[A-Za-z0-9]$/.test(key)) return key;
  // Any other single character by its number in Unicode, which X understands for every character.
  const code = key.codePointAt(0) ?? 0;
  return code > 0x20 ? `U${code.toString(16).toUpperCase().padStart(4, "0")}` : null;
}

/**
 * A letter that is not on the display's keyboard (ã, ü, €) is typed by lending it a key for a moment.
 * Without a short pause after each such letter the browser reads the key before it has the letter, and the letter is lost.
 * Tried on Debian 13: none arrive with no pause, all arrive with 12 milliseconds.
 */
const UNUSUAL_LETTER_PAUSE_MS = "25";

const BUTTONS = { left: "1", middle: "2", right: "3" } as const;
/** One step of a mouse wheel moves a page about this many pixels. */
const WHEEL_STEP = 100;
const MAX_WHEEL_STEPS = 30;

/** One thing to run for the display: xdotool with these words, or text for the clipboard followed by a paste. */
export type DisplayStep = { xdotool: string[]; stdin?: string } | { clipboard: string };

export interface WheelRest {
  x: number;
  y: number;
}

/**
 * Turn what the viewer did into steps for the display, in order.
 * `rest` keeps the part of a wheel movement that was too small for a whole step, for the next call.
 */
export function displaySteps(events: InputEvent[], rest: WheelRest = { x: 0, y: 0 }): DisplayStep[] {
  const steps: DisplayStep[] = [];
  let words: string[] = [];
  const flush = () => {
    if (words.length > 0) steps.push({ xdotool: words });
    words = [];
  };
  const moveTo = (x: number, y: number) => words.push("mousemove", String(Math.max(0, Math.round(x))), String(Math.max(0, Math.round(y))));
  for (const event of events) {
    switch (event.kind) {
      case "mouse":
        moveTo(event.x, event.y);
        if (event.action !== "move") words.push(event.action === "down" ? "mousedown" : "mouseup", BUTTONS[event.button ?? "left"]);
        break;
      case "wheel": {
        moveTo(event.x, event.y);
        rest.x += event.deltaX;
        rest.y += event.deltaY;
        for (const [axis, back, forward] of [["y", "4", "5"], ["x", "6", "7"]] as const) {
          const whole = Math.trunc(rest[axis] / WHEEL_STEP);
          if (whole === 0) continue;
          rest[axis] -= whole * WHEEL_STEP;
          words.push("click", "--repeat", String(Math.min(MAX_WHEEL_STEPS, Math.abs(whole))), "--delay", "0", whole > 0 ? forward : back);
        }
        break;
      }
      case "key": {
        const keysym = toKeysym(event.key);
        if (keysym) words.push(event.action === "down" ? "keydown" : "keyup", keysym);
        break;
      }
      case "text":
        flush();
        if ([...event.text].some((character) => (character.codePointAt(0) ?? 0) > 0xffff)) {
          // An emoji is on no keyboard xdotool can make up. It goes the way a paste goes.
          steps.push({ clipboard: event.text });
        } else {
          // The text is read from xdotool's input, so that none of it can be taken for an option of xdotool.
          steps.push({ xdotool: ["type", "--delay", /^[\x20-\x7e]*$/.test(event.text) ? "0" : UNUSUAL_LETTER_PAUSE_MS, "--file", "-"], stdin: event.text });
        }
        break;
      case "paste":
        flush();
        steps.push({ clipboard: event.text });
        break;
    }
  }
  flush();
  return steps;
}

// ---------------------------------------------------------------------------
// The display itself
// ---------------------------------------------------------------------------

export interface DisplayOptions {
  width: number;
  height: number;
  /** A folder only the browser's user can read. The picture file and the display's key are kept in it. */
  folder: string;
  log?(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void;
}

const START_TIMEOUT_MS = 10_000;
const STEP_TIMEOUT_MS = 5_000;
/** More text than this is not carried from the display's clipboard to the viewer's. */
const MAX_COPY_CHARS = 1_000_000;

/**
 * The key of the display, in the file format X programs read ("Xauthority").
 * Without a key every program on the machine could watch the display and type into it.
 * The entry is written for "any display", so it is right whatever number Xvfb picks.
 */
export function authorityFile(cookie: Buffer): Buffer {
  const text = (value: string | Buffer) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const anyHost = Buffer.from([0xff, 0xff]);
  return Buffer.concat([anyHost, text(""), text(""), text("MIT-MAGIC-COOKIE-1"), text(cookie)]);
}

export class VirtualDisplay {
  private server: ChildProcess | null = null;
  private name = "";
  private file = -1;
  private framebuffer: Framebuffer | null = null;
  private pixels: Buffer = Buffer.alloc(0);
  private last: Buffer = Buffer.alloc(0);
  private rgb: Buffer = Buffer.alloc(0);
  private readonly wheelRest: WheelRest = { x: 0, y: 0 };

  constructor(private readonly options: DisplayOptions) {}

  get running(): boolean {
    return this.server !== null;
  }

  get size(): { width: number; height: number } {
    return { width: this.options.width, height: this.options.height };
  }

  private get authority(): string {
    return path.join(this.options.folder, "display-key");
  }

  /** What a program needs in its environment to draw on this display. */
  get env(): Record<string, string> {
    return { DISPLAY: this.name, XAUTHORITY: this.authority };
  }

  async start(): Promise<void> {
    if (this.server) return;
    const missing = missingPrograms();
    if (missing.length > 0) throw new Error(`The window view needs these programs on the machine: ${missing.join(", ")}.`);
    const { width, height, folder } = this.options;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(this.authority, authorityFile(randomBytes(16)), { mode: 0o600 });
    // Xvfb picks a free display number itself and writes it to its fourth channel when it is ready.
    // No pointer of its own is drawn (`-nocursor`): the viewer already sees their own computer's pointer over the
    // picture, and a second one that follows it late only gets in the way.
    const server = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp", "-noreset", "-nocursor", "-fbdir", folder, "-auth", this.authority], {
      stdio: ["ignore", "ignore", "pipe", "pipe"],
    });
    let complaint = "";
    server.stderr?.on("data", (chunk: Buffer) => {
      complaint = (complaint + chunk.toString()).slice(-2_000);
    });
    try {
      const number = await new Promise<string>((resolve, reject) => {
        let written = "";
        const timer = setTimeout(() => reject(new Error("The display did not start in time.")), START_TIMEOUT_MS);
        server.stdio[3]?.on("data", (chunk: Buffer) => {
          written += chunk.toString();
          if (written.includes("\n")) {
            clearTimeout(timer);
            resolve(written.trim());
          }
        });
        server.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        server.once("exit", () => {
          clearTimeout(timer);
          reject(new Error(`The display could not start. ${complaint.trim().split("\n").pop() ?? ""}`.trim()));
        });
      });
      this.name = `:${number}`;
      this.file = openSync(path.join(folder, "Xvfb_screen0"), "r");
      const head = Buffer.alloc(XWD_FIXED_HEADER);
      readSync(this.file, head, 0, head.length, 0);
      this.framebuffer = parseXwdHeader(head);
      const bytes = this.framebuffer.bytesPerLine * this.framebuffer.height;
      this.pixels = Buffer.alloc(bytes);
      this.last = Buffer.alloc(0);
      this.rgb = Buffer.alloc(this.framebuffer.width * this.framebuffer.height * 3);
    } catch (error) {
      server.kill("SIGKILL");
      this.closeFile();
      throw error;
    }
    this.server = server;
    server.once("exit", () => {
      if (this.server === server) {
        this.server = null;
        this.closeFile();
        this.options.log?.("warn", "the display stopped by itself");
      }
    });
    this.options.log?.("info", "display started", { display: this.name, width, height });
  }

  private closeFile(): void {
    if (this.file >= 0) closeSync(this.file);
    this.file = -1;
    this.framebuffer = null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.closeFile();
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          server.kill("SIGKILL");
          resolve();
        }, 3_000);
        server.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        server.kill("SIGTERM");
      });
    }
    await rm(path.join(this.options.folder, "Xvfb_screen0"), { force: true });
    await rm(this.authority, { force: true });
  }

  /**
   * The display as a JPEG, or null when nothing changed since the last picture that was made.
   * `always` makes a picture even then: a viewer that has just come needs one.
   */
  async picture(quality: number, always = false): Promise<Buffer | null> {
    const framebuffer = this.framebuffer;
    if (!framebuffer || this.file < 0) return null;
    readSync(this.file, this.pixels, 0, this.pixels.length, framebuffer.offset);
    if (!always && this.last.length === this.pixels.length && this.last.equals(this.pixels)) return null;
    if (this.last.length !== this.pixels.length) this.last = Buffer.alloc(this.pixels.length);
    this.pixels.copy(this.last);
    toRgb(this.pixels, framebuffer, this.rgb);
    // Loaded only here: a machine that never shows the window does not need the picture library to work.
    const { default: sharp } = await import("sharp");
    return sharp(this.rgb, { raw: { width: framebuffer.width, height: framebuffer.height, channels: 3 } }).jpeg({ quality }).toBuffer();
  }

  /** Give the viewer's pointer movements, clicks, keys and text to the display, in order. */
  async input(events: InputEvent[]): Promise<void> {
    if (!this.server) return;
    for (const step of displaySteps(events, this.wheelRest)) {
      if ("clipboard" in step) {
        // xclip keeps the text for whoever pastes next and steps into the background by itself.
        await this.run("xclip", ["-selection", "clipboard", "-in"], step.clipboard, false);
        await this.run("xdotool", ["key", "--clearmodifiers", "ctrl+v"]);
      } else {
        await this.run("xdotool", step.xdotool, step.stdin);
      }
    }
  }

  /** Run one program on this display. It gets `stdin` as its input, if any. A problem is logged and not thrown: one lost key must not stop the next. */
  /** The text on the display's clipboard, or nothing when it is empty or holds no text. */
  private clipboardText(): Promise<string> {
    return this.run("xclip", ["-out", "-selection", "clipboard", "-target", "UTF8_STRING"], undefined, true, true);
  }

  /**
   * Copy, or cut, what is selected in the window, and return it as text.
   * The clipboard is emptied first, so that text found in it afterwards can only be what was just copied. When nothing
   * was selected, nothing is returned and the clipboard gets back what it held.
   */
  async copy(cut = false): Promise<string> {
    if (!this.server) return "";
    const before = await this.clipboardText();
    await this.run("xclip", ["-selection", "clipboard", "-in"], "", false);
    await this.run("xdotool", ["key", "--clearmodifiers", cut ? "ctrl+x" : "ctrl+c"]);
    let text = "";
    for (let tries = 0; tries < 15 && !text; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      text = await this.clipboardText();
    }
    if (!text && before) await this.run("xclip", ["-selection", "clipboard", "-in"], before, false);
    return text.slice(0, MAX_COPY_CHARS);
  }

  run(program: string, words: string[], stdin?: string, wait = true, quiet = false): Promise<string> {
    return new Promise((resolve) => {
      // UTF-8 is named here because a service often runs with no language set, and xdotool then refuses every letter outside ASCII.
      const child = spawn(program, words, { env: { ...process.env, LC_ALL: "C.UTF-8", ...this.env }, stdio: ["pipe", wait ? "pipe" : "ignore", wait ? "pipe" : "ignore"] });
      let out = "";
      let complaint = "";
      child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => (complaint += chunk.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), STEP_TIMEOUT_MS);
      const done = (code: number | null) => {
        clearTimeout(timer);
        // `quiet` is for a question whose "no" is an ordinary answer, such as an empty clipboard.
        if (code !== 0 && complaint && !quiet) this.options.log?.("warn", `${program} complained`, { message: complaint.trim().split("\n")[0]?.slice(0, 200) });
        resolve(out);
      };
      child.once("error", (error) => {
        this.options.log?.("warn", `${program} did not run`, { message: error.message });
        done(1);
      });
      child.once("exit", done);
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin ?? "");
    });
  }
}
