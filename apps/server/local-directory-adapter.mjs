import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { projectFolder } from '../shared/project-name.mjs';
import { AppError, operationError } from './errors.mjs';

export const CATALOG_FILE = 'catalog.json';
export const PROJECT_MARKER = '.m-aigent-project.json';
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const fold = (value) => value.toLocaleLowerCase('en-US');
const identity = (stat) => ({ dev: String(stat.dev), ino: String(stat.ino) });
const sameIdentity = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
const isIdentity = (value) =>
  value &&
  typeof value.dev === 'string' &&
  /^\d+$/.test(value.dev) &&
  typeof value.ino === 'string' &&
  /^\d+$/.test(value.ino);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const missing = (error) => error?.code === 'ENOENT';

export function validateOperationId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))
    throw new AppError(
      400,
      'INVALID_OPERATION_ID',
      'operationId 请使用 1–128 位字母、数字或 . _ : -，并以字母或数字开头。',
    );
  return value;
}

function validatedName(value) {
  if (typeof value !== 'string')
    throw new AppError(400, 'INVALID_PROJECT_NAME', '请填写字符串类型的项目名称。');
  try {
    const folder = projectFolder(value);
    return { name: value.normalize('NFKC').trim(), folder };
  } catch (error) {
    throw new AppError(400, 'INVALID_PROJECT_NAME', error.message, {}, { cause: error });
  }
}

/**
 * Local filesystem boundary only. The HTTP layer depends on initialize/getWorkspace/
 * createProject/getOperation/close, so a future Rust transport can replace this adapter.
 * No command execution, agent orchestration, or arbitrary path API lives here.
 * Single-instance storage: never share one dataDirectory between running processes.
 */
export class LocalDirectoryAdapter {
  constructor({ rootDirectory, dataDirectory }) {
    this.configuredRoot = path.resolve(rootDirectory);
    this.configuredData = path.resolve(dataDirectory);
    this.rootDirectory = this.configuredRoot;
    this.dataDirectory = this.configuredData;
    this.state = null;
    this.rootHandle = null;
    this.dataHandle = null;
    this.tail = Promise.resolve();
    this.closed = false;
  }

