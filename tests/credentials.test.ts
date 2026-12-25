import assert from 'node:assert/strict';
import {test} from 'node:test';
import {redactKeys} from '../src/credentials.js';

test('keys of both shapes are hidden: AQ. (Google AI Studio since May 2026) and AIza', () => {
	for (const key of ['AQ.Ab8' + 'Qx_7-w'.repeat(8), 'AIza' + 'k'.repeat(35)]) assert.equal(redactKeys(`key=${key}, sent`), 'key=[gemini key], sent');
	assert.equal(redactKeys('FAQ. A question and AQ. nothing'), 'FAQ. A question and AQ. nothing');
});
