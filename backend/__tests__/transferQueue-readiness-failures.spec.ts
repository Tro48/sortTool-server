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

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-bugfix-readiness-fail' });
	root = h.root;
	utils = h.utils;
	storage = h.storage;
	io = h.io;
	readJobs = h.readJobs;
	logValues = h.logValues;
});

afterEach(async () => {
	await h.dispose();
});

describe('bulk transfers without unnecessary staging', () => {
	it('surfaces an unavailable readiness probe without copying the source', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: async () => {
				throw Object.assign(new Error('PowerShell недоступен'), {
					code: 'EREADINESS',
				});
			},
			readinessStabilityMs: 0,
		});
		readyQueue.start();

		await utils.copyFile(source, io);
		expect(fs.existsSync(destination)).toBe(false);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(true);
	});

	it('surfaces an infrastructure readiness timeout instead of retrying indefinitely', async () => {
		const { ReadinessTimeoutError } = await import('../scripts/readiness');
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const probe = vi.fn(async () => {
			throw new ReadinessTimeoutError('Проверка готовности файла не завершилась');
		});
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: probe,
			readinessStabilityMs: 0,
		});
		readyQueue.start();

		await utils.copyFile(source, io);
		expect(probe).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(destination)).toBe(false);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(readJobs()).toEqual({});
		const error = logValues().find((log) => log.state === 'error');
		expect(error?.message).toContain('Проверка готовности');
	});

	it('preserves an unverified claimed file on an infrastructure readiness timeout', async () => {
		const { ReadinessTimeoutError } = await import('../scripts/readiness');
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		const claimed = path.join(root, 'input', '.sorttool-timeout.pending');
		fs.writeFileSync(claimed, 'pending-bytes');
		fs.writeFileSync(
			storage.jobsDir,
			JSON.stringify({
				timeout: {
					id: 'timeout',
					fileName: 'job_CMYK.pdf',
					originalPath: source,
					claimedPath: claimed,
					destination,
					createdAt: new Date().toISOString(),
				},
			}),
		);

		let probes = 0;
		const probe = vi.fn(async () => {
			probes++;
			throw new ReadinessTimeoutError('Проверка не завершилась');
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

		await vi.waitFor(
			() => {
				const error = logValues().find((log) => log.state === 'error');
				expect(error?.message).toContain('Проверка готовности');
			},
			{ timeout: 3000, interval: 10 },
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(probes).toBe(1);
		expect(copy).not.toHaveBeenCalled();
		expect(fs.existsSync(source)).toBe(false);
		expect(fs.readFileSync(claimed, 'utf8')).toBe('pending-bytes');
		expect(fs.existsSync(destination)).toBe(false);
		const jobs = readJobs();
		expect(Object.keys(jobs)).toHaveLength(1);
		expect(jobs.timeout?.claimedPath).toBe(claimed);
	});

	it('cancels readiness polling promptly on stop', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		let cancelled = false;
		let started = false;
		const readyQueue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			readinessProbe: (_file, token) =>
				new Promise<void>((_resolve, reject) => {
					started = true;
					token.onCancel(() => {
						cancelled = true;
						reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' }));
					});
				}),
			readinessStabilityMs: 0,
		});
		readyQueue.start();

		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(started).toBe(true), {
			timeout: 3000,
			interval: 10,
		});
		const at = Date.now();
		await readyQueue.stop();
		await sending;
		expect(Date.now() - at).toBeLessThan(1000);
		expect(cancelled).toBe(true);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(fs.existsSync(path.join(root, 'output', 'press', 'job_CMYK.pdf'))).toBe(false);
		expect(Object.keys(readJobs())).toHaveLength(1);
	});
});
