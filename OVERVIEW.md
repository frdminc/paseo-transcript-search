# Transcript Search

**Find something said in any past Paseo session, on every connected host.**

Type a few words and see which sessions said them, with the words marked. Read the match in its conversation, open
the session on its own host, or attach the excerpt to the session you're in. Active and archived sessions, Claude
subagents, Codex, OpenCode and Antigravity included.

## What it does

- **Every host at once.** Each connected host searches its own sessions in parallel. A host that is offline, lacks the
  plugin or fails is named with what to do; the other hosts' results stay up.
- **Results are sessions**, each with its matching lines and every occurrence marked. Sort by best match or newest
  first, and filter by host, project, provider, label, date and status. **Aa** matches case and **.\*** takes a regular
  expression.
- **Read before you open.** Select a line and the preview shows it in its conversation. Enter opens the session on its
  host; an archived session asks before it is restored.
- **Attach a past conversation.** **Attach Past conversation** in the composer's **+** menu searches this host's
  sessions and sends the chosen one's title and matching turns with your next message.
- **Tools for agents.** `transcript_search_conversations` searches the agent's workspace (or its project, or the whole
  host) and `transcript_read_conversation` reads the turns around a match. Set the agent label `plugin-tools/enabled`
  to `"false"` to turn them off.
- Open it from the sidebar, ⌘K / Ctrl+K, or `/recall <words>` in any session.

## What it never does on its own

It never restores, starts or messages a session: restoring an archived one asks you first, and the agent tools only
read. Transcripts stay on their own hosts; only matching lines and short excerpts reach the app, and provider
credentials in session records are dropped before anything leaves the host. It writes disposable caches under
`$PASEO_HOME/plugin-data/agents-history/` by default. `PASEO_AGENTS_HISTORY_DB` overrides the index file path.

## Requirements

Paseo 0.14 or newer, installed on each host you want to search. Word search uses a local SQLite index and falls back to
the host's `grep`; Windows hosts need a `grep`, such as Git for Windows'.
