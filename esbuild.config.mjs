import esbuild from "esbuild";
import { createPluginBundlerPresets } from "@paperclipai/plugin-sdk/bundlers";

const presets = createPluginBundlerPresets({ uiEntry: "src/ui/index.tsx" });
const watch = process.argv.includes("--watch");

// Playwright loads its own files at run time, so it stays a normal dependency in node_modules.
const worker = {
  ...presets.esbuild.worker,
  external: [...(presets.esbuild.worker.external ?? []), "playwright-core"],
};

const contexts = await Promise.all([
  esbuild.context(worker),
  esbuild.context(presets.esbuild.manifest),
  esbuild.context(presets.esbuild.ui),
]);

if (watch) {
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("Watching the worker, the manifest and the screen code.");
} else {
  await Promise.all(contexts.map((context) => context.rebuild()));
  await Promise.all(contexts.map((context) => context.dispose()));
}
