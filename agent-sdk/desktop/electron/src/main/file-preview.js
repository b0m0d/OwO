"use strict";
const path = require("node:path");
const fs = require("node:fs/promises");
const zip = require("yauzl");
const types = {
  txt: ["text", "text/plain"], md: ["markdown", "text/markdown"], json: ["json", "application/json"],
  yaml: ["code", "application/yaml"], yml: ["code", "application/yaml"], py: ["code", "text/x-python"],
  js: ["code", "text/javascript"], ts: ["code", "text/typescript"], rs: ["code", "text/x-rust"],
  html: ["html", "text/html"], htm: ["html", "text/html"], csv: ["csv", "text/csv"],
  svg: ["image", "image/svg+xml"], png: ["image", "image/png"], jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"], webp: ["image", "image/webp"], pdf: ["pdf", "application/pdf"],
  docx: ["document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  xlsx: ["workbook", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  pptx: ["slides", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
};
const maxBytes = 8 * 1024 * 1024;
function format(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  const [viewer, mime] = Object.hasOwn(types, ext) ? types[ext] : ["unsupported", "application/octet-stream"];
  return { viewer, mime };
}
// Read only named XML members. Both expanded and compressed data have independent limits.
async function officeParts(bytes, viewer) {
  const patterns = {document: /^word\/document\.xml$/, workbook: /^xl\/(?:sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet\d+\.xml)$/, slides: /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/};
  const archive = await new Promise((resolve, reject) => zip.fromBuffer(bytes, {lazyEntries:true}, (e,z) => e ? reject(e) : resolve(z)));
  const parts = [];
  let expanded = 0;
  try {
    if (archive.entryCount > 3000) throw Error("Office 文件条目过多");
    await new Promise((resolve, reject) => {
      archive.once("end", resolve);
      archive.on("error", reject);
      archive.on("entry", async entry => {
        try {
          if (patterns[viewer].test(entry.fileName)) {
            if (parts.length >= 100 || entry.uncompressedSize > maxBytes - expanded) throw Error("Office 正文超过预览上限");
            const stream = await new Promise((ok, fail) => archive.openReadStream(entry, (e,s) => e ? fail(e) : ok(s)));
            const chunks = [];
            for await (const chunk of stream) {
              expanded += chunk.length;
              if (expanded > maxBytes) throw Error("Office 正文超过预览上限");
              chunks.push(chunk);
            }
            parts.push({name:entry.fileName, xml:Buffer.concat(chunks).toString("utf8")});
          }
          archive.readEntry();
        } catch (error) { reject(error); }
      });
      archive.readEntry();
    });
    if (!parts.some(part => viewer === "document" || part.name.startsWith(viewer === "workbook" ? "xl/worksheets/" : "ppt/slides/"))) throw Error("未找到 Office 文档正文");
    return parts.sort((a,b) => a.name.localeCompare(b.name,"en",{numeric:true}));
  } finally { archive.close(); }
}
async function readPreview(canonical, expected) {
  const {viewer,mime} = format(canonical);
  if (viewer === "unsupported") throw Error("此格式请在文件夹中查看");
  const handle = await fs.open(canonical, "r");
  try {
    const stat = await handle.stat({bigint:true});
    if (!stat.isFile() || (expected.dev !== 0n && stat.dev !== expected.dev) || stat.ino !== expected.ino) throw Error("文件已变更，请刷新");
    const binary = ["image","pdf","document","workbook","slides"].includes(viewer);
    const limit = binary ? maxBytes : 256 * 1024;
    if (stat.size > BigInt(limit)) throw Error(binary ? "文件超过 8 MiB，请打开原文件" : "正文超过 256 KiB，请打开原文件");
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await handle.read(bytes, offset, bytes.length-offset, offset);
      if (!bytesRead) throw Error("读取期间文件发生变化，请刷新");
      offset += bytesRead;
    }
    const end = await handle.stat({bigint:true});
    if (end.size !== stat.size || end.mtimeNs !== stat.mtimeNs) throw Error("读取期间文件发生变化，请刷新");
    if (["document","workbook","slides"].includes(viewer)) return {viewer,parts:await officeParts(bytes, viewer)};
    if (viewer === "pdf" && !bytes.subarray(0,1024).includes("%PDF-")) throw Error("PDF 文件头无效");
    return {viewer,mime,content:binary ? bytes.toString("base64") : new TextDecoder("utf-8",{fatal:true}).decode(bytes)};
  } finally { await handle.close(); }
}
module.exports = {format,readPreview};
