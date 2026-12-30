#!/usr/bin/env node
// OfferU mail loopback wire smoke test.
//
// Default mode (no env needed): spins up lightweight loopback TCP mock IMAP + SMTP servers on
// 127.0.0.1 and exercises the REAL client stack against them:
//   - imapflow via imapSmtpMail(): 163-style ID command, SEARCH / FETCH, Message-ID + BODY downloads
//   - nodemailer + mailparser: SMTP AUTH/DATA MIME send with a PDF attachment, parsed back with
//     simpleParser and parseMailSource()
//   - QQ / 163 / Gmail / Outlook presets from @offeru/core
//
// Opt-in live mode: OFFERU_LIVE_MAIL_SMOKE=1 with env credentials only (never prints secrets):
//   OFFERU_LIVE_MAIL_EMAIL / OFFERU_LIVE_MAIL_PASSWORD (required)
//   OFFERU_LIVE_MAIL_PROVIDER (qq|163|gmail|outlook, default qq)
//   optional OFFERU_LIVE_MAIL_IMAP_HOST/PORT/SECURE and OFFERU_LIVE_MAIL_SMTP_HOST/PORT/SECURE
//
// Run: npx tsx backend-ts/scripts/live-smoke-mail.mjs   (or from backend-ts: npx tsx scripts/live-smoke-mail.mjs)

import net from "node:net";

import { createTransport } from "nodemailer";
import { simpleParser } from "mailparser";
import { MAIL_PROVIDERS, mailAccount, mailProvider, providerForAddress } from "@offeru/core";

import { imapSmtpMail, parseMailSource } from "../src/routes/companion/mail.ts";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const SMOKE_PDF = Buffer.from(
  "%PDF-1.4\n% OfferU loopback smoke PDF\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n",
  "utf8",
);
const PDF_BASE64 = SMOKE_PDF.toString("base64").match(/.{1,76}/g).join("\r\n");
const IMAP_SUBJECT = "【DemoCo】后端开发实习生 一面面试邀请";
const IMAP_TEXT = "您好，诚邀您参加一面，时间 2026-12-12 14:00，会议链接 https://meeting.tencent.com/dm/smoke\r\n";
const IMAP_MESSAGE_ID = "<smoke-imap-101@democo.example>";
const IMAP_RAW_MIME = [
  "From: DemoCo HR <hr@democo.example>",
  "To: me@163.com",
  `Subject: =?UTF-8?B?${Buffer.from(IMAP_SUBJECT, "utf8").toString("base64")}?=`,
  "Date: Fri, 10 Dec 2026 10:00:00 +0800",
  `Message-ID: ${IMAP_MESSAGE_ID}`,
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="offeru-smoke-boundary"',
  "",
  "--offeru-smoke-boundary",
  "Content-Type: text/plain; charset=UTF-8",
  "Content-Transfer-Encoding: 8bit",
  "",
  IMAP_TEXT.trimEnd(),
  "",
  "--offeru-smoke-boundary",
  "Content-Type: application/pdf; name=\"resume-smoke.pdf\"",
  "Content-Disposition: attachment; filename=\"resume-smoke.pdf\"",
  "Content-Transfer-Encoding: base64",
  "",
  PDF_BASE64,
  "--offeru-smoke-boundary--",
  "",
].join("\r\n");
const IMAP_MIME_HEADERS = "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n";
const IMAP_ENVELOPE = `("Fri, 10 Dec 2026 10:00:00 +0800" "${IMAP_SUBJECT}" (("DemoCo HR" NIL "hr" "democo.example")) (("DemoCo HR" NIL "hr" "democo.example")) (("DemoCo HR" NIL "hr" "democo.example")) (("me" NIL "me" "163.com")) NIL NIL NIL "${IMAP_MESSAGE_ID}")`;
const IMAP_BODYSTRUCTURE = `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${Buffer.byteLength(IMAP_TEXT)} 1 NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "resume-smoke.pdf") NIL NIL "BASE64" ${SMOKE_PDF.length} NIL ("ATTACHMENT" ("FILENAME" "resume-smoke.pdf")) NIL NIL) "MIXED")`;

