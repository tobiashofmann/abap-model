// SPDX-FileCopyrightText: Copyright (c) 2026 Tobias Hofmann
// SPDX-License-Identifier: Apache-2.0
// Generates a visual model of the ABAP code as a static HTML page:
//   - DDIC: tables and structures (TABL), DDIC views (VIEW), CDS views (DDLS) and table types (TTYP),
//     fields resolved through data element and domain to type, length, texts and fixed values
//   - a UML class diagram (Mermaid) of global and local classes, interfaces, test classes, programs
//     and function groups, with typed signatures, attributes, inheritance and interface implementation
//   - which class/method, function module or FORM reads or writes which table or view (Open SQL),
//     plus where DDIC objects are used as types
//
// Every ABAP object (abapGit format, .abap/.xml) in the source folder and its subfolders is modeled.
// DDIC folders (default: the other input_folder entries of abap_transpile.json, e.g. stubs for SAP
// standard types) are only used to resolve data elements and domains; they are not drawn.
//
// Parsing uses @abaplint/core with the project's abaplint.json (if present). Mermaid is copied next
// to the page, so it works offline (file://). Re-running replaces the output.
//
// Usage: node tools/abap/generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]...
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

// ---------------------------------------------------------------------------------------------
// read and parse
// ---------------------------------------------------------------------------------------------

const config = existsSync("abaplint.json")
  ? new abaplint.Config(await readFile("abaplint.json", "utf8"))
  : abaplint.Config.getDefault();
const reg = new abaplint.Registry(config);
const fileKind = new Map(); // file name as given to abaplint -> "src" | "ddic"
const srcKeys = new Set(); // "TYPE NAME" of the objects in src

for (const [dir, kind] of [[sourceDir, "src"], ...ddicDirs.map((d) => [d, "ddic"])]) {
  for (const file of await findFiles(dir)) {
    // .asddls/.acds: CDS source of a DDLS
    if (!/\.(abap|xml|asddls|acds)$/i.test(file)) continue;
    const base = path.basename(file);
    const [name, type] = base.split(".");
    if (!type) continue;
    const key = `${type.toUpperCase()} ${objectName(name)}`;
    if (kind === "ddic" && srcKeys.has(key)) continue; // the project's own object wins
    if (kind === "src") srcKeys.add(key);
    reg.addFile(new abaplint.MemoryFile(base, await readFile(file, "utf8")));
    if (!fileKind.has(base) || kind === "src") fileKind.set(base, kind);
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
const sqlUsage = collectSqlUsage();
const typeUsage = collectTypeUsage();

const model = {
  generated: new Date().toISOString(),
  tables,
  views,
  cdsViews,
  tableTypes,
  classes,
  interfaces,
  programs,
  functionGroups,
  sqlUsage,
  typeUsage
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

console.log(`ABAP model: ${tables.length} table(s)/structure(s), ${views.length} view(s), ` +
  `${cdsViews.length} CDS view(s), ${tableTypes.length} table type(s), ${classes.length} class(es), ` +
  `${interfaces.length} interface(s), ${programs.length} program(s), ${functionGroups.length} function group(s) ` +
  `from ${sourceDir}/` +
  (ddicDirs.length ? ` (DDIC lookup: ${ddicDirs.join(", ")})` : "") + ` -> ${outputDir}/index.html`);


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
    .map((m) => describeMethod(m, info));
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
    description: shortDescription(entry.file, def.getName()),
    attributes,
    types,
    methods
  });
}

function describeMethod(m, info) {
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

function shortDescription(file, name) {
  // ABAP Doc ("!) directly above "CLASS name DEFINITION" / "INTERFACE name"
  const lines = file.getRaw().split(/\r?\n/);
  const re = new RegExp(`^\\s*(CLASS|INTERFACE)\\s+${name.replace(/[/]/g, "\\/")}\\b(?!.*DEFERRED)(?!.*LOAD)`, "i");
  const idx = lines.findIndex((l) => re.test(l) && !/IMPLEMENTATION/i.test(l));
  if (idx < 0) return "";
  const doc = [];
  for (let i = idx - 1; i >= 0 && /^\s*"!/.test(lines[i]); i--) doc.unshift(lines[i].replace(/^\s*"!\s?/, ""));
  return doc.join(" ").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}


