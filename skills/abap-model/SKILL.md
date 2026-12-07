---
name: abap-model
description: Visualizes the ABAP code of a repository as a static HTML page plus a Markdown object list. It shows an overview table of all ABAP objects, the DDIC (tables, structures, DDIC and CDS views, table types with their fields and types), a UML class diagram of classes, interfaces, test classes, programs and function groups, Open SQL access per method, the concepts each class uses (DAO, factory, RAP, TDF, OSQL and CDS test doubles), which test class tests which class, the test data the unit tests insert (with a Test data tab and the helper methods or test data feeder classes the rows come from), the authorization objects checked with AUTHORITY-CHECK or CDS access control, and an Architecture tab with a C4 component diagram (level 3), a CRUD matrix, a matrix of public methods × T100 messages × tests, and automatically detected findings, with links into VS Code at the right line. Use it when the user wants to see, visualize, document or explain the data model, class diagram, UML, C4 components, CRUD matrix, messages, object list, unit tests, test doubles, test data, authorization checks or findings of their ABAP objects, or to refresh that model. It scans abapGit-format objects in src/, adds the npm script abap:model and writes abap-model/index.html and abap-model/objects.md.
---

# ABAP model: objects, database, classes, tests and authorizations

This skill turns the ABAP objects of a repository into one self-contained HTML page with seven tabs:

