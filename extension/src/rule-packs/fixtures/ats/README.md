# ATS form fixtures (sanitized)

These HTML fixtures are synthetic, sanitized, clean-room pages used to validate the built-in
`ats.*` site rule packs and the overseas ATS adapters (Greenhouse, Lever, Workday, Feishu,
Moka, Beisen).

- No real person, company applicant data, cookies, tokens, or scripts are present.
- Field labels intentionally cover realistic bilingual application labels (name, email,
  phone, location, school, major, degree, graduation date, profile links, resume upload).
- Inputs are plain native controls so scanning/writing behaviour can be asserted deterministically
  in jsdom or a local fixture server.
- Provenance: `owner: offeru`, `method: clean-room`, `capturedFrom: synthetic`.
