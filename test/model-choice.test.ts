import assert from 'node:assert/strict';
import test from 'node:test';
import { settingsForModel } from '../web/model-choice.ts';

test('map effort and speed to advertised tiers and restore a remembered preference',()=>{
  const previous={model:'source',effort:'xhigh',mode:'default' as const,serviceTier:'priority'};
  const model={model:'antigravity/test',displayName:'test',defaultReasoningEffort:'low',supportedReasoningEfforts:['low','high'].map(reasoningEffort=>({reasoningEffort}))};
  assert.deepEqual(settingsForModel(previous,model),{model:model.model,effort:'high',mode:'default'});
  const target={...model,model:'target',serviceTiers:[{id:'fast',name:'Fast',description:''}]};
  assert.equal(settingsForModel(previous,target).serviceTier,'fast');
  assert.equal(settingsForModel(previous,{...target,supportsServiceTier:false}).serviceTier,undefined);
  assert.equal(settingsForModel(previous,{...target,model:model.model,supportsServiceTier:true}).serviceTier,'fast');
  assert.equal(settingsForModel(previous,{...target,serviceTiers:[]}).serviceTier,'default');
  assert.equal(settingsForModel(previous,target,{...previous,effort:'low'}).effort,'low');
});
