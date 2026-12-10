import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ENTRY = new URL('../../../claude/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../claude/yena.json', import.meta.url);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(s => typeof s === 'string' && s !== '');

// Claude Code's login and transcripts; undefined when the claude module is not installed.
export async function loadClaudeDenied(moduleDataDir: string): Promise<string[] | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	const mod = (await import(ENTRY.href).catch(() => ({}))) as {deniedPathsFor?: (dir: string) => unknown};
	const paths = mod.deniedPathsFor?.(moduleDataDir);
	if (!isStringList(paths)) throw new Error('The claude module does not say where its logins are (update it: mod install claude); the chat cannot guard them');
	return paths;
}
