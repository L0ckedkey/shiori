// Scan barcode ISBN pakai kamera. Pakai BarcodeDetector kalau ada,
// selain itu ZXing (Safari iPad belum punya BarcodeDetector).

let zxingLoaded;
function loadZXing() {
  if (window.ZXing) return Promise.resolve();
  if (!zxingLoaded) {
    zxingLoaded = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/zxing.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Gagal memuat pemindai'));
      document.head.appendChild(s);
    });
  }
  return zxingLoaded;
}

const looksLikeIsbn = (t) => /^(97[89])\d{10}$/.test(t) || /^\d{9}[\dX]$/.test(t);

// Mulai scan di elemen <video>. Mengembalikan fungsi stop().
export async function startScan(video, onCode, onError) {
  let stopped = false;
  let stream;
  const done = (text) => {
    if (stopped) return;
    if (!looksLikeIsbn(text)) return; // abaikan barcode lain (mis. harga, ISSN majalah 977...)
    stop();
    onCode(text);
  };
  const stop = () => {
    stopped = true;
    if (reader) try { reader.reset(); } catch { /* ignore */ }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (video.srcObject) { video.srcObject.getTracks?.().forEach((t) => t.stop()); video.srcObject = null; }
  };
  let reader = null;

  try {
    if ('BarcodeDetector' in window) {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes('ean_13')) {
        const det = new window.BarcodeDetector({ formats: ['ean_13'] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        video.srcObject = stream;
        await video.play();
        const loop = async () => {
          if (stopped) return;
          try {
            const codes = await det.detect(video);
            if (codes[0]) done(codes[0].rawValue);
          } catch { /* frame belum siap */ }
          if (!stopped) requestAnimationFrame(loop);
        };
        loop();
        return stop;
      }
    }
    await loadZXing();
    const Z = window.ZXing;
    const hints = new Map();
    hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13]);
    hints.set(Z.DecodeHintType.TRY_HARDER, true);
    reader = new Z.BrowserMultiFormatReader(hints, 250);
    await reader.decodeFromConstraints(
      { video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
      video,
      (result) => { if (result) done(result.getText()); },
    );
  } catch (e) {
    stop();
    onError(e);
  }
  return stop;
}
