import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../server/errors.mjs';

// Workspace file/shell builtins for the agent loop. Every path is confined
// to the conversation's project directory (root project = workspace root):
// relative paths only, lexical `../` rejection, and realpath checks so a
// symlink inside the project cannot escape it. Errors that are known to
// have had no side effect carry details.knownFailure so the runtime records
// `failed` instead of `outcome_unknown`.

export const FILE_READ_MAX_BYTES = 256 * 1024;
export const FILE_WRITE_MAX_BYTES = 256 * 1024;
export const FILE_LIST_MAX_ENTRIES = 500;
export const SHELL_DEFAULT_TIMEOUT_MS = 60_000;
export const SHELL_MAX_TIMEOUT_MS = 110_000;
export const SHELL_OUTPUT_MAX_BYTES = 64 * 1024;

export const knownToolError = (status, code, message) =>
  new AppError(status, code, message, { knownFailure: true });
const inside = (root, target) => target === root || target.startsWith(`${root}${path.sep}`);

export async function projectRoot(resolveProjectDirectory, context) {
  if (!context?.projectId)
    throw knownToolError(
      500,
      'PROJECT_CONTEXT_MISSING',
      '工具上下文缺少 projectId，无法确定项目目录，已拒绝执行（不会回落到工作根）。',
    );
  const directory = await resolveProjectDirectory(context.projectId);
  if (typeof directory !== 'string' || !directory)
    throw knownToolError(404, 'PROJECT_DIRECTORY_NOT_FOUND', '当前会话所属项目目录不存在。');
  let root;
  try {
    root = await realpath(directory);
    const stat = await lstat(root);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw knownToolError(404, 'PROJECT_DIRECTORY_NOT_FOUND', '当前会话所属项目目录不存在。');
  }
  return root;
}

export function lexicalTarget(root, relative) {
  if (typeof relative !== 'string' || relative.includes('\0'))
    throw knownToolError(400, 'INVALID_TOOL_PATH', '路径应为项目目录内的相对路径。');
  const value = relative.trim() === '' ? '.' : relative;
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\'))
    throw knownToolError(403, 'PATH_OUTSIDE_PROJECT', '仅接受项目目录内的相对路径，不接受绝对路径。');
  const target = path.resolve(root, value);
  if (!inside(root, target))
    throw knownToolError(403, 'PATH_OUTSIDE_PROJECT', '路径超出当前项目目录，已拒绝。');
  return target;
}

export async function existingTarget(root, relative) {
  const target = lexicalTarget(root, relative);
  let actual;
  try {
    actual = await realpath(target);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) {
      // A dangling symlink (target missing, e.g. /etc/hostname on
      // Android) realpaths to ENOENT; report the symlink refusal,
      // not a plain not-found (3.6.5).
      const stat = await lstat(target).catch(() => null);
      if (stat?.isSymbolicLink())
        throw knownToolError(
          403,
          'PATH_OUTSIDE_PROJECT',
          '路径是符号链接且指向项目目录外或不存在的目标，已拒绝。',
        );
      throw knownToolError(404, 'TOOL_PATH_NOT_FOUND', `项目内不存在该路径：${relative}`);
    }
    throw knownToolError(400, 'TOOL_PATH_INVALID', '路径无法解析。');
  }
  if (!inside(root, actual))
    throw knownToolError(403, 'PATH_OUTSIDE_PROJECT', '路径经符号链接指向项目目录外，已拒绝。');
  return actual;
}

export const displayPath = (root, target) => path.relative(root, target) || '.';

/**
 * Builtin definitions for file_read / file_list / file_write / shell_exec.
 * resolveProjectDirectory(projectId) -> absolute directory (host-resolved
 * from the session; the model never supplies it).
 */

/**
 * 3.4.5: on Android there is no node executable (W^X); a plain
 * `node ...` shell command is routed to the host's independent
 * Node process (host.node.exec) instead of /system/bin/sh.
 * Only a single simple command qualifies — shell metacharacters
 * mean it is a real shell pipeline and stays with sh (where node
 * honestly will not be found). Returns argv after `node`, or null.
 */
