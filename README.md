<img src="https://raw.githubusercontent.com/tomgrin10/paseo-transcript-search/main/assets/icon.png" width="80" height="80" alt="Transcript Search icon">

# Transcript Search

[![npm version](https://img.shields.io/npm/v/paseo-transcript-search?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-transcript-search)
[![npm downloads](https://img.shields.io/npm/dm/paseo-transcript-search?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-transcript-search)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.14.0-8A63D2?style=for-the-badge)](https://paseo.sh/plugins/tomgrin10/transcript-search)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-transcript-search?style=for-the-badge&color=2563eb)](LICENSE)

Find something said in any past Paseo session, on every connected host. Type a few words and see which sessions said them, with the words marked; read the match in its conversation; open the session on its own host, or attach the excerpt to the session you're in. Active and archived sessions, Claude subagents, Codex and OpenCode included.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/transcript-search-hero-light.png">
  <img alt="Transcript Search: the search idempotency finds 7 sessions on Laptop and Build server, grouped Today and Yesterday, each with its matching lines and the word marked. The second line of Add exponential backoff to charge retries is selected, and the preview on the right shows it in its conversation: how the session started, the tool calls before it, the matched agent message, and Open session, Copy excerpt and Workspace" src="docs/media/transcript-search-hero.png">
</picture>

Screenshots use synthetic sessions on two hosts, Laptop and Build server.

## Install

Run on each host you want to search:

```sh
paseo plugin install npm:paseo-transcript-search
```

Or press Install on its [plugin page](https://paseo.sh/plugins/tomgrin10/transcript-search).

## Use

Open **Transcript Search** from the sidebar, choose **Search all session transcripts** from ⌘K / Ctrl+K, or type `/recall webhook retries` in any session, and start typing.

- **Words match in any order.** A session matches when it has every word you typed, in any order and any letter case, with the last word also matching as a prefix while you type. If no session has them all, sessions with any of the words are shown, and the status line says so.
- **Results are sessions**, each with up to three matching lines and every occurrence marked. Each one names its host. **Sort** only orders them: **Best match**, the default, ranks them by relevance; **Newest first** groups the same sessions by day. While you browse without a search, sessions are always newest first.
- **Read before you open.** Select a line and the preview shows it in its conversation: how the session started, the turns around it, tool calls as one line. On a phone it opens as a sheet.
- **Keyboard first.** ↑ and ↓ walk the matching lines across sessions and the preview follows, Enter opens the session on its host, Esc clears the search, `/` jumps back to the field. A double click opens too.
- **Archived sessions ask first.** Opening one offers **Restore and open**, and says that the conversation itself is unchanged.
- **Filters**: host, project, provider, label, date and status (active or archived). Inside the field, **Aa** matches case and **.\*** takes a regular expression. Both search for the exact text, so `webhook retry` must appear as written. Best match ranks by the index, which ignores case, so **Aa** is off under Best match, and choosing Best match turns off **.\***.
- **Recent searches** wait under an empty field. They stay on this device.
- **Helper agents are left out.** Sessions marked with `herald.role=summarizer`, such as Herald's summaries, stay out of history and search results. Other sessions remain visible. To include them, turn off **Hide helper agents** under **Settings → Plugins → Transcript Search → Display**.

![Typing idempotency, walking the matches with the arrow keys while the preview follows, then searching duplicate webhook and pressing Enter on the archived session it finds: the Restore this session? dialog](docs/media/transcript-search-flow.gif)

Every host answers on its own. The status line counts sessions per host, and a host that is offline, lacks the plugin or fails its search is named with what to do (Retry, or the install command to copy); the other hosts' results stay up.

![Three host problems as they appear under the search: Build server unreachable, Build server without Transcript Search with Copy install command, and Build server's search failing with Retry while Laptop's five sessions stay listed](docs/media/transcript-search-hosts.png)

### Attach a past conversation

In any session, press **+** in the message box and choose **Attach Past conversation**. Search what was said, pick a session, and it rides along with your next message: its title, workspace and host, the lines that matched in their turns (or how it started and its last turns), and how to read more. The list comes from the host the session runs on.

![The composer's + menu picker titled Attach a past conversation, searching idempotency, with five sessions each showing the matching words, and the attached Rotate push tokens on sign-in pill above the message box](docs/media/transcript-search-attach.png)

### For agents

With Paseo tools enabled, Claude and Codex sessions get two tools. Their calls show in the chat as one line each, and open to what they found or read.

| Tool | What it does |
| --- | --- |
| `transcript_search_conversations` | Searches this workspace's sessions (or the project's, or the whole host's) and returns the matching lines with each session's title, workspace and line numbers |
| `transcript_read_conversation` | Reads the turns around one of those lines, or how a session started and ended |

Neither restores, starts or messages a session.

![An agent's tool calls in the chat: Searched this project's past sessions for “idempotency key” · 3 found, opened to the three sessions with the marked lines, and Read “Verify Stripe webhook signatures” around line 9, opened to the turns around the line it found](docs/media/transcript-search-chat.png)

On a phone the filters scroll in one row and the preview opens as a sheet with the actions on top.

![Transcript Search at phone width: results for idempotency with marked lines, and the preview sheet for Add per-tenant rate limits with Open session, Copy and Workspace above the matched message](docs/media/transcript-search-mobile.png)

## How it works

Transcripts stay on their own hosts; only matching lines and short excerpts reach the app. Word searches, under either sort, use a SQLite FTS5 index built the first time you search. Until it is ready, or on a host without SQLite, the host's `grep` answers for the exact phrase instead, the status line says so, and results stay newest first. Case-sensitive and regex searches always use `grep` (Windows hosts need one, such as Git for Windows'), need no index and are listed newest first. When some hosts answer from the index and others from `grep`, the scores can't be compared, so the list stays newest first. A chat that switched provider part way (Paseo 0.19) is one session: both providers' transcripts are searched, and the preview opens the part that matched. Large histories are searched in batches of 2,000 sessions; timeouts and output limits are reported as incomplete results, never silently dropped. Excerpts are read from the transcript a few turns at a time, skipping lines too large to parse.

OpenCode keeps its sessions in a SQLite database rather than transcript files, so each OpenCode session is exported to a JSONL file when its transcript is searched, read or indexed, using either OpenCode's current tables or its legacy ones. Listing sessions only checks that they exist in the database. While the plugin is running, it reuses verified exports until SQLite reports a change. After a database write or plugin restart, it checks the stored rows again, including edits that kept the same timestamps. The export keeps the prompts, the assistant's replies and tool calls with their output, and leaves out reasoning and injected context.

Antigravity conversations are read from their JSONL logs, with the subagents each conversation invoked. The word index covers what you and the agents said; the model's reasoning is never shown as something an agent said.

**Settings → Plugins → Transcript Search → Display** hides the sidebar row (⌘K and `/recall` still work) and clears recent searches.

## Data and access

Paseo plugins run trusted, unsandboxed code on the daemon host. Transcript Search asks the Paseo daemon for its sessions, workspaces and projects, over a local connection of its own, and reads the providers' transcripts (`~/.claude/projects`, `~/.codex/sessions` and `archived_sessions`, Antigravity's `brain` logs under `~/.gemini/antigravity-cli` and `~/.gemini/antigravity` (or only `$ANTIGRAVITY_CLI_HOME`), and OpenCode's `opencode*.db` under `$OPENCODE_DATA_DIR/opencode`, `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`, or `$OPENCODE_DB`), read-only. Provider credentials in session records are dropped before anything leaves the host. By default it writes disposable caches under `$PASEO_HOME/plugin-data/agents-history/`: the search index, `search.sqlite`, and the OpenCode session exports in `opencode-cache/`. `PASEO_AGENTS_HISTORY_DB` overrides the index file path. Recent searches stay in the app on your device.

For Codex, the plugin reads `$PASEO_HOME/config.json` to find an absolute `agents.providers.codex.env.CODEX_HOME` path. It looks for active and archived threads there first, then checks the daemon's `CODEX_HOME` (default `~/.codex`) for older threads. If both locations contain the same thread, the provider's copy wins.

## Development

```sh
npm ci
npm run verify
paseo plugin install . --id transcript-search
paseo plugin reload transcript-search   # after changes
```

<!-- other-plugins:start (generated from paseo-plugin-kit's other-plugins/plugins.mjs) -->
## Other plugins

| | Plugin | What it does |
| --- | --- | --- |
| <a href="https://paseo.sh/plugins/tomgrin10/attach-secrets"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="32" height="32" alt=""></a> | [Attach Secrets](https://paseo.sh/plugins/tomgrin10/attach-secrets) | Give an agent a key or password without pasting it into the chat. |
| <a href="https://paseo.sh/plugins/tomgrin10/defer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-defer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Defer](https://paseo.sh/plugins/tomgrin10/defer) | Send a message to an agent later: after a delay, at a set time, or when your usage resets. |
| <a href="https://github.com/tomgrin10/paseo-dictation"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/assets/icon.png" width="32" height="32" alt=""></a> | [Dictation](https://github.com/tomgrin10/paseo-dictation) | Dictate with a local model, and never lose a recording. |
| <a href="https://paseo.sh/plugins/tomgrin10/follow-up"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="32" height="32" alt=""></a> | [Follow-up](https://paseo.sh/plugins/tomgrin10/follow-up) | Every agent, one inbox: what all your agents need from you, ranked. |
| <a href="https://paseo.sh/plugins/tomgrin10/switcher"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-switcher/main/assets/icon.png" width="32" height="32" alt=""></a> | [Navigator](https://paseo.sh/plugins/tomgrin10/switcher) | Back and forward through the workspaces, sessions and pages you visited. |
| <a href="https://paseo.sh/plugins/tomgrin10/send-to-paseo"><img src="https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/plugin/assets/icon.png" width="32" height="32" alt=""></a> | [Send to Paseo](https://paseo.sh/plugins/tomgrin10/send-to-paseo) | Start an agent on the GitHub or Graphite pull request you're looking at. |
| <a href="https://paseo.sh/plugins/tomgrin10/smart-session"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-smart-session/main/assets/icon.png" width="32" height="32" alt=""></a> | [Smart Session](https://paseo.sh/plugins/tomgrin10/smart-session) | See when your plan runs out, and let agents compact themselves at a safe point. |
| <a href="https://paseo.sh/plugins/tomgrin10/transfer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transfer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transfer](https://paseo.sh/plugins/tomgrin10/transfer) | Copy or move a workspace to another host, with its history and conversations. |
| <a href="https://paseo.sh/plugins/tomgrin10/vitals"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-vitals/main/assets/icon.png" width="32" height="32" alt=""></a> | [Vitals](https://paseo.sh/plugins/tomgrin10/vitals) | CPU, RAM and disk meters, and how much memory each agent uses. |
<!-- other-plugins:end -->

## License

[MIT](LICENSE). Adapted from [panrafal's agents-history](https://github.com/panrafal/paseo-plugins/tree/004c6a80c6aa8e76bb563694c3eee5c2c0b0466f/agents-history); the original attribution is preserved in the license.
