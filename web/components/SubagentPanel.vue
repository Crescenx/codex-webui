<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue';
import { useViewer, threadTitle } from '../store.ts';
import Conversation from './Conversation.vue';
const store = useViewer();
const props = defineProps<{ expanded: boolean }>();
const emit = defineEmits<{ close: [] }>();
const selected = computed(() => store.agents.value.find(a => a.id === store.state.selectedAgentId));
const agentNames = computed(() => new Map(store.agents.value.map(a => [a.id, a.name])));
const running = computed(() => store.runningSubagents.value);
const legacy = computed(() => !!store.selectedAgent.value?.hybrid?.agent);
function modelLabel(agent: { runtimeId?: string; model?: string }) {
  const runtime = agent.runtimeId === 'antigravity' ? 'Antigravity' : agent.runtimeId === 'codex' ? 'Codex' : '';
  const model = (agent.model || '').replace(/^antigravity[/:]/, '');
  return [runtime, model].filter(Boolean).join(' · ');
}
watch(() => props.expanded, value => store.setAgentsVisible(value), { immediate: true });
onBeforeUnmount(() => store.setAgentsVisible(false));
</script>
<template>
  <aside v-show="expanded" id="subagents" class="context-rail agent-rail" aria-label="Subagents">
    <template v-if="expanded">
      <header class="rail-header"><div><strong>子代理</strong><span class="subtle">{{ store.agents.value.length }} 个 · {{ running }} 个执行中</span></div><div class="rail-actions"><button v-if="running > 0" class="quiet danger" :disabled="store.state.agentsStopping" @click="store.stopSubagents()">{{ store.state.agentsStopping ? '停止中…' : '一键全停' }}</button><button class="quiet" aria-label="收起 Subagents" @click="emit('close')">关闭</button></div></header>
      <div class="agent-tree" :class="{ 'has-selection': selected }" aria-label="子代理层级">
        <div class="agent-root">{{ store.current.value ? threadTitle(store.current.value) : '尚未选择对话' }}</div>
        <p v-if="!store.agents.value.length" class="subtle">{{ store.state.agentsLoading ? '正在读取…' : '当前对话没有子代理' }}</p>
        <button v-for="agent in store.agents.value" :key="agent.id" class="agent-node" :class="{ selected: selected?.id === agent.id }" :style="{ '--agent-depth': agent.depth }" :data-agent-id="agent.id" :aria-pressed="selected?.id === agent.id" @click="store.selectAgent(agent.id)">
          <span class="agent-node-heading"><strong>{{ agent.name }}</strong><span v-if="agent.workflow" class="agent-pill">Workflow</span><span class="agent-state" :data-state="agent.state">{{ agent.label }}</span></span>
          <span v-if="modelLabel(agent)" class="agent-meta subtle">{{ modelLabel(agent) }}</span>
          <span v-if="agent.depth" class="agent-parent subtle">由 {{ agentNames.get(agent.parentId) || agent.parentId }} 派发</span>
          <span v-if="agent.task" class="agent-task">{{ agent.task }}</span>
          <span v-if="agent.summary && (agent.state !== 'errored' || agent.summary.trim() !== agent.error)" class="agent-summary subtle">{{ agent.summary }}</span>
          <span v-if="agent.state === 'errored' && agent.error" class="agent-summary agent-error">{{ agent.error }}</span>
        </button>
      </div>
      <div v-if="store.state.agentsError" class="rail-error" role="alert">{{ store.state.agentsError }}<button class="quiet" @click="store.loadSubagents()">重试</button></div>
      <section v-if="selected" class="agent-detail" aria-label="子代理详情">
        <header class="rail-header"><div><strong>{{ selected.name }}</strong><span class="subtle">{{ [legacy ? '历史只读' : '只读', modelLabel(selected), selected.workflow ? 'Workflow' : '', selected.label].filter(Boolean).join(' · ') }}</span></div><button class="quiet" aria-label="关闭子代理详情" @click="store.selectAgent('')">×</button></header>
        <p v-if="store.state.agentLoading && !store.selectedAgent.value?.turns?.length" class="subtle rail-note">正在读取记录…</p>
        <p v-else-if="!store.state.agentError && !store.selectedAgent.value?.turns?.length" class="subtle rail-note">暂无已保存的执行记录</p>
        <div v-if="store.state.agentError" class="rail-error" role="alert">{{ store.state.agentError }}<button class="quiet" @click="store.loadAgent()">重试</button></div>
        <div v-if="selected.error && !store.state.agentError" class="rail-error" role="alert">{{ selected.error }}</div>
        <Conversation :key="store.state.selectedAgentId" :thread="store.selectedAgent.value" readonly />
      </section>
    </template>
  </aside>
</template>

<style scoped>
.agent-error { color: var(--status-failed); }
</style>
