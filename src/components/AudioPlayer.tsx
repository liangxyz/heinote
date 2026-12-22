import { Download, Pause, Play } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { downloadFileName, formatAudioDuration, formatFileSize } from "../core/files";
import type { StoredFile } from "../core/types";
import "./audio-player.css";

const PLAYBACK_RATES = [1, 1.5, 2] as const;

let activeAudioElement: HTMLAudioElement | null = null;

function claimActiveAudio(element: HTMLAudioElement): void {
  if (activeAudioElement && activeAudioElement !== element) {
    try {
      activeAudioElement.pause();
    } catch {
      // Ignore already detached elements.
    }
  }
  activeAudioElement = element;
}

function releaseActiveAudio(element: HTMLAudioElement): void {
  if (activeAudioElement === element) activeAudioElement = null;
}

export interface AudioPlayerProps {
  file: StoredFile;
  src: string | null;
  downloadHref?: string;
  onDownload?: () => void;
  compact?: boolean;
  /** Optional status slot (e.g. uploading progress or retry controls in editor). */
  status?: ReactNode;
  /** Optional extra trailing action buttons (e.g. replace/delete in editor). */
  actions?: ReactNode;
}

export function AudioPlayer({
  file,
  src,
  downloadHref,
  onDownload,
  compact = false,
  status,
  actions,
}: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState<number | undefined>(file.duration);
  const [rateIndex, setRateIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [seeking, setSeeking] = useState(false);

  const rate = PLAYBACK_RATES[rateIndex];

  useEffect(() => {
    setDuration((prev) => {
      if (typeof file.duration === "number" && Number.isFinite(file.duration) && file.duration > 0) {
        return file.duration;
      }
      return prev;
    });
  }, [file.duration]);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setError(null);
  }, [src]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.playbackRate = rate;
  }, [rate]);

  useEffect(() => () => {
    const el = audioRef.current;
    if (el) {
      el.pause();
      releaseActiveAudio(el);
    }
  }, []);

  const syncDuration = (el: HTMLAudioElement) => {
    if (Number.isFinite(el.duration) && el.duration > 0) {
      setDuration(el.duration);
    }
  };

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !src) return;
    if (el.paused) {
      setError(null);
      claimActiveAudio(el);
      el.playbackRate = rate;
      const promise = el.play() as Promise<void> | undefined;
      if (promise !== undefined && typeof promise.catch === "function") {
        void promise.catch(() => {
          releaseActiveAudio(el);
          setPlaying(false);
          setError("当前浏览器暂不支持播放此音频格式");
        });
      }
    } else {
      el.pause();
    }
  };

  const cycleRate = () => {
    setRateIndex((idx) => (idx + 1) % PLAYBACK_RATES.length);
  };

  const effectiveDuration = typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? duration : 0;
  const clampedTime = effectiveDuration > 0 ? Math.min(currentTime, effectiveDuration) : currentTime;
  const progressPct = effectiveDuration > 0 ? Math.min(100, Math.max(0, (clampedTime / effectiveDuration) * 100)) : 0;
  const timeLabel = effectiveDuration > 0
    ? `${formatAudioDuration(clampedTime)} / ${formatAudioDuration(effectiveDuration)}`
    : clampedTime > 0
      ? formatAudioDuration(clampedTime)
      : formatFileSize(file.size);

  const rangeStyle = { "--audio-progress": `${progressPct}%` } as CSSProperties;
  const filename = downloadFileName(file);

  return (
    <div
      className={`audio-player ${compact ? "audio-player--compact" : ""} ${playing ? "is-playing" : ""}`}
      contentEditable={false}
      data-audio-path={file.path}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {src ? (
        <audio
          ref={audioRef}
          src={src}
          preload="metadata"
          onLoadedMetadata={(event) => syncDuration(event.currentTarget)}
          onDurationChange={(event) => syncDuration(event.currentTarget)}
          onTimeUpdate={(event) => {
            if (!seeking) setCurrentTime(event.currentTarget.currentTime);
          }}
          onPlay={(event) => {
            claimActiveAudio(event.currentTarget);
            setPlaying(true);
            setError(null);
          }}
          onPause={(event) => {
            releaseActiveAudio(event.currentTarget);
            setPlaying(false);
          }}
          onEnded={(event) => {
            releaseActiveAudio(event.currentTarget);
            setPlaying(false);
            if (effectiveDuration > 0) setCurrentTime(effectiveDuration);
          }}
          onError={() => {
            setPlaying(false);
            setError("无法播放该音频，请尝试下载后播放");
          }}
        />
      ) : null}

      <button
        type="button"
        className="audio-player__play"
        disabled={!src || Boolean(status)}
        aria-label={playing ? `暂停 ${file.name}` : `播放 ${file.name}`}
        title={playing ? "暂停" : "播放"}
        onClick={togglePlay}
      >
        {playing ? (
          <Pause size={compact ? 13 : 14} fill="currentColor" aria-hidden="true" />
        ) : (
          <Play size={compact ? 13 : 14} fill="currentColor" className="audio-player__play-icon" aria-hidden="true" />
        )}
      </button>

      <div className="audio-player__main">
        <div className="audio-player__top">
          <span className="audio-player__title" title={file.name}>{file.name}</span>
          <span className="audio-player__time">{timeLabel}</span>
        </div>

        {status ? (
          <div className="audio-player__status">{status}</div>
        ) : error ? (
          <div className="audio-player__status is-error" role="alert">{error}</div>
        ) : (
          <div className="audio-player__track-row">
            <input
              type="range"
              className="audio-player__range"
              aria-label={`播放进度 ${file.name}`}
              min={0}
              max={effectiveDuration > 0 ? effectiveDuration : 1}
              step={0.1}
              value={effectiveDuration > 0 ? clampedTime : 0}
              disabled={!src || effectiveDuration <= 0}
              style={rangeStyle}
              onPointerDown={() => setSeeking(true)}
              onPointerUp={() => setSeeking(false)}
              onPointerCancel={() => setSeeking(false)}
              onBlur={() => setSeeking(false)}
              onChange={(event) => {
                const next = Number(event.target.value);
                setCurrentTime(next);
                if (audioRef.current && Number.isFinite(next)) {
                  audioRef.current.currentTime = next;
                }
              }}
            />
          </div>
        )}
      </div>

      <div className="audio-player__controls">
        <button
          type="button"
          className="audio-player__rate"
          aria-label={`播放倍速 ${rate}x`}
          title="切换播放倍速"
          onClick={cycleRate}
        >
          {rate}x
        </button>

        {onDownload ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label={`下载 ${file.name}`}
            title="下载"
            onClick={onDownload}
          >
            <Download size={14} />
          </button>
        ) : downloadHref ? (
          <a
            className="audio-player__download-link"
            href={downloadHref}
            download={filename}
            aria-label={`下载 ${file.name}`}
            title="下载"
          >
            <Download size={14} />
          </a>
        ) : null}

        {actions}
      </div>
    </div>
  );
}
