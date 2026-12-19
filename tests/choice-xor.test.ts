import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { main } from "../src/cli.js";
import { irToZod, parseXsd } from "../src/compiler.js";
import { parseXml, safeParseXml, serializeXml } from "../src/index.js";
import { expectTscPasses, importGeneratedSchemas, withTempDirAsync } from "./helpers.js";

const PAYMENT_XSD = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"
           targetNamespace="urn:shop" xmlns:t="urn:shop" elementFormDefault="qualified">
  <xs:complexType name="PaymentType">
    <xs:sequence>
      <xs:element name="amount" type="xs:decimal"/>
      <xs:choice>
        <xs:element name="card" type="xs:string"/>
        <xs:element name="iban" type="xs:string"/>
      </xs:choice>
    </xs:sequence>
  </xs:complexType>
  <xs:element name="payment" type="t:PaymentType"/>
</xs:schema>`;

const OPTIONAL_XSD = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"
           targetNamespace="urn:shop" xmlns:t="urn:shop" elementFormDefault="qualified">
  <xs:complexType name="OptionalPaymentType">
    <xs:sequence>
      <xs:element name="amount" type="xs:decimal"/>
      <xs:choice minOccurs="0">
        <xs:element name="card" type="xs:string"/>
        <xs:element name="iban" type="xs:string"/>
      </xs:choice>
    </xs:sequence>
  </xs:complexType>
  <xs:element name="optionalPayment" type="t:OptionalPaymentType"/>
</xs:schema>`;

const INHERIT_XSD = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"
           targetNamespace="urn:shop" xmlns:t="urn:shop" elementFormDefault="qualified">
  <xs:complexType name="BasePaymentType">
    <xs:sequence>
      <xs:element name="id" type="xs:string"/>
      <xs:choice>
        <xs:element name="card" type="xs:string"/>
        <xs:element name="iban" type="xs:string"/>
      </xs:choice>
    </xs:sequence>
  </xs:complexType>
  <xs:complexType name="DerivedPaymentType">
    <xs:complexContent>
      <xs:extension base="t:BasePaymentType">
        <xs:sequence>
          <xs:element name="currency" type="xs:string"/>
        </xs:sequence>
      </xs:extension>
    </xs:complexContent>
  </xs:complexType>
  <xs:element name="order" type="t:DerivedPaymentType"/>
