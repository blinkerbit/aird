// The kept transfer engine, for the sections that move files (Files, Share):
// load it with loadTransfers(), and show `transfers` wherever transfers show.
export { applyTransferStrategy, loadTransfers, maxFileSize, saveFile } from './engine';
export type { CipherSource, DecipherRead, DecryptedDownload, DecryptedResult, EncryptedUpload, TransferEngine, TransferOutcome, UploadItem } from './engine';
export { copyToOneDrive, oneDriveFolder, oneDrivePending, resumeOneDrive } from './onedrive';
export type { OneDriveCopy, OneDriveItem, OneDriveProgress } from './onedrive';
export {
  activeTransfers,
  cancelTransfer,
  clearFinished,
  describeTransfer,
  onTransferSettled,
  resetTransfersForTests,
  retryTransfer,
  tracker,
  transfers,
  transfersWantOpen,
} from './tracker';
export type { Transfer, TransferDirection, TransferStatus } from './tracker';