| Tab | Content |
| --- | --- |
| Overview | Tiles with counts (objects, classes, how many have a test class, test classes and test methods, test data sets, authorization objects). A filterable table of **all** ABAP objects in `src/` (any type: class, interface, program, function group, table, CDS, access control, behavior definition, message class, authorization object, ...) with type, description, folder (package description as tooltip), details, concepts, test classes and a source link. A **concept matrix**: one row per class, one colored dot per concept, grouped into Test, RAP, Data access, Design and Security. **Authorization checks**, grouped by authorization object: every `AUTHORITY-CHECK` (object, `ID`/`FIELD`/`DUMMY`, ACTVT with text, class/method or FORM) and every `PFCG_AUTH` aspect of a CDS access control, plus the fields and activities of authorization objects (SUSO) in the repository. |
| Architecture | Four sub-tabs. **Components**: a C4 component diagram (level 3, Mermaid `C4Component`) derived from the code: global classes and interfaces, local interfaces merged with the local classes of the same object that implement them (e.g. `lif_dao / lcl_dao`), programs and function groups, tables and views (CDS views with an access control are marked), and authorization objects, grouped by folder (package). Relations: implements, inherits from, uses (attribute or call), raises, Open SQL operations, selects from (CDS data source, view base table), AUTHORITY-CHECK with its activities, access control. Checkboxes hide tables/views, local classes and authorization objects; above 60 components a folder selector shows one folder at a time, with the components of other folders it relates to as neighbours. A table lists every component with its relations. **CRUD matrix**: per class (or program/function group) and table/view, C/R/U/D from the production Open SQL; reading a view also marks its base tables as read through the view (`r`); plus who creates, reads, updates and deletes each table. **Messages**: one row per public method (methods of global interfaces, public methods of global classes, function modules) and one column per T100 message: which messages the method can raise, itself or through the methods it calls (call graph over own methods, aliases, typed attributes, static calls, CALL FUNCTION, PERFORM; an exception caught by TRY ... CATCH around a call stops there), and the tests that expect them, or *no test*. Raises are found in `MESSAGE eNNN(class)` (also in `RAISE EXCEPTION ... MESSAGE`), `MESSAGE ID ... NUMBER` and T100 constants of exception classes (`textid = zcx_x=>not_found`). Below it the message catalog: text, status (raised and tested, raised and not tested, expected but no raise found, not used), where it is raised, public methods, tests. **Findings**: hints detected from the model, each with severity (warning/info), category and the places, linked: global classes without a test class, public methods no test calls, messages raised but not expected by a test, test methods without a check, test classes without RISK LEVEL/DURATION, test helpers that duplicate a test data provider method, writes guarded by a display authorization only, writes without an AUTHORITY-CHECK in the object, CDS views read without an access control, DDIC-based CDS views, unused messages, messages tests expect but the code does not raise, global classes without ABAP Doc, test methods without a why. The Overview has a tile with the number of findings. |
| Database | Grouped into database tables, DDIC views, CDS views, structures and table types. Tables, views and structures: fields, key fields, data element, domain, type and length, description and field label, domain fixed values, includes (`.INCLUDE`, linked to the structure), and where each type comes from (project, SAP standard, stub). DDIC views: base tables and join conditions. CDS views: kind (view entity, projection, table function, ...), data sources, associations, parameters, SQL view name, and each element with its source field and resolved type. Table types: row type, access and key. Below each object: every Open SQL access (SELECT/INSERT/UPDATE/MODIFY/DELETE) with object, method/function module/FORM and line, and every place it is used as a type. |
| Class diagram | UML class diagram (Mermaid) of global and local classes, interfaces, test classes, programs and function groups (function modules and FORMs as members), tables, DDIC views and CDS views. Edges: inheritance, interface implementation, associations through attributes, raised exceptions, program/function group containing its local classes, INCLUDE, Open SQL to tables and views, CDS data sources and associations, test class → the class or CDS view it tests, and test class → the test data class it takes rows from. The stereotype of a class lists its concepts (e.g. `«test · SQL double · CDS double»`, `«DAO · SQL»`). The checkboxes show or hide tables and views, CDS views (off by default above 30), programs and function groups, local classes, test classes, private members, parameters, types and concepts. A click on a box opens its details. A zoom control is included. |
| Tests | Two sub-tabs. **Test cases**: one row per test method, numbered (T01, T02, ...) and grouped by test class, with a filter: *what is tested* (the methods of the code under test it calls), *why* (ABAP Doc of the test method or the comment its implementation starts with, then the expected outcome: the exception it expects with message class, number and text from the MSAG, or the number of checks), *how* (test doubles of the fixture and of the method, the test data with the provider method it comes from, Open SQL in the test), a short description from the method name, and the link to the test. **Test classes**: every class with its test classes, number of test methods and the test doubles used, followed by the global classes without a test class. One card per test class: what it tests and why (test include of the class, `"! @testing` ABAP Doc, `cut`/`class_under_test` attribute, `NEW`/`CREATE OBJECT` of the cut, `i_for_entity` of the CDS test environment, behavior pools of an `@testing BDEF:`), risk level and duration, concepts, the doubled tables/CDS views/interfaces/function modules, the test methods, and the **test data**: each `insert_test_data( )` of an OSQL/CDS test double, each TDF `configure_call( )->returning( )` and each `INSERT`/`MODIFY` in test code, with the table, the method, and the rows of the `VALUE #( ... )` it was filled with as a table. Rows that come from a method (`( row( iv_id = 'A1' ) )`, `DATA(lt) = zcl_x_td=>rows( 3 )`, `insert_test_data( zcl_x_td=>rows( ) )`) are read from that method: `r = VALUE #( ... )`, `r-field = ...` and `APPEND VALUE ... TO r`, with the call's arguments (or the parameter `DEFAULT`) in place of the parameters, `DO n TIMES` repeated n times with `sy-index`, class constants shown with their value, and `lt[ n ]-field = ...` changes before the insert applied. The table cards in the Database tab list the test data inserted into them. |
| Test data | The test data per **database table**: every transparent table, DDIC view and CDS view of the model is listed (tables without test data are marked, and can be hidden). Per table, the rows of all tests are merged into one list: equal rows are shown once, numbered R1, R2, ..., with the tests that use them (T-numbers linked to the Tests tab) and **Defined in**: each code line where the row is written (the `VALUE` line, the call of a provider method like `entry( ... )`, or the assignment in the test), opened in the editor with one click. Above the rows, **Add test data in** links to the provider methods (or inline places) where new rows for this table belong. Below the rows, **Tests that insert this data** lists each test with the rows it uses (R1, R2 links to the rows above), the provider method the rows are taken from, and the insert statement. A filter by text and test class, and the list of **test data providers**. |
| Object details | Per class or interface: ABAP Doc description, concepts, relations (linked), who tests it or what it tests, types, attributes and constants, full method signatures (IMPORTING/EXPORTING/CHANGING/RETURNING/RAISING with types), aliases, its database accesses and authorization checks. Per function group: function modules with signature (IMPORTING/EXPORTING/CHANGING/TABLES, exceptions), FORMs, local classes, database accesses and authorization checks. Per program: kind (report, include, module pool), includes, FORMs with USING/CHANGING/TABLES, local classes, database accesses and authorization checks. |

**Source links.** Class, method, FORM, function module, SQL statement, type use, test data, authorization check and concept names link to `vscode://file/<path>:<line>:1`, which opens the file in VS Code at that line. The header has a selector for VS Code, VS Code Insiders, Cursor, Windsurf or no links (remembered in the browser). The links contain the absolute path of the repository at generation time; after moving the repository, run `npm run abap:model` again. In the class diagram, a click on a box opens its details.

