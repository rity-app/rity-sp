import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { defineConfig, type Plugin } from "vite-plus";

const pkg = JSON.parse(readFileSync("./package.json", "utf8")) as {
  version: string;
};

const BUILD_TMP_HOST = ".build-tmp-host";

/** Moves .build-tmp-host/plugin.js -> ./plugin.js without building directly into root. */
function finalizeHostBundlePlugin(): Plugin {
  return {
    name: "sp-finalize-host-bundle",
    apply: "build",
    closeBundle() {
      const builtPath = `./${BUILD_TMP_HOST}/plugin.js`;
      if (!existsSync(builtPath)) return;
      renameSync(builtPath, "./plugin.js");
      rmSync(`./${BUILD_TMP_HOST}`, { recursive: true, force: true });
    },
  };
}

export default defineConfig({
  define: {
    __PLUGIN_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [finalizeHostBundlePlugin()],
  build: {
    outDir: BUILD_TMP_HOST,
    emptyOutDir: true,
    target: "es2022",
    lib: {
      entry: "src/host.ts",
      name: "RityHost",
      formats: ["iife"],
      fileName: () => "plugin.js",
    },
  },
});
