import Header from "./components/Header";
import Dropzone from "./components/Dropzone";
import OptionsPanel from "./components/OptionsPanel";
import ComparisonViewer from "./components/ComparisonViewer";
import StatsWidget from "./components/StatsWidget";
import ExifInspector from "./components/ExifInspector";
import ProgressBar from "./components/ProgressBar";
import CodeSnippet from "./components/CodeSnippet";
import { useImageStudio } from "./hooks/useImageStudio";
export default function App() {
  const {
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
  } = useImageStudio();
  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-310 flex-1 px-5 pt-8 pb-16 sm:px-8 sm:pt-10">
        {/* Active Asset Toolbar or Hero Dropzone */}
        <Dropzone
          currentFile={original}
          activePreset={activePreset}
          onSelectFile={handleSelectFile}
          onSelectPreset={handleSelectPreset}
          onClear={handleClear}
        />
        <div className="mt-6 space-y-4">
          <ProgressBar state={progressState} />
          {/*
           * Studio: preview plates + control deck. Both columns stretch to the
           * same row height, so the deck's last rule lines up with the metadata
           * panel's bottom edge; the viewer absorbs the leftover space.
           */}
          <div className="grid items-stretch gap-5 lg:grid-cols-[minmax(0,1fr)_368px]">
            <div className="flex min-w-0 flex-col gap-4">
              <ComparisonViewer
                className="flex-1"
                original={original}
                compressed={compressed}
                isCompressing={progressState.isCompressing}
                onDownload={handleDownload}
              />
              {/* Integrated Telemetry Dashboard */}
              <StatsWidget
                metrics={metrics}
                original={original}
                compressed={compressed}
              />
              {/* EXIF & ICC Color Profile Analyzer */}
              <ExifInspector
                originalExif={originalExif}
                compressedExif={compressedExif}
                preserveMetadata={options.preserveMetadata ?? true}
              />
            </div>
            <OptionsPanel
              options={options}
              autoCompress={autoCompress}
              isCompressing={progressState.isCompressing}
              originalExif={originalExif}
              originalMimeType={original?.mimeType}
              onOptionsChange={setOptions}
              onAutoCompressChange={setAutoCompress}
              onManualCompress={handleManualCompress}
              onAbort={handleAbort}
              onReset={handleReset}
            />
          </div>
          <CodeSnippet options={options} />
        </div>
      </main>
      <footer className="border-t border-line">
        <div className="mx-auto flex w-full max-w-310 flex-col gap-3 px-5 py-6 font-mono text-[10px] uppercase tracking-[0.14em] text-dim sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <p>
            MIT · 2026 · built by{" "}
            <a
              href="https://github.com/ijaik"
              target="_blank"
              rel="noreferrer"
              className="text-muted underline decoration-line-2 underline-offset-4 transition-colors hover:text-paper hover:decoration-signal"
            >
              Jai
            </a>
          </p>
          <nav className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <span className="text-signal">no upload</span>
            <a
              href="https://github.com/ijaik/imagepressor"
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-paper"
            >
              source
            </a>
            <a
              href="https://www.npmjs.com/package/imagepressor"
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-paper"
            >
              npm
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
