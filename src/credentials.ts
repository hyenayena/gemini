import type {Credentials, Logger} from '../../../src/api.js';

export const KEY_KIND = 'gemini-key';
const KEY_FIELD = 'key';

export const NO_KEY = 'Gemini needs an API key, and none is stored. Add one: account add <name> --kind gemini-key, then account secret <name> key';

export type ApiKey = {account: string; value: string};

const isAccessError = (err: unknown): boolean => (err as {code?: unknown} | null)?.code === 'CREDENTIAL_ACCESS';

const redactors = new Set<string>();

export const registerKeyRedaction = (log: Logger, value: string): void => {
	if (redactors.has(value)) return;
	redactors.add(value);
	log.addRedactor(text => text.split(value).join('[gemini key]'));
};

export const redactKeys = (text: string): string => {
	let out = text;
	for (const v of redactors) out = out.split(v).join('[gemini key]');
	return out.replace(/AIza[0-9A-Za-z_-]{30,}|\bAQ\.[0-9A-Za-z._-]{20,}/g, '[gemini key]');
};

// The first usable Gemini key of the account module, else GEMINI_API_KEY from yena's environment.
export async function findApiKey(credentials: Credentials | undefined, env: NodeJS.ProcessEnv, log: Logger): Promise<ApiKey | undefined> {
	if (credentials?.available()) {
		try {
			const accounts = await credentials.list(KEY_KIND);
			for (const a of accounts) {
				if (a.disabled || a.missing.length > 0) continue;
				const value = await credentials.read(a.name, KEY_FIELD);
				if (value === undefined || value === '') continue;
				registerKeyRedaction(log, value);
				return {account: a.name, value};
			}
		} catch (err) {
			if (isAccessError(err)) throw new Error('gemini may not use stored credentials yet. Allow it (only you can): account grant gemini');
			throw err;
		}
	}
	const value = env['GEMINI_API_KEY'];
	if (typeof value === 'string' && value !== '') {
		registerKeyRedaction(log, value);
		return {account: 'GEMINI_API_KEY', value};
	}
	return undefined;
}
