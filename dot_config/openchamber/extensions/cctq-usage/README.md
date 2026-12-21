# CCTQ Usage

OpenChamber quota extension for CCTQ (New API). It adds an `ext-cctq-usage` usage provider card and a configuration panel.

## Install

The folder lives in the chezmoi source tree at `dot_config/openchamber/extensions/cctq-usage`, which deploys to `~/.config/openchamber/extensions/cctq-usage`.

1. In OpenChamber open **Settings → Extensions**, add the folder `~/.config/openchamber/extensions/cctq-usage`, and allow its local service.
2. Open the **CCTQ Usage** rail panel and click **保存并测试**. The card then appears in **Settings → Usage**, Work Status, the header and the phone.

The extension resolves `CCTQ_API_KEY` in this order: process environment (`CCTQ_API_KEY`), `fnox get` (respects `FNOX_PROFILE`, otherwise uses the default profile), then the saved panel config. If none exists, fill the site root (default `https://www.cctq.ai`), an API Key (`sk-...`) whose token has `allow_user_quota_query` enabled, and optionally an account Access Token plus `New-Api-User` for `/api/user/self`.

OpenChamber extension services inherit only a small environment whitelist (PATH, HOME, locale, XDG dirs), not the host's API keys; the `fnox` lookup bridges that gap without copying secrets into the extension config. The extension reads `/api/status` for `quota_per_unit`, `quota_display_type` and exchange rates, then `/api/usage/token/` for `user_quota.total_available` / `total_used`. Without `/api/status` it falls back to showing raw quota units. It also tracks the cumulative `total_used` in `daily-usage.json` under the guest data directory to show a local `今日已用` estimate: the first successful read of each local day becomes the baseline, later reads show the increase, and a decreasing counter (account switch or reset) starts a new baseline. The daily row shows the amount and its percentage of the total quota, and intentionally carries no reset timestamp, since the service host's local timezone is not necessarily the viewer's. Configuration is stored in OpenChamber's guest data directory (`~/.config/openchamber/guest-data/cctq-usage/config.json`, mode `0600`), not in the chezmoi repository.

## Build

Source files are `service/*.ts` and `panel/main.ts`. The built files `service/main.js` and `panel/main.js` are committed because OpenChamber loads compiled JavaScript. Rebuild with Bun and `@openchamber/sdk` installed:

```bash
bun run build:service
bun run build:panel
```
