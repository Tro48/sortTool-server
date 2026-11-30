<script setup lang="ts">
import { computed, ref } from 'vue';
import ConfirmDeleteDialog from './ConfirmDeleteDialog.vue';
import Skeleton from './Skeleton.vue';

const props = defineProps<{
	data: { id: string; value: string }[];
	loader?: boolean;
	error?: string;
	skeletonCount?: number;
	delFunc: (id: string) => Promise<boolean>;
}>();

const itemToDelete = ref<{ id: string; value: string } | null>(null);
const count = computed(() => props.skeletonCount ?? 3);
</script>

<template>
	<ul class="data-list">
		<template v-if="props.loader">
			<Skeleton width="30px" height="30px" v-for="n in count" :key="'skeleton-' + n" />
		</template>

		<template v-else>
			<li
				v-for="item in props.data"
				:key="item.id"
				@dblclick="itemToDelete = item"
				class="data-item"
			>
				{{ item.value }}
			</li>
		</template>
	</ul>
	<ConfirmDeleteDialog
		v-if="itemToDelete"
		:itemLabel="itemToDelete.value"
		:deleteItem="() => props.delFunc(itemToDelete!.id)"
		:error="props.error"
		@cancel="itemToDelete = null"
		@deleted="itemToDelete = null"
	/>
</template>

<style scoped>
.data-list {
	display: flex;
	gap: var(--gap-page);
	max-inline-size: 400px;
}

.data-item {
	display: flex;
	align-items: center;
	justify-content: center;
	inline-size: 30px;
	block-size: 30px;
	font-size: var(--font-size-small);
	font-weight: var(--font-weight-normal);
	background-color: var(--bg-color);
	border-radius: var(--br-page);
	cursor: pointer;
	user-select: none;
	transition: background-color 0.3s;
}

.data-item:hover {
	background-color: var(--hover-page);
	transition: background-color 0.3s;
}
</style>
