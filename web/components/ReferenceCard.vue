<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import type { DeepReadonly } from 'vue';
import type { DraftReference, ReferencePosition, TurnReferenceItem } from '../../shared/references.ts';
import { shortDirectory } from '../references.ts';
import { useViewer } from '../store.ts';

const props = defineProps<{ reference: DeepReadonly<DraftReference | TurnReferenceItem>; removable?: boolean }>();
const emit = defineEmits<{ remove: []; removeEntry: [position: ReferencePosition]; toggle: [] }>();
const store = useViewer(), expanded = ref(false), entriesId = useId();
const entries = computed(() => props.reference.kind === 'session' ? [] : props.reference.entries || []);
const badge = computed(() => {
  const ref = props.reference;
  if (ref.kind === 'session') return 'Session';
  const count = ('excerptCount' in ref ? ref.excerptCount : undefined) ?? ('selected' in ref ? ref.selected?.length : undefined) ?? entries.value.length;
  return `片段 · ${count} 条`;
});
const roles = { user: '用户', assistant: '回复', tool: '工具', reasoning: '推理' };
function toggle() { expanded.value = !expanded.value; emit('toggle'); }
</script>

<template>
  <div class="conversation-reference">
    <div class="reference-summary">
      <button v-if="entries.length" type="button" class="quiet reference-label" :aria-expanded="expanded" :aria-controls="entriesId" @click="toggle">
        <span aria-hidden="true" class="reference-chevron">{{ expanded ? '▾' : '▸' }}</span>
        <span class="reference-badge">{{ badge }}</span>
        <span class="reference-title" :title="reference.title">{{ reference.title }}</span>
        <span v-if="reference.cwd" class="reference-directory" :title="reference.cwd">{{ shortDirectory(reference.cwd) }}</span>
      </button>
      <div v-else class="reference-label">
        <span class="reference-badge">{{ badge }}</span>
        <span class="reference-title" :title="reference.title">{{ reference.title }}</span>
        <span v-if="reference.cwd" class="reference-directory" :title="reference.cwd">{{ shortDirectory(reference.cwd) }}</span>
      </div>
      <button v-if="reference.sourceThreadId" type="button" class="quiet reference-source" @click="store.jumpToReference(reference.sourceThreadId, entries[0]).catch(store.report)">查看来源</button>
      <button v-if="removable" type="button" class="quiet reference-remove" :aria-label="'移除引用 ' + reference.title" @click="emit('remove')">×</button>
    </div>
    <div v-if="expanded && entries.length" :id="entriesId" class="reference-body">
      <div v-for="entry in entries" :key="entry.turnId + ':' + entry.itemId" class="reference-entry">
        <header>
          <small>{{ roles[entry.role] }} <span v-if="entry.status">· {{ entry.status }}</span></small>
          <button v-if="removable" type="button" class="quiet" @click="emit('removeEntry', entry)">移除此条</button>
        </header>
        <pre>{{ entry.text }}</pre>
      </div>
    </div>
  </div>
</template>
