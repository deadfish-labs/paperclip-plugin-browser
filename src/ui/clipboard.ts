/**
 * Put text on the viewer's own clipboard while that text is still on its way from the remote browser.
 *
 * A browser lets a page write to the clipboard only while a key press or a click is being handled. So the write is
 * started at once, and the text follows. When no text comes, nothing is written: the clipboard keeps what it had.
 * Resolves to whether something was written.
 */
export async function writeToClipboardLater(text: Promise<string>, clipboard: Clipboard | undefined = globalThis.navigator?.clipboard): Promise<boolean> {
  if (!clipboard) return false;
  if (typeof ClipboardItem === "function" && typeof clipboard.write === "function") {
    const blob = text.then((value) => {
      if (!value) throw new Error("Nothing was copied.");
      return new Blob([value], { type: "text/plain" });
    });
    // The failure is dealt with through `write` below.
    blob.catch(() => undefined);
    try {
      await clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return true;
    } catch {
      // Nothing came, or this browser wants the text at hand. The plain way below settles both.
    }
  }
  const value = await text.catch(() => "");
  if (!value) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
