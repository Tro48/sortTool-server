import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useSettings, useSocket } from '@/stores/useSettingsStore';
import AddSettingsDir from '@/components/AddSettingsDir.vue';
import InputFolders from '@/components/InputFolders.vue';
import Input from '@/components/Input.vue';
import LogsBlock from '@/components/LogsBlock.vue';
import Main from '@/components/Main.vue';
import SettingsBlock from '@/components/SettingsBlock.vue';
import SettingsInputPanel from '@/components/SettingsInputPanel.vue';
import WorkingWithFiles from '@/components/WorkingWithFiles.vue';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

async function setupRoute() {
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/', name: 'Home', component: { template: '<div>Home</div>' } },
			{ path: '/setupSettings', name: 'SetupSettings', component: AddSettingsDir },
		],
	});
	await router.push('/setupSettings');
	return router;
}

beforeEach(() => {
	setActivePinia(createPinia());
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
});
afterEach(() => vi.unstubAllGlobals());

describe('folder setup', () => {
	it('keeps save disabled when both paths are invalid', async () => {
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('invalid-input');
		await wrapper.get('#folderRoot').setValue('invalid-output');
		expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
		wrapper.unmount();
	});

	it('accepts absolute paths without requiring a trailing slash', async () => {
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('C:\\Input');
		await wrapper.get('#folderRoot').setValue('C:\\Output');
		expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined();
		expect(wrapper.find('.input-error').exists()).toBe(false);
		wrapper.unmount();
	});

	it('stays on setup and displays a server error when saving paths fails', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'Папка не существует' }, 400)),
		);
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('/input/');
		await wrapper.get('#folderRoot').setValue('/output/');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect(router.currentRoute.value.name).toBe('SetupSettings');
		expect(wrapper.get('[role="alert"]').text()).toContain('Папка не существует');
		wrapper.unmount();
	});
});

describe('settings import', () => {
	it('shows malformed JSON errors and lets the same file be chosen again', async () => {
		const router = await setupRoute();
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', {
			value: [new File(['{'], 'settings.json')],
		});
		await input.trigger('change');
		await vi.waitFor(() => expect(wrapper.find('[role="alert"]').exists()).toBe(true));
		expect(wrapper.get('[role="alert"]').text()).toContain('JSON');
		expect(router.currentRoute.value.name).toBe('SetupSettings');
		expect((input.element as HTMLInputElement).value).toBe('');
		wrapper.unmount();
	});
});

describe('settings controls', () => {
	it('allows deleting an existing color scheme', () => {
		const settings = useSettings();
		settings.tagsDir.set('CMYK', 'Print');
		const wrapper = mount(SettingsBlock, {
			global: {
				...globalOptions,
				stubs: { ...globalOptions.stubs, WorkingWithFiles: true, SettingsInputPanel: true },
			},
		});
		expect(wrapper.get('.delete-button').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});

	it('retains a rejected separator in the input so it can be corrected', async () => {
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce(response('_'))
				.mockResolvedValueOnce(response({ error: 'Не удалось сохранить' }, 500)),
		);
		const wrapper = mount(SettingsInputPanel, {
			props: { typeInput: 'separator' },
			global: globalOptions,
		});
		await flushPromises();
		await wrapper.get('input').setValue('#');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect((wrapper.get('input').element as HTMLInputElement).value).toBe('#');
		wrapper.unmount();
	});

	it('removes its folder listener on unmount', () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(['Print'])));
		const wrapper = mount(InputFolders, { props: { modelValue: 'Print' } });
		const socket = useSocket().socket;
		const registered = vi
			.mocked(socket.on)
			.mock.calls.find(([event]) => event === 'newFolderAadd');
		expect(registered).toBeDefined();
		wrapper.unmount();
		expect(socket.off).toHaveBeenCalledWith('newFolderAadd', registered?.[1]);
	});
});

