<script setup lang="ts">
import {onMounted,ref,watch} from 'vue';
import {useViewer} from '../store.ts';
const store=useViewer(),mode=ref<'auto'|'manual'>('auto'),saved=ref<'auto'|'manual'>('auto'),network=ref('on'),savedNetwork=ref(true),busy=ref(true),error=ref('');
function sync(r:{mode:'auto'|'manual';networkAccess:boolean}){mode.value=saved.value=r.mode;network.value=r.networkAccess?'on':'off';savedNetwork.value=r.networkAccess;}
async function load(){busy.value=true;error.value='';try{sync(await store.readDefaultPermissions());}catch(e){error.value=String(e);}finally{busy.value=false;}}
async function change(patch:{mode?:'auto'|'manual';networkAccess?:boolean}){busy.value=true;error.value='';try{sync(await store.saveDefaultPermissions(patch));}catch(e){mode.value=saved.value;network.value=savedNetwork.value?'on':'off';error.value=String(e);}finally{busy.value=false;}}
onMounted(load);watch(()=>store.state.permissionRevision,()=>{if(!busy.value)void load();});
</script>
<template>
  <label>默认审批 <select v-model="mode" aria-label="默认审批" :disabled="busy" @change="change({mode})"><option value="auto">Auto review · 自动审批</option><option value="manual">人工审批</option></select></label>
  <label>默认沙盒联网 <select v-model="network" aria-label="默认沙盒联网" :disabled="busy" @change="change({networkAccess:network==='on'})"><option value="on">允许联网（默认）</option><option value="off">禁止联网</option></select></label>
  <p v-if="error" role="alert">{{ error }}</p>
</template>
