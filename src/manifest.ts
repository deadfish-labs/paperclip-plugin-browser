import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { EXPORT_NAMES, PAGE_ROUTE, PLUGIN_ID, PLUGIN_VERSION, SLOT_IDS } from "./constants.js";
import { AGENT_INSTRUCTIONS, APP_SLUG, TOOLS } from "./tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Browser",
  description:
    "Runs a real browser on the Paperclip machine and shows it live inside Paperclip: watch it, click, type, and switch tabs. The browser keeps its logins between starts.",
  author: "deadfish-labs",
  categories: ["ui", "automation"],
  capabilities: ["ui.sidebar.register", "ui.page.register", "ui.action.register", "connectors.provide"],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      profileDir: {
        type: "string",
        title: "Profile folder",
        description:
          "Full path of the folder that holds the browser profiles, one per company. Logins are saved here. Empty = .paperclip-plugin-browser/profiles in the home folder of the user that runs Paperclip.",
        default: "",
      },
      headless: {
        type: "boolean",
        title: "Run without a window",
        description:
          "On: the browser has no window on the machine and needs no display. Off: a normal window, which on a Linux server needs a virtual display (Xvfb). Some sign-in pages accept a normal window more readily.",
        default: true,
      },
      window: {
        type: "boolean",
        title: "Show the real browser window",
        description:
          "On: Chromium runs with a real window on a display that exists only in memory, and the Browser page shows that whole display, with Chromium's own tabs and address bar. Needs Linux and the programs Xvfb, xdotool and xclip. Off: the page shows one tab and draws its own tab row.",
        default: false,
      },
      viewportWidth: {
        type: "number",
        title: "Page width",
        description: "Width of the page in pixels. With the real window: the width of the window.",
        default: 1280,
        minimum: 320,
        maximum: 3840,
      },
      viewportHeight: {
        type: "number",
        title: "Page height",
        description: "Height of the page in pixels. With the real window: the height of the window.",
        default: 800,
        minimum: 240,
        maximum: 2160,
      },
      jpegQuality: {
        type: "number",
        title: "Picture quality",
        description: "Quality of the live picture, 10 to 95. Lower is faster and blurrier.",
        default: 60,
        minimum: 10,
        maximum: 95,
      },
      maxFps: {
        type: "number",
        title: "Most pictures per second",
        description: "The live picture is sent at most this often, 1 to 30.",
        default: 10,
        minimum: 1,
        maximum: 30,
      },
      startUrl: {
        type: "string",
        title: "Start address",
        description: "The page a new browser opens first. Empty = a blank page.",
        default: "",
      },
      executablePath: {
        type: "string",
        title: "Browser program",
        description: "Full path of a Chromium to use. Empty = the Chromium that Playwright installs.",
        default: "",
      },
      sandbox: {
        type: "boolean",
        title: "Chromium's own sandbox",
        description:
          "Leave this on. It keeps a web page from reaching the machine if the page breaks out of the browser. Turn it off only on a machine where Chromium cannot start with it.",
        default: true,
      },
    },
  },
  // The tools for agents. Installing the plugin gives them to nobody: somebody connects "Browser" under Connectors
  // and picks the agents. Every agent that gets them can use every login the browser holds.
  apps: [
    {
      schemaVersion: 1,
      slug: APP_SLUG,
      name: "Browser",
      description: "Lets agents use the browser that runs on the Paperclip machine: open pages, read them, click and type. People watch and take over on the Browser page.",
      categories: ["productivity"],
      branding: { logoUrl: "/brands/apps/api-key-generic.svg" },
      urlPatterns: [],
      agentInstructions: { id: `${PLUGIN_ID}.rules`, version: 1, text: AGENT_INSTRUCTIONS },
      methods: [
        {
          key: "default",
          label: "Connect",
          transport: "plugin",
          auth: "none",
          ownershipModes: ["customer"],
          whenToUse: "Give agents the browser of this Paperclip machine.",
          guidanceMd: "No sign-in is needed here. Pick only the agents that may use the logins the browser holds: every agent with these tools can use all of them.",
          // Paperclip 2026.1221.0 only stores this. S1 would be a harmless look-up; a browser with logins is not.
          riskTier: "S3",
          tools: {
            kind: "static",
            list: TOOLS.map((tool) => ({ ...tool })),
          },
        },
      ],
    },
  ],
  ui: {
    slots: [
      {
        type: "page",
        id: SLOT_IDS.page,
        displayName: "Browser",
        exportName: EXPORT_NAMES.page,
        routePath: PAGE_ROUTE,
      },
      {
        type: "sidebar",
        id: SLOT_IDS.sidebar,
        displayName: "Browser",
        exportName: EXPORT_NAMES.sidebar,
      },
      // Paperclip's newer sidebar has no place for plugin entries. This slot is on every page and draws nothing itself:
      // from it the plugin puts its own row into that sidebar, under Inbox.
      {
        type: "appShellOverlay",
        id: SLOT_IDS.menu,
        displayName: "Browser",
        exportName: EXPORT_NAMES.menu,
      },
      // Shown only while neither sidebar has the entry, so the page stays reachable if Paperclip changes its sidebar.
      {
        type: "globalToolbarButton",
        id: SLOT_IDS.toolbar,
        displayName: "Browser",
        exportName: EXPORT_NAMES.toolbar,
      },
    ],
  },
};

export default manifest;
