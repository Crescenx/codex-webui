<script setup lang="ts">
import { ref } from 'vue';
import { viewerWindow } from '../environment.ts';
import type { FleetNavigation } from '../fleet.ts';

const props = defineProps<{ fleet: FleetNavigation; mobile: boolean }>();
const dialog = ref<HTMLDialogElement>();
const origin = ref(''), name = ref(''), allowOffline = ref(false), config = ref('');
const busy = ref(false), message = ref(''), error = ref(''), failed = ref<{ origin: string; error: string }[]>([]);

async function run(action: () => void | Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  message.value = ''; error.value = ''; failed.value = [];
  try { await action(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { busy.value = false; }
}
function add() {
  return run(async () => {
    const host = await props.fleet.addNode(origin.value, name.value, { allowOffline: allowOffline.value });
    message.value = host.online ? '已添加 ' + host.name : '已离线保存 ' + host.name;
    origin.value = ''; name.value = ''; allowOffline.value = false;
  });
}
function importConfig() {
  return run(async () => {
    const result = await props.fleet.importNodes(config.value);
    message.value = `已添加 ${result.added} 台，跳过 ${result.skipped} 台，失败 ${result.failed.length} 台。`;
    failed.value = result.failed;
  });
}
function exportConfig() {
  return run(async () => {
    config.value = props.fleet.exportNodes();
    const clipboard = viewerWindow().navigator.clipboard;
    if (!clipboard) { message.value = '节点列表已填入文本框，可以手动复制。'; return; }
    await clipboard.writeText(config.value);
    message.value = '节点列表已复制。';
  });
}
function restoreDefaults() {
  return run(async () => {
    const result = await props.fleet.restoreDefaultNodes();
    message.value = result.added ? `已载入 ${result.added} 台默认电脑。` : '默认电脑已全部在列表中。';
  });
}
defineExpose({ show: () => dialog.value?.showModal() });
</script>

<template>
  <dialog id="nodes-dialog" ref="dialog" class="workspace-dialog" aria-labelledby="nodes-title">
    <header class="dialog-header">
      <h2 id="nodes-title">管理电脑</h2>
      <button type="button" class="quiet" autofocus @click="dialog?.close()">关闭</button>
    </header>
    <div class="dialog-body nodes-body">
      <ul v-if="fleet.nodes.length" class="nodes-list" aria-label="已配置的电脑">
        <li v-for="node in fleet.nodes" :key="node.info.id">
          <div class="node-meta">
            <strong>{{ node.info.name }}</strong>
            <span v-if="node.direct" class="host-badge">直连</span>
            <span v-if="node.info.id === fleet.boundLocalId.value" class="host-badge">当前电脑</span>
            <span class="subtle">{{ node.store.state.connection }}</span>
          </div>
          <div class="subtle">{{ node.info.origin || '当前入口' }}</div>
          <p v-if="node.info.error" class="node-error" role="status">{{ node.info.error }}</p>
          <div class="node-actions">
            <button type="button" class="quiet" :disabled="busy" @click="run(async () => { await fleet.reconnect(node.info.id); })">重连</button>
            <button v-if="!mobile && fleet.standalone.value" type="button" class="quiet" :disabled="busy" @click="run(() => fleet.setBoundLocalHost(node.info.id === fleet.boundLocalId.value ? '' : node.info.id))">{{ node.info.id === fleet.boundLocalId.value ? '解除当前电脑绑定' : '设为当前电脑' }}</button>
            <button v-if="node.direct" type="button" class="quiet" :disabled="busy" @click="run(() => fleet.removeNode(node.info.id))">移除</button>
          </div>
        </li>
      </ul>
      <form class="node-add" @submit.prevent="add">
        <h3>添加执行电脑</h3>
        <label>节点地址<input v-model="origin" type="url" placeholder="https://pc.tailxxxx.ts.net" required></label>
        <label>名称（可选）<input v-model="name" type="text"></label>
        <label class="node-offline"><input v-model="allowOffline" type="checkbox"> 离线时仍保存</label>
        <div class="node-actions">
          <button type="submit" class="primary" :disabled="busy">连接并添加</button>
          <button v-if="fleet.hasDefaultNodes" type="button" class="quiet" :disabled="busy" @click="restoreDefaults">载入默认电脑</button>
        </div>
      </form>
      <details class="node-config">
        <summary>导入 / 导出节点列表</summary>
        <textarea v-model="config" aria-label="节点列表" rows="5" placeholder="粘贴节点 JSON 或电脑地址，每行一个"></textarea>
        <div class="node-actions">
          <button type="button" class="quiet" :disabled="busy" @click="exportConfig">导出当前列表（复制）</button>
          <button type="button" class="quiet" :disabled="busy" @click="importConfig">导入节点</button>
        </div>
      </details>
      <p v-if="busy || message" role="status">{{ busy ? '正在处理…' : message }}</p>
      <p v-if="error" class="node-error" role="alert">{{ error }}</p>
      <ul v-if="failed.length" class="node-error">
        <li v-for="failure in failed" :key="failure.origin">{{ failure.origin }} · {{ failure.error }}</li>
      </ul>
    </div>
  </dialog>
</template>
