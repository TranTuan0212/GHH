export interface User {
  id: string;
  username: string;
  role: 'ADMIN' | 'USER';
  allowedMode?: 'mode1' | 'mode2' | 'all';
  isBlocked: boolean;
  expiresAt: string;
  isExpired?: boolean;
  createdAt?: string;
  activatedAt?: string;
  countdown?: string;
  countdownStatus?: 'ACTIVE' | 'WARNING' | 'EXPIRED';
  assignedRoom?: string;
  devices?: UserDevice[];
}

export interface UserDevice {
  id: string;
  userId: string;
  deviceUuid: string;
  deviceModel: string;
  appType?: 'APP_LIVE' | 'APP_INPUT';
  deviceFingerprint?: string;
  isLiveDevice: boolean;
  lastLogin: string;
  createdAt?: string;
  activatedAt?: string;
  expiresAt?: string;
  countdown?: string;
  countdownStatus?: 'ACTIVE' | 'WARNING' | 'EXPIRED';
  voiceKey?: string;
  voiceUnlocked?: boolean;
  voiceLicense?: {
    licenseKey: string;
    expiresAt: string;
    isLifetime: boolean;
    isUsed: boolean;
  } | null;
}


export interface StreamSession {
  id: string;
  userId: string;
  username: string;
  streamKey: string;
  status: 'LIVE' | 'ENDED';
  roomId?: string;
  vodUrl?: string;
  // URL playlist HLS do server (NMS + FFmpeg) sinh ra, web player tự fetch bằng hls.js.
  hlsPlaylistUrl?: string;
  startedAt: string;
  endedAt?: string;
}

export interface GpsLog {
  id: string;
  streamId: string;
  userId: string;
  roomId?: string;
  lat: number;
  lng: number;
  recordedAt: string;
}

export interface DataEntry {
  id: string;
  streamId: string;
  userId: string;
  roomId?: string;
  cardValue: string;
  itemValue?: string;
  groupIndex: number; // 1, 2, 3...
  sequenceOrder: number;
  createdAt: string;
}

export type CardEntry = DataEntry;

export type SplitLayoutMode = '60-40' | '50-50' | 'single';

export interface AiCardBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface AiDetectedCard {
  code: string;
  rank: string;
  suit: 'S' | 'C' | 'D' | 'H';
  suitSymbol: string;
  suitColor: 'red' | 'black';
  displayShort: string;
  vietnameseName: string;
  remoteCardValue: string;
  confidence: number;
  rawMaxConf: number;
  votes: number;
  totalModels: number;
  modelNames: string[];
  frameVotes: number;
  totalFrames: number;
  pipsDetected: number;
  box: AiCardBox;
}

export interface AiFrameSummary {
  index: number;
  timestampMs?: number;
  cards: Array<{ code: string; displayShort: string; confidence: number; votes: number }>;
  topCode: string | null;
  topConfidence: number;
  elapsedMs: number;
}

export interface AiDetectResponse {
  ok: boolean;
  cards: AiDetectedCard[];
  primaryCard: AiDetectedCard | null;
  frameResults: AiFrameSummary[];
  bestFrameIndex: number;
  elapsedMs: number;
  modelsUsed: string[];
  totalParamsM: number;
  mode: 'sniper' | 'full';
  quality: 'ultra' | 'fast';
  passesRun: string[];
  error?: string;
}

export type AiEngineMode = 'hybrid' | 'gemini-lite' | 'gemini-flash' | 'local';

export interface AiStatusInfo {
  ready: boolean;
  loading: boolean;
  cpuCores: number;
  modelsDir: string;
  loadedModels: Array<{ id: string; label: string; paramsM: number; weight: number; sizeMB: number }>;
  totalParamsM: number;
  missingModels: string[];
  missingDependencies: string[];
  setupCommand: string;
  error?: string;
  gemini?: {
    configured: boolean;
    maskedKey: string;
    source: 'env' | 'file' | 'none';
    models: { lite: string; flash: string };
  };
}

export interface AiFilmstripFrame {
  src: string;
  tsMs: number;
  sharpness: number;
}

export interface AiCapturePayload {
  frames: string[]; // base64 JPEG data URLs (1 or top-3 sharpest frames sent to AI)
  timestamps: number[]; // relative ms e.g. [-180, -140, -90] or [0]
  filmstrip?: AiFilmstripFrame[]; // up to 6 time-spread frames around click so user can inspect & re-detect any frame
  mode: 'sniper' | 'full';
  autoRotate: boolean;
  roiSizePx?: number;
  roiWidthPx?: number;
  roiHeightPx?: number;
  reactionOffsetMs?: number;
  capturedAt: number;
  sourceTimeSec?: number;
  sourceType?: 'HLS' | 'WEBRTC' | 'UPLOAD';
  videoWidth?: number;
  videoHeight?: number;
  cropWidth?: number;
  cropHeight?: number;
  scannedFrames?: number;
  sharpnessScores?: number[];
  burstRadius?: 0 | 5 | 10;
}

export interface AiCaptureMeta {
  sourceType?: 'HLS' | 'WEBRTC' | 'UPLOAD';
  videoWidth?: number;
  videoHeight?: number;
  cropWidth?: number;
  cropHeight?: number;
  scannedFrames?: number;
  sharpnessScores?: number[];
  burstRadius?: 0 | 5 | 10;
  reactionOffsetMs?: number;
}

export interface AiRoundItem {
  id: string;
  status: 'scanning' | 'detected' | 'unrecognized' | 'hidden' | 'manual';
  code: string; // e.g. "KH", "HIDDEN", or "" when unrecognized
  displayShort: string; // e.g. "K♥", "?", or "—"
  vietnameseName: string;
  suitColor: 'red' | 'black' | 'hidden' | 'empty';
  remoteCardValue: string; // "1".."13", "__hidden__", or "" when unrecognized
  confidence: number;
  votes: number;
  totalModels: number;
  sentToApp: boolean;
  capturedAt: number;
  snapshotFrames: string[];
  filmstrip?: AiFilmstripFrame[];
  bestFrameIndex: number;
  timestamps: number[];
  captureMeta?: AiCaptureMeta;
  result?: AiDetectResponse;
}

export interface LiveTopPlayerItem {
  rank: number;
  name: string;
  resultTitle: string;
  resultDetail: string;
  score: number;
  cards: string[];
  isLung?: boolean;
}

export interface LiveRoundResultPayload {
  roomId: string;
  gameType: string;
  showdownSummary: string;
  topPlayers: LiveTopPlayerItem[];
  totalPlayers: number;
  timestamp: number;
}

export interface VoiceMicStatusPayload {
  roomId: string;
  active: boolean;
  activeDenoiser: string;
  sampleRate: number;
  denoiseMode: string;
  deviceName?: string;
  asrModel?: string;
  updatedAt: number;
}


