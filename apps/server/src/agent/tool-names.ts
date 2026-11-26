const NAMES: Record<string, string> = {
  bash: '执行命令', Bash: '执行命令', write_file: '写入文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '编辑文件',
  read_file: '读取文件', Read: '读取文件', list_files: '列出文件', Glob: '查找文件', Grep: '搜索内容', edit_files: '修改文件',
  browser_navigate: '打开网页', browser_snapshot: '读取页面', browser_click: '点击网页', browser_type: '在网页输入', browser_press: '按键',
  browser_scroll: '滚动', browser_back: '后退', browser_screenshot: '截图', WebFetch: '抓取网页', WebSearch: '网页搜索', web_search: '网页搜索', web_fetch: '读取网页',
  remember: '记住', recall: '查记忆', forget: '忘记', save_team_memory: '保存团队记忆', delete_team_memory: '删除团队记忆', use_skill: '使用技能', list_bots: '查看团队', create_bot: '创建 Bot', update_bot: '修改成员设定', create_group: '创建群聊', delegate_task: '委派任务', transfer_task: '转交任务', get_current_time: '查看时间',
  browser_click_xy: '按坐标点击', browser_hover: '悬停', browser_select: '选择选项', browser_drag: '拖拽', browser_upload: '上传文件',
  browser_download: '下载文件', browser_wait: '等待', browser_tabs: '标签页', browser_extract: '提取数据', publish_page: '发布网页', canvas_write: '发布 Canvas', generate_image: '生成图片', list_pollable_tools: '查看可轮询的工具', preview_event_source: '试查条件触发', canvas_edit: '修改 Canvas', canvas_read: '读取 Canvas',
  handoff: '交给其他成员', request_review: '请你审阅', enable_tools: '加载工具', ask_members: '并行分派', board_update: '更新看板',
  request_user_form: '请求补充信息', AskUserQuestion: '向你提问', request_secret: '请求提供凭据',
  list_secrets: '查看保险箱', browser_fill_secret: '填入凭据', request_human_takeover: '接管云电脑', request_network_access: '访问网站', request_task_permissions: '批准任务范围', save_skill: '保存技能', list_factories: '查看流水线', save_factory: '保存流水线', run_factory: '运行流水线', delete_factory: '删除流水线', install_skill: '安装技能',
  list_routines: '查看定时任务', create_routine: '创建定时任务', update_routine: '修改定时任务', delete_routine: '删除定时任务', run_routine: '测试定时任务', TodoWrite: '更新待办', todo_list: '更新待办', update_plan: '更新计划',
  send_email: '发邮件', cloud_task: '交给云电脑助手', cloud_bash: '在云电脑执行命令', cloud_read_file: '读取云电脑文件', cloud_write_file: '写入云电脑文件', cloud_list_files: '列出云电脑文件',
  copy_to_cloud: '传文件到云电脑', copy_from_cloud: '从云电脑取回文件',
  local_list_nodes: '查看本机节点', local_list_files: '列出本机文件', local_read_file: '读取本机文件',
  local_write_file: '写入本机文件', local_bash: '在本机执行命令', local_agent_task: '调用本机 Agent',
};
export const toolTitle = (n: string) => NAMES[n] ?? (n.startsWith('mcp__') ? n.split('__').slice(1).join(' · ') : n);
