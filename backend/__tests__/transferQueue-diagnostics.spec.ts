// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'socket.io';

let root: string;
let utils: typeof import('../scripts/utils');
let storage: typeof import('../scripts/storage');
const emit = vi.fn();
const io = { emit } as unknown as Server;

function settings() {
	const data = {
		foldersDir: path.join(root, 'output'),
		listenDir: path.join(root, 'input'),
		separators: '_',
		ignoredChars: [],
		ignoredNames: [],
		tagsDir: { CMYK: 'press', RGB: 'rgb' },
	};
	fs.writeFileSync(utils.settingsDir, JSON.stringify(data));
}

function readJobs(): Record<string, unknown> {
	if (!fs.existsSync(storage.jobsDir)) return {};
	return JSON.parse(fs.readFileSync(storage.jobsDir, 'utf8'));
}

type LogEvent = { id?: string; fileName: string; state: string; message: string };

function logEvents(): LogEvent[] {
	return emit.mock.calls
		.filter(([event]) => event === 'log')
		.map(([, log]) => log as LogEvent);
}

function lastLog(fileName: string): LogEvent | undefined {
	const rows = logEvents().filter((log) => log.fileName === fileName);
	return rows[rows.length - 1];
}

function osError(code: string, message = code) {
	return Object.assign(new Error(message), { code });
}

async function waitForLog(match: (log: LogEvent) => boolean) {
	await vi.waitFor(() => expect(logEvents().some(match)).toBe(true), {
		timeout: 3000,
		interval: 10,
	});
}

beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-diag-'));
	fs.mkdirSync(path.join(root, 'backend'));
	fs.mkdirSync(path.join(root, 'input'));
	fs.mkdirSync(path.join(root, 'output', 'press'), { recursive: true });
	fs.mkdirSync(path.join(root, 'output', 'rgb'), { recursive: true });
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	utils = await import('../scripts/utils');
	storage = await import('../scripts/storage');
	utils.getDb();
	emit.mockClear();
	settings();
	utils.configureTransferQueue(io, { pollInterval: 5 }).start();
});

afterEach(async () => {
	await utils.resetTransferQueue();
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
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

	it('bounds pending log updates for a permanent copy EBUSY retry loop', async () => {
		await utils.resetTransferQueue();
		utils.configureTransferQueue(io, {
			pollInterval: 5,
			statusHeartbeatMs: 1000,
			copyHeartbeatIntervalMs: 5,
			readinessProbe: async () => {},
			readinessStabilityMs: 0,
		}).start();

		const source = path.join(root, 'input', 'busy_CMYK.pdf');
		fs.writeFileSync(source, 'busy');
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async () => {
			throw osError('EBUSY', 'resource busy');
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.message.includes('операция copyFile, код EBUSY'));
		await new Promise((resolve) => setTimeout(resolve, 200));

		const pending = logEvents().filter((log) => log.state === 'pending');
		// Initial row, readiness start/ready, first probe, first copy start,
		// first retry and one elapsed heartbeat. Alternating keys must not add
		// a row on every 5 ms poll.
		expect(pending.length).toBeLessThanOrEqual(9);
		expect(pending.some((log) => log.message.includes('resource busy'))).toBe(true);
		expect(fs.existsSync(source)).toBe(true);
		expect(fs.existsSync(path.join(root, 'output', 'press', 'busy_CMYK.pdf'))).toBe(false);

		await utils.resetTransferQueue();
		await sending;
	});

	it('bounds pending log updates for a permanent readiness EBUSY loop', async () => {
		await utils.resetTransferQueue();
		utils.configureTransferQueue(io, {
			pollInterval: 5,
			statusHeartbeatMs: 1000,
			readinessProbe: async () => {
				throw osError('EBUSY', 'sharing violation WIN32=32');
			},
			readinessStabilityMs: 0,
		}).start();

		const source = path.join(root, 'input', 'locked_CMYK.pdf');
		fs.writeFileSync(source, 'locked');

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.message.includes('операция readiness, код EBUSY'));
		await new Promise((resolve) => setTimeout(resolve, 200));

		const pending = logEvents().filter((log) => log.state === 'pending');
		expect(pending.length).toBeLessThanOrEqual(6);
		expect(pending.some((log) => log.message.includes('WIN32=32'))).toBe(true);
		expect(fs.existsSync(source)).toBe(true);

		await utils.resetTransferQueue();
		await sending;
	});

	it('bounds pending log updates for a permanent stage rename EBUSY loop', async () => {
		await utils.resetTransferQueue();
		utils.configureTransferQueue(io, {
			pollInterval: 5,
			statusHeartbeatMs: 1000,
			readinessProbe: async () => {},
			readinessStabilityMs: 0,
		}).start();

		const source = path.join(root, 'input', 'rename_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'rename_CMYK.pdf');
		fs.writeFileSync(source, 'rename');
		fs.writeFileSync(destination, 'occupied');
		vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
			throw osError('EBUSY', 'resource busy');
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.message.includes('операция rename, код EBUSY'));
		await new Promise((resolve) => setTimeout(resolve, 200));

		const pending = logEvents().filter((log) => log.state === 'pending');
		expect(pending.length).toBeLessThanOrEqual(9);
		expect(fs.existsSync(source)).toBe(true);
		expect(fs.readFileSync(destination, 'utf8')).toBe('occupied');

		await utils.resetTransferQueue();
		await sending;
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

	it('writes a terminal error when the source disappears before readiness', async () => {
		const source = path.join(root, 'input', 'gone_CMYK.pdf');
		fs.writeFileSync(source, 'gone');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let releaseReadiness!: () => void;
		const readinessGate = new Promise<void>((resolve) => {
			releaseReadiness = resolve;
		});
		let sourceCalls = 0;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file, options) => {
			if (String(file) === source && ++sourceCalls > 1) await readinessGate;
			return realLstat(file, options);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.state === 'pending');
		fs.unlinkSync(source);
		releaseReadiness();
		await sending;

		const row = lastLog('gone_CMYK.pdf');
		expect(row?.state).toBe('error');
		expect(row?.message).toContain('больше не найден');
		expect(readJobs()).toEqual({});
	});

	it('writes a terminal error when the source is replaced and preserves new bytes', async () => {
		const source = path.join(root, 'input', 'swap_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let releaseReadiness!: () => void;
		const readinessGate = new Promise<void>((resolve) => {
			releaseReadiness = resolve;
		});
		let sourceCalls = 0;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file, options) => {
			if (String(file) === source && ++sourceCalls > 1) await readinessGate;
			return realLstat(file, options);
		});

		const sending = utils.copyFile(source, io);
		await waitForLog((log) => log.state === 'pending');
		fs.writeFileSync(`${source}.tmp`, 'replacement');
		fs.renameSync(`${source}.tmp`, source);
		releaseReadiness();
		await sending;

		const row = lastLog('swap_CMYK.pdf');
		expect(row?.state).toBe('error');
		expect(row?.message).toContain('заменён');
		expect(fs.readFileSync(source, 'utf8')).toBe('replacement');
		expect(fs.existsSync(path.join(root, 'output', 'press', 'swap_CMYK.pdf'))).toBe(false);
		expect(readJobs()).toEqual({});
	});
});