  async initialize() {
    if (this.state) return this;
    try {
      // First launch in the Android host (and any fresh MAIGENT_ROOT):
      // the workspace root may not exist yet. Create it instead of
      // failing initialization with ROOT_UNAVAILABLE.
      await mkdir(this.configuredRoot, { recursive: true });
      this.rootDirectory = await realpath(this.configuredRoot);
      const rootStat = await lstat(this.rootDirectory, { bigint: true });
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
        throw new AppError(503, 'ROOT_UNAVAILABLE', '项目根目录应为真实目录。');
      this.rootIdentity = identity(rootStat);
      this.rootHandle = await open(this.rootDirectory, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
      if (!sameIdentity(identity(await this.rootHandle.stat({ bigint: true })), this.rootIdentity))
        throw new AppError(409, 'ROOT_CHANGED', '项目根目录已变更，请检查根目录后重启服务。');

      await mkdir(this.configuredData, { recursive: true, mode: 0o700 });
      const dataStat = await lstat(this.configuredData, { bigint: true });
      if (!dataStat.isDirectory() || dataStat.isSymbolicLink())
        throw new AppError(
          503,
          'DATA_DIRECTORY_UNAVAILABLE',
          '数据目录应为真实目录，请检查数据目录配置。',
        );
      this.dataDirectory = await realpath(this.configuredData);
      this.dataIdentity = identity(dataStat);
      this.dataHandle = await open(this.dataDirectory, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
      if (!sameIdentity(identity(await this.dataHandle.stat({ bigint: true })), this.dataIdentity))
        throw new AppError(503, 'DATA_DIRECTORY_UNAVAILABLE', '数据目录在初始化时发生变更。');
      await this._assertRoot();
      await this._assertData();
      const loaded = await this._load();
      if (loaded !== undefined) {
        this._validateCatalog(loaded);
        this.state = loaded;
      } else {
        await this._persist({
          version: 1,
          rootDirectory: this.rootDirectory,
          rootIdentity: this.rootIdentity,
          projects: [],
          operations: [],
        });
      }
      for (const operation of [...this.state.operations]) {
        if (operation.status === 'pending') await this._recover(operation);
      }
      return this;
    } catch (error) {
      await Promise.allSettled([this.rootHandle?.close(), this.dataHandle?.close()]);
      this.rootHandle = null;
      this.dataHandle = null;
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        'DIRECTORY_ADAPTER_UNAVAILABLE',
        '目录适配器初始化失败，请检查根目录、数据目录和磁盘权限。',
        {},
        { cause: error },
      );
    }
  }

  _rootPath(folder = '') {
    // Linux dirfd anchoring prevents a root-path swap from redirecting mkdir outside
    // the opened root inode. Other platforms retain identity checks before/after IO.
    const base =
      process.platform === 'linux' ? `/proc/self/fd/${this.rootHandle.fd}` : this.rootDirectory;
    return folder ? path.join(base, folder) : base;
  }

  _dataPath(name) {
    const base =
      process.platform === 'linux' ? `/proc/self/fd/${this.dataHandle.fd}` : this.dataDirectory;
    return path.join(base, name);
  }

  async _assertRoot() {
    try {
      const stat = await lstat(this.rootDirectory, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        !sameIdentity(identity(stat), this.rootIdentity) ||
        (await realpath(this.rootDirectory)) !== this.rootDirectory ||
        (await realpath(this.configuredRoot)) !== this.rootDirectory
      )
        throw new Error('root identity changed');
    } catch (error) {
      throw new AppError(
        409,
        'ROOT_CHANGED',
        '项目根目录已被移动、替换或失去访问权限，请检查后重启服务。',
        {},
        { cause: error },
      );
    }
  }

  async _assertData() {
    try {
      const stat = await lstat(this.dataDirectory, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        !sameIdentity(identity(stat), this.dataIdentity) ||
        (await realpath(this.configuredData)) !== this.dataDirectory
      )
        throw new Error('data identity changed');
    } catch (error) {
      throw new AppError(
        500,
        'PERSISTENCE_WRITE_FAILED',
        '数据目录已变更或失去访问权限，项目记录未确认保存。',
        {},
        { cause: error },
      );
    }
  }

  async _load() {
    const catalogPath = this._dataPath(CATALOG_FILE);
    let handle;
    try {
      let stat;
      try {
        stat = await lstat(catalogPath);
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CATALOG_BYTES)
        throw new Error('catalog must be a regular bounded file');
      handle = await open(catalogPath, constants.O_RDONLY | NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_CATALOG_BYTES)
        throw new Error('invalid catalog file');
      return JSON.parse(await handle.readFile('utf8'));
    } catch (error) {
      throw new AppError(
        500,
        'CATALOG_INVALID',
        '项目记录文件损坏、不可读或类型异常；原文件已保留，请先检查数据。',
        {},
        { cause: error },
      );
    } finally {
      await handle?.close();
    }
  }

  _validateCatalog(catalog) {
    const invalid = () => {
      throw new AppError(
        500,
        'CATALOG_INVALID',
        '项目记录结构或内容异常；原文件已保留，请先检查数据。',
      );
    };
    if (
      !isObject(catalog) ||
      catalog.version !== 1 ||
      !Array.isArray(catalog.projects) ||
      !Array.isArray(catalog.operations) ||
      !isIdentity(catalog.rootIdentity)
    )
      invalid();
    if (
      catalog.rootDirectory !== this.rootDirectory ||
      !sameIdentity(catalog.rootIdentity, this.rootIdentity)
    )
      throw new AppError(
        409,
        'CATALOG_ROOT_MISMATCH',
        '已存项目记录与当前根目录不一致，请恢复原根目录或使用独立数据目录。',
      );
    const validProject = (project, requireIdentity) => {
      if (
        !isObject(project) ||
        typeof project.id !== 'string' ||
        !/^project-[A-Za-z0-9-]{1,100}$/.test(project.id) ||
        typeof project.name !== 'string' ||
        typeof project.directory !== 'string' ||
        typeof project.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(project.createdAt)) ||
        new Date(project.createdAt).toISOString() !== project.createdAt ||
        path.dirname(project.directory) !== this.rootDirectory ||
        path.resolve(project.directory) !== project.directory ||
        (project.pinned !== undefined && typeof project.pinned !== 'boolean') ||
        (requireIdentity && !isIdentity(project.identity))
      )
        invalid();
      let validated;
      try {
        validated = validatedName(project.name);
      } catch {
        invalid();
      }
      if (validated.name !== project.name) invalid();
      const folder = path.basename(project.directory);
      const suffix = folder.slice(validated.folder.length);
      if (
        folder !== validated.folder &&
        !(folder.startsWith(validated.folder) && /^-[2-9]\d*$|^-1\d+$/.test(suffix))
      )
        invalid();
    };
    const projects = new Map();
    const directories = new Set();
    for (const project of catalog.projects) {
      validProject(project, true);
      if (projects.has(project.id) || directories.has(fold(project.directory))) invalid();
      projects.set(project.id, project);
      directories.add(fold(project.directory));
    }
    const ids = new Set();
    const operationProjects = new Set();
    const plannedDirectories = new Set();
    for (const operation of catalog.operations) {
      if (!isObject(operation)) invalid();
      try {
        validateOperationId(operation.operationId);
      } catch {
        invalid();
      }
      if (
        ids.has(operation.operationId) ||
        !['pending', 'ready', 'failed'].includes(operation.status) ||
        typeof operation.claimToken !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(operation.claimToken)
      )
        invalid();
      ids.add(operation.operationId);
      validProject(operation.project, operation.status === 'ready');
      if (
        operation.name !== operation.project.name ||
        operationProjects.has(operation.project.id) ||
        plannedDirectories.has(fold(operation.project.directory))
      )
        invalid();
      operationProjects.add(operation.project.id);
      plannedDirectories.add(fold(operation.project.directory));
      if (operation.status === 'ready') {
        const project = projects.get(operation.project.id);
        if (!project || JSON.stringify(project) !== JSON.stringify(operation.project)) invalid();
      } else if (projects.has(operation.project.id)) invalid();
      if (
        operation.status === 'failed' &&
        (!isObject(operation.error) ||
          typeof operation.error.code !== 'string' ||
          typeof operation.error.message !== 'string' ||
          !Number.isInteger(operation.error.status) ||
          operation.error.status < 400 ||
          operation.error.status > 599)
      )
        invalid();
    }
    if (catalog.projects.some((project) => !operationProjects.has(project.id))) invalid();
  }

