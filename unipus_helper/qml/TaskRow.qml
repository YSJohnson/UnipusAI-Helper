import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

Item {
    id: row
    required property int index
    required property string taskId
    required property string title
    required property string status
    required property string statusName
    required property bool chosen
    required property bool isRequired
    required property var scored
    required property string sectionHeader
    required property bool selectable
    required property string scoreText
    required property bool scoreAbnormal
    required property var leaves
    required property var leafSummary
    required property string skipHint
    property bool editable: true
    property bool leavesExpanded: false
    readonly property var summaryInfo: row.leafSummary || ({})
    readonly property var leafItems: row.leaves || []
    readonly property int leafCount: row.summaryInfo.total !== undefined && row.summaryInfo.total !== null
                                    ? row.summaryInfo.total : row.leafItems.length
    readonly property int detailHeight: row.leavesExpanded && row.leafCount > 0
                                        ? leafDetailColumn.implicitHeight + 24 : 0
    height: (row.sectionHeader ? 36 : 0) + 48 + row.detailHeight

    function toggleSelection(keyboard) {
        if (!row.editable || !row.selectable) return
        row.ListView.view.currentIndex = row.index
        if (keyboard || !taskControl.activeFocus)
            taskControl.forceActiveFocus(keyboard ? Qt.TabFocusReason : Qt.MouseFocusReason)
        workbench.selectTask(row.taskId, !row.chosen)
    }

    function focusTask() { taskControl.forceActiveFocus(Qt.TabFocusReason) }
    function focusIndex(targetIndex) {
        const view = row.ListView.view
        const next = Math.max(0, Math.min(view.count - 1, targetIndex))
        view.currentIndex = next
        view.positionViewAtIndex(next, ListView.Contain)
        Qt.callLater(function() {
            const target = view.itemAtIndex(next)
            if (target) target.focusTask()
        })
    }

    function moveFocus(step) { focusIndex(row.index + step) }

    Rectangle {
        width: parent.width; height: 36; visible: row.sectionHeader !== ""
        color: Theme.raised
        UiText {
            id: sectionTitle; x: 24; height: parent.height; width: parent.width - 48
            text: row.sectionHeader; color: Theme.secondary; font.pixelSize: 13
        }
        HoverHandler { id: sectionHover }
        ToolTip.visible: sectionHover.hovered && sectionTitle.truncated
        ToolTip.text: row.sectionHeader
        ToolTip.delay: 650
    }
    ItemDelegate {
        id: taskControl
        objectName: "task_" + row.taskId
        anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
        anchors.topMargin: row.sectionHeader ? 36 : 0
        height: 48
        enabled: row.editable; hoverEnabled: true
        checkable: false; checked: row.chosen
        focusPolicy: Qt.StrongFocus
        leftPadding: 24; rightPadding: 24; topPadding: 0; bottomPadding: 0
        Accessible.role: Accessible.CheckBox
        Accessible.name: row.title + "，" + (row.isRequired ? "必修" : "选修") + "，" + row.statusName
        Accessible.checkable: true
        Accessible.checked: row.chosen
        Accessible.onPressAction: row.toggleSelection(false)
        Accessible.onToggleAction: row.toggleSelection(false)
        Accessible.description: row.selectable ? "点击整行或按空格勾选任务" : "已排除不计分题目，关闭底部选项后可勾选"
        onClicked: row.toggleSelection(false)
        Keys.onSpacePressed: row.toggleSelection(true)
        Keys.onReturnPressed: row.toggleSelection(true)
        Keys.onEnterPressed: row.toggleSelection(true)
        Keys.onPressed: function(event) {
            if (event.key === Qt.Key_Home || event.key === Qt.Key_End) {
                row.focusIndex(event.key === Qt.Key_Home ? 0 : row.ListView.view.count - 1)
                event.accepted = true
            } else if (event.key === Qt.Key_A && (event.modifiers & Qt.ControlModifier)) {
                workbench.selectVisible("all")
                event.accepted = true
            }
        }
        Keys.onUpPressed: row.moveFocus(-1)
        Keys.onDownPressed: row.moveFocus(1)
        background: Rectangle {
            radius: 7
            color: taskControl.down && row.selectable ? Theme.selectionHover : row.chosen ? (taskControl.hovered ? Theme.selectionHover : Theme.selection) : taskControl.hovered ? Theme.raised : "transparent"
            border.width: row.chosen || taskControl.visualFocus ? 1 : 0
            border.color: taskControl.visualFocus ? Theme.accent : Theme.selectionLine
        }
        HoverHandler { enabled: row.editable; cursorShape: row.selectable ? Qt.PointingHandCursor : Qt.ForbiddenCursor }
        contentItem: RowLayout {
            spacing: 16
            CheckIndicator {
                objectName: "taskCheck_" + row.taskId
                Layout.preferredWidth: 18; Layout.preferredHeight: 18; Layout.rightMargin: 2
                checkState: row.chosen ? Qt.Checked : Qt.Unchecked
                opacity: row.selectable ? 1 : 0.45
                highlighted: row.selectable && (taskControl.hovered || taskControl.visualFocus)
            }
            UiText {
                id: taskTitle
                text: row.title; Layout.fillWidth: true; Layout.minimumWidth: 0
                font.pixelSize: 15; font.weight: row.status === "doing" ? Font.DemiBold : Font.Normal
            }
            Rectangle {
                objectName: "requirement_" + row.taskId
                Layout.preferredWidth: 48; Layout.preferredHeight: 24; radius: 6
                color: row.isRequired ? Theme.compulsory : Theme.raised; border.color: row.isRequired ? Theme.compulsory : Theme.line
                UiText { anchors.centerIn: parent; text: row.isRequired ? "必修" : "选修"; color: row.isRequired ? Theme.requiredInk : Theme.secondary; font.pixelSize: 13 }
            }
            UiText { text: row.scored === false ? "不计分" : row.scored === null ? "待确认" : "计分"; color: Theme.secondary; font.pixelSize: 13; Layout.preferredWidth: 64; horizontalAlignment: Text.AlignHCenter }
            Item {
                Layout.preferredWidth: 64; Layout.preferredHeight: 24
                Rectangle {
                    objectName: "score_" + row.taskId
                    anchors.fill: parent; visible: row.scoreText !== ""; radius: 6
                    color: row.scoreAbnormal ? "#5c1f1f" : Theme.successSurface
                    UiText {
                        anchors.centerIn: parent; text: row.scoreText; font.pixelSize: 13
                        color: row.scoreAbnormal ? Theme.error : Theme.success
                    }
                }
            }
            Rectangle {
                Layout.preferredWidth: 72; Layout.preferredHeight: 24; radius: 6
                color: row.status === "done" ? Theme.successSurface
                       : row.status === "doing" ? Theme.navigation
                       : row.status === "needs_upload" ? "#4a3a20"
                       : Theme.raised
                border.width: row.status === "done" || row.status === "needs_upload" ? 0 : 1
                border.color: Theme.line
                UiText {
                    anchors.centerIn: parent; text: row.statusName; font.pixelSize: 13
                    color: row.status === "done" ? Theme.success
                           : row.status === "doing" ? Theme.accent
                           : row.status === "needs_upload" ? Theme.warning
                           : Theme.secondary
                }
            }
            Button {
                id: leafToggle
                objectName: "leafToggle_" + row.taskId
                visible: row.leafCount > 0
                Layout.preferredWidth: 26; Layout.preferredHeight: 26
                flat: true; hoverEnabled: true
                text: row.leavesExpanded ? "▾" : "▸"
                onClicked: row.leavesExpanded = !row.leavesExpanded
                HoverHandler { cursorShape: Qt.PointingHandCursor }
                background: Rectangle { radius: 4; color: leafToggle.hovered ? Theme.hover : "transparent" }
                contentItem: UiText {
                    text: leafToggle.text; horizontalAlignment: Text.AlignHCenter
                    color: Theme.secondary; font.pixelSize: 14
                }
                ToolTip.visible: hovered
                ToolTip.text: row.leavesExpanded ? "收起叶子明细" : "查看叶子明细"
                ToolTip.delay: 650
            }
        }
        ToolTip.visible: hovered && (!row.selectable || taskTitle.truncated)
        ToolTip.text: row.selectable ? row.title
                                      : (row.skipHint !== "" ? row.skipHint
                                                              : "已排除不计分题目，关闭底部选项后可勾选")
        ToolTip.delay: 650
    }
    Rectangle {
        id: leafDetail
        objectName: "leafDetail_" + row.taskId
        anchors.left: parent.left; anchors.right: parent.right
        anchors.top: taskControl.bottom
        height: row.detailHeight
        visible: row.detailHeight > 0
        clip: true
        color: Theme.raised; radius: 7
        border.width: 1; border.color: Theme.line
        ColumnLayout {
            id: leafDetailColumn
            anchors.left: parent.left; anchors.right: parent.right; anchors.top: parent.top
            anchors.leftMargin: 16; anchors.rightMargin: 16; anchors.topMargin: 12
            spacing: 6
            RowLayout {
                Layout.fillWidth: true; spacing: 12
                UiText {
                    Layout.fillWidth: true; Layout.minimumWidth: 0
                    text: "叶子 " + (row.summaryInfo.total || 0)
                          + " · 已完成 " + (row.summaryInfo.completed || 0)
                          + " · 未确认 " + (row.summaryInfo.pending || 0)
                          + " · 不可自动化未计入 " + (row.summaryInfo.excludedCount || 0)
                    color: Theme.secondary; font.pixelSize: 12
                }
                UiText {
                    text: row.summaryInfo.basisText || ""
                    color: row.summaryInfo.confirmed ? Theme.success : Theme.warning
                    font.pixelSize: 12
                }
            }
            Rectangle { Layout.fillWidth: true; height: 1; color: Theme.line }
            Repeater {
                model: row.leafItems
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    UiText {
                        text: modelData.typeText || modelData.tabType || "?"
                        Layout.preferredWidth: 44; color: Theme.secondary; font.pixelSize: 12
                    }
                    UiText {
                        Layout.fillWidth: true; Layout.minimumWidth: 0
                        text: modelData.name || modelData.nodeId || ""
                        color: modelData.complete ? Theme.ink : Theme.error
                        font.pixelSize: 12
                        HoverHandler { id: leafNameHover }
                        ToolTip.visible: leafNameHover.hovered && truncated
                        ToolTip.text: modelData.name || ""
                        ToolTip.delay: 650
                    }
                    UiText {
                        text: modelData.nodeId || ""
                        Layout.preferredWidth: 76; color: Theme.muted; font.pixelSize: 11
                    }
                    UiText {
                        text: modelData.progressText || "—"
                        Layout.preferredWidth: 44; horizontalAlignment: Text.AlignRight
                        color: modelData.complete ? Theme.success : Theme.secondary
                        font.pixelSize: 12; font.features: { "tnum": 1 }
                    }
                    UiText {
                        text: modelData.countedText || ""
                        Layout.preferredWidth: 52
                        color: modelData.counted ? Theme.secondary : Theme.muted
                        font.pixelSize: 11
                    }
                    UiText {
                        Layout.fillWidth: true; Layout.minimumWidth: 0
                        text: modelData.stateText || ""
                        color: modelData.complete ? Theme.success : Theme.error
                        font.pixelSize: 12
                        HoverHandler { id: leafStateHover }
                        ToolTip.visible: leafStateHover.hovered && truncated
                        ToolTip.text: modelData.stateText || ""
                        ToolTip.delay: 650
                    }
                }
            }
        }
    }
}
