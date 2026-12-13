import {randomUUID} from 'node:crypto';
import type {Credentials, Logger} from '../../../src/api.js';
import {findApiKey, NO_KEY, redactKeys, type ApiKey} from './credentials.js';
import {
	isInteractive,
	makeReveal,
	makeScrub,
	type AskEnv,
	type ChatEvent,
	type ChatProvider,
	type OpenedChat,
	type OpenEnv,
	type OpenRequest,
	type Origin,
} from './deps/chat.js';
import {
	buildEnv,
	editableIn,
	gatherPolicy,
	isInstalled,
	runtimeVersion,
	sandboxMounts,
	sandboxProblem,
	spawnAgent,
	withProjects,
	writeGeminiConfig,
	type Paths,
	type SpawnSpec,
} from './runtime.js';
import {presentDirs} from './policy.js';
import {loadRulesPolicy, NO_RULES_NOTICE, type RulesPolicy} from './deps/rules.js';
import {GeminiChatSession, type AgentProcess} from './session.js';
import {isModelId, Store} from './store.js';

export type ProviderDeps = {
	paths: Paths;
	store: Store;
	log: Logger;
	credentials?: Credentials;
	env: NodeJS.ProcessEnv;
	// Tests replace gemini and the bubblewrap probe.
	spawn?: (spec: SpawnSpec) => AgentProcess;
	sandboxProblem?: () => string | undefined;
	// Tests replace the rules module (null: not installed).
	rules?: () => Promise<RulesPolicy | undefined>;
	askTimeoutMs?: number;
};

export type Hub = {
	open: {session: GeminiChatSession; interactive: boolean; startedAt: number} | undefined;
	asking: AbortController | undefined;
};

const ASK_TIMEOUT_MS = 5 * 60 * 1000;
const NOT_INSTALLED = 'Gemini CLI is not installed. Run modules/gemini/bin/install.';

// Fails closed: whatever is not known to be interactive (a missing or unexpected value included) is unattended.
const interactiveOrigin = (origin: Origin): boolean => isInteractive(origin);

