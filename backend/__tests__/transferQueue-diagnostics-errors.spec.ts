// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { QueueHarness } from './fixtures/queueHarness';
import { createQueueHarness } from './fixtures/queueHarness';

let h: QueueHarness;
let root: string;
let utils: QueueHarness['utils'];
let io: QueueHarness['io'];
let readJobs: QueueHarness['readJobs'];
let lastLog: QueueHarness['lastLog'];
let waitForLog: QueueHarness['waitForLog'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-diag-errors' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	readJobs = h.readJobs;
	lastLog = h.lastLog;
	waitForLog = h.waitForLog;
});

afterEach(async () => {
	await h.dispose();
});

describe('copy-phase diagnostics', () => {
	it('writes a terminal error when the source disappears before readiness', async () => {
		const source = path.join(root, 'input', 'gone_CMYK.pdf');
		fs.writeFileSync(source, 'gone');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let releaseReadiness!: () => void;
		const readinessGate = new Promise<void>((resolve) => {
			releaseReadiness = resolve;
		});
		let sourceCalls = 0;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file, options) => {
			if (String(file) === source && ++sourceCalls > 1) await readinessGate;
			return realLstat(file, options);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.state === 'pending');
		fs.unlinkSync(source);
		releaseReadiness();
		await sending;

		const row = lastLog('gone_CMYK.pdf');
		expect(row?.state).toBe('error');
		expect(row?.message).toContain('больше не найден');
		expect(readJobs()).toEqual({});
	});

	it('writes a terminal error when the source is replaced and preserves new bytes', async () => {
		const source = path.join(root, 'input', 'swap_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let releaseReadiness!: () => void;
		const readinessGate = new Promise<void>((resolve) => {
			releaseReadiness = resolve;
		});
		let sourceCalls = 0;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file, options) => {
			if (String(file) === source && ++sourceCalls > 1) await readinessGate;
			return realLstat(file, options);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.state === 'pending');
		fs.writeFileSync(`${source}.tmp`, 'replacement');
		fs.renameSync(`${source}.tmp`, source);
		releaseReadiness();
		await sending;

		const row = lastLog('swap_CMYK.pdf');
		expect(row?.state).toBe('error');
		expect(row?.message).toContain('заменён');
		expect(fs.readFileSync(source, 'utf8')).toBe('replacement');
		expect(fs.existsSync(path.join(root, 'output', 'press', 'swap_CMYK.pdf'))).toBe(false);
		expect(readJobs()).toEqual({});
	});
});
