import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent} from '../src/deps/chat.js';
import {GeminiChatSession, type GeminiSessionOptions} from '../src/session.js';
import {FakeAgent, fakeBridge, mcp, noopLog, tick} from './helpers.js';

const KEY = 'AIza' + 'k'.repeat(35);

const make = (agent: FakeAgent, extra: Partial<GeminiSessionOptions> = {}) => {
	const events: ChatEvent[] = [];
	const session = new GeminiChatSession({spawn: () => agent.process(), cwd: '/app', apiKey: KEY, redact: s => s, log: noopLog, ...extra});
	session.subscribe(e => events.push(e));
	return {session, events};
};

const turnEnd = (events: ChatEvent[]) =>
	new Promise<Extract<ChatEvent, {type: 'turn-end'}>>(resolve => {
		const check = () => {
			const e = events.find(x => x.type === 'turn-end');
			if (e && e.type === 'turn-end') resolve(e);
			else setTimeout(check, 2);
		};
		check();
	});

test('start: initialize, sign in with the key in the request, open a session', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent);
	await session.start();
	const methods = agent.received.map(m => m.method);
	assert.deepEqual(methods, ['initialize', 'authenticate', 'session/new']);
	assert.deepEqual(agent.received[1]!.params, {methodId: 'gemini-api-key', _meta: {'api-key': KEY}});
	assert.deepEqual(agent.received[0]!.params.clientCapabilities, {fs: {readTextFile: false, writeTextFile: false}, terminal: false});
	assert.deepEqual(agent.received[2]!.params.mcpServers, []);
	assert.equal(session.sessionId, 'sess-1');
	assert.equal(session.model, 'gemini-2.5-pro');
	assert.ok(events.some(e => e.type === 'ui' && e.event.kind === 'session'));
	session.close();
});

test('a resumed chat loads the session and drops the replayed history', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/load'] = () => {
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'old answer'}}, 'old-1');
		return {};
	};
	const {session, events} = make(agent, {resume: 'old-1'});
	await session.start();
	assert.equal(agent.received[2]!.method, 'session/load');
	assert.equal(agent.received[2]!.params.sessionId, 'old-1');
	await tick(5);
	assert.ok(!events.some(e => e.type === 'ui' && e.event.kind === 'text-delta'));
	session.close();
});

test('a turn: text, thinking, a tool call, the end', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/prompt'] = (params, msg) => {
		assert.deepEqual(params.prompt, [{type: 'text', text: 'hi'}]);
		agent.update({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'hmm'}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Hello '}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'there'}});
		agent.update({sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'in_progress', content: []});
		agent.update({sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'a\nb'}}]});
		agent.update({sessionUpdate: 'plan', entries: [{content: 'Look', status: 'completed', priority: 'high'}]});
		setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 5);
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('hi');
	assert.equal(session.state, 'running');
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'ok');
	assert.equal(end.summary?.tools, 1);
	const ui = events.flatMap(e => (e.type === 'ui' ? [e.event] : []));
	const kinds = ui.map(e => e.kind);
	assert.deepEqual(kinds.filter(k => k !== 'session'), ['thinking', 'thinking-text', 'text-delta', 'text-delta', 'text', 'tool-use', 'tool-result', 'plan', 'result']);
	const text = ui.find(e => e.kind === 'text');
	assert.equal(text?.kind === 'text' && text.text, 'Hello there');
	const use = ui.find(e => e.kind === 'tool-use');
	assert.equal(use?.kind === 'tool-use' && use.name, 'Bash');
	assert.deepEqual(use?.kind === 'tool-use' && use.input, {command: 'ls'});
	const result = ui.find(e => e.kind === 'tool-result');
	assert.equal(result?.kind === 'tool-result' && result.text, 'a\nb');
	assert.equal(session.state, 'idle');
	assert.deepEqual(session.plan, [{content: 'Look', status: 'completed'}]);
	session.close();
});

