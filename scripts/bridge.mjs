#!/usr/bin/env node
// M-Aigent own bridge本体: standalone guardian process.
//
//   node scripts/bridge.mjs status    服务/守护状态
//   node scripts/bridge.mjs start     拉起 M-Aigent 服务（没跑才拉）
//   node scripts/bridge.mjs stop      停止服务（按 server.pid 精确停）
//   node scripts/bridge.mjs restart   重启服务
//   node scripts/bridge.mjs watch     守护模式：服务被系统杀掉自动拉回
//
// The bridge runs as its own process so it survives the service being
// killed (phone OS reclaiming the Node process). watch mode records
// its pid in .data/bridge.pid; the status page reads that to show
// whether the guardian is alive and can start/stop it.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  restartService,
  serviceStatus,
  startService,
  stopService,
  supervisorConfig,
  watchService,
} from '../apps/core/service-supervisor.mjs';

export async function runBridgeCommand(action, config, deps = {}) {
  const log = deps.log ?? console.log;
  switch (action) {
    case 'status': {
      const status = await serviceStatus(config, deps);
      log(
        status.running
          ? `M-Aigent 运行中：${status.url}（版本 ${status.version ?? '未知'}，进程 ${status.pid ?? '未知'}）`
          : status.reachable
            ? `端口 ${status.host}:${status.port} 被其他程序占用，不是 M-Aigent。`
            : `M-Aigent 未运行（${status.url}）。`,
      );
      log(
        status.guardian.running
          ? `桥守护运行中（进程 ${status.guardian.pid}）。`
          : '桥守护未运行：node scripts/bridge.mjs watch 可开启自动拉回。',
      );
      return { ok: true, status };
    }
    case 'start':
      return startService(config, deps);
    case 'stop':
      return stopService(config, deps);
    case 'restart':
      return restartService(config, deps);
    default:
      return {
        ok: false,
        message: '用法：node scripts/bridge.mjs status|start|stop|restart|watch',
      };
  }
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const action = process.argv[2] ?? 'status';
  const config = supervisorConfig();
  if (action === 'watch') {
    mkdirSync(config.dataDirectory, { recursive: true });
    writeFileSync(config.bridgePidFile, `${process.pid}\n`);
    console.log(
      `[bridge] 自有桥守护已启动（进程 ${process.pid}），盯着 ${config.url}，服务被杀会自动拉回。`,
    );
    const watcher = watchService(config, {
      log: (line) => console.log(`[bridge] ${new Date().toISOString()} ${line}`),
    });
    // Keep the guardian alive; watch timers are unref'd so a host
    // embedding watchService never hangs, the standalone bridge must.
    const keepAlive = setInterval(() => {}, 60_000);
    const shutdown = (signal) => {
      console.log(`[bridge] 收到 ${signal}，桥守护退出（不停止 M-Aigent 服务）。`);
      watcher.stop();
      clearInterval(keepAlive);
      rmSync(config.bridgePidFile, { force: true });
      process.exit(0);
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  } else {
    runBridgeCommand(action, config)
      .then((result) => {
        if (result.message) (result.ok ? console.log : console.error)(result.message);
        if (!result.ok) process.exitCode = 1;
      })
      .catch((error) => {
        console.error(`桥异常：${error?.message ?? error}`);
        process.exitCode = 1;
      });
  }
}
