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
let readJobs: QueueHarness['readJobs'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-readiness' });
	root = h.root;
	utils = h.utils;
	storage = h.storage;
	io = h.io;
	readJobs = h.readJobs;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('waits for exclusive readiness through a quiet pause and only copies the completed file once', async () => {
		const source = path.join(root, 'input', 'large_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'large_CMYK.pdf');
		fs.writeFileSync(source, 'part-one');

		let locked = true;
		let probes = 0;
		const probe = vi.fn(async () => {
			probes++;
			if (locked) throw osError('EBUSY', 'sharing violation');
		});
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: probe,
			readinessStabilityMs: 0,
		});
		readyQueue.start();
		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);

		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(probes).toBeGreaterThan(0), {
			timeout: 3000,
			interval: 10,
		});
		// The producer pauses without closing the file, then resumes growth.
		await new Promise((resolve) => setTimeout(resolve, 30));
		fs.appendFileSync(source, '-part-two');
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(fs.existsSync(destination)).toBe(false);
		expect(fs.readFileSync(source, 'utf8')).toBe('part-one-part-two');
		expect(copy).not.toHaveBeenCalled();

		locked = false;
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('part-one-part-two');
		expect(fs.existsSync(source)).toBe(false);
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(1);
		expect(readJobs()).toEqual({});
	});

	it('does not let a locked large file block a different ready file', async () => {
		const lockedSource = path.join(root, 'input', 'large_CMYK.pdf');
		const lockedDestination = path.join(root, 'output', 'press', 'large_CMYK.pdf');
		const readySource = path.join(root, 'input', 'ready_RGB.pdf');
		const readyDestination = path.join(root, 'output', 'rgb', 'ready_RGB.pdf');
		fs.writeFileSync(lockedSource, 'large');
		fs.writeFileSync(readySource, 'ready');

		let locked = true;
		const probe = vi.fn(async (file: string) => {
			if (String(file) === lockedSource && locked)
				throw osError('EBUSY', 'sharing violation');
		});
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: probe,
			readinessStabilityMs: 0,
		});
		readyQueue.start();

		const blocked = utils.copyFile(lockedSource, io);
		const ready = utils.copyFile(readySource, io);
		await ready;
		expect(fs.readFileSync(readyDestination, 'utf8')).toBe('ready');
		expect(fs.existsSync(lockedDestination)).toBe(false);
		expect(fs.existsSync(lockedSource)).toBe(true);

		locked = false;
		await blocked;
		expect(fs.readFileSync(lockedDestination, 'utf8')).toBe('large');
	});

	it('probes a recovered legacy claimed file until the producer unlocks it', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		const claimed = path.join(root, 'input', '.sorttool-legacy.pending');
		fs.writeFileSync(claimed, 'part-one');
		fs.writeFileSync(
			storage.jobsDir,
			JSON.stringify({
				legacy: {
					id: 'legacy',
					fileName: 'job_CMYK.pdf',
					originalPath: source,
					claimedPath: claimed,
					destination,
					createdAt: new Date().toISOString(),
				},
			}),
		);

		let locked = true;
		let probes = 0;
		const probe = vi.fn(async () => {
			probes++;
			if (locked) throw osError('EBUSY', 'sharing violation');
		});
		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: probe,
			readinessStabilityMs: 0,
		});
		readyQueue.start();
		await vi.waitFor(() => expect(probes).toBeGreaterThan(0), {
			timeout: 3000,
			interval: 10,
		});
		fs.appendFileSync(claimed, '-part-two');
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(fs.existsSync(destination)).toBe(false);
		expect(copy).not.toHaveBeenCalled();

		locked = false;
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('part-one-part-two');
				expect(fs.existsSync(claimed)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(1);
	});
});
