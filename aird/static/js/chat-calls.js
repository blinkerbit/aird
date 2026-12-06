/**
 * LiveKit voice/video for chat (media via external SFU; signaling on /ws/chat).
 */
let ctx = null;
let room = null;
let livekit = null;
let activeMode = 'audio';
let incoming = null;
let ringTimer = null;
let ringAudioCtx = null;
let busyTimer = null;
let endHoldTimer = 0;
let endNoteRank = 0;
let endedCall = null;
let waitingForAnswer = false;
let activeCallConvId = '';
let callId = '';
let phase = 'idle';
let wsBound = false;
let headerBound = false;
let callLock = false;
let remoteDropTimer = null;
let callMinimized = false;
let rawCallStatus = 'Connecting…';
let miniResizeBound = false;
let videoFit = 'fit';
let meterCtx = null;
let meters = { local: null, remote: null };
let meterRaf = 0;
let speakerCtx = null;
let audioRoute = 'headset';
let routeGen = 0;
let routeTimers = [];
let routeToastTimer = 0;

function meName() {
  return ctx?.me || globalThis.__AIRD_CHAT_USER__ || '';
}

function ensureCallStyles() {
  const existing = document.getElementById('chatCallStyles');
  if (existing?.dataset.version === '23') return;
  existing?.remove();
  const style = document.createElement('style');
  style.id = 'chatCallStyles';
  style.dataset.version = '23';
  style.textContent = `
    .chat-call-btn.btn{min-height:2rem;height:2rem;width:2rem;padding:0}
    .chat-call-btn svg{width:16px;height:16px}
    .chat-call-incoming{position:fixed;inset:0;z-index:2147483000;display:flex !important;align-items:center;justify-content:center;padding:calc(1rem + env(safe-area-inset-top,0)) calc(1rem + env(safe-area-inset-right,0)) calc(1rem + env(safe-area-inset-bottom,0)) calc(1rem + env(safe-area-inset-left,0));background:rgba(0,0,0,.55)}
    .chat-call-pagebar{position:fixed;top:0;left:0;right:0;z-index:2147483001;display:flex !important;align-items:center;justify-content:space-between;gap:.75rem;padding:calc(.65rem + env(safe-area-inset-top,0)) calc(.8rem + env(safe-area-inset-right,0)) .65rem calc(.8rem + env(safe-area-inset-left,0));background:#111827;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.28)}
    .chat-call-pagebar p{margin:0;font-weight:700;font-size:.95rem;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chat-call-pagebar div{display:flex;gap:.45rem;flex-shrink:0;align-items:flex-end}
    .chat-call-overlay.hidden,.chat-call-incoming.hidden,.chat-call-pagebar.hidden,.chat-call-minimized.hidden,.chat-call-device-menu.hidden,.chat-call-inchat.hidden,.chat-call-react.hidden,.chat-call-reconnect.hidden{display:none !important}
    .chat-call-inchat{display:flex !important;align-items:center;justify-content:space-between;gap:.75rem;margin:.65rem .75rem 0;padding:.9rem 1rem;border-radius:.9rem;background:#111827;color:#fff;position:relative;z-index:6}
    .chat-call-inchat p{margin:0;font-weight:700}
    .chat-call-inchat div{display:flex;gap:.45rem;flex-shrink:0;align-items:flex-end}
    .chat-call-modal-card{width:min(22rem,92vw);padding:1.15rem;border-radius:1.1rem;background:var(--color-base-100,#fff);text-align:center;box-shadow:0 18px 48px rgba(0,0,0,.32)}
    .chat-call-modal-actions{display:flex;flex-wrap:nowrap;justify-content:center;align-items:flex-end;gap:1rem;margin-top:.95rem}
    .chat-call-overlay{position:fixed;inset:0;z-index:95;display:flex !important;flex-direction:column !important;align-items:stretch !important;justify-content:flex-start !important;width:100% !important;height:100% !important;background:#0c0c10 !important;color:#fff}
    .chat-call-overlay.is-ending{align-items:center !important;justify-content:center !important}
    .chat-call-overlay.is-ending .chat-call-stage,
    .chat-call-overlay.is-ending .chat-call-controls,
    .chat-call-overlay.is-ending .chat-call-top-actions,
    .chat-call-overlay.is-ending .chat-call-mini-lead,
    .chat-call-overlay.is-ending #chatCallDeviceMenu,
    .chat-call-overlay.is-ending #chatCallReconnect,
    .chat-call-overlay.is-ending #chatCallFloats,
    .chat-call-overlay.is-ending #chatCallReactBar{display:none !important}
    .chat-call-overlay.is-ending .chat-call-top{width:100%;justify-content:center;padding:1.5rem}
    .chat-call-overlay.is-ending .chat-call-status{opacity:1;font-size:1.45rem;font-weight:750;text-align:center;letter-spacing:-.02em}
    .chat-call-top{display:flex;align-items:center;justify-content:space-between;gap:.75rem;width:100%;padding:.7rem .8rem;padding-top:calc(.7rem + env(safe-area-inset-top,0));position:relative;z-index:4}
    .chat-call-mini-lead{display:none;align-items:center;gap:.4rem;flex-shrink:0}
    .chat-call-mini-grip{display:inline-flex;align-items:center;opacity:.62;flex-shrink:0}
    .chat-call-mini-grip svg{width:.9rem;height:.9rem}
    .chat-call-status{margin:0;font-size:.85rem;font-weight:600;opacity:.8;min-width:0}
    .chat-call-top-actions{display:flex;gap:.4rem}
    .chat-call-iconbtn{width:2.2rem;height:2.2rem;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:1.15rem;line-height:1}
    .chat-call-iconbtn svg{width:1.05rem;height:1.05rem}
    .chat-call-device-menu{position:absolute;top:calc(3.2rem + env(safe-area-inset-top,0));right:.7rem;z-index:5;box-sizing:border-box;width:min(18rem,calc(100vw - 1.4rem));max-height:calc(100% - 3.2rem - env(safe-area-inset-top,0) - 6.5rem - env(safe-area-inset-bottom,0));overflow:auto;padding:.75rem;border-radius:.85rem;background:#1b1b22;box-shadow:0 16px 40px rgba(0,0,0,.45);display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:.55rem}
    .chat-call-device-menu label{display:grid;gap:.25rem;font-size:.75rem;font-weight:650;text-align:left}
    .chat-call-device-menu select,.chat-call-device-menu input[type="file"]{width:100%;padding:.4rem .45rem;border-radius:.45rem;border:1px solid rgba(255,255,255,.16);background:#111;color:#fff;font:inherit;font-size:.75rem}
    .chat-call-picture-hint{font-weight:500;opacity:.72}
    #chatCallBgFileLabel.hidden{display:none !important}
    .chat-call-stage{position:relative;flex:1;width:100%;min-height:0}
    .chat-call-tile{position:absolute;overflow:hidden;background:#17171d}
    .chat-call-tile--remote{inset:0}
    .chat-call-tile--local{right:.75rem;bottom:.75rem;width:min(46vw,18rem);aspect-ratio:16/9;border-radius:.85rem;box-shadow:0 10px 28px rgba(0,0,0,.45);z-index:2;border:1px solid rgba(255,255,255,.12);touch-action:none;cursor:grab;user-select:none}
    @media (orientation: portrait) and (max-width: 1023px){
      .chat-call-tile--local{width:min(34vw,9.75rem);aspect-ratio:9/16}
    }
    @media (orientation: landscape) and (max-width: 1023px){
      .chat-call-tile--local{width:min(30vh,12rem);aspect-ratio:16/9}
    }
    .chat-call-pipmin{position:absolute;top:.4rem;right:.4rem;z-index:4;width:1.75rem;height:1.75rem;padding:0;border:0;border-radius:999px;background:rgba(0,0,0,.55);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
    .chat-call-pipmin svg{width:1rem;height:1rem}
    .chat-call-pipmin .icon-show{display:none}
    .chat-call-tile--local.is-pip-collapsed{width:1.75rem;height:1.75rem;aspect-ratio:auto;border-radius:999px;background:transparent;border:0;box-shadow:none;overflow:visible}
    .chat-call-tile--local.is-pip-collapsed video,.chat-call-tile--local.is-pip-collapsed .chat-call-face,.chat-call-tile--local.is-pip-collapsed .chat-call-caption{display:none !important}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin{top:0;right:0}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin .icon-hide{display:none}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin .icon-show{display:block}
    .chat-call-tile video,.chat-call-video{position:absolute;inset:0;z-index:0;width:100% !important;height:100% !important;max-height:none !important;border-radius:0 !important;object-fit:cover;background:#000;display:block}
    .chat-call-stage.is-fit .chat-call-tile--remote video{object-fit:contain !important;width:var(--call-vw,100%) !important;height:var(--call-vh,100%) !important;max-width:100% !important;max-height:100% !important;inset:auto !important;left:50% !important;top:50% !important;transform:translate(-50%,-50%) !important}
    /* Self-view like a mirror; remote stays true-sided so text/gestures match the other person. */
    .chat-call-tile--local video,.chat-call-video--mirror{-webkit-transform:scaleX(-1) !important;transform:scaleX(-1) !important}
    .chat-call-face{position:absolute;inset:0;z-index:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.55rem;padding:.6rem;text-align:center}
    .chat-call-face-name{font-weight:650;font-size:1.55rem;letter-spacing:-.02em}
    .chat-call-tile--local .chat-call-face-name{font-size:.95rem}
    .chat-call-tile.has-video .chat-call-face{display:none}
    .chat-call-tile:not(.has-video) > video{visibility:hidden}
    .chat-call-caption{display:none;position:absolute;left:.55rem;bottom:.5rem;z-index:1;align-items:center;gap:.4rem;max-width:calc(100% - 1.1rem);padding:.2rem .45rem;border-radius:999px;background:rgba(0,0,0,.38);font-size:.78rem;font-weight:600}
    .chat-call-tile.has-video .chat-call-caption{display:flex}
    .chat-call-caption span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chat-call-tile.is-speaking{box-shadow:inset 0 0 0 3px rgba(134,239,172,.95)}
    .chat-call-tile--local.is-speaking{box-shadow:0 0 0 3px #86efac, 0 10px 28px rgba(0,0,0,.45)}
    .chat-call-wave{display:inline-flex;align-items:flex-end;gap:.18rem;height:.7rem;opacity:0}
    .chat-call-wave i{width:.28rem;height:.28rem;border-radius:50%;background:#fff;display:block}
    .chat-call-tile.is-speaking:not(.is-muted) .chat-call-wave{opacity:1}
    .chat-call-tile.is-speaking:not(.is-muted) .chat-call-wave i{animation:chat-call-wave .9s ease-in-out infinite}
    .chat-call-tile.is-speaking:not(.is-muted) .chat-call-wave i:nth-child(2){animation-delay:.15s}
    .chat-call-tile.is-speaking:not(.is-muted) .chat-call-wave i:nth-child(3){animation-delay:.3s}
    @keyframes chat-call-wave{0%,100%{transform:translateY(0)}50%{transform:translateY(-.38rem)}}
    .chat-call-mute{display:none;width:1.05rem;height:1.05rem;flex-shrink:0;color:#fff}
    .chat-call-mute svg{width:100%;height:100%}
    .chat-call-tile.is-muted .chat-call-mute{display:inline-flex}
    .chat-call-face .chat-call-mute{width:1.35rem;height:1.35rem}
    .chat-call-ctrl{appearance:none;box-sizing:border-box;width:3.25rem;min-width:3.25rem;margin:0;padding:0;border:0;background:transparent;color:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:.28rem;font:inherit;line-height:1;flex:0 0 auto}
    .chat-call-ctrl.hidden{display:none !important}
    .chat-call-ctrl-icon{width:2.75rem;height:2.75rem;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:rgba(255,255,255,.16);color:#fff;flex:0 0 auto}
    .chat-call-ctrl-icon svg{width:1.2rem;height:1.2rem;display:block}
    .chat-call-ctrl-label{display:block;max-width:100%;font-size:.62rem;font-weight:700;letter-spacing:.01em;line-height:1.15;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .chat-call-ctrl[aria-pressed="true"] .chat-call-ctrl-icon{background:var(--color-primary);color:#fff}
    .chat-call-ctrl--answer .chat-call-ctrl-icon{background:var(--color-primary);color:#fff}
    .chat-call-ctrl--danger .chat-call-ctrl-icon,.chat-call-ctrl--danger[aria-pressed="true"] .chat-call-ctrl-icon{background:var(--color-error);color:#fff}
    .chat-call-route-toast{position:absolute;left:50%;top:42%;z-index:8;transform:translate(-50%,-40%);padding:.5rem .95rem;border-radius:.75rem;background:rgba(0,0,0,.78);color:#fff;font-size:1.05rem;font-weight:700;letter-spacing:.01em;pointer-events:none;opacity:0;transition:opacity .2s ease}
    .chat-call-route-toast.is-on{opacity:1}
    .chat-call-controls{display:flex;flex-wrap:nowrap;align-items:flex-end;justify-content:center;gap:.4rem;width:100%;min-width:0;box-sizing:border-box;position:relative;z-index:6;padding:.55rem .7rem calc(.7rem + env(safe-area-inset-bottom,0));padding-left:calc(.7rem + env(safe-area-inset-left,0));padding-right:calc(.7rem + env(safe-area-inset-right,0))}
    .chat-call-controls-scroll{display:flex;flex:0 1 auto;flex-wrap:nowrap;align-items:flex-end;gap:.35rem;min-width:0;max-width:100%;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}
    .chat-call-controls-scroll::-webkit-scrollbar{display:none}
    .chat-call-controls > .chat-call-ctrl--danger{flex:0 0 auto}
    .chat-call-minimized-pulse{width:.55rem;height:.55rem;border-radius:50%;background:#4ade80;flex-shrink:0}
    @keyframes chat-call-pulse{50%{opacity:.35}}
    .chat-call-overlay:not(.is-minimized) #chatCallExpandBtn{display:none !important}
    .chat-call-overlay.is-minimized{inset:auto !important;z-index:96;touch-action:none;user-select:none;cursor:grab;border:1px solid rgba(255,255,255,.16);box-shadow:0 14px 36px rgba(0,0,0,.42)}
    .chat-call-overlay.is-minimized.is-dragging{cursor:grabbing}
    .chat-call-overlay.is-minimized .chat-call-mini-lead{display:inline-flex}
    .chat-call-overlay.is-minimized.is-live .chat-call-minimized-pulse{animation:chat-call-pulse 1s ease infinite}
    .chat-call-overlay.is-minimized #chatCallDevicesBtn,
    .chat-call-overlay.is-minimized #chatCallMinimizeBtn,
    .chat-call-overlay.is-minimized #chatCallDeviceMenu,
    .chat-call-overlay.is-minimized #chatCallRouteBtn,
    .chat-call-overlay.is-minimized #chatCallFitBtn,
    .chat-call-overlay.is-minimized #chatCallModeBtn,
    .chat-call-overlay.is-minimized #chatCallHandBtn,
    .chat-call-overlay.is-minimized #chatCallReactBtn,
    .chat-call-overlay.is-minimized #chatCallReactBar,
    .chat-call-overlay.is-minimized .chat-call-ctrl-label,
    .chat-call-overlay.is-minimized .chat-call-pipmin,
    .chat-call-overlay.is-minimized .chat-call-caption{display:none !important}
    .chat-call-overlay.is-minimized .chat-call-ctrl{width:2.15rem;min-width:2.15rem;gap:0}
    .chat-call-overlay.is-minimized .chat-call-ctrl-icon{width:2.15rem;height:2.15rem}
    .chat-call-overlay.is-minimized .chat-call-ctrl-icon svg{width:1rem;height:1rem}
    .chat-call-overlay.is-minimized.is-audio-mini{flex-direction:row !important;align-items:center !important;justify-content:space-between !important;gap:.6rem;width:auto !important;min-width:min(17.5rem,calc(100vw - 1.25rem));max-width:min(24rem,calc(100vw - 1.25rem));height:auto !important;padding:.42rem .5rem .42rem .75rem;border-radius:999px;background:#151823 !important}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-stage,
    .chat-call-overlay.is-minimized.is-audio-mini #chatCallCamBtn{display:none !important}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-top{flex:1;min-width:0;width:auto;padding:0;gap:.45rem;justify-content:flex-start}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-status{opacity:1;font-size:.84rem;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-top-actions{display:none}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-controls{width:auto;padding:0;gap:.3rem;flex:0 0 auto;align-items:center}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-controls-scroll{gap:.3rem;overflow:visible;align-items:center}
    .chat-call-overlay.is-minimized.is-video-mini{width:min(17.5rem,calc(100vw - 1.25rem)) !important;height:min(11.5rem,calc(100vh - 6rem)) !important;min-width:13rem;min-height:8.75rem;border-radius:1rem;overflow:hidden;background:#0c0c10 !important}
    @media (max-width: 767px){
      .chat-call-overlay.is-minimized.is-video-mini{width:min(10.5rem,44vw) !important;height:min(13.5rem,36vh) !important;min-width:9.25rem;min-height:10.5rem}
    }
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-top{position:absolute;top:0;left:0;right:0;padding:.4rem .55rem;gap:.4rem;justify-content:flex-start;background:linear-gradient(to bottom,rgba(0,0,0,.72),transparent);pointer-events:none}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-status{opacity:1;font-size:.78rem;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-top-actions{display:none}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-stage{position:relative;flex:1;width:100%;height:100%;min-height:0;overflow:hidden}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-face-name{font-size:1rem}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-remote-grid{display:block}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-remote-grid .chat-call-tile--remote{position:absolute !important;inset:0 !important;width:auto !important;height:auto !important;display:none !important}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-remote-grid .chat-call-tile--remote.is-mini-primary{display:block !important}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-tile--local{position:absolute !important;overflow:hidden !important;right:.45rem !important;bottom:2.85rem !important;left:auto !important;top:auto !important;width:2.35rem !important;height:3.15rem !important;max-width:28% !important;max-height:42% !important;aspect-ratio:9/16 !important;border-radius:.5rem;pointer-events:none}
    @media (orientation: landscape){
      .chat-call-overlay.is-minimized.is-video-mini .chat-call-tile--local{width:3.5rem !important;height:2rem !important;max-width:38% !important;max-height:34% !important;aspect-ratio:16/9 !important}
    }
    .chat-call-overlay.is-minimized.is-video-mini.is-self-only .chat-call-remote-grid{visibility:hidden}
    .chat-call-overlay.is-minimized.is-video-mini.is-self-only .chat-call-tile--local{inset:0 !important;left:0 !important;top:0 !important;right:0 !important;bottom:0 !important;width:auto !important;height:auto !important;max-width:none !important;max-height:none !important;border-radius:0}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-tile--local .chat-call-face-name{font-size:.65rem}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-controls{position:absolute;left:0;right:0;bottom:0;padding:.4rem .5rem;gap:.3rem;justify-content:center;align-items:center;background:linear-gradient(to top,rgba(0,0,0,.78),transparent)}
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-controls-scroll{gap:.3rem;overflow:visible;align-items:center}
    .chat-call-rec{display:none;align-items:center;gap:.3rem;flex-shrink:0;font-size:.68rem;font-weight:800;letter-spacing:.04em}
    .chat-call-rec.is-on{display:inline-flex}
    .chat-call-rec i{width:.45rem;height:.45rem;border-radius:50%;background:#f87171}
    .chat-call-reconnect{margin:0;padding:.4rem .7rem;background:#7f1d1d;color:#fff;font-size:.8rem;font-weight:700;text-align:center}
    .chat-call-remote-grid{position:absolute;inset:0;display:grid;gap:.4rem;padding:.4rem;min-width:0;min-height:0}
    .chat-call-remote-grid .chat-call-tile--remote{position:absolute;inset:.4rem;border-radius:.85rem}
    .chat-call-remote-grid.is-multi{grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));grid-auto-rows:minmax(0,1fr)}
    .chat-call-remote-grid.is-multi .chat-call-tile--remote{position:relative;inset:auto;min-width:0;min-height:0;border-radius:.75rem}
    .chat-call-remote-grid.is-screenshare.is-multi,.chat-call-remote-grid.is-pinned.is-multi{grid-template-columns:repeat(auto-fit,minmax(7.5rem,1fr));grid-template-rows:minmax(0,1fr) 6.5rem;grid-auto-rows:6.5rem}
    .chat-call-remote-grid.is-screenshare.is-multi .chat-call-tile--screen,.chat-call-remote-grid.is-pinned.is-multi .chat-call-tile.is-pinned{grid-column:1 / -1;grid-row:1;height:auto}
    .chat-call-quality{width:.5rem;height:.5rem;border-radius:50%;background:rgba(255,255,255,.35);flex-shrink:0}
    .chat-call-tile[data-quality="excellent"] .chat-call-quality,.chat-call-tile[data-quality="good"] .chat-call-quality{background:#4ade80}
    .chat-call-tile[data-quality="poor"] .chat-call-quality{background:#fbbf24}
    .chat-call-tile[data-quality="lost"] .chat-call-quality{background:#f87171}
    .chat-call-paused,.chat-call-hand{display:none;position:absolute;z-index:2;padding:.2rem .45rem;border-radius:999px;background:rgba(0,0,0,.62);font-size:.72rem;font-weight:700}
    .chat-call-paused{left:50%;top:50%;transform:translate(-50%,-50%)}
    .chat-call-hand{top:.45rem;left:.45rem}
    .chat-call-tile.is-paused .chat-call-paused,.chat-call-tile.is-hand .chat-call-hand{display:inline-flex}
    .chat-call-react{position:absolute;left:50%;bottom:4.8rem;transform:translateX(-50%);z-index:7;display:flex;gap:.2rem;padding:.3rem;border-radius:999px;background:#1b1b22}
    .chat-call-react button{width:2.1rem;height:2.1rem;border:0;border-radius:999px;background:transparent;color:#fff;font-size:1.15rem;cursor:pointer}
    .chat-call-floats{position:absolute;left:0;right:0;bottom:6rem;z-index:8;pointer-events:none}
    .chat-call-float{position:absolute;left:50%;font-size:1.7rem;animation:chat-call-pop 1.3s ease forwards}
    @keyframes chat-call-pop{to{transform:translate(-50%,-2.4rem);opacity:0}}
  `;
  document.head.appendChild(style);
}

