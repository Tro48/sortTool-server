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
let logValues: QueueHarness['logValues'];
let waitForSourceClaimed: QueueHarness['waitForSourceClaimed'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-queue-fifo' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	readJobs = h.readJobs;
	logValues = h.logValues;
	waitForSourceClaimed = h.waitForSourceClaimed;
});

afterEach(async () => {
	await h.dispose();
});

describe('waiting transfer queue', () => {
	it('waits for an occupied destination and then sends the original bytes under the original name', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'new');
		fs.writeFileSync(destination, 'existing');

		const sending = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);
		expect(fs.readFileSync(destination, 'utf8')).toBe('existing');
		const [record] = Object.values(readJobs());
		expect(fs.readFileSync(record!.claimedPath, 'utf8')).toBe('new');
		expect(path.basename(record!.claimedPath)).toMatch(/^\.sorttool-[a-f0-9]+\.pending$/);

		fs.unlinkSync(destination);
		await vi.waitFor(
			() => {
				expect(fs.existsSync(destination)).toBe(true);
				expect(fs.readFileSync(destination, 'utf8')).toBe('new');
			},
			{ timeout: 3000, interval: 10 },
		);
		await sending;
		expect(fs.existsSync(source)).toBe(false);
		expect(readJobs()).toEqual({});
		expect(logValues().find((log) => log.fileName === 'job_CMYK.pdf')?.state).toBe('pass');
	});

	it('queues three same-name jobs FIFO and keeps separate log rows', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(destination, 'occupied');

		fs.writeFileSync(source, 'one');
		const first = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);

		fs.writeFileSync(source, 'two');
		const second = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 2);

		fs.writeFileSync(source, 'three');
		const third = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 3);

		expect(new Set(Object.values(readJobs()).map((job) => job.id)).size).toBe(3);
		expect(Object.values(readJobs()).every((job) => fs.existsSync(job.claimedPath))).toBe(true);

		fs.unlinkSync(destination);
		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('one'), {
			timeout: 3000,
			interval: 10,
		});
		await first;
		fs.unlinkSync(destination);

		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('two'), {
			timeout: 3000,
			interval: 10,
		});
		await second;
		fs.unlinkSync(destination);

		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('three'), {
			timeout: 3000,
			interval: 10,
		});
		await third;

		const rows = logValues().filter((log) => log.fileName === 'job_CMYK.pdf');
		expect(rows).toHaveLength(3);
		expect(rows.every((log) => log.state === 'pass')).toBe(true);
		expect(new Set(rows.map((log) => log.id)).size).toBe(3);
		expect(readJobs()).toEqual({});
	});

	it('lets a different destination complete while another name is waiting', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		fs.writeFileSync(blockedDestination, 'occupied');
		fs.writeFileSync(blockedSource, 'blocked');
		const blocked = utils.copyFile(blockedSource, io);
		await waitForSourceClaimed(blockedSource, 1);

		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(freeSource, 'free');
		const free = utils.copyFile(freeSource, io);
		await free;

		expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');
		expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('occupied');
		expect(Object.keys(readJobs())).toHaveLength(1);

		fs.unlinkSync(blockedDestination);
		await blocked;
		expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
	});

	it('accepts a new physical file at the original path while the previous job is waiting', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(destination, 'occupied');

		fs.writeFileSync(source, 'original');
		const first = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);

		fs.writeFileSync(source, 'replacement');
		const second = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 2);

		fs.unlinkSync(destination);
		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('original'), {
			timeout: 3000,
			interval: 10,
		});
		await first;
		fs.unlinkSync(destination);

		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('replacement'), {
			timeout: 3000,
			interval: 10,
		});
		await second;
	});

	it('does not lose a replacement file that arrives while the first intake is still pending', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'old');
		const realLstat = fs.promises.lstat.bind(fs.promises);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let paused = false;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
			if (!paused && String(file) === source) {
				paused = true;
				await gate;
			}
			return realLstat(file);
		});
		const first = utils.copyFile(source, io);
		await vi.waitFor(() => expect(paused).toBe(true));
		fs.writeFileSync(source + '.tmp', 'replacement');
		fs.renameSync(source + '.tmp', source);
		const second = utils.copyFile(source, io);
		release();
		await Promise.all([first, second]);
		await vi.waitFor(() => expect(fs.readFileSync(destination, 'utf8')).toBe('replacement'), {
			timeout: 3000,
			interval: 10,
		});
		expect(logValues().filter((log) => log.fileName === 'job_CMYK.pdf')).toHaveLength(1);
		expect(readJobs()).toEqual({});
	});

	it('coalesces duplicate add/change events for the same physical file', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		await Promise.all([utils.copyFile(source, io), utils.copyFile(source, io)]);
		expect(fs.readFileSync(destination, 'utf8')).toBe('original');
		expect(logValues().filter((log) => log.fileName === 'job_CMYK.pdf')).toHaveLength(1);
	});
});
