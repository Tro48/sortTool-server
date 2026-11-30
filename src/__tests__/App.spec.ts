import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import App from '../App.vue';

describe('App', () => {
	it('renders the active route', async () => {
		const router = createRouter({
			history: createMemoryHistory(),
			routes: [{ path: '/', component: { template: '<main>SortTool Settings</main>' } }],
		});
		await router.push('/');
		const wrapper = mount(App, { global: { plugins: [router] } });
		expect(wrapper.get('main').text()).toBe('SortTool Settings');
		wrapper.unmount();
	});
});
