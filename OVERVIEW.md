# WebSocket AHP for Paseo

Connect Paseo to an Agent Host Protocol server over WebSocket. The provider lists named sessions with file working directories and opens the host’s default chat. Resuming uses the host’s session URI. The host keeps the transcript.

Set the daemon’s `PASEO_AHP_URL` or put the endpoint in `ahp.json` in the Paseo home directory. Include the host’s connection token if required. Protect this file as a credential.

This version supports text prompts, streamed text and reasoning, basic tool status, history replay, and interrupt requests. Use the host’s own client for interactive tool approvals, attachments, and switching between chats within a session.
