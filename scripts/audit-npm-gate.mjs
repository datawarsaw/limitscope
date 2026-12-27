#!/usr/bin/env node
/**
 * npm production-dependency audit gate (LimitScope 0.8.58).
 *
 * Runs `npm audit --omit=dev --json` and compares every finding against
 * scripts/accepted-npm-advisories.json — one accepted module per entry, each
 * with the reason it is accepted (mirrored for humans in
 * docs/accepted-advisories.md). Any finding whose module is NOT in the
 * accepted list fails the gate; accepted findings are reported as accepted
 * with their reason. Dev-only dependencies are out of scope by construction
 * (--omit=dev): they never ship in the app.
 *
 * Exit code 0 = no unexplained advisory. Exit code 1 = at least one
 * unexplained advisory (or the audit could not run).
 */

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const ACCEPTED_PATH = new URL("./accepted-npm-advisories.json", import.meta.url);

function loadAccepted() {
  const raw = JSON.parse(readFileSync(ACCEPTED_PATH, "utf8"));
  const entries = Array.isArray(raw) ? raw : raw.accepted;
  if (!Array.isArray(entries)) {
    throw new Error("accepted-npm-advisories.json must hold an 'accepted' array");
  }
  for (const entry of entries) {
    if (!entry || typeof entry.module !== "string" || typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error(`every accepted advisory needs a module and a non-empty reason: ${JSON.stringify(entry)}`);
    }
  }
  return new Map(entries.map((entry) => [entry.module, entry.reason]));
}

function runAudit() {
  // Run npm's own CLI through the current node binary: on Windows npm is a
  // .cmd shim that Node refuses to spawn without a shell, and a shell would
  // concatenate unescaped arguments. The CLI script next to node.exe is the
  // same npm the shim would run.
  const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const command = existsSync(npmCli) ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
  const args = existsSync(npmCli) ? [npmCli, "audit", "--omit=dev", "--json"] : ["audit", "--omit=dev", "--json"];
  try {
    const output = execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(output);
  } catch (error) {
    // npm audit exits non-zero when vulnerabilities exist; its JSON report is
    // still on stdout in that case.
    if (error && typeof error.stdout === "string" && error.stdout.trim().startsWith("{")) {
      return JSON.parse(error.stdout);
    }
    throw error;
  }
}

function main() {
  const accepted = loadAccepted();
  const report = runAudit();
  const vulnerabilities = report.vulnerabilities ?? {};
  const names = Object.keys(vulnerabilities).sort();
  if (names.length === 0) {
    console.log("npm audit --omit=dev: no production-dependency advisories.");
    return 0;
  }
  const unexplained = [];
  for (const name of names) {
    const finding = vulnerabilities[name];
    const severity = finding.severity ?? "unknown";
    if (accepted.has(name)) {
      console.log(`ACCEPTED ${name} (${severity}): ${accepted.get(name)}`);
    } else {
      unexplained.push(`${name} (${severity})`);
    }
  }
  if (unexplained.length > 0) {
    console.error("Unexplained production-dependency advisories (add a reasoned entry to scripts/accepted-npm-advisories.json or fix the dependency):");
    for (const name of unexplained) console.error(`  - ${name}`);
    return 1;
  }
  console.log(`npm audit --omit=dev: ${names.length} finding(s), all accepted with reasons.`);
  return 0;
}

process.exitCode = main();
