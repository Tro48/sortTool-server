import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkingWithFiles from '@/components/WorkingWithFiles.vue';
import { useSettings } from '@/stores/useSettingsStore';
import {
	chooseFile,
	globalOptions,
	response,
	setupRouter,
	stubFetch,
	uploadFetch,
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
