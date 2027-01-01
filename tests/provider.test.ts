import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {CredentialAccount, Credentials} from '../../../src/api.js';
import {createGemini} from '../src/adapter.js';
import {geminiPaths, type SpawnSpec} from '../src/runtime.js';
import {createHub, createModelCommand, createModelProvider, modelPaths, setChatLimit, Store, type ChatProfile, type ChatSession, type OpenedChat, type UiEvent} from '../src/deps/testing.js';
import {geminiCommand} from '../src/commands.js';
import {FakeAgent, fakeBridge, mcp, noopLog, tick} from './helpers.js';

const KEY = 'AIza' + 'K3y_'.repeat(9);

const setup = (opts: {key?: boolean; sandbox?: 'off'; problem?: string; noRules?: boolean; onPrompt?: (agent: FakeAgent) => void; onAgent?: (agent: FakeAgent) => void} = {}) => {
	const root = mkdtempSync(path.join(tmpdir(), 'gemini-provider-'));
	const moduleDir = path.join(root, 'modules', 'gemini');
	mkdirSync(path.join(moduleDir, '.runtime', 'gemini', 'bundle'), {recursive: true});
	writeFileSync(path.join(moduleDir, '.runtime', 'gemini', 'bundle', 'gemini.js'), '');
	const dataDir = path.join(root, 'data', 'gemini');
	mkdirSync(dataDir, {recursive: true});
	const paths = geminiPaths(modelPaths(dataDir, moduleDir));
	const accounts: CredentialAccount[] = opts.key ? [{name: 'mykey', kind: 'gemini-key', fields: {}, secrets: ['key'], disabled: false, missing: []}] : [];
	const credentials: Credentials = {
		available: () => true,
		grants: async () => [],
		list: async () => accounts,
		read: async () => KEY,
		write: async () => undefined,
		create: async () => accounts[0]!,
		remove: async () => undefined,
	};
	const store = new Store(paths.stateFile, paths.historyDir);
	if (opts.sandbox) store.update({sandbox: opts.sandbox});
	const agents: FakeAgent[] = [];
	const spawns: SpawnSpec[] = [];
	// The policy file as each start saw it.
	const policies: string[] = [];
	const hub = createHub();
	const env = {paths, store, log: noopLog, credentials, env: {PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-secret', GEMINI_API_KEY: ''}};
	const made = createGemini(
		env,
		{
			sandboxProblem: () => opts.problem,
			spawn: spec => {
				spawns.push(spec);
				policies.push(readFileSync(path.join(spec.policyDir, 'yena.toml'), 'utf8'));
				const agent = new FakeAgent(`sess-${agents.length + 1}`);
				opts.onAgent?.(agent);
				agent.handlers['session/prompt'] = (_p, msg) => {
					opts.onPrompt?.(agent);
					agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `answer to ${_p.prompt.at(-1).text}`}});
					setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 2);
					return undefined;
				};
				agents.push(agent);
				return agent.process();
			},
		},
	);
	const provider = createModelProvider(made.adapter, {store, log: noopLog, ...(opts.noRules && {rules: async () => undefined})}, hub);
	const command = createModelCommand(made.adapter, {store, hub, log: noopLog}, geminiCommand(env, made));
	return {provider, command, paths, store, agents, spawns, policies, hub};
};

const notices: string[] = [];
const say = (session: ChatSession, text: string): Promise<void> =>
	new Promise(resolve => {
		const off = session.subscribe(e => {
			if (e.type !== 'turn-end') return;
			off();
			resolve();
		});
		session.send(text);
	});

const io = {print: () => undefined, notice: (t: string) => void notices.push(t), wait: async () => true};

