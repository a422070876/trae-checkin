// AStudio（讯飞星辰 / TokenSpark）每日签到
// “签到”= 服务端每日登录赠送积分，没有独立按钮接口：
//   1) 用登录态请求客户端启动时会走的接口，形成当日活跃；
//   2) 若有“每日登录积分”弹窗，按客户端的“领取”行为标记完成；
//   3) 用 points/details 校验当天是否已到账（reason 含“每日登录”）。
// 凭据来自环境变量 ASTUDIO_CREDENTIALS，单个对象或数组：
//   { accountId, token, ssoSessionId, uid, mobile, savedAt }
const BASE = 'https://agent.xfyun.cn/xingchen-studio/';
const CLIENT_TYPE = '21'; // Windows 桌面端
const STUDIO_VERSION = (process.env.ASTUDIO_STUDIO_VERSION || '3.8.5').trim();
const RETRY_TIMES = Number(process.env.ASTUDIO_RETRY_TIMES || 4);
const RETRY_GAP_MS = 90 * 1000;

function log(tag, msg) {
  console.log(`[${new Date().toISOString()}] [AStudio]${tag ? ` [${tag}]` : ''} ${msg}`);
}

function loadAccounts() {
  const raw = process.env.ASTUDIO_CREDENTIALS;
  if (!raw) throw new Error('缺少 ASTUDIO_CREDENTIALS');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`ASTUDIO_CREDENTIALS 不是合法 JSON: ${e.message}`);
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  if (!list.length) throw new Error('ASTUDIO_CREDENTIALS 为空');
  for (const c of list) {
    if (!c.accountId || !c.token) throw new Error('凭据缺少 accountId 或 token');
  }
  const wantUid = (process.env.ASTUDIO_UID || '').trim();
  if (wantUid) {
    const hit = list.filter((c) => String(c.uid) === wantUid);
    if (!hit.length) throw new Error(`ASTUDIO_UID=${wantUid} 不在凭据中（现有：${list.map((c) => c.uid).join(', ')}）`);
    return hit;
  }
  return list;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const maskAccount = (id) => String(id).replace(/^(\d{2})\d+(\d{2})$/, '$1***$2');

function cookieHeader(cred) {
  return [
    cred.ssoSessionId ? `ssoSessionId=${cred.ssoSessionId}` : null,
    cred.ssoSessionId ? `sso_sessionid=${cred.ssoSessionId}` : null,
    `account_id=${cred.accountId}`,
    `token=${cred.token}`,
  ]
    .filter(Boolean)
    .join('; ');
}

class AuthError extends Error {}

async function call(cred, path, init = {}) {
  const url = new URL(path, BASE);
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      Cookie: cookieHeader(cred),
      clientType: CLIENT_TYPE,
      studioVersion: STUDIO_VERSION,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (_) {
    throw new Error(`${path} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
  }
  const code = payload && payload.code;
  if (res.status === 401 || res.status === 403 || code === 1002 || code === 1005) {
    throw new AuthError(`登录态失效（HTTP ${res.status}, code ${code}），请在客户端重新登录后同步 Secret`);
  }
  if (!res.ok || payload.flag !== true || code !== 0) {
    throw new Error(`${path} 请求失败：${payload.desc || `HTTP ${res.status}`}`);
  }
  return payload.data;
}

/** +08:00 偏移后按 UTC 输出 "YYYY-MM-DD HH:mm:ss"，与服务端口径一致 */
function formatShanghai(date) {
  const sh = new Date(date.getTime() + 8 * 3600 * 1000);
  const p = (v) => String(v).padStart(2, '0');
  return (
    `${sh.getUTCFullYear()}-${p(sh.getUTCMonth() + 1)}-${p(sh.getUTCDate())} ` +
    `${p(sh.getUTCHours())}:${p(sh.getUTCMinutes())}:${p(sh.getUTCSeconds())}`
  );
}

async function todayDailyLogin(cred) {
  const now = new Date();
  const shNow = new Date(now.getTime() + 8 * 3600 * 1000);
  const start = new Date(Date.UTC(shNow.getUTCFullYear(), shNow.getUTCMonth(), shNow.getUTCDate()) - 8 * 3600 * 1000);
  const query = new URLSearchParams({
    startTime: formatShanghai(start),
    endTime: formatShanghai(now),
    pageNum: '1',
    pageSize: '50',
    direction: 'CREDIT',
  });
  const data = await call(cred, `points/details?${query.toString()}`);
  const items = Array.isArray(data.items) ? data.items : [];
  return items.find((it) => String(it.reason || '').includes('每日登录')) || null;
}

async function activateOnce(cred) {
  const info = await call(cred, '/xingchen-studio/userInfo');
  const balance = await call(cred, 'points/balance');
  await call(cred, 'membership/me');
  const planConfig = await call(cred, 'membership/plan-config');
  const popups = await call(cred, 'client-popups/pending');

  const dailyPopup = (popups || []).find((p) => p && p.componentType === 'DAILY_REWARD_DIALOG');
  if (dailyPopup) {
    await call(cred, 'client-popups/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ popupId: dailyPopup.popupId, instanceKey: dailyPopup.instanceKey, completed: true }),
    });
    log('', `已按客户端“领取”流程标记每日积分弹窗（popupId=${dailyPopup.popupId}）`);
  }
  return { info, balance, planConfig };
}

async function checkinOne(cred) {
  const tag = maskAccount(cred.accountId);
  const plan = cred.planCode ? `（${cred.planCode}）` : '';
  log(tag, `开始签到${plan}`);
  for (let attempt = 1; attempt <= RETRY_TIMES; attempt++) {
    try {
      const { info, balance, planConfig } = await activateOnce(cred);
      if (info && info.userInfo && info.userInfo.uid && cred.uid && String(info.userInfo.uid) !== String(cred.uid)) {
        log(tag, `WARN: 服务端 uid=${info.userInfo.uid} 与凭据 uid=${cred.uid} 不一致，请确认 Secret 是否过期`);
      }
      const daily = await todayDailyLogin(cred);
      if (daily) {
        const expected = (planConfig && (planConfig.plans || []).find((p) => p.planCode === cred.planCode) || {}).dailyLoginPoints;
        log(
          tag,
          `今日已到账 ${daily.amount} 积分${expected ? `（应发 ${expected}）` : ''}，` +
            `入账时间 ${daily.createTime}，当前总积分 ${balance.totalBalance}`
        );
        return true;
      }
      log(tag, `第 ${attempt}/${RETRY_TIMES} 次请求完成，但今日暂无“每日登录赠送”记录，稍后重试`);
    } catch (e) {
      if (e instanceof AuthError) {
        log(tag, `签到失败：${e.message}`);
        return false;
      }
      log(tag, `第 ${attempt}/${RETRY_TIMES} 次请求异常：${e.message}`);
    }
    if (attempt < RETRY_TIMES) await sleep(RETRY_GAP_MS);
  }
  log(tag, '多次尝试后仍未确认到账');
  return false;
}

async function main() {
  const accounts = loadAccounts();
  log('', `共 ${accounts.length} 个 AStudio 账号`);
  const results = [];
  for (const cred of accounts) {
    results.push(await checkinOne(cred));
  }
  const failed = results.filter((ok) => !ok).length;
  if (failed) {
    console.error(`[AStudio] ${failed}/${accounts.length} 个账号签到未确认到账`);
    process.exit(1);
  }
  log('', '全部账号处理完成');
}

main().catch((e) => {
  console.error(`[AStudio] ERROR: ${e.message}`);
  process.exit(1);
});
