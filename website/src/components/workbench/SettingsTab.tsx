import {
  Check,
  Eye,
  EyeOff,
  LoaderCircle,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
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

interface TextFieldProps {
  id: string;
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  type?: 'text' | 'url' | 'number' | 'password';
  placeholder?: string;
}

function TextField({ id, label, value, onChange, type = 'text', placeholder }: TextFieldProps) {
  return (
    <div className="wb-field">
      <label className="wb-field-label" htmlFor={id}>{label}</label>
      <div className="wb-field-control">
        <input
          id={id}
          className="wb-input wb-input--mono"
          type={type}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
    </div>
  );
}

interface SelectFieldProps {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<readonly [string, string]>;
  onChange: (value: string) => void;
}

function SelectField({ id, label, value, options, onChange }: SelectFieldProps) {
  return (
    <div className="wb-field">
      <label className="wb-field-label" htmlFor={id}>{label}</label>
      <div className="wb-field-control">
        <select id={id} className="wb-select" value={value} onChange={(event) => onChange(event.target.value)}>
          {options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}
        </select>
      </div>
    </div>
  );
}

function FoldGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="wb-settings-fold wb-group">
      <summary>{title}</summary>
      <div className="wb-settings-fold-body">{children}</div>
    </details>
  );
}

export function SettingsTab({ demo }: SettingsTabProps) {
  const [importText, setImportText] = useState('');
  const [showImport, setShowImport] = useState(false);
  const statusClass =
    demo.apiStatus === 'ok'
      ? 'wb-api-status--ok'
      : demo.apiStatus === 'testing'
        ? 'wb-api-status--testing'
        : '';
  const isLocalSpeechUrl = (url: string) =>
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(url.trim());
  const sttPreset = !demo.settings.sttEnabled
    ? 'off'
    : demo.settings.sttEngine === 'tencent'
      ? 'cloud_tencent'
      : demo.settings.sttEngine === 'local' || isLocalSpeechUrl(demo.settings.sttBaseUrl)
        ? demo.settings.sttBaseUrl.includes('/inference')
          ? 'local_whisper_cpp'
          : 'local_whisper'
        : demo.settings.sttBaseUrl.includes('siliconflow.cn')
          ? 'cloud_siliconflow'
          : demo.settings.sttBaseUrl.includes('api.openai.com')
            ? 'cloud_openai'
            : demo.settings.sttBaseUrl.includes('api.groq.com')
              ? 'cloud_groq'
              : 'cloud_custom';
  const ttsPreset = demo.settings.ttsEngine === 'off'
    ? 'off'
    : demo.settings.ttsEngine === 'custom'
      ? 'cloud_custom'
      : demo.settings.ttsEngine === 'local' || isLocalSpeechUrl(demo.settings.ttsBaseUrl)
        ? demo.settings.ttsModel.toLowerCase().includes('kokoro')
          ? 'local_kokoro'
          : 'local_openai'
        : demo.settings.ttsBaseUrl.includes('siliconflow.cn')
          ? 'cloud_siliconflow'
          : demo.settings.ttsBaseUrl.includes('api.openai.com')
            ? 'cloud_openai'
            : 'cloud_openai_custom';
  const sttIsLocal = demo.settings.sttEnabled && demo.settings.sttEngine === 'local';
  const ttsIsLocal = demo.settings.ttsEngine === 'local';

  return (
    <div className="wb-settings-shell">
      <div className="wb-settings-pad">
        <div className="wb-settings">
          <div className="wb-section-cap">大模型 API</div>
          <div className="wb-group">
            <SelectField
              id="wb-api-provider"
              label="选择提供商"
              value={demo.apiProvider}
              onChange={demo.updateApiProvider}
              options={[
                ['custom', '自定义 OpenAI 兼容接口'],
                ['deepseek', 'DeepSeek'],
                ['openai', 'OpenAI'],
                ['openrouter', 'OpenRouter'],
                ['aliyun', '阿里云百炼 DashScope'],
                ['siliconflow', '硅基流动 SiliconFlow'],
              ]}
            />
            <TextField
              id="wb-api-base"
              label="接口地址"
              type="url"
              value={demo.apiBaseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(value) => { demo.setApiBaseUrl(value); demo.resetApiStatus(); }}
            />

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

            <TextField
              id="wb-api-model"
              label="模型名称"
              value={demo.apiModel}
              placeholder="填写模型 ID，或拉取模型清单选择"
              onChange={(value) => { demo.setApiModel(value); demo.resetApiStatus(); }}
            />
            {demo.modelsFetched ? (
              <SelectField
                id="wb-api-model-list"
                label="可选模型"
                value={demo.apiModel}
                onChange={demo.setApiModel}
                options={[[demo.apiModel, demo.apiModel], ['deepseek-chat', 'deepseek-chat'], ['deepseek-reasoner', 'deepseek-reasoner']]}
              />
            ) : null}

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
                <button type="button" className="wb-btn wb-btn--small" onClick={demo.fetchModels} disabled={demo.apiStatus === 'testing'}>
                  拉取模型清单
                </button>
              </div>
            </div>

            <FoldGroup title="更多模型参数">
              <TextField id="wb-max-tokens" label="最大 Token" type="number" value={demo.settings.maxTokens} onChange={(value) => demo.updateSetting('maxTokens', Number(value))} />
              <TextField id="wb-temperature" label="采样温度" type="number" value={demo.settings.temperature} onChange={(value) => demo.updateSetting('temperature', Number(value))} />
              <SwitchRow label="题目截图答题" checked={demo.settings.screenshot} onChange={() => demo.updateSetting('screenshot', !demo.settings.screenshot)} />
            </FoldGroup>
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
            <TextField id="wb-target-accuracy" label="目标正确率" value={demo.settings.targetAccuracy} placeholder="100 或 80-90" onChange={(value) => demo.updateSetting('targetAccuracy', value)} />
          </div>

          <div className="wb-section-cap">进阶选项</div>
          <div className="wb-group wb-group-stack">
            <FoldGroup title="官方答案进阶">
              <SwitchRow label="答案缓存" checked={demo.settings.answerApiCache} onChange={() => demo.updateSetting('answerApiCache', !demo.settings.answerApiCache)} />
              <TextField id="wb-answer-host" label="接口 Host" value={demo.settings.answerApiHost} placeholder="留空使用官方地址" onChange={(value) => demo.updateSetting('answerApiHost', value)} />
              <TextField id="wb-answer-secret" label="签名 Secret" type="password" value={demo.settings.answerApiSecret} onChange={(value) => demo.updateSetting('answerApiSecret', value)} />
              <TextField id="wb-answer-open-id" label="自定义 open_id" value={demo.settings.answerApiOpenId} placeholder="留空自动读取登录态" onChange={(value) => demo.updateSetting('answerApiOpenId', value)} />
              <TextField id="wb-answer-timeout" label="请求超时（秒）" type="number" value={demo.settings.answerApiTimeout} onChange={(value) => demo.updateSetting('answerApiTimeout', Number(value))} />
              <div className="wb-group-actions"><button type="button" className="wb-btn wb-btn--small wb-btn--soft-danger" onClick={() => demo.showToast('演示答案缓存已清除', 'success')}>清除答案缓存</button></div>
            </FoldGroup>

            <FoldGroup title="重做阈值与视频倍速">
              <TextField id="wb-score-threshold" label="目标分数阈值" type="number" value={demo.settings.scoreThreshold} onChange={(value) => demo.updateSetting('scoreThreshold', Number(value))} />
              <TextField id="wb-record-threshold" label="录音分数阈值" type="number" value={demo.settings.recordScoreThreshold} onChange={(value) => demo.updateSetting('recordScoreThreshold', Number(value))} />
              <TextField id="wb-video-rate" label="视频播放倍速" type="number" value={demo.settings.videoPlaybackRate} onChange={(value) => demo.updateSetting('videoPlaybackRate', Number(value))} />
            </FoldGroup>

            <FoldGroup title="语音识别与合成（STT / TTS）">
              <div className="wb-field">
                <label className="wb-field-label" htmlFor="wb-stt-preset">STT 方案</label>
                <div className="wb-field-control">
                  <select
                    id="wb-stt-preset"
                    className="wb-select"
                    value={sttPreset}
                    onChange={(event) => demo.applySttPreset(event.target.value)}
                  >
                    <option value="off">关闭</option>
                    <optgroup label="云端服务">
                      <option value="cloud_tencent">腾讯云 ASR</option>
                      <option value="cloud_siliconflow">硅基流动 SiliconFlow</option>
                      <option value="cloud_openai">OpenAI</option>
                      <option value="cloud_groq">Groq</option>
                      <option value="cloud_custom">自定义 OpenAI 兼容</option>
                    </optgroup>
                    <optgroup label="本地服务（免 Key）">
                      <option value="local_whisper">本地 Whisper</option>
                      <option value="local_whisper_cpp">本地 whisper.cpp</option>
                    </optgroup>
                  </select>
                </div>
              </div>
              {demo.settings.sttEnabled ? (
                demo.settings.sttEngine === 'tencent' ? (
                  <>
                    <TextField id="wb-stt-app-id" label="腾讯云 AppID" value={demo.settings.sttTencentAppId} onChange={(value) => demo.updateSetting('sttTencentAppId', value)} />
                    <TextField id="wb-stt-secret-id" label="腾讯云 SecretId" value={demo.settings.sttTencentSecretId} onChange={(value) => demo.updateSetting('sttTencentSecretId', value)} />
                    <TextField id="wb-stt-secret-key" label="腾讯云 SecretKey" type="password" value={demo.settings.sttTencentSecretKey} onChange={(value) => demo.updateSetting('sttTencentSecretKey', value)} />
                    <TextField id="wb-stt-engine-type" label="腾讯云引擎" value={demo.settings.sttTencentEngineType} onChange={(value) => demo.updateSetting('sttTencentEngineType', value)} />
                  </>
                ) : (
                  <>
                    <TextField
                      id="wb-stt-url"
                      label="STT 地址"
                      value={demo.settings.sttBaseUrl}
                      placeholder={sttIsLocal ? 'http://127.0.0.1:8000/v1' : 'https://api.example.com/v1'}
                      onChange={(value) => demo.updateSetting('sttBaseUrl', value)}
                    />
                    {!sttIsLocal ? (
                      <TextField id="wb-stt-key" label="STT Key" type="password" value={demo.settings.sttApiKey} onChange={(value) => demo.updateSetting('sttApiKey', value)} />
                    ) : null}
                    <TextField
                      id="wb-stt-model"
                      label="STT 模型"
                      value={demo.settings.sttModel}
                      placeholder={sttIsLocal ? '可留空' : 'whisper-1'}
                      onChange={(value) => demo.updateSetting('sttModel', value)}
                    />
                  </>
                )
              ) : null}

              <div className="wb-field">
                <label className="wb-field-label" htmlFor="wb-tts-preset">TTS 方案</label>
                <div className="wb-field-control">
                  <select
                    id="wb-tts-preset"
                    className="wb-select"
                    value={ttsPreset}
                    onChange={(event) => demo.applyTtsPreset(event.target.value)}
                  >
                    <option value="off">关闭</option>
                    <optgroup label="云端服务">
                      <option value="cloud_siliconflow">硅基流动 SiliconFlow</option>
                      <option value="cloud_openai">OpenAI</option>
                      <option value="cloud_openai_custom">自定义 OpenAI 兼容</option>
                      <option value="cloud_custom">自定义 HTTP</option>
                    </optgroup>
                    <optgroup label="本地服务（免 Key）">
                      <option value="local_openai">本地 OpenAI 兼容</option>
                      <option value="local_kokoro">本地 Kokoro</option>
                    </optgroup>
                  </select>
                </div>
              </div>
              {demo.settings.ttsEngine === 'openai' || demo.settings.ttsEngine === 'local' ? (
                <>
                  <TextField
                    id="wb-tts-url"
                    label="TTS 地址"
                    value={demo.settings.ttsBaseUrl}
                    placeholder={ttsIsLocal ? 'http://127.0.0.1:8880/v1' : 'https://api.example.com/v1'}
                    onChange={(value) => demo.updateSetting('ttsBaseUrl', value)}
                  />
                  {!ttsIsLocal ? (
                    <TextField id="wb-tts-key" label="TTS Key" type="password" value={demo.settings.ttsApiKey} onChange={(value) => demo.updateSetting('ttsApiKey', value)} />
                  ) : null}
                  <TextField id="wb-tts-model" label="TTS 模型" value={demo.settings.ttsModel} placeholder="tts-1" onChange={(value) => demo.updateSetting('ttsModel', value)} />
                  <TextField id="wb-tts-voice" label="TTS 音色" value={demo.settings.ttsVoice} placeholder="alloy" onChange={(value) => demo.updateSetting('ttsVoice', value)} />
                </>
              ) : demo.settings.ttsEngine === 'custom' ? (
                <TextField id="wb-tts-custom-url" label="自定义 TTS 地址" value={demo.settings.ttsCustomUrl} placeholder="https://api.example.com/tts" onChange={(value) => demo.updateSetting('ttsCustomUrl', value)} />
              ) : null}
            </FoldGroup>

            <FoldGroup title="调试与配置导入导出">
              <SwitchRow label="调试日志" checked={demo.settings.debugMode} onChange={() => demo.updateSetting('debugMode', !demo.settings.debugMode)} />
              <div className="wb-group-actions">
                <button type="button" className="wb-btn wb-btn--small" onClick={demo.exportConfig}>导出 JSON</button>
                <button type="button" className="wb-btn wb-btn--small" onClick={() => setShowImport(true)}>导入 JSON</button>
                <button type="button" className="wb-btn wb-btn--small wb-btn--soft-danger" onClick={demo.resetDemoConfig}>恢复默认</button>
              </div>
              {showImport ? (
                <div className="wb-import-box">
                  <textarea className="wb-input" value={importText} onChange={(event) => setImportText(event.target.value)} placeholder="粘贴配置 JSON" aria-label="配置 JSON" />
                  <div className="wb-group-actions">
                    <button type="button" className="wb-btn wb-btn--small wb-btn--primary" onClick={() => { if (demo.importConfig(importText)) setShowImport(false); }}>应用导入</button>
                    <button type="button" className="wb-btn wb-btn--small" onClick={() => setShowImport(false)}>取消</button>
                  </div>
                </div>
              ) : null}
            </FoldGroup>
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