function muteIcon() {
  return `<span class="chat-call-mute" aria-label="Microphone off"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .28-.02.56-.05.83"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/></svg></span>`;
}

const CALL_MINIMIZE_ICON = '<svg class="icon-hide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12h14"/></svg><svg class="icon-show" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 14v6h6M20 10V4h-6M14 10l6-6M10 14l-6 6"/></svg>';
const SPEAKER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const HEADSET_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
const MIC_OFF_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6"/><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .28-.02.56-.05.83"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';
const FIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M20 15h-5v5M4 15h5v5"/></svg>';
const FILL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>';
const VIDEO_MODE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 13 5 3V8l-5 3"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>';
const PHONE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
const HANGUP_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" x2="2" y1="2" y2="22"/></svg>';
const CAM_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>';
const CAM_OFF_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';
const OPEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
const SCREEN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
const HAND_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="m18 8 1.5 1.5A8 8 0 0 1 12 22h-1c-3 0-4.6-1.2-5.8-2.7L3 16"/></svg>';
const REACT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>';
const REACTIONS = ['👍', '👏', '😂', '❤️', '🎉'];

function callCtrlButton(id, label, icon, className, attrs) {
  const idAttr = id ? ` id="${id}"` : '';
  const cls = className ? `chat-call-ctrl ${className}` : 'chat-call-ctrl';
  const extra = attrs ? ` ${attrs}` : '';
  return `<button type="button"${idAttr} class="${cls}"${extra}><span class="chat-call-ctrl-icon" aria-hidden="true">${icon}</span><span class="chat-call-ctrl-label">${label}</span></button>`;
}

function paintCallCtrl(btn, label, icon) {
  if (!btn) return;
  const text = btn.querySelector('.chat-call-ctrl-label');
  const glyph = btn.querySelector('.chat-call-ctrl-icon');
  if (text) text.textContent = label;
  else btn.textContent = label;
  if (icon && glyph) glyph.innerHTML = icon;
}

function answerCtrlButtons() {
  return `${callCtrlButton('', 'Decline', HANGUP_ICON, 'chat-call-ctrl--danger', 'data-call-reject aria-label="Decline"')}${callCtrlButton('', 'Answer', PHONE_ICON, 'chat-call-ctrl--answer', 'data-call-accept aria-label="Answer"')}`;
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function tileMarkup(which, name) {
  const safe = escapeHtml(name);
  const mute = muteIcon();
  const pip = which === 'local'
    ? `<button type="button" class="chat-call-pipmin" aria-label="Minimize your video">${CALL_MINIMIZE_ICON}</button>`
    : '';
  return `
    <div class="chat-call-face">
      <span class="chat-call-face-name">${safe}</span>
      ${mute}
      <span class="chat-call-wave" aria-hidden="true"><i></i><i></i><i></i></span>
    </div>
    <div class="chat-call-caption">
      <span class="chat-call-caption-name">${safe}</span>
      ${mute}
      <span class="chat-call-wave" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="chat-call-quality" aria-hidden="true"></span>
    </div>
    <span class="chat-call-paused">Video paused</span>
    <span class="chat-call-hand">Hand raised</span>
    ${pip}`;
}

const GRIP_ICON = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="3.5" r="1.2"/><circle cx="11" cy="3.5" r="1.2"/><circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/><circle cx="5" cy="12.5" r="1.2"/><circle cx="11" cy="12.5" r="1.2"/></svg>';
const MINI_POS_KEY = 'aird.call.miniPos';

export function stageLayoutFlags(sources, pinned) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
  const screenshare = list.includes('screen_share');
  return {
    multi: list.length > 1,
    screenshare,
    pinned: Boolean(pinned) && !screenshare,
  };
}

export function clampMiniCallPosition(pos, boxWidth, boxHeight, viewWidth, viewHeight, margin = 10) {
  const w = Math.max(0, Number(boxWidth) || 0);
  const h = Math.max(0, Number(boxHeight) || 0);
  const vw = Math.max(w + margin * 2, Number(viewWidth) || 0);
  const vh = Math.max(h + margin * 2, Number(viewHeight) || 0);
  const maxLeft = Math.max(margin, vw - w - margin);
  const maxTop = Math.max(margin, vh - h - margin);
  return {
    left: Math.min(maxLeft, Math.max(margin, Math.round(Number(pos?.left) || 0))),
    top: Math.min(maxTop, Math.max(margin, Math.round(Number(pos?.top) || 0))),
  };
}

export function defaultMiniCallPosition(boxWidth, boxHeight, viewWidth, viewHeight, dockRect = null) {
  const w = Math.max(0, Number(boxWidth) || 280);
  const h = Math.max(0, Number(boxHeight) || 56);
  const vw = Number(viewWidth) || 1280;
  const vh = Number(viewHeight) || 800;
  let left = vw - w - 20;
  const top = 76;
  if (
    dockRect
    && dockRect.width > 0
    && dockRect.height > 0
    && left + w > dockRect.left - 8
    && top + h > dockRect.top - 8
  ) {
    left = dockRect.left - w - 16;
  }
  return clampMiniCallPosition({ left, top }, w, h, vw, vh, 10);
}

function viewportBounds() {
  const vv = globalThis.visualViewport;
  return {
    width: vv?.width || globalThis.innerWidth || 1280,
    height: vv?.height || globalThis.innerHeight || 800,
  };
}

function readSavedMiniPos() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(MINI_POS_KEY) || 'null');
    if (parsed && Number.isFinite(parsed.left) && Number.isFinite(parsed.top)) {
      return { left: parsed.left, top: parsed.top };
    }
  } catch { /* private mode */ }
  return null;
}

function writeSavedMiniPos(pos) {
  try {
    sessionStorage.setItem(MINI_POS_KEY, JSON.stringify({ left: pos.left, top: pos.top }));
  } catch { /* private mode */ }
}

function placeMinimizedOverlay(overlay) {
  if (!overlay || !callMinimized) return;
  const { width: vw, height: vh } = viewportBounds();
  const rect = overlay.getBoundingClientRect();
  const w = rect.width || (activeMode === 'video' ? 272 : 288);
  const h = rect.height || (activeMode === 'video' ? 184 : 52);
  const saved = readSavedMiniPos();
  const dockWin = document.querySelector('#airdChatDock .chat-dock-window:not(.hidden)');
  const dockRect = dockWin ? dockWin.getBoundingClientRect() : null;
  const pos = saved
    ? clampMiniCallPosition(saved, w, h, vw, vh, 10)
    : defaultMiniCallPosition(w, h, vw, vh, dockRect);
  const left = `${pos.left}px`;
  const top = `${pos.top}px`;
  if (overlay.style.left !== left) overlay.style.left = left;
  if (overlay.style.top !== top) overlay.style.top = top;
}

function bindMiniResizeWatch() {
  if (miniResizeBound) return;
  miniResizeBound = true;
  const reflow = () => {
    if (!callMinimized) return;
    const overlay = document.getElementById('chatCallOverlay');
    if (overlay) placeMinimizedOverlay(overlay);
  };
  globalThis.addEventListener('resize', reflow);
  globalThis.visualViewport?.addEventListener('resize', reflow);
}

function wireMinimizedOverlayDrag(overlay) {
  let drag = null;
  let suppressClickUntil = 0;
  overlay.addEventListener('pointerdown', (event) => {
    if (!callMinimized) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target.closest('button, select, input, label, a')) return;
    const rect = overlay.getBoundingClientRect();
    drag = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseLeft: rect.left,
      baseTop: rect.top,
      moved: false,
    };
  });
  overlay.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId || !callMinimized) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    if (!drag.moved) {
      drag.moved = true;
      overlay.classList.add('is-dragging');
      try { overlay.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    }
    const { width: vw, height: vh } = viewportBounds();
    const pos = clampMiniCallPosition(
      { left: drag.baseLeft + dx, top: drag.baseTop + dy },
      overlay.offsetWidth || 280,
      overlay.offsetHeight || 56,
      vw,
      vh,
      10,
    );
    overlay.style.left = `${pos.left}px`;
    overlay.style.top = `${pos.top}px`;
  });
  const finishDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const wasMoved = drag.moved;
    drag = null;
    overlay.classList.remove('is-dragging');
    if (wasMoved) {
      suppressClickUntil = Date.now() + 250;
      const rect = overlay.getBoundingClientRect();
      writeSavedMiniPos({ left: Math.round(rect.left), top: Math.round(rect.top) });
    }
  };
  overlay.addEventListener('pointerup', finishDrag);
  overlay.addEventListener('pointercancel', finishDrag);
  overlay.addEventListener('click', (event) => {
    if (!callMinimized || Date.now() >= suppressClickUntil) return;
    if (event.target.closest('button')) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  overlay.addEventListener('dblclick', (event) => {
    if (!callMinimized) return;
    if (event.target.closest('button, select, input, label, a')) return;
    setCallMinimized(false);
  });
}

function wireSelfPreview(overlay) {
  const stage = overlay.querySelector('.chat-call-stage');
  const tile = overlay.querySelector('#chatCallLocalTile');
  if (!stage || !tile) return;
  let drag = null;
  const place = (left, top) => {
    const bounds = stage.getBoundingClientRect();
    const maxL = Math.max(0, bounds.width - tile.offsetWidth);
    const maxT = Math.max(0, bounds.height - tile.offsetHeight);
    tile.style.left = Math.min(maxL, Math.max(0, left)) + 'px';
    tile.style.top = Math.min(maxT, Math.max(0, top)) + 'px';
    tile.style.right = 'auto';
    tile.style.bottom = 'auto';
  };
  tile.addEventListener('pointerdown', (event) => {
    if (callMinimized || event.target.closest('button')) return;
    const rect = tile.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    drag = {
      id: event.pointerId,
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      ox: bounds.left,
      oy: bounds.top,
    };
    tile.setPointerCapture(event.pointerId);
  });
  tile.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    place(event.clientX - drag.ox - drag.dx, event.clientY - drag.oy - drag.dy);
  });
  const endDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    drag = null;
  };
  tile.addEventListener('pointerup', endDrag);
  tile.addEventListener('pointercancel', endDrag);
}

function liveOverlay() {
  const nodes = [...document.querySelectorAll('[id="chatCallOverlay"]')];
  if (!nodes.length) return null;
  const keep = nodes.find((node) => node.querySelector('video'))
    || nodes.find((node) => !node.classList.contains('hidden'))
    || nodes[0];
  nodes.forEach((node) => { if (node !== keep) node.remove(); });
  return keep;
}

