# Transcript Search

Paseo 0.14.0 or newer. This is a trusted plugin with independent client and server entries.

- Keep contribution wiring in `index.client.tsx` and `index.server.ts`.
- `client/` contains React Native views; `server/` contains filesystem and search code; `shared/` contains contracts and pure view models safe in both bundles (and read by the tests).
- The search screen is `addScreen("search")` (`client/search-screen.tsx`, state in `client/search-state.ts`), opened by the `addSidebarHeaderItem` row, ⌘K and `/recall <words>` (screen param `q`). Results are sessions (`shared/results.ts`: grouping, keyboard cursor, no-result suggestions); every match is marked with `shared/highlight.ts`, which mirrors each engine's matching. Selecting a line previews it through `transcript-search.excerpt` (`server/excerpt.ts`): streamed, parse-capped, budgeted, and limited to the session's own transcript files by name (`transcriptFileName` in `server/transcripts.ts`). Keep a click a selection; opening is Enter, a double click or the preview's button.
- `client/kit.tsx`, `client/theme.ts` and `client/motion.tsx` are the plugin family's shared kit (Follow-up, Defer, Smart Session). Accent green is for primary buttons and switches only; amber means a host needs the user; marks are foreground ink on a faint wash (`markStyle`).
- `addAttachmentSource` (**Past conversation**) calls `transcript-search.attach-search` on the composer's own host (`server/attach.ts`). Paseo's picker filters the returned rows again by the typed text, so a row's subtitle must contain the match; the identifier stays empty because the picker prints it before the title.
- **Attach to <session>** (Paseo 0.16): `/recall` passes screen params `from` (agent id) and `fromTitle`. The preview fills that session's composer, or the focused one, through `client.composers(selector)` (`client/attach-target.ts`), using `transcript-search.attach-item` (`attachItemFor` in `server/attach.ts`, the same item the + menu builds) on the result's host. There is no target on 0.15, or when nothing resolves; Copy stays the 0.15 path.
  - A plugin screen gets no provider for the host's state or composer hooks (`useAgent`, `useComposers`, …). They throw, and on 0.16 that blanked the screen. Reach host state from the screen through plain `client` calls, guarded with try/catch, or through screen params. `test/attach-target.test.mjs` fails on any of those hooks in `client/`.
  - On the client, `SessionResult.key` and `result.agent.id` are host-scoped (`["host","id"]`). RPCs take the raw id: unwrap it with `sourceKey(key).id` (`attachRequest` in `shared/results.ts`). A scoped id finds no session on the server.
