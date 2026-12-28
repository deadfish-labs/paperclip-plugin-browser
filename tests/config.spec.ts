import path from "node:path";
import { describe, expect, it } from "vitest";
import { configProblems, defaultConfig, normalizeAddress, profileDirFor, resolveConfig } from "../src/config.js";

const home = "/home/someone";

describe("resolveConfig", () => {
  it("gives the defaults for an empty config", () => {
    expect(resolveConfig({}, home)).toEqual(defaultConfig(home));
    expect(resolveConfig(null, home).profileDir).toBe(path.join(home, ".paperclip-plugin-browser", "profiles"));
  });

  it("keeps good values and clamps numbers that are out of range", () => {
    const config = resolveConfig({ profileDir: "/srv/profiles", headless: false, viewportWidth: 99999, jpegQuality: 1, maxFps: "5" }, home);
    expect(config.profileDir).toBe("/srv/profiles");
    expect(config.headless).toBe(false);
    expect(config.viewportWidth).toBe(3840);
    expect(config.jpegQuality).toBe(10);
    expect(config.maxFps).toBe(5);
  });

  it("falls back for a profile folder that is not a full path", () => {
    expect(resolveConfig({ profileDir: "profiles" }, home).profileDir).toBe(defaultConfig(home).profileDir);
  });

  it("leaves the sandbox on unless it is switched off on purpose", () => {
    expect(resolveConfig({}, home).sandbox).toBe(true);
    expect(resolveConfig({ sandbox: "no" }, home).sandbox).toBe(true);
    expect(resolveConfig({ sandbox: false }, home).sandbox).toBe(false);
  });
});

describe("configProblems", () => {
  it("accepts an empty config", () => {
    expect(configProblems({})).toEqual([]);
  });

  it("names every bad value", () => {
    const problems = configProblems({ profileDir: "relative", viewportWidth: 10, startUrl: "file:///etc/passwd" });
    expect(problems).toHaveLength(3);
  });
});

describe("profileDirFor", () => {
  it("gives each company its own folder", () => {
    const config = resolveConfig({ profileDir: "/srv/profiles" }, home);
    expect(profileDirFor(config, "3f0c8a52-6d1e-4b7a-9c35-2e8f41d07b6a")).toBe("/srv/profiles/3f0c8a52-6d1e-4b7a-9c35-2e8f41d07b6a");
  });

  it("cannot be steered out of the profile folder", () => {
    const config = resolveConfig({ profileDir: "/srv/profiles" }, home);
    const dir = profileDirFor(config, "../../etc");
    expect(path.dirname(dir)).toBe("/srv/profiles");
  });
});

describe("normalizeAddress", () => {
  it("adds https to a bare name", () => {
    expect(normalizeAddress("example.com")).toBe("https://example.com/");
    expect(normalizeAddress("  example.com/a?b=1 ")).toBe("https://example.com/a?b=1");
  });

  it("keeps a full web address and a name with a port", () => {
    expect(normalizeAddress("http://127.0.0.1:8080/x")).toBe("http://127.0.0.1:8080/x");
    expect(normalizeAddress("localhost:3000")).toBe("https://localhost:3000/");
  });

  it("allows a blank page", () => {
    expect(normalizeAddress("about:blank")).toBe("about:blank");
  });

  it("refuses local files, scripts and browser-internal pages", () => {
    expect(normalizeAddress("file:///etc/passwd")).toBeNull();
    expect(normalizeAddress("javascript:alert(1)")).toBeNull();
    expect(normalizeAddress("chrome://settings")).toBeNull();
    expect(normalizeAddress("")).toBeNull();
  });
});
