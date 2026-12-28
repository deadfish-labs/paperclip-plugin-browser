import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { announceMenuEntry, isMenuEntryShown, subscribeMenuEntry } from "../src/ui/menu.js";

/**
 * The placing of the row is tried in a real Chromium, on a copy of the sidebar that Paperclip 2026.1221.0 draws.
 * Skipped on a machine without Chromium: run `npx playwright-core install chromium` to get it.
 */
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

const SIDEBAR = `
  <aside class="coordinator-sidebar design-sidebar w-full">
    <nav class="design-sidebar-navigation" aria-label="Workspace navigation">
      <div class="design-sidebar-primary">
        <button class="design-sidebar-new-task">New task</button>
        <div class="design-sidebar-primary my-2" id="rows">
          <a class="design-sidebar-item" href="/ACME/chats">Chat</a>
          <div class="group/coordinator-new relative" id="tasks-row">
            <a class="design-sidebar-item pr-9" href="/ACME/issues">Tasks</a>
            <button aria-label="New task"></button>
          </div>
          <a class="design-sidebar-item" href="/ACME/decisions" id="inbox-row">Inbox</a>
          <div id="pins"><a class="design-sidebar-item" href="/ACME/routines">Routines</a></div>
        </div>
        <button class="design-sidebar-item">More</button>
      </div>
      <div class="design-sidebar-recents">
        <a class="design-sidebar-item" href="/ACME/issues/ACME-87">A recent task</a>
      </div>
    </nav>
  </aside>`;

const CLASSIC_SIDEBAR = `<aside><nav><a href="/ACME/issues">Tasks</a><a href="/ACME/inbox">Inbox</a></nav></aside>`;

interface MenuInPage {
  createMenuMount(doc: Document): HTMLElement;
  placeMenuMount(doc: Document, mount: HTMLElement): boolean;
  findHostBackRow(page: Element): HTMLElement | null;
  hideHostBackRow(page: Element): () => void;
}

/** A plugin page as Paperclip 2026.1221.0 draws it: a row with a "Back" link, then the plugin's own page. */
const PLUGIN_PAGE = `
  <div class="space-y-4">
    <div class="flex items-center gap-2" id="back-row"><a href="/ACME/dashboard"><svg></svg> Back </a></div>
    <div id="slot"><div><div id="page">The plugin's page</div></div></div>
  </div>`;

/** Place the holder in the page and say where it ended up. */
async function place(page: Page): Promise<{ placed: boolean; after: string | null; before: string | null; holders: number }> {
  return page.evaluate(() => {
    const menu = (window as unknown as { BrowserMenu: MenuInPage }).BrowserMenu;
    const kept = window as unknown as { mount?: HTMLElement };
    kept.mount ??= menu.createMenuMount(document);
    const placed = menu.placeMenuMount(document, kept.mount);
    return {
      placed,
      after: kept.mount.previousElementSibling?.id ?? null,
      before: kept.mount.nextElementSibling?.id ?? null,
      holders: document.querySelectorAll("[data-paperclip-plugin-browser-menu]").length,
    };
  });
}

