import { describe, expect, it } from "vitest";

import { desensitize, redactPii, safeRedact, safeRedactText } from "@offeru/core";

// Every token body contains a phone-shaped hex run, so "not held" is observable.
const MACHINE_TOKENS = [
  "group-result:abc123:13800138000",
  "acq_13800138000abcdef",
  "acq-13800138000abcdef-shixiseng",
  "batch-13800138000-abcdef",
  "batch-20261203123-abcdef",
  "bg_notify:v1:bgt_13800138000abc",
  "job-acquisition-notify:v1:acq_13800138000abcdef",
  "confirm-13800138000a",
  "bgt_13800138000abc",
  "run_13800138000abcdef",
  "conv_13800138000abc",
  "conv_job_17_13800138000abc",
  "req_13800138000abc",
  "entry_13800138000abcdef12345678",
  "input_13800138000abcdef",
  "evt_13800138000abcdef",
  "task_13800138000abcdef",
  "turn_13800138000abc",
  "plan_13800138000abcdef",
  "group_13800138000abcdef",
];

describe("safeRedactText machine tokens (P2-22)", () => {
  it.each(MACHINE_TOKENS)("keeps %s while redacting real PII", (token) => {
    const out = safeRedactText(`回执 ${token}；电话 13900139000；邮箱 a@b.com`);
    expect(out).toContain(token);
    expect(out).not.toContain("13900139000");
    expect(out).not.toContain("a@b.com");
    expect(out).toContain("[REDACTED_PHONE]");
    expect(out).toContain("[REDACTED_EMAIL]");
  });

  it("keeps machine tokens after hyphen/underscore/markdown delimiters", () => {
    for (const separator of ["-", "_", "*", "**"]) {
      const token = "group-result:abc:13800138000";
      const out = safeRedactText(`回执${separator}${token}${separator}结束`);
      expect(out).toContain(token);
      expect(out).not.toContain("[REDACTED_PHONE]");
    }
  });

  it("redacts formatted domestic and international phone numbers", () => {
    for (const phone of [
      "139-0013-9000",
      "139 0013 9000",
      "138.0013.8000",
      "+86 139-0013-9000",
      "+86 139 0013 9000",
    ]) {
      const out = safeRedactText(`联系电话 ${phone}`);
      expect(out).not.toContain("139");
      expect(out).toContain("[REDACTED_PHONE]");
    }
  });
});

