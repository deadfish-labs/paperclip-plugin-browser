/**
 * The live picture, drawn on a canvas.
 *
 * It is a canvas and not an image element on purpose. The viewer's own browser treats an image as a thing of its own:
 * a right click selects it (and, in Safari, the text it finds in it), it can be dragged, it has a menu. A canvas is
 * just a painted area, so the pointer and the keys only ever reach the remote browser.
 */

type Decoded = { source: CanvasImageSource; width: number; height: number; close(): void };

async function decode(data: string): Promise<Decoded> {
  const bytes = Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0));
  const blob = new Blob([bytes], { type: "image/jpeg" });
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // An older browser without this for a file: the image element below does the same.
    }
  }
  const address = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = address;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** Draw one JPEG picture (base64) on the canvas. The canvas takes the picture's size. */
export async function drawPicture(canvas: HTMLCanvasElement, data: string): Promise<void> {
  const picture = await decode(data);
  try {
    if (canvas.width !== picture.width || canvas.height !== picture.height) {
      canvas.width = picture.width;
      canvas.height = picture.height;
    }
    canvas.getContext("2d")?.drawImage(picture.source, 0, 0);
  } finally {
    picture.close();
  }
}

/**
 * Pictures arrive faster than they are drawn now and then. Only the newest one that waits is drawn: a viewer skips
 * pictures, it never falls behind. A picture that cannot be read is left out, and the last good one stays.
 */
export function createPictureDrawer(canvas: () => HTMLCanvasElement | null): (data: string) => void {
  let waiting: string | null = null;
  let busy = false;
  return (data) => {
    waiting = data;
    if (busy) return;
    busy = true;
    void (async () => {
      while (waiting !== null) {
        const next = waiting;
        waiting = null;
        const target = canvas();
        if (target) await drawPicture(target, next).catch(() => undefined);
      }
      busy = false;
    })();
  };
}
