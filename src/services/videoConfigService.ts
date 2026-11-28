import { Bytes, collection, deleteDoc, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';

export interface DailyVideoData {
  title: string;
  description: string;
  category: string;
  videoUrl: string;
  dateFormatted?: string;
  updatedAt: string;
  videoStorageId?: string;
  videoChunksCount?: number;
  videoMimeType?: string;
  videoFileName?: string;
  videoSizeBytes?: number;
}

export const DEFAULT_VIDEO_PATH = '/assets/leader_video_afp.mp4';
const LEGACY_VIDEO_PATH = '/assets/aistudio/WhatsApp_Video_2026-11-11_at_2.13.30_PM_351f875b.mp4';
export const FIRESTORE_VIDEO_PREFIX = 'firestore://';
export const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB limit
const VIDEO_CHUNK_BYTES = 512 * 1024; // 512 KB raw binary per Firestore doc (well under 1 MiB limit)

const SITE_CONFIG_COLLECTION = 'site_config';
const DAILY_VIDEO_DOC = 'daily_video';
const VIDEO_FILES_COLLECTION = 'daily_video_files';
const STORAGE_KEY = 'leader_daily_video_config';

const IDB_NAME = 'leader_video_cache_v1';
const IDB_STORE = 'videos';

export function isFirestoreVideoUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.trim().startsWith(FIRESTORE_VIDEO_PREFIX);
}

export function extractVideoStorageId(url: string | undefined): string | null {
  if (!isFirestoreVideoUrl(url)) return null;
  const id = (url || '').trim().slice(FIRESTORE_VIDEO_PREFIX.length).split('/')[0]?.trim();
  return id || null;
}

export function normalizeVideoUrl(url: string | undefined): string {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) return '';
  // Heal legacy paths and ephemeral blob: URLs accidentally saved from local file inputs
  if (trimmed === LEGACY_VIDEO_PATH || trimmed.startsWith('blob:')) {
    return DEFAULT_VIDEO_PATH;
  }
  return trimmed;
}

/**
 * Converts YouTube (watch, youtu.be, shorts) or Vimeo URLs to embeddable iframe URLs
 * so videos consume 0 bytes of Render bandwidth.
 */
export function getEmbedVideoUrl(rawUrl: string): string | null {
  const url = (rawUrl || '').trim();
  if (!url) return null;

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

    if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (parsed.pathname.startsWith('/shorts/')) {
        const id = parsed.pathname.split('/shorts/')[1]?.split('/')[0];
        if (id) return `https://www.youtube.com/embed/${id}?rel=0&playsinline=1`;
      }
      if (parsed.pathname.startsWith('/embed/')) {
        return url;
      }
      const id = parsed.searchParams.get('v');
      if (id) return `https://www.youtube.com/embed/${id}?rel=0&playsinline=1`;
    }

    if (host === 'youtu.be') {
      const id = parsed.pathname.slice(1).split('/')[0];
      if (id) return `https://www.youtube.com/embed/${id}?rel=0&playsinline=1`;
    }

    if (host === 'vimeo.com') {
      const id = parsed.pathname.slice(1).split('/')[0];
      if (id && /^\d+$/.test(id)) return `https://player.vimeo.com/video/${id}`;
    }
  } catch {
    return null;
  }

  return null;
}

export const DEFAULT_DAILY_VIDEO: DailyVideoData = {
  title: '¿NOVENO RETIRO DE AFP? ¿HASTA S/ 22,000?',
  description:
    'Se viene hablando de una nueva propuesta legislativa que plantea permitir el retiro de hasta 4 UIT de los fondos de AFP, equivalentes a S/ 22,000.\n\n📌 ¿Cómo serían los desembolsos?\n📌 ¿En qué situación se encuentra el proyecto?\n📌 ¿Qué falta para que pueda aprobarse?',
  category: 'ACTUALIDAD',
  videoUrl: DEFAULT_VIDEO_PATH,
  dateFormatted: 'noviembre de 2026',
  updatedAt: new Date().toISOString(),
};

// ==================== IndexedDB Local Cache for Fast Instant Replay ====================

function openVideoCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const dbInstance = req.result;
        if (!dbInstance.objectStoreNames.contains(IDB_STORE)) {
          dbInstance.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function getCachedVideoBlob(videoId: string): Promise<Blob | null> {
  const idb = await openVideoCacheDb();
  if (!idb) return null;
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(videoId);
      req.onsuccess = () => {
        const result = req.result;
        resolve(result instanceof Blob ? result : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function saveCachedVideoBlob(videoId: string, blob: Blob): Promise<void> {
  const idb = await openVideoCacheDb();
  if (!idb) return;
  try {
    const tx = idb.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    // Prune older entries to keep visitor browser storage lightweight
    const keysReq = store.getAllKeys();
    keysReq.onsuccess = () => {
      const keys = keysReq.result || [];
      for (const k of keys) {
        if (k !== videoId) {
          store.delete(k);
        }
      }
      store.put(blob, videoId);
    };
  } catch {
    // ignore cache errors (e.g., quota/incognito)
  }
}

// ==================== Cloud Video Upload & Resolution (Firestore Binary Chunks) ====================

export interface UploadedVideoResult {
  videoStorageId: string;
  chunksCount: number;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
}

/**
 * Splits a video File into <= 512 KB raw Firestore Bytes chunks so any browser/device
 * on the internet can play it reliably forever (no temporary blob: URLs).
 */
export async function uploadVideoFileToFirestore(
  file: File,
  onProgress?: (percent: number) => void
): Promise<UploadedVideoResult> {
  if (file.size <= 0) {
    throw new Error('El archivo de video está vacío.');
  }
  if (file.size > MAX_VIDEO_UPLOAD_BYTES) {
    throw new Error(
      `El video pesa ${(file.size / (1024 * 1024)).toFixed(1)} MB y supera el límite de 25 MB. Comprímelo o usa un enlace de YouTube / Shorts.`
    );
  }

  if (onProgress) onProgress(5);

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const totalBytes = bytes.byteLength;
  const chunksCount = Math.ceil(totalBytes / VIDEO_CHUNK_BYTES);
  const rand = Math.floor(1000 + Math.random() * 9000);
  const videoStorageId = `vid_${Date.now()}_${rand}`;
  const mimeType = (file.type && file.type.startsWith('video/') ? file.type : 'video/mp4').slice(0, 64);
  const fileName = (file.name || `${videoStorageId}.mp4`).slice(0, 200);
  const createdAt = new Date().toISOString();

  if (onProgress) onProgress(12);

  // Upload chunks in parallel batches of 4
  const MAX_CONCURRENT = 4;
  let uploaded = 0;

  for (let i = 0; i < chunksCount; i += MAX_CONCURRENT) {
    const batchIndices: number[] = [];
    for (let j = i; j < Math.min(i + MAX_CONCURRENT, chunksCount); j++) {
      batchIndices.push(j);
    }

    await Promise.all(
      batchIndices.map((chunkIndex) => {
        const start = chunkIndex * VIDEO_CHUNK_BYTES;
        const end = Math.min(start + VIDEO_CHUNK_BYTES, totalBytes);
        const slice = bytes.subarray(start, end);
        const chunkRef = doc(db, VIDEO_FILES_COLLECTION, videoStorageId, 'chunks', `c_${chunkIndex}`);
        return setDoc(chunkRef, {
          chunkIndex,
          data: Bytes.fromUint8Array(slice),
        });
      })
    );

    uploaded += batchIndices.length;
    if (onProgress) {
      const pct = Math.min(88, Math.round(12 + (uploaded / chunksCount) * 76));
      onProgress(pct);
    }
  }

  // Save metadata document once all chunks are safely written
  await setDoc(doc(db, VIDEO_FILES_COLLECTION, videoStorageId), {
    videoId: videoStorageId,
    fileName,
    mimeType,
    sizeBytes: totalBytes,
    chunksCount,
    createdAt,
  });

  if (onProgress) onProgress(95);

  // Pre-warm local IndexedDB cache for instant playback
  await saveCachedVideoBlob(videoStorageId, file);

  if (onProgress) onProgress(100);

  return {
    videoStorageId,
    chunksCount,
    mimeType,
    fileName,
    sizeBytes: totalBytes,
  };
}

/**
 * Deletes an uploaded video's Firestore metadata & chunks (best-effort cleanup)
 */
export async function deleteStoredVideoFile(videoStorageId: string | undefined): Promise<void> {
  if (!videoStorageId) return;
  try {
    const chunksSnap = await getDocs(collection(db, VIDEO_FILES_COLLECTION, videoStorageId, 'chunks'));
    await Promise.all(chunksSnap.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(doc(db, VIDEO_FILES_COLLECTION, videoStorageId));
  } catch (err) {
    console.warn('Could not clean up old Firestore video chunks:', err);
  }
}

function extractUint8ArrayFromChunkField(rawData: unknown): Uint8Array | null {
  if (!rawData) return null;
  if (rawData instanceof Uint8Array) return rawData;
  if (typeof (rawData as Bytes).toUint8Array === 'function') {
    return (rawData as Bytes).toUint8Array();
  }
  if (typeof rawData === 'string') {
    const binary = atob(rawData);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return null;
}

/**
 * Resolves a DailyVideoData entry into a playable browser video source URL.
 * - Normal paths / URLs are returned directly.
 * - `firestore://vid_...` entries are fetched (with IndexedDB cache) and returned as a local Blob URL.
 */
export async function resolvePlayableVideoUrl(
  config: DailyVideoData
): Promise<{ src: string; isObjectUrl: boolean }> {
  const normalizedUrl = normalizeVideoUrl(config.videoUrl);
  if (!normalizedUrl) {
    return { src: '', isObjectUrl: false };
  }

  const videoId = extractVideoStorageId(normalizedUrl) || config.videoStorageId;
  if (!isFirestoreVideoUrl(normalizedUrl) || !videoId) {
    return { src: normalizedUrl, isObjectUrl: false };
  }

  // 1. Try instant IndexedDB cache first
  const cachedBlob = await getCachedVideoBlob(videoId);
  if (cachedBlob) {
    return { src: URL.createObjectURL(cachedBlob), isObjectUrl: true };
  }

  // 2. Determine chunk count & mimeType from config or Firestore metadata doc
  let chunksCount = config.videoChunksCount || 0;
  let mimeType = config.videoMimeType || 'video/mp4';

  if (chunksCount <= 0) {
    const metaSnap = await getDoc(doc(db, VIDEO_FILES_COLLECTION, videoId));
    if (metaSnap.exists()) {
      const meta = metaSnap.data();
      chunksCount = Number(meta.chunksCount || 0);
      if (typeof meta.mimeType === 'string' && meta.mimeType) {
        mimeType = meta.mimeType;
      }
    }
  }

  if (chunksCount <= 0) {
    throw new Error('No se encontraron los fragmentos del video en la nube.');
  }

  // 3. Download binary chunks in parallel batches of 6
  const parts: BlobPart[] = new Array(chunksCount);
  const FETCH_BATCH = 6;

  for (let i = 0; i < chunksCount; i += FETCH_BATCH) {
    const batch: number[] = [];
    for (let j = i; j < Math.min(i + FETCH_BATCH, chunksCount); j++) {
      batch.push(j);
    }

    const snaps = await Promise.all(
      batch.map((idx) => getDoc(doc(db, VIDEO_FILES_COLLECTION, videoId, 'chunks', `c_${idx}`)))
    );

    snaps.forEach((snap, offsetIdx) => {
      const chunkIdx = batch[offsetIdx];
      if (!snap.exists()) {
        throw new Error(`Falta el fragmento c_${chunkIdx} del video.`);
      }
      const bytes = extractUint8ArrayFromChunkField(snap.data().data);
      if (!bytes) {
        throw new Error(`Formato inválido en fragmento c_${chunkIdx}.`);
      }
      parts[chunkIdx] = new Uint8Array(bytes);
    });
  }

  const assembledBlob = new Blob(parts, { type: mimeType });
  await saveCachedVideoBlob(videoId, assembledBlob);

  return { src: URL.createObjectURL(assembledBlob), isObjectUrl: true };
}

function parseDailyVideoRecord(raw: Partial<DailyVideoData>): DailyVideoData {
  const normalizedUrl = typeof raw.videoUrl === 'string' ? normalizeVideoUrl(raw.videoUrl) : '';
  const hasFirestoreVideo = isFirestoreVideoUrl(normalizedUrl);
  return {
    title: raw.title ?? DEFAULT_DAILY_VIDEO.title,
    description: raw.description ?? DEFAULT_DAILY_VIDEO.description,
    category: raw.category ?? DEFAULT_DAILY_VIDEO.category,
    videoUrl: normalizedUrl,
    dateFormatted: raw.dateFormatted ?? DEFAULT_DAILY_VIDEO.dateFormatted,
    updatedAt: raw.updatedAt ?? DEFAULT_DAILY_VIDEO.updatedAt,
    videoStorageId: hasFirestoreVideo ? raw.videoStorageId : undefined,
    videoChunksCount: hasFirestoreVideo ? raw.videoChunksCount : undefined,
    videoMimeType: hasFirestoreVideo ? raw.videoMimeType : undefined,
    videoFileName: hasFirestoreVideo ? raw.videoFileName : undefined,
    videoSizeBytes: hasFirestoreVideo ? raw.videoSizeBytes : undefined,
  };
}

/**
 * Fetches the active daily video configuration from Firestore (with local fallback)
 */
export async function getDailyVideoConfig(): Promise<DailyVideoData> {
  let localData: DailyVideoData | null = null;
  try {
    const local = localStorage.getItem(STORAGE_KEY);
    if (local) {
      const parsed = JSON.parse(local);
      localData = parseDailyVideoRecord(parsed);
      if (parsed.videoUrl && typeof parsed.videoUrl === 'string' && parsed.videoUrl.startsWith('blob:')) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(localData));
      }
    }
  } catch {
    // ignore
  }

  try {
    const docRef = doc(db, SITE_CONFIG_COLLECTION, DAILY_VIDEO_DOC);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data() as Partial<DailyVideoData>;
      const merged = parseDailyVideoRecord({
        ...data,
        videoUrl: typeof data.videoUrl === 'string' ? data.videoUrl : '',
      });
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
      } catch {
        // ignore
      }
      return merged;
    }
  } catch (err) {
    console.warn('Could not fetch daily video config from Firestore:', err);
  }

  return localData || DEFAULT_DAILY_VIDEO;
}

/**
 * Saves a new daily video configuration to Firestore and notifies the app.
 * Guards strictly against saving transient browser `blob:` URLs.
 */
export async function saveDailyVideoConfig(data: Partial<DailyVideoData>): Promise<DailyVideoData> {
  const rawUrl = typeof data.videoUrl === 'string' ? data.videoUrl.trim() : '';
  if (rawUrl.startsWith('blob:')) {
    throw new Error(
      'No se puede guardar un enlace temporal del navegador (blob:). Sube el archivo de video primero para guardarlo en la nube.'
    );
  }

  const cleanData: DailyVideoData = {
    title: (data.title || DEFAULT_DAILY_VIDEO.title).trim(),
    description: (data.description || DEFAULT_DAILY_VIDEO.description).trim(),
    category: (data.category || DEFAULT_DAILY_VIDEO.category).trim(),
    videoUrl: rawUrl,
    dateFormatted:
      data.dateFormatted || new Date().toLocaleDateString('es-PE', { month: 'long', year: 'numeric' }),
    updatedAt: new Date().toISOString(),
  };

  if (isFirestoreVideoUrl(rawUrl) && data.videoStorageId) {
    cleanData.videoStorageId = data.videoStorageId;
    if (typeof data.videoChunksCount === 'number') cleanData.videoChunksCount = data.videoChunksCount;
    if (data.videoMimeType) cleanData.videoMimeType = data.videoMimeType;
    if (data.videoFileName) cleanData.videoFileName = data.videoFileName;
    if (typeof data.videoSizeBytes === 'number') cleanData.videoSizeBytes = data.videoSizeBytes;
  }

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cleanData));
  } catch {
    // ignore
  }

  window.dispatchEvent(new CustomEvent('leader_daily_video_updated', { detail: cleanData }));

  const docRef = doc(db, SITE_CONFIG_COLLECTION, DAILY_VIDEO_DOC);
  await setDoc(docRef, cleanData);

  return cleanData;
}

/**
 * Removes the currently published video, leaving only the text announcement/advice
 */
export async function removeDailyVideo(): Promise<DailyVideoData> {
  const current = await getDailyVideoConfig();
  const oldStorageId = current.videoStorageId;
  const saved = await saveDailyVideoConfig({
    ...current,
    videoUrl: '',
    videoStorageId: undefined,
    videoChunksCount: undefined,
    videoMimeType: undefined,
    videoFileName: undefined,
    videoSizeBytes: undefined,
    updatedAt: new Date().toISOString(),
  });
  if (oldStorageId) {
    deleteStoredVideoFile(oldStorageId).catch(() => {});
  }
  return saved;
}
