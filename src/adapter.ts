import path from 'node:path';
import {
	createKeys,
	presentDirs,
	runtimeVersion,
	TABLE_TOOLS,
	type AgentProcess,
	type Dialect,
	type ModelAdapter,
	type ModelEnv,
	type SignIn,
	type ToolCall,
} from './deps/connector.js';

import {serverToolName, type PolicyInput} from './policy.js';
import {
	buildEnv,
	chatPolicyDir,
	forgetAsides,
	geminiPaths,
	isInstalled,
	removePolicy,
	sandboxMounts,
	sandboxProblem,
	spawnAgent,
	sweepPolicies,
	writeGeminiConfig,
	writeInstructions,
	writeVoiceConfig,
	type SpawnSpec,
} from './runtime.js';

const NOT_INSTALLED = 'Gemini CLI is not installed. Run modules/gemini/bin/install.';
const NO_KEY = 'Gemini needs an API key, and none is stored. Add one: account add <name> --kind gemini-key, then account secret <name> key';

/** The setting of the shell sandbox, in the module's state. */
export const sandboxOn = (store: ModelEnv['store']): boolean => store.read().sandbox !== 'off';

export const dialect: Dialect = {
	refused: () => 'The Gemini API key was refused',
	// Gemini names an MCP tool only in the id of its call, and tells no arguments.
	serverCall: (call: ToolCall, server: string) => {
		const prefix = serverToolName(server, '');
		return call.id.startsWith(prefix) ? {tool: call.id.slice(prefix.length).split('__')[0]!} : undefined;
	},
	modeText: /^\[MODE_UPDATE\] ([A-Za-z_]+)$/,
	stopErrors: {max_tokens: "The conversation no longer fits the model's context window; start a new chat", refusal: 'Gemini refused to answer'},
};

/** Tests replace gemini and the bubblewrap probe. */
export type Seams = {spawn?: (spec: SpawnSpec) => AgentProcess; sandboxProblem?: () => string | undefined};

export function createGemini({paths: base, store, log, env, credentials}: Omit<ModelEnv, 'busy'>, seams: Seams = {}) {
	const paths = geminiPaths(base);
	const keys = createKeys({id: 'gemini', kind: 'gemini-key', variable: 'GEMINI_API_KEY', ...(credentials && {credentials}), env, log});
	const spawn = seams.spawn ?? spawnAgent;
	const problemOf = seams.sandboxProblem ?? (() => sandboxProblem(env['PATH']));
	const key = async () => {
		const found = await keys.find();
		if (!found) throw new Error(NO_KEY);
		return found;
	};

	// The shell sandbox when it is on and works; when it is on and does not, the chat runs without it and without a shell.
	const sandboxFor = (notice: (text: string) => void): {on: boolean; shell: boolean} => {
		if (!sandboxOn(store)) return {on: false, shell: true};
		const problem = problemOf();
		if (problem === undefined) return {on: true, shell: true};
		log.warn('gemini sandbox unavailable', {problem});
		notice(`The Gemini shell sandbox cannot start (${problem}); the shell is off in this chat.`);
		return {on: false, shell: false};
	};

	const adapter: ModelAdapter<SignIn> = {
		id: 'gemini',
		name: 'Gemini',
		label: 'Gemini CLI',
		abilities: {tools: true, images: true},
		paths,
		dialect,
		// Gemini's own names of its current models.
		tiers: {light: 'flash-lite', standard: 'flash', strong: 'pro', max: 'pro'},
		alias: 'GEMINI.md',
		planTool: true,
		own: {readOnly: [paths.policyDir, paths.settingsFile], asksReadOnly: true},
		redact: keys.redact,
		admit: async () => void (await key()),

		signIn: async unattended => {
			if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
			const {account, value} = await key();
			return {
				// The key goes here and never into the environment: commands gemini runs would inherit it.
				auth: {methodId: 'gemini-api-key', _meta: {'api-key': value}},
				account,
				followUps: true,
				...(unattended && {notKept: 'A chat of yours cannot be resumed by an unattended run'}),
			};
		},

		prepare: async (_signIn, plan) => {
			const {policy, profile, cwd} = plan;
			// Without tools there is no shell to sandbox.
			const sandbox = policy.toolsOff ? {on: false, shell: false} : sandboxFor(plan.notice);
			const input: PolicyInput = {...policy, cwd: paths.projectDir, home: paths.home, shell: sandbox.shell};
			const own = buildEnv(env, paths.home);
			sweepPolicies(paths);
			const policyDir = chatPolicyDir(paths);
			const dirs = [policyDir];
			return {
				sandboxed: sandbox.on,
				start: ({server, model}) => {
					const instructions = plan.instructions();
					const withModel = model !== undefined && {model};
					if (profile) {
						const tools = policy.toolsOff || server === undefined ? [] : TABLE_TOOLS.map(t => serverToolName(server, t));
						const system = `${profile.appendSystemPrompt}${instructions !== undefined ? `\n\n${instructions}` : ''}${tools.length > 0 ? `\n\nHere the tool Agent is called ${tools[0]} and the tool SendMessage is called ${tools[1]}.` : ''}`;
						return spawn({script: paths.script, cwd, env: {...own, GEMINI_SYSTEM_MD: writeVoiceConfig(paths, policyDir, system, tools)}, policyDir, ...withModel});
					}
					writeGeminiConfig(paths, policyDir, input, server);
					return spawn({
						script: paths.script,
						cwd,
						env: {...own, ...(instructions !== undefined && {GEMINI_CLI_SYSTEM_SETTINGS_PATH: writeInstructions(paths, policyDir, instructions)})},
						policyDir,
						// What it was given to read and the files chats pass to one another too: gemini reads nothing outside its workspace. The
						// policy keeps it from writing there.
						include: presentDirs(policy.toolsOff ? [] : [...(policy.readOnlyChat ? [] : policy.writable), ...(policy.given ?? []), path.join(path.dirname(paths.dataDir), 'files', 'shared')]).filter(d => d !== paths.projectDir),
						...withModel,
						...(sandbox.on && {sandbox: sandboxMounts(paths, input)}),
					});
				},
				// It needs no sandbox, for it runs nothing.
				second: ({system, model}) => {
					const dir = chatPolicyDir(paths);
					dirs.push(dir);
					return {
						spawn: () => spawn({script: paths.script, cwd: paths.asideDir, env: {...own, GEMINI_SYSTEM_MD: writeVoiceConfig(paths, dir, system)}, policyDir: dir, ...(model !== undefined && {model})}),
						session: {cwd: paths.asideDir, mcpServers: []},
					};
				},
				close: () => dirs.forEach(removePolicy),
			};
		},

		idle: () => forgetAsides(paths),
		describe: () => [
			{label: 'Gemini CLI', value: isInstalled(paths) ? (runtimeVersion(paths.moduleDir) ?? 'installed') : '(not installed)'},
			{label: 'Shell sandbox', value: sandboxOn(store) ? 'on' : 'off'},
		],
	};
	return {adapter, paths, keys, problemOf};
}
