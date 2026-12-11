<script setup lang="ts">
import { nextTick, ref, shallowRef } from 'vue';
import type { ImageAsset } from '../image-preview.ts';
import ImageDownload from './ImageDownload.vue';

const dialog = ref<HTMLDialogElement>(), asset = shallowRef<ImageAsset>(), failed = ref(false);
const backdrop = ref(false);
async function show(image: ImageAsset) {
  asset.value = image;
  failed.value = false;
  backdrop.value = false;
  await nextTick();
  if (dialog.value && !dialog.value.open) dialog.value.showModal();
}
function dismiss(event: MouseEvent) {
  if (backdrop.value && event.target === event.currentTarget) dialog.value?.close();
}
function closed() { if (!dialog.value?.open) asset.value = undefined; }
defineExpose({ show });
</script>
<template>
  <dialog ref="dialog" class="image-lightbox" aria-label="大图预览" @close="closed" @pointerdown="backdrop = $event.target === $event.currentTarget" @click="dismiss">
    <template v-if="asset">
      <header class="image-lightbox-header">
        <strong :title="asset.name">{{ asset.name }}</strong>
        <ImageDownload :thread-id="asset.threadId" :path="asset.path" />
        <button type="button" class="quiet image-action" autofocus @click="dialog?.close()">关闭</button>
      </header>
      <div class="image-lightbox-stage" @pointerdown.stop="backdrop = $event.target === $event.currentTarget" @click="dismiss">
        <img v-if="!failed" :crossorigin="asset.crossOrigin" :src="asset.src" :alt="asset.name" class="image-checkerboard" @error="failed = true">
        <p v-else role="status">图片无法读取：{{ asset.name }}</p>
      </div>
    </template>
  </dialog>
</template>