test('the time and shell context go first, as their own blocks', async () => {
	const agent = new FakeAgent();
	let prompt: unknown;
	agent.handlers['session/prompt'] = params => {
		prompt = params.prompt;
		return {stopReason: 'end_turn'};
	};
	const {session, events} = make(agent);
	const time = 'Current time: 2026-12-08 Tue 22:50 (Europe/Kyiv, UTC+02:00)';
	session.send('go', {time});
	await turnEnd(events);
	assert.deepEqual(prompt, [
		{type: 'text', text: time},
		{type: 'text', text: 'go'},
	]);
	assert.throws(() => session.send('x', {time: 'bad'}), /time context is invalid/);
	session.close();
});

test('a permission request waits for the user and answers with the chosen option', async () => {
	const agent = new FakeAgent();
	let answer: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {
					toolCallId: 't2',
					title: 'a.ts: a => b',
					kind: 'edit',
					status: 'pending',
					content: [{type: 'diff', path: '/workplace/p/a.ts', oldText: 'a', newText: 'b'}],
					locations: [{path: '/workplace/p/a.ts'}],
				},
				options: [
					{optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always'},
					{optionId: 'proceed_once', name: 'Allow', kind: 'allow_once'},
					{optionId: 'cancel', name: 'Reject', kind: 'reject_once'},
				],
			})
			.then(r => {
				answer = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('edit');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.equal(req.kind, 'tool');
	assert.equal(req.kind === 'tool' && req.toolName, 'Edit');
	assert.equal(req.kind === 'tool' && req.path, '/workplace/p/a.ts');
	assert.deepEqual(req.kind === 'tool' && req.always, {label: 'Allow for this session'});
	assert.ok(req.kind === 'tool' && req.preview && req.preview.added === 1);
	assert.equal(session.answerPermission(req.id, {kind: 'allow'}), true);
	await turnEnd(events);
	assert.deepEqual(answer, {outcome: {outcome: 'selected', optionId: 'proceed_once'}});
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'allowed'));
	session.close();
});

test('a denial picks the reject option; an unknown request is refused', async () => {
	const agent = new FakeAgent();
	const answers: unknown[] = [];
	agent.handlers['session/prompt'] = (_params, msg) => {
		void (async () => {
			const r = await agent.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 't3', title: 'rm -rf x', kind: 'execute'},
				options: [
					{optionId: 'ok', name: 'Allow', kind: 'allow_once'},
					{optionId: 'nope', name: 'Reject', kind: 'reject_once'},
				],
			});
			answers.push(r.result);
			const f = await agent.ask('fs/read_text_file', {sessionId: 'sess-1', path: '/etc/passwd'});
			answers.push(f.error?.code);
			agent.reply(msg.id!, {stopReason: 'end_turn'});
		})();
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('clean');
	while (session.pendingPermissions.length === 0) await tick(2);
	session.answerPermission(session.pendingPermissions[0]!.id, {kind: 'deny'});
	await turnEnd(events);
	assert.deepEqual(answers, [{outcome: {outcome: 'selected', optionId: 'nope'}}, -32601]);
	session.close();
});

test('acceptEdits allows an edit inside a writable folder without asking, not one outside', async () => {
	const agent = new FakeAgent();
	const answers: unknown[] = [];
	const edit = (id: string, path: string) =>
		agent.ask('session/request_permission', {
			sessionId: 'sess-1',
			toolCall: {toolCallId: id, title: 'edit', kind: 'edit', content: [{type: 'diff', path, oldText: 'a', newText: 'b'}]},
			options: [
				{optionId: 'y', name: 'Allow', kind: 'allow_once'},
				{optionId: 'n', name: 'Reject', kind: 'reject_once'},
			],
		});
	agent.handlers['session/prompt'] = (_params, msg) => {
		void (async () => {
			answers.push((await edit('e1', '/workplace/p/a.ts')).result);
			answers.push((await edit('e2', '/app/src/x.ts')).result);
			agent.reply(msg.id!, {stopReason: 'end_turn'});
		})();
		return undefined;
	};
	const {session, events} = make(agent, {mode: 'acceptEdits', editable: p => p.startsWith('/workplace/p/')});
	session.send('edit');
	while (session.pendingPermissions.length === 0) await tick(2);
	assert.equal(session.pendingPermissions[0]!.kind === 'tool' && session.pendingPermissions[0]!.path, '/app/src/x.ts');
	session.answerPermission(session.pendingPermissions[0]!.id, {kind: 'deny'});
	await turnEnd(events);
	assert.deepEqual(answers, [{outcome: {outcome: 'selected', optionId: 'y'}}, {outcome: {outcome: 'selected', optionId: 'n'}}]);
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'auto-accepted'));
	session.close();
});

