// Patches for Qobuz 8.3.0-b028, matched against the minified bundles. Each
// `find` must occur exactly `count` (default 1) times, so a Qobuz update that
// moves this code fails the build instead of silently producing a broken app.
// `file` is relative to the app dir; default is the Electron main bundle.
const UI_BUNDLE = 'node_modules/@qobuz/qobuz-dwp-ui/dist/bundle.js';

module.exports = [
  {
    // Window-controls overlay: the shared code has a "linux" layout, but the
    // win32 build hardcodes the device type.
    name: 'title-bar overlay uses linux layout',
    find: 'getDeviceType(){return"windows"}',
    replace: 'getDeviceType(){return"linux"}',
  },
  {
    // Taskbar thumbnail toolbar/tooltip are Windows-only BrowserWindow APIs and
    // throw on Linux every time the play queue changes. Keep the window title.
    name: 'drop Windows thumbar calls',
    find: 'A.win.setThumbnailToolTip(t),A.win.setTitle(i),A.win.setThumbarButtons(a)',
    replace: 'A.win.setTitle(i)',
  },
  {
    // Squirrel.Windows auto-update + UI hot-swap into the app directory: no
    // Squirrel on Linux and the AppImage mount is read-only.
    name: 'disable Windows auto-updater',
    find: 'init:function(e,a){v("[DESKTOP] RECHERCHE DE MISE A JOUR")',
    replace: 'init:function(e,a){return;v("[DESKTOP] RECHERCHE DE MISE A JOUR")',
  },
  {
    // Login: the UI navigates to Qobuz's web sign-in page with
    // redirect_url=qobuzapp://..., and this guard sends that page to the
    // system browser. On Windows the OS hands the qobuzapp:// redirect back to
    // Qobuz.exe; on Linux the scheme may be unregistered or owned by another
    // app, so the code never arrives. Instead, open sign-in in an in-app
    // window and catch the qobuzapp:// redirect there, delivering it through
    // the same "open-url" channel the OS deep link would use.
    name: 'in-app OAuth sign-in window',
    find: 'a.startsWith("mailto")||(e.preventDefault(),t.shell.openExternal(a))}))',
    replace:
      'a.startsWith("mailto")||(e.preventDefault(),/\\/signin\\/oauth/.test(a)?(()=>{' +
        'const w=new t.BrowserWindow({width:560,height:760,parent:i,autoHideMenuBar:!0,title:"Qobuz - Log in",' +
          'webPreferences:{sandbox:!0,contextIsolation:!0,nodeIntegration:!1}});' +
        'let done=!1;' +
        'const h=(ev,u)=>{if(!done&&"string"==typeof u&&u.startsWith("qobuzapp:")){done=!0;ev&&ev.preventDefault&&ev.preventDefault();' +
          'A.send("open-url",u),i.show(),i.focus(),setImmediate((()=>{w.isDestroyed()||w.destroy()}))}};' +
        'w.webContents.on("will-redirect",h),w.webContents.on("will-navigate",h),' +
        'w.webContents.on("did-fail-load",((ev,c,d,u)=>h(null,u))),' +
        'w.webContents.setWindowOpenHandler((({url:u})=>u.startsWith("qobuzapp:")?(h(null,u),{action:"deny"}):/^https:/.test(u)?{action:"allow"}:(t.shell.openExternal(u),{action:"deny"}))),' +
        'w.webContents.on("did-create-window",(c=>{c.webContents.on("will-redirect",h),c.webContents.on("will-navigate",h)})),' +
        'w.loadURL(a)})():t.shell.openExternal(a))}))',
  },
  {
    // Tray: Linux can't decode .ico, so the tray icon was blank. Use the
    // shipped 1024px PNG scaled for the tray, add a tooltip, and let a system
    // shutdown/logout bypass close-to-tray.
    name: 'tray uses PNG icon',
    find: 'l=new t.Tray(`${r.default.APP_ICON}.ico`),',
    replace:
      'l=new t.Tray(t.nativeImage.createFromPath(`${r.default.APP_ICON}.png`).resize({width:32,height:32,quality:"best"})),' +
      'l.setToolTip("Qobuz"),t.powerMonitor.on("shutdown",(()=>{t.app.__qbzForceClose=!0})),',
  },
  {
    // Taskbar/window icon (was a generic icon: no icon passed on Linux).
    name: 'main window icon',
    find: 'frame:!1,...p.default.getInitialTitleBarOverlay()',
    // 1024px is too large for the X11 _NET_WM_ICON property (gets truncated);
    // scale to 256px.
    replace:
      'frame:!1,icon:t.nativeImage.createFromPath(S.join(g.STATIC_PATH,"icons","prod","icon.png")).resize({width:256,height:256,quality:"best"}),' +
      '...p.default.getInitialTitleBarOverlay()',
  },
  {
    // Close button hides to tray; real quits (tray "Quit", app.quit, system
    // shutdown) set isQuitting / __qbzForceClose and close normally.
    name: 'close to tray',
    find: 'm.default.registerWindowPosition(i),A.win=null}))',
    replace:
      'm.default.registerWindowPosition(i),t.app.isQuitting||t.app.__qbzForceClose?A.win=null:(e.preventDefault(),i.hide())}))',
  },
  {
    // First-run "updating" window downloads a newer UI bundle into the app
    // directory (read-only in an AppImage). Go straight to the main window.
    name: 'skip first-run UI download window',
    find: 'then((()=>{if(e){const e=new m.BrowserWindow({show:!0,frame:!1,width:430',
    replace: 'then((()=>{if(!1){const e=new m.BrowserWindow({show:!0,frame:!1,width:430',
  },
  {
    // Full-screen player has no like button. Add the same TrackFavorite heart
    // the bottom player bar uses (same add/remove actions), between the title
    // and the "more" menu. qbzReq captures webpack's require because the
    // component's own `r` parameter (renderTrackMenu) shadows it.
    name: 'like button in full-screen player',
    file: UI_BUNDLE,
    find:
      'const l=({id:e,title:t,renderTrackMenu:r,actionTitle:a,container:l,onClick:u},c)=>s.default.createElement("div",{className:"FullPlayer__title",onClick:u},' +
      's.default.createElement(n.default,{id:e},s.default.createElement("div",{className:"FullPlayer__title-name"},t)),',
    replace:
      'const qbzReq=r,qbzFav=({id:e})=>{' +
        'const H=qbzReq(84377),S=qbzReq(4869),F=qbzReq(74054),T=qbzReq(32829).default,TF=qbzReq(97957).default,' +
          'C=qbzReq(35840).AppContainerEnum,E=qbzReq(83942).AppEntityTypeEnum,' +
          'n=Number(e),d=H.useAppDispatch(),f=H.useAppSelector((t=>!!n&&S.isTrackFavorite(t,n))),' +
          'x=T(f?"entity.misc.removeFromFavorites":"entity.misc.addToFavorites");' +
        'return s.default.createElement("span",{style:{display:"flex",alignItems:"center",flexShrink:0,marginLeft:"20px"},onClick:t=>t.stopPropagation()},' +
          's.default.createElement("style",null,".FullPlayer .FullPlayer__title__favorite.ButtonFavorite--isActive svg{fill:#ffcb74}"),' +
          's.default.createElement(TF,{className:"FullPlayer__title",title:x,tooltip:x,tooltipPlacement:"top",isFavorited:f,' +
            'callback:()=>d(f?F.removeTrackFromFavorite({id:n}):F.addTrackToFavorite({origin:{type:E.GROUP_OF_TRACKS,' +
              'id:C.FULL_PLAYER_COMPONENT,from:C.FULL_PLAYER_COMPONENT},id:n}))}))},' +
      'l=({id:e,title:t,renderTrackMenu:r,actionTitle:a,container:l,onClick:u},c)=>s.default.createElement("div",{className:"FullPlayer__title",onClick:u},' +
      's.default.createElement(n.default,{id:e},s.default.createElement("div",{className:"FullPlayer__title-name"},t)),' +
      's.default.createElement(qbzFav,{id:e}),',
  },
  {
    // Escape closes the full-screen player (same action as its close button).
    // Hooked next to the existing "close on navigation" effect in the
    // container, which is only mounted while the player isn't CLOSED. Ignored
    // while typing in a text field or if something else already handled it.
    name: 'escape closes full-screen player',
    file: UI_BUNDLE,
    find: '(0,g.useEffect)((()=>{a===d.FullPlayerOpeningStatusEnum.OPENED&&e((0,f.closeFullPlayer)())}),[e,w]);',
    replace:
      '(0,g.useEffect)((()=>{a===d.FullPlayerOpeningStatusEnum.OPENED&&e((0,f.closeFullPlayer)())}),[e,w]);' +
      '(0,g.useEffect)((()=>{if(a!==d.FullPlayerOpeningStatusEnum.OPENED)return;' +
        'const h=t=>{if("Escape"!==t.key||t.defaultPrevented||t.repeat)return;' +
          'const x=t.target;if(x&&(x.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(x.tagName)))return;' +
          't.preventDefault(),e((0,f.closeFullPlayer)())};' +
        'return document.addEventListener("keydown",h),()=>document.removeEventListener("keydown",h)}),[a,e]);',
  },
  {
    // MPRIS: the main process reports now-playing through a media-controls
    // module (init / setInfo / reset) that is an empty stub in the Windows
    // build. Replace it with shims/mpris.js (staged as linux/mpris.js), handing
    // it lazy accessors to the Qobuz modules it needs. 84157 electron, 21032
    // player, 40879 media-key actions, 61176 main window, 49569 global media
    // keys, 53393 app log.
    name: 'MPRIS now-playing service',
    find: '80725:e=>{"use strict";e.exports=class{static init(){}static setInfo(e){}static reset(e){}}}',
    replace:
      '80725:(e,a,i)=>{"use strict";const d=x=>x&&x.__esModule&&x.default?x.default:x;' +
      'e.exports=require(__dirname+"/linux/mpris.js")({electron:()=>i(84157),player:()=>i(21032).playerEvents,' +
        'actions:()=>i(40879),main:()=>i(61176).main,mediaKeys:()=>i(49569),' +
        'log:m=>d(i(53393)).writeLogMessage(m)})}',
  },
  {
    // MPRIS controls arrive as "media-controls" IPC like the media keys, but
    // the renderer only handled toggle/next/previous. Add explicit play and
    // pause, and {seekMs} through the same action as the seek bar.
    name: 'media-controls play/pause/seek',
    file: UI_BUNDLE,
    find: 't===f.MEDIA_CONTROLS.PREVIOUS&&e((0,c.previous)({clickCount:1}))}',
    replace:
      't===f.MEDIA_CONTROLS.PREVIOUS?e((0,c.previous)({clickCount:1})):' +
      't===f.MEDIA_CONTROLS.PLAY?e((0,c.play)()):t===f.MEDIA_CONTROLS.PAUSE?e((0,c.pause)()):' +
      't&&"number"==typeof t.seekMs&&e((0,c.setCurrentTrackPosition)({position:t.seekMs}))}',
  },
];
