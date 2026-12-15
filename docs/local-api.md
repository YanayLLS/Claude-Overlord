# Overlord local API

Programs on the same computer can control Overlord: list and start agents, send prompts, ask an agent something and wait for the reply, answer its permission prompts and questions, read and post in peer chat, and get events as they happen.

Turn it on under **Settings → Local API**. It is off by default. When it is off, Overlord opens no port, writes no token file and fires no webhooks.

## Connecting

While the API runs, Overlord writes `~/.overlord/api.json` (`%USERPROFILE%\.overlord\api.json` on Windows):

```json
{
  "apiVersion": 1,
  "pid": 12345,
  "port": 7790,
  "baseUrl": "http://127.0.0.1:7790/v1",
  "mcpUrl": "http://127.0.0.1:7790/mcp",
  "eventsUrl": "http://127.0.0.1:7790/v1/events",
  "token": "…"
}
```

- Read the port and the token from this file every time you connect. The port is 7790 unless that port is taken, and **New token** in Settings replaces the token.
- If the file is missing, the API is off or Overlord isn't running. Overlord deletes the file when it quits.
- Every request needs the header `Authorization: Bearer <token>`. The only exception is `GET /v1/health`.
- Overlord listens on 127.0.0.1 only. It rejects any request whose `Host` header isn't `127.0.0.1`, `localhost` or `[::1]` with the right port.
- There are no CORS headers, so web pages in a browser can't read the responses.

A program that holds the token can do anything you can do in Overlord, including approving an agent's Bash commands. Treat the token like a password.

## Discovering capabilities

Call `overlord_capabilities` first (`POST /v1/overlord_capabilities` with `{}`, or the MCP tool of the same name). It returns:

| Field | Contents |
|---|---|
| `overlord.version`, `apiVersion` | The app version, and the API contract version. `apiVersion` goes up only on a breaking change. |
| `auth` | How to authenticate and where the token file is |
| `transports` | REST, MCP, SSE and webhooks: paths, resume rules, retry schedule, error codes |
| `features` | Switches that change what you will see: `peerChat` (peer connections on), `bypassPermissions` (agents skip permission prompts, so `agent.pending` with kind `permission` is rare), `remoteControl`, `cpuSaving` (idle agents nobody has open get their CLI closed; see `sleeping`), `agentChainLimit` (agent-to-agent message chains stop after 4 until a person types) |
| `limits` | The longest `agent_ask` wait, how many events are buffered, the most webhooks allowed |
| `tools` | Every tool with its description and JSON Schema |
| `events` | Every event type with its description |

The `tools` and `events` lists are built from the same tables the server dispatches from, so a newer Overlord's new tools and events show up here with no client change.

## Calling tools (REST)

Each tool is `POST /v1/<tool>`, with the arguments as a JSON body. The response is the result as JSON.

| Status | Meaning |
|---|---|
| 400 | Bad arguments |
| 401 | Missing or wrong token |
| 404 | No such agent, conversation or tool |
| 409 | The agent isn't in a state that allows the call (for example, nothing to answer, or it is archived) |

Every error has the body `{ "error": "…" }`. `GET /v1/tools` lists every tool with its JSON Schema.

```sh
T=$(node -p "require(require('os').homedir()+'/.overlord/api.json').token")
curl -s -X POST http://127.0.0.1:7790/v1/agents_list -H "Authorization: Bearer $T" -d '{}'
curl -s -X POST http://127.0.0.1:7790/v1/agent_ask  -H "Authorization: Bearer $T" \
     -d '{"agentId":3,"text":"Which tests cover the login flow?","timeoutSec":300}'
```