// ---------------------------------------------------------------------------------------------
// usage: Open SQL and types
// ---------------------------------------------------------------------------------------------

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
  // procedural units: the name is the second word of the statement
  const units = [[S.Form, "form"], [S.FunctionModule, "function"], [S.Module, "module"]];
  const unitEnds = [S.EndForm, S.EndFunction, S.EndModule];
  const usage = [];
  for (const obj of reg.getObjects()) {
    if (!(obj instanceof abaplint.ABAPObject) || !isModeled(obj)) continue;
    for (const file of obj.getABAPFiles()) {
      let currentClass = "";
      let currentMethod = "";
      let unit = "";
      let unitName = "";
      for (const st of file.getStatements()) {
        const g = st.get();
        if (g instanceof S.ClassImplementation) currentClass = st.findFirstExpression(abaplint.Expressions.ClassName)?.concatTokens() ?? "";
        else if (g instanceof S.EndClass) currentClass = "";
        else if (g instanceof S.MethodImplementation) currentMethod = st.findFirstExpression(abaplint.Expressions.MethodName)?.concatTokens() ?? "";
        else if (g instanceof S.EndMethod) currentMethod = "";
        else if (unitEnds.some((cls) => g instanceof cls)) { unit = ""; unitName = ""; }
        else {
          const u = units.find(([cls]) => g instanceof cls);
          if (u) { unit = u[1]; unitName = st.getTokens()[1]?.getStr() ?? ""; }
        }

        const kind = kinds.find(([cls]) => g instanceof cls);
        if (!kind) continue;
        for (const t of st.findAllExpressions(abaplint.Expressions.DatabaseTable)) {
          const table = sqlTargets.get(t.concatTokens().toUpperCase());
          if (!table) continue;
          const inClass = currentClass !== "";
          usage.push({
            table, operation: kind[1], owner: obj.getName(), ownerType: obj.getType(),
            className: currentClass.toUpperCase(),
            method: inClass ? currentMethod.toLowerCase() : unitName.toLowerCase(),
            unit: inClass ? "method" : unit,
            file: file.getFilename(), line: st.getStart().getRow(),
            test: /testclasses/i.test(file.getFilename())
          });
        }
      }
    }
  }
  return usage;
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

function isModeled(obj) {
  return origin.get(`${obj.getType()} ${obj.getName().toUpperCase()}`) === "src";
}

function parseArgs(argv) {
  const result = { src: [], out: [], ddic: [] };
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(src|out|ddic)(?:=(.*))?$/);
    if (!m) {
      console.error(`Unknown argument: ${argv[i]}\nUsage: generate-model.mjs [--src src] [--out abap-model] [--ddic <dir>]...`);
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
// page
// ---------------------------------------------------------------------------------------------

function page(data) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ABAP model: database and classes</title>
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
</style>
</head>
<body>
<header>
  <h1>ABAP model</h1>
  <div class="sub" id="summary"></div>
</header>
<nav>
  <button data-tab="db" class="active">Database</button>
  <button data-tab="uml">Class diagram</button>
  <button data-tab="classes">Object details</button>
</nav>
<main>
  <section id="tab-db"></section>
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
      <span class="mono">--&gt;</span> association
    </div>
  </section>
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
  [model.programs.length, "program(s)"], [model.functionGroups.length, "function group(s)"]
].filter(([n], i) => n || i === 0 || i === 5).map(([n, l]) => n + " " + l).join(" · ") +
  " · generated " + new Date(model.generated).toLocaleString("en-US");

