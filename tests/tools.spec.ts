import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserManager } from "../src/browser/manager.js";
import { resolveConfig } from "../src/config.js";
import manifest from "../src/manifest.js";
import { READING_CHARS, TOOLS, newToolMemory, parseStep, runTool, type ToolMemory } from "../src/tools.js";

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const PAGE = `<!doctype html>
<html>
  <head><title>Shop</title></head>
  <body>
    <h1>Shop</h1>
    <button id="go">Buy</button>
    <label>Name <input id="name" /></label>
    <label>Size <select id="size"><option>Small</option><option>Big</option></select></label>
    <a href="/long">Long page</a>
    <a href="/other" target="_blank" rel="opener">In a new window</a>
    <div style="height: 3000px"></div>
    <script>
      document.getElementById("go").addEventListener("click", () => { document.title = "Bought"; });
      document.getElementById("name").addEventListener("keydown", (event) => { if (event.key === "Enter") document.title = "Hello " + event.target.value; });
      document.getElementById("size").addEventListener("change", (event) => { document.title = "Size " + event.target.value; });
      addEventListener("scroll", () => { if (scrollY > 100) document.title = "Scrolled"; });
      addEventListener("keydown", (event) => { if (event.key === "Escape") document.title = "Escaped"; });
    </script>
  </body>
</html>`;

const LONG = `<!doctype html><html><head><title>Long</title></head><body>${Array.from({ length: 900 }, (_, index) => `<p>Line number ${index} of a long page with some words in it.</p>`).join("")}<button>Last button</button></body></html>`;

/** The name a reading gives to a part, for example the button "Buy" -> e3. */
function refOf(reading: string, part: string): string {
  const line = reading.split("\n").find((candidate) => candidate.includes(part) && candidate.includes("[ref="));
  const ref = line?.match(/\[ref=([a-z0-9]+)\]/)?.[1];
  if (!ref) throw new Error(`No part named ${part} in:\n${reading.slice(0, 1500)}`);
  return ref;
}

