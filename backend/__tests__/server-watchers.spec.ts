// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { ServerHarness, StartOptions } from './fixtures/serverHarness';
import { createServerHarness } from './fixtures/serverHarness';

let h: ServerHarness;
let root: string;
let application: ServerHarness['application'];
let post: ServerHarness['post'];
let logFor: ServerHarness['logFor'];

beforeEach(async () => {
	h = await createServerHarness('sorttool-api-watchers');
	root = h.root;
	application = h.application;
	post = h.post;
	logFor = h.logFor;
});

afterEach(async () => {
	await h.dispose();
});

async function restart(options: StartOptions = {}) {
	await h.restart(options);
	application = h.application;
}

describe('LAN and transport API', () => {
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
