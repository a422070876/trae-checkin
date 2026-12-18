#!/usr/bin/env node
/**
 * 魔搭 ModelScope 每日魔粒
 * ---------------------------------------------------------------------------
 * ModelScope 没有独立的"签到"接口：当天第一次带登录态请求
 *   GET /api/v1/users/login/info
 * 会被计为当日登录，服务端自动发放 daily_active(200) 与
 * aliyun_bindlogin(50) 魔粒（24 小时有效，不累积）。
 * 本脚本每天调用一次该接口，并打印账号与魔粒信息。
 *
 * 环境变量：
 *   MODELSCOPE_TOKEN  必填，https://modelscope.cn/my/myaccesstoken 生成（ms- 开头）
 *   MODELSCOPE_SITE   可选，cn（默认）| ai
 */

const TOKEN = (process.env.MODELSCOPE_TOKEN || '').trim();
const SITE = (process.env.MODELSCOPE_SITE || 'cn').toLowerCase();
const BASES = SITE === 'ai'
  ? ['https://modelscope.ai', 'https://modelscope.cn']
  : ['https://modelscope.cn', 'https://modelscope.ai'];

const HEADERS = {
  // 网页登录态的 cookie（m_session_id）就是这里的关键，Bearer 头同时带上无副作用
  Authorization: `Bearer ${TOKEN}`,
  Cookie: `m_session_id=${TOKEN}`,
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://modelscope.cn/',
};

async function call(base, path) {
  const res = await fetch(base + path, { headers: HEADERS });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, text, json };
}

function summarize(data) {
  const d = (data && data.Data) || {};
  const out = {};
  for (const k of ['UserId', 'Name', 'Username', 'Email', 'Phone', 'Organization', 'Avatar']) {
    if (d[k] !== undefined && d[k] !== null && d[k] !== '') out[k] = d[k];
  }
  return out;
}

async function main() {
  if (!TOKEN) {
    console.log('[ModelScope] 未配置 MODELSCOPE_TOKEN，跳过（不影响其他签到）');
    return;
  }

  let last = null;
  for (const base of BASES) {
    const r = await call(base, '/api/v1/users/login/info');
    last = r;
    if (r.status === 200 && r.json && r.json.Success !== false) {
      const info = summarize(r.json);
      console.log(`[ModelScope] ${base} 登录态正常：${JSON.stringify(info)}`);
      console.log('[ModelScope] 当日首次访问已计入登录，200 魔粒（绑定阿里云再 +50）由服务端自动发放，24 小时内有效');
      return;
    }
    if (r.status === 401 || r.status === 403) {
      console.log(`[ModelScope] ${base} 鉴权失败（HTTP ${r.status}），尝试下一个站点`);
      continue;
    }
    console.log(`[ModelScope] ${base} 返回异常：HTTP ${r.status} ${r.text.slice(0, 200)}`);
  }

  if (!last || last.status === 401 || last.status === 403) {
    console.log('[ModelScope] token 无效或已过期，请到 https://modelscope.cn/my/myaccesstoken 重新生成后更新 Secret');
    process.exitCode = 1;
    return;
  }
  process.exitCode = 1;
}

main().catch((e) => {
  console.log(`[ModelScope] 运行失败：${e && e.message ? e.message : e}`);
  process.exitCode = 1;
});
