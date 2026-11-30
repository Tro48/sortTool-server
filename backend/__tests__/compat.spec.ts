// @vitest-environment node
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

function sourceFiles(dir: string): string[] {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(full);
		return entry.isFile() && entry.name.endsWith('.ts') ? [full] : [];
	});
}

describe('Node 12 runtime compatibility', () => {
	it('keeps runtime backend modules free of Node 14+ APIs and node: specifiers', () => {
		const files = [
			...sourceFiles(path.join(process.cwd(), 'backend', 'scripts')),
			...sourceFiles(path.join(process.cwd(), 'backend', 'server')),
		];
		expect(files.length).toBeGreaterThan(0);
		const forbidden = [
			/from\s+['"]node:/,
			/require\(\s*['"]node:/,
			/\bstructuredClone\s*\(/,
			/\bnew\s+AbortController\b/,
			/\bfs\.rm(?:Sync)?\s*\(/,
		];
		for (const file of files) {
			const source = fs.readFileSync(file, 'utf8');
			for (const pattern of forbidden)
				expect(source, `${path.relative(process.cwd(), file)} matches ${pattern}`).not.toMatch(
					pattern,
				);
		}
	});

	it('builds the server bundle with the Node 12 target', () => {
		const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts['build:server']).toContain('--target=node12');
	});

	it('listens on all LAN interfaces by default and keeps port 5050', async () => {
		const { defaultConfig, resolveConfig } = await import('../server/config');
		expect(defaultConfig).toMatchObject({
			HOST: '0.0.0.0',
			PORT: 5050,
			ALLOWED_HOSTS: [],
			ALLOWED_ORIGINS: [],
		});
		expect(resolveConfig({}).HOST).toBe('0.0.0.0');
		expect(resolveConfig({ HOST: '192.168.1.20' }).HOST).toBe('192.168.1.20');
		const example = JSON.parse(
			fs.readFileSync(path.join(process.cwd(), 'backend', 'config.example.json'), 'utf8'),
		);
		expect(example).toMatchObject({ HOST: '0.0.0.0', PORT: 5050 });
	});
});
