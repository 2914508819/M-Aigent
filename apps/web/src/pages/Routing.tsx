import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  Bird,
  ExternalLink,
  EyeOff,
  Globe2,
  Plug,
  Settings2,
  Unplug,
} from 'lucide-react';
import { Badge, Tabs } from '../components';
import { GATEWAY_UI_STATUS, type RoutingTab } from '../domain/model-gateway';
import {
  disconnectedGateway,
  type GatewayClient,
  type GatewayGroup,
  type GatewayPlugin,
  type GatewayProvider,
  type GatewayRedactRule,
  type GatewayStatus,
} from '../gateway-runtime';
import { RoutingEditorDialog, type RoutingEditor } from './routing/Editors';
import {
  ConnectedPlugins,
  ConnectedProviders,
  ConnectedRedaction,
  ConnectedSettings,
  ConnectedUsage,
  GatewayLiveLabel,
  GatewayRefresh,
} from './routing/Connected';
import {
  ConfirmGatewayDelete,
  LiveGroupEditor,
  LivePluginEditor,
  LiveProviderEditor,
  LiveRedactEditor,
  type GatewayMutation,
} from './routing/LiveEditors';
import {
  GatewaySettingsPanel,
  PluginsPanel,
  ProvidersPanel,
  RedactionPanel,
  UsagePanel,
} from './routing/Panels';

const sections = [
  { id: 'providers', label: '供应商', icon: Globe2 },
  { id: 'usage', label: '用量', icon: BarChart3 },
  { id: 'redaction', label: '脱敏', icon: EyeOff },
  { id: 'plugins', label: '插件', icon: Plug },
  { id: 'settings', label: '设置', icon: Settings2 },
  { id: 'magpie', label: '完整 Magpie', icon: Bird },
] as const;

function statusMessage(error: unknown): string {
  return error instanceof Error ? error.message : '网关状态读取失败。';
}

// The full native Magpie web UI, embedded same-origin at /magpie/.
// Account pool, complete provider fields (headers included) and every
// native page live there; the slim tabs above stay as they are.
function FullMagpiePanel({ connected = true }: { connected?: boolean }) {
  return (
    <div className="full-magpie">
      <div className="full-magpie-bar">
        <span>
          完整版 Magpie 原生界面：账号池、供应商全部字段、路由组、插件与设置都在这里管理。
        </span>
        <a href="/magpie/" target="_blank" rel="noreferrer">
          新标签打开
          <ExternalLink size={13} />
        </a>
      </div>
      {connected ? (
        <iframe className="full-magpie-frame" src="/magpie/" title="完整 Magpie 界面" />
      ) : (
        <p className="full-magpie-empty">内置 Magpie 未运行，先在设置页签启动，再打开完整界面。</p>
      )}
    </div>
  );
}

function StaticRouting() {
  const [tab, setTab] = useState<RoutingTab>('providers');
  const [editor, setEditor] = useState<RoutingEditor | null>(null);
  const label = sections.find(({ id }) => id === tab)!.label;
  return (
    <div className="page-container routing-page">
      <h1 className="sr-only">路由</h1>
      <div className="page-toolbar">
        <Tabs
          items={sections.map((section) => ({ ...section }))}
          active={tab}
          onChange={setTab}
          label="路由分类"
        />
        <Badge>
          <span className="offline-dot" />
          {GATEWAY_UI_STATUS.label}
        </Badge>
      </div>
      <div className="gateway-connection-strip">
        <Unplug size={15} />
        <span>未注入网关客户端，编辑内容仅供本页预览。</span>
        {tab !== 'settings' && (
          <button type="button" onClick={() => setTab('settings')}>
            网关设置
            <Settings2 size={13} />
          </button>
        )}
      </div>
      <div className="tab-panel gateway-panel" role="tabpanel" aria-label={label}>
        {tab === 'providers' && (
          <ProvidersPanel open={setEditor} settings={() => setTab('settings')} />
        )}
        {tab === 'usage' && <UsagePanel />}
        {tab === 'redaction' && <RedactionPanel open={setEditor} />}
        {tab === 'plugins' && <PluginsPanel open={setEditor} />}
        {tab === 'settings' && <GatewaySettingsPanel />}
        {tab === 'magpie' && <FullMagpiePanel />}
      </div>
      {editor && (
        <RoutingEditorDialog key={editor} editor={editor} onClose={() => setEditor(null)} />
      )}
    </div>
  );
}

