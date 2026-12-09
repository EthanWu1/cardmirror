/** A tiny PDF writer for tests: pages of positioned Helvetica text lines,
 *  optional Info dictionary. Produces a valid file with a correct xref. */

export interface PdfLine {
  text: string;
  x: number;
  y: number;
  size?: number;
  /** Rotate 90 degrees (a side stamp). */
  rotated?: boolean;
}

const esc = (s: string): string => s.replace(/[\\()]/g, (c) => `\\${c}`);

export function makePdf(pages: PdfLine[][], info: { title?: string; author?: string } = {}, size: [number, number] = [612, 792]): Uint8Array {
  const objs: string[] = [];
  const add = (body: string): number => {
    objs.push(body);
    return objs.length;
  };
  const catalog = add('');
  const pagesObj = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const lines of pages) {
    const ops = lines
      .map((l) => {
        const s = l.size ?? 10;
        const m = l.rotated ? `0 1 -1 0 ${l.x} ${l.y}` : `1 0 0 1 ${l.x} ${l.y}`;
        return `BT /F1 ${s} Tf ${m} Tm (${esc(l.text)}) Tj ET`;
      })
      .join('\n');
    const content = add(`<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${size[0]} ${size[1]}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const infoParts: string[] = [];
  if (info.title) infoParts.push(`/Title (${esc(info.title)})`);
  if (info.author) infoParts.push(`/Author (${esc(info.author)})`);
  const infoObj = infoParts.length ? add(`<< ${infoParts.join(' ')} >>`) : 0;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R${infoObj ? ` /Info ${infoObj} 0 R` : ''} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
