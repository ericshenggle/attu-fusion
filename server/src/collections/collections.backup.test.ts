import { jest, describe, expect, it, beforeEach } from '@jest/globals';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { finished } from 'stream/promises';
import archiver from 'archiver';
import { DataType, ErrorCode, LoadState } from '@zilliz/milvus2-sdk-node';

jest.mock('../app', () => ({ clientCache: { get: jest.fn() } }));

import { clientCache } from '../app';
import { CollectionsService } from './collections.service';

const success = { error_code: ErrorCode.SUCCESS, reason: '' };
const mockResolved = (value: any) => {
  const mock = jest.fn<(...args: any[]) => Promise<any>>();
  mock.mockResolvedValue(value);
  return mock;
};
const createBackupArchive = async (entries: { name: string; content: string }[]) => {
  const filePath = join(tmpdir(), `attu-milvus-backup-test-${Date.now()}-${Math.random()}.zip`);
  const archive = archiver('zip', { zlib: { level: 1 } });
  const output = createWriteStream(filePath);
  const completed = finished(output);
  archive.pipe(output);
  entries.forEach(entry => archive.append(entry.content, { name: entry.name }));
  await archive.finalize();
  await completed;
  return filePath;
};

describe('Milvus collection backup', () => {
  let service: CollectionsService;
  let milvusClient: any;

  beforeEach(() => {
    jest.clearAllMocks();
    milvusClient = {};
    jest.mocked(clientCache.get).mockReturnValue({ milvusClient } as any);
    service = new CollectionsService();
  });

  it('exports custom partitions separately and retains every index parameter', async () => {
    milvusClient.describeCollection = mockResolved({
      status: success,
      schema: { description: 'source collection', fields: [{ name: 'id' }] },
      properties: [],
      shards_num: 1,
      num_partitions: 0,
    });
    milvusClient.describeIndex = mockResolved({
      status: success,
      index_descriptions: [{
        field_name: 'vector',
        index_name: 'vector_idx',
        params: [
          { key: 'index_type', value: 'HNSW' },
          { key: 'metric_type', value: 'COSINE' },
          { key: 'params', value: '{"M":16,"efConstruction":128}' },
          { key: 'custom_param', value: 'retained' },
        ],
      }],
    });
    milvusClient.getLoadState = mockResolved({ state: LoadState.LoadStateLoaded });
    milvusClient.count = mockResolved({ status: success, data: 2 });
    milvusClient.listPartitions = mockResolved({
      status: success,
      partition_names: ['_default', 'tenant-a'],
    });
    milvusClient.getPartitionStatistics = jest.fn(async ({ partition_name }: any) => ({
      status: success,
      data: { row_count: partition_name === '_default' ? '1' : '1' },
    }));
    milvusClient.queryIterator = jest.fn(async ({ partition_names }: any) => {
      const rows = partition_names?.[0] === 'tenant-a'
        ? [{ id: 'b', vector: [0.3, 0.4] }]
        : [{ id: 'a', vector: [0.1, 0.2] }];
      return (async function* () { yield rows; })();
    });
    const archive = { append: jest.fn() };

    await service.exportCollectionBackup('session', 'source', 'db', archive as any);

    expect(milvusClient.queryIterator.mock.calls.map((call: any[]) => call[0].partition_names)).toEqual([
      ['_default'],
      ['tenant-a'],
    ]);
    const collectionEntry = archive.append.mock.calls.find((call: any[]) => call[1].name === 'collection.json');
    const exportedCollection = JSON.parse(collectionEntry![0] as string);
    expect(exportedCollection.partitions).toEqual([
      { name: '_default', recordCount: 1, files: ['data/part-000001.jsonl'] },
      { name: 'tenant-a', recordCount: 1, files: ['data/part-000002.jsonl'] },
    ]);
    expect(exportedCollection).not.toHaveProperty('shards_num');
    expect(exportedCollection).not.toHaveProperty('replica_num');
    const indexesEntry = archive.append.mock.calls.find((call: any[]) => call[1].name === 'indexes.json');
    expect(JSON.parse(indexesEntry![0] as string)[0].extra_params).toEqual({
      index_type: 'HNSW',
      metric_type: 'COSINE',
      params: '{"M":16,"efConstruction":128}',
      custom_param: 'retained',
    });
  });

  it('recreates saved partitions and inserts each batch into its source partition', async () => {
    const collection = {
      name: 'source',
      description: 'collection description',
      schema: {
        description: 'schema description',
        fields: [
          {
            name: 'id',
            data_type: DataType.Int64,
            is_primary_key: true,
            autoID: false,
            type_params: [] as any[],
          },
          {
            name: 'vector',
            data_type: DataType.FloatVector,
            type_params: [{ key: 'dim', value: '2' }],
          },
        ],
        functions: [] as any[],
        enable_dynamic_field: false,
      },
      consistency_level: 'Strong',
      properties: {},
      shards_num: 9, // Legacy archives may contain source settings; restore must ignore them.
      num_partitions: 0,
      partitions: [
        { name: '_default', recordCount: 1, files: ['data/part-000001.jsonl'] },
        { name: 'tenant-a', recordCount: 1, files: ['data/part-000002.jsonl'] },
      ],
    };
    const entries = [
      {
        name: 'manifest.json',
        content: JSON.stringify({
          format: 'attu-fusion-collection-backup',
          version: 1,
          provider: 'milvus',
          createdAt: new Date().toISOString(),
          data: {
            format: 'jsonl',
            recordCount: 2,
            files: ['data/part-000001.jsonl', 'data/part-000002.jsonl'],
          },
        }),
      },
      { name: 'collection.json', content: JSON.stringify(collection) },
      {
        name: 'indexes.json',
        content: JSON.stringify([{
          field_name: 'vector',
          index_name: 'vector_idx',
          extra_params: {
            index_type: 'HNSW',
            metric_type: 'COSINE',
            params: '{"M":16,"efConstruction":128}',
            custom_param: 'retained',
          },
        }]),
      },
      { name: 'data/part-000001.jsonl', content: '{"id":1,"vector":[0.1,0.2]}\n' },
      { name: 'data/part-000002.jsonl', content: '{"id":2,"vector":[0.3,0.4]}\n' },
    ];
    const archivePath = await createBackupArchive(entries);
    milvusClient.hasCollection = mockResolved({ value: false });
    milvusClient.createCollection = mockResolved({ status: success });
    milvusClient.listPartitions = mockResolved({
      status: success,
      partition_names: ['_default'],
    });
    milvusClient.createPartition = mockResolved({ status: success });
    milvusClient.insert = mockResolved({ status: success });
    milvusClient.flushSync = mockResolved({ status: success });
    milvusClient.createIndex = mockResolved({ status: success });
    milvusClient.loadCollection = mockResolved({ status: success });
    milvusClient.dropCollection = mockResolved({ status: success });

    try {
      const result = await service.restoreCollectionBackup('session', 'restored', 'db', 3, 2, archivePath);
      expect(result.importedCount).toBe(2);
      expect(milvusClient.createCollection).toHaveBeenCalledWith(expect.objectContaining({
        collection_name: 'restored',
        shards_num: 3,
      }));
      expect(milvusClient.loadCollection).toHaveBeenCalledWith({
        collection_name: 'restored',
        db_name: 'db',
        replica_number: 2,
      });
      expect(milvusClient.createPartition).toHaveBeenCalledWith({
        collection_name: 'restored',
        partition_name: 'tenant-a',
        db_name: 'db',
      });
      expect(milvusClient.insert.mock.calls.map((call: any[]) => call[0].partition_name)).toEqual([
        '_default',
        'tenant-a',
      ]);
      expect(milvusClient.createIndex).toHaveBeenCalledWith(expect.objectContaining({
        field_name: 'vector',
        index_name: 'vector_idx',
        extra_params: {
          index_type: 'HNSW',
          metric_type: 'COSINE',
          params: '{"M":16,"efConstruction":128}',
          custom_param: 'retained',
        },
      }));
    } finally {
      await unlink(archivePath);
    }
  });
});
