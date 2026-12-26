# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Localify, please do **not** open a public GitHub issue with exploit details.

Instead, report it privately via GitHub Security Advisories (**Security → Report a vulnerability** on the repository) or contact the repository maintainers directly. Include:

- A description of the issue and its potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested fix or mitigation

## Credential & Secret Hygiene

Localify is designed so no instance credentials belong in source control:

- Instance configuration and secrets live exclusively in `.localify/` (gitignored, mode `0600`) and Cloudflare Worker secrets (`OWNER_KEY_HASH`, `B2_KEY_ID`, `B2_APPLICATION_KEY`).
- The Worker stores only the **SHA-256 hash** of the owner recovery key (`OWNER_KEY_HASH`) — never the plaintext key.
- Browser sessions use `HttpOnly`, `Secure`, `SameSite` `__Host-session` cookies with CSRF token verification on state-changing requests.
- CLI and agent credentials are issued via a browser-approved device-code flow (`music-cli pair`), stored as SHA-256 hashes server-side with least-privilege scopes, and saved locally to `~/.config/localify/credentials.json` (`0600`).
- Portable backups (`/api/v1/export`) explicitly exclude credentials, pairings, mutation receipts, upload reservations, and GC job records.

## Reminders for Self-Hosters

- **Never commit** `.localify/`, `backups/`, `downloads/`, `credentials.json`, `cookies.txt`, `.env`, or `.dev.vars`.
- **Never paste** your `OWNER_RECOVERY_KEY`, Cloudflare API token, Backblaze B2 application key, or Bearer tokens into issues, pull requests, or AI agent chats.
- Keep your Backblaze B2 / Cloudflare R2 buckets **private** — Localify proxies all audio and artwork through authenticated Worker routes.
- If a credential is ever exposed, revoke it from **Account → Active devices & tokens** in the web app, rotate the affected Cloudflare/B2 key, and re-run `pnpm run deploy`.
