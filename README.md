# commandcode-cpa-plugin

CLIProxyAPI native plugin for Command Code (Go plan) accounts: quota cards, multi-account credentials and model registration.

This is the CPA-side plugin. The pi → CPA shim lives in [pi-cpa-provider](https://github.com/tungmv/pi-cpa-provider).

## What it does

- Parses `~/.config/cliproxyapi/auths/commandcode.json` into one credential per account.
- Serves `/v1/quota` through CPA's quota provider, so every subscription gets its own card.
- Publishes the Command Code model catalog under the compat provider key.
- Uses the C ABI + JSON envelope only — no dependency on CPA's Go module. Inference still flows through CPA's `openai-compatibility` channel pointing at the shim.

## Build

```bash
CGO_ENABLED=1 go build -buildmode=c-shared -o commandcode.so .
```

The plugin is built against the CPA v8 plugin ABI (`schema_version: 10`, ABI 1). Rebuild after a major CPA upgrade.

## Configure CPA

```yaml
plugins:
  enabled: true
  dir: "/home/YOU/apps/commandcode-cpa-plugin"
  configs:
    commandcode:
      enabled: true
      # Namespace used by the compat channel. Keep in sync with
      # openai-compatibility[].prefix in CPA config.
      prefix: "commandcode"
      # Optional overrides
      # base_url: "http://127.0.0.1:18611/v1"
      # cli_version: "0.52.1"
```

`dir` must contain `commandcode.so`. Credentials come from `~/.config/cliproxyapi/auths/commandcode.json`:

```json
{
  "type": "commandcode",
  "base_url": "http://127.0.0.1:18611/v1",
  "accounts": [
    { "name": "main", "api_key": "cc_main", "label": "Command Code (main)" }
  ]
}
```

`api_key` is the shim token, never the upstream `user_…` key.

## Verify without CPA

`abi_test.c` drives the `.so` exactly like CPA's `pluginhost` (`RTLD_NOW|RTLD_LOCAL`, ABI 1):

```bash
gcc -o /tmp/abi_test abi_test.c -ldl
/tmp/abi_test ./commandcode.so cc_main
```

It exercises `plugin.register`, `quota.identifier`, `quota.describe`, `quota.fetch`, `auth.parse`, and unsupported-method handling. `quota.fetch` needs the shim running on `127.0.0.1:18611`; the other methods work offline.

## Layout

- `main.go` — plugin implementation (C ABI, JSON envelope)
- `abi_test.c` — standalone dlopen harness
- `build.sh` — build + optional CPA reload

## License

MIT. Not affiliated with CommandCode or CLIProxyAPI.
