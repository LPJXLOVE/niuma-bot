// 本地测试用的“假模型”：OpenAI 兼容接口，支持流式输出和工具调用。
// 用法：node scripts/mock-llm.mjs  → http://127.0.0.1:11999/v1 ，模型名任意
// 规则：用户消息含「命令」→ 调用 bash；含「记住」→ 调用 remember；含「写文件」→ 调用 write_file；
//       上一条是工具结果 → 总结结果；否则复述用户消息。
import http from 'node:http';

const PORT = Number(process.env.PORT || 11999);

function decide(messages, tools) {
  const last = messages[messages.length - 1];
  const has = (n) => tools.some((t) => t.function?.name === n);
  if (last.role === 'tool') {
    const shot = /"path":"([^"]+\.png)"/.exec(String(last.content)) ?? /(\/workspace\/screenshots\/[^\s"）]+\.png)/.exec(String(last.content));
    if (shot) return { text: `截好了，保存在 \`${shot[1]}\`` };
    return { text: `工具执行完毕，结果如下：\n\n\`\`\`\n${String(last.content).slice(0, 400)}\n\`\`\`` };
  }
  const text = typeof last.content === 'string' ? last.content : (last.content ?? []).map((c) => c.text ?? '').join('');
  if (/命令/.test(text) && has('bash')) return { tool: 'bash', args: { command: 'echo "hello from sandbox" && uname -sm && pwd' } };
  if (/记住/.test(text) && has('remember')) return { tool: 'remember', args: { content: text.replace(/.*记住[:：]?/, '').trim() || '用户喜欢简洁的回答' } };
  if (/用密钥/.test(text) && has('bash')) return { tool: 'bash', args: { command: 'echo "token is $TEST_TOKEN"; echo "length ${#TEST_TOKEN}"', secrets: ['TEST_TOKEN'] } };
  if (/打开登录页/.test(text) && has('browser_navigate')) return { tool: 'browser_navigate', args: { url: 'data:text/html,<form><input name=u placeholder=账号><input type=password name=p placeholder=密码><button>登录</button></form>' } };
  const fill = text.match(/填(账号|密码) (\d+)/);
  if (fill && has('browser_fill_secret')) return { tool: 'browser_fill_secret', args: { name: 'DEMO_LOGIN', field: fill[1] === '账号' ? 'username' : 'password', ref: fill[2] } };
  // 群聊历史会合并成一段：只看最新的交接说明或用户消息
  const latest = text.includes('【交接：') ? text.slice(text.lastIndexOf('【交接：')) : text.slice(Math.max(0, text.lastIndexOf('[用户]：')));
  const ho = latest.match(/交给 ([^\s:：]+)[:：]\s*([\s\S]*)/);
  if (ho && has('handoff')) return { tool: 'handoff', args: { to: ho[1], message: ho[2] || '请接手' } };
  const call = text.match(/^调用工具 (\w+)\s*([\s\S]*)$/);
  if (call && has(call[1])) return { tool: call[1], args: call[2].trim() ? JSON.parse(call[2]) : {} };
  const pg = text.match(/发布页面(?:\s+(art_[a-z0-9]+))?/);
  if (pg && has('publish_page')) {
    const html = '<!doctype html><html><head><meta charset="utf-8"><title>周报</title></head><body><h1>本周进展</h1><table><tr><th>项目</th><th>进度</th></tr><tr><td>OpenBot</td><td>90%</td></tr></table><script>document.body.dataset.cookie = String(document.cookie); fetch("/api/bots").then(r => document.title = "LEAK " + r.status).catch(() => document.title = "BLOCKED")</script></body></html>';
    return { tool: 'publish_page', args: { title: pg[1] ? '本周进展（修订）' : '本周进展', html, ...(pg[1] ? { pageId: pg[1] } : {}) } };
  }
  const dg = text.match(/委派给 (bot_[a-z0-9]+)[:：]?\s*([\s\S]*)/);
  if (dg && has('delegate_task')) return { tool: 'delegate_task', args: { botId: dg[1], task: dg[2] || '帮我查一下' } };
  if (/^【委派结果：/.test(text)) return { text: `汇总：${text.split('\n')[1] ?? ''}` };
  if (/接管/.test(text) && has('request_human_takeover')) return { tool: 'request_human_takeover', args: { reason: '请在云电脑的浏览器里登录 example.com 账号，完成后点“完成，交还给 Bot”' } };
  if (/截图/.test(text) && has('browser_screenshot')) return { tool: 'browser_screenshot', args: {} };
  if (/打开/.test(text) && has('browser_navigate')) return { tool: 'browser_navigate', args: { url: 'https://example.com' } };
  if (/看图/.test(text)) {
    const imgs = (last.content ?? []).filter?.((c) => c.type === 'image_url').length ?? 0;
    return { text: `我收到了 ${imgs} 张图片。` };
  }
  if (/写文件/.test(text) && has('write_file')) return { tool: 'write_file', args: { path: '/workspace/notes/hello.md', content: '# Hello\n由 OpenBot 写入\n' } };
  return { text: `收到：${text}` };
}

const chunk = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

http
  .createServer(async (req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-1' }, { id: 'mock-2' }] }));
    }
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    const d = decide(body.messages ?? [], body.tools ?? []);
    const base = { id: 'mock-' + Date.now(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: d.text ?? '' }, finish_reason: 'stop' }], usage }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (d.tool) {
      chunk(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + Date.now(), type: 'function', function: { name: d.tool, arguments: '' } }] } }] });
      chunk(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(d.args) } }] } }] });
      chunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      for (const piece of d.text.match(/[\s\S]{1,6}/g)) {
        chunk(res, { ...base, choices: [{ index: 0, delta: { content: piece } }] });
        await new Promise((r) => setTimeout(r, 15));
      }
      chunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    chunk(res, { ...base, choices: [], usage });
    res.end('data: [DONE]\n\n');
  })
  .listen(PORT, process.env.HOST || '127.0.0.1', () => console.log(`[mock-llm] http://${process.env.HOST || '127.0.0.1'}:${PORT}/v1`));
