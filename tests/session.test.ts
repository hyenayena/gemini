import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent} from '../src/deps/testing.js';
import {dialect} from '../src/adapter.js';
import {AcpSession, FakeAgent, fakeBridge, mcp, noopLog, tick, type AcpSessionOptions} from './helpers.js';

const KEY = 'AIza' + 'k'.repeat(35);

const make = (agent: FakeAgent, extra: Partial<AcpSessionOptions> = {}) => {
	const events: ChatEvent[] = [];
	const session = new AcpSession({id: 'gemini', name: 'Gemini', dialect, alias: 'GEMINI.md', spawn: () => agent.process(), cwd: '/app', auth: {methodId: 'gemini-api-key', _meta: {'api-key': KEY}}, redact: s => s, log: noopLog, ...extra});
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

test('a failed start says what is missing', async () => {
	const agent = new FakeAgent();
	agent.handlers['authenticate'] = () => Promise.reject(new Error('API key not valid. Please pass a valid API key.'));
	const {session} = make(agent);
	await assert.rejects(session.start(), /The Gemini API key was refused/);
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

