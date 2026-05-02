import { readFileSync, writeFileSync, existsSync } from "fs";
import path from "path";

/**
 * Simple version bump helper for Obsidian plugins.
 *
 * - Bumps patch version by default (x.y.(z+1))
 * - Updates:
 *    - manifest.json.version
 *    - package.json.version
 *    - versions.json[manifest.version] = manifest.minAppVersion
 *
 * Usage:
 *   node scripts/version-bump.mjs            # patch
 *   node scripts/version-bump.mjs patch
 *   node scripts/version-bump.mjs minor
 *   node scripts/version-bump.mjs major
 */

const root = process.cwd();
const bumpType = (process.argv[2] || "patch").toLowerCase();

const manifestPath = path.join(root, "manifest.json");
const packagePath = path.join(root, "package.json");
const versionsPath = path.join(root, "versions.json");

function readJson(p) {
  const raw = readFileSync(p, "utf8");
  return JSON.parse(raw);
}

function writeJson(p, obj) {
  const raw = JSON.stringify(obj, null, 2) + "\n";
  writeFileSync(p, raw, "utf8");
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`Invalid semver: ${v}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function formatSemver(s) {
  return `${s.major}.${s.minor}.${s.patch}`;
}

function bump(v, type) {
  const s = parseSemver(v);
  switch (type) {
    case "patch":
      s.patch += 1;
      break;
    case "minor":
      s.minor += 1;
      s.patch = 0;
      break;
    case "major":
      s.major += 1;
      s.minor = 0;
      s.patch = 0;
      break;
    default:
      throw new Error(`Unknown bump type: ${type} (expected patch|minor|major)`);
  }
  return formatSemver(s);
}

if (!existsSync(manifestPath)) throw new Error(`Not found: ${manifestPath}`);
if (!existsSync(packagePath)) throw new Error(`Not found: ${packagePath}`);

const manifest = readJson(manifestPath);
const pkg = readJson(packagePath);

if (typeof manifest.version !== "string") {
  throw new Error("manifest.json missing string field: version");
}
if (typeof manifest.minAppVersion !== "string") {
  throw new Error("manifest.json missing string field: minAppVersion");
}
if (typeof pkg.version !== "string") {
  throw new Error("package.json missing string field: version");
}

const newVersion = bump(manifest.version, bumpType);

// keep package + manifest in sync
manifest.version = newVersion;
pkg.version = newVersion;

// versions.json is a mapping from plugin version -> minAppVersion
let versions = {};
if (existsSync(versionsPath)) {
  versions = readJson(versionsPath);
} else {
  versions = {};
}
versions[newVersion] = manifest.minAppVersion;

writeJson(manifestPath, manifest);
writeJson(packagePath, pkg);
writeJson(versionsPath, versions);

process.stdout.write(
  `Bumped version (${bumpType}): ${manifest.version} (manifest/package) and updated versions.json\n`
);
