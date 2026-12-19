/* ============================================================================
   即时象棋 RTS · 渲染层
   ----------------------------------------------------------------------------
   只读引擎状态并画到 canvas 上，不改动任何模拟数据（唯一例外是 setupCanvas
   里的 DPR 与缓存画布）。所有几何常量来自引擎，避免两处各写一份。
   ========================================================================== */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.XiangqiRender = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
'use strict';

/* 引擎挂在 globalThis 上（浏览器里就是 window）；Node 直接 require 时兜底走模块解析。 */
const X = root.Xiangqi
  || (typeof require === 'function' ? require('../engine/xiangqi.js') : null);
if (!X) throw new Error('ui/render.js 需要先载入 engine/xiangqi.js');

const {
  G, CONFIG, TYPE, NAME, VALUE, BOND_TYPES, BOND_NAME, E_HOME, MAX_STAR,
  COLS, ROWS, TILE, MARGIN, PIECE_R, SIM_STEP, CW, CH, BW, BH,
  PADS, K, inB, inPalace, crossed, isPad, md, other, clamp,
  bonds, effType, legDur, cdFor, eStep, eCross, findShield,
  pieceAt, pickAt, movingCount, pieceName, sideName, gridPx: gridPxFlat, humanControls, easeIO,
  /* genTargets 是 drawHints 的唯一数据源：漏了它就 ReferenceError，
     而且是在**点选棋子那一帧**才炸——异常抛出后 requestAnimationFrame 不再续排队，
     整个画面直接冻住。这种"只有交互时才炸"的漏项只能靠冒烟测试兜。 */
  genTargets
} = X;

const $ = id => document.getElementById(id);

/* ============================ 伪 3D 投影 =============================
   为什么不上 three.js：这个页面要求双击 index.html 就能开（file://），
   不能加载外部库、也不能等网络。所以用一套手写的透视投影 + Canvas 2D：
     横向按行缩放（远小近大），纵向压扁（俯视角度），再加"离地高度"。
   全部落在一个函数里，drawBoard / drawPieces / 特效都走它，
   几何只有一个来源，不会出现"棋子和格子各画各的"。

   tilt  = 纵向压缩，越小俯角越陡
   persp = 每行透视收缩，远端 0.93、近端 1.07
   ==================================================================== */
const VIEW = { tilt: 0.80, persp: 0.018, cx: CW / 2, cy: CH / 2 };
const scaleAt = gy => 1 + (gy - (ROWS - 1) / 2) * VIEW.persp;

/** 格点 + 离地高度 → 屏幕坐标。返回 [x, y, 该行的透视缩放] */
function project(gx, gy, h) {
  const s = scaleAt(gy);
  return [
    VIEW.cx + (gx - (COLS - 1) / 2) * TILE * s,
    VIEW.cy + (gy - (ROWS - 1) / 2) * TILE * VIEW.tilt * s - (h || 0),
    s
  ];
}
/* 覆盖掉原来的平坦 gridPx：渲染层从此全部走投影 */
const gridPx = (x, y) => { const p = project(x, y, 0); return [p[0], p[1]]; };

/* --------------------------------- Canvas -------------------------------- */
const cv = $('cv');
const ctx = cv.getContext('2d');
let DPR = 1;
let boardCache = null;

function buildBoardCache() {
  boardCache = document.createElement('canvas');
  boardCache.width = Math.round(CW * DPR);
  boardCache.height = Math.round(CH * DPR);
  const c = boardCache.getContext('2d');
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  drawBoard(c);
}
function setupCanvas() {
  DPR = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1));
  cv.width = Math.round(CW * DPR);
  cv.height = Math.round(CH * DPR);
  cv.style.aspectRatio = CW + ' / ' + CH;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  buildBoardCache();
}
setupCanvas();
window.addEventListener('resize', () => setupCanvas());

/* ============================ 状态高亮配色 ==============================
   两个维度要同时可读：**这子是谁的** 和 **它现在什么状态**。
   2 阵营 x 2 状态 = 4 个格子，光靠 4 个高饱和色相挤在同一张色轮上分不干净
   （必然有两对只差 50~60 度，在浅木底 + 米白棋子这种低对比环境里等于没分），
   所以一个维度交给颜色、另一个交给质感：

     阵营 -> 颜色家族（冷暖对立）
       红方 = 青绿系        黑方 = 金橙系
     状态 -> 质感（形状信号）
       正在飞 = 实色径向渐变 + 发光脉搏双环   （亮、有能量）
       冷却中 = 同族压暗 + 45 度斜纹 + 字变灰  （闷、被压住）

   '实色 vs 斜纹'这种形状差几乎不花认知成本，小屏、强光、色弱也一样成立。
   早先两边共用'翠青=飞 / 靛蓝=冷却'，两个色相只差 80 度、透明度又只有 .2x，
   叠在米白棋子和浅木底上全糊成一层灰——分不开的根子在这儿。

   改配色只改这张表；两方的键名就是引擎的 side（'r' / 'b'）。          */
