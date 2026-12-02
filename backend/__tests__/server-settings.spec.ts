// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { ServerHarness } from './fixtures/serverHarness';
import { createServerHarness } from './fixtures/serverHarness';

let h: ServerHarness;
let root: string;
let base: string;
let post: ServerHarness['post'];

beforeEach(async () => {
	h = await createServerHarness('sorttool-api-settings');
	root = h.root;
	base = h.base;
	post = h.post;
});

afterEach(async () => {
	await h.dispose();
});

describe('LAN and transport API', () => {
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
});
