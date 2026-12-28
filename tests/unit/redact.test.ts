import { describe, expect, test } from "bun:test";
import { maskIp, redact, scrubText, stripInvisible } from "../../src/redact.js";

describe("redact", () => {
  test.each([
    [{ taxId: 52998224725 }, { taxId: "***.982.247-**" }],
    [{ taxId: 1234567890 }, { taxId: "***.345.678-**" }],
    [{ cpf: "529.982.247-25" }, { cpf: "***.982.247-**" }],
    [{ note: "CPF 529.982.247-25" }, { note: "CPF ***.982.247-**" }],
    [{ keyType: "CPF", pixKey: "52998224725" }, { keyType: "CPF", pixKey: "***.982.247-**" }],
    [{ phoneNumber: "+5511999998888" }, { phoneNumber: "*****8888" }],
    [{ taxId: "12345678000190", email: "ana@example.com" }, { taxId: "12345678000190", email: "ana@example.com" }],
  ])("%j", (input, output) => {
    expect(redact(input)).toEqual(output);
  });

  test("scrubText leaves no personal data or credential in an error", () => {
    const text = scrubText("CPF 529.982.247-25 ou 52998224725, ana@example.com, +5511999998888, Bearer abc.def, sk_live_zzz123, whk_live_12345678");
    for (const leak of ["529.", "52998224725", "ana@", "99999", "abc.def", "sk_live", "12345678"]) expect(text).not.toContain(leak);
  });
});

test("stripInvisible removes what a person cannot see and keeps accents and line breaks", () => {
  expect(stripInvisible("a\u200b\ufeff\u200f\u2028\u00ad\u202e\u{e0041}\u{e0101}\u0007ção\n")).toBe("ação\n");
});

test.each([["203.0.113.77", "203.0.113.0/24"], ["::ffff:203.0.113.77", "203.0.113.0/24"], ["2001:db8:1:2::9", "2001:db8:1::/48"], ["203.0.113.77:5678", "203.0.113.0/24"], ["fe80::1", "fe80:0:0::/48"], ["[2001:db8::1]:443", "2001:db8:0::/48"], ["::1", "0:0:0::/48"], ["lixo", "unknown"]])("maskIp %s", (ip, masked) => {
  expect(maskIp(ip)).toBe(masked);
});