test('a chat runs on the key, sent in the request, with yena-only settings, the admin policy and a clean environment', async () => {
	const {provider, paths, agents, spawns, store} = setup({key: true});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.deepEqual(agents[0]!.received[1]!.params, {methodId: 'gemini-api-key', _meta: {'api-key': KEY}});
	assert.equal(opened.account, 'mykey');
	const spec = spawns[0]!;
	assert.equal(spec.env['HOME'], paths.home);
	assert.equal(spec.env['GEMINI_API_KEY'], undefined);
	assert.equal(spec.env['ANTHROPIC_API_KEY'], undefined);
	assert.equal(path.dirname(spec.policyDir), paths.policyDir);
	assert.ok(spec.sandbox, 'the shell is sandboxed unless the user turned that off');
	assert.deepEqual(spec.include, []);
	assert.match(readFileSync(paths.settingsFile, 'utf8'), /"selectedType": "gemini-api-key"/);
	assert.match(readFileSync(path.join(spawns[0]!.policyDir, 'yena.toml'), 'utf8'), /decision = "deny"/);
	assert.equal(store.read().lastSessionId, undefined, '`chat continue` does not go back to a chat nobody wrote in');
	await say(opened.session, 'hi');
	assert.equal(store.read().lastSessionId, 'sess-1');
	await assert.rejects(provider.open({origin: 'user', fresh: false}, io), /This chat is already open/);
	assert.throws(() => opened.admitSend('unattended'), /does not take messages from unattended runs/);
	assert.throws(() => opened.admitSend('module'));
	for (const origin of ['report', 'event'] as const) opened.admitSend(origin);
	opened.close();
	await opened.flush();
	assert.equal(provider.redact(`key ${KEY}`), 'key [gemini key]');
});

test('without a key every run is refused', async () => {
	const none = setup({});
	await assert.rejects(none.provider.admit('user'), /needs an API key/);
	await assert.rejects(none.provider.open({origin: 'user', fresh: true}, io), /needs an API key/);
});

test('an unattended run starts fresh, is not recorded and cannot resume a chat of yours', async () => {
	const {provider, agents, store} = setup({key: true});
	store.update({lastSessionId: 'old-1'});
	await provider.admit('unattended');
	const opened = await provider.open({origin: 'unattended', fresh: false}, io);
	assert.ok(opened);
	assert.equal(agents[0]!.received[2]!.method, 'session/new');
	assert.equal(store.read().lastSessionId, 'old-1');
	opened.close();
	await opened.flush();
	await assert.rejects(provider.open({origin: 'unattended', fresh: false, resume: 'old-1'}, io), /cannot be resumed by an unattended run/);
});

test('the sandbox wraps gemini in bubblewrap; when it cannot start the shell is off and the chat says so', async () => {
	const on = setup({key: true});
	const opened = await on.provider.open({origin: 'user', fresh: true}, io);
	const mounts = on.spawns[0]!.sandbox!;
	assert.ok(mounts.includes('--ro-bind') && mounts.includes(on.paths.home));
	assert.doesNotMatch(readFileSync(path.join(on.spawns[0]!.policyDir, 'yena.toml'), 'utf8'), /toolName = "run_shell_command"/);
	opened!.close();
	await opened!.flush();

	notices.length = 0;
	const broken = setup({key: true, problem: 'bubblewrap is not installed'});
	const second = await broken.provider.open({origin: 'user', fresh: true}, io);
	assert.equal(broken.spawns[0]!.sandbox, undefined);
	assert.match(readFileSync(path.join(broken.spawns[0]!.policyDir, 'yena.toml'), 'utf8'), /toolName = "run_shell_command"\ndecision = "deny"/);
	assert.match(notices[0]!, /shell is off/);
	second!.close();
	await second!.flush();
});

test('without the rules module the chat only talks: every tool refused, no shell, sandbox or extra folders, and it says so', async () => {
	notices.length = 0;
	let permission: unknown;
	const {provider, paths, spawns} = setup({
		key: true,
		noRules: true,
		onPrompt: agent =>
			void agent
				.ask('session/request_permission', {
					sessionId: 'sess-1',
					toolCall: {toolCallId: 'r', title: 'read', kind: 'read'},
					options: [
						{optionId: 'y', name: 'Allow', kind: 'allow_once'},
						{optionId: 'n', name: 'Reject', kind: 'reject_once'},
					],
				})
				.then(r => (permission = r.result)),
	});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.match(notices[0]!, /rules module is not installed/);
	assert.equal(spawns[0]!.sandbox, undefined);
	assert.deepEqual(spawns[0]!.include, []);
	const policy = readFileSync(path.join(spawns[0]!.policyDir, 'yena.toml'), 'utf8');
	assert.equal(policy.match(/\[\[rule\]\]/g)?.length, 1);
	assert.match(policy, /toolName = "\*"\ndecision = "deny"\npriority = 999/);
	opened.session.send('hi');
	while (permission === undefined) await new Promise(r => setTimeout(r, 2));
	assert.deepEqual(permission, {outcome: {outcome: 'selected', optionId: 'n'}});
	opened.close();
	await opened.flush();
});

