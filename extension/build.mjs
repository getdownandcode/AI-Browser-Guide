import { build } from "esbuild";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = resolve(root, "dist");

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await build({
  entryPoints: {
    background: resolve(root, "src/background.ts"),
    content: resolve(root, "src/content.ts"),
    sidepanel: resolve(root, "src/sidepanel/main.tsx"),
  },
  outdir,
  bundle: true,
  minifySyntax: true,
  define: { EVAL_MODE: JSON.stringify(process.env.EVAL_MODE === "1") },
  format: "iife",
  platform: "browser",
  target: "chrome120",
  jsx: "automatic",
  logLevel: "info",
});

copyFileSync(resolve(root, "src/sidepanel/sidepanel.html"), resolve(outdir, "options.html"));
copyFileSync(resolve(root, "src/manifest.json"), resolve(outdir, "manifest.json"));
copyFileSync(
  resolve(root, "src/sidepanel/sidepanel.html"),
  resolve(outdir, "sidepanel.html"),
);
copyFileSync(
  resolve(root, "src/sidepanel/sidepanel.css"),
  resolve(outdir, "sidepanel.css"),
);
