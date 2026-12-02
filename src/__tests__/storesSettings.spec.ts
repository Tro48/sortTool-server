import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsFileData } from '@/types/types';
import { useSettings } from '@/stores/useSettingsStore';

const response = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => vi.unstubAllGlobals());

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
