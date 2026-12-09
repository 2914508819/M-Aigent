import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { AppError } from '../server/errors.mjs';

// M-Aigent system-bridge protocol (in-process driver boundary). This is
// unrelated to DSHA's BRIDGE_PROTOCOL=3 (the Android HTTP bridge in
// dsha-bridge.mjs); the names were deliberately de-collided.
export const SYSTEM_BRIDGE_PROTOCOL_VERSION = 1;
export const CAPABILITY_SCHEMA_VERSION = 1;
export const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function identifier(value, label = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))
    throw new AppError(
      400,
      'INVALID_CAPABILITY_ID',
      `${label} 应为 1–128 位字母、数字或 . _ : -。`,
    );
  return value;
}

export function fields(value, allowed, label = '请求') {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new AppError(
      400,
      'INVALID_CAPABILITY_REQUEST',
      `${label}仅接受 ${allowed.join('、')} 字段。`,
    );
}

/** Detach ordinary finite JSON without executing getters or silently losing values. */
export function snapshot(value, maxBytes = 2 * 1024 * 1024) {
  const stack = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const item = stack.pop();
    const current = item.value;
    if (++nodes > 100_000 || item.depth > 64)
      throw new AppError(400, 'JSON_LIMIT_EXCEEDED', 'JSON 数据层级或节点数量超出上限。');
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue;
    if (typeof current === 'number' && Number.isFinite(current)) continue;
    if (typeof current !== 'object' || current === null)
      throw new AppError(400, 'INVALID_JSON_VALUE', '仅接受完整、有限的 JSON 数据。');
    const prototype = Object.getPrototypeOf(current);
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null)
      throw new AppError(400, 'INVALID_JSON_VALUE', '仅接受普通 JSON 对象。');
    if (Object.getOwnPropertySymbols(current).length)
      throw new AppError(400, 'INVALID_JSON_VALUE', 'JSON 数据含非字符串属性。');
    const descriptors = Object.getOwnPropertyDescriptors(current);
    if (Array.isArray(current) && Object.keys(current).length !== current.length)
      throw new AppError(400, 'INVALID_JSON_VALUE', 'JSON 数组应为连续元素。');
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (Array.isArray(current) && key === 'length') continue;
      if (
        Array.isArray(current) &&
        (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= current.length)
      )
        throw new AppError(400, 'INVALID_JSON_VALUE', 'JSON 数组仅接受连续的数字下标。');
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
        throw new AppError(400, 'INVALID_JSON_VALUE', 'JSON 数据含访问器或隐藏属性。');
      stack.push({ value: descriptor.value, depth: item.depth + 1 });
    }
  }
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes)
    throw new AppError(413, 'JSON_LIMIT_EXCEEDED', 'JSON 数据大小超出上限。');
  return JSON.parse(encoded);
}

export function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function fingerprint(value) {
  const canonical = (entry) =>
    Array.isArray(entry)
      ? entry.map(canonical)
      : isRecord(entry)
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((key) => [key, canonical(entry[key])]),
          )
        : entry;
  return createHash('sha256')
    .update(JSON.stringify(canonical(snapshot(value))))
    .digest('hex');
}

const options = { allErrors: true, strict: true, ownProperties: true, allowUnionTypes: true };
const draft7 = addFormats(new Ajv(options));
const draft2020 = addFormats(new Ajv2020(options));

/** For first-party/bridge schemas only. MCP schemas stay with the official SDK. */
export function compileSchema(schema) {
  const detached = snapshot(schema);
  if (!isRecord(detached))
    throw new AppError(500, 'INVALID_TOOL_SCHEMA', '自带工具 Schema 应为 JSON 对象。');
  try {
    const validator = (detached.$schema?.includes('draft-07') ? draft7 : draft2020).compile(
      detached,
    );
    return (value, code = 'INVALID_TOOL_ARGUMENTS') => {
      if (!validator(value))
        throw new AppError(
          code === 'INVALID_TOOL_OUTPUT' ? 502 : 400,
          code,
          '数据未通过工具契约校验。',
          {
            violations: validator.errors.slice(0, 12).map(({ instancePath, keyword, message }) => ({
              path: instancePath,
              keyword,
              message,
            })),
          },
        );
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      500,
      'INVALID_TOOL_SCHEMA',
      '自带工具 Schema 未通过编译。',
      {},
      { cause: error },
    );
  }
}
