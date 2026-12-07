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
//   - architecture: C4 component diagram (level 3), CRUD matrix, public methods x T100 messages x tests,
//     and findings detected from the model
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
  { id: "tdprovider", label: "Test data provider", short: "test data", cat: "test", when: (c, f) => f.tdProvider },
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
// key of a test data row's source position {file, line}; not a field, never shown as a column
const SRC = "@src";
// names of test data feeder classes
const TD_PROVIDER_NAME = /(^|_)(TD|TEST_?DATA|TESTDATA|FEEDER|DATA_?PROVIDER|DATA_?FACTORY|DATA_?BUILDER|MOTHER)(_|$)/i;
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
const messageTexts = collectMessageTexts();
const testCases = collectTestCases();
const testDataTables = collectTestDataTables();
const objects = collectObjects();
const dclEntities = collectAccessControlledEntities();
const tryContext = collectTryContext();
const callGraph = collectCallGraph();
const raiseSites = collectRaiseSites();
const messageModel = collectMessages();
const crud = collectCrud();
const components = collectComponents();
const findings = collectFindings();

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
  testData,
  testCases,
  testDataTables,
  components,
  crud,
  messages: messageModel,
  findings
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
  `${authChecks.length} authorization check(s), ${components.elements.length} component(s), ` +
  `${messageModel.catalog.length} message(s), ${findings.length} finding(s) from ${sourceDir}/` +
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
    const def = safe(() => (p.getParameterDefault(x.getName()) || p.getParameterDefault(x.getName().toUpperCase()))?.concatTokens(), undefined);
    params.push({
      name: x.getName(), direction, type: typeText(x.getType()),
      optional: optional.has(x.getName().toUpperCase()) || !!def,
      ...(def ? { default: def } : {})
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
  // (configure_call( )->returning( )) or, in test code, writes with Open SQL. Rows that come from
  // a method (a helper method of the test class or a test data feeder class) are taken from that
  // method, with the call's arguments in place of its parameters, see providerRows()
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
      if (!/^VALUE\b/i.test(arg) && !parseCall(arg)) arg = arg.replace(/\s+[\w-]+\s*=.*$/, ""); // further named parameters
      const rtype = typeText(variableType(it, receiver));
      env = (TEST_ENVIRONMENT.find(([re]) => re.test(rtype)) || TEST_ENVIRONMENT.find(([re]) => re.test(receiver)) || [, "test double"])[1];
    } else if (it.st.get() instanceof S.InsertDatabase || it.st.get() instanceof S.ModifyDatabase) {
      table = it.st.findFirstExpression(abaplint.Expressions.DatabaseTable)?.concatTokens().toUpperCase() ?? "";
      arg = it.code.match(/\b(?:FROM(?: TABLE)?|VALUES)\s+@?(VALUE\b.*|[\w>-]+(?:=>[\w]+)?(?:\(.*\))?)/i)?.[1] ?? "";
      env = "Open SQL " + (it.st.get() instanceof S.InsertDatabase ? "INSERT" : "MODIFY");
      if (!arg) return;
    } else return;

    let sources = [];
    let builtElsewhere = false;
    let variable = "";
    let direct;
    if (/^VALUE\b/i.test(arg)) {
      sources = [it];
      const t = arg.match(/^VALUE\s+([\w/]+(?:=>\w+)?)\s*\(/i)?.[1];
      if (t && t !== "#" && !table) table = rowTypeName(t, it);
    } else if ((direct = providerRows(arg, it))) {
      // insert_test_data( zcl_x_td=>rows( ) ): the rows come straight from a method
      if (!table) table = rowTypeName(direct.type, direct.at);
    } else {
      variable = arg.replace(/^me->/i, "");
      ({ sources, builtElsewhere } = valueSources(index, variable));
      if (!table) table = tableOfVariable(it, variable);
    }
    const { rows, fields, generated, providers } = direct
      ? { ...direct, fields: fieldsOf(direct.rows) }
      : valueRows(sources);
    if (variable && sources.length) applyFieldChanges(rows, variable, code.indexOf(sources[sources.length - 1]), index);
    if (!table) table = providers.map((p) => p.table).find(Boolean) || "";
    withConstants(rows, it.classId);
    const kept = rows.slice(0, 50);
    result.push({
      env, receiver, variable, table, rows: kept.map(stripSrc), rowCount: rows.length, fields: fieldsOf(rows), generated,
      // where each row is written in the code: the VALUE line, the call of a provider method, ...
      rowSources: kept.map((r) => r[SRC] || { file: it.file.getFilename(), line: it.line }),
      builtElsewhere: builtElsewhere || (!rows.length && !generated),
      providers: uniqueProviders(providers),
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
  // a table type of the model stands for its row type; class=>type is looked up in the class,
  // a plain name first in the types of the class the statement belongs to (TYPES tt_rows TYPE ... TABLE OF x)
  const n = String(name || "").toUpperCase().replace(/^(?:(?:STANDARD|SORTED|HASHED) )?TABLE OF /, "");
  const rowOf = (t) => String(t).toUpperCase().replace(/^(?:(?:STANDARD|SORTED|HASHED) )?TABLE OF /, "");
  const [owner, local] = n.split("=>");
  if (local) {
    const c = findOO(owner, it?.obj.getName() ?? "");
    const row = rowOf(c?.types.find((x) => x.name.toUpperCase() === local)?.type ?? "");
    return /^[\w/]+$/.test(row) ? rowTypeName(row) : n;
  }
  const own = it && ooById.get(it.classId)?.types.find((x) => x.name.toUpperCase() === n);
  if (own) {
    const row = rowOf(own.type);
    if (/^[\w/]+(=>\w+)?$/.test(row) && row !== n) return rowTypeName(row, it);
  }
  return tableTypes.find((t) => t.name === n)?.rowType || n;
}

function tableOfVariable(it, variable) {
  // row type of the internal table, from abaplint's scope, else from its DATA declaration
  const type = variableType(it, variable);
  const row = type && type.constructor?.name === "TableType" ? type.getRowType() : type;
  const name = row ? typeText(row) : "";
  if (/^[\w/]+$/.test(name) && !/^(VOID|ANY|DATA)$/i.test(name)) return rowTypeName(name, it);
  const re = new RegExp("\\b" + escapeRe(variable) + " TYPE (?:(?:STANDARD|SORTED|HASHED) )?(?:TABLE OF )?([\\w/]+(?:=>\\w+)?)", "i");
  for (const x of code) {
    if (x.classId !== it.classId || x.file !== it.file) continue;
    const m = x.code.match(re);
    if (m) return rowTypeName(m[1], x);
  }
  return "";
}

function valueSources(index, variable, depth = 0) {
  // statements that fill the variable before the call: the last "var = VALUE #( ... )" or
  // "var = method( ... )" in the same method plus later APPEND/INSERT VALUE ... (or method( ... ))
  // TO var; else the last such assignment in the class.
  // "var = CORRESPONDING #( other )" and "var = other" are followed to other (twice at most).
  const it = code[index];
  const v = escapeRe(variable);
  const assign = new RegExp("^(?:DATA\\()?(?:me->)?" + v + "\\)? = (.*)$", "i");
  const append = new RegExp("^(?:APPEND|INSERT) (VALUE\\b.*|.+\\)) (?:TO|INTO TABLE|INTO) (?:me->)?" + v + "$", "i");
  const clear = new RegExp("^(?:CLEAR|FREE|REFRESH) (?:me->)?" + v + "$", "i");
  const isSource = (rhs, x) => /^VALUE\b/i.test(rhs) || !!resolveMethod(rhs, x);
  const found = [];
  for (let j = index - 1; j >= 0; j--) {
    const x = code[j];
    if (x.file !== it.file || x.classId !== it.classId || x.method !== it.method) break;
    const a = x.code.match(assign);
    if (a) {
      if (isSource(a[1], x)) {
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
    const ap = x.code.match(append);
    if (ap && isSource(ap[1], x)) found.unshift(x);
    else if (clear.test(x.code)) return { sources: found, builtElsewhere: false };
  }
  if (found.length) return { sources: found, builtElsewhere: false };
  // filled in another method, e.g. in setup or class_setup
  for (let j = code.length - 1; j >= 0; j--) {
    const x = code[j];
    if (x.file !== it.file || x.classId !== it.classId) continue;
    const a = x.code.match(assign);
    if (a && isSource(a[1], x)) return { sources: [x], builtElsewhere: false };
  }
  return { sources: [], builtElsewhere: true };
}

function applyFieldChanges(rows, variable, from, to) {
  // "lt_rows[ 3 ]-org_type = x." between filling the table and inserting it
  if (from < 0) return;
  const re = new RegExp("^(?:me->)?" + escapeRe(variable) + "\\[ (\\d+) \\]-([\\w-]+) = (.*)$", "i");
  for (let j = from + 1; j < to; j++) {
    const m = code[j].code.match(re);
    if (m && rows[Number(m[1]) - 1]) rows[Number(m[1]) - 1][m[2].toLowerCase()] = shorten(m[3]);
  }
}

function fieldsOf(rows) {
  return [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => k !== SRC);
}

function shorten(v) {
  return v.length > 80 ? v.slice(0, 77) + "..." : v;
}

function valueRows(sources, depth = 0) {
  // rows of VALUE #( f = v ( a = 1 b = 2 ) ( ... ) ): top-level assignments are defaults for each row.
  // A row that is a method call ( row( ... ) ) or a variable filled by one is replaced by the rows
  // of that method. A source without VALUE is "var = method( ... )" or "APPEND method( ... ) TO var".
  const E = abaplint.Expressions;
  const rows = [];
  const providers = [];
  let generated = false;
  const pairs = (nodes) => {
    const row = {};
    for (const n of nodes) {
      if (n.get() instanceof E.FieldAssignment) {
        const k = n.findDirectExpression(E.FieldSub)?.concatTokens().toLowerCase() ?? "";
        const v = n.findDirectExpression(E.Source)?.concatTokens() ?? "";
        if (k) row[k] = shorten(v);
      } else if (n.get() instanceof E.Source) row.table_line = n.concatTokens();
    }
    return row;
  };
  const fromMethod = (expr, it, at) => {
    // at: where the call is written; a single row returned by the method is defined there
    const sub = providerRows(expr, it, depth);
    if (!sub) return false;
    if (at && sub.rows.length === 1) sub.rows[0] = { ...sub.rows[0], [SRC]: at };
    rows.push(...sub.rows);
    providers.push(...sub.providers);
    generated = generated || sub.generated;
    return true;
  };
  for (const it of sources) {
    const vb = it.st.findFirstExpression(E.ValueBody);
    if (!vb) {
      const rhs = it.code.match(/^(?:DATA\()?[\w>-]+\)? = (.*)$/i)?.[1] ?? it.code.match(/^(?:APPEND|INSERT) (.+) (?:TO|INTO TABLE|INTO) [\w>-]+$/i)?.[1];
      if (rhs) fromMethod(rhs, it, srcOf(it));
      continue;
    }
    const children = vb.getChildren();
    if (vb.findDirectExpression(E.For)) generated = true;
    const defaults = pairs(children.filter((c) => c.get() instanceof E.FieldAssignment));
    const lines = children.filter((c) => c.get() instanceof E.ValueBodyLine);
    if (!lines.length && Object.keys(defaults).length) rows.push({ ...defaults, [SRC]: srcOf(it) });
    for (const l of lines) {
      const at = { file: it.file.getFilename(), line: l.getFirstToken().getStart().getRow() };
      const row = { ...defaults, ...pairs(l.getChildren()) };
      const keys = Object.keys(row);
      if (keys.length === 1 && keys[0] === "table_line") {
        // ( row( ... ) ) or ( ls_row ) with "DATA(ls_row) = row( ... )" before
        let expr = row.table_line;
        let where = at;
        if (/^[a-z_][\w]*$/i.test(expr)) {
          const a = assignedCall(code.indexOf(it), expr);
          if (a) { expr = a.expr; where = srcOf(a.it); }
        }
        if (fromMethod(expr, it, where)) continue;
      }
      rows.push({ ...row, [SRC]: at });
    }
  }
  return { rows, fields: fieldsOf(rows), generated, providers };
}

function assignedCall(index, variable) {
  // right-hand side of the last "DATA(var) = method( ... )" before the statement, in the same method
  if (index < 0) return undefined;
  const it = code[index];
  const re = new RegExp("^(?:DATA\\()?" + escapeRe(variable) + "\\)? = (.*)$", "i");
  for (let j = index - 1; j >= 0; j--) {
    const x = code[j];
    if (x.file !== it.file || x.classId !== it.classId || x.method !== it.method) break;
    const m = x.code.match(re);
    if (m) return { expr: m[1], it: x };
  }
  return undefined;
}

function srcOf(it) {
  return { file: it.file.getFilename(), line: it.line };
}
function stripSrc(row) {
  const { [SRC]: _, ...rest } = row;
  return rest;
}

// ---- test data providers -------------------------------------------------------------------

function parseCall(expr) {
  // "row( a = 1 )", "zcl_x_td=>rows( )", "lo_td->rows( 3 )", "me->row( ... )"
  const m = String(expr || "").trim().match(/^(?:([\w/]+)(=>|->))?(\w+)\(\s*(.*?)\s*\)$/s);
  if (!m) return undefined;
  return { receiver: m[1] || "", arrow: m[2] || "", method: m[3], args: m[4].replace(/^EXPORTING\s+/i, "") };
}

function splitArgs(s) {
  // "a = 1 b = VALUE #( x = 2 )" -> [["a", "1"], ["b", "VALUE #( x = 2 )"]]; one unnamed argument -> [["", s]]
  s = s.trim();
  if (!s) return [];
  const cuts = [];
  let depth = 0, quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === "`" || ch === "|") { quote = ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (depth === 0 && (i === 0 || s[i - 1] === " ")) {
      const m = s.slice(i).match(/^([\w~]+) = /);
      if (m) cuts.push([i, m[1], i + m[0].length]);
    }
  }
  if (!cuts.length || cuts[0][0] !== 0) return [["", s]];
  return cuts.map(([, name, from], k) => [name, s.slice(from, k + 1 < cuts.length ? cuts[k + 1][0] : s.length).trim()]);
}

function resolveMethod(expr, it) {
  // the method of the model a call expression names, with the class that implements it
  const call = parseCall(expr);
  if (!call) return undefined;
  const ownerName = it.obj.getName();
  let cls;
  if (!call.receiver || /^me$/i.test(call.receiver)) cls = ooById.get(it.classId);
  else if (call.arrow === "=>") cls = findOO(call.receiver, ownerName);
  else cls = findOO(typeText(variableType(it, call.receiver)), ownerName);
  for (let n = 0; cls && n < 5; n++) {
    const method = cls.methods.find((m) => m.name.toUpperCase() === call.method.toUpperCase());
    if (method) {
      const ret = method.params.find((p) => p.direction === "returning");
      return ret ? { call, cls, method, ret } : undefined;
    }
    cls = findOO(cls.superClass, cls.owner);
  }
  return undefined;
}

function providerRows(expr, it, depth = 0) {
  // rows a method returns: "r = VALUE #( ... )", "r-field = x", "APPEND VALUE #( ... ) TO r",
  // "r = other( ... )"; importing parameters are replaced by the call's arguments or their DEFAULT.
  // DO n TIMES with a literal n repeats the rows with sy-index = 1..n.
  if (depth > 2) return undefined;
  const target = resolveMethod(expr, it);
  if (!target) return undefined;
  const { call, cls, method, ret } = target;
  const body = code.filter((x) => x.classId === cls.id && x.method.toUpperCase() === method.name.toUpperCase());
  if (!body.length) return undefined;

  const importing = method.params.filter((p) => p.direction === "importing");
  const values = new Map();
  for (const [name, value] of splitArgs(call.args)) {
    const p = name ? importing.find((x) => x.name.toUpperCase() === name.toUpperCase())
      : importing.find((x) => !x.optional) || importing[0];
    if (p) values.set(p.name.toLowerCase(), value);
  }
  for (const p of importing) if (!values.has(p.name.toLowerCase()) && p.default) values.set(p.name.toLowerCase(), p.default);
  const subst = (v) => substitute(v, values);

  const r = escapeRe(ret.name);
  const rows = [];
  const providers = [];
  let generated = false;
  const loops = [];
  const add = (list) => {
    // rows added inside DO n TIMES: n copies with sy-index replaced, or one row and "generated"
    const loop = loops[loops.length - 1];
    if (!loop) { rows.push(...list); return; }
    const n = Number(subst(loop.match(/^DO (\S+) TIMES$/i)?.[1] ?? ""));
    if (Number.isInteger(n) && n > 0 && n <= 50) {
      for (let i = 1; i <= n; i++) {
        rows.push(...list.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) =>
          [k, k === SRC ? v : normalize(v.replace(/\{ sy-index \}/gi, String(i)).replace(/\bsy-index\b/gi, String(i)))]))));
      }
    } else {
      generated = true;
      rows.push(...list);
    }
  };
  const sub = (rhs, x) => {
    const s = valueRows([{ ...x, code: "r = " + rhs }], depth + 1);
    providers.push(...s.providers);
    generated = generated || s.generated;
    return s.rows;
  };
  for (const x of body) {
    const s = x.code;
    let m;
    if (/^(DO|WHILE|LOOP)\b/i.test(s)) { loops.push(s); continue; }
    if (/^(ENDDO|ENDWHILE|ENDLOOP)$/i.test(s)) { loops.pop(); continue; }
    if ((m = s.match(new RegExp("^" + r + " = (.*)$", "i")))) {
      rows.length = 0;
      if (/^VALUE\b/i.test(m[1])) {
        const v = valueRows([x], depth + 1);
        providers.push(...v.providers);
        generated = generated || v.generated;
        add(v.rows);
      } else add(sub(m[1], x));
    } else if ((m = s.match(new RegExp("^" + r + "\\[ (\\d+) \\]-([\\w-]+) = (.*)$", "i")))) {
      if (rows[Number(m[1]) - 1]) rows[Number(m[1]) - 1][m[2].toLowerCase()] = m[3];
    } else if ((m = s.match(new RegExp("^" + r + "-([\\w-]+) = (.*)$", "i")))) {
      if (!rows.length) rows.push({ [SRC]: srcOf(x) });
      rows[rows.length - 1][m[1].toLowerCase()] = m[2];
    } else if ((m = s.match(new RegExp("^(?:APPEND|INSERT) (.+) (?:TO|INTO TABLE|INTO) " + r + "$", "i")))) {
      if (/^VALUE\b/i.test(m[1])) {
        const v = valueRows([x], depth + 1);
        providers.push(...v.providers);
        add(v.rows);
      } else add(sub(m[1], x));
    }
  }
  const resolved = withConstants(rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, k === SRC ? v : shorten(subst(v))]))), cls.id);
  return {
    rows: resolved, generated, type: ret.type, at: body[0],
    providers: [{
      classId: cls.id, className: cls.name, owner: cls.owner, local: cls.local, forTesting: cls.forTesting,
      sameClass: cls.id === it.classId, method: method.name, returns: ret.type,
      table: rowTypeName(ret.type, body[0]), file: method.file, line: method.line
    }, ...providers]
  };
}

