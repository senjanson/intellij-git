const esbuild = require("esbuild");
const path = require("path");
const fs = require("fs");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

function webviewStyles(view) {
  const source = path.resolve(`src/webview/${view}/index.css`);
  const destination = path.resolve(`dist/webview/${view}/index.css`);
  return {
    name: `styles-${view}`,
    setup(build) {
      build.onLoad({ filter: /index\.tsx?$/ }, (args) => ({
        contents: fs.readFileSync(args.path, "utf-8"),
        loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
        watchFiles: [source],
      }));
      build.onEnd((result) => {
        if (result.errors.length) return;
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
      });
    },
  };
}

// vsce packages with --no-dependencies, so the webviews load codicons from dist.
function copyCodicons() {
  const source = path.resolve("node_modules/@vscode/codicons/dist");
  const destination = path.resolve("dist/webview/codicons");
  fs.mkdirSync(destination, { recursive: true });
  for (const file of ["codicon.css", "codicon.ttf"]) {
    fs.copyFileSync(path.join(source, file), path.join(destination, file));
  }
}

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
  plugins: [webviewStyles("git-log")],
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
  plugins: [webviewStyles("commit-panel")],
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

/** @type {import('esbuild').BuildOptions} */
const mergeWebviewConfig = {
  plugins: [webviewStyles("merge")],
  entryPoints: ["src/webview/merge/index.ts"],
  bundle: true,
  outfile: "dist/webview/merge/index.js",
  format: "iife",
  platform: "browser",
  target: "es2020",
  sourcemap: !production,
  minify: production,
};

async function main() {
  copyCodicons();
  if (watch) {
    const extCtx = await esbuild.context(extensionConfig);
    const webCtx1 = await esbuild.context(gitLogWebviewConfig);
    const webCtx2 = await esbuild.context(commitPanelWebviewConfig);
    const webCtx3 = await esbuild.context(mergeWebviewConfig);
    await Promise.all([extCtx.watch(), webCtx1.watch(), webCtx2.watch(), webCtx3.watch()]);
    console.log("[watch] Build started");
  } else {
    await esbuild.build(extensionConfig);
    await esbuild.build(gitLogWebviewConfig);
    await esbuild.build(commitPanelWebviewConfig);
    await esbuild.build(mergeWebviewConfig);
    console.log("[build] Build complete");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
