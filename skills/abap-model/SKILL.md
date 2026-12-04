---
name: abap-model
description: Visualizes the ABAP code of a repository as a static HTML page. It covers the DDIC (database tables, structures, DDIC views, CDS views, table types with fields, key, data element, domain, type, length, texts, fixed values), a UML class diagram of global and local classes, interfaces, test classes, programs and function groups, and which class, method, function module or FORM reads or writes which table or view via Open SQL. Use it when the user wants to see, draw, visualize, document or explain the database fields, table structure, CDS views, class structure, class diagram, UML or data model of their ABAP objects, or asks to refresh or regenerate that model. It scans every abapGit-format ABAP object in src/ and its subfolders, adds the npm script abap:model, and writes abap-model/index.html. Running it again re-creates the visuals.
---

# ABAP model: database and class visualization

This skill turns the ABAP objects of a repository into one self-contained HTML page with three tabs:

| Tab | Content |
| --- | --- |
| Database | Grouped into database tables, DDIC views, CDS views, structures and table types. Tables, views and structures: fields, key fields, data element, domain, type and length, description and field label, domain fixed values, includes (`.INCLUDE`, linked to the structure), and where each type comes from (project, SAP standard, stub). DDIC views: base tables and join conditions. CDS views: kind (view entity, projection, table function, ...), data sources, associations, parameters, SQL view name, and each element with its source field and resolved type. Table types: row type, access and key. Below each object: every Open SQL access (SELECT/INSERT/UPDATE/MODIFY/DELETE) with object, method/function module/FORM and line, and every place it is used as a type. |
| Class diagram | UML class diagram (Mermaid) of global and local classes, interfaces, test classes, programs and function groups (function modules and FORMs as members), tables, DDIC views and CDS views. Edges: inheritance, interface implementation, associations through attributes, raised exceptions, program/function group containing its local classes, INCLUDE, Open SQL to tables and views, and CDS data sources and associations. The checkboxes show or hide tables and views, CDS views (off by default above 30), programs and function groups, local classes, test classes, private members, parameters and types. A zoom control is included. |
| Object details | Per class or interface: ABAP Doc description, types, attributes and constants, full method signatures (IMPORTING/EXPORTING/CHANGING/RETURNING/RAISING with types), aliases, and its database accesses. Per function group: function modules with signature (IMPORTING/EXPORTING/CHANGING/TABLES, exceptions), FORMs, local classes and database accesses. Per program: kind (report, include, module pool), includes, FORMs with USING/CHANGING/TABLES, local classes and database accesses. |

The output folder is always `abap-model/` (`index.html`, `model.json`, `mermaid.min.js`). It works offline from `file://`. Each run deletes and re-creates the folder, so objects removed from `src/` also disappear from the model.

All paths below are relative to this skill's folder, the one that holds this `SKILL.md`. Resolve them to absolute paths before running anything. Commands run in the **target repository**: the user's current project, unless they name another one.

## What is scanned

- **Modeled:** every `.abap`/`.xml`/`.asddls` file in abapGit format in `src/` **and all its subfolders**. That covers CLAS (including local classes, local interfaces and test classes), INTF, PROG, FUGR (function modules), TABL (tables and structures), VIEW, DDLS (CDS), TTYP, DTEL and DOMA. Namespaced objects (`/DMO/...`, files `#dmo#....`) are included.
- **Type lookup only:** the other `input_folder` entries of `abap_transpile.json`, e.g. `test/ddic-stubs/` with placeholders for SAP standard data elements. They resolve field types but are not drawn.
- **Parser:** `@abaplint/core` with the project's `abaplint.json`, so the tool sees the code as abaplint does. Without an `abaplint.json` it uses abaplint's defaults.
- **Fallback types:** a few SAP standard types that are usually not in the repository (MANDT, TIMESTAMPL, TZNTSTMPL, TIMESTAMP, SYSUBRC, SYUNAME, XFELD, ABAP_BOOL) have built-in type and text. Any other unknown standard type shows as `?`/"unknown". Tell the user to add a stub for it if they need it.

