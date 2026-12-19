'use strict';

(function () {
  // Configure PDF.js worker safely when library is loaded
  const PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  }

  const APP_VERSION = 'v2.2';
  const MAX_PDF_BYTES = 50 * 1024 * 1024; // 50 MB client-side safety limit
  const SETTINGS_STORAGE_KEY = 'readaloud_pdf_settings_v1';
  const ACTIVE_DOC_STORAGE_KEY = 'readaloud_pdf_active_doc_v1';
  const IDB_NAME = 'readaloud_pdf_db';
  const IDB_VERSION = 1;
  const IDB_STORE = 'documents';
  const LEGACY_DOC_KEY = 'lastDocument';
  const AUDIO_CACHE_DB_NAME = 'readaloud_pdf_audio_cache_v1';
  const AUDIO_CACHE_DB_VERSION = 1;
  const AUDIO_CACHE_STORE = 'clips';
  const MAX_AUDIO_CACHE_BYTES = 120 * 1024 * 1024; // 120 MB persistent audio cache (~25-35 pages)
  const PRIORITY_URGENT = 0;
  const PRIORITY_PLAYHEAD = 1;
  const PRIORITY_PRECACHE = 2;

  const ALLOWED_THEMES = new Set(['cream', 'yellow', 'mint', 'light', 'dark']);
  const ALLOWED_FONTS = new Set(['system', 'verdana', 'arial', 'mono']);
  const ALLOWED_SPACINGS = new Set(['standard', 'relaxed', 'wide']);
  const ALLOWED_ENGINES = new Set(['device', 'neural']);
  const ALLOWED_NEURAL_VOICES = new Set([
    'en_IN-spicor-medium',
    'en_GB-cori-medium',
    'en_GB-southern_english_female-low',
    'en_GB-northern_english_male-medium',
    'en_GB-alba-medium',
    'en_GB-alan-low',
    'en_GB-jenny_dioco-medium',
    'en_US-ryan-low',
    'en_US-lessac-medium',
    'en_US-hfc_female-medium',
    'en_US-hfc_male-medium',
    'en_US-amy-low',
    'en_US-kusal-medium'
  ]);
  const CUSTOM_PIPER_VOICES = {
    'en_IN-spicor-medium':
      '../../../../navgurukul-ai-labs/text-to-speech-en-IN-piper/resolve/main/en_IN-dataset=spicor-english-base=ljspeech-epochs=1089.onnx'
  };
  const VITS_WEB_ESM_URL = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web@1.0.3/+esm';
  const THEME_COLORS = {
    cream: '#1d5b4c',
    yellow: '#1d5b4c',
    mint: '#1d5b4c',
    light: '#1d5b4c',
    dark: '#181a1f'
  };

  const SAMPLE_DOC = {
    title: 'Welcome Guide (Sample)',
    isSample: true,
    pages: [
      [
        'Welcome to ReadAloud PDF! This app reads your PDF documents aloud right on your phone or computer, with no files ever uploaded to a server.',
        'Tap Read below to listen to this sample page. Tap the speed pill on the bottom left to change your voice or reading speed whenever you like.',
        'Tap any sentence on the page to jump straight to it. The active sentence stays highlighted and scrolls into view automatically, while keeping your screen awake.'
      ],
      [
        'To open your own PDF, tap Open at the top or drag and drop a file onto the window. Your document and reading position are saved privately on this device so you can pick up right where you left off.',
        'Tap Comfort at the top to switch background tints, adjust text size, widen spacing, or enable the touch-draggable Reading Ruler.',
        'You can also install ReadAloud PDF to your Android home screen for full-screen offline reading, or use Paste for emails and scanned text.'
      ]
    ]
  };

  const DEFAULT_SETTINGS = {
    schemaVersion: 3,
    ttsEngine: 'device',
    neuralVoiceId: 'en_US-ryan-low',
    voiceName: '',
    rate: 1.0,
    theme: 'cream',
    fontFamily: 'system',
    fontSize: 20,
    spacing: 'relaxed',
    rulerEnabled: false,
    autoNextPage: true,
    wakeLockEnabled: true
  };

  // App state
  let settings = { ...DEFAULT_SETTINGS };
  let activeDocId = null;
  let docTitle = SAMPLE_DOC.title;
  let docSourceType = 'sample';
  let isSampleDoc = true;
  let pagesData = SAMPLE_DOC.pages.map((paras) => buildPageModel(paras));
  let libraryIndex = []; // Lightweight metadata list for UI
  let pendingDeleteId = null;
  let currentPageIndex = 0;
  let currentSentenceIndex = 0;
  let isPlaying = false;
  let isPaused = false;
  let availableVoices = [];
  let currentUtterance = null;
  const synth = window.speechSynthesis || null;
  let speakSessionId = 0;
  let speakDelayTimer = null;
  let toastTimer = null;
  let saveProgressTimer = null;
  let wakeLockSentinel = null;
  let deferredInstallPrompt = null;

  // Background Neural TTS (<audio>) engine state
  const bgAudio = new Audio();
  bgAudio.preload = 'auto';
  bgAudio.preservesPitch = true;
  bgAudio.webkitPreservesPitch = true;
  let currentAudioBlobUrl = null;
  let bgAudioUnlocked = false;
  let vitsModulePromise = null;
  let ttsWorker = null;
  let ttsWorkerReqId = 0;
  const ttsWorkerPending = new Map(); // id -> { resolve, reject, onProgress }
  let ttsWorkerWarmedVoiceId = null;
  let audioCacheDbPromise = null;
  let audioCachePruneTimer = null;
  let synthSeq = 0;
  let synthInFlight = false;
  let synthInFlightKey = null;
  const synthQueue = []; // priority queue of pending synthesis items
  const synthPromises = new Map(); // key -> { promise, item }
  const neuralPcmCache = new Map(); // L1 RAM LRU: key -> { samples: Int16Array, sampleRate: number }
  const MAX_NEURAL_CACHE = 64;
  let activeAudioSegments = []; // [{ pageIdx, sentIdx, startSec, endSec }]
  let isDownloadingVoice = false;
  let warmupTimer = null;
  let autoPrecacheRunId = 0;
  let manualPrecacheRunId = 0;
  let isManualPrecaching = false;

  // DOM references
  const els = {
    themeColorMeta: document.getElementById('themeColorMeta'),
    docSubtitle: document.getElementById('docSubtitle'),
    pdfFileInput: document.getElementById('pdfFileInput'),
    installAppBtn: document.getElementById('installAppBtn'),
    openPdfBtn: document.getElementById('openPdfBtn'),
    libraryBtn: document.getElementById('libraryBtn'),
    libraryCountBadge: document.getElementById('libraryCountBadge'),
    pasteTextBtn: document.getElementById('pasteTextBtn'),
    settingsBtn: document.getElementById('settingsBtn'),
    settingsModal: document.getElementById('settingsModal'),
    closeSettingsModalBtn: document.getElementById('closeSettingsModalBtn'),
    tabBtnVoice: document.getElementById('tabBtnVoice'),
    tabBtnDisplay: document.getElementById('tabBtnDisplay'),
    tabPanelVoice: document.getElementById('tabPanelVoice'),
    tabPanelDisplay: document.getElementById('tabPanelDisplay'),
    fontSizeSlider: document.getElementById('fontSizeSlider'),
    fontSizeVal: document.getElementById('fontSizeVal'),
    fontSelect: document.getElementById('fontSelect'),
    spacingSelect: document.getElementById('spacingSelect'),
    rulerToggle: document.getElementById('rulerToggle'),
    autoNextToggle: document.getElementById('autoNextToggle'),
    wakeLockToggle: document.getElementById('wakeLockToggle'),
    savedDocInfo: document.getElementById('savedDocInfo'),
    appVersionLabel: document.getElementById('appVersionLabel'),
    checkUpdateBtn: document.getElementById('checkUpdateBtn'),
    openLibraryFromSettingsBtn: document.getElementById('openLibraryFromSettingsBtn'),
    readingRuler: document.getElementById('readingRuler'),
    rulerHandle: document.getElementById('rulerHandle'),
    dropOverlay: document.getElementById('dropOverlay'),
    statusBanner: document.getElementById('statusBanner'),
    statusText: document.getElementById('statusText'),
    errorBanner: document.getElementById('errorBanner'),
    errorTitle: document.getElementById('errorTitle'),
    errorDetail: document.getElementById('errorDetail'),
    dismissErrorBtn: document.getElementById('dismissErrorBtn'),
    pageBadge: document.getElementById('pageBadge'),
    readingMeta: document.getElementById('readingMeta'),
    wakeBadge: document.getElementById('wakeBadge'),
    readerArticle: document.getElementById('readerArticle'),
    sentencesContainer: document.getElementById('sentencesContainer'),
    prevPageBtn: document.getElementById('prevPageBtn'),
    nextPageBtn: document.getElementById('nextPageBtn'),
    pageJumpSelect: document.getElementById('pageJumpSelect'),
    progressBar: document.getElementById('progressBar'),
    voiceSettingsPillBtn: document.getElementById('voiceSettingsPillBtn'),
    speedPillLabel: document.getElementById('speedPillLabel'),
    engineDeviceBtn: document.getElementById('engineDeviceBtn'),
    engineNeuralBtn: document.getElementById('engineNeuralBtn'),
    engineHint: document.getElementById('engineHint'),
    deviceVoiceSection: document.getElementById('deviceVoiceSection'),
    neuralVoiceSection: document.getElementById('neuralVoiceSection'),
    neuralVoiceSelect: document.getElementById('neuralVoiceSelect'),
    neuralVoiceStatus: document.getElementById('neuralVoiceStatus'),
    downloadVoiceBtn: document.getElementById('downloadVoiceBtn'),
    voiceDownloadProgressWrap: document.getElementById('voiceDownloadProgressWrap'),
    voiceDownloadBar: document.getElementById('voiceDownloadBar'),
    voiceDownloadLabel: document.getElementById('voiceDownloadLabel'),
    audioCacheStatus: document.getElementById('audioCacheStatus'),
    precachePagesBtn: document.getElementById('precachePagesBtn'),
    clearAudioCacheBtn: document.getElementById('clearAudioCacheBtn'),
    audioPrecacheProgressWrap: document.getElementById('audioPrecacheProgressWrap'),
    audioPrecacheBar: document.getElementById('audioPrecacheBar'),
    audioPrecacheLabel: document.getElementById('audioPrecacheLabel'),
    voiceSelect: document.getElementById('voiceSelect'),
    prevSentBtn: document.getElementById('prevSentBtn'),
    playPauseBtn: document.getElementById('playPauseBtn'),
    playIcon: document.getElementById('playIcon'),
    pauseIcon: document.getElementById('pauseIcon'),
    playPauseLabel: document.getElementById('playPauseLabel'),
    nextSentBtn: document.getElementById('nextSentBtn'),
    stopBtn: document.getElementById('stopBtn'),
    slowerBtn: document.getElementById('slowerBtn'),
    fasterBtn: document.getElementById('fasterBtn'),
    speedSlider: document.getElementById('speedSlider'),
    speedValue: document.getElementById('speedValue'),
    pasteModal: document.getElementById('pasteModal'),
    pasteTitleInput: document.getElementById('pasteTitleInput'),
    pasteTextarea: document.getElementById('pasteTextarea'),
    closePasteModalBtn: document.getElementById('closePasteModalBtn'),
    cancelPasteBtn: document.getElementById('cancelPasteBtn'),
    loadPastedTextBtn: document.getElementById('loadPastedTextBtn'),
    libraryModal: document.getElementById('libraryModal'),
    librarySubtitle: document.getElementById('librarySubtitle'),
    libraryList: document.getElementById('libraryList'),
    closeLibraryModalBtn: document.getElementById('closeLibraryModalBtn'),
    openSampleGuideBtn: document.getElementById('openSampleGuideBtn'),
    libraryOpenPdfBtn: document.getElementById('libraryOpenPdfBtn'),
    toast: document.getElementById('toast')
  };

  // --- Notifications ---
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.classList.add('hidden');
    }, 2600);
  }

  function showStatus(msg) {
    els.statusText.textContent = msg;
    els.statusBanner.classList.remove('hidden');
  }

  function hideStatus() {
    els.statusBanner.classList.add('hidden');
  }

  function showError(title, detail) {
    els.errorTitle.textContent = title;
    els.errorDetail.textContent = detail;
    els.errorBanner.classList.remove('hidden');
  }

  function hideError() {
    els.errorBanner.classList.add('hidden');
  }

  // --- Text & Sentence Processing ---
  function splitIntoSentences(text) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    const parts = cleaned.match(/[^.!?]+(?:[.!?]+["'”’)\]]*|\s*$)/g);
    if (!parts) return [cleaned];
    const merged = [];
    for (const part of parts) {
      const t = part.trim();
      if (!t || !/[\p{L}\p{N}]/u.test(t)) continue;
      if (
        merged.length > 0 &&
        /\b(?:Mr|Mrs|Ms|Dr|Prof|St|e\.g|i\.e|vs|etc|No|Fig)\.$/i.test(merged[merged.length - 1])
      ) {
        merged[merged.length - 1] += ' ' + t;
      } else {
        merged.push(t);
      }
    }
    return merged;
  }

  function buildPageModel(paragraphs) {
    const sentenceList = [];
    const structuredParagraphs = [];
    for (const rawPara of paragraphs) {
      const sents = splitIntoSentences(rawPara);
      if (sents.length === 0) continue;
      const paraIndices = [];
      for (const s of sents) {
        paraIndices.push(sentenceList.length);
        sentenceList.push(s);
      }
      structuredParagraphs.push(paraIndices);
    }
    return { sentences: sentenceList, paragraphs: structuredParagraphs };
  }

  // Split long sentences into Android-safe speech chunks (~220 chars max)
  function splitSpeechChunks(sentence, maxLen = 220) {
    const text = String(sentence || '').trim();
    if (text.length <= maxLen) return [text];

    const chunks = [];
    let remaining = text;
    while (remaining.length > maxLen) {
      let cut = -1;
      const slice = remaining.slice(0, maxLen);
      for (const sep of ['; ', ': ', ' — ', ' - ', ', ']) {
        const idx = slice.lastIndexOf(sep);
        if (idx > maxLen * 0.45) {
          cut = idx + sep.length;
          break;
        }
      }
      if (cut === -1) {
        const spaceIdx = slice.lastIndexOf(' ');
        cut = spaceIdx > maxLen * 0.35 ? spaceIdx + 1 : maxLen;
      }
      chunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
    return chunks.filter(Boolean);
  }

  // --- Settings Validation & Persistence (localStorage + optional pageVault) ---
  function sanitizeSettings(raw) {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
    const fontFamily = ALLOWED_FONTS.has(raw.fontFamily)
      ? raw.fontFamily
      : (raw.fontFamily === 'inter' ? 'system' : DEFAULT_SETTINGS.fontFamily);
    return {
      schemaVersion: DEFAULT_SETTINGS.schemaVersion,
      ttsEngine: ALLOWED_ENGINES.has(raw.ttsEngine) ? raw.ttsEngine : DEFAULT_SETTINGS.ttsEngine,
      neuralVoiceId: ALLOWED_NEURAL_VOICES.has(raw.neuralVoiceId)
        ? raw.neuralVoiceId
        : DEFAULT_SETTINGS.neuralVoiceId,
      voiceName: typeof raw.voiceName === 'string' ? raw.voiceName.slice(0, 160) : '',
      rate: Math.round(Math.min(2.0, Math.max(0.5, Number(raw.rate) || 1.0)) * 20) / 20,
      theme: ALLOWED_THEMES.has(raw.theme) ? raw.theme : DEFAULT_SETTINGS.theme,
      fontFamily,
      fontSize: Math.round(Math.min(32, Math.max(15, Number(raw.fontSize) || 20))),
      spacing: ALLOWED_SPACINGS.has(raw.spacing) ? raw.spacing : DEFAULT_SETTINGS.spacing,
      rulerEnabled: Boolean(raw.rulerEnabled),
      autoNextPage: raw.autoNextPage !== undefined ? Boolean(raw.autoNextPage) : true,
      wakeLockEnabled: raw.wakeLockEnabled !== undefined ? Boolean(raw.wakeLockEnabled) : true
    };
  }

  function saveSettings() {
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch (_) {
      // Ignore quota / private browsing errors
    }
    try {
      if (window.pageVault && typeof window.pageVault.save === 'function') {
        window.pageVault.save('app.state', settings).catch(() => {});
      }
    } catch (_) {}
  }

  async function loadSettings() {
    let loaded = null;
    try {
      const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (raw) loaded = JSON.parse(raw);
    } catch (_) {}

    if (!loaded) {
      try {
        if (window.pageVault && typeof window.pageVault.load === 'function') {
          loaded = await window.pageVault.load('app.state');
        }
      } catch (_) {}
    }

    settings = sanitizeSettings(loaded);
    applySettingsToUI();

    if (availableVoices.length > 0 && settings.voiceName) {
      const match = availableVoices.find((v) => v.name === settings.voiceName);
      if (match) els.voiceSelect.value = match.name;
    }
  }

  // --- IndexedDB Multi-Document Library & Progress Persistence ---
  function generateDocId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return 'doc_' + window.crypto.randomUUID();
    }
    return 'doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function setActiveDocIdStorage(id) {
    try {
      if (id) {
        window.localStorage.setItem(ACTIVE_DOC_STORAGE_KEY, id);
      } else {
        window.localStorage.removeItem(ACTIVE_DOC_STORAGE_KEY);
      }
    } catch (_) {}
  }

  function getActiveDocIdStorage() {
    try {
      return window.localStorage.getItem(ACTIVE_DOC_STORAGE_KEY) || null;
    } catch (_) {
      return null;
    }
  }

  function openDocDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
  }

  function computeDocProgressPct(doc) {
    const totalPages = Array.isArray(doc.pagesData) ? doc.pagesData.length : (doc.pageCount || 1);
    if (totalPages <= 0) return 0;
    const pIdx = Math.max(0, Math.min(totalPages - 1, Number(doc.currentPageIndex) || 0));
    const page = Array.isArray(doc.pagesData) ? doc.pagesData[pIdx] : null;
    const totalSents = page && Array.isArray(page.sentences) && page.sentences.length > 0 ? page.sentences.length : 1;
    const sIdx = Math.max(0, Math.min(totalSents - 1, Number(doc.currentSentenceIndex) || 0));
    const pageFraction = (sIdx + 1) / totalSents;
    return Math.min(100, Math.round(((pIdx + pageFraction) / totalPages) * 100));
  }

  function formatRelativeTime(ts) {
    if (!ts) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDays = Math.floor(diffHr / 24);
    if (diffDays < 7) return `${diffDays}d ago`;
    return new Date(ts).toLocaleDateString();
  }

  async function saveActiveDocumentToDb() {
    if (isSampleDoc || !activeDocId) return;
    try {
      const db = await openDocDb();
      const now = Date.now();
      const record = {
        id: activeDocId,
        title: docTitle,
        sourceType: docSourceType,
        pageCount: pagesData.length,
        pagesData,
        currentPageIndex,
        currentSentenceIndex,
        updatedAt: now
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record, activeDocId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      setActiveDocIdStorage(activeDocId);
      await refreshLibraryIndex();
    } catch (_) {
      // Non-fatal if storage is blocked
    }
  }

  function scheduleProgressSave() {
    if (isSampleDoc || !activeDocId) return;
    clearTimeout(saveProgressTimer);
    saveProgressTimer = setTimeout(() => {
      saveActiveDocumentToDb();
    }, 400);
  }

  async function refreshLibraryIndex() {
    try {
      const db = await openDocDb();
      const entries = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const results = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            resolve(results);
            return;
          }
          const key = String(cursor.key);
          const val = cursor.value;
          if (val && typeof val.title === 'string' && Array.isArray(val.pagesData) && val.pagesData.length > 0) {
            results.push({
              id: key,
              title: val.title.slice(0, 200),
              sourceType: val.sourceType === 'text' ? 'text' : 'pdf',
              pageCount: val.pagesData.length,
              currentPageIndex: Number(val.currentPageIndex) || 0,
              currentSentenceIndex: Number(val.currentSentenceIndex) || 0,
              progressPct: computeDocProgressPct(val),
              updatedAt: Number(val.updatedAt) || 0
            });
          }
          cursor.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error);
        tx.oncomplete = () => db.close();
      });

      entries.sort((a, b) => b.updatedAt - a.updatedAt);
      libraryIndex = entries;
      updateSavedDocUI();
      if (!els.libraryModal.classList.contains('hidden')) {
        renderLibraryList();
      }
    } catch (_) {
      libraryIndex = [];
      updateSavedDocUI();
    }
  }

  async function loadDocumentById(id, showResumeToast = false) {
    try {
      const db = await openDocDb();
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      });

      if (
        record &&
        typeof record.title === 'string' &&
        Array.isArray(record.pagesData) &&
        record.pagesData.length > 0
      ) {
        stopSpeech();
        resetPrecacheForDocumentChange();
        hideError();
        activeDocId = id;
        docTitle = record.title.slice(0, 200);
        docSourceType = record.sourceType === 'text' ? 'text' : 'pdf';
        isSampleDoc = false;
        pagesData = record.pagesData;
        currentPageIndex = Math.max(0, Math.min(pagesData.length - 1, Number(record.currentPageIndex) || 0));
        const maxSent = Math.max(0, (pagesData[currentPageIndex]?.sentences?.length || 1) - 1);
        currentSentenceIndex = Math.max(0, Math.min(maxSent, Number(record.currentSentenceIndex) || 0));
        setActiveDocIdStorage(activeDocId);
        updateSavedDocUI();
        renderCurrentPage();
        if (showResumeToast) {
          showToast(`Resumed "${docTitle}" (Page ${currentPageIndex + 1})`);
        }
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function deleteDocumentById(id) {
    try {
      const db = await openDocDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (_) {}

    deleteAudioCacheForDoc(id).catch(() => {});
    pendingDeleteId = null;
    await refreshLibraryIndex();

    if (activeDocId === id) {
      if (libraryIndex.length > 0) {
        await loadDocumentById(libraryIndex[0].id, false);
        showToast(`Removed document. Opened "${docTitle}".`);
      } else {
        loadSampleGuide(false);
        showToast('Removed document. Returned to Sample Guide.');
      }
    } else {
      showToast('Removed from Library.');
    }
    renderLibraryList();
  }

  async function initLibraryAndResume() {
    // Migrate legacy single-doc key if present
    try {
      const db = await openDocDb();
      const legacy = await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(LEGACY_DOC_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
      if (legacy && Array.isArray(legacy.pagesData) && legacy.pagesData.length > 0) {
        const newId = generateDocId();
        await new Promise((resolve) => {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          const store = tx.objectStore(IDB_STORE);
          store.put({ ...legacy, id: newId, sourceType: legacy.sourceType || 'pdf' }, newId);
          store.delete(LEGACY_DOC_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
        setActiveDocIdStorage(newId);
      }
      db.close();
    } catch (_) {}

    await refreshLibraryIndex();

    const savedActiveId = getActiveDocIdStorage();
    if (savedActiveId && libraryIndex.some((d) => d.id === savedActiveId)) {
      await loadDocumentById(savedActiveId, true);
    } else if (libraryIndex.length > 0 && savedActiveId !== 'sample') {
      await loadDocumentById(libraryIndex[0].id, true);
    }
  }

  function loadSampleGuide(showNotice = true) {
    stopSpeech();
    resetPrecacheForDocumentChange();
    hideError();
    activeDocId = null;
    docTitle = SAMPLE_DOC.title;
    docSourceType = 'sample';
    isSampleDoc = true;
    pagesData = SAMPLE_DOC.pages.map((paras) => buildPageModel(paras));
    currentPageIndex = 0;
    currentSentenceIndex = 0;
    setActiveDocIdStorage('sample');
    updateSavedDocUI();
    renderCurrentPage();
    if (showNotice) showToast('Opened Welcome Guide.');
  }

  function updateSavedDocUI() {
    const count = libraryIndex.length;
    if (count > 0) {
      els.libraryCountBadge.textContent = String(count);
      els.libraryCountBadge.classList.remove('hidden');
      els.savedDocInfo.textContent = `${count} document${count === 1 ? '' : 's'} saved privately on this device.`;
    } else {
      els.libraryCountBadge.classList.add('hidden');
      els.savedDocInfo.textContent = 'Documents & progress save privately in your on-device Library.';
    }
  }

  function createTrashIconSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute(
      'd',
      'M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16'
    );
    svg.appendChild(path);
    return svg;
  }

  function renderLibraryList() {
    const count = libraryIndex.length;
    els.librarySubtitle.textContent =
      count === 0
        ? 'No saved documents yet'
        : `${count} document${count === 1 ? '' : 's'} saved privately on this device`;

    if (count === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty';
      empty.textContent = 'Open a PDF or paste text to add it to your offline Library. Your reading position is saved automatically.';
      els.libraryList.replaceChildren(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const doc of libraryIndex) {
      const isActive = !isSampleDoc && activeDocId === doc.id;
      const item = document.createElement('div');
      item.className = isActive ? 'library-item is-active' : 'library-item';
      item.setAttribute('role', 'listitem');

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'library-item-main';
      mainBtn.addEventListener('click', async () => {
        pendingDeleteId = null;
        await loadDocumentById(doc.id, false);
        closeLibraryModal();
        showToast(`Opened "${doc.title}"`);
      });

      const topRow = document.createElement('div');
      topRow.className = 'library-item-top';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'library-item-title';
      titleSpan.textContent = doc.title;
      topRow.appendChild(titleSpan);

      const typeTag = document.createElement('span');
      typeTag.className = 'library-type-tag';
      typeTag.textContent = doc.sourceType === 'text' ? 'Text' : 'PDF';
      topRow.appendChild(typeTag);

      if (isActive) {
        const activeTag = document.createElement('span');
        activeTag.className = 'library-active-tag';
        activeTag.textContent = 'Open';
        topRow.appendChild(activeTag);
      }

      const meta = document.createElement('div');
      meta.className = 'library-item-meta';
      const relTime = formatRelativeTime(doc.updatedAt);
      const timeSuffix = relTime ? ` · ${relTime}` : '';
      meta.textContent = `Page ${doc.currentPageIndex + 1} of ${doc.pageCount} · ${doc.progressPct}%${timeSuffix}`;

      const track = document.createElement('div');
      track.className = 'library-progress-track';
      track.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('div');
      fill.className = 'library-progress-fill';
      fill.style.width = doc.progressPct + '%';
      track.appendChild(fill);

      mainBtn.appendChild(topRow);
      mainBtn.appendChild(meta);
      mainBtn.appendChild(track);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      const isConfirming = pendingDeleteId === doc.id;
      delBtn.className = isConfirming ? 'library-delete-btn confirming' : 'library-delete-btn';
      delBtn.setAttribute(
        'aria-label',
        isConfirming ? `Confirm delete ${doc.title}` : `Delete ${doc.title}`
      );
      if (isConfirming) {
        delBtn.textContent = 'Remove?';
      } else {
        delBtn.appendChild(createTrashIconSvg());
      }
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (pendingDeleteId === doc.id) {
          deleteDocumentById(doc.id);
        } else {
          pendingDeleteId = doc.id;
          renderLibraryList();
        }
      });

      item.appendChild(mainBtn);
      item.appendChild(delBtn);
      frag.appendChild(item);
    }

    els.libraryList.replaceChildren(frag);
  }

  function openLibraryModal() {
    pendingDeleteId = null;
    renderLibraryList();
    els.libraryModal.classList.remove('hidden');
    setTimeout(() => els.closeLibraryModalBtn.focus(), 50);
  }

  function closeLibraryModal() {
    pendingDeleteId = null;
    els.libraryModal.classList.add('hidden');
    els.libraryBtn.focus();
  }

  // --- Screen Wake Lock ---
  async function acquireWakeLock() {
    if (!settings.wakeLockEnabled || !('wakeLock' in navigator)) return;
    if (wakeLockSentinel) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      els.wakeBadge.classList.remove('hidden');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
        els.wakeBadge.classList.add('hidden');
      });
    } catch (_) {
      // Battery saver or browser policy denied wake lock
      els.wakeBadge.classList.add('hidden');
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) {
      els.wakeBadge.classList.add('hidden');
      return;
    }
    try {
      await wakeLockSentinel.release();
    } catch (_) {}
    wakeLockSentinel = null;
    els.wakeBadge.classList.add('hidden');
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (isPlaying && !isPaused) {
        acquireWakeLock();
      } else if (settings.ttsEngine === 'neural') {
        scheduleNeuralWarmupAndPrecache(500);
      }
    }
  });

  // --- Media Session API (Android lock screen & headphone buttons) ---
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: docTitle,
        artist: `Page ${currentPageIndex + 1} of ${pagesData.length}`,
        album: 'ReadAloud PDF'
      });
      navigator.mediaSession.playbackState = isPlaying && !isPaused ? 'playing' : 'paused';
    } catch (_) {}
  }

  function initMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    const handlers = [
      ['play', () => { if (!isPlaying || isPaused) togglePlayPause(); }],
      ['pause', () => { if (isPlaying && !isPaused) togglePlayPause(); }],
      ['previoustrack', () => jumpToSentence(currentSentenceIndex - 1, isPlaying && !isPaused)],
      ['nexttrack', () => jumpToSentence(currentSentenceIndex + 1, isPlaying && !isPaused)],
      ['stop', () => { stopSpeech(); currentSentenceIndex = 0; highlightActiveSentence(true); }]
    ];
    for (const [action, handler] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (_) {}
    }
  }

  // --- UI Application ---
  function formatRate(rate) {
    return Number(rate).toFixed(2).replace(/\.00$/, '.0').replace(/(\.\d)0$/, '$1') + '×';
  }

  function applySettingsToUI() {
    document.body.setAttribute('data-theme', settings.theme);
    if (els.themeColorMeta) {
      els.themeColorMeta.setAttribute('content', THEME_COLORS[settings.theme] || '#1d5b4c');
    }

    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      const selected = btn.getAttribute('data-theme-choice') === settings.theme;
      btn.classList.toggle('selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });

    const root = document.documentElement;
    root.style.setProperty('--reader-size', settings.fontSize + 'px');
    els.fontSizeSlider.value = String(settings.fontSize);
    els.fontSizeVal.textContent = settings.fontSize + 'px';

    let fontCss = "-apple-system, BlinkMacSystemFont, 'Roboto', 'Segoe UI', sans-serif";
    if (settings.fontFamily === 'verdana') fontCss = 'Verdana, Geneva, Tahoma, sans-serif';
    else if (settings.fontFamily === 'arial') fontCss = 'Arial, Helvetica, sans-serif';
    else if (settings.fontFamily === 'mono') fontCss = "'Courier New', Courier, monospace";
    root.style.setProperty('--reader-font', fontCss);
    els.fontSelect.value = settings.fontFamily;

    let leading = 1.85;
    let tracking = '0.02em';
    if (settings.spacing === 'standard') { leading = 1.6; tracking = '0em'; }
    else if (settings.spacing === 'wide') { leading = 2.15; tracking = '0.05em'; }
    root.style.setProperty('--reader-leading', String(leading));
    root.style.setProperty('--reader-tracking', tracking);
    els.spacingSelect.value = settings.spacing;

    // Scale reading ruler height comfortably to current font size & line height
    const rulerHeight = Math.max(44, Math.round(settings.fontSize * leading * 1.35));
    root.style.setProperty('--ruler-height', rulerHeight + 'px');

    document.body.classList.toggle('ruler-on', Boolean(settings.rulerEnabled));
    els.rulerToggle.checked = Boolean(settings.rulerEnabled);
    els.autoNextToggle.checked = Boolean(settings.autoNextPage);
    els.wakeLockToggle.checked = Boolean(settings.wakeLockEnabled);

    const rateLabel = formatRate(settings.rate);
    els.speedSlider.value = String(settings.rate);
    els.speedValue.textContent = rateLabel;
    els.speedPillLabel.textContent = rateLabel;

    const isNeural = settings.ttsEngine === 'neural';
    els.engineDeviceBtn.setAttribute('aria-pressed', String(!isNeural));
    els.engineNeuralBtn.setAttribute('aria-pressed', String(isNeural));
    els.deviceVoiceSection.classList.toggle('hidden', isNeural);
    els.neuralVoiceSection.classList.toggle('hidden', !isNeural);
    els.neuralVoiceSelect.value = settings.neuralVoiceId;
    els.engineHint.textContent = isNeural
      ? 'Plays real audio offline so reading continues when your screen is powered off, with lock-screen controls.'
      : "Uses your phone's built-in voice. Switch to Offline AI to keep reading with the screen locked.";

    document.querySelectorAll('[data-speed-preset]').forEach((btn) => {
      const val = parseFloat(btn.getAttribute('data-speed-preset'));
      const isSelected = Math.abs(val - settings.rate) < 0.01;
      btn.classList.toggle('selected', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    });
  }

  // --- Voices (DOM-safe, zero innerHTML) ---
  function setSingleSelectOption(selectEl, text, value = '') {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    selectEl.replaceChildren(opt);
  }

  function populateVoices() {
    if (!synth) {
      setSingleSelectOption(els.voiceSelect, 'Speech not supported in this browser');
      els.voiceSelect.disabled = true;
      return;
    }

    const raw = synth.getVoices() || [];
    if (raw.length === 0) {
      setSingleSelectOption(els.voiceSelect, 'Default device voice');
      return;
    }

    availableVoices = [...raw].sort((a, b) => {
      const aLang = (a.lang || '').toLowerCase();
      const bLang = (b.lang || '').toLowerCase();
      const aRank = aLang.startsWith('en-us') || aLang.startsWith('en-gb') ? 0 : (aLang.startsWith('en') ? 1 : 2);
      const bRank = bLang.startsWith('en-us') || bLang.startsWith('en-gb') ? 0 : (bLang.startsWith('en') ? 1 : 2);
      if (aRank !== bRank) return aRank - bRank;
      if (a.localService !== b.localService) return a.localService ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const prevSelection = settings.voiceName || els.voiceSelect.value;
    const frag = document.createDocumentFragment();
    for (const voice of availableVoices) {
      const opt = document.createElement('option');
      opt.value = voice.name;
      const cleanLang = voice.lang ? ` (${voice.lang})` : '';
      opt.textContent = `${voice.name}${cleanLang}`;
      frag.appendChild(opt);
    }
    els.voiceSelect.replaceChildren(frag);

    if (prevSelection && availableVoices.some((v) => v.name === prevSelection)) {
      els.voiceSelect.value = prevSelection;
    } else {
      const preferred =
        availableVoices.find((v) => v.default) ||
        availableVoices.find((v) => (v.lang || '').toLowerCase().startsWith('en')) ||
        availableVoices[0];
      if (preferred) {
        els.voiceSelect.value = preferred.name;
      }
    }
  }

  function getSelectedVoice() {
    const name = els.voiceSelect.value;
    return availableVoices.find((v) => v.name === name) || null;
  }

  // --- Reading Ruler (Auto-track + Mouse + Touch Drag) ---
  function setRulerTop(clientY) {
    const h = els.readingRuler.offsetHeight || 54;
    const clamped = Math.max(56, Math.min(window.innerHeight - h - 76, clientY - h / 2));
    els.readingRuler.style.top = `${clamped}px`;
  }

  function updateRulerPositionToElement(targetEl) {
    if (!settings.rulerEnabled || !targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    setRulerTop(rect.top + rect.height / 2);
  }

  let isDraggingRuler = false;
  els.rulerHandle.addEventListener('pointerdown', (e) => {
    isDraggingRuler = true;
    els.readingRuler.classList.add('dragging');
    try { els.rulerHandle.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });

  els.rulerHandle.addEventListener('pointermove', (e) => {
    if (!isDraggingRuler) return;
    setRulerTop(e.clientY);
  });

  function stopRulerDrag(e) {
    if (!isDraggingRuler) return;
    isDraggingRuler = false;
    els.readingRuler.classList.remove('dragging');
    try { els.rulerHandle.releasePointerCapture(e.pointerId); } catch (_) {}
  }
  els.rulerHandle.addEventListener('pointerup', stopRulerDrag);
  els.rulerHandle.addEventListener('pointercancel', stopRulerDrag);

  document.addEventListener('mousemove', (e) => {
    if (!settings.rulerEnabled || isPlaying || isDraggingRuler) return;
    setRulerTop(e.clientY);
  });

  // --- Page Rendering (DOM-safe, zero innerHTML) ---
  function updateReadingMeta() {
    const page = pagesData[currentPageIndex] || { sentences: [] };
    const wordCount = page.sentences.reduce((sum, s) => sum + s.split(/\s+/).filter(Boolean).length, 0);
    const mins = Math.max(1, Math.round(wordCount / (165 * settings.rate)));
    els.readingMeta.textContent = wordCount > 0 ? `${wordCount} words · ~${mins} min` : 'No text on this page';
  }

  function renderCurrentPage() {
    const totalPages = pagesData.length;
    const page = pagesData[currentPageIndex] || { sentences: [], paragraphs: [] };

    els.docSubtitle.textContent = docTitle;
    els.pageBadge.textContent = `Page ${currentPageIndex + 1} of ${totalPages}`;
    updateReadingMeta();

    els.prevPageBtn.disabled = currentPageIndex <= 0;
    els.nextPageBtn.disabled = currentPageIndex >= totalPages - 1;

    // Rebuild page jump options safely
    const selectFrag = document.createDocumentFragment();
    for (let i = 0; i < totalPages; i++) {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `Page ${i + 1} of ${totalPages}`;
      if (i === currentPageIndex) opt.selected = true;
      selectFrag.appendChild(opt);
    }
    els.pageJumpSelect.replaceChildren(selectFrag);

    if (page.sentences.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted-note';
      p.textContent = 'This page does not contain selectable text. Try the next page, or use Paste for scanned pages.';
      els.sentencesContainer.replaceChildren(p);
      updateProgressUI();
      updateMediaSession();
      return;
    }

    const contentFrag = document.createDocumentFragment();
    page.paragraphs.forEach((indices) => {
      const p = document.createElement('p');
      indices.forEach((sIdx, pos) => {
        const span = document.createElement('span');
        span.className = 'sentence-span';
        span.dataset.sentenceIndex = String(sIdx);
        span.setAttribute('role', 'button');
        span.setAttribute('tabindex', '0');
        span.textContent = page.sentences[sIdx];
        if (sIdx === currentSentenceIndex) {
          span.classList.add('active');
        }
        span.addEventListener('click', () => {
          jumpToSentence(sIdx, true);
        });
        span.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            jumpToSentence(sIdx, true);
          }
        });
        p.appendChild(span);
        if (pos < indices.length - 1) {
          p.appendChild(document.createTextNode(' '));
        }
      });
      contentFrag.appendChild(p);
    });
    els.sentencesContainer.replaceChildren(contentFrag);

    highlightActiveSentence(false);
    updateProgressUI();
    updateMediaSession();
    if (settings.ttsEngine === 'neural') {
      scheduleNeuralWarmupAndPrecache(350);
    }
  }

  function highlightActiveSentence(shouldScroll = true) {
    let activeEl = null;
    els.sentencesContainer.querySelectorAll('.sentence-span').forEach((span) => {
      const idx = Number(span.dataset.sentenceIndex);
      const isActive = idx === currentSentenceIndex;
      span.classList.toggle('active', isActive);
      span.setAttribute('aria-current', isActive ? 'true' : 'false');
      if (isActive) activeEl = span;
    });
    if (activeEl) {
      if (shouldScroll) {
        activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      requestAnimationFrame(() => updateRulerPositionToElement(activeEl));
    }
    updateProgressUI();
    scheduleProgressSave();
  }

  function updateProgressUI() {
    const page = pagesData[currentPageIndex] || { sentences: [] };
    const total = page.sentences.length;
    if (total === 0) {
      els.progressBar.style.width = '0%';
      return;
    }
    const pct = Math.min(100, Math.round(((currentSentenceIndex + 1) / total) * 100));
    els.progressBar.style.width = pct + '%';
  }

  function updatePlayButtonUI() {
    if (isPlaying && !isPaused) {
      els.playIcon.classList.add('hidden');
      els.pauseIcon.classList.remove('hidden');
      els.playPauseLabel.textContent = 'Pause';
      els.playPauseBtn.setAttribute('aria-label', 'Pause reading');
    } else if (isPlaying && isPaused) {
      els.playIcon.classList.remove('hidden');
      els.pauseIcon.classList.add('hidden');
      els.playPauseLabel.textContent = 'Resume';
      els.playPauseBtn.setAttribute('aria-label', 'Resume reading');
    } else {
      els.playIcon.classList.remove('hidden');
      els.pauseIcon.classList.add('hidden');
      els.playPauseLabel.textContent = 'Read';
      els.playPauseBtn.setAttribute('aria-label', 'Read aloud');
    }
    updateMediaSession();
  }

  // --- Background Neural TTS Engine (Piper/VITS -> <audio> for Screen-Off Playback) ---
  function createSilentWavBlob() {
    // 44-byte WAV header + 1600 zero samples (~0.08s silence at 22050 Hz, 16-bit mono)
    const numSamples = 1600;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 22050, true);
    view.setUint32(28, 22050 * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples * 2, true);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function unlockBgAudioElement() {
    if (bgAudioUnlocked) return;
    try {
      const silentUrl = URL.createObjectURL(createSilentWavBlob());
      bgAudio.src = silentUrl;
      bgAudio.muted = true;
      const p = bgAudio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          bgAudio.pause();
          bgAudio.muted = false;
          bgAudioUnlocked = true;
          URL.revokeObjectURL(silentUrl);
        }).catch(() => {
          bgAudio.muted = false;
          URL.revokeObjectURL(silentUrl);
        });
      }
    } catch (_) {}
  }

  function revokeCurrentAudioBlobUrl() {
    if (currentAudioBlobUrl) {
      URL.revokeObjectURL(currentAudioBlobUrl);
      currentAudioBlobUrl = null;
    }
  }

  function stopBgAudio() {
    bgAudio.onended = null;
    bgAudio.onerror = null;
    bgAudio.ontimeupdate = null;
    activeAudioSegments = [];
    try {
      bgAudio.pause();
      bgAudio.removeAttribute('src');
      bgAudio.load();
    } catch (_) {}
    revokeCurrentAudioBlobUrl();
  }

  function loadVitsModule() {
    if (!vitsModulePromise) {
      vitsModulePromise = import(VITS_WEB_ESM_URL)
        .then((mod) => {
          if (mod && mod.PATH_MAP && typeof mod.PATH_MAP === 'object') {
            for (const [id, relPath] of Object.entries(CUSTOM_PIPER_VOICES)) {
              if (!mod.PATH_MAP[id]) {
                mod.PATH_MAP[id] = relPath;
              }
            }
          }
          return mod;
        })
        .catch((err) => {
          vitsModulePromise = null;
          throw err;
        });
    }
    return vitsModulePromise;
  }

  // --- Dedicated Neural TTS Worker Bridge ---
  let ttsWorkerEverSucceeded = false;
  let ttsWorkerDisabled = false;

  function resetTtsWorker(errorMsg, isFatalStartup = false) {
    if (ttsWorker) {
      try { ttsWorker.terminate(); } catch (_) {}
      ttsWorker = null;
    }
    ttsWorkerWarmedVoiceId = null;
    if (isFatalStartup && !ttsWorkerEverSucceeded) {
      ttsWorkerDisabled = true;
    }
    const err = new Error(errorMsg || 'Offline AI voice worker restarted');
    for (const [, entry] of ttsWorkerPending) {
      entry.reject(err);
    }
    ttsWorkerPending.clear();
  }

  function getTtsWorker() {
    if (ttsWorkerDisabled || typeof Worker !== 'function') return null;
    if (!ttsWorker) {
      try {
        ttsWorker = new Worker('./tts-worker.js', { type: 'module' });
        ttsWorker.addEventListener('message', (event) => {
          const msg = event.data;
          if (!msg || typeof msg.id !== 'number') return;
          const pending = ttsWorkerPending.get(msg.id);
          if (!pending) return;
          if (msg.type === 'progress') {
            if (typeof pending.onProgress === 'function') {
              pending.onProgress(msg);
            }
            return;
          }
          ttsWorkerPending.delete(msg.id);
          if (msg.type === 'error') {
            pending.reject(new Error(msg.message || 'Offline AI voice error'));
          } else {
            ttsWorkerEverSucceeded = true;
            pending.resolve(msg);
          }
        });
        ttsWorker.addEventListener('error', (e) => {
          const reason = e && e.message ? e.message : 'Worker crashed';
          resetTtsWorker(reason, true);
        });
      } catch (_) {
        ttsWorker = null;
        ttsWorkerDisabled = true;
        return null;
      }
    }
    return ttsWorker;
  }

  function callTtsWorker(payload, onProgress) {
    const worker = getTtsWorker();
    if (!worker) {
      return Promise.reject(new Error('Web Workers unavailable'));
    }
    const id = ++ttsWorkerReqId;
    return new Promise((resolve, reject) => {
      ttsWorkerPending.set(id, { resolve, reject, onProgress });
      worker.postMessage({ ...payload, id });
    });
  }

  // --- Persistent On-Device Audio Cache (L2 IndexedDB + L1 RAM LRU) ---
  function hashText64(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + ((h1 >>> 16) & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
  }

  function getNeuralCacheKey(voiceId, text) {
    const clean = String(text || '').trim();
    return `${voiceId}::${hashText64(clean)}_${clean.length}`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function openAudioCacheDb() {
    if (!audioCacheDbPromise) {
      audioCacheDbPromise = new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
          reject(new Error('IndexedDB unavailable'));
          return;
        }
        const req = indexedDB.open(AUDIO_CACHE_DB_NAME, AUDIO_CACHE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(AUDIO_CACHE_STORE)) {
            const store = db.createObjectStore(AUDIO_CACHE_STORE, { keyPath: 'key' });
            store.createIndex('lastUsedAt', 'lastUsedAt', { unique: false });
            store.createIndex('docId', 'docId', { unique: false });
            store.createIndex('voiceId', 'voiceId', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            audioCacheDbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          audioCacheDbPromise = null;
          reject(req.error || new Error('Failed to open audio cache DB'));
        };
      });
    }
    return audioCacheDbPromise;
  }

  function getNeuralPcmCache(key) {
    if (!neuralPcmCache.has(key)) return null;
    const val = neuralPcmCache.get(key);
    neuralPcmCache.delete(key);
    neuralPcmCache.set(key, val);
    return val;
  }

  function putNeuralPcmCache(key, pcmObj) {
    if (neuralPcmCache.has(key)) {
      neuralPcmCache.delete(key);
    }
    neuralPcmCache.set(key, pcmObj);
    while (neuralPcmCache.size > MAX_NEURAL_CACHE) {
      const oldestKey = neuralPcmCache.keys().next().value;
      neuralPcmCache.delete(oldestKey);
    }
  }

  async function getAudioCacheEntry(key) {
    try {
      const db = await openAudioCacheDb();
      const rec = await new Promise((resolve, reject) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
        const req = tx.objectStore(AUDIO_CACHE_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (!rec || !rec.pcmBuffer || !rec.sampleRate) return null;
      const samples = new Int16Array(rec.pcmBuffer);
      // Touch LRU timestamp periodically (> 2 min stale) without blocking caller
      if (Date.now() - (Number(rec.lastUsedAt) || 0) > 120000) {
        try {
          const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
          rec.lastUsedAt = Date.now();
          tx.objectStore(AUDIO_CACHE_STORE).put(rec);
        } catch (_) {}
      }
      return { samples, sampleRate: rec.sampleRate };
    } catch (_) {
      return null;
    }
  }

  async function putAudioCacheEntry(key, voiceId, docId, pcmObj) {
    if (!pcmObj || !pcmObj.samples || !pcmObj.sampleRate) return;
    try {
      const db = await openAudioCacheDb();
      const s = pcmObj.samples;
      const pcmBuffer = s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength);
      const record = {
        key,
        voiceId,
        docId: docId || 'sample',
        sampleRate: pcmObj.sampleRate,
        pcmBuffer,
        byteLength: pcmBuffer.byteLength,
        lastUsedAt: Date.now()
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
        tx.objectStore(AUDIO_CACHE_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      scheduleAudioCachePrune();
    } catch (_) {
      // Non-fatal if storage quota is full or blocked
    }
  }

  function scheduleAudioCachePrune() {
    if (audioCachePruneTimer) return;
    audioCachePruneTimer = setTimeout(() => {
      audioCachePruneTimer = null;
      pruneAudioCacheIfNeeded().catch(() => {});
    }, 3000);
  }

  async function pruneAudioCacheIfNeeded() {
    try {
      const db = await openAudioCacheDb();
      const entries = await new Promise((resolve, reject) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
        const idx = tx.objectStore(AUDIO_CACHE_STORE).index('lastUsedAt');
        const list = [];
        const req = idx.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            resolve(list);
            return;
          }
          const val = cursor.value;
          list.push({ key: val.key, byteLength: Number(val.byteLength) || 0 });
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });

      let totalBytes = entries.reduce((sum, e) => sum + e.byteLength, 0);
      if (totalBytes <= MAX_AUDIO_CACHE_BYTES) return;

      const targetBytes = Math.floor(MAX_AUDIO_CACHE_BYTES * 0.85);
      const keysToDelete = [];
      for (const entry of entries) {
        if (totalBytes <= targetBytes) break;
        keysToDelete.push(entry.key);
        totalBytes -= entry.byteLength;
      }

      if (keysToDelete.length > 0) {
        await new Promise((resolve) => {
          const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
          const store = tx.objectStore(AUDIO_CACHE_STORE);
          for (const k of keysToDelete) {
            store.delete(k);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      }
    } catch (_) {}
  }

  async function hydratePageAudioFromDb(pageIdx, voiceId) {
    const page = pagesData[pageIdx];
    if (!page || !Array.isArray(page.sentences) || page.sentences.length === 0) return 0;

    const missingKeys = [];
    for (const sentence of page.sentences) {
      const key = getNeuralCacheKey(voiceId, sentence);
      if (!neuralPcmCache.has(key)) {
        missingKeys.push(key);
      }
    }
    if (missingKeys.length === 0) return page.sentences.length;

    try {
      const db = await openAudioCacheDb();
      await new Promise((resolve) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
        const store = tx.objectStore(AUDIO_CACHE_STORE);
        let remaining = missingKeys.length;
        for (const key of missingKeys) {
          const req = store.get(key);
          req.onsuccess = () => {
            const rec = req.result;
            if (rec && rec.pcmBuffer && rec.sampleRate) {
              putNeuralPcmCache(key, {
                samples: new Int16Array(rec.pcmBuffer),
                sampleRate: rec.sampleRate
              });
            }
            remaining--;
            if (remaining === 0) resolve();
          };
          req.onerror = () => {
            remaining--;
            if (remaining === 0) resolve();
          };
        }
        tx.onerror = () => resolve();
      });
    } catch (_) {}

    let readyCount = 0;
    for (const sentence of page.sentences) {
      if (neuralPcmCache.has(getNeuralCacheKey(voiceId, sentence))) {
        readyCount++;
      }
    }
    return readyCount;
  }

  async function deleteAudioCacheForDoc(docId) {
    if (!docId) return;
    try {
      const db = await openAudioCacheDb();
      await new Promise((resolve) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
        const idx = tx.objectStore(AUDIO_CACHE_STORE).index('docId');
        const req = idx.openCursor(IDBKeyRange.only(docId));
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {}
    refreshAudioCacheUI();
  }

  async function getAudioCacheStats() {
    try {
      const db = await openAudioCacheDb();
      return await new Promise((resolve) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readonly');
        const store = tx.objectStore(AUDIO_CACHE_STORE);
        let clipCount = 0;
        let totalBytes = 0;
        const req = store.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            resolve({ clipCount, totalBytes });
            return;
          }
          clipCount++;
          totalBytes += Number(cursor.value?.byteLength) || 0;
          cursor.continue();
        };
        req.onerror = () => resolve({ clipCount: 0, totalBytes: 0 });
      });
    } catch (_) {
      return { clipCount: 0, totalBytes: 0 };
    }
  }

  async function clearAllAudioCache() {
    cancelManualPrecache();
    clearBackgroundSynthQueue(PRIORITY_PLAYHEAD);
    neuralPcmCache.clear();
    try {
      const db = await openAudioCacheDb();
      await new Promise((resolve) => {
        const tx = db.transaction(AUDIO_CACHE_STORE, 'readwrite');
        tx.objectStore(AUDIO_CACHE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {}
    await refreshAudioCacheUI();
    showToast('Cleared pre-cached audio (AI voice model kept).');
  }

  // Check OPFS directly for the exact .onnx and .onnx.json files mapped by PATH_MAP[voiceId].
  // Works reliably for both built-in Piper voices and custom models (e.g. SPICOR en_IN).
  async function isNeuralVoiceCached(voiceId) {
    try {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        return false;
      }
      if (getTtsWorker()) {
        try {
          const res = await callTtsWorker({ type: 'checkCached', voiceId });
          if (res && typeof res.cached === 'boolean') return res.cached;
        } catch (_) {}
      }
      const tts = await loadVitsModule();
      const relPath = tts && tts.PATH_MAP ? tts.PATH_MAP[voiceId] : null;
      if (!relPath) return false;
      const onnxName = relPath.split('/').pop();
      const jsonName = onnxName + '.json';

      const root = await navigator.storage.getDirectory();
      const piperDir = await root.getDirectoryHandle('piper', { create: false });
      const onnxFile = await (await piperDir.getFileHandle(onnxName)).getFile();
      const jsonFile = await (await piperDir.getFileHandle(jsonName)).getFile();
      return onnxFile.size > 100000 && jsonFile.size > 100;
    } catch (_) {
      return false;
    }
  }

  async function refreshNeuralVoiceStatus() {
    if (settings.ttsEngine !== 'neural') return;
    try {
      const isCached = await isNeuralVoiceCached(settings.neuralVoiceId);
      const isWarm = isCached && ttsWorkerWarmedVoiceId === settings.neuralVoiceId;
      els.neuralVoiceStatus.textContent = isWarm
        ? 'Ready & warm (instant)'
        : isCached
          ? 'Ready offline (cached)'
          : 'Downloads once (~20–60 MB)';
      els.downloadVoiceBtn.textContent = isCached ? 'Ready' : 'Download';
      els.downloadVoiceBtn.disabled = isCached || isDownloadingVoice;
    } catch (_) {
      els.neuralVoiceStatus.textContent = 'Connect once to download';
      els.downloadVoiceBtn.textContent = 'Download';
      els.downloadVoiceBtn.disabled = isDownloadingVoice;
    }
    refreshAudioCacheUI();
  }

  function getPrecacheButtonLabel() {
    const remaining = Math.max(1, Math.min(5, pagesData.length - currentPageIndex));
    return remaining === 1 ? 'Pre-cache this page' : `Pre-cache ${remaining} pages`;
  }

  function resetPrecacheForDocumentChange() {
    cancelAutoPrecache();
    cancelManualPrecache();
    clearBackgroundSynthQueue(PRIORITY_PLAYHEAD, true);
  }

  async function refreshAudioCacheUI() {
    if (!els.audioCacheStatus || settings.ttsEngine !== 'neural') return;
    const voiceId = settings.neuralVoiceId;
    const page = pagesData[currentPageIndex] || { sentences: [] };
    const totalOnPage = page.sentences.length;
    if (totalOnPage > 0) {
      await hydratePageAudioFromDb(currentPageIndex, voiceId);
    }
    let readyOnPage = 0;
    for (const s of page.sentences) {
      if (neuralPcmCache.has(getNeuralCacheKey(voiceId, s))) {
        readyOnPage++;
      }
    }
    const stats = await getAudioCacheStats();
    const sizeNote = stats.totalBytes > 0 ? ` · ${formatBytes(stats.totalBytes)} saved` : '';
    if (totalOnPage > 0) {
      els.audioCacheStatus.textContent = `Page ${currentPageIndex + 1}: ${readyOnPage}/${totalOnPage} ready${sizeNote}`;
    } else {
      els.audioCacheStatus.textContent = stats.totalBytes > 0 ? `${formatBytes(stats.totalBytes)} cached` : 'Auto-caches as you read';
    }
    if (els.precachePagesBtn && !isManualPrecaching) {
      els.precachePagesBtn.textContent = getPrecacheButtonLabel();
    }
    if (els.clearAudioCacheBtn) {
      els.clearAudioCacheBtn.disabled = stats.clipCount === 0 && neuralPcmCache.size === 0;
    }
  }

  function updateVoiceDownloadUI(visible, pct = 0, label = '') {
    els.voiceDownloadProgressWrap.classList.toggle('hidden', !visible);
    if (visible) {
      els.voiceDownloadBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      els.voiceDownloadLabel.textContent = label;
    }
  }

  function updateAudioPrecacheUI(visible, pct = 0, label = '') {
    if (!els.audioPrecacheProgressWrap) return;
    els.audioPrecacheProgressWrap.classList.toggle('hidden', !visible);
    if (visible) {
      els.audioPrecacheBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      els.audioPrecacheLabel.textContent = label;
    }
  }

  async function downloadVoiceModel(voiceId, onProgress) {
    if (getTtsWorker()) {
      try {
        await callTtsWorker({ type: 'download', voiceId }, onProgress);
        ttsWorkerWarmedVoiceId = voiceId;
        return;
      } catch (err) {
        if (!ttsWorkerDisabled) throw err;
      }
    }
    const tts = await loadVitsModule();
    await tts.download(voiceId, (progress) => {
      if (typeof onProgress === 'function' && progress && progress.total > 0) {
        const pct = Math.round((progress.loaded * 100) / progress.total);
        onProgress({ stage: 'downloading', detail: `Downloading voice… ${pct}%`, pct });
      }
    });
  }

  async function downloadSelectedNeuralVoice() {
    if (isDownloadingVoice) return;
    isDownloadingVoice = true;
    els.downloadVoiceBtn.disabled = true;
    const voiceId = settings.neuralVoiceId;
    try {
      const alreadyCached = await isNeuralVoiceCached(voiceId);
      if (alreadyCached) {
        updateVoiceDownloadUI(false);
        showToast('Voice is already downloaded and ready offline!');
        scheduleNeuralWarmupAndPrecache(0);
        return;
      }
      updateVoiceDownloadUI(true, 5, 'Loading Offline AI engine…');
      await downloadVoiceModel(voiceId, (prog) => {
        if (prog.stage === 'downloading' && typeof prog.pct === 'number') {
          updateVoiceDownloadUI(true, prog.pct, `Downloading voice… ${prog.pct}%`);
        } else if (prog.detail) {
          updateVoiceDownloadUI(true, 96, prog.detail);
        }
      });
      updateVoiceDownloadUI(false);
      showToast('Offline AI voice ready! Pre-caching page audio…');
      scheduleNeuralWarmupAndPrecache(0);
    } catch (_) {
      updateVoiceDownloadUI(false);
      showError(
        'Could not download Offline AI voice',
        'Check your internet connection and try again, or switch to Device (Screen On) mode.'
      );
    } finally {
      isDownloadingVoice = false;
      refreshNeuralVoiceStatus();
    }
  }

  // Decode 16-bit mono PCM from Piper WAV and aggressively trim leading/trailing silence (fallback path)
  async function extractTrimmedPcm(wavBlob) {
    const buf = await wavBlob.arrayBuffer();
    if (buf.byteLength <= 44) return null;
    const view = new DataView(buf);

    const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
    if (riff !== 'RIFF' || wave !== 'WAVE') return null;

    const audioFormat = view.getUint16(20, true);
    const numChannels = view.getUint16(22, true);
    const sampleRate = view.getUint32(24, true);
    const bitsPerSample = view.getUint16(34, true);
    if (audioFormat !== 1 || numChannels !== 1 || bitsPerSample !== 16 || sampleRate < 8000) {
      return null;
    }

    let offset = 12;
    let dataOffset = -1;
    let dataSize = 0;
    while (offset + 8 <= buf.byteLength) {
      const chunkId = String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3)
      );
      const chunkSize = view.getUint32(offset + 4, true);
      if (chunkId === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize, buf.byteLength - dataOffset);
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    if (dataOffset < 0 || dataSize < 4) return null;

    const numSamples = Math.floor(dataSize / 2);
    const rawSamples = new Int16Array(buf, dataOffset, numSamples);

    const frameSize = Math.max(1, Math.round(sampleRate * 0.01));
    const numFrames = Math.ceil(numSamples / frameSize);
    const frameRms = new Float32Array(numFrames);
    let peakRms = 0;

    for (let f = 0; f < numFrames; f++) {
      const start = f * frameSize;
      const end = Math.min(numSamples, start + frameSize);
      let sumSq = 0;
      for (let i = start; i < end; i++) {
        const s = rawSamples[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - start));
      frameRms[f] = rms;
      if (rms > peakRms) peakRms = rms;
    }

    if (peakRms < 200) {
      return { samples: new Int16Array(0), sampleRate };
    }

    const speechThreshold = Math.max(400, peakRms * 0.045);
    let firstFrame = 0;
    while (firstFrame < numFrames && frameRms[firstFrame] < speechThreshold) firstFrame++;
    if (firstFrame >= numFrames) {
      return { samples: new Int16Array(0), sampleRate };
    }

    let lastFrame = numFrames - 1;
    while (lastFrame > firstFrame && frameRms[lastFrame] < speechThreshold) lastFrame--;

    const startSample = Math.max(0, (firstFrame - 1) * frameSize);
    const endSample = Math.min(numSamples, (lastFrame + 3) * frameSize);
    const trimmed = new Int16Array(endSample - startSample);
    trimmed.set(rawSamples.subarray(startSample, endSample));

    const fadeSamples = Math.min(Math.round(sampleRate * 0.005), Math.floor(trimmed.length / 4));
    for (let i = 0; i < fadeSamples; i++) {
      const gain = i / fadeSamples;
      trimmed[i] = Math.round(trimmed[i] * gain);
      trimmed[trimmed.length - 1 - i] = Math.round(trimmed[trimmed.length - 1 - i] * gain);
    }

    return { samples: trimmed, sampleRate };
  }

  function encodePcmToWavBlob(samples, sampleRate) {
    const byteLength = samples.length * 2;
    const outBuf = new ArrayBuffer(44 + byteLength);
    const outView = new DataView(outBuf);
    const writeStr = (off, str) => {
      for (let i = 0; i < str.length; i++) outView.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    outView.setUint32(4, 36 + byteLength, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    outView.setUint32(16, 16, true);
    outView.setUint16(20, 1, true);
    outView.setUint16(22, 1, true);
    outView.setUint32(24, sampleRate, true);
    outView.setUint32(28, sampleRate * 2, true);
    outView.setUint16(32, 2, true);
    outView.setUint16(34, 16, true);
    writeStr(36, 'data');
    outView.setUint32(40, byteLength, true);
    new Int16Array(outBuf, 44, samples.length).set(samples);
    return new Blob([outBuf], { type: 'audio/wav' });
  }

  function isEndOfParagraph(page, sentIdx) {
    if (!page || !Array.isArray(page.paragraphs)) return false;
    for (const para of page.paragraphs) {
      if (para.length > 0 && para[para.length - 1] === sentIdx) return true;
    }
    return false;
  }

  // Stitch 1 or more consecutive ready PCM sentences into one gapless WAV with exact timestamps
  function buildStitchedWav(items, page) {
    const sampleRate = items[0].pcm.sampleRate;
    const sentenceGapSamples = Math.round(sampleRate * 0.04); // 40ms tight pause after period
    const paragraphGapSamples = Math.round(sampleRate * 0.095); // 95ms subtle breath between paragraphs

    let totalSamples = 0;
    const gaps = [];
    for (let i = 0; i < items.length; i++) {
      totalSamples += items[i].pcm.samples.length;
      if (i < items.length - 1) {
        const gap = isEndOfParagraph(page, items[i].sentIdx) ? paragraphGapSamples : sentenceGapSamples;
        gaps.push(gap);
        totalSamples += gap;
      }
    }

    const combined = new Int16Array(totalSamples);
    const segments = [];
    let cursor = 0;
    for (let i = 0; i < items.length; i++) {
      const s = items[i].pcm.samples;
      const startSec = cursor / sampleRate;
      combined.set(s, cursor);
      cursor += s.length;
      const gap = i < gaps.length ? gaps[i] : 0;
      const endSec = (cursor + gap) / sampleRate;
      segments.push({
        pageIdx: items[i].pageIdx,
        sentIdx: items[i].sentIdx,
        startSec,
        endSec
      });
      cursor += gap;
    }

    return {
      wavBlob: encodePcmToWavBlob(combined, sampleRate),
      segments
    };
  }

  // --- Priority Synthesis Scheduler (Urgent playback ALWAYS jumps ahead of background pre-cache) ---
  function sortSynthQueue() {
    synthQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.seq - b.seq));
  }

  function clearBackgroundSynthQueue(minPriority = PRIORITY_PLAYHEAD, includeManual = false) {
    for (let i = synthQueue.length - 1; i >= 0; i--) {
      if (synthQueue[i].priority >= minPriority && (includeManual || !synthQueue[i].isManual)) {
        const removed = synthQueue.splice(i, 1)[0];
        synthPromises.delete(removed.key);
        removed.resolve(null);
      }
    }
  }

  async function runSingleSynthesisInWorkerOrFallback(item) {
    const { text, voiceId, allowDownload } = item;
    if (getTtsWorker()) {
      try {
        const res = await callTtsWorker(
          { type: 'synthesize', text, voiceId, allowDownload },
          (prog) => {
            if (typeof item.onProgress === 'function') {
              item.onProgress(prog);
            }
          }
        );
        ttsWorkerWarmedVoiceId = voiceId;
        return {
          samples: new Int16Array(res.pcmBuffer),
          sampleRate: res.sampleRate
        };
      } catch (err) {
        if (!ttsWorkerDisabled) throw err;
      }
    }

    // Fallback path if Web Workers are unavailable or failed to initialize
    const tts = await loadVitsModule();
    const rawWavBlob = await tts.predict(
      { text, voiceId },
      (progress) => {
        if (typeof item.onProgress === 'function' && progress && progress.total > 0) {
          const pct = Math.round((progress.loaded * 100) / progress.total);
          item.onProgress({ stage: 'downloading', detail: `Downloading offline voice… ${pct}%`, pct });
        }
      }
    );
    const pcmObj = await extractTrimmedPcm(rawWavBlob);
    return pcmObj || { rawBlob: rawWavBlob };
  }

  function drainSynthQueue() {
    if (synthInFlight || synthQueue.length === 0) return;
    sortSynthQueue();
    const item = synthQueue.shift();
    if (!item) return;

    // Fast re-check in case L1 was populated while waiting
    if (neuralPcmCache.has(item.key)) {
      synthPromises.delete(item.key);
      item.resolve(neuralPcmCache.get(item.key));
      drainSynthQueue();
      return;
    }

    synthInFlight = true;
    synthInFlightKey = item.key;

    (async () => {
      try {
        // Check L2 IndexedDB before running ONNX inference
        const dbHit = await getAudioCacheEntry(item.key);
        if (dbHit) {
          putNeuralPcmCache(item.key, dbHit);
          item.resolve(dbHit);
          return;
        }

        const pcmObj = await runSingleSynthesisInWorkerOrFallback(item);
        if (pcmObj && pcmObj.samples) {
          putNeuralPcmCache(item.key, pcmObj);
          putAudioCacheEntry(item.key, item.voiceId, item.docId, pcmObj).catch(() => {});
        }
        item.resolve(pcmObj);
      } catch (err) {
        item.reject(err);
      } finally {
        synthPromises.delete(item.key);
        synthInFlight = false;
        synthInFlightKey = null;
        if (!els.settingsModal.classList.contains('hidden')) {
          refreshAudioCacheUI();
        }
        drainSynthQueue();
      }
    })();
  }

  function synthesizeNeuralSentencePcm(text, voiceId, options = {}) {
    const cleanText = String(text || '').trim();
    const key = getNeuralCacheKey(voiceId, cleanText);
    if (neuralPcmCache.has(key)) {
      return Promise.resolve(neuralPcmCache.get(key));
    }

    const priority = typeof options.priority === 'number' ? options.priority : PRIORITY_PRECACHE;
    const allowDownload = options.allowDownload !== false;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const docId = options.docId || activeDocId || 'sample';

    const existing = synthPromises.get(key);
    if (existing) {
      // Promote priority immediately if an urgent playback request needs an already-queued sentence!
      if (priority < existing.item.priority) {
        existing.item.priority = priority;
        if (allowDownload) existing.item.allowDownload = true;
        if (onProgress) existing.item.onProgress = onProgress;
        if (synthInFlightKey !== key) {
          sortSynthQueue();
        }
      } else if (onProgress && !existing.item.onProgress) {
        existing.item.onProgress = onProgress;
      }
      return existing.promise;
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const item = {
      key,
      text: cleanText,
      voiceId,
      docId,
      priority,
      allowDownload,
      isManual: Boolean(options.isManual),
      onProgress,
      seq: ++synthSeq,
      resolve: resolveFn,
      reject: rejectFn
    };

    synthPromises.set(key, { promise, item });
    synthQueue.push(item);
    drainSynthQueue();
    return promise;
  }

  // --- Proactive Background Warmup + Auto Page Pre-Caching ---
  function cancelAutoPrecache() {
    autoPrecacheRunId++;
    clearTimeout(warmupTimer);
    warmupTimer = null;
  }

  function cancelManualPrecache() {
    if (!isManualPrecaching) return;
    manualPrecacheRunId++;
    isManualPrecaching = false;
    clearBackgroundSynthQueue(PRIORITY_PRECACHE, true);
    updateAudioPrecacheUI(false);
    if (els.precachePagesBtn) {
      els.precachePagesBtn.textContent = getPrecacheButtonLabel();
    }
    refreshAudioCacheUI();
  }

  function scheduleNeuralWarmupAndPrecache(delayMs = 300) {
    if (settings.ttsEngine !== 'neural') return;
    cancelAutoPrecache();
    const runId = ++autoPrecacheRunId;
    const targetPage = currentPageIndex;
    const targetSent = currentSentenceIndex;
    const voiceId = settings.neuralVoiceId;
    const docId = activeDocId || 'sample';

    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      runAutoWarmupAndPrecache(runId, targetPage, targetSent, voiceId, docId).catch(() => {});
    }, delayMs);
  }

  async function runAutoWarmupAndPrecache(runId, pageIdx, startSentIdx, voiceId, docId) {
    if (runId !== autoPrecacheRunId || settings.ttsEngine !== 'neural') return;

    // 1. Hydrate any already-cached clips for this page from IndexedDB into L1 RAM (~5-10ms)
    await hydratePageAudioFromDb(pageIdx, voiceId);
    if (runId !== autoPrecacheRunId) return;
    refreshAudioCacheUI();

    // 2. Only warm up & pre-synthesize if the selected voice model is ALREADY downloaded in OPFS
    // (never auto-download a 20-60 MB model in the background unprompted)
    const voiceDownloaded = await isNeuralVoiceCached(voiceId);
    if (runId !== autoPrecacheRunId || !voiceDownloaded) return;

    // 3. Warm up persistent ONNX InferenceSession off the main thread
    if (getTtsWorker() && ttsWorkerWarmedVoiceId !== voiceId) {
      try {
        const warmRes = await callTtsWorker({ type: 'warmup', voiceId, allowDownload: false });
        if (warmRes && warmRes.warmed) {
          ttsWorkerWarmedVoiceId = voiceId;
          refreshNeuralVoiceStatus();
        }
      } catch (_) {
        return;
      }
    }
    if (runId !== autoPrecacheRunId || settings.ttsEngine !== 'neural') return;
    if (document.visibilityState === 'hidden' && !isPlaying) return;

    // 4. Gently pre-synthesize the current page (from current sentence forward) + start of next page
    const targets = [];
    const page = pagesData[pageIdx];
    if (page && Array.isArray(page.sentences)) {
      for (let i = Math.max(0, startSentIdx); i < page.sentences.length; i++) {
        targets.push(page.sentences[i]);
      }
    }
    if (settings.autoNextPage && pageIdx + 1 < pagesData.length) {
      const nextPage = pagesData[pageIdx + 1];
      if (nextPage && Array.isArray(nextPage.sentences)) {
        for (let i = 0; i < Math.min(4, nextPage.sentences.length); i++) {
          targets.push(nextPage.sentences[i]);
        }
      }
    }

    for (const sentence of targets) {
      if (runId !== autoPrecacheRunId || settings.ttsEngine !== 'neural') return;
      if (settings.neuralVoiceId !== voiceId) return;
      if (document.visibilityState === 'hidden' && !isPlaying) return;
      const key = getNeuralCacheKey(voiceId, sentence);
      if (neuralPcmCache.has(key)) continue;
      try {
        await synthesizeNeuralSentencePcm(sentence, voiceId, {
          priority: PRIORITY_PRECACHE,
          allowDownload: false,
          docId
        });
      } catch (_) {
        break;
      }
    }
    refreshAudioCacheUI();
  }

  async function toggleManualMultiPagePrecache() {
    if (isManualPrecaching) {
      cancelManualPrecache();
      showToast('Stopped audio pre-caching.');
      return;
    }

    const voiceId = settings.neuralVoiceId;
    const docId = activeDocId || 'sample';
    const startPage = currentPageIndex;
    const endPage = Math.min(pagesData.length - 1, startPage + 4); // up to 5 pages

    const work = [];
    for (let p = startPage; p <= endPage; p++) {
      const page = pagesData[p];
      if (!page || !Array.isArray(page.sentences)) continue;
      const firstSent = p === startPage ? currentSentenceIndex : 0;
      for (let s = firstSent; s < page.sentences.length; s++) {
        work.push({ pageIdx: p, text: page.sentences[s] });
      }
    }
    if (work.length === 0) {
      showToast('No text to pre-cache.');
      return;
    }

    isManualPrecaching = true;
    const myRun = ++manualPrecacheRunId;
    if (els.precachePagesBtn) {
      els.precachePagesBtn.textContent = 'Stop caching';
    }
    updateAudioPrecacheUI(true, 2, 'Warming up AI voice…');

    try {
      const voiceReady = await isNeuralVoiceCached(voiceId);
      if (!voiceReady) {
        updateAudioPrecacheUI(true, 4, 'Downloading AI voice first…');
        await downloadVoiceModel(voiceId, (prog) => {
          if (myRun !== manualPrecacheRunId) return;
          if (prog.stage === 'downloading' && typeof prog.pct === 'number') {
            updateAudioPrecacheUI(true, prog.pct, `Downloading voice… ${prog.pct}%`);
          }
        });
        refreshNeuralVoiceStatus();
      }

      let done = 0;
      for (const entry of work) {
        if (myRun !== manualPrecacheRunId || !isManualPrecaching) return;
        const pct = Math.max(2, Math.round((done * 100) / work.length));
        updateAudioPrecacheUI(
          true,
          pct,
          `Caching page ${entry.pageIdx + 1} (${done}/${work.length} sentences)…`
        );
        const key = getNeuralCacheKey(voiceId, entry.text);
        if (!neuralPcmCache.has(key)) {
          const dbHit = await getAudioCacheEntry(key);
          if (dbHit) {
            putNeuralPcmCache(key, dbHit);
          } else {
            await synthesizeNeuralSentencePcm(entry.text, voiceId, {
              priority: PRIORITY_PRECACHE,
              allowDownload: true,
              isManual: true,
              docId
            });
          }
        }
        done++;
      }

      if (myRun === manualPrecacheRunId) {
        updateAudioPrecacheUI(true, 100, `Cached ${endPage - startPage + 1} page${endPage === startPage ? '' : 's'}!`);
        showToast(`Pre-cached audio for pages ${startPage + 1}–${endPage + 1}!`);
        setTimeout(() => {
          if (myRun === manualPrecacheRunId) updateAudioPrecacheUI(false);
        }, 1800);
      }
    } catch (_) {
      if (myRun === manualPrecacheRunId) {
        updateAudioPrecacheUI(false);
        showToast('Could not finish pre-caching audio.');
      }
    } finally {
      if (myRun === manualPrecacheRunId) {
        isManualPrecaching = false;
        if (els.precachePagesBtn) {
          els.precachePagesBtn.textContent = getPrecacheButtonLabel();
        }
        refreshAudioCacheUI();
      }
    }
  }

  function getNextSentenceCoords(pageIdx, sentIdx) {
    const page = pagesData[pageIdx];
    if (!page) return null;
    if (sentIdx + 1 < page.sentences.length) {
      return { pageIdx, sentIdx: sentIdx + 1 };
    }
    if (settings.autoNextPage && pageIdx + 1 < pagesData.length) {
      const nextPage = pagesData[pageIdx + 1];
      if (nextPage && nextPage.sentences.length > 0) {
        return { pageIdx: pageIdx + 1, sentIdx: 0 };
      }
    }
    return null;
  }

  function prefetchAhead(pageIdx, sentIdx, voiceId) {
    let cursor = { pageIdx, sentIdx };
    const docId = activeDocId || 'sample';
    for (let step = 0; step < 10; step++) {
      cursor = getNextSentenceCoords(cursor.pageIdx, cursor.sentIdx);
      if (!cursor) return;
      const text = pagesData[cursor.pageIdx]?.sentences?.[cursor.sentIdx];
      if (text) {
        synthesizeNeuralSentencePcm(text, voiceId, {
          priority: step < 4 ? PRIORITY_PLAYHEAD : PRIORITY_PRECACHE,
          allowDownload: true,
          docId
        }).catch(() => {});
      }
    }
  }

  function collectReadyPcmBatch(pageIdx, startSentIdx, voiceId, maxSentences = 10) {
    const page = pagesData[pageIdx];
    if (!page) return [];
    const batch = [];
    for (let i = startSentIdx; i < page.sentences.length && batch.length < maxSentences; i++) {
      const key = getNeuralCacheKey(voiceId, page.sentences[i]);
      const pcm = getNeuralPcmCache(key);
      if (!pcm || !pcm.samples) break;
      if (batch.length > 0 && pcm.sampleRate !== batch[0].pcm.sampleRate) break;
      batch.push({ pageIdx, sentIdx: i, pcm });
    }
    return batch;
  }

  function playNeuralBatch(wavBlob, segments, mySession, voiceId) {
    if (mySession !== speakSessionId || !isPlaying || isPaused) {
      hideStatus();
      return;
    }
    hideStatus();

    const prevUrl = currentAudioBlobUrl;
    currentAudioBlobUrl = URL.createObjectURL(wavBlob);
    activeAudioSegments = segments;

    bgAudio.muted = false;
    bgAudio.src = currentAudioBlobUrl;
    bgAudio.preservesPitch = true;
    bgAudio.webkitPreservesPitch = true;
    bgAudio.playbackRate = settings.rate;

    bgAudio.ontimeupdate = () => {
      if (mySession !== speakSessionId || activeAudioSegments.length <= 1) return;
      const t = bgAudio.currentTime;
      for (const seg of activeAudioSegments) {
        if (t >= seg.startSec && t < seg.endSec) {
          if (seg.pageIdx === currentPageIndex && seg.sentIdx !== currentSentenceIndex) {
            currentSentenceIndex = seg.sentIdx;
            highlightActiveSentence(true);
          }
          break;
        }
      }
    };

    const lastSeg = segments[segments.length - 1];
    bgAudio.onended = () => {
      if (mySession !== speakSessionId) return;
      activeAudioSegments = [];
      currentSentenceIndex = lastSeg.sentIdx + 1;
      highlightActiveSentence(true);
      if (isPlaying && !isPaused) {
        speakCurrentSentence(true);
      }
    };

    bgAudio.onerror = () => {
      if (mySession !== speakSessionId) return;
      stopSpeech();
      showToast('Audio playback error. Tap Read to try again.');
    };

    // Pre-generate up to 10 sentences ahead of the end of this stitched batch
    prefetchAhead(lastSeg.pageIdx, lastSeg.sentIdx, voiceId);

    const playPromise = bgAudio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(() => {
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          updateMediaSession();
        })
        .catch(() => {
          if (prevUrl) URL.revokeObjectURL(prevUrl);
        });
    } else if (prevUrl) {
      URL.revokeObjectURL(prevUrl);
    }
  }

  async function speakCurrentSentenceNeural(mySession) {
    const page = pagesData[currentPageIndex];
    const voiceId = settings.neuralVoiceId;

    // 1. Instant L1 RAM fast path: stitch all consecutive already-ready sentences
    let readyBatch = collectReadyPcmBatch(currentPageIndex, currentSentenceIndex, voiceId, 10);
    if (readyBatch.length > 0) {
      const { wavBlob, segments } = buildStitchedWav(readyBatch, page);
      playNeuralBatch(wavBlob, segments, mySession, voiceId);
      return;
    }

    // 2. Fast L2 IndexedDB path (~5-10ms): hydrate current page clips before showing any spinner!
    await hydratePageAudioFromDb(currentPageIndex, voiceId);
    if (mySession !== speakSessionId || !isPlaying || isPaused) return;
    readyBatch = collectReadyPcmBatch(currentPageIndex, currentSentenceIndex, voiceId, 10);
    if (readyBatch.length > 0) {
      const { wavBlob, segments } = buildStitchedWav(readyBatch, page);
      playNeuralBatch(wavBlob, segments, mySession, voiceId);
      return;
    }

    // 3. Urgent synthesis path: preempt background queue and show live stage progress
    const text = page.sentences[currentSentenceIndex];
    const initialMsg =
      ttsWorkerWarmedVoiceId === voiceId ? 'Generating audio…' : 'Warming up AI voice…';
    showStatus(initialMsg);

    try {
      const pcmResult = await synthesizeNeuralSentencePcm(text, voiceId, {
        priority: PRIORITY_URGENT,
        allowDownload: true,
        docId: activeDocId || 'sample',
        onProgress: (prog) => {
          if (mySession !== speakSessionId || !isPlaying || isPaused) return;
          if (prog.stage === 'downloading' && typeof prog.pct === 'number') {
            showStatus(`Downloading offline voice… ${prog.pct}%`);
            updateVoiceDownloadUI(true, prog.pct, `Downloading voice… ${prog.pct}%`);
          } else if (prog.detail) {
            showStatus(prog.detail);
          }
        }
      });

      if (mySession !== speakSessionId || !isPlaying || isPaused) {
        hideStatus();
        updateVoiceDownloadUI(false);
        return;
      }

      updateVoiceDownloadUI(false);
      refreshNeuralVoiceStatus();

      if (pcmResult && pcmResult.rawBlob) {
        playNeuralBatch(
          pcmResult.rawBlob,
          [{ pageIdx: currentPageIndex, sentIdx: currentSentenceIndex, startSec: 0, endSec: 9999 }],
          mySession,
          voiceId
        );
        return;
      }
      const batch = collectReadyPcmBatch(currentPageIndex, currentSentenceIndex, voiceId, 10);
      if (batch.length > 0) {
        const { wavBlob, segments } = buildStitchedWav(batch, page);
        playNeuralBatch(wavBlob, segments, mySession, voiceId);
      }
    } catch (err) {
      hideStatus();
      updateVoiceDownloadUI(false);
      if (mySession !== speakSessionId) return;
      stopSpeech();
      const reason =
        err && typeof err.message === 'string' && err.message.trim()
          ? ` (${err.message.trim().slice(0, 120)})`
          : '';
      showError(
        'Offline AI voice error',
        `Could not synthesize audio${reason}. Try reloading once while online so the voice engine caches, or switch to Device (Screen On) mode.`
      );
    }
  }

  // --- Android-Reliable Speech Synthesis Engine ---
  function cancelSynthSafely() {
    clearTimeout(speakDelayTimer);
    speakDelayTimer = null;
    if (synth) {
      try { synth.cancel(); } catch (_) {}
    }
    currentUtterance = null;
  }

  function stopSpeech() {
    speakSessionId++;
    cancelSynthSafely();
    stopBgAudio();
    hideStatus();
    isPlaying = false;
    isPaused = false;
    releaseWakeLock();
    updatePlayButtonUI();
  }

  function speakChunkQueue(chunks, chunkIdx, sessionId) {
    if (sessionId !== speakSessionId) return;
    if (chunkIdx >= chunks.length) {
      currentSentenceIndex++;
      highlightActiveSentence(true);
      if (isPlaying && !isPaused) {
        speakCurrentSentence(true);
      }
      return;
    }

    const utt = new SpeechSynthesisUtterance(chunks[chunkIdx]);
    const voice = getSelectedVoice();
    if (voice) {
      utt.voice = voice;
      utt.lang = voice.lang;
    }
    utt.rate = settings.rate;
    utt.pitch = 1.0;

    utt.onend = () => {
      if (sessionId !== speakSessionId) return;
      speakChunkQueue(chunks, chunkIdx + 1, sessionId);
    };

    utt.onerror = (e) => {
      if (sessionId !== speakSessionId) return;
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      stopSpeech();
      showToast('Could not play audio. Try selecting another voice.');
    };

    currentUtterance = utt;
    try {
      synth.speak(utt);
    } catch (_) {
      stopSpeech();
      showToast('Speech playback failed. Tap Read to try again.');
    }
  }

  function speakCurrentSentence(isAutoAdvance = false) {
    const page = pagesData[currentPageIndex];
    if (!page || page.sentences.length === 0) {
      stopSpeech();
      return;
    }

    if (currentSentenceIndex >= page.sentences.length) {
      if (settings.autoNextPage && currentPageIndex < pagesData.length - 1) {
        currentPageIndex++;
        currentSentenceIndex = 0;
        renderCurrentPage();
        speakCurrentSentence(true);
        return;
      }
      stopSpeech();
      currentSentenceIndex = 0;
      highlightActiveSentence(false);
      showToast('Finished reading page.');
      return;
    }

    if (settings.ttsEngine === 'neural') {
      const mySession = ++speakSessionId;
      cancelSynthSafely();
      if (!isAutoAdvance) {
        stopBgAudio();
      }
      isPlaying = true;
      isPaused = false;
      highlightActiveSentence(true);
      updatePlayButtonUI();
      acquireWakeLock();
      speakCurrentSentenceNeural(mySession);
      return;
    }

    if (!synth) {
      showError(
        'Speech not available',
        'This browser does not support built-in text-to-speech. Try switching to Offline AI (Screen Off) mode in the audio drawer.'
      );
      return;
    }

    const mySession = ++speakSessionId;
    if (!isAutoAdvance) {
      cancelSynthSafely();
      stopBgAudio();
    }

    isPlaying = true;
    isPaused = false;
    highlightActiveSentence(true);
    updatePlayButtonUI();
    acquireWakeLock();

    const chunks = splitSpeechChunks(page.sentences[currentSentenceIndex]);
    if (isAutoAdvance) {
      speakChunkQueue(chunks, 0, mySession);
    } else {
      // Short delay after synth.cancel() prevents Android Chrome from silently dropping the next utterance
      speakDelayTimer = setTimeout(() => {
        if (mySession !== speakSessionId || !isPlaying || isPaused) return;
        speakChunkQueue(chunks, 0, mySession);
      }, 60);
    }
  }

  function togglePlayPause() {
    if (settings.ttsEngine === 'neural') {
      unlockBgAudioElement();
      if (!isPlaying) {
        speakCurrentSentence();
        return;
      }
      if (!isPaused) {
        isPaused = true;
        try { bgAudio.pause(); } catch (_) {}
        releaseWakeLock();
        updatePlayButtonUI();
      } else {
        isPaused = false;
        acquireWakeLock();
        updatePlayButtonUI();
        if (bgAudio.src) {
          bgAudio.playbackRate = settings.rate;
          bgAudio.play().catch(() => speakCurrentSentence());
        } else {
          speakCurrentSentence();
        }
      }
      return;
    }

    if (!isPlaying) {
      speakCurrentSentence();
      return;
    }
    if (!isPaused) {
      // Android Chrome's synth.pause()/resume() often hangs; cancel cleanly and resume from the current sentence
      speakSessionId++;
      cancelSynthSafely();
      isPaused = true;
      releaseWakeLock();
      updatePlayButtonUI();
    } else {
      isPaused = false;
      speakCurrentSentence();
    }
  }

  function jumpToSentence(idx, autoPlay) {
    const page = pagesData[currentPageIndex];
    if (!page || page.sentences.length === 0) return;
    const targetIdx = Math.max(0, Math.min(page.sentences.length - 1, idx));
    if (settings.ttsEngine === 'neural' && (autoPlay || (isPlaying && !isPaused))) {
      unlockBgAudioElement();
      // If target sentence is already inside the active stitched audio buffer, seek instantaneously!
      if (isPlaying && activeAudioSegments.length > 0 && bgAudio.src) {
        const seg = activeAudioSegments.find(
          (s) => s.pageIdx === currentPageIndex && s.sentIdx === targetIdx
        );
        if (seg) {
          currentSentenceIndex = targetIdx;
          highlightActiveSentence(true);
          bgAudio.currentTime = seg.startSec;
          if (isPaused) {
            isPaused = false;
            acquireWakeLock();
            updatePlayButtonUI();
            bgAudio.play().catch(() => speakCurrentSentence());
          }
          return;
        }
      }
    }
    if (settings.ttsEngine === 'neural') {
      clearBackgroundSynthQueue(PRIORITY_PLAYHEAD);
    }
    currentSentenceIndex = targetIdx;
    highlightActiveSentence(true);
    if (autoPlay || (isPlaying && !isPaused)) {
      isPaused = false;
      speakCurrentSentence();
    }
  }

  function goToPage(idx) {
    if (idx < 0 || idx >= pagesData.length) return;
    const wasPlaying = isPlaying && !isPaused;
    stopSpeech();
    clearBackgroundSynthQueue(PRIORITY_PLAYHEAD);
    currentPageIndex = idx;
    currentSentenceIndex = 0;
    renderCurrentPage();
    scheduleProgressSave();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (wasPlaying) {
      speakCurrentSentence();
    }
  }

  function setSpeed(newRate, persist = true) {
    const clamped = Math.round(Math.min(2.0, Math.max(0.5, Number(newRate) || 1.0)) * 20) / 20;
    settings.rate = clamped;
    applySettingsToUI();
    updateReadingMeta();
    if (persist) saveSettings();
    if (isPlaying && !isPaused) {
      if (settings.ttsEngine === 'neural') {
        bgAudio.playbackRate = settings.rate;
      } else {
        speakCurrentSentence();
      }
    }
  }

  // --- PDF Extraction ---
  function extractParagraphsFromTextContent(textContent) {
    const items = (textContent.items || []).filter(
      (item) => typeof item.str === 'string' && item.str.trim() !== ''
    );
    if (items.length === 0) return [];

    const lines = [];
    for (const item of items) {
      const y = Math.round(item.transform[5] / 4) * 4;
      const x = item.transform[4];
      const height = Math.abs(item.height || item.transform[0] || 12);
      let line = lines.find((l) => Math.abs(l.y - y) <= Math.max(3, height * 0.45));
      if (!line) {
        line = { y, height, items: [] };
        lines.push(line);
      }
      line.items.push({ x, str: item.str, width: item.width || 0 });
    }

    lines.sort((a, b) => b.y - a.y);

    const lineTexts = lines
      .map((l) => {
        l.items.sort((a, b) => a.x - b.x);
        let text = '';
        let lastEnd = null;
        for (const it of l.items) {
          if (
            lastEnd !== null &&
            it.x - lastEnd > l.height * 0.25 &&
            !text.endsWith(' ') &&
            !it.str.startsWith(' ')
          ) {
            text += ' ';
          }
          text += it.str;
          lastEnd = it.x + it.width;
        }
        return { y: l.y, height: l.height, text: text.trim() };
      })
      .filter((l) => l.text.length > 0);

    const paragraphs = [];
    let current = '';
    let prevY = null;
    let prevHeight = 12;

    for (const line of lineTexts) {
      const gap = prevY !== null ? prevY - line.y : 0;
      const isNewParagraph = prevY !== null && gap > prevHeight * 1.65;
      if (isNewParagraph) {
        if (current.trim()) paragraphs.push(current.trim());
        current = line.text;
      } else if (!current) {
        current = line.text;
      } else if (current.endsWith('-') && !current.endsWith(' -')) {
        current = current.slice(0, -1) + line.text;
      } else {
        current += ' ' + line.text;
      }
      prevY = line.y;
      prevHeight = line.height || prevHeight;
    }
    if (current.trim()) paragraphs.push(current.trim());
    return paragraphs;
  }

  function hasPdfMagicBytes(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 5) return false;
    const header = new Uint8Array(arrayBuffer, 0, 5);
    return (
      header[0] === 0x25 && // %
      header[1] === 0x50 && // P
      header[2] === 0x44 && // D
      header[3] === 0x46 && // F
      header[4] === 0x2d    // -
    );
  }

  async function handlePdfFile(file) {
    if (!file) return;
    const lowerName = (file.name || '').toLowerCase();
    if (!lowerName.endsWith('.pdf') && file.type !== 'application/pdf') {
      showError('Not a PDF file', 'Please select a .pdf file, or use Paste for other documents.');
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      showError('File too large', 'Please choose a PDF smaller than 50 MB.');
      return;
    }
    if (!window.pdfjsLib) {
      showError(
        'PDF library unavailable',
        'Could not load the PDF reader component. Connect to the internet once to cache it for offline use, or use Paste.'
      );
      return;
    }

    stopSpeech();
    resetPrecacheForDocumentChange();
    hideError();
    const safeDisplayName = (file.name || 'document.pdf').replace(/\.pdf$/i, '').slice(0, 120);
    showStatus(`Opening "${safeDisplayName}"…`);

    try {
      const arrayBuffer = await file.arrayBuffer();
      if (!hasPdfMagicBytes(arrayBuffer)) {
        hideStatus();
        showError('Invalid PDF file', 'This file does not appear to be a valid PDF document.');
        return;
      }

      const loadingTask = window.pdfjsLib.getDocument({
        data: arrayBuffer,
        isEvalSupported: false
      });
      const pdf = await loadingTask.promise;

      const extractedPages = [];
      let totalSentences = 0;

      for (let i = 1; i <= pdf.numPages; i++) {
        showStatus(`Reading page ${i} of ${pdf.numPages}…`);
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const paras = extractParagraphsFromTextContent(content);
        const model = buildPageModel(paras);
        totalSentences += model.sentences.length;
        extractedPages.push(model);
      }

      hideStatus();

      if (totalSentences === 0) {
        showError(
          'No selectable text found',
          'This PDF appears to be made of scanned images. Run OCR on it first or copy and paste the text using Paste.'
        );
        return;
      }

      activeDocId = generateDocId();
      docTitle = safeDisplayName || 'PDF Document';
      docSourceType = 'pdf';
      isSampleDoc = false;
      pagesData = extractedPages;
      currentPageIndex = 0;
      currentSentenceIndex = 0;
      updateSavedDocUI();
      renderCurrentPage();
      await saveActiveDocumentToDb();
      showToast(`Saved "${docTitle}" (${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}) to Library!`);
    } catch (err) {
      hideStatus();
      showError(
        'Could not open this PDF',
        err && err.name === 'PasswordException'
          ? 'This PDF is password-protected. Please unlock it first before opening it here.'
          : 'The file could not be parsed. Try another PDF or copy the text into Paste.'
      );
    }
  }

  // --- Touch Swipe for Page Navigation ---
  let touchStartX = 0;
  let touchStartY = 0;
  let touchTracking = false;

  els.readerArticle.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchTracking = true;
    },
    { passive: true }
  );

  els.readerArticle.addEventListener(
    'touchend',
    (e) => {
      if (!touchTracking || e.changedTouches.length !== 1) return;
      touchTracking = false;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) > 75 && Math.abs(dx) > Math.abs(dy) * 1.8) {
        if (dx < 0 && currentPageIndex < pagesData.length - 1) {
          goToPage(currentPageIndex + 1);
        } else if (dx > 0 && currentPageIndex > 0) {
          goToPage(currentPageIndex - 1);
        }
      }
    },
    { passive: true }
  );

  // --- Event Listeners ---
  els.openPdfBtn.addEventListener('click', () => els.pdfFileInput.click());
  els.pdfFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handlePdfFile(file);
    e.target.value = '';
  });

  els.dismissErrorBtn.addEventListener('click', hideError);
  els.libraryBtn.addEventListener('click', openLibraryModal);
  els.openLibraryFromSettingsBtn.addEventListener('click', () => {
    closeSettingsModal(false);
    openLibraryModal();
  });
  els.closeLibraryModalBtn.addEventListener('click', closeLibraryModal);
  els.libraryModal.addEventListener('click', (e) => {
    if (e.target === els.libraryModal) closeLibraryModal();
  });
  els.openSampleGuideBtn.addEventListener('click', () => {
    loadSampleGuide(true);
    closeLibraryModal();
  });
  els.libraryOpenPdfBtn.addEventListener('click', () => {
    closeLibraryModal();
    els.pdfFileInput.click();
  });

  // Drag & Drop
  let dragCounter = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      dragCounter++;
      els.dropOverlay.classList.add('visible');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
    }
  });
  window.addEventListener('dragleave', () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) {
      els.dropOverlay.classList.remove('visible');
    }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    els.dropOverlay.classList.remove('visible');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handlePdfFile(file);
  });

  // Unified Settings Sheet (Voice & Playback + Reading Comfort)
  let settingsReturnFocusEl = els.settingsBtn;

  function selectSettingsTab(tabName) {
    const isVoice = tabName !== 'display';
    els.tabBtnVoice.setAttribute('aria-selected', String(isVoice));
    els.tabBtnDisplay.setAttribute('aria-selected', String(!isVoice));
    els.tabPanelVoice.classList.toggle('hidden', !isVoice);
    els.tabPanelDisplay.classList.toggle('hidden', isVoice);
    if (isVoice && settings.ttsEngine === 'neural') {
      refreshNeuralVoiceStatus();
    }
  }

  function openSettingsModal(initialTab, triggerEl) {
    settingsReturnFocusEl = triggerEl || els.settingsBtn;
    selectSettingsTab(initialTab);
    els.settingsModal.classList.remove('hidden');
    setTimeout(() => els.closeSettingsModalBtn.focus(), 50);
  }

  function closeSettingsModal(restoreFocus = true) {
    els.settingsModal.classList.add('hidden');
    if (restoreFocus && settingsReturnFocusEl && typeof settingsReturnFocusEl.focus === 'function') {
      settingsReturnFocusEl.focus();
    }
  }

  els.settingsBtn.addEventListener('click', () => openSettingsModal('display', els.settingsBtn));
  els.voiceSettingsPillBtn.addEventListener('click', () => openSettingsModal('voice', els.voiceSettingsPillBtn));
  els.closeSettingsModalBtn.addEventListener('click', () => closeSettingsModal(true));
  els.settingsModal.addEventListener('click', (e) => {
    if (e.target === els.settingsModal) closeSettingsModal(true);
  });
  els.tabBtnVoice.addEventListener('click', () => selectSettingsTab('voice'));
  els.tabBtnDisplay.addEventListener('click', () => selectSettingsTab('display'));

  // Voice Engine Mode Switch (Device vs Offline AI)
  function switchTtsEngine(engine) {
    if (!ALLOWED_ENGINES.has(engine) || settings.ttsEngine === engine) return;
    const wasPlaying = isPlaying && !isPaused;
    stopSpeech();
    cancelAutoPrecache();
    cancelManualPrecache();
    clearBackgroundSynthQueue(PRIORITY_PLAYHEAD, true);
    settings.ttsEngine = engine;
    applySettingsToUI();
    saveSettings();
    if (engine === 'neural') {
      refreshNeuralVoiceStatus();
      scheduleNeuralWarmupAndPrecache(150);
    }
    if (wasPlaying) {
      if (engine === 'neural') unlockBgAudioElement();
      speakCurrentSentence();
    }
  }
  els.engineDeviceBtn.addEventListener('click', () => switchTtsEngine('device'));
  els.engineNeuralBtn.addEventListener('click', () => switchTtsEngine('neural'));

  els.neuralVoiceSelect.addEventListener('change', () => {
    if (!ALLOWED_NEURAL_VOICES.has(els.neuralVoiceSelect.value)) return;
    cancelAutoPrecache();
    cancelManualPrecache();
    clearBackgroundSynthQueue(PRIORITY_PLAYHEAD, true);
    settings.neuralVoiceId = els.neuralVoiceSelect.value;
    saveSettings();
    refreshNeuralVoiceStatus();
    scheduleNeuralWarmupAndPrecache(150);
    if (isPlaying && !isPaused && settings.ttsEngine === 'neural') {
      speakCurrentSentence();
    }
  });

  els.downloadVoiceBtn.addEventListener('click', downloadSelectedNeuralVoice);
  if (els.precachePagesBtn) {
    els.precachePagesBtn.addEventListener('click', toggleManualMultiPagePrecache);
  }
  if (els.clearAudioCacheBtn) {
    els.clearAudioCacheBtn.addEventListener('click', clearAllAudioCache);
  }

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.getAttribute('data-theme-choice');
      if (ALLOWED_THEMES.has(choice)) {
        settings.theme = choice;
        applySettingsToUI();
        saveSettings();
      }
    });
  });

  els.fontSizeSlider.addEventListener('input', () => {
    settings.fontSize = Number(els.fontSizeSlider.value);
    applySettingsToUI();
  });
  els.fontSizeSlider.addEventListener('change', saveSettings);

  els.fontSelect.addEventListener('change', () => {
    if (ALLOWED_FONTS.has(els.fontSelect.value)) {
      settings.fontFamily = els.fontSelect.value;
      applySettingsToUI();
      saveSettings();
    }
  });

  els.spacingSelect.addEventListener('change', () => {
    if (ALLOWED_SPACINGS.has(els.spacingSelect.value)) {
      settings.spacing = els.spacingSelect.value;
      applySettingsToUI();
      saveSettings();
    }
  });

  els.rulerToggle.addEventListener('change', () => {
    settings.rulerEnabled = els.rulerToggle.checked;
    applySettingsToUI();
    const active = els.sentencesContainer.querySelector('.sentence-span.active');
    if (active) updateRulerPositionToElement(active);
    saveSettings();
  });

  els.autoNextToggle.addEventListener('change', () => {
    settings.autoNextPage = els.autoNextToggle.checked;
    saveSettings();
  });

  els.wakeLockToggle.addEventListener('change', () => {
    settings.wakeLockEnabled = els.wakeLockToggle.checked;
    if (!settings.wakeLockEnabled) {
      releaseWakeLock();
    } else if (isPlaying && !isPaused) {
      acquireWakeLock();
    }
    saveSettings();
  });

  // Playback Controls
  els.playPauseBtn.addEventListener('click', togglePlayPause);
  els.prevSentBtn.addEventListener('click', () => jumpToSentence(currentSentenceIndex - 1, false));
  els.nextSentBtn.addEventListener('click', () => jumpToSentence(currentSentenceIndex + 1, false));
  els.stopBtn.addEventListener('click', () => {
    stopSpeech();
    currentSentenceIndex = 0;
    highlightActiveSentence(true);
  });

  els.prevPageBtn.addEventListener('click', () => goToPage(currentPageIndex - 1));
  els.nextPageBtn.addEventListener('click', () => goToPage(currentPageIndex + 1));
  els.pageJumpSelect.addEventListener('change', () => goToPage(Number(els.pageJumpSelect.value)));

  // Voice & Speed Controls
  els.voiceSelect.addEventListener('change', () => {
    settings.voiceName = els.voiceSelect.value;
    saveSettings();
    if (isPlaying && !isPaused) {
      speakCurrentSentence();
    }
  });

  els.speedSlider.addEventListener('input', () => setSpeed(els.speedSlider.value, false));
  els.speedSlider.addEventListener('change', () => setSpeed(els.speedSlider.value, true));
  els.slowerBtn.addEventListener('click', () => setSpeed(settings.rate - 0.1, true));
  els.fasterBtn.addEventListener('click', () => setSpeed(settings.rate + 0.1, true));
  document.querySelectorAll('[data-speed-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSpeed(parseFloat(btn.getAttribute('data-speed-preset')), true);
    });
  });

  // Paste Text Modal
  function openPasteModal() {
    els.pasteModal.classList.remove('hidden');
    setTimeout(() => els.pasteTextarea.focus(), 50);
  }
  function closePasteModal() {
    els.pasteModal.classList.add('hidden');
    els.pasteTextBtn.focus();
  }
  els.pasteTextBtn.addEventListener('click', openPasteModal);
  els.closePasteModalBtn.addEventListener('click', closePasteModal);
  els.cancelPasteBtn.addEventListener('click', closePasteModal);
  els.pasteModal.addEventListener('click', (e) => {
    if (e.target === els.pasteModal) closePasteModal();
  });

  els.loadPastedTextBtn.addEventListener('click', async () => {
    const text = els.pasteTextarea.value.trim();
    if (!text) {
      showToast('Paste some text first.');
      return;
    }
    stopSpeech();
    resetPrecacheForDocumentChange();
    hideError();
    const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const customTitle = els.pasteTitleInput ? els.pasteTitleInput.value.trim() : '';
    const autoTitle = text.replace(/\s+/g, ' ').slice(0, 42) + (text.length > 42 ? '…' : '');
    activeDocId = generateDocId();
    docTitle = customTitle || autoTitle || 'Pasted Text';
    docSourceType = 'text';
    isSampleDoc = false;
    pagesData = [buildPageModel(paras)];
    currentPageIndex = 0;
    currentSentenceIndex = 0;
    updateSavedDocUI();
    renderCurrentPage();
    await saveActiveDocumentToDb();
    if (els.pasteTitleInput) els.pasteTitleInput.value = '';
    els.pasteTextarea.value = '';
    closePasteModal();
    showToast(`Saved "${docTitle}" to Library!`);
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (!els.pasteModal.classList.contains('hidden')) {
      if (e.key === 'Escape') closePasteModal();
      return;
    }
    if (!els.libraryModal.classList.contains('hidden')) {
      if (e.key === 'Escape') closeLibraryModal();
      return;
    }
    if (!els.settingsModal.classList.contains('hidden')) {
      if (e.key === 'Escape') closeSettingsModal(true);
      return;
    }

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      jumpToSentence(currentSentenceIndex + 1, false);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      jumpToSentence(currentSentenceIndex - 1, false);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSpeed(settings.rate + 0.1, true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSpeed(settings.rate - 0.1, true);
    } else if (e.key.toLowerCase() === 'r') {
      settings.rulerEnabled = !settings.rulerEnabled;
      applySettingsToUI();
      const active = els.sentencesContainer.querySelector('.sentence-span.active');
      if (active) updateRulerPositionToElement(active);
      saveSettings();
    }
  });

  // Keep ruler aligned on scroll / resize
  window.addEventListener(
    'scroll',
    () => {
      if (settings.rulerEnabled && isPlaying) {
        const active = els.sentencesContainer.querySelector('.sentence-span.active');
        if (active) updateRulerPositionToElement(active);
      }
    },
    { passive: true }
  );
  window.addEventListener('resize', () => {
    if (settings.rulerEnabled) {
      const active = els.sentencesContainer.querySelector('.sentence-span.active');
      if (active) updateRulerPositionToElement(active);
    }
  });

  // --- PWA Install Prompt, Service Worker & File Handler ---
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    els.installAppBtn.classList.remove('hidden');
  });

  els.installAppBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try {
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        showToast('Installing ReadAloud PDF…');
      }
    } catch (_) {}
    deferredInstallPrompt = null;
    els.installAppBtn.classList.add('hidden');
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    els.installAppBtn.classList.add('hidden');
    showToast('ReadAloud PDF installed!');
  });

  let swRegistration = null;
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          swRegistration = reg;
        })
        .catch(() => {});
    });
  }

  if (els.appVersionLabel) {
    els.appVersionLabel.textContent = APP_VERSION;
  }

  if (els.checkUpdateBtn) {
    els.checkUpdateBtn.addEventListener('click', async () => {
      showToast('Updating to latest version…');
      try {
        // Clear app-shell caches only (vendor WASM cache, IndexedDB Library/audio cache & OPFS voices stay intact)
        if ('caches' in window) {
          const keys = await window.caches.keys();
          await Promise.all(
            keys
              .filter((k) => k.startsWith('readaloud-pdf-') && !k.startsWith('readaloud-pdf-vendor-'))
              .map((k) => window.caches.delete(k))
          );
        }
        if ('serviceWorker' in navigator) {
          const reg = swRegistration || (await navigator.serviceWorker.getRegistration());
          if (reg) {
            await reg.update();
            const worker = reg.installing || reg.waiting;
            if (worker) {
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, 2500);
                worker.addEventListener('statechange', () => {
                  if (worker.state === 'activated' || worker.state === 'redundant') {
                    clearTimeout(timer);
                    resolve();
                  }
                });
              });
            }
          }
        }
      } catch (_) {}
      window.location.reload();
    });
  }

  // Handle PDF files opened via PWA file_handlers
  if ('launchQueue' in window && window.launchQueue) {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams.files || launchParams.files.length === 0) return;
      try {
        const handle = launchParams.files[0];
        const file = await handle.getFile();
        if (file) handlePdfFile(file);
      } catch (_) {}
    });
  }

  // --- Initialize ---
  if (synth && 'onvoiceschanged' in synth) {
    synth.onvoiceschanged = populateVoices;
  }
  populateVoices();
  initMediaSessionHandlers();
  updateSavedDocUI();
  renderCurrentPage();
  loadSettings().then(async () => {
    if (settings.ttsEngine === 'neural') {
      refreshNeuralVoiceStatus();
    }
    await initLibraryAndResume();
    if (settings.ttsEngine === 'neural') {
      scheduleNeuralWarmupAndPrecache(250);
    }
  });

  if (window.pageVault && typeof window.pageVault.onRestore === 'function') {
    window.pageVault.onRestore(() => {
      loadSettings();
    });
  }
})();
