import HttpErrors from 'http-errors';
import type { RequestHandler } from 'express';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import * as unzipper from 'unzipper';

export const BACKUP_FORMAT = 'attu-fusion-collection-backup';
export const BACKUP_VERSION = 1;
export const BACKUP_BATCH_SIZE = 500;
export const MAX_BACKUP_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_METADATA_BYTES = 5 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024 * 1024;
const DATA_FILE_PATTERN = /^data\/part-\d{6,}\.jsonl$/;
const MAX_JSONL_LINE_BYTES = 64 * 1024 * 1024;

export type CollectionBackupManifest = {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  provider: 'milvus' | 'tcvectordb';
  createdAt: string;
  collection: Record<string, any>;
  data: {
    format: 'jsonl';
    recordCount: number;
    files: string[];
  };
};

export const receiveBackupArchive: RequestHandler = async (
  req,
  res,
  next
) => {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_BACKUP_UPLOAD_BYTES) {
    next(HttpErrors(413, 'Collection backup archive exceeds the 10 GB upload limit.'));
    return;
  }

  const archivePath = join(tmpdir(), `attu-backup-${randomUUID()}.zip`);
  let receivedBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_BACKUP_UPLOAD_BYTES) {
        callback(
          HttpErrors(413, 'Collection backup archive exceeds the 10 GB upload limit.')
        );
      } else {
        callback(null, chunk);
      }
    },
  });

  try {
    await pipeline(req, limiter, createWriteStream(archivePath, { flags: 'wx' }));
    if (!receivedBytes) throw HttpErrors(400, 'Upload a collection backup ZIP file.');
    res.locals.backupArchivePath = archivePath;
    next();
  } catch (error) {
    await unlink(archivePath).catch((_error: unknown): undefined => undefined);
    next(error);
  }
};

export const removeBackupArchive = async (archivePath?: string) => {
  if (archivePath) await unlink(archivePath).catch((_error: unknown): undefined => undefined);
};

