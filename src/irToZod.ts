import { Xsd2ZodError } from "./errors.js";
import { clarkToLocal, trySplitClark } from "./qname.js";
import { standaloneHelperExportNames, standaloneHelperSource } from "./standaloneHelpers.js";
import type {
  ChoiceArrayField,
  ComplexTypeDef,
  ElementDef,
  Facet,
  IrField,
  QName,
  SimpleTypeDef,
  XsdIr,
} from "./types.js";
import { PACKAGE_VERSION } from "./version.js";
import type { XmlChoiceMeta, XmlLexicalFacets, XmlSimpleTypeMeta } from "./xmlMeta.js";
import {
  XSD_BIGINT_TYPE_NAMES,
  XSD_INTEGER_TYPE_NAMES,
  XSD_SAFE_INTEGER_TYPE_NAMES,
} from "./xsdBuiltins.js";
import { canonicalDecimalLexical, xsdDecimalCompare } from "./xsdChecks.js";
import { parseXsdDatatype, writeXsdDatatype, type XsdDatatypeName } from "./xsdDateTime.js";

const XSD_NS = "http://www.w3.org/2001/XMLSchema";

const NUMBER_PRIMITIVES = new Set([...XSD_SAFE_INTEGER_TYPE_NAMES, "decimal", "float", "double"]);

// Date/time builtins that datatypes: "structured" parses into plain objects
// (xsdDateTime.ts): builtin local name → generated-code helper and TS type.
export const XSD_STRUCTURED_TYPES: ReadonlyMap<
  string,
  { parseFn: string; writeFn: string; tsType: string }
> = new Map([
  ["date", { parseFn: "parseXsdDate", writeFn: "writeXsdDate", tsType: "XsdDate" }],
  ["dateTime", { parseFn: "parseXsdDateTime", writeFn: "writeXsdDateTime", tsType: "XsdDateTime" }],
  ["time", { parseFn: "parseXsdTime", writeFn: "writeXsdTime", tsType: "XsdTime" }],
  ["gYear", { parseFn: "parseXsdGYear", writeFn: "writeXsdGYear", tsType: "XsdGYear" }],
  [
    "gYearMonth",
    { parseFn: "parseXsdGYearMonth", writeFn: "writeXsdGYearMonth", tsType: "XsdGYearMonth" },
  ],
  ["gMonth", { parseFn: "parseXsdGMonth", writeFn: "writeXsdGMonth", tsType: "XsdGMonth" }],
  [
    "gMonthDay",
    { parseFn: "parseXsdGMonthDay", writeFn: "writeXsdGMonthDay", tsType: "XsdGMonthDay" },
  ],
  ["gDay", { parseFn: "parseXsdGDay", writeFn: "writeXsdGDay", tsType: "XsdGDay" }],
  ["duration", { parseFn: "parseXsdDuration", writeFn: "writeXsdDuration", tsType: "XsdDuration" }],
]);

// Structured helper for a builtin local name, narrowed for the dispatch fns.
const structuredType = (
  builtinLocal: string | undefined,
):
  | ({ parseFn: string; writeFn: string; tsType: string } & { name: XsdDatatypeName })
  | undefined => {
  const info = builtinLocal === undefined ? undefined : XSD_STRUCTURED_TYPES.get(builtinLocal);
  return info === undefined ? undefined : { ...info, name: builtinLocal as XsdDatatypeName };
};

// Parse a fixed/default lexical at codegen time and emit it as an object
// literal matching the structured runtime value.
const structuredLiteral = (name: XsdDatatypeName, raw: string): string =>
  JSON.stringify(parseXsdDatatype(name, raw));

// Builtins whose lexical space the zod tier can check (xsdLexicals.ts has the
// validators): builtin local name → exported validator function. NOTATION,
// anyURI, normalizedString and token are absent on purpose — see
// xsdLexicals.ts for why their lexical check is impossible or vacuous.
export const XSD_LEXICAL_VALIDATORS: ReadonlyMap<string, string> = new Map([
  ["QName", "xsdQName"],
  ["date", "xsdDate"],
  ["dateTime", "xsdDateTime"],
  ["time", "xsdTime"],
  ["gYear", "xsdGYear"],
  ["gYearMonth", "xsdGYearMonth"],
  ["gMonth", "xsdGMonth"],
  ["gMonthDay", "xsdGMonthDay"],
  ["gDay", "xsdGDay"],
  ["duration", "xsdDuration"],
  ["hexBinary", "xsdHexBinary"],
  ["base64Binary", "xsdBase64Binary"],
  ["language", "xsdLanguage"],
  ["Name", "xsdName"],
  ["NCName", "xsdNCName"],
  ["ID", "xsdNCName"],
  ["IDREF", "xsdNCName"],
  ["ENTITY", "xsdNCName"],
  ["NMTOKEN", "xsdNMTOKEN"],
  ["NMTOKENS", "xsdNMTOKENS"],
  ["IDREFS", "xsdNCNames"],
  ["ENTITIES", "xsdNCNames"],
]);

// The effective whiteSpace facet of a simple type: the nearest whiteSpace
// declaration up the restriction chain, else the builtin default (collapse
// for everything but string/anySimpleType, replace for normalizedString).
const effectiveWhiteSpace = (
  typeName: QName,
  ir: XsdIr,
  seen?: Set<string>,
): "collapse" | "replace" | undefined => {
  const parts = trySplitClark(typeName);
  if (parts?.ns === XSD_NS) {
    // anyType/anySimpleType have no whiteSpace facet; string preserves.
    if (parts.local === "string" || parts.local === "anySimpleType" || parts.local === "anyType") {
      return undefined;
    }
    return parts.local === "normalizedString" ? "replace" : "collapse";
  }
  const next = nextSeen(seen, typeName);
  if (!next) {
    return undefined;
  }
  const simple = ir.simpleTypes[typeName];
  if (simple === undefined) {
    return undefined;
  }
  if (simple.kind === "list") {
    return "collapse";
  }
  if (simple.kind === "union") {
    return undefined;
  }
  const declared = simple.facets?.find((f) => f.kind === "whiteSpace")?.value;
  if (declared === "collapse" || declared === "replace") {
    return declared;
  }
  return effectiveWhiteSpace(simple.baseType, ir, next);
};

// XSD whiteSpace is exactly #x9/#xA/#xD/#x20 — JS \s and String.trim also
// strip Unicode spaces (NBSP, …) that are ordinary characters to XML.
const XML_WS_SPLIT = /[\t\n\r ]+/;
const trimXmlWhitespace = (raw: string): string => raw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
const collapseXmlWhitespace = (raw: string): string =>
  raw.replace(/[\t\n\r ]+/g, " ").replace(/^ | $/g, "");
const XSD_WS_COLLAPSE = 'v.replace(/[\\t\\n\\r ]+/g, " ").replace(/^ | $/g, "")';
const XSD_WS_REPLACE = 'v.replace(/[\\t\\n\\r]/g, " ")';

// String-derived builtins with a fixed whiteSpace=collapse facet (XSD 1.0
// §4.3): language and the Name/NCName/NMTOKEN family (incl. the list-ish
// NMTOKENS/IDREFS/ENTITIES, which the codegen models as plain strings).
const XSD_COLLAPSE_STRING_BUILTINS: ReadonlySet<string> = new Set([
  "language",
  "Name",
  "NCName",
  "ID",
  "IDREF",
  "ENTITY",
  "NMTOKEN",
  "NMTOKENS",
  "IDREFS",
  "ENTITIES",
]);

// String-derived builtins XSD orders by codepoint. The list-valued builtins
// (NMTOKENS/IDREFS/ENTITIES) and the non-string primitives (anyURI, QName,
// hexBinary, …) have no order relation in XSD 1.0.
const XSD_ORDERED_STRING_BUILTINS: ReadonlySet<string> = new Set([
  "string",
  "normalizedString",
  "token",
  "language",
  "Name",
  "NCName",
  "ID",
  "IDREF",
  "ENTITY",
  "NMTOKEN",
]);

// Value-space processing of a fixed/default/enum lexical: the whiteSpace facet
// applies to the literal itself, so the emitted JS literal is the processed
// value (NMTOKENS fixed="&#x9; X" means the value "X").
const wsProcessLiteral = (raw: string, whiteSpace: "collapse" | "replace" | undefined): string =>
  whiteSpace === "collapse"
    ? collapseXmlWhitespace(raw)
    : whiteSpace === "replace"
      ? raw.replace(/[\t\n\r]/g, " ")
      : raw;

// Primitive builtins that map to a constant zod expression; anything absent
// falls back to z.string().
const XSD_PRIMITIVE_EMITTERS: ReadonlyMap<string, string> = new Map([
  // Open content: the runtime walks/serializes it generically (open shape);
  // zod stays permissive for this lax tier.
  ["anyType", "z.unknown()"],
  ["string", "z.string()"],
  // xs:token/xs:normalizedString have fixed whiteSpace facets (collapse /
  // replace) — they apply to every value, so the preprocess rides the type.
  ["token", `z.preprocess((v) => typeof v === "string" ? ${XSD_WS_COLLAPSE} : v, z.string())`],
  [
    "normalizedString",
    `z.preprocess((v) => typeof v === "string" ? ${XSD_WS_REPLACE} : v, z.string())`,
  ],
  ["boolean", "z.boolean()"],
  ["decimal", "z.number()"],
  // xs:float/xs:double include INF/-INF/NaN in their value space; zod's
  // z.number() rejects non-finite numbers at the base-type level.
  ["float", "z.union([z.number(), z.literal(Infinity), z.literal(-Infinity), z.nan()])"],
  ["double", "z.union([z.number(), z.literal(Infinity), z.literal(-Infinity), z.nan()])"],
]);

// Value-space bounds for the bounded integer builtins that fit a JS number.
const XSD_INTEGER_BOUNDS: ReadonlyMap<string, { min?: number; max?: number }> = new Map([
  ["byte", { min: -128, max: 127 }],
  ["short", { min: -32768, max: 32767 }],
  ["int", { min: -2147483648, max: 2147483647 }],
  ["unsignedByte", { min: 0, max: 255 }],
  ["unsignedShort", { min: 0, max: 65535 }],
  ["unsignedInt", { min: 0, max: 4294967295 }],
]);

// Bounds for the bigint-mapped builtins, as bigint literal source. The
// long/unsignedLong 64-bit bounds exceed MAX_SAFE_INTEGER, so they can only be
// expressed soundly as bigint literals.
const XSD_BIGINT_BOUNDS: ReadonlyMap<string, { min?: string; max?: string }> = new Map([
  ["long", { min: "-9223372036854775808n", max: "9223372036854775807n" }],
  ["unsignedLong", { min: "0n", max: "18446744073709551615n" }],
  ["nonNegativeInteger", { min: "0n" }],
  ["nonPositiveInteger", { max: "0n" }],
  ["negativeInteger", { max: "-1n" }],
  ["positiveInteger", { min: "1n" }],
]);

// Number-mode bounds for the same builtins: only bounds inside
// ±MAX_SAFE_INTEGER are emitted — beyond it a double cannot represent the
// boundary exactly (precision there is lost in number mode anyway), so the
// long/unsignedLong outer bounds are dropped rather than rounded.
const XSD_INTEGER_NUMBER_BOUNDS: ReadonlyMap<string, { min?: number; max?: number }> = new Map([
  ["unsignedLong", { min: 0 }],
  ["nonNegativeInteger", { min: 0 }],
  ["nonPositiveInteger", { max: 0 }],
  ["negativeInteger", { max: -1 }],
  ["positiveInteger", { min: 1 }],
]);

// Where the xs:integer family lands: JS numbers (JSON-safe, exact below
// 2^53) by default, bigint on opt-in (exact at any magnitude).
type IntegersMode = "number" | "bigint";

// Where xs:decimal lands: JS numbers (float64, lossy beyond ~16 significant
// digits) by default, exact canonical lexical strings on opt-in.
type DecimalMode = "number" | "string";

type PrimitiveKind = "number" | "bigint" | "boolean" | "string" | "decimalString";

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const nextSeen = (seen: Set<string> | undefined, name: string): Set<string> | undefined => {
  const s = seen ?? new Set<string>();
  if (s.has(name)) {
    return undefined;
  }
  s.add(name);
  return s;
};

// Resolve a (possibly user-defined) simple type to its builtin base kind, so
// fixed/default values are coerced to the JS type the runtime produces.
const resolvePrimitiveKind = (
  typeName: QName,
  ir: XsdIr,
  integers: IntegersMode,
  decimal: DecimalMode,
  seen?: Set<string>,
): PrimitiveKind => {
  const parts = trySplitClark(typeName);
  if (!parts) {
    return "string";
  }
  if (parts.ns === XSD_NS) {
    if (XSD_BIGINT_TYPE_NAMES.has(parts.local)) {
      return integers;
    }
    if (parts.local === "decimal") {
      return decimal === "string" ? "decimalString" : "number";
    }
    if (NUMBER_PRIMITIVES.has(parts.local)) {
      return "number";
    }
    return parts.local === "boolean" ? "boolean" : "string";
  }
  const next = nextSeen(seen, typeName);
  if (!next) {
    return "string";
  }
  const simple = ir.simpleTypes[typeName];
  if (!simple) {
    return "string";
  }
  const base =
    simple.kind === "restriction"
      ? simple.baseType
      : simple.kind === "list"
        ? simple.itemType
        : simple.memberTypes[0];
  return base ? resolvePrimitiveKind(base, ir, integers, decimal, next) : "string";
};

// The XSD builtin local name a (possibly user-defined) simple type derives
// from, e.g. 'NOTATION' or 'date'; undefined for lists/unions/unresolvable.
const resolveBuiltinLocal = (
  typeName: QName,
  ir: XsdIr,
  seen?: Set<string>,
): string | undefined => {
  const parts = trySplitClark(typeName);
  if (!parts) {
    return undefined;
  }
  if (parts.ns === XSD_NS) {
    return parts.local;
  }
  const next = nextSeen(seen, typeName);
  if (!next) {
    return undefined;
  }
  const simple = ir.simpleTypes[typeName];
  return simple?.kind === "restriction"
    ? resolveBuiltinLocal(simple.baseType, ir, next)
    : undefined;
};

// Resolve a (possibly user-defined) simple type to its xs:list item type, so a
// list-typed fixed/default lexical is emitted as an array literal — one typed
// item per whitespace-separated token.
const resolveListItemType = (typeName: QName, ir: XsdIr, seen?: Set<string>): QName | undefined => {
  const next = nextSeen(seen, typeName);
  if (!next) {
    return undefined;
  }
  const simple = ir.simpleTypes[typeName];
  if (simple?.kind === "list") {
    return simple.itemType;
  }
  return simple?.kind === "restriction"
    ? resolveListItemType(simple.baseType, ir, next)
    : undefined;
};

// Resolve a (possibly user-defined) simple type to whether it is a union. A
// union-typed fixed value cannot ride a z.literal: the member type accepting
// the declared lexical decides the value (branch agreement), which only the
// runtime's coercion knows — the runtime enforces the constraint from the
// meta instead (see fixedValueSatisfied).
const resolvesToUnion = (typeName: QName, ir: XsdIr, seen?: Set<string>): boolean => {
  const next = nextSeen(seen, typeName);
  if (!next) {
    return false;
  }
  const simple = ir.simpleTypes[typeName];
  if (simple === undefined) {
    return false;
  }
  if (simple.kind === "union") {
    return true;
  }
  return simple.kind === "restriction" ? resolvesToUnion(simple.baseType, ir, next) : false;
};

// Structured-mode values are objects on the output side, but the wire form
// (and hand-built input) is the lexical string. The schema accepts both: a
// custom branch admits structured objects, re-checking them against the
// lexical grammar the serializer writes; the string branch keeps lexical
// validation and the transform. serializeXml validates its input through the
// schema, so parseXml's output must re-validate — and whatever serializeXml
// emits must re-parse.
const XSD_STRUCTURED_REQUIRED_FIELDS: ReadonlyMap<string, string[]> = new Map([
  ["date", ["year", "month", "day"]],
  ["dateTime", ["year", "month", "day", "hour", "minute", "second"]],
  ["time", ["hour", "minute", "second"]],
  ["gYear", ["year"]],
  ["gYearMonth", ["year", "month"]],
  ["gMonth", ["month"]],
  ["gMonthDay", ["month", "day"]],
  ["gDay", ["day"]],
  ["duration", ["sign"]],
]);

interface StructuredDatatypeInfo {
  parseFn: string;
  writeFn: string;
  tsType: string;
  name: XsdDatatypeName;
}

interface DatatypeEmitCtx {
  usedTypes: Set<string>;
}

const structuredValueGuard = (
  structInfo: StructuredDatatypeInfo,
  datatypeCtx: DatatypeEmitCtx | undefined,
  validator: string,
): string => {
  const fields = XSD_STRUCTURED_REQUIRED_FIELDS.get(structInfo.name) ?? [];
  const check = [
    `typeof v === "object"`,
    `v !== null`,
    ...fields.map((f) => `"${f}" in v && typeof v.${f} === "number"`),
    ...(fields.includes("year") ? ["Number.isSafeInteger(v.year)"] : []),
  ].join(" && ");
  if (datatypeCtx !== undefined) {
    datatypeCtx.usedTypes.add(structInfo.tsType);
  }
  const shape =
    datatypeCtx === undefined
      ? `z.custom((v) => ${check})`
      : `z.custom<${structInfo.tsType}>((v) => ${check})`;
  // The shape check only admits an object with numeric fields; the lexical
  // grammar is then re-applied to exactly what the serializer emits (writeFn),
  // so a hand-built structured value can never produce XML that parseXml
  // rejects on the way back in.
  return `${shape}.refine((v) => ${validator}(${structInfo.writeFn}(v)), { message: 'invalid xs:${structInfo.name} lexical' })`;
};

// Codegen context for primitive emission: the schema sets consulted while
// emitting plus the per-run output-shape options. One value travels to every
// call site instead of a positional clump that grows with each new option.
interface PrimitiveEmitCtx {
  definedTypes: Set<string>;
  constName: ReadonlyMap<QName, string>;
  usedHelpers: Set<string>;
  structured: boolean;
  integers: IntegersMode;
  decimal: DecimalMode;
  datatypeCtx: DatatypeEmitCtx | undefined;
  /** Identity comparison needs value-space descriptors for every simple type. */
  identityMode: boolean;
  /** Emit self-contained schemas: no registry or xsd-to-zod imports. */
  standalone: boolean;
}

// Most simple-type descriptors exist for identity comparison, so only emit
// them when that pass can run — except numeric lexicals (whose grammar must be
// enforced on every parse) and QName values (whose prefixes must be captured).
const needsSimpleMeta = (descriptor: XmlSimpleTypeMeta, identityMode: boolean): boolean =>
  identityMode ||
  descriptor.primitive === "decimal" ||
  descriptor.primitive === "float" ||
  descriptor.primitive === "double" ||
  descriptor.primitive === "QName" ||
  descriptor.primitive === "NOTATION" ||
  (descriptor.primitive === "list" &&
    descriptor.item !== undefined &&
    needsSimpleMeta(descriptor.item, false)) ||
  (descriptor.primitive === "union" &&
    (descriptor.members ?? []).some((member) => needsSimpleMeta(member, false)));

const simpleTypeMeta = (
  typeName: QName,
  ir?: XsdIr,
  seen = new Set<string>(),
): XmlSimpleTypeMeta | undefined => {
  if (seen.has(typeName)) {
    return undefined;
  }
  const next = new Set(seen).add(typeName);
  const simple = ir?.simpleTypes[typeName];
  if (simple?.kind === "restriction") {
    return simpleTypeMeta(simple.baseType, ir, next);
  }
  if (simple?.kind === "list") {
    return {
      primitive: "list",
      item: simpleTypeMeta(simple.itemType, ir, next) ?? { primitive: "unknown" },
    };
  }
  if (simple?.kind === "union") {
    return {
      primitive: "union",
      members: simple.memberTypes.map(
        (member) => simpleTypeMeta(member, ir, next) ?? { primitive: "unknown" },
      ),
    };
  }
  const parts = trySplitClark(typeName);
  if (parts?.ns !== XSD_NS || parts.local === "anyType") {
    return undefined;
  }
  const local = parts.local;
  if (XSD_INTEGER_TYPE_NAMES.has(local)) {
    return { primitive: "decimal", lexical: "integer" };
  }
  if (local === "IDREFS" || local === "NMTOKENS" || local === "ENTITIES") {
    return { primitive: "list", item: { primitive: "string" }, lexical: local };
  }
  const primitive = [
    "decimal",
    "float",
    "double",
    "boolean",
    "QName",
    "NOTATION",
    "anyURI",
    "hexBinary",
    "base64Binary",
    ...XSD_STRUCTURED_TYPES.keys(),
  ].includes(local)
    ? local
    : "string";
  return { primitive, lexical: local };
};

const primitiveToZod = (typeName: QName, ctx: PrimitiveEmitCtx): string => {
  const expr = primitiveToZodRaw(typeName, ctx);
  if (ctx.standalone) {
    return expr;
  }
  const descriptor = simpleTypeMeta(typeName);
  if (descriptor === undefined || !needsSimpleMeta(descriptor, ctx.identityMode)) {
    return expr;
  }
  const lexical = descriptor.lexical;
  const lexicalType =
    lexical === "integer" || lexical === "decimal" || lexical === "float" || lexical === "double"
      ? `, lexicalType: ${JSON.stringify(lexical)}`
      : "";
  return `${expr}.register(xmlRegistry, { simpleType: ${JSON.stringify(descriptor)}${lexicalType} })`;
};

const primitiveToZodRaw = (typeName: QName, ctx: PrimitiveEmitCtx): string => {
  const { definedTypes, constName, usedHelpers, structured, integers, decimal, datatypeCtx } = ctx;
  const parts = trySplitClark(typeName);
  if (!parts) {
    return "z.unknown()";
  }
  if (parts.ns !== XSD_NS) {
    // Unresolvable references (e.g. type="string" in a schema whose default
    // namespace is the targetNamespace) must not emit a dangling reference.
    const ref = constName.get(typeName);
    return definedTypes.has(typeName) && ref !== undefined ? ref : "z.unknown()";
  }

  if (XSD_SAFE_INTEGER_TYPE_NAMES.has(parts.local)) {
    const bounds = XSD_INTEGER_BOUNDS.get(parts.local);
    let expr = "z.number().int()";
    if (bounds?.min !== undefined) {
      expr += `.min(${bounds.min})`;
    }
    if (bounds?.max !== undefined) {
      expr += `.max(${bounds.max})`;
    }
    return expr;
  }

  if (XSD_BIGINT_TYPE_NAMES.has(parts.local)) {
    if (integers === "number") {
      const bounds = XSD_INTEGER_NUMBER_BOUNDS.get(parts.local);
      let expr = "z.number().int()";
      if (bounds?.min !== undefined) {
        expr += `.min(${bounds.min})`;
      }
      if (bounds?.max !== undefined) {
        expr += `.max(${bounds.max})`;
      }
      return expr;
    }
    const bounds = XSD_BIGINT_BOUNDS.get(parts.local);
    let expr = "z.bigint()";
    if (bounds?.min !== undefined) {
      expr += `.min(${bounds.min})`;
    }
    if (bounds?.max !== undefined) {
      expr += `.max(${bounds.max})`;
    }
    return expr;
  }

  if (parts.local === "decimal" && decimal === "string") {
    usedHelpers.add("xsdDecimalLexical");
    // Canonicalized by the runtime on parse; the trim makes the schema's own
    // validation accept surrounding XML whitespace (whiteSpace=collapse).
    return `z.string().refine(xsdDecimalLexical, { message: 'invalid xs:decimal lexical' })`;
  }

  const validator = XSD_LEXICAL_VALIDATORS.get(parts.local);
  if (validator) {
    usedHelpers.add(validator);
    let base = `z.string().refine(${validator}, { message: 'invalid xs:${parts.local} lexical' })`;
    // The string-derived builtins fix whiteSpace=collapse (XSD 1.0) — it
    // applies to every value, so the preprocess rides the type. The date/time
    // family keeps its original lexicals (documented behavior).
    if (XSD_COLLAPSE_STRING_BUILTINS.has(parts.local)) {
      base = `z.preprocess((v) => typeof v === "string" ? ${XSD_WS_COLLAPSE} : v, ${base})`;
    }
    // Structured mode: the lexical check stays, the parsed value becomes a
    // plain object (xsdDateTime.ts) via a transform after the refine.
    const structuredInfo = structured ? structuredType(parts.local) : undefined;
    if (structuredInfo) {
      usedHelpers.add(structuredInfo.parseFn);
      usedHelpers.add(structuredInfo.writeFn);
      return `z.union([${structuredValueGuard(structuredInfo, datatypeCtx, validator)}, ${base}.transform(${structuredInfo.parseFn})])`;
    }
    return base;
  }

  return XSD_PRIMITIVE_EMITTERS.get(parts.local) ?? "z.string()";
};

