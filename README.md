# Slack Research Paper Agent

A Slack bot that watches for shared PDF files, detects likely research papers, reacts, and posts a practical summary.

The backend workflow is implemented with LangGraph (`@langchain/langgraph`), with graph steps for paper detection and summary generation.

## Behavior

1. A PDF is shared in a Slack channel.
2. The bot checks if the PDF looks like a research paper.
3. If yes, it adds `👀`.
4. If OpenAI credentials/model are unavailable or summarization fails, it adds `👋` and skips summary posting.
5. Otherwise, the LangGraph workflow sends the paper text to OpenAI (`gpt-5.2` by default) and posts a summary with:
   - Contribution (why this matters)
   - Method (lay terms)
   - Results
   - Take-home message

## Setup

1. Install dependencies:

```bash
npm install
```

2. Copy env file and fill values:

```bash
cp .env.example .env
```

3. Configure your Slack app:
   - Bot token scopes:
     - `files:read`
     - `chat:write`
     - `reactions:write`
     - `commands`
   - Subscribe to bot event:
     - `file_shared`
   - Add a slash command:
     - Command: `/read`
     - Description: `Force read a PDF in this channel`
     - Usage hint: `[FILE_ID]`
     - If you are not using Socket Mode, set Request URL to your app endpoint (for example `https://<host>/slack/events`).
   - If using Socket Mode:
     - Enable Socket Mode
     - Create an app-level token with `connections:write`
   - Reinstall the app to the workspace after changing scopes or commands.

4. Run:

```bash
npm run dev
```

5. Run tests:

```bash
npm run test
```

## Startup Message

- Optional env vars:
  - `SLACK_STARTUP_CHANNEL_ID` (channel ID like `C0123456789`)
  - `SLACK_STARTUP_MESSAGE` (custom text)
- If `SLACK_STARTUP_CHANNEL_ID` is set, the bot posts a startup message when it boots.
- The bot must already be a member of that channel.

## Slash Command

- `/read`
  - Re-processes a PDF in the current file thread.
  - Priority order:
    - previously misclassified files
    - files where summary generation was skipped/failed
    - files never processed by the bot
    - newest PDF fallback in that same thread
  - Run this command inside the thread where the PDF was posted.
- `/read FXXXXXXXX`
  - Forces processing for a specific Slack file ID.
  - If you run this in a thread, the file must belong to that thread.

## Quick Test

1. Start the bot:

```bash
npm run dev
```

2. In Slack, upload a PDF in a channel where the bot is present.
3. Verify the bot reacts (`👀` or `👋`) and posts a thread summary when available.
4. If a file was misclassified or skipped, run `/read` in that file's thread.
5. If needed, run `/read FXXXXXXXX` for a specific file ID.

## Notes

- Paper detection uses heuristic checks (sections like abstract/introduction/method/results/references).
- Paper classification can use a fast model (`OPENAI_CLASSIFIER_MODEL`, default `gpt-5-nano`) before summarization.
- For large PDFs, text is truncated before sending to the model.
- If the selected model is unavailable, the bot adds `👋` and does not post a summary.
- A polling fallback is enabled by default to catch newly uploaded PDFs even if Slack event delivery is delayed/misconfigured.
  - `SLACK_FILE_POLLING=false` disables polling fallback.
  - `SLACK_FILE_POLL_INTERVAL_MS=15000` controls polling interval (milliseconds).
