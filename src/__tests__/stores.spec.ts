import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogItem, SettingsFileData } from '@/types/types';
import { useLogs } from '@/stores/useLogsStore';
import { useSettings, useSocket } from '@/stores/useSettingsStore';

vi.mock('socket.io-client', () => ({
	io: () => ({ on: vi.fn(), off: vi.fn() }),
}));

const response = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.unstubAllGlobals());

describe('log history', () => {
	it('does not overwrite a live event with an older history response', async () => {
		let resolveHistory!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						resolveHistory = resolve;
					}),
			),
		);
		const logs = useLogs();
		const loading = logs.fetchGetAllLogs();
		const liveLog: ILogItem = { fileName: 'job.pdf', state: 'pass', message: 'Готово' };
		logs.setLogItem(liveLog);
		resolveHistory(response({ 'job.pdf': { ...liveLog, state: 'pending' } }));
		await loading;
		expect(logs.getLogsList).toEqual([liveLog]);
	});

	it('ends loading and exposes a failed history request without adding error JSON as a log', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'История недоступна' }, 500)),
		);
		const logs = useLogs();
		await logs.fetchGetAllLogs();
		expect(logs.isLoading).toBe(false);
		expect(logs.getLogsList).toEqual([]);
		expect(logs.error).toBe('История недоступна');
	});

	it('ends loading when the server cannot be reached', async () => {
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Нет соединения')));
		const logs = useLogs();
		await logs.fetchGetAllLogs();
		expect(logs.isLoading).toBe(false);
		expect(logs.error).toBe('Нет соединения');
	});

	it('moves an updated file to the top of the list', () => {
		const logs = useLogs();
		logs.setLogItem({ fileName: 'first.pdf', state: 'pending', message: '' });
		logs.setLogItem({ fileName: 'second.pdf', state: 'pass', message: '' });
		logs.setLogItem({ fileName: 'first.pdf', state: 'pass', message: '' });
		expect(logs.getLogsList.map((log) => log.fileName)).toEqual(['first.pdf', 'second.pdf']);
	});

	it('keeps repeated file names as separate rows when jobs have distinct ids', () => {
		const logs = useLogs();
		logs.setLogItem({ id: 'job-one', fileName: 'same.pdf', state: 'pass', message: 'one' });
		logs.setLogItem({ id: 'job-two', fileName: 'same.pdf', state: 'pending', message: 'two' });
		logs.setLogItem({ id: 'job-one', fileName: 'same.pdf', state: 'error', message: 'one' });
		expect(logs.getLogsList.map((log) => log.message)).toEqual(['one', 'two']);
	});

	it('clears history on the server and in the UI', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', fetchMock);
		const logs = useLogs();
		logs.setLogItem({ fileName: 'job.pdf', state: 'pass', message: 'ok' });
		await expect(logs.clearLogs()).resolves.toBe(true);
		expect(fetchMock).toHaveBeenCalledWith('/api/logs', { method: 'DELETE' });
		expect(logs.getLogsList).toEqual([]);
		expect(logs.isClearingLogs).toBe(false);
	});

	it('ignores an older history response that resolves after clearing', async () => {
		let resolveHistory!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, options?: RequestInit) => {
				if (options?.method === 'DELETE')
					return Promise.resolve(new Response(null, { status: 204 }));
				return new Promise<Response>((resolve) => {
					resolveHistory = resolve;
				});
			}),
		);
		const logs = useLogs();
		logs.setLogItem({ fileName: 'job.pdf', state: 'pass', message: 'live' });
		const loading = logs.fetchGetAllLogs();
		await logs.clearLogs();
		resolveHistory(response({ 'job.pdf': { fileName: 'job.pdf', state: 'pending', message: 'old' } }));
		await loading;
		expect(logs.getLogsList).toEqual([]);
		expect(logs.isLoading).toBe(false);
	});

	it('preserves rows and exposes the error when clearing fails', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'Журнал занят' }, 500)),
		);
		const logs = useLogs();
		logs.setLogItem({ fileName: 'job.pdf', state: 'pass', message: 'ok' });
		await expect(logs.clearLogs()).resolves.toBe(false);
		expect(logs.getLogsList).toHaveLength(1);
		expect(logs.error).toBe('Журнал занят');
		expect(logs.isClearingLogs).toBe(false);
	});

	it('guards duplicate clear requests', async () => {
		let finish!: (value: Response) => void;
		const request = new Promise<Response>((resolve) => {
			finish = resolve;
		});
		const fetchMock = vi.fn().mockReturnValue(request);
		vi.stubGlobal('fetch', fetchMock);
		const logs = useLogs();
		const first = logs.clearLogs();
		const second = logs.clearLogs();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		finish(new Response(null, { status: 204 }));
		await expect(Promise.all([first, second])).resolves.toEqual([true, false]);
	});

	it('applies a logsCleared event from another client', () => {
		const logs = useLogs();
		logs.setLogItem({ fileName: 'job.pdf', state: 'pass', message: 'ok' });
		logs.setLogItem({ fileName: 'other.pdf', state: 'error', message: 'bad' });
		logs.handleLogsCleared();
		expect(logs.getLogsList).toEqual([]);
		expect(logs.isLoading).toBe(false);
	});

	it('keeps a live log delivered after logsCleared but before the DELETE response', async () => {
		let finishDelete!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						finishDelete = resolve;
					}),
			),
		);
		const logs = useLogs();
		logs.setLogItem({ fileName: 'old.pdf', state: 'pass', message: 'old' });
		const clearing = logs.clearLogs();
		logs.handleLogsCleared();
		const liveLog: ILogItem = {
			id: 'new-job',
			fileName: 'new.pdf',
			state: 'pending',
			message: 'new',
		};
		logs.setLogItem(liveLog);
		finishDelete(new Response(null, { status: 204 }));
		await expect(clearing).resolves.toBe(true);
		expect(logs.getLogsList).toEqual([liveLog]);
	});

	it('keeps a live log that arrives during clear when no logsCleared event is received', async () => {
		let finishDelete!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						finishDelete = resolve;
					}),
			),
		);
		const logs = useLogs();
		logs.setLogItem({ fileName: 'old.pdf', state: 'pass', message: 'old' });
		const clearing = logs.clearLogs();
		const liveLog: ILogItem = {
			id: 'new-job',
			fileName: 'new.pdf',
			state: 'pending',
			message: 'new',
		};
		logs.setLogItem(liveLog);
		finishDelete(new Response(null, { status: 204 }));
		await expect(clearing).resolves.toBe(true);
		expect(logs.getLogsList).toEqual([liveLog]);
	});

	it('ends the loader and preserves records when clearing fails during a history request', async () => {
		let resolveHistory!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn((url: string, options?: RequestInit) => {
				if (options?.method === 'DELETE')
					return Promise.resolve(response({ error: 'Журнал занят' }, 500));
				return new Promise<Response>((resolve) => {
					resolveHistory = resolve;
				});
			}),
		);
		const logs = useLogs();
		const existing: ILogItem = { fileName: 'job.pdf', state: 'pass', message: 'ok' };
		logs.setLogItem(existing);
		const loading = logs.fetchGetAllLogs();
		await expect(logs.clearLogs()).resolves.toBe(false);
		expect(logs.isLoading).toBe(false);
		expect(logs.error).toBe('Журнал занят');
		expect(logs.getLogsList).toEqual([existing]);
		resolveHistory(response({ 'old.pdf': { fileName: 'old.pdf', state: 'pass', message: '' } }));
		await loading;
		expect(logs.getLogsList).toEqual([existing]);
		expect(logs.isLoading).toBe(false);
	});
});

