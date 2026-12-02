// @vitest-environment node
import { expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'socket.io';
import type { QueueConfiguration } from '../../scripts/utils';

export type JobRecord = {
	id: string;
	fileName: string;
	originalPath: string;
	claimedPath: string;
	destination: string;
	phase?: string;
};

export type LogRecord = {
	id?: string;
	fileName: string;
	state: string;
	message: string;
};

export type QueueHarnessOptions = {
	prefix?: string;
	pollInterval?: number;
	queueOptions?: Omit<QueueConfiguration, 'pollInterval'>;
	startQueue?: boolean;
};

export function osError(code: string, message = code) {
	return Object.assign(new Error(message), { code });
}

/**
 * Owns the temp cwd, module instance, socket mock and default queue for one
 * test. Callers must await dispose() in afterEach.
 */
export async function createQueueHarness(options: QueueHarnessOptions = {}) {
	const {
		prefix = 'sorttool-queue',
		pollInterval = 5,
		queueOptions = {},
		startQueue = true,
	} = options;

	vi.resetModules();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
	fs.mkdirSync(path.join(root, 'backend'));
	fs.mkdirSync(path.join(root, 'input'));
	fs.mkdirSync(path.join(root, 'output', 'press'), { recursive: true });
	fs.mkdirSync(path.join(root, 'output', 'rgb'), { recursive: true });
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	const utils = await import('../../scripts/utils');
	const storage = await import('../../scripts/storage');
	utils.getDb();

	const emit = vi.fn();
	const io = { emit } as unknown as Server;

	function settings(overrides: Record<string, unknown> = {}) {
		const data = {
			foldersDir: path.join(root, 'output'),
			listenDir: path.join(root, 'input'),
			separators: '_',
			ignoredChars: [],
			ignoredNames: [],
			tagsDir: { CMYK: 'press', RGB: 'rgb' },
			...overrides,
		};
		fs.writeFileSync(utils.settingsDir, JSON.stringify(data));
		return data;
	}
	settings();

	function readJobs(): Record<string, JobRecord> {
		if (!fs.existsSync(storage.jobsDir)) return {};
		return JSON.parse(fs.readFileSync(storage.jobsDir, 'utf8')) as Record<string, JobRecord>;
	}

	function logValues(): LogRecord[] {
		if (!fs.existsSync(utils.logsDir)) return [];
		return Object.values(
			JSON.parse(fs.readFileSync(utils.logsDir, 'utf8')) as Record<string, LogRecord>,
		);
	}

	function jobWithPhase(phase: string) {
		return Object.values(readJobs()).find((job) => job.phase === phase);
	}

	function pendingNames(dir: string) {
		return fs.readdirSync(dir).filter((name) => name.startsWith('.sorttool-'));
	}

	async function waitForSourceClaimed(source: string, count: number) {
		await vi.waitFor(
			() => {
				expect(fs.existsSync(source)).toBe(false);
				expect(Object.keys(readJobs())).toHaveLength(count);
			},
			{ timeout: 3000, interval: 10 },
		);
	}

	function logEvents(): LogRecord[] {
		return emit.mock.calls
			.filter(([event]) => event === 'log')
			.map(([, log]) => log as LogRecord);
	}

	function lastLog(fileName: string) {
		const rows = logEvents().filter((log) => log.fileName === fileName);
		return rows[rows.length - 1];
	}

	async function waitForLog(match: (log: LogRecord) => boolean) {
		await vi.waitFor(() => expect(logEvents().some(match)).toBe(true), {
			timeout: 3000,
			interval: 10,
		});
	}

	const queue = utils.configureTransferQueue(io, { pollInterval, ...queueOptions });
	if (startQueue) queue.start();

	async function dispose() {
		await utils.resetTransferQueue();
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	}

	return {
		root,
		utils,
		storage,
		emit,
		io,
		queue,
		settings,
		readJobs,
		logValues,
		jobWithPhase,
		pendingNames,
		waitForSourceClaimed,
		logEvents,
		lastLog,
		waitForLog,
		dispose,
	};
}

export type QueueHarness = Awaited<ReturnType<typeof createQueueHarness>>;
