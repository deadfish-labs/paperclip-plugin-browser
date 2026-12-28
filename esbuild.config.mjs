import esbuild from "esbuild";
import { createPluginBundlerPresets } from "@paperclipai/plugin-sdk/bundlers";

const presets = createPluginBundlerPresets({ uiEntry: "src/ui/index.tsx" });
const watch = process.argv.includes("--watch");

// Playwright loads its own files at run time, and the picture library has a part that is built for each kind of machine.
// Both stay normal dependencies in node_modules.
const worker = {
  ...presets.esbuild.worker,
  external: [...(presets.esbuild.worker.external ?? []), "playwright-core", "sharp"],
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