test('ask: a read-only one-shot that prints the answer and records it', async () => {
	const {provider, policies, store} = setup({key: true});
	const lines: string[] = [];
	await provider.ask({origin: 'user', text: 'what is up', fresh: true}, {print: t => lines.push(t)});
	assert.ok(lines.includes('answer to what is up'));
	assert.match(lines.at(-1)!, /^\[session sess-1 · model gemini-2\.5-pro · mykey\]$/);
	assert.match(policies[0]!, /denyMessage = "This chat is read-only"/);
	assert.deepEqual(store.history('sess-1'), [
		{role: 'user', text: 'what is up'},
		{role: 'assistant', text: 'answer to what is up'},
	]);
});

test('sessions, history, rename and the chat model', async () => {
	const {provider, store, spawns} = setup({key: true});
	store.update({chatModel: 'gemini-2.5-flash'});
	assert.equal(await provider.openingModel!({origin: 'user', fresh: true}), 'gemini-2.5-flash');
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.equal(spawns[0]!.model, 'gemini-2.5-flash');
	opened!.session.send('hello');
	while (opened!.session.state === 'running') await new Promise(r => setTimeout(r, 2));
	await provider.rename('sess-1', 'Greeting');
	assert.equal(opened!.session.title, 'Greeting');
	const list = await provider.sessions(5);
	assert.equal(list[0]!.title, 'Greeting');
	assert.equal((await provider.running()).sessions.length, 1);
	opened!.close();
	await opened!.flush();
	assert.equal((await provider.running()).sessions.length, 0);
	assert.equal(provider.validModel('gemini-2.5-pro'), true);
	assert.equal(provider.validModel('rm -rf'), false);
});

const idle = async (session: {state: string}): Promise<void> => {
	while (session.state === 'running') await tick(2);
};

const hold = (agent: FakeAgent): void => {
	agent.handlers['session/prompt'] = () => undefined;
	agent.events.on('session/cancel', () => agent.reply(agent.received.filter(m => m.method === 'session/prompt').at(-1)!.id!, {stopReason: 'cancelled'}));
};

test('chats run side by side: their own answers, as many at work as the user allows, stopped one by one', async () => {
	const {provider, agents, hub} = setup({key: true});
	const chats: OpenedChat[] = [];
	for (let i = 0; i < 8; i++) chats.push((await provider.open({origin: 'user', fresh: true}, io))!);
	chats[0]!.session.send('one');
	chats[1]!.session.send('two');
	await Promise.all([idle(chats[0]!.session), idle(chats[1]!.session)]);
	assert.deepEqual((await provider.history('sess-1')).map(m => m.text), ['one', 'answer to one']);
	assert.deepEqual((await provider.history('sess-2')).map(m => m.text), ['two', 'answer to two']);

	agents.forEach(hold);
	setChatLimit(4);
	after(() => setChatLimit(undefined));
	for (let i = 0; i < 4; i++) chats[i]!.session.send('work');
	assert.throws(() => chats[5]!.session.send('more'), /4 chats are working right now/);
	assert.equal(chats[5]!.session.state, 'idle');
	const running = await provider.running();
	assert.equal(running.sessions.length, 8);
	assert.equal(running.sessions.filter(s => s.state === 'running').length, 4);
	while (agents.slice(0, 4).some(a => !a.received.some(m => m.method === 'session/prompt' && m.params.prompt.at(-1).text === 'work'))) await tick(2);
	await assert.rejects(provider.stop('nope'), /No running session matches/);
	await assert.rejects(provider.stop('sess-'), /Several running sessions match/);
	await provider.stop('sess-2');
	await idle(chats[1]!.session);
	assert.equal(chats[0]!.session.state, 'running');
	await provider.stop();
	await Promise.all(chats.map(c => idle(c.session)));

	chats[7]!.close();
	await chats[7]!.flush();
	await assert.rejects(provider.open({origin: 'user', fresh: false, resume: 'sess-3'}, io), /This chat is already open/);
	for (const c of chats) {
		c.close();
		await c.flush();
	}
	assert.equal(hub.open.size, 0);
});

