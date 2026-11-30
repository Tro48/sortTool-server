// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import http from 'http';

let root: string;
let base: string;
let application: ReturnType<(typeof import('../server/app'))['createApplication']>;

async function start(options: { allowedOrigins?: string[]; allowedHosts?: string[] } = {}) {
	const { createApplication } = await import('../server/app');
	application = createApplication({
		distPath: path.join(root, 'dist'),
		...options,
	});
	await new Promise<void>((resolve, reject) => {
		application.server.once('error', reject);
		application.server.listen(0, '127.0.0.1', resolve);
	});
	base = `http://127.0.0.1:${(application.server.address() as AddressInfo).port}`;
}

async function restart(options: { allowedOrigins?: string[]; allowedHosts?: string[] } = {}) {
	await application.close();
	await start(options);
}

beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-api-'));
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	fs.mkdirSync(path.join(root, 'dist'));
	fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<html>SortTool</html>');
	fs.mkdirSync(path.join(root, 'backend'), { recursive: true });
	await start();
});
afterEach(async () => {
	await application?.close();
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

type RawResponse = {
	status: number;
	headers: http.IncomingHttpHeaders;
	text: string;
	json: <T>() => T;
};

function request(
	route: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			base + route,
			{ method: options.method || 'GET', headers: options.headers },
			(response) => {
				let text = '';
				response.on('data', (chunk) => (text += chunk));
				response.on('end', () =>
					resolve({
						status: response.statusCode || 0,
						headers: response.headers,
						text,
						json: <T>() => JSON.parse(text) as T,
					}),
				);
			},
		);
		req.on('error', reject);
		if (options.body) req.write(options.body);
		req.end();
	});
}

function post(route: string, data: unknown, origin = '', host = '') {
	return request(route, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(origin ? { Origin: origin } : {}),
			...(host ? { Host: host } : {}),
		},
		body: JSON.stringify(data),
	});
}

function readLogs(file = path.join(root, 'backend', 'logs.json')) {
	return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
		string,
		{ fileName: string; state: string }
	>;
}

function logFor(fileName: string) {
	return Object.values(readLogs()).find((log) => log.fileName === fileName);
}

