# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [0.5.0-jack.29] - 2026-11-29

### Fixed
- Raise Antigravity cold session warm-up timeout from 15s to 24s (below Sphere 30s relay timeout with 3s interrupt budget) and recover warm-ups that complete naturally right at the deadline (`already_terminal` / `succeeded`) instead of dropping the user turn.

## [0.5.0-jack.28] - 2026-11-29

### Added
- Antigravity capability discovery (`readAntigravity`): scans `~/.gemini/config/plugins/*/plugin.json`, plugin-local MCP configs, `~/.gemini/antigravity/mcp_config.json`, `~/.gemini/config/mcp_config.json`, plugin enabled state, and Antigravity skills.
- Expanded host CLI registry (`gog`, `lin`, `wrangler`, `cf`, `vercel`, `stripe`, `flyctl`, `hcloud`, `agy`, `pi`, `hermes`, `kimi`), service keywords (`cloudflare`, `vercel`, `stripe`, `hetzner`, `fly`, `gbrain`, `memory`, `mail`), and normalized `instanceId` on MCP/plugin rows.

## [0.5.0-jack.27] - 2026-11-28

### Fixed

- KRA-10869: Verify T3's `freshProviderContext` receipt on cold Antigravity warm-up turns (`waitForAntigravityWarmup`, fail-closed) and propagate the verified fresh-context receipt (`freshProviderContext: true`, `nativeContextGeneration: input.turnCommandId`) in `turnResult()` for the paired real user turn on both `originate()` and `continue()` (fixing `"Paired Talk has no matching fresh native context receipt"` on real production Local · Antigravity turns with Jack MCP tools).

## [0.5.0-jack.26] - 2026-11-27

### Changed

- KRA-10869: Replaced the Antigravity stdio MCP bridge (`src/antigravity-mcp-bridge.mjs` + `.jack-antigravity-servers.json`) with a hardened in-process loopback Streamable-HTTP proxy (`src/antigravity-mcp-proxy.mjs`, bound strictly to `127.0.0.1:0` with `Host` DNS-rebinding defense, `Origin` CSRF rejection, constant-time per-route Bearer auth, bounded timeouts/sizes/concurrency, single-flight upstream session rotation, and immediate in-flight revocation on `clearWorkspace`/`close`). Works inside packaged macOS Electron Desktop (`runAsNode: false`, `onlyLoadAppFromAsar: true`) with zero external Node dependency and zero Jack per-turn tokens written to disk.

## [0.5.0-jack.25] - 2026-11-27

### Added

- KRA-10869: Local · Antigravity Jack MCP tools promoted to default (`BOT_CONNECTOR_PROVIDERS` now includes `antigravity`), with 1-time cold-session warm-up, `thread-events` filtering, and T3 V2 live provider-thread detection.

## [0.5.0-jack.24] - 2026-11-27

### Fixed

