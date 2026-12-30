export function runChecks(files) {
  const b = files['BridgeServer.kt'];
  const s = files['NodeExecService.kt'];
  const c = files['NodeExecCompletion.kt'];
  return [
    ['worker identity published before native load', s.indexOf('NodeExecCompletion.publish(jobDir)') >= 0 && s.indexOf('NodeExecCompletion.publish(jobDir)') < s.indexOf('NodeRuntime.ensureLoaded(this)')],
    ['result file alone no longer completes job', b.includes('current != null && !NodeExecCompletion.alive(current)') && !b.includes('if (result.isFile) {')],
    ['system exit verification gates outcome', b.includes('NodeExecCompletion.verify(context, current, expected)') && b.indexOf('NodeExecCompletion.verify(context, current, expected)') < b.indexOf('exitCode = verified.code') && b.includes('NODE_EXEC_EXIT_UNVERIFIED')],
    ['timeout uses monotonic time', b.includes('val launchAt = android.os.SystemClock.elapsedRealtime()') && b.includes('val deadline = launchAt + timeoutMs')],
    ['cleanup stops service before releasing busy lock', b.includes('if (launchAttempted) {') && b.indexOf('if (launchAttempted) {', b.indexOf('} finally {')) < b.indexOf('nodeExecBusy = false', b.indexOf('} finally {'))],
    ['live retiring worker blocks next launch', b.includes('nodeExecRetiring?.let { NodeExecCompletion.alive(it) } == true')],
    ['missing worker identity fails closed', b.includes('nodeExecIdentityUnknown = exitUnverified || (launchAttempted && worker == null)') && b.includes('if (nodeExecIdentityUnknown) return fail')],
    ['PID reuse guarded by proc starttime', c.includes('state.second == worker.startTicks') && c.includes('fields[19]')],
    ['native crash cannot become exit zero', c.includes('record.reason != ApplicationExitInfo.REASON_EXIT_SELF') && c.includes('record.status != expectedCode')],
    ['exit record belongs to matching process and time', c.includes('it.timestamp >= worker.startedAt') && c.includes('context.packageName + ":nodeexec"')],
    ['missing exit history fails closed', c.includes('未取得匹配的系统退出记录')],
    ['unreadable proc does not prove death', c.includes('val state = stat(worker.pid) ?: return true') && c.includes('error.errno == OsConstants.ESRCH')],
    ['timeout permanently gates further starts', b.includes('exitUnverified = true // timeout never authorizes another launch')],
    ['bridge instances share process gate', b.includes('private companion object {') && b.includes('val nodeExecLock = Any()')],
    ['null launch is not accepted', b.includes('checkNotNull(component)')],
    ['uncertain start is retained', b.includes('if (launchAttempted) exitUnverified = true')],
    ['cleanup eligibility snapshot under lock', b.includes('val deleteEvidence = synchronized(nodeExecLock)') && b.includes('if (deleteEvidence) dir.deleteRecursively()')],
    ['timeout no longer fabricates SIGTERM', !b.includes('if (timedOut) "SIGTERM"')],
    ['API<30 refused before launch, no silent result.json trust', b.includes('NODE_EXEC_UNSUPPORTED') && b.indexOf('NODE_EXEC_UNSUPPORTED') < b.indexOf('launchAttempted = true')],
    ['missing worker identity fails fast, gate stays closed', b.includes('NODE_EXEC_START_UNVERIFIED') && b.includes('waited > 20_000')],
  ];
}
