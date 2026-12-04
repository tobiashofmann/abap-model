# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

An agent skill, not an application. [skills/abap-model/SKILL.md](skills/abap-model/SKILL.md) is the user-facing contract: its frontmatter (`name: abap-model`, `description`) decides when an agent invokes the skill, and its body is the workflow the agent follows. When behavior, options or output change, update `SKILL.md` along with the code.

The skill is named `abap-model` throughout: the folder (which must match the `name` in the frontmatter), the npm script `abap:model`, the output folder `abap-model/`, and the install location `.agents/skills/abap-model` named in the comments. The GitHub repository is `tobiashofmann/abap-model`; the local checkout folder may still be named `abap-visual-skill`.

This repository has no `package.json`, build, linter or test suite. The scripts are plain Node.js 22.12+ ES modules.

## Two-part architecture

1. **[scripts/run.mjs](skills/abap-model/scripts/run.mjs)**: the installer, run from the skill folder against a *target* ABAP repository (`--dir`). It is idempotent and prints one status-prefixed line per step (`create`/`add`/`update`/`ok`/`warn`/`install`/`generate`/`skip`). Exit codes: 0 ok, 1 generation failed, 2 usage or prerequisite error. Its steps are:
   - copy the generator to `<repo>/tools/abap/generate-model.mjs`. If that file was changed locally, it is kept and the skill's version is written to `*.new`; `--force-update` overwrites it.
   - add or update the npm script `<prefix>:model` and append it to `<prefix>:all`
   - `npm install -D @abaplint/core mermaid`
   - add the anchored `/<out>/` line to `.gitignore`. It must stay anchored, because an unanchored line would also ignore `.agents/skills/abap-model/`.
   - run the generator
2. **[assets/generate-model.mjs](skills/abap-model/assets/generate-model.mjs)**: the generator. It is copied into the target repository and runs **there**, with that repository as its cwd. It imports `@abaplint/core` and resolves `mermaid` from the target's `node_modules`, so it cannot run from this repository directly. Its pipeline:
   - load every abapGit-format file (`name.type.abap|xml|asddls|acds`) from `--src`, recursively, plus DDIC lookup folders (`--ddic`, or by default the other `input_folder` entries of the target's `abap_transpile.json`) into an abaplint `Registry`, configured with the target's `abaplint.json` if it has one. Plain text files without abapGit naming are deliberately not supported.
   - `origin` tracks src vs ddic: only src objects are drawn (`isModeled`), and ddic objects only resolve types. `origin` is built after parsing from the files abaplint assigned to each object, keyed by abaplint's object name. Don't key it by file name: abapGit encodes namespaces as `#dmo#name`, while abaplint names the object `/DMO/NAME`.
   - DDIC collectors: `collectTables` (including `.INCLUDE` rows), `collectViews`, `collectCdsViews` (uses abaplint's `getParsedData()` and `parseType()`) and `collectTableTypes`. TABL → DTEL → DOMA is resolved from the raw XML with small regex helpers (`block`, `blocks`, `tag`), and `STANDARD_DTEL` holds fallbacks for common SAP types.
   - `collectOOModel`: global and local classes and interfaces. `collectProcedural`: programs and function groups with function modules and FORMs. Both use the cached `syntaxOf()`.
   - `collectSqlUsage` / `collectTypeUsage`: Open SQL statements against tables, DDIC views and CDS views (including SQL view names), attributed to the method, function module, FORM or MODULE that contains them, plus TYPE/LIKE references to DDIC objects.
   - Lookup constants used by the collectors (`STANDARD_DTEL`, `CDS_SOURCE_TYPE`, `TTYP_*`) must be declared above the top-level code that calls the collectors, or they hit the temporal dead zone.
   - `page(model)`: delete `--out` and write it again from scratch with `model.json`, `index.html` and a copy of `mermaid.min.js`, so the page works offline from `file://`.

## Editing the generated page

`page()` returns one large `String.raw` template literal that contains all CSS and the client-side JS (tabs `#db`, `#uml`, `#classes`; the Mermaid diagram is built in the browser by `buildMermaid()`). Diagram node ids are prefixed by kind: `C_` classes and interfaces (by `id`, so local classes of different owners don't collide), `D_` DDIC objects, `P_` programs, `F_` function groups and `X_` external SAP objects. `findOO(name, owner)` resolves a name to the owner's local class first, then to the global one. Consequences:

- Client-side code inside it must not use backticks or `${`, because those would be read as part of the outer template. The existing code builds strings with `+` concatenation for this reason.
- Because of `String.raw`, backslashes are written out literally.
- The model is embedded as JSON in `<script id="model" type="application/json">` with `<` escaped.
- All page text and the labels written into `model.json` are English (`lang="en"`). Keep new labels in English. Texts read from the ABAP sources (DDIC descriptions, ABAP Doc) are shown as they are.

## Testing changes

Nothing here tests the code automatically. To check a change, run the installer against a real abapGit-format ABAP repository:

```sh
node skills/abap-model/scripts/run.mjs --dir <abap-repo> --dry-run   # preview, writes nothing
node skills/abap-model/scripts/run.mjs --dir <abap-repo>             # install + generate
node skills/abap-model/scripts/run.mjs --dir <abap-repo> --force-update  # after editing the generator
```

Inside the target repository, `npm run abap:model` regenerates the page. Useful test inputs: SAP's `abap-platform-refscen-flight` (namespaced `/DMO/`, CDS, table types, function groups) and the ABAP cheat sheets (programs, FORMs, function groups, CDS). Rendering errors appear inside `#diagram` as `<div class="err">`. Check `node --check` on the client script as well: it lives in a string, so the generator's own syntax check won't catch errors in it. To check that the page renders, take a headless Chrome screenshot as described in `SKILL.md`, step 4.
