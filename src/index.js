/**
 * Gopeed 夸克网盘解析扩展
 * 适配 Gopeed 2.0（GopeedLab/gopeed v2.0.0 扩展运行时）
 *
 * 2.0 扩展 API 变更点（见 MIGRATION.md）：
 *  - onResolve 结果写入 ctx.res（不再使用 ctx.done）
 *  - onStart 的 ctx.task.meta.req 为 ExtensionTaskRequest，改链由 setUrl/setHeaders/putLabel 提供
 *  - 解析结果不再自动注入扩展身份标签，onStart 的 labels 匹配由本扩展自行打标
 *  - 内置 fetch（支持自定义 Cookie 头与 response.headers.getSetCookie），移除 superagent/XHR 依赖
 *
 * @version 2.1.2
 * @author muyan556
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const API_BASE_URL = "https://pan.quark.cn";
const DRIVE_BASE_URL = "https://drive-pc.quark.cn";
const MAX_RETRY = 3;
const RETRY_DELAY = 1500;
// 单个转存批次失败后的整批重试次数
const CHUNK_RETRY = 2;
const PAGE_SIZE = 100;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const isThenable = (v) => !!v && typeof v.then === 'function';
const errMsg = (e) => (e && e.message) || String(e);

// ─── 2.0 兼容层 ────────────────────────────────────────────────

// 2.0 的 storage 是同步 Go 方法；包装顺带兼容返回 Promise 的形态
async function storageGet(key) {
    const v = gopeed.storage.get(key);
    return isThenable(v) ? await v : v;
}

async function storageSet(key, value) {
    const v = gopeed.storage.set(key, value);
    if (isThenable(v)) await v;
}

function settingsValue(name) {
    const settings = gopeed.settings || {};
    return settings[name];
}

// 目录扫描并发：默认 3，硬上限 6（再高容易触发风控）
function scanConcurrency() {
    const n = parseInt(settingsValue('scan_concurrency'));
    if (!n || n < 1) return 1;
    return Math.min(n, 6);
}

// 有界并发 map，结果保持输入顺序
async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        while (true) {
            const i = cursor++;
            if (i >= items.length) return;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}

// 取直链里的 Expires（秒），用于本地判断过期
function linkExpiry(url) {
    try {
        const v = parseInt(new URL(url).searchParams.get('Expires'));
        return isNaN(v) ? 0 : v;
    } catch (e) {
        return 0;
    }
}

// ─── Cookie 指纹（纯 JS SHA-256，沙箱里没有 crypto）──────────────

const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

const rotr32 = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

function utf8Bytes(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x80) {
            out.push(c);
        } else if (c < 0x800) {
            out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        } else if (c >= 0xd800 && c <= 0xdbff) {
            const c2 = str.charCodeAt(++i);
            const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        } else {
            out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        }
    }
    return out;
}

function hex32(x) {
    let s = (x >>> 0).toString(16);
    while (s.length < 8) s = '0' + s;
    return s;
}

function sha256Hex(input) {
    const bytes = utf8Bytes(input == null ? '' : String(input));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const hi = Math.floor(bitLen / 4294967296);
    const lo = bitLen >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);

    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const w = new Array(64);

    for (let off = 0; off < bytes.length; off += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = ((bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) |
                (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]) >>> 0;
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
        for (let i = 0; i < 64; i++) {
            const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(hex32).join('');
}

// Cookie 只发往夸克自家域名，防止直链将来换域名时把会话凭证带出去；
// 回环地址是为本地 mock/自建代理留的例外，凭证发往本机没有外泄路径
function isQuarkHost(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host === 'quark.cn' || host.slice(-9) === '.quark.cn') return true;
        return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    } catch (e) {
        return false;
    }
}

// 读取响应中的 set-cookie：2.0 的 fetch 提供 getSetCookie()，回退到 get('set-cookie')
function readSetCookies(response) {
    try {
        const headers = response && response.headers;
        if (!headers) return [];
        if (typeof headers.getSetCookie === 'function') {
            const list = headers.getSetCookie();
            return Array.isArray(list) ? list : [];
        }
        if (typeof headers.get === 'function') {
            const value = headers.get('set-cookie');
            return value ? [value] : [];
        }
    } catch (e) {
        // 读取失败按无 cookie 处理
    }
    return [];
}

function baseHeaders(extra) {
    return Object.assign({
        'User-Agent': USER_AGENT,
        'Referer': API_BASE_URL + '/',
        'Origin': API_BASE_URL,
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/json;charset=UTF-8'
    }, extra || {});
}

// ─── 工具函数 ──────────────────────────────────────────────────

function parseShareUrl(url) {
    if (!url || typeof url !== 'string') throw new Error('无效的分享链接');
    const clean = url.replace(/\[.*?\]/g, '').trim();
    let pwdId = '', passcode = '', pdirFid = '';

    const idMatch = clean.match(/\/s\/([a-zA-Z0-9]+)/);
    if (idMatch && idMatch[1]) pwdId = idMatch[1];
    else if (clean.length > 10 && clean.match(/^[a-zA-Z0-9]+$/)) pwdId = clean;

    const pwMatch = clean.match(/[?&](pwd|password|pw)=([a-zA-Z0-9]{4})/i);
    if (pwMatch && pwMatch[2]) passcode = pwMatch[2];

    const dirMatch = clean.match(/#\/list\/share\/([a-zA-Z0-9]+)/);
    if (dirMatch && dirMatch[1]) pdirFid = dirMatch[1];

    if (!pwdId) throw new Error('无法从链接中解析出分享 ID');
    return { pwdId, passcode, pdirFid };
}

// ─── Cookie 管理 ───────────────────────────────────────────────

// 一次事件生命周期内缓存，避免每次请求都反序列化整个扩展存储
let cookieCache = null;

async function getCookie() {
    if (cookieCache !== null) return cookieCache;
    const stored = await storageGet('quark_cookie');
    cookieCache = stored || (settingsValue('cookie') || '').toString().trim();
    return cookieCache;
}

async function updateCookie(newCookie) {
    cookieCache = newCookie;
    await storageSet('quark_cookie', newCookie);
    gopeed.logger.debug('Cookie 已更新');
}

// ─── 网络请求（Gopeed 2.0 内置 fetch）────────────────────────────

// opts.label 用于错误定位；opts.allowRetry=false 表示该请求不幂等，禁止传输层自动重试
async function requestApi(url, method, data = {}, opts = {}) {
    const label = opts.label || 'api';
    const allowRetry = opts.allowRetry !== false;
    const attempt = opts.attempt || 0;

    const cookie = await getCookie();
    if (!cookie) throw new Error('未配置 Cookie，请在扩展设置中填入');

    try {
        const init = {
            method: method || 'GET',
            headers: baseHeaders({ 'Cookie': cookie })
        };
        if (init.method !== 'GET' && init.method !== 'HEAD') {
            init.body = JSON.stringify(data || {});
        }

        const response = await fetch(url, init);
        const setCookies = readSetCookies(response);
        if (setCookies.length > 0) {
            await updatePuusFromSetCookies(setCookies);
        }

        if (response.status >= 400) {
            throw new Error('HTTP ' + response.status);
        }

        const text = await response.text();
        let result;
        try {
            result = text ? JSON.parse(text) : {};
        } catch (e) {
            throw new Error('响应不是合法 JSON: ' + text.slice(0, 120));
        }

        if (result && (result.code === 40001 || result.code === 10000)) {
            throw new Error('Cookie 已失效或登录过期，请重新获取 (代码: ' + result.code + ')');
        }
        return result;
    } catch (error) {
        const message = errMsg(error);
        if (message.indexOf('Cookie 已失效') >= 0) throw error;
        if (allowRetry && attempt < MAX_RETRY) {
            await sleep(RETRY_DELAY);
            return requestApi(url, method, data, Object.assign({}, opts, { attempt: attempt + 1 }));
        }
        throw new Error(label + ' 请求失败: ' + message + (allowRetry ? '' : '（该请求不自动重试）'));
    }
}

// 从响应头中提取并更新 __puus（2.0 用 getSetCookie 读取，语义与原 superagent 版本一致）
async function updatePuusFromSetCookies(setCookies) {
    try {
        const list = Array.isArray(setCookies) ? setCookies : [];
        const puusCookie = list.find(c => typeof c === 'string' && c.startsWith('__puus'));
        if (!puusCookie) return;

        const puusPart = puusCookie.split(';')[0];
        if (!puusPart) return;

        const currentCookie = (await getCookie()) || '';
        const cookieParts = currentCookie.split(';').map(s => s.trim()).filter(Boolean);
        const puusIndex = cookieParts.findIndex(c => c.startsWith('__puus='));

        if (puusIndex >= 0) cookieParts[puusIndex] = puusPart;
        else cookieParts.push(puusPart);

        await updateCookie(cookieParts.join('; '));
        gopeed.logger.debug('__puus 已自动刷新');
    } catch (e) {
        // 静默失败
    }
}

// ─── 夸克 API ──────────────────────────────────────────────────

async function apiGetToken(pwdId, passcode) {
    const url = API_BASE_URL + '/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&__dt=' + Date.now();
    const res = await requestApi(url, 'POST', { pwd_id: pwdId, passcode: passcode || '' }, { label: 'token' });
    if (res.code !== 0) {
        if (res.code === 31001) throw new Error('此分享需要提取码，请在链接末尾加上 ?pwd=密码');
        if (res.code === 31002) throw new Error('分享链接已失效或被取消');
        throw new Error('获取 Token 失败: ' + res.message + ' (' + res.code + ')');
    }
    return res.data;
}

async function apiGetDetail(pwdId, stoken, pdirFid = '', page = 1) {
    const url = API_BASE_URL + '/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc&pwd_id=' + pwdId +
        '&stoken=' + encodeURIComponent(stoken) + '&pdir_fid=' + pdirFid + '&_page=' + page +
        '&_size=' + PAGE_SIZE + '&_sort=file_type:asc,updated_at:desc&__dt=' + Date.now();
    const res = await requestApi(url, 'GET', {}, { label: 'detail' });
    if (res.code !== 0) throw new Error('获取文件列表失败: ' + res.message);
    return {
        list: (res.data && res.data.list) || [],
        _count: (res.metadata && res.metadata._count) || 0,
        _total: (res.metadata && res.metadata._total) || 0
    };
}

// 扫一个目录的所有页。网络波动可能让某一页被截断或提前结束，
// 因此拿到条目数后要和 metadata 里的总数对一下，对不上就整目录补扫一次。
async function apiGetAllDetail(pwdId, stoken, pdirFid = '') {
    const collect = async () => {
        const files = [];
        let total = 0;
        let page = 1;

        while (true) {
            const result = await apiGetDetail(pwdId, stoken, pdirFid, page);
            files.push(...result.list);
            if (result._total > 0) total = result._total;

            if (result.list.length === 0 || result._count < PAGE_SIZE) break;

            page++;
            gopeed.logger.debug('正在获取第 ' + page + ' 页...');
        }
        return { files, total };
    };

    let { files, total } = await collect();
    if (total > 0 && files.length < total) {
        gopeed.logger.warn('目录 ' + (pdirFid || 'root') + ' 只取到 ' + files.length + '/' + total + ' 个条目，补扫一次');
        const retry = await collect();
        if (retry.files.length > files.length) {
            gopeed.logger.info('补扫后取到 ' + retry.files.length + ' 个条目');
            files = retry.files;
        } else {
            gopeed.logger.warn('补扫后仍是 ' + retry.files.length + ' 个条目，可能被服务端截断');
        }
    }

    return { list: files };
}

async function apiSaveFile(pwdId, stoken, fidList, fidTokenList) {
    const url = DRIVE_BASE_URL + '/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc';
    // 转存不幂等：传输层不重试；网络层失败连服务端是否已执行都不确定，标成 ambiguous
    let res;
    try {
        res = await requestApi(url, 'POST', {
            fid_list: fidList, fid_token_list: fidTokenList,
            to_pdir_fid: "0", pwd_id: pwdId, stoken, pdir_fid: "0", scene: "link"
        }, { label: 'save', allowRetry: false });
    } catch (e) {
        e.saveAmbiguous = true;
        throw e;
    }
    // 服务端明确拒绝（code !== 0）说明没执行，可安全重试
    if (res.code !== 0) throw new Error('转存失败 (代码:' + res.code + '): ' + res.message);

    const syncFids = res.data && res.data.task_resp && res.data.task_resp.data &&
        res.data.task_resp.data.save_as && res.data.task_resp.data.save_as.save_as_top_fids;
    if (res.data && res.data.task_sync && Array.isArray(syncFids) && syncFids.length > 0) {
        return { taskId: res.data.task_id, savedFids: syncFids };
    }
    return { taskId: res.data && res.data.task_id };
}

async function apiPollTask(taskId, fileCount = 1) {
    // 按时间而不是次数设上限；间隔从 1s 退避到 5s，大文件转存不会过早超时
    const budgetMs = Math.min(600000, 60000 + fileCount * 1000);
    const startedAt = Date.now();
    let delay = 1000;
    let pollCount = 0;
    gopeed.logger.info('[任务 ' + taskId + '] 云端转存排队中...');

    while (Date.now() - startedAt < budgetMs) {
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.5), 5000);
        pollCount++;
        if (pollCount % 5 === 0) {
            gopeed.logger.info('[任务 ' + taskId + '] 处理中... 已等待 ' + Math.round((Date.now() - startedAt) / 1000) + ' 秒');
        }

        const url = DRIVE_BASE_URL + '/1/clouddrive/task?pr=ucpro&fr=pc&task_id=' + taskId + '&__dt=' + Date.now();
        const res = await requestApi(url, 'GET', {}, { label: 'task' });
        const data = res.data || {};

        if (data.status === 2 || data.status === 1) {
            const saveAs = data.save_as || {};
            const fids = saveAs.save_as_top_fids || saveAs.save_as_select_top_fids;
            if (Array.isArray(fids) && fids.length > 0) return fids;
            if (data.status === 2) return [];
        }
        if (data.status === 3) throw new Error('转存失败，云端空间满或风控触发');
    }
    throw new Error('转存超时（已等待 ' + Math.round((Date.now() - startedAt) / 1000) + ' 秒）');
}

async function apiGetDownloadLink(fids) {
    if (!fids || fids.length === 0) return [];
    const BATCH_SIZE = 50;
    let allLinks = [];

    for (let i = 0; i < fids.length; i += BATCH_SIZE) {
        const chunk = fids.slice(i, i + BATCH_SIZE);
        const url = DRIVE_BASE_URL + '/1/clouddrive/file/download?pr=ucpro&fr=pc';
        const res = await requestApi(url, 'POST', { fids: chunk }, { label: 'download' });
        if (res.code === 23018) throw new Error('触发夸克限制(23018)，账号可能被风控');
        if (res.code !== 0) throw new Error('获取直链失败: ' + res.message);
        if (Array.isArray(res.data)) allLinks = allLinks.concat(res.data);
    }
    return allLinks;
}

let deleteFailures = 0;

async function apiDeleteFile(fids) {
    const url = DRIVE_BASE_URL + '/1/clouddrive/file/delete?pr=ucpro&fr=pc';
    try {
        await requestApi(url, 'POST', { action_type: 2, filelist: fids, exclude_fids: [] }, { label: 'delete' });
    } catch (e) {
        deleteFailures++;
        gopeed.logger.warn('清理失败 (忽略): ' + errMsg(e));
    }
}

async function apiGetCapacity() {
    const url = DRIVE_BASE_URL + '/1/clouddrive/member?pr=ucpro&fr=pc&fetch_subscribe=true&fetch_identity=true';
    try {
        const res = await requestApi(url, 'GET', {}, { label: 'member' });
        const data = (res && res.data) || {};
        if (data.total_capacity !== undefined && data.use_capacity !== undefined) {
            return Math.max(0, data.total_capacity - data.use_capacity);
        }
        return -1;
    } catch (e) {
        return -1;
    }
}

// ─── 业务逻辑 ──────────────────────────────────────────────────

async function getAllFiles(pwdId, stoken, pdirFid = '', parentPath = '', maxCount = 0, currentCount = { value: 0 }) {
    const detail = await apiGetAllDetail(pwdId, stoken, pdirFid);
    const allFiles = [];
    const dirs = [];

    for (const item of (detail.list || [])) {
        if (maxCount > 0 && currentCount.value >= maxCount) {
            gopeed.logger.info('已达到最大文件数量限制 (' + maxCount + ')，停止扫描');
            break;
        }

        const currentPath = parentPath ? (parentPath + '/' + item.file_name) : item.file_name;

        if (item.dir) {
            dirs.push({ fid: item.fid, path: currentPath });
        } else {
            allFiles.push(Object.assign({}, item, { path: parentPath }));
            currentCount.value++;
        }
    }

    if (dirs.length === 0) return allFiles;

    const subLists = await mapLimit(dirs, scanConcurrency(), async (d) => {
        if (maxCount > 0 && currentCount.value >= maxCount) return [];
        gopeed.logger.debug('扫描文件夹: ' + d.path);
        return getAllFiles(pwdId, stoken, d.fid, d.path, maxCount, currentCount);
    });

    for (const sub of subLists) allFiles.push(...sub);
    return allFiles;
}

async function processSmartChunks(pwdId, stoken, allFiles, availableSpace, shouldDelete) {
    const finalParsedFiles = [];
    let chunks = [];
    let skippedCount = 0;

    allFiles.sort((a, b) => (a.size || 0) - (b.size || 0));
    const safeBuffer = 100 * 1024 * 1024;
    const maxChunkSize = availableSpace !== -1 ? Math.max(0, availableSpace - safeBuffer) : Infinity;

    let validFiles = [];
    for (const file of allFiles) {
        if (availableSpace !== -1 && file.size > maxChunkSize) {
            skippedCount++;
        } else {
            validFiles.push(file);
        }
    }

    if (validFiles.length === 0) {
        throw new Error('网盘空间严重不足 (可用: ' + (availableSpace / 1073741824).toFixed(2) + 'GB)，最小的一个文件也无法转存！');
    }

    let currentChunk = [];
    let currentChunkSize = 0;
    let totalAccumulatedSize = 0;

    for (const file of validFiles) {
        if (!shouldDelete && availableSpace !== -1 && (totalAccumulatedSize + file.size > maxChunkSize)) {
            skippedCount++;
            continue;
        }
        if (currentChunkSize + file.size > maxChunkSize && currentChunk.length > 0) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentChunkSize = 0;
        }
        currentChunk.push(file);
        currentChunkSize += file.size;
        totalAccumulatedSize += file.size;
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    deleteFailures = 0;
    gopeed.logger.info('[策略] 共提交 ' + (allFiles.length - skippedCount) + ' 个文件，切割为 ' + chunks.length +
        ' 批次轮转。边存边删模式: ' + (shouldDelete ? '已开启' : '未开启'));

    const failedFiles = [];

    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        gopeed.logger.info('[进度] 正在处理第 ' + (i + 1) + '/' + chunks.length + ' 批次 (包含 ' + chunk.length + ' 个文件)...');

        // 已拿到的直链立刻保留，只对未匹配的文件重试：
        // 否则网络一波动就要整批重存，已成功的几十个文件会连同云盘副本一起作废
        const collected = [];
        let pending = chunk.slice();
        let lastErr = null;

        for (let attempt = 0; attempt <= CHUNK_RETRY && pending.length > 0; attempt++) {
            if (attempt > 0) {
                gopeed.logger.warn('[重试] 第 ' + (i + 1) + ' 批剩余 ' + pending.length + ' 个文件，第 ' + attempt + ' 次重试...');
                await sleep(RETRY_DELAY);
            }
            try {
                const res = await transferChunk(pwdId, stoken, pending, shouldDelete);
                lastErr = null;
                if (res.files.length > 0) collected.push(...res.files);
                pending = res.unmatched;
                if (pending.length > 0 && attempt < CHUNK_RETRY) {
                    if (!shouldDelete) {
                        // 非边存边删模式不做子集重试：重存会在网盘留下用不上的副本
                        break;
                    }
                    gopeed.logger.warn('[重试] 第 ' + (i + 1) + ' 批有 ' + pending.length + ' 个文件未取到直链，只重试这一部分');
                }
            } catch (e) {
                lastErr = e;
                gopeed.logger.warn('[警告] 第 ' + (i + 1) + ' 批第 ' + (attempt + 1) + ' 次失败: ' + errMsg(e));
                if (e && e.saveAmbiguous) {
                    gopeed.logger.warn('[安全] 第 ' + (i + 1) + ' 批转存结果未知，停止重试以免云端留下重复副本');
                    break;
                }
            }
        }

        if (collected.length > 0) finalParsedFiles.push(...collected);
        if (pending.length > 0) {
            failedFiles.push(...pending.map(f => f.file_name));
            gopeed.logger.error('[未完成] 第 ' + (i + 1) + ' 批有 ' + pending.length + ' 个文件未取到直链: ' +
                pending.slice(0, 5).map(f => f.file_name).join(', ') + (pending.length > 5 ? ' ...' : ''));
            if (collected.length === 0) {
                gopeed.logger.error('[失败] 第 ' + (i + 1) + ' 批 ' + chunk.length + ' 个文件全部未取到直链' +
                    (lastErr ? ': ' + errMsg(lastErr) : ''));
            }
        }
    }

    if (deleteFailures > 0) {
        gopeed.logger.warn('有 ' + deleteFailures + ' 次云端清理失败，网盘里可能残留转存副本，可手动删除');
    }

    return { finalParsedFiles, skippedCount, failedFiles };
}

// 转存一批、取直链并回填匹配结果；抛出即视为整批失败
async function transferChunk(pwdId, stoken, chunk, shouldDelete) {
    const fids = chunk.map(f => f.fid);
    const tokens = chunk.map(f => f.share_fid_token || f.fid_token);

    // savedFids 一旦拿到就必须「要么用上、要么删掉」：
    // 取链或轮询中途失败时如果直接抛出，边存边删模式下那些副本永远没人清，会慢慢占满配额
    let savedFids = null;
    try {
        const saveRes = await apiSaveFile(pwdId, stoken, fids, tokens);
        savedFids = (saveRes.savedFids && saveRes.savedFids.length > 0)
            ? saveRes.savedFids
            : await apiPollTask(saveRes.taskId, chunk.length);
        if (savedFids.length === 0) throw new Error('转存任务未返回 fid');

        const downloadData = await apiGetDownloadLink(savedFids);
        if (downloadData.length === 0) throw new Error('未取到任何直链');

        const usedMap = new Set();
        const files = [];
        // 云盘遇到重名会改名（a.mp4 → a(1).mp4），所以按「大小相同 + 名称互相包含」匹配；
        // 配不上就记为未完成交给重试，绝不兜底硬配，否则会下到"名字对、内容错"的文件
        const baseName = (n) => (n || '').replace(/\.[^/.]+$/, '');
        // savedFids 与 chunk 的顺序不保证一致：长度对不上就不回填 fid，
        // 宁可不做刷新，也不能让 onStart 拿错误的 fid 换到别的文件的链接
        const fidAligned = savedFids.length === chunk.length;

        downloadData.forEach(dLink => {
            const matchIdx = chunk.findIndex((orig, idx) => {
                if (usedMap.has(idx)) return false;
                if (orig.size !== dLink.size) return false;
                if (orig.file_name === dLink.file_name) return true;
                const a = baseName(orig.file_name);
                const b = baseName(dLink.file_name);
                return a.length > 0 && b.length > 0 && (dLink.file_name.indexOf(a) >= 0 || orig.file_name.indexOf(b) >= 0);
            });
            if (matchIdx === -1) {
                gopeed.logger.warn('[匹配] 直链 ' + dLink.file_name + ' (' + dLink.size + 'B) 找不到对应原文件，记为未完成');
                return;
            }

            usedMap.add(matchIdx);
            const orig = chunk[matchIdx];
            files.push({
                name: orig.file_name,
                size: dLink.size,
                path: orig.path || '',
                url: dLink.download_url,
                fid: fidAligned ? savedFids[matchIdx] : '',
            });
        });

        if (shouldDelete) {
            gopeed.logger.info('[清理] 正在释放本批次占据的网盘空间...');
            await apiDeleteFile(savedFids);
        }

        const unmatched = chunk.filter((_, idx) => !usedMap.has(idx));
        return { files, unmatched };
    } catch (e) {
        // 半途失败：这批副本拿不到直链，留着只会占配额，边存边删模式下顺手回收
        if (savedFids && savedFids.length > 0 && shouldDelete) {
            gopeed.logger.warn('[清理] 本批未取到直链，回收已转存的 ' + savedFids.length + ' 个副本');
            await apiDeleteFile(savedFids);
        }
        throw e;
    }
}

// ─── onResolve ─────────────────────────────────────────────────

gopeed.events.onResolve(async (ctx) => {
    try {
        gopeed.logger.info("=== 夸克网盘解析开始 ===");

        const settingsCookie = ((settingsValue('cookie') || '') + '').trim();
        const storedCookie = await storageGet('quark_cookie');

        // 用户在设置里清空 Cookie 时，把扩展存储里的副本一起清掉，避免旧会话残留
        if (!settingsCookie) {
            if (storedCookie || cookieCache) {
                cookieCache = null;
                await storageSet('quark_cookie', '');
                await storageSet('last_cookie_hash', '');
                await storageSet('last_settings_cookie', '');
                gopeed.logger.info('设置中的 Cookie 已清空，扩展存储同步清空');
            }
            throw new Error('未配置 Cookie，请在扩展设置中填入');
        }

        // 变化检测只比对指纹，存储里不再留第二份 Cookie 原文
        const settingsCookieHash = sha256Hex(settingsCookie);
        const lastCookieHash = await storageGet('last_cookie_hash');
        if (!storedCookie || settingsCookieHash !== lastCookieHash) {
            cookieCache = settingsCookie;
            await storageSet('quark_cookie', settingsCookie);
            await storageSet('last_cookie_hash', settingsCookieHash);
            // 2.1.1 及更早版本存的是明文副本，升级后清掉
            await storageSet('last_settings_cookie', '');
            gopeed.logger.debug('已同步最新 Cookie 到扩展存储');
        }

        // 2.0 的 ctx.req 同时提供 url 与 rawUrl，rawUrl 保留 #/list/share/... 片段
        const shareUrl = (ctx.req && (ctx.req.rawUrl || ctx.req.url)) || '';
        const { pwdId, passcode, pdirFid } = parseShareUrl(shareUrl);

        gopeed.logger.info("1. 正在获取分享信息...");
        const tokenData = await apiGetToken(pwdId, passcode);
        const shareTitle = tokenData.title || 'Quark_Download';

        gopeed.logger.info("2. 正在递归扫描文件夹结构...");
        const maxFileCount = parseInt(settingsValue('max_file_count')) || 0;
        if (maxFileCount > 0) {
            gopeed.logger.info('--> 最大文件数量限制: ' + maxFileCount);
        }

        const allFiles = await getAllFiles(pwdId, tokenData.stoken, pdirFid, '', maxFileCount);
        if (allFiles.length === 0) throw new Error('此分享链接中没有找到文件');

        const totalSize = allFiles.reduce((s, f) => s + (f.size || 0), 0);
        gopeed.logger.info('--> 扫描完毕: 共 ' + allFiles.length + ' 个文件，总计 ' + (totalSize / 1073741824).toFixed(2) + ' GB');

        gopeed.logger.info("3. 检查网盘空间，制定转存策略...");
        const availableSpace = await apiGetCapacity();
        if (availableSpace >= 0) {
            gopeed.logger.info('--> 当前网盘单次可用承载空间: ' + (availableSpace / 1073741824).toFixed(2) + ' GB');
        } else {
            gopeed.logger.info('--> 获取容量失败，将执行盲转策略');
        }

        const shouldDelete = (settingsValue('delete_file') + '') === "1";

        gopeed.logger.info("4. 开始轮转提取下载直链...");
        const { finalParsedFiles, skippedCount, failedFiles } = await processSmartChunks(pwdId, tokenData.stoken, allFiles, availableSpace, shouldDelete);

        if (finalParsedFiles.length === 0) {
            throw new Error('提取失败，转存任务未生成有效直链。可能原因：网盘空间不足、分享链接已失效、或 API 调用失败。请检查：\n' +
                '- 分享链接是否还能正常查看文件\n' +
                '- Cookie 是否完整有效（建议重新在浏览器复制）\n' +
                '- 文件大小是否超过当前网盘可用空间（扩展会自动跳过超大文件）\n' +
                '- 网络波动造成的临时失败，重新解析一次通常可恢复');
        }
        gopeed.logger.info('=== 解析成功! 本次有效获取: ' + finalParsedFiles.length + '/' + allFiles.length + ' 个文件直链 ===');

        let finalTitle = shareTitle;
        if (skippedCount > 0) {
            finalTitle += ' (因空间满已跳过' + skippedCount + '个大文件)';
            gopeed.logger.warn('存在 ' + skippedCount + ' 个文件因自身大小超过了网盘可用空间，无法处理。');
        }
        if (failedFiles.length > 0) {
            finalTitle += ' (' + failedFiles.length + '个文件未取到直链，可重试)';
            gopeed.logger.warn('有 ' + failedFiles.length + ' 个文件未能取到直链，重新解析可重试: ' +
                failedFiles.slice(0, 8).join(', ') + (failedFiles.length > 8 ? ' ...' : ''));
        }

        // 下载用的 Cookie 不再写进任务记录（会明文落到 gopeed.db），
        // 改由 onStart 在下载开始前动态注入，见 onStart 里的 putHeader
        const labels = {
            type: 'quark',
            'gopeed-extension-quark': '1'
        };

        // 2.0：解析结果直接写入 ctx.res
        ctx.res = {
            name: finalTitle,
            files: finalParsedFiles.map(item => {
                const fileLabels = Object.assign({}, labels);
                if (item.fid) fileLabels.fid = item.fid;
                const exp = linkExpiry(item.url);
                if (exp) fileLabels.exp = String(exp);
                return {
                    name: item.name,
                    size: item.size,
                    path: item.path,
                    req: {
                        url: item.url,
                        labels: fileLabels,
                        extra: {
                            header: {
                                'User-Agent': USER_AGENT,
                                'Referer': 'https://pan.quark.cn/'
                            }
                        }
                    }
                };
            })
        };

    } catch (error) {
        const message = errMsg(error);
        gopeed.logger.error('致命错误: ' + message);
        throw new MessageError(message);
    }
});

// ─── onStart ──────────────────────────────────────────────────

gopeed.events.onStart(async (ctx) => {
    const meta = ctx.task && ctx.task.meta;
    const req = meta && meta.req;
    if (!req) {
        gopeed.logger.warn('onStart 缺少 task.meta.req，跳过链接检查');
        return;
    }

    const labels = req.labels || {};
    const downloadUrl = req.url;

    // 任务记录里不再保存 Cookie：下载开始前动态注入，且只发给夸克自家域名
    if (labels.type === 'quark') {
        try {
            const cookie = await getCookie();
            if (cookie && typeof req.putHeader === 'function' && isQuarkHost(downloadUrl)) {
                await req.putHeader('Cookie', cookie);
            } else if (cookie && !isQuarkHost(downloadUrl)) {
                gopeed.logger.warn('直链域名不属于 quark.cn，跳过 Cookie 注入');
            }
        } catch (e) {
            gopeed.logger.warn('注入下载 Cookie 失败: ' + errMsg(e));
        }
    }

    // 解析时把直链自带的 Expires 记进了标签；未过期就不必再发探测请求
    const knownExp = parseInt(labels.exp) || 0;
    const freshByLocal = knownExp > 0 && Date.now() / 1000 < knownExp - 60;

    gopeed.logger.debug('任务开始，检查下载链接是否过期...');

    try {
        const isExpired = freshByLocal ? false : await checkLinkExpire(downloadUrl);
        if (freshByLocal) {
            gopeed.logger.debug('直链未过期（本地判断 exp=' + knownExp + '），跳过探测请求');
        }

        if (!isExpired) {
            gopeed.logger.debug('下载链接仍然有效');
            return;
        }
        if (!labels.fid) {
            gopeed.logger.warn('下载链接已过期，但任务标签里没有 fid，无法刷新');
            return;
        }

        gopeed.logger.debug('下载链接已过期，正在获取新链接...');
        const result = await apiGetDownloadLink([labels.fid]);
        if (!result || !result[0] || !result[0].download_url) throw new Error('获取新链接失败');

        // 2.0：改写任务请求走 ExtensionTaskRequest.setUrl（保留 1.x 形态兜底）
        if (typeof req.setUrl === 'function') await req.setUrl(result[0].download_url);
        else req.url = result[0].download_url;

        const freshCookie = await getCookie();
        if (freshCookie && typeof req.putHeader === 'function' && isQuarkHost(result[0].download_url)) {
            await req.putHeader('Cookie', freshCookie);
        }
        const newExp = linkExpiry(result[0].download_url);
        if (newExp && typeof req.putLabel === 'function') await req.putLabel('exp', String(newExp));
        gopeed.logger.debug('成功获取新的下载链接');
    } catch (error) {
        gopeed.logger.error('下载链接刷新失败: ' + errMsg(error));
    }
});

async function checkLinkExpire(url) {
    try {
        const query = new URL(url).searchParams;
        const expires = query.get('Expires');
        if (expires && Date.now() < new Date(parseInt(expires) * 1000)) {
            // 探测请求同样只对夸克域名带上 Cookie
            const probeHeaders = isQuarkHost(url) ? { 'Cookie': await getCookie(), 'Range': 'bytes=0-0' } : { 'Range': 'bytes=0-0' };
            const response = await fetch(url, {
                method: 'GET',
                headers: baseHeaders(probeHeaders)
            });
            const status = response.status;
            return status < 200 || status >= 400;
        }
    } catch (error) {
        gopeed.logger.warn('检查链接有效期时发生错误: ' + errMsg(error));
    }
    return true;
}