| Tool | Arguments | Returns |
|---|---|---|
| `overlord_capabilities` | | Everything this Overlord supports (see [Discovering capabilities](#discovering-capabilities)) |
| `overlord_info` | | version, apiVersion, agent and peer counts |
| `agents_list` | `includeArchived?` | `{ agents: [{ id, name, title, cwd, status, pending, archived, sleeping, crashed, createdAt, sessionId, model }] }` |
| `agent_get` | `agentId` | The `agents_list` fields plus `lastPrompt`, `lastReply`, `spinner`, open `tools`, the open `question` input and `stats` |
| `agent_create` | `cwd`, `prompt?`, `title?` (chat name, kept over automatic naming; the user can still rename), `folder?` (sidebar folder by name, made when missing), `remote?` (true: remote-controllable in the Claude app even when the Remote Control setting is off) | `{ agentId }` |
| `agent_send` | `agentId`, `text` | `{ queued: true }`. The message waits until the agent is at its prompt. If it can't be delivered, an `agent.send_failed` event follows. |
| `agent_ask` | `agentId`, `text`, `timeoutSec?` (default 600, max 3600) | `{ reply, done, status }`. If the agent stops for you, `done` is false and `pending` says why (`permission` or `question`). `timedOut` or `error` appear when those happen. |
| `agent_transcript` | `agentId`, `limit?` (default 100) | `{ events, total }`: the chat view's events (`prompt`, `text`, `tool`, `turn`, …) |
| `agent_screen` | `agentId`, `chars?` | `{ text }`: the end of the terminal output, with escape codes removed |
| `permission_answer` | `agentId`, `decision` (`allow`, `allow_always` or `deny`) or `option` (1–9) | `{ sent: true }`. 409 if the agent isn't waiting on a permission. |
| `question_answer` | `agentId`, `options` (one 1-based number per question) or `text` | `{ sent: true }`. 409 if the agent isn't waiting on a question. |
| `agent_keys` | `agentId`, `keys` | Sends raw keys to the terminal (`"\r"` Enter, `"\u001b"` Esc, `"\u001b[B"` down arrow) |
| `agent_interrupt` | `agentId` | Esc: stops the turn and drops queued sends |
| `agent_archive`, `agent_unarchive`, `agent_close` | `agentId` | `{ ok: true }` |
| `agent_wake` | `agentId` | `{ woke }`: resumes an agent CPU saving put to sleep (`woke` false if it wasn't asleep). You rarely need it: `agent_send` and `agent_ask` wake it themselves. |
| `agent_focus` | `agentId` | `{ ok }`: brings the Overlord window to the front with that agent open, as clicking it in the roster. For apps that link to the agent working on something. |
| `cloud_start` | `cwd`, `prompt`, `title?` | `{ cloud, github, warning }`. Starts a chat in Claude's cloud (Claude Code on the web) as the new-chat dialog's Cloud toggle: runs `claude --cloud "<prompt>"` in `cwd` and reads the session link from its output. Returns at once with `cloud.status` `launching`; the `cloud.agent` event follows with `launched` or `failed`. `github` is false (and `warning` set) when `cwd` has no GitHub `origin`: it still launches. A cloud chat is not an agent (no terminal or worktree, not in `agents_list`). |
| `cloud_list` | | `{ cloudChats: [{ id, cwd, title, prompt, status, sessionId, url, error, createdAt, teleportedAt }] }`. `status`: `launching`, `launched` (`url` is the claude.ai/code link) or `failed` (`error`). The CLI has no progress query, so there is no `running` or `done`: open `url` for that. |
| `cloud_teleport` | `cloudId` | `{ agentId, cloud }`: starts a normal local agent running `claude --teleport <session>` in the chat's folder. 404 unknown id, 409 unless `status` is `launched`. |
| `cloud_remove` | `cloudId` | `{ ok: true }`: drops the card in Overlord; the cloud session is left alone |
| `chat_list` | | `{ peersEnabled, me, online, conversations }` |
| `chat_read` | `peer` or `group`, `limit?` | `{ messages }` |
| `chat_send` | `peer` or `group`, `text` | `{ conversation, message, offline }`. 409 if no recipient is online. |
| `events_poll` | `since?`, `types?`, `timeoutSec?` (max 60) | `{ events, seq }`. Long-poll: returns as soon as one event matches. |
| `webhook_add` | `url`, `types?` | `{ id, secret }`. The secret is shown only this once. |
| `agent_to_feature` | `agentId`, `name?`, `dryRun?` | converts an idle plain agent into feature `name`: each repo it edited gets a worktree on a new branch at that checkout's HEAD, its uncommitted files move there (files another agent also edited are copied and stay), and it resumes in its worktree with its conversation. All or nothing. `{ feature, branch, cwd, repos: [{ repo, path, moved, shared }] }`; with `dryRun`, what would move: `{ cwd, repos: [{ repo, path, branch, files, shared }] }`. 400 when the agent is working, already in a feature, or the branch exists |
| `feature_from_worktree` | `path`, `name` | the worktree entry: an existing git worktree (made anywhere) joins as feature `name` as-is, gets a port, installs deps and starts its dev server; removing it later keeps the folder. 400 for the main checkout, a detached HEAD or a non-worktree |
| `feature_remove` | `path`, `deleteBranch`?, `deleteFolder`?, `defer`? | `{ removed, folder }`: as the Remove button. Its dev server and agents stop and it leaves the sidebar. `folder` is `deleting` (in the background), `after-merge` (`defer: { pr, slug }` waits for that PR) or `kept` (made outside Overlord, without `deleteFolder`) |
| `worktree_ship` | `paths` or `feature` | `{ agentId, created }`: an agent already in one of those worktrees (newest), or a new one, is asked to commit, push and open a PR for each; with `feature`, its worktrees not yet merged. Same as clicking a status badge |
| `worktree_status` | `feature`? | `[{ path, repo, branch, base, feature, level, dirty, unpushed, ahead, pr }]`: is each worktree safe to delete. `level` is `dirty` (uncommitted files), `unpushed` (commits on no remote), `open` (pushed, not in `origin/<base>`; `pr` when open), `merged` (content is in base, squash/rebase merges included) or `unknown` |
| `repo_check` | `repo` | `{ repo, node: { ok, need, have, source } }`: the Node major the repo needs (`.nvmrc`, `.node-version`, `engines.node` or a locked package, the strictest) against `node -v` on this machine |
| `pr_repos_list` | | `{ enabled, repos, locked }`: the PR watchlist. `locked` are release repos the team watches; they can't be removed |
| `pr_repos_add` | `repos` (`owner/name` each) | the watchlist; also turns PR notifications on. Already-watched repos are skipped (case-insensitive) |
| `pr_repos_remove` | `repos` | the watchlist. 409 for a locked repo, 404 for one not watched |
| `pr_auto_merge` | `urls?` (PR urls), `on?` (default `true`) | `{ urls }` changed. Arms Fix & merge, as the PR row's Auto-merge; no `urls` = every open PR of yours that can be armed (the panel's "Auto-merge all"). `on: false` cancels. `always?`: the panel's "Always" tick (`true` keeps every PR of yours armed, new ones too; `false` unticks it and arms nothing). `merge?`: the panel's Merge switch (`false` = keep green: armed PRs get red checks and conflicts fixed but are never updated or merged, and `pr_list` shows `autoPhase: "green"` once they pass; `true` = merge once green, the default; on its own it arms nothing) |
| `usage_get` | | `{ fetchedAt, meters }`: the main login's usage meters, each `{ key, label, pct, reset, usd, tokens }` (`key`: `h` session, `w` week, `m:<model>`). `usd` and `tokens` total this window's transcripts on this machine (API prices; tokens include cache); null until the first scan. `meters` is empty before the first usage reading |
| `account_list` | | `{ main, accounts }`: the saved Claude logins (`label`, `email`, `signedIn`: false = switching to it opens a browser sign-in first) and which one is the main login |
| `agent_account` | `agentId`, `label` | `{ account }`: runs only that agent on a saved login (null = the main login), as its "Run as" menu; it restarts on it at once, resuming its chat. Unknown agent or label: 404 |
| `account_switch` | `label` | `{ main }`: switches the main login to a saved one; each agent on it restarts on the new login when idle, resuming its chat. A login that needs signing in opens the browser first; `main` stays the old one until then. Unknown label: 404 |
| `account_token` | `label` | `{ label, token, expiresAt }`: a fresh Claude token of a saved login (label or email), minted from its saved sign-in, for a local app running `claude` as that login (`CLAUDE_CODE_OAUTH_TOKEN`). Unknown login: 404; signed out: 409 |
| `pr_list` | `mine?` | `{ prs }`: each open PR in the watched repos (drafts and others' approved ones too) with `url`, `repo`, `number`, `title`, `author`, `mine`, `draft`, `checks`, `failed`, `mergeable`, `mergeState`, `reviewDecision`, `reviewRequested`, `behindBy`, `autoMerge`, `autoPhase`, `hidden` (`archived` / `muted` / `snoozed` / `null`), `heldBy` (the agent holding it) |
| `pr_merge` | `pr` (url or `owner/repo#N`) | `{ merged }`. The row's Merge; 409 with the reason when the release gate or GitHub refuses, or the PR isn't listed (closed, or its repo isn't watched) |
| `pr_approve` | `pr` | `{ approved }`. Approves on GitHub as the user; 409 when GitHub refuses |
| `pr_fix` | `pr` | `{ agentId, agent }`: the row's Fix, an agent that pushes fixes until checks are green. If one already holds the PR, that one |
| `pr_hide` | `pr`, `how` (`archive` / `mute` / `snooze`), `undo?`, `hours?` (snooze, default 24) | `{ url, hidden }`. In Overlord only; GitHub is untouched |
| `release_pause` | `on`, `until?` (ISO, default 18:00 the next day), `note?` | `{ pause }` (`{ by, at, until, note }`, or `null` when resumed). Pauses prod releases for the whole team: no release opens by itself, none merges (signing doesn't start one). Approvers only (pause and resume). Refused with 409 when a teammate's pause is live (resume it first) or you are not an approver; 400 for an end time in the past. A rollback and a standalone repo's own PR still merge while paused |
| `webhook_list` | | `{ webhooks }` (without secrets) |
| `webhook_remove` | `id` | `{ ok: true }` |

What each field means:

- `status` is `active` (working) or `waiting` (idle at its prompt).
- `pending` is `permission`, `question` or `null`: whatever the agent is waiting for you to answer.
- `sleeping` is true while CPU saving has its CLI closed (Settings → CPU saving: an idle agent nobody has open). Its `status` stays `waiting`. Anything you send it resumes the same session first, which takes a few seconds; `agent_screen` shows the screen from before it slept until then.
- A multi-question `AskUserQuestion` may end on a review screen that needs Enter. Send it with `agent_keys` and `"\r"`. `agent_screen` shows you what the agent's screen shows.

## Events

| Event | Fields |
|---|---|
| `agent.created` | agentId, cwd, name, sessionId |
| `agent.closed`, `agent.archived`, `agent.unarchived`, `agent.crashed` | agentId |
| `agent.status` | agentId, status (`active` or `waiting`) |
| `agent.sleeping` | agentId, sleeping: CPU saving closed its CLI (`true`), or it was resumed (`false`) |
| `agent.pending` | agentId, kind (`permission` or `question`): the agent now waits on you |
| `agent.pending_cleared` | agentId |
| `agent.question` | agentId, input (the full `AskUserQuestion` input: questions, options, previews) |
| `agent.prompt` | agentId, text: a prompt reached its transcript |
| `agent.message` | agentId, text: an assistant message |
| `agent.title` | agentId, title |
| `agent.tool_start` / `agent.tool_done` | agentId, toolId, tool, status |
| `agent.send_failed` | agentId, text |
| `agent.account` | agentId, running, account: the Claude login its CLI runs on changed (started, restarted on another login after `agent_account` / `account_switch` / `account_use`, or stopped); account is the saved login label, null when not running or on an unsaved main login |
| `agent.moved` | agentId, cwd, feature: the agent now works in another folder (converted to a feature with `agent_to_feature` or from the UI) |
| `cloud.agent` | cloudId, cloud (`{ id, cwd, title, prompt, status, sessionId, url, error, createdAt, teleportedAt }`): a cloud chat started or changed; `status` goes `launching` to `launched` or `failed`, and `teleportedAt` is set once it was brought to a local agent |
| `cloud.removed` | cloudId: a cloud chat card was removed (the cloud session is untouched) |
| `worktree.status` | statuses (`{ path: { level, dirty, unpushed, ahead, pr } }`): worktrees were checked for whether they are safe to delete, every 5 minutes and when a menu or Remove dialog opens; `level` as in `worktree_status` |
| `feature.repo_added` | agentId, feature, repo, path, branch: an agent in a feature edited a repo the feature did not have yet; that repo got the feature's worktree (`path`, on `branch`) and joined the feature |
| `release.paused` | pause (`{ by, at, until, note }`, or null when resumed): prod releases were paused or resumed, here or by a teammate |
| `chat.message` | conversation (`{type:'peer'\|'group', id}`), group, message: sent or received peer chat |

Every event also carries `seq` (it increases by one per event and restarts at 1 when Overlord restarts) and `at` (ISO time).

To filter events, pass exact types or prefixes ending in `.`, comma-separated: `types=agent.status,chat.`

### SSE

```js
// Node 20+: read events as they happen.
const { token, eventsUrl } = require(require('os').homedir() + '/.overlord/api.json');
const res = await fetch(eventsUrl + '?types=agent.pending,agent.status', { headers: { authorization: 'Bearer ' + token } });
for await (const chunk of res.body) process.stdout.write(Buffer.from(chunk).toString());
```

To resume after a disconnect, send `Last-Event-ID: <seq>` or add `?since=<seq>`. Overlord replays what it still holds (the last 1000 events). A `seq` higher than the current one means Overlord restarted, and you get the whole buffer.

### Webhooks

`webhook_add` registers a URL on this machine: `http://127.0.0.1`, `localhost` or `[::1]`, any port. Overlord POSTs each matching event to it as JSON, one at a time and in order.

Each request has these headers:
- `X-Overlord-Event: <type>`
- `X-Overlord-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with the secret>`

Answer with any 2xx. Overlord retries failures after 1 s, 5 s and 25 s, then drops that event. `webhook_list` shows `failures` (consecutive failed events). Webhooks persist across restarts.

## MCP

`POST /mcp` is a stateless MCP server (Streamable HTTP, with JSON responses). It offers the same tools. For example, in a Claude Code `.mcp.json`:

```json
{ "mcpServers": { "overlord": { "type": "http", "url": "http://127.0.0.1:7790/mcp",
  "headers": { "Authorization": "Bearer <token from api.json>" } } } }
```

MCP clients can't hold the SSE stream, so they get events with `events_poll`.
