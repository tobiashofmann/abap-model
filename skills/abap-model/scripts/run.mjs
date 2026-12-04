#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Tobias Hofmann
// SPDX-License-Identifier: Apache-2.0
// abap-model skill: installs the model generator into the target repository and (re)creates
// the visual model of all ABAP objects in the source folder.
//
//   node <skill>/scripts/run.mjs [--dir <repo>] [--src src] [--out abap-model] [--prefix abap]
//                                [--editor vscode] [--md docs/abap-objects.md]
//                                [--dry-run] [--no-install] [--no-generate] [--force-update]
//
// Idempotent: on a repository where it already ran, it only re-creates the output folder.
// Steps:
//   1. tools/abap/generate-model.mjs    copy from the skill; kept if the user changed it
//                                       (the skill's version is written as *.new, see --force-update)
//   2. package.json                     npm script "<prefix>:model", hooked into "<prefix>:all"
//   3. devDependencies                  @abaplint/core and mermaid (npm install -D if missing)
//   4. .gitignore                       <out>/
//   5. generate                         node tools/abap/generate-model.mjs --src <src> --out <out>
//                                       (writes <out>/index.html, <out>/objects.md, <out>/model.json,
//                                       and with --md a copy of objects.md to commit)
//
// Exit codes: 0 ok, 1 generation failed, 2 usage/prerequisite error.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const skillDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opts = parseArgs(process.argv.slice(2));
const repo = path.resolve(opts.dir);
const generatorRel = "tools/abap/generate-model.mjs";
const scriptName = `${opts.prefix}:model`;
// --editor and --md already in the npm script are kept when a later run does not pass them
const previousScript = (() => {
  try { return JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).scripts?.[scriptName] ?? ""; } catch { return ""; }
})();
if (previousScript.includes("generate-model.mjs")) {
  if (!opts.editor) opts.editor = previousScript.match(/--editor[= ](\S+)/)?.[1] ?? "";
  if (!opts.md) opts.md = previousScript.match(/--md[= ](\S+)/)?.[1] ?? "";
}
// --editor: URL scheme of the source links (vscode is the generator's default, so it is not written)
const editorArgs = opts.editor && opts.editor !== "vscode" ? ["--editor", opts.editor] : [];
// --md: second copy of the Markdown overview outside the (ignored, re-created) output folder
if (opts.md) {
  const rel = path.relative(path.join(repo, opts.out), path.join(repo, opts.md));
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) usage(`--md must be outside the output folder ${opts.out}/, which is deleted on every run`);
  if (!/\.md$/i.test(opts.md)) usage(`--md must name a .md file: ${opts.md}`);
  if (/\s/.test(opts.md)) usage(`--md must not contain spaces (it is written into the npm script): ${opts.md}`);
}
const mdArgs = opts.md ? ["--md", opts.md] : [];
const extraArgs = [...editorArgs, ...mdArgs];
const scriptValue = `node ${generatorRel} --src ${opts.src} --out ${opts.out}` + (extraArgs.length ? ` ${extraArgs.join(" ")}` : "");
const deps = ["@abaplint/core", "mermaid"];

const log = (status, message) => console.log(`${status.padEnd(9)} ${message}`);

if (!existsSync(path.join(repo, opts.src))) {
  console.error(`Source folder not found: ${path.join(repo, opts.src)}`);
  process.exit(2);
}
// @abaplint/core needs Node >= 22.0, mermaid 12 needs >= 22.12
const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) {
  console.error(`Node.js 22.12 or later is required, found ${process.versions.node}`);
  process.exit(2);
}

// 1. generator ---------------------------------------------------------------------------------
const source = readFileSync(path.join(skillDir, "assets", "generate-model.mjs"), "utf8");
const target = path.join(repo, generatorRel);
if (!existsSync(target)) {
  write(target, source);
  log("create", generatorRel);
} else {
  const current = readFileSync(target, "utf8");
  if (current === source) {
    log("ok", `${generatorRel} is up to date`);
  } else if (opts.forceUpdate) {
    write(target, source);
    log("update", `${generatorRel} (--force-update)`);
  } else {
    write(target + ".new", source);
    log("warn", `${generatorRel} differs from the skill's version; kept it, wrote ${generatorRel}.new. ` +
      "Compare them, then rerun with --force-update to take the skill's version.");
  }
}

// 2. npm script --------------------------------------------------------------------------------
const pkgPath = path.join(repo, "package.json");
let pkg;
if (existsSync(pkgPath)) {
  pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
} else {
  pkg = { name: path.basename(repo).toLowerCase().replace(/[^a-z0-9-]/g, "-"), version: "1.0.0", private: true };
  log("create", "package.json");
}
pkg.scripts ??= {};
let pkgChanged = !existsSync(pkgPath);
const existing = pkg.scripts[scriptName];
if (existing === undefined) {
  pkg.scripts[scriptName] = scriptValue;
  pkgChanged = true;
  log("add", `npm script "${scriptName}": ${scriptValue}`);
} else if (existing === scriptValue) {
  log("ok", `npm script "${scriptName}" exists`);
} else if (existing.includes("generate-model.mjs")) {
  pkg.scripts[scriptName] = scriptValue;
  pkgChanged = true;
  log("update", `npm script "${scriptName}": ${existing} -> ${scriptValue}`);
} else {
  log("warn", `npm script "${scriptName}" exists with other content, kept it: ${existing}`);
}
const allName = `${opts.prefix}:all`;
if (pkg.scripts[allName] && !pkg.scripts[allName].includes(`npm run ${scriptName}`)) {
  pkg.scripts[allName] += ` && npm run ${scriptName}`;
  pkgChanged = true;
  log("update", `npm script "${allName}" now ends with npm run ${scriptName}`);
}
if (pkgChanged && !opts.dryRun) writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