const rgba = (rgb, a) => 'rgba(' + rgb + ',' + a + ')';

const STATE = {
  /* 红方 = 青绿系 */
  r: {
    fly:  { rgb: '10,196,170', f0: .46, f1: .20, ring: .96, glow: .62 },
    cool: { rgb: '14,96,88',   f0: .44, hatch: '8,62,57', ha: .34, ring: .55,
            arcRgb: '90,230,205' }
  },
  /* 黑方 = 金橙系 */
  b: {
    fly:  { rgb: '242,164,28', f0: .48, f1: .22, ring: .96, glow: .62 },
    cool: { rgb: '138,72,20',  f0: .44, hatch: '96,46,8', ha: .34, ring: .55,
            arcRgb: '250,190,96' }
  }
};

const PAL = p => STATE[p.side] || STATE.b;

/* ================================ 绘制：棋盘 ============================= */
function rr(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function drawBoard(c) {
  const ctx = c;

  /* 背景：原来的米色纸感，保留 */
  const bg = ctx.createLinearGradient(0, 0, CW, CH);
  bg.addColorStop(0, '#fbf3e2');
  bg.addColorStop(.45, '#f6ecd7');
  bg.addColorStop(1, '#eee0c6');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CW, CH);

  ctx.save();
  ctx.globalAlpha = .42;
  for (let i = 0; i < 26; i++) {
    const y = (i * 37.3) % CH;
    ctx.beginPath();
    ctx.strokeStyle = i % 3 === 0 ? 'rgba(176,146,102,.10)' : 'rgba(176,146,102,.055)';
    ctx.lineWidth = i % 3 === 0 ? 1.4 : 1;
    ctx.moveTo(0, y);
    ctx.bezierCurveTo(CW * .3, y + 6, CW * .7, y - 6, CW, y + 2);
    ctx.stroke();
  }
  ctx.restore();

  const poly = pts => {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
  };
  const cell = (x0, y0, x1, y1) => [project(x0, y0), project(x1, y0), project(x1, y1), project(x0, y1)];

  /* ---- 台面外框（比格线外扩半格）与板厚 ---- */
  const PAD = 0.80, TH = 18;
  const top = cell(-PAD, -PAD, COLS - 1 + PAD, ROWS - 1 + PAD);

  /* 整块棋盘的投影：先在地上压一片模糊的暗影，最后所有立体感都靠它托住 */
  ctx.save();
  ctx.filter = 'blur(10px)';
  ctx.fillStyle = 'rgba(86,58,24,.30)';
  poly([[top[0][0] + 6, top[0][1] + TH + 10], [top[1][0] + 8, top[1][1] + TH + 10],
        [top[2][0] + 10, top[2][1] + TH + 14], [top[3][0] + 8, top[3][1] + TH + 14]]);
  ctx.fill();
  ctx.restore();

  /* 侧面：先画，等会台面盖住上沿 */
  const gFront = ctx.createLinearGradient(0, top[3][1], 0, top[3][1] + TH);
  gFront.addColorStop(0, '#b58c56');
  gFront.addColorStop(1, '#7a5c35');
  ctx.fillStyle = gFront;
  poly([top[3], top[2], [top[2][0], top[2][1] + TH], [top[3][0], top[3][1] + TH]]);
  ctx.fill();

  const gLeft = ctx.createLinearGradient(top[0][0], 0, top[3][0], 0);
  gLeft.addColorStop(0, '#a37f4c');
  gLeft.addColorStop(1, '#cba36d');
  ctx.fillStyle = gLeft;
  poly([top[0], top[3], [top[3][0], top[3][1] + TH], [top[0][0], top[0][1] + TH]]);
  ctx.fill();

  /* 右侧壁：和左边对称，否则右边缘像被切断 */
  const gRight = ctx.createLinearGradient(top[1][0], 0, top[2][0], 0);
  gRight.addColorStop(0, '#c9a06a');
  gRight.addColorStop(1, '#8a663a');
  ctx.fillStyle = gRight;
  poly([top[1], top[2], [top[2][0], top[2][1] + TH], [top[1][0], top[1][1] + TH]]);
  ctx.fill();

  /* 台面底色：上暗下亮的木纹渐变 */
  const gTop = ctx.createLinearGradient(0, top[0][1], 0, top[3][1]);
  gTop.addColorStop(0, '#f6e8cd');
  gTop.addColorStop(.55, '#f2e0bd');
  gTop.addColorStop(1, '#eed7ae');
  poly(top);
  ctx.fillStyle = gTop;
  ctx.fill();

  /* 棋盘格交替底色（很淡，只为让平面有起伏感） */
  for (let gy = 0; gy < ROWS - 1; gy++) {
    for (let gx = 0; gx < COLS - 1; gx++) {
      if (((gx + gy) & 1) === 0) continue;
      poly(cell(gx, gy, gx + 1, gy + 1));
      ctx.fillStyle = 'rgba(190,156,106,.09)';
      ctx.fill();
    }
  }

  /* 格线 */
  ctx.strokeStyle = 'rgba(96,70,40,.52)';
  ctx.lineWidth = 1.05;
  for (let gy = 0; gy < ROWS; gy++) {
    const a = project(0, gy), b = project(COLS - 1, gy);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
  }
  for (let gx = 0; gx < COLS; gx++) {
    const segs = (gx === 0 || gx === COLS - 1) ? [[0, ROWS - 1]] : [[0, 4], [5, ROWS - 1]];
    for (const [y0, y1] of segs) {
      const a = project(gx, y0), b = project(gx, y1);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    }
  }

  /* 外框 */
  ctx.strokeStyle = 'rgba(84,58,30,.82)';
  ctx.lineWidth = 2.1;
  poly([project(0, 0), project(COLS - 1, 0), project(COLS - 1, ROWS - 1), project(0, ROWS - 1)]);
  ctx.stroke();

  /* 九宫斜线 */
  ctx.strokeStyle = 'rgba(84,58,30,.55)';
  ctx.lineWidth = 1.05;
  for (const y0 of [0, 7]) {
    const a = project(3, y0), b = project(5, y0 + 2);
    const e = project(5, y0), f = project(3, y0 + 2);
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.moveTo(e[0], e[1]); ctx.lineTo(f[0], f[1]);
    ctx.stroke();
  }

  /* 炮位：跟着台面压扁成椭圆 */
  ctx.save();
  ctx.strokeStyle = 'rgba(184,140,52,.42)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 6]);
  for (const sd of ['r', 'b']) for (const sp of PADS[sd]) {
    const pt = project(sp.x, sp.y);
    const k = scaleAt(sp.y);
    ctx.beginPath();
    ctx.ellipse(pt[0], pt[1], TILE * .42 * k, TILE * .42 * k * VIEW.tilt, 0, 0, 7);
    ctx.stroke();
  }
  ctx.restore();

  /* 兵/炮的定位小十字 */
  const marks = [[1,2],[7,2],[1,7],[7,7],[0,3],[2,3],[4,3],[6,3],[8,3],[0,6],[2,6],[4,6],[6,6],[8,6]];
  for (const [gx, gy] of marks) {
    const pt = project(gx, gy);
    markPoint(pt[0], pt[1], c, scaleAt(gy));
  }

  /* 楚河汉界 */
  ctx.save();
  ctx.fillStyle = 'rgba(150,116,62,.5)';
  ctx.font = '600 21px "STKaiti","KaiTi","Songti SC","SimSun",serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const la = project(2, 4.5), lb = project(6, 4.5);
  ctx.fillText('楚  河', la[0], la[1]);
  ctx.fillText('漢  界', lb[0], lb[1]);
  ctx.restore();
}

