<script setup lang="ts">
import {onMounted,ref,watch} from 'vue';
import {useViewer} from '../store.ts';
const store=useViewer(),choice=ref<'official'|'config'>('official'),saved=ref<'official'|'config'>('official'),busy=ref(true),error=ref('');
function sync(r:{followOfficialDefault:boolean}){choice.value=saved.value=r.followOfficialDefault?'official':'config';}
async function load(){busy.value=true;error.value='';try{sync(await store.readDefaultModelPolicy());}catch(e){error.value=String(e);}finally{busy.value=false;}}
async function change(){busy.value=true;error.value='';try{sync(await store.saveDefaultModelPolicy(choice.value==='official'));}catch(e){choice.value=saved.value;error.value=String(e);}finally{busy.value=false;}}
onMounted(load);watch(()=>store.state.modelPolicyRevision,()=>{if(!busy.value)void load();});
</script>
<template>
  <label>Codex 默认模型 <select v-model="choice" aria-label="Codex 默认模型" :disabled="busy" @change="change"><option value="official">跟随官方默认（默认）</option><option value="config">跟随 config.toml</option></select></label>
  <p v-if="error" role="alert">{{ error }}</p>
</template>