export function createGeminiProvider(deps: ProviderDeps, hub: Hub): ChatProvider {
	const {paths, store, log} = deps;
	const redact = (text: string) => redactKeys(text);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);
	const probe = deps.sandboxProblem ?? (() => sandboxProblem(deps.env['PATH']));

	const key = async (): Promise<ApiKey> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		const found = await findApiKey(deps.credentials, deps.env, log);
		if (!found) throw new Error(NO_KEY);
		return found;
	};

	// The shell sandbox when it is on and works; when it is on and does not, the chat runs without it and without a shell.
	const sandboxFor = (notice: (text: string) => void): {on: boolean; shell: boolean} => {
		if (store.read().sandbox !== 'on') return {on: false, shell: true};
		const problem = probe();
		if (problem === undefined) return {on: true, shell: true};
		log.warn('gemini sandbox unavailable');
		notice(`The Gemini shell sandbox cannot start (${problem}); the shell is off in this chat.`);
		return {on: false, shell: false};
	};

	const makeSession = async (apiKey: ApiKey, opts: {resume?: string; model?: string; mode?: OpenRequest['mode']; readOnly?: boolean; record: boolean; notice: (text: string) => void}) => {
		const rules = await (deps.rules ?? loadRulesPolicy)();
		if (!rules) {
			log.warn('rules module missing: tools off');
			opts.notice(NO_RULES_NOTICE);
		}
		// Without tools there is no shell to sandbox.
		const sandbox = rules ? sandboxFor(opts.notice) : {on: false, shell: false};
		const policy = await gatherPolicy({paths, log, projects: await withProjects(paths), ...(rules && {rules})}, {shell: sandbox.shell, ...(opts.readOnly && {readOnly: true})});
		writeGeminiConfig(paths, policy);
		const env = buildEnv(deps.env, paths.home);
		const spawn = deps.spawn ?? spawnAgent;
		const spec: SpawnSpec = {
			script: paths.script,
			cwd: paths.projectDir,
			env,
			policyDir: paths.policyDir,
			include: policy.readOnlyChat ? [] : presentDirs(policy.writable).filter(d => d !== paths.projectDir),
			...(opts.model && {model: opts.model}),
			...(sandbox.on && {sandbox: sandboxMounts(paths, policy)}),
		};
		const record = opts.record;
		const session = new GeminiChatSession({
			spawn: () => spawn(spec),
			cwd: paths.projectDir,
			apiKey: apiKey.value,
			...(opts.resume && {resume: opts.resume}),
			...(opts.mode && {mode: opts.mode}),
			redact,
			log,
			editable: editableIn(policy.readOnlyChat ? [] : policy.writable),
			...((opts.readOnly || policy.toolsOff) && {denyAll: true}),
			hooks: {
				session: (id, model) => {
					if (!record) return;
					store.update({lastSessionId: id, ...(model && isModelId(model) && {lastModel: model})});
				},
				user: (id, text) => record && store.user(id, text, randomUUID()),
				assistant: (id, text) => record && store.assistant(id, text),
				turnEnd: (id, outcome) => record && store.end(id, outcome),
			},
		});
		return {session, sandboxed: sandbox.on};
	};

	const runAsk = async (text: string, fresh: boolean, interactive: boolean, io: AskEnv): Promise<void> => {
		const apiKey = await key();
		const state = store.read();
		const resume = fresh || !interactive ? undefined : state.lastSessionId;
		const {session} = await makeSession(apiKey, {
			...(resume && {resume}),
			...(state.chatModel && {model: state.chatModel}),
			readOnly: true,
			record: interactive,
			notice: io.print,
		});
		const controller = new AbortController();
		hub.asking = controller;
		const timer = setTimeout(() => controller.abort(), deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
		timer.unref?.();
		const onAbort = () => controller.abort();
		io.signal?.addEventListener('abort', onAbort, {once: true});
		const parts: string[] = [];
		try {
			io.print('Asking yena (Gemini)…');
			const outcome = await new Promise<{outcome: string; error?: string}>((resolve, reject) => {
				const off = session.subscribe((e: ChatEvent) => {
					if (e.type === 'ui' && e.event.kind === 'text') parts.push(e.event.text);
					if (e.type === 'turn-end') {
						off();
						resolve({outcome: e.outcome, ...(e.error !== undefined && {error: e.error})});
					}
				});
				controller.signal.addEventListener('abort', () => void session.interrupt(), {once: true});
				session.start().then(
					() => session.send(text),
					err => {
						off();
						reject(err);
					},
				);
			});
			if (outcome.outcome !== 'ok') throw new Error(controller.signal.aborted ? 'The ask was stopped or timed out' : (outcome.error ?? `The ask ended: ${outcome.outcome}`));
			io.print(scrub(parts.join('\n\n')));
			io.print(scrub(`[session ${(session.sessionId ?? '').slice(0, 8)} · model ${session.model ?? 'unknown'} · ${apiKey.account}]`));
		} finally {
			clearTimeout(timer);
			io.signal?.removeEventListener('abort', onAbort);
			hub.asking = undefined;
			session.close();
		}
	};

	const provider: ChatProvider = {
		id: 'gemini',
		label: 'Gemini CLI',
		modes: ['default', 'acceptEdits', 'plan'],
		redact,

		admit: async () => {
			if (hub.asking) throw new Error('An ask is already running');
			if (!(await findApiKey(deps.credentials, deps.env, log))) throw new Error(NO_KEY);
		},

		openingModel: async req => {
			const state = store.read();
			return req.model ?? state.chatModel ?? (req.fresh ? undefined : state.lastModel);
		},

		open: async (req: OpenRequest, io: OpenEnv): Promise<OpenedChat | undefined> => {
			if (hub.asking) throw new Error('An ask is already running');
			if (hub.open && hub.open.session.state !== 'closed') throw new Error('A chat is already open');
			if (req.profile) throw new Error('Gemini does not run module chats yet');
			const interactive = interactiveOrigin(req.origin);
			if (req.resume && !interactive) throw new Error('A chat of yours cannot be resumed by an unattended run');
			const apiKey = await key();
			const state = store.read();
			// Unattended runs start fresh and are not recorded: the session list is the user's.
			const resume = interactive ? (req.resume ?? (req.fresh ? undefined : state.lastSessionId)) : undefined;
			const model = req.model ?? state.chatModel;
			const {session, sandboxed} = await makeSession(apiKey, {
				...(resume && {resume}),
				...(model && {model}),
				...(req.mode && {mode: req.mode}),
				record: interactive,
				notice: io.notice,
			});
			await session.start();
			if (resume) session.title = store.title(resume);
			hub.open = {session, interactive, startedAt: Date.now()};
			log.info('chat opened', {resumed: resume !== undefined, interactive, sandboxed});
			return {
				session,
				scrub,
				reveal,
				projectDir: paths.projectDir,
				...(session.model !== undefined && {model: session.model}),
				account: apiKey.account,
				...(resume && {resume}),
				detachedWhileRunning: () => false,
				admitSend: origin => {
					if (!interactiveOrigin(origin) && interactive) throw new Error('The open chat does not take messages from unattended runs');
				},
				close: () => session.close(),
				flush: async () => {
					if (hub.open?.session === session) hub.open = undefined;
				},
			};
		},

		lastSession: async () => store.read().lastSessionId,
		sessions: async limit => store.sessions(limit),
		history: async (id, opts) => store.history(id, opts?.limit, opts?.until),
		prompts: async id => store.prompts(id),
		detail: async id => store.detail(id),
		title: async id => store.title(id),
		rename: async (id, name) => {
			store.rename(id, name);
			if (hub.open?.session.sessionId === id) hub.open.session.setTitle(name);
		},
		projectDir: () => paths.projectDir,

		running: async () => {
			const open = hub.open;
			if (!open || open.session.state === 'closed') return {sessions: [], starting: false};
			const s = open.session;
			return {
				sessions: [
					{
						kind: 'chat',
						where: 'local',
						state: s.pendingPermissions.length > 0 ? 'waiting-permission' : s.state === 'running' ? 'running' : 'idle',
						...(s.title && {title: scrub(s.title).slice(0, 80)}),
						...(s.sessionId && {session8: s.sessionId.slice(0, 8)}),
						startedAt: open.startedAt,
						pid: process.pid,
						pending: s.pendingPermissions.length,
						queued: 0,
					},
				],
				starting: false,
			};
		},

		stop: async id => {
			if (hub.asking) {
				hub.asking.abort();
				return {kind: 'ask', via: 'signal'};
			}
			const open = hub.open;
			if (!open || open.session.state === 'closed') return undefined;
			if (id !== undefined && !(open.session.sessionId ?? '').startsWith(id.toLowerCase())) {
				throw new Error(`No running session matches "${scrub(id).slice(0, 40)}". Usage: chat stop [session]`);
			}
			await open.session.interrupt();
			return {kind: 'chat', via: 'signal'};
		},

		commandHints: () => (hub.open && hub.open.session.state !== 'closed' ? [...hub.open.session.commands] : []),

		describe: async () => {
			const state = store.read();
			return [
				{label: 'Session', value: scrub(state.lastSessionId ?? '(none)')},
				{label: 'Model', value: scrub(state.lastModel ?? '(unknown)')},
				{label: 'Chat model', value: scrub(state.chatModel ?? 'default')},
				{label: 'Gemini CLI', value: isInstalled(paths) ? (runtimeVersion(paths) ?? 'installed') : '(not installed)'},
				{label: 'Shell sandbox', value: state.sandbox === 'on' ? 'on' : 'off'},
			];
		},

		ask: async (req, io) => {
			if (hub.asking) throw new Error('An ask is already running');
			if (hub.open && hub.open.session.state !== 'closed') throw new Error('A chat is open; ask there');
			await runAsk(req.text, req.fresh, interactiveOrigin(req.origin), io);
		},

		validModel: isModelId,
	};
	return provider;
}