function ensureOverlay() {
  const existing = liveOverlay();
  if (existing && existing.dataset.version === '16') return existing;
  existing?.remove();
  const el = document.createElement('div');
  el.id = 'chatCallOverlay';
  el.className = 'chat-call-overlay hidden';
  el.innerHTML = `
    <header class="chat-call-top">
      <span class="chat-call-mini-lead" aria-hidden="true">
        <span class="chat-call-mini-grip">${GRIP_ICON}</span>
        <span class="chat-call-minimized-pulse"></span>
      </span>
      <p id="chatCallStatus" class="chat-call-status">Connecting…</p>
      <span id="chatCallRec" class="chat-call-rec"><i></i>REC</span>
      <div class="chat-call-top-actions">
        <button type="button" id="chatCallDevicesBtn" class="chat-call-iconbtn" aria-label="Microphone, speaker, and camera">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>
        </button>
        <button type="button" id="chatCallMinimizeBtn" class="chat-call-iconbtn" title="Minimize call (drag to move)" aria-label="Minimize"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12h14"/></svg></button>
      </div>
    </header>
    <div id="chatCallDeviceMenu" class="chat-call-device-menu hidden">
      <label>Microphone
        <select id="chatCallMicSelect" aria-label="Microphone"></select>
      </label>
      <label>Speaker
        <select id="chatCallSpeakerSelect" aria-label="Speaker"></select>
      </label>
      <label>Camera
        <select id="chatCallCamSelect" aria-label="Camera"></select>
      </label>
      <label>Picture
        <select id="chatCallPicture" aria-label="Picture quality">
          <option value="auto">Auto</option>
          <option value="saver">Saver</option>
          <option value="clear">Clear</option>
          <option value="sharp">Sharp</option>
        </select>
        <span id="chatCallPictureHint" class="chat-call-picture-hint"></span>
      </label>
      <label>Noise
        <select id="chatCallNoise" aria-label="Noise cancellation">
          <option value="krisp">Krisp</option>
          <option value="browser">Browser</option>
        </select>
      </label>
      <label>Background
        <select id="chatCallBackground" aria-label="Background">
          <option value="none">None</option>
          <option value="blur">Blur</option>
          <option value="slate">Slate</option>
          <option value="sand">Sand</option>
          <option value="forest">Forest</option>
          <option value="custom">Your image</option>
        </select>
      </label>
      <label id="chatCallBgFileLabel" class="hidden">Image
        <input id="chatCallBgFile" type="file" accept="image/*" aria-label="Background image">
      </label>
      <span id="chatCallFxHint" class="chat-call-picture-hint"></span>
    </div>
    <p id="chatCallReconnect" class="chat-call-reconnect hidden" role="status"></p>
    <div class="chat-call-stage">
      <div class="chat-call-remote-grid" id="chatCallRemoteGrid">
        <div class="chat-call-tile chat-call-tile--remote" id="chatCallRemoteTile">${tileMarkup('remote', 'Other')}</div>
      </div>
      <div class="chat-call-tile chat-call-tile--local" id="chatCallLocalTile">${tileMarkup('local', 'You')}</div>
    </div>
    <div id="chatCallRouteToast" class="chat-call-route-toast" role="status"></div>
    <div id="chatCallFloats" class="chat-call-floats"></div>
    <div id="chatCallReactBar" class="chat-call-react hidden">
      ${REACTIONS.map((emoji) => `<button type="button" data-react="${emoji}" aria-label="${emoji}">${emoji}</button>`).join('')}
    </div>
    <div class="chat-call-controls">
      <div class="chat-call-controls-scroll">
        ${callCtrlButton('chatCallMuteBtn', 'Mute', MIC_ICON, '', 'aria-label="Mute"')}
        ${callCtrlButton('chatCallRouteBtn', 'Headset', HEADSET_ICON, 'chat-call-route', 'aria-pressed="false" aria-label="Headset"')}
        ${callCtrlButton('chatCallFitBtn', 'Fit', FIT_ICON, '', 'aria-pressed="true" aria-label="Fit"')}
        ${callCtrlButton('chatCallModeBtn', 'Video', VIDEO_MODE_ICON, '', 'aria-label="Video"')}
        ${callCtrlButton('chatCallCamBtn', 'Camera', CAM_ICON, 'hidden', 'aria-label="Camera"')}
        ${callCtrlButton('chatCallShareBtn', 'Share', SCREEN_ICON, '', 'aria-pressed="false" aria-label="Share screen"')}
        ${callCtrlButton('chatCallHandBtn', 'Hand', HAND_ICON, '', 'aria-pressed="false" aria-label="Raise hand"')}
        ${callCtrlButton('chatCallReactBtn', 'React', REACT_ICON, '', 'aria-label="Reactions"')}
        ${callCtrlButton('chatCallHearBtn', 'Sound', SPEAKER_ICON, 'hidden', 'aria-label="Speaker"')}
        ${callCtrlButton('chatCallExpandBtn', 'Open', OPEN_ICON, '', 'title="Expand call" aria-label="Expand call"')}
      </div>
      ${callCtrlButton('chatCallHangupBtn', 'End', HANGUP_ICON, 'chat-call-ctrl--danger', 'aria-label="End call"')}
    </div>`;
  el.dataset.version = '16';
  document.body.appendChild(el);
  el.querySelector('#chatCallHangupBtn')?.addEventListener('click', () => { void hangUp(); });
  wireSelfPreview(el);
  wireMinimizedOverlayDrag(el);
  bindMiniResizeWatch();
  el.addEventListener('enterpictureinpicture', (event) => {
    event.stopPropagation();
    const node = event.target;
    if (node && node.disablePictureInPicture !== true) node.disablePictureInPicture = true;
    closeNativePictureInPicture();
  }, true);
  el.querySelector('#chatCallMinimizeBtn')?.addEventListener('click', () => {
    closeDeviceMenu();
    if (window.AndroidHost && typeof window.AndroidHost.enterPipMode === 'function') {
      window.AndroidHost.enterPipMode();
      return;
    }
    setCallMinimized(true);
  });
  el.querySelector('#chatCallExpandBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setCallMinimized(false);
  });
  el.querySelector('.chat-call-pipmin')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const tile = document.getElementById('chatCallLocalTile');
    if (!tile) return;
    const collapsed = tile.classList.toggle('is-pip-collapsed');
    event.currentTarget.setAttribute('aria-label', collapsed ? 'Show your video' : 'Minimize your video');
  });
  el.querySelector('#chatCallDevicesBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleDeviceMenu();
  });
  el.querySelector('#chatCallDeviceMenu')?.addEventListener('click', (event) => { event.stopPropagation(); });
  el.addEventListener('pointerdown', () => {
    void enableCallSound();
  });
  el.addEventListener('click', (event) => {
    if (event.target.closest('#chatCallDevicesBtn, #chatCallDeviceMenu, #chatCallReactBtn, #chatCallReactBar')) return;
    document.getElementById('chatCallReactBar')?.classList.add('hidden');
    closeDeviceMenu();
  });
  el.querySelector('#chatCallRouteBtn')?.addEventListener('click', () => {
    void switchAudioRoute(audioRoute === 'speaker' ? 'headset' : 'speaker');
  });
  el.querySelector('#chatCallHearBtn')?.addEventListener('click', () => { void enableCallSound(); });
  el.querySelector('#chatCallModeBtn')?.addEventListener('click', () => {
    void setCallMode(activeMode === 'video' ? 'audio' : 'video');
  });
  el.querySelector('#chatCallCamBtn')?.addEventListener('click', () => { void toggleCamera(); });
  el.querySelector('#chatCallShareBtn')?.addEventListener('click', () => { void toggleScreenShare(); });
  el.querySelector('#chatCallHandBtn')?.addEventListener('click', () => { void toggleHand(); });
  el.querySelector('#chatCallReactBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    document.getElementById('chatCallReactBar')?.classList.toggle('hidden');
  });
  el.querySelector('#chatCallReactBar')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-react]');
    if (!btn) return;
    event.stopPropagation();
    void sendReaction(btn.dataset.react || '');
    document.getElementById('chatCallReactBar')?.classList.add('hidden');
  });
  el.querySelector('#chatCallRemoteGrid')?.addEventListener('click', (event) => {
    if (event.target.closest('button') || callMinimized) return;
    const tile = event.target.closest('.chat-call-tile--remote');
    if (!tile?.dataset.identity) return;
    const next = !tile.classList.contains('is-pinned');
    el.querySelectorAll('.chat-call-tile.is-pinned').forEach((node) => node.classList.remove('is-pinned'));
    tile.classList.toggle('is-pinned', next);
    layoutStage();
  });
  el.querySelector('#chatCallMuteBtn')?.addEventListener('click', () => { void toggleMute(); });
  el.querySelector('#chatCallFitBtn')?.addEventListener('click', () => {
    applyVideoFit(videoFit === 'fit' ? 'fill' : 'fit');
  });
  applyVideoFit(readVideoFit());
  watchFitLayout(el);
  el.querySelector('#chatCallMicSelect')?.addEventListener('change', () => { void applySelectedMic(); });
  el.querySelector('#chatCallSpeakerSelect')?.addEventListener('change', () => { void applySelectedSpeaker(); });
  el.querySelector('#chatCallCamSelect')?.addEventListener('change', () => { void applySelectedCamera(); });
  const picture = el.querySelector('#chatCallPicture');
  if (picture) {
    picture.value = pictureChoice();
    picture.addEventListener('change', () => { void applyPictureChoice(picture.value); });
  }
  paintPictureHint();
  const noise = el.querySelector('#chatCallNoise');
  if (noise) {
    noise.value = noiseChoice();
    noise.addEventListener('change', () => {
      rememberNoise(noise.value);
      void applyCallEffects();
    });
  }
  const background = el.querySelector('#chatCallBackground');
  if (background) {
    background.value = backgroundChoice();
    background.addEventListener('change', () => {
      rememberBackground(background.value);
      paintFxControls();
      void applyCallEffects();
    });
  }
  el.querySelector('#chatCallBgFile')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (customBgUrl) URL.revokeObjectURL(customBgUrl);
    customBgUrl = URL.createObjectURL(file);
    rememberBackground('custom');
    paintFxControls();
    void applyCallEffects();
  });
  paintFxControls();
  return el;
}

function closeDeviceMenu() {
  document.getElementById('chatCallDeviceMenu')?.classList.add('hidden');
}

function toggleDeviceMenu() {
  const menu = document.getElementById('chatCallDeviceMenu');
  if (!menu) return;
  const open = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !open);
  if (open) void refreshDeviceSelectors();
}

function canMinimizeCall() {
  return Boolean(room || phase === 'outgoing' || phase === 'joining' || phase === 'live');
}

function renderCallStatus() {
  const el = document.getElementById('chatCallStatus');
  if (!el) return;
  if (!callMinimized) {
    el.textContent = rawCallStatus;
    return;
  }
  const peer = otherLabel();
  if (rawCallStatus === 'Video call') el.textContent = `Video · ${peer}`;
  else if (rawCallStatus === 'Voice call') el.textContent = `Voice · ${peer}`;
  else el.textContent = `${rawCallStatus || 'On a call'} · ${peer}`;
}

function closeNativePictureInPicture() {
  const open = document.pictureInPictureElement;
  if (open && typeof document.exitPictureInPicture === 'function') {
    document.exitPictureInPicture().catch(() => {});
  }
  try { globalThis.documentPictureInPicture?.window?.close(); } catch { /* already closed */ }
}

function lockCallVideo(node) {
  if (!node) return;
  node.disablePictureInPicture = true;
  node.setAttribute('disablepictureinpicture', '');
  node.setAttribute('playsinline', '');
  node.controls = false;
}

function clearFittedVideoSizes(overlay) {
  overlay?.querySelectorAll('video').forEach((node) => {
    node.style.removeProperty('--call-vw');
    node.style.removeProperty('--call-vh');
  });
}

function syncMiniTiles(overlay) {
  if (!overlay) return;
  const grid = overlay.querySelector('#chatCallRemoteGrid');
  const tiles = grid ? [...grid.querySelectorAll(':scope > .chat-call-tile--remote')] : [];
  const withVideo = (tile) => tile.classList.contains('has-video');
  const primary = tiles.find((tile) => tile.dataset.source === 'screen_share' && withVideo(tile))
    || tiles.find((tile) => tile.classList.contains('is-pinned') && withVideo(tile))
    || tiles.find((tile) => withVideo(tile))
    || null;
  const localVideo = overlay.querySelector('#chatCallLocalTile')?.classList.contains('has-video');
  const selfOnly = !primary && Boolean(localVideo);
  tiles.forEach((tile) => {
    const show = !selfOnly && (primary ? tile === primary : tile === tiles[0]);
    tile.classList.toggle('is-mini-primary', show);
  });
  overlay.classList.toggle('is-self-only', selfOnly);
}

function updateMinimizedState() {
  const overlay = document.getElementById('chatCallOverlay');
  if (!overlay) return;
  if (!callMinimized) {
    overlay.classList.remove('is-minimized', 'is-video-mini', 'is-audio-mini', 'is-live', 'is-dragging', 'is-self-only');
    overlay.querySelectorAll('.is-mini-primary').forEach((tile) => tile.classList.remove('is-mini-primary'));
    overlay.style.removeProperty('left');
    overlay.style.removeProperty('top');
    renderCallStatus();
    return;
  }
  const video = hasVisual();
  overlay.classList.add('is-minimized');
  overlay.classList.toggle('is-video-mini', video);
  overlay.classList.toggle('is-audio-mini', !video);
  if (video) syncMiniTiles(overlay);
  else overlay.classList.remove('is-self-only');
  const live = Boolean(
    document.getElementById('chatCallLocalTile')?.classList.contains('is-speaking')
    || document.querySelector('#chatCallRemoteGrid .chat-call-tile.is-speaking'),
  );
  overlay.classList.toggle('is-live', live);
  renderCallStatus();
}

function setCallMinimized(minimized) {
  const overlay = ensureOverlay();
  if (!canMinimizeCall() && minimized) {
    callMinimized = false;
    updateMinimizedState();
    return;
  }
  callMinimized = Boolean(minimized && canMinimizeCall());
  closeDeviceMenu();
  overlay.classList.remove('hidden');
  updateMinimizedState();
  if (callMinimized) {
    closeNativePictureInPicture();
    overlay.querySelectorAll('video').forEach(lockCallVideo);
    clearFittedVideoSizes(overlay);
    placeMinimizedOverlay(overlay);
    requestAnimationFrame(() => {
      if (!callMinimized) return;
      placeMinimizedOverlay(overlay);
    });
  } else {
    requestAnimationFrame(() => {
      overlay.querySelectorAll('video').forEach(layoutFittedVideo);
    });
  }
}

function bindIncomingClick(root) {
  root.querySelector('[data-call-accept]')?.addEventListener('click', () => {
    const permission = beginMediaPermission(incoming?.mode === 'video' ? 'video' : 'audio');
    unlockCallAudio();
    acceptIncoming(permission).catch((err) => reportCallError(err));
  });
  root.querySelector('[data-call-reject]')?.addEventListener('click', () => { void declineIncoming(); });
}

function ensureIncomingBar() {
  let el = document.getElementById('chatCallIncoming');
  if (el?.dataset.version === '4') return el;
  el?.remove();
  el = document.createElement('div');
  el.id = 'chatCallIncoming';
  el.dataset.version = '4';
  el.className = 'chat-call-incoming hidden';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.innerHTML = `
    <div class="chat-call-modal-card">
      <div class="chat-call-modal-icon" aria-hidden="true">📞</div>
      <p id="chatCallIncomingText" class="chat-call-incoming-text"></p>
      <div class="chat-call-modal-actions">
        ${answerCtrlButtons()}
      </div>
    </div>`;
  document.body.appendChild(el);
  bindIncomingClick(el);
  return el;
}

function ensureChatPopup() {
  let el = document.getElementById('chatCallInChat');
  if (el?.dataset.version === '2') return el;
  el?.remove();
  el = document.createElement('div');
  el.id = 'chatCallInChat';
  el.dataset.version = '2';
  el.className = 'chat-call-inchat hidden';
  el.innerHTML = `
    <p id="chatCallInChatText"></p>
    <div>
      ${answerCtrlButtons()}
    </div>`;
  const thread = document.querySelector('.chat-thread-panel');
  if (thread) thread.insertBefore(el, thread.firstChild);
  else document.body.appendChild(el);
  bindIncomingClick(el);
  return el;
}

function ensurePageBar() {
  let el = document.getElementById('chatCallPageBar');
  if (el?.dataset.version === '2') return el;
  el?.remove();
  el = document.createElement('div');
  el.id = 'chatCallPageBar';
  el.dataset.version = '2';
  el.className = 'chat-call-pagebar hidden';
  el.innerHTML = `
    <p id="chatCallPageBarText"></p>
    <div>
      ${answerCtrlButtons()}
    </div>`;
  document.body.appendChild(el);
  bindIncomingClick(el);
  return el;
}

function primeAudio() {
  try {
    if (!ringAudioCtx) ringAudioCtx = new AudioContext();
    if (ringAudioCtx.state === 'suspended') void ringAudioCtx.resume();
  } catch { /* autoplay */ }
}

