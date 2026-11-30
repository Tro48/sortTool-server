import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import AddSettingsDir from '@/components/AddSettingsDir.vue';
import Main from '@/components/Main.vue';
import WorkingWithFiles from '@/components/WorkingWithFiles.vue';
import { useSettings } from '@/stores/useSettingsStore';
import type { SettingsFileData } from '@/types/types';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

const validSettings: SettingsFileData = {
	foldersDir: '/output/',
	listenDir: '/input/',
	separators: '_',
	ignoredChars: [{ id: 'ignored-1', value: '!' }],
	tagsDir: { CMYK: 'press' },
	ignoredNames: ['temporary'],
};

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

async function setupRouter(initial = '/') {
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/', name: 'Home', component: { template: '<div>Home</div>' } },
			{ path: '/setupSettings', name: 'SetupSettings', component: AddSettingsDir },
		],
	});
	await router.push(initial);
	return router;
}

function stubFetch(handler: (url: string, options?: RequestInit) => Promise<Response>) {
	const fetchMock = vi.fn(handler);
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

function uploadFetch(data: SettingsFileData = validSettings) {
	return stubFetch(async (url) => {
		if (url.endsWith('/api/settings/upload')) return response(data, 201);
		throw new Error(`Unexpected request: ${url}`);
	});
}

async function chooseFile(
	wrapper: VueWrapper,
	fileOrContents: File | string,
	name = 'settings.json',
) {
	const input = wrapper.get('input[type="file"]');
	const file =
		typeof fileOrContents === 'string'
			? new File([fileOrContents], name, { type: 'application/json' })
			: fileOrContents;
	Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
	await input.trigger('change');
	return { input, file };
}

beforeEach(() => {
	setActivePinia(createPinia());
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('settings import with the real FileReader', () => {
	it('shows reading and saving progress, then a visible success without redundant status requests', async () => {
		let finishUpload!: (value: Response) => void;
		const pendingUpload = new Promise<Response>((resolve) => {
			finishUpload = resolve;
		});
		const fetchMock = stubFetch(async (url) => {
			if (url.endsWith('/api/settings/upload')) return pendingUpload;
			throw new Error(`Unexpected request: ${url}`);
		});
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		await chooseFile(wrapper, JSON.stringify(validSettings));
		expect(wrapper.text()).toContain('Чтение файла настроек');
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(wrapper.text()).toContain('Сохранение настроек на сервере');

		finishUpload(response(validSettings, 201));
		await vi.waitFor(() => expect(wrapper.text()).toContain('Настройки успешно загружены'));

		const settings = useSettings();
		expect(settings.foldersDir).toBe('/output/');
		expect(settings.listenDir).toBe('/input/');
		expect(Array.from(settings.tagsDir)).toEqual([['CMYK', 'press']]);
		expect(wrapper.find('[role="alert"]').exists()).toBe(false);
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['/api/settings/upload']);
		wrapper.unmount();
	});

	it('imports valid exported JSON that starts with a UTF-8 BOM', async () => {
		uploadFetch();
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		await chooseFile(wrapper, '\uFEFF' + JSON.stringify(validSettings));
		await vi.waitFor(() => expect(wrapper.text()).toContain('Настройки успешно загружены'));

		expect(useSettings().foldersDir).toBe('/output/');
		wrapper.unmount();
	});

	it('shows a server error, resets the picker, and accepts the same file again', async () => {
		let attempts = 0;
		const fetchMock = stubFetch(async (url) => {
			if (!url.endsWith('/api/settings/upload'))
				throw new Error(`Unexpected request: ${url}`);
			attempts += 1;
			return attempts === 1
				? response({ error: 'Папка недоступна' }, 400)
				: response(validSettings, 201);
		});
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		const { input, file } = await chooseFile(wrapper, JSON.stringify(validSettings));
		await vi.waitFor(() =>
			expect(wrapper.get('[role="alert"]').text()).toContain('Папка недоступна'),
		);
		expect((input.element as HTMLInputElement).value).toBe('');
		expect(wrapper.get('button').attributes('disabled')).toBeUndefined();

		await chooseFile(wrapper, file);
		await vi.waitFor(() => expect(wrapper.text()).toContain('Настройки успешно загружены'));

		expect(fetchMock).toHaveBeenCalledTimes(2);
		wrapper.unmount();
	});

	it('reports a read error and re-enables selection', async () => {
		const fetchMock = stubFetch(async (url) => {
			throw new Error(`Unexpected request: ${url}`);
		});
		vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (
			this: FileReader,
		) {
			queueMicrotask(() => this.dispatchEvent(new Event('error')));
		});
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		const { input } = await chooseFile(wrapper, JSON.stringify(validSettings));
		await vi.waitFor(() =>
			expect(wrapper.get('[role="alert"]').text()).toContain(
				'Не удалось прочитать файл настроек',
			),
		);
		expect((input.element as HTMLInputElement).value).toBe('');
		expect(wrapper.get('button').attributes('disabled')).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
		wrapper.unmount();
	});

	it('does not leave the picker disabled when reading is aborted', async () => {
		stubFetch(async (url) => {
			throw new Error(`Unexpected request: ${url}`);
		});
		const originalRead = FileReader.prototype.readAsText;
		vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (
			this: FileReader,
			blob: Blob,
		) {
			const result = originalRead.call(this, blob);
			queueMicrotask(() => this.abort());
			return result;
		});
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		const { input } = await chooseFile(wrapper, JSON.stringify(validSettings));
		await vi.waitFor(() =>
			expect(wrapper.get('[role="alert"]').text()).toContain(
				'Чтение файла настроек прервано',
			),
		);
		expect((input.element as HTMLInputElement).value).toBe('');
		expect(wrapper.get('button').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});

	it('does not leave the picker disabled when readAsText throws synchronously', async () => {
		stubFetch(async (url) => {
			throw new Error(`Unexpected request: ${url}`);
		});
		vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(() => {
			throw new Error('read failed');
		});
		const router = await setupRouter('/');
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});

		const { input } = await chooseFile(wrapper, JSON.stringify(validSettings));
		await vi.waitFor(() =>
			expect(wrapper.get('[role="alert"]').text()).toContain(
				'Не удалось прочитать файл настроек',
			),
		);
		expect((input.element as HTMLInputElement).value).toBe('');
		expect(wrapper.get('button').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});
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