</xs:schema>`;

const generate = async (
  xsd: string,
  opts: { choiceTypes?: "xor"; standalone?: boolean } = {},
): Promise<{ schemas: string; warnings: string[] }> => {
  let result = { schemas: "", warnings: [] as string[] };
  await withTempDirAsync(async (dir) => {
    const file = path.join(dir, "schema.xsd");
    fs.writeFileSync(file, xsd);
    result = irToZod(await parseXsd([file]), opts);
  });
  return result;
};

const generateAndImport = async (
  xsd: string,
  opts: { choiceTypes?: "xor"; standalone?: boolean } = {},
): Promise<Record<string, unknown>> => {
  const { schemas } = await generate(xsd, opts);
  return importGeneratedSchemas(schemas);
};

describe("choice-types xor", () => {
  it("emits a type-level xor union and enforces it in schema parse", async () => {
    const { schemas } = await generate(PAYMENT_XSD, { choiceTypes: "xor" });
    expect(schemas).toContain("export type PaymentType = {");
    expect(schemas).toContain('{ "card": string; "iban"?: never; }');
    expect(schemas).toContain('{ "iban": string; "card"?: never; }');
    expect(schemas).toContain(
      "export const PaymentTypeSchema = PaymentTypeSchemaRaw as unknown as z.ZodType<PaymentType, PaymentTypeIn>;",
    );
    expect(schemas).toContain("choiceGroupIssues(");
    expect(schemas).toContain("import { xmlRegistry, choiceGroupIssues } from 'xsd-to-zod';");

    const mod = await generateAndImport(PAYMENT_XSD, { choiceTypes: "xor" });
    const schema = mod["PaymentTypeSchema"] as z.ZodType;
    const message = "choice requires exactly one of: card, iban";

    expect(schema.safeParse({ amount: 10, card: "4242" }).success).toBe(true);
    expect(schema.safeParse({ amount: 10, iban: "DE89" }).success).toBe(true);
    for (const value of [{ amount: 10 }, { amount: 10, card: "4242", iban: "DE89" }]) {
      const failed = schema.safeParse(value);
      expect(failed.success).toBe(false);
      if (!failed.success) {
        expect(failed.error.issues.map((issue) => issue.message)).toEqual([message]);
      }
    }
  });

  it("parseXml reports a single choice error and serializeXml rejects invalid xor input", async () => {
    const mod = await generateAndImport(PAYMENT_XSD, { choiceTypes: "xor" });
    const root = mod["paymentSchema"] as z.ZodType;

    const xml = `<payment xmlns="urn:shop"><amount>10</amount><card>4242</card></payment>`;
    const parsed = parseXml(root, xml) as { amount: number; card: string };
    expect(parsed).toEqual({ amount: 10, card: "4242" });
    expect(serializeXml(root, { amount: 10, card: "4242" })).toContain("<t:card>4242</t:card>");

    const bad = `<payment xmlns="urn:shop"><amount>10</amount><card>4242</card><iban>DE89</iban></payment>`;
    const safe = safeParseXml(root, bad);
    expect(safe.success).toBe(false);
    if (!safe.success) {
      const error = safe.error as z.ZodError;
      expect(error.issues).toHaveLength(1);
      expect(error.issues[0]?.message).toBe("choice requires exactly one of: card, iban");
    }
    expect(() => serializeXml(root, { amount: 10, card: "4242", iban: "DE89" })).toThrow(
      /choice requires exactly one of/,
    );
  });

  it("keeps the default output byte-identical when choiceTypes is off", async () => {
    const base = await generate(PAYMENT_XSD);
    const xor = await generate(PAYMENT_XSD, { choiceTypes: "xor" });
    expect(base.schemas).not.toContain("choiceGroupIssues");
    expect(base.schemas).not.toContain("as z.ZodType<PaymentType");
    expect(base.schemas).toContain("export interface PaymentType {");
    expect(xor.schemas).not.toBe(base.schemas);

    const mod = await importGeneratedSchemas(base.schemas);
    const schema = mod["PaymentTypeSchema"] as z.ZodType;
    // Default output keeps parse-time choice enforcement in parseXml only.
    expect(schema.safeParse({ amount: 10, card: "4242", iban: "DE89" }).success).toBe(true);
  });

  it("admits no branch and at most one branch for an optional choice", async () => {
    const { schemas } = await generate(OPTIONAL_XSD, { choiceTypes: "xor" });
    expect(schemas).toContain("export type OptionalPaymentType = {");
    expect(schemas).toContain('{ "card"?: never; "iban"?: never }');

    const mod = await generateAndImport(OPTIONAL_XSD, { choiceTypes: "xor" });
    const schema = mod["OptionalPaymentTypeSchema"] as z.ZodType;
    expect(schema.safeParse({ amount: 10 }).success).toBe(true);
    expect(schema.safeParse({ amount: 10, card: "4242" }).success).toBe(true);
    const both = schema.safeParse({ amount: 10, card: "4242", iban: "DE89" });
    expect(both.success).toBe(false);
    if (!both.success) {
      expect(both.error.issues[0]?.message).toBe("choice allows at most one of: card, iban");
    }
  });

  it("intersects an extension-derived type with its xor base", async () => {
    const { schemas } = await generate(INHERIT_XSD, { choiceTypes: "xor" });
    expect(schemas).toContain("export type BasePaymentType = {");
    expect(schemas).toContain("export type DerivedPaymentType = BasePaymentType & {");
    expect(schemas).toContain('"currency": string;');

    const mod = await generateAndImport(INHERIT_XSD, { choiceTypes: "xor" });
    const schema = mod["DerivedPaymentTypeSchema"] as z.ZodType;
    expect(schema.safeParse({ id: "x", card: "4242", currency: "EUR" }).success).toBe(true);
    expect(schema.safeParse({ id: "x", card: "4242", iban: "DE89", currency: "EUR" }).success).toBe(
      false,
    );
    expect(schema.safeParse({ id: "x", currency: "EUR" }).success).toBe(false);
  });

  it("warns and comments for ineligible choices without narrowing them", async () => {
    const cases: Array<{ name: string; xsd: string; reason: string }> = [
      {
        name: "repeated",
        xsd: `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c" xmlns:t="urn:c">
  <xs:complexType name="RepeatedType">
    <xs:choice maxOccurs="unbounded">
      <xs:element name="a" type="xs:string"/>
      <xs:element name="b" type="xs:string"/>
    </xs:choice>
  </xs:complexType>
  <xs:element name="root" type="t:RepeatedType"/>
