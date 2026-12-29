import assert from 'node:assert/strict';
import {testKit, type TestKit} from '../src/deps/testing.js';
import type {policyRules} from '../src/policy.js';

const kit = await testKit();
export const {AcpSession, createImageStore, editableIn, fakeBridge, gatherPolicy, loadRulesKit, loadRulesPolicy, mcp, noopLog, tick, userDecides} = kit;
export type AcpSessionOptions = ConstructorParameters<TestKit['AcpSession']>[0];

// A stand-in for `gemini --acp`: the test answers each request the client sends.
export class FakeAgent extends kit.FakeAgent {
	constructor(id?: string) {
		super(id);
		Object.assign(this.handlers, {
			initialize: () => ({protocolVersion: 1, agentCapabilities: {loadSession: true}, authMethods: [{id: 'gemini-api-key', name: 'Gemini API key'}]}),
			'session/new': () => ({
				sessionId: this.id,
				modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'autoEdit'}, {id: 'yolo'}, {id: 'plan'}]},
				models: {currentModelId: 'gemini-2.5-pro', availableModels: [{modelId: 'gemini-2.5-pro'}]},
			}),
			'session/load': () => ({modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'plan'}]}, models: {currentModelId: 'gemini-2.5-pro'}}),
		});
	}
}

// The policy engine's view of a call: the arguments as JSON with sorted top-level keys wrapped in NUL.
const argsJson = (args: Record<string, unknown>): string =>
	`{${Object.keys(args)
		.sort()
		.map(k => `\0${JSON.stringify(k)}:${JSON.stringify(args[k])}\0`)
		.join(',')}}`;

// What gemini takes as a rule's regex (compileArgsPattern); it leaves any other rule out without a word.
export const accepted = (pattern: string): boolean => pattern.length <= 2048 && !/\([^)]*[*+?{].*\)[*+?{]/.test(pattern);

const MODES_ALL = ['default', 'autoEdit', 'yolo', 'plan'];

// The decision of the highest-priority rule that matches, as gemini picks it (undefined: gemini's own defaults).
export const decide = (rules: ReturnType<typeof policyRules>, tool: string, args: Record<string, unknown>, mode = 'default'): string | undefined => {
	const json = argsJson(args);
	for (const r of rules) if (r.args !== undefined) assert.ok(accepted(r.args), `gemini drops the rule ${r.args.slice(0, 80)}`);
	const hits = rules
		.filter(r => (r.modes ?? MODES_ALL).includes(mode))
		.filter(r => {
			const names = Array.isArray(r.tools) ? r.tools : [r.tools];
			const named = names.some(n => n === tool || n === '*' || (n.endsWith('*') && tool.startsWith(n.slice(0, -1))));
			return named && (r.args === undefined || new RegExp(r.args).test(json));
		})
		.sort((a, b) => b.priority - a.priority);
	return hits[0]?.decision;
};
