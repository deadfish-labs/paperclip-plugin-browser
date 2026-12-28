import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** Writing to the clipboard is tried in a real Chromium. Skipped on a machine without one. */
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

interface ClipboardInPage {
  writeToClipboardLater(text: Promise<string>): Promise<boolean>;
}

describe.skipIf(!hasChromium)("text from the remote browser on the viewer's own clipboard", () => {
  let server: Server;
  let browser: Browser;
  let page: Page;
  let script = "";
  let address = "";

  beforeAll(async () => {
    const bundle = await build({ entryPoints: ["src/ui/clipboard.ts"], bundle: true, format: "iife", globalName: "BrowserClipboard", write: false, logLevel: "silent" });
    script = bundle.outputFiles[0]?.text ?? "";
    // A browser gives a page its clipboard only on a safe address. This machine's own address counts as one.
    server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html><body>clipboard</body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    page = await context.newPage();
    await page.goto(address);
    await page.addScriptTag({ content: script });
  });

  it("writes text that arrives a moment later", async () => {
    const written = await page.evaluate(() =>
      (window as unknown as { BrowserClipboard: ClipboardInPage }).BrowserClipboard.writeToClipboardLater(new Promise((arrive) => setTimeout(() => arrive("from the remote browser: ção 😀"), 200))),
    );
    expect(written).toBe(true);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("from the remote browser: ção 😀");
  });

  it("leaves the clipboard as it was when nothing comes, or when the text does not arrive", async () => {
    await page.evaluate(() => navigator.clipboard.writeText("the viewer's own"));
    const results = await page.evaluate(async () => {
      const write = (window as unknown as { BrowserClipboard: ClipboardInPage }).BrowserClipboard.writeToClipboardLater;
      return [await write(Promise.resolve("")), await write(Promise.reject(new Error("the connection broke")))];
    });
    expect(results).toEqual([false, false]);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("the viewer's own");
  });
});