function isPhone() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function ensureSpeakerElement() {
  let el = document.getElementById('chatCallSpeakerSink');
  if (el) return el;
  el = document.createElement('audio');
  el.id = 'chatCallSpeakerSink';
  el.className = 'chat-call-remote-audio';
  el.autoplay = true;
  el.playsInline = true;
  el.setAttribute('playsinline', '');
  el.volume = 1;
  el.style.cssText = 'position:fixed;left:0;bottom:0;width:8px;height:8px;opacity:0.02;pointer-events:none';
  document.body.appendChild(el);
  return el;
}

function routeFromLabel(label) {
  const text = String(label || '').toLowerCase();
  if (/speaker|loud/.test(text)) return 'speaker';
  if (/headset|headphone|earpiece|ear piece|bluetooth|airpod|buds|handset|\bphone\b/.test(text)) return 'headset';
  return '';
}

async function sinkForRoute(speaker) {
  if (!navigator.mediaDevices?.enumerateDevices) return '';
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const match = devices.find((device) => (
      device.kind === 'audiooutput'
      && device.deviceId
      && routeFromLabel(device.label) === (speaker ? 'speaker' : 'headset')
    ));
    return match?.deviceId || '';
  } catch {
    return '';
  }
}

async function switchAudioRoute(route) {
  applyAudioRoute(route, { toast: true });
  const id = await sinkForRoute(route === 'speaker');
  if (!id) return;
  savePreferredDevice('audiooutput', id);
  const sel = document.getElementById('chatCallSpeakerSelect');
  if (sel && [...sel.options].some((opt) => opt.value === id)) sel.value = id;
  if (room) await room.switchActiveDevice('audiooutput', id).catch(() => {});
  await applySpeakerToAttachedAudio(id);
  pushHardwareRoute(route === 'speaker');
}

function clearRouteTimers() {
  routeTimers.forEach((timer) => clearTimeout(timer));
  routeTimers = [];
}

function paintRouteButton() {
  const btn = document.getElementById('chatCallRouteBtn');
  if (!btn) return;
  const speaker = audioRoute === 'speaker';
  btn.setAttribute('aria-pressed', speaker ? 'true' : 'false');
  btn.setAttribute('aria-label', speaker ? 'Speaker' : 'Headset');
  paintCallCtrl(btn, speaker ? 'Speaker' : 'Headset', speaker ? SPEAKER_ICON : HEADSET_ICON);
}

function showRouteToast(text) {
  const host = document.getElementById('chatCallOverlay') || document.body;
  let el = document.getElementById('chatCallRouteToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'chatCallRouteToast';
    el.className = 'chat-call-route-toast';
    el.setAttribute('role', 'status');
    host.appendChild(el);
  } else if (el.parentElement !== host) {
    host.appendChild(el);
  }
  el.textContent = text;
  el.classList.remove('is-on');
  void el.offsetWidth;
  el.classList.add('is-on');
  clearTimeout(routeToastTimer);
  routeToastTimer = setTimeout(() => el.classList.remove('is-on'), 1500);
}

function pushHardwareRoute(speaker) {
  try {
    if (!navigator.audioSession) return;
    // Desktop outputs are named "Speakers". Playback mode drops the microphone.
    navigator.audioSession.type = isPhone() && speaker ? 'playback' : 'play-and-record';
  } catch { /* unsupported */ }
  try {
    if (isPhone()) globalThis.AndroidHost?.setSpeakerphone?.(speaker);
  } catch { /* host missing */ }
}

function applyAudioRoute(route, opts = {}) {
  audioRoute = route === 'speaker' ? 'speaker' : 'headset';
  const generation = ++routeGen;
  const speaker = audioRoute === 'speaker';
  const run = () => {
    if (generation !== routeGen) return;
    pushHardwareRoute(speaker);
  };
  run();
  clearRouteTimers();
  routeTimers.push(setTimeout(run, 350));
  routeTimers.push(setTimeout(run, 1100));
  paintRouteButton();
  if (opts.toast) showRouteToast(speaker ? 'Speaker' : 'Headset');
}

function preferLoudspeaker() {
  applyAudioRoute(audioRoute);
}

function unlockCallAudio() {
  primeAudio();
  preferLoudspeaker();
  const el = ensureSpeakerElement();
  el.muted = false;
  el.volume = 1;
  if (!el.srcObject) {
    el.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
    void el.play().catch(() => {});
  }
  try {
    if (!speakerCtx) speakerCtx = new AudioContext();
    if (speakerCtx.state === 'suspended') void speakerCtx.resume();
  } catch { /* autoplay */ }
}

async function resumeRemoteAudio() {
  try {
    await room?.startAudio();
  } catch { /* needs a tap */ }
  document.querySelectorAll('audio.chat-call-remote-audio').forEach((el) => {
    el.muted = false;
    el.volume = 1;
    void el.play?.().catch(() => {});
  });
  document.querySelectorAll('#chatCallOverlay video').forEach((node) => {
    void node.play?.().catch(() => {});
  });
  syncHearButton();
}

async function enableCallSound() {
  unlockCallAudio();
  await resumeRemoteAudio();
}

function syncHearButton() {
  const btn = document.getElementById('chatCallHearBtn');
  if (!btn) return;
  const blocked = Boolean(room) && (room.canPlaybackAudio === false || room.canPlaybackVideo === false);
  btn.classList.toggle('hidden', !blocked);
}

function hasVisual() {
  if (activeMode === 'video') return true;
  if (room?.localParticipant?.isScreenShareEnabled) return true;
  return Boolean(document.querySelector('#chatCallRemoteGrid video, #chatCallLocalTile video'));
}

function playBeep(freq, when, duration, volume) {
  if (!ringAudioCtx) return;
  const osc = ringAudioCtx.createOscillator();
  const gain = ringAudioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(volume, when);
  gain.gain.exponentialRampToValueAtTime(0.001, when + duration);
  osc.connect(gain);
  gain.connect(ringAudioCtx.destination);
  osc.start(when);
  osc.stop(when + duration);
}

function startRing(kind) {
  stopRing();
  primeAudio();
  const ringback = kind === 'ringback';
  try {
    if (!ringback) navigator.vibrate?.([280, 120, 280, 120, 280]);
  } catch { /* unsupported */ }
  document.getElementById('chatCallIncoming')?.classList.toggle('chat-call-incoming--ringing', !ringback);
  const burst = () => {
    if (!ringAudioCtx) return;
    const t = ringAudioCtx.currentTime;
    if (ringback) {
      playBeep(440, t, 0.35, 0.22);
      playBeep(480, t, 0.35, 0.16);
      playBeep(440, t + 0.45, 0.35, 0.22);
      playBeep(480, t + 0.45, 0.35, 0.16);
    } else {
      playBeep(520, t, 0.18, 0.2);
    }
  };
  burst();
  ringTimer = setInterval(burst, ringback ? 2800 : 850);
}

function stopRing() {
  clearInterval(ringTimer);
  ringTimer = null;
  document.getElementById('chatCallIncoming')?.classList.remove('chat-call-incoming--ringing');
}

function clearBusyTimer() {
  clearTimeout(busyTimer);
  busyTimer = null;
  waitingForAnswer = false;
}

function clearRemoteDropTimer() {
  clearTimeout(remoteDropTimer);
  remoteDropTimer = null;
}

function scheduleRemoteDropCheck() {
  clearRemoteDropTimer();
  remoteDropTimer = setTimeout(() => {
    remoteDropTimer = null;
    const live = room;
    if (waitingForAnswer || !live?.remoteParticipants) return;
    if (live.remoteParticipants.size === 0) void endLocal('Call ended', false);
  }, 3000);
}

function notifyAndroidCall(active, mode) {
  try {
    const host = globalThis.AndroidHost;
    if (host && typeof host.setInVideoCall === 'function') host.setInVideoCall(Boolean(active));
  } catch { /* host missing */ }
  if (active) {
    applyAudioRoute(mode === 'video' ? 'speaker' : 'headset');
    return;
  }
  clearRouteTimers();
  routeGen += 1;
  pushHardwareRoute(false);
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'auto';
  } catch { /* unsupported */ }
}

function markAnswered() {
  if (phase !== 'outgoing' && !waitingForAnswer) return;
  phase = 'live';
  clearBusyTimer();
  stopRing();
  setStatus(activeMode === 'video' ? 'Video call' : 'Voice call');
  paintSpeaking();
}

function signalCall(type, convId, id, extra) {
  if (!convId) return;
  const ending = id || callId || '';
  ctx.sendWs?.({ type, conversation_id: convId, call_id: ending, ...(extra || {}) });
  try { globalThis.AndroidHost?.signalCall?.(type, convId, ending); } catch { /* ignore */ }
}

function paintModeButtons(video) {
  document.getElementById('chatCallCamBtn')?.classList.toggle('hidden', !video);
  const modeBtn = document.getElementById('chatCallModeBtn');
  if (modeBtn) {
    const label = video ? 'Voice' : 'Video';
    paintCallCtrl(modeBtn, label, video ? PHONE_ICON : VIDEO_MODE_ICON);
    modeBtn.setAttribute('aria-label', label);
  }
  const camBtn = document.getElementById('chatCallCamBtn');
  if (!camBtn || !video) return;
  const on = Boolean(room?.localParticipant?.isCameraEnabled);
  paintCallCtrl(camBtn, 'Camera', on ? CAM_ICON : CAM_OFF_ICON);
  camBtn.setAttribute('aria-label', on ? 'Camera off' : 'Camera on');
}

function syncCallModeUi() {
  const video = activeMode === 'video';
  paintModeButtons(video);
  if (!waitingForAnswer && !reconnecting) setStatus(video ? 'Video call' : 'Voice call');
  syncShareButton();
  syncHandButton();
  if (callMinimized) {
    updateMinimizedState();
    const overlay = document.getElementById('chatCallOverlay');
    if (overlay) placeMinimizedOverlay(overlay);
  }
  try { globalThis.AndroidHost?.setInVideoCall?.(video); } catch { /* host missing */ }
}

function clearLocalVideo() {
  const tile = document.getElementById('chatCallLocalTile');
  tile?.querySelectorAll('video').forEach((node) => node.remove());
  tile?.classList.remove('has-video');
}

let modeSwitching = false;
let videoProfile = null;

function videoLinkIsTight() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!conn) return false;
  if (conn.saveData) return true;
  if (String(conn.type || '') === 'cellular') return true;
  const effective = String(conn.effectiveType || '');
  return effective === 'slow-2g' || effective === '2g' || effective === '3g';
}

const PICTURE_KEY = 'aird.call.picture';
const NOISE_KEY = 'aird.call.noise';
const BACKGROUND_KEY = 'aird.call.background';
const BACKGROUND_IMAGES = {
  slate: '/static/img/call-bg/slate.png',
  sand: '/static/img/call-bg/sand.png',
  forest: '/static/img/call-bg/forest.png',
};
const MEDIAPIPE_ASSETS = {
  tasksVisionFileSet: '/static/js/vendor/mediapipe/wasm',
  modelAssetPath: '/static/js/vendor/mediapipe/selfie_segmenter.tflite',
};

function pictureChoice() {
  try {
    const saved = localStorage.getItem(PICTURE_KEY);
    if (saved === 'saver' || saved === 'clear' || saved === 'sharp') return saved;
  } catch { /* private mode */ }
  return 'auto';
}

function preferredVideoCodec() {
  const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs || [];
  const has = (name) => caps.some((item) => String(item.mimeType || '').toLowerCase() === `video/${name}`);
  // AV1/VP9 SVC can leave a black tile on the other browser when layers stall.
  if (has('h264')) return 'h264';
  if (has('vp8')) return 'vp8';
  if (has('vp9')) return 'vp9';
  return 'av1';
}

const RUNGS = [
  { height: 720, fps: 24, bitrate: 1100000 },
  { height: 540, fps: 18, bitrate: 600000 },
  { height: 360, fps: 15, bitrate: 320000 },
  { height: 270, fps: 12, bitrate: 180000 },
  { height: 180, fps: 8, bitrate: 90000 },
];

let previewTracks = [];
let raisedHands = new Set();
let reconnecting = false;
let customBgUrl = '';
let noiseFilter = null;
let backgroundFx = null;
let krispPackage = null;
let trackFxPackage = null;
let fxChain = Promise.resolve();
let fxGeneration = 0;
let fxTimer = 0;

function captureCeiling() {
  const phone = globalThis.matchMedia('(max-width: 1023px)').matches;
  return phone ? { width: 960, height: 540 } : { width: 1280, height: 720 };
}

function rungForHeight(height) {
  let index = 0;
  let gap = Infinity;
  RUNGS.forEach((rung, i) => {
    const diff = Math.abs(rung.height - height);
    if (diff < gap) {
      gap = diff;
      index = i;
    }
  });
  const ceiling = captureCeiling().height;
  while (RUNGS[index].height > ceiling && index < RUNGS.length - 1) index += 1;
  return index;
}

function startRungIndex() {
  if (videoLinkIsTight()) return rungForHeight(270);
  if (globalThis.matchMedia('(max-width: 1023px)').matches) return rungForHeight(360);
  return rungForHeight(720);
}

function videoCallProfile() {
  const codec = preferredVideoCodec();
  const choice = pictureChoice();
  if (choice === 'saver') {
    return { width: 640, height: 360, maxBitrate: 280000, maxFramerate: 12, degradation: 'maintain-framerate', codec };
  }
  if (choice === 'clear') {
    return { width: 960, height: 540, maxBitrate: 700000, maxFramerate: 20, degradation: 'balanced', codec };
  }
  if (choice === 'sharp') {
    return { width: 1280, height: 720, maxBitrate: 1500000, maxFramerate: 24, degradation: 'balanced', codec };
  }
  const ceiling = captureCeiling();
  const rung = RUNGS[startRungIndex()];
  return {
    width: ceiling.width,
    height: ceiling.height,
    maxBitrate: rung.bitrate,
    maxFramerate: rung.fps,
    scale: Math.max(1, ceiling.height / rung.height),
    degradation: rung.height <= 360 ? 'maintain-framerate' : 'balanced',
    codec,
    showHeight: rung.height,
  };
}

function activeVideoProfile() {
  videoProfile = videoCallProfile();
  return videoProfile;
}

function shownProfile() {
  const profile = videoCallProfile();
  if (pictureChoice() !== 'auto') return profile;
  const rung = RUNGS[startRungIndex()];
  return { ...profile, showHeight: rung.height, maxBitrate: rung.bitrate, maxFramerate: rung.fps };
}

function pictureHint(profile) {
  const kbps = Math.round(profile.maxBitrate / 1000);
  const layers = profile.codec === 'vp9' || profile.codec === 'av1' ? 'SVC' : 'Simulcast';
  return `${profile.showHeight || profile.height}p · ${profile.maxFramerate} fps · ${String(profile.codec).toUpperCase()} · ${layers} · ${kbps} kbps`;
}

function paintPictureHint() {
  const hint = document.getElementById('chatCallPictureHint');
  if (hint) hint.textContent = pictureHint(shownProfile());
}

function captureIsPortrait() {
  try {
    return globalThis.matchMedia('(orientation: portrait)').matches;
  } catch {
    return globalThis.innerHeight > globalThis.innerWidth;
  }
}

function videoCaptureOptions(profile, cameraId) {
  let width = profile.width;
  let height = profile.height;
  // Phone PWAs in portrait still request landscape unless we swap.
  if ((isPhone() || globalThis.matchMedia('(max-width: 1023px)').matches) && captureIsPortrait() && width > height) {
    width = profile.height;
    height = profile.width;
  }
  return {
    resolution: { width, height, frameRate: profile.maxFramerate },
    ...(cameraId ? { deviceId: cameraId } : {}),
    ...(!cameraId && isPhone() ? { facingMode: 'user' } : {}),
  };
}

function syncLocalSelfAspect(node) {
  const tile = document.getElementById('chatCallLocalTile');
  if (!tile || tile.classList.contains('is-pip-collapsed')) return;
  const vw = node?.videoWidth || 0;
  const vh = node?.videoHeight || 0;
  if (vw > 0 && vh > 0) {
    const next = `${vw} / ${vh}`;
    if (tile.style.aspectRatio !== next) tile.style.aspectRatio = next;
    const portrait = vh > vw;
    tile.style.width = portrait ? 'min(34vw, 9.75rem)' : '';
    return;
  }
  if (captureIsPortrait() && (isPhone() || globalThis.matchMedia('(max-width: 1023px)').matches)) {
    tile.style.aspectRatio = '9 / 16';
    tile.style.width = 'min(34vw, 9.75rem)';
  }
}

function videoPublishOptions(profile) {
  const encoding = {
    maxBitrate: profile.maxBitrate,
    maxFramerate: profile.maxFramerate,
  };
  const codec = profile.codec || 'vp8';
  const svc = codec === 'vp9' || codec === 'av1';
  return {
    simulcast: !svc,
    videoCodec: codec,
    ...(svc ? { scalabilityMode: 'L3T3_KEY' } : {}),
    backupCodec: { codec: codec === 'h264' ? 'vp8' : 'h264' },
    degradationPreference: profile.degradation || 'balanced',
    videoEncoding: encoding,
  };
}