  async _persist(next) {
    let handle;
    let temporary;
    try {
      await this._assertData();
      temporary = this._dataPath(`catalog.${randomUUID()}.tmp`);
      handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        0o600,
      );
      await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this._assertData();
      await rename(temporary, this._dataPath(CATALOG_FILE));
      temporary = null;
      // A rename may already have committed even if the following fsync fails.
      // Keep that knowledge in memory; never replay a potentially committed mkdir.
      this.state = next;
      await this.dataHandle.sync();
    } catch (error) {
      if (error instanceof AppError && error.code === 'PERSISTENCE_WRITE_FAILED') throw error;
      throw new AppError(
        500,
        'PERSISTENCE_WRITE_FAILED',
        '项目记录写入失败；请保留 operationId 核对结果并检查磁盘权限与空间。',
        {},
        { cause: error },
      );
    } finally {
      await handle?.close();
      if (temporary) await unlink(temporary).catch(() => {});
    }
  }

  _serialize(action) {
    if (this.closed)
      return Promise.reject(new AppError(503, 'ADAPTER_CLOSED', '目录服务正在关闭。'));
    const result = this.tail.then(action);
    this.tail = result.catch(() => {});
    return result;
  }

  _withOperation(operation, project = null) {
    const next = structuredClone(this.state);
    const index = next.operations.findIndex((entry) => entry.operationId === operation.operationId);
    if (index < 0) next.operations.push(operation);
    else next.operations[index] = operation;
    if (project && !next.projects.some((entry) => entry.id === project.id))
      next.projects.push(project);
    return next;
  }

  async _chooseFolder(base, excludingOperationId) {
    await this._assertRoot();
    // Collision detection needs only immediate names, never file contents or recursion.
    // The trailing '/.' opens a fresh directory stream even on procfs-backed hosts;
    // reading the bare /proc/self/fd/N path can share its directory offset.
    const occupied = new Set((await readdir(`${this._rootPath()}/.`)).map(fold));
    for (const operation of this.state.operations) {
      if (operation.operationId !== excludingOperationId)
        occupied.add(fold(path.basename(operation.project.directory)));
    }
    let candidate = base;
    for (let suffix = 2; occupied.has(fold(candidate)); suffix++) candidate = `${base}-${suffix}`;
    return candidate;
  }

  async _openProject(project) {
    const candidate = this._rootPath(path.basename(project.directory));
    const stat = await lstat(candidate, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('project is not a real directory');
    const handle = await open(candidate, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
    try {
      const actual = await handle.stat({ bigint: true });
      if (!actual.isDirectory() || !sameIdentity(identity(actual), identity(stat)))
        throw new Error('project directory changed');
      return { handle, identity: identity(actual) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  _projectHandlePath(handle, project, name) {
    const base = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : project.directory;
    return path.join(base, name);
  }

  async _readClaim(operation, handle) {
    let marker;
    try {
      marker = await open(
        this._projectHandlePath(handle, operation.project, PROJECT_MARKER),
        constants.O_RDONLY | NOFOLLOW,
      );
      const stat = await marker.stat();
      if (!stat.isFile() || stat.size > 4096) return false;
      const claim = JSON.parse(await marker.readFile('utf8'));
      return (
        claim.version === 1 &&
        claim.operationId === operation.operationId &&
        claim.projectId === operation.project.id &&
        claim.claimToken === operation.claimToken
      );
    } finally {
      await marker?.close();
    }
  }

  async _writeClaim(operation, handle) {
    let marker;
    try {
      marker = await open(
        this._projectHandlePath(handle, operation.project, PROJECT_MARKER),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        0o600,
      );
      await marker.writeFile(
        `${JSON.stringify({
          version: 1,
          operationId: operation.operationId,
          projectId: operation.project.id,
          claimToken: operation.claimToken,
        })}\n`,
        'utf8',
      );
      await marker.sync();
      await handle.sync();
    } finally {
      await marker?.close();
    }
  }

  async _markFailed(operation, error) {
    const failure = operationError(error, operation.operationId, 'failed');
    const failed = {
      ...operation,
      status: 'failed',
      error: { code: failure.code, message: failure.message, status: failure.status },
    };
    try {
      await this._persist(this._withOperation(failed));
    } catch (saveError) {
      throw operationError(saveError, operation.operationId, 'pending');
    }
    return failed;
  }

  async _recover(operation) {
    let opened;
    let recovered;
    try {
      await this._assertRoot();
      opened = await this._openProject(operation.project);
      if (!(await this._readClaim(operation, opened.handle)))
        throw new Error('project claim mismatch');
      await this._assertRoot();
      const current = await lstat(this._rootPath(path.basename(operation.project.directory)), {
        bigint: true,
      });
      if (current.isSymbolicLink() || !sameIdentity(identity(current), opened.identity))
        throw new Error('project name changed');
      const project = { ...operation.project, identity: opened.identity };
      recovered = { ...operation, project, status: 'ready' };
    } catch (error) {
      const failure =
        error instanceof AppError
          ? error
          : new AppError(
              409,
              'OPERATION_OUTCOME_UNKNOWN',
              '先前创建已中断，目录或归属标记未核对成功；该 operationId 已停止重放，请先检查原目录。',
              {},
              { cause: error },
            );
      return this._markFailed(operation, failure);
    } finally {
      await opened?.handle.close();
    }
    await this._persist(this._withOperation(recovered, recovered.project));
    return recovered;
  }

  async _directoryStatus(project) {
    let opened;
    try {
      opened = await this._openProject(project);
      if (!sameIdentity(opened.identity, project.identity)) return 'unavailable';
      const operation = this.state.operations.find((entry) => entry.project.id === project.id);
      try {
        return operation && (await this._readClaim(operation, opened.handle))
          ? 'ready'
          : 'unavailable';
      } catch {
        return 'unavailable';
      }
    } catch (error) {
      return missing(error) ? 'missing' : 'unavailable';
    } finally {
      await opened?.handle.close();
    }
  }

  async _publicProject(project) {
    return {
      id: project.id,
      name: project.name,
      directory: project.directory,
      createdAt: project.createdAt,
      directoryStatus: await this._directoryStatus(project),
      ...(project.pinned ? { pinned: true } : {}),
    };
  }

  // Hint sent by the drawer ({ name, directory }) so a project whose catalog
  // registration is gone can still be located by its real directory under
  // the workspace root. Anything outside the root is ignored, never acted on.
  _hintFolder(hint) {
    const directory = hint?.directory;
    if (typeof directory !== 'string' || !directory || directory.length > 1024) return null;
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) !== this.rootDirectory) return null;
    const folder = path.basename(resolved);
    return folder && folder !== '.' && folder !== '..' ? folder : null;
  }

  _isDataFolder(folder) {
    const relative = path.relative(this.rootDirectory, this.dataDirectory);
    return (
      !!relative &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      fold(relative.split(path.sep)[0]) === fold(folder)
    );
  }

  async _readMarker(folder) {
    let handle;
    try {
      handle = await open(
        path.join(this._rootPath(folder), PROJECT_MARKER),
        constants.O_RDONLY | NOFOLLOW,
      );
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) return null;
      const marker = JSON.parse(await handle.readFile('utf8'));
      return isObject(marker) ? marker : null;
    } catch {
      return null;
    } finally {
      await handle?.close();
    }
  }

  async _scanRoot() {
    await this._assertRoot();
    const entries = [];
    for (const folder of await readdir(`${this._rootPath()}/.`)) {
      if (this._isDataFolder(folder)) continue;
      let stat;
      try {
        stat = await lstat(this._rootPath(folder), { bigint: true });
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      entries.push({
        folder,
        directory: path.join(this.rootDirectory, folder),
        identity: identity(stat),
        marker: await this._readMarker(folder),
      });
    }
    return entries;
  }

  // Locate a project by catalog registration first, then by scanning the
  // workspace root: marker projectId, then the hinted directory, then a
  // unique name-folder match. A directory whose marker belongs to another
  // project is never claimed. Returns null when nothing exists anymore.
  async _locateProject(id, hint = {}) {
    const registered = this.state.projects.find((entry) => entry.id === id);
    if (registered)
      return {
        project: registered,
        registered: true,
        folder: path.basename(registered.directory),
        marker: null,
      };
    const entries = await this._scanRoot();
    const claimable = (entry) => !entry.marker?.projectId || entry.marker.projectId === id;
    let found = entries.find((entry) => entry.marker?.projectId === id);
    if (!found) {
      const hinted = this._hintFolder(hint);
      if (hinted)
        found = entries.find((entry) => fold(entry.folder) === fold(hinted) && claimable(entry));
    }
    if (!found && typeof hint?.name === 'string' && hint.name.trim()) {
      try {
        const base = projectFolder(hint.name);
        const candidates = entries.filter(
          (entry) =>
            claimable(entry) &&
            (entry.folder === base ||
              new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[2-9]\\d*$`).test(
                entry.folder,
              )),
        );
        if (candidates.length === 1) found = candidates[0];
      } catch {}
    }
    if (!found) return null;
    const name =
      typeof hint?.name === 'string' && hint.name.trim()
        ? hint.name.normalize('NFKC').trim()
        : found.folder;
    return {
      project: {
        id,
        name,
        directory: found.directory,
        createdAt: new Date().toISOString(),
        identity: found.identity,
      },
      registered: false,
      folder: found.folder,
      marker: found.marker,
    };
  }

  // Re-register a located-but-unregistered directory when it fits the
  // catalog rules, so later actions take the normal registered path.
  async _adoptProject(located) {
    if (located.registered) return located;
    const { project, folder, marker } = located;
    if (!/^project-[A-Za-z0-9-]{1,100}$/.test(project.id)) return located;
    let validated;
    try {
      validated = validatedName(project.name);
    } catch {
      return located;
    }
    const suffix = folder.slice(validated.folder.length);
    if (
      folder !== validated.folder &&
      !(folder.startsWith(validated.folder) && /^-[2-9]\d*$|^-1\d+$/.test(suffix))
    )
      return located;
    if (this.state.projects.some((entry) => fold(path.basename(entry.directory)) === fold(folder)))
      return located;
    let operationId =
      typeof marker?.operationId === 'string' ? marker.operationId : `recover-${randomUUID()}`;
    try {
      validateOperationId(operationId);
    } catch {
      operationId = `recover-${randomUUID()}`;
    }
    if (this.state.operations.some((entry) => entry.operationId === operationId))
      operationId = `recover-${randomUUID()}`;
    const claimToken =
      typeof marker?.claimToken === 'string' && /^[a-f0-9-]{36}$/.test(marker.claimToken)
        ? marker.claimToken
        : randomUUID();
    const operation = {
      operationId,
      name: validated.name,
      status: 'ready',
      claimToken,
      project: { ...project, name: validated.name },
    };
    if (claimToken !== marker?.claimToken) {
      // No usable marker: write one so directoryStatus checks pass.
      let opened;
      try {
        opened = await this._openProject(operation.project);
        await this._writeClaim(operation, opened.handle);
      } catch {
        return located;
      } finally {
        await opened?.handle.close();
      }
    }
    await this._persist(this._withOperation(operation, operation.project));
    return { ...located, project: operation.project, registered: true, marker };
  }

  _syntheticProject(id, hint, name) {
    const folder = this._hintFolder(hint);
    return {
      id,
      name: name ?? (typeof hint?.name === 'string' && hint.name.trim() ? hint.name.trim() : id),
      directory: folder ? path.join(this.rootDirectory, folder) : this.rootDirectory,
      createdAt: new Date().toISOString(),
      directoryStatus: 'missing',
    };
  }

  _findProject(id) {
    const project = this.state.projects.find((entry) => entry.id === id);
    if (!project) throw new AppError(404, 'PROJECT_NOT_FOUND', '未找到已登记项目。');
    return project;
  }

  _withUpdatedProject(project) {
    const next = structuredClone(this.state);
    next.projects = next.projects.map((entry) => (entry.id === project.id ? project : entry));
    next.operations = next.operations.map((operation) =>
      operation.project.id === project.id
        ? { ...operation, name: project.name, project }
        : operation,
    );
    return next;
  }

  getProject(id, hint = {}) {
    return this._serialize(async () => {
      await this._assertRoot();
      const located = await this._locateProject(id, hint);
      if (!located) return { project: this._syntheticProject(id, hint), missing: true };
      const project = located.registered
        ? await this._publicProject(located.project)
        : {
            id: located.project.id,
            name: located.project.name,
            directory: located.project.directory,
            createdAt: located.project.createdAt,
            directoryStatus: 'ready',
          };
      await this._assertRoot();
      return { project };
    });
  }

  renameProject(id, payload) {
    return this._serialize(async () => {
      if (
        !isObject(payload) ||
        Object.keys(payload).some((key) => !['name', 'directory', 'currentName'].includes(key))
      )
        throw new AppError(
          400,
          'INVALID_REQUEST',
          '请求体仅接受 name、directory、currentName 字段。',
        );
      const { name, folder } = validatedName(payload.name);
      const hint = { name: payload.currentName, directory: payload.directory };
      let located = await this._locateProject(id, hint);
      if (!located)
        return { project: this._syntheticProject(id, hint, name), replayed: false, missing: true };
      located = await this._adoptProject(located);
      const current = located.project;
      if (name === current.name && located.registered)
        return { project: await this._publicProject(current), replayed: true };
      await this._assertRoot();
      const operation = this.state.operations.find((entry) => entry.project.id === id);
      const currentFolder = path.basename(current.directory);
      const chosen =
        folder === currentFolder
          ? currentFolder
          : await this._chooseFolder(folder, operation?.operationId);
      const directory = path.join(this.rootDirectory, chosen);
      // Rename the real directory too when it is present; a missing
      // directory only updates the record.
      let renamed = false;
      if (chosen !== currentFolder) {
        let opened;
        try {
          opened = await this._openProject(current);
        } catch (error) {
          if (!missing(error)) throw error;
        }
        if (opened) {
          try {
            if (
              located.registered &&
              current.identity &&
              !sameIdentity(opened.identity, current.identity)
            )
              throw new AppError(
                409,
                'PROJECT_DIRECTORY_CHANGED',
                '项目目录已被替换，改名未执行，请先检查目录。',
              );
          } finally {
            await opened.handle.close();
          }
          await rename(this._rootPath(currentFolder), this._rootPath(chosen));
          renamed = true;
          await this.rootHandle.sync();
        }
      }
      const project = { ...current, name, directory };
      if (located.registered) {
        try {
          await this._persist(this._withUpdatedProject(project));
        } catch (error) {
          if (renamed)
            await rename(this._rootPath(chosen), this._rootPath(currentFolder)).catch(() => {});
          throw error;
        }
        await this._assertRoot();
        return { project: await this._publicProject(project), replayed: false };
      }
      return {
        project: {
          id: project.id,
          name: project.name,
          directory: project.directory,
          createdAt: project.createdAt,
          directoryStatus: renamed || chosen === currentFolder ? 'ready' : 'missing',
        },
        replayed: false,
      };
    });
  }

  setProjectPinned(id, payload) {
    return this._serialize(async () => {
      if (
        !isObject(payload) ||
        Object.keys(payload).some((key) => !['pinned', 'name', 'directory'].includes(key)) ||
        typeof payload.pinned !== 'boolean'
      )
        throw new AppError(400, 'INVALID_REQUEST', '请求体仅接受布尔 pinned 与目录提示字段。');
      let located = await this._locateProject(id, payload);
      if (!located)
        return {
          project: {
            ...this._syntheticProject(id, payload),
            ...(payload.pinned ? { pinned: true } : {}),
          },
          missing: true,
        };
      located = await this._adoptProject(located);
      const project = { ...located.project };
      if (payload.pinned) project.pinned = true;
      else delete project.pinned;
      if (located.registered) {
        await this._persist(this._withUpdatedProject(project));
        return { project: await this._publicProject(project) };
      }
      return {
        project: {
          id: project.id,
          name: project.name,
          directory: project.directory,
          createdAt: project.createdAt,
          directoryStatus: 'ready',
          ...(project.pinned ? { pinned: true } : {}),
        },
      };
    });
  }

  deleteProject(id, payload = {}) {
    return this._serialize(async () => {
      if (
        !isObject(payload) ||
        Object.keys(payload).some((key) => !['name', 'directory'].includes(key))
      )
        throw new AppError(400, 'INVALID_REQUEST', '请求体仅接受 name、directory 字段。');
      await this._assertRoot();
      const located = await this._locateProject(id, payload);
      let directoryDeleted = false;
      let directory = located?.project.directory ?? null;
      if (located) {
        const { folder } = located;
        // Only a single folder directly under the workspace root may be
        // removed; the root itself and the data directory are protected.
        if (folder && folder !== '.' && folder !== '..' && !this._isDataFolder(folder)) {
          const marker = located.registered ? await this._readMarker(folder) : located.marker;
          const belongsElsewhere = marker?.projectId && marker.projectId !== id;
          if (!belongsElsewhere) {
            try {
              const stat = await lstat(this._rootPath(folder), { bigint: true });
              if (stat.isSymbolicLink()) {
                await unlink(this._rootPath(folder));
                directoryDeleted = true;
              } else if (stat.isDirectory()) {
                await rm(this._rootPath(folder), { recursive: true, force: true });
                directoryDeleted = true;
              }
              if (directoryDeleted) await this.rootHandle.sync();
            } catch (error) {
              if (!missing(error)) throw error;
            }
          }
        }
      }
      const next = structuredClone(this.state);
      next.projects = next.projects.filter((entry) => entry.id !== id);
      const remainingIds = new Set(next.projects.map((entry) => entry.id));
      next.operations = next.operations.filter(
        (entry) =>
          entry.project.id !== id &&
          !(
            located &&
            fold(path.basename(entry.project.directory)) === fold(located.folder) &&
            !remainingIds.has(entry.project.id)
          ),
      );
      if (JSON.stringify(next) !== JSON.stringify(this.state)) await this._persist(next);
      await this._assertRoot();
      // Missing registration/directory is still a successful delete: the
      // drawer entry and its conversations are cleaned up by the caller.
      return { deleted: id, directory, directoryDeleted, registered: !!located?.registered };
    });
  }

  _failedError(operation) {
    return new AppError(operation.error.status, operation.error.code, operation.error.message, {
      operationId: operation.operationId,
      operationStatus: 'failed',
    });
  }

  getWorkspace() {
    return this._serialize(async () => {
      await this._assertRoot();
      const projects = [];
      for (const project of this.state.projects) projects.push(await this._publicProject(project));
      await this._assertRoot();
      return { rootDirectory: this.rootDirectory, projects };
    });
  }

  getOperation(operationId) {
    return this._serialize(async () => {
      validateOperationId(operationId);
      let operation = this.state.operations.find((entry) => entry.operationId === operationId);
      if (!operation) throw new AppError(404, 'OPERATION_NOT_FOUND', '未找到该项目创建操作。');
      if (operation.status === 'pending') operation = await this._recover(operation);
      if (operation.status === 'failed') throw this._failedError(operation);
      await this._assertRoot();
      const project = await this._publicProject(operation.project);
      await this._assertRoot();
      return { project, replayed: true };
    });
  }

  createProject(payload) {
    return this._serialize(async () => {
      if (
        !isObject(payload) ||
        Object.keys(payload).some((key) => !['name', 'operationId'].includes(key))
      )
        throw new AppError(400, 'INVALID_REQUEST', '请求体仅接受 name 和 operationId 字段。');
      const { name, folder } = validatedName(payload.name);
      const operationId = validateOperationId(payload.operationId);
      let operation = this.state.operations.find((entry) => entry.operationId === operationId);
      if (operation) {
        if (operation.name !== name)
          throw new AppError(409, 'OPERATION_CONFLICT', '该 operationId 已用于其他项目名称。');
        if (operation.status === 'pending') operation = await this._recover(operation);
        if (operation.status === 'failed') throw this._failedError(operation);
        await this._assertRoot();
        const project = await this._publicProject(operation.project);
        await this._assertRoot();
        return { project, replayed: true };
      }
      await this._assertRoot();
      const chosen = await this._chooseFolder(folder);
      operation = {
        operationId,
        name,
        status: 'pending',
        claimToken: randomUUID(),
        project: {
          id: `project-${randomUUID()}`,
          name,
          directory: path.join(this.rootDirectory, chosen),
          createdAt: new Date().toISOString(),
        },
      };
      try {
        await this._persist(this._withOperation(operation));
      } catch (error) {
        throw operationError(
          error,
          operationId,
          this.state.operations.some((entry) => entry.operationId === operationId)
            ? 'pending'
            : 'unrecorded',
        );
      }
      let opened;
      try {
        let created = false;
        for (let attempt = 0; attempt < 32; attempt++) {
          await this._assertRoot();
          try {
            await mkdir(this._rootPath(path.basename(operation.project.directory)), {
              mode: 0o700,
            });
            created = true;
            break;
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const nextFolder = await this._chooseFolder(folder, operationId);
            operation = {
              ...operation,
              project: {
                ...operation.project,
                directory: path.join(this.rootDirectory, nextFolder),
              },
            };
            await this._persist(this._withOperation(operation));
          }
        }
        if (!created)
          throw new AppError(
            409,
            'DIRECTORY_COLLISION',
            '目录名称连续发生碰撞，请检查目录写入来源后使用新的 operationId。',
          );
        await this._assertRoot();
        opened = await this._openProject(operation.project);
        await this._writeClaim(operation, opened.handle);
        await this.rootHandle.sync();
        await this._assertRoot();
        // Confirm the name still names the opened inode, not a replacement symlink.
        const finalStat = await lstat(this._rootPath(path.basename(operation.project.directory)), {
          bigint: true,
        });
        if (finalStat.isSymbolicLink() || !sameIdentity(identity(finalStat), opened.identity))
          throw new AppError(
            409,
            'PROJECT_DIRECTORY_CHANGED',
            '项目目录在创建过程中发生替换，结果已保留待核对。',
          );
      } catch (error) {
        if (error instanceof AppError && error.code === 'PERSISTENCE_WRITE_FAILED')
          throw operationError(error, operationId, 'pending');
        const failed = await this._markFailed(operation, error);
        throw this._failedError(failed);
      } finally {
        await opened?.handle.close();
      }
      const project = { ...operation.project, identity: opened.identity };
      const ready = { ...operation, status: 'ready', project };
      try {
        await this._persist(this._withOperation(ready, project));
      } catch (error) {
        throw operationError(
          error,
          operationId,
          this.state.operations.find((entry) => entry.operationId === operationId)?.status ??
            'pending',
        );
      }
      await this._assertRoot();
      return { project: await this._publicProject(project), replayed: false };
    });
  }

  close() {
    this.closing ??= (async () => {
      this.closed = true;
      await this.tail;
      await Promise.all([this.rootHandle?.close(), this.dataHandle?.close()]);
      this.rootHandle = null;
      this.dataHandle = null;
    })();
    return this.closing;
  }
}
