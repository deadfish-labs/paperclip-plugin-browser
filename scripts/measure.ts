/**
 * Measures the live picture on this machine, without Paperclip:
 * pictures per second while a page scrolls, the size of one picture,
 * the time from a click to the next picture, and the browser's memory with three tabs.
 *
 *   npm run measure                 # the default settings
 *   MEASURE_FPS=30 npm run measure  # another limit for pictures per second
 *   MEASURE_HEADED=1 npm run measure  # with a window (on Linux this needs a display, for example Xvfb)
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { BrowserManager } from "../src/browser/manager.js";
import { resolveConfig } from "../src/config.js";

const rows = Array.from({ length: 400 }, (_, index) => {
  const hue = (index * 37) % 360;
  return `<div class="row" style="background:hsl(${hue} 70% 85%)"><b>Row ${index + 1}</b> The quick brown fox jumps over the lazy dog. ${"Lorem ipsum dolor sit amet. ".repeat(3)}</div>`;
}).join("\n");

const PAGE = `<!doctype html>
<html>
  <head>
    <title>Measure</title>
    <style>
      body { margin: 0; font: 16px/1.4 sans-serif; }
      .row { padding: 10px 16px; border-bottom: 1px solid #0002; }
      #flip { position: fixed; right: 20px; top: 20px; width: 220px; height: 80px; font-size: 18px; }
    </style>
  </head>
  <body>
    <button id="flip">Flip</button>
    ${rows}
    <script>
      let on = false;
      document.getElementById("flip").addEventListener("click", () => {
        on = !on;
        document.getElementById("flip").style.background = on ? "#1d4ed8" : "#facc15";
      });
    </script>
  </body>
</html>`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Memory of this browser in megabytes: its main process and every process below it.
 * Only the main process names the profile folder on its command line, so the others are found through their parent.
 */
function browserMemoryMb(profileDir: string): number {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const processes = out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), parent: Number(match[2]), kilobytes: Number(match[3]), command: match[4] ?? "" }));
  const mine = new Set(processes.filter((entry) => entry.command.includes(profileDir)).map((entry) => entry.pid));
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of processes) {
      if (!mine.has(entry.pid) && mine.has(entry.parent)) {
        mine.add(entry.pid);
        grew = true;
      }
    }
  }
  const kilobytes = processes.filter((entry) => mine.has(entry.pid)).reduce((sum, entry) => sum + entry.kilobytes, 0);
  return Math.round(kilobytes / 1024);
}

async function main(): Promise<void> {
  const maxFps = Number(process.env.MEASURE_FPS ?? 10);
  const headless = process.env.MEASURE_HEADED !== "1";
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-browser-measure-"));
  const frames: Array<{ at: number; bytes: number }> = [];
  const config = resolveConfig({ headless, maxFps });
  const manager = new BrowserManager({
    profileDir,
    config,
    emit: (event) => {
      if (event.type === "frame") frames.push({ at: performance.now(), bytes: Math.floor((event.data.length * 3) / 4) });
    },
  });

  try {
    await manager.start();
    await manager.watch();
    await manager.navigate(address);
    await sleep(1_500);

    // 1. Pictures while the page scrolls for five seconds.
    const scrollFrom = frames.length;
    const scrollStart = performance.now();
    while (performance.now() - scrollStart < 5_000) {
      await manager.input([{ kind: "wheel", x: 400, y: 400, deltaX: 0, deltaY: 120 }]);
      await sleep(16);
    }
    const scrollSeconds = (performance.now() - scrollStart) / 1000;
    const scrolled = frames.slice(scrollFrom);
    const scrollBytes = scrolled.reduce((sum, frame) => sum + frame.bytes, 0);

    // 2. From a click to the next picture, twenty times. The page is still before each click.
    const delays: number[] = [];
    for (let round = 0; round < 20; round += 1) {
      await sleep(350);
      const before = frames.length;
      const clickedAt = performance.now();
      await manager.input([
        { kind: "mouse", action: "down", x: 1150, y: 60 },
        { kind: "mouse", action: "up", x: 1150, y: 60 },
      ]);
      const end = performance.now() + 2_000;
      while (frames.length === before && performance.now() < end) await sleep(2);
      const frame = frames[before];
      if (frame) delays.push(frame.at - clickedAt);
    }

    // 3. Memory with three tabs open.
    await manager.openTab(address);
    await manager.openTab(address);
    await sleep(2_000);
    const memoryMb = browserMemoryMb(profileDir);

    const result = {
      machine: `${os.platform()} ${os.arch()}, ${os.cpus().length} cores`,
      settings: { window: headless ? "none" : "normal", page: `${config.viewportWidth} x ${config.viewportHeight}`, quality: config.jpegQuality, mostPicturesPerSecond: config.maxFps },
      whileScrolling: {
        picturesPerSecond: Math.round((scrolled.length / scrollSeconds) * 10) / 10,
        averagePictureKb: scrolled.length ? Math.round(scrollBytes / scrolled.length / 1024) : 0,
        megabytesPerMinute: Math.round((scrollBytes / scrollSeconds) * 60 / 1024 / 1024),
      },
      clickToPictureMs: { median: Math.round(median(delays)), slowest: Math.round(Math.max(0, ...delays)), measured: delays.length },
      memoryWithThreeTabsMb: memoryMb,
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await manager.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileDir, { recursive: true, force: true });
  }
}

await main();