async function socketHandshake(origin: string) {
	return fetch(base + '/socket.io/?EIO=4&transport=polling', { headers: { Origin: origin } });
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

	it('reports missing directories and initializes a JSON log history', async () => {
		expect((await fetch(base + '/api/settings/status')).status).toBe(400);
		expect(await (await fetch(base + '/api/logs')).json()).toEqual({});
	});

	it('rejects malformed imports and JSON without breaking subsequent requests', async () => {
		expect((await post('/api/settings/upload', { ignoredNames: null })).status).toBe(400);
		const invalid = await fetch(base + '/api/settings/upload', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{invalid',
		});
		expect(invalid.status).toBe(400);
		expect(await (await fetch(base + '/api/tagsDir')).json()).toEqual({});
	});

	it('serializes concurrent modifications without losing settings', async () => {
		const responses = await Promise.all(
			Array.from({ length: 8 }, (_, n) =>
				post('/api/ignoredChars/set/', { value: String(n) }),
			),
		);
		expect(responses.map((r) => r.status)).toEqual(Array(8).fill(201));
		const entries = (await (await fetch(base + '/api/ignoredChars')).json()) as {
			id: string;
		}[];
		expect(entries).toHaveLength(8);
		expect(new Set(entries.map((e: { id: string }) => e.id)).size).toBe(8);
	});

	it('does not delete a separator changed by another client', async () => {
		await post('/api/separators/set/', { value: '_' });
		await post('/api/separators/set/', { value: '+' });
		const response = await fetch(base + '/api/separators/delete/', {
			method: 'DELETE',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: '_' }),
		});
		expect(response.status).toBe(400);
		expect(await (await fetch(base + '/api/separators')).json()).toBe('+');
	});

	it('clears log history on disk and notifies clients only after persistence', async () => {
		fs.writeFileSync(
			path.join(root, 'backend', 'logs.json'),
			JSON.stringify({ 'job.pdf': { fileName: 'job.pdf', state: 'pass', message: 'ok' } }),
		);
		let persistedAtEvent = '';
		const emit = vi.spyOn(application.io, 'emit').mockImplementation(((
			event: string,
			..._args: unknown[]
		) => {
			if (event === 'logsCleared')
				persistedAtEvent = fs.readFileSync(
					path.join(root, 'backend', 'logs.json'),
					'utf8',
				);
			return true;
		}) as unknown as typeof application.io.emit);
		const response = await fetch(base + '/api/logs', { method: 'DELETE' });
		expect(response.status).toBe(204);
		expect(readLogs()).toEqual({});
		expect(emit).toHaveBeenCalledWith('logsCleared');
		expect(persistedAtEvent).toBe('{}');
	});

	it('keeps log records and sends no clear event when persistence fails', async () => {
		const logsPath = path.join(root, 'backend', 'logs.json');
		fs.writeFileSync(
			logsPath,
			JSON.stringify({ 'job.pdf': { fileName: 'job.pdf', state: 'pass', message: 'ok' } }),
		);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(to).endsWith('logs.json')) throw new Error('disk failure');
			return rename(from, to);
		});
		const emit = vi.spyOn(application.io, 'emit');
		const response = await fetch(base + '/api/logs', { method: 'DELETE' });
		expect(response.status).toBe(500);
		expect(readLogs()).toHaveProperty('job.pdf');
		expect(emit).not.toHaveBeenCalledWith('logsCleared');
	});

	it('rejects incomplete imports instead of clearing existing settings', async () => {
		await post('/api/separators/set/', { value: '_' });
		expect((await post('/api/settings/upload', {})).status).toBe(400);
		expect(await (await fetch(base + '/api/separators')).json()).toBe('_');
	});

	it('allows restoring corrupt settings by importing a complete valid file', async () => {
		await fetch(base + '/api/settings/status');
		fs.writeFileSync(path.join(root, 'backend', 'settings.json'), '{broken');
		const data = {
			foldersDir: '',
			listenDir: '',
			separators: '_',
			tagsDir: {},
			ignoredChars: [],
			ignoredNames: [],
		};
		expect((await post('/api/settings/upload', data)).status).toBe(201);
		expect(await (await fetch(base + '/api/separators')).json()).toBe('_');
		const backup = fs
			.readdirSync(path.join(root, 'backend'))
			.find((file) => file.startsWith('settings.json.corrupt-'));
		expect(backup).toBeDefined();
		expect(fs.readFileSync(path.join(root, 'backend', backup!), 'utf8')).toBe('{broken');
	});

	it('reprocesses preserved files when routing rules are corrected', async () => {
		const input = path.join(root, 'input');
		const output = path.join(root, 'output');
		fs.mkdirSync(input);
		fs.mkdirSync(path.join(output, 'press'), { recursive: true });
		const data = {
			foldersDir: output,
			listenDir: input,
			separators: '_',
			tagsDir: {},
			ignoredChars: [],
			ignoredNames: [],
		};
		expect((await post('/api/settings/upload', data)).status).toBe(201);
		fs.writeFileSync(path.join(input, 'job_CMYK.pdf'), 'original');
		await vi.waitFor(
			() => {
				expect(logFor('job_CMYK.pdf')?.state).toBe('error');
			},
			{ timeout: 6000 },
		);
		expect((await post('/api/tagsDir/set/', { CMYK: 'press' })).status).toBe(201);
		await vi.waitFor(
			() => expect(fs.existsSync(path.join(output, 'press', 'job_CMYK.pdf'))).toBe(true),
			{ timeout: 6000 },
		);
	}, 10000);

	it('serves Vue routes on direct refresh and does not return HTML for unknown APIs', async () => {
		const response = await fetch(base + '/setupSettings');
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('SortTool');
		expect((await fetch(base + '/api/not-found')).status).toBe(404);
	});

	it('validates directory existence before changing the saved configuration', async () => {
		expect(
			(
				await post('/api/settings/setFoldersDir', {
					foldersDir: path.join(root, 'missing'),
					listenDir: path.join(root, 'missing2'),
				})
			).status,
		).toBe(400);
		expect((await fetch(base + '/api/settings/status')).status).toBe(400);
	});

	it('keeps the previous watcher active when saving settings fails', async () => {
		const input = path.join(root, 'input');
		const output = path.join(root, 'output');
		fs.mkdirSync(input);
		fs.mkdirSync(path.join(output, 'press'), { recursive: true });
		const data = {
			foldersDir: output,
			listenDir: input,
			separators: '_',
			tagsDir: { CMYK: 'press' },
			ignoredChars: [],
			ignoredNames: [],
		};
		expect((await post('/api/settings/upload', data)).status).toBe(201);
		const rename = fs.renameSync.bind(fs);
		const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(to).endsWith('settings.json')) throw new Error('settings write denied');
			return rename(from, to);
		});
		expect((await post('/api/separators/set/', { value: '+' })).status).toBe(500);
		const status = (await (await fetch(base + '/api/settings/status')).json()) as {
			running: boolean;
		};
		expect(status.running).toBe(true);
		expect(await (await fetch(base + '/api/separators')).json()).toBe('_');
		failure.mockRestore();
	});

	it('applies imported directories immediately and after reopening the application', async () => {
		const input = path.join(root, 'input');
		const output = path.join(root, 'output');
		fs.mkdirSync(input);
		fs.mkdirSync(path.join(output, 'press'), { recursive: true });
		const data = {
			foldersDir: output,
			listenDir: input,
			separators: '_',
			ignoredChars: [],
			tagsDir: { CMYK: 'press' },
			ignoredNames: [],
		};
		expect((await post('/api/settings/upload', data)).status).toBe(201);
		fs.writeFileSync(path.join(input, 'first_CMYK.pdf'), 'first');
		await vi.waitFor(
			() => expect(fs.existsSync(path.join(output, 'press', 'first_CMYK.pdf'))).toBe(true),
			{ timeout: 6000 },
		);
		await restart();
		await application.initialize();
		fs.writeFileSync(path.join(input, 'second_CMYK.PDF'), 'second');
		await vi.waitFor(
			() => expect(fs.existsSync(path.join(output, 'press', 'second_CMYK.PDF'))).toBe(true),
			{ timeout: 6000 },
		);
		expect(logFor('first_CMYK.pdf')?.state).toBe('pass');
		expect(logFor('second_CMYK.PDF')?.state).toBe('pass');
	}, 15000);
});
