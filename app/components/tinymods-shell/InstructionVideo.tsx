"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type RefObject, type PointerEvent, type MouseEvent } from "react";
import { withBasePath } from "../../lib/site-url";
import styles from "./InstructionVideo.module.css";

type VideoProps = { source: string; poster: string; fallbackUrl: string; title: string; posterArtwork?: "tilda-image-link" | "html-editor" | "tilda-site-styles" };

// A resolution-independent recreation of the approved tutorial cover. The
// existing local Onest font renders the text at the actual player size.
function TutorialArtwork({ artwork }: { artwork: NonNullable<VideoProps["posterArtwork"]> }) {
  const gradient = useId();
  const editor = artwork === "html-editor";
  return (
    <svg className={styles.posterArtwork} data-tutorial-artwork={artwork}
      viewBox="0 0 1672 941" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop stopColor="#f8fafc" />
          <stop offset=".55" stopColor="#f9fafc" />
          <stop offset="1" stopColor="#f0f4fe" />
        </linearGradient>
      </defs>
      <rect width="1672" height="941" fill={`url(#${gradient})`} />
      <circle cx="1585" cy="-8" r="282" stroke="#dbe6fe" strokeWidth="1.5" fill="none" />
      <text x="836" y="295" textAnchor="middle" fontSize="23" fontWeight="700"
        letterSpacing="3" textLength="350" lengthAdjust="spacingAndGlyphs" fill="#3666fb">TINYMODS · ИНСТРУКЦИЯ</text>
      {artwork === "tilda-site-styles" ? <>
        <g fontSize="77" fontWeight="700" textAnchor="middle" fill="#151c2b">
          <text x="836" y="408">Где находятся</text>
          <text x="836" y="500" fill="#3666fb">общие стили</text>
          <text x="836" y="592">для сайта в Tilda</text>
        </g>
        <text x="836" y="678" textAnchor="middle" fontSize="35" fontWeight="500"
          textLength="965" lengthAdjust="spacingAndGlyphs" fill="#68728b">Добавьте общие стили к своему коду в редакторе HTML</text>
      </> : editor ? <>
        <g fontSize="77" fontWeight="700" textAnchor="middle" fill="#151c2b">
          <text x="836" y="443" textLength="1030" lengthAdjust="spacingAndGlyphs">Как работать с редактором</text>
          <text x="836" y="536"><tspan fill="#3666fb">HTML</tspan> в сервисе TinyMods</text>
        </g>
        <g fontSize="33" fontWeight="500" textAnchor="middle" fill="#68728b">
          <text x="836" y="632">Меняйте тексты, изображения и ссылки</text>
          <text x="836" y="675">без ручного редактирования кода</text>
        </g>
      </> : <>
      <g fontSize="77" fontWeight="700" fill="#151c2b">
        <text x="836" y="443" textAnchor="middle" textLength="1110" lengthAdjust="spacingAndGlyphs">Как загрузить изображение</text>
        <text x="335" y="536" textLength="311" lengthAdjust="spacingAndGlyphs">в Tilda и</text>
        <text x="672" y="536" textLength="670" lengthAdjust="spacingAndGlyphs" fill="#3666fb">получить ссылку</text>
      </g>
      <text x="836" y="649" textAnchor="middle" fontSize="35" fontWeight="500" textLength="925"
        lengthAdjust="spacingAndGlyphs" fill="#68728b">Ссылку на изображение можно вставить в любой код</text>
      </>}
      <path d="M733 709h206" stroke="#3666fb" strokeWidth="5" />
    </svg>
  );
}