</xs:schema>`,
        reason: "repeated choice",
      },
      {
        name: "wildcard",
        xsd: `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c" xmlns:t="urn:c">
  <xs:complexType name="WildcardType">
    <xs:choice>
      <xs:element name="a" type="xs:string"/>
      <xs:any namespace="##any"/>
    </xs:choice>
  </xs:complexType>
  <xs:element name="root" type="t:WildcardType"/>
</xs:schema>`,
        reason: "wildcard branch",
      },
      {
        name: "nested",
        xsd: `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c" xmlns:t="urn:c">
  <xs:complexType name="NestedType">
    <xs:choice>
      <xs:sequence>
        <xs:element name="a" type="xs:string"/>
        <xs:choice>
          <xs:element name="b" type="xs:string"/>
          <xs:element name="c" type="xs:string"/>
        </xs:choice>
      </xs:sequence>
      <xs:element name="d" type="xs:string"/>
    </xs:choice>
  </xs:complexType>
  <xs:element name="root" type="t:NestedType"/>
</xs:schema>`,
        reason: "nested choice group",
      },
      {
        name: "over the branch cap",
        xsd: `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c" xmlns:t="urn:c">
  <xs:complexType name="CapType">
    <xs:choice>
      ${["a", "b", "c", "d", "e", "f", "g"]
        .map((name) => `<xs:element name="${name}" type="xs:string"/>`)
        .join("\n      ")}
    </xs:choice>
  </xs:complexType>
  <xs:element name="root" type="t:CapType"/>
</xs:schema>`,
        reason: "7 branches exceed the cap of 6",
      },
      {
        name: "multi-field branch",
        xsd: `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c" xmlns:t="urn:c">
  <xs:complexType name="MultiFieldType">
    <xs:choice>
      <xs:sequence>
        <xs:element name="a" type="xs:string"/>
        <xs:element name="b" type="xs:string"/>
      </xs:sequence>
      <xs:element name="c" type="xs:string"/>
    </xs:choice>
  </xs:complexType>
  <xs:element name="root" type="t:MultiFieldType"/>
