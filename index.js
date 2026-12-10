/* ============================================================
 * 记忆重建 Memory Rebuild v2
 * - 增量压缩：只处理新增消息，几乎不耗额度
 * - 二次压缩：档案过长时自动合并早期段落
 * - 中性化摘要：避免触发云端模型的内容审查
 * ============================================================ */

const MODULE_NAME = 'memory-rebuild';
const SETTINGS_KEY = 'memoryRebuild';
const META_KEY = 'memoryRebuild';
const PROMPT_KEY = 'memoryRebuildArchive';

const DEFAULT_SETTINGS = {
    enabled: true,
    chunkSize: 12,
    depth: 4,
    mergeThreshold: 20,
    mergeCount: 10,
    autoUpdate: false,
    autoInterval: 20,
    // 副 API：专门跑记忆压缩，不占用聊天模型
    subEnabled: false,
    subBaseUrl: '',
    subApiKey: '',
    subModel: '',
};

/* 清洗密钥与地址：剔除中文、全角符号、换行等非 ASCII 字符 */
function sanitizeAscii(raw) {
    return String(raw || '').replace(/[^\x21-\x7E]/g, '');
}

function sanitizeUrl(raw) {
    return String(raw || '').replace(/[^\x21-\x7E]/g, '').replace(/\/+$/, '');
}

let isRunning = false;
let abortRequested = false;

/* ---------------- 设置 ---------------- */

function getSettings() {
    const ctx = SillyTavern.getContext();
    if (!ctx.extensionSettings[SETTINGS_KEY]) {
        ctx.extensionSettings[SETTINGS_KEY] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = ctx.extensionSettings[SETTINGS_KEY];
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = DEFAULT_SETTINGS[k];
    }
    return s;
}

function saveSettings() {
    const ctx = SillyTavern.getContext();
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    else if (typeof window.saveSettingsDebounced === 'function') window.saveSettingsDebounced();
}

/* ---------------- 正文提取 ---------------- */

const STRIP_PATTERNS = [
    /<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi,
    /<StatusPlaceHolderImpl\s*\/?>/gi,
    /<img[^>]*data-ld-[^>]*>/gi,
    /<dream_parallel_event>[\s\S]*?<\/dream_parallel_event>/gi,
    /<simple_thinking>[\s\S]*?<\/simple_thinking>/gi,
    /<Analysis>[\s\S]*?<\/Analysis>/gi,
];

function extractBody(mes) {
    let text = String(mes || '');

    const bodyMatch = text.match(/<正文>([\s\S]*?)<\/正文>/i);
    if (bodyMatch) {
        text = bodyMatch[1];
    } else {
        text = text.replace(/<\/?dream_plot>/gi, '');
    }

    for (const re of STRIP_PATTERNS) text = text.replace(re, '');
    text = text.replace(/```[\s\S]*?```/g, ' ');
    text = text.replace(/<[^>]+>/g, ' ');
    text = text.replace(/[ \t]{2,}/g, ' ');
    text = text.replace(/\n{3,}/g, '\n\n');
    if (!text) {
        const reasoning = msg?.reasoning_content;
        if (typeof reasoning === 'string' && reasoning.trim()) {
            return reasoning.trim();
        }
    }

    return text.trim();
}

function collectMessages(chat) {
    const out = [];
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const body = extractBody(m.mes);
        if (!body || body.length < 2) continue;
        out.push({
            index: i,
            name: m.name || (m.is_user ? 'User' : 'AI'),
            isUser: !!m.is_user,
            body,
        });
    }
    return out;
}

function chunkMessages(msgs, size) {
    const chunks = [];
    for (let i = 0; i < msgs.length; i += size) {
        chunks.push(msgs.slice(i, i + size));
    }
    return chunks;
}

function renderChunk(chunk) {
    return chunk.map(m => `${m.name}：${m.body}`).join('\n\n');
}

/* ---------------- LLM ---------------- */

