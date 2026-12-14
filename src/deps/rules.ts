import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import type * as Public from '../../../rules/src/public.js';
import type {PathPolicy, PolicyRequest} from '../../../rules/src/public.js';

export type {PathPolicy, PolicyRequest};
export type {Verdict} from '../../../rules/src/public.js';

const ENTRY = new URL('../../../rules/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../rules/yena.json', import.meta.url);

export type RulesPolicy = {resolvePolicy(req: PolicyRequest): Promise<PathPolicy>};

// The rules module decides what a chat may touch. Not installed: undefined, and the chat runs with no tools at all.
// Installed but unable to say (too old, broken): an error, so no chat runs on a guess.
export async function loadRulesPolicy(): Promise<RulesPolicy | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	const mod = (await import(ENTRY.href)) as {resolvePolicy?: unknown};
	if (typeof mod.resolvePolicy !== 'function') throw new Error('The rules module cannot say what the chat may touch (update it: mod install rules)');
	const resolve = mod.resolvePolicy as RulesPolicy['resolvePolicy'];
	return {resolvePolicy: req => resolve(req)};
}

/** The whole rules module, for the tests that run its conformance kit against this provider's enforcement. */
export async function loadRulesKit(): Promise<typeof Public> {
	if (!existsSync(fileURLToPath(MANIFEST))) throw new Error('The rules module is not installed: its conformance kit cannot run');
	return (await import(ENTRY.href)) as typeof Public;
}

export const NO_RULES_NOTICE = 'The rules module is not installed, so this chat has no tools: it only talks (install it: mod install rules).';
