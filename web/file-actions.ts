import type { InjectionKey } from 'vue';

export type FileActions = {
  mobile?: boolean;
  downloadUrl?: (threadId: string, target: string) => string;
  downloadFile?: (threadId: string, target: string) => Promise<void>;
  openLocalFile?(threadId: string, target: string, reveal?: boolean): Promise<unknown>;
  copyWindowsPath?(threadId: string, target: string): Promise<void>;
  sendFile?(threadId: string, target: string): Promise<void>;
};
export const fileActionsKey: InjectionKey<FileActions> = Symbol('viewer-file-actions');
