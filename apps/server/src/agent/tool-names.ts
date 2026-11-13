const NAMES: Record<string, string> = {
  bash: '执行命令', Bash: '执行命令', write_file: '写入文件', Write: '写入文件', Edit: '编辑文件', read_file: '读取文件',
  browser_click: '点击网页', browser_type: '在网页输入', browser_press: '按键', WebFetch: '抓取网页', delegate_task: '委派任务',
  request_human_takeover: '接管云电脑',
};
export const toolTitle = (n: string) => NAMES[n] ?? (n.startsWith('mcp__') ? n.split('__').slice(1).join(' · ') : n);