async function callLLM(prompt, maxLen) {
    const settings = getSettings();

    // 优先走副 API
    if (settings.subEnabled && settings.subBaseUrl && settings.subApiKey && settings.subModel) {
        return await callSubAPI(prompt, maxLen, settings);
    }

    const ctx = SillyTavern.getContext();
    const quiet = ctx.generateQuietPrompt || window.generateQuietPrompt;
    if (typeof quiet === 'function') {
        const res = await quiet({
            quietPrompt: prompt,
            quietName: '记忆压缩',
            responseLength: maxLen || 600,
            skipWIAN: true,
        });
        return String(res || '').trim();
    }

    const gen = ctx.generate || window.generate;
    if (typeof gen === 'function') {
        const res = await gen('quiet', {
            quiet_prompt: prompt,
            quietPrompt: prompt,
            responseLength: maxLen || 600,
        });
        return String(res || '').trim();
    }

    throw new Error('找不到可用的生成接口，请确认酒馆版本支持 generateQuietPrompt');
}

/* 直接请求副 API（OpenAI 兼容格式） */
async function callSubAPI(prompt, maxLen, settings) {
    const base = sanitizeUrl(settings.subBaseUrl);
    const apiKey = sanitizeAscii(settings.subApiKey);
    const url = `${base}/chat/completions`;

    const payload = {
        model: settings.subModel,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: Math.max(1500, (maxLen || 600) * 2),
        temperature: 0.3,
        stream: false,
    };

    // 智谱：压低思考强度，省时间也省 token（thinking 字段会被拒，必须用 reasoning_effort）
    if (/bigmodel\.cn/i.test(base)) {
        payload.reasoning_effort = 'low';
    }

    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(payload),
        });
    } catch (e) {
        throw new Error(`副 API 连不上（可能是跨域被拦）：${e.message}。建议填本地代理地址 http://127.0.0.1:8790/v1`);
    }

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`副 API 返回 ${res.status}：${errText.slice(0, 200)}`);
    }

    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    const text = typeof msg?.content === 'string'
        ? msg.content
        : Array.isArray(msg?.content)
            ? msg.content.map(p => (typeof p === 'string' ? p : p.text || '')).join('')
            : '';

    return text.trim();
}

/* 中性化提示词：保留情节，去掉露骨描写，避免云端审查拦截 */
const NEUTRAL_RULE = `用中性、客观的叙述词汇记录事件，不描写身体细节和露骨内容，只保留人物状态、关系变化和情节走向。`;

function buildChunkPrompt(text, i, total, charName) {
    return `你是剧情记忆压缩器。下面是一段角色扮演对话的第 ${i}/${total} 段，角色是「${charName}」。
请把它压缩成结构化记忆，必须保留：
1. 时间与地点
2. 人物关系与状态变化
3. 关键事件、对话与承诺
4. 未解决的悬念或伏笔

${NEUTRAL_RULE}
只做客观记录，不要评价，不要续写，不要用第一人称。控制在 400 字以内。

【对话】
${text}`;
}

function buildMergePrompt(text, count) {
    return `你是剧情记忆压缩器。下面是同一段剧情的 ${count} 段连续摘要，请把它们合并压缩成一段更精简的「前期梗概」。
必须保留：主线走向、人物关系现状、尚未兑现的承诺与伏笔。
${NEUTRAL_RULE}
控制在 500 字以内。

【摘要】
${text}`;
}

/* ---------------- 存储 ---------------- */

function getMeta() {
    const ctx = SillyTavern.getContext();
    if (!ctx.chatMetadata) ctx.chatMetadata = {};
    if (!ctx.chatMetadata[META_KEY]) {
        ctx.chatMetadata[META_KEY] = {
            builtAt: 0,
            lastIndex: -1,
            messageCount: 0,
            chunks: [],
        };
    }
    const meta = ctx.chatMetadata[META_KEY];
    if (!Array.isArray(meta.chunks)) meta.chunks = [];
    if (typeof meta.lastIndex !== 'number') meta.lastIndex = -1;
    return meta;
}

async function saveMeta() {
    const ctx = SillyTavern.getContext();
    if (typeof ctx.saveMetadata === 'function') await ctx.saveMetadata();
    else if (typeof window.saveMetadata === 'function') await window.saveMetadata();
}

function buildSummary(meta) {
    return meta.chunks.map(c => c.text).filter(Boolean).join('\n\n');
}

/* ---------------- 注入 ---------------- */

