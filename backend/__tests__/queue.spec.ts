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
		claimedPath: string;
		destination: string;
	}
> {
	if (!fs.existsSync(storage.jobsDir)) return {};
	return JSON.parse(fs.readFileSync(storage.jobsDir, 'utf8'));
}

function logValues() {
	return Object.values(JSON.parse(fs.readFileSync(utils.logsDir, 'utf8'))) as Array<{
		id?: string;
		fileName: string;
		state: string;
	}>;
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

beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-queue-'));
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