export function parseNodeCommand(command) {
  if (typeof command !== 'string') return null;
  const text = command.trim();
  if (!/^node(\s|$)/.test(text)) return null;
  if (/[|;&<>$`\n]/.test(text.replace(/'[^']*'|"[^"]*"/g, ''))) return null;
  const argv = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    argv.push(match[1] ?? (match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3]));
  }
  if (argv[0] !== 'node') return null;
  return argv.slice(1);
}

export function workspaceToolDefinitions(resolveProjectDirectory, options = {}) {
  return [
    {
      id: 'file.read',
      name: 'file_read',
      description:
        '读取当前项目目录内一个 UTF-8 文本文件。path 为相对路径；内容超过上限时截断并标记 truncated。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          maxBytes: { type: 'integer', minimum: 1, maximum: FILE_READ_MAX_BYTES },
        },
        required: ['path'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = await existingTarget(root, args.path);
        const stat = await lstat(target);
        if (!stat.isFile()) throw knownToolError(400, 'TOOL_PATH_NOT_FILE', '该路径不是文件。');
        const maxBytes = args.maxBytes ?? 64 * 1024;
        const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
            throw knownToolError(409, 'TOOL_PATH_CHANGED', '文件在读取时发生变化，请重试。');
          const buffer = Buffer.alloc(Math.min(maxBytes, opened.size));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const slice = buffer.subarray(0, bytesRead);
          if (slice.includes(0))
            throw knownToolError(415, 'TOOL_BINARY_FILE', '该文件疑似二进制，file_read 仅读取文本。');
          return {
            path: displayPath(root, target),
            projectRoot: root,
            content: new TextDecoder('utf-8').decode(slice),
            size: opened.size,
            bytesRead,
            truncated: opened.size > bytesRead,
          };
        } finally {
          await handle.close();
        }
      },
    },
    {
      id: 'file.list',
      name: 'file_list',
      description: '列出当前项目目录内某个目录的条目。path 缺省为项目根目录；条目数有上限。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', maxLength: 1024 },
          maxEntries: { type: 'integer', minimum: 1, maximum: FILE_LIST_MAX_ENTRIES },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = await existingTarget(root, args.path ?? '.');
        const stat = await lstat(target);
        if (!stat.isDirectory()) throw knownToolError(400, 'TOOL_PATH_NOT_DIRECTORY', '该路径不是目录。');
        const maxEntries = args.maxEntries ?? 200;
        const entries = [];
        let truncated = false;
        const directory = await opendir(target);
        for await (const entry of directory) {
          if (entries.length >= maxEntries) {
            truncated = true;
            break;
          }
          const type = entry.isDirectory()
            ? 'directory'
            : entry.isSymbolicLink()
              ? 'symlink'
              : entry.isFile()
                ? 'file'
                : 'other';
          let size = null;
          if (type === 'file') {
            try {
              size = (await lstat(path.join(target, entry.name))).size;
            } catch {
              size = null;
            }
          }
          entries.push({ name: entry.name, type, ...(size === null ? {} : { size }) });
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        return { path: displayPath(root, target), projectRoot: root, entries, truncated };
      },
    },
    {
      id: 'file.write',
      name: 'file_write',
      description:
        '把文本写入当前项目目录内的文件（相对路径，父目录自动创建）。mode=overwrite 覆盖，append 追加。生成图片/视频/音频等媒体文件后，在回复里用 ![说明](相对路径) 引用即可展示播放，普通文件（含 .tar.gz/.zip 压缩包、.patch）用 [文件名](项目内相对路径) 给出可下载文件卡片——这就是把文件发给用户的方式，不需要另外的上传工具，不要用绝对路径。',
      sideEffects: 'write',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          content: { type: 'string', maxLength: FILE_WRITE_MAX_BYTES },
          mode: { type: 'string', enum: ['overwrite', 'append'] },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const bytes = Buffer.byteLength(args.content, 'utf8');
        if (bytes > FILE_WRITE_MAX_BYTES)
          throw knownToolError(
            413,
            'TOOL_WRITE_TOO_LARGE',
            `写入内容超过 ${FILE_WRITE_MAX_BYTES} 字节上限。`,
          );
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = lexicalTarget(root, args.path);
        if (target === root)
          throw knownToolError(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作文件写入。');
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        const actualParent = await realpath(parent).catch(() => null);
        if (!actualParent || !inside(root, actualParent))
          throw knownToolError(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
        const finalTarget = path.join(actualParent, path.basename(target));
        const existing = await lstat(finalTarget).catch((error) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (existing?.isSymbolicLink())
          throw knownToolError(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
        if (existing && !existing.isFile())
          throw knownToolError(400, 'TOOL_PATH_NOT_FILE', '该路径不是文件。');
        const flags =
          constants.O_WRONLY |
          constants.O_CREAT |
          (constants.O_NOFOLLOW ?? 0) |
          (args.mode === 'append' ? constants.O_APPEND : constants.O_TRUNC);
        const handle = await open(finalTarget, flags, 0o644);
        try {
          await handle.write(args.content, null, 'utf8');
          const stat = await handle.stat();
          return {
            path: displayPath(root, finalTarget),
            projectRoot: root,
            bytesWritten: bytes,
            size: stat.size,
            mode: args.mode ?? 'overwrite',
          };
        } finally {
          await handle.close();
        }
      },
    },
    {
      id: 'shell.exec',
      name: 'shell_exec',
      description:
        '在当前项目目录内执行一条 shell 命令并返回 stdout/stderr 与退出码。命令有超时与输出上限；环境变量最小化。Android 上 `node <脚本/--test/-e ...>` 走宿主独立 Node 进程（.js/.mjs/.cjs/.ts、node --test 均可），不影响当前服务。生成的文件在回复里用 ![说明](相对路径) 引用展示媒体，或用 [文件名](项目内相对路径) 给出可下载文件卡片（含 .tar.gz/.zip/.patch；不要用绝对路径，这就是发文件给用户的方式）。',
      sideEffects: 'execute',
      risk: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', minLength: 1, maxLength: 4000 },
          timeoutMs: {
            type: 'integer',
            minimum: 100,
            maximum: SHELL_MAX_TIMEOUT_MS,
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const timeoutMs = args.timeoutMs ?? SHELL_DEFAULT_TIMEOUT_MS;
        // Android: `node ...` runs in the host's independent Node
        // process (3.4.5), never in the service process.
        const nodeArgv = options.nodeExec ? parseNodeCommand(args.command) : null;
        if (nodeArgv) {
          const result = await options.nodeExec(nodeArgv, root, timeoutMs, context);
          return { command: args.command, cwd: root, projectRoot: root, ...result };
        }
        const windows = process.platform === 'win32';
        const env = windows
          ? {
              PATH: process.env.PATH ?? '',
              SystemRoot: process.env.SystemRoot ?? '',
              TEMP: process.env.TEMP ?? root,
              TMP: process.env.TMP ?? root,
            }
          : {
              PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
              HOME: root,
              LANG: process.env.LANG ?? 'C.UTF-8',
              TERM: 'dumb',
            };
        return await new Promise((resolve, reject) => {
          const child = spawn(
            windows ? process.env.ComSpec || 'cmd.exe' : process.platform === 'android' ? '/system/bin/sh' : '/bin/sh',
            windows ? ['/d', '/s', '/c', args.command] : ['-c', args.command],
            {
              cwd: root,
              env,
              detached: !windows,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          );
          let stdout = Buffer.alloc(0);
          let stderr = Buffer.alloc(0);
          let truncated = false;
          let timedOut = false;
          let settled = false;
          const collect = (current, chunk) => {
            if (current.length >= SHELL_OUTPUT_MAX_BYTES) {
              truncated = true;
              return current;
            }
            const next = Buffer.concat([current, chunk]);
            if (next.length > SHELL_OUTPUT_MAX_BYTES) truncated = true;
            return next.subarray(0, SHELL_OUTPUT_MAX_BYTES);
          };
          child.stdout.on('data', (chunk) => (stdout = collect(stdout, chunk)));
          child.stderr.on('data', (chunk) => (stderr = collect(stderr, chunk)));
          const killTree = (signal) => {
            try {
              if (!windows && child.pid) process.kill(-child.pid, signal);
              else child.kill(signal);
            } catch {
              try {
                child.kill(signal);
              } catch {}
            }
          };
          let killTimer = null;
          const stop = () => {
            killTree('SIGTERM');
            killTimer = setTimeout(() => killTree('SIGKILL'), 2000);
            killTimer.unref?.();
          };
          const timer = setTimeout(() => {
            timedOut = true;
            stop();
          }, timeoutMs);
          const onAbort = () => stop();
          if (context.signal?.aborted) stop();
          else context.signal?.addEventListener('abort', onAbort, { once: true });
          child.on('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            context.signal?.removeEventListener('abort', onAbort);
            reject(knownToolError(500, 'SHELL_SPAWN_FAILED', `命令启动失败：${error.message}`));
          });
          child.on('close', (exitCode, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            context.signal?.removeEventListener('abort', onAbort);
            resolve({
              command: args.command,
              cwd: root,
              projectRoot: root,
              exitCode,
              signal,
              stdout: stdout.toString('utf8'),
              stderr: stderr.toString('utf8'),
              truncated,
              timedOut,
              ...(exitCode === 126 && /permission denied/i.test(stderr.toString('utf8'))
                ? {
                    hint: 'exit 126 + Permission denied：Android 上多为 SELinux W^X 禁止执行 App 数据目录文件（非 chmod 问题）。改用注册工具（http_fetch/json_query/script_run/sqlite_*）或系统命令，不要往数据目录丢二进制。',
                    likelySelinux: process.platform === 'android',
                  }
                : {}),
              ...(timedOut ? { timeoutMs } : {}),
            });
          });
        });
      },
    },
  ];
}
