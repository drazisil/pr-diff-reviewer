#!/usr/bin/env node
"use strict";

// Builds a single-executable pr-diff-reviewer binary using Node's built-in
// SEA support. Must be run on/for the target platform - unlike pkg/nexe,
// SEA does not cross-compile.
// https://nodejs.org/api/single-executable-applications.html

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const BLOB = path.join(ROOT, "sea-prep.blob");
const OUT = path.join(ROOT, process.platform === "win32" ? "pr-diff-reviewer.exe" : "pr-diff-reviewer");
const SENTINEL = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function run(cmd, args) {
  console.log("$", cmd, args.join(" "));
  execFileSync(cmd, args, { stdio: "inherit", cwd: ROOT });
}

run(process.execPath, ["--experimental-sea-config", "sea-config.json"]);

fs.copyFileSync(process.execPath, OUT);
fs.chmodSync(OUT, 0o755);

if (process.platform === "darwin") {
  try {
    run("codesign", ["--remove-signature", OUT]);
  } catch (err) {
    console.warn("codesign --remove-signature failed (continuing):", err.message);
  }
}

run("npx", [
  "postject",
  OUT,
  "NODE_SEA_BLOB",
  BLOB,
  "--sentinel-fuse",
  SENTINEL,
  ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : []),
]);

fs.rmSync(BLOB, { force: true });

console.log("Built " + OUT);