const isStringType = (zodExpr: string): boolean => zodExpr.startsWith("z.string()");
const isNumberType = (zodExpr: string): boolean => zodExpr.startsWith("z.number()");
const isBigIntType = (zodExpr: string): boolean => zodExpr.startsWith("z.bigint()");

// fixed/default values arrive as XSD lexicals; emit them coerced to the JS type
// the runtime produces for the field's (resolved) primitive kind.
const typedLiteral = (kind: PrimitiveKind, raw: string): string => {
  if (kind === "decimalString") {
    try {
      return JSON.stringify(canonicalDecimalLexical(raw));
    } catch {
      return JSON.stringify(raw);
    }
  }
  if (kind === "number") {
    const trimmed = trimXmlWhitespace(raw);
    // xs:float/xs:double special lexicals: Number() maps all three to NaN.
    if (trimmed === "INF") {
      return "Infinity";
    }
    if (trimmed === "-INF") {
      return "-Infinity";
    }
    if (trimmed === "NaN") {
      return "NaN";
    }
    return String(Number(trimmed));
  }
  if (kind === "bigint") {
    const trimmed = trimXmlWhitespace(raw);
    // Enumeration on a list-of-integers type: the facet value is a list
    // lexical, so emit an array literal (one bigint per item).
    if (XML_WS_SPLIT.test(trimmed)) {
      return `[${trimmed
        .split(XML_WS_SPLIT)
        .map((tok) => `${BigInt(tok)}n`)
        .join(", ")}]`;
    }
    // BigInt() normalizes the lexical ('+5', '007') and rejects non-integers.
    return `${BigInt(trimmed)}n`;
  }
  if (kind === "boolean") {
    const trimmed = trimXmlWhitespace(raw);
    return trimmed === "true" || trimmed === "1" ? "true" : "false";
  }
  return JSON.stringify(raw);
};

// Whitespace-separated tokens of a list lexical; a trimmed empty lexical is an
// empty list.
const listTokens = (raw: string): string[] => {
  const trimmed = trimXmlWhitespace(raw);
  return trimmed === "" ? [] : trimmed.split(XML_WS_SPLIT);
};

// Typed array literal for a list-typed fixed lexical: one typed item per
// whitespace-separated token. The runtime substitutes it from the field meta —
// the schema constrains with a refine, not a z.literal.
const listLiteral = (
  typeName: QName,
  ir: XsdIr,
  raw: string,
  integers: IntegersMode,
  decimal: DecimalMode,
): string => {
  const listItemType = resolveListItemType(typeName, ir);
  if (listItemType === undefined) {
    return typedLiteral(resolvePrimitiveKind(typeName, ir, integers, decimal), raw);
  }
  const itemKind = resolvePrimitiveKind(listItemType, ir, integers, decimal);
  return `[${listTokens(raw)
    .map((token) => typedLiteral(itemKind, token))
    .join(", ")}]`;
};

const toFieldKey = (field: IrField): string => {
  if (field.fieldKey !== undefined) {
    return field.fieldKey;
  }
  if (field.kind === "text") {
    return "_text";
  }
  const local = clarkToLocal(field.qname);
  return field.kind === "attribute" ? `@${local}` : local;
};

type FieldKeyFallback = {
  typeName: QName;
  field: IrField;
  wanted: string;
  kept: string;
};

// Attribute keys lose the structural "@" prefix. An attribute whose bare key
// would shadow a sibling field keeps its prefixed key — the element wins the
// bare name — and the fallback is reported as a warning plus a comment at the
// emitted artifact.
const ergonomicAttributeKeys = (ir: XsdIr): { ir: XsdIr; fallbacks: FieldKeyFallback[] } => {
  const fallbacks: FieldKeyFallback[] = [];
  let changed = false;
  const complexTypes: Record<string, ComplexTypeDef> = {};
  for (const [name, type] of Object.entries(ir.complexTypes)) {
    // Keys an attribute's stripped name must not shadow. The synthetic
    // synthetic choice key is allocated later and avoids these too; xsiType is
    // the runtime's polymorphic discriminant, spread onto variant schemas.
    const reserved = new Set<string>(["xsiType", "__proto__"]);
    for (const field of type.fields) {
      if (field.kind !== "attribute") {
        reserved.add(toFieldKey(field));
      }
    }
    const fields = type.fields.map((field) => {
      if (field.kind !== "attribute") {
        return field;
      }
      const kept = toFieldKey(field);
      const wanted = kept.startsWith("@") ? kept.slice(1) : kept;
      if (reserved.has(wanted)) {
        fallbacks.push({ typeName: type.name, field, wanted, kept });
        return field;
      }
      reserved.add(wanted);
      if (wanted === kept) {
        return field;
      }
      changed = true;
      return { ...field, fieldKey: wanted };
    });
    const typeChanged = fields.some((field, index) => field !== type.fields[index]);
    complexTypes[name] = typeChanged ? { ...type, fields } : type;
  }
  return { ir: changed ? { ...ir, complexTypes } : ir, fallbacks };
};

// xs:annotation/xs:documentation surfaces as zod .describe() — IDE tooltips and
// downstream form generators pick it up from the schema.
const withDescription = (expr: string, description: string | undefined): string =>
  description === undefined ? expr : `${expr}.describe(${JSON.stringify(description)})`;

// ---------------------------------------------------------------------------
// Collapsed output shape (1.0 default)
// ---------------------------------------------------------------------------

const ANY_TYPE_QNAME: QName = `{${XSD_NS}}anyType`;
const ANY_SIMPLE_TYPE_QNAME: QName = `{${XSD_NS}}anySimpleType`;

/** Types deriving from `typeName` by complex-content extension/restriction. */
const hasDerivedTypes = (typeName: QName, ir: XsdIr): boolean =>
  Object.values(ir.complexTypes).some(
    (type) => type.baseType === typeName || type.restrictionBase === typeName,
  );

/**
 * The single attribute a value-wrapper complex type exposes, when the type has
 * no other content. Collapsing such a slot to a scalar needs the attribute to
 * be required, occurrence-free, and simple-typed — anything else keeps the
 * object shape.
 */
const wrapperFieldOf = (typeName: QName, ir: XsdIr): IrField | undefined => {
  const type = ir.complexTypes[typeName];
  if (type === undefined) {
    return undefined;
  }
  if (type.abstract === true || type.baseType !== undefined || type.restrictionBase !== undefined) {
    return undefined;
  }
  if ((type.wildcards?.length ?? 0) > 0) {
    return undefined;
  }
  if (type.choiceGroups !== undefined || type.choiceGroupGuards !== undefined) {
    return undefined;
  }
  if (hasDerivedTypes(typeName, ir)) {
    return undefined;
  }
  if (type.fields.length !== 1) {
    return undefined;
  }
  const field = type.fields[0];
  if (field === undefined || field.kind !== "attribute") {
    return undefined;
  }
  if (field.minOccurs !== 1 || field.maxOccurs !== 1) {
    return undefined;
  }
  if (field.nillable === true) {
    return undefined;
  }
  if (
    field.defaultValue !== undefined ||
    field.fixedValue !== undefined ||
    field.positionalFixeds !== undefined
  ) {
    return undefined;
  }
  if ((field.identityConstraints?.length ?? 0) > 0) {
    return undefined;
  }
  if (ir.complexTypes[field.typeName] !== undefined) {
    return undefined;
  }
  // A list value is itself an array, so it would be indistinguishable from a
  // repeated occurrence in the runtime's field analysis.
  if (resolveListItemType(field.typeName, ir) !== undefined) {
    return undefined;
  }
  return field;
};

/** The wrapper a field's *slot* collapses to, if the slot's own constraints allow it. */
const wrapperTargetFor = (field: IrField, ir: XsdIr): IrField | undefined => {
  if (field.kind !== "element" || field.nillable === true) {
    return undefined;
  }
  if (field.fixedValue !== undefined || field.defaultValue !== undefined) {
    return undefined;
  }
  if ((field.identityConstraints?.length ?? 0) > 0) {
    return undefined;
  }
  return wrapperFieldOf(field.typeName, ir);
};

type ChoiceArrayGroup = { group: string; branches: { tag: string; field: IrField }[] };

/**
 * Repeated choices that can become one tagged array: flat (one element field
 * per branch), occurrence-free branches, no wildcards, no nested choices, and
 * no qname collisions. Everything else keeps the parallel optional arrays.
 */
const ergonomicChoiceGroups = (type: ComplexTypeDef, ir: XsdIr): ChoiceArrayGroup[] => {
  const guards = type.choiceGroupGuards ?? {};
  const nestedGroups = new Set<string>([
    ...Object.keys(guards),
    ...Object.values(guards).map((guard) => guard.group),
  ]);
  const groupIds = new Set<string>([
    ...(type.choiceGroups === undefined ? [] : Object.keys(type.choiceGroups)),
    ...nestedGroups,
  ]);
  const substitutionHeads = new Set(
    Object.values(ir.elements)
      .map((element) => element.substitutionGroup)
      .filter((qname): qname is QName => qname !== undefined),
  );
  const result: ChoiceArrayGroup[] = [];
  for (const group of groupIds) {
    const card = type.choiceGroups?.[group];
    if (card === undefined || (card.maxOccurs !== "unbounded" && card.maxOccurs <= 1)) {
      continue;
    }
    if (nestedGroups.has(group)) {
      continue;
    }
    if ((type.wildcards ?? []).some((wildcard) => wildcard.choiceGroup === group)) {
      continue;
    }
    const branchMap = choiceBranchMap(type, group);
    if (branchMap.size < 2) {
      continue;
    }
    const branches: { tag: string; field: IrField }[] = [];
    const branchQNames = new Set<QName>();
    const branchTags = new Set<string>();
    let eligible = true;
    for (const [, fields] of branchMap) {
      const field = fields[0];
      if (fields.length !== 1 || field === undefined || field.kind !== "element") {
        eligible = false;
        break;
      }
      // The group's cardinality multiplies onto its branch fields, so a
      // repeated group gives every branch maxOccurs > 1 and an optional group
      // gives them minOccurs 0. Each array item is one occurrence, so only a
      // genuinely repeated branch (minOccurs > 1 of its own) is inexpressible.
      if (field.minOccurs > 1) {
        eligible = false;
        break;
      }
      if (field.nillable === true || (field.optionalUnits?.length ?? 0) > 0) {
        eligible = false;
        break;
      }
      if (
        field.defaultValue !== undefined ||
        field.fixedValue !== undefined ||
        field.positionalFixeds !== undefined
      ) {
        eligible = false;
        break;
      }
      if ((field.identityConstraints?.length ?? 0) > 0) {
        eligible = false;
        break;
      }
      if (
        field.typeName === ANY_TYPE_QNAME ||
        field.typeName === ANY_SIMPLE_TYPE_QNAME ||
        // Only a complex declared type can gain derived variants worth
        // vetoing. A simple branch stays local even when some unrelated
        // complex type derives from its builtin type (simpleContent xsi:type
        // is preserved by the runtime regardless of the collapsed shape).
        (ir.complexTypes[field.typeName] !== undefined && hasDerivedTypes(field.typeName, ir)) ||
        substitutionHeads.has(field.qname) ||
        wrapperTargetFor(field, ir) !== undefined
      ) {
        eligible = false;
        break;
      }
      if (branchQNames.has(field.qname)) {
        eligible = false;
        break;
      }
      // The tag is the branch element's own result key, not the internal
      // group branch id.
      const tag = toFieldKey(field);
      if (branchTags.has(tag)) {
        eligible = false;
        break;
      }
      branchQNames.add(field.qname);
      branchTags.add(tag);
      branches.push({ tag, field });
    }
    if (!eligible) {
      continue;
    }
    // A branch qname shared with a field outside the group would be ambiguous
    // in the flat array.
    const outsideQNames = new Set(
      type.fields
        .filter((field) => field.kind === "element" && field.choiceGroup !== group)
        .map((field) => field.qname),
    );
    if ([...branchQNames].some((qname) => outsideQNames.has(qname))) {
      continue;
    }
    result.push({ group, branches });
  }
  return result;
};

type FacetUsage = { totalDigits: boolean; fractionDigits: boolean };

// The structure a restriction ultimately derives from (list/union → lexical meta).
const resolveBaseStructure = (
  typeName: QName,
  ir: XsdIr,
  seen?: Set<string>,
): "list" | "union" | undefined => {
  const next = nextSeen(seen, typeName);
  if (!next) {
    return undefined;
  }
  const simple = ir.simpleTypes[typeName];
  return simple === undefined
    ? undefined
    : simple.kind === "restriction"
      ? resolveBaseStructure(simple.baseType, ir, next)
      : simple.kind;
};

// Pattern facets of one derivation step are alternatives (XSD ORs them).
// Combining at the XSD source level (alternation) keeps the anchors and
// translation in xsdPattern intact.
const applyPatternFacets = (
  result: string,
  facetValues: string[],
  usedHelpers: Set<string>,
  ownPatterns: string[],
): string => {
  if (isStringType(result)) {
    usedHelpers.add("xsdPattern");
    return `${result}.regex(xsdPattern(${JSON.stringify(facetValues.join("|"))}))`;
  }
  // Non-string values (structured date/time objects, numeric aliases) cannot
  // check an XSD pattern against their canonical form: the pattern applies to
  // the original lexical, so it rides the metadata and the runtime's
  // xsdPattern translation.
  ownPatterns.push(...facetValues);
  return result;
};

const applyLengthFacet = (
  result: string,
  kind: Facet & { kind: "length" | "minLength" | "maxLength" },
  builtinLocal: string | undefined,
  st: ReturnType<typeof structuredType> | undefined,
  usedHelpers: Set<string>,
): string => {
  const op = kind.kind === "length" ? "===" : kind.kind === "minLength" ? ">=" : "<=";
  if (builtinLocal === "NOTATION" || builtinLocal === "QName") {
    return `${result} /* facet ${kind.kind} skipped: vacuous for xs:${builtinLocal} in XSD 1.0 */`;
  }
  if (builtinLocal === "hexBinary") {
    return `${result}.refine((val) => typeof val === 'string' && val.length % 2 === 0 && val.length / 2 ${op} ${kind.value}, { message: 'octet length constraint violated' })`;
  }
  if (builtinLocal === "base64Binary") {
    return `${result}.refine((val) => typeof val === 'string' && ((s) => Math.floor(s.length / 4) * 3 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0))(val.replace(/[\\t\\n\\r ]/g, '')) ${op} ${kind.value}, { message: 'octet length constraint violated' })`;
  }
  if (builtinLocal === "IDREFS" || builtinLocal === "NMTOKENS" || builtinLocal === "ENTITIES") {
    return `${result}.refine((val) => typeof val === 'string' && val.split(/[\\t\\n\\r ]+/).filter(Boolean).length ${op} ${kind.value}, { message: 'item count constraint violated' })`;
  }
  if (st !== undefined) {
    usedHelpers.add(st.writeFn);
    return `${result}.refine((val) => ${st.writeFn}(val).length ${op} ${kind.value}, { message: 'length constraint violated' })`;
  }
  if (isStringType(result)) {
    return kind.kind === "length"
      ? `${result}.length(${kind.value})`
      : kind.kind === "minLength"
        ? `${result}.min(${kind.value})`
        : `${result}.max(${kind.value})`;
  }
  // Named string aliases (and list types) arrive as schema references, so the
  // direct z.string() helpers above cannot apply. XSD length counts
  // characters (Unicode code points), not UTF-16 code units; lists count
  // items.
  return `${result}.refine((val) => Array.isArray(val) ? val.length ${op} ${kind.value} : typeof val === 'string' ? Array.from(val).length ${op} ${kind.value} : false, { message: 'length constraint violated' })`;
};

// The ordered builtin a type derives from: the date/time family (including
// duration) or a codepoint-ordered string-derived builtin.
const orderDatatypeOf = (builtinLocal: string | undefined): string | undefined => {
  if (builtinLocal === undefined) {
    return undefined;
  }
  if (XSD_STRUCTURED_TYPES.has(builtinLocal)) {
    return builtinLocal;
  }
  return XSD_ORDERED_STRING_BUILTINS.has(builtinLocal) ? "string" : undefined;
};

const applyOrderFacet = (
  result: string,
  facet: Facet & { kind: "minInclusive" | "maxInclusive" | "minExclusive" | "maxExclusive" },
  kind: PrimitiveKind,
  builtinLocal: string | undefined,
  whiteSpace: "collapse" | "replace" | undefined,
  usedHelpers: Set<string>,
): string => {
  if (isNumberType(result)) {
    const bound = String(Number(facet.value));
    const suffix =
      facet.kind === "minInclusive"
        ? `.min(${bound})`
        : facet.kind === "maxInclusive"
          ? `.max(${bound})`
          : facet.kind === "minExclusive"
            ? `.gt(${bound})`
            : `.lt(${bound})`;
    return result + suffix;
  }
  if (isBigIntType(result)) {
    const bound = typedLiteral("bigint", facet.value);
    const suffix =
      facet.kind === "minInclusive"
        ? `.min(${bound})`
        : facet.kind === "maxInclusive"
          ? `.max(${bound})`
          : facet.kind === "minExclusive"
            ? `.gt(${bound})`
            : `.lt(${bound})`;
    return result + suffix;
  }
  if (kind === "number" || kind === "bigint") {
    const op =
      facet.kind === "minInclusive"
        ? ">="
        : facet.kind === "maxInclusive"
          ? "<="
          : facet.kind === "minExclusive"
            ? ">"
            : "<";
    const bound =
      kind === "bigint" ? typedLiteral("bigint", facet.value) : String(Number(facet.value));
    return `${result}.refine((val) => val ${op} ${bound}, { message: 'value out of range' })`;
  }
  const datatype = orderDatatypeOf(builtinLocal);
  if (datatype !== undefined) {
    usedHelpers.add("xsdOrderCompare");
    const op =
      facet.kind === "minInclusive"
        ? ">="
        : facet.kind === "maxInclusive"
          ? "<="
          : facet.kind === "minExclusive"
            ? ">"
            : "<";
    // String facet values are values too: the type's whiteSpace facet applies
    // to them before comparison. Structured datatype boundaries carry their own
    // whitespace handling in the parser.
    const boundary =
      datatype === "string" ? wsProcessLiteral(facet.value, whiteSpace) : facet.value;
    return `${result}.refine((val) => { const cmp = xsdOrderCompare(${JSON.stringify(datatype)}, val, ${JSON.stringify(boundary)}); return !Number.isNaN(cmp) && cmp ${op} 0; }, { message: 'value out of range' })`;
  }
  return `${result} /* facet ${facet.kind} skipped: order facets unsupported on non-numeric types */`;
};

// Enum facet values arrive as XSD lexicals; emit them coerced to the JS type
// the runtime produces for the resolved primitive kind — same rule as
// fixed/default values. Facets the generated schema cannot check
// against the coerced value (pattern on non-string/list/union bases, enums on
// list/union/date-time bases, exact xs:decimal order bounds) are collected
// into `lexical` instead — the runtime enforces those against the original
// XML lexical (see XmlLexicalFacets).
const withFacets = (
  base: string,
  facets: Facet[],
  usage: FacetUsage,
  kind: PrimitiveKind,
  builtinLocal: string | undefined,
  structured: boolean,
  usedHelpers: Set<string>,
  baseStructure: "list" | "union" | undefined,
  lexical: XmlLexicalFacets,
): string => {
  if (!facets.length) {
    return base;
  }

  const enumFacets = facets.filter((f) => f.kind === "enumeration");
  const whiteSpace = facets.find((f) => f.kind === "whiteSpace");
  // Enum literals are values: the effective whiteSpace facet (own declaration,
  // else the builtin default) applies to the declared lexicals. Computed
  // lazily: union/list-based enums route to the runtime meta (enumViaMeta),
  // and coercing their literals to one primitive kind would be wrong (a
  // union's members span kinds — BigInt('x') would throw).
  const enumWhiteSpace =
    whiteSpace?.value === "collapse" || whiteSpace?.value === "replace"
      ? whiteSpace.value
      : builtinLocal === undefined || builtinLocal === "string" || builtinLocal === "anySimpleType"
        ? undefined
        : builtinLocal === "normalizedString"
          ? ("replace" as const)
          : ("collapse" as const);
  let enumLiteralsCache: string[] | undefined;
  const enumLiterals = (): string[] =>
    (enumLiteralsCache ??= enumFacets.map((f) =>
      typedLiteral(kind, wsProcessLiteral(f.value, kind === "string" ? enumWhiteSpace : undefined)),
    ));

  // Structured date/time values are objects, so enum membership compares
  // canonical lexicals (value-space equality) instead of reference identity.
  const st = structured ? structuredType(builtinLocal) : undefined;
  if (st && enumFacets.length > 0) {
    usedHelpers.add("xsdOrderCompare");
  }
  const enumConstraint =
    st === undefined
      ? undefined
      : `.refine((val) => [${enumFacets
          .map((f) => JSON.stringify(f.value))
          .join(
            ", ",
          )}].some((allowed) => xsdOrderCompare(${JSON.stringify(st.name)}, val, allowed) === 0), { message: 'value is not one of the allowed values' })`;

  const enumViaMeta =
    st === undefined &&
    enumFacets.length > 0 &&
    (kind === "decimalString" ||
      (kind === "number" && builtinLocal === "decimal") ||
      baseStructure !== undefined ||
      (builtinLocal !== undefined && XSD_STRUCTURED_TYPES.has(builtinLocal)));
  if (enumViaMeta) {
    lexical.enumerations = enumFacets.map((f) => f.value);
    if (kind === "decimalString" || (kind === "number" && builtinLocal === "decimal")) {
      // Numeric-mode decimals are rounded doubles; comparing the original
      // lexicals is the only exact check.
      lexical.decimal = true;
    } else if (baseStructure === undefined && builtinLocal !== undefined) {
      lexical.datatype = builtinLocal as XsdDatatypeName;
    }
  }

  // Order facets whose boundary a double cannot represent exactly compare
  // the original lexicals in the runtime (facet meta): xs:decimal boundaries
  // can always carry more significant digits than a double holds, and
  // a number-mode integer boundary beyond ±MAX_SAFE_INTEGER would round to
  // the wrong edge.
  const isLexicalOrderFacet = (
    f: Facet,
  ): f is Extract<
    Facet,
    { kind: "minInclusive" | "maxInclusive" | "minExclusive" | "maxExclusive" }
  > => {
    if (
      (kind !== "number" && kind !== "decimalString") ||
      (f.kind !== "minInclusive" &&
        f.kind !== "maxInclusive" &&
        f.kind !== "minExclusive" &&
        f.kind !== "maxExclusive")
    ) {
      return false;
    }
    if (builtinLocal === "decimal") {
      return true;
    }
    if (builtinLocal !== undefined && XSD_INTEGER_TYPE_NAMES.has(builtinLocal)) {
      try {
        const boundary = BigInt(f.value.trim());
        return boundary > MAX_SAFE_BIGINT || boundary < -MAX_SAFE_BIGINT;
      } catch {
        return false;
      }
    }
    return false;
  };
  for (const f of facets.filter(isLexicalOrderFacet)) {
    lexical[f.kind] = f.value;
  }

  const otherFacets = facets.filter(
    (f): f is Exclude<Facet, { kind: "enumeration" | "whiteSpace" }> =>
      f.kind !== "enumeration" && f.kind !== "whiteSpace" && !isLexicalOrderFacet(f),
  );

  // Patterns of this derivation step form one alternative set (XSD ORs
  // patterns within a step); collected here and flushed at the end.
  const ownPatterns: string[] = [];

  let result = base;
  if (enumFacets.length > 0 && !enumViaMeta && otherFacets.length === 0) {
    if (enumConstraint !== undefined) {
      // Structured base (a string→object pipe): keep it and constrain.
      result += enumConstraint;
    } else if (isStringType(base) || (kind === "string" && builtinLocal !== undefined)) {
      result = `${base}.pipe(z.enum([${enumLiterals().join(", ")}]))`;
    } else if (isNumberType(base) || isBigIntType(base) || base === "z.boolean()") {
      result = `z.union([${enumLiterals()
        .map((lit) => `z.literal(${lit})`)
        .join(", ")}])`;
    } else {
      // Base is a reference to another type's schema — keep it and constrain.
      result += `.refine((val) => [${enumLiterals().join(", ")}].includes(val), { message: 'value is not one of the allowed values' })`;
    }
  } else {
    for (const facet of otherFacets) {
      switch (facet.kind) {
        case "length":
        case "minLength":
        case "maxLength":
          result = applyLengthFacet(result, facet, builtinLocal, st, usedHelpers);
          break;
        case "minInclusive":
        case "maxInclusive":
        case "minExclusive":
        case "maxExclusive":
          result = applyOrderFacet(result, facet, kind, builtinLocal, enumWhiteSpace, usedHelpers);
          break;
        case "totalDigits":
          if (kind === "bigint") {
            result += `.refine((val) => String(val < 0n ? -val : val).length <= ${facet.value}, { message: ${JSON.stringify(`expected at most ${facet.value} total digits`)} })`;
          } else if (
            builtinLocal === "decimal" &&
            (kind === "decimalString" || kind === "number")
          ) {
            // Exact lexical digits; the value may be an exact string or a
            // rounded double, so the runtime counts the original lexical.
            lexical.totalDigits = facet.value;
            lexical.decimal = true;
          } else {
            usage.totalDigits = true;
            result += `.refine(xsdTotalDigits(${facet.value}), { message: ${JSON.stringify(`expected at most ${facet.value} total digits`)} })`;
          }
          break;
        case "fractionDigits":
          if (kind === "bigint") {
            result += ` /* facet fractionDigits skipped: vacuous for integer types */`;
          } else if (
            builtinLocal === "decimal" &&
            (kind === "number" || kind === "decimalString")
          ) {
            // The coerced double loses digits beyond its precision, so the
            // count must happen on the original lexical (same reason as the
            // decimal order facets) — enforced by the runtime.
            lexical.fractionDigits = facet.value;
          } else {
            usage.fractionDigits = true;
            result += `.refine(xsdFractionDigits(${facet.value}), { message: ${JSON.stringify(`expected at most ${facet.value} fraction digits`)} })`;
          }
          break;
      }
    }
    const patternValues = otherFacets
      .filter((f) => f.kind === "pattern")
      .map((f) => (f as Facet & { kind: "pattern" }).value);
    if (patternValues.length > 0) {
      result = applyPatternFacets(result, patternValues, usedHelpers, ownPatterns);
    }

    if (enumFacets.length > 0 && !enumViaMeta) {
      result +=
        enumConstraint ??
        `.refine((val) => [${enumLiterals().join(", ")}].includes(val), { message: 'value is not one of the allowed values' })`;
    }
  }

  if (ownPatterns.length > 0) {
    const patterns = lexical.patterns ?? [];
    patterns.push(ownPatterns);
    lexical.patterns = patterns;
  }

  // whiteSpace applies before the other facets per XSD, so it wraps the
  // checked schema in a preprocess. 'preserve' is deliberately a no-op.
  if (whiteSpace?.value === "collapse") {
    lexical.whiteSpace = "collapse";
    // The decimal-string base already trims, and a pipe would hide it from
    // the runtime's decimal detection (canonicalization).
    if (kind !== "decimalString") {
      result = `z.preprocess((v) => typeof v === "string" ? v.replace(/[\\t\\n\\r ]+/g, " ").replace(/^ | $/g, "") : v, ${result})`;
    }
  } else if (whiteSpace?.value === "replace") {
    lexical.whiteSpace = "replace";
    if (kind !== "decimalString") {
      result = `z.preprocess((v) => typeof v === "string" ? v.replace(/[\\t\\n\\r]/g, " ") : v, ${result})`;
    }
  }
  // whiteSpace=collapse is fixed for list types in XSD.
  if (baseStructure === "list" && lexical.whiteSpace === undefined) {
    lexical.whiteSpace = "collapse";
  }
  // Builtin defaults: every builtin but the string-ish ones fixes
  // whiteSpace=collapse (normalizedString: replace) — facet checks see the
  // processed lexical even when the restriction declares no whiteSpace facet.
  if (Object.keys(lexical).length > 0 && lexical.whiteSpace === undefined) {
    if (builtinLocal === "normalizedString") {
      lexical.whiteSpace = "replace";
    } else if (builtinLocal !== undefined && builtinLocal !== "string") {
      lexical.whiteSpace = "collapse";
    }
  }

  return result;
};

