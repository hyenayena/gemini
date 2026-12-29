import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createKeys} from '../src/deps/connector.js';
import {noopLog} from './helpers.js';

test('keys of both shapes are hidden: AQ. (Google AI Studio since May 2026) and AIza', () => {
	const {redact} = createKeys({id: 'gemini', kind: 'gemini-key', variable: 'GEMINI_API_KEY', env: {}, log: noopLog});
	for (const key of ['AQ.Ab8' + 'Qx_7-w'.repeat(8), 'AIza' + 'k'.repeat(35)]) assert.equal(redact(`key=${key}, sent`), 'key=[gemini key], sent');
	assert.equal(redact('FAQ. A question and AQ. nothing'), 'FAQ. A question and AQ. nothing');
});
