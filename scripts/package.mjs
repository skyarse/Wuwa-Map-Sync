#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const RUNTIME_FILES = [
  "manifest.json",
  "lib.js",
  "sync.js",
  "google-drive.js",
  "webhook.js",
  "background.js",
  "content.js",
  "popup.html",
  "popup.js",
  "LICENSE",
];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function collectManifestAssets(manifest) {
  const assets = new Set();
  for (const script of manifest.background?.scripts || []) assets.add(script);
  for (const cs of manifest.content_scripts || []) {
    for (const script of cs.js || []) assets.add(script);
  }
  if (manifest.action?.default_popup) assets.add(manifest.action.default_popup);
  for (const icon of Object.values(manifest.icons || {})) assets.add(icon);
  for (const icon of Object.values(manifest.action?.default_icon || {})) assets.add(icon);
  return [...assets];
}

function buildOauthConfig() {
  const localPath = path.join(ROOT, "oauth-config.js");
  if (process.env.WUWA_OAUTH_CLIENT_ID) {
    const clientId = process.env.WUWA_OAUTH_CLIENT_ID.trim();
    const clientSecret = (process.env.WUWA_OAUTH_CLIENT_SECRET || "").trim();
    return (
      "globalThis.WUWA_OAUTH = Object.freeze({\n" +
      `  clientId: ${JSON.stringify(clientId)},\n` +
      `  clientSecret: ${JSON.stringify(clientSecret)},\n` +
      "});\n"
    );
  }
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath, "utf8");
  }
  return fs.readFileSync(path.join(ROOT, "oauth-config.example.js"), "utf8");
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeUpdatesJson(manifest, xpiPath, downloadUrl, outPath) {
  const gecko = manifest.browser_specific_settings?.gecko;
  if (!gecko?.id) throw new Error("Missing browser_specific_settings.gecko.id");
  const hash = sha256File(xpiPath);
  const update = {
    version: manifest.version,
    update_link: downloadUrl,
    update_hash: `sha256:${hash}`,
  };
  if (gecko.strict_min_version) {
    update.applications = { gecko: { strict_min_version: gecko.strict_min_version } };
  }
  const payload = {
    addons: {
      [gecko.id]: {
        updates: [update],
      },
    },
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`Wrote ${path.relative(ROOT, outPath)} (${update.update_hash})`);
}

const args = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
if (!manifest.version || !/^\d+(\.\d+){1,3}$/.test(manifest.version)) {
  throw new Error(`Invalid manifest version: ${manifest.version}`);
}

if (args["updates-json"]) {
  if (!args["download-url"] || !args.out) {
    throw new Error("Usage: package.mjs --updates-json <signed.xpi> --download-url <https-url> --out <updates.json>");
  }
  writeUpdatesJson(manifest, path.resolve(args["updates-json"]), args["download-url"], path.resolve(args.out));
  process.exit(0);
}

const keepStage = Boolean(args["stage-dir"]);
const stageDir = keepStage
  ? path.resolve(args["stage-dir"])
  : fs.mkdtempSync(path.join(os.tmpdir(), "wuwa-map-sync-pkg-"));

try {
  if (keepStage) {
    fs.mkdirSync(stageDir, { recursive: true });
    if (fs.readdirSync(stageDir).length) {
      throw new Error("Choose an empty --stage-dir. Existing files will not be overwritten.");
    }
  }

  for (const rel of RUNTIME_FILES) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(stageDir, rel));
  }
  fs.cpSync(path.join(ROOT, "icons"), path.join(stageDir, "icons"), { recursive: true });
  fs.writeFileSync(path.join(stageDir, "oauth-config.js"), buildOauthConfig(), "utf8");

  for (const rel of collectManifestAssets(manifest)) {
    const target = path.join(stageDir, rel);
    if (!fs.existsSync(target)) {
      throw new Error(`Missing manifest asset in package: ${rel}`);
    }
  }

  if (args["stage-only"]) {
    console.log(`Staged ${path.relative(ROOT, stageDir)}`);
    process.exit(0);
  }

  fs.mkdirSync(DIST, { recursive: true });
  const archiveName = `wuwa-map-progress-${manifest.version}.xpi`;
  const archivePath = path.join(DIST, archiveName);
  fs.rmSync(archivePath, { force: true });

  const entries = fs.readdirSync(stageDir).sort();
  execFileSync("zip", ["-r", "-X", "-q", archivePath, ...entries], { cwd: stageDir });

  const hash = sha256File(archivePath);
  fs.writeFileSync(path.join(DIST, "SHA256SUMS"), `${hash}  ${archiveName}\n`, "utf8");

  console.log(`Built ${path.relative(ROOT, archivePath)} (${hash})`);
} finally {
  if (!keepStage) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
