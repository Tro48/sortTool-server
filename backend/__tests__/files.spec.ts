// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'socket.io';

let root: string;
let utils: typeof import('../scripts/utils');
const emit = vi.fn();
const io = { emit } as unknown as Server;

function settings(overrides = {}) {
	const data = {
		foldersDir: path.join(root, 'output'),
		listenDir: path.join(root, 'input'),
		separators: '_',
		ignoredChars: [],
		ignoredNames: [],
		tagsDir: { CMYK: 'press' },
		...overrides,
	};
	fs.writeFileSync(utils.settingsDir, JSON.stringify(data));
	return data;
}

beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-files-'));
	fs.mkdirSync(path.join(root, 'backend'));
	fs.mkdirSync(path.join(root, 'input'));
	fs.mkdirSync(path.join(root, 'output', 'press'), { recursive: true });
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	utils = await import('../scripts/utils');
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

function logFor(fileName: string) {
	const logs = JSON.parse(fs.readFileSync(utils.logsDir, 'utf8')) as Record<
		string,
		{ fileName: string; state: string }
	>;
	return Object.values(logs).find((log) => log.fileName === fileName);
}

describe('file routing and preservation', () => {
	it('joins paths without requiring a trailing separator', () => {
		expect(utils.calculateNewDir(path.join(root, 'input', 'job_CMYK.pdf'))).toBe(
			path.join(root, 'output', 'press', 'job_CMYK.pdf'),
		);
	});
	it('recognizes a tag immediately before the extension', () => {
		expect(utils.calculateNewDir(path.join(root, 'input', 'CMYK.pdf'))).toBe(
			path.join(root, 'output', 'press', 'CMYK.pdf'),
		);
	});
	it('keeps unrecognized files and persists errors before emitting them', async () => {
		const source = path.join(root, 'input', 'unknown.pdf');
		fs.writeFileSync(source, 'original');
		await utils.copyFile(source, io);
		await vi.waitFor(() => expect(emit).toHaveBeenCalled());
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(logFor('unknown.pdf')).toMatchObject({ state: 'error' });
	});
	it('moves uppercase PDF extensions and persists successful logs', async () => {
		const source = path.join(root, 'input', 'job_CMYK.PDF');
		fs.writeFileSync(source, 'original');
		await utils.copyFile(source, io);
		await vi.waitFor(() => expect(emit).toHaveBeenCalled());
		expect(fs.readFileSync(path.join(root, 'output', 'press', 'job_CMYK.PDF'), 'utf8')).toBe(
			'original',
		);
		expect(fs.existsSync(source)).toBe(false);
		expect(logFor('job_CMYK.PDF')?.state).toBe('pass');
	});
	it('never overwrites an existing destination and waits until its name is free', async () => {
		settings({ foldersDir: path.join(root, 'output') + path.sep });
		const source = path.join(root, 'input', 'job_CMYK_file.pdf');
		const dest = path.join(root, 'output', 'press', 'job_CMYK_file.pdf');
		fs.writeFileSync(source, 'new');
		fs.writeFileSync(dest, 'existing');
		const sending = utils.copyFile(source, io);
		await vi.waitFor(() => expect(fs.existsSync(source)).toBe(false));
		expect(fs.readFileSync(dest, 'utf8')).toBe('existing');
		fs.unlinkSync(dest);
		await sending;
		expect(fs.readFileSync(dest, 'utf8')).toBe('new');
		expect(fs.existsSync(source)).toBe(false);
	});
	it('does not route partial components of an unconfigured combined tag', () => {
		settings({ tagsDir: { CMYK_WHITE: 'press' } });
		expect(utils.calculateNewDir(path.join(root, 'input', 'job_CMYK_file.pdf'))).toBe('');
	});
	it('rejects traversal and symlink destinations', () => {
		settings({ tagsDir: { CMYK: '../escape' } });
		expect(() =>
			utils.calculateNewDir(path.join(root, 'input', 'job_CMYK_file.pdf')),
		).toThrow();
		fs.mkdirSync(path.join(root, 'escape'));
		fs.symlinkSync(path.join(root, 'escape'), path.join(root, 'output', 'link'));
		settings({ tagsDir: { CMYK: 'link' } });
		expect(utils.calculateNewDir(path.join(root, 'input', 'job_CMYK_file.pdf'))).toBe('');
	});
	it('does not lose or duplicate a file when watcher events overlap', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		await Promise.all([utils.copyFile(source, io), utils.copyFile(source, io)]);
		await vi.waitFor(() => expect(emit).toHaveBeenCalled());
		expect(fs.readFileSync(path.join(root, 'output', 'press', 'job_CMYK.pdf'), 'utf8')).toBe(
			'original',
		);
		expect(
			emit.mock.calls.filter(([event, log]) => event === 'log' && log.state === 'pass'),
		).toHaveLength(1);
	});
	it('uses one routing snapshot throughout a file transfer', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		fs.mkdirSync(path.join(root, 'output', 'other'));
		const lstat = fs.promises.lstat.bind(fs.promises);
		vi.spyOn(fs.promises, 'lstat').mockImplementationOnce(async (file) => {
			const stat = await lstat(file);
			settings({ tagsDir: { CMYK: 'other' } });
			return stat;
		});
		await utils.copyFile(source, io);
		expect(fs.existsSync(path.join(root, 'output', 'press', 'job_CMYK.pdf'))).toBe(true);
	});
	it('preserves a replacement job arriving under the same source name', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const copy = fs.promises.copyFile.bind(fs.promises);
		vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (from, to, flags) => {
			await copy(from, to, flags);
			// A producer publishes another job after the first job has been copied.
			if (fs.existsSync(source)) fs.renameSync(source, source + '.old');
			fs.writeFileSync(source, 'replacement');
		});
		await utils.copyFile(source, io);
		expect(fs.readFileSync(source, 'utf8')).toBe('replacement');
		expect(fs.readFileSync(path.join(root, 'output', 'press', 'job_CMYK.pdf'), 'utf8')).toBe(
			'original',
		);
	});
	it('completes a transfer when the destination is immediately consumed by the print server', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const copy = fs.promises.copyFile.bind(fs.promises);
		vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (from, to, flags) => {
			await copy(from, to, flags);
			await fs.promises.unlink(to);
		});
		await utils.copyFile(source, io);
		expect(fs.existsSync(source)).toBe(false);
		expect(logFor('job_CMYK.pdf')?.state).toBe('pass');
	});
	it('handles long source names without extending the filename for temporary ownership', async () => {
		const name = 'x'.repeat(225) + '_CMYK.pdf';
		const source = path.join(root, 'input', name);
		fs.writeFileSync(source, 'original');
		await utils.copyFile(source, io);
		expect(fs.readFileSync(path.join(root, 'output', 'press', name), 'utf8')).toBe('original');
		expect(fs.existsSync(source)).toBe(false);
	});
	it('retains the source when a durable transfer record cannot be written', async () => {
		const source = path.join(root, 'input', 'job_CMYK.pdf');
		fs.writeFileSync(source, 'original');
		const storage = await import('../scripts/storage');
		vi.spyOn(storage, 'writeLog').mockImplementation(() => {
			throw new Error('disk full');
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await utils.copyFile(source, io);
		expect(fs.readFileSync(source, 'utf8')).toBe('original');
		expect(fs.existsSync(path.join(root, 'output', 'press', 'job_CMYK.pdf'))).toBe(false);
	});
});
