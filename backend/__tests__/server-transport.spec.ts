// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerHarness, StartOptions } from './fixtures/serverHarness';
import { createServerHarness } from './fixtures/serverHarness';

let h: ServerHarness;
let base: string;
let request: ServerHarness['request'];
let post: ServerHarness['post'];
let socketHandshake: ServerHarness['socketHandshake'];

beforeEach(async () => {
	h = await createServerHarness('sorttool-api-transport');
	base = h.base;
	request = h.request;
	post = h.post;
	socketHandshake = h.socketHandshake;
});

afterEach(async () => {
	await h.dispose();
});

async function restart(options: StartOptions = {}) {
	await h.restart(options);
	base = h.base;
}

describe('LAN and transport API', () => {
	it('accepts any LAN host and cross-origin HTTP requests with CORS headers by default', async () => {
		const response = await post('/api/separators/set/', { value: '_' }, 'http://192.168.1.20:5173', '192.168.1.50:5050');
		expect(response.status).toBe(201);
		expect(response.headers['access-control-allow-origin']).toBe('http://192.168.1.20:5173');
		expect(response.headers.vary).toContain('Origin');
		const lanHost = await request('/api/settings/status', {
			headers: { Host: 'sorttool-internal:5050' },
		});
		expect(lanHost.status).toBe(400);
	});

	it('allows remote Socket.IO polling and WebSocket connections by default', async () => {
		const polling = await socketHandshake('http://workstation.example');
		expect(polling.status).toBe(200);
		expect(polling.headers.get('access-control-allow-origin')).toBe(
			'http://workstation.example',
		);

		const { io: socketClient } = await import('socket.io-client');
		const socket = socketClient(base, {
			transports: ['websocket'],
			reconnection: false,
			timeout: 5000,
			extraHeaders: { Origin: 'http://workstation.example' },
		});
		try {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 5000);
				socket.once('connect', () => {
					clearTimeout(timer);
					resolve();
				});
				socket.once('connect_error', (error) => {
					clearTimeout(timer);
					reject(error);
				});
			});
			expect(socket.connected).toBe(true);
		} finally {
			socket.disconnect();
		}
	});

	it('retains optional explicit host and origin allowlists as opt-in', async () => {
		await restart({
			allowedOrigins: ['https://trusted.example'],
			allowedHosts: ['sorttool-internal'],
		});
		expect(
			(await post('/api/separators/set/', { value: '_' }, 'https://untrusted.example', 'sorttool-internal:5050'))
				.status,
		).toBe(403);
		expect(
			(await post('/api/separators/set/', { value: '_' }, 'https://trusted.example', '192.168.1.50:5050'))
				.status,
		).toBe(403);
		const allowed = await post(
			'/api/separators/set/',
			{ value: '_' },
			'https://trusted.example',
			'sorttool-internal:5050',
		);
		expect(allowed.status).toBe(201);
		expect(allowed.headers['access-control-allow-origin']).toBe('https://trusted.example');

		const rejectedHandshake = await socketHandshake('https://untrusted.example');
		expect(rejectedHandshake.status).toBe(403);
		const handshake = await socketHandshake('https://trusted.example');
		expect(handshake.status).toBe(200);
		expect(handshake.headers.get('access-control-allow-origin')).toBe(
			'https://trusted.example',
		);
	});

	it('serves Vue routes on direct refresh and does not return HTML for unknown APIs', async () => {
		const response = await fetch(base + '/setupSettings');
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('SortTool');
		expect((await fetch(base + '/api/not-found')).status).toBe(404);
	});
});
