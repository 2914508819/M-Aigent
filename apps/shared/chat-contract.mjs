export const CHAT_SCHEMA_VERSION = 1;
export const ROOT_PROJECT_ID = 'root-workspace';
export const ROOT_CONVERSATION_ID = 'root-first-chat';
export const DEFAULT_CONVERSATION_TITLE = '新的对话';
export const STORAGE_RECEIPT_TEXT =
  '消息已保存至服务端；这是一条存储回执，尚未调用 AI、读取附件或启动任务。';
export const CHAT_LIMITS = Object.freeze({
  id: 128,
  title: 120,
  text: 4000,
  attachments: 6,
  attachmentName: 255,
  importConversations: 200,
  importMessages: 2000,
  importText: 20000,
  importBodyBytes: 2 * 1024 * 1024,
});

/** Portable validation: no filesystem, server or Node imports. */
export class ChatContractError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ChatContractError';
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status = 400) {
  throw new ChatContractError(code, message, status);
}

function object(value, fields, label) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    fail('INVALID_REQUEST', `${label}仅接受 ${fields.join('、')} 字段。`);
}

export function validateChatId(value, field = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))
    fail(
      'INVALID_CHAT_ID',
      `${field} 请使用 1–128 位 ASCII 字母、数字或 . _ : -，并以字母或数字开头。`,
    );
  return value;
}

function title(value = DEFAULT_CONVERSATION_TITLE) {
  if (typeof value !== 'string' || !value.trim() || value.length > CHAT_LIMITS.title)
    fail('INVALID_CONVERSATION_TITLE', '会话标题请填写 1–120 个字符。');
  return value;
}

const ATTACHMENT_KINDS = ['image', 'video', 'audio', 'file'];
const ATTACHMENT_MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function attachmentName(name) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > CHAT_LIMITS.attachmentName ||
    name === '.' ||
    name === '..' ||
    /[/\\\u0000-\u001f\u007f]/.test(name)
  )
    fail('INVALID_ATTACHMENTS', '每个附件应为 1–255 个字符的文件名称，不含路径或控制字符。');
  return name;
}

// Attachments are either a legacy plain name (old records / migration)
// or an uploaded reference { id, name, mime, size, kind } pointing at
// the server attachment store. File bytes never ride in the message.
function attachmentNames(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CHAT_LIMITS.attachments)
    fail('INVALID_ATTACHMENTS', '附件最多 6 个。');
  return value.map((entry) => {
    if (typeof entry === 'string') return attachmentName(entry);
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      Object.keys(entry).some((key) => !['id', 'name', 'mime', 'size', 'kind'].includes(key))
    )
      fail('INVALID_ATTACHMENTS', '附件引用仅接受 id、name、mime、size、kind 字段。');
    if (!ATTACHMENT_KINDS.includes(entry.kind))
      fail('INVALID_ATTACHMENTS', '附件 kind 仅接受 image、video、audio、file。');
    // Upload refs for text/code files historically carried parameters
    // ("text/plain; charset=utf-8"); accept and store the bare mime.
    const mime = typeof entry.mime === 'string' ? entry.mime.split(';')[0].trim() : '';
    if (!ATTACHMENT_MIME.test(mime)) fail('INVALID_ATTACHMENTS', '附件 mime 格式无效。');
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 64 * 1024 * 1024)
      fail('INVALID_ATTACHMENTS', '附件 size 无效。');
    return {
      id: validateChatId(entry.id, 'attachment.id'),
      name: attachmentName(entry.name),
      mime: mime.toLowerCase(),
      size: entry.size,
      kind: entry.kind,
    };
  });
}

export const attachmentDisplayName = (entry) => (typeof entry === 'string' ? entry : entry.name);

function messageContent(value, limit, allowEmpty = false) {
  if (typeof value.text !== 'string' || value.text.length > limit)
    fail('INVALID_MESSAGE_TEXT', `消息文本请使用 0–${limit} 个字符的字符串。`);
  const attachments = attachmentNames(value.attachments);
  if (!allowEmpty && !value.text.trim() && attachments.length === 0)
    fail('EMPTY_MESSAGE', '请填写消息文本或添加至少一个附件。');
  return { id: validateChatId(value.id, 'message.id'), text: value.text, attachments };
}

export function validateConversationInput(value) {
  object(value, ['id', 'projectId', 'title'], '创建会话请求');
  return {
    id: validateChatId(value.id, 'conversation.id'),
    projectId: validateChatId(value.projectId, 'projectId'),
    title: title(value.title),
  };
}

