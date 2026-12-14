import { PageSizes, PDFDocument } from "pdf-lib";
import { pageName } from "../../core/block-tree";
import { EXPORT_CSS, createPdfArticleRenderer, type OfflineHtmlOptions } from "./export-html";
import type { ExportPage } from "./export-model";
import { createTextLayer } from "./pdf-text";
import pdfCss from "./export-pdf.css?raw";

// A4 at 96 CSS px/in, inset by ~15 mm on each edge.
const WIDTH = 680;
const HEIGHT = 1008;
const SCALE = 2;
const POINTS_PER_PIXEL = 72 / 96;
const width = WIDTH * POINTS_PER_PIXEL;
const height = HEIGHT * POINTS_PER_PIXEL;
const x = (PageSizes.A4[0] - width) / 2;
const y = (PageSizes.A4[1] - height) / 2;
const CSS = `${EXPORT_CSS}\n${pdfCss}\nbody { width: ${WIDTH}px; height: ${HEIGHT}px; }`;

async function drawSheet(canvas: HTMLCanvasElement, body: string, index: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" data-theme="light" lang="zh-CN" width="${WIDTH}" height="${HEIGHT}">
    <style><![CDATA[${CSS}]]></style>
    <foreignObject x="${-index * WIDTH}" width="${WIDTH}" height="${HEIGHT}" overflow="visible">${body}</foreignObject>
  </svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持绘制 PDF");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("无法生成 PDF 页面")), "image/jpeg", 0.95);
  });
}

export async function buildPdf(source: ExportPage, options: OfflineHtmlOptions): Promise<Blob> {
  const render = await createPdfArticleRenderer(source, options);
  const pdf = await PDFDocument.create();
  const textLayer = createTextLayer(pdf, POINTS_PER_PIXEL);
  pdf.setTitle(pageName(source.root));
  pdf.setCreator("HeiNote");
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH * SCALE;
  canvas.height = HEIGHT * SCALE;

  // Isolate reader styles from the workspace. No scripts or external resources.
  const frame = document.createElement("iframe");
  frame.sandbox.add("allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${WIDTH}px;height:${HEIGHT}px;border:0;visibility:hidden`;
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    doc.documentElement.lang = "zh-CN";
    doc.documentElement.dataset.theme = "light";
    doc.head.innerHTML = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>${CSS}</style>`;
    doc.body.className = "public-reader";
    for (const { page } of source.entries) {
      doc.body.innerHTML = render(page);
      for (const img of doc.images) img.loading = "eager";
      await Promise.all([...doc.images].map((img) => img.decode().catch(() => img.replaceWith(img.alt))));
      const sheets = Math.max(1, Math.round(doc.body.scrollWidth / WIDTH));
      const body = new XMLSerializer().serializeToString(doc.body);
      const pages = [];
      for (let index = 0; index < sheets; index++) {
        const blob = await drawSheet(canvas, body, index);
        const image = await pdf.embedJpg(await blob.arrayBuffer());
        const sheet = pdf.addPage(PageSizes.A4);
        pages.push(sheet);
        sheet.drawImage(image, { width, height, x, y });
      }
      textLayer.add(doc.body, pages, WIDTH, x, y + height);
    }
    textLayer.finish();
    return new Blob([new Uint8Array(await pdf.save())], { type: "application/pdf" });
  } finally {
    frame.remove();
  }
}
