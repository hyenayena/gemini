import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Aside, type AsideOptions} from '../src/aside.js';
import {FakeAgent, noopLog, tick} from './helpers.js';

const make = (extra: Partial<AsideOptions> = {}, answer: (agent: FakeAgent, text: string, id: number | string, sessionId: string) => void = (agent, text, id, sessionId) => {
	agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: ` ${text}! `}}, sessionId);
	setTimeout(() => agent.reply(id, {stopReason: 'end_turn'}), 2);
}) => {
	const agents: FakeAgent[] = [];
	const aside = new Aside({
		spawn: () => {
			const agent = new FakeAgent(`p${agents.length + 1}`);
			let made = 0;
			agent.handlers['session/new'] = () => ({sessionId: `${agent.id}-s${++made}`});
			agent.handlers['session/prompt'] = (p, msg) => {
				answer(agent, p.prompt[0].text, msg.id!, p.sessionId);
				return undefined;
			};
			agents.push(agent);
			return agent.process();
		},
		auth: {methodId: 'x'},
		session: {cwd: '/aside', mcpServers: []},
		remembers: true,
		idleMs: 60_000,
		timeoutMs: 5000,
		redact: s => s.replaceAll('SECRET', '[key]'),
		log: noopLog,
		...extra,
	});
	return {aside, agents};
};
// Its timers do not hold the process, and there is no real one here.
const alive = setInterval(() => undefined, 1000);
after(() => clearInterval(alive));

const methods = (a: FakeAgent): string[] => a.received.flatMap(m => (m.method === undefined ? [] : [m.method]));

test('one that remembers keeps its conversation; one that does not opens a new one per question', async () => {
	const keeps = make();
	assert.equal(keeps.agents.length, 0, 'it starts with the first question');
	assert.deepEqual(await Promise.all([keeps.aside.ask('a'), keeps.aside.ask('b')]), ['a!', 'b!']);
	assert.deepEqual(methods(keeps.agents[0]!), ['initialize', 'authenticate', 'session/new', 'session/prompt', 'session/prompt']);
	const forgets = make({remembers: false});
	await forgets.aside.ask('a');
	await forgets.aside.ask('b');
	assert.deepEqual(methods(forgets.agents[0]!).slice(2), ['session/new', 'session/prompt', 'session/new', 'session/prompt']);
	keeps.aside.close();
	forgets.aside.close();
	await assert.rejects(keeps.aside.ask('c'), /closed/);
});

test('it stops when idle and loads its conversation when asked again', async () => {
	const {aside, agents} = make({idleMs: 10});
	await aside.ask('a');
	await tick(40);
	assert.equal(agents[0]!.killed.length, 1);
	assert.equal(await aside.ask('b'), 'b!');
	assert.deepEqual(methods(agents[1]!), ['initialize', 'authenticate', 'session/load', 'session/prompt']);
	assert.equal(agents[1]!.received[2]!.params.sessionId, 'p1-s1');
	aside.close();
});

test('a tool call, silence, an interrupt and an early end give no answer, and stop it', async () => {
	const tool = make({}, (agent, _t, _id, s) => agent.update({sessionUpdate: 'tool_call', toolCallId: 't', title: 'ls'}, s));
	await assert.rejects(tool.aside.ask('a'), /tried to use a tool/);
	assert.equal(tool.agents[0]!.killed.length, 1);
	const silent = make({timeoutMs: 30}, () => undefined);
	await assert.rejects(silent.aside.ask('a'), /in time/);
	assert.equal(silent.agents[0]!.killed.length, 1);
	const stop = new AbortController();
	const stopped = make({}, () => stop.abort());
	await assert.rejects(stopped.aside.ask('a', stop.signal), /Interrupted/);
	assert.equal(stopped.agents[0]!.killed.length, 1);
	const cut = make({}, (agent, _t, id) => agent.reply(id, {stopReason: 'max_tokens'}));
	await assert.rejects(cut.aside.ask('a'), /ended early \(max_tokens\)/);
});

test('a permission it asks for is refused, and a key in an error is hidden', async () => {
	let answer: unknown;
	const {aside} = make({}, (agent, _t, id) => {
		void agent.ask('session/request_permission', {options: [{optionId: 'y', kind: 'allow_once'}]}).then(r => {
			answer = r.result;
			agent.send({id, error: {code: -32000, message: 'bad SECRET'}});
		});
	});
	await assert.rejects(aside.ask('a'), (err: Error) => !err.message.includes('SECRET'));
	assert.deepEqual(answer, {outcome: {outcome: 'cancelled'}});
});
