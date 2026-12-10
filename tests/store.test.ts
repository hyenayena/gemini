import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.js';

const store = () => {
	const d = mkdtempSync(path.join(tmpdir(), 'gemini-store-'));
	return {s: new Store(path.join(d, 'state.json'), path.join(d, 'history')), d};
};

test('state: valid fields only, unset removes', () => {
	const {s, d} = store();
	assert.deepEqual(s.read(), {});
	s.update({lastSessionId: 'abc-1', chatModel: 'gemini-2.5-pro', sandbox: 'on'});
	assert.deepEqual(s.read(), {lastSessionId: 'abc-1', chatModel: 'gemini-2.5-pro', sandbox: 'on'});
	s.update({chatModel: undefined, sandbox: undefined});
	assert.deepEqual(s.read(), {lastSessionId: 'abc-1'});
	writeFileSync(path.join(d, 'state.json'), JSON.stringify({v: 1, lastSessionId: '../x', chatModel: 'BAD MODEL', sandbox: 'yes'}));
	assert.deepEqual(s.read(), {});
});

test('history, prompts, titles and the session list', () => {
	const {s} = store();
	s.user('s1', 'first question', 'u1');
	s.assistant('s1', 'answer one');
	s.end('s1', 'ok');
	s.user('s1', 'second', 'u2');
	s.assistant('s1', 'answer two');
	assert.deepEqual(s.history('s1'), [
		{role: 'user', text: 'first question'},
		{role: 'assistant', text: 'answer one'},
		{role: 'user', text: 'second'},
		{role: 'assistant', text: 'answer two'},
	]);
	assert.deepEqual(s.history('s1', undefined, 'u2'), [
		{role: 'user', text: 'first question'},
		{role: 'assistant', text: 'answer one'},
	]);
	assert.deepEqual(s.prompts('s1'), [
		{uuid: 'u1', parentUuid: null, text: 'first question'},
		{uuid: 'u2', parentUuid: 'u1', text: 'second'},
	]);
	assert.equal(s.title('s1'), 'first question');
	s.rename('s1', 'Named');
	assert.equal(s.title('s1'), 'Named');
	const list = s.sessions();
	assert.equal(list.length, 1);
	assert.equal(list[0]!.prompts, 2);
	assert.deepEqual(s.history('missing'), []);
	assert.throws(() => s.user('../x', 't', 'u'), /Invalid session id/);
});
