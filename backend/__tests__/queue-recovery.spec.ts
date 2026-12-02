// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { QueueHarness } from './fixtures/queueHarness';
import { createQueueHarness } from './fixtures/queueHarness';

let h: QueueHarness;
let root: string;
let utils: QueueHarness['utils'];
let storage: QueueHarness['storage'];
let io: QueueHarness['io'];
let readJobs: QueueHarness['readJobs'];
let logValues: QueueHarness['logValues'];
let waitForSourceClaimed: QueueHarness['waitForSourceClaimed'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-queue-recovery' });
	root = h.root;
	utils = h.utils;
	storage = h.storage;
	io = h.io;
	readJobs = h.readJobs;
	logValues = h.logValues;
	waitForSourceClaimed = h.waitForSourceClaimed;
});

afterEach(async () => {
	await h.dispose();
});

describe('waiting transfer queue', () => {
	it('stops waiting promptly, keeps claimed bytes and recovers the job after restart', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(destination, 'occupied');
		fs.writeFileSync(source, 'original');

		const queue = utils.configureTransferQueue(io, { pollInterval: 60000 });
		queue.start();
		const sending = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);
		const record = Object.values(readJobs())[0]!;

		const started = Date.now();
		await queue.stop();
		await sending;
		expect(Date.now() - started).toBeLessThan(1000);
		expect(fs.readFileSync(record.claimedPath, 'utf8')).toBe('original');
		expect(fs.existsSync(source)).toBe(false);
		expect(fs.readFileSync(destination, 'utf8')).toBe('occupied');
		expect(Object.keys(readJobs())).toHaveLength(1);

		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
		fs.unlinkSync(destination);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
	});

	it('keeps a pending record when its claimed path is temporarily unavailable', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(destination, 'occupied');
		fs.writeFileSync(source, 'original');

		const firstQueue = utils.configureTransferQueue(io, { pollInterval: 60000 });
		firstQueue.start();
		const sending = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);
		const record = Object.values(readJobs())[0]!;
		await firstQueue.stop();
		await sending;

		const realLstat = fs.lstatSync.bind(fs);
		const unavailable = vi.spyOn(fs, 'lstatSync').mockImplementation((file) => {
			if (String(file) === record.claimedPath)
				throw Object.assign(new Error('temporarily unavailable'), { code: 'EACCES' });
			return realLstat(file);
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		expect(() => restarted.start()).not.toThrow();
		expect(Object.keys(readJobs())).toHaveLength(1);
		expect(fs.readFileSync(record.claimedPath, 'utf8')).toBe('original');
		expect(errors).toHaveBeenCalled();

		unavailable.mockRestore();
		await restarted.stop();
		restarted.start();
		fs.unlinkSync(destination);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
	});

	it('clearing logs removes history but leaves pending jobs and their claimed bytes intact', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(destination, 'occupied');
		fs.writeFileSync(source, 'original');
		const sending = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);
		const record = Object.values(readJobs())[0]!;

		storage.clearLogs();
		expect(storage.readLogs()).toEqual({});
		expect(Object.keys(readJobs())).toHaveLength(1);
		expect(fs.readFileSync(record.claimedPath, 'utf8')).toBe('original');

		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('original');
		expect(readJobs()).toEqual({});
		expect(logValues().find((log) => log.fileName === 'job_CMYK.pdf')?.state).toBe('pass');
	});

	it('ignores invalid manifest records and drops records without an owned claimed file', async () => {
		fs.writeFileSync(
			storage.jobsDir,
			JSON.stringify({
				bad: { id: 'bad' },
				missing: {
					id: 'missing',
					fileName: 'gone_CMYK.pdf',
					originalPath: path.join(root, 'input', 'gone_CMYK.pdf'),
					claimedPath: path.join(root, 'input', '.sorttool-missing.pending'),
					destination: path.join(root, 'output', 'press', 'gone_CMYK.pdf'),
				},
			}),
		);
		const queue = utils.configureTransferQueue(io, { pollInterval: 5 });
		expect(() => queue.start()).not.toThrow();
		await vi.waitFor(() => expect(readJobs()).toEqual({}), {
			timeout: 2000,
			interval: 10,
		});
	});

	it('keeps a corrupt manifest untouched when its recovery backup cannot be written', async () => {
		fs.writeFileSync(storage.jobsDir, '{broken');
		const copy = fs.copyFileSync.bind(fs);
		vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
			if (String(to).includes('jobs.json.corrupt-'))
				throw new Error('backup denied');
			return copy(from, to, flags);
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const queue = utils.configureTransferQueue(io, { pollInterval: 5 });
		expect(() => queue.start()).not.toThrow();
		expect(fs.readFileSync(storage.jobsDir, 'utf8')).toBe('{broken');

		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		await utils.copyFile(source, io);
		expect(fs.readFileSync(storage.jobsDir, 'utf8')).toBe('{broken');
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(logValues().some((log) => log.state === 'error')).toBe(true);
		expect(errors).toHaveBeenCalled();
	});
});
