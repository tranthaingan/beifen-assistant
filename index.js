const KEY = 'backup_assistant';
const CHUNK = 8 * 1024 * 1024;
const TYPES = { termux: '本地 Termux', tauritavern: 'TauriTavern', sillydroid: 'SillyDroid', pc: '电脑版', docker: '云端 / Docker', other: '其他' };
const ctx = () => SillyTavern.getContext();

// 配置只存浏览器本地：Token 不会进 settings.json，也就不会被备份上传
const isTauri = () => !!(window.__TAURITAVERN__ || window.__TAURI__ || window.__TAURI_INTERNALS__);
const cfg = Object.assign(
    { repo: '', token: '', pass: '', type: isTauri() ? 'tauritavern' : '', name: '', days: 0, last: 0, armed: '' },
    JSON.parse(localStorage.getItem(KEY) || '{}'),
);
const save = () => localStorage.setItem(KEY, JSON.stringify(cfg));
const status = (t) => { const el = document.getElementById('ba_status'); if (el) el.textContent = t; };
const folder = () => 'backups/' + cfg.type + (cfg.name ? '-' + cfg.name.replace(/[^\p{L}\p{N}_-]/gu, '_') : '');

/* ---------- 酒馆接口 ---------- */
async function st(url, body, as = 'json') {
    const form = body instanceof FormData;
    const headers = ctx().getRequestHeaders();
    if (form) delete headers['Content-Type'];
    const res = await fetch(url, { method: 'POST', headers, body: form ? body : JSON.stringify(body ?? {}) });
    if (!res.ok) throw new Error(`酒馆接口 ${url} 出错（${res.status}）`);
    if (as === 'none') return;
    return as === 'blob' ? res.blob() : res.json();
}
const toB64 = (blob) => new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result.split(',')[1] || '');
    r.onerror = () => no(r.error);
    r.readAsDataURL(blob);
});
const fromB64 = async (b64, type = 'image/png') => (await fetch(`data:${type};base64,${b64}`)).blob();

const PRESETS = [
    ['openai', 'openai_settings', 'openai_setting_names'],
    ['textgenerationwebui', 'textgenerationwebui_presets', 'textgenerationwebui_preset_names'],
    ['kobold', 'koboldai_settings', 'koboldai_setting_names'],
    ['novel', 'novelai_settings', 'novelai_setting_names'],
    ['instruct', 'instruct'], ['context', 'context'], ['sysprompt', 'sysprompt'], ['reasoning', 'reasoning'],
];

async function collect() {
    const s = await st('/api/settings/get');
    const data = { settings: JSON.parse(s.settings), characters: [], worlds: [], presets: [], themes: s.themes || [], groups: [], avatars: [] };
    for (const [apiId, list, names] of PRESETS) {
        (s[list] || []).forEach((item, i) => {
            const preset = typeof item === 'string' ? JSON.parse(item) : item;
            const name = names ? s[names]?.[i] : preset.name;
            if (name) data.presets.push({ apiId, name, preset });
        });
    }
    for (const name of s.world_names || []) data.worlds.push({ name, data: await st('/api/worldinfo/get', { name }) });

    const chars = await st('/api/characters/all');
    for (const [i, c] of chars.entries()) {
        status(`正在读取角色和聊天 ${i + 1}/${chars.length}`);
        const card = await st('/api/characters/export', { format: 'png', avatar_url: c.avatar }, 'blob');
        const list = await st('/api/characters/chats', { avatar_url: c.avatar, simple: true });
        const chats = [];
        for (const item of Array.isArray(list) ? list : []) {
            const file = item.file_name.replace(/\.jsonl$/, '');
            chats.push({ file, chat: await st('/api/chats/get', { ch_name: c.name, file_name: file, avatar_url: c.avatar }) });
        }
        data.characters.push({ avatar: c.avatar, name: c.name, card: await toB64(card), chats });
    }
    for (const group of await st('/api/groups/all')) {
        const chats = [];
        for (const id of group.chats || []) chats.push({ id, chat: await st('/api/chats/group/get', { id }) });
        data.groups.push({ group, chats });
    }
    for (const file of await st('/api/avatars/get')) {
        const res = await fetch('/User Avatars/' + encodeURIComponent(file));
        if (res.ok) data.avatars.push({ file, image: await toB64(await res.blob()) });
    }
    data.extensions = await listExtensions();
    return data;
}

