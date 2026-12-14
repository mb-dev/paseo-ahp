# paseo-ahp

Connect [Paseo](https://github.com/getpaseo/paseo) to an [Agent Host Protocol](https://github.com/microsoft/agent-host-protocol) server over WebSocket. Open an existing named session in Paseo, read its history, and continue the conversation. The AHP host keeps the transcript and supplies the default model.

The provider uses Microsoft’s AHP client. Session discovery and resume have been tested with [Pi AHP](https://github.com/Qusic/pi-ahp).

## Install

Use Paseo 0.19.2 or later. On the machine running the Paseo daemon, enable **Settings → Plugins**, then install the provider from GitHub.

```sh
paseo plugin install https://github.com/mb-dev/paseo-ahp.git
```

Start an AHP host and copy its WebSocket endpoint. Put the URL in `~/.paseo/ahp.json`, replacing the example port and token with the values from your host.

```json
{
  "url": "ws://127.0.0.1:8080/?token=YOUR_HOST_TOKEN"
}
```

If the URL contains a token, restrict access with `chmod 600 ~/.paseo/ahp.json`. For a custom Paseo home, place the file in `$PASEO_HOME`. You can also set `PASEO_AHP_URL` in the daemon’s environment. It takes precedence over the file.

## Resume a session

Select **Agent Host Protocol** in Paseo and choose a session by name. For example, choosing `example-project` opens that session’s default chat and replays its history. On subsequent opens, the provider uses the host’s session URI. Keep the endpoint’s origin and path stable across restarts. Rotating a query-string token preserves the saved handle.

When Paseo creates a titled session, the provider sends its title to the host. Resuming an existing session preserves the host title. Paseo daemons that offer the optional `session.rename` capability also forward later title edits, including edits to closed sessions.

The provider lists sessions with file working directories and assumes the daemon and host agree on those paths. The composer lists the host’s models and supported thinking levels. Selected values travel with each prompt. You can send inline images, steer an active turn, inspect tool inputs and results, and respond to host-issued tool and confirmation requests. Paseo replays history from the session’s default chat.

## Paseo's tools in AHP sessions

Paseo gives each session its own MCP tools, such as creating other agents and being told when they finish. The provider offers the HTTP ones to the host as AHP client tools: it publishes them with `session/activeClientSet`, runs each call the host routes back to it, and answers with `chat/toolCallComplete`. The tools appear to the agent as `<server>__<tool>`, for example `paseo__create_agent`. Credentials stay in the provider; the host sees only tool definitions and results.

This needs a host that supports AHP client tools. A host without them rejects `session/activeClientSet`, and the session continues without the tools. If the connection to the host drops, the provider reconnects as the same client, so a host with a reconnect grace period keeps the session's tools and any call still running. After a host restart it offers the tools again.

The composer's context meter adds up each turn's input, cache-read, cache-write and output tokens against the model's context window, as pi does. AHP usage has no field for cache writes; pi-ahp sends them in `_meta.cacheWriteTokens`, and a host without them undercounts by that amount. After compaction the meter shows the last turn's figure until the next model response. Slash commands list pi's skills (`/skill:<name>`) and prompt templates from the session's customizations. Commands that pi extensions register are not listed: AHP has no customization for them.

## Development

Use Node.js 24 or newer. From the checkout, run:

```sh
npm ci
npm run typecheck
npm test
```

To exercise discovery and resume against a real Pi AHP server, set `PI_AHP_BIN` to the absolute path of its executable. The integration test starts a temporary loopback host, resumes one named transcript twice, and checks that the host still lists a single session.

```sh
PI_AHP_BIN="$(command -v pi-ahp)" npm test
```

To exercise Paseo's tools as client tools, set `PI_AHP_CLIENT_TOOLS_BIN` to a Pi AHP executable that supports AHP client tools. Those tests run a scripted model against a small MCP server, and cover a call, a dropped connection during a call, and a host restart. With `PI_AHP_BIN` set to a released host, another test checks that a host without client tools still works.

Set `PI_AHP_EXPECT_DISCOVERY=1` when testing a Pi AHP binary with confirmation support. This also runs a fixture extension's command and approves and denies its confirmation.

To load the checkout into Paseo, run `paseo plugin install "$PWD"` after `npm ci`.

## Development

Use Node.js 24 or 26. Run `npm ci`, `npm run lint`, `npm run typecheck`, and
`npm test`. To include the session-resume integration test locally, set
`PI_AHP_BIN` to the absolute path of a Pi AHP executable. CI runs the test with
a released host on both Node versions.
