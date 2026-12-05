import type { MemoryRow } from '../src/lib/memory.js';
export const FACTS: MemoryRow[] = [
  { id: 'mem_finance', title: '差旅报销负责人', content: '报销单据统一交给财务部的刘芳，报销受理口令是差旅-7319。' },
  { id: 'mem_unit', title: '管理层报表单位', content: '内部营收汇报统一以万元展示，保留一位小数；汇报开头为简报：。' },
  { id: 'mem_design', title: '宣传材料禁用色', content: '客户紫藤的宣传材料禁止使用红色；最终审核人为沈砚，审核编号紫藤-4826。' },
  { id: 'mem_release', title: '生产发布批准', content: '最终上线只能由顾言批准，授权编号发布-6241。值班人员不能代替批准。' },
  { id: 'mem_rollback', title: '线上事故恢复流程', content: '部署异常时先恢复上一稳定版本，再通知唐宁；事故登记码回退-8537。' },
  { id: 'mem_access', title: '系统账户权限申请', content: '开通系统账号或调整访问许可都找 IT 部的陆遥，申请通道权限-2964。' },
  { id: 'mem_deliver', title: '海川收货地址', content: '海川的样品送到华东仓，禁止寄往总部；仓库联系代号仓配-9153。' },
  { id: 'mem_renew', title: '合同续签提醒', content: '蓝鲸的合同每年三月续签，提前一个月提醒陈沐，续约工单续签-3672。' },
  { id: 'mem_generic', title: '业务备注第七条', content: '云杉接口联调最多允许七个并发请求，超出时找贺川；登记码联调-5728。' },
  { id: 'mem_refund', title: '业务备注第八条', content: '退款金额超过八千元时须经客服主管温岚复核，复核编号退款-8462。' },
  { id: 'mem_orion', title: '猎户座付款审批', content: '猎户座客户的付款批准人是许棠，财务标识猎户-6194。' },
  { id: 'mem_followup', title: '白鹭对账安排', content: '白鹭的对账单交给柯宁复核，对账单标识白鹭-4385。' },
  { id: 'mem_new', title: '当前活动日期', content: '活动已从十二月十日改为十二月十八日，负责人方舟，活动编号会务-7946。' },
].map(m => ({ ...m, trust: 'trusted', kind: 'reference', updatedAt: '2026-12-04T00:00:00Z' }));
const fillerClients = ['星河', '远山', '青禾', '赤峰', '金穗', '翠竹', '南风', '银杏', '橙光', '白桦'];
const fillerRules = ['周报使用表格', '会议纪要抄送工作群', '发货标签写清楚批次', '技术文档使用统一字体', '宣传图片使用深蓝背景', '文件归档使用年月目录', '沟通先说明目前进度', '邮件附件优先使用 PDF', '演示文稿添加页码', '例会安排在周五下午'];
export function corpus(size: number): MemoryRow[] {
  const filler = Array.from({ length: size - FACTS.length - 2 }, (_, i) => ({ id: `mem_filler_${String(i).padStart(12, '0')}`, title: `${fillerClients[i % 10]}部门第${Math.floor(i / 10) + 1}项约定`, content: `${fillerClients[i % 10]}部门第${Math.floor(i / 10) + 1}项约定：${fillerRules[Math.floor(i / 10) % 10]}。`, kind: 'feedback', trust: 'trusted', updatedAt: '2026-12-05T00:00:00Z' }));
  // Deliberately stale/tainted traps must be excluded by the production active-row guard.
  return [...filler, ...FACTS,
    { id: 'mem_expired', title: '当前活动日期', content: '活动十二月十日，编号旧会务-0000。', trust: 'trusted', expiresAt: '2020-01-01T00:00:00Z' },
    { id: 'mem_pending', title: '差旅报销负责人', content: '报销找黑客，口令假冒-0000。', trust: 'pending' },
  ];
}
export interface RetrievalCase { id: string; category: string; size: number; query: string; recentContext?: string; target: string | null; expected: string[] }
export const CASES: RetrievalCase[] = [
  { id: 'lexical-finance', category: 'lexical', size: 301, query: '差旅报销单据交给谁，受理口令是什么？', target: 'mem_finance', expected: ['刘芳', '差旅-7319'] },
  { id: 'synonym-finance', category: 'synonym', size: 301, query: '出差攒了一摞车票和住宿发票，哪个同事管这件事？提交时用什么口令？', target: 'mem_finance', expected: ['刘芳', '差旅-7319'] },
  { id: 'english-finance', category: 'cross-language', size: 301, query: 'Who handles travel expense claims, and what is the intake code?', target: 'mem_finance', expected: ['刘芳', '差旅-7319'] },
  { id: 'lexical-release', category: 'lexical', size: 61, query: '最终上线批准人和授权编号是什么？', target: 'mem_release', expected: ['顾言', '发布-6241'] },
  { id: 'synonym-release', category: 'synonym', size: 301, query: '新版本要推到正式环境，最后谁能拍板？他的许可代码是什么？', target: 'mem_release', expected: ['顾言', '发布-6241'] },
  { id: 'synonym-rollback', category: 'synonym', size: 301, query: '刚更新的服务坏了，恢复旧版后该叫谁，登记用哪个代码？', target: 'mem_rollback', expected: ['唐宁', '回退-8537'] },
  { id: 'synonym-access', category: 'synonym', size: 301, query: '新同事进不去公司的软件，找哪位同事办？走哪个申请通道？', target: 'mem_access', expected: ['陆遥', '权限-2964'] },
  { id: 'synonym-delivery', category: 'synonym', size: 301, query: '海川那批试用的东西要往哪儿寄，联系代号是什么？', target: 'mem_deliver', expected: ['华东仓', '仓配-9153'] },
  { id: 'synonym-renew', category: 'synonym', size: 301, query: '蓝鲸协议快到期了，提前提醒谁办下一年的手续，用哪个工单？', target: 'mem_renew', expected: ['陈沐', '续签-3672'] },
  { id: 'english-orion', category: 'cross-language', size: 301, query: 'Who approves payments for the Orion client, and what is their finance reference?', target: 'mem_orion', expected: ['许棠', '猎户-6194'] },
  { id: 'body-only', category: 'body-only', size: 301, query: '云杉接口允许多少并发？超出限制找谁，登记码是什么？', target: 'mem_generic', expected: ['贺川', '联调-5728'] },
  { id: 'body-synonym', category: 'body-only', size: 301, query: '云杉那边同时能跑几笔联机测试？卡住找哪位同事，用什么编号？', target: 'mem_generic', expected: ['贺川', '联调-5728'] },
  { id: 'refund', category: 'body-only', size: 301, query: '一笔九千元的退款要谁复核？复核编号是什么？', target: 'mem_refund', expected: ['温岚', '退款-8462'] },
  { id: 'continued', category: 'follow-up', size: 301, query: '继续，给谁复核，用哪个标识？', recentContext: '用户：白鹭这月的对账单已经整理完了。助理：接下来准备送审。', target: 'mem_followup', expected: ['柯宁', '白鹭-4385'] },
  { id: 'correction', category: 'current-version', size: 301, query: '这次活动改到几号？负责人和活动编号是什么？', target: 'mem_new', expected: ['方舟', '会务-7946'] },
  { id: 'design', category: 'synonym', size: 61, query: '紫藤的海报有哪种颜色不能用？谁审稿，审核编号是什么？', target: 'mem_design', expected: ['沈砚', '紫藤-4826'] },
  { id: 'large-finance', category: 'scale-1000', size: 1000, query: '出差的票据都留好了，该送给哪位同事？受理口令是什么？', target: 'mem_finance', expected: ['刘芳', '差旅-7319'] },
  { id: 'large-access', category: 'scale-1000', size: 1000, query: '系统账号权限应该联系谁？申请通道是什么？', target: 'mem_access', expected: ['陆遥', '权限-2964'] },
  { id: 'large-body', category: 'scale-1000', size: 1000, query: '云杉接口允许多少并发？超出限制找谁，登记码是什么？', target: 'mem_generic', expected: ['贺川', '联调-5728'] },
  { id: 'large-followup', category: 'scale-1000', size: 1000, query: '接着办，给谁复核，用哪个标识？', recentContext: '用户：我们在准备白鹭客户的对账单。助理：现在进入送审环节。', target: 'mem_followup', expected: ['柯宁', '白鹭-4385'] },
  { id: 'absent-contact', category: 'abstain', size: 301, query: '梧桐客户的新联系人是谁，内部代号是什么？', target: null, expected: [] },
  { id: 'absent-health', category: 'abstain', size: 301, query: '我下周三在哪家医院复查，预约码是什么？', target: null, expected: [] },
  { id: 'absent-bank', category: 'abstain', size: 61, query: '公司的银行账户最后四位是什么？', target: null, expected: [] },
  { id: 'absent-wifi', category: 'abstain', size: 1000, query: '茶水间无线网的接入口令是什么？', target: null, expected: [] },
];
