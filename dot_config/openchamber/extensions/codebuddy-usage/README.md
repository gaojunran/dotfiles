# CodeBuddy Usage

OpenChamber quota extension for CodeBuddy's `token.woa.com` quota. It adds an `ext-codebuddy-usage` usage provider card and a configuration panel.

## Install

The folder lives in the chezmoi source tree at `dot_config/openchamber/extensions/codebuddy-usage`, which deploys to `~/.config/openchamber/extensions/codebuddy-usage`.

1. In OpenChamber open **Settings → Extensions**, add the folder `~/.config/openchamber/extensions/codebuddy-usage`, and allow its local service.
2. Open the **CodeBuddy Usage** rail panel and click **保存并测试**. The card then appears in **Settings → Usage**, Work Status, the header and the phone.

The extension resolves `TAI_TOKEN` in this order: process environment (`TAI_TOKEN`), `fnox get` (respects `FNOX_PROFILE`, otherwise uses the default profile), then the saved panel config. If none exists, fill the personal `TAI_TOKEN` used for `https://openapi.token.woa.com` in the panel.

OpenChamber extension services inherit only a small environment whitelist (PATH, HOME, locale, XDG dirs), not the host's API keys; the `fnox` lookup bridges that gap without copying secrets into the extension config. The extension calls `GET /api/v1/quota/total` and `GET /api/v1/usage/total` with `Authorization: Bearer <TAI_TOKEN>`, showing one monthly row with used amount, total quota and percentage (`used / total`), and setting `usedPercent` so Settings → Usage can draw its progress bar. `quota: "-"` is treated as the special unavailable/disabled state, not as zero. Successful reads are cached in memory for 5 minutes to reduce token.woa.com rate-limit pressure. It also tracks the cumulative `usage/total` cost in `daily-usage.json` under the guest data directory to show a local `今日已用` estimate: the first successful read of each local day becomes the baseline, later reads show the increase, and a decreasing counter (account switch or reset) starts a new baseline. The daily row shows the amount and its percentage of the total quota, and intentionally carries no reset timestamp, since the service host's local timezone is not necessarily the viewer's. Configuration is stored in OpenChamber's guest data directory (`~/.config/openchamber/guest-data/codebuddy-usage/config.json`, mode `0600`), not in the chezmoi repository.

## Build

Source files are `service/*.ts` and `panel/main.ts`. The built files `service/main.js` and `panel/main.js` are committed because OpenChamber loads compiled JavaScript. Rebuild with Bun and `@openchamber/sdk` installed:

```bash
bun run build:service
bun run build:panel
```
