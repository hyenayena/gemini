import type {Command, CommandContext, Credentials, Logger, SettingOption, SettingsTab} from '../../../src/api.js';
import {findApiKey} from './credentials.js';
import {openSessions, type Hub} from './provider.js';
import {isInstalled, runtimeVersion, sandboxProblem, type Paths} from './runtime.js';
import {isModelId, type Store} from './store.js';

export type CommandDeps = {paths: Paths; store: Store; log: Logger; credentials?: Credentials; env: NodeJS.ProcessEnv; hub: Hub};

const SANDBOX_OPTIONS: SettingOption[] = [
	{value: '', label: 'Off', description: 'the shell runs directly, through the prompts and the policy'},
	{value: 'on', label: 'On', description: 'Gemini runs in bubblewrap; with no working sandbox the shell is off'},
];

export function createGeminiCommand(deps: CommandDeps): Command {
	const {paths, store, log, hub} = deps;

	const setSandbox = (value: string): void => {
		if (value !== '' && value !== 'on') throw new Error('Unknown option');
		store.update({sandbox: value === 'on' ? 'on' : undefined});
		log.info('gemini setting set', {key: 'sandbox', value: value === '' ? 'off' : value});
	};

	const settings: SettingsTab = {
		title: 'Gemini',
		settings: [
			{
				key: 'sandbox',
				label: 'Shell sandbox',
				description: 'Runs Gemini CLI in bubblewrap: writes only to the isolated projects, secrets masked; applies to new chats',
				options: SANDBOX_OPTIONS,
				get: () => store.read().sandbox ?? '',
				set: setSandbox,
			},
		],
	};

	const status = async (ctx: CommandContext): Promise<void> => {
		const state = store.read();
		let key = 'none (account add <name> --kind gemini-key)';
		try {
			const k = await findApiKey(deps.credentials, deps.env, log);
			if (k) key = k.account;
		} catch (err) {
			key = err instanceof Error ? err.message : String(err);
		}
		const sandbox = state.sandbox === 'on' ? `on${sandboxProblem(deps.env['PATH']) === undefined ? '' : ' (cannot start here: the shell is off)'}` : 'off';
		ctx.print(
			[
				`Gemini CLI: ${isInstalled(paths) ? (runtimeVersion(paths) ?? 'installed') : 'not installed (modules/gemini/bin/install)'}`,
				`API key: ${key}`,
				`Shell sandbox: ${sandbox}`,
				`Chat model: ${state.chatModel ?? 'default'}`,
				`Last session: ${state.lastSessionId ?? '(none)'}`,
			].join('\n'),
		);
	};

	const switchOpen = async (model: string, ctx: CommandContext): Promise<void> => {
		const open = openSessions(hub);
		const failed: string[] = [];
		for (const session of open) {
			await session.setModel(model).catch((err: unknown) => failed.push(err instanceof Error ? err.message : String(err)));
		}
		const done = open.length - failed.length;
		if (done > 0) ctx.print(done === 1 ? 'The open chat uses it too.' : `The ${done} open chats use it too.`);
		if (failed.length > 0) throw new Error([...new Set(failed)].join('\n'));
	};

	return {
		name: 'gemini',
		description: 'Gemini CLI: model, shell sandbox and status (chats open with chat new --provider gemini)',
		usage: 'gemini <subcommand>',
		args: [{name: 'subcommand', description: 'One of the subcommands below'}],
		agent: 'safe',
		settings,
		subcommands: [
			{name: 'status', usage: 'gemini status', description: 'Show the install, key, sandbox and model', agent: 'safe'},
			{
				name: 'model',
				usage: 'gemini model [model]',
				description: 'Show or set the model of the chats, open ones included',
				agent: 'confirm',
				args: [{name: 'model', description: 'A Gemini model id (for example gemini-2.5-pro), or default', optional: true}],
			},
			{
				name: 'sandbox',
				usage: 'gemini sandbox [on|off]',
				description: 'Show or set the shell sandbox (bubblewrap) of new chats',
				agent: 'deny',
				args: [{name: 'on|off', description: 'Turn the sandbox on or off; without it, show the setting', optional: true}],
			},
		],
		run: async (args, ctx) => {
			const [sub, ...rest] = args;
			switch (sub) {
				case undefined:
					ctx.showHelp?.(['gemini']);
					return;
				case 'status':
					return status(ctx);
				case 'model': {
					const value = rest[0];
					if (value === undefined) {
						ctx.print(`Chat model: ${store.read().chatModel ?? 'default'}`);
						return;
					}
					if (rest.length > 1) throw new Error('Usage: gemini model [model | default]');
					if (value === 'default') store.update({chatModel: undefined});
					else if (isModelId(value)) store.update({chatModel: value});
					else throw new Error(`Not a model id: "${String(value).slice(0, 64)}"`);
					ctx.print(`New chats use ${value === 'default' ? "Gemini's default model" : value}.`);
					// The default model has no name to switch to, so open chats keep theirs.
					if (value !== 'default') await switchOpen(value, ctx);
					return;
				}
				case 'sandbox': {
					const value = rest[0];
					if (value === undefined) {
						ctx.print(`Shell sandbox: ${store.read().sandbox === 'on' ? 'on' : 'off'}`);
						return;
					}
					if (rest.length > 1 || (value !== 'on' && value !== 'off')) throw new Error('Usage: gemini sandbox [on|off]');
					setSandbox(value === 'on' ? 'on' : '');
					const problem = value === 'on' ? sandboxProblem(deps.env['PATH']) : undefined;
					ctx.print(`New chats run ${value === 'on' ? 'in the sandbox' : 'without the sandbox'}.${problem ? ` It cannot start here (${problem}): until then the shell is off.` : ''}`);
					return;
				}
				default:
					throw new Error(`Unknown subcommand "${String(sub).slice(0, 40)}". See "gemini help"`);
			}
		},
	};
}