function markPoint(cx, cy, c, k) {
  const ctx = c;
  const f = k || 1;
  const gap = 6 * f, len = 8 * f;
  ctx.strokeStyle = 'rgba(120,90,52,.62)';
  ctx.lineWidth = 1.5;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const bx = cx + sx * gap, by = cy + sy * gap;
    if (bx < MARGIN + 2 || bx > MARGIN + BW - 2) continue;
    ctx.beginPath();
    ctx.moveTo(bx, by + sy * len);
    ctx.lineTo(bx, by);
    ctx.lineTo(bx + sx * len, by);
    ctx.stroke();
  }
}

/* ================================ 绘制：棋子 ============================= */
function screenPos(p) {
  const m = p.moving;
  if (!m || !CONFIG.smooth) return gridPx(p.x, p.y);
  const k = clamp((G.t - m.t0) / (m.t1 - m.t0), 0, 1);
  const e = CONFIG.ease ? easeIO(k) : k;
  const a = gridPx(m.from.x, m.from.y);
  const b = gridPx(m.to.x, m.to.y);
  return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e];
}

function drawPieces() {
  for (const p of G.pieces) {
    if (!p.alive) continue;
    const [cx, cy] = screenPos(p);
    const isRed = p.side === 'r';
    const ring = isRed ? '#b23a2e' : '#33333a';
    const st = PAL(p);            // 这一方的高亮配色

    /* ---- 伪 3D 三件套：地面阴影 → 棋子厚度 → 主体上抬 ---- */
    const sc = scaleAt(p.y);
    let lift = 4;
    if (p.moving) {
      const k = clamp((G.t - p.moving.t0) / Math.max(1, p.moving.t1 - p.moving.t0), 0, 1);
      lift = 10 + Math.sin(k * Math.PI) * 12;   // 起跳 → 最高点 → 落下
    }
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(cx, cy + 5 * sc, PIECE_R * .92 * sc, PIECE_R * .40 * sc, 0, 0, 7);
    ctx.fillStyle = p.moving ? 'rgba(72,48,18,.14)' : 'rgba(72,48,18,.28)';
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy - lift + 7 * sc, PIECE_R * sc, 0, 7);
    ctx.fillStyle = isRed ? 'rgba(126,58,42,.92)' : 'rgba(46,46,54,.92)';
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy - lift);
    ctx.scale(sc, sc);
    ctx.translate(-cx, -cy);

    if (p.moving) {
      const [ox, oy] = gridPx(p.moving.from.x, p.moving.from.y);
      ctx.save();
      ctx.globalAlpha = .20;
      ctx.beginPath(); ctx.arc(ox, oy, PIECE_R - 4, 0, 7);
      ctx.strokeStyle = ring; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    /* 移动中的子挂同色光晕，和下面的状态环呼应（颜色按阵营走） */
    if (p.moving) {
      ctx.shadowColor = rgba(st.fly.rgb, st.fly.glow);
      ctx.shadowBlur = 18;
    } else {
      ctx.shadowColor = 'rgba(92,62,26,.30)';
      ctx.shadowBlur = 9;
    }
    ctx.shadowOffsetY = p.moving ? 5 : 3;
    const g = ctx.createRadialGradient(cx - 9, cy - 11, 3, cx, cy, PIECE_R * 1.2);
    g.addColorStop(0, '#fffefb');
    g.addColorStop(.5, '#f8f2e2');
    g.addColorStop(1, '#e2d3b3');
    ctx.beginPath(); ctx.arc(cx, cy, PIECE_R, 0, 7);
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();

    ctx.beginPath(); ctx.arc(cx, cy, PIECE_R, 0, 7);
    ctx.strokeStyle = ring; ctx.lineWidth = 2; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, PIECE_R - 4.5, 0, 7);
    ctx.strokeStyle = isRed ? 'rgba(178,58,46,.42)' : 'rgba(43,43,48,.38)';
    ctx.lineWidth = 1; ctx.stroke();

    /* 状态判定提前到本体之前：底色和文字亮度都要跟着状态走 */
    const cooling = !p.moving && (G.t < p.cdEnd || p.busyShot);

    /* ---- 状态底色 ----
       阵营决定色相（红方青绿 / 黑方金橙），状态决定质感（实色 vs 斜纹）。
       必须铺在文字下面，否则半透明蒙版会把字糊掉。 */
    if (p.moving || cooling) {
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R - 1.5, 0, 7); ctx.clip();
      if (p.moving) {
        const gr = ctx.createRadialGradient(cx, cy, 2, cx, cy, PIECE_R);
        gr.addColorStop(0, rgba(st.fly.rgb, st.fly.f0));
        gr.addColorStop(1, rgba(st.fly.rgb, st.fly.f1));
        ctx.fillStyle = gr;
        ctx.fillRect(cx - PIECE_R, cy - PIECE_R, PIECE_R * 2, PIECE_R * 2);
      } else {
        ctx.fillStyle = rgba(st.cool.rgb, st.cool.f0);
        ctx.fillRect(cx - PIECE_R, cy - PIECE_R, PIECE_R * 2, PIECE_R * 2);
        /* 45° 斜纹：冷却的形状信号。d 从 -3R 扫到 R 才够盖满整个圆
           （斜线族满足 d = x-cx-(y-cy)-R，圆内取值范围正好是这个区间）。 */
        ctx.strokeStyle = rgba(st.cool.hatch, st.cool.ha);
        ctx.lineWidth = 1.7;
        for (let d = -PIECE_R * 3; d <= PIECE_R; d += 7) {
          ctx.beginPath();
          ctx.moveTo(cx + d, cy - PIECE_R);
          ctx.lineTo(cx + d + PIECE_R * 2, cy + PIECE_R);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    ctx.save();
    /* 冷却中的子把字压暗一档 —— "看着就动不了"比任何色块都直观 */
    ctx.globalAlpha = cooling ? .78 : 1;
    ctx.fillStyle = isRed ? '#b23a2e' : '#2b2b30';
    ctx.font = '700 26px "STKaiti","KaiTi","STSong","Songti SC","SimSun",serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(NAME[p.side][p.type], cx, cy + 1.5);
    ctx.restore();

    if (p.moving) {
      /* 呼吸脉动的双环 */
      const pulse = .5 + .5 * Math.sin(G.t / 150);
      ctx.save();
      ctx.shadowColor = rgba(st.fly.rgb, st.fly.glow);
      ctx.shadowBlur = 14;
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 5.5, 0, 7);
      ctx.strokeStyle = rgba(st.fly.rgb, .62 + pulse * .34);
      ctx.lineWidth = 3.4; ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 10, 0, 7);
      ctx.strokeStyle = rgba(st.fly.rgb, .18 + pulse * .22);
      ctx.lineWidth = 2.4; ctx.stroke();
      ctx.restore();
    } else if (cooling) {
      /* 冷却：整圈暗底（斜纹在上一层）+ 进度弧 */
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 5.5, 0, 7);
      ctx.strokeStyle = rgba(st.cool.rgb, st.cool.ring);
      ctx.lineWidth = 3.2; ctx.stroke();
      ctx.restore();
    }

    if (p.type === 'C') {
      ctx.save();
      ctx.beginPath(); ctx.arc(cx + PIECE_R - 3, cy - PIECE_R + 3, 6.5, 0, 7);
      ctx.fillStyle = p.ammo ? '#d9a441' : '#cfc6b4';
      ctx.fill();
      ctx.strokeStyle = '#fffdf8'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.restore();
      if (!p.ammo && p.reload > 0) {
        const k = clamp(p.reload / CONFIG.reloadMs, 0, 1);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, PIECE_R + 5.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
        ctx.strokeStyle = 'rgba(198,150,44,.95)'; ctx.lineWidth = 3; ctx.lineCap = 'round';
        ctx.stroke();
        ctx.restore();
      }
    }

    if (p.type === 'E' && p.star > 1) {
      /* 升星象：金色描边 + 左上角星数角标 */
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 1.5, 0, 7);
      ctx.strokeStyle = 'rgba(196,146,44,.85)'; ctx.lineWidth = 2.2; ctx.stroke();
      ctx.beginPath(); ctx.arc(cx - PIECE_R + 3, cy - PIECE_R + 3, 8, 0, 7);
      ctx.fillStyle = '#c99733'; ctx.fill();
      ctx.strokeStyle = '#fffdf8'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = '700 11.5px system-ui,sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(p.star), cx - PIECE_R + 3, cy - PIECE_R + 3.8);
      ctx.restore();
    }

    const cdTotal = p.cdEnd - p.cdStart;
    if (G.t < p.cdEnd && cdTotal > 0) {
      const k = (p.cdEnd - G.t) / cdTotal;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, PIECE_R + 5.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
      /* 和冷却底色同一个家族，但亮得多：一眼能读出"还剩多少" */
      ctx.strokeStyle = rgba(st.cool.arcRgb, .95);
      ctx.lineWidth = 3.2; ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    }

    if (G.sel === p.id) {
      ctx.save();
      const pulse = 1 + Math.sin(G.t / 220) * .035;
      ctx.beginPath();
      ctx.arc(cx, cy, (PIECE_R + 7) * pulse, 0, 7);
      ctx.strokeStyle = 'rgba(38,84,178,.95)'; ctx.lineWidth = 2.8;
      ctx.setLineDash([6, 5]);
      ctx.lineDashOffset = -G.t / 40;
      ctx.stroke();
      ctx.restore();
    }

    if (p.queue.length) {
      const bx = cx + PIECE_R - 2, by = cy + PIECE_R - 2;
      ctx.save();
      ctx.beginPath(); ctx.arc(bx, by, 9, 0, 7);
      ctx.fillStyle = 'rgba(58,111,176,.92)'; ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = '700 11px system-ui,sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(p.queue.length), bx, by + .5);
      ctx.restore();
    }

    ctx.restore();   /* 结束这一颗的 3D 变换 */

    if (p.moving && CONFIG.showEta) drawEta(p);
  }
}

