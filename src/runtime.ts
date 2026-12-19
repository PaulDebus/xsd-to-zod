import { type BaseOutputBuilderFactory, BaseValueParser } from "@nodable/base-output-builder";
import { CompactBuilderFactory, type FactoryOptions } from "@nodable/compact-builder";
import XMLParser from "@nodable/flexible-xml-parser";
import { z } from "zod";
import { choiceGroupIssues } from "./choiceCheck.js";
import {
  type ClaimedOccurrence,
  type DocumentOrderEntry,
  documentOrderTracker,
  type ElementRead,
  OrderTrackingCompactBuilder,
  type TransferMode,
} from "./documentOrder.js";
import {
  IDENTITY_ABSENT,
  IDENTITY_COMPLEX,
  type IdentityNode,
  type IdentityProvenance,
  type NilAttr,
  identityIssues as sharedIdentityIssues,
} from "./identityCheck.js";
import { splitClark, splitQName, trySplitClark } from "./qname.js";
import type { QName } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";
import {
  type XmlFieldMeta,
  type XmlLexicalFacets,
  type XmlMeta,
  type XmlSimpleTypeMeta,
  xmlRegistry,
} from "./xmlMeta.js";
import { XSD_BIGINT_TYPE_NAMES, XSD_SAFE_INTEGER_TYPE_NAMES } from "./xsdBuiltins.js";
import {
  canonicalDecimalLexical,
  countLexicalFractionDigits,
  countLexicalTotalDigits,
  xsdDecimalCompare,
  xsdDecimalLexical,
  xsdOrderCompare,
} from "./xsdChecks.js";
import {
  parseXsdDatatype,
  writeXsdDatatype,
  writeXsdDateTime,
  type XsdDatatypeName,
  type XsdStructuredValue,
  xsdUtcComparable,
} from "./xsdDateTime.js";
import { collapseWhiteSpace } from "./xsdLexicals.js";
import { xsdPattern } from "./xsdPattern.js";

const XSI_NS = "http://www.w3.org/2001/XMLSchema-instance";
// Synthetic discriminant field of polymorphic (xsi:type) slots. Codegen emits
// it into variant object shapes; the runtime injects it on parse and strips
// it (re-emitted as the xsi:type attribute) on serialize.
const XSI_TYPE_FIELD = "xsiType";
// Bound to the xml prefix by definition (Namespaces in XML §3); documents use
// it without ever declaring it.
const XML_NS = "http://www.w3.org/XML/1998/namespace";

type GetInstanceArgs = Parameters<BaseOutputBuilderFactory["getInstance"]>;

// XML 1.0 §3.3.3: literal TAB/LF/CR in attribute values normalize to spaces
// before the app sees them; character references (&#9; etc.) keep the control
// character after entity expansion. The parser's AttributeProcessor already
// handles LF/CR; this pre-entity step covers literal TAB and preserves the
// &#9; vs literal distinction by running before "entity".
class AttributeWhitespaceNormalizer extends BaseValueParser {
  override parse(val: unknown): unknown {
    return typeof val === "string" ? val.replace(/[\t\n\r]/g, " ") : val;
  }
}

const attributeWhitespaceNormalizer = new AttributeWhitespaceNormalizer();

// @nodable/compact-builder@2.0.0 declares addElement/addValue/closeElement
// with a trailing matcher parameter, unlike BaseOutputBuilder. The two classes
// therefore are not structurally assignable even though CompactBuilder extends
// BaseOutputBuilder, and the parser's calls already rely on the base shape.
// Re-declare the affected methods with the base signatures and read the live
// matcher from the builder instance (the parser passes the same view to
// getInstance). Remove this subclass once upstream aligns its declarations.
class EntityCompactBuilder extends OrderTrackingCompactBuilder {
  private matcherOrThrow() {
    const matcher = this.matcher;
    if (matcher === null) {
      throw new Error("XML output builder was created without a matcher");
    }
    return matcher;
  }

  override addElement(tag: { name: string; [key: string]: unknown }): void {
    super.addElement(tag, this.matcherOrThrow());
  }

  override addValue(text: string): void {
    super.addValue(text, this.matcherOrThrow());
  }

  override closeElement(): void {
    super.closeElement(this.matcherOrThrow());
  }
}

// Entity decoding is left to the parser; number/boolean coercion is disabled
// so that every value arrives as a raw lexical and coerceLexical stays the
// single coercion point for elements and attributes.
const ENTITY_BUILDER_OPTIONS: FactoryOptions = {
  tags: { valueParsers: ["entity"] },
  attributes: { valueParsers: [attributeWhitespaceNormalizer, "entity"] },
};

class EntityCompactBuilderFactory extends CompactBuilderFactory {
  // The factory stores the built options (including the compiled alwaysArray
  // matcher) here, but the upstream declaration widens them to object.
  declare builderOptions: FactoryOptions;

  constructor() {
    super(ENTITY_BUILDER_OPTIONS);
  }

  override getInstance(...args: GetInstanceArgs): EntityCompactBuilder {
    return new EntityCompactBuilder(args[0], this.builderOptions, args[1], this.registry);
  }
}

export const createOutputBuilder = (): BaseOutputBuilderFactory =>
  new EntityCompactBuilderFactory();

// XML 1.0 §2.11 line-ending normalization, applied to the input text before
// parsing: the parser itself keeps literal CR/CRLF, and its attribute-value
// normalization would otherwise map a CRLF to two spaces instead of one.
export const normalizeLineEndings = (xml: string): string =>
  xml.includes("\r") ? xml.replaceAll("\r\n", "\n").replaceAll("\r", "\n") : xml;

const parser = new XMLParser({
  // Preserve ordinary XML names such as toString. The parser's independent
  // critical-property guard remains enabled.
  sanitizeNames: false,
  // Keep whitespace-only text nodes: they are real character data ('<e>
  // </e>' is not empty), and only the schema's whiteSpace facet may drop
  // them.
  skip: { attributes: false, whitespaceText: false },
  attributes: { prefix: "@_" },
  // Keep CDATA under its own key: merged text passes through the entity value
  // parser, which would corrupt literal entity text inside CDATA sections.
  nameFor: { cdata: "#cdata" },
  OutputBuilder: createOutputBuilder(),
});

const toArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

// Text content of a parsed node: character data plus verbatim CDATA sections.
// The builder concatenates an element's text segments, so their interleaving
// with child elements (mixed content) is not preserved; the common cases
// (text-only, CDATA-only) are exact.
const textOf = (node: Record<string, unknown>): unknown => {
  const text = node["#text"];
  const cdata = node["#cdata"];
  if (cdata === undefined) {
    return text;
  }
  const cdataText = Array.isArray(cdata) ? cdata.join("") : String(cdata);
  return `${text === undefined ? "" : String(text)}${cdataText}`;
};

// CDATA and ordinary character data share one ordered text stream. Escaping
// only CDATA before parsing preserves literal entity text without grouping it
// after every ordinary text segment in the compact output.
const normalizeCdata = (xml: string): string =>
  xml.replace(
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>/g,
    (part, text: string | undefined) => (text === undefined ? part : escapeXml(text)),
  );

const hasElementChildren = (node: Record<string, unknown>): boolean =>
  Object.keys(node).some((key) => !key.startsWith("@_") && key !== "#text" && key !== "#cdata");

const collectNamespaceDeclarations = (node: Record<string, unknown>): Record<string, string> => {
  const namespaces = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(node)) {
    if (key === "@_xmlns") {
      namespaces[""] = String(value);
      continue;
    }
    if (!key.startsWith("@_xmlns:")) {
      continue;
    }
    namespaces[key.slice("@_xmlns:".length)] = String(value);
  }
  return namespaces;
};

const withNamespaceContext = (
  baseContext: Record<string, string>,
  node: Record<string, unknown>,
): Record<string, string> => {
  // Fast path: nodes rarely declare namespaces; when they don't, the merged
  // context would be a fresh copy of the base on every element visit. Base
  // contexts built through this function always carry the xml prefix, so
  // returning the base unchanged is behavior-identical and allocation-free.
  if (node["@_xmlns"] === undefined && !hasXmlnsPrefix(node)) {
    return baseContext["xml"] === XML_NS
      ? baseContext
      : Object.assign(Object.create(null) as Record<string, string>, baseContext, { xml: XML_NS });
  }
  return Object.assign(
    Object.create(null) as Record<string, string>,
    { xml: XML_NS },
    baseContext,
    collectNamespaceDeclarations(node),
  );
};

// Any `@_xmlns:<prefix>` entry present?
const hasXmlnsPrefix = (node: Record<string, unknown>): boolean => {
  for (const key of Object.keys(node)) {
    if (key.startsWith("@_xmlns:") && key !== "@_xmlns:") {
      return true;
    }
  }
  return false;
};

const escapeXmlPattern = /[&<>"'\r]/g;
const escapeXmlChar = (ch: string): string => {
  switch (ch) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    case "'":
      return "&apos;";
    case "\r":
      // A literal CR never survives a parse round-trip (line-ending
      // normalization maps it to LF), so it must become a character reference.
      return "&#xD;";
    default:
      return ch;
  }
};
// Single pass over the string (the six sequential replaceAll passes scanned it
// six times).
const escapeXml = (value: string): string => value.replace(escapeXmlPattern, escapeXmlChar);

// Attribute-value normalization additionally maps literal TAB and LF to
// spaces, so attribute text needs those as character references too. Applied
// post-escape: escapeXml never introduces raw TAB/LF.
const escapeXmlAttrChars = (escaped: string): string =>
  escaped.replaceAll("\t", "&#x9;").replaceAll("\n", "&#xA;");

export const decodeXmlEntities = (xml: string): string =>
  xml.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (entity, value: string) => {
    switch (value) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const point = value.startsWith("#x")
          ? Number.parseInt(value.slice(2), 16)
          : Number(value.slice(1));
        return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      }
    }
  });

const CDATA_SECTION = /<!\[CDATA\[[\s\S]*?\]\]>/g;
const TAG_NAME = /<\/?[^\s>/]+/g;
const NUMERIC_CHAR_REF = /&#(\d+);|&#x([0-9a-fA-F]+);/g;

// Some producers emit numeric character references inside tag names (not
// well-formed XML — libxml2 rejects it too), e.g. `<men&#249;>` for `<menù>`.
// Decode them scoped to tag names only; character data and CDATA stay untouched.
export const decodeTagNameCharRefs = (xml: string): string => {
  const cdataBlocks = xml.match(CDATA_SECTION) ?? [];
  return xml
    .split(CDATA_SECTION)
    .map((segment, i) => {
      const decoded = segment.replace(TAG_NAME, (tag) =>
        tag.replace(NUMERIC_CHAR_REF, (_, dec: string | undefined, hex: string | undefined) =>
          String.fromCodePoint(dec === undefined ? parseInt(hex ?? "0", 16) : Number(dec)),
        ),
      );
      return decoded + (cdataBlocks[i] ?? "");
    })
    .join("");
};

// ---------------------------------------------------------------------------
// zod def walking
// ---------------------------------------------------------------------------

type AnyDef = z.core.$ZodTypeDef;
type AnySchema = z.core.$ZodType;

const defAs = <T extends AnyDef>(def: AnyDef, type: T["type"]): T | undefined =>
  def.type === type ? (def as T) : undefined;

// Peel exactly one wrapper level (lazy/optional/nullable/default/readonly);
// returns the input unchanged when it is not a wrapper.
const peelOnce = (schema: AnySchema): AnySchema => {
  const def = schema._zod.def;
  if (def.type === "lazy") {
    // Read zod's cached inner type instead of calling the getter: generated
    // code wraps every type in a z.lazy whose getter builds the whole object
    // literal, so calling it on each peel would reconstruct the schema (and
    // all its field schemas) per element occurrence.
    return (schema as z.core.$ZodLazy)._zod.innerType;
  }
  const wrapper =
    defAs<z.core.$ZodOptionalDef>(def, "optional") ??
    defAs<z.core.$ZodNullableDef>(def, "nullable") ??
    defAs<z.core.$ZodDefaultDef>(def, "default") ??
    defAs<z.core.$ZodReadonlyDef>(def, "readonly");
  return wrapper ? wrapper.innerType : schema;
};

// Peel all modifier wrappers down to the structural schema (leaf, object,
// array, pipe, …). Registry meta lives on specific layers (typically the lazy
// type schema), so callers that need meta look it up *before* unwrapping.
const unwrapModifiers = (schema: AnySchema): AnySchema => {
  let current = schema;
  // Brent's cycle check avoids allocating a Set on this per-value hot path.
  let checkpoint = schema;
  let span = 1;
  let steps = 0;
  for (;;) {
    const next = peelOnce(current);
    if (next === current) {
      if (current._zod.def.type === "lazy") {
        throw new Error("Cyclic XML schema wrappers have no structural value type");
      }
      return current;
    }
    current = next;
    if (current === checkpoint) {
      throw new Error("Cyclic XML schema wrappers have no structural value type");
    }
    if (++steps === span) {
      checkpoint = current;
      span *= 2;
      steps = 0;
    }
  }
};

const objectDefOf = (schema: AnySchema): z.core.$ZodObjectDef | undefined =>
  defAs<z.core.$ZodObjectDef>(unwrapModifiers(schema)._zod.def, "object");

const hasObjectShape = (schema: AnySchema): boolean => objectDefOf(schema) !== undefined;

const findMeta = (schema: AnySchema, pick: (meta: XmlMeta) => unknown): XmlMeta | undefined => {
  // The meta chain per schema is walked repeatedly on the hot path (per
  // element occurrence); collect the complete chain once and pick from the
  // cached chain. The walk must always run to the end — a chain cached
  // truncated at one pick's match would hide deeper metas from other picks.
  let chain = metaChainCache.get(schema);
  if (chain === undefined) {
    chain = [];
    let current = schema;
    const visited = new Set<AnySchema>();
    for (;;) {
      if (visited.has(current)) {
        break;
      }
      visited.add(current);
      const meta = xmlRegistry.get(current);
      if (meta !== undefined) {
        chain.push(meta);
      }
      const peeled = peelOnce(current);
      const next =
        peeled === current && current._zod.def.type === "pipe"
          ? (current._zod.def as z.core.$ZodPipeDef).in
          : peeled;
      if (next === current || chain.length >= META_CHAIN_LIMIT) {
        // Only cache terminating chains; a cycle (self-recursive lazy wrapper)
        // must not poison the cache with a bounded prefix.
        if (next === current) {
          metaChainCache.set(schema, chain);
        }
        break;
      }
      current = next;
    }
  }
  for (const meta of chain) {
    if (pick(meta)) {
      return meta;
    }
  }
  return undefined;
};

// Cache for the registry-meta chain walked by findMeta, keyed on the schema
// the walk started from. Chains in real schemas are a few wrappers deep; the
// cap only guards pathological lazy cycles that never terminate.
const META_CHAIN_LIMIT = 64;
const metaChainCache = new WeakMap<AnySchema, XmlMeta[]>();

const findRootMeta = (schema: AnySchema): XmlMeta | undefined => findMeta(schema, (m) => m.root);
const findObjectMeta = (schema: AnySchema): XmlMeta | undefined =>
  findMeta(schema, (m) => m.fields);
const findFieldsMeta = (schema: AnySchema): Record<string, XmlFieldMeta> | undefined =>
  findObjectMeta(schema)?.fields;
const findChoicesMeta = (schema: AnySchema): XmlMeta["choices"] | undefined =>
  findObjectMeta(schema)?.choices;

// Choice-validation context threaded through the parse walk: issues collected
// per object (choiceGroupIssues) with the object's property path, surfaced by
// safeParseXml as a ZodError. Undefined on the validate:false fast path.
type WalkCtx = {
  issues: z.core.$ZodIssue[];
  path: readonly (string | number)[];
};

const childWalk = (walk: WalkCtx | undefined, segment: string | number): WalkCtx | undefined =>
  walk === undefined ? undefined : { issues: walk.issues, path: [...walk.path, segment] };

// Lexical recording is opt-in (parse-time only; the stores are a serializer
// side channel). Semantic side channels — QName bindings, substitution
// members, xsi:type captures, document order — are recorded regardless.
type ReadCtx = {
  retainLexicals: boolean;
};

const NO_LEXICAL_RETENTION: ReadCtx = { retainLexicals: false };

type FieldAnalysis = {
  // Schema for one occurrence / the leaf. Lazy type schemas are kept intact:
  // their registry meta (the fields map) is keyed on the lazy object.
  itemSchema: AnySchema;
  isArray: boolean;
  hasDefault: boolean;
  defaultValue: unknown;
  hasFixed: boolean;
  fixedValue: unknown;
};

const analyzeField = (schema: AnySchema): FieldAnalysis => {
  // Pure function of the schema; called per field per element occurrence on
  // the parse hot path. Memoize by schema identity.
  const cached = analyzeFieldCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  let current = schema;
  let isArray = false;
  let hasDefault = false;
  let defaultValue: unknown;
  let hasFixed = false;
  let fixedValue: unknown;
  for (;;) {
    const def = current._zod.def;
    const as = <T extends AnyDef>(t: T["type"]): T | undefined => defAs<T>(def, t);
    const opt = as<z.core.$ZodOptionalDef>("optional");
    if (opt) {
      current = opt.innerType;
      continue;
    }
    const nul = as<z.core.$ZodNullableDef>("nullable");
    if (nul) {
      current = nul.innerType;
      continue;
    }
    const ro = as<z.core.$ZodReadonlyDef>("readonly");
    if (ro) {
      current = ro.innerType;
      continue;
    }
    const arr = as<z.core.$ZodArrayDef>("array");
    if (arr) {
      isArray = true;
      current = arr.element;
      continue;
    }
    const dflt = as<z.core.$ZodDefaultDef>("default");
    if (dflt) {
      hasDefault = true;
      defaultValue = dflt.defaultValue;
      current = dflt.innerType;
      continue;
    }
    const lit = as<z.core.$ZodLiteralDef<z.core.util.Literal>>("literal");
    if (lit) {
      hasFixed = true;
      fixedValue = lit.values[0];
    }
    const analysis: FieldAnalysis = {
      itemSchema: current,
      isArray,
      hasDefault,
      defaultValue,
      hasFixed,
      fixedValue,
    };
    analyzeFieldCache.set(schema, analysis);
    return analysis;
  }
};

const analyzeFieldCache = new WeakMap<AnySchema, FieldAnalysis>();

// ---------------------------------------------------------------------------
// Schema-driven lexical coercion — the single coercion point. The schema's own
// def decides the conversion; there are no metadata typeNames anymore.
// ---------------------------------------------------------------------------

const BOOLEAN_LEXICALS = new Set(["true", "false", "0", "1"]);
const INTEGER_LEXICAL = /^[+-]?\d+$/;
const FLOAT_LEXICAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DECIMAL_LEXICAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const trimXmlWhitespace = (value: string): string => value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
const INT_FORMATS = new Set(["safeint", "int32", "uint32", "int64", "uint64"]);

const isIntChecked = (def: z.core.$ZodNumberDef): boolean =>
  (def.checks ?? []).some((check) => {
    const checkDef = check._zod.def as { check?: string; format?: string };
    return checkDef.check === "number_format" && INT_FORMATS.has(checkDef.format ?? "");
  });

// String-backed xs:decimal schemas carry the xsdDecimalLexical refine emitted by
// codegen; its identity lets the runtime canonicalize exact decimals and keep
// them distinct from plain strings in value-space comparisons.
const isDecimalStringSchema = (schema: AnySchema): boolean => {
  const def = unwrapModifiers(schema)._zod.def;
  if (def.type !== "string") {
    return false;
  }
  return ((def as z.core.$ZodStringDef).checks ?? []).some((check) => {
    const checkDef = check._zod.def as { check?: string; fn?: { xsdDecimalMarker?: true } };
    return (
      checkDef.check === "custom" &&
      (checkDef.fn === xsdDecimalLexical || checkDef.fn?.xsdDecimalMarker === true)
    );
  });
};

const coerceDecimalString = (raw: string): string => {
  try {
    return canonicalDecimalLexical(raw);
  } catch {
    // Invalid lexicals fail in zod validation with the usual ZodError.
    return raw;
  }
};

// XSD float/double special lexicals → JS values.
const FLOAT_SPECIALS: Record<string, number> = {
  INF: Infinity,
  "-INF": -Infinity,
  NaN: NaN,
};

const coerceNumberValue = (trimmed: string): number => {
  // The specials are valid xs:float/xs:double lexicals; the generated schemas
  // for those types accept them via an explicit union. For plain
  // numeric types the schema validation rejects the non-finite result, which
  // keeps decimal & co. rejecting "INF" coherently.
  const special = Object.hasOwn(FLOAT_SPECIALS, trimmed) ? FLOAT_SPECIALS[trimmed] : undefined;
  if (special !== undefined) {
    return special;
  }
  if (!FLOAT_LEXICAL.test(trimmed)) {
    throw new Error(`Invalid xs:double lexical: ${JSON.stringify(trimmed)}`);
  }
  return Number(trimmed);
};

