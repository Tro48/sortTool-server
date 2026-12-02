import type { VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { vi } from 'vitest';
import AddSettingsDir from '@/components/AddSettingsDir.vue';
import type { SettingsFileData } from '@/types/types';

export const validSettings: SettingsFileData = {
	foldersDir: '/output/',
	listenDir: '/input/',
	separators: '_',
	ignoredChars: [{ id: 'ignored-1', value: '!' }],
	tagsDir: { CMYK: 'press' },
	ignoredNames: ['temporary'],
};

export const response = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status });

export const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

export async function setupRouter(initial = '/') {
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/', name: 'Home', component: { template: '<div>Home</div>' } },
			{ path: '/setupSettings', name: 'SetupSettings', component: AddSettingsDir },
		],
	});
	await router.push(initial);
	return router;
}

export function stubFetch(handler: (url: string, options?: RequestInit) => Promise<Response>) {
	const fetchMock = vi.fn(handler);
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

export function uploadFetch(data: SettingsFileData = validSettings) {
	return stubFetch(async (url) => {
		if (url.endsWith('/api/settings/upload')) return response(data, 201);
		throw new Error(`Unexpected request: ${url}`);
	});
}

export async function chooseFile(
	wrapper: VueWrapper,
	fileOrContents: File | string,
	name = 'settings.json',
) {
	const input = wrapper.get('input[type="file"]');
	const file =
		typeof fileOrContents === 'string'
			? new File([fileOrContents], name, { type: 'application/json' })
			: fileOrContents;
	Object.defineProperty(input.element, 'files', { configurable: true, value: [file] });
	await input.trigger('change');
	return { input, file };
}
