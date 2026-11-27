import { readHubModeInstructions } from './modes.ts';

export { DEFAULT_COMMANDER_PROMPT_FILE } from './modes.ts';

export function readCommanderInstructions(dataDir: string): Promise<string> {
  return readHubModeInstructions(dataDir, 'commander');
}
