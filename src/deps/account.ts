import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ENTRY = new URL('../../../account/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../account/yena.json', import.meta.url);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(s => typeof s === 'string' && s !== '');

// The account module's secret files; undefined when it is not installed. A module that is installed but does not
// say where its secrets are stops the chat: it cannot be guarded.
export async function loadAccountDenied(moduleDataDir: string): Promise<string[] | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	const mod = (await import(ENTRY.href)) as {deniedPathsFor?: (dir: string) => unknown};
	const paths = mod.deniedPathsFor?.(moduleDataDir);
	if (!isStringList(paths)) throw new Error('The account module does not say where its secrets are; the chat cannot guard them');
	return paths;
}
