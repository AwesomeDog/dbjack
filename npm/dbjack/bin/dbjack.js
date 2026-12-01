#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const { accessSync, constants } = require("node:fs");
const os = require("node:os");

const { name, homepage, optionalDependencies } = require("../package.json");
const platforms = Object.keys(optionalDependencies).map((dep) => dep.slice(name.length + 1));
const platform = `${process.platform}-${process.arch}`;

const fail = (message) => {
  console.error(`dbjack: ${message}`);
  process.exit(1);
};

if (!optionalDependencies[`${name}-${platform}`])
  fail(`no build for ${platform}. Supported: ${platforms.join(", ")}. Download one from ${homepage}/releases`);

let binary;
try {
  binary = require.resolve(`${name}-${platform}/bin/${process.platform === "win32" ? "dbjack.exe" : "dbjack"}`);
} catch {
  fail(`${name}-${platform} is missing. Reinstall with optional dependencies: npm install -g ${name}`);
}

// execve aborts instead of throwing when it fails on Node < 26.1, so catch a lost exec bit here.
try {
  accessSync(binary, constants.X_OK);
} catch {
  fail(`${binary} is not executable. Reinstall with: npm install -g ${name}`);
}

const args = process.argv.slice(2);

// Node >= 22.15, POSIX only: replace this process outright. No parent node holding ~40MB, and
// signals, terminal control, and exit codes reach dbjack untouched. args[0] becomes dbjack's argv[0];
// nothing may be pending on stdio at this point.
if (typeof process.execve === "function") {
  try {
    process.execve(binary, [binary, ...args], { ...process.env });
  } catch {}
}

if (process.platform !== "win32") process.on("SIGINT", () => {});

const { status, signal, error } = spawnSync(binary, args, { stdio: "inherit" });
if (error) fail(error.message);
if (signal) {
  process.removeAllListeners(signal);
  try {
    process.kill(process.pid, signal);
  } catch {}
  process.exit(128 + (os.constants.signals[signal] ?? 0)); // Signals node ignores, such as SIGPIPE.
}
process.exit(status ?? 1);
