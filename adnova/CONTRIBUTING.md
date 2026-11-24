# Contributing to AD NOVA AI CODER

This repository is a fork of `CodebuffAI/freebuff` (Apache-2.0). The upstream tree is preserved
and remains under its original licence; the AD NOVA platform lives in `adnova/`.

## Ground rules

1. **Attribution is not negotiable.** Do not remove or alter `LICENSE`, `NOTICE`, upstream
   copyright headers or the attribution sections in `adnova/README.md`.
2. **Do not present this project as Freebuff.** It is an independent AD NOVA product. Do not copy
   Freebuff branding, logos, marketing copy or imply endorsement.
3. **No secrets.** Never commit API keys, tokens, private keys, `.env` files or real customer data.
   Use `.env.example` for documented variables.
4. **Keep upstream usable.** Product changes belong in `adnova/`. If you must touch upstream
   files, say why in the pull request and keep it minimal.
5. **No unverified claims.** If you have not run it, mark it untested in
   `DEVELOPMENT_STATUS.md`.

## Development setup

```bash
cd adnova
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
- Keep dependencies minimal. The server intentionally has zero third-party runtime dependencies;
  propose one only with a clear justification.
- Respect the spending model: never make a paid provider the default and never bypass the spend
  cap.

## Pull requests

1. Branch from `ad-nova-development`.
2. Ensure `bun run typecheck`, `bun test tests` and `bun run build:web` pass.
3. Describe the problem, the fix and how you verified it. Include commands and their output where
   relevant.
4. Update documentation and `DEVELOPMENT_STATUS.md` when behaviour or limitations change.
5. Do not bump versions or publish packages as part of an unrelated change.

## Reporting bugs

Include the commit, your environment (OS, Bun version, provider and model), the exact command or
UI action, and the relevant server log lines. Redact keys, tokens and file contents.

## Security issues

Follow [SECURITY.md](SECURITY.md): report privately, not in a public issue.

## Upstream contributions

Improvements that are genuinely upstream material (CLI, SDK, agent runtime) can also be proposed
to `CodebuffAI/freebuff`. That project's rules are different: it is a mirror and its pull requests
are ported into a private tree, so keep such changes separate from AD NOVA product work.
