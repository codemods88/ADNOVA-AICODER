# Contributing to AD NOVA AI CODER

AD NOVA AI CODER is an independent product. Contributions are welcome on the terms below.

## Ground rules

1. **Keep the product self-contained.** Everything needed to build, test and run AD NOVA lives in
   this repository; do not add a dependency on a hosted vendor backend.
2. **No secrets.** Never commit API keys, tokens, private keys, `.env` files or real customer data.
   Use `.env.example` for documented variables.
3. **Attribution is not negotiable.** Do not remove or alter `LICENSE`, `NOTICE` or the
   third-party attribution recorded there.
4. **No unverified claims.** If you have not run something, do not describe it as working; note it
   in `DEVELOPMENT_STATUS.md` instead.
5. **Keep dependencies minimal.** The server intentionally has no third-party runtime dependencies.

## Development setup

```bash
bun install
bun run server        # API on :4310
bun run dev           # client on :5273
bun run typecheck
bun test tests
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for the architecture and conventions.

## What makes a good change

- One focused purpose, with tests that exercise behaviour rather than markup.
- Security-relevant changes (path handling, command execution, auth, provider keys) need a test
  proving the guard, plus a note in `SECURITY.md` if the control changes.
- New providers and agent roles follow the recipes in DEVELOPMENT.md.
- Respect the spending model: never make a paid provider the default and never bypass the spend
  cap.

## Pull requests

1. Branch from `main`.
2. Ensure `bun run typecheck`, `bun test tests` and `bun run build:web` pass.
3. Describe the problem, the fix and how you verified it.
4. Update documentation and `DEVELOPMENT_STATUS.md` when behaviour or limitations change.

## Reporting bugs

Include the commit, your environment (OS, Bun version, provider and model), the exact command or UI
action, and the relevant server log lines. Redact keys, tokens and file contents.

## Security issues

Follow [SECURITY.md](SECURITY.md): report privately, not in a public issue.
