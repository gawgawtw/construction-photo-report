/* =========================================================
   圖片解碼、EXIF 拍攝日期解析、Canvas 旋轉與 Blob 壓縮模組
   ========================================================= */

(function (global) {
  'use strict';

  const MAX_IMAGE_DIM = 1800; // High print sharpness (~500 DPI on 9cm cell) with low RAM

  function formatDateYMD(timestamp) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    const d = new Date(timestamp);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}/${m}/${day}`;
  }

  function parseExifDateString(str) {
    // Standard EXIF format: "YYYY:MM:DD HH:MM:SS"
    const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/.exec((str || '').trim());
    if (!m) return null;
    const d = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6])
    );
    const ts = d.getTime();
    return Number.isFinite(ts) ? ts : null;
  }

  function readAscii(view, start, length) {
    let out = '';
    const end = Math.min(view.byteLength, start + length);
    for (let i = start; i < end; i++) {
      const ch = view.getUint8(i);
      if (ch === 0) break;
      out += String.fromCharCode(ch);
    }
    return out;
  }

  /**
   * Lightweight dependency-free JPEG EXIF DateTimeOriginal reader.
   * Returns timestamp (ms) or null if unavailable.
   */
  async function extractExifTimestamp(file) {
    try {
      // Only read the first 128KB where EXIF APP1 header resides
      const slice = file.slice(0, 131072);
      const buffer = await slice.arrayBuffer();
      const view = new DataView(buffer);
      if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) {
        return null; // Not a JPEG
      }

      let offset = 2;
      while (offset + 4 < view.byteLength) {
        const marker = view.getUint16(offset, false);
        offset += 2;

        if (marker === 0xffe1) {
          // APP1 segment
          const segLen = view.getUint16(offset, false);
          if (readAscii(view, offset + 2, 4) !== 'Exif') {
            offset += segLen;
            continue;
          }
          const tiffStart = offset + 8;
          if (tiffStart + 8 > view.byteLength) return null;

          const byteOrder = view.getUint16(tiffStart, false);
          const little = byteOrder === 0x4949;
          if (!little && byteOrder !== 0x4d4d) return null;

          const firstIfdOffset = view.getUint32(tiffStart + 4, little);
          const ifd0 = tiffStart + firstIfdOffset;
          if (ifd0 + 2 > view.byteLength) return null;

          let exifIfdPtr = null;
          let fallbackDateStr = null;

          const ifd0Count = view.getUint16(ifd0, little);
          for (let i = 0; i < ifd0Count; i++) {
            const entry = ifd0 + 2 + i * 12;
            if (entry + 12 > view.byteLength) break;
            const tag = view.getUint16(entry, little);
            const count = view.getUint32(entry + 4, little);
            const valOffset = view.getUint32(entry + 8, little);
            if (tag === 0x8769) {
              exifIfdPtr = tiffStart + valOffset;
            } else if (tag === 0x0132 && count >= 19) {
              fallbackDateStr = readAscii(view, tiffStart + valOffset, count);
            }
          }

          if (exifIfdPtr && exifIfdPtr + 2 <= view.byteLength) {
            const exifCount = view.getUint16(exifIfdPtr, little);
            for (let i = 0; i < exifCount; i++) {
              const entry = exifIfdPtr + 2 + i * 12;
              if (entry + 12 > view.byteLength) break;
              const tag = view.getUint16(entry, little);
              const count = view.getUint32(entry + 4, little);
              const valOffset = view.getUint32(entry + 8, little);
              // 0x9003 DateTimeOriginal, 0x9004 DateTimeDigitized
              if ((tag === 0x9003 || tag === 0x9004) && count >= 19) {
                const str = readAscii(view, tiffStart + valOffset, count);
                const parsed = parseExifDateString(str);
                if (parsed) return parsed;
              }
            }
          }

          if (fallbackDateStr) {
            return parseExifDateString(fallbackDateStr);
          }
          return null;
        } else if ((marker & 0xff00) !== 0xff00) {
          break;
        } else if (marker === 0xffda || marker === 0xffd9) {
          break;
        } else {
          const segLen = view.getUint16(offset, false);
          if (segLen < 2) break;
          offset += segLen;
        }
      }
    } catch (_) {
      // Fall back gracefully
    }
    return null;
  }

  function canvasToBlob(canvas, quality = 0.92) {
    return new Promise((resolve, reject) => {
      if (canvas.toBlob) {
        canvas.toBlob(
          (blob) => {
            if (blob) resolve(blob);
            else reject(new Error('Canvas 輸出 Blob 失敗'));
          },
          'image/jpeg',
          quality
        );
      } else {
        try {
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          fetch(dataUrl).then((r) => r.blob()).then(resolve, reject);
        } catch (err) {
          reject(err);
        }
      }
    });
  }

  function canvasToObjectUrl(canvas, quality = 0.92) {
    return new Promise((resolve) => {
      if (canvas.toBlob) {
        canvas.toBlob(
          (blob) => {
            if (blob) {
              resolve(URL.createObjectURL(blob));
            } else {
              resolve(canvas.toDataURL('image/jpeg', quality));
            }
          },
          'image/jpeg',
          quality
        );
      } else {
        resolve(canvas.toDataURL('image/jpeg', quality));
      }
    });
  }

  /**
   * Decodes an image File or Blob with automatic EXIF orientation handling,
   * scales down huge camera photos smoothly to MAX_IMAGE_DIM for fast print rendering,
   * and returns a normalized upright baseCanvas + JPEG baseBlob.
   */
  async function decodeSourceToBaseCanvas(fileOrBlob, options = {}) {
    const skipBlobExport = Boolean(options.skipBlobExport);
    let source = null;
    let srcW = 0;
    let srcH = 0;
    let cleanup = null;

    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(fileOrBlob, { imageOrientation: 'from-image' });
        source = bmp;
        srcW = bmp.width;
        srcH = bmp.height;
        cleanup = () => bmp.close();
      } catch (_) {
        // Fallback to HTMLImageElement below
      }
    }

    if (!source) {
      const objUrl = URL.createObjectURL(fileOrBlob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('無法讀取圖片檔案'));
        el.src = objUrl;
      });
      source = img;
      srcW = img.naturalWidth || img.width;
      srcH = img.naturalHeight || img.height;
      cleanup = () => URL.revokeObjectURL(objUrl);
    }

    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const baseCanvas = document.createElement('canvas');
    baseCanvas.width = targetW;
    baseCanvas.height = targetH;
    const ctx = baseCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetW, targetH);

    if (cleanup) cleanup();

    const baseBlob = skipBlobExport ? fileOrBlob : await canvasToBlob(baseCanvas, 0.9);
    return { baseCanvas, baseBlob, baseW: targetW, baseH: targetH };
  }

  /**
   * Renders a baseCanvas rotated by rot (0 | 90 | 180 | 270)
   * onto a canvas with true swapped width/height.
   */
  async function renderRotatedCanvasUrl(baseCanvas, baseW, baseH, rotation) {
    const rot = ((rotation % 360) + 360) % 360;
    let outCanvas;
    if (rot === 0) {
      outCanvas = baseCanvas;
    } else {
      const swap = rot === 90 || rot === 270;
      outCanvas = document.createElement('canvas');
      outCanvas.width = swap ? baseH : baseW;
      outCanvas.height = swap ? baseW : baseH;
      const ctx = outCanvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);
      ctx.translate(outCanvas.width / 2, outCanvas.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(baseCanvas, -baseW / 2, -baseH / 2);
    }

    const url = await canvasToObjectUrl(outCanvas, 0.92);
    return {
      url,
      effW: outCanvas.width,
      effH: outCanvas.height,
      rotation: rot,
    };
  }

  global.PhotoReportImage = {
    MAX_IMAGE_DIM,
    formatDateYMD,
    extractExifTimestamp,
    canvasToBlob,
    canvasToObjectUrl,
    decodeSourceToBaseCanvas,
    renderRotatedCanvasUrl,
  };
})(window);