describe.skipIf(!hasChromium)("the agents' tools with a real Chromium", () => {
  let server: Server;
  let address: string;
  let profileDir: string;
  let manager: BrowserManager;
  let memory: ToolMemory;
  const tool = (name: string, params: Record<string, unknown>, agent = "agent-a") => runTool(name, params, agent, manager, memory);
  const frontTab = () => manager.state().tabs.find((tab) => tab.active)?.id;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(request.url === "/long" ? LONG : request.url === "/other" ? "<title>Other</title><p>Another window</p>" : PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    profileDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-browser-tools-"));
    manager = new BrowserManager({
      profileDir,
      config: resolveConfig({ headless: true, viewportWidth: 800, viewportHeight: 600, sandbox: process.env.BROWSER_TEST_NO_SANDBOX !== "1" }),
      emit: () => undefined,
    });
    memory = newToolMemory();
    await manager.start();
  });

  afterAll(async () => {
    await manager?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileDir, { recursive: true, force: true });
  });

  it("opens a page in the agent's own tab, behind the tab people look at, and reads it", async () => {
    const front = frontTab();
    const reading = await tool("open", { url: address });
    const own = memory.tabOf.get("agent-a");
    expect(own).toBeDefined();
    expect(own).not.toBe(front);
    expect(frontTab()).toBe(front);
    expect(reading.split("\n")[0]).toBe(`Tab ${own} · Shop`);
    expect(reading).toContain(address);
    expect(reading).toMatch(/button "Buy" \[ref=(?:f\d+)?e\d+\]/);
    expect(reading).toMatch(/textbox "Name" \[ref=(?:f\d+)?e\d+\]/);
  });

  it("clicks a part by the name the reading gave it, and answers with the page as it is afterwards", async () => {
    const reading = await tool("read", {});
    const after = await tool("act", { do: "click", ref: refOf(reading, 'button "Buy"') });
    expect(after.split("\n")[0]).toContain("· Bought");
  });

  it("types into a field and presses Enter", async () => {
    const reading = await tool("read", {});
    const after = await tool("act", { do: "type", ref: `[ref=${refOf(reading, 'textbox "Name"')}]`, text: "Ana", enter: true });
    expect(after.split("\n")[0]).toContain("· Hello Ana");
  });

  it("chooses an option, presses a key and scrolls", async () => {
    const reading = await tool("read", {});
    expect((await tool("act", { do: "select", ref: refOf(reading, 'combobox "Size"'), text: "Big" })).split("\n")[0]).toContain("· Size Big");
    expect((await tool("act", { do: "press", text: "Escape" })).split("\n")[0]).toContain("· Escaped");
    expect((await tool("act", { do: "scroll", by: 800 })).split("\n")[0]).toContain("· Scrolled");
  });

  it("says in plain words when a part is not there or a call is not complete", async () => {
    const started = Date.now();
    expect(await tool("act", { do: "click", ref: "e99999" })).toBe("Problem: That part is no longer on the page. Read the page again and use the new names.");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await tool("act", { do: "click" })).toMatch(/^Problem: click needs ref/);
    expect(await tool("act", { do: "dance" })).toMatch(/^Problem: do must be one of/);
    expect(await tool("read", { tabId: "t999" })).toMatch(/^Problem: Tab t999 is not open/);
    expect(await tool("open", { url: "file:///etc/passwd" })).toBe("Problem: That is not a web address.");
  });

  it("reads a long page in pieces without taking it again", async () => {
    const first = await tool("open", { url: `${address}long` });
    const more = Number(first.match(/read with from=(\d+)/)?.[1]);
    expect(more).toBeGreaterThan(READING_CHARS - 200);
    expect(more).toBeLessThanOrEqual(READING_CHARS);
    expect(first).toContain("Line number 0 of");
    expect(first).not.toContain("Last button");
    let piece = first;
    let rest = "";
    for (let guard = 0; guard < 20; guard += 1) {
      const next = piece.match(/read with from=(\d+)/)?.[1];
      if (!next) break;
      piece = await tool("read", { from: Number(next) });
      rest += piece;
    }
    expect(rest).toMatch(/button "Last button" \[ref=(?:f\d+)?e\d+\]/);
    // No line is torn between two pieces.
    expect(rest).not.toMatch(/\[ref=[a-z0-9]*\n/);
    // The name from a later piece still works: the pieces are one reading.
    expect(await tool("act", { do: "click", ref: refOf(rest, 'button "Last button"') })).toContain("· Long");
  });

  it("gives each agent its own tab and lists whose is whose", async () => {
    await tool("open", { url: address }, "agent-a");
    await tool("open", { url: `${address}other` }, "agent-b");
    const a = memory.tabOf.get("agent-a");
    const b = memory.tabOf.get("agent-b");
    expect(a).not.toBe(b);
    const listForA = await tool("tabs", {}, "agent-a");
    expect(listForA).toMatch(new RegExp(`^${a} · .*\\(yours\\)$`, "m"));
    expect(listForA).toMatch(new RegExp(`^${b} · Other · .*other$`, "m"));
    expect(listForA).toMatch(/\(in front for people\)$/m);
    // An agent may work in another tab when it names it, for example one a person prepared.
    expect((await tool("read", { tabId: b }, "agent-a")).split("\n")[0]).toBe(`Tab ${b} · Other`);
    expect(memory.tabOf.get("agent-a")).toBe(a);
  });

  it("keeps a window that an agent's page opens behind the tab people look at", async () => {
    const front = frontTab();
    const reading = await tool("open", { url: address }, "agent-a");
    const before = manager.state().tabs.length;
    await tool("act", { do: "click", ref: refOf(reading, 'link "In a new window"') }, "agent-a");
    expect(manager.state().tabs.length).toBe(before + 1);
    expect(frontTab()).toBe(front);
  });

  it("opens one more tab on request and closes the agent's tab", async () => {
    const first = memory.tabOf.get("agent-a");
    await tool("open", { url: address, newTab: true }, "agent-a");
    const second = memory.tabOf.get("agent-a");
    expect(second).not.toBe(first);
    expect(await tool("close", {}, "agent-a")).toBe(`Closed tab ${second}.`);
    expect(manager.hasTab(second ?? "")).toBe(false);
    expect(await tool("read", {}, "agent-a")).toBe("Problem: You have no tab yet. `open` gives you one.");
  });

  it("starts the browser with the mark that keeps it out of Paperclip's own API", async () => {
    // Chromium shows its environment to nobody, so this looks at the process the test machine runs.
    const { execFileSync } = await import("node:child_process");
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const list = execFileSync("ps", process.platform === "linux" ? ["eww", "-o", "command", "-C", "chrome,chrome-headless-shell,headless_shell,chromium"] : ["eww", "-ax", "-o", "command"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const mine = list.split("\n").filter((line) => line.includes(profileDir));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.some((line) => line.includes("PAPERCLIP_RUN_ID=paperclip-plugin-browser"))).toBe(true);
  });
});

describe("the tools as Paperclip sees them", () => {
  it("has a manifest that Paperclip's own check accepts", () => {
    const result = pluginManifestV1Schema.safeParse(manifest);
    expect(result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)).toEqual([]);
  });

  it("declares every tool once, with short texts", () => {
    const names = TOOLS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    const sent = JSON.stringify(TOOLS.map(({ name, description, parametersSchema }) => ({ name, description, parametersSchema })));
    // What every run of an agent with the tools pays for. About four characters make a token.
    expect(sent.length).toBeLessThan(2_200);
  });

  it("reads a step from what a model sends", () => {
    expect(parseStep({ do: "click", ref: "e12" })).toEqual({ do: "click", ref: "e12" });
    expect(parseStep({ do: "click", ref: "[ref=f1e3]" })).toEqual({ do: "click", ref: "f1e3" });
    expect(parseStep({ do: "type", ref: "e2", text: "" })).toEqual({ do: "type", ref: "e2", text: "", enter: false });
    expect(parseStep({ do: "scroll" })).toEqual({ do: "scroll", by: 600 });
    expect(parseStep({ do: "scroll", by: -999_999 })).toEqual({ do: "scroll", by: -20_000 });
    expect(() => parseStep({ do: "click", ref: "#buy; drop" })).toThrow(/not the name of a part/);
    expect(() => parseStep({ do: "press" })).toThrow(/press needs text/);
  });
});
