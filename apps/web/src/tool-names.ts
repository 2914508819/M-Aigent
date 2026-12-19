// Chinese display names for tools. The model always reads/calls the
// English ID (file_write, host_click, ...); only the UI shows the
// Chinese name, with the ID kept as a secondary label where space
// allows. Unknown tools (MCP etc.) fall back to their raw name.
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  file_read: '读取文件',
  file_list: '列出目录',
  file_write: '写入文件',
  shell_exec: '执行命令',
  http_fetch: '抓取网页',
  http_request: '发送请求',
  http_download: '下载文件',
  json_query: '查询 JSON',
  script_run: '运行脚本',
  sqlite_query: '查询数据库',
  sqlite_exec: '修改数据库',
  memory_read: '读取记忆',
  memory_search: '搜索记忆',
  memory_append: '追加记忆',
  memory_write: '写入记忆',
  subagent_spawn: '启动子代理',
  subagent_list: '查看子代理',
  subagent_send: '给子代理发消息',
  subagent_close: '关闭子代理',
  skill: '加载技能',
  skill_resource_read: '读取技能资料',
  system_describe: '查看系统',
  workspace_inspect: '查看工作区',
  project_create: '创建项目',
  project_inspect: '查看项目',
  host_device: '设备信息',
  host_ui_dump: '界面结构',
  host_screenshot: '截屏',
  host_click: '点击屏幕',
  host_type: '输入文本',
  host_key: '按键',
  host_swipe: '滑动屏幕',
  host_apps: '应用列表',
  host_launch: '启动应用',
  host_root: 'Root 命令',
  host_clipboard_read: '读取剪贴板',
  host_clipboard_write: '写入剪贴板',
  host_notify: '发送通知',
  browser_open: '打开网页',
  browser_read: '读取网页',
  browser_click: '点击网页',
  browser_type: '网页输入',
  browser_screenshot: '网页截图',
  browser_eval: '网页脚本',
  browser_push: '推送网页',
  host_ask: '向用户提问',
  host_location: '读取位置',
};

export function toolDisplayName(name: string | undefined | null): string {
  if (!name) return '工具';
  return TOOL_DISPLAY_NAMES[name] ?? name;
}