describe('input events', () => {
	it('emits one model update for a single input event', async () => {
		const wrapper = mount(Input, { props: { type: 'text', placeholder: 'Value' } });
		await wrapper.get('input').setValue('CMYK');
		expect(wrapper.emitted('update:modelValue')).toEqual([['CMYK']]);
		wrapper.unmount();
	});
});

describe('color scheme validation', () => {
	it.each(['CMYK,', ',CMYK', 'CMYK,CMYK'])(
		'rejects incomplete or repeated schemes: %s',
		async (value) => {
			vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
			const wrapper = mount(SettingsInputPanel, {
				props: { typeInput: 'tagsInput' },
				global: { ...globalOptions, stubs: { ...globalOptions.stubs, InputFolders: true } },
			});
			await flushPromises();
			await wrapper.get('input').setValue(value);
			expect(wrapper.find('.input-error').exists()).toBe(true);
			wrapper.unmount();
		},
	);

	it('normalizes saved schemes consistently with duplicate detection', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(response({}))
			.mockResolvedValueOnce(response({ CMYK: 'Print' }));
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(SettingsInputPanel, {
			props: { typeInput: 'tagsInput' },
			global: { ...globalOptions, stubs: { ...globalOptions.stubs, InputFolders: true } },
		});
		await flushPromises();
		await wrapper.get('input').setValue(' cmyk ');
		wrapper.findComponent(InputFolders).vm.$emit('update:modelValue', 'Print');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body)).toEqual({ CMYK: 'Print' });
		wrapper.unmount();
	});
});

describe('socket component lifecycle', () => {
	it('cleans up the log listener when leaving the logs tab', () => {
		const wrapper = mount(LogsBlock, { global: globalOptions });
		const socket = useSocket().socket;
		const registered = vi.mocked(socket.on).mock.calls.find(([event]) => event === 'log');
		wrapper.unmount();
		expect(socket.off).toHaveBeenCalledWith('log', registered?.[1]);
	});

	it('shows asynchronous server errors and unregisters every listener on unmount', async () => {
		const wrapper = mount(Main, {
			global: { ...globalOptions, stubs: { ...globalOptions.stubs, TabsPanel: true } },
		});
		const socket = useSocket().socket;
		const listeners = vi.mocked(socket.on).mock.calls;
		const errorListener = listeners.find(([event]) => event === 'errorFolderDir')?.[1];
		expect(errorListener).toBeTypeOf('function');
		if (errorListener) errorListener('Папка назначения недоступна');
		await flushPromises();
		expect(wrapper.get('[role="alert"]').text()).toBe('Папка назначения недоступна');
		wrapper.unmount();
		for (const [event, listener] of listeners) {
			expect(socket.off).toHaveBeenCalledWith(event, listener);
		}
	});
});

