import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileText,
  Folder,
  FolderPlus,
  MessageCircle,
  Paperclip,
  Plus,
  Server,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { Badge, IconButton } from '../components';
import type { Conversation, Project, UpdateWorkspace } from '../domain/types';
import { modelGatewayClient, type GatewayModel } from '../gateway-runtime';

export const SELECTED_MODEL_KEY = 'm-aigent.selected-model';

const suggestions = [
  {
    id: 'project',
    icon: FolderPlus,
    color: 'amber',
    title: '新建项目',
    description: '取一个名字，创建目录并开始对话',
  },
  {
    id: 'chat',
    icon: MessageCircle,
    color: 'teal',
    title: '新建会话',
    description: '在 root 默认目录，直接开始聊聊',
  },
  {
    id: 'continue',
    icon: Sparkles,
    color: 'purple',
    title: '继续推进',
    description: '选择项目目录，接着上次的对话',
  },
] as const;

export function ChatPage({
  project,
  conversation,
  update,
  notify,
  hints,
  connected,
  chatReady,
  sending,
  sendMessage,
  retryMessage,
  openMigration,
  rootDirectory,
  openNewProject,
  newRootConversation,
  openContinue,
  openStatus,
}: {
  project: Project;
  conversation: Conversation;
  update: UpdateWorkspace;
  notify: (text: string) => void;
  hints: boolean;
  connected: boolean;
  chatReady: boolean;
  sending: boolean;
  sendMessage: (
    project: Project,
    conversation: Conversation,
    text: string,
    attachments: string[],
    model?: string,
  ) => Promise<boolean>;
  retryMessage: (id: string) => void;
  openMigration: () => void;
  rootDirectory: string;
  openNewProject: () => void;
  newRootConversation: () => void;
  openContinue: () => void;
  openStatus: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<string[]>([]);
  // Model selection comes straight from Magpie's service interface
  // (/v1/models via the gateway client); the choice persists locally.
  const [models, setModels] = useState<GatewayModel[] | null>(null);
  const [modelError, setModelError] = useState('');
  const [selectedModel, setSelectedModel] = useState(
    () => localStorage.getItem(SELECTED_MODEL_KEY) ?? '',
  );
  useEffect(() => {
    let alive = true;
    modelGatewayClient
      .models()
      .then((result) => {
        if (!alive) return;
        setModels(result.models);
        setModelError('');
        setSelectedModel((current) => {
          if (current && result.models.some((model) => model.id === current)) return current;
          const next = result.models[0]?.id ?? '';
          if (next) localStorage.setItem(SELECTED_MODEL_KEY, next);
          return next;
        });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setModels([]);
        setModelError(error instanceof Error ? error.message : '模型列表读取失败。');
      });
    return () => {
      alive = false;
    };
  }, []);
  const chooseModel = (id: string) => {
    setSelectedModel(id);
    if (id) localStorage.setItem(SELECTED_MODEL_KEY, id);
    else localStorage.removeItem(SELECTED_MODEL_KEY);
  };
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const messageEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setDraft('');
    setAttachments([]);
  }, [conversation.id]);
  useEffect(() => {
    messageEnd.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [conversation.messages.length]);
  const sendLock = useRef(false);
  const writable = conversation.storage === 'server' && chatReady;
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (sendLock.current || sending || !writable || (!draft.trim() && attachments.length === 0))
      return;
    sendLock.current = true;
    try {
      const accepted = await sendMessage(
        project,
        conversation,
        draft.trim(),
        attachments,
        selectedModel || undefined,
      );
      if (accepted) {
        setDraft('');
        setAttachments([]);
        textarea.current?.focus();
      }
    } finally {
      sendLock.current = false;
    }
  }
  return (
    <div className="chat-layout">
      <section className="conversation-panel" aria-label="项目对话">
        <div className="conversation-header">
          <div>
            <span className={`project-icon folder-${project.color}`}>
              <Folder size={18} />
            </span>
            <div>
              <h2>{conversation.title}</h2>
              <span className="conversation-directory" title={project.directory}>
                {project.directory}
              </span>
            </div>
          </div>
          <div className="conversation-header-actions">
            <Badge>
              {project.kind === 'root'
                ? 'root 默认对话'
                : project.kind === 'project'
                  ? '项目空间'
                  : '浏览器示例'}
            </Badge>
            <IconButton
              icon={Star}
              className={project.favorite ? 'is-favorite' : ''}
              label={project.favorite ? '取消收藏项目' : '收藏项目'}
              onClick={() =>
                update((current) => ({
                  ...current,
                  projects: current.projects.map((item) =>
                    item.id === project.id ? { ...item, favorite: !item.favorite } : item,
                  ),
                }))
              }
            />
          </div>
        </div>
        <div className={`conversation-body ${conversation.messages.length ? 'has-messages' : ''}`}>
          {conversation.messages.length === 0 ? (
            <div className="welcome">
              <h1>开始对话</h1>
              <div className="suggestion-grid">
                {suggestions.map(({ id, icon: Icon, color, title, description }) => (
                  <button
                    type="button"
                    key={title}
                    className="suggestion-card"
                    aria-label={id === 'chat' ? '在 root 目录新建会话' : title}
                    onClick={
                      id === 'project'
                        ? openNewProject
                        : id === 'continue'
                          ? openContinue
                          : newRootConversation
                    }
                  >
                    <span className={`suggestion-icon ${color}`}>
                      <Icon size={19} strokeWidth={1.6} />
                    </span>
                    <strong>{title}</strong>
                    {hints && <span className="suggestion-description">{description}</span>}
                    <ArrowUpRight size={14} className="suggestion-arrow" />
                  </button>
                ))}
              </div>
              <div className="welcome-footnote">
                <Folder size={13} />
                <span>
                  新建会话使用 <code>{rootDirectory}</code>；新建项目会创建独立目录
                </span>
              </div>
            </div>
          ) : (
            <div className="messages" aria-live="polite">
              {conversation.messages.map((message) => (
                <article key={message.id} className={`message message-${message.role}`}>
                  <span
                    className={`message-avatar ${message.role === 'assistant' ? 'assistant-avatar' : ''}`}
                  >
                    {message.role === 'assistant' ? <Sparkles size={17} /> : 'Y'}
                  </span>
                  <div className="message-content">
                    <div className="message-author">
                      {message.role === 'assistant' ? 'M·Aigent' : '你'}
                      {message.role === 'assistant' && (
                        <Badge>
                          {message.kind === 'receipt'
                            ? '存储回执'
                            : message.kind === 'legacy'
                              ? '旧版记录'
                              : message.status === 'failed'
                                ? '调用失败'
                                : 'AI 回复'}
                        </Badge>
                      )}
                    </div>
                    {message.text && <p>{message.text}</p>}
                    {message.role === 'user' && conversation.storage === 'server' && (
                      <div className={`message-delivery delivery-${message.status ?? 'completed'}`}>
                        <span>
                          {message.status === 'sending'
                            ? '发送中…'
                            : message.status === 'failed'
                              ? message.outcomeUnknown
                                ? '结果待核对'
                                : '发送失败'
                              : '服务端已保存'}
                        </span>
                        {message.status === 'failed' && (
                          <button
                            type="button"
                            aria-label="核对并重试消息"
                            onClick={() => retryMessage(message.id)}
                          >
                            核对并重试
                          </button>
                        )}
                        {message.error && <small>{message.error}</small>}
                      </div>
                    )}
                    {message.attachments?.map((name, index) => (
                      <div className="message-attachment" key={`${name}-${index}`}>
                        <Paperclip size={14} />
                        {name}
                        <small>仅名称</small>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
              <div ref={messageEnd} />
            </div>
          )}
        </div>
        <div className="composer-area">
          <form className="composer" onSubmit={send}>
            {attachments.length > 0 && (
              <div className="attachment-list">
                {attachments.map((name, index) => (
                  <span className="attachment-chip" key={`${name}-${index}`}>
                    <FileText size={13} />
                    {name}
                    <button
                      type="button"
                      aria-label={`移除附件 ${name}`}
                      onClick={() => setAttachments((items) => items.filter((_, i) => i !== index))}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              ref={textarea}
              aria-label="消息内容"
              placeholder={
                project.kind === 'root'
                  ? '今天想做些什么？直接聊聊，或先新建一个项目。'
                  : `继续聊聊「${project.name}」，这次想推进什么？`
              }
              maxLength={4000}
              disabled={!writable}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <div className="composer-toolbar">
              <div className="composer-tools">
                <IconButton
                  icon={Plus}
                  label="选择演示附件"
                  disabled={!writable || sending}
                  onClick={() => fileInput.current?.click()}
                />
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  aria-label="演示附件选择"
                  onChange={(event) => {
                    const names = Array.from(event.target.files ?? []).map((file) => file.name);
                    if (names.some((name) => name.length > 255)) {
                      notify('附件名称请控制在 255 字符以内。');
                      return;
                    }
                    setAttachments((items) => [...items, ...names].slice(0, 6));
                    notify('附件仅保留名称，不读取内容，也不会上传。');
                    event.target.value = '';
                  }}
                />
                <span className="composer-tool-separator" />
                {models === null ? (
                  <span className="model-placeholder" title="正在从 Magpie 读取模型列表">
                    <span className="model-dot" />
                    读取模型中…
                  </span>
                ) : models.length === 0 ? (
                  <span className="model-placeholder model-empty">
                    <span className="model-dot" />
                    {modelError ? '模型列表不可用' : '尚无可用模型'}
                    <a href="/magpie/" target="_blank" rel="noreferrer">
                      去 Magpie 添加供应商
                    </a>
                  </span>
                ) : (
                  <label className="model-picker" title="模型来自内置 Magpie 服务接口">
                    <span className="model-dot" />
                    <select
                      aria-label="选择模型"
                      value={selectedModel}
                      onChange={(event) => chooseModel(event.target.value)}
                    >
                      {models.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.id}
                          {model.contextWindow
                            ? ` · ${Math.round(model.contextWindow / 1000)}K`
                            : ''}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={12} />
                  </label>
                )}
              </div>
              <div className="composer-send">
                <span>Enter 发送</span>
                <button
                  type="submit"
                  className="send-button"
                  disabled={!writable || sending || (!draft.trim() && attachments.length === 0)}
                  aria-label="发送消息"
                >
                  <ArrowUp size={20} strokeWidth={1.8} />
                </button>
              </div>
            </div>
          </form>
          <div className="composer-footnote">
            <ShieldCheck size={12} />
            {conversation.storage === 'server' ? (
              <span>会话保存在服务端</span>
            ) : (
              <button
                type="button"
                className="composer-history-link"
                aria-label="在设置中管理旧会话"
                title="旧记录保持只读，可在设置中迁移后继续发送"
                onClick={openMigration}
              >
                只读记录
              </button>
            )}
            <span className="composer-keyboard-note">Shift + Enter 换行</span>
          </div>
        </div>
      </section>
      <aside className="project-context" aria-label="项目概览">
        <div className="context-section">
          <div className="context-heading">
            <h3>项目空间</h3>
            <span className="tiny-dot" />
          </div>
          <div className="context-project-icon">
            <Folder size={25} strokeWidth={1.5} />
            <span>
              <Check size={11} />
            </span>
          </div>
          <h4>{project.name}</h4>
          <p className="context-description">
            {project.kind === 'root'
              ? '未指定项目时，从 root 目录开始。'
              : '一个项目，一个独立文件夹。'}
            <br />
            {conversation.storage === 'server'
              ? '会话和消息由 Node 主脑保存。'
              : '旧版记录保存在当前浏览器。'}
          </p>
          <div className="context-directory">
            <Folder size={13} />
            <code>{project.directory}</code>
          </div>
          <span className="directory-note">
            {project.directoryStatus === 'ready'
              ? project.kind === 'root'
                ? '默认工作目录 · 已核对'
                : '真实项目目录 · 已就绪'
              : project.directoryStatus === 'missing'
                ? '目录已缺失 · 继续前需检查'
                : project.kind
                  ? '目录待核对 · 等待 Node.js 服务'
                  : '旧版规划目录 · 未创建'}
          </span>
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>空间概览</h3>
            <MessageCircle size={14} />
          </div>
          <div className="context-stat">
            <span>项目对话</span>
            <strong>{project.conversations.length.toString().padStart(2, '0')}</strong>
          </div>
          <div className="context-stat">
            <span>对话消息</span>
            <strong>
              {project.conversations
                .reduce((sum, chat) => sum + chat.messages.length, 0)
                .toString()
                .padStart(2, '0')}
            </strong>
          </div>
          <div className="context-stat">
            <span>真实执行任务</span>
            <strong>00</strong>
          </div>
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>工作环境</h3>
            <button type="button" onClick={openStatus} aria-label="查看设备状态">
              <ArrowUpRight size={15} />
            </button>
          </div>
          <div className="environment-row">
            <span className="environment-icon">
              <Server size={17} />
            </span>
            <div>
              Node.js 主脑
              <small>
                {connected && chatReady
                  ? '目录与会话存储已接入'
                  : connected
                    ? '目录已接入 · 会话连接中'
                    : '等待 Node.js 服务连接'}
              </small>
            </div>
            <span className={connected ? 'online-dot' : 'offline-dot'} />
          </div>
          <div className="environment-row">
            <span className="environment-icon">
              <Smartphone size={17} />
            </span>
            <div>
              Android 设备<small>等待设备适配</small>
            </div>
            <span className="offline-dot" />
          </div>
        </div>
      </aside>
    </div>
  );
}