const coerceNumber = (raw: string, def: z.core.$ZodNumberDef): number => {
  const trimmed = trimXmlWhitespace(raw);
  if (isIntChecked(def)) {
    if (!INTEGER_LEXICAL.test(trimmed)) {
      throw new Error(`Invalid xs:int lexical: ${JSON.stringify(trimmed)}`);
    }
    const value = Number(trimmed);
    // The integer value space has no -0 (bigint coercion yields 0n too).
    return value === 0 ? 0 : value;
  }
  return coerceNumberValue(trimmed);
};

const coerceBigInt = (raw: string): bigint => {
  const trimmed = trimXmlWhitespace(raw);
  if (!INTEGER_LEXICAL.test(trimmed)) {
    throw new Error(`Invalid xs:integer lexical: ${JSON.stringify(trimmed)}`);
  }
  return BigInt(trimmed);
};

const coerceBoolean = (raw: string): boolean => {
  const trimmed = trimXmlWhitespace(raw);
  if (!BOOLEAN_LEXICALS.has(trimmed)) {
    throw new Error(`Invalid xs:boolean lexical: ${JSON.stringify(trimmed)}`);
  }
  return trimmed === "true" || trimmed === "1";
};

const coerceList = (raw: unknown, itemSchema: AnySchema): unknown[] =>
  trimXmlWhitespace(String(raw))
    .split(/[\t\n\r ]+/)
    .filter(Boolean)
    .map((item) => coerceLexical(item, itemSchema));

const coerceLexical = (raw: unknown, schema: AnySchema, skipFacets = false): unknown => {
  if (raw === undefined || raw === null) {
    return raw;
  }
  const lexicalMeta = findMeta(schema, (m) => m.lexicalType ?? m.simpleType?.lexical);
  const lexicalType = lexicalMeta?.lexicalType ?? lexicalMeta?.simpleType?.lexical;
  if (lexicalType === "integer" || lexicalType === "decimal") {
    const lexical = trimXmlWhitespace(String(raw));
    if (!(lexicalType === "integer" ? INTEGER_LEXICAL : DECIMAL_LEXICAL).test(lexical)) {
      throw new Error(`Invalid xs:${lexicalType} lexical: ${JSON.stringify(raw)}`);
    }
  }
  if (lexicalType === "float" || lexicalType === "double") {
    coerceNumberValue(trimXmlWhitespace(String(raw)));
  }
  if (!skipFacets) {
    const facets = findFacetsMeta(schema);
    if (facets !== undefined) {
      checkLexicalFacets(String(raw), schema, facets);
    }
  }
  const def = unwrapModifiers(schema)._zod.def;
  switch (def.type) {
    case "number":
      return coerceNumber(String(raw), def as z.core.$ZodNumberDef);
    case "bigint":
      return coerceBigInt(String(raw));
    case "boolean":
      return coerceBoolean(String(raw));
    case "string":
      return isDecimalStringSchema(schema) ? coerceDecimalString(String(raw)) : String(raw);
    case "literal": {
      const value = (def as z.core.$ZodLiteralDef<z.core.util.Literal>).values[0];
      if (typeof value === "number") {
        return coerceNumberValue(trimXmlWhitespace(String(raw)));
      }
      if (typeof value === "bigint") {
        return coerceBigInt(String(raw));
      }
      if (typeof value === "boolean") {
        return coerceBoolean(String(raw));
      }
      return String(raw);
    }
    case "enum":
      return String(raw);
    case "nan":
      return NaN;
    case "union": {
      for (const option of (def as z.core.$ZodUnionDef).options) {
        try {
          const result = coerceLexical(raw, option);
          // A NaN produced for anything but the "NaN" lexical means the
          // numeric option was the wrong branch — try the next one.
          if (
            typeof result === "number" &&
            Number.isNaN(result) &&
            trimXmlWhitespace(String(raw)) !== "NaN"
          ) {
            continue;
          }
          // Branch agreement: zod's union selects the first VALIDATING
          // branch, so coercion must too. A refined string member (e.g.
          // xs:gMonth in a union with a list type) no longer swallows every
          // lexical as a passthrough string.
          if (!(option as z.ZodType).safeParse(result).success) {
            continue;
          }
          return result;
        } catch {
          // intentionally empty
        }
      }
      return String(raw);
    }
    case "pipe": {
      const pipe = def as z.core.$ZodPipeDef;
      const outDef = pipe.out._zod.def;
      if (outDef.type === "array") {
        // XSD list: whitespace-separated lexicals, coerced per item.
        return coerceList(raw, (outDef as z.core.$ZodArrayDef).element);
      }
      // whiteSpace preprocess pipe (out is a real schema): run it so the
      // coerced value is the one validation produces. A transform pipe
      // (structured datatypes) instead coerces as its input — validation
      // applies the transform itself.
      if (outDef.type !== "transform") {
        const parsed = (unwrapModifiers(schema) as z.ZodType).safeParse(raw);
        if (parsed.success) {
          return parsed.data;
        }
      }
      return coerceLexical(raw, pipe.out);
    }
    case "array":
      return coerceList(raw, (def as z.core.$ZodArrayDef).element);
    default:
      return raw;
  }
};

/** Coerce a declared XML lexical through the same member selection as parsing. */
export const coerceXmlValue = <S extends z.ZodType>(lexical: string, schema: S): z.output<S> =>
  schema.parse(coerceLexical(lexical, schema));

// ---------------------------------------------------------------------------
// Lexical preservation
// ---------------------------------------------------------------------------

const findFacetsMeta = (schema: AnySchema): XmlLexicalFacets | undefined =>
  findMeta(schema, (m) => m.facets)?.facets;

const applyWhiteSpace = (
  lexical: string,
  whiteSpace: "replace" | "collapse" | undefined,
): string => {
  if (whiteSpace === "replace") {
    return lexical.replace(/[\t\n\r]/g, " ");
  }
  if (whiteSpace === "collapse") {
    return collapseWhiteSpace(lexical);
  }
  return lexical;
};

const valuesEqual = (a: unknown, b: unknown): boolean => {
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => valuesEqual(item, b[i]));
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object" &&
    (Object.getPrototypeOf(a) === Object.prototype || Object.getPrototypeOf(a) === null) &&
    (Object.getPrototypeOf(b) === Object.prototype || Object.getPrototypeOf(b) === null)
  ) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && valuesEqual(left[key], right[key]))
    );
  }
  return a === b;
};

// Value-space form of an open-content lexical under its instance xsi:type
// (XSD §3.11.1: equal values share a primitive type, and equal values of one
// type compare equal — decimal "3.0" is decimal "3.00"). Numerics and booleans
// coerce to their JS values, date/time builtins canonicalize; anything else
// (strings, QNames, unknown namespaces) keeps the lexical. Failures fall back
// to the lexical so an invalid value never breaks the identity pass.
const STRUCTURED_IDENTITY_TYPES: ReadonlySet<string> = new Set([
  "date",
  "dateTime",
  "time",
  "gYear",
  "gYearMonth",
  "gMonth",
  "gMonthDay",
  "gDay",
  "duration",
]);
const openIdentityValue = (lexical: unknown, xsiType: string): unknown => {
  if (typeof lexical !== "string") {
    return lexical;
  }
  if (!xsiType.startsWith("{http://www.w3.org/2001/XMLSchema}")) {
    return lexical;
  }
  const local = splitClark(xsiType).local;
  try {
    if (local === "boolean") {
      return coerceBoolean(lexical);
    }
    if (XSD_BIGINT_TYPE_NAMES.has(local) || XSD_SAFE_INTEGER_TYPE_NAMES.has(local)) {
      const trimmed = trimXmlWhitespace(lexical);
      if (!INTEGER_LEXICAL.test(trimmed)) {
        throw new Error(`Invalid xs:${local} lexical: ${JSON.stringify(lexical)}`);
      }
      // The whole decimal family shares one exact, canonical representation so
      // equal values of different family members key the same (unsignedByte 1
      // equals decimal 1) and Number() rounding never collapses distinct ones.
      return canonicalDecimalLexical(trimmed);
    }
    if (local === "decimal") {
      return canonicalDecimalLexical(lexical);
    }
    if (local === "float" || local === "double") {
      return coerceNumberValue(trimXmlWhitespace(lexical));
    }
    if (STRUCTURED_IDENTITY_TYPES.has(local)) {
      const datatype = local as XsdDatatypeName;
      return writeXsdDatatype(datatype, parseXsdDatatype(datatype, lexical));
    }
  } catch {
    return lexical;
  }
  return lexical;
};

// Enumeration membership is a value-space compare, both sides prepared the
// same way: date/time builtins canonicalize (-00:00 equals +00:00), anything
// else compares the coerced JS values (decimal 1.0 equals 1.00).
const enumValue = (lexical: string, schema: AnySchema, facets: XmlLexicalFacets): unknown => {
  if (facets.decimal === true) {
    try {
      return canonicalDecimalLexical(lexical);
    } catch {
      return lexical;
    }
  }
  if (facets.datatype !== undefined) {
    try {
      return writeXsdDatatype(facets.datatype, parseXsdDatatype(facets.datatype, lexical));
    } catch {
      return lexical;
    }
  }
  try {
    return coerceLexical(lexical, schema, true);
  } catch {
    return lexical;
  }
};

// Lexical-space facets cannot live in the generated schema (a zod refine only
// sees the coerced value), so the runtime enforces them at parse time.
const checkLexicalFacets = (raw: string, schema: AnySchema, facets: XmlLexicalFacets): void => {
  const lexical = applyWhiteSpace(raw, facets.whiteSpace);
  // Each derivation step contributes an alternative set: any one pattern per
  // set must match (XSD ORs within a step, ANDs across steps).
  for (const alternatives of facets.patterns ?? []) {
    if (!alternatives.some((source) => xsdPattern(source).test(lexical))) {
      throw new Error(`Invalid lexical ${JSON.stringify(raw)}: does not match the pattern facet`);
    }
  }
  const enumerations = facets.enumerations ?? [];
  if (enumerations.length > 0) {
    const value = enumValue(lexical, schema, facets);
    const member = enumerations.some((allowed) =>
      facets.datatype === undefined
        ? valuesEqual(enumValue(applyWhiteSpace(allowed, facets.whiteSpace), schema, facets), value)
        : xsdOrderCompare(facets.datatype, lexical, applyWhiteSpace(allowed, facets.whiteSpace)) ===
          0,
    );
    if (!member) {
      throw new Error(`Invalid lexical ${JSON.stringify(raw)}: not one of the allowed values`);
    }
  }
  if (
    facets.fractionDigits !== undefined &&
    countLexicalFractionDigits(lexical) > facets.fractionDigits
  ) {
    throw new Error(`Invalid lexical ${JSON.stringify(raw)}: too many fraction digits`);
  }
  if (facets.totalDigits !== undefined && countLexicalTotalDigits(lexical) > facets.totalDigits) {
    throw new Error(`Invalid lexical ${JSON.stringify(raw)}: too many total digits`);
  }
  const orderChecks: [string | undefined, (cmp: number) => boolean][] = [
    [facets.minInclusive, (cmp) => cmp >= 0],
    [facets.maxInclusive, (cmp) => cmp <= 0],
    [facets.minExclusive, (cmp) => cmp > 0],
    [facets.maxExclusive, (cmp) => cmp < 0],
  ];
  for (const [boundary, inRange] of orderChecks) {
    if (boundary === undefined) {
      continue;
    }
    const cmp = xsdDecimalCompare(lexical, boundary);
    // NaN means an invalid xs:decimal lexical (e.g. exponent notation).
    if (Number.isNaN(cmp)) {
      throw new Error(`Invalid xs:decimal lexical: ${JSON.stringify(raw)}`);
    }
    if (!inRange(cmp)) {
      throw new Error(`Invalid lexical ${JSON.stringify(raw)}: value out of range`);
    }
  }
};

// Retained original lexicals, keyed by the containing data object (leaf
// primitives have no identity of their own): field key → lexical, or one
// lexical per occurrence (index-aligned) for repeated fields.
type LexicalRecord = Map<string, string | (string | undefined)[]>;
const lexicalStore = new WeakMap<object, LexicalRecord>();

// The substitution-group member qname each element occurrence was read as
// (only recorded when the actual tag differs from the field's head element):
// field key → member qname, index-aligned for repeated fields. The serializer
// re-emits the member tag instead of the head's.
const substQNameStore = new WeakMap<object, LexicalRecord>();

// Prefix→URI bindings in scope for QName/NOTATION-typed values (see
// XmlFieldMeta.qnameValue), keyed like the lexicals above: field key →
// bindings, or one entry per occurrence for repeated fields. The serializer
// re-declares these so a QName value's prefix is never dangling.
type QNameNsRecord = Map<string, Record<string, string> | (Record<string, string> | undefined)[]>;
const qnameNsStore = new WeakMap<object, QNameNsRecord>();

// Lossless capture for xsi:type QNames outside the generated union (open
// world): the occurrence is read with the declared variant, and everything
// that variant would strip is kept here, keyed by the occurrence's value
// object. The serializer re-attaches the original xsi:type attribute and the
// captured content. The channel is deliberately opaque: it never shows up in
// the generated TS types, and the captured extras are the normalized open
// shape (same representation as the xs:any lax tier).
type XsiTypeCapture = {
  /** Original xsi:type of the occurrence, Clark notation. */
  typeQName: QName;
  /**
   * Declared-field entries and captured extras interleaved in document order:
   * [result field key | extra Clark key, occurrence index]. Empty when the
   * declared variant has wildcards (extras then live in the value itself via
   * the wildcard sweep) or carries mixed content (order not modeled there).
   */
  order: DocumentOrderEntry[];
  /** Captured extra child elements by Clark key, in occurrence order. */
  extras: Record<string, unknown[]>;
  /** Undeclared attributes of the slot element: [Clark qname, lexical]. */
  attributes: [string, string][];
};
const xsiCaptureStore = new WeakMap<object, XsiTypeCapture>();

// xsi:type on open-content children (xs:anyType slots, wildcard extras): the
// open shape keeps values type-agnostic, so the annotation rides this opaque
// side channel — container object → child clark key → per-occurrence Clark
// type qname. The serializer re-emits it with a fresh prefix; the identity
// pass reads it so cross-datatype values never compare equal.
const openXsiTypeStore = new WeakMap<object, Map<string, (string | undefined)[]>>();

// A simple-typed slot instantiated with a complex simpleContent type: the
// scalar output cannot hold the derived attributes, so they ride an opaque
// side channel — container object → field key → per-occurrence capture. The
// serializer re-emits the original xsi:type and attributes.
type SimpleContentXsiCapture = {
  typeQName: QName;
  /** Undeclared attributes of the occurrence: [Clark qname, lexical]. */
  attributes: [string, string][];
};
const simpleContentXsiStore = new WeakMap<
  object,
  Map<string, (SimpleContentXsiCapture | undefined)[]>
>();

// Attributes of xsi:nil occurrences: the nil collapse to null drops them, but
// XSD still evaluates attribute key fields on nil elements — container object
// → field key → per-occurrence [Clark qname, lexical, QName bindings] tuples.
// The bindings mirror the non-nil path so QName-typed keys resolve prefixes.
const nilAttributeStore = new WeakMap<object, Map<string, (NilAttr[] | undefined)[]>>();

const qnameTokenIndexes = new WeakMap<object, Set<number>>();
const qnameTokensFor = (lexical: string, schema: AnySchema): boolean[] => {
  const descriptor = findMeta(schema, (m) => m.simpleType)?.simpleType;
  const def = unwrapModifiers(schema)._zod.def;
  if (descriptor?.primitive === "union" && def.type === "union") {
    for (const option of (def as z.core.$ZodUnionDef).options) {
      try {
        if ((option as z.ZodType).safeParse(coerceLexical(lexical, option)).success) {
          return qnameTokensFor(lexical, option);
        }
      } catch {
        /* Try the next union member. */
      }
    }
    return [];
  }
  if (descriptor?.primitive === "list") {
    const array =
      def.type === "pipe" ? unwrapModifiers((def as z.core.$ZodPipeDef).out)._zod.def : def;
    if (array.type === "array") {
      return trimXmlWhitespace(lexical)
        .split(/[\t\n\r ]+/)
        .filter(Boolean)
        .map((token) =>
          qnameTokensFor(token, (array as z.core.$ZodArrayDef).element).some(Boolean),
        );
    }
  }
  // A union member without a descriptor is a non-QName primitive (QName
  // leaves always carry one), so it must not capture prefix bindings.
  const isQName =
    descriptor !== undefined &&
    (descriptor.primitive === "QName" || descriptor.primitive === "NOTATION");
  return trimXmlWhitespace(lexical)
    .split(/[\t\n\r ]+/)
    .filter(Boolean)
    .map(() => isQName);
};

// Prefixes used by a QName lexical (one per whitespace-separated token for
// list values), resolved against the in-scope namespace context.
const qnameBindingsOf = (
  lexical: string,
  namespaceContext: Record<string, string>,
  schema?: AnySchema,
): Record<string, string> | undefined => {
  let bindings: Record<string, string> | undefined;
  const qnameTokens = schema === undefined ? undefined : qnameTokensFor(lexical, schema);
  const indexes = new Set<number>();
  for (const [index, token] of trimXmlWhitespace(lexical)
    .split(/[\t\n\r ]+/)
    .filter(Boolean)
    .entries()) {
    if (qnameTokens !== undefined && !qnameTokens[index]) {
      continue;
    }
    if (token === "") {
      continue;
    }
    const prefix = splitQName(token).prefix;
    const uri = namespaceContext[prefix] ?? (prefix === "" ? "" : undefined);
    if (uri === undefined) {
      continue;
    }
    bindings ??= Object.create(null) as Record<string, string>;
    bindings[prefix] = uri;
    indexes.add(index);
  }
  if (bindings !== undefined && qnameTokens !== undefined) {
    qnameTokenIndexes.set(bindings, indexes);
  }
  return bindings;
};

const recordQNameNs = (
  container: object,
  key: string,
  bindings: Record<string, string> | (Record<string, string> | undefined)[],
): void => {
  recordInto(qnameNsStore, container, key, bindings);
};

// Simple-typed roots have no containing object — keyed by the root schema,
// guarded by the parsed value so a stale entry can never attach to a
// different document.
type RootLexicalEntry = {
  data: unknown;
  lexical?: string;
  qnameNs?: Record<string, string> | undefined;
  /** Simple-typed root instantiated with a complex simpleContent type. */
  simpleContentXsi?: SimpleContentXsiCapture;
};
const rootLexicals = new WeakMap<AnySchema, RootLexicalEntry>();
const primitiveRootLexicals = new WeakMap<AnySchema, Map<unknown, RootLexicalEntry | null>>();
const objectRootLexicals = new WeakMap<object, RootLexicalEntry>();
const expiredRootHistory = new WeakSet<AnySchema>();

const rememberRootLexical = (schema: AnySchema, data: unknown): void => {
  const entry = rootLexicals.get(schema);
  if (entry === undefined) {
    return;
  }
  entry.data = data;
  if (data !== null && typeof data === "object") {
    objectRootLexicals.set(data, entry);
    return;
  }
  let history = primitiveRootLexicals.get(schema);
  if (history === undefined) {
    history = new Map();
    primitiveRootLexicals.set(schema, history);
  }
  const previous = history.get(data);
  // Plain primitive values cannot carry provenance. Equal QName strings from
  // different namespace contexts require an explicit serialization context.
  if (
    previous === null ||
    (previous !== undefined && !valuesEqual(previous.qnameNs ?? {}, entry.qnameNs ?? {}))
  ) {
    history.set(data, null);
  } else {
    history.set(data, entry);
  }
  // Avoid retaining every distinct primitive ever parsed with a long-lived schema.
  if (history.size > 256) {
    expiredRootHistory.add(schema);
    history.delete(history.keys().next().value);
  }
};

const rootLexicalFor = (
  schema: AnySchema,
  data: unknown,
  explicitNamespaces?: Record<string, string>,
): RootLexicalEntry | undefined => {
  if (data === null || data === undefined) {
    return undefined;
  }
  const entry =
    data !== null && typeof data === "object"
      ? objectRootLexicals.get(data)
      : primitiveRootLexicals.get(schema)?.get(data);
  if (explicitNamespaces !== undefined) {
    return { ...(entry ?? { data }), qnameNs: explicitNamespaces };
  }
  if (entry === null) {
    throw new Error(
      "Ambiguous QName root value: pass serializeXml's rootNamespaces option to select its namespace context",
    );
  }
  if (
    findRootMeta(schema)?.qnameValue &&
    (typeof data !== "string" || qnameTokensFor(data, peelOnce(schema)).some(Boolean)) &&
    (entry === undefined || (typeof data !== "object" && expiredRootHistory.has(schema)))
  ) {
    throw new Error(
      "QName root value has no retained namespace context: pass serializeXml's rootNamespaces option",
    );
  }
  return entry;
};

const recordInto = <V>(
  store: WeakMap<object, Map<string, V>>,
  container: object,
  key: string,
  entry: V,
): void => {
  let record = store.get(container);
  if (record === undefined) {
    record = new Map();
    store.set(container, record);
  }
  record.set(key, entry);
};

