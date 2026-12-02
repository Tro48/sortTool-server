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
let queue: QueueHarness['queue'];
let readJobs: QueueHarness['readJobs'];
let jobWithPhase: QueueHarness['jobWithPhase'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-delete' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	queue = h.queue;
	readJobs = h.readJobs;
	jobWithPhase = h.jobWithPhase;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('retries a busy source deletion after delivery without copying the file twice', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);
		const realUnlink = fs.promises.unlink.bind(fs.promises);
		let sourceDeletes = 0;
		vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
			if (String(file) === source) {
				sourceDeletes++;
				if (sourceDeletes === 1) throw osError('EBUSY', 'resource busy or locked');
			}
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
		// The print hot folder consumes the delivered file before the source
		// deletion retry succeeds. The queue must only retry the unlink.
		fs.unlinkSync(destination);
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
		expect(readJobs()).toEqual({});
	});

	it('ignores a duplicate watcher event while only a delete retry remains', async () => {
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
		// A delayed add/change event for the same physical file must not turn
		// the delivered job into a new print job.
		const duplicate = utils.copyFile(source, io);
		await expect(duplicate).resolves.toBeUndefined();
		expect(Object.keys(readJobs())).toHaveLength(1);
		expect(jobWithPhase('delete')).toBeDefined();

		fs.unlinkSync(destination);
		busy = false;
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

	it('does not re-adding a delivered source from the initial scan after restart', async () => {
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
		await vi.waitFor(() => expect(jobWithPhase('delete')).toBeDefined(), {
			timeout: 3000,
			interval: 10,
		});
		await queue.stop();
		await sending;
		fs.unlinkSync(destination);

		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
		// Watchers report existing files as initial `add` events after restart.
		const initialAdd = utils.copyFile(source, io);
		await expect(initialAdd).resolves.toBeUndefined();
		expect(Object.keys(readJobs())).toHaveLength(1);

		busy = false;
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

	it('sends an in-place modified source as a new job while delete is blocked', async () => {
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
			if (busy && String(file) === source)
				throw osError('EBUSY', 'resource busy or locked');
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
		const copiesBefore = copy.mock.calls.filter(([, to]) => String(to) === destination).length;
		// The producer rewrites the same inode while the delete is blocked.
		fs.writeFileSync(source, 'replacement');
		fs.utimesSync(source, new Date(), new Date(Date.now() + 5000));
		// The retry must compare the persisted fingerprint before unlinking and
		// drop only the old delete-only record, leaving the new contents.
		await vi.waitFor(
			() => {
				expect(readJobs()).toEqual({});
				expect(fs.readFileSync(source, 'utf8')).toBe('replacement');
			},
			{ timeout: 3000, interval: 10 },
		);
		await sending;

		// The old delivered output is consumed and the modified source is
		// published as a new job, exactly once with the original name.
		fs.unlinkSync(destination);
		busy = false;
		const newer = utils.copyFile(source, io);
		await newer;
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('replacement');
				expect(fs.existsSync(source)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(
			copiesBefore + 1,
		);
	});
});
