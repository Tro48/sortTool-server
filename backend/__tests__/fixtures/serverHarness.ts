// @vitest-environment node
import { vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import http from 'http';

type Application = ReturnType<(typeof import('../../server/app'))['createApplication']>;

export type StartOptions = { allowedOrigins?: string[]; allowedHosts?: string[] };

export type RawResponse = {
	status: number;
	headers: http.IncomingHttpHeaders;
	text: string;
	json: <T>() => T;
};

/**
 * Owns the temp cwd, module instance and real HTTP listener for one test.
 * Callers must await dispose() in afterEach.
 */
export async function createServerHarness(prefix = 'sorttool-api') {
	vi.resetModules();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	fs.mkdirSync(path.join(root, 'dist'));
	fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<html>SortTool</html>');
	fs.mkdirSync(path.join(root, 'backend'), { recursive: true });

	let application: Application | undefined;
	let base = '';

	async function start(options: StartOptions = {}) {
		const { createApplication } = await import('../../server/app');
		application = createApplication({
			distPath: path.join(root, 'dist'),
			...options,
		});
		const server = application.server;
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', resolve);
		});
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	async function restart(options: StartOptions = {}) {
		await application?.close();
		await start(options);
	}

	await start();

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
		return fetch(`${base}/socket.io/?EIO=4&transport=polling`, {
			headers: { Origin: origin },
		});
	}

	async function dispose() {
		await application?.close();
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	}

	return {
		root,
		get base() {
			return base;
		},
		get application() {
			return application as Application;
		},
		start,
		restart,
		request,
		post,
		readLogs,
		logFor,
		socketHandshake,
		dispose,
	};
}

export type ServerHarness = Awaited<ReturnType<typeof createServerHarness>>;