const recordLexical = (
  container: object,
  key: string,
  lexical: string | (string | undefined)[],
): void => {
  recordInto(lexicalStore, container, key, lexical);
};

// zod's safeParse rebuilds the data tree, so entries keyed by the walked
// objects would be unreachable from the validated result. The two trees are
// structurally isomorphic — re-key the recording onto its counterpart. Any
// side-channel payload rides through unchanged: the stores differ only in
// what they hold under each container.
const transferRecord = <V>(
  store: WeakMap<object, V>,
  walked: object,
  parsed: object,
  mode: TransferMode,
): void => {
  const record = store.get(walked);
  if (record !== undefined) {
    if (mode === "move") {
      store.delete(walked);
    }
    store.set(parsed, record);
  }
};

// One occurrence of an index-aligned side channel:
// container object → field key → occurrence index.
const occurrenceAt = <V>(
  store: WeakMap<object, Map<string, (V | undefined)[]>>,
  obj: object,
  key: string,
  index: number,
): V | undefined => store.get(obj)?.get(key)?.[index];
// mode "copy" (serializeXml) duplicates the side channels onto the validated
// tree: the caller's data keeps its recordings, so repeated serialization of
// one parsed tree keeps full fidelity.
const transferLexicals = (walked: unknown, parsed: unknown, mode: TransferMode = "move"): void => {
  if (
    walked === null ||
    parsed === null ||
    typeof walked !== "object" ||
    typeof parsed !== "object"
  ) {
    return;
  }
  transferRecord(lexicalStore, walked, parsed, mode);
  transferRecord(substQNameStore, walked, parsed, mode);
  transferRecord(openXsiTypeStore, walked, parsed, mode);
  transferRecord(simpleContentXsiStore, walked, parsed, mode);
  transferRecord(nilAttributeStore, walked, parsed, mode);
  transferRecord(qnameNsStore, walked, parsed, mode);
  documentOrderTracker.transfer(walked, parsed, mode);
  transferRecord(xsiCaptureStore, walked, parsed, mode);
  if (Array.isArray(walked) || Array.isArray(parsed)) {
    if (Array.isArray(walked) && Array.isArray(parsed)) {
      const n = Math.min(walked.length, parsed.length);
      for (let i = 0; i < n; i++) {
        transferLexicals(walked[i], parsed[i], mode);
      }
    }
    return;
  }
  for (const [key, value] of Object.entries(walked)) {
    transferLexicals(value, (parsed as Record<string, unknown>)[key], mode);
  }
};

// A retained lexical is only re-emitted when it still denotes the value being
// serialized — mutated or hand-built data falls back to canonical lexing.
const storedLexicalFor = (
  stored: string | undefined,
  value: unknown,
  itemSchema: AnySchema,
): string | undefined => {
  if (stored === undefined) {
    return undefined;
  }
  try {
    const whiteSpace = findFacetsMeta(itemSchema)?.whiteSpace;
    const coerced = coerceLexical(applyWhiteSpace(stored, whiteSpace), itemSchema, true);
    if (valuesEqual(coerced, value)) {
      return stored;
    }
    const parsed = (itemSchema as z.ZodType).safeParse(coerced);
    return parsed.success && valuesEqual(parsed.data, value) ? stored : undefined;
  } catch {
    return undefined;
  }
};

// Fixed constraints compare in the VALUE space (cvc-elt): the declared fixed
// lexical is coerced through the same branch-agreed path as the instance
// lexical, so a union member mismatch ("2" the int vs "false" the boolean)
// rejects even when naively coerced JS values would coincidentally compare
// equal. Structured values compare canonical lexicals (item-wise for lists).
const fixedValueSatisfied = (
  value: unknown,
  meta: { fixedLexical?: string; fixedValue?: unknown; datatype?: XsdDatatypeName },
  itemSchema: AnySchema,
): boolean => {
  const lexical =
    meta.fixedLexical ?? (typeof meta.fixedValue === "string" ? meta.fixedValue : undefined);
  if (lexical === undefined) {
    return true;
  }
  const datatype = meta.datatype;
  if (datatype !== undefined) {
    try {
      // coerceLexical returns the pre-transform lexical for structured pipes,
      // so strings go through the normalizing parser first.
      const fixedItems =
        trimXmlWhitespace(lexical) === "" ? [] : trimXmlWhitespace(lexical).split(/[\t\n\r ]+/);
      const values = Array.isArray(value) ? value : [value];
      return (
        values.length === fixedItems.length &&
        values.every((item, i) => xsdOrderCompare(datatype, item, fixedItems[i] ?? "") === 0)
      );
    } catch {
      return false;
    }
  }
  try {
    const whiteSpace = findFacetsMeta(itemSchema)?.whiteSpace;
    return valuesEqual(
      coerceLexical(applyWhiteSpace(lexical, whiteSpace), itemSchema, true),
      value,
    );
  } catch {
    return false;
  }
};

// Field-level fixed enforcement for values the schema does not constrain:
// union-typed fixeds carry no z.literal (the member type accepting the
// declared lexical decides the value — only the runtime's branch-agreed
// coercion knows it), so the check rides the meta.
const coerceFieldLexical = (
  raw: unknown,
  field: FieldAnalysis,
  fieldMeta: XmlFieldMeta,
): unknown => {
  const value = coerceLexical(raw, field.itemSchema);
  if (
    !field.hasFixed &&
    (fieldMeta.fixedLexical !== undefined || typeof fieldMeta.fixedValue === "string") &&
    !fixedValueSatisfied(value, fieldMeta, field.itemSchema)
  ) {
    throw new Error(
      `Invalid lexical ${JSON.stringify(raw)}: value does not match the fixed value ${JSON.stringify(fieldMeta.fixedLexical ?? fieldMeta.fixedValue)}`,
    );
  }
  return value;
};

// Serialize a leaf, preferring the lexical retained at parse time.
const serializeStoredLeaf = (
  fieldMeta: XmlFieldMeta,
  itemSchema: AnySchema,
  value: unknown,
  stored: string | undefined,
): string => {
  // The declared fixed lexical is preferred when it denotes the value (fixed
  // constraints compare in the value space — "1" is the boolean true), but an
  // instance lexical that resolves through a different union member ("abcd
  // edfgh" vs the fixed "abcd edfgh ") must be re-emitted as-is. The
  // datatype-gated tail covers structured values the guard cannot compare
  // (the refine already enforced the constraint); anything else falls back
  // to the canonical form so a mutated value never hides behind the fixed
  // lexical.
  const lexical =
    storedLexicalFor(fieldMeta.fixedLexical, value, itemSchema) ??
    storedLexicalFor(stored, value, itemSchema) ??
    (fieldMeta.datatype === undefined ? undefined : fieldMeta.fixedLexical);
  const serialized =
    lexical === undefined ? serializeFieldLeaf(fieldMeta, itemSchema, value) : escapeXml(lexical);
  const facets = findFacetsMeta(itemSchema);
  if (facets !== undefined) {
    checkLexicalFacets(decodeXmlEntities(serialized), itemSchema, facets);
  }
  return serialized;
};

// ---------------------------------------------------------------------------
// XML node lookup
// ---------------------------------------------------------------------------

const findAttributeValue = (
  node: Record<string, unknown>,
  qname: string,
  namespaceContext: Record<string, string>,
): unknown => {
  const expected = splitClark(qname);
  for (const [key, value] of Object.entries(node)) {
    if (!key.startsWith("@_")) {
      continue;
    }
    const { prefix, local } = splitQName(key.slice(2));
    if (
      local === expected.local &&
      nsForAttribute(prefix, namespaceContext) === expected.namespace
    ) {
      return value;
    }
  }
  return undefined;
};

const findElementValues = (
  node: Record<string, unknown>,
  qname: string,
  namespaceContext: Record<string, string>,
  substitutes: readonly QName[] = [],
): { value: unknown; qname: QName; rawKey: string }[] => {
  const expected = [qname, ...substitutes].map((q) => splitClark(q));
  const matches: { value: unknown; qname: QName; rawKey: string }[] = [];
  for (const [key, item] of orderedNodeEntries(node)) {
    if (key.startsWith("@_") || key === "#text" || key === "#cdata") {
      continue;
    }
    const { prefix, local } = splitQName(key);
    const namespace = nsForElement(prefix, contextFor(item, namespaceContext));
    const match = expected.find(
      (e) => e.local === local && (namespace === e.namespace || (e.namespace === "" && !prefix)),
    );
    if (match !== undefined) {
      matches.push({ value: item, qname: `{${match.namespace}}${match.local}`, rawKey: key });
    }
  }
  return matches;
};

const findSubstElementMeta = (schema: AnySchema): QName | undefined =>
  findMeta(schema, (m) => m.substElement)?.substElement;

// The schema to read or serialize one element occurrence with. A
// substitution-group head field's schema is a union of per-element options,
// each tagged with its element qname (XmlMeta.substElement); the option
// whose qname matches the actual tag wins — head tags included, since the
// union itself is not the head's type. Any other field schema passes through
// unchanged.
const substitutionSchemaFor = (tagQName: string, headSchema: AnySchema): AnySchema => {
  const def = unwrapModifiers(headSchema)._zod.def;
  if (def.type !== "union") {
    return headSchema;
  }
  for (const option of (def as z.core.$ZodUnionDef).options) {
    if (findSubstElementMeta(option as AnySchema) === tagQName) {
      return option as AnySchema;
    }
  }
  return headSchema;
};

// ---------------------------------------------------------------------------
// xsi:type polymorphism. Codegen emits a slot (element field or root element)
// whose declared complex type is abstract or has known derived types as
// z.discriminatedUnion("xsiType", [declaredVariant, ...derivedVariants]).
// Each variant is the type's object schema extended with a synthetic xsiType
// literal property and registered with the type's qname. The runtime reads
// the xsi:type attribute to pick the variant, injects the xsiType field so
// validation dispatches, and never serializes that field as content.
// ---------------------------------------------------------------------------

const xsiTypeUnionDef = (schema: AnySchema): z.core.$ZodDiscriminatedUnionDef | undefined => {
  const def = unwrapModifiers(schema)._zod.def;
  if (def.type !== "union" || !("discriminator" in def)) {
    return undefined;
  }
  return def.discriminator === XSI_TYPE_FIELD
    ? (def as z.core.$ZodDiscriminatedUnionDef)
    : undefined;
};

// Type qname of a union variant, from its xmlRegistry entry.
const xsiTypeOptionQName = (option: AnySchema): QName | undefined => findObjectMeta(option)?.qname;

// The xsi:type attribute of an element node, resolved against the element's
// in-scope namespace map to Clark notation. Unresolvable prefixes yield
// undefined (treated as no xsi:type).
const readXsiTypeAttr = (
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
): QName | undefined => {
  const raw = findAttributeValue(node, `{${XSI_NS}}type`, namespaceContext);
  if (typeof raw !== "string") {
    return undefined;
  }
  const { prefix, local } = splitQName(trimXmlWhitespace(raw));
  // An unprefixed value resolves through the default namespace; with none in
  // scope that is the empty namespace (Clark `{}local`), not "unresolvable".
  const namespace = prefix ? namespaceContext[prefix] : (namespaceContext[""] ?? "");
  return namespace === undefined ? undefined : `{${namespace}}${local}`;
};

// The blocked-derivation check shared by both xsi:type block paths: if any
// of the type's derivation methods is blocked, the cvc-elt block rule forbids
// the xsi:type.
const throwIfBlockedXsiType = (
  xsiType: QName,
  methods: string[],
  blocked: ReadonlySet<string>,
): void => {
  const hit = methods.find((method) => blocked.has(method));
  if (hit !== undefined) {
    throw new Error(
      `xsi:type "${xsiType}" derives by ${hit}, blocked by the element or type declaration`,
    );
  }
};

// xsi:type validity on simple-typed read paths (cvc-elt): the xsi:type must
// be the declared type or validly derived from it, and no derivation step
// may use a method the element/type declaration blocks. Unknown xsi:types
// (not known to the module) stay lenient — they may come from schemas the
// generator never saw.
const checkXsiTypeValidity = (
  xsiType: QName,
  meta: {
    declaredType?: QName;
    derivations?: Record<QName, string[]>;
    ancestors?: QName[];
    knownTypes?: QName[];
    block?: string[];
  },
): void => {
  if (meta.declaredType === undefined || xsiType === meta.declaredType) {
    return;
  }
  const methods = meta.derivations?.[xsiType];
  if (methods !== undefined) {
    throwIfBlockedXsiType(xsiType, methods, new Set(meta.block ?? []));
    return;
  }
  if (meta.ancestors?.includes(xsiType) === true || meta.knownTypes?.includes(xsiType) === true) {
    throw new Error(
      `xsi:type "${xsiType}" is not derived from the declared type "${meta.declaredType}"`,
    );
  }
};

// Undeclared attributes of an element occurrence, in document order. xsi:*
// attributes are processor directives and xmlns declarations are rebuilt by
// the serializer.
const undeclaredAttributesOf = (
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
): [string, string][] => {
  const context = withNamespaceContext(namespaceContext, node);
  const attributes: [string, string][] = [];
  for (const [key, raw] of Object.entries(node)) {
    if (!key.startsWith("@_") || key === "@_xmlns" || key.startsWith("@_xmlns:")) {
      continue;
    }
    const { prefix, local } = splitQName(key.slice(2));
    const namespace = prefix ? (context[prefix] ?? "") : "";
    if (namespace === XSI_NS) {
      continue;
    }
    attributes.push([`{${namespace}}${local}`, String(raw)]);
  }
  return attributes;
};

// A simple-typed slot/root instantiated with a complex simpleContent type:
// capture the derived attributes and the xsi:type QName so serialization can
// re-emit them. The declared simple type has no attributes of its own, so
// every non-xsi attribute belongs to the derived type.
const simpleContentXsiCaptureOf = (
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  meta: { complexXsiTypes?: QName[] },
): SimpleContentXsiCapture | undefined => {
  if (meta.complexXsiTypes === undefined) {
    return undefined;
  }
  const xsiType = readXsiTypeAttr(node, namespaceContext);
  if (xsiType === undefined || !meta.complexXsiTypes.includes(xsiType)) {
    return undefined;
  }
  return {
    typeQName: xsiType,
    attributes: undeclaredAttributesOf(node, namespaceContext),
  };
};

// Read one occurrence of a polymorphic slot: dispatch on xsi:type to the
// matching variant schema (options[0] is the declared type). An absent or
// declared-type xsi:type reads as the declared type; the discriminant is
// injected only for known derived types. An unknown xsi:type also reads as
// the declared type, but the original QName and the content the declared
// variant strips are captured for lossless re-serialization (XsiTypeCapture).
const readXsiTypeOccurrence = (
  unionDef: z.core.$ZodDiscriminatedUnionDef,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  walk?: WalkCtx,
  unionSchema?: AnySchema,
  elementBlock?: string[],
  read: ReadCtx = NO_LEXICAL_RETENTION,
): Record<string, unknown> => {
  const options = unionDef.options as readonly AnySchema[];
  const declared = options[0];
  if (declared === undefined) {
    throw new Error("xsi:type union without a declared-type option");
  }
  const xsiType = readXsiTypeAttr(node, namespaceContext);
  // block enforcement: the element declaration's block plus the declared
  // type's own block forbid xsi:type derivations by the blocked method.
  if (xsiType !== undefined && unionSchema !== undefined) {
    const unionMeta = findMeta(
      unionSchema,
      (m) => m.derivations !== undefined || m.block !== undefined,
    );
    const methods = unionMeta?.derivations?.[xsiType];
    if (methods !== undefined) {
      throwIfBlockedXsiType(
        xsiType,
        methods,
        new Set([...(unionMeta?.block ?? []), ...(elementBlock ?? [])]),
      );
    }
  }
  const derived =
    xsiType === undefined
      ? undefined
      : options.slice(1).find((option) => xsiTypeOptionQName(option) === xsiType);
  // An unknown xsi:type captures what the declared variant strips, merging
  // extras into the variant's document-order recording — force it even where
  // the gate would otherwise skip (single-field declared types).
  const mayCapture =
    derived === undefined && xsiType !== undefined && xsiType !== xsiTypeOptionQName(declared);
  const value = readObject(derived ?? declared, node, namespaceContext, mayCapture, walk, read);
  if (derived !== undefined && xsiType !== undefined) {
    value[XSI_TYPE_FIELD] = xsiType;
    return value;
  }
  if (xsiType !== undefined && xsiType !== xsiTypeOptionQName(declared)) {
    captureUnknownXsiType(declared, node, namespaceContext, value, xsiType);
  }
  return value;
};

// Capture what the declared variant stripped from an unknown-xsi:type
// occurrence (see XsiTypeCapture): undeclared attributes, and extra child
// elements in the normalized open shape, interleaved with the declared
// fields in document order. When the declared variant has wildcards, extras
// already live in the value via the wildcard sweep — capturing them again
// would double them, so only the xsi:type QName is recorded.
const captureUnknownXsiType = (
  declared: AnySchema,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  value: Record<string, unknown>,
  typeQName: QName,
): void => {
  const fields = findFieldsMeta(declared) ?? {};
  const fieldList = Object.values(fields);
  if (fieldList.some((f) => f.kind === "any" || f.kind === "anyAttribute")) {
    xsiCaptureStore.set(value, { typeQName, order: [], extras: {}, attributes: [] });
    return;
  }
  const context = withNamespaceContext(namespaceContext, node);
  // The declared element field (result key) owning a raw child tag, with the
  // same leniency as findElementValues: an unqualified field also matches
  // unprefixed elements in the inherited default namespace.
  const elementFields = Object.entries(fields).filter(([, f]) => f.kind === "element");
  const fieldKeyFor = (clark: string, prefix: string): string | undefined => {
    const actual = splitClark(clark);
    for (const [key, fieldMeta] of elementFields) {
      for (const candidate of [fieldMeta.qname, ...(fieldMeta.substitutes ?? [])]) {
        const expected = splitClark(candidate);
        if (
          actual.local === expected.local &&
          (actual.namespace === expected.namespace || (expected.namespace === "" && prefix === ""))
        ) {
          return key;
        }
      }
    }
    return undefined;
  };

  const knownAttributes = new Set(
    fieldList.filter((f) => f.kind === "attribute").map((f) => f.qname),
  );
  const attributes: [string, string][] = [];
  for (const [key, raw] of Object.entries(node)) {
    if (!key.startsWith("@_") || key === "@_xmlns" || key.startsWith("@_xmlns:")) {
      continue;
    }
    const { prefix, local } = splitQName(key.slice(2));
    const namespace = prefix ? (context[prefix] ?? "") : "";
    // xsi:* attributes are processor directives; xsi:type is re-emitted from
    // typeQName.
    if (namespace === XSI_NS) {
      continue;
    }
    const clark = `{${namespace}}${local}`;
    if (!knownAttributes.has(clark as QName)) {
      attributes.push([clark, String(raw)]);
    }
  }

  // Merge the declared fields' document-order recording (a subsequence of the
  // node's children) with the captured extras into one sequence.
  const retained = documentOrderTracker.orderOf(value) ?? [];
  let retainedIndex = 0;
  const order: DocumentOrderEntry[] = [];
  const extras: Record<string, unknown[]> = {};
  for (const [rawKey, rawValue] of documentOrderTracker.childOrderOf(node) ??
    Object.entries(node)) {
    if (rawKey.startsWith("@_") || rawKey === "#text" || rawKey === "#cdata") {
      continue;
    }
    const { prefix } = splitQName(rawKey);
    for (const item of toArray(rawValue)) {
      const clark = rawChildClarkKey(rawKey, item, context);
      const key = fieldKeyFor(clark, prefix);
      if (key === undefined) {
        const list = extras[clark] ?? [];
        extras[clark] = list;
        const itemNode =
          item !== null && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
        list.push(itemNode === undefined ? item : openWalk(itemNode, contextFor(item, context)));
        // The extra's own xsi:type rides the open side channel too.
        if (itemNode !== undefined) {
          const extraXsiType = readXsiTypeAttr(itemNode, contextFor(item, context));
          if (extraXsiType !== undefined) {
            let record = openXsiTypeStore.get(value);
            if (record === undefined) {
              record = new Map();
              openXsiTypeStore.set(value, record);
            }
            let types = record.get(clark);
            if (types === undefined) {
              types = [];
              record.set(clark, types);
            }
            types[list.length - 1] = extraXsiType;
          }
        }
        order.push([clark, list.length - 1]);
        continue;
      }
      const retainedEntry = retained[retainedIndex];
      if (retainedEntry !== undefined && retainedEntry[0] === key) {
        order.push(retainedEntry);
        retainedIndex++;
      }
      // Otherwise the occurrence was claimed but dropped from the value
      // (e.g. overflow of a scalar field) — it stays dropped.
    }
  }
  xsiCaptureStore.set(value, { typeQName, order, extras, attributes });
};