function drawEta(p) {
  const [tx, ty] = gridPx(p.moving.to.x, p.moving.to.y);
  const remain = Math.max(0, (p.moving.t1 - G.t) / 1000);
  ctx.save();
  ctx.beginPath(); ctx.arc(tx, ty, PIECE_R + 8, 0, 7);
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = 'rgba(120,100,70,.35)'; ctx.lineWidth = 1.2; ctx.stroke();
  ctx.setLineDash([]);
  ctx.font = '600 10px ui-monospace,Menlo,monospace';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const label = remain.toFixed(1);
  const w = ctx.measureText(label).width + 8;
  ctx.fillStyle = 'rgba(255,253,248,.9)';
  rr(ctx, tx - w / 2, ty - PIECE_R - 16, w, 13, 4); ctx.fill();
  ctx.fillStyle = 'rgba(120,100,70,.95)';
  ctx.fillText(label, tx, ty - PIECE_R - 9.5);
  ctx.restore();
}

/* ============================== 绘制：提示与路径 ========================= */
function drawHints() {
  if (!G.sel) return;
  const p = G.byId.get(G.sel);
  if (!p || !p.alive) return;

  for (const t of genTargets(p, { x: p.x, y: p.y })) {
    const [cx, cy] = gridPx(t.x, t.y);
    if (t.kind === 'move') {
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, 8, 0, 7);
      ctx.fillStyle = 'rgba(38,84,178,.48)'; ctx.fill();
      ctx.strokeStyle = 'rgba(38,84,178,.85)'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.restore();
    } else if (t.kind === 'cap') {
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 2, 0, 7);
      ctx.fillStyle = 'rgba(198,40,30,.10)'; ctx.fill();
      ctx.strokeStyle = 'rgba(198,40,30,.92)'; ctx.lineWidth = 2.9;
      ctx.setLineDash([5, 4]); ctx.stroke();
      ctx.restore();
    } else if (t.kind === 'merge') {
      /* 合并升星：金色实圈 + 星形提示 */
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 3, 0, 7);
      ctx.strokeStyle = 'rgba(196,146,44,.9)'; ctx.lineWidth = 2.8; ctx.stroke();
      ctx.fillStyle = 'rgba(226,178,64,.9)';
      ctx.translate(cx, cy);
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2 + Math.PI / 4;
        ctx.save(); ctx.rotate(a);
        ctx.beginPath();
        ctx.moveTo(0, -PIECE_R - 9); ctx.lineTo(2.6, -PIECE_R - 4); ctx.lineTo(-2.6, -PIECE_R - 4);
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    } else {
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, PIECE_R + 2, 0, 7);
      ctx.strokeStyle = p.ammo ? 'rgba(206,132,32,.85)' : 'rgba(150,150,150,.5)';
      ctx.lineWidth = 2.6; ctx.setLineDash([3, 5]); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 9, cy); ctx.lineTo(cx + 9, cy);
      ctx.moveTo(cx, cy - 9); ctx.lineTo(cx, cy + 9);
      ctx.lineWidth = 1.2; ctx.stroke();
      ctx.restore();
    }
  }
}

