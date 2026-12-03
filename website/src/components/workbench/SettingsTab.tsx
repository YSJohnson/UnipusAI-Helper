import {
  Check,
  Eye,
  EyeOff,
  LoaderCircle,
} from 'lucide-react';
import { ToggleSwitch } from './controls';
import type { WorkbenchDemo } from './useWorkbenchDemo';

interface SettingsTabProps {
  demo: WorkbenchDemo;
}

interface SwitchRowProps {
  label: string;
  checked: boolean;
  onChange: () => void;
}

function SwitchRow({ label, checked, onChange }: SwitchRowProps) {
  return (
    <div className="wb-field">
      <span className="wb-field-label">{label}</span>
      <div className="wb-field-control">
        <ToggleSwitch checked={checked} onChange={onChange} label={label} />
      </div>
    </div>
  );
}

export function SettingsTab({ demo }: SettingsTabProps) {
  const statusClass =
    demo.apiStatus === 'ok'
      ? 'wb-api-status--ok'
      : demo.apiStatus === 'testing'
        ? 'wb-api-status--testing'
        : '';

  return (
    <div className="wb-settings-shell">
      <div className="wb-settings-pad">
        <div className="wb-settings">
          <div className="wb-section-cap">大模型 API</div>
          <div className="wb-group">
            <div className="wb-field">
              <label className="wb-field-label" htmlFor="wb-api-base">
                接口地址
              </label>
              <div className="wb-field-control">
                <input
                  id="wb-api-base"
                  className="wb-input wb-input--mono"
                  type="url"
                  value={demo.apiBaseUrl}
                  spellCheck={false}
                  onChange={(event) => {
                    demo.setApiBaseUrl(event.target.value);
                    demo.resetApiStatus();
                  }}
                />
              </div>
            </div>

            <div className="wb-field">
              <label className="wb-field-label" htmlFor="wb-api-key">
                API Key
              </label>
              <div className="wb-field-control">
                <div className="wb-secret-row">
                  <input
                    id="wb-api-key"
                    className="wb-input wb-input--mono"
                    type={demo.showApiKey ? 'text' : 'password'}
                    value={demo.apiKey}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => {
                      demo.setApiKey(event.target.value);
                      demo.resetApiStatus();
                    }}
                  />
                  <button
                    type="button"
                    className="wb-secret-toggle"
                    onClick={() => demo.setShowApiKey((visible) => !visible)}
                    aria-label={demo.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                    aria-pressed={demo.showApiKey}
                    title={demo.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                  >
                    {demo.showApiKey ? (
                      <EyeOff className="h-3 w-3" strokeWidth={1.75} />
                    ) : (
                      <Eye className="h-3 w-3" strokeWidth={1.75} />
                    )}
                  </button>
                </div>
              </div>
            </div>

            <div className="wb-field">
              <label className="wb-field-label" htmlFor="wb-api-model">
                模型名称
              </label>
              <div className="wb-field-control">
                <input
                  id="wb-api-model"
                  className="wb-input wb-input--mono"
                  type="text"
                  value={demo.apiModel}
                  spellCheck={false}
                  onChange={(event) => {
                    demo.setApiModel(event.target.value);
                    demo.resetApiStatus();
                  }}
                />
              </div>
            </div>

            <div className="wb-field">
              <span className="wb-field-label">接口状态</span>
              <div className="wb-field-control">
                <span className={`wb-api-status ${statusClass}`} aria-live="polite">
                  {demo.apiStatus === 'testing' ? (
                    <LoaderCircle
                      className="wb-spin h-2.5 w-2.5"
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  ) : null}
                  {demo.apiStatus === 'ok' ? (
                    <Check
                      className="h-2.5 w-2.5"
                      strokeWidth={2.4}
                      aria-hidden="true"
                    />
                  ) : null}
                  {demo.apiStatus === 'ok'
                    ? '接口正常 · 0.38 s'
                    : demo.apiStatus === 'testing'
                      ? '测试中…'
                      : '未检测'}
                </span>
                <button
                  type="button"
                  className="wb-btn wb-btn--small"
                  onClick={demo.testApi}
                  disabled={demo.apiStatus === 'testing'}
                >
                  测试接口
                </button>
              </div>
            </div>
          </div>

          <div className="wb-section-cap">常用作答策略</div>
          <div className="wb-group">
            <SwitchRow
              label="官方答案接口"
              checked={demo.answerApiEnabled}
              onChange={() => demo.setAnswerApiEnabled((value) => !value)}
            />
            <SwitchRow
              label="自动提交"
              checked={demo.autoSubmit}
              onChange={() => demo.setAutoSubmit((value) => !value)}
            />
            <SwitchRow
              label="排除不计分"
              checked={demo.excludeUngraded}
              onChange={demo.toggleExcludeUngraded}
            />
            <SwitchRow
              label="词汇题录音"
              checked={demo.vocabRecord}
              onChange={() => demo.setVocabRecord((value) => !value)}
            />

            <div className="wb-field">
              <label className="wb-field-label" htmlFor="wb-skip-mode">
                跳过录音模式
              </label>
              <div className="wb-field-control">
                <select
                  id="wb-skip-mode"
                  className="wb-select"
                  value={demo.skipRecordMode}
                  onChange={(event) =>
                    demo.setSkipRecordMode(
                      event.target.value as typeof demo.skipRecordMode,
                    )
                  }
                >
                  <option value="off">关闭</option>
                  <option value="follow_aloud">仅跟读</option>
                  <option value="all">全部录音</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="wb-settings-footer">
        <button
          type="button"
          className="wb-btn wb-btn--primary wb-save"
          onClick={demo.saveConfig}
        >
          保存配置
        </button>
      </div>
    </div>
  );
}
