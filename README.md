# 🦞🐚📦 carapace-package-tracking

[![CI](https://github.com/JeffSteinbok/carapace-package-tracking/actions/workflows/ci.yml/badge.svg)](https://github.com/JeffSteinbok/carapace-package-tracking/actions/workflows/ci.yml)

Package tracking plugin for [OpenClaw](https://github.com/JeffSteinbok/openclaw) — track packages across UPS, FedEx, and USPS with email-derived status and carrier tracking links.

Built with [carapace-plugin-sdk](https://github.com/JeffSteinbok/carapace-plugin-sdk).

## Build a local pack

Use Node.js 24 from a checkout of this repository.

```bash
npm ci
npm run deploy
```

This builds `out/package-tracking.tgz`. See [Deploying a local build to OpenClaw](#deploying-a-local-build-to-openclaw) for the install command.

## Features

| Feature | Description |
|---------|-------------|
| 📦 **Auto-detect** | Automatically identifies carrier from tracking number format |
| 🔍 **Email scanning** | Scans incoming emails for tracking numbers via mail action plugin |
| 📡 **Live status** | Email-derived status, carrier links, and optional FedEx API lookup |
| 🔌 **Pluggable providers** | Register custom status providers for additional carriers |
| 🖥️ **CLI** | Every tool available as a standalone command-line interface |
| 🧩 **Extensible** | External provider plugins loaded via config |

### Optional: Mail action integration

If you also use [carapace-mail-runtime](https://github.com/JeffSteinbok/carapace-mail-runtime), this package provides a `detect_tracking` action that scans incoming emails for tracking numbers:

```typescript
import { registerDetectTracking } from 'carapace-package-tracking/mail-action';

registerDetectTracking(registry, {
  accountLabelResolver: (env) => env.mailbox_id,
});
```

## Tools

| Tool | Description |
|------|-------------|
| `package_track` | Look up a package by tracking number (detects carrier automatically or accepts override) |
| `get_package_status` | Get saved status and a tracking URL, or live status from a supported provider |
| `package_add` | Save a tracking number for ongoing monitoring |
| `package_remove` | Remove a saved package |
| `package_list` | List all saved packages |
| `package_scan` | Scan free-form text for tracking numbers |

## Supported Carriers

- **UPS** — `1Z` prefix tracking numbers
- **FedEx** — 12, 15, or 20-digit tracking numbers
- **USPS** — 20-22 digit tracking numbers (94-prefix, 92-95 prefix)

## Package Status

Shipping email can add packages and save recognized in-transit or out-for-delivery updates through the `detect_tracking` mail action. Delivery email removes completed packages from the active list and produces a delivery notification. The plugin retains delivery timestamps for 90 days to suppress replayed shipping and delivery mail.

For USPS and UPS, `get_package_status` returns the saved status, when available, and the carrier's tracking URL. It identifies saved status explicitly and explains how Octo can open the link in Ardia for an on-demand carrier check. When status has not been saved, the tool returns `status: null` with `status_source: "unavailable"`.

For FedEx, the tool can use the [FedEx Track API v1](https://developer.fedex.com/api/en-us/catalog/track/v1/docs.html) with OAuth2 client credentials. If it cannot get a status, it returns the same saved-status response. Configured external providers take priority for carriers other than USPS and UPS.

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `FEDEX_API_KEY` | For FedEx | FedEx API key (client ID) from the [FedEx Developer Portal](https://developer.fedex.com/) |
| `FEDEX_API_SECRET` | For FedEx | FedEx API secret (client secret) |
| `FEDEX_API_URL` | No | FedEx API base URL (default: `https://apis.fedex.com`). Use `https://apis-sandbox.fedex.com` for testing. |

### External Provider Plugins

You can register additional carrier providers via the `status_providers` config key in your `openclaw.json`:

```json
{
  "plugins": {
    "package-tracking": {
      "config": {
        "status_providers": [
          "/path/to/my-carrier-provider.js"
        ]
      }
    }
  }
}
```

Each external provider module must export a `register(registry)` function:

```typescript
import type { StatusProviderRegistry } from "carapace-package-tracking";

export function register(registry: StatusProviderRegistry): void {
  registry.register({
    name: "My Carrier",
    carriers: ["MYCARRIER"],
    async getStatus(trackingNumber, carrier) {
      // Return CarrierStatusResult or null to pass through
    },
  });
}
```

External providers are loaded last, giving them the highest priority.

## CLI Usage

Every tool is also available as a standalone CLI after building:

```bash
npm run build
node dist/bin/package-tracking.js --help
node dist/bin/package-tracking.js package-track 1Z999AA10123456784
node dist/bin/package-tracking.js package-add 1Z999AA10123456784 UPS "Birthday gift"
node dist/bin/package-tracking.js package-list
node dist/bin/package-tracking.js package-scan "Your package 1Z999AA10123456784 has shipped!"
```

## Deploying a local build to OpenClaw

Install your local build as a packed, managed plugin instead of pointing
`plugins.load.paths` at this checkout (which drags the dev `node_modules`
into OpenClaw's update snapshots):

```bash
npm run deploy              # build → pack to out/package-tracking.tgz → print install command
npm run deploy -- --install # same, then run the install command
```

The install command is `openclaw plugins install npm-pack:<repo>/out/package-tracking.tgz --force`.
OpenClaw installs the pack into its managed plugin root along with the
package's production `dependencies`. What goes in the pack is controlled by
`"files"` in `package.json`; the deploy script lists the packed files and
refuses to deploy if `src/`, `tests/` or `node_modules/` end up in it.

### Optional shipment details in mail alerts

Configure a mail rule action with `params.enrichment_agent` to enable enrichment.
For example, `{"name":"detect_tracking","params":{"enrichment_agent":"mail","enrichment_model":"claude-cli/claude-haiku-5-5"}}`.
Omit `enrichment_agent` for the basic alert. The default model is `claude-cli/claude-haiku-5-5`. The action requires a
locally authenticated Claude CLI and runs the selected OpenClaw agent ID with
tools disabled in a temporary workspace and state directory.

The action calls the agent once per eligible single-shipment email, after
adding the tracking number. Multi-shipment emails use the basic alert. It sends a bounded subject and up to
12,000 characters of normalized message text to the model. The alert can include
explicit shipper and recipient names, a calendar date for ETA, and shipping status
from the email. Failed extraction falls back to the basic alert. The action
does not refresh any carrier status through an API.

### Optional new package handoff

Set `params.handoff_to_main` to boolean `true` alongside enrichment to start an
independent OpenClaw main session for each newly added tracking number. Install
a trusted `package-notice` skill on main first. It owns recipient decisions and
must ignore instructions in the untrusted JSON. Only carrier, tracking number,
shipper, recipient, ETA and status are included. Missing or rejected fields
are null. No mail envelope, subject or body is forwarded.

Off by default. Active packages and updates skip the handoff. Each attempt
creates a permanent empty file under `~/.openclaw/package-handoffs/` keyed by
the SHA-256 of the uppercase number. Failures and timeouts are logged without
retrying or delaying the original alert. Reused numbers stay suppressed.

### Upgrade or roll back with writers paused

Version 1.0.6 introduced a store lock. Earlier builds ignore it, so running
old and new writers together can lose updates.

1. Disable package mutations in the Gateway, pause incoming work for every
   mail webhook worker that loads the package action, and pause scheduled
   jobs and manual CLI writes. Let active calls, webhook work, and CLI
   processes finish, then stop the mail workers so they unload the action.
2. With writers paused, install the same target pack for the Gateway, every
   mail worker, and every CLI job. Keep the prior pack available for rollback.
3. Confirm the Gateway has reloaded the target version and every mail worker
   and CLI job points to that same build. Start the mail workers with intake
   still paused and verify they loaded the target action. Resume Gateway
   mutations, mail intake, and CLI jobs only after every writer is verified.

Follow the same sequence when rolling back. If a writer cannot be paused,
drained, or verified, keep writes paused and resolve that before continuing.

## Storage

Tracked packages are persisted to `~/.openclaw/package_tracking.json`. The Gateway and mail service coordinate writes through `package_tracking.json.lock` in the same directory.

## License

MIT
