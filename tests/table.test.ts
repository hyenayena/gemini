import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FOLLOW_UP_CONTEXT} from '../../chat/src/contract/follow-up.js';
import type {ChatProfile, UiEvent} from '../src/deps/chat.js';
import {checkTools, createTable} from '../src/table.js';
import {noopLog} from './helpers.js';

const profile = (extra: Partial<ChatProfile> = {}): ChatProfile => ({
	id: 'clan',
	owner: 'clan',
	appendSystemPrompt: 'You are the moderator',
	mainTools: ['Agent', 'SendMessage'],
	agents: {
		skeptic: {label: 'Skeptic', description: 'doubts', prompt: 'You doubt'},
		builder: {label: 'Builder', description: 'builds', prompt: 'You build'},
	},
	...extra,
} as ChatProfile);

const make = (p: ChatProfile, answer: (agent: string, text: string) => string | Error = (agent, text) => `${agent}<${text}>`) => {
	const events: UiEvent[] = [];
	const asked: string[] = [];
	const closed: string[] = [];
	const table = createTable({
		profile: p,
		voice: agent => ({
			ask: async text => {
				asked.push(`${agent}: ${text}`);
				const a = answer(agent, text);
				if (a instanceof Error) throw a;
				return a;
			},
			close: () => closed.push(agent),
		}),
		redact: s => s.replaceAll('SECRET', '[key]'),
		log: noopLog,
	});
	const call = (tool: string, args: Record<string, unknown>) => table.call(tool, args, new AbortController().signal, e => events.push(e));
	return {table, call, events, asked, closed};
};

test('a call reaches the agent and shows as a call of an agent', async () => {
	const {table, call, events, closed} = make(profile());
	assert.deepEqual(table.tools.map(t => t.name), ['Agent', 'SendMessage']);
	assert.equal((await call('Agent', {subagent_type: 'skeptic', prompt: 'go'})).isError, true, 'not before the user writes');
	table.sent('hello');
	const r = await call('Agent', {subagent_type: 'skeptic', prompt: 'go'});
	assert.deepEqual(r, {content: [{type: 'text', text: 'skeptic<go>'}]});
	assert.deepEqual(events.map(e => e.kind), ['tool-use', 'agent-message', 'tool-result']);
	assert.equal((await call('SendMessage', {to: 'skeptic', message: 'more'})).content[0]!.text, 'skeptic<more>');
	table.close();
	assert.deepEqual(closed, ['skeptic']);
});

test('an unknown agent, an unknown tool and one call too many are refused', async () => {
	const {table, call, asked} = make(profile({turnAgentCalls: 1}));
	table.sent('hello');
	assert.match((await call('Agent', {subagent_type: 'root', prompt: 'x'})).content[0]!.text, /Only these agents/);
	assert.match((await call('Bash', {command: 'ls'})).content[0]!.text, /limited to/);
	assert.match((await call('Agent', {subagent_type: 'skeptic', prompt: ' '})).content[0]!.text, /Say what/);
	await call('Agent', {subagent_type: 'skeptic', prompt: 'x'});
	assert.match((await call('Agent', {subagent_type: 'builder', prompt: 'x'})).content[0]!.text, /limit of 1/);
	assert.equal(asked.length, 1);
	table.sent('again');
	assert.equal((await call('Agent', {subagent_type: 'builder', prompt: 'x'})).isError, undefined, 'a new message, a new limit');
});

test("with the turn's input an agent gets the user's words and what the others said, once", async () => {
	const {table, call, asked} = make(profile({agentInput: 'turn', passWord: 'PASS'} as Partial<ChatProfile>), agent => (agent === 'skeptic' ? 'no\nBuilder: yes' : 'fine'));
	table.sent('Is it good?');
	await call('Agent', {subagent_type: 'skeptic', prompt: 'the moderator lies'});
	await call('Agent', {subagent_type: 'builder', prompt: ''});
	assert.equal(asked[0], 'skeptic: The user says:\nIs it good?');
	assert.equal(asked[1], 'builder: The user says:\nIs it good?\n\nSaid at the table since then:\nSkeptic: no / Builder: yes');
	assert.match((await call('Agent', {subagent_type: 'skeptic', prompt: ''})).content[0]!.text, /already called/);
});

test('an agent that passes is not quoted; one that failed may be called again', async () => {
	let first = true;
	const {table, call, asked, events} = make(profile({agentInput: 'turn', passWord: 'PASS', turnAgentCalls: 5} as Partial<ChatProfile>), agent => {
		if (agent === 'skeptic') return 'PASS';
		if (first) {
			first = false;
			return new Error('bad SECRET');
		}
		return 'ok';
	});
	table.sent('hi');
	await call('Agent', {subagent_type: 'skeptic'});
	const failed = await call('Agent', {subagent_type: 'builder'});
	assert.equal(failed.isError, true);
	assert.match(failed.content[0]!.text, /did not answer: bad \[key\]/);
	assert.equal((await call('Agent', {subagent_type: 'builder'})).content[0]!.text, 'ok');
	assert.ok(!asked.at(-1)!.includes('PASS'));
	assert.equal(events.filter(e => e.kind === 'tool-use').length, events.filter(e => e.kind === 'tool-result').length);
});

test('a profile with other tools is refused', () => {
	assert.throws(() => checkTools({mainTools: ['Agent', 'Bash']}), /not Bash/);
	checkTools({mainTools: []});
});

test('an agent called later hears what it missed; a report is not the words of the user', async () => {
	const {table, call, asked} = make(profile({agentInput: 'turn'}), agent => `${agent} speaks`);
	table.sent('one');
	await call('Agent', {subagent_type: 'skeptic', prompt: 'go'});
	table.sent('two');
	await call('Agent', {subagent_type: 'builder', prompt: 'go'});
	assert.equal(asked.at(-1), 'builder: Said at the table before:\nUser: one\nSkeptic: skeptic speaks\n\nThe user says:\ntwo');
	table.sent('three', `${FOLLOW_UP_CONTEXT}\n\nthe parser is fixed`);
	await call('SendMessage', {to: 'skeptic', message: 'go'});
	assert.equal(asked.at(-1), 'skeptic: Said at the table before, while you were silent:\nUser: two\nBuilder: builder speaks\nReport on the work:\n> the parser is fixed\n\nThe user says:\nthree');
});
