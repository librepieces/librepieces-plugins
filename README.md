# LibrePieces plugins

Plugins for [LibrePieces](https://github.com/librepieces/librepieces), the unofficial community fork of
Activepieces with MIT code only. Every plugin here is written from scratch and is MIT licensed.

| Plugin | What it does |
|---|---|
| [`smtp`](plugins/smtp) | Sends sign-up, password reset, sign-in code and invitation emails through the SMTP server in the `AP_SMTP_*` environment variables, as upstream does |

## How a plugin is built

A plugin depends on `@librepieces/plugin-sdk` and nothing else from LibrePieces. It ships two bundles,
declared in its `package.json`:

```json
"librepieces": { "id": "smtp", "sdk": "^0.1.0", "server": "dist/server.cjs", "web": "dist/web.js" }
```

- `src/server.ts` → `dist/server.cjs`: CommonJS for Node, with every dependency bundled.
- `src/web.tsx` → `dist/web.js`: an ES module; `react`, `react-dom` and `react/jsx-runtime` come from the host.

The server half gets SQL on the LibrePieces database (its own tables and migrations, no ORM), secrets
encrypted with the server key, routes under `/api/v1/plugins/<id>`, the mailer and lifecycle events. The web
half adds pages under `/plugins/<id>/...`, sidebar items, and translations, and builds its screens with the
UI kit the host passes in.

A plugin replaces what the removed Enterprise code did, the way it did it: the SMTP plugin reads the same
`AP_SMTP_*` variables upstream documents and has no screen. A web part is for features upstream does not have.

## SMTP

| Variable | Description |
|---|---|
| `AP_SMTP_HOST`, `AP_SMTP_PORT`, `AP_SMTP_USERNAME`, `AP_SMTP_PASSWORD` | Required; without all four no email is sent |
| `AP_SMTP_SENDER_EMAIL` | Sender address (defaults to the username) |
| `AP_SMTP_SENDER_NAME` | Sender name |
| `AP_SMTP_TLS_REJECT_UNAUTHORIZED` | `false` accepts a self-signed certificate |

Port 465 uses TLS from the start; other ports upgrade with STARTTLS when the server offers it.

## Development

Clone this repository next to `librepieces`. The SDK comes from that clone:

```sh
cd ../librepieces && node packages/librepieces/plugin-sdk/build.mjs
cd ../librepieces-plugins && bun install
bun run typecheck
bun run watch            # or: bun run build
```

Then point LibrePieces at your local build in `packages/librepieces/plugins/plugins.local.json`:

```json
{ "plugins": { "smtp": "../../../../librepieces-plugins/plugins/smtp" } }
```

and run `node packages/librepieces/plugins/install.mjs --watch` there. Restart the api after a server change;
the web app reloads on its own.

## Releases

Push a tag `<id>-v<version>` (for example `smtp-v0.1.0`) that matches the plugin's `package.json`. The release
workflow builds the plugin, packs it, and attaches the `.tgz` and its sha256 to a GitHub release. The release
notes carry the entry to add to `plugins.json` in LibrePieces.
