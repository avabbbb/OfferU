// Property tests for the irreversible redaction applied to user-visible Agent
// output (notifications, messages, audit previews). Bug history:
// da670fc — a credential shaped like a machine id (run_<hex>, bgt_<hex>) in a
// sensitive field was exempted and leaked. These properties pin the class.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { safeRedact, safeRedactText } from "@offeru/core";

const SENSITIVE_KEYS = [
  "password", "api_key", "apiKey", "API_KEY", "token", "githubToken", "GITHUB_TOKEN",
  "client_secret", "clientSecret", "access_token", "refreshToken", "cookie",
  "authorization", "Authorization", "db_password", "PGPASSWORD", "session_token", "private_key",
];
const MACHINE_PREFIXES = ["run", "bgt", "conv", "entry", "acq", "input", "task", "plan"];
const hex = (min: number, max: number) =>
  fc.array(fc.constantFrom(..."0123456789abcdef".split("")), { minLength: min, maxLength: max }).map((a) => a.join(""));
const machineShaped = fc.tuple(fc.constantFrom(...MACHINE_PREFIXES), hex(6, 32)).map(([p, h]) => `${p}_${h}`);
const opaqueSecret = fc.stringMatching(/^[A-Za-z0-9]{12,40}$/);
const secretValue = fc.oneof(machineShaped, opaqueSecret);

describe("safeRedact invariants", () => {
  it("a value under a sensitive key never survives, even when shaped like a machine id", () => {
    fc.assert(fc.property(fc.constantFrom(...SENSITIVE_KEYS), secretValue, (key, value) => {
      const out = JSON.stringify(safeRedact({ [key]: value, note: "ok" }));
      expect(out).not.toContain(value);
      expect(out).toContain('"note":"ok"');
    }), { numRuns: 300 });
  });

  it("a sensitive key nested anywhere is still redacted", () => {
    fc.assert(fc.property(fc.constantFrom(...SENSITIVE_KEYS), secretValue, fc.integer({ min: 1, max: 4 }), (key, value, depth) => {
      let doc: unknown = { [key]: value };
      for (let i = 0; i < depth; i += 1) doc = i % 2 ? [doc] : { payload: doc };
      expect(JSON.stringify(safeRedact(doc))).not.toContain(value);
    }), { numRuns: 200 });
  });

  it("sk- keys and Bearer tokens never survive in free text", () => {
    const body = fc.stringMatching(/^[A-Za-z0-9]{16,40}$/);
    const filler = fc.stringMatching(/^[a-z ]{0,30}$/);
    fc.assert(fc.property(fc.constantFrom("sk-", "Bearer "), body, filler, filler, (prefix, secret, before, after) => {
      const out = safeRedactText(`${before} ${prefix}${secret} ${after}`);
      expect(out).not.toContain(secret);
    }), { numRuns: 300 });
  });

  it("redaction is idempotent", () => {
    fc.assert(fc.property(fc.constantFrom(...SENSITIVE_KEYS), secretValue, fc.string({ maxLength: 40 }), (key, value, text) => {
      const doc = { [key]: value, text, list: [text, { [key]: value }] };
      const once = safeRedact(doc);
      expect(safeRedact(once)).toEqual(once);
    }), { numRuns: 200 });
  });

  it("a real machine id in a non-sensitive field stays readable", () => {
    fc.assert(fc.property(machineShaped, (id) => {
      expect(safeRedact({ task_id: id, message: `done ${id}` })).toEqual({ task_id: id, message: `done ${id}` });
    }), { numRuns: 200 });
  });
});
