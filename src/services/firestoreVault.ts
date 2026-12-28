import {
  collection,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import * as XLSX from 'xlsx';
import { apiRequest } from '../api/client.ts';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase.ts';
import type { UploadDTO, UploadSheetDTO } from '../types/api.ts';

export interface VaultUploadRecord {
  id: string;
  uploadId: string;
  ownerUid: string;
  originalFilename: string;
  fileExtension: '.xlsx' | '.xls' | '.csv';
  fileSizeBytes: number;
  fileSha256: string;
  detectedEncoding: string;
  totalRows: number;
  sheetCount: number;
  chunkCount: number;
  localStatus: string;
  isArchived: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface FirestoreCollectionCounts {
  uploads: number;
  exports: number;
  mappingTemplates: number;
  categoryRules: number;
  geoDictionaries: number;
  settings: number;
  auditLogs: number;
}

export interface FullSyncSummary {
  uploadsSynced: number;
  cleanRecordsSynced: number;
  exportsSynced: number;
  templatesSynced: number;
  rulesSynced: number;
  dictionariesSynced: number;
  settingsSynced: number;
  auditLogsSynced: number;
}

interface BackupSheetPayload {
  sheetIndex: number;
  sheetName: string;
  rowCount: number;
  physicalRowCount: number;
  headerRowNumber: number;
  headers: string[];
  rows: Array<{ rowNumber: number; cells: Record<string, string> }>;
}

interface BackupPayloadResponse {
  upload: UploadDTO;
  checksumVerified: boolean;
  sheets: BackupSheetPayload[];
}

interface CleanRecordsPayloadResponse {
  total: number;
  offset: number;
  limit: number;
  items: Array<{
    id: string;
    row_number: number;
    area: string | null;
    street_group: string | null;
    full_name: string | null;
    phone_display: string | null;
    consumer_id: string | null;
    city: string | null;
    pin_code: string | null;
    status: string;
    overall_confidence: number | string;
  }>;
}

interface SyncSnapshotResponse {
  mappingTemplates: Array<{
    id: string;
    name: string;
    description: string | null;
    header_signature: string | null;
    mappings: unknown;
  }>;
  categoryRules: Array<{
    id: string;
    name: string;
    priority: number;
    category_type: string;
    category_value: string;
    conditions: unknown;
    is_active: boolean;
  }>;
  geoDictionaries: Array<{
    id: string;
    upload_id: string | null;
    level: string;
    parent_area: string | null;
    alias_label: string;
    canonical_label: string;
    group_type: string | null;
    is_approved: boolean;
  }>;
  exports: Array<{
    id: string;
    format: string;
    export_mode: string | null;
    filename: string;
    status: string;
    row_count: number | null;
    file_size_bytes: number | null;
    filters: Record<string, unknown> | null;
  }>;
  settings: Array<{
    key: string;
    value: unknown;
    description: string | null;
  }>;
  auditLogs: Array<{
    id: string;
    actor_role: string | null;
    action: string;
    resource_type: string;
    resource_id: string | null;
    metadata: Record<string, unknown> | null;
  }>;
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_\-]+$/;
const MAX_ROWS_PER_CHUNK = 80;
const MAX_CHUNK_BYTES = 450_000;
const MAX_CLEAN_RECORDS_PER_CHUNK = 60;
const textEncoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

function sanitizeDocId(rawId: string): string {
  const clean = String(rawId || '').replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
  if (!clean || !VALID_ID_REGEX.test(clean)) {
    throw new Error('Invalid document identifier for Firestore Backup Vault.');
  }
  return clean;
}

function sanitizeStr(value: unknown, maxLen: number, fallback = ''): string {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  return (text || fallback).slice(0, maxLen);
}

function normalizeExtension(ext: string): '.xlsx' | '.xls' | '.csv' {
  const lower = ext.toLowerCase();
  if (lower === '.xlsx' || lower === '.xls' || lower === '.csv') return lower;
  return '.xlsx';
}

function normalizeFormat(fmt: string): 'XLSX' | 'CSV' | 'ZIP' {
  const up = String(fmt || '').toUpperCase();
  if (up === 'CSV') return 'CSV';
  if (up === 'ZIP') return 'ZIP';
  return 'XLSX';
}

function safeJsonStr(value: unknown, maxLen: number, fallback = '{}'): string {
  try {
    const raw = JSON.stringify(value ?? JSON.parse(fallback));
    return raw.length <= maxLen ? raw : fallback;
  } catch {
    return fallback;
  }
}

function buildRowChunks(
  sheet: BackupSheetPayload
): Array<{
  chunkId: string;
  chunkIndex: number;
  rows: Array<{ rowNumber: number; cells: Record<string, string> }>;
}> {
  const chunks: Array<{
    chunkId: string;
    chunkIndex: number;
    rows: Array<{ rowNumber: number; cells: Record<string, string> }>;
  }> = [];
  let currentRows: Array<{ rowNumber: number; cells: Record<string, string> }> = [];
  let currentBytes = 0;
  let chunkIndex = 0;

  for (const row of sheet.rows) {
    const cleanCells: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.cells || {})) {
      const safeKey = sanitizeStr(k, 160);
      if (!safeKey) continue;
      cleanCells[safeKey] = sanitizeStr(v, 4000);
    }
    const cleanRow = {
      rowNumber: Math.max(1, Math.trunc(Number(row.rowNumber || 1))),
      cells: cleanCells,
    };
    const rowBytes = utf8ByteLength(JSON.stringify(cleanRow));

    if (
      currentRows.length > 0 &&
      (currentRows.length >= MAX_ROWS_PER_CHUNK || currentBytes + rowBytes > MAX_CHUNK_BYTES)
    ) {
      chunks.push({
        chunkId: sanitizeDocId(`s${sheet.sheetIndex}_c${chunkIndex}`),
        chunkIndex,
        rows: currentRows,
      });
      chunkIndex++;
      currentRows = [];
      currentBytes = 0;
    }

    currentRows.push(cleanRow);
    currentBytes += rowBytes;
  }

  if (currentRows.length > 0) {
    chunks.push({
      chunkId: sanitizeDocId(`s${sheet.sheetIndex}_c${chunkIndex}`),
      chunkIndex,
      rows: currentRows,
    });
  }

  return chunks;
}

