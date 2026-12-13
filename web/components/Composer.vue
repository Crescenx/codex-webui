<script setup lang="ts">
import { viewerDocument, viewerWindow, viewerRoot } from '../environment.ts';

import { computed, nextTick, ref, watch } from 'vue';
import { modeLabel, modelSupportsMode } from '../../shared/protocol.ts';
import type { Skill } from '../../shared/protocol.ts';
import type { ThreadSearchHit } from '../../shared/references.ts';
import { settingsForModel } from '../model-choice.ts';
import {runtimeForModel} from '../../shared/runtime.ts';
import { useViewer } from '../store.ts';
import AutoReviewRecovery from './AutoReviewRecovery.vue';
import PermissionSelect from './PermissionSelect.vue';
import GoalPanel from './GoalPanel.vue';
import SessionPicker from './SessionPicker.vue';
import ReferenceCard from './ReferenceCard.vue';
import { matchingSkills, skillTrigger } from '../skills.ts';
import { relativeSessionTime, sessionRuntimeLabel, sessionTrigger, shortDirectory, useSessionSearch } from '../references.ts';
const emit = defineEmits<{ skills: [query?: string] }>();
const props = defineProps<{ mobile?: boolean }>();
const store = useViewer(), { current, draft, active, approvals, canSend } = store;
const canRetract = computed(() => current.value?.capabilities?.retractSteer === true);
const retractDisabled = computed(() => {
  const d = draft.value;
  return !d || d.retracting.size > 0 || d.sending || d.stopping || d.goalSaving || !!d.switching || d.uncertain || store.state.connection !== '已连接';
});
function isQueuedTurnRunning(q: { turnId: string }) {
  return current.value?.turns?.some(t => t.id === q.turnId && t.status === 'inProgress');
}
function queuedStatus(q: { turnId: string }) {
  const running = isQueuedTurnRunning(q);
  if (canRetract.value) return running ? '已排队，等待模型接收' : '本轮已结束，尚未确认接收；可撤回或随下次发送';
  return running ? '已提交给当前轮次，等待模型接收（Codex 不支持单独撤回，停止任务可放弃）' : '本轮已结束，后端未接收此消息';
}
async function downloadAttachment(attachmentId: string) {
  try {
    const ticket = await store.downloadTicket({ attachmentId });
    const link = viewerDocument().createElement('a');
    link.href = ticket.url; link.download = '';
    viewerDocument().body.append(link); link.click(); link.remove();
  } catch (error) { store.report(error); }
}
const files = ref<HTMLInputElement>(), form = ref<HTMLFormElement>(), dragging = ref(false);
const goalPanel = ref<InstanceType<typeof GoalPanel>>();
const sessionPicker = ref<InstanceType<typeof SessionPicker>>();
const prompt = ref<HTMLTextAreaElement>(), caret = ref(0), suggest = ref(false), composing = ref(false), candidate = ref(0);
const settings = ref<HTMLDialogElement>(), settingsTarget = ref<HTMLElement>();
defineExpose({ openSettings: () => settings.value?.showModal(), focus: () => { const el=prompt.value; if(el){el.focus();el.setSelectionRange(el.value.length,el.value.length);} } });
const trigger = computed(() => skillTrigger(draft.value?.text || '', caret.value));
const candidates = computed(() => trigger.value && !loading.value ? matchingSkills(catalog.value?.skills.filter(s => s.enabled) || [], trigger.value.query).slice(0, 8) : []);
const suggestionsOpen = computed(() => suggest.value && !composing.value && !!trigger.value && candidates.value.length > 0);
const sessionToken = computed(() => sessionTrigger(draft.value?.text || '', caret.value));
const sessionQuery = computed(() => suggest.value && !composing.value && current.value ? sessionToken.value?.query ?? null : null);
const { hits: sessionCandidates, pending: sessionsPending, warning: sessionWarning, error: sessionError } = useSessionSearch(store, () => sessionQuery.value, () => store.state.currentId, () => current.value?.cwd);
const sessionSuggestionsOpen = computed(() => sessionQuery.value !== null);
function trackCaret() {
  const el = prompt.value;
  caret.value = el?.selectionStart || 0;
  suggest.value = !!el && el.selectionStart === el.selectionEnd;
  candidate.value = 0;
}
function edit(event: Event) { store.setText((event.target as HTMLTextAreaElement).value); trackCaret(); }
async function chooseSkill(skill: Skill) {
  const token = trigger.value; if (!token) return;
  store.toggleSkill(skill);
  await removeTrigger(token);
}
function chooseSession(hit: ThreadSearchHit) {
  const token = sessionToken.value;
  if (!token || !current.value) return;
  store.attachSessionReference(current.value.id, hit);
  void removeTrigger(token);
}
async function removeTrigger(token: { start: number; end: number }) {
  const text = draft.value?.text || '';
  suggest.value = false;
  store.setText(text.slice(0, token.start) + text.slice(token.end));
  await nextTick();
  prompt.value?.focus();
  prompt.value?.setSelectionRange(token.start, token.start);
  caret.value = token.start;
}
watch(() => current.value?.id, () => { suggest.value = false; candidate.value = 0; });
watch(sessionCandidates, (hits, before) => {
  const id = before[candidate.value]?.id;
  candidate.value = Math.max(0, hits.findIndex(hit => hit.id === id));
});
watch(candidate, () => void nextTick(() => {
  const prefix = sessionSuggestionsOpen.value ? 'session' : 'skill';
  if (!sessionSuggestionsOpen.value && !suggestionsOpen.value) return;
  viewerDocument().getElementById(prefix + '-candidate-' + candidate.value)?.scrollIntoView({ block: 'nearest' });
}));
const loading = computed(() => !current.value || (store.state.hydrating || draft.value?.loading) && (!draft.value?.catalog.models.length || !draft.value?.catalog.modes.length));
const catalog = computed(() => draft.value?.catalog);
const desired = computed(() => draft.value?.switching || draft.value?.desired || current.value?.settings);
const models = computed(() => {
  const list = (catalog.value?.models || []).map(m => ({ value: m.model, label: m.displayName, disabled: !!current.value?.contextManagement && m.supportsExperimentalContext !== true, unsupported: m.supportsExperimentalContext === false }));
  if (desired.value?.model && !list.some(m => m.value === desired.value!.model)) list.unshift({ value: desired.value.model, label: desired.value.model + '（当前配置）', disabled: !!current.value?.contextManagement, unsupported: false });
  return list;
});
const model = computed(() => catalog.value?.models.find(m => m.model === desired.value?.model));
const supportsServiceTier = computed(() => model.value?.supportsServiceTier ?? (runtimeForModel(desired.value?.model) === 'codex'));
const serviceTiers = computed(() => model.value?.serviceTiers?.filter(tier => tier.id !== 'default') || []);
const serviceTier = computed(() => desired.value?.serviceTier || 'default');
const modelError = computed(() => catalog.value?.errors.load || catalog.value?.errors.models || catalog.value?.errors['models:'+runtimeForModel(desired.value?.model)]);
const restrictedPlan = computed(() => desired.value?.mode==='plan' && model.value?.goalsInPlan===false);
const modes = computed(() => (catalog.value?.modes || []).filter(m => modelSupportsMode(model.value, m.mode)));
const unavailable = computed(() => !!draft.value?.switching || loading.value || store.state.hydrating || !catalog.value?.models.length || !catalog.value?.modes.length);
const sendReason = computed(() => canSend.value ? active.value ? '保留当前执行；模型设置下轮生效' : props.mobile ? '发送消息' : 'Enter 发送 · Shift+Enter 换行' : draft.value?.retracting.size ? '正在撤回消息' : draft.value?.uncertain ? '提交状态尚未确认，请先核对会话' : draft.value?.readError || (store.state.authExpired ? '登录已过期，请重新打开 Viewer' : store.contextBlocked.value ? '请选择支持实验上下文管理的模型' : store.state.hydrating ? '正在同步会话' : draft.value?.uploading ? '正在上传附件' : draft.value?.uploads.length ? '请重试或移除未完成的附件' : draft.value?.sending ? '正在提交消息' : draft.value?.stopping ? '正在停止任务' : draft.value?.goalSaving ? '正在保存 Goal' : active.value && current.value?.capabilities?.steer===false ? '当前后端不支持执行中追加，请等待完成或先停止' : store.state.restarting || store.state.restartPending ? '正在重启后端' : '等待会话与配置准备完成'));
function change(field: 'model' | 'effort' | 'mode' | 'serviceTier', event: Event) {
  if (!desired.value) return;
  const value = (event.target as HTMLSelectElement).value;
  if (field === 'model') {
    const model=catalog.value?.models.find(m=>m.model===value);
    if (!model) return;
    const settings=settingsForModel(desired.value,model,store.modelPreset(store.state.currentId,value));
    if (!catalog.value?.modes.some(m=>m.mode===settings.mode)) settings.mode='default';
    void store.selectModel(settings);
    return;
  }
  const settings = { ...desired.value };
  if (field === 'effort') settings.effort = value || null;
  else if (field === 'serviceTier') settings.serviceTier = value;
  else settings.mode = catalog.value?.modes.some(m => m.mode === value) ? value : 'default';
  store.setSettings(settings);
}
function upload(event: Event) { const input = event.target as HTMLInputElement; void store.addFiles([...input.files || []]); input.value = ''; }
function transferredFiles(data: DataTransfer | null) {
  const list = [...data?.files || []];
  return list.length ? list : [...data?.items || []].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => !!file);
}
function paste(event: ClipboardEvent) { const list = transferredFiles(event.clipboardData); if (list.length) { event.preventDefault(); void store.addFiles(list); } }
function drop(event: DragEvent) { dragging.value = false; const list = transferredFiles(event.dataTransfer); if (list.length) { event.preventDefault(); void store.addFiles(list); } }
function dragover(event: DragEvent) { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); dragging.value = true; } }
function keydown(event: KeyboardEvent) {
  if (event.isComposing || composing.value || (event.key === 'Enter' && event.keyCode === 229)) return;
  if (sessionSuggestionsOpen.value) {
    const list = sessionCandidates.value;
    if (event.key === 'Escape') { event.preventDefault(); suggest.value = false; return; }
    if (list.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      candidate.value = (candidate.value + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      return;
    }
    if (list.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault();
      chooseSession(list[candidate.value] || list[0]!);
      return;
    }
    if (event.key === 'Tab') suggest.value = false;
  }
  if (suggestionsOpen.value) {
    if (event.key === 'Escape') { event.preventDefault(); suggest.value = false; return; }
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); candidate.value = (candidate.value + (event.key === 'ArrowDown' ? 1 : -1) + candidates.value.length) % candidates.value.length; return; }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void chooseSkill(candidates.value[candidate.value] || candidates.value[0]!); return; }
    if (event.key === 'Tab') suggest.value = false;
  }
  if (!props.mobile && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.value?.requestSubmit(); }
}
</script>

