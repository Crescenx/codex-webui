import type { DeepReadonly } from 'vue';
import { modelSupportsMode, type Model, type Settings } from '../shared/protocol.ts';
import { runtimeForModel } from '../shared/runtime.ts';

const effortLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const speedLevels = ['default', 'priority', 'ultrafast'];

function closest(wanted: string, supported: string[], levels: string[], fallback: string | null) {
  if (supported.includes(wanted)) return wanted;
  const rank = levels.indexOf(wanted);
  if (rank < 0) return fallback;
  // In a tie choose the lower tier, independent of the catalog's display order.
  const available = levels.filter(level => supported.includes(level));
  return available.reduce<string | null>((best, level) =>
    best === null || Math.abs(levels.indexOf(level) - rank) < Math.abs(levels.indexOf(best) - rank) ? level : best, null) ?? fallback;
}

export function settingsForModel(previous: Settings, model: DeepReadonly<Model>, saved?: Settings): Settings {
  const preference = saved ?? previous;
  const efforts = model.supportedReasoningEfforts.map(e => e.reasoningEffort);
  const effort = preference.effort === null ? null : closest(preference.effort, efforts, effortLevels,
    efforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : null);
  const mode = !modelSupportsMode(model, preference.mode) ? 'default' : preference.mode;
  const result: Settings = { model: model.model, effort, mode };
  if (model.supportsServiceTier ?? (runtimeForModel(model.model) === 'codex')) {
    const tiers = model.serviceTiers?.map(tier => tier.id) ?? [];
    const normalize = (tier: string) => tier === 'fast' ? 'priority' : tier;
    const wanted = preference.serviceTier;
    if (wanted && tiers.includes(wanted)) result.serviceTier = wanted;
    else if (wanted) {
      const speed = closest(normalize(wanted), ['default', ...tiers.map(normalize)], speedLevels, 'default');
      result.serviceTier = tiers.find(tier => normalize(tier) === speed) ?? 'default';
    } else result.serviceTier = model.defaultServiceTier ?? 'default';
  }
  return result;
}
