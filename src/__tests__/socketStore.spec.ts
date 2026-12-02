import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSocket } from '@/stores/useSocketStore';

vi.mock('socket.io-client', () => ({
	io: () => ({ on: vi.fn(), off: vi.fn() }),
}));

beforeEach(() => setActivePinia(createPinia()));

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
