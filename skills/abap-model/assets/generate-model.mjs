// SPDX-FileCopyrightText: Copyright (c) 2026 Tobias Hofmann
// SPDX-License-Identifier: Apache-2.0
// Generates a visual model of the ABAP code as a static HTML page:
//   - DDIC: tables and structures (TABL), DDIC views (VIEW), CDS views (DDLS) and table types (TTYP),
//     fields resolved through data element and domain to type, length, texts and fixed values
//   - a UML class diagram (Mermaid) of global and local classes, interfaces, test classes, programs
//     and function groups, with typed signatures, attributes, inheritance and interface implementation
//   - which class/method, function module or FORM reads or writes which table or view (Open SQL),
//     plus where DDIC objects are used as types
//   - an overview of all ABAP objects (also written as objects.md), the concepts each class uses
//     (DAO, factory, RAP, test doubles, ...), which test class tests which class, the test data the
//     tests insert, and the authorization objects checked with AUTHORITY-CHECK or CDS access control
//   - links that open the source file at the right line in VS Code (vscode://file/...)
//
// Every ABAP object (abapGit format, .abap/.xml) in the source folder and its subfolders is modeled.
// DDIC folders (default: the other input_folder entries of abap_transpile.json, e.g. stubs for SAP
// standard types) are only used to resolve data elements and domains; they are not drawn.
//
// Parsing uses @abaplint/core with the project's abaplint.json (if present). Mermaid is copied next
// to the page, so it works offline (file://). Re-running replaces the output.
//
// Usage: node tools/abap/generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]... [--editor vscode]
//                                           [--md docs/abap-objects.md]
// --md writes the Markdown overview to a second file outside the output folder, e.g. to commit it.
// Installed and kept up to date by the abap-model skill (.agents/skills/abap-model).
import * as abaplint from "@abaplint/core";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const sourceDir = args.src[0] || "src";
const outputDir = args.out[0] || "abap-model";
const ddicDirs = args.ddic.length ? args.ddic : await transpilerDdicFolders(sourceDir);
// URL scheme of the editor the source links open: vscode, vscode-insiders, cursor, windsurf or none
const editor = args.editor[0] || "vscode";
// optional second copy of the Markdown overview, e.g. docs/abap-objects.md
const markdownFile = args.md[0] || "";
if (!isEditorScheme(editor)) {
  console.error(`Invalid --editor: ${editor} (a URL scheme such as vscode, vscode-insiders, cursor, windsurf, or none)`);
  process.exit(2);
}

if (!existsSync(sourceDir)) {
  console.error(`Source folder not found: ${sourceDir}`);
  process.exit(2);
}

// SAP standard types that are neither in src nor in the stubs (open-abap-core knows them)
const STANDARD_DTEL = {
  MANDT: { datatype: "CLNT", leng: 3, decimals: 0, text: "Client" },
  TIMESTAMPL: { datatype: "DEC", leng: 21, decimals: 7, text: "UTC time stamp in long form (YYYYMMDDhhmmss,mmmuuun)" },
  TZNTSTMPL: { datatype: "DEC", leng: 21, decimals: 7, text: "UTC time stamp in long form (YYYYMMDDhhmmss,mmmuuun)" },
  TIMESTAMP: { datatype: "DEC", leng: 15, decimals: 0, text: "UTC time stamp in short form (YYYYMMDDhhmmss)" },
  SYSUBRC: { datatype: "INT4", leng: 10, decimals: 0, text: "Return code" },
  SYUNAME: { datatype: "CHAR", leng: 12, decimals: 0, text: "User name" },
  XFELD: { datatype: "CHAR", leng: 1, decimals: 0, text: "Checkbox" },
  ABAP_BOOL: { datatype: "CHAR", leng: 1, decimals: 0, text: "Boolean value" }
};

const VISIBILITY = { 1: "private", 2: "protected", 3: "public" };
const CDS_SOURCE_TYPE = {
  W: "View Entity", P: "Projection View", V: "DDIC-based View", A: "Abstract Entity",
  Q: "Custom Entity", F: "Table Function", H: "Hierarchy", E: "Extension", X: "Extension"
};
const TTYP_ACCESS = { T: "STANDARD TABLE", S: "SORTED TABLE", H: "HASHED TABLE", I: "INDEX TABLE", A: "ANY TABLE" };
const TTYP_ROWKIND = { S: "structure/table", E: "data element", L: "table type", R: "reference", "": "built-in type" };

// common values of the authorization field ACTVT
const ACTVT_TEXT = {
  "01": "Create", "02": "Change", "03": "Display", "05": "Lock", "06": "Delete", "07": "Activate, generate",
  "08": "Display change documents", "10": "Post", "16": "Execute", "23": "Maintain", "24": "Archive",
  "43": "Release", "60": "Import", "70": "Administer", "A9": "Send"
};

const OBJECT_TYPE_TEXT = {
  CLAS: "Class", INTF: "Interface", PROG: "Program", FUGR: "Function group", TABL: "Table/structure",
  VIEW: "DDIC view", DDLS: "CDS view", DDLX: "CDS metadata extension", DCLS: "CDS access control",
  BDEF: "Behavior definition", SRVD: "Service definition", SRVB: "Service binding", TTYP: "Table type",
  DTEL: "Data element", DOMA: "Domain", MSAG: "Message class", SUSO: "Authorization object",
  AUTH: "Authorization field", NROB: "Number range object", ENQU: "Lock object", SHLP: "Search help",
  XSLT: "Transformation", SICF: "ICF service", SMIM: "MIME object", ENHO: "Enhancement",
  ENHS: "Enhancement spot", TRAN: "Transaction", TOBJ: "Table maintenance object", SXCI: "BAdI implementation",
  G4BA: "OData V4 service group", IWSG: "Gateway service", SAMC: "ABAP messaging channel",
  SAPC: "ABAP push channel", CHKO: "API release state", SIA6: "IAM app", SIA1: "IAM business catalog"
};

// Concepts a class uses. Each rule matches either a statement of the class (re, tested against
// the statement as abaplint prints it: tokens separated by one space, comments excluded) or the
// collected facts about the class (when). The first matching statement is kept as evidence.
const CONCEPTS = [
  { id: "aunit", label: "ABAP Unit test", short: "unit test", cat: "test",
    when: (c) => c.forTesting && c.methods.some((m) => m.forTesting) },
  { id: "fixture", label: "Fixture (setup/teardown)", short: "fixture", cat: "test",
    when: (c) => c.forTesting && c.methods.some((m) => /^(CLASS_)?(SETUP|TEARDOWN)$/i.test(m.name)) },
  { id: "osql", label: "SQL test double (OSQL)", short: "SQL double", cat: "test", re: /\bCL_OSQL_TEST_ENVIRONMENT=>/i },
  { id: "cdsdouble", label: "CDS test double", short: "CDS double", cat: "test", re: /\bCL_CDS_TEST_ENVIRONMENT=>/i },
  { id: "tdf", label: "Test Double Framework (TDF)", short: "TDF", cat: "test", re: /\bCL_ABAP_TESTDOUBLE=>/i },
  { id: "fmdouble", label: "Function module test double", short: "FM double", cat: "test", re: /\bCL_FUNCTION_TEST_ENVIRONMENT=>/i },
  { id: "botd", label: "RAP BO test double", short: "BO double", cat: "test",
    re: /\bCL_BOTD_\w+=>|\bCL_ABAP_BEHV_TEST_ENVIRONMENT=>/i },
  { id: "authdouble", label: "Authority check double", short: "auth double", cat: "test", re: /\bCL_AUNIT_AUTHORITY_CHECK=>/i },
  { id: "injection", label: "Test seam injection", short: "injection", cat: "test", re: /^TEST-INJECTION\b/i },
  { id: "localdouble", label: "Local test double", short: "test double", cat: "test",
    when: (c) => c.forTesting && !c.methods.some((m) => m.forTesting) && (c.interfaces.length > 0 || !!c.superClass) },
  { id: "rap", label: "RAP behavior implementation", short: "RAP", cat: "rap",
    when: (c) => !!c.behaviorDefinition || /^CL_ABAP_BEHAVIOR_(HANDLER|SAVER|SAVER_FAILED)$/.test(c.superClass) },
  { id: "eml", label: "EML (READ/MODIFY ENTITIES)", short: "EML", cat: "rap",
    re: /^(MODIFY|READ|COMMIT|ROLLBACK|GET PERMISSIONS)( ONLY GLOBAL( AUTHORIZATION)?)? ENTIT(Y|IES)\b/i },
  { id: "dao", label: "DAO / repository (heuristic)", short: "DAO", cat: "data", when: (c, f) => f.dao },
  { id: "sql", label: "Open SQL", short: "SQL", cat: "data", when: (c, f) => f.sqlCount > 0 },
  { id: "amdp", label: "AMDP", short: "AMDP", cat: "data", re: /\bIF_AMDP_MARKER_HDB\b/i },
  { id: "singleton", label: "Singleton", short: "singleton", cat: "design", when: (c, f) => f.singleton },
  { id: "factory", label: "Factory", short: "factory", cat: "design", when: (c, f) => f.factory },
  { id: "di", label: "Dependency injection", short: "DI", cat: "design", when: (c, f) => f.injection },
  { id: "exception", label: "Exception class", short: "exception", cat: "design",
    when: (c) => /(^|\/)CX_/i.test(c.superClass) || /^(\/\w+\/)?[ZYL]?CX_/i.test(c.name) },
  { id: "events", label: "Events", short: "events", cat: "design", re: /^(CLASS-)?EVENTS\b|^RAISE EVENT\b|^SET HANDLER\b/i },
  { id: "enum", label: "Enumeration", short: "enum", cat: "design", re: /\bBEGIN OF ENUM\b/i },
  { id: "testseam", label: "Test seam", short: "test seam", cat: "design", re: /^TEST-SEAM\b/i },
  { id: "authcheck", label: "Authority check", short: "AUTHORITY-CHECK", cat: "security", when: (c, f) => f.authCount > 0 }
];
const CONCEPT_CATEGORIES = { test: "Test", rap: "RAP", data: "Data access", design: "Design", security: "Security" };
// receiver type of insert_test_data -> kind of test double
const TEST_ENVIRONMENT = [
  [/OSQL/i, "SQL test double"], [/CDS/i, "CDS test double"], [/BOTD|BEHV/i, "RAP BO test double"]
];

// ---------------------------------------------------------------------------------------------
// read and parse
// ---------------------------------------------------------------------------------------------

const config = existsSync("abaplint.json")
  ? new abaplint.Config(await readFile("abaplint.json", "utf8"))
  : abaplint.Config.getDefault();
const reg = new abaplint.Registry(config);
const fileKind = new Map(); // file name as given to abaplint -> "src" | "ddic"
const filePaths = new Map(); // file name as given to abaplint -> path relative to the repository root
const packages = {}; // folder of a package.devc.xml -> package description
const srcKeys = new Set(); // "TYPE NAME" of the objects in src

for (const [dir, kind] of [[sourceDir, "src"], ...ddicDirs.map((d) => [d, "ddic"])]) {
  for (const file of await findFiles(dir)) {
    const base = path.basename(file);
    if (kind === "src" && base === "package.devc.xml") {
      packages[relPath(path.dirname(file))] = tag(await readFile(file, "utf8"), "CTEXT");
      continue;
    }
    // .asddls/.acds: CDS source of a DDLS, .asdcls: access control, .asbdef: behavior definition
    if (!/\.(abap|xml|asddls|acds|asdcls|asbdef|asddlxs)$/i.test(file)) continue;
    const [name, type] = base.split(".");
    if (!type) continue;
    const key = `${type.toUpperCase()} ${objectName(name)}`;
    if (kind === "ddic" && srcKeys.has(key)) continue; // the project's own object wins
    if (kind === "src") srcKeys.add(key);
    reg.addFile(new abaplint.MemoryFile(base, await readFile(file, "utf8")));
    if (!fileKind.has(base) || kind === "src") {
      fileKind.set(base, kind);
      filePaths.set(base, relPath(file));
    }
  }
}
reg.parse();

// "TYPE NAME" -> "src" | "ddic", taken from the files abaplint assigned to each object, so namespaced
// objects (/DMO/TRAVEL, file #dmo#travel.tabl.xml) are matched by abaplint's name, not the file name
const origin = new Map();
for (const obj of reg.getObjects()) {
  const fromSrc = obj.getFiles().some((f) => fileKind.get(f.getFilename()) === "src");
  origin.set(`${obj.getType()} ${obj.getName().toUpperCase()}`, fromSrc ? "src" : "ddic");
}

const xmlOf = (type, name) => reg.getObject(type, name)?.getXML() ?? undefined;
const syntaxCache = new Map();
const syntaxOf = (obj) => {
  if (!syntaxCache.has(obj)) syntaxCache.set(obj, safe(() => new abaplint.SyntaxLogic(reg, obj).run(), undefined));
  return syntaxCache.get(obj);
};

const tables = collectTables();
const views = collectViews();
const cdsViews = collectCdsViews();
const tableTypes = collectTableTypes();
const { classes, interfaces } = collectOOModel();
const { programs, functionGroups } = collectProcedural();
const ooById = new Map([...interfaces, ...classes].map((c) => [c.id, c]));
const code = indexCode();
const sqlUsage = collectSqlUsage();
const typeUsage = collectTypeUsage();
const authChecks = collectAuthorityChecks();
const authObjects = collectAuthObjects();
const testData = collectTestData();
collectConcepts();
collectTestRelations();
const objects = collectObjects();

const model = {
  generated: new Date().toISOString(),
  root: toPosix(process.cwd()),
  editor,
  source: toPosix(sourceDir),
  paths: Object.fromEntries([...filePaths].filter(([f]) => fileKind.get(f) === "src")),
  packages,
  conceptDefs: CONCEPTS.map(({ id, label, short, cat }) => ({ id, label, short, cat })),
  conceptCategories: CONCEPT_CATEGORIES,
  actvt: ACTVT_TEXT,
  objects,
  tables,
  views,
  cdsViews,
  tableTypes,
  classes,
  interfaces,
  programs,
  functionGroups,
  sqlUsage,
  typeUsage,
  authChecks,
  authObjects,
  testData
};

// re-create the output from scratch, so objects removed from src disappear from the model
await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });
const require = createRequire(import.meta.url);
await copyFile(
  path.join(path.dirname(require.resolve("mermaid/package.json")), "dist", "mermaid.min.js"),
  path.join(outputDir, "mermaid.min.js"));
await writeFile(path.join(outputDir, "model.json"), JSON.stringify(model, null, 2) + "\n", "utf8");
await writeFile(path.join(outputDir, "index.html"), page(model), "utf8");
await writeFile(path.join(outputDir, "objects.md"), markdown(model, outputDir), "utf8");
if (markdownFile) {
  await mkdir(path.dirname(path.resolve(markdownFile)), { recursive: true });
  // links are relative to the file, so they work where it is; the date line is left out, so that
  // the file only changes in git when the code does
  await writeFile(markdownFile, markdown(model, path.dirname(markdownFile), false), "utf8");
}

const testClassCount = classes.filter((c) => c.forTesting && c.methods.some((m) => m.forTesting)).length;
console.log(`ABAP model: ${objects.length} object(s), ${tables.length} table(s)/structure(s), ${views.length} view(s), ` +
  `${cdsViews.length} CDS view(s), ${tableTypes.length} table type(s), ${classes.length} class(es) ` +
  `(${testClassCount} test class(es)), ${interfaces.length} interface(s), ${programs.length} program(s), ` +
  `${functionGroups.length} function group(s), ${testData.length} test data set(s), ` +
  `${authChecks.length} authorization check(s) from ${sourceDir}/` +
  (ddicDirs.length ? ` (DDIC lookup: ${ddicDirs.join(", ")})` : "") + ` -> ${outputDir}/index.html` +
  (markdownFile ? `, ${toPosix(markdownFile)}` : ""));


// ---------------------------------------------------------------------------------------------
// DDIC
// ---------------------------------------------------------------------------------------------