test('an ask runs beside the chats, but not in a chat that is open', async () => {
	const {provider, agents, spawns} = setup({key: true});
	const opened = (await provider.open({origin: 'user', fresh: true}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))}))!;
	assert.equal(agents[0]!.received[2]!.params.mcpServers.length, 1);
	await say(opened.session, 'hi');
	await assert.rejects(provider.ask({origin: 'user', text: 'x', fresh: false}, {print: () => undefined}), /That chat is open; ask there/);
	const lines: string[] = [];
	const first = provider.ask({origin: 'user', text: 'x', fresh: true}, {print: t => lines.push(t)});
	await assert.rejects(provider.ask({origin: 'user', text: 'y', fresh: true}, {print: () => undefined}), /An ask is already running/);
	await first;
	assert.ok(lines.includes('answer to x'));
	assert.deepEqual(agents[1]!.received[2]!.params.mcpServers, [], 'an ask has no console');
	assert.notEqual(spawns[0]!.policyDir, spawns[1]!.policyDir);
	assert.ok(!existsSync(spawns[1]!.policyDir) && existsSync(spawns[0]!.policyDir));
	opened.close();
	await opened.flush();
});

test('a new model reaches the open chats', async () => {
	const {provider, agents, command} = setup({key: true});
	const lines: string[] = [];
	const ctx = {print: (t: string) => void lines.push(t)} as unknown as Parameters<typeof command.run>[1];
	const a = (await provider.open({origin: 'user', fresh: true}, io))!;
	const b = (await provider.open({origin: 'user', fresh: true}, io))!;
	await command.run(['model', 'model-x'], ctx);
	for (const agent of agents) assert.deepEqual(agent.received.at(-1)!.params, {sessionId: agent.id, modelId: 'model-x'});
	assert.equal(a.session.model, 'model-x');
	assert.deepEqual(lines, ['New chats use model-x.', 'The 2 open chats use it too.']);
	agents[1]!.handlers['session/set_model'] = () => Promise.reject(new Error('unknown model id'));
	await assert.rejects(command.run(['model', 'model-y'], ctx) as Promise<void>, /Gemini did not take the model model-y: unknown model id/);
	assert.equal(a.session.model, 'model-y');
	assert.equal(b.session.model, 'model-x');
	for (const c of [a, b]) {
		c.close();
		await c.flush();
	}
});

test('a fork is a new gemini session told the conversation so far; a rewind tells it up to the chosen message', async () => {
	const {provider, agents, store} = setup({key: true});
	const source = (await provider.open({origin: 'user', fresh: true}, io))!;
	for (const text of ['one', 'two']) {
		source.session.send(text);
		await idle(source.session);
	}
	const [first, second] = await provider.prompts('sess-1');
	const back = (await provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true, resumeAt: first!.uuid, historyUntil: second!.uuid}, io))!;
	assert.equal(agents[1]!.received[2]!.method, 'session/new');
	assert.deepEqual((await provider.history('sess-2')).map(m => m.text), ['one', 'answer to one']);
	assert.equal((await provider.history('sess-1')).length, 4, 'the source stays whole');
	assert.deepEqual((await provider.sessions()).map(s => s.sessionId), ['sess-1'], 'an unsent fork is not listed');
	back.session.send('/help', {command: true});
	await idle(back.session);
	assert.equal(agents[1]!.received.at(-1)!.params.prompt.length, 1, 'a command goes alone');
	back.session.send('three');
	await idle(back.session);
	const prompt = agents[1]!.received.at(-1)!.params.prompt;
	assert.equal(prompt.length, 2);
	assert.match(prompt[0].text, /<earlier-conversation>\nUser: one\n\nYou: answer to one\n<\/earlier-conversation>$/);
	back.session.send('four');
	await idle(back.session);
	assert.equal(agents[1]!.received.at(-1)!.params.prompt.length, 1, 'told once');
	for (const c of [source, back]) {
		c.close();
		await c.flush();
	}
	assert.equal(store.unsent('sess-2'), false);
	await assert.rejects(provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true, resumeAt: 'nope'}, io), /not in the record/);
});

test('a fork nobody wrote in is told the conversation again when it is opened later', async () => {
	const {provider, agents} = setup({key: true});
	const source = (await provider.open({origin: 'user', fresh: true}, io))!;
	source.session.send('one');
	await idle(source.session);
	const fork = (await provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true}, io))!;
	fork.close();
	await fork.flush();
	const again = (await provider.open({origin: 'user', fresh: false}, io))!;
	assert.equal(agents[2]!.received[2]!.method, 'session/new');
	again.session.send('two');
	await idle(again.session);
	assert.match(agents[2]!.received.at(-1)!.params.prompt[0].text, /User: one/);
	for (const c of [source, again]) {
		c.close();
		await c.flush();
	}
});

// A module's profile, as `clan` gives it.
const clan: ChatProfile = {
	id: 'clan',
	owner: 'clan',
	appendSystemPrompt: 'You are the moderator',
	mainTools: ['Agent', 'SendMessage'],
	agents: {skeptic: {label: 'Skeptic', description: 'doubts', prompt: 'You doubt everything', tone: 'blue'}},
};