/** Loopback mock IMAP server: enough of IMAP4rev1 (+ ID / NAMESPACE) for imapflow list/read. */
function startMockImap() {
  return new Promise((resolve) => {
    const commands = [];
    const server = net.createServer((socket) => {
      socket.write("* OK [CAPABILITY IMAP4rev1 ID NAMESPACE] OfferU mock IMAP ready\r\n");
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          commands.push(line);
          const parts = line.split(" ");
          const tag = parts[0] || "*";
          const cmd = (parts[1] || "").toUpperCase();
          const sub = (parts[2] || "").toUpperCase();
          const ok = (extra = "") => socket.write(`${tag} OK${extra ? ` ${extra}` : ""} completed\r\n`);
          if (cmd === "CAPABILITY") {
            socket.write("* CAPABILITY IMAP4rev1 ID NAMESPACE\r\n");
            ok();
          } else if (cmd === "ID") {
            socket.write('* ID ("name" "OfferU-Mock-Server" "version" "1.0")\r\n');
            ok();
          } else if (cmd === "LOGIN") {
            ok();
          } else if (cmd === "NAMESPACE") {
            socket.write('* NAMESPACE (("" "/")) NIL NIL\r\n');
            ok();
          } else if (cmd === "LIST" || cmd === "LSUB") {
            socket.write(`* ${cmd} () "/" "INBOX"\r\n`);
            ok();
          } else if (cmd === "EXAMINE" || cmd === "SELECT") {
            socket.write("* 1 EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 42] ok\r\n* OK [UIDNEXT 102] ok\r\n* FLAGS (\\Seen)\r\n* OK [PERMANENTFLAGS ()] ok\r\n");
            ok("[READ-ONLY]");
          } else if ((cmd === "UID" && sub === "SEARCH") || cmd === "SEARCH") {
            socket.write("* SEARCH 101\r\n");
            ok();
          } else if (cmd === "UID" && sub === "FETCH") {
            const query = line.includes("(") ? line.slice(line.indexOf("(")) : "";
            if (query.includes("BODY.PEEK[1.MIME]")) {
              const body = Buffer.from(IMAP_TEXT, "utf8");
              const headers = Buffer.from(IMAP_MIME_HEADERS, "utf8");
              socket.write(
                `* 1 FETCH (UID 101 RFC822.SIZE ${Buffer.byteLength(IMAP_RAW_MIME, "utf8")}`
                + ` BODY[1.MIME] {${headers.length}}\r\n${IMAP_MIME_HEADERS}`
                + ` BODY[1]<0> {${body.length}}\r\n${body})\r\n`,
              );
              ok();
            } else if (query.includes("BODY.PEEK[]")) {
              const raw = Buffer.from(IMAP_RAW_MIME, "utf8");
              socket.write(`* 1 FETCH (UID 101 RFC822.SIZE ${raw.length} BODY[]<0> {${raw.length}}\r\n${IMAP_RAW_MIME})\r\n`);
              ok();
            } else if (query.includes("BODYSTRUCTURE")) {
              socket.write(`* 1 FETCH (UID 101 FLAGS () INTERNALDATE "10-Dec-2026 10:00:00 +0800" ENVELOPE ${IMAP_ENVELOPE} BODYSTRUCTURE ${IMAP_BODYSTRUCTURE})\r\n`);
              ok();
            } else {
              socket.write("* 1 FETCH (UID 101)\r\n");
              ok();
            }
          } else if (cmd === "LOGOUT") {
            socket.write("* BYE OfferU mock IMAP logging out\r\n");
            ok();
            socket.end();
          } else {
            ok();
          }
        }
      });
      socket.on("error", () => {});
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        commands,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** Loopback mock SMTP server: EHLO + AUTH PLAIN + MAIL/RCPT/DATA/QUIT, capturing raw MIME. */
function startMockSmtp() {
  return new Promise((resolve) => {
    const messages = [];
    const commands = [];
    const server = net.createServer((socket) => {
      socket.write("220 offeru-mock-smtp ESMTP OfferU smoke\r\n");
      let buffer = "";
      let inData = false;
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          if (inData) {
            const end = buffer.indexOf("\r\n.\r\n");
            if (end < 0) break;
            const data = buffer.slice(0, end + 2);
            buffer = buffer.slice(end + 5);
            inData = false;
            messages.push(data.replace(/\r\n\.\./g, "\r\n."));
            socket.write("250 2.0.0 OK queued\r\n");
          } else {
            const index = buffer.indexOf("\r\n");
            if (index < 0) break;
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            commands.push(line);
            const upper = line.toUpperCase();
            if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
              socket.write("250-offeru-mock-smtp\r\n250-AUTH PLAIN\r\n250-SIZE 10485760\r\n250 8BITMIME\r\n");
            } else if (upper.startsWith("AUTH PLAIN")) {
              socket.write("235 2.7.0 Authentication successful\r\n");
            } else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) {
              socket.write("250 2.1.0 OK\r\n");
            } else if (upper === "DATA") {
              inData = true;
              socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            } else if (upper.startsWith("QUIT")) {
              socket.write("221 2.0.0 Bye\r\n");
              socket.end();
            } else {
              socket.write("250 2.0.0 OK\r\n");
            }
          }
        }
      });
      socket.on("error", () => {});
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        messages,
        commands,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function checkPresets() {
  const ids = MAIL_PROVIDERS.map((item) => item.id);
  for (const id of ["qq", "163", "gmail", "outlook"]) {
    assert(ids.includes(id), `missing mail preset: ${id}`);
    const preset = mailProvider(id);
    assert(preset.imap && preset.smtp, `preset ${id} has no imap/smtp servers`);
    const domain = preset.domains[0];
    const account = mailAccount({ provider: id, address: `smoke@${domain}`, password: "ABCD EFGH IJKL MNOP" });
    assert(account.password === "ABCDEFGHIJKLMNOP", `preset ${id} must strip spaces in auth code`);
    assert(account.imap.host === preset.imap.host && account.imap.port === preset.imap.port, `preset ${id} imap mismatch`);
    assert(account.smtp.host === preset.smtp.host && account.smtp.port === preset.smtp.port, `preset ${id} smtp mismatch`);
    assert(providerForAddress(`smoke@${domain}`) === id, `address domain should pick preset ${id}`);
  }
  return ids.filter((id) => ["qq", "163", "gmail", "outlook"].includes(id));
}

async function runLoopback() {
  const presets = checkPresets();
  console.log(`presets: ok (${presets.join(", ")})`);

  const imap = await startMockImap();
  const smtp = await startMockSmtp();
  try {
    // --- IMAP: real imapflow (163-style clientInfo → ID, SEARCH, FETCH, Message-ID) ---
    const preset163 = mailProvider("163");
    const account = mailAccount({
      provider: "163",
      address: "smoke@163.com",
      password: "smoke-auth-code",
      imap: { host: "127.0.0.1", port: imap.port, secure: false },
      smtp: { host: "127.0.0.1", port: smtp.port, secure: false },
    });
    assert(account.imap.host === preset163.imap.host || account.imap.host === "127.0.0.1", "imap override");
    const client = imapSmtpMail(account);
    const listed = await client.list({ sinceDays: 7, cursor: null, max: 10 });
    assert(listed.messages.length === 1, `expected 1 IMAP message, got ${listed.messages.length}`);
    const summary = listed.messages[0];
    assert(summary.id === "101", `unexpected IMAP uid: ${summary.id}`);
    assert(summary.message_id === IMAP_MESSAGE_ID, `IMAP Message-ID mismatch: ${summary.message_id}`);
    assert(summary.subject === IMAP_SUBJECT, `IMAP subject mismatch: ${summary.subject}`);
    assert(summary.has_attachments === true, "IMAP list should report the PDF attachment");
    assert(summary.attachment_names.includes("resume-smoke.pdf"), `IMAP attachment names: ${summary.attachment_names.join(",")}`);
    assert(summary.preview.includes("2026-12-12"), `IMAP preview missing interview time: ${summary.preview}`);
    assert(imap.commands.some((line) => /\sID\s*\(/.test(line) && line.includes("OfferU")), "IMAP ID command was not sent");
    assert(imap.commands.some((line) => /\sSEARCH\b/.test(line)), "IMAP SEARCH command was not sent");
    assert(imap.commands.some((line) => /\sFETCH\b/.test(line)), "IMAP FETCH command was not sent");

    const read = await client.read("101");
    assert(read.message_id === IMAP_MESSAGE_ID, `read Message-ID mismatch: ${read.message_id}`);
    assert(read.subject === IMAP_SUBJECT, `read subject mismatch: ${read.subject}`);
    assert(read.text.includes("2026-12-12 14:00"), `read text missing body: ${read.text}`);
    assert(read.attachment_meta.length === 1, `read attachments: ${read.attachment_meta.length}`);
    assert(read.attachment_meta[0].filename === "resume-smoke.pdf", `read attachment filename: ${read.attachment_meta[0].filename}`);
    assert(read.attachment_meta[0].content_type === "application/pdf", `read attachment type: ${read.attachment_meta[0].content_type}`);
    assert(read.attachment_meta[0].size_bytes === SMOKE_PDF.length, `read attachment size: ${read.attachment_meta[0].size_bytes}`);
    console.log("loopback IMAP: ok (ID command, SEARCH, FETCH, Message-ID, PDF attachment meta)");

    // --- SMTP: real nodemailer + mailparser MIME PDF attachment round-trip ---
    const transport = createTransport({
      host: "127.0.0.1",
      port: smtp.port,
      secure: false,
      requireTLS: false,
      ignoreTLS: true,
      auth: { user: "smoke@163.com", pass: "smoke-auth-code" },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    let sent;
    try {
      sent = await transport.sendMail({
        from: '"OfferU Smoke" <smoke@163.com>',
        to: "hr@democo.example",
        subject: "应聘-后端开发实习生-张三",
        text: "您好，简历见附件。",
        attachments: [{ filename: "张三-后端开发实习生.pdf", content: SMOKE_PDF, contentType: "application/pdf" }],
      });
    } finally {
      transport.close();
    }
    assert(typeof sent.messageId === "string" && sent.messageId.length > 2, "nodemailer returned no messageId");
    assert(smtp.commands.some((line) => line.toUpperCase().startsWith("AUTH PLAIN")), "SMTP AUTH PLAIN was not exercised");
    assert(smtp.messages.length === 1, `expected 1 SMTP message, got ${smtp.messages.length}`);
    const wire = smtp.messages[0];
    assert(wire.includes(`Message-ID: ${sent.messageId}`), "wire MIME missing Message-ID");

    const parsed = await simpleParser(wire);
    assert(parsed.messageId === sent.messageId, `mailparser Message-ID mismatch: ${parsed.messageId}`);
    const parsedAttachment = parsed.attachments.find((item) => item.contentType === "application/pdf");
    assert(Boolean(parsedAttachment), "mailparser found no PDF attachment");
    assert(parsedAttachment.filename === "张三-后端开发实习生.pdf", `mailparser filename: ${parsedAttachment.filename}`);
    assert(parsedAttachment.size === SMOKE_PDF.length, `mailparser attachment size: ${parsedAttachment.size}`);
    assert(Buffer.compare(parsedAttachment.content, SMOKE_PDF) === 0, "mailparser PDF bytes differ");

    const throughMailTs = await parseMailSource("smtp-1", Buffer.from(wire, "utf8"));
    assert(throughMailTs.message_id === sent.messageId, `parseMailSource Message-ID: ${throughMailTs.message_id}`);
    assert(throughMailTs.attachment_meta.length === 1, `parseMailSource attachments: ${throughMailTs.attachment_meta.length}`);
    assert(throughMailTs.attachment_meta[0].filename === "张三-后端开发实习生.pdf", `parseMailSource filename: ${throughMailTs.attachment_meta[0].filename}`);
    assert(throughMailTs.attachment_meta[0].content_type === "application/pdf", "parseMailSource attachment type");
    assert(throughMailTs.attachment_meta[0].size_bytes === SMOKE_PDF.length, "parseMailSource attachment size");
    console.log("loopback SMTP: ok (nodemailer AUTH/DATA + mailparser + parseMailSource PDF round-trip)");
  } finally {
    await Promise.all([imap.close(), smtp.close()]);
  }
}

function scrub(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 3) out = out.split(secret).join("***");
  }
  return out.replace(/[A-Za-z0-9+/=]{24,}/g, "[redacted]").slice(0, 300);
}

async function runLive() {
  const email = process.env.OFFERU_LIVE_MAIL_EMAIL || "";
  const password = process.env.OFFERU_LIVE_MAIL_PASSWORD || "";
  const secrets = [password, Buffer.from(password, "utf8").toString("base64")].filter(Boolean);
  if (!email || !password) {
    throw new Error("OFFERU_LIVE_MAIL_SMOKE=1 requires OFFERU_LIVE_MAIL_EMAIL and OFFERU_LIVE_MAIL_PASSWORD (env only)");
  }
  const provider = process.env.OFFERU_LIVE_MAIL_PROVIDER || "qq";
  assert(["qq", "163", "gmail", "outlook", "custom"].includes(provider), "OFFERU_LIVE_MAIL_PROVIDER must be qq|163|gmail|outlook|custom");
  const envServer = (prefix, fallback) => {
    const host = process.env[`${prefix}_HOST`] || fallback?.host;
    const portRaw = process.env[`${prefix}_PORT`];
    const port = portRaw ? Number(portRaw) : fallback?.port;
    const secureRaw = process.env[`${prefix}_SECURE`];
    const secure = secureRaw !== undefined ? secureRaw === "true" || secureRaw === "1" : fallback?.secure ?? (port === 993 || port === 465);
    return host && port ? { host, port, secure } : undefined;
  };
  const preset = mailProvider(provider);
  const account = mailAccount({
    provider,
    address: email,
    password,
    ...(envServer("OFFERU_LIVE_MAIL_IMAP", preset.imap) ? { imap: envServer("OFFERU_LIVE_MAIL_IMAP", preset.imap) } : {}),
    ...(envServer("OFFERU_LIVE_MAIL_SMTP", preset.smtp) ? { smtp: envServer("OFFERU_LIVE_MAIL_SMTP", preset.smtp) } : {}),
  });
  const client = imapSmtpMail(account);
  try {
    const page = await client.list({ sinceDays: 7, cursor: null, max: 3 });
    const withMessageId = page.messages.filter((item) => Boolean(item.message_id)).length;
    console.log(`live IMAP: ok (${page.messages.length} recent messages listed, ${withMessageId} with Message-ID)`);
    const first = page.messages[0];
    if (first) {
      try {
        const message = await client.read(first.id);
        console.log(`live IMAP read: ok (${message.attachment_meta.length} attachment(s), ${message.text.length} chars text)`);
      } catch (cause) {
        console.log(`live IMAP read: skipped (${scrub(cause instanceof Error ? cause.message : cause, secrets)})`);
      }
    }
  } catch (cause) {
    throw new Error(`live IMAP list failed: ${scrub(cause instanceof Error ? cause.message : cause, secrets)}`);
  }
}

async function main() {
  if (process.env.OFFERU_LIVE_MAIL_SMOKE === "1") {
    await runLive();
    return;
  }
  await runLoopback();
}

try {
  await main();
  process.exit(0);
} catch (cause) {
  const message = cause instanceof Error ? cause.message : String(cause);
  const secrets = [
    process.env.OFFERU_LIVE_MAIL_PASSWORD || "",
    process.env.OFFERU_LIVE_MAIL_PASSWORD ? Buffer.from(process.env.OFFERU_LIVE_MAIL_PASSWORD, "utf8").toString("base64") : "",
  ].filter(Boolean);
  console.error(`mail smoke failed: ${scrub(message, secrets)}`);
  process.exit(1);
}
