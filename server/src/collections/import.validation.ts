import HttpErrors from 'http-errors';
import { DataType, type FieldSchema } from '@zilliz/milvus2-sdk-node';
import { VectorTypes } from '../utils';

const fieldTypeName = (field: FieldSchema) =>
  typeof field.data_type === 'number' ? DataType[field.data_type] : field.data_type;

export const parseMilvusJsonImport = (
  content: Buffer,
  fields: FieldSchema[]
): Record<string, unknown>[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.toString('utf8'));
  } catch {
    throw HttpErrors(400, 'Invalid JSON file.');
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (
    rows.length === 0 ||
    rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw HttpErrors(400, 'JSON file must contain one document or an array of documents.');
  }

  const autoIdField = fields.find(field => field.is_primary_key && field.autoID);
  const vectorFields = fields.filter(field =>
    VectorTypes.includes(fieldTypeName(field) as (typeof VectorTypes)[number])
  );

  return (rows as Record<string, unknown>[]).map((row, index) => {
    if (autoIdField && Object.prototype.hasOwnProperty.call(row, autoIdField.name)) {
      throw HttpErrors(
        400,
        `Document ${index + 1} must omit auto-generated primary key field "${autoIdField.name}".`
      );
    }

    const result = { ...row };
    vectorFields.forEach(field => {
      const value = result[field.name];
      if (typeof value !== 'string') return;
      try {
        const parsedVector: unknown = JSON.parse(value);
        if (Array.isArray(parsedVector)) {
          result[field.name] = parsedVector;
        } else if (fieldTypeName(field) === 'SparseFloatVector' && parsedVector && typeof parsedVector === 'object') {
          result[field.name] = parsedVector;
        } else {
          throw new Error('Vector must be an array.');
        }
      } catch {
        const vector = value.split(',').map(part => Number(part.trim()));
        if (!vector.length || vector.some(item => !Number.isFinite(item))) {
          throw HttpErrors(400, `Document ${index + 1} has an invalid vector in "${field.name}".`);
        }
        result[field.name] = vector;
      }
    });
    return result;
  });
};