const extractRoot = (
  parsed: Record<string, unknown>,
  expectedQName: string,
): {
  root: Record<string, unknown>;
  namespaceContext: Record<string, string>;
} => {
  const expected = splitClark(expectedQName);
  const entry = Object.entries(parsed).find(([key, value]) => {
    const node =
      value && typeof value === "object"
        ? ((Array.isArray(value) ? value[0] : value) as Record<string, unknown>)
        : {};
    const namespaceContext = withNamespaceContext({}, node);
    const { prefix, local } = splitQName(key);
    return (
      local === expected.local && nsForElement(prefix, namespaceContext) === expected.namespace
    );
  });
  if (!entry) {
    throw new Error(`Root element '${expectedQName}' not found in XML payload`);
  }
  if (Array.isArray(entry[1])) {
    // A repeated root tag parses to an array — treating its first item as the
    // root would silently drop siblings.
    throw new Error(
      `XML payload contains ${entry[1].length} '${expectedQName}' root elements; expected exactly one`,
    );
  }
  if (entry[1] && typeof entry[1] === "object") {
    const root = entry[1] as Record<string, unknown>;
    return { root, namespaceContext: withNamespaceContext({}, root) };
  }
  return { root: { "#text": entry[1] }, namespaceContext: {} };
};

// ---------------------------------------------------------------------------
// Reading: XML nodes → data, driven by the schema + registry
// ---------------------------------------------------------------------------

// Canonical re-serialization is only unsafe where the lexical carries meaning
// the value cannot reconstruct: lexical-space facets (pattern, enumeration,
// whiteSpace) and exact order/fraction digits. Those fields keep their
// parse-time lexical even by default, so serialized output still satisfies the
// schema; every other leaf serializes canonically unless the caller opts into
// full retention. A declared fixed/default lexical needs no such guard — the
// constraint is value-space, so the canonical form is valid.
const lexicalRequired = (schema: AnySchema): boolean => findFacetsMeta(schema) !== undefined;

// Remaining claim capacity of one wildcard in a content model. An unbounded
// wildcard absorbs any number of overflow occurrences; a bounded one spends
// `remaining` down as the fields it admits overflow onto it.
type WildcardClaimBudget = { unbounded: boolean; remaining: number };

const wildcardClaimBudget = (maxOccurs: number | "unbounded"): WildcardClaimBudget =>
  maxOccurs === "unbounded"
    ? { unbounded: true, remaining: 0 }
    : { unbounded: false, remaining: maxOccurs };

// Occurrence budget of a scalar element field: its own declared capacity plus
// the overflow the content model's wildcards can still claim for it.
type OccurrenceBudget = {
  capacity: number | "unbounded";
  wildcardOverflow?: readonly WildcardClaimBudget[] | undefined;
};

// Charge `overflow` occurrences against the admitting wildcards' remaining
// capacity, spending the first wildcards that still have room. Returns whether
// the overflow fits, plus the capacity available at claim time for the error
// message. An unbounded admitting wildcard absorbs any overflow and leaves the
// bounded wildcards' capacity untouched.
const claimWildcardOverflow = (
  overflow: number,
  budgets: readonly WildcardClaimBudget[],
): { fits: boolean; available: number } => {
  if (budgets.some((budget) => budget.unbounded)) {
    return { fits: true, available: Number.POSITIVE_INFINITY };
  }
  const available = budgets.reduce((sum, budget) => sum + budget.remaining, 0);
  if (overflow > available) {
    return { fits: false, available };
  }
  let need = overflow;
  for (const budget of budgets) {
    const take = Math.min(need, budget.remaining);
    budget.remaining -= take;
    need -= take;
  }
  return { fits: true, available };
};

const readObject = (
  schema: AnySchema,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  forceOrderRecording = false,
  walk?: WalkCtx,
  read: ReadCtx = NO_LEXICAL_RETENTION,
): Record<string, unknown> => {
  const fields = findFieldsMeta(schema) ?? {};
  const shape = objectDefOf(schema)?.shape ?? {};
  // Element qnames declared on this object: a tag that exactly names one of
  // them belongs to that field, not to a sibling head's substitution group
  // (the exact particle match wins over substitution-group membership).
  const exactElementQNames = new Set(
    Object.values(fields).flatMap((f) =>
      f.kind === "element"
        ? [f.qname]
        : f.kind === "choice"
          ? (f.choice?.branches.map((b) => b.qname) ?? [])
          : [],
    ),
  );
  // Null prototype: an XSD element named __proto__ must become an own property,
  // not a silent prototype mutation.
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const fieldList = Object.values(fields);
  const hasTextField = fieldList.some((f) => f.kind === "text");
  const hasAny = fieldList.some((f) => f.kind === "any");
  const hasAnyAttribute = fieldList.some((f) => f.kind === "anyAttribute");
  const hasChoice = fieldList.some((f) => f.kind === "choice");
  // Recording document order is dead work unless it can differ from schema
  // order: mixed content always takes the schema-order path, and a single
  // element field without wildcards or substitution members replays as its
  // value array either way (substitutes parse grouped by raw tag, so the
  // recording restores their interleaving). xsi:type slots are the exception
  // (forceOrderRecording): an unknown xsi:type capture merges extras into the
  // recording even for single-field declared variants.
  const recordOrder =
    !hasTextField &&
    (forceOrderRecording ||
      hasAny ||
      hasChoice ||
      fieldList.filter((f) => f.kind === "element").length > 1 ||
      fieldList.some((f) => f.kind === "element" && (f.substitutes?.length ?? 0) > 0));
  const elementReads: ElementRead[] = [];
  // Position-aware occurrence claiming: a scalar element field preceded by a
  // matching wildcard claims its occurrence from the END — the wildcard owns
  // the earlier ones (sequence: xs:any, e). Without this the field swallows
  // the wildcard's occurrence (a processContents="skip" slot would be
  // validated).
  const targetNamespace = splitClark(findObjectMeta(schema)?.qname ?? "{}").namespace;
  const anyWildcards = fieldList.filter((f) => f.kind === "any");
  // Claim capacity of each wildcard, shared by every field it admits: a
  // wildcard's maxOccurs bounds how many elements it can claim in the content
  // model as a whole, so one claim is spent for all consumers — see readField.
  const wildcardBudgets = anyWildcards.map((wildcard) => ({
    wildcard,
    claim: wildcardClaimBudget(wildcard.maxOccurs ?? 1),
  }));
  const scalarFromEnd = new Set<string>();
  let elementOrdinal = 0;
  for (const [key, fieldMeta] of Object.entries(fields)) {
    const fieldSchema = shape[key];
    if (!fieldSchema) {
      continue;
    }
    const fieldQnames =
      fieldMeta.kind === "element"
        ? [fieldMeta.qname, ...(fieldMeta.substitutes ?? [])]
        : fieldMeta.kind === "choice"
          ? (fieldMeta.choice?.branches.map((b) => b.qname) ?? [])
          : [];
    // A wildcard whose namespace constraint admits this element can claim the
    // occurrences the field does not keep: a preceding one takes everything
    // but the last (from-end), a following one takes everything but the first
    // (the sweep's seen-count). Overflow is then the wildcard's, not a
    // duplicate — see sweepWildcards.
    const admitsField = (w: XmlFieldMeta): boolean =>
      fieldQnames.some((q) =>
        wildcardAllows(w.namespaceConstraint ?? "##any", targetNamespace, splitClark(q).namespace),
      );
    const wildcardClaimsOverflow = fieldQnames.length > 0 && anyWildcards.some(admitsField);
    // Occurrence budget: the field keeps its declared capacity (a scalar
    // particle, or the same-qname particles collapsed into one key), and the
    // overflow is the admitting wildcards' to claim — each charged against its
    // own remaining capacity, which the whole content model shares.
    const occurrenceBudget: OccurrenceBudget = {
      capacity: fieldMeta.occurrenceCapacity ?? 1,
      wildcardOverflow: wildcardClaimsOverflow
        ? wildcardBudgets.filter((budget) => admitsField(budget.wildcard)).map((b) => b.claim)
        : undefined,
    };
    const claimFromEnd =
      fieldMeta.kind === "element" &&
      !analyzeField(fieldSchema).isArray &&
      wildcardClaimsOverflow &&
      anyWildcards.some(
        (w) => w.position !== undefined && w.position <= elementOrdinal && admitsField(w),
      );
    if (fieldMeta.kind === "element" || fieldMeta.kind === "choice") {
      elementOrdinal++;
    }
    if (claimFromEnd) {
      for (const q of [fieldMeta.qname, ...(fieldMeta.substitutes ?? [])]) {
        scalarFromEnd.add(q);
      }
    }
    const {
      present,
      value,
      lexical,
      substQNames,
      qnameNs,
      claimed,
      openXsiTypes,
      simpleContentXsi,
      nilAttributes,
    } =
      fieldMeta.kind === "choice"
        ? readChoiceField(
            fieldMeta,
            fieldSchema,
            node,
            namespaceContext,
            childWalk(walk, key),
            read,
          )
        : readField(
            fieldMeta,
            fieldSchema,
            node,
            namespaceContext,
            exactElementQNames,
            childWalk(walk, key),
            claimFromEnd,
            occurrenceBudget,
            read,
          );
    if (recordOrder && claimed !== undefined && claimed.length > 0) {
      elementReads.push({ key, isArray: analyzeField(fieldSchema).isArray, claimed });
    }
    if (present) {
      result[key] = value;
      if (
        lexical !== undefined &&
        (read.retainLexicals ||
          lexicalRequired(fieldSchema) ||
          (fieldMeta.kind === "choice" &&
            fieldMeta.choice?.branches.some((branch) => {
              const branchSchema = choiceBranchSchema(fieldSchema, branch.tag);
              return branchSchema !== undefined && lexicalRequired(branchSchema);
            })))
      ) {
        recordLexical(result, key, lexical);
      }
      if (substQNames !== undefined) {
        recordInto(substQNameStore, result, key, substQNames);
      }
      if (qnameNs !== undefined) {
        recordQNameNs(result, key, qnameNs);
      }
      if (openXsiTypes !== undefined) {
        recordInto(openXsiTypeStore, result, key, openXsiTypes);
      }
      if (simpleContentXsi !== undefined) {
        recordInto(simpleContentXsiStore, result, key, simpleContentXsi);
      }
      if (nilAttributes !== undefined) {
        recordInto(nilAttributeStore, result, key, nilAttributes);
      }
    }
  }
  if (hasAny || hasAnyAttribute) {
    // Scalar element fields hold exactly one occurrence (readField takes the
    // first — the last when a preceding wildcard claimed the earlier ones);
    // further occurrences of their qname are wildcard extras. Substitution
    // members count as the head's occurrences.
    const scalarElements = new Set(
      Object.entries(fields)
        .filter(
          ([key, f]) => f.kind === "element" && shape[key] && !analyzeField(shape[key]).isArray,
        )
        .flatMap(([, f]) => [f.qname, ...(f.substitutes ?? [])]),
    );
    sweepWildcards(result, node, fieldList, namespaceContext, {
      any: hasAny,
      anyAttribute: hasAnyAttribute,
      scalarElements,
      scalarFromEnd,
      targetNamespace,
      budgets: wildcardBudgets,
    });
  }
  if (recordOrder) {
    const extraContext = hasAny ? withNamespaceContext(namespaceContext, node) : undefined;
    documentOrderTracker.record(
      result,
      node,
      elementReads,
      extraContext === undefined
        ? undefined
        : (rawKey, rawValue) => rawChildClarkKey(rawKey, rawValue, extraContext),
    );
  }
  if (walk !== undefined) {
    const choices = findChoicesMeta(schema);
    if (choices !== undefined) {
      for (const message of choiceGroupIssues(choices, result)) {
        walk.issues.push({ code: "custom", message, path: [...walk.path], input: result });
      }
    }
  }
  return result;
};

// Visitor gate for walkChildren: return false to skip the entry. The wildcard
// sweep excludes declared fields this way; openWalk accepts everything.
type ChildAccept = {
  attribute?: (namespace: string, local: string) => boolean;
  element?: (namespace: string, local: string, prefix: string) => boolean;
};

const nsForElement = (prefix: string, ctx: Record<string, string>): string =>
  prefix ? (ctx[prefix] ?? "") : (ctx[""] ?? "");
const nsForAttribute = (prefix: string, ctx: Record<string, string>): string =>
  prefix ? (ctx[prefix] ?? "") : "";

const contextFor = (rawValue: unknown, base: Record<string, string>): Record<string, string> => {
  const itemNode =
    rawValue !== null && typeof rawValue === "object"
      ? (rawValue as Record<string, unknown>)
      : undefined;
  return itemNode ? withNamespaceContext(base, itemNode) : base;
};

// Clark key of a raw child entry: per-item namespace context, since repeated
// siblings may redeclare prefixes.
const rawChildClarkKey = (
  rawKey: string,
  rawValue: unknown,
  context: Record<string, string>,
): string => {
  const { prefix, local } = splitQName(rawKey);
  return `{${nsForElement(prefix, contextFor(rawValue, context))}}${local}`;
};

// Shared walk over a parsed node's content entries, into the normalized open
// shape: character data and xmlns declarations are skipped, attributes resolve
// to '@'-prefixed clark keys, elements to clark keys with the namespace
// resolved per item (repeated siblings may redeclare prefixes), and
// repeated child keys accumulate into arrays. Returns whether anything was
// written.
const walkChildren = (
  target: Record<string, unknown>,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  accept: ChildAccept = {},
): boolean => {
  const context = withNamespaceContext(namespaceContext, node);
  let wrote = false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "#text" || key === "#cdata" || key === "@_xmlns" || key.startsWith("@_xmlns:")) {
      continue;
    }
    if (key.startsWith("@_")) {
      const { prefix, local } = splitQName(key.slice(2));
      const ns = nsForAttribute(prefix, context);
      if (ns === XSI_NS || accept.attribute?.(ns, local) === false) {
        continue;
      }
      target[`@${ns ? `{${ns}}` : ""}${local}`] = value === undefined ? value : String(value);
      wrote = true;
      continue;
    }
    const { prefix, local } = splitQName(key);
    for (const item of toArray(value)) {
      if (
        accept.element?.(nsForElement(prefix, contextFor(item, context)), local, prefix) === false
      ) {
        continue;
      }
      const childKey = rawChildClarkKey(key, item, context);
      const itemNode =
        item !== null && typeof item === "object" ? (item as Record<string, unknown>) : undefined;
      // xsi:type on an open-content child rides the side channel (the open
      // shape is type-agnostic); resolved to Clark notation here.
      if (itemNode !== undefined) {
        const xsiType = readXsiTypeAttr(itemNode, contextFor(item, context));
        if (xsiType !== undefined) {
          const existing = target[childKey];
          const index = existing === undefined ? 0 : Array.isArray(existing) ? existing.length : 1;
          let record = openXsiTypeStore.get(target);
          if (record === undefined) {
            record = new Map();
            openXsiTypeStore.set(target, record);
          }
          let list = record.get(childKey);
          if (list === undefined) {
            list = [];
            record.set(childKey, list);
          }
          list[index] = xsiType;
        }
      }
      const childValue = itemNode ? openWalk(itemNode, context) : item;
      const existing = target[childKey];
      if (existing === undefined) {
        target[childKey] = childValue;
      } else if (Array.isArray(existing)) {
        existing.push(childValue);
      } else {
        target[childKey] = [existing, childValue];
      }
      wrote = true;
    }
  }
  return wrote;
};

// xs:any / xs:anyAttribute (lax tier): unmatched children captured in open shape.
const sweepWildcards = (
  result: Record<string, unknown>,
  node: Record<string, unknown>,
  fieldList: XmlFieldMeta[],
  namespaceContext: Record<string, string>,
  wildcards: {
    any: boolean;
    anyAttribute: boolean;
    scalarElements?: Set<string>;
    scalarFromEnd?: Set<string>;
    targetNamespace: string;
    budgets: { wildcard: XmlFieldMeta; claim: WildcardClaimBudget }[];
  },
): void => {
  const knownElements = new Set(
    fieldList.flatMap((f) =>
      f.kind === "element"
        ? [f.qname, ...(f.substitutes ?? [])]
        : f.kind === "choice"
          ? (f.choice?.branches.map((b) => b.qname) ?? [])
          : [],
    ),
  );
  const knownAttributes = new Set(
    fieldList.filter((f) => f.kind === "attribute").map((f) => f.qname),
  );
  const consumed = new Map<string, number>();
  const scalarQNameOf = (ns: string, local: string, prefix: string): string | undefined => {
    if (wildcards.scalarElements === undefined) {
      return undefined;
    }
    const exact = `{${ns}}${local}`;
    if (wildcards.scalarElements.has(exact)) {
      return exact;
    }
    const unq = `{}${local}`;
    return prefix === "" && wildcards.scalarElements.has(unq) ? unq : undefined;
  };
  // Occurrence totals per from-end scalar qname: the field claims the last
  // occurrence, so the sweep takes all but that one.
  const totals = new Map<string, number>();
  const fromEnd = wildcards.scalarFromEnd ?? new Set<string>();
  if (fromEnd.size > 0) {
    walkChildren({}, node, namespaceContext, {
      element: (ns, local, prefix) => {
        const sq = scalarQNameOf(ns, local, prefix);
        if (sq !== undefined && fromEnd.has(sq)) {
          totals.set(sq, (totals.get(sq) ?? 0) + 1);
        }
        return false;
      },
    });
  }
  walkChildren(result, node, namespaceContext, {
    attribute: wildcards.anyAttribute
      ? (ns, local) => {
          if (knownAttributes.has(`{${ns}}${local}`)) {
            return false;
          }
          if (
            !fieldList.some(
              (f) =>
                f.kind === "anyAttribute" &&
                wildcardAllows(f.namespaceConstraint ?? "##any", wildcards.targetNamespace, ns),
            )
          ) {
            throw new Error(
              `attribute "{${ns}}${local}" is not admitted by the wildcard namespace constraint`,
            );
          }
          return true;
        }
      : () => false,
    element: wildcards.any
      ? (ns, local, prefix) => {
          const sq = scalarQNameOf(ns, local, prefix);
          if (sq !== undefined) {
            const seen = (consumed.get(sq) ?? 0) + 1;
            consumed.set(sq, seen);
            return fromEnd.has(sq) ? seen < (totals.get(sq) ?? 1) : seen > 1;
          }
          const extra =
            !knownElements.has(`{${ns}}${local}`) &&
            (prefix !== "" || !knownElements.has(`{}${local}`));
          if (extra) {
            const budgets = wildcards.budgets.filter(({ wildcard }) =>
              wildcardAllows(
                wildcard.namespaceConstraint ?? "##any",
                wildcards.targetNamespace,
                ns,
              ),
            );
            if (
              !claimWildcardOverflow(
                1,
                budgets.map((budget) => budget.claim),
              ).fits
            ) {
              throw new Error(
                `element "{${ns}}${local}" exceeds the admitting wildcard's namespace or occurrence capacity`,
              );
            }
          }
          return extra;
        }
      : () => false,
  });
};

// Union(-list)-typed fixed (no z.literal, no fixedValue meta): the value is
// the branch-agreed coercion of the declared lexical — only the runtime's
// coercion knows which member type accepts each token.
const substituteFixedLexical = (
  field: FieldAnalysis,
  fixedLexical: string,
): { value: unknown; lexical: string } => ({
  value: coerceLexical(fixedLexical, field.itemSchema),
  lexical: fixedLexical,
});

const substituteEmpty = (
  field: FieldAnalysis,
  fieldMeta: XmlFieldMeta,
  position?: number,
): { substituted: boolean; value?: unknown; lexical?: string } => {
  // The declared default/fixed lexical is retained like an instance lexical:
  // lexical facets and re-serialization need the declared form ("1.0E-2"),
  // not the substituted value's canonical one ("0.01").
  const substituted = (value: unknown): { substituted: true; value: unknown; lexical?: string } => {
    const lexical = fieldMeta.fixedLexical ?? fieldMeta.defaultLexical;
    return lexical === undefined
      ? { substituted: true, value }
      : { substituted: true, value, lexical };
  };
  // Merged same-qname siblings: the fixed constraint of this occurrence's
  // position applies.
  const positional = position === undefined ? undefined : fieldMeta.fixedLexicals?.[position];
  if (positional !== undefined) {
    return {
      substituted: true,
      value: coerceLexical(positional, field.itemSchema),
      lexical: positional,
    };
  }
  if (field.hasFixed) {
    return substituted(field.fixedValue);
  }
  if (fieldMeta.fixedValue !== undefined) {
    return substituted(fieldMeta.fixedValue);
  }
  if (fieldMeta.fixedLexical !== undefined) {
    return { substituted: true, ...substituteFixedLexical(field, fieldMeta.fixedLexical) };
  }
  if (fieldMeta.defaultLexical !== undefined) {
    return { substituted: true, ...substituteFixedLexical(field, fieldMeta.defaultLexical) };
  }
  if (fieldMeta.defaultValue !== undefined) {
    return substituted(fieldMeta.defaultValue);
  }
  return { substituted: false };
};

