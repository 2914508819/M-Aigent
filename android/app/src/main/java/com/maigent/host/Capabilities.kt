package com.maigent.host

/**
 * Own-bridge host capabilities, shared by the bridge server and the
 * 工具 page switches. `pending` capabilities are not implemented yet
 * (ask / location); invoke answers AUTHORIZATION_PENDING for them
 * honestly. `needsAccessibility` capabilities are implemented by
 * HostAccessibilityService and only declared in bridge health while
 * the service is connected; `needsRoot` ones (3.1.5) only while a
 * root grant is cached (the resident su shell revives on use).
 */
object Capabilities {
    data class Spec(
        val id: String,
        val title: String,
        val description: String,
        val pending: Boolean,
        val needsAccessibility: Boolean = false,
        val needsRoot: Boolean = false,
    )

    val all = listOf(
        Spec("host.device.describe", "设备信息", "读取本机型号与系统版本", false),
        Spec("host.notify", "发送通知", "在本机弹出通知", false),
        Spec("host.task.notify", "任务结束通知", "后台子代理完成/失败时发系统通知，App 在前台不发", false),
        Spec("host.app.list", "应用列表", "列出可启动的应用", false),
        Spec("host.clipboard.read", "读剪贴板", "读取剪贴板文本", false),
        Spec("host.clipboard.write", "写剪贴板", "写入剪贴板文本", false),
        Spec("host.ui.dump", "界面结构", "读取当前界面控件树（需无障碍授权）", false, true),
        Spec("host.ui.screenshot", "截屏", "无障碍截屏，Android 11+（需无障碍授权）", false, true),
        Spec("host.ui.ocr", "屏幕 OCR", "ML Kit 中文 OCR 识别当前屏幕文字与坐标框（需无障碍授权）", false, true),
        Spec("host.ui.locate", "定位文字", "按文字定位控件：控件树优先，自动 OCR 模式下 ML Kit 兜底（需无障碍授权）", false, true),
        Spec("host.ui.tap", "点击", "模拟点击屏幕（需无障碍授权）", false, true),
        Spec("host.ui.input", "输入文本", "向输入框填文本（需无障碍授权）", false, true),
        Spec("host.ui.key", "按键", "模拟系统按键（需无障碍授权）", false, true),
        Spec("host.ui.swipe", "滑动", "模拟滑动手势（需无障碍授权）", false, true),
        Spec("host.app.launch", "启动应用", "按包名打开指定应用", false),
        Spec("host.root.exec", "Root 命令", "以 Root 身份执行 shell 命令（常驻 su 通道自动拉活，需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.status", "虚拟屏状态", "查虚拟屏 daemon/屏/最近启动应用（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.create", "创建虚拟屏", "Root daemon 创建后台虚拟屏，不打扰主屏（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.launch", "虚拟屏启动应用", "在虚拟屏里启动应用（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.see", "看虚拟屏", "截虚拟屏当前画面（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.dump", "虚拟屏控件树", "读虚拟屏当前应用控件树（需 Root+无障碍）", false, needsRoot = true),
        Spec("host.vscreen.tap", "虚拟屏点击", "点虚拟屏坐标（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.swipe", "虚拟屏滑动", "滑虚拟屏（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.type", "虚拟屏输入", "向虚拟屏输入文本（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.key", "虚拟屏按键", "虚拟屏系统按键（需 Root 授权）", false, needsRoot = true),
        Spec("host.vscreen.close", "关闭虚拟屏", "释放虚拟屏并退出 daemon（需 Root 授权）", false, needsRoot = true),
        Spec("host.browser.open", "打开网页", "内建浏览器打开公开网址", false),
        Spec("host.browser.read", "读取网页", "读内建浏览器当前页正文与元素", false),
        Spec("host.browser.click", "点击网页", "点内建浏览器页面元素", false),
        Spec("host.browser.type", "网页输入", "向内建浏览器页面输入框填文本", false),
        Spec("host.browser.screenshot", "网页截图", "截内建浏览器当前页", false),
        Spec("host.browser.eval", "网页脚本", "在内建浏览器当前页执行 JS 表达式并返回结果", false),
        Spec("host.browser.push", "推送网页", "把网页卡片推送到对话，用户点卡片默认内建浏览器打开", false),
        Spec("host.browser.external", "外部浏览器", "内建浏览器菜单里用系统浏览器打开网页", false),
        Spec("host.browser.preview", "网页实时预览", "对话网页卡片实时显示内建浏览器当前画面", false),
        Spec("host.node.exec", "独立 Node 执行", "宿主独立进程跑 node 命令（测试/构建/脚本），不影响服务", false),
        Spec("host.local_update.inspect", "检查本地更新包", "查更新包版本/差异/SHA-256，不安装", false),
        Spec("host.local_update.install", "安装本地更新包", "本地包装入备用槽并重启确认，失败自动退回（需用户确认）", false),
        Spec("host.local_update.status", "本地更新状态", "查槽位版本/buildId 与上次更新结果", false),
        Spec("host.ask", "询问用户", "弹窗向用户提问（需授权）", true),
        Spec("host.location", "定位", "读取当前位置（需定位授权）", true),
    )

    val implemented = all.filter { !it.pending }.map { it.id }
    val pendingAuthorization = all.filter { it.pending }.map { it.id }
    val accessibility = all.filter { it.needsAccessibility }.map { it.id }
    val root = all.filter { it.needsRoot }.map { it.id }
    val browser = all.filter { it.id.startsWith("host.browser.") }.map { it.id }
    val vscreen = all.filter { it.id.startsWith("host.vscreen.") }.map { it.id }

    /**
     * Phone-operation capabilities behind the 允许操作手机 master
     * gate (3.5.5, default off, host-enforced). Root exec is in:
     * it could inject input directly, so leaving it out would make
     * the gate decorative. Read-only looking (dump/screenshot/
     * OCR/locate/app list/clipboard read) and in-app browser work
     * are not phone operations and stay outside the gate.
     */
    val phoneOps = setOf(
        "host.ui.tap", "host.ui.input", "host.ui.key", "host.ui.swipe",
        "host.app.launch", "host.clipboard.write", "host.root.exec",
        "host.vscreen.create", "host.vscreen.launch", "host.vscreen.tap",
        "host.vscreen.swipe", "host.vscreen.type", "host.vscreen.key",
        "host.vscreen.close",
    )
}
