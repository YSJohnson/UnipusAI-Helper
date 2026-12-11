import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

// 更新提示：git 仓库给出可复制的多行命令；非 git / 无 git 时改为手动下载提示。
Rectangle {
    id: banner
    property string latestVersion: ""
    property string currentVersion: ""
    property string updateUrl: ""
    property string projectDir: ""
    property string commandText: ""
    property string hint: ""
    property bool manual: false
    property bool expanded: true
    property bool copied: false
    property var copyCommand: null

    signal dismissed()

    implicitHeight: bannerColumn.implicitHeight + 28
    color: Theme.surface; radius: 8; border.color: Theme.accent

    ColumnLayout {
        id: bannerColumn
        anchors.fill: parent; anchors.margins: 10; spacing: 8

        RowLayout {
            Layout.fillWidth: true; spacing: 8
            UiText {
                objectName: "updateBannerText"
                text: "发现新版本 v" + banner.latestVersion + "（当前 v" + banner.currentVersion + "）"
                color: Theme.secondary; font.pixelSize: 13; wrapMode: Text.Wrap; Layout.fillWidth: true
            }
            ActionButton {
                objectName: "toggleUpdateCommand"; visible: !banner.manual
                text: banner.expanded ? "收起命令" : "查看命令"
                quiet: true; implicitHeight: 28
                onClicked: banner.expanded = !banner.expanded
            }
            ActionButton {
                objectName: "copyUpdateCommand"; visible: !banner.manual
                text: banner.copied ? "已复制" : "复制命令"
                quiet: true; implicitHeight: 28; enabled: banner.commandText !== ""
                hint: "把下方命令原样写入剪贴板，可直接粘贴到终端执行"
                onClicked: {
                    if (banner.copyCommand && banner.copyCommand()) {
                        banner.copied = true
                        copyResetTimer.restart()
                    }
                }
            }
            ActionButton {
                objectName: "openUpdateRelease"; visible: banner.updateUrl !== ""
                text: "打开发布页"; quiet: true; implicitHeight: 28
                hint: "在浏览器中打开 GitHub Releases 页面"
                onClicked: Qt.openUrlExternally(banner.updateUrl)
            }
            ActionButton {
                objectName: "dismissUpdateBanner"; iconName: "close"; quiet: true
                hint: "关闭更新提示"
                onClicked: banner.dismissed()
            }
        }

        UiText {
            objectName: "updateBannerHint"
            visible: banner.manual && banner.hint !== ""
            text: banner.hint
            color: Theme.warning; font.pixelSize: 13; wrapMode: Text.Wrap; Layout.fillWidth: true
        }

        ColumnLayout {
            objectName: "updateCommandBlock"
            visible: !banner.manual
            Layout.fillWidth: true; spacing: 6
            UiText {
                objectName: "updateProjectDir"
                text: "项目目录：" + (banner.projectDir !== "" ? banner.projectDir : "未知")
                color: Theme.muted; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.fillWidth: true
            }
            UiText {
                objectName: "updateCommandFallback"
                visible: banner.expanded && banner.commandText === ""
                text: "更新命令尚未生成，请重启程序后重试"
                color: Theme.warning; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.fillWidth: true
            }
            Rectangle {
                visible: banner.expanded && banner.commandText !== ""
                Layout.fillWidth: true
                implicitHeight: commandEdit.implicitHeight + 16
                color: Theme.canvas; radius: 6; border.color: Theme.line
                TextEdit {
                    id: commandEdit
                    objectName: "updateCommandText"
                    anchors.fill: parent; anchors.margins: 8
                    text: banner.commandText
                    readOnly: true; selectByMouse: true; selectByKeyboard: true
                    textFormat: TextEdit.PlainText
                    wrapMode: TextEdit.WrapAnywhere
                    font.family: Theme.monoFamily; font.pixelSize: 12
                    color: Theme.secondary
                    selectionColor: Theme.accentFill; selectedTextColor: "white"
                    Accessible.name: "更新命令，可选中或复制"
                }
            }
        }

        Timer {
            id: copyResetTimer; interval: 2000; repeat: false
            onTriggered: banner.copied = false
        }
    }
}