// Attributes of a nil element, as [Clark qname, lexical, QName bindings]
// tuples: the nil collapse to null drops them from the value, but
// identity-constraint field evaluation still sees them (XSD §3.11.4 —
// xsi:nil affects the element's content, not its attributes). The bindings
// cover every attribute lexical and are only consulted for QName-typed fields.
const nilAttributesOf = (
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
): NilAttr[] | undefined => {
  const context = withNamespaceContext(namespaceContext, node);
  const attributes: NilAttr[] = [];
  for (const [key, raw] of Object.entries(node)) {
    if (!key.startsWith("@_") || key === "@_xmlns" || key.startsWith("@_xmlns:")) {
      continue;
    }
    const { prefix, local } = splitQName(key.slice(2));
    const namespace = prefix ? (context[prefix] ?? "") : "";
    if (namespace === XSI_NS) {
      continue;
    }
    const lexical = String(raw);
    attributes.push([`{${namespace}}${local}`, lexical, qnameBindingsOf(lexical, context)]);
  }
  return attributes.length === 0 ? undefined : attributes;
};

const readOccurrence = (
  field: FieldAnalysis,
  fieldMeta: XmlFieldMeta,
  entry: unknown,
  namespaceContext: Record<string, string>,
  walk?: WalkCtx,
  position?: number,
  read: ReadCtx = NO_LEXICAL_RETENTION,
): {
  value: unknown;
  lexical?: string | undefined;
  qnameNs?: Record<string, string> | undefined;
  /** xsi:type of an open-content occurrence, resolved to Clark notation. */
  openXsiType?: string | undefined;
  /** Attributes of a nil occurrence (see nilAttributesOf). */
  nilAttributes?: NilAttr[] | undefined;
  /** Complex simpleContent xsi:type capture of the occurrence. */
  simpleContentXsi?: SimpleContentXsiCapture | undefined;
} => {
  if (entry !== null && typeof entry === "object") {
    const childNode = entry as Record<string, unknown>;
    const childContext = withNamespaceContext(namespaceContext, childNode);
    const nilValue = findAttributeValue(childNode, `{${XSI_NS}}nil`, childContext);
    if (nilValue === "true" || nilValue === "1") {
      return { value: null, nilAttributes: nilAttributesOf(childNode, childContext) };
    }
    // Ergonomic wrapper slot: the value is the wrapper's lone attribute, so
    // read it directly — the slot's schema is the collapsed scalar.
    if (fieldMeta.wrapped !== undefined) {
      const wrapped = fieldMeta.wrapped;
      const raw = findAttributeValue(childNode, wrapped.qname, childContext);
      if (raw === undefined) {
        throw new Error(
          `element "${splitClark(fieldMeta.qname).local}" is missing its required attribute "${splitClark(wrapped.qname).local}"`,
        );
      }
      return {
        value: coerceFieldLexical(raw, field, {
          ...fieldMeta,
          ...(wrapped.datatype === undefined ? {} : { datatype: wrapped.datatype }),
          ...(wrapped.qnameValue === true ? { qnameValue: true } : {}),
        }),
        lexical: String(raw),
        qnameNs: wrapped.qnameValue
          ? qnameBindingsOf(String(raw), childContext, field.itemSchema)
          : undefined,
      };
    }
    const xsiUnion = xsiTypeUnionDef(field.itemSchema);
    if (xsiUnion !== undefined) {
      return {
        value: readXsiTypeOccurrence(
          xsiUnion,
          childNode,
          childContext,
          walk,
          field.itemSchema,
          fieldMeta.block,
          read,
        ),
      };
    }
    if (fieldMeta.declaredType !== undefined) {
      const xsiType = readXsiTypeAttr(childNode, childContext);
      if (xsiType !== undefined) {
        checkXsiTypeValidity(xsiType, fieldMeta);
      }
    }
    if (fieldMeta.open) {
      // Element default/fixed applies to present-but-empty open fields too.
      const text = textOf(childNode);
      if (text === undefined || text === "") {
        const empty = substituteEmpty(field, fieldMeta, position);
        if (empty.substituted) {
          return { value: empty.value, lexical: empty.lexical };
        }
      }
      // xsi:type on open content rides the side channel (see openXsiTypeStore).
      return {
        value: openWalk(childNode, childContext),
        openXsiType: readXsiTypeAttr(childNode, childContext),
      };
    }
    if (hasObjectShape(field.itemSchema)) {
      return { value: readObject(field.itemSchema, childNode, childContext, false, walk, read) };
    }
    const text = textOf(childNode);
    if (text === undefined || text === "") {
      const empty = substituteEmpty(field, fieldMeta, position);
      if (empty.substituted) {
        return { value: empty.value, lexical: empty.lexical };
      }
    }
    // A present element without character data has empty-string content: valid
    // for string-allowing types, and numeric coercion of '' still rejects.
    // Element children under a simple type are not character data — keep the
    // absent value so validation rejects them.
    return {
      value:
        text === undefined && hasElementChildren(childNode)
          ? undefined
          : coerceFieldLexical(text ?? "", field, fieldMeta),
      lexical: text === undefined ? undefined : String(text),
      qnameNs:
        fieldMeta.qnameValue && text !== undefined && text !== ""
          ? qnameBindingsOf(String(text), childContext, field.itemSchema)
          : undefined,
      // xs:anySimpleType: the instance xsi:type is the value's datatype —
      // identity comparison needs it (the zod tier keeps the raw lexical).
      openXsiType:
        fieldMeta.anySimpleType === true ? readXsiTypeAttr(childNode, childContext) : undefined,
      simpleContentXsi: simpleContentXsiCaptureOf(childNode, childContext, fieldMeta),
    };
  }

  // Scalar entry: the parser yields text-only elements as bare strings.
  if (entry === "" && fieldMeta.wrapped !== undefined) {
    throw new Error(
      `element "${splitClark(fieldMeta.qname).local}" is missing its required attribute "${splitClark(fieldMeta.wrapped.qname).local}"`,
    );
  }
  if (entry === "") {
    const empty = substituteEmpty(field, fieldMeta, position);
    if (empty.substituted) {
      return { value: empty.value, lexical: empty.lexical };
    }
  }
  if (fieldMeta.open) {
    return { value: entry };
  }
  const scalarXsiUnion = xsiTypeUnionDef(field.itemSchema);
  if (scalarXsiUnion !== undefined) {
    // Empty element at a polymorphic slot: the parser yields it as a bare
    // string. A scalar node has no attributes, so no xsi:type — read it as
    // the declared type (options[0]).
    return {
      value: readObject(
        scalarXsiUnion.options[0] as AnySchema,
        { "#text": entry },
        namespaceContext,
        false,
        walk,
        read,
      ),
    };
  }
  if (hasObjectShape(field.itemSchema)) {
    return {
      value: readObject(field.itemSchema, { "#text": entry }, namespaceContext, false, walk, read),
    };
  }
  return {
    value: coerceFieldLexical(entry, field, fieldMeta),
    lexical: String(entry),
    qnameNs:
      fieldMeta.qnameValue && entry !== ""
        ? qnameBindingsOf(String(entry), namespaceContext, field.itemSchema)
        : undefined,
  };
};

type FieldRead = {
  present: boolean;
  value: unknown;
  lexical?: string | (string | undefined)[] | undefined;
  /** Member qname per occurrence — set only where it differs from the head. */
  substQNames?: string | (string | undefined)[] | undefined;
  qnameNs?: Record<string, string> | (Record<string, string> | undefined)[] | undefined;
  /** Per-occurrence xsi:type of open content (Clark), index-aligned. */
  openXsiTypes?: (string | undefined)[];
  /** Per-occurrence attributes of nil elements, index-aligned. */
  nilAttributes?: (NilAttr[] | undefined)[];
  /** Per-occurrence complex simpleContent xsi:type captures, index-aligned. */
  simpleContentXsi?: (SimpleContentXsiCapture | undefined)[];
  /**
   * Raw parser-node occurrences the field claimed, index-aligned with the
   * produced value(s) — readObject maps them onto document-order positions.
   */
  claimed?: ClaimedOccurrence[];
};

// Branch property schema of an ergonomic repeated-choice array, keyed by the
// tagged item's tag. The items are strict objects with one property each, so
// the branch's own schema is that property's schema.
const choiceBranchSchema = (fieldSchema: AnySchema, tag: string): AnySchema | undefined => {
  const arrayDef = defAs<z.core.$ZodArrayDef>(unwrapModifiers(fieldSchema)._zod.def, "array");
  if (arrayDef === undefined) {
    return undefined;
  }
  const unionDef = unwrapModifiers(arrayDef.element)._zod.def;
  if (!("options" in unionDef)) {
    return undefined;
  }
  for (const option of (unionDef as z.core.$ZodUnionDef).options) {
    const schema = objectDefOf(option as AnySchema)?.shape?.[tag];
    if (schema !== undefined) {
      return schema as AnySchema;
    }
  }
  return undefined;
};

// A parsed node's children as individual [rawKey, rawValue] pairs in document
// order. The parser groups repeated tags under one key, so the tracked
// attachment order is what preserves `a b a`; hand-built nodes fall back to
// expanding grouped values in place.
const orderedNodeEntries = (node: Record<string, unknown>): [string, unknown][] => {
  const tracked = documentOrderTracker.childOrderOf(node);
  if (tracked !== undefined) {
    return tracked;
  }
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@_") || key === "#text" || key === "#cdata") {
      entries.push([key, value]);
      continue;
    }
    for (const item of toArray(value)) {
      entries.push([key, item]);
    }
  }
  return entries;
};

// Read an ergonomic repeated choice: one tagged item per branch occurrence,
// in document order. Occurrences are claimed like element fields so the
// serializer can replay the surrounding wildcard/field interleaving.
const readChoiceField = (
  fieldMeta: XmlFieldMeta,
  fieldSchema: AnySchema,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  walk?: WalkCtx,
  read: ReadCtx = NO_LEXICAL_RETENTION,
): FieldRead => {
  const choice = fieldMeta.choice;
  if (choice === undefined) {
    throw new Error(`choice field "${fieldMeta.qname}" carries no branch metadata`);
  }
  const expected = choice.branches.map((branch) => ({
    branch,
    clark: splitClark(branch.qname),
  }));
  const occurrences: {
    value: unknown;
    lexical?: string | undefined;
    qnameNs?: Record<string, string> | undefined;
    simpleContentXsi?: SimpleContentXsiCapture | undefined;
    claimed: ClaimedOccurrence;
  }[] = [];
  for (const [rawKey, rawValue] of orderedNodeEntries(node)) {
    if (rawKey.startsWith("@_") || rawKey === "#text" || rawKey === "#cdata") {
      continue;
    }
    const { prefix, local } = splitQName(rawKey);
    const namespace = nsForElement(prefix, contextFor(rawValue, namespaceContext));
    const match = expected.find(
      ({ clark }) =>
        clark.local === local &&
        (namespace === clark.namespace || (clark.namespace === "" && !prefix)),
    );
    if (match === undefined) {
      continue;
    }
    const branchSchema = choiceBranchSchema(fieldSchema, match.branch.tag);
    if (branchSchema === undefined) {
      throw new Error(
        `choice field "${fieldMeta.qname}" has no schema for branch "${match.branch.tag}"`,
      );
    }
    const branchMeta: XmlFieldMeta = {
      kind: "element",
      qname: match.branch.qname,
      ...(match.branch.datatype === undefined ? {} : { datatype: match.branch.datatype }),
      ...(match.branch.qnameValue === true ? { qnameValue: true } : {}),
      ...(match.branch.complexXsiTypes === undefined
        ? {}
        : { complexXsiTypes: match.branch.complexXsiTypes }),
    };
    const occurrence = readOccurrence(
      analyzeField(branchSchema),
      branchMeta,
      rawValue,
      namespaceContext,
      childWalk(childWalk(walk, occurrences.length), match.branch.tag),
      undefined,
      read,
    );
    const item: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    item[match.branch.tag] = occurrence.value;
    occurrences.push({
      value: item,
      lexical: occurrence.lexical,
      qnameNs: occurrence.qnameNs,
      simpleContentXsi: occurrence.simpleContentXsi,
      claimed: { rawKey, rawValue, index: occurrences.length },
    });
  }
  if (occurrences.length === 0) {
    return { present: false, value: undefined };
  }
  const lexicals = occurrences.map((o) => o.lexical);
  const qnameNs = occurrences.map((o) => o.qnameNs);
  const simpleContentXsi = occurrences.map((o) => o.simpleContentXsi);
  const anySimpleContentXsi = simpleContentXsi.some((c) => c !== undefined)
    ? simpleContentXsi
    : undefined;
  return {
    present: true,
    value: occurrences.map((o) => o.value),
    lexical: lexicals.some((l) => l !== undefined) ? lexicals : undefined,
    qnameNs: qnameNs.some((n) => n !== undefined) ? qnameNs : undefined,
    ...(anySimpleContentXsi === undefined ? {} : { simpleContentXsi: anySimpleContentXsi }),
    claimed: occurrences.map((o) => o.claimed),
  };
};

const readField = (
  fieldMeta: XmlFieldMeta,
  fieldSchema: AnySchema,
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
  exactElementQNames?: ReadonlySet<string>,
  walk?: WalkCtx,
  claimFromEnd = false,
  occurrenceBudget: OccurrenceBudget = { capacity: 1 },
  read: ReadCtx = NO_LEXICAL_RETENTION,
): FieldRead => {
  const field = analyzeField(fieldSchema);

  if (fieldMeta.kind === "attribute") {
    const raw = findAttributeValue(node, fieldMeta.qname, namespaceContext);
    if (raw === undefined) {
      // Absent attribute: XSD applies default/fixed on absence. Validation
      // normally fills these via zod (.default()/z.literal); on the
      // validate:false fast path the walker supplies them from the def.
      // The declared lexical is retained so lexical facets and re-serialization
      // see the declared form.
      const lexical = fieldMeta.fixedLexical ?? fieldMeta.defaultLexical;
      if (field.hasFixed) {
        return { present: true, value: field.fixedValue, lexical };
      }
      // List and structured date/time fixed (no z.literal — the meta carries
      // the value; see fixedValueMetaParts).
      if (fieldMeta.fixedValue !== undefined) {
        return { present: true, value: fieldMeta.fixedValue, lexical };
      }
      if (fieldMeta.fixedLexical !== undefined) {
        return { present: true, ...substituteFixedLexical(field, fieldMeta.fixedLexical) };
      }
      // Structured date/time attribute default: the meta lexical, which
      // validation transforms (the def default is the transformed object and
      // would fail re-validation as a pipe input).
      if (fieldMeta.defaultValue !== undefined) {
        return {
          present: true,
          value:
            lexical === undefined
              ? fieldMeta.defaultValue
              : coerceLexical(lexical, field.itemSchema),
          lexical,
        };
      }
      if (fieldMeta.defaultLexical !== undefined) {
        return { present: true, ...substituteFixedLexical(field, fieldMeta.defaultLexical) };
      }
      if (field.hasDefault) {
        return { present: true, value: field.defaultValue, lexical };
      }
      return { present: false, value: undefined };
    }
    return {
      present: true,
      value: coerceFieldLexical(raw, field, fieldMeta),
      lexical: String(raw),
      qnameNs: fieldMeta.qnameValue
        ? qnameBindingsOf(String(raw), namespaceContext, field.itemSchema)
        : undefined,
    };
  }

  if (fieldMeta.kind === "text") {
    const text = textOf(node);
    // Mixed content makes `_text` optional: absent character data means an
    // absent field. simpleContent's required `_text` still reads a
    // present-but-empty element as empty-string content.
    if (text === undefined && defAs<z.core.$ZodOptionalDef>(fieldSchema._zod.def, "optional")) {
      return { present: false, value: undefined };
    }
    // A present element without character data has empty-string content: valid
    // for string-allowing types, and numeric coercion of '' still rejects.
    return {
      present: true,
      value: coerceFieldLexical(text ?? "", field, fieldMeta),
      lexical: text === undefined ? "" : String(text),
      qnameNs: fieldMeta.qnameValue
        ? qnameBindingsOf(String(text ?? ""), namespaceContext, field.itemSchema)
        : undefined,
    };
  }

  const matched = findElementValues(
    node,
    fieldMeta.qname,
    namespaceContext,
    fieldMeta.substitutes ?? [],
  ).filter((entry) => entry.qname === fieldMeta.qname || !exactElementQNames?.has(entry.qname));
  // block enforcement on substitution-group members: the head element's block
  // rejects member replacements outright ("substitution"), and members whose
  // type derives from the head's type by a method blocked on the head element
  // or the head's type (substBlock) are rejected either way.
  if (fieldMeta.block !== undefined || fieldMeta.substBlock !== undefined) {
    const elementBlocked = new Set(fieldMeta.block ?? []);
    const typeBlocked = new Set(fieldMeta.substBlock ?? []);
    for (const entry of matched) {
      if (entry.qname === fieldMeta.qname) {
        continue;
      }
      if (elementBlocked.has("substitution")) {
        throw new Error(
          `element "${entry.qname}" substitutes for "${fieldMeta.qname}", which its block forbids`,
        );
      }
      const hit = fieldMeta.substMethods?.[entry.qname]?.find((method) => typeBlocked.has(method));
      if (hit !== undefined) {
        throw new Error(
          `element "${entry.qname}" derives by ${hit} from the type of "${fieldMeta.qname}", which its block forbids`,
        );
      }
    }
  }
  // A scalar field keeps its declared occurrences; extra occurrences are the
  // overflow the content model's wildcards claim (see sweepWildcards), so they
  // are a duplicate error only once the admitting wildcards are out of
  // capacity. That capacity is spent for the content model as a whole, so one
  // bounded wildcard cannot back the overflow of two fields.
  if (!field.isArray && occurrenceBudget.capacity !== "unbounded") {
    const capacity = occurrenceBudget.capacity;
    const overflow = matched.length - capacity;
    if (overflow > 0) {
      const claim = claimWildcardOverflow(overflow, occurrenceBudget.wildcardOverflow ?? []);
      if (!claim.fits) {
        throw new Error(
          `element "${fieldMeta.qname}" occurs ${matched.length} times; expected at most ${
            capacity + claim.available
          }`,
        );
      }
    }
  }
  // Scalar fields keep one occurrence (the last when a preceding wildcard
  // claimed the earlier ones); only that occurrence is read — the content of
  // overflow occurrences is not the field's to validate.
  const keptIndexes =
    field.isArray || matched.length === 0
      ? matched.map((_, i) => i)
      : [claimFromEnd ? matched.length - 1 : 0];
  // keptIndexes are drawn from matched's own index range, so lookups hit.
  const entryAt = (index: number): (typeof matched)[number] => {
    const entry = matched[index];
    if (entry === undefined) {
      throw new Error("occurrence index out of range");
    }
    return entry;
  };
  const occurrences = keptIndexes.map((index) => {
    const entry = entryAt(index);
    const itemSchema = substitutionSchemaFor(entry.qname, field.itemSchema);
    const occField = itemSchema === field.itemSchema ? field : { ...field, itemSchema };
    const occWalk = field.isArray ? childWalk(walk, index) : walk;
    return {
      ...readOccurrence(occField, fieldMeta, entry.value, namespaceContext, occWalk, index, read),
      qname: entry.qname,
    };
  });
  const qnames = occurrences.map((o) => (o.qname === fieldMeta.qname ? undefined : o.qname));
  const substituted = qnames.some((q) => q !== undefined);
  const claimed = keptIndexes.map((index) => ({
    rawKey: entryAt(index).rawKey,
    rawValue: entryAt(index).value,
    index,
  }));
  const openXsiTypes = occurrences.map((o) => o.openXsiType);
  const anyOpenXsiType = openXsiTypes.some((t) => t !== undefined) ? openXsiTypes : undefined;
  const simpleContentXsi = occurrences.map((o) => o.simpleContentXsi);
  const anySimpleContentXsi = simpleContentXsi.some((c) => c !== undefined)
    ? simpleContentXsi
    : undefined;
  const nilAttributes = occurrences.map((o) => o.nilAttributes);
  const anyNilAttributes = nilAttributes.some((a) => a !== undefined) ? nilAttributes : undefined;
  if (field.isArray) {
    // Absent optional-unbounded element: omit the key (like the scalar path
    // below) instead of emitting an empty array. Required arrays still fail
    // validation via the omitted key (invalid_type).
    if (occurrences.length === 0) {
      return { present: false, value: undefined };
    }
    const lexicals = occurrences.map((o) => o.lexical);
    const qnameNs = occurrences.map((o) => o.qnameNs);
    return {
      present: true,
      value: occurrences.map((o) => o.value),
      lexical: lexicals.some((l) => l !== undefined) ? lexicals : undefined,
      substQNames: substituted ? qnames : undefined,
      qnameNs: qnameNs.some((n) => n !== undefined) ? qnameNs : undefined,
      ...(anyOpenXsiType === undefined ? {} : { openXsiTypes: anyOpenXsiType }),
      ...(anySimpleContentXsi === undefined ? {} : { simpleContentXsi: anySimpleContentXsi }),
      ...(anyNilAttributes === undefined ? {} : { nilAttributes: anyNilAttributes }),
      claimed,
    };
  }
  if (occurrences.length > 0) {
    // A scalar field preceded by a matching wildcard claims the LAST
    // occurrence; the wildcard sweep owns the earlier ones (see readObject).
    // keptIndexes already reduced occurrences/claimed to the kept entry.
    return {
      present: true,
      value: occurrences[0]?.value,
      lexical: occurrences[0]?.lexical,
      substQNames: qnames[0],
      qnameNs: occurrences[0]?.qnameNs,
      ...(anyOpenXsiType === undefined ? {} : { openXsiTypes: [anyOpenXsiType[0]] }),
      ...(anySimpleContentXsi === undefined ? {} : { simpleContentXsi: [anySimpleContentXsi[0]] }),
      ...(anyNilAttributes === undefined ? {} : { nilAttributes: [anyNilAttributes[0]] }),
      claimed,
    };
  }
  // Absent element: no default/fixed substitution — XSD applies those to
  // present-but-empty elements, not absent ones.
  return { present: false, value: undefined };
};

