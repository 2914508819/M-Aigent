export function runChecks(files) {
  const b = files['BridgeServer.kt'];
  const s = files['NodeExecService.kt'];
  const c = files['NodeExecCompletion.kt'];
  return [
    ['supervisor identity published before child spawn', s.indexOf('NodeExecCompletion.publish(jobDir)') >= 0 && s.indexOf('NodeExecCompletion.publish(jobDir)') < s.indexOf('builder.start()')],
    ['result published only after waitFor reaps child', s.indexOf('child.waitFor(') >= 0 && s.indexOf('child.waitFor(') < s.indexOf('result.json.tmp') && s.includes('exitCode = child.exitValue()')],
    ['supervisor never exitProcess per job', !s.includes('exitProcess(')],
    ['bridge never stopService per job', !b.includes('context.stopService(android.content.Intent(context, NodeExecService::class.java))')],
    ['child identity verified gone before trusting result', b.includes('NodeExecCompletion.readChild(dir)') && b.includes('NodeExecCompletion.alive(child)')],
    ['supervisor death mid-job locks gate', b.includes('NODE_EXEC_DIED') && b.includes('nodeExecIdentityUnknown = exitUnverified')],
    ['timeout uses monotonic time', b.includes('val launchAt = android.os.SystemClock.elapsedRealtime()') && b.includes('val deadline = launchAt + timeoutMs + 30_000')],
    ['missing supervisor identity fails closed', b.includes('NODE_EXEC_START_UNVERIFIED') && b.includes('waited > 20_000')],
    ['PID reuse guarded by proc starttime', c.includes('state.second == worker.startTicks') && c.includes('fields[19]')],
    ['native crash cannot become exit zero', c.includes('record.reason != ApplicationExitInfo.REASON_EXIT_SELF') && c.includes('record.status != expectedCode')],
    ['exit record belongs to matching process and time', c.includes('it.timestamp >= worker.startedAt') && c.includes('context.packageName + ":nodeexec"')],
    ['missing exit history fails closed', c.includes('未取得匹配的系统退出记录')],
    ['unreadable proc does not prove death', c.includes('val state = stat(worker.pid) ?: return true') && c.includes('error.errno == OsConstants.ESRCH')],
    ['timeout kills child tree and reaps', s.includes('killTree(child)') && s.includes('Os.kill(-pid, OsConstants.SIGKILL)')],
    ['bridge instances share process gate', b.includes('private companion object {') && b.includes('val nodeExecLock = Any()')],
    ['process is bad refusal is known-not-started, no gate brick', b.includes('NODE_EXEC_PROCESS_BAD') && b.includes('launchRefused = true')],
    ['uncertain start is retained', b.includes('if (launchAttempted && !launchRefused && !completed) exitUnverified = true')],
    ['cleanup eligibility snapshot under lock', b.includes('val deleteEvidence = synchronized(nodeExecLock)') && b.includes('if (deleteEvidence) dir.deleteRecursively()')],
    ['timeout no longer fabricates SIGTERM', !b.includes('if (timedOut) "SIGTERM"')],
    ['API<30 refused before launch, no silent result.json trust', b.includes('NODE_EXEC_UNSUPPORTED') && b.indexOf('NODE_EXEC_UNSUPPORTED') < b.indexOf('launchAttempted = true')],
  ];
}
