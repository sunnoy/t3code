/**
 * Client-side interaction script for `/tools-hub` (fork-only).
 */
export const TOOLS_HUB_SCRIPT = `
const $ = (s) => document.querySelector(s);
let state = null;
let dirty = false;

function toast(msg, isErr) {
  const el = $("#toast");
  el.textContent = msg;
  el.style.borderColor = isErr ? "var(--red)" : "var(--accent)";
  el.style.display = "block";
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = "none"; }, 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  if (res.status === 401 || res.status === 403) {
    $("#authNotice").classList.remove("hidden");
    $("#mainApp").classList.add("hidden");
    throw new Error("未登录或无权限 (" + res.status + ")");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || ("HTTP " + res.status));
  return data;
}

function markDirty(flag = true) {
  dirty = flag;
  $("#btnSave").textContent = dirty ? "保存并同步 *" : "保存并同步";
}

function getOverride(instId) {
  const map = state.config.instanceOverrides || (state.config.instanceOverrides = {});
  return map[instId] || (map[instId] = {});
}

function skillInstState(skillName, instId) {
  const baseOn = state.config.enabledSkills.includes(skillName);
  const ov = (state.config.instanceOverrides || {})[instId] || {};
  if ((ov.disableSkills || []).includes(skillName)) return { mode: "force-off", eff: false };
  if ((ov.enableSkills || []).includes(skillName)) return { mode: "force-on", eff: true };
  return { mode: baseOn ? "inherit-on" : "inherit-off", eff: baseOn };
}

function cycleSkillInst(skillName, instId) {
  const ov = getOverride(instId);
  const en = new Set(ov.enableSkills || []);
  const dis = new Set(ov.disableSkills || []);
  const cur = skillInstState(skillName, instId).mode;
  en.delete(skillName); dis.delete(skillName);
  if (cur.startsWith("inherit")) en.add(skillName);
  else if (cur === "force-on") dis.add(skillName);
  ov.enableSkills = [...en]; ov.disableSkills = [...dis];
  markDirty(true); renderSkills();
}

function toggleSkillBase(skillName, on) {
  const set = new Set(state.config.enabledSkills);
  if (on) set.add(skillName); else set.delete(skillName);
  state.config.enabledSkills = [...set].sort();
  markDirty(true); renderSkills();
}

function toggleMcpInst(mcpName, instId) {
  const ov = getOverride(instId);
  const dis = new Set(ov.disableMcpServers || []);
  if (dis.has(mcpName)) dis.delete(mcpName); else dis.add(mcpName);
  ov.disableMcpServers = [...dis].sort();
  markDirty(true); renderMcp();
}

function activeProviders() {
  return (state.providers || []).filter((p) => p.enabled);
}

function filteredSkills() {
  const q = ($("#skillSearch").value || "").trim().toLowerCase();
  const src = $("#skillSrcFilter").value;
  const st = $("#skillStateFilter").value;
  const enabledSet = new Set(state.config.enabledSkills);
  return (state.skills || []).filter((s) => {
    if (src && s.sourceId !== src) return false;
    const isOn = enabledSet.has(s.name);
    if (st === "on" && !isOn) return false;
    if (st === "off" && isOn) return false;
    if (q && !s.name.toLowerCase().includes(q) && !(s.description || "").toLowerCase().includes(q)) return false;
    return true;
  });
}

function statCard(k, v) {
  return '<div class="stat"><div class="k">' + esc(k) + '</div><div class="v">' + esc(String(v)) + '</div></div>';
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}

function renderSources() {
  const box = $("#srcList");
  box.innerHTML = "";
  const sel = $("#skillSrcFilter");
  const prev = sel.value;
  sel.innerHTML = '<option value="">全部来源</option>';
  for (const s of state.config.sources) {
    const chip = document.createElement("div");
    chip.className = "src-chip";
    chip.innerHTML = '<b>' + esc(s.id) + '</b><code>' + esc(s.path) + '</code>';
    const del = document.createElement("button");
    del.className = "sm danger"; del.textContent = "×";
    del.onclick = () => {
      state.config.sources = state.config.sources.filter((x) => x.path !== s.path);
      markDirty(true); renderSources();
    };
    chip.appendChild(del);
    box.appendChild(chip);
    const opt = document.createElement("option");
    opt.value = s.id; opt.textContent = s.id;
    sel.appendChild(opt);
  }
  sel.value = prev;
}

function renderSkills() {
  const enabledSet = new Set(state.config.enabledSkills);
  const all = state.skills || [];
  let tok = 0; let onCount = 0;
  for (const s of all) { if (enabledSet.has(s.name)) { onCount++; tok += s.approxTokens || 0; } }
  $("#skillStats").innerHTML =
    statCard("已启用 / 总计", onCount + " / " + all.length) +
    statCard("估算常驻 Token", "~" + (tok >= 1000 ? (tok / 1000).toFixed(1) + "k" : tok)) +
    statCard("活跃实例", activeProviders().map((p) => p.displayName || p.instanceId).join(" · ") || "无");

  const showInst = $("#toggleInstCols").checked;
  const provs = showInst ? activeProviders() : [];
  $("#skillsHead").innerHTML = '<tr><th class="center" style="width:68px">全局开</th><th>Skill</th><th>来源</th><th>描述</th><th class="center">~Tok</th>' +
    provs.map((p) => '<th class="center" title="' + esc(p.instanceId) + '">' + esc(p.driver + "/" + (p.displayName || p.instanceId)) + '</th>').join("") + '</tr>';

  const rows = filteredSkills();
  const tbody = $("#skillsBody");
  tbody.innerHTML = "";
  for (const s of rows) {
    const tr = document.createElement("tr");
    const isOn = enabledSet.has(s.name);
    tr.innerHTML =
      '<td class="center"><input type="checkbox" ' + (isOn ? "checked" : "") + ' data-sk="' + esc(s.name) + '" /></td>' +
      '<td><b>' + esc(s.name) + '</b></td>' +
      '<td><span class="pill">' + esc(s.sourceId) + '</span></td>' +
      '<td><div class="desc" title="' + esc(s.description || "") + '">' + esc(s.description || "-") + '</div></td>' +
      '<td class="center hint">' + (s.approxTokens || 0) + '</td>';
    tr.querySelector("input").onchange = (e) => toggleSkillBase(s.name, e.target.checked);
    for (const p of provs) {
      const td = document.createElement("td"); td.className = "center";
      const st = skillInstState(s.name, p.instanceId);
      const b = document.createElement("button");
      b.className = "inst-btn " + st.mode;
      b.textContent = st.mode === "force-on" ? "强开" : st.mode === "force-off" ? "强关" : (st.eff ? "开" : "关");
      b.onclick = () => cycleSkillInst(s.name, p.instanceId);
      td.appendChild(b); tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

function renderMcp() {
  const provs = activeProviders();
  $("#mcpHead").innerHTML = '<tr><th class="center" style="width:68px">全局开</th><th>名称</th><th>类型 / 地址</th>' +
    provs.map((p) => '<th class="center">' + esc(p.driver + "/" + (p.displayName || p.instanceId)) + '</th>').join("") +
    '<th style="width:130px">操作</th></tr>';
  const tbody = $("#mcpBody");
  tbody.innerHTML = "";
  const entries = Object.entries(state.mcpServers || {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (entries.length === 0) {
    tbody.innerHTML = '<tr><td colspan="' + (4 + provs.length) + '" class="center hint">暂无已托管 MCP，可点右上角「新增 MCP」或从下方导入</td></tr>';
  }
  for (const [name, cfg] of entries) {
    const tr = document.createElement("tr");
    const summary = cfg.transport.type === "http" ? cfg.transport.url : [cfg.transport.command, ...(cfg.transport.args || [])].join(" ");
    tr.innerHTML =
      '<td class="center"><input type="checkbox" ' + (cfg.enabled ? "checked" : "") + ' /></td>' +
      '<td><b>' + esc(name) + '</b></td>' +
      '<td><span class="pill">' + esc(cfg.transport.type) + '</span> <code class="hint">' + esc(summary) + '</code></td>';
    tr.querySelector("input").onchange = async (e) => {
      try {
        await api("/api/fork/tools-hub/mcp", { method: "POST", body: JSON.stringify({ name, config: { ...cfg, enabled: e.target.checked } }) });
        toast("已更新 MCP 全局开关: " + name);
        await load();
      } catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
    };
    for (const p of provs) {
      const td = document.createElement("td"); td.className = "center";
      const ov = (state.config.instanceOverrides || {})[p.instanceId] || {};
      const blocked = (ov.disableMcpServers || []).includes(name);
      const b = document.createElement("button");
      b.className = "inst-btn " + (blocked ? "force-off" : (cfg.enabled ? "inherit-on" : "inherit-off"));
      b.textContent = blocked ? "禁用" : (cfg.enabled ? "启用" : "随关");
      b.onclick = () => toggleMcpInst(name, p.instanceId);
      td.appendChild(b); tr.appendChild(td);
    }
    const act = document.createElement("td");
    const editBtn = document.createElement("button"); editBtn.className = "sm"; editBtn.textContent = "编辑";
    editBtn.onclick = () => openMcpDialog(name, cfg);
    const delBtn = document.createElement("button"); delBtn.className = "sm danger"; delBtn.textContent = "删除"; delBtn.style.marginLeft = "6px";
    delBtn.onclick = async () => {
      if (!confirm("确定从 T3 删除 MCP '" + name + "' 吗？")) return;
      try {
        await api("/api/fork/tools-hub/mcp/" + encodeURIComponent(name), { method: "DELETE" });
        toast("已删除 MCP: " + name); await load();
      } catch (err) { toast(err.message, true); }
    };
    act.append(editBtn, delBtn); tr.appendChild(act); tbody.appendChild(tr);
  }

  const disc = (state.discoveredAgentMcpServers || []).filter((d) => d.transport && !(state.mcpServers || {})[d.name]);
  const dBox = $("#discoveredList");
  dBox.innerHTML = "";
  $("#discoveredCard").classList.toggle("hidden", disc.length === 0);
  for (const d of disc) {
    const chip = document.createElement("div"); chip.className = "src-chip";
    const srcNames = (d.sources || []).map((s) => s.agent).join(", ");
    chip.innerHTML = '<b>' + esc(d.name) + '</b><span class="hint">(' + esc(srcNames) + ')</span>';
    const imp = document.createElement("button"); imp.className = "sm primary"; imp.textContent = "导入到 T3";
    imp.onclick = () => openMcpDialog(d.name, { enabled: true, transport: d.transport }, true);
    chip.appendChild(imp); dBox.appendChild(chip);
  }
}

function addVarRow(v = { name: "", value: "", sensitive: false, valueRedacted: false }) {
  const row = document.createElement("div"); row.className = "kv-row";
  row.innerHTML = '<input type="text" placeholder="KEY" value="' + esc(v.name || "") + '" />' +
    '<input type="text" placeholder="' + (v.valueRedacted ? "(已托管，留空保持不变)" : "VALUE") + '" value="' + esc(v.value || "") + '" />' +
    '<label class="row hint"><input type="checkbox" ' + (v.sensitive ? "checked" : "") + ' />敏感</label>' +
    '<button type="button" class="sm danger">×</button>';
  row.dataset.redacted = v.valueRedacted ? "1" : "";
  row.querySelector("button").onclick = () => row.remove();
  $("#mcpVarsList").appendChild(row);
}

function openMcpDialog(name = "", cfg = null, isImport = false) {
  $("#mcpDialogTitle").textContent = cfg && !isImport ? ("编辑 MCP: " + name) : (isImport ? ("导入 MCP: " + name) : "新增 MCP Server");
  $("#mcpName").value = name;
  $("#mcpName").disabled = Boolean(cfg && !isImport);
  const t = cfg?.transport?.type || "http";
  $("#mcpType").value = t;
  $("#mcpEnabled").checked = cfg ? cfg.enabled !== false : true;
  $("#mcpUrl").value = t === "http" ? (cfg?.transport?.url || "") : "";
  $("#mcpCmd").value = t === "stdio" ? (cfg?.transport?.command || "") : "";
  $("#mcpArgs").value = t === "stdio" ? ((cfg?.transport?.args || []).join("\\n")) : "";
  $("#mcpVarsList").innerHTML = "";
  const vars = t === "http" ? (cfg?.transport?.headers || []) : (cfg?.transport?.env || []);
  for (const v of vars) addVarRow(v);
  syncMcpTypeFields();
  $("#mcpDialog").showModal();
}

function syncMcpTypeFields() {
  const isHttp = $("#mcpType").value === "http";
  $("#mcpHttpFields").classList.toggle("hidden", !isHttp);
  $("#mcpStdioFields").classList.toggle("hidden", isHttp);
}

$("#mcpType").onchange = syncMcpTypeFields;
$("#btnAddVar").onclick = () => addVarRow();
$("#btnNewMcp").onclick = () => openMcpDialog();
$("#btnCancelMcp").onclick = () => $("#mcpDialog").close();
$("#mcpForm").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#mcpName").value.trim();
  const type = $("#mcpType").value;
  const enabled = $("#mcpEnabled").checked;
  const vars = [...$("#mcpVarsList").querySelectorAll(".kv-row")].map((row) => {
    const inputs = row.querySelectorAll("input");
    const k = inputs[0].value.trim();
    const val = inputs[1].value;
    const sens = inputs[2].checked;
    const keepRedacted = row.dataset.redacted === "1" && val === "";
    return k ? { name: k, value: val, sensitive: sens, ...(keepRedacted ? { valueRedacted: true } : {}) } : null;
  }).filter(Boolean);
  const transport = type === "http"
    ? { type: "http", url: $("#mcpUrl").value.trim(), headers: vars }
    : { type: "stdio", command: $("#mcpCmd").value.trim(), args: $("#mcpArgs").value.split(/\\r?\\n/).map((x) => x.trim()).filter(Boolean), env: vars };
  try {
    await api("/api/fork/tools-hub/mcp", { method: "POST", body: JSON.stringify({ name, config: { enabled, transport } }) });
    $("#mcpDialog").close();
    toast("已保存 MCP: " + name);
    await load();
  } catch (err) { toast(err.message, true); }
};

document.querySelectorAll(".tab").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    $("#tab-skills").classList.toggle("hidden", btn.dataset.tab !== "skills");
    $("#tab-mcp").classList.toggle("hidden", btn.dataset.tab !== "mcp");
    $("#tab-memory").classList.toggle("hidden", btn.dataset.tab !== "memory");
  };
});

function ensureMemory() {
  if (!state.config.memory) {
    state.config.memory = { enabled: false, files: [], inlineRule: "", instanceOverrides: {} };
  }
  if (!state.config.memory.files) state.config.memory.files = [];
  if (!state.config.memory.instanceOverrides) state.config.memory.instanceOverrides = {};
  return state.config.memory;
}

function renderMemory() {
  const mem = ensureMemory();
  $("#memEnabled").checked = Boolean(mem.enabled);
  $("#memInlineRule").value = mem.inlineRule || "";
  const fBox = $("#memFilesList");
  fBox.innerHTML = "";
  for (const fp of mem.files) {
    const chip = document.createElement("div"); chip.className = "src-chip";
    chip.innerHTML = '<code>' + esc(fp) + '</code>';
    const del = document.createElement("button"); del.className = "sm danger"; del.textContent = "×";
    del.onclick = () => { mem.files = mem.files.filter((x) => x !== fp); markDirty(true); renderMemory(); };
    chip.appendChild(del); fBox.appendChild(chip);
  }
  const preview = state.memoryPreviewByInstance || {};
  const firstLen = Object.values(preview).reduce((m, t) => Math.max(m, (t || "").length), 0);
  const inlineLen = (mem.inlineRule || "").length;
  const warn = firstLen > 4000 ? " (超出 Codex 4000 字符上限，将自动截断)" : "";
  $("#memCharHint").textContent = "在线正文 " + inlineLen + " 字符 · 已保存合并最大 " + firstLen + " 字符" + warn;

  const tbody = $("#memInstBody");
  tbody.innerHTML = "";
  for (const p of activeProviders()) {
    const ov = mem.instanceOverrides[p.instanceId] || {};
    const tr = document.createElement("tr");
    tr.innerHTML =
      '<td><b>' + esc(p.driver + "/" + (p.displayName || p.instanceId)) + '</b><div class="hint">' + esc(p.instanceId) + '</div></td>' +
      '<td class="center"><input type="checkbox" ' + (ov.disabled ? "" : "checked") + ' /></td>' +
      '<td><textarea rows="2" style="width:100%;font-size:12px" placeholder="可选：仅对该实例追加的规则...">' + esc(ov.extraRule || "") + '</textarea></td>' +
      '<td class="center hint">' + ((preview[p.instanceId] || "").length) + ' 字</td>';
    tr.querySelector("input").onchange = (e) => {
      const cur = mem.instanceOverrides[p.instanceId] || (mem.instanceOverrides[p.instanceId] = {});
      cur.disabled = !e.target.checked;
      markDirty(true);
    };
    tr.querySelector("textarea").oninput = (e) => {
      const cur = mem.instanceOverrides[p.instanceId] || (mem.instanceOverrides[p.instanceId] = {});
      cur.extraRule = e.target.value;
      markDirty(true);
    };
    tbody.appendChild(tr);
  }
}

$("#memEnabled").onchange = (e) => { ensureMemory().enabled = e.target.checked; markDirty(true); };
$("#memInlineRule").oninput = (e) => { ensureMemory().inlineRule = e.target.value; markDirty(true); };
$("#btnAddMemFile").onclick = () => {
  const fp = $("#newMemFile").value.trim();
  if (!fp) return;
  const mem = ensureMemory();
  if (!mem.files.includes(fp)) mem.files.push(fp);
  $("#newMemFile").value = "";
  markDirty(true); renderMemory();
};

$("#btnAddSrc").onclick = () => {
  const path = $("#newSrcPath").value.trim();
  if (!path) return;
  const id = $("#newSrcId").value.trim() || path.split("/").filter(Boolean).pop() || "source";
  state.config.sources.push({ id, path });
  $("#newSrcId").value = ""; $("#newSrcPath").value = "";
  markDirty(true); renderSources();
};
$("#skillSearch").oninput = renderSkills;
$("#skillSrcFilter").onchange = renderSkills;
$("#skillStateFilter").onchange = renderSkills;
$("#toggleInstCols").onchange = renderSkills;
$("#btnAllOn").onclick = () => {
  const set = new Set(state.config.enabledSkills);
  for (const s of filteredSkills()) set.add(s.name);
  state.config.enabledSkills = [...set].sort();
  markDirty(true); renderSkills();
};
$("#btnAllOff").onclick = () => {
  const set = new Set(state.config.enabledSkills);
  for (const s of filteredSkills()) set.delete(s.name);
  state.config.enabledSkills = [...set].sort();
  markDirty(true); renderSkills();
};
$("#btnRescan").onclick = async () => {
  try {
    await api("/api/fork/tools-hub/rescan", { method: "POST", body: "{}" });
    toast("已重新扫描并刷新 Provider"); await load();
  } catch (err) { toast(err.message, true); }
};
$("#btnSave").onclick = async () => {
  try {
    const res = await api("/api/fork/tools-hub/config", { method: "PUT", body: JSON.stringify(state.config) });
    state = res;
    markDirty(false); renderSources(); renderSkills(); renderMcp(); renderMemory();
    toast("已保存并同步到各实例");
  } catch (err) { toast(err.message, true); }
};

async function load() {
  try {
    state = await api("/api/fork/tools-hub");
    $("#authNotice").classList.add("hidden");
    $("#mainApp").classList.remove("hidden");
    markDirty(false);
    renderSources(); renderSkills(); renderMcp(); renderMemory();
  } catch (err) {
    toast(err.message, true);
  }
}
load();
`;