## Workflow

### 1. Check prerequisites

Run `node --version`. Node.js 22.12 or later is required. The target repository needs a `src/` folder with ABAP files. If the user's ABAP sits in another folder (e.g. the `STARTING_FOLDER` of `.abapgit.xml`), pass it with `--src`.

### 2. Preview on the first run

If `package.json` has no `abap:model` script yet, the skill has not run in this repository. Show the user what will change:

```sh
node <skill>/scripts/run.mjs --dir <repo> --dry-run
```

### 3. Run

```sh
node <skill>/scripts/run.mjs --dir <repo>
```

The run is idempotent. It performs these steps, and each output line starts with its status (`create`, `add`, `update`, `ok`, `warn`, `install`, `generate`):

1. **Generator:** copies `assets/generate-model.mjs` to `tools/abap/generate-model.mjs`. If that file exists and differs (the user changed it, or the skill has a newer version), it is kept and the skill's version is written next to it as `generate-model.mjs.new`. Show the user the diff. Rerun with `--force-update` only if they want the skill's version.
2. **npm script:** adds the prefixed script `abap:model` → `node tools/abap/generate-model.mjs --src src --out abap-model`. If a script of that name already calls `generate-model.mjs`, its arguments are updated. A script of that name that does something else is kept, with a `warn` line. If `abap:all` exists, `&& npm run abap:model` is appended to it. Use `--prefix <p>` for another prefix (script `<p>:model`), but only if the user asks.
3. **Dependencies:** installs the devDependencies `@abaplint/core` and `mermaid` with `npm install -D` if they are missing. Skip with `--no-install`.
4. **.gitignore:** adds `/abap-model/`, anchored to the repository root (an unanchored `abap-model/` would also ignore `.agents/skills/abap-model/`). An existing unanchored line is converted.
5. **Generate:** runs the generator and prints how many tables, classes and interfaces were modeled.

When the skill has already run, steps 1–4 print `ok` and step 5 re-creates the visuals. To only refresh the page, `npm run abap:model` is enough.

### 4. Check the result

- If the generator fails, show its error. Parser errors in the ABAP code don't stop it, but an object abaplint can't parse may be missing from the model. `npm run abap:lint` shows why.
- Check the summary line (counts of tables/structures, views, CDS views, table types, classes, interfaces, programs, function groups). 0 classes or 0 tables usually means the wrong `--src` or files not in abapGit naming (`name.type.abap`, `name.type.xml`).
- Only if the user asks to see the page, or a Chrome/Chromium is available and you need to confirm the diagram renders, take a screenshot:
  `"<chrome>" --headless=new --virtual-time-budget=8000 --window-size=1500,1300 --screenshot=<file>.png "file://<repo>/abap-model/index.html#uml"`
  (`#db`, `#uml`, `#classes` select the tab).

### 5. Report to the user

Tell them:

- the summary line (number of DDIC objects, classes, interfaces, programs, function groups) and the path `abap-model/index.html`
- what changed in the repository on this run: generator file, npm script, dependencies, .gitignore. On a repeat run, say that only the visuals were re-created.
- any `warn` lines
- that `npm run abap:model` refreshes the page after code changes, and that `abap:all` now includes it if that script exists

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--dir <repo>` | `.` | target repository |
| `--src <dir>` | `src` | folder with the ABAP objects (scanned recursively) |
| `--out <dir>` | `abap-model` | output folder; keep the default unless the user asks |
| `--prefix <p>` | `abap` | npm script name becomes `<p>:model` |
| `--dry-run` | | show the changes, write nothing, don't generate |
| `--no-install` | | don't run npm install |
| `--no-generate` | | set up only |
| `--force-update` | | replace a changed `tools/abap/generate-model.mjs` with the skill's version |

The generator can also be called directly: `node tools/abap/generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]...`. `--ddic` replaces the folders taken from `abap_transpile.json`.