**Concepts** are detected from the code, not declared, so they are hints: ABAP Unit test, fixture, SQL test double (OSQL), CDS test double, Test Double Framework (TDF), function module double, RAP BO test double, authority check double, test seam injection, local test double, test data provider (another class takes test data rows from its methods, or a test-only class named like `*_TD`, `*TEST_DATA*`, `*FEEDER*`, `*DATA_PROVIDER*`), RAP behavior implementation, EML, DAO/repository (by name, or most methods read the database), Open SQL, AMDP, singleton (CREATE PRIVATE plus a static reference to itself), factory (static `create*`/`get*` returning another class or an interface), dependency injection (constructor/setter importing an interface), exception class, events, enumeration, test seam, authority check.

The output folder is always `abap-model/` (`index.html`, `objects.md`, `model.json`, `mermaid.min.js`). The page works offline from `file://`. `objects.md` holds the same overview as Markdown tables: objects, classes with concepts and tests, test cases, test classes, test data per database table (merged rows with where they are defined and which tests use them, and the tests with their row numbers), the providers, authorization checks and authorization objects, the components (C4 Mermaid diagram, one per folder above 60 components, which GitHub renders, and a table), the CRUD matrix, the public methods × messages × tests matrix with the message catalog, and the findings, with links to the source files relative to the folder. Each run deletes and re-creates the folder (it is in `.gitignore`), so objects removed from `src/` also disappear from the model. If the user wants the Markdown overview in the repository (e.g. as documentation to commit), use `--md <file.md>`: the generator then also writes it there, with links relative to that file and without the generation date, so the file only changes when the code does.

All paths below are relative to this skill's folder, the one that holds this `SKILL.md`. Resolve them to absolute paths before running anything. Commands run in the **target repository**: the user's current project, unless they name another one.

## What is scanned

- **Modeled:** every `.abap`/`.xml`/`.asddls`/`.asdcls`/`.asbdef`/`.asddlxs` file in abapGit format in `src/` **and all its subfolders**. That covers CLAS (including local classes, local interfaces and test classes), INTF, PROG, FUGR (function modules), TABL (tables and structures), VIEW, DDLS (CDS), DCLS (access controls), TTYP, DTEL, DOMA and SUSO. Every other object type appears in the overview table. Namespaced objects (`/DMO/...`, files `#dmo#....`) are included. Folder descriptions come from `package.devc.xml`.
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
5. **Generate:** runs the generator, prints what was modeled, and the paths of `index.html` and `objects.md`.

When the skill has already run, steps 1–4 print `ok` and step 5 re-creates the visuals. To only refresh the page, `npm run abap:model` is enough.

### 4. Check the result

- If the generator fails, show its error. Parser errors in the ABAP code don't stop it, but an object abaplint can't parse may be missing from the model. `npm run abap:lint` shows why.
- Check the summary line (counts of objects, tables/structures, views, CDS views, table types, classes and test classes, interfaces, programs, function groups, test data sets, authorization checks, components, messages, findings). 0 objects or 0 classes usually means the wrong `--src` or files not in abapGit naming (`name.type.abap`, `name.type.xml`).
- Only if the user asks to see the page, or a Chrome/Chromium is available and you need to confirm the diagram renders, take a screenshot:
  `"<chrome>" --headless=new --virtual-time-budget=8000 --window-size=1500,1300 --screenshot=<file>.png "file://<repo>/abap-model/index.html#uml"`
  (`#overview`, `#architecture`, `#architecture/crud`, `#architecture/messages`, `#architecture/findings`, `#db`, `#uml`, `#tests`, `#tests/classes`, `#testdata`, `#classes` select the tab and sub-tab).

### 5. Report to the user

Tell them:

- the summary line (number of objects, DDIC objects, classes and test classes, interfaces, programs, function groups, test data sets, authorization checks, components, messages, findings) and the paths `abap-model/index.html` and `abap-model/objects.md`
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
| `--md <file.md>` | | also write the Markdown overview to this file, outside the output folder (e.g. `docs/abap-objects.md`); it is not added to `.gitignore`. Only if the user asks for the overview in the repository. |
| `--editor <scheme>` | `vscode` | URL scheme of the source links: `vscode`, `vscode-insiders`, `cursor`, `windsurf` or `none`; only if the user uses another editor. It is written into the npm script. |
| `--dry-run` | | show the changes, write nothing, don't generate |
| `--no-install` | | don't run npm install |
| `--no-generate` | | set up only |
| `--force-update` | | replace a changed `tools/abap/generate-model.mjs` with the skill's version |

`--md` and `--editor` are written into the npm script and kept on later runs that don't pass them; to drop them, edit the `abap:model` script.

The generator can also be called directly: `node tools/abap/generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]... [--editor vscode] [--md <file.md>]`. `--ddic` replaces the folders taken from `abap_transpile.json`.