// 第三方插件清单：只有用链接安装的插件查得到下载地址
async function listExtensions() {
    status('正在记录插件清单…');
    const res = await fetch('/api/extensions/discover', { headers: ctx().getRequestHeaders() });
    if (!res.ok) throw new Error('读取插件清单失败');
    const out = [];
    for (const e of await res.json()) {
        if (!e.name.startsWith('third-party/')) continue;
        const item = { folder: e.name.slice('third-party/'.length), global: e.type === 'global', url: '' };
        try {
            const v = await st('/api/extensions/version', { extensionName: item.folder, global: item.global });
            item.url = v.remoteUrl || '';
        } catch { /* 查不到地址也保留名字 */ }
        out.push(item);
    }
    return out;
}

async function installExtensions(list) {
    const installed = await listExtensions();
    const failed = [];
    for (const [i, e] of list.entries()) {
        if (installed.some(x => x.folder === e.folder)) continue;
        status(`正在安装插件 ${i + 1}/${list.length}：${e.folder}`);
        try {
            if (!e.url) throw new Error('没有下载地址');
            await st('/api/extensions/install', { url: e.url, global: e.global }, 'none');
        } catch { failed.push(e.folder); }
    }
    if (failed.length) alert(`这些插件没装上，需要手动安装：\n${failed.join('\n')}`);
}

async function apply(data) {
    status('正在写入预设、世界书和主题…');
    for (const p of data.presets) await st('/api/presets/save', p, 'none');
    for (const w of data.worlds) await st('/api/worldinfo/edit', w, 'none');
    for (const t of data.themes) await st('/api/themes/save', t, 'none');
    for (const a of data.avatars) {
        const form = new FormData();
        form.append('avatar', await fromB64(a.image), a.file);
        form.append('overwrite_name', a.file);
        await st('/api/avatars/upload', form);
    }
    for (const [i, c] of data.characters.entries()) {
        status(`正在恢复角色和聊天 ${i + 1}/${data.characters.length}`);
        const form = new FormData();
        form.append('avatar', await fromB64(c.card), c.avatar);
        form.append('file_type', 'png');
        form.append('preserved_name', c.avatar);
        await st('/api/characters/import', form);
        for (const { file, chat } of c.chats) await st('/api/chats/save', { avatar_url: c.avatar, ch_name: c.name, file_name: file, chat, force: true }, 'none');
    }
    for (const { group, chats } of data.groups) {
        await st('/api/groups/edit', group, 'none');
        for (const { id, chat } of chats) await st('/api/chats/group/save', { id, chat, force: true }, 'none');
    }
    await installExtensions(data.extensions || []);
    await st('/api/settings/save', data.settings, 'none');
}

/* ---------- 压缩与加密 ---------- */
const pipe = async (blob, stream) => new Response(blob.stream().pipeThrough(stream)).blob();
async function aesKey(salt) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(cfg.pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
function needCrypto() {
    if (!crypto.subtle) throw new Error('当前网页环境不支持加密，请用 127.0.0.1 或 https 打开酒馆');
}
async function pack(data) {
    let blob = await pipe(new Blob([JSON.stringify(data)]), new CompressionStream('gzip'));
    if (!cfg.pass) return blob;
    needCrypto();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(salt), await blob.arrayBuffer());
    return new Blob([salt, iv, enc]);
}
async function unpack(blob, encrypted) {
    if (encrypted) {
        needCrypto();
        if (!cfg.pass) throw new Error('这份备份是加密的，请先填写加密密码');
        const buf = new Uint8Array(await blob.arrayBuffer());
        try {
            blob = new Blob([await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(16, 28) }, await aesKey(buf.slice(0, 16)), buf.slice(28))]);
        } catch { throw new Error('加密密码不对，或备份文件损坏'); }
    }
    return JSON.parse(await (await pipe(blob, new DecompressionStream('gzip'))).text());
}

