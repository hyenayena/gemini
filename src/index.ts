import type {ModulePlugin} from '../../../src/api.js';
import {createGeminiCommand} from './commands.js';
import {registerChatProvider} from './deps/chat.js';
import {createGeminiProvider, type Hub} from './provider.js';
import {resolvePaths} from './runtime.js';
import {Store} from './store.js';

const plugin: ModulePlugin = host => {
	const log = host.log;
	const paths = resolvePaths(host.dataDir);
	const store = new Store(paths.stateFile, paths.historyDir);
	const hub: Hub = {open: undefined, asking: undefined};
	const base = {paths, store, log, env: process.env, ...(host.credentials && {credentials: host.credentials})};
	const provider = createGeminiProvider(base, hub);
	const unregister = registerChatProvider(provider);
	if (!unregister) log.warn('chat provider not registered');
	const onExit = (): void => hub.open?.session.close();
	process.once('exit', onExit);
	// A reload (mod reload): the provider leaves chat and this copy's open session closes.
	host.onDispose?.(() => {
		unregister?.();
		process.off('exit', onExit);
		onExit();
	});
	return [createGeminiCommand({...base, hub})];
};

export default plugin;
