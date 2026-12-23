# gemini

Gemini CLI integration for yena: the chat provider `gemini` (label `Gemini CLI`). It drives Google's official, unmodified `gemini` CLI (npm `@google/gemini-cli`) over the Agent Client Protocol (`gemini --acp`, JSON-RPC on stdin and stdout), the way Google documents it for IDE and tool integrations. It never calls the Gemini API itself.

It is a yena plugin (`runtime: "node"`, `entry: src/index.ts`, `install: bin/install`, version 0.1.6). It depends on core (the console tools' texts), chat `^0.7.54` (the contract and `registerChatProvider`) and md; rules (`^0.2.0`, what the chat may touch), account (`^0.9.4`, the `gemini-key` kind) and project are optional and loaded at runtime. Without rules the chat only talks: one admin rule refuses every tool, no shell, sandbox or extra folders, and the chat says so. It loads no UI: the views are chat's.

## Use

- A Gemini API key (Google AI Studio): `account add <name> gemini-key`, `account secret <name> key`, `account grant gemini`. `GEMINI_API_KEY` in yena's environment works too. There is no Google sign-in: since 2026-06-18 Google serves personal accounts through Antigravity CLI, and Gemini CLI stays for API keys and Code Assist.
- `gemini status` (safe), `gemini model [model]` (confirm; the model of new and open chats, or `default` for new ones), `gemini sandbox [on|off]` (deny for assistants; the shell sandbox of new chats, also the `Shell sandbox` setting in the `Gemini` settings tab).
- Chats: `chat new --provider gemini`, or make Gemini CLI the default provider in the `Chat` settings tab. `chat ask`, `chat resume`, `chat sessions`, `chat stop` work as for Claude.

## Credentials and origin

Every run uses the API key. The key is sent in ACP's `authenticate` (`methodId: "gemini-api-key"`, `_meta["api-key"]`), never put into gemini's environment, so the commands it runs do not inherit it, and never written to a file of gemini's. It is redacted from logs and from everything shown (`[gemini key]`).

The user's and the assistant's chats are recorded and resume the last session. Unattended runs (and any unknown origin) start a new session every time, are not recorded and may not resume a chat of the user's.

## Policy

Before every start the provider writes:

- `home/.gemini/settings.json`: `security.auth.selectedType = "gemini-api-key"`; auto-update, its notice, usage statistics, telemetry, hooks (`hooksConfig`), skills, IDE mode, folder trust and gemini's own sandbox off; no MCP servers; YOLO mode and permanent ("all future sessions") approvals off.
- `policy/<chat>/yena.toml` (a folder for each chat, removed when it closes), loaded with `--admin-policy`: the admin tier outranks gemini's defaults, the user tier and every "allow always" of the session. Rules (gemini matches a regex over the call's arguments as JSON):
  - deny, every tool: an argument that names a denied path (the rules module's `resolvePolicy`: its shared denies, the `.yenarules` deny-read paths and this module's `state.json`), absolute anywhere (a command line included) or relative to the workspace in the file tools;
  - deny: a file-tool path with a `..` segment; every MCP tool (`mcp_*`) but the three of yena's console, by their exact names;
  - deny writes (`write_file`, `replace`) to the rules files and deny-write paths; ask for the `.yenarules` ask-read and ask-write paths;
  - writes ask inside the isolated projects (relative paths too when the checkout itself is isolated) and are denied everywhere else (default mode; plan mode keeps gemini's own read-only rules);
  - a read-only chat (`chat ask`) denies writes and the shell; so does a chat whose sandbox is on but cannot start (the shell only).

  Gemini drops a rule without a word when its regex is over 2048 characters, compiles to over 2000 steps or repeats a group, so the rules repeat no group and a long list of paths is split (`alternatives` in `src/policy.ts`; `accepted` in `tests/helpers.ts` holds every rule to it).
- With the shell sandbox on, gemini runs inside bubblewrap (`bwrap`, `--ro-bind / /`, its own `/tmp`, an empty `/proc`, user, pid, ipc and uts namespaces, `--new-session`, `--die-with-parent`): writable are only its home and the isolated projects with their docs and stages; the rules files, deny-write paths and `settings.json` are read-only; every denied path is masked (an empty read-only tmpfs over a folder, `/dev/null` over a file). Only existing, literal paths are mounted; a path with glob characters is covered by its nearest clean parent. The network stays open. When bubblewrap cannot start (`bwrap` missing, or no user namespaces) the chat says so and runs without the sandbox and without the shell, as claude does.

gemini gets a small environment of its own (`PATH`, locale, `TZ`, proxies, `HOME`, `GEMINI_CLI_HOME`, `GEMINI_CLI_NO_RELAUNCH`, `GEMINI_SANDBOX=false`, `NO_BROWSER`); yena's other variables, credentials included, are not passed.

Permission prompts come over ACP (`session/request_permission`) and are shown by chat's prompt. Allow picks gemini's `allow_once` option (`proceed_once`) and "always" its `allow_always` (`proceed_always`, for the session); deny picks `reject_once` (`cancel`). A cancel, an interrupt or a closed chat answers `cancelled`. yena keeps gemini in its `default` mode (its `autoEdit` mode skips the policy for edits): in `acceptEdits` mode yena itself accepts an edit inside a writable folder. `ask` and a run that shows no prompts refuse every request (`denied-by-policy`). Requests the client did not offer (`fs/*`, `terminal/*`) are answered "method not found".

Residual risks:
- In auto mode a model decides what runs without a question, and it can be wrong or misled by text in the action.
- With the sandbox off, the shell runs directly in the container, through the prompts: an allowed command can read or write anything the container can. The path rules match text, so a command that builds a denied path (`cd /data; cat acc*`) or a symlink inside a project passes them; the sandbox closes both.
- Gemini's read-only file tools (`read_file`, `glob`, `grep_search`, `list_directory`, `read_many_files`) run without a prompt inside its workspace (yena's checkout and the isolated projects): a directory search can show a deny-read file that is not named in the call (gemini skips `.gitignore`d files by default). The sandbox masks existing deny-read files.
- A `.gemini/` folder in the checkout (project settings, `GEMINI.md`, commands, skills) is read by gemini as project configuration.
- A deny glob covers only files that exist at start.