describe.skipIf(!hasChromium)("the row in Paperclip's newer sidebar", () => {
  let browser: Browser;
  let page: Page;
  let script = "";

  beforeAll(async () => {
    const bundle = await build({ entryPoints: ["src/ui/menu.ts"], bundle: true, format: "iife", globalName: "BrowserMenu", write: false, logLevel: "silent" });
    script = bundle.outputFiles[0]?.text ?? "";
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.setContent(`<!doctype html><html><body>${SIDEBAR}</body></html>`);
    await page.addScriptTag({ content: script });
  });

  it("goes right under Inbox, above the pinned rows", async () => {
    expect(await place(page)).toEqual({ placed: true, after: "inbox-row", before: "pins", holders: 1 });
  });

  it("stays where it is when asked again", async () => {
    await place(page);
    const changes = await page.evaluate(async () => {
      let count = 0;
      const observer = new MutationObserver((records) => {
        count += records.length;
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const menu = (window as unknown as { BrowserMenu: MenuInPage }).BrowserMenu;
      menu.placeMenuMount(document, (window as unknown as { mount: HTMLElement }).mount);
      await new Promise((done) => setTimeout(done, 50));
      observer.disconnect();
      return count;
    });
    expect(changes).toBe(0);
  });

  it("goes under Tasks in a sidebar without an Inbox row", async () => {
    await page.evaluate(() => document.getElementById("inbox-row")?.remove());
    expect(await place(page)).toMatchObject({ placed: true, after: "tasks-row", before: "pins" });
  });

  it("comes back after Paperclip draws the sidebar again", async () => {
    await place(page);
    await page.evaluate((html) => {
      document.querySelector("aside")?.remove();
      document.body.insertAdjacentHTML("beforeend", html);
    }, SIDEBAR);
    expect(await place(page)).toEqual({ placed: true, after: "inbox-row", before: "pins", holders: 1 });
  });

  it("moves back under Inbox when a row is drawn in between", async () => {
    await place(page);
    await page.evaluate(() => document.getElementById("inbox-row")?.insertAdjacentHTML("afterend", '<a id="late" href="/ACME/x">Late</a>'));
    expect(await place(page)).toMatchObject({ placed: true, after: "inbox-row", before: "late" });
  });

  it("is taken out of the page when that sidebar is not there", async () => {
    await place(page);
    await page.evaluate((html) => {
      document.querySelector("aside")?.remove();
      document.body.insertAdjacentHTML("beforeend", html);
    }, CLASSIC_SIDEBAR);
    expect(await place(page)).toEqual({ placed: false, after: null, before: null, holders: 0 });
  });
});

describe("is an entry in a sidebar right now", () => {
  it("counts entries as they come and go and tells its listeners", () => {
    let told = 0;
    const stop = subscribeMenuEntry(() => {
      told += 1;
    });
    expect(isMenuEntryShown()).toBe(false);
    const first = announceMenuEntry();
    const second = announceMenuEntry();
    expect(isMenuEntryShown()).toBe(true);
    first();
    first();
    expect(isMenuEntryShown()).toBe(true);
    second();
    expect(isMenuEntryShown()).toBe(false);
    expect(told).toBe(4);
    stop();
    announceMenuEntry()();
    expect(told).toBe(4);
  });
});

describe.skipIf(!hasChromium)("Paperclip's Back link above the Browser page", () => {
  let browser: Browser;
  let page: Page;
  let script = "";
  const open = async (html: string) => {
    page = await browser.newPage();
    await page.setContent(`<!doctype html><html><head><style>.flex { display: flex; }</style></head><body>${html}</body></html>`);
    await page.addScriptTag({ content: script });
  };
  const shown = () => page.evaluate(() => getComputedStyle(document.getElementById("back-row") as HTMLElement).display !== "none");

  beforeAll(async () => {
    const bundle = await build({ entryPoints: ["src/ui/menu.ts"], bundle: true, format: "iife", globalName: "BrowserMenu", write: false, logLevel: "silent" });
    script = bundle.outputFiles[0]?.text ?? "";
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("is hidden while the page is open, and comes back afterwards", async () => {
    await open(PLUGIN_PAGE);
    expect(await shown()).toBe(true);
    await page.evaluate(() => {
      const menu = (window as unknown as { BrowserMenu: MenuInPage }).BrowserMenu;
      (window as unknown as { putBack: () => void }).putBack = menu.hideHostBackRow(document.getElementById("page") as HTMLElement);
    });
    expect(await shown()).toBe(false);
    await page.evaluate(() => (window as unknown as { putBack: () => void }).putBack());
    expect(await shown()).toBe(true);
  });

  it("leaves alone a row that holds more than the link, and a page without such a row", async () => {
    await open(PLUGIN_PAGE.replace(" Back </a>", " Back </a><button>Something else</button>"));
    const found = () =>
      page.evaluate(() => (window as unknown as { BrowserMenu: MenuInPage }).BrowserMenu.findHostBackRow(document.getElementById("page") as HTMLElement)?.id ?? null);
    expect(await found()).toBe(null);
    await open(`<div><div id="page">Alone</div></div>`);
    expect(await found()).toBe(null);
  });
});