function collectTables() {
  const result = [];
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "TABL" || !isModeled(obj)) continue;
    const xml = obj.getXML() || "";
    const head = tag(block(xml, "DD02V"), "DDTEXT");
    const tabclass = tag(block(xml, "DD02V"), "TABCLASS");
    const fields = blocks(xml, "DD03P").map((field) => {
      const fieldname = tag(field, "FIELDNAME");
      if (fieldname.startsWith(".")) {
        // .INCLUDE / .INCLU-<suffix> / .APPEND: all fields of the named structure are part of the table
        const include = tag(field, "PRECFIELD");
        const incXml = xmlOf("TABL", include);
        return {
          name: fieldname, include, key: tag(field, "KEYFLAG") === "X", notNull: false, rollname: "",
          datatype: "STRU", leng: 0, decimals: 0, values: [],
          text: tag(field, "DDTEXT") || (incXml ? tag(block(incXml, "DD02V"), "DDTEXT") : ""),
          source: !incXml ? "unknown" : origin.get(`TABL ${include.toUpperCase()}`) === "src" ? "Project" : "SAP standard (stub)"
        };
      }
      const rollname = tag(field, "ROLLNAME");
      const resolved = rollname ? resolveDtel(rollname)
        : {
          datatype: tag(field, "DATATYPE"), leng: num(tag(field, "LENG")),
          decimals: num(tag(field, "DECIMALS")), text: tag(field, "DDTEXT"), source: "direct"
        };
      return {
        name: tag(field, "FIELDNAME"),
        key: tag(field, "KEYFLAG") === "X",
        notNull: tag(field, "NOTNULL") === "X",
        rollname,
        ...resolved
      };
    });
    result.push({
      name: obj.getName(),
      description: head,
      tabclass,
      deliveryClass: tag(block(xml, "DD02V"), "CONTFLAG"),
      file: primaryFile(obj),
      fields
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function collectViews() {
  // classic DDIC views (VIEW): base tables, join conditions, fields with their base field
  const result = [];
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "VIEW" || !isModeled(obj)) continue;
    const xml = obj.getXML() || "";
    const head = block(xml, "DD25V");
    const baseTables = [...new Set(blocks(xml, "DD26V").map((b) => tag(b, "TABNAME").toUpperCase()).filter(Boolean))];
    const fields = blocks(xml, "DD27P").map((f) => {
      const tabname = tag(f, "TABNAME").toUpperCase();
      const fieldname = tag(f, "FIELDNAME").toUpperCase();
      const base = tables.find((t) => t.name === tabname)?.fields.find((x) => x.name.toUpperCase() === fieldname);
      const rollname = tag(f, "ROLLNAME") || base?.rollname || "";
      const resolved = base ? { ...base } : rollname ? resolveDtel(rollname)
        : { datatype: "?", leng: 0, decimals: 0, text: "unknown", values: [], source: "unknown" };
      return {
        ...resolved, name: tag(f, "VIEWFIELD"), key: tag(f, "KEYFLAG") === "X",
        notNull: false, rollname, origin: tabname + "-" + fieldname
      };
    });
    result.push({
      name: obj.getName(),
      description: tag(head, "DDTEXT"),
      viewClass: tag(head, "VIEWCLASS"),
      file: primaryFile(obj),
      baseTables,
      joins: blocks(xml, "DD28J").map((j) => ({
        left: tag(j, "LTAB") + "-" + tag(j, "LFIELD"), operator: tag(j, "OPERATOR") || "EQ",
        right: tag(j, "RTAB") + "-" + tag(j, "RFIELD")
      })),
      fields
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function collectCdsViews() {
  const result = [];
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "DDLS" || !isModeled(obj)) continue;
    const data = safe(() => obj.getParsedData(), undefined);
    const source = obj.findSourceFile?.();
    const components = new Map();
    for (const c of safe(() => obj.parseType(reg).getComponents(), [])) components.set(c.name.toUpperCase(), c.type);
    const fields = (data?.fields || []).map((f) => {
      const type = components.get(f.name.toUpperCase());
      const ddic = safe(() => type?.getDDICName(), undefined);
      const fromDtel = ddic && (xmlOf("DTEL", ddic) || STANDARD_DTEL[ddic.toUpperCase()]) ? resolveDtel(ddic) : undefined;
      const abapType = type ? typeText(type) : "";
      // abaplint does not follow paths through associations (_Airline.Name): it types them as void
      const viaAssociation = /^DDLS:/i.test(abapType);
      return {
        name: f.name,
        key: f.key === true,
        origin: f.nameInSource ? (f.prefix ? f.prefix + "." : "") + f.nameInSource : "",
        rollname: fromDtel ? ddic.toUpperCase() : "",
        ...(fromDtel || {
          datatype: "", leng: 0, decimals: 0, values: [], text: "",
          source: viaAssociation ? "via association" : type ? "derived" : "unknown",
          abapType: viaAssociation ? "" : abapType
        }),
        annotations: f.annotations
      };
    });
    result.push({
      name: (data?.definitionName || obj.getName()).toUpperCase(),
      displayName: data?.definitionName || obj.getName(),
      description: data?.description || safe(() => obj.getDescription(), "") || "",
      sqlViewName: (data?.sqlViewName || "").toUpperCase(),
      sourceType: data?.sourceType || "",
      sourceTypeText: CDS_SOURCE_TYPE[data?.sourceType] || "",
      extension: safe(() => obj.isExtension(), false),
      parserError: safe(() => obj.hasParserError(), false) === true,
      file: source?.getFilename() || "",
      parameters: (data?.parameters || []).map((p) => ({ name: p.name, type: p.type })),
      sources: (data?.sources || []).map((s) => ({ name: s.name.toUpperCase(), as: s.as || "" })),
      associations: (data?.associations || []).map((a) => ({ name: a.name.toUpperCase(), as: a.as || "" })),
      fields
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function collectTableTypes() {
  const result = [];
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "TTYP" || !isModeled(obj)) continue;
    const dd40 = block(obj.getXML() || "", "DD40V");
    const rowKind = tag(dd40, "ROWKIND");
    const keyKind = tag(dd40, "KEYKIND");
    const keyDef = tag(dd40, "KEYDEF");
    result.push({
      name: obj.getName(),
      description: tag(dd40, "DDTEXT"),
      file: primaryFile(obj),
      rowType: tag(dd40, "ROWTYPE").toUpperCase(),
      rowKind,
      rowKindText: TTYP_ROWKIND[rowKind] ?? rowKind,
      builtIn: rowKind ? "" : (tag(dd40, "DATATYPE") + " " + num(tag(dd40, "LENG")) +
        (num(tag(dd40, "DECIMALS")) ? "," + num(tag(dd40, "DECIMALS")) : "")).trim(),
      access: TTYP_ACCESS[tag(dd40, "ACCESSMODE")] || tag(dd40, "ACCESSMODE"),
      key: (keyKind === "U" ? "UNIQUE " : keyKind === "N" ? "NON-UNIQUE " : "") +
        (keyDef === "D" ? "DEFAULT KEY" : keyDef === "T" ? "KEY TABLE_LINE" : keyDef === "K" ? "KEY " +
          blocks(obj.getXML() || "", "DD42V").map((k) => tag(k, "KEYFIELD")).join(" ") : keyDef)
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function resolveDtel(rollname) {
  const xml = xmlOf("DTEL", rollname);
  if (!xml) {
    const std = STANDARD_DTEL[rollname.toUpperCase()];
    return std ? { ...std, domain: "", values: [], source: "SAP standard" }
      : { datatype: "?", leng: 0, decimals: 0, text: "unknown", domain: "", values: [], source: "unknown" };
  }
  const dd04 = block(xml, "DD04V");
  const domain = tag(dd04, "DOMNAME");
  const isStub = origin.get(`DTEL ${rollname.toUpperCase()}`) === "ddic";
  const base = {
    domain,
    text: tag(dd04, "DDTEXT").replace(/\s*\(Stub.*\)$/, ""),
    heading: tag(dd04, "REPTEXT"),
    labelMedium: tag(dd04, "SCRTEXT_M"),
    source: isStub ? "SAP standard (stub)" : "Project"
  };
  if (!domain) {
    return {
      ...base, datatype: tag(dd04, "DATATYPE"), leng: num(tag(dd04, "LENG")),
      decimals: num(tag(dd04, "DECIMALS")), values: []
    };
  }
  return { ...base, ...resolveDoma(domain) };
}

function resolveDoma(domname) {
  const xml = xmlOf("DOMA", domname);
  if (!xml) {
    const std = STANDARD_DTEL[domname.toUpperCase()];
    return std ? { datatype: std.datatype, leng: std.leng, decimals: std.decimals, values: [], domainText: std.text }
      : { datatype: "?", leng: 0, decimals: 0, values: [] };
  }
  const dd01 = block(xml, "DD01V");
  return {
    datatype: tag(dd01, "DATATYPE"),
    leng: num(tag(dd01, "LENG")),
    decimals: num(tag(dd01, "DECIMALS")),
    lowercase: tag(dd01, "LOWERCASE") === "X",
    domainText: tag(dd01, "DDTEXT").replace(/\s*\(Stub.*\)$/, ""),
    values: blocks(xml, "DD07V").map((v) => ({
      low: tag(v, "DOMVALUE_L"),
      high: tag(v, "DOMVALUE_H"),
      text: tag(v, "DDTEXT")
    }))
  };
}


// ---------------------------------------------------------------------------------------------
// classes and interfaces
// ---------------------------------------------------------------------------------------------

function collectOOModel() {
  const classMap = new Map();
  const intfMap = new Map();

  for (const obj of reg.getObjects()) {
    if (!(obj instanceof abaplint.ABAPObject) || !["CLAS", "INTF", "PROG", "FUGR"].includes(obj.getType())) continue;
    if (!isModeled(obj)) continue;

    const infos = new Map();
    for (const file of obj.getABAPFiles()) {
      for (const c of file.getInfo().listClassDefinitions()) infos.set(c.name.toUpperCase(), { info: c, file });
      for (const i of file.getInfo().listInterfaceDefinitions()) infos.set(i.name.toUpperCase(), { info: i, file });
    }

    const result = syntaxOf(obj);
    if (!result) continue;
    const walk = (node) => {
      const data = node.getData();
      for (const def of Object.values(data.cdefs)) addDefinition(def, "class", obj, infos, classMap);
      for (const def of Object.values(data.idefs)) addDefinition(def, "interface", obj, infos, intfMap);
      for (const child of node.getChildren()) walk(child);
    };
    walk(result.spaghetti.getTop());
  }

  return {
    classes: [...classMap.values()].sort(byOwnerThenName),
    interfaces: [...intfMap.values()].sort(byOwnerThenName)
  };
}

// ---------------------------------------------------------------------------------------------
// programs and function groups
// ---------------------------------------------------------------------------------------------

function collectProcedural() {
  const programs = [];
  const functionGroups = [];
  for (const obj of reg.getObjects()) {
    if (!isModeled(obj) || !["PROG", "FUGR"].includes(obj.getType())) continue;
    const files = obj.getABAPFiles();
    const forms = collectForms(obj);
    const includes = [...new Set(files.flatMap((f) => f.getStatements()
      .filter((s) => s.get() instanceof abaplint.Statements.Include)
      .map((s) => (s.findFirstExpression(abaplint.Expressions.IncludeName)?.concatTokens() ?? "").toUpperCase())
      .filter(Boolean)))];
    const base = {
      name: obj.getName(),
      description: safe(() => obj.getDescription(), "") || "",
      file: (safe(() => obj.getMainABAPFile(), undefined) ?? files[0])?.getFilename() || "",
      forms,
      includes
    };
    if (obj.getType() === "PROG") {
      programs.push({
        ...base,
        kind: safe(() => obj.isInclude(), false) ? "include" : safe(() => obj.isModulePool(), false) ? "modulepool" : "report"
      });
      continue;
    }
    const modules = safe(() => obj.getModules(), []).map((m) => ({
      name: m.getName(),
      description: safe(() => m.getDescription(), "") || "",
      type: String(safe(() => m.getModuleType(), "") || "regular"),
      file: safe(() => obj.getModuleFile(m)?.getFilename(), "") || "",
      params: safe(() => m.getParameters(), []).map((p) => ({
        name: p.name, direction: String(p.direction), type: p.type || "", optional: p.optional === true
      })),
      exceptions: [...safe(() => m.getExceptions(), [])],
      classBasedExceptions: safe(() => m.isClassBasedExceptions(), false) === true
    }));
    functionGroups.push({ ...base, modules });
  }
  const byName = (a, b) => a.name.localeCompare(b.name);
  return { programs: programs.sort(byName), functionGroups: functionGroups.sort(byName) };
}

function collectForms(obj) {
  // FORM routines with their USING/CHANGING/TABLES parameters, from the syntax scope
  const result = syntaxOf(obj);
  const forms = new Map();
  const walk = (node) => {
    for (const f of node.getData().forms || []) {
      const key = f.getName().toUpperCase();
      if (forms.has(key)) continue;
      const params = (list, direction) => safe(list, []).map((p) => ({
        name: p.getName(), direction, type: typeText(p.getType()), optional: false
      }));
      forms.set(key, {
        name: f.getName(),
        file: f.getFilename?.() ?? "",
        line: safe(() => f.getStart().getRow(), 1),
        params: [
          ...params(() => f.getTablesParameters(), "tables"),
          ...params(() => f.getUsingParameters(), "using"),
          ...params(() => f.getChangingParameters(), "changing")
        ]
      });
    }
    for (const child of node.getChildren()) walk(child);
  };
  if (result) walk(result.spaghetti.getTop());
  return [...forms.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function addDefinition(def, kind, obj, infos, target) {
  const key = def.getName().toUpperCase();
  const entry = infos.get(key);
  // global definitions show up in other objects' scopes too; keep the one from the owning object
  if (!entry) return;
  const info = entry.info;
  const isGlobal = info.isGlobal === true;
  const id = isGlobal ? key : `${obj.getName()}::${key}`;
  if (target.has(id)) return;

  // classes return a collection, interfaces a plain array
  const methodDefs = safe(() => def.getMethodDefinitions(), []);
  const methods = Array.from(Array.isArray(methodDefs) ? methodDefs : safe(() => methodDefs.getAll(), []))
    .map((m) => describeMethod(m, info, entry.file.getFilename()));
  const attributes = [];
  for (const a of Array.from(safe(() => def.getAttributes().getAll(), []))) {
    attributes.push({
      name: a.getName(), visibility: VISIBILITY[a.getVisibility()] ?? "public",
      static: false, constant: false, readOnly: a.isReadOnly?.() ?? false, type: typeText(a.getType())
    });
  }
  for (const a of Array.from(safe(() => def.getAttributes().getStatic(), []))) {
    const existing = attributes.find((x) => x.name === a.getName());
    if (existing) existing.static = true;
    else attributes.push({
      name: a.getName(), visibility: VISIBILITY[a.getVisibility()] ?? "public",
      static: true, constant: false, readOnly: false, type: typeText(a.getType())
    });
  }
  for (const c of Array.from(safe(() => def.getAttributes().getConstants(), []))) {
    const existing = attributes.find((x) => x.name === c.getName());
    if (existing) { existing.constant = true; existing.static = true; continue; }
    attributes.push({
      name: c.getName(), visibility: VISIBILITY[c.getVisibility()] ?? "public",
      static: true, constant: true, readOnly: true, type: typeText(c.getType())
    });
  }
  // getAll() includes static attributes and constants: take the flags from the specific lists
  const staticNames = new Set(Array.from(safe(() => def.getAttributes().getStatic(), [])).map((a) => a.getName()));
  const constNames = new Set(Array.from(safe(() => def.getAttributes().getConstants(), [])).map((a) => a.getName()));
  for (const a of attributes) {
    if (staticNames.has(a.name)) a.static = true;
    if (constNames.has(a.name)) { a.constant = true; a.static = true; }
  }

  const types = Array.from(safe(() => def.getTypeDefinitions().getAll(), [])).map((t) => ({
    name: t.type.getName(),
    visibility: VISIBILITY[t.visibility] ?? "public",
    type: typeText(t.type.getType(), t.type.getName())
  }));

  target.set(id, {
    id,
    name: def.getName(),
    kind,
    owner: obj.getName(),
    ownerType: obj.getType(),
    file: entry.file.getFilename(),
    line: safe(() => info.identifier.getStart().getRow(), 1),
    global: isGlobal,
    local: !isGlobal,
    forTesting: info.isForTesting === true,
    abstract: info.isAbstract === true,
    final: info.isFinal === true,
    superClass: info.superClassName ? info.superClassName.toUpperCase() : "",
    interfaces: (info.interfaces || []).map((i) => i.name.toUpperCase()),
    aliases: (info.aliases || []).map((a) => ({ name: a.name, component: a.component })),
    riskLevel: info.riskLevel ?? "",
    duration: info.duration ?? "",
    behaviorDefinition: (info.behaviorDefinitionName || "").toUpperCase(),
    description: abapDoc(entry.file, def.getName()).filter((l) => !/^@/.test(l)).join(" ").replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim(),
    // "! @testing ZCL_X / BDEF:/DMO/I_TRAVEL_M / CDS:...: what a test class tests
    testing: abapDoc(entry.file, def.getName()).flatMap((l) => [...l.matchAll(/@testing\s+(\S+)/gi)].map((m) => m[1])),
    attributes,
    types,
    methods
  });
}

function describeMethod(m, info, fileName) {
  const p = m.getParameters();
  const names = (list) => new Set(list.map((x) => x.getName()));
  const imp = names(p.getImporting());
  const exp = names(p.getExporting());
  const chg = names(p.getChanging());
  const ret = p.getReturning();
  const optional = new Set(safe(() => p.getOptional(), []).map((x) => x.toUpperCase()));
  const params = [];
  for (const x of p.getAll()) {
    const direction = imp.has(x.getName()) ? "importing"
      : exp.has(x.getName()) ? "exporting"
        : chg.has(x.getName()) ? "changing"
          : ret && ret.getName() === x.getName() ? "returning" : "importing";
    params.push({
      name: x.getName(), direction, type: typeText(x.getType()),
      optional: optional.has(x.getName().toUpperCase())
    });
  }
  const order = { importing: 0, exporting: 1, changing: 2, returning: 3 };
  params.sort((a, b) => order[a.direction] - order[b.direction]);

  const infoMethod = (info.methods || []).find((x) => x.name.toUpperCase() === m.getName().toUpperCase());
  return {
    name: m.getName(),
    visibility: VISIBILITY[m.getVisibility()] ?? "public",
    static: m.isStatic(),
    abstract: m.isAbstract?.() ?? false,
    forTesting: infoMethod?.isForTesting === true,
    redefinition: infoMethod?.isRedefinition === true,
    // definition; replaced by the METHOD implementation in indexCode()
    file: fileName,
    line: safe(() => infoMethod.identifier.getStart().getRow(), 1),
    params,
    raising: safe(() => m.getRaising(), []).map((r) => String(r).toUpperCase())
  };
}

function typeText(type, selfName) {
  if (!type) return "";
  const ddic = safe(() => type.getDDICName(), undefined);
  if (ddic) return ddic;
  const q = safe(() => type.getQualifiedName(), undefined);
  // a TYPES definition is qualified with its own name: describe its structure instead
  if (q && !(selfName && q.toLowerCase().endsWith(selfName.toLowerCase()))) return q;
  const kind = type.constructor?.name;
  if (kind === "StructureType") {
    return "STRUCTURE (" + type.getComponents().map((c) => c.name).join(", ") + ")";
  }
  if (kind === "TableType") return "TABLE OF " + typeText(type.getRowType());
  if (kind === "VoidType") return safe(() => type.getVoided(), "") || "void";
  const abap = safe(() => type.toABAP(), "");
  if (abap) return abap;
  return safe(() => type.toText(0), "").replace(/```/g, "").replace(/<[^>]+>/g, "").split("\n")[0];
}

function abapDoc(file, name) {
  // ABAP Doc lines ("!) directly above "CLASS name DEFINITION" / "INTERFACE name"
  const lines = file.getRaw().split(/\r?\n/);
  const re = new RegExp(`^\\s*(CLASS|INTERFACE)\\s+${name.replace(/[/]/g, "\\/")}\\b(?!.*DEFERRED)(?!.*LOAD)`, "i");
  const idx = lines.findIndex((l) => re.test(l) && !/IMPLEMENTATION/i.test(l));
  if (idx < 0) return [];
  const doc = [];
  for (let i = idx - 1; i >= 0 && /^\s*"!/.test(lines[i]); i--) doc.unshift(lines[i].replace(/^\s*"!\s?/, ""));
  return doc.map((l) => l.trim());
}


// ---------------------------------------------------------------------------------------------
// usage: Open SQL and types
// ---------------------------------------------------------------------------------------------

function indexCode() {
  // every statement of the modeled ABAP code (comments excluded) with the class or interface, method,
  // FORM, function module or MODULE it belongs to. Shared by the SQL, authorization, test data and
  // concept collectors. Also sets the line of method implementations and function modules.
  const S = abaplint.Statements;
  const units = [[S.Form, "form"], [S.FunctionModule, "function"], [S.Module, "module"]];
  const unitEnds = [S.EndForm, S.EndFunction, S.EndModule];
  const items = [];
  for (const obj of reg.getObjects()) {
    if (!(obj instanceof abaplint.ABAPObject) || !isModeled(obj)) continue;
    const isTestFile = (f) => /\.testclasses\.abap$/i.test(f.getFilename());
    for (const file of obj.getABAPFiles()) {
      let className = "", classId = "", method = "", unit = "", unitName = "";
      for (const st of file.getStatements()) {
        const g = st.get();
        if (g instanceof abaplint.Comment || g instanceof abaplint.Empty) continue;
        if (g instanceof S.ClassDefinition || g instanceof S.ClassImplementation) {
          className = (st.findFirstExpression(abaplint.Expressions.ClassName)?.concatTokens() ?? "").toUpperCase();
          classId = classIdFor(obj, className);
        } else if (g instanceof S.Interface) {
          className = (st.findFirstExpression(abaplint.Expressions.InterfaceName)?.concatTokens() ?? "").toUpperCase();
          classId = classIdFor(obj, className);
        } else if (g instanceof S.MethodImplementation) {
          method = st.findFirstExpression(abaplint.Expressions.MethodName)?.concatTokens() ?? "";
          const m = ooById.get(classId)?.methods.find((x) => x.name.toUpperCase() === method.toUpperCase());
          if (m) { m.file = file.getFilename(); m.line = st.getStart().getRow(); }
        } else {
          const u = units.find(([cls]) => g instanceof cls);
          if (u) {
            unit = u[1];
            unitName = st.getTokens()[1]?.getStr() ?? "";
            if (unit === "function") {
              const fm = functionGroups.find((f) => f.name === obj.getName())?.modules
                .find((m) => m.name.toUpperCase() === unitName.toUpperCase());
              if (fm) { fm.file = file.getFilename(); fm.line = st.getStart().getRow(); }
            }
          }
        }
        items.push({
          obj, file, st, code: st.concatTokens().replace(/\s*\.$/, ""), line: st.getStart().getRow(),
          className, classId, method, unit, unitName,
          // test include, test class, or helper class inside a global FOR TESTING class
          test: isTestFile(file) || ooById.get(classId)?.forTesting === true || ooById.get(obj.getName())?.forTesting === true
        });
        if (g instanceof S.EndClass || g instanceof S.EndInterface) { className = ""; classId = ""; }
        else if (g instanceof S.EndMethod) method = "";
        else if (unitEnds.some((cls) => g instanceof cls)) { unit = ""; unitName = ""; }
      }
    }
  }
  return items;
}

function classIdFor(obj, name) {
  // id of a class or interface of the model: the object's own local one first, then the global one
  if (!name) return "";
  const local = `${obj.getName()}::${name}`;
  return ooById.has(local) ? local : ooById.has(name) ? name : "";
}

function findOO(name, owner) {
  const n = String(name || "").toUpperCase().replace(/^REF TO /, "");
  return ooById.get(`${String(owner).toUpperCase()}::${n}`) || ooById.get(n);
}

// where a statement sits: the fields shared by SQL usage, authorization checks and test data
function place(it) {
  const inClass = it.className !== "";
  return {
    owner: it.obj.getName(), ownerType: it.obj.getType(),
    className: inClass ? it.className : "", classId: it.classId,
    method: (inClass ? it.method : it.unitName).toLowerCase(),
    unit: inClass ? "method" : it.unit,
    file: it.file.getFilename(), line: it.line, test: it.test
  };
}

function collectSqlUsage() {
  // names usable in Open SQL: tables, DDIC views, CDS entities and their SQL view names
  const sqlTargets = new Map();
  for (const t of tables) if (t.tabclass !== "INTTAB" && t.tabclass !== "APPEND") sqlTargets.set(t.name, t.name);
  for (const v of views) sqlTargets.set(v.name, v.name);
  for (const c of cdsViews) {
    sqlTargets.set(c.name, c.name);
    if (c.sqlViewName) sqlTargets.set(c.sqlViewName, c.name);
  }
  const S = abaplint.Statements;
  const kinds = [
    [S.Select, "SELECT"], [S.SelectLoop, "SELECT"], [S.InsertDatabase, "INSERT"],
    [S.UpdateDatabase, "UPDATE"], [S.ModifyDatabase, "MODIFY"], [S.DeleteDatabase, "DELETE"]
  ];
  const usage = [];
  for (const it of code) {
    const kind = kinds.find(([cls]) => it.st.get() instanceof cls);
    if (!kind) continue;
    for (const t of it.st.findAllExpressions(abaplint.Expressions.DatabaseTable)) {
      const table = sqlTargets.get(t.concatTokens().toUpperCase());
      if (table) usage.push({ table, operation: kind[1], ...place(it) });
    }
  }
  return usage;
}

// ---------------------------------------------------------------------------------------------
// authorizations
// ---------------------------------------------------------------------------------------------

function collectAuthorityChecks() {
  // AUTHORITY-CHECK OBJECT 'X' [FOR USER u] ID 'F' FIELD v | DUMMY ...
  const result = [];
  for (const it of code) {
    if (!(it.st.get() instanceof abaplint.Statements.AuthorityCheck)) continue;
    const parts = it.st.getChildren().map((c) => c.concatTokens());
    const up = parts.map((p) => p.toUpperCase());
    let object = "", user = "";
    const fields = [];
    for (let i = 0; i < parts.length; i++) {
      if (up[i] === "OBJECT") object = parts[++i] ?? "";
      else if (up[i] === "FOR" && up[i + 1] === "USER") { user = parts[i + 2] ?? ""; i += 2; }
      else if (up[i] === "ID") {
        const id = unquote(parts[++i] ?? "");
        if (up[i + 1] === "DUMMY") { fields.push({ id, value: "", literal: false, dummy: true }); i += 1; }
        else if (up[i + 1] === "FIELD") {
          const v = parts[i + 2] ?? "";
          fields.push({ id, value: unquote(v), literal: isLiteral(v), dummy: false });
          i += 2;
        }
      }
    }
    result.push({
      object: isLiteral(object) ? unquote(object).toUpperCase() : object, dynamic: !isLiteral(object),
      user, fields, kind: "AUTHORITY-CHECK", ...place(it)
    });
  }
  // CDS access control: ( e1, e2 ) = ASPECT pfcg_auth( object, field1, field2 [, actvt = '03'] );
  // positional fields pair with the elements on the left, named arguments are fixed values
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "DCLS" || !isModeled(obj)) continue;
    const file = obj.getFiles().find((f) => /\.asdcls$/i.test(f.getFilename()));
    if (!file) continue;
    const raw = file.getRaw();
    const role = raw.match(/define\s+role\s+([\w/]+)/i)?.[1] ?? obj.getName();
    const entities = [...raw.matchAll(/grant\s+select\s+on\s+([\w/]+)/gi)].map((m) => m[1].toUpperCase());
    for (const m of raw.matchAll(/aspect\s+pfcg_auth\s*\(([^)]*)\)/gi)) {
      const args = m[1].split(",").map((x) => x.trim()).filter(Boolean);
      const object = unquote(args.shift() ?? "").toUpperCase();
      const elements = (raw.slice(Math.max(0, m.index - 400), m.index).match(/\(([^()]*)\)\s*=\s*$/)?.[1] ?? "")
        .split(",").map((x) => x.trim()).filter(Boolean);
      const fields = [];
      for (const a of args) {
        const named = a.match(/^([\w/]+)\s*=\s*(.*)$/);
        if (named) fields.push({ id: named[1].toUpperCase(), value: unquote(named[2]), literal: isLiteral(named[2]), dummy: false });
        else fields.push({ id: unquote(a).toUpperCase(), value: elements[fields.filter((f) => f.element).length] ?? "", literal: false, dummy: false, element: true });
      }
      result.push({
        object, dynamic: false, user: "", fields, kind: "CDS access control",
        owner: role.toUpperCase(), ownerType: "DCLS", className: "", classId: "", method: entities.join(", "),
        unit: "dcls", file: file.getFilename(), line: raw.slice(0, m.index).split("\n").length, test: false
      });
    }
  }
  return result;
}

function collectAuthObjects() {
  // authorization objects (SUSO) of src and the DDIC folders: fields and allowed activities
  const result = [];
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "SUSO") continue;
    const xml = obj.getXML() || "";
    const tobj = block(xml, "TOBJ");
    result.push({
      name: obj.getName().toUpperCase(),
      text: tag(block(xml, "TOBJT"), "TTEXT"),
      fields: ["FIEL1", "FIEL2", "FIEL3", "FIEL4", "FIEL5", "FIEL6", "FIEL7", "FIEL8", "FIEL9", "FIEL0"].map((t) => tag(tobj, t)).filter(Boolean),
      activities: [...new Set([...xml.matchAll(/<ACTVT>([^<]*)<\/ACTVT>/g)].map((m) => m[1]))],
      project: isModeled(obj),
      file: primaryFile(obj)
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------------------------
// tests: test data, doubles, class under test, concepts
// ---------------------------------------------------------------------------------------------

function collectTestData() {
  // data a test inserts into a test double (insert_test_data), returns from a TDF double
  // (configure_call( )->returning( )) or, in test code, writes with Open SQL
  const S = abaplint.Statements;
  const result = [];
  code.forEach((it, index) => {
    if (!it.test) return;
    let receiver = "", arg = "", env = "", table = "";
    const call = it.code.match(/^(.+?)->insert_test_data\(\s*(.*?)\s*\)$/i);
    const tdf = it.code.match(/\bconfigure_call\(\s*(.*?)\s*\)->returning\(\s*(?:value\s*=\s*)?(.*?)\s*\)$/i);
    if (tdf) {
      receiver = tdf[1];
      arg = tdf[2];
      env = "TDF return value";
    } else if (call) {
      receiver = call[1];
      arg = call[2].replace(/^i_data\s*=\s*/i, "");
      if (!/^VALUE\b/i.test(arg)) arg = arg.replace(/\s+[\w-]+\s*=.*$/, ""); // further named parameters
      const rtype = typeText(variableType(it, receiver));
      env = (TEST_ENVIRONMENT.find(([re]) => re.test(rtype)) || TEST_ENVIRONMENT.find(([re]) => re.test(receiver)) || [, "test double"])[1];
    } else if (it.st.get() instanceof S.InsertDatabase || it.st.get() instanceof S.ModifyDatabase) {
      table = it.st.findFirstExpression(abaplint.Expressions.DatabaseTable)?.concatTokens().toUpperCase() ?? "";
      arg = it.code.match(/\b(?:FROM(?: TABLE)?|VALUES)\s+@?(VALUE\b.*|[\w>-]+)/i)?.[1] ?? "";
      env = "Open SQL " + (it.st.get() instanceof S.InsertDatabase ? "INSERT" : "MODIFY");
      if (!arg) return;
    } else return;

    let sources = [];
    let builtElsewhere = false;
    let variable = "";
    if (/^VALUE\b/i.test(arg)) {
      sources = [it];
      const t = arg.match(/^VALUE\s+([\w/]+(?:=>\w+)?)\s*\(/i)?.[1];
      if (t && t !== "#" && !table) table = rowTypeName(t, it);
    } else {
      variable = arg.replace(/^me->/i, "");
      ({ sources, builtElsewhere } = valueSources(index, variable));
      if (!table) table = tableOfVariable(it, variable);
    }
    const { rows, fields, generated } = valueRows(sources);
    result.push({
      env, receiver, variable, table, rows: rows.slice(0, 50), rowCount: rows.length, fields, generated,
      builtElsewhere: builtElsewhere || (!rows.length && !generated),
      valueLine: sources[0]?.line ?? 0, ...place(it)
    });
  });
  return result;
}

function variableType(it, name) {
  const scope = safe(() => syntaxOf(it.obj)?.spaghetti.lookupPosition(it.st.getStart(), it.file.getFilename()), undefined);
  return safe(() => scope?.findVariable(name.replace(/^me->/i, "").split("-")[0])?.getType(), undefined);
}

function rowTypeName(name, it) {
  // a table type of the model stands for its row type; class=>type is looked up in the class
  const n = String(name).toUpperCase();
  const [owner, local] = n.split("=>");
  if (local) {
    const c = findOO(owner, it?.obj.getName() ?? "");
    const t = c?.types.find((x) => x.name.toUpperCase() === local)?.type ?? "";
    const row = String(t).toUpperCase().replace(/^TABLE OF /, "");
    return /^[\w/]+$/.test(row) ? rowTypeName(row) : n;
  }
  return tableTypes.find((t) => t.name === n)?.rowType || n;
}

function tableOfVariable(it, variable) {
  // row type of the internal table, from abaplint's scope, else from its DATA declaration
  const type = variableType(it, variable);
  const row = type && type.constructor?.name === "TableType" ? type.getRowType() : type;
  const name = row ? typeText(row) : "";
  if (/^[\w/]+$/.test(name) && !/^(VOID|ANY|DATA)$/i.test(name)) return rowTypeName(name);
  const re = new RegExp("\\b" + escapeRe(variable) + " TYPE (?:(?:STANDARD|SORTED|HASHED) )?(?:TABLE OF )?([\\w/]+)", "i");
  for (const x of code) {
    if (x.classId !== it.classId || x.file !== it.file) continue;
    const m = x.code.match(re);
    if (m) return rowTypeName(m[1]);
  }
  return "";
}

function valueSources(index, variable, depth = 0) {
  // statements that fill the variable before the call: the last "var = VALUE #( ... )" in the same
  // method plus later APPEND/INSERT VALUE ... TO var; else the last such assignment in the class.
  // "var = CORRESPONDING #( other )" and "var = other" are followed to other (twice at most).
  const it = code[index];
  const v = escapeRe(variable);
  const assign = new RegExp("^(?:DATA\\()?(?:me->)?" + v + "\\)? = (.*)$", "i");
  const append = new RegExp("^(?:APPEND|INSERT) (VALUE\\b.*) (?:TO|INTO TABLE|INTO) (?:me->)?" + v + "$", "i");
  const clear = new RegExp("^(?:CLEAR|FREE|REFRESH) (?:me->)?" + v + "$", "i");
  const found = [];
  for (let j = index - 1; j >= 0; j--) {
    const x = code[j];
    if (x.file !== it.file || x.classId !== it.classId || x.method !== it.method) break;
    const a = x.code.match(assign);
    if (a) {
      if (/^VALUE\b/i.test(a[1])) {
        found.unshift(x);
        return { sources: found, builtElsewhere: false };
      }
      const other = a[1].match(/^(?:CORRESPONDING [\w#/]+\( )?([a-z_][\w]*)(?: \))?$/i)?.[1];
      if (other && depth < 2 && other.toUpperCase() !== variable.toUpperCase()) {
        const r = valueSources(j, other, depth + 1);
        return { sources: [...r.sources, ...found], builtElsewhere: r.builtElsewhere && !found.length };
      }
      return { sources: found, builtElsewhere: true };
    }
    if (append.test(x.code)) found.unshift(x);
    else if (clear.test(x.code)) return { sources: found, builtElsewhere: false };
  }
  if (found.length) return { sources: found, builtElsewhere: false };
  // filled in another method, e.g. in setup or class_setup
  for (let j = code.length - 1; j >= 0; j--) {
    const x = code[j];
    if (x.file !== it.file || x.classId !== it.classId) continue;
    const a = x.code.match(assign);
    if (a && /^VALUE\b/i.test(a[1])) return { sources: [x], builtElsewhere: false };
  }
  return { sources: [], builtElsewhere: true };
}

function valueRows(sources) {
  // rows of VALUE #( f = v ( a = 1 b = 2 ) ( ... ) ): top-level assignments are defaults for each row
  const E = abaplint.Expressions;
  const rows = [];
  let generated = false;
  const pairs = (nodes) => {
    const row = {};
    for (const n of nodes) {
      if (n.get() instanceof E.FieldAssignment) {
        const k = n.findDirectExpression(E.FieldSub)?.concatTokens().toLowerCase() ?? "";
        const v = n.findDirectExpression(E.Source)?.concatTokens() ?? "";
        if (k) row[k] = v.length > 80 ? v.slice(0, 77) + "..." : v;
      } else if (n.get() instanceof E.Source) row.table_line = n.concatTokens();
    }
    return row;
  };
  for (const it of sources) {
    const vb = it.st.findFirstExpression(E.ValueBody);
    if (!vb) continue;
    const children = vb.getChildren();
    if (vb.findDirectExpression(E.For)) generated = true;
    const defaults = pairs(children.filter((c) => c.get() instanceof E.FieldAssignment));
    const lines = children.filter((c) => c.get() instanceof E.ValueBodyLine);
    if (!lines.length && Object.keys(defaults).length) rows.push(defaults);
    for (const l of lines) rows.push({ ...defaults, ...pairs(l.getChildren()) });
  }
  const fields = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return { rows, fields, generated };
}

function collectConcepts() {
  // concepts per class and interface, see CONCEPTS
  for (const c of ooById.values()) {
    const statements = code.filter((it) => it.classId === c.id);
    const sql = sqlUsage.filter((u) => u.classId === c.id && !u.test);
    const definition = statements.filter((it) => it.st.get() instanceof abaplint.Statements.ClassDefinition).map((it) => it.code).join(" ");
    const isInterfaceType = (t) => {
      const n = String(t || "").toUpperCase().replace(/^REF TO /, "");
      return findOO(n, c.owner)?.kind === "interface" || /(^|\/)[ZYL]?IF_/.test(n);
    };
    const rap = !!c.behaviorDefinition || /^CL_ABAP_BEHAVIOR_/.test(c.superClass);
    const ownMethods = c.methods.filter((m) => !/^(CLASS_)?CONSTRUCTOR$/i.test(m.name));
    const sqlMethods = new Set(sql.map((u) => u.method));
    const daoName = /(^|[_/])(DAO|REPO|REPOSITORY|DB|PERSISTENCE|PERSISTENCY|DATA_ACCESS)(_|$)/i;
    const returning = (m) => m.params.find((p) => p.direction === "returning");
    const selfType = (t) => String(t || "").toUpperCase().replace(/^REF TO /, "") === c.name.toUpperCase();
    const singleton = /\bCREATE PRIVATE\b/i.test(definition) &&
      (c.attributes.some((a) => a.static && selfType(a.type)) || c.methods.some((m) => m.static && selfType(returning(m)?.type)));
    const facts = {
      sqlCount: sql.length,
      authCount: authChecks.filter((a) => a.classId === c.id && !a.test).length,
      // heuristic: named like one, or most methods read the database
      dao: !c.forTesting && !rap && (daoName.test(c.name) || c.interfaces.some((i) => daoName.test(i)) ||
        (sql.some((u) => u.operation === "SELECT") && !/GENERATOR|(^|_)GEN(_|$)/i.test(c.name) &&
          ownMethods.length > 0 && sqlMethods.size * 2 >= ownMethods.length)),
      singleton,
      factory: !c.forTesting && (/FACTORY/i.test(c.name) || c.methods.some((m) => m.static &&
        /^(CREATE|NEW|GET|BUILD|FACTORY)/i.test(m.name) && returning(m) && !selfType(returning(m).type) &&
        (isInterfaceType(returning(m).type) || !!findOO(returning(m).type, c.owner)))),
      injection: !c.forTesting && !/(^|\/)CX_/i.test(c.superClass) && c.methods.some((m) =>
        /^(CONSTRUCTOR|SET_|INJECT)/i.test(m.name) && m.params.some((p) => p.direction === "importing" && isInterfaceType(p.type)))
    };
    c.concepts = [];
    for (const rule of CONCEPTS) {
      if (rule.when) {
        if (rule.when(c, facts)) c.concepts.push({ id: rule.id });
        continue;
      }
      const hit = statements.find((it) => rule.re.test(it.code));
      if (hit) c.concepts.push({ id: rule.id, file: hit.file.getFilename(), line: hit.line });
    }
  }
}

function collectTestRelations() {
  // which class (or CDS view) each test class tests, and what it replaces with test doubles
  const ddicNames = new Set([...tables, ...views, ...cdsViews].map((t) => t.name));
  for (const c of ooById.values()) {
    c.tests = [];
    c.testedBy = [];
    c.doubles = { sql: [], cds: [], tdf: [], fm: [], bo: [] };
  }
  for (const c of classes) {
    if (!c.forTesting) continue;
    const seen = new Set();
    const add = (kind, name, reason) => {
      const key = kind + " " + name;
      if (seen.has(key)) return;
      seen.add(key);
      c.tests.push({ kind, name, reason });
    };
    const addClass = (other, reason) => { if (other && other.id !== c.id && !other.forTesting) add("class", other.id, reason); };
    const statements = code.filter((it) => it.classId === c.id);
    const literals = (s) => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1].toUpperCase());
    for (const it of statements) {
      const s = it.code;
      if (/\bCL_OSQL_TEST_ENVIRONMENT=>/i.test(s)) c.doubles.sql.push(...literals(s));
      if (/\bCL_CDS_TEST_ENVIRONMENT=>/i.test(s)) {
        const under = [...s.matchAll(/\bi_for_entity\s*=\s*'([^']+)'/gi)].map((m) => m[1].toUpperCase());
        for (const e of under) add(ddicNames.has(e) ? "ddic" : "external", e, "CDS test environment");
        c.doubles.cds.push(...literals(s).filter((l) => !under.includes(l)));
      }
      if (/\bCL_ABAP_TESTDOUBLE=>CREATE\b/i.test(s)) c.doubles.tdf.push(...literals(s));
      if (/\bCL_FUNCTION_TEST_ENVIRONMENT=>/i.test(s)) c.doubles.fm.push(...literals(s));
      if (/\bCL_BOTD_\w+=>|\bSET_BDEF_DEPENDENCIES\b/i.test(s)) c.doubles.bo.push(...literals(s));
    }
    for (const k of Object.keys(c.doubles)) c.doubles[k] = [...new Set(c.doubles[k])];
    if (!c.methods.some((m) => m.forTesting)) continue; // a test double or helper, not a test

    if (c.local && c.ownerType === "CLAS") addClass(ooById.get(c.owner.toUpperCase()), "test class of the class");
    const bdefs = [];
    for (const t of c.testing) {
      const prefix = (t.match(/^(\w+):/)?.[1] ?? "").toUpperCase();
      const name = t.replace(/^\w+:/, "").toUpperCase();
      const oo = findOO(name, c.owner);
      if (oo) { addClass(oo, "@testing"); continue; }
      if (ddicNames.has(name)) add("ddic", name, "@testing" + (prefix ? " " + prefix : ""));
      else add("external", name, "@testing" + (prefix ? " " + prefix : ""));
      if (prefix === "BDEF" || !prefix) bdefs.push(name);
    }
    const cutName = /^(?:[mgl]?o_|f_)?cut$|_cut$|^class_under_test$|^cut_/i;
    for (const a of c.attributes) if (cutName.test(a.name)) addClass(findOO(a.type, c.owner), "class under test (" + a.name.toLowerCase() + ")");
    for (const it of statements) {
      const m = it.code.match(/^(?:DATA\()?([\w]+)\)? = NEW ([\w/]+)\(/i) || it.code.match(/^CREATE OBJECT ([\w]+) TYPE ([\w/]+)/i);
      if (m && cutName.test(m[1])) addClass(findOO(m[2], c.owner), "class under test (" + m[1].toLowerCase() + ")");
    }
    // a global test class that names a behavior definition tests its behavior pools
    if (!c.tests.some((t) => t.kind === "class")) {
      for (const b of bdefs) for (const pool of classes.filter((x) => x.behaviorDefinition === b)) addClass(pool, "behavior pool of @testing BDEF");
    }
  }
  for (const c of classes) {
    for (const t of c.tests) if (t.kind === "class") ooById.get(t.name)?.testedBy.push(c.id);
  }
  // test data with an inferred type (VALUE #( ... )): a SQL/CDS double of exactly one table names it
  for (const d of testData) {
    if (d.table) continue;
    const c = ooById.get(d.classId);
    const list = /SQL/.test(d.env) ? c?.doubles.sql : /CDS/.test(d.env) ? c?.doubles.cds : undefined;
    if (list?.length === 1) d.table = list[0];
  }
}

// ---------------------------------------------------------------------------------------------
// overview of all objects
// ---------------------------------------------------------------------------------------------

function collectObjects() {
  const result = [];
  for (const obj of reg.getObjects()) {
    const type = obj.getType();
    if (!isModeled(obj) || type === "DEVC") continue;
    const name = obj.getName().toUpperCase();
    const file = primaryFile(obj);
    const rel = filePaths.get(file) ?? "";
    const xml = safe(() => obj.getXML(), "") || "";
    const cds = type === "DDLS" ? cdsViews.find((c) => c.file === file || c.name === name) : undefined;
    result.push({
      type,
      typeText: OBJECT_TYPE_TEXT[type] || type,
      name: cds?.name || name,
      displayName: cds?.displayName || obj.getName(),
      description: safe(() => obj.getDescription(), "") || cds?.description ||
        tag(xml, "DESCRIPT") || tag(xml, "DDTEXT") || tag(xml, "TTEXT") || tag(xml, "CTEXT") || tag(xml, "STEXT") || tag(xml, "TEXT") || "",
      folder: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
      file,
      details: objectDetails(type, name, cds)
    });
  }
  const order = Object.keys(OBJECT_TYPE_TEXT);
  const rank = (t) => (order.indexOf(t) + 1) || order.length + 1;
  return result.sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}

function objectDetails(type, name, cds) {
  const n = (count, word) => count + " " + word + (count === 1 ? "" : /s$/.test(word) ? "es" : "s");
  if (type === "CLAS" || type === "INTF") {
    const c = ooById.get(name);
    if (!c) return "";
    const locals = classes.filter((x) => x.local && x.owner.toUpperCase() === name);
    const tests = locals.filter((x) => x.forTesting && x.methods.some((m) => m.forTesting));
    return [
      n(c.methods.length, "method"),
      locals.length - tests.length ? n(locals.length - tests.length, "local class") : "",
      tests.length ? n(tests.length, "test class") : "",
      c.forTesting ? "FOR TESTING" : ""
    ].filter(Boolean).join(" · ");
  }
  if (type === "PROG") {
    const p = programs.find((x) => x.name.toUpperCase() === name);
    return p ? [p.kind, p.forms.length ? n(p.forms.length, "FORM") : ""].filter(Boolean).join(" · ") : "";
  }
  if (type === "FUGR") {
    const f = functionGroups.find((x) => x.name.toUpperCase() === name);
    return f ? n(f.modules.length, "function module") : "";
  }
  if (type === "TABL") {
    const t = tables.find((x) => x.name.toUpperCase() === name);
    return t ? [t.tabclass === "INTTAB" || t.tabclass === "APPEND" ? "structure" : t.tabclass || "TRANSP", n(t.fields.length, "field")].join(" · ") : "";
  }
  if (type === "VIEW") {
    const v = views.find((x) => x.name.toUpperCase() === name);
    return v ? n(v.fields.length, "field") : "";
  }
  if (type === "DDLS" && cds) return [cds.sourceTypeText, n(cds.fields.length, "element")].filter(Boolean).join(" · ");
  if (type === "TTYP") {
    const t = tableTypes.find((x) => x.name.toUpperCase() === name);
    return t ? "of " + (t.rowType || t.builtIn) : "";
  }
  if (type === "SUSO") {
    const a = authObjects.find((x) => x.name === name);
    return a ? a.fields.join(", ") : "";
  }
  return "";
}

function collectTypeUsage() {
  // TYPE/LIKE references to DDIC objects of the model, one combined pattern per file
  const names = [...new Set([...tables, ...views, ...cdsViews, ...tableTypes].map((t) => t.name))];
  if (!names.length) return [];
  const alternatives = names.sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp("\\b(?:TYPE|LIKE)\\s+(?:REF\\s+TO\\s+|(?:STANDARD\\s+|SORTED\\s+|HASHED\\s+)?TABLE\\s+OF\\s+|RANGE\\s+OF\\s+|LINE\\s+OF\\s+)?(" +
    alternatives + ")(?![A-Z0-9_/])", "gi");
  const usage = [];
  for (const obj of reg.getObjects()) {
    if (!(obj instanceof abaplint.ABAPObject) || !isModeled(obj)) continue;
    for (const file of obj.getABAPFiles()) {
      file.getRaw().split(/\r?\n/).forEach((line, i) => {
        if (/^\s*[*"]/.test(line)) return;
        for (const t of new Set([...line.matchAll(re)].map((m) => m[1].toUpperCase()))) {
          usage.push({ table: t, owner: obj.getName(), file: file.getFilename(), line: i + 1, code: line.trim() });
        }
      });
    }
  }
  return usage;
}


// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

function objectName(fileName) {
  // abapGit file names encode "/" as "#" (namespaces) and other special characters as %xx
  const name = fileName.replace(/#/g, "/");
  return safe(() => decodeURIComponent(name), name).toUpperCase();
}

function primaryFile(obj) {
  // the file a link opens: CDS/BDEF source, else the main ABAP file, else the XML
  const files = obj.getFiles().map((f) => f.getFilename());
  return files.find((f) => /\.(asddls|asdcls|asbdef|asddlxs|acds)$/i.test(f)) ??
    files.find((f) => new RegExp("\\." + obj.getType() + "\\.abap$", "i").test(f)) ??
    safe(() => obj.getMainABAPFile()?.getFilename(), undefined) ??
    files.find((f) => /\.abap$/i.test(f)) ?? files[0] ?? "";
}

function isEditorScheme(s) {
  return /^[a-z][a-z0-9+.-]*$/i.test(s) && !/^(javascript|data|vbscript|file|https?)$/i.test(s);
}

function toPosix(p) {
  return String(p).split(path.sep).join("/");
}

function relPath(p) {
  return toPosix(path.relative(process.cwd(), p));
}

function isLiteral(s) {
  return /^'.*'$|^`.*`$/s.test(String(s).trim());
}

function unquote(s) {
  const t = String(s).trim();
  return isLiteral(t) ? t.slice(1, -1) : t;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
}

function isModeled(obj) {
  return origin.get(`${obj.getType()} ${obj.getName().toUpperCase()}`) === "src";
}

function parseArgs(argv) {
  const result = { src: [], out: [], ddic: [], editor: [], md: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(src|out|ddic|editor|md)(?:=(.*))?$/);
    if (!m) {
      console.error(`Unknown argument: ${argv[i]}\nUsage: generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]... [--editor vscode] [--md <file.md>]`);
      process.exit(2);
    }
    result[m[1]].push(m[2] ?? argv[++i]);
  }
  return result;
}

async function transpilerDdicFolders(src) {
  // other input folders of the transpiler, e.g. stubs for SAP standard DDIC objects
  try {
    const cfg = JSON.parse(await readFile("abap_transpile.json", "utf8"));
    const folders = [].concat(cfg.input_folder || []);
    const norm = (p) => path.normalize(p).replace(/[\\/]+$/, "");
    return folders.filter((f) => norm(f) !== norm(src) && existsSync(f));
  } catch {
    return [];
  }
}

async function findFiles(directory) {
  const result = [];
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await findFiles(full));
    else result.push(full);
  }
  return result;
}

function block(xml, name) {
  return xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? "";
}

function blocks(xml, name) {
  return [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
}

function tag(xml, name) {
  const v = xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? "";
  return v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function num(value) {
  return value ? parseInt(value, 10) : 0;
}

function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function byOwnerThenName(a, b) {
  return Number(b.global) - Number(a.global) || a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name);
}


// ---------------------------------------------------------------------------------------------
// markdown overview (objects.md, and the --md file)
// ---------------------------------------------------------------------------------------------

function markdown(m, dir, withDate = true) {
  const cell = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const mono = (s) => s ? "`" + String(s).replace(/`/g, "'").replace(/\|/g, "\\|") + "`" : "";
  // link relative to the output folder; "#" in abapGit names (#dmo#...) must be encoded
  const link = (text, file, line) => {
    const rel = filePaths.get(file);
    if (!rel || fileKind.get(file) !== "src") return cell(text);
    const target = toPosix(path.relative(dir, rel)).split("/").map(encodeURIComponent).join("/");
    return "[" + cell(text).replace(/[[\]]/g, "\\$&") + "](" + target + (line ? "#L" + line : "") + ")";
  };
  const conceptLabel = new Map(CONCEPTS.map((c) => [c.id, c.label]));
  const concepts = (c) => (c.concepts || []).map((x) => conceptLabel.get(x.id)).join(", ");
  const ooName = (id) => { const c = ooById.get(id); return c ? (c.local ? c.owner + " → " + c.name : c.name) : id; };
  const where = (u) => (u.className ? u.className + "->" : u.unit && u.unit !== "method" ? u.unit.toUpperCase() + " " : "") + u.method;
  const table = (head, rows) => rows.length
    ? "| " + head.join(" | ") + " |\n|" + head.map(() => " --- |").join("") + "\n" + rows.map((r) => "| " + r.join(" | ") + " |").join("\n") + "\n"
    : "_none_\n";
  const out = [];
  out.push("# ABAP objects", "");
  if (withDate) {
    out.push(`Generated ${m.generated.slice(0, 16).replace("T", " ")} UTC from \`${m.source}/\` by the abap-model skill. ` +
      "`index.html` in this folder has the class diagram, the database model and the details.", "");
  } else {
    const page = toPosix(path.relative(dir, path.join(outputDir, "index.html")));
    out.push(`Generated from \`${m.source}/\` by the abap-model skill; \`npm run abap:model\` updates this file. ` +
      `The class diagram, the database model and the details are in \`${page}\`, which is created locally and not committed.`, "");
  }

  out.push(`## Objects (${m.objects.length})`, "");
  out.push(table(["Type", "Name", "Description", "Folder", "Details"], m.objects.map((o) => [
    cell(o.typeText), link(o.displayName, o.file), cell(o.description), mono(o.folder) + (m.packages[o.folder] ? " " + cell(m.packages[o.folder]) : ""), cell(o.details)
  ])));

  const production = [...m.interfaces, ...m.classes].filter((c) => !c.forTesting);
  out.push(`## Classes, concepts and tests (${production.length})`, "");
  out.push(table(["Class/interface", "Kind", "Concepts", "Tested by"], production.map((c) => [
    link(ooName(c.id), c.file, c.line),
    c.kind + (c.local ? " (local)" : "") + (c.abstract ? ", abstract" : "") + (c.final ? ", final" : ""),
    cell(concepts(c)),
    cell(c.testedBy.map(ooName).join(", "))
  ])));

  const testClasses = m.classes.filter((c) => c.forTesting && c.methods.some((x) => x.forTesting));
  out.push(`## Test classes (${testClasses.length})`, "");
  out.push(table(["Test class", "Tests", "Test methods", "Risk level / duration", "Concepts", "Test doubles"], testClasses.map((c) => [
    link(ooName(c.id), c.file, c.line),
    cell(c.tests.map((t) => (t.kind === "class" ? ooName(t.name) : t.name) + " (" + t.reason + ")").join(", ")),
    String(c.methods.filter((x) => x.forTesting).length),
    cell([c.riskLevel, c.duration].filter(Boolean).join(" / ")),
    cell(concepts(c)),
    cell(Object.entries(c.doubles).filter(([, v]) => v.length).map(([k, v]) => k.toUpperCase() + ": " + v.join(", ")).join("; "))
  ])));

  out.push(`## Test data (${m.testData.length})`, "");
  out.push(table(["Test class", "Method", "Inserted with", "Table/entity", "Rows", "Fields", "Source"], m.testData.map((d) => [
    cell(ooName(d.classId) || d.className), mono(d.method), cell(d.env), mono(d.table),
    d.generated ? "generated" : d.builtElsewhere ? "built elsewhere" : String(d.rowCount),
    cell(d.fields.join(", ")), link(d.file + ":" + d.line, d.file, d.line)
  ])));

  out.push(`## Authorization checks (${m.authChecks.length})`, "");
  const authText = new Map(m.authObjects.map((a) => [a.name, a.text]));
  out.push(table(["Authorization object", "Description", "Fields", "Kind", "Used in", "Source"], m.authChecks.map((a) => [
    mono(a.object) + (a.dynamic ? " (dynamic)" : ""),
    cell(authText.get(a.object) || ""),
    cell(a.fields.map((f) => f.id + (f.dummy ? " DUMMY" : " = " + f.value + (f.id === "ACTVT" && m.actvt[f.value] ? " (" + m.actvt[f.value] + ")" : ""))).join(", ")),
    cell(a.kind + (a.test ? " (test)" : "")),
    cell(a.ownerType === "DCLS" ? a.owner + " on " + a.method : (a.owner !== a.className ? a.owner + ": " : "") + where(a)),
    link(a.file + ":" + a.line, a.file, a.line)
  ])));

  if (m.authObjects.some((a) => a.project)) {
    out.push("### Authorization objects of the project", "");
    out.push(table(["Authorization object", "Description", "Fields", "Activities"], m.authObjects.filter((a) => a.project).map((a) => [
      link(a.name, a.file), cell(a.text), cell(a.fields.join(", ")),
      cell(a.activities.map((x) => x + (m.actvt[x] ? " " + m.actvt[x] : "")).join(", "))
    ])));
  }
  return out.join("\n");
}


// ---------------------------------------------------------------------------------------------
// page
// ---------------------------------------------------------------------------------------------

function page(data) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ABAP model: objects, database, classes and tests</title>
<style>
  :root {
    --bg: #f7f7f5; --panel: #ffffff; --ink: #1d1d1b; --muted: #6b6b66; --line: #e2e1dc;
    --accent: #2f5d8a; --accent-soft: #e8eef5; --key: #8a5a00; --key-soft: #fbf3e2;
    --test: #6b4f9a; --test-soft: #efe9f7; --local: #2e7d5b; --local-soft: #e5f3ec;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #18191b; --panel: #212226; --ink: #e9e8e4; --muted: #9a9993; --line: #34353a;
      --accent: #8fb6e0; --accent-soft: #24303d; --key: #e7b75c; --key-soft: #352c1b;
      --test: #b9a2e3; --test-soft: #2d2738; --local: #7ccaa3; --local-soft: #1f2f28;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); }
  header { padding: 20px 28px 0; }
  h1 { font-size: 20px; margin: 0 0 4px; font-weight: 600; }
  .sub { color: var(--muted); font-size: 13px; }
  nav { display: flex; gap: 4px; padding: 16px 28px 0; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--bg); z-index: 5; }
  nav button { border: 0; background: none; color: var(--muted); font: inherit; padding: 8px 14px; cursor: pointer; border-bottom: 2px solid transparent; }
  nav button.active { color: var(--ink); border-bottom-color: var(--accent); font-weight: 600; }
  main { padding: 24px 28px 60px; }
  section[hidden] { display: none; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; margin-bottom: 24px; overflow: hidden; }
  .card > .head { padding: 14px 18px; border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; }
  .card > .head h2 { margin: 0; font-size: 16px; font-family: var(--mono); }
  .card > .head .desc { color: var(--muted); }
  .card > .body { padding: 14px 18px; }
  .chip { display: inline-block; font-size: 11px; padding: 1px 8px; border-radius: 99px; background: var(--accent-soft); color: var(--accent); white-space: nowrap; }
  .chip.key { background: var(--key-soft); color: var(--key); }
  .chip.test { background: var(--test-soft); color: var(--test); }
  .chip.local { background: var(--local-soft); color: var(--local); }
  .chip.muted { background: transparent; border: 1px solid var(--line); color: var(--muted); }
  table.grid { width: 100%; border-collapse: collapse; font-size: 13px; }
  table.grid th { text-align: left; font-weight: 600; color: var(--muted); font-size: 12px; padding: 8px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  table.grid td { padding: 7px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  table.grid tr:last-child td { border-bottom: 0; }
  table.grid tr.key td { background: var(--key-soft); }
  td.mono, .mono { font-family: var(--mono); font-size: 12.5px; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .values { margin: 4px 0 0; padding: 0; list-style: none; font-size: 12px; color: var(--muted); }
  .values b { font-family: var(--mono); color: var(--ink); font-weight: 600; margin-right: 4px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px 18px; align-items: center; margin-bottom: 14px; font-size: 13px; }
  .toolbar label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
  .toolbar .spacer { flex: 1; }
  .toolbar button { font: inherit; border: 1px solid var(--line); background: var(--panel); color: var(--ink); border-radius: 6px; padding: 3px 10px; cursor: pointer; }
  #diagram { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; overflow: auto; min-height: 200px; }
  #diagram svg { max-width: none !important; height: auto; transform-origin: 0 0; }
  .legend { color: var(--muted); font-size: 12px; margin-top: 10px; }
  .sig { font-family: var(--mono); font-size: 12.5px; }
  .sig .dir { color: var(--muted); }
  .vis { display: inline-block; width: 14px; font-family: var(--mono); color: var(--muted); }
  details.cls { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; margin-bottom: 10px; }
  details.cls > summary { padding: 10px 16px; cursor: pointer; display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; list-style: none; }
  details.cls > summary::-webkit-details-marker { display: none; }
  details.cls > summary .name { font-family: var(--mono); font-weight: 600; }
  details.cls > summary .desc { color: var(--muted); font-size: 13px; }
  details.cls .inner { padding: 4px 16px 14px; }
  h3 { font-size: 13px; margin: 14px 0 6px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .empty { color: var(--muted); font-style: italic; }
  .op { font-family: var(--mono); font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; }
  .op.SELECT { background: var(--accent-soft); color: var(--accent); }
  .op.INSERT, .op.MODIFY { background: var(--local-soft); color: var(--local); }
  .op.UPDATE { background: var(--key-soft); color: var(--key); }
  .op.DELETE { background: #f9e3e1; color: #a2332a; }
  @media (prefers-color-scheme: dark) { .op.DELETE { background: #3a2422; color: #f0968c; } }
  .err { color: #a2332a; white-space: pre-wrap; font-family: var(--mono); font-size: 12px; }
  h2.group { font-size: 15px; margin: 28px 0 12px; font-weight: 600; }
  h2.group:first-of-type { margin-top: 0; }
  .jump { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 18px; }
  .jump a, a.ref { color: var(--accent); text-decoration: none; }
  .jump a:hover, a.ref:hover { text-decoration: underline; }
  .meta { padding: 10px 18px; border-bottom: 1px solid var(--line); font-size: 13px; display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; }
  .meta dt { color: var(--muted); }
  .meta dd { margin: 0; }
  header { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 24px; }
  header .titles { flex: 1; }
  header label { font-size: 12px; color: var(--muted); display: inline-flex; gap: 6px; align-items: center; }
  select, input[type="search"] { font: inherit; font-size: 13px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); border-radius: 6px; padding: 3px 8px; }
  input[type="search"] { min-width: 260px; }
  #obj-table td:nth-child(3) { min-width: 200px; max-width: 340px; }
  #obj-table td:nth-child(6) { min-width: 160px; }
  a.src { color: var(--accent); text-decoration: none; }
  a.src:hover { text-decoration: underline; }
  a.chip { text-decoration: none; }
  a.chip:hover { filter: brightness(0.95); text-decoration: underline; }
  .card, details.cls, .tdata { scroll-margin-top: 64px; }
  .flash { outline: 2px solid var(--accent); outline-offset: 2px; transition: outline-color 1s; }
  .chip.c-test { background: var(--test-soft); color: var(--test); }
  .chip.c-rap { background: var(--local-soft); color: var(--local); }
  .chip.c-data { background: var(--key-soft); color: var(--key); }
  .chip.c-design { background: var(--accent-soft); color: var(--accent); }
  .chip.c-security, .chip.warn { background: #f9e3e1; color: #a2332a; }
  @media (prefers-color-scheme: dark) { .chip.c-security, .chip.warn { background: #3a2422; color: #f0968c; } }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .tile { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; }
  .tile b { display: block; font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .tile span { color: var(--muted); font-size: 12px; }
  .bar { height: 6px; border-radius: 3px; background: var(--line); margin-top: 6px; overflow: hidden; }
  .bar i { display: block; height: 100%; background: var(--local); }
  .scroll { overflow-x: auto; }
  table.matrix { border-collapse: collapse; font-size: 12.5px; }
  table.matrix th, table.matrix td { border-bottom: 1px solid var(--line); padding: 4px 6px; }
  table.matrix th.cat { text-align: center; font-size: 11px; color: var(--muted); font-weight: 600; border-bottom: 0; }
  table.matrix th.rot { height: 150px; vertical-align: bottom; padding: 0 2px 6px; min-width: 26px; }
  table.matrix th.rot div { writing-mode: vertical-rl; transform: rotate(180deg); white-space: nowrap; font-weight: 500; font-size: 12px; }
  table.matrix td.dot { text-align: center; }
  table.matrix td.name { white-space: nowrap; padding-right: 16px; }
  table.matrix tr.sep td { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; padding-top: 14px; }
  .dot i { display: inline-block; width: 12px; height: 12px; border-radius: 50%; }
  .dot i.c-test { background: var(--test); } .dot i.c-rap { background: var(--local); } .dot i.c-data { background: var(--key); }
  .dot i.c-design { background: var(--accent); } .dot i.c-security { background: #c4473b; }
  .tdata { border-top: 1px solid var(--line); padding: 10px 18px; }
  .tdata .line { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; font-size: 13px; margin-bottom: 6px; }
  table.data { border-collapse: collapse; font-size: 12px; font-family: var(--mono); }
  table.data th { text-align: left; color: var(--muted); font-weight: 600; padding: 3px 8px; border-bottom: 1px solid var(--line); }
  table.data td { padding: 3px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  #diagram g.node, #diagram g.classGroup { cursor: pointer; }
</style>
</head>
<body>
<header>
  <div class="titles">
    <h1>ABAP model</h1>
    <div class="sub" id="summary"></div>
  </div>
  <label>Open source in <select id="editor"></select></label>
</header>
<nav>
  <button data-tab="overview" class="active">Overview</button>
  <button data-tab="db">Database</button>
  <button data-tab="uml">Class diagram</button>
  <button data-tab="tests">Tests</button>
  <button data-tab="classes">Object details</button>
</nav>
<main>
  <section id="tab-overview"></section>
  <section id="tab-db" hidden></section>
  <section id="tab-uml" hidden>
    <div class="toolbar">
      <label><input type="checkbox" id="opt-tables" checked> Tables and views</label>
      <label id="lbl-cds"><input type="checkbox" id="opt-cds"> CDS views</label>
      <label id="lbl-procs"><input type="checkbox" id="opt-procs" checked> Programs and function groups</label>
      <label><input type="checkbox" id="opt-local" checked> Local classes</label>
      <label><input type="checkbox" id="opt-tests"> Test classes</label>
      <label><input type="checkbox" id="opt-private" checked> Private/protected members</label>
      <label><input type="checkbox" id="opt-params" checked> Parameters</label>
      <label><input type="checkbox" id="opt-types"> Types</label>
      <label><input type="checkbox" id="opt-concepts" checked> Concepts</label>
      <span class="spacer"></span>
      <button id="zoom-out" title="Zoom out">−</button>
      <button id="zoom-reset" title="Reset zoom">100 %</button>
      <button id="zoom-in" title="Zoom in">+</button>
    </div>
    <div id="diagram"></div>
    <div class="legend">
      <span class="mono">+</span> public · <span class="mono">#</span> protected · <span class="mono">-</span> private ·
      underlined = static · <span class="mono">..|&gt;</span> implements ·
      <span class="mono">--|&gt;</span> inherits · <span class="mono">*--</span> contains local class ·
      dashed arrows to tables and views = Open SQL · CDS: <span class="mono">..&gt;</span> data source,
      <span class="mono">--&gt;</span> association · test class <span class="mono">..&gt;</span> class or CDS view it tests ·
      the stereotype lists the concepts a class uses · click a box to open its details
    </div>
  </section>
  <section id="tab-tests" hidden></section>
  <section id="tab-classes" hidden></section>
</main>

<script id="model" type="application/json">${json}</script>
<script src="mermaid.min.js"></script>
<script>
const model = JSON.parse(document.getElementById("model").textContent);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]);
const VIS = { public: "+", protected: "#", private: "-" };

const isStructure = (t) => t.tabclass === "INTTAB" || t.tabclass === "APPEND";
const dbTables = model.tables.filter((t) => !isStructure(t));
const structures = model.tables.filter(isStructure);
document.getElementById("summary").textContent = [
  [dbTables.length, "table(s)"], [structures.length, "structure(s)"], [model.views.length, "DDIC view(s)"],
  [model.cdsViews.length, "CDS view(s)"], [model.tableTypes.length, "table type(s)"],
  [model.classes.length, "class(es)"], [model.interfaces.length, "interface(s)"],
  [model.programs.length, "program(s)"], [model.functionGroups.length, "function group(s)"],
  [model.authChecks.length, "authorization check(s)"]
].filter(([n], i) => n || i === 0 || i === 5).map(([n, l]) => n + " " + l).join(" · ") +
  " · generated " + new Date(model.generated).toLocaleString("en-US");

// source links -----------------------------------------------------------------------------
const EDITORS = { vscode: "VS Code", "vscode-insiders": "VS Code Insiders", cursor: "Cursor", windsurf: "Windsurf", none: "(no links)" };
let editor = model.editor || "vscode";
try { editor = localStorage.getItem("abap-model-editor") || editor; } catch (e) { /* file:// without storage */ }
if (!/^[a-z][a-z0-9+.-]*$/i.test(editor) || /^(javascript|data|vbscript|file|https?)$/i.test(editor)) editor = "vscode";
if (!EDITORS[editor]) EDITORS[editor] = editor;
function srcHref(file, line) {
  // <editor>://file/<absolute path>:<line>:<column>; each path segment is encoded, because
  // abapGit file names contain "#" (#dmo#...), which would otherwise start a URL fragment
  const rel = model.paths[file];
  if (!rel || editor === "none") return "";
  let abs = model.root.replace(/\/+$/, "") + "/" + rel;
  if (abs.charAt(0) !== "/") abs = "/" + abs;
  const p = abs.split("/").map((seg) => /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)).join("/");
  return editor + "://file" + p + ":" + (line || 1) + ":1";
}
function srcLink(file, line, label) {
  const text = label || (file + (line ? ":" + line : ""));
  const href = srcHref(file, line);
  return href ? '<a class="src mono" href="' + esc(href) + '" title="Open in ' + esc(EDITORS[editor]) + '">' + esc(text) + '</a>'
    : '<span class="mono">' + esc(text) + '</span>';
}
function openChip(file, line) {
  const href = srcHref(file, line);
  return href ? '<a class="chip muted" href="' + esc(href) + '" title="' + esc(file) + '">Open in ' + esc(EDITORS[editor]) + '</a>' : '';
}
const editorSelect = document.getElementById("editor");
editorSelect.innerHTML = Object.keys(EDITORS).map((k) => '<option value="' + esc(k) + '"' + (k === editor ? ' selected' : '') + '>' + esc(EDITORS[k]) + '</option>').join("");
editorSelect.addEventListener("change", () => {
  editor = editorSelect.value;
  try { localStorage.setItem("abap-model-editor", editor); } catch (e) { /* ignore */ }
  renderAll();
});

// navigation inside the page: switch to the tab of the target, open its <details>, scroll to it
function goTo(target) {
  const section = target.closest("main > section");
  if (section && section.hidden) showTab(section.id.slice(4));
  for (let d = target.closest("details"); d; d = d.parentElement.closest("details")) d.open = true;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1500);
}
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a) return;
  const target = document.getElementById(a.getAttribute("href").slice(1));
  if (!target) return;
  e.preventDefault();
  goTo(target);
});
const ooAnchor = (id) => "oo-" + mid(id);
const procAnchor = (type, name) => "proc-" + type + "-" + mid(name);
const testAnchor = (id) => "test-" + mid(id);
function ooLabel(c) { return c.local ? c.name + " (" + c.owner + ")" : c.name; }
function ooRef(id) {
  const c = ooById.get(id);
  return c ? '<a class="ref mono" href="#' + ooAnchor(c.id) + '" title="' + esc(c.local ? "local in " + c.owner : c.kind) + '">' + esc(ooLabel(c)) + '</a>'
    : '<span class="mono">' + esc(id) + '</span>';
}
const conceptDef = new Map(model.conceptDefs.map((d) => [d.id, d]));
function conceptChips(c) {
  return (c.concepts || []).map((x) => {
    const d = conceptDef.get(x.id);
    const href = x.file ? srcHref(x.file, x.line) : "";
    return href ? '<a class="chip c-' + d.cat + '" href="' + esc(href) + '" title="' + esc(model.conceptCategories[d.cat] + ": " + d.label + " (first use: " + x.file + ":" + x.line + ")") + '">' + esc(d.label) + '</a>'
      : '<span class="chip c-' + d.cat + '" title="' + esc(model.conceptCategories[d.cat]) + '">' + esc(d.label) + '</span>';
  }).join("");
}
const isTestClass = (c) => c.forTesting && c.methods.some((m) => m.forTesting);
function placeLabel(u) {
  if (u.ownerType === "DCLS") return u.owner + " on " + u.method;
  return (u.className ? (u.classId && ooById.get(u.classId) && ooById.get(u.classId).local ? u.owner + " › " : "") + u.className + "->" : (u.owner + " ")) +
    (u.className ? "" : (UNIT[u.unit] || "")) + u.method;
}

// tabs -------------------------------------------------------------------------------------
const tabs = document.querySelectorAll("nav button");
function showTab(name) {
  if (!document.getElementById("tab-" + name)) name = "overview";
  tabs.forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll("main > section").forEach((s) => { s.hidden = s.id !== "tab-" + name; });
  if (name === "uml") renderDiagram();
  history.replaceState(null, "", "#" + name);
}
tabs.forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

// database ---------------------------------------------------------------------------------
const ddicIndex = new Map();
model.tables.forEach((t) => ddicIndex.set(t.name, isStructure(t) ? "structure" : "table"));
model.views.forEach((v) => ddicIndex.set(v.name, "DDIC view"));
model.cdsViews.forEach((c) => ddicIndex.set(c.name, "CDS view"));
model.tableTypes.forEach((t) => ddicIndex.set(t.name, "table type"));
const anchor = (name) => "ddic-" + mid(name);
function ref(name) {
  // link to a DDIC object of the model, plain text otherwise
  const n = String(name || "").toUpperCase();
  return ddicIndex.has(n) ? '<a class="ref mono" href="#' + anchor(n) + '">' + esc(name) + '</a>' : '<span class="mono">' + esc(name) + '</span>';
}
function typeLabel(f) {
  if (f.include) return "INCLUDE";
  if (f.abapType) return f.abapType;
  if (!f.datatype) return "";
  if (f.datatype === "?") return "?";
  return f.datatype + " " + f.leng + (f.decimals ? "," + f.decimals : "");
}
function fieldsTable(fields, withOrigin) {
  if (!fields.length) return '<p class="empty" style="padding:10px 18px">no fields</p>';
  return '<table class="grid"><thead><tr><th></th><th>Field</th>' + (withOrigin ? '<th>Source</th>' : '') +
    '<th>Data element</th><th>Domain</th><th>Type</th><th>Description</th><th>Origin</th></tr></thead><tbody>' +
    fields.map((f) => '<tr class="' + (f.key ? "key" : "") + '">' +
      '<td>' + (f.key ? '<span class="chip key" title="Key field">KEY</span>' : '') + '</td>' +
      '<td class="mono"><b>' + esc(f.name) + '</b>' + (f.notNull && !f.key ? ' <span class="chip muted">NOT NULL</span>' : '') + '</td>' +
      (withOrigin ? '<td class="mono">' + esc(f.origin) + '</td>' : '') +
      '<td>' + (f.include ? ref(f.include) : '<span class="mono">' + esc(f.rollname) + '</span>') + '</td>' +
      '<td class="mono">' + esc(f.domain) + '</td>' +
      '<td class="mono">' + esc(typeLabel(f)) + '</td>' +
      '<td>' + esc(f.text) +
        (f.labelMedium && f.labelMedium !== f.text ? '<div class="sub">Field label: ' + esc(f.labelMedium) + '</div>' : '') +
        (f.values && f.values.length ? '<ul class="values">' + f.values.map((v) =>
          '<li><b>' + esc(v.low === "" ? "' '" : v.low) + (v.high ? "–" + esc(v.high) : "") + '</b>' + esc(v.text) + '</li>').join("") + '</ul>' : '') +
      '</td>' +
      '<td><span class="chip ' + (f.source === "Project" ? "" : "muted") + '">' + esc(f.source) + '</span></td>' +
    '</tr>').join("") +
    '</tbody></table>';
}
function usageBlock(name, withSql) {
  const sql = model.sqlUsage.filter((u) => u.table === name);
  const types = model.typeUsage.filter((u) => u.table === name);
  const data = model.testData.map((d, i) => [d, i]).filter(([d]) => d.table === name);
  return '<div class="body">' + (withSql ? '<h3>Open SQL</h3>' + usageTable(sql) : '') +
    (data.length ? '<h3>Test data</h3><table class="grid"><thead><tr><th>Test class</th><th>Method</th><th>Inserted with</th><th>Rows</th><th>Source</th></tr></thead><tbody>' +
      data.map(([d, i]) => '<tr><td>' + ooRef(d.classId) + '</td><td class="mono"><a class="ref" href="#td-' + i + '">' + esc(d.method) + '</a></td>' +
        '<td>' + esc(d.env) + '</td><td>' + rowsLabel(d) + '</td><td>' + srcLink(d.file, d.line) + '</td></tr>').join("") + '</tbody></table>' : '') +
    '<h3>Used as type</h3>' + (types.length ? '<table class="grid"><tbody>' + types.map((u) =>
      '<tr><td>' + srcLink(u.file, u.line) + '</td><td class="mono">' + esc(u.code) + '</td></tr>').join("") +
      '</tbody></table>' : '<p class="empty">nowhere</p>') + '</div>';
}
function rowsLabel(d) {
  return d.generated ? '<span class="chip muted">generated (FOR)</span>' : d.builtElsewhere && !d.rowCount ? '<span class="chip muted">built elsewhere</span>'
    : d.rowCount + (d.rowCount === 1 ? " row" : " rows");
}
function cardHead(name, description, chips, displayName) {
  return '<div class="card" id="' + anchor(name) + '"><div class="head"><h2>' + esc(displayName || name) + '</h2>' +
    '<span class="desc">' + esc(description) + '</span>' + chips.filter(Boolean).join("") + '</div>';
}
const chip = (text, cls) => '<span class="chip ' + (cls || "muted") + '">' + esc(text) + '</span>';
function meta(rows) {
  const r = rows.filter(([, v]) => v);
  return r.length ? '<dl class="meta">' + r.map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + v + '</dd>').join("") + '</dl>' : '';
}
function renderTable(t) {
  const keyCount = t.fields.filter((f) => f.key).length;
  return cardHead(t.name, t.description, [
    chip(isStructure(t) ? "Structure" : (t.tabclass || "TRANSP")),
    t.deliveryClass ? chip("Delivery class " + t.deliveryClass) : "",
    chip(t.fields.length + " fields" + (isStructure(t) ? "" : " · " + keyCount + " key")),
    openChip(t.file)
  ]) + '<div class="body" style="padding:0">' + fieldsTable(t.fields, false) + '</div>' +
    usageBlock(t.name, !isStructure(t)) + '</div>';
}
function renderView(v) {
  return cardHead(v.name, v.description, [chip("DDIC view" + (v.viewClass ? " " + v.viewClass : "")), chip(v.fields.length + " fields"), openChip(v.file)]) +
    meta([
      ["Base tables", v.baseTables.map(ref).join(", ")],
      ["Join", v.joins.map((j) => '<span class="mono">' + esc(j.left + " " + j.operator + " " + j.right) + '</span>').join("<br>")]
    ]) + '<div class="body" style="padding:0">' + fieldsTable(v.fields, true) + '</div>' + usageBlock(v.name, true) + '</div>';
}
function renderCds(c) {
  return cardHead(c.name, c.description, [
    c.sourceTypeText ? chip(c.sourceTypeText, "") : chip("CDS", ""),
    c.extension ? chip("Extension") : "",
    c.parserError ? chip("Parser error", "test") : "",
    chip(c.fields.length + " elements"),
    openChip(c.file)
  ], c.displayName) +
    meta([
      ["Data sources", c.sources.map((s) => ref(s.name) + (s.as ? ' <span class="dir">as</span> <span class="mono">' + esc(s.as) + '</span>' : '')).join(", ")],
      ["Associations", c.associations.map((a) => ref(a.name) + (a.as ? ' <span class="dir">as</span> <span class="mono">' + esc(a.as) + '</span>' : '')).join(", ")],
      ["Parameters", c.parameters.map((p) => '<span class="mono">' + esc(p.name + " : " + p.type) + '</span>').join(", ")],
      ["SQL view", c.sqlViewName ? '<span class="mono">' + esc(c.sqlViewName) + '</span>' : ""],
      ["File", c.file ? srcLink(c.file, 1, c.file) : ""],
      ["Tested by", model.classes.filter((t) => t.tests.some((x) => x.kind === "ddic" && x.name === c.name)).map((t) => ooRef(t.id)).join(", ")]
    ]) + '<div class="body" style="padding:0">' + fieldsTable(c.fields, true) + '</div>' + usageBlock(c.name, true) + '</div>';
}
function renderTableType(t) {
  return cardHead(t.name, t.description, [chip("Table type"), openChip(t.file)]) +
    meta([
      ["Row type", t.rowType ? ref(t.rowType) + ' <span class="dir">(' + esc(t.rowKindText) + ')</span>' : '<span class="mono">' + esc(t.builtIn) + '</span>'],
      ["Access", '<span class="mono">' + esc(t.access) + '</span>'],
      ["Key", '<span class="mono">' + esc(t.key) + '</span>']
    ]) + usageBlock(t.name, false) + '</div>';
}
function renderDb() {
  const el = document.getElementById("tab-db");
  const groups = [
    ["tables", "Database tables", dbTables, renderTable],
    ["views", "DDIC views", model.views, renderView],
    ["cds", "CDS views", model.cdsViews, renderCds],
    ["structures", "Structures", structures, renderTable],
    ["tabletypes", "Table types", model.tableTypes, renderTableType]
  ].filter((g) => g[2].length);
  if (!groups.length) { el.innerHTML = '<p class="empty">No DDIC objects found.</p>'; return; }
  el.innerHTML = '<div class="jump">' + groups.map((g) => '<a class="chip" href="#group-' + g[0] + '">' + esc(g[1]) + ' (' + g[2].length + ')</a>').join("") + '</div>' +
    groups.map((g) => '<h2 class="group" id="group-' + g[0] + '">' + esc(g[1]) + '</h2>' + g[2].map(g[3]).join("")).join("");
}
const UNIT = { form: "FORM ", function: "FUNCTION ", module: "MODULE " };
function usageTable(list) {
  if (!list.length) return '<p class="empty">no accesses</p>';
  return '<table class="grid"><thead><tr><th>Operation</th><th>Table/view</th><th>Object</th><th>Method/routine</th><th>Source</th><th></th></tr></thead><tbody>' +
    list.map((u) => '<tr><td><span class="op ' + u.operation + '">' + u.operation + '</span></td>' +
      '<td>' + ref(u.table) + '</td>' +
      '<td>' + (u.classId ? ooRef(u.classId) : '<a class="ref mono" href="#' + procAnchor(u.ownerType, u.owner) + '">' + esc(u.owner) + '</a>') + '</td>' +
      '<td class="mono">' + esc((UNIT[u.unit] || "") + u.method) + '</td>' +
      '<td>' + srcLink(u.file, u.line) + '</td>' +
      '<td>' + (u.test ? '<span class="chip test">Test</span>' : '') + '</td></tr>').join("") +
    '</tbody></table>';
}

// class diagram ----------------------------------------------------------------------------
const opt = (id) => document.getElementById(id).checked;
let zoom = 1;
document.getElementById("opt-cds").checked = model.cdsViews.length > 0 && model.cdsViews.length <= 30;
document.getElementById("lbl-cds").hidden = !model.cdsViews.length;
document.getElementById("lbl-procs").hidden = !model.programs.length && !model.functionGroups.length;

function mid(name) { return String(name).toUpperCase().replace(/[^A-Z0-9_]/g, "_"); }
function mtype(t) {
  // keep Mermaid's member parser happy: no braces, angle brackets or ~
  return String(t || "").replace(/=>/g, "→").replace(/->/g, "→").replace(/[{}<>~]/g, "").replace(/\s+/g, " ");
}
const ooById = new Map([...model.interfaces, ...model.classes].map((c) => [c.id, c]));
// diagram node id -> id of the element a click on the node opens
const nodeTargets = new Map();
// a name used in an object: its own local class/interface first, then the global one
const findOO = (name, owner) => ooById.get(String(owner).toUpperCase() + "::" + String(name).toUpperCase()) || ooById.get(String(name).toUpperCase());
const ooNode = (c) => "C_" + mid(c.id);
const ddicNode = (name) => "D_" + mid(name);
const procNode = (type, name) => (type === "FUGR" ? "F_" : "P_") + mid(name);

function buildMermaid() {
  const showTests = opt("opt-tests");
  const showLocal = opt("opt-local");
  const showPrivate = opt("opt-private");
  const showParams = opt("opt-params");
  const showTypes = opt("opt-types");
  const showTables = opt("opt-tables");
  const showCds = opt("opt-cds");
  const showProcs = opt("opt-procs");
  const showConcepts = opt("opt-concepts");
  nodeTargets.clear();

  const visible = (c) => (showTests || !c.forTesting) && (showLocal || c.global || c.forTesting && showTests);
  const all = [...model.interfaces, ...model.classes].filter(visible);
  const shownOO = new Set(all.map((c) => c.id));
  const lines = ["classDiagram", "  direction LR"];
  const externals = new Map();
  const external = (name) => {
    const id = "X_" + mid(name);
    externals.set(id, name);
    return id;
  };
  // target of a reference by name: a visible class/interface of the model, else an external SAP one
  const target = (name, owner) => {
    const c = findOO(name, owner);
    if (c && shownOO.has(c.id)) return ooNode(c);
    return c ? undefined : external(name);
  };
  const args = (params) => showParams ? params.filter((p) => p.direction !== "returning")
    .map((p) => (p.direction === "importing" ? "" : p.direction.slice(0, 3) + " ") + p.name + (p.optional ? "?" : "")).join(", ") : "";

  for (const c of all) {
    nodeTargets.set(ooNode(c), ooAnchor(c.id));
    lines.push("  class " + ooNode(c) + "[\"" + c.name.toUpperCase() + "\"] {");
    // one stereotype: Mermaid shows only one annotation per class, so the concepts are joined into it
    const stereo = [c.kind === "interface" ? "interface" : c.forTesting ? "test" : c.abstract ? "abstract" : c.local ? "local" : ""]
      .concat(showConcepts ? (c.concepts || []).filter((x) => x.id !== "aunit").map((x) => conceptDef.get(x.id).short) : [])
      .filter(Boolean);
    if (stereo.length) lines.push("    <<" + mtype(stereo.join(" · ")) + ">>");

    const member = (m) => showPrivate || m.visibility === "public";
    if (showTypes) {
      for (const t of c.types.filter(member)) lines.push("    " + VIS[t.visibility] + "TYPE " + t.name + " " + mtype(t.type));
    }
    for (const a of c.attributes.filter(member)) {
      lines.push("    " + VIS[a.visibility] + (a.constant ? "CONST " : "") + mtype(a.type) + " " + a.name + (a.static && !a.constant ? "$" : ""));
    }
    const methods = c.methods.filter(member).filter((m) => showTests || !m.forTesting);
    for (const m of methods) {
      const ret = m.params.find((p) => p.direction === "returning");
      lines.push("    " + VIS[m.visibility] + mtype(m.name) + "(" + args(m.params) + ")" + (m.static ? "$" : "") + (ret ? " " + mtype(ret.type) : ""));
    }
    lines.push("  }");
  }

  for (const c of all) {
    const id = ooNode(c);
    for (const i of c.interfaces) {
      const t = target(i, c.owner);
      if (t) lines.push("  " + t + " <|.. " + id);
    }
    if (c.superClass) {
      const t = target(c.superClass, c.owner);
      if (t) lines.push("  " + t + " <|-- " + id);
    }
    // association: attribute typed with another class/interface of the model
    for (const a of c.attributes) {
      if (!showPrivate && a.visibility !== "public") continue;
      const other = findOO(String(a.type).toUpperCase().replace(/^TABLE OF /, ""), c.owner);
      if (other && other.id !== c.id && shownOO.has(other.id)) lines.push("  " + id + " --> " + ooNode(other) + " : " + a.name);
    }
    // dependency: exceptions raised by the methods
    const raised = new Set(c.methods.flatMap((m) => m.raising).map((r) => findOO(r, c.owner)).filter((r) => r && shownOO.has(r.id)));
    for (const r of raised) lines.push("  " + id + " ..> " + ooNode(r) + " : raises");
  }

  // programs and function groups, with FORM routines and function modules as members
  const procs = [];
  if (showProcs) {
    for (const p of model.programs) procs.push({ type: "PROG", p });
    for (const p of model.functionGroups) procs.push({ type: "FUGR", p });
  }
  const shownProcs = new Set(procs.map((x) => procNode(x.type, x.p.name)));
  for (const { type, p } of procs) {
    const id = procNode(type, p.name);
    nodeTargets.set(id, procAnchor(type, p.name));
    lines.push("  class " + id + "[\"" + p.name.toUpperCase() + "\"] {");
    lines.push("    <<" + (type === "FUGR" ? "function group" : p.kind === "include" ? "include" : p.kind === "modulepool" ? "module pool" : "program") + ">>");
    for (const m of p.modules || []) lines.push("    +" + mtype(m.name) + "(" + args(m.params) + ")");
    if (showPrivate) for (const f of p.forms) lines.push("    -FORM " + mtype(f.name) + "(" + args(f.params) + ")");
    lines.push("  }");
    for (const inc of p.includes) {
      const incId = procNode("PROG", inc);
      if (shownProcs.has(incId)) lines.push("  " + id + " ..> " + incId + " : INCLUDE");
    }
    for (const c of all.filter((x) => x.local && x.owner === p.name && x.ownerType === type)) lines.push("  " + id + " *-- " + ooNode(c));
  }

  // DDIC: database tables, DDIC views, CDS views
  const shownDdic = new Set();
  if (showTables) {
    for (const t of dbTables) {
      shownDdic.add(t.name);
      nodeTargets.set(ddicNode(t.name), anchor(t.name));
      lines.push("  class " + ddicNode(t.name) + "[\"" + t.name + "\"] {");
      lines.push("    <<table>>");
      for (const f of t.fields) lines.push("    " + (f.key ? "🔑 " : "") + mtype(f.include ? "INCLUDE " + f.include : f.name + " " + typeLabel(f)));
      lines.push("  }");
    }
    for (const v of model.views) {
      shownDdic.add(v.name);
      nodeTargets.set(ddicNode(v.name), anchor(v.name));
      lines.push("  class " + ddicNode(v.name) + "[\"" + v.name + "\"] {");
      lines.push("    <<view>>");
      for (const f of v.fields) lines.push("    " + (f.key ? "🔑 " : "") + mtype(f.name + " " + typeLabel(f)));
      lines.push("  }");
    }
  }
  if (showCds) {
    for (const c of model.cdsViews) {
      shownDdic.add(c.name);
      nodeTargets.set(ddicNode(c.name), anchor(c.name));
      lines.push("  class " + ddicNode(c.name) + "[\"" + c.displayName + "\"] {");
      lines.push("    <<cds " + mtype(c.sourceTypeText || "view") + ">>");
      for (const f of c.fields) lines.push("    " + (f.key ? "🔑 " : "") + mtype(f.name + " " + typeLabel(f)));
      lines.push("  }");
    }
  }
  for (const v of model.views) {
    if (!shownDdic.has(v.name)) continue;
    for (const b of v.baseTables) if (shownDdic.has(b)) lines.push("  " + ddicNode(v.name) + " ..> " + ddicNode(b) + " : base table");
  }
  for (const c of model.cdsViews) {
    if (!shownDdic.has(c.name)) continue;
    for (const s of c.sources) if (shownDdic.has(s.name)) lines.push("  " + ddicNode(c.name) + " ..> " + ddicNode(s.name) + " : from");
    for (const a of c.associations) if (shownDdic.has(a.name)) lines.push("  " + ddicNode(c.name) + " --> " + ddicNode(a.name) + " : " + mtype(a.as || "assoc"));
  }

  // Open SQL: from the class, or from the program/function group for FORMs and function modules
  const edges = new Map();
  for (const u of model.sqlUsage) {
    if (!shownDdic.has(u.table)) continue;
    let from;
    if (u.className) {
      const c = findOO(u.className, u.owner);
      if (c && shownOO.has(c.id)) from = ooNode(c);
    } else if (u.ownerType === "PROG" || u.ownerType === "FUGR") {
      const id = procNode(u.ownerType, u.owner);
      if (shownProcs.has(id)) from = id;
    }
    if (!from) continue;
    const k = from + "|" + ddicNode(u.table);
    if (!edges.has(k)) edges.set(k, new Set());
    edges.get(k).add(u.operation);
  }
  for (const [k, ops] of edges) {
    const [from, to] = k.split("|");
    lines.push("  " + from + " ..> " + to + " : " + [...ops].join("/"));
  }
  // test class -> the class or CDS view it tests
  for (const c of all) {
    for (const t of c.tests || []) {
      const target = t.kind === "class" ? (shownOO.has(t.name) ? ooNode(ooById.get(t.name)) : "")
        : t.kind === "ddic" && shownDdic.has(t.name) ? ddicNode(t.name) : "";
      if (target) lines.push("  " + ooNode(c) + " ..> " + target + " : tests");
    }
  }
  for (const [id, name] of externals) lines.push("  class " + id + "[\"" + name + "\"] {\n    <<SAP>>\n  }");
  return lines.join("\n");
}

let renderCount = 0;
async function renderDiagram() {
  const el = document.getElementById("diagram");
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", securityLevel: "strict",
    classDiagram: { useMaxWidth: false }, maxTextSize: 2000000, maxEdges: 20000 });
  const text = buildMermaid();
  try {
    const { svg } = await mermaid.render("uml" + (++renderCount), text);
    el.innerHTML = svg;
    applyZoom();
    // Mermaid node ids look like "classId-C_ZCL_X-12"
    el.querySelectorAll("g[id]").forEach((g) => {
      const m = g.id.match(/^(?:.*-)?classId-(.+)-\d+$/);
      const target = m && nodeTargets.get(m[1]);
      if (!target) return;
      g.style.cursor = "pointer";
      g.addEventListener("click", () => { const t = document.getElementById(target); if (t) goTo(t); });
    });
  } catch (e) {
    el.innerHTML = '<div class="err">' + esc(e.message || e) + '\n\n' + esc(text) + '</div>';
  }
}
function applyZoom() {
  const svg = document.querySelector("#diagram svg");
  if (svg) svg.style.transform = "scale(" + zoom + ")";
  document.getElementById("zoom-reset").textContent = Math.round(zoom * 100) + " %";
}
document.getElementById("zoom-in").onclick = () => { zoom = Math.min(3, zoom * 1.2); applyZoom(); };
document.getElementById("zoom-out").onclick = () => { zoom = Math.max(0.2, zoom / 1.2); applyZoom(); };
document.getElementById("zoom-reset").onclick = () => { zoom = 1; applyZoom(); };
document.querySelectorAll(".toolbar input").forEach((i) => i.addEventListener("change", renderDiagram));

// object details ---------------------------------------------------------------------------
function sig(m) {
  const groups = ["importing", "exporting", "changing", "tables", "using", "returning"].map((d) => {
    const ps = m.params.filter((p) => p.direction === d);
    if (!ps.length) return "";
    return '<div><span class="dir">' + d.toUpperCase() + '</span> ' + ps.map((p) =>
      esc(p.direction === "returning" ? "VALUE(" + p.name + ")" : p.name) + (p.type ? ' <span class="dir">TYPE</span> ' + esc(p.type) : '') +
      (p.optional ? ' <span class="dir">OPTIONAL</span>' : '')).join(", ") + '</div>';
  }).join("");
  const raising = m.raising && m.raising.length ? '<div><span class="dir">RAISING</span> ' + esc(m.raising.join(" ")) + '</div>' : "";
  const exceptions = m.exceptions && m.exceptions.length
    ? '<div><span class="dir">' + (m.classBasedExceptions ? "RAISING" : "EXCEPTIONS") + '</span> ' + esc(m.exceptions.join(" ")) + '</div>' : "";
  return groups + raising + exceptions;
}
function authTable(list) {
  if (!list.length) return '<p class="empty">none</p>';
  return '<table class="grid"><thead><tr><th>Authorization object</th><th>Fields</th><th>Kind</th><th>Where</th><th>Source</th></tr></thead><tbody>' +
    list.map((a) => '<tr><td><a class="ref mono" href="#auth-' + mid(a.object) + '">' + esc(a.object) + '</a>' +
      (a.dynamic ? ' <span class="chip warn" title="object name is not a literal">dynamic</span>' : '') + '</td>' +
      '<td>' + authFields(a.fields) + '</td><td>' + esc(a.kind) + (a.test ? ' <span class="chip test">Test</span>' : '') + '</td>' +
      '<td class="mono">' + esc(placeLabel(a)) + '</td><td>' + srcLink(a.file, a.line) + '</td></tr>').join("") + '</tbody></table>';
}
function authFields(fields) {
  return fields.map((f) => '<div class="mono">' + esc(f.id) + ' <span class="dir">' + (f.dummy ? "DUMMY" : f.element ? "→ element" : "=") + '</span> ' +
    (f.dummy ? "" : esc(f.literal ? "'" + f.value + "'" : f.value)) +
    (f.id === "ACTVT" && model.actvt[f.value] ? ' <span class="chip muted">' + esc(model.actvt[f.value]) + '</span>' : '') + '</div>').join("");
}
function testsList(c) {
  const out = [];
  if (c.testedBy.length) {
    out.push('<h3>Tested by</h3><table class="grid"><tbody>' + c.testedBy.map((id) => {
      const t = ooById.get(id);
      const n = t.methods.filter((m) => m.forTesting).length;
      return '<tr><td>' + ooRef(id) + '</td><td>' + n + ' test method' + (n === 1 ? '' : 's') + '</td>' +
        '<td><div class="chips">' + conceptChips({ concepts: t.concepts.filter((x) => conceptDef.get(x.id).cat === "test" && x.id !== "aunit") }) + '</div></td>' +
        '<td><a class="ref" href="#' + testAnchor(id) + '">test details</a></td></tr>';
    }).join("") + '</tbody></table>');
  }
  if (c.tests.length) {
    out.push('<h3>Tests</h3><p>' + c.tests.map((t) => (t.kind === "class" ? ooRef(t.name) : t.kind === "ddic" ? ref(t.name) : '<span class="mono">' + esc(t.name) + '</span>') +
      ' <span class="dir">(' + esc(t.reason) + ')</span>').join("<br>") + '</p>');
  }
  return out.join("");
}
function renderOO(c) {
  const chips = [
    c.kind === "interface" ? '<span class="chip">Interface</span>' : '<span class="chip">Class</span>',
    c.global ? '<span class="chip muted">global</span>' : '<span class="chip local">local in ' + esc(c.owner) + '</span>',
    c.forTesting ? '<span class="chip test">FOR TESTING' + (c.riskLevel ? " · " + esc(c.riskLevel) : "") + '</span>' : '',
    c.final ? '<span class="chip muted">FINAL</span>' : '',
    c.abstract ? '<span class="chip muted">ABSTRACT</span>' : '',
    !c.forTesting && c.testedBy.length ? '<span class="chip c-test">tested · ' + c.testedBy.length + '</span>' : ''
  ].join("");
  const rel = [
    c.superClass ? 'inherits from ' + (findOO(c.superClass, c.owner) ? ooRef(findOO(c.superClass, c.owner).id) : '<span class="mono">' + esc(c.superClass) + '</span>') : '',
    c.interfaces.length ? 'implements ' + c.interfaces.map((i) => findOO(i, c.owner) ? ooRef(findOO(i, c.owner).id) : '<span class="mono">' + esc(i) + '</span>').join(", ") : '',
    c.behaviorDefinition ? 'behavior pool for <span class="mono">' + esc(c.behaviorDefinition) + '</span>' : ''
  ].filter(Boolean).join(" · ");
  const sql = model.sqlUsage.filter((u) => u.classId === c.id);
  const auth = model.authChecks.filter((a) => a.classId === c.id);
  const data = model.testData.filter((d) => d.classId === c.id);
  const methodName = (m) => {
    const href = srcHref(m.file, m.line);
    const style = m.static ? ' style="text-decoration:underline"' : '';
    return href ? '<a class="src mono" href="' + esc(href) + '"' + style + ' title="Open in ' + esc(EDITORS[editor]) + '">' + esc(m.name) + '</a>'
      : '<span class="mono"' + style + '>' + esc(m.name) + '</span>';
  };
  return '<details class="cls" id="' + ooAnchor(c.id) + '"' + (c.global ? " open" : "") + '><summary>' +
    '<span class="name">' + esc(c.name) + '</span>' + chips +
    '<span class="desc">' + esc(c.description) + '</span></summary><div class="inner">' +
    (c.concepts.length ? '<div class="chips">' + conceptChips(c) + '</div>' : '') +
    (rel ? '<div class="sub">' + rel + '</div>' : '') +
    '<div class="sub">' + srcLink(c.file, c.line, c.file + ":" + c.line) + '</div>' +
    testsList(c) +
    (isTestClass(c) ? '<p><a class="ref" href="#' + testAnchor(c.id) + '">Test details' + (data.length ? ' and test data (' + data.length + ')' : '') + '</a></p>' : '') +
    (c.types.length ? '<h3>Types</h3><table class="grid"><tbody>' + c.types.map((t) =>
      '<tr><td><span class="vis">' + VIS[t.visibility] + '</span><span class="mono">' + esc(t.name) + '</span></td><td class="mono">' + esc(t.type) + '</td></tr>').join("") + '</tbody></table>' : '') +
    (c.attributes.length ? '<h3>Attributes and constants</h3><table class="grid"><tbody>' + c.attributes.map((a) =>
      '<tr><td><span class="vis">' + VIS[a.visibility] + '</span><span class="mono">' + esc(a.name) + '</span></td>' +
      '<td class="mono">' + esc(a.type) + '</td><td>' +
      (a.constant ? '<span class="chip muted">CONSTANT</span>' : a.static ? '<span class="chip muted">CLASS-DATA</span>' : '') +
      (a.readOnly && !a.constant ? '<span class="chip muted">READ-ONLY</span>' : '') + '</td></tr>').join("") + '</tbody></table>' : '') +
    '<h3>Methods</h3>' + (c.methods.length ? '<table class="grid"><tbody>' + c.methods.map((m) =>
      '<tr><td style="width:30%"><span class="vis">' + VIS[m.visibility] + '</span>' + methodName(m) + ' ' +
      (m.forTesting ? '<span class="chip test">Test</span>' : '') + (m.abstract ? '<span class="chip muted">ABSTRACT</span>' : '') +
      (m.redefinition ? '<span class="chip muted">REDEFINITION</span>' : '') + '</td>' +
      '<td class="sig">' + (sig(m) || '<span class="dir">no parameters</span>') + '</td></tr>').join("") + '</tbody></table>'
      : '<p class="empty">' + (c.interfaces.length ? 'only methods of the implemented interfaces' : 'none') + '</p>') +
    (c.aliases.length ? '<h3>Aliases</h3><p class="mono">' + c.aliases.map((a) => esc(a.name) + " → " + esc(a.component)).join(", ") + '</p>' : '') +
    (sql.length ? '<h3>Database accesses</h3>' + usageTable(sql) : '') +
    (auth.length ? '<h3>Authorization checks</h3>' + authTable(auth) : '') +
    '</div></details>';
}
const PROG_KIND = { report: "Report", include: "Include", modulepool: "Module pool" };
function renderProc(p, type) {
  const locals = [...model.classes, ...model.interfaces].filter((c) => c.local && c.owner === p.name && c.ownerType === type);
  const sql = model.sqlUsage.filter((u) => u.owner === p.name && u.ownerType === type && !u.className);
  const auth = model.authChecks.filter((a) => a.owner === p.name && a.ownerType === type && !a.className);
  const routines = (list, label) => list.length ? '<h3>' + label + '</h3><table class="grid"><tbody>' + list.map((m) =>
    '<tr><td style="width:30%">' + srcLink(m.file, m.line, m.name) + ' ' +
    (m.type && m.type !== "regular" ? '<span class="chip muted">' + esc(m.type) + '</span>' : '') +
    (m.description ? '<div class="sub">' + esc(m.description) + '</div>' : '') + '</td>' +
    '<td class="sig">' + (sig(m) || '<span class="dir">no parameters</span>') + '</td></tr>').join("") + '</tbody></table>' : '';
  return '<details class="cls" id="' + procAnchor(type, p.name) + '"' + (type === "FUGR" || p.kind === "report" ? " open" : "") + '><summary>' +
    '<span class="name">' + esc(p.name) + '</span>' +
    '<span class="chip">' + (type === "FUGR" ? "Function group" : "Program") + '</span>' +
    (type === "PROG" ? '<span class="chip muted">' + esc(PROG_KIND[p.kind] || p.kind) + '</span>' : '') +
    '<span class="desc">' + esc(p.description) + '</span></summary><div class="inner">' +
    '<div class="sub">' + srcLink(p.file, 1, p.file) + '</div>' +
    (p.includes.length ? '<div class="sub">Includes: <span class="mono">' + p.includes.map(esc).join(", ") + '</span></div>' : '') +
    routines(p.modules || [], "Function modules") +
    routines(p.forms, "FORM routines") +
    (locals.length ? '<h3>Local classes and interfaces</h3><p>' + locals.map((c) => ooRef(c.id)).join(", ") + '</p>' : '') +
    (sql.length ? '<h3>Database accesses</h3>' + usageTable(sql) : '') +
    (auth.length ? '<h3>Authorization checks</h3>' + authTable(auth) : '') +
    '</div></details>';
}
function renderClasses() {
  const el = document.getElementById("tab-classes");
  const groups = [
    ["Classes and interfaces", [...model.interfaces, ...model.classes].map(renderOO)],
    ["Function groups", model.functionGroups.map((p) => renderProc(p, "FUGR"))],
    ["Programs", model.programs.map((p) => renderProc(p, "PROG"))]
  ].filter((g) => g[1].length);
  el.innerHTML = groups.length ? groups.map((g) => '<h2 class="group">' + esc(g[0]) + '</h2>' + g[1].join("")).join("")
    : '<p class="empty">No classes, interfaces, programs or function groups found.</p>';
}

// overview ---------------------------------------------------------------------------------
function objectHref(o) {
  if (o.type === "CLAS" || o.type === "INTF") return ooById.has(o.name) ? "#" + ooAnchor(o.name) : "";
  if (o.type === "PROG" || o.type === "FUGR") return "#" + procAnchor(o.type, o.name);
  return ddicIndex.has(o.name) ? "#" + anchor(o.name) : "";
}
function renderOverview() {
  const el = document.getElementById("tab-overview");
  const production = model.classes.filter((c) => !c.forTesting);
  const tested = production.filter((c) => c.testedBy.length);
  const testClasses = model.classes.filter(isTestClass);
  const testMethods = testClasses.reduce((n, c) => n + c.methods.filter((m) => m.forTesting).length, 0);
  const pct = production.length ? Math.round(100 * tested.length / production.length) : 0;
  const tile = (n, label, extra) => '<div class="tile"><b>' + n + '</b><span>' + esc(label) + '</span>' + (extra || '') + '</div>';
  const authObjectNames = new Set(model.authChecks.map((a) => a.object));
  const tiles = '<div class="tiles">' +
    tile(model.objects.length, "ABAP objects") +
    tile(production.length, "classes (global and local)") +
    tile(tested.length + " / " + production.length, "classes with a test class", '<div class="bar" title="' + pct + ' %"><i style="width:' + pct + '%"></i></div>') +
    tile(testClasses.length, "test classes · " + testMethods + " test methods") +
    tile(model.testData.length, "test data sets") +
    tile(authObjectNames.size, "authorization objects checked · " + model.authChecks.length + " checks") +
    '</div>';

  const types = [...new Set(model.objects.map((o) => o.typeText))];
  const objects = '<div class="card"><div class="head"><h2>ABAP objects</h2><span class="desc">' + model.objects.length + ' objects in ' + esc(model.source) + '/</span></div>' +
    '<div class="body"><div class="toolbar"><input type="search" id="obj-filter" placeholder="Filter by name, description, folder ...">' +
    '<select id="obj-type"><option value="">All types</option>' + types.map((t) => '<option>' + esc(t) + '</option>').join("") + '</select>' +
    '<span class="sub" id="obj-count"></span></div></div>' +
    '<div class="scroll"><table class="grid" id="obj-table"><thead><tr><th>Type</th><th>Name</th><th>Description</th><th>Folder</th><th>Details</th><th>Concepts</th><th>Tests</th><th>Source</th></tr></thead><tbody>' +
    model.objects.map((o) => {
      const c = (o.type === "CLAS" || o.type === "INTF") ? ooById.get(o.name) : undefined;
      const href = objectHref(o);
      const testCount = c ? new Set(c.testedBy.concat(model.classes.filter((x) => x.local && x.owner === c.name && isTestClass(x)).map((x) => x.id))).size : 0;
      return '<tr data-type="' + esc(o.typeText) + '" data-text="' + esc((o.name + " " + o.description + " " + o.folder + " " + o.details).toLowerCase()) + '">' +
        '<td>' + esc(o.typeText) + '</td>' +
        '<td>' + (href ? '<a class="ref mono" href="' + href + '">' + esc(o.displayName) + '</a>' : '<span class="mono">' + esc(o.displayName) + '</span>') + '</td>' +
        '<td>' + esc(o.description) + '</td>' +
        '<td class="mono" title="' + esc(model.packages[o.folder] || "") + '">' + esc(o.folder) + '</td>' +
        '<td>' + esc(o.details) + '</td>' +
        '<td><div class="chips">' + (c ? conceptChips(c) : '') + '</div></td>' +
        '<td>' + (c && c.forTesting && isTestClass(c) ? '<span class="chip test">test class</span>'
          : testCount ? '<a class="chip c-test" href="#' + ooAnchor(c.id) + '">' + testCount + ' test class' + (testCount === 1 ? '' : 'es') + '</a>'
          : c && c.kind === "class" && !c.forTesting ? '<span class="chip muted">none</span>' : '') + '</td>' +
        '<td>' + srcLink(o.file, 1, "open") + '</td></tr>';
    }).join("") + '</tbody></table></div></div>';

  el.innerHTML = tiles + objects + conceptMatrix() + authOverview();
  const filter = () => {
    const q = document.getElementById("obj-filter").value.trim().toLowerCase();
    const t = document.getElementById("obj-type").value;
    let n = 0;
    document.querySelectorAll("#obj-table tbody tr").forEach((tr) => {
      const show = (!t || tr.dataset.type === t) && (!q || tr.dataset.text.indexOf(q) >= 0);
      tr.hidden = !show;
      if (show) n++;
    });
    document.getElementById("obj-count").textContent = n + " shown";
  };
  document.getElementById("obj-filter").addEventListener("input", filter);
  document.getElementById("obj-type").addEventListener("change", filter);
  filter();
}
function conceptMatrix() {
  const all = [...model.interfaces, ...model.classes].filter((c) => c.concepts.length);
  if (!all.length) return '';
  const used = model.conceptDefs.filter((d) => all.some((c) => c.concepts.some((x) => x.id === d.id)));
  const cats = Object.keys(model.conceptCategories).filter((k) => used.some((d) => d.cat === k));
  const cols = cats.flatMap((k) => used.filter((d) => d.cat === k));
  const row = (c) => '<tr><td class="name">' + ooRef(c.id) + '</td>' + cols.map((d) => {
    const x = c.concepts.find((y) => y.id === d.id);
    if (!x) return '<td class="dot"></td>';
    const href = x.file ? srcHref(x.file, x.line) : "";
    const dot = '<i class="c-' + d.cat + '" title="' + esc(d.label + (x.file ? " · " + x.file + ":" + x.line : "")) + '"></i>';
    return '<td class="dot">' + (href ? '<a href="' + esc(href) + '">' + dot + '</a>' : dot) + '</td>';
  }).join("") + '</tr>';
  const production = all.filter((c) => !c.forTesting);
  const tests = all.filter((c) => c.forTesting);
  return '<div class="card"><div class="head"><h2>Concepts per class</h2><span class="desc">detected from the code; a dot links to the first use · ' +
    cats.map((k) => '<span class="chip c-' + k + '">' + esc(model.conceptCategories[k]) + '</span>').join(" ") + '</span></div>' +
    '<div class="body scroll"><table class="matrix"><thead><tr><th></th>' +
    cats.map((k) => '<th class="cat" colspan="' + used.filter((d) => d.cat === k).length + '">' + esc(model.conceptCategories[k]) + '</th>').join("") + '</tr>' +
    '<tr><th></th>' + cols.map((d) => '<th class="rot"><div>' + esc(d.label) + '</div></th>').join("") + '</tr></thead><tbody>' +
    (production.length ? '<tr class="sep"><td colspan="' + (cols.length + 1) + '">Classes and interfaces (' + production.length + ')</td></tr>' + production.map(row).join("") : '') +
    (tests.length ? '<tr class="sep"><td colspan="' + (cols.length + 1) + '">Test classes and test doubles (' + tests.length + ')</td></tr>' + tests.map(row).join("") : '') +
    '</tbody></table></div></div>';
}
function authOverview() {
  const names = [...new Set(model.authChecks.map((a) => a.object).concat(model.authObjects.filter((o) => o.project).map((o) => o.name)))].sort();
  if (!names.length) return '<div class="card"><div class="head"><h2>Authorization checks</h2><span class="desc">no AUTHORITY-CHECK and no CDS access control with PFCG_AUTH found</span></div></div>';
  return '<div class="card"><div class="head"><h2>Authorization checks</h2><span class="desc">AUTHORITY-CHECK statements and PFCG_AUTH conditions of CDS access controls, by authorization object</span></div>' +
    names.map((n) => {
      const def = model.authObjects.find((o) => o.name === n);
      const checks = model.authChecks.filter((a) => a.object === n);
      return '<div class="tdata" id="auth-' + mid(n) + '"><div class="line"><b class="mono">' + esc(n) + '</b>' +
        (def ? '<span>' + esc(def.text) + '</span>' + (def.project ? openChip(def.file) : '<span class="chip muted">stub</span>') : '<span class="chip muted">not in the repository</span>') +
        (def && def.fields.length ? '<span class="sub">fields: <span class="mono">' + esc(def.fields.join(", ")) + '</span></span>' : '') +
        (def && def.activities.length ? '<span class="sub">activities: ' + def.activities.map((x) => '<span class="mono">' + esc(x) + '</span>' + (model.actvt[x] ? ' ' + esc(model.actvt[x]) : '')).join(", ") + '</span>' : '') +
        '</div>' + (checks.length ? authTable(checks) : '<p class="empty">defined, but not checked in the code</p>') + '</div>';
    }).join("") + '</div>';
}

// tests ------------------------------------------------------------------------------------
function dataTable(d) {
  if (!d.rows.length) return '';
  return '<div class="scroll"><table class="data"><thead><tr>' + d.fields.map((f) => '<th>' + esc(f) + '</th>').join("") + '</tr></thead><tbody>' +
    d.rows.map((r) => '<tr>' + d.fields.map((f) => '<td>' + esc(r[f] ?? "") + '</td>').join("") + '</tr>').join("") + '</tbody></table></div>' +
    (d.rowCount > d.rows.length ? '<p class="sub">first ' + d.rows.length + ' of ' + d.rowCount + ' rows</p>' : '');
}
function renderTests() {
  const el = document.getElementById("tab-tests");
  const testClasses = model.classes.filter(isTestClass);
  if (!testClasses.length) { el.innerHTML = '<p class="empty">No test classes (FOR TESTING with test methods) found.</p>'; return; }
  const production = [...model.classes, ...model.interfaces].filter((c) => !c.forTesting);
  const tested = production.filter((c) => c.testedBy.length);
  const untested = production.filter((c) => !c.testedBy.length && c.global && c.kind === "class");
  const overview = '<div class="card"><div class="head"><h2>Classes and their test classes</h2><span class="desc">' + tested.length + ' tested · ' +
    untested.length + ' global classes without a test class</span></div><div class="scroll"><table class="grid"><thead><tr><th>Class</th><th>Concepts</th><th>Test classes</th><th>Test methods</th><th>Test doubles used</th></tr></thead><tbody>' +
    tested.map((c) => {
      const ts = c.testedBy.map((id) => ooById.get(id));
      const testConcepts = [...new Set(ts.flatMap((t) => t.concepts.map((x) => x.id)))].filter((id) => conceptDef.get(id).cat === "test" && id !== "aunit" && id !== "fixture");
      return '<tr><td>' + ooRef(c.id) + '</td><td><div class="chips">' + conceptChips({ concepts: c.concepts.filter((x) => conceptDef.get(x.id).cat !== "test") }) + '</div></td>' +
        '<td>' + ts.map((t) => '<a class="ref mono" href="#' + testAnchor(t.id) + '">' + esc(ooLabel(t)) + '</a>').join("<br>") + '</td>' +
        '<td class="num">' + ts.reduce((n, t) => n + t.methods.filter((m) => m.forTesting).length, 0) + '</td>' +
        '<td><div class="chips">' + conceptChips({ concepts: testConcepts.map((id) => ({ id: id })) }) + '</div></td></tr>';
    }).join("") +
    untested.map((c) => '<tr><td>' + ooRef(c.id) + '</td><td><div class="chips">' + conceptChips(c) + '</div></td><td><span class="chip warn">no test class</span></td><td></td><td></td></tr>').join("") +
    '</tbody></table></div></div>';

  const cards = testClasses.map((c) => {
    const data = model.testData.map((d, i) => [d, i]).filter(([d]) => d.classId === c.id);
    const doubles = Object.entries(c.doubles).filter(([, v]) => v.length);
    const DOUBLE = { sql: "SQL test double", cds: "CDS test double (dependencies)", tdf: "Test Double Framework", fm: "Function module double", bo: "RAP BO test double" };
    const methods = c.methods.filter((m) => m.forTesting);
    return '<div class="card" id="' + testAnchor(c.id) + '"><div class="head"><h2>' + esc(c.name) + '</h2>' +
      '<span class="desc">' + (c.local ? 'local in ' + esc(c.owner) : 'global') + (c.description ? ' · ' + esc(c.description) : '') + '</span>' +
      (c.riskLevel ? chip("RISK LEVEL " + c.riskLevel.toUpperCase(), "test") : '') + (c.duration ? chip("DURATION " + c.duration.toUpperCase(), "test") : '') +
      '<a class="chip muted" href="#' + ooAnchor(c.id) + '">class details</a>' + openChip(c.file, c.line) + '</div>' +
      meta([
        ["Tests", c.tests.map((t) => (t.kind === "class" ? ooRef(t.name) : t.kind === "ddic" ? ref(t.name) : '<span class="mono">' + esc(t.name) + '</span>') +
          ' <span class="dir">(' + esc(t.reason) + ')</span>').join("<br>")],
        ["Concepts", c.concepts.length ? '<div class="chips">' + conceptChips(c) + '</div>' : ""],
        ...doubles.map(([k, v]) => [DOUBLE[k], v.map((n) => ref(n)).join(", ")]),
        ["Test methods", methods.map((m) => srcLink(m.file, m.line, m.name)).join(", ")]
      ]) +
      data.map(([d, i]) => '<div class="tdata" id="td-' + i + '"><div class="line"><span class="chip c-test">' + esc(d.env) + '</span>' +
        (d.table ? ref(d.table) : '<span class="empty">unknown table</span>') +
        '<span class="sub">in <span class="mono">' + esc(d.method) + '</span>' + (d.variable ? ' · <span class="mono">' + esc(d.variable) + '</span>' : '') + '</span>' +
        '<span>' + rowsLabel(d) + '</span>' +
        srcLink(d.file, d.line) + (d.valueLine && d.valueLine !== d.line ? ' <span class="sub">values at ' + srcLink(d.file, d.valueLine, "line " + d.valueLine) + '</span>' : '') +
        '</div>' + dataTable(d) + '</div>').join("") +
      '</div>';
  }).join("");
  el.innerHTML = overview + '<h2 class="group">Test classes (' + testClasses.length + ')</h2>' + cards;
}

function renderAll() {
  renderOverview();
  renderDb();
  renderTests();
  renderClasses();
}
renderAll();
showTab((location.hash || "#overview").slice(1));
</script>
</body>
</html>
`;
}