async function parseBrowserFileToBackupSheets(
  file: File,
  serverSheets: UploadSheetDTO[]
): Promise<BackupSheetPayload[]> {
  const arrayBuffer = await file.arrayBuffer();
  const workbook = XLSX.read(new Uint8Array(arrayBuffer), {
    type: 'array',
    cellDates: false,
    raw: false,
  });

  const out: BackupSheetPayload[] = [];
  for (let i = 0; i < workbook.SheetNames.length; i++) {
    const wbSheetName = workbook.SheetNames[i];
    const ws = workbook.Sheets[wbSheetName];
    if (!ws) continue;

    const matchedServer = serverSheets.find(
      (s) => s.sheet_name === wbSheetName || s.sheet_index === out.length
    );
    const headerRowNum = Math.max(1, Number(matchedServer?.header_row_number || 1));

    const aoa = XLSX.utils.sheet_to_json<Array<string | number | boolean | null>>(ws, {
      header: 1,
      defval: '',
      blankrows: true,
    });
    if (aoa.length === 0) continue;

    const headerIdx = Math.min(Math.max(0, headerRowNum - 1), aoa.length - 1);
    const rawHeaders =
      matchedServer?.headers && matchedServer.headers.length > 0
        ? matchedServer.headers.map(String)
        : (aoa[headerIdx] || []).map((cell, cIdx) => {
            const label = String(cell ?? '').trim();
            return label || `Column_${cIdx + 1}`;
          });

    const headers = rawHeaders.length > 0 ? rawHeaders : ['Column_1'];
    const rows: Array<{ rowNumber: number; cells: Record<string, string> }> = [];
    let seq = 0;

    for (let r = headerIdx + 1; r < aoa.length; r++) {
      const line = aoa[r] || [];
      const hasAny = line.some((v) => String(v ?? '').trim().length > 0);
      if (!hasAny) continue;
      seq++;
      const cleanCells: Record<string, string> = {};
      for (let c = 0; c < headers.length; c++) {
        const val = String(line[c] ?? '');
        if (val !== '') {
          cleanCells[headers[c]] = val;
        }
      }
      rows.push({ rowNumber: seq, cells: cleanCells });
    }

    if (rows.length === 0 && aoa.length <= headerIdx + 1) continue;

    out.push({
      sheetIndex: out.length,
      sheetName: String(matchedServer?.sheet_name || wbSheetName),
      rowCount: rows.length,
      physicalRowCount: aoa.length,
      headerRowNumber: headerRowNum,
      headers,
      rows,
    });
  }

  return out;
}