- T3 Code project observability (`bridge.mjs`): prefer the human-readable Bot thread title (e.g. `Jack · Code Builder`) over opaque UUID / 32-hex scratch-folder basenames when originating or continuing Agent Jack Local Bot sessions in T3 Code, and best-effort upgrade legacy opaque-titled Bot projects via `project.meta.update` without ever overwriting user-chosen custom titles or normal repository folder names (PR #44).

## [0.5.0-jack.23] - 2026-11-26

### Fixed

- Local · Codex (`codexHomeAllowed`): stock T3 Code `0.1.11` omits `providerInstances.codex` from `getSettings()` when the built-in Codex provider uses unmodified defaults. Tentacles now treats an omitted `providerInstances.codex` under a valid `providerInstances` object as default `{}` and runs all Codex home, legacy `providers.codex`, `service.env`, and launch-argument checks identically before resolving `~/.codex`, while keeping Row 17 fail-closed for unreadable or malformed settings.
- `thread-events` journals an unsafe upstream message id (longer than 128 characters or outside `[A-Za-z0-9._:-]`, seen on Antigravity) under the same `t3v2-sha256:` digest that `turn-result` reports as `assistantMessageId`, so Jack links the reply it already filed instead of importing it twice. A message already journaled under its raw id keeps it (PR #86).
- An idempotent `originate` that finds the bridge ledger lock held now waits up to 20 s (below Sphere's 30 s relay wait) instead of failing at once with `Bridge state is busy`, so two Bots starting a Local Talk at the same moment both start (PR #85).

## [0.5.0-jack.22] - 2026-11-23

### Fixed

- KRA-11030: recognize Antigravity's `thought_level` option across T3 v2 native turn results (`EFFORT_OPTION_IDS`), outbound pairer seats projection (`EFFORT_KEYS`), and model selection (`budgetOptionId` for non-alias Antigravity models) so Antigravity thinking levels are forwarded and strictly attested without loosening effort validation.
- KRA-10939, KRA-10940: isolate remote turns and thread/artifact reads in the outbound pairer to Bot workspaces (with repeatable owner-local `--allow-workspace` / `TENTACLES_ALLOWED_WORKSPACES` canonical real-directory allowlist in `tentacles pair`), enforcing workspace scope before `continueImpl`, `existingMessage`, or retained selection pins so private threads never leak `projectId` or model errors.
- KRA-10941: content-address thread-event artifacts by SHA-256, skip no-op journal rewrites, and run oversized/legacy journal migration and atomic rewrite under `acquirePairStateLock`.

## [0.5.0-jack.21] - 2026-11-21

In short: this release makes Jack tools on Local · Codex safe against the owner's own Codex setup, and builds the roads for four more labs, which stay off by default. Turns without Jack tools, and Bots on Local · Claude Code, work as before.

What is new:
- Local · Codex: before a Bot turn with Jack tools, Tentacles now checks the Codex config that T3's Codex loads, wherever Tentacles can see it: the Codex home, `/etc/codex/config.toml` and `managed_config.toml`, a `.codex/config.toml` in any folder above the Bot workspace, and T3's Codex launch arguments (see "still cannot see" below). If one of them already has a server named like one of the Bot's tools (for example `jack`), the turn refuses, because Codex would mix the owner's server into the Bot's. Nothing is stopped or written first, and each refusal names the file to fix.
- The Codex home is now a closed allow-list. Tentacles uses a Codex home only where it has proven it is the same home T3 Code 0.1.11 hands Codex. The full table is in the README, "Local · Codex home". Every other setup refuses, including a T3 shadow home (the Codex "shadow home" setting).
- Local · Grok, Local · OpenCode 2, Local · Cursor and Local · Antigravity: the roads for Jack tools are built, but no real Agent Jack Talk has proven them yet. They stay off unless `TENTACLES_JACK_TOOLS_TRY` names them. Several review fixes on these roads are in this release.
- Local · Antigravity: `doctor --responds` tells a spent Google quota from a working reply, and the reset time it shows is read strictly.
- A Bot list for a lab that cannot use Jack tools on Local yet refuses with one plain line: run this Bot on Server.
- Every refusal on this computer is logged with a typed code and its fix (`rpc.refused` in the Tentacles log).

Who sees a new refusal after updating: only an owner who runs a Local · Codex Bot with Jack tools, and whose T3 Codex settings fall outside the proven rows. In plain words, that is when:
- a shadow home is set;
- the Codex home starts with `~` (in the CODEX_HOME path field, in a `CODEX_HOME` environment entry, or the managed default), and T3's `service.env` sets `HOME`;
- the CODEX_HOME path field is blank, and a `CODEX_HOME` environment entry is hidden (sensitive or redacted), blank, empty, padded with spaces, relative, or `~user`;
- the field is blank, and the home would come from a `HOME` environment entry, or from `CODEX_HOME` or `HOME` in T3's `service.env`;
- the field holds a relative or `~user` path;
- an environment name differs from `CODEX_HOME` or `HOME` only in case;
- T3's settings or `service.env` cannot be read, or only the old `providers.codex.homePath` setting is set.

The one step that clears all of these: in T3's Codex settings, put the absolute path of the Codex home folder into the CODEX_HOME path field, leave the shadow home field blank, then send again. Today's Agent Jack shows such a refusal as the computer being unavailable. The fix is named in the Tentacles log, and it reaches the Talk once Agent Jack and Sphere ask for refusal codes (KRA-10870). The other new Codex refusals above (a server named like a Bot's tool, a launch-argument override) name their own fix.

What Tentacles still cannot see: T3's process environment outside `service.env`, Codex's macOS MDM managed config, Codex's cloud-managed config, the Codex binary, and a T3 base dir that is neither `TENTACLES_T3_HOME` nor `T3CODE_HOME` (nor the default `~/.t3`).

### Added

- KRA-10869 (unproven: needs a real turn; opt-in): the road for Jack tools on Local · Antigravity. Official T3 starts one `antigravity acp` per thread, with cwd = the thread folder, and passes only its own `t3-code` server. With `TENTACLES_JACK_TOOLS_TRY=antigravity` set for Tentacles, an Antigravity Bot turn writes `.agents/plugins/jack-tools/plugin.json` and `mcp_config.json` (0600, `url` plus the `Authorization` header for Jack-hosted entries) into the Bot workspace, in real directories checked before the stop, plus a 0600 `.jack-antigravity-mcp` sha256 marker. A plugin there that Tentacles did not write (no matching marker, edited since, or a link) refuses before the stop with "This Bot workspace has a .agents/plugins/jack-tools plugin that Tentacles did not write; remove that folder, then send again" (`bot_connectors.bot_folder`). With the switch unset, or on any other lab's turn, these files are never read or written. T3's shared Antigravity profile is never written. A plugin written in an opt-in run stays in the Bot workspace after the switch is unset and across no-list turns, and later Antigravity Bot turns keep loading it: its Jack tokens have expired, but the Microsoft Learn server needs none and still works. To remove it, delete `.agents/plugins/jack-tools` and `.jack-antigravity-mcp` from the Bot workspace (or send one opt-in turn with an empty list, which empties its servers). A Bot workspace inside a git repository (a `.git` in it or any parent) refuses with "This Bot workspace is inside a git repository, where Antigravity reads the repository's own .agents plugins; run this Bot on Server to use Jack tools" (`bot_connectors.lab_not_covered`), because Antigravity also reads customizations up to the repository root. A `jack-tools` folder holding anything besides `plugin.json` and `mcp_config.json` refuses as not Tentacles', whatever the marker says. Open risk, still unproven until a signed-in turn: the runtime text says both that a plugin's MCP config is active "when the plugin is enabled", with enablement recorded in the profile `config.json`, and that "most discovered plugins are enabled by default" and "a plugin with no entry falls back to its plugin.json declaration". So the workspace plugin should load, but no real turn has shown it. Writing the profile is outside the Bot workspace and is not done.
- KRA-10869 and KRA-10891 (B3 P3s on #115, #109, #114, #111, #113 and #116):
  - An old one-line Grok marker (no recorded home) is removed through T3's settings only. If the settings call fails, the marker stays and ~/.grok is never guessed.
  - When the marker records another Grok home than the one T3 now names (GROK_HOME moved), a Grok tools turn first removes Tentacles' table from the recorded home. If that throws, the turn refuses before the stop with that error and the marker stays.
  - With `TENTACLES_JACK_TOOLS_TRY=opencode`, an `opencode.json` that Tentacles did not write (no matching 0600 `.jack-opencode-mcp` sha256 marker, edited since, or a link) refuses before the stop with "This Bot workspace has an opencode.json that Tentacles did not write; remove it, then send again" (`bot_connectors.bot_folder`) and keeps its bytes. One from an earlier opt-in build refuses once; delete it.
  - Antigravity (`doctor --responds`, model ids): only a usage-limit reply changes the probe outcome; the 1.5.13 quota sentence counts as a leading sentence; the reset-time reader rejects impossible offsets, days and zero counts and anything after the time and its zone but the end, punctuation, or "today" or "tomorrow" followed by either (B3 P3-1/P3-2 on #117, both reviews); an old effort id maps only when the base model's `thought_level` descriptor offers the level. The entries above say the same.
  - Cursor: the entry above now says which git setups the check does not see.
  - Antigravity road: one shared `.git` ancestor check for Cursor, Grok and Antigravity (Cursor and Grok unchanged); Antigravity now refuses inside a git repository and never adopts an owner's `jack-tools` folder; its entry above says how a written plugin outlives the switch and how to remove it. The README names all four unproven roads and their switch words.
  - Codex server names (KRA-10891): the owner's `config.toml` is now read in one character pass that tracks comments, all four string kinds (at a multi-line string's closing delimiter up to two more of the same quote belong to the content) and the nesting of open arrays and inline tables. Only a line that starts outside all of them counts as a header or a key, so a `[` line inside a multi-line string or a multi-line array no longer hides a real clash after it (for example an owner's `mcp_servers.jack.bearer_token_env_var` after `developer_instructions = """…[x]…"""`), and the Bot's turn refuses instead of merging into the owner's `jack`. A file that ends inside a string or an open value, or closes a bracket it never opened, is not TOML: the turn refuses with the servers-form text and nothing is appended to the owner's file. An escaped root key (`["\u006dcp_servers".jack]`, `"\u006dcp_servers".jack.command`) refuses with the servers-form text and `bot_connectors.codex_servers`. The doctor reads exactly the size `fstat` reports, so a link to a device such as `/dev/zero` is never read.
  - B3 P3s on #117: a disagreeing `thought_level` refuses before the evidence gate; a `GROK_HOME` with a trailing slash equals the home a marker records, so a Grok tools turn no longer rewrites the owner's `trusted_folders.toml` every turn; a test pins the instance half of the OpenCode gate.
  - Codex launch arguments (B3 P2-1 on #117, second review): T3 starts Codex as `codex app-server -c thread_unload_delay_secs=0 <launch arguments>`, and a `-c` there is a config layer above the Bot's project file. On a Codex Bot turn with a server list, Tentacles now reads T3's Codex "Launch arguments" (`providerInstances.codex.config.launchArgs`, or the legacy `providers.codex.launchArgs`) and every `T3CODE_CODEX_LAUNCH_ARGS` entry in that instance's environment from the settings it already fetches for the Codex home, before the stop and before any write. It splits them as T3 does and finds every config override (`-c <v>`, `-c<v>`, `-c=<v>`, `--config <v>`, `--config=<v>`). An override passes only when its key (the text before the first `=`) is a plain bare dotted key (letters, digits, `_`, `-` and dots; no quote, backslash or space) whose first segment is not `mcp_servers`. Anything else, launch arguments with a quote left open, or an environment entry whose value T3 hides, refuses the turn with "T3's Codex launch arguments carry a config override Tentacles cannot check (any mcp_servers key, a quoted or spaced key, an unclosed quote, or a hidden launch-argument entry); move server definitions from T3's Codex launch arguments into the Codex config file, then send again" (`bot_connectors.codex_launch_args`; no rename advice, since a renamed `mcp_servers` override refuses again). No value is named. The test table records what codex-cli 0.169.0 did with each override (throwaway homes, `mcp get jack` only, no turn); quoted, spaced and escaped keys that Codex does not map to `jack` still refuse. With no server list, or on another lab, none of this is read. When T3's settings cannot be read, the turn refuses with `bot_connectors.codex_home_field` (Codex home table, row 17). A `T3CODE_CODEX_LAUNCH_ARGS` in T3's `service.env` is checked the same way (next entry). Still not seen: a `T3CODE_CODEX_LAUNCH_ARGS` in the rest of T3's own process environment.
  - The Codex turn now reads the owner's `config.toml` with the same bounded, regular-file-only read the doctor uses (at most 1 MiB, never a FIFO or a device); anything else refuses with the servers-form text.
  - Every place stock T3 0.1.11 decides what Codex loads (B3 third review of #117; the PR body has the full table):
    - Codex home (KRA-10891, fifth review of #117): the home is now an allow-list. A Codex Bot turn with a server list passes only in an "equal to T3" row of the closed table below, each proven with codex-cli 0.169.0; every other setup refuses before the stop with "T3 sets the Codex home in a way Tentacles has not proven equal to its own (for example a ~ home with HOME in T3's service.env, a hidden, blank or relative CODEX_HOME, or unreadable settings); put the absolute path of the Codex home folder into the CODEX_HOME path field of T3's Codex settings and leave the shadow home field blank, then send again" (`bot_connectors.codex_home_field`). The name check and the trust table use exactly that home; the doctor keeps its own reading. This corrects the earlier text: a `HOME` in T3's `service.env` was handled only with the field blank and no `CODEX_HOME`; it moves every `~` home, so a `~` field, a `~` `CODEX_HOME` and managed mode with a blank field now refuse when it is set (B3 P2-1). A whitespace-only last `CODEX_HOME`, where T3 hands Codex a folder named `" "` in its working folder, refuses too (B3 P2-2). Turns without a server list, and other labs, read nothing new.
    - T3's `service.env` is found as `src/cli` and `src/t3-auth` find T3's base dir: under `TENTACLES_T3_HOME`, else `T3CODE_HOME`, else `~/.t3` (B3 P3-3). It is read on that turn only, bounded to 64 KiB; one that is not a small regular file, or cannot be read for any reason but being absent, refuses (row 16).
    - Every Codex layer read (the home `config.toml`, both `/etc/codex` files, each `.codex/config.toml` above the Bot workspace, `service.env`) now turns any error but "absent" (EACCES, ENOTDIR, …) into that layer's own fixed refusal instead of `unknown` (B3 P3-1). The launch-argument text now also names a hidden launch-argument entry, and its fix names T3's Codex settings or T3's `service.env` (B3 P3-2).
    - Codex's system layers `/etc/codex/config.toml` and `/etc/codex/managed_config.toml`, which codex-cli 0.169.0 loads on every start, get the same server-name check; a Bot-named server there refuses with "A system Codex config file … has a server named like one of this Bot's Jack tools, or one Tentacles cannot read, and Codex would merge it into the Bot's; remove that server there, then send again" (`bot_connectors.codex_system_servers`).
    - Folders above the Bot workspace: in a trusted project (a trusted git root, or Codex's `project_root_markers`), codex-cli 0.169.0 merges every `.codex/config.toml` from the project root down to the folder into the Bot's file. Every folder above the Bot workspace now gets the server-name check; a Bot-named, inline, unreadable or non-TOML file there refuses with "A .codex/config.toml in a folder above this Bot workspace has a server named like one of this Bot's Jack tools, …; remove that server there, then send again" (`bot_connectors.codex_project_servers`).
    - The two closed tables (also in the README, Local · Codex home):

      Table 2, the Codex home (closed). "svc" is T3's `service.env`; "field" is the CODEX_HOME path field, trimmed as T3's schema trims it; "env" is the Codex instance's environment list. T3's `~` is T3's own `$HOME`, which a `HOME` in svc moves. Rows 16, 17, 19 and 20 are checked first, then row 1, then row 15, then the rest. Every refusal is `bot_connectors.codex_home_field`, with one fix: put the absolute path of the Codex home into the CODEX_HOME path field of T3's Codex settings and leave the shadow home field blank, then send again.

      | # | Input | Home T3 0.1.11 uses | Tentacles |
      |---|---|---|---|
      | 1 | field absolute (any mode, any env, any svc) | the field | equal to T3: the field |
      | 2 | field `~` or `~/x`, no `HOME` in svc | T3 `$HOME` based | equal to T3: expanded with Tentacles' home |
      | 3 | field `~` or `~/x`, `HOME` in svc | svc HOME based | refuses |
      | 4 | managed mode, field blank, no `HOME` in svc | `$HOME/.codex` | equal to T3: `~/.codex` |
      | 5 | managed mode, field blank, `HOME` in svc | svc HOME `/.codex` | refuses |
      | 6 | direct, field blank, every `CODEX_HOME` entry readable, the last absolute and equal to its trim | that path | equal to T3: that path |
      | 7 | as 6, but the last is `~` or `~/x`, no `HOME` in svc | T3 `$HOME` based | equal to T3: expanded |
      | 8 | as 7, `HOME` in svc | svc HOME based | refuses |
      | 9 | direct, field blank, a hidden (sensitive, redacted or not text) `CODEX_HOME` entry | unknown | refuses |
      | 10 | direct, field blank, the last `CODEX_HOME` whitespace only, padded, relative, `~\x` or `~user/x` | `<T3 cwd>/…` or other | refuses |
      | 11 | direct, field blank, the last `CODEX_HOME` exactly `""` | `$HOME/.codex` | refuses (equal, but not needed) |
      | 12 | direct, field blank, no `CODEX_HOME` entry, no `HOME` entry, no `CODEX_HOME`/`HOME` in svc | `$HOME/.codex` | equal to T3: `~/.codex` |
      | 13 | direct, field blank, no `CODEX_HOME` entry, a `HOME` entry | env HOME `/.codex` | refuses |
      | 14 | direct, field blank, no instance `CODEX_HOME`, `CODEX_HOME` or `HOME` in svc | svc based | refuses |
      | 15 | an entry or svc name equal to `CODEX_HOME` or `HOME` only when case is ignored | ignored on macOS/Linux, used on Windows | refuses |
      | 16 | svc not a small regular file, or unreadable for any reason but "absent" | unknown | refuses |
      | 17 | the settings call fails, or `providerInstances.codex` (its `config`, `environment` or `homePath`) has another shape | unknown | refuses |
      | 18 | field relative, `~user/x` or `~\x` | `<T3 cwd>/…` or other | refuses |
      | 19 | no instance field, but a legacy `providers.codex.homePath` that is set | unknown | refuses |
      | 20 | shadow home set (`config.shadowHomePath` not a blank string; T3's auth overlay, any mode) | the shadow home | refuses |

      Table 1, every input stock T3 0.1.11 uses to build the Codex child:

      | # | Input | Tentacles |
      |---|---|---|
      | 1 | the CODEX_HOME path field | Table 2 rows 1-3, 18: equal to T3 or refuses |
      | 2 | instance env `CODEX_HOME`, field blank, direct | Table 2 rows 6-11: equal to T3 or refuses |
      | 3 | instance env `HOME`, field blank | Table 2 row 13: refuses |
      | 4 | shadow home | Table 2 row 20: refuses |
      | 5 | managed mode | Table 2 rows 4-5: equal to T3 or refuses |
      | 6 | the Launch arguments setting | equal to T3 when every override is a plain key outside `mcp_servers`; else refuses (`codex_launch_args`) |
      | 7 | instance env `T3CODE_CODEX_LAUNCH_ARGS` | as 6; a hidden entry refuses |
      | 8 | T3's own fixed arguments | equal to T3 (harmless by code) |
      | 9 | other instance env entries | equal to T3 (names only, harmless) |
      | 10 | `<home>/.env` | equal to T3 (harmless: it sets no server) |
      | 11 | the binary path | not seen; any program the owner chooses |
      | 12 | the working folder and the folders above it | equal to T3, or refuses a Bot-named, inline or unreadable server (`codex_project_servers`) |
      | 13 | the home trust table | equal to T3: Tentacles writes exact-folder trust only |
      | 14 | T3's `service.env` | Table 2 rows 3, 5, 8, 14-16; `T3CODE_CODEX_LAUNCH_ARGS` there as 6 |
      | 15 | the rest of T3's process environment | not seen |
      | 16 | `/etc/codex/config.toml` | equal to T3, or refuses a Bot-named or unreadable server (`codex_system_servers`) |
      | 17 | `/etc/codex/managed_config.toml` | as 16 |
      | 18 | `/etc/codex/requirements.toml` | equal to T3: not read; it can disable a Bot server, never add or change one |
      | 19 | macOS MDM managed config | not seen |
      | 20 | Codex cloud-managed config | not seen |
      | 21 | profiles | equal to T3 (Codex rejects them) |

      Not seen: T3's process environment outside `service.env`, Codex's macOS MDM managed config, Codex's cloud-managed config, the Codex binary, and a T3 base dir that is neither `TENTACLES_T3_HOME` nor `T3CODE_HOME` (nor the default `~/.t3`).
- KRA-10869 (unproven: needs a real turn; opt-in): the road for Jack tools on Local · Cursor. Official T3 runs Cursor in process through its bundled `@cursor/sdk`. T3's own adapter adds the `project` setting source only on a full-access turn with no approval policy or sandbox, which a Jack Local Talk is, and the SDK's local loader then reads `<project>/.cursor/mcp.json` with MCP approvals ignored. With `TENTACLES_JACK_TOOLS_TRY=cursor` set for Tentacles, a Cursor Bot turn writes its list to `.cursor/mcp.json` in the Bot workspace (0600, in a real `.cursor` directory) as HTTP servers with the `Authorization` header for Jack-hosted entries, plus a 0600 marker `.jack-cursor-mcp` holding the sha256 of that file. An empty list writes `{"mcpServers":{}}`. Before the stop, a Cursor turn refuses: a `.cursor` that is a link, a file or a dangling link; a `.cursor/mcp.json` that is a folder or a link; any `.cursor/mcp.json` whose bytes do not match the marker (a file Tentacles did not write, or one edited since), so an existing file is never replaced silently; and a Bot workspace inside a git repository, where Cursor would read the repository's own `.cursor/mcp.json`. Nothing outside the Bot workspace is written. With the switch unset, behaviour is the same as before: no `cursor` advert, a Cursor list is refused, and no lab's turn reads, checks or writes `.cursor` or the marker. A `.cursor/mcp.json` written during an opt-in run stays after the switch is unset (its token is already expired), and a later list-less Cursor turn still loads it, as Cursor loads any project file. The owner's own global Cursor servers (`~/.cursor/mcp.json`) join every Cursor turn, Bot turns included, because T3 always passes the `user` setting source; Tentacles does not change that. Not proven: any Cursor model turn started by T3 through a real Agent Jack Talk (on dev-workers T3's bundled SDK 1.3.1 loaded the Bot file and listed its tools, but the model call needs a Cursor sign-in inside T3). Open before Cursor is advertised by default: that real turn on the Mac; the owner's global servers joining a Bot turn (exclude them, or state it in Agent Jack); a `.cursor/hooks.json` written by the Bot. The git check looks for a `.git` entry in the Bot workspace and its parents; git variables exported to T3's own process (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES`) are not seen.
- KRA-10869 (unproven: needs a real turn; opt-in): the road for Jack tools on Local · OpenCode 2, which is not listed in `jackMcpProviders` by default. With `TENTACLES_JACK_TOOLS_TRY=opencode` set for Tentacles, an OpenCode Bot turn writes the list to the Bot workspace's `opencode.json` (mode 0600) as `remote` servers with `oauth: false`, plus the `Authorization` header for Jack-hosted entries; an empty list writes `mcp: {}`. T3 passes the thread's folder to OpenCode on every request, and OpenCode reads that folder's `opencode.json` even on the one `opencode serve` T3 shares across threads, so no trust entry is needed and nothing outside the Bot workspace is written. A directory planted at `opencode.json` refuses before the stop. With the switch set, `doctor-status` lists `opencode` only when T3 reports OpenCode 2 or newer; T3 runs an older OpenCode through another adapter. With the switch unset, behaviour is the same as before: no `opencode` advert, an OpenCode list is refused, and `opencode.json` is neither read nor written. An `opencode.json` written during an opt-in run stays in the Bot workspace after the switch is unset; its token is already expired. In OpenCode 2.x a tool call reaches T3 as the code-mode `execute` tool with no MCP source, so Talk shows no tool line for it. The Bearer value is now limited to token68 characters for every lab, because OpenCode expands `{env:...}` and `{file:...}` inside config strings; a token with braces is refused before any session is stopped. Not proven: any OpenCode turn started by T3 through a real Agent Jack Talk, on macOS or elsewhere, including a second turn after the list or the token changes. OpenCode leaves the unproven list in its own PR that quotes that proof.
- KRA-10869 (unproven, opt-in): the road for Jack tools on Local · Grok, which is not yet listed in `jackMcpProviders`. Grok already reads the Claude-format `.mcp.json` that Tentacles writes into the Bot workspace, but only once it trusts that folder. A Grok turn with tools therefore adds one `[folders."<Bot workspace>"]` table (`trusted = true`, `decided_at`) to `trusted_folders.toml` in the Grok home that T3's `grok` instance uses: the last `GROK_HOME` in its environment list, else `~/.grok`. A `GROK_HOME` exported to T3's own process is not seen, and a value that is not an absolute path (after `~`) refuses. That file holds no token. The table is appended in place, keeping the owner's mode, and an existing trusted table for the folder is left alone. The owner's own `trusted = false` for the folder refuses with the fix instead of running without tools. So does a Bot workspace inside a git repository, where Grok decides trust for the whole repository. Anything else Grok does not write in that form (a link, top-level keys, other headers or values, and also the `'…'` keys Grok writes for paths with quotes) refuses, as do a Grok home that is a file or a dangling link. All of these refuse before an idle session is stopped. When Tentacles adds that table it also writes a 0600 marker, `.jack-grok-trust`, in the Bot workspace, holding the `decided_at` it wrote. A later Grok turn in that workspace with an empty list, or with no list (for example once `grok` leaves the opt-in list), then removes the table again, so files the Bot wrote there do not run in a later session without tools. It removes the table only when the header is directly followed by exactly `trusted = true` and that `decided_at`, then deletes the marker. Without a marker, a Grok turn reads nothing outside the Bot workspace (no T3 settings, no Grok file), so trust the owner gave in Grok itself is never touched. The removal is best effort and never fails a turn. Tentacles does not take Grok's own `trusted_folders.toml.lock`; a Grok rewrite in the moment between the compare and the rename would be lost. Because no real Grok turn has run yet (dev-workers has no Grok sign-in), Grok is admitted and advertised only when the owner sets `TENTACLES_JACK_TOOLS_TRY=grok` for a proof run. Without it, a Grok list is refused as before and the advert is unchanged.
- KRA-10869 (B3 P3s on #110): the Grok trust removal is gated by the marker, not by the switch. A Grok turn with an empty list or no list removes the table whenever the Bot workspace holds a marker, also with `TENTACLES_JACK_TOOLS_TRY` unset; a marker exists only after an opt-in run (or if the Bot writes one, which gives a full-access Bot nothing it lacks). The marker now also names the Grok home Tentacles wrote to, and the removal uses that home, so a later change of `GROK_HOME` in T3's settings does not strand the table. The marker is deleted only when the removal committed or the table is gone or no longer exactly Tentacles' own; on any failure (a Grok file form Tentacles does not edit, a concurrent Grok edit) the marker stays and the next such turn tries again. The table is removed only when its header appears once and the table holds exactly the two keys Tentacles wrote, so a duplicate key is never left under the table above. Tables written by earlier unreleased heads have no marker and stay. Open before Grok is advertised by default:
  - refuse a Bot-written `.grok/` folder and a `.cursor/hooks.json` in the Bot workspace before the stop;
  - drop `hooks` in the guard-file merge;
  - a real Grok model turn through a real Agent Jack Talk on the Mac (trust picked up, the tool called, a second turn after a token change, the untrust after the list empties);
  - check that Grok's own rewrite of `trusted_folders.toml` keeps the three-line form;
  - the Grok leader process seeing a changed `.mcp.json` on the next turn.
- KRA-10870 (part 2): `doctor-status` advertises `refusalCodes: "v1"`. An `originate` or `continue` request that sends `refusalCodes: "v1"` gets the refusal's typed code and fixed words in the error's `data.refusal` (for example `{"code":"t3.unreachable","text":"Start T3 Code (Beta) on this computer, then send again."}`); the error is still `computer.unavailable`. A request without it gets the same frame as before, because Sphere closes the relay on an error frame it does not know. Another value is refused as an unknown parameter. Agent Jack and Sphere must both support it before Agent Jack sends it.

### Fixed

- KRA-10891: a Local · Codex Bot turn with Jack tools now refuses, before any session is stopped, when the Codex config in the Codex home T3 uses already defines a server with a name in the Bot's list (`[mcp_servers.<name>]`, a sub-table, a dotted key, or an `[mcp_servers]` table entry; dotted and inline keys count only before the first header, and `[[…]]` arrays never count). Codex merges a project's `.codex/config.toml` table into the home's table of the same name. So an owner's stdio `jack` plus the Bot's `url` makes Codex refuse to load any config ("url is not supported for stdio", codex-cli 0.169.0), and an owner's http `jack` adds its own keys, such as `bearer_token_env_var` or extra headers, to the Bot's entry. The text is "…already has a server named like one of this Bot's Jack tools (for example jack)…; rename or remove that server there, then send again". A top-level inline `mcp_servers = {…}`, a quoted `mcp_servers` root key, or an escaped name refuses with its own text: "…write each server as its own [mcp_servers.<name>] table, then send again". Both have the new code `bot_connectors.codex_servers`, not `codex_home`, whose fix (trust the folder) is the wrong cure here. Tentacles never edits the owner's servers; it only appends the folder trust as before. The old static `agent-jack` road has a different name, so it never shadows the Bot's `jack`. Codex still starts it on every turn, Bot turns included. It duplicates the per-Bot tools and fails when the variable it expects is unset. `tentacles doctor` now names it in one line: "Stale Codex server (codex): …; Jack's tools now come per Bot, so it duplicates them, and it fails on every turn when its variable is unset. Fix: remove the [mcp_servers.agent-jack] table from config.toml in the Codex home T3 uses." It reads server names only, never values, only when T3 reports Codex installed or configured, and only from a regular file (or a link to one) of at most 1 MiB; a FIFO or a larger file is skipped silently.

- KRA-10870 (part 1): when a paired turn is refused on this computer, the pairer logs one `rpc.refused` event with a typed code and its plain fix, for example `bot_connectors.codex_home`: "Trust this Bot's folder in Codex first…". Codes are given only to known fixed refusal texts (every Bot connector set-up text has one, a Talk started before plugins worked gets `bot_connectors.new_talk`) and to T3 Code not running (`t3.unreachable`: "Start T3 Code (Beta) on this computer, then send again."); anything else is `unknown`, and the error's own text, paths and tokens are never logged. The relay reply is unchanged (`computer.unavailable`), because Sphere and today's Agent Jack accept only that. Sending the code to Agent Jack needs Sphere and Agent Jack changes (part 2).
- KRA-10863: `doctor` also maps T3's third repairable Antigravity runtime message, "Antigravity <version> no longer works with this T3 Code release. Update it in Antigravity setup." (a withdrawn managed release), to `runtime_update_required`, with the same fix and setup link.
- KRA-10869: `doctor --responds` on Antigravity classifies the probe reply, because a spent Google quota arrives as an ordinary reply. Only a reply the shared failure classifier reads as a usage limit, or a reply that opens with Antigravity 1.5.13's sentence "You have exhausted your quota on this model." (a reset sentence after it still counts), becomes `no_response` with code `usage_limit` and the action "not responding: quota; pass --model with another Antigravity model, or wait until its quota resets". When the reply names a reset time in a strict form (a clock time with an optional AM/PM and zone, an ISO date-time, or "in|after N seconds|minutes|hours|days"; an offset of at most ±14:59 with a two-digit hour, a real calendar day, a count of at least 1; after the time and its zone only the end of the text, sentence punctuation followed by a space or the end, or the word "today" or "tomorrow" followed by the end or that punctuation may follow, and anything else, any other word or a second zone included, gives no reset time; UTC, GMT and ±hh:mm are recognised and shown as given, never converted, and Z only directly after an ISO date-time with no space, so a clock time followed by Z, or a Z after a space, gives no reset time), the action carries it, rendered from the parsed parts only. Every other reply, a known failure class or "OK." included, is `responds`, as before. The reply itself is never shown. Every other lab's result is unchanged.
- KRA-10869: Antigravity runtime 1.5.13 lists base model ids (for example `gemini-4-argon`) with the thinking level as the `thought_level` option. `originate` and `continue` with an old `gemini-*-low|medium|high` id now send the base id plus `thought_level`, only on evidence from T3's live model list for that lab: it lacks the old id, it lists the base id, and that model's `thought_level` descriptor (the model found by the same key as the slug list) offers that level. With no descriptor, the id is not mapped. Otherwise the id is sent as given (T3 says the runtime still accepts old ids). `xhigh` is never produced. A `thought_level` you pass that disagrees with the old id is refused with code `model.thinking_level_twice` before any T3 command and before T3's model list is read, whether or not the id is mapped; the older Cursor `composer-2.5-fast` conflict now has code `model.fast_mode_twice`. Raw `act` intents (`thread.create`, `thread.turn.start`) still send the id as given. Not proven: no real Antigravity turn has run; the 1.5.13 ids come from one `session/new`.
- KRA-10869: a Bot list for a lab that cannot use Jack tools on Local is refused with one plain line that names the working road: "This lab cannot use Jack tools on Local yet; run this Bot on Server to use them". It replaces "Bot connectors are not supported on this lab", and keeps that text's KRA-10870 code `bot_connectors.lab_not_covered`.

## [0.5.0-jack.20] - 2026-11-21

In short: with the Agent Jack released today, an Agent Jack Bot on Local · Claude Code or Local · Codex can use the public Microsoft Learn docs server in a new Talk (a Talk you started before updating refuses a turn that uses the docs server, which today's Agent Jack shows as the computer being unavailable, so start a new Talk) on the official, unmodified T3 Code (Beta), and turns without tools work as before. Agent Jack's own tools (such as web search) and the connectors you granted a Bot need the coming Agent Jack release, which pins its address when it pairs; after updating Agent Jack, pair this computer again. Until then, Agent Jack itself refuses a Local Claude Code or Local Codex turn of a Bot with a granted connector, as it did before, and says to run it on Server or turn the plugin off for Local. Tentacles reports each tool-server call and web search the Bot makes to Agent Jack by name only (for example "Used tool: web.search (jack)"), never its input or output; the lab's built-in tools, such as reading or editing files, are not reported. Local · Antigravity does not get Jack's tools yet, but `doctor` now names the fix for the Antigravity runtime repairs T3 reports.

### Added

- KRA-10862: a Bot on Local · Claude Code or Local · Codex gets the Jack tool servers Jack sends for that Bot, on the official T3 Code (Beta) with no fork. `originate` and `continue` accept `mcpServers`, `mcpScope` and `mcpExpiresAt`, check them and strip them before T3. Before each turn the list is written into the Bot's own workspace: `.mcp.json` for Claude Code (with `enableAllProjectMcpServers` in the workspace's `.claude/settings.local.json`, since a Bot turn has nobody to approve it) and `.codex/config.toml` for Codex, both mode 0600. Codex reads that file only for a trusted folder, so a Codex turn with tools adds one `[projects."<Bot workspace>"] trust_level = "trusted"` table to the Codex home T3 uses (T3's `homePath`, else `~/.codex`). An existing table for that folder is left alone, and a home that keeps `projects` inline is refused rather than rewritten. Three shapes are admitted: the public Microsoft Learn URL with no headers, Jack's connector proxy `https://<jack>/mcp/connectors/<name>`, and Jack's own tools `https://<jack>/mcp` named `jack`. The last two carry exactly one `Authorization: Bearer` turn token and must come from the Jack origin pinned at pairing: the owner's Agent Jack writes `jackOrigin` into the one-shot pair offer, and the pairing keeps it for its lifetime. An offer without it (an older Agent Jack) admits no Jack-hosted entry; the refusal says to pair again from an updated Agent Jack, and the public docs server keeps working in a Talk started after this update. The list must also land in the exact folder Jack derives from its scope (`seats/<sha256(business:seat)>/agents/<bot>`), checked before any folder is created or written. Anything else, a lab other than `claudeAgent` or `codex`, or a non-empty list outside a Bot workspace is refused before the workspace or T3 is touched. Turns without the fields behave as before.
- KRA-10862: T3 keeps a lab process alive across a thread's turns, and that process loaded its tools and turn token once. When a turn carries a list (or clears one), an idle live session is stopped before any file is rewritten, so the turn starts a fresh process that resumes the conversation with the current list. A Talk that is still answering is refused at once, is never cut, and keeps its files, so the retry still restarts it. The files keep the last list (with its dead token) until the next turn rewrites them. The Codex trust table replaces the owner's config.toml atomically (through a dotfiles symlink to its target, keeping the owner's mode); an existing entry for the folder, as a table or dotted keys, is left alone, and other inline or dotted `projects` refuse.
- KRA-10862: `doctor-status` advertises `jackMcpConfig: "v1"`, `jackMcpProviders: ["claudeAgent", "codex"]`, `jackMcpHeaders: false`, `jackMcpPublicUrls: [Microsoft Learn]`, `jackMcpProxy: "v1"` and `jackMcpSelf: "v1"`, only when Local Talk is supported, and `jackMcpProxy` and `jackMcpSelf` only for a pairing whose offer pinned a Jack origin. Antigravity, Cursor, Grok, OpenCode and the ACP labs are not listed: T3 starts them without a per-folder MCP file Tentacles can write. `ensureLocalTalkWorkspace` accepts `seats/<owner digest>/agents/<bot id>`, the path Jack uses for a Bot with tools.

### Fixed

- KRA-10863: `doctor` names the fix when T3's managed Antigravity runtime needs a repair, instead of a bare `provider_error` or a wrong "install". T3 Code (Beta) 0.1.11 reports two repairable states: the installed runtime predates the Antigravity CLI, and the managed runtime changed on disk (which T3 reports as not installed). Each is matched whole and never echoed, like the health-check timeout. They become `runtime_update_required` and `runtime_changed`, with one action that says to update or reinstall in T3's Antigravity setup and gives the existing setup link. Anything else stays `provider_error`. After the repair, a signed-out Antigravity still reads `not_signed_in`. Tentacles does not start T3's installer itself.
- KRA-10862: trusting a Bot workspace in the Codex home config no longer breaks or replaces the owner's file. A bare `[projects]` table refuses with the fix (trust the folder in Codex first), and so does a link to a missing file (fix the link first). The owner's own `[projects."<folder>"]` header followed by a comment counts as their entry. The owner's file mode is kept exactly, whatever the umask.
- KRA-10862: every check that can refuse a turn with tools (the folder, the Bot workspace, the Codex home config) runs before an idle live session is stopped, so a refused turn no longer stops a session first.
- KRA-10869: trusting a Bot workspace refuses every `projects` header in the owner's Codex home config except the exact `[projects."<folder>"]` / `[projects.'<folder>']` form Codex writes, instead of appending a second table for the same folder and leaving the owner's config invalid. Refused forms include `[ projects."<folder>" ]`, `[projects . "<folder>"]`, a quoted or escaped `projects` or folder key, `[[projects]]` and sub-tables under `projects`. Each refusal leaves the file byte for byte.
- KRA-10869: a turn with tools now also checks the Bot workspace's paths before an idle live session is stopped: `.claude` and `.codex` must be real directories or absent, and `.mcp.json`, `.codex/config.toml` and `.claude/settings.local.json` must not be directories. The Bot can plant either one. Three things can still fail after the stop: an I/O error while writing (for example a full disk or a permission error), the Codex home config changing between the check and the write, and a path swapped between the check and the write. The turn is then refused with the session stopped and the files partly rewritten. The next turn still restarts and rewrites every file.
- KRA-10869: the same check now also covers key lines. An escaped or quoted top-level `projects` key (for example `"\u0070rojects"."<folder>".trust_level = …` or `"projects" = { … }`) refuses instead of getting a second table.
- KRA-10869: a directory planted at the Bot workspace's `.claude/settings.local.json` is refused with a fixed text, before anything is written. Before, the turn got a raw error that named the full path, and each turn left a temp file behind. A failed rename of that file now also removes its temp file.
- KRA-10869: a Bot whose list holds only the public docs server, continuing a Talk started before the upgrade (folder `jack-talk/<tenant>/<agent>`), is refused with the fix: "This Talk started before plugins worked on Local; start a new Talk to use plugins on Local". Before, the text was "Bot connectors need this Bot's own workspace". Nothing is stopped or written. The fixed refusal texts for Bot connector set-up now live in `src/bot-connector-refusals.mjs`, so codes can be attached later (KRA-10870).
- KRA-10862: on the official T3 Code (Beta), a Bot's tool calls now show in Agent Jack Talk. T3's protocol 2 keeps tool calls as turn items, and Tentacles passed none of them on, so a Talk showed only the final answer. Each finished MCP tool call becomes one `tool_summary` event in `thread-events` that names the tool and its server only, such as "Used tool: web.search (jack)" or "Tool failed: web.search (jack)". A web search shows as "Searched the web". The tool's input and output never leave the computer. The lab's built-in tools (read, edit, shell) are not listed, and a name that is not a plain label is dropped.
- KRA-10862: a pairing whose offer named no Agent Jack origin (any Agent Jack released so far) no longer advertises `jackMcpProxy` or `jackMcpSelf`. That Agent Jack therefore keeps refusing a connector turn on Local Claude Code or Local Codex itself, with its own fix (run on Server, or turn the plugin off for Local), instead of sending the connector and having the whole turn refused here. Turns with no tools work as before, and turns with only the public docs server work in a Talk started after this update (the docs server is new in this release); a Talk started before it refuses the turn (today's Agent Jack shows that as the computer being unavailable), so start a new Talk. A pairing from an Agent Jack that pins its origin gets the full advert.
- KRA-10862: Talk tool lines are stricter. A tool name that is not a plain label (letters, digits, space, dot, underscore, dash) is dropped, never replaced by the item's title, which the model can write. A Codex call names its server once ("list_issues (Linear)"), and a Claude web fetch reads "Read a web page", not "Searched the web". People in the Talk see the names of the tools the Bot used on the owner's computer, never their input or output.
- KRA-10862: a Talk keeps syncing when a later Tentacles words a tool line differently. `thread-events` stopped a Talk for good ("Source event changed after journaling") when a tool line it had already delivered came back with new words, for example "Searched the web" becoming "Read a web page". The line already delivered now stays as it was, and the sync continues. Every other event kind is still checked strictly.

## [0.5.0-jack.19] - 2026-11-20

### Fixed

- KRA-10860: automatic T3 sign-in no longer ends on a stale launcher. A T3 home can still hold an old app's `<T3 home>/runtime/versions/*/t3` next to the `<T3 home>/bin/t3` that the running T3 Code (Beta) wrote. That stale launcher came first and issued a session the running T3 rejected, so `doctor` reported `t3_reauth_required` and named that launcher. Now every issued session is checked against the running T3 (one authenticated `GET /api/orchestration/shell`) before it is stored. A session that gets a 401 is dropped and the next launcher in the same order is tried. A rejected session is never stored, and a missing token file stays missing. On success the result names the launcher that worked. If every launcher is rejected, the action names `<T3 home>/bin/t3` and says to check `TENTACLES_T3_HOME`. An explicit `TENTACLES_T3_BIN` is still the only candidate and is never replaced: if T3 rejects its session, the message says so and says to point it at the running T3's launcher or unset it. If T3 cannot answer the check, the session is stored as before. Hosts whose first launcher works behave as before. Only launchers inside the T3 home (or the explicit or PATH one) are ever run. `tentacles reauth` (explicit) is unchanged.
- KRA-10860: the token file is read once before the first launcher runs, and every later launcher is compared with that first read. If another writer replaces the file while a launcher's session is being checked, the next launcher never overwrites it. Sign-in stops, keeps the newer file and names it in the error. If every launcher fails to issue a session and none was rejected, the hint names `<T3 home>/bin/t3` when it exists, never a stale launcher. Doctor's `policy show` fingerprint now comes from `<T3 home>/bin/t3` when it exists, otherwise from the first launcher as before. A rejected `t3` on PATH, for example an older release in a personal bin folder, falls through to `<T3 home>/bin/t3` the same way. A session that T3 rejects is not revoked: it stays in the old app's own session store until its 30-day TTL ends.

## [0.5.0-jack.18] - 2026-11-20

### Fixed

- KRA-10852: automatic T3 re-authentication finds the CLI on a fresh official T3 Code (Beta) home. After an explicit `TENTACLES_T3_BIN`, `t3` on PATH and the newest `<T3 home>/runtime/versions/*/t3`, it now also tries `<T3 home>/bin/t3`, the launcher T3 Code (Beta) v0.1.11 installs on macOS and Linux. Windows is not supported yet: there the launcher is `bin\t3.cmd`, which Node cannot run without a shell. Tentacles names it as unsupported and never offers or runs it. Hosts that already resolve keep the same binary. `doctor` on such a home signs itself in without `tentacles reauth --t3-bin`. If no CLI is found, the error names `<T3 home>/bin` and says to open T3 Code (Beta) once.
- KRA-10852: a first run with no T3 token file (or an empty one) no longer fails before any request. Every local command that builds the T3 client (with automatic reauth on) issues one session through the same resolver and gates on its first request, then continues. `tentacles doctor --json` never prints an empty stdout here. If no CLI is found it reports `t3.auth.status=invalid`, `t3_reauth_required` and the one-line action `Open T3 Code (Beta) once, then run: tentacles reauth --t3-bin '<T3 home>/bin/t3' …`. If T3 is not running (connection refused, and only that; other network failures keep their error) it reports `t3.reachable=false`, `t3_unreachable` and `Open T3 Code (Beta), then rerun tentacles doctor.` Both exit 1. `capabilities scan` reports `labsState: "unavailable"` with `labs: null` for both, as `docs/capability-awareness.md` specifies. The first-run issuance logs `no T3 bearer yet` instead of claiming a 401. A symlinked or otherwise invalid token file still fails closed, and an existing valid token is never re-issued.

## [0.5.0-jack.17] - 2026-11-20

### Added

- KRA-10804: Tentacles states the T3 Code versions it supports in one machine-readable place, `T3_SUPPORT` in `src/t3-support.mjs`, which every vendored copy carries (official, unmodified T3 Code (Beta), minimum 0.1.8, tested through v0.1.11). Doctor adds `t3.support` (`supported`, `untested`, `unsupported`, `legacy`, `unknown`) with one inline recovery line and the official download when T3 is outside the range. Patched `-tplus.` and `-jack.` builds report `legacy`. The check never throws, so doctor and every RPC keep working.
- KRA-10804: `scripts/stock-t3-smoke.mjs` and the scheduled `upstream-t3-stable` workflow prove each new upstream stable T3 release against Tentacles with no AI and no lab login: every paired remote RPC, interrupt, the doctor range and the DeepSeek adapter through a local fake `dsh-acp`. A failure opens one issue titled with the upstream tag.

### Changed

- KRA-10804: the `t3_not_patched` recovery text no longer asks for a patched build. It says to update T3 Code to the tested release from the official download. The machine code is unchanged.
- KRA-10804: docs describe stock T3 Code (Beta) as the supported path. The TPLUS fork's patched route stays only for patched hosts (0.0.42-tplus.*, 0.1.0-jack.*) until the estate rollout and is marked for removal.

### Fixed

- KRA-10804: the DeepSeek adapter runs DSH read-only for T3's headless runs (commit, PR and title generation, provider probes; ACP client `t3-code-git-text` / `t3-code-provider-probe`) and stops the run on any `session/request_permission`, whatever its id. On stock T3 these runs use the repository as cwd, and DSH's default `workspace-write` could change files without asking. This replaces the TPLUS fork's DeepSeek latches.

## [0.5.0-jack.16] - 2026-11-08

### Fixed

- KRA-10174: the pairing bind advertises the 0.4.1-jack.4 RPC list again, without `interrupt`, so desktops pair with Sphere releases that predate the interrupt relay (KRA-6245). Those releases close a bind that names an unknown method. `tentacles pair --enable-interrupt` advertises and accepts `interrupt` once the relay supports it.

## [0.5.0-jack.15] - 2026-11-08

### Fixed

- KRA-10174: failed paired turns include a bounded, redacted session failure detail alongside typed failure codes. Bare pairing refusals retry as transient conflicts before a bounded denial.

## [0.5.0-jack.14] - 2026-11-07

### Fixed

- KRA-10175 / KRA-10176: one build now drives both the patched T3 v2 and upstream T3 Code (Nightly) 0.1.8. Tentacles detects removed RPCs from the server's exact `Unknown request tag: <tag>` reply (never applied), not from a version string. Turns go through `orchestration.dispatchCommand` (`message.dispatch`) where `orchestration.dispatchMessageWithMode` is gone, with `freshProviderContext` sent as upstream's `freshContext` only when `server.getConfig` advertises it. Settings come from `server.getConfig().settings` where `server.getSettings` is gone, so `doctor`, provider installs and the managed-policy check work again. Any other refusal still has no fallback.
- KRA-10175: `talkTurnResult/v1` works on upstream T3 v2, which has no patched turn-result route. Capabilities come from `server.getConfig`, and the result is read from the thread projection with an exact join (the sent `messageId` names the run; the output is that run's last settled assistant message), never the latest run. An upstream message id that is not a safe id (Antigravity ids reach 138 characters with percent-escapes) is reported as a stable `t3v2-sha256:` digest of itself. On upstream T3 the runtime mode is no longer atomic with the message: the `thread.runtime-mode.set` step and the pre-send projection check remain.

### Added

- KRA-10176: every doctor lab row has `signedIn` (true, false or null) from T3's own `auth.status` word, also shown as the last column of the text table.

## [0.5.0-jack.13] - 2026-11-07

### Added

- KRA-8715: Tentacles is aware of the T3 managed policy (T3 v0.1.7). `doctor` adds a `managedPolicy` section (present, organization, loaded and installed fingerprints from `t3 policy show`, a mismatch fix `restart T3 to apply the installed policy`, limits) and warns when `clients` leaves out `remote` on a paired or remote host. `originate` and `act`/`orchestrate` refuse a driver outside `allowedDrivers` or a runtime mode above `maxRuntimeMode` before dispatch with the new failure code `policy_refused`, and T3's own policy denials map to it with T3's sentence as `policyMessage`; nothing falls back. Doctor and the capability inventory move labs the policy forbids into `blockedByPolicy`. Without a policy, or on a T3 older than 0.1.7, behavior is unchanged.

## [0.5.0-jack.12] - 2026-10-31

### Fixed

- KRA-9876: when T3 fails before it accepts the probe turn (for example on thread create), `doctor --responds` now says `no probe turn was accepted on thread <id>` instead of telling you to stop a turn that does not exist; a T3 without the turn-result route still gets the stop-thread action, with interrupt `unsupported`. Clarifies the 0.5.0-jack.11 entry: the probe prompt asks for no tools, but the turn runs in full-access mode in an empty private workspace. `--responds` with `--computer` is refused, and so is `--responds-timeout` without `--responds` or outside 1-600 seconds.
- KRA-9878: when T3 finds no probe turn, `doctor --responds` now says `no probe turn was found for thread <id>` instead of `no probe turn was accepted`, because a late turn start cannot be ruled out; when the turn start was sent, it adds `if one appears, stop thread <id> in T3`. Tests now pin that a failed turn-result route check (for example 503 or 401) keeps the stop-thread action, and that the check runs only on `target_mismatch` (not on `cancelled`, `unavailable` or `already_terminal`).
- KRA-9886: `doctor --responds` keeps the T3 client's reauth state on one object while it starts the probe turn, so a failed automatic reauth during the start is not run a second time by the poll or the interrupt.

## [0.5.0-jack.11] - 2026-10-30

### Added

- KRA-9857: `doctor --responds all|LAB,LAB [--responds-timeout SECONDS]` (opt-in, one model call per lab) sends one no-tools probe turn to each ready (or listed) lab and reports `responds`, `no_response` or `error` with the time to the first model event. A probe with no answer within the timeout (default 60 s) is interrupted, and its row says the model accepts requests but never answers. On a T3 without the turn-result route the probe turn cannot be interrupted, and the row says to stop that thread in T3. Doctor output without the flag is unchanged.

### Fixed

- KRA-9874: `doctor --responds` now names the probe thread and tries to interrupt it when T3 fails during the turn start, instead of losing a turn that may still be running. The probe workspace must resolve to itself (a symlinked parent is refused), and T3 gets the resolved path.

## [0.5.0-jack.10] - 2026-10-30

### Fixed

- KRA-9798: `install-deepseek-provider --instance deepseek-noweb` now names the T3 instance `DeepSeek CLI (noweb)` instead of `DeepSeek CLI`; `deepseek` and other custom instance ids keep `DeepSeek CLI`.

## [0.5.0-jack.9] - 2026-10-30

### Fixed

- `doctor`: when a Kimi, Pi or DeepSeek lab's installed model (`defaultSource` `installed`) is not advertised by T3, the action names that model and says to pass `--model` to `originate` or re-run the lab's installer with `--model`, instead of the generic env-variable hint. The shim comments now say it runs under `/bin/sh` (often dash on Linux) and that the Node probe costs one Node start per probed candidate. A `deepseek-noweb` lab now gets an installer action too (installed model not advertised, absent or binary unavailable), naming `tentacles install-deepseek-provider --instance deepseek-noweb`; its probe timeout (`provider_probe_timeout`) now says to run that command to reinstall the adapter launcher, like `deepseek`, instead of mixing native and adapter wording.

## [0.5.0-jack.8] - 2026-10-30

### Fixed

- KRA-6432: the `t3-agent-bridge` / `tentacles` shim now also finds Node.js in `$HOME/.local/node/bin/node` when no recorded path works, so a non-interactive ssh on hosts that keep Node there no longer exits 127. Every candidate (recorded path, fixed paths and PATH) must now be Node.js 22 or newer; an older one is skipped, and the shim still exits 127 when none qualifies. The probe reads stdin from `/dev/null` and must print the token `tentacles-node-ok`, so a non-Node that exits 0 is rejected; it runs in a subshell, so a signal-killed candidate leaks no job-status line on macOS `/bin/sh`. The probe runs on every invocation and adds about 25 ms to the shim's start.
- KRA-6909: `doctor` and `originate` without `--model` now use the installed Kimi and Pi model as the lab default: `T3_KIMI_MODEL` / `T3_PI_MODEL`, then the installed provider's non-sensitive `KIMI_MODEL` / `PI_MODEL`, then the built-in model, reported as `defaultSource` `env`, `installed` or `built-in`. `install-kimi-provider` and `install-pi-provider` always write that variable (the `--model` value or the default at install time), so an existing install reports `installed` and keeps its install-time model until it is reinstalled.

## [0.5.0-jack.7] - 2026-10-30

### Fixed

- KRA-9785: `doctor --json` lab rows carry `defaultSource` (`t3-marked`, `t3-declared`, `env`, `installed` or `built-in`), the branch that picked `defaultModel`. When T3 marks or declares a default that `originate` without `--model` would not pick, a ready row (and the text report, under Default model) carries an action: pass `--model` or make originate's pick the T3 default. Originate is unchanged.
- KRA-6909: `doctor` and `originate` without `--model` now share one DeepSeek default: `T3_DEEPSEEK_MODEL`, then the installed provider's non-sensitive `DEEPSEEK_MODEL` (written by `install-deepseek-provider --model`), then the built-in model. An installed non-default model reports ready and is the model originate selects, without a CLI override. T3's own marked default still wins in doctor only; originate does not read it yet. A DeepSeek harness installed at a non-deepseek lab id (for example `install-deepseek-provider --instance grok`) keeps that lab's built-in default in both doctor and originate, so doctor reports it `default_model_unavailable` instead of ready. Other labs are unchanged.

## [0.5.0-jack.6] - 2026-10-30

### Security

- 0.5.0-jack.1 to 0.5.0-jack.5 created Local Talk workspaces without the instruction guard, so a Local turn could load the owner's home `CLAUDE.md`, `AGENTS.md` or user memory. This release guards new workspaces on originate (KRA-7502) and existing ones on their next paired `continue` (KRA-9781).

### Fixed

- `scripts/publish-github-release.mjs` rejects a CHANGELOG section that is only its version heading (or a heading plus blank lines) with `Empty CHANGELOG.md entry for <version>`, instead of publishing a heading-only release note. A normal section is published unchanged.
- KRA-7502: a Local Talk workspace that 0.5.x creates through `ensureLocalTalkWorkspace` now gets the instruction guard before T3 `project.create`, so a first Local turn from a browser, phone or routine no longer loads the owner's home `CLAUDE.md`, `AGENTS.md` or user memory. `<workspace>/.claude/settings.local.json` (0700/0600, atomic, never through a symlink, other keys kept) lists every ancestor's `*` and `.claude/**` as `claudeMdExcludes` and sets `autoMemoryEnabled: false`. `src/talk-instruction-guard.mjs` is byte-identical to Agent Jack's desktop guard and the 0.4.1 maintenance line.
- KRA-9781: a paired `continue` now writes the same instruction guard into the thread's Local Talk workspace before T3 `thread.turn.start`, so a workspace that 0.5.0-jack.1..5 created without the guard is fixed on its next turn even on a host without the Jack desktop. The workspace is the thread's project `workspaceRoot`; a refused path or a symlinked `.claude` aborts the continue before T3. Hire and chair workspaces are untouched.
- KRA-9781 hardening from the PR 45 review: the continue guard fails closed. When the thread's working directory cannot be resolved (snapshot/shell read fails, no `projects` array, project missing, `workspaceRoot` not a string), the paired `continue` is refused before any T3 dispatch. A thread `worktreePath`, when set, is guarded instead of the project root, and an async workspace hook is awaited. Each paired continue that is not an idempotent replay now reads the orchestration snapshot (protocol 1) or shell (protocol 2), the same read originate already does; on an estate whose snapshot is over the 32 MiB cap or slower than 15 s every paired continue fails. Operator CLI `orchestrate` intents (`thread.continue`, `thread.restart`) are unchanged and do not run the guard.
- KRA-9781 follow-up from the PR 46 review: on protocol 2 the thread detail now carries `worktreePath` and `branch` (a non-empty string, else null), so a protocol 2 thread with a `worktreePath` is guarded at that worktree and not at its project root, as on protocol 1. V2 shell thread summaries carry the same two fields. An empty `worktreePath` on either protocol falls back to the project root, so the guard is still written.

## [0.5.0-jack.5] - 2026-10-29

### Changed

- On a T3 401 that a rotated token file does not explain, local CLI commands re-authenticate once through the colocated T3 CLI and retry the rejected request once (KRA-8199). The CLI is `TENTACLES_T3_BIN`, else `t3` on PATH, else the newest semver `<T3 home>/runtime/versions/*/t3` (`TENTACLES_T3_HOME`, default `~/.t3`), so the Pro's off-PATH runtime binary is found. A missing CLI, failed issuance or second 401 fails with the exact manual `tentacles reauth` command for the resolved paths. Opt out with `TENTACLES_T3_AUTO_REAUTH=0`; `--computer` targets keep the manual flow.
- KRA-8199 hardening from the PR 40 review: a T3 CLI found under the T3 home runs as the real path its confinement check approved, not a re-resolvable symlink; a second 401 after an operator token-file rotation says the replaced bearer was rejected instead of blaming a newly issued session; an invalid `TENTACLES_T3_BIN` is named as rejected (not absolute, or not an executable file) and the manual command keeps that value. README notes that `doctor` and `capabilities scan` may issue a session on a 401 unless `TENTACLES_T3_AUTO_REAUTH=0`.
- The npm tarball now ships `scripts/stall-watcher.mjs` and `scripts/ledger-count-alert.mjs`, so the bundled `docs/*.plist.sample` files point at scripts the package contains (both use Node built-ins only). It no longer ships the retired `scripts/publish-forgejo-release.mjs`, which stays in the source checkout (Forgejo is a read-only backup, KRA-8749).
- `docs/orchestration.md` and `docs/orchestration-loop.svg` name the 0.5 source line instead of the stale `0.5.0-jack.2` pin.
- `README.md` names the 0.5 source line instead of the stale `0.5.0-jack.2` pin.
- `npm run check` syntax-checks every `.mjs` file that exists under `src/` and `scripts/` instead of a hand-kept list, so it passes inside the extracted npm tarball and no longer skips `scripts/stall-watcher.mjs`, `scripts/record-node-path.mjs`, `scripts/publish-github-release.mjs` or `src/updater/`.

## [0.5.0-jack.4] - 2026-10-29

### Added

- No-AI origination-ledger counter `scripts/ledger-count-alert.mjs` with `docs/ledger-count-alert.plist.sample` (KRA-9690): read-only, never takes the state lock or prints keys; prints `LEDGER <count>/1000 <host>` and at 800 keys (950: ` CRITICAL`) exits 3 with `WAKE ledger count=<n> limit=1000 host=<host>`; optional 0600 alert file in `LEDGER_ALERT_DIR`. `docs/remote-pairing.md` adds the mini ssh-read note and the manual rotation runbook. Source checkout only.

- CI check `scripts/changelog-placement.mjs` (KRA-9774): on pull requests it fails when a line added to `CHANGELOG.md` lands under a released section instead of `## [Unreleased]`; a release PR that turns `[Unreleased]` into a new version passes. Sections match by version token, so editing a released header exempts nothing, and only the first `## [Unreleased]` counts. Run locally with `node scripts/changelog-placement.mjs [base-ref]` (default `origin/main`; exit 2 when the base ref is missing).

### Changed

- `scripts/stall-watcher.mjs` classifies the newest provider error of a stalled thread (KRA-9702): a dead login (`AUTH_DEAD`) or an exhausted 429 retry (`RETRY_EXHAUSTED_429`) gets no nudge and wakes at once with exit 3 and `WAKE <threadId> cause=<CAUSE>`; ordinary stalls keep two nudges and the bare `WAKE <threadId>`. 429 retry-limit stalls that previously got two nudges now wake at once with cause `RETRY_EXHAUSTED_429`. Auth markers only classify errors that are already stall-shaped (a disconnect, reconnect or 429), so an unrelated MCP or tool 401 warning never counts. With `TENTACLES_STALL_ALERT_DIR` set, each wake writes a 0600 `<epoch>-<threadId>.json` alert (thread id, cause, nudges, last event time; no title) into that existing directory.

### Fixed

- `scripts/ledger-count-alert.mjs` counts a state without `originations` as 0 only when it is version 1, as the bridge does. Operator-visible: `{}` or any non-version-1 state without `originations` now exits 1 with a one-line reason instead of printing `LEDGER 0/1000` (KRA-9772).

## [0.5.0-jack.3] - 2026-10-28

### Added

- No-AI stall watcher `scripts/stall-watcher.mjs` with `docs/stall-watcher.plist.sample` (KRA-9494): for a stalled Codex turn it sends up to two full-access resume `thread.continue` nudges (60 s stagger, 10 min backoff), then exits 3 with `WAKE <threadId>`; its `concurrency` log line is visibility only; source checkout only (not part of the npm tarball).
- `observe` reports `counts.staleTurns` and `staleTurnThreadIds` (ids only):
  in-progress turns with no activity for over 6 h (KRA-8952). They stay in
  `activeTurns`, so the seat cap is unchanged.
- Typed failure codes (KRA-8958): a blocked `report` or seats report, a failed
  or cancelled `turn-result` and a failed `act`/`orchestrate` receipt add a
  stable `code` (`session_busy`, `lab_not_ready`, `timeout`, `cancelled`,
  `provider_error`, `usage_limit`, `approval_required`) and a static, redacted
  `message`. Existing fields are unchanged.
- `thread-events` journals exactly one `turn_end` event per turn and exports
  `findSequenceGap` so a resuming reader detects a missing sequence
  (KRA-8958). Readers receive `turn_end` only with `includeTurnEnd: true`;
  without it, pages keep the base kinds and contiguous base-view sequences,
  so strict importers such as Jack's are unaffected.

### Fixed

- `originate` no longer refuses every hire when the idempotency ledger reaches 1000 keys: at the cap it saves one rolling backup (`<state>.rotated`, mode 0600), prunes the oldest keys down to 900 and keeps the current key; it warns on stderr from 800 entries (KRA-9686).
- `orchestrate` names the queried T3 and adds "Wrong computer? Pass --computer <name> for a thread on another host; thread ids must be full UUIDs" when a continue target is not projected (KRA-9673).
- `report` and `observe` mark a turn whose newest activity is a stream disconnect or reconnect warning (seen after HTTP 429) as "stalled", with a reason and a last-error summary, once it has been idle past `TENTACLES_STALL_IDLE_MINUTES` (default 10), instead of "generating" forever (KRA-9494).
- Stall-watcher hardening (KRA-9525): the stall tail depends on the newest relevant event only, counts are prototype-safe and the state file is validated.
- `doctor` names the missing app-bundle prerequisite before recommending
  `install-codex-app-provider` for an unstartable codex-app binary (KRA-7727).
  The action also names `--codex-app-bin` for a nonstandard app location.
  Plain-text output preserves that full repair advice within a bounded
  320-character action budget, including the installer command and rerun hint.
- `doctor` keeps an unverified Hermes assistant skipped with a Hermes-specific
  action, instead of telling the operator to fix Claude Code sign-in (KRA-8860).
- `thread-events` no longer journals a message turn that is newer than T3's
  `latestTurn` as `unknown` when the session is not running (KRA-8998); first
  write wins, so that outcome was permanent. Its real end is journaled on a
  later poll. `findSequenceGap` now throws on a cursor that is not a
  non-negative safe integer.
- `observe` no longer counts a ready/idle session with an explicit active turn
  id in `readySessions`; it counts only in `activeTurns` (KRA-8952).
- `doctor` no longer reports a lab `provider_error` with the generic action
  while Hermes health is ok (KRA-8860). T3's provider message is classified,
  never echoed. T3's probe-timeout messages for Claude, Codex (codex,
  codex-noweb, codex-app), OpenCode (version check and `opencode serve`
  start), Cursor (`agent about`), Grok, DeepSeek and Antigravity's health
  check (the strings in T3 `t3code-tplus-private`
  main @ 5a738105, kept verbatim in `test/fixtures/t3-probe-timeouts.json`)
  are `provider_probe_timeout` and name the command to run, the lab's install
  command, or where to refresh it in T3. An unstartable binary is
  `provider_binary_unavailable`. Any other Hermes adapter error while Hermes
  answers is `hermes_adapter_error` (health ok) or `hermes_degraded` (any
  other health word), and an enabled Hermes that T3 calls not ready while
  Hermes answers is `hermes_adapter_not_ready` (health ok) or
  `hermes_degraded`, each with one fix. A duplicate Hermes id stays
  `provider_not_ready`. deepseek and deepseek-noweb are no longer reported
  ready over a T3 `status=error`, and `runtime_misconfigured` on a noweb lab
  names that lab and its T3 driver. A lab switched off on the host reports
  `status=disabled code=disabled` over every other finding: a stale T3 error,
  Hermes health, Hermes or adapter auth, and runtime misconfiguration. An
  unavailable default model names the `T3_*_MODEL` override to change (and
  codex-app's `T3_CODEX_MODEL` fallback).

### Rollback

- Do not downgrade the pairer past the KRA-8958 release after any `turn_end`
  has been journaled: older code serves `turn_end` with stored sequences, and
  Jack's importer stalls on validation. Prune `turn_end` from the journals
  first; this release ships no prune tool (KRA-8998).

## [0.5.0-jack.2] - 2026-10-24

### Fixed

- Codex plugin inventory quarantines relative executable paths and bare command
  names before spawning (KRA-6203, R8): settings do not prove T3's cwd or PATH.
  Absolute executable paths remain supported and identify separate cache entries.
- Codex plugin inventory accounts for the selected instance's launch-argument
  environment override and cache identity (KRA-6203). Unverified overrides and
  relative/tilde homes start no child; absolute homes use T3-equivalent path
  resolution without trimming significant path bytes.
- Doctor skill/plugin metadata shares capability secret-shape rejection before
  hashing (KRA-6203). Codex plugin probes require a verified, enabled Codex
  driver and one complete explicit or legacy configuration. All optional
  inventories share a 128 KiB UTF-8 budget and the room left by core doctor
  diagnostics; omitted entries retain truthful counts/digests and truncation,
  and an oversized relay fallback marks inventories unavailable with null.

- Isolate model-selection, bridge-hardening and doctor golden test defaults from ambient model variables without weakening assertions or changing auth rotation coverage (KRA-8794).
- Report rejects short thread IDs before lookup with guidance to obtain the
  full UUID from originate or observe (KRA-7728). Unique, ambiguous, unknown
  and unauthorized prefixes are display-only; full UUIDs retain T3's
  per-thread authorization without enumeration or first-match selection.
- README and orchestration diagrams distinguish the Tentacles source version,
  negotiated V1/V2 protocol, required patched T3 extensions and staged runtime
  evidence (KRA-7187 G14). The corrected V2 source pointer and incomplete
  estate cutover are explicit; unsupported cases remain documented.
- Web-off twins require the exact observed provider driver to match both the
  expected twin driver and inspected settings (KRA-8722). Missing or conflicting
  identity reports unready with unknown web tools. Codex runtime diagnostics
  retain the observed driver instead of synthesizing it from settings.
- Publish checksummed tarballs to the private canonical GitHub repository using
  existing gh authentication, an existing matching tag and CHANGELOG notes
  (KRA-8749). Forgejo publishing is removed.
- Refresh stale enabled, installed provider snapshots during doctor, reread readiness, and rate-limit attempts across CLI invocations to one per instance/origin per 60 seconds (KRA-8833).
- Probe the Local Talk turn-result contract within the doctor deadline; report actionable `t3_not_patched` or unavailable findings without response bodies, and reuse the outcome in paired doctor-status (KRA-8838).
- Observe counts active turn IDs and starting/running work rather than idle
  ready or interrupted sessions (KRA-8227, 0.5.0-jack.2 candidate). Separate
  ready/interrupted session counters preserve both V1 and V2 classifications.
  CLI version tests read package metadata so release bumps remain testable.

### Added

- `doctor-status` adds a versioned, read-only `pluginInventory` block
  (KRA-6203): installed native Codex plugins (`pluginId`, `name`,
  `marketplace`, `version`, `enabled`) read with `codex plugin list --json`
  from the exact configured binary and `CODEX_HOME`; labs with launch
  arguments are not attributed. The listing can take seconds, so the
  long-running pairer refreshes it in the background (10 minute TTL) and
  doctor only serves a fresh cached observation; the CLI `doctor` never
  spawns it. Paths, sources and policies stay on the computer. Other labs
  report `no_native_plugin_source`.
- `doctor` (and paired `doctor-status`) adds a versioned, read-only
  `skillInventory` block (KRA-6203): per originate lab, the native skills T3
  already reports (`name`, `scope`, `enabled`), with `count`, `dropped`,
  `truncated` (512 cap) and an order-independent `digest`. Paths and
  descriptions never leave the computer. A lab without a reported skills list
  is `unavailable` with a null count, never zero. Additive: the pairing method
  list and Sphere contract are unchanged; older consumers ignore the field.

- Antigravity (Gemini) lab (KRA-6725): doctor advertises T3's native
  `antigravity` instance as "Antigravity (Gemini)". T3 owns the ACP agent
  download and the Google sign-in; Tentacles never handles Google credentials.
  The row adds `signedIn` and a fixed `setupUrl`
  (`t3code://app/settings/providers?instanceId=antigravity`). Its codes name
  the fix: `t3_update_required`, `disabled`, `not_installed`,
  `sign_in_unchecked` (installed, no models before the first session) and
  `not_signed_in`. Unknown sign-in or readiness stays not ready, even when
  cached models exist. Source-only refresh; installed/runtime compatibility
  remains separately verified.

- Capability-gated fresh native context and fixed-title Talk forwarding across
  legacy T3 and Orchestrator V2, with exact applied-generation receipts and
  origination replay validation (KRA-6411, KRA-7684). Missing or zero runtime
  capability preserves the default wire. This requires a supporting T3 build;
  no installed-runtime compatibility is implied.
- `tentacles capabilities scan [--json]` (KRA-7369): which vendor CLIs, MCP
  servers, plugins and skills this computer has, signed in or not, with the one
  fix when missing. Probes are time-boxed, shell-free and never start a login;
  lab configs are read for names only and a redaction gate checks the result.
  A running `tentacles pair` refreshes it every 5 minutes and sends it to Jack
  inside `doctor-status` as `capabilityInventory`. See
  [docs/capability-awareness.md](docs/capability-awareness.md).

## [0.4.2] - 2026-10-08

### Fixed

- Doctor reports Claude Code (`claudeAgent`) ready when T3 reports it ready and
  signed in, instead of always `unverified` (KRA-6508). A signed-out account is
  `auth_required` with a `claude auth login` action; a T3 without auth status
  stays fail-closed. Only T3's auth status word is read.
- Stop idempotency survives more than 256 requests (KRA-6578); Local Stop never
  dispatches after its relay budget (KRA-6575); Windows Stop kills the whole lab
  tree via System32 `taskkill` (KRA-6573).
- Pair-lock recovery admits exactly one live owner; a partial lock or dead
  recovery marker no longer wedges a computer (KRA-6572).
- One bad attachment no longer freezes a thread's journal (KRA-6577); frames
  after an RPC settles never crash the pairer (KRA-6576).
- Windows reads the DeepSeek OpenRouter token from `%LOCALAPPDATA%` (KRA-6574).

### Added

- Windows groundwork (KRA-6491, preview, not yet VM-proved): the state
  directory moves to `%LOCALAPPDATA%\t3-hermes-bridge`, executable lookup uses
  `PATHEXT` (`.exe`/`.cmd`/`.bat` only), private-file checks rely on the
  profile ACL instead of POSIX mode bits, a `taskkill /T /F` tree-kill plan is
  added, and there is a `bin\tentacles.cmd` entry point. See
  [docs/windows.md](docs/windows.md).
- Paired `interrupt` RPC (`turn-interrupt-v1`, KRA-6245): exact-receipt Stop
  for a paired Local Talk turn through T3 `thread.turn.interrupt`, serialized
  with `continue` per thread, idempotent by `requestId`, and acknowledged only
  after the exact turn is terminal. Doctor reports
  `capabilities.turnInterrupt`. Requires a Sphere that accepts the extended bind.
- CLI/App display names for providers in doctor (KRA-6506).

## [0.4.1] - 2026-10-04

### Fixed — KRA-6432

- Stop/archive verifies provider session termination and uses supported T3 session
  stop commands when needed. Doctor reports archived session leaks.
- Support the `thread.session.stop` intent alias and list valid actions in help.
- Resolve the shim's Node from an owner-recorded absolute path before known
  macOS locations and PATH, with a clear missing-runtime error.
- Emit explicit accepted/rejected command receipts for `--no-wait`.
- Recover operator-rotated bearer files once on 401; report invalid authentication
  in doctor and provide explicit supported T3 reauthentication without printing
  credentials. Mini installation and reauthentication remain held.
- Publish release packages and checksums to the canonical Forgejo, rather than
  invoking GitHub release tooling from Forgejo CI.

### Designed

- Provenance, idle reporting, typed inbox and ephemeral thread lifecycle remain
  design notes only; no recurring automation was added.


### Added

- `tentacles doctor --json --models full` returns complete validated model IDs
  plus safe display names and T3 thinking/speed option descriptors. Existing
  doctor output remains bounded to 16 IDs per lab.

- Distinguish T3's standalone Codex CLI instance (`codex`) from a separately
  selectable app-bundled runtime (`codex-app`). The latter is an ownership-safe
  second instance of T3's native `codex` driver, not a Tentacles protocol
  wrapper. Doctor exposes both identities and originate preserves the selected
  instance and normal Codex reasoning budget mapping.
- `tentacles report --thread` returns a compact parent-check document
  (`Done` | `generating` | `ready/idle` | `blocked`, plus a `lastError`
  presence marker and a bounded `model` label) from one per-thread HTTP read.
  Provider error text or objects are never copied into it. `observe` stays
  additive.

### Fixed

- Doctor honors T3's live `isDefault` model marker before legacy lab defaults.
  Paired `doctor-status` reads the full catalog afresh and pairing heartbeats
  refresh it in the background without changing the v1 relay wire surface.

- Prefer an explicit boolean provider-instance enablement over stale legacy
  doctor settings, including OpenCode. Malformed flags and an upstream disabled
  status still fail closed; absent providers remain absent.
- Share the CLI and relay thread-report status classifier. Missing or unknown
  status evidence is unproven: the CLI fails and the relay omits the report.
  The CLI also rejects empty or mismatched thread projections.
- Codex app install/remove manage only the `codex-app` instance ID. Canonical
  and native IDs (for example `codex`, even when it exists only as legacy
  settings) are refused before any settings read or write.
- Reject repeated model-option IDs (for example `reasoningEffort=high` then
  `xhigh`, or contradictory Cursor `fastMode`) instead of validating only the
  first match.
- Run the CLI correctly when a clone is reached through a symlinked parent
  path, including the standard macOS `/tmp` alias.
- Grok cached-auth launcher forwards T3's launch arguments (including the
  permission mode) instead of always starting `agent stdio`. Only an allowlist
  of known `agent stdio` / `--permission-mode` argument shapes is accepted;
  anything else fails before the Grok binary starts. The launcher also runs
  when reached through a symlinked path. Grok no longer inherits Kimi's
  configured-model gate from the shared proxy (`configuredModel: null`), so
  T3's selected Grok model is not rewritten. Covered by synthetic proxy tests
  only; this is not a live provider acceptance claim.
- Cursor `composer-2.5-fast` resolves to T3's parameterized base model
  `composer-2.5` with the `fastMode: true` option. A contradictory explicit
  `fastMode` option is rejected rather than silently overridden.
- Partial continue selections fail closed. The CLI library, relay, and `act`
  `thread.continue` / `thread.restart` accept either every selection field
  omitted (retained seat) or both `instanceId` and `model`. `budget` or
  `options` alone (including empty, `null`, duplicate, or above-`high`
  values), or only one of `instanceId` / `model`, is refused before any
  dispatch, including a restart stop. Previously the library and relay
  silently switched such a continue to the Hermes default lab, and `act`
  silently dropped the fields.

### Changed

- Model selection pins known effort knobs to `high` by default, or `medium`
  for Opus/Astra, while retaining explicit `low`/`medium`/`high` selections.
  Grok uses `reasoningEffort`; values above `high` are rejected by the resolver.
  An all-omitted continue (CLI library, relay, and `act` `thread.continue` /
  `thread.restart`) keeps the thread's retained lab and model but validates
  its effort: a missing known knob is pinned, an above-`high` or ambiguous
  retained effort fails before dispatch, and a thread without a projected
  selection is refused. Valid retained seats still dispatch without a
  selection, and replays of an already-projected message dispatch nothing.

### Documentation

- Add the agent user manual and truth-sync the landed Hermes runtime identity
  gate without claiming an answering-assistant proof.

## [0.4.0] - 2026-08-31

### Documentation

- README names T3-native labs and Tentacles-additive labs by their CLIs.
  The paper-ink poster, ASCII, and mermaid match: native Codex CLI,
  Claude Code CLI, Grok Code CLI, OpenCode CLI, Cursor CLI, t3 pair;
  additive Kimi CLI / DeepSeek CLI / Hermes / Pi CLI. Hermes is Hermes.
  Claude Code is T3-native `--instance claudeAgent` and is not proved.

### Public identity

- Publish the product as **Tentacles** in the `t3-code-tentacles` repository.
  The public command is `tentacles`; `t3-agent-bridge` remains an exact alias.
- `doctor` prints an advertised lab matrix (ready / installed / explicit) and
  no longer fails the whole command when Hermes health is down.
- Originate picks a per-lab default model. Cursor stays explicit and requires
  `--model`.
- Continue recovers an errored session via ordered stop/start (`thread.restart`
  and `thread.continue` on `session.status: error`).

### Documentation

- README install, doctor, and lab matrix match Tentacles. No secrets. GitHub
  clone URL is `https://github.com/m-check1B/t3-code-tentacles.git`.
- `tentacles doctor` prints a human-readable lab matrix for this machine;
  `--json` keeps the machine-readable document. Advertised is not proved.
- README separates advertised labs from a fresh, source-bound nine-lab e2e
  receipt. Install docs lead with a ready native lab and keep adapter
  credentials in owner-controlled runtime custody.

### Security and reliability

- Hermes ACP fails closed when T3 requests `openai-codex` and Codex
  credentials are missing. The named error is `codex_auth_missing`. The
  adapter no longer lets Hermes fall open to another provider (including
  DeepSeek) while the turn still looks like Codex. `tentacles doctor`
  prints that fail-closed state without secrets.
- Require explicit full-access runtime mode for originate and non-empty
  continue operations across every advertised lab.
- Add source-bound, ready-only two-turn e2e receipts with runtime immutability
  attestations and fail-closed skips for unverified assistants.
- Add the owner-controlled outbound pairing protocol without exposing the
  loopback T3 service or persisting pair secrets.

### Chair operation

- Add the copyable Operate Tentacles skill and provider-neutral chair workflow.
- Document the public Grok Bot chair example while keeping chairs distinct
  from T3-native and Tentacles-additive labs.

## [0.2.1] - 2026-08-11

### Security and reliability

- Pin release Actions to reviewed full commit SHAs, disable checkout credential
  persistence and package-manager caching, and validate the tag/package version
  before repository code executes.
- Serialize release runs per tag and distinguish a missing GitHub release from
  authentication, network, or API failures before creating one.
- Protect `v*` tags with a repository ruleset that restricts creation, updates,
  and deletion to the repository owner.
- Cover provider-scoped fallback when Pi reports a current model owned by a
  different provider.

### Documentation

- Include the provider-scoped T3-to-Pi path in the four-flow launch description.

## [0.2.0] - 2026-08-11

### Added

- Add Pi Agent as a parallel T3 Code ACP harness with ownership-safe provider
  install/removal and T3-controlled model selection.
- Add a bounded compatibility relay for Pi 0.1.x local authentication and legacy
  ACP model/mode state without changing prompt, tool, approval, or stream traffic.
- Rename the project and npm package to provider-neutral `t3-agent-bridge`, add
  the matching primary command, and retain `t3-hermes` plus legacy state and
  ownership namespaces as compatibility surfaces.
- Add a tag-driven GitHub release workflow that verifies the version, runs the
  full suite, and publishes the package tarball with a SHA-256 checksum.

### Security and reliability

- Reject invalid mention-watcher work bounds before state or network activity.
- Bound and validate the loopback Hermes health response used by `doctor`.
- Filter Pi ACP model discovery to the explicitly configured Pi provider so T3
  cannot expose unrelated locally configured backends through the Pi instance.
- Document the one-time T3 provider-cache migration required only for Pi
  instances populated by the pre-v0.2 relay; T3 retains missing discovered
  models during an in-place refresh.

### Community

- Add contributor conduct and support policies, structured issue and pull
  request templates, code ownership, release-note categories, and monthly
  dependency update configuration.

## [0.1.1] - 2026-08-07

### Security

- Make mention routing deny-by-default and require an explicit project/provider
  authorization policy or the deliberate `--allow-all-projects` local policy.
- Treat source-thread history as bounded, role-labelled untrusted context rather
  than prompt authority.
- Fail closed on corrupt, oversized, unknown-version, or ownership-mismatched
  watcher state; bound every persisted collection.
- Redact HTTP/RPC error bodies and keep bearer values, tickets, prompts, and
  routed content out of service metadata and status.

### Reliability

- Add bounded retry/backoff and dead-letter handling so one malformed or
  unavailable source cannot starve healthy work.
- Make origination idempotent across ambiguous accepted responses.
- Migrate replay-safe v0.1.0 watcher state to v0.1.1 before dispatch; refuse
  legacy state with unresolved pending deliveries instead of dropping work.
- Harden crash recovery with ownership-token locks and a recovery barrier.
- Namespace macOS services by explicit profile and instance, snapshot an
  immutable runtime, verify activation, and roll back safely on failure.
- Add private structured service health/status and preserve recovery data on
  uninstall.

### Launch

- Add a public-safe social, profile, and YouTube launch kit.
- Add reproducible source for the 35-second launch film and its generated
  thumbnail; rendered media ships as release assets rather than npm contents.

## [0.1.0] - 2026-08-07

### Added

- Hermes as a native T3 Code provider through ACP.
- Hermes- or automation-originated visible T3 projects, threads, and turns.
- `@hermes` routing from any non-Hermes T3 thread into one linked Hermes thread.
- Reversible per-user macOS watcher service.
- Ownership-safe command, skill, provider, and LaunchAgent installation/removal.
- Durable cursors, bounded fallback deduplication, pending-intent reconciliation,
  and an interprocess routing lock.
- Ownership-safe provider install and removal.
- Loopback-only authenticated transport, redirect rejection, strict token-file
  validation, timeouts, and response/frame size limits.
- Compatibility documentation, architecture, demo recipe, and contribution and
  security policies.

[Unreleased]: https://github.com/m-check1B/t3-code-tentacles/compare/v0.4.0...HEAD
[0.1.0]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.1.0
[0.1.1]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.1.1
[0.2.0]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.2.0
[0.2.1]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.2.1
[0.3.0]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.3.0
[0.4.0]: https://github.com/m-check1B/t3-code-tentacles/releases/tag/v0.4.0
