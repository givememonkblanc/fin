import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const outDir = path.join(root, "dist", "web");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });

const t0 = performance.now();
const result = await Bun.build({
  entrypoints: [path.join(root, "src", "web", "main.tsx")],
  outdir: path.join(outDir, "assets"),
  target: "browser",
  minify: true,
  naming: "fin.[ext]",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// Copy static PWA assets (favicon, manifest, service worker)
for (const file of ["fin-favicon.svg", "manifest.json", "sw.js"]) {
  const src = path.join(root, "src", "web", "public", file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, file));
  }
}

// Write clean index.html pointing at Bun-built assets
const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover" />
    <meta name="theme-color" content="#4D6BFE" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="Fin" />
    <link rel="manifest" href="/manifest.json" />
    <link rel="icon" type="image/svg+xml" href="/fin-favicon.svg" />
    <title>Fin — Personal Action AI</title>
    <link rel="stylesheet" href="/assets/fin.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/fin.js"></script>
  </body>
</html>
`;
fs.writeFileSync(path.join(outDir, "index.html"), html, "utf8");

const ms = Math.round(performance.now() - t0);
const jsSize = fs.statSync(path.join(outDir, "assets", "fin.js")).size;
const cssSize = fs.statSync(path.join(outDir, "assets", "fin.css")).size;
console.log(
  `[fin] Built web bundle with native Bun.build in ${ms}ms (fin.js ${(jsSize / 1024).toFixed(1)} KB, fin.css ${(cssSize / 1024).toFixed(1)} KB)`,
);