async function writeUploadSnapshotToFirestore(params: {
  ownerUid: string;
  upload: UploadDTO;
  sheets: BackupSheetPayload[];
  checksumVerified: boolean;
  onProgress?: (label: string) => void;
}): Promise<{
  uploadDocId: string;
  sheetCount: number;
  chunkCount: number;
  checksumVerified: boolean;
}> {
  const { ownerUid, upload, sheets, checksumVerified, onProgress } = params;
  const uploadDocId = sanitizeDocId(upload.id);
  const allSheetChunks = sheets.map((s) => ({
    sheet: s,
    chunks: buildRowChunks(s),
  }));
  const totalChunks = allSheetChunks.reduce((sum, item) => sum + item.chunks.length, 0);

  const uploadPath = `uploads/${uploadDocId}`;
  const uploadRef = doc(db, 'uploads', uploadDocId);
  const sha = /^[a-f0-9]{64}$/.test(upload.file_sha256 || '')
    ? upload.file_sha256
    : '0'.repeat(64);

  const uploadDocBody = {
    uploadId: uploadDocId,
    ownerUid,
    originalFilename: sanitizeStr(upload.original_filename, 200, 'workbook.xlsx'),
    fileExtension: normalizeExtension(upload.file_extension || '.xlsx'),
    fileSizeBytes: Math.max(0, Math.min(210_000_000, Math.trunc(Number(upload.file_size_bytes || 0)))),
    fileSha256: sha,
    detectedEncoding: sanitizeStr(upload.detected_encoding || '', 32),
    totalRows: Math.max(0, Math.min(250_000, Math.trunc(Number(upload.total_rows || 0)))),
    sheetCount: Math.max(1, Math.min(100, sheets.length)),
    chunkCount: Math.max(0, Math.min(5000, totalChunks)),
    localStatus: sanitizeStr(upload.status, 40, 'READY_TO_MAP'),
    isArchived: false,
  };

  onProgress?.('Saving workbook metadata to Firestore...');
  let existingUploadSnap;
  try {
    existingUploadSnap = await getDoc(uploadRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, uploadPath);
  }

  try {
    if (!existingUploadSnap.exists()) {
      await setDoc(uploadRef, {
        ...uploadDocBody,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(uploadRef, {
        localStatus: uploadDocBody.localStatus,
        chunkCount: uploadDocBody.chunkCount,
        isArchived: false,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, uploadPath);
  }

  for (const { sheet } of allSheetChunks) {
    const sheetDocId = sanitizeDocId(`sheet_${sheet.sheetIndex}`);
    const sheetPath = `uploads/${uploadDocId}/sheets/${sheetDocId}`;
    const sheetRef = doc(db, 'uploads', uploadDocId, 'sheets', sheetDocId);
    const cleanHeaders = (sheet.headers.length > 0 ? sheet.headers : ['Column_1'])
      .slice(0, 500)
      .map((h, i) => sanitizeStr(h, 160, `Column_${i + 1}`));

    const sheetPayload = {
      uploadId: uploadDocId,
      ownerUid,
      sheetIndex: Math.max(0, Math.min(100, Math.trunc(sheet.sheetIndex))),
      sheetName: sanitizeStr(sheet.sheetName, 160, `Sheet${sheet.sheetIndex + 1}`),
      rowCount: Math.max(0, Math.min(250_000, Math.trunc(sheet.rowCount))),
      physicalRowCount: Math.max(0, Math.min(250_000, Math.trunc(sheet.physicalRowCount))),
      headerRowNumber: Math.max(1, Math.min(100, Math.trunc(sheet.headerRowNumber))),
      headers: cleanHeaders,
    };

    try {
      const existingSheet = await getDoc(sheetRef);
      if (!existingSheet.exists()) {
        await setDoc(sheetRef, {
          ...sheetPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(sheetRef, {
          headers: sheetPayload.headers,
          rowCount: sheetPayload.rowCount,
          physicalRowCount: sheetPayload.physicalRowCount,
          headerRowNumber: sheetPayload.headerRowNumber,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, sheetPath);
    }
  }

  const existingChunkIds = new Set<string>();
  const chunksColPath = `uploads/${uploadDocId}/rowChunks`;
  try {
    const existingChunksSnap = await getDocs(
      query(collection(db, 'uploads', uploadDocId, 'rowChunks'), where('ownerUid', '==', ownerUid))
    );
    existingChunksSnap.forEach((d) => existingChunkIds.add(d.id));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, chunksColPath);
  }

  let writtenChunks = 0;
  for (const { sheet, chunks } of allSheetChunks) {
    const safeSheetName = sanitizeStr(sheet.sheetName, 160, `Sheet${sheet.sheetIndex + 1}`);
    for (const chunk of chunks) {
      writtenChunks++;
      if (existingChunkIds.has(chunk.chunkId)) continue;
      onProgress?.(`Backing up rows to Firestore (${writtenChunks}/${totalChunks} chunks)...`);

      const chunkPath = `uploads/${uploadDocId}/rowChunks/${chunk.chunkId}`;
      const chunkRef = doc(db, 'uploads', uploadDocId, 'rowChunks', chunk.chunkId);
      try {
        await setDoc(chunkRef, {
          uploadId: uploadDocId,
          ownerUid,
          sheetIndex: Math.max(0, Math.min(100, Math.trunc(sheet.sheetIndex))),
          sheetName: safeSheetName,
          chunkIndex: Math.max(0, Math.min(5000, chunk.chunkIndex)),
          rowCount: chunk.rows.length,
          rows: chunk.rows,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, chunkPath);
      }
    }
  }

  return {
    uploadDocId,
    sheetCount: sheets.length,
    chunkCount: totalChunks,
    checksumVerified,
  };
}

export async function backupUploadFromBrowserFile(
  ownerUid: string,
  upload: UploadDTO,
  serverSheets: UploadSheetDTO[],
  file: File,
  onProgress?: (label: string) => void
): Promise<{
  uploadDocId: string;
  sheetCount: number;
  chunkCount: number;
  checksumVerified: boolean;
}> {
  if (!ownerUid) {
    throw new Error('Connect Google Backup to sync uploads to Cloud Firestore.');
  }
  onProgress?.(`Reading "${file.name}" directly for Cloud Firestore backup...`);
  const parsedSheets = await parseBrowserFileToBackupSheets(file, serverSheets);
  if (parsedSheets.length === 0) {
    throw new Error('No worksheets found to back up to Firestore.');
  }
  return writeUploadSnapshotToFirestore({
    ownerUid,
    upload,
    sheets: parsedSheets,
    checksumVerified: true,
    onProgress,
  });
}

export async function backupUploadToFirestore(
  ownerUid: string,
  uploadId: string,
  onProgress?: (label: string) => void
): Promise<{
  uploadDocId: string;
  sheetCount: number;
  chunkCount: number;
  checksumVerified: boolean;
}> {
  if (!ownerUid) {
    throw new Error('Connect Google Backup to sync uploads to Cloud Firestore.');
  }

  onProgress?.('Fetching full Excel/CSV sheets from workspace...');
  const payload = await apiRequest<BackupPayloadResponse>(
    `/api/v1/uploads/${uploadId}/backup-payload`
  );

  if (!payload.sheets || payload.sheets.length === 0) {
    throw new Error('No worksheets found to back up.');
  }

  return writeUploadSnapshotToFirestore({
    ownerUid,
    upload: payload.upload,
    sheets: payload.sheets,
    checksumVerified: payload.checksumVerified,
    onProgress,
  });
}

export async function backupCleanRecordsToFirestore(
  ownerUid: string,
  uploadId: string,
  onProgress?: (label: string) => void
): Promise<number> {
  if (!ownerUid) return 0;
  const uploadDocId = sanitizeDocId(uploadId);

  let offset = 0;
  const pageLimit = 1000;
  let totalSaved = 0;
  let chunkIndex = 0;

  while (true) {
    const res = await apiRequest<CleanRecordsPayloadResponse>(
      `/api/v1/uploads/${uploadId}/clean-records-payload?limit=${pageLimit}&offset=${offset}`
    );
    const items = res.items || [];
    if (items.length === 0) break;

    for (let i = 0; i < items.length; i += MAX_CLEAN_RECORDS_PER_CHUNK) {
      const slice = items.slice(i, i + MAX_CLEAN_RECORDS_PER_CHUNK).map((r) => ({
        id: sanitizeStr(r.id, 128, `r_${r.row_number}`),
        rowNumber: Math.max(1, Math.trunc(Number(r.row_number || 1))),
        area: sanitizeStr(r.area || '', 160),
        streetGroup: sanitizeStr(r.street_group || '', 200),
        fullName: sanitizeStr(r.full_name || '', 200),
        phoneDisplay: sanitizeStr(r.phone_display || '', 64),
        consumerId: sanitizeStr(r.consumer_id || '', 80),
        city: sanitizeStr(r.city || '', 120),
        pinCode: sanitizeStr(r.pin_code || '', 20),
        status: sanitizeStr(r.status || 'PROCESSED', 40),
        confidence: Number(r.overall_confidence ?? 0) || 0,
      }));

      const chunkId = sanitizeDocId(`cr_${chunkIndex}`);
      const chunkPath = `uploads/${uploadDocId}/cleanRecordChunks/${chunkId}`;
      const chunkRef = doc(db, 'uploads', uploadDocId, 'cleanRecordChunks', chunkId);

      onProgress?.(`Syncing structured records (${totalSaved + slice.length}/${res.total})...`);
      try {
        const existingSnap = await getDoc(chunkRef);
        if (!existingSnap.exists()) {
          await setDoc(chunkRef, {
            uploadId: uploadDocId,
            ownerUid,
            chunkIndex,
            recordCount: slice.length,
            records: slice,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await updateDoc(chunkRef, {
            recordCount: slice.length,
            records: slice,
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, chunkPath);
      }

      chunkIndex++;
      totalSaved += slice.length;
    }

    offset += items.length;
    if (offset >= res.total || items.length < pageLimit) break;
  }

  return totalSaved;
}

export async function syncWorkspaceSnapshotToFirestore(
  ownerUid: string,
  onProgress?: (label: string) => void
): Promise<Omit<FullSyncSummary, 'uploadsSynced' | 'cleanRecordsSynced'>> {
  if (!ownerUid) {
    throw new Error('Connect Google Backup to sync workspace databases to Firestore.');
  }

  onProgress?.('Fetching templates, rules, dictionaries, exports, settings, and audit logs...');
  const snap = await apiRequest<SyncSnapshotResponse>('/api/v1/settings/sync-snapshot');

  let exportsSynced = 0;
  for (const e of snap.exports || []) {
    const id = sanitizeDocId(e.id);
    const ref = doc(db, 'exports', id);
    const uploadId = sanitizeStr(String(e.filters?.uploadId || ''), 128);
    const body = {
      exportId: id,
      ownerUid,
      uploadId,
      filename: sanitizeStr(e.filename, 220, 'export.xlsx'),
      exportMode: sanitizeStr(e.export_mode || 'SINGLE_XLSX', 40),
      format: normalizeFormat(e.format),
      status: sanitizeStr(e.status || 'COMPLETED', 40),
      rowCount: Math.max(0, Math.min(500_000, Math.trunc(Number(e.row_count || 0)))),
      fileSizeBytes: Math.max(0, Math.min(500_000_000, Math.trunc(Number(e.file_size_bytes || 0)))),
    };
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, { ...body, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      } else {
        await updateDoc(ref, {
          status: body.status,
          rowCount: body.rowCount,
          fileSizeBytes: body.fileSizeBytes,
          updatedAt: serverTimestamp(),
        });
      }
      exportsSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `exports/${id}`);
    }
  }

  let templatesSynced = 0;
  for (const t of snap.mappingTemplates || []) {
    const id = sanitizeDocId(t.id);
    const ref = doc(db, 'mappingTemplates', id);
    const body = {
      templateId: id,
      ownerUid,
      name: sanitizeStr(t.name, 160, 'Template'),
      description: sanitizeStr(t.description || '', 400),
      headerSignature: sanitizeStr(t.header_signature || '', 128),
      mappingsJson: safeJsonStr(t.mappings, 32000, '[]'),
    };
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, { ...body, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      } else {
        await updateDoc(ref, {
          name: body.name,
          description: body.description,
          headerSignature: body.headerSignature,
          mappingsJson: body.mappingsJson,
          updatedAt: serverTimestamp(),
        });
      }
      templatesSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `mappingTemplates/${id}`);
    }
  }

  let rulesSynced = 0;
  for (const r of snap.categoryRules || []) {
    const id = sanitizeDocId(r.id);
    const ref = doc(db, 'categoryRules', id);
    const body = {
      ruleId: id,
      ownerUid,
      name: sanitizeStr(r.name, 160, 'Rule'),
      priority: Math.max(0, Math.min(10000, Math.trunc(Number(r.priority || 0)))),
      categoryType: sanitizeStr(r.category_type, 80, 'SEGMENT'),
      categoryValue: sanitizeStr(r.category_value, 160, 'General'),
      conditionsJson: safeJsonStr(r.conditions, 16000, '{}'),
      isActive: Boolean(r.is_active),
    };
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, { ...body, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      } else {
        await updateDoc(ref, {
          name: body.name,
          priority: body.priority,
          categoryType: body.categoryType,
          categoryValue: body.categoryValue,
          conditionsJson: body.conditionsJson,
          isActive: body.isActive,
          updatedAt: serverTimestamp(),
        });
      }
      rulesSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `categoryRules/${id}`);
    }
  }

  let dictionariesSynced = 0;
  for (const d of snap.geoDictionaries || []) {
    const id = sanitizeDocId(d.id);
    const ref = doc(db, 'geoDictionaries', id);
    const body = {
      dictId: id,
      ownerUid,
      uploadId: sanitizeStr(d.upload_id || '', 128),
      level: sanitizeStr(d.level, 40, 'STREET_GROUP'),
      parentArea: sanitizeStr(d.parent_area || '', 160),
      aliasLabel: sanitizeStr(d.alias_label, 200, 'alias'),
      canonicalLabel: sanitizeStr(d.canonical_label, 200, 'canonical'),
      groupType: sanitizeStr(d.group_type || '', 60),
      isApproved: Boolean(d.is_approved),
    };
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, { ...body, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      } else {
        await updateDoc(ref, {
          canonicalLabel: body.canonicalLabel,
          groupType: body.groupType,
          isApproved: body.isApproved,
          updatedAt: serverTimestamp(),
        });
      }
      dictionariesSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `geoDictionaries/${id}`);
    }
  }

  let settingsSynced = 0;
  for (const s of snap.settings || []) {
    const id = sanitizeDocId(s.key);
    const ref = doc(db, 'settings', id);
    const body = {
      settingKey: sanitizeStr(s.key, 120, id),
      ownerUid,
      valueJson: safeJsonStr(s.value, 4000, 'null'),
      description: sanitizeStr(s.description || '', 300),
    };
    try {
      const existing = await getDoc(ref);
      if (!existing.exists()) {
        await setDoc(ref, { ...body, updatedAt: serverTimestamp() });
      } else {
        await updateDoc(ref, {
          valueJson: body.valueJson,
          description: body.description,
          updatedAt: serverTimestamp(),
        });
      }
      settingsSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `settings/${id}`);
    }
  }

  let auditLogsSynced = 0;
  for (const a of snap.auditLogs || []) {
    const id = sanitizeDocId(a.id);
    const ref = doc(db, 'auditLogs', id);
    try {
      const existing = await getDoc(ref);
      if (existing.exists()) continue;
      await setDoc(ref, {
        logId: id,
        ownerUid,
        actorRole: sanitizeStr(a.actor_role || '', 40),
        action: sanitizeStr(a.action, 100, 'EVENT'),
        resourceType: sanitizeStr(a.resource_type, 60, 'system'),
        resourceId: sanitizeStr(a.resource_id || '', 128),
        metadataJson: safeJsonStr(a.metadata, 8000, '{}'),
        createdAt: serverTimestamp(),
      });
      auditLogsSynced++;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `auditLogs/${id}`);
    }
  }

  return {
    exportsSynced,
    templatesSynced,
    rulesSynced,
    dictionariesSynced,
    settingsSynced,
    auditLogsSynced,
  };
}

export async function syncAllDatabaseDataToFirestore(
  ownerUid: string,
  uploads: UploadDTO[],
  onProgress?: (label: string) => void
): Promise<FullSyncSummary> {
  if (!ownerUid) {
    throw new Error('Connect Google Backup to synchronize all databases to Cloud Firestore.');
  }

  let uploadsSynced = 0;
  let cleanRecordsSynced = 0;

  for (const u of uploads) {
    try {
      onProgress?.(`Backing up "${u.original_filename}" (${uploadsSynced + 1}/${uploads.length})...`);
      await backupUploadToFirestore(ownerUid, u.id, onProgress);
      uploadsSynced++;
      if (u.status === 'PROCESSED') {
        cleanRecordsSynced += await backupCleanRecordsToFirestore(ownerUid, u.id, onProgress);
      }
    } catch (err) {
      console.warn('[Firestore Full Sync] Upload skipped:', u.original_filename, err);
    }
  }

  const metaCounts = await syncWorkspaceSnapshotToFirestore(ownerUid, onProgress);

  return {
    uploadsSynced,
    cleanRecordsSynced,
    ...metaCounts,
  };
}

export async function fetchFirestoreCollectionCounts(
  ownerUid: string
): Promise<FirestoreCollectionCounts> {
  const names: Array<keyof FirestoreCollectionCounts> = [
    'uploads',
    'exports',
    'mappingTemplates',
    'categoryRules',
    'geoDictionaries',
    'settings',
    'auditLogs',
  ];
  const counts: FirestoreCollectionCounts = {
    uploads: 0,
    exports: 0,
    mappingTemplates: 0,
    categoryRules: 0,
    geoDictionaries: 0,
    settings: 0,
    auditLogs: 0,
  };
  if (!auth.currentUser || auth.currentUser.uid !== ownerUid) return counts;

  await Promise.all(
    names.map(async (colName) => {
      try {
        const q = query(collection(db, colName), where('ownerUid', '==', ownerUid));
        const agg = await getCountFromServer(q);
        counts[colName] = agg.data().count;
      } catch {
        counts[colName] = 0;
      }
    })
  );

  return counts;
}

export function subscribeToVaultUploads(
  ownerUid: string,
  onData: (uploads: VaultUploadRecord[]) => void,
  onError?: (error: Error) => void
): () => void {
  if (!auth.currentUser || auth.currentUser.uid !== ownerUid) {
    return () => {};
  }
  const q = query(collection(db, 'uploads'), where('ownerUid', '==', ownerUid), limit(100));
  return onSnapshot(
    q,
    (snapshot) => {
      const records: VaultUploadRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<VaultUploadRecord, 'id'>),
      }));
      records.sort((a, b) => {
        const aSec = a.createdAt?.seconds ?? 0;
        const bSec = b.createdAt?.seconds ?? 0;
        return bSec - aSec;
      });
      onData(records);
    },
    (err) => {
      if (!auth.currentUser || auth.currentUser.uid !== ownerUid) {
        return;
      }
      try {
        handleFirestoreError(err, OperationType.LIST, 'uploads');
      } catch (wrapped) {
        onError?.(wrapped instanceof Error ? wrapped : new Error('Failed to load Firestore Vault'));
      }
    }
  );
}

