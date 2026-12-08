import { useEffect, useRef, useState } from 'react';

// 路由页就是内置 Magpie 的原生完整界面，全幅铺满内容区。
// 账号池、供应商全部字段、路由组、插件与设置都在 Magpie 里管理。
export function RoutingPage() {
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    loaded.current = false;
    setFailed(false);
    const timer = window.setTimeout(() => {
      if (!loaded.current) setFailed(true);
    }, 15000);
    // iframe 的 error 事件不可靠，用同源探活判断 Magpie 界面是否可达。
    const probe = new AbortController();
    fetch('/magpie/', { signal: probe.signal })
      .then(async (response) => {
        await response.body?.cancel().catch(() => {});
        if (!response.ok && !loaded.current) setFailed(true);
      })
      .catch(() => {
        if (!probe.signal.aborted && !loaded.current) setFailed(true);
      });
    return () => {
      window.clearTimeout(timer);
      probe.abort();
    };
  }, [attempt]);

  if (failed) {
    return (
      <div className="routing-page routing-failed">
        <h1 className="sr-only">路由</h1>
        <p>Magpie 界面加载失败。</p>
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="routing-page">
      <h1 className="sr-only">路由</h1>
      <iframe
        key={attempt}
        className="routing-magpie-frame"
        src="/magpie/"
        title="Magpie"
        onLoad={() => {
          loaded.current = true;
          setFailed(false);
        }}
        onError={() => setFailed(true)}
      />
    </div>
  );
}
