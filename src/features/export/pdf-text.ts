import {
  beginText, endText, PDFDocument, PDFHexString, PDFString, setFontAndSize, setTextMatrix,
  setTextRenderingMode, showText, TextRenderingMode, type PDFPage,
} from "pdf-lib";

// The browser paints the glyphs. A corresponding invisible PDF text layer
// gives readers search and selection without shipping a full CJK font.
export function createTextLayer(pdf: PDFDocument, scale: number) {
  const ctx = pdf.context;
  const unicode = ctx.nextRef();
  const font = ctx.register(ctx.obj({
    Type: "Font", Subtype: "Type0", BaseFont: "HeiNote", Encoding: "Identity-H", ToUnicode: unicode,
    DescendantFonts: [{
      Type: "Font", Subtype: "CIDFontType2", BaseFont: "HeiNote", DW: 1000,
      CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("Identity"), Supplement: 0 },
      FontDescriptor: {
        Type: "FontDescriptor", FontName: "HeiNote", Flags: 4, FontBBox: [0, -200, 1000, 800],
        Ascent: 800, Descent: -200, CapHeight: 700, ItalicAngle: 0, StemV: 80,
      },
    }],
  }));
  const codes = new Map<string, string>();
  function encode(char: string) {
    if (!codes.has(char)) {
      if (codes.size === 0xffff) throw new Error("PDF 中的不同字符过多，请分批导出。");
      codes.set(char, (codes.size + 1).toString(16).padStart(4, "0"));
    }
    return codes.get(char)!;
  }

  function add(body: HTMLElement, sheets: PDFPage[], columnWidth: number, left: number, top: number) {
    const doc = body.ownerDocument;
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    const fonts = sheets.map((sheet) => sheet.node.newFontDictionary("Text", font));
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue;
      if (!text?.trim() || node.parentElement?.closest("style, script, annotation")) continue;
      for (const { rect, chars } of textLines(range, node, text)) {
        const index = Math.floor(rect.left / columnWidth);
        const sheet = sheets[index];
        if (!sheet || rect.width <= 0) continue;
        const x = left + (rect.left - index * columnWidth) * scale;
        const y = top - (rect.bottom - rect.height * 0.2) * scale;
        sheet.pushOperators(
          beginText(), setFontAndSize(fonts[index], scale), setTextRenderingMode(TextRenderingMode.Invisible),
          setTextMatrix(rect.width / chars.length, 0, 0, rect.height, x, y),
          showText(PDFHexString.of(chars.map(encode).join(""))), endText(),
        );
      }
    }
  }

  function finish() {
    const pairs = [...codes].map(([char, code]) => `<${code}> <${PDFHexString.fromText(char).asString().slice(4)}>`);
    const blocks = [];
    for (let i = 0; i < pairs.length; i += 100) {
      const block = pairs.slice(i, i + 100);
      blocks.push(`${block.length} beginbfchar\n${block.join("\n")}\nendbfchar`);
    }
    ctx.assign(unicode, ctx.flateStream(`/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def /CMapType 2 def
1 begincodespacerange <0000> <ffff> endcodespacerange
${blocks.join("\n")}
endcmap CMapName currentdict /CMap defineresource pop end end`));
  }
  return { add, finish };
}

// Most inline runs occupy one line. Measure individual characters only for
// wrapped runs, using UTF-16 offsets for the DOM and code points for the PDF.
function* textLines(range: Range, node: Node, text: string) {
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  if (!rects.length) return;
  if (rects.length === 1) {
    yield { rect: rects[0], chars: Array.from(text) };
    return;
  }
  let line: DOMRect | undefined;
  let chars: string[] = [];
  let offset = 0;
  for (const char of text) {
    range.setStart(node, offset);
    offset += char.length;
    range.setEnd(node, offset);
    const rect = range.getBoundingClientRect();
    if (char === "\n" || !rect.height) continue;
    if (!line || line.top !== rect.top || rect.left < line.left) {
      if (line) yield { rect: line, chars };
      line = rect;
      chars = [];
    } else {
      line.width = rect.right - line.left;
    }
    chars.push(char);
  }
  if (line) yield { rect: line, chars };
}
