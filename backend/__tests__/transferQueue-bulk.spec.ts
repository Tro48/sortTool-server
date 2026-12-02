// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { QueueHarness } from './fixtures/queueHarness';
import { createQueueHarness, osError } from './fixtures/queueHarness';

let h: QueueHarness;
let root: string;
let utils: QueueHarness['utils'];
let io: QueueHarness['io'];
let readJobs: QueueHarness['readJobs'];
let logValues: QueueHarness['logValues'];
let jobWithPhase: QueueHarness['jobWithPhase'];
let pendingNames: QueueHarness['pendingNames'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-bulk' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	readJobs = h.readJobs;
	logValues = h.logValues;
	jobWithPhase = h.jobWithPhase;
	pendingNames = h.pendingNames;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('copies three distinct simultaneous files directly and never renames ordinary sources', async () => {
		const rename = vi.spyOn(fs.promises, 'rename');
		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let delayed = false;
		let copies = 0;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			copies++;
			if (copies === 1) {
				delayed = true;
				await gate;
			}
			return realCopy(from, to, flags);
		});

		const sources = [
			path.join(root, 'input', 'alpha_CMYK.pdf'),
			path.join(root, 'input', 'beta_RGB.pdf'),
			path.join(root, 'input', 'gamma_CMYK.pdf'),
		];
		const destinations = [
			path.join(root, 'output', 'press', 'alpha_CMYK.pdf'),
			path.join(root, 'output', 'rgb', 'beta_RGB.pdf'),
			path.join(root, 'output', 'press', 'gamma_CMYK.pdf'),
		];
		sources.forEach((source, index) => fs.writeFileSync(source, `job-${index}`));

		const sending = sources.map((source) => utils.copyFile(source, io));
		await vi.waitFor(() => expect(delayed).toBe(true));
		try {
			expect(pendingNames(path.join(root, 'input'))).toEqual([]);
			expect(fs.existsSync(sources[0]!)).toBe(true);
		} finally {
			release();
			await Promise.all(sending);
		}

		destinations.forEach((destination, index) =>
			expect(fs.readFileSync(destination, 'utf8')).toBe(`job-${index}`),
		);
		expect(sources.every((source) => !fs.existsSync(source))).toBe(true);
		expect(rename).not.toHaveBeenCalled();
		expect(readJobs()).toEqual({});
	});

	it('retries a transient EBUSY copy without blocking a different filename', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let failed = false;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			if (!failed && String(to) === blockedDestination) {
				failed = true;
				await gate;
				throw osError('EBUSY', 'resource busy or locked');
			}
			return realCopy(from, to, flags);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		try {
			expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');
			expect(fs.existsSync(blockedDestination)).toBe(false);
			expect(fs.existsSync(blockedSource)).toBe(true);
			expect(jobWithPhase('copy')).toBeDefined();
		} finally {
			release();
		}

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
	});

	it('retries a transient EBUSY during initial lstat without waiting for another watcher event', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let failed = false;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
			if (!failed && String(file) === blockedSource) {
				failed = true;
				throw osError('EBUSY', 'resource busy or locked');
			}
			return realLstat(file);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		expect(failed).toBe(true);
		expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
	});

	it('keeps retrying a genuine filesystem ETIMEDOUT', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let failed = false;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
			if (!failed && String(file) === blockedSource) {
				failed = true;
				throw osError('ETIMEDOUT', 'filesystem operation timed out');
			}
			return realLstat(file);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		expect(failed).toBe(true);
		expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
	});
});
