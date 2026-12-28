import { describe, expect, it } from "vitest";
import { fitContain, toPagePoint } from "../src/geometry.js";

const frame = { width: 1280, height: 800 };

describe("fitContain", () => {
  it("fills the width of a tall box and centres the picture", () => {
    const fit = fitContain({ width: 640, height: 1000 }, frame);
    expect(fit.scale).toBe(0.5);
    expect(fit.width).toBe(640);
    expect(fit.height).toBe(400);
    expect(fit.offsetX).toBe(0);
    expect(fit.offsetY).toBe(300);
  });

  it("fills the height of a wide box and centres the picture", () => {
    const fit = fitContain({ width: 2000, height: 400 }, frame);
    expect(fit.scale).toBe(0.5);
    expect(fit.offsetX).toBe(680);
    expect(fit.offsetY).toBe(0);
  });

  it("gives nothing for an empty box", () => {
    expect(fitContain({ width: 0, height: 100 }, frame).scale).toBe(0);
  });
});

describe("toPagePoint", () => {
  const box = { left: 100, top: 50, width: 640, height: 1000 };

  it("maps the middle of the picture to the middle of the page", () => {
    expect(toPagePoint(100 + 320, 50 + 300 + 200, box, frame)).toEqual({ x: 640, y: 400 });
  });

  it("maps the top left corner of the picture to 0, 0", () => {
    expect(toPagePoint(100, 350, box, frame)).toEqual({ x: 0, y: 0 });
  });

  it("keeps the far corner inside the page", () => {
    expect(toPagePoint(100 + 640, 350 + 400, box, frame)).toEqual({ x: 1279, y: 799 });
  });

  it("gives nothing on the empty band above the picture", () => {
    expect(toPagePoint(300, 100, box, frame)).toBeNull();
  });

  it("gives nothing outside the box", () => {
    expect(toPagePoint(50, 500, box, frame)).toBeNull();
  });
});