test('denyAll refuses every request at once', async () => {
	const agent = new FakeAgent();
	let answer: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 'x', title: 'touch a', kind: 'execute'},
				options: [
					{optionId: 'y', name: 'Allow', kind: 'allow_once'},
					{optionId: 'n', name: 'Reject', kind: 'reject_once'},
				],
			})
			.then(r => {
				answer = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	const {session, events} = make(agent, {denyAll: true});
	session.send('do');
	await turnEnd(events);
	assert.deepEqual(answer, {outcome: {outcome: 'selected', optionId: 'n'}});
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'denied-by-policy'));
	session.close();
});

test('interrupt cancels the prompt and its pending request', async () => {
	const agent = new FakeAgent();
	let promptId: number | string | undefined;
	let permission: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		promptId = msg.id;
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'part'}});
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 'k', title: 'x', kind: 'execute'},
				options: [{optionId: 'y', name: 'Allow', kind: 'allow_once'}],
			})
			.then(r => (permission = r.result));
		return undefined;
	};
	agent.events.on('session/cancel', () => agent.reply(promptId!, {stopReason: 'cancelled'}));
	const {session, events} = make(agent);
	session.send('long');
	while (session.pendingPermissions.length === 0) await tick(2);
	await session.interrupt();
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'interrupted');
	await tick(5);
	assert.deepEqual(permission, {outcome: {outcome: 'cancelled'}});
	const text = events.find(e => e.type === 'ui' && e.event.kind === 'text');
	assert.ok(text && text.type === 'ui' && text.event.kind === 'text' && text.event.aborted === true);
	session.close();
});

test('a cancel gemini does not answer stops it; the next message loads the session again', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/prompt'] = () => undefined;
	const {session, events} = make(agent, {cancelGraceMs: 20});
	session.send('hang');
	await tick(10);
	await session.interrupt();
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'interrupted');
	assert.ok(agent.killed.length > 0);

	const second = new FakeAgent();
	second.handlers['session/prompt'] = () => ({stopReason: 'end_turn'});
	(session as unknown as {opts: GeminiSessionOptions}).opts.spawn = () => second.process();
	events.length = 0;
	session.send('again');
	await turnEnd(events);
	assert.equal(second.received[2]!.method, 'session/load');
	assert.equal(second.received[2]!.params.sessionId, 'sess-1');
	session.close();
});

test('a failed start says what is missing', async () => {
	const agent = new FakeAgent();
	agent.handlers['authenticate'] = () => Promise.reject(new Error('API key not valid. Please pass a valid API key.'));
	const {session} = make(agent);
	await assert.rejects(session.start(), /The Gemini API key was refused/);
	session.close();
});

test('plan mode switches gemini to its plan mode', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent);
	await session.start();
	session.setMode('plan');
	await tick(5);
	const call = agent.received.find(m => m.method === 'session/set_mode');
	assert.deepEqual(call?.params, {sessionId: 'sess-1', modeId: 'plan'});
	assert.equal(session.mode, 'plan');
	session.setMode('sandbox');
	assert.notEqual(session.mode, 'sandbox');
	session.setMode('auto');
	assert.ok(events.some(e => e.type === 'mode' && e.error !== undefined));
	assert.equal(session.mode, 'plan');
	session.close();
});

test('a mode change gemini tells as text moves the mode; a retried answer starts over', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/prompt'] = (_params, msg) => {
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '[MODE_UPDATE] plan'}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'broken'}});
		agent.update({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: '_[Stream interrupted. Retrying response...]_'}, _meta: {retry: true}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'whole answer'}, _meta: {retry: true, reset: true}});
		setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 5);
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('go');
	await turnEnd(events);
	assert.equal(session.mode, 'plan');
	const texts = events.flatMap(e => (e.type === 'ui' && e.event.kind === 'text' ? [e.event.text] : []));
	assert.deepEqual(texts, ['broken', 'whole answer']);
	session.close();
});

