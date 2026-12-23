// 電腦的 Chrome 打不開 iPhone 的 HEIC：在背景轉成 JPEG（用 libheif，授權在 vendor/libheif-LICENSE.txt）
importScripts('vendor/libheif.js');

let lib;
async function toJpeg(buf, max) {
  lib = lib || await libheif();
  const list = new lib.HeifDecoder().decode(new Uint8Array(buf));
  if (!list.length) throw new Error('這個 HEIC 檔打不開');
  const im = list.find(x => x.is_primary?.()) || list[0], w = im.get_width(), h = im.get_height();
  try {
    const px = new ImageData(w, h);
    await new Promise((ok, bad) => im.display(px, d => d ? ok() : bad(new Error('這個 HEIC 檔打不開'))));
    const full = new OffscreenCanvas(w, h), k = Math.min(1, max / Math.max(w, h)), out = new OffscreenCanvas(Math.round(w * k), Math.round(h * k));
    full.getContext('2d').putImageData(px, 0, 0);
    const c = out.getContext('2d'); c.imageSmoothingQuality = 'high'; c.drawImage(full, 0, 0, out.width, out.height);
    return await out.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  } finally { list.forEach(x => x.free?.()); }
}

let chain = Promise.resolve(); // 一張一張來，記憶體才夠
onmessage = ({ data: { id, buf, max } }) => {
  chain = chain.then(() => toJpeg(buf, max)).then(blob => postMessage({ id, blob }), e => postMessage({ id, error: e.message || '這個 HEIC 檔打不開' }));
};
