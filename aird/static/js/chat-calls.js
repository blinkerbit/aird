/**
 * LiveKit voice/video for chat (media via external SFU; signaling on /ws/chat).
 */
let ctx = null;
let room = null;
let livekit = null;
let activeMode = 'audio';
let incoming = null;
let ringVibrateTimer = 0;
let ringAudio = null;
let ringWanted = '';
let ringUnlocked = false;
const ringUrls = {};
let ringAudioCtx = null;
let busyTimer = null;
let endHoldTimer = 0;
let endNoteRank = 0;
let endedCall = null;
let waitingForAnswer = false;
// The caller's microphone stays closed until someone answers. An open call
// microphone makes Windows turn other sounds down by 80% (its default), which
// left one audible ring and then near silence.
let micHeld = false;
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
let callChatId = '';
let callChatTimer = 0;
let callChatOpen = false;
let callDockGen = 0;
let callRoomName = '';
let callLimits = null;
let endedRoom = null;
let stillThereTick = 0;
// End-to-end call media (docs/build-notes/e2ee-built-H.md): the live call's encryption, and
// whose media this device can't open or won't play (identity -> {kind, at}).
let callE2ee = null;
const e2eeTrouble = new Map();
let e2eeTroubleTimer = 0;

function meName() {
  return ctx?.me || globalThis.__AIRD_CHAT_USER__ || '';
}

