const esbuild = require("esbuild");
const path = require("path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const gitLogWebviewConfig = {
  entryPoints: ["src/webview/git-log/index.tsx"],
  bundle: true,
  outfile: "dist/webview/git-log/index.js",
  format: "iife",
  platform: "browser",
  target: "es2020",
  sourcemap: !production,
  minify: production,
  loader: {
    ".tsx": "tsx",
    ".ts": "ts",
    ".svg": "text",
  },
};

/** @type {import('esbuild').BuildOptions} */
const commitPanelWebviewConfig = {
  entryPoints: ["src/webview/commit-panel/index.tsx"],
  bundle: true,
  outfile: "dist/webview/commit-panel/index.js",
  format: "iife",
  platform: "browser",
  target: "es2020",
  sourcemap: !production,
  minify: production,
  loader: {
    ".tsx": "tsx",
    ".ts": "ts",
    ".svg": "text",
  },
};

async function main() {
  // Copy CSS files to dist
  const fsp = require("fs");
  const path = require("path");

  function copyCSS(src, dest) {
    const dir = path.dirname(dest);
    fsp.mkdirSync(dir, { recursive: true });
    fsp.copyFileSync(src, dest);
  }

  if (watch) {
    const extCtx = await esbuild.context(extensionConfig);
    const webCtx1 = await esbuild.context(gitLogWebviewConfig);
    const webCtx2 = await esbuild.context(commitPanelWebviewConfig);
    await Promise.all([extCtx.watch(), webCtx1.watch(), webCtx2.watch()]);
    copyCSS("src/webview/git-log/index.css", "dist/webview/git-log/index.css");
    copyCSS(
      "src/webview/commit-panel/index.css",
      "dist/webview/commit-panel/index.css",
    );
    console.log("[watch] Build started");
  } else {
    await esbuild.build(extensionConfig);
    await esbuild.build(gitLogWebviewConfig);
    await esbuild.build(commitPanelWebviewConfig);
    copyCSS("src/webview/git-log/index.css", "dist/webview/git-log/index.css");
    copyCSS(
      "src/webview/commit-panel/index.css",
      "dist/webview/commit-panel/index.css",
    );
    console.log("[build] Build complete");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
