// ==UserScript==
// @name         Facebook auto
// @namespace    local.facebook.caissa
// @version      1.0.0
// @description  Use local Caissa UCI engine on Facebook Gaming chess. v1.4.0: Compact opening book - 5 solid black defences.
// @match        https://www.facebook.com/gaming/play/*
// @match        https://apps-194060244713436.apps.fbsbx.com/*
// @match        https://apps-*.apps.fbsbx.com/*
// @match        https://*.apps.fbsbx.com/
// @match        https://*.fbsbx.com/
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const BRIDGE_URLS = ['http://127.0.0.1:17364/bestmove', 'http://localhost:17364/bestmove'];
    const START_DELAY_MS = 100;
    const POLL_MS = 700;
    const ENGINE_TOTAL_MS = 45 * 1000;
    const ENGINE_INCREMENT_MS = 800;
    const ENGINE_SAFETY_MS = 250;
    const PROMOTION_OFFSET_X = -42;
    const PROMOTION_OFFSET_Y = 18;
    const IS_TOP = window.top === window;
    const IS_GAME_FRAME = /(^|.)apps.fbsbx.com$/.test(location.hostname);

    // 🛡️ 5 THẾ PHÒNG THỦ MẠNH CHO ĐEN - ĐÃ TINH CHỈNH
    const LINES = [
      { name: "French: Tarrasch (Solid)", moves: "e2e4 e7e6 d2d4 d7d5 b1d2 g8f6 e4e5 f6d7 f1d3 c7c5 c2c3 b8c6 g1e2 c5d4 c3d4 f8b4" },
      { name: "Sicilian: Classical (Solid)", moves: "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g8f6 b1c3 d7d6 f1e2 e7e6 e1g1 f8e7 f1e1 e8g8 c1e3 a7a6 d1d2 d8c7" },
      { name: "QGD: Orthodox (Fortress)", moves: "d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c1g5 f8e7 e2e3 e8g8 g1f3 h7h6 g5h4 b7b6 c4d5 f6d5 e7e2 c8b7 e1g1 b8d7" },
      { name: "Slav Defence (Solid)", moves: "d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 d5c4 a2a4 c8f5 e2e3 e7e6 f1c4 f8b4 e1g1 e8g8 d1e2 b8d7 e3e4" }
    ];

    const OPENING_BOOK = buildOpeningBook(LINES);

    let enabled = true, autoMove = true, showArrow = true;
    let latestState = null, lastFen = '', lastRequestedFen = '', lastMovedFen = '';
    let lastBoardRef = null, settleUntil = 0, requestBusy = false;
    let engineRemainingMs = ENGINE_TOTAL_MS, overlay, panel;
    let castlingRights = { K: true, Q: true, k: true, q: true };
    let pendingPromotion = null;
    let lastStatusText = '', statusUpdateCounter = 0;
    let promotionClickAttempts = 0;
    let lastPromotionClickTime = 0;

    // >>> ĐÃ SỬA: Hàm này giờ sẽ tự động BẬT lại quyền nhập thành nếu Vua và Xe ở đúng vị trí ban đầu <<<
    function sanitizeCastlingRights(ba) {
        if (ba[7][4] === 'K') {
            castlingRights.K = (ba[7][7] === 'R');
            castlingRights.Q = (ba[7][0] === 'R');
        } else {
            castlingRights.K = false;
            castlingRights.Q = false;
        }

        if (ba[0][4] === 'k') {
            castlingRights.k = (ba[0][7] === 'r');
            castlingRights.q = (ba[0][0] === 'r');
        } else {
            castlingRights.k = false;
            castlingRights.q = false;
        }
    }

    function getCastlingString() {
        let s = '';
        if (castlingRights.K) s += 'K'; if (castlingRights.Q) s += 'Q';
        if (castlingRights.k) s += 'k'; if (castlingRights.q) s += 'q';
        return s || '-';
    }

    function updateCastlingRights(move) {
        const f = move.slice(0,2), t = move.slice(2,4);
        if (f==='e1') {castlingRights.K=false; castlingRights.Q=false;}
        if (f==='e8') {castlingRights.k=false; castlingRights.q=false;}
        if (f==='h1') castlingRights.K=false; if (f==='a1') castlingRights.Q=false;
        if (f==='h8') castlingRights.k=false; if (f==='a8') castlingRights.q=false;
        if (t==='h1') castlingRights.K=false; if (t==='a1') castlingRights.Q=false;
        if (t==='h8') castlingRights.k=false; if (t==='a8') castlingRights.q=false;
    }

    function applySettings(s) {
        if (!s || typeof s !== 'object') return;
        if (typeof s.enabled === 'boolean') enabled = s.enabled;
        if (typeof s.autoMove === 'boolean') autoMove = s.autoMove;
        if (typeof s.showArrow === 'boolean') showArrow = s.showArrow;
        if (!enabled) {
            pendingPromotion = null;
            clearOverlay();
        }
        if (!showArrow) clearOverlay();
        syncPanelSettings();
    }
    function broadcastSettings(s = {enabled,autoMove,showArrow}) {
        try {
            window.postMessage({ type: 'CAISSA_FB_SETTINGS', settings: s }, '*');
            if (window.top && window.top !== window) window.top.postMessage({ type: 'CAISSA_FB_SETTINGS', settings: s }, '*');
        } catch(e){}
    }
    function saveSettings() { try { localStorage.setItem('CAISSA_FB_SETTINGS', JSON.stringify({enabled,autoMove,showArrow})); } catch(e){} broadcastSettings(); }
    function syncPanelSettings() {
        if (!panel) return;
        const e=panel.querySelector('#caissa-enabled'), a=panel.querySelector('#caissa-auto'), r=panel.querySelector('#caissa-arrow');
        if(e) e.checked=enabled; if(a) a.checked=autoMove; if(r) r.checked=showArrow;
    }

    if (IS_GAME_FRAME) {
        ensurePanel();
    } else if (!IS_TOP) {
        window.addEventListener('message', ev => {
            if (ev.data?.type === 'CAISSA_FB_SETTINGS') { applySettings(ev.data.settings); persistSettings(ev.data.settings); broadcastSettings(ev.data.settings); }
        });
    }
    try { const raw = localStorage.getItem('CAISSA_FB_SETTINGS'); if (raw) applySettings(JSON.parse(raw)); } catch(e){}
    function persistSettings(s) { try { localStorage.setItem('CAISSA_FB_SETTINGS', JSON.stringify(s)); } catch(e){} }

    function pageWindow() { return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window; }
    function getPieceColor(p) { if(!p) return null; if(p.color==='w'||p.color==='b') return p.color; return String(p.sid||p.face||p.id||'').charAt(0)==='b'?'b':'w'; }
    function getPieceType(p) { if(!p) return null; return p.type || String(p.sid||p.face||p.id||'').charAt(1); }
    function opposite(c) { return c==='b'?'w':'b'; }
    function firstTurnColor(app) { return app && app.firstTurnSlotId === 1 ? 'b' : 'w'; }
    function inferSideToMove(app, board) {
        const t = Number(board?.lastMoveTargetPos);
        if (Number.isInteger(t) && t >= 0 && t < board.positions.length) {
            const mp = board.positions[t]?.piece, mc = getPieceColor(mp);
            if (mc === 'w' || mc === 'b') return opposite(mc);
        }
        return firstTurnColor(app);
    }
    function squareToSid(sq) { if(!/^[a-h][1-8]$/.test(sq||'')) return -1; return (Number(sq[1])-1)*8 + (sq.charCodeAt(0)-97); }
    function sidToSquare(sid) { return `${String.fromCharCode(97 + sid%8)}${Math.floor(sid/8)+1}`; }

    function getStagePoint(board, position) {
        try {
            if (board.container && typeof board.container.localToGlobal === 'function') {
                return board.container.localToGlobal(position.x, position.y);
            }
        } catch(e) {}
        return {
            x: (board.container?.x || 0) - (board.container?.regX || 0) + position.x,
            y: (board.container?.y || 0) - (board.container?.regY || 0) + position.y
        };
    }

    function readSquareCenters(board) {
        const raw = [];
        for (let sid = 0; sid < 64; sid++) {
            const position = board.positions[sid];
            if (!position) continue;
            const point = getStagePoint(board, position);
            if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
                raw.push({ x: point.x, y: point.y });
            }
        }
        if (raw.length < 64) return {};

        const xs = raw.map(point => point.x);
        const ys = raw.map(point => point.y);
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const minY = Math.min(...ys), maxY = Math.max(...ys);
        const stepX = (maxX - minX) / 7;
        const stepY = (maxY - minY) / 7;
        const centers = {};

        for (let sid = 0; sid < 64; sid++) {
            const file = sid % 8;
            const rank = Math.floor(sid / 8);
            centers[sidToSquare(sid)] = board.whiteInBottom
                ? { x: minX + file * stepX, y: minY + (7 - rank) * stepY }
                : { x: maxX - file * stepX, y: minY + rank * stepY };
        }
        return centers;
    }

    function buildOpeningBook(lines) {
        const book = {};
        for (const line of lines) {
            const moves = String(line.moves||'').trim().split(/\s+/).filter(Boolean);
            const board = boardFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR'); let side = 'w';
            for (const m of moves) {
                const k = `${fenFromBoard(board)} ${side}`;
                if(!book[k]) book[k] = [];
                if (!book[k].some(x => x.move === m)) book[k].push({move:m, name:line.name});
                applyUciToBoard(board,m); side=opposite(side);
            }
        }
        return book;
    }

    function boardFromFen(bp) {
        const b = Array.from({length:8},()=>Array(8).fill(null)); const rows = String(bp||'').split('/');
        for(let r=0;r<8;r++){let f=0; for(const ch of rows[r]||''){if(/\d/.test(ch)) f+=Number(ch); else if(f<8) b[r][f++]=ch;}} return b;
    }
    function fenFromBoard(b) {
        return b.map(r=>{let o='',e=0; for(const p of r){if(!p) e++; else{if(e) o+=e; e=0; o+=p;}} return o+(e||'');}).join('/');
    }
    function squareToBoardIndex(sq) { return { row: 8-Number(sq[1]), file: sq.charCodeAt(0)-97 }; }

    function applyUciToBoard(b, m) {
        if(!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m||'')) return;
        const f=squareToBoardIndex(m.slice(0,2)), t=squareToBoardIndex(m.slice(2,4)); let p=b[f.row]?.[f.file]; if(!p) return;
        b[f.row][f.file]=null;
        if ((p === 'P' || p === 'p') && f.file !== t.file && !b[t.row][t.file]) b[f.row][t.file] = null;
        const pr=m[4]; if(pr) p=p===p.toUpperCase()?pr.toUpperCase():pr;
        b[t.row][t.file]=p;
        if(p==='K'&&m==='e1g1') moveRook(b,'h1','f1'); if(p==='K'&&m==='e1c1') moveRook(b,'a1','d1');
        if(p==='k'&&m==='e8g8') moveRook(b,'h8','f8'); if(p==='k'&&m==='e8c8') moveRook(b,'a8','d8');
    }
    function moveRook(b, fs, ts) {
        const f=squareToBoardIndex(fs), t=squareToBoardIndex(ts); const r=b[f.row]?.[f.file]; if(!r) return;
        b[f.row][f.file]=null; b[t.row][t.file]=r;
    }

    function getFacebookBoardClientBounds() {
        const canvas = latestState?.app?.stage?.canvas || document.querySelector('canvas');
        if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const canvasRatio = rect.height / rect.width;
        const boardSize = Math.min(rect.width * 0.92, rect.height * 0.58);
        if (!Number.isFinite(boardSize) || boardSize <= 0) return null;
        return {
            left: rect.left + ((rect.width - boardSize) / 2),
            top: rect.top + (canvasRatio > 1.2 ? rect.height * 0.295 : (rect.height - boardSize) / 2),
            size: boardSize,
            canvasRect: rect
        };
    }
    function squareClientPoint(square) {
        const bounds = getFacebookBoardClientBounds();
        if (!bounds) return null;
        const fileIndex = square.charCodeAt(0) - 97;
        const rankIndex = parseInt(square[1], 10) - 1;
        const whiteInBottom = latestState?.appState?.whiteInBottom !== false;
        const xIndex = whiteInBottom ? fileIndex : 7 - fileIndex;
        const yIndex = whiteInBottom ? 7 - rankIndex : rankIndex;
        const squareSize = bounds.size / 8;
        return {
            x: bounds.left + (xIndex + 0.5) * squareSize,
            y: bounds.top + (yIndex + 0.5) * squareSize
        };
    }

    function squareArrowClientPoint(square) {
        const point = latestState?.squareCenters?.[square];
        const canvas = latestState?.app?.stage?.canvas || document.querySelector('canvas');
        if (!point || !canvas) return squareClientPoint(square);
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return squareClientPoint(square);
        const scaleX = rect.width / (latestState.appState.canvasWidth || canvas.width || rect.width);
        const scaleY = rect.height / (latestState.appState.canvasHeight || canvas.height || rect.height);
        return {
            x: rect.left + point.x * scaleX,
            y: rect.top + point.y * scaleY
        };
    }

    function readBoardState() {
        const app=pageWindow().app, b=app&&app.board;
        if(!b||!Array.isArray(b.positions)||b.positions.length<64) return null;
        const ba=Array.from({length:8},()=>Array(8).fill(null));
        for(let s=0;s<64;s++){
            const p=b.positions[s]?.piece; if(!p) continue;
            const c=getPieceColor(p), t=getPieceType(p);
            if(!c||!/[kqrbnp]/.test(t)) continue;
            ba[7-Math.floor(s/8)][s%8]=c==='w'?t.toUpperCase():t;
        }
        sanitizeCastlingRights(ba);
        const bp = ba.map(r=>{let o='',e=0; for(const p of r){if(!p) e++; else{if(e) o+=e; e=0; o+=p;}} return o+(e||'');}).join('/');
        const side = inferSideToMove(app, b), canvas = app.stage?.canvas || document.querySelector('canvas');
        return { app, board:b, fen:`${bp} ${side} ${getCastlingString()} - 0 1`, side, squareCenters:readSquareCenters(b),
            appState:{ isPlaying:!!app.isPlaying, mySlotId:app.mySlotId, firstTurnSlotId:app.firstTurnSlotId, whiteInBottom:!!b.whiteInBottom,
                lastMoveSourcePos:b.lastMoveSourcePos, lastMoveTargetPos:b.lastMoveTargetPos, canvasWidth:canvas?.width||0, canvasHeight:canvas?.height||0 } };
    }
    function playerColor(st) { return Number(st.appState.mySlotId)===1?'b':'w'; }
    function countPiecesFromFen(f) { return (String(f||'').split(' ')[0].match(/[prnbqkPRNBQK]/g)||[]).length; }
    function isOpeningPosition(f) { const b=String(f||'').split(' ')[0]; return countPiecesFromFen(f)>=31 && ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR','rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR','rnbqkbnr/ppp1pppp/8/3p4/8/8/PPPPPPPP/RNBQKBNR'].includes(b); }

    function bookMoveForFen(f) {
        const p=String(f||'').trim().split(/\s+/);
        const h=OPENING_BOOK[`${p[0]||''} ${p[1]||''}`];
        if (!h || !h.length) return null;
        const choice = h[Math.floor(Math.random() * h.length)];
        return (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(choice.move)) ? choice : null;
    }

    function resetEngineClock(r) { engineRemainingMs=ENGINE_TOTAL_MS; lastRequestedFen=''; lastMovedFen=''; status(`Reset: ${r}`); }

    function detectNewGame(st) {
        if(st.board!==lastBoardRef){
            lastBoardRef=st.board;
            castlingRights = { K: true, Q: true, k: true, q: true };
            resetEngineClock('board mới');
            return;
        }
        if(st.fen!==lastFen && isOpeningPosition(st.fen) && !isOpeningPosition(lastFen)){
            castlingRights = { K: true, Q: true, k: true, q: true };
            resetEngineClock('opening mới');
        }
    }

    function requestBestMove(fen, mine) {
        const rem=Math.max(ENGINE_SAFETY_MS, engineRemainingMs-ENGINE_SAFETY_MS);
        const payload=JSON.stringify({fen, wtime:mine==='w'?rem:ENGINE_TOTAL_MS, btime:mine==='b'?rem:ENGINE_TOTAL_MS, winc:ENGINE_INCREMENT_MS, binc:ENGINE_INCREMENT_MS});
        const timeout=rem+4000;
        const parse=t=>{const d=JSON.parse(t||'{}'); if(!d.ok) throw new Error(d.error||`bridge: ${t.slice(0,160)}`); return d;};
        const gmReq = typeof GM_xmlhttpRequest==='function'?GM_xmlhttpRequest:(typeof GM!=='undefined'&&GM.xmlHttpRequest?GM.xmlHttpRequest:null);
        const attempts=[];
        for(const url of BRIDGE_URLS){
            if(gmReq) attempts.push(new Promise((res,rej)=>gmReq({method:'POST',url,headers:{'Content-Type':'application/json'},data:payload,timeout,onload:r=>{try{if(r.status<200||r.status>=300)throw new Error(`${url} HTTP ${r.status}`);res(parse(r.responseText));}catch(e){rej(e);}},onerror:e=>rej(new Error(`${url} offline`)),ontimeout:()=>rej(new Error(`${url} timeout`))})));
            if(typeof fetch==='function'){const c=new AbortController(),tm=setTimeout(()=>c.abort(),timeout); attempts.push(fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:payload,signal:c.signal}).then(async r=>{const t=await r.text();if(!r.ok)throw new Error(`${url} HTTP ${r.status}`);return parse(t);}).catch(e=>{if(e.name==='AbortError')throw new Error(`${url} fetch timeout`);throw e;}).finally(()=>clearTimeout(tm)));}
        }
        if(!attempts.length) return Promise.reject(new Error('No request method'));
        return withTimeout(Promise.any(attempts), timeout+800, 'Bridge stuck');
    }
    function withTimeout(p,t,l){return new Promise((res,rej)=>{const tm=setTimeout(()=>rej(new Error(`${l} after ${t}ms`)),t);p.then(v=>{clearTimeout(tm);res(v);},e=>{clearTimeout(tm);if(e instanceof AggregateError)rej(new Error(e.errors.map(x=>x.message||String(x)).join(' | ')));else rej(e);});});}

    function isCastlingMove(m) { return ['e1g1','e1c1','e8g8','e8c8'].includes(m); }

    function variationMoves(info) {
        const raw = Array.isArray(info?.pv) ? info.pv : String(info?.pv || '').trim().split(/\s+/);
        const moves = raw.filter(move => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move));
        if (info?.bestmove && moves[0] !== info.bestmove) moves.unshift(info.bestmove);
        return moves.slice(0, 3);
    }

    function drawVariation(info) {
        if (!showArrow || !latestState) {
            if (!showArrow) clearOverlay();
            return;
        }

        const moves = variationMoves(info);
        if (!moves.length) {
            clearOverlay();
            return;
        }

        if (!overlay) {
            overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
            document.documentElement.appendChild(overlay);
        }
        while (overlay.firstChild) overlay.removeChild(overlay.firstChild);

        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', window.innerWidth);
        svg.setAttribute('height', window.innerHeight);
        svg.style.cssText = 'position:absolute;left:0;top:0;';

        const styles = [
            { color:'#35d45a', width:8, dash:'', label:'Best' },
            { color:'#ff4d5a', width:6, dash:'12 8', label:'Đối thủ' },
            { color:'#38a7ff', width:6, dash:'4 7', label:'Mình tiếp' }
        ];
        const markers = [];
        const lines = [];
        const validMoves = [];

        moves.forEach((move, index) => {
            const from = squareArrowClientPoint(move.slice(0, 2));
            const to = squareArrowClientPoint(move.slice(2, 4));
            if (!from || !to) return;

            const style = styles[index];
            const marker = `caissaHead${index}`;
            const dash = style.dash ? ` stroke-dasharray="${style.dash}"` : '';
            markers.push(`<marker id="${marker}" markerWidth="10" markerHeight="10" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L8,3 z" fill="${style.color}"/></marker>`);
            lines.push(`<line x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" stroke="${style.color}" stroke-width="${style.width}" stroke-linecap="round"${dash} marker-end="url(#${marker})" opacity="0.88"/>`);
            validMoves.push({ move, from, to, style });
        });

        if (!validMoves.length) {
            clearOverlay();
            return;
        }

        svg.innerHTML = `<defs>${markers.join('')}</defs>${lines.join('')}`;
        overlay.appendChild(svg);

        const label = document.createElement('div');
        const score = Array.isArray(info?.score)
            ? info.score.join(' ')
            : String(info?.score || '').trim();
        label.innerHTML = validMoves.map(({move, style}) =>
            `<span style="color:${style.color}">${style.label}: ${move}</span>`
        ).join(' &nbsp; ') + (score ? ` <span style="color:#fff">${score}</span>` : '');
        const points = validMoves.flatMap(({from, to}) => [from, to]);
        label.style.cssText = `position:absolute;left:${Math.min(...points.map(p => p.x))}px;top:${Math.min(...points.map(p => p.y)) - 28}px;background:#111;border:1px solid #35d45a;color:#fff;border-radius:6px;padding:4px 7px;font:700 12px Arial;white-space:nowrap;`;
        overlay.appendChild(label);
    }

    function clearOverlay() {
        if (!overlay) return;
        while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
        overlay.remove();
        overlay = null;
    }

    function safelyDrawVariation(info) {
        if (!showArrow) {
            clearOverlay();
            return false;
        }
        try {
            drawVariation(info);
            return true;
        } catch (error) {
            clearOverlay();
            console.error('[Caissa FB] draw error (engine/auto continues)', error);
            return false;
        }
    }

    function dispatchSafe(target, event) {
        try { target.dispatchEvent(event); } catch(e) {}
    }

    function eventTargetsAt(x, y) {
        const targets = [];
        const direct = document.elementFromPoint(x, y);
        const canvas = latestState?.app?.stage?.canvas || document.querySelector('canvas');
        if (direct) targets.push(direct);
        if (canvas && canvas !== direct) targets.push(canvas);
        if (!targets.includes(document)) targets.push(document);
        return targets;
    }

    function clickClientPoint(x, y) {
        const targets = eventTargetsAt(x, y);
        if (!targets.length) return;

        const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, button: 0 };
        for (const target of targets) {
            const down = { ...base, buttons: 1 };
            const up = { ...base, buttons: 0 };
            if (typeof PointerEvent === 'function') {
                try { dispatchSafe(target, new PointerEvent('pointerover', { ...down, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
                try { dispatchSafe(target, new PointerEvent('pointerenter', { ...down, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
                try { dispatchSafe(target, new PointerEvent('pointermove', { ...down, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
                try { dispatchSafe(target, new PointerEvent('pointerdown', { ...down, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
            }
            try { dispatchSafe(target, new MouseEvent('mouseover', down)); } catch(e) {}
            try { dispatchSafe(target, new MouseEvent('mousemove', down)); } catch(e) {}
            try { dispatchSafe(target, new MouseEvent('mousedown', down)); } catch(e) {}
            if (typeof TouchEvent === 'function' && typeof Touch === 'function') {
                try {
                    const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y, screenX: x, screenY: y, pageX: x + window.scrollX, pageY: y + window.scrollY, radiusX: 2, radiusY: 2, force: 1 });
                    dispatchSafe(target, new TouchEvent('touchstart', { bubbles: true, cancelable: true, composed: true, touches: [touch], targetTouches: [touch], changedTouches: [touch] }));
                    dispatchSafe(target, new TouchEvent('touchend', { bubbles: true, cancelable: true, composed: true, touches: [], targetTouches: [], changedTouches: [touch] }));
                } catch(e) {}
            }
            if (typeof PointerEvent === 'function') {
                try { dispatchSafe(target, new PointerEvent('pointerup', { ...up, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
            }
            try { dispatchSafe(target, new MouseEvent('mouseup', up)); } catch(e) {}
            try { dispatchSafe(target, new MouseEvent('click', up)); } catch(e) {}
        }
    }

    function promotionPieceIndex(piece) {
        piece = String(piece || '').toLowerCase();
        return piece === 'q' ? 0 : piece === 'r' ? 1 : piece === 'b' ? 2 : 3;
    }

    function normText(s) {
        return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    }

    function findPromotionDialog() {
        const nodes = [...document.querySelectorAll('div, span, h1, h2, h3, p')];
        const title = nodes.find(el => {
            const t = normText(el.textContent).replace(/\s+/g, ' ').trim();
            return t.includes('phong cap cho tot') || t.includes('promotion');
        });
        if (!title) return null;

        let best = title.closest('[role="dialog"], [aria-modal="true"]');
        if (best) return best;

        let cur = title;
        for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
            const rect = cur.getBoundingClientRect();
            const bigEnough = rect.width >= 260 && rect.height >= 220;
            const hasPieceLikeChild = [...cur.querySelectorAll('div, button, img, [role="button"]')].some(el => {
                const r = el.getBoundingClientRect();
                return r.width >= 55 && r.height >= 55 && Math.abs(r.width - r.height) < 35;
            });
            if (bigEnough && hasPieceLikeChild) best = cur;
        }
        return best || title.parentElement;
    }

    function clickPromotionPoint(piece, cx, cy, source) {
        status(`Clicking promotion ${piece.toUpperCase()} at (${cx.toFixed(0)}, ${cy.toFixed(0)}) via ${source} - attempt #${promotionClickAttempts + 1}`);
        // drawPromotionDebugMarker removed
        tryInternalPromotion(piece);
        tryStagePromotionTap(cx, cy);

        const points = [
            [0, 0],
            [-18, 0], [18, 0],
            [0, -14], [0, 14],
            [-16, -12], [16, -12],
            [-16, 12], [16, 12]
        ];
        points.forEach(([dx, dy], i) => {
            setTimeout(() => {
                clickClientPoint(cx + dx, cy + dy);
                tryStagePromotionTap(cx + dx, cy + dy);
            }, i * 55);
        });
        setTimeout(() => tryInternalPromotion(piece), 180);
        setTimeout(() => tryInternalPromotion(piece), 520);
        setTimeout(() => tryStagePromotionTap(cx, cy), 760);

        lastPromotionClickTime = Date.now();
        promotionClickAttempts++;
        setTimeout(() => {
            if (pendingPromotion) {
                pendingPromotion = null;
                promotionClickAttempts = 0;
                status('Promotion cleared');
            }
        }, 900);
        return true;
    }

    function tryStagePromotionTap(clientX, clientY) {
        const app = latestState?.app || pageWindow().app;
        const stage = app?.stage || app?.rootStage || app?.gameStage;
        const canvas = stage?.canvas || app?.stage?.canvas || document.querySelector('canvas');
        const rect = canvas?.getBoundingClientRect();
        if (!stage || !rect) return false;

        const localX = (clientX - rect.left) * ((canvas.width || rect.width) / rect.width);
        const localY = (clientY - rect.top) * ((canvas.height || rect.height) / rect.height);
        const pageX = clientX + window.scrollX;
        const pageY = clientY + window.scrollY;
        function mkStageEvent(type, buttons) {
            return {
                type,
                target: canvas,
                currentTarget: canvas,
                clientX, clientY, pageX, pageY,
                screenX: clientX, screenY: clientY,
                stageX: localX, stageY: localY,
                rawX: localX, rawY: localY,
                localX, localY,
                button: 0, buttons,
                pointerId: 1,
                pointerType: 'mouse',
                isPrimary: true,
                nativeEvent: { type, clientX, clientY, pageX, pageY, button: 0, buttons },
                preventDefault(){},
                stopPropagation(){}
            };
        }
        const eDown = mkStageEvent('mousedown', 1);
        const eMove = mkStageEvent('mousemove', 1);
        const eUp = mkStageEvent('mouseup', 0);
        const eClick = mkStageEvent('click', 0);

        let ok = false;
        function call(obj, name, args) {
            if (!obj || typeof obj[name] !== 'function') return;
            try {
                obj[name].apply(obj, args);
                console.log('[Caissa FB] stage tap', name, args.map(v => typeof v === 'object' ? (v.type || 'obj') : v));
                ok = true;
            } catch(err) {}
        }

        try {
            stage.mouseX = localX;
            stage.mouseY = localY;
            stage._mouseOverX = localX;
            stage._mouseOverY = localY;
            if (stage._pointerData) {
                stage._pointerData[1] = { x: localX, y: localY, inBounds: true, target: canvas, posEvtObj: eDown, rawX: localX, rawY: localY };
            }
        } catch(e) {}

        call(stage, '_handlePointerDown', [1, eDown, pageX, pageY]);
        call(stage, '_handlePointerMove', [1, eMove, pageX, pageY]);
        call(stage, '_handlePointerUp', [1, eUp, false]);
        call(stage, '_handlePointerUp', [1, eUp, true]);
        call(stage, '_handleMouseDown', [eDown]);
        call(stage, '_handleMouseMove', [eMove]);
        call(stage, '_handleMouseUp', [eUp]);
        call(stage, '_handleDoubleClick', [eClick]);

        for (const obj of [stage, app, app?.board].filter(Boolean)) {
            for (const baseName of ['onMouseDown','onMouseUp','onClick','onTap','mouseDown','mouseUp','click','tap','pointerDown','pointerUp','handleClick','handleTap']) {
                const ev = /up|click|tap/i.test(baseName) ? eUp : eDown;
                call(obj, baseName, [ev]);
                call(obj, baseName, [localX, localY, ev]);
                call(obj, baseName, [clientX, clientY, ev]);
            }
        }

        if (ok) status(`Stage promotion tap tried at client=(${clientX.toFixed(0)},${clientY.toFixed(0)}) local=(${localX.toFixed(0)},${localY.toFixed(0)})`);
        return ok;
    }

    function promotionArgs(piece) {
        const p = String(piece || 'q').toLowerCase();
        const name = p === 'q' ? 'queen' : p === 'r' ? 'rook' : p === 'b' ? 'bishop' : 'knight';
        const type = p === 'q' ? 'Q' : p === 'r' ? 'R' : p === 'b' ? 'B' : 'N';
        const idx = promotionPieceIndex(p);
        const toSid = pendingPromotion?.toSquare ? squareToSid(pendingPromotion.toSquare) : undefined;
        return [
            [p], [type], [name], [name[0].toUpperCase() + name.slice(1)], [idx],
            [{ piece: p, type: p, name, promotion: p }],
            [toSid, p], [toSid, type], [toSid, name],
            [p, toSid], [type, toSid], [name, toSid]
        ].filter(args => args.every(v => v !== undefined && v !== -1));
    }

    function tryInternalPromotion(piece) {
        const roots = [
            ['app', latestState?.app],
            ['board', latestState?.board],
            ['page.app', pageWindow().app],
            ['page.app.board', pageWindow().app?.board]
        ].filter(([, obj]) => obj && typeof obj === 'object');
        const methodName = /(promot|promotion|upgrade|selectpromotion|choosepromotion|pickpromotion|pawnpromotion)/i;
        const badMethodName = /^(show|open|display|render|draw|create|build|init|set).*promotion|promotion.*(dialog|popup|view|ui)$/i;
        const seen = new WeakSet();
        const argsList = promotionArgs(piece);
        let tried = 0;

        function scan(obj, path, depth) {
            if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || seen.has(obj) || depth > 4 || tried > 60) return false;
            seen.add(obj);
            let keys = [];
            try { keys = [...new Set([...Object.keys(obj), ...Object.getOwnPropertyNames(Object.getPrototypeOf(obj) || {})])]; } catch(e) { return false; }

            for (const key of keys) {
                if (key === 'constructor' || !methodName.test(key)) continue;
                if (badMethodName.test(key)) {
                    console.log('[Caissa FB] skipping non-picker promotion method', `${path}.${key}`);
                    continue;
                }
                let fn;
                try { fn = obj[key]; } catch(e) { continue; }
                if (typeof fn !== 'function') continue;
                for (const args of argsList) {
                    tried++;
                    try {
                        console.log('[Caissa FB] trying internal promotion', `${path}.${key}`, args);
                        const ret = fn.apply(obj, args);
                        status(`Internal promotion tried: ${path}.${key}(${args.map(String).join(',')})`);
                        if (ret !== false) return true;
                    } catch(e) {}
                }
            }

            for (const key of keys.slice(0, 80)) {
                if (/^(parent|children|stage|canvas|view|texture|cache|renderer|_events)$/i.test(key)) continue;
                let child;
                try { child = obj[key]; } catch(e) { continue; }
                if (child && typeof child === 'object') {
                    if (scan(child, `${path}.${key}`, depth + 1)) return true;
                }
            }
            return false;
        }

        for (const [path, obj] of roots) {
            if (scan(obj, path, 0)) return true;
        }

        const board = latestState?.board;
        if (board && typeof board.moveRequested === 'function' && pendingPromotion?.toSquare) {
            const toSid = squareToSid(pendingPromotion.toSquare);
            for (const arg of [piece, String(piece).toUpperCase(), promotionArgs(piece)[2]?.[0]]) {
                try {
                    console.log('[Caissa FB] trying moveRequested promotion arg', arg);
                    board.moveRequested(null, toSid, arg);
                    status(`Internal promotion tried: board.moveRequested(null, ${toSid}, ${arg})`);
                    return true;
                } catch(e) {}
            }
        }
        status(`Internal promotion: no callable method found after ${tried} tries`);
        return false;
    }

    function schedulePromotionClicks() {
        if (!pendingPromotion || !autoMove) return;
        setTimeout(() => handlePromotionByScreenCoords(), 260);
        setTimeout(() => handlePromotionByScreenCoords(), 850);
        setTimeout(() => handlePromotionByScreenCoords(), 1450);
    }

    function promotionFallbackPoint(piece) {
        const canvas = latestState?.app?.stage?.canvas || document.querySelector('canvas');
        const rect = canvas?.getBoundingClientRect();
        if (!rect || !rect.width || !rect.height) return null;

        const size = Math.min(rect.width * 0.92, rect.height * 0.58);
        const centerX = rect.left + rect.width / 2;
        const topY = rect.top + rect.height * 0.41;
        const gap = size * 0.315;
        const idx = promotionPieceIndex(piece);
        const ox = PROMOTION_OFFSET_X, oy = PROMOTION_OFFSET_Y;
        if (idx === 0) return { x: centerX - gap + ox, y: topY + oy };
        if (idx === 1) return { x: centerX + ox, y: topY + oy };
        if (idx === 2) return { x: centerX + gap + ox, y: topY + oy };
        return { x: centerX + ox, y: topY + gap + oy };
    }

    function findPromotionPieces() {
        const dialog = findPromotionDialog();
        if (!dialog) return null;

        const candidates = [];
        const elements = dialog.querySelectorAll('div, button, img, [role="button"]');

        for (const el of elements) {
            const rect = el.getBoundingClientRect();
            if (rect.width >= 60 && rect.width <= 200 &&
                rect.height >= 60 && rect.height <= 200 &&
                Math.abs(rect.width - rect.height) < 30 &&
                el.offsetParent !== null) {

                const hasImage = el.querySelector('img') !== null;
                const hasPieceClass = el.className && typeof el.className === 'string' &&
                    (el.className.includes('piece') || el.className.includes('Piece'));

                if (hasImage || hasPieceClass || rect.width > 80) {
                    candidates.push({
                        el,
                        rect,
                        x: rect.left + rect.width/2,
                        y: rect.top + rect.height/2,
                        top: rect.top,
                        left: rect.left
                    });
                }
            }
        }

        const ROW_THRESHOLD = 50;
        const rows = [];

        for (const piece of candidates) {
            let placed = false;
            for (const row of rows) {
                if (Math.abs(row.y - piece.top) < ROW_THRESHOLD) {
                    row.pieces.push(piece);
                    placed = true;
                    break;
                }
            }
            if (!placed) {
                rows.push({ y: piece.top, pieces: [piece] });
            }
        }

        rows.sort((a, b) => a.y - b.y);

        for (const row of rows) {
            row.pieces.sort((a, b) => a.left - b.left);
        }

        const sorted = [];
        for (const row of rows) {
            sorted.push(...row.pieces);
        }

        const unique = [];
        for (const piece of sorted) {
            if (!unique.some(x => Math.abs(x.x - piece.x) < 8 && Math.abs(x.y - piece.y) < 8)) {
                unique.push(piece);
            }
        }

        return { dialog, pieces: unique };
    }

    function handlePromotionByScreenCoords() {
        if (!pendingPromotion || !autoMove) return false;
        const now = Date.now();
        if (now - lastPromotionClickTime < 500) return false;

        const piece = pendingPromotion.piece.toLowerCase();
        const result = findPromotionPieces();
        if (!result || result.pieces.length === 0) {
            const fallback = promotionFallbackPoint(piece);
            if (fallback) return clickPromotionPoint(piece, fallback.x, fallback.y, 'canvas fallback');

            lastPromotionClickTime = now;
            promotionClickAttempts++;
            if (promotionClickAttempts > 15) {
                status('Promotion failed: no pieces found after 15 attempts');
                pendingPromotion = null;
                promotionClickAttempts = 0;
            }
            return false;
        }

        const pieceIndex = promotionPieceIndex(piece);

        if (pieceIndex >= result.pieces.length) {
            const fallback = promotionFallbackPoint(piece);
            if (fallback) return clickPromotionPoint(piece, fallback.x, fallback.y, `canvas fallback (${result.pieces.length} DOM pieces)`);
            status(`Promotion failed: need index ${pieceIndex} but only ${result.pieces.length} pieces`);
            return false;
        }

        const target = result.pieces[pieceIndex];
        return clickPromotionPoint(piece, target.x, target.y, `${result.pieces.length} DOM pieces`);
    }

    function playMove(move) {
        if(!enabled || !autoMove) { status('[auto] OFF'); return false; }
        if(!latestState || !/^[a-h][1-8][a-h][1-8]/.test(move||'')) return false;
        const from=move.slice(0,2), to=move.slice(2,4), promo=move[4]||null;
        const fromSid=squareToSid(from), toSid=squareToSid(to);
        const piece=latestState.board.positions[fromSid]?.piece;
        if(!piece || !Number.isInteger(toSid)) return false;

        if(promo) {
            pendingPromotion = { piece: promo, toSquare: to, side: latestState.side };
            promotionClickAttempts = 0;
        }

        try {
            if (typeof latestState.board.moveRequested === 'function') {
                if (isCastlingMove(move)) {
                    let rf, rt;
                    if(move==='e1g1'){rf='h1';rt='f1';}else if(move==='e1c1'){rf='a1';rt='d1';}
                    else if(move==='e8g8'){rf='h8';rt='f8';}else if(move==='e8c8'){rf='a8';rt='d8';}
                    latestState.board.moveRequested(piece, toSid);
                    setTimeout(()=>{
                        const rs=squareToSid(rf),rts=squareToSid(rt),rp=latestState.board.positions[rs]?.piece;
                        if(rp) latestState.board.moveRequested(rp, rts);
                    },300);
                    updateCastlingRights(move); return true;
                }
                latestState.board.moveRequested(piece, toSid);
                updateCastlingRights(move);
                if (promo) schedulePromotionClicks();
                return true;
            }
        } catch(e) {}

        const ok = clickMoveWithPointer(from, to);
        if (ok && promo) schedulePromotionClicks();
        return ok;
    }

    function clickMoveWithPointer(from, to) {
        const a = squareClientPoint(from), b = squareClientPoint(to);
        if (!a || !b) return false;
        const isCastle = isCastlingMove(from + to);

        clickClientPoint(a.x, a.y);
        setTimeout(() => {
            clickClientPoint(b.x, b.y);
            if (isCastle) {
                let rf, rt;
                if(from+to==='e1g1'){rf='h1';rt='f1';}else if(from+to==='e1c1'){rf='a1';rt='d1';}
                else if(from+to==='e8g8'){rf='h8';rt='f8';}else if(from+to==='e8c8'){rf='a8';rt='d8';}
                const rA = squareClientPoint(rf), rB = squareClientPoint(rt);
                if (rA && rB) {
                    setTimeout(() => {
                        clickClientPoint(rA.x, rA.y);
                        setTimeout(() => clickClientPoint(rB.x, rB.y), 120);
                    }, 150);
                }
            }
        }, 120);

        updateCastlingRights(from + to);
        return true;
    }

    function ensurePanel() {
        if(panel||!IS_GAME_FRAME)return;
        if(!document.documentElement){setTimeout(ensurePanel,50);return;}
        panel=document.createElement('div');panel.style.cssText='position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#101411;color:#dfffe5;border:1px solid #35d45a;border-radius:8px;padding:8px 10px;font:700 12px Arial;min-width:230px;';
        panel.innerHTML=`<div style="font-size:14px;margin-bottom:6px">Caissa FB <span style="font-size:10px;color:#35d45a">v1.4.0</span><button id="caissa-reload" style="float:right;background:#35d45a;color:#111;border:none;border-radius:4px;padding:2px 8px;font:700 11px Arial;cursor:pointer">Reload</button></div><label><input id="caissa-enabled" type="checkbox" checked> Enabled</label><label style="margin-left:8px"><input id="caissa-auto" type="checkbox" checked> Auto</label><label style="margin-left:8px"><input id="caissa-arrow" type="checkbox" checked> Arrow</label><pre id="caissa-status" style="white-space:pre-wrap;margin:6px 0 0;max-height:110px;overflow:auto;font:11px Consolas,monospace;color:#dfffe5"></pre>`;
        document.documentElement.appendChild(panel); syncPanelSettings();
        panel.querySelector('#caissa-enabled').addEventListener('change', e=>{
            enabled=e.target.checked;
            if(!enabled){pendingPromotion=null;clearOverlay();}
            else lastRequestedFen='';
            saveSettings();
        });
        panel.querySelector('#caissa-auto').addEventListener('change', e=>{
            autoMove=e.target.checked;
            if(autoMove) lastRequestedFen='';
            saveSettings();
        });
        panel.querySelector('#caissa-arrow').addEventListener('change', e=>{showArrow=e.target.checked;if(!showArrow)clearOverlay();saveSettings();});
        panel.querySelector('#caissa-reload').addEventListener('click', () => {
            lastRequestedFen = '';
            lastMovedFen = '';
            engineRemainingMs = ENGINE_TOTAL_MS;
            requestBusy = false;
            status('Đã reload - sẵn sàng hỏi lại engine.');
        });
    }

    function status(text, fromFrame=false) {
        if(!IS_GAME_FRAME) return;
        ensurePanel();
        const el=panel&&panel.querySelector('#caissa-status');
        if(el) el.textContent=text;

        if (text !== lastStatusText) {
            statusUpdateCounter++;
            if (statusUpdateCounter % 10 === 0 || statusUpdateCounter <= 5) {
                console.log('[Caissa FB]', text);
            }
            lastStatusText = text;
        }
    }

    async function tick() {
        if (!IS_GAME_FRAME) return;
        if (!enabled || requestBusy) return;

        if (pendingPromotion && autoMove) {
            handlePromotionByScreenCoords();
        }

        const state = readBoardState();
        if (!state) { status('Chưa thấy board'); return; }

        if (!state.fen.includes('K') || !state.fen.includes('k')) {
            status(`FEN thiếu vua: ${state.fen}\nĐang chờ game ổn định...`);
            return;
        }

        const fenRows = state.fen.split(' ')[0].split('/');
        if (/[pP]/.test(fenRows[0]) || /[pP]/.test(fenRows[7])) {
            status('Đang chờ chọn quân phong cấp...');
            return;
        }

        latestState = state; detectNewGame(state);
        if (state.fen !== lastFen) {
            lastFen = state.fen;
            settleUntil = Date.now() + START_DELAY_MS;
            clearOverlay();
        }

        const mine = playerColor(state), myTurn = state.side === mine, wait = Math.max(0, settleUntil - Date.now());
        status(`${state.fen}\nmy=${mine} turn=${state.side} ${myTurn?'LUOT CUA BAN':'CHO'} wait=${wait}\ncaissa_time=${(engineRemainingMs/1000).toFixed(1)}s`);
        if (!myTurn || wait > 0 || state.fen === lastRequestedFen) return;

        const book = bookMoveForFen(state.fen);
        if (book && state.fen !== lastMovedFen) {
            lastRequestedFen = state.fen;
            safelyDrawVariation({ bestmove: book.move, pv: [book.move] });
            status(`${state.fen}\nbook=${book.move}\nopening=${book.name}`);
            if (autoMove) { lastMovedFen = state.fen; setTimeout(()=>{if(enabled&&autoMove)playMove(book.move);},120); }
            return;
        }

        requestBusy = true; lastRequestedFen = state.fen; const startedAt = Date.now(); let chargedTime = false;
        try {
            status(`${state.fen}\nĐang hỏi Caissa...`);
            const res = await requestBestMove(state.fen, mine);
            engineRemainingMs = Math.max(0, engineRemainingMs - (Date.now()-startedAt) + ENGINE_INCREMENT_MS); chargedTime = true;
            if (!res.bestmove || res.bestmove==='(none)') throw new Error('Không có bestmove');
            if (!enabled) return;
            const n = (res.bestmove[4]?` [P: ${res.bestmove[4].toUpperCase()}]`:'') + (isCastlingMove(res.bestmove)?' [CASTLE]':'');
            status(`${state.fen}\nbestmove=${res.bestmove}${n}\ncaissa_time=${(engineRemainingMs/1000).toFixed(1)}s`);
            if (autoMove && state.fen !== lastMovedFen) { lastMovedFen = state.fen; setTimeout(()=>{if(enabled&&autoMove)playMove(res.bestmove);},250); }
            safelyDrawVariation(res);
        } catch(e) {
            status(`${state.fen}\nLỖI BRIDGE (đã chặn spam):\n${e.message}\nBấm [Reload] để thử lại.`);
            lastRequestedFen = state.fen;
        } finally {
            if (!chargedTime) engineRemainingMs = Math.max(0, engineRemainingMs - (Date.now()-startedAt));
            requestBusy = false;
        }
    }

    setInterval(tick, POLL_MS);
    setTimeout(tick, 1000);
})();
