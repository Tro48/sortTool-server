// @vitest-environment node
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import chokidar, { type FSWatcher } from 'chokidar';
import type { Server } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckerFiles } from '../scripts/checkerFiles';
import { copyFile } from '../scripts/utils';

vi.mock('../scripts/utils', () => ({ copyFile: vi.fn().mockResolvedValue(undefined) }));

const emit = vi.fn();
const io = { emit } as unknown as Server;
let checker: CheckerFiles;

beforeEach(() => {
	emit.mockClear();
	vi.mocked(copyFile).mockClear();
	checker = new CheckerFiles(io);
});

afterEach(async () => {
	await checker.stop();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function fakeWatcher() {
	return Object.assign(new EventEmitter(), {
		add: vi.fn(),
		unwatch: vi.fn(),
		close: vi.fn().mockResolvedValue(undefined),
	});
}

function deferClose(watcher: ReturnType<typeof fakeWatcher>) {
	let finishClose!: () => void;
	const closing = new Promise<void>(resolve => { finishClose = resolve; });
	watcher.close.mockReturnValue(closing);
	return finishClose;
}

describe('input watcher lifecycle', () => {
	let watchers: ReturnType<typeof fakeWatcher>[];

	beforeEach(() => {
		vi.useFakeTimers();
		watchers = [];
		vi.spyOn(chokidar, 'watch').mockImplementation(() => {
			const watcher = fakeWatcher();
			watchers.push(watcher);
			return watcher as unknown as FSWatcher;
		});
		checker.setNewDir('/input');
	});

	it('keeps one watcher when the same input is started repeatedly', async () => {
		await Promise.all([checker.start(), checker.start()]);
		await checker.start();
		expect(chokidar.watch).toHaveBeenCalledTimes(1);
		expect(checker.isRunning).toBe(true);
	});

	it('does not mutate an active watcher when choosing the next input', async () => {
		await checker.start();
		checker.setNewDir('/next-input');
		expect(watchers[0]!.unwatch).not.toHaveBeenCalled();
		expect(watchers[0]!.add).not.toHaveBeenCalled();
	});

	it('closes the previous watcher before starting a different input', async () => {
		await checker.start();
		const finishClose = deferClose(watchers[0]!);
		checker.setNewDir('/next-input');
		const restarting = checker.start();
		try {
			expect(watchers[0]!.close).toHaveBeenCalledTimes(1);
			expect(chokidar.watch).toHaveBeenCalledTimes(1);
		} finally {
			finishClose();
		}
		await restarting;
		expect(chokidar.watch).toHaveBeenLastCalledWith('/next-input', expect.any(Object));
		expect(watchers).toHaveLength(2);
	});

	it('invalidates stopped watchers before waiting for their close', async () => {
		await checker.start();
		const watcher = watchers[0]!;
		const finishClose = deferClose(watcher);
		const stopping = checker.stop();
		const stoppingAgain = checker.stop();
		watcher.emit('add', '/input/late.pdf');
		watcher.emit('ready');
		try {
			expect(copyFile).not.toHaveBeenCalled();
			expect(checker.checkerFolder).toBeUndefined();
			expect(checker.isRunning).toBe(false);
			expect(watcher.close).toHaveBeenCalledTimes(1);
		} finally {
			finishClose();
		}
		await Promise.all([stopping, stoppingAgain]);
		expect(emit.mock.calls.filter(([event]) => event === 'scriptStop')).toHaveLength(1);
	});

	it('does not start queued work after stop', async () => {
		await checker.start();
		watchers[0]!.emit('change', '/input/changing.pdf');
		await checker.stop();
		const copiesAtStop = vi.mocked(copyFile).mock.calls.length;
		await vi.runAllTimersAsync();
		expect(copyFile).toHaveBeenCalledTimes(copiesAtStop);
		expect(emit).not.toHaveBeenCalledWith('scriptStart', expect.any(String));
	});

	it('announces startup only when the active watcher is ready', async () => {
		await checker.start();
		await vi.advanceTimersByTimeAsync(5000);
		expect(emit).not.toHaveBeenCalledWith('scriptStart', expect.any(String));
		watchers[0]!.emit('ready');
		expect(emit).toHaveBeenCalledWith('scriptStart', 'Скрипт запущен');
	});

	it('shares a readiness promise that stays pending until the watcher is ready', async () => {
		await checker.start();
		const readiness = checker.waitUntilReady();
		expect(checker.waitUntilReady()).toBe(readiness);
		const ready = vi.fn();
		void readiness.then(ready);
		await Promise.resolve();
		expect(ready).not.toHaveBeenCalled();
		watchers[0]!.emit('ready');
		await readiness;
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it('rejects pending readiness when the watcher is stopped', async () => {
		await checker.start();
		const rejected = vi.fn();
		void checker.waitUntilReady().catch(rejected);
		const finishClose = deferClose(watchers[0]!);
		const stopping = checker.stop();
		try {
			await Promise.resolve();
			expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/остановлен/) }));
		} finally {
			finishClose();
		}
		await stopping;
	});

	it('rejects pending readiness with the startup watcher error', async () => {
		await checker.start();
		const error = new Error('input disconnected');
		const readiness = expect(checker.waitUntilReady()).rejects.toBe(error);
		watchers[0]!.emit('error', error);
		await readiness;
		await checker.stop();
	});

	it('waits for a fresh ready event after restarting the watcher', async () => {
		await checker.start();
		const previousReadiness = checker.waitUntilReady();
		watchers[0]!.emit('ready');
		await previousReadiness;
		checker.setNewDir('/next-input');
		await checker.start();
		const readiness = checker.waitUntilReady();
		expect(readiness).not.toBe(previousReadiness);
		const ready = vi.fn();
		void readiness.then(ready);
		watchers[0]!.emit('ready');
		await Promise.resolve();
		expect(ready).not.toHaveBeenCalled();
		watchers[1]!.emit('ready');
		await readiness;
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it('cancels a restart if stop arrives while the old watcher closes', async () => {
		await checker.start();
		const finishClose = deferClose(watchers[0]!);
		checker.setNewDir('/next-input');
		const restarting = checker.start();
		const stopping = checker.stop();
		finishClose();
		await Promise.all([restarting, stopping]);
		expect(chokidar.watch).toHaveBeenCalledTimes(1);
		expect(checker.isRunning).toBe(false);
	});

	it('reports watcher errors to connected clients', async () => {
		await checker.start();
		watchers[0]!.emit('error', new Error('input disconnected'));
		expect(emit).toHaveBeenCalledWith('errorFolderDir', expect.stringContaining('input disconnected'));
	});

	it('stops accepting events immediately after a fatal watcher error', async () => {
		await checker.start();
		const watcher = watchers[0]!;
		const finishClose = deferClose(watcher);
		watcher.emit('error', new Error('input disconnected'));
		watcher.emit('add', '/input/late.pdf');
		watcher.emit('ready');
		try {
			expect(checker.isRunning).toBe(false);
			expect(copyFile).not.toHaveBeenCalled();
			expect(watcher.close).toHaveBeenCalledTimes(1);
			expect(emit).not.toHaveBeenCalledWith('scriptStart', expect.any(String));
		} finally {
			finishClose();
		}
		await checker.stop();
		expect(emit).toHaveBeenCalledWith('scriptStop', 'Скрипт остановлен');
	});

	it('stops when the watched input directory is removed', async () => {
		await checker.start();
		const watcher = watchers[0]!;
		watcher.emit('unlinkDir', '/input/../input/');
		watcher.emit('change', '/input/late.pdf');
		expect(checker.isRunning).toBe(false);
		expect(copyFile).not.toHaveBeenCalled();
		expect(emit).toHaveBeenCalledWith('errorFolderDir', expect.stringContaining('/input'));
		await checker.stop();
		expect(watcher.close).toHaveBeenCalledTimes(1);
		expect(emit).toHaveBeenCalledWith('scriptStop', 'Скрипт остановлен');
	});

	it('continues watching when an unrelated nested directory is removed', async () => {
		await checker.start();
		watchers[0]!.emit('unlinkDir', '/input/nested');
		expect(checker.isRunning).toBe(true);
		expect(watchers[0]!.close).not.toHaveBeenCalled();
		expect(emit).not.toHaveBeenCalledWith('errorFolderDir', expect.any(String));
	});
});

describe('input watcher filesystem boundary', () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-watchers-'));
		fs.mkdirSync(path.join(root, 'input', 'nested'), { recursive: true });
		fs.mkdirSync(path.join(root, 'outside'));
	});

	afterEach(async () => {
		await checker.stop();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('processes direct files without following nested directories or directory links', async () => {
		const input = path.join(root, 'input');
		const direct = path.join(input, 'direct.pdf');
		fs.writeFileSync(direct, 'direct');
		fs.writeFileSync(path.join(input, 'nested', 'nested.pdf'), 'nested');
		fs.writeFileSync(path.join(root, 'outside', 'outside.pdf'), 'outside');
		fs.symlinkSync(path.join(root, 'outside'), path.join(input, 'linked'));
		checker.setNewDir(input);
		await checker.start();
		await checker.waitUntilReady();
		const sources = vi.mocked(copyFile).mock.calls.map(([file]) => file);
		expect(sources).toContain(direct);
		expect(sources.every(file => path.dirname(file) === input)).toBe(true);
	});

	it('treats directory names containing glob characters as literal paths', async () => {
		const input = path.join(root, 'input[prints]');
		fs.mkdirSync(input);
		const direct = path.join(input, 'direct.pdf');
		fs.writeFileSync(direct, 'direct');
		checker.setNewDir(input);
		await checker.start();
		await checker.waitUntilReady();
		expect(copyFile).toHaveBeenCalledWith(direct, io);
	});
});