test('a module chat: the moderator has the prompt of the profile and only its agents, each a gemini with no tools', async () => {
	const {provider, paths, agents, spawns, policies, store} = setup({key: true});
	const opened = (await provider.open({origin: 'user', fresh: true, profile: clan}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))}))!;
	const made = agents[0]!.received.find(m => m.method === 'session/new')!.params;
	assert.equal(made.cwd, paths.tableDir);
	assert.deepEqual(made.mcpServers.map((s: {name: string}) => s.name), ['yenatable'], 'not the console of yena');
	assert.match(readFileSync(spawns[0]!.env['GEMINI_SYSTEM_MD']!, 'utf8'), /^You are the moderator[\s\S]*mcp_yenatable_Agent/);
	const rules = policies[0]!;
	assert.match(rules, /mcp_yenatable_Agent/);
	assert.match(rules, /toolName = "\*"/);
	assert.equal(store.read().lastSessionId, undefined, '`chat continue` does not open a module chat');

	const events: UiEvent[] = [];
	opened.session.subscribe(e => e.type === 'ui' && events.push(e.event));
	agents[0]!.handlers['session/prompt'] = (_p, msg) => {
		void mcp(made.mcpServers[0], 'tools/call', {name: 'Agent', arguments: {subagent_type: 'skeptic', prompt: 'is it so?'}}).then(r => {
			agents[0]!.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `it said ${r.result.content[0].text}`}});
			agents[0]!.reply(msg.id!, {stopReason: 'end_turn'});
		});
		return undefined;
	};
	opened.session.send('hello');
	while (!events.some(e => e.kind === 'result')) await tick(2);
	const voice = agents[1]!.received.find(m => m.method === 'session/new')!.params;
	assert.deepEqual(voice, {cwd: paths.asideDir, mcpServers: []});
	assert.equal(readFileSync(spawns[1]!.env['GEMINI_SYSTEM_MD']!, 'utf8').trim(), 'You doubt everything');
	assert.equal(spawns[1]!.model, 'flash-lite');
	assert.doesNotMatch(policies[1]!, /decision = "allow"/);
	assert.match(policies[1]!, /toolName = "\*"/);
	assert.ok(events.some(e => e.kind === 'text' && e.text === 'it said answer to is it so?'));
	assert.deepEqual(events.filter(e => e.kind === 'tool-use').map(e => e.kind === 'tool-use' && e.name), ['Agent']);
	opened.session.setMode('auto');
	assert.equal(opened.session.mode, 'default');
	const dirs = spawns.map(s => s.policyDir);
	opened.close();
	await opened.flush();
	assert.ok(agents[1]!.killed.length > 0, 'the agents stop with the chat');
	assert.deepEqual(dirs.filter(d => existsSync(d)), []);
	await assert.rejects(provider.open({origin: 'user', fresh: true, profile: {...clan, mainTools: ['Bash']}}, io), /not Bash/);
});

