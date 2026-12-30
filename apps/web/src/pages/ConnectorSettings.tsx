import { useEffect, useState } from 'react';
import { Plug } from 'lucide-react';
import { Badge, Switch } from '../components';
import { loadToolSettings, updateToolSettings, type ToolSettings } from '../tools-runtime';

// Connector settings (3.6.1): moved from Settings to
// 「工具 → 连接器」. Credentials are write-only here: the backend
// never echoes them back, and saving a credential does not prove
// connectivity — the copy says 凭据已保存（未验证）, never 已连接.
export function ConnectorSettings({ notify }: { notify: (text: string) => void }) {
  const [settings, setSettings] = useState<ToolSettings | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [connectorConfig, setConnectorConfig] = useState<Record<string, string>>({});
  const [connectorSecret, setConnectorSecret] = useState<Record<string, string>>({});

  const load = () => {
    setError('');
    loadToolSettings()
      .then(setSettings)
      .catch((failure) =>
        setError(failure instanceof Error ? failure.message : '连接器设置读取失败。'),
      );
  };
  useEffect(load, []);

  async function save(patch: Parameters<typeof updateToolSettings>[0], label: string) {
    if (!settings || saving) return;
    const previous = settings;
    setSaving(true);
    try {
      const saved = await updateToolSettings(patch);
      setSettings(saved);
      setError('');
      notify(`${label}已保存到后端。`);
    } catch (failure) {
      setSettings(previous);
      const message = failure instanceof Error ? failure.message : '请重试。';
      setError(`${label}保存失败，已恢复原设置：${message}`);
      notify(`${label}保存失败，已恢复原设置。`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="settings-section">
      <div className="settings-section-heading">
        <span>
          <Plug size={19} />
        </span>
        <div>
          <h2>连接器</h2>
        </div>
        <Badge>保存在后端</Badge>
      </div>
      <div className="settings-card">
        {error && !settings ? (
          <div className="setting-row">
            <div className="setting-description">
              <h3>连接器设置读取失败</h3>
              <p role="alert">{error}</p>
            </div>
            <button type="button" className="button button-secondary button-small" onClick={load}>
              重试
            </button>
          </div>
        ) : !settings ? (
          <div className="setting-row">
            <div className="setting-description">
              <p>正在从后端读取连接器设置…</p>
            </div>
          </div>
        ) : settings.connectors.length === 0 ? (
          <div className="setting-row">
            <div className="setting-description">
              <p>后端没有声明任何连接器。</p>
            </div>
          </div>
        ) : (
          <>
            {settings.connectors.map((connector) => (
              <div key={connector.id}>
                <div className="setting-row">
                  <div className="setting-description">
                    <h3>连接器 · {connector.name}</h3>
                    <p>
                      {connector.description}
                      {connector.configured
                        ? ' 当前凭据已保存（未验证，不回显；保存不代表已连通）。'
                        : ' 当前未配置凭据。'}
                      开关默认关，关时其工具一律拒绝，AI 不能自己打开；活动岛上强制可见。
                    </p>
                  </div>
                  <Switch
                    checked={connector.enabled}
                    disabled={saving}
                    label={`${connector.name} 连接器开关`}
                    onChange={() =>
                      void save(
                        { connectors: { [connector.id]: { enabled: !connector.enabled } } },
                        `${connector.name} 连接器开关`,
                      )
                    }
                  />
                </div>
                <div className="setting-row bridge-fields-row">
                  {connector.configFields.map((field) => (
                    <label className="setting-description" key={field.key}>
                      <h3>{field.label}</h3>
                      <input
                        className="text-input"
                        aria-label={`${connector.name} ${field.label}`}
                        placeholder={field.default}
                        value={
                          connectorConfig[`${connector.id}:${field.key}`] ??
                          connector.config[field.key] ??
                          ''
                        }
                        onChange={(event) =>
                          setConnectorConfig({
                            ...connectorConfig,
                            [`${connector.id}:${field.key}`]: event.target.value,
                          })
                        }
                      />
                    </label>
                  ))}
                  {connector.credentialFields.map((field) => (
                    <label className="setting-description" key={field.key}>
                      <h3>{field.label}</h3>
                      <input
                        className="text-input"
                        aria-label={`${connector.name} ${field.label}`}
                        type="password"
                        autoComplete="off"
                        placeholder={field.configured ? '已保存，留空不改' : field.label}
                        value={connectorSecret[`${connector.id}:${field.key}`] ?? ''}
                        onChange={(event) =>
                          setConnectorSecret({
                            ...connectorSecret,
                            [`${connector.id}:${field.key}`]: event.target.value,
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                <div className="setting-row bridge-actions-row">
                  <div className="setting-description" />
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    disabled={saving}
                    onClick={() => {
                      const config: Record<string, string> = {};
                      for (const field of connector.configFields)
                        config[field.key] =
                          connectorConfig[`${connector.id}:${field.key}`] ??
                          connector.config[field.key] ??
                          '';
                      const credentials: Record<string, string> = {};
                      for (const field of connector.credentialFields) {
                        const value = connectorSecret[`${connector.id}:${field.key}`];
                        if (value) credentials[field.key] = value;
                      }
                      void save(
                        { connectors: { [connector.id]: { config, credentials } } },
                        `${connector.name} 连接器配置`,
                      ).then(() => setConnectorSecret({}));
                    }}
                  >
                    保存{connector.name}连接器
                  </button>
                  {connector.configured && (
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={saving}
                      onClick={() =>
                        void save(
                          {
                            connectors: {
                              [connector.id]: {
                                credentials: Object.fromEntries(
                                  connector.credentialFields.map((field) => [field.key, null]),
                                ),
                              },
                            },
                          },
                          `${connector.name} 凭据清除`,
                        )
                      }
                    >
                      清除凭据
                    </button>
                  )}
                </div>
              </div>
            ))}
            {error && (
              <div className="platform-note" role="alert">
                <span>{error}</span>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
