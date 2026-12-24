// 豆包「天天领额度」每日自动签到（GitHub Actions 版）
// 原理：直接调用豆包电脑客户端的签到接口：
//   POST https://www.doubao.com/alice/ug/campaign/landing/checkin
//   body {"scene":"pc_incentive_task_mvp_v3"}
// 同一天重复请求是幂等的：返回 checked_in=true、idempotent=true，不会重复发额度。
//
// 凭据来自环境变量 DOUBAO_CREDENTIALS，单个对象或数组，每项：
//   {
//     "name": "account1",                 // 账号标识（日志与状态文件里用）
//     "cookie": "sessionid=...; ...",     // 抓包得到的登录 Cookie（"; " 分隔）
//     "url": "https://www.doubao.com/alice/ug/campaign/landing/checkin?...", // 签到接口完整 URL
//     "ua": "Mozilla/5.0 ... SamanthaDoubao/2.41.16",  // 可选
//     "body": "{\"scene\":\"pc_incentive_task_mvp_v3\"}" // 可选
//   }
//
// 状态文件 state/doubao.json：记录每个账号当天是否已签到成功，当天成功后后续运行直接跳过。
// 退出码：0 全部成功/今日已签；1 失败或登录态失效（需要重新抓包更新 Cookie）。

const fs = require('fs');
const path = require('path');

const DEFAULT_URL_PATH = '/alice/ug/campaign/landing/checkin';
const DEFAULT_URL_QUERY =
  'aid=497858&device_platform=web&language=zh&pc_version=2.41.16&version_code=20800';
const DEFAULT_BODY = '{"scene":"pc_incentive_task_mvp_v3"}';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.41.16';
const AUTH_EXPIRED_CODE = 710012001;
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 4000;

const STATE_FILE = process.env.CHECKIN_STATE_FILE || path.join(__dirname, 'state', 'doubao.json');
const DRY_RUN = ['1', 'true', 'yes'].includes(String(process.env.DRY_RUN || '').trim().toLowerCase());

function log(tag, msg) {
  const prefix = tag ? `[豆包][${tag}]` : '[豆包]';
  const line = `[${new Date().toISOString()}] ${prefix} ${msg}`;
  console.log(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      fs.appendFileSync(summary, line + '\n');
    } catch (_) {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 以北京时间（UTC+8）作为"今天"
function todayKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
    log('', `状态已记录: ${STATE_FILE}`);
  } catch (e) {
    log('', `警告: 状态文件写入失败（不影响签到）: ${e.message}`);
  }
}

function loadAccounts() {
  const raw = process.env.DOUBAO_CREDENTIALS;
  if (!raw || !raw.trim()) throw new Error('缺少 DOUBAO_CREDENTIALS（请在仓库 Settings → Secrets 配置）');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`DOUBAO_CREDENTIALS 不是合法 JSON: ${e.message}`);
  }
  const list = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean);
  if (!list.length) throw new Error('DOUBAO_CREDENTIALS 为空');
  return list.map((c, i) => {
    const name = String(c.name || `account${i + 1}`).trim();
    if (!c.cookie) throw new Error(`${name} 缺少 cookie`);
    const url = String(c.url || `https://www.doubao.com${DEFAULT_URL_PATH}?${DEFAULT_URL_QUERY}`).trim();
    return {
      name,
      cookie: String(c.cookie).trim(),
      url,
      ua: String(c.ua || DEFAULT_UA).trim(),
      body: String(c.body || DEFAULT_BODY).trim(),
    };
  });
}

function maskName(name) {
  return name;
}