describe('log clearing', () => {
	beforeEach(() => {
		Object.defineProperty(HTMLDialogElement.prototype, 'close', {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.open = false;
			},
		});
		Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.open = true;
			},
		});
	});
	afterEach(() => {
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
		Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
	});

	const existingLogs = {
		'job.pdf': { fileName: 'job.pdf', state: 'pass', message: 'Готово' },
	};

	function buttonByText(wrapper: VueWrapper, text: string) {
		return wrapper
			.get('dialog')
			.findAll('button')
			.find((button) => button.text() === text);
	}

	it('shows a Russian clear button and asks for confirmation before deleting history', async () => {
		const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
			if (options?.method === 'DELETE') return new Response(null, { status: 204 });
			return response(existingLogs);
		});
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await flushPromises();
		const clearButton = wrapper.get('.clear-logs-button');
		expect(clearButton.attributes('aria-label')).toBe('Очистить логи');
		expect(clearButton.attributes('title')).toBe('Очистить логи');
		expect(clearButton.text()).toBe('');
		expect(clearButton.element.closest('.message-header')).not.toBeNull();
		expect(wrapper.find('.logs-toolbar').exists()).toBe(false);
		await clearButton.trigger('click');
		expect(wrapper.get('dialog').text()).toContain('Очистить');
		expect(
			fetchMock.mock.calls.filter(([, options]) => options?.method === 'DELETE'),
		).toHaveLength(0);
		await buttonByText(wrapper, 'Отмена')!.trigger('click');
		expect(wrapper.find('dialog').exists()).toBe(false);
		expect(wrapper.text()).toContain('job.pdf');
		wrapper.unmount();
	});

	it('clears the visible list after confirmation', async () => {
		const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
			if (options?.method === 'DELETE') return new Response(null, { status: 204 });
			return response(existingLogs);
		});
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await flushPromises();
		await wrapper.get('.clear-logs-button').trigger('click');
		await buttonByText(wrapper, 'Очистить')!.trigger('click');
		await flushPromises();
		expect(wrapper.find('dialog').exists()).toBe(false);
		expect(wrapper.text()).toContain('Логи отсутствуют');
		expect(
			fetchMock.mock.calls.filter(([, options]) => options?.method === 'DELETE'),
		).toHaveLength(1);
		wrapper.unmount();
	});

	it('guards against duplicate confirmation clicks while clearing', async () => {
		let finish!: (value: Response) => void;
		const pending = new Promise<Response>((resolve) => {
			finish = resolve;
		});
		const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
			if (options?.method === 'DELETE') return pending;
			return response(existingLogs);
		});
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await flushPromises();
		await wrapper.get('.clear-logs-button').trigger('click');
		const confirm = buttonByText(wrapper, 'Очистить')!;
		await confirm.trigger('click');
		await confirm.trigger('click');
		expect(
			fetchMock.mock.calls.filter(([, options]) => options?.method === 'DELETE'),
		).toHaveLength(1);
		for (const button of wrapper.get('dialog').findAll('button'))
			expect(button.attributes('disabled')).toBeDefined();
		finish(new Response(null, { status: 204 }));
		await flushPromises();
		expect(wrapper.text()).toContain('Логи отсутствуют');
		wrapper.unmount();
	});

	it('keeps the dialog open, shows the error, and preserves rows when clearing fails', async () => {
		const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
			if (options?.method === 'DELETE')
				return response({ error: 'Не удалось очистить журнал' }, 500);
			return response(existingLogs);
		});
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await flushPromises();
		await wrapper.get('.clear-logs-button').trigger('click');
		await buttonByText(wrapper, 'Очистить')!.trigger('click');
		await flushPromises();
		expect(wrapper.get('dialog [role="alert"]').text()).toBe(
			'Не удалось очистить журнал',
		);
		expect(wrapper.text()).toContain('job.pdf');
		wrapper.unmount();
	});

	it('clears the list when another client clears logs', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(existingLogs)));
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await flushPromises();
		const socket = useSocket().socket;
		const listener = vi
			.mocked(socket.on)
			.mock.calls.find(([event]) => event === 'logsCleared')?.[1] as
			| (() => void)
			| undefined;
		expect(listener).toBeTypeOf('function');
		listener?.();
		await nextTick();
		expect(wrapper.text()).toContain('Логи отсутствуют');
		wrapper.unmount();
		expect(socket.off).toHaveBeenCalledWith('logsCleared', listener);
	});
});

describe('folder options loading', () => {
	it('keeps the selected folder visible and disables selection while refreshing', async () => {
		let resolveFolders!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						resolveFolders = resolve;
					}),
			),
		);
		useSettings().folders = ['Print'];
		const wrapper = mount(InputFolders, { props: { modelValue: 'Print' } });
		await nextTick();
		expect(wrapper.get('.single-value').text()).toBe('Print');
		expect(wrapper.get('input').attributes('disabled')).toBeDefined();
		resolveFolders(response(['Print', 'RGB']));
		await flushPromises();
		expect(wrapper.get('.single-value').text()).toBe('Print');
		expect(wrapper.get('input').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});
});
