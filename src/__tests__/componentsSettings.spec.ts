import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { useSettings } from '@/stores/useSettingsStore';
import { useSocket } from '@/stores/useSocketStore';
import AddSettingsDir from '@/components/AddSettingsDir.vue';
import InputFolders from '@/components/InputFolders.vue';
import Input from '@/components/Input.vue';
import SettingsBlock from '@/components/SettingsBlock.vue';
import SettingsInputPanel from '@/components/SettingsInputPanel.vue';
import WorkingWithFiles from '@/components/WorkingWithFiles.vue';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

async function setupRoute() {
	const router = createRouter({
		history: createMemoryHistory(),
		routes: [
			{ path: '/', name: 'Home', component: { template: '<div>Home</div>' } },
			{ path: '/setupSettings', name: 'SetupSettings', component: AddSettingsDir },
		],
	});
	await router.push('/setupSettings');
	return router;
}

beforeEach(() => {
	setActivePinia(createPinia());
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
});
afterEach(() => vi.unstubAllGlobals());

describe('folder setup', () => {
	it('keeps save disabled when both paths are invalid', async () => {
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('invalid-input');
		await wrapper.get('#folderRoot').setValue('invalid-output');
		expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
		wrapper.unmount();
	});

	it('accepts absolute paths without requiring a trailing slash', async () => {
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('C:\\Input');
		await wrapper.get('#folderRoot').setValue('C:\\Output');
		expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined();
		expect(wrapper.find('.input-error').exists()).toBe(false);
		wrapper.unmount();
	});

	it('stays on setup and displays a server error when saving paths fails', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(response({ error: 'Папка не существует' }, 400)),
		);
		const router = await setupRoute();
		const wrapper = mount(AddSettingsDir, { global: { ...globalOptions, plugins: [router] } });
		await wrapper.get('#folderListen').setValue('/input/');
		await wrapper.get('#folderRoot').setValue('/output/');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect(router.currentRoute.value.name).toBe('SetupSettings');
		expect(wrapper.get('[role="alert"]').text()).toContain('Папка не существует');
		wrapper.unmount();
	});
});

describe('settings import', () => {
	it('shows malformed JSON errors and lets the same file be chosen again', async () => {
		const router = await setupRoute();
		const wrapper = mount(WorkingWithFiles, {
			global: { ...globalOptions, plugins: [router] },
		});
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', {
			value: [new File(['{'], 'settings.json')],
		});
		await input.trigger('change');
		await vi.waitFor(() => expect(wrapper.find('[role="alert"]').exists()).toBe(true));
		expect(wrapper.get('[role="alert"]').text()).toContain('JSON');
		expect(router.currentRoute.value.name).toBe('SetupSettings');
		expect((input.element as HTMLInputElement).value).toBe('');
		wrapper.unmount();
	});
});

describe('settings controls', () => {
	it('allows deleting an existing color scheme', () => {
		const settings = useSettings();
		settings.tagsDir.set('CMYK', 'Print');
		const wrapper = mount(SettingsBlock, {
			global: {
				...globalOptions,
				stubs: { ...globalOptions.stubs, WorkingWithFiles: true, SettingsInputPanel: true },
			},
		});
		expect(wrapper.get('.delete-button').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});

	it('retains a rejected separator in the input so it can be corrected', async () => {
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce(response('_'))
				.mockResolvedValueOnce(response({ error: 'Не удалось сохранить' }, 500)),
		);
		const wrapper = mount(SettingsInputPanel, {
			props: { typeInput: 'separator' },
			global: globalOptions,
		});
		await flushPromises();
		await wrapper.get('input').setValue('#');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect((wrapper.get('input').element as HTMLInputElement).value).toBe('#');
		wrapper.unmount();
	});

	it('removes its folder listener on unmount', () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(['Print'])));
		const wrapper = mount(InputFolders, { props: { modelValue: 'Print' } });
		const socket = useSocket().socket;
		const registered = vi
			.mocked(socket.on)
			.mock.calls.find(([event]) => event === 'newFolderAadd');
		expect(registered).toBeDefined();
		wrapper.unmount();
		expect(socket.off).toHaveBeenCalledWith('newFolderAadd', registered?.[1]);
	});
});

describe('input events', () => {
	it('emits one model update for a single input event', async () => {
		const wrapper = mount(Input, { props: { type: 'text', placeholder: 'Value' } });
		await wrapper.get('input').setValue('CMYK');
		expect(wrapper.emitted('update:modelValue')).toEqual([['CMYK']]);
		wrapper.unmount();
	});
});

describe('color scheme validation', () => {
	it.each(['CMYK,', ',CMYK', 'CMYK,CMYK'])(
		'rejects incomplete or repeated schemes: %s',
		async (value) => {
			vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({})));
			const wrapper = mount(SettingsInputPanel, {
				props: { typeInput: 'tagsInput' },
				global: { ...globalOptions, stubs: { ...globalOptions.stubs, InputFolders: true } },
			});
			await flushPromises();
			await wrapper.get('input').setValue(value);
			expect(wrapper.find('.input-error').exists()).toBe(true);
			wrapper.unmount();
		},
	);

	it('normalizes saved schemes consistently with duplicate detection', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(response({}))
			.mockResolvedValueOnce(response({ CMYK: 'Print' }));
		vi.stubGlobal('fetch', fetchMock);
		const wrapper = mount(SettingsInputPanel, {
			props: { typeInput: 'tagsInput' },
			global: { ...globalOptions, stubs: { ...globalOptions.stubs, InputFolders: true } },
		});
		await flushPromises();
		await wrapper.get('input').setValue(' cmyk ');
		wrapper.findComponent(InputFolders).vm.$emit('update:modelValue', 'Print');
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body)).toEqual({ CMYK: 'Print' });
		wrapper.unmount();
	});
});

describe('folder options loading', () => {
	it('keeps the selected folder visible and disables selection while refreshing', async () => {
		let resolveFolders!: (value: Response) => void;
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						resolveFolders = resolve;
					}),
			),
		);
		useSettings().folders = ['Print'];
		const wrapper = mount(InputFolders, { props: { modelValue: 'Print' } });
		await nextTick();
		expect(wrapper.get('.single-value').text()).toBe('Print');
		expect(wrapper.get('input').attributes('disabled')).toBeDefined();
		resolveFolders(response(['Print', 'RGB']));
		await flushPromises();
		expect(wrapper.get('.single-value').text()).toBe('Print');
		expect(wrapper.get('input').attributes('disabled')).toBeUndefined();
		wrapper.unmount();
	});
});
