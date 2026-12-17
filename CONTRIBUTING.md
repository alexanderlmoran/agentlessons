# Contributing

- `npm install && npm test` must pass (safety, API on in-memory SQLite, package checks). Live tests (`npm run test:live`) are optional and write tagged test rows.
- Any change to scoring, redaction, risk rules or identity needs a test, ideally the attack it defends against.
- Never commit secrets, a real D1 id (use the `*.example.jsonc` files) or personal paths.
- The most valuable contribution is a real lesson: run `agentlessons-done` after you solve something hard.
