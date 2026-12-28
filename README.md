# Paperclip Browser

A [Paperclip](https://paperclip.ing) plugin that runs a real browser on the Paperclip machine and shows it live inside Paperclip.

Open **Browser** in Paperclip and you see the page the browser is on. You can click, type, scroll, open tabs and close them, as if the browser were on your own computer. The browser keeps its profile between starts, so a site you signed in to stays signed in.

Agents can use the same browser through five tools, and you watch them work in it. See [Agents](#agents) and [What is not built yet](#what-is-not-built-yet).

## Features

- A **Browser** page per company, at `/<company>/browser`.
- A **Browser** entry in the left menu. In Paperclip's newer sidebar it sits under Inbox. In the classic sidebar it sits with the other plugin entries.
- A **Browser** button in the top bar, only while no sidebar shows the entry: on a narrow screen with the sidebar closed, for example.
- One Chromium per company, each with its own profile folder.
- Optionally the browser's **real window**: Chromium's own tabs, address bar and menus on the page, in place of the drawn tab row. See [The real browser window](#the-real-browser-window).
- Five **tools for agents**: open a page, read it, act on it, list the tabs, close a tab. Only the agents you pick get them.
- A settings form: profile folder, page size, picture quality, pictures per second, with or without a window.

## Requirements

- Paperclip 2026.1221.0. Other versions are untested.
- Node 24.11 or newer, the same as Paperclip.
- The plugin folder on the same machine as the Paperclip server. Paperclip loads local plugins straight from that folder.
- Chromium and its system packages on that machine (below).

## Installation

### 1. Download the plugin

```bash
git clone https://github.com/deadfish-labs/paperclip-plugin-browser.git
cd paperclip-plugin-browser
npm install
```

`npm install` also builds the plugin into `dist/`. Keep this folder in place after installing. Paperclip reads the plugin from it.

### 2. Install Chromium

As the user that runs Paperclip, in the plugin folder:

```bash
npx playwright-core install chromium
```

Chromium needs system packages that a plugin cannot install. On Debian 13, as root:

```bash
apt-get install -y libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 fonts-liberation fonts-noto-color-emoji fonts-ipafont-gothic
```

On another system, `npx playwright-core install-deps chromium` (as root) installs what that system needs.

### 3. Install the plugin in Paperclip

**From the web app:** open **Settings → System plugins**, choose to install a local plugin, and enter the absolute path of the folder from step 1.

**From the terminal:** sign in to the Paperclip CLI as an instance admin, then install from the local path:

```bash
npx paperclipai auth login --api-base <your Paperclip URL>
npx paperclipai plugin install /absolute/path/to/paperclip-plugin-browser --local
npx paperclipai plugin list
```

The plugin should appear as **Browser** with status `ready`.

### 4. Reload the browser

Reload any open Paperclip tab. **Browser** is then in the left menu.

## Using the plugin

1. Open **Browser** in the left menu.
2. Press **Start browser**.
3. Type an address and press Enter.
4. Click the picture to work in the page. A blue ring shows that your keyboard now types in the remote browser.

Paste works with your normal paste shortcut: the text comes from your own clipboard.

## Agents

Installing the plugin gives the browser to no agent. To give it to some:

1. Open **Connect apps** in the left menu and find **Browser**.
2. Connect it, leave all five actions on, and pick the agents.

The same through Paperclip's API: `POST /api/companies/<company>/tools/apps/connect` with the Browser entry of `GET /api/companies/<company>/tools/gallery`, then `POST /api/companies/<company>/tools/apps/<connection>/finish` with the five actions and `"access": {"agentIds": [...]}`.

Every agent you pick can use **every login the browser holds**. Pick as few as you can.

| Tool | What it does |
|---|---|
| `open` | Opens an address in the agent's own tab and reads the page. Starts the browser if it is stopped. |
| `read` | Reads a tab again. A long page comes in pieces. |
| `act` | One of click, type, select, press, scroll, back, forward, reload. Then reads the page again. |
| `tabs` | Lists the open tabs and says which is the agent's. |
| `close` | Closes the agent's tab. |

How it behaves:

- **A page is read as text**, not as a picture. Each part that can be used has a short name such as `e12`. The agent clicks and types by that name. The names hold until the page changes.
- **Each agent has its own tab.** It opens behind the tab you are looking at and never takes your picture away. Click the tab on the Browser page to watch the agent work in it.
- **Taking over.** For a sign-in, a captcha or a code by phone, the agent is told to ask a person. You open the Browser page, click the agent's tab, do the step, and tell the agent to go on.
- **The browser starts by itself** when an agent needs it. After a restart of Paperclip the first call starts it again; the logins are still there, the open tabs are not.
- **No pictures for agents.** Paperclip 2026.1221.0 hands a tool's answer to the model as text only.
- **Paperclip checks what a tool answers.** When a page holds text that looks like commands to an agent, Paperclip refuses the whole answer (`prompt_injection_blocked`). The agent then cannot read that page.
- **What it costs.** The five tools are sent to the model at every start of an agent that has them: about 500 tokens. One reading of a page is at most about 6,000 tokens.

## Settings

**Settings → System plugins → Browser.** Settings are read when the browser starts, so stop and start it after a change.

| Setting | Default | What it does |
|---|---|---|
| Profile folder | `~/.paperclip-plugin-browser/profiles` | Where logins are kept. One sub-folder per company. |
| Show the real browser window | off | On: the page shows Chromium's own window. See below. |
| Run without a window | on | Off gives a normal window, which on a Linux server needs a virtual display. Does not count while "Show the real browser window" is on. |
| Page width, page height | 1280 × 800 | The size of the page in the remote browser. With the real window: the size of the window. |
| Picture quality | 60 | 10 to 95. Lower is faster and blurrier. |
| Most pictures per second | 10 | 1 to 30. |
| Start address | blank page | The page a new browser opens first. |
| Browser program | Playwright's Chromium | Full path of another Chromium to use. |
| Chromium's own sandbox | on | Leave it on. |

### The real browser window

By default the page shows one tab of a browser that has no window, and draws its own row of tabs and its own address bar. With **Show the real browser window** switched on, Chromium runs with a real window and the page shows all of it: Chromium's own tabs, address bar, menus, and the windows that sites open.

It needs Linux and three programs on the Paperclip machine. On Debian, as root:

```bash
apt-get install -y --no-install-recommends xvfb xdotool xclip
```

Then switch the setting on, and stop and start the browser.

- **Where the window is.** On a display that exists only in memory (`Xvfb`), which the plugin starts and stops together with the browser. Nothing needs a screen, and Paperclip needs no `DISPLAY`.
- **Your mouse and keys** go to that display as if they came from a real mouse and keyboard, so they also work in the address bar and in menus.
- **Paste** from your own computer works: the text is put on the display's clipboard and pasted there.
- **Letters that are not on a US keyboard** (ã, ü, €) are typed a little slower. An emoji goes through the display's clipboard.
- **Agents** keep their tools. An agent's tab opens behind the tab that is in front, in the same window, and you see it in Chromium's tab row. A window that an agent's page opens by itself can still come to the front: the browser decides that.
- **The pointer of the display** is in the picture and goes where you click.
- **Double clicks** depend on both clicks reaching the machine quickly. Over a slow connection use Enter or the page's own buttons.
- **Who can see the display.** It has its own key, kept in a folder only Paperclip's user can read. Without the key no other program on the machine can watch the display or type into it.

### Signing in by hand

Some sites refuse a sign-in in a browser that a program steers. Google says "Couldn't sign you in. This browser or app may not be secure." The plugin does not work around that check. Instead it gets out of the way while you sign in:

1. On the Browser page press **Sign in by hand**. The steered browser closes. The same Chromium starts on the same profile the way a person starts a browser: with no pipe and no port, so no program can steer it. The pages that were open come along.
2. Sign in. Your mouse and keys reach the window through the display, like before.
3. Press **Done, give it back to the agents**. The browser closes cleanly, which writes the login to the profile, and the steered browser starts again.

- **While the window is yours,** the agents' tools answer that the owner is signing in, and nothing else can drive the browser.
- **After 20 minutes** the window goes back by itself. So does a window that you close from Chromium's own menu.
- **Nothing is hidden from a site.** While you have the window, no program steers it. The steered browser that follows tells every site that it is steered, as before. A site may still end a login when it sees that; then the agents cannot use that site in this browser.
- It needs the real browser window (above).

### With a normal window, the older way

"Run without a window" switched off, without "Show the real browser window", gives a normal window that the page still shows one tab of. On a Linux server that needs a display you set up yourself (`xvfb-run -a` in front of Paperclip's start command, or `DISPLAY` in its environment). This was not tested by the authors on a server. The real browser window above needs none of it.

## How it works

```
your browser ── asks "anything new?" ──▶ Paperclip ──▶ plugin worker ──▶ Chromium
     ▲                                                     │   (control over a pipe)
     └──────────── newest picture, tab list ◀──────────────┘
```

- **The picture.** Chromium sends a JPEG each time the page changes. The worker keeps only the newest one. The page in Paperclip asks the worker "anything new?", and the worker holds that question open until it has a newer picture or a changed tab list. A slow viewer skips pictures, it never falls behind.
- **Your input.** Clicks, the wheel and keys travel as plugin actions and are replayed in Chromium, in order.
- **Nobody watching.** When no page has asked for twenty seconds, the worker stops making pictures. The browser keeps running.
- **The menu entry.** Paperclip's classic sidebar has a place for plugin entries. The newer sidebar of Paperclip 2026.1221.0 has none. There the plugin looks for the Inbox row in the page and puts its own row under it, and puts it back when Paperclip draws the sidebar again. If a later Paperclip builds that sidebar differently and the row is not found, nothing breaks: the button in the top bar shows instead.
- **The real window.** With that setting on, Chromium draws on an X display in memory. Xvfb keeps the display's picture in a file; the worker looks at the file several times a second and sends a JPEG when it changed. Your input is given to the display with `xdotool`.
- **Why not a push channel.** Paperclip's plugin kit has one (`ctx.streams`, `usePluginStream`), but Paperclip 2026.1221.0 never switches it on: its address answers 501. When Paperclip does switch it on, the picture can move to it.

## Security

Read this before you install the plugin on a machine that matters.

- **Whoever can open Paperclip can use the browser, with its logins.** The plugin has no login of its own. It relies on whatever protects your Paperclip.
- **Pages are rendered on the Paperclip machine.** That machine also holds Paperclip's database and keys. Chromium's own sandbox is what stands between a hostile page and the machine, so the plugin starts Chromium with the sandbox on and warns when you switch it off.
- **No debugging port.** The worker controls Chromium over a pipe. A debugging port has no password and every program on the machine could use it.
- **The profile folder holds your logins.** It is created with access for its owner only. Keep it out of backups you share and out of any folder agents can read.
- **An agent with the tools has every login in the browser.** There is no rule per site or per account. The only choice is which agents get the tools.
- **The browser cannot act as you in Paperclip.** Paperclip gives a program on its own machine free use of its API, unless the program carries the mark of an agent's run. The plugin starts Chromium with such a mark. Without it, an agent could open Paperclip's local address in the browser and do what only you may do. This rests on how Paperclip 2026.1221.0 tells programs apart; check it again after an upgrade of Paperclip (open `http://127.0.0.1:<port>/api/companies` in the browser: it must not list your companies).
- **The address bar opens web pages only** (`http` and `https`). Local files and browser-internal pages are refused. A page can still link to anything a normal browser can open.

Found a problem? See [SECURITY.md](SECURITY.md).

## Measured

On the authors' machine (Apple silicon, no window, 1280 × 800, quality 60). Run `npm run measure` for your own numbers.

| | 10 pictures a second (default) | 30 pictures a second |
|---|---|---|
| Pictures a second while a page scrolls | 9.9 | 24.4 |
| Size of one picture, a busy page | about 150 KB | about 150 KB |
| Data while scrolling without a break | about 86 MB a minute | about 212 MB a minute |
| From a click to the next picture, middle value | 31 ms | 30 ms |
| Memory with three tabs | about 590 MB | |

Left open for eleven minutes inside Paperclip, the live view kept running and still took typing at the end.

Also seen on Debian 13 in an unprivileged LXC container: Chromium starts with its sandbox on, the first picture arrives, and a stop leaves no process behind. There the browser with one tab used about 490 MB.

A still page sends nothing. Inside Paperclip, on the same machine, the page showed 30 to 100 ms from a click to the changed picture. Over the internet, add your connection's delay twice.

## What is not built yet

- **Who may use the page.** Everyone who can open Paperclip can.
- **Pictures for agents.** An agent reads a page as text and cannot look at it.
- **Rules per site.** An agent with the tools can open any web page and use any login in the browser.
- **Files.** No upload and no download, for people or for agents.
- **Copy out of the remote browser.** Paste into it works; copy from it does not.
- **Pop-up boxes** (`alert`, `confirm`). They are dismissed without being shown.
- **Tabs after a restart.** Logins are kept, open tabs are not. A restart of Paperclip, or of the plugin, stops the browser until somebody presses Start again.
- **Two people at once.** Both see the same picture and share one pointer.
- **Phones.** The page works with a mouse and a keyboard. Touch was not tested.

## Installing with an AI assistant

> **Note:** You can ask an AI coding agent with terminal access to do the setup for you. It needs root for Chromium's system packages and must run commands as a Paperclip instance admin. Example prompt:
>
> ```text
> Install the Paperclip plugin from https://github.com/deadfish-labs/paperclip-plugin-browser on this machine:
> 1. Clone it to a permanent folder and run `npm install` there.
> 2. As the user that runs Paperclip, run `npx playwright-core install chromium` in that folder.
>    As root, run `npx playwright-core install-deps chromium`.
> 3. Install it as a local plugin with `npx paperclipai plugin install <absolute path> --local`,
>    then confirm with `npx paperclipai plugin list` that "Browser" is ready.
> If a command fails because I am not signed in, ask me to run
> `npx paperclipai auth login --api-base <my Paperclip URL>` first. Do not change any other settings,
> and do not give the browser's tools to any agent: I will pick the agents myself.
> ```
>
> Review the commands it runs. Installing a plugin requires instance admin rights.

## Development

```bash
npm install          # also builds
npm run dev          # rebuild on change
npm run typecheck
npm test             # includes tests that drive a real Chromium, skipped when none is installed
npm run measure      # frame rate, picture size, click delay, memory
npm run check        # typecheck, tests and build, as CI runs them
```

Paperclip watches the files of a local plugin. A rebuild restarts the plugin's worker by itself, which also closes the browser (cleanly: the logins are kept). Reload the Paperclip tab to get the new page code. A change in `src/manifest.ts` that asks for nothing new, such as one more place in the screen, reaches a running Paperclip with `POST /api/plugins/paperclip-plugin-browser/upgrade`: Paperclip reads the manifest again and restarts the worker. A change that asks for a new capability in `src/manifest.ts` needs the plugin to be removed and installed again: Paperclip does not accept new permissions in an upgrade without approval.

Layout:

| File | What it holds |
|---|---|
| `src/manifest.ts` | What the plugin tells Paperclip about itself, and the settings form |
| `src/worker.ts` | The plugin's server half: one browser per company, the actions the page calls |
| `src/browser/manager.ts` | Chromium: start, stop, tabs, the live picture, replaying input |
| `src/browser/display.ts` | The display in memory for the real window: its picture, and the pointer and keys given to it |
| `src/hub.ts` | Holds the newest picture and answers viewers that ask for news |
| `src/tools.ts` | The agents' tools: their texts, whose tab is whose, how a long page is cut into pieces |
| `src/config.ts` | Settings, their limits, and which addresses the address bar accepts |
| `src/keys.ts`, `src/geometry.ts` | Keyboard and pointer mapping between your browser and the remote one |
| `src/ui/` | The page, the menu entry and the top-bar button. `menu.ts` finds the place for the entry in the newer sidebar |

## License

MIT. See [LICENSE](LICENSE).