function markCameraMotion(live) {
  live?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    const track = pub.track?.mediaStreamTrack;
    if (track) track.contentHint = 'motion';
  });
}

async function publishCamera(live, profile) {
  const cameraId = document.getElementById('chatCallCamSelect')?.value || preferredDeviceId('videoinput');
  const capture = videoCaptureOptions(profile, cameraId);
  const publish = videoPublishOptions(profile);
  const fallback = videoPublishOptions({ ...profile, codec: 'vp8' });
  try {
    await live.localParticipant.setCameraEnabled(true, capture, publish);
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') throw err;
    try {
      await live.localParticipant.setCameraEnabled(true, capture, fallback);
    } catch (err2) {
      if (!cameraId) throw err2;
      await live.localParticipant.setCameraEnabled(true, videoCaptureOptions(profile), fallback);
    }
  }
  markCameraMotion(live);
  live.localParticipant.videoTrackPublications.forEach((pub) => {
    if (pub.source === 'screen_share') return;
    if (pub.track) attachVideoTrack(pub.track, live.localParticipant);
  });
}

async function unpublishCamera(live) {
  const tracks = [];
  live?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    if (pub.source === 'camera' && pub.track) tracks.push(pub.track);
  });
  for (const track of tracks) {
    await live.localParticipant.unpublishTrack(track);
  }
}

async function applyPictureChoice(choice) {
  const next = choice === 'saver' || choice === 'clear' || choice === 'sharp' ? choice : 'auto';
  try { localStorage.setItem(PICTURE_KEY, next); } catch { /* ignore */ }
  const profile = activeVideoProfile();
  paintPictureHint();
  const live = room;
  if (!live?.localParticipant?.isCameraEnabled) return;
  try {
    await unpublishCamera(live);
    clearLocalVideo();
    await publishCamera(live, profile);
    scheduleCallEffects();
  } catch (err) {
    setStatus(deviceErrorText(err));
  }
}

async function setCallMode(mode) {
  const live = room;
  if (!live?.localParticipant || modeSwitching) return;
  if (phase !== 'live' && phase !== 'outgoing' && phase !== 'joining') return;
  const next = mode === 'video' ? 'video' : 'audio';
  if (next === activeMode) return;
  modeSwitching = true;
  try {
    if (next === 'video') {
      await publishCamera(live, activeVideoProfile());
      scheduleCallEffects();
      if (audioRoute !== 'speaker') applyAudioRoute('speaker', { toast: true });
    } else {
      await live.localParticipant.setCameraEnabled(false);
      clearLocalVideo();
    }
  } catch (err) {
    setStatus(deviceErrorText(err));
    return;
  } finally {
    modeSwitching = false;
  }
  activeMode = next;
  syncCallModeUi();
  if (activeCallConvId) signalCall('call_mode', activeCallConvId, callId, { mode: next });
}

function applyRemoteCallMode(mode) {
  const next = mode === 'video' ? 'video' : 'audio';
  if (next === activeMode) {
    syncCallModeUi();
    return;
  }
  activeMode = next;
  if (next === 'audio') {
    const live = room;
    if (live?.localParticipant?.isCameraEnabled) {
      void live.localParticipant.setCameraEnabled(false);
    }
    clearLocalVideo();
    clearRemotePictures();
  } else {
    bindRemoteVideo(room);
    if (audioRoute !== 'speaker') applyAudioRoute('speaker', { toast: true });
  }
  syncCallModeUi();
}

function sameCall(data) {
  const conv = String(data?.conversation_id || '');
  if (!conv) return false;
  if (activeCallConvId && conv !== activeCallConvId && incoming?.conversation_id !== conv) return false;
  if (data.call_id && callId && data.call_id !== callId) return false;
  return phase !== 'idle' || Boolean(incoming);
}

function endsThisCall(data) {
  if (data?.call_id && callId && data.call_id !== callId) return false;
  if (sameCall(data) || endsActiveCall(data)) return true;
  if (!endedCall || Date.now() > endedCall.until) return false;
  const conv = String(data?.conversation_id || '');
  if (endedCall.conv && conv && conv !== endedCall.conv) return false;
  if (data?.call_id && endedCall.id && data.call_id !== endedCall.id) return false;
  return true;
}

async function dropAsBusy() {
  if (phase !== 'outgoing') return;
  await endLocal('No answer', true);
}

function setVoiceVizActive() {}

function identityBase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw.split(':')[0].trim();
}

function threadPeerName() {
  if (activeCallConvId && ctx?.getConvPeerName) {
    const named = String(ctx.getConvPeerName(activeCallConvId) || '').trim();
    if (named) return named;
  }
  const title = document.querySelector('.chat-thread-title, .chat-dock-peer-title');
  return (title?.textContent || '').replace('🔒', '').trim();
}

function otherLabel() {
  const me = identityBase(meName());
  const titled = threadPeerName();
  const titledOk = titled && identityBase(titled) !== me ? titled : '';
  if (room) {
    for (const remote of room.remoteParticipants.values()) {
      const raw = String(remote?.name || '').trim() || String(remote?.identity || '').trim();
      const base = identityBase(raw);
      if (!base || base === me) continue;
      return base;
    }
  }
  if (incoming?.from) {
    const from = String(incoming.from).trim();
    if (from && identityBase(from) !== me) return from;
  }
  return titledOk || 'Other';
}

function setTileName(tile, name) {
  if (!tile) return;
  tile.querySelectorAll('.chat-call-face-name, .chat-call-caption-name').forEach((el) => {
    el.textContent = name;
  });
}

function paintPeopleNames() {
  setTileName(document.getElementById('chatCallLocalTile'), 'You');
  const remotes = room ? [...room.remoteParticipants.values()] : [];
  if (!remotes.length) setTileName(document.getElementById('chatCallRemoteTile'), otherLabel());
  remotes.forEach((participant) => {
    const name = participant.name || identityBase(participant.identity) || 'Guest';
    document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
      if (tile.dataset.identity !== participant.identity) return;
      setTileName(tile, tile.dataset.source === 'screen_share' ? `${name} · screen` : name);
    });
  });
  if (callMinimized) renderCallStatus();
}

function participantMuted(participant) {
  if (!participant) return false;
  if (participant.isMicrophoneEnabled === false) return true;
  let muted = false;
  participant.audioTrackPublications?.forEach((pub) => {
    if (pub.isMuted) muted = true;
  });
  return muted;
}

function paintSpeaking() {
  const live = room;
  const local = live?.localParticipant;
  const speaking = (participant) => Boolean(
    participant && !participantMuted(participant) && (participant.isSpeaking || (participant.audioLevel || 0) > 0.04),
  );
  document.getElementById('chatCallLocalTile')?.classList.toggle('is-speaking', speaking(local));
  document.getElementById('chatCallLocalTile')?.classList.toggle('is-muted', participantMuted(local));
  const remotes = live ? [...live.remoteParticipants.values()] : [];
  remotes.forEach((participant) => {
    const tile = ensureStageTile(participant, 'camera');
    tile?.classList.toggle('is-speaking', speaking(participant));
    tile?.classList.toggle('is-muted', participantMuted(participant));
  });
  paintHands();
}

function paintLevel() {}

function stopMeters() {
  cancelAnimationFrame(meterRaf);
  meterRaf = 0;
  meters = { local: null, remote: null };
  if (meterCtx) {
    void meterCtx.close().catch(() => {});
    meterCtx = null;
  }
  paintSpeaking();
}

function paintMeters() {
  paintPeopleNames();
  paintSpeaking();
  if (callMinimized) updateMinimizedState();
  meterRaf = requestAnimationFrame(paintMeters);
}

function deviceStorageKey(kind) {
  if (kind === 'audioinput') return 'aird-call-mic';
  if (kind === 'videoinput') return 'aird-call-camera';
  return 'aird-call-speaker';
}

function preferredDeviceId(kind) {
  try {
    return localStorage.getItem(deviceStorageKey(kind)) || '';
  } catch {
    return '';
  }
}

function savePreferredDevice(kind, deviceId) {
  try {
    if (deviceId) localStorage.setItem(deviceStorageKey(kind), deviceId);
  } catch { /* ignore */ }
}

async function applySpeakerToAttachedAudio(deviceId) {
  const id = deviceId || preferredDeviceId('audiooutput');
  if (!id) return;
  document.querySelectorAll('audio').forEach((el) => {
    if (typeof el.setSinkId !== 'function') return;
    void el.setSinkId(id).catch(() => {});
  });
}

function attachRemoteAudio(track, participant) {
  if (!track || track.kind !== 'audio') return;
  preferLoudspeaker();
  const sid = String(track.sid || track.mediaStreamTrack?.id || 'audio').replace(/[^a-zA-Z0-9_-]/g, '_');
  const who = String(participant?.sid || participant?.identity || 'remote').replace(/[^a-zA-Z0-9_-]/g, '_');
  const id = `chatCallAudio-${who}-${sid}`;
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('audio');
    el.id = id;
    el.className = 'chat-call-remote-audio';
    el.autoplay = true;
    document.body.appendChild(el);
  }
  track.attach(el);
  el.muted = false;
  el.volume = 1;
  el.playsInline = true;
  void el.play().catch(() => { syncHearButton(); });
  void resumeRemoteAudio();
}

function clearRemoteAudio() {
  const sink = document.getElementById('chatCallSpeakerSink');
  if (sink) {
    sink.pause();
    sink.srcObject = null;
    sink.removeAttribute('src');
  }
  document.querySelectorAll('audio.chat-call-remote-audio').forEach((el) => {
    if (el.id === 'chatCallSpeakerSink') return;
    el.pause();
    el.remove();
  });
}

async function refreshDeviceSelectors() {
  const micSel = document.getElementById('chatCallMicSelect');
  const spkSel = document.getElementById('chatCallSpeakerSelect');
  const camSel = document.getElementById('chatCallCamSelect');
  if (!micSel || !navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const emptyLabel = {
    audioinput: 'No microphone found',
    audiooutput: 'System speaker',
    videoinput: 'No camera found',
  };
  const fallback = {
    audioinput: 'Microphone',
    audiooutput: 'Speaker',
    videoinput: 'Camera',
  };
  const fill = (sel, kind, stored) => {
    if (!sel) return;
    const list = devices.filter((d) => d.kind === kind && d.deviceId);
    const prev = sel.value || stored;
    sel.replaceChildren();
    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = emptyLabel[kind];
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    list.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `${fallback[kind]} ${i + 1}`;
      sel.appendChild(opt);
    });
    const pick = list.some((d) => d.deviceId === prev) ? prev : list[0].deviceId;
    sel.value = pick;
  };
  fill(micSel, 'audioinput', preferredDeviceId('audioinput'));
  fill(spkSel, 'audiooutput', preferredDeviceId('audiooutput'));
  fill(camSel, 'videoinput', preferredDeviceId('videoinput'));
}

async function applySelectedMic() {
  const sel = document.getElementById('chatCallMicSelect');
  const id = sel?.value;
  if (!id || !room) return;
  savePreferredDevice('audioinput', id);
  await room.switchActiveDevice('audioinput', id);
  void applyCallEffects();
}

async function applySelectedSpeaker() {
  const sel = document.getElementById('chatCallSpeakerSelect');
  const id = sel?.value;
  const label = sel?.selectedOptions?.[0]?.textContent || '';
  const route = routeFromLabel(label) || (audioRoute === 'speaker' ? 'headset' : 'speaker');
  if (id && room) {
    savePreferredDevice('audiooutput', id);
    await room.switchActiveDevice('audiooutput', id).catch(() => {});
    await applySpeakerToAttachedAudio(id);
  }
  applyAudioRoute(route, { toast: true });
}

async function applySelectedCamera() {
  const sel = document.getElementById('chatCallCamSelect');
  const id = sel?.value;
  if (!id || !room) return;
  savePreferredDevice('videoinput', id);
  await room.switchActiveDevice('videoinput', id).catch(() => {});
  void applyCallEffects();
}

async function applySavedAudioDevices() {
  const live = room;
  if (!live) return;
  await refreshDeviceSelectors();
  const micSel = document.getElementById('chatCallMicSelect');
  const spkSel = document.getElementById('chatCallSpeakerSelect');
  const camSel = document.getElementById('chatCallCamSelect');
  if (micSel?.value) {
    savePreferredDevice('audioinput', micSel.value);
    await live.switchActiveDevice('audioinput', micSel.value).catch(() => {});
  }
  applyAudioRoute(isPhone() ? audioRoute : 'headset');
  if (activeMode === 'video' && camSel?.value) {
    savePreferredDevice('videoinput', camSel.value);
    await live.switchActiveDevice('videoinput', camSel.value).catch(() => {});
  }
}

function attachExistingRemoteAudio(liveRoom) {
  liveRoom?.remoteParticipants?.forEach((participant) => {
    participant.audioTrackPublications.forEach((pub) => {
      if (pub.track) attachRemoteAudio(pub.track, participant);
    });
  });
}

function reportCallError(err) {
  const msg = String(err?.message || '');
  if (!msg || /disconnect|localParticipant|remoteParticipants|abort|cancel/i.test(msg)) return;
  showOverlay(true);
  setStatus(msg);
}

function deviceErrorText(err) {
  const name = String(err?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Permission blocked';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No camera or microphone found';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'Camera or microphone is in use';
  return String(err?.message || 'Camera unavailable');
}

function stopPreview() {
  const tracks = previewTracks;
  previewTracks = [];
  tracks.forEach((track) => { try { track.stop(); } catch { /* released */ } });
}

function takePreviewTracks() {
  const tracks = previewTracks;
  previewTracks = [];
  return tracks;
}

async function openPreview(mode) {
  stopPreview();
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('This browser cannot use the microphone');
  }
  ensureOverlay();
  const { createLocalTracks } = await loadLiveKit();
  const profile = activeVideoProfile();
  const wantVideo = mode === 'video';
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const video = wantVideo ? videoCaptureOptions(profile, preferredDeviceId('videoinput') || undefined) : false;
  let tracks;
  try {
    tracks = await createLocalTracks({ audio, video });
  } catch (err) {
    if (!wantVideo || !video?.deviceId) throw err;
    tracks = await createLocalTracks({ audio, video: videoCaptureOptions(profile) });
  }
  previewTracks = tracks;
  tracks.filter((track) => track.kind === 'video').forEach((track) => {
    attachVideoTrack(track, { isLocal: true });
  });
  return tracks;
}

async function ensureMediaPermission(mode) {
  return openPreview(mode);
}

function beginMediaPermission(mode) {
  return ensureMediaPermission(mode);
}

async function loadLiveKit() {
  if (livekit) return livekit;
  livekit = await import('./vendor/livekit-client.bundle.js');
  return livekit;
}

function noiseChoice() {
  try {
    const saved = localStorage.getItem(NOISE_KEY);
    if (saved === 'browser' || saved === 'krisp') return saved;
  } catch { /* private mode */ }
  return 'krisp';
}

function rememberNoise(value) {
  const next = value === 'browser' ? 'browser' : 'krisp';
  try { localStorage.setItem(NOISE_KEY, next); } catch { /* ignore */ }
  return next;
}

function backgroundChoice() {
  try {
    const saved = localStorage.getItem(BACKGROUND_KEY);
    if (saved === 'none' || saved === 'blur' || saved === 'custom' || BACKGROUND_IMAGES[saved]) return saved;
  } catch { /* private mode */ }
  return 'none';
}

function rememberBackground(value) {
  const next = value === 'blur' || value === 'custom' || BACKGROUND_IMAGES[value] ? value : 'none';
  try { localStorage.setItem(BACKGROUND_KEY, next); } catch { /* ignore */ }
  return next;
}

function paintFxControls() {
  const noise = document.getElementById('chatCallNoise');
  const background = document.getElementById('chatCallBackground');
  if (noise) noise.value = noiseChoice();
  if (background) background.value = backgroundChoice();
  document.getElementById('chatCallBgFileLabel')?.classList.toggle('hidden', backgroundChoice() !== 'custom');
}

function paintFxHint(text) {
  const hint = document.getElementById('chatCallFxHint');
  if (hint) hint.textContent = text || '';
}

function backgroundRequest(choice) {
  if (choice === 'blur') return { mode: 'background-blur', blurRadius: 10 };
  if (choice === 'custom') {
    return customBgUrl ? { mode: 'virtual-background', imagePath: customBgUrl } : null;
  }
  const imagePath = BACKGROUND_IMAGES[choice];
  if (!imagePath) return null;
  return { mode: 'virtual-background', imagePath };
}

