import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AddSettingsDir from '@/components/AddSettingsDir.vue';
import Main from '@/components/Main.vue';
import { useSettings } from '@/stores/useSettingsStore';
import type { SettingsFileData } from '@/types/types';
import {
	chooseFile,
	globalOptions,
	response,
	setupRouter,
	stubFetch,
	validSettings,
} from './settingsImportFixtures';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

beforeEach(() => {
	setActivePinia(createPinia());
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('settings import updates the initial setup screen', () => {
	it('shows progress and saves a valid file before transitioning from setup to Home', async () => {
		let finishUpload!: (value: Response) => void;
		const pendingUpload = new Promise<Response>((resolve) => {
			finishUpload = resolve;
		});
		const fetchMock = stubFetch(async (url) => {
			if (url.endsWith('/api/settings/upload')) return pendingUpload;
			throw new Error(`Unexpected request: ${url}`);
		});
		const router = await setupRouter('/setupSettings');
		const wrapper = mount(AddSettingsDir, {
			global: { ...globalOptions, plugins: [router] },
		});

		await chooseFile(wrapper, JSON.stringify(validSettings));
		expect(wrapper.text()).toContain('Чтение файла настроек');
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(wrapper.text()).toContain('Сохранение настроек на сервере');

		finishUpload(response(validSettings, 201));
		await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('Home'));
		expect(wrapper.text()).toContain('Настройки успешно загружены');
		expect(useSettings().importSuccess).toBe('Настройки успешно загружены');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		wrapper.unmount();
	});

	it('refreshes folder fields when an import changes stored paths but setup remains open', async () => {
		const imported: SettingsFileData = {
			...validSettings,
			foldersDir: '/new-output/',
			listenDir: '',
		};
		stubFetch(async (url) => {
			if (url.endsWith('/api/settings/upload')) return response(imported, 201);
			if (url.endsWith('/api/settings/status'))
				return response(
					{
						state: false,
						foldersDir: imported.foldersDir,
						listenDir: imported.listenDir,
					},
					400,
				);
			throw new Error(`Unexpected request: ${url}`);
		});
		const settings = useSettings();
		settings.foldersDir = '/old-output/';
		settings.listenDir = '/old-input/';
		const router = await setupRouter('/');
		const wrapper = mount(AddSettingsDir, {
			global: { ...globalOptions, plugins: [router] },
		});

		await chooseFile(wrapper, JSON.stringify(imported));
		await vi.waitFor(() => expect(wrapper.text()).toContain('Укажите папку'));

		expect((wrapper.get('#folderRoot').element as HTMLInputElement).value).toBe('/new-output/');
		expect((wrapper.get('#folderListen').element as HTMLInputElement).value).toBe('');
		wrapper.unmount();
	});
});

describe('settings import success on the home screen', () => {
	it('shows the stored import result outside the settings tab', async () => {
		const settings = useSettings();
		settings.importSuccess = 'Настройки успешно загружены';
		const wrapper = mount(Main, {
			global: {
				...globalOptions,
				stubs: { ...globalOptions.stubs, TabsPanel: true },
			},
		});

		expect(wrapper.get('[role="status"]').text()).toBe('Настройки успешно загружены');
		wrapper.unmount();
	});
});