async function checkinOne(acct) {
  const headers = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'agw-js-conv': 'str',
    'content-type': 'application/json',
    origin: 'https://www.doubao.com',
    referer: 'https://www.doubao.com/',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'cross-site',
    'user-agent': acct.ua,
    'x-lgw-req-sdk-type': '3',
    cookie: acct.cookie,
  };

  if (DRY_RUN) {
    log(maskName(acct.name), `🧪 DRY RUN：URL=${acct.url.slice(0, 100)}... | cookie 长度=${acct.cookie.length}`);
    return { ok: true, dryRun: true };
  }

  let lastErr = 'unknown';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(acct.url, {
        method: 'POST',
        headers,
        body: acct.body,
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch (_) {
        lastErr = `HTTP ${res.status} 返回非 JSON：${text.slice(0, 200)}`;
        log(maskName(acct.name), `❌ ${lastErr}`);
        if (res.status >= 500 || res.status === 429) {
          if (attempt < MAX_ATTEMPTS) {
            await sleep(RETRY_BASE_MS * attempt);
            continue;
          }
        }
        return { ok: false, error: lastErr };
      }

      const code = payload.code;
      const data = payload.data || {};
      if (code !== 0) {
        const msg = payload.msg || payload.message || '';
        if (code === AUTH_EXPIRED_CODE || /login|登录/i.test(String(msg))) {
          const err = `登录态已失效（code=${code} ${msg}），需要重新抓包更新 Cookie`;
          log(maskName(acct.name), `⚠️ ${err}`);
          return { ok: false, authExpired: true, error: err };
        }
        lastErr = `接口返回错误 code=${code} msg=${msg} raw=${text.slice(0, 200)}`;
        if ((res.status >= 500 || res.status === 429) && attempt < MAX_ATTEMPTS) {
          await sleep(RETRY_BASE_MS * attempt);
          continue;
        }
        log(maskName(acct.name), `❌ ${lastErr}`);
        return { ok: false, error: lastErr };
      }

      const checked = Boolean(data.checked_in);
      const idempotent = Boolean(data.idempotent);
      const date = data.checkin_date || '?';
      const days = data.continuous_days ?? '?';
      const reward = data.reward_amount ?? 0;

      if (checked && idempotent) {
        log(maskName(acct.name), `✅ ${date} 今日已签到过（幂等命中），连签 ${days} 天，本次未重复发放`);
      } else if (checked) {
        log(maskName(acct.name), `🎉 ${date} 签到成功！+${reward} 额度，连签 ${days} 天`);
      } else {
        log(maskName(acct.name), `⚠️ 接口返回正常但 checked_in=false：${text.slice(0, 200)}`);
      }
      return {
        ok: true,
        date,
        reward,
        days,
        idempotent,
        checked,
      };
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
      log(maskName(acct.name), `第 ${attempt}/${MAX_ATTEMPTS} 次请求异常：${lastErr}`);
      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_BASE_MS * attempt);
    }
  }
  log(maskName(acct.name), `❌ 重试 ${MAX_ATTEMPTS} 次后仍失败: ${lastErr}`);
  return { ok: false, error: lastErr };
}

async function main() {
  log('', '=== 开始豆包签到 ===');
  log('', `运行环境: ${process.platform} / node ${process.version}${DRY_RUN ? ' / DRY_RUN' : ''}`);

  const accounts = loadAccounts();
  const today = todayKey();

  const prev = loadState();
  const state = prev.date === today && prev.accounts ? prev : { date: today, accounts: {} };

  let failed = 0;
  for (const acct of accounts) {
    const done = state.accounts[acct.name];
    if (done && done.success === true) {
      log(maskName(acct.name), `状态记录：${today} 已签到成功（+${done.reward ?? '?'}，连签 ${done.days ?? '?'} 天），跳过`);
      continue;
    }

    const result = await checkinOne(acct);
    if (result.ok) {
      if (!result.dryRun) {
        state.accounts[acct.name] = {
          success: true,
          date: result.date,
          reward: result.reward,
          days: result.days,
          idempotent: result.idempotent,
          updatedAt: new Date().toISOString(),
          lastError: null,
        };
      }
    } else {
      failed += 1;
      state.accounts[acct.name] = {
        success: false,
        updatedAt: new Date().toISOString(),
        lastError: result.error || 'unknown',
        authExpired: Boolean(result.authExpired),
      };
    }
    state.updatedAt = new Date().toISOString();
    saveState(state);
  }

  if (failed > 0) {
    console.error(`[豆包] ${failed}/${accounts.length} 个账号签到失败`);
    process.exit(1);
  }
  log('', `全部 ${accounts.length} 个账号处理完成`);
}

main().catch((e) => {
  console.error(`[豆包] ERROR: ${e.message}`);
  process.exit(1);
});