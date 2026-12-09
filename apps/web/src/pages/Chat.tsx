import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  Folder,
  FolderPlus,
  MessageCirclePlus,
  MoreHorizontal,
  Square,
  Paperclip,
  Plus,
  RotateCcw,
  Server,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { Badge, IconButton } from '../components';
import type { ChatMessage, Conversation, Project, UpdateWorkspace } from '../domain/types';
import { modelGatewayClient, type GatewayModel } from '../gateway-runtime';

export const SELECTED_MODEL_KEY = 'm-aigent.selected-model';

function messageTime(message: ChatMessage) {
  if (!message.createdAt) return '';
  const date = new Date(message.createdAt);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function ChatPage({
  project,
  projects,
  conversation,
  update,
  notify,
  hints,
  connected,
  chatReady,
  sending,
  streaming,
  stopStreaming,
  sendMessage,
  retryMessage,
  openMigration,
  openNewProject,
  newConversation,
  selectProject,
  selectConversation,
  openContinue,
  openStatus,
}: {
  project: Project;
  projects: Project[];
  conversation: Conversation;
  update: UpdateWorkspace;
  notify: (text: string) => void;
  hints: boolean;
  connected: boolean;
  chatReady: boolean;
  sending: boolean;
  streaming?: { text: string; reasoning: string };
  stopStreaming?: () => void;
  sendMessage: (
    project: Project,
    conversation: Conversation,
    text: string,
    attachments: string[],
    model?: string,
  ) => Promise<boolean>;
  retryMessage: (id: string) => void;
  openMigration: () => void;
  openNewProject: () => void;
  newConversation: () => void;
  selectProject: (project: Project) => void;
  selectConversation: (conversationId: string) => void;
  openContinue: () => void;
  openStatus: () => void;
}) {
  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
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
  }, [conversation.messages.length, streaming?.text]);

  const realProjects = projects.filter((item) => item.kind === 'project');
  const isRoot = project.kind === 'root';
  const isProject = project.kind === 'project';
  const sendLock = useRef(false);
  // No forced project creation: the root/default project is a normal
  // place to chat. Creating a project is an optional entry, not a gate.
  const writable = (isRoot || isProject) && conversation.storage === 'server' && chatReady;

  async function deliver(text: string, files: string[]) {
    if (sendLock.current || sending || !writable || (!text.trim() && files.length === 0))
      return false;
    sendLock.current = true;
    try {
      return await sendMessage(
        project,
        conversation,
        text.trim(),
        files,
        selectedModel || undefined,
      );
    } finally {
      sendLock.current = false;
    }
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (await deliver(draft, attachments)) {
      setDraft('');
      setAttachments([]);
      textarea.current?.focus();
    }
  }
  function retryFailed(index: number) {
    const previous = [...conversation.messages.slice(0, index)]
      .reverse()
      .find((message) => message.role === 'user');
    if (previous) void deliver(previous.text, previous.attachments ?? []);
  }

  return (
    <div className="chat-layout">
      <section className="conversation-panel" aria-label="项目对话">
        <div className="conversation-header">
          <div className="conversation-header-main">
            <span className={`project-icon folder-${project.color}`}>
              <Folder size={16} />
            </span>
            <div className="conversation-header-titles">
              <h2>
                {isRoot ? '默认对话' : project.name}
                <span className="conversation-header-sep">·</span>
                <span className="conversation-header-chat">{conversation.title}</span>
              </h2>
            </div>
          </div>
          <div className="conversation-header-actions">
            {(isProject || isRoot) && (
              <IconButton icon={MessageCirclePlus} label="新建会话" onClick={newConversation} />
            )}
            <div className="chat-menu-wrap">
              <IconButton
                icon={MoreHorizontal}
                label="对话菜单"
                onClick={() => setMenuOpen((open) => !open)}
              />
              {menuOpen && (
                <div className="chat-menu" role="menu" aria-label="对话菜单">
                  <label className="chat-menu-row">
                    <span>项目</span>
                    <select
                      aria-label="切换项目"
                      value={project.id}
                      onChange={(event) => {
                        const next = projects.find((item) => item.id === event.target.value);
                        if (next) selectProject(next);
                        setMenuOpen(false);
                      }}
                    >
                      {projects
                        .filter((item) => item.kind === 'root')
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            默认对话
                          </option>
                        ))}
                      {realProjects.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                      {!isRoot && !realProjects.some((item) => item.id === project.id) && (
                        <option value={project.id}>{project.name}</option>
                      )}
                    </select>
                  </label>
                  {project.conversations.length > 1 && (
                    <label className="chat-menu-row">
                      <span>对话</span>
                      <select
                        aria-label="切换对话"
                        value={conversation.id}
                        onChange={(event) => {
                          selectConversation(event.target.value);
                          setMenuOpen(false);
                        }}
                      >
                        {project.conversations.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {isRoot && realProjects.length > 0 && (
                    <button
                      type="button"
                      className="chat-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        openContinue();
                      }}
                    >
                      选择已有项目
                    </button>
                  )}
                  <button
                    type="button"
                    className="chat-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      openNewProject();
                    }}
                  >
                    <FolderPlus size={14} /> 创建新项目
                  </button>
                  {isProject && (
                    <button
                      type="button"
                      className="chat-menu-item"
                      onClick={() => {
                        setMenuOpen(false);
                        update((current) => ({
                          ...current,
                          projects: current.projects.map((item) =>
                            item.id === project.id ? { ...item, favorite: !item.favorite } : item,
                          ),
                        }));
                      }}
                    >
                      <Star size={14} /> {project.favorite ? '取消收藏项目' : '收藏项目'}
                    </button>
                  )}
                  <div className="chat-menu-note" title={project.directory}>
                    {project.directory}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="conversation-body has-messages">
          <div className="messages" aria-live="polite">
            {isRoot && conversation.messages.length === 0 && (
              <div className="chat-empty">
                <span className="chat-empty-icon">
                  <Sparkles size={20} />
                </span>
                <strong>直接开始对话</strong>
                {hints && <span>下面输入就能聊，对话保存在默认项目里；想分开管理可创建项目。</span>}
              </div>
            )}
            {isProject && conversation.messages.length === 0 && (
              <div className="chat-empty">
                <span className="chat-empty-icon">
                  <Sparkles size={20} />
                </span>
                <strong>在「{project.name}」开始对话</strong>
                {hints && <span>消息会保存在这个项目里，下面输入就能聊。</span>}
              </div>
            )}
            {conversation.messages.map((message, index) => {
              const failedAssistant = message.role === 'assistant' && message.status === 'failed';
              const receipt = message.role === 'assistant' && message.kind === 'receipt';
              return (
                <article
                  key={message.id}
                  className={`message message-${message.role}${failedAssistant ? ' message-failed' : ''}${receipt ? ' message-receipt' : ''}`}
                >
                  {message.role === 'assistant' && !receipt && (
                    <span className="message-avatar assistant-avatar" aria-hidden="true">
                      <Sparkles size={15} />
                    </span>
                  )}
                  <div className="message-content">
                    {message.role === 'assistant' && !receipt && !failedAssistant && (
                      <div className="message-author">
                        M·Aigent
                        {message.kind === 'legacy' && <Badge>旧版记录</Badge>}
                        {messageTime(message) && (
                          <time className="message-time">{messageTime(message)}</time>
                        )}
                      </div>
                    )}
                    {failedAssistant ? (
                      <div className="message-error" role="alert">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <div className="message-error-text">
                          <strong>模型调用失败</strong>
                          <span>
                            {message.text.replace(/^模型调用失败[：:]/, '') || '上游没有返回。'}
                          </span>
                        </div>
                        {(isProject || isRoot) && (
                          <button
                            type="button"
                            className="message-retry"
                            aria-label="重试这条消息"
                            disabled={sending}
                            onClick={() => retryFailed(index)}
                          >
                            <RotateCcw size={13} />
                            重试
                          </button>
                        )}
                      </div>
                    ) : receipt ? (
                      <p className="message-receipt-text">
                        <span>存储回执</span>
                        {message.text}
                      </p>
                    ) : (
                      message.text && <p>{message.text}</p>
                    )}
                    {message.attachments?.map((name, attachmentIndex) => (
                      <div className="message-attachment" key={`${name}-${attachmentIndex}`}>
                        <Paperclip size={13} />
                        {name}
                        <small>仅名称</small>
                      </div>
                    ))}
                    {message.role === 'user' && (
                      <div className="message-meta">
                        {messageTime(message) && (
                          <time className="message-time">{messageTime(message)}</time>
                        )}
                        {message.status === 'sending' && <span>发送中…</span>}
                        {message.status === 'completed' && conversation.storage === 'server' && (
                          <span className="message-saved" aria-label="已保存">
                            <Check size={11} />
                          </span>
                        )}
                      </div>
                    )}
                    {message.role === 'user' && message.status === 'failed' && (
                      <div className="message-error" role="alert">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <div className="message-error-text">
                          <strong>{message.outcomeUnknown ? '发送结果待核对' : '发送失败'}</strong>
                          {message.error && <span>{message.error}</span>}
                        </div>
                        <button
                          type="button"
                          className="message-retry"
                          aria-label="核对并重试消息"
                          onClick={() => retryMessage(message.id)}
                        >
                          <RotateCcw size={13} />
                          核对并重试
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
            {sending && (
              <article className="message message-assistant message-streaming" aria-live="polite">
                <span className="message-avatar assistant-avatar" aria-hidden="true">
                  <Sparkles size={15} />
                </span>
                <div className="message-content">
                  <div className="message-author">
                    M·Aigent
                    <span className="streaming-status">
                      正在回复
                      <span className="streaming-dots" aria-hidden="true" />
                    </span>
                  </div>
                  {streaming?.reasoning ? (
                    <p className="streaming-reasoning">{streaming.reasoning}</p>
                  ) : null}
                  {streaming?.text ? <p>{streaming.text}</p> : null}
                </div>
              </article>
            )}
            <div ref={messageEnd} />
          </div>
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
              placeholder={isRoot ? '直接输入，开始对话…' : `在「${project.name}」里聊聊…`}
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
              {sending ? (
                <button
                  type="button"
                  className="send-button stop-button"
                  aria-label="停止生成"
                  onClick={() => stopStreaming?.()}
                >
                  <Square size={15} strokeWidth={2} />
                </button>
              ) : (
                <button
                  type="submit"
                  className="send-button"
                  disabled={!writable || (!draft.trim() && attachments.length === 0)}
                  aria-label="发送消息"
                >
                  <ArrowUp size={19} strokeWidth={2} />
                </button>
              )}
            </div>
          </form>
          <div className="composer-footnote">
            <ShieldCheck size={12} />
            {conversation.storage === 'server' ? (
              <span>会话保存在服务端 · Enter 发送，Shift + Enter 换行</span>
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
            {isRoot ? '默认项目，直接开聊；创建项目可分开管理。' : '一个项目，一个独立文件夹。'}
            <br />
            {conversation.storage === 'server'
              ? '会话和消息由 Node 主脑保存。'
              : '旧版记录保存在当前浏览器。'}
          </p>
          {
            <div className="context-directory">
              <Folder size={13} />
              <code>{project.directory}</code>
            </div>
          }
          <span className="directory-note">
            {isRoot
              ? '默认项目 · 直接开聊'
              : project.directoryStatus === 'ready'
                ? '真实项目目录 · 已就绪'
                : project.directoryStatus === 'missing'
                  ? '目录已缺失 · 继续前需检查'
                  : '目录待核对 · 等待 Node.js 服务'}
          </span>
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>空间概览</h3>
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
        </div>
        <div className="context-section">
          <div className="context-heading">
            <h3>工作环境</h3>
            <button type="button" onClick={openStatus} aria-label="查看设备状态">
              查看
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
