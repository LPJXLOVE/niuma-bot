import type { MessageDict } from '../core';

export const marketMessages = {
  'market.title': { 'zh-CN': '接单大厅', en: 'Market Intake' },
  'market.subtitle': {
    'zh-CN': '将你的 AI 群聊与流水线接入 Niuma Market，自动承接企业外包订单。',
    en: 'Connect your AI crews and pipelines to Niuma Market to accept client orders.',
  },
  'market.openStudio': { 'zh-CN': '团长工作台', en: 'Studio Console' },
  'market.refresh': { 'zh-CN': '刷新', en: 'Refresh' },
  'market.loadError': { 'zh-CN': '加载配置失败', en: 'Failed to load settings' },
  'market.saveError': { 'zh-CN': '保存失败', en: 'Failed to save' },
  'market.saved': { 'zh-CN': '已保存', en: 'Saved' },
  'market.copied': { 'zh-CN': '已复制', en: 'Copied' },
  'market.copyFail': { 'zh-CN': '复制失败', en: 'Copy failed' },

  // Status badges
  'market.status.online': { 'zh-CN': '接单中', en: 'Online' },
  'market.status.paused': { 'zh-CN': '已暂停', en: 'Paused' },
  'market.status.unconfigured': { 'zh-CN': '未配置', en: 'Not configured' },

  // KPI strip
  'market.kpi.targets': { 'zh-CN': '可上架产线', en: 'Pipelines' },
  'market.kpi.targetsSub': { 'zh-CN': '{groups} 群聊 · {factories} 流水线', en: '{groups} groups · {factories} pipelines' },
  'market.kpi.review': { 'zh-CN': '交付方式', en: 'Delivery' },
  'market.kpi.reviewHuman': { 'zh-CN': '人工审校', en: 'Human review' },
  'market.kpi.reviewAuto': { 'zh-CN': '自动交付', en: 'Auto-deliver' },
  'market.kpi.orders': { 'zh-CN': '外部订单', en: 'Orders' },
  'market.kpi.ordersActive': { 'zh-CN': '{n} 笔进行中', en: '{n} active' },
  'market.kpi.ordersIdle': { 'zh-CN': '无待处理', en: 'None active' },

  // Compact 1-line setup steps
  'market.guide.step1': { 'zh-CN': '打开团长工作台', en: 'Open Studio Console' },
  'market.guide.step2': { 'zh-CN': '点击一键授权连接', en: 'Click One-Click Connect' },
  'market.guide.step3': { 'zh-CN': '导入群聊即可接单', en: 'Import & go live' },

  // Config section
  'market.config.title': { 'zh-CN': '接单设置', en: 'Intake Settings' },
  'market.config.enableTitle': { 'zh-CN': '开启对外接单', en: 'Accept external orders' },
  'market.config.enableDesc': { 'zh-CN': '每笔订单自动创建独立隔离会话，绝不与日常对话串单', en: 'Runs every order in an isolated workspace with zero context mixing' },
  'market.config.reviewTitle': { 'zh-CN': '交付前人工终审', en: 'Human QA before delivery' },
  'market.config.reviewDesc': { 'zh-CN': 'AI 跑完初稿后，需团长在工作台抽检放行再交付客户', en: 'Review AI drafts in Studio Console before releasing to clients' },
  'market.config.webhookLabel': { 'zh-CN': '本机接单地址', en: 'Local Intake Endpoint' },
  'market.config.webhookHint': { 'zh-CN': '公网接单请使用已绑定的公网或 Relay 域名', en: 'Use your public or Relay domain for cloud orders' },
  'market.config.copyUrl': { 'zh-CN': '复制', en: 'Copy' },
  'market.config.secretLabel': { 'zh-CN': '配对密钥', en: 'Pairing Secret' },
  'market.config.secretConfigured': { 'zh-CN': '已配对', en: 'Paired' },
  'market.config.secretPlaceholderKeep': { 'zh-CN': '留空保持当前密钥不变', en: 'Leave blank to keep current' },
  'market.config.secretPlaceholderNew': { 'zh-CN': '推荐使用一键授权自动写入，或点击手动生成', en: 'Recommended: auto-filled via One-Click Connect' },
  'market.config.generateSecret': { 'zh-CN': '生成并复制', en: 'Generate' },
  'market.config.advanced': { 'zh-CN': '手动接入与配对凭证（高级，一键连接用户无需填写）', en: 'Manual Endpoint & Pairing Key (Advanced)' },
  'market.config.marketUrlLabel': { 'zh-CN': 'Niuma Market 地址', en: 'Niuma Market URL' },
  'market.config.unsaved': { 'zh-CN': '有未保存更改', en: 'Unsaved changes' },
  'market.config.save': { 'zh-CN': '保存', en: 'Save' },
  'market.config.saving': { 'zh-CN': '保存中…', en: 'Saving…' },
  'market.config.needSecret': { 'zh-CN': '请先生成或填写密钥', en: 'Please enter a signing secret' },

  // Targets section
  'market.targets.title': { 'zh-CN': '可上架产线', en: 'Available Pipelines' },
  'market.targets.groups': { 'zh-CN': '多 Bot 群聊', en: 'Groups' },
  'market.targets.groupsEmpty': { 'zh-CN': '暂无群聊，可在侧栏新建', en: 'No groups yet' },
  'market.targets.memberCount': { 'zh-CN': '{n} Bot', en: '{n} bots' },
  'market.targets.factories': { 'zh-CN': '流水线', en: 'Pipelines' },
  'market.targets.factoriesEmpty': { 'zh-CN': '暂无流水线', en: 'No pipelines yet' },
  'market.targets.goFactories': { 'zh-CN': '去创建', en: 'Create' },
  'market.targets.stepCount': { 'zh-CN': '{n} 步', en: '{n} steps' },
  'market.targets.copyId': { 'zh-CN': '复制 ID', en: 'Copy ID' },

  // Recent orders section
  'market.orders.title': { 'zh-CN': '近期外部订单', en: 'Recent External Orders' },
  'market.orders.emptyTitle': { 'zh-CN': '暂未收到外部订单。前往团长工作台一键导入团队并上架，即可开始接单。', en: 'No external orders yet. Publish a crew in Studio Console to start receiving jobs.' },
  'market.orders.typeGroup': { 'zh-CN': '群聊', en: 'Group' },
  'market.orders.typeFactory': { 'zh-CN': '流水线', en: 'Pipeline' },
  'market.orders.viewSession': { 'zh-CN': '执行会话', en: 'Session' },
  'market.orders.viewMarketOrder': { 'zh-CN': '市场订单', en: 'Market Order' },
  'market.orders.status.accepted': { 'zh-CN': '执行中', en: 'Running' },
  'market.orders.status.awaiting_studio_review': { 'zh-CN': '待审校', en: 'Review' },
  'market.orders.status.delivered': { 'zh-CN': '已交付', en: 'Delivered' },
  'market.orders.status.failed': { 'zh-CN': '失败', en: 'Failed' },
} satisfies MessageDict;