## Chat

`src/session.ts` (`GeminiChatSession`, the chat module's `ChatSession`) starts gemini on the first need and sends:
- `initialize` (no client fs or terminal);
- `authenticate` (the key);
- `session/new` (cwd: yena's checkout; the only MCP server is yena's console, below) or `session/load`, which drops the history gemini replays.

gemini starts with `--acp --admin-policy <dataDir>/policy/<chat>`, `--include-directories` for each isolated project (its file tools refuse paths outside the workspace; a folder with a comma in its name is left out) and `--model` when a chat model is set.

Mapping:
- **Messages.** A message becomes `session/prompt` with the time and shell context as their own text blocks first.
- **Pictures** (gemini 0.1.3). Each one is an ACP `image` block before the text.
- **Updates.**
  - Text chunks become `text-delta` events, then one `text` event per block; gemini's `[MODE_UPDATE] <mode>` chunks change the mode instead; a chunk marked `_meta.reset` (a retried answer) starts the block over.
  - Thoughts (`**subject**` and description) become `thinking` and `thinking-text`.
  - Tool calls show under Claude Code's names (`Bash` from the command title, `Read`, `Edit` and `Write` from the diff, `Grep`, `WebFetch`, `src/map.ts`), so the chat draws them as file cards and command boxes.
  - Plans, `usage_update` and `available_commands_update` feed the plan widget, the context meter and the command hints.
- **Modes.** Plan mode is gemini's `plan` session mode; in a chat without tools and in a module chat there is no auto mode.
- **Auto mode** (`src/auto.ts`). Every action that would ask you goes first to a second gemini, which has no tools: it gets your last six messages and the action, and answers `allow` or `ask`. Only a clear `allow` runs; a refusal, an error, a timeout (60 s) or an action over 16,000 characters is asked, with the reason shown. It never refuses by itself. Edits inside a writable folder run without the check, as in `acceptEdits`; the `.yenarules` ask paths and the console commands that are asked every time always go to you. The policy above holds as in every mode. It runs on `flash`, so each check costs one short request. Gemini's own check (Conseca) is not used: on an error it lets the action run.
- **CLAUDE.md** (gemini 0.1.6, `src/instructions.ts`). The `CLAUDE.md` of the md hub (`<YENA_DATA>/md/CLAUDE.md`), the one claude's chats load, goes into every start of a chat and of `chat ask`: written to `home/.gemini/yena-instructions.md`, a context file that only the chats' own settings (`policy/<chat>/settings.json`) name. So its text goes to Google (the user's decision). Only that file: what it imports with `@` and `SOUL.md` are not read, a link is not followed, the first 64 KB count, and a `.yenarules` deny-read keeps it out. The check of auto mode, the characters of a module chat and a profile with `loadInstructions: false` (clan) do not get it.
- **Interrupt.** It sends `session/cancel`; when gemini does not end the prompt within 8 s it is stopped, and the next message loads the session again.
- **Timeout.** A turn times out after 10 minutes of silence; waiting for the user's answer or for a console command does not count.
- **Fork and rewind.** Gemini cannot copy a session over ACP, so a fork is a new session whose first message carries the conversation so far as text (`src/seed.ts`, the last 200,000 characters; tool calls are not in it). A rewind carries it up to the chosen message. Files are not restored. A fork nobody wrote in is not listed.
- **Model.** `gemini model <model>` also reaches the open chats (`session/set_model`): at once, or with the next message while a chat answers.

Chats run side by side: at most 8 open and 4 at work, each with its own CLI process. `chat ask` runs beside them, but does not continue a chat that is open. They run in yena's process (its service holds them for the windows); there is no background runner of the module's own.

**Module chats** (chat profiles, for example `clan`; `src/table.ts`, `src/aside.ts`). The chat's gemini is the moderator: gemini's own system prompt is replaced by the profile's (`GEMINI_SYSTEM_MD`) and the admin policy denies every other tool, `Agent` and `SendMessage` of a small MCP server of yena's (`yenatable`). Each character is another gemini process started the same way, with no tools, on the model of its tier: `flash-lite` for light, `flash` for standard, `pro` for strong and max; it remembers the conversation while the chat is open, stops after the profile's idle time and loads it again when called. The limit of calls per message, one call per character and what a character is told hold in the server, not in the prompt. A profile that needs any other tool is refused. `chat continue` does not go back to a module chat; after a resume the moderator remembers the conversation and the characters start anew.

yena keeps its own record of the chats in `<dataDir>/history/<session>.jsonl` (messages, titles) and `state.json` (`{v: 1, lastSessionId, chatModel, lastModel, sandbox}`); gemini keeps its sessions in `home/.gemini/tmp/`.

## Console

With `commandBridge` (a chat of the service or a window) the chat gets yena's console as three tools, `list_commands`, `run_command` and `read_output`, the same as in the claude module (`src/console.ts`). They are an MCP server on `127.0.0.1`, one for every start of the CLI, with a random port, a random bearer token and a random name (`yena` and 8 hex digits: a project's own config could name a server too, and must not pass for this one). It refuses a request with an `Origin` or another `Host`, and closes with the CLI. A read-only chat (`chat ask`) and a chat without rules have none.

A `safe` command runs, a `confirm` one asks the user (a `Command` prompt), a `deny` one is refused, as the console decides. "Always" holds for that command until the chat closes; `chat start`, `chat send`, `claude tier`, `claude auth` and `export` are asked every time, and so is everything in plan mode. An interrupt takes the question back and ends the command. A call may take 590 s; comments in the answer's stream keep it alive meanwhile.

## Install

`bin/install` takes the package from the npm registry (the `latest` version, or `GEMINI_VERSION`), checks the tarball against the registry's sha512, unpacks it into `.runtime/gemini` (one bundled script, no dependencies; it runs on yena's own node), checks that `gemini --version` runs and writes `.runtime/version`.

## Development

`./yena dev check gemini`. The tests drive a fake `gemini --acp` (`tests/helpers.ts`) and check the policy rules with a model of gemini's matcher (`decide` in `tests/helpers.ts`), also against the rules module's conformance kit (`tests/conformance.test.ts`); nothing in them runs the real CLI.

## Terms

Google documents ACP mode for programmatic control by other tools; this module drives only the official CLI with the user's own API key.
