// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { QueueHarness } from './fixtures/queueHarness';
import { createQueueHarness, osError } from './fixtures/queueHarness';

let h: QueueHarness;
let root: string;
let utils: QueueHarness['utils'];
let storage: QueueHarness['storage'];
let io: QueueHarness['io'];
let queue: QueueHarness['queue'];
let readJobs: QueueHarness['readJobs'];
let jobWithPhase: QueueHarness['jobWithPhase'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-restart' });
	root = h.root;
	utils = h.utils;
	storage = h.storage;
	io = h.io;
	queue = h.queue;
	readJobs = h.readJobs;
	jobWithPhase = h.jobWithPhase;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('persists delete-only retries across stop and restart without recopying', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);
		const realUnlink = fs.promises.unlink.bind(fs.promises);
		let busy = true;
		vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
			if (busy && String(file) === source) throw osError('EBUSY', 'resource busy or locked');
			return realUnlink(file);
		});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(jobWithPhase('delete')).toBeDefined();
			},
			{ timeout: 3000, interval: 10 },
		);
		const started = Date.now();
		await queue.stop();
		await sending;
		expect(Date.now() - started).toBeLessThan(1000);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(Object.keys(readJobs())).toHaveLength(1);

		fs.unlinkSync(destination);
		busy = false;
		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
		await vi.waitFor(
			() => {
				expect(fs.existsSync(source)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(1);
		expect(fs.existsSync(destination)).toBe(false);
	});

	it('preserves a direct copy retry across stop and restart', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let busy = true;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			if (busy && String(to) === destination)
				throw osError('EBUSY', 'resource busy or locked');
			return realCopy(from, to, flags);
		});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(jobWithPhase('copy')).toBeDefined(), {
			timeout: 3000,
			interval: 10,
		});
		await queue.stop();
		await sending;
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(fs.existsSync(destination)).toBe(false);
		expect(Object.keys(readJobs())).toHaveLength(1);

		busy = false;
		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(fs.existsSync(source)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
	});

	it('retries manifest persistence before deleting a delivered source', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);
		const realUnlink = fs.promises.unlink.bind(fs.promises);
		let unlinkBusy = true;
		vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
			if (unlinkBusy && String(file) === source)
				throw osError('EBUSY', 'resource busy or locked');
			return realUnlink(file);
		});

		const realRename = fs.renameSync.bind(fs);
		let manifestFailed = false;
		let manifestBlocked = true;
		vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(to) === storage.jobsDir) {
				const data = JSON.parse(fs.readFileSync(String(from), 'utf8')) as Record<
					string,
					{ phase?: string }
				>;
				if (Object.values(data).some((job) => job.phase === 'delete')) {
					manifestFailed = true;
					if (manifestBlocked) throw new Error('manifest write denied');
				}
			}
			return realRename(from, to);
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(manifestFailed).toBe(true);
			},
			{ timeout: 3000, interval: 10 },
		);
		fs.unlinkSync(destination);
		unlinkBusy = false;
		// The delete phase was not persisted yet, so no deletion is allowed.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(fs.readFileSync(source, 'utf8')).toBe('original');

		manifestBlocked = false;
		await vi.waitFor(
			() => {
				expect(fs.existsSync(source)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
		await sending;
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(1);
		expect(fs.existsSync(destination)).toBe(false);
	});
});