<template>
  <dialog v-if="mobile" id="mobile-settings" ref="settings" class="workspace-dialog mobile-action-sheet" aria-labelledby="mobile-settings-title"><header class="dialog-header"><h2 id="mobile-settings-title">会话设置</h2><button type="button" class="quiet" aria-label="关闭会话设置" @click="settings?.close()">完成</button></header><div ref="settingsTarget" class="dialog-body"></div><footer class="dialog-footer">设置从下一轮消息生效</footer></dialog>
  <p v-if="current?.readOnly" class="runtime-recovery" role="status">旧版 Antigravity 会话仅供查看。请新建会话继续，历史记录已保留。</p>
  <form v-else id="composer" ref="form" :hidden="!current" :class="{ drag: dragging }" @submit.prevent="store.send()" @dragover="dragover" @dragleave="dragging = false" @drop="drop">
    <AutoReviewRecovery v-if="current?.autoReviewFailure" :key="current.id+current.autoReviewFailure.id"/>
    <Teleport :to="settingsTarget || 'body'" :disabled="!mobile || !settingsTarget"><div class="controls">
      <label>模型 <select id="model" aria-label="模型" :disabled="unavailable" :value="loading ? '' : desired?.model" :title="models.find(m => m.value === desired?.model)?.label || ''" @change="change('model', $event)">
        <option v-if="loading" value="">{{ current ? '正在加载…' : '请先选择项目' }}</option><option v-else-if="!models.length" value="">暂无可用选项</option><template v-else><option v-for="m in models" :key="m.value" :value="m.value" :disabled="m.disabled">{{ m.label }}{{ m.disabled ? m.unsupported ? '（不支持实验上下文）' : '（能力未确认）' : '' }}</option></template>
      </select></label>
      <label>思考 <select id="effort" aria-label="思考强度" :disabled="unavailable" :value="loading ? '' : desired?.effort || ''" :title="desired?.effort || '默认'" @change="change('effort', $event)">
        <option v-if="loading" value="">{{ current ? '正在加载…' : '请先选择项目' }}</option><template v-else><option value="">默认</option><option v-if="desired?.effort && !model?.supportedReasoningEfforts.some(e => e.reasoningEffort === desired?.effort)" :value="desired.effort">{{ desired.effort }}（当前配置）</option><option v-for="e in model?.supportedReasoningEfforts || []" :key="e.reasoningEffort" :value="e.reasoningEffort">{{ e.reasoningEffort }}</option></template>
      </select></label>
      <label v-if="supportsServiceTier">速度 <select id="service-tier" aria-label="速度" :disabled="unavailable" :value="serviceTier" :title="(serviceTiers.find(tier => tier.id === serviceTier)?.description || '标准速度') + ' · 下一轮消息生效'" @change="change('serviceTier', $event)">
        <option value="default">标准</option><option v-if="serviceTier !== 'default' && !serviceTiers.some(tier => tier.id === serviceTier)" :value="serviceTier">{{ ['priority', 'fast'].includes(serviceTier) ? 'Fast' : serviceTier }}（当前配置）</option><option v-for="tier in serviceTiers" :key="tier.id" :value="tier.id" :title="tier.description">{{ tier.name }}</option>
      </select></label>
      <label>模式 <select id="mode" aria-label="模式" :disabled="unavailable" :value="loading ? '' : desired?.mode || 'default'" :title="modeLabel(desired?.mode, true, catalog?.modes)" @change="change('mode', $event)">
        <option v-if="loading" value="">{{ current ? '正在加载…' : '请先选择项目' }}</option><option v-else-if="!catalog?.modes.length" value="">暂无可用选项</option><template v-else><option v-for="m in modes" :key="m.mode" :value="m.mode">{{ modeLabel(m.mode, true, catalog?.modes) }}</option></template>
      </select></label>
      <PermissionSelect v-if="current && !loading && viewerRoot()===viewerDocument().body" :key="current.hybrid?.activeSessionId || current.id" />
      <button v-if="!mobile && current?.capabilities?.skills!==false" id="skills-button" type="button" class="quiet" :disabled="loading" :title="catalog?.errors.skills || '选择与管理 Skills'" @click="emit('skills')">Skills</button>
      <button v-if="!mobile && current?.capabilities?.goals!==false" id="goal-button" type="button" class="quiet" :disabled="loading || draft?.goalSaving || store.state.connection !== '已连接'" @click="goalPanel?.show()">Goal</button>
    </div>
    <p v-if="draft?.switching" class="subtle" role="status">正在准备目标后端，可继续输入。</p>
    <p v-if="!loading && modelError" class="subtle" role="status">模型目录未完整加载，暂时无法确认部分模型能力。<button type="button" class="quiet" @click="store.loadControls()">重新加载模型</button></p>
    <p v-if="restrictedPlan" id="plan-mode-note" class="subtle" role="status">Plan 从下一轮发送生效：只读调查和规划，工具禁用网络；MCP、子代理和 Goal 续跑暂停。切回普通模式后可执行。</p></Teleport>
    <GoalPanel v-if="current?.capabilities?.goals!==false" ref="goalPanel" />
    <div v-if="draft?.uncertain" class="runtime-recovery" role="alert"><p>{{ current?.runtimeError || '上次执行结果未知，未自动重发。' }}</p><template v-if="current?.hybrid?.unknownGoalDelivery"><span>请核对原会话中的 Goal 交接历史。</span><button type="button" @click="store.recoverExecution(undefined,undefined,'received').catch(store.report)">已送达，继续使用</button><button type="button" @click="store.recoverExecution(undefined,undefined,'missing').catch(store.report)">未送达，下次补发</button></template><button v-else type="button" class="quiet" :disabled="loading || draft.sending" @click="store.recoverExecution().catch(store.report)">确认未知结果并恢复</button></div>
    <div id="selected-skills"><button v-for="s in draft?.skills || []" :key="s.path" type="button" class="skill-chip" @click="store.toggleSkill(s, false)">${{ s.name }} ×</button></div>
    <details v-if="draft?.queued.length" id="queued-inputs" open>
      <summary>待接收消息 · {{ draft.queued.length }}</summary>
      <div v-for="q in draft.queued" :key="q.id" class="queued-input">
        <span class="subtle">{{ queuedStatus(q) }}</span>
        <pre>{{ q.text }}</pre><span v-for="s in q.skills" :key="s.path">${{ s.name }} </span>
        <ReferenceCard v-for="r in q.references || []" :key="r.id" :reference="r" />
        <template v-for="a in q.attachments" :key="a.id">
          <button v-if="store.crossOrigin" type="button" class="quiet" @click="downloadAttachment(a.id)">{{ a.name }}</button>
          <a v-else :href="store.apiUrl('/attachments/' + a.id)" target="_blank" rel="noopener">{{ a.name }} </a>
        </template>
        <template v-if="canRetract">
          <button type="button" class="quiet" :disabled="retractDisabled" title="直接撤回此消息，不产生任何副作用" @click="store.retractQueued(q.id)">撤回</button>
          <button type="button" class="quiet" :disabled="retractDisabled" title="撤回此消息并将内容放回输入框" @click="store.retractQueued(q.id, { restoreDraft: true })">撤回并编辑</button>
        </template>
        <template v-else-if="!isQueuedTurnRunning(q)">
          <button type="button" class="quiet" :disabled="draft.sending || draft.stopping || draft.uncertain" title="只移除此提示，不会撤回或重新发送消息" @click="store.dismissQueued(q.id)">清除此提示</button>
          <button type="button" class="quiet" :disabled="draft.sending || draft.stopping || draft.uncertain" @click="store.dismissQueued(q.id, { restoreDraft: true })">放回输入框</button>
        </template>
      </div>
    </details>
    <div id="attachments"><span v-if="draft?.attachments.length || draft?.uploads.length" class="subtle">附件发送到：{{ store.hostName || '当前会话所在电脑' }}</span><span v-for="a in draft?.attachments || []" :key="a.id" class="attachment"><img v-if="a.mime.startsWith('image/')" :crossorigin="store.crossOrigin ? 'anonymous' : undefined" :src="store.apiUrl('/attachments/' + a.id)" :alt="a.name">{{ a.name }}<button type="button" class="quiet" :aria-label="'移除附件 ' + a.name" @click="store.removeAttachment(a.id)">×</button></span><span v-for="upload in draft?.uploads || []" :key="upload.id" class="attachment" :data-upload-id="upload.id"><span>{{ upload.file.name }} <small role="status">{{ { pending: '等待上传', uploading: '正在上传', failed: '上传失败', unknown: '上传结果未知' }[upload.status] }}</small><small v-if="upload.error" role="alert"> · {{ upload.error }}</small></span><button v-if="upload.status === 'failed' || upload.status === 'unknown'" type="button" class="quiet" :aria-label="'重新上传 ' + upload.file.name" @click="store.retryUpload(upload.id)">重新上传</button><button type="button" class="quiet" :disabled="upload.status === 'uploading'" :aria-label="'移除待上传附件 ' + upload.file.name" @click="store.removeUpload(upload.id)">×</button></span></div>
    <div v-if="draft?.references.length" class="draft-references">
      <ReferenceCard v-for="r in draft.references" :key="r.id" :reference="r" removable @remove="store.removeReference(r.id)" @remove-entry="store.removeReferenceEntry(r.id, $event)" />
    </div>
    <div class="prompt-area"><div v-if="suggestionsOpen" id="skill-suggestions" class="skill-suggestions"><div id="skill-candidates" role="listbox" aria-label="匹配的技能"><div v-for="(s, i) in candidates" :id="'skill-candidate-' + i" :key="s.path" role="option" :aria-selected="candidate === i" :class="{ highlighted: candidate === i }" @pointerdown.prevent="chooseSkill(s)"><strong>{{ s.name }} <small v-if="draft?.skills.some(v => v.path === s.path)">已选</small></strong><span>{{ s.description }}</span><small v-if="candidates.filter(other => other.name === s.name).length > 1">{{ s.path }}</small></div></div><button type="button" class="quiet" @pointerdown.prevent @click="suggest = false; emit('skills', trigger?.query)">在技能窗口中搜索全部匹配 →</button></div>
    <div v-if="sessionSuggestionsOpen" class="session-suggestions">
      <p v-if="sessionWarning || sessionError" class="session-picker-status subtle" role="status">{{ sessionWarning || '跨项目搜索暂不可用' }}</p>
      <div v-if="sessionCandidates.length" id="session-candidates" class="session-candidate-list" role="listbox" aria-label="匹配的会话">
        <div v-for="(hit, i) in sessionCandidates" :id="'session-candidate-' + i" :key="hit.id" role="option"
          class="session-picker-option" :class="{ highlighted: candidate === i }" :aria-selected="candidate === i"
          @mousedown.prevent @click="chooseSession(hit)">
          <span class="session-hit-title" :title="hit.title">{{ hit.title }}</span>
          <span class="session-hit-meta">
            <span class="session-hit-directory" :title="hit.cwd">{{ shortDirectory(hit.cwd) }}</span>
            <span class="reference-badge">{{ sessionRuntimeLabel(hit.runtimeId) }}</span>
            <span class="session-hit-time">{{ relativeSessionTime(hit.updatedAt) }}</span>
          </span>
        </div>
      </div>
      <p v-else-if="!sessionWarning && !sessionError" class="session-picker-status subtle" role="status">{{ sessionsPending ? '正在搜索…' : '没有匹配的会话' }}</p>
    </div>
    <label class="sr-only" for="prompt">消息</label><textarea id="prompt" ref="prompt" :value="draft?.text || ''" rows="3" :placeholder="mobile ? '发送消息，继续这项任务…' : '描述任务，输入 $ 查找技能、@ 引用会话，或粘贴文件…'" :aria-controls="sessionSuggestionsOpen && sessionCandidates.length ? 'session-candidates' : suggestionsOpen ? 'skill-candidates' : undefined" :aria-activedescendant="sessionSuggestionsOpen && sessionCandidates[candidate] ? 'session-candidate-' + candidate : suggestionsOpen ? 'skill-candidate-' + candidate : undefined" aria-autocomplete="list" @input="edit" @click="trackCaret" @keyup.left="trackCaret" @keyup.right="trackCaret" @keyup.home="trackCaret" @keyup.end="trackCaret" @compositionstart="composing = true" @compositionend="composing = false; trackCaret()" @blur="suggest = false" @keydown="keydown" @paste="paste"></textarea></div>
    <div class="composer-actions"><button id="attach" type="button" class="quiet" title="添加附件" @click="files?.click()">＋ 附件</button><input id="files" ref="files" type="file" multiple hidden @change="upload">
      <button type="button" class="quiet" :disabled="!current" @click="sessionPicker?.show()">＋ 引用</button>
      <span id="hint" :class="{ running: active && !approvals.length }">{{ draft?.retracting.size ? '正在撤回…' : draft?.stopping ? '正在停止…' : draft?.sending ? '正在提交…' : draft?.uploading ? '正在上传…' : active ? approvals.length ? '等待审批 / 回答；可追加消息或打断' : mobile ? '正在执行，可追加消息' : 'Enter 排队追加 · Shift+Enter 换行' : mobile ? '' : 'Enter 发送 · Shift+Enter 换行' }}</span>
      <button id="stop" type="button" class="quiet" :hidden="!active && current?.goal?.status !== 'active'" :disabled="draft?.sending || draft?.stopping || draft?.goalSaving || draft?.uncertain || !!draft?.retracting.size" :title="current?.goal?.status === 'active' ? '暂停 Goal 并停止当前轮次' : '停止当前轮次'" @click="store.interrupt()">■ 停止</button>
      <button v-if="active && (!mobile || draft?.queued.length || draft?.text.trim() || draft?.attachments.length || draft?.references.length)" id="send-interrupt" type="button" class="quiet" :disabled="!canSend || store.contextBlocked.value || (!draft?.queued.length && !draft?.text.trim() && !draft?.attachments.length && !draft?.references.length)" title="停止当前任务，将全部待接收消息和输入框内容按顺序一起发送" @click="store.send('interrupt')">{{ draft?.queued.length ? '打断并发送全部' : '打断并发送' }}</button>
      <button id="send" type="submit" :disabled="!canSend" :title="sendReason">{{ active ? '排队追加 ↑' : draft?.queued.length ? '发送全部 ↑' : '发送 ↑' }}</button>
    </div>
  </form>
  <SessionPicker ref="sessionPicker" :mobile="mobile" />
</template>
<style scoped>
.attachment button { flex-shrink: 0; white-space: nowrap; }
</style>