function localEffectTrack(kind) {
  const source = kind === 'audio' ? 'microphone' : 'camera';
  const pubs = kind === 'audio'
    ? room?.localParticipant?.audioTrackPublications
    : room?.localParticipant?.videoTrackPublications;
  let found = null;
  pubs?.forEach((pub) => {
    if (pub.source === source && pub.track) found = pub.track;
  });
  if (found) return found;
  return previewTracks.find((track) => track.kind === kind) || null;
}

function loadKrisp() {
  if (!krispPackage) {
    krispPackage = import('./vendor/krisp-noise-filter.js').catch((err) => {
      krispPackage = null;
      throw err;
    });
  }
  return krispPackage;
}

function loadTrackFx() {
  if (!trackFxPackage) {
    trackFxPackage = import('./vendor/track-processors.js').catch((err) => {
      trackFxPackage = null;
      throw err;
    });
  }
  return trackFxPackage;
}

async function clearTrackProcessor(track, current) {
  if (!track || !current || track.getProcessor?.() !== current) return;
  await track.stopProcessor().catch(() => {});
}

async function dropSilentKrisp() {
  const track = localEffectTrack('audio');
  if (!track || !noiseFilter || track.getProcessor?.() !== noiseFilter) return;
  await clearTrackProcessor(track, noiseFilter);
  noiseFilter = null;
  rememberNoise('browser');
  paintFxControls();
  paintFxHint('Microphone was silent, so noise cancellation is off');
}

async function applyNoise(track) {
  if (!track) return '';
  if (noiseChoice() !== 'krisp') {
    await clearTrackProcessor(track, noiseFilter);
    noiseFilter = null;
    return '';
  }
  try {
    const mod = await loadKrisp();
    if (!mod.isKrispNoiseFilterSupported()) {
      rememberNoise('browser');
      paintFxControls();
      return 'Krisp is not supported in this browser';
    }
    if (noiseFilter && track.getProcessor?.() === noiseFilter) return '';
    const phone = globalThis.matchMedia('(max-width: 1023px)').matches;
    noiseFilter = mod.KrispNoiseFilter({ quality: phone ? 'low' : 'medium' });
    await track.setProcessor(noiseFilter);
    return '';
  } catch {
    noiseFilter = null;
    return 'Krisp unavailable';
  }
}

async function applyBackground(track) {
  if (track?.source === 'screen_share') return '';
  if (backgroundChoice() === 'custom' && !customBgUrl) {
    if (track) {
      await clearTrackProcessor(track, backgroundFx);
      backgroundFx = null;
    }
    return 'Choose a background image';
  }
  const request = backgroundRequest(backgroundChoice());
  if (!track) return '';
  if (!request) {
    await clearTrackProcessor(track, backgroundFx);
    backgroundFx = null;
    return '';
  }
  try {
    const mod = await loadTrackFx();
    if (!mod.supportsBackgroundProcessors()) {
      rememberBackground('none');
      paintFxControls();
      return 'Background effects need a newer browser';
    }
    if (backgroundFx && track.getProcessor?.() === backgroundFx) {
      await backgroundFx.switchTo(request);
      return '';
    }
    backgroundFx = mod.BackgroundProcessor({ ...request, assetPaths: MEDIAPIPE_ASSETS });
    await track.setProcessor(backgroundFx);
    return '';
  } catch {
    backgroundFx = null;
    return 'Background effect unavailable';
  }
}

function applyCallEffects() {
  if (room && room.state !== 'connected') return Promise.resolve();
  const generation = fxGeneration;
  const run = fxChain.catch(() => {}).then(async () => {
    if (generation !== fxGeneration) return;
    if (room && room.state !== 'connected') return;
    const noiseMsg = await applyNoise(localEffectTrack('audio'));
    if (generation !== fxGeneration) return;
    const bgMsg = await applyBackground(localEffectTrack('video'));
    if (generation !== fxGeneration) return;
    paintFxHint(noiseMsg || bgMsg || '');
  });
  fxChain = run.catch(() => {});
  return run;
}

function scheduleCallEffects() {
  clearTimeout(fxTimer);
  fxTimer = setTimeout(() => { void applyCallEffects(); }, 2000);
}

function setStatus(text) {
  rawCallStatus = String(text || '');
  renderCallStatus();
}

function cancelCallEndHold() {
  clearTimeout(endHoldTimer);
  endHoldTimer = 0;
  endNoteRank = 0;
  endedCall = null;
  document.getElementById('chatCallOverlay')?.classList.remove('is-ending');
}

function declineText(data) {
  const from = String(data?.from || '').trim();
  const me = identityBase(meName());
  if (from && identityBase(from) !== me) return `${from} declined`;
  const who = otherLabel();
  if (who && who !== 'Other') return `${who} declined`;
  return 'Call declined';
}

function presentCallEnd(message, rank = 1) {
  if (!message) return;
  if (endHoldTimer && rank < endNoteRank) return;
  endNoteRank = rank;
  clearTimeout(endHoldTimer);
  callMinimized = false;
  const overlay = ensureOverlay();
  overlay.classList.remove('hidden', 'is-minimized', 'is-video-mini', 'is-audio-mini', 'is-dragging');
  overlay.style.removeProperty('left');
  overlay.style.removeProperty('top');
  overlay.classList.add('is-ending');
  closeDeviceMenu();
  setStatus(message);
  endHoldTimer = setTimeout(() => {
    endHoldTimer = 0;
    endNoteRank = 0;
    const el = document.getElementById('chatCallOverlay');
    el?.classList.remove('is-ending');
    if (phase === 'idle') showOverlay(false);
  }, 2600);
}

function showOverlay(show) {
  const overlay = ensureOverlay();
  if (!show) {
    callMinimized = false;
    closeDeviceMenu();
    updateMinimizedState();
    overlay.classList.remove('is-ending');
    overlay.classList.add('hidden');
    return;
  }
  cancelCallEndHold();
  overlay.classList.remove('hidden');
  if (callMinimized && canMinimizeCall()) {
    updateMinimizedState();
    placeMinimizedOverlay(overlay);
    return;
  }
  callMinimized = false;
  updateMinimizedState();
  syncHearButton();
  paintRouteButton();
}

function readVideoFit() {
  try {
    const saved = sessionStorage.getItem('aird-call-video-fit');
    if (saved === 'fit' || saved === 'fill') return saved;
  } catch { /* private mode */ }
  return 'fit';
}

function layoutFittedVideo(node) {
  if (!node || callMinimized) return;
  const remote = node.closest('.chat-call-tile--remote');
  if (!remote || videoFit !== 'fit') {
    node.style.removeProperty('--call-vw');
    node.style.removeProperty('--call-vh');
    return;
  }
  const tile = node.parentElement;
  const vw = node.videoWidth;
  const vh = node.videoHeight;
  if (!tile || !vw || !vh) return;
  const scale = Math.min(tile.clientWidth / vw, tile.clientHeight / vh, 1);
  const nextW = `${Math.max(1, Math.round(vw * scale))}px`;
  const nextH = `${Math.max(1, Math.round(vh * scale))}px`;
  if (node.style.getPropertyValue('--call-vw') === nextW && node.style.getPropertyValue('--call-vh') === nextH) return;
  node.style.setProperty('--call-vw', nextW);
  node.style.setProperty('--call-vh', nextH);
}

function applyVideoFit(mode) {
  videoFit = mode === 'fill' ? 'fill' : 'fit';
  try { sessionStorage.setItem('aird-call-video-fit', videoFit); } catch { /* private mode */ }
  document.querySelector('#chatCallOverlay .chat-call-stage')?.classList.toggle('is-fit', videoFit === 'fit');
  const btn = document.getElementById('chatCallFitBtn');
  if (btn) {
    const fitting = videoFit === 'fit';
    paintCallCtrl(btn, fitting ? 'Fit' : 'Fill', fitting ? FIT_ICON : FILL_ICON);
    btn.setAttribute('aria-pressed', fitting ? 'true' : 'false');
    btn.setAttribute('aria-label', fitting ? 'Fit' : 'Fill');
    btn.title = fitting
      ? 'Whole frame, not enlarged past the camera size'
      : 'Fill the screen';
  }
  document.querySelectorAll('#chatCallOverlay video').forEach(layoutFittedVideo);
}

function watchFitLayout(root) {
  const stage = root.querySelector('.chat-call-stage');
  if (!stage || stage.dataset.fitWatch === '1' || !window.ResizeObserver) return;
  stage.dataset.fitWatch = '1';
  new ResizeObserver(() => {
    if (callMinimized) return;
    stage.querySelectorAll('video').forEach(layoutFittedVideo);
  }).observe(stage);
}

function layoutStage() {
  const grid = document.getElementById('chatCallRemoteGrid');
  if (!grid) return;
  const tiles = [...grid.querySelectorAll('.chat-call-tile--remote')];
  const flags = stageLayoutFlags(
    tiles.map((tile) => tile.dataset.source || 'camera'),
    tiles.some((tile) => tile.classList.contains('is-pinned')),
  );
  grid.classList.toggle('is-multi', flags.multi);
  grid.classList.toggle('is-screenshare', flags.screenshare);
  grid.classList.toggle('is-pinned', flags.pinned);
  if (callMinimized) updateMinimizedState();
}

function findStageTile(participant, source) {
  const identity = String(participant?.identity || '');
  const wanted = source || 'camera';
  return [...document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile')].find(
    (tile) => tile.dataset.identity === identity && (tile.dataset.source || 'camera') === wanted,
  ) || null;
}

function restorePlaceholder() {
  const grid = document.getElementById('chatCallRemoteGrid');
  if (!grid || grid.querySelector('.chat-call-tile')) return;
  const tile = document.createElement('div');
  tile.className = 'chat-call-tile chat-call-tile--remote';
  tile.id = 'chatCallRemoteTile';
  tile.innerHTML = tileMarkup('remote', otherLabel());
  grid.appendChild(tile);
}

function ensureStageTile(participant, source) {
  const wanted = source || 'camera';
  const screen = wanted === 'screen_share';
  const identity = String(participant?.identity || participant?.sid || 'guest');
  const grid = document.getElementById('chatCallRemoteGrid');
  if (!grid) return document.getElementById('chatCallRemoteTile');
  const existing = findStageTile(participant, wanted);
  if (existing) return existing;
  const tile = document.createElement('div');
  tile.className = `chat-call-tile chat-call-tile--remote${screen ? ' chat-call-tile--screen' : ''}`;
  tile.dataset.identity = identity;
  tile.dataset.source = wanted;
  const who = participant?.isLocal ? 'You' : (participant?.name || identityBase(identity) || 'Guest');
  tile.innerHTML = tileMarkup('remote', screen ? `${who} · screen` : who);
  const legacy = document.getElementById('chatCallRemoteTile');
  if (legacy && !legacy.dataset.identity) legacy.remove();
  grid.appendChild(tile);
  layoutStage();
  return tile;
}

function removeStageTile(participant, source) {
  findStageTile(participant, source)?.remove();
  restorePlaceholder();
  layoutStage();
}

function removeParticipantTiles(participant) {
  const identity = participant?.identity;
  if (identity) raisedHands.delete(identity);
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
    if (tile.dataset.identity === identity) tile.remove();
  });
  restorePlaceholder();
  paintHands();
  layoutStage();
}

function clearRemotePictures() {
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile--screen').forEach((tile) => tile.remove());
  document.querySelectorAll('#chatCallRemoteGrid video').forEach((node) => {
    clearTimeout(node._airdFrameTimer);
    node.dataset.frameWatch = '';
    node.remove();
  });
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
    tile.classList.remove('has-video', 'is-paused');
  });
  restorePlaceholder();
  layoutStage();
}

function markTileHasVideo(tile, node) {
  if (!tile || !node) return;
  if (node.videoWidth > 0 && node.videoHeight > 0) {
    tile.classList.add('has-video');
    tile.classList.remove('is-paused');
    return;
  }
  tile.classList.remove('has-video');
}

function watchVideoFrames(node, track, participant) {
  if (!node || node.dataset.frameWatch === '1') return;
  node.dataset.frameWatch = '1';
  let lastTime = -1;
  let quiet = 0;
  const tick = () => {
    if (!node.isConnected || node.dataset.frameWatch !== '1') return;
    const tile = node.closest('.chat-call-tile');
    markTileHasVideo(tile, node);
    const time = Number(node.currentTime) || 0;
    const moving = node.videoWidth > 0 && time !== lastTime && !node.paused;
    lastTime = time;
    quiet = moving ? 0 : quiet + 1;
    if (quiet >= 5 && track && !participant?.isLocal) {
      quiet = 0;
      try { track.attach(node); } catch { /* keep node */ }
      void node.play?.().catch(() => {});
      const pubs = participant?.videoTrackPublications;
      const pub = pubs ? [...pubs.values()].find((item) => item.track === track || item.trackSid === track.sid) : null;
      try { pub?.setVideoQuality?.(2); } catch { /* optional */ }
      try { if (pub && pub.isSubscribed === false) pub.setSubscribed(true); } catch { /* optional */ }
    }
    node._airdFrameTimer = setTimeout(tick, 1600);
  };
  clearTimeout(node._airdFrameTimer);
  node._airdFrameTimer = setTimeout(tick, 1600);
}

function attachVideoTrack(track, participant) {
  const source = track?.source || 'camera';
  const localCamera = Boolean(participant?.isLocal) && source !== 'screen_share';
  const tile = localCamera
    ? document.getElementById('chatCallLocalTile')
    : ensureStageTile(participant, source);
  if (!tile || !track) return;
  let node = tile.querySelector('video');
  if (!node) {
    node = document.createElement('video');
    node.className = 'chat-call-video';
    node.autoplay = true;
    node.playsInline = true;
    node.muted = true;
    tile.prepend(node);
  }
  tile.querySelectorAll('video').forEach((extra) => { if (extra !== node) extra.remove(); });
  if (node.parentElement !== tile) tile.prepend(node);
  lockCallVideo(node);
  node.classList.toggle('chat-call-video--mirror', localCamera);
  if (localCamera) {
    node.style.setProperty('transform', 'scaleX(-1)', 'important');
    node.style.setProperty('-webkit-transform', 'scaleX(-1)', 'important');
  } else {
    node.style.removeProperty('transform');
    node.style.removeProperty('-webkit-transform');
  }
  track.attach(node);
  markTileHasVideo(tile, node);
  tile.classList.remove('is-paused');
  if (localCamera) syncLocalSelfAspect(node);
  node.onloadeddata = () => {
    markTileHasVideo(tile, node);
    if (localCamera) syncLocalSelfAspect(node);
    if (!callMinimized) layoutFittedVideo(node);
  };
  node.onplaying = () => {
    markTileHasVideo(tile, node);
    if (localCamera) syncLocalSelfAspect(node);
  };
  node.onresize = null;
  if (node.readyState >= 2 && !callMinimized) layoutFittedVideo(node);
  if (callMinimized) syncMiniTiles(document.getElementById('chatCallOverlay') || tile.closest('#chatCallOverlay'));
  watchVideoFrames(node, track, participant);
  void node.play?.().catch(() => { syncHearButton(); });
}

function bindRemoteVideo(liveRoom) {
  liveRoom?.remoteParticipants?.forEach((participant) => {
    participant.trackPublications.forEach((pub) => {
      const video = pub.kind === 'video' || pub.track?.kind === 'video';
      if (!video) return;
      if (pub.track) attachVideoTrack(pub.track, participant);
      else if (pub.isSubscribed === false) pub.setSubscribed(true);
    });
  });
}

function clearVideos() {
  const local = document.getElementById('chatCallLocalTile');
  local?.querySelectorAll('video').forEach((node) => node.remove());
  local?.classList.remove('has-video', 'is-speaking', 'is-paused', 'is-hand');
  const grid = document.getElementById('chatCallRemoteGrid');
  if (grid) {
    grid.innerHTML = `<div class="chat-call-tile chat-call-tile--remote" id="chatCallRemoteTile">${tileMarkup('remote', otherLabel())}</div>`;
    grid.classList.remove('is-multi', 'is-screenshare', 'is-pinned');
  }
}

function sameSiteSignal(url) {
  try {
    const target = new URL(url);
    const here = location.hostname.toLowerCase();
    if ((here === 'example.net' || here === 'www.example.net') && target.hostname !== here) {
      target.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      target.hostname = here;
      target.port = '';
      return target.toString().replace(/\/$/, '');
    }
  } catch { /* keep the server url */ }
  return url;
}

function videoTile(participant, source) {
  if (participant?.isLocal && source !== 'screen_share') return document.getElementById('chatCallLocalTile');
  return findStageTile(participant, source);
}

function refreshVisibleVideos() {
  if (document.visibilityState === 'hidden') return;
  bindRemoteVideo(room);
  document.querySelectorAll('#chatCallOverlay video').forEach((node) => {
    void node.play?.().catch(() => {});
  });
}

