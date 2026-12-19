/* ==========================================================================
   单药品创新支付 · 两阶段可控「类-实体-关系」提取、校准保存与规则生成 MD 前端逻辑
   阶段 1: /api/extract-graph 提取本体类、实体、关系草稿
   阶段 2: 人工画布/三表增删改校准并保存为权威规则 -> /api/generate-md 受规则约束生成综合 MD
   阶段 3: /api/agent-qa 基于综合 MD 执行单药品 Agent 自动化测试流
   ========================================================================== */

(function () {
  "use strict";

  const PALETTE_ROTATION = [
    "#0B6E69", "#23648E", "#9A5B13", "#19724D",
    "#3D556E", "#68527A", "#1F6E82", "#B43B35",
    "#5B6E2D", "#7A4B3A",
  ];

  const state = {
    parsedDocs: [],
    uploadItems: [],
    uploading: false,
    graphExtracted: false,
    mdGenerated: false,

    workingMeta: {},
    workingGraph: { classes: [], nodes: [], edges: [] },
    auditReport: null,
    savedSnapshot: null,
    isGraphDirty: false,
    graphRevision: 0,

    pipelineBusy: false,
    graphEngine: "",
    graphWarning: "",
    knowledgeSource: null,
    wikiSections: [],
    liveMarkdown: "",
    testCases: [],
    agentMode: "graph",
    graphQaEpoch: 0,
    graphEvidence: null,

    activeTab: "graph",
    graphEditMode: "canvas", // 'canvas' | 'table'
    activeSchemaSubtab: "classes",
    selectedCategory: "ALL",
    graphSearch: "",
    entityTableClassFilter: "ALL",
    entityTableSearch: "",
    selectedNodeId: null,

    serverHasLlm: false,
    serverLlmModel: "",
    llmConfig: loadLlmConfig(),
  };

  const DEFAULT_CLOUD_BACKEND = "https://101.132.38.176/innovative-pay";

  function loadLlmConfig() {
    try {
      const saved = localStorage.getItem("innovative_pay_llm_cfg");
      if (saved) return JSON.parse(saved);
    } catch (_) {}
    return {
      backend_base: "",
      mode: "auto",
      provider: "openai_compatible",
      base_url: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      api_key: "",
    };
  }

  function resolveApiUrl(relPath) {
    const cleanRel = relPath.replace(/^\.\//, "/");
    const customBase = (state.llmConfig && state.llmConfig.backend_base || "").trim().replace(/\/+$/, "");
    if (customBase) {
      return customBase + cleanRel;
    }
    const host = (window.location && window.location.hostname) || "";
    const proto = (window.location && window.location.protocol) || "";
    // 当部署在 GitHub Pages (*.github.io) 或其他纯静态托管域名、本地直接双击打开时，自动直连阿里云 ECS HTTPS 后端
    if (
      proto === "file:" ||
      host.endsWith(".github.io") ||
      host.endsWith(".pages.dev") ||
      host.endsWith(".vercel.app") ||
      host.endsWith(".netlify.app")
    ) {
      return DEFAULT_CLOUD_BACKEND + cleanRel;
    }
    return "." + cleanRel;
  }

  function saveLlmConfig(cfg) {
    state.llmConfig = cfg;
    try {
      localStorage.setItem("innovative_pay_llm_cfg", JSON.stringify(cfg));
    } catch (_) {}
    refreshEngineBadge();
  }

  const $ = (id) => document.getElementById(id);

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("appToast");
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3000);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getClassInfo(code) {
    const found = (state.workingGraph.classes || []).find((c) => c.code === code);
    if (found) return found;
    return { code: code || "Custom", name: code || "未分类", color: "#0B6E69", description: "" };
  }

  function computeMermaid(nodes, edges) {
    const safe = (t) => {
      const s = String(t || "").replace(/"/g, "'").replace(/\n/g, " ").trim();
      return s.length > 26 ? s.slice(0, 25) + "…" : s;
    };
    const safeId = (id) => {
      const c = String(id || "N").replace(/[^A-Za-z0-9_]/g, "_");
      return /^[A-Za-z]/.test(c) ? c : "N_" + c;
    };
    const labelMap = new Map(nodes.map((n) => [n.id, safe(n.label || n.id)]));
    const lines = ["flowchart LR"];
    const used = new Set();

    edges.forEach((e) => {
      if (!labelMap.has(e.source) || !labelMap.has(e.target)) return;
      used.add(e.source);
      used.add(e.target);
      lines.push(
        `  ${safeId(e.source)}["${labelMap.get(e.source)}"] -->|"${safe(e.relation || "关联")}"| ${safeId(e.target)}["${labelMap.get(e.target)}"]`
      );
    });

    nodes.forEach((n) => {
      if (!used.has(n.id)) {
        lines.push(`  ${safeId(n.id)}["${labelMap.get(n.id)}"]`);
      }
    });
    return lines.join("\n");
  }

  // ==========================================================================
  // 安全 Markdown 渲染器
  // ==========================================================================
  function formatInlineMd(text) {
    let safe = escapeHtml(text);
    safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
    safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return safe;
  }

  function renderMarkdown(mdText) {
    if (!mdText) return "";
    let body = String(mdText).replace(/\r\n/g, "\n");
    const htmlParts = [];

    if (body.startsWith("---\n")) {
      const endIdx = body.indexOf("\n---\n", 4);
      if (endIdx !== -1) {
        htmlParts.push(`<div class="yaml-frontmatter-card">${escapeHtml(body.slice(4, endIdx).trim())}</div>`);
        body = body.slice(endIdx + 5);
      }
    }

    const lines = body.split("\n");
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        i++;
        continue;
      }
      if (trimmed.startsWith("```")) {
        const lang = trimmed.slice(3).trim();
        i++;
        const buf = [];
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        const langTag = lang ? `<div class="code-box-label">${escapeHtml(lang.toUpperCase())}</div>` : "";
        htmlParts.push(`<pre>${langTag}<code>${escapeHtml(buf.join("\n"))}</code></pre>`);
        continue;
      }
      if (/^---+$/.test(trimmed)) {
        htmlParts.push("<hr />");
        i++;
        continue;
      }
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        htmlParts.push(`<h${hMatch[1].length}>${formatInlineMd(hMatch[2])}</h${hMatch[1].length}>`);
        i++;
        continue;
      }
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|\s*---/.test(lines[i + 1].trim())) {
        const parseRow = (ln) =>
          ln.trim().replace(/^\||\|$/g, "").split("|").map((c) => formatInlineMd(c.trim()));
        const headers = parseRow(lines[i]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        htmlParts.push(
          `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
            .map((r) => `<tr>${headers.map((_, idx) => `<td>${r[idx] ?? ""}</td>`).join("")}</tr>`)
            .join("")}</tbody></table>`
        );
        continue;
      }
      if (trimmed.startsWith(">")) {
        const qBuf = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          qBuf.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        htmlParts.push(`<blockquote>${qBuf.map(formatInlineMd).join("<br/>")}</blockquote>`);
        continue;
      }
      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInlineMd(lines[i].trim().replace(/^[-*]\s+/, ""))}</li>`);
          i++;
        }
        htmlParts.push(`<ul>${items.join("")}</ul>`);
        continue;
      }
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInlineMd(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
          i++;
        }
        htmlParts.push(`<ol>${items.join("")}</ol>`);
        continue;
      }
      const pBuf = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].trim().startsWith("#") &&
        !lines[i].trim().startsWith("|") &&
        !lines[i].trim().startsWith(">") &&
        !lines[i].trim().startsWith("```") &&
        !/^[-*]\s+/.test(lines[i].trim()) &&
        !/^\d+\.\s+/.test(lines[i].trim()) &&
        !/^---+$/.test(lines[i].trim())
      ) {
        pBuf.push(formatInlineMd(lines[i].trim()));
        i++;
      }
      htmlParts.push(`<p>${pBuf.join("<br/>")}</p>`);
    }
    return htmlParts.join("\n");
  }

  // ==========================================================================
  // 服务端引擎检测
  // ==========================================================================
  async function checkServerHealth() {
    try {
      const resp = await fetch(resolveApiUrl("./api/health"));
      const data = await resp.json();
      if (data.ok) {
        state.serverHasLlm = Boolean(data.has_server_llm);
        state.serverLlmModel = data.server_llm_model || "";
      }
    } catch (_) {}
    refreshEngineBadge();
  }

  function refreshEngineBadge() {
    const badge = $("serverEngineBadge");
    const cfg = state.llmConfig;
    if (cfg.mode === "local_only") {
      badge.textContent = "当前引擎：本地结构化引擎";
      badge.classList.remove("llm-ready");
    } else if (cfg.api_key && cfg.api_key.trim()) {
      badge.textContent = `当前引擎：自定义大模型 (${cfg.model || "LLM"})`;
      badge.classList.add("llm-ready");
    } else if (state.serverHasLlm) {
      badge.textContent = `当前引擎：服务端大模型 (${state.serverLlmModel}) 就绪`;
      badge.classList.add("llm-ready");
    } else {
      badge.textContent = "当前引擎：内置免Key规则引擎";
      badge.classList.remove("llm-ready");
    }
  }

  function readProjectInputs() {
    return {
      project_context: {
        project_name: $("projectNameInput").value.trim(),
        drug_name: $("drugNameInput").value.trim(),
        payment_model: $("paymentModelInput").value.trim(),
      },
      prior_notes: $("priorNotesInput").value,
      parsed_docs: state.parsedDocs.slice(),
    };
  }

  function applyProjectInputs(inputs) {
    const context = inputs.project_context;
    $("projectNameInput").value = context.project_name || "";
    $("drugNameInput").value = context.drug_name || "";
    $("paymentModelInput").value = context.payment_model || "";
    $("priorNotesInput").value = inputs.prior_notes;
    $("priorCharCount").textContent = `${inputs.prior_notes.length} 字`;
    state.parsedDocs = inputs.parsed_docs.slice();
    state.uploadItems = [];
    setUploadStatus("");
    renderParsedDocList();
  }

  function workspaceIsBusy() {
    return state.pipelineBusy || $("runAllTestsBtn").disabled || $("sendAgentQuestionBtn").disabled ||
      $("sendGraphQaBtn").disabled ||
      state.testCases.some((test) => test.status === "running");
  }

  function canChangeWorkspace() {
    if (!workspaceIsBusy()) return true;
    showToast("请等待当前任务完成");
    return false;
  }

  const historyLabels = { document: "文档解析", graph: "知识图谱", knowledge: "Markdown 知识库" };
  const historyDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });
  let historyRenderId = 0;

  async function saveHistory(type, snapshot, label = historyLabels[type]) {
    const { inputs, graph, knowledge } = snapshot;
    const docNames = inputs.parsed_docs.map((doc) => doc.filename);
    const title = graph?.meta.project_name || inputs.project_context.project_name ||
      inputs.project_context.drug_name || docNames[0] || "未命名项目";
    const details = [`${docNames.length} 份文档`];
    if (graph) details.push(`${graph.knowledge_graph.nodes.length} 个实体`);
    if (graph?.revision) details.push(`规则 v${graph.revision}`);
    if (knowledge) details.push(`${knowledge.comprehensive_markdown.length.toLocaleString()} 字`);
    try {
      await workbenchHistory.add({
        type, title, label, docNames, details, createdAt: Date.now(),
      }, snapshot);
      if ($("historyDialog").open) renderHistory();
      return true;
    } catch (err) {
      showToast("历史记录保存失败，请检查浏览器存储空间或权限");
      if ($("historyDialog").open) $("historyStatus").textContent = "历史记录保存失败";
      return false;
    }
  }

  async function renderHistory() {
    const renderId = ++historyRenderId;
    const list = $("historyList");
    const status = $("historyStatus");
    const filter = $("historyTypeFilter").value;
    status.textContent = "正在读取历史记录…";
    list.replaceChildren();
    try {
      const records = (await workbenchHistory.list()).reverse();
      if (renderId !== historyRenderId) return;
      const visible = records.filter((record) => filter === "all" || record.type === filter);
      status.textContent = visible.length ? `共 ${visible.length} 条记录` : "暂无此类历史记录";
      for (const record of visible) {
        const item = document.createElement("li");
        item.className = "history-record";
        item.innerHTML = `
          <div class="history-record-summary">
            <strong>${escapeHtml(record.title)}</strong>
            <p class="history-record-meta">${escapeHtml([record.label, historyDate.format(record.createdAt), ...record.details].join(" · "))}</p>
            <p class="history-record-meta" ${record.docNames.length ? "" : "hidden"}>${escapeHtml(record.docNames.join("、"))}</p>
          </div>
          <div class="history-record-actions">
            <button type="button" class="btn btn-secondary btn-xs">恢复到工作台</button>
            <button type="button" class="btn-link danger">删除</button>
          </div>
        `;
        const [restore, remove] = item.querySelectorAll("button");
        restore.addEventListener("click", () => restoreHistory(record.id));
        remove.addEventListener("click", async () => {
          if (!window.confirm(`删除「${record.title}」的这条历史记录？`)) return;
          try {
            await workbenchHistory.remove(record.id);
            renderHistory();
          } catch (_) {
            status.textContent = "历史记录删除失败";
          }
        });
        list.append(item);
      }
    } catch (_) {
      if (renderId === historyRenderId) status.textContent = "无法读取历史记录，请检查浏览器存储权限";
    }
  }

  async function restoreHistory(id) {
    const status = $("historyStatus");
    if (workspaceIsBusy()) {
      status.textContent = "请等待当前任务完成后再恢复记录";
      return;
    }
    try {
      const snapshot = await workbenchHistory.get(id);
      if (!snapshot) {
        status.textContent = "这条历史记录已删除";
        return;
      }
      if (!$("historyDialog").open) return;
      const inputs = readProjectInputs();
      const hasWork = state.graphExtracted || inputs.parsed_docs.length || inputs.prior_notes.trim() ||
        Object.values(inputs.project_context).some(Boolean);
      if (hasWork && !window.confirm("恢复这条记录会替换当前工作台内容。继续恢复？")) return;
      clearWorkbenchResults();
      applyProjectInputs(snapshot.inputs);
      if (snapshot.graph) applyGraphResult(snapshot.graph);
      if (snapshot.knowledge) applyKnowledgeResult(snapshot);
      $("historyDialog").close();
      showToast("已恢复历史记录");
    } catch (_) {
      status.textContent = "恢复历史记录失败";
    }
  }

  // ==========================================================================
  // 文档上传与解析管理
  // ==========================================================================
  function getFormatTagClass(fmt) {
    const f = String(fmt || "").toLowerCase();
    if (f.includes("pdf")) return "fmt-tag pdf";
    if (f.includes("word") || f.includes("doc")) return "fmt-tag word";
    if (f.includes("excel") || f.includes("xls") || f.includes("csv")) return "fmt-tag xls";
    return "fmt-tag";
  }

  function renderParsedDocList() {
    const listEl = $("parsedFileList");
    $("docCountBadge").textContent = `${state.parsedDocs.length} 份文档`;
    listEl.innerHTML = "";

    for (const item of state.uploadItems) {
      if (item.status === "done") continue;
      const failed = item.status === "failed";
      const li = document.createElement("li");
      li.className = failed ? "parsed-file-item file-upload-error" : "parsed-file-item";
      const name = escapeHtml(item.file.name);
      const status = failed ? `解析失败：${item.error}` : item.status === "parsing" ? "正在上传并解析…" : "等待解析";
      li.innerHTML = `<div class="file-item-name" title="${name}">${name}</div>
        <div class="file-item-stats">${escapeHtml(status)}</div>`;
      listEl.append(li);
    }

    state.parsedDocs.forEach((doc, idx) => {
      const li = document.createElement("li");
      li.className = "parsed-file-item";
      li.innerHTML = `
        <div class="file-item-top">
          <div class="file-name-wrap">
            <span class="${getFormatTagClass(doc.format)}">${escapeHtml(doc.format.split(" ")[0])}</span>
            <span class="file-item-name" title="${escapeHtml(doc.filename)}">${escapeHtml(doc.filename)}</span>
          </div>
          <button type="button" class="btn-link muted" data-remove-idx="${idx}">移除</button>
        </div>
        <div class="file-item-stats">
          <span>${escapeHtml(doc.unit_label || "-")} · 表格 ${doc.table_count || 0} 张 · ${doc.char_count ? `${doc.char_count} 字` : "未提取到文字"}</span>
          <button type="button" class="btn-link" data-preview-idx="${idx}">抽检原文</button>
        </div>
      `;
      listEl.appendChild(li);
    });

    listEl.querySelectorAll("[data-remove-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.parsedDocs.splice(Number(btn.getAttribute("data-remove-idx")), 1);
        renderParsedDocList();
      });
    });

    listEl.querySelectorAll("[data-preview-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const doc = state.parsedDocs[Number(btn.getAttribute("data-preview-idx"))];
        if (!doc) return;
        $("docPreviewTitle").textContent = `解析结果抽检 · ${doc.filename}`;
        $("docPreviewMeta").textContent = `识别格式：${doc.format} ｜ 规模：${doc.unit_label} ｜ 还原结构化表格：${doc.table_count} 张 ｜ 有效字符数：${doc.char_count}`;
        $("docPreviewBody").innerHTML = renderMarkdown(doc.content || "（无内容）");
        $("docPreviewModal").hidden = false;
      });
    });
  }

  function setUploadStatus(message) {
    const status = $("uploadStatus");
    status.textContent = message;
    status.hidden = !message;
  }

  async function parseUploadedFile(file) {
    const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];
    if (!$("fileUploadInput").accept.split(",").includes(extension)) {
      throw new Error("此格式暂不支持");
    }
    if (!file.size) throw new Error("文件为空，请检查原文件");
    if (file.size >= 32 * 1024 * 1024) throw new Error("文件达到 32 MB 上限，请拆分或压缩后重试");

    const formData = new FormData();
    formData.append("files", file, file.name);
    let resp;
    try {
      resp = await fetch(resolveApiUrl("./api/parse"), { method: "POST", body: formData });
    } catch (_) {
      throw new Error("无法连接解析服务，请稍后重新上传");
    }
    if (resp.status === 413) throw new Error("文件超过服务上传上限，请拆分后重试");
    if (resp.status === 504) throw new Error("解析超时，请尝试拆分文件后重试");
    const data = await resp.json().catch(() => null);
    if (data?.error?.includes("File is not a zip file")) {
      throw new Error("文件无法读取，请确认文件格式正确且原文件可正常打开");
    }
    if (!resp.ok || !data?.ok) {
      throw new Error(data?.error || `解析服务返回 HTTP ${resp.status}`);
    }
    if (!data.parsed_docs?.[0]) throw new Error("未收到文件解析结果");
    return data.parsed_docs[0];
  }

  async function handleFilesSelected(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const selected = files.map((file) => ({ file, status: "waiting" }));
    if (state.uploading) {
      state.uploadItems.push(...selected);
      renderParsedDocList();
      return;
    }
    if (workspaceIsBusy()) {
      setUploadStatus("当前任务正在运行，本次文件尚未上传。请等待任务完成后重新选择。");
      return;
    }

    const inputs = readProjectInputs();
    const documents = new Map();
    let processed = 0;
    let failed = 0;
    state.uploadItems = selected;
    state.uploading = true;
    state.pipelineBusy = true;
    try {
      for (const item of state.uploadItems) {
        item.status = "parsing";
        setUploadStatus(`正在解析文件（${processed}/${state.uploadItems.length} 已处理）`);
        renderParsedDocList();
        try {
          const doc = await parseUploadedFile(item.file);
          const idx = state.parsedDocs.findIndex((existing) => existing.filename === doc.filename);
          if (idx >= 0) state.parsedDocs[idx] = doc;
          else state.parsedDocs.push(doc);
          documents.set(doc.filename, doc);
          item.status = "done";
        } catch (err) {
          item.error = err.message;
          item.status = "failed";
          failed++;
        }
        processed++;
        renderParsedDocList();
      }
      const summary = `已解析 ${processed - failed} 份${failed ? `，${failed} 份失败。请查看对应文件的原因。` : "文件。"}`;
      setUploadStatus(summary);
      if (documents.size) {
        saveHistory("document", { inputs: { ...inputs, parsed_docs: [...documents.values()] } });
      }
    } finally {
      state.uploading = false;
      state.pipelineBusy = false;
    }
  }

  async function loadSamplePack(autoExtractGraph = false) {
    if (!canChangeWorkspace()) return;
    state.pipelineBusy = true;
    showToast("正在加载真实 PDF + DOCX + XLS + XLSX 创新支付样例资料...");
    try {
      const resp = await fetch(resolveApiUrl("./api/sample-pack"));
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "加载样例失败");
      const inputs = {
        project_context: data.project_context || {},
        prior_notes: data.prior_notes || "",
        parsed_docs: data.parsed_docs || [],
      };
      applyProjectInputs(inputs);
      showToast(`已载入 ${state.parsedDocs.length} 份多格式样例文件`);
      if (inputs.parsed_docs.length) await saveHistory("document", { inputs }, "文档解析（样例包）");
    } catch (err) {
      showToast(`样例加载失败：${err.message}`);
      return;
    } finally {
      state.pipelineBusy = false;
    }
    if (autoExtractGraph) await runStage1ExtractGraph();
  }

  // ==========================================================================
  // 阶段 1：从上传项目资料提取「类 - 实体 - 关系」草稿
  // ==========================================================================
  let progressHideTimer;

  function showResultWarning(warning) {
    $("warningBanner").textContent = warning || "";
    $("warningBanner").hidden = !warning;
  }

  function applyGraphResult(graph) {
    state.graphExtracted = true;
    state.workingMeta = deepClone(graph.meta);
    state.workingGraph = deepClone(graph.knowledge_graph);
    state.auditReport = graph.audit_report || null;
    state.graphEngine = graph.engine || "";
    state.graphWarning = graph.warning || "";
    state.graphRevision = graph.revision || 0;
    state.savedSnapshot = graph.revision ? {
      revision: graph.revision,
      meta: graph.meta,
      knowledge_graph: graph.knowledge_graph,
    } : null;
    state.isGraphDirty = !state.savedSnapshot;
    state.selectedCategory = "ALL";
    state.graphSearch = "";
    $("graphSearchInput").value = "";
    $("graphQaQuestion").value = "";
    $("graphQaExpected").value = "";
    clearInspector();
    resetGraphQa();
    setAgentMode("graph");

    $("emptyStage").hidden = true;
    $("projectMetaStrip").hidden = false;
    $("dockGenerateMdBtn").disabled = false;
    showResultWarning(state.graphWarning);
    $("metaEngineNote").textContent = `图谱引擎：${state.graphEngine || "-"}`;
    $("stepPill1").classList.add("done");
    $("stepPill2").classList.toggle("done", Boolean(graph.revision));
    refreshMetaStrip();
    refreshGovernanceBar();
    renderAuditReport();
    populateMetaEditorFields();
    switchTab("graph");
    refreshAllGraphViews(true);
  }

  async function runStage1ExtractGraph() {
    if (!canChangeWorkspace()) return;
    const inputs = readProjectInputs();
    if (!inputs.prior_notes.trim() && inputs.parsed_docs.length === 0) {
      showToast("请先输入补充口径，或上传至少一份项目资料（PDF/Word/Excel）");
      return;
    }

    const btn = $("runExtractGraphBtn");
    const progBox = $("extractProgressBox");
    const progFill = $("extractProgressFill");
    const progText = $("extractProgressText");

    state.pipelineBusy = true;
    clearTimeout(progressHideTimer);
    btn.disabled = true;
    progBox.hidden = false;
    progFill.style.width = "22%";
    progText.textContent = "Pass 1/2：原子化提取本体类、量化阈值实体、互斥分支与页码溯源...";

    const t1 = setTimeout(() => {
      progFill.style.width = "58%";
      progText.textContent = "Pass 2/2：独立交叉比对原文与视觉 OCR 补盲内容，执行漏提补全与“仅示例”过滤审计...";
    }, 6000);

    const t2 = setTimeout(() => {
      progFill.style.width = "82%";
      progText.textContent = "Pass 2/2：核验所有比例/天数/红线并生成准确性审计报告...";
    }, 18000);

    try {
      const resp = await fetch(resolveApiUrl("./api/extract-graph"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...inputs,
          llm_config: state.llmConfig,
        }),
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "提取类-实体-关系失败");

      clearTimeout(t1);
      clearTimeout(t2);
      progFill.style.width = "100%";
      const completedMessage = data.warning
        ? "图谱已生成，请查看引擎提示并人工复核规则。"
        : "图谱提取已完成，请审阅并保存规则。";
      progText.textContent = completedMessage;

      const graph = {
        meta: data.meta || {},
        knowledge_graph: data.knowledge_graph || { classes: [], nodes: [], edges: [] },
        audit_report: data.audit_report,
        engine: data.engine,
        warning: data.warning,
      };
      clearKnowledgeResult();
      applyGraphResult(graph);
      showToast(completedMessage);
      await saveHistory("graph", { inputs, graph }, "图谱提取");
    } catch (err) {
      clearTimeout(t1);
      clearTimeout(t2);
      showToast(`提取失败：${err.message}`);
      progText.textContent = `提取异常：${err.message}`;
    } finally {
      state.pipelineBusy = false;
      btn.disabled = false;
      progressHideTimer = setTimeout(() => {
        progBox.hidden = true;
      }, 1400);
    }
  }

  // ==========================================================================
  // 图谱规则状态同步、保存确认与阶段 2：基于已保存规则生成综合 MD
  // ==========================================================================
  function markGraphModified() {
    state.isGraphDirty = true;
    resetGraphQa("图谱已更新。可以重新运行测试，核验当前规则。");
    refreshGovernanceBar();
    $("mermaidSourcePre").textContent = computeMermaid(state.workingGraph.nodes, state.workingGraph.edges);
  }

  function renderAuditReport() {
    const rep = state.auditReport;
    const strip = $("auditSummaryStrip");
    const drawer = $("auditDetailDrawer");
    const topBtn = $("toggleAuditDrawerBtn");
    if (!rep) {
      strip.hidden = true;
      drawer.hidden = true;
      topBtn.hidden = true;
      return;
    }

    strip.hidden = false;
    topBtn.hidden = false;
    const score = rep.completeness_score ?? 90;
    const fixed = rep.fixed_issues || [];
    const attn = rep.attention_items || [];
    const metrics = rep.key_metrics_verified || [];
    const ocrInfo = rep.ocr_pages_total ? ` · 视觉OCR补盲 ${rep.ocr_pages_total} 页(+${rep.ocr_lines_total}行)` : "";

    $("auditScorePill").textContent = `审计完整度 ${score} 分`;
    $("auditSummaryText").textContent = `${rep.pass_info || ""}${ocrInfo} · 自动补漏纠偏 ${fixed.length} 项 · 需人工复核 ${attn.length} 项`;

    $("auditFixedList").innerHTML = fixed.length
      ? fixed.map((item) => `<li>${escapeHtml(item)}</li>`).join("")
      : `<li>第一轮提取已完整覆盖核心规则，未发现明显漏项。</li>`;

    $("auditAttentionList").innerHTML = attn.length
      ? attn.map((item) => `<li>${escapeHtml(item)}</li>`).join("")
      : `<li>暂无异常冲突或孤立实体，可直接确认保存。</li>`;

    const tbody = $("auditMetricsTable").querySelector("tbody");
    tbody.innerHTML = metrics.length
      ? metrics
          .map((m) => {
            const ok = m.status !== "待业务确认";
            return `<tr>
              <td><strong>${escapeHtml(m.metric || "-")}</strong></td>
              <td>${escapeHtml(m.value || "-")}</td>
              <td>${escapeHtml(m.source_ref || "-")}</td>
              <td><span class="${ok ? "status-badge-ok" : "status-badge-warn"}">${escapeHtml(m.status || "已核实")}</span></td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="4">详见下方知识图谱实体注册表与属性列</td></tr>`;

    // 若有自动补漏或需人工复核项，首次自动展开审计抽屉方便用户一眼核查
    const shouldExpand = fixed.length > 0 || attn.length > 0;
    drawer.hidden = !shouldExpand;
    $("expandAuditBtn").textContent = shouldExpand ? "收起质检详情" : "展开质检详情";
  }

  function refreshMetaStrip() {
    const m = state.workingMeta || {};
    $("metaDrugPill").textContent = m.drug_brand_name || "目标单药";
    $("metaProjectTitle").textContent = m.project_name || "创新支付项目知识库";
    $("metaModelTag").textContent = m.payment_model_type || "创新支付规则";
  }

  function refreshGovernanceBar() {
    const clsCnt = (state.workingGraph.classes || []).length;
    const nodeCnt = (state.workingGraph.nodes || []).length;
    const edgeCnt = (state.workingGraph.edges || []).length;

    $("govStatsText").textContent = `${clsCnt} 个类 · ${nodeCnt} 个实体 · ${edgeCnt} 条关系`;
    $("graphCountBadge").textContent = `${clsCnt}/${nodeCnt}/${edgeCnt}`;
    $("stabCountClasses").textContent = clsCnt;
    $("stabCountEntities").textContent = nodeCnt;
    $("stabCountRelations").textContent = edgeCnt;

    const pill = $("ruleSaveStatusPill");
    if (!state.savedSnapshot) {
      pill.textContent = "草稿待审阅保存";
      pill.className = "rule-status-pill unsaved";
    } else if (state.isGraphDirty) {
      pill.textContent = `存在未保存修改（当前已锁定 v${state.graphRevision}）`;
      pill.className = "rule-status-pill unsaved";
    } else {
      pill.textContent = `已保存锁定为权威规则 v${state.graphRevision}`;
      pill.className = "rule-status-pill saved";
    }
  }

  function saveGraphRules(silent = false) {
    if (!state.graphExtracted || (!silent && !canChangeWorkspace())) return false;
    collectMetaEditorFields();

    // 清理指向已删除节点的悬挂关系
    const validIds = new Set(state.workingGraph.nodes.map((n) => n.id));
    state.workingGraph.edges = state.workingGraph.edges.filter(
      (e) => validIds.has(e.source) && validIds.has(e.target)
    );

    state.graphRevision += 1;
    state.savedSnapshot = {
      revision: state.graphRevision,
      meta: deepClone(state.workingMeta),
      knowledge_graph: deepClone(state.workingGraph),
    };
    state.isGraphDirty = false;

    refreshMetaStrip();
    refreshGovernanceBar();
    refreshGraphQaContext();
    $("stepPill2").classList.add("done");

    if (!silent) {
      showToast(`已保存「类 - 实体 - 关系」为权威规则 v${state.graphRevision}！点击右侧按钮即可生成 MD 文档`);
      saveHistory("graph", { inputs: readProjectInputs(), graph: currentSavedGraph() }, "图谱校准");
    }
    return true;
  }

  function currentSavedGraph() {
    return {
      ...state.savedSnapshot,
      audit_report: state.auditReport,
      engine: state.graphEngine,
      warning: state.graphWarning,
    };
  }

  function clearKnowledgeResult() {
    state.mdGenerated = false;
    state.knowledgeSource = null;
    state.wikiSections = [];
    state.liveMarkdown = "";
    state.testCases = [];
    $("comprehensiveMdEditor").value = "";
    ["wikiTocList", "wikiReader", "comprehensiveMdPreview", "testCaseList"].forEach((id) => $(id).replaceChildren());
    $("agentChatStream").innerHTML = '<div class="chat-empty-hint">输入问题，验证当前综合 Markdown 知识库。</div>';
    $("copyMdQuickBtn").disabled = true;
    $("downloadMdQuickBtn").disabled = true;
    $("wikiCountBadge").textContent = "待生成";
    $("mdSizeBadge").textContent = "待生成";
    $("testPassBadge").textContent = "未测试";
    $("testPassBadge").hidden = true;
    $("stepPill3").classList.remove("done");
    $("stepPill4").classList.remove("done");
  }

  function clearWorkbenchResults() {
    clearKnowledgeResult();
    state.graphExtracted = false;
    state.savedSnapshot = null;
    state.auditReport = null;
    state.graphRevision = 0;
    state.workingMeta = {};
    state.workingGraph = { classes: [], nodes: [], edges: [] };
    $("graphQaQuestion").value = "";
    $("graphQaExpected").value = "";
    resetGraphQa();
    renderAuditReport();
    $("emptyStage").hidden = false;
    $("projectMetaStrip").hidden = true;
    showResultWarning("");
    ["panelGraph", "panelWiki", "panelMarkdown", "panelAgent"].forEach((id) => $(id).hidden = true);
    $("dockGenerateMdBtn").disabled = true;
    $("graphCountBadge").textContent = "待提取";
    $("stepPill1").classList.remove("done");
    $("stepPill2").classList.remove("done");
    switchTab("graph");
  }

  function applyKnowledgeResult({ inputs, graph, knowledge }) {
    clearKnowledgeResult();
    state.mdGenerated = true;
    $("testPassBadge").hidden = false;
    setAgentMode("markdown");
    state.knowledgeSource = { inputs, graph, engine: knowledge.engine, warning: knowledge.warning };
    state.wikiSections = knowledge.wiki_sections || [];
    state.testCases = (knowledge.test_suite || []).map((test) => ({ ...test, status: "idle", result: null }));
    showResultWarning(knowledge.warning);
    $("metaEngineNote").textContent = `MD 生成引擎：${knowledge.engine || "-"}（基于规则 v${graph.revision}）`;
    $("wikiCountBadge").textContent = `${state.wikiSections.length} 章节`;
    $("copyMdQuickBtn").disabled = false;
    $("downloadMdQuickBtn").disabled = false;
    renderWikiView();
    syncMarkdownEditorAndStats(knowledge.comprehensive_markdown || "");
    renderTestSuiteList();
    $("stepPill3").classList.add("done");
    switchTab("markdown");
  }

  async function runStage2GenerateMdFromGraph() {
    if (!canChangeWorkspace()) return;
    if (!state.graphExtracted) {
      showToast("请先执行第一步提取「类 - 实体 - 关系」");
      return;
    }

    // 若用户刚调整了类/实体/关系尚未点保存，自动保存锁定为最新规则版本后再生成
    if (!state.savedSnapshot || state.isGraphDirty) {
      saveGraphRules(true);
      showToast(`已自动锁定最新调整的图谱规则 (v${state.graphRevision})，开始生成 MD 文档...`);
    } else {
      showToast(`正在基于已保存图谱规则 (v${state.graphRevision}) 生成六维 Wiki 与综合 Markdown...`);
    }

    const graph = currentSavedGraph();
    const inputs = readProjectInputs();
    const genBtn = $("generateMdFromGraphBtn");
    const dockGenBtn = $("dockGenerateMdBtn");
    const progBox = $("extractProgressBox");
    const progFill = $("extractProgressFill");
    const progText = $("extractProgressText");

    state.pipelineBusy = true;
    clearTimeout(progressHideTimer);
    genBtn.disabled = true;
    dockGenBtn.disabled = true;
    progBox.hidden = false;
    progFill.style.width = "35%";
    progText.textContent = `正在以已保存图谱规则 (v${state.graphRevision}) 为硬约束编译六维结构化 Wiki...`;

    const t1 = setTimeout(() => {
      progFill.style.width = "78%";
      progText.textContent = "正在合成单文件综合 Markdown 知识库并生成回归测试用例...";
    }, 1100);

    try {
      const resp = await fetch(resolveApiUrl("./api/generate-md"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          meta: graph.meta,
          knowledge_graph: graph.knowledge_graph,
          prior_notes: inputs.prior_notes,
          parsed_docs: inputs.parsed_docs,
          graph_revision: graph.revision,
          llm_config: state.llmConfig,
        }),
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || "生成 Markdown 失败");

      clearTimeout(t1);
      progFill.style.width = "100%";
      progText.textContent = `综合 Markdown 文档生成完毕（严格受图谱规则 v${graph.revision} 约束）！`;
      const knowledge = {
        comprehensive_markdown: data.comprehensive_markdown,
        wiki_sections: data.wiki_sections,
        test_suite: data.test_suite,
        engine: data.engine,
        warning: data.warning,
      };
      const snapshot = { inputs, graph, knowledge };
      applyKnowledgeResult(snapshot);
      showToast(`已基于图谱规则 v${graph.revision} 生成综合 Markdown 知识库`);
      await saveHistory("knowledge", snapshot);
    } catch (err) {
      clearTimeout(t1);
      showToast(`生成 MD 失败：${err.message}`);
      progText.textContent = `生成失败：${err.message}`;
    } finally {
      state.pipelineBusy = false;
      genBtn.disabled = false;
      dockGenBtn.disabled = false;
      progressHideTimer = setTimeout(() => {
        progBox.hidden = true;
      }, 1500);
    }
  }

  // ==========================================================================
  // 视图切换管理
  // ==========================================================================
  function switchTab(tabName) {
    if ((tabName === "wiki" || tabName === "markdown") && !state.mdGenerated) {
      showToast("请先审阅保存「类 - 实体 - 关系」图谱规则，并点击「基于已保存规则生成 MD 文档」");
      return;
    }
    state.activeTab = tabName;
    const tabMap = {
      graph: { panel: "panelGraph", btn: "tabBtnGraph", step: 2 },
      wiki: { panel: "panelWiki", btn: "tabBtnWiki", step: 3 },
      markdown: { panel: "panelMarkdown", btn: "tabBtnMarkdown", step: 3 },
      agent: { panel: "panelAgent", btn: "tabBtnAgent", step: 4 },
    };

    Object.keys(tabMap).forEach((k) => {
      const cfg = tabMap[k];
      $(cfg.btn).classList.toggle("active", k === tabName);
      if (state.graphExtracted) {
        $(cfg.panel).hidden = k !== tabName;
      }
    });

    const activeStep = state.graphExtracted ? tabMap[tabName].step : 1;
    [1, 2, 3, 4].forEach((n) => {
      $("stepPill" + n).classList.toggle("active", n === activeStep);
    });

    if (tabName === "graph" && state.graphEditMode === "canvas" && state.graphExtracted) {
      requestAnimationFrame(() => kgRenderer.resizeAndDraw());
    }
    if (tabName === "agent") setAgentMode(state.agentMode);
  }

  function switchGraphEditMode(mode) {
    state.graphEditMode = mode;
    $("modeCanvasBtn").classList.toggle("active", mode === "canvas");
    $("modeTableBtn").classList.toggle("active", mode === "table");
    $("graphVisualMode").hidden = mode !== "canvas";
    $("graphTableMode").hidden = mode !== "table";

    if (mode === "canvas") {
      refreshCanvasAndFilterBar(false);
    } else {
      renderAllSchemaTables();
    }
  }

  function switchSchemaSubtab(stab) {
    state.activeSchemaSubtab = stab;
    const map = {
      classes: ["stabClasses", "spaneClasses"],
      entities: ["stabEntities", "spaneEntities"],
      relations: ["stabRelations", "spaneRelations"],
      meta: ["stabMeta", "spaneMeta"],
    };
    Object.keys(map).forEach((k) => {
      const [btnId, paneId] = map[k];
      $(btnId).classList.toggle("active", k === stab);
      $(paneId).hidden = k !== stab;
    });
    if (stab === "meta") {
      $("mermaidSourcePre").textContent = computeMermaid(state.workingGraph.nodes, state.workingGraph.edges);
    }
  }

  // ==========================================================================
  // 可视化力导向画布 + 右侧选中节点即时编辑器
  // ==========================================================================
  const kgRenderer = {
    simNodes: [],
    simEdges: [],
    posCache: new Map(),
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    draggingNode: null,
    panning: false,
    lastMouseX: 0,
    lastMouseY: 0,
    movedDuringDrag: false,

    init() {
      const canvas = $("kgCanvas");
      canvas.addEventListener("mousedown", (e) => this.onMouseDown(e));
      window.addEventListener("mousemove", (e) => this.onMouseMove(e));
      window.addEventListener("mouseup", () => this.onMouseUp());
      canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          this.scale = Math.min(2.4, Math.max(0.45, this.scale * factor));
          this.draw();
        },
        { passive: false }
      );
      window.addEventListener("resize", () => {
        if (state.activeTab === "graph" && state.graphEditMode === "canvas" && state.graphExtracted) {
          this.resizeAndDraw();
        }
      });
    },

    syncFromWorkingGraph(relayout = false) {
      const wrap = $("canvasStageWrap");
      const w = wrap.clientWidth || 760;
      const h = wrap.clientHeight || 500;
      const cx = w / 2;
      const cy = h / 2;

      if (relayout) {
        this.posCache.clear();
        this.scale = 1;
        this.offsetX = 0;
        this.offsetY = 0;
      }

      const rawNodes = state.workingGraph.nodes || [];
      const rawEdges = state.workingGraph.edges || [];
      const count = rawNodes.length || 1;

      this.simNodes = rawNodes.map((n, i) => {
        const cached = this.posCache.get(n.id);
        const angle = (2 * Math.PI * i) / count;
        const radius = i < 2 ? 42 * i : Math.min(w, h) * 0.34;
        return {
          ...n,
          x: cached ? cached.x : cx + Math.cos(angle) * radius,
          y: cached ? cached.y : cy + Math.sin(angle) * radius,
          vx: 0,
          vy: 0,
          r: i < 2 ? 22 : 18,
        };
      });

      const byId = new Map(this.simNodes.map((n) => [n.id, n]));
      this.simEdges = rawEdges
        .map((e) => ({ ...e, sourceNode: byId.get(e.source), targetNode: byId.get(e.target) }))
        .filter((e) => e.sourceNode && e.targetNode);

      if (relayout || this.posCache.size < rawNodes.length) {
        const steps = relayout ? 190 : 50;
        for (let s = 0; s < steps; s++) this.tickPhysics(cx, cy);
        this.simNodes.forEach((sn) => this.posCache.set(sn.id, { x: sn.x, y: sn.y }));
      }

      this.resizeAndDraw();
    },

    tickPhysics(cx, cy) {
      const repulsion = 5500;
      const springLen = 136;
      const springK = 0.045;

      for (let i = 0; i < this.simNodes.length; i++) {
        const a = this.simNodes[i];
        for (let j = i + 1; j < this.simNodes.length; j++) {
          const b = this.simNodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distSq = dx * dx + dy * dy + 1;
          const dist = Math.sqrt(distSq);
          const f = repulsion / distSq;
          const fx = (dx / dist) * f;
          const fy = (dy / dist) * f;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }
      for (const e of this.simEdges) {
        const s = e.sourceNode;
        const t = e.targetNode;
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const diff = dist - springLen;
        const fx = (dx / dist) * diff * springK;
        const fy = (dy / dist) * diff * springK;
        s.vx += fx;
        s.vy += fy;
        t.vx -= fx;
        t.vy -= fy;
      }
      for (const n of this.simNodes) {
        n.vx += (cx - n.x) * 0.008;
        n.vy += (cy - n.y) * 0.008;
        n.x += Math.max(-12, Math.min(12, n.vx));
        n.y += Math.max(-12, Math.min(12, n.vy));
        n.vx *= 0.65;
        n.vy *= 0.65;
      }
    },

    resizeAndDraw() {
      const wrap = $("canvasStageWrap");
      const canvas = $("kgCanvas");
      const w = wrap.clientWidth || 760;
      const h = wrap.clientHeight || 500;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
      this.draw();
    },

    screenToWorld(sx, sy) {
      return { x: (sx - this.offsetX) / this.scale, y: (sy - this.offsetY) / this.scale };
    },

    findNodeAt(wx, wy) {
      for (let i = this.simNodes.length - 1; i >= 0; i--) {
        const n = this.simNodes[i];
        const dx = wx - n.x;
        const dy = wy - n.y;
        if (dx * dx + dy * dy <= (n.r + 5) * (n.r + 5)) return n;
      }
      return null;
    },

    onMouseDown(e) {
      const rect = $("kgCanvas").getBoundingClientRect();
      const wpt = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const hit = this.findNodeAt(wpt.x, wpt.y);
      this.movedDuringDrag = false;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
      if (hit) this.draggingNode = hit;
      else this.panning = true;
    },

    onMouseMove(e) {
      if (!this.draggingNode && !this.panning) return;
      const dx = e.clientX - this.lastMouseX;
      const dy = e.clientY - this.lastMouseY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.movedDuringDrag = true;

      if (this.draggingNode) {
        this.draggingNode.x += dx / this.scale;
        this.draggingNode.y += dy / this.scale;
        this.posCache.set(this.draggingNode.id, { x: this.draggingNode.x, y: this.draggingNode.y });
      } else if (this.panning) {
        this.offsetX += dx;
        this.offsetY += dy;
      }
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
      this.draw();
    },

    onMouseUp() {
      if (this.draggingNode && !this.movedDuringDrag) {
        selectGraphNode(this.draggingNode.id);
      }
      this.draggingNode = null;
      this.panning = false;
    },

    isNodeVisible(n) {
      if (state.selectedCategory !== "ALL" && n.category !== state.selectedCategory) return false;
      if (state.graphSearch) {
        const kw = state.graphSearch.toLowerCase();
        return (n.label || "").toLowerCase().includes(kw) || (n.attributes || "").toLowerCase().includes(kw);
      }
      return true;
    },

    focusEvidence(focusIds) {
      const nodes = this.simNodes.filter((node) => focusIds.has(node.id));
      if (!nodes.length) return;
      const wrap = $("canvasStageWrap");
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (!w || !h) return;
      const xs = nodes.map((node) => node.x);
      const ys = nodes.map((node) => node.y);
      const left = Math.min(...xs);
      const right = Math.max(...xs);
      const top = Math.min(...ys);
      const bottom = Math.max(...ys);
      this.scale = Math.min(1.2, w / (right - left + 140), h / (bottom - top + 140));
      this.offsetX = (w - (left + right) * this.scale) / 2;
      this.offsetY = (h - (top + bottom) * this.scale) / 2;
      this.resizeAndDraw();
    },

    draw() {
      const canvas = $("kgCanvas");
      const wrap = $("canvasStageWrap");
      const ctx = canvas.getContext("2d");
      const w = wrap.clientWidth || 760;
      const h = wrap.clientHeight || 500;
      ctx.clearRect(0, 0, w, h);

      ctx.save();
      ctx.translate(this.offsetX, this.offsetY);
      ctx.scale(this.scale, this.scale);

      const selId = state.selectedNodeId;
      const evidence = state.graphEvidence;
      const neighborIds = new Set();
      if (selId) {
        neighborIds.add(selId);
        this.simEdges.forEach((e) => {
          if (e.source === selId) neighborIds.add(e.target);
          if (e.target === selId) neighborIds.add(e.source);
        });
      }

      this.simEdges.forEach((e) => {
        const s = e.sourceNode;
        const t = e.targetNode;
        const activeEdge = !selId || e.source === selId || e.target === selId;
        const bothVisible = this.isNodeVisible(s) || this.isNodeVisible(t);
        const cited = evidence?.edgeIds.has(e.id);
        const alpha = !bothVisible ? 0.1 : evidence ? (cited ? 1 : 0.15) : activeEdge ? 0.88 : 0.2;
        const edgeColor = cited ? "167, 88, 13" : activeEdge && selId ? "11, 110, 105" : "88, 112, 120";

        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / dist;
        const uy = dy / dist;
        const startX = s.x + ux * s.r;
        const startY = s.y + uy * s.r;
        const endX = t.x - ux * (t.r + 6);
        const endY = t.y - uy * (t.r + 6);

        ctx.beginPath();
        ctx.moveTo(startX, startY);
        ctx.lineTo(endX, endY);
        ctx.strokeStyle = `rgba(${edgeColor}, ${alpha})`;
        ctx.lineWidth = cited ? 3 : activeEdge && selId ? 1.8 : 1.1;
        ctx.stroke();

        const angle = Math.atan2(dy, dx);
        ctx.beginPath();
        ctx.moveTo(endX + ux * 4, endY + uy * 4);
        ctx.lineTo(endX - 7 * Math.cos(angle - Math.PI / 6), endY - 7 * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(endX - 7 * Math.cos(angle + Math.PI / 6), endY - 7 * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fillStyle = `rgba(${edgeColor}, ${alpha})`;
        ctx.fill();

        if ((evidence ? cited : activeEdge) && bothVisible && e.relation) {
          const mx = (startX + endX) / 2;
          const my = (startY + endY) / 2;
          ctx.font = "11px 'PingFang SC', sans-serif";
          const tw = ctx.measureText(e.relation).width;
          ctx.fillStyle = "rgba(255,255,255,0.9)";
          ctx.fillRect(mx - tw / 2 - 4, my - 8, tw + 8, 15);
          ctx.fillStyle = cited ? "#854C08" : activeEdge && selId ? "#0B6E69" : "#526870";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(e.relation, mx, my);
        }
      });

      this.simNodes.forEach((n) => {
        const clsInfo = getClassInfo(n.category);
        const visible = this.isNodeVisible(n);
        const cited = evidence?.nodeIds.has(n.id);
        const inFocus = evidence ? cited : !selId || neighborIds.has(n.id);
        ctx.save();
        ctx.globalAlpha = visible && inFocus ? 1 : 0.22;

        if (n.id === selId || cited) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.r + 6, 0, Math.PI * 2);
          ctx.fillStyle = cited ? "rgba(233, 166, 79, 0.72)" : "rgba(11, 110, 105, 0.16)";
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = clsInfo.color || "#0B6E69";
        ctx.fill();
        ctx.lineWidth = n.id === selId ? 2.5 : 1.5;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();

        ctx.fillStyle = "#FFFFFF";
        ctx.font = "600 10.5px 'SF Mono', monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(n.id || "", n.x, n.y);

        const lbl = n.label.length > 16 ? n.label.slice(0, 15) + "…" : n.label;
        ctx.font = n.id === selId ? "600 12.5px 'PingFang SC', sans-serif" : "500 12px 'PingFang SC', sans-serif";
        const lw = ctx.measureText(lbl).width;
        ctx.fillStyle = "rgba(255,255,255,0.92)";
        ctx.fillRect(n.x - lw / 2 - 4, n.y + n.r + 4, lw + 8, 17);
        ctx.fillStyle = "#10232A";
        ctx.fillText(lbl, n.x, n.y + n.r + 12.5);

        ctx.restore();
      });

      ctx.restore();
    },
  };

  function refreshAllGraphViews(relayoutCanvas = false) {
    refreshCanvasAndFilterBar(relayoutCanvas);
    renderAllSchemaTables();
    if (state.selectedNodeId) {
      const stillExists = state.workingGraph.nodes.some((n) => n.id === state.selectedNodeId);
      if (stillExists) selectGraphNode(state.selectedNodeId);
      else if (state.workingGraph.nodes.length > 0) selectGraphNode(state.workingGraph.nodes[0].id);
      else clearInspector();
    } else if (state.workingGraph.nodes.length > 0) {
      selectGraphNode(state.workingGraph.nodes[0].id);
    } else {
      clearInspector();
    }
  }

  function refreshCanvasAndFilterBar(relayout = false) {
    const bar = $("graphCategoryBar");
    const classes = state.workingGraph.classes || [];
    const nodes = state.workingGraph.nodes || [];

    bar.innerHTML = `<button type="button" class="cat-chip ${state.selectedCategory === "ALL" ? "active" : ""}" data-cat="ALL">全部 (${nodes.length})</button>`;
    classes.forEach((cls) => {
      const cnt = nodes.filter((n) => n.category === cls.code).length;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `cat-chip ${state.selectedCategory === cls.code ? "active" : ""}`;
      btn.setAttribute("data-cat", cls.code);
      btn.innerHTML = `<span class="cat-dot" style="background:${escapeHtml(cls.color || "#0B6E69")}"></span>${escapeHtml(cls.name)} (${cnt})`;
      bar.appendChild(btn);
    });

    bar.querySelectorAll("[data-cat]").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.selectedCategory = chip.getAttribute("data-cat");
        bar.querySelectorAll("[data-cat]").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        kgRenderer.draw();
      });
    });

    kgRenderer.syncFromWorkingGraph(relayout);
  }

  function clearInspector() {
    state.selectedNodeId = null;
    $("inspectorEmptyHint").hidden = false;
    $("inspectorEditForm").hidden = true;
  }

  function selectGraphNode(nodeId) {
    const nodes = state.workingGraph.nodes || [];
    const edges = state.workingGraph.edges || [];
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) {
      clearInspector();
      return;
    }

    state.selectedNodeId = nodeId;
    $("inspectorEmptyHint").hidden = true;
    $("inspectorEditForm").hidden = false;

    const clsInfo = getClassInfo(node.category);
    $("inspNodeIdBadge").textContent = `${clsInfo.name} · ${node.id}`;
    $("inspLabelInput").value = node.label || "";
    $("inspAttrInput").value = node.attributes || "";
    $("inspSummaryInput").value = node.summary || "";
    $("inspSourceRefInput").value = node.source_ref || "";
    $("inspVerifyStatusSelect").value = node.verify_status === "待人工确认" ? "待人工确认" : "已核实";

    const catSel = $("inspCategorySelect");
    catSel.innerHTML = (state.workingGraph.classes || [])
      .map(
        (c) => `<option value="${escapeHtml(c.code)}" ${c.code === node.category ? "selected" : ""}>${escapeHtml(c.name)} (${escapeHtml(c.code)})</option>`
      )
      .join("");

    // 对端实体下拉框
    const peerSel = $("quickEdgePeerSelect");
    peerSel.innerHTML = nodes
      .filter((n) => n.id !== nodeId)
      .map((n) => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.id)} · ${escapeHtml(n.label)}</option>`)
      .join("");

    renderInspectorRelations(nodeId);
    kgRenderer.draw();
  }

  function renderInspectorRelations(nodeId) {
    const nodes = state.workingGraph.nodes || [];
    const edges = state.workingGraph.edges || [];
    const nodeMap = new Map(nodes.map((n) => [n.id, n.label]));
    const related = edges
      .map((e, idx) => ({ ...e, _idx: idx }))
      .filter((e) => e.source === nodeId || e.target === nodeId);

    const relList = $("inspRelationList");
    if (!related.length) {
      relList.innerHTML = `<li class="relation-item">暂无关联关系，可点击上方「+ 新增关联边」补充规则。</li>`;
      return;
    }

    relList.innerHTML = related
      .map((e) => {
        const sLbl = nodeMap.get(e.source) || e.source;
        const tLbl = nodeMap.get(e.target) || e.target;
        return `
          <li class="relation-item">
            <div class="rel-item-head">
              <div class="rel-spo">
                <span>${escapeHtml(sLbl)}</span>
                <span class="rel-verb">${escapeHtml(e.relation)}</span>
                <span>${escapeHtml(tLbl)}</span>
              </div>
              <button type="button" class="btn-link danger" data-del-edge-idx="${e._idx}">删除</button>
            </div>
            <div class="rel-cond">条件阈值：${escapeHtml(e.condition || "默认适用")}</div>
          </li>
        `;
      })
      .join("");

    relList.querySelectorAll("[data-del-edge-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-del-edge-idx"));
        state.workingGraph.edges.splice(idx, 1);
        markGraphModified();
        refreshCanvasAndFilterBar(false);
        renderInspectorRelations(nodeId);
        renderRelationsTable();
      });
    });
  }

  // ==========================================================================
  // 结构化「类 - 实体 - 关系 - 元信息」四表编辑器
  // ==========================================================================
  function renderAllSchemaTables() {
    renderClassesTable();
    renderEntityFilterDropdown();
    renderEntitiesTable();
    renderRelationsTable();
    $("mermaidSourcePre").textContent = computeMermaid(state.workingGraph.nodes, state.workingGraph.edges);
  }

  function renderClassesTable() {
    const tbody = $("classesEditTbody");
    const classes = state.workingGraph.classes || [];
    const nodes = state.workingGraph.nodes || [];

    tbody.innerHTML = classes
      .map((c, idx) => {
        const cnt = nodes.filter((n) => n.category === c.code).length;
        return `
          <tr>
            <td><input type="text" class="cell-input" data-cls-field="code" data-idx="${idx}" value="${escapeHtml(c.code)}" /></td>
            <td><input type="text" class="cell-input" data-cls-field="name" data-idx="${idx}" value="${escapeHtml(c.name)}" /></td>
            <td><input type="color" class="color-picker-input" data-cls-field="color" data-idx="${idx}" value="${escapeHtml(c.color || "#0B6E69")}" /></td>
            <td><input type="text" class="cell-input" data-cls-field="description" data-idx="${idx}" value="${escapeHtml(c.description || "")}" /></td>
            <td><strong>${cnt}</strong> 个实体</td>
            <td><button type="button" class="btn-link danger" data-del-cls="${idx}">删除</button></td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("[data-cls-field]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const idx = Number(inp.getAttribute("data-idx"));
        const field = inp.getAttribute("data-cls-field");
        const targetCls = state.workingGraph.classes[idx];
        if (!targetCls) return;
        const newVal = inp.value.trim();
        if (field === "code") {
          if (!newVal) {
            inp.value = targetCls.code;
            return;
          }
          const oldCode = targetCls.code;
          targetCls.code = newVal;
          // 同步迁移归属该类的所有实体
          state.workingGraph.nodes.forEach((n) => {
            if (n.category === oldCode) n.category = newVal;
          });
        } else {
          targetCls[field] = newVal;
        }
        markGraphModified();
        renderEntityFilterDropdown();
        renderEntitiesTable();
      });
    });

    tbody.querySelectorAll("[data-del-cls]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.workingGraph.classes.length <= 1) {
          showToast("至少需保留 1 个本体类");
          return;
        }
        const idx = Number(btn.getAttribute("data-del-cls"));
        const removed = state.workingGraph.classes.splice(idx, 1)[0];
        const fallbackCode = state.workingGraph.classes[0].code;
        state.workingGraph.nodes.forEach((n) => {
          if (n.category === removed.code) n.category = fallbackCode;
        });
        markGraphModified();
        renderAllSchemaTables();
        showToast(`已删除类「${removed.name}」，原关联实体已自动归入「${state.workingGraph.classes[0].name}」`);
      });
    });
  }

  function renderEntityFilterDropdown() {
    const sel = $("entityTableClassFilter");
    const classes = state.workingGraph.classes || [];
    sel.innerHTML =
      `<option value="ALL">全部本体类 (${state.workingGraph.nodes.length})</option>` +
      classes
        .map(
          (c) => `<option value="${escapeHtml(c.code)}" ${state.entityTableClassFilter === c.code ? "selected" : ""}>${escapeHtml(c.name)} (${escapeHtml(c.code)})</option>`
        )
        .join("");
  }

  function renderEntitiesTable() {
    const tbody = $("entitiesEditTbody");
    const classes = state.workingGraph.classes || [];
    const kw = (state.entityTableSearch || "").toLowerCase();

    const rowsHtml = [];
    state.workingGraph.nodes.forEach((n, idx) => {
      if (state.entityTableClassFilter !== "ALL" && n.category !== state.entityTableClassFilter) return;
      if (
        kw &&
        !(n.label || "").toLowerCase().includes(kw) &&
        !(n.attributes || "").toLowerCase().includes(kw) &&
        !(n.summary || "").toLowerCase().includes(kw)
      ) {
        return;
      }

      const clsOptions = classes
        .map(
          (c) => `<option value="${escapeHtml(c.code)}" ${c.code === n.category ? "selected" : ""}>${escapeHtml(c.name)}</option>`
        )
        .join("");

      rowsHtml.push(`
        <tr>
          <td><code>${escapeHtml(n.id)}</code></td>
          <td><input type="text" class="cell-input" data-ent-field="label" data-idx="${idx}" value="${escapeHtml(n.label)}" /></td>
          <td><select class="cell-select" data-ent-field="category" data-idx="${idx}">${clsOptions}</select></td>
          <td><input type="text" class="cell-input" data-ent-field="attributes" data-idx="${idx}" value="${escapeHtml(n.attributes || "")}" placeholder="关键比例/金额/天数" /></td>
          <td><input type="text" class="cell-input" data-ent-field="summary" data-idx="${idx}" value="${escapeHtml(n.summary || "")}" /></td>
          <td><input type="text" class="cell-input" data-ent-field="source_ref" data-idx="${idx}" value="${escapeHtml(n.source_ref || "")}" placeholder="来源页码" /></td>
          <td>
            <select class="cell-select" data-ent-field="verify_status" data-idx="${idx}">
              <option value="已核实" ${n.verify_status !== "待人工确认" ? "selected" : ""}>已核实</option>
              <option value="待人工确认" ${n.verify_status === "待人工确认" ? "selected" : ""}>待人工确认</option>
            </select>
          </td>
          <td><button type="button" class="btn-link danger" data-del-ent="${idx}">删除</button></td>
        </tr>
      `);
    });

    tbody.innerHTML = rowsHtml.join("");

    tbody.querySelectorAll("[data-ent-field]").forEach((el) => {
      el.addEventListener("change", () => {
        const idx = Number(el.getAttribute("data-idx"));
        const field = el.getAttribute("data-ent-field");
        const ent = state.workingGraph.nodes[idx];
        if (!ent) return;
        ent[field] = el.value.trim();
        markGraphModified();
        if (field === "label") renderRelationsTable();
        if (field === "category") renderClassesTable();
      });
    });

    tbody.querySelectorAll("[data-del-ent]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-del-ent"));
        const removed = state.workingGraph.nodes.splice(idx, 1)[0];
        state.workingGraph.edges = state.workingGraph.edges.filter(
          (e) => e.source !== removed.id && e.target !== removed.id
        );
        markGraphModified();
        renderAllSchemaTables();
        showToast(`已删除实体「${removed.label}」及其关联关系`);
      });
    });
  }

  function renderRelationsTable() {
    const tbody = $("relationsEditTbody");
    const nodes = state.workingGraph.nodes || [];
    const edges = state.workingGraph.edges || [];

    const buildNodeOpts = (selectedId) =>
      nodes
        .map(
          (n) => `<option value="${escapeHtml(n.id)}" ${n.id === selectedId ? "selected" : ""}>${escapeHtml(n.id)} · ${escapeHtml(n.label)}</option>`
        )
        .join("");

    tbody.innerHTML = edges
      .map(
        (e, idx) => `
        <tr>
          <td><code>${escapeHtml(e.id || "R" + String(idx + 1).padStart(2, "0"))}</code></td>
          <td><select class="cell-select" data-rel-field="source" data-idx="${idx}">${buildNodeOpts(e.source)}</select></td>
          <td><input type="text" class="cell-input" data-rel-field="relation" data-idx="${idx}" value="${escapeHtml(e.relation || "")}" /></td>
          <td><select class="cell-select" data-rel-field="target" data-idx="${idx}">${buildNodeOpts(e.target)}</select></td>
          <td><input type="text" class="cell-input" data-rel-field="condition" data-idx="${idx}" value="${escapeHtml(e.condition || "")}" placeholder="触发条件或数值约束" /></td>
          <td><input type="text" class="cell-input" data-rel-field="source_ref" data-idx="${idx}" value="${escapeHtml(e.source_ref || "")}" /></td>
          <td><button type="button" class="btn-link danger" data-del-rel="${idx}">删除</button></td>
        </tr>
      `
      )
      .join("");

    tbody.querySelectorAll("[data-rel-field]").forEach((el) => {
      el.addEventListener("change", () => {
        const idx = Number(el.getAttribute("data-idx"));
        const field = el.getAttribute("data-rel-field");
        const edge = state.workingGraph.edges[idx];
        if (!edge) return;
        edge[field] = el.value.trim();
        markGraphModified();
      });
    });

    tbody.querySelectorAll("[data-del-rel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-del-rel"));
        state.workingGraph.edges.splice(idx, 1);
        markGraphModified();
        renderRelationsTable();
      });
    });
  }

  function populateMetaEditorFields() {
    const m = state.workingMeta || {};
    $("metaEditProjectName").value = m.project_name || "";
    $("metaEditBrandName").value = m.drug_brand_name || "";
    $("metaEditGenericName").value = m.drug_generic_name || "";
    $("metaEditSpec").value = m.specification || "";
    $("metaEditPrice").value = m.unit_price || "";
    $("metaEditModel").value = m.payment_model_type || "";
    $("metaEditPeriod").value = m.effective_period || "";
    $("metaEditIndication").value = m.indication || "";
    $("metaEditSummary").value = m.summary || "";
  }

  function collectMetaEditorFields() {
    state.workingMeta = {
      project_name: $("metaEditProjectName").value.trim(),
      drug_brand_name: $("metaEditBrandName").value.trim(),
      drug_generic_name: $("metaEditGenericName").value.trim(),
      specification: $("metaEditSpec").value.trim(),
      unit_price: $("metaEditPrice").value.trim(),
      payment_model_type: $("metaEditModel").value.trim(),
      effective_period: $("metaEditPeriod").value.trim(),
      indication: $("metaEditIndication").value.trim(),
      summary: $("metaEditSummary").value.trim(),
    };
  }

  function nextEntityId() {
    let maxN = 0;
    state.workingGraph.nodes.forEach((n) => {
      const m = String(n.id).match(/^E(\d+)$/);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    });
    return `E${String(maxN + 1).padStart(2, "0")}`;
  }

  function nextRelationId() {
    let maxR = 0;
    state.workingGraph.edges.forEach((e) => {
      const m = String(e.id || "").match(/^R(\d+)$/);
      if (m) maxR = Math.max(maxR, Number(m[1]));
    });
    return `R${String(maxR + 1).padStart(2, "0")}`;
  }

  // ==========================================================================
  // 面板 2：六维 Wiki 手册渲染
  // ==========================================================================
  function renderWikiView() {
    const sections = state.wikiSections || [];
    const tocEl = $("wikiTocList");
    const readerEl = $("wikiReader");

    tocEl.innerHTML = sections
      .map(
        (sec, idx) => `
      <li>
        <button type="button" class="toc-link ${idx === 0 ? "active" : ""}" data-sec-target="wikiSec_${idx}">
          2.${idx + 1} ${escapeHtml(sec.title)}
        </button>
      </li>`
      )
      .join("");

    readerEl.innerHTML = sections
      .map(
        (sec, idx) => `
      <section class="wiki-section-card" id="wikiSec_${idx}">
        <div class="wiki-sec-header">
          <h3 class="wiki-sec-title">2.${idx + 1} ${escapeHtml(sec.title)}</h3>
        </div>
        <div class="wiki-sec-summary">${escapeHtml(sec.summary || "")}</div>
        <div class="markdown-body">${renderMarkdown(sec.markdown_body || "")}</div>
      </section>`
      )
      .join("");

    $("wikiRuleVersionNote").textContent = `当前六维 Wiki 严格受已保存「类 - 实体 - 关系」规则版本 v${
      state.knowledgeSource.graph.revision
    } 约束生成。如需修改核心数值或关系，请返回第 1 页签调整保存后重新生成。`;

    tocEl.querySelectorAll("[data-sec-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        tocEl.querySelectorAll("[data-sec-target]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const target = $(btn.getAttribute("data-sec-target"));
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  }

  // ==========================================================================
  // 面板 3：单文件综合 Markdown 编辑器与导出
  // ==========================================================================
  function syncMarkdownEditorAndStats(mdContent, skipTextarea = false) {
    state.liveMarkdown = mdContent;
    if (!skipTextarea) {
      $("comprehensiveMdEditor").value = mdContent;
    }
    $("comprehensiveMdPreview").innerHTML = renderMarkdown(mdContent);

    const charCount = mdContent.length;
    const estTokens = Math.round(charCount * 0.68);
    const graph = state.knowledgeSource.graph;
    const snapKg = graph.knowledge_graph;

    $("statRuleRev").textContent = `v${graph.revision}`;
    $("statChars").textContent = charCount.toLocaleString();
    $("statTokens").textContent = estTokens.toLocaleString();
    $("statGraphTriplet").textContent = `${(snapKg.classes || []).length}/${(snapKg.nodes || []).length}/${(snapKg.edges || []).length}`;
    $("mdSizeBadge").textContent = `${(charCount / 1000).toFixed(1)}k 字`;
  }

  function downloadComprehensiveMarkdown() {
    if (!state.liveMarkdown) return;
    const graph = state.knowledgeSource.graph;
    const drug = graph.meta.drug_brand_name || "单药品";
    const rev = graph.revision;
    const safeName = `${drug.replace(/[\\/:*?"<>|]/g, "_")}_创新支付Agent知识库_v${rev}.md`;
    const blob = new Blob([state.liveMarkdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`已下载：${safeName}`);
  }

  async function copyComprehensiveMarkdown() {
    if (!state.liveMarkdown) return;
    try {
      await navigator.clipboard.writeText(state.liveMarkdown);
      showToast("已复制单文件综合 Markdown 全文");
    } catch (_) {
      $("comprehensiveMdEditor").select();
      document.execCommand("copy");
      showToast("已复制单文件综合 Markdown");
    }
  }

  // ==========================================================================
  // 面板 4：单药品 Agent 自动化测试流与问答沙盒
  // ==========================================================================
  function setAgentMode(mode) {
    state.agentMode = mode === "markdown" && state.mdGenerated ? "markdown" : "graph";
    const graphMode = state.agentMode === "graph";
    $("agentGraphMode").hidden = !graphMode;
    $("agentMarkdownMode").hidden = graphMode;
    $("agentMarkdownModeBtn").disabled = !state.mdGenerated;
    $("graphQaContext").hidden = !graphMode;
    for (const [id, active] of [["agentGraphModeBtn", graphMode], ["agentMarkdownModeBtn", !graphMode]]) {
      $(id).classList.toggle("active", active);
      $(id).setAttribute("aria-pressed", String(active));
    }
    refreshGraphQaContext();
  }

  function refreshGraphQaContext() {
    const { nodes, edges } = state.workingGraph;
    const version = state.savedSnapshot && !state.isGraphDirty ? `规则 v${state.graphRevision}` : "当前草稿";
    const drug = state.workingMeta.drug_brand_name || state.workingMeta.project_name || "当前单药品";
    $("graphQaContext").textContent = `${drug} · ${version} · ${nodes.length} 个实体 · ${edges.length} 条关系`;
  }

  function resetGraphQa(message = "选择示例问题或输入自己的问题，开始验证当前图谱。") {
    state.graphQaEpoch++;
    state.graphEvidence = null;
    $("graphEvidenceBanner").hidden = true;
    const hint = document.createElement("p");
    hint.className = "chat-empty-hint";
    hint.textContent = message;
    $("graphQaStream").replaceChildren(hint);
    const examples = $("graphQaExamples");
    examples.replaceChildren();
    const categories = new Set(state.workingGraph.nodes.map((node) => node.category));
    const questions = [
      ["Criteria", "申请入组有哪些条件？"],
      ["PaymentRule", "支付权益有哪些触发条件？"],
      ["Material", "申请审核或理赔要准备哪些材料？"],
      ["Exception", "有哪些异常情况需要备案或处理？"],
    ];
    for (const [category, question] of questions) {
      if (!categories.has(category)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-secondary btn-xs";
      button.textContent = question;
      button.addEventListener("click", () => {
        $("graphQaQuestion").value = question;
        $("graphQaQuestion").focus();
      });
      examples.append(button);
    }
    examples.hidden = !examples.childElementCount;
    refreshGraphQaContext();
  }

  function showGraphEvidence(result, nodeId, edgeId) {
    state.graphEvidence = {
      nodeIds: new Set(result.nodes.map((node) => node.id)),
      edgeIds: new Set(result.relations.map((edge) => edge.id)),
    };
    const edge = result.relations.find((item) => item.id === edgeId);
    const focusIds = nodeId ? [nodeId] : edge ? [edge.source, edge.target] : [...state.graphEvidence.nodeIds];
    state.selectedCategory = "ALL";
    state.graphSearch = "";
    $("graphSearchInput").value = "";
    $("graphEvidenceLabel").textContent = `问答证据 · ${result.nodes.length} 个实体 · ${result.relations.length} 条关系`;
    $("graphEvidenceBanner").hidden = false;
    switchTab("graph");
    switchGraphEditMode("canvas");
    if (nodeId || edge) selectGraphNode(focusIds[0]);
    requestAnimationFrame(() => kgRenderer.focusEvidence(new Set(focusIds)));
  }

  function appendGraphQaAnswer(question, expected, result) {
    const labels = { answered: "已回答", matched: "匹配到规则", insufficient: "证据不足" };
    const stream = $("graphQaStream");
    stream.querySelector(".chat-empty-hint")?.remove();
    const turn = document.createElement("div");
    turn.className = "chat-turn";
    const nodes = new Map(result.nodes.map((node) => [node.id, node]));
    const evidence = [
      ...result.relations.map((edge) => ({
        id: edge.id,
        kind: "edge",
        title: `${nodes.get(edge.source)?.label || edge.source} → ${edge.relation} → ${nodes.get(edge.target)?.label || edge.target}`,
        detail: edge.condition,
        source: edge.source_ref,
      })),
      ...result.nodes.map((node) => ({
        id: node.id,
        kind: "node",
        title: node.label,
        detail: node.attributes || node.summary,
        source: [node.source_ref, node.verify_status === "待人工确认" ? node.verify_status : ""].filter(Boolean).join(" · "),
      })),
    ];
    const normalize = (value) => value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
    const answerText = normalize(result.answer);
    const missing = expected.filter((point) => {
      const term = normalize(point).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const start = /^\d/.test(term) ? "(?<![\\d.])" : "";
      const end = /\d$/.test(term) ? "(?![\\d.])" : "";
      return result.status === "insufficient" || !new RegExp(start + term + end).test(answerText);
    });
    turn.innerHTML = `
      <div class="msg-user">${escapeHtml(question)}</div>
      <div class="msg-agent-card">
        <div class="agent-trace-header">
          <strong>${escapeHtml(labels[result.status])}</strong>
          <span>${escapeHtml(result.engine)}</span>
        </div>
        <div class="agent-answer-body markdown-body">${renderMarkdown(result.answer)}
          ${result.warning ? `<p class="graph-qa-check">${escapeHtml(result.warning)}</p>` : ""}
          ${expected.length ? `<p class="graph-qa-check"><strong>关键点核验 ${expected.length - missing.length}/${expected.length}</strong> · ${missing.length ? `待核对：${escapeHtml(missing.join("、"))}` : "全部命中"}</p>` : ""}
        </div>
        ${evidence.length ? `<div class="agent-trace-footer">
          <div class="trace-pills">
            <strong>图谱证据 · ${result.nodes.length} 个实体 · ${result.relations.length} 条关系</strong>
            <button type="button" class="btn-link" data-qa-show-all>在画布查看</button>
          </div>
          <ul class="graph-qa-evidence">${evidence.map((item) => `<li>
            <button type="button" class="entity-jump-chip" data-qa-${item.kind}="${escapeHtml(item.id)}">${escapeHtml(item.id)} · ${escapeHtml(item.title)}</button>
            ${item.detail ? `<p>${escapeHtml(item.detail)}</p>` : ""}
            <p>来源 · ${escapeHtml(item.source || "图谱未标注")}</p>
          </li>`).join("")}</ul>
        </div>` : ""}
      </div>
    `;
    turn.querySelector("[data-qa-show-all]")?.addEventListener("click", () => showGraphEvidence(result));
    for (const btn of turn.querySelectorAll("[data-qa-node], [data-qa-edge]")) {
      btn.addEventListener("click", () => showGraphEvidence(result, btn.dataset.qaNode, btn.dataset.qaEdge));
    }
    stream.append(turn);
    turn.scrollIntoView({ block: "start" });
  }

  async function runGraphQa(event) {
    event.preventDefault();
    if (!canChangeWorkspace()) return;
    if (!state.workingGraph.nodes.length) {
      showToast("请先提取包含实体的知识图谱");
      return;
    }
    const question = $("graphQaQuestion").value.trim();
    if (!question) return;
    const expected = [...new Set($("graphQaExpected").value.split(/[,，、\n]+/).map((item) => item.trim()).filter(Boolean))];
    const epoch = state.graphQaEpoch;
    const button = $("sendGraphQaBtn");
    button.disabled = true;
    button.textContent = "正在核对图谱…";
    try {
      const resp = await fetch(resolveApiUrl("./api/graph-qa"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question,
          knowledge_graph: { nodes: state.workingGraph.nodes, edges: state.workingGraph.edges },
          llm_config: state.llmConfig,
        }),
      });
      const result = await resp.json();
      if (!result.ok) throw new Error(result.error || "图谱问答失败");
      if (state.graphQaEpoch === epoch) appendGraphQaAnswer(question, expected, result);
    } catch (err) {
      showToast(`图谱问答失败：${err.message}`);
    } finally {
      button.disabled = false;
      button.textContent = "运行问答测试";
    }
  }

  function jumpToGraphEntityByLabel(entityLabel) {
    if (!state.graphExtracted) return;
    const found = (state.workingGraph.nodes || []).find(
      (n) => n.label === entityLabel || n.label.includes(entityLabel) || entityLabel.includes(n.label)
    );
    state.graphEvidence = null;
    $("graphEvidenceBanner").hidden = true;
    switchTab("graph");
    switchGraphEditMode("canvas");
    if (found) {
      selectGraphNode(found.id);
      showToast(`已在图谱中定位实体：${found.label}`);
    }
  }

  function renderTestSuiteList() {
    const listEl = $("testCaseList");
    listEl.innerHTML = "";
    let executed = 0;
    let passed = 0;

    state.testCases.forEach((tc, idx) => {
      if (tc.status === "passed" || tc.status === "review") executed++;
      if (tc.status === "passed") passed++;

      let statusLabel = "待验证";
      let statusCls = "tc-status";
      if (tc.status === "running") {
        statusLabel = "检索推理中...";
        statusCls = "tc-status running";
      } else if (tc.status === "passed") {
        statusLabel = "校验通过";
        statusCls = "tc-status passed";
      } else if (tc.status === "review") {
        statusLabel = "已完成 · 建议复核";
        statusCls = "tc-status review";
      }

      const li = document.createElement("li");
      li.className = "test-case-card";
      li.innerHTML = `
        <div class="tc-top">
          <div class="tc-badges">
            <span class="tc-cat">${escapeHtml(tc.category || "规则校验")}</span>
            <span class="tc-persona">角色：${escapeHtml(tc.persona || "用户")}</span>
          </div>
          <span class="${statusCls}">${statusLabel}</span>
        </div>
        <div class="tc-question">${escapeHtml(tc.question)}</div>
        <div class="tc-bottom">
          <span>核验点：${escapeHtml((tc.expected_points || []).join(" / ") || "依据已保存规则应答")}</span>
          <button type="button" class="btn btn-secondary btn-xs" data-run-case="${idx}">单条运行</button>
        </div>
      `;

      li.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-run-case]")) return;
        if (tc.result) appendAgentTurnToStream(tc.question, tc.result, tc);
      });
      li.querySelector("[data-run-case]").addEventListener("click", async (ev) => {
        ev.stopPropagation();
        if (!canChangeWorkspace()) return;
        await executeSingleTestCase(idx);
      });
      listEl.appendChild(li);
    });

    $("sumTotalCases").textContent = state.testCases.length;
    $("sumExecutedCases").textContent = executed;
    $("sumPassedCases").textContent = passed;
    $("testPassBadge").textContent = executed > 0 ? `通过 ${passed}/${state.testCases.length}` : `0/${state.testCases.length}`;
  }

  async function askSingleDrugAgent(question, expectedPoints = null) {
    const snapNodes = state.knowledgeSource.graph.knowledge_graph.nodes;
    const resp = await fetch(resolveApiUrl("./api/agent-qa"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        markdown_kb: state.liveMarkdown,
        kg_nodes: snapNodes,
        expected_points: expectedPoints,
        llm_config: state.llmConfig,
      }),
    });
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error || "Agent 问答异常");
    return data;
  }

  function appendAgentTurnToStream(question, res, tcMeta = null) {
    const stream = $("agentChatStream");
    const hint = stream.querySelector(".chat-empty-hint");
    if (hint) hint.remove();

    const turnEl = document.createElement("div");
    turnEl.className = "chat-turn";
    const prefix = tcMeta ? `[${tcMeta.id || "测试"} · ${tcMeta.persona || "用户"}] ` : "";

    const entitiesHtml = (res.matched_entities || [])
      .map(
        (ent) =>
          `<button type="button" class="entity-jump-chip" data-jump-entity="${escapeHtml(ent)}" title="点击回跳图谱定位该实体">实体：${escapeHtml(ent)}</button>`
      )
      .join("");
    const citedHtml = (res.cited_sections || [])
      .map((sec) => `<span class="tc-cat">引用：${escapeHtml(sec)}</span>`)
      .join("");
    const traceHtml = (res.reasoning_trace || []).map((s) => `<li>${escapeHtml(s)}</li>`).join("");
    const evalBadge =
      typeof res.eval_passed === "boolean"
        ? `<span class="tc-status ${res.eval_passed ? "passed" : "review"}">${
            res.eval_passed ? "规则核验通过" : "建议人工复核"
          }</span>`
        : "";

    turnEl.innerHTML = `
      <div class="msg-user">${escapeHtml(prefix + question)}</div>
      <div class="msg-agent-card">
        <div class="agent-trace-header">
          <div class="trace-pills">${evalBadge}${citedHtml}${entitiesHtml}</div>
          <span>置信度：<strong>${escapeHtml(res.confidence || "高")}</strong> · ${escapeHtml(res.engine || "")}</span>
        </div>
        <div class="agent-answer-body markdown-body">${renderMarkdown(res.answer || "")}</div>
        <div class="agent-trace-footer">
          <strong>Agent 检索与规则核验轨迹（基于当前单文件综合 Markdown）：</strong>
          <ol class="trace-step-list">${traceHtml}</ol>
        </div>
      </div>
    `;

    turnEl.querySelectorAll("[data-jump-entity]").forEach((chip) => {
      chip.addEventListener("click", () => jumpToGraphEntityByLabel(chip.getAttribute("data-jump-entity")));
    });

    stream.appendChild(turnEl);
    stream.scrollTop = stream.scrollHeight;
  }

  async function executeSingleTestCase(idx) {
    const tc = state.testCases[idx];
    if (!tc) return;
    tc.status = "running";
    renderTestSuiteList();
    try {
      const res = await askSingleDrugAgent(tc.question, tc.expected_points || []);
      tc.result = res;
      tc.status = res.eval_passed === false ? "review" : "passed";
      appendAgentTurnToStream(tc.question, res, tc);
    } catch (err) {
      tc.status = "review";
      showToast(`用例 ${tc.id} 执行失败：${err.message}`);
    }
    renderTestSuiteList();
  }

  async function runAllTestSuite() {
    if (!canChangeWorkspace()) return;
    if (!state.liveMarkdown) {
      showToast("请先基于图谱规则生成单文件综合 Markdown");
      return;
    }
    const btn = $("runAllTestsBtn");
    btn.disabled = true;
    btn.textContent = "测试流运行中...";
    $("agentChatStream").innerHTML = "";
    for (let i = 0; i < state.testCases.length; i++) {
      await executeSingleTestCase(i);
    }
    btn.disabled = false;
    btn.textContent = "一键运行测试流";
    $("stepPill4").classList.add("done");
    showToast("单药品 Agent 自动化回归测试流执行完毕");
  }

  // ==========================================================================
  // 事件绑定与启动
  // ==========================================================================
  function bindEvents() {
    // 顶部 Tab
    ["graph", "wiki", "markdown", "agent"].forEach((t) => {
      const cap = t.charAt(0).toUpperCase() + t.slice(1);
      $("tabBtn" + cap).addEventListener("click", () => {
        if (!state.graphExtracted) {
          showToast("请先加载样例包或上传资料并执行第一步提取「类 - 实体 - 关系」");
          return;
        }
        switchTab(t);
      });
    });

    $("stepPill1").addEventListener("click", () => $("priorNotesInput").focus());
    $("stepPill2").addEventListener("click", () => state.graphExtracted && switchTab("graph"));
    $("stepPill3").addEventListener("click", () => state.mdGenerated && switchTab("markdown"));
    $("stepPill4").addEventListener("click", () => state.graphExtracted && switchTab("agent"));
    $("openGraphQaBtn").addEventListener("click", () => {
      setAgentMode("graph");
      switchTab("agent");
      $("graphQaQuestion").focus();
    });
    $("agentGraphModeBtn").addEventListener("click", () => setAgentMode("graph"));
    $("agentMarkdownModeBtn").addEventListener("click", () => setAgentMode("markdown"));
    $("graphQaForm").addEventListener("submit", runGraphQa);
    $("clearGraphQaBtn").addEventListener("click", () => resetGraphQa());
    $("clearGraphEvidenceBtn").addEventListener("click", () => {
      state.graphEvidence = null;
      $("graphEvidenceBanner").hidden = true;
      kgRenderer.draw();
    });

    // 左侧资料上传与两步按钮
    $("priorNotesInput").addEventListener("input", () => {
      $("priorCharCount").textContent = `${($("priorNotesInput").value || "").length} 字`;
    });
    $("fileUploadInput").addEventListener("change", (e) => {
      handleFilesSelected(e.target.files);
      e.target.value = "";
    });

    const dz = $("uploadDropzone");
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer && e.dataTransfer.files) handleFilesSelected(e.dataTransfer.files);
    });

    $("loadSampleBtn").addEventListener("click", () => loadSamplePack(false));
    $("emptyLoadSampleBtn").addEventListener("click", () => loadSamplePack(true));

    $("resetAllBtn").addEventListener("click", () => {
      if (!canChangeWorkspace()) return;
      applyProjectInputs({ project_context: {}, prior_notes: "", parsed_docs: [] });
      clearWorkbenchResults();
      showToast("工作台已重置");
    });

    $("openHistoryBtn").addEventListener("click", () => {
      $("historyDialog").showModal();
      renderHistory();
    });
    $("closeHistoryBtn").addEventListener("click", () => $("historyDialog").close());
    $("historyTypeFilter").addEventListener("change", renderHistory);
    $("runExtractGraphBtn").addEventListener("click", runStage1ExtractGraph);
    $("dockGenerateMdBtn").addEventListener("click", runStage2GenerateMdFromGraph);

    // 图谱治理顶栏：切换画布/三表模式 + 保存图谱规则 + 生成 MD
    $("modeCanvasBtn").addEventListener("click", () => switchGraphEditMode("canvas"));
    $("modeTableBtn").addEventListener("click", () => switchGraphEditMode("table"));
    const toggleAudit = () => {
      const dr = $("auditDetailDrawer");
      dr.hidden = !dr.hidden;
      $("expandAuditBtn").textContent = dr.hidden ? "展开质检详情" : "收起质检详情";
      if (state.graphEditMode === "canvas") requestAnimationFrame(() => kgRenderer.resizeAndDraw());
    };
    $("expandAuditBtn").addEventListener("click", toggleAudit);
    $("toggleAuditDrawerBtn").addEventListener("click", toggleAudit);
    $("saveGraphRulesBtn").addEventListener("click", () => saveGraphRules(false));
    $("generateMdFromGraphBtn").addEventListener("click", runStage2GenerateMdFromGraph);

    // 画布工具栏与右侧即时编辑器
    $("graphSearchInput").addEventListener("input", (e) => {
      state.graphSearch = e.target.value.trim();
      kgRenderer.draw();
    });
    $("graphResetViewBtn").addEventListener("click", () => {
      kgRenderer.scale = 1;
      kgRenderer.offsetX = 0;
      kgRenderer.offsetY = 0;
      kgRenderer.draw();
    });

    $("quickAddEntityCanvasBtn").addEventListener("click", () => {
      const defaultCat = (state.workingGraph.classes[0] && state.workingGraph.classes[0].code) || "PaymentRule";
      const newId = nextEntityId();
      state.workingGraph.nodes.push({
        id: newId,
        label: "新业务规则实体",
        category: state.selectedCategory !== "ALL" ? state.selectedCategory : defaultCat,
        attributes: "请填写量化比例/金额/时效阈值",
        summary: "人工新增的项目业务规则实体",
      });
      markGraphModified();
      refreshCanvasAndFilterBar(false);
      selectGraphNode(newId);
      $("inspLabelInput").focus();
      $("inspLabelInput").select();
      showToast(`已新增实体 ${newId}，请在右侧面板填写名称与属性阈值`);
    });

    $("applyNodeEditBtn").addEventListener("click", () => {
      if (!state.selectedNodeId) return;
      const ent = state.workingGraph.nodes.find((n) => n.id === state.selectedNodeId);
      if (!ent) return;
      ent.label = $("inspLabelInput").value.trim() || ent.id;
      ent.category = $("inspCategorySelect").value;
      ent.attributes = $("inspAttrInput").value.trim();
      ent.summary = $("inspSummaryInput").value.trim();
      ent.source_ref = $("inspSourceRefInput").value.trim();
      ent.verify_status = $("inspVerifyStatusSelect").value;
      markGraphModified();
      refreshCanvasAndFilterBar(false);
      selectGraphNode(ent.id);
      showToast(`已更新实体「${ent.label}」，请记得点击「保存调整后的图谱规则」`);
    });

    $("deleteSelectedNodeBtn").addEventListener("click", () => {
      if (!state.selectedNodeId) return;
      const targetId = state.selectedNodeId;
      const ent = state.workingGraph.nodes.find((n) => n.id === targetId);
      state.workingGraph.nodes = state.workingGraph.nodes.filter((n) => n.id !== targetId);
      state.workingGraph.edges = state.workingGraph.edges.filter(
        (e) => e.source !== targetId && e.target !== targetId
      );
      markGraphModified();
      refreshAllGraphViews(false);
      showToast(`已删除实体「${ent ? ent.label : targetId}」及其连线`);
    });

    $("toggleQuickEdgeFormBtn").addEventListener("click", () => {
      $("quickEdgeForm").hidden = !$("quickEdgeForm").hidden;
    });
    $("cancelQuickEdgeBtn").addEventListener("click", () => {
      $("quickEdgeForm").hidden = true;
    });
    $("addQuickEdgeBtn").addEventListener("click", () => {
      if (!state.selectedNodeId) return;
      const dir = $("quickEdgeDirSelect").value;
      const rel = $("quickEdgeRelInput").value.trim() || "关联约束";
      const peerId = $("quickEdgePeerSelect").value;
      const cond = $("quickEdgeCondInput").value.trim() || "默认适用";
      if (!peerId) {
        showToast("请先至少拥有 2 个实体再添加关系边");
        return;
      }
      state.workingGraph.edges.push({
        id: nextRelationId(),
        source: dir === "out" ? state.selectedNodeId : peerId,
        relation: rel,
        target: dir === "out" ? peerId : state.selectedNodeId,
        condition: cond,
        source_ref: "人工校准规则",
      });
      $("quickEdgeRelInput").value = "";
      $("quickEdgeCondInput").value = "";
      $("quickEdgeForm").hidden = true;
      markGraphModified();
      refreshCanvasAndFilterBar(false);
      renderInspectorRelations(state.selectedNodeId);
      showToast("已新增语义关系三元组");
    });

    // 结构化四子表事件
    ["classes", "entities", "relations", "meta"].forEach((s) => {
      const cap = s.charAt(0).toUpperCase() + s.slice(1);
      $("stab" + cap).addEventListener("click", () => switchSchemaSubtab(s));
    });

    $("addClassRowBtn").addEventListener("click", () => {
      const idx = state.workingGraph.classes.length + 1;
      state.workingGraph.classes.push({
        code: `CustomClass${idx}`,
        name: `自定义业务类${idx}`,
        description: "请描述该类涵盖的实体与业务规则边界",
        color: PALETTE_ROTATION[(idx - 1) % PALETTE_ROTATION.length],
      });
      markGraphModified();
      renderClassesTable();
      renderEntityFilterDropdown();
      showToast("已新增本体类，可直接点击单元格修改编码与名称");
    });

    $("entityTableClassFilter").addEventListener("change", (e) => {
      state.entityTableClassFilter = e.target.value;
      renderEntitiesTable();
    });
    $("entityTableSearch").addEventListener("input", (e) => {
      state.entityTableSearch = e.target.value.trim();
      renderEntitiesTable();
    });

    $("addEntityRowBtn").addEventListener("click", () => {
      const cat =
        state.entityTableClassFilter !== "ALL"
          ? state.entityTableClassFilter
          : (state.workingGraph.classes[0] && state.workingGraph.classes[0].code) || "PaymentRule";
      const nid = nextEntityId();
      state.workingGraph.nodes.unshift({
        id: nid,
        label: "新业务实体",
        category: cat,
        attributes: "填写关键数值/阈值",
        summary: "人工补充的业务规则实体",
      });
      markGraphModified();
      renderEntitiesTable();
      renderClassesTable();
      showToast(`已在表头新增实体 ${nid}`);
    });

    $("addRelationRowBtn").addEventListener("click", () => {
      if (state.workingGraph.nodes.length < 2) {
        showToast("至少需要 2 个实体才能创建关系规则");
        return;
      }
      const rid = nextRelationId();
      state.workingGraph.edges.unshift({
        id: rid,
        source: state.workingGraph.nodes[0].id,
        relation: "触发约束",
        target: state.workingGraph.nodes[1].id,
        condition: "填写触发条件或数值阈值",
        source_ref: "人工校准规则",
      });
      markGraphModified();
      renderRelationsTable();
      showToast(`已在表头新增关系规则 ${rid}`);
    });

    [
      "metaEditProjectName",
      "metaEditBrandName",
      "metaEditGenericName",
      "metaEditSpec",
      "metaEditPrice",
      "metaEditModel",
      "metaEditPeriod",
      "metaEditIndication",
      "metaEditSummary",
    ].forEach((id) => {
      $(id).addEventListener("change", () => {
        collectMetaEditorFields();
        refreshMetaStrip();
        markGraphModified();
      });
    });

    // Markdown 编辑与导出
    $("comprehensiveMdEditor").addEventListener("input", (e) => {
      syncMarkdownEditorAndStats(e.target.value, true);
    });
    $("saveMdHistoryBtn").addEventListener("click", async () => {
      if (!state.liveMarkdown.trim()) {
        showToast("请输入知识库正文后再存入历史");
        return;
      }
      const { inputs, graph, engine, warning } = state.knowledgeSource;
      const knowledge = {
        comprehensive_markdown: state.liveMarkdown,
        wiki_sections: state.wikiSections,
        test_suite: state.testCases.map(({ status, result, ...test }) => test),
        engine,
        warning,
      };
      const button = $("saveMdHistoryBtn");
      button.disabled = true;
      try {
        if (await saveHistory("knowledge", { inputs, graph, knowledge }, "Markdown 知识库（手动保存）")) {
          showToast("当前 Markdown 已存入历史");
        }
      } finally {
        button.disabled = false;
      }
    });
    $("copyMdBtn").addEventListener("click", copyComprehensiveMarkdown);
    $("copyMdQuickBtn").addEventListener("click", copyComprehensiveMarkdown);
    $("downloadMdBtn").addEventListener("click", downloadComprehensiveMarkdown);
    $("downloadMdQuickBtn").addEventListener("click", downloadComprehensiveMarkdown);

    // Agent 测试流与问答沙盒
    $("runAllTestsBtn").addEventListener("click", runAllTestSuite);
    $("addCustomCaseBtn").addEventListener("click", () => {
      $("addCaseForm").hidden = !$("addCaseForm").hidden;
    });
    $("cancelAddCaseBtn").addEventListener("click", () => {
      $("addCaseForm").hidden = true;
    });
    $("saveCustomCaseBtn").addEventListener("click", () => {
      const q = $("newCaseQuestion").value.trim();
      if (!q) {
        showToast("请输入测试问题");
        return;
      }
      const pts = $("newCasePoints")
        .value.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      state.testCases.unshift({
        id: `TC0${state.testCases.length + 1}`,
        category: $("newCaseCategory").value.trim() || "规则校准验证",
        persona: $("newCasePersona").value.trim() || "测试员",
        question: q,
        expected_points: pts,
        status: "idle",
        result: null,
      });
      $("newCaseQuestion").value = "";
      $("newCasePoints").value = "";
      $("addCaseForm").hidden = true;
      renderTestSuiteList();
      showToast("已加入测试流");
    });

    $("clearChatBtn").addEventListener("click", () => {
      $("agentChatStream").innerHTML = `<div class="chat-empty-hint">对话记录已清空，可随时输入问题检验当前综合 Markdown 知识库。</div>`;
    });

    $("agentChatForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!canChangeWorkspace()) return;
      if (!state.liveMarkdown) {
        showToast("请先基于图谱规则生成单文件综合 Markdown");
        return;
      }
      const input = $("agentQuestionInput");
      const q = input.value.trim();
      if (!q) return;
      input.value = "";
      const btn = $("sendAgentQuestionBtn");
      btn.disabled = true;
      btn.textContent = "推理中...";
      try {
        const res = await askSingleDrugAgent(q);
        appendAgentTurnToStream(q, res);
      } catch (err) {
        showToast(`问答异常：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = "发送验证";
      }
    });

    // 模型配置弹窗
    $("openConfigBtn").addEventListener("click", () => {
      const c = state.llmConfig;
      $("backendApiBaseInput").value = c.backend_base || "";
      $("llmModeSelect").value = c.mode || "auto";
      $("llmProviderSelect").value = c.provider || "openai_compatible";
      $("llmBaseUrlInput").value = c.base_url || "";
      $("llmModelInput").value = c.model || "";
      $("llmApiKeyInput").value = c.api_key || "";
      $("customLlmFields").hidden = $("llmModeSelect").value === "local_only";
      $("configModal").hidden = false;
    });
    $("llmModeSelect").addEventListener("change", (e) => {
      $("customLlmFields").hidden = e.target.value === "local_only";
    });
    $("llmPresetSelect").addEventListener("change", (e) => {
      const v = e.target.value;
      if (v === "deepseek") {
        $("llmProviderSelect").value = "openai_compatible";
        $("llmBaseUrlInput").value = "https://api.deepseek.com/v1";
        $("llmModelInput").value = "deepseek-chat";
      } else if (v === "qwen") {
        $("llmProviderSelect").value = "openai_compatible";
        $("llmBaseUrlInput").value = "https://dashscope.aliyuncs.com/compatible-mode/v1";
        $("llmModelInput").value = "qwen-plus";
      } else if (v === "openai") {
        $("llmProviderSelect").value = "openai_compatible";
        $("llmBaseUrlInput").value = "https://api.openai.com/v1";
        $("llmModelInput").value = "gpt-4o-mini";
      } else if (v === "gemini") {
        $("llmProviderSelect").value = "gemini_native";
        $("llmBaseUrlInput").value = "https://generativelanguage.googleapis.com";
        $("llmModelInput").value = "gemini-2.5-flash";
      }
    });
    const closeCfg = () => ($("configModal").hidden = true);
    $("closeConfigModalBtn").addEventListener("click", closeCfg);
    $("cancelConfigBtn").addEventListener("click", closeCfg);
    $("saveConfigBtn").addEventListener("click", () => {
      saveLlmConfig({
        backend_base: $("backendApiBaseInput").value.trim(),
        mode: $("llmModeSelect").value,
        provider: $("llmProviderSelect").value,
        base_url: $("llmBaseUrlInput").value.trim(),
        model: $("llmModelInput").value.trim(),
        api_key: $("llmApiKeyInput").value.trim(),
      });
      closeCfg();
      checkServerHealth();
      showToast("引擎与后端地址配置已保存");
    });

    $("closeDocPreviewBtn").addEventListener("click", () => {
      $("docPreviewModal").hidden = true;
    });
  }

  kgRenderer.init();
  bindEvents();
  checkServerHealth();
})();
