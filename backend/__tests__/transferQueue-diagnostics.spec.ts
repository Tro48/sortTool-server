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
let logEvents: QueueHarness['logEvents'];
let waitForLog: QueueHarness['waitForLog'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-diag' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	readJobs = h.readJobs;
	logEvents = h.logEvents;
	waitForLog = h.waitForLog;
});

afterEach(async () => {
	await h.dispose();
});

describe('copy-phase diagnostics', () => {
	it('reports readiness, copy start, copy resolution, post-copy stat and persist transitions', async () => {
		const { DIAGNOSTICS_REVISION } = await import('../scripts/transferQueue');
		await utils.resetTransferQueue();
		utils.configureTransferQueue(io, {
			pollInterval: 5,
			statusHeartbeatMs: 5,
			copyHeartbeatIntervalMs: 5,
		}).start();

		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'payload');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let releaseCopy!: () => void;
		const copyGate = new Promise<void>((resolve) => {
			releaseCopy = resolve;
		});
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			await copyGate;
			return realCopy(from, to, flags);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.message.includes('Копирование в папку'));
		expect(copy).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(destination)).toBe(false);

		// A pending native copy must produce elapsed-only heartbeats and must
		// never trigger a second copy or a retry.
		await waitForLog((log) => log.message.includes('Копирование выполняется:'));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(copy).toHaveBeenCalledTimes(1);

		releaseCopy();
		await sending;

		const messages = logEvents().map((log) => log.message);
		expect(messages.some((message) => message.includes('Готовность подтверждена'))).toBe(true);
		expect(messages.some((message) => message.includes('Копирование завершено'))).toBe(true);
		expect(messages.some((message) => message.includes('исходного файла после копирования'))).toBe(
			true,
		);
		expect(messages.some((message) => message.includes('Исходный файл проверен после копирования'))).toBe(
			true,
		);
		expect(messages.some((message) => message.includes('Фиксирую завершение передачи'))).toBe(true);
		expect(
			logEvents()
				.filter((log) => log.state === 'pending')
				.every(
					(log) =>
						log.message.includes(DIAGNOSTICS_REVISION) &&
						log.message.includes(process.version),
				),
		).toBe(true);
		expect(fs.readFileSync(destination, 'utf8')).toBe('payload');
		expect(fs.existsSync(source)).toBe(false);
		expect(readJobs()).toEqual({});
	});

	it('clears native-copy heartbeats on stop without retrying the running copy', async () => {
		await utils.resetTransferQueue();
		const queue = utils.configureTransferQueue(io, {
			pollInterval: 5,
			statusHeartbeatMs: 5,
			copyHeartbeatIntervalMs: 5,
			readinessProbe: async () => {},
			readinessStabilityMs: 0,
		});
		queue.start();

		const source = path.join(root, 'input', 'slow_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'slow_CMYK.pdf');
		fs.writeFileSync(source, 'slow');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let releaseCopy!: () => void;
		const copyGate = new Promise<void>((resolve) => {
			releaseCopy = resolve;
		});
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			await copyGate;
			return realCopy(from, to, flags);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.message.includes('Копирование выполняется:'));
		expect(copy).toHaveBeenCalledTimes(1);
		const progressBeforeStop = logEvents().filter((log) =>
			log.message.includes('Копирование выполняется:'),
		).length;

		const stopping = queue.stop();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(copy).toHaveBeenCalledTimes(1);
		expect(
			logEvents().filter((log) => log.message.includes('Копирование выполняется:')).length,
		).toBe(progressBeforeStop);

		releaseCopy();
		await stopping;
		await sending;
		expect(copy).toHaveBeenCalledTimes(1);
		expect(fs.readFileSync(destination, 'utf8')).toBe('slow');
	});
});
