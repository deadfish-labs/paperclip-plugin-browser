# Changelog

## 0.7.1

- The setting "Start address" works again. Since the browser is started like a person's, it opened on its own new-tab page whatever the setting said. The address now goes to Chromium at its start.
- Cleaned up after the drawn view: four functions of the browser manager that nothing called any more are gone, and the security note no longer speaks of the plugin's own address bar.

## 0.7.0

- **Copy out of the remote browser.** Your copy shortcut (and cut) copies what is selected in the remote browser and puts that text on your own computer's clipboard. A short note under the picture says whether it worked. Text only. A copy made with the remote browser's own menu stays in the remote browser.

## 0.6.3

- A right click in the picture no longer turns it blue. The picture was an image element, and the viewer's own browser selected it on a right click (Safari also the text it found in it). It is drawn on a canvas now, and nothing in that area can be selected.
- The browser shows no bars of its own under the address bar (`--disable-infobars`). The Chromium that the plugin installs showed one on every start that said it is a build for testing.

## 0.6.2

- An agent's `scroll` takes effect at once in a tab that is not in front. It used the wheel, and a tab behind the front one is not drawn, so the wheel took effect late there.

## 0.6.1

- Tabs that are not in front run at full speed. The browser is started with the three flags that keep it from slowing such tabs down, as a test library would start it. Without them an agent's scroll or click in its tab behind yours could come too late.

## 0.6.0

- **The real window is the only view.** The drawn view is gone: the page's own row of tabs, its address bar, its Back, Forward and Reload, and the browser without a window behind them. Use Chromium's own tabs and address bar.
- **The plugin now needs Linux** with `Xvfb`, `xdotool` and `xclip`. The settings "Show the real browser window" and "Run without a window" are gone; saved values of them are ignored.
- Chromium's headless shell is no longer used: `npx playwright-core install --no-shell chromium` is enough.
- The tab list for agents no longer says which tab is in front: the browser does not tell.
- Removed: `npm run measure`, which measured the drawn view.
- The page shows nothing but the Start or Stop button above the window: its line of text is gone, and Paperclip's own "Back" link above the page is hidden while the Browser page is open.
- The display no longer draws a pointer of its own. You see only your own computer's pointer, where there were two that moved at different speeds.

## 0.5.0

- **With the real window, the browser is started like a person's browser.** The plugin runs Chromium itself with a debugging port on the machine's own address and attaches to it, where it used to let a test library start the browser over a pipe. Sites that refuse a sign-in in a browser a test program started, like Google, now take the sign-in right in the window.
- **Know the price:** the port has no password. Every program on the same machine can use the browser and its logins through it. Nothing outside the machine can reach it. See Security in the readme.
- The "Sign in by hand" button of 0.4.0 is gone: it is not needed any more.
- A browser or a display that a dead worker left behind on the profile is ended before a new one starts.
- Stopping waits until the display is really gone.

## 0.4.0

- "Sign in by hand": a button that restarted the browser with nothing attached, for a sign-in. Replaced in 0.5.0.

## 0.3.0

- **The real browser window.** A new setting, "Show the real browser window": Chromium runs with a window on a display that exists only in memory, and the Browser page shows that whole display, with Chromium's own tabs, address bar and menus. Off by default. Needs Linux and the programs Xvfb, xdotool and xclip.
- With the real window, an agent's tab opens behind the tab that is in front, in the same window.
- Each run of an agent now has its own tab. Before, two runs of the same agent at the same time shared one.
- A browser that a person stopped stays stopped: the agents' tools say so instead of starting it again.
- Two tool calls at the moment the browser starts no longer start two browsers on one profile.
- `open` is now declared as an action that can change things. `scroll` also moves a list that scrolls inside its own box. A number sent as text is accepted. A page that does not load leaves no empty tab behind. The tab list shows the address of somebody else's tab without what follows a "?".
- A window that a site opens from an agent's tab comes to the front when a person is working in that tab.
- New dependency: `sharp`, which makes the pictures of the display.

## 0.2.1

- A still picture that could not be taken after a tab switch is tried again, and is no longer shown as an error of the browser.

## 0.2.0

- Tools for agents: `open`, `read`, `act`, `tabs`, `close`. Nobody gets them by installing the plugin; they are given to chosen agents under Connectors.
- Each agent works in its own tab, behind the tab that people look at.
- The browser starts by itself when an agent needs it.
- The browser is started with the mark of an agent's run, so that it has no free use of Paperclip's own API.
- This version asks for one more permission (`connectors.provide`). An installed plugin must be removed and installed again; its settings and the logins stay.

## 0.1.1

- The Browser entry is now in the left menu of Paperclip's newer sidebar too, under Inbox.
- The button in the top bar shows only while no sidebar has the entry.

## 0.1.0

First version: the live view.

- A Browser page per company, a button in the top bar and an entry in the classic sidebar.
- One Chromium per company with its own profile folder. Logins survive a stop and a start.
- The live picture, sent only while somebody watches.
- Clicks, the wheel, keys, typed text, pasted text and text from input methods are replayed in the remote browser.
- Tabs: open, switch, close. A page that opens its own window comes to the front.
- Settings: profile folder, page size, picture quality, pictures per second, with or without a window.

Not in this version: tools for agents, rules for who may use the browser, files, copy out of the remote browser.
