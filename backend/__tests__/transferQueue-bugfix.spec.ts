// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'socket.io';

let root: string;
let utils: typeof import('../scripts/utils');
let storage: typeof import('../scripts/storage');
let queue: import('../scripts/transferQueue').TransferQueue;
const emit = vi.fn();
const io = { emit } as unknown as Server;

function settings(overrides = {}) {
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

function readJobs(): Record<
	string,
	{
		id: string;
		fileName: string;
		originalPath: string;
		claimedPath?: string;
		destination: string;
		phase?: string;
	}
> {
	if (!fs.existsSync(storage.jobsDir)) return {};
	return JSON.parse(fs.readFileSync(storage.jobsDir, 'utf8'));
}

function logValues() {
	if (!fs.existsSync(utils.logsDir)) return [];
	return Object.values(JSON.parse(fs.readFileSync(utils.logsDir, 'utf8'))) as Array<{
		id?: string;
		fileName: string;
		state: string;
		message: string;
	}>;
}

function jobWithPhase(phase: string) {
	return Object.values(readJobs()).find((job) => job.phase === phase);
}

function pendingNames(dir: string) {
	return fs.readdirSync(dir).filter((name) => name.startsWith('.sorttool-'));
}

function osError(code: string, message = code) {
	return Object.assign(new Error(message), { code });
}

beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-bugfix-'));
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
	queue = utils.configureTransferQueue(io, { pollInterval: 5 });
	queue.start();
});