function drawQueuePath() {
  for (const p of G.pieces) {
    if (!p.alive || !p.queue.length) continue;
    if (G.sel !== p.id) continue;

    const pts = [];
    const start = p.moving ? { ...p.moving.to } : { x: p.x, y: p.y };
    pts.push(gridPx(start.x, start.y));

    p.queue.forEach((cmd, i) => {
      if (!cmd.legs) return;
      const from = (i === 0 && p.moving) ? cmd.idx + 1 : (i === 0 ? cmd.idx : 0);
      for (let k = from; k < cmd.legs.length; k++) pts.push(gridPx(cmd.legs[k].to.x, cmd.legs[k].to.y));
    });

    if (pts.length < 2) continue;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.strokeStyle = 'rgba(58,111,176,.55)';
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 6]);
    ctx.stroke();
    ctx.setLineDash([]);

    for (let i = 1; i < pts.length; i++) {
      ctx.beginPath(); ctx.arc(pts[i][0], pts[i][1], 3.5, 0, 7);
      ctx.fillStyle = 'rgba(58,111,176,.75)'; ctx.fill();
    }
    const [ex, ey] = pts[pts.length - 1];
    ctx.beginPath(); ctx.arc(ex, ey, 10, 0, 7);
    ctx.strokeStyle = 'rgba(58,111,176,.75)'; ctx.lineWidth = 2; ctx.stroke();
    ctx.restore();
  }
}

