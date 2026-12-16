/* =========================================================
   IndexedDB 自動暫存草稿 & 範本 / 專案檔讀寫模組
   ========================================================= */

(function (global) {
  'use strict';

  const DB_NAME = 'ConstructionPhotoReportDB';
  const DB_VERSION = 1;
  const STORE_DRAFT = 'draft';
  const STORE_PHOTOS = 'photos';
  const PRESETS_KEY = 'photo_report_printer_presets_v1';

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_DRAFT)) {
          db.createObjectStore(STORE_DRAFT, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
          db.createObjectStore(STORE_PHOTOS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Request failed'));
    });
  }

  /**
   * Saves the current draft layout + referenced photo blobs to IndexedDB,
   * and prunes unreferenced photos so storage stays lean.
   */
  async function saveDraft(draftPayload, photoRecords, keepPhotoIds) {
    const db = await openDb();
    const tx = db.transaction([STORE_DRAFT, STORE_PHOTOS], 'readwrite');
    const draftStore = tx.objectStore(STORE_DRAFT);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    draftStore.put({
      key: 'current',
      ...draftPayload,
      updatedAt: Date.now(),
    });

    for (const rec of photoRecords) {
      photoStore.put(rec);
    }

    // Prune orphaned photo records not referenced by current draft or history
    if (keepPhotoIds && keepPhotoIds instanceof Set) {
      const existingKeys = await reqToPromise(photoStore.getAllKeys());
      for (const key of existingKeys) {
        if (!keepPhotoIds.has(key)) {
          photoStore.delete(key);
        }
      }
    }

    await txDone(tx);
  }

  /**
   * Loads the saved draft and its photo records from IndexedDB.
   * Returns { draft, photosMap } or null if no draft exists.
   */
  async function loadDraft() {
    const db = await openDb();
    const tx = db.transaction([STORE_DRAFT, STORE_PHOTOS], 'readonly');
    const draftStore = tx.objectStore(STORE_DRAFT);
    const photoStore = tx.objectStore(STORE_PHOTOS);

    const draft = await reqToPromise(draftStore.get('current'));
    if (!draft || !Array.isArray(draft.pages)) {
      return null;
    }

    const allPhotos = await reqToPromise(photoStore.getAll());
    const photosMap = new Map();
    for (const rec of allPhotos) {
      if (rec && rec.id) {
        photosMap.set(rec.id, rec);
      }
    }

    await txDone(tx);
    return { draft, photosMap };
  }

  /**
   * Clears all draft and photo records in IndexedDB.
   */
  async function clearDraft() {
    const db = await openDb();
    const tx = db.transaction([STORE_DRAFT, STORE_PHOTOS], 'readwrite');
    tx.objectStore(STORE_DRAFT).clear();
    tx.objectStore(STORE_PHOTOS).clear();
    await txDone(tx);
  }

  // =========================================================
  // Header / Company Presets (localStorage)
  // =========================================================

  function loadPresets() {
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function savePresets(presets) {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(presets));
      return true;
    } catch (_) {
      return false;
    }
  }

  // =========================================================
  // Blob <-> DataURL Helpers for Project File Export/Import
  // =========================================================

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Blob 轉換失敗'));
      reader.readAsDataURL(blob);
    });
  }

  async function dataUrlToBlob(dataUrl) {
    const res = await fetch(dataUrl);
    return res.blob();
  }

  function downloadJsonFile(filename, dataObj) {
    const jsonStr = JSON.stringify(dataObj);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  global.PhotoReportStorage = {
    saveDraft,
    loadDraft,
    clearDraft,
    loadPresets,
    savePresets,
    blobToDataUrl,
    dataUrlToBlob,
    downloadJsonFile,
  };
})(window);