// Lexical facets accumulate over the derivation chain: patterns AND across
// steps (each step's set ORs internally), enumerations narrow (the derived
// set is a subset, so it wins), decimal bounds tighten. The immediate base's
// stored entry already carries its whole chain (dependency-order emission).
const mergeLexicalFacets = (
  base: XmlLexicalFacets | undefined,
  own: XmlLexicalFacets,
): XmlLexicalFacets | undefined => {
  if (base === undefined) {
    return Object.keys(own).length > 0 ? own : undefined;
  }
  const merged: XmlLexicalFacets = {};
  const whiteSpace = own.whiteSpace ?? base.whiteSpace;
  if (whiteSpace !== undefined) {
    merged.whiteSpace = whiteSpace;
  }
  const datatype = own.datatype ?? base.datatype;
  if (datatype !== undefined) {
    merged.datatype = datatype;
  }
  if (base.decimal === true || own.decimal === true) {
    merged.decimal = true;
  }
  const patterns = [...(base.patterns ?? []), ...(own.patterns ?? [])];
  if (patterns.length > 0) {
    merged.patterns = patterns;
  }
  const enumerations = own.enumerations ?? base.enumerations;
  if (enumerations !== undefined) {
    merged.enumerations = enumerations;
  }
  const tighter = (
    a: string | undefined,
    b: string | undefined,
    preferLarger: boolean,
  ): string | undefined => {
    if (a === undefined) {
      return b;
    }
    if (b === undefined) {
      return a;
    }
    const cmp = xsdDecimalCompare(a, b);
    if (Number.isNaN(cmp) || cmp === 0) {
      return b;
    }
    return preferLarger === cmp > 0 ? a : b;
  };
  const minInclusive = tighter(base.minInclusive, own.minInclusive, true);
  if (minInclusive !== undefined) {
    merged.minInclusive = minInclusive;
  }
  const minExclusive = tighter(base.minExclusive, own.minExclusive, true);
  if (minExclusive !== undefined) {
    merged.minExclusive = minExclusive;
  }
  const maxInclusive = tighter(base.maxInclusive, own.maxInclusive, false);
  if (maxInclusive !== undefined) {
    merged.maxInclusive = maxInclusive;
  }
  const maxExclusive = tighter(base.maxExclusive, own.maxExclusive, false);
  if (maxExclusive !== undefined) {
    merged.maxExclusive = maxExclusive;
  }
  // fractionDigits only narrows down a derivation chain.
  const fractionDigits =
    base.fractionDigits === undefined
      ? own.fractionDigits
      : own.fractionDigits === undefined
        ? base.fractionDigits
        : Math.min(base.fractionDigits, own.fractionDigits);
  if (fractionDigits !== undefined) {
    merged.fractionDigits = fractionDigits;
  }
  const totalDigits =
    base.totalDigits === undefined
      ? own.totalDigits
      : own.totalDigits === undefined
        ? base.totalDigits
        : Math.min(base.totalDigits, own.totalDigits);
  if (totalDigits !== undefined) {
    merged.totalDigits = totalDigits;
  }
  return merged;
};

// Optional group particles (sequence/all/group-ref with minOccurs=0) are
// optional as a UNIT: an occurrence is all-or-nothing, so a partial match —
// one member of the group present, its required sibling missing — must fail.
// The check reads the parsed object: some alternative of the unit's
// requirement must be satisfied, and every present member must belong to a
// unit that can be satisfied. Members also declared outside every unit
// explain themselves and are exempt. Emitted as a superRefine on the object
// schema; the payload is JS-safe so --js output stays plain JavaScript.
const optionalUnitsCheck = (complexType: ComplexTypeDef, js: boolean): string => {
  const units = Object.entries(complexType.optionalUnits ?? {});
  if (units.length === 0) {
    return "";
  }
  const fields = dedupeEmissionFields(complexType);
  const keyByQname = new Map<QName, string[]>();
  for (const field of fields) {
    const keys = keyByQname.get(field.qname) ?? [];
    const key = toFieldKey(field);
    if (!keys.includes(key)) {
      keys.push(key);
    }
    keyByQname.set(field.qname, keys);
  }
  const exempt = new Set(fields.filter((f) => f.optionalUnits === undefined).map((f) => f.qname));
  const checked = units
    .map(([_id, unit]) => ({
      members: unit.members.filter((m) => !exempt.has(m)).sort(),
      alternatives: unit.alternatives.map((alt) => [...alt].sort()),
    }))
    .filter((unit) => unit.members.length > 0);
  if (checked.length === 0) {
    return "";
  }
  const referenced = [
    ...new Set(checked.flatMap((unit) => [...unit.members, ...unit.alternatives.flat()])),
  ].sort();
  const keysLiteral = JSON.stringify(
    Object.fromEntries(referenced.map((q) => [q, keyByQname.get(q) ?? []])),
  );
  const presentFn = js
    ? `const present = (k) => { const v = val[k]; ` +
      `return v !== undefined && (!Array.isArray(v) || v.length > 0); };`
    : `const present = (k: string): boolean => { ` +
      `const v = (val as { [key: string]: unknown })[k]; ` +
      `return v !== undefined && (!Array.isArray(v) || v.length > 0); };`;
  const seenFn = js
    ? `const seen = (q) => (keys[q] ?? []).some(present);`
    : `const seen = (q: string): boolean => (keys[q] ?? []).some(present);`;
  return (
    `.superRefine((val, ctx) => { ${presentFn} const keys${js ? "" : ": { [key: string]: string[] }"} = ${keysLiteral}; ${seenFn} ` +
    `const units = ${JSON.stringify(checked)}; const covered = new Set(); ` +
    `for (const unit of units) { ` +
    `if (unit.alternatives.some((alt) => alt.every(seen))) { ` +
    `for (const m of unit.members) { covered.add(m); } } } ` +
    `for (const m of new Set(units.flatMap((unit) => unit.members))) { ` +
    `if (covered.has(m) || !seen(m)) { continue; } ` +
    `ctx.addIssue({ code: "custom", message: "content of an optional model group is incomplete: " + ` +
    `JSON.stringify(m) + " cannot appear without the rest of its group" }); } })`
  );
};

// Emit simple types in dependency order — a restriction/list/union can
// reference a user-defined type declared later in the XSD, and the generated
// module evaluates these assignments eagerly.
const sortSimpleTypes = (ir: XsdIr): SimpleTypeDef[] => {
  const types = Object.values(ir.simpleTypes);
  const byName = new Map(types.map((t) => [t.name, t]));
  const dependencies = (t: SimpleTypeDef): SimpleTypeDef[] => {
    const deps =
      t.kind === "restriction" ? [t.baseType] : t.kind === "list" ? [t.itemType] : t.memberTypes;
    return deps
      .map((dep) => byName.get(dep))
      .filter((dep): dep is SimpleTypeDef => dep !== undefined);
  };

  const sorted: SimpleTypeDef[] = [];
  const visited = new Set<string>();
  const visit = (t: SimpleTypeDef): void => {
    if (visited.has(t.name)) {
      return;
    }
    visited.add(t.name);
    for (const dep of dependencies(t)) {
      visit(dep);
    }
    sorted.push(t);
  };
  for (const t of types) {
    visit(t);
  }
  return sorted;
};

const withCardinality = (
  schema: string,
  field: IrField,
  ir: XsdIr,
  forceOptional: boolean,
  structured: boolean,
  usedHelpers: Set<string>,
  integers: IntegersMode,
  decimal: DecimalMode,
  standalone = false,
): string => {
  const kind = resolvePrimitiveKind(field.typeName, ir, integers, decimal);
  if (field.kind === "attribute" && field.maxOccurs === 0) {
    return "z.never().optional()";
  }
  // Fixed/default literals are values: the type's whiteSpace facet applies to
  // the declared lexical before comparison.
  const ws = kind === "string" ? effectiveWhiteSpace(field.typeName, ir) : undefined;
  let result = schema;
  if (field.fixedValue !== undefined) {
    const fixedValue = wsProcessLiteral(field.fixedValue, ws);
    const listItemType = resolveListItemType(field.typeName, ir);
    if (listItemType === undefined) {
      if (resolvesToUnion(field.typeName, ir)) {
        // Union-typed fixed: no z.literal — the member type accepting the
        // declared lexical decides the value (branch agreement), which only
        // the runtime's coercion knows. The runtime enforces the constraint
        // from the fixedLexical meta.
      } else if (kind === "decimalString") {
        // The runtime canonicalizes decimal lexicals after coercion, which the
        // z.literal def would bypass; compare the canonical forms from the
        // fixedLexical meta instead (value-space fixed semantics).
      } else {
        // Structured date/time fixed: z.literal compares objects by reference, so
        // constrain by canonical lexical equality instead. The value itself is in
        // the field meta (the runtime substitutes present-but-empty content).
        const st = structured ? structuredType(resolveBuiltinLocal(field.typeName, ir)) : undefined;
        if (st) {
          usedHelpers.add("xsdOrderCompare");
          result += `.refine((val) => xsdOrderCompare(${JSON.stringify(st.name)}, val, ${JSON.stringify(field.fixedValue)}) === 0, { message: 'value does not match the fixed value' })`;
        } else {
          // z.literal replaces the type expression, so the type's whiteSpace
          // preprocessing must be re-applied around it (NMTOKENS fixed values
          // compare after collapse).
          const literal = `z.literal(${typedLiteral(kind, fixedValue)})`;
          result = `${schema}.pipe(${literal})`;
        }
      }
    } else if (resolvesToUnion(listItemType, ir)) {
      // List-of-union fixed: same branch-agreement problem as union-typed
      // fixed — the runtime enforces from the fixedLexical meta.
    } else {
      // List-typed fixed: the lexical is whitespace-separated items. z.literal
      // cannot deep-compare arrays (zod 4), so constrain the list schema with a
      // refine against the typed array literal.
      const itemSt = structured ? structuredType(resolveBuiltinLocal(listItemType, ir)) : undefined;
      const itemKind = resolvePrimitiveKind(listItemType, ir, integers, decimal);
      const tokens = listTokens(field.fixedValue);
      if (itemSt) {
        usedHelpers.add(itemSt.writeFn);
        const canonical = tokens
          .map((token) => writeXsdDatatype(itemSt.name, parseXsdDatatype(itemSt.name, token)))
          .join(" ");
        result += `.refine((val) => val.map((item) => ${itemSt.writeFn}(item)).join(" ") === ${JSON.stringify(canonical)}, { message: 'value does not match the fixed value' })`;
      } else {
        const items = tokens.map((token) => typedLiteral(itemKind, token));
        // Object.is so NaN items (xs:float/xs:double specials) compare equal.
        result += `.refine((val) => val.length === ${items.length} && val.every((item, i) => Object.is(item, [${items.join(", ")}][i])), { message: 'value does not match the fixed value' })`;
      }
    }
  }
  if (field.fixedValue !== undefined) {
    const descriptor = simpleTypeMeta(field.typeName, ir);
    if (descriptor !== undefined && !standalone) {
      const lexical = descriptor.lexical;
      result = `z.lazy(() => ${result}).register(xmlRegistry, { simpleType: ${JSON.stringify(descriptor)}${lexical === "integer" || lexical === "decimal" || lexical === "float" || lexical === "double" ? `, lexicalType: ${JSON.stringify(lexical)}` : ""} })`;
    }
  }
  if (field.nillable) {
    result += ".nullable()";
  }
  if (field.maxOccurs === "unbounded" || field.maxOccurs > 1) {
    result = `z.array(${result})`;
    // Skip .min() for choice fields (forceOptional): absent choice branches
    // materialise as [] and must not fail cardinality validation.
    if (field.minOccurs > 0 && !forceOptional) {
      result += `.min(${field.minOccurs})`;
    }
    if (field.maxOccurs !== "unbounded") {
      result += `.max(${field.maxOccurs})`;
    }
    // Merged same-qname siblings with per-position fixed constraints: the
    // array carries them (undefined = unconstrained position).
    if (field.positionalFixeds !== undefined) {
      const itemKind = resolvePrimitiveKind(field.typeName, ir, integers, decimal);
      const lits = field.positionalFixeds.map((fx) =>
        fx === undefined ? "undefined" : typedLiteral(itemKind, wsProcessLiteral(fx, ws)),
      );
      result += `.refine((val) => [${lits.join(", ")}].every((fx, i) => fx === undefined || Object.is(val[i], fx)), { message: 'value does not match the fixed value' })`;
    }
  }
  if (field.minOccurs === 0 || forceOptional) {
    result += ".optional()";
  }
  // Attribute defaults apply on absence — zod .default() (after .optional(),
  // which would otherwise make it dead). Element defaults are NOT emitted as
  // .default(): XSD applies them to present-but-empty elements, not absent
  // ones, so the runtime substitutes them via meta.defaultValue.
  if (
    field.kind === "attribute" &&
    field.defaultValue !== undefined &&
    field.fixedValue === undefined
  ) {
    const defaultValue = wsProcessLiteral(field.defaultValue, ws);
    const listItemType = resolveListItemType(field.typeName, ir);
    if (
      resolvesToUnion(field.typeName, ir) ||
      (listItemType !== undefined && resolvesToUnion(listItemType, ir))
    ) {
      usedHelpers.add("coerceXmlValue");
      result += `.default(() => coerceXmlValue(${JSON.stringify(field.defaultValue)}, ${schema}))`;
    } else if (listItemType === undefined) {
      const st = structured ? structuredType(resolveBuiltinLocal(field.typeName, ir)) : undefined;
      result += `.default(${st ? structuredLiteral(st.name, field.defaultValue) : typedLiteral(kind, defaultValue)})`;
    } else {
      const itemSt = structured ? structuredType(resolveBuiltinLocal(listItemType, ir)) : undefined;
      const itemKind = resolvePrimitiveKind(listItemType, ir, integers, decimal);
      // A trimmed empty default is an empty list; splitting it would yield a
      // single empty token.
      const trimmed = trimXmlWhitespace(field.defaultValue);
      const items = (trimmed === "" ? [] : trimmed.split(XML_WS_SPLIT)).map((token) =>
        itemSt ? structuredLiteral(itemSt.name, token) : typedLiteral(itemKind, token),
      );
      result += `.default([${items.join(", ")}])`;
    }
  }
  return result;
};

// Choice groups: multi-branch groups get optional fields + refine.
const choiceBranchMap = (type: ComplexTypeDef, group: string): Map<string, IrField[]> => {
  const byBranch = new Map<string, IrField[]>();
  for (const field of type.fields) {
    if (field.choiceGroup !== group || field.kind !== "element") {
      continue;
    }
    const key = field.choiceBranch ?? toFieldKey(field);
    const branch = byBranch.get(key) ?? [];
    branch.push(field);
    byBranch.set(key, branch);
  }
  for (const guard of Object.values(type.choiceGroupGuards ?? {})) {
    if (guard.group === group && !byBranch.has(guard.branch)) {
      byBranch.set(guard.branch, []);
    }
  }
  return byBranch;
};

const choiceChildren = (type: ComplexTypeDef, group: string, branch: string): string[] =>
  Object.entries(type.choiceGroupGuards ?? {})
    .filter(([, guard]) => guard.group === group && guard.branch === branch)
    .map(([id]) => id);

// Every element field of a group including nested descendant groups (guard ids
// grow along the nesting chain, so the recursion bottoms out).
const choiceSubtreeFields = (type: ComplexTypeDef, group: string): IrField[] => [
  ...type.fields.filter((field) => field.choiceGroup === group && field.kind === "element"),
  ...Object.entries(type.choiceGroupGuards ?? {})
    .filter(([, guard]) => guard.group === group)
    .flatMap(([id]) => choiceSubtreeFields(type, id)),
];

const choiceBranchSubtreeFields = (
  type: ComplexTypeDef,
  group: string,
  branch: string,
): IrField[] => [
  ...type.fields.filter(
    (field) =>
      field.choiceGroup === group &&
      field.kind === "element" &&
      (field.choiceBranch ?? toFieldKey(field)) === branch,
  ),
  ...choiceChildren(type, group, branch).flatMap((child) => choiceSubtreeFields(type, child)),
];

const multiBranchGroups = (type: ComplexTypeDef): Set<string> => {
  const groups = new Set<string>();
  for (const field of type.fields) {
    if (field.choiceGroup && field.kind === "element") {
      groups.add(field.choiceGroup);
    }
  }
  for (const [id, guard] of Object.entries(type.choiceGroupGuards ?? {})) {
    groups.add(id);
    // A choice that only shows up as the guard target of nested choices has no
    // fields of its own, but it is still a choice: its nested branches decide
    // reachability of everything below them.
    groups.add(guard.group);
  }
  const multi = new Set<string>();
  for (const group of groups) {
    // Wildcard branches carry no fields, so they are counted separately.
    const branchCount =
      choiceBranchMap(type, group).size +
      (type.wildcards ?? []).filter((w) => w.choiceGroup === group).length;
    if (branchCount > 1) {
      multi.add(group);
    }
  }
  return multi;
};

// Groups whose element fields must be optional in the object shape: branches
// of a multi-branch choice may not be selected, and a choice nested inside
// such a branch is only reachable when the branch is — so its fields are
// optional too, transitively along the guard chain.
const choiceOptionalGroups = (type: ComplexTypeDef): Set<string> => {
  const optional = multiBranchGroups(type);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [id, guard] of Object.entries(type.choiceGroupGuards ?? {})) {
      if (!optional.has(id) && optional.has(guard.group)) {
        optional.add(id);
        grew = true;
      }
    }
  }
  return optional;
};

const choiceFlags = (
  type: ComplexTypeDef,
  group: string,
): { required: boolean; repeated: boolean; flat: IrField[]; branches: [string, IrField[]][] } => {
  const map = choiceBranchMap(type, group);
  const entries: [string, IrField[]][] = [...map.entries()];
  const flat = entries.flatMap(([, fields]) => fields);
  const card = type.choiceGroups?.[group];
  const repeated = card !== undefined && (card.maxOccurs === "unbounded" || card.maxOccurs > 1);
  // "required" reads the branches: a group is required only when every branch
  // field is mandatory. A group with no mapped branches has no branch evidence,
  // so it falls back to the cardinality's own minOccurs (unknown groups count as
  // required), keeping the two meanings of "required" aligned.
  const required =
    flat.length > 0 ? flat.every((f) => f.minOccurs > 0) : card === undefined || card.minOccurs > 0;
  return { required, repeated, flat, branches: entries };
};

const choicesMetaFor = (
  type: ComplexTypeDef,
  skipGroups: ReadonlySet<string> = new Set(),
): string | undefined => {
  // Collect all group ids: choiceGroups keys + every key and guard.group from
  // choiceGroupGuards (mirror what multiBranchGroups collects).
  const groupIds: Set<string> = new Set();
  if (type.choiceGroups) {
    for (const g of Object.keys(type.choiceGroups)) {
      groupIds.add(g);
    }
  }
  for (const [id, guard] of Object.entries(type.choiceGroupGuards ?? {})) {
    groupIds.add(id);
    groupIds.add(guard.group);
  }

  // Ergonomic repeated choices are enforced by the array shape itself (a
  // strict tagged union per item, min/max on the array), so their field-based
  // refine is dropped rather than pointing at branch keys that no longer exist.
  for (const group of skipGroups) {
    groupIds.delete(group);
  }

  // If no choice groups, emit nothing.
  if (groupIds.size === 0) {
    return undefined;
  }

  // Build the choices object entry per group.
  const choices: Record<string, XmlChoiceMeta> = {};

  for (const group of groupIds) {
    const { required: requiredChoice, repeated: repeatedChoice } = choiceFlags(type, group);
    const branchMap = choiceBranchMap(type, group);

    // Per-branch keys.
    const branchesMeta: Array<{ id: string; keys: Array<{ key: string; required: boolean }> }> = [];
    for (const [branchKey, fields] of branchMap) {
      branchesMeta.push({
        id: branchKey,
        keys: fields.map((f) => ({ key: toFieldKey(f), required: f.minOccurs > 0 })),
      });
    }

    // Guard from choiceGroupGuards.
    const guardMeta = type.choiceGroupGuards?.[group];
    const guard = guardMeta ? { group: guardMeta.group, branch: guardMeta.branch } : undefined;

    // Wildcard.
    const wildcard = (type.wildcards ?? []).some((w) => w.choiceGroup === group);

    // Enforce: group is in multiBranchGroups, not wildcard, and NOT (repeated && !required).
    const inMulti = multiBranchGroups(type).has(group);
    const enforce = inMulti && !wildcard && !(repeatedChoice && !requiredChoice);

    // Build the display names for the message.
    // Per branch: fields if non-empty else choiceBranchSubtreeFields, mapped through
    // clarkToLocal(f.qname), joined with "+"; branches joined with ", ".
    const names: string[] = [];
    for (const [branchKey, fields] of branchMap) {
      const display =
        fields.length > 0 ? fields : choiceBranchSubtreeFields(type, group, branchKey);
      const fieldNames = display.map((f) => clarkToLocal(f.qname)).join("+");
      names.push(fieldNames);
    }
    const joinedNames = names.join(", ");

    // Message: repeated ? "at least one" : required ? "exactly one" : "at most one".
    let message: string;
    if (repeatedChoice) {
      message = `choice requires at least one of: ${joinedNames}`;
    } else if (requiredChoice) {
      message = `choice requires exactly one of: ${joinedNames}`;
    } else {
      message = `choice allows at most one of: ${joinedNames}`;
    }

    choices[group] = {
      required: requiredChoice,
      repeated: repeatedChoice,
      branches: branchesMeta,
      message,
      ...(guard ? { guard } : {}),
      ...(wildcard ? { wildcard: true as const } : {}),
      ...(enforce ? { enforce: true as const } : {}),
    };
  }

  return JSON.stringify(choices);
};

