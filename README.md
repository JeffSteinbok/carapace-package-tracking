# 🦞🐚📦 carapace-package-tracking

[![CI](https://github.com/JeffSteinbok/carapace-package-tracking/actions/workflows/ci.yml/badge.svg)](https://github.com/JeffSteinbok/carapace-package-tracking/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/carapace-package-tracking?logo=npm)](https://www.npmjs.com/package/carapace-package-tracking)

Package tracking plugin for [OpenClaw](https://github.com/JeffSteinbok/openclaw) — track packages across UPS, FedEx, and USPS with live carrier status.

Built with [carapace-plugin-sdk](https://github.com/JeffSteinbok/carapace-plugin-sdk).

## Install

```bash
npm install carapace-package-tracking
```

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
package-tracking --help
package-tracking package-track --tracking-number 1Z999AA10123456784
package-tracking package-add --tracking-number 1Z999AA10123456784 --label "Birthday gift"
package-tracking package-list
package-tracking package-scan --text "Your package 1Z999AA10123456784 has shipped!"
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

## Storage

Tracked packages are persisted to `~/.openclaw/package_tracking.json`, compatible with other OpenClaw tools.

## License

MIT

## Releasing

Merge the version change in a PR, then run the **Release** workflow from
`main`. It runs CI and creates a draft GitHub release pointing at that commit.
Review the draft notes and publish the release to trigger **Publish package**.

Configure npm trusted publishing for `publish.yml` or supply a publish token
as `NPM_TOKEN`. The workflow attaches provenance in either case.