function onCallReconnected() {
  setReconnect(false);
  refreshVisibleVideos();
  attachExistingRemoteAudio(room);
  paintQuality(room?.localParticipant, room?.localParticipant?.connectionQuality);
}

function onTrackSubscribed(track, _pub, participant) {
  if (track.kind === 'video') attachVideoTrack(track, participant);
  if (track.kind === 'audio' && !participant?.isLocal) attachRemoteAudio(track, participant);
  if (callMinimized) updateMinimizedState();
}

function onTrackPublished(pub, participant) {
  if (pub.kind !== 'video' || participant?.isLocal) return;
  if (pub.track) attachVideoTrack(pub.track, participant);
  else pub.setSubscribed(true);
}

function onTrackUnsubscribed(track, pub, participant) {
  track.detach().forEach((el) => {
    clearTimeout(el._airdFrameTimer);
    el.dataset.frameWatch = '';
    el.remove();
  });
  if (track.kind !== 'video') return;
  const source = track.source || pub?.source || 'camera';
  if (source === 'screen_share') {
    removeStageTile(participant, source);
    return;
  }
  const tile = videoTile(participant, source);
  if (tile && !tile.querySelector('video')) tile.classList.remove('has-video', 'is-paused');
}

function onParticipantConnected(participant) {
  clearRemoteDropTimer();
  if (!participant.isLocal) markAnswered();
  paintPeopleNames();
  bindRemoteVideo(room);
  paintSpeaking();
  paintQuality(participant, participant.connectionQuality);
}

function onParticipantDisconnected(participant) {
  if (participant) removeParticipantTiles(participant);
  if (waitingForAnswer || !room?.remoteParticipants) return;
  if (room.remoteParticipants.size === 0) scheduleRemoteDropCheck();
}

function onLocalTrackPublished(pub, participant) {
  if (pub.track?.kind === 'video') attachVideoTrack(pub.track, participant || room?.localParticipant);
  if (pub.source === 'screen_share') syncShareButton();
  if (callMinimized) updateMinimizedState();
}

function onTrackMuted(pub, participant) {
  paintSpeaking();
  if (pub?.kind !== 'video') return;
  const tile = videoTile(participant, pub.source || 'camera');
  tile?.classList.remove('has-video', 'is-paused');
}

function onTrackUnmuted(pub, participant) {
  paintSpeaking();
  if (pub?.kind === 'video' && pub.track) attachVideoTrack(pub.track, participant);
}

function onStreamState(pub, streamState, participant) {
  const tile = videoTile(participant, pub?.source || 'camera');
  if (!tile || pub?.kind === 'audio') return;
  const paused = streamState === 'paused';
  tile.classList.toggle('is-paused', paused);
  if (paused) {
    tile.classList.remove('has-video');
    return;
  }
  if (pub?.track) attachVideoTrack(pub.track, participant);
}

function onLocalTrackUnpublished(pub) {
  const video = pub.track?.kind === 'video' || pub.kind === 'video';
  if (!video) return;
  pub.track?.detach().forEach((el) => el.remove());
  if (pub.source === 'screen_share') {
    removeStageTile(room?.localParticipant, 'screen_share');
    syncShareButton();
    if (callMinimized) updateMinimizedState();
    return;
  }
  const tile = document.getElementById('chatCallLocalTile');
  if (tile && !tile.querySelector('video')) tile.classList.remove('has-video', 'is-paused');
}

function onCallDataEvent(payload, participant, _kind, topic) {
  onCallData(payload, participant, topic);
}

function bindCallRoom(live, RoomEvent) {
  live.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
    paintQuality(participant, quality);
  });
  live.on(RoomEvent.Reconnecting, () => { setReconnect(true); });
  live.on(RoomEvent.SignalReconnecting, () => { setReconnect(true); });
  live.on(RoomEvent.Reconnected, onCallReconnected);
  live.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
  live.on(RoomEvent.TrackPublished, onTrackPublished);
  live.on(RoomEvent.TrackUnsubscribed, onTrackUnsubscribed);
  live.on(RoomEvent.ParticipantConnected, onParticipantConnected);
  live.on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected);
  live.on(RoomEvent.LocalTrackPublished, onLocalTrackPublished);
  live.on(RoomEvent.TrackMuted, onTrackMuted);
  live.on(RoomEvent.TrackUnmuted, onTrackUnmuted);
  live.on(RoomEvent.TrackStreamStateChanged, onStreamState);
  live.on(RoomEvent.AudioPlaybackStatusChanged, syncHearButton);
  live.on(RoomEvent.VideoPlaybackStatusChanged, syncHearButton);
  live.on(RoomEvent.MediaDevicesError, (error) => { setStatus(deviceErrorText(error)); });
  live.on(RoomEvent.ActiveSpeakersChanged, paintSpeaking);
  live.on(RoomEvent.ParticipantNameChanged, paintPeopleNames);
  live.on(RoomEvent.RecordingStatusChanged, paintRecording);
  live.on(RoomEvent.DataReceived, onCallDataEvent);
  live.on(RoomEvent.TrackSubscriptionFailed, () => { setStatus('Could not subscribe to a track'); });
  live.on(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished);
  live.on(RoomEvent.LocalAudioSilenceDetected, () => { void dropSilentKrisp(); });
}

async function joinSession(session, opts = {}) {
  document.documentElement.dataset.airdCall = '1';
  const { url, token, mode } = session;
  const signal = sameSiteSignal(url);
  const keepRing = Boolean(opts.keepRing);
  const { Room, RoomEvent } = await loadLiveKit();
  activeMode = mode === 'video' ? 'video' : 'audio';
  notifyAndroidCall(true, activeMode);
  if (!keepRing) {
    stopRing();
    hideIncoming();
  }
  stopMeters();
  clearRemoteDropTimer();
  const previous = room;
  room = null;
  if (previous) {
    try { await previous.disconnect(); } catch { /* ignore */ }
  }
  const staged = takePreviewTracks();
  clearVideos();
  staged.filter((track) => track.kind === 'video').forEach((track) => {
    attachVideoTrack(track, { isLocal: true });
  });
  clearRemoteAudio();
  if (!keepRing) callMinimized = false;
  showOverlay(true);
  if (!keepRing) setStatus('Joining…');
  paintPeopleNames();
  if (!meterRaf) meterRaf = requestAnimationFrame(paintMeters);
  videoProfile = videoCallProfile();
  const profile = videoProfile;
  room = new Room({
    disconnectOnPageLeave: false,
    adaptiveStream: true,
    dynacast: true,
    audioCaptureDefaults: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    videoCaptureDefaults: videoCaptureOptions(profile),
    publishDefaults: {
      ...videoPublishOptions(profile),
      dtx: true,
      red: false,
    },
  });
  bindCallRoom(room, RoomEvent);
  const current = room;
  current.on(RoomEvent.Disconnected, () => {
    if (room !== current) return;
    room = null;
    if (phase === 'idle') return;
    void endLocal('Call ended', false);
  });
  try {
    await current.connect(signal, token);
  } catch (err) {
    dropJoin(current, staged);
    throw err;
  }
  if (phase === 'idle' || room !== current) {
    const stillCurrent = room === current;
    stopHeldTracks(staged);
    if (stillCurrent) {
      room = null;
      document.documentElement.dataset.airdCall = '';
      try { await current.disconnect(); } catch { /* ignore */ }
    }
    return;
  }
  if (!keepRing) setStatus(activeMode === 'video' ? 'Video call' : 'Voice call');
  window.removeEventListener('freeze', current.onPageLeave);
  window.removeEventListener('pagehide', current.onPageLeave);
  window.removeEventListener('beforeunload', current.onPageLeave);
  if (room !== current) {
    stopHeldTracks(staged);
    return;
  }
  try {
    await publishLocalMedia(current, staged, profile);
  } catch (err) {
    stopHeldTracks(staged);
    throw err;
  }
  if (room !== current) return;
  await finishJoinedRoom(current);
}

function stopHeldTracks(tracks) {
  tracks.forEach((track) => { try { track.stop(); } catch { /* released */ } });
  tracks.length = 0;
}

function dropJoin(current, tracks) {
  stopHeldTracks(tracks);
  if (room === current) {
    room = null;
    document.documentElement.dataset.airdCall = '';
  }
}

async function publishLocalMedia(current, staged, profile) {
  if (staged.length) {
    for (const track of staged) {
      const opts = track.kind === 'video' ? videoPublishOptions(profile) : { dtx: true, red: false };
      await current.localParticipant.publishTrack(track, opts);
    }
    staged.length = 0;
    return;
  }
  await current.localParticipant.setMicrophoneEnabled(true, undefined, { dtx: true, red: false });
  if (activeMode === 'video') await publishCamera(current, profile);
}

async function finishJoinedRoom(current) {
  attachExistingRemoteAudio(current);
  bindRemoteVideo(current);
  await resumeRemoteAudio();
  await applySavedAudioDevices();
  paintPeopleNames();
  paintQuality(current.localParticipant, current.localParticipant.connectionQuality);
  paintRecording();
  syncCallModeUi();
  scheduleCallEffects();
}

async function startCall(mode, permission, targets, explicitConvId = '') {
  if (phase === 'outgoing' || phase === 'joining' || phase === 'live') return;
  const convId = explicitConvId || ctx?.getActiveConvId?.();
  if (!convId || !ctx?.api) return;
  if (phase === 'incoming') declineIncoming();
  phase = 'outgoing';
  callMinimized = false;
  activeCallConvId = convId;
  activeMode = mode === 'video' ? 'video' : 'audio';
  notifyAndroidCall(true, activeMode);
  callId = '';
  waitingForAnswer = true;
  showOverlay(true);
  paintPeopleNames();
  setStatus('Calling…');
  startRing('ringback');
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => { void dropAsBusy(); }, 30000);
  try {
    await (permission || ensureMediaPermission(activeMode));
    if (phase !== 'outgoing') return;
    const body = { mode: activeMode };
    if (Array.isArray(targets) && targets.length) body.targets = targets;
    const data = await ctx.api(`/api/chat/conversations/${convId}/call`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (phase !== 'outgoing') return;
    callId = data.call_id || '';
    await joinSession(data, { keepRing: true });
    if (phase !== 'outgoing') return;
    if (room?.remoteParticipants?.size > 0) markAnswered();
  } catch (err) {
    if (phase === 'outgoing') await endLocal(String(err?.message || 'Call failed'), true);
  }
}

function cutCallNow(convId, endingId, keepOnScreen) {
  stopRing();
  hideIncoming();
  if (!keepOnScreen) showOverlay(false);
  globalThis.__AIRD_PENDING_CALL__ = null;
  globalThis.__AIRD_HIDE_CALL_POPUP__?.();
  try { if (convId) globalThis.AndroidHost?.onCallEnded?.(convId); } catch { /* ignore */ }
  notifyAndroidCall(false, activeMode);
  try {
    navigator.serviceWorker?.controller?.postMessage({
      type: 'aird-call-clear',
      call_id: endingId || '',
      conversation_id: convId || '',
    });
  } catch { /* no worker */ }
}

async function endLocal(message, notify, rank = 1) {
  if (phase === 'idle') {
    if (message) presentCallEnd(message, rank);
    return;
  }
  document.documentElement.dataset.airdCall = '';
  const convId = activeCallConvId || incoming?.conversation_id || '';
  const endingId = callId;
  endedCall = { id: endingId || '', conv: convId || '', until: Date.now() + 4000 };
  const was = phase;
  phase = 'idle';
  callId = '';
  activeCallConvId = '';
  clearBusyTimer();
  clearRemoteDropTimer();
  const keepOnScreen = Boolean(message);
  cutCallNow(convId, endingId, keepOnScreen);
  if (notify && convId && was !== 'idle') signalCall('call_end', convId, endingId);
  const current = room;
  room = null;
  videoProfile = null;
  raisedHands = new Set();
  fxGeneration += 1;
  clearTimeout(fxTimer);
  noiseFilter = null;
  backgroundFx = null;
  stopPreview();
  setReconnect(false);
  stopMeters();
  clearVideos();
  clearRemoteAudio();
  if (message) presentCallEnd(message, rank);
  if (current) void current.disconnect().catch(() => {});
}

async function hangUp() {
  await endLocal('', true);
}

async function toggleMute() {
  const live = room;
  if (!live?.localParticipant) return;
  const enabled = live.localParticipant.isMicrophoneEnabled;
  await live.localParticipant.setMicrophoneEnabled(!enabled);
  const btn = document.getElementById('chatCallMuteBtn');
  if (btn) {
    paintCallCtrl(btn, enabled ? 'Unmute' : 'Mute', enabled ? MIC_OFF_ICON : MIC_ICON);
    btn.setAttribute('aria-label', enabled ? 'Unmute' : 'Mute');
  }
  paintSpeaking();
}

function setReconnect(on) {
  reconnecting = Boolean(on);
  const el = document.getElementById('chatCallReconnect');
  if (!el) return;
  el.textContent = reconnecting ? 'Reconnecting…' : '';
  el.classList.toggle('hidden', !reconnecting);
}

function paintRecording() {
  document.getElementById('chatCallRec')?.classList.toggle('is-on', Boolean(room?.isRecording));
}

function paintQuality(participant, quality) {
  const q = String(quality || 'unknown');
  const tiles = [];
  if (participant?.isLocal) {
    const local = document.getElementById('chatCallLocalTile');
    if (local) tiles.push(local);
  }
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
    if (tile.dataset.identity && tile.dataset.identity === participant?.identity) tiles.push(tile);
  });
  tiles.forEach((tile) => {
    tile.dataset.quality = q;
    tile.querySelector('.chat-call-quality')?.setAttribute('aria-label', q === 'unknown' ? 'Connection' : `Connection ${q}`);
  });
}

function paintHands() {
  const localId = room?.localParticipant?.identity || '';
  document.getElementById('chatCallLocalTile')?.classList.toggle('is-hand', raisedHands.has(localId));
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
    tile.classList.toggle('is-hand', raisedHands.has(tile.dataset.identity || ''));
  });
  document.getElementById('chatCallHandBtn')?.setAttribute('aria-pressed', raisedHands.has(localId) ? 'true' : 'false');
}

function syncHandButton() {
  const btn = document.getElementById('chatCallHandBtn');
  if (!btn) return;
  const up = raisedHands.has(room?.localParticipant?.identity || '');
  btn.setAttribute('aria-pressed', up ? 'true' : 'false');
  paintCallCtrl(btn, up ? 'Lower' : 'Hand', HAND_ICON);
}

function syncShareButton() {
  const btn = document.getElementById('chatCallShareBtn');
  if (!btn) return;
  const on = Boolean(room?.localParticipant?.isScreenShareEnabled);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  paintCallCtrl(btn, on ? 'Stop' : 'Share', SCREEN_ICON);
  btn.setAttribute('aria-label', on ? 'Stop sharing' : 'Share screen');
}

function showReaction(emoji) {
  const host = document.getElementById('chatCallFloats');
  if (!host || !emoji) return;
  const node = document.createElement('span');
  node.className = 'chat-call-float';
  node.textContent = emoji;
  host.appendChild(node);
  setTimeout(() => node.remove(), 1400);
}

async function sendCallData(obj) {
  const live = room;
  if (!live?.localParticipant?.publishData) return;
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  await live.localParticipant.publishData(bytes, { reliable: true, topic: 'aird.call' });
}

