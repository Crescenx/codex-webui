<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useViewer } from '../store.ts';
import { imageFilename, type ImageAsset } from '../image-preview.ts';

const props = defineProps<{ threadId: string; path: string; thumbnail?: boolean; revision?: string }>();
const emit = defineEmits<{ preview: [asset: ImageAsset]; layout: [element: HTMLElement] }>();
const store = useViewer(), root = ref<HTMLElement>(), failed = ref(false), version = ref(crypto.randomUUID());
const asset = computed<ImageAsset>(() => {
  const query = new URLSearchParams({ threadId: props.threadId, target: props.path, v: version.value });
  return { threadId: props.threadId, path: props.path, src: store.apiUrl('/files/image?' + query),
    name: imageFilename(props.path), crossOrigin: store.crossOrigin ? 'anonymous' : undefined };
});
watch([() => props.threadId, () => props.path, () => props.revision], () => {
  failed.value = false;
  version.value = crypto.randomUUID();
});
function show() { if (!failed.value) emit('preview', asset.value); }
defineExpose({ show, failed });
function layout() { if (root.value) emit('layout', root.value); }
function imageFailed() { failed.value = true; layout(); }
</script>
<template>
  <div ref="root" class="image-thumbnail" :class="{ 'image-thumbnail-small': thumbnail }">
    <button v-if="!failed" type="button" class="image-trigger image-checkerboard" :aria-label="'大图预览：' + asset.name" :title="asset.name" @click="show">
      <img :key="asset.src" :crossorigin="asset.crossOrigin" :src="asset.src" :alt="asset.name" decoding="async" @load="layout" @error="imageFailed">
    </button>
    <span v-else class="image-unavailable" :title="asset.name" role="status">{{ thumbnail ? '参考图无法读取' : '图片无法读取：' + asset.name }}</span>
  </div>
</template>
