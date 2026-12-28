import type { ColumnMappingItem, UploadDTO, UploadSheetDTO } from '../types/api.ts';

const DB_NAME = 'marsforce_local_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'uploads';
const MAX_CACHED_FILE_BYTES = 15 * 1024 * 1024; // 15 MB per file in IndexedDB

export interface CachedUploadEntry {
  uploadId: string;
  upload: UploadDTO;
  sheets: UploadSheetDTO[];
  autoMappings?: ColumnMappingItem[];
  fileName: string;
  mimeType: string;
  fileBlob?: Blob;
  cachedAt: number;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'uploadId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveUploadToLocalCache(params: {
  upload: UploadDTO;
  sheets: UploadSheetDTO[];
  autoMappings?: ColumnMappingItem[];
  file?: File;
}): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;

  const entry: CachedUploadEntry = {
    uploadId: params.upload.id,
    upload: params.upload,
    sheets: params.sheets,
    autoMappings: params.autoMappings,
    fileName: params.upload.original_filename,
    mimeType: params.upload.mime_type || 'application/octet-stream',
    fileBlob: params.file && params.file.size <= MAX_CACHED_FILE_BYTES ? params.file : undefined,
    cachedAt: Date.now(),
  };

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    } finally {
      db.close();
    }
  });
}

export async function getUploadFromLocalCache(uploadId: string): Promise<CachedUploadEntry | null> {
  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(uploadId);
      req.onsuccess = () => resolve((req.result as CachedUploadEntry | undefined) || null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function removeUploadFromLocalCache(uploadId: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(uploadId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    } finally {
      db.close();
    }
  });
}
