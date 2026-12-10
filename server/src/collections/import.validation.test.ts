import { describe, expect, it } from '@jest/globals';
import HttpErrors from 'http-errors';
import { DataType } from '@zilliz/milvus2-sdk-node';
import { parseMilvusJsonImport } from './import.validation';

const fields: any[] = [
  { name: 'id', data_type: DataType.VarChar, is_primary_key: true, autoID: false },
  { name: 'vector', data_type: DataType.FloatVector, is_primary_key: false, autoID: false },
];

describe('parseMilvusJsonImport', () => {
  it('parses document arrays and converts JSON encoded vectors', () => {
    const rows = parseMilvusJsonImport(
      Buffer.from('[{"id":"a","vector":"[0.1,0.2]"}]'),
      fields
    );
    expect(rows).toEqual([{ id: 'a', vector: [0.1, 0.2] }]);
  });

  it('accepts a single document object', () => {
    expect(
      parseMilvusJsonImport(Buffer.from('{"id":"a","vector":[0.1,0.2]}'), fields)
    ).toEqual([{ id: 'a', vector: [0.1, 0.2] }]);
  });

  it('rejects invalid JSON and non-document values', () => {
    expect(() => parseMilvusJsonImport(Buffer.from('{'), fields)).toThrow(
      'Invalid JSON file.'
    );
    expect(() => parseMilvusJsonImport(Buffer.from('[]'), fields)).toThrow(
      'JSON file must contain one document or an array of documents.'
    );
    expect(() => parseMilvusJsonImport(Buffer.from('[1]'), fields)).toThrow(
      'JSON file must contain one document or an array of documents.'
    );
  });

  it('rejects an auto-generated primary key in imported documents', () => {
    const autoIdFields = [
      { ...fields[0], autoID: true },
      fields[1],
    ];
    expect(() =>
      parseMilvusJsonImport(
        Buffer.from('[{"id":"provided","vector":[0.1]}]'),
        autoIdFields
      )
    ).toThrow('must omit auto-generated primary key field');
  });

  it('rejects malformed vector strings', () => {
    expect(() =>
      parseMilvusJsonImport(
        Buffer.from('[{"id":"a","vector":"[0.1,broken]"}]'),
        fields
      )
    ).toThrow();
  });
});