type LiveDialog =
  | { kind: 'provider'; provider?: GatewayProvider }
  | { kind: 'group'; group?: GatewayGroup }
  | { kind: 'rule'; rule?: GatewayRedactRule; index: number; rules: GatewayRedactRule[] }
  | { kind: 'plugin' }
  | { kind: 'delete-provider'; provider: GatewayProvider }
  | { kind: 'delete-group'; group: GatewayGroup }
  | { kind: 'delete-rule'; rule: GatewayRedactRule; index: number; rules: GatewayRedactRule[] }
  | { kind: 'delete-plugin'; plugin: GatewayPlugin };

function LiveRouting({ client }: { client: GatewayClient }) {
  const [tab, setTab] = useState<RoutingTab>('providers');
  const [status, setStatus] = useState<GatewayStatus>(disconnectedGateway);
  const [statusKnown, setStatusKnown] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [busy, setBusy] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [dialog, setDialog] = useState<LiveDialog | null>(null);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(false);
  const requestSerial = useRef(0);
  const operationSerial = useRef(0);
  const busySerial = useRef(0);
  const mutatingRef = useRef(false);
  const reconciliationRevision = useRef<number | null>(null);

  const advanceReadEpoch = useCallback(() => {
    requestSerial.current += 1;
    reconciliationRevision.current = null;
    setRevision((value) => value + 1);
  }, []);
  const applyStatus = useCallback((next: GatewayStatus) => {
    if (!mounted.current) return;
    setStatus(next);
    setStatusKnown(true);
  }, []);
  const readStatus = useCallback(async () => {
    const serial = ++requestSerial.current;
    try {
      const next = await client.status();
      if (!mounted.current || serial !== requestSerial.current) return false;
      applyStatus(next);
      setStatusError('');
      return true;
    } catch (error) {
      if (!mounted.current || serial !== requestSerial.current) return false;
      setStatusKnown(false);
      setStatusError(statusMessage(error));
      return false;
    }
  }, [applyStatus, client]);

  useEffect(() => {
    mounted.current = true;
    advanceReadEpoch();
    const token = ++busySerial.current;
    void readStatus().finally(() => {
      if (mounted.current && token === busySerial.current) setBusy(false);
    });
    return () => {
      mounted.current = false;
    };
  }, [advanceReadEpoch, readStatus]);

  const reconcileReadFailure = useCallback(() => {
    const generation = revision;
    if (!mounted.current || reconciliationRevision.current === generation) return;
    reconciliationRevision.current = generation;
    void readStatus();
  }, [readStatus, revision]);

  async function refresh() {
    if (busy || mutatingRef.current || !statusKnown) return;
    advanceReadEpoch();
    const token = ++busySerial.current;
    setBusy(true);
    await readStatus();
    if (mounted.current && token === busySerial.current) setBusy(false);
  }

  async function lifecycle(action: () => Promise<GatewayStatus>) {
    if (busy || mutatingRef.current || !statusKnown) return;
    const operation = ++operationSerial.current;
    advanceReadEpoch();
    const token = ++busySerial.current;
    requestSerial.current += 1;
    setBusy(true);
    setStatusError('');
    try {
      const next = await action();
      if (!mounted.current || operation !== operationSerial.current) return;
      applyStatus(next);
    } catch (error) {
      if (!mounted.current || operation !== operationSerial.current) return;
      const operationError = statusMessage(error);
      setStatusError(operationError);
      const reconciled = await readStatus();
      if (mounted.current && operation === operationSerial.current && reconciled)
        setStatusError(operationError);
    } finally {
      if (mounted.current && operation === operationSerial.current && token === busySerial.current)
        setBusy(false);
    }
  }

  async function connect() {
    if (status.connected) return;
    await lifecycle(() => client.connect({}));
  }

  async function disconnect() {
    if (!status.connected) return;
    await lifecycle(() => client.disconnect());
  }

  const mutate = useCallback<GatewayMutation>(
    async (operation) => {
      if (mutatingRef.current || !mounted.current) return false;
      mutatingRef.current = true;
      setMutating(true);
      setStatusError('');
      try {
        await operation();
        if (!mounted.current) return true;
        advanceReadEpoch();
        await readStatus();
        return true;
      } catch (error) {
        if (mounted.current) {
          const operationError = statusMessage(error);
          setStatusError(operationError);
          const reconciled = await readStatus();
          if (mounted.current && reconciled) setStatusError(operationError);
        }
        throw error;
      } finally {
        mutatingRef.current = false;
        if (mounted.current) setMutating(false);
      }
    },
    [advanceReadEpoch, readStatus],
  );

  const label = sections.find(({ id }) => id === tab)!.label;
  const readEnabled = !busy && statusKnown && status.connected;
  const mutationBlocked = busy || mutating || !statusKnown || !status.connected;
  const strip =
    statusError ||
    (!statusKnown
      ? '状态待核对。'
      : status.connected
        ? '内置 Magpie 运行中；管理保存后重新读取，推理尚未测试。'
        : '内置 Magpie 已停止；在设置页签启动。');
  return (
    <div className="page-container routing-page routing-live">
      <h1 className="sr-only">路由</h1>
      <div className="page-toolbar">
        <Tabs
          items={sections.map((section) => ({ ...section }))}
          active={tab}
          onChange={setTab}
          label="路由分类"
        />
        <div className="gateway-live-toolbar-status">
          <Badge tone={statusKnown && status.connected ? 'green' : 'neutral'}>
            <span className={statusKnown && status.connected ? 'online-dot' : 'offline-dot'} />
            {!statusKnown ? '状态待核对' : status.connected ? 'Magpie 运行中' : 'Magpie 未运行'}
          </Badge>
          <GatewayRefresh
            onClick={() => void refresh()}
            disabled={busy || mutating || !statusKnown}
          />
        </div>
      </div>
      <div className="gateway-connection-strip">
        <Unplug size={15} />
        <span>{strip}</span>
        {tab !== 'settings' && (
          <button type="button" onClick={() => setTab('settings')}>
            网关设置
            <Settings2 size={13} />
          </button>
        )}
      </div>
      <div className="tab-panel gateway-panel" role="tabpanel" aria-label={label}>
        {tab === 'providers' && (
          <ConnectedProviders
            client={client}
            status={status}
            revision={revision}
            readEnabled={readEnabled}
            onReadFailure={reconcileReadFailure}
            onMutate={mutationBlocked ? undefined : mutate}
            mutationBlocked={mutationBlocked}
            openProvider={(provider) => setDialog({ kind: 'provider', provider })}
            openGroup={(group) => setDialog({ kind: 'group', group })}
            deleteProvider={(provider) => setDialog({ kind: 'delete-provider', provider })}
            deleteGroup={(group) => setDialog({ kind: 'delete-group', group })}
          />
        )}
        {tab === 'usage' && (
          <ConnectedUsage
            client={client}
            status={status}
            revision={revision}
            readEnabled={readEnabled}
            onReadFailure={reconcileReadFailure}
          />
        )}
        {tab === 'redaction' && (
          <ConnectedRedaction
            client={client}
            status={status}
            revision={revision}
            readEnabled={readEnabled}
            onReadFailure={reconcileReadFailure}
            onMutate={mutationBlocked ? undefined : mutate}
            mutationBlocked={mutationBlocked}
            openRule={(rule, index, rules) => setDialog({ kind: 'rule', rule, index, rules })}
            deleteRule={(rule, index, rules) =>
              setDialog({ kind: 'delete-rule', rule, index, rules })
            }
          />
        )}
        {tab === 'plugins' && (
          <ConnectedPlugins
            client={client}
            status={status}
            revision={revision}
            readEnabled={readEnabled}
            onReadFailure={reconcileReadFailure}
            onMutate={mutationBlocked ? undefined : mutate}
            mutationBlocked={mutationBlocked}
            openPlugin={() => setDialog({ kind: 'plugin' })}
            deletePlugin={(plugin) => setDialog({ kind: 'delete-plugin', plugin })}
          />
        )}
        {tab === 'settings' && (
          <ConnectedSettings
            client={client}
            status={status}
            revision={revision}
            readEnabled={readEnabled}
            onReadFailure={reconcileReadFailure}
            onMutate={mutationBlocked ? undefined : mutate}
            mutationBlocked={mutationBlocked}
            statusKnown={statusKnown}
            lifecycleBusy={busy || mutating}
            lifecycleError={statusError}
            onConnect={() => void connect()}
            onDisconnect={() => void disconnect()}
          />
        )}
        {tab === 'magpie' && <FullMagpiePanel connected={status.connected} />}
      </div>
      <div className="gateway-live-footer">
        <GatewayLiveLabel />
      </div>
      {dialog?.kind === 'provider' && (
        <LiveProviderEditor
          provider={dialog.provider}
          blocked={mutationBlocked}
          save={(value) => mutate(() => client.saveProvider(value))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'group' && (
        <LiveGroupEditor
          group={dialog.group}
          blocked={mutationBlocked}
          save={(value) => mutate(() => client.saveGroup(value))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'rule' && (
        <LiveRedactEditor
          rule={dialog.rule}
          blocked={mutationBlocked}
          save={(value) =>
            mutate(() =>
              client.saveRedactRules({
                rules:
                  dialog.index < dialog.rules.length
                    ? dialog.rules.map((rule, index) => (index === dialog.index ? value : rule))
                    : [...dialog.rules, value],
              }),
            )
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'plugin' && (
        <LivePluginEditor
          blocked={mutationBlocked}
          install={(spec) => mutate(() => client.pluginAction({ action: 'install', spec }))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete-provider' && (
        <ConfirmGatewayDelete
          title={`供应商 ${dialog.provider.name || dialog.provider.id}`}
          blocked={mutationBlocked}
          remove={() => mutate(() => client.deleteProvider({ id: dialog.provider.id }))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete-group' && (
        <ConfirmGatewayDelete
          title={`路由组 ${dialog.group.name || dialog.group.id}`}
          blocked={mutationBlocked}
          remove={() => mutate(() => client.deleteGroup({ id: dialog.group.id }))}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete-rule' && (
        <ConfirmGatewayDelete
          title={`脱敏规则 ${dialog.rule.kind}`}
          blocked={mutationBlocked}
          remove={() =>
            mutate(() =>
              client.saveRedactRules({
                rules: dialog.rules.filter((_, index) => index !== dialog.index),
              }),
            )
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete-plugin' && (
        <ConfirmGatewayDelete
          title={`插件 ${dialog.plugin.title || dialog.plugin.id}`}
          blocked={mutationBlocked}
          remove={() =>
            mutate(() => client.pluginAction({ action: 'delete', id: dialog.plugin.id }))
          }
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

export function RoutingPage({ modelGatewayClient }: { modelGatewayClient?: GatewayClient } = {}) {
  return modelGatewayClient ? <LiveRouting client={modelGatewayClient} /> : <StaticRouting />;
}