// The structured datatype a type's values arrive in, looking through xs:list
// item types (a list of xs:date holds structured items too). Literals must NOT
// use this: fixed/default lexicals of a list type are whitespace-separated.
const structuredTypeOfTypeName = (
  typeName: QName,
  ir: XsdIr,
  seen?: Set<string>,
): ReturnType<typeof structuredType> => {
  const direct = structuredType(resolveBuiltinLocal(typeName, ir));
  if (direct) {
    return direct;
  }
  const next = nextSeen(seen, typeName);
  if (!next) {
    return undefined;
  }
  const simple = ir.simpleTypes[typeName];
  if (simple?.kind === "list") {
    return structuredType(resolveBuiltinLocal(simple.itemType, ir));
  }
  // A restriction of a list still holds a list of the item type's values.
  return simple?.kind === "restriction"
    ? structuredTypeOfTypeName(simple.baseType, ir, next)
    : undefined;
};

// QName/NOTATION values carry a namespace prefix in their lexical; the runtime
// must record the binding at parse time so the serializer can re-declare it.
const isQNameTyped = (typeName: QName, ir: XsdIr, seen?: Set<string>): boolean => {
  const builtin = resolveBuiltinLocal(typeName, ir);
  if (builtin !== undefined) {
    return builtin === "QName" || builtin === "NOTATION";
  }
  const seenNames = seen ?? new Set<string>();
  if (seenNames.has(typeName)) {
    return false;
  }
  seenNames.add(typeName);
  const simple = ir.simpleTypes[typeName];
  if (simple?.kind === "union") {
    return simple.memberTypes.some((member) => isQNameTyped(member, ir, seenNames));
  }
  if (simple?.kind === "list") {
    return isQNameTyped(simple.itemType, ir, seenNames);
  }
  return false;
};

// List-aware fixed-value meta emission shared by fields and roots: a list
// lexical is whitespace-separated items, so the meta carries a typed array
// (or the raw lexical for structured items) instead of a scalar literal.
// Union(-list) fixeds carry only the lexical: a value coerced under the
// first member type would be wrong, so the runtime coerces branch-agreed.
// Roots additionally carry the coerced scalar for plain types and the fixed
// lexical in every mode — their schema never encodes the fixed constraint
// (no z.literal / refine), so the runtime reads it from the meta alone.
const fixedValueMetaParts = (
  typeName: QName,
  fixedValue: string,
  ir: XsdIr,
  structured: boolean,
  integers: IntegersMode,
  decimal: DecimalMode,
  root = false,
): string[] => {
  const parts: string[] = [];
  const listItemType = resolveListItemType(typeName, ir);
  if (listItemType !== undefined) {
    const itemSt = structured ? structuredType(resolveBuiltinLocal(listItemType, ir)) : undefined;
    if (itemSt) {
      // Structured items transform from the lexical, so the meta carries
      // the raw lexical for the schema's preprocess to split and parse.
      const trimmed = fixedValue.trim();
      parts.push(`fixedValue: ${trimmed === "" ? "[]" : JSON.stringify(fixedValue)}`);
    } else if (resolvesToUnion(listItemType, ir)) {
      // List-of-union fixed: a per-token kind from the first member type
      // would coerce under the wrong member ("2 3" → booleans). The
      // runtime substitutes the branch-agreed coercion of the fixedLexical
      // meta instead, and enforces present content from it.
    } else {
      // List-typed fixed values ride a refine, not a z.literal, so the
      // runtime cannot read the fixed value from the schema def; substitute
      // the typed array from the meta on absence (attributes) /
      // present-but-empty (elements). An empty fixed lexical is an empty
      // list: the raw "" would split into [""] and fail item validation.
      parts.push(`fixedValue: ${listLiteral(typeName, ir, fixedValue, integers, decimal)}`);
    }
  } else if (structured && structuredTypeOfTypeName(typeName, ir)) {
    // Structured fixed values cannot ride a z.literal (reference equality
    // on objects): the constraint is a canonical-lexical refine and the
    // runtime substitutes the lexical from here (validation transforms it).
    parts.push(`fixedValue: ${JSON.stringify(fixedValue)}`);
  } else if (root) {
    if (resolvesToUnion(typeName, ir)) {
      // Union-typed root fixed: no coerced scalar — resolvePrimitiveKind
      // would pick the first member type ("2" → boolean false). The
      // runtime substitutes the branch-agreed coercion of the fixedLexical
      // meta, as it does for union fields.
    } else {
      // Plain-typed roots: the schema is the bare type, so the runtime needs
      // the coerced value in the meta (fields read it from z.literal).
      const kind = resolvePrimitiveKind(typeName, ir, integers, decimal);
      parts.push(
        `fixedValue: ${typedLiteral(kind, wsProcessLiteral(fixedValue, kind === "string" ? effectiveWhiteSpace(typeName, ir) : undefined))}`,
      );
    }
  }
  if (!structured || root) {
    // The serializer re-emits the declared fixed lexical (see XmlFieldMeta).
    parts.push(`fixedLexical: ${JSON.stringify(fixedValue)}`);
  }
  return parts;
};

// List-aware default-value meta emission shared by fields and roots: a list
// lexical is whitespace-separated items, so the meta carries a typed array
// (or the raw lexical for structured items) instead of a scalar literal. The
// declared lexical rides along so the runtime can retain it on substitution —
// facet checks and re-serialization need the original form, not the coerced
// value's canonical one.
const defaultValueMetaParts = (
  typeName: QName,
  defaultValue: string,
  ir: XsdIr,
  structured: boolean,
  integers: IntegersMode,
  decimal: DecimalMode,
): string[] => {
  const listItemType = resolveListItemType(typeName, ir);
  const parts =
    listItemType === undefined
      ? (() => {
          // A union's member type decides the value from the declared lexical
          // ("2" is the int member, not boolean false); only the runtime's
          // branch-agreed coercion knows it. Keep the raw lexical instead.
          if (resolvesToUnion(typeName, ir)) {
            return [];
          }
          const kind = resolvePrimitiveKind(typeName, ir, integers, decimal);
          return [
            `defaultValue: ${typedLiteral(kind, wsProcessLiteral(defaultValue, kind === "string" ? effectiveWhiteSpace(typeName, ir) : undefined))}`,
          ];
        })()
      : (() => {
          const itemSt = structured
            ? structuredType(resolveBuiltinLocal(listItemType, ir))
            : undefined;
          if (itemSt) {
            // Structured items transform from the lexical, so the meta carries the
            // raw lexical for the schema's preprocess to split and parse.
            const trimmed = trimXmlWhitespace(defaultValue);
            return [`defaultValue: ${trimmed === "" ? "[]" : JSON.stringify(defaultValue)}`];
          }
          // List-of-union: per-token branch agreement is runtime knowledge.
          if (resolvesToUnion(listItemType, ir)) {
            return [];
          }
          return [`defaultValue: ${listLiteral(typeName, ir, defaultValue, integers, decimal)}`];
        })();
  if (!structured) {
    parts.push(`defaultLexical: ${JSON.stringify(defaultValue)}`);
  }
  return parts;
};

// Same-qname element fields that survive the IR's adjacent merge (separated
// by other particles — e.g. choice branches, or a group ref between them)
// still share one object key: the generated shape, the interface and the
// fields meta must not repeat it (a duplicate key silently drops the first
// entry). Merge them for emission: the field becomes one repeated field whose
// cardinality accumulates across the members. Choice-branch structure is read
// from the unmerged fields (choiceBranchMap & co.), so the IR list stays
// untouched.
const dedupeEmissionFields = (type: ComplexTypeDef): IrField[] => {
  const byKey = new Map<string, IrField[]>();
  for (const field of type.fields) {
    const key = toFieldKey(field);
    const group = byKey.get(key) ?? [];
    group.push(field);
    byKey.set(key, group);
  }
  if ([...byKey.values()].every((members) => members.length === 1)) {
    return type.fields;
  }

  // A wildcard between two same-qname particles owns the intervening
  // occurrences — the fields must not merge across it.
  const wildcardPositions = new Set(
    (type.wildcards ?? []).flatMap((w) => (w.position === undefined ? [] : [w.position])),
  );
  const elementOrdinals = new Map<IrField, number>();
  let ordinal = 0;
  for (const field of type.fields) {
    if (field.kind === "element") {
      elementOrdinals.set(field, ordinal++);
    }
  }
  // A wildcard at position P sits between element ordinals P-1 and P, so it
  // owns intervening occurrences — fields must not merge across it.
  const separatedByWildcard = (a: IrField, b: IrField): boolean => {
    const [lo, hi] = [elementOrdinals.get(a) ?? 0, elementOrdinals.get(b) ?? 0];
    for (const pos of wildcardPositions) {
      if (pos > lo && pos <= hi) {
        return true;
      }
    }
    return false;
  };

  const sumMax = (members: IrField[]): number | "unbounded" =>
    members.some((f) => f.maxOccurs === "unbounded")
      ? "unbounded"
      : members.reduce((sum, f) => sum + (f.maxOccurs as number), 0);

  const mergeGroup = (members: IrField[]): IrField => {
    const first = members[0];
    if (first === undefined) {
      throw new Error("mergeGroup requires at least one member");
    }
    // Choice-group members: branches are exclusive, so the group's
    // contribution is per-branch sums, max across branches for maxOccurs;
    // a branch missing the key (or an optional group) means minOccurs 0.
    const choiceGroups = new Set(
      members.map((f) => f.choiceGroup).filter((g): g is string => g !== undefined),
    );
    const choiceless = members.filter((f) => f.choiceGroup === undefined);
    let minOccurs = choiceless.reduce((sum, f) => sum + f.minOccurs, 0);
    let maxOccurs: number | "unbounded" = sumMax(choiceless);
    for (const groupId of choiceGroups) {
      const groupMembers = members.filter((f) => f.choiceGroup === groupId);
      const branches = choiceBranchMap(type, groupId);
      const branchIds = new Set(branches.keys());
      const coveredBranches = new Set(groupMembers.map((f) => f.choiceBranch ?? toFieldKey(f)));
      const card = type.choiceGroups?.[groupId];
      const repeated = card !== undefined && (card.maxOccurs === "unbounded" || card.maxOccurs > 1);
      const optionalGroup = card === undefined || card.minOccurs === 0;
      let groupMin = 0;
      let groupMax: number | "unbounded" = 0;
      for (const branch of coveredBranches) {
        const branchMembers = groupMembers.filter(
          (f) => (f.choiceBranch ?? toFieldKey(f)) === branch,
        );
        const branchMax = sumMax(branchMembers);
        groupMax =
          groupMax === "unbounded" || branchMax === "unbounded"
            ? "unbounded"
            : Math.max(groupMax, branchMax);
        groupMin = Math.max(
          groupMin,
          branchMembers.reduce((sum, f) => sum + f.minOccurs, 0),
        );
      }
      if (optionalGroup || [...branchIds].some((b) => !coveredBranches.has(b))) {
        groupMin = 0;
      }
      if (repeated && groupMax !== "unbounded" && card !== undefined) {
        groupMax = card.maxOccurs === "unbounded" ? "unbounded" : groupMax * card.maxOccurs;
        groupMin = groupMin * card.minOccurs;
      }
      minOccurs += groupMin;
      maxOccurs =
        maxOccurs === "unbounded" || groupMax === "unbounded" ? "unbounded" : maxOccurs + groupMax;
    }
    const uniform = <T>(pick: (f: IrField) => T): T | undefined =>
      members.every((f) => Object.is(pick(f), pick(first))) ? pick(first) : undefined;
    const sameArray = (
      a: readonly (string | undefined)[] | undefined,
      b: readonly (string | undefined)[] | undefined,
    ): boolean =>
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.length === b.length &&
        a.every((v, i) => v === b[i]));
    const positionalFixeds0 = first.positionalFixeds;
    const positionalFixeds = members.every((f) => sameArray(f.positionalFixeds, positionalFixeds0))
      ? positionalFixeds0
      : undefined;
    const merged: IrField = {
      ...first,
      minOccurs,
      maxOccurs,
      ...optPropU(
        "defaultValue",
        uniform((f) => f.defaultValue),
      ),
      ...optPropU(
        "fixedValue",
        uniform((f) => f.fixedValue),
      ),
      ...optPropU("positionalFixeds", positionalFixeds),
      ...optPropU(
        "choiceGroup",
        members.every((f) => f.choiceGroup !== undefined) && choiceGroups.size === 1
          ? [...choiceGroups][0]
          : undefined,
      ),
    };
    // The merged field spans every member's branch — it is not branch-scoped.
    delete merged.choiceBranch;
    return merged;
  };

  // Same-key particles that must stay separate fields (a wildcard owns the
  // occurrences between them) still collapse to one emitted object key. The
  // surviving field records their combined capacity so the runtime can budget
  // overflow occurrences.
  const collapsedCapacity = new Map<string, number | "unbounded">();
  for (const [key, members] of byKey) {
    if (members.length > 1) {
      collapsedCapacity.set(key, mergeGroup(members).maxOccurs);
    }
  }

  const out: IrField[] = [];
  const emitted = new Set<string>();
  for (const field of type.fields) {
    const key = toFieldKey(field);
    const members = byKey.get(key) ?? [];
    const mergeable =
      members.length > 1 &&
      members.every(
        (f) =>
          f.kind === "element" &&
          f.qname === field.qname &&
          f.typeName === field.typeName &&
          f.nillable === field.nillable,
      ) &&
      members.every((f, i) => {
        const prev = i > 0 ? members[i - 1] : undefined;
        return prev === undefined || !separatedByWildcard(prev, f);
      });
    if (!mergeable) {
      const capacity = collapsedCapacity.get(key);
      out.push(
        capacity === undefined || capacity === 1
          ? field
          : { ...field, occurrenceCapacity: capacity },
      );
      continue;
    }
    if (emitted.has(key)) {
      continue;
    }
    emitted.add(key);
    out.push(mergeGroup(members));
  }
  return out;
};

const optPropU = <K extends string, T>(key: K, value: T | undefined): Record<K, T> | object =>
  value === undefined ? {} : { [key]: value };

// Meta parts for the runtime's xsi:type handling on simple-typed slots: the
// block inputs for the cvc-elt validity check (declared type, derived types
// with derivation methods, ancestors, known types) when the declaration's
// block covers extension/restriction, and the complex simpleContent types
// derived from the declared type so the runtime can capture their attributes.
// Complex-typed slots already enforce block through the variant union meta;
// these entries only fire on the simple-typed read paths.
const xsiMetaParts = (
  typeName: QName,
  blockTokens: string[],
  ir: XsdIr,
  complexXsiExprFor?: (typeName: QName) => string | undefined,
): string[] => {
  const parts: string[] = [];
  if (blockTokens.includes("extension") || blockTokens.includes("restriction")) {
    const knownTypes = [
      ...XSD_BUILTIN_QNAMES,
      ...Object.keys(ir.simpleTypes),
      ...Object.keys(ir.complexTypes),
    ];
    parts.push(
      `declaredType: ${JSON.stringify(typeName)}`,
      `derivations: ${JSON.stringify(derivedSimpleAndComplex(typeName, ir))}`,
      `ancestors: ${JSON.stringify(derivationAncestors(typeName, ir))}`,
      `knownTypes: ${JSON.stringify(knownTypes)}`,
    );
  }
  const complexXsiExpr = complexXsiExprFor?.(typeName);
  if (complexXsiExpr !== undefined) {
    parts.push(`complexXsiTypes: ${complexXsiExpr}`);
  }
  return parts;
};

// Per-field XML knowledge lives on the containing object schema: a named type
// can be referenced by several elements with different qnames, so field-level
// meta on shared schemas would conflict. Returns the fields entries and the
// choices body separately so the emitter can hoist shared blocks into named
// consts (extension-derived types repeat their base's entries verbatim).
const fieldsMetaFor = (
  type: ComplexTypeDef,
  fields: IrField[],
  ir: XsdIr,
  structured: boolean,
  integers: IntegersMode,
  decimal: DecimalMode,
  membersByHead: ReadonlyMap<QName, ElementDef[]>,
  skipChoiceGroups: ReadonlySet<string>,
  complexXsiExprFor?: (typeName: QName) => string | undefined,
): { fieldsEntries: string[]; choicesBody: string | undefined } => {
  const entries = fields.map((field) => {
    if (field.kind === "choice") {
      const choice = field.choiceArray;
      if (choice === undefined) {
        throw new Error("choice field without choice-array branch metadata");
      }
      const branches = choice.branches.map((branch) => {
        const branchParts = [
          `tag: ${JSON.stringify(branch.tag)}`,
          `qname: ${JSON.stringify(branch.field.qname)}`,
        ];
        const st = structured ? structuredTypeOfTypeName(branch.field.typeName, ir) : undefined;
        if (st) {
          branchParts.push(`datatype: ${JSON.stringify(st.name)}`);
        }
        if (isQNameTyped(branch.field.typeName, ir)) {
          branchParts.push("qnameValue: true");
        }
        const complexXsiExpr = complexXsiExprFor?.(branch.field.typeName);
        if (complexXsiExpr !== undefined) {
          branchParts.push(`complexXsiTypes: ${complexXsiExpr}`);
        }
        return `{ ${branchParts.join(", ")} }`;
      });
      const firstQName = choice.branches[0]?.field.qname ?? "{}";
      return `${JSON.stringify(toFieldKey(field))}: { kind: "choice", qname: ${JSON.stringify(firstQName)}, choice: { branches: [${branches.join(", ")}], minOccurs: ${field.minOccurs}, maxOccurs: ${JSON.stringify(field.maxOccurs)} } }`;
    }
    const parts = [`kind: ${JSON.stringify(field.kind)}`, `qname: ${JSON.stringify(field.qname)}`];
    if (field.occurrenceCapacity !== undefined) {
      parts.push(`occurrenceCapacity: ${JSON.stringify(field.occurrenceCapacity)}`);
    }
    if (field.kind === "element") {
      const wrapped = wrapperTargetFor(field, ir);
      if (wrapped !== undefined && (membersByHead.get(field.qname)?.length ?? 0) === 0) {
        const wrappedParts = [
          `kind: ${JSON.stringify(wrapped.kind)}`,
          `qname: ${JSON.stringify(wrapped.qname)}`,
        ];
        const wrappedSt = structured ? structuredTypeOfTypeName(wrapped.typeName, ir) : undefined;
        if (wrappedSt) {
          wrappedParts.push(`datatype: ${JSON.stringify(wrappedSt.name)}`);
        }
        if (isQNameTyped(wrapped.typeName, ir)) {
          wrappedParts.push("qnameValue: true");
        }
        parts.push(`wrapped: { ${wrappedParts.join(", ")} }`);
      }
    }
    const substMembers = membersByHead.get(field.qname);
    if (substMembers !== undefined && substMembers.length > 0) {
      parts.push(`substitutes: ${JSON.stringify(substMembers.map((m) => m.name))}`);
    }
    const blockTokens = parseBlockTokens(field.block);
    if (blockTokens.length > 0) {
      parts.push(`block: ${JSON.stringify(blockTokens)}`);
    }
    parts.push(
      ...xsiMetaParts(
        field.typeName,
        blockTokens,
        ir,
        field.kind === "element" ? complexXsiExprFor : undefined,
      ),
    );
    // Substitution blocking: the head element's block ("substitution" rejects
    // members outright) plus the union of the head element's and head type's
    // extension/restriction blocks (a member whose type derives by a blocked
    // method is rejected either way).
    const substBlock = [
      ...new Set(
        [...blockTokens, ...parseBlockTokens(ir.complexTypes[field.typeName]?.block)].filter(
          (token) => token !== "substitution",
        ),
      ),
    ];
    if (substBlock.length > 0 && substMembers !== undefined && substMembers.length > 0) {
      const methods = Object.fromEntries(
        substMembers
          .map((m) => [m.name, derivationMethods(m.typeName, field.typeName, ir)] as const)
          .filter((entry): entry is readonly [QName, string[]] => entry[1] !== undefined),
      );
      parts.push(`substBlock: ${JSON.stringify(substBlock)}`);
      if (Object.keys(methods).length > 0) {
        parts.push(`substMethods: ${JSON.stringify(methods)}`);
      }
    }
    if (field.typeName === "{http://www.w3.org/2001/XMLSchema}anyType") {
      parts.push("open: true");
    }
    if (field.typeName === "{http://www.w3.org/2001/XMLSchema}anySimpleType") {
      parts.push("anySimpleType: true");
    }
    const st = structured ? structuredTypeOfTypeName(field.typeName, ir) : undefined;
    if (st) {
      // Lets the serializer canonicalize structured values back to lexicals.
      parts.push(`datatype: ${JSON.stringify(st.name)}`);
    }
    if (field.kind === "element" || field.kind === "attribute" || field.kind === "text") {
      if (isQNameTyped(field.typeName, ir)) {
        parts.push("qnameValue: true");
      }
    }
    // The runtime substitutes meta defaults before validation, so even in
    // structured mode the meta holds the lexical — the schema's transform
    // turns it into the structured value. Attribute defaults only need the
    // meta in structured mode: string mode reads them from the zod def.
    if (
      field.defaultValue !== undefined &&
      field.fixedValue === undefined &&
      (field.kind === "element" || field.kind === "attribute")
    ) {
      parts.push(
        ...defaultValueMetaParts(
          field.typeName,
          field.defaultValue,
          ir,
          structured,
          integers,
          decimal,
        ),
      );
    }
    if (field.fixedValue !== undefined) {
      parts.push(
        ...fixedValueMetaParts(field.typeName, field.fixedValue, ir, structured, integers, decimal),
      );
    }
    if (field.positionalFixeds !== undefined) {
      const lits = field.positionalFixeds.map((fx) =>
        fx === undefined ? "undefined" : JSON.stringify(fx),
      );
      parts.push(`fixedLexicals: [${lits.join(", ")}]`);
    }
    if (field.identityConstraints !== undefined) {
      parts.push(`identity: ${JSON.stringify(field.identityConstraints)}`);
    }
    const local = clarkToLocal(field.qname);
    const comment =
      field.fieldKey !== undefined && (local === "__proto__" || local === "xsiType")
        ? `/* XML name ${local} uses the safe data key ${toFieldKey(field)}. */ `
        : "";
    return `${comment}${JSON.stringify(toFieldKey(field))}: { ${parts.join(", ")} }`;
  });
  // Wildcard sentinels: '*' sweeps unmatched child elements, '@*' unmatched
  // attributes into the open shape. Element wildcards carry their namespace
  // constraint, so the serializer can attribute each extra to the wildcard
  // allowing it and the runtime's duplicate exemption is gated on it even for
  // single-wildcard types (see XmlFieldMeta).
  const anyWildcards = (type.wildcards ?? []).filter((w) => w.kind === "any");
  anyWildcards.forEach((wildcard, i) => {
    const parts = [`kind: "any"`, `qname: "{}*"`];
    if (wildcard.position !== undefined) {
      parts.push(`position: ${wildcard.position}`);
    }
    if (wildcard.maxOccurs !== undefined) {
      parts.push(`maxOccurs: ${JSON.stringify(wildcard.maxOccurs)}`);
    }
    parts.push(`namespaceConstraint: ${JSON.stringify(wildcard.namespaceConstraint)}`);
    entries.push(`${JSON.stringify(i === 0 ? "*" : `*${i + 1}`)}: { ${parts.join(", ")} }`);
  });
  if ((type.wildcards ?? []).some((w) => w.kind === "anyAttribute")) {
    entries.push(`"@*": { kind: "anyAttribute", qname: "{}*" }`);
  }
  return {
    fieldsEntries: entries,
    choicesBody: choicesMetaFor(type, skipChoiceGroups),
  };
};

// Head element qname → substitution-group member declarations, transitively
// closed (a member's own members substitute for the head as well).
const substitutionMembersByHead = (ir: XsdIr): Map<QName, ElementDef[]> => {
  const direct = new Map<QName, QName[]>();
  for (const element of Object.values(ir.elements)) {
    if (element.substitutionGroup === undefined) {
      continue;
    }
    const list = direct.get(element.substitutionGroup) ?? [];
    list.push(element.name);
    direct.set(element.substitutionGroup, list);
  }
  const result = new Map<QName, ElementDef[]>();
  for (const head of direct.keys()) {
    const members: ElementDef[] = [];
    const seen = new Set<QName>([head]);
    const walk = (current: QName): void => {
      for (const memberName of direct.get(current) ?? []) {
        if (seen.has(memberName)) {
          continue;
        }
        seen.add(memberName);
        const member = ir.elements[memberName];
        if (member !== undefined) {
          members.push(member);
        }
        walk(memberName);
      }
    };
    walk(head);
    result.set(head, members);
  }
  return result;
};

