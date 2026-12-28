import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { svelteTesting } from "@testing-library/svelte/vite";
import Icons from "unplugin-icons/vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { defineConfig, type Plugin } from "vite-plus";

const pkg = JSON.parse(readFileSync("./package.json", "utf8")) as {
  version: string;
};

const BUILD_TMP = ".build-tmp";

/** Serves index.template.html at / and injects mock window.PluginAPI during `vp dev`. */
function devMockPluginApi(): Plugin {
  return {
    name: "sp-dev-mock-plugin-api",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url === "/" || req.url?.startsWith("/?")) {
          req.url = req.url.replace(/^\/(\?|$)/, "/index.template.html$1");
        }
        next();
      });
    },
    transformIndexHtml(html) {
      const mockJs = readFileSync("./scripts/dev-mock-api.js", "utf8");
      return html.replace(
        "</head>",
        () => `    <script>${mockJs}</script>\n  </head>`,
      );
    },
  };
}

/** Moves .build-tmp/index.template.html -> ./index.html and enforces SP's 1.0 MB cap. */
function finalizeSingleFilePlugin(): Plugin {
  return {
    name: "sp-finalize-singlefile",
    apply: "build",
    closeBundle() {
      const builtPath = `./${BUILD_TMP}/index.template.html`;
      if (!existsSync(builtPath)) return;
      renameSync(builtPath, "./index.html");
      rmSync(`./${BUILD_TMP}`, { recursive: true, force: true });

      const sizeBytes = readFileSync("./index.html").byteLength;
      const sizeKb = (sizeBytes / 1024).toFixed(2);
      console.log(
        `Compiled standalone index.html: ${sizeBytes} bytes (${sizeKb} KB)`,
      );
      if (sizeBytes > 550 * 1024) {
        console.warn(`WARN: index.html is ${sizeKb} KB (> 550 KB soft target)`);
      }
      if (sizeBytes > 1024 * 1024) {
        throw new Error(
          `ERROR: index.html (${sizeKb} KB) exceeds Super Productivity's 1.0 MB limit!`,
        );
      }
    },
  };
}

export default defineConfig({
  define: {
    __PLUGIN_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    watch: {
      ignored: ["**/.jj/**"],
    },
  },
  plugins: [
    svelte(),
    svelteTesting(),
    Icons({ compiler: "svelte" }),
    devMockPluginApi(),
    viteSingleFile({ removeViteModuleLoader: true }),
    finalizeSingleFilePlugin(),
  ],
  build: {
    outDir: BUILD_TMP,
    emptyOutDir: true,
    target: "es2022",
    cssMinify: "lightningcss",
    assetsInlineLimit: 100_000_000,
    rolldownOptions: {
      input: "index.template.html",
      output: {
        codeSplitting: false,
      },
    },
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
    categories: {
      correctness: "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    ignorePatterns: [
      "index.html",
      "plugin.js",
      ".build-tmp/**",
      ".build-tmp-host/**",
      "dist-embed/**",
      ".vitest/**",
      ".cache/**",
      ".opencode/**",
      ".jj/**",
      "graphify-out/**",
      "evals/results/**",
      "evals/local/**",
      "*.sarif",
    ],
    rules: {
      "no-unused-vars": "error",
      "typescript/no-explicit-any": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/no-floating-promises": "error",
      "import/no-cycle": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
  },
  fmt: {
    printWidth: 80,
    tabWidth: 2,
    semi: true,
    singleQuote: false,
    trailingComma: "all",
    ignorePatterns: [
      "index.html",
      "plugin.js",
      ".build-tmp/**",
      ".build-tmp-host/**",
      "dist-embed/**",
      ".vitest/**",
      ".cache/**",
      ".opencode/**",
      ".jj/**",
      "graphify-out/**",
      "evals/results/**",
      "evals/local/**",
      "*.sarif",
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
  },
});