// Generated files are only supported with the runtime version that generated
// them. Warn (once per process) when a root schema's version stamp predates a
// breaking change: a different major, or any difference while both are 0.x.
let generatorMismatchWarned = false;
const warnOnGeneratorMismatch = (meta: XmlMeta): void => {
  if (generatorMismatchWarned || meta.generatedBy === undefined) {
    return;
  }
  const generated = /^xsd-to-zod@(\d+\.\d+\.\d+(?:-.+)?)$/.exec(meta.generatedBy)?.[1];
  if (generated === undefined || generated === PACKAGE_VERSION) {
    return;
  }
  const generatedMajor = generated.split(".")[0];
  const runtimeMajor = PACKAGE_VERSION.split(".")[0];
  if (generatedMajor === runtimeMajor && runtimeMajor !== "0") {
    return;
  }
  generatorMismatchWarned = true;
  console.warn(
    `xsd-to-zod: this schema was generated by xsd-to-zod@${generated} but the runtime is xsd-to-zod@${PACKAGE_VERSION}. ` +
      "Generated files are only supported with the version that generated them — regenerate to upgrade.",
  );
};

const walkRoot = (
  schema: AnySchema,
  xml: string,
  walk?: WalkCtx,
  read: ReadCtx = NO_LEXICAL_RETENTION,
): unknown => {
  rootLexicals.delete(schema);
  const meta = findRootMeta(schema);
  if (!meta?.root) {
    throw new Error("schema is not an XML root: no root qname registered in xmlRegistry");
  }
  warnOnGeneratorMismatch(meta);
  const parsed = parser.parse(
    decodeTagNameCharRefs(normalizeCdata(normalizeLineEndings(xml))),
  ) as Record<string, unknown>;
  const { root: rootNode, namespaceContext } = extractRoot(parsed, meta.root);

  const nilValue = findAttributeValue(rootNode, `{${XSI_NS}}nil`, namespaceContext);
  if (nilValue === "true" || nilValue === "1") {
    return null;
  }

  if (meta.open) {
    return openWalk(rootNode, namespaceContext);
  }

  const typeSchema = peelOnce(schema);
  const xsiUnion = xsiTypeUnionDef(typeSchema);
  if (xsiUnion !== undefined) {
    return readXsiTypeOccurrence(
      xsiUnion,
      rootNode,
      namespaceContext,
      walk,
      typeSchema,
      meta.block,
      read,
    );
  }
  if (meta.declaredType !== undefined) {
    const xsiType = readXsiTypeAttr(rootNode, namespaceContext);
    if (xsiType !== undefined) {
      checkXsiTypeValidity(xsiType, meta);
    }
  }
  if (hasObjectShape(typeSchema)) {
    return readObject(typeSchema, rootNode, namespaceContext, false, walk, read);
  }
  // Simple-typed root element: the document value is the root's text content.
  // XSD applies the root element's fixed/default to a present-but-empty root.
  const text = textOf(rootNode);
  if (text === undefined || text === "") {
    if (meta.fixedLexical !== undefined && meta.fixedValue === undefined) {
      // Union(-list)-typed fixed: the meta carries no coerced value (a
      // first-member coercion would be wrong — see fixedValueMetaParts), so
      // substitute the branch-agreed coercion of the declared lexical, as
      // the field paths do.
      const substituted = coerceLexical(meta.fixedLexical, typeSchema);
      rootLexicals.set(schema, {
        data: substituted,
        ...(read.retainLexicals || findFacetsMeta(typeSchema) !== undefined
          ? { lexical: meta.fixedLexical }
          : {}),
        ...(meta.qnameValue
          ? { qnameNs: qnameBindingsOf(meta.fixedLexical, namespaceContext, typeSchema) }
          : {}),
      });
      return substituted;
    }
    const substituted =
      meta.fixedValue === undefined
        ? meta.defaultLexical === undefined
          ? meta.defaultValue
          : coerceLexical(meta.defaultLexical, typeSchema)
        : meta.fixedValue;
    if (substituted !== undefined) {
      const declared = meta.fixedLexical ?? meta.defaultLexical;
      if (declared !== undefined) {
        rootLexicals.set(schema, {
          data: substituted,
          ...(read.retainLexicals || findFacetsMeta(typeSchema) !== undefined
            ? { lexical: declared }
            : {}),
          ...(meta.qnameValue
            ? { qnameNs: qnameBindingsOf(declared, namespaceContext, typeSchema) }
            : {}),
        });
      }
      return substituted;
    }
  }
  // A present root without character data has empty-string content: valid for
  // string-allowing types, and numeric coercion of '' still rejects. Element
  // children under a simple type are not character data — keep the absent
  // value so validation rejects them.
  const value =
    text === undefined && hasElementChildren(rootNode)
      ? undefined
      : coerceLexical(text ?? "", typeSchema);
  // Simple-typed roots carry no z.literal for their fixed constraint, so the
  // value-space check rides the meta (union member agreement included).
  if (value !== undefined && !fixedValueSatisfied(value, meta, typeSchema)) {
    throw new Error(
      `Invalid lexical ${JSON.stringify(text)}: value does not match the fixed value ${JSON.stringify(meta.fixedLexical ?? meta.fixedValue)}`,
    );
  }
  const simpleContentXsi = simpleContentXsiCaptureOf(rootNode, namespaceContext, meta);
  if (text !== undefined || simpleContentXsi !== undefined) {
    rootLexicals.set(schema, {
      data: value,
      ...(text !== undefined && (read.retainLexicals || findFacetsMeta(typeSchema) !== undefined)
        ? { lexical: String(text) }
        : {}),
      ...(meta.qnameValue && text !== undefined
        ? { qnameNs: qnameBindingsOf(String(text), namespaceContext, typeSchema) }
        : {}),
      ...(simpleContentXsi === undefined ? {} : { simpleContentXsi }),
    });
  }
  return value;
};

// Open content (xs:anyType, wildcards): schema-less walk into the normalized
// open shape — clark-keyed child elements, '@'-prefixed attribute keys,
// '_text' for character data next to attributes/children. A leaf element
// collapses to its text string.
const openWalk = (
  node: Record<string, unknown>,
  namespaceContext: Record<string, string>,
): unknown => {
  const out: Record<string, unknown> = {};
  const hasStructure = walkChildren(out, node, namespaceContext);
  const text = textOf(node);
  if (!hasStructure) {
    // An empty open element is empty-string content, not xsi:nil.
    return text === undefined ? "" : text;
  }
  if (text !== undefined && text !== "") {
    out["_text"] = text;
  }
  return out;
};

// ---------------------------------------------------------------------------
// Writing: data → XML, driven by the schema + registry
// ---------------------------------------------------------------------------

type SerializeCtx = {
  allowDefaultQName?: boolean;
  prefixMap: Map<string, string>;
  // Caller-supplied namespace URI → prefix preferences. A preferred prefix is
  // used unless it is reserved or already bound to another namespace.
  preferredPrefixes: ReadonlyMap<string, string>;
  // Explicit prefix→URI declarations for QName/NOTATION value lexicals
  // (recorded at parse time), emitted at the root alongside prefixMap decls.
  qnameNs: Map<string, string>;
};

// Prefixes that cannot be chosen for an arbitrary namespace: xml is bound by
// definition, xmlns is reserved for declarations, and xsi is emitted as the
// schema-instance binding when needed.
const RESERVED_PREFIXES: ReadonlySet<string> = new Set(["xml", "xmlns", "xsi"]);

const choosePrefix = (uri: string, ctx: SerializeCtx): string => {
  // The xml prefix is bound by definition — use it directly, undeclared.
  if (uri === XML_NS) {
    return "xml";
  }
  const existing = ctx.prefixMap.get(uri);
  if (existing !== undefined) {
    return existing;
  }
  const used = new Set(ctx.prefixMap.values());
  const preferred = ctx.preferredPrefixes.get(uri);
  if (
    preferred !== undefined &&
    preferred !== "" &&
    !RESERVED_PREFIXES.has(preferred) &&
    !used.has(preferred)
  ) {
    const declaredUri = ctx.qnameNs.get(preferred);
    if (declaredUri === undefined) {
      ctx.prefixMap.set(uri, preferred);
      return preferred;
    }
    // A QName lexical already needed this prefix for the same namespace: the
    // root declaration serves both, so adopt it instead of emitting a second.
    if (declaredUri === uri) {
      ctx.qnameNs.delete(preferred);
      ctx.prefixMap.set(uri, preferred);
      return preferred;
    }
  }
  // Keep preferred and already-declared prefixes free for the namespaces they
  // belong to, so a generated fallback never shadows a later preference.
  const blocked = new Set(used);
  for (const prefix of ctx.preferredPrefixes.values()) {
    blocked.add(prefix);
  }
  for (const prefix of ctx.qnameNs.keys()) {
    blocked.add(prefix);
  }
  for (const prefix of RESERVED_PREFIXES) {
    blocked.add(prefix);
  }
  let n = ctx.prefixMap.size;
  let next = `ns${n}`;
  while (blocked.has(next)) {
    next = `ns${++n}`;
  }
  ctx.prefixMap.set(uri, next);
  return next;
};

const elementName = (qname: string, ctx: SerializeCtx): string => {
  const { namespace, local } = splitClark(qname);
  if (!namespace) {
    return local;
  }
  return `${choosePrefix(namespace, ctx)}:${local}`;
};

// Re-declare the prefix bindings a QName/NOTATION lexical relies on, returning
// the lexical untouched — or rewritten to a fresh prefix when the original
// prefix is already bound to a different URI in the output document.
const declareQNamePrefixes = (
  lexical: string,
  bindings: Record<string, string> | undefined,
  ctx: SerializeCtx,
): string => {
  if (bindings === undefined) {
    return lexical;
  }
  // A prefix already allocated before the binding was seen collides, as does
  // the reserved xsi binding (see choosePrefix's blocked set).
  const prefixTaken = (prefix: string): boolean =>
    prefix === "xsi" || ctx.qnameNs.has(prefix) || [...ctx.prefixMap.values()].includes(prefix);
  const selectedTokens = qnameTokenIndexes.get(bindings);
  let tokenIndex = 0;
  return lexical
    .split(/([\t\n\r ]+)/)
    .map((token) => {
      if (token === "" || /^[\t\n\r ]+$/.test(token)) {
        return token;
      }
      if (selectedTokens !== undefined && !selectedTokens.has(tokenIndex++)) {
        return token;
      }
      const { prefix, local } = splitQName(token);
      const uri = Object.hasOwn(bindings, prefix) ? bindings[prefix] : undefined;
      if (uri === undefined || uri === "") {
        return token;
      }
      if (!prefix) {
        if (ctx.allowDefaultQName && (!ctx.qnameNs.has("") || ctx.qnameNs.get("") === uri)) {
          ctx.qnameNs.set("", uri);
          return token;
        }
        return `${choosePrefix(uri, ctx)}:${local}`;
      }
      // The xml prefix is bound by definition and must not be declared.
      if (prefix === "xml") {
        return token;
      }
      if (ctx.qnameNs.get(prefix) === uri || ctx.prefixMap.get(uri) === prefix) {
        return token;
      }
      if (!prefixTaken(prefix)) {
        ctx.qnameNs.set(prefix, uri);
        return token;
      }
      let fresh = `qns${ctx.qnameNs.size}`;
      while (prefixTaken(fresh)) {
        fresh = `${fresh}x`;
      }
      ctx.qnameNs.set(fresh, uri);
      return `${fresh}:${local}`;
    })
    .join("");
};

// XSD namespace-constraint check ('##any', '##other', '##targetNamespace',
// '##local', or explicit URIs). Lax tier: used to attribute extras to a
// wildcard at serialization time, never to reject content.
const wildcardAllows = (
  constraint: string,
  targetNamespace: string,
  namespace: string,
): boolean => {
  for (const token of trimXmlWhitespace(constraint).split(/[\t\n\r ]+/)) {
    if (token === "##any") {
      return true;
    }
    if (token === "##other" && namespace !== targetNamespace && namespace !== "") {
      return true;
    }
    if (token === "##targetNamespace" && namespace === targetNamespace) {
      return true;
    }
    if (token === "##local" && namespace === "") {
      return true;
    }
    if (token === namespace && namespace !== "") {
      return true;
    }
  }
  return false;
};

// Serialize the normalized open shape (see openWalk): attributes, child
// elements (arrays repeat), '_text'. Leaf values serialize as text.
const openSerialize = (
  value: unknown,
  ctx: SerializeCtx,
): { attributes: string[]; body: string; usesXsi: boolean } => {
  if (value === null || typeof value !== "object") {
    return { attributes: [], body: serializePrimitive(value), usesXsi: false };
  }
  const attributes: string[] = [];
  const elements: string[] = [];
  let usesXsi = false;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) {
      continue;
    }
    if (key === "_text") {
      elements.push(serializePrimitive(entry));
      continue;
    }
    if (key.startsWith("@")) {
      attributes.push(
        `${elementName(key.slice(1), ctx)}="${escapeXmlAttrChars(serializePrimitive(entry))}"`,
      );
      continue;
    }
    const tag = elementName(key, ctx);
    const xsiTypes =
      typeof value === "object" && value !== null
        ? openXsiTypeStore.get(value as object)?.get(key)
        : undefined;
    usesXsi = pushOpenChildren(elements, tag, entry, ctx, xsiTypes) || usesXsi;
  }
  return { attributes, body: elements.join(""), usesXsi };
};

// Emit one open-shape child element entry: arrays repeat the tag, null is nil.
// Returns whether xsi:nil was used.
const pushOpenChildren = (
  elements: string[],
  tag: string,
  value: unknown,
  ctx: SerializeCtx,
  xsiTypes?: (string | undefined)[],
): boolean => {
  let usesXsi = false;
  let i = 0;
  for (const item of Array.isArray(value) ? value : [value]) {
    if (item === null) {
      usesXsi = true;
      elements.push(`<${tag} xsi:nil="true"/>`);
      i++;
      continue;
    }
    const inner = openSerialize(item, ctx);
    usesXsi = usesXsi || inner.usesXsi;
    const xsiType = xsiTypes?.[i];
    i++;
    const attrs = [...inner.attributes];
    if (xsiType !== undefined) {
      // The captured xsi:type (Clark) re-emitted with a fresh prefix.
      usesXsi = true;
      attrs.push(`xsi:type="${elementName(xsiType, ctx)}"`);
    }
    const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
    elements.push(`<${tag}${attrStr}>${inner.body}</${tag}>`);
  }
  return usesXsi;
};

// JS String() switches to exponential form for very large/small magnitudes,
// and xs:decimal rejects "9.8e+27". Expand such a numeric value's lexical to
// plain positional notation — same double value, valid for every numeric
// datatype. Only numeric values are passed here (see serializePrimitive):
// a string leaf must be re-emitted verbatim, never rewritten by value shape.
const expandExponent = (lexical: string): string => {
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(lexical);
  if (match === null) {
    return lexical;
  }
  const sign = match[1] ?? "";
  const int = match[2] ?? "0";
  const frac = match[3] ?? "";
  const point = int.length + Number(match[4]);
  const digits = int + frac;
  if (point <= 0) {
    return `${sign}0.${"0".repeat(-point)}${digits}`;
  }
  if (point >= digits.length) {
    return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  }
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

const serializePrimitive = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    // XSD lexicals for the float/double specials.
    if (Number.isNaN(value)) {
      return "NaN";
    }
    if (value === Infinity) {
      return "INF";
    }
    if (value === -Infinity) {
      return "-INF";
    }
    // String(-0) is "0" — keep the sign so the round-trip preserves -0.
    if (Object.is(value, -0)) {
      return "-0";
    }
    // Only a numeric value can stringify to exponent form, so the expansion
    // is gated here rather than on the lexical's shape: a string leaf (an
    // xs:string whose content reads "2e3", a retained lexical) stays verbatim.
    return escapeXml(expandExponent(String(value)));
  }
  return escapeXml(String(value));
};

const serializeListValue = (value: unknown): string => {
  const arr = Array.isArray(value) ? value : [value];
  return arr.map((item) => serializePrimitive(item)).join(" ");
};

const serializeLeaf = (schema: AnySchema, value: unknown): string => {
  // An array at a leaf is an XSD list value — also when it arrived through a
  // union member, where the schema's def does not say 'array'.
  if (Array.isArray(value)) {
    return serializeListValue(value);
  }
  const def = unwrapModifiers(schema)._zod.def;
  if (def.type === "pipe") {
    const outDef = (def as z.core.$ZodPipeDef).out._zod.def;
    if (outDef.type === "array") {
      return serializeListValue(value);
    }
  }
  if (def.type === "array") {
    return serializeListValue(value);
  }
  return serializePrimitive(value);
};

// Structured date/time value → canonical XSD lexical. Strings pass through
// unchanged (back-compat for hand-written schemas and mixed usage).
const serializeDatatypeValue = (datatype: XsdDatatypeName, value: unknown): string =>
  escapeXml(
    typeof value === "string" ? value : writeXsdDatatype(datatype, value as XsdStructuredValue),
  );

// Pick the variant schema to serialize a polymorphic-slot value with, plus
// the xsi:type attribute to emit — omitted when the discriminant is absent or
// matches the declared type (options[0]). A discriminant naming no known
// variant serializes with the declared type but keeps its xsi:type attribute:
// the value claims a type outside the closed union.
const xsiTypeVariantFor = (
  unionDef: z.core.$ZodDiscriminatedUnionDef,
  value: Record<string, unknown>,
  ctx: SerializeCtx,
): { option: AnySchema; xsiTypeAttr?: string } => {
  const options = unionDef.options as readonly AnySchema[];
  const declared = options[0];
  if (declared === undefined) {
    throw new Error("xsi:type union without a declared-type option");
  }
  const raw = value[XSI_TYPE_FIELD];
  const xsiType =
    typeof raw === "string" && trySplitClark(raw) !== undefined ? (raw as QName) : undefined;
  if (xsiType === undefined || xsiType === xsiTypeOptionQName(declared)) {
    return { option: declared };
  }
  const match = options.slice(1).find((option) => xsiTypeOptionQName(option) === xsiType);
  return {
    option: match ?? declared,
    xsiTypeAttr: `xsi:type="${elementName(xsiType, ctx)}"`,
  };
};

// The xsi:type attribute re-attaching an unknown-xsi:type capture (undefined
// when there is no capture): the original QName, prefixed for the output
// document.
const xsiTypeAttrFor = (
  capture: XsiTypeCapture | undefined,
  ctx: SerializeCtx,
): string | undefined =>
  capture === undefined ? undefined : `xsi:type="${elementName(capture.typeQName, ctx)}"`;

// Leaf serialization honoring the field's structured datatype meta; list
// values canonicalize per item.
const serializeFieldLeaf = (fieldMeta: XmlFieldMeta, schema: AnySchema, value: unknown): string => {
  const datatype = fieldMeta.datatype;
  if (datatype === undefined) {
    return serializeLeaf(schema, value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeDatatypeValue(datatype, item)).join(" ");
  }
  return serializeDatatypeValue(datatype, value);
};

