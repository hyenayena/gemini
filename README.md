# gemini

Gemini CLI as a chat provider for yena: id `gemini`, label `Gemini CLI`. It drives Google's official, unmodified `gemini` CLI (npm `@google/gemini-cli`) over the Agent Client Protocol (`gemini --acp`, JSON-RPC on stdin and stdout). It never calls the Gemini API itself and loads no UI: the views are chat's.

| | |
|---|---|
| Category | `integration` |
| Commands | `gemini` |
| Settings | the `Gemini` tab |
| Depends on | [`connector`](../connector/README.md) (all that models share), `chat` (the contract) |
| Optional, loaded at runtime | `rules` (what the chat may touch), `account` (the `gemini-key` kind) |
| Credentials | `gemini-key: read` |
| Not exported | everything (`**`) |

Without `rules` the chat only talks: one admin rule refuses every tool, there is no shell, sandbox or extra folders, and the chat says so.

**More detail**

| Read | When you need |
|---|---|
| [docs/policy.md](docs/policy.md) | What the model may touch: the admin policy, the shell sandbox, permission prompts, residual risks |
| [docs/chat.md](docs/chat.md) | How a chat maps onto ACP: messages, modes, auto mode, fork, module chats, the console tools |

## Setup

1. Get a Gemini API key (Google AI Studio).
2. `account add <name> --kind gemini-key`, then `account secret <name> key`, then `account grant gemini`. `GEMINI_API_KEY` in yena's environment works too.
3. `chat new --provider gemini`, or make Gemini CLI the default provider in the `Chat` settings tab.

There is no Google sign-in: since 2026-06-18 Google serves personal accounts through Antigravity CLI, and Gemini CLI stays for API keys and Code Assist.

## Commands

| Command | Assistant | What it does |
|---|---|---|
| `gemini status` | safe | Shows the state |
| `gemini model [model]` | confirm | The model of new and open chats, or `default` for new ones |
| `gemini sandbox [on\|off]` | deny | The shell sandbox of new chats, on by default; also the `Shell sandbox` setting |

`chat ask`, `chat resume`, `chat sessions` and `chat stop` work as for every model.

## Credentials and origin

Every run uses the API key.

- **How it is passed:** in ACP's `authenticate` (`methodId: "gemini-api-key"`, `_meta["api-key"]`). It is never put into gemini's environment, so the commands it runs do not inherit it, and never written to a file of gemini's.
- **Redaction:** the key is replaced in logs and in everything shown (`[gemini key]`).

| Origin | Recorded | Session |
|---|---|---|
| The user, the assistant | yes | Resumes the last one |
| Unattended runs and any unknown origin | no | A new one every time; may not resume a chat of the user's |

## Install

`bin/install`:

1. takes the package from the npm registry (the `latest` version, or `GEMINI_VERSION`) and checks the tarball against the registry's sha512;
2. unpacks it into `.runtime/gemini` (one bundled script, no dependencies; it runs on yena's own node);
3. checks that `gemini --version` runs and writes `.runtime/version`.

## Development

`./yena dev check gemini`. The tests drive a fake `gemini --acp` (`tests/helpers.ts`) and check the policy rules with a model of gemini's matcher (`decide` in `tests/helpers.ts`), also against the rules module's conformance kit (`tests/conformance.test.ts`). Nothing in them runs the real CLI.

## Terms

Google documents ACP mode for programmatic control by other tools, such as IDEs; this module drives only the official CLI with the user's own API key.