function applyPrompt() {
    const ctx = SillyTavern.getContext();
    const settings = getSettings();
    const meta = getMeta();
    const summary = buildSummary(meta);

    if (!settings.enabled || !summary) {
        ctx.setExtensionPrompt(PROMPT_KEY, '', 1, 0);
        return;
    }

    const archive = `【长期记忆档案】以下是本剧情从开头到现在的完整记录摘要，请始终以此为准，不要遗忘。\n\n${summary}`;
    const types = ctx.extension_prompt_types || { IN_CHAT: 1 };
    const roles = ctx.extension_prompt_roles || { SYSTEM: 0 };

    ctx.setExtensionPrompt(
        PROMPT_KEY,
        archive,
        types.IN_CHAT,
        Number(settings.depth) || 4,
        false,
        roles.SYSTEM,
    );
}

/* ---------------- UI 辅助 ---------------- */

function setStatus(text, tone) {
    const el = document.getElementById('mr_status');
    if (!el) return;
    el.textContent = text;
    el.style.color = tone === 'err' ? '#e06c75' : tone === 'ok' ? '#98c379' : '';
}

function setProgress(cur, total) {
    const bar = document.getElementById('mr_bar');
    const wrap = document.getElementById('mr_progress');
    if (!bar || !wrap) return;
    if (!total) { wrap.style.display = 'none'; return; }
    wrap.style.display = 'block';
    bar.style.width = `${Math.round((cur / total) * 100)}%`;
}

function setBusy(busy) {
    const inc = document.getElementById('mr_inc');
    const full = document.getElementById('mr_full');
    const abort = document.getElementById('mr_abort');
    if (inc) inc.disabled = busy;
    if (full) full.disabled = busy;
    if (abort) abort.style.display = busy ? 'inline-block' : 'none';
}

/* ---------------- 核心：增量压缩 ---------------- */

async function compressList(list, charName, label) {
    const settings = getSettings();
    const chunks = chunkMessages(list, Math.max(4, Number(settings.chunkSize) || 12));
    const results = [];
    let failed = 0;

    for (let i = 0; i < chunks.length; i++) {
        if (abortRequested) break;
        setStatus(`${label}：第 ${i + 1} / ${chunks.length} 段…`);
        setProgress(i, chunks.length);

        try {
            const text = renderChunk(chunks[i]);
            const summary = await callLLM(buildChunkPrompt(text, i + 1, chunks.length, charName), 700);
            if (summary) {
                results.push({
                    from: chunks[i][0].index,
                    to: chunks[i][chunks[i].length - 1].index,
                    text: `【消息 ${chunks[i][0].index + 1}-${chunks[i][chunks[i].length - 1].index + 1}】\n${summary}`,
                });
            } else {
                failed++;
            }
        } catch (e) {
            console.error('[MemoryRebuild] chunk failed', e);
            failed++;
        }

        setProgress(i + 1, chunks.length);
    }

    return { results, failed };
}

async function mergeOldChunks() {
    const settings = getSettings();
    const meta = getMeta();
    const threshold = Math.max(6, Number(settings.mergeThreshold) || 20);
    const takeCount = Math.max(3, Number(settings.mergeCount) || 10);

    if (meta.chunks.length <= threshold) return false;

    const head = meta.chunks.slice(0, takeCount);
    const rest = meta.chunks.slice(takeCount);
    const text = head.map(c => c.text).join('\n\n');

    setStatus('档案过长，正在合并早期段落…');
    try {
        const merged = await callLLM(buildMergePrompt(text, head.length), 800);
        if (!merged) return false;
        meta.chunks = [
            {
                from: head[0].from,
                to: head[head.length - 1].to,
                text: `【前期梗概 · 消息 ${head[0].from + 1}-${head[head.length - 1].to + 1}】\n${merged}`,
            },
            ...rest,
        ];
        return true;
    } catch (e) {
        console.error('[MemoryRebuild] merge failed', e);
        return false;
    }
}

