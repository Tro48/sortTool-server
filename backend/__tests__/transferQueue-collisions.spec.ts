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
let jobWithPhase: QueueHarness['jobWithPhase'];
let pendingNames: QueueHarness['pendingNames'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-collisions' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	readJobs = h.readJobs;
	jobWithPhase = h.jobWithPhase;
	pendingNames = h.pendingNames;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('retries a transient EBUSY rename only on the exact-name collision path', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'new');
		fs.writeFileSync(destination, 'occupied');

		const realRename = fs.promises.rename.bind(fs.promises);
		let failed = false;
		const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
			if (!failed && String(from) === source) {
				failed = true;
				throw osError('EBUSY', 'resource busy or locked');
			}
			return realRename(from, to);
		});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				const job = jobWithPhase('waiting');
				expect(job?.claimedPath).toBeDefined();
				expect(fs.existsSync(job!.claimedPath!)).toBe(true);
			},
			{ timeout: 3000, interval: 10 },
		);
		expect(rename).toHaveBeenCalled();
		expect(fs.existsSync(source)).toBe(false);

		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('new');
		expect(readJobs()).toEqual({});
	});

	it('gates collision rename behind readiness until the producer unlocks', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'body');
		fs.writeFileSync(destination, 'occupied');

		let locked = true;
		const probe = vi.fn(async () => {
			if (locked) throw osError('EPERM', 'sharing violation');
		});
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: probe,
			readinessStabilityMs: 0,
		});
		readyQueue.start();

		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(probe).toHaveBeenCalled(), {
			timeout: 3000,
			interval: 10,
		});
		expect(fs.existsSync(source)).toBe(true);
		expect(pendingNames(path.join(root, 'input'))).toEqual([]);
		expect(jobWithPhase('stage')).toBeDefined();

		locked = false;
		await vi.waitFor(() => expect(jobWithPhase('waiting')).toBeDefined(), {
			timeout: 3000,
			interval: 10,
		});
		expect(pendingNames(path.join(root, 'input'))).toHaveLength(1);
		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('body');
	});

	it('switches an EEXIST race to collision waiting without duplicating the copy', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'mine');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let first = true;
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			if (first && String(to) === destination) {
				first = false;
				fs.writeFileSync(destination, 'external');
				throw osError('EEXIST', 'file exists');
			}
			return realCopy(from, to, flags);
		});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('external');
				expect(jobWithPhase('waiting')).toBeDefined();
			},
			{ timeout: 3000, interval: 10 },
		);
		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('mine');
		expect(copy.mock.calls.filter(([, to]) => String(to) === destination)).toHaveLength(2);
		expect(readJobs()).toEqual({});
	});
});