afterEach(async () => {
	await utils.resetTransferQueue();
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('bulk transfers without unnecessary staging', () => {
	it('copies three distinct simultaneous files directly and never renames ordinary sources', async () => {
		const rename = vi.spyOn(fs.promises, 'rename');
		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let delayed = false;
		let copies = 0;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			copies++;
			if (copies === 1) {
				delayed = true;
				await gate;
			}
			return realCopy(from, to, flags);
		});

		const sources = [
			path.join(root, 'input', 'alpha_CMYK.pdf'),
			path.join(root, 'input', 'beta_RGB.pdf'),
			path.join(root, 'input', 'gamma_CMYK.pdf'),
		];
		const destinations = [
			path.join(root, 'output', 'press', 'alpha_CMYK.pdf'),
			path.join(root, 'output', 'rgb', 'beta_RGB.pdf'),
			path.join(root, 'output', 'press', 'gamma_CMYK.pdf'),
		];
		sources.forEach((source, index) => fs.writeFileSync(source, `job-${index}`));

		const sending = sources.map((source) => utils.copyFile(source, io));
		await vi.waitFor(() => expect(delayed).toBe(true));
		try {
			expect(pendingNames(path.join(root, 'input'))).toEqual([]);
			expect(fs.existsSync(sources[0]!)).toBe(true);
		} finally {
			release();
			await Promise.all(sending);
		}

		destinations.forEach((destination, index) =>
			expect(fs.readFileSync(destination, 'utf8')).toBe(`job-${index}`),
		);
		expect(sources.every((source) => !fs.existsSync(source))).toBe(true);
		expect(rename).not.toHaveBeenCalled();
		expect(readJobs()).toEqual({});
	});

	it('retries a transient EBUSY copy without blocking a different filename', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let failed = false;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			if (!failed && String(to) === blockedDestination) {
				failed = true;
				await gate;
				throw osError('EBUSY', 'resource busy or locked');
			}
			return realCopy(from, to, flags);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		try {
			expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');
			expect(fs.existsSync(blockedDestination)).toBe(false);
			expect(fs.existsSync(blockedSource)).toBe(true);
			expect(jobWithPhase('copy')).toBeDefined();
		} finally {
			release();
		}

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
	});

	it('retries a transient EBUSY during initial lstat without waiting for another watcher event', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let failed = false;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
			if (!failed && String(file) === blockedSource) {
				failed = true;
				throw osError('EBUSY', 'resource busy or locked');
			}
			return realLstat(file);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		expect(failed).toBe(true);
		expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
	});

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

	it('persists delete-only retries across stop and restart without recopying', async () => {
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
		const started = Date.now();
		await queue.stop();
		await sending;
		expect(Date.now() - started).toBeLessThan(1000);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(Object.keys(readJobs())).toHaveLength(1);

		fs.unlinkSync(destination);
		busy = false;
		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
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

	it('preserves a direct copy retry across stop and restart', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		let busy = true;
		vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to, flags) => {
			if (busy && String(to) === destination)
				throw osError('EBUSY', 'resource busy or locked');
			return realCopy(from, to, flags);
		});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(jobWithPhase('copy')).toBeDefined(), {
			timeout: 3000,
			interval: 10,
		});
		await queue.stop();
		await sending;
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(fs.existsSync(destination)).toBe(false);
		expect(Object.keys(readJobs())).toHaveLength(1);

		busy = false;
		const restarted = utils.configureTransferQueue(io, { pollInterval: 5 });
		restarted.start();
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(fs.existsSync(source)).toBe(false);
				expect(readJobs()).toEqual({});
			},
			{ timeout: 3000, interval: 10 },
		);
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

	it('retries manifest persistence before deleting a delivered source', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		const destination = path.join(root, 'output', 'press', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');

		const realCopy = fs.promises.copyFile.bind(fs.promises);
		const copy = vi.spyOn(fs.promises, 'copyFile').mockImplementation((from, to, flags) =>
			realCopy(from, to, flags),
		);
		const realUnlink = fs.promises.unlink.bind(fs.promises);
		let unlinkBusy = true;
		vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
			if (unlinkBusy && String(file) === source)
				throw osError('EBUSY', 'resource busy or locked');
			return realUnlink(file);
		});

		const realRename = fs.renameSync.bind(fs);
		let manifestFailed = false;
		let manifestBlocked = true;
		vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(to) === storage.jobsDir) {
				const data = JSON.parse(fs.readFileSync(String(from), 'utf8')) as Record<
					string,
					{ phase?: string }
				>;
				if (Object.values(data).some((job) => job.phase === 'delete')) {
					manifestFailed = true;
					if (manifestBlocked) throw new Error('manifest write denied');
				}
			}
			return realRename(from, to);
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const sending = utils.copyFile(source, io);
		await vi.waitFor(
			() => {
				expect(fs.readFileSync(destination, 'utf8')).toBe('original');
				expect(manifestFailed).toBe(true);
			},
			{ timeout: 3000, interval: 10 },
		);
		fs.unlinkSync(destination);
		unlinkBusy = false;
		// The delete phase was not persisted yet, so no deletion is allowed.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(fs.readFileSync(source, 'utf8')).toBe('original');

		manifestBlocked = false;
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

	it('keeps retrying a genuine filesystem ETIMEDOUT', async () => {
		const blockedSource = path.join(root, 'input', 'blocked_CMYK.pdf');
		const blockedDestination = path.join(root, 'output', 'press', 'blocked_CMYK.pdf');
		const freeSource = path.join(root, 'input', 'free_RGB.pdf');
		const freeDestination = path.join(root, 'output', 'rgb', 'free_RGB.pdf');
		fs.writeFileSync(blockedSource, 'blocked');
		fs.writeFileSync(freeSource, 'free');

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let failed = false;
		vi.spyOn(fs.promises, 'lstat').mockImplementation(async (file) => {
			if (!failed && String(file) === blockedSource) {
				failed = true;
				throw osError('ETIMEDOUT', 'filesystem operation timed out');
			}
			return realLstat(file);
		});

		const blocked = utils.copyFile(blockedSource, io);
		const free = utils.copyFile(freeSource, io);
		await free;
		expect(failed).toBe(true);
		expect(fs.readFileSync(freeDestination, 'utf8')).toBe('free');

		await vi.waitFor(
			() => {
				expect(fs.readFileSync(blockedDestination, 'utf8')).toBe('blocked');
				expect(fs.existsSync(blockedSource)).toBe(false);
			},
			{ timeout: 3000, interval: 10 },
		);
		await blocked;
		expect(readJobs()).toEqual({});
		expect(logValues().some((log) => log.state === 'error')).toBe(false);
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
