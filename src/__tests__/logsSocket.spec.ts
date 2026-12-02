// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { isReactive } from 'vue';
import { Server } from 'socket.io';
import type { ILogItem } from '@/types/types';

let server: http.Server;
let ioServer: Server;
let base = '';
let history: Record<string, ILogItem>;
let LogsBlock: typeof import('@/components/LogsBlock.vue').default;
let useSocket: typeof import('@/stores/useSocketStore').useSocket;
let sockets: Array<{ connected: boolean; disconnect: () => void }> = [];

const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

function response(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

beforeAll(async () => {
	server = http.createServer();
	ioServer = new Server(server, { cors: { origin: true } });
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	vi.stubEnv('VITE_API_URL', base);
	({ useSocket } = await import('@/stores/useSocketStore'));
	LogsBlock = (await import('@/components/LogsBlock.vue')).default;
});

beforeEach(() => {
	history = {};
	setActivePinia(createPinia());
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, options?: RequestInit) => {
			if (String(url).endsWith('/api/logs') && options?.method === 'DELETE')
				return new Response(null, { status: 204 });
			return response(history);
		}),
	);
});

afterEach(() => {
	for (const socket of sockets) socket.disconnect();
	sockets = [];
	vi.unstubAllGlobals();
});

afterAll(async () => {
	await new Promise<void>((resolve) => ioServer.close(() => resolve()));
});

describe('live log socket integration', () => {
	it('appends a real Socket.IO event to the reactive store and rendered rows without reload', async () => {
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await vi.waitFor(() => expect(ioServer.engine.clientsCount).toBe(1));
		const socketStore = useSocket();
		sockets.push(socketStore.socket);
		await vi.waitFor(() => expect(socketStore.socket.connected).toBe(true));

		const live: ILogItem = {
			id: 'live-job',
			fileName: 'live_CMYK.pdf',
			state: 'pass',
			message: 'Новая строка без перезагрузки',
		};
		ioServer.emit('log', live);
		await vi.waitFor(() => expect(wrapper.text()).toContain('Новая строка без перезагрузки'), {
			timeout: 3000,
			interval: 10,
		});
		expect(wrapper.text()).toContain('live_CMYK.pdf');
		expect(wrapper.findAll('.log-item')).toHaveLength(1);
		expect(isReactive(socketStore.socket)).toBe(false);

		wrapper.unmount();
		expect(socketStore.socket.listeners('log')).toHaveLength(0);
	});

	it('renders a live row immediately while the initial history request is still pending', async () => {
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
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await vi.waitFor(() => expect(ioServer.engine.clientsCount).toBe(1));
		await vi.waitFor(() => expect(resolveHistory).toBeTypeOf('function'));
		const socketStore = useSocket();
		sockets.push(socketStore.socket);
		await vi.waitFor(() => expect(socketStore.socket.connected).toBe(true));
		const { useLogs } = await import('@/stores/useLogsStore');
		expect(useLogs().isLoading).toBe(true);

		const live: ILogItem = {
			id: 'live-while-loading',
			fileName: 'early_CMYK.pdf',
			state: 'pass',
			message: 'Строка до загрузки истории',
		};
		ioServer.emit('log', live);
		await vi.waitFor(
			() => expect(wrapper.text()).toContain('Строка до загрузки истории'),
			{ timeout: 3000, interval: 10 },
		);
		expect(wrapper.findAll('.log-item')).toHaveLength(1);
		expect(useLogs().isLoading).toBe(true);

		resolveHistory(response({}));
		await flushPromises();
		expect(wrapper.text()).toContain('Строка до загрузки истории');
		wrapper.unmount();
	});

	it('refetches missed history after a reconnect without a page reload', async () => {
		const wrapper = mount(LogsBlock, { global: globalOptions });
		await vi.waitFor(() => expect(ioServer.engine.clientsCount).toBe(1));
		await flushPromises();
		expect(wrapper.text()).toContain('Логи отсутствуют');

		const socketStore = useSocket();
		sockets.push(socketStore.socket);
		socketStore.socket.disconnect();
		await vi.waitFor(() => expect(socketStore.socket.connected).toBe(false));
		history['missed.pdf'] = {
			fileName: 'missed.pdf',
			state: 'pass',
			message: 'Пропущенное событие',
		};
		socketStore.socket.connect();
		await vi.waitFor(() => expect(wrapper.text()).toContain('Пропущенное событие'), {
			timeout: 3000,
			interval: 10,
		});
		expect(wrapper.text()).toContain('missed.pdf');
		wrapper.unmount();
	});
});
