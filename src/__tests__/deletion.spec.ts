import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsBlock from '@/components/SettingsBlock.vue';
import SettingsInputPanel from '@/components/SettingsInputPanel.vue';
import { useSettings } from '@/stores/useSettingsStore';

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn() }) }));

const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const kinds = ['tags', 'separator', 'ignoredChars'] as const;
type SettingKind = (typeof kinds)[number];
const globalOptions = {
	stubs: { VIcon: { template: '<span><slot /></span>' } },
	directives: { tooltip: () => {} },
};

beforeEach(() => {
	setActivePinia(createPinia());
	Object.defineProperty(HTMLDialogElement.prototype, 'close', {
		configurable: true,
		value(this: HTMLDialogElement) {
			this.open = false;
		},
	});
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value(this: HTMLDialogElement) {
			this.open = true;
		},
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

async function setupDeletion(
	kind: SettingKind,
	deletion: () => Promise<Response> = async () => new Response(null, { status: 204 }),
) {
	const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
		if (options?.method === 'DELETE') return deletion();
		if (url.endsWith('/api/separators')) return response('_');
		if (url.endsWith('/api/ignoredChars')) return response([{ id: 'ignore-1', value: '#' }]);
		return response({});
	});
	vi.stubGlobal('fetch', fetchMock);
	useSettings().tagsDir.set('CMYK', 'Print');
	const wrapper =
		kind === 'tags'
			? mount(SettingsBlock, {
					global: {
						...globalOptions,
						stubs: {
							...globalOptions.stubs,
							WorkingWithFiles: true,
							SettingsInputPanel: true,
						},
					},
				})
			: mount(SettingsInputPanel, { props: { typeInput: kind }, global: globalOptions });
	await flushPromises();
	const openDialog = () =>
		kind === 'tags'
			? wrapper.get('.delete-button').trigger('click')
			: wrapper.get('.data-item').trigger('dblclick');
	const deleteRequests = () =>
		fetchMock.mock.calls.filter(([, options]) => options?.method === 'DELETE');
	const label = kind === 'tags' ? 'CMYK' : kind === 'separator' ? '_' : '#';
	return { wrapper, openDialog, deleteRequests, label };
}

for (const kind of kinds) {
	describe(`deletion confirmation: ${kind}`, () => {
		it('asks about the selected value and cancels without changing settings', async () => {
			const { wrapper, openDialog, deleteRequests, label } = await setupDeletion(kind);
			await openDialog();
			expect(deleteRequests()).toHaveLength(0);
			expect(wrapper.find('dialog[open]').exists()).toBe(true);
			expect(wrapper.get('dialog').text()).toContain(label);
			const cancel = wrapper
				.get('dialog')
				.findAll('button')
				.find((button) => button.text() === 'Отмена');
			await cancel!.trigger('click');
			expect(wrapper.find('dialog').exists()).toBe(false);
			expect(deleteRequests()).toHaveLength(0);
			wrapper.unmount();
		});

		it('cancels on Escape without an API request', async () => {
			const { wrapper, openDialog, deleteRequests } = await setupDeletion(kind);
			await openDialog();
			expect(wrapper.find('dialog').exists()).toBe(true);
			await wrapper.get('dialog').trigger('cancel');
			expect(wrapper.find('dialog').exists()).toBe(false);
			expect(deleteRequests()).toHaveLength(0);
			wrapper.unmount();
		});

		it('deletes only after confirmation', async () => {
			const { wrapper, openDialog, deleteRequests } = await setupDeletion(kind);
			await openDialog();
			expect(deleteRequests()).toHaveLength(0);
			const confirm = wrapper
				.get('dialog')
				.findAll('button')
				.find((button) => button.text() === 'Удалить');
			await confirm!.trigger('click');
			await flushPromises();
			expect(deleteRequests()).toHaveLength(1);
			expect(wrapper.find('dialog').exists()).toBe(false);
			wrapper.unmount();
		});

		it('disables both buttons and prevents a duplicate request while deletion is pending', async () => {
			let finishDeletion!: (value: Response) => void;
			const pending = new Promise<Response>((resolve) => {
				finishDeletion = resolve;
			});
			const { wrapper, openDialog, deleteRequests } = await setupDeletion(
				kind,
				() => pending,
			);
			await openDialog();
			expect(wrapper.find('dialog').exists()).toBe(true);
			const confirm = wrapper
				.get('dialog')
				.findAll('button')
				.find((button) => button.text() === 'Удалить');
			await confirm!.trigger('click');
			await confirm!.trigger('click');
			expect(deleteRequests()).toHaveLength(1);
			for (const button of wrapper.get('dialog').findAll('button'))
				expect(button.attributes('disabled')).toBeDefined();
			finishDeletion(new Response(null, { status: 204 }));
			await flushPromises();
			wrapper.unmount();
		});

		it('keeps the dialog open and shows the server error when deletion fails', async () => {
			const { wrapper, openDialog, deleteRequests } = await setupDeletion(kind, async () =>
				response({ error: 'Не удалось удалить настройку' }, 500),
			);
			await openDialog();
			expect(wrapper.find('dialog').exists()).toBe(true);
			const confirm = wrapper
				.get('dialog')
				.findAll('button')
				.find((button) => button.text() === 'Удалить');
			await confirm!.trigger('click');
			await flushPromises();
			expect(deleteRequests()).toHaveLength(1);
			expect(wrapper.get('dialog [role="alert"]').text()).toBe(
				'Не удалось удалить настройку',
			);
			wrapper.unmount();
		});
	});
}
