export type FileTransferState = 'preparing' | 'transferring' | 'completed' | 'failed' | 'unknown';
export type SendFileRequest = { threadId: string; target: string; destinationHostId: string; directory?: string; operationId: string };
export type FileTransfer = {
  id: string; state: FileTransferState; sourceHostId: string; destinationHostId: string; destinationHostName: string;
  sourcePath: string; sourceName: string; size: number; transferredBytes: number;
  directory?: string; destinationPath?: string; destinationName?: string; sha256?: string; error?: string;
  createdAt: string; updatedAt: string;
};