describe('settings requests', () => {
	it('keeps the last valid separator after an HTTP error and exposes the server message', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'Недопустимый разделитель' }, 400)),
		);
		const settings = useSettings();
		settings.separators = [{ id: '_', value: '_' }];
		const saved = await settings.fetchSetSeparator('a');
		expect(saved).toBe(false);
		expect(settings.separators).toEqual([{ id: '_', value: '_' }]);
		expect(settings.error).toBe('Недопустимый разделитель');
		expect(settings.pendingSep).toBe(false);
	});

	it('does not mark imported settings ready when either folder is missing', async () => {
		const data: SettingsFileData = {
			foldersDir: '/output/',
			listenDir: '',
			separators: '_',
			ignoredChars: [],
			tagsDir: {},
			ignoredNames: [],
		};
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(data, 201)));
		const settings = useSettings();
		await settings.fetchUploadSettings(data);
		expect(settings.isSettingsDirState).toBe(false);
		expect(settings.isUploadSettings).toBe(false);
	});

	it('restores configured folder paths from the status response', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				response({
					state: true,
					foldersDir: '/output/',
					listenDir: '/input/',
				}),
			),
		);
		const settings = useSettings();
		await settings.fetchSettingsDirState();
		expect(settings.foldersDir).toBe('/output/');
		expect(settings.listenDir).toBe('/input/');
		expect(settings.isSettingsDirState).toBe(true);
	});

	it('waits for a deletion refresh before releasing the pending state', async () => {
		let resolveRefresh!: (value: Response) => void;
		let notifyRefreshStarted!: () => void;
		const refreshStarted = new Promise<void>((resolve) => {
			notifyRefreshStarted = resolve;
		});
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce(new Response(null, { status: 204 }))
				.mockImplementationOnce(
					() =>
						new Promise<Response>((resolve) => {
							resolveRefresh = resolve;
							notifyRefreshStarted();
						}),
				),
		);
		const settings = useSettings();
		const deleting = settings.removeTagItem('CMYK');
		await refreshStarted;
		expect(settings.pendingTagsDir).toBe(true);
		resolveRefresh(response({ RGB: 'rgb' }));
		await deleting;
		expect(Array.from(settings.tagsDir)).toEqual([['RGB', 'rgb']]);
		expect(settings.pendingTagsDir).toBe(false);
	});
	it.each(['tag', 'separator', 'character'] as const)(
		'recognizes a successful %s deletion even if refreshing fails',
		async (kind) => {
			vi.stubGlobal(
				'fetch',
				vi
					.fn()
					.mockResolvedValueOnce(new Response(null, { status: 204 }))
					.mockResolvedValueOnce(response({ error: 'Не удалось обновить список' }, 500)),
			);
			const settings = useSettings();
			settings.tagsDir = new Map([['CMYK', 'press']]);
			settings.separators = [{ id: '_', value: '_' }];
			settings.ignoredChars = [{ id: 'one', value: '!' }];
			const result =
				kind === 'tag'
					? await settings.removeTagItem('CMYK')
					: kind === 'separator'
						? await settings.removeSeparatorItem('_')
						: await settings.removeIgnoredItem('one');
			expect(result).toBe(true);
			expect(
				kind === 'tag'
					? settings.tagsDir.size
					: kind === 'separator'
						? settings.separators.length
						: settings.ignoredChars.length,
			).toBe(0);
			expect(settings.error).toBe('Не удалось обновить список');
		},
	);

	it('reports folder request errors instead of replacing valid options with an empty list', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'Папка недоступна' }, 500)),
		);
		const settings = useSettings();
		settings.folders = ['CMYK'];
		await settings.fetchAllFolders();
		expect(settings.folders).toEqual(['CMYK']);
		expect(settings.error).toBe('Папка недоступна');
	});
});

describe('socket subscriptions', () => {
	it('returns cleanup for exactly the registered log listener', () => {
		const socketStore = useSocket();
		const listener = vi.fn();
		const unsubscribe = socketStore.onLog(listener);
		expect(unsubscribe).toBeTypeOf('function');
		unsubscribe();
		expect(socketStore.socket.off).toHaveBeenCalledWith('log', listener);
	});

	it('subscribes and unsubscribes the logsCleared listener', () => {
		const socketStore = useSocket();
		const listener = vi.fn();
		const unsubscribe = socketStore.onLogsCleared(listener);
		expect(socketStore.socket.on).toHaveBeenCalledWith('logsCleared', listener);
		unsubscribe();
		expect(socketStore.socket.off).toHaveBeenCalledWith('logsCleared', listener);
	});
});
