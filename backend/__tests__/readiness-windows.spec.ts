// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	createWindowsReadinessProbe,
	type ReadinessCancellation,
} from '../scripts/readiness';

// This exercises the real PowerShell probe and Windows sharing semantics.
// It is intentionally skipped on macOS/Linux build hosts.
const describeWindows = process.platform === 'win32' ? describe : describe.skip;

function cancellation(): ReadinessCancellation {
	return {
		cancelled: false,
		onCancel() {
			return () => {};
		},
	};
}

describeWindows('native Windows readiness sharing', () => {
	let root = '';

	afterEach(() => {
		if (root) fs.rmSync(root, { recursive: true, force: true });
		root = '';
	});

	it('allows an existing read handle but rejects an existing write handle', async () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'sorttool-ready-win-'));
		const file = path.join(root, 'ready.pdf');
		fs.writeFileSync(file, 'ready');
		const probe = createWindowsReadinessProbe({ timeoutMs: 5000 });

		const reader = fs.openSync(file, 'r');
		try {
			await expect(probe(file, cancellation())).resolves.toBeUndefined();
		} finally {
			fs.closeSync(reader);
		}

		const writer = fs.openSync(file, 'r+');
		try {
			await expect(probe(file, cancellation())).rejects.toMatchObject({
				code: 'EBUSY',
			});
		} finally {
			fs.closeSync(writer);
		}
	}, 30000);
});
