// Build: bundle client + server with esbuild, compile Tailwind CSS,
// copy index.html into public/. Output: public/ (static) + dist/server.mjs.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("public", { recursive: true });
mkdirSync("dist", { recursive: true });

await build({
  entryPoints: ["client/src/main.tsx"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  // Source files don't import React; they rely on the automatic JSX runtime.
  jsx: "automatic",
  minify: true,
  outfile: "public/app.js",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "empty" },
});

execFileSync(
  process.platform === "win32" ? "npx.cmd" : "npx",
  ["@tailwindcss/cli", "-i", "client/src/theme.css", "-o", "public/app.css", "--minify"],
  { stdio: "inherit" },
);

copyFileSync("client/index.html", "public/index.html");

await build({
  entryPoints: ["server/src/server.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  outfile: "dist/server.mjs",
});

console.log("build done: public/ + dist/server.mjs");