function withConstants(rows, classId) {
  // a value that is a constant of the class (co_status) shows the constant's value ('A')
  const constantCache = withConstants.cache || (withConstants.cache = new Map()); // module code runs before this declaration
  if (!constantCache.has(classId)) {
    const map = new Map();
    for (const x of code) {
      if (x.classId !== classId) continue;
      const m = x.code.match(/^CONSTANTS:? ([\w]+) TYPE [\w/=>-]+ VALUE (.+)$/i);
      if (m && !/^IS INITIAL$/i.test(m[2])) map.set(m[1].toUpperCase(), m[2].replace(/\s*,$/, ""));
    }
    constantCache.set(classId, map);
  }
  const map = constantCache.get(classId);
  if (!map.size) return rows;
  for (const row of rows) for (const k of Object.keys(row)) {
    const c = map.get(String(row[k]).toUpperCase());
    if (c) row[k] = c;
  }
  return rows;
}

function substitute(v, values) {
  // parameters in a value: '{ iv_org }' in a string template takes a literal's text, else the argument
  let out = String(v);
  for (const [name, value] of values) {
    const lit = value.match(/^'(.*)'$|^`(.*)`$/s);
    if (lit) out = out.replace(new RegExp("\\{ " + escapeRe(name) + " \\}", "gi"), lit[1] ?? lit[2]);
    out = out.replace(new RegExp("(^|[^\\w>~-])" + escapeRe(name) + "(?![\\w(])", "gi"), (_, pre) => pre + value);
  }
  return normalize(out);
}

function normalize(v) {
  // |file.txt| without embedded expressions reads better as 'file.txt'
  const t = v.match(/^\|([^{}|]*)\|$/);
  return t ? "'" + t[1] + "'" : v;
}

