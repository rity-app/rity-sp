import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import Icons from "unplugin-icons/vite";
import { defineConfig, type Plugin } from "vite-plus";

const pkg = JSON.parse(readFileSync("./package.json", "utf8")) as {
  version: string;
};

function renameEmbedCssPlugin(): Plugin {
  return {
    name: "rity-embed-css-name",
    apply: "build",
    closeBundle() {
      const dir = "./dist-embed";
      if (!existsSync(dir)) return;
      const targetCss = `${dir}/rity-embed.css`;
      const cssFile = readdirSync(dir).find(
        (f) => f.endsWith(".css") && f !== "rity-embed.css",
      );
      if (cssFile) {
        renameSync(`${dir}/${cssFile}`, targetCss);
      }
    },
  };
}

export default defineConfig({
  define: {
    __PLUGIN_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [svelte(), Icons({ compiler: "svelte" }), renameEmbedCssPlugin()],
  build: {
    outDir: "dist-embed",
    emptyOutDir: true,
    target: "es2022",
    cssMinify: "lightningcss",
    cssCodeSplit: false,
    lib: {
      entry: "src/embed.ts",
      formats: ["es"],
      fileName: () => "rity-embed.js",
    },
    rolldownOptions: {
      output: {
        codeSplitting: false,
      },
    },
  },
});