function ensureCallStyles() {
  const existing = document.getElementById('chatCallStyles');
  if (existing?.dataset.version === '35') return;
  existing?.remove();
  const style = document.createElement('style');
  style.id = 'chatCallStyles';
  style.dataset.version = '35';
  style.textContent = `
    .chat-call-btn.btn{min-height:2rem;height:2rem;width:2rem;padding:0}
    .chat-call-btn svg{width:16px;height:16px}
    .chat-call-incoming{position:fixed;inset:0;z-index:2147483000;display:flex !important;align-items:center;justify-content:center;padding:calc(1rem + env(safe-area-inset-top,0)) calc(1rem + env(safe-area-inset-right,0)) calc(1rem + env(safe-area-inset-bottom,0)) calc(1rem + env(safe-area-inset-left,0));background:rgba(0,0,0,.55)}
    .chat-call-pagebar{position:fixed;top:0;left:0;right:0;z-index:2147483001;display:flex !important;align-items:center;justify-content:space-between;gap:.75rem;padding:calc(.65rem + env(safe-area-inset-top,0)) calc(.8rem + env(safe-area-inset-right,0)) .65rem calc(.8rem + env(safe-area-inset-left,0));background:#111827;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.28)}
    .chat-call-pagebar p{margin:0;font-weight:700;font-size:.95rem;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chat-call-pagebar div{display:flex;gap:.45rem;flex-shrink:0;align-items:flex-end}
    .chat-call-overlay.hidden,.chat-call-incoming.hidden,.chat-call-pagebar.hidden,.chat-call-minimized.hidden,.chat-call-device-menu.hidden,.chat-call-inchat.hidden,.chat-call-react.hidden,.chat-call-reconnect.hidden,.chat-call-chat.hidden{display:none !important}
    .chat-call-incoming--ringing .chat-call-modal-card{animation:chat-call-ringbox 1s ease-in-out infinite}
    .chat-call-overlay.is-ringing .chat-call-avatar{animation:chat-call-ripple 1.6s ease-out infinite}
    @keyframes chat-call-ripple{0%{box-shadow:var(--cg-edge),0 0 0 0 rgba(255,255,255,.38)}100%{box-shadow:var(--cg-edge),0 0 0 2rem rgba(255,255,255,0)}}
    @keyframes chat-call-ringbox{50%{transform:scale(1.035);box-shadow:0 0 0 8px rgba(255,255,255,.28)}}
    .chat-call-inchat{display:flex !important;align-items:center;justify-content:space-between;gap:.75rem;margin:.65rem .75rem 0;padding:.9rem 1rem;border-radius:.9rem;background:#111827;color:#fff;position:relative;z-index:6}
    .chat-call-inchat p{margin:0;font-weight:700}
    .chat-call-inchat div{display:flex;gap:.45rem;flex-shrink:0;align-items:flex-end}
    .chat-call-modal-card{width:min(22rem,92vw);padding:1.15rem;border-radius:1.1rem;background:var(--color-base-100,#fff);text-align:center;box-shadow:0 18px 48px rgba(0,0,0,.32)}
    .chat-call-modal-actions{display:flex;flex-wrap:nowrap;justify-content:center;align-items:flex-end;gap:1rem;margin-top:.95rem}
    /* Glass: every bar is a see-through sheet with a bright top edge, over a dark wash of the theme's own colours.
       Only sheets that open for a moment blur what is behind them: a blur over live video costs a phone too much. */
    .chat-call-overlay{--cg-fill:rgba(255,255,255,.1);--cg-hover:rgba(255,255,255,.26);--cg-line:rgba(255,255,255,.16);--cg-sheet:rgba(24,27,40,.78);--cg-edge:inset 0 1px 0 rgba(255,255,255,.26);
      position:fixed;inset:0;z-index:95;display:flex !important;flex-direction:row !important;align-items:stretch !important;justify-content:flex-start !important;width:100% !important;height:100% !important;color:#fff;
      background:radial-gradient(ellipse 70% 60% at 0% 0%,color-mix(in oklab,var(--color-primary,#3b82f6) 38%,transparent),transparent 65%),radial-gradient(ellipse 60% 60% at 100% 0%,color-mix(in oklab,var(--color-secondary,#a855f7) 30%,transparent),transparent 62%),radial-gradient(ellipse 70% 60% at 100% 100%,color-mix(in oklab,var(--color-accent,#22d3ee) 22%,transparent),transparent 62%),#0c0e16 !important}
    .chat-call-main{position:relative;display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;height:100%}
    .chat-call-overlay.is-ending{align-items:center !important;justify-content:center !important}
    .chat-call-overlay.is-ending .chat-call-stage,
    .chat-call-overlay.is-ending .chat-call-controls,
    .chat-call-overlay.is-ending .chat-call-top-actions,
    .chat-call-overlay.is-ending .chat-call-mini-lead,
    .chat-call-overlay.is-ending #chatCallDeviceMenu,
    .chat-call-overlay.is-ending #chatCallReconnect,
    .chat-call-overlay.is-ending #chatCallFloats,
    .chat-call-overlay.is-ending #chatCallReactBar,
    .chat-call-overlay.is-ending #chatCallChat{display:none !important}
    .chat-call-overlay.is-ending .chat-call-top{width:100%;justify-content:center;padding:1.5rem}
    .chat-call-overlay.is-ending .chat-call-status{opacity:1;font-size:1.45rem;font-weight:750;text-align:center;letter-spacing:-.02em}
    .chat-call-top{display:flex;align-items:center;justify-content:space-between;gap:.75rem;width:100%;padding:.7rem .8rem;padding-top:calc(.7rem + env(safe-area-inset-top,0));position:relative;z-index:4}
    .chat-call-mini-lead{display:none;align-items:center;gap:.4rem;flex-shrink:0}
    .chat-call-mini-grip{display:inline-flex;align-items:center;opacity:.62;flex-shrink:0}
    .chat-call-mini-grip svg{width:.9rem;height:.9rem}
    .chat-call-status{margin:0;padding:.4rem .8rem;border-radius:999px;background:var(--cg-fill);box-shadow:var(--cg-edge);font-size:.85rem;font-weight:600;min-width:0}
    .chat-call-overlay.is-ending .chat-call-status,.chat-call-overlay.is-minimized .chat-call-status{padding:0;background:none;box-shadow:none}
    .chat-call-top-actions{display:flex;gap:.4rem}
    .chat-call-iconbtn{width:2.2rem;height:2.2rem;border:0;border-radius:999px;background:var(--cg-fill);box-shadow:var(--cg-edge);color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:1.15rem;line-height:1}
    .chat-call-iconbtn svg{width:1.05rem;height:1.05rem}
    .chat-call-device-menu{position:absolute;top:calc(3.2rem + env(safe-area-inset-top,0));right:.7rem;z-index:5;box-sizing:border-box;width:min(18rem,calc(100vw - 1.4rem));max-height:calc(100% - 3.2rem - env(safe-area-inset-top,0) - 6.5rem - env(safe-area-inset-bottom,0));overflow:auto;padding:.9rem;border-radius:1.25rem;background:var(--cg-sheet);backdrop-filter:blur(24px) saturate(1.6);border:1px solid var(--cg-line);box-shadow:var(--cg-edge),0 12px 32px rgba(0,0,0,.36);display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:.55rem}
    .chat-call-device-menu label{display:grid;gap:.25rem;font-size:.75rem;font-weight:650;text-align:left}
    .chat-call-device-menu select,.chat-call-device-menu input[type="file"]{width:100%;padding:.4rem .45rem;border-radius:.75rem;border:1px solid var(--cg-line);background:rgba(0,0,0,.34);color:#fff;font:inherit;font-size:.75rem}
    .chat-call-device-menu select:hover{background:rgba(0,0,0,.5)}
    .chat-call-device-menu option{background:#1b1e2b;color:#fff}
    .chat-call-picture-hint{font-weight:500;opacity:.72}
    #chatCallBgFileLabel.hidden{display:none !important}
    .chat-call-stage{position:relative;flex:1;width:100%;min-height:0}
    .chat-call-tile{position:absolute;overflow:hidden;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1)}
    .chat-call-tile--remote{inset:0}
    .chat-call-tile--local{right:.75rem;bottom:.75rem;width:min(46vw,18rem);aspect-ratio:16/9;border-radius:1.1rem;background:#1b1e2b;box-shadow:0 10px 28px rgba(0,0,0,.45);z-index:2;border:1px solid rgba(255,255,255,.28);touch-action:none;cursor:grab;user-select:none}
    @media (orientation: portrait) and (max-width: 1023px){
      .chat-call-tile--local{width:min(34vw,9.75rem);aspect-ratio:9/16}
    }
    @media (orientation: landscape) and (max-width: 1023px){
      .chat-call-tile--local{width:min(30vh,12rem);aspect-ratio:16/9}
    }
    .chat-call-overlay.is-device-portrait .chat-call-tile--local{width:min(34vw,9.75rem);aspect-ratio:9/16}
    .chat-call-overlay.is-device-landscape .chat-call-tile--local{width:min(30vh,12rem);aspect-ratio:16/9}
    .chat-call-overlay.is-device-portrait .chat-call-tile--local.is-pip-collapsed,
    .chat-call-overlay.is-device-landscape .chat-call-tile--local.is-pip-collapsed{width:1.75rem;height:1.75rem;aspect-ratio:auto}
    .chat-call-overlay.is-device-portrait .chat-call-tile--local video{object-fit:cover;object-position:center}
    .chat-call-overlay.is-device-landscape .chat-call-tile--local video{object-fit:cover;object-position:center}
    .chat-call-pipmin{position:absolute;top:.4rem;right:.4rem;z-index:4;width:1.75rem;height:1.75rem;padding:0;border:0;border-radius:999px;background:rgba(0,0,0,.55);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
    .chat-call-pipmin svg{width:1rem;height:1rem}
    .chat-call-pipmin .icon-show{display:none}
    .chat-call-tile--local.is-pip-collapsed{width:1.75rem;height:1.75rem;aspect-ratio:auto;border-radius:999px;background:transparent;border:0;box-shadow:none;overflow:visible}
    .chat-call-tile--local.is-pip-collapsed video,.chat-call-tile--local.is-pip-collapsed .chat-call-face,.chat-call-tile--local.is-pip-collapsed .chat-call-caption{display:none !important}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin{top:0;right:0}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin .icon-hide{display:none}
    .chat-call-tile--local.is-pip-collapsed .chat-call-pipmin .icon-show{display:block}
    .chat-call-tile video,.chat-call-video{position:absolute;inset:0;z-index:0;width:100% !important;height:100% !important;max-height:none !important;border-radius:0 !important;object-fit:cover;background:transparent;display:block}
    .chat-call-stage.is-fit .chat-call-tile--remote video{object-fit:contain !important;width:var(--call-vw,100%) !important;height:var(--call-vh,100%) !important;max-width:100% !important;max-height:100% !important;inset:auto !important;left:50% !important;top:50% !important;transform:translate(-50%,-50%) !important}
    /* Self-view like a mirror; remote stays true-sided so text/gestures match the other person. */
    .chat-call-tile--local video,.chat-call-video--mirror{-webkit-transform:scaleX(-1) !important;transform:scaleX(-1) !important}
    .chat-call-overlay.is-self-stage .chat-call-tile--local,
    .chat-call-overlay.is-self-stage.is-device-portrait .chat-call-tile--local,
    .chat-call-overlay.is-self-stage.is-device-landscape .chat-call-tile--local{inset:.4rem;left:.4rem;top:.4rem;right:.4rem;bottom:.4rem;width:auto;height:auto;max-width:none;max-height:none;aspect-ratio:auto !important;z-index:1;cursor:pointer}
    .chat-call-overlay.is-self-stage .chat-call-tile--local video,.chat-call-overlay.is-self-stage .chat-call-video--mirror{-webkit-transform:none !important;transform:none !important}
    .chat-call-overlay.is-self-stage .chat-call-stage.is-fit .chat-call-tile--local video{object-fit:contain !important;width:var(--call-vw,100%) !important;height:var(--call-vh,100%) !important;max-width:100% !important;max-height:100% !important;inset:auto !important;left:50% !important;top:50% !important;-webkit-transform:translate(-50%,-50%) !important;transform:translate(-50%,-50%) !important}
    .chat-call-overlay.is-self-stage .chat-call-remote-grid{display:block;position:absolute;inset:auto .75rem .75rem auto;width:min(34vw,11rem);height:auto;aspect-ratio:16/9;z-index:3;padding:0;border-radius:.85rem;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,.45);cursor:pointer}
    .chat-call-overlay.is-self-stage .chat-call-remote-grid .chat-call-tile--remote{display:none !important;position:absolute !important;inset:0 !important;place-self:stretch !important;width:auto !important;height:auto !important;max-width:none;max-height:none !important;aspect-ratio:auto !important}
    .chat-call-overlay.is-self-stage .chat-call-remote-grid .chat-call-tile--remote.is-stage-pip{display:block !important}
    .chat-call-face{position:absolute;inset:0;z-index:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.55rem;padding:.6rem;text-align:center}
    .chat-call-avatar{display:inline-flex;align-items:center;justify-content:center;width:6rem;height:6rem;border-radius:50%;flex:0 0 auto;background:linear-gradient(150deg,oklch(62% .13 var(--who,255)),oklch(44% .13 var(--who,255)));box-shadow:var(--cg-edge),0 10px 28px rgba(0,0,0,.35);color:#fff;font-size:2.2rem;font-weight:700;letter-spacing:-.02em}
    .chat-call-avatar:empty{display:none}
    .chat-call-tile--local .chat-call-avatar{width:3rem;height:3rem;font-size:1.15rem}
    .chat-call-overlay.is-self-stage .chat-call-remote-grid .chat-call-avatar{width:2.4rem;height:2.4rem;font-size:1rem}
    .chat-call-face-name{font-weight:650;font-size:1.35rem;letter-spacing:-.02em}
    .chat-call-tile--local .chat-call-face-name{font-size:.95rem}
    .chat-call-tile.has-video .chat-call-face{display:none}
    .chat-call-tile:not(.has-video) > video{visibility:hidden}
    .chat-call-caption{display:none;position:absolute;left:.6rem;bottom:.6rem;z-index:1;align-items:center;gap:.4rem;max-width:calc(100% - 1.1rem);padding:.25rem .65rem;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(16,18,28,.62);font-size:.78rem;font-weight:600}
    .chat-call-tile.has-video .chat-call-caption{display:flex}
    .chat-call-caption span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chat-call-tile.is-speaking{border-color:#86efac;box-shadow:0 0 0 2px #86efac,0 0 26px rgba(134,239,172,.34)}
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
    .chat-call-ctrl .chat-call-ctrl-icon,.chat-call-iconbtn,.chat-call-react button{transition:transform .12s ease,box-shadow .12s ease,filter .12s ease,background .12s ease}
    .chat-call-ctrl.is-down .chat-call-ctrl-icon,.chat-call-iconbtn.is-down,.chat-call-react button.is-down{transform:scale(.86);filter:brightness(1.45)}
    .chat-call-ctrl.is-ack .chat-call-ctrl-icon,.chat-call-iconbtn.is-ack,.chat-call-react button.is-ack{box-shadow:0 0 0 3px #fff}
    .chat-call-ctrl.is-busy{pointer-events:none}
    .chat-call-ctrl.is-busy .chat-call-ctrl-icon{animation:chat-call-busy .7s ease infinite}
    @keyframes chat-call-busy{50%{transform:scale(.88);opacity:.55}}
    .chat-call-ctrl.hidden{display:none !important}
    .chat-call-ctrl-icon{width:2.75rem;height:2.75rem;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:var(--cg-fill,rgba(255,255,255,.16));box-shadow:var(--cg-edge,none);color:#fff;flex:0 0 auto}
    .chat-call-ctrl:hover .chat-call-ctrl-icon,.chat-call-iconbtn:hover,.chat-call-react button:hover{background:var(--cg-hover,rgba(255,255,255,.28))}
    .chat-call-react button:hover{transform:translateY(-2px) scale(1.12)}
    .chat-call-ctrl:focus-visible,.chat-call-overlay select:focus-visible{outline:none}
    .chat-call-ctrl:focus-visible .chat-call-ctrl-icon,.chat-call-iconbtn:focus-visible,.chat-call-pipmin:focus-visible,.chat-call-react button:focus-visible,.chat-call-overlay select:focus-visible{outline:2px solid #93c5fd;outline-offset:2px}
    .chat-call-ctrl-icon svg{width:1.2rem;height:1.2rem;display:block}
    .chat-call-ctrl-label{display:block;max-width:100%;font-size:.62rem;font-weight:700;letter-spacing:.01em;line-height:1.15;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .chat-call-ctrl[aria-pressed="true"] .chat-call-ctrl-icon,.chat-call-ctrl--answer .chat-call-ctrl-icon{background:var(--color-primary);color:var(--color-primary-content,#fff)}
    .chat-call-ctrl--danger .chat-call-ctrl-icon,.chat-call-ctrl--danger[aria-pressed="true"] .chat-call-ctrl-icon{background:var(--color-error);color:var(--color-error-content,#fff)}
    .chat-call-ctrl[aria-pressed="true"]:hover .chat-call-ctrl-icon,.chat-call-ctrl--answer:hover .chat-call-ctrl-icon,.chat-call-ctrl--danger:hover .chat-call-ctrl-icon{filter:brightness(1.12)}
    .chat-call-route-toast{position:absolute;left:50%;top:42%;z-index:8;transform:translate(-50%,-40%);padding:.5rem .95rem;border-radius:.75rem;background:rgba(0,0,0,.78);color:#fff;font-size:1.05rem;font-weight:700;letter-spacing:.01em;pointer-events:none;opacity:0;transition:opacity .2s ease}
    .chat-call-route-toast.is-on{opacity:1}
    .chat-call-controls{display:flex;flex-wrap:nowrap;align-items:flex-end;justify-content:center;align-self:center;gap:.4rem;max-width:calc(100% - 1rem - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px));min-width:0;box-sizing:border-box;position:relative;z-index:6;margin:.5rem 0 calc(.6rem + env(safe-area-inset-bottom,0px));padding:.55rem .8rem .5rem;border-radius:1.75rem;background:var(--cg-fill);border:1px solid var(--cg-line);box-shadow:var(--cg-edge),0 12px 32px rgba(0,0,0,.36)}
    .chat-call-overlay.is-minimized .chat-call-controls{align-self:auto;max-width:none;margin:0;border:0;border-radius:0;background:none;box-shadow:none}
    .chat-call-controls-scroll{display:flex;flex:0 1 auto;flex-wrap:nowrap;align-items:flex-end;gap:.35rem;min-width:0;max-width:100%;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}
    .chat-call-controls-scroll::-webkit-scrollbar{display:none}
    .chat-call-controls > .chat-call-ctrl--danger{flex:0 0 auto}
    .chat-call-minimized-pulse{width:.55rem;height:.55rem;border-radius:50%;background:#4ade80;flex-shrink:0}
    @keyframes chat-call-pulse{50%{opacity:.35}}
    .chat-call-overlay:not(.is-minimized) #chatCallExpandBtn{display:none !important}
    .chat-call-overlay.is-minimized{position:fixed !important;inset:auto !important;top:4.75rem !important;right:1rem !important;left:auto !important;bottom:auto !important;width:min(17.5rem,calc(100vw - 2rem)) !important;height:min(11.5rem,calc(100vh - 8rem)) !important;max-width:calc(100vw - 2rem) !important;max-height:calc(100vh - 8rem) !important;z-index:2147483000;touch-action:none;user-select:none;cursor:grab;border:1px solid rgba(255,255,255,.16);box-shadow:0 14px 36px rgba(0,0,0,.42)}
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
    .chat-call-overlay.is-minimized #chatCallChat,
    .chat-call-overlay.is-minimized #chatCallChatBtn,
    .chat-call-overlay.is-minimized .chat-call-ctrl-label,
    .chat-call-overlay.is-minimized .chat-call-pipmin,
    .chat-call-overlay.is-minimized .chat-call-caption{display:none !important}
    .chat-call-overlay.is-minimized .chat-call-ctrl{width:2.15rem;min-width:2.15rem;gap:0}
    .chat-call-overlay.is-minimized .chat-call-ctrl-icon{width:2.15rem;height:2.15rem}
    .chat-call-overlay.is-minimized .chat-call-ctrl-icon svg{width:1rem;height:1rem}
    .chat-call-overlay.is-minimized.is-audio-mini{flex-direction:row !important;align-items:center !important;justify-content:space-between !important;gap:.6rem;width:auto !important;min-width:min(17.5rem,calc(100vw - 1.25rem));max-width:min(24rem,calc(100vw - 1.25rem));height:auto !important;padding:.42rem .5rem .42rem .75rem;border-radius:999px;background:rgba(21,24,35,.86) !important;backdrop-filter:blur(20px) saturate(1.6)}
    .chat-call-overlay.is-minimized .chat-call-main{width:100%;height:100%}
    .chat-call-overlay.is-minimized.is-audio-mini .chat-call-main{flex-direction:row;align-items:center;justify-content:space-between;gap:.6rem;width:auto;height:auto}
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
    .chat-call-overlay.is-minimized.is-video-mini .chat-call-remote-grid .chat-call-tile--remote{position:absolute !important;inset:0 !important;place-self:stretch !important;width:auto !important;height:auto !important;max-height:none !important;border:0;border-radius:0 !important;display:none !important}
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
    .chat-call-e2ee{display:none;align-items:center;gap:.3rem;flex-shrink:0;padding:.15rem .5rem;border-radius:999px;background:rgba(74,222,128,.16);color:#bbf7d0;font-size:.7rem;font-weight:750;cursor:help;transition:background .12s,box-shadow .12s}
    .chat-call-e2ee.is-on{display:inline-flex}
    .chat-call-e2ee:hover{background:rgba(74,222,128,.28);box-shadow:0 0 0 2px rgba(187,247,208,.25)}
    .chat-call-e2ee:focus-visible{outline:2px solid #93c5fd;outline-offset:2px}
    .chat-call-e2ee-note{margin:0;padding:.4rem .7rem;background:#7c2d12;color:#fff;font-size:.8rem;font-weight:700;text-align:center}
    .chat-call-e2ee-note.hidden{display:none !important}
    .chat-call-e2ee-bad{display:none;position:absolute;z-index:3;left:50%;bottom:2.4rem;transform:translateX(-50%);padding:.2rem .5rem;border-radius:999px;background:#7c2d12;color:#fff;font-size:.72rem;font-weight:700;white-space:nowrap}
    .chat-call-tile.is-e2ee-bad .chat-call-e2ee-bad{display:inline-flex}
    .chat-call-reconnect{margin:0;padding:.4rem .7rem;background:#7f1d1d;color:#fff;font-size:.8rem;font-weight:700;text-align:center}
    .chat-call-limit{margin:0;padding:.4rem .7rem;background:#78350f;color:#fff;font-size:.8rem;font-weight:700;text-align:center}
    .chat-call-limit.hidden,.chat-call-still.hidden{display:none !important}
    .chat-call-still{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:30;width:min(22rem,calc(100% - 2rem));padding:1.2rem 1.3rem;border-radius:1.25rem;background:var(--cg-sheet);backdrop-filter:blur(24px) saturate(1.6);color:#fff;border:1px solid var(--cg-line);box-shadow:var(--cg-edge),0 12px 32px rgba(0,0,0,.36);text-align:center}
    .chat-call-still h2{margin:0 0 .35rem;font-size:1.1rem}
    .chat-call-still p{margin:0 0 .9rem;font-size:.85rem;color:#d1d5db}
    .chat-call-still-actions{display:flex;gap:.6rem;justify-content:center}
    .chat-call-still-actions button{min-width:6.5rem;padding:.55rem 1rem;border-radius:999px;border:1px solid transparent;font-weight:700;font-size:.9rem;cursor:pointer;transition:filter .12s,transform .08s,box-shadow .12s}
    .chat-call-still-actions button:hover{filter:brightness(1.12);box-shadow:0 0 0 3px rgba(255,255,255,.14)}
    .chat-call-still-actions button:active{transform:scale(.96)}
    .chat-call-still-actions button:focus-visible{outline:2px solid #93c5fd;outline-offset:2px}
    .chat-call-still-actions button:disabled{opacity:.6;cursor:progress}
    .chat-call-still-stay{background:#2563eb;color:#fff}
    .chat-call-still-leave{background:transparent;color:#fff;border-color:rgba(255,255,255,.4) !important}
    .chat-call-remote-grid{position:absolute;inset:0;display:grid;gap:.4rem;padding:.4rem;min-width:0;min-height:0}
    .chat-call-remote-grid .chat-call-tile--remote{position:absolute;inset:.4rem;border-radius:1.25rem}
    /* Two or three people share the stage: side by side when there is room, else one above the other, never cut off. */
    .chat-call-remote-grid.is-multi:not(.is-screenshare):not(.is-pinned):not(.is-speaker){grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr));grid-auto-rows:minmax(0,1fr);gap:.6rem;padding:.6rem}
    .chat-call-remote-grid.is-multi:not(.is-screenshare):not(.is-pinned):not(.is-speaker) .chat-call-tile--remote{position:relative;inset:auto;place-self:center;width:100%;max-height:100%;aspect-ratio:16/9;border-radius:1.25rem}
    .chat-call-remote-grid.is-screenshare.is-multi,.chat-call-remote-grid.is-pinned.is-multi,.chat-call-remote-grid.is-speaker.is-multi{display:grid;grid-template-columns:repeat(auto-fit,minmax(7.5rem,1fr));grid-template-rows:minmax(0,1fr) 6.5rem;grid-auto-rows:6.5rem}
    .chat-call-remote-grid.is-screenshare.is-multi .chat-call-tile--screen,.chat-call-remote-grid.is-pinned.is-multi .chat-call-tile.is-pinned,.chat-call-remote-grid.is-speaker.is-multi .chat-call-tile.is-featured{grid-column:1 / -1;grid-row:1;height:auto;width:auto;aspect-ratio:auto}
    .chat-call-remote-grid.is-screenshare.is-multi .chat-call-tile--remote:not(.chat-call-tile--screen),.chat-call-remote-grid.is-pinned.is-multi .chat-call-tile--remote:not(.is-pinned),.chat-call-remote-grid.is-speaker.is-multi .chat-call-tile--remote:not(.is-featured){width:auto;height:100%;justify-self:center;aspect-ratio:16/9}
    .chat-call-quality{width:.5rem;height:.5rem;border-radius:50%;background:rgba(255,255,255,.35);flex-shrink:0}
    .chat-call-tile[data-quality="excellent"] .chat-call-quality,.chat-call-tile[data-quality="good"] .chat-call-quality{background:#4ade80}
    .chat-call-tile[data-quality="poor"] .chat-call-quality{background:#fbbf24}
    .chat-call-tile[data-quality="lost"] .chat-call-quality{background:#f87171}
    .chat-call-paused,.chat-call-hand{display:none;position:absolute;z-index:2;padding:.2rem .45rem;border-radius:999px;background:rgba(0,0,0,.62);font-size:.72rem;font-weight:700}
    .chat-call-paused{left:50%;top:50%;transform:translate(-50%,-50%)}
    .chat-call-hand{top:.45rem;left:.45rem}
    .chat-call-tile.is-paused .chat-call-paused,.chat-call-tile.is-hand .chat-call-hand{display:inline-flex}
    .chat-call-react{position:absolute;left:50%;bottom:calc(6.2rem + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:7;display:flex;gap:.2rem;padding:.35rem .5rem;border-radius:999px;background:var(--cg-sheet);backdrop-filter:blur(24px) saturate(1.6);border:1px solid var(--cg-line);box-shadow:var(--cg-edge),0 12px 32px rgba(0,0,0,.36)}
    .chat-call-react button{width:2.1rem;height:2.1rem;border:0;border-radius:999px;background:transparent;color:#fff;font-size:1.15rem;cursor:pointer}
    .chat-call-floats{position:absolute;left:0;right:0;bottom:7rem;z-index:8;pointer-events:none}
    .chat-call-chat{display:none;flex-direction:column;flex:0 0 min(26rem,42vw);width:min(26rem,42vw);align-self:stretch;margin:.6rem .6rem .6rem 0;min-width:0;min-height:0;border-radius:1.25rem;background:var(--glass-solid,var(--color-base-100,#fff));color:var(--color-base-content,#111);box-shadow:0 12px 32px rgba(0,0,0,.36);overflow:hidden}
    .chat-call-overlay.is-chat-open .chat-call-chat{display:flex}
    .chat-call-chat header{display:flex;align-items:center;justify-content:space-between;gap:.5rem;height:3.2rem;padding:0 .7rem;font-weight:700;border-bottom:1px solid var(--chat-line,rgba(0,0,0,.1));background:color-mix(in oklch,var(--color-base-200,#eee) 55%,var(--color-base-100,#fff))}
    .chat-call-chat .chat-call-iconbtn{background:transparent;color:inherit}
    .chat-call-thread{flex:1;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:hidden}
    .chat-call-thread .chat-thread-body{flex:1;min-height:0;background:var(--color-base-100,#fff)}
    @media (max-width: 700px){
      .chat-call-chat{flex-basis:min(18.5rem,48vw);width:min(18.5rem,48vw)}
    }
    .chat-call-float{position:absolute;left:50%;font-size:1.7rem;animation:chat-call-pop 1.3s ease forwards}
    @keyframes chat-call-pop{to{transform:translate(-50%,-2.4rem);opacity:0}}
    .chat-call-overlay.is-minimized .chat-call-avatar{width:2.6rem;height:2.6rem;font-size:1.05rem}
    .chat-call-overlay.is-minimized .chat-call-tile--local .chat-call-avatar{display:none}
    @media (max-width: 700px){
      .chat-call-overlay:not(.is-minimized) .chat-call-controls-scroll{padding-right:1.4rem;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 1.6rem),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 1.6rem),transparent)}
    }
    @media (prefers-reduced-transparency: reduce){
      .chat-call-overlay{--cg-fill:#2b2f3f;--cg-hover:#3b4056;--cg-sheet:#1b1e2b}
      .chat-call-overlay.is-minimized.is-audio-mini{background:#151823 !important}
    }
    @media (prefers-reduced-motion: reduce){
      .chat-call-overlay *,.chat-call-incoming *{animation-duration:.01ms !important;animation-iteration-count:1 !important;transition-duration:.01ms !important}
      .chat-call-float{animation:chat-call-pop 1.3s step-end forwards !important}
    }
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
const CHAT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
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

function ackControl(btn) {
  if (!btn) return;
  btn.classList.remove('is-down');
  btn.classList.add('is-ack');
  setTimeout(() => btn.classList.remove('is-ack'), 240);
}

async function withControlFeedback(btn, work) {
  if (btn?.classList.contains('is-busy')) return;
  btn?.classList.add('is-busy');
  btn?.setAttribute('aria-busy', 'true');
  try {
    await work();
    ackControl(btn);
  } catch (err) {
    if (err?.message) setStatus(String(err.message));
  } finally {
    btn?.classList.remove('is-busy');
    btn?.removeAttribute('aria-busy');
  }
}

function bindControlPress(root) {
  const hit = (event) => event.target.closest('.chat-call-ctrl, .chat-call-iconbtn, .chat-call-react button, .chat-call-chat button');
  root.addEventListener('pointerdown', (event) => {
    const btn = hit(event);
    if (!btn || btn.classList.contains('is-busy')) return;
    btn.classList.add('is-down');
  });
  const release = () => root.querySelectorAll('.is-down').forEach((btn) => btn.classList.remove('is-down'));
  root.addEventListener('pointerup', release);
  root.addEventListener('pointercancel', release);
  root.addEventListener('pointerleave', release);
}

/** Up to two letters for a face without video: "Ana Alvarez" is AA, "ben" is B. */
export function callInitials(name) {
  const words = String(name || '').split(' · ')[0].split(/[\s._-]+/).filter(Boolean);
  const picked = words.length > 1 ? [words[0], words.at(-1)] : words;
  return picked.map((word) => [...word][0].toUpperCase()).join('');
}

/** A steady colour for a name, as a hue: the same person looks the same in every call. */
export function callHue(name) {
  let hue = 0;
  for (const char of String(name || '')) hue = (hue * 31 + char.codePointAt(0)) % 360;
  return hue;
}

function tileMarkup(which, name) {
  const safe = escapeHtml(name);
  const mute = muteIcon();
  const pip = which === 'local'
    ? `<button type="button" class="chat-call-pipmin" aria-label="Minimize your video">${CALL_MINIMIZE_ICON}</button>`
    : '';
  return `
    <div class="chat-call-face">
      <span class="chat-call-avatar" aria-hidden="true">${escapeHtml(callInitials(name))}</span>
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
    <span class="chat-call-e2ee-bad"></span>
    ${pip}`;
}

const GRIP_ICON = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="3.5" r="1.2"/><circle cx="11" cy="3.5" r="1.2"/><circle cx="5" cy="8" r="1.2"/><circle cx="11" cy="8" r="1.2"/><circle cx="5" cy="12.5" r="1.2"/><circle cx="11" cy="12.5" r="1.2"/></svg>';
const MINI_POS_KEY = 'aird.call.miniPos.v3';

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

function pinMiniCall(overlay, pos) {
  overlay.style.setProperty('right', 'auto', 'important');
  overlay.style.setProperty('bottom', 'auto', 'important');
  overlay.style.setProperty('left', `${pos.left}px`, 'important');
  overlay.style.setProperty('top', `${pos.top}px`, 'important');
}

function clearMiniCallPin(overlay) {
  if (!overlay) return;
  overlay.style.removeProperty('left');
  overlay.style.removeProperty('top');
  overlay.style.removeProperty('right');
  overlay.style.removeProperty('bottom');
}

function miniBoxSize(overlay) {
  const { width: vw, height: vh } = viewportBounds();
  const rect = overlay.getBoundingClientRect();
  const video = overlay.classList.contains('is-video-mini') || activeMode === 'video';
  let w = rect.width;
  let h = rect.height;
  if (!w || w > vw * 0.85) w = video ? 280 : 288;
  if (!h || h > vh * 0.85) h = video ? 184 : 56;
  return {
    w: Math.min(w, Math.max(120, vw - 20)),
    h: Math.min(h, Math.max(48, vh - 20)),
    vw,
    vh,
  };
}

function placeMinimizedOverlay(overlay) {
  if (!overlay || !callMinimized || overlay.classList.contains('is-dragging')) return;
  const { w, h, vw, vh } = miniBoxSize(overlay);
  const saved = readSavedMiniPos();
  const dockWin = document.querySelector('#airdChatDock .chat-dock-window:not(.hidden)');
  const dockRect = dockWin ? dockWin.getBoundingClientRect() : null;
  const pos = saved
    ? clampMiniCallPosition(saved, w, h, vw, vh, 10)
    : defaultMiniCallPosition(w, h, vw, vh, dockRect);
  pinMiniCall(overlay, pos);
}

function bindMiniResizeWatch() {
  if (miniResizeBound) return;
  miniResizeBound = true;
  const reflow = () => {
    if (!callMinimized) return;
    const overlay = document.getElementById('chatCallOverlay');
    if (!overlay || overlay.classList.contains('is-dragging')) return;
    placeMinimizedOverlay(overlay);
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
    if (event.target.closest('button, select, input, label, a, textarea')) return;
    const rect = overlay.getBoundingClientRect();
    drag = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseLeft: rect.left,
      baseTop: rect.top,
      moved: false,
    };
    try { overlay.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  });
  overlay.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId || !callMinimized) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    if (!drag.moved) {
      drag.moved = true;
      overlay.classList.add('is-dragging');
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
    pinMiniCall(overlay, pos);
  });
  const finishDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const wasMoved = drag.moved;
    if (wasMoved) {
      suppressClickUntil = Date.now() + 250;
      const rect = overlay.getBoundingClientRect();
      const pos = { left: Math.round(rect.left), top: Math.round(rect.top) };
      writeSavedMiniPos(pos);
      pinMiniCall(overlay, pos);
    }
    drag = null;
    overlay.classList.remove('is-dragging');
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
  let suppressSelfClick = 0;
  tile.addEventListener('pointerdown', (event) => {
    if (callMinimized || selfOnStage || event.target.closest('button')) return;
    const rect = tile.getBoundingClientRect();
    const bounds = stage.getBoundingClientRect();
    drag = {
      id: event.pointerId,
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      ox: bounds.left,
      oy: bounds.top,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
    tile.setPointerCapture(event.pointerId);
  });
  tile.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (Math.abs(event.clientX - drag.x) > 8 || Math.abs(event.clientY - drag.y) > 8) drag.moved = true;
    if (!drag.moved) return;
    place(event.clientX - drag.ox - drag.dx, event.clientY - drag.oy - drag.dy);
  });
  const endDrag = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.moved) suppressSelfClick = Date.now() + 250;
    drag = null;
  };
  tile.addEventListener('pointerup', endDrag);
  tile.addEventListener('pointercancel', endDrag);
  tile.addEventListener('click', (event) => {
    if (callMinimized || event.target.closest('button') || Date.now() < suppressSelfClick) return;
    applySelfStage(!selfOnStage);
  });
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
  if (existing && existing.dataset.version === '20') {
    syncDeviceCallOrientation();
    return existing;
  }
  existing?.remove();
  const el = document.createElement('div');
  el.id = 'chatCallOverlay';
  el.className = 'chat-call-overlay hidden';
  el.innerHTML = `
    <div class="chat-call-main">
    <header class="chat-call-top">
      <span class="chat-call-mini-lead" aria-hidden="true">
        <span class="chat-call-mini-grip">${GRIP_ICON}</span>
        <span class="chat-call-minimized-pulse"></span>
      </span>
      <p id="chatCallStatus" class="chat-call-status">Connecting…</p>
      <span id="chatCallRec" class="chat-call-rec"><i></i>REC</span>
      <span id="chatCallE2ee" class="chat-call-e2ee" tabindex="0" title="Only the people in this call can see and hear it. The server can't.">🔒 End-to-end encrypted</span>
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
          <option value="sharper">Sharper</option>
        </select>
        <span id="chatCallPictureHint" class="chat-call-picture-hint"></span>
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
    <p id="chatCallLimitNote" class="chat-call-limit hidden" role="status"></p>
    <p id="chatCallE2eeNote" class="chat-call-e2ee-note hidden" role="alert"></p>
    <div id="chatCallStillThere" class="chat-call-still hidden" role="alertdialog" aria-labelledby="chatCallStillTitle" aria-describedby="chatCallStillText">
      <h2 id="chatCallStillTitle">Are you still there?</h2>
      <p id="chatCallStillText">You're the only one in this call.</p>
      <div class="chat-call-still-actions">
        <button type="button" id="chatCallStayBtn" class="chat-call-still-stay">Stay</button>
        <button type="button" id="chatCallLeaveBtn" class="chat-call-still-leave">Leave</button>
      </div>
    </div>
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
        ${callCtrlButton('chatCallChatBtn', 'Chat', CHAT_ICON, '', 'aria-pressed="false" aria-label="Chat"')}
        ${callCtrlButton('chatCallHearBtn', 'Sound', SPEAKER_ICON, 'hidden', 'aria-label="Speaker"')}
        ${callCtrlButton('chatCallExpandBtn', 'Open', OPEN_ICON, '', 'title="Expand call" aria-label="Expand call"')}
      </div>
      ${callCtrlButton('chatCallHangupBtn', 'End', HANGUP_ICON, 'chat-call-ctrl--danger', 'aria-label="End call"')}
    </div>
    </div>
    <aside id="chatCallChat" class="chat-call-chat" hidden>
      <header><span id="chatCallChatTitle">Chat</span><button type="button" id="chatCallChatClose" class="chat-call-iconbtn" aria-label="Close chat">×</button></header>
      <div id="chatCallThread" class="chat-call-thread"></div>
    </aside>`;
  el.dataset.version = '20';
  document.body.appendChild(el);
  el.querySelector('#chatCallHangupBtn')?.addEventListener('click', () => { void hangUp(); });
  el.querySelector('#chatCallStayBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    void stayInCall(event.currentTarget);
  });
  el.querySelector('#chatCallLeaveBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    aloneWatch.stop();
    void hangUp();
  });
  wireSelfPreview(el);
  wireMinimizedOverlayDrag(el);
  bindMiniResizeWatch();
  el.querySelector('#chatCallMinimizeBtn')?.addEventListener('click', () => {
    closeDeviceMenu();
    void enterCallPip();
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
  bindControlPress(el);
  el.querySelector('#chatCallRouteBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => switchAudioRoute(audioRoute === 'speaker' ? 'headset' : 'speaker'));
  });
  el.querySelector('#chatCallHearBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => enableCallSound());
  });
  el.querySelector('#chatCallModeBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => setCallMode(activeMode === 'video' ? 'audio' : 'video'));
  });
  el.querySelector('#chatCallCamBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => toggleCamera());
  });
  el.querySelector('#chatCallShareBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => toggleScreenShare());
  });
  el.querySelector('#chatCallHandBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => toggleHand());
  });
  el.querySelector('#chatCallChatBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    ackControl(event.currentTarget);
    closeReactBar();
    void openCallChat();
  });
  el.querySelector('#chatCallChatClose')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setCallChatOpen(false);
  });
  el.querySelector('#chatCallReactBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    closeDeviceMenu();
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
    if (selfOnStage) {
      applySelfStage(false);
      return;
    }
    if (event.target.closest('button') || callMinimized) return;
    const tile = event.target.closest('.chat-call-tile--remote');
    if (!tile?.dataset.identity) return;
    const next = !tile.classList.contains('is-pinned');
    el.querySelectorAll('.chat-call-tile.is-pinned').forEach((node) => node.classList.remove('is-pinned'));
    tile.classList.toggle('is-pinned', next);
    layoutStage();
  });
  el.querySelector('#chatCallMuteBtn')?.addEventListener('click', (event) => {
    void withControlFeedback(event.currentTarget, () => toggleMute());
  });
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
  syncDeviceCallOrientation();
  return el;
}

function closeDeviceMenu() {
  document.getElementById('chatCallDeviceMenu')?.classList.add('hidden');
}

function closeReactBar() {
  document.getElementById('chatCallReactBar')?.classList.add('hidden');
}

function toggleDeviceMenu() {
  const menu = document.getElementById('chatCallDeviceMenu');
  if (!menu) return;
  const open = menu.classList.contains('hidden');
  closeReactBar();
  menu.classList.toggle('hidden', !open);
  if (open) void refreshDeviceSelectors();
}

function canMinimizeCall() {
  return Boolean(room || phase === 'outgoing' || phase === 'joining' || phase === 'live');
}

function renderCallStatus() {
  emitCallState();
  const el = document.getElementById('chatCallStatus');
  if (!el) return;
  const shown = localMediaNote ? `${rawCallStatus} · ${localMediaNote}` : rawCallStatus;
  if (!callMinimized) {
    el.textContent = shown;
    return;
  }
  const peer = otherLabel();
  if (rawCallStatus === 'Video call') el.textContent = `Video · ${peer}`;
  else if (rawCallStatus === 'Voice call') el.textContent = `Voice · ${peer}`;
  else el.textContent = `${rawCallStatus || 'On a call'} · ${peer}`;
}

function syncCallPip() {}

function closeCallPip() {
  const shown = document.pictureInPictureElement;
  if (shown && typeof document.exitPictureInPicture === 'function') {
    document.exitPictureInPicture().catch(() => {});
  }
  document.getElementById('chatCallOverlay')?.classList.remove('is-pip-away');
}

async function enterCallPip() {
  if (window.AndroidHost && typeof window.AndroidHost.enterPipMode === 'function') {
    try {
      window.AndroidHost.enterPipMode();
      return;
    } catch { /* shrink on the page instead */ }
  }
  setCallMinimized(true);
}

function lockCallVideo(node) {
  if (!node) return;
  node.setAttribute('playsinline', '');
  node.controls = false;
  if (node.dataset.pipHook === '1') return;
  node.dataset.pipHook = '1';
  node.addEventListener('leavepictureinpicture', () => {
    if (phase === 'idle' || !callMinimized) return;
    const overlay = document.getElementById('chatCallOverlay');
    if (overlay) placeMinimizedOverlay(overlay);
  });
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
    clearMiniCallPin(overlay);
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
  applyCallChatDock();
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

function wavBlob(samples, rate) {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const write = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1, offset += 2) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function ringUrl(kind) {
  if (ringUrls[kind]) return ringUrls[kind];
  const rate = 22050;
  const ringback = kind === 'ringback';
  const tone = ringback ? 1.15 : 0.42;
  const gap = 0.18;
  const tail = ringback ? 2.4 : 1.5;
  const bursts = ringback ? 1 : 2;
  const total = bursts * tone + (bursts - 1) * gap + tail;
  const count = Math.floor(rate * total);
  const samples = new Float32Array(count);
  for (let burst = 0; burst < bursts; burst += 1) {
    const start = Math.floor(rate * burst * (tone + gap));
    const end = Math.floor(rate * (burst * (tone + gap) + tone));
    for (let i = start; i < end && i < count; i += 1) {
      const t = i / rate;
      const edge = Math.min(1, (i - start) / 180, (end - i) / 180);
      samples[i] = (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t)) * 0.45 * edge;
    }
  }
  ringUrls[kind] = URL.createObjectURL(wavBlob(samples, rate));
  return ringUrls[kind];
}

function ringElement() {
  if (ringAudio) return ringAudio;
  ringAudio = document.createElement('audio');
  ringAudio.id = 'chatCallRingtone';
  ringAudio.setAttribute('playsinline', '');
  ringAudio.preload = 'auto';
  ringAudio.loop = true;
  ringAudio.volume = 1;
  document.body.appendChild(ringAudio);
  return ringAudio;
}

function playRing() {
  if (!ringWanted) return;
  const el = ringElement();
  const src = ringUrl(ringWanted);
  if (el.getAttribute('src') !== src) el.src = src;
  const attempt = el.play();
  attempt?.catch?.(() => { beepRing(); });
}

// The ring is a short looping sound. Joining the call (the microphone opening
// on the caller's side), another sound or the phone's audio focus can pause it,
// and nothing started it again: one ring, then quiet. While a call rings, this
// starts it again, and if the browser will not play the sound, beeps through
// Web Audio instead.
let ringKeeper = 0;
let beepAt = 0;
// The server gives up on a ring after 47 s (45 s plus grace) and calls it missed. A page that never hears how the
// call ended (signed out, socket down, the push lost) stops by itself a little later instead of ringing for ever.
export const INCOMING_RING_LIMIT_MS = 50000;
let incomingLimitTimer = 0;

function keepRinging() {
  clearInterval(ringKeeper);
  ringKeeper = setInterval(() => {
    if (!ringWanted) {
      clearInterval(ringKeeper);
      ringKeeper = 0;
      return;
    }
    const el = ringAudio;
    if (!el || el.paused || el.ended) playRing();
  }, 1000);
}

function beepRing() {
  if (!ringWanted || !ringAudioCtx) return;
  const ctx = ringAudioCtx;
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  const now = ctx.currentTime;
  const period = ringWanted === 'ringback' ? 3.5 : 2.1;
  if (now < beepAt) return;
  beepAt = now + period;
  try {
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    const bursts = ringWanted === 'ringback' ? [[0, 1.15]] : [[0, 0.42], [0.6, 0.42]];
    for (const [at, length] of bursts) {
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.25, now + at + 0.01);
      gain.gain.setValueAtTime(0.25, now + at + length - 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + length);
      for (const hz of [440, 480]) {
        const tone = ctx.createOscillator();
        tone.frequency.value = hz;
        tone.connect(gain);
        tone.start(now + at);
        tone.stop(now + at + length);
      }
    }
  } catch { /* no audio at all */ }
}

function unlockRingAudio() {
  primeAudio();
  if (ringWanted) {
    playRing();
    ringUnlocked = true;
    return;
  }
  if (ringUnlocked) return;
  ringUnlocked = true;
  const el = ringElement();
  if (!el.src) el.src = ringUrl('incoming');
  const attempt = el.play();
  const settle = () => {
    if (ringWanted) return;
    el.pause();
    try { el.currentTime = 0; } catch { /* not ready */ }
  };
  if (attempt?.then) attempt.then(settle).catch(() => { ringUnlocked = false; });
  else settle();
}

function bindRingUnlock() {
  if (globalThis.__AIRD_RING_UNLOCK__) return;
  globalThis.__AIRD_RING_UNLOCK__ = true;
  const kick = () => { unlockRingAudio(); };
  document.addEventListener('pointerdown', kick, true);
  document.addEventListener('keydown', kick, true);
}

function startRing(kind) {
  stopRing();
  primeAudio();
  ringWanted = kind === 'ringback' ? 'ringback' : 'incoming';
  document.getElementById('chatCallOverlay')?.classList.toggle('is-ringing', ringWanted === 'ringback');
  document.getElementById('chatCallIncoming')?.classList.toggle('chat-call-incoming--ringing', ringWanted === 'incoming');
  playRing();
  keepRinging();
  if (ringWanted !== 'incoming') return;
  const pulse = () => { try { navigator.vibrate?.([420, 180, 420, 900]); } catch { /* unsupported */ } };
  pulse();
  ringVibrateTimer = setInterval(pulse, 2000);
}

function stopRing() {
  ringWanted = '';
  clearInterval(ringKeeper);
  ringKeeper = 0;
  beepAt = 0;
  clearInterval(ringVibrateTimer);
  ringVibrateTimer = 0;
  try { navigator.vibrate?.(0); } catch { /* unsupported */ }
  if (ringAudio) {
    ringAudio.pause();
    try { ringAudio.currentTime = 0; } catch { /* not ready */ }
  }
  document.getElementById('chatCallOverlay')?.classList.remove('is-ringing');
  document.getElementById('chatCallIncoming')?.classList.remove('chat-call-incoming--ringing');
}

function clearBusyTimer() {
  clearTimeout(busyTimer);
  busyTimer = null;
  waitingForAnswer = false;
}

// When the last other person goes: someone who left (hung up, removed) ends the
// call after REMOTE_LEFT_MS; a dropped connection (a phone moving between Wi-Fi
// and mobile data) gets REMOTE_DROP_MS to come back, as LiveKit's full rejoin
// takes a few seconds. A hang-up's call_end still ends the call at once.
export const REMOTE_LEFT_MS = 3000;
export const REMOTE_DROP_MS = 20000;
// LiveKit DisconnectReason values that mean they won't come back:
// CLIENT_INITIATED, PARTICIPANT_REMOVED, ROOM_DELETED, ROOM_CLOSED, USER_UNAVAILABLE, USER_REJECTED.
const LEFT_FOR_GOOD = new Set([1, 4, 5, 10, 11, 12]);
let remoteDropName = '';

/** How long to wait for the last other person after they went, from LiveKit's reason (exported for tests). */
export function remoteDropWait(reason) {
  return LEFT_FOR_GOOD.has(Number(reason)) ? REMOTE_LEFT_MS : REMOTE_DROP_MS;
}

/** The call screen's words while waiting for someone whose connection dropped (exported for tests). */
export function remoteDropText(name) {
  return `${String(name || '').trim() || 'The other person'}'s connection dropped. Waiting for them to come back…`;
}