- The agent search tool answers any query with a word in it from the index's contentless `lines` table (`server/phrase-search.ts`), which covers every classified line, tool output included. A candidate is read back from its file at the stored byte offset and kept only when the literal phrase is there (case-insensitive, any whitespace run matches any other). Bytes the index has not reached are scanned directly, newest session first, inside a time budget; what is left is reported (`incomplete`, `unscannedBytes`), never dropped silently or turned into an error. Grep stays the path for a Node without SQLite and for punctuation-only queries, and a timed-out grep returns the hits it found.
- Agent tools (`server/native-tools.ts`): `transcript_search_conversations` and `transcript_read_conversation`, injected through `agent.session_open`. Their chat rows are `client/chat.tsx` with the parsing in `shared/chat.ts`; match tool names by suffix (`mcp__paseo__…`, `paseo.…`).
- Runtime dependencies come from Paseo; install only development dependencies.
- All session records and transcripts remain on the daemon host. Never commit them, credentials, indexes, logs, daemon configuration, or local machine paths.
- Preserve the MIT attribution for the agents-history code from panrafal.
- The sidebar setting lives in the host's native installation-scoped settings; hiding the sidebar row must keep the screen, Command Center and `/recall`.
- The grep and FTS5 engines, their limits, batching and the index schema are behaviour, not presentation: UI work must not change them. Presentation-only clean-up (for example Codex's JSON envelope around shell output) belongs in `shared/snippet-text.ts`, not in `server/snippets.ts`, whose classifier also feeds the index.
- Search every selected session in bounded batches. Do not silently restore the old 2,000-session cutoff.
- Session records may have a null persistence value; include them as unavailable rather than dropping them from history.
- Sessions, workspaces and projects come from the daemon (`server/daemon.ts`), never from files under `$PASEO_HOME`: Paseo 0.23 moved those records into its database. A list that fails or stops early throws; never turn it into an empty one. Background work uses the entry's own client (`server.paseo`, 0.23), because a call's client closes with the call.
- **A session missing from the list is not proof that it was deleted.** Paseo leaves out chats without a project, and hides the files of a chat whose provider is off. The sync refuses an empty list, and drops a file's rows only when the transcript is gone from disk or the chat went on in another session of the same provider. `test/daemon-records.test.mjs` holds this for 0.22.4 and 0.23.0.
- Paseo tells plugins only the session a chat is on now. The files from before a provider switch are remembered from the index (`filesBeforeSwitch` in `server/transcripts.ts`); parse every file with `TranscriptFile.provider`, never the record's current provider.
- Build the optional SQLite index only when ranked search or the agent search tool requests it. Plain-word queries ask for ranked search under either sort (the sort only orders: `matchSettings` and `ranksByScore` in `shared/`); regex and Match case grep and require no index.
- Release intervals, registrations, subprocesses, and the SQLite handle during cleanup. Never restart the Paseo daemon to load changes; reload only this plugin.
- Verify with `npm ci`, `npm run verify`, `npm pack --dry-run`, a plugin reload, RPC probes, and desktop/mobile UI checks (1440 and 390, light and dark, two hosts, plus an offline host, a host without the plugin and a failing search). The tests must use isolated provider and Paseo data directories.

## Automated npm releases

- The public install command is `paseo plugin install paseo-transcript-search`. Keep it in the README and keep Other plugins as its final section.
- Release permission (Tom, 2026-12-08: "Please don't release minor version before me approving the release notes in an rc" / "patch versions are fine, I trust you"). Features and fixes ship as betas (`X.Y.Z-beta.N`, npm `beta` tag) by default; betas need no ask. A minor or major stable (`X.Y.0`, npm `latest`) ships only after an rc (`X.Y.0-rc.N`) carried its final curated notes, was installed, and Tom approved those notes: cut the rc, install it, tell him, and wait. His OK naming the version is not enough on its own; never infer it from a plan. A patch (fixes only) needs no per-version ask: beta first, then tell Tom it shipped. A hotfix is a patch too and needs no ask either (Tom, 2026-12-05: "If it's not that hard I give you perms to release a patch by yourself"); it may skip its own beta when the fixed code already ran live in a beta. Tell Tom after it ships.
- Update package.json and package-lock.json together for a release. Tag the exact clean main commit as vX.Y.Z (or vX.Y.Z-beta.N) and push the tag.
- **Betas.** The publish workflow puts it on npm's `beta` dist-tag and marks the GitHub release a prerelease (see Release notes and channels). Install with `paseo plugin update transcript-search --version X.Y.Z-beta.N` (the plugin id, not the package name).
- .github/workflows/publish-npm.yml validates the tag, runs verification and package inspection, and publishes with npm Trusted Publishing through GitHub OIDC. Do not publish manually.
- Keep npm publisher permissions scoped to tomgrin10/paseo-transcript-search and publish-npm.yml. No long-lived npm token is needed in GitHub.
- Wait for the workflow and registry integrity check before creating a GitHub release or updating an installed copy. Test the bare package-name installer in an isolated Paseo home; never restart the user's daemon.

**After every stable, update the plugin's listing.** As soon as npm's `latest` shows the new stable (never a beta or an rc), open a PR on [getpaseo/plugins](https://github.com/getpaseo/plugins) titled `Bump tomgrin10/transcript-search to X.Y.Z`. Don't wait for the registry's bump bot. In `plugins/tomgrin10/transcript-search.json`, repin the artifact (version, `resolved` and `integrity` from npm), set `repository.commit` to the commit `vX.Y.Z` points to and `reviewedAt` to now. Replace the previous release's review evidence: rewrite every `passed` entry that names the old version (the `integrity` summary at least) for the new tarball, and point `review.reviewUrl` at the new PR once it is open (a second commit on the same branch). Then compare the old and new npm tarballs and update the `review` block to match what the new version does: a `changes` entry, plus every capability, note or dependency entry the release widens ([REVIEW.md](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)). Never understate it. Run `npm run validate -- --changed --online` there, open the PR, and never merge it or nudge the maintainers. If the icon, name, description or screenshots changed, check that https://paseo.sh/plugins/tomgrin10/transcript-search shows the new ones too.

## Release notes and channels

Publishing runs paseo-plugin-kit's reusable workflow (`.github/workflows/publish-npm.yml` calls `tomgrin10/paseo-plugin-kit/.github/workflows/publish-npm.yml@vX`). It uses the `paseo-kit` bin from the `paseo-plugin-kit` devDependency. Bump the workflow tag and the devDependency together.

- **Channels.** A version with a prerelease part (`X.Y.Z-beta.N`, `-rc.N`) publishes to npm's `beta` dist-tag and is a GitHub prerelease. A stable version publishes to `latest`. After publishing, on the retry path too, `paseo-kit check-dist-tag` fails the run if the dist-tag is wrong or a prerelease is `latest`.
- **Betas** get generated notes: the titles of the PRs merged since the previous tag, grouped `feat` → New, `fix` → Fixed, anything else user-visible → Improved. `docs`, `chore`, `ci`, `test`, `refactor` and `build` PRs, bots and merge lines are dropped. So write PR titles as a sentence a user can read: `fix: remember which Follow-up plugin id answered`. No PR numbers, no em dashes.
- **Stable and rc** need curated notes: add `release-notes/<version>.md` (an rc uses its final version's file) before tagging. Start with one summary sentence, then `### New`, `### Improved` and `### Fixed` with plain-words bullets, grouped by what the user gets and merged across every beta since the last stable, omitting empty groups. `paseo-kit release-notes --check <tag>` fails such a tag before anything is published.
- The workflow creates the GitHub release, or updates an existing one, with that body. Preview it with `npx paseo-kit release-notes <tag>`. In-app What's new popups stay major-only; this is GitHub only.

## Public repo: no real identifiers

This repository is public, and so is everything built from it: npm packages, release files, PR and issue text. A name that lands in a commit stays in git history and in every published package, and removing it later takes a history rewrite, npm unpublishes and GitHub Support. Keep real-world identifiers out of everything you write here.

- **Never write** the developer's employer or its domain, GitHub org or repo names, Slack or Linear workspace URLs, cloud project, service, registry or deploy-label names, customer names, colleagues' GitHub logins, work email addresses, real machine hostnames, or absolute home paths. This covers code, defaults, tests, fixtures, docs, screenshots, commit messages, PR titles and descriptions, review replies and issues.
- **Use fictional stand-ins:** org `example`, repo `example/app`, project `acme`, host `dev-box`, email `alice@example.com`, path `/home/user`. Ticket keys such as `ABC-123` and first names on their own are fine.
- **Machine-specific values live on the machine.** Which services to watch, who reviews, local paths: read them from local settings. Never ship them as defaults in the code.
- **Output from real data stays local.** Logs, sample results and screenshots from a run on the developer's real setup don't go into a commit or PR as-is. Describe them, or swap every real value for a fictional one first.
- **Commit only source.** Never commit symlinks, `node_modules`, or anything that points into the local machine. Before every commit, read `git diff --cached` for absolute paths and real names.
- **Found one already in the repo?** Fix it in a commit whose message doesn't quote the value (for example "replace a real name with a fictional one"), and tell the developer so they can decide whether history and npm need cleaning too.

- Index-status queries and host-identity retries pause while the app is hidden. Web document visibility lives in `client/web.ts`; `client/use-app-visible.ts` handles native AppState and releases listeners when a screen or installation unmounts.

- Display settings use the kit subscription feed, with a one-minute read only while unavailable. Release the feed on unload. Vendored settings-feed modules must match the pinned kit; edit the kit first.

## Screenshots

Screenshots live in one place, so nobody has to hunt for them and nothing stray ships in the package.

- **README and listing images** (cover, plugin page media, release-note images): `docs/media/`, shipped in the package.
- **Every other screenshot** (PR evidence, before/after pairs, review renders): `docs/screenshots/<topic>/`, not in
  package.json `files`. Never `docs/pr/`, `docs/evidence/`, `.github/pr-media/` or a new folder per feature.
- Both use synthetic data only (see above).
