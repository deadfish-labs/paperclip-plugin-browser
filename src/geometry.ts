import type { Viewport } from "./protocol.js";

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Fit {
  scale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

/** Where a picture of size `frame` lands inside a box when it is scaled to fit and centred. */
export function fitContain(box: { width: number; height: number }, frame: Viewport): Fit {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return { scale: 0, offsetX: 0, offsetY: 0, width: 0, height: 0 };
  }
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  return { scale, offsetX: (box.width - width) / 2, offsetY: (box.height - height) / 2, width, height };
}

/**
 * Turn a pointer position on the screen into a position on the page in the remote browser.
 * Returns null when the pointer is on the empty band beside the picture.
 */
export function toPagePoint(clientX: number, clientY: number, box: Box, frame: Viewport): { x: number; y: number } | null {
  const fit = fitContain(box, frame);
  if (fit.scale === 0) return null;
  const x = (clientX - box.left - fit.offsetX) / fit.scale;
  const y = (clientY - box.top - fit.offsetY) / fit.scale;
  if (x < 0 || y < 0 || x > frame.width || y > frame.height) return null;
  return { x: Math.min(frame.width - 1, Math.round(x)), y: Math.min(frame.height - 1, Math.round(y)) };
}