// tabs -------------------------------------------------------------------------------------
const tabs = document.querySelectorAll("nav button");
function showTab(name) {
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
  return '<div class="body">' + (withSql ? '<h3>Open SQL</h3>' + usageTable(sql) : '') +
    '<h3>Used as type</h3>' + (types.length ? '<table class="grid"><tbody>' + types.map((u) =>
      '<tr><td class="mono">' + esc(u.file) + ':' + u.line + '</td><td class="mono">' + esc(u.code) + '</td></tr>').join("") +
      '</tbody></table>' : '<p class="empty">nowhere</p>') + '</div>';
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
    chip(t.fields.length + " fields" + (isStructure(t) ? "" : " · " + keyCount + " key"))
  ]) + '<div class="body" style="padding:0">' + fieldsTable(t.fields, false) + '</div>' +
    usageBlock(t.name, !isStructure(t)) + '</div>';
}
function renderView(v) {
  return cardHead(v.name, v.description, [chip("DDIC view" + (v.viewClass ? " " + v.viewClass : "")), chip(v.fields.length + " fields")]) +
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
    chip(c.fields.length + " elements")
  ], c.displayName) +
    meta([
      ["Data sources", c.sources.map((s) => ref(s.name) + (s.as ? ' <span class="dir">as</span> <span class="mono">' + esc(s.as) + '</span>' : '')).join(", ")],
      ["Associations", c.associations.map((a) => ref(a.name) + (a.as ? ' <span class="dir">as</span> <span class="mono">' + esc(a.as) + '</span>' : '')).join(", ")],
      ["Parameters", c.parameters.map((p) => '<span class="mono">' + esc(p.name + " : " + p.type) + '</span>').join(", ")],
      ["SQL view", c.sqlViewName ? '<span class="mono">' + esc(c.sqlViewName) + '</span>' : ""],
      ["File", c.file ? '<span class="mono">' + esc(c.file) + '</span>' : ""]
    ]) + '<div class="body" style="padding:0">' + fieldsTable(c.fields, true) + '</div>' + usageBlock(c.name, true) + '</div>';
}
function renderTableType(t) {
  return cardHead(t.name, t.description, [chip("Table type")]) +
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
  // in-page links must not switch tabs through the hash handling
  el.querySelectorAll('a[href^="#"]').forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    document.getElementById(a.getAttribute("href").slice(1))?.scrollIntoView({ behavior: "smooth" });
  }));
}
const UNIT = { form: "FORM ", function: "FUNCTION ", module: "MODULE " };
function usageTable(list) {
  if (!list.length) return '<p class="empty">no accesses</p>';
  return '<table class="grid"><thead><tr><th>Operation</th><th>Table/view</th><th>Object</th><th>Method/routine</th><th>Source</th><th></th></tr></thead><tbody>' +
    list.map((u) => '<tr><td><span class="op ' + u.operation + '">' + u.operation + '</span></td>' +
      '<td>' + ref(u.table) + '</td>' +
      '<td class="mono">' + esc(u.className || u.owner) + '</td><td class="mono">' + esc((UNIT[u.unit] || "") + u.method) + '</td>' +
      '<td class="mono">' + esc(u.file) + ':' + u.line + '</td>' +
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
    lines.push("  class " + ooNode(c) + "[\"" + c.name.toUpperCase() + "\"] {");
    if (c.kind === "interface") lines.push("    <<interface>>");
    else if (c.forTesting) lines.push("    <<test>>");
    else if (c.abstract) lines.push("    <<abstract>>");
    else if (c.local) lines.push("    <<local>>");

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
      lines.push("  class " + ddicNode(t.name) + "[\"" + t.name + "\"] {");
      lines.push("    <<table>>");
      for (const f of t.fields) lines.push("    " + (f.key ? "🔑 " : "") + mtype(f.include ? "INCLUDE " + f.include : f.name + " " + typeLabel(f)));
      lines.push("  }");
    }
    for (const v of model.views) {
      shownDdic.add(v.name);
      lines.push("  class " + ddicNode(v.name) + "[\"" + v.name + "\"] {");
      lines.push("    <<view>>");
      for (const f of v.fields) lines.push("    " + (f.key ? "🔑 " : "") + mtype(f.name + " " + typeLabel(f)));
      lines.push("  }");
    }
  }
  if (showCds) {
    for (const c of model.cdsViews) {
      shownDdic.add(c.name);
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
function renderOO(c) {
  const chips = [
    c.kind === "interface" ? '<span class="chip">Interface</span>' : '<span class="chip">Class</span>',
    c.global ? '<span class="chip muted">global</span>' : '<span class="chip local">local in ' + esc(c.owner) + '</span>',
    c.forTesting ? '<span class="chip test">FOR TESTING' + (c.riskLevel ? " · " + esc(c.riskLevel) : "") + '</span>' : '',
    c.final ? '<span class="chip muted">FINAL</span>' : '',
    c.abstract ? '<span class="chip muted">ABSTRACT</span>' : ''
  ].join("");
  const rel = [
    c.superClass ? 'inherits from <span class="mono">' + esc(c.superClass) + '</span>' : '',
    c.interfaces.length ? 'implements <span class="mono">' + c.interfaces.map(esc).join(", ") + '</span>' : ''
  ].filter(Boolean).join(" · ");
  const sql = model.sqlUsage.filter((u) => u.className && findOO(u.className, u.owner) === c);
  return '<details class="cls"' + (c.global ? " open" : "") + '><summary>' +
    '<span class="name">' + esc(c.name) + '</span>' + chips +
    '<span class="desc">' + esc(c.description) + '</span></summary><div class="inner">' +
    (rel ? '<div class="sub">' + rel + '</div>' : '') +
    '<div class="sub mono">' + esc(c.file) + '</div>' +
    (c.types.length ? '<h3>Types</h3><table class="grid"><tbody>' + c.types.map((t) =>
      '<tr><td><span class="vis">' + VIS[t.visibility] + '</span><span class="mono">' + esc(t.name) + '</span></td><td class="mono">' + esc(t.type) + '</td></tr>').join("") + '</tbody></table>' : '') +
    (c.attributes.length ? '<h3>Attributes and constants</h3><table class="grid"><tbody>' + c.attributes.map((a) =>
      '<tr><td><span class="vis">' + VIS[a.visibility] + '</span><span class="mono">' + esc(a.name) + '</span></td>' +
      '<td class="mono">' + esc(a.type) + '</td><td>' +
      (a.constant ? '<span class="chip muted">CONSTANT</span>' : a.static ? '<span class="chip muted">CLASS-DATA</span>' : '') +
      (a.readOnly && !a.constant ? '<span class="chip muted">READ-ONLY</span>' : '') + '</td></tr>').join("") + '</tbody></table>' : '') +
    '<h3>Methods</h3>' + (c.methods.length ? '<table class="grid"><tbody>' + c.methods.map((m) =>
      '<tr><td style="width:30%"><span class="vis">' + VIS[m.visibility] + '</span><span class="mono"' + (m.static ? ' style="text-decoration:underline"' : '') + '>' + esc(m.name) + '</span> ' +
      (m.forTesting ? '<span class="chip test">Test</span>' : '') + (m.abstract ? '<span class="chip muted">ABSTRACT</span>' : '') +
      (m.redefinition ? '<span class="chip muted">REDEFINITION</span>' : '') + '</td>' +
      '<td class="sig">' + (sig(m) || '<span class="dir">no parameters</span>') + '</td></tr>').join("") + '</tbody></table>'
      : '<p class="empty">' + (c.interfaces.length ? 'only methods of the implemented interfaces' : 'none') + '</p>') +
    (c.aliases.length ? '<h3>Aliases</h3><p class="mono">' + c.aliases.map((a) => esc(a.name) + " → " + esc(a.component)).join(", ") + '</p>' : '') +
    (sql.length ? '<h3>Database accesses</h3>' + usageTable(sql) : '') +
    '</div></details>';
}
const PROG_KIND = { report: "Report", include: "Include", modulepool: "Module pool" };
function renderProc(p, type) {
  const locals = [...model.classes, ...model.interfaces].filter((c) => c.local && c.owner === p.name && c.ownerType === type);
  const sql = model.sqlUsage.filter((u) => u.owner === p.name && u.ownerType === type && !u.className);
  const routines = (list, label) => list.length ? '<h3>' + label + '</h3><table class="grid"><tbody>' + list.map((m) =>
    '<tr><td style="width:30%"><span class="mono">' + esc(m.name) + '</span> ' +
    (m.type && m.type !== "regular" ? '<span class="chip muted">' + esc(m.type) + '</span>' : '') +
    (m.description ? '<div class="sub">' + esc(m.description) + '</div>' : '') + '</td>' +
    '<td class="sig">' + (sig(m) || '<span class="dir">no parameters</span>') + '</td></tr>').join("") + '</tbody></table>' : '';
  return '<details class="cls"' + (type === "FUGR" || p.kind === "report" ? " open" : "") + '><summary>' +
    '<span class="name">' + esc(p.name) + '</span>' +
    '<span class="chip">' + (type === "FUGR" ? "Function group" : "Program") + '</span>' +
    (type === "PROG" ? '<span class="chip muted">' + esc(PROG_KIND[p.kind] || p.kind) + '</span>' : '') +
    '<span class="desc">' + esc(p.description) + '</span></summary><div class="inner">' +
    '<div class="sub mono">' + esc(p.file) + '</div>' +
    (p.includes.length ? '<div class="sub">Includes: <span class="mono">' + p.includes.map(esc).join(", ") + '</span></div>' : '') +
    routines(p.modules || [], "Function modules") +
    routines(p.forms, "FORM routines") +
    (locals.length ? '<h3>Local classes and interfaces</h3><p class="mono">' + locals.map((c) => esc(c.name)).join(", ") + '</p>' : '') +
    (sql.length ? '<h3>Database accesses</h3>' + usageTable(sql) : '') +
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

renderDb();
renderClasses();
showTab((location.hash || "#db").slice(1));
</script>
</body>
</html>
`;
}
