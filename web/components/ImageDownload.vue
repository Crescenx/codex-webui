<script setup lang="ts">
import { inject, ref } from 'vue';
import { fileActionsKey } from '../file-actions.ts';
import { useViewer } from '../store.ts';

const props = defineProps<{ threadId: string; path: string }>();
const store = useViewer(), actions = inject(fileActionsKey, undefined), pending = ref(false);
async function download() {
  if (!actions?.downloadFile || pending.value) return;
  pending.value = true;
  try { await actions.downloadFile(props.threadId, props.path); }
  catch (error) { store.report(error); }
  finally { pending.value = false; }
}
function href() {
  return actions?.downloadUrl?.(props.threadId, props.path)
    || store.apiUrl('/files/download?' + new URLSearchParams({ threadId: props.threadId, target: props.path }));
}
</script>
<template>
  <button v-if="actions?.downloadFile" type="button" class="quiet image-action" :aria-busy="pending" :disabled="pending" @click="download">{{ pending ? '准备下载…' : '下载原图' }}</button>
  <a v-else class="quiet image-action" :href="href()" download>下载原图</a>
</template>