function uniqueProviders(list) {
  const seen = new Set();
  return list.filter((p) => {
    const k = p.classId + "->" + p.method.toUpperCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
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
      // a test data feeder: another class takes test data rows from its methods, or a test-only
      // class without test methods named like one (ZCL_X_TD, LCL_TEST_DATA, ZCL_X_FEEDER, ...)
      tdProvider: testData.some((d) => d.classId !== c.id && d.providers.some((p) => p.classId === c.id)) ||
        (c.forTesting && !c.methods.some((m) => m.forTesting) && TD_PROVIDER_NAME.test(c.name)),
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

function collectTestDataTables() {
  // test data per database table: equal rows of all tests merged into one list, each row with the
  // places it is written in the code and the tests that insert it. Every transparent table of the
  // model is listed, also without test data. Sets the row numbers (rowRefs) on each test data set.
  const caseOf = new Map();
  for (const t of testCases) for (const i of t.testData) caseOf.set(i, t);
  const where = (src) => {
    // "class=>method" or "class->method" around a source line
    let hit;
    for (const x of code) if (x.file.getFilename() === src.file && x.line <= src.line && x.classId) hit = x;
    const c = hit && ooById.get(hit.classId);
    return c ? c.name + (c.global ? "=>" : "->") + hit.method.toLowerCase() : src.file;
  };
  const isDb = (t) => t.tabclass !== "INTTAB" && t.tabclass !== "APPEND";
  const names = [...new Set([
    ...tables.filter(isDb).map((t) => t.name), ...views.map((v) => v.name), ...cdsViews.map((c) => c.name),
    ...testData.map((d) => d.table || "")
  ])].filter((n) => n || testData.some((d) => !d.table));
  return names.map((name) => {
    const sets = testData.map((d, i) => [d, i]).filter(([d]) => (d.table || "") === name);
    const ddic = tables.find((t) => t.name === name) || views.find((t) => t.name === name) || cdsViews.find((t) => t.name === name);
    const ddicFields = (ddic?.fields || ddic?.elements || []).map((f) => String(f.name || f.alias || "").toLowerCase()).filter(Boolean);
    const used = new Set(sets.flatMap(([d]) => d.fields));
    const fields = [...ddicFields.filter((f) => used.has(f)), ...[...used].filter((f) => !ddicFields.includes(f))];
    const rows = [];
    const byKey = new Map();
    for (const [d, i] of sets) {
      d.rowRefs = [];
      d.rows.forEach((r, k) => {
        const key = fields.map((f) => r[f] ?? "").join("\u0001");
        let row = byKey.get(key);
        if (!row) {
          row = { no: rows.length + 1, values: Object.fromEntries(fields.filter((f) => r[f] !== undefined).map((f) => [f, r[f]])), sources: [], users: [] };
          byKey.set(key, row);
          rows.push(row);
        }
        const src = d.rowSources[k];
        if (src && !row.sources.some((x) => x.file === src.file && x.line === src.line)) row.sources.push({ ...src, where: where(src) });
        if (!row.users.some((u) => u.set === i)) {
          const t = caseOf.get(i);
          row.users.push({ set: i, testCase: t ? t.no : 0, classId: d.classId, className: d.className, method: d.method, file: d.file, line: d.line });
        }
        d.rowRefs.push(row.no);
      });
    }
    // where to add rows: the provider methods the tests call, else the statement that inserts inline
    const definedIn = [];
    for (const [d] of sets) {
      const p = d.providers[0];
      const place = p ? { label: p.className.toLowerCase() + (p.local ? "->" : "=>") + p.method.toLowerCase() + "( )", file: p.file, line: p.line, provider: true }
        : { label: d.className + "->" + d.method + " (inline)", file: d.file, line: d.valueLine || d.line, provider: false };
      if (!definedIn.some((x) => x.label === place.label)) definedIn.push(place);
    }
    return {
      table: name, kind: ddic ? (tables.includes(ddic) ? "table" : views.includes(ddic) ? "DDIC view" : "CDS view") : "",
      description: ddic?.description || "", fields, rows, sets: sets.map(([, i]) => i), definedIn
    };
  });
}

function collectTestCases() {
  // one entry per test method: what it calls of the code under test, why (ABAP Doc of the test
  // method or the comment it starts with), how (test doubles, fixture, test data, assertions,
  // expected exception) and a short description from its name
  const messages = messageTexts;
  const result = [];
  const raw = new Map();
  const lines = (file) => {
    if (!raw.has(file)) {
      const f = reg.getObjects().flatMap((o) => o.getFiles()).find((x) => x.getFilename() === file);
      raw.set(file, f ? f.getRaw().split(/\r?\n/) : []);
    }
    return raw.get(file);
  };
  const DOUBLE = { sql: "SQL test double", cds: "CDS test double", tdf: "TDF double", fm: "function module double", bo: "RAP BO double" };
  for (const c of classes) {
    if (!c.forTesting || !c.methods.some((m) => m.forTesting)) continue;
    const statements = code.filter((it) => it.classId === c.id);
    const inMethod = (name) => statements.filter((it) => it.method.toUpperCase() === name.toUpperCase());
    // code under test: attributes and static calls of production classes/interfaces of the model
    const prodType = (t) => { const o = findOO(t, c.owner); return o && !o.forTesting ? o : undefined; };
    const receivers = new Map(c.attributes.filter((a) => prodType(a.type)).map((a) => [a.name.toUpperCase(), prodType(a.type)]));
    // fixture: setup/class_setup and the doubles it creates
    const fixtureCode = [...inMethod("setup"), ...inMethod("class_setup")];
    const localDoubles = [...new Set(fixtureCode.flatMap((it) => [...it.code.matchAll(/\bNEW ([\w/]+)\(/gi)].map((m) => findOO(m[1], c.owner)))
      .filter((o) => o && o.forTesting && !o.methods.some((m) => m.forTesting)).map((o) => o.name))];
    const fixture = [
      ...Object.entries(c.doubles).filter(([k, v]) => v.length && k !== "tdf").map(([k, v]) => DOUBLE[k] + " " + v.join(", ")),
      ...localDoubles.map((n) => "local double " + n)
    ];
    const msgClass = [...messages.keys()].find((n) => statements.some((it) => it.code.toUpperCase().includes("'" + n + "'")));
    const msgOf = (it) => [...it.code.matchAll(/\w*msgno\s*=\s*'(\d+)'/gi)].map((m) => m[1].padStart(3, "0"));

    for (const m of c.methods.filter((x) => x.forTesting)) {
      const body = inMethod(m.name);
      // what: methods of the code under test it calls
      const calls = new Map();
      const addCall = (o, name) => {
        if (!o.methods.some((x) => x.name.toUpperCase() === name.toUpperCase()) && !o.interfaces.length) return;
        if (!calls.has(o.id)) calls.set(o.id, new Set());
        calls.get(o.id).add(name.toLowerCase());
      };
      const locals = new Map();
      for (const it of body) {
        const n = it.code.match(/^(?:DATA\()?(\w+)\)? = NEW ([\w/]+)\(/i);
        if (n && prodType(n[2])) locals.set(n[1].toUpperCase(), prodType(n[2]));
        for (const x of it.code.matchAll(/\b([\w/]+)(->|=>)(\w+)\(/g)) {
          const o = x[2] === "->" ? (receivers.get(x[1].replace(/^me$/i, "").toUpperCase()) || locals.get(x[1].toUpperCase()))
            : prodType(x[1]);
          if (o) addCall(o, x[3]);
        }
      }
      const what = [...calls].map(([id, names]) => ({ id, name: ooById.get(id).name, methods: [...names] }));

      // why: ABAP Doc of the declaration, else the comment the implementation starts with
      const src = lines(m.file);
      const decl = src.findIndex((l) => new RegExp("^\\s*(?:CLASS-)?METHODS:?\\s+" + escapeRe(m.name) + "\\b", "i").test(l));
      const doc = [];
      for (let i = decl - 1; decl > 0 && i >= 0 && /^\s*"!/.test(src[i]); i--) doc.unshift(src[i].replace(/^\s*"!\s?/, "").trim());
      let lead = [];
      for (let i = m.line; i < src.length && i < m.line + 3; i++) {
        const l = src[i].trim();
        if (/^"(?!!)/.test(l)) lead.push(l.replace(/^"\s?/, ""));
        else if (/^\*/.test(l)) lead.push(l.replace(/^\*\s?/, ""));
        else if (lead.length || l) break;
      }
      const why = doc.filter((l) => !/^@/.test(l)).join(" ").replace(/<[^>]+>/g, "").trim() || lead.join(" ");

      // how: fixture, doubles and test data of the method, expected exception, assertions
      const data = testData.map((d, i) => [d, i]).filter(([d]) => d.classId === c.id && d.method.toUpperCase() === m.name.toUpperCase());
      const tdf = [...new Set(body.flatMap((it) => /\bCL_ABAP_TESTDOUBLE=>CREATE\b/i.test(it.code) ? [...it.code.matchAll(/'([^']+)'/g)].map((x) => x[1].toUpperCase()) : []))];
      const sql = [...new Set(sqlUsage.filter((u) => u.classId === c.id && u.method.toUpperCase() === m.name.toUpperCase() && u.operation !== "SELECT").map((u) => u.operation + " " + u.table))];
      const asserts = body.reduce((n, it) => n + (it.code.match(/\bcl_abap_unit_assert=>(?!fail\b)\w+\(/gi) || []).length, 0) +
        body.filter((it) => c.methods.some((x) => !x.forTesting && /^assert/i.test(x.name) && new RegExp("^(?:me->)?" + x.name + "\\(", "i").test(it.code))).length;
      const failAt = body.findIndex((it) => /\bcl_abap_unit_assert=>fail\(/i.test(it.code));
      const caught = failAt >= 0 ? body.slice(failAt).map((it) => it.code.match(/^CATCH ([\w/ ]+?)(?: INTO .*)?$/i)?.[1]).find(Boolean) : undefined;
      const msgnos = failAt >= 0 ? body.slice(failAt).flatMap(msgOf) : [];
      const expected = caught ? {
        exception: caught.toUpperCase(),
        messages: msgnos.map((no) => ({ no, text: msgClass ? messages.get(msgClass)?.get(no) || "" : "" })), messageClass: msgClass || ""
      } : undefined;
      const how = [
        ...fixture,
        ...tdf.map((n) => "TDF double " + n),
        ...data.map(([d]) => "test data: " + d.rowCount + (d.rowCount === 1 ? " row" : " rows") + (d.table ? " in " + d.table : "") +
          (d.providers.length ? " from " + d.providers[0].className.toLowerCase() + (d.providers[0].sameClass ? "->" : "=>") + d.providers[0].method + "( )" : " inline")),
        ...sql.map((x) => "Open SQL " + x)
      ];
      result.push({
        no: result.length + 1, classId: c.id, className: c.name, owner: c.owner, method: m.name, file: m.file, line: m.line,
        description: m.name.replace(/_+/g, " ").toLowerCase(),
        what, why, how, assertions: asserts, expected, testData: data.map(([, i]) => i),
        riskLevel: c.riskLevel, duration: c.duration
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// architecture: messages, call graph, CRUD matrix, components (C4 level 3), findings
// ---------------------------------------------------------------------------------------------

function collectMessageTexts() {
  // message class -> number -> text, of the message classes in src and the DDIC folders
  const map = new Map();
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "MSAG") continue;
    map.set(obj.getName().toUpperCase(), new Map(safe(() => obj.getMessages(), []).map((m) => [m.getNumber(), m.getMessage()])));
  }
  return map;
}

function collectAccessControlledEntities() {
  // CDS entities a CDS access control (DCLS) grants SELECT on, with or without PFCG_AUTH
  const set = new Set();
  for (const obj of reg.getObjects()) {
    if (obj.getType() !== "DCLS") continue;
    for (const f of obj.getFiles()) for (const m of f.getRaw().matchAll(/grant\s+select\s+on\s+([\w/]+)/gi)) set.add(m[1].toUpperCase());
  }
  return set;
}

// node of the call graph a statement belongs to: "<class id>|<method>" ("ZCL_X|zif_y~read" for an
// interface method), "<FUGR|PROG> <name>|function:<fm>" / "|form:<form>", or "PROG <name>|main"
function nodeOf(it) {
  if (it.classId) return it.method ? it.classId + "|" + it.method.toLowerCase() : "";
  const obj = it.obj.getType() + " " + it.obj.getName().toUpperCase();
  if (it.unit && it.unitName) return obj + "|" + it.unit + ":" + it.unitName.toLowerCase();
  return it.obj.getType() === "PROG" ? obj + "|main" : "";
}

function collectTryContext() {
  // code index -> exception classes caught around the statement: it sits in the body of a TRY
  // (before its first CATCH/CLEANUP) whose CATCH names them
  const caught = new Map();
  const stack = [];
  let scope = "";
  code.forEach((it, i) => {
    const key = it.file.getFilename() + "|" + it.classId + "|" + it.method + "|" + it.unitName;
    if (key !== scope) { stack.length = 0; scope = key; }
    const s = it.code;
    if (/^TRY$/i.test(s)) { stack.push({ body: [], classes: new Set(), inBody: true }); return; }
    const top = stack[stack.length - 1];
    const c = s.match(/^CATCH (?:BEFORE UNWIND )?(.+?)(?: INTO .*)?$/i);
    if (top && c) { top.inBody = false; for (const n of c[1].split(/\s+/)) top.classes.add(n.toUpperCase()); return; }
    if (top && /^CLEANUP\b/i.test(s)) { top.inBody = false; return; }
    if (/^ENDTRY$/i.test(s)) {
      const b = stack.pop();
      if (b) for (const j of b.body) {
        if (!caught.has(j)) caught.set(j, new Set());
        for (const n of b.classes) caught.get(j).add(n);
      }
      return;
    }
    for (const b of stack) if (b.inBody) b.body.push(i);
  });
  return caught;
}

function isCaught(exceptionId, caught) {
  // an exception class is caught by CATCH of itself, one of its superclasses or CX_ROOT
  if (!caught || !caught.length) return false;
  const set = new Set(caught);
  if (set.has("CX_ROOT")) return true;
  let o = ooById.get(exceptionId);
  let name = o ? o.name.toUpperCase() : String(exceptionId).toUpperCase();
  for (let depth = 0; name && depth < 10; depth++) {
    if (set.has(name)) return true;
    if (!o) return false;
    const sup = o.superClass;
    o = sup ? findOO(sup, o.owner) : undefined;
    name = o ? o.name.toUpperCase() : sup;
  }
  return false;
}

function collectCallGraph() {
  // which method, function module or FORM calls which, within the modeled production code:
  // own methods (also through aliases and intf~meth), methods of attributes typed with a class or
  // interface of the model (an interface call reaches every production class implementing it),
  // static calls class=>method( ), CALL FUNCTION and PERFORM. Local variables are not followed.
  // Each edge keeps the exception classes caught around the call (TRY ... CATCH), or null.
  const edges = new Map();
  const tries = tryContext;
  let caughtHere = null;
  const add = (from, to) => {
    if (!from || !to || from === to) return;
    if (!edges.has(from)) edges.set(from, new Map());
    const targets = edges.get(from);
    if (!targets.has(to)) { targets.set(to, caughtHere); return; }
    const prev = targets.get(to);
    // two calls: only what both catch is caught
    targets.set(to, prev && caughtHere ? prev.filter((x) => caughtHere.includes(x)) : null);
  };
  const implemented = new Map(); // class id -> method names with an implementation
  for (const it of code) {
    if (!it.classId || !it.method) continue;
    if (!implemented.has(it.classId)) implemented.set(it.classId, new Set());
    implemented.get(it.classId).add(it.method.toLowerCase());
  }
  const methodNode = (c, name) => {
    let n = String(name).toLowerCase();
    const alias = c.aliases.find((a) => a.name.toLowerCase() === n);
    if (alias) n = alias.component.toLowerCase();
    return implemented.get(c.id)?.has(n) ? c.id + "|" + n : "";
  };
  const targetsOf = (o, name) => {
    if (!o) return [];
    if (o.kind === "class") return [methodNode(o, name)].filter(Boolean);
    return classes.filter((c) => !c.forTesting && c.interfaces.includes(o.name.toUpperCase()) && (o.global || c.owner === o.owner))
      .map((c) => methodNode(c, o.name + "~" + name)).filter(Boolean);
  };
  code.forEach((it, index) => {
    if (it.test) return;
    const from = nodeOf(it);
    if (!from) return;
    caughtHere = tries.has(index) ? [...tries.get(index)].sort() : null;
    const c = it.classId ? ooById.get(it.classId) : undefined;
    const s = it.code;
    if (c) {
      for (const m of s.matchAll(/(?:^|[^\w~>=-])(?:me->)?([a-z_]\w*(?:~\w+)?)\(/gi)) add(from, methodNode(c, m[1]));
      for (const m of s.matchAll(/(?:^|[^\w>-])(?:me->)?(\w+)->(\w+(?:~\w+)?)\(/gi)) {
        const a = c.attributes.find((x) => x.name.toLowerCase() === m[1].toLowerCase());
        if (a) for (const t of targetsOf(findOO(a.type, c.owner), m[2])) add(from, t);
      }
    }
    for (const m of s.matchAll(/(?:^|[^\w>-])([\w/]+)=>(\w+(?:~\w+)?)\(/gi)) {
      const o = findOO(m[1], it.obj.getName());
      if (o && !o.forTesting) for (const t of targetsOf(o, m[2])) add(from, t);
    }
    const fm = s.match(/^CALL FUNCTION '([^']+)'/i);
    if (fm) {
      const g = functionGroups.find((f) => f.modules.some((x) => x.name.toUpperCase() === fm[1].toUpperCase()));
      if (g) add(from, "FUGR " + g.name.toUpperCase() + "|function:" + fm[1].toLowerCase());
    }
    const pf = s.match(/^PERFORM (\w+)/i);
    if (pf && !c) add(from, it.obj.getType() + " " + it.obj.getName().toUpperCase() + "|form:" + pf[1].toLowerCase());
  });
  return edges;
}

function collectRaiseSites() {
  // where production code raises a T100 message: MESSAGE e001(zcl) (also in RAISE EXCEPTION ...
  // MESSAGE), MESSAGE ID 'ZCL' TYPE 'E' NUMBER '001', and the T100 constants of exception classes
  // (textid = zcx_x=>not_found, with msgid/msgno taken from CONSTANTS BEGIN OF not_found)
  const t100 = new Map(); // class id -> constant -> { msgClass, no }
  let current;
  for (const it of code) {
    if (!it.classId) continue;
    const begin = it.code.match(/^CONSTANTS:? BEGIN OF (\w+)/i);
    if (begin) { current = { classId: it.classId, name: begin[1].toUpperCase(), msgClass: "", no: "" }; continue; }
    if (!current || current.classId !== it.classId) continue;
    const id = it.code.match(/^CONSTANTS:? msgid TYPE [\w/]+ VALUE '([^']+)'/i);
    const no = it.code.match(/^CONSTANTS:? msgno TYPE [\w/]+ VALUE '(\d+)'/i);
    if (id) current.msgClass = id[1].toUpperCase();
    if (no) current.no = no[1].padStart(3, "0");
    if (/^CONSTANTS:? END OF\b/i.test(it.code)) {
      if (current.msgClass && current.no) {
        if (!t100.has(current.classId)) t100.set(current.classId, new Map());
        t100.get(current.classId).set(current.name, { msgClass: current.msgClass, no: current.no });
      }
      current = undefined;
    }
  }
  const sites = [];
  for (const [index, it] of code.entries()) {
    if (it.test) continue;
    const s = it.code;
    const found = [];
    for (const m of s.matchAll(/\bMESSAGE ([EIWSAX])(\d{3})\s*\(\s*([\w/]+)\s*\)/gi)) {
      found.push({ msgClass: m[3].toUpperCase(), no: m[2], type: m[1].toUpperCase(), kind: "MESSAGE" });
    }
    for (const m of s.matchAll(/\bMESSAGE ID '([^']+)' TYPE '?([EIWSAX])'? NUMBER '?(\d{1,3})'?/gi)) {
      found.push({ msgClass: m[1].toUpperCase(), no: m[3].padStart(3, "0"), type: m[2].toUpperCase(), kind: "MESSAGE ID" });
    }
    if (/^RAISE\b|\btextid\s*=|\bNEW [\w/]*CX_/i.test(s)) {
      for (const m of s.matchAll(/([\w/]+)=>(\w+)\b(?!\()/g)) {
        const o = findOO(m[1], it.obj.getName());
        const k = o && t100.get(o.id)?.get(m[2].toUpperCase());
        if (k) found.push({ ...k, type: "E", kind: "textid " + o.name.toLowerCase() + "=>" + m[2].toLowerCase() });
      }
    }
    if (!found.length) continue;
    const raised = s.match(/^RAISE (?:RESUMABLE )?EXCEPTION (?:TYPE |NEW )?([\w/]+)/i)?.[1];
    const exception = raised ? findOO(raised, it.obj.getName()) : undefined;
    // raised inside a TRY of the same method that catches it: does not leave the method
    const handled = !!exception && isCaught(exception.id, [...(tryContext.get(index) || [])]);
    for (const f of found) sites.push({ ...f, exception: exception ? exception.id : "", handled, node: nodeOf(it), ...place(it) });
  }
  return sites;
}

function collectMessages() {
  // the T100 messages of the project with where they are raised, which public methods can reach
  // them through the call graph, and which tests expect them; plus one row per public method
  // (methods of global interfaces, public methods of global classes, function modules)
  const sitesByNode = new Map();
  raiseSites.forEach((s, i) => {
    if (!sitesByNode.has(s.node)) sitesByNode.set(s.node, []);
    sitesByNode.get(s.node).push(i);
  });
  // raise sites a method reaches; an exception caught on the way (TRY ... CATCH around a call) stops there
  const reach = (starts) => {
    const seen = new Set();
    const out = new Set();
    const stack = starts.map((n) => [n, []]);
    while (stack.length) {
      const [n, caught] = stack.pop();
      const k = n + "#" + caught.join(",");
      if (seen.has(k)) continue;
      seen.add(k);
      for (const i of sitesByNode.get(n) || []) {
        const s = raiseSites[i];
        if (!s.handled && !(s.exception && isCaught(s.exception, caught))) out.add(i);
      }
      for (const [t, c] of callGraph.get(n) || []) stack.push([t, c ? [...new Set([...caught, ...c])].sort() : caught]);
    }
    return out;
  };
  const isException = (c) => (c.concepts || []).some((x) => x.id === "exception");
  const apis = [];
  for (const i of interfaces) {
    if (!i.global || i.forTesting) continue;
    const impls = classes.filter((c) => !c.forTesting && c.interfaces.includes(i.name.toUpperCase()));
    for (const m of i.methods) {
      apis.push({ key: i.id + "~" + m.name.toLowerCase(), id: i.id, name: i.name, method: m.name.toLowerCase(), kind: "interface", file: m.file, line: m.line,
        nodes: impls.map((c) => c.id + "|" + i.name.toLowerCase() + "~" + m.name.toLowerCase()) });
    }
  }
  for (const c of classes) {
    if (!c.global || c.forTesting || isException(c)) continue;
    for (const m of c.methods) {
      if (m.visibility !== "public" || m.forTesting || /^(CLASS_)?CONSTRUCTOR$/i.test(m.name)) continue;
      apis.push({ key: c.id + "~" + m.name.toLowerCase(), id: c.id, name: c.name, method: m.name.toLowerCase(), kind: "class", file: m.file, line: m.line,
        nodes: [c.id + "|" + m.name.toLowerCase()] });
    }
  }
  for (const g of functionGroups) {
    for (const fm of g.modules) {
      apis.push({ key: "FUGR " + g.name.toUpperCase() + "~" + fm.name.toLowerCase(), id: g.name.toUpperCase(), name: g.name, method: fm.name.toLowerCase(),
        kind: "function module", file: fm.file, line: fm.line || 1, nodes: ["FUGR " + g.name.toUpperCase() + "|function:" + fm.name.toLowerCase()] });
    }
  }

  const catalog = new Map();
  const entry = (cls, no) => {
    const k = cls + " " + no;
    if (!catalog.has(k)) {
      const texts = messageTexts.get(cls);
      catalog.set(k, { key: k, msgClass: cls, no, text: texts?.get(no) ?? "", defined: !!texts?.has(no), raisedAt: [], apis: [], tests: [] });
    }
    return catalog.get(k);
  };
  for (const [cls, texts] of messageTexts) {
    const obj = reg.getObject("MSAG", cls);
    if (obj && isModeled(obj)) for (const no of texts.keys()) entry(cls, no);
  }
  raiseSites.forEach((s, i) => entry(s.msgClass, s.no).raisedAt.push(i));

  const apiByKey = new Map(apis.map((a) => [a.key, a]));
  for (const a of apis) {
    const direct = new Set(a.nodes);
    const cells = new Map();
    for (const i of reach(a.nodes)) {
      const s = raiseSites[i];
      const k = s.msgClass + " " + s.no;
      if (!cells.has(k)) cells.set(k, { key: k, direct: false, tests: [] });
      if (direct.has(s.node)) cells.get(k).direct = true;
    }
    a.messages = [...cells.values()];
    a.tests = [];
    for (const k of cells.keys()) catalog.get(k).apis.push(a.key);
  }
  // a test calls these public methods (directly, through an alias or through the interface)
  const apiKeyOf = (id, method) => {
    const o = ooById.get(id);
    let m = String(method).toLowerCase();
    if (o && o.kind === "class") {
      const alias = o.aliases.find((x) => x.name.toLowerCase() === m);
      if (alias) m = alias.component.toLowerCase();
      if (m.includes("~")) {
        const [intf, meth] = m.split("~");
        const io = findOO(intf, o.owner);
        if (io) return io.id + "~" + meth;
      }
    }
    return id + "~" + m;
  };
  const msagNames = [...catalog.values()].map((e) => e.msgClass);
  const onlyClass = new Set(msagNames).size === 1 ? msagNames[0] : "";
  const fmKey = new Map(functionGroups.flatMap((g) => g.modules.map((fm) => [fm.name.toUpperCase(), "FUGR " + g.name.toUpperCase() + "~" + fm.name.toLowerCase()])));
  for (const t of testCases) {
    const fms = code.filter((it) => it.classId === t.classId && it.method.toUpperCase() === t.method.toUpperCase())
      .map((it) => it.code.match(/^CALL FUNCTION '([^']+)'/i)?.[1]?.toUpperCase()).filter((n) => n && fmKey.has(n)).map((n) => fmKey.get(n));
    const called = [...new Set([...t.what.flatMap((w) => w.methods.map((m) => apiKeyOf(w.id, m))), ...fms])].map((k) => apiByKey.get(k)).filter(Boolean);
    for (const a of called) if (!a.tests.includes(t.no)) a.tests.push(t.no);
    for (const m of t.expected?.messages || []) {
      const e = entry(t.expected.messageClass || onlyClass, m.no);
      if (!e.tests.includes(t.no)) e.tests.push(t.no);
      for (const a of called) {
        // the test expects the message from the methods it calls that can raise it; if the raise
        // was not found (dynamic message), from every method it calls
        let cell = a.messages.find((x) => x.key === e.key);
        if (!cell && e.raisedAt.length) continue;
        if (!cell) { cell = { key: e.key, direct: false, tests: [], notFound: true }; a.messages.push(cell); }
        if (!cell.tests.includes(t.no)) cell.tests.push(t.no);
      }
    }
  }
  const order = (a, b) => a.key.localeCompare(b.key);
  for (const a of apis) a.messages.sort(order);
  const list = [...catalog.values()].sort((a, b) => a.msgClass.localeCompare(b.msgClass) || a.no.localeCompare(b.no));
  for (const e of list) {
    e.status = e.raisedAt.length ? (e.tests.length ? "raised, tested" : "raised, not tested") : e.tests.length ? "expected, raise not found" : "not used";
  }
  return { sites: raiseSites, catalog: list, apis };
}

function collectCrud() {
  // CRUD matrix: per class (or program/function group) and table/view, which operations the
  // production code performs. Reading a view also reads its base tables ("via").
  const OPS = { SELECT: ["R"], INSERT: ["C"], UPDATE: ["U"], MODIFY: ["C", "U"], DELETE: ["D"] };
  const sourcesOf = new Map();
  for (const c of cdsViews) sourcesOf.set(c.name, c.sources.map((s) => s.name));
  for (const v of views) sourcesOf.set(v.name, v.baseTables);
  const kindOf = (name) => tables.some((t) => t.name === name) ? "table" : views.some((v) => v.name === name) ? "DDIC view"
    : cdsViews.some((c) => c.name === name) ? "CDS view" : "";
  const rows = new Map();
  const used = new Set();
  const cellOf = (row, entity) => {
    used.add(entity);
    if (!row.cells[entity]) row.cells[entity] = { ops: [], via: [], sites: [] };
    return row.cells[entity];
  };
  for (const u of sqlUsage) {
    if (u.test) continue;
    const id = u.classId || u.ownerType + " " + u.owner;
    if (!rows.has(id)) {
      const c = ooById.get(u.classId);
      rows.set(id, {
        id, classId: u.classId, owner: u.owner, ownerType: u.ownerType,
        label: c ? (c.local ? c.owner + " › " + c.name : c.name) : u.owner + " (" + (OBJECT_TYPE_TEXT[u.ownerType] || u.ownerType) + ")",
        cells: {}
      });
    }
    const row = rows.get(id);
    const cell = cellOf(row, u.table);
    for (const op of OPS[u.operation] || []) if (!cell.ops.includes(op)) cell.ops.push(op);
    cell.sites.push({ operation: u.operation, method: u.method, file: u.file, line: u.line });
    if (u.operation !== "SELECT") continue;
    const walk = (name, depth) => {
      for (const s of sourcesOf.get(name) || []) {
        if (!kindOf(s) || depth > 5) continue;
        const c2 = cellOf(row, s);
        if (!c2.via.includes(u.table)) c2.via.push(u.table);
        walk(s, depth + 1);
      }
    };
    walk(u.table, 0);
  }
  const rank = { table: 0, "DDIC view": 1, "CDS view": 2 };
  const entities = [...used].map((name) => ({
    name, kind: kindOf(name), accessControl: dclEntities.has(name), sources: sourcesOf.get(name) || [],
    description: (tables.find((t) => t.name === name) || views.find((v) => v.name === name) || cdsViews.find((c) => c.name === name))?.description || ""
  })).sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));
  const letters = ["C", "R", "U", "D"];
  const list = [...rows.values()].sort((a, b) => a.label.localeCompare(b.label));
  for (const r of list) for (const c of Object.values(r.cells)) c.ops.sort((x, y) => letters.indexOf(x) - letters.indexOf(y));
  return { entities, rows: list };
}

function collectComponents() {
  // C4 level 3 (components) derived from the code: global interfaces and classes, local interfaces
  // merged with their local implementations, programs and function groups, database tables and
  // views, and authorization objects; grouped by folder. Test classes are left out.
  const elements = [];
  const byKey = new Map();
  const relations = new Map();
  const folderOf = (file) => {
    const rel = filePaths.get(file) || "";
    return rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  };
  const boundaries = new Map();
  const boundaryOf = (folder) => {
    if (!boundaries.has(folder)) {
      boundaries.set(folder, { alias: "b" + (boundaries.size + 1), folder, label: (folder || toPosix(sourceDir)) + (packages[folder] ? " · " + packages[folder] : "") });
    }
    return boundaries.get(folder).alias;
  };
  const sentence = (s) => {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    const m = t.match(/^(.{20,}?[.!?])\s/);
    const r = m ? m[1] : t;
    return r.length > 110 ? r.slice(0, 107) + "..." : r;
  };
  const conceptText = (c) => (c.concepts || []).map((x) => CONCEPTS.find((d) => d.id === x.id))
    .filter((d) => d && d.cat !== "test" && !["sql", "authcheck", "exception"].includes(d.id)).map((d) => d.short);
  const add = (keys, e) => {
    const el = { alias: "e" + (elements.length + 1), local: false, external: false, ...e };
    elements.push(el);
    for (const k of keys) byKey.set(k, el);
    return el;
  };
  const isException = (c) => (c.concepts || []).some((x) => x.id === "exception");
  const production = [...interfaces, ...classes].filter((c) => !c.forTesting);

  // short text of the object (class description in the XML), else the first sentence of its ABAP Doc
  const shortText = (name, fallback) => objects.find((o) => o.name === String(name).toUpperCase() && o.description)?.description || sentence(fallback);
  for (const c of production.filter((x) => x.global)) {
    const technology = c.kind === "interface" ? "ABAP interface" : isException(c) ? "Exception class" : c.behaviorDefinition ? "RAP behavior pool" : "ABAP class";
    add(["OO " + c.id], {
      kind: "component", type: c.kind === "interface" ? "interface" : isException(c) ? "exception" : "class", name: c.name.toUpperCase(),
      technology: [technology, ...conceptText(c)].join(" · "), description: shortText(c.name, c.description), boundary: boundaryOf(folderOf(c.file)),
      objects: [c.id], target: { type: "oo", id: c.id }, file: c.file, line: c.line
    });
  }
  // local interfaces with the local classes of the same object that implement them form one component
  const merged = new Set();
  for (const i of production.filter((x) => x.local && x.kind === "interface")) {
    const impls = production.filter((c) => c.local && c.kind === "class" && c.owner === i.owner && c.interfaces.includes(i.name.toUpperCase()));
    impls.forEach((c) => merged.add(c.id));
    const all = [i, ...impls];
    add(all.map((c) => "OO " + c.id), {
      kind: "component", type: "local", local: true, name: [i.name, ...impls.map((c) => c.name)].join(" / "),
      technology: ["local in " + i.owner, ...new Set(all.flatMap(conceptText))].join(" · "),
      description: sentence(i.description || impls.map((c) => c.description).find(Boolean)), boundary: boundaryOf(folderOf(i.file)),
      objects: all.map((c) => c.id), target: { type: "oo", id: i.id }, file: i.file, line: i.line
    });
  }
  for (const c of production.filter((x) => x.local && x.kind === "class" && !merged.has(x.id))) {
    add(["OO " + c.id], {
      kind: "component", type: "local", local: true, name: c.name, technology: ["local in " + c.owner, ...conceptText(c)].join(" · "),
      description: sentence(c.description), boundary: boundaryOf(folderOf(c.file)), objects: [c.id], target: { type: "oo", id: c.id }, file: c.file, line: c.line
    });
  }
  for (const [type, list] of [["FUGR", functionGroups], ["PROG", programs.filter((p) => p.kind !== "include")]]) {
    for (const p of list) {
      add(["PROC " + type + " " + p.name.toUpperCase()], {
        kind: "component", type: type === "FUGR" ? "function group" : "program", name: p.name.toUpperCase(),
        technology: type === "FUGR" ? "Function group · " + p.modules.length + " function module" + (p.modules.length === 1 ? "" : "s") : "Program",
        description: sentence(p.description), boundary: boundaryOf(folderOf(p.file)), objects: [p.name.toUpperCase()],
        target: { type: "proc", objectType: type, id: p.name.toUpperCase() }, file: p.file, line: 1
      });
    }
  }
  const ddic = [
    ...tables.filter((t) => t.tabclass !== "INTTAB" && t.tabclass !== "APPEND").map((t) => [t, "Table"]),
    ...views.map((v) => [v, "DDIC view"]),
    ...cdsViews.map((c) => [c, "CDS " + (c.sourceTypeText || "view")])
  ];
  for (const [t, kind] of ddic) {
    add(["DDIC " + t.name], {
      kind: "db", type: "ddic", name: t.displayName || t.name, technology: kind + (dclEntities.has(t.name) ? " · access control" : ""),
      description: sentence(t.description), boundary: boundaryOf(folderOf(t.file)), objects: [t.name], target: { type: "ddic", id: t.name }, file: t.file, line: 1
    });
  }
  const authNames = [...new Set([...authChecks.filter((a) => !a.test && !a.dynamic).map((a) => a.object), ...authObjects.filter((a) => a.project).map((a) => a.name)])].sort();
  for (const n of authNames) {
    const def = authObjects.find((a) => a.name === n);
    const project = !!def?.project;
    add(["AUTH " + n], {
      kind: "auth", type: "authorization object", name: n, external: !project,
      technology: "Authorization object" + (def?.fields.length ? " · " + def.fields.join(", ") : ""), description: sentence(def?.text || ""),
      boundary: project ? boundaryOf(folderOf(def.file)) : "", objects: [n], target: { type: "auth", id: n }, file: project ? def.file : "", line: 1
    });
  }

  const rel = (from, to, label) => {
    if (!from || !to || from === to) return;
    const k = from.alias + ">" + to.alias;
    if (!relations.has(k)) relations.set(k, { from: from.alias, to: to.alias, labels: [] });
    if (!relations.get(k).labels.includes(label)) relations.get(k).labels.push(label);
  };
  const ooEl = (id) => byKey.get("OO " + id);
  const nodeEl = (node) => {
    const [owner] = String(node).split("|");
    return ooEl(owner) || byKey.get("PROC " + owner);
  };
  for (const c of production) {
    const from = ooEl(c.id);
    for (const i of c.interfaces) { const o = findOO(i, c.owner); if (o) rel(from, ooEl(o.id), "implements"); }
    if (c.superClass) { const o = findOO(c.superClass, c.owner); if (o) rel(from, ooEl(o.id), "inherits from"); }
    for (const a of c.attributes) { const o = findOO(String(a.type).replace(/^TABLE OF /i, ""), c.owner); if (o && !o.forTesting) rel(from, ooEl(o.id), "uses"); }
    for (const r of new Set(c.methods.flatMap((m) => m.raising))) { const o = findOO(r, c.owner); if (o) rel(from, ooEl(o.id), "raises"); }
  }
  for (const [fromNode, targets] of callGraph) for (const t of targets.keys()) rel(nodeEl(fromNode), nodeEl(t), "uses");
  for (const s of raiseSites) if (s.exception) rel(nodeEl(s.node), ooEl(s.exception), "raises");
  const sqlOps = new Map();
  for (const u of sqlUsage) {
    if (u.test) continue;
    const from = u.classId ? ooEl(u.classId) : byKey.get("PROC " + u.ownerType + " " + u.owner.toUpperCase());
    const to = byKey.get("DDIC " + u.table);
    if (!from || !to) continue;
    const k = from.alias + ">" + to.alias;
    if (!sqlOps.has(k)) sqlOps.set(k, { from, to, ops: new Set() });
    sqlOps.get(k).ops.add(u.operation);
  }
  const opOrder = ["SELECT", "INSERT", "UPDATE", "MODIFY", "DELETE"];
  for (const { from, to, ops } of sqlOps.values()) rel(from, to, opOrder.filter((o) => ops.has(o)).join("/"));
  for (const c of cdsViews) for (const s of c.sources) rel(byKey.get("DDIC " + c.name), byKey.get("DDIC " + s.name), "selects from");
  for (const v of views) for (const b of v.baseTables) rel(byKey.get("DDIC " + v.name), byKey.get("DDIC " + b), "selects from");
  for (const a of authChecks) {
    if (a.test || a.dynamic) continue;
    const to = byKey.get("AUTH " + a.object);
    if (a.ownerType === "DCLS") {
      for (const e of a.method.split(", ")) rel(byKey.get("DDIC " + e.toUpperCase()), to, "access control");
      continue;
    }
    const actvt = a.fields.filter((f) => f.id === "ACTVT" && f.literal).map((f) => f.value);
    const from = a.classId ? ooEl(a.classId) : byKey.get("PROC " + a.ownerType + " " + a.owner.toUpperCase());
    rel(from, to, "AUTHORITY-CHECK" + (actvt.length ? " " + actvt.join(", ") : ""));
  }
  return {
    boundaries: [...boundaries.values()],
    elements,
    relations: [...relations.values()].map((r) => ({ from: r.from, to: r.to, label: r.labels.join(", ") }))
  };
}

// Mermaid C4 component diagram text. Also used in the page (inserted with toString()), so it must
// be self-contained and must not contain backticks or a dollar sign followed by a brace.
function c4Mermaid(c, opt) {
  // opt.boundary: only the components of that folder, plus the components of other folders they
  // have a relation with, drawn outside the folder as neighbours
  const o = Object.assign({ db: true, local: true, auth: true, perRow: 4, boundary: "" }, opt || {});
  const q = function (s) { return String(s == null ? "" : s).replace(/["\r\n]+/g, " ").replace(/[<>{}]/g, "").trim(); };
  const kept = c.elements.filter(function (e) {
    return (o.db || e.kind !== "db") && (o.local || !e.local) && (o.auth || e.kind !== "auth");
  });
  let shown = kept;
  const neighbour = new Set();
  if (o.boundary) {
    const inside = new Set(kept.filter(function (e) { return e.boundary === o.boundary; }).map(function (e) { return e.alias; }));
    c.relations.forEach(function (r) {
      if (inside.has(r.from) && !inside.has(r.to)) neighbour.add(r.to);
      if (inside.has(r.to) && !inside.has(r.from)) neighbour.add(r.from);
    });
    shown = kept.filter(function (e) { return inside.has(e.alias) || neighbour.has(e.alias); });
  }
  const ids = new Set(shown.map(function (e) { return e.alias; }));
  const shape = function (e) {
    const ext = e.external || neighbour.has(e.alias);
    const fn = (e.kind === "db" ? "ComponentDb" : "Component") + (ext ? "_Ext" : "");
    const tech = neighbour.has(e.alias) ? q(e.technology) + " · " + q((c.boundaries.find(function (b) { return b.alias === e.boundary; }) || {}).folder || "") : q(e.technology);
    return fn + "(" + e.alias + ", \"" + q(e.name) + "\", \"" + tech + "\", \"" + q(e.description) + "\")";
  };
  const lines = ["C4Component"];
  c.boundaries.forEach(function (b) {
    const inside = shown.filter(function (e) { return e.boundary === b.alias && !neighbour.has(e.alias); });
    if (!inside.length) return;
    lines.push("Boundary(" + b.alias + ", \"" + q(b.label) + "\", \"package\") {");
    inside.forEach(function (e) { lines.push("  " + shape(e)); });
    lines.push("}");
  });
  shown.filter(function (e) { return !e.boundary || neighbour.has(e.alias); }).forEach(function (e) { lines.push(shape(e)); });
  c.relations.forEach(function (r) {
    if (ids.has(r.from) && ids.has(r.to)) lines.push("Rel(" + r.from + ", " + r.to + ", \"" + q(r.label) + "\")");
  });
  lines.push("UpdateLayoutConfig(" + "$" + "c4ShapeInRow=\"" + o.perRow + "\", " + "$" + "c4BoundaryInRow=\"1\")");
  return lines.join("\n");
}

function collectFindings() {
  // things worth a look, detected from the model: hints, not verdicts
  const out = [];
  const add = (severity, category, title, detail, items) => {
    if (!items.length) return;
    out.push({ severity, category, title, detail, items });
  };
  const ooItem = (c, extra) => ({ label: (c.local ? c.owner + " › " : "") + c.name + (extra ? " " + extra : ""), file: c.file, line: c.line, target: { type: "oo", id: c.id } });
  const pad = Math.max(2, String(testCases.length).length);
  const tcItem = (t, extra) => ({ label: "T" + String(t.no).padStart(pad, "0") + " " + t.className + "->" + t.method + (extra ? " " + extra : ""), file: t.file, line: t.line, target: { type: "tc", id: t.no } });
  const siteText = (i) => { const s = raiseSites[i]; return (s.className ? s.className + "->" : s.owner + " ") + s.method; };
  const msgItem = (e, extra) => {
    const s = raiseSites[e.raisedAt[0]];
    return { label: e.msgClass + " " + e.no + (e.text ? " “" + e.text + "”" : "") + (extra ? " · " + extra : ""), file: s?.file || "", line: s?.line || 0, target: { type: "msg", id: e.key } };
  };
  const isException = (c) => (c.concepts || []).some((x) => x.id === "exception");
  const isTest = (c) => c.forTesting && c.methods.some((m) => m.forTesting);
  const production = [...interfaces, ...classes].filter((c) => !c.forTesting);

  // tests
  add("warning", "Tests", "Global classes without a test class",
    "No test class tests these classes (test include of the class, \"! @testing, class under test attribute or NEW of the class).",
    production.filter((c) => c.kind === "class" && c.global && !isException(c) && !c.testedBy.length).map((c) => ooItem(c)));
  add("warning", "Tests", "Public methods that no test calls",
    "Methods of global interfaces, public methods of global classes and function modules that no test method calls (directly, through an alias or through the interface). What they promise is not specified by a test.",
    messageModel.apis.filter((a) => !a.tests.length).map((a) => ({ label: a.name.toLowerCase() + (a.kind === "class" ? "=>" : a.kind === "interface" ? "~" : " ") + a.method, file: a.file, line: a.line, target: a.kind === "function module" ? { type: "proc", objectType: "FUGR", id: a.id } : { type: "oo", id: a.id } })));
  add("info", "Tests", "Messages raised but not expected by any test",
    "The code raises these messages, but no test catches the exception and checks the message number. The error case is not specified by a test.",
    messageModel.catalog.filter((e) => e.raisedAt.length && !e.tests.length).map((e) => msgItem(e, "raised in " + [...new Set(e.raisedAt.map(siteText))].join(", "))));
  const bodyOf = (t) => code.filter((it) => it.classId === t.classId && it.method.toUpperCase() === t.method.toUpperCase());
  add("warning", "Tests", "Test methods without a check",
    "No assertion (cl_abap_unit_assert, cl_aunit_assert or an assert helper) and no expected exception: the test fails only on a runtime error.",
    testCases.filter((t) => !t.assertions && !t.expected && !bodyOf(t).some((it) => /assert\w*\(|=>fail\(/i.test(it.code))).map((t) => tcItem(t)));
  add("info", "Tests", "Test classes without RISK LEVEL or DURATION",
    "Without both additions the system defaults apply, so the test may run differently from system to system. ATC reports it, too.",
    classes.filter((c) => isTest(c) && (!c.riskLevel || !c.duration)).map((c) => ooItem(c, "(" + [c.riskLevel ? "" : "no RISK LEVEL", c.duration ? "" : "no DURATION"].filter(Boolean).join(", ") + ")")));
  const providers = classes.filter((c) => c.forTesting && !isTest(c) && (c.concepts || []).some((x) => x.id === "tdprovider"));
  const signature = (m) => m.params.map((p) => p.direction + ":" + String(p.type).toUpperCase()).sort().join(",");
  const similar = (a, b) => a === b || b.startsWith(a + "_") || a.startsWith(b + "_");
  const duplicates = [];
  for (const c of classes.filter(isTest)) {
    for (const m of c.methods.filter((x) => !x.forTesting && x.params.length && !/^(CLASS_)?(SETUP|TEARDOWN)$/i.test(x.name))) {
      for (const p of providers) {
        if (p.id === c.id) continue;
        const twin = p.methods.find((x) => x.visibility === "public" && similar(x.name.toLowerCase(), m.name.toLowerCase()) && signature(x) === signature(m));
        if (twin) duplicates.push({ label: c.name + "->" + m.name.toLowerCase() + " ≈ " + p.name.toLowerCase() + "=>" + twin.name.toLowerCase(), file: m.file, line: m.line, target: { type: "oo", id: c.id } });
      }
    }
  }
  add("info", "Tests", "Test helpers that duplicate a test data provider",
    "A helper method of a test class has the same signature and a similar name as a method of a test data class. Calling the test data class keeps the test data in one place.",
    duplicates);

  // security
  const displayOnly = new Set(["03", "08"]);
  const owners = new Map();
  for (const u of sqlUsage) {
    if (u.test || u.operation === "SELECT") continue;
    const k = u.ownerType + " " + u.owner;
    if (!owners.has(k)) owners.set(k, { owner: u.owner, ownerType: u.ownerType, writes: new Map(), first: u });
    const w = owners.get(k).writes;
    if (!w.has(u.table)) w.set(u.table, new Set());
    w.get(u.table).add(u.operation);
  }
  const writeText = (w) => {
    const list = [...w.writes].map(([t, ops]) => t + " (" + [...ops].join("/") + ")");
    return list.slice(0, 4).join(", ") + (list.length > 4 ? " and " + (list.length - 4) + " more" : "");
  };
  const unchecked = [];
  const displayChecked = [];
  for (const w of owners.values()) {
    const checks = authChecks.filter((a) => !a.test && a.kind === "AUTHORITY-CHECK" && a.owner === w.owner && a.ownerType === w.ownerType);
    const item = { label: w.owner + " writes " + writeText(w), file: w.first.file, line: w.first.line, target: w.first.classId ? { type: "oo", id: w.first.classId } : { type: "proc", objectType: w.ownerType, id: w.owner } };
    if (!checks.length) { unchecked.push(item); continue; }
    const actvt = checks.flatMap((a) => a.fields.filter((f) => f.id === "ACTVT" && f.literal).map((f) => f.value));
    if (actvt.length && actvt.every((v) => displayOnly.has(v))) {
      item.label += " · checked: " + [...new Set(checks.map((a) => a.object + " ACTVT " + a.fields.filter((f) => f.id === "ACTVT").map((f) => f.value).join("/")))].join(", ");
      displayChecked.push(item);
    }
  }
  add("warning", "Security", "Writes guarded by a display authorization only",
    "The object writes to the database, but its AUTHORITY-CHECKs only check display activities (ACTVT 03/08). Check that the caller checks the authorization to change, or that this is intended.",
    displayChecked);
  add("info", "Security", "Writes without an AUTHORITY-CHECK in the same object",
    "The object writes to the database and contains no AUTHORITY-CHECK. That is fine if the caller (or a RAP authorization handler) checks it; otherwise the write is not protected.",
    unchecked);
  const cdsRaw = (name) => {
    const c = cdsViews.find((x) => x.name === name);
    const f = c && reg.getObjects().flatMap((o) => o.getFiles()).find((x) => x.getFilename() === c.file);
    return f ? f.getRaw() : "";
  };
  const readCds = [...new Set(sqlUsage.filter((u) => !u.test && u.operation === "SELECT" && cdsViews.some((c) => c.name === u.table)).map((u) => u.table))];
  add("info", "Security", "CDS views read without an access control",
    "Production code reads these CDS views, no CDS access control (DCLS) grants SELECT on them and they are not annotated with @AccessControl.authorizationCheck: #NOT_REQUIRED or #NOT_ALLOWED.",
    readCds.filter((n) => !dclEntities.has(n) && !/authorizationCheck\s*:\s*#NOT_(REQUIRED|ALLOWED)/i.test(cdsRaw(n)))
      .map((n) => { const c = cdsViews.find((x) => x.name === n); return { label: c.displayName, file: c.file, line: 1, target: { type: "ddic", id: n } }; }));

  // maintainability
  add("info", "Maintainability", "DDIC-based CDS views",
    "DEFINE VIEW with @AbapCatalog.sqlViewName creates an additional DDIC view and is obsolete since CDS view entities (DEFINE VIEW ENTITY, ABAP 7.55). ADT can migrate them.",
    cdsViews.filter((c) => c.sourceType === "V" || (!c.sourceType && c.sqlViewName)).map((c) => ({ label: c.displayName + " (SQL view " + c.sqlViewName + ")", file: c.file, line: 1, target: { type: "ddic", id: c.name } })));
  add("info", "Maintainability", "Messages that are neither raised nor expected",
    "Messages of the project's message classes that no statement in src raises and no test expects. They may be used outside src or dynamically, otherwise they can go.",
    messageModel.catalog.filter((e) => e.defined && !e.raisedAt.length && !e.tests.length).map((e) => msgItem(e)));
  add("info", "Maintainability", "Tests expect messages the code does not raise",
    "A test expects these messages, but no raise was found (MESSAGE eNNN(class), MESSAGE ID ... NUMBER, or a T100 constant of an exception class). The message may be raised dynamically, or the test is outdated.",
    messageModel.catalog.filter((e) => e.tests.length && !e.raisedAt.length).map((e) => ({ ...msgItem(e, "expected by " + e.tests.map((n) => "T" + String(n).padStart(pad, "0")).join(", ")), target: { type: "msg", id: e.key } })));

  // documentation
  add("info", "Documentation", "Global classes and interfaces without ABAP Doc",
    "No ABAP Doc comment (\"!) above the definition, so the overview cannot say what the class is for.",
    production.filter((c) => c.global && !c.description).map((c) => ooItem(c)));
  add("info", "Documentation", "Test methods without a why",
    "No ABAP Doc above the test method and no comment in its first line. The Tests tab then shows only the expected outcome, not the reason for the test.",
    testCases.filter((t) => !t.why).map((t) => tcItem(t)));

  const rank = { warning: 0, info: 1 };
  const cats = ["Security", "Tests", "Maintainability", "Documentation"];
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || cats.indexOf(a.category) - cats.indexOf(b.category))
    .map((f, i) => ({ id: "F" + String(i + 1).padStart(2, "0"), ...f }));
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

function testDataProviders(list) {
  // provider methods with the test data sets that take rows from them
  const map = new Map();
  for (const d of list) for (const p of d.providers) {
    const k = p.classId + "->" + p.method.toUpperCase();
    if (!map.has(k)) map.set(k, { ...p, users: [] });
    map.get(k).users.push(d);
  }
  return [...map.values()].sort((a, b) => a.classId.localeCompare(b.classId) || a.method.localeCompare(b.method));
}

function providerKind(p) {
  if (p.users.every((d) => d.classId === p.classId)) return "helper method of the test class";
  return "test data " + (p.forTesting ? "class (FOR TESTING" : "class (") + (p.local ? ", local)" : ", global)").replace("(, ", "(");
}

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

  const providerName = (p) => (p.local ? ooName(p.classId) : p.className) + "->" + p.method;
  out.push(`## Test cases (${m.testCases.length})`, "");
  const pad = Math.max(2, String(m.testCases.length).length);
  out.push(table(["No.", "Test class", "What is tested", "Why", "How", "Description", "Test"], m.testCases.map((t) => [
    "T" + String(t.no).padStart(pad, "0"), cell(ooName(t.classId)),
    cell(t.what.map((w) => w.name + " → " + w.methods.join(", ")).join("; ")),
    cell([t.why, t.expected ? "expects " + t.expected.exception + t.expected.messages.map((x) => " · " + (t.expected.messageClass ? t.expected.messageClass + " " : "") + x.no + (x.text ? " \u201c" + x.text + "\u201d" : "")).join("")
      : t.assertions + (t.assertions === 1 ? " check" : " checks") + " of the result"].filter(Boolean).join(" — ")),
    cell(t.how.join("; ")), cell(t.description), link(t.method, t.file, t.line)
  ])));

  out.push(`## Test data (${m.testData.length})`, "");
  out.push(table(["Test class", "Method", "Inserted with", "Table/entity", "Rows", "Provided by", "Fields", "Source"], m.testData.map((d) => [
    cell(ooName(d.classId) || d.className), mono(d.method), cell(d.env), mono(d.table),
    d.generated ? "generated" : d.builtElsewhere ? "built elsewhere" : String(d.rowCount),
    d.providers.map((p) => link(providerName(p), p.file, p.line)).join(", ") || "inline",
    cell(d.fields.join(", ")), link(d.file + ":" + d.line, d.file, d.line)
  ])));

  const providers = testDataProviders(m.testData);
  out.push(`### Test data providers (${providers.length})`, "");
  out.push(table(["Provider", "Kind", "Returns", "Used by"], providers.map((p) => [
    link(providerName(p), p.file, p.line), cell(providerKind(p)), mono(p.returns),
    cell([...new Set(p.users.map((d) => ooName(d.classId) + "->" + d.method))].join(", "))
  ])));

  const tc = (no) => "T" + String(no).padStart(pad, "0");
  const groups = m.testDataTables.filter((g) => g.sets.length);
  const empty = m.testDataTables.filter((g) => !g.sets.length);
  out.push(`## Test data per database table (${groups.length} of ${m.testDataTables.length} tables)`, "");
  if (empty.length) out.push("Without test data: " + empty.map((g) => mono(g.table)).join(", "), "");
  for (const g of groups) {
    out.push(`### ${cell(g.table || "unknown table")}` + (g.description ? ` · ${cell(g.description)}` : ""), "");
    out.push("Add test data in: " + g.definedIn.map((x) => link(x.label, x.file, x.line)).join(", "), "");
    if (g.rows.length) {
      out.push(table(["#", ...g.fields.map(cell), "Defined in", "Used by tests"], g.rows.map((r) => [
        "R" + r.no, ...g.fields.map((f) => mono(r.values[f] ?? "")),
        r.sources.map((x) => link(x.where + ":" + x.line, x.file, x.line)).join("<br>"),
        r.users.map((u) => (u.testCase ? tc(u.testCase) + " " : "") + link(u.method, u.file, u.line)).join("<br>")
      ])));
    }
    out.push(table(["Test", "Test class", "Inserted with", "Rows", "Taken from"], g.sets.map((i) => {
      const d = m.testData[i];
      const t = m.testCases.find((x) => x.testData.includes(i));
      return [(t ? tc(t.no) + " " : "") + link(d.method, d.file, d.line), cell(ooName(d.classId)), cell(d.env),
        d.rowRefs?.length ? d.rowRefs.map((n) => "R" + n).join(", ") : d.generated ? "generated" : "built elsewhere",
        d.providers.map((p) => link(p.className.toLowerCase() + (p.local ? "->" : "=>") + p.method.toLowerCase() + "( )", p.file, p.line)).join(", ") || "inline"];
    })));
  }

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

  // architecture: components, CRUD matrix, messages, findings
  const c4 = m.components;
  out.push(`## Components (C4 level 3, ${c4.elements.length})`, "");
  if (c4.elements.length) {
    out.push("Derived from the code: global classes and interfaces, local interfaces with their local implementations, " +
      "programs and function groups, tables and views, and authorization objects, grouped by folder. Test classes are left out.", "");
    if (c4.elements.length <= 60 || c4.boundaries.length < 2) out.push("```mermaid", c4Mermaid(c4), "```", "");
    else {
      // too large for one readable diagram: one per folder, with the components of other folders it relates to
      for (const b of c4.boundaries) {
        if (!c4.elements.some((e) => e.boundary === b.alias)) continue;
        out.push(`### ${cell(b.label)}`, "", "```mermaid", c4Mermaid(c4, { boundary: b.alias }), "```", "");
      }
    }
    const byAlias = new Map(c4.elements.map((e) => [e.alias, e]));
    out.push(table(["Component", "Technology", "Folder", "Description", "Relations"], c4.elements.map((e) => [
      link(e.name, e.file, e.line), cell(e.technology), mono(c4.boundaries.find((b) => b.alias === e.boundary)?.folder || ""), cell(e.description),
      cell(c4.relations.filter((r) => r.from === e.alias).map((r) => r.label + " → " + (byAlias.get(r.to)?.name || r.to)).join("; "))
    ])));
  } else out.push("_none_", "");

  out.push("## CRUD matrix", "");
  const crudRowLink = (r) => {
    const c = ooById.get(r.classId);
    if (c) return link(r.label, c.file, c.line);
    const p = (r.ownerType === "FUGR" ? m.functionGroups : m.programs).find((x) => x.name.toUpperCase() === String(r.owner).toUpperCase());
    return link(r.label, p?.file || "", 1);
  };
  if (m.crud.rows.length) {
    out.push("C create (INSERT, MODIFY) · R read (SELECT) · U update (UPDATE, MODIFY) · D delete · r read through a view (CDS data source or view base table) · " +
      "DCL: the CDS view has an access control · production code only", "");
    out.push(table(["Class/program", ...m.crud.entities.map((e) => mono(e.name) + " " + (e.kind === "CDS view" ? "CDS" : e.kind === "DDIC view" ? "view" : "table") + (e.accessControl ? " · DCL" : ""))],
      m.crud.rows.map((r) => [crudRowLink(r), ...m.crud.entities.map((e) => {
        const x = r.cells[e.name];
        if (!x) return "";
        const via = x.via.length && !x.ops.includes("R") ? "r" : "";
        return [x.ops.join(" "), via].filter(Boolean).join(" ");
      })])));
  } else out.push("_none_", "");

  const msg = m.messages;
  out.push(`## Messages (${msg.catalog.length})`, "");
  const cols = msg.catalog.filter((e) => e.raisedAt.length || e.tests.length);
  if (cols.length && msg.apis.length) {
    out.push("### Public methods × messages × tests", "");
    out.push("A cell names the tests that expect the message from this method, or _no test_ if the method can raise it (itself or through the methods it calls) and no test expects it.", "");
    out.push(table(["Method", "Tests calling it", ...cols.map((e) => mono(e.key))], msg.apis.map((a) => [
      link(a.name.toLowerCase() + (a.kind === "class" ? "=>" : a.kind === "interface" ? "~" : " ") + a.method, a.file, a.line),
      a.tests.map(tc).join(", ") || "_none_",
      ...cols.map((e) => { const x = a.messages.find((y) => y.key === e.key); return !x ? "" : x.tests.length ? x.tests.map(tc).join(", ") : "_no test_"; })
    ])));
  }
  if (msg.catalog.length) {
    const apiLabel = new Map(msg.apis.map((a) => [a.key, a.name.toLowerCase() + (a.kind === "class" ? "=>" : "~") + a.method]));
    out.push("### Message catalog", "");
    out.push(table(["Message", "Text", "Status", "Raised in", "Public methods", "Expected by"], msg.catalog.map((e) => [
      mono(e.key), cell(e.text), cell(e.status),
      e.raisedAt.map((i) => { const s = msg.sites[i]; return link(where(s), s.file, s.line); }).join("<br>"),
      cell(e.apis.map((k) => apiLabel.get(k) || k).join(", ")), e.tests.map(tc).join(", ")
    ])));
  } else out.push("_none_", "");

  out.push(`## Findings (${m.findings.length})`, "");
  if (m.findings.length) out.push("Detected from the code: hints to look at, not verdicts.", "");
  for (const f of m.findings) {
    out.push(`### ${f.id} · ${f.severity} · ${f.category}: ${cell(f.title)}`, "", cell(f.detail), "");
    for (const i of f.items) out.push("- " + (i.file ? link(i.label, i.file, i.line) : cell(i.label)));
    out.push("");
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
  .subnav { display: inline-flex; gap: 2px; padding: 3px; margin-bottom: 18px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
  .subnav button { border: 0; background: none; color: var(--muted); font: inherit; font-size: 13px; padding: 5px 14px; border-radius: 6px; cursor: pointer; }
  .subnav button.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  table.cases td.no { font-family: var(--mono); color: var(--muted); white-space: nowrap; }
  table.cases td .how { display: block; font-size: 12px; line-height: 1.5; }
  table.cases td .exp { display: block; font-size: 12px; color: var(--muted); margin-top: 3px; }
  tr[id] { scroll-margin-top: 80px; }
  tr.flash > td { background: var(--accent-soft); transition: background .3s; }
  table.data.td-rows td { vertical-align: top; }
  table.cases tr.sep td { background: var(--bg); color: var(--muted); font-size: 12px; font-weight: 600; padding-top: 12px; }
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
  #c4 { overflow: auto; min-height: 160px; }
  #c4 svg { max-width: none !important; height: auto; }
  .op.via { background: transparent; border: 1px dashed var(--accent); color: var(--accent); font-weight: 600; }
  table.matrix td.ops { text-align: center; white-space: nowrap; }
  table.matrix td.ops a { text-decoration: none; }
  table.matrix.msgs td.cell { text-align: center; white-space: nowrap; font-size: 12px; }
  table.matrix.msgs th.no { font-family: var(--mono); font-weight: 500; font-size: 12px; padding: 4px 6px; }
  table.matrix th.sub { font-size: 11px; color: var(--muted); font-weight: 400; text-align: center; white-space: nowrap; }
  .finding > .head h2 { font-family: inherit; font-size: 15px; }
  .finding ul { margin: 6px 0 0; padding-left: 18px; font-size: 13px; }
  .finding li { margin: 2px 0; }
  .finding li a.src { margin-left: 6px; font-size: 12px; }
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
  <button data-tab="architecture">Architecture</button>
  <button data-tab="db">Database</button>
  <button data-tab="uml">Class diagram</button>
  <button data-tab="tests">Tests</button>
  <button data-tab="testdata">Test data</button>
  <button data-tab="classes">Object details</button>
</nav>
<main>
  <section id="tab-overview"></section>
  <section id="tab-architecture" hidden></section>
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
      <span class="mono">--&gt;</span> association · test class <span class="mono">..&gt;</span> class or CDS view it tests
      and test data class it takes rows from ·
      the stereotype lists the concepts a class uses · click a box to open its details
    </div>
  </section>
  <section id="tab-tests" hidden></section>
  <section id="tab-testdata" hidden></section>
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
  const panel = target.closest(".subpanel");
  if (panel && panel.hidden) showSubTab(section.id.slice(4), panel.id.split("-").slice(2).join("-"));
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
  // "tests/classes" selects the sub tab of a tab
  let [main, sub] = String(name).split("/");
  if (!document.getElementById("tab-" + main)) main = "overview";
  tabs.forEach((b) => b.classList.toggle("active", b.dataset.tab === main));
  document.querySelectorAll("main > section").forEach((s) => { s.hidden = s.id !== "tab-" + main; });
  if (main === "uml") renderDiagram();
  if (sub && document.getElementById("sub-" + main + "-" + sub)) showSubTab(main, sub);
  const active = document.querySelector("#tab-" + main + " .subnav button.active");
  history.replaceState(null, "", "#" + main + (active ? "/" + active.dataset.sub : ""));
  if (main === "architecture" && !document.getElementById("sub-architecture-components").hidden) renderC4();
}
function showSubTab(main, sub) {
  const section = document.getElementById("tab-" + main);
  section.querySelectorAll(".subnav button").forEach((b) => b.classList.toggle("active", b.dataset.sub === sub));
  section.querySelectorAll(".subpanel").forEach((p) => { p.hidden = p.id !== "sub-" + main + "-" + sub; });
  if (!section.hidden) history.replaceState(null, "", "#" + main + "/" + sub);
  if (main === "architecture" && sub === "components" && !section.hidden) renderC4();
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
  // test class -> test data class it takes rows from
  const dataEdges = new Set();
  for (const d of model.testData) {
    for (const p of d.providers) {
      if (p.classId === d.classId || !shownOO.has(d.classId) || !shownOO.has(p.classId)) continue;
      const k = ooNode(ooById.get(d.classId)) + " ..> " + ooNode(ooById.get(p.classId)) + " : test data";
      if (!dataEdges.has(k)) { dataEdges.add(k); lines.push("  " + k); }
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
    tile('<a class="ref" href="#tab-testdata" title="Open the Test data tab">' + model.testData.length + '</a>', "test data sets") +
    tile(authObjectNames.size, "authorization objects checked · " + model.authChecks.length + " checks") +
    tile('<a class="ref" href="#sub-architecture-findings" title="Open the findings in the Architecture tab">' + model.findings.length + '</a>',
      "findings · " + model.findings.filter((f) => f.severity === "warning").length + " warnings") +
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
        providerLine(d) + (d.rowRefs && d.rowRefs.length ? '<span class="sub">Test data tab: ' + rowRefs(d) + '</span>' : '') + '</div>' + dataTable(d) + '</div>').join("") +
      '</div>';
  }).join("");
  const current = el.querySelector(".subnav button.active");
  const sub = current ? current.dataset.sub : "cases";
  el.innerHTML = '<div class="subnav"><button data-sub="cases">Test cases (' + model.testCases.length + ')</button>' +
    '<button data-sub="classes">Test classes (' + testClasses.length + ')</button></div>' +
    '<div class="subpanel" id="sub-tests-cases">' + testCaseTable() + '</div>' +
    '<div class="subpanel" id="sub-tests-classes">' + overview + '<h2 class="group">Test classes (' + testClasses.length + ')</h2>' + cards + '</div>';
  el.querySelectorAll(".subnav button").forEach((b) => b.addEventListener("click", () => showSubTab("tests", b.dataset.sub)));
  showSubTab("tests", sub);
  const filter = () => {
    const q = document.getElementById("tc-filter").value.trim().toLowerCase();
    let n = 0;
    el.querySelectorAll("#tc-table tbody tr").forEach((tr) => {
      if (tr.classList.contains("sep")) return;
      const show = !q || tr.dataset.text.indexOf(q) >= 0;
      tr.hidden = !show;
      if (show) n++;
    });
    el.querySelectorAll("#tc-table tbody tr.sep").forEach((tr) => {
      tr.hidden = !el.querySelector('#tc-table tbody tr[data-class="' + tr.dataset.class + '"]:not([hidden])');
    });
    document.getElementById("tc-count").textContent = n + " of " + model.testCases.length + " test cases shown";
  };
  document.getElementById("tc-filter").addEventListener("input", filter);
  filter();
}
function testCaseTable() {
  if (!model.testCases.length) return '<p class="empty">No test methods found.</p>';
  const pad = String(model.testCases.length).length < 2 ? 2 : String(model.testCases.length).length;
  let lastClass = "";
  const rows = model.testCases.map((t) => {
    const c = ooById.get(t.classId);
    let sep = "";
    if (t.classId !== lastClass) {
      lastClass = t.classId;
      sep = '<tr class="sep" data-class="' + esc(t.classId) + '"><td colspan="6"><a class="ref mono" href="#' + testAnchor(t.classId) + '">' + esc(c ? ooLabel(c) : t.className) + '</a>' +
        (c && c.description ? ' · ' + esc(c.description) : '') +
        (t.riskLevel || t.duration ? ' · ' + esc([t.riskLevel && "risk level " + t.riskLevel, t.duration && "duration " + t.duration].filter(Boolean).join(", ").toLowerCase()) : '') + '</td></tr>';
    }
    const what = t.what.length ? t.what.map((w) => ooRef(w.id) + ' <span class="mono">→ ' + esc(w.methods.join(", ")) + '</span>').join("<br>") : '<span class="empty">no call of the code under test found</span>';
    const e = t.expected;
    const expected = e ? 'expects ' + '<span class="mono">' + esc(e.exception) + '</span>' +
        e.messages.map((m) => ' · ' + esc((e.messageClass ? e.messageClass + " " : "") + m.no) + (m.text ? ' “' + esc(m.text) + '”' : '')).join("")
      : t.assertions + (t.assertions === 1 ? ' check' : ' checks') + ' of the result';
    const why = (t.why ? esc(t.why) + '<span class="exp">' + expected + '</span>' : expected.charAt(0).toUpperCase() + expected.slice(1));
    let dataNo = 0;
    const how = t.how.map((h) => {
      if (/^test data:/.test(h) && t.testData[dataNo] !== undefined) {
        const d = model.testData[t.testData[dataNo]];
        return '<span class="how"><a class="ref" href="#tdo-' + t.testData[dataNo++] + '">' + esc(h) + '</a>' + (d.rowRefs && d.rowRefs.length ? ' · ' + rowRefs(d) : '') + '</span>';
      }
      return '<span class="how">' + esc(h) + '</span>';
    }).join("") || '<span class="empty">no test double</span>';
    const text = [t.no, t.className, t.method, t.description, t.why, e ? e.exception : ""].concat(t.what.flatMap((w) => [w.name].concat(w.methods)), t.how, e ? e.messages.map((m) => m.no + " " + m.text) : []).join(" ").toLowerCase();
    return sep + '<tr id="tc-' + t.no + '" data-class="' + esc(t.classId) + '" data-text="' + esc(text) + '">' +
      '<td class="no">T' + String(t.no).padStart(pad, "0") + '</td><td>' + what + '</td><td>' + why + '</td><td>' + how + '</td>' +
      '<td>' + esc(t.description) + '</td><td>' + srcLink(t.file, t.line, t.method) + '</td></tr>';
  }).join("");
  return '<div class="card"><div class="head"><h2>Test cases</h2><span class="desc">one row per test method · why: ABAP Doc of the test method or the comment it starts with, ' +
    'then the expected outcome · how: test doubles of the fixture and the method, test data, Open SQL in the test</span></div>' +
    '<div class="body"><div class="toolbar"><input type="search" id="tc-filter" placeholder="Filter by method, class, message, double ..."><span class="sub" id="tc-count"></span></div></div>' +
    '<div class="scroll"><table class="grid cases" id="tc-table"><thead><tr><th>No.</th><th>What is tested</th><th>Why</th><th>How</th><th>Description</th><th>Test</th></tr></thead><tbody>' +
    rows + '</tbody></table></div></div>';
}

function providerLine(d) {
  if (!d.providers.length) return '';
  return '<span class="sub">rows from ' + d.providers.map((p) => srcLink(p.file, p.line, (p.sameClass ? '' : (p.local ? p.owner + ' › ' : '') + p.className + (p.local || !p.forTesting ? '->' : '=>')) + p.method + '( )')).join(", ") + '</span>';
}
function providerList() {
  const map = new Map();
  model.testData.forEach((d, i) => d.providers.forEach((p) => {
    const k = p.classId + "->" + p.method.toUpperCase();
    if (!map.has(k)) map.set(k, Object.assign({}, p, { users: [] }));
    map.get(k).users.push([d, i]);
  }));
  return [...map.values()].sort((a, b) => a.classId.localeCompare(b.classId) || a.method.localeCompare(b.method));
}
const rowAnchor = (table, no) => "tdr-" + mid(table || "unknown") + "-" + no;
const tcLabel = (no) => "T" + String(no).padStart(Math.max(2, String(model.testCases.length).length), "0");
function rowRefs(d) {
  // "R2, R1" links to the merged rows of the table in the Test data tab
  if (!d.rowRefs || !d.rowRefs.length) return '';
  return d.rowRefs.map((n) => '<a class="ref mono" href="#' + rowAnchor(d.table, n) + '" title="row ' + n + ' of ' + esc(d.table || "unknown table") + ' in the Test data tab">R' + n + '</a>').join(", ");
}
function renderTestData() {
  const el = document.getElementById("tab-testdata");
  const list = model.testData.map((d, i) => [d, i]);
  const groups = model.testDataTables;
  if (!groups.length) {
    el.innerHTML = '<p class="empty">No database tables and no test data found.</p>';
    return;
  }
  const providers = providerList();
  const withData = groups.filter((g) => g.rows.length || g.sets.length);
  const tile = (n, label) => '<div class="tile"><b>' + n + '</b><span>' + esc(label) + '</span></div>';
  const tiles = '<div class="tiles">' +
    tile(withData.length + " / " + groups.length, "database tables with test data") +
    tile(groups.reduce((n, g) => n + g.rows.length, 0), "distinct rows") +
    tile(list.length, "test data sets") +
    tile(new Set(model.testCases.filter((t) => t.testData.length).map((t) => t.no)).size, "tests that insert test data") +
    tile(providers.length, "provider methods") + '</div>';

  const testClasses = [...new Set(list.map(([d]) => d.classId))];
  const toolbar = '<div class="card"><div class="body"><div class="toolbar">' +
    '<input type="search" id="td-filter" placeholder="Filter by table, value, test, method ...">' +
    '<select id="td-class"><option value="">All test classes</option>' + testClasses.map((id) => '<option value="' + esc(id) + '">' + esc(ooLabel(ooById.get(id) || { name: id })) + '</option>').join("") + '</select>' +
    '<label><input type="checkbox" id="td-empty" checked> Tables without test data</label>' +
    '<span class="sub" id="td-count"></span></div></div></div>';

  const cards = groups.map((g) => {
    const head = '<div class="head"><h2>' + (g.table ? (ddicIndex.has(g.table) ? '<a class="ref mono" href="#' + anchor(g.table) + '" title="table in the Database tab">' + esc(g.table) + '</a>' : '<span class="mono">' + esc(g.table) + '</span>') : 'unknown table') + '</h2>' +
      '<span class="desc">' + esc([g.kind, g.description].filter(Boolean).join(" · ")) + '</span>' +
      (g.rows.length ? chip(g.rows.length + (g.rows.length === 1 ? " row" : " rows")) + chip(g.sets.length + (g.sets.length === 1 ? " test data set" : " test data sets"))
        : chip(g.sets.length ? "rows built at runtime" : "no test data", g.sets.length ? "muted" : "warn")) + '</div>';
    if (!g.sets.length) return '<div class="card td-group td-none" id="tdt-' + mid(g.table) + '">' + head + '</div>';

    const defined = '<div class="tdata"><div class="line"><b>Add test data in</b>' +
      g.definedIn.map((x) => srcLink(x.file, x.line, x.label) + (x.provider ? '' : '')).join(" · ") +
      '<span class="sub">· the "Defined in" column opens the line of each row</span></div></div>';
    const rows = g.rows.length ? '<div class="scroll"><table class="data td-rows"><thead><tr><th>#</th><th>Used by tests</th>' + g.fields.map((f) => '<th>' + esc(f) + '</th>').join("") +
      '<th>Defined in</th></tr></thead><tbody>' +
      g.rows.map((r) => {
        const text = [g.table].concat(Object.values(r.values), r.users.map((u) => tcLabel(u.testCase) + " " + u.className + " " + u.method), r.sources.map((x) => x.where)).join(" ").toLowerCase();
        return '<tr id="' + rowAnchor(g.table, r.no) + '" data-text="' + esc(text) + '" data-classes="' + esc(r.users.map((u) => u.classId).join(" ")) + '">' +
          '<td class="mono">R' + r.no + '</td>' +
          '<td>' + r.users.map((u) => u.testCase ? '<a class="ref mono" href="#tc-' + u.testCase + '" title="' + esc(u.className + "->" + u.method) + '">' + tcLabel(u.testCase) + '</a>'
            : '<span class="mono" title="' + esc(u.className + "->" + u.method) + '">' + esc(u.method) + '</span>').join(" ") + '</td>' +
          g.fields.map((f) => '<td>' + esc(r.values[f] ?? "") + '</td>').join("") +
          '<td>' + r.sources.map((x) => {
            const short = x.where.replace(/^.*(=>|->)/, "") + ":" + x.line;
            const href = srcHref(x.file, x.line);
            return href ? '<a class="src mono" href="' + esc(href) + '" title="' + esc(x.where + " · " + x.file + ":" + x.line) + '">' + esc(short) + '</a>' : '<span class="mono" title="' + esc(x.where) + '">' + esc(short) + '</span>';
          }).join("<br>") + '</td></tr>';
      }).join("") + '</tbody></table></div>' : '';

    const sets = '<div class="tdata"><div class="line"><b>Tests that insert this data</b></div><table class="grid td-sets"><thead><tr><th>Test</th><th>Test class</th><th>Inserted with</th><th>Rows</th><th>Taken from</th><th>Insert at</th></tr></thead><tbody>' +
      g.sets.map((i) => {
        const d = model.testData[i];
        const t = model.testCases.find((x) => x.testData.indexOf(i) >= 0);
        const c = ooById.get(d.classId);
        const text = [g.table, d.className, d.method, d.env, t ? tcLabel(t.no) : ""].concat(d.providers.map((p) => p.className + " " + p.method)).join(" ").toLowerCase();
        return '<tr id="tdo-' + i + '" data-text="' + esc(text) + '" data-classes="' + esc(d.classId) + '">' +
          '<td>' + (t ? '<a class="ref mono" href="#tc-' + t.no + '">' + tcLabel(t.no) + '</a> ' : '') + '<span class="mono">' + esc(d.method) + '</span></td>' +
          '<td>' + (c ? '<a class="ref mono" href="#' + testAnchor(c.id) + '">' + esc(ooLabel(c)) + '</a>' : esc(d.className)) + '</td>' +
          '<td><span class="chip c-test">' + esc(d.env) + '</span></td>' +
          '<td>' + (rowRefs(d) || rowsLabel(d)) + '</td>' +
          '<td>' + (d.providers.length ? d.providers.map((p) => srcLink(p.file, p.line, p.className.toLowerCase() + (p.local ? "->" : "=>") + p.method.toLowerCase() + "( )")).join("<br>") : '<span class="chip muted">inline</span>') + '</td>' +
          '<td>' + srcLink(d.file, d.line) + '</td></tr>';
      }).join("") + '</tbody></table></div>';
    return '<div class="card td-group" id="tdt-' + mid(g.table) + '">' + head + defined + rows + sets + '</div>';
  }).join("");

  const providerCard = '<div class="card"><div class="head"><h2>Test data providers</h2><span class="desc">methods the rows come from: ' +
    'helper methods of a test class, or a test data class shared by several tests</span></div>' +
    (providers.length ? '<div class="scroll"><table class="grid"><thead><tr><th>Method</th><th>Class</th><th>Kind</th><th>Returns</th><th>Used by</th></tr></thead><tbody>' +
      providers.map((p) => {
        const own = p.users.every(([d]) => d.classId === p.classId);
        return '<tr><td>' + srcLink(p.file, p.line, p.method + "( )") + '</td><td>' + ooRef(p.classId) + '</td>' +
          '<td>' + (own ? '<span class="chip muted">helper method of the test class</span>'
            : '<span class="chip c-test">test data class' + (p.forTesting ? ' · FOR TESTING' : '') + (p.local ? ' · local' : ' · global') + '</span>') + '</td>' +
          '<td class="mono">' + esc(p.returns) + (p.table && p.table !== String(p.returns).toUpperCase() ? ' <span class="dir">(' + ref(p.table) + ')</span>' : '') + '</td>' +
          '<td>' + p.users.map(([d, i]) => '<a class="ref mono" href="#tdo-' + i + '">' + esc(ooLabel(ooById.get(d.classId) || { name: d.className }) + "->" + d.method) + '</a>').join("<br>") + '</td></tr>';
      }).join("") + '</tbody></table></div>'
      : '<p class="empty" style="padding:10px 18px">All rows are written inline in the test methods (VALUE #( ... )). ' +
        'A test data class with methods that return the rows lets several tests share them.</p>') + '</div>';

  el.innerHTML = tiles + toolbar + '<h2 class="group">Database tables (' + groups.length + ')</h2>' + cards + providerCard;
  const filter = () => {
    const q = document.getElementById("td-filter").value.trim().toLowerCase();
    const cls = document.getElementById("td-class").value;
    const empty = document.getElementById("td-empty").checked;
    let n = 0;
    el.querySelectorAll(".td-group").forEach((g) => {
      if (g.classList.contains("td-none")) {
        g.hidden = !empty || !!cls || (!!q && g.id.toLowerCase().indexOf(q.replace(/[^a-z0-9_]/g, "_")) < 0);
        return;
      }
      let shown = 0;
      g.querySelectorAll("tr[data-text]").forEach((tr) => {
        const show = (!cls || tr.dataset.classes.split(" ").indexOf(cls) >= 0) && (!q || tr.dataset.text.indexOf(q) >= 0);
        tr.hidden = !show;
        if (show && tr.id.indexOf("tdr-") === 0) n++;
        if (show) shown++;
      });
      g.hidden = !shown;
    });
    document.getElementById("td-count").textContent = n + " rows shown";
  };
  ["td-filter", "td-class", "td-empty"].forEach((id) => document.getElementById(id).addEventListener(id === "td-filter" ? "input" : "change", filter));
  filter();
}

// architecture -------------------------------------------------------------------------------
${c4Mermaid.toString()}
const OPS_OF = { SELECT: ["R"], INSERT: ["C"], UPDATE: ["U"], MODIFY: ["C", "U"], DELETE: ["D"] };
const OP_CLASS = { C: "INSERT", R: "SELECT", U: "UPDATE", D: "DELETE" };
function targetHref(t) {
  if (!t) return "";
  if (t.type === "oo") return ooById.has(t.id) ? "#" + ooAnchor(t.id) : "";
  if (t.type === "ddic") return ddicIndex.has(t.id) ? "#" + anchor(t.id) : "";
  if (t.type === "proc") return "#" + procAnchor(t.objectType, t.id);
  if (t.type === "auth") return "#auth-" + mid(t.id);
  if (t.type === "tc") return "#tc-" + t.id;
  if (t.type === "msg") return "#msg-" + mid(t.id);
  return "";
}
function targetLink(t, label, plain) {
  const h = targetHref(t);
  const cls = plain ? "ref" : "ref mono";
  return h ? '<a class="' + cls + '" href="' + h + '">' + esc(label) + '</a>' : '<span class="' + (plain ? "" : "mono") + '">' + esc(label) + '</span>';
}
const tcLink = (no) => '<a class="ref mono" href="#tc-' + no + '">' + tcLabel(no) + '</a>';
const optOn = (id) => { const i = document.getElementById(id); return !i || i.checked; };
let c4Rendered = false;
async function renderC4() {
  const el = document.getElementById("c4");
  if (!el || c4Rendered) return;
  c4Rendered = true;
  if (!model.components.elements.length) { el.innerHTML = '<p class="empty">No components found.</p>'; return; }
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", securityLevel: "strict", maxTextSize: 2000000, maxEdges: 20000,
    c4: { useMaxWidth: false, diagramMarginY: 10 } });
  const folder = document.getElementById("c4-folder");
  const text = c4Mermaid(model.components, { db: optOn("c4-db"), local: optOn("c4-local"), auth: optOn("c4-auth"), boundary: folder ? folder.value : "" });
  try {
    const { svg } = await mermaid.render("c4svg" + (++renderCount), text);
    el.innerHTML = svg;
  } catch (e) {
    el.innerHTML = '<div class="err">' + esc(e.message || e) + '\n\n' + esc(text) + '</div>';
  }
}
function c4FolderSelect() {
  // one folder at a time when the whole diagram would be too large to read; the largest folder first
  const c = model.components;
  if (c.boundaries.length < 2) return '';
  const count = (b) => c.elements.filter((e) => e.boundary === b.alias).length;
  const sorted = c.boundaries.slice().sort((a, b) => count(b) - count(a));
  const initial = c.elements.length > 60 ? sorted[0].alias : "";
  return '<label>Folder <select id="c4-folder"><option value=""' + (initial ? '' : ' selected') + '>all folders (' + c.elements.length + ')</option>' +
    c.boundaries.map((b) => '<option value="' + esc(b.alias) + '"' + (b.alias === initial ? ' selected' : '') + '>' + esc(b.folder || model.source) + ' (' + count(b) + ')</option>').join("") +
    '</select></label>';
}
function componentsPanel() {
  const c = model.components;
  if (!c.elements.length) return '<p class="empty">No components found.</p>';
  const byAlias = new Map(c.elements.map((e) => [e.alias, e]));
  const elLink = (alias) => { const e = byAlias.get(alias); return e ? targetLink(e.target, e.name) : esc(alias); };
  const rows = c.elements.map((e) => {
    const b = c.boundaries.find((x) => x.alias === e.boundary);
    const out = c.relations.filter((r) => r.from === e.alias).map((r) => '<div><span class="dir">' + esc(r.label) + '</span> ' + elLink(r.to) + '</div>').join("");
    return '<tr><td>' + targetLink(e.target, e.name) + '</td><td>' + esc(e.technology) + '</td><td class="mono">' + esc(b ? b.folder || model.source : "") + '</td>' +
      '<td>' + esc(e.description) + '</td><td>' + out + '</td><td>' + (e.file ? srcLink(e.file, e.line, "open") : '') + '</td></tr>';
  }).join("");
  return '<div class="card"><div class="head"><h2>Components</h2><span class="desc">C4 level 3, derived from the code: global classes and interfaces, ' +
    'local interfaces with their local implementations, programs and function groups, tables and views, authorization objects; grouped by folder. Test classes are left out.</span></div>' +
    '<div class="body"><div class="toolbar" id="c4-toolbar">' + c4FolderSelect() +
    '<label><input type="checkbox" id="c4-db" checked> Tables and views</label>' +
    '<label><input type="checkbox" id="c4-local" checked> Local classes</label>' +
    '<label><input type="checkbox" id="c4-auth" checked> Authorization objects</label></div>' +
    '<div id="c4"></div><div class="legend">Relations: implements, inherits from, uses (attribute or call), raises, Open SQL (SELECT/INSERT/UPDATE/MODIFY/DELETE), ' +
    'selects from (CDS data source, view base table), AUTHORITY-CHECK with its activities, access control (CDS access control with PFCG_AUTH). The table below lists the same.</div></div></div>' +
    '<div class="card"><div class="head"><h2>Components and their relations</h2><span class="desc">' + c.elements.length + ' components · ' + c.relations.length + ' relations</span></div>' +
    '<div class="scroll"><table class="grid"><thead><tr><th>Component</th><th>Technology</th><th>Folder</th><th>Description</th><th>Relations</th><th>Source</th></tr></thead><tbody>' +
    rows + '</tbody></table></div></div>';
}
function crudPanel() {
  const c = model.crud;
  if (!c.rows.length) return '<p class="empty">No Open SQL in the production code.</p>';
  const cell = (x) => {
    if (!x) return '<td class="ops"></td>';
    const title = x.sites.map((s) => s.operation + " in " + s.method + " · " + s.file + ":" + s.line)
      .concat(x.via.length ? ["read through " + x.via.join(", ")] : []).join("\n");
    const ops = x.ops.map((op) => {
      const s = x.sites.find((y) => (OPS_OF[y.operation] || []).indexOf(op) >= 0);
      const href = s ? srcHref(s.file, s.line) : "";
      const tag = '<span class="op ' + OP_CLASS[op] + '">' + op + '</span>';
      return href ? '<a href="' + esc(href) + '">' + tag + '</a>' : tag;
    }).join(" ");
    const via = x.via.length && x.ops.indexOf("R") < 0 ? '<span class="op via">r</span>' : '';
    return '<td class="ops" title="' + esc(title) + '">' + ops + (ops && via ? ' ' : '') + via + '</td>';
  };
  const rowLink = (r) => r.classId ? targetLink({ type: "oo", id: r.classId }, r.label) : targetLink({ type: "proc", objectType: r.ownerType, id: r.owner }, r.label);
  const matrix = '<div class="card"><div class="head"><h2>CRUD matrix</h2><span class="desc">which class, program or function group creates, reads, updates or deletes which table or view · production code only</span></div>' +
    '<div class="body scroll"><table class="matrix"><thead><tr><th></th>' +
    c.entities.map((e) => '<th class="rot"><div>' + ref(e.name) + '</div></th>').join("") + '</tr><tr><th></th>' +
    c.entities.map((e) => '<th class="sub" title="' + esc(e.description) + '">' + esc(e.kind === "CDS view" ? "CDS" : e.kind === "DDIC view" ? "view" : "table") + (e.accessControl ? " · DCL" : "") + '</th>').join("") +
    '</tr></thead><tbody>' + c.rows.map((r) => '<tr><td class="name">' + rowLink(r) + '</td>' + c.entities.map((e) => cell(r.cells[e.name])).join("") + '</tr>').join("") +
    '</tbody></table><div class="legend"><span class="op INSERT">C</span> create (INSERT, MODIFY) · <span class="op SELECT">R</span> read (SELECT) · ' +
    '<span class="op UPDATE">U</span> update (UPDATE, MODIFY) · <span class="op DELETE">D</span> delete · <span class="op via">r</span> read through a view (CDS data source or view base table) · ' +
    'DCL: CDS access control · a letter opens the statement, the cell tooltip lists all</div></div></div>';
  const perTable = '<div class="card"><div class="head"><h2>Per table and view</h2><span class="desc">who writes and who reads each table or view</span></div>' +
    '<div class="scroll"><table class="grid"><thead><tr><th>Table/view</th><th>Kind</th><th>Created by</th><th>Read by</th><th>Updated by</th><th>Deleted by</th><th>Read through</th></tr></thead><tbody>' +
    c.entities.map((e) => {
      const who = (op) => c.rows.filter((r) => r.cells[e.name] && r.cells[e.name].ops.indexOf(op) >= 0).map(rowLink).join("<br>");
      const via = [...new Set(c.rows.flatMap((r) => r.cells[e.name] ? r.cells[e.name].via : []))].map(ref).join(", ");
      return '<tr><td>' + ref(e.name) + '</td><td>' + esc(e.kind) + (e.accessControl ? ' <span class="chip muted">access control</span>' : '') + '</td><td>' + who("C") + '</td><td>' + who("R") + '</td><td>' + who("U") + '</td><td>' + who("D") + '</td><td>' + via + '</td></tr>';
    }).join("") + '</tbody></table></div></div>';
  return matrix + perTable;
}
const MSG_STATUS = { "raised, tested": "c-test", "raised, not tested": "warn", "expected, raise not found": "key", "not used": "muted" };
function messagesPanel() {
  const m = model.messages;
  if (!m.catalog.length) return '<p class="empty">No T100 messages found: no message class in the repository and no MESSAGE or T100 exception text in the code.</p>';
  const sites = m.sites;
  const cols = m.catalog.filter((e) => e.raisedAt.length || e.tests.length);
  const classes = [...new Set(cols.map((e) => e.msgClass))];
  let matrix = '';
  if (cols.length && m.apis.length) {
    let last = "";
    const rows = m.apis.map((a) => {
      let sep = "";
      if (a.id !== last) {
        last = a.id;
        sep = '<tr class="sep"><td colspan="' + (cols.length + 2) + '">' + esc(a.kind) + ' ' + targetLink(a.kind === "function module" ? { type: "proc", objectType: "FUGR", id: a.id } : { type: "oo", id: a.id }, a.name) + '</td></tr>';
      }
      return sep + '<tr><td class="name">' + srcLink(a.file, a.line, a.method) + '</td>' +
        '<td class="cell">' + (a.tests.length ? a.tests.map(tcLink).join(" ") : '<span class="chip warn">none</span>') + '</td>' +
        cols.map((e) => {
          const x = a.messages.find((y) => y.key === e.key);
          if (!x) return '<td class="cell"></td>';
          if (x.tests.length) return '<td class="cell" title="' + esc(e.key + " is expected by these tests") + '">' + x.tests.map(tcLink).join(" ") + '</td>';
          return '<td class="cell"><span class="chip warn" title="' + esc((x.direct ? "raised in the method itself" : "raised in a method it calls") + ", no test expects it") + '">no test</span></td>';
        }).join("") + '</tr>';
    }).join("");
    matrix = '<div class="card"><div class="head"><h2>Public methods × messages × tests</h2><span class="desc">rows: methods of global interfaces, public methods of global classes, function modules · ' +
      'a cell: the method can raise the message (itself or through the methods it calls), with the tests that expect it, or <span class="chip warn">no test</span></span></div>' +
      '<div class="body scroll"><table class="matrix msgs"><thead><tr><th></th><th></th>' +
      classes.map((k) => '<th class="cat" colspan="' + cols.filter((e) => e.msgClass === k).length + '">' + esc(k) + '</th>').join("") + '</tr>' +
      '<tr><th>Method</th><th class="sub">tests calling it</th>' + cols.map((e) => '<th class="no" title="' + esc(e.text) + '"><a class="ref" href="#msg-' + mid(e.key) + '">' + esc(e.no) + '</a></th>').join("") + '</tr></thead><tbody>' +
      rows + '</tbody></table><div class="legend">The call graph follows own methods, aliases, attributes typed with a class or interface of the model, static calls, CALL FUNCTION and PERFORM; ' +
      'calls through local variables are not followed. A test counts for a message when it calls the method and expects the message (CATCH after cl_abap_unit_assert=>fail with the message number).</div></div></div>';
  }
  const apiLabel = new Map(m.apis.map((a) => [a.key, a.name.toLowerCase() + (a.kind === "class" ? "=>" : "~") + a.method]));
  const catalog = '<div class="card"><div class="head"><h2>Messages</h2><span class="desc">' + m.catalog.length + ' messages · where they are raised, which public methods can raise them, which tests expect them</span></div>' +
    '<div class="scroll"><table class="grid"><thead><tr><th>Message</th><th>Text</th><th>Status</th><th>Raised in</th><th>Public methods</th><th>Expected by</th></tr></thead><tbody>' +
    m.catalog.map((e) => '<tr id="msg-' + mid(e.key) + '"><td class="mono">' + esc(e.key) + '</td><td>' + esc(e.text) + (e.defined ? '' : ' <span class="chip muted">not in a message class of the model</span>') + '</td>' +
      '<td><span class="chip ' + (MSG_STATUS[e.status] || "muted") + '">' + esc(e.status) + '</span></td>' +
      '<td>' + e.raisedAt.map((i) => { const s = sites[i]; return '<div>' + srcLink(s.file, s.line, placeLabel(s)) + (s.exception ? ' <span class="dir">raises</span> ' + ooRef(s.exception) : '') + '</div>'; }).join("") + '</td>' +
      '<td class="mono">' + e.apis.map((k) => esc(apiLabel.get(k) || k)).join("<br>") + '</td>' +
      '<td>' + e.tests.map(tcLink).join(" ") + '</td></tr>').join("") + '</tbody></table></div></div>';
  return matrix + catalog;
}
function findingsPanel() {
  const list = model.findings;
  if (!list.length) return '<p class="empty">No findings.</p>';
  const tile = (n, label) => '<div class="tile"><b>' + n + '</b><span>' + esc(label) + '</span></div>';
  const cats = [...new Set(list.map((f) => f.category))];
  return '<div class="tiles">' + tile(list.filter((f) => f.severity === "warning").length, "warnings") + tile(list.filter((f) => f.severity !== "warning").length, "hints") +
    cats.map((k) => tile(list.filter((f) => f.category === k).reduce((n, f) => n + f.items.length, 0), k.toLowerCase() + " · places")).join("") + '</div>' +
    '<p class="sub" style="margin:-8px 0 16px">Detected from the code, so these are hints to look at, not verdicts.</p>' +
    list.map((f) => '<div class="card finding" id="finding-' + esc(f.id) + '"><div class="head"><span class="mono sub">' + esc(f.id) + '</span>' +
      '<span class="chip ' + (f.severity === "warning" ? "warn" : "muted") + '">' + esc(f.severity) + '</span><span class="chip">' + esc(f.category) + '</span>' +
      '<h2>' + esc(f.title) + '</h2><span class="desc">' + f.items.length + (f.items.length === 1 ? " place" : " places") + '</span></div>' +
      '<div class="body"><div class="sub">' + esc(f.detail) + '</div>' + findingItems(f.items) + '</div></div>').join("");
}
function findingItems(items) {
  // long lists: the first 20, the rest behind a "more" toggle
  const li = (i) => '<li>' + targetLink(i.target, i.label, true) + (i.file ? srcLink(i.file, i.line, "open") : '') + '</li>';
  const first = items.slice(0, 20);
  const rest = items.slice(20);
  return '<ul>' + first.map(li).join("") + '</ul>' +
    (rest.length ? '<details><summary class="sub" style="cursor:pointer">' + rest.length + ' more</summary><ul>' + rest.map(li).join("") + '</ul></details>' : '');
}
function renderArchitecture() {
  const el = document.getElementById("tab-architecture");
  const current = el.querySelector(".subnav button.active");
  const sub = current ? current.dataset.sub : "components";
  el.innerHTML = '<div class="subnav"><button data-sub="components">Components (' + model.components.elements.length + ')</button>' +
    '<button data-sub="crud">CRUD matrix</button>' +
    '<button data-sub="messages">Messages (' + model.messages.catalog.length + ')</button>' +
    '<button data-sub="findings">Findings (' + model.findings.length + ')</button></div>' +
    '<div class="subpanel" id="sub-architecture-components">' + componentsPanel() + '</div>' +
    '<div class="subpanel" id="sub-architecture-crud">' + crudPanel() + '</div>' +
    '<div class="subpanel" id="sub-architecture-messages">' + messagesPanel() + '</div>' +
    '<div class="subpanel" id="sub-architecture-findings">' + findingsPanel() + '</div>';
  el.querySelectorAll(".subnav button").forEach((b) => b.addEventListener("click", () => showSubTab("architecture", b.dataset.sub)));
  el.querySelectorAll("#c4-toolbar input, #c4-toolbar select").forEach((i) => i.addEventListener("change", () => { c4Rendered = false; renderC4(); }));
  c4Rendered = false;
  showSubTab("architecture", sub);
}

function renderAll() {
  renderOverview();
  renderArchitecture();
  renderDb();
  renderTests();
  renderTestData();
  renderClasses();
}
renderAll();
showTab((location.hash || "#overview").slice(1));
</script>
</body>
</html>
`;
}