describe("safeRedactText secrets and headers", () => {
  it("redacts cookie, set-cookie, authorization and inline assignments", () => {
    const text = [
      "Cookie: SID=SEEKRIT123; Path=/",
      "Set-Cookie: session=SEEKRIT456; HttpOnly",
      "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      "Authorization: Bearer sk-12345678",
      "api_key=sk-12345678",
      "secret=SEEKRIT789",
      "password: hunter2hunter2",
    ].join("\n");
    const out = safeRedactText(text);
    for (const secret of [
      "SEEKRIT123",
      "SEEKRIT456",
      "dXNlcjpwYXNzd29yZA==",
      "sk-12345678",
      "SEEKRIT789",
      "hunter2hunter2",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("Cookie:");
    expect(out).toContain("Set-Cookie:");
    expect(out).toContain("Authorization:");
  });

  it("redacts Bearer/Basic schemes inside assignments", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature";
    for (const text of [
      `token=Bearer ${jwt}`,
      `Authorization=Bearer ${jwt}`,
      `authorization_header: Bearer ${jwt}`,
      `access_token=Bearer ${jwt}`,
    ]) {
      const out = safeRedactText(text);
      expect(out).not.toContain(jwt);
      expect(out).not.toContain("Bearer");
    }
    const basic = "dXNlcjpwYXNzd29yZA==";
    for (const text of [`token=Basic ${basic}`, `Authorization=Basic ${basic}`, `auth=Basic ${basic}`]) {
      const out = safeRedactText(text);
      expect(out).not.toContain(basic);
    }
  });

  it("redacts whole decorated cookie/authorization lines", () => {
    const cases = [
      "HTTP_COOKIE: foo=bar; laravel_session=SECRET123456",
      "cookie_header: foo=bar; laravel_session=SECRET123456",
      "cookies: foo=bar; laravel_session=SECRET123456",
      "set_cookie: foo=bar; laravel_session=SECRET123456",
      'authorization_header: Digest username="u", response="SECRET123456"',
      'Authorization: Digest username="u", response="SECRET123456"',
    ];
    for (const text of cases) {
      const out = safeRedactText(text);
      expect(out).not.toContain("SECRET123456");
      expect(out).toContain("[REDACTED]");
    }
  });

  it("redacts credentials after a non-sensitive label", () => {
    const cases = [
      "error: Cookie: SID=SECRET123",
      "upstream response: Authorization: Negotiate YIIFakeToken123456",
      "error: password=hunter2",
      "error: token=ghp_SECRET123456",
      "error: secret=SUPERSECRET",
      "error: cookie=SID=SUPERSECRET",
    ];
    for (const text of cases) {
      const out = safeRedactText(text);
      expect(out).not.toMatch(/SECRET123|hunter2|ghp_|SUPERSECRET|YIIFakeToken/);
    }
    expect(safeRedactText('{"message":"upstream response: Cookie: SID=SECRET123"}'))
      .not.toContain("SECRET123");
    expect(safeRedact({ error: "error: password=hunter2" }))
      .toEqual({ error: "error: password=[REDACTED]" });
  });

  it("redacts nested assignments with whitespace", () => {
    for (const text of [
      "error: password = SUPERSECRET123",
      "error: password= SUPERSECRET123",
      "error: password: SUPERSECRET123",
      "error: token = ghp_SUPERSECRET123",
      "error: secret: SUPERSECRET123",
      "error: client_secret: SUPERSECRET123",
      "error: jwt: SUPERSECRET123",
    ]) {
      const out = safeRedactText(text);
      expect(out).not.toMatch(/SUPERSECRET123|ghp_/);
    }
    expect(safeRedact({ error: "error: password: SUPERSECRET123" }))
      .toEqual({ error: "error: password: [REDACTED]" });
    expect(safeRedactText('{"message":"error: password: SUPERSECRET123"}'))
      .not.toContain("SUPERSECRET123");
  });

  it("redacts base64 API keys in free text", () => {
    const key = "AbCdEfGh/IjKlMnOp+Qr==";
    for (const text of [
      `api_key=${key}`,
      `api_key="${key}"`,
      `{"error":"api_key=${key}"}`,
    ]) {
      const out = safeRedactText(text);
      expect(out).not.toContain("IjKlMnOp+Qr==");
      expect(out).not.toContain(key);
    }
  });

  it("redacts Digest values after non-header aliases", () => {
    for (const text of [
      'auth_header=Digest username="u", response="SECRET123"',
      'token=Digest username="u", response="SECRET123"',
      'x-auth-header=Digest username="u", response="SECRET123"',
    ]) {
      expect(safeRedactText(text)).not.toContain("SECRET123");
    }
  });

  it("redacts compact/indexed credential keys", () => {
    const cases = [
      ["password1=hunter2", "hunter2"],
      ["new_password1=hunter2", "hunter2"],
      ["token2=SUPERSECRET", "SUPERSECRET"],
      ["secretkey=SUPERSECRET", "SUPERSECRET"],
      ["clientsecret=SUPERSECRET", "SUPERSECRET"],
      ["privatekey=SUPERSECRET", "SUPERSECRET"],
      ["password[0]=hunter2", "hunter2"],
      ["user[password]=hunter2", "hunter2"],
      ["[password]=hunter2", "hunter2"],
      ["PGPASSWORD=hunter2", "hunter2"],
      ["newpassword=hunter2", "hunter2"],
      ["appsecret=SUPERSECRET", "SUPERSECRET"],
      ["apitoken=SUPERSECRET", "SUPERSECRET"],
      ["passwordv2=SUPERSECRET", "SUPERSECRET"],
      ["secretkeyv2=SUPERSECRET", "SUPERSECRET"],
      ["passwordhash=SUPERSECRET", "SUPERSECRET"],
      ["AccessKeyId=SUPERSECRET", "SUPERSECRET"],
      ["password[0].value=hunter2", "hunter2"],
      ["user[password].value=hunter2", "hunter2"],
    ];
    for (const [text, secret] of cases) {
      expect(safeRedactText(text)).not.toContain(secret);
    }
    expect(safeRedact({ new_password1: "hunter2" })).toEqual({ new_password1: "[REDACTED]" });
    expect(safeRedact({ clientsecret: "SUPERSECRET" })).toEqual({ clientsecret: "[REDACTED]" });
    expect(safeRedact({ newpassword: "hunter2", appsecret: "SUPERSECRET", PGPASSWORD: "pgsecret" }))
      .toEqual({ newpassword: "[REDACTED]", appsecret: "[REDACTED]", PGPASSWORD: "[REDACTED]" });
    expect(safeRedactText('{"password1":"hunter2"}')).not.toContain("hunter2");
    expect(safeRedactText('{"PGPASSWORD":"hunter2"}')).not.toContain("hunter2");
    expect(safeRedactText('{"passwordv2":"SUPERSECRET"}')).not.toContain("SUPERSECRET");
  });

  it("does not let a machine-token prefix split a credential label", () => {
    for (const text of [
      "batch-20261203-api-key=AIzaSyD-EXAMPLE1234567890",
      "acq-1234567890-api_key=AIzaSyD-EXAMPLE1234567890",
      "batch-20261203-secret-key=SUPERSECRET",
      "batch-20261203-client-secret=SUPERSECRET",
    ]) {
      expect(safeRedactText(text)).not.toMatch(/AIzaSyD|SUPERSECRET/);
    }
  });

  it("redacts quoted nested credential keys", () => {
    expect(safeRedactText('error: "password": "hunter2"')).not.toContain("hunter2");
    expect(safeRedactText('error: "token":"abcdefghij"')).not.toContain("abcdefghij");
  });

  it("accepts Chinese typography and ideographic spaces", () => {
    expect(safeRedactText("“password”: “hunter2”")).not.toContain("hunter2");
    expect(safeRedactText('「password」: "hunter2"')).not.toContain("hunter2");
    expect(safeRedactText("『password』：hunter2")).not.toContain("hunter2");
    expect(safeRedactText("Secret\u3000Access\u3000Key：SUPERSECRET")).not.toContain("SUPERSECRET");
    expect(safeRedactText("API\u3000key：SUPERSECRET")).not.toContain("SUPERSECRET");
  });

  it("accepts full-width separators", () => {
    expect(safeRedactText("password：hunter2")).not.toContain("hunter2");
    expect(safeRedactText("api_key：SUPERSECRET")).not.toContain("SUPERSECRET");
    expect(safeRedactText("Secret Access Key：SUPERSECRET")).not.toContain("SUPERSECRET");
    expect(safeRedactText("Cookie：SID=SUPERSECRET")).not.toContain("SUPERSECRET");
  });

  it("redacts multi-word credential labels in free text", () => {
    const cases = [
      ["API key: AIzaSyD-EXAMPLE1234567890", "AIzaSyD-EXAMPLE1234567890"],
      ["Secret Access Key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
      ["Session ID: SECRETSESSION", "SECRETSESSION"],
      ["Code Verifier: SECRETVERIFIER", "SECRETVERIFIER"],
      ["Authorization Header: Negotiate SECRETNEG", "SECRETNEG"],
      ["**password**: hunter2", "hunter2"],
    ];
    for (const [text, secret] of cases) {
      expect(safeRedactText(text)).not.toContain(secret);
    }
  });

  it("redacts all pairs in flat rawHeaders arrays", () => {
    expect(safeRedact(["Cookie", "SID=abc", "Referer", "https://example.com/cb?token=SUPERSECRET123"]))
      .toEqual(["Cookie", "[REDACTED]", "Referer", "https://example.com/cb?token=[REDACTED]"]);
    expect(safeRedact(["Set-Cookie", "SID=abc", "X-Contact", "13900139000"]))
      .toEqual(["Set-Cookie", "[REDACTED]", "X-Contact", "[REDACTED_PHONE]"]);
    expect(safeRedact(["X-Note", "password=hunter2", "Cookie", "SID=x"]))
      .toEqual(["X-Note", "password=[REDACTED]", "Cookie", "[REDACTED]"]);
  });

  it("redacts multi-pair inline cookie/authorization values", () => {
    for (const text of [
      "cookie=theme=dark; SID=SECRET123456",
      "set-cookie=theme=dark; SID=SECRET123456",
      'authorization=Digest username="u", response="SECRET123456"',
    ]) {
      expect(safeRedactText(text)).not.toContain("SECRET123456");
    }
  });

  it("redacts decorated header labels and keeps exact output clean", () => {
    expect(safeRedactText("**Cookie**: SID=SECRET123")).toBe("**Cookie**: [REDACTED]");
    expect(safeRedactText("**Authorization**: Negotiate SECRET123456")).toBe("**Authorization**: [REDACTED]");
    expect(safeRedactText("Cookie: SID=SECRET123")).toBe("Cookie: [REDACTED]");
    expect(safeRedactText("Authorization: Negotiate SECRET123")).toBe("Authorization: [REDACTED]");
  });

  it("preserves machine ids inside redacted header lines", () => {
    const cookie = safeRedactText("Cookie: receipt=group-result:abc:13800138000; SID=SECRET123");
    expect(cookie).toContain("group-result:abc:13800138000");
    expect(cookie).not.toContain("SECRET123");

    const auth = safeRedactText("Authorization: group-result:abc:def Basic dXNlcjpwYXNz");
    expect(auth).toContain("group-result:abc:def");
    expect(auth).not.toContain("dXNlcjpwYXNz");
  });

  it("does not let a token-shaped prefix hide a real secret", () => {
    for (const prefix of ["acq_", "run_", "bgt_", "conv_", "req_", "entry_", "bg_"]) {
      const out = safeRedactText(`${prefix}sk-12345678`);
      expect(out).not.toContain("sk-12345678");
    }
    expect(safeRedactText("group-result:abc:def-Bearer abcdefghij")).not.toContain("Bearer abcdefghij");
    expect(safeRedactText("group-result:abc:def-a@b.com")).not.toContain("a@b.com");
    expect(safeRedactText("group-result:abc:def-13900139000")).not.toContain("13900139000");
    expect(safeRedactText("batch-20261203-sk-12345678")).not.toContain("sk-12345678");
    expect(safeRedactText("acq-1234567890abcdef-sk-12345678")).not.toContain("sk-12345678");
    expect(safeRedact({ api_key: "acq_sk-12345678" })).toEqual({ api_key: "[REDACTED]" });
  });

  it("redacts namespaced/decorated credential keys", () => {
    const text = [
      "batch-20261203-abcdef_token=SUPERSECRET123",
      "job-acquisition-notify:v1:acq_12345678901234567890123456789012_token=SUPERSECRET456",
      "db_password=SUPERSECRET789",
      "githubToken=SUPERSECRET000",
      "clientSecret=SUPERSECRET111",
    ].join("\n");
    const out = safeRedactText(text);
    for (const secret of ["SUPERSECRET123", "SUPERSECRET456", "SUPERSECRET789", "SUPERSECRET000", "SUPERSECRET111"]) {
      expect(out).not.toContain(secret);
    }

    const obj = safeRedact({
      GITHUB_TOKEN: "ghp_SUPERSECRET123",
      dbPassword: "SUPERSECRET456",
      cookie_header: "SID=SEEKRIT789",
      clientSecret: "SUPERSECRET000",
    });
    expect(obj).toEqual({
      GITHUB_TOKEN: "[REDACTED]",
      dbPassword: "[REDACTED]",
      cookie_header: "[REDACTED]",
      clientSecret: "[REDACTED]",
    });

    for (const key of ["tokenizer", "public_key", "secretary"]) {
      expect(safeRedactText(`${key}=ordinary`)).toBe(`${key}=ordinary`);
    }
  });

  it("redacts mixed inline values instead of skipping the whole value", () => {
    for (const [key, secret] of [
      ["password", "hunter2"],
      ["secret", "x|"],
      ["token", "hunter2"],
    ] as const) {
      const out = safeRedactText(`${key}="${secret} acq_abcdef123456"`);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
    }
    const kept = safeRedactText('token="bgt_abcdef123456"');
    expect(kept).toContain("bgt_abcdef123456");
  });

  it("redacts common credential key variants", () => {
    const input = {
      client_secret: "SUPERSECRET123",
      auth_token: "SUPERSECRET456",
      session_token: "SUPERSECRET789",
      secret_key: "SUPERSECRET000",
      AWS_SECRET_ACCESS_KEY: "SUPERSECRETAWS",
      cookies: "SID=SUPERSECRETCOOKIE",
      setcookie: "SID=SUPERSECRETSET",
      "x-api-key": "SUPERSECRETX",
    };
    const out = safeRedact(input);
    for (const key of Object.keys(input) as Array<keyof typeof input>) {
      expect(out[key]).toBe("[REDACTED]");
    }
    expect(safeRedactText("client_secret=SUPERSECRET123")).not.toContain("SUPERSECRET123");
    expect(safeRedact([{ name: "Cookie", value: "SID=SUPERSECRETHEADER" }]))
      .toEqual([{ name: "Cookie", value: "[REDACTED]" }]);
    expect(safeRedact([{ header_name: "Cookie", header_value: "SID=SUPERSECRETALIAS" }]))
      .toEqual([{ header_name: "Cookie", header_value: "[REDACTED]" }]);
    expect(safeRedact([{ headername: "Set-Cookie", headervalue: "SID=SUPERSECRETALIAS2" }]))
      .toEqual([{ headername: "Set-Cookie", headervalue: "[REDACTED]" }]);
    expect(safeRedact([{ name: "Accept", key: "Cookie", value: "SID=SUPERSECRETSHADOW" }]))
      .toEqual([{ name: "Accept", key: "Cookie", value: "[REDACTED]" }]);
    expect(safeRedact({ Name: "Cookie", Value: "SID=SUPERSECRETCAP" }))
      .toEqual({ Name: "Cookie", Value: "[REDACTED]" });
    expect(safeRedact({ Key: "Cookie", value: "SID=SUPERSECRETKEY" }))
      .toEqual({ Key: "Cookie", value: "[REDACTED]" });
    expect(safeRedact({ name: "X-Auth-Token", value: "SUPERSECRETX" }))
      .toEqual({ name: "X-Auth-Token", value: "[REDACTED]" });
    expect(safeRedact({ name: "Cookie", raw: "SID=SUPERSECRETRAW" }))
      .toEqual({ name: "Cookie", raw: "[REDACTED]" });
    expect(safeRedact({ name: "Cookie", value: "group-result:abc:13800138000" }))
      .toEqual({ name: "Cookie", value: "group-result:abc:13800138000" });
    expect(safeRedact({ header: "Cookie", content: "SID=SUPERSECRETCONTENT" }))
      .toEqual({ header: "Cookie", content: "[REDACTED]" });
    expect(safeRedact({ headers: [["Cookie", "SID=SUPERSECRETTUPLE"]] }))
      .toEqual({ headers: [["Cookie", "[REDACTED]"]] });
    expect(safeRedact([["Cookie", "group-result:abc:13800138000"]]))
      .toEqual([["Cookie", "group-result:abc:13800138000"]]);
  });

  it("redacts plural/alias credentials and URL passwords", () => {
    for (const key of ["tokens", "apiKeys", "api_keys", "privateKey", "credentials", "pass", "pwd", "sessionid", "access_key", "accessKey", "AccessKeyId"]) {
      expect(safeRedact({ [key]: "SUPERSECRET123" })).toEqual({ [key]: "[REDACTED]" });
    }
    expect(safeRedactText("bearer=SUPERSECRET123")).not.toContain("SUPERSECRET123");
    expect(safeRedactText("auth=SUPERSECRET123")).not.toContain("SUPERSECRET123");
    expect(safeRedactText("mongodb://user:hunter2@localhost:27017/db"))
      .toBe("mongodb://user:[REDACTED]@localhost:27017/db");
    expect(safeRedactText("redis://:hunter2@localhost:6379/0"))
      .toBe("redis://:[REDACTED]@localhost:6379/0");
    expect(safeRedactText("auth_method=oauth")).toBe("auth_method=oauth");
    expect(safeRedact({ cookie_policy: "allow" })).toEqual({ cookie_policy: "allow" });
    expect(safeRedact({ passphrase: "SUPERSECRETPASS" })).toEqual({ passphrase: "[REDACTED]" });
    expect(safeRedact({ jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.signature" }))
      .toEqual({ jwt: "[REDACTED]" });

    for (const key of ["session_id", "sessionId", "sid", "phpsessid", "jsessionid", "csrf", "xsrf", "code_verifier"]) {
      expect(safeRedact({ [key]: "SUPERSECRETSESSION" })).toEqual({ [key]: "[REDACTED]" });
    }
    expect(safeRedactText("session_id=SUPERSECRETSESSION")).not.toContain("SUPERSECRETSESSION");
    expect(safeRedactText("X-Session-Id: SUPERSECRETSESSION")).not.toContain("SUPERSECRETSESSION");
    expect(safeRedact({ headers: { "X-Session-Id": "SUPERSECRETSESSION" } }))
      .toEqual({ headers: { "X-Session-Id": "[REDACTED]" } });
    expect(safeRedact([["X-Session-Id", "SUPERSECRETSESSION"]]))
      .toEqual([["X-Session-Id", "[REDACTED]"]]);

    expect(safeRedact(["Cookie", "SID=SUPERSECRETRAW", "Accept", "*/*"]))
      .toEqual(["Cookie", "[REDACTED]", "Accept", "*/*"]);
    expect(safeRedact(["Content-Type", "text/html", "Cookie", "SID=SUPERSECRETRAW2"]))
      .toEqual(["Content-Type", "text/html", "Cookie", "[REDACTED]"]);
    expect(safeRedact({ header: "Cookie", text: "SID=SUPERSECRETTEXT" }))
      .toEqual({ header: "Cookie", text: "[REDACTED]" });
    expect(safeRedact({ header: "Cookie", payload: "SID=SUPERSECRETPAYLOAD" }))
      .toEqual({ header: "Cookie", payload: "[REDACTED]" });
  });
});

describe("safeRedact objects", () => {
  it("redacts nested values without mutating the input", () => {
    const input = {
      note: "回执 group-result:abc123:13800138000；电话 13900139000；邮箱 a@b.com",
      cookie: "SID=SEEKRIT123",
      "set-cookie": "session=SEEKRIT456",
      nested: { api_key: "sk-12345678", email: "a@b.com" },
      items: ["token=SEEKRIT789", { password: "hunter2hunter2" }],
      token: "bgt_abcdef123456",
    };
    const out = safeRedact(input);
    expect(out.note).toContain("group-result:abc123:13800138000");
    expect(out.note).toContain("[REDACTED_PHONE]");
    expect(out.note).toContain("[REDACTED_EMAIL]");
    expect(out.cookie).toBe("[REDACTED]");
    expect(out["set-cookie"]).toBe("[REDACTED]");
    expect(out.nested.api_key).toBe("[REDACTED]");
    expect(out.nested.email).toContain("[REDACTED_EMAIL]");
    expect(out.items[0]).toContain("[REDACTED]");
    expect((out.items[1] as { password: string }).password).toBe("[REDACTED]");
    expect(out.token).toBe("bgt_abcdef123456");
    expect(input.cookie).toBe("SID=SEEKRIT123");
    expect(input.note).toContain("group-result:abc123:13800138000");
  });

  it("handles arrays, numeric phones, cycles and __proto__ safely", () => {
    const input = ["group-result:abc:13900139000", "13900139000"];
    const out = safeRedact(input);
    expect(out[0]).toContain("group-result:abc:13900139000");
    expect(out[1]).toBe("[REDACTED_PHONE]");

    for (const key of ["phone", "phone_number", "mobile_number", "contact_phone", "phoneNumber", "手机号"]) {
      expect(safeRedact({ [key]: 13900139000 })).toEqual({ [key]: "[REDACTED_PHONE]" });
    }
    expect(safeRedact({ phone: [13900139000] })).toEqual({ phone: ["[REDACTED_PHONE]"] });
    expect(safeRedact({ phones: [13900139000] })).toEqual({ phones: ["[REDACTED_PHONE]"] });
    expect(safeRedact({ phoneNumbers: [13900139000] })).toEqual({ phoneNumbers: ["[REDACTED_PHONE]"] });
    expect(safeRedact({ phone_numbers: [13900139000] })).toEqual({ phone_numbers: ["[REDACTED_PHONE]"] });
    expect(safeRedact({ phone: { number: 13900139000 } }))
      .toEqual({ phone: { number: "[REDACTED_PHONE]" } });
    expect(safeRedact({ phone: { count: 3, id: 123456 } }))
      .toEqual({ phone: { count: 3, id: 123456 } });
    expect(safeRedact({ phones: [{ number: 13900139000, id: 123456 }] }))
      .toEqual({ phones: [{ number: "[REDACTED_PHONE]", id: 123456 }] });
    expect(safeRedact({ phone_count: 3 })).toEqual({ phone_count: 3 });
    expect(safeRedactText("token_count=42")).toBe("token_count=42");
    expect(safeRedactText("authorization_status=approved")).toBe("authorization_status=approved");
    expect(safeRedactText("tokenizer=ordinary")).toBe("tokenizer=ordinary");

    const cyclic: Record<string, unknown> = { phone: "13900139000" };
    cyclic.self = cyclic;
    const cyclicOut = safeRedact(cyclic);
    expect(cyclicOut.phone).toBe("[REDACTED_PHONE]");
    expect(cyclicOut.self).toBe("[Circular]");

    const arrayCycle: unknown[] = [];
    arrayCycle.push(arrayCycle);
    expect(safeRedact(arrayCycle)).toEqual(["[Circular]"]);

    const protoInput = JSON.parse('{"__proto__":{"phone":"13900139000"}}') as Record<string, unknown>;
    const protoOut = safeRedact(protoInput);
    expect(Object.prototype.hasOwnProperty.call(protoOut, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(protoOut)).toBe(Object.prototype);
    expect((protoOut.__proto__ as { phone: string }).phone).toBe("[REDACTED_PHONE]");
  });

  it("preserves clean references and valid JSON strings", () => {
    const clean = { note: "普通文本", nested: { value: 1 } };
    expect(safeRedact(clean)).toBe(clean);
    expect(safeRedactText("普通文本")).toBe("普通文本");

    const json = safeRedactText('{"token":"hunter2"}');
    expect(() => JSON.parse(json)).not.toThrow();
    expect((JSON.parse(json) as { token: string }).token).toBe("[REDACTED]");

    const jsonToken = safeRedactText('{"token":"bgt_abcdef123456"}');
    expect(() => JSON.parse(jsonToken)).not.toThrow();
    expect((JSON.parse(jsonToken) as { token: string }).token).toBe("bgt_abcdef123456");

    const escaped = safeRedactText('{"password":"hu\\"nter2"}');
    expect(() => JSON.parse(escaped)).not.toThrow();
    expect((JSON.parse(escaped) as { password: string }).password).toBe("[REDACTED]");

    const numeric = safeRedactText('{"token":123456}');
    expect(() => JSON.parse(numeric)).not.toThrow();
    expect((JSON.parse(numeric) as { token: string }).token).toBe("[REDACTED]");

    for (const pretty of [
      '{\n  "token": 123456\n}',
      '{"password":{"x":1}}',
      '{"token":[123456]}',
    ]) {
      const out = safeRedactText(pretty);
      expect(() => JSON.parse(out)).not.toThrow();
      expect(out).not.toContain("123456");
    }

    const big = '{"job_id":7031283748291039234}';
    expect(safeRedactText(big)).toBe(big);
    const cleanPretty = '{\n  "job_id": 1\n}';
    expect(safeRedactText(cleanPretty)).toBe(cleanPretty);
    const cleanTuple = '{\n  "h": ["Cookie", "bgt_abcdef123456"]\n}';
    expect(safeRedactText(cleanTuple)).toBe(cleanTuple);

    const phoneKey = safeRedactText('{"13800138000":{"name":"x"}}');
    expect(phoneKey).not.toContain("13800138000");
    expect(phoneKey).toContain("[REDACTED_PHONE]");
    const emailKey = safeRedactText('{"a@b.com":"x"}');
    expect(emailKey).not.toContain("a@b.com");
    expect(emailKey).toContain("[REDACTED_EMAIL]");
    const secretKey = safeRedactText('{"sk-12345678":true}');
    expect(secretKey).not.toContain("sk-12345678");
    expect(secretKey).toContain("[REDACTED]");
  });

  it("does not corrupt ordinary prose", () => {
    expect(safeRedactText("Basic authentication is required")).toBe("Basic authentication is required");
    expect(safeRedactText("Basic Authentication is required")).toBe("Basic Authentication is required");
    expect(safeRedactText("Basic authentication/authorization")).toBe("Basic authentication/authorization");
    expect(safeRedactText("Basic setup/configuration")).toBe("Basic setup/configuration");
    expect(safeRedactText("Basic YWJjZGVmZ2hpams")).toBe("Basic YWJjZGVmZ2hpams");
    expect(safeRedactText("Basic dTpw")).toBe("Basic [REDACTED]");
    expect(safeRedactText("Basic dXNlcjpwYXNzd29yZA")).toBe("Basic [REDACTED]");
    expect(safeRedactText("Basic dXNlcjpwYXNzd29yZA==")).toBe("Basic [REDACTED]");
    expect(safeRedactText("task-management")).toBe("task-management");
    expect(safeRedactText("139\n00139000")).toBe("139\n00139000");
    expect(safeRedactText("电话 +86\n202601")).toBe("电话 +86\n202601");
    expect(desensitize("+1\n2025550123").text).toContain("PII_PHONE");
    expect(redactPii("+1\n2025550123")).toBe("+1\n2025550123");

    for (const email of [
      "用户@example.com",
      "test@例子.公司",
      "test＠example.com",
      "メール@example.com",
      "почта@example.com",
      "мейл@пример.рф",
      "메일@example.com",
      "josé@example.com",
      "test@bücher.de",
      "ｔｅｓｔ＠ｅｘａｍｐｌｅ．ｃｏｍ",
    ]) {
      expect(safeRedactText(email)).toContain("[REDACTED_EMAIL]");
    }
    expect(safeRedactText("a: ".repeat(9) + "password=hunter2")).not.toContain("hunter2");
  });

  it("handles long token runs without quadratic blowup", () => {
    const started = Date.now();
    expect(safeRedactText("a".repeat(20000))).toBe("a".repeat(20000));
    expect(safeRedactText("*".repeat(20000))).toBe("*".repeat(20000));
    expect(safeRedactText("a".repeat(80000))).toBe("a".repeat(80000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
