// All text is inserted as text nodes. Files cannot acquire a host URL or IPC access.
(function (root) {
  "use strict";
  const textKinds = {txt:"text", md:"markdown", markdown:"markdown", html:"html", htm:"html", csv:"csv", json:"json",
    svg:"svg_text", log:"text", css:"code", xml:"code", toml:"code", py:"code", js:"code", ts:"code", rs:"code", yaml:"code", yml:"code"};
  function textKind(name) {
    const ext = String(name).split(".").pop().toLowerCase();
    return Object.hasOwn(textKinds, ext) ? textKinds[ext] : null;
  }
  function node(tag, value) {
    const el = document.createElement(tag);
    if (value != null) el.textContent = value;
    return el;
  }
  function csvRows(text) {
    const rows = [], row = [];
    let field = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '"') {
        if (quoted && text[i+1] === '"') { field += '"'; i++; }
        else quoted = !quoted;
      } else if (!quoted && c === ",") { row.push(field); field = ""; }
      else if (!quoted && (c === "\n" || c === "\r")) {
        if (c === "\r" && text[i+1] === "\n") i++;
        row.push(field); rows.push(row.splice(0)); field = "";
        if (rows.length > 100) return rows;
      } else field += c;
    }
    if (quoted) throw Error("CSV 引号不配对");
    if (field || row.length || text.endsWith('"')) rows.push([...row, field]);
    return rows;
  }
  function table(rows) {
    const box = node("div"), grid = node("table");
    for (const values of rows.slice(0,100)) {
      const tr = node("tr");
      for (const value of values.slice(0,32)) tr.append(node("td", value));
      grid.append(tr);
    }
    box.append(grid);
    if (rows.length > 100 || rows.some(row => row.length > 32)) box.append(node("small","仅显示前 100 行、32 列"));
    return box;
  }
  function highlighted(text) {
    const pre = node("pre");
    const pattern = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b(?:function|class|import|from|def|return|const|let|if|else|fn|pub|use|struct|impl|true|false|null|None|async|await|export|interface|type|match)\b|\b\d+(?:\.\d+)?\b)/g;
    let offset = 0, count = 0;
    for (const hit of text.matchAll(pattern)) {
      if (++count > 3000) break;
      pre.append(text.slice(offset,hit.index));
      const token = node("span",hit[0]); token.className = "artifact-token"; pre.append(token);
      offset = hit.index + hit[0].length;
    }
    pre.append(text.slice(offset)); return pre;
  }
  function safeHtml(text) {
    // Parse inside an inert template, copy only formatting tags and their text, discard every attribute.
    const source = node("template"); source.innerHTML = text;
    const safe = node("div"), allowed = new Set("p div span main section article h1 h2 h3 h4 h5 h6 b strong i em ul ol li table thead tbody tr th td blockquote pre code br hr".split(" "));
    function copy(parent, target, depth) {
      if (depth > 80) return;
      for (const child of parent.childNodes) {
        if (child.nodeType === 3) target.append(child.textContent);
        else if (child.nodeType === 1 && !["script","style","template","svg","math","iframe","object"].includes(child.localName)) {
          const next = allowed.has(child.localName) ? node(child.localName) : target;
          if (next !== target) target.append(next);
          copy(child,next,depth+1);
        }
      }
    }
    copy(source.content,safe,0);
    const frame = node("iframe"); frame.title = "HTML 文档预览"; frame.setAttribute("sandbox","");
    frame.srcdoc = '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;">' + safe.innerHTML;
    return frame;
  }
  function office(viewer,parts) {
    const parse = part => {
      const xml = new DOMParser().parseFromString(part.xml,"application/xml");
      if (xml.documentElement.localName === "parsererror" || xml.doctype) throw Error("Office 正文 XML 无效");
      return xml;
    };
    const elements = (xml,tag) => xml.getElementsByTagNameNS("*",tag);
    const strings = parts.find(p => p.name.endsWith("/sharedStrings.xml"));
    const shared = strings ? Array.from(elements(parse(strings),"si"), el=>el.textContent) : [];
    const slides = viewer === "slides";
    let pages = viewer === "document" ? parts : parts.filter(p => p.name.startsWith(slides ? "ppt/slides/" : "xl/worksheets/"));
    const names = new Map(), box = node("div"), body = node("div");
    if (viewer === "workbook") {
      const book = parts.find(p => p.name === "xl/workbook.xml");
      const rels = parts.find(p => p.name === "xl/_rels/workbook.xml.rels");
      if (book && rels) {
        const paths = new Map(Array.from(elements(parse(rels),"Relationship"), rel =>
          [rel.getAttribute("Id"), rel.getAttribute("Target")]));
        const ordered = [];
        for (const sheet of elements(parse(book),"sheet")) {
          const id = sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id");
          const target = paths.get(id);
          const page = pages.find(p => "/" + p.name === target || p.name === "xl/" + target);
          if (page) { names.set(page.name,sheet.getAttribute("name")); ordered.push(page); }
        }
        if (ordered.length === pages.length) pages = ordered;
      }
    }
    const first = (xml,tag) => elements(xml,tag)[0];
    const presentation = parts.find(p => p.name === "ppt/presentation.xml");
    const presentationXml = presentation ? parse(presentation) : null;
    const dimensions = presentationXml && first(presentationXml, "sldSz");
    const width = Number(dimensions?.getAttribute("cx")) || 9144000;
    const height = Number(dimensions?.getAttribute("cy")) || 6858000;
    const slideRels = parts.find(p => p.name === "ppt/_rels/presentation.xml.rels");
    if (presentationXml && slideRels) {
      const targets = new Map(Array.from(elements(parse(slideRels),"Relationship"), r => [r.getAttribute("Id"),r.getAttribute("Target")]));
      const order = Array.from(elements(presentationXml,"sldId"), id => {
        const target = targets.get(id.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships","id"));
        return pages.find(p => p.name === "ppt/" + target || "/" + p.name === target);
      }).filter(Boolean);
      if (order.length === pages.length) pages = order;
    }
    function paragraph(xml) {
      const style = first(xml,"pStyle")?.getAttribute("w:val") || "";
      const heading = /^Heading([1-6])$/i.exec(style);
      const p = node(heading ? "h" + heading[1] : "p");
      for (const run of elements(xml,"r")) {
        const span = node("span");
        if (first(run,"b")) span.style.fontWeight = "bold";
        if (first(run,"i")) span.style.fontStyle = "italic";
        for (const part of run.children) {
          if (part.localName === "t") span.append(part.textContent);
          if (part.localName === "br") span.append(node("br"));
          if (part.localName === "tab") span.append("\t");
        }
        p.append(span);
      }
      return p;
    }
    function drawDocument(xml) {
      const page = node("article"); page.className = "artifact-document-page";
      for (const block of first(xml,"body")?.children || []) {
        if (block.localName === "p") page.append(paragraph(block));
        if (block.localName === "tbl") {
          const rows = Array.from(elements(block,"tr")).slice(0,101).map(row =>
            Array.from(row.children).filter(c => c.localName === "tc").map(c =>
              Array.from(elements(c,"t"),t => t.textContent).join("")));
          page.append(table(rows));
        }
      }
      return page;
    }
    function drawSlide(xml) {
      const page = node("article"); page.className = "artifact-slide-page";
      page.style.aspectRatio = width + "/" + height;
      for (const shape of elements(xml,"sp")) {
        const text = Array.from(elements(shape,"p"),p => Array.from(elements(p,"t"),t => t.textContent).join("")).join("\n");
        if (!text) continue;
        const box = node("div",text), transform = first(shape,"xfrm");
        const offset = transform && first(transform,"off"), size = transform && first(transform,"ext");
        if (offset && size) {
          box.style.position = "absolute";
          box.style.left = Number(offset.getAttribute("x")) / width * 100 + "%";
          box.style.top = Number(offset.getAttribute("y")) / height * 100 + "%";
          box.style.width = Number(size.getAttribute("cx")) / width * 100 + "%";
          box.style.maxHeight = Number(size.getAttribute("cy")) / height * 100 + "%";
        }
        const role = first(shape,"ph")?.getAttribute("type");
        if (role === "title" || role === "ctrTitle") box.className = "artifact-slide-title";
        page.append(box);
      }
      if (!page.childNodes.length) page.append(node("p","本页没有可预览的文字，请打开原文件查看图形。"));
      return page;
    }
    function draw(index) {
      const xml = parse(pages[index]);
      if (viewer === "workbook") {
        const rows = Array.from(elements(xml,"row")).slice(0,101).map(row => {
          const values = [];
          for (const c of elements(row,"c")) {
            let col = 0;
            for (const ch of (c.getAttribute("r") || "").match(/^[A-Z]+/)?.[0] || "") col = col*26 + ch.charCodeAt(0)-64;
            const at = col ? col-1 : values.length;
            if (at >= 32) { values.length = 33; break; }
            const raw = elements(c,"v")[0]?.textContent || "";
            values[at] = c.getAttribute("t") === "s" ? shared[Number(raw)] || "" : c.getAttribute("t") === "inlineStr" ? elements(c,"is")[0]?.textContent || "" : raw;
          }
          return values;
        });
        body.replaceChildren(table(rows));
      } else {
        body.replaceChildren(slides ? drawSlide(xml) : drawDocument(xml));
      }
    }
    if (viewer !== "document") {
      const select = node("select"); select.setAttribute("aria-label",viewer === "slides" ? "幻灯片" : "工作表");
      pages.forEach((page,i) => select.add(new Option(names.get(page.name) || (viewer === "slides" ? "幻灯片 " : "工作表 ") + page.name.match(/(\d+)\.xml$/)[1], String(i))));
      select.onchange = () => { try {draw(Number(select.value));} catch(e) {body.textContent=e.message;} };
      box.append(select);
    }
    box.append(body); draw(0); return box;
  }
  function render(box, data) {
    box.classList.add("artifact-file-preview");
    try {
      const {viewer,content} = data;
      let child;
      if (viewer === "html") child = safeHtml(content);
      else if (viewer === "csv") child = table(csvRows(content));
      else if (viewer === "json") child = highlighted(JSON.stringify(JSON.parse(content),null,2));
      else if (viewer === "code") child = highlighted(content);
      else if (viewer === "image" || viewer === "svg_text") {
        child = node("img"); child.alt = "产物图片";
        child.onerror = () => { if (box.contains(child)) box.textContent = "无法解码图片，请检查原文件"; };
        child.src = viewer === "svg_text" ? "data:image/svg+xml," + encodeURIComponent(content) : "data:" + data.mime + ";base64," + content;
      } else if (viewer === "pdf") {
        child = node("iframe"); child.title="PDF 阅读器"; child.src="data:application/pdf;base64," + content;
      } else if (["workbook","slides","document"].includes(viewer)) child = office(viewer,data.parts);
      else child = node("pre",content);
      box.replaceChildren(child);
    } catch(error) {box.textContent = "预览失败：" + error.message;}
  }
  root.OwoArtifactPreview = {render,textKind};
})(typeof window !== "undefined" ? window : globalThis);
