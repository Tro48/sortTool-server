// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let root: string;
let storage: typeof import('../scripts/storage');
beforeEach(async () => {
	vi.resetModules();
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-storage-'));
	vi.spyOn(process, 'cwd').mockReturnValue(root);
	storage = await import('../scripts/storage');
});
afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('persistent settings', () => {
	it('initializes absent files and preserves mutations after a module reload', async () => {
		storage.updateSettings((s) => {
			s.separators = '_';
		});
		storage.updateSettings((s) => {
			s.tagsDir.CMYK = 'press';
		});
		vi.resetModules();
		const reloaded = await import('../scripts/storage');
		expect(reloaded.readSettings()).toMatchObject({
			separators: '_',
			tagsDir: { CMYK: 'press' },
		});
	});
	it('rejects invalid imported values without altering saved settings', () => {
		storage.updateSettings((s) => {
			s.separators = '_';
		});
		expect(() => storage.writeSettings({ separators: [] })).toThrow();
		expect(storage.readSettings().separators).toBe('_');
		expect(() =>
			storage.writeSettings({ ...storage.readSettings(), tagsDir: { CMYK: '../outside' } }),
		).toThrow();
	});
	it('rejects duplicate identifiers in imported ignored characters', () => {
		expect(() =>
			storage.validateSettings({
				ignoredChars: [
					{ id: 'same', value: 'a' },
					{ id: 'same', value: 'b' },
				],
			}),
		).toThrow();
	});
	it('refuses corrupt settings without overwriting the original', () => {
		fs.mkdirSync(path.dirname(storage.settingsDir), { recursive: true });
		fs.writeFileSync(storage.settingsDir, '{broken');
		expect(() => storage.readSettings()).toThrow();
		expect(fs.readFileSync(storage.settingsDir, 'utf8')).toBe('{broken');
	});
	it('preserves the previous file if atomic replacement fails', () => {
		storage.updateSettings((s) => {
			s.separators = '_';
		});
		const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
			throw new Error('disk failure');
		});
		expect(() =>
			storage.updateSettings((s) => {
				s.separators = '+';
			}),
		).toThrow('disk failure');
		rename.mockRestore();
		expect(storage.readSettings().separators).toBe('_');
	});
	it('loads older settings with defaults for omitted fields', () => {
		fs.mkdirSync(path.dirname(storage.settingsDir), { recursive: true });
		fs.writeFileSync(
			storage.settingsDir,
			JSON.stringify({ separators: '_', tagsDir: { cmyk: 'press' } }),
		);
		expect(storage.readSettings()).toMatchObject({
			ignoredNames: [],
			tagsDir: { CMYK: 'press' },
		});
	});
});

describe('persistent logs', () => {
	it('writes error and pending entries durably and reloads server timestamps', async () => {
		storage.writeLog({
			fileName: 'one.pdf',
			state: 'error',
			message: 'failed',
			timestamp: '2026-11-30T10:00:00.000Z',
		});
		storage.writeLog({ fileName: 'two.pdf', state: 'pending', message: 'waiting' });
		vi.resetModules();
		const reloaded = await import('../scripts/storage');
		expect(reloaded.readLogs()['one.pdf']).toMatchObject({
			state: 'error',
			timestamp: '2026-11-30T10:00:00.000Z',
		});
		expect(reloaded.readLogs()['two.pdf']).toMatchObject({ state: 'pending' });
	});
	it('keys jobs by stable id while preserving legacy file-name keys', () => {
		storage.writeLog({
			id: 'job-one',
			fileName: 'same.pdf',
			state: 'pending',
			message: 'first',
		});
		storage.writeLog({
			id: 'job-two',
			fileName: 'same.pdf',
			state: 'pending',
			message: 'second',
		});
		storage.writeLog({
			id: 'job-one',
			fileName: 'same.pdf',
			state: 'pass',
			message: 'done',
		});
		storage.writeLog({
			fileName: 'legacy.pdf',
			state: 'error',
			message: 'old',
		});
		const logs = storage.readLogs();
		expect(logs['job-one']).toMatchObject({ fileName: 'same.pdf', state: 'pass' });
		expect(logs['job-two']).toMatchObject({ fileName: 'same.pdf', state: 'pending' });
		expect(logs['legacy.pdf']).toMatchObject({ state: 'error' });
	});
	it('clears only the log file', () => {
		storage.writeLog({ fileName: 'one.pdf', state: 'error', message: 'failed' });
		storage.clearLogs();
		expect(storage.readLogs()).toEqual({});
		expect(fs.readFileSync(storage.logsDir, 'utf8')).toBe('{}');
	});
	it('preserves previous records when clearing logs fails', () => {
		storage.writeLog({ fileName: 'one.pdf', state: 'error', message: 'failed' });
		const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
			throw new Error('disk failure');
		});
		expect(() => storage.clearLogs()).toThrow('disk failure');
		rename.mockRestore();
		expect(storage.readLogs()['one.pdf']).toMatchObject({ state: 'error' });
	});
	it('keeps a recoverable copy of corrupt logs before recording new events', () => {
		fs.mkdirSync(path.dirname(storage.logsDir), { recursive: true });
		fs.writeFileSync(storage.logsDir, '{broken');
		storage.writeLog({ fileName: 'one.pdf', state: 'error', message: 'failed' });
		expect(storage.readLogs()['one.pdf'].state).toBe('error');
		const backups = fs
			.readdirSync(path.dirname(storage.logsDir))
			.filter((f) => f.startsWith('logs.json.corrupt-'));
		expect(backups).toHaveLength(1);
		expect(fs.readFileSync(path.join(path.dirname(storage.logsDir), backups[0]!), 'utf8')).toBe(
			'{broken',
		);
	});
});
