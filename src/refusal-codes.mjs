// KRA-10870: the fixed refusal texts a paired turn can end with, each with one
// typed code and one plain fix. Only exact fixed texts map; anything else is
// `unknown`, so no raw error text, path or token ever gets a code's words.
// shortcut: matched by exact message, not by a typed error class; upgrade when the
// throw sites carry their code themselves (bot-connectors belongs to KRA-10869).
import { BOT_CONNECTOR_REFUSALS } from "./bot-connector-refusals.mjs";

// Slice 2 continue refusals (bridge.mjs continueThread): T3 applied nothing.
export const STEER_UNSUPPORTED = "T3 could not steer this message into the active turn; nothing was sent";
export const TURN_ALREADY_FINISHED = "The active turn ended before this message could steer it; nothing was sent";
export const STEER_NOT_READY = "The active turn cannot take a steer right now; nothing was sent";
export const DELIVERY_INTENT_UNSUPPORTED = "This T3 cannot take a steer or queue delivery intent; nothing was sent";

export const REFUSALS = Object.freeze({
  "bot_connectors.pair_again": "Pair this computer again from the Agent Jack you use, on its latest release (Settings > Local labs > pair this computer).",
  "bot_connectors.lab_not_covered": "This Local lab can't use Agent Jack's tools yet; run this Bot on Local Claude Code, Local Codex, Local Antigravity or Server.",
  "bot_connectors.new_talk": "This Talk can't take tools on this computer; start a new Talk for this Bot.",
  "bot_connectors.bot_folder": "A folder or file in this Bot's workspace on this computer is a link or the wrong type; make it a plain folder or file, then send again.",
  "bot_connectors.codex_home": "Trust this Bot's folder in Codex first, or check config.toml in the Codex home T3 uses, then send again.",
  "bot_connectors.codex_servers": "In config.toml in the Codex home T3 uses, rename or remove the server named like one of this Bot's Jack tools, and write each server as its own [mcp_servers.<name>] table, then send again.",
  "bot_connectors.codex_launch_args": "In T3's Codex settings or T3's service.env, move server definitions from the launch arguments into the Codex config file, then send again.",
  "bot_connectors.codex_home_field": "In T3's Codex settings, put the absolute path of the Codex home folder into the CODEX_HOME path field and leave the shadow home field blank, then send again.",
  "bot_connectors.codex_project_servers": "Remove the server named like one of this Bot's Jack tools from the .codex/config.toml in the folder above this Bot workspace, then send again.",
  "bot_connectors.codex_system_servers": "Remove the server named like one of this Bot's Jack tools from /etc/codex/config.toml or /etc/codex/managed_config.toml, then send again.",
  "bot_connectors.grok_home": "Trust this Bot's folder in Grok first, or check trusted_folders.toml and GROK_HOME in the Grok home T3 uses, then send again.",
  "bot_connectors.clock": "Check that this computer's clock is right, then send again.",
  "bot_connectors.admission": "Agent Jack and this computer disagree about the Bot's tools; update both, then send again.",
  "talk.still_answering": "This Talk is still answering; send again once it finishes.",
  "talk.steer_unsupported": "This Talk could not take the message into its running turn; send it as a queued message.",
  "talk.turn_already_finished": "This Talk's turn ended before the message could join it; send it as a new message.",
  "talk.steer_not_ready": "This Talk's turn can't take the message yet; send it as a queued message.",
  "talk.delivery_intent_unsupported": "Update T3 Code on this computer to steer or queue messages; send it as a normal message for now.",
  "talk.workspace_custody": "This computer refused the Talk's folder; check the Tentacles log on this computer.",
  "talk.workspace_outside_bot_root": "This computer allows paired turns only inside a Bot workspace; start a new Talk or add this folder to this computer's allowlist.",
  "model.thinking_level_twice": "This Antigravity model already sets a thinking level; drop the old -low/-medium/-high from the model or the thinking-level option.",
  "model.fast_mode_twice": "This Cursor model already sets fast mode; use composer-2.5 with the fast-mode option, or composer-2.5-fast without it.",
  "tentacles.update": "Update Tentacles on this computer, then send again.",
  "t3.unreachable": "Start T3 Code (Beta) on this computer, then send again.",
  "t3.unresponsive": "T3 Code on this computer is running but did not answer in time; send again, or restart T3 Code if it keeps happening.",
  "t3.session_restart_timeout": "T3 Code did not finish restarting this Talk's local session in time; send again.",
  "t3.projection_timeout": "T3 Code took too long to update this Talk's state; send again.",
  try_again: "This computer was busy as the turn started; send again.",
  unknown: "This computer could not run the turn; check the Tentacles log on this computer.",
});

