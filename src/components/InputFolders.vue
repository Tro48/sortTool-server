<script setup lang="ts">
import { useSettings } from '@/stores/useSettingsStore';
import { useSocket } from '@/stores/useSocketStore';
import { storeToRefs } from 'pinia';
import { onMounted, onUnmounted } from 'vue';
import VueSelect from 'vue3-select-component';

const model = defineModel<string>({ default: '' });
const settings = useSettings();
const socket = useSocket();
const { getFolders, pendingFolders } = storeToRefs(settings);

let unsubscribe = () => {};
onMounted(() => {
	unsubscribe = socket.onNewFolder(settings.fetchAllFolders);
	settings.fetchAllFolders();
});
onUnmounted(() => unsubscribe());
</script>
<template>
	<VueSelect
		class="search-input"
		v-model="model"
		:options="getFolders"
		:is-disabled="pendingFolders"
		:is-loading="pendingFolders"
	/>
</template>
<style scoped>
.search-input {
	--vs-width: 50%;
	--vs-background-color: var(--bg-color);
	--vs-text-color: var(--text-color);
	--vs-placeholder-color: var(--vs-text-color);
	--vs-outline-color: var(--vs-text-color);
	--vs-option-background-color: var(--bg-color);
	--vs-option-selected-background-color: var(--active);
	--vs-option-hover-background-color: var(--hover-page);
	--vs-border: none;
	--vs-padding: var(--padding-page);
	--vs-option-padding: var(--padding-page);
	--vs-font-size: var(--font-size-normal);
}
</style>