/* ============================== 绘制：弹道与特效 ========================= */
function drawShots() {
  for (const s of G.shots) {
    const k = clamp((G.t - s.t0) / (s.t1 - s.t0), 0, 1);
    const a = gridPx(s.from.x, s.from.y);
    const b = gridPx(s.to.x, s.to.y);
    const cx = a[0] + (b[0] - a[0]) * k;
    const cy = a[1] + (b[1] - a[1]) * k;
    const col = s.side === 'r' ? '214,69,69' : '52,52,60';

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.strokeStyle = `rgba(${col},.18)`;
    ctx.lineWidth = 1.5; ctx.setLineDash([4, 6]);
    ctx.stroke();
    ctx.restore();

    for (let i = 1; i <= 5; i++) {
      const kk = clamp(k - i * 0.018, 0, 1);
      const x = a[0] + (b[0] - a[0]) * kk;
      const y = a[1] + (b[1] - a[1]) * kk;
      ctx.beginPath(); ctx.arc(x, y, 6 - i * 0.8, 0, 7);
      ctx.fillStyle = `rgba(${col},${0.24 - i * 0.04})`; ctx.fill();
    }
    ctx.save();
    ctx.shadowColor = `rgba(${col},.75)`; ctx.shadowBlur = 16;
    ctx.beginPath(); ctx.arc(cx, cy, 6.5, 0, 7);
    ctx.fillStyle = `rgba(${col},.95)`; ctx.fill();
    ctx.restore();

    const pulse = .55 + Math.sin(G.t / 130) * .35;
    ctx.save();
    ctx.beginPath(); ctx.arc(b[0], b[1], PIECE_R + 4, 0, 7);
    ctx.strokeStyle = `rgba(${col},${pulse * .8})`;
    ctx.lineWidth = 2; ctx.setLineDash([4, 5]); ctx.stroke();
    ctx.restore();
  }
}

