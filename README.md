# abap-model

An agent skill that turns the ABAP code of a repository into one static HTML page: database tables, CDS views and other DDIC objects with their fields and types, a UML class diagram, and which code reads or writes which table.

## Installation

```sh
npx skills add tobiashofmann/abap-model
```

## What you get

| Tab | Content |
| --- | --- |
| Overview | Counts, a filterable table of all ABAP objects, a concept matrix per class (DAO, factory, RAP, test doubles, ...) and all authorization checks. |
| Database | Tables, structures, DDIC views, CDS views and table types. Fields with key, data element, domain, type, length, texts and fixed values. Every Open SQL access, and every place an object is used as a type. |
| Class diagram | UML class diagram of classes, interfaces, test classes, programs, function groups, tables and CDS views, with inheritance, interfaces, associations and Open SQL edges. |
| Tests | **Test cases**: one numbered row per test method with what is tested, why, how (test doubles, test data) and a link to the test. **Test classes**: what each test class tests, its doubles, test methods and test data. |
| Test data | The test data per database table: each distinct row once, the tests that use it, and links to the code line that defines it, so new test data can be added in the right place. Test data feeder classes are detected. |
| Object details | Signatures of methods, function modules and FORMs, attributes, types, and database accesses per object. |

Links open the source at the right line in VS Code (or Cursor, Windsurf). A Markdown overview is written to `abap-model/objects.md`.

The page is written to `abap-model/index.html` and works offline.

## Usage

Run `/abap-model` in your ABAP repository, or ask in plain words:

> Visualize the database tables and classes of this project.

On the first run, the skill sets up your project:

- copies the generator to `tools/abap/generate-model.mjs`
- adds the npm script `abap:model`
- installs `@abaplint/core` and `mermaid` as devDependencies
- adds `/abap-model/` to `.gitignore`

After a code change, `npm run abap:model` refreshes the page.

## Requirements

- Node.js 22.12 or later and npm.
- ABAP objects in abapGit format (`name.type.abap`, `name.type.xml`) in `src/` or a folder you name.
- Made for off-stack ABAP projects that use [abaplint](https://abaplint.org) and the [ABAP transpiler](https://github.com/abaplint/transpiler). If the project has an `abaplint.json`, the code is parsed with it. Stubs for SAP standard types from the other input folders in `abap_transpile.json` are used to look up types.

## Limitations

- Plain text files without abapGit naming are not read.
- Only one source folder is modeled per run.
- SAP standard types without a stub show as unknown.
- The diagram does not show calls inside methods, for example `NEW`, static calls or `CALL FUNCTION`.
