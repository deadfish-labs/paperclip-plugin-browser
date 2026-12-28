import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BrowserConfig {
  /** Folder that holds one browser profile per company. Logins live here. */
  profileDir: string;
  headless: boolean;
  /**
   * Show the browser's real window: Chromium runs with a window on a display that exists only in memory,
   * and the page shows that whole display. Linux only. When on, `headless` does not count.
   */
  window: boolean;
  viewportWidth: number;
  viewportHeight: number;
  jpegQuality: number;
  maxFps: number;
  startUrl: string;
  /** Path of a Chromium to use instead of Playwright's own. Empty = Playwright's. */
  executablePath: string;
  /** Chromium's own sandbox. Leave it on. */
  sandbox: boolean;
}

export const LIMITS = {
  viewportWidth: { min: 320, max: 3840 },
  viewportHeight: { min: 240, max: 2160 },
  jpegQuality: { min: 10, max: 95 },
  maxFps: { min: 1, max: 30 },
} as const;

export function defaultProfileDir(home: string = os.homedir()): string {
  return path.join(home, ".paperclip-plugin-browser", "profiles");
}

export function defaultConfig(home: string = os.homedir()): BrowserConfig {
  return {
    profileDir: defaultProfileDir(home),
    headless: true,
    window: false,
    viewportWidth: 1280,
    viewportHeight: 800,
    jpegQuality: 60,
    maxFps: 10,
    startUrl: "about:blank",
    executablePath: "",
    sandbox: true,
  };
}

function clampInt(value: unknown, fallback: number, range: { min: number; max: number }): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.round(number)));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Turn what the settings form saved into a complete config. Bad or missing values fall back to the default. */
export function resolveConfig(raw: Record<string, unknown> | null | undefined, home: string = os.homedir()): BrowserConfig {
  const base = defaultConfig(home);
  const input = raw ?? {};
  const profileDir = text(input.profileDir);
  return {
    profileDir: profileDir && path.isAbsolute(profileDir) ? path.normalize(profileDir) : base.profileDir,
    headless: typeof input.headless === "boolean" ? input.headless : base.headless,
    window: typeof input.window === "boolean" ? input.window : base.window,
    viewportWidth: clampInt(input.viewportWidth, base.viewportWidth, LIMITS.viewportWidth),
    viewportHeight: clampInt(input.viewportHeight, base.viewportHeight, LIMITS.viewportHeight),
    jpegQuality: clampInt(input.jpegQuality, base.jpegQuality, LIMITS.jpegQuality),
    maxFps: clampInt(input.maxFps, base.maxFps, LIMITS.maxFps),
    startUrl: text(input.startUrl) || base.startUrl,
    executablePath: text(input.executablePath),
    sandbox: typeof input.sandbox === "boolean" ? input.sandbox : base.sandbox,
  };
}

/** What the settings form should refuse, in plain words. An empty list means the config is fine. */
export function configProblems(raw: Record<string, unknown> | null | undefined): string[] {
  const input = raw ?? {};
  const problems: string[] = [];
  const profileDir = text(input.profileDir);
  if (profileDir && !path.isAbsolute(profileDir)) problems.push("The profile folder must be a full path, starting with /.");
  const executablePath = text(input.executablePath);
  if (executablePath && !path.isAbsolute(executablePath)) problems.push("The browser program must be a full path, starting with /.");
  for (const key of ["viewportWidth", "viewportHeight", "jpegQuality", "maxFps"] as const) {
    const value = input[key];
    if (value === undefined || value === null || value === "") continue;
    const number = Number(value);
    const range = LIMITS[key];
    if (!Number.isFinite(number) || number < range.min || number > range.max) {
      problems.push(`${key} must be a number from ${range.min} to ${range.max}.`);
    }
  }
  const startUrl = text(input.startUrl);
  if (startUrl && normalizeAddress(startUrl) === null) problems.push("The start address is not a web address.");
  return problems;
}

/**
 * Where the display of a real window keeps its picture and its key.
 * In memory where the machine has such a place (`/dev/shm` on Linux): the picture is rewritten all the time and
 * should not wear a disk. The folder is made for its owner only.
 */
export function displayFolderFor(profileDir: string): string {
  const base = existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
  const name = createHash("sha256").update(profileDir).digest("hex").slice(0, 16);
  return path.join(base, `paperclip-plugin-browser-${name}`);
}

/** Each company gets its own profile folder, so logins of one company never show up in another. */
export function profileDirFor(config: BrowserConfig, companyId: string): string {
  const safe = companyId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "default";
  return path.join(config.profileDir, safe);
}

/**
 * Turn what a person types into the address bar into an address the browser can open.
 * Only web pages and blank pages are allowed: no local files, no browser-internal pages.
 */
export function normalizeAddress(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (value === "about:blank") return value;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[^/:]+:\d+(\/|$)/.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname) return null;
  return url.toString();
}