function drawFx() {
  const keep = [];
  for (const f of G.fx) {
    const age = (G.t - f.t0) / f.dur;
    if (age >= 1) continue;
    keep.push(f);
    const [cx, cy] = gridPx(f.gx, f.gy);
    const base = f.side === 'r' ? '178,58,46' : f.side === 'b' ? '52,52,60' : '180,130,60';

    if (f.type === 'burst') {
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2 + f.seed;
        const r = 12 + age * 34;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 3.2 * (1 - age), 0, 7);
        ctx.fillStyle = `rgba(${base},${(1 - age) * .85})`;
        ctx.fill();
      }
      ctx.beginPath(); ctx.arc(cx, cy, 22 + age * 26, 0, 7);
      ctx.strokeStyle = `rgba(${base},${(1 - age) * .5})`;
      ctx.lineWidth = 2.5; ctx.stroke();
    } else if (f.type === 'clash') {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(f.seed);
      ctx.strokeStyle = `rgba(200,120,40,${(1 - age) * .9})`;
      ctx.lineWidth = 3 * (1 - age) + 1;
      const L = 10 + age * 26;
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2 + .4;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 4, Math.sin(a) * 4);
        ctx.lineTo(Math.cos(a) * L, Math.sin(a) * L);
        ctx.stroke();
      }
      ctx.restore();
    } else if (f.type === 'ring') {
      ctx.beginPath(); ctx.arc(cx, cy, 14 + age * 30, 0, 7);
      ctx.strokeStyle = `rgba(90,150,100,${(1 - age) * .8})`;
      ctx.lineWidth = 3 * (1 - age) + .5; ctx.stroke();
    } else if (f.type === 'merge') {
      /* 升星：两圈金色扩散 + 星芒 */
      for (let k = 0; k < 2; k++) {
        const a2 = Math.max(0, age - k * .16) / (1 - k * .16);
        if (a2 <= 0 || a2 >= 1) continue;
        ctx.beginPath(); ctx.arc(cx, cy, 16 + a2 * 44, 0, 7);
        ctx.strokeStyle = `rgba(206,158,52,${(1 - a2) * .9})`;
        ctx.lineWidth = 3.4 * (1 - a2) + .6; ctx.stroke();
      }
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(f.seed);
      ctx.fillStyle = `rgba(226,178,64,${(1 - age) * .95})`;
      for (let i = 0; i < 8; i++) {
        const a = i * Math.PI / 4;
        const r0 = 8 + age * 20, r1 = r0 + 9 * (1 - age);
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
        ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
        ctx.lineWidth = 2.4 * (1 - age) + .4;
        ctx.strokeStyle = ctx.fillStyle;
        ctx.stroke();
      }
      ctx.restore();
    } else if (f.type === 'rebirth') {
      /* 将陨落转生：紫金色光柱 + 上升光点 */
      ctx.beginPath(); ctx.arc(cx, cy, 6 + age * 30, 0, 7);
      ctx.strokeStyle = `rgba(158,104,184,${(1 - age) * .85})`;
      ctx.lineWidth = 3.2 * (1 - age) + .6; ctx.stroke();
      ctx.beginPath(); ctx.arc(cx, cy, 2 + age * 15, 0, 7);
      ctx.fillStyle = `rgba(232,206,246,${(1 - age) * .55})`; ctx.fill();
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2 + f.seed;
        const r = 10 + age * 24;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r - age * 16, 2.1 * (1 - age), 0, 7);
        ctx.fillStyle = `rgba(196,150,230,${(1 - age) * .85})`; ctx.fill();
      }
    } else if (f.type === 'spawn') {
      /* 补象 / 兵复活：金色升起（刻意避开移动高亮的青绿、冷却的靛蓝） */
      ctx.beginPath(); ctx.arc(cx, cy, 4 + age * 26, 0, 7);
      ctx.strokeStyle = `rgba(186,142,44,${(1 - age) * .8})`;
      ctx.lineWidth = 2.6 * (1 - age) + .5; ctx.stroke();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 + f.seed;
        const r = 12 + age * 9;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r - age * 18, 1.8 * (1 - age), 0, 7);
        ctx.fillStyle = `rgba(212,170,72,${(1 - age) * .85})`; ctx.fill();
      }
    } else if (f.type === 'sub') {
      /* 旧的"士替死"特效，保留兼容 */
      ctx.beginPath(); ctx.arc(cx, cy, 10 + age * 36, 0, 7);
      ctx.strokeStyle = `rgba(78,140,206,${(1 - age) * .85})`;
      ctx.lineWidth = 3.4 * (1 - age) + .6; ctx.stroke();
    } else {
      ctx.beginPath(); ctx.arc(cx, cy, 8 + age * 12, 0, 7);
      ctx.fillStyle = `rgba(150,150,150,${(1 - age) * .35})`; ctx.fill();
    }
  }
  G.fx = keep;
}

