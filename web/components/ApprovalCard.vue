<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { DeepReadonly } from 'vue';
import type { PendingRequest } from '../../shared/protocol.ts';
import { runtimeForThread, runtimeName } from '../../shared/runtime.ts';
import { useViewer } from '../store.ts';
import { approvalChoices, elicitationFields, externalUrl } from '../../shared/approvals.ts';
const props = defineProps<{ request: DeepReadonly<PendingRequest> }>();
const store = useViewer();
const actor = computed(() => {
  const request = props.request, threadId = String(request.params.threadId || '');
  return runtimeName({ runtimeId: request.subagent?.runtimeId
    ?? store.state.entities[threadId]?.runtimeId
    ?? store.state.entities[String(request.rootThreadId || '')]?.runtimeId
    ?? store.current.value?.runtimeId ?? runtimeForThread(threadId) });
});
const answers = ref<Record<string, string>>({});
const selected = ref<Record<string, Set<string>>>({});
const error = ref('');
async function reply(decision: string, values: Record<string, unknown>) {
  error.value = '';
  const id = props.request.id;
  await store.reply(id, decision, values);
  if (props.request.id === id && store.state.requests[id]) error.value = store.draft.value?.error || store.state.error || '请求未提交，请核对连接状态后重试。';
}
const choices = computed(() => approvalChoices(props.request));
const subagentLabel = computed(() => [props.request.subagent?.runtimeId, props.request.subagent?.model, props.request.subagent?.workflow?'Workflow':null].filter(Boolean).join(' · '));
const workflowContext = computed(() => {
  const native = props.request.params.native as {
    workflowCall?: { toolName?: string; workflowDescription?: string; callIndex?: number };
    toolArgs?: { invokedBy?: string };
  } | undefined;
  const call = native?.workflowCall, invoker = native?.toolArgs?.invokedBy;
  return [
    call?.toolName,
    typeof call?.callIndex === 'number' ? `调用 #${call.callIndex}` : '',
    call?.workflowDescription,
    invoker ? `发起者：${invoker}` : '',
  ].filter(Boolean).join(' · ');
});
const lasting = computed(() => choices.value.filter(c => c.description));
const network = computed(() => props.request.params.networkApprovalContext as { host: string; protocol: string } | undefined);
const question = computed(() => props.request.method === 'item/tool/requestUserInput');
type Question = {
  id: string; header?: string; question: string; isOther?: boolean; isSecret?: boolean; isMultiSelect?: boolean;
  options?: { label: string; description?: string }[];
};
const questions = computed(() => (props.request.params.questions || []) as Question[]);
watch(() => props.request.id, () => {
  answers.value = {};
  selected.value = Object.fromEntries(questions.value.filter(q => q.isMultiSelect === true).map(q => [q.id, new Set<string>()]));
  error.value = '';
}, { immediate: true });
const elicitation = computed(() => props.request.method === 'mcpServer/elicitation/request');
const fields = computed(() => elicitationFields(props.request.params));
const form = reactive<Record<string, string | number | boolean | string[] | undefined>>({});
watch(fields, list => { for (const field of list || []) if (field.default !== undefined) form[field.name] = field.default as typeof form[string]; }, { immediate: true });
function submitted() {
  if (elicitation.value) return Object.fromEntries(Object.entries(form).filter(([, value]) => value !== undefined && value !== ''));
  return Object.fromEntries(questions.value.map(q => {
    const text = answers.value[q.id];
    if (q.isMultiSelect !== true) return [q.id, text];
    const values = new Set(q.options?.map(opt => opt.label).filter(label => selected.value[q.id]?.has(label)));
    if (text?.trim()) values.add(text.trim());
    return [q.id, [...values]];
  }));
}
</script>
<template>
  <article class="approval" :class="{ windows: request.windows, 'approval-question': question }">
    <p v-if="request.subagent" class="approval-subagent">来自子代理：<strong>{{ request.subagent.role || request.subagent.threadId }}</strong><span v-if="subagentLabel" class="subtle"> · {{ subagentLabel }}</span></p>
    <strong>{{ elicitation ? `${request.params.serverName} 需要你的输入` : question ? `${actor} 需要你的输入` : network ? '请求网络访问' : request.windows ? '可能涉及 Windows' : '请求授权' }}</strong>
    <p v-if="workflowContext" class="approval-subagent">工作流：{{ workflowContext }}</p>
    <p v-if="!question && !elicitation" class="approval-reason">申请原因：{{ request.params.reason || `${actor} 未提供具体原因，请查看下方操作范围。` }}</p>
    <template v-if="elicitation">
      <p>{{ request.params.message }}</p>
      <a v-if="request.params.mode === 'url' && externalUrl(request.params.url)" :href="externalUrl(request.params.url)" target="_blank" rel="noopener noreferrer">{{ request.params.url }}</a>
      <p v-if="!choices.some(c => c.id === 'accept')">暂不支持此输入格式，可拒绝或取消。</p>
      <label v-for="field in fields || []" :key="field.name">{{ field.title }}<span v-if="field.description" class="subtle"> {{ field.description }}</span>
        <select v-if="field.type === 'boolean'" v-model="form[field.name]"><option :value="undefined">未填写</option><option :value="true">是</option><option :value="false">否</option></select>
        <select v-else-if="field.choices.length" v-model="form[field.name]" :multiple="field.type === 'array'"><option v-if="field.type !== 'array'" :value="undefined">未填写</option><option v-for="choice in field.choices" :key="choice.value" :value="choice.value">{{ choice.title }}</option></select>
        <input v-else-if="field.type === 'number' || field.type === 'integer'" v-model.number="form[field.name]" type="number" :step="field.type === 'integer' ? 1 : 'any'">
        <input v-else v-model="form[field.name]" type="text">
      </label>
    </template>
    <p v-if="network">目标：<code>{{ network.protocol }} · {{ network.host }}</code></p>
    <p v-if="request.params.cwd">工作目录：<code>{{ request.params.cwd }}</code></p>
    <pre v-if="request.params.command && !network">{{ request.params.command }}</pre>
    <pre v-if="request.params.permissions || request.params.additionalPermissions">{{ JSON.stringify(request.params.permissions || request.params.additionalPermissions, null, 2) }}</pre>
    <p v-if="request.params.grantRoot">请求写入范围：<code>{{ request.params.grantRoot }}</code></p>
    <p v-if="request.windowsEvidence?.length">检测依据：{{ request.windowsEvidence.join('、') }}</p>
    <fieldset v-for="q in questions" :key="q.id" :disabled="store.state.replying[request.id]">
      <legend><strong v-if="q.header">{{ q.header }} · </strong>{{ q.question }}<span v-if="q.isMultiSelect === true" class="subtle">（可多选）</span></legend>
      <div v-if="q.options?.length" class="approval-options">
        <template v-for="opt in q.options" :key="opt.label">
          <label v-if="q.isMultiSelect === true" class="approval-option">
            <input v-model="selected[q.id]" type="checkbox" :value="opt.label">
            <span>{{ opt.label }}<span v-if="opt.description" class="subtle"> · {{ opt.description }}</span></span>
          </label>
          <button v-else type="button" class="approval-option" :aria-pressed="answers[q.id] === opt.label" @click="answers[q.id] = opt.label">
            <span>{{ opt.label }}<span v-if="opt.description" class="subtle"> · {{ opt.description }}</span></span>
          </button>
        </template>
      </div>
      <textarea v-if="q.isOther !== false || !q.options?.length" v-model="answers[q.id]" rows="2"
        :aria-label="q.question" :placeholder="q.isMultiSelect === true ? '补充或自定义回答（可选）' : '输入回答'"></textarea>
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p>
    <div class="approval-actions">
      <button v-for="choice in choices.filter(c => !c.description)" :key="choice.id" type="button" :class="choice.id === 'accept' ? 'primary' : 'quiet'" :disabled="store.state.replying[request.id]" @click="reply(choice.id, submitted())">{{ store.state.replying[request.id] ? '正在提交…' : choice.label }}</button>
    </div>
    <details v-if="lasting.length" class="approval-lasting"><summary>持续授权选项</summary>
      <div v-for="choice in lasting" :key="choice.id" class="approval-scope">
        <p>{{ choice.description }}</p><pre v-if="choice.detail">{{ choice.detail }}</pre>
        <button type="button" class="quiet" :disabled="store.state.replying[request.id]" @click="reply(choice.id, {})">{{ store.state.replying[request.id] ? '正在提交…' : choice.label }}</button>
      </div>
    </details>
  </article>
</template>
