import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSocket } from '@/stores/useSocketStore';
import LogsBlock from '@/components/LogsBlock.vue';
import Main from '@/components/Main.vue';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

beforeEach(() => {
	setActivePinia(createPinia());
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
});
afterEach(() => vi.unstubAllGlobals());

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
