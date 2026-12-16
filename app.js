/* =========================================================
   工程相片附件自動排版列印工具 — 核心邏輯
   支援：批次匯入、EXIF 自動轉正與拍攝日期解析、2/4/6 格版型切換、
        公司/業主範本管理、施工說明列、檔名/時間排序、復原/重做、
        IndexedDB 自動暫存草稿、專案檔匯出/匯入與 A4 精準列印
   ========================================================= */

(function () {
  'use strict';

  const Storage = window.PhotoReportStorage;
  const ImgUtil = window.PhotoReportImage;

  const STORAGE_KEY = 'photo_report_printer_settings_v1';
  const VALID_LAYOUTS = [2, 4, 6];
  const MAX_HISTORY = 30;

  const FONT_MAP = {
    kai: '"DFKai-SB", "BiauKai", "Kaiti TC", "STKaiti", "AR PL UKai TW", serif',
    sans: '"PingFang TC", "Microsoft JhengHei", "Heiti TC", "Noto Sans TC", sans-serif',
    serif: '"PMingLiU", "Songti TC", "STSong", "Noto Serif TC", serif',
    round: '"Yuanti TC", "STYuanti-TC", "Hiragino Maru Gothic ProN", "Microsoft JhengHei", sans-serif',
    fangsong: '"STFangsong", "FangSong", "Songti TC", serif',
  };

  const DEFAULT_TYPO = {
    titleFont: 'kai',
    metaFont: 'kai',
    titleSize: 27,
    subtitleSize: 18,
    metaSize: 13,
  };

  const PRESET_KEYS = [
    'companyName',
    'docSubtitle',
    'clientName',
    'defaultProjectName',
    'titleStyle',
    'titleFont',
    'metaFont',
    'titleSize',
    'subtitleSize',
    'metaSize',
    'logoMode',
    'customLogoDataUrl',
    'numberPrefix',
    'startNumber',
    'zeroPad',
    'showEmptyLabel',
    'continuousNumbering',
    'slotsPerPage',
    'showCaptionBar',
    'autoFillDate',
  ];

  // Default teal circular emblem SVG
  const DEFAULT_LOGO_SVG = `
    <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-label="公司標誌">
      <defs>
        <radialGradient id="tealGrad" cx="42%" cy="38%" r="62%">
          <stop offset="0%" stop-color="#1ca3a8"/>
          <stop offset="100%" stop-color="#0d7a7f"/>
        </radialGradient>
      </defs>
      <circle cx="50" cy="50" r="46" fill="url(#tealGrad)"/>
      <g stroke="#ffffff" stroke-width="5.2" stroke-linecap="round">
        <line x1="50" y1="6" x2="50" y2="38"/>
        <line x1="12" y1="42" x2="88" y2="42"/>
        <line x1="47" y1="44" x2="21" y2="87"/>
        <line x1="53" y1="44" x2="79" y2="87"/>
        <line x1="50" y1="54" x2="50" y2="93"/>
      </g>
    </svg>
  `.trim();

  // =========================================================
  // Application State & Photo Asset Pool
  // =========================================================
  // Immutable decoded photo assets keyed by photoId for fast Undo/Redo & IndexedDB sync:
  // photoId -> { id, name, takenAt, dateStr, baseCanvas, baseBlob, baseW, baseH, urlCache: Map<rot, {url, effW, effH}> }
  const photoPool = new Map();
  const persistedPhotoIds = new Set();

  const state = {
    settings: {
      companyName: '範例工程有限公司',
      docSubtitle: '相片附件',
      clientName: '範例業主名稱',
      defaultProjectName: '【空調設備安裝工程】',
      titleStyle: 'blue-kai',
      titleFont: DEFAULT_TYPO.titleFont,
      metaFont: DEFAULT_TYPO.metaFont,
      titleSize: DEFAULT_TYPO.titleSize,
      subtitleSize: DEFAULT_TYPO.subtitleSize,
      metaSize: DEFAULT_TYPO.metaSize,
      logoMode: 'default', // 'default' | 'custom' | 'none'
      customLogoDataUrl: '',
      autoOrientMode: 'exif', // 'exif' | 'landscape' | 'portrait'
      fitMode: 'contain', // 'contain' | 'cover'
      slotsPerPage: 6, // 6 | 4 | 2
      numberPrefix: '編號:',
      startNumber: 1,
      zeroPad: 2,
      showEmptyLabel: true,
      continuousNumbering: true,
      showCaptionBar: false,
      autoFillDate: true,
    },
    presets: [],
    zoom: 0.82,
    zoomFit: false,
    pages: [],
    undoStack: [],
    redoStack: [],
    pendingSlotTarget: null, // { pageId, slotIdx }
    pendingPageTarget: null, // pageId
    dragSource: null, // { pageId, slotIdx }
  };

  let idCounter = 1;
  function nextId(prefix) {
    return `${prefix}_${Date.now()}_${idCounter++}`;
  }

  function getSlotsPerPage() {
    const n = Number(state.settings.slotsPerPage);
    return VALID_LAYOUTS.includes(n) ? n : 6;
  }

  function createEmptySlot() {
    return {
      photo: null, // { id, name, takenAt, dateStr, baseW, baseH, effW, effH, rotation, fitModeOverride, renderedUrl }
      customLabel: null,
      note: '', // Photo content field right after 編號
      caption: '',
    };
  }

  function createPage(projectName, slotCount) {
    const count = VALID_LAYOUTS.includes(Number(slotCount)) ? Number(slotCount) : getSlotsPerPage();
    return {
      id: nextId('page'),
      projectName: projectName !== undefined ? projectName : state.settings.defaultProjectName,
      slots: Array.from({ length: count }, () => createEmptySlot()),
    };
  }

  // =========================================================
  // DOM References
  // =========================================================
  const els = {
    statsPill: document.getElementById('statsPill'),
    mobileStatsPill: document.getElementById('mobileStatsPill'),
    btnMobileUpload: document.getElementById('btnMobileUpload'),
    btnMobilePrint: document.getElementById('btnMobilePrint'),
    mobileTabBtns: document.querySelectorAll('.mobile-tab-btn'),
    saveStatusPill: document.getElementById('saveStatusPill'),
    globalDropzone: document.getElementById('globalDropzone'),
    globalFileInput: document.getElementById('globalFileInput'),
    dropzoneSub: document.getElementById('dropzoneSub'),
    autoOrientMode: document.getElementById('autoOrientMode'),
    fitMode: document.getElementById('fitMode'),
    btnAutoLandscapeAll: document.getElementById('btnAutoLandscapeAll'),
    btnRotateAllRight: document.getElementById('btnRotateAllRight'),
    btnSortByName: document.getElementById('btnSortByName'),
    btnSortByTime: document.getElementById('btnSortByTime'),
    btnResetRotations: document.getElementById('btnResetRotations'),
    btnClearPhotos: document.getElementById('btnClearPhotos'),
    presetSelect: document.getElementById('presetSelect'),
    btnSavePreset: document.getElementById('btnSavePreset'),
    btnApplyPreset: document.getElementById('btnApplyPreset'),
    btnDeletePreset: document.getElementById('btnDeletePreset'),
    companyName: document.getElementById('companyName'),
    logoPreviewBox: document.getElementById('logoPreviewBox'),
    btnUploadLogo: document.getElementById('btnUploadLogo'),
    btnDefaultLogo: document.getElementById('btnDefaultLogo'),
    btnToggleLogo: document.getElementById('btnToggleLogo'),
    logoFileInput: document.getElementById('logoFileInput'),
    titleStyle: document.getElementById('titleStyle'),
    titleFont: document.getElementById('titleFont'),
    metaFont: document.getElementById('metaFont'),
    titleSizeRange: document.getElementById('titleSizeRange'),
    titleSizeNum: document.getElementById('titleSizeNum'),
    subtitleSizeRange: document.getElementById('subtitleSizeRange'),
    subtitleSizeNum: document.getElementById('subtitleSizeNum'),
    metaSizeRange: document.getElementById('metaSizeRange'),
    metaSizeNum: document.getElementById('metaSizeNum'),
    btnResetTypo: document.getElementById('btnResetTypo'),
    docSubtitle: document.getElementById('docSubtitle'),
    clientName: document.getElementById('clientName'),
    defaultProjectName: document.getElementById('defaultProjectName'),
    btnApplyProjectAll: document.getElementById('btnApplyProjectAll'),
    slotsPerPage: document.getElementById('slotsPerPage'),
    numberPrefix: document.getElementById('numberPrefix'),
    startNumber: document.getElementById('startNumber'),
    zeroPad: document.getElementById('zeroPad'),
    showEmptyLabel: document.getElementById('showEmptyLabel'),
    continuousNumbering: document.getElementById('continuousNumbering'),
    showCaptionBar: document.getElementById('showCaptionBar'),
    autoFillDate: document.getElementById('autoFillDate'),
    btnFillAllDates: document.getElementById('btnFillAllDates'),
    btnExportProject: document.getElementById('btnExportProject'),
    btnImportProject: document.getElementById('btnImportProject'),
    btnClearDraft: document.getElementById('btnClearDraft'),
    btnAddPage: document.getElementById('btnAddPage'),
    btnCompactPhotos: document.getElementById('btnCompactPhotos'),
    btnUndo: document.getElementById('btnUndo'),
    btnRedo: document.getElementById('btnRedo'),
    btnPrint: document.getElementById('btnPrint'),
    previewScroll: document.getElementById('previewScroll'),
    pagesStage: document.getElementById('pagesStage'),
    slotFileInput: document.getElementById('slotFileInput'),
    pageFileInput: document.getElementById('pageFileInput'),
    projectFileInput: document.getElementById('projectFileInput'),
    toast: document.getElementById('toast'),
    zoomBtns: document.querySelectorAll('.zoom-btn'),
  };

  // =========================================================
  // Toast & Save Status Indicator
  // =========================================================
  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.remove('show');
    }, 2600);
  }

  function setSaveStatus(text, statusClass = '') {
    if (!els.saveStatusPill) return;
    els.saveStatusPill.textContent = text;
    els.saveStatusPill.classList.remove('is-saving', 'is-error');
    if (statusClass) els.saveStatusPill.classList.add(statusClass);
  }

  function formatTimeHM(date = new Date()) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  // =========================================================
  // Persistence: Settings (localStorage) & Presets
  // =========================================================
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      Object.assign(state.settings, saved);
      if (!VALID_LAYOUTS.includes(Number(state.settings.slotsPerPage))) {
        state.settings.slotsPerPage = 6;
      } else {
        state.settings.slotsPerPage = Number(state.settings.slotsPerPage);
      }
    } catch (_) {
      // Ignore storage errors
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
    } catch (_) {
      // Ignore quota errors
    }
  }

  function syncControlsFromState() {
    const s = state.settings;
    els.companyName.value = s.companyName;
    els.docSubtitle.value = s.docSubtitle;
    els.clientName.value = s.clientName;
    els.defaultProjectName.value = s.defaultProjectName;
    els.titleStyle.value = s.titleStyle;
    els.titleFont.value = s.titleFont in FONT_MAP ? s.titleFont : DEFAULT_TYPO.titleFont;
    els.metaFont.value = s.metaFont in FONT_MAP ? s.metaFont : DEFAULT_TYPO.metaFont;
    els.titleSizeRange.value = String(s.titleSize);
    els.titleSizeNum.value = String(s.titleSize);
    els.subtitleSizeRange.value = String(s.subtitleSize);
    els.subtitleSizeNum.value = String(s.subtitleSize);
    els.metaSizeRange.value = String(s.metaSize);
    els.metaSizeNum.value = String(s.metaSize);
    els.autoOrientMode.value = s.autoOrientMode;
    els.fitMode.value = s.fitMode;
    els.slotsPerPage.value = String(getSlotsPerPage());
    els.numberPrefix.value = s.numberPrefix;
    els.startNumber.value = s.startNumber;
    els.zeroPad.value = String(s.zeroPad);
    els.showEmptyLabel.checked = Boolean(s.showEmptyLabel);
    els.continuousNumbering.checked = Boolean(s.continuousNumbering);
    els.showCaptionBar.checked = Boolean(s.showCaptionBar);
    els.autoFillDate.checked = Boolean(s.autoFillDate);
    if (els.dropzoneSub) {
      els.dropzoneSub.textContent = `自動依序填入格子並自動分頁（每頁 ${getSlotsPerPage()} 張）`;
    }
    updateLogoPreview();
    applyTypography();
  }

  function applyTypography() {
    const s = state.settings;
    const root = document.documentElement.style;
    root.setProperty('--doc-title-font', FONT_MAP[s.titleFont] || FONT_MAP.kai);
    root.setProperty('--doc-meta-font', FONT_MAP[s.metaFont] || FONT_MAP.kai);
    root.setProperty('--doc-title-size', `${s.titleSize}pt`);
    root.setProperty('--doc-subtitle-size', `${s.subtitleSize}pt`);
    root.setProperty('--doc-meta-size', `${s.metaSize}pt`);
  }

  function updateLogoPreview() {
    const s = state.settings;
    if (s.logoMode === 'none') {
      els.logoPreviewBox.innerHTML = '<span style="font-size:11px;color:#94a3b8;">無</span>';
      els.btnToggleLogo.textContent = '顯示';
    } else if (s.logoMode === 'custom' && s.customLogoDataUrl) {
      els.logoPreviewBox.innerHTML = `<img src="${s.customLogoDataUrl}" alt="自訂 Logo">`;
      els.btnToggleLogo.textContent = '隱藏';
    } else {
      els.logoPreviewBox.innerHTML = DEFAULT_LOGO_SVG;
      els.btnToggleLogo.textContent = '隱藏';
    }
  }

  function renderPresetsSelect(selectedId = '') {
    const list = state.presets;
    els.presetSelect.innerHTML = '';
    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '尚無已儲存範本';
      els.presetSelect.appendChild(opt);
      els.btnApplyPreset.disabled = true;
      els.btnDeletePreset.disabled = true;
      return;
    }

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = `選擇範本（共 ${list.length} 組）...`;
    els.presetSelect.appendChild(placeholder);

    list.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      els.presetSelect.appendChild(opt);
    });

    if (selectedId && list.some((p) => p.id === selectedId)) {
      els.presetSelect.value = selectedId;
    }
    const hasSelection = Boolean(els.presetSelect.value);
    els.btnApplyPreset.disabled = !hasSelection;
    els.btnDeletePreset.disabled = !hasSelection;
  }

  function saveCurrentAsPreset() {
    const defaultName = [state.settings.companyName, state.settings.clientName]
      .map((t) => (t || '').trim())
      .filter(Boolean)
      .join(' - ') || '自訂範本';
    const input = window.prompt('請輸入範本名稱（若與現有同名將會覆蓋更新）：', defaultName);
    if (input === null) return;
    const name = input.trim();
    if (!name) {
      showToast('範本名稱不可為空白');
      return;
    }

    const data = {};
    PRESET_KEYS.forEach((k) => {
      data[k] = state.settings[k];
    });

    const existing = state.presets.find((p) => p.name === name);
    let targetId;
    if (existing) {
      existing.data = data;
      existing.updatedAt = Date.now();
      targetId = existing.id;
    } else {
      targetId = nextId('preset');
      state.presets.unshift({
        id: targetId,
        name,
        data,
        updatedAt: Date.now(),
      });
    }

    const ok = Storage.savePresets(state.presets);
    renderPresetsSelect(targetId);
    showToast(ok ? `已儲存範本「${name}」` : '範本儲存失敗（可能因瀏覽器空間不足）');
  }

  function applySelectedPreset() {
    const id = els.presetSelect.value;
    const preset = state.presets.find((p) => p.id === id);
    if (!preset) {
      showToast('請先選擇要套用的範本');
      return;
    }
    const prevSlots = getSlotsPerPage();
    PRESET_KEYS.forEach((k) => {
      if (preset.data && preset.data[k] !== undefined) {
        state.settings[k] = preset.data[k];
      }
    });
    const newSlots = getSlotsPerPage();
    saveSettings();
    syncControlsFromState();

    if (newSlots !== prevSlots) {
      reflowPagesToSlotCount(newSlots, true);
    } else {
      renderAll();
      scheduleDraftSave();
    }
    showToast(`已套用範本「${preset.name}」`);
  }

  function deleteSelectedPreset() {
    const id = els.presetSelect.value;
    const idx = state.presets.findIndex((p) => p.id === id);
    if (idx === -1) return;
    const target = state.presets[idx];
    if (!window.confirm(`確定要刪除範本「${target.name}」嗎？`)) return;
    state.presets.splice(idx, 1);
    Storage.savePresets(state.presets);
    renderPresetsSelect();
    showToast(`已刪除範本「${target.name}」`);
  }

  // =========================================================
  // Photo Pool & Cached Rotation Renderer
  // =========================================================

  function registerPhotoAsset(asset) {
    if (!asset.urlCache) {
      asset.urlCache = new Map();
    }
    photoPool.set(asset.id, asset);
    return asset;
  }

  function revokeAssetUrls(asset) {
    if (!asset || !asset.urlCache) return;
    for (const entry of asset.urlCache.values()) {
      if (entry && entry.url && entry.url.startsWith('blob:')) {
        URL.revokeObjectURL(entry.url);
      }
    }
    asset.urlCache.clear();
  }

  async function ensureRenderedPhoto(photoRef) {
    const asset = photoPool.get(photoRef.id);
    if (!asset) return photoRef;
    const rot = ((photoRef.rotation % 360) + 360) % 360;
    photoRef.rotation = rot;

    let cached = asset.urlCache.get(rot);
    if (!cached) {
      cached = await ImgUtil.renderRotatedCanvasUrl(asset.baseCanvas, asset.baseW, asset.baseH, rot);
      asset.urlCache.set(rot, cached);
    }
    photoRef.renderedUrl = cached.url;
    photoRef.effW = cached.effW;
    photoRef.effH = cached.effH;
    photoRef.baseW = asset.baseW;
    photoRef.baseH = asset.baseH;
    photoRef.name = asset.name;
    photoRef.takenAt = asset.takenAt;
    photoRef.dateStr = asset.dateStr;
    return photoRef;
  }

  function computeInitialRotation(baseW, baseH) {
    const mode = state.settings.autoOrientMode;
    if (mode === 'landscape' && baseH > baseW) {
      return 90;
    }
    if (mode === 'portrait' && baseW > baseH) {
      return 90;
    }
    return 0;
  }

  async function buildPhotoFromFile(file) {
    const [decoded, exifTs] = await Promise.all([
      ImgUtil.decodeSourceToBaseCanvas(file),
      ImgUtil.extractExifTimestamp(file),
    ]);
    const takenAt = exifTs || file.lastModified || Date.now();
    const dateStr = ImgUtil.formatDateYMD(takenAt);
    const id = nextId('photo');

    registerPhotoAsset({
      id,
      name: file.name,
      takenAt,
      dateStr,
      baseCanvas: decoded.baseCanvas,
      baseBlob: decoded.baseBlob,
      baseW: decoded.baseW,
      baseH: decoded.baseH,
      urlCache: new Map(),
    });

    const initialRotation = computeInitialRotation(decoded.baseW, decoded.baseH);
    const photoRef = {
      id,
      name: file.name,
      takenAt,
      dateStr,
      baseW: decoded.baseW,
      baseH: decoded.baseH,
      effW: decoded.baseW,
      effH: decoded.baseH,
      rotation: initialRotation,
      fitModeOverride: null,
      renderedUrl: '',
    };
    await ensureRenderedPhoto(photoRef);
    return photoRef;
  }

  // =========================================================
  // Undo / Redo History Engine
  // =========================================================

  function captureSnapshot() {
    return {
      slotsPerPage: getSlotsPerPage(),
      pages: state.pages.map((p) => ({
        id: p.id,
        projectName: p.projectName,
        slots: p.slots.map((s) => ({
          photo: s.photo
            ? {
                id: s.photo.id,
                rotation: s.photo.rotation,
                fitModeOverride: s.photo.fitModeOverride,
              }
            : null,
          customLabel: s.customLabel,
          note: s.note || '',
          caption: s.caption || '',
        })),
      })),
    };
  }

  function updateHistoryButtons() {
    if (els.btnUndo) els.btnUndo.disabled = state.undoStack.length === 0;
    if (els.btnRedo) els.btnRedo.disabled = state.redoStack.length === 0;
  }

  function pushHistory() {
    state.undoStack.push(captureSnapshot());
    if (state.undoStack.length > MAX_HISTORY) {
      state.undoStack.shift();
    }
    state.redoStack = [];
    updateHistoryButtons();
  }

  async function applySnapshot(snap) {
    const slotCount = VALID_LAYOUTS.includes(Number(snap.slotsPerPage)) ? Number(snap.slotsPerPage) : 6;
    state.settings.slotsPerPage = slotCount;
    saveSettings();
    syncControlsFromState();

    const restoredPages = [];
    for (const p of snap.pages) {
      const slots = [];
      for (let i = 0; i < slotCount; i++) {
        const rawSlot = p.slots[i];
        if (rawSlot && rawSlot.photo && photoPool.has(rawSlot.photo.id)) {
          const ref = {
            id: rawSlot.photo.id,
            rotation: rawSlot.photo.rotation || 0,
            fitModeOverride: rawSlot.photo.fitModeOverride || null,
            renderedUrl: '',
          };
          await ensureRenderedPhoto(ref);
          slots.push({
            photo: ref,
            customLabel: rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
            note: rawSlot.note || '',
            caption: rawSlot.caption || '',
          });
        } else {
          slots.push({
            photo: null,
            customLabel: rawSlot && rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
            note: (rawSlot && rawSlot.note) || '',
            caption: (rawSlot && rawSlot.caption) || '',
          });
        }
      }
      restoredPages.push({
        id: p.id || nextId('page'),
        projectName: p.projectName !== undefined ? p.projectName : state.settings.defaultProjectName,
        slots,
      });
    }

    state.pages = restoredPages.length ? restoredPages : [createPage(state.settings.defaultProjectName, slotCount)];
    renderAll();
    updateHistoryButtons();
    scheduleDraftSave();
  }

  async function undo() {
    if (!state.undoStack.length) return;
    const current = captureSnapshot();
    const prev = state.undoStack.pop();
    state.redoStack.push(current);
    await applySnapshot(prev);
    showToast('已復原上一步操作');
  }

  async function redo() {
    if (!state.redoStack.length) return;
    const current = captureSnapshot();
    const next = state.redoStack.pop();
    state.undoStack.push(current);
    await applySnapshot(next);
    showToast('已重做操作');
  }

  // =========================================================
  // IndexedDB Auto-Save & Restore
  // =========================================================

  let draftSaveTimer = null;
  let draftSaving = false;
  let draftSaveQueued = false;

  function collectReferencedPhotoIds() {
    const keep = new Set();
    const scanPages = (pages) => {
      for (const p of pages) {
        for (const s of p.slots) {
          if (s.photo && s.photo.id) keep.add(s.photo.id);
        }
      }
    };
    scanPages(state.pages);
    state.undoStack.forEach((snap) => scanPages(snap.pages));
    state.redoStack.forEach((snap) => scanPages(snap.pages));
    return keep;
  }

  function pruneUnusedPoolAssets(keepIds) {
    for (const [id, asset] of photoPool.entries()) {
      if (!keepIds.has(id)) {
        revokeAssetUrls(asset);
        photoPool.delete(id);
        persistedPhotoIds.delete(id);
      }
    }
  }

  function scheduleDraftSave() {
    setSaveStatus('儲存中...', 'is-saving');
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      flushDraftSave();
    }, 550);
  }

  async function flushDraftSave() {
    if (draftSaving) {
      draftSaveQueued = true;
      return;
    }
    draftSaving = true;
    try {
      const snap = captureSnapshot();
      const keepIds = collectReferencedPhotoIds();
      const newRecords = [];

      for (const id of keepIds) {
        if (!persistedPhotoIds.has(id) && photoPool.has(id)) {
          const asset = photoPool.get(id);
          newRecords.push({
            id: asset.id,
            name: asset.name,
            takenAt: asset.takenAt,
            dateStr: asset.dateStr,
            baseW: asset.baseW,
            baseH: asset.baseH,
            blob: asset.baseBlob,
          });
        }
      }

      await Storage.saveDraft(
        {
          version: 2,
          slotsPerPage: snap.slotsPerPage,
          pages: snap.pages,
        },
        newRecords,
        keepIds
      );

      newRecords.forEach((r) => persistedPhotoIds.add(r.id));
      pruneUnusedPoolAssets(keepIds);
      setSaveStatus(`已自動暫存 ${formatTimeHM()}`);
    } catch (_) {
      setSaveStatus('本機暫存不可用', 'is-error');
    } finally {
      draftSaving = false;
      if (draftSaveQueued) {
        draftSaveQueued = false;
        flushDraftSave();
      }
    }
  }

  async function restoreDraftOnInit() {
    try {
      const loaded = await Storage.loadDraft();
      if (!loaded || !loaded.draft || !loaded.draft.pages || !loaded.draft.pages.length) {
        return false;
      }

      const { draft, photosMap } = loaded;
      // Decode referenced photo blobs back into photoPool
      const neededIds = new Set();
      draft.pages.forEach((p) => {
        (p.slots || []).forEach((s) => {
          if (s && s.photo && s.photo.id) neededIds.add(s.photo.id);
        });
      });

      let restoredPhotos = 0;
      for (const id of neededIds) {
        const rec = photosMap.get(id);
        if (!rec || !rec.blob) continue;
        try {
          const decoded = await ImgUtil.decodeSourceToBaseCanvas(rec.blob, { skipBlobExport: true });
          registerPhotoAsset({
            id: rec.id,
            name: rec.name || 'photo.jpg',
            takenAt: rec.takenAt || 0,
            dateStr: rec.dateStr || ImgUtil.formatDateYMD(rec.takenAt),
            baseCanvas: decoded.baseCanvas,
            baseBlob: rec.blob,
            baseW: decoded.baseW,
            baseH: decoded.baseH,
            urlCache: new Map(),
          });
          persistedPhotoIds.add(rec.id);
          restoredPhotos++;
        } catch (_) {
          // Skip unreadable cached photo
        }
      }

      // Apply snapshot without pushing to undo
      const slotCount = VALID_LAYOUTS.includes(Number(draft.slotsPerPage))
        ? Number(draft.slotsPerPage)
        : getSlotsPerPage();
      state.settings.slotsPerPage = slotCount;
      syncControlsFromState();

      const restoredPages = [];
      for (const p of draft.pages) {
        const slots = [];
        for (let i = 0; i < slotCount; i++) {
          const rawSlot = (p.slots || [])[i];
          if (rawSlot && rawSlot.photo && photoPool.has(rawSlot.photo.id)) {
            const ref = {
              id: rawSlot.photo.id,
              rotation: rawSlot.photo.rotation || 0,
              fitModeOverride: rawSlot.photo.fitModeOverride || null,
              renderedUrl: '',
            };
            await ensureRenderedPhoto(ref);
            slots.push({
              photo: ref,
              customLabel: rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
              note: rawSlot.note || '',
              caption: rawSlot.caption || '',
            });
          } else {
            slots.push({
              photo: null,
              customLabel: rawSlot && rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
              note: (rawSlot && rawSlot.note) || '',
              caption: (rawSlot && rawSlot.caption) || '',
            });
          }
        }
        restoredPages.push({
          id: p.id || nextId('page'),
          projectName: p.projectName !== undefined ? p.projectName : state.settings.defaultProjectName,
          slots,
        });
      }

      state.pages = restoredPages;
      if (draft.updatedAt) {
        setSaveStatus(`已載入暫存 ${formatTimeHM(new Date(draft.updatedAt))}`);
      }
      if (restoredPhotos > 0 || restoredPages.length > 1) {
        showToast(`已自動恢復上次草稿（${restoredPages.length} 頁・${restoredPhotos} 張照片）`);
      }
      return true;
    } catch (_) {
      setSaveStatus('本機暫存不可用', 'is-error');
      return false;
    }
  }

  async function clearLocalDraftAndReset() {
    if (!window.confirm('確定要清除瀏覽器本機暫存草稿並重設所有照片與頁面嗎？')) return;
    for (const asset of photoPool.values()) {
      revokeAssetUrls(asset);
    }
    photoPool.clear();
    persistedPhotoIds.clear();
    state.undoStack = [];
    state.redoStack = [];
    state.pages = [createPage(state.settings.defaultProjectName)];
    updateHistoryButtons();
    renderAll();
    try {
      await Storage.clearDraft();
      setSaveStatus('已清除本機草稿');
    } catch (_) {
      setSaveStatus('本機暫存不可用', 'is-error');
    }
    showToast('已清除本機草稿並重設頁面');
  }

  // =========================================================
  // Project File Export / Import (.json)
  // =========================================================

  async function exportProjectFile() {
    showToast('正在打包專案檔...');
    try {
      const snap = captureSnapshot();
      const photosObj = {};
      for (const p of snap.pages) {
        for (const s of p.slots) {
          if (s.photo && s.photo.id && !photosObj[s.photo.id]) {
            const asset = photoPool.get(s.photo.id);
            if (asset && asset.baseBlob) {
              const dataUrl = await Storage.blobToDataUrl(asset.baseBlob);
              photosObj[asset.id] = {
                id: asset.id,
                name: asset.name,
                takenAt: asset.takenAt,
                dateStr: asset.dateStr,
                baseW: asset.baseW,
                baseH: asset.baseH,
                dataUrl,
              };
            }
          }
        }
      }

      const payload = {
        format: 'construction-photo-report',
        version: 2,
        exportedAt: new Date().toISOString(),
        settings: { ...state.settings },
        slotsPerPage: snap.slotsPerPage,
        pages: snap.pages,
        photos: photosObj,
      };

      const d = new Date();
      const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      const client = (state.settings.clientName || '工程相片').trim().replace(/[\\/:*?"<>|]/g, '_');
      const sub = (state.settings.docSubtitle || '相片附件').trim().replace(/[\\/:*?"<>|]/g, '_');
      Storage.downloadJsonFile(`${client}_${sub}_${ymd}.json`, payload);
      showToast(`已匯出專案檔（含 ${Object.keys(photosObj).length} 張照片）`);
    } catch (_) {
      showToast('專案檔匯出失敗，請稍後再試');
    }
  }

  async function importProjectFile(file) {
    if (!file) return;
    showToast('正在讀取並還原專案檔...');
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || data.format !== 'construction-photo-report' || !Array.isArray(data.pages)) {
        showToast('專案檔格式不符，請選擇由此工具匯出的 .json 檔案');
        return;
      }

      pushHistory();

      // Merge settings
      if (data.settings && typeof data.settings === 'object') {
        Object.assign(state.settings, data.settings);
      }
      const slotCount = VALID_LAYOUTS.includes(Number(data.slotsPerPage || state.settings.slotsPerPage))
        ? Number(data.slotsPerPage || state.settings.slotsPerPage)
        : 6;
      state.settings.slotsPerPage = slotCount;
      saveSettings();
      syncControlsFromState();

      // Decode photos
      const photoMap = data.photos || {};
      const idRemap = new Map();
      let importedCount = 0;

      for (const [oldId, rec] of Object.entries(photoMap)) {
        if (!rec || !rec.dataUrl) continue;
        try {
          const blob = await Storage.dataUrlToBlob(rec.dataUrl);
          const decoded = await ImgUtil.decodeSourceToBaseCanvas(blob, { skipBlobExport: true });
          const newPhotoId = nextId('photo');
          idRemap.set(oldId, newPhotoId);
          registerPhotoAsset({
            id: newPhotoId,
            name: rec.name || 'photo.jpg',
            takenAt: rec.takenAt || 0,
            dateStr: rec.dateStr || ImgUtil.formatDateYMD(rec.takenAt),
            baseCanvas: decoded.baseCanvas,
            baseBlob: blob,
            baseW: decoded.baseW,
            baseH: decoded.baseH,
            urlCache: new Map(),
          });
          importedCount++;
        } catch (_) {
          // Skip broken entry
        }
      }

      const restoredPages = [];
      for (const p of data.pages) {
        const slots = [];
        for (let i = 0; i < slotCount; i++) {
          const rawSlot = (p.slots || [])[i];
          const mappedId = rawSlot && rawSlot.photo ? idRemap.get(rawSlot.photo.id) : null;
          if (mappedId && photoPool.has(mappedId)) {
            const ref = {
              id: mappedId,
              rotation: rawSlot.photo.rotation || 0,
              fitModeOverride: rawSlot.photo.fitModeOverride || null,
              renderedUrl: '',
            };
            await ensureRenderedPhoto(ref);
            slots.push({
              photo: ref,
              customLabel: rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
              note: rawSlot.note || '',
              caption: rawSlot.caption || '',
            });
          } else {
            slots.push({
              photo: null,
              customLabel: rawSlot && rawSlot.customLabel !== undefined ? rawSlot.customLabel : null,
              note: (rawSlot && rawSlot.note) || '',
              caption: (rawSlot && rawSlot.caption) || '',
            });
          }
        }
        restoredPages.push({
          id: nextId('page'),
          projectName: p.projectName !== undefined ? p.projectName : state.settings.defaultProjectName,
          slots,
        });
      }

      state.pages = restoredPages.length ? restoredPages : [createPage(state.settings.defaultProjectName, slotCount)];
      renderAll();
      scheduleDraftSave();
      showToast(`已成功還原專案檔（${state.pages.length} 頁・${importedCount} 張照片）`);
    } catch (_) {
      showToast('無法解析專案檔，請確認檔案未損毀');
    }
  }

  // =========================================================
  // Photo Insertion, Layout Switching, Sorting & Page Helpers
  // =========================================================

  function filterImageFiles(fileList) {
    return Array.from(fileList || []).filter((f) => {
      if (f.type && f.type.startsWith('image/')) return true;
      return /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(f.name);
    });
  }

  function assignPhotoToSlot(slot, photo) {
    slot.photo = photo;
    if (state.settings.autoFillDate && !slot.caption && photo.dateStr) {
      slot.caption = `拍攝日期：${photo.dateStr}`;
    }
  }

  async function importFiles(fileList, options = {}) {
    const files = filterImageFiles(fileList);
    if (!files.length) {
      showToast('未偵測到支援的圖片檔案（支援 JPG / PNG / WebP）');
      return;
    }

    showToast(`正在處理 ${files.length} 張照片...`);

    const decodedPhotos = [];
    let failedCount = 0;
    for (const file of files) {
      try {
        const photo = await buildPhotoFromFile(file);
        decodedPhotos.push(photo);
      } catch (_) {
        failedCount++;
      }
    }

    if (!decodedPhotos.length) {
      showToast('圖片讀取失敗，請確認檔案格式（如為 HEIC 請先轉 JPG）');
      return;
    }

    pushHistory();

    const slotsPerPage = getSlotsPerPage();
    const { targetPageId = null, targetSlotIdx = null, replaceTarget = false } = options;

    if (targetPageId !== null && targetSlotIdx !== null) {
      let pageIdx = state.pages.findIndex((p) => p.id === targetPageId);
      if (pageIdx === -1) pageIdx = 0;
      const baseProject = state.pages[pageIdx].projectName;
      let slotIdx = targetSlotIdx;

      for (let i = 0; i < decodedPhotos.length; i++) {
        if (i === 0 && replaceTarget) {
          state.pages[pageIdx].slots[slotIdx].caption = '';
          assignPhotoToSlot(state.pages[pageIdx].slots[slotIdx], decodedPhotos[i]);
          slotIdx++;
          continue;
        }
        while (true) {
          if (slotIdx >= slotsPerPage) {
            pageIdx++;
            slotIdx = 0;
            if (pageIdx >= state.pages.length) {
              state.pages.push(createPage(baseProject, slotsPerPage));
            }
          }
          if (!state.pages[pageIdx].slots[slotIdx].photo) {
            assignPhotoToSlot(state.pages[pageIdx].slots[slotIdx], decodedPhotos[i]);
            slotIdx++;
            break;
          }
          slotIdx++;
        }
      }
    } else if (targetPageId !== null) {
      let pageIdx = state.pages.findIndex((p) => p.id === targetPageId);
      if (pageIdx === -1) pageIdx = state.pages.length - 1;
      const sectionProject = state.pages[pageIdx].projectName;

      let pIdx = pageIdx;
      for (const photo of decodedPhotos) {
        let placed = false;
        for (let s = 0; s < slotsPerPage; s++) {
          if (!state.pages[pIdx].slots[s].photo) {
            assignPhotoToSlot(state.pages[pIdx].slots[s], photo);
            placed = true;
            break;
          }
        }
        if (!placed) {
          const newPage = createPage(sectionProject, slotsPerPage);
          assignPhotoToSlot(newPage.slots[0], photo);
          state.pages.splice(pIdx + 1, 0, newPage);
          pIdx++;
        }
      }
    } else {
      if (state.pages.length === 0) {
        state.pages.push(createPage(state.settings.defaultProjectName, slotsPerPage));
      }
      let pIdx = state.pages.length - 1;
      const lastPage = state.pages[pIdx];
      let lastOccupied = -1;
      for (let s = 0; s < slotsPerPage; s++) {
        if (lastPage.slots[s].photo) lastOccupied = s;
      }
      let sIdx = lastOccupied + 1;

      for (const photo of decodedPhotos) {
        if (sIdx >= slotsPerPage) {
          const newPage = createPage(
            state.pages[pIdx].projectName || state.settings.defaultProjectName,
            slotsPerPage
          );
          state.pages.push(newPage);
          pIdx = state.pages.length - 1;
          sIdx = 0;
        }
        assignPhotoToSlot(state.pages[pIdx].slots[sIdx], photo);
        sIdx++;
      }
    }

    renderAll();
    scheduleDraftSave();
    if (isMobileViewport()) {
      setMobileTab('preview');
    }
    const okMsg = `已成功匯入 ${decodedPhotos.length} 張照片並自動排版`;
    showToast(failedCount > 0 ? `${okMsg}（${failedCount} 張無法讀取）` : okMsg);
  }

  function reflowPagesToSlotCount(newCount, recordUndo = true) {
    if (!VALID_LAYOUTS.includes(newCount)) return;
    if (recordUndo) pushHistory();

    state.settings.slotsPerPage = newCount;
    saveSettings();
    syncControlsFromState();

    const nextPages = [];
    for (const page of state.pages) {
      const filled = page.slots.filter((s) => s.photo !== null);
      if (filled.length === 0) {
        // Keep empty page only if no other pages exist yet
        if (state.pages.length === 1) {
          nextPages.push(createPage(page.projectName, newCount));
        }
        continue;
      }
      for (let i = 0; i < filled.length; i += newCount) {
        const chunk = filled.slice(i, i + newCount);
        const np = createPage(page.projectName, newCount);
        chunk.forEach((item, idx) => {
          np.slots[idx] = {
            photo: item.photo,
            customLabel: item.customLabel,
            note: item.note || '',
            caption: item.caption || '',
          };
        });
        nextPages.push(np);
      }
    }

    state.pages = nextPages.length ? nextPages : [createPage(state.settings.defaultProjectName, newCount)];
    renderAll();
    scheduleDraftSave();
  }

  async function rotateSlotPhoto(pageId, slotIdx, deltaDeg) {
    const page = state.pages.find((p) => p.id === pageId);
    if (!page) return;
    const photo = page.slots[slotIdx]?.photo;
    if (!photo) return;
    pushHistory();
    photo.rotation = (photo.rotation + deltaDeg + 360) % 360;
    await ensureRenderedPhoto(photo);
    renderAll();
    scheduleDraftSave();
  }

  function toggleSlotFitMode(pageId, slotIdx) {
    const page = state.pages.find((p) => p.id === pageId);
    if (!page) return;
    const photo = page.slots[slotIdx]?.photo;
    if (!photo) return;
    pushHistory();
    const current = photo.fitModeOverride || state.settings.fitMode;
    photo.fitModeOverride = current === 'contain' ? 'cover' : 'contain';
    renderAll();
    scheduleDraftSave();
    showToast(photo.fitModeOverride === 'cover' ? '此張已切換為「填滿格子」' : '此張已切換為「完整顯示」');
  }

  function deleteSlotPhoto(pageId, slotIdx) {
    const page = state.pages.find((p) => p.id === pageId);
    if (!page) return;
    const slot = page.slots[slotIdx];
    if (!slot || !slot.photo) return;
    pushHistory();
    slot.photo = null;
    slot.note = '';
    slot.caption = '';
    renderAll();
    scheduleDraftSave();
  }

  function swapOrMoveSlots(src, dst) {
    if (src.pageId === dst.pageId && src.slotIdx === dst.slotIdx) return;
    const srcPage = state.pages.find((p) => p.id === src.pageId);
    const dstPage = state.pages.find((p) => p.id === dst.pageId);
    if (!srcPage || !dstPage) return;

    pushHistory();
    const srcSlot = srcPage.slots[src.slotIdx];
    const dstSlot = dstPage.slots[dst.slotIdx];

    const tempPhoto = dstSlot.photo;
    const tempNote = dstSlot.note;
    const tempCaption = dstSlot.caption;
    dstSlot.photo = srcSlot.photo;
    dstSlot.note = srcSlot.note;
    dstSlot.caption = srcSlot.caption;
    srcSlot.photo = tempPhoto;
    srcSlot.note = tempNote;
    srcSlot.caption = tempCaption;

    renderAll();
    scheduleDraftSave();
    showToast('已更新照片順序');
  }

  function compactAllPhotos() {
    const allItems = [];
    for (const page of state.pages) {
      for (const slot of page.slots) {
        if (slot.photo) {
          allItems.push({ photo: slot.photo, note: slot.note || '', caption: slot.caption || '' });
        }
      }
    }
    if (!allItems.length) {
      showToast('目前沒有照片可重排');
      return;
    }

    pushHistory();
    const slotsPerPage = getSlotsPerPage();
    const neededPages = Math.max(1, Math.ceil(allItems.length / slotsPerPage));

    const newPages = [];
    for (let p = 0; p < neededPages; p++) {
      const existingProject = state.pages[p]?.projectName ?? state.settings.defaultProjectName;
      newPages.push(createPage(existingProject, slotsPerPage));
    }

    allItems.forEach((item, idx) => {
      const pIdx = Math.floor(idx / slotsPerPage);
      const sIdx = idx % slotsPerPage;
      newPages[pIdx].slots[sIdx].photo = item.photo;
      newPages[pIdx].slots[sIdx].note = item.note;
      newPages[pIdx].slots[sIdx].caption = item.caption;
    });

    state.pages = newPages;
    renderAll();
    scheduleDraftSave();
    showToast('已緊密重排所有照片');
  }

  function sortAllPhotos(byMode) {
    const allItems = [];
    for (const page of state.pages) {
      for (const slot of page.slots) {
        if (slot.photo) {
          allItems.push({
            photo: slot.photo,
            note: slot.note || '',
            caption: slot.caption || '',
            customLabel: slot.customLabel,
          });
        }
      }
    }
    if (allItems.length < 2) {
      showToast('至少需要 2 張照片才能排序');
      return;
    }

    pushHistory();
    allItems.sort((a, b) => {
      if (byMode === 'time') {
        const diff = (a.photo.takenAt || 0) - (b.photo.takenAt || 0);
        if (diff !== 0) return diff;
      }
      return (a.photo.name || '').localeCompare(b.photo.name || '', undefined, {
        numeric: true,
        sensitivity: 'base',
      });
    });

    const slotsPerPage = getSlotsPerPage();
    const neededPages = Math.max(1, Math.ceil(allItems.length / slotsPerPage));
    const newPages = [];
    for (let p = 0; p < neededPages; p++) {
      const existingProject = state.pages[p]?.projectName ?? state.settings.defaultProjectName;
      newPages.push(createPage(existingProject, slotsPerPage));
    }

    allItems.forEach((item, idx) => {
      const pIdx = Math.floor(idx / slotsPerPage);
      const sIdx = idx % slotsPerPage;
      newPages[pIdx].slots[sIdx].photo = item.photo;
      newPages[pIdx].slots[sIdx].note = item.note;
      newPages[pIdx].slots[sIdx].caption = item.caption;
      newPages[pIdx].slots[sIdx].customLabel = item.customLabel;
    });

    state.pages = newPages;
    renderAll();
    scheduleDraftSave();
    showToast(byMode === 'time' ? '已依拍攝時間由舊到新排序' : '已依檔案名稱自然順序排序');
  }

  function fillAllEmptyDates() {
    let filledCount = 0;
    let hasPhotos = false;
    for (const p of state.pages) {
      for (const s of p.slots) {
        if (s.photo) {
          hasPhotos = true;
          if (!s.caption && s.photo.dateStr) {
            filledCount++;
          }
        }
      }
    }
    if (!hasPhotos) {
      showToast('目前尚未匯入照片');
      return;
    }

    pushHistory();
    for (const p of state.pages) {
      for (const s of p.slots) {
        if (s.photo && !s.caption && s.photo.dateStr) {
          s.caption = `拍攝日期：${s.photo.dateStr}`;
        }
      }
    }
    if (!state.settings.showCaptionBar) {
      state.settings.showCaptionBar = true;
      els.showCaptionBar.checked = true;
      saveSettings();
    }
    renderAll();
    scheduleDraftSave();
    showToast(filledCount > 0 ? `已為 ${filledCount} 張照片填入拍攝日期` : '所有照片皆已有說明內容');
  }

  async function batchTransformPhotos(mode) {
    const photos = [];
    for (const p of state.pages) {
      for (const s of p.slots) {
        if (s.photo) photos.push(s.photo);
      }
    }
    if (!photos.length) {
      showToast('目前尚未匯入照片');
      return;
    }

    pushHistory();
    for (const photo of photos) {
      if (mode === 'auto-landscape') {
        photo.rotation = photo.baseH > photo.baseW ? 90 : 0;
      } else if (mode === 'rotate-right') {
        photo.rotation = (photo.rotation + 90) % 360;
      } else if (mode === 'reset') {
        photo.rotation = 0;
      }
      await ensureRenderedPhoto(photo);
    }

    renderAll();
    scheduleDraftSave();
    if (mode === 'auto-landscape') {
      showToast('已將所有直式照片自動轉橫並符合格子');
    } else if (mode === 'rotate-right') {
      showToast('已將全部照片向右旋轉 90°');
    } else {
      showToast('已復原所有照片角度為 0°');
    }
  }

  function clearAllPhotos() {
    let count = 0;
    for (const p of state.pages) {
      for (const s of p.slots) {
        if (s.photo) count++;
      }
    }
    if (count === 0 && state.pages.length <= 1) {
      showToast('目前沒有照片需要清除');
      return;
    }
    pushHistory();
    state.pages = [createPage(state.settings.defaultProjectName)];
    renderAll();
    scheduleDraftSave();
    showToast('已清空所有照片（可按 ↶ 復原）');
  }

  // =========================================================
  // Numbering Formatter
  // =========================================================

  function formatNumber(n) {
    const pad = Number(state.settings.zeroPad) || 1;
    const str = String(n);
    return pad > 1 ? str.padStart(pad, '0') : str;
  }

  function computeSlotLabels() {
    const s = state.settings;
    const prefix = s.numberPrefix;
    const start = Number.isFinite(Number(s.startNumber)) ? Number(s.startNumber) : 1;

    let runningSeq = start;
    let fixedSeq = start;

    return state.pages.map((page) =>
      page.slots.map((slot) => {
        const currentFixed = fixedSeq++;
        if (slot.customLabel !== null) {
          return slot.customLabel;
        }
        if (slot.photo) {
          const num = s.continuousNumbering ? runningSeq++ : currentFixed;
          return `${prefix}${formatNumber(num)}`;
        }
        return s.showEmptyLabel ? prefix : '';
      })
    );
  }

  // =========================================================
  // Rendering Engine
  // =========================================================

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getLogoMarkup() {
    const s = state.settings;
    if (s.logoMode === 'none') return '';
    if (s.logoMode === 'custom' && s.customLogoDataUrl) {
      return `<img src="${s.customLogoDataUrl}" alt="公司標誌">`;
    }
    return DEFAULT_LOGO_SVG;
  }

  function updateStats() {
    let photoCount = 0;
    for (const p of state.pages) {
      for (const s of p.slots) {
        if (s.photo) photoCount++;
      }
    }
    const text = `${state.pages.length} 頁・${photoCount} 張照片`;
    els.statsPill.textContent = text;
    if (els.mobileStatsPill) {
      els.mobileStatsPill.textContent = text;
    }
  }

  function renderAll() {
    const s = state.settings;
    const slotsPerPage = getSlotsPerPage();
    const labelsByPage = computeSlotLabels();
    const logoMarkup = getLogoMarkup();
    const hideLogoClass = s.logoMode === 'none' ? ' hidden' : '';

    els.pagesStage.innerHTML = '';

    state.pages.forEach((page, pageIdx) => {
      const block = document.createElement('div');
      block.className = 'page-block';
      block.dataset.pageId = page.id;

      // ----- Screen-only Per-Page Toolbar -----
      const toolbar = document.createElement('div');
      toolbar.className = 'page-toolbar no-print';
      toolbar.innerHTML = `
        <div class="page-toolbar-left">
          <span class="page-badge">第 ${pageIdx + 1} 頁</span>
          <label style="font-size:12px;color:#475569;font-weight:600;flex-shrink:0;">本頁工程名稱：</label>
          <input type="text" class="page-project-input" value="${escapeHtml(page.projectName)}" placeholder="輸入本頁工程名稱">
        </div>
        <div class="page-toolbar-right">
          <button type="button" class="btn btn-xs btn-soft" data-action="upload-page">+ 上傳到此頁</button>
          <button type="button" class="btn btn-xs btn-soft" data-action="move-up" ${pageIdx === 0 ? 'disabled' : ''} title="上移此頁">↑</button>
          <button type="button" class="btn btn-xs btn-soft" data-action="move-down" ${pageIdx === state.pages.length - 1 ? 'disabled' : ''} title="下移此頁">↓</button>
          <button type="button" class="btn btn-xs btn-danger-soft" data-action="delete-page" title="刪除此頁">刪除頁</button>
        </div>
      `;

      const projInput = toolbar.querySelector('.page-project-input');
      projInput.addEventListener('input', (e) => {
        page.projectName = e.target.value;
        const metaEl = block.querySelector('.js-page-project-display');
        if (metaEl && document.activeElement !== metaEl) {
          metaEl.textContent = page.projectName;
        }
        scheduleDraftSave();
      });

      toolbar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'upload-page') {
          state.pendingPageTarget = page.id;
          els.pageFileInput.value = '';
          els.pageFileInput.click();
        } else if (action === 'move-up' && pageIdx > 0) {
          pushHistory();
          const [moved] = state.pages.splice(pageIdx, 1);
          state.pages.splice(pageIdx - 1, 0, moved);
          renderAll();
          scheduleDraftSave();
        } else if (action === 'move-down' && pageIdx < state.pages.length - 1) {
          pushHistory();
          const [moved] = state.pages.splice(pageIdx, 1);
          state.pages.splice(pageIdx + 1, 0, moved);
          renderAll();
          scheduleDraftSave();
        } else if (action === 'delete-page') {
          pushHistory();
          if (state.pages.length === 1) {
            page.slots.forEach((sl) => {
              sl.photo = null;
              sl.customLabel = null;
              sl.note = '';
              sl.caption = '';
            });
            renderAll();
            scheduleDraftSave();
            showToast('已清空第 1 頁照片');
          } else {
            state.pages.splice(pageIdx, 1);
            renderAll();
            scheduleDraftSave();
            showToast(`已刪除第 ${pageIdx + 1} 頁`);
          }
        }
      });

      // ----- A4 Scale Frame & Actual Printable A4 Sheet -----
      const scaleFrame = document.createElement('div');
      scaleFrame.className = 'a4-scale-frame';

      const a4Page = document.createElement('section');
      a4Page.className = 'a4-page';
      a4Page.setAttribute('aria-label', `第 ${pageIdx + 1} 頁列印預覽`);

      a4Page.addEventListener('dragover', (e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          a4Page.classList.add('page-drag-over');
        }
      });
      a4Page.addEventListener('dragleave', (e) => {
        if (!a4Page.contains(e.relatedTarget)) {
          a4Page.classList.remove('page-drag-over');
        }
      });
      a4Page.addEventListener('drop', (e) => {
        a4Page.classList.remove('page-drag-over');
        if (e.defaultPrevented) return;
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          importFiles(e.dataTransfer.files, { targetPageId: page.id });
        }
      });

      const sheetFrame = document.createElement('div');
      sheetFrame.className = `sheet-frame style-${s.titleStyle}`;

      // Header
      const header = document.createElement('div');
      header.className = 'sheet-header';
      header.innerHTML = `
        <div class="header-row-brand">
          <div class="company-logo-wrap${hideLogoClass}">${logoMarkup}</div>
          <h2 class="company-title">${escapeHtml(s.companyName)}</h2>
        </div>
        <div class="header-row-subtitle">${escapeHtml(s.docSubtitle)}</div>
        <div class="header-row-meta">
          <span class="meta-label">業主名稱：</span>
          <span class="meta-value js-client-display">${escapeHtml(s.clientName)}</span>
        </div>
        <div class="header-row-meta">
          <span class="meta-label">工程名稱：</span>
          <span class="meta-value js-page-project-display" contenteditable="true" spellcheck="false" title="可直接點擊編輯此頁工程名稱">${escapeHtml(page.projectName)}</span>
        </div>
      `;

      const inlineProjEl = header.querySelector('.js-page-project-display');
      inlineProjEl.addEventListener('input', () => {
        page.projectName = inlineProjEl.textContent;
        projInput.value = page.projectName;
        scheduleDraftSave();
      });
      inlineProjEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          inlineProjEl.blur();
        }
      });

      // Photo Grid (layout-6 | layout-4 | layout-2)
      const grid = document.createElement('div');
      grid.className = `photo-grid layout-${slotsPerPage}`;

      page.slots.forEach((slot, slotIdx) => {
        const cell = document.createElement('div');
        cell.className = 'photo-cell';

        const labelText = labelsByPage[pageIdx][slotIdx];
        const photo = slot.photo;

        // Top Label Bar
        const labelBar = document.createElement('div');
        labelBar.className = 'cell-label-bar';

        const labelSpan = document.createElement('span');
        labelSpan.className = 'cell-label-text';
        labelSpan.contentEditable = 'true';
        labelSpan.spellcheck = false;
        labelSpan.title = '點擊可直接修改編號或說明（清空即恢復自動編號）';
        labelSpan.textContent = labelText;

        labelSpan.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            labelSpan.blur();
          }
        });
        labelSpan.addEventListener('blur', () => {
          const val = labelSpan.textContent.trim();
          const autoVal = labelsByPage[pageIdx][slotIdx];
          if (val === '') {
            if (slot.customLabel !== null) {
              pushHistory();
              slot.customLabel = null;
              renderAll();
              scheduleDraftSave();
            } else {
              labelSpan.textContent = autoVal;
            }
          } else if (val !== autoVal) {
            pushHistory();
            slot.customLabel = val;
            scheduleDraftSave();
          }
        });

        labelBar.appendChild(labelSpan);

        // Editable Photo Content Field right after 編號
        const contentWrap = document.createElement('div');
        contentWrap.className = 'cell-content-wrap';

        const contentSpan = document.createElement('span');
        contentSpan.className = 'cell-content-text';
        contentSpan.contentEditable = 'true';
        contentSpan.spellcheck = false;
        contentSpan.dataset.placeholder = '填入照片內容...';
        contentSpan.title = '點擊可直接填入此張照片內容說明';
        contentSpan.textContent = slot.note || '';

        contentWrap.addEventListener('click', (e) => {
          if (e.target === contentWrap) {
            contentSpan.focus();
          }
        });
        contentSpan.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            contentSpan.blur();
          }
        });
        contentSpan.addEventListener('blur', () => {
          const val = contentSpan.textContent.trim();
          if (val !== (slot.note || '')) {
            pushHistory();
            slot.note = val;
            contentSpan.textContent = val;
            scheduleDraftSave();
          }
        });

        contentWrap.appendChild(contentSpan);

        if (photo) {
          const orientText = photo.effW >= photo.effH ? '橫' : '直';
          const angleBadge = document.createElement('span');
          angleBadge.className = 'cell-angle-tag no-print';
          angleBadge.textContent = photo.rotation ? `${orientText}・${photo.rotation}°` : orientText;
          contentWrap.appendChild(angleBadge);
        }

        labelBar.appendChild(contentWrap);

        // Photo Area
        const photoArea = document.createElement('div');
        photoArea.className = 'cell-photo-area';

        photoArea.addEventListener('dragover', (e) => {
          const isInternal = state.dragSource !== null;
          const isFile = e.dataTransfer.types.includes('Files');
          if (isInternal || isFile) {
            e.preventDefault();
            photoArea.classList.add('drag-over');
          }
        });
        photoArea.addEventListener('dragleave', (e) => {
          if (!photoArea.contains(e.relatedTarget)) {
            photoArea.classList.remove('drag-over');
          }
        });
        photoArea.addEventListener('drop', (e) => {
          photoArea.classList.remove('drag-over');
          if (state.dragSource) {
            e.preventDefault();
            const src = state.dragSource;
            state.dragSource = null;
            swapOrMoveSlots(src, { pageId: page.id, slotIdx });
            return;
          }
          if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            e.preventDefault();
            importFiles(e.dataTransfer.files, {
              targetPageId: page.id,
              targetSlotIdx: slotIdx,
              replaceTarget: Boolean(slot.photo),
            });
          }
        });

        if (photo) {
          const activeFit = photo.fitModeOverride || s.fitMode;
          const img = document.createElement('img');
          img.className = `cell-photo-img fit-${activeFit}`;
          img.src = photo.renderedUrl;
          img.alt = photo.name || labelText;
          img.draggable = true;

          img.addEventListener('dragstart', (e) => {
            state.dragSource = { pageId: page.id, slotIdx };
            photoArea.classList.add('is-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', `${page.id}:${slotIdx}`);
          });
          img.addEventListener('dragend', () => {
            state.dragSource = null;
            photoArea.classList.remove('is-dragging');
          });

          photoArea.appendChild(img);

          const controls = document.createElement('div');
          controls.className = 'photo-controls no-print';
          controls.innerHTML = `
            <button type="button" class="ctrl-btn" data-act="rot-left" title="向左旋轉 90°">↺</button>
            <button type="button" class="ctrl-btn" data-act="rot-right" title="向右旋轉 90°">↻</button>
            <button type="button" class="ctrl-btn" data-act="rot-180" title="上下翻轉 180°">⇅</button>
            <span class="ctrl-divider"></span>
            <button type="button" class="ctrl-btn" data-act="toggle-fit" title="切換：完整顯示 / 填滿格子">⤢</button>
            <button type="button" class="ctrl-btn" data-act="replace" title="更換照片">✎</button>
            <button type="button" class="ctrl-btn ctrl-danger" data-act="delete" title="移除照片">✕</button>
          `;
          controls.addEventListener('click', (e) => {
            e.stopPropagation();
            const btn = e.target.closest('[data-act]');
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === 'rot-left') rotateSlotPhoto(page.id, slotIdx, -90);
            else if (act === 'rot-right') rotateSlotPhoto(page.id, slotIdx, 90);
            else if (act === 'rot-180') rotateSlotPhoto(page.id, slotIdx, 180);
            else if (act === 'toggle-fit') toggleSlotFitMode(page.id, slotIdx);
            else if (act === 'replace') {
              state.pendingSlotTarget = { pageId: page.id, slotIdx };
              els.slotFileInput.value = '';
              els.slotFileInput.click();
            } else if (act === 'delete') deleteSlotPhoto(page.id, slotIdx);
          });

          photoArea.appendChild(controls);
        } else {
          const emptyCta = document.createElement('div');
          emptyCta.className = 'empty-slot-cta no-print';
          emptyCta.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <line x1="12" y1="5" x2="12" y2="19"/>
              <line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
            <span>點擊或拖曳照片至此格</span>
          `;
          emptyCta.addEventListener('click', () => {
            state.pendingSlotTarget = { pageId: page.id, slotIdx };
            els.slotFileInput.value = '';
            els.slotFileInput.click();
          });
          photoArea.appendChild(emptyCta);
        }

        cell.appendChild(labelBar);
        cell.appendChild(photoArea);

        // Optional Bottom Caption / Date Bar
        if (s.showCaptionBar) {
          const captionBar = document.createElement('div');
          captionBar.className = 'cell-caption-bar';

          const captionSpan = document.createElement('span');
          captionSpan.className = 'cell-caption-text';
          captionSpan.contentEditable = 'true';
          captionSpan.spellcheck = false;
          captionSpan.dataset.placeholder = '點擊輸入施工說明或日期...';
          captionSpan.textContent = slot.caption || '';

          captionSpan.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              captionSpan.blur();
            }
          });
          captionSpan.addEventListener('blur', () => {
            const val = captionSpan.textContent.trim();
            if (val !== (slot.caption || '')) {
              pushHistory();
              slot.caption = val;
              captionSpan.textContent = val;
              scheduleDraftSave();
            }
          });

          captionBar.appendChild(captionSpan);
          cell.appendChild(captionBar);
        }

        grid.appendChild(cell);
      });

      sheetFrame.appendChild(header);
      sheetFrame.appendChild(grid);
      a4Page.appendChild(sheetFrame);
      scaleFrame.appendChild(a4Page);

      block.appendChild(toolbar);
      block.appendChild(scaleFrame);
      els.pagesStage.appendChild(block);
    });

    updateStats();
  }

  // =========================================================
  // Zoom & Mobile Tab Controls
  // =========================================================

  function isMobileViewport() {
    return window.innerWidth <= 960;
  }

  function setActiveZoomButton(zoomVal) {
    const strVal = String(zoomVal);
    els.zoomBtns.forEach((b) => {
      b.classList.toggle('active', b.dataset.zoom === strVal);
    });
  }

  function setMobileTab(tab) {
    const target = tab === 'settings' ? 'settings' : 'preview';
    document.body.classList.toggle('mobile-tab-preview', target === 'preview');
    document.body.classList.toggle('mobile-tab-settings', target === 'settings');
    els.mobileTabBtns.forEach((btn) => {
      const active = btn.dataset.mobileTab === target;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (target === 'preview' && state.zoomFit) {
      requestAnimationFrame(() => applyZoom('fit'));
    }
  }

  function applyZoom(value) {
    const mobile = isMobileViewport();
    if (value === 'fit') {
      state.zoomFit = true;
      const measuredW = els.previewScroll ? els.previewScroll.clientWidth : 0;
      const baseW = measuredW > 0 ? measuredW : window.innerWidth;
      const sidePad = mobile ? 20 : 64;
      const availableW = Math.max(260, baseW - sidePad);
      const a4Px = (210 * 96) / 25.4;
      const minZoom = mobile ? 0.32 : 0.45;
      const computed = Math.min(1.15, Math.max(minZoom, availableW / a4Px));
      state.zoom = Number(computed.toFixed(3));
    } else {
      state.zoomFit = false;
      state.zoom = Number(value);
    }
    const ctrlInvScale = Math.min(1.45, Math.max(1, Number((1 / Math.max(0.32, state.zoom)).toFixed(3))));
    document.documentElement.style.setProperty('--preview-zoom', String(state.zoom));
    document.documentElement.style.setProperty('--ctrl-inv-scale', String(ctrlInvScale));
  }

  // =========================================================
  // Event Bindings
  // =========================================================

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(el.isContentEditable);
  }

  function bindEvents() {
    // Global keyboard shortcuts (Undo / Redo)
    window.addEventListener('keydown', (e) => {
      if (isEditableTarget(document.activeElement)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        if (state.undoStack.length) {
          e.preventDefault();
          undo();
        }
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        if (state.redoStack.length) {
          e.preventDefault();
          redo();
        }
      }
    });

    // Global dropzone click & keyboard
    els.globalDropzone.addEventListener('click', () => {
      els.globalFileInput.value = '';
      els.globalFileInput.click();
    });
    els.globalDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        els.globalFileInput.value = '';
        els.globalFileInput.click();
      }
    });
    els.globalFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) {
        importFiles(e.target.files);
      }
    });

    els.globalDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      els.globalDropzone.classList.add('drag-over');
    });
    els.globalDropzone.addEventListener('dragleave', () => {
      els.globalDropzone.classList.remove('drag-over');
    });
    els.globalDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      els.globalDropzone.classList.remove('drag-over');
      if (e.dataTransfer.files && e.dataTransfer.files.length) {
        importFiles(e.dataTransfer.files);
      }
    });

    // Single slot & per-page file inputs
    els.slotFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length && state.pendingSlotTarget) {
        importFiles(e.target.files, {
          targetPageId: state.pendingSlotTarget.pageId,
          targetSlotIdx: state.pendingSlotTarget.slotIdx,
          replaceTarget: true,
        });
      }
      state.pendingSlotTarget = null;
    });

    els.pageFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length && state.pendingPageTarget) {
        importFiles(e.target.files, {
          targetPageId: state.pendingPageTarget,
        });
      }
      state.pendingPageTarget = null;
    });

    // Prevent browser from opening dropped files outside zones
    window.addEventListener('dragover', (e) => {
      if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
        e.preventDefault();
      }
    });
    window.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.types.includes('Files') && !e.defaultPrevented) {
        e.preventDefault();
      }
    });

    // Presets
    els.presetSelect.addEventListener('change', () => {
      const hasVal = Boolean(els.presetSelect.value);
      els.btnApplyPreset.disabled = !hasVal;
      els.btnDeletePreset.disabled = !hasVal;
    });
    els.btnSavePreset.addEventListener('click', saveCurrentAsPreset);
    els.btnApplyPreset.addEventListener('click', applySelectedPreset);
    els.btnDeletePreset.addEventListener('click', deleteSelectedPreset);

    // Header & Metadata Settings
    els.companyName.addEventListener('input', (e) => {
      state.settings.companyName = e.target.value;
      saveSettings();
      document.querySelectorAll('.company-title').forEach((el) => {
        el.textContent = state.settings.companyName;
      });
    });

    els.docSubtitle.addEventListener('input', (e) => {
      state.settings.docSubtitle = e.target.value;
      saveSettings();
      document.querySelectorAll('.header-row-subtitle').forEach((el) => {
        el.textContent = state.settings.docSubtitle;
      });
    });

    els.clientName.addEventListener('input', (e) => {
      state.settings.clientName = e.target.value;
      saveSettings();
      document.querySelectorAll('.js-client-display').forEach((el) => {
        el.textContent = state.settings.clientName;
      });
    });

    els.defaultProjectName.addEventListener('input', (e) => {
      const prevDefault = state.settings.defaultProjectName;
      state.settings.defaultProjectName = e.target.value;
      saveSettings();
      if (state.pages.length === 1 && state.pages[0].projectName === prevDefault) {
        state.pages[0].projectName = state.settings.defaultProjectName;
        const projInput = document.querySelector('.page-project-input');
        const projDisplay = document.querySelector('.js-page-project-display');
        if (projInput) projInput.value = state.pages[0].projectName;
        if (projDisplay) projDisplay.textContent = state.pages[0].projectName;
        scheduleDraftSave();
      }
    });

    els.btnApplyProjectAll.addEventListener('click', () => {
      pushHistory();
      state.pages.forEach((p) => {
        p.projectName = state.settings.defaultProjectName;
      });
      renderAll();
      scheduleDraftSave();
      showToast('已將工程名稱套用至全部頁面');
    });

    els.titleStyle.addEventListener('change', (e) => {
      state.settings.titleStyle = e.target.value;
      saveSettings();
      renderAll();
    });

    // Header Font Family & Size controls
    els.titleFont.addEventListener('change', (e) => {
      state.settings.titleFont = e.target.value;
      saveSettings();
      applyTypography();
    });
    els.metaFont.addEventListener('change', (e) => {
      state.settings.metaFont = e.target.value;
      saveSettings();
      applyTypography();
    });

    function bindSizePair(rangeEl, numEl, key, minVal, maxVal) {
      const update = (rawVal) => {
        const parsed = parseFloat(rawVal);
        if (!Number.isFinite(parsed)) return;
        const clamped = Math.min(maxVal, Math.max(minVal, parsed));
        state.settings[key] = clamped;
        rangeEl.value = String(clamped);
        numEl.value = String(clamped);
        saveSettings();
        applyTypography();
      };
      rangeEl.addEventListener('input', (e) => update(e.target.value));
      numEl.addEventListener('input', (e) => update(e.target.value));
    }

    bindSizePair(els.titleSizeRange, els.titleSizeNum, 'titleSize', 12, 48);
    bindSizePair(els.subtitleSizeRange, els.subtitleSizeNum, 'subtitleSize', 9, 36);
    bindSizePair(els.metaSizeRange, els.metaSizeNum, 'metaSize', 8, 28);

    els.btnResetTypo.addEventListener('click', () => {
      Object.assign(state.settings, DEFAULT_TYPO);
      saveSettings();
      syncControlsFromState();
      showToast('已恢復預設字型與文字大小');
    });

    // Logo buttons
    els.btnUploadLogo.addEventListener('click', () => {
      els.logoFileInput.value = '';
      els.logoFileInput.click();
    });
    els.logoFileInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        state.settings.customLogoDataUrl = reader.result;
        state.settings.logoMode = 'custom';
        saveSettings();
        updateLogoPreview();
        renderAll();
        showToast('已更新公司 Logo');
      };
      reader.readAsDataURL(file);
    });
    els.btnDefaultLogo.addEventListener('click', () => {
      state.settings.logoMode = 'default';
      saveSettings();
      updateLogoPreview();
      renderAll();
      showToast('已恢復預設 Logo');
    });
    els.btnToggleLogo.addEventListener('click', () => {
      if (state.settings.logoMode === 'none') {
        state.settings.logoMode = state.settings.customLogoDataUrl ? 'custom' : 'default';
      } else {
        state.settings.logoMode = 'none';
      }
      saveSettings();
      updateLogoPreview();
      renderAll();
    });

    // Auto-orient & fit mode
    els.autoOrientMode.addEventListener('change', (e) => {
      state.settings.autoOrientMode = e.target.value;
      saveSettings();
    });

    els.fitMode.addEventListener('change', (e) => {
      pushHistory();
      state.settings.fitMode = e.target.value;
      state.pages.forEach((p) =>
        p.slots.forEach((sl) => {
          if (sl.photo) sl.photo.fitModeOverride = null;
        })
      );
      saveSettings();
      renderAll();
      scheduleDraftSave();
    });

    // Quick Batch Photo Actions
    els.btnAutoLandscapeAll.addEventListener('click', () => batchTransformPhotos('auto-landscape'));
    els.btnRotateAllRight.addEventListener('click', () => batchTransformPhotos('rotate-right'));
    els.btnSortByName.addEventListener('click', () => sortAllPhotos('name'));
    els.btnSortByTime.addEventListener('click', () => sortAllPhotos('time'));
    els.btnResetRotations.addEventListener('click', () => batchTransformPhotos('reset'));
    els.btnClearPhotos.addEventListener('click', () => {
      if (window.confirm('確定要清空所有已匯入的照片嗎？')) {
        clearAllPhotos();
      }
    });

    // Layout, Numbering & Caption Options
    els.slotsPerPage.addEventListener('change', (e) => {
      const nextCount = parseInt(e.target.value, 10);
      if (VALID_LAYOUTS.includes(nextCount) && nextCount !== getSlotsPerPage()) {
        reflowPagesToSlotCount(nextCount, true);
        showToast(`已切換為每頁 ${nextCount} 張版型`);
      }
    });

    els.numberPrefix.addEventListener('input', (e) => {
      state.settings.numberPrefix = e.target.value;
      saveSettings();
      renderAll();
    });
    els.startNumber.addEventListener('input', (e) => {
      state.settings.startNumber = Math.max(0, parseInt(e.target.value, 10) || 0);
      saveSettings();
      renderAll();
    });
    els.zeroPad.addEventListener('change', (e) => {
      state.settings.zeroPad = parseInt(e.target.value, 10) || 2;
      saveSettings();
      renderAll();
    });
    els.showEmptyLabel.addEventListener('change', (e) => {
      state.settings.showEmptyLabel = e.target.checked;
      saveSettings();
      renderAll();
    });
    els.continuousNumbering.addEventListener('change', (e) => {
      state.settings.continuousNumbering = e.target.checked;
      saveSettings();
      renderAll();
    });
    els.showCaptionBar.addEventListener('change', (e) => {
      state.settings.showCaptionBar = e.target.checked;
      saveSettings();
      renderAll();
    });
    els.autoFillDate.addEventListener('change', (e) => {
      state.settings.autoFillDate = e.target.checked;
      saveSettings();
    });
    els.btnFillAllDates.addEventListener('click', fillAllEmptyDates);

    // Draft & Project File actions
    els.btnExportProject.addEventListener('click', exportProjectFile);
    els.btnImportProject.addEventListener('click', () => {
      els.projectFileInput.value = '';
      els.projectFileInput.click();
    });
    els.projectFileInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importProjectFile(file);
    });
    els.btnClearDraft.addEventListener('click', clearLocalDraftAndReset);

    // Topbar actions
    els.btnAddPage.addEventListener('click', () => {
      pushHistory();
      const newPage = createPage(state.settings.defaultProjectName);
      state.pages.push(newPage);
      renderAll();
      scheduleDraftSave();
      const lastBlock = els.pagesStage.lastElementChild;
      if (lastBlock) {
        lastBlock.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      showToast(`已新增第 ${state.pages.length} 頁`);
    });

    els.btnCompactPhotos.addEventListener('click', compactAllPhotos);
    els.btnUndo.addEventListener('click', undo);
    els.btnRedo.addEventListener('click', redo);

    function triggerPrint() {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      const origTitle = document.title;
      const client = (state.settings.clientName || '').trim();
      const sub = (state.settings.docSubtitle || '相片附件').trim();
      document.title = client ? `${client}_${sub}` : sub;
      window.print();
      setTimeout(() => {
        document.title = origTitle;
      }, 500);
    }

    els.btnPrint.addEventListener('click', triggerPrint);
    if (els.btnMobilePrint) {
      els.btnMobilePrint.addEventListener('click', triggerPrint);
    }
    if (els.btnMobileUpload) {
      els.btnMobileUpload.addEventListener('click', () => {
        els.globalFileInput.value = '';
        els.globalFileInput.click();
      });
    }
    els.mobileTabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        setMobileTab(btn.dataset.mobileTab);
      });
    });

    // Zoom buttons
    els.zoomBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        setActiveZoomButton(btn.dataset.zoom);
        applyZoom(btn.dataset.zoom);
      });
    });

    let lastWasMobile = isMobileViewport();
    window.addEventListener('resize', () => {
      const nowMobile = isMobileViewport();
      if (nowMobile && !lastWasMobile) {
        setActiveZoomButton('fit');
        applyZoom('fit');
      } else if (state.zoomFit) {
        applyZoom('fit');
      }
      lastWasMobile = nowMobile;
    });
  }

  // =========================================================
  // Initialize App
  // =========================================================
  async function init() {
    loadSettings();
    state.presets = Storage.loadPresets();
    syncControlsFromState();
    renderPresetsSelect();
    state.pages = [createPage(state.settings.defaultProjectName)];
    bindEvents();
    setMobileTab('preview');
    if (isMobileViewport()) {
      setActiveZoomButton('fit');
      applyZoom('fit');
    } else {
      setActiveZoomButton('0.82');
      applyZoom(0.82);
    }
    updateHistoryButtons();
    renderAll();

    // Restore last local IndexedDB draft asynchronously
    const restored = await restoreDraftOnInit();
    if (restored) {
      renderAll();
    }
  }

  init();
})();
