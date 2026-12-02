import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  clearTokenCache,
  decryptMessage,
  downloadMedia,
  encryptMessage,
  getAccessToken,
  getAgentInfo,
  msgSignature,
  parseXml,
  sendButtonCard,
  sendMarkdown,
  splitMarkdownByBytes,
  updateTemplateCardButton,
  uploadMedia,
  type WecomCreds,
} from '../src/lib/wecom/api.js';

const CORP_ID = 'ww1234567890abcdef';
const TOKEN = 'wecom_verify_token_123';
// 合法的 43 位 Base64 EncodingAESKey（解码后正好 32 字节）
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';

describe('企业微信：加解密、签名、XML 解析与 Markdown 分片', () => {
  it('AES-256-CBC + 32 字节 PKCS#7 加密与解密往返一致（含中文与不同长度边界）', () => {
    for (const plain of [
      'echostr_ok',
      '1',
      'a'.repeat(31),
      'a'.repeat(32),
      '<xml><ToUserName><![CDATA[ww123]]></ToUserName><Content><![CDATA[你好企业微信 🚀]]></Content></xml>',
    ]) {
      const cipher = encryptMessage(AES_KEY, CORP_ID, plain);
      const { message, receiveId } = decryptMessage(AES_KEY, cipher, CORP_ID);
      assert.equal(message, plain);
      assert.equal(receiveId, CORP_ID);
    }
  });

  it('CorpID 不匹配时拒绝解密', () => {
    const cipher = encryptMessage(AES_KEY, CORP_ID, 'secret');
    assert.throws(() => decryptMessage(AES_KEY, cipher, 'ww_other_corp'), /CorpID 不匹配/);
  });

  it('SHA-1 回调签名按字典序计算且稳定', () => {
    const cipher = encryptMessage(AES_KEY, CORP_ID, 'hello');
    const s1 = msgSignature(TOKEN, '1700000000', 'nonce1', cipher);
    const s2 = msgSignature(TOKEN, '1700000000', 'nonce1', cipher);
    assert.equal(s1, s2);
    assert.equal(s1.length, 40);
    assert.notEqual(s1, msgSignature(TOKEN, '1700000001', 'nonce1', cipher));
  });

  it('解析企业微信 XML（支持 CDATA、普通节点与实体转义）', () => {
    const xml = `<xml>
      <ToUserName><![CDATA[${CORP_ID}]]></ToUserName>
      <FromUserName><![CDATA[ZhangSan]]></FromUserName>
      <CreateTime>1700000123</CreateTime>
      <MsgType><![CDATA[text]]></MsgType>
      <Content><![CDATA[绑定 ABCD1234]]></Content>
      <MsgId>9988776655</MsgId>
      <AgentID>1000002</AgentID>
      <Extra>a &amp; b &lt;c&gt;</Extra>
    </xml>`;
    const p = parseXml(xml);
    assert.equal(p.ToUserName, CORP_ID);
    assert.equal(p.FromUserName, 'ZhangSan');
    assert.equal(p.MsgType, 'text');
    assert.equal(p.Content, '绑定 ABCD1234');
    assert.equal(p.MsgId, '9988776655');
    assert.equal(p.AgentID, '1000002');
    assert.equal(p.Extra, 'a & b <c>');
  });

  it('Markdown 按 UTF-8 字节数切分，每片不超过 1900 字节', () => {
    const longText = Array.from({ length: 40 }, (_, i) => `第 ${i} 段：${'企业微信数字员工测试内容'.repeat(6)}`).join('\n\n');
    const parts = splitMarkdownByBytes(longText, 1900);
    assert.ok(parts.length >= 2);
    for (const part of parts) {
      assert.ok(Buffer.byteLength(part, 'utf8') <= 1900, `分片超出字节限制: ${Buffer.byteLength(part, 'utf8')}`);
    }
  });
});