test('pictures go before the text of their message', async () => {
	const agent = new FakeAgent();
	const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
	let prompt: unknown;
	agent.handlers['session/prompt'] = params => {
		prompt = params.prompt;
		return {stopReason: 'end_turn'};
	};
	const {session, events} = make(agent);
	assert.equal(session.takesImages, true);
	assert.throws(() => session.send('x', {images: [{mediaType: 'image/jpeg', data}]}), /not valid/);
	assert.equal(session.state, 'idle');
	session.send('what is [Image #1]', {images: [{mediaType: 'image/png', data}]});
	await turnEnd(events);
	assert.deepEqual(prompt, [{type: 'image', mimeType: 'image/png', data}, {type: 'text', text: 'what is [Image #1]'}]);
	session.close();
});

// A turn in which the model runs one console command, as the real CLI reports it.
const consoleTurn = (agent: FakeAgent, command: string) => async (_params: unknown, msg: {id?: number | string}): Promise<void> => {
	const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
	const name: string = entry.name;
	agent.update({sessionUpdate: 'tool_call', toolCallId: `mcp_${name}_run_command__1`, title: command, kind: 'other', status: 'in_progress', content: []});
	const {result} = await mcp(entry, 'tools/call', {name: 'run_command', arguments: {command}}).catch(() => ({result: {content: [{text: 'gone'}]}}));
	const text = result.content[0].text;
	agent.update({sessionUpdate: 'tool_call_update', toolCallId: `mcp_${name}_run_command__1`, status: 'completed', content: [{type: 'content', content: {type: 'text', text}}]});
	agent.reply(msg.id!, {stopReason: 'end_turn'});
};

const startTurn = (agent: FakeAgent, command: string): void => {
	agent.handlers['session/prompt'] = (p, msg) => void consoleTurn(agent, command)(p, msg);
};

const shownTools = (events: ChatEvent[]) => events.flatMap(e => (e.type === 'ui' && (e.event.kind === 'tool-use' || e.event.kind === 'tool-result') ? [e.event] : []));

test('a console command: shown under its name with its line, run, its output given back', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(req => ({status: 'ok', output: `ran ${req.line} for ${req.caller}`}))});
	startTurn(agent, 'project list');
	session.send('go');
	await turnEnd(events);
	const [use, result] = shownTools(events);
	assert.ok(use?.kind === 'tool-use' && use.name === 'mcp__yena__run_command');
	assert.deepEqual(use.input, {command: 'project list'});
	assert.ok(result?.kind === 'tool-result' && result.text === 'ran project list for yena');
	assert.ok(!events.some(e => e.type === 'permission-requested'));
	session.close();
});

test('a command that needs the user waits past the silence limit; "always" holds for the chat', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {silenceMs: 30, commandBridge: fakeBridge(() => ({status: 'ok', output: 'done'}))});
	startTurn(agent, 'ask project new');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.ok(req.kind === 'tool' && req.toolName === 'Command');
	assert.deepEqual(req.input, {command: 'ask project new'});
	assert.deepEqual(req.always, {label: 'Yes, always for "project new"'});
	await tick(100);
	assert.equal(session.state, 'running', 'waiting for the user is not silence');
	session.answerPermission(req.id, {kind: 'allow', always: true});
	assert.equal((await turnEnd(events)).outcome, 'ok');
	events.length = 0;
	session.send('again');
	assert.equal((await turnEnd(events)).outcome, 'ok');
	assert.ok(!events.some(e => e.type === 'permission-requested'));
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'always-allowed'));
	session.close();
});

test('a refused command and one asked every time', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => assert.fail('it does not run'))});
	startTurn(agent, 'ask chat send');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.ok(req.kind === 'tool' && req.always === false);
	session.answerPermission(req.id, {kind: 'deny'});
	await turnEnd(events);
	const result = shownTools(events).at(-1);
	assert.ok(result?.kind === 'tool-result' && result.text === 'Command declined');
	session.close();
});

test('an interrupt takes back the question of a console command and ends the command', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => assert.fail('it does not run'))});
	startTurn(agent, 'ask project new');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	await session.interrupt();
	assert.equal(session.pendingPermissions.length, 0);
	assert.equal((await turnEnd(events)).outcome, 'interrupted');
	const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
	const late = await mcp(entry, 'tools/call', {name: 'run_command', arguments: {command: 'x'}});
	assert.equal(late.result.isError, true, 'no command runs between turns');
	session.close();
	await assert.rejects(mcp(entry, 'ping', {}));
});

