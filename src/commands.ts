import type {SettingOption} from '../../../src/api.js';
import {sandboxOn, type createGemini} from './adapter.js';
import {runtimeVersion, type CommandParts, type ModelEnv} from './deps/connector.js';
import {isInstalled} from './runtime.js';

const SANDBOX_OPTIONS: SettingOption[] = [
	{value: '', label: 'On', description: 'Gemini runs in bubblewrap; with no working sandbox the shell is off'},
	{value: 'off', label: 'Off', description: "the shell runs directly: it can reach yena's secrets and act as you"},
];

export function geminiCommand({store, log}: Pick<ModelEnv, 'store' | 'log'>, {paths, keys, problemOf}: ReturnType<typeof createGemini>): CommandParts {
	const setSandbox = (value: string): void => {
		if (value !== '' && value !== 'off') throw new Error('Unknown option');
		store.update({sandbox: value === 'off' ? 'off' : undefined});
		log.info('gemini setting set', {key: 'sandbox', value: value === '' ? 'on' : value});
	};

	return {
		description: 'Gemini CLI: model, shell sandbox and status (chats open with chat new --provider gemini)',
		modelHint: 'for example gemini-2.5-pro',
		settings: {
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
		},
		status: async () => {
			const key = await keys.find().then(
				k => k?.account ?? 'none (account add <name> --kind gemini-key)',
				(err: unknown) => (err instanceof Error ? err.message : String(err)),
			);
			return [
				`Gemini CLI: ${isInstalled(paths) ? (runtimeVersion(paths.moduleDir) ?? 'installed') : 'not installed (modules/gemini/bin/install)'}`,
				`API key: ${key}`,
				`Shell sandbox: ${sandboxOn(store) ? `on${problemOf() === undefined ? '' : ' (cannot start here: the shell is off)'}` : 'off'}`,
			];
		},
		subcommands: [
			{
				name: 'sandbox',
				usage: 'gemini sandbox [on|off]',
				description: 'Show or set the shell sandbox (bubblewrap) of new chats',
				agent: 'deny',
				args: [{name: 'on|off', description: 'Turn the sandbox on or off; without it, show the setting', optional: true}],
				run: (args, ctx) => {
					const [value] = args;
					if (value === undefined) return ctx.print(`Shell sandbox: ${sandboxOn(store) ? 'on' : 'off'}`);
					if (args.length > 1 || (value !== 'on' && value !== 'off')) throw new Error('Usage: gemini sandbox [on|off]');
					setSandbox(value === 'on' ? '' : 'off');
					const problem = value === 'on' ? problemOf() : undefined;
					ctx.print(`New chats run ${value === 'on' ? 'in the sandbox' : 'without the sandbox'}.${problem ? ` It cannot start here (${problem}): until then the shell is off.` : ''}`);
				},
			},
		],
	};
}
