# How a chat works

The mapping between yena's chat and ACP. Back to the [README](../README.md).

What every model shares (the session, history, auto mode, module chats, the console tools, `YENA.md`, skills) is the [connector](../../connector/README.md)'s; this module holds only what is gemini's own: `src/adapter.ts`, `src/runtime.ts` and `src/policy.ts`.

## Starting

gemini starts on the first need, with `--acp --admin-policy <dataDir>/policy/<chat>`, `--include-directories` for each isolated project (its file tools refuse paths outside the workspace; a folder with a comma in its name is left out) and `--model` when a chat model is set. The session then sends:

1. `initialize` (no client fs or terminal);
2. `authenticate` (the key);
3. `session/new` (cwd: yena's checkout; the only MCP server is [yena's console](#the-console-tools)) or `session/load`, which drops the history gemini replays.

## Messages and updates

| In yena | In ACP |
|---|---|
| A message | `session/prompt`, with the time and shell context as their own text blocks first |
| A picture | An `image` block before the text |
| `text-delta` events, then one `text` event per block | Text chunks. A `[MODE_UPDATE] <mode>` chunk changes the mode instead; a chunk marked `_meta.reset` (a retried answer) starts the block over |
| `thinking` and `thinking-text` | Thoughts (`**subject**` and description) |
| File cards and command boxes | Tool calls, under Claude Code's names (the connector's `map.ts`): `Bash` from the command title, `Read`, `Edit` and `Write` from the diff, `Grep`, `WebFetch` |
| The plan | yena's tool `update_plan`: gemini tells no plan over ACP, so its own tool for one is off (`useWriteTodos`) |
| The context meter, the command hints | `usage_update`, `available_commands_update` |

## Modes

Plan mode is gemini's `plan` session mode. A chat without tools and a module chat have no auto mode.

### Auto mode

The connector's `auto.ts`. Every action that would ask you goes first to a second gemini, which has no tools. It gets your last six messages and the action, and answers `allow` or `ask`.

- **Only a clear `allow` runs.** A refusal, an error, a timeout (60 s) or an action over 16,000 characters is asked, with the reason shown. It never refuses by itself.
- **Not checked:** edits inside a writable folder run without the check, as in `acceptEdits`.
- **Always asked:** the `.yenarules` ask paths and the console commands that are asked every time.
- The [policy](policy.md) holds as in every mode.
- **Cost:** it runs on `flash`, so each check costs one short request.
- Gemini's own check (Conseca) is not used: on an error it lets the action run.

## Instructions (`YENA.md`)

The connector's `instructions.ts`. The `YENA.md` of the md hub (`<YENA_DATA>/md/YENA.md`), the one every model of yena gets, goes into every start of a chat and of `chat ask`. So its text goes to Google (the user's decision).

- **Its name:** the model sees it as `GEMINI.md`. That is only a name in the text it gets; no such file exists.
- **Changing it:** with the `edit_instructions` tool, see [The console tools](#the-console-tools).
- **How:** it is written to `home/.gemini/yena-instructions.md`, a context file that only the chats' own settings (`policy/<chat>/settings.json`) name.
- **Only that file:** what it imports with `@` and `SOUL.md` are not read, a link is not followed, the first 64 KB count, and a `.yenarules` deny-read keeps it out.
- **Who does not get it:** the check of auto mode, the characters of a module chat, and a profile with `loadInstructions: false` (clan).

## During and after a turn

- **Interrupt** sends `session/cancel`. When gemini does not end the prompt within 8 s it is stopped, and the next message loads the session again.
- **Timeout:** a turn times out after 10 minutes of silence. Waiting for your answer or for a console command does not count.
- **Fork and rewind:** gemini cannot copy a session over ACP, so a fork is a new session whose first message carries the conversation so far as text (the connector's `seed.ts`, the last 200,000 characters; tool calls are not in it). A rewind carries it up to the chosen message. Files are not restored. A fork nobody wrote in is not listed.
- **Model:** `gemini model <model>` also reaches the open chats (`session/set_model`): at once, or with the next message while a chat answers.

## Several chats

- At most 8 open and 4 at work, each with its own CLI process.
- `chat ask` runs beside them, but does not continue a chat that is open.
- They run in yena's process (its service holds them for the windows); there is no background runner of the module's own.

## Module chats

Chat profiles, for example `clan` (the connector's `table.ts`, the connector's `aside.ts`).

- **The moderator** is the chat's gemini. The profile's system prompt replaces gemini's own (`GEMINI_SYSTEM_MD`). Its only tools are `Agent` and `SendMessage` of a small MCP server of yena's (`yenatable`); the admin policy denies every other one.
- **Each character** is another gemini process started the same way, with no tools, on the model of its tier: `flash-lite` for light, `flash` for standard, `pro` for strong and max. It remembers the conversation while the chat is open, stops after the profile's idle time and loads it again when called.
- **What it hears** is chat's (`createTableLog`): the message, the others' lines, and what it missed while it was silent. In a chat opened again it gets the whole talk.
- **The limits** hold in the server, not in the prompt: calls per message, one call per character, what a character is told.
- **A profile that needs any other tool** is refused.
- `chat continue` does not go back to a module chat. After a resume the moderator remembers the conversation and the characters start anew.

## The console tools

With `commandBridge` (a chat of the service or a window) the chat gets yena's console as three tools, `list_commands`, `run_command` and `read_output`, the same for every model (the connector's `console.ts`), `edit_instructions` as a fourth and `skill` as a fifth. A read-only chat (`chat ask`) and a chat without rules have none.

**The server** is an MCP server on `127.0.0.1`, one for every start of the CLI. It has a random port, a random bearer token and a random name (`yena` and 8 hex digits: a project's own config could name a server too, and must not pass for this one). It refuses a request with an `Origin` or another `Host`, and closes with the CLI.

**`edit_instructions`** changes your instructions (`YENA.md`, `GEMINI.md` for the model), because the CLI's own tools cannot write to the hub.

- It replaces one exact piece of that file and reaches nothing else in the hub.
- You confirm each change on a diff, in auto mode too. `acceptEdits` makes it at once, plan mode refuses it.
- Module chats and subchats do not have it, nor does a chat whose rules close the file to reading or writing.

**`skill`** (the connector's `skills.ts`) reads yena's skills, the same for every model: of the installed modules and of the md hub.

- Their names and descriptions are in the tool's description.
- Reading one asks nobody. Only the skill's own folder is read, and a `.yenarules` deny-read holds.
- Module chats do not have it. Without any skill there is no such tool.

**Permissions** of the other three are the console's: a `safe` command runs, a `confirm` one asks you (a `Command` prompt), a `deny` one is refused.

- "Always" holds for that command until the chat closes.
- Asked every time: `chat start`, `chat send`, `export`, the `model` and `tier` commands of any provider, and everything in plan mode.
- An interrupt takes the question back and ends the command.
- A call may take 590 s; comments in the answer's stream keep it alive meanwhile.

## Data

| Path | What it holds |
|---|---|
| `<dataDir>/history/<session>.jsonl` | yena's own record of the chats: messages, titles |
| `<dataDir>/state.json` | `{v: 1, lastSessionId, chatModel, lastModel, sandbox}` |
| `home/.gemini/tmp/` | gemini's sessions |