function Player({ source, poster, fallbackUrl, title, videoRef, posterArtwork }: VideoProps & {
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const [hasPlayed, setHasPlayed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ratio, setRatio] = useState(16 / 9);
  const [ended, setEnded] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastMousePosition = useRef<{x:number; y:number} | null>(null);
  const lastPointerType = useRef<string | null>(null);
  const [scrubbing, setScrubbing] = useState<0 | -1 | 1>(0);
  const scrubRef = useRef<{ direction: -1 | 1; requestId: number } | null>(null);
  const scrubGeneration = useRef(0);
  const requestedDirection = useRef<0 | -1 | 1>(0);
  const scrubSpeed = 4;

  // Visibility depends on real movement, not hover or a stationary cursor.
  function clearHideTimer() {
    if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  }
  function revealControls() {
    clearHideTimer();
    setControlsVisible(true);
    hideTimer.current = setTimeout(() => {
      setControlsVisible(false);
      hideTimer.current = null;
    }, 1500);
  }

  function stopScrubbing() {
    scrubGeneration.current += 1;
    if (scrubRef.current) cancelAnimationFrame(scrubRef.current.requestId);
    scrubRef.current = null;
    requestedDirection.current = 0;
    setScrubbing(0);
  }

  function navigate(direction: -1 | 1) {
    const video = videoRef.current;
    if (!video) return;
    if (requestedDirection.current === direction) {
      stopScrubbing();
      return;
    }

    stopScrubbing();
    const generation = scrubGeneration.current;
    requestedDirection.current = direction;
    setScrubbing(direction);
    setEnded(false);
    setFailed(false);

    const begin = () => {
      if (generation !== scrubGeneration.current || !video.isConnected) return;
      const duration = video.duration;
      if (!Number.isFinite(duration) || duration <= 0) {
        stopScrubbing();
        setLoading(false);
        setFailed(true);
        return;
      }

      video.pause();
      setLoading(false);
      setHasPlayed(true);
      const beganAt = performance.now();
      const initialTime = video.currentTime;
      const state: { direction: -1 | 1; requestId: number } = { direction, requestId: 0 };
      scrubRef.current = state;
      let lastSeekAt = -Infinity;

      const advance = (now: number) => {
        if (generation !== scrubGeneration.current || scrubRef.current !== state) return;
        const position = Math.max(0, Math.min(
          duration,
          initialTime + direction * scrubSpeed * (now - beganAt) / 1000,
        ));
        const atBoundary = position === 0 || position === duration;
        if ((now - lastSeekAt >= 85 && !video.seeking) || atBoundary) {
          video.currentTime = position;
          setCurrentTime(position);
          lastSeekAt = now;
        }
        if (atBoundary) {
          stopScrubbing();
          if (direction === 1) setEnded(true);
          return;
        }
        state.requestId = requestAnimationFrame(advance);
      };
      state.requestId = requestAnimationFrame(advance);
    };

    if (!video.getAttribute("src") || video.error) {
      video.src = source;
      video.load();
    }
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) begin();
    else {
      setLoading(true);
      video.addEventListener("loadedmetadata", begin, { once: true });
    }
  }

  useEffect(() => {
    const video = videoRef.current;
    return () => {
      clearHideTimer();
      scrubGeneration.current += 1;
      if (scrubRef.current) cancelAnimationFrame(scrubRef.current.requestId);
      scrubRef.current = null;
      requestedDirection.current = 0;
      if (!video) return;
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [videoRef]);

  function toggle() {
    const video = videoRef.current;
    if (!video) return;
    stopScrubbing();
    if (!video.paused && !video.ended) { video.pause(); return; }
    setEnded(false);
    setFailed(false);
    setLoading(true);
    if (!video.getAttribute("src") || video.error) video.src = source;
    if (video.ended) { video.currentTime = 0; setCurrentTime(0); }
    void video.play().catch(error => {
      setLoading(false);
      if (error?.name !== "AbortError") setFailed(true);
    });
  }

  function seekTo(value: number) {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    stopScrubbing();
    const next = Math.max(0, Math.min(video.duration, value));
    video.currentTime = next;
    setCurrentTime(next);
    setEnded(next === video.duration);
  }

  function trackMouse(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse") return;
    const previous = lastMousePosition.current;
    lastMousePosition.current = { x: event.clientX, y: event.clientY };
    if (playing && previous &&
        (Math.abs(previous.x - event.clientX) > 2 || Math.abs(previous.y - event.clientY) > 2)) {
      revealControls();
    }
  }

  function onSurfaceClick(event: MouseEvent<HTMLButtonElement>) {
    const touch = lastPointerType.current === "touch" && event.detail !== 0;
    lastPointerType.current = null;
    if (touch && playing && !controlsVisible) {
      revealControls();
      return;
    }
    toggle();
  }

  const showCenterPlay = !hasPlayed || ended;
  const showToolbar = hasPlayed && !ended && (!playing || controlsVisible || scrubbing !== 0);
  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const elapsed = Math.max(0, Math.min(safeDuration || currentTime, currentTime));
  const progress = safeDuration ? elapsed / safeDuration * 100 : 0;
  const formatTime = (seconds: number) => {
    const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    return Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");
  };

  return (
    <div className={styles.player} data-instruction-player data-playing={playing}
      data-scrubbing={scrubbing} data-controls-visible={showToolbar}
      onPointerMove={trackMouse}
      onPointerLeave={() => { lastMousePosition.current = null; }}
      style={{ "--tutorial-ratio": ratio } as CSSProperties}>
      <video ref={videoRef} poster={withBasePath(poster)} preload="none" playsInline
        aria-label={title}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (video.videoWidth && video.videoHeight) setRatio(video.videoWidth / video.videoHeight);
          if (Number.isFinite(video.duration)) setDuration(video.duration);
          setCurrentTime(video.currentTime);
        }}
        onDurationChange={event => {
          if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration);
        }}
        onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
        onSeeked={event => setCurrentTime(event.currentTarget.currentTime)}
        onPlaying={() => {
          setHasPlayed(true); setPlaying(true); setEnded(false); setLoading(false);
          setControlsVisible(false); clearHideTimer(); lastMousePosition.current = null;
        }}
        onPause={() => { setPlaying(false); setLoading(false); }}
        onEnded={() => {
          stopScrubbing(); setPlaying(false); setEnded(true);
          setLoading(false); setControlsVisible(false); clearHideTimer();
        }}
        onError={() => {
          stopScrubbing(); setFailed(true); setLoading(false);
          setPlaying(false); clearHideTimer();
        }}
      />
      {posterArtwork && !hasPlayed ? <TutorialArtwork artwork={posterArtwork} /> : null}
      <button type="button" className={styles.surfaceToggle}
        onPointerDown={event => { lastPointerType.current = event.pointerType; }}
        onClick={onSurfaceClick}
        aria-label={playing ? "Пауза" : "Воспроизвести видео"}
        aria-busy={loading}>
        {showCenterPlay ? <span className={styles.playIcon} aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor">
            <path d="M9 5.5 20 12 9 18.5z" />
          </svg>
        </span> : null}
      </button>
      <div className={styles.toolbar} aria-hidden={!showToolbar}>
        <button type="button" className={styles.transportButton} tabIndex={showToolbar ? 0 : -1}
          onClick={() => navigate(-1)} title="Назад · 4×"
          aria-label={scrubbing === -1 ? "Остановить перемотку назад" : "Перемотать назад со скоростью 4×"}
          aria-pressed={scrubbing === -1}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
            <path d="M16.5 5.5 7 12l9.5 6.5v-13Z" />
          </svg>
        </button>
        <button type="button" className={styles.transportButton} tabIndex={showToolbar ? 0 : -1}
          onClick={toggle} aria-label={playing ? "Пауза" : "Воспроизвести видео"}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
            {playing ? <path d="M7 5h4v14H7zm6 0h4v14h-4z" /> :
              <path d="M9 5.5 20 12 9 18.5z" />}
          </svg>
        </button>
        <button type="button" className={styles.transportButton} tabIndex={showToolbar ? 0 : -1}
          onClick={() => navigate(1)} title="Вперёд · 4×"
          aria-label={scrubbing === 1 ? "Остановить перемотку вперёд" : "Перемотать вперёд со скоростью 4×"}
          aria-pressed={scrubbing === 1}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
            <path d="M7.5 5.5 17 12l-9.5 6.5v-13Z" />
          </svg>
        </button>
        <input type="range" className={styles.progress} tabIndex={showToolbar ? 0 : -1}
          min={0} max={safeDuration || 1} step={0.1}
          value={Math.min(safeDuration || 1, elapsed)}
          disabled={!safeDuration}
          onChange={event => seekTo(Number(event.currentTarget.value))}
          aria-label="Позиция воспроизведения"
          style={{ "--video-progress": progress + "%" } as CSSProperties}
        />
        <span className={styles.clock} aria-live="off">{formatTime(elapsed)} / {formatTime(safeDuration)}</span>
      </div>
      {loading && !playing ? <span className={styles.loading} role="status">Загрузка видео…</span> : null}
      {failed ? <div className={styles.error} role="status">
        Не удалось загрузить видео. <a href={fallbackUrl} target="_blank" rel="noopener noreferrer">Смотреть в Dropbox</a>
      </div> : null}
    </div>
  );
}

function VideoDialog({ onClose, ...props }: VideoProps & { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-label={props.title} data-ui-theme="editor"
      data-instruction-video-dialog
      onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
      onKeyDown={event => event.stopPropagation()}>
      <Player {...props} videoRef={videoRef} />
      <button type="button" className={styles.close} aria-label="Закрыть видео" onClick={onClose}>
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
    </dialog>
  );
}

export default function InstructionVideo(props: VideoProps) {
  const [expanded, setExpanded] = useState(false);
  const inlineVideoRef = useRef<HTMLVideoElement>(null);
  return (
    <div className={styles.tutorial} data-instruction-video={props.posterArtwork ?? ""}>
      <Player {...props} videoRef={inlineVideoRef} />
      <button type="button" className={styles.expand} aria-haspopup="dialog" onClick={() => {
        inlineVideoRef.current?.pause();
        setExpanded(true);
      }}>Открыть в отдельном окне</button>
      {expanded ? <VideoDialog {...props} onClose={() => setExpanded(false)} /> : null}
    </div>
  );
}