describe('企业微信：开放平台 HTTP 接口调用（Mock Server）', () => {
  let server: http.Server;
  let prevBase: string | undefined;
  const calls: { method: string; url: string; body?: any }[] = [];
  const creds: WecomCreds = { corpId: CORP_ID, agentId: 1000002, corpSecret: 'sec_test_123' };

  before(async () => {
    prevBase = process.env.WECOM_API_BASE;
    clearTokenCache();
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const raw = Buffer.concat(chunks);
      const ct = req.headers['content-type'] || '';
      const body = ct.includes('application/json') && raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
      calls.push({ method: req.method || 'GET', url: url.pathname + url.search, body });

      if (url.pathname === '/cgi-bin/gettoken') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'mock_token_xyz', expires_in: 7200 }));
        return;
      }
      if (url.pathname === '/cgi-bin/agent/get') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', agentid: 1000002, name: 'Niuma 数字员工' }));
        return;
      }
      if (url.pathname === '/cgi-bin/message/send') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', msgid: 'msg_1', response_code: 'rc_approval_1' }));
        return;
      }
      if (url.pathname === '/cgi-bin/message/update_template_card') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }
      if (url.pathname === '/cgi-bin/media/get') {
        res.setHeader('content-type', 'image/png');
        res.setHeader('content-disposition', 'attachment; filename="report.png"');
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      if (url.pathname === '/cgi-bin/media/upload') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok', media_id: 'media_up_1' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ errcode: 404, errmsg: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    process.env.WECOM_API_BASE = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    clearTokenCache();
    if (prevBase === undefined) delete process.env.WECOM_API_BASE;
    else process.env.WECOM_API_BASE = prevBase;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('获取并缓存 access_token，读取应用信息', async () => {
    const t1 = await getAccessToken(creds);
    const t2 = await getAccessToken(creds);
    assert.equal(t1, 'mock_token_xyz');
    assert.equal(t2, 'mock_token_xyz');
    assert.equal(calls.filter((c) => c.url.startsWith('/cgi-bin/gettoken')).length, 1);

    const info = await getAgentInfo(creds);
    assert.equal(info.name, 'Niuma 数字员工');
    assert.equal(info.agentid, 1000002);
  });

  it('发送 Markdown、发送审批按钮卡片、更新卡片按钮状态', async () => {
    await sendMarkdown(creds, 'ZhangSan', '**测试消息**');
    const cardRes = await sendButtonCard(creds, 'ZhangSan', {
      taskId: 'ap_1',
      title: '🛡️ 助手 请求审批',
      desc: '执行 Shell 命令',
      subTitle: 'ls -la',
      buttons: [
        { text: '允许', key: 'ap:approve:ap_1', style: 1 },
        { text: '拒绝', key: 'ap:deny:ap_1', style: 3 },
      ],
    });
    assert.equal(cardRes.response_code, 'rc_approval_1');

    await updateTemplateCardButton(creds, {
      userIds: ['ZhangSan'],
      responseCode: 'rc_approval_1',
      replaceName: '已允许',
    });

    const sendCalls = calls.filter((c) => c.url.startsWith('/cgi-bin/message/send'));
    assert.equal(sendCalls.length, 2);
    assert.equal(sendCalls[0].body.msgtype, 'markdown');
    assert.equal(sendCalls[1].body.msgtype, 'template_card');
    assert.equal(sendCalls[1].body.template_card.card_type, 'button_interaction');
    assert.equal(sendCalls[1].body.template_card.button_list.length, 2);
  });

  it('下载与上传临时素材', async () => {
    const dl = await downloadMedia(creds, 'media_in_1');
    assert.equal(dl.fileName, 'report.png');
    assert.equal(dl.contentType, 'image/png');
    assert.equal(dl.data.length, 4);

    const upId = await uploadMedia(creds, 'image', 'out.png', dl.data, 'image/png');
    assert.equal(upId, 'media_up_1');
  });
});
