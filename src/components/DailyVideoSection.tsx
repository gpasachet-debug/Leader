import React, { useState, useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../lib/firebase';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize2,
  MessageCircle,
  Calendar,
  ShieldAlert,
  CheckCircle2,
  Loader2,
  AlertCircle
} from 'lucide-react';
import {
  DailyVideoData,
  DEFAULT_DAILY_VIDEO,
  getDailyVideoConfig,
  normalizeVideoUrl,
  getEmbedVideoUrl,
  isFirestoreVideoUrl,
  resolvePlayableVideoUrl
} from '../services/videoConfigService';
import posterMeetingImg from '../assets/images/business_growth_meeting_1794215306152.webp';

export const DailyVideoSection: React.FC = () => {
  const [videoData, setVideoData] = useState<DailyVideoData>(() => {
    try {
      const local = localStorage.getItem('leader_daily_video_config');
      if (local) {
        const parsed = JSON.parse(local);
        const normalizedUrl =
          typeof parsed.videoUrl === 'string'
            ? normalizeVideoUrl(parsed.videoUrl)
            : DEFAULT_DAILY_VIDEO.videoUrl;
        const hasCloud = isFirestoreVideoUrl(normalizedUrl);
        return {
          title: parsed.title ?? DEFAULT_DAILY_VIDEO.title,
          description: parsed.description ?? DEFAULT_DAILY_VIDEO.description,
          category: parsed.category ?? DEFAULT_DAILY_VIDEO.category,
          videoUrl: normalizedUrl,
          dateFormatted: parsed.dateFormatted ?? DEFAULT_DAILY_VIDEO.dateFormatted,
          updatedAt: parsed.updatedAt ?? DEFAULT_DAILY_VIDEO.updatedAt,
          videoStorageId: hasCloud ? parsed.videoStorageId : undefined,
          videoChunksCount: hasCloud ? parsed.videoChunksCount : undefined,
          videoMimeType: hasCloud ? parsed.videoMimeType : undefined,
          videoFileName: hasCloud ? parsed.videoFileName : undefined,
          videoSizeBytes: hasCloud ? parsed.videoSizeBytes : undefined,
        };
      }
    } catch {
      // ignore
    }
    return DEFAULT_DAILY_VIDEO;
  });

  const [resolvedVideoSrc, setResolvedVideoSrc] = useState<string>(() => {
    if (!videoData.videoUrl || getEmbedVideoUrl(videoData.videoUrl)) return '';
    return isFirestoreVideoUrl(videoData.videoUrl) ? '' : videoData.videoUrl;
  });
  const [isResolvingVideo, setIsResolvingVideo] = useState<boolean>(false);
  const [videoLoadError, setVideoLoadError] = useState<boolean>(false);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(true);
  const [progress, setProgress] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const isInViewRef = useRef<boolean>(false);

  const hasVideo = Boolean(videoData.videoUrl && videoData.videoUrl.trim().length > 0);
  const embedUrl = hasVideo ? getEmbedVideoUrl(videoData.videoUrl) : null;

  // Synchronize configuration from both Firestore and local events
  useEffect(() => {
    let isMounted = true;

    getDailyVideoConfig().then((data) => {
      if (isMounted) setVideoData(data);
    });

    const handleUpdate = (e: Event) => {
      const customEvent = e as CustomEvent<DailyVideoData>;
      if (customEvent.detail) {
        setVideoData(customEvent.detail);
        setProgress(0);
        setDuration(0);
        setIsPlaying(false);
      }
    };
    window.addEventListener('leader_daily_video_updated', handleUpdate);

    let unsubscribeFirestore: (() => void) | undefined;
    try {
      const docRef = doc(db, 'site_config', 'daily_video');
      unsubscribeFirestore = onSnapshot(
        docRef,
        (snap) => {
          if (!isMounted) return;
          if (snap.exists()) {
            const data = snap.data() as Partial<DailyVideoData>;
            const normalizedUrl =
              typeof data.videoUrl === 'string' ? normalizeVideoUrl(data.videoUrl) : '';
            const hasCloud = isFirestoreVideoUrl(normalizedUrl);
            const clean: DailyVideoData = {
              title: data.title ?? DEFAULT_DAILY_VIDEO.title,
              description: data.description ?? DEFAULT_DAILY_VIDEO.description,
              category: data.category ?? DEFAULT_DAILY_VIDEO.category,
              videoUrl: normalizedUrl,
              dateFormatted: data.dateFormatted ?? DEFAULT_DAILY_VIDEO.dateFormatted,
              updatedAt: data.updatedAt ?? new Date().toISOString(),
              videoStorageId: hasCloud ? data.videoStorageId : undefined,
              videoChunksCount: hasCloud ? data.videoChunksCount : undefined,
              videoMimeType: hasCloud ? data.videoMimeType : undefined,
              videoFileName: hasCloud ? data.videoFileName : undefined,
              videoSizeBytes: hasCloud ? data.videoSizeBytes : undefined,
            };
            setVideoData(clean);
            try {
              localStorage.setItem('leader_daily_video_config', JSON.stringify(clean));
            } catch {
              // ignore
            }
          }
        },
        (error) => {
          console.warn(
            'Firestore daily_video listener offline/unavailable, using local fallback:',
            error.message
          );
        }
      );
    } catch (err) {
      console.warn('Could not attach Firestore onSnapshot for daily video:', err);
    }

    return () => {
      isMounted = false;
      window.removeEventListener('leader_daily_video_updated', handleUpdate);
      if (unsubscribeFirestore) unsubscribeFirestore();
    };
  }, []);

  // Resolve playable video source (static URL, or download/cache Blob from Firestore)
  useEffect(() => {
    let cancelled = false;
    let objectUrlToRevoke: string | null = null;

    if (!hasVideo || embedUrl) {
      setResolvedVideoSrc('');
      setIsResolvingVideo(false);
      setVideoLoadError(false);
      return;
    }

    if (!isFirestoreVideoUrl(videoData.videoUrl)) {
      setResolvedVideoSrc(videoData.videoUrl);
      setIsResolvingVideo(false);
      setVideoLoadError(false);
      return;
    }

    setIsResolvingVideo(true);
    setVideoLoadError(false);
    setResolvedVideoSrc('');

    resolvePlayableVideoUrl(videoData)
      .then((res) => {
        if (cancelled) {
          if (res.isObjectUrl && res.src) URL.revokeObjectURL(res.src);
          return;
        }
        if (res.isObjectUrl) objectUrlToRevoke = res.src;
        setResolvedVideoSrc(res.src);
        setIsResolvingVideo(false);
      })
      .catch((err) => {
        console.error('Error loading uploaded video from cloud:', err);
        if (!cancelled) {
          setIsResolvingVideo(false);
          setVideoLoadError(true);
        }
      });

    return () => {
      cancelled = true;
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
      }
    };
  }, [
    hasVideo,
    embedUrl,
    videoData.videoUrl,
    videoData.videoStorageId,
    videoData.videoChunksCount,
    videoData.videoMimeType,
  ]);

  // Trigger clean reload whenever resolvedVideoSrc changes
  useEffect(() => {
    if (resolvedVideoSrc && videoRef.current) {
      setVideoLoadError(false);
      videoRef.current.load();
    }
  }, [resolvedVideoSrc]);

  // Autoplay automatically once the user scrolls into view
  useEffect(() => {
    if (!hasVideo || embedUrl || !resolvedVideoSrc || !videoRef.current) return;
    const videoElement = videoRef.current;

    const tryAutoPlay = () => {
      videoElement.muted = isMuted;
      const playPromise = videoElement.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => {
            setIsPlaying(true);
          })
          .catch(() => {
            videoElement.muted = true;
            setIsMuted(true);
            videoElement
              .play()
              .then(() => setIsPlaying(true))
              .catch(() => {});
          });
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          isInViewRef.current = entry.isIntersecting;
          if (entry.isIntersecting) {
            tryAutoPlay();
          } else {
            videoElement.pause();
            setIsPlaying(false);
          }
        });
      },
      { threshold: 0.3 }
    );

    observer.observe(videoElement);
    return () => {
      isInViewRef.current = false;
      observer.disconnect();
    };
  }, [hasVideo, embedUrl, resolvedVideoSrc, isMuted]);

  const togglePlay = () => {
    if (!videoRef.current || !resolvedVideoSrc) return;
    if (isPlaying) {
      videoRef.current.pause();
      setIsPlaying(false);
    } else {
      videoRef.current
        .play()
        .then(() => {
          setIsPlaying(true);
        })
        .catch(() => {
          setIsPlaying(false);
        });
    }
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const nextMuted = !isMuted;
    videoRef.current.muted = nextMuted;
    setIsMuted(nextMuted);
  };

  const handleTimeUpdate = () => {
    if (!videoRef.current) return;
    const current = videoRef.current.currentTime;
    const total = videoRef.current.duration || 1;
    setProgress((current / total) * 100);
  };

  const handleLoadedMetadata = () => {
    if (videoRef.current) {
      setDuration(videoRef.current.duration);
      if (isInViewRef.current && videoRef.current.paused) {
        videoRef.current.muted = isMuted;
        videoRef.current
          .play()
          .then(() => setIsPlaying(true))
          .catch(() => {});
      }
    }
  };

  const handleVideoEnded = () => {
    setIsPlaying(false);
    setProgress(0);
  };

  const handleFullscreen = () => {
    if (videoRef.current?.requestFullscreen) {
      videoRef.current.requestFullscreen();
    }
  };

  const formatSeconds = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const remaining = Math.floor(sec % 60);
    return `${mins}:${remaining < 10 ? '0' : ''}${remaining}`;
  };

  return (
    <section
      id="video-del-dia"
      ref={sectionRef}
      className="py-14 sm:py-20 relative overflow-hidden bg-gradient-to-b from-[#060E1E] via-[#081734] to-[#060E1E]"
    >
      {/* Ambient Glow */}
      <div className="absolute top-1/2 right-1/4 w-[35rem] h-[35rem] bg-cyan-600/10 rounded-full blur-3xl pointer-events-none -translate-y-1/2" />
      <div className="absolute bottom-10 left-10 w-[25rem] h-[25rem] bg-emerald-600/10 rounded-full blur-3xl pointer-events-none" />

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
        {/* Section Header */}
        <div className="text-center max-w-3xl mx-auto mb-10 sm:mb-12">
          <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-cyan-950/80 border border-cyan-500/40 text-cyan-300 text-xs font-bold uppercase tracking-wider mb-3 shadow-md">
            <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping" />
            {hasVideo ? 'Cápsula Informativa en Video' : 'Actualidad & Consejo Tributario'}
          </div>
          <h2 className="text-2xl sm:text-3xl lg:text-4xl font-extrabold text-white tracking-tight leading-tight">
            Actualidad y Consejos{' '}
            <span className="bg-gradient-to-r from-cyan-400 to-emerald-400 bg-clip-text text-transparent">
              del Día
            </span>
          </h2>
          <p className="mt-2 text-xs sm:text-sm text-slate-300 leading-relaxed text-balance">
            Orientación oportuna sobre normativas laborales, tributarias y plazos SUNAT / SUNAFIL presentada por el equipo de Leader Consultores.
          </p>
        </div>

        {hasVideo ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center max-w-5xl mx-auto">
            {/* Left Column: Vertical Video Player (9:16 Aspect Ratio) */}
            <div className="lg:col-span-5 flex justify-center">
              <div className="relative w-full max-w-[310px] sm:max-w-[340px] aspect-[9/16] rounded-3xl overflow-hidden bg-black border-2 border-cyan-500/50 shadow-2xl shadow-cyan-950/60 group">
                {embedUrl ? (
                  <iframe
                    src={embedUrl}
                    title={videoData.title}
                    className="w-full h-full border-0"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                    loading="lazy"
                  />
                ) : (
                  <>
                    <video
                      ref={videoRef}
                      src={resolvedVideoSrc || undefined}
                      preload="metadata"
                      playsInline
                      muted={isMuted}
                      loop
                      onTimeUpdate={handleTimeUpdate}
                      onLoadedMetadata={handleLoadedMetadata}
                      onEnded={handleVideoEnded}
                      onError={() => {
                        if (resolvedVideoSrc) {
                          setVideoLoadError(true);
                          setIsPlaying(false);
                        }
                      }}
                      className="w-full h-full object-cover cursor-pointer"
                      onClick={togglePlay}
                      poster={posterMeetingImg}
                    />

                    {/* Loading cloud video chunks overlay */}
                    {isResolvingVideo && (
                      <div className="absolute inset-0 bg-black/60 backdrop-blur-[2px] flex flex-col items-center justify-center z-20 text-center px-4">
                        <Loader2 className="w-10 h-10 text-cyan-400 animate-spin mb-2" />
                        <span className="text-xs font-bold text-white uppercase tracking-wider">
                          Cargando cápsula en video...
                        </span>
                      </div>
                    )}

                    {/* Error overlay if incompatible/broken */}
                    {videoLoadError && !isResolvingVideo && (
                      <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center z-20 text-center px-5 gap-2">
                        <AlertCircle className="w-8 h-8 text-amber-400" />
                        <span className="text-xs font-semibold text-white">
                          No se pudo reproducir el video en este navegador.
                        </span>
                      </div>
                    )}

                    {/* Big Play Overlay when paused & ready */}
                    {!isPlaying && !isResolvingVideo && !videoLoadError && resolvedVideoSrc && (
                      <div
                        onClick={togglePlay}
                        className="absolute inset-0 bg-black/45 backdrop-blur-[2px] flex flex-col items-center justify-center cursor-pointer transition-opacity"
                      >
                        <motion.div
                          whileHover={{ scale: 1.15 }}
                          whileTap={{ scale: 0.95 }}
                          className="w-16 h-16 rounded-full bg-gradient-to-br from-cyan-400 to-blue-600 flex items-center justify-center text-white shadow-xl shadow-cyan-950/80 pl-1 cursor-pointer"
                        >
                          <Play className="w-8 h-8 fill-current" />
                        </motion.div>
                        <span className="mt-3 text-xs font-bold text-white uppercase tracking-wider drop-shadow-md">
                          Reproducir Video
                        </span>
                      </div>
                    )}

                    {/* Top Video Badges */}
                    <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none z-10">
                      <span className="px-2.5 py-1 rounded-full bg-black/70 backdrop-blur-md border border-cyan-400/40 text-[10px] font-bold text-cyan-300 uppercase tracking-wide">
                        {videoData.category}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-emerald-950/90 backdrop-blur-md border border-emerald-500/40 text-[9px] font-semibold text-emerald-300">
                        {videoData.dateFormatted || 'Actualidad'}
                      </span>
                    </div>

                    {/* Bottom In-Video Controls Bar */}
                    <div className="absolute bottom-0 inset-x-0 p-3 bg-gradient-to-t from-black/95 via-black/60 to-transparent flex flex-col gap-2 z-10">
                      <div className="w-full h-1 bg-white/30 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-150"
                          style={{ width: `${progress}%` }}
                        />
                      </div>

                      <div className="flex items-center justify-between text-white text-xs">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={togglePlay}
                            className="p-1 rounded-md hover:bg-white/20 transition-colors cursor-pointer"
                            title={isPlaying ? 'Pausar' : 'Reproducir'}
                          >
                            {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                          </button>
                          <button
                            type="button"
                            onClick={toggleMute}
                            className="p-1 rounded-md hover:bg-white/20 transition-colors cursor-pointer"
                            title={isMuted ? 'Activar sonido' : 'Silenciar'}
                          >
                            {isMuted ? (
                              <VolumeX className="w-4 h-4 text-rose-400" />
                            ) : (
                              <Volume2 className="w-4 h-4 text-emerald-400" />
                            )}
                          </button>
                        </div>

                        <div className="flex items-center gap-2 text-[10px] text-slate-300 font-mono">
                          {duration > 0 && (
                            <span>
                              {formatSeconds((duration * progress) / 100)} / {formatSeconds(duration)}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={handleFullscreen}
                            className="p-1 rounded-md hover:bg-white/20 transition-colors cursor-pointer"
                            title="Pantalla completa"
                          >
                            <Maximize2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Right Column: Informative Content & Direct Consultation */}
            <div className="lg:col-span-7 flex flex-col justify-center space-y-5">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs font-semibold w-fit">
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Obligación Vigente para Empresas y Negocios</span>
              </div>

              <div>
                <h3 className="text-xl sm:text-2xl md:text-3xl font-black text-white leading-snug">
                  {videoData.title}
                </h3>
                <p className="mt-3 text-xs sm:text-sm text-slate-300 leading-relaxed bg-[#0A1832] p-4 rounded-2xl border border-slate-700/80 shadow-md whitespace-pre-line">
                  {videoData.description}
                </p>
              </div>

              {/* Quick Key Takeaways */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-slate-200">
                <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-white block">Cálculo & Declaración Exacta</span>
                    <span className="text-[11px] text-slate-400">
                      Determinación según normativa SUNAT y leyes laborales.
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold text-white block">Protección Contra Multas</span>
                    <span className="text-[11px] text-slate-400">
                      Evita sanciones y contingencias ante SUNAFIL y SUNAT.
                    </span>
                  </div>
                </div>
              </div>

              {/* Action Button */}
              <div className="pt-2">
                <a
                  href={`https://wa.me/51913150524?text=${encodeURIComponent(
                    `Hola Jorge Pasache / Leader, vi la cápsula sobre "${videoData.title}" y necesito orientación para mi empresa.`
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white font-bold text-xs sm:text-sm shadow-xl shadow-emerald-950/60 border border-emerald-400/40 transition-all hover:scale-102 cursor-pointer text-center"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>Consultar por WhatsApp sobre este tema</span>
                </a>
              </div>

              {/* Advisor attribution */}
              <div className="flex items-center gap-3 pt-2 text-[11px] text-slate-400">
                <span className="w-2 h-2 rounded-full bg-cyan-400" />
                <span>
                  Orientación diaria verificada por <strong>Jorge Pasache</strong> - Leader Consultores (Chincha, Perú).
                </span>
              </div>
            </div>
          </div>
        ) : (
          /* Case 2: NO VIDEO -> Text expands across space */
          <div className="max-w-5xl mx-auto">
            <div className="bg-gradient-to-b from-[#091834] via-[#071329] to-[#040C1A] border-2 border-cyan-500/40 rounded-3xl p-6 sm:p-10 shadow-2xl shadow-cyan-950/50 relative overflow-hidden space-y-6">
              <div className="absolute top-0 right-0 w-96 h-96 bg-cyan-500/5 rounded-full blur-3xl pointer-events-none" />

              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-800 relative z-10">
                <div className="flex items-center gap-2">
                  <span className="px-3.5 py-1 rounded-full bg-cyan-950 border border-cyan-400/40 text-xs font-bold text-cyan-300 uppercase tracking-wide shadow-sm">
                    {videoData.category || 'Actualidad & Normativa'}
                  </span>
                  <span className="px-3.5 py-1 rounded-full bg-emerald-950/80 border border-emerald-500/30 text-xs font-semibold text-emerald-300 flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    Alerta Tributaria & Laboral Vigente
                  </span>
                </div>

                <div className="flex items-center gap-1.5 text-xs text-slate-400 font-medium">
                  <Calendar className="w-4 h-4 text-slate-500" />
                  <span>{videoData.dateFormatted || 'Noviembre 2026'}</span>
                </div>
              </div>

              <div className="relative z-10">
                <h3 className="text-2xl sm:text-3xl lg:text-4xl font-extrabold text-white leading-tight tracking-tight">
                  {videoData.title}
                </h3>
              </div>

              <div className="relative z-10 bg-[#061022]/90 backdrop-blur-md p-6 sm:p-8 rounded-2xl border border-slate-800 shadow-inner">
                <p className="text-sm sm:text-base md:text-lg text-slate-200 leading-relaxed font-normal whitespace-pre-line">
                  {videoData.description}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 relative z-10">
                <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-cyan-400 shrink-0 mt-0.5" />
                  <div>
                    <h5 className="font-bold text-white text-xs sm:text-sm">Cálculo & Declaración Exacta</h5>
                    <p className="text-[11px] text-slate-400 mt-1 leading-snug">
                      Determinación según normativa SUNAT y leyes laborales vigentes.
                    </p>
                  </div>
                </div>

                <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h5 className="font-bold text-white text-xs sm:text-sm">Protección Contra Multas</h5>
                    <p className="text-[11px] text-slate-400 mt-1 leading-snug">
                      Evita contingencias y sanciones tributarias ante SUNAT y SUNAFIL.
                    </p>
                  </div>
                </div>

                <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-sky-400 shrink-0 mt-0.5" />
                  <div>
                    <h5 className="font-bold text-white text-xs sm:text-sm">Respaldo Profesional Directo</h5>
                    <p className="text-[11px] text-slate-400 mt-1 leading-snug">
                      Asesoría personalizada con Jorge Pasache y el equipo de Leader.
                    </p>
                  </div>
                </div>
              </div>

              <div className="pt-4 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4 relative z-10">
                <div className="flex items-center gap-2.5 text-xs text-slate-400">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 shrink-0" />
                  <span>
                    Orientación verificada por <strong>Jorge Pasache</strong> - Leader Consultores (Chincha, Perú).
                  </span>
                </div>

                <a
                  href={`https://wa.me/51913150524?text=${encodeURIComponent(
                    `Hola Jorge Pasache / Leader, leí el consejo sobre "${videoData.title}" y deseo recibir asesoría para mi negocio.`
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white font-bold text-xs sm:text-sm shadow-xl shadow-emerald-950/60 border border-emerald-400/40 transition-all hover:scale-102 cursor-pointer text-center"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>Consultar por WhatsApp sobre este tema</span>
                </a>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