export const readBackupArchive = async (
  archivePath: string,
  expectedProvider: CollectionBackupManifest['provider']
) => {
  let directory: unzipper.CentralDirectory;
  try {
    directory = await unzipper.Open.file(archivePath);
  } catch {
    throw HttpErrors(400, 'Invalid or unreadable collection backup ZIP file.');
  }

  const fileNames = directory.files.map(file => file.path);
  if (new Set(fileNames).size !== fileNames.length) {
    throw HttpErrors(400, 'Backup archive contains duplicate entry names.');
  }
  const entries = new Map(directory.files.map(file => [file.path, file]));
  const readJsonEntry = async (path: string) => {
    const entry = entries.get(path);
    if (!entry || entry.uncompressedSize > MAX_METADATA_BYTES) {
      throw HttpErrors(400, `Backup archive is missing valid ${path}.`);
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of entry.stream()) {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += value.length;
        if (size > MAX_METADATA_BYTES) {
          throw HttpErrors(400, `Backup metadata file is too large: ${path}.`);
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if ((error as any)?.status) throw error;
      throw HttpErrors(400, `Backup metadata is invalid JSON: ${path}.`);
    }
  };

  const manifest = await readJsonEntry('manifest.json') as CollectionBackupManifest;
  const collection = await readJsonEntry('collection.json');
  const indexes = await readJsonEntry('indexes.json');
  if (
    manifest?.format !== BACKUP_FORMAT ||
    manifest.version !== BACKUP_VERSION ||
    manifest.provider !== expectedProvider
  ) {
    throw HttpErrors(
      400,
      `Backup format or provider is unsupported. Expected ${expectedProvider} version ${BACKUP_VERSION}.`
    );
  }
  if (
    !collection || typeof collection !== 'object' || Array.isArray(collection) ||
    !Array.isArray(indexes) ||
    !manifest.data ||
    manifest.data.format !== 'jsonl' ||
    !Number.isSafeInteger(manifest.data.recordCount) ||
    manifest.data.recordCount < 0 ||
    !Array.isArray(manifest.data.files) ||
    manifest.data.files.some(file => typeof file !== 'string' || !DATA_FILE_PATTERN.test(file))
  ) {
    throw HttpErrors(400, 'Backup archive is missing valid collection, index, or data metadata.');
  }

  const listedFiles = manifest.data.files as string[];
  if (
    new Set(listedFiles).size !== listedFiles.length ||
    listedFiles.some(file => !entries.has(file))
  ) {
    throw HttpErrors(400, 'Backup manifest references missing or duplicate data files.');
  }
  const partitions = (collection as Record<string, any>).partitions;
  if (partitions !== undefined) {
    const assignedFiles = new Set<string>();
    const partitionNames = new Set<string>();
    let partitionRecordCount = 0;
    if (!Array.isArray(partitions)) {
      throw HttpErrors(400, 'Backup contains invalid partition metadata.');
    }
    for (const partition of partitions) {
      if (
        !partition || typeof partition !== 'object' ||
        typeof partition.name !== 'string' || !partition.name.length ||
        partitionNames.has(partition.name) ||
        !Number.isSafeInteger(partition.recordCount) || partition.recordCount < 0 ||
        !Array.isArray(partition.files) ||
        partition.files.some((file: unknown) => typeof file !== 'string' || !listedFiles.includes(file))
      ) {
        throw HttpErrors(400, 'Backup contains invalid partition metadata.');
      }
      partitionNames.add(partition.name);
      partitionRecordCount += partition.recordCount;
      for (const file of partition.files as string[]) {
        if (assignedFiles.has(file)) {
          throw HttpErrors(400, 'Backup data file is assigned to multiple partitions.');
        }
        assignedFiles.add(file);
      }
    }
    if (
      assignedFiles.size !== listedFiles.length ||
      partitionRecordCount !== manifest.data.recordCount
    ) {
      throw HttpErrors(400, 'Backup partition metadata does not match its data files or row count.');
    }
  }
  const dataEntries = directory.files.filter(file => DATA_FILE_PATTERN.test(file.path));
  const expectedNames = new Set(['manifest.json', 'collection.json', 'indexes.json', ...listedFiles]);
  if (
    dataEntries.length !== listedFiles.length ||
    directory.files.some(file => !expectedNames.has(file.path))
  ) {
    throw HttpErrors(400, 'Backup archive contains unexpected files.');
  }
  const expandedBytes = directory.files.reduce(
    (total, file) => total + file.uncompressedSize,
    0
  );
  if (expandedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw HttpErrors(413, 'Backup archive expands beyond the 20 GB restore limit.');
  }

  manifest.collection = { ...collection, indexes };
  const orderedEntries = listedFiles.map(file => entries.get(file)!);
  let actualCount = 0;
  let actualExpandedBytes = 0;
  for (const entry of orderedEntries) {
    for await (const _document of readJsonLines(entry, bytes => {
      actualExpandedBytes += bytes;
      if (actualExpandedBytes > MAX_UNCOMPRESSED_BYTES) {
        throw HttpErrors(413, 'Backup archive expands beyond the 20 GB restore limit.');
      }
    })) actualCount += 1;
  }
  if (actualCount !== manifest.data.recordCount) {
    throw HttpErrors(400, 'Backup data row count does not match its manifest.');
  }
  return { manifest, entries: orderedEntries };
};

export async function* readJsonLines(
  entry: unzipper.File,
  onBytes?: (bytes: number) => void
) {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let actualBytes = 0;

  const parseLine = (line: Buffer): Record<string, unknown> | undefined => {
    const normalized = line.length && line[line.length - 1] === 13
      ? line.subarray(0, line.length - 1)
      : line;
    if (!normalized.length) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(normalized.toString('utf8'));
    } catch {
      throw HttpErrors(400, `Backup data contains invalid JSON in ${entry.path}.`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw HttpErrors(400, `Backup data contains an invalid document in ${entry.path}.`);
    }
    return value as Record<string, unknown>;
  };

  for await (const chunk of entry.stream()) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    actualBytes += buffer.length;
    onBytes?.(buffer.length);
    let start = 0;
    while (start < buffer.length) {
      const newline = buffer.indexOf(10, start);
      const end = newline < 0 ? buffer.length : newline;
      const fragment = buffer.subarray(start, end);
      if (pendingBytes + fragment.length > MAX_JSONL_LINE_BYTES) {
        throw HttpErrors(413, `Backup data row is too large in ${entry.path}.`);
      }
      if (fragment.length) {
        pending.push(fragment);
        pendingBytes += fragment.length;
      }
      if (newline < 0) break;
      const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      const value = parseLine(line);
      pending = [];
      pendingBytes = 0;
      if (value) yield value;
      start = newline + 1;
    }
  }

  if (pendingBytes) {
    const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
    const value = parseLine(line);
    if (value) yield value;
  }
  if (actualBytes !== entry.uncompressedSize) {
    throw HttpErrors(400, `Backup data size does not match ZIP metadata in ${entry.path}.`);
  }
}

export const backupFileNames = (recordCount: number, batchSize = BACKUP_BATCH_SIZE) =>
  Array.from({ length: Math.ceil(recordCount / batchSize) }, (_, index) =>
    `data/part-${String(index + 1).padStart(6, '0')}.jsonl`
  );

export const jsonLine = (value: unknown) =>
  `${JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? item.toString() : item
  )}\n`;