const writeObjectFields = (
  schema: AnySchema,
  obj: Record<string, unknown>,
  ctx: SerializeCtx,
): { attributes: string[]; elements: string[]; usesXsi: boolean } => {
  const fields = findFieldsMeta(schema) ?? {};
  const shape = objectDefOf(schema)?.shape ?? {};
  const attributes: string[] = [];
  const elements: string[] = [];
  let usesXsi = false;
  // Synthetic xsi:type discriminant: never serialized, invisible to the
  // document-order correspondence check.
  const isSyntheticKey = (key: string): boolean =>
    key === XSI_TYPE_FIELD && XSI_TYPE_FIELD in shape;
  const lexicals = lexicalStore.get(obj);
  const substQNames = substQNameStore.get(obj);
  // Unknown-xsi:type capture (XsiTypeCapture): re-attach the undeclared
  // attributes here; the xsi:type attribute itself is added by the caller,
  // which knows the slot.
  const xsiCapture = xsiCaptureStore.get(obj);
  if (xsiCapture !== undefined) {
    for (const [clark, lexical] of xsiCapture.attributes) {
      attributes.push(`${elementName(clark, ctx)}="${escapeXmlAttrChars(escapeXml(lexical))}"`);
    }
  }

  // Wildcard extras: data keys captured by the wildcard sweep that no declared
  // field owns. Attribute extras ride anyAttribute; element extras flush at
  // their wildcard's position among the declared element fields (see
  // XmlFieldMeta.position), so sequence order survives the round-trip.
  const fieldList = Object.values(fields);
  const anyWildcards = fieldList.filter((f) => f.kind === "any");
  const hasAnyAttribute = fieldList.some((f) => f.kind === "anyAttribute");
  const extraElements: [string, unknown][] = [];
  if (anyWildcards.length > 0 || hasAnyAttribute) {
    for (const [key, value] of Object.entries(obj)) {
      if (key in fields || value === undefined) {
        continue;
      }
      // The synthetic xsi:type discriminant is never content — not even a
      // wildcard extra.
      if (isSyntheticKey(key)) {
        continue;
      }
      if (key.startsWith("@")) {
        if (hasAnyAttribute) {
          attributes.push(
            `${elementName(key.slice(1), ctx)}="${escapeXmlAttrChars(serializePrimitive(value))}"`,
          );
        }
        continue;
      }
      if (anyWildcards.length > 0) {
        extraElements.push([key, value]);
      }
    }
  }

  // Bucket each extra under its wildcard: the first whose namespace
  // constraint allows the extra's namespace (single-wildcard types need no
  // matching; leniency: unmatched extras go to the first wildcard).
  const wildcardBuckets = new Map<XmlFieldMeta, [string, unknown][]>();
  const firstAny = anyWildcards[0];
  if (extraElements.length > 0 && firstAny !== undefined) {
    const targetNamespace = splitClark(findObjectMeta(schema)?.qname ?? "{}").namespace;
    for (const extra of extraElements) {
      const namespace = splitClark(extra[0]).namespace;
      const wildcard =
        anyWildcards.length === 1
          ? firstAny
          : (anyWildcards.find((candidate) =>
              wildcardAllows(candidate.namespaceConstraint ?? "##any", targetNamespace, namespace),
            ) ?? firstAny);
      const bucket = wildcardBuckets.get(wildcard) ?? [];
      bucket.push(extra);
      wildcardBuckets.set(wildcard, bucket);
    }
  }
  const flushWildcard = (wildcard: XmlFieldMeta): void => {
    const bucket = wildcardBuckets.get(wildcard);
    if (bucket === undefined) {
      return;
    }
    wildcardBuckets.delete(wildcard);
    for (const [key, value] of bucket) {
      usesXsi =
        pushOpenChildren(
          elements,
          elementName(key, ctx),
          value,
          ctx,
          openXsiTypeStore.get(obj)?.get(key),
        ) || usesXsi;
    }
  };

  // Emit one attribute field (order-insignificant).
  const emitAttribute = (key: string, fieldMeta: XmlFieldMeta, fieldSchema: AnySchema): void => {
    const value = obj[key];
    if (value === undefined) {
      return;
    }
    const field = analyzeField(fieldSchema);
    // XSD: an attribute equal to its default need not be written.
    if (field.hasDefault && value === field.defaultValue) {
      return;
    }
    const stored = lexicals?.get(key);
    const storedSingle = typeof stored === "string" ? stored : undefined;
    const leaf = serializeStoredLeaf(fieldMeta, field.itemSchema, value, storedSingle);
    const qnameNs = fieldMeta.qnameValue ? qnameNsStore.get(obj)?.get(key) : undefined;
    const declared = declareQNamePrefixes(
      leaf,
      typeof qnameNs === "object" && !Array.isArray(qnameNs) ? qnameNs : undefined,
      ctx,
    );
    attributes.push(`${elementName(fieldMeta.qname, ctx)}="${escapeXmlAttrChars(declared)}"`);
  };

  // Build one element-field occurrence (index i into the field's value
  // array), honoring retained lexicals and substitution-group member tags.
  // Returns the element string, or undefined for a hole in the value array.
  const emitElementOccurrence = (
    key: string,
    fieldMeta: XmlFieldMeta,
    fieldSchema: AnySchema,
    i: number,
  ): string | undefined => {
    const field = analyzeField(fieldSchema);
    const value = obj[key];
    const values = field.isArray ? (Array.isArray(value) ? value : [value]) : [value];
    const item = values[i];
    if (item === undefined) {
      return undefined;
    }
    const stored = lexicals?.get(key);
    const storedSingle = typeof stored === "string" ? stored : undefined;
    const storedQNames = substQNames?.get(key);
    // A substituted occurrence re-emits its member tag and serializes with
    // the member's own type schema; head occurrences use the field qname.
    const occurrenceQName =
      (Array.isArray(storedQNames) ? storedQNames[i] : storedQNames) ?? fieldMeta.qname;
    const itemSchema = substitutionSchemaFor(occurrenceQName, field.itemSchema);
    const localName = elementName(occurrenceQName, ctx);
    if (item === null) {
      usesXsi = true;
      // Nil attributes captured at parse time (identity key fields survive
      // xsi:nil) re-emit alongside the nil marker.
      const nilFields = Object.values(findFieldsMeta(itemSchema) ?? {});
      const nilAttrs = (occurrenceAt<NilAttr[]>(nilAttributeStore, obj, key, i) ?? []).map(
        ([clark, lexical, bindings]) =>
          `${elementName(clark, ctx)}="${escapeXmlAttrChars(declareQNamePrefixes(escapeXml(lexical), nilFields.some((f) => f.kind === "attribute" && f.qname === clark && f.qnameValue) ? bindings : undefined, ctx))}"`,
      );
      const attrStr = nilAttrs.length > 0 ? ` ${nilAttrs.join(" ")}` : "";
      return `<${localName}${attrStr} xsi:nil="true"/>`;
    }
    if (fieldMeta.wrapped !== undefined) {
      const wrapped = fieldMeta.wrapped;
      const storedItem = Array.isArray(stored) ? stored[i] : storedSingle;
      const leaf = serializeStoredLeaf(
        {
          kind: wrapped.kind,
          qname: wrapped.qname,
          ...(wrapped.datatype === undefined ? {} : { datatype: wrapped.datatype }),
          ...(wrapped.qnameValue === true ? { qnameValue: true } : {}),
        },
        itemSchema,
        item,
        storedItem,
      );
      const qnameNs = wrapped.qnameValue ? qnameNsStore.get(obj)?.get(key) : undefined;
      const bindings = Array.isArray(qnameNs) ? qnameNs[i] : qnameNs;
      const declared = declareQNamePrefixes(
        leaf,
        typeof bindings === "object" ? bindings : undefined,
        ctx,
      );
      if (wrapped.kind === "text") {
        return `<${localName}>${declared}</${localName}>`;
      }
      return `<${localName} ${elementName(wrapped.qname, ctx)}="${escapeXmlAttrChars(declared)}"/>`;
    }
    if (fieldMeta.open) {
      const inner = openSerialize(item, ctx);
      usesXsi = usesXsi || inner.usesXsi;
      // Captured xsi:type of the open occurrence (see openXsiTypeStore).
      const openXsiType = occurrenceAt<string>(openXsiTypeStore, obj, key, i);
      const attrs = [...inner.attributes];
      if (openXsiType !== undefined) {
        usesXsi = true;
        attrs.push(`xsi:type="${elementName(openXsiType, ctx)}"`);
      }
      const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
      return `<${localName}${attrStr}>${inner.body}</${localName}>`;
    }
    const xsiUnion = xsiTypeUnionDef(itemSchema);
    if (xsiUnion !== undefined && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const { option, xsiTypeAttr } = xsiTypeVariantFor(xsiUnion, record, ctx);
      // Unknown-xsi:type capture: re-attach the original xsi:type.
      const captureAttr =
        xsiTypeAttr === undefined ? xsiTypeAttrFor(xsiCaptureStore.get(record), ctx) : undefined;
      const typeAttr = xsiTypeAttr ?? captureAttr;
      const inner = writeObjectFields(option, record, ctx);
      usesXsi = usesXsi || inner.usesXsi || typeAttr !== undefined;
      const attrs = typeAttr === undefined ? inner.attributes : [...inner.attributes, typeAttr];
      const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
      return `<${localName}${attrStr}>${inner.elements.join("")}</${localName}>`;
    }
    if (hasObjectShape(itemSchema) && typeof item === "object" && !Array.isArray(item)) {
      const inner = writeObjectFields(itemSchema, item as Record<string, unknown>, ctx);
      usesXsi = usesXsi || inner.usesXsi;
      const attrStr = inner.attributes.length > 0 ? ` ${inner.attributes.join(" ")}` : "";
      return `<${localName}${attrStr}>${inner.elements.join("")}</${localName}>`;
    }
    const storedItem = Array.isArray(stored) ? stored[i] : storedSingle;
    // Merged same-qname siblings: the fixed lexical of this occurrence's
    // position.
    const positionalFixed = fieldMeta.fixedLexicals?.[i];
    const leafMeta =
      positionalFixed === undefined ? fieldMeta : { ...fieldMeta, fixedLexical: positionalFixed };
    const leaf = serializeStoredLeaf(leafMeta, itemSchema, item, storedItem);
    const qnameNs = fieldMeta.qnameValue ? qnameNsStore.get(obj)?.get(key) : undefined;
    const bindings = Array.isArray(qnameNs) ? qnameNs[i] : qnameNs;
    // A complex simpleContent xsi:type on a simple-typed slot: re-emit the
    // original QName and the derived attributes the scalar output dropped.
    const simpleContentXsi = occurrenceAt<SimpleContentXsiCapture>(
      simpleContentXsiStore,
      obj,
      key,
      i,
    );
    if (simpleContentXsi !== undefined) {
      usesXsi = true;
      const attrs = [
        `xsi:type="${elementName(simpleContentXsi.typeQName, ctx)}"`,
        ...simpleContentXsi.attributes.map(
          ([clark, lexical]) =>
            `${elementName(clark, ctx)}="${escapeXmlAttrChars(escapeXml(lexical))}"`,
        ),
      ];
      return `<${localName} ${attrs.join(" ")}>${declareQNamePrefixes(leaf, bindings, ctx)}</${localName}>`;
    }
    // xs:anySimpleType: re-emit the captured xsi:type — it is the value's
    // datatype, and dropping it would change identity-constraint semantics
    // on re-parse.
    const simpleXsiType =
      fieldMeta.anySimpleType === true
        ? occurrenceAt<string>(openXsiTypeStore, obj, key, i)
        : undefined;
    const typeAttr =
      simpleXsiType === undefined ? "" : ` xsi:type="${elementName(simpleXsiType, ctx)}"`;
    if (typeAttr !== "") {
      usesXsi = true;
    }
    return `<${localName}${typeAttr}>${declareQNamePrefixes(leaf, bindings, ctx)}</${localName}>`;
  };

  // Build one ergonomic repeated-choice item (index i into the field's tagged
  // array): the tag picks the branch element, the single property carries its
  // value. Object branches recurse through writeObjectFields.
  const emitChoiceItem = (
    key: string,
    fieldMeta: XmlFieldMeta,
    fieldSchema: AnySchema,
    i: number,
  ): string | undefined => {
    const choice = fieldMeta.choice;
    if (choice === undefined) {
      return undefined;
    }
    const value = obj[key];
    if (value === undefined) {
      return undefined;
    }
    const items = Array.isArray(value) ? value : [value];
    const item = items[i];
    if (item === undefined) {
      return undefined;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`choice field "${key}" holds an untagged item`);
    }
    const record = item as Record<string, unknown>;
    const tag = Object.keys(record)[0];
    const branch = choice.branches.find((b) => b.tag === tag);
    if (tag === undefined || branch === undefined) {
      throw new Error(`choice field "${key}" item has no known branch tag`);
    }
    const branchSchema = choiceBranchSchema(fieldSchema, tag);
    if (branchSchema === undefined) {
      throw new Error(`choice field "${key}" has no schema for branch "${tag}"`);
    }
    const leafValue = record[tag];
    const localName = elementName(branch.qname, ctx);
    if (leafValue === null) {
      usesXsi = true;
      return `<${localName} xsi:nil="true"/>`;
    }
    if (hasObjectShape(branchSchema) && typeof leafValue === "object") {
      const inner = writeObjectFields(branchSchema, leafValue as Record<string, unknown>, ctx);
      usesXsi = usesXsi || inner.usesXsi;
      const attrStr = inner.attributes.length > 0 ? ` ${inner.attributes.join(" ")}` : "";
      return `<${localName}${attrStr}>${inner.elements.join("")}</${localName}>`;
    }
    const branchMeta: XmlFieldMeta = {
      kind: "element",
      qname: branch.qname,
      ...(branch.datatype === undefined ? {} : { datatype: branch.datatype }),
      ...(branch.qnameValue === true ? { qnameValue: true } : {}),
    };
    const stored = lexicals?.get(key);
    const storedItem = Array.isArray(stored) ? stored[i] : undefined;
    const leaf = serializeStoredLeaf(branchMeta, branchSchema, leafValue, storedItem);
    const qnameNs = branch.qnameValue ? qnameNsStore.get(obj)?.get(key) : undefined;
    const bindings = Array.isArray(qnameNs) ? qnameNs[i] : qnameNs;
    // A complex simpleContent xsi:type on a simple-typed branch: re-emit the
    // original QName and the derived attributes the scalar value dropped.
    const simpleContentXsi = occurrenceAt<SimpleContentXsiCapture>(
      simpleContentXsiStore,
      obj,
      key,
      i,
    );
    if (simpleContentXsi !== undefined) {
      usesXsi = true;
      const attrs = [
        `xsi:type="${elementName(simpleContentXsi.typeQName, ctx)}"`,
        ...simpleContentXsi.attributes.map(
          ([clark, lexical]) =>
            `${elementName(clark, ctx)}="${escapeXmlAttrChars(escapeXml(lexical))}"`,
        ),
      ];
      return `<${localName} ${attrs.join(" ")}>${declareQNamePrefixes(
        leaf,
        typeof bindings === "object" ? bindings : undefined,
        ctx,
      )}</${localName}>`;
    }
    return `<${localName}>${declareQNamePrefixes(
      leaf,
      typeof bindings === "object" ? bindings : undefined,
      ctx,
    )}</${localName}>`;
  };

  // Parsed data that still matches its parse-time recording replays the
  // children in document order (wildcard extras included) so interleaved
  // repeated compositors survive the round-trip. Mutated or hand-built data
  // falls back to schema-order emission below.
  const isRepeated = (key: string): boolean =>
    shape[key] !== undefined && analyzeField(shape[key]).isArray;
  const documentOrder =
    xsiCapture === undefined
      ? documentOrderTracker.usable(
          obj,
          fields,
          anyWildcards.length > 0,
          isSyntheticKey,
          isRepeated,
        )
      : documentOrderTracker.usableCapture(
          xsiCapture.order,
          xsiCapture.extras,
          obj,
          fields,
          isRepeated,
        );
  if (documentOrder !== undefined) {
    // Occurrences are built in schema order and only assembled in document
    // order, so namespace prefix allocation observes the same field sequence
    // as the schema-order path.
    const buffered = new Map<string, (string | undefined)[]>();
    for (const [key, fieldMeta] of Object.entries(fields)) {
      const fieldSchema = shape[key];
      if (!fieldSchema) {
        continue;
      }
      if (fieldMeta.kind === "attribute") {
        emitAttribute(key, fieldMeta, fieldSchema);
        continue;
      }
      if (fieldMeta.kind === "choice") {
        const choiceValue = obj[key];
        if (choiceValue === undefined) {
          continue;
        }
        const choiceItems = Array.isArray(choiceValue) ? choiceValue : [choiceValue];
        buffered.set(
          key,
          choiceItems.map((_, i) => emitChoiceItem(key, fieldMeta, fieldSchema, i)),
        );
        continue;
      }
      if (fieldMeta.kind !== "element") {
        continue;
      }
      const value = obj[key];
      if (value === undefined) {
        continue;
      }
      const field = analyzeField(fieldSchema);
      const values = field.isArray ? (Array.isArray(value) ? value : [value]) : [value];
      buffered.set(
        key,
        values.map((_, i) => emitElementOccurrence(key, fieldMeta, fieldSchema, i)),
      );
    }
    documentOrderTracker.replay(
      documentOrder,
      buffered,
      // Wildcard extra (or unknown-xsi:type capture), recorded under its
      // clark key.
      (key) => obj[key] ?? xsiCapture?.extras[key],
      (xml) => elements.push(xml),
      (key, item, index) => {
        usesXsi =
          pushOpenChildren(elements, elementName(key, ctx), item, ctx, [
            openXsiTypeStore.get(obj)?.get(key)?.[index],
          ]) || usesXsi;
      },
    );
    return { attributes, elements, usesXsi };
  }

  let elementOrdinal = 0;
  for (const [key, fieldMeta] of Object.entries(fields)) {
    const fieldSchema = shape[key];
    const value = obj[key];
    if (!fieldSchema) {
      continue;
    }
    if (fieldMeta.kind === "element" || fieldMeta.kind === "choice") {
      // Extras of a wildcard sitting at this ordinal precede the field.
      for (const wildcard of anyWildcards) {
        if (wildcard.position === elementOrdinal) {
          flushWildcard(wildcard);
        }
      }
      elementOrdinal++;
    }
    if (fieldMeta.kind === "attribute") {
      emitAttribute(key, fieldMeta, fieldSchema);
      continue;
    }

    if (fieldMeta.kind === "text") {
      if (value === undefined) {
        continue;
      }
      const field = analyzeField(fieldSchema);
      const stored = lexicals?.get(key);
      const storedSingle = typeof stored === "string" ? stored : undefined;
      const bindings = fieldMeta.qnameValue ? qnameNsStore.get(obj)?.get(key) : undefined;
      elements.push(
        declareQNamePrefixes(
          serializeStoredLeaf(fieldMeta, field.itemSchema, value, storedSingle),
          bindings !== undefined && !Array.isArray(bindings) ? bindings : undefined,
          ctx,
        ),
      );
      continue;
    }

    if (fieldMeta.kind === "choice") {
      if (value === undefined) {
        continue;
      }
      const choiceItems = Array.isArray(value) ? value : [value];
      for (let i = 0; i < choiceItems.length; i++) {
        const emitted = emitChoiceItem(key, fieldMeta, fieldSchema, i);
        if (emitted !== undefined) {
          elements.push(emitted);
        }
      }
      continue;
    }

    if (value === undefined) {
      continue;
    }
    // Elements are always written when present in the data — even when equal
    // to their default/fixed, which are parse-time concerns only.
    const field = analyzeField(fieldSchema);
    const values = field.isArray ? (Array.isArray(value) ? value : [value]) : [value];
    for (let i = 0; i < values.length; i++) {
      const emitted = emitElementOccurrence(key, fieldMeta, fieldSchema, i);
      if (emitted !== undefined) {
        elements.push(emitted);
      }
    }
  }

  // Wildcards trailing all declared element fields (or without a position,
  // e.g. hand-written schemas): their extras serialize last.
  for (const wildcard of anyWildcards) {
    flushWildcard(wildcard);
  }

  // Unknown-xsi:type capture whose recorded order does not match the value
  // (mutated data, or no order was recorded): extras append after the
  // declared content rather than being dropped.
  if (xsiCapture !== undefined) {
    for (const [clark, values] of Object.entries(xsiCapture.extras)) {
      for (const [index, extra] of values.entries()) {
        usesXsi =
          pushOpenChildren(elements, elementName(clark, ctx), extra, ctx, [
            openXsiTypeStore.get(obj)?.get(clark)?.[index],
          ]) || usesXsi;
      }
    }
  }

  return { attributes, elements, usesXsi };
};

// ---------------------------------------------------------------------------
// Identity constraints (xs:key / xs:keyref / xs:unique)
//
// The shared engine owns the semantics; the runtime supplies the parsed-tree
// provenance, lexicals, QName bindings, and substitution metadata.
const identityProvenanceFor = (
  container: object,
  key: string,
  index: number,
): IdentityProvenance => {
  const lexical = lexicalStore.get(container)?.get(key);
  const bindings = qnameNsStore.get(container)?.get(key);
  return {
    lexical: Array.isArray(lexical) ? lexical[index] : lexical,
    qnameNs: Array.isArray(bindings) ? bindings[index] : bindings,
    xsiType: occurrenceAt<string>(openXsiTypeStore, container, key, index),
    nilAttributes: occurrenceAt<NilAttr[]>(nilAttributeStore, container, key, index),
  };
};

