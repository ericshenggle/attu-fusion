import { describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { finished } from 'stream/promises';
import { Readable } from 'stream';
import archiver from 'archiver';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  readBackupArchive,
  readJsonLines,
} from './CollectionBackup';

const createArchive = async (entries: { name: string; content: string }[]) => {
  const filePath = join(tmpdir(), `attu-backup-test-${randomUUID()}.zip`);
  const archive = archiver('zip', { zlib: { level: 1 } });
  const output = createWriteStream(filePath);
  const completed = finished(output);
  archive.pipe(output);
  entries.forEach(entry => archive.append(entry.content, { name: entry.name }));
  await archive.finalize();
  await completed;
  return filePath;
};

const validEntries = (recordCount = 1) => [
  {
    name: 'manifest.json',
    content: JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      provider: 'milvus',
      createdAt: '2026-12-09T00:00:00.000Z',
      data: {
        format: 'jsonl',
        recordCount,
        files: recordCount ? ['data/part-000001.jsonl'] : [],
      },
    }),
  },
  { name: 'collection.json', content: JSON.stringify({ name: 'source', schema: { fields: [] } }) },
  { name: 'indexes.json', content: JSON.stringify([{ field_name: 'vector' }]) },
  ...(recordCount
    ? [{ name: 'data/part-000001.jsonl', content: '{"id":"a","vector":[0.1,0.2]}\n' }]
    : []),
];

describe('CollectionBackup', () => {
  it('reads collection and index metadata separately and streams JSONL rows', async () => {
    const path = await createArchive(validEntries());
    try {
      const { manifest, entries } = await readBackupArchive(path, 'milvus');
      expect(manifest.collection).toEqual({
        name: 'source',
        schema: { fields: [] },
        indexes: [{ field_name: 'vector' }],
      });
      const rows = [];
      for await (const row of readJsonLines(entries[0])) rows.push(row);
      expect(rows).toEqual([{ id: 'a', vector: [0.1, 0.2] }]);
    } finally {
      await unlink(path);
    }
  });


  it('reads CRLF JSONL split across stream chunks', async () => {
    const content = Buffer.from('{"id":"雪"}\r\n{"id":"b"}\n');
    const entry = {
      path: 'data/chunked.jsonl',
      uncompressedSize: content.length,
      stream: () => Readable.from([
        content.subarray(0, 5),
        content.subarray(5, 11),
        content.subarray(11),
      ]),
    } as any;
    const rows = [];
    for await (const row of readJsonLines(entry)) rows.push(row);
    expect(rows).toEqual([{ id: '雪' }, { id: 'b' }]);
  });

  it('rejects unexpected files and inconsistent partition metadata', async () => {
    const unexpectedPath = await createArchive([
      ...validEntries(),
      { name: 'notes.txt', content: 'not part of the backup' },
    ]);
    try {
      await expect(readBackupArchive(unexpectedPath, 'milvus')).rejects.toThrow(
        'unexpected files'
      );
    } finally {
      await unlink(unexpectedPath);
    }

    const partitionEntries = validEntries().map(entry =>
      entry.name === 'collection.json'
        ? {
            ...entry,
            content: JSON.stringify({
              name: 'source',
              schema: { fields: [] },
              partitions: [],
            }),
          }
        : entry
    );
    const partitionPath = await createArchive(partitionEntries);
    try {
      await expect(readBackupArchive(partitionPath, 'milvus')).rejects.toThrow(
        'partition metadata does not match'
      );
    } finally {
      await unlink(partitionPath);
    }
  });

  it('rejects a provider mismatch and a row count mismatch', async () => {
    const providerPath = await createArchive(validEntries());
    try {
      await expect(readBackupArchive(providerPath, 'tcvectordb')).rejects.toThrow(
        'Expected tcvectordb'
      );
    } finally {
      await unlink(providerPath);
    }

    const countPath = await createArchive(validEntries(2));
    try {
      await expect(readBackupArchive(countPath, 'milvus')).rejects.toThrow(
        'row count does not match'
      );
    } finally {
      await unlink(countPath);
    }
  });
});
