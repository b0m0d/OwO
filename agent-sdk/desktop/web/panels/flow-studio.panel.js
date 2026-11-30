// Flow Studio：ComfyUI 式节点画布（M3 v1）。
// - 节点端口完全自定义（名字+类型）；kind 决定运行器（input 产值 / model 调模型 / code 跑 Python / output 收工件）
// - 画布：拖空白平移、滚轮缩放、拖输出点→输入点连线（类型相容即时校验）、拖节点头移动
// - 保存：POST /flows（版本服务端自增）；运行：POST /flows/{id}/run → run 级 SSE 实时亮灯
// - IIFE 注册 window.OwoPanels["flow-studio"]；helpers 缺省时走 OwoApi。
(function () {
  'use strict';
  var win = typeof window !== 'undefined' ? window : globalThis;
  win.OwoPanels = win.OwoPanels || {};

  var KIND_LABEL = { input: '输入', model: '模型', code: '代码', output: '输出' };
  var KIND_BADGE = {
    input: 'fs-badge-input',
    model: 'fs-badge-model',
    code: 'fs-badge-code',
    output: 'fs-badge-output'
  };
  var STATE_LABEL = { pending: '待运行', running: '运行中', succeeded: '成功', failed: '失败', skipped: '跳过' };
  var NEW_FLOW_PORTS = {
    input: { inputs: [], outputs: [{ name: 'value', type: 'text' }] },
    model: { inputs: [{ name: 'input', type: 'text' }], outputs: [{ name: 'result', type: 'json' }] },
    code: { inputs: [{ name: 'input', type: 'json' }], outputs: [{ name: 'result', type: 'json' }] },
    output: { inputs: [{ name: 'content', type: 'json' }], outputs: [] }
  };

  var rootEl = null, H = {}, S = null, scopes = Object.create(null), generation = 0;
  var listRequest = 0, saveToken = 0, runToken = 0, streamController = null;

  function $(id) { return rootEl && rootEl.querySelector('#' + id); }
  function alive(owner, state) { return !!rootEl && owner === generation && state === S; }
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function errorText(e) { return H.friendlyError ? H.friendlyError(e) : String(e && (e.message || e.error) || e || '请求失败'); }
  function apiGet(path) {
    return H.get ? H.get(path) : win.OwoApi.stream(path).then(read);
  }
  function apiPost(path, body) {
    return H.post ? H.post(path, body) : win.OwoApi.stream(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(read);
  }
  function read(response) { return response.json().then(function (data) { if (!response.ok) throw data; return data; }); }

  // ---------------------------------------------------------------------------
  // 视图骨架
  // ---------------------------------------------------------------------------
  function nav() {
    return '<section data-panel="flow-studio" data-layout="custom" class="fs-root">' +
      '<div class="fs-toolbar">' +
        '<div class="fs-flow-bar">' +
          '<div class="fs-picker">' +
            '<label class="fs-label" for="fs-flow-select">工作流</label>' +
            '<select id="fs-flow-select"></select>' +
            '<button type="button" id="fs-new">新建</button>' +
          '</div>' +
          '<div class="fs-meta">' +
            '<label class="fs-field" for="fs-flow-name">名称<input id="fs-flow-name" spellcheck="false"></label>' +
            '<label class="fs-field" for="fs-flow-id">ID<input id="fs-flow-id" class="panel-mono" spellcheck="false"></label>' +
          '</div>' +
          '<div class="fs-actions">' +
            '<button type="button" id="fs-save" data-core-action>保存</button>' +
            '<button type="button" id="fs-run" class="primary" data-core-action>运行</button>' +
          '</div>' +
        '</div>' +
        '<div class="fs-node-bar">' +
          '<div class="fs-palette" role="group" aria-label="添加节点">' +
            '<span class="fs-label">添加节点</span>' +
            '<button type="button" class="fs-badge-input" data-add="input"><span>+ 输入</span></button>' +
            '<button type="button" class="fs-badge-model" data-add="model"><span>+ 模型</span></button>' +
            '<button type="button" class="fs-badge-code" data-add="code"><span>+ 代码</span></button>' +
            '<button type="button" class="fs-badge-output" data-add="output"><span>+ 输出</span></button>' +
          '</div>' +
          '<span id="fs-status" class="fs-status" role="status" aria-live="polite"></span>' +
        '</div>' +
      '</div>' +
      '<div class="fs-body">' +
        '<div class="fs-canvas" id="fs-canvas">' +
          '<div class="fs-world" id="fs-world">' +
            '<svg class="fs-wires" id="fs-wires" width="6000" height="6000" viewBox="0 0 6000 6000" aria-hidden="true"></svg>' +
            '<div id="fs-nodes"></div>' +
          '</div>' +
          '<div class="fs-canvas-empty" id="fs-canvas-empty"><strong>画布还没有节点</strong><p></p></div>' +
          '<div class="fs-hint">拖空白平移 · 滚轮缩放 · 从输出点拖到输入点连线 · 点击节点编辑 · 点击连线删除</div>' +
        '</div>' +
        '<aside class="fs-inspector" id="fs-inspector" aria-label="节点编辑"></aside>' +
      '</div>' +
      '<div class="fs-log" id="fs-log" role="log" aria-label="运行事件"></div>' +
    '</section>';
  }

  // ---------------------------------------------------------------------------
  // 状态与工具
  // ---------------------------------------------------------------------------
  function newScope() {
    return {
      flows: [], flowId: '',
      doc: { flow_id: '', name: '新流', version: 0, nodes: [], edges: [] },
      view: { x: 60, y: 40, s: 1 },
      selected: '', runStates: Object.create(null), runId: ''
    };
  }
  function findNode(id) { return S.doc.nodes.filter(function (n) { return n.id === id; })[0] || null; }
  function nextNodeId(kind) {
    var index = 1;
    while (findNode(kind + '-' + index)) index += 1;
    return kind + '-' + index;
  }
  function nodeState(id) { return S.runStates[id] || (S.runId ? 'pending' : ''); }
  function status(value, bad) {
    var el = $('fs-status'); if (!el) return;
    el.textContent = value;
    el.classList.toggle('fs-status-error', !!bad);
  }
  function logLine(event, text) {
    var el = $('fs-log'); if (!el) return;
    var row = document.createElement('div');
    row.className = 'fs-log-row fs-log-' + esc(event);
    row.innerHTML = '<time>' + new Date().toLocaleTimeString() + '</time><strong>' + esc(event) + '</strong><span>' + esc(text) + '</span>';
    el.appendChild(row);
    while (el.children.length > 200) el.removeChild(el.firstElementChild);
    el.scrollTop = el.scrollHeight;
  }

  // 本地校验（服务端仍是权威；这里只做即时反馈，与服务端规则一一对应）。
  function localValidate() {
    var doc = S.doc, errors = [];
    if (!doc.flow_id.trim()) errors.push('flow_id 不能为空');
    if (!doc.name.trim()) errors.push('流名称不能为空');
    var ids = {};
    doc.nodes.forEach(function (n) {
      if (!n.id.trim()) errors.push('存在空节点 id');
      else if (ids[n.id]) errors.push('节点 id 重复：' + n.id);
      ids[n.id] = true;
      var seen = {};
      n.inputs.concat(n.outputs).forEach(function (p) {
        if (!p.name.trim()) errors.push('节点 ' + n.id + ' 存在空端口名');
        if (seen[p.name + ':' + p.side]) errors.push('节点 ' + n.id + ' 端口「' + p.name + '」重复');
        seen[p.name + ':' + p.side] = true;
        if (!p.type.trim()) errors.push('节点 ' + n.id + ' 端口「' + p.name + '」缺类型');
      });
      if (n.kind === 'input' && n.inputs.length) errors.push('input 节点 ' + n.id + ' 不应有输入端口');
      if (n.kind === 'input' && !n.outputs.length) errors.push('input 节点 ' + n.id + ' 至少一个输出端口');
      if (n.kind === 'output' && n.outputs.length) errors.push('output 节点 ' + n.id + ' 不应有输出端口');
      if (n.kind === 'output' && !n.inputs.length) errors.push('output 节点 ' + n.id + ' 至少一个输入端口');
      if ((n.kind === 'model' || n.kind === 'code') && !n.outputs.length) errors.push(n.kind + ' 节点 ' + n.id + ' 至少一个输出端口');
    });
    var writers = {};
    doc.edges.forEach(function (e) {
      var label = '连线 ' + e.from + ':' + e.from_port + ' → ' + e.to + ':' + e.to_port;
      if (e.from === e.to) errors.push(label + ' 是自环');
      var fromNode = findNode(e.from), toNode = findNode(e.to);
      if (!fromNode || !toNode) { errors.push(label + ' 端点节点不存在'); return; }
      var outPort = fromNode.outputs.filter(function (p) { return p.name === e.from_port; })[0];
      var inPort = toNode.inputs.filter(function (p) { return p.name === e.to_port; })[0];
      if (!outPort || !inPort) { errors.push(label + ' 端口不存在'); return; }
      if (inPort.type !== 'any' && outPort.type !== inPort.type) errors.push(label + ' 类型不相容：' + outPort.type + ' → ' + inPort.type);
      if (writers[e.to + '/' + e.to_port]) errors.push(label + ' 目标端口已有写入（输入端口单写）');
      writers[e.to + '/' + e.to_port] = true;
    });
    doc.nodes.forEach(function (n) {
      n.inputs.forEach(function (p) {
        var wired = doc.edges.some(function (e) { return e.to === n.id && e.to_port === p.name; });
        if (!wired) errors.push('节点 ' + n.id + ' 输入端口「' + p.name + '」没有连线');
      });
    });
    // 无环：Kahn
    var indegree = {}; doc.nodes.forEach(function (n) { indegree[n.id] = 0; });
    doc.edges.forEach(function (e) { if (indegree[e.to] != null) indegree[e.to] += 1; });
    var removed = 0, progressed = true;
    while (progressed && removed < doc.nodes.length) {
      progressed = false;
      doc.nodes.forEach(function (n) {
        if (indegree[n.id] === 0) {
          indegree[n.id] = -1; removed += 1; progressed = true;
          doc.edges.forEach(function (e) { if (e.from === n.id && indegree[e.to] > 0) indegree[e.to] -= 1; });
        }
      });
    }
    if (removed < doc.nodes.length) errors.push('流中存在环：请打断依赖回路');
    return errors;
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------
  function applyView() {
    var world = $('fs-world'); if (!world) return;
    world.style.transform = 'translate(' + S.view.x + 'px,' + S.view.y + 'px) scale(' + S.view.s + ')';
  }

  function portRows(node, side) {
    var list = side === 'in' ? node.inputs : node.outputs;
    return list.map(function (p) {
      return '<div class="fs-port fs-' + side + '" data-port="' + esc(p.name) + '" title="类型 ' + esc(p.type) + '">' +
        (side === 'in' ? '<i class="fs-dot"></i><span>' + esc(p.name) + '</span><em>' + esc(p.type) + '</em>'
                       : '<span>' + esc(p.name) + '</span><em>' + esc(p.type) + '</em><i class="fs-dot"></i>') +
      '</div>';
    }).join('') || '<div class="fs-port-empty">（无）</div>';
  }

  function renderNodes() {
    var holder = $('fs-nodes'); if (!holder) return;
    holder.innerHTML = S.doc.nodes.map(function (n) {
      var pos = n.position || [0, 0];
      var state = nodeState(n.id);
      return '<div class="fs-node ' + (KIND_BADGE[n.kind] || '') + (state ? ' fs-state-' + state : '') +
        (S.selected === n.id ? ' fs-selected' : '') + '" data-id="' + esc(n.id) + '" style="left:' + pos[0] + 'px;top:' + pos[1] + 'px">' +
        '<div class="fs-node-head"><span class="fs-kind-badge">' + esc(KIND_LABEL[n.kind] || n.kind) + '</span><b>' + esc(n.title || n.id) + '</b><i class="fs-state-dot" title="' + esc(STATE_LABEL[state] || '') + '"></i></div>' +
        '<div class="fs-ports fs-ports-in" data-side="in">' + portRows(n, 'in') + '</div>' +
        '<div class="fs-ports fs-ports-out" data-side="out">' + portRows(n, 'out') + '</div>' +
      '</div>';
    }).join('');
    var empty = $('fs-canvas-empty');
    if (empty) {
      empty.hidden = S.doc.nodes.length > 0;
      if (!empty.hidden) empty.querySelector('p').textContent = S.doc.flow_id
        ? '从上方添加输入、模型、代码或输出节点。'
        : '新建一个工作流，或从上方选择已保存的流程。';
    }
  }

  function dotCenterWorld(nodeId, side, port) {
    var nodes = $('fs-nodes'), world = $('fs-world'); if (!nodes || !world) return null;
    var nodeEl = nodes.querySelector('.fs-node[data-id="' + cssEscape(nodeId) + '"]');
    if (!nodeEl) return null;
    var dot = nodeEl.querySelector('.fs-' + side + '[data-port="' + cssEscape(port) + '"] .fs-dot');
    if (!dot) return null;
    var dr = dot.getBoundingClientRect(), wr = world.getBoundingClientRect();
    return {
      x: (dr.left + dr.width / 2 - wr.left) / S.view.s,
      y: (dr.top + dr.height / 2 - wr.top) / S.view.s
    };
  }
  function cssEscape(value) {
    return (window.CSS && CSS.escape) ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function renderWires() {
    var svg = $('fs-wires'); if (!svg) return;
    var inner = '<defs><marker id="fs-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 Z" fill="var(--fs-wire,#85B7EB)"/></marker></defs>';
    S.doc.edges.forEach(function (e) {
      var a = dotCenterWorld(e.from, 'out', e.from_port);
      var b = dotCenterWorld(e.to, 'in', e.to_port);
      if (!a || !b) return;
      var mid = Math.max(40, Math.abs(b.x - a.x) / 2);
      inner += '<g class="fs-wire" data-from="' + esc(e.from) + '" data-from-port="' + esc(e.from_port) + '" data-to="' + esc(e.to) + '" data-to-port="' + esc(e.to_port) + '">' +
        '<path class="fs-wire-hit" d="' + wirePath(a, b, mid) + '"></path>' +
        '<path class="fs-wire-line" d="' + wirePath(a, b, mid) + '" marker-end="url(#fs-arrow)"></path></g>';
    });
    svg.innerHTML = inner;
  }
  function wirePath(a, b, mid) {
    return 'M ' + a.x + ' ' + a.y + ' C ' + (a.x + mid) + ' ' + a.y + ', ' + (b.x - mid) + ' ' + b.y + ', ' + b.x + ' ' + b.y;
  }

  function renderInspector() {
    var box = $('fs-inspector'); if (!box) return;
    var node = findNode(S.selected);
    if (!node) {
      box.innerHTML = '<div class="fs-insp-empty"><strong>节点设置</strong><p>选择画布中的节点，编辑它的参数和端口。</p></div>';
      return;
    }
    var paramsText = (function () {
      try { return JSON.stringify(node.params == null ? {} : node.params, null, 2); }
      catch (e) { return '{}'; }
    })();

    // 结构化编辑区（按 kind）：input 给逐端口值编辑器（含图片上传），model 给提示词，
    // code 给源码与超时；params JSON 保留为高级视图，双向同步。
    function valueEditorFor(port) {
      var current = ((node.params || {}).values || {})[port.name] || null;
      var currentType = current && current.type;
      var editor;
      if (port.type === 'image' || currentType === 'image') {
        var bytes = current && current.data_b64 ? (current.data_b64.length * 3 / 4) : 0;
        var sizeText = bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB'
          : bytes >= 1024 ? Math.round(bytes / 1024) + ' KB'
          : Math.round(bytes) + ' B';
        editor =
          '<div class="fs-val-current">' + (current && current.data_b64 ? esc(current.mime || 'image') + ' · ' + sizeText + ' 已载入' : '尚未选择图片') + '</div>' +
          '<input type="file" accept="image/*" class="fs-val-image" data-port="' + esc(port.name) + '">';
      } else if (port.type === 'text' || currentType === 'text') {
        editor = '<input class="fs-val-text" data-port="' + esc(port.name) + '" value="' +
          esc(current && current.text != null ? current.text : '') + '" spellcheck="false">';
      } else {
        var jsonText = current && current.json != null ? JSON.stringify(current.json, null, 2) : '';
        editor = '<textarea class="fs-val-json panel-mono" data-port="' + esc(port.name) + '" rows="4" spellcheck="false">' + esc(jsonText) + '</textarea>';
      }
      return '<div class="fs-val-edit" data-port="' + esc(port.name) + '">' +
        '<label class="fs-val-label">' + esc(port.name) + ' <em>' + esc(port.type) + '</em></label>' + editor + '</div>';
    }
    var structured = '';
    if (node.kind === 'input') {
      structured = '<label class="fs-label">输出端口值（结构化）</label>' +
        (node.outputs.map(valueEditorFor).join('') || '<p class="sub">先声明输出端口。</p>');
    } else if (node.kind === 'model') {
      structured = '<label class="fs-label">模型提示词 prompt（输出端口契约会自动附加）</label>' +
        '<textarea id="fsi-prompt" rows="4" spellcheck="false">' +
        esc((node.params || {}).prompt != null ? String(node.params.prompt) : '') + '</textarea>';
    } else if (node.kind === 'code') {
      var timeout = (node.params || {}).timeout_secs;
      structured = '<label class="fs-label">Python 源码 source（stdin=输入 JSON，stdout={"outputs":{端口:值}}）</label>' +
        '<textarea id="fsi-source" rows="9" spellcheck="false">' +
        esc((node.params || {}).source != null ? String(node.params.source) : '') + '</textarea>' +
        '<label class="fs-label">超时（秒，1–300）</label>' +
        '<input id="fsi-timeout" type="number" min="1" max="300" value="' + esc(timeout != null ? String(timeout) : '60') + '">';
    } else if (node.kind === 'output') {
      structured = '<p class="sub">工件将落盘到运行目录 outputs/（image 解码为二进制、json 美化、text 原样）。</p>';
    }

    box.innerHTML =
      '<div class="fs-insp-head"><span class="fs-kind-badge ' + (KIND_BADGE[node.kind] || '') + '">' + esc(KIND_LABEL[node.kind] || node.kind) + '</span><code class="panel-mono">' + esc(node.id) + '</code></div>' +
      '<label class="fs-label">标题</label><input id="fsi-title" value="' + esc(node.title || '') + '" spellcheck="false">' +
      structured +
      '<details class="fs-params-details"><summary>参数 params（JSON · 高级视图）</summary>' +
      '<textarea id="fsi-params" rows="8" spellcheck="false" class="panel-mono">' + esc(paramsText) + '</textarea>' +
      '<p class="fs-params-hint" id="fsi-params-hint"></p></details>' +
      '<label class="fs-label">输入端口</label>' + portEditorRows(node, 'in') + '<button type="button" class="fs-port-add" data-side="in">+ 添加输入端口</button>' +
      '<label class="fs-label">输出端口</label>' + portEditorRows(node, 'out') + '<button type="button" class="fs-port-add" data-side="out">+ 添加输出端口</button>' +
      '<button type="button" id="fsi-delete" class="fs-danger">删除节点</button>';

    function portEditorRows(n, side) {
      var list = side === 'in' ? n.inputs : n.outputs;
      return list.map(function (p, index) {
        return '<div class="fs-port-edit" data-side="' + side + '" data-index="' + index + '">' +
          '<input class="fs-port-name" value="' + esc(p.name) + '" placeholder="端口名" spellcheck="false">' +
          '<input class="fs-port-type" value="' + esc(p.type) + '" placeholder="类型" spellcheck="false">' +
          '<button type="button" class="fs-port-del" title="删除端口">✕</button></div>';
      }).join('') || '<div class="fs-port-empty">（无）</div>';
    }
  }

  function renderFlowMeta() {
    var idInput = $('fs-flow-id'), nameInput = $('fs-flow-name');
    if (idInput) idInput.value = S.doc.flow_id || '';
    if (nameInput) nameInput.value = S.doc.name || '';
  }

  function renderFlowSelect() {
    var select = $('fs-flow-select'); if (!select) return;
    select.innerHTML = '<option value="">— 选择流 —</option>' + S.flows.map(function (f) {
      var id = f.flow_id, label = f.name + ' (' + id + ' · v' + f.version + ' · ' + f.nodes + '节点)';
      return '<option value="' + esc(id) + '"' + (S.flowId === id ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
  }

  function renderAll() { renderFlowMeta(); renderFlowSelect(); renderNodes(); renderWires(); renderInspector(); applyView(); }
  function refreshWires() { renderWires(); }

  // ---------------------------------------------------------------------------
  // 文档操作
  // ---------------------------------------------------------------------------
  function mutateDoc(fn) {
    fn(S.doc);
    var errors = localValidate();
    status(errors.length ? '待修复 ' + errors.length + ' 项（本地即时校验）' : (S.runId ? '运行中' : '结构有效'), !!errors.length);
    renderNodes(); renderWires(); renderInspector();
  }

  function addNode(kind) {
    mutateDoc(function (doc) {
      var canvas = $('fs-canvas');
      var scale = S.view.s;
      var originX = (28 - S.view.x) / scale;
      var originY = (28 - S.view.y) / scale;
      var columnWidth = 242;
      var columns = Math.max(1, Math.floor(((canvas ? canvas.clientWidth : 0) - 24) / scale / columnWidth));
      var rowHeight = 104;
      var holder = $('fs-nodes');
      var occupied = doc.nodes.map(function (node) {
        var card = holder.querySelector('.fs-node[data-id="' + cssEscape(node.id) + '"]');
        var pos = node.position || [0, 0];
        var height = card ? card.offsetHeight : 80;
        rowHeight = Math.max(rowHeight, height + 26);
        return { x: pos[0], y: pos[1], height: height };
      });
      var slot = 0, worldX, worldY;
      do {
        worldX = originX + (slot % columns) * columnWidth;
        worldY = originY + Math.floor(slot / columns) * rowHeight;
        slot += 1;
      } while (occupied.some(function (node) {
        return Math.abs(worldX - node.x) < columnWidth - 10 &&
          worldY < node.y + node.height + 16 && worldY + 98 > node.y;
      }));
      var ports = NEW_FLOW_PORTS[kind] || NEW_FLOW_PORTS.code;
      var params = kind === 'input' ? { values: { value: { type: 'text', text: '输入内容' } } }
        : kind === 'model' ? { prompt: '处理输入，按输出端口契约返回 JSON。' }
        : kind === 'code' ? { source: 'import json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps({ "outputs": { "result": { "type": "json", "json": data["inputs"] } } }))' }
        : {};
      var node = {
        id: nextNodeId(kind), kind: kind, title: null, inputs: ports.inputs.map(clonePort),
        outputs: ports.outputs.map(clonePort), params: params, position: [Math.round(worldX), Math.round(worldY)]
      };
      doc.nodes.push(node);
      S.selected = node.id;
    });
  }
  function clonePort(p) { return { name: p.name, type: p.type }; }

  function removeNode(id) {
    mutateDoc(function (doc) {
      doc.nodes = doc.nodes.filter(function (n) { return n.id !== id; });
      doc.edges = doc.edges.filter(function (e) { return e.from !== id && e.to !== id; });
      if (S.selected === id) S.selected = '';
    });
  }

  function removeEdge(edge) {
    mutateDoc(function (doc) {
      doc.edges = doc.edges.filter(function (e) {
        return !(e.from === edge.from && e.from_port === edge.from_port && e.to === edge.to && e.to_port === edge.to_port);
      });
    });
  }

  function addEdge(from, fromPort, to, toPort) {
    var fromNode = findNode(from), toNode = findNode(to);
    if (!fromNode || !toNode) return false;
    var outPort = fromNode.outputs.filter(function (p) { return p.name === fromPort; })[0];
    var inPort = toNode.inputs.filter(function (p) { return p.name === toPort; })[0];
    if (!outPort || !inPort) return false;
    if (from === to) { status('同一节点不能自连', true); return false; }
    if (inPort.type !== 'any' && outPort.type !== inPort.type) {
      status('类型不相容：' + outPort.type + ' → ' + inPort.type + '（可用显式代码节点转换）', true);
      return false;
    }
    var exists = S.doc.edges.some(function (e) { return e.to === to && e.to_port === toPort; });
    if (exists) { status('输入端口「' + toPort + '」已有连线（单写）', true); return false; }
    mutateDoc(function (doc) {
      doc.edges.push({ from: from, from_port: fromPort, to: to, to_port: toPort });
    });
    status('已连线 ' + from + ':' + fromPort + ' → ' + to + ':' + toPort);
    return true;
  }

  // ---------------------------------------------------------------------------
  // 服务端交互
  // ---------------------------------------------------------------------------
  function loadFlows() {
    var owner = generation, state = S, request = ++listRequest;
    return apiGet('/flows').then(function (data) {
      if (!alive(owner, state) || request !== listRequest) return;
      if (!data || !Array.isArray(data.flows)) throw new Error('流列表响应不完整');
      S.flows = data.flows;
      (data.broken || []).forEach(function (b) { logLine('broken', b.file + '：' + b.error); });
      renderFlowSelect();
    }).catch(function (e) {
      if (alive(owner, state) && request === listRequest) status('流列表读取失败：' + errorText(e), true);
    });
  }

  function selectFlow(id) {
    S.flowId = id;
    if (!id) { status('新建或选择一个流'); return Promise.resolve(); }
    status('读取流 ' + id + ' …');
    return apiGet('/flows/' + encodeURIComponent(id)).then(function (data) {
      if (!data || !data.flow || !Array.isArray(data.flow.nodes)) throw new Error('流文档响应不完整');
      S.doc = data.flow;
      S.selected = ''; S.runId = ''; S.runStates = Object.create(null);
      status(data.valid ? '已载入 v' + data.flow.version + '（结构有效）' : '已载入，但结构校验未通过', !data.valid);
      renderAll();
      var errors = localValidate();
      if (errors.length) errors.slice(0, 5).forEach(function (e) { logLine('validate', e); });
    }).catch(function (e) { status('读取失败：' + errorText(e), true); });
  }

  function saveFlow() {
    var owner = generation, state = S, token = ++saveToken;
    S.doc.flow_id = ($('fs-flow-id').value || '').trim();
    S.doc.name = ($('fs-flow-name').value || '').trim();
    var errors = localValidate();
    if (errors.length) {
      status('保存前先修复 ' + errors.length + ' 项问题', true);
      errors.slice(0, 6).forEach(function (e) { logLine('validate', e); });
      return Promise.resolve();
    }
    var body = {
      flow_id: S.doc.flow_id, name: S.doc.name,
      nodes: S.doc.nodes.map(function (n) {
        return { id: n.id, kind: n.kind, title: n.title || undefined, inputs: n.inputs, outputs: n.outputs, params: n.params, position: n.position || [0, 0] };
      }),
      edges: S.doc.edges
    };
    busyButton('fs-save', true, '保存中…');
    return apiPost('/flows', body).then(function (data) {
      if (!alive(owner, state) || token !== saveToken) return;
      if (!data || !data.ok) throw new Error('保存响应不完整');
      S.doc.version = data.version; S.flowId = data.flow_id;
      status('已保存 v' + data.version + '（' + S.doc.nodes.length + ' 节点 / ' + S.doc.edges.length + ' 连线）');
      logLine('save', '保存为 v' + data.version);
      return loadFlows();
    }).catch(function (e) {
      if (alive(owner, state) && token === saveToken) {
        var detail = e && e.errors && e.errors.length ? e.errors.join('；') : errorText(e);
        status('保存被拒：' + detail, true);
        logLine('save-reject', detail);
      }
    }).finally(function () { if (alive(owner, state)) busyButton('fs-save', false, '保存'); });
  }

  function runFlow() {
    var owner = generation, state = S, token = ++runToken;
    var doRun = function () {
      busyButton('fs-run', true, '启动中…');
      return apiPost('/flows/' + encodeURIComponent(S.flowId) + '/run', {}).then(function (data) {
        if (!alive(owner, state) || token !== runToken) return;
        if (!data || !data.run_id) throw new Error('运行响应不完整');
        S.runId = data.run_id;
        S.runStates = Object.create(null);
        S.doc.nodes.forEach(function (n) { S.runStates[n.id] = 'pending'; });
        $('fs-log').innerHTML = '';
        status('运行 ' + S.runId + ' 已启动');
        logLine('run', '启动 ' + S.runId + '（流 ' + S.flowId + '）');
        renderNodes();
        connectEvents(S.runId, token);
      }).catch(function (e) {
        if (alive(owner, state) && token === runToken) {
          var detail = e && e.errors && e.errors.length ? e.errors.join('；') : errorText(e);
          status('运行未启动：' + detail, true);
          logLine('run-reject', detail);
        }
      }).finally(function () { if (alive(owner, state)) busyButton('fs-run', false, '运行'); });
    };
    if (!S.flowId || S.doc.nodes.some(function (n) { return !findNode(n.id); })) {
      return saveFlow().then(function () { if (S.flowId) doRun(); });
    }
    var errors = localValidate();
    if (errors.length) { status('运行前先修复 ' + errors.length + ' 项问题', true); errors.slice(0, 6).forEach(function (e) { logLine('validate', e); }); return Promise.resolve(); }
    return doRun();
  }

  function busyButton(id, value, label) {
    var el = $(id); if (!el) return;
    el.disabled = !!value;
    el.setAttribute('aria-busy', String(!!value));
    if (label) el.textContent = label;
  }

  function decodeFrame(frame) {
    // openEventStream 的 onEvent 传入已解析的帧对象 {event, data, id}；
    // 字符串路径仅保留给独立测试（与 workflow 面板同一约定）。
    if (frame && typeof frame === 'object') {
      var text = typeof frame.data === 'string' ? frame.data : '{}';
      var parsed = null;
      try { parsed = JSON.parse(text); } catch (e) { parsed = {}; }
      return { event: String(frame.event || ''), data: parsed };
    }
    var eventName = '', dataText = '{}';
    String(frame).split(/\r?\n/).forEach(function (line) {
      if (line.indexOf('event:') === 0) eventName = line.slice(6).trim();
      else if (line.indexOf('data:') === 0) dataText = line.slice(5).trim();
    });
    var parsed = null;
    try { parsed = JSON.parse(dataText); } catch (e) { parsed = {}; }
    return { event: eventName, data: parsed };
  }

  function connectEvents(runId, token) {
    if (streamController) streamController.abort();
    var controller = new AbortController();
    streamController = controller;
    var open = H.openEventStream || (win.OwoApi && win.OwoApi.openEventStream && win.OwoApi.openEventStream.bind(win.OwoApi));
    if (!open) { status('当前客户端不支持认证事件流；刷新页面同步状态。', true); return; }
    var current = function () { return alive(generation, S) && token === runToken && S.runId === runId && !controller.signal.aborted; };
    open('/flows/run/' + encodeURIComponent(runId) + '/events', {
      signal: controller.signal,
      onOpen: function () { if (current()) logLine('sse', '已连接实时事件流'); },
      onEvent: function (frame) {
        if (!current()) return;
        var decoded = decodeFrame(frame);
        var d = decoded.data || {};
        if (d.node) {
          if (STATE_LABEL[d.state || decoded.event]) S.runStates[d.node] = d.state || decoded.event;
          else if (decoded.event === 'node_running') S.runStates[d.node] = 'running';
          else if (decoded.event === 'node_succeeded') S.runStates[d.node] = 'succeeded';
          else if (decoded.event === 'node_failed') S.runStates[d.node] = 'failed';
          else if (decoded.event === 'node_skipped') S.runStates[d.node] = 'skipped';
          renderNodes();
          var text = d.node + (d.error ? ' · ' + d.error : '');
          logLine(decoded.event.replace(/^node_/, ''), text);
        } else if (decoded.event === 'flow_finished') {
          var s = d.succeeded, f = d.failed, k = d.skipped;
          status('运行结束：成功 ' + (s == null ? '?' : s) + ' · 失败 ' + (f == null ? '?' : f) + ' · 跳过 ' + (k == null ? '?' : k), (f || 0) > 0);
          logLine('flow_finished', '成功 ' + s + ' · 失败 ' + f + ' · 跳过 ' + k);
          setTimeout(function () { if (current()) controller.abort(); }, 200);
        } else if (decoded.event === 'flow_error') {
          status('运行失败：' + (d.error || ''), true);
          logLine('flow_error', d.error || '');
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 指针交互（平移 / 缩放 / 节点拖动 / 连线拖拽）
  // ---------------------------------------------------------------------------
  function bindCanvas() {
    var canvas = $('fs-canvas'); if (!canvas) return;
    var mode = null; // {type:'pan'|'node'|'wire', ...}
    canvas.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var wireGroup = e.target.closest ? e.target.closest('.fs-wire') : null;
      if (wireGroup) {
        removeEdge({
          from: wireGroup.getAttribute('data-from'), from_port: wireGroup.getAttribute('data-from-port'),
          to: wireGroup.getAttribute('data-to'), to_port: wireGroup.getAttribute('data-to-port')
        });
        return;
      }
      var outPort = e.target.closest ? e.target.closest('.fs-port.fs-out') : null;
      if (outPort && !e.target.closest('.fs-port-empty')) {
        var nodeEl = outPort.closest('.fs-node');
        mode = { type: 'wire', from: nodeEl.getAttribute('data-id'), from_port: outPort.getAttribute('data-port'), x: e.clientX, y: e.clientY };
        canvas.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }
      var node = e.target.closest ? e.target.closest('.fs-node') : null;
      if (node && !e.target.closest('.fs-port')) {
        S.selected = node.getAttribute('data-id');
        var pos = (findNode(S.selected) || { position: [0, 0] }).position || [0, 0];
        mode = { type: 'node', id: S.selected, startX: e.clientX, startY: e.clientY, originX: pos[0], originY: pos[1] };
        canvas.setPointerCapture(e.pointerId);
        renderNodes(); renderWires(); renderInspector();
        e.preventDefault();
        return;
      }
      mode = { type: 'pan', startX: e.clientX, startY: e.clientY, originX: S.view.x, originY: S.view.y };
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('fs-grabbing');
      e.preventDefault();
    });
    canvas.addEventListener('pointermove', function (e) {
      if (!mode) return;
      if (mode.type === 'pan') {
        S.view.x = mode.originX + (e.clientX - mode.startX);
        S.view.y = mode.originY + (e.clientY - mode.startY);
        applyView();
      } else if (mode.type === 'node') {
        var node = findNode(mode.id); if (!node) return;
        node.position = [Math.round(mode.originX + (e.clientX - mode.startX) / S.view.s),
                          Math.round(mode.originY + (e.clientY - mode.startY) / S.view.s)];
        var el = $('fs-nodes').querySelector('.fs-node[data-id="' + cssEscape(mode.id) + '"]');
        if (el) { el.style.left = node.position[0] + 'px'; el.style.top = node.position[1] + 'px'; }
        refreshWires();
      } else if (mode.type === 'wire') {
        drawTempWire(mode.from, mode.from_port, e.clientX, e.clientY);
      }
    });
    canvas.addEventListener('pointerup', function (e) {
      if (!mode) return;
      if (mode.type === 'wire') {
        clearTempWire();
        var target = document.elementFromPoint(e.clientX, e.clientY);
        var inPort = target && target.closest ? target.closest('.fs-port.fs-in') : null;
        if (inPort && !inPort.classList.contains('fs-port-empty')) {
          var nodeEl = inPort.closest('.fs-node');
          addEdge(mode.from, mode.from_port, nodeEl.getAttribute('data-id'), inPort.getAttribute('data-port'));
        } else {
          status('连线需落在目标节点的输入端口上');
        }
      }
      if (mode.type === 'pan') canvas.classList.remove('fs-grabbing');
      mode = null;
    });
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var oldS = S.view.s;
      var next = oldS * (e.deltaY < 0 ? 1.12 : 0.89);
      next = Math.min(2.5, Math.max(0.35, next));
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      // 保持光标下的世界点不动：screen = world*s + t
      S.view.x = cx - ((cx - S.view.x) / oldS) * next;
      S.view.y = cy - ((cy - S.view.y) / oldS) * next;
      S.view.s = next;
      applyView(); refreshWires();
    }, { passive: false });
  }

  function drawTempWire(from, fromPort, clientX, clientY) {
    var svg = $('fs-wires'); if (!svg) return;
    var a = dotCenterWorld(from, 'out', fromPort);
    var world = $('fs-world'), canvas = $('fs-canvas');
    if (!a || !world || !canvas) return;
    var wr = world.getBoundingClientRect(), cr = canvas.getBoundingClientRect();
    var b = {
      x: (clientX - cr.left - wr.left + 0) / S.view.s,
      y: (clientY - cr.top - wr.top) / S.view.s
    };
    clearTempWire();
    var mid = Math.max(40, Math.abs(b.x - a.x) / 2);
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'fs-wire-tmp');
    path.setAttribute('d', wirePath(a, b, mid));
    svg.appendChild(path);
  }
  function clearTempWire() {
    var svg = $('fs-wires'); if (!svg) return;
    svg.querySelectorAll('.fs-wire-tmp').forEach(function (p) { p.remove(); });
  }

  // ---------------------------------------------------------------------------
  // 检查器绑定
  // ---------------------------------------------------------------------------
  /// 结构化编辑写入 params 后同步 JSON 高级视图（用户正在 JSON 区打字时不动它）。
  function syncParamsMirror(node) {
    var mirror = $('fsi-params');
    if (!mirror || document.activeElement === mirror) return;
    try { mirror.value = JSON.stringify(node.params == null ? {} : node.params, null, 2); }
    catch (e) { /* 序列化失败保持原样 */ }
  }

  function bindInspector() {
    var box = $('fs-inspector'); if (!box) return;
    box.addEventListener('input', function (e) {
      var node = findNode(S.selected); if (!node) return;
      if (e.target.id === 'fsi-title') {
        node.title = e.target.value.trim() || null;
        renderNodes(); refreshWires();
      } else if (e.target.id === 'fsi-params') {
        var hint = $('fsi-params-hint');
        try {
          node.params = JSON.parse(e.target.value || '{}');
          if (hint) { hint.textContent = '参数 JSON 有效'; hint.className = 'fs-params-hint ok'; }
        } catch (err) {
          if (hint) { hint.textContent = 'JSON 无效（未应用）：' + err.message; hint.className = 'fs-params-hint bad'; }
        }
      } else if (e.target.id === 'fsi-prompt') {
        node.params = node.params || {};
        node.params.prompt = e.target.value;
        syncParamsMirror(node);
      } else if (e.target.id === 'fsi-source') {
        node.params = node.params || {};
        node.params.source = e.target.value;
        syncParamsMirror(node);
      } else if (e.target.id === 'fsi-timeout') {
        var secs = Math.max(1, Math.min(300, Number(e.target.value) || 60));
        node.params = node.params || {};
        node.params.timeout_secs = secs;
        syncParamsMirror(node);
      } else if (e.target.classList.contains('fs-val-text')) {
        var textPort = e.target.getAttribute('data-port');
        node.params = node.params || {};
        node.params.values = node.params.values || {};
        node.params.values[textPort] = { type: 'text', text: e.target.value };
        syncParamsMirror(node);
      } else if (e.target.classList.contains('fs-val-json')) {
        var jsonPort = e.target.getAttribute('data-port');
        var hintJson = $('fsi-params-hint');
        try {
          var parsed = JSON.parse(e.target.value || 'null');
          node.params = node.params || {};
          node.params.values = node.params.values || {};
          node.params.values[jsonPort] = { type: 'json', json: parsed };
          if (hintJson) { hintJson.textContent = '端口「' + jsonPort + '」JSON 有效'; hintJson.className = 'fs-params-hint ok'; }
        } catch (err) {
          if (hintJson) { hintJson.textContent = '端口「' + jsonPort + '」JSON 无效（未应用）'; hintJson.className = 'fs-params-hint bad'; }
          return;
        }
        syncParamsMirror(node);
      } else if (e.target.classList.contains('fs-port-name') || e.target.classList.contains('fs-port-type')) {
        var row = e.target.closest('.fs-port-edit');
        var side = row.getAttribute('data-side'), index = Number(row.getAttribute('data-index'));
        var list = side === 'in' ? node.inputs : node.outputs;
        var oldPort = list[index]; if (!oldPort) return;
        var newName = oldPort.name, newType = oldPort.type;
        if (e.target.classList.contains('fs-port-name')) {
          newName = e.target.value.trim() || oldPort.name;
          S.doc.edges.forEach(function (edge) {
            if (edge.from === node.id && edge.from_port === oldPort.name && side === 'out') edge.from_port = newName;
            if (edge.to === node.id && edge.to_port === oldPort.name && side === 'in') edge.to_port = newName;
          });
        } else newType = e.target.value.trim() || 'any';
        list[index] = { name: newName, type: newType };
        renderNodes(); refreshWires();
      }
    });
    // 图片端口：文件选择 → base64 存入 params.values（重渲染检查器显示大小）。
    box.addEventListener('change', function (e) {
      if (!e.target.classList || !e.target.classList.contains('fs-val-image')) return;
      var node = findNode(S.selected); if (!node) return;
      var port = e.target.getAttribute('data-port');
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = String(reader.result || '');
        var match = /^data:([^;,]+)(;base64)?,(.*)$/.exec(dataUrl);
        if (!match) { status('图片读取失败：不是有效 data URL', true); return; }
        node.params = node.params || {};
        node.params.values = node.params.values || {};
        node.params.values[port] = { type: 'image', mime: match[1], data_b64: match[3] };
        syncParamsMirror(node);
        renderInspector();
        status('已载入 ' + file.name + '（' + Math.round(file.size / 1024) + ' KB）');
      };
      reader.onerror = function () { status('图片读取失败', true); };
      reader.readAsDataURL(file);
    });
    box.addEventListener('click', function (e) {
      var node = findNode(S.selected); if (!node) return;
      var addBtn = e.target.closest('.fs-port-add');
      if (addBtn) {
        var side = addBtn.getAttribute('data-side');
        mutateDoc(function (doc) {
          var list = side === 'in' ? node.inputs : node.outputs;
          list.push({ name: 'port-' + (list.length + 1), type: 'json' });
        });
        return;
      }
      var delBtn = e.target.closest('.fs-port-del');
      if (delBtn) {
        var row = delBtn.closest('.fs-port-edit');
        var portSide = row.getAttribute('data-side'), index = Number(row.getAttribute('data-index'));
        var portList = portSide === 'in' ? node.inputs : node.outputs;
        var removed = portList.splice(index, 1)[0];
        if (removed) {
          S.doc.edges = S.doc.edges.filter(function (edge) {
            if (portSide === 'out') return !(edge.from === node.id && edge.from_port === removed.name);
            return !(edge.to === node.id && edge.to_port === removed.name);
          });
        }
        renderNodes(); refreshWires(); renderInspector();
        return;
      }
      if (e.target.closest('#fsi-delete')) removeNode(S.selected);
    });
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------
  function dispose() {
    if (streamController) streamController.abort();
    streamController = null;
    generation++;
    listRequest++; saveToken++; runToken++;
    rootEl = null;
  }

  function mount(root, helpers) {
    dispose();
    H = helpers || {};
    var key = (H.baseUrl || (win.location && win.location.origin) || '') + '#' + (H.coreInstanceId || (win.OwoApi && win.OwoApi.coreInstanceId) || '');
    S = scopes[key] || (scopes[key] = newScope());
    rootEl = root;
    root.innerHTML = nav();
    bindCanvas();
    bindInspector();

    var bind = function (id, event, fn) {
      var el = $(id); if (el) el.addEventListener(event, fn);
    };
    bind('fs-new', 'click', function () {
      S.flowId = ''; S.runId = ''; S.runStates = Object.create(null);
      S.doc = { flow_id: 'flow-' + String(Date.now()).slice(-6), name: '新流', version: 0, nodes: [], edges: [] };
      S.selected = '';
      renderAll(); status('草稿未保存');
    });
    bind('fs-save', 'click', saveFlow);
    bind('fs-run', 'click', runFlow);
    bind('fs-flow-select', 'change', function (e) {
      if (e.target.value) selectFlow(e.target.value);
      else { S.flowId = ''; status('新建或选择一个流'); }
    });
    root.querySelectorAll('.fs-palette [data-add]').forEach(function (button) {
      button.addEventListener('click', function () { addNode(button.getAttribute('data-add')); });
    });
    var metaGuard = function () { S.doc.flow_id = $('fs-flow-id').value.trim(); S.doc.name = $('fs-flow-name').value.trim(); };
    $('fs-flow-id').addEventListener('input', metaGuard);
    $('fs-flow-name').addEventListener('input', metaGuard);

    renderAll();
    status(S.doc.flow_id ? '已恢复当前画布' : '');
    loadFlows();
    if (S.doc.flowId && S.flows.length) { /* 列表回来后由下拉选择 */ }
  }

  win.OwoPanels['flow-studio'] = {
    id: 'flow-studio',
    title: 'Flow Studio',
    nav: nav,
    mount: mount,
    dispose: dispose,
    refresh: loadFlows,
    _test: {
      localValidate: function () { return localValidate(); },
      addEdge: addEdge,
      decodeFrame: decodeFrame,
      doc: function () { return S && S.doc; }
    }
  };
})();
