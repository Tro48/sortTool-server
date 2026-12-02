// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { ServerHarness } from './fixtures/serverHarness';
import { createServerHarness } from './fixtures/serverHarness';

let h: ServerHarness;
let root: string;
let base: string;
let application: ServerHarness['application'];
let readLogs: ServerHarness['readLogs'];

beforeEach(async () => {
	h = await createServerHarness('sorttool-api-logs');
	root = h.root;
	base = h.base;
	application = h.application;
	readLogs = h.readLogs;
});

afterEach(async () => {
	await h.dispose();
});

describe('LAN and transport API', () => {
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
});
