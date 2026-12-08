/**
 * Standalone single-page UI shell for `/tools-hub` (fork-only).
 * Served directly by Linux T3 Server so no Mac desktop rebuild is required.
 */
import { TOOLS_HUB_SCRIPT } from "./uiScript.ts";

export const TOOLS_HUB_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>T3 Tools Hub: Skills &amp; MCP</title>
<style>
  :root {
    --bg: #0f1115; --card: #171a21; --card2: #1e222b; --border: #2a303d;
    --fg: #e6ebf2; --muted: #8b95a7; --accent: #4c8dff; --accent-dim: rgba(76,141,255,.15);
    --green: #34d399; --red: #f87171; --amber: #fbbf24;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f8fb; --card: #ffffff; --card2: #f0f3f8; --border: #dde3ee;
      --fg: #18202c; --muted: #5b667a; --accent: #2563eb; --accent-dim: rgba(37,99,235,.1);
      --green: #059669; --red: #dc2626; --amber: #d97706;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background: var(--bg); color: var(--fg); }
  .wrap { max-width: 1320px; margin: 0 auto; padding: 20px 24px 64px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 10px; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--accent-dim); color: var(--accent); font-weight: 600; }
  .tabs { display: flex; gap: 6px; background: var(--card); border: 1px solid var(--border); padding: 4px; border-radius: 10px; }
  .tab { border: 0; background: transparent; color: var(--muted); padding: 7px 16px; border-radius: 7px; cursor: pointer; font-weight: 600; }
  .tab.active { background: var(--accent); color: #fff; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .between { justify-content: space-between; }
  input[type=text], input[type=url], select, textarea {
    background: var(--card2); color: var(--fg); border: 1px solid var(--border); border-radius: 8px;
    padding: 7px 10px; font: inherit; outline: none;
  }
  input[type=text]:focus, input[type=url]:focus, select:focus, textarea:focus { border-color: var(--accent); }
  button {
    background: var(--card2); color: var(--fg); border: 1px solid var(--border); border-radius: 8px;
    padding: 7px 12px; font: inherit; cursor: pointer; font-weight: 500;
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { color: var(--red); border-color: rgba(248,113,113,.35); }
  button.sm { padding: 4px 8px; font-size: 12px; }
  .stats { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 14px; }
  .stat { background: var(--card2); border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; min-width: 145px; }
  .stat .k { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .stat .v { font-size: 18px; font-weight: 700; margin-top: 2px; }
  .src-list { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .src-chip { display: inline-flex; align-items: center; gap: 8px; background: var(--card2); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; font-size: 12px; }
  .src-chip code { color: var(--muted); font-size: 11px; }
  .tbl-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: middle; }
  th { background: var(--card2); font-size: 12px; color: var(--muted); position: sticky; top: 0; white-space: nowrap; }
  tr:last-child td { border-bottom: 0; }
  .desc { color: var(--muted); font-size: 12px; max-width: 440px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .center { text-align: center; }
  .pill { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; background: var(--card2); border: 1px solid var(--border); color: var(--muted); }
  .inst-btn { min-width: 44px; padding: 3px 6px; font-size: 11px; border-radius: 6px; }
  .inst-btn.inherit-on { background: rgba(52,211,153,.12); color: var(--green); border-color: rgba(52,211,153,.3); }
  .inst-btn.inherit-off { background: transparent; color: var(--muted); }
  .inst-btn.force-on { background: var(--green); color: #06251c; border-color: var(--green); font-weight: 700; }
  .inst-btn.force-off { background: var(--red); color: #fff; border-color: var(--red); font-weight: 700; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: var(--card2); border: 1px solid var(--accent); padding: 10px 14px; border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,.35); display: none; z-index: 50; }
  .auth-box { max-width: 460px; margin: 60px auto; text-align: center; }
  .hint { color: var(--muted); font-size: 12px; }
  dialog { background: var(--card); color: var(--fg); border: 1px solid var(--border); border-radius: 12px; padding: 18px; width: min(560px, 94vw); }
  dialog::backdrop { background: rgba(0,0,0,.55); }
  .form-grid { display: grid; gap: 10px; margin: 12px 0; }
  .form-grid label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
  .kv-row { display: grid; grid-template-columns: 1fr 1.3fr auto auto; gap: 6px; align-items: center; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>T3 Tools Hub <span class="badge">Zero-Symlink · Instance Level</span></h1>
    <div class="row">
      <div class="tabs">
        <button class="tab active" data-tab="skills">Skills</button>
        <button class="tab" data-tab="mcp">MCP Servers</button>
        <button class="tab" data-tab="memory">Memory / Rules</button>
      </div>
      <button id="btnRescan">重新扫描</button>
      <button id="btnSave" class="primary">保存并同步</button>
    </div>
  </header>

  <div id="authNotice" class="card auth-box hidden">
    <h2>需要 T3 登录态</h2>
    <p class="hint">请先在当前浏览器打开一次 T3 主界面（或使用 <code>t3 pair</code> 链接登录），然后刷新本页面。</p>
    <p><a href="/" style="color:var(--accent)">前往 T3 主界面登录 →</a></p>
  </div>

  <div id="mainApp" class="hidden">
    <section id="tab-skills">
      <div class="card">
        <div class="row between">
          <strong>Skill 源目录（不建软链，T3 按实例白名单注入）</strong>
          <div class="row">
            <input type="text" id="newSrcId" placeholder="标签 (如 my-skills)" style="width:150px" />
            <input type="text" id="newSrcPath" placeholder="目录绝对路径 (如 ~/Documents/git-repo/my-skills/skills)" style="width:360px" />
            <button id="btnAddSrc">+ 添加源</button>
          </div>
        </div>
        <div id="srcList" class="src-list"></div>
      </div>

      <div class="stats" id="skillStats"></div>

      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <div class="row">
            <input type="text" id="skillSearch" placeholder="搜索 skill 名称或描述..." style="width:260px" />
            <select id="skillSrcFilter"><option value="">全部来源</option></select>
            <select id="skillStateFilter">
              <option value="">全部状态</option>
              <option value="on">仅已开启</option>
              <option value="off">仅已关闭</option>
            </select>
            <label class="row hint"><input type="checkbox" id="toggleInstCols" /> 显示按实例微调列</label>
          </div>
          <div class="row">
            <button class="sm" id="btnAllOn">当前筛选全开</button>
            <button class="sm" id="btnAllOff">当前筛选全关</button>
          </div>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead id="skillsHead"></thead>
            <tbody id="skillsBody"></tbody>
          </table>
        </div>
        <p class="hint" style="margin:10px 0 0">
          生效时机：Antigravity 保存后即刻重写实例 <code>config/skills.json</code>；Codex / Claude / Pi 下次新会话自动生效。点击实例列可在 <b>继承 → 强开 → 强关</b> 间切换。
        </p>
      </div>
    </section>

    <section id="tab-mcp" class="hidden">
      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <div>
            <strong>已托管 MCP Servers（与官方 Mac App 共享 <code>settings.json</code> 与 Secret Store）</strong>
            <div class="hint">总开关写回原生 settings；实例列用于按实例屏蔽某 MCP（Pi 自动接入 HTTP 类型 MCP）</div>
          </div>
          <button id="btnNewMcp" class="primary">+ 新增 MCP</button>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead id="mcpHead"></thead>
            <tbody id="mcpBody"></tbody>
          </table>
        </div>
      </div>

      <div class="card" id="discoveredCard">
        <div class="row between" style="margin-bottom:8px">
          <strong>从本机各 Agent 私有配置发现的 MCP（可一键导入）</strong>
        </div>
        <div id="discoveredList" class="row" style="gap:10px"></div>
      </div>
    </section>

    <section id="tab-memory" class="hidden">
      <div class="card">
        <div class="row between" style="margin-bottom:10px">
          <div>
            <strong>统一规则 / Memory 运行时注入（零软链）</strong>
            <div class="hint">自动注入 Claude (systemPrompt.append)、Codex (additionalContext，上限 4000 字符)、Antigravity (ACP systemPrompt.append)、Pi (before_agent_start)</div>
          </div>
          <label class="row"><input type="checkbox" id="memEnabled" /> 启用统一规则注入</label>
        </div>

        <div style="margin-bottom:12px">
          <div class="row between" style="margin-bottom:6px">
            <span class="hint">外部规则文件（可选，启动会话时实时读盘拼接，如 USER.md）</span>
            <div class="row">
              <input type="text" id="newMemFile" placeholder="文件绝对路径 (如 ~/Documents/git-repo/my-skills/user-memory/USER.md)" style="width:420px" />
              <button id="btnAddMemFile">+ 添加文件</button>
            </div>
          </div>
          <div id="memFilesList" class="src-list"></div>
        </div>

        <label style="display:grid;gap:6px">
          <span class="hint">全局统一规则正文（Markdown，拼在外部规则文件之后，对全部实例生效）</span>
          <textarea id="memInlineRule" rows="10" style="width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px" placeholder="可直接在这里编写统一全局规则，例如回复语言、架构原则、交付偏好等..."></textarea>
        </label>
        <div class="row between" style="margin-top:8px">
          <span id="memCharHint" class="hint"></span>
          <span class="hint">生效时机：Codex / Pi 每轮生效；Claude / Antigravity 新会话生效。</span>
        </div>
      </div>

      <div class="card">
        <strong style="display:block;margin-bottom:10px">按实例开关与专属追加规则（可选）</strong>
        <div class="tbl-wrap">
          <table>
            <thead><tr><th style="width:180px">实例</th><th class="center" style="width:80px">启用</th><th>专属追加规则（仅对该实例生效）</th><th class="center" style="width:100px">合并总字数</th></tr></thead>
            <tbody id="memInstBody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </div>
</div>

<dialog id="mcpDialog">
  <h3 id="mcpDialogTitle" style="margin:0 0 8px">新增 MCP Server</h3>
  <form id="mcpForm" class="form-grid">
    <label>名称（小写字母/数字/-/_）<input type="text" id="mcpName" required pattern="[a-z][a-z0-9_-]*" /></label>
    <div class="row">
      <label style="flex:1">传输类型
        <select id="mcpType"><option value="http">HTTP (URL)</option><option value="stdio">stdio (本地命令)</option></select>
      </label>
      <label class="row" style="margin-top:16px"><input type="checkbox" id="mcpEnabled" checked /> 全局启用</label>
    </div>
    <div id="mcpHttpFields" class="form-grid">
      <label>URL<input type="url" id="mcpUrl" placeholder="https://example.com/mcp" /></label>
    </div>
    <div id="mcpStdioFields" class="form-grid hidden">
      <label>Command<input type="text" id="mcpCmd" placeholder="/usr/local/bin/my-mcp" /></label>
      <label>Args（每行一个参数）<textarea id="mcpArgs" rows="3"></textarea></label>
    </div>
    <div>
      <div class="row between" style="margin-bottom:6px">
        <span class="hint" id="mcpVarsLabel">Headers / Env 变量（勾选敏感则托管进 T3 Secret Store）</span>
        <button type="button" class="sm" id="btnAddVar">+ 添加变量</button>
      </div>
      <div id="mcpVarsList" class="form-grid"></div>
    </div>
    <div class="row" style="justify-content:flex-end;margin-top:8px">
      <button type="button" id="btnCancelMcp">取消</button>
      <button type="submit" class="primary">保存 MCP</button>
    </div>
  </form>
</dialog>

<div id="toast" class="toast"></div>
<script>${TOOLS_HUB_SCRIPT}</script>
</body>
</html>
`;