test('a chat that refuses every tool has no console', async () => {
	const agent = new FakeAgent();
	const {session} = make(agent, {denyAll: true, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	await session.start();
	assert.deepEqual(agent.received[2]!.params.mcpServers, []);
	session.close();
});

test('a model set while the chat answers comes with the next message', async () => {
	const agent = new FakeAgent();
	let promptId: number | string | undefined;
	agent.handlers['session/prompt'] = (_p, msg) => void (promptId = msg.id);
	const {session, events} = make(agent);
	session.send('one');
	while (promptId === undefined) await tick(2);
	await session.setModel('model-x');
	assert.ok(!agent.received.some(m => m.method === 'session/set_model'));
	agent.reply(promptId, {stopReason: 'end_turn'});
	await turnEnd(events);
	agent.handlers['session/prompt'] = () => ({stopReason: 'end_turn'});
	events.length = 0;
	session.send('two');
	await turnEnd(events);
	assert.deepEqual(agent.received.slice(-2).map(m => m.method), ['session/set_model', 'session/prompt']);
	assert.equal(session.model, 'model-x');
	session.close();
});

const editCall = {name: 'edit_instructions', arguments: {old_string: 'old', new_string: 'new'}};

// A turn in which the agent calls edit_instructions; what came back.
const editTurn = async (extra: object, answer?: 'allow' | 'deny', fails = false) => {
	const agent = new FakeAgent();
	const writes: string[] = [];
	const edit = (from: string, to: string, dry: boolean) => (fails ? 'not there' : (dry || writes.push(`${from}>${to}`), undefined));
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => ({status: 'ok', output: ''})), instructionsFile: {path: '/hub/YENA.md', edit}, ...extra});
	let result: any;
	agent.handlers['session/prompt'] = (_p, msg) => {
		const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
		void mcp(entry, 'tools/list', {})
			.then(() => mcp(entry, 'tools/call', editCall))
			.then(r => {
				result = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	session.send('go');
	let asked: any;
	if (answer) {
		while (session.pendingPermissions.length === 0) await tick(2);
		asked = session.pendingPermissions[0];
		assert.deepEqual(writes, [], 'nothing is written before the answer');
		session.answerPermission(asked.id, {kind: answer});
	}
	await turnEnd(events);
	const questions = events.filter(e => e.type === 'permission-requested').length;
	session.close();
	return {result, writes, asked, questions};
};

test('a change of the instructions shows the user the edit and waits; auto mode asks too', async () => {
	const ok = await editTurn({}, 'allow');
	assert.deepEqual(ok.writes, ['old>new']);
	assert.equal(ok.asked.toolName, 'Edit');
	assert.equal(ok.asked.path, '/hub/YENA.md');
	assert.equal(ok.asked.always, false);
	assert.ok(ok.asked.preview);
	assert.ok(!ok.result.isError);
	const no = await editTurn({}, 'deny');
	assert.deepEqual(no.writes, []);
	assert.equal(no.result.isError, true);
	const judge = {judge: async () => ({allow: true, reason: ''}), close: () => undefined};
	assert.deepEqual((await editTurn({mode: 'auto', auto: {judge, userDecides: () => false}}, 'allow')).writes, ['old>new']);
});

test('acceptEdits changes the instructions at once; plan mode and a failed match change nothing', async () => {
	const done = await editTurn({mode: 'acceptEdits'});
	assert.deepEqual([done.writes, done.questions], [['old>new'], 0]);
	const plan = await editTurn({mode: 'plan'});
	assert.deepEqual([plan.writes, plan.questions, plan.result.isError], [[], 0, true]);
	const failed = await editTurn({}, undefined, true);
	assert.deepEqual([failed.writes, failed.questions, failed.result.content[0].text], [[], 0, 'not there']);
});

test('without a file to change the chat has no such tool', async () => {
	const none = await editTurn({instructionsFile: undefined});
	assert.equal(none.result, undefined);
	assert.deepEqual(none.writes, []);
});
