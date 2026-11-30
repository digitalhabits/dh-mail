#!/usr/bin/env node
/**
 * Scan built application files and binaries for hardcoded secrets.
 *
 * Runs in CI and local release checks against built JS bundles, resources,
 * and compiled executables (macOS Mach-O and Windows PE). Exits 1 if any
 * secret pattern matches.
 *
 * Usage:
 *   node apps/mail/scripts/scan-secrets.mjs <path> [<path> ...]
 */

import fs from "node:fs";
import path from "node:path";

const RULES = [
  { name: "Google OAuth client secret", pattern: new RegExp("GOC" + "SPX-[A-Za-z0-9_-]{20,}", "g") },
  { name: "Google API key", pattern: new RegExp("A" + "Iza[0-9A-Za-z_-]{35}", "g") },
  { name: "AWS access key", pattern: new RegExp("AK" + "IA[0-9A-Z]{16}", "g") },
  { name: "GitHub classic token", pattern: new RegExp("gh" + "p_[A-Za-z0-9]{36}", "g") },
  { name: "GitHub fine-grained token", pattern: new RegExp("github_" + "pat_[A-Za-z0-9_]{40,}", "g") },
  { name: "Private key PEM block", pattern: new RegExp("-----BEGIN [A-Z ]*" + "PRIVATE KEY-----", "g") },
  { name: "Chat bot token", pattern: new RegExp("xo" + "x[baprs]-[0-9A-Za-z-]{24,}", "g") },
  { name: "API secret key (sk-)", pattern: new RegExp("sk" + "-(?:proj-)?[A-Za-z0-9_-]{32,}", "g") },
  { name: "VITE_GOOGLE_CLIENT_SECRET value", pattern: /VITE_GOOGLE_CLIENT_SECRET\s*=\s*[A-Za-z0-9_-]{12,}/g },
];

function walk(entry, files) {
  const stat = fs.lstatSync(entry);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(entry)) {
      if (child === ".git" || child === "node_modules") continue;
      walk(path.join(entry, child), files);
    }
    return;
  }
  if (stat.isFile()) files.push(entry);
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("Usage: node apps/mail/scripts/scan-secrets.mjs <path> [<path> ...]");
  process.exit(2);
}

const files = [];
for (const target of targets) {
  if (!fs.existsSync(target)) {
    console.error(`Missing scan target: ${target}`);
    process.exit(2);
  }
  walk(target, files);
}

let bytesScanned = 0;
const findings = [];

for (const file of files) {
  const buf = fs.readFileSync(file);
  bytesScanned += buf.length;
  // Latin-1 preserves raw bytes 1:1 so ASCII secrets inside Mach-O/PE binaries match reliably.
  const text = buf.toString("latin1");
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(text);
    if (match) {
      findings.push({ file, rule: rule.name, offset: match.index });
    }
  }
}

console.log(`Scanned ${files.length} file(s) (${(bytesScanned / (1024 * 1024)).toFixed(2)} MB).`);
if (findings.length > 0) {
  for (const f of findings) {
    console.error(`FAIL [${f.rule}] matched in ${f.file} at byte offset ${f.offset} (redacted)`);
  }
  process.exit(1);
}
console.log("OK: zero secret patterns found.");