export function validateRenameInput(value) {
  object(value, ['title'], '重命名会话请求');
  return { title: title(value.title) };
}

export function validatePinInput(value) {
  object(value, ['pinned'], '置顶请求');
  if (typeof value.pinned !== 'boolean') fail('INVALID_PIN', 'pinned 请使用布尔值。');
  return { pinned: value.pinned };
}

export function validateUserMessageInput(value) {
  object(
    value,
    [
      'id',
      'text',
      'attachments',
      'model',
      'toolsEnabled',
      'permissionMode',
      'reasoningEffort',
      'fastMode',
    ],
    '发送消息请求',
  );
  // model selects the Magpie provider/model for this call only, and
  // toolsEnabled toggles the agent tool loop for this call only; neither
  // is stored with the message, so both stay out of the returned input
  // (and out of the replay hash).
  if (
    value.model !== undefined &&
    (typeof value.model !== 'string' ||
      value.model.length > 512 ||
      /[\s#\u0000-\u001f\u007f]/.test(value.model))
  )
    fail('INVALID_MODEL', 'model 请使用不含空白的模型 ID 字符串。');
  if (value.toolsEnabled !== undefined && typeof value.toolsEnabled !== 'boolean')
    fail('INVALID_TOOLS_ENABLED', 'toolsEnabled 请使用布尔值。');
  if (
    value.permissionMode !== undefined &&
    !['read-only', 'workspace', 'full', 'auto-review', 'off'].includes(value.permissionMode)
  )
    fail('INVALID_PERMISSION_MODE', 'permissionMode 不是有效的授权档位。');
  if (
    value.reasoningEffort !== undefined &&
    !['auto', 'off', 'low', 'medium', 'high', 'max'].includes(value.reasoningEffort)
  )
    fail('INVALID_REASONING_EFFORT', 'reasoningEffort 不是有效的推理等级。');
  if (value.fastMode !== undefined && typeof value.fastMode !== 'boolean')
    fail('INVALID_FAST_MODE', 'fastMode 请使用布尔值。');
  return messageContent(value, CHAT_LIMITS.text);
}

export function validateImportInput(value) {
  object(value, ['migrationId', 'conversations'], '迁移请求');
  const migrationId = validateChatId(value.migrationId, 'migrationId');
  if (
    !Array.isArray(value.conversations) ||
    value.conversations.length > CHAT_LIMITS.importConversations
  )
    fail('IMPORT_LIMIT_EXCEEDED', '每次迁移最多接受 200 个会话。');
  let count = 0;
  const conversationIds = new Set();
  const messageIds = new Set();
  const conversations = value.conversations.map((entry) => {
    object(entry, ['id', 'projectId', 'title', 'messages', 'source'], '迁移会话');
    const id = validateChatId(entry.id, 'conversation.id');
    if (conversationIds.has(id)) fail('MIGRATION_CONFLICT', '迁移内容包含重复会话 ID。', 409);
    conversationIds.add(id);
    if (!Array.isArray(entry.messages)) fail('INVALID_REQUEST', '迁移会话的 messages 应为数组。');
    count += entry.messages.length;
    if (count > CHAT_LIMITS.importMessages)
      fail('IMPORT_LIMIT_EXCEEDED', '每次迁移的消息总数最多为 2000 条。');
    const messages = entry.messages.map((message) => {
      object(message, ['id', 'role', 'text', 'attachments'], '迁移消息');
      if (message.role !== 'user' && message.role !== 'assistant')
        fail('INVALID_MESSAGE_ROLE', '迁移消息 role 仅接受 user 或 assistant。');
      const content = messageContent(message, CHAT_LIMITS.importText, true);
      if (messageIds.has(content.id)) fail('MESSAGE_CONFLICT', '迁移内容包含重复消息 ID。', 409);
      messageIds.add(content.id);
      return {
        id: content.id,
        role: message.role,
        text: content.text,
        attachments: content.attachments,
      };
    });
    const result = {
      id,
      projectId: validateChatId(entry.projectId, 'projectId'),
      title: title(entry.title),
      messages,
    };
    if (entry.source !== undefined) {
      object(entry.source, ['legacyProjectId', 'legacyProjectName'], '迁移来源');
      const { legacyProjectId, legacyProjectName } = entry.source;
      if (typeof legacyProjectId !== 'string' || typeof legacyProjectName !== 'string')
        fail('INVALID_IMPORT_SOURCE', '迁移来源项目 ID 和名称应为字符串。');
      result.source = { legacyProjectId, legacyProjectName };
    }
    return result;
  });
  return { migrationId, conversations };
}
