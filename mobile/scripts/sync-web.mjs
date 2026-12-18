import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(__dirname, "..");
const docsDir = path.resolve(mobileDir, "..", "docs");
const wwwDir = path.resolve(mobileDir, "www");

fs.rmSync(wwwDir, { recursive: true, force: true });
fs.mkdirSync(wwwDir, { recursive: true });

const ignoreDirs = new Set(["downloads", "__pycache__"]);
const ignoreFiles = new Set(["_headers"]);

function copyRecursive(src, dst) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && ignoreDirs.has(entry.name)) continue;
    if (entry.isFile() && ignoreFiles.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dstPath, { recursive: true });
      copyRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

copyRecursive(docsDir, wwwDir);
const appHtmlPath = path.join(docsDir, "app.html");
if (fs.existsSync(appHtmlPath)) {
  // Capacitor boots index.html directly into the scanner studio UI
  fs.copyFileSync(appHtmlPath, path.join(wwwDir, "index.html"));
}
console.log(`Synced docs/ -> mobile/www/ (${wwwDir})`);