function clearRemoteDropTimer() {
  clearTimeout(remoteDropTimer);
  remoteDropTimer = null;
  if (remoteDropName) {
    remoteDropName = '';
    paintReconnect();
  }
}

function scheduleRemoteDropCheck(waitMs = REMOTE_LEFT_MS, name = '') {
  clearRemoteDropTimer();
  if (waitMs > REMOTE_LEFT_MS) {
    remoteDropName = String(name || '') || 'The other person';
    paintReconnect();
  }
  remoteDropTimer = setTimeout(() => {
    remoteDropTimer = null;
    remoteDropName = '';
    paintReconnect();
    const live = room;
    if (waitingForAnswer || !live?.remoteParticipants) return;
    if (live.remoteParticipants.size === 0) void endLocal('Call ended', false);
  }, waitMs);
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

/** What the server enforces on every call (docs/meetings-api.md); a session's ``limits`` override it. */
export const CALL_LIMITS = Object.freeze({ max_call_s: 86400, warn_before_s: 600, alone_check_s: 3600, alone_answer_s: 120 });

const CLOSED_TEXT = {
  max_length: 'The call reached its 24-hour limit. Start it again to keep talking.',
  alone: 'The call ended: nobody else was in it for over an hour.',
  ended: 'The call was ended for everyone.',
  deleted: 'The meeting was deleted.',
};

/** What to show when the server closed the call (``call_closed``'s reason). */
export function callClosedText(reason) {
  return CLOSED_TEXT[reason] || 'Call ended';
}

/** The limits a session (call or meeting token reply) gives, with the defaults for what it leaves out. */
export function limitsFrom(session) {
  const given = session?.limits && typeof session.limits === 'object' ? session.limits : {};
  const out = { ...CALL_LIMITS };
  for (const key of Object.keys(CALL_LIMITS)) {
    const value = Number(given[key]);
    if (Number.isFinite(value) && value > 0) out[key] = value;
  }
  return out;
}

/**
 * "Are you still there?" after ``alone_check_s`` alone in a call, then
 * ``alone_answer_s`` to answer before ``onLeave``. Company, or Stay, starts
 * the hour again. ``sync`` is called whenever the people in the call change.
 */
export function createAloneWatch({ isAlone, limits, onAsk, onClear, onLeave }) {
  let askTimer = 0;
  let leaveTimer = 0;
  const ms = (key) => (Number(limits()?.[key]) || CALL_LIMITS[key]) * 1000;
  function stop() {
    const asking = Boolean(leaveTimer);
    clearTimeout(askTimer);
    clearTimeout(leaveTimer);
    askTimer = 0;
    leaveTimer = 0;
    if (asking) onClear();
  }
  function ask() {
    askTimer = 0;
    if (!isAlone()) return;
    const answer = ms('alone_answer_s');
    leaveTimer = setTimeout(() => {
      leaveTimer = 0;
      onLeave();
    }, answer);
    onAsk(answer);
  }
  function arm() {
    askTimer = setTimeout(ask, ms('alone_check_s'));
  }
  return {
    sync() {
      if (!isAlone()) stop();
      else if (!askTimer && !leaveTimer) arm();
    },
    stay() {
      stop();
      if (isAlone()) arm();
    },
    stop,
    asking: () => Boolean(leaveTimer),
  };
}

function clockText(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function hideStillThere() {
  clearInterval(stillThereTick);
  stillThereTick = 0;
  document.getElementById('chatCallStillThere')?.classList.add('hidden');
}

function showStillThere(answerMs) {
  const card = document.getElementById('chatCallStillThere');
  if (!card) return;
  if (callMinimized) setCallMinimized(false);
  const deadline = Date.now() + answerMs;
  const text = document.getElementById('chatCallStillText');
  const paint = () => {
    if (text) text.textContent = `You're the only one in this call. You'll leave in ${clockText(deadline - Date.now())} unless you stay.`;
  };
  paint();
  clearInterval(stillThereTick);
  stillThereTick = setInterval(paint, 1000);
  card.classList.remove('hidden');
  const stay = document.getElementById('chatCallStayBtn');
  if (stay) stay.disabled = false;
  try { stay?.focus(); } catch { /* not focusable yet */ }
  try {
    if (document.visibilityState !== 'visible' && globalThis.Notification?.permission === 'granted') {
      const note = new Notification('Are you still there?', {
        body: `You're the only one in the call. You'll leave in ${clockText(answerMs)} unless you stay.`,
        tag: 'aird-call-alone',
      });
      note.onclick = () => { try { globalThis.focus(); } catch { /* ignore */ } note.close(); };
    }
  } catch { /* notifications unavailable */ }
}

const aloneWatch = createAloneWatch({
  isAlone: () => phase !== 'idle' && phase !== 'incoming' && Boolean(room) && !waitingForAnswer && room.remoteParticipants?.size === 0,
  limits: () => callLimits || CALL_LIMITS,
  onAsk: showStillThere,
  onClear: hideStillThere,
  onLeave: () => {
    hideStillThere();
    void endLocal("You left the call: you'd been the only one in it for an hour.", true, 2);
  },
});

async function stayInCall(button) {
  if (button) button.disabled = true;
  aloneWatch.stay();
  const name = callRoomName;
  if (!name || !ctx?.api) return;
  try {
    await callApi('/api/calls/still-here', { method: 'POST', body: JSON.stringify({ room: name }) });
  } catch { /* the server's own check gives a few more minutes either way */ }
}

function showLimitNote(endsAt) {
  const el = document.getElementById('chatCallLimitNote');
  if (!el) return;
  const when = new Date(String(endsAt || ''));
  const at = Number.isNaN(when.getTime()) ? 'in 10 minutes' : `at ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  el.textContent = `This call ends ${at}: calls last 24 hours at most. Start it again to keep talking.`;
  el.classList.remove('hidden');
}

function hideLimitNote() {
  const el = document.getElementById('chatCallLimitNote');
  if (!el) return;
  el.textContent = '';
  el.classList.add('hidden');
}

function onServerFrame(data) {
  const name = String(data?.room || '');
  if (!name) return;
  if (data.type === 'call_limit') {
    if (phase !== 'idle' && name === callRoomName) showLimitNote(data.ends_at);
    return;
  }
  const text = callClosedText(data.reason);
  if (phase !== 'idle' && name === callRoomName) void endLocal(text, false, 3);
  else if (endedRoom?.name === name && Date.now() < endedRoom.until) presentCallEnd(text, 3);
}

function markAnswered() {
  if (phase !== 'outgoing' && !waitingForAnswer) return;
  phase = 'live';
  clearBusyTimer();
  stopRing();
  void releaseHeldMic();
  setStatus(activeMode === 'video' ? 'Video call' : 'Voice call');
  paintSpeaking();
  aloneWatch.sync();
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
  syncCallPip();
}

let modeSwitching = false;
let videoProfile = null;
let selfOnStage = false;
let fittedPicture = null;
let sentTier = '';
let encodingStamp = '';
let mediaOpening = false;
let tuneChain = Promise.resolve();
const fitStamps = new Map();

function videoLinkIsTight() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!conn) return false;
  if (conn.saveData) return true;
  if (String(conn.type || '') === 'cellular') return true;
  const effective = String(conn.effectiveType || '');
  return effective === 'slow-2g' || effective === '2g' || effective === '3g';
}

const PICTURE_KEY = 'aird.call.picture';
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
    if (saved === 'saver' || saved === 'clear' || saved === 'sharp' || saved === 'sharper') return saved;
  } catch { /* private mode */ }
  return 'auto';
}

function preferredVideoCodec() {
  const caps = globalThis.RTCRtpSender?.getCapabilities?.('video')?.codecs || [];
  const has = (name) => caps.some((item) => String(item.mimeType || '').toLowerCase() === `video/${name}`);
  // VP8 first: every browser decodes it, and its simulcast layers keyframe.
  // With H.264 a phone that could not take it made the server switch codecs a
  // few seconds into the call, and the picture stalled and came back.
  // AV1/VP9 SVC can leave a black tile on the other browser when layers stall.
  if (!caps.length || has('vp8')) return 'vp8';
  if (has('h264')) return 'h264';
  if (has('vp9')) return 'vp9';
  if (has('av1')) return 'av1';
  return 'h264';
}

const RUNGS = [
  { height: 1080, fps: 30, bitrate: 2500000 },
  { height: 720, fps: 24, bitrate: 1100000 },
  { height: 540, fps: 18, bitrate: 600000 },
  { height: 360, fps: 15, bitrate: 320000 },
  { height: 270, fps: 12, bitrate: 180000 },
  { height: 180, fps: 8, bitrate: 90000 },
];

let previewTracks = [];
let previewAttempted = false;
let localMediaNote = '';
let raisedHands = new Set();
let reconnecting = false;
let customBgUrl = '';
let backgroundFx = null;
let trackFxPackage = null;
let fxChain = Promise.resolve();
let fxGeneration = 0;
let fxTimer = 0;

function captureCeiling() {
  // A tight link stays at 720 so it does not open a 1080 camera. A phone
  // one-to-one is 720 as well: a 540 ask was a soft picture of a sharper sensor.
  if (videoLinkIsTight()) return { width: 1280, height: 720 };
  if (globalThis.matchMedia('(max-width: 1023px)').matches) return { width: 1280, height: 720 };
  return { width: 1920, height: 1080 };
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
  return rungForHeight(1080);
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
  if (choice === 'sharper') {
    return { width: 1920, height: 1080, maxBitrate: 3000000, maxFramerate: 30, degradation: 'balanced', codec };
  }
  const ceiling = captureCeiling();
  const rung = RUNGS[startRungIndex()];
  // A phone one-to-one is a dense 720p30. The 360p rung only budgets a tight link.
  const dense = ceiling.height <= 720 && !videoLinkIsTight();
  return {
    width: ceiling.width,
    height: ceiling.height,
    maxBitrate: rung.bitrate,
    maxFramerate: dense ? 30 : rung.fps,
    scale: Math.max(1, ceiling.height / rung.height),
    degradation: dense || rung.height > 360 ? 'balanced' : 'maintain-framerate',
    codec,
    showHeight: rung.height,
  };
}

function activeVideoProfile() {
  videoProfile = fittedPicture || videoCallProfile();
  return videoProfile;
}

function othersInCall() {
  return room?.remoteParticipants?.size || 0;
}

function shownProfile() {
  const base = fittedPicture || videoCallProfile();
  if (fittedPicture || pictureChoice() !== 'auto') return roomEncoding(base, othersInCall()).profile;
  const rung = RUNGS[startRungIndex()];
  return { ...base, showHeight: rung.height, maxBitrate: rung.bitrate, maxFramerate: rung.fps };
}

function pictureHint(profile) {
  const kbps = Math.round(profile.maxBitrate / 1000);
  const layers = profile.codec === 'vp9' || profile.codec === 'av1' ? 'SVC' : (profile.codec === 'h264' ? 'one layer' : 'Simulcast');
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

function handheldCall() {
  if (isPhone()) return true;
  try {
    if (globalThis.matchMedia('(max-width: 1023px)').matches) return true;
    return globalThis.matchMedia('(pointer: coarse)').matches && captureIsPortrait();
  } catch {
    return globalThis.innerWidth <= 1023;
  }
}

function videoCaptureOptions(profile, cameraId) {
  let width = profile.width;
  let height = profile.height;
  // Phone cameras stay landscape unless the request itself is portrait.
  if (handheldCall() && captureIsPortrait() && width > height) {
    width = profile.height;
    height = profile.width;
  }
  return {
    resolution: { width, height, frameRate: profile.maxFramerate },
    ...(cameraId ? { deviceId: cameraId } : {}),
    ...(!cameraId && isPhone() ? { facingMode: 'user' } : {}),
  };
}

let capturePortrait = null;
let orientAligning = false;
let orientPending = false;
let orientForceUsed = false;

function syncDeviceCallOrientation() {
  const overlay = document.getElementById('chatCallOverlay');
  const handheld = handheldCall();
  const portrait = captureIsPortrait();
  overlay?.classList.toggle('is-device-portrait', handheld && portrait);
  overlay?.classList.toggle('is-device-landscape', handheld && !portrait);
  const tile = document.getElementById('chatCallLocalTile');
  if (!tile || !handheld) return;
  tile.style.removeProperty('aspect-ratio');
  tile.style.removeProperty('width');
}

function syncLocalSelfAspect(node) {
  syncDeviceCallOrientation();
  if (handheldCall()) return;
  const tile = document.getElementById('chatCallLocalTile');
  if (!tile || tile.classList.contains('is-pip-collapsed')) return;
  const vw = node?.videoWidth || 0;
  const vh = node?.videoHeight || 0;
  if (vw > 0 && vh > 0) tile.style.aspectRatio = `${vw} / ${vh}`;
}

function localFrameMatchesDevice(node) {
  if (!handheldCall()) return true;
  const vw = node?.videoWidth || 0;
  const vh = node?.videoHeight || 0;
  if (!vw || !vh || vw === vh) return true;
  return (vh > vw) === captureIsPortrait();
}

async function realignCameraOrientation(force = false) {
  const portrait = captureIsPortrait();
  if (capturePortrait !== null && capturePortrait !== portrait) orientForceUsed = false;
  syncDeviceCallOrientation();
  if (!handheldCall()) return;
  const tracks = [];
  room?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    if (pub.source === 'screen_share' || !pub.track?.restartTrack) return;
    if (pub.kind === 'video' || pub.track.kind === 'video') tracks.push(pub.track);
  });
  if (!tracks.length) {
    previewTracks.forEach((track) => {
      if (track.kind === 'video' && track.restartTrack) tracks.push(track);
    });
  }
  if (!tracks.length) {
    capturePortrait = portrait;
    return;
  }
  if (!force && capturePortrait === portrait) return;
  if (force && orientForceUsed) return;
  if (orientAligning) {
    orientPending = true;
    return;
  }
  orientAligning = true;
  if (force) orientForceUsed = true;
  const cameraId = document.getElementById('chatCallCamSelect')?.value || preferredDeviceId('videoinput');
  const capture = videoCaptureOptions(activeVideoProfile(), cameraId);
  try {
    await Promise.all(tracks.map((track) => track.restartTrack(capture)));
    capturePortrait = portrait;
  } catch {
    /* keep the current camera */
  } finally {
    orientAligning = false;
    syncLocalSelfAspect(document.querySelector('#chatCallLocalTile video'));
    if (orientPending) {
      orientPending = false;
      void realignCameraOrientation(false);
    }
  }
}

const FIT_MIN_BPS = 180000;
const FIT_MAX_BPS = 3500000;

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function even(n) {
  const v = Math.max(2, Math.round(Number(n) || 0));
  return v - (v % 2);
}

function sourceMedia(track) {
  const raw = track?._mediaStreamTrack;
  if (raw && typeof raw.getSettings === 'function') return raw;
  const media = track?.mediaStreamTrack;
  if (media && typeof media.getSettings === 'function') return media;
  if (track && typeof track.getSettings === 'function') return track;
  return null;
}

// Landscape ceiling and the frame the camera is actually producing.
// Profiles stay landscape; a portrait phone reports the axes swapped.
export function sensorPicture(track) {
  const media = sourceMedia(track);
  if (!media || media.kind !== 'video') return null;
  let settings = {};
  let caps = {};
  try { settings = media.getSettings() || {}; } catch { settings = {}; }
  try { caps = typeof media.getCapabilities === 'function' ? (media.getCapabilities() || {}) : {}; } catch { caps = {}; }
  const setW = positive(settings.width);
  const setH = positive(settings.height);
  const capW = positive(caps.width?.max);
  const capH = positive(caps.height?.max);
  let maxLong = 0;
  let maxShort = 0;
  if (capW && capH) {
    maxLong = Math.max(capW, capH);
    maxShort = Math.min(capW, capH);
    if (capW === capH && setW && setH) maxShort = Math.min(maxShort, Math.min(setW, setH));
  }
  const gotLong = setW && setH ? Math.max(setW, setH) : 0;
  const gotShort = setW && setH ? Math.min(setW, setH) : 0;
  if (!maxLong && gotLong) {
    maxLong = gotLong;
    maxShort = gotShort;
  }
  if (!maxLong || !maxShort) return null;
  return {
    maxWidth: even(maxLong),
    maxHeight: even(maxShort),
    width: even(gotLong || maxLong),
    height: even(gotShort || maxShort),
    fps: positive(settings.frameRate),
    capFps: positive(caps.frameRate?.max),
    deviceId: String(settings.deviceId || ''),
  };
}

// Never ask for pixels the sensor does not have. On Auto, spend the bits on
// the real frame: 30fps at 720, 24fps at 1080, because 1080p30 thins the picture.
export function fitSend(profile, sensor) {
  if (!profile) return profile;
  const manual = pictureChoice() !== 'auto';
  const tight = videoLinkIsTight();
  let width = profile.width;
  let height = profile.height;
  if (sensor?.maxWidth && sensor?.maxHeight && (width > sensor.maxWidth || height > sensor.maxHeight)) {
    if (manual) {
      const scale = Math.min(sensor.maxWidth / width, sensor.maxHeight / height);
      width = even(width * scale);
      height = even(height * scale);
    } else {
      width = even(sensor.maxWidth);
      height = even(sensor.maxHeight);
    }
  } else {
    width = even(width);
    height = even(height);
  }
  let fps = profile.maxFramerate;
  if (sensor?.capFps && fps > sensor.capFps) fps = Math.max(1, Math.floor(sensor.capFps));
  if (!manual && !tight && height > 720 && fps > 24) fps = 24;
  let scaleDown = 1;
  if (tight && profile.showHeight && profile.showHeight < height) scaleDown = height / profile.showHeight;
  let maxBitrate = profile.maxBitrate;
  if (!manual && !tight) {
    const bpp = height <= 720 ? 0.09 : 0.065;
    maxBitrate = Math.round(width * height * fps * bpp);
    maxBitrate = Math.max(FIT_MIN_BPS, Math.min(FIT_MAX_BPS, maxBitrate));
  } else if (maxBitrate > FIT_MAX_BPS) {
    maxBitrate = FIT_MAX_BPS;
  }
  if (width === profile.width && height === profile.height
    && fps === profile.maxFramerate && maxBitrate === profile.maxBitrate
    && scaleDown === (profile.scaleDown || 1)) {
    return profile;
  }
  return {
    ...profile,
    width,
    height,
    maxBitrate,
    maxFramerate: fps,
    showHeight: scaleDown > 1 ? profile.showHeight : height,
    scaleDown,
    tight,
    fitted: true,
  };
}

// others is the number of remote people. One keeps the native frame. Two or
// three cap a 1080 sensor at 720. Four or more send a sharp 720 layer plus
// smaller VP8 layers, so the stage stays clear and the strip stays small.
export function roomEncoding(profile, others) {
  const n = Math.max(0, Number(others) || 0);
  if (!profile) return { tier: 'pair', profile };
  const down = profile.scaleDown > 1 ? profile.scaleDown : 1;
  if (n >= 4) {
    if (profile.tight) {
      return {
        tier: 'group',
        profile: { ...profile, codec: 'vp8', scaleDown: down, showHeight: profile.showHeight || profile.height },
      };
    }
    const fitDown = profile.height > 720 ? profile.height / 720 : 1;
    return {
      tier: 'group',
      profile: {
        ...profile,
        codec: 'vp8',
        maxBitrate: 1500000,
        maxFramerate: Math.min(profile.maxFramerate || 24, 24),
        scaleDown: fitDown,
        showHeight: fitDown > 1 ? 720 : profile.height,
      },
    };
  }
  if (n >= 2 && profile.height > 720 && !profile.tight) {
    return {
      tier: 'few',
      profile: {
        ...profile,
        maxBitrate: Math.min(profile.maxBitrate, 1500000),
        maxFramerate: Math.min(profile.maxFramerate || 24, 24),
        scaleDown: profile.height / 720,
        showHeight: 720,
      },
    };
  }
  return { tier: 'pair', profile: { ...profile, scaleDown: down } };
}

function publishProfile(fitted) {
  const next = roomEncoding(fitted || videoCallProfile(), othersInCall());
  sentTier = next.tier;
  return next.profile;
}

function videoPublishOptions(profile) {
  const encoding = {
    maxBitrate: profile.maxBitrate,
    maxFramerate: profile.maxFramerate,
    ...(profile.scaleDown > 1 ? { scaleResolutionDownBy: profile.scaleDown } : {}),
  };
  const codec = profile.codec || 'vp8';
  const svc = codec === 'vp9' || codec === 'av1';
  // H.264 simulcast never keyframes the high layers, so the subscriber
  // times out, the peer connection drops, and the call stays on Reconnecting.
  return {
    simulcast: codec !== 'h264' && !svc,
    videoCodec: codec,
    ...(svc ? { scalabilityMode: 'L3T3_KEY' } : {}),
    degradationPreference: profile.degradation || 'balanced',
    videoEncoding: encoding,
  };
}

function markCameraMotion(live) {
  live?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    if (pub.source === 'screen_share') return;
    const track = pub.track?.mediaStreamTrack;
    if (track) track.contentHint = 'motion';
  });
}

function writePublishEncoding(track, profile) {
  if (!track?.publishOptions) return;
  track.publishOptions.videoEncoding = {
    ...(track.publishOptions.videoEncoding || {}),
    maxBitrate: profile.maxBitrate,
    maxFramerate: profile.maxFramerate,
    ...(profile.scaleDown > 1 ? { scaleResolutionDownBy: profile.scaleDown } : {}),
  };
  if (profile.codec) track.publishOptions.videoCodec = profile.codec;
}

function rememberFit(live, profile) {
  videoProfile = profile;
  const opts = live?.options;
  if (opts?.videoCaptureDefaults && fittedPicture) {
    const capture = videoCaptureOptions(fittedPicture);
    opts.videoCaptureDefaults.resolution = capture.resolution;
  }
  if (opts?.publishDefaults) {
    const publish = videoPublishOptions(profile);
    opts.publishDefaults.videoEncoding = publish.videoEncoding;
    opts.publishDefaults.videoCodec = publish.videoCodec;
    opts.publishDefaults.simulcast = publish.simulcast;
    opts.publishDefaults.degradationPreference = publish.degradationPreference;
  }
  paintPictureHint();
}

async function tuneSender(track, profile) {
  const sender = track?.sender;
  if (!sender?.getParameters || !sender.setParameters) return;
  try {
    const params = sender.getParameters();
    const encodings = params.encodings;
    if (!encodings?.length) return;
    const down = profile.scaleDown > 1 ? profile.scaleDown : 1;
    const top = encodings.length - 1;
    encodings.forEach((enc, index) => {
      if (profile.maxFramerate) enc.maxFramerate = profile.maxFramerate;
      if (index !== top) return;
      enc.scaleResolutionDownBy = down;
      enc.maxBitrate = profile.maxBitrate;
    });
    await sender.setParameters(params);
  } catch { /* sender not live yet */ }
}

async function applyEncoding(profile) {
  if (!profile) return;
  const stamp = `${profile.codec}:${profile.scaleDown || 1}:${profile.maxBitrate}:${profile.maxFramerate}`;
  if (stamp === encodingStamp) return;
  encodingStamp = stamp;
  const tracks = [];
  room?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    if (pub.source === 'screen_share' || !pub.track) return;
    if (pub.kind === 'video' || pub.track.kind === 'video') tracks.push(pub.track);
  });
  for (const track of tracks) {
    writePublishEncoding(track, profile);
    await tuneSender(track, profile);
  }
  rememberFit(room, profile);
}

async function applySensorFit(track, profile) {
  let sensor = null;
  try { sensor = sensorPicture(track); } catch { sensor = null; }
  const fitted = fitSend(profile, sensor);
  if (!sensor || fitted === profile) {
    if (fitted && fitted !== profile) fittedPicture = fitted;
    return fittedPicture || profile;
  }
  const media = sourceMedia(track);
  let settings = {};
  try { settings = media?.getSettings?.() || {}; } catch { settings = {}; }
  const gotW = positive(settings.width);
  const gotH = positive(settings.height);
  const gotLong = gotW && gotH ? Math.max(gotW, gotH) : 0;
  const gotShort = gotW && gotH ? Math.min(gotW, gotH) : 0;
  const sizeOff = gotLong > 0 && (Math.abs(gotLong - fitted.width) > 16 || Math.abs(gotShort - fitted.height) > 16);
  const fpsOff = gotLong > 0 && positive(settings.frameRate) > fitted.maxFramerate + 1.5;
  const deviceId = sensor.deviceId || 'camera';
  const stamp = `${fitted.width}x${fitted.height}@${fitted.maxFramerate}`;
  if ((sizeOff || fpsOff) && typeof track.restartTrack === 'function' && fitStamps.get(deviceId) !== stamp) {
    fitStamps.set(deviceId, stamp);
    const cameraId = document.getElementById('chatCallCamSelect')?.value || sensor.deviceId || undefined;
    try {
      await track.restartTrack(videoCaptureOptions(fitted, cameraId));
    } catch {
      return profile;
    }
  }
  const landed = sourceMedia(track);
  if (landed) landed.contentHint = 'motion';
  fittedPicture = fitted;
  videoProfile = fitted;
  return fitted;
}

function cameraTracks(live) {
  const tracks = [];
  live?.localParticipant?.videoTrackPublications?.forEach((pub) => {
    if (pub.source === 'screen_share' || !pub.track) return;
    if (pub.kind === 'video' || pub.track.kind === 'video') tracks.push(pub.track);
  });
  return tracks;
}

async function publishCamera(live, profile) {
  const ask = profile || videoCallProfile();
  const cameraId = document.getElementById('chatCallCamSelect')?.value || preferredDeviceId('videoinput');
  const capture = videoCaptureOptions(ask, cameraId);
  const sending = publishProfile(fittedPicture || ask);
  const publish = videoPublishOptions(sending);
  const fallback = videoPublishOptions({ ...sending, codec: 'vp8' });
  try {
    await live.localParticipant.setCameraEnabled(true, capture, publish);
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') return false;
    try {
      await live.localParticipant.setCameraEnabled(true, capture, fallback);
    } catch {
      if (!cameraId) return false;
      try {
        await live.localParticipant.setCameraEnabled(true, videoCaptureOptions(ask), fallback);
      } catch {
        return false;
      }
    }
  }
  markCameraMotion(live);
  capturePortrait = captureIsPortrait();
  let fitted = ask;
  for (const track of cameraTracks(live)) {
    try { fitted = await applySensorFit(track, ask); } catch { /* keep this frame */ }
  }
  try { await applyEncoding(publishProfile(fittedPicture || fitted)); } catch { /* publish options already set */ }
  cameraTracks(live).forEach((track) => attachVideoTrack(track, live.localParticipant));
  return true;
}

function scheduleRoomTune() {
  tuneChain = tuneChain.catch(() => {}).then(() => tuneRoomVideo());
}

async function tuneRoomVideo() {
  if (mediaOpening || !room?.localParticipant) return;
  const fitted = fittedPicture || videoCallProfile();
  const next = roomEncoding(fitted, othersInCall());
  if (next.tier === sentTier) return;
  const wasGroup = sentTier === 'group';
  sentTier = next.tier;
  encodingStamp = '';
  if (wasGroup === (next.tier === 'group') || !room.localParticipant.isCameraEnabled) {
    try { await applyEncoding(next.profile); } catch { /* keep the current picture */ }
    return;
  }
  try {
    await unpublishCamera(room);
    await publishCamera(room, fitted);
  } catch { /* the room stays up */ }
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
  const next = choice === 'saver' || choice === 'clear' || choice === 'sharp' || choice === 'sharper' ? choice : 'auto';
  try { localStorage.setItem(PICTURE_KEY, next); } catch { /* ignore */ }
  fittedPicture = null;
  fitStamps.clear();
  encodingStamp = '';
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
      const opened = await publishCamera(live, activeVideoProfile());
      if (opened) {
        setMediaNote('');
        scheduleCallEffects();
      }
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
      const base = identityBase(remote?.identity);
      if (!base || base === me) continue;
      return String(remote?.name || '').trim() || base;
    }
  }
  if (incoming?.from) {
    const from = String(incoming.from).trim();
    if (from && identityBase(from) !== me) return inviteName(incoming);
  }
  return titledOk || 'Other';
}

function setTileName(tile, name) {
  if (!tile) return;
  tile.querySelectorAll('.chat-call-face-name, .chat-call-caption-name').forEach((el) => {
    if (el.textContent !== name) el.textContent = name;
  });
  const avatar = tile.querySelector('.chat-call-avatar');
  if (!avatar) return;
  const who = tile.id === 'chatCallLocalTile' ? (meName() || name) : name;
  const letters = callInitials(who);
  if (avatar.textContent !== letters) avatar.textContent = letters;
  avatar.style.setProperty('--who', String(callHue(who)));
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
  featureSpeaker(document.getElementById('chatCallRemoteGrid'));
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

let metersPaintedAt = 0;

function paintMeters(time = 0) {
  // Names and the speaking ring do not need a repaint on every screen refresh.
  if (time - metersPaintedAt >= 150 || time < metersPaintedAt) {
    metersPaintedAt = time;
    paintPeopleNames();
    paintSpeaking();
    if (callMinimized) updateMinimizedState();
  }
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
  if (sendsPlain(participant)) {
    refusePlain(participant);
    return;
  }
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

function shareAnywayNote(err) {
  const why = deviceErrorText(err);
  if (!why || why === 'Camera unavailable') return 'You can share your screen';
  return `${why}. You can share your screen`;
}

function setMediaNote(text) {
  localMediaNote = String(text || '');
  renderCallStatus();
}

function noteForTracks(tracks, err) {
  const hasAudio = tracks.some((track) => track.kind === 'audio');
  const hasVideo = tracks.some((track) => track.kind === 'video');
  if (hasAudio && hasVideo) return '';
  if (hasAudio) return 'Camera unavailable';
  if (hasVideo) return 'Microphone unavailable';
  return shareAnywayNote(err);
}

function stopPreview() {
  const tracks = previewTracks;
  previewTracks = [];
  tracks.forEach((track) => { try { track.stop(); } catch { /* released */ } });
}

// Permission was asked with the preview; the microphone itself waits for an answer.
function holdPreviewMic() {
  previewTracks.filter((track) => track.kind === 'audio').forEach((track) => {
    try { track.stop(); } catch { /* released */ }
  });
  previewTracks = previewTracks.filter((track) => track.kind !== 'audio');
  micHeld = true;
}

function takePreviewTracks() {
  const tracks = previewTracks;
  previewTracks = [];
  return tracks;
}

async function requestCaptureTracks(createLocalTracks, profile, audioOn, videoOn) {
  const audio = audioOn
    ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    : false;
  const chosen = videoOn ? videoCaptureOptions(profile, preferredDeviceId('videoinput') || undefined) : false;
  try {
    return await createLocalTracks({ audio, video: chosen });
  } catch (err) {
    if (!videoOn || !chosen?.deviceId) throw err;
    return createLocalTracks({ audio, video: videoCaptureOptions(profile) });
  }
}

async function openPreview(mode) {
  stopPreview();
  const wantVideo = mode === 'video';
  previewAttempted = wantVideo;
  if (!navigator.mediaDevices?.getUserMedia) {
    if (wantVideo) {
      setMediaNote('You can share your screen');
      return [];
    }
    throw new Error('This browser cannot use the microphone');
  }
  ensureOverlay();
  const { createLocalTracks } = await loadLiveKit();
  const profile = activeVideoProfile();
  let tracks = [];
  if (!wantVideo) {
    tracks = await requestCaptureTracks(createLocalTracks, profile, true, false);
  } else {
    let failure = null;
    try {
      tracks = await requestCaptureTracks(createLocalTracks, profile, true, true);
    } catch (err) {
      failure = err;
      try {
        tracks = await requestCaptureTracks(createLocalTracks, profile, true, false);
      } catch (micErr) {
        failure = micErr;
      }
      try {
        const cameras = await requestCaptureTracks(createLocalTracks, profile, false, true);
        tracks = tracks.concat(cameras);
      } catch (camErr) {
        failure = failure || camErr;
      }
    }
    setMediaNote(noteForTracks(tracks, failure));
  }
  previewTracks = tracks;
  capturePortrait = captureIsPortrait();
  const camera = tracks.find((track) => track.kind === 'video');
  if (camera) {
    try { await applySensorFit(camera, profile); } catch { /* keep the frame that opened */ }
  }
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
  const background = document.getElementById('chatCallBackground');
  if (background) background.value = backgroundChoice();
  document.getElementById('chatCallBgFileLabel')?.classList.toggle('hidden', backgroundChoice() !== 'custom');
}

function paintFxHint(text) {
  const hint = document.getElementById('chatCallFxHint');
  if (hint) hint.textContent = text || '';
}

// The same mask hold for blur and a replacement image. A hard alpha jumps
// every frame the segmenter is late, which reads as flicker on a still picture.
const BACKGROUND_MASK = { temporalSmoothing: true, alphaRange: [0.2, 0.65] };

function backgroundRequest(choice) {
  if (choice === 'blur') {
    return { mode: 'background-blur', blurRadius: 40, ...BACKGROUND_MASK };
  }
  if (choice === 'custom') {
    return customBgUrl ? { mode: 'virtual-background', imagePath: customBgUrl, ...BACKGROUND_MASK } : null;
  }
  const imagePath = BACKGROUND_IMAGES[choice];
  if (!imagePath) return null;
  return { mode: 'virtual-background', imagePath, ...BACKGROUND_MASK };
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

// The segmenter runs on the page's own thread. Left alone on a busy or slow
// computer it takes every moment there is: the page stops answering, LiveKit
// hears nothing for 15 seconds and the call drops. So it gets 720p frames, rests
// after each one for longer than that frame took, and is switched off when even
// that leaves less than about 8 pictures a second.
const BACKGROUND_REST = 1.5;
const BACKGROUND_SLOW_MS = 50;
const BACKGROUND_WARMUP = 3;
const BACKGROUND_SAMPLE = 10;
const BACKGROUND_ENOUGH_MS = 1500;
const BACKGROUND_HOPELESS_MS = 3000;

export function paceBackground(fx, onSlow, now = () => performance.now()) {
  const worker = fx?.transformer;
  if (typeof worker?.transform !== 'function') return;
  const process = worker.transform.bind(worker);
  let restUntil = 0;
  let seen = 0;
  let spent = 0;
  let warming = 0;
  let gaveUp = false;
  worker.transform = (frame, controller) => {
    const start = now();
    if (gaveUp || start < restUntil) {
      frame.close();
      return undefined;
    }
    const done = process(frame, controller);
    const took = now() - start;
    restUntil = start + took * (1 + BACKGROUND_REST);
    seen += 1;
    // The first frames compile shaders, so they only count when they are hopeless.
    if (seen <= BACKGROUND_WARMUP) warming += took;
    else spent += took;
    const sampled = seen - BACKGROUND_WARMUP;
    const tooSlow = sampled > 1 && spent / sampled > BACKGROUND_SLOW_MS;
    if (warming > BACKGROUND_HOPELESS_MS || (tooSlow && (sampled >= BACKGROUND_SAMPLE || spent > BACKGROUND_ENOUGH_MS))) {
      gaveUp = true;
      onSlow();
    } else if (sampled >= BACKGROUND_SAMPLE) {
      seen = BACKGROUND_WARMUP;
      spent = 0;
    }
    return done;
  };
}

// Without a graphics card the browser draws with the processor, and one frame of
// the effect takes seconds.
function drawsInSoftware() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|basic render/i.test(name);
  } catch {
    return false;
  }
}

let easedCamera = null;

async function easeCamera(track) {
  const media = sourceMedia(track);
  if (!media || easedCamera?.media === media || typeof media.applyConstraints !== 'function') return;
  const { width = 0, height = 0 } = media.getSettings?.() || {};
  if (Math.min(width, height) <= 720) return;
  const before = media.getConstraints?.() || {};
  const portrait = height > width;
  try {
    await media.applyConstraints({
      ...before,
      width: { ideal: portrait ? 720 : 1280 },
      height: { ideal: portrait ? 1280 : 720 },
      frameRate: { ideal: 24, max: 24 },
    });
    easedCamera = { media, before };
  } catch { /* the camera keeps its size; the pacing still holds */ }
}

async function dropBackground(track) {
  await clearTrackProcessor(track, backgroundFx);
  backgroundFx = null;
  const eased = easedCamera;
  easedCamera = null;
  if (!eased || eased.media.readyState !== 'live') return;
  try { await eased.media.applyConstraints(eased.before); } catch { /* keep the smaller picture */ }
}

function backgroundTooSlow(fx) {
  if (backgroundFx !== fx) return;
  rememberBackground('none');
  paintFxControls();
  setMediaNote('Background turned off. This device is too slow for it');
  void applyCallEffects();
}

async function applyBackground(track) {
  if (track?.source === 'screen_share') return '';
  if (backgroundChoice() === 'custom' && !customBgUrl) {
    if (track) {
      await dropBackground(track);
    }
    return 'Choose a background image';
  }
  const request = backgroundRequest(backgroundChoice());
  if (!track) return '';
  if (!request) {
    await dropBackground(track);
    return '';
  }
  try {
    const mod = await loadTrackFx();
    if (!mod.supportsBackgroundProcessors()) {
      rememberBackground('none');
      paintFxControls();
      return 'Background effects need a newer browser';
    }
    if (!backgroundFx && drawsInSoftware()) {
      rememberBackground('none');
      paintFxControls();
      return 'Background effects need a graphics card';
    }
    if (backgroundFx && track.getProcessor?.() === backgroundFx) {
      await backgroundFx.switchTo(request);
      return '';
    }
    await easeCamera(track);
    const fx = mod.BackgroundProcessor({ ...request, assetPaths: MEDIAPIPE_ASSETS });
    backgroundFx = fx;
    paceBackground(fx, () => backgroundTooSlow(fx));
    await track.setProcessor(fx);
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
    const bgMsg = await applyBackground(localEffectTrack('video'));
    if (generation !== fxGeneration) return;
    paintFxHint(bgMsg || '');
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

function presentCallEnd(message, rank = 1, holdMs = 0) {
  if (!message) return;
  if (endHoldTimer && rank < endNoteRank) return;
  endNoteRank = rank;
  clearTimeout(endHoldTimer);
  callMinimized = false;
  const overlay = ensureOverlay();
  overlay.classList.remove('hidden', 'is-minimized', 'is-video-mini', 'is-audio-mini', 'is-dragging');
  clearMiniCallPin(overlay);
  overlay.classList.add('is-ending');
  closeDeviceMenu();
  setStatus(message);
  endHoldTimer = setTimeout(() => {
    endHoldTimer = 0;
    endNoteRank = 0;
    const el = document.getElementById('chatCallOverlay');
    el?.classList.remove('is-ending');
    if (phase === 'idle') showOverlay(false);
  }, holdMs > 0 ? holdMs : 2600);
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

function shapeRemoteTile(node) {
  const tile = node.closest?.('.chat-call-tile--remote');
  if (!tile) return;
  const grid = tile.parentElement;
  const vw = node.videoWidth || 0;
  const vh = node.videoHeight || 0;
  const fullStage = !grid?.classList.contains('is-multi');
  const featured = tile.classList.contains('chat-call-tile--screen')
    || tile.classList.contains('is-pinned')
    || tile.classList.contains('is-featured');
  if (fullStage || featured || !vw || !vh) {
    tile.style.removeProperty('aspect-ratio');
    return;
  }
  tile.style.aspectRatio = `${vw} / ${vh}`;
}

function layoutFittedVideo(node) {
  if (!node || callMinimized) return;
  shapeRemoteTile(node);
  const remote = node.closest('.chat-call-tile--remote');
  const selfStage = !remote && selfOnStage && node.closest('#chatCallLocalTile');
  if ((!remote && !selfStage) || videoFit !== 'fit') {
    node.style.removeProperty('--call-vw');
    node.style.removeProperty('--call-vh');
    return;
  }
  const tile = node.parentElement;
  const vw = node.videoWidth;
  const vh = node.videoHeight;
  if (!tile || !vw || !vh) return;
  // Small pictures grow too: LiveKit picks the quality from the size shown, so a
  // low first layer kept at its own size would never be replaced by a sharper one.
  const scale = Math.min(tile.clientWidth / vw, tile.clientHeight / vh);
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

function applySelfStage(on) {
  selfOnStage = Boolean(on);
  const overlay = document.getElementById('chatCallOverlay');
  const tile = document.getElementById('chatCallLocalTile');
  overlay?.classList.toggle('is-self-stage', selfOnStage);
  if (tile) {
    tile.style.left = '';
    tile.style.top = '';
    tile.style.right = '';
    tile.style.bottom = '';
    tile.title = selfOnStage ? 'As others see you. Tap to swap back' : 'Tap to see yourself large, as others do';
  }
  markStagePip();
  const video = tile?.querySelector('video');
  if (video) layoutFittedVideo(video);
}

function markStagePip() {
  const grid = document.getElementById('chatCallRemoteGrid');
  if (!grid) return;
  grid.querySelectorAll('.is-stage-pip').forEach((node) => node.classList.remove('is-stage-pip'));
  if (!selfOnStage) return;
  const pip = grid.querySelector('.chat-call-tile--remote.is-pinned')
    || grid.querySelector('.chat-call-tile--remote.is-featured')
    || grid.querySelector('.chat-call-tile--remote.has-video')
    || grid.querySelector('.chat-call-tile--remote');
  pip?.classList.add('is-stage-pip');
}

function layoutStage() {
  const grid = document.getElementById('chatCallRemoteGrid');
  if (!grid) return;
  const tiles = [...grid.querySelectorAll('.chat-call-tile--remote')];
  const flags = stageLayoutFlags(
    tiles.map((tile) => tile.dataset.source || 'camera'),
    tiles.some((tile) => tile.classList.contains('is-pinned')),
  );
  const cameras = tiles.filter((tile) => (tile.dataset.source || 'camera') !== 'screen_share');
  grid.classList.toggle('is-multi', flags.multi);
  grid.classList.toggle('is-screenshare', flags.screenshare);
  grid.classList.toggle('is-pinned', flags.pinned);
  grid.classList.toggle('is-crowd', cameras.length >= 4);
  featureSpeaker(grid);
  markStagePip();
  if (callMinimized) updateMinimizedState();
}

function featureSpeaker(grid) {
  if (!grid) return;
  const crowd = grid.classList.contains('is-crowd');
  const held = grid.classList.contains('is-screenshare') || grid.classList.contains('is-pinned');
  if (!crowd || held) {
    grid.classList.remove('is-speaker');
    grid.querySelectorAll('.is-featured').forEach((tile) => tile.classList.remove('is-featured'));
    return;
  }
  const current = [...grid.querySelectorAll('.chat-call-tile--remote.is-featured')]
    .find((tile) => tile.classList.contains('is-speaking'));
  const speaking = grid.querySelector('.chat-call-tile--remote.is-speaking.has-video');
  const first = grid.querySelector('.chat-call-tile--remote.has-video')
    || grid.querySelector('.chat-call-tile--remote:not(.chat-call-tile--screen)');
  const next = current || speaking || first;
  grid.querySelectorAll('.is-featured').forEach((tile) => {
    if (tile !== next) tile.classList.remove('is-featured');
  });
  if (!next) {
    grid.classList.remove('is-speaker');
    return;
  }
  const already = next.classList.contains('is-featured') && grid.classList.contains('is-speaker');
  next.classList.add('is-featured');
  grid.classList.add('is-speaker');
  if (!already) grid.querySelectorAll('video').forEach(layoutFittedVideo);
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

// Only adds the picture. A size of 0 is a moment between frames or a re-attach,
// and taking the picture away for it made the tile flick to the avatar and
// back. Mute, unpublish and leaving take it away.
function markTileHasVideo(tile, node) {
  if (!tile || !node) return;
  if (node.videoWidth > 0 && node.videoHeight > 0) {
    tile.classList.add('has-video');
    tile.classList.remove('is-paused');
  }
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
      // Attaching again restarts the element (a blank flash): only when it lost the track.
      const shown = node.srcObject?.getVideoTracks?.()[0];
      if (!shown || shown !== track.mediaStreamTrack || shown.readyState !== 'live') {
        try { track.attach(node); } catch { /* keep node */ }
      }
      void node.play?.().catch(() => {});
      const pubs = participant?.videoTrackPublications;
      const pub = pubs ? [...pubs.values()].find((item) => item.track === track || item.trackSid === track.sid) : null;
      try { if (pub && pub.isSubscribed === false) pub.setSubscribed(true); } catch { /* optional */ }
    }
    node._airdFrameTimer = setTimeout(tick, 1600);
  };
  clearTimeout(node._airdFrameTimer);
  node._airdFrameTimer = setTimeout(tick, 1600);
}

function attachVideoTrack(track, participant) {
  if (sendsPlain(participant)) {
    refusePlain(participant);
    return;
  }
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
  track.attach(node);
  markTileHasVideo(tile, node);
  tile.classList.remove('is-paused');
  if (localCamera) syncLocalSelfAspect(node);
  const realignLocal = () => {
    if (localCamera) syncLocalSelfAspect(node);
  };
  node.onloadeddata = () => {
    markTileHasVideo(tile, node);
    realignLocal();
    if (!callMinimized) layoutFittedVideo(node);
  };
  node.onplaying = () => {
    markTileHasVideo(tile, node);
    realignLocal();
  };
  node.onresize = localCamera ? realignLocal : null;
  if (node.readyState >= 2) {
    realignLocal();
    if (!callMinimized) layoutFittedVideo(node);
  }
  if (callMinimized) syncMiniTiles(document.getElementById('chatCallOverlay') || tile.closest('#chatCallOverlay'));
  watchVideoFrames(node, track, participant);
  syncCallPip();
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

/** The signaling URL on this page's own site when it differs only by a leading www. (aird/plugins/calls/config.py). */
function sameSiteSignal(url) {
  try {
    const target = new URL(url);
    const here = location.hostname.toLowerCase();
    const bare = (name) => name.replace(/^www\./, '');
    if (target.hostname !== here && bare(target.hostname.toLowerCase()) === bare(here)) {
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
  if (sendsPlain(participant)) {
    refusePlain(participant);
    return;
  }
  if (track.kind === 'video') attachVideoTrack(track, participant);
  if (track.kind === 'audio' && !participant?.isLocal) attachRemoteAudio(track, participant);
  if (callMinimized) updateMinimizedState();
}

function onTrackPublished(pub, participant) {
  // End-to-end: one unencrypted track and nothing of theirs plays (their encrypted ones neither).
  if (sendsPlain(participant)) {
    refusePlain(participant);
    return;
  }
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
  scheduleRoomTune();
  aloneWatch.sync();
}

function onParticipantDisconnected(participant, reason) {
  if (participant) removeParticipantTiles(participant);
  if (participant && e2eeTrouble.delete(String(participant.identity || ''))) paintE2eeTrouble();
  scheduleRoomTune();
  aloneWatch.sync();
  if (waitingForAnswer || !room?.remoteParticipants) return;
  if (room.remoteParticipants.size === 0) {
    const name = String(participant?.name || identityBase(participant?.identity) || '');
    scheduleRemoteDropCheck(remoteDropWait(reason), name);
  }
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
  // A short pause (the link dipped) keeps the last frame; the badge says so.
  if (paused) return;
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
}

// ---- End-to-end call media (docs/build-notes/e2ee-built-H.md) ------------------------------
// The server's token answer carries `e2ee` only while the e2ee flag is on and the
// chat or meeting is end-to-end. Then the call key comes from this device's keys
// (or a meeting link's #ck=) through ctx.callE2EE (web/src/lib/calls), media is
// encrypted in the browser before it leaves, and media from anyone who isn't
// encrypting is never played. Without `e2ee` none of this runs.

const E2EE_TEXT = {
  no_key: "This call is end-to-end encrypted, and this device doesn't have its key yet.",
  unsupported: "This call is end-to-end encrypted. This browser can't join it: use a current Chrome, Edge, Firefox or Safari.",
  stale_link: 'The call key in your link is out of date. Ask for a new link.',
  worker: "Couldn't start end-to-end encryption for this call. Try again.",
  downgrade: "This call should be end-to-end encrypted, but the server didn't set it up. Not joining.",
};
const E2EE_HOLD_MS = 8000;
const E2EE_RANK = 3;
/** A "can't decrypt" note goes away this long after the last frame that failed. */
const E2EE_TROUBLE_MS = 12000;

function e2eeRefusal(problem) {
  const known = Object.hasOwn(E2EE_TEXT, problem) ? problem : 'no_key';
  const err = new Error(E2EE_TEXT[known]);
  err.name = 'CallE2EEError';
  err.problem = known;
  return err;
}

/** A refusal with words for the person, or null when `err` isn't about call encryption. */
function asE2eeRefusal(err) {
  return err?.name === 'CallE2EEError' ? e2eeRefusal(err.problem) : null;
}

/** The server refused a plain join: the space is end-to-end (409 e2ee_required). */
export function isE2eeRequired(err) {
  return Number(err?.status) === 409 && String(err?.reason || '') === 'e2ee_required';
}

/**
 * POST a call session. An end-to-end chat answers 409 e2ee_required; then, if
 * this device can join it, ask again saying so (e2ee: true). The first answer
 * comes before anyone rings, so a device without the key rings nobody.
 */
async function postCallSession(path, body, space) {
  try {
    return await ctx.api(path, { method: 'POST', body: JSON.stringify(body) });
  } catch (err) {
    if (!isE2eeRequired(err) || body.e2ee) throw err;
    let problem = 'no_key';
    try {
      problem = ctx?.callE2EE ? await ctx.callE2EE.canJoin(space) : 'no_key';
    } catch { problem = 'no_key'; }
    if (problem) throw e2eeRefusal(problem);
    return ctx.api(path, { method: 'POST', body: JSON.stringify({ ...body, e2ee: true }) });
  }
}

function sessionEpoch(session) {
  const epoch = Number(session?.e2ee?.epoch);
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : undefined;
}

/** The call's encryption, before the Room is made, when the session says `e2ee`; else null. */
async function sessionE2ee(session, opts) {
  if (!session?.e2ee) {
    await refuseDowngrade(String(opts?.e2eeSpace || ''));
    return null;
  }
  // The space is the one this page worked out (chat:<id>, meet:<id>), never only the server's word.
  return openCallE2ee(session, String(opts?.e2eeSpace || session.e2ee.space || ''));
}

/** A plain answer for a chat this device knows is end-to-end is a downgrade: never join it plain. */
async function refuseDowngrade(space) {
  const expects = ctx?.callE2EE?.expects;
  if (!space || typeof expects !== 'function') return;
  let expected = false;
  try {
    expected = await expects(space);
  } catch { expected = false; }
  if (!expected) return;
  console.warn('aird calls: the server answered a plain call for an end-to-end space; not joining', space);
  throw e2eeRefusal('downgrade');
}

/** Connect, with encryption on and its worker answering first when the call is end-to-end. */
async function connectRoom(current, e2ee, signal, token, staged) {
  try {
    if (e2ee) await e2ee.start(current);
    await current.connect(signal, token);
  } catch (err) {
    dropJoin(current, staged);
    if (e2ee && callE2ee === e2ee) closeCallE2ee();
    else e2ee?.close();
    throw asE2eeRefusal(err) || err;
  }
}

/** Show why a call ended on this device: an end-to-end refusal stays up longer. */
async function endAfterFailure(err, fallback, notify, notifyRefused) {
  const refused = asE2eeRefusal(err);
  if (refused) await endLocal(refused.message, notifyRefused, E2EE_RANK, E2EE_HOLD_MS);
  else await endLocal(String(err?.message || fallback), notify);
}

async function openCallE2ee(session, space) {
  const hooks = ctx?.callE2EE;
  const roomName = String(session?.room || '');
  if (!hooks || !space || !roomName) throw e2eeRefusal('no_key');
  try {
    return await hooks.open({ room: roomName, space, serverEpoch: sessionEpoch(session), livekit, onTrouble: noteE2eeTrouble });
  } catch (err) {
    throw asE2eeRefusal(err) || e2eeRefusal('worker');
  }
}

/** This call's encryption is now the live one (null: a plain call, nothing changes). */
function adoptCallE2ee(e2ee) {
  if (!e2ee) return;
  callE2ee = e2ee;
  paintE2ee();
}

function closeCallE2ee() {
  const current = callE2ee;
  callE2ee = null;
  try { current?.close(); } catch { /* already closed */ }
  e2eeTrouble.clear();
  clearTimeout(e2eeTroubleTimer);
  e2eeTroubleTimer = 0;
  paintE2ee();
}

/** Whether this person sends anything unencrypted in an end-to-end call (then nothing of theirs plays). */
export function sendsPlain(participant, encrypted = Boolean(callE2ee)) {
  if (!encrypted || !participant || participant.isLocal) return false;
  const pubs = participant.trackPublications;
  if (!pubs || typeof pubs.values !== 'function') return false;
  for (const pub of pubs.values()) {
    if (pub && pub.isEncrypted === false) return true;
  }
  return false;
}

/** Stop playing everything of a person who sends unencrypted media, and say so. */
function refusePlain(participant) {
  participant?.trackPublications?.forEach?.((pub) => {
    pub?.track?.detach?.().forEach((el) => el.remove());
  });
  document.querySelectorAll('#chatCallRemoteGrid .chat-call-tile').forEach((tile) => {
    if (tile.dataset.identity === participant?.identity) tile.classList.remove('has-video', 'is-paused');
  });
  e2eeTrouble.set(String(participant?.identity || ''), { kind: 'plain', at: Date.now() });
  paintE2eeTrouble();
}

/** From lib/calls: someone's frames don't open with the call key ('decrypt'), or this device's encryption failed ('local'). */
function noteE2eeTrouble(trouble) {
  if (!callE2ee) return;
  const identity = String(trouble?.identity || '');
  const kind = trouble?.kind === 'local' ? 'local' : 'decrypt';
  if (e2eeTrouble.get(identity)?.kind === 'plain') return;
  e2eeTrouble.set(identity, { kind, at: Date.now() });
  paintE2eeTrouble();
}

function e2eeName(identity) {
  const person = room?.remoteParticipants?.get?.(identity)
    || [...(room?.remoteParticipants?.values?.() || [])].find((p) => p.identity === identity);
  return String(person?.name || identityBase(identity) || 'Someone');
}

/** The words for the call screen's note, from the troubles now (exported for tests). */
export function e2eeNoteText(troubles, nameOf = identityBase) {
  const plain = [];
  const unread = [];
  let local = false;
  troubles.forEach((trouble, identity) => {
    if (trouble.kind === 'local') local = true;
    else (trouble.kind === 'plain' ? plain : unread).push(nameOf(identity));
  });
  const parts = [];
  if (plain.length) parts.push(`Not end-to-end encrypted: ${plain.join(', ')}. You can't see or hear them.`);
  if (unread.length) parts.push(`Can't decrypt ${unread.join(', ')}.`);
  if (local) parts.push('Encryption had a problem on this device: the others may not see or hear you.');
  return parts.join(' ');
}

function paintE2eeTrouble() {
  const now = Date.now();
  for (const [identity, trouble] of e2eeTrouble) {
    if (trouble.kind !== 'plain' && now - trouble.at > E2EE_TROUBLE_MS) e2eeTrouble.delete(identity);
  }
  const note = document.getElementById('chatCallE2eeNote');
  const text = callE2ee ? e2eeNoteText(e2eeTrouble, e2eeName) : '';
  if (note) {
    note.textContent = text;
    note.classList.toggle('hidden', !text);
  }
  document.querySelectorAll('#chatCallOverlay .chat-call-tile').forEach((tile) => {
    const trouble = e2eeTrouble.get(String(tile.dataset.identity || '\u0000'));
    tile.classList.toggle('is-e2ee-bad', Boolean(trouble && trouble.kind !== 'local'));
    const badge = tile.querySelector('.chat-call-e2ee-bad');
    if (badge) badge.textContent = trouble?.kind === 'plain' ? 'Not encrypted' : "Can't decrypt";
  });
  clearTimeout(e2eeTroubleTimer);
  e2eeTroubleTimer = 0;
  if ([...e2eeTrouble.values()].some((trouble) => trouble.kind !== 'plain')) {
    e2eeTroubleTimer = setTimeout(paintE2eeTrouble, 2000);
  }
}

function paintE2ee() {
  document.getElementById('chatCallE2ee')?.classList.toggle('is-on', Boolean(callE2ee));
  paintE2eeTrouble();
  emitCallState();
}

async function joinSession(session, opts = {}) {
  document.documentElement.dataset.airdCall = '1';
  const { url, token, mode } = session;
  const signal = sameSiteSignal(url);
  const keepRing = Boolean(opts.keepRing);
  const { Room, RoomEvent } = await loadLiveKit();
  const e2ee = await sessionE2ee(session, opts);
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
  closeCallE2ee();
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
    ...(e2ee ? e2ee.roomOptions : {}),
  });
  bindCallRoom(room, RoomEvent);
  const current = room;
  adoptCallE2ee(e2ee);
  callLimits = limitsFrom(session);
  callRoomName = String(session?.room || '');
  hideLimitNote();
  current.on(RoomEvent.Disconnected, () => {
    if (room !== current) return;
    room = null;
    if (phase === 'idle') return;
    void endLocal('Call ended', false);
  });
  await connectRoom(current, e2ee, signal, token, staged);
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
  if (!callRoomName) callRoomName = String(current.name || '');
  window.removeEventListener('freeze', current.onPageLeave);
  window.removeEventListener('pagehide', current.onPageLeave);
  window.removeEventListener('beforeunload', current.onPageLeave);
  if (room !== current) {
    stopHeldTracks(staged);
    return;
  }
  try {
    await publishLocalMedia(current, staged, profile);
  } catch {
    stopHeldTracks(staged);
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
  mediaOpening = true;
  const videoCall = activeMode === 'video';
  try {
    if (staged.length) {
      let fitted = profile;
      for (const track of staged) {
        if (track.kind !== 'video') continue;
        try { fitted = await applySensorFit(track, profile); } catch { /* keep the frame that opened */ }
      }
      const sending = publishProfile(fittedPicture || fitted || profile);
      for (const track of staged) {
        const opts = track.kind === 'video' ? videoPublishOptions(sending) : { dtx: true, red: false };
        try {
          await current.localParticipant.publishTrack(track, opts);
        } catch {
          try { track.stop(); } catch { /* released */ }
        }
      }
      staged.length = 0;
      try { await applyEncoding(sending); } catch { /* publish options already set */ }
      return;
    }
    if (videoCall && previewAttempted) return;
    // A held microphone opens when someone answers (releaseHeldMic).
    if (!micHeld) {
      try {
        await current.localParticipant.setMicrophoneEnabled(true, undefined, { dtx: true, red: false });
      } catch { /* no microphone; the room stays up */ }
    }
    if (!videoCall) return;
    try {
      await publishCamera(current, profile);
    } catch { /* no camera; the room stays up */ }
  } finally {
    mediaOpening = false;
    scheduleRoomTune();
  }
}

async function finishJoinedRoom(current) {
  attachExistingRemoteAudio(current);
  bindRemoteVideo(current);
  await resumeRemoteAudio();
  await applySavedAudioDevices();
  paintPeopleNames();
  // Both ways: the button is kept between calls, so it may still say Unmute.
  paintMuteButton(!current.localParticipant.isMicrophoneEnabled && !micHeld);
  paintQuality(current.localParticipant, current.localParticipant.connectionQuality);
  paintRecording();
  syncCallModeUi();
  scheduleCallEffects();
  aloneWatch.sync();
}

function callChatConversationId() {
  return callChatId || activeCallConvId || '';
}

let callChatNamesFor = '';
let callChatNames = null;
let chatRefreshGen = 0;

function callApi(path, opts = {}) {
  const api = ctx?.api;
  if (!api) throw new Error('Chat is not available for this call');
  if (opts.body == null) return api(path, opts);
  const stringifies = /JSON\.stringify\(body\)/.test(Function.prototype.toString.call(api));
  let body = opts.body;
  if (stringifies && typeof body === 'string') {
    try { body = JSON.parse(body); } catch { /* already an encoded payload */ }
  } else if (!stringifies && typeof body !== 'string') {
    body = JSON.stringify(body);
  }
  return api(path, { ...opts, body });
}

function plainCallChat(html) {
  const node = document.createElement('div');
  node.innerHTML = String(html || '');
  return (node.textContent || '').replace(/\s+/g, ' ').trim();
}

async function callChatMembers(convId) {
  if (callChatNames && callChatNamesFor === convId) return callChatNames;
  const active = ctx?.getActiveConv?.();
  let names = active?.id === convId
    ? (active.members || []).map((member) => member.username).filter(Boolean)
    : [];
  if (!names.length) {
    try {
      const data = await callApi('/api/chat/conversations');
      const found = (data.conversations || []).find((conv) => conv.id === convId);
      names = (found?.members || []).map((member) => member.username).filter(Boolean);
    } catch { /* key may already be on this device */ }
  }
  if (names.length) {
    callChatNamesFor = convId;
    callChatNames = names;
  }
  return names;
}

async function ensureCallE2e(convId) {
  const E2E = globalThis.AirdChatE2E;
  const me = meName();
  if (!E2E || !me || !ctx?.api) return null;
  if (!E2E.ready()) await E2E.init(me, callApi);
  const names = await callChatMembers(convId);
  try { await E2E.ensureConversation(callApi, convId, names); } catch { /* local key still works */ }
  return E2E.ready() ? E2E : null;
}

async function callChatText(convId, msg) {
  const blob = msg?.metadata?.e2e;
  if (msg?.e2e || blob) {
    const E2E = await ensureCallE2e(convId);
    if (!E2E || !blob) return 'Encrypted message';
    try {
      const plain = await E2E.decrypt(convId, blob);
      const html = E2E.sanitizeHtml ? E2E.sanitizeHtml(plain) : plain;
      return plainCallChat(html) || 'Encrypted message';
    } catch {
      return 'Encrypted message';
    }
  }
  if (msg?.msg_type === 'gif') return 'GIF';
  if (msg?.msg_type && msg.msg_type !== 'text') return 'Attachment';
  return plainCallChat(msg?.body || '');
}

function stopCallChat() {
  clearInterval(callChatTimer);
  callChatTimer = 0;
  callChatId = '';
  callChatNamesFor = '';
  callChatNames = null;
  chatRefreshGen += 1;
  setCallChatOpen(false);
}

function setCallChatOpen(open) {
  callChatOpen = Boolean(open);
  applyCallChatDock();
}

function applyCallChatDock() {
  const panel = document.getElementById('chatCallChat');
  const btn = document.getElementById('chatCallChatBtn');
  const overlay = document.getElementById('chatCallOverlay');
  const show = callChatOpen && !callMinimized;
  panel?.classList.toggle('hidden', !show);
  if (show) panel?.removeAttribute('hidden');
  else panel?.setAttribute('hidden', '');
  overlay?.classList.toggle('is-chat-open', show);
  btn?.setAttribute('aria-pressed', callChatOpen ? 'true' : 'false');
  if (show) void dockCallThread();
  else releaseCallThread();
}

async function dockCallThread() {
  const host = document.getElementById('chatCallThread');
  const id = callChatConversationId();
  const gen = ++callDockGen;
  const title = document.getElementById('chatCallChatTitle');
  if (title) title.textContent = ctx?.getConvPeerName?.(id) || 'Chat';
  if (!host || !id || !ctx?.mountCallChat) return;
  const ok = await ctx.mountCallChat(host, id);
  if (gen !== callDockGen || !ok) return;
  host.querySelector('#chatEditor')?.focus();
}

function releaseCallThread() {
  callDockGen += 1;
  ctx?.releaseCallChat?.();
}

function toggleCallChat() {
  setCallChatOpen(!callChatOpen);
}

async function openCallChat() {
  setCallChatOpen(!callChatOpen);
}

async function startCall(mode, permission, targets, explicitConvId = '') {
  if (phase === 'outgoing' || phase === 'joining' || phase === 'live') return;
  const convId = explicitConvId || ctx?.getActiveConvId?.();
  if (!convId || !ctx?.api) return;
  if (phase === 'incoming') declineIncoming();
  phase = 'outgoing';
  callMinimized = false;
  callChatId = '';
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
    holdPreviewMic();
    const body = { mode: activeMode };
    if (Array.isArray(targets) && targets.length) body.targets = targets;
    const data = await postCallSession(`/api/chat/conversations/${convId}/call`, body, `chat:${convId}`);
    if (phase !== 'outgoing') return;
    callId = data.call_id || '';
    await joinSession(data, { keepRing: true, e2eeSpace: `chat:${convId}` });
    if (phase !== 'outgoing') {
      void releaseHeldMic();
      return;
    }
    if (room?.remoteParticipants?.size > 0) markAnswered();
  } catch (err) {
    // Refused before the server rang anyone (no call id yet): nothing to end for the others.
    if (phase === 'outgoing') await endAfterFailure(err, 'Call failed', true, Boolean(callId));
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

async function endLocal(message, notify, rank = 1, holdMs = 0) {
  if (phase === 'idle') {
    if (message) presentCallEnd(message, rank, holdMs);
    return;
  }
  document.documentElement.dataset.airdCall = '';
  const convId = activeCallConvId || incoming?.conversation_id || '';
  const endingId = callId;
  endedCall = { id: endingId || '', conv: convId || '', until: Date.now() + 4000 };
  const was = phase;
  phase = 'idle';
  micHeld = false;
  closeCallPip();
  callId = '';
  activeCallConvId = '';
  clearBusyTimer();
  clearRemoteDropTimer();
  aloneWatch.stop();
  hideStillThere();
  hideLimitNote();
  if (callRoomName) endedRoom = { name: callRoomName, until: Date.now() + 5000 };
  callRoomName = '';
  callLimits = null;
  const keepOnScreen = Boolean(message);
  cutCallNow(convId, endingId, keepOnScreen);
  if (notify && convId && was !== 'idle') signalCall('call_end', convId, endingId);
  const current = room;
  room = null;
  applySelfStage(false);
  videoProfile = null;
  fittedPicture = null;
  sentTier = '';
  encodingStamp = '';
  fitStamps.clear();
  raisedHands = new Set();
  fxGeneration += 1;
  clearTimeout(fxTimer);
  backgroundFx = null;
  easedCamera = null;
  stopPreview();
  previewAttempted = false;
  localMediaNote = '';
  setReconnect(false);
  stopMeters();
  clearVideos();
  clearRemoteAudio();
  stopCallChat();
  closeCallE2ee();
  if (message) presentCallEnd(message, rank, holdMs);
  if (current) void current.disconnect().catch(() => {});
  emitCallState();
}

async function hangUp() {
  await endLocal('', true);
}

function paintMuteButton(muted) {
  const btn = document.getElementById('chatCallMuteBtn');
  if (!btn) return;
  paintCallCtrl(btn, muted ? 'Unmute' : 'Mute', muted ? MIC_OFF_ICON : MIC_ICON);
  btn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
  btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
}

async function releaseHeldMic() {
  const live = room;
  if (!micHeld || !live?.localParticipant || live.state !== 'connected') return;
  micHeld = false;
  try {
    await live.localParticipant.setMicrophoneEnabled(true, undefined, { dtx: true, red: false });
  } catch { /* no microphone; the call goes on */ }
  paintMuteButton(!live.localParticipant.isMicrophoneEnabled);
  paintSpeaking();
}

async function toggleMute() {
  const live = room;
  if (!live?.localParticipant) return;
  if (micHeld) {
    // Muted while it rang: the microphone stays off after the answer too.
    micHeld = false;
    paintMuteButton(true);
    return;
  }
  const enabled = live.localParticipant.isMicrophoneEnabled;
  paintMuteButton(enabled);
  try {
    await live.localParticipant.setMicrophoneEnabled(!enabled);
  } catch (err) {
    paintMuteButton(!enabled);
    throw err;
  }
  paintSpeaking();
}

function setReconnect(on) {
  reconnecting = Boolean(on);
  paintReconnect();
}

/** The reconnect bar: this device reconnecting, else waiting for someone whose connection dropped. */
function paintReconnect() {
  const el = document.getElementById('chatCallReconnect');
  if (!el) return;
  let text = '';
  if (reconnecting) text = 'Reconnecting…';
  else if (remoteDropName) text = remoteDropText(remoteDropName);
  el.textContent = text;
  el.classList.toggle('hidden', !text);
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

function paintCameraButton(on) {
  const btn = document.getElementById('chatCallCamBtn');
  if (!btn) return;
  paintCallCtrl(btn, 'Camera', on ? CAM_ICON : CAM_OFF_ICON);
  btn.setAttribute('aria-label', on ? 'Camera off' : 'Camera on');
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
}

async function toggleCamera() {
  const live = room;
  if (!live?.localParticipant) return;
  const enabled = live.localParticipant.isCameraEnabled;
  paintCameraButton(!enabled);
  try {
    if (enabled) {
      clearLocalVideo();
      await live.localParticipant.setCameraEnabled(false);
    } else {
      const opened = await publishCamera(live, activeVideoProfile());
      if (!opened) {
        paintCameraButton(enabled);
        return;
      }
      scheduleCallEffects();
    }
  } catch (err) {
    paintCameraButton(enabled);
    throw err;
  }
}

function hideIncoming() {
  stopRing();
  incoming = null;
  document.getElementById('chatCallIncoming')?.classList.add('hidden');
  document.getElementById('chatCallPageBar')?.classList.add('hidden');
  document.getElementById('chatCallInChat')?.classList.add('hidden');
  emitCallState();
}

function callConvMatches(convId) {
  const id = String(convId || '');
  if (!id) return false;
  return id === activeCallConvId || id === incoming?.conversation_id || id === ctx?.getActiveConvId?.();
}

function inviteName(payload) {
  return String(payload.from_display_name || '').trim() || payload.from;
}

function revealIncoming(payload) {
  const label = payload.mode === 'video' ? 'Video call' : 'Voice call';
  const message = `${label} from ${inviteName(payload)}. Accept or decline.`;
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
  emitCallState();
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
  armIncomingLimit(callId);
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

function armIncomingLimit(id) {
  clearTimeout(incomingLimitTimer);
  incomingLimitTimer = setTimeout(() => {
    if (phase !== 'incoming' || callId !== id) return;
    silenceCall(id);
    void endLocal('', false);
  }, INCOMING_RING_LIMIT_MS);
}

function claimCallJoin(id) {
  const key = 'aird.call.join';
  const token = `${Date.now()}:${crypto.getRandomValues(new Uint32Array(2)).join('-')}`;
  try {
    const prev = JSON.parse(localStorage.getItem(key) || 'null');
    if (prev && prev.id === id && Date.now() - Number(prev.at) < 15000) return false;
    localStorage.setItem(key, JSON.stringify({ id, at: Date.now(), token }));
    return JSON.parse(localStorage.getItem(key) || 'null')?.token === token;
  } catch {
    return true;
  }
}

function releaseCallJoin(id) {
  try {
    const prev = JSON.parse(localStorage.getItem('aird.call.join') || 'null');
    if (prev && prev.id === id) localStorage.removeItem('aird.call.join');
  } catch { /* private mode */ }
}

function settleCallElsewhere(payload) {
  const id = String(payload?.call_id || '');
  if (!id) return;
  if (phase === 'live' || phase === 'joining' || phase === 'outgoing') return;
  if (callId && callId !== id && incoming?.call_id !== id) return;
  stopRing();
  silenceCall(id);
  incoming = null;
  phase = 'idle';
  callId = '';
  activeCallConvId = '';
  globalThis.__AIRD_PENDING_CALL__ = null;
  globalThis.__AIRD_HIDE_CALL_POPUP__?.();
  hideIncoming();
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
    if (payload.call_id && !claimCallJoin(payload.call_id)) {
      phase = 'idle';
      callId = '';
      activeCallConvId = '';
      stopRing();
      hideIncoming();
      showOverlay(false);
      return;
    }
    const data = await postCallSession(`/api/chat/conversations/${convId}/call`, { mode, invite: false, call_id: callId }, `chat:${convId}`);
    if (phase !== 'joining') return;
    callId = data.call_id || callId;
    await joinSession(data, { e2eeSpace: `chat:${convId}` });
    if (phase !== 'joining') return;
    phase = 'live';
    silenceCall(callId);
    setStatus(mode === 'video' ? 'Video call' : 'Voice call');
    signalCall('call_accept', convId, callId);
  } catch (err) {
    const blocked = err?.name === 'NotAllowedError' || /not allowed|permission|denied/i.test(String(err?.message || ''));
    if (phase === 'joining' && blocked && payload) {
      if (payload.call_id) releaseCallJoin(payload.call_id);
      phase = 'incoming';
      incoming = payload;
      callId = payload.call_id || callId;
      activeCallConvId = payload.conversation_id || activeCallConvId;
      globalThis.__AIRD_PENDING_CALL__ = payload;
      revealIncoming(payload);
      globalThis.__AIRD_SHOW_CALL_POPUP__?.(payload);
      const text = document.getElementById('chatCallIncomingText');
      if (text) text.textContent = `${inviteName(payload)} is calling · tap Accept`;
      showOverlay(false);
      return;
    }
    if (payload?.call_id) releaseCallJoin(payload.call_id);
    // An end-to-end refusal sends no call_end: the person may still answer on a device that has the key.
    if (phase === 'joining') await endAfterFailure(err, 'Could not join', true, false);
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
  if (data.type === 'call_limit' || data.type === 'call_closed') {
    onServerFrame(data);
    return;
  }
  if (data.type === 'call_invite') showIncoming(data);
  if (data.type === 'call_accept' && sameCall(data) && phase === 'outgoing') markAnswered();
  if (data.type === 'call_decline' && endsThisCall(data)) {
    const fromMe = identityBase(data.from) && identityBase(data.from) === identityBase(meName());
    if (fromMe) {
      // Declined on another of my devices (the phone): stop ringing here too, as call_answered does for an
      // answer. When this tab declined, it is idle before the echo arrives, so this does nothing.
      if (phase === 'incoming') void endLocal('', false);
      return;
    }
    if (phase === 'live') return;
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

/*
 * Hooks for the new web app (web/src/lib/legacy/chat/calls.ts), additive: old
 * pages never read them. The engine keeps every decision; this only reports
 * where it is, as a window 'aird-call-state' event (at most once per task, and
 * only when something changed) and through callSnapshot().
 */
let callStateQueued = false;
let lastCallState = '';

export function callSnapshot() {
  return {
    phase,
    mode: activeMode === 'video' ? 'video' : 'audio',
    callId: String(callId || ''),
    conversationId: String(activeCallConvId || incoming?.conversation_id || ''),
    incoming: incoming
      ? {
        conversation_id: String(incoming.conversation_id || ''),
        call_id: String(incoming.call_id || ''),
        from: String(incoming.from || ''),
        ...(incoming.from_display_name ? { from_display_name: String(incoming.from_display_name) } : {}),
        mode: incoming.mode === 'video' ? 'video' : 'audio',
      }
      : null,
    minimized: Boolean(callMinimized),
    status: String(rawCallStatus || ''),
    ending: Boolean(endHoldTimer),
    // The live call's media is end-to-end encrypted (docs/build-notes/e2ee-built-H.md).
    e2ee: Boolean(callE2ee),
  };
}

function emitCallState() {
  if (callStateQueued) return;
  callStateQueued = true;
  queueMicrotask(() => {
    callStateQueued = false;
    const snapshot = callSnapshot();
    const text = JSON.stringify(snapshot);
    if (text === lastCallState) return;
    lastCallState = text;
    try {
      globalThis.dispatchEvent(new CustomEvent('aird-call-state', { detail: snapshot }));
    } catch { /* no window (tests) */ }
  });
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
    callSnapshot,
  };
  globalThis.__AIRD_SHOW_CALL__ = showIncoming;
  globalThis.__AIRD_ACCEPT_CALL__ = (payload) => {
    if (payload?.call_id) globalThis.__AIRD_SILENCE_CALL__ = String(payload.call_id);
    onNotificationAction('accept', payload);
  };
  globalThis.__AIRD_REJECT_CALL__ = (payload) => { onNotificationAction('decline', payload); };
  ensureCallStyles();
  bindRingUnlock();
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
      if (ringWanted) playRing();
      const pending = globalThis.__AIRD_PENDING_CALL__;
      if (pending?.type === 'call_invite' && (phase === 'idle' || phase === 'incoming')) showIncoming(pending);
      if (room) {
        void room.startAudio().catch(() => {});
        refreshVisibleVideos();
      }
    });
    let orientTimer = 0;
    const syncOrientation = () => { syncDeviceCallOrientation(); };
    const realignOnTurn = () => {
      syncDeviceCallOrientation();
      clearTimeout(orientTimer);
      orientTimer = setTimeout(() => { void realignCameraOrientation(false); }, 250);
    };
    globalThis.addEventListener('orientationchange', realignOnTurn);
    globalThis.matchMedia('(orientation: portrait)')?.addEventListener?.('change', realignOnTurn);
    globalThis.visualViewport?.addEventListener('resize', syncOrientation);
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
    globalThis.addEventListener('aird-call-settled', (e) => {
      settleCallElsewhere(e.detail?.payload);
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
  emitCallState();
}

const CALL_VOICE_ICON = '<svg class="hdr-ico" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
const CALL_VIDEO_ICON = '<svg class="hdr-ico" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 13 5.2 3.1a.8.8 0 0 0 1.2-.7V8.6a.8.8 0 0 0-1.2-.7L16 11"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>';

export async function joinStandaloneCall(session, { title } = {}) {
  phase = 'live';
  activeCallConvId = '';
  callChatId = String(session?.conversation_id || '');
  waitingForAnswer = false;
  activeMode = session?.mode === 'video' ? 'video' : 'audio';
  showOverlay(true);
  setStatus(title || 'Meeting');
  if (activeMode === 'video') {
    try { await openPreview('video'); } catch { /* join still requests the camera */ }
  }
  try {
    await joinSession(session, {});
  } catch (err) {
    // End-to-end and it can't be joined from here: say why on the call screen, as a finished call.
    const refused = asE2eeRefusal(err);
    if (!refused) throw err;
    await endLocal(refused.message, false, E2EE_RANK, E2EE_HOLD_MS);
  }
}

export function startGroupCall(mode, invitees) {
  if (Array.isArray(invitees)) {
    const chosen = invitees.map((name) => String(name || '').trim()).filter(Boolean);
    if (!chosen.length) return;
    const callMode = mode === 'video' ? 'video' : 'audio';
    startCall(callMode, beginMediaPermission(callMode), chosen).catch((err) => reportCallError(err));
    return;
  }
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
