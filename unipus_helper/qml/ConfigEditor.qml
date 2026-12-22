import QtQuick
import QtQuick.Controls
import QtQuick.Dialogs
import QtQuick.Layouts

ApplicationWindow {
    id: window
    objectName: "configWindow"
    title: "UnipusAI-Helper 配置"
    width: 820; height: 840
    minimumWidth: 600; minimumHeight: 520
    visible: true
    color: Theme.canvas
    palette.window: Theme.surface
    palette.windowText: Theme.ink
    palette.base: Theme.canvas
    palette.text: Theme.ink
    palette.highlight: Theme.accentFill
    palette.highlightedText: "white"
    property string notice: ""
    property bool noticeOk: true

    function fieldValue(key) {
        for (let i = 0; i < fields.count; ++i) {
            let row = fields.itemAt(i)
            if (row && row.fieldKey === key)
                return row.value
        }
        return ""
    }

    function currentApiValues() {
        return {"base_url": fieldValue("base_url"),
                "api_key": fieldValue("api_key"),
                "model": fieldValue("model")}
    }

    function configBool(value, defaultValue) {
        if (value === undefined || value === null)
            return defaultValue
        if (typeof value === "boolean")
            return value
        if (typeof value === "number")
            return value !== 0
        let text = String(value).trim().toLowerCase()
        if (text === "" || text === "none" || text === "null")
            return defaultValue
        return ["0", "false", "no", "off", "disabled", "disable"].indexOf(text) < 0
    }

    function baseName(path) {
        let text = String(path || "")
        let idx = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"))
        return idx >= 0 ? text.substring(idx + 1) : text
    }

    // FileDialog 给的是 file:///E:/a%20b.wav 这类 URL，转回 Windows 本地路径
    function fileUrlToPath(value) {
        let text = String(value || "")
        if (text.indexOf("file:///") === 0)
            text = text.substring(8)
        else if (text.indexOf("file://") === 0)
            text = text.substring(7)
        try { text = decodeURIComponent(text) } catch (err) { }
        return text.replace(/\//g, "\\")
    }

    function saveSettings() {
        let values = {"token_full": tokenInput.text, "debug_mode": debugCheck.checked,
                      "screenshot": screenshotCheck.checked,
                      "answer_api_enabled": answerApiCheck.checked,
                      "update_check": updateCheck.checked,
                      "mute_web": muteWebCheck.checked,
                      "cosyvoice_custom_voice": cosyVoiceCheck.checked,
                      "cosyvoice_custom_wav": customWavInput.text,
                      "cosyvoice_custom_txt": customTxtInput.text,
                      "cosyvoice_default_voice": defaultVoiceCombo.currentIndex === 1 ? "male" : "female",
                      "cosyvoice_cache_enabled": cacheAudioCheck.checked,
                      "cosyvoice_cache_max_mb": cacheCapInput.text,
                      "skip_record_mode": skipRecordCombo.currentValue || "off"}
        for (let i = 0; i < fields.count; ++i) {
            let row = fields.itemAt(i)
            values[row.fieldKey] = row.value
        }
        for (let i = 0; i < studyFields.count; ++i) {
            let row = studyFields.itemAt(i)
            if (row) values[row.fieldKey] = row.value
        }
        configEditor.save(values)
    }
    Connections {
        target: configEditor
        function onSaved(message, ok) { window.notice = message; window.noticeOk = ok; if (ok && configEditor.firstRun) window.close() }
    }
    Shortcut { sequences: [StandardKey.Save]; onActivated: window.saveSettings() }
    Shortcut { sequence: "Escape"; onActivated: window.close() }
    Shortcut { sequences: [StandardKey.Close]; onActivated: window.close() }
    // 配置窗口打开期间禁止换窗：重载会销毁本窗口并丢失未保存编辑。
    onVisibleChanged: if (typeof uiReloader !== "undefined") uiReloader.setConfigOpen(visible)
    Component.onCompleted: if (typeof uiReloader !== "undefined") uiReloader.setConfigOpen(visible)

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: 28
        spacing: 18
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 5
            UiText { text: "配置"; font.pixelSize: 26; font.weight: Font.DemiBold }
            UiText { text: configEditor.firstRun ? "请先填写账号和密码（大模型接口、Token 都是可选项）" : "设置账号、模型和浏览器，保存后重新启动生效"; color: Theme.muted; font.pixelSize: 13 }
        }
        ScrollView {
            id: scroll
            Layout.fillWidth: true; Layout.fillHeight: true
            clip: true
            contentWidth: availableWidth
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ColumnLayout {
                width: scroll.availableWidth
                spacing: 16
                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: form.implicitHeight + 40
                    radius: 10; color: Theme.surface
                    border.color: Theme.subtleLine
                    ColumnLayout {
                        id: form
                        anchors.fill: parent; anchors.margins: 20
                        spacing: 14
                        UiText { text: "连接设置"; font.pixelSize: 16; font.weight: Font.DemiBold }
                        Repeater {
                            id: fields
                            model: [
                                { key: "username", label: "账号 *", hint: "输入 U校园AI版账号（手机号/邮箱/用户名）" },
                                { key: "password", label: "密码 *", hint: "输入 U校园AI版密码" },
                                { key: "url", label: "登录地址", hint: "U校园登录地址" },
                                { key: "api_key", label: "API Key", hint: "可选，留空时仅用官方答案（需 AI 的题将跳过）" },
                                { key: "base_url", label: "API 地址", hint: "可选，兼容 OpenAI 的接口地址" },
                                { key: "model", label: "模型名称", hint: "可选，对应接口的模型名称" },
                                { key: "max_tokens", label: "最大 Token 数", hint: "32768" },
                                { key: "temperature", label: "温度（0–2）", hint: "0.3" },
                                { key: "record_score_threshold", label: "录音、朗读达标分", hint: "70（0–100）" },
                                { key: "score_threshold", label: "其余题型达标分", hint: "80（0–100）" },
                                { key: "target_accuracy", label: "目标正确率（实验性）", hint: "100（关闭），或填 85 / 80-90" },
                                { key: "tts_engine", label: "录音题 TTS 引擎", hint: "qwen（默认，本地克隆）/ auto / edge / sapi / off" },
                                { key: "tts_voice", label: "TTS 音色", hint: "留空使用默认英语音色" },
                                { key: "tts_proxy", label: "TTS 代理", hint: "可选，例如 http://127.0.0.1:7890" },
                                { key: "browser", label: "浏览器", hint: "edge（默认）/ chrome" }
                            ]
                            delegate: ColumnLayout {
                                id: fieldRow
                                required property var modelData
                                property string fieldKey: modelData.key
                                property alias value: input.text
                                Layout.fillWidth: true
                                spacing: 8
                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 16
                                    UiText {
                                        Layout.preferredWidth: 150
                                        text: fieldRow.modelData.label; color: Theme.secondary
                                        font.pixelSize: 13
                                    }
                                    TextField {
                                        id: input
                                        objectName: "field_" + fieldRow.modelData.key
                                        Layout.fillWidth: true
                                        implicitHeight: 38
                                        text: configEditor.values[fieldRow.modelData.key] == null ? "" : String(configEditor.values[fieldRow.modelData.key])
                                        echoMode: fieldRow.modelData.key === "password" || fieldRow.modelData.key === "api_key" ? TextInput.Password : TextInput.Normal
                                        placeholderText: fieldRow.modelData.hint
                                        placeholderTextColor: Theme.muted
                                        color: Theme.ink; selectionColor: Theme.accentFill
                                        font.family: Theme.fontFamily; font.pixelSize: 14
                                        Accessible.name: fieldRow.modelData.label
                                        background: Rectangle {
                                            radius: 7; color: Theme.canvas
                                            border.color: input.activeFocus ? Theme.accent : Theme.line
                                        }
                                    }
                                }
                                RowLayout {
                                    visible: fieldRow.modelData.key === "model"
                                    Layout.fillWidth: true
                                    spacing: 16
                                    Item { Layout.preferredWidth: 150 }
                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        spacing: 8
                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 8
                                            ActionButton {
                                                objectName: "probeApiButton"
                                                implicitHeight: 32
                                                text: configEditor.apiProbeBusy ? "检测中…" : "检测连通性"
                                                enabled: !configEditor.apiProbeBusy
                                                onClicked: configEditor.probeApi(window.currentApiValues())
                                            }
                                            ActionButton {
                                                objectName: "fetchModelsButton"
                                                implicitHeight: 32
                                                text: configEditor.modelListBusy ? "拉取中…" : "拉取模型清单"
                                                enabled: !configEditor.modelListBusy
                                                onClicked: configEditor.fetchModels(window.currentApiValues())
                                            }
                                            UiText {
                                                Layout.fillWidth: true
                                                text: configEditor.apiProbeStatus
                                                visible: text !== ""
                                                color: configEditor.apiProbeOk ? Theme.success : Theme.muted
                                                font.pixelSize: 12
                                                wrapMode: Text.WordWrap
                                            }
                                        }
                                        ComboBox {
                                            id: modelCombo
                                            objectName: "modelCombo"
                                            Layout.fillWidth: true
                                            implicitHeight: 34
                                            visible: configEditor.modelList.length > 0
                                            model: configEditor.modelList
                                            font.family: Theme.fontFamily; font.pixelSize: 13
                                            Accessible.name: "模型清单"
                                            onActivated: input.text = String(modelCombo.currentText)
                                            contentItem: UiText {
                                                leftPadding: 12; rightPadding: modelCombo.indicator.width + 12
                                                text: modelCombo.displayText
                                                font: modelCombo.font
                                                color: Theme.ink
                                                verticalAlignment: Text.AlignVCenter
                                            }
                                            indicator: UiText {
                                                x: modelCombo.width - width - 12
                                                y: modelCombo.topPadding + (modelCombo.availableHeight - height) / 2
                                                text: "▾"
                                                color: Theme.muted
                                                font.pixelSize: 13
                                            }
                                            background: Rectangle {
                                                radius: 7; color: Theme.canvas
                                                border.color: modelCombo.activeFocus || modelCombo.popup.visible ? Theme.accent : Theme.line
                                            }
                                            delegate: ItemDelegate {
                                                width: modelCombo.width
                                                highlighted: modelCombo.highlightedIndex === index
                                                contentItem: UiText {
                                                    text: modelData
                                                    color: Theme.ink
                                                    font.pixelSize: 13
                                                    verticalAlignment: Text.AlignVCenter
                                                }
                                                background: Rectangle {
                                                    color: highlighted ? Theme.hover : Theme.surface
                                                }
                                            }
                                            popup: Popup {
                                                y: modelCombo.height + 4
                                                width: modelCombo.width
                                                padding: 4
                                                closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
                                                contentItem: ListView {
                                                    clip: true
                                                    // 高度封顶：几百个模型时不能让弹层高过窗口，否则会被定位错位/裁切
                                                    implicitHeight: Math.min(contentHeight, Math.max(160, Math.min(360, window.height * 0.5)))
                                                    model: modelCombo.popup.visible ? modelCombo.delegateModel : null
                                                    currentIndex: modelCombo.highlightedIndex
                                                    boundsBehavior: Flickable.StopAtBounds
                                                    ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }
                                                }
                                                background: Rectangle {
                                                    radius: 8; color: Theme.surface; border.color: Theme.line
                                                }
                                            }
                                        }
                                        UiText {
                                            Layout.fillWidth: true
                                            text: configEditor.modelListStatus
                                            visible: text !== ""
                                            color: Theme.muted
                                            font.pixelSize: 12
                                            wrapMode: Text.WordWrap
                                        }
                                    }
                                }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; Layout.alignment: Qt.AlignTop
                            spacing: 16
                             UiText { Layout.preferredWidth: 150; Layout.alignment: Qt.AlignTop; Layout.topMargin: 8; text: "本地克隆音色（Qwen3-TTS）"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 8
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 12
                                    UiText {
                                        text: "默认音色"
                                        color: Theme.secondary
                                        font.pixelSize: 13
                                        Layout.preferredWidth: 70
                                    }
                                    ComboBox {
                                        id: defaultVoiceCombo
                                        objectName: "field_cosyvoice_default_voice"
                                        Layout.fillWidth: true
                                        implicitHeight: 36
                                        textRole: "label"
                                        valueRole: "value"
                                        model: [
                                            { value: "female", label: "女声（蠢沫沫）" },
                                            { value: "male", label: "男声（黄义威英文）" }
                                        ]
                                            currentIndex: String(configEditor.values.cosyvoice_default_voice || "male").toLowerCase() === "female" ? 0 : 1
                                        enabled: !cosyVoiceCheck.checked
                                        opacity: enabled ? 1.0 : 0.55
                                        font.family: Theme.fontFamily; font.pixelSize: 13
                                        Accessible.name: "默认音色"
                                        contentItem: UiText {
                                            leftPadding: 12; rightPadding: defaultVoiceCombo.indicator.width + 12
                                            text: defaultVoiceCombo.currentText
                                            font: defaultVoiceCombo.font
                                            color: Theme.ink
                                            verticalAlignment: Text.AlignVCenter
                                        }
                                        indicator: UiText {
                                            x: defaultVoiceCombo.width - width - 12
                                            y: defaultVoiceCombo.topPadding + (defaultVoiceCombo.availableHeight - height) / 2
                                            text: "▾"
                                            color: Theme.muted
                                            font.pixelSize: 13
                                        }
                                        background: Rectangle {
                                            radius: 7; color: Theme.canvas
                                            border.color: defaultVoiceCombo.activeFocus || defaultVoiceCombo.popup.visible ? Theme.accent : Theme.line
                                        }
                                        delegate: ItemDelegate {
                                            width: defaultVoiceCombo.width
                                            highlighted: defaultVoiceCombo.highlightedIndex === index
                                            contentItem: UiText {
                                                text: modelData.label
                                                color: Theme.ink
                                                font.pixelSize: 13
                                                verticalAlignment: Text.AlignVCenter
                                            }
                                            background: Rectangle { color: highlighted ? Theme.hover : Theme.surface }
                                        }
                                        popup: Popup {
                                            y: defaultVoiceCombo.height + 4
                                            width: defaultVoiceCombo.width
                                            padding: 4
                                            contentItem: ListView {
                                                clip: true
                                                implicitHeight: contentHeight
                                                model: defaultVoiceCombo.popup.visible ? defaultVoiceCombo.delegateModel : null
                                                currentIndex: defaultVoiceCombo.highlightedIndex
                                            }
                                            background: Rectangle { radius: 8; color: Theme.surface; border.color: Theme.line }
                                        }
                                    }
                                }
                                UiCheck {
                                    id: cosyVoiceCheck
                                    objectName: "field_cosyvoice_custom_voice"
                                    Layout.fillWidth: true
                                    text: "自选音色（勾选后用下面选的 WAV + TXT 生成）"
                                    checked: window.configBool(configEditor.values.cosyvoice_custom_voice, false)
                                }
                                UiText {
                                    Layout.fillWidth: true
                                    text: cosyVoiceCheck.checked
                                          ? "已开启：没有示范音的录音题改用下方 WAV + TXT 复刻音色，切换不需要重载模型。"
                                          : "未勾选：有示范音的题用示范音；没有示范音的题用 " + (defaultVoiceCombo.currentIndex === 1 ? "黄义威英文.wav（男声）" : window.baseName(configEditor.values.cosyvoice_prompt_wav) + "（女声）") + " 生成。"
                                    color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap
                                }
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 8
                                    TextField {
                                        id: customWavInput
                                        objectName: "field_cosyvoice_custom_wav"
                                        Layout.fillWidth: true
                                        implicitHeight: 38
                                        text: configEditor.values.cosyvoice_custom_wav || ""
                                        readOnly: true
                                        activeFocusOnPress: false
                                        placeholderText: "点击选择音色参考音频（.wav）"
                                        placeholderTextColor: Theme.muted
                                        color: Theme.ink; selectionColor: Theme.accentFill
                                        font.family: Theme.fontFamily; font.pixelSize: 13
                                        Accessible.name: "音色参考音频"
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        TapHandler { onTapped: wavDialog.open() }
                                        background: Rectangle {
                                            radius: 7; color: Theme.canvas
                                            border.color: customWavInput.activeFocus ? Theme.accent : Theme.line
                                        }
                                    }
                                    ActionButton {
                                        objectName: "pickVoiceWavButton"
                                        implicitHeight: 38
                                        text: "选择 WAV…"
                                        onClicked: wavDialog.open()
                                    }
                                }
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 8
                                    TextField {
                                        id: customTxtInput
                                        objectName: "field_cosyvoice_custom_txt"
                                        Layout.fillWidth: true
                                        implicitHeight: 38
                                        text: configEditor.values.cosyvoice_custom_txt || ""
                                        readOnly: true
                                        activeFocusOnPress: false
                                        placeholderText: "点击选择音色逐字文本（.txt，需与 WAV 内容一致）"
                                        placeholderTextColor: Theme.muted
                                        color: Theme.ink; selectionColor: Theme.accentFill
                                        font.family: Theme.fontFamily; font.pixelSize: 13
                                        Accessible.name: "音色逐字文本"
                                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                                        TapHandler { onTapped: txtDialog.open() }
                                        background: Rectangle {
                                            radius: 7; color: Theme.canvas
                                            border.color: customTxtInput.activeFocus ? Theme.accent : Theme.line
                                        }
                                    }
                                    ActionButton {
                                        objectName: "pickVoiceTxtButton"
                                        implicitHeight: 38
                                        text: "选择 TXT…"
                                        onClicked: txtDialog.open()
                                    }
                                }
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 16
                                    UiCheck {
                                        id: cacheAudioCheck
                                        objectName: "field_cosyvoice_cache_enabled"
                                        Layout.fillWidth: true
                                        text: "缓存已生成的配音（同一题下次直接复用）"
                                        checked: window.configBool(configEditor.values.cosyvoice_cache_enabled, true)
                                    }
                                    TextField {
                                        id: cacheCapInput
                                        objectName: "field_cosyvoice_cache_max_mb"
                                        Layout.preferredWidth: 110
                                        implicitHeight: 34
                                        text: configEditor.values.cosyvoice_cache_max_mb == null ? "1024" : String(configEditor.values.cosyvoice_cache_max_mb)
                                        placeholderText: "上限 MB"
                                        placeholderTextColor: Theme.muted
                                        color: Theme.ink; selectionColor: Theme.accentFill
                                        font.family: Theme.fontFamily; font.pixelSize: 13
                                        horizontalAlignment: TextInput.AlignHCenter
                                        Accessible.name: "配音缓存上限"
                                        background: Rectangle {
                                            radius: 7; color: Theme.canvas
                                            border.color: cacheCapInput.activeFocus ? Theme.accent : Theme.line
                                        }
                                    }
                                }
                                UiText {
                                    Layout.fillWidth: true
                                    color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap
                                    text: "配音存在程序目录 voices_cache，按音色指纹区分：未勾选自选音色时用蠢沫沫生成的音频，勾选后选同一个蠢沫沫也会直接命中。两分钟长录音不用再等几分钟合成，超上限自动删最旧的。"
                                }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; Layout.alignment: Qt.AlignTop
                            spacing: 16
                            UiText { Layout.preferredWidth: 150; Layout.alignment: Qt.AlignTop; Layout.topMargin: 8; text: "跟读跳过（实验性）"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                ComboBox {
                                    id: skipRecordCombo
                                    objectName: "field_skip_record_mode"
                                    Layout.fillWidth: true
                                    implicitHeight: 38
                                    textRole: "label"
                                    valueRole: "value"
                                    model: [
                                        { value: "off", label: "不跳过（正常作答）" },
                                        { value: "follow_aloud", label: "仅跳过跟读与朗读（保留自由口语）" },
                                        { value: "all", label: "跳过全部录音题（含自由口语）" }
                                    ]
                                    currentIndex: Math.max(0, indexOfValue(String(configEditor.values.skip_record_mode || "off")))
                                    font.family: Theme.fontFamily; font.pixelSize: 14
                                    Accessible.name: "跟读/录音跳过"
                                    contentItem: UiText {
                                        leftPadding: 12; rightPadding: skipRecordCombo.indicator.width + 12
                                        text: skipRecordCombo.displayText
                                        font: skipRecordCombo.font
                                        color: Theme.ink
                                        verticalAlignment: Text.AlignVCenter
                                    }
                                    indicator: UiText {
                                        x: skipRecordCombo.width - width - 12
                                        y: skipRecordCombo.topPadding + (skipRecordCombo.availableHeight - height) / 2
                                        text: "▾"
                                        color: Theme.muted
                                        font.pixelSize: 13
                                    }
                                    background: Rectangle {
                                        radius: 7; color: Theme.canvas
                                        border.color: skipRecordCombo.activeFocus || skipRecordCombo.popup.visible ? Theme.accent : Theme.line
                                    }
                                    delegate: ItemDelegate {
                                        width: skipRecordCombo.width
                                        highlighted: skipRecordCombo.highlightedIndex === index
                                        contentItem: UiText {
                                            text: modelData.label
                                            color: Theme.ink
                                            font.pixelSize: 14
                                            verticalAlignment: Text.AlignVCenter
                                        }
                                        background: Rectangle {
                                            color: highlighted ? Theme.hover : Theme.surface
                                        }
                                    }
                                    popup: Popup {
                                        y: skipRecordCombo.height + 4
                                        width: skipRecordCombo.width
                                        padding: 4
                                        contentItem: ListView {
                                            clip: true
                                            implicitHeight: contentHeight
                                            model: skipRecordCombo.popup.visible ? skipRecordCombo.delegateModel : null
                                            currentIndex: skipRecordCombo.highlightedIndex
                                        }
                                        background: Rectangle {
                                            radius: 8; color: Theme.surface; border.color: Theme.line
                                        }
                                    }
                                }
                                UiText { text: "实验性功能（默认关闭，尚未覆盖所有教材实测）：目标正确率仅作用于客观题，开启后自动联动放宽重做下限并守住新版 60% 最低提交线；开启跟读跳过后纯跟读任务将保留未完成状态。"; color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; Layout.alignment: Qt.AlignTop
                            spacing: 16
                            UiText { Layout.preferredWidth: 150; Layout.alignment: Qt.AlignTop; Layout.topMargin: 8; text: "Token（优先登录）"; color: Theme.secondary; font.pixelSize: 13 }
                            ScrollView {
                                Layout.fillWidth: true; Layout.preferredHeight: 90
                                clip: true
                                background: Rectangle { radius: 7; color: Theme.canvas; border.color: tokenInput.activeFocus ? Theme.accent : Theme.line }
                                TextArea {
                                    id: tokenInput
                                    objectName: "field_token_full"
                                    text: configEditor.values.token_full || ""
                                    placeholderText: "可选：粘贴 __token JSON 或 JWT；填了优先用 Token 登录，失败再走账号密码"
                                    placeholderTextColor: Theme.muted
                                    color: Theme.ink; selectionColor: Theme.accentFill
                                    font.family: Theme.fontFamily; font.pixelSize: 14
                                    wrapMode: TextEdit.Wrap
                                    Accessible.name: "Token（优先登录）"
                                }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 16
                            UiText { Layout.preferredWidth: 150; text: "调试模式"; color: Theme.secondary; font.pixelSize: 13 }
                            UiCheck { id: debugCheck; objectName: "field_debug_mode"; text: "开启调试输出"; checked: !!configEditor.values.debug_mode; Layout.fillWidth: true }
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 16
                            UiText { Layout.preferredWidth: 150; text: "更新检查"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                UiCheck { id: updateCheck; objectName: "field_update_check"; text: "启动时检查 GitHub 上的新版本（仅提示，不自动更新）"; checked: window.configBool(configEditor.values.update_check, true); Layout.fillWidth: true }
                                UiText { text: "发现新版本时只在工作台顶部提示一次，不会自动下载或执行 git 命令；关闭后启动时不再联网检查。"; color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 16
                            UiText { Layout.preferredWidth: 150; text: "识图模式"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                UiCheck { id: screenshotCheck; objectName: "field_screenshot"; text: "题目截图发给模型（需支持识图）"; checked: !!configEditor.values.screenshot; Layout.fillWidth: true }
                                UiText { text: "开启后发送练习截图，消耗较多 token。依赖图片的口语题需要使用支持识图的模型。"; color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 16
                            UiText { Layout.preferredWidth: 150; text: "官方答案接口"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                UiCheck { id: answerApiCheck; objectName: "field_answer_api_enabled"; text: "启用官方答案接口（实验性）"; checked: configEditor.values.answer_api_enabled !== false; Layout.fillWidth: true }
                                UiText { text: "默认开启。客观题优先使用平台官方答案，主观题仍由 AI 作答，未命中或异常时自动回落。可与「目标正确率」配合使用，控分更准确。"; color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                            }
                        }
                        RowLayout {
                            Layout.fillWidth: true; spacing: 16
                            UiText { Layout.preferredWidth: 150; text: "静音网页"; color: Theme.secondary; font.pixelSize: 13 }
                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                UiCheck { id: muteWebCheck; objectName: "field_mute_web"; text: "静音网页（刷题与刷时长都生效）"; checked: window.configBool(configEditor.values.mute_web, true); Layout.fillWidth: true }
                                UiText { text: "开启后浏览器标签页静音，不播放任何声音；刷题与刷时长共用同一浏览器，均生效。保存后重新启动生效。"; color: Theme.muted; font.pixelSize: 12; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                            }
                        }
                    }
                }
                // 刷学习时长：与答题完全无关，单独一张卡片，避免和答题参数混在一起
                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: studyForm.implicitHeight + 40
                    radius: 10; color: Theme.surface
                    border.color: Theme.subtleLine
                    ColumnLayout {
                        id: studyForm
                        anchors.fill: parent; anchors.margins: 20
                        spacing: 14
                        UiText { text: "刷学习时长"; font.pixelSize: 16; font.weight: Font.DemiBold }
                        UiText {
                            Layout.fillWidth: true; wrapMode: Text.WordWrap
                            text: "平台的「必修学习时长」只认课件音视频的真实播放秒数，不认页面停留。这里调的是这个模式的目标与节奏，和「开始处理」答题互不影响；留空 = 用括号里的默认值。"
                            color: Theme.muted; font.pixelSize: 12
                        }
                        Repeater {
                            id: studyFields
                            model: [
                                { key: "study_time_target", label: "目标得分（0–100）", hint: "100（满分，达到即停）" },
                                { key: "study_time_rate", label: "播放倍速", hint: "1（0.25–16；倍率只决定多快放完，平台按真实秒记）" },
                                { key: "study_time_poll", label: "读分轮询（秒）", hint: "120（平台分档写入，低于 10 秒没意义）" },
                                { key: "study_time_max_hours", label: "墙钟上限（小时）", hint: "0（不限，纯靠目标得分停）" },
                                { key: "study_time_rotate_minutes", label: "轮换间隔（分钟）", hint: "20（视频播完立即切；没播完也会到点切，避免单单元畸高）" },
                                { key: "study_time_cycle_minutes", label: "定时重启（分钟）", hint: "0（关闭；填了会定时重开窗口续刷，防内存累积）" }
                            ]
                            delegate: RowLayout {
                                id: studyRow
                                required property var modelData
                                property string fieldKey: modelData.key
                                property alias value: studyInput.text
                                Layout.fillWidth: true
                                spacing: 16
                                UiText {
                                    Layout.preferredWidth: 150
                                    text: studyRow.modelData.label; color: Theme.secondary
                                    font.pixelSize: 13
                                }
                                TextField {
                                    id: studyInput
                                    objectName: "field_" + studyRow.modelData.key
                                    Layout.fillWidth: true
                                    implicitHeight: 38
                                    text: configEditor.values[studyRow.modelData.key] == null ? "" : String(configEditor.values[studyRow.modelData.key])
                                    placeholderText: studyRow.modelData.hint
                                    placeholderTextColor: Theme.muted
                                    color: Theme.ink; selectionColor: Theme.accentFill
                                    font.family: Theme.fontFamily; font.pixelSize: 14
                                    Accessible.name: studyRow.modelData.label
                                    background: Rectangle {
                                        radius: 7; color: Theme.canvas
                                        border.color: studyInput.activeFocus ? Theme.accent : Theme.line
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        RowLayout {
            Layout.fillWidth: true
            UiText { text: window.notice; color: window.noticeOk ? Theme.success : Theme.error; Layout.fillWidth: true; font.pixelSize: 13 }
            ActionButton { objectName: "saveButton"; text: "保存配置"; primary: true; onClicked: window.saveSettings() }
        }
    }

    // 只允许挑对应后缀：WAV 走音频过滤，TXT 走文本过滤
    FileDialog {
        id: wavDialog
        objectName: "voiceWavDialog"
        title: "选择音色参考音频"
        fileMode: FileDialog.OpenFile
        nameFilters: ["WAV 音频 (*.wav)"]
        onAccepted: {
            customWavInput.text = window.fileUrlToPath(selectedFile)
            cosyVoiceCheck.checked = true
        }
    }
    FileDialog {
        id: txtDialog
        objectName: "voiceTxtDialog"
        title: "选择音色逐字文本"
        fileMode: FileDialog.OpenFile
        nameFilters: ["文本文件 (*.txt)"]
        onAccepted: {
            customTxtInput.text = window.fileUrlToPath(selectedFile)
            cosyVoiceCheck.checked = true
        }
    }
}