/* ================================== 主绘制 =============================== */
function draw() {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, CW, CH);
  if (boardCache) ctx.drawImage(boardCache, 0, 0, CW, CH);
  else drawBoard(ctx);
  drawHints();
  drawQueuePath();
  drawPieces();
  drawShots();
  drawFx();
  drawHover();
  if (root.XiangqiAudio) root.XiangqiAudio.feed(G.fx);
}

function drawHover() {
  if (!G.hover || G.sel) return;
  const [x, y] = gridPx(G.hover.x, G.hover.y);
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, PIECE_R + 3, 0, 7);
  ctx.strokeStyle = 'rgba(120,100,70,.22)'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.restore();
}


/* 屏幕坐标 → 棋盘格点。落在格点外 0.62 格以外视为空点。 */
function toGrid(e) {
  const r = cv.getBoundingClientRect();
  const scale = CW / r.width;
  const mx = (e.clientX - r.left) * scale;
  const my = (e.clientY - r.top) * scale;
  /* 投影之后没法反解了，直接在这 90 个格点里找最近的 */
  let best = null, bd = 1e9;
  for (let gy = 0; gy < ROWS; gy++) {
    for (let gx = 0; gx < COLS; gx++) {
      const pt = project(gx, gy);
      const d = Math.hypot(mx - pt[0], my - pt[1]);
      if (d < bd) { bd = d; best = { x: gx, y: gy }; }
    }
  }
  if (!best) return null;
  if (bd > TILE * 0.62 * scaleAt(best.y)) return null;
  return best;
}

return {
  cv, setupCanvas, buildBoardCache, toGrid,
  draw, drawBoard, drawPieces, drawHints, drawQueuePath, drawShots, drawFx, drawHover,
  screenPos, markPoint, rr,
  get ctx() { return ctx; },
  get DPR() { return DPR; }
};
});