test('auto mode asks a second gemini that has no tools', async () => {
	const {provider, paths, agents, spawns, policies} = setup({key: true});
	const opened = (await provider.open({origin: 'user', fresh: true, mode: 'auto'}, io))!;
	assert.equal(opened.session.mode, 'auto');
	let outcome: unknown;
	agents[0]!.handlers['session/prompt'] = (_p, msg) => {
		void agents[0]!
			.ask('session/request_permission', {sessionId: 'sess-1', toolCall: {toolCallId: 'r', title: 'ls', kind: 'execute', rawInput: {command: 'ls'}}, options: [{optionId: 'y', name: 'Allow', kind: 'allow_once'}, {optionId: 'n', name: 'Reject', kind: 'reject_once'}]})
			.then(r => {
				outcome = r.result.outcome;
				agents[0]!.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	opened.session.send('list');
	// The stand-in answers with something that is no verdict, so the user is asked.
	while (opened.session.pendingPermissions.length === 0) await tick(2);
	assert.equal(agents[1]!.received.find(m => m.method === 'session/new')!.params.cwd, paths.asideDir);
	assert.match(readFileSync(spawns[1]!.env['GEMINI_SYSTEM_MD']!, 'utf8'), /safety check/);
	assert.doesNotMatch(policies[1]!, /decision = "allow"/);
	opened.session.answerPermission(opened.session.pendingPermissions[0]!.id, {kind: 'allow'});
	while (outcome === undefined) await tick(2);
	assert.deepEqual(outcome, {outcome: 'selected', optionId: 'y'});
	opened.close();
	await opened.flush();
});

test('the YENA.md of the md hub goes to every chat, not to a clan', async () => {
	const {provider, paths, spawns} = setup({key: true});
	const start = async (extra: object) => {
		const opened = (await provider.open({origin: 'user', fresh: true, ...extra}, io))!;
		const file = spawns.at(-1)!.env['GEMINI_CLI_SYSTEM_SETTINGS_PATH'];
		const settings = file === undefined ? undefined : JSON.parse(readFileSync(file, 'utf8'));
		opened.close();
		await opened.flush();
		return settings;
	};
	assert.equal(await start({}), undefined, 'there is none');
	mkdirSync(paths.hubDir, {recursive: true});
	writeFileSync(path.join(paths.hubDir, 'YENA.md'), 'Answer in Ukrainian.\n```sh\nls\n```\n@SOUL.md');
	assert.deepEqual(await start({}), {context: {fileName: ['GEMINI.md', 'yena-instructions.md']}});
	const text = readFileSync(path.join(paths.geminiHome, 'yena-instructions.md'), 'utf8');
	assert.match(text, /^````md\n[\s\S]*Answer in Ukrainian\.[\s\S]*@SOUL\.md\n````\n$/);
	assert.equal(await start({profile: {...clan, loadInstructions: false}}), undefined);
	assert.doesNotMatch(readFileSync(path.join(paths.geminiHome, 'settings.json'), 'utf8'), /yena-instructions/);
});

test('a subchat writes only in its workspace, and only while the project is isolated', async () => {
	const {provider, paths, policies} = setup({key: true});
	const data = path.dirname(paths.dataDir);
	const workplace = path.join(path.dirname(data), 'workplace');
	const tree = path.join(workplace, 'app', '.yena-worktrees', 'x');
	mkdirSync(tree, {recursive: true});
	mkdirSync(path.join(data, 'project'), {recursive: true});
	writeFileSync(path.join(data, 'project', 'state.json'), JSON.stringify({v: 1, workplace, stage: path.join(path.dirname(data), 'stage'), session: {isolated: ['app'], stages: []}}));
	const written: string[] = [];
	for (const workspace of [undefined, {write: [tree, path.join(workplace, 'other')]}, {write: []}]) {
		const opened = await provider.open({origin: workspace ? 'assistant' : 'user', fresh: true, ...(workspace && {workspace})}, io);
		assert.ok(opened);
		written.push(policies.at(-1)!);
		opened.close();
		await opened.flush();
	}
	const has = (text: string, dir: string): boolean => text.replaceAll('\\', '').includes(dir);
	assert.deepEqual(written.map(w => [has(w, path.join(workplace, 'app')), has(w, tree), has(w, path.join(workplace, 'other'))]), [[true, false, false], [true, true, false], [false, false, false]]);
});

test('an ordinary chat may change the instructions and read the skills; an ask, a module chat and (the instructions) a subchat may not', async () => {
	const {provider, paths, agents} = setup({key: true});
	mkdirSync(paths.hubDir, {recursive: true});
	const file = path.join(paths.hubDir, 'YENA.md');
	writeFileSync(file, 'old rule');
	mkdirSync(path.join(paths.hubDir, 'skills', 'notes'), {recursive: true});
	writeFileSync(path.join(paths.hubDir, 'skills', 'notes', 'SKILL.md'), 'How to take notes');
	const withBridge = {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))};
	const tools = async (req: object): Promise<string[]> => {
		const opened = (await provider.open({origin: 'user', fresh: true, ...req}, withBridge))!;
		const [entry] = agents.at(-1)!.received.find(m => m.method === 'session/new')!.params.mcpServers;
		const names = (await mcp(entry, 'tools/list', {})).result.tools.map((t: {name: string}) => t.name);
		opened.close();
		await opened.flush();
		return names;
	};
	assert.ok((await tools({})).includes('edit_instructions'));
	assert.ok((await tools({})).includes('skill'));
	assert.ok((await tools({})).includes('update_plan'));
	assert.ok(!(await tools({profile: clan})).includes('update_plan'));
	assert.ok(!(await tools({profile: clan})).includes('edit_instructions'));
	assert.ok(!(await tools({profile: clan})).includes('skill'));
	assert.ok(!(await tools({origin: 'assistant', workspace: {write: []}})).includes('edit_instructions'));
});