function onCallData(payload, participant, topic) {
  if (topic && topic !== 'aird.call') return;
  let msg;
  try { msg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
  if (msg?.t === 'react' && msg.e) showReaction(String(msg.e));
  if (msg?.t === 'hand' && participant?.identity) {
    if (msg.up) raisedHands.add(participant.identity);
    else raisedHands.delete(participant.identity);
    paintHands();
  }
}

async function sendReaction(emoji) {
  if (!REACTIONS.includes(emoji)) return;
  showReaction(emoji);
  try { await sendCallData({ t: 'react', e: emoji }); } catch { /* data channel optional */ }
}

async function toggleHand() {
  const id = room?.localParticipant?.identity;
  if (!id) return;
  const up = !raisedHands.has(id);
  if (up) raisedHands.add(id);
  else raisedHands.delete(id);
  paintHands();
  try { await sendCallData({ t: 'hand', up }); } catch { /* data channel optional */ }
}

async function toggleScreenShare() {
  const live = room;
  if (!live?.localParticipant) return;
  const on = live.localParticipant.isScreenShareEnabled;
  try {
    if (on) {
      await live.localParticipant.setScreenShareEnabled(false);
    } else {
      const capture = {
        audio: true,
        systemAudio: 'include',
        contentHint: 'detail',
        resolution: { width: 1920, height: 1080, frameRate: 15 },
      };
      const publish = { simulcast: true, videoCodec: 'vp8' };
      try {
        await live.localParticipant.setScreenShareEnabled(true, capture, publish);
      } catch (err) {
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') throw err;
        await live.localParticipant.setScreenShareEnabled(true, { ...capture, audio: false, systemAudio: 'exclude' }, publish);
      }
    }
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') return;
    setStatus(deviceErrorText(err));
  }
  syncShareButton();
  if (callMinimized) updateMinimizedState();
}

async function toggleCamera() {
  const live = room;
  if (!live?.localParticipant) return;
  const enabled = live.localParticipant.isCameraEnabled;
  if (enabled) {
    await live.localParticipant.setCameraEnabled(false);
  } else {
    await publishCamera(live, activeVideoProfile());
    scheduleCallEffects();
  }
  const btn = document.getElementById('chatCallCamBtn');
  if (btn) {
    const on = !enabled;
    paintCallCtrl(btn, 'Camera', on ? CAM_ICON : CAM_OFF_ICON);
    btn.setAttribute('aria-label', on ? 'Camera off' : 'Camera on');
  }
}

function hideIncoming() {
  stopRing();
  incoming = null;
  document.getElementById('chatCallIncoming')?.classList.add('hidden');
  document.getElementById('chatCallPageBar')?.classList.add('hidden');
  document.getElementById('chatCallInChat')?.classList.add('hidden');
}

function callConvMatches(convId) {
  const id = String(convId || '');
  if (!id) return false;
  return id === activeCallConvId || id === incoming?.conversation_id || id === ctx?.getActiveConvId?.();
}

function revealIncoming(payload) {
  const label = payload.mode === 'video' ? 'Video call' : 'Voice call';
  const message = `${label} from ${payload.from}. Accept or decline.`;
  const bar = ensureIncomingBar();
  const text = bar.querySelector('#chatCallIncomingText');
  if (text) text.textContent = message;
  document.body.appendChild(bar);
  bar.classList.remove('hidden');
  bar.style.display = 'flex';
  document.getElementById('chatCallPageBar')?.classList.add('hidden');
  document.getElementById('chatCallInChat')?.classList.add('hidden');
  const layout = document.getElementById('chatLayout');
  if (layout?.classList.contains('chat-layout--list')) {
    layout.classList.remove('chat-layout--list');
    layout.classList.add('chat-layout--thread');
  }
  startRing('incoming');
}

function callSilenced(id) {
  try { return JSON.parse(sessionStorage.getItem('aird-silenced-calls') || '[]').includes(id); }
  catch { return false; }
}

function silenceCall(id) {
  if (!id) return;
  let cur = [];
  try { cur = JSON.parse(sessionStorage.getItem('aird-silenced-calls') || '[]'); }
  catch { cur = []; }
  if (!cur.includes(id)) cur.push(id);
  sessionStorage.setItem('aird-silenced-calls', JSON.stringify(cur.slice(-30)));
}

function showIncoming(payload) {
  if (!payload || (payload.type && payload.type !== 'call_invite')) return;
  const from = String(payload.from || payload.caller || payload.sender || '').trim();
  const call_id = String(payload.call_id || '').trim();
  const conversation_id = String(payload.conversation_id || '').trim();
  if (!call_id || !conversation_id) return;
  if (from && identityBase(from) === identityBase(meName())) return;
  payload = { ...payload, type: 'call_invite', from: from || 'Someone', call_id, conversation_id };
  if (callSilenced(payload.call_id)) return;
  if (payload.call_id && callId && payload.call_id === callId && phase === 'incoming') {
    const bar = document.getElementById('chatCallIncoming');
    if (bar && !bar.classList.contains('hidden')) return;
    revealIncoming(payload);
    return;
  }
  if (payload.call_id && callId && payload.call_id === callId && phase !== 'idle') return;
  if (phase === 'outgoing' || phase === 'joining' || phase === 'live') {
    if (!payload.conversation_id || payload.conversation_id === activeCallConvId) return;
    signalCall('call_decline', payload.conversation_id, payload.call_id || '');
    return;
  }
  phase = 'incoming';
  incoming = payload;
  activeCallConvId = payload.conversation_id || activeCallConvId;
  callId = payload.call_id || '';
  globalThis.__AIRD_PENDING_CALL__ = payload;
  revealIncoming(payload);
  const convId = payload.conversation_id;
  const cur = ctx?.getActiveConvId?.();
  if (
    convId && convId !== cur
    && document.visibilityState === 'visible'
    && ctx?.openConversation
    && (location.pathname === '/chat' || globalThis.AirdChatDock?.canUseDock?.())
  ) {
    void ctx.openConversation(convId);
  }
}

async function acceptIncoming(permission) {
  const payload = incoming;
  if (!payload || phase === 'joining' || phase === 'live' || phase === 'outgoing') return;
  if (!ctx?.api) {
    globalThis.location.href = `/chat?c=${encodeURIComponent(payload.conversation_id)}`;
    return;
  }
  const convId = payload.conversation_id;
  const mode = payload.mode === 'video' ? 'video' : 'audio';
  phase = 'joining';
  callMinimized = false;
  activeCallConvId = convId;
  activeMode = mode;
  callId = payload.call_id || callId;
  clearBusyTimer();
  stopRing();
  incoming = null;
  document.getElementById('chatCallIncoming')?.classList.add('hidden');
  document.getElementById('chatCallPageBar')?.classList.add('hidden');
  document.getElementById('chatCallInChat')?.classList.add('hidden');
  globalThis.__AIRD_HIDE_CALL_POPUP__?.();
  globalThis.__AIRD_PENDING_CALL__ = null;
  showOverlay(true);
  paintPeopleNames();
  setStatus('Joining…');
  try {
    await (permission || ensureMediaPermission(mode));
    if (phase !== 'joining') return;
    const cur = ctx?.getActiveConvId?.();
    if (
      ctx.openConversation
      && cur !== convId
      && (location.pathname === '/chat' || globalThis.AirdChatDock?.canUseDock?.())
    ) {
      await ctx.openConversation(convId);
    }
    const data = await ctx.api(`/api/chat/conversations/${convId}/call`, {
      method: 'POST',
      body: JSON.stringify({ mode, invite: false, call_id: callId }),
    });
    if (phase !== 'joining') return;
    callId = data.call_id || callId;
    await joinSession(data);
    if (phase !== 'joining') return;
    phase = 'live';
    silenceCall(callId);
    setStatus(mode === 'video' ? 'Video call' : 'Voice call');
    signalCall('call_accept', convId, callId);
  } catch (err) {
    const blocked = err?.name === 'NotAllowedError' || /not allowed|permission|denied/i.test(String(err?.message || ''));
    if (phase === 'joining' && blocked && payload) {
      phase = 'incoming';
      incoming = payload;
      callId = payload.call_id || callId;
      activeCallConvId = payload.conversation_id || activeCallConvId;
      globalThis.__AIRD_PENDING_CALL__ = payload;
      revealIncoming(payload);
      globalThis.__AIRD_SHOW_CALL_POPUP__?.(payload);
      const text = document.getElementById('chatCallIncomingText');
      if (text) text.textContent = `${payload.from} is calling · tap Accept`;
      showOverlay(false);
      return;
    }
    if (phase === 'joining') await endLocal(String(err?.message || 'Could not join'), true);
  }
}

function declineIncoming() {
  const conv = incoming?.conversation_id;
  const id = incoming?.call_id || callId;
  silenceCall(id);
  if (conv) signalCall('call_decline', conv, id);
  phase = 'idle';
  callId = '';
  activeCallConvId = '';
  globalThis.__AIRD_PENDING_CALL__ = null;
  globalThis.__AIRD_HIDE_CALL_POPUP__?.();
  hideIncoming();
}

function endsActiveCall(data) {
  const conv = String(data?.conversation_id || '');
  if (!conv || phase === 'idle') return false;
  return conv === activeCallConvId || conv === incoming?.conversation_id;
}

function onWs(data) {
  if (!data?.type) return;
  if (data.type === 'call_invite') showIncoming(data);
  if (data.type === 'call_accept' && sameCall(data) && phase === 'outgoing') markAnswered();
  if (data.type === 'call_decline' && endsThisCall(data)) {
    const fromMe = identityBase(data.from) && identityBase(data.from) === identityBase(meName());
    if (fromMe || phase === 'live') return;
    if (phase === 'outgoing' || phase === 'joining') void endLocal(declineText(data), false, 2);
    else if (phase === 'incoming') void endLocal('', false);
    else presentCallEnd(declineText(data), 2);
    return;
  }
  if (data.type === 'call_end' && endsThisCall(data) && phase !== 'idle') {
    void endLocal(phase === 'outgoing' ? 'Busy' : 'Call ended', false);
  }
  if (data.type === 'call_missed' && endsThisCall(data) && phase !== 'idle') {
    void endLocal(phase === 'outgoing' ? 'No answer' : '', false);
  }
  if (data.type === 'call_answered' && phase === 'incoming' && endsThisCall(data)) {
    void endLocal('', false);
  }
  if (data.type === 'call_mode' && (sameCall(data) || endsActiveCall(data)) && phase !== 'idle' && phase !== 'incoming') {
    applyRemoteCallMode(data.mode);
  }
}

function onNotificationAction(action, payload) {
  if (!payload?.call_id || !payload.conversation_id) return;
  if (action === 'decline') {
    if (phase === 'idle') showIncoming(payload);
    if (phase === 'incoming' && (!callId || callId === payload.call_id)) declineIncoming();
    return;
  }
  if (action === 'accept') {
    if (phase === 'idle') showIncoming(payload);
    if (phase !== 'incoming') return;
    unlockCallAudio();
    const permission = beginMediaPermission(payload.mode === 'video' ? 'video' : 'audio');
    acceptIncoming(permission).catch((err) => reportCallError(err));
    return;
  }
  if (phase === 'idle') showIncoming(payload);
}

function bindHeaderButtons() {
  if (headerBound) return;
  headerBound = true;
  document.addEventListener('click', (event) => {
    const voice = event.target.closest?.('#chatVoiceCallBtn');
    const video = event.target.closest?.('#chatVideoCallBtn');
    const group = event.target.closest?.('#chatGroupCallBtn');
    if (!voice && !video && !group) return;
    event.preventDefault();
    primeAudio();
    unlockCallAudio();
    if (group) {
      startGroupCall('video');
      return;
    }
    const mode = video ? 'video' : 'audio';
    const permission = beginMediaPermission(mode);
    startCall(mode, permission).catch((err) => reportCallError(err));
  });
}

function takeUrlCallAction() {
  const params = new URLSearchParams(location.search);
  const action = params.get('call_action');
  const call_id = params.get('call_id');
  const conversation_id = params.get('c') || '';
  if (!action || !call_id || !conversation_id) return null;
  const payload = {
    type: 'call_invite',
    conversation_id,
    call_id,
    from: params.get('call_from') || 'Incoming call',
    mode: params.get('call_mode') === 'video' ? 'video' : 'audio',
  };
  params.delete('call_action');
  params.delete('call_id');
  params.delete('call_mode');
  params.delete('call_from');
  const next = params.toString();
  history.replaceState(null, '', `${location.pathname}${next ? `?${next}` : ''}${location.hash}`);
  return { action, payload };
}

export function isCallMinimized() {
  return callMinimized;
}

export { setCallMinimized };

export function initCalls(options) {
  ctx = { ...ctx, ...options };
  globalThis.AirdChatCalls = {
    ...(globalThis.AirdChatCalls || {}),
    initCalls,
    joinStandaloneCall,
    startGroupCall,
    startConversationCall,
    headerCallButtonsHtml,
    setCallMinimized,
    isCallMinimized,
  };
  globalThis.__AIRD_SHOW_CALL__ = showIncoming;
  globalThis.__AIRD_ACCEPT_CALL__ = (payload) => {
    if (payload?.call_id) globalThis.__AIRD_SILENCE_CALL__ = String(payload.call_id);
    onNotificationAction('accept', payload);
  };
  globalThis.__AIRD_REJECT_CALL__ = (payload) => { onNotificationAction('decline', payload); };
  ensureCallStyles();
  ensureOverlay();
  ensureIncomingBar();
  if (!globalThis.__AIRD_CALL_DEVICE_LISTENER__) {
    globalThis.__AIRD_CALL_DEVICE_LISTENER__ = true;
    navigator.mediaDevices?.addEventListener('devicechange', () => {
      if (room) void refreshDeviceSelectors();
    });
  }
  if (!globalThis.__AIRD_CALL_VISIBILITY_LISTENER__) {
    globalThis.__AIRD_CALL_VISIBILITY_LISTENER__ = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const pending = globalThis.__AIRD_PENDING_CALL__;
      if (pending?.type === 'call_invite' && (phase === 'idle' || phase === 'incoming')) showIncoming(pending);
      if (room) {
        void room.startAudio().catch(() => {});
        refreshVisibleVideos();
      }
    });
    const syncOrientation = () => {
      const local = document.querySelector('#chatCallLocalTile video');
      if (local) syncLocalSelfAspect(local);
    };
    globalThis.addEventListener('orientationchange', syncOrientation);
    globalThis.matchMedia('(orientation: portrait)')?.addEventListener?.('change', syncOrientation);
    globalThis.__AIRD_SHOW_CALL__ = showIncoming;
  }
  if (!wsBound) {
    wsBound = true;
    globalThis.AirdChatWS?.subscribe(onWs);
    globalThis.addEventListener('aird-call-invite', (e) => {
      if (e.detail) onWs(e.detail);
    });
    globalThis.addEventListener('aird-call-action', (e) => {
      const action = e.detail?.action;
      const payload = e.detail?.payload;
      if (action && payload) onNotificationAction(action, payload);
    });
  }
  bindHeaderButtons();
  const urlAction = takeUrlCallAction();
  if (urlAction) globalThis.__AIRD_PENDING_CALL__ = urlAction.payload;
  const pending = globalThis.__AIRD_PENDING_CALL__;
  if (pending) showIncoming(pending);
  if (urlAction?.action === 'accept' || urlAction?.action === 'decline') {
    onNotificationAction(urlAction.action, urlAction.payload);
  }
  navigator.serviceWorker?.controller?.postMessage({ type: 'aird-calls-ready' });
}

const CALL_VOICE_ICON = '<svg class="hdr-ico" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
const CALL_VIDEO_ICON = '<svg class="hdr-ico" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 13 5.2 3.1a.8.8 0 0 0 1.2-.7V8.6a.8.8 0 0 0-1.2-.7L16 11"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>';

export async function joinStandaloneCall(session, { title } = {}) {
  phase = 'live';
  activeCallConvId = '';
  waitingForAnswer = false;
  activeMode = session?.mode === 'video' ? 'video' : 'audio';
  showOverlay(true);
  setStatus(title || 'Meeting');
  if (activeMode === 'video') {
    try { await openPreview('video'); } catch { /* join still requests the camera */ }
  }
  await joinSession(session, {});
}

export function startGroupCall(mode) {
  const conv = ctx?.getActiveConv?.() || null;
  const members = (conv?.members || []).map((m) => m.username).filter((n) => n && n !== meName());
  if (!members.length) {
    alert('No members to invite.');
    return;
  }
  const picked = prompt(`Group call — invite (comma-separated):\n${members.join(', ')}`, members.join(', '));
  if (picked == null) return;
  const targets = picked.split(',').map((s) => s.trim()).filter(Boolean);
  if (!targets.length) return;
  const permission = beginMediaPermission(mode === 'video' ? 'video' : 'audio');
  startCall(mode === 'video' ? 'video' : 'audio', permission, targets).catch((err) => reportCallError(err));
}

export function startConversationCall(convId, mode = 'audio') {
  const targetConv = String(convId || '').trim();
  if (!targetConv) return;
  if (phase === 'outgoing' || phase === 'joining' || phase === 'live') {
    if (activeCallConvId === targetConv && callMinimized) setCallMinimized(false);
    return;
  }
  primeAudio();
  unlockCallAudio();
  const callMode = mode === 'video' ? 'video' : 'audio';
  const permission = beginMediaPermission(callMode);
  startCall(callMode, permission, undefined, targetConv).catch((err) => reportCallError(err));
}

export function headerCallButtonsHtml() {
  return `<button type="button" id="chatVoiceCallBtn" class="btn btn-ghost btn-sm btn-square chat-call-btn" title="Voice call" aria-label="Voice call">${CALL_VOICE_ICON}</button>`
    + `<button type="button" id="chatVideoCallBtn" class="btn btn-ghost btn-sm btn-square chat-call-btn" title="Video call" aria-label="Video call">${CALL_VIDEO_ICON}</button>`
    + `<button type="button" id="chatGroupCallBtn" class="btn btn-ghost btn-sm chat-call-btn hidden sm:inline-flex" title="Group call" aria-label="Group call">Group</button>`;
}
