"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { withBasePath } from "../../lib/site-url";
import styles from "./InstructionVideo.module.css";

type VideoProps = { source: string; poster: string; fallbackUrl: string; title: string };

function Player({ source, poster, fallbackUrl, title, videoRef }: VideoProps & {
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ratio, setRatio] = useState(16 / 9);

  useEffect(() => {
    const video = videoRef.current;
    return () => {
      if (!video) return;
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [videoRef]);

  function toggle() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused && !video.ended) { video.pause(); return; }
    setFailed(false);
    setLoading(true);
    if (!video.getAttribute("src") || video.error) video.src = source;
    if (video.ended) video.currentTime = 0;
    void video.play().catch(error => {
      setLoading(false);
      if (error?.name !== "AbortError") setFailed(true);
    });
  }

  return (
    <div className={styles.player} data-instruction-player data-playing={playing}
      style={{ "--tutorial-ratio": ratio } as CSSProperties}>
      <video ref={videoRef} poster={withBasePath(poster)} preload="none" playsInline
        aria-label={title}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          if (video.videoWidth && video.videoHeight) setRatio(video.videoWidth / video.videoHeight);
        }}
        onPlaying={() => { setPlaying(true); setLoading(false); }}
        onPause={() => { setPlaying(false); setLoading(false); }}
        onEnded={() => { setPlaying(false); setLoading(false); }}
        onError={() => { setFailed(true); setLoading(false); setPlaying(false); }}
      />
      <button type="button" className={styles.playToggle} onClick={toggle}
        aria-label={playing ? "Пауза" : "Воспроизвести видео"} aria-busy={loading}>
        <span className={styles.playIcon}>
          <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
            {playing ? <path d="M7 5h4v14H7zm6 0h4v14h-4z" /> : <path d="M9 5.5 20 12 9 18.5z" />}
          </svg>
        </span>
      </button>
      {loading && !playing ? <span className={styles.loading} role="status">Загрузка видео…</span> : null}
      {failed ? <div className={styles.error} role="status">Не удалось загрузить видео. <a href={fallbackUrl} target="_blank" rel="noopener noreferrer">Смотреть в Dropbox</a></div> : null}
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
    <div className={styles.tutorial} data-instruction-video>
      <Player {...props} videoRef={inlineVideoRef} />
      <button type="button" className={styles.expand} aria-haspopup="dialog" onClick={() => {
        inlineVideoRef.current?.pause();
        setExpanded(true);
      }}>Открыть в отдельном окне</button>
      {expanded ? <VideoDialog {...props} onClose={() => setExpanded(false)} /> : null}
    </div>
  );
}