// Every BOT_CONNECTOR_REFUSALS key needs a code here; a test fails on a new key without one.
export const BOT_CONNECTOR_CODES = Object.freeze({
  labWithoutJackTools: "bot_connectors.lab_not_covered",
  oldTalk: "bot_connectors.new_talk",
  notOwnWorkspace: "bot_connectors.new_talk",
  notBotWorkspace: "bot_connectors.new_talk",
  realDirectory: "bot_connectors.bot_folder",
  fileIsDirectory: "bot_connectors.bot_folder",
  opencodeFileNotOurs: "bot_connectors.bot_folder",
  guardFileIsDirectory: "bot_connectors.bot_folder",
  codexHomeNotDirectory: "bot_connectors.codex_home",
  codexLinkMissing: "bot_connectors.codex_home",
  codexProjectsForm: "bot_connectors.codex_home",
  codexServerClash: "bot_connectors.codex_servers",
  codexServersForm: "bot_connectors.codex_servers",
  codexLaunchArgs: "bot_connectors.codex_launch_args",
  codexHomeField: "bot_connectors.codex_home_field",
  codexSystemServers: "bot_connectors.codex_system_servers",
  codexProjectServers: "bot_connectors.codex_project_servers",
  codexChanged: "try_again",
  grokHomeNotDirectory: "bot_connectors.grok_home",
  grokHomeForm: "bot_connectors.grok_home",
  grokTrustLink: "bot_connectors.grok_home",
  grokTrustForm: "bot_connectors.grok_home",
  grokNotTrusted: "bot_connectors.grok_home",
  grokGitRepo: "bot_connectors.lab_not_covered",
  grokChanged: "try_again",
  cursorGitRepo: "bot_connectors.lab_not_covered",
  antigravityGitRepo: "bot_connectors.lab_not_covered",
  cursorFileNotOurs: "bot_connectors.bot_folder",
  antigravityFileNotOurs: "bot_connectors.bot_folder",
});

const BY_TEXT = new Map([
  ...Object.entries(BOT_CONNECTOR_CODES).map(([key, code]) => [BOT_CONNECTOR_REFUSALS[key], code]),
  ["Jack tools need this computer paired again from an updated Agent Jack (Settings > Local labs > pair this computer)", "bot_connectors.pair_again"],
  ["Bot connector metadata requires mcpServers", "bot_connectors.admission"],
  ["Bot connectors are not an admitted list", "bot_connectors.admission"],
  ["Bot connectors require exact ownership", "bot_connectors.admission"],
  ["Bot connector admission expired", "bot_connectors.clock"],
  ["Bot connectors name a host this computer is not paired with", "bot_connectors.pair_again"],
  ["This Talk is still answering. Its tools change once it finishes; try again then.", "talk.still_answering"],
  ["Local Talk workspace custody or scope refused", "talk.workspace_custody"],
  ["Remote turn refused: workspace is outside the Bot workspace root", "talk.workspace_outside_bot_root"],
  ["Thread workspace could not be resolved; continue refused before T3", "bot_connectors.new_talk"],
  ["Bridge state is busy; retry originate after the active watcher operation completes", "try_again"],
  ["Antigravity session warm-up timed out", "try_again"],
  ["Antigravity session warm-up cancelled", "try_again"],
  ["Antigravity session warm-up failed; try again", "try_again"],
  ["Antigravity Jack tools were not discovered during warm-up; try again", "try_again"],
  ["Thread already has an active turn; wait for it to finish or stop it before starting a fresh turn", "talk.still_answering"],
  ["Previous Antigravity session warm-up is still active; wait for it to finish or stop it before starting another turn", "talk.still_answering"],
  [STEER_UNSUPPORTED, "talk.steer_unsupported"],
  [TURN_ALREADY_FINISHED, "talk.turn_already_finished"],
  [STEER_NOT_READY, "talk.steer_not_ready"],
  [DELIVERY_INTENT_UNSUPPORTED, "talk.delivery_intent_unsupported"],
]);

// Texts that carry a value: matched by shape, and the value is never logged.
const BY_SHAPE = [
  [/^[a-z-]{1,40} does not accept remote parameter \S{1,200}$/, "tentacles.update"],
  [/^T3 RPC [\w.:/-]{1,80} websocket failed$/, "t3.unreachable"],
  [/^T3 RPC [\w.:/-]{1,80} timed out after [0-9]{1,7}ms$/, "t3.unresponsive"],
  [/^Timed out waiting for T3 projection: restartable session in thread [A-Za-z0-9._:-]{1,128}$/, "t3.session_restart_timeout"],
  [/^Timed out waiting for T3 projection: (?:thread [A-Za-z0-9._:-]{1,128}|project [A-Za-z0-9._:-]{1,128}|message [A-Za-z0-9._:-]{1,128} in thread [A-Za-z0-9._:-]{1,128})$/, "t3.projection_timeout"],
  [/^Timed out waiting for message [A-Za-z0-9._:-]{1,128} in thread [A-Za-z0-9._:-]{1,128}$/, "t3.projection_timeout"],
  [/^Antigravity model alias gemini-[a-z0-9.-]{1,80} conflicts with option thought_level$/, "model.thinking_level_twice"],
  [/^Cursor model alias composer-2\.5-fast conflicts with option fastMode$/, "model.fast_mode_twice"],
];

function codeOf(error) {
  if (!(error instanceof Error)) return "unknown";
  // Same test as doctor's t3_unreachable (KRA-10852): only a refused connection means T3 is not running.
  if (error instanceof TypeError && error.cause?.code === "ECONNREFUSED") return "t3.unreachable";
  // T3Client's HTTP request deadline (AbortSignal.timeout); Node's fixed text, not a caller abort.
  if (error.name === "TimeoutError" && error.message === "The operation was aborted due to timeout") return "t3.unresponsive";
  const { message } = error;
  if (typeof message !== "string") return "unknown";
  return BY_TEXT.get(message) ?? BY_SHAPE.find(([shape]) => shape.test(message))?.[1] ?? "unknown";
}

/** `{ code, text }` for a thrown refusal; `text` is the table's own words, never the error's. */
export function refusalOf(error) {
  let code;
  try { code = codeOf(error); } catch { code = "unknown"; } // A throwing `message` getter still logs.
  return { code, text: REFUSALS[code] };
}
