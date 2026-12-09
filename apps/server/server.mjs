import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from './app.mjs';
import { AppError } from './errors.mjs';

export { createApp } from './app.mjs';

export async function startServer(options = {}) {
  const host = options.host ?? process.env.MAIGENT_HOST ?? '127.0.0.1';
  const rawPort = options.port ?? process.env.MAIGENT_PORT ?? 4173;
  const port =
    typeof rawPort === 'number' ? rawPort : /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (typeof host !== 'string' || !host.trim())
    throw new AppError(500, 'INVALID_HOST_CONFIG', 'MAIGENT_HOST 请填写有效的监听地址。');
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new AppError(500, 'INVALID_PORT_CONFIG', 'MAIGENT_PORT 请填写 0–65535 的整数端口。');
  const app = await createApp(options);
  try {
    await new Promise((resolve, reject) => {
      app.once('error', reject);
      app.listen({ host, port }, () => {
        app.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await app.shutdown();
    throw error;
  }
  return app;
}

async function main() {
  const autoStart = process.env.MAIGENT_AUTO_START_EMBEDDED;
  if (autoStart !== undefined && autoStart !== '0' && autoStart !== '1')
    throw new AppError(
      500,
      'INVALID_AUTO_START_EMBEDDED',
      'MAIGENT_AUTO_START_EMBEDDED 请填写 0 或 1。',
    );
  const app = await startServer({ autoStartEmbedded: autoStart !== '0', selfRestart: true });
  const address = app.address();
  const host =
    typeof address === 'object' && address?.family === 'IPv6'
      ? `[${address.address}]`
      : address.address;
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`收到 ${signal}，正在关闭服务。`);
    const timeout = setTimeout(() => app.closeAllConnections(), 10_000);
    timeout.unref();
    try {
      await app.shutdown();
    } catch (error) {
      console.error('关闭服务时发生错误：', error);
      process.exitCode = 1;
    } finally {
      clearTimeout(timeout);
    }
  };
  process.once('SIGTERM', () => {
    void stop('SIGTERM');
  });
  process.once('SIGINT', () => {
    void stop('SIGINT');
  });
  console.log(
    `M-Aigent 已启动：http://${host}:${address.port}，项目根目录：${app.config.rootDirectory}`,
  );
}

const direct =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (direct) {
  main().catch((error) => {
    console.error(`${error.code ?? 'START_FAILED'}: ${error.message}`);
    process.exitCode = 1;
  });
}
