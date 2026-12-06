# paseo-ahp

A standalone WebSocket Agent Host Protocol provider for Paseo. The plugin uses Microsoft’s AHP client and negotiates a protocol version with the configured server. Pi AHP is the first tested host.

## Local setup

1. Start an AHP host and copy its WebSocket URL.
2. Set `PASEO_AHP_URL` in the Paseo daemon environment, or create `~/.paseo/ahp.json` containing `{"url":"ws://127.0.0.1:PORT/?token=TOKEN"}` and restrict its permissions with `chmod 600 ~/.paseo/ahp.json`. For a custom daemon home, set `PASEO_HOME`. The environment URL takes precedence.
3. Run `npm ci` in the plugin checkout to install its locked dependencies. In Paseo 0.19.2 or later, enable plugins under **Settings → Plugins**, then run `paseo plugin install ~/workspace/paseo-ahp`. Paseo compiles the TypeScript server entry on installation.
4. Select **Agent Host Protocol**. Choose an existing host session to resume it, or explicitly start a new one. Session handles belong to this provider and identify the endpoint by origin and path. Keep those stable across restarts. Paseo records created by another provider retain their original provider identity.

See [the overview](OVERVIEW.md) for supported operations. The provider assumes the daemon and host agree on file paths. The host supplies model defaults.

## Development

Run `npm ci`, `npm run typecheck`, then `npm test` with Node 24 or newer. Set `PI_AHP_BIN` to the absolute path of a pi-ahp executable to include the integration test. It starts a disposable loopback host with a temporary Pi home.
