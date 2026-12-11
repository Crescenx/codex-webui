<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Item, Turn } from '../../shared/protocol.ts';
import { imageError, imageInputs, imageTitle } from '../../shared/image-items.ts';
import { activityState } from '../activity.ts';
import { imageFilename, type ImageAsset } from '../image-preview.ts';
import ImageDownload from './ImageDownload.vue';
import ImageThumbnail from './ImageThumbnail.vue';

const props = defineProps<{ item: Item; turn: Turn; threadId: string }>();
const emit = defineEmits<{ copy: [text: string]; preview: [asset: ImageAsset]; layout: [element: HTMLElement] }>();
const root = ref<HTMLElement>(), now = ref(Date.now());
const state = computed(() => activityState(props.item, props.turn));
const inputs = computed(() => imageInputs(props.item));
const path = computed(() => typeof props.item.savedPath === 'string' ? props.item.savedPath : '');
const revision = computed(() => JSON.stringify([
  props.item.status,
  typeof props.item.mimeType === 'string' ? props.item.mimeType : '',
  typeof props.item.sha256 === 'string' ? props.item.sha256 : '',
]));
const thumbnail = ref<InstanceType<typeof ImageThumbnail>>();
const started = ref(Date.now());
const elapsed = computed(() => Math.max(0, Math.floor((now.value - (props.item.startedAt ?? started.value)) / 1000)));
const model = computed(() => {
  const value = typeof props.item.model === 'string' ? props.item.model : '';
  return /^gemini-nano-banana-3$/i.test(value) ? 'Nano Banana 3' : value;
});
const prompt = computed(() => typeof props.item.prompt === 'string' ? props.item.prompt : '');
const revised = computed(() => typeof props.item.revisedPrompt === 'string' && props.item.revisedPrompt !== prompt.value ? props.item.revisedPrompt : '');
const title = computed(() => {
  if (state.value === 'running') return inputs.value.length ? '正在编辑图片' : '正在生成图片';
  const action = imageTitle(props.item);
  if (state.value === 'failed') return action + '失败';
  if (state.value === 'cancelled') return action + '已取消';
  return action;
});
watch(state, (value, _, cleanup) => {
  if (value !== 'running') return;
  started.value = now.value = Date.now();
  const timer = setInterval(() => { now.value = Date.now(); }, 1000);
  cleanup(() => clearInterval(timer));
}, { immediate: true });
function layout() { if (root.value) emit('layout', root.value); }
</script>
<template>
  <section ref="root" class="image-generation" :data-status="state">
    <header class="image-metadata">
      <strong role="status">{{ title }}</strong>
      <time v-if="state === 'running'">{{ elapsed }}s</time>
      <span v-if="model" class="image-model">{{ model }}</span>
      <span v-if="typeof item.aspectRatio === 'string'">{{ item.aspectRatio }}</span>
      <span v-if="path || typeof item.imageName === 'string'" class="image-filename" :title="path">{{ path ? imageFilename(path) : item.imageName }}</span>
    </header>
    <template v-if="state === 'completed' && path">
      <ImageThumbnail ref="thumbnail" :thread-id="threadId" :path="path" :revision="revision" @preview="emit('preview', $event)" @layout="emit('layout', $event)" />
      <div class="image-actions" data-copy-ignore>
        <button type="button" class="quiet image-action" :disabled="thumbnail?.failed" @click="thumbnail?.show()">大图预览</button>
        <ImageDownload :thread-id="threadId" :path="path" />
        <button type="button" class="quiet image-action" @click="emit('copy', path)">复制路径</button>
      </div>
    </template>
    <p v-else-if="state === 'failed' || state === 'cancelled'" class="image-error">{{ imageError(item) || title }}</p>
    <p v-else-if="state === 'completed'" class="image-error">未返回图片路径</p>
    <div v-if="inputs.length" class="image-references">
      <span>参考图 · {{ inputs.length }}</span>
      <ImageThumbnail v-for="(input, index) in inputs" :key="index" :thread-id="threadId" :path="input" thumbnail @preview="emit('preview', $event)" @layout="emit('layout', $event)" />
    </div>
    <details v-if="prompt || revised" class="image-prompt" @toggle="layout">
      <summary>查看 Prompt</summary>
      <p v-if="prompt">{{ prompt }}</p>
      <p v-if="revised"><strong>修订后</strong> {{ revised }}</p>
    </details>
  </section>
</template>
