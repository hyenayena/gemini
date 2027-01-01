# What the model may touch

The admin policy, the shell sandbox, permission prompts and the residual risks. Back to the [README](../README.md).

What is allowed comes from the rules module's `resolvePolicy`; this module translates it into the files below before every start.

## `home/.gemini/settings.json`

- `security.auth.selectedType = "gemini-api-key"`.
- Off: auto-update and its notice, usage statistics, telemetry, hooks (`hooksConfig`), skills, IDE mode, folder trust, gemini's own sandbox, YOLO mode and permanent ("all future sessions") approvals.
- No MCP servers.

## `policy/<chat>/yena.toml`: the admin policy

A folder for each chat, removed when it closes, loaded with `--admin-policy`. The admin tier outranks gemini's defaults, the user tier and every "allow always" of the session. Gemini matches a regex over the call's arguments as JSON.

| Decision | What it covers |
|---|---|
| deny, every tool | An argument that names a denied path: the shared denies of `resolvePolicy`, the `.yenarules` deny-read paths and this module's `state.json`. Absolute anywhere (a command line included), or relative to the workspace in the file tools |
| deny | A file-tool path with a `..` segment |
| deny | Every MCP tool (`mcp_*`) but the three of yena's console, by their exact names |
| deny writes (`write_file`, `replace`) | The rules files and deny-write paths; everything outside the isolated projects |
| ask | The `.yenarules` ask-read and ask-write paths; writes inside the isolated projects (relative paths too when the checkout itself is isolated) |
| deny writes and the shell | A read-only chat (`chat ask`) |
| deny the shell | A chat whose sandbox is on but cannot start |

Writes follow this table in the default mode; plan mode keeps gemini's own read-only rules.

> **Writing a rule:** gemini drops one without a word when its regex is over 2048 characters, compiles to over 2000 steps or repeats a group. So the rules repeat no group, and a long list of paths is split (`alternatives` in `src/policy.ts`). `accepted` in `tests/helpers.ts` holds every rule to it.

## The shell sandbox

On by default (`gemini sandbox off` turns it off). Gemini runs inside bubblewrap: `bwrap`, `--ro-bind / /`, its own `/tmp`, an empty `/proc`, user, pid, ipc and uts namespaces, `--new-session`, `--die-with-parent`.

- **Writable:** only its home and the isolated projects with their docs and stages.
- **Read-only:** the rules files, deny-write paths and `settings.json`.
- **Masked:** every denied path (an empty read-only tmpfs over a folder, `/dev/null` over a file).
- **Gemini's own program:** mounted read-only as `gemini-program` in its `/tmp` and started from there, because yena installs its modules in the data root, which is closed to every chat.
- **Globs:** only existing, literal paths are mounted; a path with glob characters is covered by its nearest clean parent.
- **Network:** stays open.
- **When bubblewrap cannot start** (`bwrap` missing, or no user namespaces) the chat says so and runs without the sandbox and without the shell.

## The environment

gemini gets a small one of its own: `PATH`, locale, `TZ`, proxies, `HOME`, `GEMINI_CLI_HOME`, `GEMINI_CLI_NO_RELAUNCH`, `GEMINI_SANDBOX=false`, `NO_BROWSER`. yena's other variables, credentials included, are not passed.

## Permission prompts

They come over ACP (`session/request_permission`) and are shown by chat's prompt.

| Your answer | gemini's option |
|---|---|
| Allow | `allow_once` (`proceed_once`) |
| Always | `allow_always` (`proceed_always`, for the session) |
| Deny | `reject_once` (`cancel`) |
| A cancel, an interrupt or a closed chat | `cancelled` |

- yena keeps gemini in its `default` mode, because its `autoEdit` mode skips the policy for edits. In `acceptEdits` mode yena itself accepts an edit inside a writable folder.
- `ask` and a run that shows no prompts refuse every request (`denied-by-policy`).
- Requests the client did not offer (`fs/*`, `terminal/*`) are answered "method not found".

## Residual risks

- **Auto mode:** a model decides what runs without a question, and it can be wrong or misled by text in the action.
- **The sandbox off:** the shell runs directly in the container, through the prompts, and an allowed command can read or write anything the container can. The path rules match text, so a command that builds a denied path (`cd /data; cat acc*`) or a symlink inside a project passes them. The sandbox closes both.
- **Read-only file tools** (`read_file`, `glob`, `grep_search`, `list_directory`, `read_many_files`) run without a prompt inside gemini's workspace (yena's checkout and the isolated projects). A directory search can show a deny-read file that is not named in the call (gemini skips `.gitignore`d files by default). The sandbox masks existing deny-read files.
- **A `.gemini/` folder in the checkout** (project settings, `GEMINI.md`, commands, skills) is read by gemini as project configuration.
- **A deny glob** covers only files that exist at start.
