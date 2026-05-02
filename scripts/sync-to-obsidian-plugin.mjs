/**
 * Sync built Obsidian plugin artifacts into a specific vault plugin folder.
 *
 * Copies:
 *  - dist/main.js   -> <dest>/main.js
 *  - manifest.json  -> <dest>/manifest.json
 *  - styles.css     -> <dest>/styles.css
 *
 * Default destination (fixed):
 *  D:\JAVA-DEVELOPMENT\crainofblog\post\.obsidian\plugins\obsidian-question-generator
 *
 * Optional env overrides:
 *  - OBSIDIAN_PLUGIN_DIR : override destination directory
 *
 * Usage:
 *  node scripts/sync-to-obsidian-plugin.mjs
 *  OBSIDIAN_PLUGIN_DIR="D:\...\plugins\obsidian-question-generator" node scripts/sync-to-obsidian-plugin.mjs
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_DEST_DIR =
  "D:\\JAVA-DEVELOPMENT\\crainofblog\\post\\.obsidian\\plugins\\obsidian-question-generator";

const DEST_DIR = (
  process.env.OBSIDIAN_PLUGIN_DIR?.trim() || DEFAULT_DEST_DIR
).replace(/[\\/]+$/g, "");

const PROJECT_ROOT = process.cwd();

const SOURCES = [
  { from: path.join(PROJECT_ROOT, "dist", "main.js"), toName: "main.js" },
  { from: path.join(PROJECT_ROOT, "manifest.json"), toName: "manifest.json" },
  { from: path.join(PROJECT_ROOT, "styles.css"), toName: "styles.css" },
];

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function warn(msg) {
  process.stderr.write(`${msg}\n`);
}

function die(msg, code = 1) {
  warn(`[sync] ${msg}`);
  process.exit(code);
}

function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function assertFilesExist() {
  const missing = SOURCES.filter((s) => !fs.existsSync(s.from)).map(
    (s) => s.from,
  );
  if (missing.length > 0) {
    die(
      `Missing source file(s):\n${missing.map((p) => `- ${p}`).join("\n")}\n` +
        `Run "npm run build" first (dist/main.js must exist).`,
    );
  }
}

function copyFileSyncVerbose(src, dest) {
  ensureDirSync(path.dirname(dest));
  fs.copyFileSync(src, dest);

  const st = fs.statSync(dest);
  log(`[sync] Copied ${src} -> ${dest} (${st.size} bytes)`);
}

function main() {
  log(`[sync] Project root : ${PROJECT_ROOT}`);
  log(`[sync] Destination  : ${DEST_DIR}`);

  ensureDirSync(DEST_DIR);
  assertFilesExist();

  for (const { from, toName } of SOURCES) {
    const dest = path.join(DEST_DIR, toName);
    copyFileSyncVerbose(from, dest);
  }

  log("[sync] Done.");
}

main();