</xs:schema>`,
        reason: "branch is not a single element field",
      },
    ];
    for (const testCase of cases) {
      const { schemas, warnings } = await generate(testCase.xsd, { choiceTypes: "xor" });
      expect(warnings.join("\n"), testCase.name).toContain(testCase.reason);
      expect(schemas, testCase.name).toContain(
        `// choice group 0 is not xor-narrowed: ${testCase.reason}.`,
      );
      expect(schemas, testCase.name).not.toContain("as z.ZodType<");
    }
  });

  it("keeps recursive types on optional fields and warns", async () => {
    const xsd = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:r" xmlns:t="urn:r">
  <xs:complexType name="NodeType">
    <xs:sequence>
      <xs:element name="value" type="xs:string"/>
      <xs:element name="child" type="t:NodeType" minOccurs="0"/>
      <xs:choice>
        <xs:element name="a" type="xs:string"/>
        <xs:element name="b" type="xs:string"/>
      </xs:choice>
    </xs:sequence>
  </xs:complexType>
  <xs:element name="node" type="t:NodeType"/>
</xs:schema>`;
    const { schemas, warnings } = await generate(xsd, { choiceTypes: "xor" });
    expect(warnings.join("\n")).toContain("recursive type");
    expect(schemas).toContain("// choice group 0 is not xor-narrowed: recursive type.");
    expect(schemas).toContain("export interface NodeType {");
    expect(schemas).not.toContain("choiceGroupIssues(");
  });

  it("typechecks an xor consumer under strict settings", async () => {
    const baseDir = path.resolve(".xsd-to-zod-tests");
    fs.mkdirSync(baseDir, { recursive: true });
    const dir = fs.mkdtempSync(path.join(baseDir, "choice-xor-"));
    try {
      const { schemas } = await generate(PAYMENT_XSD, { choiceTypes: "xor" });
      fs.writeFileSync(path.join(dir, "schema.zod.ts"), schemas);
      fs.writeFileSync(
        path.join(dir, "consumer.ts"),
        `import { z } from "zod";
import { parseXml, serializeXml } from "xsd-to-zod";
import { paymentSchema, PaymentTypeSchema } from "./schema.zod.js";
import type { PaymentType, PaymentTypeIn } from "./schema.zod.js";

const value: PaymentType = { amount: 10, card: "4242" };
const input: PaymentTypeIn = { amount: 10, iban: "DE89" };
serializeXml(paymentSchema, input);
const parsed: PaymentType = parseXml(paymentSchema, "<payment/>");
const inferred: z.infer<typeof PaymentTypeSchema> = value;

// @ts-expect-error both branches are rejected by the xor type
const both: PaymentType = { amount: 10, card: "4242", iban: "DE89" };
// @ts-expect-error a required choice needs one branch
const neither: PaymentType = { amount: 10 };
declare const doc: PaymentType;
// @ts-expect-error iban may be a string on the iban branch
const leaked: undefined = doc.iban;

export { value, input, parsed, inferred, both, neither, leaked };
`,
      );
      expectTscPasses([path.join(dir, "consumer.ts")], ["--exactOptionalPropertyTypes"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("combines with standalone output without duplicating the refinement", async () => {
    const { schemas } = await generate(PAYMENT_XSD, {
      choiceTypes: "xor",
      standalone: true,
    });
    expect(schemas).not.toContain("from 'xsd-to-zod'");
    expect(schemas).toContain("export type PaymentType =");
    expect(schemas.match(/superRefine\(/g) ?? []).toHaveLength(1);

    const mod = await importGeneratedSchemas(schemas);
    const schema = mod["PaymentTypeSchema"] as z.ZodType;
    expect(schema.safeParse({ amount: 10, card: "4242" }).success).toBe(true);
    expect(schema.safeParse({ amount: 10, card: "4242", iban: "DE89" }).success).toBe(false);
  });

  it("supports the CLI flag and rejects unknown modes", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    try {
      await withTempDirAsync(async (dir) => {
        const file = path.join(dir, "payment.xsd");
        const out = path.join(dir, "out");
        fs.writeFileSync(file, PAYMENT_XSD);
        expect(await main([file, "-o", out, "--choice-types", "xor", "--silent"])).toBe(0);
        const source = fs.readFileSync(path.join(out, "payment.zod.ts"), "utf8");
        expect(source).toContain("export type PaymentType = {");
        expect(source).toContain("choiceGroupIssues(");

        expect(await main([file, "-o", out, "--choice-types", "bogus", "--silent"])).toBe(1);
        expect(errors.join("\n")).toContain('invalid --choice-types mode: bogus (expected "xor")');
      });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