// ---------------------------------------------------------------------------
// xsi:type polymorphism: a slot (element field or root element) whose
// declared complex type is abstract or has known derived types is emitted as z.discriminatedUnion over per-type variant schemas, keyed on a
// synthetic xsiType property holding the type's Clark qname. The derivation
// index is built from the IR's complexContent extension (baseType) and
// restriction (restrictionBase) edges; schema sets without such edges (and
// without abstract types) emit exactly the same code as before.
// ---------------------------------------------------------------------------

// Known derivation bases of a complex type (extension or restriction where the
// base is a known complex type).
const knownDerivationBases = (type: ComplexTypeDef, ir: XsdIr): QName[] => {
  const bases: QName[] = [];
  for (const base of [type.baseType, type.restrictionBase]) {
    if (base !== undefined && ir.complexTypes[base] !== undefined && base !== type.name) {
      bases.push(base);
    }
  }
  return bases;
};

// Tokenize a raw block lexical ("#all" or a whitespace-separated list of
// extension / restriction / substitution) into the individual block tokens.
const parseBlockTokens = (raw: string | undefined): string[] => {
  if (raw === undefined) {
    return [];
  }
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  return tokens.includes("#all") ? ["extension", "restriction", "substitution"] : tokens;
};

const ANY_TYPE: QName = `{${XSD_NS}}anyType`;
const ANY_SIMPLE_TYPE: QName = `{${XSD_NS}}anySimpleType`;

// Builtin derivation parents (every step a restriction). Types absent here
// derive directly from anySimpleType; the list builtins (NMTOKENS, IDREFS,
// ENTITIES) derive from anySimpleType by list.
const XSD_BUILTIN_PARENT: ReadonlyMap<string, string> = new Map([
  ["normalizedString", "string"],
  ["token", "normalizedString"],
  ["language", "token"],
  ["NMTOKEN", "token"],
  ["Name", "token"],
  ["NCName", "Name"],
  ["ID", "NCName"],
  ["IDREF", "NCName"],
  ["ENTITY", "NCName"],
  ["integer", "decimal"],
  ["nonPositiveInteger", "integer"],
  ["negativeInteger", "nonPositiveInteger"],
  ["nonNegativeInteger", "integer"],
  ["positiveInteger", "nonNegativeInteger"],
  ["long", "integer"],
  ["int", "long"],
  ["short", "int"],
  ["byte", "short"],
  ["unsignedLong", "nonNegativeInteger"],
  ["unsignedInt", "unsignedLong"],
  ["unsignedShort", "unsignedInt"],
  ["unsignedByte", "unsignedShort"],
  ["dateTimeStamp", "dateTime"],
]);

// All builtin type qnames — the always-known entries of a module's type
// universe for the "xsi:type must derive from the declared type" check.
const XSD_BUILTIN_QNAMES: QName[] = [
  ANY_TYPE,
  ANY_SIMPLE_TYPE,
  ...[
    "string",
    "normalizedString",
    "token",
    "language",
    "NMTOKEN",
    "NMTOKENS",
    "Name",
    "NCName",
    "ID",
    "IDREF",
    "IDREFS",
    "ENTITY",
    "ENTITIES",
    "boolean",
    "decimal",
    "integer",
    "nonPositiveInteger",
    "negativeInteger",
    "long",
    "int",
    "short",
    "byte",
    "nonNegativeInteger",
    "unsignedLong",
    "unsignedInt",
    "unsignedShort",
    "unsignedByte",
    "positiveInteger",
    "float",
    "double",
    "duration",
    "dateTime",
    "time",
    "date",
    "gYearMonth",
    "gYear",
    "gMonthDay",
    "gDay",
    "gMonth",
    "hexBinary",
    "base64Binary",
    "anyURI",
    "QName",
    "NOTATION",
  ].map((local): QName => `{${XSD_NS}}${local}`),
];

// Parent of a builtin type in the XSD hierarchy: NMTOKENS/IDREFS/ENTITIES are
// lists of anySimpleType; every other builtin restricts its tabled parent
// (defaulting to anySimpleType).
const builtinDerivationParent = (local: string): QName => {
  if (local === "NMTOKENS" || local === "IDREFS" || local === "ENTITIES") {
    return ANY_SIMPLE_TYPE;
  }
  return `{${XSD_NS}}${XSD_BUILTIN_PARENT.get(local) ?? "anySimpleType"}`;
};

// One derivation step upward from a type: the method and the base's qname.
// Complex types without an explicit base restrict anyType; list/union types
// derive from anySimpleType by list/union (methods block never covers).
const derivationStep = (
  typeName: QName,
  ir: XsdIr,
): { method: string; next: QName } | undefined => {
  if (typeName === ANY_TYPE) {
    return undefined;
  }
  if (typeName === ANY_SIMPLE_TYPE) {
    return { method: "restriction", next: ANY_TYPE };
  }
  const complex = ir.complexTypes[typeName];
  if (complex !== undefined) {
    if (complex.restrictionBase !== undefined) {
      return { method: "restriction", next: complex.restrictionBase };
    }
    if (complex.baseType !== undefined) {
      return { method: "extension", next: complex.baseType };
    }
    return { method: "restriction", next: ANY_TYPE };
  }
  const simple = ir.simpleTypes[typeName];
  if (simple !== undefined) {
    if (simple.kind === "restriction") {
      return { method: "restriction", next: simple.baseType };
    }
    return { method: simple.kind, next: ANY_SIMPLE_TYPE };
  }
  const parts = trySplitClark(typeName);
  if (parts?.ns === XSD_NS) {
    const isList =
      parts.local === "NMTOKENS" || parts.local === "IDREFS" || parts.local === "ENTITIES";
    return { method: isList ? "list" : "restriction", next: builtinDerivationParent(parts.local) };
  }
  return undefined;
};

// Derivation methods along the chain from `from` up to `to` ("restriction"
// for a restriction step, "extension" otherwise; "list"/"union" appear but
// are never blocked) — the input of the runtime's block check. undefined
// when the chain does not reach `to` (unrelated types): blocking is not
// provable.
const derivationMethods = (from: QName, to: QName, ir: XsdIr): string[] | undefined => {
  const methods: string[] = [];
  const seen = new Set<QName>([from]);
  // Type Derivation OK (Simple): when `to` is a union, a type validly derived
  // from one of its member types is validly derived from it — the union step
  // itself contributes no blockable method.
  const toSimple = ir.simpleTypes[to];
  const toMembers = toSimple?.kind === "union" ? new Set(toSimple.memberTypes) : undefined;
  let current = from;
  for (;;) {
    if (current === to || toMembers?.has(current) === true) {
      return methods;
    }
    const step = derivationStep(current, ir);
    if (step === undefined || seen.has(step.next)) {
      return undefined;
    }
    methods.push(step.method);
    seen.add(step.next);
    current = step.next;
  }
};

// The declared type's own ancestry chain (every base up to anyType) — an
// xsi:type naming an ancestor is never valid.
const derivationAncestors = (typeName: QName, ir: XsdIr): QName[] => {
  const ancestors: QName[] = [];
  const seen = new Set<QName>([typeName]);
  let current = typeName;
  for (;;) {
    const step = derivationStep(current, ir);
    if (step === undefined || seen.has(step.next)) {
      return ancestors;
    }
    ancestors.push(step.next);
    seen.add(step.next);
    current = step.next;
  }
};

// All types derived from `typeName` (transitively, complex + simple) with
// their derivation methods — the allowed xsi:type targets of a blocked
// element declaration.
const derivedSimpleAndComplex = (typeName: QName, ir: XsdIr): Record<QName, string[]> => {
  const baseIndex = new Map<QName, QName[]>();
  const addEdge = (derived: QName, base: QName): void => {
    const list = baseIndex.get(base) ?? [];
    list.push(derived);
    baseIndex.set(base, list);
  };
  for (const simple of Object.values(ir.simpleTypes)) {
    if (simple.kind === "restriction") {
      addEdge(simple.name, simple.baseType);
    } else {
      addEdge(simple.name, ANY_SIMPLE_TYPE);
      if (simple.kind === "union") {
        // Member types are validly derived from the union (same rule the
        // derivationMethods member check follows).
        for (const member of simple.memberTypes) {
          addEdge(member, simple.name);
        }
      }
    }
  }
  for (const complex of Object.values(ir.complexTypes)) {
    const bases = [complex.restrictionBase, complex.baseType].filter(
      (base): base is QName => base !== undefined,
    );
    for (const base of bases.length > 0 ? bases : [ANY_TYPE]) {
      addEdge(complex.name, base);
    }
  }
  // Builtin edges, so closures starting at anyType/anySimpleType or a builtin
  // reach user types through the full hierarchy.
  addEdge(ANY_SIMPLE_TYPE, ANY_TYPE);
  for (const qname of XSD_BUILTIN_QNAMES) {
    if (qname === ANY_TYPE || qname === ANY_SIMPLE_TYPE) {
      continue;
    }
    const local = clarkToLocal(qname);
    addEdge(qname, builtinDerivationParent(local));
  }
  const result: Record<QName, string[]> = {};
  const seen = new Set<QName>([typeName]);
  const worklist = [...(baseIndex.get(typeName) ?? [])];
  for (const current of worklist) {
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    const methods = derivationMethods(current, typeName, ir);
    if (methods !== undefined) {
      result[current] = methods;
    }
    worklist.push(...(baseIndex.get(current) ?? []));
  }
  return result;
};

// Base type qname → direct derived type qnames, in declaration order. Only
// edges whose base is a known complex type count.
const derivationIndex = (ir: XsdIr): Map<QName, QName[]> => {
  const index = new Map<QName, QName[]>();
  for (const type of Object.values(ir.complexTypes)) {
    for (const base of knownDerivationBases(type, ir)) {
      const list = index.get(base) ?? [];
      if (!list.includes(type.name)) {
        list.push(type.name);
      }
      index.set(base, list);
    }
  }
  return index;
};

// All types derived from base, transitively, in breadth-first declaration
// order. Cycle-safe (invalid XSD with derivation cycles). The worklist array
// grows during iteration; JS array iterators observe appended elements.
const derivedClosure = (base: QName, index: ReadonlyMap<QName, QName[]>): QName[] => {
  const result: QName[] = [];
  const seen = new Set<QName>([base]);
  const worklist = [...(index.get(base) ?? [])];
  for (const current of worklist) {
    if (seen.has(current)) {
      continue;
    }
    seen.add(current);
    result.push(current);
    worklist.push(...(index.get(current) ?? []));
  }
  return result;
};

// Complex types (simpleContent derivations included) that validly derive from
// a simple-typed slot's declared type. A slot instantiated with one of these
// carries attributes the scalar output cannot hold, so the runtime captures
// them for lossless re-serialization.
const derivedComplexTypes = (typeName: QName, ir: XsdIr): QName[] =>
  typeName !== ANY_TYPE_QNAME && ir.complexTypes[typeName] === undefined
    ? (Object.keys(ir.complexTypes) as QName[]).filter(
        (name) => derivationMethods(name, typeName, ir) !== undefined,
      )
    : [];