const XSD_DECIMAL_FAMILY = new Set([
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
]);
const XSD_STRING_FAMILY = new Set([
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
]);
const xsdIdentityFamily = (typeQName: string): string => {
  const { namespace, local } = splitClark(typeQName);
  if (namespace !== "http://www.w3.org/2001/XMLSchema") {
    return typeQName;
  }
  if (XSD_DECIMAL_FAMILY.has(local)) {
    return "{http://www.w3.org/2001/XMLSchema}decimal";
  }
  if (XSD_STRING_FAMILY.has(local)) {
    return "{http://www.w3.org/2001/XMLSchema}string";
  }
  return typeQName;
};

const typedIdentityValue = (node: IdentityNode, descriptor: XmlSimpleTypeMeta): unknown => {
  const { value, schema, lexical, qnameNs } = node;
  const def = schema === undefined ? undefined : unwrapModifiers(schema)._zod.def;
  if (descriptor.primitive === "union" && def?.type === "union") {
    for (const [i, option] of (def as z.core.$ZodUnionDef).options.entries()) {
      try {
        const parsed = (option as z.ZodType).safeParse(
          lexical === undefined ? value : coerceLexical(lexical, option),
        );
        if (!parsed.success) {
          continue;
        }
        const member = findMeta(option, (m) => m.simpleType)?.simpleType ?? descriptor.members?.[i];
        return member === undefined
          ? parsed.data
          : typedIdentityValue({ ...node, value: parsed.data, schema: option }, member);
      } catch {
        /* Try the next validating member. */
      }
    }
    return value;
  }
  if (descriptor.primitive === "list") {
    const array =
      def?.type === "pipe" ? unwrapModifiers((def as z.core.$ZodPipeDef).out)._zod.def : def;
    const itemSchema = array?.type === "array" ? (array as z.core.$ZodArrayDef).element : undefined;
    const values = Array.isArray(value)
      ? value
      : trimXmlWhitespace(String(value))
          .split(/[\t\n\r ]+/)
          .filter(Boolean);
    const tokens =
      lexical === undefined
        ? undefined
        : trimXmlWhitespace(lexical)
            .split(/[\t\n\r ]+/)
            .filter(Boolean);
    return {
      $list: values.map((item, i) =>
        typedIdentityValue(
          { ...node, value: item, schema: itemSchema, lexical: tokens?.[i] },
          descriptor.item ?? { primitive: "string" },
        ),
      ),
    };
  }
  const raw =
    lexical ??
    (typeof value === "string" || typeof value === "number" || typeof value === "bigint"
      ? String(value)
      : undefined);
  let canonical: unknown = value;
  try {
    if (descriptor.primitive === "decimal" && raw !== undefined) {
      canonical = canonicalDecimalLexical(raw);
    } else if (
      (descriptor.primitive === "float" || descriptor.primitive === "double") &&
      typeof value === "string"
    ) {
      canonical = coerceNumberValue(trimXmlWhitespace(value));
    } else if (descriptor.primitive === "boolean" && typeof value === "string") {
      canonical = coerceBoolean(value);
    } else if (STRUCTURED_IDENTITY_TYPES.has(descriptor.primitive)) {
      const datatype = descriptor.primitive as XsdDatatypeName;
      const structured =
        typeof value === "string"
          ? parseXsdDatatype(datatype, value)
          : (value as XsdStructuredValue);
      canonical =
        datatype === "time" || datatype === "duration"
          ? writeXsdDatatype(datatype, structured)
          : writeXsdDateTime(xsdUtcComparable(datatype, structured));
    } else if (
      (descriptor.primitive === "QName" || descriptor.primitive === "NOTATION") &&
      typeof value === "string"
    ) {
      const name = splitQName(trimXmlWhitespace(value));
      canonical = `{${qnameNs?.[name.prefix] ?? ""}}${name.local}`;
    } else if (descriptor.primitive === "hexBinary" && typeof value === "string") {
      canonical = collapseWhiteSpace(value).toUpperCase();
    } else if (descriptor.primitive === "base64Binary" && typeof value === "string") {
      canonical = Buffer.from(value.replace(/[\t\n\r ]/g, ""), "base64").toString("hex");
    } else if (descriptor.primitive === "string" && typeof value === "string") {
      const local = descriptor.lexical;
      canonical =
        local === "normalizedString"
          ? value.replace(/[\t\n\r]/g, " ")
          : local !== undefined && local !== "string" && local !== "anySimpleType"
            ? collapseWhiteSpace(value)
            : value;
    }
  } catch {
    return value;
  }
  return {
    $xsiType: `{http://www.w3.org/2001/XMLSchema}${descriptor.primitive}`,
    $value: canonical,
  };
};

// The schema-normalized simple value of a field target: scalars as-is,
// objects through their text field (simple content). whiteSpace-collapsed
// types compare their collapsed form; QName-typed values resolve to their
// Clark form so equal QNames written with different prefixes match. A target
// with complex content is COMPLEX (a violation, §3.11.4); a nil/absent one
// is ABSENT.
const identitySimpleValue = (node: IdentityNode): unknown => {
  // A collapsed value wrapper is still an element with complex content; only
  // the attribute reached through identityAttributeNode is simple.
  if (node.wrapped !== undefined && node.wrapped.kind === "attribute") {
    return IDENTITY_COMPLEX;
  }
  const { value } = node;
  if (value === null || value === undefined) {
    return IDENTITY_ABSENT;
  }
  if (node.xsiType === undefined && node.schema !== undefined) {
    const descriptor = findMeta(node.schema, (m) => m.simpleType)?.simpleType;
    if (descriptor !== undefined) {
      return typedIdentityValue(node, descriptor);
    }
  }
  // An xsi:type-annotated open value compares under its primitive datatype
  // (§3.11.1: equal values must share a primitive type — boolean "1" is not
  // decimal "1"; equal values of one family compare equal — unsignedByte "1"
  // is decimal "1", and decimal "3.0" is decimal "3.00").
  if (node.xsiType !== undefined) {
    const simple = identitySimpleValue({ ...node, schema: undefined, xsiType: undefined });
    if (simple === IDENTITY_ABSENT || simple === IDENTITY_COMPLEX) {
      return simple;
    }
    if (node.xsiType.startsWith("{http://www.w3.org/2001/XMLSchema}")) {
      const family = splitClark(xsdIdentityFamily(node.xsiType)).local;
      return typedIdentityValue(
        {
          ...node,
          value: simple,
          schema: undefined,
          lexical: typeof simple === "string" ? simple : node.lexical,
        },
        { primitive: family, lexical: splitClark(node.xsiType).local },
      );
    }
    return {
      $xsiType: xsdIdentityFamily(node.xsiType),
      $value: openIdentityValue(simple, node.xsiType),
    };
  }
  if (typeof value === "string") {
    // String-backed decimals compare by value (canonical form), and stay
    // distinct from plain strings of the same text.
    if (node.schema !== undefined && isDecimalStringSchema(node.schema)) {
      return { $decimal: value };
    }
    if (node.qnameNs !== undefined) {
      const { prefix, local } = splitQName(value.trim());
      const ns = prefix === "" ? node.qnameNs[""] : node.qnameNs[prefix];
      return ns === undefined ? value.trim() : `{${ns}}${local}`;
    }
    const whiteSpace =
      node.schema === undefined ? undefined : findFacetsMeta(node.schema)?.whiteSpace;
    return whiteSpace === undefined ? value : applyWhiteSpace(value, whiteSpace);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return IDENTITY_ABSENT;
  }
  const fields = node.schema === undefined ? undefined : findFieldsMeta(node.schema);
  if (fields !== undefined) {
    for (const [key, fieldMeta] of Object.entries(fields)) {
      if (fieldMeta.kind === "text") {
        const text = (value as Record<string, unknown>)[key];
        const shape = objectDefOf(node.schema as AnySchema)?.shape ?? {};
        const bindings = qnameNsStore.get(value)?.get(key);
        const lexical = lexicalStore.get(value)?.get(key);
        return text === undefined
          ? IDENTITY_ABSENT
          : identitySimpleValue({
              ...node,
              value: text,
              schema: shape[key],
              lexical: typeof lexical === "string" ? lexical : undefined,
              qnameNs: bindings !== undefined && !Array.isArray(bindings) ? bindings : undefined,
            });
      }
    }
  }
  // An object without simple content is a complex-typed field target.
  return IDENTITY_COMPLEX;
};

const identityIssues = (rootSchema: AnySchema, data: unknown): z.core.$ZodIssue[] =>
  sharedIdentityIssues(
    {
      getRootMeta: findRootMeta,
      getFieldsMeta: findFieldsMeta,
      getProvenance: identityProvenanceFor,
      getSubstQName: (container, key, index) => {
        const record = substQNameStore.get(container)?.get(key);
        return (Array.isArray(record) ? record[index] : record) as QName | undefined;
      },
      getRootLexical: (schema) => rootLexicals.get(schema),
      simpleValue: identitySimpleValue,
      coerceLexical,
      getSubstitutionSchema: substitutionSchemaFor,
      getSubstitutionMemberMeta: findSubstElementMeta,
      getChoiceBranchSchema: choiceBranchSchema,
      getXsiTypeOptionQName: xsiTypeOptionQName,
    },
    rootSchema,
    data,
  );

// Public API — mirrors zod: parseXml throws, safeParseXml returns a result.
// ---------------------------------------------------------------------------

export type ParseXmlOptions = {
  // Skip the final schema validation (including identity constraints). Fast
  // path for input already checked by the libxml2 conformance tier
  // (xsd-to-zod/validate).
  validate?: false;
  // Skip only the identity-constraint pass (xs:key/xs:keyref/xs:unique) —
  // schema validation still runs. For documents whose referential integrity
  // is knowingly broken (partial exports, data being repaired).
  identityConstraints?: false;
  // Retain original scalar lexicals for unchanged values. XML formatting,
  // comments, namespace spelling and mixed-content interleaving are not retained.
  // Off by default: serializeXml derives lexicals from the parsed values
  // (shortest round-trip form, e.g. "1" for "1.0").
  retainLexicals?: boolean;
};

/**
 * Parse XML against a generated root schema. Returns the walked data validated
 * by `schema.safeParse` (validation is enforced by construction), or a failure
 * result carrying the ZodError — or the plain Error for structural problems
 * (root not found, invalid lexicals).
 */
export const safeParseXml = <S extends z.ZodType>(
  schema: S,
  xml: string,
  opts?: ParseXmlOptions,
): { success: true; data: z.output<S> } | { success: false; error: unknown } => {
  let data: unknown;
  const read: ReadCtx = {
    retainLexicals: opts?.retainLexicals === true || findRootMeta(schema)?.hasIdentity === true,
  };
  // Choice groups are validated during the walk (registry-meta driven); the
  // validate:false fast path skips them, exactly as it skipped the refines.
  const walk: WalkCtx | undefined = opts?.validate === false ? undefined : { issues: [], path: [] };
  try {
    data = walkRoot(schema, xml, walk, read);
  } catch (error) {
    return { success: false, error };
  }
  if (opts?.validate === false) {
    rememberRootLexical(schema, data);
    return { success: true, data: data as z.output<S> };
  }
  let result: z.ZodSafeParseResult<z.output<S>>;
  try {
    result = schema.safeParse(data);
  } catch (error) {
    return { success: false, error };
  }
  const choiceIssues = walk?.issues ?? [];
  if (!result.success) {
    // Xor-narrowed types enforce their choice groups in the schema itself, so
    // schema.safeParse can report the same message the walker collected.
    const issueKey = (issue: { message: string; path: readonly PropertyKey[] }): string =>
      `${issue.message}\u0000${issue.path.map(String).join("\u0001")}`;
    const schemaKeys = new Set(result.error.issues.map(issueKey));
    const extraChoiceIssues = choiceIssues.filter((issue) => !schemaKeys.has(issueKey(issue)));
    return {
      success: false,
      error:
        extraChoiceIssues.length > 0
          ? new z.ZodError([...result.error.issues, ...extraChoiceIssues])
          : result.error,
    };
  }
  if (choiceIssues.length > 0) {
    return { success: false, error: new z.ZodError(choiceIssues) };
  }
  // zod rebuilt the tree during validation — re-key the retained lexicals.
  transferLexicals(data, result.data);
  rememberRootLexical(schema, result.data);
  // Identity constraints run on the validated tree (substitution side
  // channels re-keyed onto it above); gated on the module declaring any.
  if (opts?.identityConstraints !== false && findRootMeta(schema)?.hasIdentity === true) {
    const issues = identityIssues(schema, result.data);
    if (issues.length > 0) {
      return { success: false, error: new z.ZodError(issues) };
    }
  }
  return { success: true, data: result.data as z.output<S> };
};

/**
 * Parse XML against a generated root schema; throws ZodError on validation
 * failure (and plain Errors for structural problems). Use safeParseXml for a
 * result-object variant.
 */
export const parseXml = <S extends z.ZodType>(
  schema: S,
  xml: string,
  opts?: ParseXmlOptions,
): z.output<S> => {
  const result = safeParseXml(schema, xml, opts);
  if (!result.success) {
    throw result.error;
  }
  return result.data;
};

/**
 * Serialize data to XML against a generated root schema. Accepts the schema's
 * input type: the data is validated through the schema first, so defaults
 * apply and invalid data fails with a ZodError before anything is emitted.
 */
export type SerializeXmlOptions = {
  /** Namespace context for a primitive QName root, including "" for its default namespace. */
  rootNamespaces?: Record<string, string>;
  /**
   * Preferred namespace prefixes, keyed by namespace URI. Entries override the
   * source schema's conventional prefixes (carried in registry metadata);
   * namespaces without either fall back to generated `nsN` prefixes. A
   * preference that collides with a reserved or already-used prefix is
   * ignored. Prefixes must be non-empty.
   */
  prefixes?: Record<string, string>;
};

export const serializeXml = <S extends z.ZodType>(
  schema: S,
  data: z.input<S>,
  opts?: SerializeXmlOptions,
): string => {
  const meta = findRootMeta(schema);
  if (!meta?.root) {
    throw new Error("schema is not an XML root: no root qname registered in xmlRegistry");
  }
  warnOnGeneratorMismatch(meta);
  // zod rebuilds the tree during validation — duplicate the parse-time side
  // channels (retained lexicals, xsi:type captures, document order) onto the
  // validated tree, exactly as safeParseXml does. Mode "copy" leaves the
  // caller's tree intact so it can be serialized again. No rootLexicals
  // refresh is needed here: root entries are keyed by schema and every read
  // revalidates the retained lexical against the value being serialized
  // (storedLexicalFor), so one document's recording can never attach to
  // another's.
  const result = schema.safeParse(data);
  if (!result.success) {
    throw result.error;
  }
  transferLexicals(data, result.data, "copy");
  const value: z.output<S> = result.data;
  const rootEntry = rootLexicalFor(schema, data, opts?.rootNamespaces);
  const rootInfo = splitClark(meta.root);
  const preferredPrefixes = new Map<string, string>(Object.entries(meta.namespacePrefixes ?? {}));
  for (const [uri, prefix] of Object.entries(opts?.prefixes ?? {})) {
    preferredPrefixes.set(uri, prefix);
  }
  const ctx: SerializeCtx = {
    prefixMap: new Map<string, string>(),
    preferredPrefixes,
    qnameNs: new Map<string, string>(),
  };

  const typeSchema = peelOnce(schema);
  ctx.allowDefaultQName =
    rootInfo.namespace !== "" &&
    (!hasObjectShape(typeSchema) ||
      Object.values(findFieldsMeta(typeSchema) ?? {}).every(
        (field) => field.kind === "text" || field.kind === "attribute",
      ));
  const xsiUnion =
    value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value)
      ? xsiTypeUnionDef(typeSchema)
      : undefined;
  let body = "";
  let attributes: string[] = [];
  let usesXsi = false;
  // Narrowed once: both object branches below only run for non-array object
  // values (see the xsiUnion/hasObjectShape guards).
  const valueRecord = value as Record<string, unknown>;
  if (value === null || value === undefined) {
    usesXsi = true;
  } else if (meta.open) {
    const inner = openSerialize(value, ctx);
    attributes = inner.attributes;
    usesXsi = inner.usesXsi;
    body = inner.body;
  } else if (xsiUnion !== undefined) {
    const { option, xsiTypeAttr } = xsiTypeVariantFor(xsiUnion, valueRecord, ctx);
    // Unknown-xsi:type capture at the root: re-attach the original xsi:type.
    const typeAttr = xsiTypeAttr ?? xsiTypeAttrFor(xsiCaptureStore.get(valueRecord), ctx);
    const inner = writeObjectFields(option, valueRecord, ctx);
    attributes = inner.attributes;
    usesXsi = inner.usesXsi || typeAttr !== undefined;
    body = inner.elements.join("");
    if (typeAttr !== undefined) {
      attributes.push(typeAttr);
    }
  } else if (hasObjectShape(typeSchema)) {
    const inner = writeObjectFields(typeSchema, valueRecord, ctx);
    attributes = inner.attributes;
    usesXsi = inner.usesXsi;
    body = inner.elements.join("");
  } else if (meta.fixedLexical !== undefined) {
    // Fixed root: the declared fixed lexical when it denotes the value, else
    // the retained instance lexical (see serializeStoredLeaf).
    const entry = rootEntry;
    // Structured fixed values (datatype set) cannot be compared by the
    // guard — the refine already enforced the constraint; anything else
    // falls back to the canonical form.
    const rootFixed =
      storedLexicalFor(meta.fixedLexical, value, typeSchema) ??
      storedLexicalFor(entry?.lexical, value, typeSchema) ??
      (meta.datatype === undefined ? undefined : meta.fixedLexical);
    body = rootFixed === undefined ? serializeLeaf(typeSchema, value) : escapeXml(rootFixed);
    if (meta.qnameValue && entry?.qnameNs !== undefined) {
      body = declareQNamePrefixes(body, entry.qnameNs, ctx);
    }
  } else if (meta.datatype === undefined) {
    const entry = rootEntry;
    const stored = storedLexicalFor(entry?.lexical, value, typeSchema);
    body = stored === undefined ? serializeLeaf(typeSchema, value) : escapeXml(stored);
    if (meta.qnameValue && entry?.qnameNs !== undefined) {
      body = declareQNamePrefixes(body, entry.qnameNs, ctx);
    }
  } else {
    // List-typed root: whitespace-joined canonical lexicals, one per item.
    const rootDatatype = meta.datatype;
    const stored = storedLexicalFor(rootEntry?.lexical, value, typeSchema);
    body =
      stored === undefined
        ? Array.isArray(value)
          ? value.map((item) => serializeDatatypeValue(rootDatatype, item)).join(" ")
          : serializeDatatypeValue(rootDatatype, value)
        : escapeXml(stored);
  }

  const rootSimpleContentXsi =
    meta.open || hasObjectShape(typeSchema) || xsiUnion !== undefined || value === null
      ? undefined
      : rootEntry?.simpleContentXsi;
  if (rootSimpleContentXsi !== undefined && value !== undefined) {
    usesXsi = true;
    attributes.push(`xsi:type="${elementName(rootSimpleContentXsi.typeQName, ctx)}"`);
    for (const [clark, lexical] of rootSimpleContentXsi.attributes) {
      attributes.push(`${elementName(clark, ctx)}="${escapeXmlAttrChars(escapeXml(lexical))}"`);
    }
  }

  if (
    !meta.open &&
    !hasObjectShape(typeSchema) &&
    xsiUnion === undefined &&
    value !== null &&
    value !== undefined
  ) {
    const facets = findFacetsMeta(typeSchema);
    if (facets !== undefined) {
      checkLexicalFacets(decodeXmlEntities(body), typeSchema, facets);
    }
  }
  const nsDecls: string[] = [];
  let rootTag = rootInfo.local;
  if (rootInfo.namespace) {
    const rootPrefix = choosePrefix(rootInfo.namespace, ctx);
    rootTag = `${rootPrefix}:${rootInfo.local}`;
    nsDecls.push(`xmlns:${rootPrefix}="${escapeXmlAttrChars(escapeXml(rootInfo.namespace))}"`);
  }
  for (const [uri, prefix] of ctx.prefixMap.entries()) {
    if (!uri || uri === rootInfo.namespace) {
      continue;
    }
    nsDecls.push(
      `${prefix === "" ? "xmlns" : `xmlns:${prefix}`}="${escapeXmlAttrChars(escapeXml(uri))}"`,
    );
  }
  for (const [prefix, uri] of ctx.qnameNs.entries()) {
    // The xml prefix is bound by definition and must not be declared.
    if (prefix === "xml") {
      continue;
    }
    nsDecls.push(
      `${prefix === "" ? "xmlns" : `xmlns:${prefix}`}="${escapeXmlAttrChars(escapeXml(uri))}"`,
    );
  }
  if (usesXsi) {
    nsDecls.push('xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"');
  }

  const attrs = [...nsDecls, ...attributes].join(" ");
  if (value === null || value === undefined) {
    const nilAttrs = [...nsDecls, 'xsi:nil="true"'].join(" ");
    return `<${rootTag} ${nilAttrs}/>`;
  }
  const opening = attrs ? `<${rootTag} ${attrs}>` : `<${rootTag}>`;
  return `${opening}${body}</${rootTag}>`;
};