async function incrementalUpdate() {
    if (isRunning) { toastr.info('正在处理中'); return; }

    const ctx = SillyTavern.getContext();
    const chat = ctx.chat;
    if (!chat || !chat.length) { toastr.warning('当前聊天是空的'); return; }

    const settings = getSettings();
    const meta = getMeta();
    const all = collectMessages(chat);
    const fresh = all.filter(m => m.index > meta.lastIndex);

    if (fresh.length < Math.max(4, Number(settings.chunkSize) || 12)) {
        setStatus(`新增消息不足 ${settings.chunkSize} 条，暂不压缩`, 'ok');
        toastr.info('新增消息还不够一段，先聊几句');
        return;
    }

    isRunning = true;
    abortRequested = false;
    setBusy(true);

    try {
        const { results, failed } = await compressList(fresh, ctx.name2 || '角色', '增量压缩');
        if (results.length) {
            meta.chunks.push(...results);
            meta.lastIndex = fresh[fresh.length - 1].index;
            meta.messageCount = all.length;
            meta.builtAt = Date.now();

            const merged = await mergeOldChunks();
            await saveMeta();
            applyPrompt();
            renderArchive();

            const note = failed ? `，${failed} 段失败` : '';
            const m = merged ? '，已合并早期段落' : '';
            setStatus(`增量完成：新增 ${results.length} 段${note}${m}`, 'ok');
            toastr.success('记忆已更新');
        } else {
            setStatus('全部失败，检查模型连接', 'err');
        }
    } finally {
        isRunning = false;
        setBusy(false);
        setProgress(0, 0);
    }
}

async function fullRebuild() {
    if (isRunning) { toastr.info('正在处理中'); return; }

    const ctx = SillyTavern.getContext();
    const chat = ctx.chat;
    if (!chat || !chat.length) { toastr.warning('当前聊天是空的'); return; }

    const settings = getSettings();
    const all = collectMessages(chat);
    if (!all.length) { toastr.warning('没有提取到有效正文'); return; }

    const meta = getMeta();
    meta.chunks = [];
    meta.lastIndex = -1;

    isRunning = true;
    abortRequested = false;
    setBusy(true);

    try {
        const { results, failed } = await compressList(all, ctx.name2 || '角色', '全量重建');
        if (!results.length) {
            setStatus('全部失败，检查模型连接', 'err');
            return;
        }

        meta.chunks = results;
        meta.lastIndex = all[all.length - 1].index;
        meta.messageCount = all.length;
        meta.builtAt = Date.now();

        await mergeOldChunks();
        await saveMeta();
        applyPrompt();
        renderArchive();

        const note = failed ? `（${failed} 段失败）` : '';
        setStatus(`全量重建完成：${meta.chunks.length} 段，覆盖 ${all.length} 条${note}`, 'ok');
        toastr.success('记忆档案已重建');
    } finally {
        isRunning = false;
        setBusy(false);
        setProgress(0, 0);
    }
}

async function clearMemory() {
    const meta = getMeta();
    meta.chunks = [];
    meta.lastIndex = -1;
    meta.messageCount = 0;
    meta.builtAt = 0;
    await saveMeta();
    applyPrompt();
    renderArchive();
    setStatus('已清空记忆档案', 'ok');
}

function renderArchive() {
    const meta = getMeta();
    const box = document.getElementById('mr_archive');
    if (!box) return;

    if (!meta.chunks.length) {
        box.textContent = '还没有记忆档案。点「增量更新」或「全量重建」生成。';
        return;
    }

    const when = meta.builtAt ? new Date(meta.builtAt).toLocaleString() : '未知';
    const summary = buildSummary(meta);
    box.textContent = `生成时间：${when}\n已处理消息：${meta.messageCount} 条\n档案段数：${meta.chunks.length}\n档案长度：约 ${summary.length} 字\n\n${summary}`;
}

/* ---------------- 自动增量 ---------------- */

let autoCounter = 0;

function onMessageReceived() {
    const settings = getSettings();
    if (!settings.enabled || !settings.autoUpdate || isRunning) return;

    autoCounter++;
    if (autoCounter < (Number(settings.autoInterval) || 20)) return;
    autoCounter = 0;

    incrementalUpdate();
}

/* ---------------- UI ---------------- */

