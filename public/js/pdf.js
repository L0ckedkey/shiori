// PDF.js dimuat hanya saat dibutuhkan (±1,8 MB), lalu di-cache service worker.

let lib;
export async function pdfjs() {
  if (!lib) {
    lib = await import('../vendor/pdfjs/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  }
  return lib;
}

export const docOptions = () => ({
  cMapUrl: new URL('../vendor/pdfjs/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
});

const junkTitle = (t) => !t || t.trim().length < 3 || /untitled|microsoft (word|powerpoint)|\.docx?|\.pptx?|^document\d*$/i.test(t);

// Baca info dasar PDF: jumlah halaman, judul/penulis dari metadata, dan cover dari halaman 1.
export async function inspectPdf(file) {
  const L = await pdfjs();
  const doc = await L.getDocument({ data: new Uint8Array(await file.arrayBuffer()), ...docOptions() }).promise;
  try {
    const meta = await doc.getMetadata().catch(() => ({}));
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const scale = Math.min(600 / v1.width, 900 / v1.height);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const cover = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.86));
    const title = meta.info?.Title;
    return {
      pages: doc.numPages,
      title: junkTitle(title) ? '' : title.trim(),
      author: (meta.info?.Author || '').trim(),
      cover,
    };
  } finally {
    doc.destroy();
  }
}

export function titleFromFileName(name) {
  return name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').replace(/\s+-\s+|\s{2,}/g, ' ').trim() || 'Tanpa judul';
}
