import { existsSync } from "node:fs";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** The drawing is tried in a real Chromium. Skipped on a machine without one. */
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

interface PictureInPage {
  drawPicture(canvas: HTMLCanvasElement, data: string): Promise<void>;
  createPictureDrawer(canvas: () => HTMLCanvasElement | null): (data: string) => void;
}

const jpeg = async (width: number, height: number, background: { r: number; g: number; b: number }): Promise<string> =>
  (await sharp({ create: { width, height, channels: 3, background } }).jpeg({ quality: 90 }).toBuffer()).toString("base64");

describe.skipIf(!hasChromium)("the live picture on a canvas", () => {
  let browser: Browser;
  let page: Page;
  let script = "";

  /** The canvas's size and the colour in its middle. */
  const seen = () =>
    page.evaluate(() => {
      const canvas = document.getElementById("picture") as HTMLCanvasElement;
      const dot = canvas.getContext("2d")?.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data ?? [0, 0, 0];
      return { width: canvas.width, height: canvas.height, red: dot[0] ?? 0, green: dot[1] ?? 0, blue: dot[2] ?? 0 };
    });

  beforeAll(async () => {
    const bundle = await build({ entryPoints: ["src/ui/picture.ts"], bundle: true, format: "iife", globalName: "BrowserPicture", write: false, logLevel: "silent" });
    script = bundle.outputFiles[0]?.text ?? "";
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.setContent(`<!doctype html><html><body><canvas id="picture"></canvas></body></html>`);
    await page.addScriptTag({ content: script });
  });

  it("draws a picture and takes its size", async () => {
    await page.evaluate((data) => (window as unknown as { BrowserPicture: PictureInPage }).BrowserPicture.drawPicture(document.getElementById("picture") as HTMLCanvasElement, data), await jpeg(320, 200, { r: 200, g: 30, b: 30 }));
    const now = await seen();
    expect(now).toMatchObject({ width: 320, height: 200 });
    expect(now.red).toBeGreaterThan(170);
    expect(now.blue).toBeLessThan(70);
  });

  it("draws the newest of the pictures that wait, and keeps the last good one when one cannot be read", async () => {
    const red = await jpeg(320, 200, { r: 200, g: 30, b: 30 });
    const blue = await jpeg(640, 400, { r: 30, g: 30, b: 200 });
    await page.evaluate(
      async ([first, second]) => {
        const draw = (window as unknown as { BrowserPicture: PictureInPage }).BrowserPicture.createPictureDrawer(() => document.getElementById("picture") as HTMLCanvasElement);
        draw(first ?? "");
        draw("not a picture");
        draw(second ?? "");
        await new Promise((done) => setTimeout(done, 400));
        draw("not a picture either");
        await new Promise((done) => setTimeout(done, 200));
      },
      [red, blue],
    );
    const now = await seen();
    expect(now).toMatchObject({ width: 640, height: 400 });
    expect(now.blue).toBeGreaterThan(170);
    expect(now.red).toBeLessThan(70);
  });
});
