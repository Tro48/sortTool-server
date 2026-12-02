// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { QueueHarness } from './fixtures/queueHarness';
import { createQueueHarness, osError } from './fixtures/queueHarness';

let h: QueueHarness;
let root: string;
let utils: QueueHarness['utils'];
let io: QueueHarness['io'];
let logEvents: QueueHarness['logEvents'];
let waitForLog: QueueHarness['waitForLog'];

beforeEach(async () => {
	h = await createQueueHarness({ prefix: 'sorttool-diag-bounds' });
	root = h.root;
	utils = h.utils;
	io = h.io;
	logEvents = h.logEvents;
	waitForLog = h.waitForLog;
});

afterEach(async () => {
	await h.dispose();
});

describe('copy-phase diagnostics', () => {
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
});
