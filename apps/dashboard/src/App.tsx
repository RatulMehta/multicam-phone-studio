import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronDown,
  Circle,
  CircleCheck,
  Clock,
  Cpu,
  FolderOpen,
  HardDrive,
  History,
  Lock,
  Mic,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Wifi,
  X,
} from 'lucide-react';

interface CameraSettings {
  exposureBiasEv?: number;
  exposureMode?: 'auto' | 'manual';
  iso?: number;
  shutterSec?: number;
  focusMode?: 'auto' | 'locked';
  lensPosition?: number;
  whiteBalanceMode?: 'auto' | 'locked';
}

interface DeviceItem {
  id: string;
  name: string;
  room?: string;
  connectionState: string;
  isSimulated: boolean;
  thermalState: string;
  batteryLevel: number;
  isCharging: boolean;
  freeDiskBytes: number;
  installDaysLeft: number | null;
  staleAlert: boolean;
  installWarning: boolean;
  bestClockRttMs: number | null;
  cameraSettings?: CameraSettings | null;
}

interface TakeItem {
  takeId: string;
  deviceId: string;
  state: string;
  reason: string | null;
  videoFramesWritten: number;
  audioSamplesWritten: number;
  droppedFrames: number;
  fileSizeBytes: number;
}

interface SessionItem {
  id: string;
  name: string;
  plannedMinutes: number;
  bitrateMbps: number;
  status: string;
  result: string;
  isSimulated: boolean;
  motionTriggered?: boolean;
  createdAt: string;
  takes: TakeItem[];
}

interface AudioDeviceItem {
  id: string;
  name: string;
}

interface AppState {
  protocolVersion: string;
  lanHost: string;
  port: number;
  freeDiskBytes: number;
  devices: DeviceItem[];
  activeSession: SessionItem | null;
  sessions: SessionItem[];
  recentEvents: Array<{ ts: string; deviceId: string | null; event: string }>;
  audioInputDeviceId?: string | null;
  audioRecorderStatus?: {
    recording: boolean;
    processing?: boolean;
    sessionId: string | null;
    deviceId: string | null;
    outputPath: string | null;
  };
  remoteTrigger?: {
    abShutterEnabled: boolean;
    abShutterConnected?: boolean;
    abShutterSeized?: boolean;
    lastTriggerAt: string | null;
    lastTriggerSource: string | null;
  };
  motionTriggered?: boolean;
  processingProgress?: {
    sessionId: string;
    audioDone: boolean;
    uploadedVideos: number;
    expectedVideos: number;
  } | null;
}

function fmtGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function fmtElapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function fmtCodeSplit(token: string): string {
  const clean = token.replace(/\s+/g, '');
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  return token;
}

