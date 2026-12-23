<img src="assets/icon.svg" width="64" height="64" alt="">

# localify

Self-hosted, free-tier personal music PWA with one-time device caching and agent-driven ingestion.

## Setup

Run the interactive setup wizard (zero dependencies required — Node.js 20+ & `pnpm` only):

```bash
pnpm run setup
```

> Use `pnpm run setup` (with `run`) — bare `pnpm setup` is a built-in pnpm command that modifies your shell config.

Other helpful commands:

```bash
pnpm run setup --from 3   # Jump back to a specific step (2-6)
pnpm run setup:check      # Read-only tool & config check (never prints secrets)
pnpm run setup:reset      # Clear local .localify/ config and secrets
```

Re-running `pnpm run setup` automatically resumes at the first incomplete step.

All setup state stays local and gitignored inside `.localify/`:
- `.localify/config.json` — non-secret instance metadata (storage profile, bucket, endpoint, D1 ID)
- `.localify/secrets.env` — credentials & generated recovery key (`chmod 0600`, never commit or share)
