import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

describe('API URL configuration', () => {
	it('accepts a complete API URL without a separate port variable', async () => {
		vi.stubEnv('VITE_API_URL', 'https://sort.example.test');
		vi.stubEnv('VITE_PORT', undefined);
		vi.resetModules();
		const { BASE_URL } = await import('@/stores/useSettingsStore');
		expect(BASE_URL).toBe('https://sort.example.test');
	});

	it('does not append a second port to an API URL that already includes one', async () => {
		vi.stubEnv('VITE_API_URL', 'http://localhost:5050/');
		vi.stubEnv('VITE_PORT', '5050');
		vi.resetModules();
		const { BASE_URL } = await import('@/stores/useSettingsStore');
		expect(BASE_URL).toBe('http://localhost:5050');
	});
});