function fmtCountdown(expiresAt: string, nowMs: number): string {
  const remSec = Math.max(0, Math.floor((new Date(expiresAt).getTime() - nowMs) / 1000));
  const m = Math.floor(remSec / 60);
  const s = remSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const DURATION_PRESETS = [5, 10, 30, 60];

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [notice, setNotice] = useState<string>('');
  const [alertModal, setAlertModal] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [initializedSelection, setInitializedSelection] = useState(false);

  // Rail popovers & drawers
  const [micOpen, setMicOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);

  // Pairing token + countdown
  const [qr, setQr] = useState<{ svg: string; token: string; expiresAt: string } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Session options
  const [sessionName, setSessionName] = useState('Untitled session');
  const [plannedMinutes, setPlannedMinutes] = useState<number>(10);
  const [bitrateMbps, setBitrateMbps] = useState<8 | 12>(12);
  const [motionTriggered, setMotionTriggered] = useState<boolean>(false);
  const [abShutterEnabled, setAbShutterEnabled] = useState<boolean>(true);
  const [stopPending, setStopPending] = useState<boolean>(false);

  // One-tap Record orchestration
  const [autoRecordPhase, setAutoRecordPhase] = useState<'idle' | 'preparing' | 'starting'>('idle');
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null);
  const [recordStartTs, setRecordStartTs] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);

  // New recordings badge & completion toast
  const [unreadRecordingsCount, setUnreadRecordingsCount] = useState<number>(0);
  const [completionToast, setCompletionToast] = useState<string>('');
  const seenCompletedSessionIdsRef = useRef<Set<string>>(new Set());
  const initializedCompletedSessionsRef = useRef<boolean>(false);

  // Identify feedback
  const [identifiedIds, setIdentifiedIds] = useState<Record<string, boolean>>({});

  // Audio input
  const [audioDevices, setAudioDevices] = useState<AudioDeviceItem[]>([]);
  const [selectedAudioId, setSelectedAudioId] = useState<string>('');

  // Camera sheet
  const [editingCameraId, setEditingCameraId] = useState<string | null>(null);
  const [camDraft, setCamDraft] = useState<CameraSettings>({
    exposureBiasEv: 0,
    exposureMode: 'auto',
    iso: 100,
    shutterSec: 1 / 60,
    focusMode: 'auto',
    lensPosition: 0.5,
    whiteBalanceMode: 'auto',
  });
  const [camStatus, setCamStatus] = useState<string>('');
  const [previewTick, setPreviewTick] = useState<number>(0);
  const [previewLoaded, setPreviewLoaded] = useState<boolean>(false);
  const previewTimerRef = useRef<number | null>(null);
  const camDebounceRef = useRef<number | null>(null);

  const loadAudioDevices = useCallback(async () => {
    try {
      const r = await fetch('/api/audio/devices');
      const data = await r.json();
      if (data.ok && Array.isArray(data.devices)) {
        setAudioDevices(data.devices);
        setSelectedAudioId(data.selectedDeviceId ?? '');
      }
    } catch {
      // ignore if endpoint unavailable
    }
  }, []);

  const changeAudioDevice = useCallback(async (deviceId: string) => {
    setSelectedAudioId(deviceId);
    try {
      const res = await fetch('/api/audio/device', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: deviceId || null }),
      });
      if (!res.ok) setNotice('Could not save Mac audio input device');
    } catch {
      setNotice('Could not save Mac audio input device');
    }
  }, []);

  // Initial state & WebSocket
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (state?.activeSession) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [state?.activeSession]);

  useEffect(() => {
    fetch('/api/state')
      .then((r) => r.json())
      .then((data: AppState) => {
        setState(data);
        if (data.audioInputDeviceId !== undefined) {
          setSelectedAudioId(data.audioInputDeviceId ?? '');
        }
        setSelectedIds(data.devices.filter((d) => d.connectionState === 'ONLINE').map((d) => d.id));
        setInitializedSelection(true);
      })
      .catch(() => setNotice('Could not reach coordinator'));

    loadAudioDevices();

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${window.location.host}/ws/dashboard`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'STATE') {
          setState(msg.data);
        } else if (msg.type === 'PAIRING_REFRESHED' && msg.data?.qrSvg && msg.data?.pairing) {
          setQr({
            svg: msg.data.qrSvg,
            token: msg.data.pairing.token,
            expiresAt: msg.data.pairing.expiresAt,
          });
        } else if (msg.type === 'REMOTE_TOGGLE') {
          window.dispatchEvent(new CustomEvent('mcs:remote-toggle', { detail: msg }));
        } else if (msg.type === 'PREPARE_ERROR' && typeof msg.message === 'string') {
          setAlertModal(msg.message);
        }
      } catch {
        // ignore malformed frame
      }
    };
    return () => ws.close();
  }, [loadAudioDevices]);

  // Countdown tick while pair modal is open
  useEffect(() => {
    if (!pairOpen) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pairOpen]);

  // Auto-select newly paired online devices before first manual interaction
  useEffect(() => {
    if (!initializedSelection && state && state.devices.length > 0) {
      setSelectedIds(state.devices.filter((d) => d.connectionState === 'ONLINE').map((d) => d.id));
      setInitializedSelection(true);
    }
  }, [state, initializedSelection]);

  useEffect(() => {
    if (state?.remoteTrigger?.abShutterEnabled !== undefined) {
      setAbShutterEnabled(state.remoteTrigger.abShutterEnabled);
    }
    if (state?.motionTriggered !== undefined) {
      setMotionTriggered(state.motionTriggered);
    }
  }, [state?.remoteTrigger?.abShutterEnabled, state?.motionTriggered]);

  const devices = state?.devices ?? [];
  const onlineDevices = useMemo(() => devices.filter((d) => d.connectionState === 'ONLINE'), [devices]);
  const includedOnlineDevices = useMemo(
    () => onlineDevices.filter((d) => selectedIds.includes(d.id)),
    [onlineDevices, selectedIds],
  );

  const isProcessing = Boolean(
    stopPending ||
      state?.sessions?.some((s) => s.status === 'PROCESSING') ||
      state?.audioRecorderStatus?.processing,
  );
  const isRecording =
    !isProcessing &&
    Boolean(
      state?.activeSession?.takes.some(
        (t) => t.state === 'ARMED' || t.state === 'WATCHING' || t.state === 'RECORDING',
      ) || state?.audioRecorderStatus?.recording,
    );
  const isPreparing =
    autoRecordPhase === 'preparing' ||
    Boolean(state?.activeSession?.takes.some((t) => t.state === 'PREPARING'));
  const inclusionLocked = isRecording || isPreparing || isProcessing || autoRecordPhase === 'starting';

  // One-tap auto-start: once pending session takes are all READY/ARMED, fire /start
  useEffect(() => {
    if (autoRecordPhase !== 'preparing' || !pendingSessionId || !state?.activeSession) return;
    if (state.activeSession.id !== pendingSessionId) return;
    const takes = state.activeSession.takes;
    if (takes.length === 0) return;

    const failedTake = takes.find(
      (t) => t.state === 'NOT_READY' || t.state === 'FAILED' || t.state === 'ABORTED',
    );
    if (failedTake) {
      const dev = devices.find((d) => d.id === failedTake.deviceId);
      setAlertModal(
        `${dev?.name ?? failedTake.deviceId} is not ready${failedTake.reason ? `: ${failedTake.reason}` : ''}`,
      );
      setAutoRecordPhase('idle');
      setPendingSessionId(null);
      return;
    }

    const allReady = takes.every((t) => t.state === 'READY' || t.state === 'ARMED');
    if (allReady) {
      setAutoRecordPhase('starting');
      fetch(`/api/sessions/${pendingSessionId}/start`, { method: 'POST' })
        .then(async (res) => {
          const data = await res.json();
          if (!res.ok) {
            setNotice(data.error ?? 'Could not start recording');
          } else {
            setRecordStartTs(Date.now());
            setElapsedSec(0);
          }
        })
        .catch(() => setNotice('Could not reach coordinator to start recording'))
        .finally(() => {
          setAutoRecordPhase('idle');
          setPendingSessionId(null);
        });
    }
  }, [state, autoRecordPhase, pendingSessionId, devices]);

  // Live elapsed timer
  useEffect(() => {
    if (!isRecording) {
      setRecordStartTs(null);
      setElapsedSec(0);
      return;
    }
    const start = recordStartTs ?? Date.now();
    if (!recordStartTs) setRecordStartTs(start);
    const id = window.setInterval(() => {
      setElapsedSec((Date.now() - start) / 1000);
    }, 250);
    return () => window.clearInterval(id);
  }, [isRecording, recordStartTs]);

  // Live camera preview start/stop & frame polling
  useEffect(() => {
    if (!editingCameraId) return;
    const deviceId = editingCameraId;
    setPreviewLoaded(false);
    setPreviewTick(Date.now());

    fetch(`/api/devices/${deviceId}/preview/start`, { method: 'POST' }).catch(() => {});
    previewTimerRef.current = window.setInterval(() => {
      setPreviewTick(Date.now());
    }, 350);

    return () => {
      if (previewTimerRef.current !== null) window.clearInterval(previewTimerRef.current);
      if (camDebounceRef.current !== null) window.clearTimeout(camDebounceRef.current);
      fetch(`/api/devices/${deviceId}/preview/stop`, { method: 'POST' }).catch(() => {});
    };
  }, [editingCameraId]);

  const generateQR = useCallback(async () => {
    setNotice('');
    try {
      const res = await fetch('/api/pairing/token', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) return setNotice(data.error ?? 'Failed to create QR token');
      setQr({ svg: data.qrSvg, token: data.pairing.token, expiresAt: data.pairing.expiresAt });
    } catch {
      setNotice('Could not generate pairing QR code');
    }
  }, []);

  const openPairModal = useCallback(() => {
    setMicOpen(false);
    setOptionsOpen(false);
    setPairOpen(true);
    if (!qr) generateQR();
  }, [qr, generateQR]);

  // Track newly completed recordings for the Recordings tab badge + toast
  useEffect(() => {
    if (!state?.sessions) return;
    const completed = state.sessions.filter((s) => s.status === 'COMPLETED');
    if (!initializedCompletedSessionsRef.current) {
      for (const s of completed) seenCompletedSessionIdsRef.current.add(s.id);
      initializedCompletedSessionsRef.current = true;
      return;
    }

    const newlyCompleted = completed.filter((s) => !seenCompletedSessionIdsRef.current.has(s.id));
    if (newlyCompleted.length === 0) return;

    for (const s of newlyCompleted) seenCompletedSessionIdsRef.current.add(s.id);
    setUnreadRecordingsCount((prev) => prev + newlyCompleted.length);
    const latest = newlyCompleted[0];
    setCompletionToast(
      newlyCompleted.length === 1
        ? `Recording completed: ${latest.name}`
        : `${newlyCompleted.length} recordings completed`,
    );
  }, [state?.sessions]);

  useEffect(() => {
    if (!completionToast) return;
    const t = window.setTimeout(() => setCompletionToast(''), 5000);
    return () => window.clearTimeout(t);
  }, [completionToast]);

  const openRecordingsFolder = useCallback(async () => {
    setNotice('');
    setUnreadRecordingsCount(0);
    try {
      const res = await fetch('/api/recordings/open', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) setNotice(data.error ?? 'Could not open recordings folder');
    } catch {
      setNotice('Could not reach coordinator to open recordings folder');
    }
  }, []);

  const identify = useCallback(async (id: string) => {
    setIdentifiedIds((prev) => ({ ...prev, [id]: true }));
    window.setTimeout(() => {
      setIdentifiedIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }, 2200);
    await fetch(`/api/devices/${id}/identify`, { method: 'POST' }).catch(() => {});
  }, []);

  const toggleInclusion = useCallback(
    (id: string) => {
      if (inclusionLocked) return;
      setSelectedIds((prev) => {
        const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
        fetch('/api/devices/selection', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceIds: next }),
        }).catch(() => {});
        return next;
      });
    },
    [inclusionLocked],
  );

  const changeRoom = useCallback(async (deviceId: string, room: string) => {
    try {
      const res = await fetch(`/api/devices/${deviceId}/room`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room }),
      });
      if (!res.ok) setNotice('Could not update camera room');
    } catch {
      setNotice('Could not reach coordinator to update room');
    }
  }, []);

  const startRoomNow = useCallback(async (sessionId: string, deviceId: string) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}/start-room`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      });
      if (!res.ok) setNotice('Could not start room recording');
    } catch {
      setNotice('Could not reach coordinator to start room');
    }
  }, []);

  const toggleAbShutter = useCallback(async (enabled: boolean) => {
    setAbShutterEnabled(enabled);
    try {
      await fetch('/api/remote/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ abShutterEnabled: enabled }),
      });
    } catch {
      // ignore
    }
  }, []);

  const toggleMotionTriggered = useCallback(async (enabled: boolean) => {
    setMotionTriggered(enabled);
    try {
      await fetch('/api/remote/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ motionTriggered: enabled }),
      });
    } catch {
      // ignore
    }
  }, []);

  const openCameraSheet = useCallback((d: DeviceItem) => {
    const existing = d.cameraSettings ?? {};
    setEditingCameraId(d.id);
    setCamDraft({
      exposureBiasEv: existing.exposureBiasEv ?? 0,
      exposureMode: existing.exposureMode ?? 'auto',
      iso: existing.iso ?? 100,
      shutterSec: existing.shutterSec ?? 1 / 60,
      focusMode: existing.focusMode ?? 'auto',
      lensPosition: existing.lensPosition ?? 0.5,
      whiteBalanceMode: existing.whiteBalanceMode ?? 'auto',
    });
    setCamStatus('');
  }, []);

  const saveCameraSettings = useCallback(
    async (deviceId: string, override?: CameraSettings, closeAfter = false) => {
      if (camDebounceRef.current !== null) {
        window.clearTimeout(camDebounceRef.current);
        camDebounceRef.current = null;
      }
      const payload = override ?? camDraft;
      setCamStatus(closeAfter ? 'Saving…' : 'Updating live…');
      try {
        const res = await fetch(`/api/devices/${deviceId}/camera`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) {
          setCamStatus(data.error ?? 'Failed to save camera settings');
          return;
        }
        if (override) setCamDraft({ ...override });
        setCamStatus(data.sent ? 'Live' : 'Saved for next connect');
        if (closeAfter) setEditingCameraId(null);
      } catch {
        setCamStatus('Could not reach coordinator');
      }
    },
    [camDraft],
  );

  const updateCamDraft = useCallback(
    (next: CameraSettings, immediate = false) => {
      setCamDraft(next);
      const deviceId = editingCameraId;
      if (!deviceId) return;
      if (camDebounceRef.current !== null) window.clearTimeout(camDebounceRef.current);
      if (immediate) {
        saveCameraSettings(deviceId, next, false);
      } else {
        camDebounceRef.current = window.setTimeout(() => {
          saveCameraSettings(deviceId, next, false);
        }, 120);
      }
    },
    [editingCameraId, saveCameraSettings],
  );

  const handleOneTapRecord = useCallback(async () => {
    setNotice('');
    if (includedOnlineDevices.length === 0) {
      setNotice('At least one included camera must be online to record.');
      return;
    }
    setEditingCameraId(null);
    setMicOpen(false);
    setOptionsOpen(false);
    setAutoRecordPhase('preparing');
    try {
      const res = await fetch('/api/sessions/prepare', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: sessionName.trim() || 'Untitled session',
          plannedMinutes,
          bitrateMbps,
          motionTriggered,
          deviceIds: includedOnlineDevices.map((d) => d.id),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAlertModal((data.blockers ?? [data.error ?? 'Could not prepare recording']).join(' · '));
        setAutoRecordPhase('idle');
        return;
      }
      setPendingSessionId(data.session.id);
    } catch {
      setNotice('Could not reach coordinator');
      setAutoRecordPhase('idle');
    }
  }, [includedOnlineDevices, sessionName, plannedMinutes, bitrateMbps, motionTriggered]);

  const handleStop = useCallback(async () => {
    if (!state?.activeSession) return;
    setNotice('');
    setStopPending(true);
    try {
      await fetch(`/api/sessions/${state.activeSession.id}/stop`, { method: 'POST' });
    } finally {
      setAutoRecordPhase('idle');
      setPendingSessionId(null);
      setStopPending(false);
    }
  }, [state?.activeSession]);

  const handleAbort = useCallback(async () => {
    const id = pendingSessionId ?? state?.activeSession?.id;
    if (!id) return;
    setNotice('');
    await fetch(`/api/sessions/${id}/abort`, { method: 'POST' });
    setAutoRecordPhase('idle');
    setPendingSessionId(null);
  }, [pendingSessionId, state?.activeSession?.id]);

  // Keyboard & AB Shutter 3 Bluetooth remote shortcuts:
  // - R starts recording when idle
  // - AB Shutter 3 (AudioVolumeUp / VolumeUp / Enter) toggles Record / Stop when enabled
  // - Esc closes overlays
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      if (e.key === 'Escape') {
        if (alertModal) setAlertModal('');
        else
        if (editingCameraId) setEditingCameraId(null);
        else if (pairOpen) setPairOpen(false);
        else if (historyOpen) setHistoryOpen(false);
        else if (optionsOpen) setOptionsOpen(false);
        else if (micOpen) setMicOpen(false);
        return;
      }
      if (inInput) return;

      const isAbShutterKey =
        abShutterEnabled &&
        !editingCameraId &&
        !pairOpen &&
        (e.key === 'AudioVolumeUp' || e.key === 'VolumeUp' || (e.key === 'Enter' && tag !== 'BUTTON'));

      if (isAbShutterKey) {
        e.preventDefault();
        fetch('/api/remote/trigger', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ source: 'AB Shutter 3' }),
        }).catch(() => {});

        if (isRecording) {
          handleStop();
        } else if (!isProcessing && autoRecordPhase === 'idle' && includedOnlineDevices.length > 0) {
          handleOneTapRecord();
        }
        return;
      }

      if (e.key === 'r' || e.key === 'R') {
        if (!isRecording && !isProcessing && autoRecordPhase === 'idle' && includedOnlineDevices.length > 0) {
          e.preventDefault();
          handleOneTapRecord();
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    alertModal,
    editingCameraId,
    pairOpen,
    historyOpen,
    optionsOpen,
    micOpen,
    isRecording,
    isProcessing,
    abShutterEnabled,
    autoRecordPhase,
    includedOnlineDevices.length,
    handleOneTapRecord,
    handleStop,
  ]);

  const activeTakesByDevice = useMemo(() => {
    const map = new Map<string, TakeItem>();
    for (const t of state?.activeSession?.takes ?? []) map.set(t.deviceId, t);
    return map;
  }, [state?.activeSession?.takes]);

  const editingDev = editingCameraId
    ? devices.find((d) => d.id === editingCameraId) ?? null
    : null;

  const activeMicName = useMemo(() => {
    if (!selectedAudioId) return 'iPhone audio only';
    return audioDevices.find((d) => d.name === selectedAudioId)?.name ?? selectedAudioId;
  }, [selectedAudioId, audioDevices]);

  const canRecord =
    includedOnlineDevices.length > 0 && !isPreparing && !isProcessing && autoRecordPhase === 'idle';

  const qrExpired = qr ? new Date(qr.expiresAt).getTime() <= nowMs : false;

  return (
    <div className="console-shell">
      {/* Header (56px, hairline bottom border) */}
      <header className="console-header">
        <div className="header-left">
          <div className="brand-mark">
            <span className="brand-glyph">
              <Camera size={16} strokeWidth={1.6} />
            </span>
            <span>MultiCam Studio</span>
          </div>
          {state && (
            <div className="header-meta tabular">
              <span>
                <Wifi size={13} strokeWidth={1.6} />
                {state.lanHost}:{state.port}
              </span>
              <span>·</span>
              <span>
                <HardDrive size={13} strokeWidth={1.6} />
                {fmtGB(state.freeDiskBytes)} free
              </span>
            </div>
          )}
        </div>
        <button className="btn-pair" onClick={openPairModal}>
          <Plus size={15} strokeWidth={2} />
          Pair Phone
        </button>
      </header>

      <div className="console-body">
        {/* Sidebar Rail */}
        <aside className="sidebar-rail" aria-label="Studio navigation">
          <div>
            <div className="rail-section-label">STUDIO</div>
            <nav className="rail-nav">
              <button
                className={`rail-item ${micOpen ? 'active' : ''}`}
                title="Audio input"
                onClick={() => {
                  setOptionsOpen(false);
                  setMicOpen((v) => !v);
                }}
              >
                <Mic size={17} strokeWidth={1.6} />
                <span className="rail-label">Audio input</span>
                {state?.audioRecorderStatus?.recording && <span className="rail-rec-dot" />}
              </button>

              <button
                className={`rail-item ${optionsOpen ? 'active' : ''}`}
                aria-expanded={optionsOpen}
                title="Options"
                onClick={() => {
                  setMicOpen(false);
                  setOptionsOpen((v) => !v);
                }}
              >
                <SlidersHorizontal size={17} strokeWidth={1.6} />
                <span className="rail-label">Options</span>
              </button>

              <button
                className="rail-item"
                title="Recordings"
                onClick={openRecordingsFolder}
              >
                <FolderOpen size={17} strokeWidth={1.6} />
                <span className="rail-label">Recordings</span>
                {unreadRecordingsCount > 0 && (
                  <span className="rail-badge-count tabular" aria-label={`${unreadRecordingsCount} new recordings`}>
                    {unreadRecordingsCount}
                  </span>
                )}
              </button>

              <button
                className={`rail-item ${historyOpen ? 'active' : ''}`}
                title="History"
                onClick={() => setHistoryOpen(true)}
              >
                <History size={17} strokeWidth={1.6} />
                <span className="rail-label">History</span>
              </button>
            </nav>
          </div>

          <div className="rail-footer">
            <span className={`dot-6 ${state ? 'green' : 'amber'}`} style={{ marginTop: 4 }} />
            <div className="rail-footer-text">
              <div className="rail-footer-title">Local network</div>
              <div className="rail-footer-sub">
                {state ? 'All systems ready' : 'Connecting to coordinator'}
              </div>
            </div>
          </div>
        </aside>

        {/* Main Canvas */}
        <main className="console-canvas">
          <div className="canvas-heading">
            <div>
              <div className="canvas-eyebrow">YOUR CAMERAS</div>
              <h2 className="canvas-title">
                {devices.length === 0
                  ? 'Your studio is ready.'
                  : `${devices.length} camera${devices.length === 1 ? '' : 's'} connected`}
              </h2>
            </div>

            {devices.length > 0 && (
              <div
                className={`status-pill tabular ${
                  isRecording
                    ? 'recording'
                    : isPreparing
                      ? 'warn'
                      : onlineDevices.length > 0
                        ? 'ready'
                        : ''
                }`}
              >
                <span
                  className={`dot-6 ${
                    isRecording ? 'red' : isPreparing ? 'amber' : onlineDevices.length > 0 ? 'green' : ''
                  }`}
                />
                {isRecording
                  ? `${includedOnlineDevices.length} recording`
                  : isPreparing
                    ? 'Waiting for READY'
                    : `${onlineDevices.length} ready`}
              </div>
            )}
          </div>

          {devices.length === 0 ? (
            <div className="empty-console">
              <div className="empty-rings">
                <Camera size={28} strokeWidth={1.6} />
              </div>
              <h2>Great takes start here.</h2>
              <p>
                Pair your first phone to turn it into a camera. Your studio, connected on the same Wi-Fi.
              </p>
              <button className="btn-pair" onClick={openPairModal}>
                Pair your first phone
              </button>
              <span className="empty-footnote">No cables. No cloud. Just your local network.</span>
            </div>
          ) : (
            <div className="camera-grid">
              {devices.map((d) => {
                const included = selectedIds.includes(d.id);
                const online = d.connectionState === 'ONLINE';
                const take = activeTakesByDevice.get(d.id);
                const isWarm = d.thermalState === 'fair' || d.thermalState === 'serious' || d.thermalState === 'critical';
                const isIdentified = Boolean(identifiedIds[d.id]);

                const stateText = take?.state === 'RECORDING'
                  ? 'Recording'
                  : take?.state === 'WATCHING'
                    ? 'Watching room…'
                    : take?.state === 'PREPARING' || take?.state === 'ARMED'
                      ? 'Preparing'
                      : take?.state === 'NOT_READY'
                        ? 'Not ready'
                        : take?.state === 'FAILED'
                          ? 'Failed'
                          : online
                            ? isWarm
                              ? 'Online · Warm'
                              : 'Online'
                            : 'Offline';

                const dotColor = take?.state === 'RECORDING' || take?.state === 'NOT_READY' || take?.state === 'FAILED'
                  ? 'red'
                  : take?.state === 'WATCHING' || take?.state === 'PREPARING' || take?.state === 'ARMED'
                    ? 'amber'
                    : online
                      ? 'green'
                      : '';

                return (
                  <article
                    key={d.id}
                    className={`camera-card ${!included ? 'excluded' : ''} ${!online ? 'offline' : ''} ${
                      isIdentified ? 'identified' : ''
                    }`}
                  >
                    <div className="card-header">
                      <div>
                        <div className="card-title">
                          <span className={`dot-6 ${dotColor}`} />
                          <span>{d.name}</span>
                        </div>
                        <div className="card-subtitle" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span>{d.isSimulated ? 'Simulated iPhone' : 'iPhone'} · {stateText}</span>
                          <select
                            aria-label={`Room for ${d.name}`}
                            disabled={inclusionLocked}
                            value={d.room ?? 'Room 1'}
                            onChange={(e) => changeRoom(d.id, e.target.value)}
                            style={{
                              background: '#2c2c2e',
                              color: '#f5f5f7',
                              border: '1px solid #38383a',
                              borderRadius: 6,
                              fontSize: 11,
                              padding: '1px 5px',
                            }}
                          >
                            <option value="Room 1">Room 1</option>
                            <option value="Room 2">Room 2</option>
                            <option value="Room 3">Room 3</option>
                            <option value="Room 4">Room 4</option>
                          </select>
                        </div>
                      </div>

                      <button
                        className={`inclusion-btn ${included ? 'included' : ''}`}
                        aria-pressed={included}
                        aria-label={included ? `Exclude ${d.name}` : `Include ${d.name}`}
                        disabled={inclusionLocked}
                        onClick={() => toggleInclusion(d.id)}
                      >
                        {included ? (
                          <CircleCheck size={19} strokeWidth={1.7} />
                        ) : (
                          <Circle size={19} strokeWidth={1.7} />
                        )}
                      </button>
                    </div>

                    <button
                      className="card-preview"
                      aria-label={`Open camera controls for ${d.name}`}
                      onClick={() => openCameraSheet(d)}
                    >
                      {online ? (
                        <img
                          src={`/api/devices/${d.id}/preview.jpg?t=${Math.floor(nowMs / 2000)}`}
                          alt={`${d.name} live preview`}
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      ) : null}
                      <span className="card-preview-empty">
                        <Camera size={15} strokeWidth={1.6} />
                        {online ? 'Click for live preview' : 'Offline — tap to inspect'}
                      </span>
                    </button>

                    <div className="vitals-row tabular">
                      <span>{d.batteryLevel >= 0 ? `${Math.round(d.batteryLevel * 100)}%` : '—'}</span>
                      <span className={isWarm ? 'warm' : ''}>
                        <Cpu size={13} strokeWidth={1.6} />
                        {d.thermalState === 'nominal' ? 'Cool' : 'Warm'}
                      </span>
                      <span>
                        <HardDrive size={13} strokeWidth={1.6} />
                        {d.freeDiskBytes > 0 ? `${fmtGB(d.freeDiskBytes)} free` : '—'}
                      </span>
                    </div>

                    {take && (take.state === 'RECORDING' || take.videoFramesWritten > 0) ? (
                      <div className="card-meta-row tabular">
                        <span>{take.videoFramesWritten} frames</span>
                        <span>{take.droppedFrames} dropped</span>
                        <span>{fmtGB(take.fileSizeBytes)}</span>
                      </div>
                    ) : (
                      <div className="card-meta-row tabular">
                        <span>1080p · 30 fps</span>
                        {d.installDaysLeft !== null && (
                          <span
                            className={
                              d.installDaysLeft === 0
                                ? 'install-expired'
                                : d.installDaysLeft <= 2
                                  ? 'install-warn'
                                  : ''
                            }
                          >
                            Install · {d.installDaysLeft} days left
                          </span>
                        )}
                      </div>
                    )}

                    {take && (take.state === 'NOT_READY' || take.state === 'FAILED') && take.reason && (
                      <div className="card-error-note" role="alert">
                        {take.reason}
                      </div>
                    )}

                    <div className="card-actions">
                      {take?.state === 'WATCHING' && state?.activeSession ? (
                        <button
                          className="btn-secondary"
                          onClick={() => startRoomNow(state.activeSession!.id, d.id)}
                        >
                          <Circle size={13} strokeWidth={2} />
                          Start Room
                        </button>
                      ) : (
                        <button
                          className="btn-secondary"
                          disabled={!online}
                          onClick={() => identify(d.id)}
                        >
                          {isIdentified ? <Check size={14} strokeWidth={1.8} /> : <Sparkles size={14} strokeWidth={1.6} />}
                          {isIdentified ? 'Identified' : 'Identify'}
                        </button>
                      )}
                      <button
                        className="btn-secondary"
                        onClick={() => openCameraSheet(d)}
                      >
                        <Camera size={14} strokeWidth={1.6} />
                        Camera
                      </button>
                    </div>
                  </article>
                );
              })}

              {devices.length < 4 && (
                <button className="add-angle-card" onClick={openPairModal}>
                  <Plus size={22} strokeWidth={1.6} />
                  <span>Add an angle</span>
                </button>
              )}
            </div>
          )}

          {/* Floating Transport Dock */}
          <div className="dock-wrap">
            <div className="transport-dock" role="region" aria-label="Transport controls">
              {micOpen && (
                <div className="popover-card" role="dialog" aria-label="Audio input selector">
                  <div className="popover-header">
                    <span>Mac Audio Input</span>
                    <button className="btn-link-muted" onClick={loadAudioDevices} title="Refresh devices">
                      <RefreshCw size={13} strokeWidth={1.6} />
                    </button>
                  </div>
                  <div className="popover-list">
                    <button
                      className={`popover-option ${selectedAudioId === '' ? 'selected' : ''}`}
                      onClick={() => {
                        changeAudioDevice('');
                        setMicOpen(false);
                      }}
                    >
                      <span>iPhone audio only</span>
                      {selectedAudioId === '' && <Check size={14} />}
                    </button>
                    {audioDevices.map((ad) => (
                      <button
                        key={ad.id}
                        className={`popover-option ${selectedAudioId === ad.name ? 'selected' : ''}`}
                        onClick={() => {
                          changeAudioDevice(ad.name);
                          setMicOpen(false);
                        }}
                      >
                        <span>{ad.name}</span>
                        {selectedAudioId === ad.name && <Check size={14} />}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {optionsOpen && (
                <div className="popover-card" role="dialog" aria-label="Session options">
                  <div className="popover-header">
                    <span>Session Options</span>
                    <button className="btn-link-muted" onClick={() => setOptionsOpen(false)}>
                      <X size={14} />
                    </button>
                  </div>
                  <label className="sheet-row">
                    <span className="sheet-note">Session name</span>
                    <input
                      type="text"
                      maxLength={60}
                      value={sessionName}
                      placeholder="Untitled session"
                      onChange={(e) => setSessionName(e.target.value)}
                      style={{ width: 175 }}
                    />
                  </label>
                  <div className="sheet-row">
                    <span className="sheet-note">Duration (min)</span>
                    <div className="preset-row">
                      {DURATION_PRESETS.map((m) => (
                        <button
                          key={m}
                          className={`preset-btn tabular ${plannedMinutes === m ? 'active' : ''}`}
                          onClick={() => setPlannedMinutes(m)}
                        >
                          {m}
                        </button>
                      ))}
                      <input
                        type="number"
                        min={1}
                        max={60}
                        value={plannedMinutes}
                        onChange={(e) =>
                          setPlannedMinutes(Math.max(1, Math.min(60, Number(e.target.value) || 1)))
                        }
                        style={{ width: 58 }}
                      />
                    </div>
                  </div>
                  <div className="sheet-row">
                    <span className="sheet-note">Bitrate</span>
                    <div className="segmented-row" style={{ width: 175 }}>
                      <button
                        className={`segmented-btn ${bitrateMbps === 8 ? 'active' : ''}`}
                        onClick={() => setBitrateMbps(8)}
                      >
                        8 Mbps
                      </button>
                      <button
                        className={`segmented-btn ${bitrateMbps === 12 ? 'active' : ''}`}
                        onClick={() => setBitrateMbps(12)}
                      >
                        12 Mbps
                      </button>
                    </div>
                  </div>
                  <div className="sheet-row">
                    <span className="sheet-note">Start when person detected (per room)</span>
                    <div className="segmented-row" style={{ width: 130 }}>
                      <button
                        className={`segmented-btn ${!motionTriggered ? 'active' : ''}`}
                        onClick={() => toggleMotionTriggered(false)}
                      >
                        Off
                      </button>
                      <button
                        className={`segmented-btn ${motionTriggered ? 'active' : ''}`}
                        onClick={() => toggleMotionTriggered(true)}
                      >
                        Auto
                      </button>
                    </div>
                  </div>
                  <div className="sheet-row">
                    <span className="sheet-note">
                      AB Shutter 3 remote{' '}
                      {state?.remoteTrigger?.abShutterConnected
                        ? state.remoteTrigger.abShutterSeized
                          ? '· Locked'
                          : '· Connected'
                        : '· Waiting'}
                    </span>
                    <div className="segmented-row" style={{ width: 130 }}>
                      <button
                        className={`segmented-btn ${!abShutterEnabled ? 'active' : ''}`}
                        onClick={() => toggleAbShutter(false)}
                      >
                        Off
                      </button>
                      <button
                        className={`segmented-btn ${abShutterEnabled ? 'active' : ''}`}
                        onClick={() => toggleAbShutter(true)}
                      >
                        On
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="dock-left">
                <button
                  className="dock-mic-pill"
                  onClick={() => {
                    setOptionsOpen(false);
                    setMicOpen((v) => !v);
                  }}
                >
                  {state?.audioRecorderStatus?.recording && <span className="dot-6 red" />}
                  <Mic size={14} strokeWidth={1.6} />
                  <span>{activeMicName}</span>
                </button>

                <button
                  className="dock-options-chip"
                  aria-expanded={optionsOpen}
                  onClick={() => {
                    setMicOpen(false);
                    setOptionsOpen((v) => !v);
                  }}
                >
                  <span>Options</span>
                  <ChevronDown size={14} strokeWidth={1.6} />
                </button>
              </div>

              <div className="dock-center tabular">
                {isRecording ? (
                  <>
                    <span className="dock-center-primary">{state?.activeSession?.name ?? sessionName}</span>
                    <span className="dock-center-secondary">
                      {bitrateMbps} Mbps · {includedOnlineDevices.length} cameras
                    </span>
                  </>
                ) : (
                  <>
                    <span className="dock-center-primary">1080p · 30 fps</span>
                    <span className="dock-center-secondary">
                      {plannedMinutes} min · {bitrateMbps} Mbps
                      {motionTriggered ? ' · Auto by room' : ''}
                    </span>
                  </>
                )}
              </div>

              <div className="dock-right">
                {isRecording ? (
                  <>
                    <span className="dock-timer tabular">
                      <span className="dot-6 red" />
                      {fmtElapsed(elapsedSec)}
                    </span>
                    <button className="btn-link-muted" onClick={handleAbort}>
                      Abort
                    </button>
                    <button className="btn-stop-pill" onClick={handleStop}>
                      <Square size={12} fill="currentColor" />
                      Stop
                    </button>
                  </>
                ) : isProcessing ? (
                  <button className="btn-record-pill preparing" disabled>
                    <RefreshCw size={13} className="spin" />
                    {state?.processingProgress && state.processingProgress.expectedVideos > 0
                      ? `Processing ${state.processingProgress.uploadedVideos}/${state.processingProgress.expectedVideos}…`
                      : 'Processing…'}
                  </button>
                ) : isPreparing ? (
                  <>
                    <button className="btn-link-muted" onClick={handleAbort}>
                      Cancel
                    </button>
                    <button className="btn-record-pill preparing" disabled>
                      <span className="dot-6 amber" />
                      Preparing…
                    </button>
                  </>
                ) : (
                  <button
                    className="btn-record-pill"
                    disabled={!canRecord}
                    onClick={handleOneTapRecord}
                  >
                    <span className="dot-6" style={{ background: '#ffffff' }} />
                    Record
                    <span className="key-hint">R</span>
                  </button>
                )}
              </div>
            </div>

            <div className="dock-footer-strip">
              <span>{state ? 'Local network connected' : 'Waiting for coordinator'}</span>
              <span>
                {isRecording
                  ? 'Recording to phones · Audio on Mac'
                  : 'Prepare. Sync. Record together.'}
              </span>
            </div>
          </div>
        </main>
      </div>

      {/* Processing Toast (stays visible until video & audio finish processing) */}
      {isProcessing && (
        <div className="toast-notice processing" role="status" aria-live="polite">
          <RefreshCw size={14} strokeWidth={2} className="spin" />
          <span>
            {state?.processingProgress
              ? `Processing… ${state.processingProgress.audioDone ? 'Audio ready' : 'Audio cleaning…'}${
                  state.processingProgress.expectedVideos > 0
                    ? ` · ${state.processingProgress.uploadedVideos}/${state.processingProgress.expectedVideos} .mov uploaded`
                    : ''
                }`
              : 'Processing video & audio… please wait before recording again.'}
          </span>
        </div>
      )}

      {/* Toast Notice */}
      {completionToast && !isProcessing && (
        <div className="toast-notice success" role="status">
          <Check size={14} strokeWidth={2} />
          <span>{completionToast}</span>
          <button
            className="btn-link-muted"
            aria-label="Dismiss completion notice"
            onClick={() => setCompletionToast('')}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {notice && (
        <div className="toast-notice error" role="alert" aria-live="assertive">
          <AlertTriangle size={15} strokeWidth={2} style={{ flexShrink: 0 }} />
          <span>{notice}</span>
          <button className="btn-link-muted" aria-label="Dismiss notice" onClick={() => setNotice('')}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* Centered Recording Alert Popup (impossible to miss when a phone blocks recording) */}
      {alertModal && (
        <div className="modal-backdrop" role="alertdialog" aria-modal="true" onClick={() => setAlertModal('')}>
          <div className="modal-card" style={{ maxWidth: 440, borderColor: 'rgba(255, 69, 58, 0.5)' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <AlertTriangle size={20} strokeWidth={2} style={{ color: '#ff453a', flexShrink: 0 }} />
                <h2 style={{ margin: 0, fontSize: 18 }}>Couldn&apos;t start recording</h2>
              </div>
              <button className="btn-link-muted" aria-label="Close alert" onClick={() => setAlertModal('')}>
                <X size={18} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, color: 'var(--text-primary)' }}>
              {alertModal}
            </p>
            <p className="sheet-note" style={{ margin: 0 }}>
              Uncheck that phone on the dashboard to record with the remaining cameras (this also applies to the AB Shutter 3 remote), or wait until it&apos;s ready.
            </p>
            <div className="sheet-footer" style={{ justifyContent: 'flex-end' }}>
              <button className="btn-blue" onClick={() => setAlertModal('')}>
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pair Phone Modal */}
      {pairOpen && (
        <div className="modal-backdrop" onClick={() => setPairOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>One phone. One more angle.</h2>
              <button className="btn-link-muted" onClick={() => setPairOpen(false)}>
                <X size={18} />
              </button>
            </div>
            <p className="sheet-note" style={{ margin: 0 }}>
              Connect your iPhone to the same Wi-Fi network as your Mac, then scan the QR code.
            </p>
            {qr ? (
              <div className="qr-wrap">
                <div className="qr-box" dangerouslySetInnerHTML={{ __html: qr.svg }} />
                <div style={{ flex: 1, minWidth: 190, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="canvas-eyebrow" style={{ margin: 0 }}>OR ENTER THIS CODE</div>
                  <div className="code-split tabular">{fmtCodeSplit(qr.token)}</div>
                  <div className="sheet-note tabular">
                    {qrExpired
                      ? 'Code expired · refresh to continue'
                      : `Expires in ${fmtCountdown(qr.expiresAt, nowMs)}`}
                  </div>
                  <div>
                    <button className="btn-secondary" style={{ flex: 'none', padding: '0 14px' }} onClick={generateQR}>
                      Refresh Code
                    </button>
                  </div>
                  <div className="sheet-note">
                    A fresh code appears automatically after each phone pairs.
                  </div>
                </div>
              </div>
            ) : (
              <div className="sheet-note">Generating QR code…</div>
            )}
          </div>
        </div>
      )}

      {/* Camera Sheet */}
      {editingDev && (
        <div className="modal-backdrop" onClick={() => setEditingCameraId(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>{editingDev.name}</h2>
              <button className="btn-link-muted" onClick={() => setEditingCameraId(null)}>
                <X size={18} />
              </button>
            </div>

            <div className="preview-frame">
              <img
                src={`/api/devices/${editingDev.id}/preview.jpg?t=${previewTick}`}
                alt="Live camera preview"
                style={{ display: previewLoaded ? 'block' : 'none' }}
                onLoad={() => setPreviewLoaded(true)}
                onError={() => setPreviewLoaded(false)}
              />
              {!previewLoaded && (
                <span className="card-preview-empty">
                  {editingDev.connectionState === 'ONLINE'
                    ? 'Starting live preview…'
                    : 'Camera offline — reconnect to view live frames'}
                </span>
              )}
              <span className="preview-pill">
                <span className={`dot-6 ${editingDev.connectionState === 'ONLINE' ? 'red' : ''}`} />
                {editingDev.connectionState === 'ONLINE' ? 'LIVE' : 'OFFLINE'}
              </span>
            </div>

            <div className="sheet-controls">
              <div className="sheet-row">
                <span className="sheet-note">Exposure</span>
                <div className="segmented-row" style={{ width: 220 }}>
                  <button
                    className={`segmented-btn ${(camDraft.exposureMode ?? 'auto') === 'auto' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, exposureMode: 'auto' }, true)}
                  >
                    Auto (EV Bias)
                  </button>
                  <button
                    className={`segmented-btn ${camDraft.exposureMode === 'manual' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, exposureMode: 'manual' }, true)}
                  >
                    Manual
                  </button>
                </div>
              </div>

              {(camDraft.exposureMode ?? 'auto') === 'auto' ? (
                <div className="sheet-row">
                  <span className="sheet-note">EV Bias</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="range"
                      min={-8}
                      max={8}
                      step={0.2}
                      value={camDraft.exposureBiasEv ?? 0}
                      onChange={(e) => updateCamDraft({ ...camDraft, exposureBiasEv: Number(e.target.value) })}
                    />
                    <span className="tabular" style={{ width: 64, textAlign: 'right', fontSize: 12 }}>
                      {(camDraft.exposureBiasEv ?? 0) >= 0 ? '+' : ''}
                      {(camDraft.exposureBiasEv ?? 0).toFixed(1)} EV
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  <div className="sheet-row">
                    <span className="sheet-note">ISO (32–3200)</span>
                    <input
                      type="number"
                      min={32}
                      max={3200}
                      step={25}
                      value={camDraft.iso ?? 100}
                      onChange={(e) =>
                        updateCamDraft({
                          ...camDraft,
                          iso: Math.max(32, Math.min(3200, Number(e.target.value) || 100)),
                        })
                      }
                      style={{ width: 96 }}
                    />
                  </div>
                  <div className="sheet-row">
                    <span className="sheet-note">Shutter</span>
                    <select
                      value={String(camDraft.shutterSec ?? 1 / 60)}
                      onChange={(e) =>
                        updateCamDraft({ ...camDraft, shutterSec: Number(e.target.value) }, true)
                      }
                    >
                      <option value={String(1 / 30)}>1/30 s</option>
                      <option value={String(1 / 60)}>1/60 s</option>
                      <option value={String(1 / 120)}>1/120 s</option>
                      <option value={String(1 / 250)}>1/250 s</option>
                      <option value={String(1 / 500)}>1/500 s</option>
                      <option value={String(1 / 1000)}>1/1000 s</option>
                    </select>
                  </div>
                </>
              )}

              <div className="sheet-row">
                <span className="sheet-note">Focus</span>
                <div className="segmented-row" style={{ width: 180 }}>
                  <button
                    className={`segmented-btn ${(camDraft.focusMode ?? 'auto') === 'auto' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, focusMode: 'auto' }, true)}
                  >
                    Auto
                  </button>
                  <button
                    className={`segmented-btn ${camDraft.focusMode === 'locked' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, focusMode: 'locked' }, true)}
                  >
                    Locked
                  </button>
                </div>
              </div>

              {(camDraft.focusMode ?? 'auto') === 'locked' && (
                <div className="sheet-row">
                  <span className="sheet-note">Lens position</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={camDraft.lensPosition ?? 0.5}
                      onChange={(e) => updateCamDraft({ ...camDraft, lensPosition: Number(e.target.value) })}
                    />
                    <span className="tabular" style={{ width: 42, textAlign: 'right', fontSize: 12 }}>
                      {(camDraft.lensPosition ?? 0.5).toFixed(2)}
                    </span>
                  </div>
                </div>
              )}

              <div className="sheet-row">
                <span className="sheet-note">White balance</span>
                <div className="segmented-row" style={{ width: 180 }}>
                  <button
                    className={`segmented-btn ${(camDraft.whiteBalanceMode ?? 'auto') === 'auto' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, whiteBalanceMode: 'auto' }, true)}
                  >
                    Auto
                  </button>
                  <button
                    className={`segmented-btn ${camDraft.whiteBalanceMode === 'locked' ? 'active' : ''}`}
                    onClick={() => updateCamDraft({ ...camDraft, whiteBalanceMode: 'locked' }, true)}
                  >
                    Locked
                  </button>
                </div>
              </div>

              <div className="sheet-note">
                Auto (EV Bias) adjusts brightness dynamically; Manual locks ISO and shutter for multi-cam consistency.
              </div>
            </div>

            <div className="sheet-footer">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  className="btn-secondary"
                  style={{ flex: 'none', padding: '0 14px' }}
                  onClick={() =>
                    saveCameraSettings(
                      editingDev.id,
                      {
                        exposureBiasEv: 0,
                        exposureMode: 'auto',
                        focusMode: 'auto',
                        whiteBalanceMode: 'auto',
                      },
                      false,
                    )
                  }
                >
                  Reset to Auto
                </button>
                {camStatus && <span className="sheet-note">{camStatus}</span>}
              </div>
              <button className="btn-blue" onClick={() => saveCameraSettings(editingDev.id, undefined, true)}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* History Slide-over */}
      {historyOpen && (
        <div className="drawer-backdrop" onClick={() => setHistoryOpen(false)}>
          <aside className="drawer-panel" aria-label="Session history" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>History</h2>
              <button className="btn-link-muted" onClick={() => setHistoryOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div>
              <div className="canvas-eyebrow" style={{ marginBottom: 10 }}>SESSIONS</div>
              {(state?.sessions ?? []).length === 0 ? (
                <div className="sheet-note">No takes yet</div>
              ) : (
                (state?.sessions ?? []).map((s) => (
                  <div className="history-card" key={s.id}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>{s.name}</div>
                      <div className="sheet-note tabular">
                        {s.plannedMinutes} min · {s.bitrateMbps} Mbps · {s.takes.length} cam ·{' '}
                        {s.isSimulated ? 'Simulated' : 'Local'}
                      </div>
                    </div>
                    <span
                      className={`status-pill ${
                        s.status === 'COMPLETED'
                          ? 'ready'
                          : s.status === 'PROCESSING' || s.status === 'ABORTED'
                            ? 'warn'
                            : ''
                      }`}
                    >
                      <span
                        className={`dot-6 ${
                          s.status === 'COMPLETED'
                            ? 'green'
                            : s.status === 'PROCESSING' || s.status === 'ABORTED'
                              ? 'amber'
                              : ''
                        }`}
                      />
                      {s.status === 'COMPLETED'
                        ? 'Completed'
                        : s.status === 'PROCESSING'
                          ? 'Processing…'
                          : s.status === 'ABORTED'
                            ? 'Aborted'
                            : s.status}
                    </span>
                  </div>
                ))
              )}
            </div>

            <div>
              <div className="canvas-eyebrow" style={{ marginBottom: 8 }}>RECENT EVENTS</div>
              {(state?.recentEvents ?? []).length === 0 ? (
                <div className="sheet-note">No events recorded yet.</div>
              ) : (
                (state?.recentEvents ?? []).slice(0, 20).map((e, idx) => (
                  <div className="event-item" key={idx}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span className="dot-6 green" />
                      <strong>{e.event}</strong>
                    </span>
                    <span className="tabular">
                      <Clock size={11} style={{ verticalAlign: '-1px', marginRight: 3 }} />
                      {new Date(e.ts).toLocaleTimeString()}
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="sheet-note" style={{ marginTop: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Lock size={12} />
              Local connection. Nothing in the cloud.
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