// 3. dependencies ------------------------------------------------------------------------------
const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
const missing = deps.filter((d) => !declared[d]);
const notInstalled = deps.filter((d) => !existsSync(path.join(repo, "node_modules", d, "package.json")));
if (missing.length) {
  log("install", `devDependencies: ${missing.join(", ")}`);
  if (!opts.dryRun && opts.install) npm(["install", "--save-dev", ...missing]);
} else if (notInstalled.length) {
  log("install", `declared but not installed: ${notInstalled.join(", ")} (npm install)`);
  if (!opts.dryRun && opts.install) npm(["install"]);
} else {
  log("ok", `devDependencies ${deps.join(", ")} installed`);
}

// 4. .gitignore --------------------------------------------------------------------------------
const gitignorePath = path.join(repo, ".gitignore");
// anchored to the repo root: an unanchored "abap-model/" would also ignore the skill's own
// folder .agents/skills/abap-model/
const outDir = opts.out.replace(/^\/+|\/+$/g, "");
const ignoreLine = `/${outDir}/`;
const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
const ignoreLines = gitignore.split(/\r?\n/);
if (ignoreLines.some((l) => l.trim() === ignoreLine)) {
  log("ok", `.gitignore has ${ignoreLine}`);
} else if (ignoreLines.some((l) => l.trim() === `${outDir}/`)) {
  if (!opts.dryRun) {
    writeFileSync(gitignorePath, ignoreLines.map((l) => (l.trim() === `${outDir}/` ? ignoreLine : l)).join("\n"), "utf8");
  }
  log("update", `.gitignore: ${outDir}/ -> ${ignoreLine} (anchored to the repository root)`);
} else {
  if (!opts.dryRun) {
    writeFileSync(gitignorePath, gitignore + (gitignore && !gitignore.endsWith("\n") ? "\n" : "") +
      `${ignoreLine}\n`, "utf8");
  }
  log("add", `.gitignore: ${ignoreLine}`);
}

// 5. generate ----------------------------------------------------------------------------------
if (opts.dryRun) {
  log("skip", "generation (--dry-run)");
  process.exit(0);
}
if (!opts.generate) {
  log("skip", "generation (--no-generate)");
  process.exit(0);
}
try {
  const out = execFileSync(process.execPath, [generatorRel, "--src", opts.src, "--out", opts.out, ...extraArgs],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  log("generate", out.trim());
  log("open", path.join(repo, opts.out, "index.html"));
  log("open", path.join(repo, opts.out, "objects.md"));
  if (opts.md) log("open", path.join(repo, opts.md) + " (not ignored by git: commit it to keep the overview in the repository)");
} catch (error) {
  console.error(error.stderr || error.message);
  process.exit(1);
}


function write(file, content) {
  if (opts.dryRun) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

function npm(argv) {
  const cmd = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(cmd, argv, { cwd: repo, stdio: "inherit", shell: process.platform === "win32" });
}

function parseArgs(argv) {
  const o = {
    dir: ".", src: "src", out: "abap-model", prefix: "abap", editor: "", md: "",
    dryRun: false, install: true, generate: true, forceUpdate: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (v === undefined) usage(`missing value for ${a}`);
      return v;
    };
    if (/^--dir(=|$)/.test(a)) o.dir = value();
    else if (/^--src(=|$)/.test(a)) o.src = value();
    else if (/^--out(=|$)/.test(a)) o.out = value();
    else if (/^--prefix(=|$)/.test(a)) o.prefix = value().replace(/:+$/, "");
    else if (/^--md(=|$)/.test(a)) o.md = value().replace(/\\/g, "/");
    else if (/^--editor(=|$)/.test(a)) {
      o.editor = value();
      if (!/^[a-z][a-z0-9+.-]*$/i.test(o.editor)) usage(`invalid --editor: ${o.editor} (a URL scheme such as vscode, cursor or none)`);
    }
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--no-install") o.install = false;
    else if (a === "--no-generate") o.generate = false;
    else if (a === "--force-update") o.forceUpdate = true;
    else if (a === "--help" || a === "-h") usage();
    else usage(`unknown argument: ${a}`);
  }
  return o;
}

function usage(error) {
  if (error) console.error(error);
  console.error("Usage: run.mjs [--dir <repo>] [--src src] [--out abap-model] [--prefix abap] [--editor vscode] [--md <file.md>] " +
    "[--dry-run] [--no-install] [--no-generate] [--force-update]");
  process.exit(error ? 2 : 0);
}