function buildUI() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;

    const html = `
<div class="mr-settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>记忆重建 Memory Rebuild</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label">
                <input type="checkbox" id="mr_enabled">
                <span>启用记忆注入</span>
            </label>

            <label class="mr-row">每段消息数
                <input type="number" id="mr_chunk" min="4" max="40" step="1">
            </label>
            <label class="mr-row">注入深度
                <input type="number" id="mr_depth" min="0" max="30" step="1">
            </label>
            <label class="mr-row">合并阈值（段）
                <input type="number" id="mr_threshold" min="6" max="100" step="1">
            </label>
            <label class="checkbox_label">
                <input type="checkbox" id="mr_auto">
                <span>自动增量更新</span>
            </label>
            <label class="mr-row">自动间隔（条）
                <input type="number" id="mr_interval" min="5" max="200" step="1">
            </label>

            <hr class="mr-sep">
            <label class="checkbox_label">
                <input type="checkbox" id="mr_sub_enabled">
                <span><b>使用副 API 跑压缩</b></span>
            </label>
            <div id="mr_sub_box">
                <label class="mr-row">Base URL
                    <input type="text" id="mr_sub_url" placeholder="http://127.0.0.1:8790/v1">
                </label>
                <label class="mr-row">API Key
                    <input type="password" id="mr_sub_key" placeholder="副 API 的 key">
                </label>
                <label class="mr-row">Model
                    <input type="text" id="mr_sub_model" list="mr_model_list" placeholder="glm-5.3-flash">
                </label>
                <datalist id="mr_model_list"></datalist>
                <div class="mr-actions">
                    <button id="mr_sub_models" class="menu_button">拉取模型列表</button>
                    <button id="mr_sub_test" class="menu_button">测试副 API</button>
                </div>
            </div>

            <hr class="mr-sep">
            <div class="mr-actions">
                <button id="mr_inc" class="menu_button">增量更新</button>
                <button id="mr_full" class="menu_button">全量重建</button>
                <button id="mr_abort" class="menu_button" style="display:none;">中止</button>
            </div>
            <div class="mr-actions">
                <button id="mr_copy" class="menu_button">复制档案</button>
                <button id="mr_clear" class="menu_button">清空</button>
            </div>

            <div id="mr_progress" style="display:none;"><div id="mr_bar"></div></div>
            <div id="mr_status" class="mr-status"></div>

            <div class="mr-row" style="align-items:flex-start;margin-top:8px;">
                <textarea id="mr_archive" readonly></textarea>
            </div>
        </div>
    </div>
</div>`;

    container.insertAdjacentHTML('beforeend', html);

    const settings = getSettings();
    const $enabled = document.getElementById('mr_enabled');
    const $chunk = document.getElementById('mr_chunk');
    const $depth = document.getElementById('mr_depth');
    const $threshold = document.getElementById('mr_threshold');
    const $auto = document.getElementById('mr_auto');
    const $interval = document.getElementById('mr_interval');

    $enabled.checked = !!settings.enabled;
    $chunk.value = settings.chunkSize;
    $depth.value = settings.depth;
    $threshold.value = settings.mergeThreshold;
    $auto.checked = !!settings.autoUpdate;
    $interval.value = settings.autoInterval;

    const $subEnabled = document.getElementById('mr_sub_enabled');
    const $subUrl = document.getElementById('mr_sub_url');
    const $subKey = document.getElementById('mr_sub_key');
    const $subModel = document.getElementById('mr_sub_model');
    const $subBox = document.getElementById('mr_sub_box');

    $subEnabled.checked = !!settings.subEnabled;
    $subUrl.value = settings.subBaseUrl || '';
    $subKey.value = settings.subApiKey || '';
    $subModel.value = settings.subModel || '';
    $subBox.style.opacity = settings.subEnabled ? '1' : '0.45';

    $subEnabled.addEventListener('change', () => {
        settings.subEnabled = $subEnabled.checked;
        $subBox.style.opacity = $subEnabled.checked ? '1' : '0.45';
        saveSettings();
    });
    $subUrl.addEventListener('input', () => {
        settings.subBaseUrl = sanitizeUrl($subUrl.value);
        saveSettings();
    });
    $subKey.addEventListener('input', () => {
        settings.subApiKey = sanitizeAscii($subKey.value);
        if ($subKey.value !== settings.subApiKey) $subKey.value = settings.subApiKey;
        saveSettings();
    });
    $subModel.addEventListener('input', () => {
        settings.subModel = sanitizeAscii($subModel.value);
        saveSettings();
    });
    document.getElementById('mr_sub_models').addEventListener('click', async () => {
        const base = sanitizeUrl(document.getElementById('mr_sub_url').value);
        const key = sanitizeAscii(document.getElementById('mr_sub_key').value);

        if (!base || !key) {
            setStatus('先填 Base URL 和 API Key', 'err');
            return;
        }

        setStatus('正在拉取模型列表…');
        try {
            const res = await fetch(`${base}/models`, {
                headers: { Authorization: `Bearer ${key}` },
            });
            if (!res.ok) {
                const t = await res.text().catch(() => '');
                throw new Error(`${res.status} ${t.slice(0, 120)}`);
            }
            const data = await res.json();
            const raw = data?.data ?? data?.models ?? [];
            const ids = raw
                .map(m => (typeof m === 'string' ? m : (m.id || m.model || m.name)))
                .filter(Boolean);

            if (!ids.length) throw new Error('返回里没有模型字段');

            const dl = document.getElementById('mr_model_list');
            dl.innerHTML = ids.map(id => `<option value="${id}"></option>`).join('');

            const current = (document.getElementById('mr_sub_model').value || '').trim();
            if (!current) {
                const prefer = ids.find(i => /flash/i.test(i)) || ids[0];
                document.getElementById('mr_sub_model').value = prefer;
                getSettings().subModel = prefer;
                saveSettings();
            }

            setStatus(`拉到 ${ids.length} 个模型，点 Model 输入框可下拉选`, 'ok');
        } catch (e) {
            setStatus(`拉取失败：${e.message}。可手动填模型名`, 'err');
        }
    });

    document.getElementById('mr_sub_test').addEventListener('click', async () => {
        const s = getSettings();
        // 直接从输入框读，防止事件未触发导致读到空值
        s.subBaseUrl = sanitizeUrl(document.getElementById('mr_sub_url').value);
        s.subApiKey = sanitizeAscii(document.getElementById('mr_sub_key').value);
        s.subModel = sanitizeAscii(document.getElementById('mr_sub_model').value);
        s.subEnabled = !!document.getElementById('mr_sub_enabled').checked;
        saveSettings();

        if (!s.subBaseUrl || !s.subApiKey || !s.subModel) {
            setStatus('先把 Base URL、Key、Model 填全', 'err');
            return;
        }
        setStatus('正在测试副 API…');
        try {
            const out = await callSubAPI('用一句话确认你在线。', 60, s);
            setStatus(`副 API 正常，返回：${out.slice(0, 40)}`, 'ok');
        } catch (e) {
            setStatus(String(e.message || e), 'err');
        }
    });

    $enabled.addEventListener('change', () => {
        settings.enabled = $enabled.checked;
        saveSettings();
        applyPrompt();
    });
    $chunk.addEventListener('input', () => {
        settings.chunkSize = Math.max(4, Number($chunk.value) || 12);
        saveSettings();
    });
    $depth.addEventListener('input', () => {
        settings.depth = Math.max(0, Number($depth.value) || 0);
        saveSettings();
        applyPrompt();
    });
    $threshold.addEventListener('input', () => {
        settings.mergeThreshold = Math.max(6, Number($threshold.value) || 20);
        saveSettings();
    });
    $auto.addEventListener('change', () => {
        settings.autoUpdate = $auto.checked;
        saveSettings();
    });
    $interval.addEventListener('input', () => {
        settings.autoInterval = Math.max(5, Number($interval.value) || 20);
        saveSettings();
    });

    document.getElementById('mr_inc').addEventListener('click', incrementalUpdate);
    document.getElementById('mr_full').addEventListener('click', fullRebuild);
    document.getElementById('mr_abort').addEventListener('click', () => {
        abortRequested = true;
        setStatus('正在中止…');
    });
    document.getElementById('mr_clear').addEventListener('click', clearMemory);
    document.getElementById('mr_copy').addEventListener('click', async () => {
        const meta = getMeta();
        const summary = buildSummary(meta);
        if (!summary) return;
        try {
            await navigator.clipboard.writeText(summary);
            toastr.success('已复制到剪贴板');
        } catch {
            toastr.warning('复制失败，请手动选中文本');
        }
    });

    renderArchive();
}

/* ---------------- 初始化 ---------------- */

jQuery(async () => {
    try {
        getSettings();
        buildUI();
        applyPrompt();
    } catch (e) {
        console.error('[MemoryRebuild] init failed', e);
    }

    const ctx = SillyTavern.getContext();
    const bus = ctx.eventSource || window.eventSource;
    const types = ctx.eventTypes || window.eventTypes || {};

    if (bus && typeof bus.on === 'function') {
        bus.on(types.MESSAGE_RECEIVED || 'message_received', onMessageReceived);
        bus.on(types.CHAT_CHANGED || 'chat_changed', () => {
            renderArchive();
            applyPrompt();
        });
    }

    console.log('[MemoryRebuild] v2 loaded');
});
