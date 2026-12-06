import { useCallback, useEffect, useRef, useState } from "react";
import { compressImage, detectInputMime, getImageMetadata } from "imagepressor";
import { getImageDimensions } from "../lib/image";
import { clearTimer } from "../lib/timers";
import type {
  CompressOptions,
  CompressionMetrics,
  CompressionProgressState,
  DemoPreset,
  ImageFileDetails,
  ImageMetadata,
  PresetKey,
} from "../types";
export const DEFAULT_OPTIONS: CompressOptions = {
  quality: 0.85,
  maxSizeMB: undefined,
  maxWidth: undefined,
  maxHeight: undefined,
  mimeType: "image/webp",
  preserveMetadata: true,
  useWebWorker: true,
};
const IDLE_PROGRESS: CompressionProgressState = {
  isCompressing: false,
  progress: 0,
  stage: "",
};
const TERMINAL_STATE_MS = 2000;
function runSignature(
  file: ImageFileDetails,
  options: CompressOptions,
): string {
  return [
    file.name,
    file.size,
    options.mimeType ?? "",
    options.quality ?? 0.85,
    options.maxSizeMB ?? "",
    options.maxWidth ?? "",
    options.maxHeight ?? "",
    options.preserveMetadata ?? true,
    options.useWebWorker ?? true,
  ].join("|");
}
function defaultTargetMime(file: File): "image/jpeg" | "image/webp" {
  const detected = detectInputMime(file);
  return detected === "image/webp" || detected === "image/png"
    ? "image/webp"
    : "image/jpeg";
}
function extensionForMime(mime: string): string {
  if (mime === "image/webp") return "webp";
  if (mime === "image/png") return "png";
  return "jpg";
}
export function useImageStudio() {
  const [original, setOriginal] = useState<ImageFileDetails | null>(null);
  const [compressed, setCompressed] = useState<ImageFileDetails | null>(null);
  const [originalExif, setOriginalExif] = useState<ImageMetadata | null>(null);
  const [compressedExif, setCompressedExif] = useState<ImageMetadata | null>(
    null,
  );
  const [metrics, setMetrics] = useState<CompressionMetrics | null>(null);
  const [activePreset, setActivePreset] = useState<PresetKey | null>(
    "landscape",
  );
  const [options, setOptions] = useState<CompressOptions>(DEFAULT_OPTIONS);
  const [autoCompress, setAutoCompress] = useState<boolean>(true);
  const [progressState, setProgressState] =
    useState<CompressionProgressState>(IDLE_PROGRESS);
  const abortControllerRef = useRef<AbortController | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const originalUrlRef = useRef<string | null>(null);
  const compressedUrlRef = useRef<string | null>(null);
  const runIdRef = useRef(0);
  const lastRunSignatureRef = useRef<string | null>(null);
  const trackUrl = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.add(url);
    return url;
  };
  const revokeUrl = (url: string | null) => {
    if (url && objectUrlsRef.current.delete(url)) {
      URL.revokeObjectURL(url);
    }
  };
  const replaceOriginal = (next: ImageFileDetails | null) => {
    const prevUrl = originalUrlRef.current;
    if (prevUrl && prevUrl !== next?.previewUrl) revokeUrl(prevUrl);
    originalUrlRef.current = next?.previewUrl ?? null;
    setOriginal(next);
  };
  const replaceCompressed = (next: ImageFileDetails | null) => {
    const prevUrl = compressedUrlRef.current;
    if (prevUrl && prevUrl !== next?.previewUrl) revokeUrl(prevUrl);
    compressedUrlRef.current = next?.previewUrl ?? null;
    setCompressed(next);
  };
  const resetDerived = () => {
    replaceCompressed(null);
    setMetrics(null);
    setCompressedExif(null);
    setProgressState(IDLE_PROGRESS);
  };
  const nextFetchSignal = () => {
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    return controller.signal;
  };
  // Stop in-flight work, timers, and object URLs when unmounting.
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      fetchAbortRef.current?.abort();
      abortControllerRef.current?.abort();
      clearTimer(debounceTimerRef);
      clearTimer(idleTimerRef);
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);
  const runCompression = useCallback(
    async (fileDetails: ImageFileDetails, opts: CompressOptions) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const runId = ++runIdRef.current;
      lastRunSignatureRef.current = runSignature(fileDetails, opts);
      clearTimer(idleTimerRef);
      const isCurrentRun = () => runId === runIdRef.current;
      setProgressState({
        isCompressing: true,
        progress: 0,
        stage: "Initializing compression...",
      });
      const finishWith = (state: CompressionProgressState) => {
        if (!isCurrentRun()) return;
        setProgressState(state);
        clearTimer(idleTimerRef);
        idleTimerRef.current = setTimeout(() => {
          idleTimerRef.current = null;
          if (isCurrentRun()) setProgressState(IDLE_PROGRESS);
        }, TERMINAL_STATE_MS);
      };
      const startTime = performance.now();
      try {
        const compressedResult = await compressImage(fileDetails.file, {
          ...opts,
          signal: controller.signal,
          onProgress: (progress, stage) => {
            if (!isCurrentRun()) return;
            setProgressState({ isCompressing: true, progress, stage });
          },
        });
        if (!isCurrentRun()) return;
        const durationMs = Math.max(1, performance.now() - startTime);
        const dims = await getImageDimensions(compressedResult);
        if (!isCurrentRun()) return;
        const previewUrl = trackUrl(compressedResult);
        const isOriginalPreserved = compressedResult === fileDetails.file;
        const outMime = isOriginalPreserved
          ? fileDetails.mimeType
          : compressedResult.type || opts.mimeType || "image/jpeg";
        const outName = isOriginalPreserved
          ? fileDetails.name
          : compressedResult instanceof File
            ? compressedResult.name
            : `${fileDetails.name.replace(/\.[^/.]+$/, "") || "photo"}.${extensionForMime(outMime)}`;
        replaceCompressed({
          file: compressedResult,
          name: outName,
          size: compressedResult.size,
          width: dims.width,
          height: dims.height,
          mimeType: outMime,
          previewUrl,
        });
        const compExif = await getImageMetadata(compressedResult);
        if (!isCurrentRun()) return;
        setCompressedExif(compExif);
        const savedBytes = fileDetails.size - compressedResult.size;
        const savedPercent =
          fileDetails.size > 0 ? (savedBytes / fileDetails.size) * 100 : 0;
        const speedMBs =
          durationMs > 0
            ? fileDetails.size / (1024 * 1024) / (durationMs / 1000)
            : 0;
        setMetrics({
          originalSize: fileDetails.size,
          compressedSize: compressedResult.size,
          savedBytes,
          savedPercent,
          durationMs,
          speedMBs,
        });
        finishWith({
          isCompressing: false,
          progress: 100,
          stage: "Compression complete",
        });
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          finishWith({
            isCompressing: false,
            progress: 0,
            stage: "Compression cancelled",
          });
          return;
        }
        console.error("Compression error:", err);
        finishWith({
          isCompressing: false,
          progress: 0,
          stage: "Compression error",
        });
      }
    },
    [],
  );
  const loadFile = async (
    file: File | Blob,
    name: string,
    presetKey: PresetKey | null,
    shouldCompress: boolean,
    optsToRun: CompressOptions,
  ) => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    const loadId = ++runIdRef.current;
    lastRunSignatureRef.current = null;
    clearTimer(debounceTimerRef);
    clearTimer(idleTimerRef);
    resetDerived();
    const dims = await getImageDimensions(file);
    if (loadId !== runIdRef.current) return;
    const previewUrl = trackUrl(file);
    const detectedMime = detectInputMime(file, name) ?? "image/jpeg";
    const details: ImageFileDetails = {
      file,
      name,
      size: file.size,
      width: dims.width,
      height: dims.height,
      mimeType: detectedMime,
      previewUrl,
    };
    replaceOriginal(details);
    setActivePreset(presetKey);
    const origExif = await getImageMetadata(file);
    if (loadId !== runIdRef.current) return;
    setOriginalExif(origExif);
    if (shouldCompress) {
      await runCompression(details, optsToRun);
    }
  };
  // Load initial preset once on mount.
  useEffect(() => {
    const signal = nextFetchSignal();
    const initialPresetUrl = `${import.meta.env.BASE_URL}samples/sample-landscape.webp`;
    const loadInitialPreset = async () => {
      try {
        const res = await fetch(initialPresetUrl, { signal });
        if (!res.ok) return;
        const blob = await res.blob();
        if (signal.aborted) return;
        await loadFile(
          blob,
          "sample-landscape.webp",
          "landscape",
          true,
          DEFAULT_OPTIONS,
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        console.debug("Initial preset note:", err);
      }
    };
    void loadInitialPreset();
    return () => fetchAbortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once on mount to seed the studio
  }, []);
  // Debounced auto-compression when options change.
  useEffect(() => {
    if (!autoCompress || !original) return;
    const signature = runSignature(original, options);
    if (signature === lastRunSignatureRef.current) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (runSignature(original, options) === lastRunSignatureRef.current) return;
      void runCompression(original, options);
    }, 500);
    return () => clearTimer(debounceTimerRef);
  }, [options, autoCompress, original, runCompression]);
  const handleSelectPreset = async (preset: DemoPreset) => {
    const signal = nextFetchSignal();
    try {
      clearTimer(debounceTimerRef);
      const nextOptions: CompressOptions = {
        ...options,
        mimeType: preset.mimeType,
      };
      setOptions(nextOptions);
      const res = await fetch(preset.url, { signal });
      if (!res.ok) throw new Error(`Failed to fetch sample (${res.status})`);
      const blob = await res.blob();
      if (signal.aborted) return;
      const filename = preset.url.split("/").pop() || `${preset.key}.webp`;
      await loadFile(blob, filename, preset.key, true, nextOptions);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("Failed to load preset:", err);
    }
  };
  const handleSelectFile = (file: File) => {
    fetchAbortRef.current?.abort();
    const nextOptions: CompressOptions = {
      ...options,
      mimeType: defaultTargetMime(file),
    };
    setOptions(nextOptions);
    void loadFile(file, file.name, null, autoCompress, nextOptions);
  };
  const handleAbort = () => {
    abortControllerRef.current?.abort();
  };
  const handleReset = () => {
    setOptions(DEFAULT_OPTIONS);
  };
  const handleClear = () => {
    fetchAbortRef.current?.abort();
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    runIdRef.current++;
    lastRunSignatureRef.current = null;
    clearTimer(debounceTimerRef);
    clearTimer(idleTimerRef);
    replaceOriginal(null);
    resetDerived();
    setOriginalExif(null);
    setActivePreset(null);
  };
  const handleDownload = () => {
    if (!compressed) return;
    const a = document.createElement("a");
    a.href = compressed.previewUrl;
    a.download = compressed.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };
  const handleManualCompress = () => {
    if (original) void runCompression(original, options);
  };
  return {
    original,
    compressed,
    originalExif,
    compressedExif,
    metrics,
    activePreset,
    options,
    autoCompress,
    progressState,
    setOptions,
    setAutoCompress,
    handleSelectFile,
    handleSelectPreset,
    handleManualCompress,
    handleAbort,
    handleReset,
    handleClear,
    handleDownload,
  };
}