export async function setVaultUploadArchived(
  uploadDocId: string,
  isArchived: boolean
): Promise<void> {
  const safeId = sanitizeDocId(uploadDocId);
  const path = `uploads/${safeId}`;
  try {
    await updateDoc(doc(db, 'uploads', safeId), {
      isArchived,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function restoreUploadFromFirestore(
  ownerUid: string,
  uploadDocId: string
): Promise<{ upload: UploadDTO; sheets: UploadSheetDTO[] }> {
  const safeId = sanitizeDocId(uploadDocId);
  const uploadPath = `uploads/${safeId}`;
  let uploadSnap;
  try {
    uploadSnap = await getDoc(doc(db, 'uploads', safeId));
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, uploadPath);
  }
  if (!uploadSnap.exists()) {
    throw new Error('Backed-up upload record not found in Firestore.');
  }
  const uploadData = uploadSnap.data() as Omit<VaultUploadRecord, 'id'>;

  let sheetsSnap;
  try {
    sheetsSnap = await getDocs(
      query(collection(db, 'uploads', safeId, 'sheets'), where('ownerUid', '==', ownerUid))
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `uploads/${safeId}/sheets`);
  }

  let chunksSnap;
  try {
    chunksSnap = await getDocs(
      query(collection(db, 'uploads', safeId, 'rowChunks'), where('ownerUid', '==', ownerUid))
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `uploads/${safeId}/rowChunks`);
  }

  const expectedChunks = Math.max(0, Number(uploadData.chunkCount || 0));
  if (expectedChunks > 0 && chunksSnap.size < expectedChunks) {
    throw new Error(
      `Incomplete backup snapshot: retrieved ${chunksSnap.size} of ${expectedChunks} row chunks from Firestore. Please retry.`
    );
  }

  const sheetDocs = sheetsSnap.docs
    .map((d) => d.data() as {
      sheetIndex: number;
      sheetName: string;
      headers: string[];
    })
    .sort((a, b) => a.sheetIndex - b.sheetIndex);

  const chunksBySheet = new Map<
    number,
    Array<{ chunkIndex: number; rows: Array<{ rowNumber: number; cells: Record<string, string> }> }>
  >();

  chunksSnap.forEach((d) => {
    const c = d.data() as {
      sheetIndex: number;
      chunkIndex: number;
      rows: Array<{ rowNumber: number; cells: Record<string, string> }>;
    };
    const arr = chunksBySheet.get(c.sheetIndex) || [];
    arr.push({ chunkIndex: c.chunkIndex, rows: c.rows || [] });
    chunksBySheet.set(c.sheetIndex, arr);
  });

  const assembledSheets = sheetDocs.map((s) => {
    const chunks = (chunksBySheet.get(s.sheetIndex) || []).sort(
      (a, b) => a.chunkIndex - b.chunkIndex
    );
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i].chunkIndex !== i) {
        throw new Error(
          `Backup integrity check failed for worksheet "${s.sheetName}": missing chunk #${i}.`
        );
      }
    }
    const allRows = chunks.flatMap((c) => c.rows).sort((a, b) => a.rowNumber - b.rowNumber);
    return {
      sheetName: s.sheetName,
      headers: s.headers,
      rows: allRows,
    };
  });

  if (assembledSheets.length === 0) {
    throw new Error('No backed-up worksheets found in Firestore.');
  }

  return apiRequest<{ upload: UploadDTO; sheets: UploadSheetDTO[] }>(
    '/api/v1/uploads/restore-from-vault',
    {
      method: 'POST',
      body: JSON.stringify({
        originalFilename: uploadData.originalFilename,
        detectedEncoding: uploadData.detectedEncoding || null,
        sheets: assembledSheets,
      }),
    }
  );
}