// Standalone output carries no XML metadata, so the runtime-side capture of a
// complex simpleContent xsi:type cannot apply. Warn when the schema has a
// simple-typed slot that could need it.
const standaloneSimpleContentXsiWarning = (ir: XsdIr): string | undefined => {
  const slotTypes = new Set<QName>();
  for (const element of Object.values(ir.elements)) {
    slotTypes.add(element.typeName);
  }
  for (const type of Object.values(ir.complexTypes)) {
    for (const field of type.fields) {
      if (field.kind === "element") {
        slotTypes.add(field.typeName);
      }
    }
  }
  for (const typeName of slotTypes) {
    if (derivedComplexTypes(typeName, ir).length > 0) {
      return "xsi:type on simple-typed slots (complex simpleContent types) is not preserved: standalone output carries no XML metadata; use the default runtime-backed output when these instances matter";
    }
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Small emitter layer — systematic codegen helpers instead of raw string
// concatenation.  Centralises schema-reference formatting, .register() calls,
// with-description wrapping, and reserved-keyword / forward-ref wiring so that
// the structural logic in irToZod stays readable.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Static types. Every named type becomes a standalone const so its
// inferred zod type survives; the old `schemas: Record<string, z.ZodTypeAny>`
// registry erased all of it (z.infer → any). Complex types additionally get
// an exported TS interface, and their schema const is annotated
// z.ZodType<Interface> — the annotation breaks the circular type inference
// that mutually recursive types would otherwise trigger.
// ---------------------------------------------------------------------------

// Parenthesize union type expressions when nested in an array.
const tsArrayOf = (type: string): string => `${type.includes(" | ") ? `(${type})` : type}[]`;

// TS output type for a type reference, mirroring the runtime output of the
// generated zod expression. Interfaces exist only for complex types; simple
// types are inlined structurally. `dt` is set in structured mode and collects
// the xsdDateTime type names the generated module must import.
const tsTypeOfTypeName = (
  typeName: QName,
  ir: XsdIr,
  ifaceName: ReadonlyMap<QName, string>,
  seen: Set<QName>,
  dt: { usedTypes: Set<string> } | undefined,
  integers: IntegersMode,
  decimal: DecimalMode,
): string => {
  const parts = trySplitClark(typeName);
  if (!parts) {
    return "unknown";
  }
  if (parts.ns === XSD_NS) {
    if (XSD_BIGINT_TYPE_NAMES.has(parts.local)) {
      return integers;
    }
    if (XSD_SAFE_INTEGER_TYPE_NAMES.has(parts.local)) {
      return "number";
    }
    const st = dt ? structuredType(parts.local) : undefined;
    if (st) {
      dt?.usedTypes.add(st.tsType);
      return st.tsType;
    }
    switch (parts.local) {
      case "anyType":
        return "unknown";
      case "boolean":
        return "boolean";
      case "decimal":
        return decimal === "string" ? "string" : "number";
      case "float":
      case "double":
        return "number";
      default:
        return "string";
    }
  }
  if (ir.complexTypes[typeName] !== undefined) {
    return ifaceName.get(typeName) ?? "unknown";
  }
  const simple = ir.simpleTypes[typeName];
  if (simple === undefined || seen.has(typeName)) {
    return "unknown";
  }
  seen.add(typeName);
  if (simple.kind === "list") {
    return tsArrayOf(tsTypeOfTypeName(simple.itemType, ir, ifaceName, seen, dt, integers, decimal));
  }
  if (simple.kind === "union") {
    const members = simple.memberTypes.map((mt) =>
      tsTypeOfTypeName(mt, ir, ifaceName, new Set(seen), dt, integers, decimal),
    );
    const unique = [...new Set(members)];
    return unique.length > 0 ? unique.join(" | ") : "unknown";
  }
  // Restriction: a pure enumeration on a direct builtin base becomes a
  // literal union (mirrors withFacets); anything else has the base's type.
  const facets = simple.facets ?? [];
  const enumFacets = facets.filter((f) => f.kind === "enumeration");
  const otherFacets = facets.filter((f) => f.kind !== "enumeration" && f.kind !== "whiteSpace");
  const baseParts = trySplitClark(simple.baseType);
  if (
    enumFacets.length > 0 &&
    otherFacets.length === 0 &&
    baseParts?.ns === XSD_NS &&
    baseParts.local !== "anyType"
  ) {
    // Structured enums have no literal types (objects); the base type it is.
    const st = dt ? structuredType(baseParts.local) : undefined;
    if (st) {
      dt?.usedTypes.add(st.tsType);
      return st.tsType;
    }
    // Date/time builtins route the enum check to the runtime meta (value-space
    // compare), so the value keeps the builtin's string form.
    if (XSD_STRUCTURED_TYPES.has(baseParts.local)) {
      return "string";
    }
    const kind = resolvePrimitiveKind(simple.baseType, ir, integers, decimal);
    if (baseParts.local === "decimal") {
      return decimal === "string" ? "string" : "number";
    }
    const literals = enumFacets.map((f) =>
      typedLiteral(kind, wsProcessLiteral(f.value, effectiveWhiteSpace(simple.name, ir))),
    );
    return literals.some(
      (literal) => literal === "Infinity" || literal === "-Infinity" || literal === "NaN",
    )
      ? "number"
      : literals.join(" | ");
  }
  return tsTypeOfTypeName(simple.baseType, ir, ifaceName, seen, dt, integers, decimal);
};

// Escape `*/` and format a description as a JSDoc block.
// Single-line → `/** text */`, multi-line → `/**\n * line1\n * line2\n */`.
const formatJsDoc = (text: string, indent = 0): string => {
  const safe = text.replace(/\*\//g, "*\\/");
  const spaces = " ".repeat(indent);
  const lines = safe.split("\n");
  if (lines.length === 1) {
    return `${spaces}/** ${safe} */`;
  }
  return `${spaces}/**\n${lines.map((l) => `${spaces} * ${l}`).join("\n")}\n${spaces} */`;
};

// One interface property line for a field, mirroring withCardinality:
// optionality from minOccurs/choice, [] from maxOccurs, null from nillable,
// literal types for fixed values. Attribute defaults make the zod output
// TypeScript value type of a non-choice field (no optional/undefined suffix):
// mirrors withCardinality's parsed output. Shared by flat interface properties
// and xor-branch properties; `field.kind === "choice"` is handled by callers.
const tsFieldValueType = (
  field: IrField,
  ir: XsdIr,
  ifaceName: ReadonlyMap<QName, string>,
  dt: { usedTypes: Set<string> } | undefined,
  integers: IntegersMode,
  decimal: DecimalMode,
  membersByHead: ReadonlyMap<QName, ElementDef[]>,
  polymorphicSlotType?: (field: IrField) => string | undefined,
): string => {
  let type: string;
  const polymorphicType = field.fixedValue === undefined ? polymorphicSlotType?.(field) : undefined;
  const wrapped =
    field.kind === "element" &&
    field.fixedValue === undefined &&
    polymorphicType === undefined &&
    (membersByHead.get(field.qname)?.length ?? 0) === 0
      ? wrapperTargetFor(field, ir)
      : undefined;
  if (wrapped !== undefined) {
    type = tsTypeOfTypeName(wrapped.typeName, ir, ifaceName, new Set(), dt, integers, decimal);
  } else if (polymorphicType !== undefined) {
    type = polymorphicType;
  } else if (field.fixedValue === undefined) {
    const headType = tsTypeOfTypeName(
      field.typeName,
      ir,
      ifaceName,
      new Set(),
      dt,
      integers,
      decimal,
    );
    const substMembers = membersByHead.get(field.qname) ?? [];
    // The field accepts any substitution-group member: the TS type is the
    // union of the member types and the head type (deduped).
    const types = [
      ...new Set([
        ...substMembers.map((m) =>
          tsTypeOfTypeName(m.typeName, ir, ifaceName, new Set(), dt, integers, decimal),
        ),
        headType,
      ]),
    ];
    type = types.join(" | ");
  } else if (
    resolvesToUnion(field.typeName, ir) ||
    resolvePrimitiveKind(field.typeName, ir, integers, decimal) === "decimalString"
  ) {
    type = tsTypeOfTypeName(field.typeName, ir, ifaceName, new Set(), dt, integers, decimal);
  } else if (resolveListItemType(field.typeName, ir) === undefined) {
    // Structured fixed values have no literal type; the base type it is.
    const st = dt ? structuredType(resolveBuiltinLocal(field.typeName, ir)) : undefined;
    if (st) {
      dt?.usedTypes.add(st.tsType);
      type = st.tsType;
    } else {
      type = typedLiteral(
        resolvePrimitiveKind(field.typeName, ir, integers, decimal),
        wsProcessLiteral(
          field.fixedValue,
          resolvePrimitiveKind(field.typeName, ir, integers, decimal) === "string"
            ? effectiveWhiteSpace(field.typeName, ir)
            : undefined,
        ),
      );
      if (type === "Infinity" || type === "-Infinity" || type === "NaN") {
        type = "number";
      }
    }
  } else {
    // List-typed fixed: the schema keeps the list type (the constraint is a
    // refine, not a literal), so the interface does too.
    type = tsTypeOfTypeName(field.typeName, ir, ifaceName, new Set(), dt, integers, decimal);
  }
  if (field.nillable) {
    type += " | null";
  }
  if (field.maxOccurs === "unbounded" || field.maxOccurs > 1) {
    type = tsArrayOf(type);
  }
  return type;
};

// One interface property line for a field, mirroring withCardinality:
// optionality from minOccurs/choice, [] from maxOccurs, null from nillable,
// literal types for fixed values. Attribute defaults make the zod output
// non-optional (.default() fills absence).
const tsFieldLine = (
  field: IrField,
  ir: XsdIr,
  ifaceName: ReadonlyMap<QName, string>,
  forceOptional: boolean,
  dt: { usedTypes: Set<string> } | undefined,
  integers: IntegersMode,
  decimal: DecimalMode,
  membersByHead: ReadonlyMap<QName, ElementDef[]>,
  polymorphicSlotType?: (field: IrField) => string | undefined,
): string => {
  let type: string;
  if (field.kind === "choice") {
    const choice = field.choiceArray;
    if (choice === undefined) {
      throw new Error("choice field without choice-array branch metadata");
    }
    const union = choice.branches
      .map(
        (branch) =>
          `{ ${JSON.stringify(branch.tag)}: ${tsTypeOfTypeName(
            branch.field.typeName,
            ir,
            ifaceName,
            new Set(),
            dt,
            integers,
            decimal,
          )} }`,
      )
      .join(" | ");
    type = field.maxOccurs === "unbounded" || field.maxOccurs > 1 ? tsArrayOf(union) : union;
    const props = field.minOccurs === 0 || forceOptional ? "?" : "";
    const optionalType = props === "?" ? " | undefined" : "";
    // The synthetic key (`choice`, `choice2`, …) says nothing about the
    // branches it holds, so name them in a doc comment above the property.
    const comment = formatJsDoc(
      `One of: ${choice.branches.map((branch) => branch.tag).join(", ")}`,
      2,
    );
    return `${comment}\n  ${JSON.stringify(toFieldKey(field))}${props}: ${type}${optionalType};`;
  }
  type = tsFieldValueType(
    field,
    ir,
    ifaceName,
    dt,
    integers,
    decimal,
    membersByHead,
    polymorphicSlotType,
  );
  const hasAttributeDefault =
    field.kind === "attribute" &&
    field.defaultValue !== undefined &&
    field.fixedValue === undefined;
  const optional = (field.minOccurs === 0 || forceOptional) && !hasAttributeDefault;
  // `.optional()` yields `T | undefined` at runtime; the interface must say so
  // too or `z.ZodType<Iface>` assignments fail under exactOptionalPropertyTypes.
  if (optional) {
    type += " | undefined";
  }
  const prop = `  ${JSON.stringify(toFieldKey(field))}${optional ? "?" : ""}: ${type};`;
  if (!field.description) {
    return prop;
  }
  return `${formatJsDoc(field.description, 2)}\n${prop}`;
};

/**
 * Build a `.register(xmlRegistry, …)` suffix with optional `.describe()`.
 * `metaExpr` is the full meta argument expression — an object literal or a
 * reference to a hoisted meta const.
 */
const registered = (
  expr: string,
  description: string | undefined,
  metaExpr: string,
  standalone = false,
): string =>
  standalone
    ? withDescription(expr, description)
    : `${withDescription(expr, description)}.register(xmlRegistry, ${metaExpr})`;

// Names TS forbids as interface identifiers (primitive/literal type keywords),
// plus the generated module's own imports — an interface named like an import
// would shadow it in type position.
// An XSD type named "boolean" or "any" gets a Type suffix instead. The suffix
// is applied silently (no warning, no comment in the generated file): unlike a
// name lost to a collision, the outcome is deterministic regardless of what
// else the schema declares, so there is nothing to explain.
// The importable helper names are derived from the tables that feed the
// import line (XSD_LEXICAL_VALIDATORS, XSD_STRUCTURED_TYPES), so a new helper
// is reserved automatically; the facet helpers and fixed imports have no such
// table and stay literal.
export const TS_TYPE_RESERVED = new Set([
  "any",
  "unknown",
  "never",
  "void",
  "undefined",
  "null",
  "string",
  "number",
  "boolean",
  "object",
  "symbol",
  "bigint",
  "true",
  "false",
  "this",
  "infer",
  "function",
  "intrinsic",
  "z",
  "xmlRegistry",
  "xsdTotalDigits",
  "coerceXmlValue",
  "xsdFractionDigits",
  "xsdPattern",
  "xsdDecimalLexical",
  "xsdOrderCompare",
  "XmlMeta",
  "XmlFieldMeta",
  "XmlChoiceMeta",
  ...XSD_LEXICAL_VALIDATORS.values(),
  ...[...XSD_STRUCTURED_TYPES.values()].flatMap((t) => [t.parseFn, t.writeFn, t.tsType]),
]);

export type UnenforcedConstructsSummary = {
  /** Constructs dropped entirely, e.g. [{ construct: "xs:key", count: 13 }]. */
  dropped: { construct: string; count: number }[];
  /** Constructs supported only partially, e.g. [{ construct: "mixed content", count: 2 }]. */
  weakened: { construct: string; count: number }[];
};

// Structured summary of the schema constructs the zod tier does not fully
// honor, empty when everything is covered. Shared by the CLI warning
// and the generated file's header comment so both stay in sync.
export const unenforcedConstructsSummary = (ir: XsdIr): UnenforcedConstructsSummary => {
  const entries = (counts: Record<string, number>): { construct: string; count: number }[] =>
    Object.entries(counts)
      .filter(([, count]) => count > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([construct, count]) => ({ construct, count }));
  return {
    dropped: entries(ir.unenforcedConstructs.dropped),
    weakened: entries(ir.unenforcedConstructs.weakened),
  };
};

const formatEntries = (entries: { construct: string; count: number }[]): string =>
  entries.map(({ construct, count }) => `${construct} (${count})`).join(", ");

// CLI stderr lines (without the "warning: " prefix) and generated-file
// header comments for the unenforced constructs, derived from one summary.
export const unenforcedConstructsMessages = (ir: XsdIr): { cli: string[]; header: string[] } => {
  const summary = unenforcedConstructsSummary(ir);
  const cli: string[] = [];
  const header: string[] = [];
  if (summary.dropped.length > 0) {
    const list = formatEntries(summary.dropped);
    cli.push(
      `the zod tier does not enforce: ${list}; use xsd-to-zod/validate for full XSD conformance`,
    );
    header.push(
      `// Not enforced by these schemas: ${list} — validate with xsd-to-zod/validate for full XSD conformance.`,
    );
  }
  if (summary.weakened.length > 0) {
    const list = formatEntries(summary.weakened);
    cli.push(
      `the zod tier only partially preserves: ${list}; text is concatenated into "_text", its interleaving with child elements is lost on round-trip; use xsd-to-zod/validate for full XSD conformance`,
    );
    header.push(
      `// Only partially preserved: ${list} — mixed-content text is concatenated into "_text"; its interleaving with child elements is lost on round-trip.`,
    );
  }
  return { cli, header };
};

export type IrToZodOptions = {
  // Emit plain JavaScript (no TS type annotations or type-only imports) so the
  // output can be imported directly as .mjs. This is a compiler/language target
  // used by the CLI validate subcommand; it still emits the registry-backed
  // runtime output. Not combinable with a future registry-free target.
  js?: boolean;
  // "structured" parses the XSD date/time builtins into plain objects
  // (xsdDateTime.ts) via a transform after the lexical check; "string"
  // (default) keeps them as validated strings.
  datatypes?: "string" | "structured";
  // Where the xs:integer family (integer, long/unsignedLong and the
  // *Integer derivations) lands: "number" (default) keeps parsed values
  // JSON-serializable and is exact below 2^53; "bigint" is exact at any
  // magnitude but breaks JSON.stringify. Bounds beyond ±MAX_SAFE_INTEGER
  // (long/unsignedLong) are only enforced in "bigint" mode.
  integers?: "number" | "bigint";
  // Where xs:decimal lands: "number" (default) is float64, lossy beyond ~16
  // significant digits; "string" keeps the exact canonical decimal lexical.
  decimal?: "number" | "string";
  // Emit a self-contained module that imports only zod: registry metadata and
  // the XML runtime are gone, helper checks are inlined, and xs:choice is
  // enforced by generated refinements instead of parseXml.
  standalone?: boolean;
  // Emit eligible flat xs:choice groups as type-level xor unions and enforce
  // those groups in the schema's own refinement. Omitting it keeps optional
  // flat fields and runtime-walker-only choice validation.
  choiceTypes?: "xor";
};

export const irToZod = (
  irInput: XsdIr,
  opts?: IrToZodOptions,
): { schemas: string; warnings: string[] } => {
  const fieldKeyNaming = ergonomicAttributeKeys(irInput);
  const ir = fieldKeyNaming.ir;
  const structured = opts?.datatypes === "structured";
  const integers: IntegersMode = opts?.integers ?? "number";
  const decimal: DecimalMode = opts?.decimal ?? "number";
  const standalone = opts?.standalone === true;
  if (standalone && opts?.js === true) {
    throw new Xsd2ZodError(
      "standalone-js-unsupported",
      "standalone output inlines TypeScript helper code and cannot be combined with js mode",
    );
  }
  const schemaLines: string[] = [];
  const definedTypes = new Set<string>([
    ...Object.keys(ir.simpleTypes),
    ...Object.keys(ir.complexTypes),
  ]);
  const usage: FacetUsage = { totalDigits: false, fractionDigits: false };
  const usedHelpers = new Set<string>();
  const usedTypes = new Set<string>();
  const datatypeCtx = structured && !opts?.js ? { usedTypes } : undefined;
  // Merged lexical facets per emitted simple type (derivation-chain complete).
  const lexicalFacetsByType = new Map<QName, XmlLexicalFacets>();

  // Unique identifiers for the generated module, shared across value and type
  // space so an interface can never shadow a root export (public API of
  // generated modules — those names keep their historic shape).
  const exportNames = rootSchemaExportNames(ir.rootElements);
  const membersByHead = substitutionMembersByHead(ir);

  // Gates the runtime's post-parse identity pass: roots carry this flag when
  // the module declares any identity constraint, so constraint-free modules
  // pay nothing per parse.
  const moduleHasIdentity =
    Object.values(ir.elements).some((e) => (e.identityConstraints?.length ?? 0) > 0) ||
    Object.values(ir.complexTypes).some((t) =>
      t.fields.some((f) => (f.identityConstraints?.length ?? 0) > 0),
    );
  const standaloneIdentityWarning =
    "identity constraints (xs:key, xs:unique, xs:keyref) are not enforced without the XML runtime; use the default runtime-backed output when they matter";
  const standaloneSimpleContentXsiWarningMessage = standalone
    ? standaloneSimpleContentXsiWarning(ir)
    : undefined;

  // The identity pass understands collapsed wrapper slots and synthetic choice
  // arrays, so the shape does not depend on whether the module declares an
  // identity constraint.
  // Emitted fields per complex type: eligible repeated choices collapse their
  // branch fields into one synthetic "choice" field, placed where the first
  // branch sat so hand-built data serializes in content-model order.
  const choiceArrayEmission = new Map<QName, { choices: ChoiceArrayField[]; fields: IrField[] }>();
  const choiceArrayFor = (
    type: ComplexTypeDef,
  ): { choices: ChoiceArrayField[]; fields: IrField[] } => {
    const cached = choiceArrayEmission.get(type.name);
    if (cached !== undefined) {
      return cached;
    }
    const base = dedupeEmissionFields(type);
    const groups = ergonomicChoiceGroups(type, ir);
    let built: { choices: ChoiceArrayField[]; fields: IrField[] };
    if (groups.length === 0) {
      built = { choices: [], fields: base };
    } else {
      const usedKeys = new Set(base.map((field) => toFieldKey(field)));
      const choices: ChoiceArrayField[] = groups.map((group) => {
        let key = "choice";
        let suffix = 2;
        while (usedKeys.has(key)) {
          key = `choice${suffix}`;
          suffix += 1;
        }
        usedKeys.add(key);
        return { group: group.group, key, branches: group.branches };
      });
      const branchToChoice = new Map<string, ChoiceArrayField>();
      for (const choice of choices) {
        for (const branch of choice.branches) {
          branchToChoice.set(toFieldKey(branch.field), choice);
        }
      }
      const fields: IrField[] = [];
      const placed = new Set<string>();
      for (const field of base) {
        const choice = branchToChoice.get(toFieldKey(field));
        if (choice === undefined) {
          fields.push(field);
          continue;
        }
        if (placed.has(choice.key)) {
          continue;
        }
        placed.add(choice.key);
        const card = type.choiceGroups?.[choice.group];
        const required = choiceFlags(type, choice.group).required;
        fields.push({
          kind: "choice",
          qname: "{}" as QName,
          typeName: ANY_TYPE_QNAME,
          minOccurs: required ? (card?.minOccurs ?? 1) : 0,
          maxOccurs: card?.maxOccurs ?? "unbounded",
          fieldKey: choice.key,
          choiceArray: choice,
        });
      }
      built = { choices, fields };
      if (fields.length === 0) {
        throw new Error(`Repeated-choice emission lost every field of ${type.name}`);
      }
    }
    choiceArrayEmission.set(type.name, built);
    return built;
  };
  const emissionFields = (type: ComplexTypeDef): IrField[] => choiceArrayFor(type).fields;
  const choiceArraysFor = (type: ComplexTypeDef): ChoiceArrayField[] =>
    choiceArrayFor(type).choices;

  // xsi:type polymorphism. variantSets maps a polymorphic declared type
  // (abstract, or with known derived types) to [declared, ...derivedClosure].
  // familyTypes is every type appearing in any variant set — those get an
  // eager object const (the discriminatedUnion options must be real object
  // schemas) plus a variant const extended with the xsiType discriminant.
  const derivedIndex = derivationIndex(ir);
  const derivedTypeNames = new Set<QName>([...derivedIndex.values()].flat());
  const variantSets = new Map<QName, QName[]>();
  for (const type of Object.values(ir.complexTypes)) {
    const closure = derivedClosure(type.name, derivedIndex);
    if (closure.length > 0) {
      variantSets.set(type.name, [type.name, ...closure]);
    }
  }
  const familyTypes = new Set<QName>([...variantSets.values()].flat());
  const standaloneHelperNames = standalone
    ? new Set(standaloneHelperExportNames())
    : new Set<string>();
  const usedNames = new Set<string>([...exportNames.values(), ...standaloneHelperNames]);
  const reservedTypeNames = standalone
    ? new Set([...TS_TYPE_RESERVED, ...standaloneHelperNames])
    : TS_TYPE_RESERVED;
  const alloc = (base: string): string => {
    let name = base;
    let n = 2;
    while (usedNames.has(name)) {
      name = `${base}${n}`;
      n += 1;
    }
    usedNames.add(name);
    return name;
  };
  const constName = new Map<QName, string>();
  const ifaceName = new Map<QName, string>();
  // Built once the naming maps exist; every primitiveToZod call site shares
  // it. The sets inside stay live references, so later registrations are
  // visible to subsequent emissions.
  const primitiveCtx: PrimitiveEmitCtx = {
    definedTypes,
    constName,
    usedHelpers,
    structured,
    integers,
    decimal,
    datatypeCtx,
    identityMode: moduleHasIdentity,
    standalone,
  };
  const sortedSimpleTypes = sortSimpleTypes(ir);

  // A global element lends its inline anonymous type the bare element
  // name: `anonymous_Library_Type` emits `Library`. The parser mints one
  // synthetic QName per inline occurrence, so ownership is 1:1 in practice;
  // a type referenced by several elements keeps no owner and only drops the
  // prefix instead of borrowing one element's name.
  const ownerElementLocalByType = new Map<QName, string>();
  {
    const ownerCount = new Map<QName, number>();
    for (const el of Object.values(ir.elements)) {
      ownerCount.set(el.typeName, (ownerCount.get(el.typeName) ?? 0) + 1);
      if (!ownerElementLocalByType.has(el.typeName)) {
        ownerElementLocalByType.set(el.typeName, clarkToLocal(el.name));
      }
    }
    for (const [typeName, count] of ownerCount) {
      if (count > 1) {
        ownerElementLocalByType.delete(typeName);
      }
    }
  }

  // Anonymous synthetic types (`anonymous_…`) emit friendly names: the owning
  // element's bare name, otherwise the synthetic name minus the prefix. On a
  // collision with an already-claimed identifier the anonymous type keeps its
  // synthetic name — the named declaration always wins — and the fallback is
  // reported as a warning plus a comment at the emitted type.
  const namingFallbacks = new Map<QName, { wanted: string; kept: string }>();
  const wantedFriendlyBase = (qname: QName): string | undefined => {
    const local = clarkToLocal(qname);
    if (!local.startsWith("anonymous_")) {
      return undefined;
    }
    const owner = ownerElementLocalByType.get(qname);
    return sanitizeIdentifier(owner ?? local.slice("anonymous_".length));
  };
  const claimedFriendlyBase = new Map<QName, string>();
  const effectiveBaseLocal = (qname: QName): string =>
    claimedFriendlyBase.get(qname) ?? sanitizeIdentifier(clarkToLocal(qname));
  const allocNamedType = (qname: QName, withIface: boolean): void => {
    const local = sanitizeIdentifier(clarkToLocal(qname));
    constName.set(qname, alloc(`${local}Schema`));
    if (withIface) {
      ifaceName.set(qname, alloc(reservedTypeNames.has(local) ? `${local}Type` : local));
    }
  };
  const allocAnonymousType = (qname: QName, base: string, withIface: boolean): void => {
    // Element-owned consts take a Type infix: the bare `${base}Schema` shape
    // is the element's own root export.
    const constCandidate = ownerElementLocalByType.has(qname)
      ? `${base}TypeSchema`
      : `${base}Schema`;
    const ifaceCandidate = reservedTypeNames.has(base) ? `${base}Type` : base;
    if (usedNames.has(constCandidate) || (withIface && usedNames.has(ifaceCandidate))) {
      const kept = sanitizeIdentifier(clarkToLocal(qname));
      namingFallbacks.set(qname, { wanted: base, kept });
      allocNamedType(qname, withIface);
      return;
    }
    claimedFriendlyBase.set(qname, base);
    constName.set(qname, alloc(constCandidate));
    if (withIface) {
      ifaceName.set(qname, alloc(ifaceCandidate));
    }
  };

  // Named types allocate first so they win every collision with a friendly
  // anonymous name; anonymous types follow in a second pass.
  const namedTypes: { name: QName; withIface: boolean }[] = [
    ...sortedSimpleTypes.map((t) => ({ name: t.name, withIface: false as const })),
    ...Object.values(ir.complexTypes).map((t) => ({ name: t.name, withIface: true as const })),
  ];
  for (const t of namedTypes) {
    if (wantedFriendlyBase(t.name) === undefined) {
      allocNamedType(t.name, t.withIface);
    }
  }
  for (const t of namedTypes) {
    const base = wantedFriendlyBase(t.name);
    if (base !== undefined) {
      allocAnonymousType(t.name, base, t.withIface);
    }
  }
  // Auxiliary consts for polymorphic families: the eager object (variant
  // option source), the xsiType-carrying variant, and the union per
  // polymorphic declared type.
  const objectConstName = new Map<QName, string>();
  const variantConstName = new Map<QName, string>();
  const declaredVariantConstName = new Map<QName, string>();
  const unionConstName = new Map<QName, string>();
  // Unions referenced by a polymorphic slot or root. A declared type that is
  // only a family head in the derivation graph (never used polymorphically)
  // would otherwise emit an unused union const.
  const usedVariantUnions = new Set<QName>();
  const allocFamilyAux = (name: QName): void => {
    const local = effectiveBaseLocal(name);
    objectConstName.set(name, alloc(`${local}ObjectSchema`));
    if (derivedTypeNames.has(name)) {
      variantConstName.set(name, alloc(`${local}VariantSchema`));
    }
  };
  const allocFamilyUnions = (name: QName): void => {
    const local = effectiveBaseLocal(name);
    declaredVariantConstName.set(name, alloc(`${local}DeclaredVariantSchema`));
    unionConstName.set(name, alloc(`${local}VariantsSchema`));
  };
  // Named families reserve their auxiliary names before anonymous types
  // allocate, so an anonymous friendly name also loses to a named family's
  // auxiliary const. Anonymous auxiliaries follow once their bases are set.
  // `alloc` suffixes on any residual clash, so every emitted name stays unique.
  for (const name of familyTypes) {
    if (wantedFriendlyBase(name) === undefined) {
      allocFamilyAux(name);
    }
  }
  for (const name of variantSets.keys()) {
    if (wantedFriendlyBase(name) === undefined) {
      allocFamilyUnions(name);
    }
  }
  for (const name of familyTypes) {
    if (wantedFriendlyBase(name) !== undefined) {
      allocFamilyAux(name);
    }
  }
  for (const name of variantSets.keys()) {
    if (wantedFriendlyBase(name) !== undefined) {
      allocFamilyUnions(name);
    }
  }
  // Hoisted registry metadata: extension-derived types repeat their base
  // type's fields entries verbatim (extension prepends the merged base
  // fields), and a polymorphic family type registers the same meta on up to
  // three consts (named, xsiType variant, declared variant). Shared blocks
  // become named consts referenced from each site; the runtime only reads
  // registry meta, so sharing the objects changes nothing.
  const hoistedMetaLines = new Map<QName, string[]>();
  const metaBodyByType = new Map<QName, string>();
  const metaConstByType = new Map<QName, string>();
  // Complex simpleContent derivations are a property of the declared type, not
  // the field. Hoist one array per declared type and reference it from every
  // simple slot instead of repeating the list in each field's meta.
  const complexXsiExprByType = new Map<QName, string | null>();
  const complexXsiLines: string[] = [];
  const complexXsiExprFor = (typeName: QName): string | undefined => {
    if (standalone) {
      return undefined;
    }
    const cached = complexXsiExprByType.get(typeName);
    if (cached !== undefined) {
      return cached === null ? undefined : cached;
    }
    const complexTypes = derivedComplexTypes(typeName, ir);
    if (complexTypes.length === 0) {
      complexXsiExprByType.set(typeName, null);
      return undefined;
    }
    const name = alloc(`${effectiveBaseLocal(typeName)}ComplexXsiTypes`);
    complexXsiExprByType.set(typeName, name);
    let annotation = "";
    if (opts?.js !== true) {
      usedTypes.add("QName");
      annotation = ": QName[]";
    }
    complexXsiLines.push(`const ${name}${annotation} = ${JSON.stringify(complexTypes)};`);
    return name;
  };
  // Hoisted consts are annotated in TS mode: a standalone object literal
  // widens (kind: string) without the contextual type .register() provides.
  const metaConstAnnotation = (typeName: "XmlMeta" | "XmlFieldMeta" | "XmlChoiceMeta"): string => {
    if (opts?.js || standalone) {
      return "";
    }
    usedTypes.add(typeName);
    return typeName === "XmlMeta" ? ": XmlMeta" : `: { [key: string]: ${typeName} }`;
  };
  const metaGroupAnnotation = (): string => {
    if (opts?.js || standalone) {
      return "";
    }
    usedTypes.add("XmlChoiceMeta");
    return ": XmlChoiceMeta";
  };
  // Hoisting invariants: every complex type owns a meta body and a hoisted
  // lines slot; every family member owns a meta const. Fail loudly — a
  // silent fallback here would emit broken modules or drop registry meta.
  const hoistedLinesFor = (typeName: QName): string[] => {
    const lines = hoistedMetaLines.get(typeName);
    if (lines === undefined) {
      throw new Error(`Missing hoisted metadata slot for type ${typeName}`);
    }
    return lines;
  };
  const metaBodyFor = (typeName: QName): string => {
    const body = metaBodyByType.get(typeName);
    if (body === undefined) {
      throw new Error(`Missing hoisted meta body for type ${typeName}`);
    }
    return body;
  };
  const metaConstFor = (typeName: QName): string => {
    const metaConst = metaConstByType.get(typeName);
    if (metaConst === undefined) {
      throw new Error(`Missing hoisted meta const for family type ${typeName}`);
    }
    return metaConst;
  };
  const standaloneChoicesByType = new Map<QName, string>();
  const choicesBodyByType = new Map<QName, string>();
  {
    const fieldsEntriesByType = new Map<QName, string[]>();
    for (const t of Object.values(ir.complexTypes)) {
      const choiceArrays = choiceArraysFor(t);
      const { fieldsEntries, choicesBody } = fieldsMetaFor(
        t,
        emissionFields(t),
        ir,
        structured,
        integers,
        decimal,
        membersByHead,
        new Set(choiceArrays.map((choice) => choice.group)),
        complexXsiExprFor,
      );
      fieldsEntriesByType.set(t.name, fieldsEntries);
      if (choicesBody !== undefined) {
        choicesBodyByType.set(t.name, choicesBody);
      }
      hoistedMetaLines.set(t.name, []);
    }
    // Fields sharing: a type whose entries begin with an earlier type's whole
    // entries list references that type's hoisted fields const — directly
    // when equal, via spread when extended.
    const fieldsConstByType = new Map<QName, string>();
    const fieldsExprByType = new Map<QName, string>();
    const processed: QName[] = [];
    for (const t of Object.values(ir.complexTypes)) {
      const entries = fieldsEntriesByType.get(t.name) ?? [];
      if (standalone) {
        fieldsExprByType.set(t.name, `{ ${entries.join(", ")} }`);
        processed.push(t.name);
        continue;
      }
      let best: QName | undefined;
      let bestLength = 1; // sharing a single entry doesn't pay for its const
      for (const prev of processed) {
        const prevEntries = fieldsEntriesByType.get(prev) ?? [];
        if (prevEntries.length <= bestLength || prevEntries.length > entries.length) {
          continue;
        }
        if (prevEntries.every((entry, i) => entry === entries[i])) {
          best = prev;
          bestLength = prevEntries.length;
        }
      }
      if (best === undefined) {
        fieldsExprByType.set(t.name, `{ ${entries.join(", ")} }`);
      } else {
        let fieldsConst = fieldsConstByType.get(best);
        if (fieldsConst === undefined) {
          fieldsConst = alloc(`${effectiveBaseLocal(best)}Fields`);
          fieldsConstByType.set(best, fieldsConst);
          const baseExpr = fieldsExprByType.get(best);
          if (baseExpr === undefined) {
            throw new Error(`Missing fields expression for base type ${best}`);
          }
          hoistedLinesFor(best).push(
            `const ${fieldsConst}${metaConstAnnotation("XmlFieldMeta")} = ${baseExpr};`,
          );
        }
        const rest = entries.slice(bestLength);
        fieldsExprByType.set(
          t.name,
          rest.length === 0 ? fieldsConst : `{ ...${fieldsConst}, ${rest.join(", ")} }`,
        );
      }
      processed.push(t.name);
    }
    // Choices sharing: extension chains repeat whole groups, so hoist a group
    // body used by two or more types, then let a type with a shared top-level
    // map spread its base map instead of repeating the prefix.
    const parsedChoices = new Map<QName, Array<readonly [string, string]>>();
    const groupUseCount = new Map<string, number>();
    for (const t of Object.values(ir.complexTypes)) {
      const body = choicesBodyByType.get(t.name);
      if (body === undefined) {
        continue;
      }
      const groups = JSON.parse(body) as Record<string, XmlChoiceMeta>;
      const entries = Object.entries(groups).map(
        ([id, value]) => [id, JSON.stringify(value)] as const,
      );
      parsedChoices.set(t.name, entries);
      for (const [, groupBody] of entries) {
        groupUseCount.set(groupBody, (groupUseCount.get(groupBody) ?? 0) + 1);
      }
    }
    const groupConstByBody = new Map<string, string>();
    const choiceEntriesByType = new Map<QName, string[]>();
    const groupSharedByType = new Set<QName>();
    for (const t of Object.values(ir.complexTypes)) {
      const groups = parsedChoices.get(t.name);
      if (groups === undefined) {
        continue;
      }
      choiceEntriesByType.set(
        t.name,
        groups.map(([id, groupBody]) => {
          if ((groupUseCount.get(groupBody) ?? 0) < 2) {
            return `${JSON.stringify(id)}: ${groupBody}`;
          }
          groupSharedByType.add(t.name);
          let groupConst = groupConstByBody.get(groupBody);
          if (groupConst === undefined) {
            const suffix = id.replace(/[^A-Za-z0-9_]/g, "_");
            groupConst = alloc(`${effectiveBaseLocal(t.name)}Choice${suffix}`);
            groupConstByBody.set(groupBody, groupConst);
            hoistedLinesFor(t.name).push(
              `const ${groupConst}${metaGroupAnnotation()} = ${groupBody};`,
            );
          }
          return `${JSON.stringify(id)}: ${groupConst}`;
        }),
      );
    }
    const choicesConstByType = new Map<QName, string>();
    const choicesExprByType = new Map<QName, string>();
    const choicesProcessed: QName[] = [];
    for (const t of Object.values(ir.complexTypes)) {
      const entries = choiceEntriesByType.get(t.name);
      if (entries === undefined) {
        continue;
      }
      let best: QName | undefined;
      let bestLength = 0;
      for (const prev of choicesProcessed) {
        const prevEntries = choiceEntriesByType.get(prev) ?? [];
        if (prevEntries.length === 0 || prevEntries.length > entries.length) {
          continue;
        }
        if (prevEntries.length <= bestLength) {
          continue;
        }
        if (prevEntries.every((entry, i) => entry === entries[i])) {
          best = prev;
          bestLength = prevEntries.length;
        }
      }
      if (best === undefined) {
        // Keep the parser's exact serialization when no group was hoisted;
        // only reconstruction needs a fresh object literal.
        const raw = choicesBodyByType.get(t.name);
        choicesExprByType.set(
          t.name,
          !groupSharedByType.has(t.name) && raw !== undefined ? raw : `{ ${entries.join(", ")} }`,
        );
      } else {
        let choicesConst = choicesConstByType.get(best);
        if (choicesConst === undefined) {
          choicesConst = alloc(`${effectiveBaseLocal(best)}Choices`);
          choicesConstByType.set(best, choicesConst);
          const baseExpr = choicesExprByType.get(best);
          if (baseExpr === undefined) {
            throw new Error(`Missing choices expression for base type ${best}`);
          }
          hoistedLinesFor(best).push(
            `const ${choicesConst}${metaConstAnnotation("XmlChoiceMeta")} = ${baseExpr};`,
          );
        }
        const rest = entries.slice(bestLength);
        choicesExprByType.set(
          t.name,
          rest.length === 0 ? choicesConst : `{ ...${choicesConst}, ${rest.join(", ")} }`,
        );
      }
      choicesProcessed.push(t.name);
    }
    for (const t of Object.values(ir.complexTypes)) {
      const choicesExpr = choicesConstByType.get(t.name) ?? choicesExprByType.get(t.name);
      // A type whose fields were hoisted as a prefix source references its
      // own const rather than repeating the block inline.
      const ownExpr = fieldsExprByType.get(t.name);
      if (ownExpr === undefined) {
        throw new Error(`Missing fields expression for type ${t.name}`);
      }
      const fieldsExpr = fieldsConstByType.get(t.name) ?? ownExpr;
      const metaBody = `qname: ${JSON.stringify(t.name)}, fields: ${fieldsExpr}${choicesExpr === undefined ? "" : `, choices: ${choicesExpr}`}`;
      metaBodyByType.set(t.name, metaBody);
      if (familyTypes.has(t.name) && !standalone) {
        const metaConst = alloc(`${effectiveBaseLocal(t.name)}Meta`);
        metaConstByType.set(t.name, metaConst);
        hoistedLinesFor(t.name).push(
          `const ${metaConst}${metaConstAnnotation("XmlMeta")} = { ${metaBody} };`,
        );
      }
      const standaloneChoices = choicesConstByType.get(t.name) ?? choicesExprByType.get(t.name);
      if (standaloneChoices !== undefined) {
        standaloneChoicesByType.set(t.name, standaloneChoices);
      }
    }
  }

  // Comment at the affected type when a friendly name was lost to a
  // collision: the warning scrolls away, the comment lives with the artifact.
  const namingComment = (qname: QName): string => {
    const fallback = namingFallbacks.get(qname);
    return fallback === undefined
      ? ""
      : `// Friendly name "${fallback.wanted}" collides with another generated identifier; the synthetic "anonymous_" name is kept.\n`;
  };
  // Attribute keys that kept their "@" prefix because stripping it would shadow
  // a sibling field. The interface carries the note at the field; in js mode
  // (no interfaces) the type const carries it.
  const fieldKeyComments = new Map<IrField, string>();
  const typeKeyComments = new Map<QName, string[]>();
  for (const fallback of fieldKeyNaming?.fallbacks ?? []) {
    const local = clarkToLocal(fallback.field.qname);
    fieldKeyComments.set(
      fallback.field,
      `Attribute "${local}" keeps the "@" prefix: the bare key "${fallback.wanted}" is already taken in this type.`,
    );
    const comments = typeKeyComments.get(fallback.typeName) ?? [];
    comments.push(
      `Attribute "${local}" keeps the "@" prefix: the bare key "${fallback.wanted}" is already taken in this type.`,
    );
    typeKeyComments.set(fallback.typeName, comments);
  }
  const typeKeyComment = (qname: QName): string => {
    if (opts?.js !== true) {
      return "";
    }
    return (typeKeyComments.get(qname) ?? []).map((comment) => `// ${comment}\n`).join("");
  };
  const withNamingComment = (qname: QName, line: string): string =>
    `${namingComment(qname)}${typeKeyComment(qname)}${line}`;

  schemaLines.push("// AUTO-GENERATED — DO NOT EDIT");
  // The warning scrolls away; the comment lives with the artifact.
  schemaLines.push(...unenforcedConstructsMessages(ir).header);
  if (standalone && moduleHasIdentity) {
    schemaLines.push(`// [standalone] ${standaloneIdentityWarning}`);
  }
  if (standalone && standaloneSimpleContentXsiWarningMessage !== undefined) {
    schemaLines.push(`// [standalone] ${standaloneSimpleContentXsiWarningMessage}`);
  }
  const importLineIndex = schemaLines.length;
  schemaLines.push(""); // import line, filled in at the end once facet usage is known
  schemaLines.push(
    standalone
      ? "// Generator version stamp."
      : "// Generator version stamp — the runtime warns when its major version differs.",
    `export const generatedBy = "xsd-to-zod@${PACKAGE_VERSION}";`,
    "",
  );

  // Simple and complex types share the generated module's value namespace —
  // a qname collision would silently reference the wrong const. Fail loud.
  const claimedTypeNames = new Set<string>();
  const claimTypeName = (qname: string): void => {
    if (claimedTypeNames.has(qname)) {
      throw new Xsd2ZodError(
        "type-name-collision",
        `type name collision: ${qname} is declared as both a simpleType and a complexType`,
      );
    }
    claimedTypeNames.add(qname);
  };

  // TS type of a polymorphic slot: the declared type plus its derived types,
  // each intersected with its xsiType discriminant. The discriminant is
  // optional on family roots (parsed plain occurrences carry none) and
  // required on derived types (parsed derived values always carry it; a
  // mid-chain declared variant's .default() fills it for its own union).
  const tsVariantUnionType = (typeName: QName): string =>
    (variantSets.get(typeName) ?? [typeName])
      .map((variant) => {
        const iface = ifaceName.get(variant) ?? "unknown";
        const discriminant = JSON.stringify(variant);
        return derivedTypeNames.has(variant)
          ? `(${iface} & { "xsiType": ${discriminant} })`
          : `(${iface} & { "xsiType"?: ${discriminant} | undefined })`;
      })
      .join(" | ");

  // Polymorphic slot check, shared by the schema and the TS type emission. A
  // field that also references a substitution-group head keeps the
  // substitution union: tag-based member dispatch already covers it, and the
  // two mechanisms are not combined.
  const polymorphicVariants = (field: IrField): QName[] | undefined => {
    if (field.kind !== "element") {
      return undefined;
    }
    const variants = variantSets.get(field.typeName);
    if (variants === undefined) {
      return undefined;
    }
    const substMembers = membersByHead.get(field.qname);
    return substMembers === undefined || substMembers.length === 0 ? variants : undefined;
  };

  // Field value schema: the field's type, or — when the field references a
  // substitution-group head — a union of per-element options (head + all
  // members). Each option is a lazy wrapper registered with its element
  // qname (XmlMeta.substElement): the runtime matches the actual element tag
  // against these to read and serialize with the right type. Members come
  // first: they are the more specific types, so a validating member branch
  // is picked before the head's looser shape could strip member-only content.
  //
  // A polymorphic slot (xsi:type) instead references the discriminated union
  // of its declared type's variants. In eager context (family object consts,
  // evaluated at module init) every reference to a complex type or union
  // const is lazy-wrapped so declaration order and recursion cannot bite.
  const fieldTypeExpr = (field: IrField, eager: boolean): string => {
    if (field.kind === "choice") {
      const choice = field.choiceArray;
      if (choice === undefined) {
        throw new Error("choice field without choice-array branch metadata");
      }
      const items = choice.branches
        .map(
          (branch) =>
            `z.strictObject({ ${JSON.stringify(branch.tag)}: ${fieldTypeExpr(branch.field, eager)} })`,
        )
        .join(", ");
      let expr = `z.array(z.union([${items}]))`;
      if (field.minOccurs > 0) {
        expr += `.min(${field.minOccurs})`;
      }
      if (field.maxOccurs !== "unbounded") {
        expr += `.max(${field.maxOccurs})`;
      }
      if (field.minOccurs === 0) {
        expr += ".optional()";
      }
      return expr;
    }
    const variants = polymorphicVariants(field);
    if (variants !== undefined) {
      usedVariantUnions.add(field.typeName);
      const union = unionConstName.get(field.typeName) ?? "z.unknown()";
      if (!eager) {
        return union;
      }
      // The return-type annotation breaks circular type inference between
      // mutually recursive family object consts.
      return opts?.js
        ? `z.lazy(() => ${union})`
        : `z.lazy((): z.ZodType<${tsVariantUnionType(field.typeName)}> => ${union})`;
    }
    const wrapped =
      (membersByHead.get(field.qname)?.length ?? 0) === 0 ? wrapperTargetFor(field, ir) : undefined;
    if (wrapped !== undefined) {
      return primitiveToZod(wrapped.typeName, primitiveCtx);
    }
    const headExpr = primitiveToZod(field.typeName, primitiveCtx);
    const eagerHeadExpr =
      eager && ir.complexTypes[field.typeName] !== undefined && definedTypes.has(field.typeName)
        ? `z.lazy(() => ${headExpr})`
        : headExpr;
    const substMembers = membersByHead.get(field.qname);
    if (substMembers === undefined || substMembers.length === 0) {
      return eagerHeadExpr;
    }
    const option = (expr: string, qname: QName): string =>
      standalone
        ? `z.lazy(() => ${expr})`
        : `z.lazy(() => ${expr}).register(xmlRegistry, { substElement: ${JSON.stringify(qname)} })`;
    const options = [
      ...substMembers.map((m) => option(primitiveToZod(m.typeName, primitiveCtx), m.name)),
      option(headExpr, field.qname),
    ];
    return `z.union([${options.join(", ")}])`;
  };

  // One object-shape property. The synthetic repeated-choice field carries
  // its own array cardinality, so it bypasses withCardinality.
  const fieldPropExpr = (field: IrField, eager: boolean, forceOptional: boolean): string => {
    if (field.kind === "choice") {
      return withDescription(fieldTypeExpr(field, eager), field.description);
    }
    return withDescription(
      withCardinality(
        fieldTypeExpr(field, eager),
        field,
        ir,
        forceOptional,
        structured,
        usedHelpers,
        integers,
        decimal,
        standalone,
      ),
      field.description,
    );
  };

  // Object shape properties of a complex type, one emitted entry per field.
  // Eager mode is for the standalone object consts (their fields lazy-wrap
  // complex/union references); the main consts wrap their shape in z.lazy.
  const propEntryCache = new Map<string, string[]>();
  const objectPropEntries = (complexType: ComplexTypeDef, eager: boolean): string[] => {
    const cacheKey = `${complexType.name} ${eager ? "eager" : "lazy"}`;
    const cached = propEntryCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const multiBranch = choiceOptionalGroups(complexType);
    const entries = emissionFields(complexType).map(
      (field) =>
        `${JSON.stringify(toFieldKey(field))}: ${fieldPropExpr(
          field,
          eager,
          field.choiceGroup !== undefined && multiBranch.has(field.choiceGroup),
        )}`,
    );
    propEntryCache.set(cacheKey, entries);
    return entries;
  };
  const objectPropsExpr = (complexType: ComplexTypeDef, eager: boolean): string =>
    objectPropEntries(complexType, eager).join(", ");

  // Standalone output has no runtime to read the choice metadata, so the same
  // pure checker runs as a generated refinement. Registry-backed output keeps
  // the check in parseXml, where it can also see XML-level context.
  const standaloneChoiceCheck = (complexType: ComplexTypeDef): string => {
    if (!standalone) {
      return "";
    }
    const choices = standaloneChoicesByType.get(complexType.name);
    if (choices === undefined) {
      return "";
    }
    // standalone output is always TypeScript (standalone + js is rejected
    // above), so the checker's value parameter needs an explicit cast.
    return `.superRefine((val, ctx) => { for (const message of choiceGroupIssues(${choices}, (val as Record<string, unknown>))) { ctx.addIssue({ code: "custom", message }); } })`;
  };

  // Registry-backed xor types carry the same pure checker as a schema-level
  // refinement for their xor groups, so direct .parse() is as strict as
  // parseXml and z.infer matches runtime truth.
  const xorChoiceCheck = (complexType: ComplexTypeDef): string => {
    if (!xorEnabled || standalone) {
      return "";
    }
    const choices = xorMetaJsonByType.get(complexType.name);
    if (choices === undefined) {
      return "";
    }
    usedHelpers.add("choiceGroupIssues");
    return `.superRefine((val, ctx) => { for (const message of choiceGroupIssues(${choices}, (val as Record<string, unknown>))) { ctx.addIssue({ code: "custom", message }); } })`;
  };
  const choiceCheckFor = (complexType: ComplexTypeDef): string =>
    standalone ? standaloneChoiceCheck(complexType) : xorChoiceCheck(complexType);

  // Which extension-derived types can emit `.extend({ own props })` over the
  // base shape. The merge flattens extension into one field list, so prove
  // the derived list is exactly the base list plus own fields: property
  // expressions equal on the shared prefix, own keys disjoint, and the same
  // unknown-key policy. Anything else keeps the flattened object shape.
  const extendableBase = new Map<QName, QName>();
  for (const type of Object.values(ir.complexTypes)) {
    const baseName = type.baseType;
    if (baseName === undefined || baseName === type.name) {
      continue;
    }
    const base = ir.complexTypes[baseName];
    if (base === undefined) {
      continue;
    }
    const baseLoose = (base.wildcards?.length ?? 0) > 0;
    const derivedLoose = (type.wildcards?.length ?? 0) > 0;
    if (baseLoose !== derivedLoose) {
      continue;
    }
    const baseEntries = objectPropEntries(base, true);
    const derivedEntries = objectPropEntries(type, true);
    if (baseEntries.length === 0 || baseEntries.length > derivedEntries.length) {
      continue;
    }
    if (!baseEntries.every((entry, i) => entry === derivedEntries[i])) {
      continue;
    }
    const baseKeys = new Set(emissionFields(base).map(toFieldKey));
    const ownFields = emissionFields(type).slice(baseEntries.length);
    if (ownFields.some((field) => baseKeys.has(toFieldKey(field)))) {
      continue;
    }
    extendableBase.set(type.name, baseName);
  }
  // Only types in an accepted extension chain need a standalone shape const.
  const shapeTypeNames = new Set<QName>();
  for (const [derived, base] of extendableBase) {
    shapeTypeNames.add(derived);
    shapeTypeNames.add(base);
  }
  for (const type of Object.values(ir.complexTypes)) {
    if (shapeTypeNames.has(type.name) && !objectConstName.has(type.name)) {
      objectConstName.set(type.name, alloc(`${effectiveBaseLocal(type.name)}ObjectSchema`));
    }
  }

  // Shape consts are emitted before the lazy wrappers, so a base shape must
  // initialize before the derived shape that extends it.
  const shapeOrder: QName[] = [];
  const shapeVisited = new Set<QName>();
  const visitShape = (name: QName): void => {
    if (shapeVisited.has(name)) {
      return;
    }
    shapeVisited.add(name);
    const baseName = extendableBase.get(name);
    if (baseName !== undefined) {
      visitShape(baseName);
    }
    shapeOrder.push(name);
  };
  for (const type of Object.values(ir.complexTypes)) {
    if (shapeTypeNames.has(type.name)) {
      visitShape(type.name);
    }
  }

  // Inference dependency graph between complex-type consts: an edge A → B
  // means A's emitted expression references B's schema const with no explicit
  // type annotation in between (direct reference or unannotated z.lazy), so
  // TS must infer B before A. Types on a cycle keep the z.ZodType<Interface>
  // annotation — it breaks the circular inference. Every other const infers
  // freely, keeping its z.input precise (defaults, optionals).
  const recursiveTypes = new Set<QName>();
  {
    const typeRefDeps = (typeName: QName): QName[] =>
      ir.complexTypes[typeName] !== undefined && definedTypes.has(typeName) ? [typeName] : [];
    const directDeps = (name: QName): Set<QName> => {
      const out = new Set<QName>();
      const seen = new Set<string>();
      // The main const of a family member lazily references its eager object
      // const; non-family consts inline their (non-eager) props. Polymorphic
      // slots reference the variant-union const, which reaches every variant's
      // eager object const; in eager context those slots carry an explicit
      // return-type annotation — an inference boundary, so no edge.
      const addFields = (typeName: QName, eager: boolean): void => {
        if (seen.has(`${typeName} ${eager}`)) {
          return;
        }
        seen.add(`${typeName} ${eager}`);
        const def = ir.complexTypes[typeName];
        if (def === undefined) {
          return;
        }
        for (const field of emissionFields(def)) {
          if (field.kind === "choice") {
            for (const branch of field.choiceArray?.branches ?? []) {
              for (const dep of typeRefDeps(branch.field.typeName)) {
                out.add(dep);
              }
            }
            continue;
          }
          const variants = polymorphicVariants(field);
          if (variants !== undefined) {
            if (!eager) {
              for (const variant of variants) {
                addFields(variant, true);
              }
            }
            continue;
          }
          for (const dep of typeRefDeps(field.typeName)) {
            out.add(dep);
          }
          for (const member of membersByHead.get(field.qname) ?? []) {
            for (const dep of typeRefDeps(member.typeName)) {
              out.add(dep);
            }
          }
        }
      };
      addFields(name, familyTypes.has(name));
      return out;
    };
    const depsByType = new Map<QName, Set<QName>>();
    for (const complexType of Object.values(ir.complexTypes)) {
      depsByType.set(complexType.name, directDeps(complexType.name));
    }
    for (const name of depsByType.keys()) {
      const stack = [...(depsByType.get(name) ?? [])];
      const reached = new Set<QName>();
      while (stack.length > 0) {
        const current = stack.pop() as QName;
        if (current === name) {
          recursiveTypes.add(name);
          break;
        }
        if (reached.has(current)) {
          continue;
        }
        reached.add(current);
        stack.push(...(depsByType.get(current) ?? []));
      }
    }
  }

  // Choice xor narrowing (choiceTypes: "xor"): eligible flat choices become
  // type-level unions and gain a schema-level refinement enforcing the same
  // rule the parseXml walker checks. Derive both from the emitted choice
  // metadata and choiceBranchMap so type, schema and walker cannot drift.
  const xorEnabled = opts?.choiceTypes === "xor" && opts?.js !== true;
  type XorBranchPlan = { key: string; field: IrField };
  type XorGroupPlan = {
    group: string;
    required: boolean;
    branches: XorBranchPlan[];
  };
  type XorTypePlan = { groups: XorGroupPlan[] };
  const xorPlanByType = new Map<QName, XorTypePlan>();
  const xorMetaJsonByType = new Map<QName, string>();
  const choiceTypeWarnings: string[] = [];
  const choiceTypeComments = new Map<QName, string[]>();
  if (xorEnabled) {
    for (const complexType of Object.values(ir.complexTypes)) {
      const groups = multiBranchGroups(complexType);
      if (groups.size === 0) {
        continue;
      }
      const choicesBody = choicesBodyByType.get(complexType.name);
      const metaMap =
        choicesBody === undefined
          ? ({} as Record<string, XmlChoiceMeta>)
          : (JSON.parse(choicesBody) as Record<string, XmlChoiceMeta>);
      const fields = emissionFields(complexType);
      const fieldSet = new Set(fields);
      const planned: XorGroupPlan[] = [];
      for (const group of groups) {
        const branchMap = choiceBranchMap(complexType, group);
        const flags = choiceFlags(complexType, group);
        let reason: string | undefined;
        if (recursiveTypes.has(complexType.name)) {
          reason = "recursive type";
        } else if (flags.repeated) {
          reason = "repeated choice";
        } else if ((complexType.wildcards ?? []).some((w) => w.choiceGroup === group)) {
          reason = "wildcard branch";
        } else if (
          complexType.choiceGroupGuards?.[group] !== undefined ||
          Object.values(complexType.choiceGroupGuards ?? {}).some((g) => g.group === group)
        ) {
          reason = "nested choice group";
        } else if (branchMap.size > 6) {
          reason = `${branchMap.size} branches exceed the cap of 6`;
        } else {
          const branches: XorBranchPlan[] = [];
          const seenKeys = new Set<string>();
          for (const [, branchFields] of branchMap) {
            if (branchFields.length !== 1) {
              reason = "branch is not a single element field";
              break;
            }
            const field = branchFields[0] as IrField;
            if (!fieldSet.has(field)) {
              reason = "branch field is merged with another field";
              break;
            }
            const key = toFieldKey(field);
            if (seenKeys.has(key)) {
              reason = "duplicate branch keys";
              break;
            }
            seenKeys.add(key);
            branches.push({ key, field });
          }
          if (reason === undefined) {
            planned.push({ group, required: flags.required, branches });
            continue;
          }
        }
        choiceTypeWarnings.push(
          `[choice-types] ${complexType.name}: choice group ${group} is not xor-narrowed (${reason}); keeping the default shape`,
        );
        const comments = choiceTypeComments.get(complexType.name) ?? [];
        comments.push(`choice group ${group} is not xor-narrowed: ${reason}.`);
        choiceTypeComments.set(complexType.name, comments);
      }
      if (planned.length > 0) {
        xorPlanByType.set(complexType.name, { groups: planned });
        const checkMeta: Record<string, XmlChoiceMeta> = {};
        for (const plan of planned) {
          const meta = metaMap[plan.group];
          if (meta !== undefined) {
            checkMeta[plan.group] = meta;
          }
        }
        if (Object.keys(checkMeta).length > 0) {
          xorMetaJsonByType.set(complexType.name, JSON.stringify(checkMeta));
        }
      }
    }
  }
  const xorRawNameByType = new Map<QName, string>();
  for (const name of xorPlanByType.keys()) {
    const schemaName = constName.get(name);
    if (schemaName === undefined) {
      throw new Error(`Missing schema const name for xor type ${name}`);
    }
    xorRawNameByType.set(name, alloc(`${schemaName}Raw`));
  }
  // An extension-derived xor type reuses its xor base with an intersection so
  // it does not repeat the narrowed branch union.
  const xorBaseFor = new Map<QName, QName>();
  if (xorEnabled) {
    for (const complexType of Object.values(ir.complexTypes)) {
      if (!xorPlanByType.has(complexType.name)) {
        continue;
      }
      const baseName = complexType.baseType;
      if (
        baseName === undefined ||
        baseName === complexType.name ||
        !xorPlanByType.has(baseName) ||
        !ifaceName.has(baseName)
      ) {
        continue;
      }
      const base = ir.complexTypes[baseName];
      if (base === undefined) {
        continue;
      }
      const baseFields = emissionFields(base);
      const derivedFields = emissionFields(complexType);
      if (baseFields.length === 0 || baseFields.length > derivedFields.length) {
        continue;
      }
      if (
        !baseFields.every((field, i) => toFieldKey(field) === toFieldKey(derivedFields[i] ?? field))
      ) {
        continue;
      }
      const baseKeys = new Set(baseFields.map(toFieldKey));
      const ownFields = derivedFields.slice(baseFields.length);
      if (ownFields.some((field) => baseKeys.has(toFieldKey(field)))) {
        continue;
      }
      xorBaseFor.set(complexType.name, baseName);
    }
  }

  // Interfaces first: exported so consumers can name the inferred types, and
  // the const annotations below refer to them. js mode has no type level.
  // Each interface is paired with an input alias for hand-building data:
  // the In shape makes defaulted/optional fields optional at construction.
  // Recursive types keep their const annotation (circular inference), which
  // erases the input side — no alias is emitted for them rather than one
  // that degrades to unknown.
  const inputAliasNameByType = new Map<QName, string>();
  if (!opts?.js) {
    const ifaceLineCache = new Map<QName, string[]>();
    const ifaceFieldLines = (complexType: ComplexTypeDef): string[] => {
      const cached = ifaceLineCache.get(complexType.name);
      if (cached !== undefined) {
        return cached;
      }
      const multiBranch = choiceOptionalGroups(complexType);
      const lines = emissionFields(complexType).map((field) =>
        tsFieldLine(
          field,
          ir,
          ifaceName,
          field.choiceGroup !== undefined && multiBranch.has(field.choiceGroup),
          datatypeCtx,
          integers,
          decimal,
          membersByHead,
          (f) =>
            polymorphicVariants(f) === undefined ? undefined : tsVariantUnionType(f.typeName),
        ),
      );
      ifaceLineCache.set(complexType.name, lines);
      return lines;
    };
    // Same prefix proof as the object shapes: an extension-derived interface
    // can `extends` its base instead of repeating the inherited properties.
    // Xor types cannot be extended (their declaration is a union/intersection),
    // so they are excluded from this interface merge optimization.
    const interfaceBase = new Map<QName, QName>();
    for (const complexType of Object.values(ir.complexTypes)) {
      const baseName = complexType.baseType;
      if (baseName === undefined || baseName === complexType.name || !ifaceName.has(baseName)) {
        continue;
      }
      if (xorPlanByType.has(baseName) || xorPlanByType.has(complexType.name)) {
        continue;
      }
      const base = ir.complexTypes[baseName];
      if (base === undefined) {
        continue;
      }
      const baseLines = ifaceFieldLines(base);
      const derivedLines = ifaceFieldLines(complexType);
      if (baseLines.length === 0 || baseLines.length > derivedLines.length) {
        continue;
      }
      if (!baseLines.every((line, i) => line === derivedLines[i])) {
        continue;
      }
      const baseKeys = new Set(emissionFields(base).map(toFieldKey));
      const ownFields = emissionFields(complexType).slice(baseLines.length);
      if (ownFields.some((field) => baseKeys.has(toFieldKey(field)))) {
        continue;
      }
      interfaceBase.set(complexType.name, baseName);
    }
    const polymorphicTypeFor = (field: IrField): string | undefined =>
      polymorphicVariants(field) === undefined ? undefined : tsVariantUnionType(field.typeName);
    const xorTypeExpression = (complexType: ComplexTypeDef, plan: XorTypePlan): string => {
      const fields = emissionFields(complexType);
      const lines = ifaceFieldLines(complexType);
      const lineByField = new Map<IrField, string>();
      for (const [i, field] of fields.entries()) {
        lineByField.set(field, lines[i] ?? "");
      }
      const baseName = xorBaseFor.get(complexType.name);
      const baseFields =
        baseName === undefined ? [] : emissionFields(ir.complexTypes[baseName] as ComplexTypeDef);
      const baseFieldCount = baseFields.length;
      const ownFields = fields.slice(baseFieldCount);
      const ownFieldSet = new Set(ownFields);
      const xorFieldSet = new Set<IrField>();
      for (const group of plan.groups) {
        for (const branch of group.branches) {
          xorFieldSet.add(branch.field);
        }
      }
      const baseProps = ownFields.filter((field) => !xorFieldSet.has(field));
      const parts: string[] = [];
      if (baseProps.length > 0) {
        const props = baseProps
          .map((field) => {
            const line = lineByField.get(field) ?? "";
            const comment = fieldKeyComments.get(field);
            return comment === undefined ? line : `  // ${comment}\n${line}`;
          })
          .join("\n");
        parts.push(`{\n${props}\n}`);
      }
      for (const group of plan.groups) {
        // Groups inherited whole from an xor base live in the base type.
        if (
          baseName !== undefined &&
          group.branches.every((branch) => !ownFieldSet.has(branch.field))
        ) {
          continue;
        }
        const variants: string[] = group.branches.map((branch) => {
          const valueType = tsFieldValueType(
            branch.field,
            ir,
            ifaceName,
            datatypeCtx,
            integers,
            decimal,
            membersByHead,
            polymorphicTypeFor,
          );
          const comment = fieldKeyComments.get(branch.field);
          const doc = branch.field.description ? `${formatJsDoc(branch.field.description)} ` : "";
          const props = [
            `${doc}${JSON.stringify(branch.key)}: ${valueType};`,
            ...group.branches
              .filter((other) => other.key !== branch.key)
              .map((other) => `${JSON.stringify(other.key)}?: never;`),
          ].join(" ");
          return `{ ${comment === undefined ? "" : `// ${comment}\n`}${props} }`;
        });
        if (!group.required) {
          variants.push(
            `{ ${group.branches.map((branch) => `${JSON.stringify(branch.key)}?: never`).join("; ")} }`,
          );
        }
        const unionBody = variants
          .map((variant, i) => `  ${variant}${i < variants.length - 1 ? " |" : ""}`)
          .join("\n");
        parts.push(`(\n${unionBody}\n)`);
      }
      if (parts.length === 0) {
        return baseName === undefined
          ? "Record<string, never>"
          : (ifaceName.get(baseName) ?? "unknown");
      }
      if (baseName === undefined) {
        return parts.join(" & ");
      }
      return `${ifaceName.get(baseName) ?? "unknown"} & ${parts.join(" & ")}`;
    };
    for (const complexType of Object.values(ir.complexTypes)) {
      claimTypeName(complexType.name);
      const baseName = interfaceBase.get(complexType.name);
      const base = baseName === undefined ? undefined : ir.complexTypes[baseName];
      const inherited =
        baseName === undefined || base === undefined ? 0 : emissionFields(base).length;
      const fields = emissionFields(complexType);
      const lines = ifaceFieldLines(complexType);
      const props = fields
        .slice(inherited)
        .map((field, i) => {
          const line = lines[inherited + i] ?? "";
          const comment = fieldKeyComments.get(field);
          return comment === undefined ? line : `  // ${comment}\n${line}`;
        })
        .join("\n");
      const baseHasWildcards = base !== undefined && (base.wildcards?.length ?? 0) > 0;
      const indexSignature =
        !baseHasWildcards && complexType.wildcards && complexType.wildcards.length > 0
          ? "\n  [key: string]: unknown;"
          : "";
      const jsDoc = complexType.description ? `${formatJsDoc(complexType.description, 0)}\n` : "";
      const choiceComments = (choiceTypeComments.get(complexType.name) ?? [])
        .map((comment) => `// ${comment}\n`)
        .join("");
      const iface = ifaceName.get(complexType.name);
      const inheritance = baseName === undefined ? "" : ` extends ${ifaceName.get(baseName)}`;
      const xorPlan = xorPlanByType.get(complexType.name);
      // Recursive consts keep the explicit z.ZodType annotation, which pins
      // z.input to unknown — emitting an In alias would lie about the shape,
      // so the alias is omitted with the reason recorded in the artifact.
      let inputAlias: string;
      if (recursiveTypes.has(complexType.name)) {
        inputAlias = `// No ${iface}In alias: ${iface}Schema keeps an explicit z.ZodType annotation to break circular inference, so z.input would degrade to unknown.`;
      } else {
        const inputAliasName = alloc(`${iface}In`);
        inputAliasNameByType.set(complexType.name, inputAliasName);
        const targetConst =
          xorRawNameByType.get(complexType.name) ?? constName.get(complexType.name);
        inputAlias = `export type ${inputAliasName} = z.input<typeof ${targetConst}>;`;
      }
      // Memberless declarations become aliases: an empty `interface` is
      // equivalent to its supertype (or an empty object), and linters reject
      // both forms in generated output.
      const declBody =
        xorPlan === undefined
          ? props.length === 0 && indexSignature.length === 0
            ? inheritance !== "" && baseName !== undefined
              ? `export type ${iface} = ${ifaceName.get(baseName)};`
              : `export type ${iface} = Record<string, never>;`
            : `export interface ${iface}${inheritance} {\n${props}${indexSignature}\n}`
          : `export type ${iface} = ${xorTypeExpression(complexType, xorPlan)};`;
      const declaration = `${jsDoc}${choiceComments}${declBody}`;
      schemaLines.push(withNamingComment(complexType.name, declaration), inputAlias);
    }
  }
  for (const simpleType of sortedSimpleTypes) {
    claimTypeName(simpleType.name);
    const descriptor = simpleTypeMeta(simpleType.name, ir);
    const descriptorMeta =
      descriptor === undefined || !needsSimpleMeta(descriptor, moduleHasIdentity)
        ? ""
        : `, simpleType: ${JSON.stringify(descriptor)}`;
    let expr: string;
    if (simpleType.kind === "list") {
      const itemExpr = primitiveToZod(simpleType.itemType, primitiveCtx);
      expr = `z.preprocess((v) => typeof v === "string" ? v.split(/[\\t\\n\\r ]+/).filter(Boolean) : v, z.array(${itemExpr}))`;
    } else if (simpleType.kind === "union") {
      const memberExprs = simpleType.memberTypes.map((mt) => primitiveToZod(mt, primitiveCtx));
      // Distinct member types can emit identical expressions (two
      // string-derived types both become z.string()) — z.union([A, A]) is A.
      const uniqueExprs = [...new Set(memberExprs)];
      expr =
        uniqueExprs.length === 1
          ? (uniqueExprs[0] ?? "z.unknown()")
          : `z.union([${uniqueExprs.join(", ")}])`;
    } else {
      const baseExpr = primitiveToZod(simpleType.baseType, primitiveCtx);
      const lexical: XmlLexicalFacets = {};
      expr = simpleType.facets
        ? withFacets(
            baseExpr,
            simpleType.facets,
            usage,
            resolvePrimitiveKind(simpleType.name, ir, integers, decimal),
            resolveBuiltinLocal(simpleType.name, ir),
            structured,
            usedHelpers,
            resolveBaseStructure(simpleType.baseType, ir),
            lexical,
          )
        : baseExpr;
      const merged = mergeLexicalFacets(lexicalFacetsByType.get(simpleType.baseType), lexical);
      if (merged !== undefined) {
        lexicalFacetsByType.set(simpleType.name, merged);
        // .register mutates its receiver's registry entry: register the meta
        // on a fresh clone so a derived type never clobbers its base's.
        expr = `z.clone(${expr})`;
        schemaLines.push(
          withNamingComment(
            simpleType.name,
            `export const ${constName.get(simpleType.name)} = ${registered(
              expr,
              simpleType.description,
              `{ qname: ${JSON.stringify(simpleType.name)}${descriptorMeta}, facets: ${JSON.stringify(merged)} }`,
              standalone,
            )};`,
          ),
        );
        continue;
      }
    }
    schemaLines.push(
      withNamingComment(
        simpleType.name,
        `export const ${constName.get(simpleType.name)} = ${registered(`z.lazy(() => ${expr})`, simpleType.description, `{ qname: ${JSON.stringify(simpleType.name)}${descriptorMeta} }`, standalone)};`,
      ),
    );
  }

  // Eager object consts for polymorphic families (discriminatedUnion options
  // must be object schemas) and for every type in an extension chain (a
  // derived shape extends its base shape). Their fields lazy-wrap complex and
  // union references, so declaration order and recursion cannot bite.
  const emittedShapes = new Set<QName>();
  const emitShape = (complexType: ComplexTypeDef): void => {
    emittedShapes.add(complexType.name);
    const baseName = extendableBase.get(complexType.name);
    if (baseName !== undefined) {
      const base = ir.complexTypes[baseName];
      if (base === undefined) {
        throw new Error(`Missing base shape type ${baseName}`);
      }
      const inherited = objectPropEntries(base, true).length;
      const ownProps = objectPropEntries(complexType, true).slice(inherited);
      const baseShape = objectConstName.get(baseName);
      schemaLines.push(
        ownProps.length === 0
          ? `const ${objectConstName.get(complexType.name)} = ${baseShape};`
          : `const ${objectConstName.get(complexType.name)} = ${baseShape}.extend({${ownProps.join(", ")}});`,
      );
      return;
    }
    const objectCtor =
      complexType.wildcards && complexType.wildcards.length > 0 ? "z.looseObject" : "z.object";
    schemaLines.push(
      `const ${objectConstName.get(complexType.name)} = ${objectCtor}({${objectPropsExpr(complexType, true)}});`,
    );
  };
  for (const name of shapeOrder) {
    const complexType = ir.complexTypes[name];
    if (complexType !== undefined) {
      emitShape(complexType);
    }
  }
  for (const complexType of Object.values(ir.complexTypes)) {
    if (familyTypes.has(complexType.name) && !emittedShapes.has(complexType.name)) {
      emitShape(complexType);
    }
  }

  const complexExportDecl = (
    complexType: ComplexTypeDef,
    expression: string,
    annotation: string,
  ): string => {
    const schemaName = constName.get(complexType.name);
    const rawName = xorRawNameByType.get(complexType.name);
    if (rawName === undefined) {
      return `export const ${schemaName}${annotation} = ${expression};`;
    }
    const iface = ifaceName.get(complexType.name) ?? "unknown";
    const inputName = inputAliasNameByType.get(complexType.name) ?? "unknown";
    return `const ${rawName} = ${expression};\nexport const ${schemaName} = ${rawName} as unknown as z.ZodType<${iface}, ${inputName}>;`;
  };
  for (const complexType of Object.values(ir.complexTypes)) {
    schemaLines.push(...hoistedLinesFor(complexType.name));
    const annotation =
      opts?.js || !recursiveTypes.has(complexType.name)
        ? ""
        : `: z.ZodType<${ifaceName.get(complexType.name)}>`;
    const check = optionalUnitsCheck(complexType, opts?.js === true);
    const shapeName = objectConstName.get(complexType.name);
    if (familyTypes.has(complexType.name)) {
      if (shapeName === undefined) {
        throw new Error(`Missing family object const for type ${complexType.name}`);
      }
      // Family member: the object shape lives in its own const (shared with
      // the xsiType variant below); the named const stays a lazy wrapper.
      const expression = registered(
        `z.lazy(() => ${shapeName}${check})${choiceCheckFor(complexType)}`,
        complexType.description,
        standalone ? "" : metaConstFor(complexType.name),
        standalone,
      );
      schemaLines.push(
        withNamingComment(complexType.name, complexExportDecl(complexType, expression, annotation)),
      );
      continue;
    }
    const shape =
      shapeName === undefined
        ? `${complexType.wildcards && complexType.wildcards.length > 0 ? "z.looseObject" : "z.object"}({${objectPropsExpr(complexType, false)}})${check}`
        : `${shapeName}${check}`;

    const expression = registered(
      `z.lazy(() => ${shape})${choiceCheckFor(complexType)}`,
      complexType.description,
      `{ ${metaBodyFor(complexType.name)} }`,
      standalone,
    );
    schemaLines.push(
      withNamingComment(complexType.name, complexExportDecl(complexType, expression, annotation)),
    );
  }

  // Roots reference a polymorphic type's union directly, alongside fields.
  for (const root of ir.rootElements) {
    const rootDef = ir.elements[root];
    if (rootDef !== undefined && variantSets.has(rootDef.typeName)) {
      usedVariantUnions.add(rootDef.typeName);
    }
  }
  // A derived-position variant const is used only by the unions that include
  // it; skip the consts of families no slot references.
  const usedVariantConsts = new Set<QName>();
  for (const typeName of usedVariantUnions) {
    for (const variant of (variantSets.get(typeName) ?? []).slice(1)) {
      usedVariantConsts.add(variant);
    }
  }

  // xsiType variant schemas (object shape + discriminant property, registered
  // with the type meta so the runtime can read occurrences through them) and
  // the discriminated union per polymorphic declared type. Within one union,
  // exactly one option may accept a missing discriminant — zod refuses to
  // build the lookup otherwise. That option is the declared variant (a
  // discriminant-less value validates as the declared type), so it is a
  // separate const from the derived-position variant: a mid-chain type heads
  // its own union yet sits downstream of its base's. Derived positions carry
  // a bare literal, claiming only their own qname. The declared variant is
  // optional at the top of a chain (plain occurrences carry no discriminant)
  // and carries a default mid-chain, so parsed mid-chain values keep the
  // xsiType their TS type requires; unionFallback covers hand-built data
  // whose discriminant names no variant.
  for (const complexType of Object.values(ir.complexTypes)) {
    if (!derivedTypeNames.has(complexType.name) || !usedVariantConsts.has(complexType.name)) {
      continue;
    }
    const discriminant = JSON.stringify(complexType.name);
    schemaLines.push(
      `const ${variantConstName.get(complexType.name)} = ${objectConstName.get(complexType.name)}.extend({ "xsiType": z.literal(${discriminant}) })${optionalUnitsCheck(complexType, opts?.js === true)}${choiceCheckFor(complexType)}${standalone ? "" : `.register(xmlRegistry, ${metaConstFor(complexType.name)})`};`,
    );
  }
  for (const complexType of Object.values(ir.complexTypes)) {
    const variants = variantSets.get(complexType.name);
    if (variants === undefined || !usedVariantUnions.has(complexType.name)) {
      continue;
    }
    const typeName = complexType.name;
    const discriminant = JSON.stringify(typeName);
    const xsiTypeProp = derivedTypeNames.has(typeName)
      ? `z.literal(${discriminant}).default(${discriminant})`
      : `z.literal(${discriminant}).optional()`;
    schemaLines.push(
      `const ${declaredVariantConstName.get(typeName)} = ${objectConstName.get(typeName)}.extend({ "xsiType": ${xsiTypeProp} })${optionalUnitsCheck(complexType, opts?.js === true)}${choiceCheckFor(complexType)}${standalone ? "" : `.register(xmlRegistry, ${metaConstFor(typeName)})`};`,
    );
    const derived = variants
      .slice(1)
      .map((variant) => variantConstName.get(variant))
      .join(", ");
    const options = `${declaredVariantConstName.get(typeName)}${derived ? `, ${derived}` : ""}`;
    // Block enforcement rides the union meta: the declared type's own block
    // plus each variant's derivation methods from it. The element's block
    // comes from the field/root meta at parse time.
    const unionMeta: string[] = [];
    const typeBlock = parseBlockTokens(complexType.block).filter((t) => t !== "substitution");
    if (typeBlock.length > 0) {
      unionMeta.push(`block: ${JSON.stringify(typeBlock)}`);
    }
    const derivations = Object.fromEntries(
      variants
        .slice(1)
        .map((variant) => [variant, derivationMethods(variant, typeName, ir)] as const)
        .filter((entry): entry is readonly [QName, string[]] => entry[1] !== undefined),
    );
    if (Object.keys(derivations).length > 0) {
      unionMeta.push(`derivations: ${JSON.stringify(derivations)}`);
    }
    const unionExpr = `z.discriminatedUnion("xsiType", [${options}], { unionFallback: true })`;
    schemaLines.push(
      unionMeta.length > 0 && !standalone
        ? `const ${unionConstName.get(typeName)} = ${unionExpr}.register(xmlRegistry, { ${unionMeta.join(", ")} });`
        : `const ${unionConstName.get(typeName)} = ${unionExpr};`,
    );
  }

  const identityElementsName =
    moduleHasIdentity && !standalone ? alloc("xmlIdentityElements") : undefined;
  if (identityElementsName !== undefined) {
    const entries = Object.values(ir.elements).map(
      (element) =>
        `${JSON.stringify(element.name)}: z.lazy(() => ${primitiveToZod(element.typeName, primitiveCtx)})`,
    );
    schemaLines.push(`const ${identityElementsName} = { ${entries.join(", ")} };`);
  }
  for (const root of ir.rootElements) {
    const rootDef = ir.elements[root];
    if (!rootDef) {
      continue;
    }
    // Root exports are fresh wrapper objects: registry meta is keyed by schema
    // object identity, so registering { root } on the shared type schema would
    // clobber its type meta (and collide when two roots share one type). A
    // root whose type is polymorphic wraps the xsi:type variant union.
    const rootTypeExpr =
      variantSets.get(rootDef.typeName) === undefined
        ? primitiveToZod(rootDef.typeName, primitiveCtx)
        : (unionConstName.get(rootDef.typeName) ?? "z.unknown()");
    const base = `z.lazy(() => ${rootTypeExpr})`;
    const expr = rootDef.nillable ? `${base}.nullable()` : base;
    const rootMeta = [`root: ${JSON.stringify(root)}`, "generatedBy"];
    if (Object.keys(ir.namespacePrefixes ?? {}).length > 0) {
      rootMeta.push(`namespacePrefixes: ${JSON.stringify(ir.namespacePrefixes)}`);
    }
    if (rootDef.typeName === "{http://www.w3.org/2001/XMLSchema}anyType") {
      rootMeta.push("open: true");
    }
    if (rootDef.identityConstraints !== undefined) {
      rootMeta.push(`identity: ${JSON.stringify(rootDef.identityConstraints)}`);
    }
    if (moduleHasIdentity) {
      rootMeta.push("hasIdentity: true");
      rootMeta.push(`identityElements: () => ${identityElementsName}`);
    }
    const rootBlock = parseBlockTokens(rootDef.block);
    if (rootBlock.length > 0) {
      rootMeta.push(`block: ${JSON.stringify(rootBlock)}`);
    }
    rootMeta.push(
      ...xsiMetaParts(
        rootDef.typeName,
        rootBlock,
        ir,
        ir.complexTypes[rootDef.typeName] === undefined ? complexXsiExprFor : undefined,
      ),
    );
    const rootSt = structured ? structuredTypeOfTypeName(rootDef.typeName, ir) : undefined;
    if (rootSt) {
      rootMeta.push(`datatype: ${JSON.stringify(rootSt.name)}`);
    }
    if (isQNameTyped(rootDef.typeName, ir)) {
      rootMeta.push("qnameValue: true");
    }
    if (rootDef.defaultValue !== undefined) {
      rootMeta.push(
        ...defaultValueMetaParts(
          rootDef.typeName,
          rootDef.defaultValue,
          ir,
          structured,
          integers,
          decimal,
        ),
      );
    }
    if (rootDef.fixedValue !== undefined) {
      rootMeta.push(
        ...fixedValueMetaParts(
          rootDef.typeName,
          rootDef.fixedValue,
          ir,
          structured,
          integers,
          decimal,
          true,
        ),
      );
    }
    // JSDoc on the export so IDE hover shows the docs: the element's own
    // annotation wins, otherwise fall back to the annotated type.
    const description =
      rootDef.description ??
      ir.complexTypes[rootDef.typeName]?.description ??
      ir.simpleTypes[rootDef.typeName]?.description;
    const jsDoc = description ? `${formatJsDoc(description, 0)}\n` : "";
    schemaLines.push(
      `${jsDoc}export const ${exportNames.get(root)} = ${registered(expr, rootDef.description, `{ ${rootMeta.join(", ")} }`, standalone)};`,
    );
  }

  if (standalone) {
    const helperSource = standaloneHelperSource(usedHelpers, {
      totalDigits: usage.totalDigits,
      fractionDigits: usage.fractionDigits,
      coerceXmlValue: usedHelpers.has("coerceXmlValue"),
      choices: standaloneChoicesByType.size > 0,
    });
    schemaLines[importLineIndex] = `import { z } from 'zod';\n${helperSource}`;
  } else {
    const xsdImports = [
      usage.totalDigits ? "xsdTotalDigits" : undefined,
      usage.fractionDigits ? "xsdFractionDigits" : undefined,
      ...[...usedHelpers].sort(),
    ].filter((name): name is string => name !== undefined);
    const typeImport =
      usedTypes.size > 0
        ? `\nimport type { ${[...usedTypes].sort().join(", ")} } from 'xsd-to-zod';`
        : "";
    schemaLines[importLineIndex] =
      `import { z } from 'zod';\n` +
      `import { xmlRegistry${xsdImports.length > 0 ? `, ${xsdImports.join(", ")}` : ""} } from 'xsd-to-zod';${typeImport}`;
  }

  if (complexXsiLines.length > 0) {
    schemaLines.splice(importLineIndex + 1, 0, "", ...complexXsiLines, "");
  }

  const warnings = [
    ...(standalone && moduleHasIdentity ? [`[standalone] ${standaloneIdentityWarning}`] : []),
    ...(standalone && standaloneSimpleContentXsiWarningMessage !== undefined
      ? [`[standalone] ${standaloneSimpleContentXsiWarningMessage}`]
      : []),
    ...(standalone && lexicalFacetsByType.size > 0
      ? [
          "[standalone] schemas carry no runtime metadata, so value-space facets that need the original lexical (xs:decimal order/digit facets, enumerations on structured/union types) are not enforced; regenerate with the default runtime-backed mode when those matter",
        ]
      : []),
    ...[...namingFallbacks].map(
      ([qname, f]) =>
        `[naming-collision] ${qname}: friendly name "${f.wanted}" is already taken in the generated module; kept the synthetic name "${f.kept}"`,
    ),
    ...(fieldKeyNaming?.fallbacks ?? []).map(
      (f) =>
        `[naming-collision] ${f.typeName}: attribute "${clarkToLocal(f.field.qname)}" keeps its "@" key because the bare key "${f.wanted}" is already taken in the type`,
    ),
    ...choiceTypeWarnings,
  ];
  return { schemas: `${schemaLines.join("\n")}\n`, warnings };
};

export const fieldKeyFromIr = toFieldKey;

// JS reserved words — an export/identifier matching one of these must be
// prefixed so the generated module is valid JavaScript.
const JS_RESERVED = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "async",
  "await",
  "of",
  "from",
  "as",
  "get",
  "set",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
]);

// Generated export identifiers must be valid JS identifiers and unique across
// all roots — legal XSD names (unicode letters, or the same local name in two
// namespaces) otherwise produce invalid TypeScript.
export const sanitizeIdentifier = (name: string): string => {
  const cleaned = name.replace(/[^\p{L}\p{N}_$]/gu, "_");
  const valid = /^[\p{L}_$]/u.test(cleaned) ? cleaned : `_${cleaned}`;
  return JS_RESERVED.has(valid) ? `_${valid}` : valid;
};

export const rootSchemaExportNames = (rootElements: QName[]): Map<string, string> => {
  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  for (const root of rootElements) {
    const base = `${sanitizeIdentifier(clarkToLocal(root))}Schema`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    names.set(root, count === 0 ? base : `${base}${count + 1}`);
  }
  return names;
};
