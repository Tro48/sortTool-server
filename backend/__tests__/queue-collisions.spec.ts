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
	h = await createQueueHarness({ prefix: 'sorttool-queue-collisions' });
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
	it('retries EEXIST races instead of treating them as fatal errors', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'mine');
		const race = vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async () => {
			fs.writeFileSync(destination, 'other');
			throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
		});
		const sending = utils.copyFile(source, io);
		await waitForSourceClaimed(source, 1);
		await vi.waitFor(() => expect(race).toHaveBeenCalledTimes(1));
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
		expect(fs.readFileSync(destination, 'utf8')).toBe('other');
		expect(Object.keys(readJobs())).toHaveLength(1);

		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('mine');
		expect(readJobs()).toEqual({});
	});

	it('keeps an unrelated destination when an exclusive copy fails and later delivers without overwrite', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'mine');
		vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (_from, to) => {
			// Another process publishes its own output between the availability
			// check and our exclusive copy. Our copy must not remove it.
			fs.writeFileSync(to, 'external');
			throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		});
		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('external');
				expect(Object.keys(readJobs())).toHaveLength(1);
			},
			{ timeout: 3000, interval: 10 },
		);
		fs.unlinkSync(destination);
		await sending;
		expect(fs.readFileSync(destination, 'utf8')).toBe('mine');
		expect(readJobs()).toEqual({});
	});

	it('cleans a changed-source destination only once so a replacement output survives', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const realStat = fs.promises.stat.bind(fs.promises);
		vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (file) => {
			const stat = await realStat(file);
			fs.utimesSync(String(file), stat.atime, new Date(stat.mtimeMs + 1000));
			return realStat(file);
		});
		const realUnlink = fs.promises.unlink.bind(fs.promises);
		let destinationUnlinks = 0;
		vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
			if (String(file) !== destination) return realUnlink(file);
			destinationUnlinks++;
			await realUnlink(file);
			if (destinationUnlinks === 1) fs.writeFileSync(destination, 'external');
		});
		await utils.copyFile(source, io);
		expect(destinationUnlinks).toBe(1);
		expect(fs.readFileSync(destination, 'utf8')).toBe('external');
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(readJobs()).toEqual({});
	});
});
