# WebSocket AHP for Paseo

Connect Paseo to an Agent Host Protocol server over WebSocket. The provider lists named sessions with file working directories and opens the host’s default chat. Resuming uses the host’s session URI. The host keeps the transcript.

Set the daemon’s `PASEO_AHP_URL` or put the endpoint in `ahp.json` in the Paseo home directory. Include the host’s connection token if required. Protect this file as a credential.

Choose a model and reasoning level from the host’s catalog. Send text or images, steer a running turn, inspect tool inputs and results, and answer host-issued confirmations. The provider sends prompts and attachments to the configured host and displays usage reported by that host.

With Pi hosts advertising the session-info extension, Paseo also lists workspace slash commands and displays Pi’s context measurement. The host can report an unknown count after compaction.