/* ---------- GitHub ---------- */
function repoPath() {
    const m = cfg.repo.trim().match(/github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/);
    if (!m) throw new Error('仓库链接格式应为 https://github.com/用户名/仓库名');
    return `${m[1]}/${m[2]}`;
}
async function gh(path, { method = 'GET', body, raw } = {}) {
    const res = await fetch(`https://api.github.com/repos/${repoPath()}${path}`, {
        method, cache: 'no-store',
        headers: { Authorization: `Bearer ${cfg.token.trim()}`, Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' },
        body: body && JSON.stringify(body),
    });
    if (!res.ok) {
        const hint = { 401: 'Token 无效或过期', 403: '权限不足或请求太频繁', 404: '找不到仓库，检查链接和 Token 权限', 409: '仓库是空的，请先在 GitHub 添加一个 README' }[res.status];
        throw new Error(`GitHub：${hint || res.status}`);
    }
    return raw ? res.blob() : res.json();
}
async function head() {
    const info = await gh('');
    const ref = await gh(`/git/ref/heads/${info.default_branch}`);
    const commit = await gh(`/git/commits/${ref.object.sha}`);
    return { info, branch: info.default_branch, sha: ref.object.sha, tree: commit.tree.sha };
}
async function remoteFiles() {
    const h = await head();
    const tree = await gh(`/git/trees/${h.tree}?recursive=1`);
    return new Map(tree.tree.filter(f => f.path.startsWith(folder() + '/')).map(f => [f.path.slice(folder().length + 1), f.sha]));
}

function check() {
    if (!cfg.type) throw new Error('请先选择酒馆类型');
    if (!cfg.token) throw new Error('请先填写 GitHub Token');
    repoPath();
}

async function backup() {
    check();
    status('正在连接 GitHub…');
    const { info } = await head();
    if (!info.private && !cfg.pass) throw new Error('这是公开仓库且没有设加密密码，已停止上传。请把仓库改成私有');
    const data = await collect();
    const blob = await pack(data);
    const entries = [];
    const addBlob = async (path, part) => {
        const { sha } = await gh('/git/blobs', { method: 'POST', body: { content: await toB64(part), encoding: 'base64' } });
        entries.push({ path, mode: '100644', type: 'blob', sha });
    };
    const parts = Math.ceil(blob.size / CHUNK);
    for (let i = 0; i < parts; i++) {
        status(`正在上传 ${i + 1}/${parts}`);
        await addBlob(`part-${String(i).padStart(3, '0')}.bin`, blob.slice(i * CHUNK, (i + 1) * CHUNK));
    }
    await addBlob('manifest.json', new Blob([JSON.stringify({ type: cfg.type, time: Date.now(), parts, encrypted: !!cfg.pass })]));

    // 明文清单，方便直接在 GitHub 上查插件链接（设了密码则不生成）
    if (!cfg.pass) {
        const lines = data.extensions.map(e => `- ${e.folder}：${e.url || '（没有下载地址）'}`);
        await addBlob('plugins.md', new Blob(['# 插件清单\n\n' + lines.join('\n') + '\n']));
    }

    // 整个替换本类型的文件夹，其他类型原样保留；无父提交，旧版本不留在历史里
    const h = await head();
    const sub = await gh('/git/trees', { method: 'POST', body: { tree: entries } });
    const root = await gh('/git/trees', { method: 'POST', body: { base_tree: h.tree, tree: [{ path: folder(), mode: '040000', type: 'tree', sha: sub.sha }] } });
    const commit = await gh('/git/commits', { method: 'POST', body: { message: `备份 ${folder()}`, tree: root.sha, parents: [] } });
    if ((await head()).sha !== h.sha) throw new Error('另一台设备正在上传，请稍后再试');
    await gh(`/git/refs/heads/${h.branch}`, { method: 'PATCH', body: { sha: commit.sha, force: true } });
    Object.assign(cfg, { last: Date.now(), armed: repoPath() + folder() });
    save();
    status(`备份完成：${new Date().toLocaleString()}\n记录了 ${data.extensions.length} 个插件，其中 ${data.extensions.filter(e => e.url).length} 个有下载地址`);
}

async function restore() {
    check();
    const files = await remoteFiles();
    if (!files.has('manifest.json')) return status(`仓库里还没有 ${folder()} 的备份`);
    const meta = JSON.parse(await (await gh(`/git/blobs/${files.get('manifest.json')}`, { raw: true })).text());
    if (meta.type !== cfg.type) throw new Error('备份类型和当前酒馆类型不一致，已停止');
    const ok = await ctx().callGenericPopup(
        `找到 ${new Date(meta.time).toLocaleString()} 的「${TYPES[meta.type]}」备份。恢复会覆盖当前的设置和同名数据，确定吗？`,
        ctx().POPUP_TYPE.CONFIRM,
    );
    if (!ok) return status('已取消恢复');
    const parts = [];
    for (let i = 0; i < meta.parts; i++) {
        status(`正在下载 ${i + 1}/${meta.parts}`);
        parts.push(await gh(`/git/blobs/${files.get(`part-${String(i).padStart(3, '0')}.bin`)}`, { raw: true }));
    }
    await apply(await unpack(new Blob(parts), meta.encrypted));
    Object.assign(cfg, { last: Date.now(), armed: repoPath() + folder() });
    save();
    location.reload();
}

let busy = false;
async function run(task) {
    if (busy) return;
    busy = true;
    try { await task(); }
    catch (e) { console.error('[备份助手]', e); status('失败：' + e.message); toastr.error(e.message, '备份助手'); }
    finally { busy = false; }
}
// 只有本机成功备份或恢复过，才会自动备份，避免新装的空酒馆盖掉云端
function auto() {
    try {
        if (cfg.days > 0 && cfg.armed === repoPath() + folder() && Date.now() - cfg.last >= cfg.days * 86400000) run(backup);
    } catch { /* 还没配置好 */ }
}

jQuery(() => {
    const options = Object.entries(TYPES).map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
    $('#extensions_settings2').append(`
<div id="ba_panel" class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>备份助手</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content ba_body">
    <label>GitHub 仓库链接<input data-k="repo" class="text_pole" placeholder="https://github.com/用户名/仓库名"></label>
    <label>GitHub Token<input data-k="token" type="password" class="text_pole"></label>
    <label>加密密码（选填，忘了就无法恢复）<input data-k="pass" type="password" class="text_pole"></label>
    <label>当前酒馆类型<select data-k="type" class="text_pole"><option value="">请选择</option>${options}</select></label>
    <label>设备名（同类型有多台时填写）<input data-k="name" class="text_pole"></label>
    <label>每隔几天自动备份（0 为关闭）<input data-k="days" type="number" min="0" class="text_pole"></label>
    <div class="ba_row"><div id="ba_backup" class="menu_button">立即备份</div><div id="ba_restore" class="menu_button">从 GitHub 恢复</div></div>
    <div id="ba_status"></div>
  </div>
</div>`);
    $('#ba_panel [data-k]').each(function () {
        const k = this.dataset.k;
        this.value = cfg[k];
        $(this).on('change', () => { cfg[k] = k === 'days' ? Number(this.value) || 0 : this.value.trim(); save(); });
    });
    // 新装的酒馆填好链接后，自动询问是否恢复
    $('#ba_panel').find('[data-k=repo],[data-k=token],[data-k=type]').on('change', () => {
        if (cfg.repo && cfg.token && cfg.type && !cfg.armed) run(restore);
    });
    $('#ba_backup').on('click', () => run(backup));
    $('#ba_restore').on('click', () => run(restore));
    if (cfg.last) status(`上次同步：${new Date(cfg.last).toLocaleString()}`);
    setTimeout(auto, 15000);
    setInterval(auto, 3600000);
});
